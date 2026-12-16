import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { spawnWslLineChild, type WslLineChildOpts } from "../wslChild";
import { stageWslexecHelper } from "./helper";
import {
  isLargeForgeProcessRequest,
  WSL_FORGE_PROCESS_REQUEST_FRAME_BYTES,
} from "../bridge/processExecLimits";

const HELLO_TIMEOUT_MS = 20_000;
const DISPOSE_TIMEOUT_MS = 2_000;
const MAX_REQUEST_FRAME_BYTES = 2 * 1024 * 1024 + 1_024;
// Rust returns a per-request EOVERFLOW result above the serialized frame cap.
// This transport bound allows that cap plus the terminating newline.
const MAX_RESPONSE_FRAME_BYTES = 128 * 1024 * 1024 + 1;
const MAX_PENDING_PER_DISTRO = 32;

export interface WslCommandClientOptions {
  spawn?: (options: WslLineChildOpts) => ChildProcess;
  deploy?: (
    distro: string,
    files: { src: string; relDest: string }[],
  ) => Promise<{ home: string; linuxBaseDir: string } | null>;
  probeArch?: (distro: string) => Promise<"x64" | "arm64" | null>;
  helpersDir?: string;
  helloTimeoutMs?: number;
  disposeTimeoutMs?: number;
  onError?: (message: string) => void;
}

interface PendingRequest {
  readonly distro: string;
  readonly state: DistroState;
  readonly resolve: (data: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface DistroState {
  readonly distro: string;
  readonly child: ChildProcess;
  readonly ready: Promise<void>;
  resolveReady: () => void;
  rejectReady: (error: Error) => void;
  readySettled: boolean;
  closed: boolean;
  retirement?: Promise<void>;
}

interface CommandHello {
  helper: "poracode-wslexec";
  protocolVersion: 1;
  mode: "commands";
}

interface CommandResponse {
  id: string;
  ok: boolean;
  data?: unknown;
  code?: string;
  message?: string;
}

function asError(error: unknown, fallback: string): Error {
  return error instanceof Error ? error : new Error(fallback);
}

/** Single-shot command client for one lazy native helper per WSL distro. */
export class WslCommandClient {
  private readonly states = new Map<string, DistroState>();
  private readonly starting = new Map<string, Promise<DistroState>>();
  private readonly retiring = new Map<string, Promise<void>>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly unsupported = new Set<string>();
  private readonly pendingIds = new Map<DistroState, Set<string>>();
  private readonly closedChildren = new WeakSet<ChildProcess>();
  private disposed = false;
  private disposePromise: Promise<void> | undefined;

  constructor(private readonly options: WslCommandClientOptions = {}) {}

  async request<T>(distro: string, op: string, body: unknown, timeoutMs: number): Promise<T> {
    if (this.disposed) throw new Error("WSL command client is disposed.");
    if (!distro || !op) throw new Error("WSL command request requires a distro and operation.");
    const state = await this.ensureHelper(distro);
    await state.ready;
    if (this.disposed) throw new Error("WSL command client is disposed.");
    if (state.closed || !this.isWritable(state.child))
      throw new Error(`WSL command helper is unavailable for distro "${distro}".`);

    const id = randomUUID();
    const line = `${JSON.stringify({ id, op, body })}\n`;
    const requestLimit = isLargeForgeProcessRequest(op, body)
      ? WSL_FORGE_PROCESS_REQUEST_FRAME_BYTES
      : MAX_REQUEST_FRAME_BYTES;
    if (Buffer.byteLength(line, "utf8") > requestLimit)
      throw new Error("WSL command request exceeds the frame limit.");
    const ids = this.pendingIds.get(state) ?? new Set<string>();
    this.pendingIds.set(state, ids);
    if (ids.size >= MAX_PENDING_PER_DISTRO)
      throw new Error(`WSL command helper is overloaded in distro "${distro}".`);

    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.pending.delete(id);
          ids.delete(id);
          reject(
            Object.assign(new Error(`WSL command timed out for operation "${op}".`), {
              code: "ETIMEOUT",
            }),
          );
          // A timeout has an unknown execution outcome. Retire this helper so no
          // later response can be mistaken for a retry or mutate another call.
          this.failHelper(
            state,
            new Error("WSL command helper stopped after an operation timeout."),
            true,
          );
        },
        Math.max(1, timeoutMs),
      );
      timer.unref?.();
      this.pending.set(id, { distro, state, resolve: (data) => resolve(data as T), reject, timer });
      ids.add(id);
      try {
        state.child.stdin!.write(line, (error?: Error | null) => {
          if (error)
            this.failHelper(state, new Error("WSL command helper input pipe failed."), true);
        });
      } catch {
        this.failHelper(state, new Error("WSL command helper input pipe failed."), true);
      }
    });
  }

  dispose(): Promise<void> {
    this.disposePromise ??= this.disposeOnce();
    return this.disposePromise;
  }

  private async ensureHelper(distro: string): Promise<DistroState> {
    if (this.disposed) throw new Error("WSL command client is disposed.");
    if (this.unsupported.has(distro))
      throw new Error(`WSL command protocol is unsupported in distro "${distro}".`);
    const retirement = this.retiring.get(distro);
    if (retirement) {
      try {
        await retirement;
      } catch (error) {
        if (this.retiring.get(distro) === retirement) throw error;
      }
    }
    if (this.disposed) throw new Error("WSL command client is disposed.");
    const current = this.states.get(distro);
    if (current && !current.closed) return current;
    const existing = this.starting.get(distro);
    if (existing) return await existing;
    const start = this.startHelper(distro).finally(() => this.starting.delete(distro));
    this.starting.set(distro, start);
    return await start;
  }

  private async startHelper(distro: string): Promise<DistroState> {
    const { linuxBinary } = await stageWslexecHelper(distro, this.options);
    if (this.disposed) throw new Error("WSL command client is disposed.");

    let state: DistroState | undefined;
    const earlyLines: string[] = [];
    const earlyErrors: Error[] = [];
    const spawn = this.options.spawn ?? spawnWslLineChild;
    const child = spawn({
      distro,
      argv: [linuxBinary, "--commands-v1"],
      stdin: "pipe",
      onLine: (line) => {
        if (state) this.onLine(state, line);
        else earlyLines.push(line);
      },
      onError: (error) => {
        if (state) this.failHelper(state, new Error("WSL command helper process failed."), false);
        else earlyErrors.push(error);
      },
    });
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    void ready.catch(() => undefined);
    state = {
      distro,
      child,
      ready,
      resolveReady,
      rejectReady,
      readySettled: false,
      closed: false,
    };
    this.states.set(distro, state);
    this.pendingIds.set(state, new Set());
    child.stdin?.on("error", () =>
      this.failHelper(state!, new Error("WSL command helper input pipe failed."), false),
    );
    child.once("exit", () => this.onChildExit(state!));
    child.once("close", () => {
      this.closedChildren.add(child);
      if (this.retiring.get(distro) === state!.retirement) this.retiring.delete(distro);
      this.onChildExit(state!);
    });
    for (const error of earlyErrors) {
      void error;
      this.failHelper(state, new Error("WSL command helper process failed."), false);
    }
    for (const line of earlyLines) this.onLine(state, line);

    const timer = setTimeout(() => {
      if (!state!.readySettled) {
        const error = new Error(`WSL command helper hello timed out in distro "${distro}".`);
        this.failHelper(state!, error, true);
      }
    }, this.options.helloTimeoutMs ?? HELLO_TIMEOUT_MS);
    timer.unref?.();
    try {
      await ready;
    } catch (error) {
      throw asError(error, "WSL command helper failed to start.");
    } finally {
      clearTimeout(timer);
    }
    return state;
  }

  private onLine(state: DistroState, line: string): void {
    if (Buffer.byteLength(line, "utf8") > MAX_RESPONSE_FRAME_BYTES) {
      this.failHelper(state, new Error("WSL command response exceeded the frame limit."), true);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.failHelper(state, new Error("WSL command helper emitted invalid JSON."), true);
      return;
    }
    if (!state.readySettled) {
      const hello = parsed as Partial<CommandHello> | null;
      if (
        !hello ||
        hello.helper !== "poracode-wslexec" ||
        hello.protocolVersion !== 1 ||
        hello.mode !== "commands"
      ) {
        this.unsupported.add(state.distro);
        this.failHelper(
          state,
          new Error(`WSL command protocol mismatch in distro "${state.distro}".`),
          true,
        );
        return;
      }
      state.readySettled = true;
      state.resolveReady();
      return;
    }
    const response = parsed as Partial<CommandResponse> | null;
    if (
      !response ||
      typeof response.id !== "string" ||
      typeof response.ok !== "boolean" ||
      (response.ok === false &&
        (typeof response.code !== "string" || typeof response.message !== "string"))
    ) {
      this.failHelper(state, new Error("WSL command helper emitted a malformed response."), true);
      return;
    }
    const pending = this.pending.get(response.id);
    if (!pending || pending.state !== state) return;
    this.pending.delete(response.id);
    this.pendingIds.get(state)?.delete(response.id);
    clearTimeout(pending.timer);
    if (response.ok) pending.resolve(response.data);
    else pending.reject(Object.assign(new Error(response.message), { code: response.code }));
  }

  private onChildExit(state: DistroState): void {
    if (state.closed) return;
    this.failHelper(
      state,
      new Error(`WSL command helper exited in distro "${state.distro}".`),
      false,
    );
  }

  private failHelper(state: DistroState, error: Error, kill: boolean): void {
    if (state.closed) return;
    state.closed = true;
    if (!state.readySettled) {
      state.readySettled = true;
      state.rejectReady(error);
    }
    if (this.states.get(state.distro) === state) this.states.delete(state.distro);
    for (const [id, pending] of this.pending) {
      if (pending.state !== state) continue;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      this.pendingIds.get(state)?.delete(id);
      pending.reject(error);
    }
    this.pendingIds.delete(state);
    const retirement = kill
      ? this.terminateChild(state.child)
      : this.waitForChildClose(
          state.child,
          this.options.disposeTimeoutMs ?? DISPOSE_TIMEOUT_MS,
        ).then((closed) => {
          if (!closed) throw new Error("WSL command helper did not close after process exit.");
        });
    state.retirement = retirement;
    this.retiring.set(state.distro, retirement);
    void retirement.then(
      () => {
        if (this.retiring.get(state.distro) === retirement) this.retiring.delete(state.distro);
      },
      () => {
        // Keep the barrier until the child's close event confirms its pipes
        // and any inherited WSL process handles have joined.
      },
    );
  }

  private async disposeOnce(): Promise<void> {
    this.disposed = true;
    const starts = [...this.starting.values()].map((start) =>
      start.catch((error: unknown) => {
        if (error instanceof Error && error.message === "WSL command client is disposed.") return;
        throw error;
      }),
    );
    const states = [...this.states.values()];
    for (const state of states)
      this.failHelper(state, new Error("WSL command client disposed."), true);
    const results = await Promise.allSettled([
      ...this.retiring.values(),
      ...starts,
      ...states.map((state) =>
        this.waitForChildClose(
          state.child,
          this.options.disposeTimeoutMs ?? DISPOSE_TIMEOUT_MS,
        ).then((closed) => {
          if (!closed) throw new Error("WSL command helper did not confirm close during disposal.");
        }),
      ),
    ]);
    this.states.clear();
    this.pending.clear();
    this.pendingIds.clear();
    const failure = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failure) throw failure.reason;
  }

  private async terminateChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
      if (await this.waitForChildClose(child, this.options.disposeTimeoutMs ?? DISPOSE_TIMEOUT_MS))
        return;
      throw new Error("WSL command helper did not close after process exit.");
    }
    if (this.closedChildren.has(child)) {
      return;
    }
    // EOF is the helper's graceful cancellation/retirement signal. Give its
    // active native command a bounded chance to settle before signaling WSL.
    try {
      child.stdin?.end();
    } catch {
      // Continue to bounded signal escalation below.
    }
    if (await this.waitForChildClose(child, this.options.disposeTimeoutMs ?? DISPOSE_TIMEOUT_MS))
      return;
    try {
      child.kill("SIGTERM");
    } catch {
      // Confirm closure below before admitting a replacement helper.
    }
    if (await this.waitForChildClose(child, this.options.disposeTimeoutMs ?? DISPOSE_TIMEOUT_MS))
      return;
    try {
      child.kill("SIGKILL");
    } catch {
      // Confirm closure below before admitting a replacement helper.
    }
    if (!(await this.waitForChildClose(child, 1_000)))
      throw new Error("WSL command helper did not confirm exit after SIGKILL.");
  }

  private waitForChildClose(child: ChildProcess, timeoutMs: number): Promise<boolean> {
    if (this.closedChildren.has(child)) return Promise.resolve(true);
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (timer !== undefined) clearTimeout(timer);
        child.off("close", finish);
        resolve(true);
      };
      child.once("close", finish);
      timer = setTimeout(() => {
        child.off("close", finish);
        resolve(false);
      }, timeoutMs);
      timer.unref?.();
    });
  }

  private isWritable(child: ChildProcess): boolean {
    return Boolean(
      child.stdin &&
      !child.stdin.destroyed &&
      child.stdin.writable &&
      child.exitCode === null &&
      child.signalCode === null &&
      !child.killed,
    );
  }
}
