import type { ChildProcess } from "node:child_process";
import { spawnWslLineChild, type WslLineChildOpts } from "../wslChild";
import { deployFilesToWslHome } from "../wslDeploy";
import { probeDistroArch } from "../runtime";
import { hasStagedWslexecHelper, wslExecBinaryPath } from "./binary";
import { createWslexecPty, type WslExecOpenRequest, type WslexecPty } from "./pty";
import {
  WSLEXEC_BINARY_NAME,
  WSLEXEC_PROTOCOL_VERSION,
  WSLEXEC_SERVE_ARGS,
  isWslexecEvent,
  isWslexecHello,
  type WslexecEvent,
  type WslexecExecutionEvent,
  type WslexecRequestFields,
  type WslexecResponse,
  type WslexecSpawnFields,
} from "./protocol";

/**
 * Client for the distro-local `poracode-wslexec` binary: one lazy NDJSON-stdio
 * daemon per distro that owns controlled terminal executions inside that
 * distro. The lifecycle mirrors `WslfsClient`, with the two differences the
 * custody contract forces:
 *
 *   - The daemon emits unsolicited `output`/`exited`/`retired` events routed
 *     by execution id; request/response correlation only covers acks.
 *   - Daemon death is terminal for every live execution. The client reports
 *     an honest loss to each listener and never respawns mid-execution; a
 *     *future* spawn may lazily start a fresh daemon.
 *
 * A missing staged binary, an unprobeable architecture, a staging failure, or
 * a protocol mismatch all resolve to "unavailable" — never a partially
 * started execution and never a silent retry into a half-state.
 */

export interface WslexecClientOptions {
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
  /** Bounded grace window for a disposing daemon to prove retirement. */
  disposeExitTimeoutMs?: number;
  onError?: (message: string, error?: unknown) => void;
}

interface PendingRequest {
  resolve: (response: WslexecResponse) => void;
  timer: ReturnType<typeof setTimeout>;
  child: ChildProcess;
  /** Runs synchronously before the promise resolves, so early events route. */
  onResponse?: (response: WslexecResponse) => void;
}

interface DistroState {
  child: ChildProcess;
  /** Linux path of the staged binary inside this distro. */
  binaryPath: string;
  hello?: { protocolVersion: number; helperVersion: string };
  /**
   * Clean shutdown is in progress. The daemon keeps its bounded window to
   * prove retirement; loss is declared by `dispose` afterwards, not on the
   * daemon's first exit signal.
   */
  retiring?: boolean;
}

interface LiveExecution {
  executionId: string;
  distro: string;
  child: ChildProcess;
  listener: (event: WslexecExecutionEvent) => void;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const ACK_TIMEOUT_MS = 10_000;
/**
 * Bounded grace window for a disposing daemon to retire its executions. The
 * daemon's own forced retirement is bounded at 2s per execution plus a short
 * output flush, so anything unresolved after this window is a real loss.
 */
const DISPOSE_EXIT_TIMEOUT_MS = 3_000;

function errorResponse(id: number, code: string, detail: string): WslexecResponse {
  return { id, ok: false, error: { code, detail } };
}

export class WslexecClient {
  private readonly daemons = new Map<string, DistroState>();
  private readonly inFlight = new Map<string, Promise<DistroState | undefined>>();
  private readonly unsupported = new Set<string>();
  private readonly pending = new Map<number, PendingRequest>();
  private readonly live = new Map<string, LiveExecution>();
  private nextId = 1;
  private disposed = false;
  private disposePromise: Promise<void> | undefined;

  constructor(private readonly options: WslexecClientOptions = {}) {}

  private log(message: string, error?: unknown): void {
    this.options.onError?.(message, error);
  }

  /** True when this distro has not been pinned unsupported by a protocol mismatch. */
  isSupported(distro: string): boolean {
    return !this.unsupported.has(distro);
  }

  /**
   * Synchronous admission probe for the pty factory: a staged helper exists
   * and the distro has not spoken a mismatched protocol. The daemon itself is
   * still started lazily on first use.
   */
  isAvailable(distro: string): boolean {
    if (this.disposed || !this.isSupported(distro)) return false;
    return hasStagedWslexecHelper(this.options.helpersDir);
  }

  private async ensureDaemon(distro: string): Promise<DistroState | undefined> {
    if (this.disposed || this.unsupported.has(distro)) return undefined;
    const existing = this.daemons.get(distro);
    if (existing && existing.child.exitCode === null && !existing.child.killed) {
      return existing;
    }
    const inFlight = this.inFlight.get(distro);
    if (inFlight) return inFlight;
    const starting = this.startDaemon(distro).finally(() => {
      this.inFlight.delete(distro);
    });
    this.inFlight.set(distro, starting);
    return starting;
  }

  private async startDaemon(distro: string): Promise<DistroState | undefined> {
    const probe = this.options.probeArch ?? ((d: string) => probeDistroArch(d, false, undefined));
    const arch = await probe(distro).catch(() => null);
    if (!arch) {
      this.log(`[wslexec] cannot detect architecture for distro "${distro}"`);
      return undefined;
    }
    const binary = wslExecBinaryPath(arch, this.options.helpersDir);
    if (!binary) {
      this.log(`[wslexec] no staged binary for linux-${arch}`);
      return undefined;
    }
    const deploy =
      this.options.deploy ??
      ((d: string, files: { src: string; relDest: string }[]) => deployFilesToWslHome(d, files));
    const deployed = await deploy(distro, [
      { src: binary, relDest: `wslexec/${WSLEXEC_BINARY_NAME}` },
    ]).catch((error) => {
      this.log(`[wslexec] staging failed for "${distro}"`, error);
      return null;
    });
    if (!deployed) return undefined;
    const linuxBinary = `${deployed.linuxBaseDir}/wslexec/${WSLEXEC_BINARY_NAME}`;

    const spawn = this.options.spawn ?? spawnWslLineChild;
    const child = spawn({
      distro,
      argv: [linuxBinary, ...WSLEXEC_SERVE_ARGS],
      // stdin is the control channel; the daemon treats its EOF (host death)
      // as the retirement trigger for every live execution.
      stdin: "pipe",
      onLine: (line) => this.onStdoutLine(child, line),
      onError: (error) => {
        this.log(`[wslexec] daemon error in "${distro}"`, error);
        this.handleDaemonExit(distro, child, error);
      },
    });
    const state: DistroState = { child, binaryPath: linuxBinary };
    child.stdin?.on("error", (error) => {
      // A failed control write means the daemon side of the pipe is gone;
      // every execution on it is retired by the watchdog. Surface that once.
      this.log(`[wslexec] daemon stdin failed in "${distro}"`, error);
      this.handleDaemonExit(distro, child, error);
    });
    child.on("exit", () => {
      this.handleDaemonExit(
        distro,
        child,
        new Error(`wslexec daemon exited in distro "${distro}"`),
      );
    });
    this.daemons.set(distro, state);
    return state;
  }

  private handleDaemonExit(distro: string, child: ChildProcess, cause: Error): void {
    const state = this.daemons.get(distro);
    const retiring = state?.child === child && state.retiring === true;
    if (state?.child === child) this.daemons.delete(distro);
    this.failPendingFor(child, cause);
    // A disposing daemon gets its bounded window to prove retirement; the
    // client declares loss for whatever it could not resolve afterwards.
    if (retiring) return;
    for (const [executionId, execution] of [...this.live]) {
      if (execution.child !== child) continue;
      this.live.delete(executionId);
      execution.listener({ type: "daemon-lost", error: cause });
    }
  }

  private onStdoutLine(child: ChildProcess, line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.log("[wslexec] ignoring non-JSON daemon output", line.slice(0, 200));
      return;
    }
    if (isWslexecHello(parsed)) {
      this.onHello(child, parsed);
      return;
    }
    if (isWslexecEvent(parsed)) {
      this.onEvent(child, parsed);
      return;
    }
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as { id?: unknown }).id === "number"
    ) {
      this.onResponse(child, parsed as WslexecResponse);
      return;
    }
    this.log("[wslexec] ignoring unrecognized daemon output", line.slice(0, 200));
  }

  private onHello(
    child: ChildProcess,
    hello: { helper: string; protocolVersion: number; helperVersion: string },
  ): void {
    const distro = this.distroForChild(child);
    if (!distro) return;
    const compatible =
      hello.helper === "poracode-wslexec" && hello.protocolVersion === WSLEXEC_PROTOCOL_VERSION;
    if (!compatible) {
      // Version skew means the staged binary is stale. Pin the distro rather
      // than retry-storming; re-staging on the next supervisor start fixes it.
      this.unsupported.add(distro);
      this.log(
        `[wslexec] protocol mismatch in "${distro}" (helper "${hello.helper}", version ${hello.protocolVersion}); controlled WSL execution stays refused`,
      );
      this.failPendingFor(
        child,
        new Error(`wslexec protocol mismatch in distro "${distro}"`),
        "EPROTOCOL",
      );
      try {
        child.kill();
      } catch {
        // Already dead.
      }
      return;
    }
    const state = this.daemons.get(distro);
    if (state?.child === child) state.hello = hello;
  }

  private onResponse(child: ChildProcess, response: WslexecResponse): void {
    const entry = this.pending.get(response.id);
    if (!entry || entry.child !== child) return;
    this.pending.delete(response.id);
    clearTimeout(entry.timer);
    entry.onResponse?.(response);
    entry.resolve(response);
  }

  private onEvent(child: ChildProcess, event: WslexecEvent): void {
    const execution = this.live.get(event.executionId);
    if (!execution || execution.child !== child) return;
    switch (event.event) {
      case "output":
        if (typeof event.dataBase64 !== "string") {
          this.log("[wslexec] ignoring malformed output event");
          return;
        }
        execution.listener({
          type: "output",
          data: Buffer.from(event.dataBase64, "base64"),
        });
        return;
      case "exited":
        execution.listener({
          type: "exited",
          ...(typeof event.exitCode === "number" ? { exitCode: event.exitCode } : {}),
          ...(event.signal !== undefined ? { signal: event.signal } : {}),
        });
        return;
      case "retired":
        this.live.delete(event.executionId);
        execution.listener({ type: "retired" });
        return;
      case "retirement-unresolved":
        execution.listener({
          type: "retirement-unresolved",
          detail: event.detail ?? "the daemon could not prove descendant retirement",
        });
        return;
    }
  }

  private distroForChild(child: ChildProcess): string | undefined {
    for (const [distro, state] of this.daemons) {
      if (state.child === child) return distro;
    }
    return undefined;
  }

  private failPendingFor(child: ChildProcess, error: Error, code = "EDAEMON"): void {
    for (const [id, entry] of [...this.pending]) {
      if (entry.child !== child) continue;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.resolve({ id, ok: false, error: { code, detail: error.message } });
    }
  }

  private writeRequest(
    state: DistroState,
    id: number,
    request: WslexecRequestFields,
    timeoutMs: number,
    onResponse?: (response: WslexecResponse) => void,
  ): Promise<WslexecResponse> {
    const stdin = state.child.stdin;
    if (
      !stdin ||
      state.child.exitCode !== null ||
      state.child.killed ||
      stdin.destroyed ||
      !stdin.writable
    ) {
      return Promise.resolve(
        errorResponse(id, "EDAEMON", "wslexec daemon is not accepting requests"),
      );
    }
    return new Promise<WslexecResponse>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // Never kill a shared daemon on one request's timeout: other
        // executions may be live on it. The timed-out operation's fate is
        // reported honestly and future requests may still observe its state.
        resolve(errorResponse(id, "ETIMEOUT", "wslexec request timed out"));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve,
        timer,
        child: state.child,
        ...(onResponse ? { onResponse } : {}),
      });
      try {
        stdin.write(`${JSON.stringify({ id, request })}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.log("[wslexec] failed to write request", error);
        resolve(errorResponse(id, "EDAEMON", "wslexec control write failed"));
      }
    });
  }

  /**
   * Start one execution. Resolves with the daemon's spawn response — error
   * responses included, never a rejection. Events for the execution are
   * delivered to `listener` until `retired` or daemon loss.
   */
  async spawnExecution(
    distro: string,
    fields: Omit<WslexecSpawnFields, "op">,
    listener: (event: WslexecExecutionEvent) => void,
  ): Promise<WslexecResponse> {
    const state = await this.ensureDaemon(distro);
    if (!state || !this.isSupported(distro)) {
      return errorResponse(
        0,
        this.isSupported(distro) ? "EUNAVAIL" : "EPROTOCOL",
        `wslexec is unavailable for distro "${distro}"`,
      );
    }
    const id = this.nextId++;
    const timeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const response = await this.writeRequest(
      state,
      id,
      { op: "spawn", ...fields },
      timeoutMs,
      (reply) => {
        const executionId = reply.ok ? reply.result?.executionId : undefined;
        if (typeof executionId !== "string" || executionId.length === 0) return;
        if (fields.executionId && executionId !== fields.executionId) return;
        // Register synchronously inside response dispatch so output lines that
        // share the same stdout chunk are never dropped.
        this.live.set(executionId, {
          executionId,
          distro,
          child: state.child,
          listener,
        });
      },
    );
    if (response.ok && fields.executionId && response.result?.executionId !== fields.executionId) {
      const minted = response.result?.executionId;
      this.log(
        `[wslexec] daemon minted execution id "${String(minted)}" for requested "${fields.executionId}"`,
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
    return this.executionRequest(distro, executionId, { op: "close", executionId, mode });
  }

  private executionRequest(
    distro: string,
    executionId: string,
    request: WslexecRequestFields,
  ): boolean {
    const execution = this.live.get(executionId);
    const state = this.daemons.get(distro);
    if (
      this.disposed ||
      !execution ||
      execution.distro !== distro ||
      !state ||
      state.child !== execution.child
    )
      return false;
    const id = this.nextId++;
    void this.writeRequest(state, id, request, ACK_TIMEOUT_MS).then((response) => {
      if (!response.ok && response.error?.code !== "ETIMEOUT") {
        this.log(
          `[wslexec] ${request.op} request failed for execution "${executionId}": ${response.error?.detail ?? "unknown error"}`,
        );
      }
    });
    return true;
  }

  /** Cleanup path for an identity whose admission result was ambiguous. */
  private sendRawClose(distro: string, executionId: string, mode: "polite" | "force"): void {
    const state = this.daemons.get(distro);
    if (!state) return;
    const id = this.nextId++;
    void this.writeRequest(state, id, { op: "close", executionId, mode }, ACK_TIMEOUT_MS).then(
      (response) => {
        if (!response.ok && response.error?.code !== "ETIMEOUT") {
          this.log(
            `[wslexec] cleanup close failed for execution "${executionId}": ${response.error?.detail ?? "unknown error"}`,
          );
        }
      },
    );
  }

  /** Stop tracking an execution whose pty is finished but not proven retired. */
  forgetExecution(executionId: string): void {
    this.live.delete(executionId);
  }

  /**
   * Clean shutdown: request retirement, close the control channel, and give
   * every daemon a bounded window to prove retirement. `daemon-lost` is only
   * declared for executions still unresolved after that honest attempt; it is
   * the last resort, never the first act.
   */
  dispose(): Promise<void> {
    this.disposePromise ??= this.disposeOnce();
    return this.disposePromise;
  }

  private async disposeOnce(): Promise<void> {
    this.disposed = true;
    const daemons = [...this.daemons.values()];
    await Promise.all(daemons.map((state) => this.retireDaemon(state)));
    this.daemons.clear();
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.resolve(errorResponse(id, "EDISPOSED", "wslexec client disposed"));
    }
    this.pending.clear();
    for (const execution of [...this.live.values()]) {
      execution.listener({
        type: "daemon-lost",
        error: new Error("wslexec client disposed"),
      });
    }
    this.live.clear();
  }

  private async retireDaemon(state: DistroState): Promise<void> {
    state.retiring = true;
    try {
      const stdin = state.child.stdin;
      if (stdin && !stdin.destroyed && stdin.writable) {
        stdin.write(
          `${JSON.stringify({
            id: this.nextId++,
            request: { op: "shutdown" } satisfies WslexecRequestFields,
          })}\n`,
        );
        // EOF is the daemon's retirement trigger; do not SIGKILL the
        // wsl.exe wrapper before the daemon has seen it.
        stdin.end();
      }
    } catch {
      // The daemon is already gone; its watchdog handled retirement.
    }
    await this.waitForDaemonRetirement(state.child);
  }

  private waitForDaemonRetirement(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
      // Let any stdout lines the dead daemon already wrote dispatch before
      // the caller decides what is unresolved.
      return new Promise((resolve) => setImmediate(resolve));
    }
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (timer) clearTimeout(timer);
        child.removeListener("close", finish);
        resolve();
      };
      timer = setTimeout(finish, this.options.disposeExitTimeoutMs ?? DISPOSE_EXIT_TIMEOUT_MS);
      timer.unref?.();
      // `close` fires only after both stdio streams drained, so every
      // retirement event the daemon emitted before exiting was routed first.
      child.once("close", finish);
    });
  }

  /** Test introspection: live distro keys. */
  get activeDistros(): readonly string[] {
    return [...this.daemons.keys()];
  }

  /** Test introspection: live execution ids. */
  get activeExecutions(): readonly string[] {
    return [...this.live.keys()];
  }

  /**
   * Create the pty adapter for one controlled execution in this distro. The
   * spawn itself is asynchronous; the adapter surfaces startup failures
   * through its normal data/exit channels like the Windows executor pty.
   */
  openPty(request: WslExecOpenRequest): WslexecPty {
    return createWslexecPty(this, request);
  }
}
