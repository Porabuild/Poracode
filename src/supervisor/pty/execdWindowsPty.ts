import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { basename } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { TextDecoder } from "node:util";
import type { IPty, IWindowsPtyForkOptions } from "node-pty";
import { DEVICE_WORKSPACE_AGENT_KEY_ENV } from "@/shared/deviceWorkspaceAgentProof";
import {
  EXECD_FRAME_MAX_BYTES,
  EXECD_INPUT_FRAME_BYTES,
  EXECD_INPUT_MAX_BYTES,
  EXECD_INPUT_MAX_CHUNKS,
  EXECD_PROTOCOL_VERSION,
  execdReplySchema,
  execdRequestSchema,
  type ExecdReply,
  type ExecdRequest,
} from "@/shared/contracts/execd";
import { ptyBrokerLaunchSchema } from "@/shared/contracts/ptyBroker";
import { sanitizeEnv, sanitizedProcessEnv } from "../runtime/threadSession/spawnDiagnostics";
import { registerManagedPty, type ManagedPtyCustody } from "./managedPty";
import { ptyBootstrapEnvironment } from "./windowsPtyJob";

// The epoch fences all executions owned by this supervisor process.
const controlEpoch = randomUUID();
type Identity = Pick<
  ExecdRequest,
  "v" | "nonce" | "leaseId" | "controlEpoch" | "executionGeneration" | "streamGeneration"
>;
type RequestBody<T = ExecdRequest> = T extends ExecdRequest ? Omit<T, keyof Identity> : never;

/** Experimental private executor; the supervisor remains the terminal stream authority. */
export class ExecdWindowsPty implements IPty, ManagedPtyCustody {
  private readonly readyResult = Promise.withResolvers<void>();
  private readonly closedResult = Promise.withResolvers<void>();
  private readonly closeResult = Promise.withResolvers<void>();
  readonly ready = this.readyResult.promise;
  readonly closed = this.closedResult.promise;
  private readonly identity: Identity = {
    v: EXECD_PROTOCOL_VERSION,
    nonce: randomBytes(24).toString("hex"),
    leaseId: randomUUID(),
    controlEpoch,
    executionGeneration: 1,
    streamGeneration: 1,
  };
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<
    (event: { exitCode: number; signal?: number }) => void
  >();
  private readonly decoder = new StringDecoder("utf8");
  private readonly launch: ReturnType<typeof ptyBrokerLaunchSchema.parse>;
  private readonly pendingInput: Buffer[] = [];
  private readonly frameParts: Buffer[] = [];
  private child: ChildProcessWithoutNullStreams | undefined;
  private frameBytes = 0;
  private inputBytes = 0;
  private controlBytes = 0;
  private inputInFlight = false;
  private inputSeq = 0;
  private outputCursor = 0;
  private columns: number;
  private lines: number;
  private flowControl: boolean;
  private paused = false;
  private processId = 0;
  private exitCode = 0;
  private bound = false;
  private startSent = false;
  private started = false;
  private exited = false;
  private closeRequested = false;
  private closeSent = false;
  private retired = false;
  private confirmed = false;
  private finished = false;
  private failure: Error | undefined;
  private retirementTimer: ReturnType<typeof setTimeout> | undefined;
  private handshakeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    command: string,
    args: string[],
    options: IWindowsPtyForkOptions,
    private readonly executorPath: string,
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
    const start = this.startFrame();
    if (
      !execdRequestSchema.safeParse({ ...this.identity, ...start }).success ||
      Buffer.byteLength(JSON.stringify({ ...this.identity, ...start })) >= EXECD_FRAME_MAX_BYTES
    )
      throw new Error("Unsupported or oversized Windows executor PTY launch options.");
    registerManagedPty(this, this);
    void this.ready.catch(() => {});
    void this.closeResult.promise.catch(() => {});
    // Admission returns before the executor is spawned, so same-turn cancellation has no effect.
    queueMicrotask(() => this.initialize());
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
  get handleFlowControl(): boolean {
    return this.flowControl;
  }
  set handleFlowControl(enabled: boolean) {
    this.flowControl = enabled;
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
  kill(signal?: string): void {
    if (signal !== undefined) throw new Error("Windows PTY termination does not accept a signal.");
    void this.close().catch(() => {});
  }
  close(): Promise<void> {
    if (!this.closeRequested) {
      this.closeRequested = true;
      this.readyResult.reject(new Error("Windows PTY startup cancelled."));
      this.pendingInput.length = 0;
      if (this.bound) this.sendClose();
      else this.child?.stdin.end();
      clearTimeout(this.handshakeTimer);
      if (this.child) this.armRetirementTimeout();
    }
    return this.closeResult.promise;
  }

  private startFrame(): RequestBody {
    return {
      type: "start",
      command: this.launch.command,
      args: this.launch.args,
      cwd: this.launch.options.cwd,
      env: this.launch.options.env,
      cols: this.columns,
      rows: this.lines,
    };
  }

  private initialize(): void {
    if (this.closeRequested) {
      // No process was ever created. This is completion, not a retired acknowledgement.
      this.finishWithoutProcess();
      return;
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(
        this.executorPath,
        ["--serve", this.identity.nonce, this.identity.leaseId, this.identity.controlEpoch],
        {
          env: ptyBootstrapEnvironment(process.env),
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        },
      );
    } catch {
      this.fail(new Error("Windows PTY executor could not start."));
      this.finishWithoutProcess();
      return;
    }
    this.child = child;
    this.handshakeTimer = setTimeout(() => {
      this.fail(new Error("Windows PTY executor ready handshake timed out."));
    }, 5_000);
    child.stdout.on("data", (chunk: Buffer) => this.receiveBytes(chunk));
    // Executor diagnostics are never terminal data and may contain private details.
    child.stderr.resume();
    child.on("error", () => this.fail(new Error("Windows PTY executor could not start.")));
    for (const stream of [child.stdin, child.stdout, child.stderr])
      stream.on("error", () => this.fail(new Error("Windows PTY executor pipe failed.")));
    child.once("close", () => this.executorClosed());
  }

  private send(body: RequestBody, callback?: () => void): void {
    const child = this.child;
    if (!child || child.stdin.destroyed || !child.stdin.writable) {
      this.fail(new Error("Windows PTY executor control channel is disconnected."));
      return;
    }
    const text = `${JSON.stringify({ ...this.identity, ...body })}\n`;
    const size = Buffer.byteLength(text);
    if (size > EXECD_FRAME_MAX_BYTES || this.controlBytes + size > EXECD_FRAME_MAX_BYTES) {
      this.fail(new Error("Windows PTY executor control queue exceeds its limit."));
      return;
    }
    this.controlBytes += size;
    try {
      child.stdin.write(text, (error) => {
        this.controlBytes -= size;
        if (error) this.fail(new Error("Windows PTY executor control send failed."));
        else callback?.();
      });
    } catch {
      this.controlBytes -= size;
      this.fail(new Error("Windows PTY executor control send failed."));
    }
  }

  private sendClose(): void {
    if (this.closeSent || this.retired || this.exited) return;
    this.closeSent = true;
    this.send({ type: "close" });
  }

  private pumpInput(): void {
    if (!this.started || this.closeRequested || this.inputInFlight) return;
    const bytes = this.pendingInput.shift();
    if (!bytes) return;
    if (this.inputSeq >= Number.MAX_SAFE_INTEGER) {
      this.fail(new Error("Windows PTY input sequence is exhausted."));
      return;
    }
    this.inputInFlight = true;
    this.send({ type: "input", inputSeq: ++this.inputSeq, data: bytes.toString("base64") }, () => {
      this.inputBytes -= bytes.length;
      this.inputInFlight = false;
      this.pumpInput();
    });
  }

  private receiveBytes(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length && !this.finished) {
      const end = chunk.indexOf(10, offset);
      const part = chunk.subarray(offset, end === -1 ? chunk.length : end);
      this.frameBytes += part.length;
      if (this.frameBytes >= EXECD_FRAME_MAX_BYTES) {
        this.fail(new Error("Windows PTY executor frame exceeds its limit."));
        this.frameParts.length = 0;
        this.frameBytes = 0;
        this.child?.stdout.destroy();
        return;
      }
      this.frameParts.push(part);
      if (end === -1) return;
      const bytes = Buffer.concat(this.frameParts, this.frameBytes);
      this.frameParts.length = 0;
      this.frameBytes = 0;
      offset = end + 1;
      try {
        const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
        this.receive(value);
      } catch {
        this.fail(new Error("Windows PTY executor protocol differs."));
      }
    }
  }

  private receive(value: unknown): void {
    const parsed = execdReplySchema.safeParse(value);
    if (
      !parsed.success ||
      Object.entries(this.identity).some(
        ([key, expected]) => parsed.data[key as keyof Identity] !== expected,
      )
    ) {
      this.fail(new Error("Windows PTY executor protocol or identity differs."));
      return;
    }
    const frame: ExecdReply = parsed.data;
    if (this.retired) {
      this.fail(new Error("Windows PTY executor replied after retirement."));
      return;
    }
    switch (frame.type) {
      case "ready":
        if (this.bound || frame.pid !== this.child?.pid || frame.arch !== process.arch) {
          this.fail(new Error("Windows PTY executor identity differs."));
          return;
        }
        this.bound = true;
        clearTimeout(this.handshakeTimer);
        if (this.closeRequested) {
          if (!this.child?.stdin.destroyed && this.child?.stdin.writable) this.sendClose();
        } else {
          this.startSent = true;
          this.send(this.startFrame());
        }
        return;
      case "started":
        if (!this.bound || !this.startSent || this.started) {
          this.fail(new Error("Windows PTY executor startup reply is out of order."));
          return;
        }
        this.started = true;
        this.processId = frame.pid;
        if (!this.closeRequested) {
          if (frame.cols !== this.columns || frame.rows !== this.lines)
            this.send({ type: "resize", cols: this.columns, rows: this.lines });
          if (!this.closeRequested && this.paused) this.send({ type: "pause" });
          this.pumpInput();
          if (!this.failure) this.readyResult.resolve();
        }
        return;
      case "output": {
        if (!this.started || this.exited) {
          this.fail(new Error("Windows PTY executor output is out of order."));
          return;
        }
        const bytes = Buffer.from(frame.data, "base64");
        if (
          bytes.toString("base64") !== frame.data ||
          frame.fromByte !== this.outputCursor ||
          frame.toByte - frame.fromByte !== bytes.length
        ) {
          this.fail(new Error("Windows PTY executor output cursor differs."));
          return;
        }
        this.outputCursor = frame.toByte;
        const decoded = this.decoder.write(bytes);
        if (decoded) for (const listener of this.dataListeners) listener(decoded);
        return;
      }
      case "exited":
        if (!this.started || this.exited) {
          this.fail(new Error("Windows PTY executor exit reply is out of order."));
          return;
        }
        this.exited = true;
        this.closeRequested = true;
        this.exitCode = frame.exitCode;
        const tail = this.decoder.end();
        if (tail) for (const listener of this.dataListeners) listener(tail);
        this.pendingInput.length = 0;
        this.armRetirementTimeout();
        return;
      case "retired":
        if (!this.bound || (!this.closeRequested && !this.exited)) {
          this.fail(new Error("Windows PTY executor retirement reply is out of order."));
          return;
        }
        this.retired = true;
        return;
      case "error":
        if (!this.bound) {
          this.fail(new Error("Windows PTY executor error is out of order."));
          return;
        }
        this.fail(new Error(`Windows PTY executor refused ${frame.code}.`));
    }
  }

  private fail(error: Error): void {
    if (this.finished) return;
    const report = !this.failure && !this.closeRequested;
    clearTimeout(this.handshakeTimer);
    this.failure ??= error;
    this.readyResult.reject(error);
    this.closeRequested = true;
    this.pendingInput.length = 0;
    // EOF invalidates the lease; never replay an input or launch after an ambiguous send.
    this.child?.stdin.end();
    if (this.child) this.armRetirementTimeout();
    if (report)
      for (const listener of this.dataListeners) listener(`\r\n[poracode] ${error.message}\r\n`);
  }

  private armRetirementTimeout(): void {
    if (this.retirementTimer || this.finished) return;
    this.retirementTimer = setTimeout(() => {
      this.child?.stdin.end();
      // Rust has five seconds to drain after receiving EOF; leave a margin before killing it.
      this.retirementTimer = setTimeout(() => {
        this.child?.kill();
        this.retirementTimer = setTimeout(() => {
          this.closeResult.reject(
            new Error("Windows PTY executor retirement remains unconfirmed."),
          );
        }, 1_000);
      }, 6_000);
    }, 2_000);
  }

  private finishWithoutProcess(): void {
    this.finished = true;
    this.confirmed = true;
    try {
      for (const listener of this.exitListeners) listener({ exitCode: this.failure ? 1 : 0 });
    } finally {
      this.closedResult.resolve();
      this.closeResult.resolve();
    }
  }

  private executorClosed(): void {
    clearTimeout(this.retirementTimer);
    clearTimeout(this.handshakeTimer);
    if (this.frameBytes) this.fail(new Error("Windows PTY executor frame was truncated."));
    if (!this.closeRequested) this.fail(new Error("Windows PTY executor closed unexpectedly."));
    if (this.startSent && !this.retired) {
      this.fail(new Error("Windows PTY executor closed without retirement confirmation."));
      this.finished = true;
      clearTimeout(this.retirementTimer);
      this.closeResult.reject(new Error("Windows PTY executor retirement remains unconfirmed."));
      return;
    }
    this.finished = true;
    this.confirmed = true;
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
