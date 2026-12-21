import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { tryResolveHostdBinary } from "@/shared/host/hostd/HostdClient";
import {
  computeDatabaseRegistryDigest,
  LATEST_SCHEMA_VERSION,
} from "@/shared/host/db/databaseRegistry";
import { HostDataFenceInUseError } from "./hostDataFence";
import type { HostRootPaths } from "./hostRootPaths";

const DESKTOP_OWNER_REQUEST_TIMEOUT_MS = 30_000;

/** The same process owns the namespace before key initialization and
 * serves the database after it. Only owner close ends the private pipe. */
export class NativeProfile {
  private readonly exited: Promise<void>;
  private failure?: Error;
  private initialPorts = new Map<string, number>();
  preferredPort(host: string) {
    this.assertActive();
    return this.initialPorts.get(host);
  }
  private attached = false;
  private closed = false;
  private ownerGeneration: string | undefined;
  private checkpointRequest: Promise<void> | undefined;
  private desktopControlFailed = false;
  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly desktopOwner: boolean,
  ) {
    this.exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
    const failed = (error: Error) => {
      this.failure = error;
    };
    child.on("error", failed);
    child.stdin.on("error", failed);
    child.stdout.on("error", failed);
  }

  static async acquire(
    paths: HostRootPaths,
    kind: "desktop" | "headless" | { ownerGeneration: string },
    busy: () => Error,
  ) {
    const binary = tryResolveHostdBinary(kind === "desktop" ? "profile-owner" : undefined);
    if (!binary) throw new Error("poracode-hostd is required for profile ownership.");
    const child = spawn(
      binary,
      [
        ...(typeof kind === "object"
          ? ["--own-writer-v1", paths.dataRoot, kind.ownerGeneration]
          : [kind === "desktop" ? "--own-desktop-v2" : "--own-headless-v1", paths.dataRoot]),
        String(LATEST_SCHEMA_VERSION),
        computeDatabaseRegistryDigest(),
      ],
      { stdio: "pipe", windowsHide: true },
    );
    const profile = new NativeProfile(child, kind === "desktop");
    let stderr = "";
    const capture = (chunk: string) => {
      stderr = (stderr + chunk).slice(-4096);
    };
    child.stderr.setEncoding("utf8").on("data", capture);
    child.stdout.setEncoding("utf8");
    const ready = Promise.withResolvers<string>();
    let pending = "";
    const read = (chunk: string) => {
      pending += chunk;
      if (pending.length > 16384) ready.reject(new Error("Invalid native admission reply."));
      else if (pending.includes("\n")) ready.resolve(pending);
    };
    child.stdout.on("data", read);
    const stopped = () =>
      ready.reject(profile.failure ?? new Error(stderr.trim() || "Native profile owner exited."));
    child.once("close", stopped);
    const timer = setTimeout(
      () => ready.reject(new Error("Native profile admission timed out.")),
      30000,
    );
    try {
      const reply = JSON.parse(await ready.promise) as Record<string, unknown>;
      if (reply.code === "owner-busy") throw busy();
      if (reply.code === "data-busy") throw new HostDataFenceInUseError(paths.dataFencePath);
      if (typeof reply.generation !== "string" || !/^[0-9a-f-]{36}$/u.test(reply.generation))
        throw new Error(
          typeof reply.message === "string" ? reply.message : "Invalid profile generation.",
        );
      profile.ownerGeneration = reply.generation;
      if (kind === "headless" && reply.ports && typeof reply.ports === "object") {
        for (const [host, port] of Object.entries(reply.ports)) {
          if (typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535)
            profile.initialPorts.set(host, port);
        }
      }
      profile.assertActive();
      return { profile, generation: reply.generation };
    } catch (error) {
      // No database or writes can be attached before admission succeeds.
      const abort = setTimeout(() => child.kill("SIGKILL"), 5000);
      try {
        await profile.close();
      } finally {
        clearTimeout(abort);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      child.off("close", stopped);
      child.stdout.off("data", read);
      child.stderr.off("data", capture);
    }
  }

  onUnexpectedExit(listener: () => void) {
    void this.exited.then(() => {
      if (!this.closed) listener();
    });
  }

  assertActive() {
    if (
      this.failure ||
      this.closed ||
      this.child.exitCode !== null ||
      this.child.signalCode !== null
    )
      throw new Error("The native profile owner is no longer active.", { cause: this.failure });
  }

  checkpointPlainRootDatabase(): Promise<void> {
    this.assertActive();
    if (!this.desktopOwner)
      return Promise.reject(new Error("Plain-root checkpoint requires the desktop owner lease."));
    if (this.checkpointRequest) return this.checkpointRequest;
    if (this.desktopControlFailed)
      return Promise.reject(new Error("Native desktop owner request channel is no longer usable."));
    if (!this.ownerGeneration)
      return Promise.reject(new Error("Native desktop owner generation is unavailable."));
    const request = this.requestDesktopOperation("checkpointPlainRootDatabase");
    this.checkpointRequest = request;
    void request.then(
      () => {
        if (this.checkpointRequest === request) this.checkpointRequest = undefined;
      },
      () => {
        if (this.checkpointRequest === request) this.checkpointRequest = undefined;
      },
    );
    return request;
  }

  private requestDesktopOperation(operation: string): Promise<void> {
    return new Promise((resolve, reject) => {
      let pending = "";
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: Error, poison = false) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (poison) this.desktopControlFailed = true;
        this.child.stdout.off("data", onData);
        this.child.off("close", onClose);
        if (error) reject(error);
        else resolve();
      };
      const onClose = () =>
        finish(this.failure ?? new Error("Native desktop owner exited during its request."), true);
      const onData = (chunk: string) => {
        pending += chunk;
        const newline = pending.indexOf("\n");
        if (pending.length > 16_384 || (newline < 0 && pending.length === 16_384)) {
          finish(new Error("Native desktop owner returned an oversized reply."), true);
          return;
        }
        if (newline < 0) return;
        const line = pending.slice(0, newline);
        try {
          const reply = JSON.parse(line) as { ok?: unknown; error?: unknown };
          if (reply.ok !== true) {
            finish(
              new Error(
                typeof reply.error === "string"
                  ? reply.error
                  : "Native desktop owner rejected its request.",
              ),
            );
            return;
          }
          this.assertActive();
          finish();
        } catch (error) {
          finish(
            error instanceof Error ? error : new Error("Invalid native desktop owner reply."),
            true,
          );
        }
      };
      this.child.stdout.on("data", onData);
      this.child.once("close", onClose);
      timer = setTimeout(() => {
        finish(new Error("Native desktop owner checkpoint timed out."), true);
      }, DESKTOP_OWNER_REQUEST_TIMEOUT_MS);
      timer.unref?.();
      try {
        this.child.stdin.write(
          `${JSON.stringify({ op: operation, generation: this.ownerGeneration })}\n`,
          (error) => {
            if (error) finish(error, true);
          },
        );
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)), true);
      }
    });
  }

  attach(generation: string) {
    this.assertActive();
    if (this.attached) throw new Error("Profile storage is already attached.");
    this.attached = true;
    this.child.stdin.write(generation + "\n");
    return this.child;
  }

  async close() {
    if (!this.closed) {
      this.closed = true;
      // Storage may have unreferenced the idle process after its final
      // receipt. Keep the event loop alive until both profile locks drop.
      this.child.ref();
      this.child.stdin.end();
    }
    await this.exited;
  }
}

/** The writer retains the sibling data lock after database shutdown through
 * the final non-database cleanup, even if the desktop shell has died. */
export async function acquireNativeWriter(
  paths: HostRootPaths,
  ownerGeneration: string,
  onLost?: () => void,
) {
  const { profile, generation } = await NativeProfile.acquire(
    paths,
    { ownerGeneration },
    () => new HostDataFenceInUseError(paths.dataFencePath),
  );
  if (onLost) profile.onUnexpectedExit(onLost);
  return {
    generation,
    attach: () => profile.attach(generation),
    assertActive(expected?: string) {
      profile.assertActive();
      if (expected !== undefined && expected !== generation)
        throw new Error("Stale native writer generation.");
    },
    release: () => profile.close(),
  };
}
