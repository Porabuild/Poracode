import { basename } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { DEVICE_WORKSPACE_AGENT_KEY_ENV } from "@/shared/deviceWorkspaceAgentProof";
import {
  EXECD_FRAME_MAX_BYTES,
  EXECD_INPUT_FRAME_BYTES,
  EXECD_INPUT_MAX_BYTES,
  EXECD_INPUT_MAX_CHUNKS,
  EXECD_SERVICE_PROTOCOL_VERSION,
  execdServiceRequestSchema,
  type ExecdAuthority,
  type ExecdAutoResponseRuleSpec,
  type ExecdServiceReply,
  type ExecdStatusRuleSpec,
  type ExecdTerminalAutoResponseFrame,
  type ExecdTerminalOscFrame,
  type ExecdTerminalStatusFrame,
} from "@/shared/contracts/execd";
import { ptyBrokerLaunchSchema } from "@/shared/contracts/ptyBroker";
import { sanitizeEnv, sanitizedProcessEnv } from "../runtime/threadSession/spawnDiagnostics";
import {
  registerManagedPty,
  type ControlledPtyExecution,
  type IPty,
  type IWindowsPtyForkOptions,
  type ManagedPtyCustody,
} from "./managedPty";
import type { ExecdExecutorService, ExecdPtyOutputFrame } from "./execdExecutorService";
import {
  scanUtf8CommitHighWater,
  utf8ScanInitialState,
  type Utf8ScanState,
} from "./utf8StreamBoundary";

type ExecutionReply =
  | Exclude<Extract<ExecdServiceReply, { executionGenerationId: string }>, { type: "output" }>
  | ExecdPtyOutputFrame;
type Readopted = Extract<ExecdServiceReply, { type: "readopted" }>;
type Control = {
  body: Parameters<ExecdExecutorService["sendExecution"]>[1];
  callback?: () => void;
};
const MAX_PENDING_CONTROLS = 256;
// The executor emits at most one OSC batch per output frame, and output frames
// arrive synchronously behind it; this only bounds a misbehaving peer.
const MAX_PENDING_OSC_FRAMES = 64;
// Older executors send a generic launch error, which is not no-admission proof.
const NOT_ADMITTED_DETAIL = "terminal launch not admitted";
/**
 * Bounded wait for an `execd` execution retirement frame after `close` or
 * `exited`. Matches `execd`'s own `DRAIN_LIMIT (5s) + 2s` shutdown window plus
 * IPC headroom.
 */
export const EXECD_PTY_RETIREMENT_TIMEOUT_MS = 8_000;

/**
 * Optional data-driven rule tables for a `start` request plus the callbacks
 * their matching control frames reach. Rules are sent only when configured;
 * callbacks are optional because most terminals never opt in.
 */
export interface ExecdTerminalRuleOptions {
  statusRules?: ExecdStatusRuleSpec[];
  autoResponseRules?: ExecdAutoResponseRuleSpec[];
  onTerminalStatus?: (frame: ExecdTerminalStatusFrame) => void;
  onTerminalAutoResponse?: (frame: ExecdTerminalAutoResponseFrame) => void;
}

/** A single execution on the supervisor-owned multiplexed executor. */
export class ExecdWindowsPty implements IPty, ManagedPtyCustody {
  private readonly readyResult = Promise.withResolvers<void>();
  private readonly closedResult = Promise.withResolvers<void>();
  private readonly closeResult = Promise.withResolvers<void>();
  readonly ready = this.readyResult.promise;
  readonly closed = this.closedResult.promise;
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly oscListeners = new Set<(frame: ExecdTerminalOscFrame) => void>();
  private readonly pendingOscFrames: ExecdTerminalOscFrame[] = [];
  private oscExtractionProven = false;
  private readonly exitListeners = new Set<
    (event: { exitCode: number; signal?: number }) => void
  >();
  private readonly decoder = new StringDecoder("utf8");
  private readonly launch: ReturnType<typeof ptyBrokerLaunchSchema.parse>;
  private readonly pendingInput: Buffer[] = [];
  private readonly pendingControls: Control[] = [];
  private controlInFlight = false;
  private inputBytes = 0;
  private inputInFlight = false;
  private inputSeq = 0;
  private outputCursor = 0;
  // Ephemeral UTF-8 commit scanning mirrors this instance's decoder exactly:
  // both start empty and consume the same verified contiguous byte frames, so
  // the scan's clean positions are precisely the decoder-empty boundaries the
  // durable stream ledger may commit. Never persisted — re-adoption restarts
  // both at the replay boundary, which is clean by construction.
  private readonly scanState: Utf8ScanState = utf8ScanInitialState();
  private commitHighWaterByte = 0;
  private columns: number;
  private lines: number;
  private flowControl: boolean;
  private paused = false;
  private processId = 0;
  private creationTicks: string | undefined;
  private exitCode = 0;
  private startSent = false;
  private started = false;
  private exited = false;
  private closeRequested = false;
  private closeSent = false;
  private confirmed = false;
  private notAdmitted = false;
  private retirementProved = false;
  private finished = false;
  private failure: Error | undefined;
  private retirementTimer: ReturnType<typeof setTimeout> | undefined;
  readonly executorAdmission = {
    ready: this.ready,
    evidence: () => {
      if (!this.processId || !this.creationTicks)
        throw new Error("Executor process identity is unavailable.");
      return {
        pid: this.processId,
        creationTicks: this.creationTicks,
        jobName:
          process.platform === "win32"
            ? `Local\\poracode-execd-${this.authority.rootId}-${this.execution.executionGenerationId}`
            : `pgid:${this.processId}`,
      };
    },
    retirementOutcome: () => {
      if (!this.confirmed) return undefined;
      if (!this.startSent) return "not-attempted" as const;
      if (this.notAdmitted) return "not-admitted" as const;
      return this.retirementProved ? ("retired" as const) : undefined;
    },
  };

  constructor(
    command: string,
    args: string[],
    options: IWindowsPtyForkOptions,
    private readonly service: ExecdExecutorService,
    private readonly execution: ControlledPtyExecution,
    private readonly authority: ExecdAuthority,
    adoption?: { result: Readopted; pid: number; creationTicks: string },
    private readonly terminalRules: ExecdTerminalRuleOptions = {},
  ) {
    const env = sanitizeEnv(options.env ?? sanitizedProcessEnv);
    for (const key of Object.keys(env))
      if (key.toLowerCase() === DEVICE_WORKSPACE_AGENT_KEY_ENV.toLowerCase()) delete env[key];
    const parsed = ptyBrokerLaunchSchema.safeParse({
      command,
      args,
      options: {
        ...options,
        name: options.name ?? "xterm-color",
        cols: options.cols ?? 80,
        rows: options.rows ?? 24,
        cwd: options.cwd ?? process.cwd(),
        env,
      },
    });
    if (!parsed.success || parsed.data.options.cols > 32_767 || parsed.data.options.rows > 32_767)
      throw new Error("Unsupported Windows executor PTY launch options.");
    this.launch = parsed.data;
    this.columns = parsed.data.options.cols;
    this.lines = parsed.data.options.rows;
    this.flowControl = parsed.data.options.handleFlowControl ?? false;
    const testFrame = {
      v: EXECD_SERVICE_PROTOCOL_VERSION,
      rootId: authority.rootId,
      ...execution,
      streamGenerationId: this.service.streamGeneration(execution),
      ...this.startFrame(),
    };
    if (
      !execdServiceRequestSchema.safeParse(testFrame).success ||
      Buffer.byteLength(JSON.stringify(testFrame)) >= EXECD_FRAME_MAX_BYTES
    )
      throw new Error("Unsupported or oversized Windows executor PTY launch options.");
    registerManagedPty(this, this);
    void this.ready.catch(() => {});
    void this.closeResult.promise.catch(() => {});
    if (adoption) {
      this.startSent = true;
      this.started = true;
      this.processId = adoption.pid;
      this.creationTicks = adoption.creationTicks;
      this.columns = adoption.result.cols;
      this.lines = adoption.result.rows;
      this.inputSeq = adoption.result.highestInputSeq;
      // The executor's own replay start is authoritative for every version:
      // v4 executors replay exactly [H, T) at the host's ledger high-water,
      // while older executors report their full retained range here. Bytes
      // below this position are never retransmitted precisely because they
      // are already durable, so it is the correct initial scan floor for
      // commit metadata as well as the expected position of the first frame.
      this.outputCursor = adoption.result.replayFromByte;
      this.commitHighWaterByte = adoption.result.replayFromByte;
      this.readyResult.resolve();
    } else queueMicrotask(() => this.initialize());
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
    return this.confirmed;
  }
  get closing(): boolean {
    return this.closeRequested && !this.finished;
  }
  /**
   * Stream-authority commit position for durable write-back. Exact when read
   * synchronously inside an onData listener: the scan runs before the decode
   * in the same frame processing, so the returned high-water is precisely the
   * byte position through which the emitted text is durably decodable. See
   * execd-r5-protocol.md decision 6.
   */
  streamCommit(): {
    executionGenerationId: string;
    streamGenerationId: string;
    scopeKey: string;
    rootId: string;
    highWaterByte: number;
  } {
    return {
      executionGenerationId: this.execution.executionGenerationId,
      streamGenerationId: this.service.streamGeneration(this.execution),
      scopeKey: this.execution.scopeKey,
      rootId: this.authority.rootId,
      highWaterByte: this.commitHighWaterByte,
    };
  }
  get handleFlowControl(): boolean {
    return this.flowControl;
  }
  set handleFlowControl(enabled: boolean) {
    this.flowControl = enabled;
  }

  /**
   * Whether this executor already extracted OSC events before sending the
   * matching output frame. The first received `terminal-osc` frame is the
   * proof: executors with the opt-in switch off never send one, so the host
   * keeps its raw-stream extractor for them.
   */
  get terminalOscExtracted(): boolean {
    return this.oscExtractionProven;
  }

  readonly onData: IPty["onData"] = (listener) => {
    this.dataListeners.add(listener);
    return {
      dispose: () => {
        this.dataListeners.delete(listener);
      },
    };
  };
  /**
   * Subscribe to OSC batches the executor extracted for the next output frame.
   * Batches are delivered immediately before that frame's `onData` listeners so
   * existing output consumers keep their exact ordering.
   */
  readonly onOscEvent = (listener: (frame: ExecdTerminalOscFrame) => void): { dispose(): void } => {
    this.oscListeners.add(listener);
    return {
      dispose: () => {
        this.oscListeners.delete(listener);
      },
    };
  };
  /**
   * Drain OSC batches buffered for the output frame that is currently being
   * delivered. Synchronous consumers use this inside their `onData` listener;
   * when an `onOscEvent` listener exists it owns delivery first.
   */
  takeTerminalOscEvents(): ExecdTerminalOscFrame[] {
    return this.pendingOscFrames.splice(0);
  }
  readonly onExit: IPty["onExit"] = (listener) => {
    this.exitListeners.add(listener);
    return {
      dispose: () => {
        this.exitListeners.delete(listener);
      },
    };
  };

  write(data: string | Buffer): void {
    if (this.closeRequested) throw new Error("Terminal is closing; no input was accepted.");
    if (this.flowControl && typeof data === "string") {
      if (data === (this.launch.options.flowControlPause || "\x13")) {
        this.pause();
        return;
      }
      if (data === (this.launch.options.flowControlResume || "\x11")) {
        this.resume();
        return;
      }
    }
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    const chunks = Math.ceil(bytes.length / EXECD_INPUT_FRAME_BYTES);
    if (
      this.inputBytes + bytes.length > EXECD_INPUT_MAX_BYTES ||
      this.pendingInput.length + Number(this.inputInFlight) + chunks > EXECD_INPUT_MAX_CHUNKS
    )
      throw new Error(
        this.started
          ? "Terminal input queue is full; wait before retrying."
          : "Terminal startup input queue is full; wait for the terminal before retrying.",
      );
    for (let offset = 0; offset < bytes.length; offset += EXECD_INPUT_FRAME_BYTES)
      this.pendingInput.push(Buffer.from(bytes.subarray(offset, offset + EXECD_INPUT_FRAME_BYTES)));
    this.inputBytes += bytes.length;
    this.pumpInput();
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
    if (this.started) this.send({ type: "resize", cols, rows });
  }
  clear(): void {
    if (this.exited) throw new Error("Terminal has exited; no control was accepted.");
    if (this.started && !this.closeRequested) this.send({ type: "clear" });
  }
  pause(): void {
    if (this.exited) throw new Error("Terminal has exited; no control was accepted.");
    this.paused = true;
    if (this.started && !this.closeRequested) this.send({ type: "pause" });
  }
  resume(): void {
    if (this.exited) throw new Error("Terminal has exited; no control was accepted.");
    this.paused = false;
    if (this.started && !this.closeRequested) this.send({ type: "resume" });
  }
  renew(): void {
    if (this.started && !this.closeRequested && !this.finished) this.send({ type: "renew" });
  }
  kill(signal?: string): void {
    if (signal !== undefined) throw new Error("Windows PTY termination does not accept a signal.");
    void this.close().catch(() => {});
  }
  close(): Promise<void> {
    if (!this.closeRequested) {
      this.closeRequested = true;
      this.readyResult.reject(new Error("Windows PTY startup cancelled."));
      this.pendingInput.length = 0;
      this.discardControls();
      if (!this.startSent) this.finish();
      if (this.startSent && !this.exited) this.sendClose();
      else if (this.startSent) this.armRetirementTimeout();
    }
    return this.closeResult.promise;
  }

  private startFrame() {
    const { statusRules, autoResponseRules } = this.terminalRules;
    return {
      type: "start" as const,
      rootEpoch: this.authority.rootEpoch,
      authorityInstanceId: this.authority.authorityInstanceId,
      scopeKey: this.execution.scopeKey,
      command: this.launch.command,
      args: this.launch.args,
      cwd: this.launch.options.cwd,
      env: this.launch.options.env,
      cols: this.columns,
      rows: this.lines,
      ...(statusRules?.length ? { statusRules } : {}),
      ...(autoResponseRules?.length ? { autoResponseRules } : {}),
    };
  }
  private initialize(): void {
    if (this.closeRequested) {
      this.finish();
      return;
    }
    this.send(this.startFrame());
  }
  private send(
    body: Parameters<ExecdExecutorService["sendExecution"]>[1],
    callback?: () => void,
  ): void {
    if (this.pendingControls.length + Number(this.controlInFlight) >= MAX_PENDING_CONTROLS) {
      this.fail(new Error("Windows PTY executor control queue is full."), true);
      return;
    }
    this.pendingControls.push({ body, ...(callback ? { callback } : {}) });
    this.pumpControls();
  }
  private pumpControls(): void {
    if (this.finished || this.controlInFlight || this.pendingControls.length === 0) return;
    if (!this.sendControl()) this.service.waitForControl(this.sendControl);
  }
  private readonly sendControl = (): boolean => {
    const control = this.pendingControls[0];
    if (!control || this.finished || this.controlInFlight) return true;
    this.controlInFlight = true;
    if (control.body.type === "start") this.startSent = true;
    try {
      let shifted = false;
      const sent = this.service.sendExecution(this.execution, control.body, () => {
        if (!shifted && this.pendingControls[0] === control) {
          this.pendingControls.shift();
          shifted = true;
        }
        this.controlInFlight = false;
        control.callback?.();
        this.pumpControls();
      });
      if (!sent) {
        this.controlInFlight = false;
        if (control.body.type === "start") this.startSent = false;
        return false;
      }
      if (!shifted && this.pendingControls[0] === control) {
        this.pendingControls.shift();
        shifted = true;
      }
    } catch {
      this.service.fail(new Error("Windows PTY executor control send failed."));
    }
    return true;
  };
  private discardControls(): void {
    this.pendingControls.length = 0;
    this.service.cancelControlWait(this.sendControl);
  }
  private sendClose(): void {
    if (this.closeSent || this.confirmed || this.exited) return;
    this.armRetirementTimeout();
    this.closeSent = true;
    this.send({ type: "close" });
  }
  private pumpInput(): void {
    if (!this.started || this.closeRequested || this.inputInFlight) return;
    const bytes = this.pendingInput.shift();
    if (!bytes) return;
    if (this.inputSeq >= Number.MAX_SAFE_INTEGER - 1) {
      this.fail(new Error("Windows PTY input sequence is exhausted."), true);
      return;
    }
    this.inputInFlight = true;
    this.send({ type: "input", inputSeq: ++this.inputSeq, data: bytes.toString("base64") }, () => {
      this.inputBytes -= bytes.length;
      this.inputInFlight = false;
      this.pumpInput();
    });
  }

  matches(frame: ExecutionReply): boolean {
    return (
      frame.operationId === this.execution.operationId &&
      frame.operationSeq === this.execution.operationSeq &&
      frame.executionGenerationId === this.execution.executionGenerationId &&
      frame.leaseId === this.execution.leaseId &&
      frame.streamGenerationId === this.service.streamGeneration(this.execution)
    );
  }
  receive(frame: ExecutionReply): void {
    if (this.finished) return this.service.fail(new Error("Executor replied after retirement."));
    switch (frame.type) {
      case "renewed":
        return;
      case "started":
        if (!this.startSent || this.started || !frame.creationTicks)
          return this.service.fail(
            new Error("Executor startup reply is out of order or lacks process identity."),
          );
        this.started = true;
        this.processId = frame.pid;
        this.creationTicks = frame.creationTicks;
        if (!this.closeRequested) {
          if (frame.cols !== this.columns || frame.rows !== this.lines)
            this.send({ type: "resize", cols: this.columns, rows: this.lines });
          if (!this.closeRequested && this.paused) this.send({ type: "pause" });
          this.pumpInput();
          this.readyResult.resolve();
        }
        return;
      case "terminal-osc": {
        if (!this.started || this.exited)
          return this.service.fail(new Error("Executor OSC output is out of order."));
        // A PTY without a pipeline consumer (a workspace shell) never drains
        // batches; bound the buffer by dropping its oldest, never by failing.
        if (this.pendingOscFrames.length >= MAX_PENDING_OSC_FRAMES) this.pendingOscFrames.shift();
        this.oscExtractionProven = true;
        this.pendingOscFrames.push(frame);
        return;
      }
      case "terminal-status":
        if (!this.started || this.exited)
          return this.service.fail(new Error("Executor terminal status is out of order."));
        // Delivered synchronously in wire order, so a status that precedes its
        // output frame never observes later terminal state.
        this.terminalRules.onTerminalStatus?.(frame);
        return;
      case "terminal-auto-response":
        if (!this.started || this.exited)
          return this.service.fail(new Error("Executor terminal auto-response is out of order."));
        // The executor never writes the response itself; the callback decides.
        this.terminalRules.onTerminalAutoResponse?.(frame);
        return;
      case "output": {
        if (!this.started || this.exited)
          return this.service.fail(new Error("Executor output is out of order."));
        // Binary frames arrive as a raw view over the socket buffer; legacy
        // NDJSON frames are canonical base64.
        const bytes =
          typeof frame.data === "string" ? Buffer.from(frame.data, "base64") : frame.data;
        if (
          (typeof frame.data === "string" && bytes.toString("base64") !== frame.data) ||
          frame.fromByte !== this.outputCursor ||
          frame.toByte - frame.fromByte !== bytes.length
        )
          return this.service.fail(new Error("Windows PTY executor output cursor differs."));
        this.outputCursor = frame.toByte;
        const cleanPosition = scanUtf8CommitHighWater(bytes, frame.fromByte, this.scanState);
        if (cleanPosition !== -1) this.commitHighWaterByte = cleanPosition;
        this.flushOscEvents();
        const decoded = this.decoder.write(bytes);
        if (decoded) for (const listener of this.dataListeners) listener(decoded);
        return;
      }
      case "exited": {
        if (!this.started || this.exited)
          return this.service.fail(new Error("Executor exit reply is out of order."));
        this.exited = true;
        this.closeRequested = true;
        this.exitCode = frame.exitCode;
        const tail = this.decoder.end();
        // End-of-stream is itself a commit boundary: the flush resolves every
        // held byte permanently, so the full stream length becomes durable the
        // moment the tail persists.
        if (tail) {
          this.commitHighWaterByte = this.outputCursor;
          this.scanState.needed = 0;
          for (const listener of this.dataListeners) listener(tail);
        }
        this.pendingInput.length = 0;
        this.discardControls();
        this.armRetirementTimeout();
        return;
      }
      case "retired":
        if (!this.startSent || (!this.closeRequested && !this.exited))
          return this.service.fail(new Error("Executor retirement reply is out of order."));
        this.retirementProved = true;
        this.finish();
        return;
      case "error":
        if (frame.code === "protocol" || frame.code === "transport")
          return this.service.fail(new Error("Windows PTY executor protocol or transport failed."));
        if (frame.code === "launch" && frame.detail === NOT_ADMITTED_DETAIL) {
          if (!this.startSent || this.started)
            return this.service.fail(new Error("Executor no-admission reply is out of order."));
          this.notAdmitted = true;
          this.fail(new Error("Windows PTY executor refused launch."));
          this.finish();
          return;
        }
        this.fail(new Error(`Windows PTY executor refused ${frame.code}.`));
    }
  }
  serviceFailed(error: Error): void {
    this.fail(error);
    if (this.startSent && !this.finished) {
      clearTimeout(this.retirementTimer);
      this.closeResult.reject(new Error("Windows PTY executor retirement remains unconfirmed."));
    }
  }
  private fail(error: Error, closeExecution = false): void {
    if (this.finished) return;
    const report = !this.failure && !this.closeRequested;
    this.failure ??= error;
    this.closeRequested = true;
    this.readyResult.reject(error);
    this.pendingInput.length = 0;
    this.discardControls();
    if (report)
      for (const listener of this.dataListeners) listener(`\r\n[poracode] ${error.message}\r\n`);
    if (!this.startSent) this.finish();
    else if (closeExecution && !this.exited) this.sendClose();
    else this.armRetirementTimeout();
  }
  private flushOscEvents(): void {
    if (this.oscListeners.size === 0 || this.pendingOscFrames.length === 0) return;
    for (const frame of this.pendingOscFrames.splice(0))
      for (const listener of this.oscListeners) listener(frame);
  }
  private armRetirementTimeout(): void {
    if (this.retirementTimer || this.finished) return;
    this.retirementTimer = setTimeout(() => {
      this.closeResult.reject(new Error("Windows PTY executor retirement remains unconfirmed."));
    }, EXECD_PTY_RETIREMENT_TIMEOUT_MS);
    this.retirementTimer.unref?.();
  }
  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.confirmed = true;
    clearTimeout(this.retirementTimer);
    this.discardControls();
    this.service.forget(this.execution, this);
    this.pendingOscFrames.length = 0;
    this.readyResult.reject(this.failure ?? new Error("Windows PTY closed before startup."));
    try {
      if (!this.exited) {
        const tail = this.decoder.end();
        if (tail) for (const listener of this.dataListeners) listener(tail);
      }
      for (const listener of this.exitListeners)
        listener({ exitCode: this.failure ? 1 : this.exitCode });
    } finally {
      this.closedResult.resolve();
      this.closeResult.resolve();
      this.dataListeners.clear();
      this.exitListeners.clear();
    }
  }
}

/**
 * Read the stream-commit authority of a pty when it is executor-backed.
 * Exact only inside a synchronous onData listener callback; see execd-r5.
 */
export function execdStreamCommitOf(
  pty: object,
): ReturnType<ExecdWindowsPty["streamCommit"]> | undefined {
  const candidate = (pty as { streamCommit?: unknown }).streamCommit;
  if (typeof candidate !== "function") return undefined;
  return (candidate as ExecdWindowsPty["streamCommit"]).call(pty);
}

export interface ExecdTerminalOscSource {
  /** True when the executor already extracted OSC events for this PTY. */
  extracted: boolean;
  /** Drain the batches buffered for the output frame being delivered. */
  take(): ExecdTerminalOscFrame[];
}

/**
 * Read the executor OSC source of a pty when the pty buffers pre-extracted OSC
 * events. Also exact only inside a synchronous onData listener callback: the
 * executor buffers each batch until its matching output frame is decoded.
 */
export function execdTerminalOscOf(pty: object): ExecdTerminalOscSource | undefined {
  const candidate = pty as {
    terminalOscExtracted?: unknown;
    takeTerminalOscEvents?: unknown;
  };
  const take = candidate.takeTerminalOscEvents;
  if (typeof take !== "function") return undefined;
  return {
    extracted: candidate.terminalOscExtracted === true,
    take: () => (take as ExecdWindowsPty["takeTerminalOscEvents"]).call(pty),
  };
}
