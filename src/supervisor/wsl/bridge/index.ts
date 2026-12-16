import type { ChildProcess } from "node:child_process";
import { terminateChildProcessTree } from "@/shared/processTree";
import {
  agentEventEnvelopeSchema,
  agentEventStateChangeSchema,
  type AgentEventDelivery,
} from "@/shared/contracts/agentEvent";
import { isPoracodeHookDebug } from "../../runtime/hookDebug";
import { attachLineSplitter } from "../wslChild";
import {
  launchNativeBridge,
  NATIVE_BRIDGE_VERSION,
  type NativeBridgeLaunchOptions,
} from "./nativeLaunch";

export type HookEventReceiver = (event: AgentEventDelivery) => void;

export interface WslBridgeServerOptions {
  /** Same callback shape as `HookIngress` so dispatcher logic stays unified. */
  onEvent: HookEventReceiver;
  /** Optional logger; defaults to no-op. */
  onError?: (message: string, error?: unknown) => void;
  /** Loaded sessions own hook/browser endpoints even between turns. */
  hasLiveSession?: (distro: string) => boolean;
  /** Bearer secret shared with the Windows-side `HookIngress`. */
  secret: string;
  /** Supervisor's max protocol version, exposed to the in-WSL bridge. */
  protocolVersion: number;
  /** Test seams shared with the static wslexec helper launch. */
  spawn?: NativeBridgeLaunchOptions["spawn"];
  probeArch?: NativeBridgeLaunchOptions["probeArch"];
  deploy?: NativeBridgeLaunchOptions["deploy"];
  /** Optional override for the static wslexec resource directory. */
  helpersDir?: string;
  /**
   * Maximum time to wait for the bridge to write its `boot` line. Defaults
   * to 10 seconds — enough for a cold-start `wsl.exe` invocation but bounded
   * so a stuck distro can't pin a thread spawn forever.
   */
  bootTimeoutMs?: number;
}

export interface BridgeHandle {
  /** Base URL of the in-distro server, e.g. `http://127.0.0.1:<port>`. */
  baseUrl: string;
  /** Hook-event URL plugins POST to — `${baseUrl}/v1/agent-event`. */
  hookUrl: string;
  /** Shared bearer secret used by every endpoint on this server. */
  secret: string;
}

interface BridgeState {
  child: ChildProcess;
  handle: BridgeHandle;
  version?: string;
}

const DEFAULT_BOOT_TIMEOUT_MS = 10_000;

/**
 * Owns one native in-WSL hook bridge per distro. The static wslexec binary is
 * staged under `~/.poracode/wslexec/` and spawned via `wsl.exe`.
 * Its stdout JSONL stream is parsed here:
 *
 *   {"type":"boot","port":<n>,...}        → resolves the per-distro `ready`
 *                                            promise with the loopback URL
 *   {"type":"event","payload":<envelope>} → forwarded to `options.onEvent`
 *   {"type":"error","message":"…"}        → logged via `options.onError`
 *
 * Lazy: nothing happens until `ensureBridge(distro)` is called the first
 * time. Concurrent calls share the same in-flight promise. On child exit
 * the cache entry is cleared so the next call re-stages and re-spawns.
 */
export class WslBridgeServer {
  private readonly bridges = new Map<string, BridgeState>();
  private readonly inFlight = new Map<string, Promise<BridgeHandle | undefined>>();
  private readonly disposed = new WeakSet<ChildProcess>();
  private readonly startGeneration = new Map<string, number>();
  private readonly startingChildren = new Map<string, ChildProcess>();
  private readonly bootTimeoutMs: number;
  private isDisposed = false;
  private readonly lastActivity = new Map<string, number>();
  private readonly idleTimer: ReturnType<typeof setInterval>;

  constructor(private readonly options: WslBridgeServerOptions) {
    this.bootTimeoutMs = options.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS;
    const idleTimeoutMs = 5 * 60_000;
    this.idleTimer = setInterval(() => {
      for (const distro of this.bridges.keys()) {
        if (this.options.hasLiveSession?.(distro)) {
          this.lastActivity.set(distro, Date.now());
          continue;
        }
        if (Date.now() - (this.lastActivity.get(distro) ?? Date.now()) < idleTimeoutMs) continue;
        this.releaseBridge(distro);
      }
    }, 30_000);
    this.idleTimer.unref();
  }

  /**
   * Ensure a bridge is running for `distro` and return its loopback URL.
   * Returns `undefined` when the bridge could not be brought up — the
   * caller should silently fall back to L2 (TUI parsing).
   */
  async ensureBridge(distro: string): Promise<BridgeHandle | undefined> {
    if (this.isDisposed) return undefined;
    this.lastActivity.set(distro, Date.now());
    const existing = this.bridges.get(distro);
    if (existing) {
      if (existing.version && existing.version !== NATIVE_BRIDGE_VERSION) {
        if (isPoracodeHookDebug()) {
          console.log("[supervisor] hook-debug: WSL bridge cached version mismatch, restarting", {
            distro,
            expected: NATIVE_BRIDGE_VERSION,
            actual: existing.version,
          });
        }
        this.bridges.delete(distro);
        this.disposed.add(existing.child);
        try {
          terminateChildProcessTree(existing.child);
        } catch {
          // best effort
        }
      } else {
        if (isPoracodeHookDebug()) {
          console.log("[supervisor] hook-debug: WSL bridge (cached)", {
            distro,
            baseUrl: existing.handle.baseUrl,
          });
        }
        return existing.handle;
      }
    }
    const inFlight = this.inFlight.get(distro);
    if (inFlight) return inFlight;
    const generation = this.startGeneration.get(distro) ?? 0;
    const task = this.startBridge(distro, 0, generation).catch((error) => {
      this.options.onError?.(`wsl hook bridge failed for ${distro}`, error);
      return undefined;
    });
    this.inFlight.set(distro, task);
    try {
      return await task;
    } finally {
      this.inFlight.delete(distro);
    }
  }

  async dispose(): Promise<void> {
    this.isDisposed = true;
    clearInterval(this.idleTimer);
    for (const [distro, child] of this.startingChildren) {
      this.startGeneration.set(distro, (this.startGeneration.get(distro) ?? 0) + 1);
      this.stopChild(child);
    }
    const distros = [...this.bridges.keys()];
    for (const distro of distros) {
      const state = this.bridges.get(distro);
      if (!state) continue;
      this.bridges.delete(distro);
      this.disposed.add(state.child);
      try {
        this.stopChild(state.child);
      } catch {
        // best effort
      }
    }
  }

  /** Stop Poracode's bridge process without terminating the WSL distro itself. */
  releaseBridge(distro: string): void {
    this.startGeneration.set(distro, (this.startGeneration.get(distro) ?? 0) + 1);
    const startingChild = this.startingChildren.get(distro);
    if (startingChild) this.stopChild(startingChild);
    const releaseStartedBridge = (): void => {
      const state = this.bridges.get(distro);
      if (!state) return;
      this.bridges.delete(distro);
      this.disposed.add(state.child);
      try {
        this.stopChild(state.child);
      } catch {
        // best effort
      }
    };
    void this.inFlight.get(distro)?.then(releaseStartedBridge);
    releaseStartedBridge();
  }

  private stopChild(child: ChildProcess): void {
    // EOF reaches the Linux process; killing only its Windows relay may orphan it.
    if (!child.stdin) {
      terminateChildProcessTree(child);
      return;
    }
    child.stdin.end();
    const timer = setTimeout(() => terminateChildProcessTree(child), 2_000);
    timer.unref();
    child.once("exit", () => clearTimeout(timer));
  }

  /** Spawn and wait for the native helper's versioned boot line. */
  private async startBridge(
    distro: string,
    attempt = 0,
    generation = this.startGeneration.get(distro) ?? 0,
  ): Promise<BridgeHandle | undefined> {
    let resolveBoot: (handle: BridgeHandle) => void = () => undefined;
    let rejectBoot: (error: Error) => void = () => undefined;
    const ready = new Promise<BridgeHandle>((resolve, reject) => {
      resolveBoot = resolve;
      rejectBoot = reject;
    });

    let booted = false;
    let versionAccepted = false;
    let reportedVersion: string | undefined;
    const onLine = (line: string): void => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object") return;
      const message = parsed as Record<string, unknown>;
      const type = message.type;
      if (
        type === "boot" &&
        Number.isInteger(message.port) &&
        (message.port as number) > 0 &&
        (message.port as number) <= 65_535
      ) {
        booted = true;
        if (typeof message.version === "string" && message.version.length > 0) {
          reportedVersion = message.version;
        }
        versionAccepted = reportedVersion === NATIVE_BRIDGE_VERSION;
        const baseUrl = `http://127.0.0.1:${message.port}`;
        if (isPoracodeHookDebug()) {
          console.log("[supervisor] hook-debug: WSL bridge booted in distro", {
            distro,
            port: message.port,
            version: reportedVersion ?? "(unversioned)",
            baseUrl,
          });
        }
        resolveBoot({
          baseUrl,
          hookUrl: `${baseUrl}/v1/agent-event`,
          secret: this.options.secret,
        });
        return;
      }
      if (
        !this.startWasReleased(distro, generation) &&
        versionAccepted &&
        type === "event" &&
        message.payload &&
        typeof message.payload === "object"
      ) {
        const candidate = message.payload as Record<string, unknown>;
        const envelope = agentEventEnvelopeSchema.safeParse(candidate);
        const change = agentEventStateChangeSchema.nullable().safeParse(message.change);
        if (envelope.success && change.success) {
          try {
            this.options.onEvent({ envelope: envelope.data, change: change.data });
          } catch (error) {
            this.options.onError?.("wsl hook bridge: receiver threw", error);
          }
        } else {
          const issue = !envelope.success
            ? envelope.error.issues[0]?.message
            : !change.success
              ? change.error.issues[0]?.message
              : undefined;
          this.options.onError?.(
            !envelope.success
              ? "wsl hook bridge: dropped malformed envelope"
              : "wsl hook bridge: dropped malformed state change",
            issue,
          );
        }
        return;
      }
      if (type === "error") {
        this.options.onError?.(`wsl hook bridge[${distro}]: ${String(message.message ?? "")}`);
      }
    };

    const child = await launchNativeBridge(distro, {
      secret: this.options.secret,
      protocolVersion: this.options.protocolVersion,
      ...(this.options.helpersDir ? { helpersDir: this.options.helpersDir } : {}),
      ...(this.options.probeArch ? { probeArch: this.options.probeArch } : {}),
      ...(this.options.deploy ? { deploy: this.options.deploy } : {}),
      ...(this.options.spawn ? { spawn: this.options.spawn } : {}),
      ...(process.env.PORACODE_BROWSER_MCP_URL
        ? { browserMcpUrl: process.env.PORACODE_BROWSER_MCP_URL }
        : {}),
      ...(process.env.PORACODE_BROWSER_MCP_TOKEN
        ? { browserMcpToken: process.env.PORACODE_BROWSER_MCP_TOKEN }
        : {}),
      shouldCancel: () => this.startWasReleased(distro, generation),
      onLine,
      onError: (error) => {
        if (!booted) {
          rejectBoot(error);
        }
        this.options.onError?.(`wsl hook bridge[${distro}] child error`, error);
      },
    });
    if (!child) {
      if (isPoracodeHookDebug()) {
        console.log("[supervisor] hook-debug: native WSL bridge not started", { distro });
      }
      return undefined;
    }
    if (this.startWasReleased(distro, generation)) {
      this.stopChild(child);
      return undefined;
    }
    this.startingChildren.set(distro, child);
    // A wsl.exe relay that dies before a teardown end() flushes surfaces as
    // EPIPE on stdin; the exit handler owns the verdict, so it must not
    // become an unhandled error. Other stdin errors go to onError.
    child.stdin?.on("error", (error) => {
      if ((error as NodeJS.ErrnoException).code === "EPIPE") return;
      this.options.onError?.(`wsl hook bridge[${distro}] stdin error`, error);
    });

    // For test stubs that don't wire stdout via spawnWslLineChild, attach
    // the line splitter ourselves. Production spawnWslLineChild wires it.
    if (this.options.spawn) {
      attachLineSplitter(child, { onLine });
    }

    const onExit = (): void => {
      const state = this.bridges.get(distro);
      if (state && state.child === child) {
        this.bridges.delete(distro);
      }
      if (this.startingChildren.get(distro) === child) this.startingChildren.delete(distro);
      if (booted && isPoracodeHookDebug()) {
        console.log(
          "[supervisor] hook-debug: WSL bridge child exited (will respawn on next ensure)",
          {
            distro,
          },
        );
      }
      if (!booted) {
        rejectBoot(new Error(`wsl hook bridge[${distro}] exited before boot`));
      }
    };
    child.once("exit", onExit);

    const timeout = setTimeout(() => {
      if (!booted) {
        rejectBoot(new Error(`wsl hook bridge[${distro}] boot timed out`));
        try {
          terminateChildProcessTree(child);
        } catch {
          // best effort
        }
      }
    }, this.bootTimeoutMs);
    if (typeof timeout.unref === "function") timeout.unref();

    let handle: BridgeHandle | undefined;
    try {
      handle = await ready;
    } finally {
      clearTimeout(timeout);
    }

    if (!handle) return undefined;
    if (this.startWasReleased(distro, generation)) {
      this.startingChildren.delete(distro);
      this.stopChild(child);
      return undefined;
    }
    if (this.isDisposed) {
      try {
        terminateChildProcessTree(child);
      } catch {
        // best effort
      }
      return undefined;
    }

    if (reportedVersion !== NATIVE_BRIDGE_VERSION && attempt === 0) {
      if (isPoracodeHookDebug()) {
        console.log("[supervisor] hook-debug: WSL bridge version mismatch, restarting", {
          distro,
          expected: NATIVE_BRIDGE_VERSION,
          actual: reportedVersion,
        });
      }
      child.off("exit", onExit);
      try {
        terminateChildProcessTree(child);
      } catch {
        // best effort
      }
      return this.startBridge(distro, attempt + 1, generation);
    }
    if (reportedVersion !== NATIVE_BRIDGE_VERSION) {
      this.startingChildren.delete(distro);
      this.stopChild(child);
      this.options.onError?.(
        `native WSL bridge version mismatch in ${distro}`,
        new Error(
          `Expected ${NATIVE_BRIDGE_VERSION}, received ${reportedVersion ?? "no version"}.`,
        ),
      );
      return undefined;
    }
    const bridgeState = {
      child,
      handle,
      ...(reportedVersion ? { version: reportedVersion } : {}),
    };
    this.startingChildren.delete(distro);
    this.bridges.set(distro, bridgeState);
    return handle;
  }

  private startWasReleased(distro: string, generation: number): boolean {
    return this.isDisposed || (this.startGeneration.get(distro) ?? 0) !== generation;
  }
}
