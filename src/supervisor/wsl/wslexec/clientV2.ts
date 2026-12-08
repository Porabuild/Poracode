import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { spawnWslLineChild, type WslLineChildOpts } from "../wslChild";
import { deployFilesToWslHome } from "../wslDeploy";
import { probeDistroArch } from "../runtime";
import { hasStagedWslexecHelper, wslExecBinaryPath } from "./binary";
import { createWslexecPty, type WslExecOpenRequest, type WslexecPty } from "./pty";
import {
  WSLEXEC_BINARY_NAME,
  WSLEXEC_PROTOCOL_VERSION_V2,
  WSLEXEC_SERVE_ARGS_V2,
  isWslexecEvent,
  isWslexecHello,
  isWslexecHelloV2,
  parseWslexecAttachResult,
  parseWslexecReadoptResult,
  type WslexecExecutionEvent,
  type WslexecHelloV2,
  type WslexecInventoryItem,
  type WslexecReadoptResult,
  type WslexecRequestFields,
  type WslexecResponse,
  type WslexecSpawnFields,
} from "./protocol";

/**
 * Client for the v2 `poracode-wslexec` split lifecycle: a thin launcher
 * (`--serve-v2`, what `wsl.exe` spawns) bridges stdio to a long-lived detached
 * daemon that owns every execution. The launcher is disposable: its death is
 * a transport loss, and the client reconnects with a fresh launcher, re-attaches
 * through the distro-local unix socket, and re-adopts the surviving executions.
 *
 * Daemon death remains total loss and is distinguished from launcher death by
 * the `executorInstanceId` the hello carries: a reconnect that greets with a
 * different id proves the daemon died and every execution with it, while an
 * unchanged id proves the executions survived.
 *
 * Epochs are monotonic per distro and the incarnation is random per attach.
 * The Windows execd path persists its epoch in the host custody journal, which
 * the supervisor-side executor service only ever receives as a directive; there
 * is no supervisor-owned epoch store, so this client mirrors that honestly: a
 * wall-clock-based monotonic base per distro (so a restarted supervisor starts
 * above a live daemon's remembered fence) with a bounded bump-and-retry when a
 * stale attachment still holds a higher epoch.
 */

export interface WslexecV2ClientOptions {
  /** Test seam: replace the `wsl.exe` spawner. */
  spawn?: (opts: WslLineChildOpts) => ChildProcess;
  /** Test seam: replace staging. Return value shape mirrors deployFilesToWslHome. */
  deploy?: (
    distro: string,
    files: { src: string; relDest: string }[],
  ) => Promise<{ home: string; linuxBaseDir: string } | null>;
  /** Test seam: replace the arch probe. */
  probeArch?: (distro: string) => Promise<"x64" | "arm64" | null>;
  /** Test seam / override for the helpers resources dir. */
  helpersDir?: string;
  /** Timeout for request/response lines. Defaults to 30s. */
  requestTimeoutMs?: number;
  /** Timeout waiting for a fresh launcher's hello line. Defaults to 20s. */
  helloTimeoutMs?: number;
  /** Reconnect backoff schedule after the launcher dies. */
  reconnectDelaysMs?: readonly number[];
  /** Lease renewal cadence while attached. Defaults to 5s. */
  renewIntervalMs?: number;
  /** Test seam: deterministic epoch base per distro. */
  epochSeed?: (distro: string) => number;
  onError?: (message: string, error?: unknown) => void;
}

/** Per-execution continuity state the v2 pty supplies at spawn. */
export interface WslexecExecutionContinuity {
  /** Highest execution-absolute byte position the host has received contiguously. */
  readoptHighWater(): number;
}

interface PendingRequest {
  resolve: (response: WslexecResponse) => void;
  timer: ReturnType<typeof setTimeout>;
  session: LauncherSession;
  op: WslexecRequestFields["op"];
  /** Runs synchronously before the promise resolves, so early events route. */
  onResponse?: (response: WslexecResponse) => void;
}

interface LauncherSession {
  state: DistroState;
  child: ChildProcess;
  hello?: WslexecHelloV2;
  attached: boolean;
  closed: boolean;
  epoch: number;
  incarnation: string;
  inventory: readonly WslexecInventoryItem[];
  renewTimer?: ReturnType<typeof setTimeout> | undefined;
  readonly helloPromise: Promise<WslexecHelloV2>;
  readonly resolveHello: (hello: WslexecHelloV2) => void;
  readonly rejectHello: (error: Error) => void;
}

interface DistroState {
  distro: string;
  binaryPath?: string | undefined;
  session?: LauncherSession | undefined;
  starting?: Promise<LauncherSession | undefined> | undefined;
  reconnectTimer?: ReturnType<typeof setTimeout> | undefined;
  reconnectAttempts: number;
  everAttached: boolean;
  unsupported: boolean;
  disposed: boolean;
  epoch: number;
  incarnation?: string | undefined;
  executorInstanceId?: string | undefined;
  inventory: readonly WslexecInventoryItem[];
}

interface LiveExecution {
  executionId: string;
  distro: string;
  listener: (event: WslexecExecutionEvent) => void;
  continuity?: WslexecExecutionContinuity;
  streamGenerationId: string;
  rootId?: string | undefined;
  /** Daemon-reported pid for the execution, when known. */
  pid?: number | undefined;
  /** Highest host-durable (ledger-acknowledged) execution-absolute byte position. */
  ackedHighWater: number;
  /**
   * Highest output position this connection has delivered in the current stream
   * generation. A replacement generation resets it to the daemon's retained
   * origin, because pre-replacement positions no longer describe that stream.
   */
  outputCursor: number;
  /**
   * Recovery adoption buffers every event until the caller has reconstructed
   * the pty and attached the recovered session; replay must never be decoded
   * into a pty with no data listeners.
   */
  adoptionBuffer?: WslexecExecutionEvent[] | undefined;
  /** Inventory-recorded exit delivered only after its replay tail arrived. */
  exitAfter?: { exitCode?: number; signal?: number | string; to: number } | undefined;
  /** Writes buffered while the launcher is being replaced; bounded. */
  pendingWrites: WslexecRequestFields[];
}

/** Optional durable-stream state supplied by host-restart recovery. */
export interface WslexecAdoptOptions {
  /** Host ledger high-water; a missing ledger row passes 0 with a random generation. */
  highWater: number;
  /** Ledger generation; a missing row passes a random id so the daemon replaces. */
  streamGenerationId: string;
}

export interface WslexecFinalRecord {
  /** The daemon's final record ended with a retirement proof (not unresolved). */
  retired: boolean;
  exitCode?: number | undefined;
  signal?: number | string | undefined;
}

export interface WslexecAdoption {
  readopted: Extract<WslexecReadoptResult, { verdict: "preserved" | "replaced" }>;
  executorInstanceId?: string | undefined;
  pid?: number | undefined;
  /**
   * Set when the daemon served the readopt from a final record: the execution
   * retired after the inventory snapshot. The caller must collect the final
   * record instead of attaching a live pty.
   */
  final?: WslexecFinalRecord | undefined;
}

export type WslexecAdoptResult =
  | { ok: true; adoption: WslexecAdoption }
  | { ok: false; response: WslexecResponse };

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const ACK_TIMEOUT_MS = 10_000;
const DEFAULT_HELLO_TIMEOUT_MS = 20_000;
const DEFAULT_RENEW_INTERVAL_MS = 5_000;
const DEFAULT_RECONNECT_DELAYS_MS = [100, 250, 500, 1_000, 2_000, 4_000, 8_000] as const;
const MAX_PENDING_WRITES = 1_024;

function errorResponse(id: number, code: string, detail: string): WslexecResponse {
  return { id, ok: false, error: { code, detail } };
}

/** Safe-integer high-water coercion; a malformed provider value becomes 0 (full replay). */
function clampHighWater(value: number): number {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export class WslexecV2Client {
  private readonly states = new Map<string, DistroState>();
  private readonly live = new Map<string, LiveExecution>();
  /**
   * Execution ids owned by an in-flight host-restart adoption. The id is
   * reserved before any await so a launcher reconnect cannot reconcile the
   * half-built entry as a stale or foreign execution.
   */
  private readonly adopting = new Set<string>();
  private readonly pending = new Map<number, PendingRequest>();
  private readonly unsupported = new Set<string>();
  private nextId = 1;
  private disposed = false;
  private disposePromise: Promise<void> | undefined;

  constructor(private readonly options: WslexecV2ClientOptions = {}) {}

  private log(message: string, error?: unknown): void {
    this.options.onError?.(message, error);
  }

  isSupported(distro: string): boolean {
    return !this.unsupported.has(distro);
  }

  /**
   * Synchronous admission probe for the pty factory. The staged binary ships
   * the split v2 lifecycle; a distro that already spoke a mismatched protocol
   * stays refused for the process lifetime.
   */
  isAvailable(distro: string): boolean {
    if (this.disposed || !this.isSupported(distro)) return false;
    return hasStagedWslexecHelper(this.options.helpersDir);
  }

  /**
   * Continuity capability for the location. Host-side gating cannot yet see
   * the wire version before a handshake, so staging is the capability witness
   * and a v1 handshake pins the distro unsupported exactly like v1 does.
   */
  isContinuityAvailable(distro: string): boolean {
    return this.isAvailable(distro);
  }

  private stateFor(distro: string): DistroState {
    let state = this.states.get(distro);
    if (!state) {
      // Windows persists its root epoch in the host custody journal; the
      // supervisor-side executor service only ever receives it as a directive,
      // so there is no supervisor-owned epoch store to reuse. WSL mirrors that
      // with a wall-clock-based base: strictly increasing across supervisor
      // restarts (milliseconds times a per-epoch budget) and bumped further by
      // the attach retry below if a stale daemon fence is still higher.
      state = {
        distro,
        reconnectAttempts: 0,
        everAttached: false,
        unsupported: false,
        disposed: false,
        epoch: clampHighWater(this.options.epochSeed?.(distro) ?? Date.now() * 4_096),
        inventory: [],
      };
      this.states.set(distro, state);
    }
    return state;
  }

  private async ensureSession(distro: string): Promise<LauncherSession | undefined> {
    if (this.disposed) return undefined;
    const state = this.stateFor(distro);
    if (state.unsupported || state.disposed) return undefined;
    const current = state.session;
    if (current?.attached && !current.closed) return current;
    if (state.starting) return state.starting;
    const starting = this.connect(state)
      .catch((error) => {
        this.log(`[wslexec-v2] connection failed in "${distro}"`, error);
        return undefined;
      })
      .finally(() => {
        state.starting = undefined;
      });
    state.starting = starting;
    const session = await starting;
    if (!session && state.everAttached && !this.disposed && !state.disposed)
      this.scheduleReconnect(state, new Error(`wslexec reconnect failed in distro "${distro}"`));
    return session;
  }

  private async connect(state: DistroState): Promise<LauncherSession | undefined> {
    if (this.disposed || state.unsupported) return undefined;
    const binary = await this.resolveBinary(state);
    if (!binary || this.disposed) return undefined;
    const spawn = this.options.spawn ?? spawnWslLineChild;
    let child: ChildProcess;
    const holder: { session?: LauncherSession } = {};
    try {
      child = spawn({
        distro: state.distro,
        argv: [binary, ...WSLEXEC_SERVE_ARGS_V2],
        stdin: "pipe",
        onLine: (line) => {
          const current = holder.session;
          if (current) this.onLine(state, current, line);
        },
        onError: (error) => {
          this.log(`[wslexec-v2] launcher error in "${state.distro}"`, error);
          const session = state.session;
          if (session) this.onLauncherLost(state, session, error);
        },
      });
    } catch (error) {
      this.log(`[wslexec-v2] launcher spawn failed in "${state.distro}"`, error);
      return undefined;
    }
    const helloResult = Promise.withResolvers<WslexecHelloV2>();
    void helloResult.promise.catch(() => {});
    const session: LauncherSession = {
      state,
      child,
      attached: false,
      closed: false,
      epoch: state.epoch,
      incarnation: "",
      inventory: [],
      helloPromise: helloResult.promise,
      resolveHello: helloResult.resolve,
      rejectHello: helloResult.reject,
    };
    state.session = session;
    holder.session = session;
    child.stdin?.on("error", (error) => {
      this.log(`[wslexec-v2] launcher stdin failed in "${state.distro}"`, error);
      this.onLauncherLost(state, session, error);
    });
    child.on("exit", () => {
      this.onLauncherLost(
        state,
        session,
        new Error(`wslexec launcher exited in distro "${state.distro}"`),
      );
    });

    const timer = setTimeout(() => {
      session.rejectHello(
        new Error(`wslexec launcher hello timed out in distro "${state.distro}"`),
      );
    }, this.options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS);
    timer.unref?.();
    let hello: WslexecHelloV2;
    try {
      hello = await session.helloPromise;
    } catch (error) {
      clearTimeout(timer);
      this.onLauncherLost(
        state,
        session,
        error instanceof Error ? error : new Error(String(error)),
      );
      try {
        child.kill();
      } catch {
        // Already dead.
      }
      return undefined;
    } finally {
      clearTimeout(timer);
    }
    if (
      hello.helper !== "poracode-wslexec" ||
      hello.protocolVersion !== WSLEXEC_PROTOCOL_VERSION_V2
    ) {
      // Cross-version mating is forbidden exactly as on the Windows executor.
      state.unsupported = true;
      this.unsupported.add(state.distro);
      this.log(
        `[wslexec-v2] protocol mismatch in "${state.distro}" (helper "${hello.helper}", version ${hello.protocolVersion}); controlled WSL execution stays refused`,
      );
      this.failPendingFor(
        session,
        new Error(`wslexec protocol mismatch in distro "${state.distro}"`),
        "EPROTOCOL",
      );
      try {
        child.kill();
      } catch {
        // Already dead.
      }
      return undefined;
    }
    session.hello = hello;
    if (this.disposed) {
      try {
        child.kill();
      } catch {
        // Already dead.
      }
      return undefined;
    }
    const attached = await this.attach(state, session);
    if (!attached) {
      try {
        child.kill();
      } catch {
        // Already dead.
      }
      if (!state.unsupported) {
        this.onLauncherLost(
          state,
          session,
          new Error(`wslexec attach failed in distro "${state.distro}"`),
        );
      }
    }
    return attached ? session : undefined;
  }

  private async resolveBinary(state: DistroState): Promise<string | undefined> {
    if (state.binaryPath) return state.binaryPath;
    const probe = this.options.probeArch ?? ((d: string) => probeDistroArch(d, false, undefined));
    const arch = await probe(state.distro).catch(() => null);
    if (!arch) {
      this.log(`[wslexec-v2] cannot detect architecture for distro "${state.distro}"`);
      return undefined;
    }
    const binary = wslExecBinaryPath(arch, this.options.helpersDir);
    if (!binary) {
      this.log(`[wslexec-v2] no staged binary for linux-${arch}`);
      return undefined;
    }
    const deploy =
      this.options.deploy ??
      ((d: string, files: { src: string; relDest: string }[]) => deployFilesToWslHome(d, files));
    const deployed = await deploy(state.distro, [
      { src: binary, relDest: `wslexec/${WSLEXEC_BINARY_NAME}` },
    ]).catch((error) => {
      this.log(`[wslexec-v2] staging failed for "${state.distro}"`, error);
      return null;
    });
    if (!deployed) return undefined;
    state.binaryPath = `${deployed.linuxBaseDir}/wslexec/${WSLEXEC_BINARY_NAME}`;
    return state.binaryPath;
  }

  /** Attach with a higher epoch; the daemon fences every older attachment. */
  private async attach(state: DistroState, session: LauncherSession): Promise<boolean> {
    if (this.disposed) return false;
    let response: WslexecResponse;
    // A stale daemon fence can still be higher than a wall-clock base (for
    // example a prior process with a future clock). EFENCED on attach is
    // unambiguous, so jump the epoch far past any plausible stale value and
    // retry a bounded number of times instead of refusing a live distro.
    for (let attempt = 0; ; attempt++) {
      const epoch = state.epoch + 1;
      state.epoch = epoch;
      const incarnation = randomUUID();
      session.epoch = epoch;
      session.incarnation = incarnation;
      response = await this.writeRequest(
        session,
        this.nextId++,
        {
          op: "attach",
          protocolVersion: WSLEXEC_PROTOCOL_VERSION_V2,
          epoch,
          incarnation,
        },
        this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      );
      if (response.ok || response.error?.code !== "EFENCED" || attempt >= 2) break;
      state.epoch += 2 ** 32;
      this.log(
        `[wslexec-v2] attach epoch was fenced in "${state.distro}"; retrying above the stale attachment`,
      );
    }
    if (!response.ok) {
      if (response.error?.code === "EPROTOCOL") {
        state.unsupported = true;
        this.unsupported.add(state.distro);
      }
      this.log(
        `[wslexec-v2] attach failed in "${state.distro}": ${response.error?.detail ?? "unknown error"}`,
      );
      return false;
    }
    const result = parseWslexecAttachResult(response.result);
    if (!result) {
      this.log(`[wslexec-v2] attach inventory was malformed in "${state.distro}"`);
      this.onLauncherLost(state, session, new Error("wslexec attach inventory was malformed."));
      return false;
    }
    if (
      state.executorInstanceId !== undefined &&
      result.executorInstanceId !== state.executorInstanceId
    ) {
      // A new daemon instance id proves the daemon died: nothing survived.
      this.declareDaemonLoss(
        state,
        new Error(
          `wslexec daemon was replaced in distro "${state.distro}"; executions did not survive`,
        ),
      );
    }
    state.executorInstanceId = result.executorInstanceId;
    state.inventory = result.inventory;
    session.inventory = result.inventory;
    session.attached = true;
    state.everAttached = true;
    state.reconnectAttempts = 0;
    await this.reconcileInventory(state, session, result.inventory);
    if (session.closed) return false;
    this.startRenewal(state, session);
    return true;
  }

  /**
   * Match the daemon inventory against tracked executions. Every survivor is
   * re-adopted at its host high-water so the daemon replays exactly the bytes
   * the host does not durably hold; anything missing is reported as lost.
   */
  private async reconcileInventory(
    state: DistroState,
    session: LauncherSession,
    inventory: readonly WslexecInventoryItem[],
  ): Promise<void> {
    const byId = new Map(inventory.map((item) => [item.executionId, item]));
    for (const execution of [...this.live.values()]) {
      if (execution.distro !== state.distro) continue;
      // An in-flight host-restart adoption owns this id until its readopt and
      // final-record probe settle; reconciliation must not race a second
      // readopt or decide the half-built entry is foreign.
      if (this.adopting.has(execution.executionId)) continue;
      const item = byId.get(execution.executionId);
      if (!item) {
        this.live.delete(execution.executionId);
        execution.listener({
          type: "daemon-lost",
          error: new Error(
            `WSL execution "${execution.executionId}" is absent from the daemon inventory after reconnect`,
          ),
        });
        continue;
      }
      execution.rootId = session.hello?.executorInstanceId ?? execution.rootId;
      if (item.retired === true || item.state === "retired" || item.state === "unresolved") {
        // The final record replays its retained tail, then the recorded
        // exit/retirement events, all before the acknowledgement. Nothing is
        // fabricated from the inventory: a released record still reports its
        // recorded exit as the only honest fallback.
        const collected = await this.writeRequest(
          session,
          this.nextId++,
          { op: "collect-final", executionId: execution.executionId },
          this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        );
        if (session.closed) return;
        if (!collected.ok) {
          this.live.delete(execution.executionId);
          if (item.exitCode !== undefined)
            execution.listener({
              type: "exited",
              exitCode: item.exitCode,
              ...(item.signal !== undefined ? { signal: item.signal } : {}),
            });
          this.log(
            `[wslexec-v2] final record collection was refused for execution "${execution.executionId}": ${collected.error?.detail ?? "unknown error"}`,
          );
        }
        continue;
      }
      const highWater = this.readoptHighWater(execution);
      const response = await this.writeRequest(
        session,
        this.nextId++,
        {
          op: "readopt",
          executionId: execution.executionId,
          highWater,
          streamGenerationId: execution.streamGenerationId,
        },
        this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        // The replay frames follow the response on the same line stream, so
        // the generation in effect must be adopted synchronously here; a
        // later continuation would let replay commit under the old identity.
        (reply) => {
          if (!reply.ok) return;
          const readopted = parseWslexecReadoptResult(reply.result);
          if (!readopted) return;
          if (readopted.verdict === "replaced") this.adoptReplacementStream(execution, readopted);
          else execution.streamGenerationId = readopted.streamGenerationId;
        },
      );
      if (session.closed) return;
      if (!response.ok) {
        this.live.delete(execution.executionId);
        execution.listener({
          type: "daemon-lost",
          error: new Error(
            `WSL execution "${execution.executionId}" could not be re-adopted: ${response.error?.detail ?? "unknown error"}`,
          ),
        });
        continue;
      }
      const readopted = parseWslexecReadoptResult(response.result);
      if (!readopted) {
        this.live.delete(execution.executionId);
        execution.listener({
          type: "daemon-lost",
          error: new Error(
            `WSL execution "${execution.executionId}" returned a malformed re-adoption verdict`,
          ),
        });
        continue;
      }
      // The daemon does not re-emit an exit it already announced while the
      // launcher was dead, so the inventory's recorded exit is delivered only
      // after the replay tail reaches retainedTo; otherwise the pty would see
      // post-exit output.
      if (item.exitCode !== undefined || item.signal !== undefined) {
        const exit = {
          ...(item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
          ...(item.signal !== undefined ? { signal: item.signal } : {}),
        };
        if (item.retainedTo <= execution.outputCursor) {
          execution.listener({ type: "exited", ...exit });
        } else {
          execution.exitAfter = { ...exit, to: item.retainedTo };
        }
      }
    }
    for (const execution of this.live.values()) {
      if (execution.distro !== state.distro || execution.pendingWrites.length === 0) continue;
      if (!session.attached) return;
      const writes = execution.pendingWrites.splice(0);
      for (const write of writes) {
        if (!session.attached) {
          execution.pendingWrites.push(write);
          break;
        }
        void this.writeRequest(session, this.nextId++, write, ACK_TIMEOUT_MS).then((response) =>
          this.logWriteFailure(execution.executionId, write.op, response),
        );
      }
    }
  }

  /**
   * The re-adoption high-water: the host's durable ledger position when an
   * acknowledgement has established it, never more than the bytes the decoder
   * actually received. Falling back to the received high-water only covers the
   * window before the first commit; the daemon's retained range is still
   * authority for what it replays.
   */
  private readoptHighWater(execution: LiveExecution): number {
    const received = clampHighWater(execution.continuity?.readoptHighWater() ?? 0);
    const durable = clampHighWater(execution.ackedHighWater);
    return durable > 0 ? Math.min(received, durable) : received;
  }

  /**
   * Adopt a replacement stream generation. The daemon mints a fresh generation
   * exactly when it cannot preserve the host's position (its retention dropped
   * bytes, or the host named a stale generation), so the host's byte accounting
   * starts over at the daemon's retained origin: the pre-replacement cursor and
   * acknowledgement can never describe the new generation, its replay is the
   * authoritative new stream beginning at its own positions, and the pty is
   * told before the replay frames route so it resets its decoder and accepts
   * the replacement instead of refusing it as a continuity gap.
   */
  private adoptReplacementStream(execution: LiveExecution, readopted: WslexecReadoptResult): void {
    execution.streamGenerationId = readopted.streamGenerationId;
    execution.outputCursor = readopted.retainedFrom;
    execution.ackedHighWater = readopted.retainedFrom;
    this.log(
      `[wslexec-v2] execution "${execution.executionId}" was re-adopted with a replacement stream generation`,
    );
    this.emitEvent(execution, {
      type: "stream-replaced",
      streamGenerationId: readopted.streamGenerationId,
      retainedFrom: readopted.retainedFrom,
      retainedTo: readopted.retainedTo,
    });
  }

  private startRenewal(state: DistroState, session: LauncherSession): void {
    if (session.renewTimer) return;
    session.renewTimer = setInterval(() => {
      if (!session.attached || session.closed || this.disposed) return;
      void this.writeRequest(session, this.nextId++, { op: "renew" }, ACK_TIMEOUT_MS).then(
        (response) => {
          if (!response.ok && response.error?.code !== "ETIMEOUT")
            this.log(
              `[wslexec-v2] renew failed in "${state.distro}": ${response.error?.detail ?? "unknown error"}`,
            );
        },
      );
    }, this.options.renewIntervalMs ?? DEFAULT_RENEW_INTERVAL_MS);
    session.renewTimer.unref?.();
  }

  private scheduleReconnect(state: DistroState, cause: Error): void {
    if (state.disposed || state.unsupported || this.disposed) return;
    if (state.reconnectTimer) return;
    const delays = this.options.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS;
    if (state.reconnectAttempts >= delays.length) {
      this.declareDaemonLoss(
        state,
        new Error(
          `wslexec reconnection failed in distro "${state.distro}" after ${state.reconnectAttempts} attempts: ${cause.message}`,
        ),
      );
      return;
    }
    const delay = delays[Math.min(state.reconnectAttempts, delays.length - 1)]!;
    state.reconnectAttempts++;
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = undefined;
      void this.ensureSession(state.distro);
    }, delay);
    state.reconnectTimer.unref?.();
  }

  private onLauncherLost(state: DistroState, session: LauncherSession, cause: Error): void {
    if (session.closed) return;
    session.closed = true;
    session.attached = false;
    session.rejectHello(cause);
    clearInterval(session.renewTimer);
    if (state.session === session) state.session = undefined;
    this.failPendingFor(session, cause);
    if (this.disposed || state.disposed) return;
    try {
      session.child.kill();
    } catch {
      // Already dead.
    }
    // Only a session that ever attached has executions worth re-adopting;
    // a first-connect failure is reported to the caller instead of retried.
    if (state.everAttached) this.scheduleReconnect(state, cause);
  }

  /** Total loss: every execution on this daemon instance is gone. */
  private declareDaemonLoss(state: DistroState, error: Error): void {
    for (const execution of [...this.live.values()]) {
      if (execution.distro !== state.distro) continue;
      this.emitEvent(execution, { type: "daemon-lost", error });
      if (!execution.adoptionBuffer) this.live.delete(execution.executionId);
    }
    state.inventory = [];
    state.executorInstanceId = undefined;
    this.log(`[wslexec-v2] ${error.message}`, error);
  }

  private onLine(state: DistroState, session: LauncherSession, line: string): void {
    if (session.closed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.log("[wslexec-v2] ignoring non-JSON launcher output", line.slice(0, 200));
      return;
    }
    if (isWslexecHelloV2(parsed) || (!session.hello && isWslexecHello(parsed))) {
      if (session.hello) {
        this.log("[wslexec-v2] ignoring duplicate hello");
        return;
      }
      session.hello = parsed as WslexecHelloV2;
      session.resolveHello(parsed as WslexecHelloV2);
      return;
    }
    if (isWslexecEvent(parsed)) {
      this.onEvent(state, parsed);
      return;
    }
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as { id?: unknown }).id === "number"
    ) {
      this.onResponse(state, session, parsed as WslexecResponse);
      return;
    }
    this.log("[wslexec-v2] ignoring unrecognized launcher output", line.slice(0, 200));
  }

  private onResponse(
    state: DistroState,
    session: LauncherSession,
    response: WslexecResponse,
  ): void {
    const entry = this.pending.get(response.id);
    if (!entry || entry.session !== session) return;
    this.pending.delete(response.id);
    clearTimeout(entry.timer);
    entry.onResponse?.(response);
    entry.resolve(response);
    if (!response.ok && response.error?.code === "EFENCED") {
      if (entry.op === "attach") return;
      // A newer attach fenced this connection: writes on it are dead letters.
      this.log(`[wslexec-v2] connection was fenced in "${state.distro}": ${response.error.detail}`);
      for (const execution of this.live.values()) {
        if (execution.distro !== state.distro) continue;
        this.emitEvent(execution, {
          type: "fenced",
          detail: response.error.detail,
        });
      }
      this.onLauncherLost(state, session, new Error("wslexec connection was fenced."));
    } else if (!response.ok && response.error?.code === "EPROTOCOL") {
      state.unsupported = true;
      this.unsupported.add(state.distro);
      this.onLauncherLost(state, session, new Error("wslexec protocol failure."));
    }
  }

  private onEvent(state: DistroState, event: { event: string; executionId: string }): void {
    const execution = this.live.get(event.executionId);
    if (!execution || execution.distro !== state.distro) return;
    switch (event.event) {
      case "output": {
        const output = event as {
          dataBase64?: unknown;
          from?: unknown;
          to?: unknown;
        };
        if (typeof output.dataBase64 !== "string") {
          this.log("[wslexec-v2] ignoring malformed output event");
          return;
        }
        const data = Buffer.from(output.dataBase64, "base64");
        if (
          typeof output.from !== "number" ||
          typeof output.to !== "number" ||
          !Number.isSafeInteger(output.from) ||
          !Number.isSafeInteger(output.to) ||
          output.to - output.from !== data.length
        ) {
          this.log(
            `[wslexec-v2] ignoring output event with invalid absolute positions for execution "${event.executionId}"`,
          );
          return;
        }
        this.emitEvent(execution, {
          type: "output",
          data,
          from: output.from,
          to: output.to,
        });
        execution.outputCursor = Math.max(execution.outputCursor, output.to);
        if (execution.exitAfter && output.to >= execution.exitAfter.to)
          this.deliverPendingExit(execution);
        return;
      }
      case "exited": {
        const exited = event as { exitCode?: unknown; signal?: unknown };
        execution.exitAfter = undefined;
        this.emitEvent(execution, {
          type: "exited",
          ...(typeof exited.exitCode === "number" ? { exitCode: exited.exitCode } : {}),
          ...(typeof exited.signal === "number" || typeof exited.signal === "string"
            ? { signal: exited.signal }
            : {}),
        });
        return;
      }
      case "retired":
        this.deliverPendingExit(execution);
        this.emitEvent(execution, { type: "retired" });
        // An adoption keeps the entry addressable until the recovered pty is
        // released; its finish path forgets the execution afterwards.
        if (!execution.adoptionBuffer) this.live.delete(event.executionId);
        return;
      case "retirement-unresolved": {
        this.deliverPendingExit(execution);
        const detail = (event as { detail?: unknown }).detail;
        this.emitEvent(execution, {
          type: "retirement-unresolved",
          detail:
            typeof detail === "string"
              ? detail
              : "the daemon could not prove descendant retirement",
        });
        return;
      }
    }
  }

  /**
   * Deliver one event to the execution's consumer, or buffer it while a
   * host-restart adoption is reconstructing the pty and recovered session.
   */
  private emitEvent(execution: LiveExecution, event: WslexecExecutionEvent): void {
    const buffer = execution.adoptionBuffer;
    if (buffer) buffer.push(event);
    else execution.listener(event);
  }

  private deliverPendingExit(execution: LiveExecution): void {
    const pending = execution.exitAfter;
    if (!pending) return;
    execution.exitAfter = undefined;
    this.emitEvent(execution, {
      type: "exited",
      ...(pending.exitCode !== undefined ? { exitCode: pending.exitCode } : {}),
      ...(pending.signal !== undefined ? { signal: pending.signal } : {}),
    });
  }

  private failPendingFor(session: LauncherSession, error: Error, code = "EDAEMON"): void {
    for (const [id, entry] of [...this.pending]) {
      if (entry.session !== session) continue;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.resolve({ id, ok: false, error: { code, detail: error.message } });
    }
  }

  private writeRequest(
    session: LauncherSession,
    id: number,
    request: WslexecRequestFields,
    timeoutMs: number,
    onResponse?: (response: WslexecResponse) => void,
  ): Promise<WslexecResponse> {
    const stdin = session.child.stdin;
    if (
      session.closed ||
      !stdin ||
      session.child.exitCode !== null ||
      session.child.killed ||
      stdin.destroyed ||
      !stdin.writable
    ) {
      return Promise.resolve(
        errorResponse(id, "EDAEMON", "wslexec launcher is not accepting requests"),
      );
    }
    return new Promise<WslexecResponse>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(errorResponse(id, "ETIMEOUT", "wslexec request timed out"));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve,
        timer,
        session,
        op: request.op,
        ...(onResponse ? { onResponse } : {}),
      });
      try {
        stdin.write(`${JSON.stringify({ id, request })}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.log("[wslexec-v2] failed to write request", error);
        resolve(errorResponse(id, "EDAEMON", "wslexec control write failed"));
      }
    });
  }

  async spawnExecution(
    distro: string,
    fields: Omit<WslexecSpawnFields, "op">,
    listener: (event: WslexecExecutionEvent) => void,
    continuity?: WslexecExecutionContinuity,
  ): Promise<WslexecResponse> {
    const state = this.stateFor(distro);
    const session = await this.ensureSession(distro);
    if (!session || !this.isSupported(distro)) {
      return errorResponse(
        0,
        this.isSupported(distro) ? "EUNAVAIL" : "EPROTOCOL",
        `wslexec is unavailable for distro "${distro}"`,
      );
    }
    const id = this.nextId++;
    const timeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const response = await this.writeRequest(
      session,
      id,
      { op: "spawn", ...fields },
      timeoutMs,
      (reply) => {
        const executionId = reply.ok ? reply.result?.executionId : undefined;
        if (typeof executionId !== "string" || executionId.length === 0) return;
        if (fields.executionId && executionId !== fields.executionId) return;
        const reportedGeneration = reply.result?.streamGenerationId;
        const streamGenerationId =
          typeof reportedGeneration === "string" && reportedGeneration.length > 0
            ? reportedGeneration
            : (fields.executionId ?? executionId);
        // Register synchronously inside response dispatch so output lines that
        // share the same stdout chunk are never dropped.
        this.live.set(executionId, {
          executionId,
          distro,
          listener,
          streamGenerationId,
          ...(continuity ? { continuity } : {}),
          ...(state.executorInstanceId ? { rootId: state.executorInstanceId } : {}),
          ...(typeof reply.result?.pid === "number" ? { pid: reply.result.pid } : {}),
          ackedHighWater: 0,
          outputCursor: 0,
          pendingWrites: [],
        });
      },
    );
    if (response.ok && fields.executionId && response.result?.executionId !== fields.executionId) {
      const minted = response.result?.executionId;
      this.log(
        `[wslexec-v2] daemon minted execution id "${String(minted)}" for requested "${fields.executionId}"`,
      );
      if (typeof minted === "string") this.sendRawClose(distro, minted, "force");
      return errorResponse(
        response.id,
        "EPROTOCOL",
        "wslexec spawn response did not preserve the requested execution id",
      );
    }
    if (response.error?.code === "ETIMEOUT" && fields.executionId) {
      // The daemon may have admitted the execution without the ack reaching
      // us; force-close by the identity we supplied so no orphan survives.
      this.sendRawClose(distro, fields.executionId, "force");
    }
    return response;
  }

  /**
   * Attach once and expose the daemon inventory barrier to host-restart
   * recovery. This is an explicit attach, not a spawn: executions are only
   * claimed by the daemon when a readopt follows, so an inventory read cannot
   * steal custody from another attachment.
   */
  async ensureAttached(
    distro: string,
  ): Promise<
    { executorInstanceId: string; inventory: readonly WslexecInventoryItem[] } | undefined
  > {
    if (this.disposed || !this.isSupported(distro)) return undefined;
    const session = await this.ensureSession(distro);
    if (!session?.attached || !session.hello) return undefined;
    return {
      executorInstanceId: session.hello.executorInstanceId,
      inventory: session.inventory,
    };
  }

  /**
   * Recover one execution that the host already owned before its process
   * restarted. The ledger high-water and generation are the host's durable
   * truth; a missing ledger row is represented by `highWater: 0` plus a random
   * generation, which the daemon answers with a replacement (never continuity).
   *
   * Events, including the replacement notice and the replay frames that follow
   * the readopt response, are buffered until `releaseAdoptedExecution` is
   * called. That ordering is what lets the supervisor rebuild the pty and
   * rehydrate the recovered session without dropping or duplicating replay.
   */
  async adoptExecution(
    distro: string,
    executionId: string,
    options: WslexecAdoptOptions,
    continuity?: WslexecExecutionContinuity,
  ): Promise<WslexecAdoptResult> {
    if (this.live.has(executionId) || this.adopting.has(executionId)) {
      return {
        ok: false,
        response: errorResponse(
          0,
          "EIDENTITY",
          `wslexec execution "${executionId}" is already tracked`,
        ),
      };
    }
    // Reserve before any await: a reconnect's inventory reconciliation must
    // never treat this id as a foreign entry while its readopt is in flight.
    this.adopting.add(executionId);
    try {
      const state = this.stateFor(distro);
      const session = await this.ensureSession(distro);
      if (!session || !this.isSupported(distro)) {
        return {
          ok: false,
          response: errorResponse(
            0,
            this.isSupported(distro) ? "EUNAVAIL" : "EPROTOCOL",
            `wslexec is unavailable for distro "${distro}"`,
          ),
        };
      }
      const item = session.inventory.find((entry) => entry.executionId === executionId);
      if (!item) {
        return {
          ok: false,
          response: errorResponse(
            0,
            "ENOEXECUTION",
            `wslexec execution "${executionId}" is absent from the daemon inventory`,
          ),
        };
      }
      const highWater = clampHighWater(options.highWater);
      const buffer: WslexecExecutionEvent[] = [];
      const execution: LiveExecution = {
        executionId,
        distro,
        listener: (event) => {
          buffer.push(event);
        },
        adoptionBuffer: buffer,
        ...(continuity ? { continuity } : {}),
        streamGenerationId: options.streamGenerationId,
        ...(state.executorInstanceId ? { rootId: state.executorInstanceId } : {}),
        pid: item.pid,
        ackedHighWater: highWater,
        outputCursor: highWater,
        pendingWrites: [],
      };
      this.live.set(executionId, execution);
      try {
        const response = await this.writeRequest(
          session,
          this.nextId++,
          {
            op: "readopt",
            executionId,
            highWater,
            streamGenerationId: options.streamGenerationId,
          },
          this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
          (reply) => {
            if (!reply.ok) return;
            const readopted = parseWslexecReadoptResult(reply.result);
            if (!readopted) return;
            if (readopted.verdict === "replaced") this.adoptReplacementStream(execution, readopted);
            else execution.streamGenerationId = readopted.streamGenerationId;
          },
        );
        if (session.closed || !response.ok) {
          this.live.delete(executionId);
          return { ok: false, response };
        }
        const readopted = parseWslexecReadoptResult(response.result);
        if (!readopted) {
          this.live.delete(executionId);
          return {
            ok: false,
            response: errorResponse(
              response.id,
              "EPROTOCOL",
              "wslexec re-adoption returned a malformed verdict",
            ),
          };
        }
        // A readopt served from a final record is indistinguishable in the
        // verdict alone: the daemon retired the execution after the inventory
        // snapshot and will never attach a live lifecycle. Probe the final
        // record now. `EINVAL` is the daemon's "no collectable record" answer
        // for a live execution; every other failure means the state is
        // unproven and the adoption must not pretend otherwise.
        const probe = await this.writeRequest(
          session,
          this.nextId++,
          { op: "collect-final", executionId },
          this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        );
        if (session.closed || (!probe.ok && probe.error?.code !== "EINVAL")) {
          this.live.delete(executionId);
          return { ok: false, response: probe };
        }
        let final: WslexecFinalRecord | undefined;
        if (probe.ok) {
          let exitCode: number | undefined;
          let signal: number | string | undefined;
          let retired = false;
          for (const event of buffer) {
            if (event.type === "exited") {
              exitCode = event.exitCode;
              signal = event.signal;
            } else if (event.type === "retired") retired = true;
          }
          final = {
            retired,
            ...(exitCode !== undefined ? { exitCode } : {}),
            ...(signal !== undefined ? { signal } : {}),
          };
        }
        return {
          ok: true,
          adoption: {
            readopted,
            ...(session.hello ? { executorInstanceId: session.hello.executorInstanceId } : {}),
            ...(item.pid ? { pid: item.pid } : {}),
            ...(final ? { final } : {}),
          },
        };
      } catch (error) {
        // A failed adoption must leave no half-owned entry behind: the id is
        // released even when the failure escapes request handling.
        this.live.delete(executionId);
        return {
          ok: false,
          response: errorResponse(
            0,
            "ERECOVERY",
            error instanceof Error ? error.message : "wslexec re-adoption failed",
          ),
        };
      }
    } finally {
      this.adopting.delete(executionId);
    }
  }

  /**
   * Flush the buffered adoption replay to the recovered execution surface.
   * Must be called only after the adopted pty has data listeners attached.
   */
  releaseAdoptedExecution(
    executionId: string,
    listener: (event: WslexecExecutionEvent) => void,
  ): boolean {
    const execution = this.live.get(executionId);
    if (!execution) return false;
    const buffer = execution.adoptionBuffer;
    execution.adoptionBuffer = undefined;
    execution.listener = listener;
    if (buffer) {
      // New events route directly once the buffer is detached; a synchronous
      // finish inside a flushed terminal event may forget the execution.
      for (const event of buffer) listener(event);
    }
    return true;
  }

  /** Awaitable final-record collection for recovery; events use the live listener. */
  requestCollectFinal(executionId: string): Promise<WslexecResponse> {
    const execution = this.live.get(executionId);
    if (!execution)
      return Promise.resolve(
        errorResponse(0, "ENOEXECUTION", `wslexec execution "${executionId}" is not tracked`),
      );
    const session = this.stateFor(execution.distro).session;
    if (!session?.attached)
      return Promise.resolve(
        errorResponse(0, "EDAEMON", `wslexec execution "${executionId}" is detached`),
      );
    return this.writeRequest(
      session,
      this.nextId++,
      { op: "collect-final", executionId },
      ACK_TIMEOUT_MS,
    );
  }

  /**
   * Release a final record whose entire retained range is already durable on
   * the host (nothing was replayed, so no data delivery will produce a normal
   * write-back acknowledgement). Only recovery calls this, and only with the
   * durable ledger high-water.
   */
  acknowledgeFinalRange(
    distro: string,
    executionId: string,
    highWater: number,
  ): Promise<WslexecResponse> {
    const session = this.stateFor(distro).session;
    if (!session?.attached)
      return Promise.resolve(
        errorResponse(0, "EDAEMON", `wslexec execution "${executionId}" is detached`),
      );
    return this.writeRequest(
      session,
      this.nextId++,
      { op: "output-ack", executionId, highWater: clampHighWater(highWater) },
      ACK_TIMEOUT_MS,
    );
  }

  input(distro: string, executionId: string, data: Buffer): boolean {
    return this.executionRequest(distro, executionId, {
      op: "input",
      executionId,
      dataBase64: data.toString("base64"),
    });
  }

  resize(distro: string, executionId: string, cols: number, rows: number): boolean {
    return this.executionRequest(distro, executionId, {
      op: "resize",
      executionId,
      cols,
      rows,
    });
  }

  close(distro: string, executionId: string, mode: "polite" | "force"): boolean {
    return this.executionRequest(distro, executionId, {
      op: "close",
      executionId,
      mode,
    });
  }

  private executionRequest(
    distro: string,
    executionId: string,
    request: WslexecRequestFields,
  ): boolean {
    const execution = this.live.get(executionId);
    if (this.disposed || !execution || execution.distro !== distro) return false;
    const state = this.stateFor(distro);
    const session = state.session;
    if (!session || !session.attached) {
      // The launcher is being replaced. Buffer the write so a reconnect does
      // not silently drop input; the bound mirrors the pty's own input bound.
      if (execution.pendingWrites.length >= MAX_PENDING_WRITES) return false;
      execution.pendingWrites.push(request);
      return true;
    }
    const id = this.nextId++;
    void this.writeRequest(session, id, request, ACK_TIMEOUT_MS).then((response) =>
      this.logWriteFailure(executionId, request.op, response),
    );
    return true;
  }

  private logWriteFailure(executionId: string, op: string, response: WslexecResponse): void {
    if (!response.ok && response.error?.code !== "ETIMEOUT") {
      this.log(
        `[wslexec-v2] ${op} request failed for execution "${executionId}": ${response.error?.detail ?? "unknown error"}`,
      );
    }
  }

  /**
   * Forward one durable write-back acknowledgement. Loss-tolerant by contract:
   * when the execution is gone, the connection is detached, or the send fails,
   * the ack drops silently — the daemon only ever retransmits, never wrongly
   * releases.
   *
   * The acknowledged position is clamped to the bytes this connection has
   * actually delivered in the current stream generation. The daemon trusts the
   * ack to release retained output, so an over-ack would be silent data loss;
   * an acknowledgement that does not advance the durable floor is dropped
   * entirely, which also keeps pre-replacement positions from ever being
   * replayed into a replacement generation.
   */
  acknowledgeOutput(executionId: string, committedHighWaterByte: number): boolean {
    const execution = this.live.get(executionId);
    if (!execution) return false;
    const requested = clampHighWater(committedHighWaterByte);
    const highWater = Math.min(requested, execution.outputCursor);
    if (highWater < requested) {
      this.log(
        `[wslexec-v2] output acknowledgement for execution "${executionId}" was clamped from ${requested} to the received position ${highWater}`,
      );
    }
    if (highWater <= execution.ackedHighWater) return true;
    execution.ackedHighWater = highWater;
    const session = this.stateFor(execution.distro).session;
    if (!session?.attached) return true;
    void this.writeRequest(
      session,
      this.nextId++,
      {
        op: "output-ack",
        executionId,
        highWater,
      },
      ACK_TIMEOUT_MS,
    ).then((response) => this.logWriteFailure(executionId, "output-ack", response));
    return true;
  }

  /**
   * Drive the daemon's final-record flow for an execution that exited while
   * orphaned. The replay arrives as ordinary output events at absolute
   * positions, followed by the recorded exit/retirement events.
   */
  collectFinal(executionId: string, listener?: (event: WslexecExecutionEvent) => void): boolean {
    if (this.disposed || !listener) return false;
    const state = this.states.get(this.distroOf(executionId) ?? "");
    const session = state?.session;
    if (!state || !session?.attached) return false;
    const item = state.inventory.find((entry) => entry.executionId === executionId);
    if (!item) return false;
    if (!this.live.has(executionId)) {
      this.live.set(executionId, {
        executionId,
        distro: state.distro,
        listener,
        streamGenerationId: item.streamGenerationId,
        ...(state.executorInstanceId ? { rootId: state.executorInstanceId } : {}),
        ackedHighWater: 0,
        outputCursor: 0,
        pendingWrites: [],
      });
    }
    const id = this.nextId++;
    void this.writeRequest(session, id, { op: "collect-final", executionId }, ACK_TIMEOUT_MS).then(
      (response) => {
        if (!response.ok) {
          this.live.delete(executionId);
          this.logWriteFailure(executionId, "collect-final", response);
        }
      },
    );
    return true;
  }

  private distroOf(executionId: string): string | undefined {
    const live = this.live.get(executionId);
    if (live) return live.distro;
    for (const state of this.states.values()) {
      if (state.inventory.some((item) => item.executionId === executionId)) return state.distro;
    }
    return undefined;
  }

  /** Absolute stream identity for durable write-back, or undefined when unknown. */
  streamIdentity(executionId: string): { streamGenerationId: string; rootId: string } | undefined {
    const execution = this.live.get(executionId);
    if (!execution?.rootId) return undefined;
    return {
      streamGenerationId: execution.streamGenerationId,
      rootId: execution.rootId,
    };
  }

  forgetExecution(executionId: string): void {
    this.adopting.delete(executionId);
    this.live.delete(executionId);
  }

  dispose(): Promise<void> {
    this.disposePromise ??= this.disposeOnce();
    return this.disposePromise;
  }

  private async disposeOnce(): Promise<void> {
    this.disposed = true;
    for (const state of this.states.values()) {
      state.disposed = true;
      if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
      state.reconnectTimer = undefined;
      const session = state.session;
      if (!session) continue;
      clearInterval(session.renewTimer);
      session.closed = true;
      session.attached = false;
      state.session = undefined;
      this.failPendingFor(session, new Error("wslexec client disposed"), "EDISPOSED");
      try {
        session.child.stdin?.end();
      } catch {
        // The launcher is already gone.
      }
    }
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.resolve(errorResponse(id, "EDISPOSED", "wslexec client disposed"));
    }
    this.pending.clear();
    // v2 custody survives a client disconnect: this is a transport detach, not
    // a retirement. No daemon-lost event is fabricated for live executions.
    this.live.clear();
    this.adopting.clear();
  }

  openPty(request: WslExecOpenRequest): WslexecPty {
    return createWslexecPty(this, request);
  }

  /** Test introspection: live distro keys. */
  get activeDistros(): readonly string[] {
    return [...this.states.keys()].filter(
      (distro) => this.states.get(distro)?.session !== undefined,
    );
  }

  /** Test introspection: live execution ids. */
  get activeExecutions(): readonly string[] {
    return [...this.live.keys()];
  }

  /** Test introspection: attach identity and inventory snapshot. */
  attachState(distro: string): {
    epoch: number;
    incarnation: string | undefined;
    executorInstanceId: string | undefined;
    attached: boolean;
  } {
    const state = this.states.get(distro);
    return {
      epoch: state?.epoch ?? 0,
      incarnation: state?.session?.incarnation,
      executorInstanceId: state?.executorInstanceId,
      attached: state?.session?.attached ?? false,
    };
  }

  inventoryOf(distro: string): readonly WslexecInventoryItem[] {
    return this.states.get(distro)?.inventory ?? [];
  }

  /** Cleanup path for an identity whose admission result was ambiguous. */
  private sendRawClose(distro: string, executionId: string, mode: "polite" | "force"): void {
    const session = this.stateFor(distro).session;
    if (!session) return;
    const id = this.nextId++;
    void this.writeRequest(session, id, { op: "close", executionId, mode }, ACK_TIMEOUT_MS).then(
      (response) => this.logWriteFailure(executionId, "close", response),
    );
  }
}
