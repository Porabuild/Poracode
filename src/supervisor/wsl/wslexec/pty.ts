import { basename, win32 } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { IPty, IWindowsPtyForkOptions } from "node-pty";
import {
  registerManagedPty,
  type ControlledPtyExecution,
  type ManagedPtyCustody,
} from "../../pty/managedPty";
import {
  scanUtf8CommitHighWater,
  utf8ScanInitialState,
  type Utf8ScanState,
} from "../../pty/utf8StreamBoundary";
import type { WslexecExecutionContinuity } from "./clientV2";
import type { WslexecExecutionEvent, WslexecResponse, WslexecSpawnFields } from "./protocol";

/**
 * Pty-shaped adapter for one controlled execution on the distro-local
 * `poracode-wslexec` daemon. It mirrors `ExecdWindowsPty`'s interface subset
 * (`onData`/`onExit`/`write`/`resize`/`kill` plus managed custody) so the
 * shared controlled-execution consumers never branch on the executor kind:
 *
 *   - `write`   → `input` request (base64 bytes)
 *   - `resize`  → `resize` request
 *   - `kill`    → forced `close` (polite close exists on the client)
 *   - `output`  → decoded UTF-8 on the data listeners
 *   - `exited` + `retired` → one honest exit event
 *   - daemon loss → surfaced error line + abnormal exit, never a silent retry
 */

const INPUT_FRAME_BYTES = 32 * 1024;
const INPUT_MAX_BYTES = 1024 * 1024;
const INPUT_MAX_CHUNKS = 1024;
const RETIREMENT_TIMEOUT_MS = 8_000;

export interface WslExecOpenRequest {
  distro: string;
  command: string;
  args: string[];
  options: IWindowsPtyForkOptions;
  execution: ControlledPtyExecution;
  linuxPath: string;
}

/**
 * Host-restart adoption state. The pty attaches to an execution the daemon
 * already owns instead of spawning: byte accounting starts at the host's
 * durable ledger high-water so only the missing replay tail is emitted, and
 * the daemon's own pid is reported as the process identity.
 */
export interface WslexecPtyAdoption {
  pid: number;
  highWater: number;
  streamGenerationId: string;
}

/** Minimal identity an adopted pty needs; the daemon owns command/cwd/env. */
export interface WslExecAdoptRequest {
  distro: string;
  executionId: string;
  scopeKey: string;
  cols: number;
  rows: number;
}

/**
 * The execution surface the pty consumes. Both the v1 stdio client and the v2
 * continuity client satisfy it; `streamIdentity` is the v2-only witness that
 * absolute output positions and durable write-back are available.
 */
export interface WslexecPtyClient {
  spawnExecution(
    distro: string,
    fields: Omit<WslexecSpawnFields, "op">,
    listener: (event: WslexecExecutionEvent) => void,
    continuity?: WslexecExecutionContinuity,
  ): Promise<WslexecResponse>;
  input(distro: string, executionId: string, data: Buffer): boolean;
  resize(distro: string, executionId: string, cols: number, rows: number): boolean;
  close(distro: string, executionId: string, mode: "polite" | "force"): boolean;
  forgetExecution(executionId: string): void;
  streamIdentity?(executionId: string): { streamGenerationId: string; rootId: string } | undefined;
}

/** Admission and construction surface the pty factory consumes. */
export interface WslExecPtyHost {
  isAvailable(distro: string): boolean;
  openPty(request: WslExecOpenRequest): IPty;
}

interface WslexecLaunch {
  distro: string;
  executionId: string;
  scopeKey: string;
  command: string;
  argv: string[];
  cwd: string;
}

export function createWslexecPty(
  client: WslexecPtyClient,
  request: WslExecOpenRequest,
): WslexecPty {
  const launch = wslExecLaunchFromCommand(request.command, request.args, request.linuxPath);
  if (!launch || (launch.distro !== undefined && launch.distro !== request.distro)) {
    throw new Error(
      "Controlled WSL terminal execution could not resolve a distro-local command. Use a terminal client in the selected distro, or explicitly select a native provider profile.",
    );
  }
  return new WslexecPty(
    client,
    {
      distro: request.distro,
      executionId: request.execution.executionGenerationId,
      scopeKey: request.execution.scopeKey,
      command: launch.command,
      argv: launch.argv,
      cwd: launch.cwd,
    },
    request.options,
  );
}

/**
 * Construct the pty half of a host-restart re-adoption. The daemon already
 * owns the process, command, cwd, and environment, so no launch line is
 * resolved or validated here; the recovered session metadata supplies the
 * adapter/status context and this pty supplies input/resize/close/output.
 */
export function createAdoptedWslexecPty(
  client: WslexecPtyClient,
  request: WslExecAdoptRequest,
  adoption: WslexecPtyAdoption,
): WslexecPty {
  return new WslexecPty(
    client,
    {
      distro: request.distro,
      executionId: request.executionId,
      scopeKey: request.scopeKey,
      command: "",
      argv: [],
      cwd: "",
    },
    {
      name: "xterm-color",
      cols: request.cols,
      rows: request.rows,
      cwd: "/",
      env: {},
    },
    adoption,
  );
}

/**
 * Translate the `wsl.exe` launch line produced by `buildAgentCommand` into the
 * distro-local argv the daemon must spawn. Only the shapes this codebase
 * emits are accepted; anything else refuses rather than running a subtly
 * different command (`-u`, shell-reparsing `--`, unknown options).
 */
export function wslExecLaunchFromCommand(
  command: string,
  args: readonly string[],
  linuxPath: string,
): { command: string; argv: string[]; cwd: string; distro?: string } | undefined {
  if (!/^(?:wsl|wsl\.exe)$/iu.test(win32.basename(command))) return undefined;
  let cwd = linuxPath;
  let distro: string | undefined;
  let program: string | undefined;
  let argv: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--exec" || arg === "-e" || arg === "--") {
      program = args[index + 1];
      argv = args.slice(index + 2);
      break;
    }
    if (arg === "-d" || arg === "--distribution") {
      distro = args[index + 1];
      if (!distro) return undefined;
      index++;
      continue;
    }
    if (arg === "--cd") {
      const next = args[index + 1];
      if (!next) return undefined;
      cwd = next;
      index++;
      continue;
    }
    if (arg.startsWith("--cd=")) {
      cwd = arg.slice("--cd=".length);
      continue;
    }
    if (arg.startsWith("-")) return undefined;
    program = arg;
    argv = args.slice(index + 1);
    break;
  }
  if (!program) return undefined;
  return { command: program, argv, cwd, ...(distro ? { distro } : {}) };
}

function signalNumberOf(value: number | string | undefined): number | undefined {
  if (typeof value === "number") return Number.isInteger(value) ? value : undefined;
  switch (value) {
    case "SIGHUP":
      return 1;
    case "SIGINT":
      return 2;
    case "SIGQUIT":
      return 3;
    case "SIGILL":
      return 4;
    case "SIGABRT":
      return 6;
    case "SIGBUS":
      return 7;
    case "SIGFPE":
      return 8;
    case "SIGKILL":
      return 9;
    case "SIGUSR1":
      return 10;
    case "SIGSEGV":
      return 11;
    case "SIGUSR2":
      return 12;
    case "SIGPIPE":
      return 13;
    case "SIGALRM":
      return 14;
    case "SIGTERM":
      return 15;
    default:
      return undefined;
  }
}

function exitCodeOf(exitCode: number | undefined, signal: number | string | undefined): number {
  if (exitCode !== undefined) return exitCode;
  const number = signalNumberOf(signal);
  return number !== undefined ? 128 + number : 1;
}

/** A single execution on a supervisor-owned distro daemon. */
export class WslexecPty implements IPty, ManagedPtyCustody {
  private readonly readyResult = Promise.withResolvers<void>();
  private readonly closedResult = Promise.withResolvers<void>();
  readonly ready = this.readyResult.promise;
  readonly closed = this.closedResult.promise;
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<
    (event: { exitCode: number; signal?: number }) => void
  >();
  private readonly decoder = new StringDecoder("utf8");
  private readonly pendingInput: Buffer[] = [];
  private pendingInputBytes = 0;
  /**
   * v2 absolute stream authority. The scan mirrors the decoder exactly so the
   * exposed high-water is the byte position through which emitted text is
   * durably decodable; v1 has no positions and never exposes a commit.
   */
  private readonly absolutePositions: boolean;
  private readonly scanState: Utf8ScanState = utf8ScanInitialState();
  private outputCursor = 0;
  private commitHighWaterByte = 0;
  private columns: number;
  private lines: number;
  private flowControl: boolean;
  private processId = 0;
  private spawnDispatched = false;
  private notAdmitted = false;
  private started = false;
  private exited = false;
  private closeRequested = false;
  private retirementProved = false;
  private daemonLost = false;
  private failureReported = false;
  private finished = false;
  private failure: Error | undefined;
  private exitInfo: { exitCode?: number; signal?: number | string } | undefined;
  private requestedColumns: number;
  private requestedRows: number;
  private retirementTimer: ReturnType<typeof setTimeout> | undefined;
  private exitConfirmedValue = false;

  constructor(
    private readonly client: WslexecPtyClient,
    private readonly launch: WslexecLaunch,
    options: IWindowsPtyForkOptions,
    adoption?: WslexecPtyAdoption,
  ) {
    this.columns = options.cols ?? 80;
    this.lines = options.rows ?? 24;
    this.absolutePositions = typeof client.streamIdentity === "function";
    this.requestedColumns = this.columns;
    this.requestedRows = this.lines;
    this.flowControl = options.handleFlowControl ?? false;
    if (
      !Number.isInteger(this.columns) ||
      !Number.isInteger(this.lines) ||
      this.columns < 1 ||
      this.lines < 1 ||
      this.columns > 32_767 ||
      this.lines > 32_767
    )
      throw new Error("Unsupported WSL executor PTY launch options.");
    registerManagedPty(this, this);
    void this.ready.catch(() => {});
    if (adoption) {
      if (!this.absolutePositions)
        throw new Error("WSL execution adoption requires absolute stream positions.");
      // The daemon already owns the process. Byte accounting starts at the
      // host's durable ledger high-water: only the replay tail beyond it is
      // emitted, and a replacement generation resets the floor when it is
      // announced by the buffered adoption events.
      this.started = true;
      this.spawnDispatched = true;
      this.processId = adoption.pid;
      this.outputCursor = adoption.highWater;
      this.commitHighWaterByte = adoption.highWater;
      this.readyResult.resolve();
    } else {
      void this.initialize();
    }
  }

  /**
   * Deliver one buffered recovery event after the adopted pty has been attached
   * to its recovered session. Ordinary spawned ptys route events directly.
   */
  dispatch(event: WslexecExecutionEvent): void {
    this.onEvent(event);
  }

  get pid(): number {
    return this.processId;
  }
  get cols(): number {
    return this.columns;
  }
  get rows(): number {
    return this.lines;
  }
  get process(): string {
    return basename(this.launch.command);
  }
  get exitConfirmed(): boolean {
    return this.exitConfirmedValue;
  }
  get handleFlowControl(): boolean {
    return this.flowControl;
  }
  set handleFlowControl(enabled: boolean) {
    this.flowControl = enabled;
  }

  /**
   * Stream-authority commit position for durable write-back. Exact inside a
   * synchronous onData listener: the scan runs before the decode in the same
   * frame, so the returned high-water is precisely the byte position through
   * which the emitted text is durably decodable. Undefined for v1 streams,
   * which carry no absolute positions and therefore no durable write-back.
   */
  streamCommit():
    | {
        executionGenerationId: string;
        streamGenerationId: string;
        scopeKey: string;
        rootId: string;
        highWaterByte: number;
      }
    | undefined {
    if (!this.absolutePositions) return undefined;
    const identity = this.client.streamIdentity?.(this.launch.executionId);
    if (!identity) return undefined;
    return {
      executionGenerationId: this.launch.executionId,
      streamGenerationId: identity.streamGenerationId,
      scopeKey: this.launch.scopeKey,
      rootId: identity.rootId,
      highWaterByte: this.commitHighWaterByte,
    };
  }

  readonly onData: IPty["onData"] = (listener) => {
    this.dataListeners.add(listener);
    return {
      dispose: () => {
        this.dataListeners.delete(listener);
      },
    };
  };
  readonly onExit: IPty["onExit"] = (listener) => {
    this.exitListeners.add(listener);
    return {
      dispose: () => {
        this.exitListeners.delete(listener);
      },
    };
  };

  private async initialize(): Promise<void> {
    if (this.closeRequested) {
      this.finish();
      return;
    }
    this.spawnDispatched = true;
    const response = await this.client.spawnExecution(
      this.launch.distro,
      {
        executionId: this.launch.executionId,
        command: this.launch.command,
        argv: this.launch.argv,
        cwd: this.launch.cwd,
        env: {},
        cols: this.requestedColumns,
        rows: this.requestedRows,
      },
      (event) => this.onEvent(event),
      this.absolutePositions ? { readoptHighWater: () => this.commitHighWaterByte } : undefined,
    );
    if (!response.ok) {
      const code = response.error?.code;
      this.notAdmitted = code !== "ETIMEOUT" && code !== "EDAEMON";
      this.fail(
        new Error(
          `WSL terminal execution was not admitted (${code ?? "unknown"}): ${response.error?.detail ?? "the distro executor refused the launch"}`,
        ),
      );
      return;
    }
    const pid = response.result?.pid;
    this.processId = typeof pid === "number" ? pid : 0;
    this.started = true;
    this.readyResult.resolve();
    if (this.closeRequested) {
      if (!this.exited) {
        this.client.close(this.launch.distro, this.launch.executionId, "force");
        this.armRetirementTimeout();
      }
      return;
    }
    if (this.columns !== this.requestedColumns || this.lines !== this.requestedRows)
      this.client.resize(this.launch.distro, this.launch.executionId, this.columns, this.lines);
    this.pumpInput();
  }

  private onEvent(event: WslexecExecutionEvent): void {
    if (this.finished) return;
    switch (event.type) {
      case "output":
        if (this.absolutePositions) this.acceptAbsoluteOutput(event);
        else this.emitBytes(event.data);
        return;
      case "exited":
        if (this.exited) return;
        this.exited = true;
        this.closeRequested = true;
        this.pendingInput.length = 0;
        this.pendingInputBytes = 0;
        if (this.absolutePositions) {
          // End-of-stream is itself a commit boundary: the flush resolves every
          // held byte permanently, so the full stream length becomes durable.
          const tail = this.decoder.end();
          if (tail) {
            this.commitHighWaterByte = this.outputCursor;
            this.scanState.needed = 0;
            for (const listener of this.dataListeners) listener(tail);
          }
        }
        this.exitInfo = {
          ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
          ...(event.signal !== undefined ? { signal: event.signal } : {}),
        };
        this.armRetirementTimeout();
        return;
      case "retired":
        this.retirementProved = true;
        this.finish();
        return;
      case "retirement-unresolved":
        this.onRetirementUnresolved(event.detail);
        return;
      case "stream-replaced":
        this.acceptStreamReplacement(event);
        return;
      case "fenced":
        // A newer attach fenced the connection. The client reconnects, but
        // input sent on the fenced connection is dead-lettered, never replayed.
        this.emitNotice(`WSL terminal input was discarded by executor fencing: ${event.detail}`);
        return;
      case "daemon-lost":
        this.daemonLost = true;
        this.fail(
          new Error(`WSL terminal execution was lost with its daemon: ${event.error.message}`),
        );
        return;
    }
  }

  /**
   * Consume one absolutely-positioned output frame. Positions are
   * execution-absolute, so a reconnect's replay may overlap bytes already
   * delivered; overlap is dropped precisely and a gap is refused rather than
   * silently fabricating continuity.
   */
  private acceptAbsoluteOutput(event: { data: Buffer; from?: number; to?: number }): void {
    const { data, from, to } = event;
    if (this.exited) {
      this.fail(new Error("WSL terminal output arrived after the execution exited."));
      return;
    }
    if (
      from === undefined ||
      to === undefined ||
      !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(to) ||
      to - from !== data.length
    ) {
      this.fail(new Error("WSL terminal output positions are invalid."));
      return;
    }
    if (from > this.outputCursor) {
      this.fail(
        new Error(
          `WSL terminal output continuity gap: expected byte ${this.outputCursor}, received ${from}.`,
        ),
      );
      return;
    }
    if (to <= this.outputCursor) return;
    const start = Math.max(from, this.outputCursor);
    const bytes = start === from ? data : data.subarray(start - from);
    const clean = scanUtf8CommitHighWater(bytes, start, this.scanState);
    if (clean !== -1) this.commitHighWaterByte = clean;
    this.outputCursor = to;
    const decoded = this.decoder.write(bytes);
    if (decoded) for (const listener of this.dataListeners) listener(decoded);
  }

  /**
   * Adopt a replacement stream generation. The daemon minted it because its
   * retention no longer covered the host's position, so every byte between the
   * old cursor and the new stream's retained origin is permanently gone. The
   * new generation's accounting starts at that origin: its commit floor is
   * reported for the new identity immediately, and when the origin lies past
   * the received cursor the held partial code point is discarded and the cursor
   * moves to the origin, so the replacement replay is accepted as the
   * authoritative beginning of the new stream instead of being refused as a
   * continuity gap. An origin still inside the received range means the replay
   * overlaps bytes already delivered: the decoder stays put so the preserved
   * overlap-slicing rules keep applying and no byte is emitted twice.
   */
  private acceptStreamReplacement(event: { retainedFrom: number }): void {
    const origin = event.retainedFrom;
    this.commitHighWaterByte = Math.max(this.commitHighWaterByte, origin);
    if (origin <= this.outputCursor) return;
    // The old stream's held sequence can never complete across the gap.
    this.decoder.end();
    this.scanState.needed = 0;
    this.outputCursor = origin;
  }

  private onRetirementUnresolved(detail: string): void {
    if (this.finished) return;
    this.failure ??= new Error(`WSL terminal execution retirement remains unconfirmed: ${detail}`);
    this.emitNotice(this.failure.message);
    // Do not fabricate an exit: the execution may still be running. If the
    // daemon already reported the exit, the final honest state is known.
    if (this.exited) this.finish();
  }

  private emitNotice(message: string): void {
    if (this.failureReported) return;
    this.failureReported = true;
    for (const listener of this.dataListeners) listener(`\r\n[poracode] ${message}\r\n`);
  }

  private emitBytes(bytes: Buffer): void {
    const decoded = this.decoder.write(bytes);
    if (decoded) for (const listener of this.dataListeners) listener(decoded);
  }

  write(data: string | Buffer): void {
    if (this.closeRequested || this.finished)
      throw new Error("Terminal is closing; no input was accepted.");
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    const chunks = Math.ceil(bytes.length / INPUT_FRAME_BYTES);
    if (
      this.pendingInputBytes + bytes.length > INPUT_MAX_BYTES ||
      this.pendingInput.length + Number(this.started) + chunks > INPUT_MAX_CHUNKS
    )
      throw new Error(
        this.started
          ? "Terminal input queue is full; wait before retrying."
          : "Terminal startup input queue is full; wait for the terminal before retrying.",
      );
    for (let offset = 0; offset < bytes.length; offset += INPUT_FRAME_BYTES)
      this.pendingInput.push(Buffer.from(bytes.subarray(offset, offset + INPUT_FRAME_BYTES)));
    this.pendingInputBytes += bytes.length;
    this.pumpInput();
  }

  private pumpInput(): void {
    if (!this.started || this.closeRequested) return;
    while (this.pendingInput.length > 0) {
      const bytes = this.pendingInput.shift()!;
      this.pendingInputBytes -= bytes.length;
      if (!this.client.input(this.launch.distro, this.launch.executionId, bytes)) break;
    }
  }

  resize(cols: number, rows: number): void {
    if (this.exited) throw new Error("Cannot resize a pty that has already exited");
    if (this.closeRequested) return;
    if (
      !Number.isInteger(cols) ||
      !Number.isInteger(rows) ||
      cols < 1 ||
      rows < 1 ||
      cols > 32_767 ||
      rows > 32_767
    )
      throw new Error("Invalid terminal dimensions.");
    this.columns = cols;
    this.lines = rows;
    if (this.started) this.client.resize(this.launch.distro, this.launch.executionId, cols, rows);
  }

  clear(): void {
    if (this.exited) throw new Error("Terminal has exited; no control was accepted.");
  }

  pause(): void {
    // Protocol v1 has no pause frame: the daemon's stdout backpressure already
    // suspends reads when the host falls behind.
    if (this.exited) throw new Error("Terminal has exited; no control was accepted.");
  }

  resume(): void {
    if (this.exited) throw new Error("Terminal has exited; no control was accepted.");
  }

  kill(signal?: string): void {
    if (signal !== undefined) throw new Error("WSL PTY termination does not accept a signal.");
    void this.close();
  }

  close(): Promise<void> {
    if (!this.closeRequested) {
      this.closeRequested = true;
      this.pendingInput.length = 0;
      this.pendingInputBytes = 0;
      if (this.started && !this.exited) {
        this.client.close(this.launch.distro, this.launch.executionId, "force");
        this.armRetirementTimeout();
      } else if (this.started) {
        this.armRetirementTimeout();
      } else if (!this.spawnDispatched) {
        this.finish();
      }
    }
    return this.closed;
  }

  private armRetirementTimeout(): void {
    if (this.retirementTimer || this.finished) return;
    this.retirementTimer = setTimeout(() => {
      if (this.finished) return;
      this.client.close(this.launch.distro, this.launch.executionId, "force");
      this.failure ??= new Error("WSL terminal execution retirement remains unconfirmed.");
      this.emitNotice(this.failure.message);
      this.finish();
    }, RETIREMENT_TIMEOUT_MS);
    this.retirementTimer.unref?.();
  }

  private fail(error: Error): void {
    if (this.finished) return;
    this.failure ??= error;
    this.closeRequested = true;
    this.readyResult.reject(error);
    this.pendingInput.length = 0;
    this.pendingInputBytes = 0;
    this.emitNotice(error.message);
    this.finish();
  }

  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    clearTimeout(this.retirementTimer);
    if (this.started && !this.retirementProved) {
      if (!this.daemonLost) this.client.close(this.launch.distro, this.launch.executionId, "force");
      this.client.forgetExecution(this.launch.executionId);
    }
    // An admitted execution is only proven closed by `retired`; a daemon loss
    // or an unresolved retirement is reported honestly as unconfirmed.
    this.exitConfirmedValue = this.retirementProved || this.notAdmitted || !this.spawnDispatched;
    const exitCode = this.failure ? 1 : exitCodeOf(this.exitInfo?.exitCode, this.exitInfo?.signal);
    const signal = signalNumberOf(this.exitInfo?.signal);
    this.readyResult.reject(this.failure ?? new Error("WSL PTY closed before startup."));
    try {
      const tail = this.decoder.end();
      if (tail) for (const listener of this.dataListeners) listener(tail);
      for (const listener of this.exitListeners)
        listener({ exitCode, ...(signal !== undefined ? { signal } : {}) });
    } finally {
      this.closedResult.resolve();
      this.dataListeners.clear();
      this.exitListeners.clear();
    }
  }
}
