import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { Duplex, PassThrough, Writable, type Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import {
  FramedIpcTransport,
  prepareJsonFrame,
  type PreparedJsonFrame,
} from "@/shared/ipc/transport/framedIpcTransport";
import { CodexRpcQueueBudget, MAX_CODEX_PENDING_INPUT_BYTES } from "./codexRpcBudget";
import {
  ACP_TERMINAL_TRANSPORT,
  ACP_TRANSPORT,
  ONE_SHOT_TRANSPORT,
  providerTransportCommand,
  resolveTransportMode,
  type NativeTransportCapability,
} from "./providerTransport";

export {
  ACP_TERMINAL_TRANSPORT,
  ACP_TRANSPORT,
  ONE_SHOT_TRANSPORT,
  type NativeTransportCapability,
};

export interface NativeProviderMessage {
  readonly classification: string;
  readonly raw: unknown;
}

export interface ProviderTransportLaunchSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  /** Only explicit provider overrides are sent; the helper inherits host env. */
  readonly env?: Readonly<Record<string, string>>;
  /** On helper EOF, close child stdin and give the child time to stop cleanly. */
  readonly gracefulStdinEof?: boolean;
}

export interface ProviderTransportProcess extends EventEmitter {
  readonly stdin: Writable;
  /** Structured Codex JSON-RPC input. Rust validates and serializes each message. */
  readonly requestMessages: Writable;
  readonly messages: Readable;
  readonly stderr: PassThrough;
  pid: number | undefined;
  /** PID of the provider process managed by the native helper. */
  providerPid?: number | undefined;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  killed: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  ref(): this;
  unref(): this;
}

export interface StartedProviderTransport {
  readonly child: ProviderTransportProcess;
  /** Resolves when the native helper has spawned the provider process. */
  readonly ready: Promise<void>;
}

interface TransportMessage {
  readonly writeId?: unknown;
  readonly classification?: unknown;
  readonly raw?: unknown;
  readonly kind?: unknown;
  readonly stream?: unknown;
  readonly data?: unknown;
  readonly pid?: unknown;
  readonly code?: unknown;
  readonly signal?: unknown;
  readonly message?: unknown;
  readonly callId?: unknown;
  readonly channelId?: unknown;
}

const CODEX_RPC_COMMAND = Symbol("poracode.codex.rpcCommand");
const CODEX_RPC_BUDGETS = new WeakMap<ProviderTransportProcess, CodexRpcQueueBudget>();
const CODEX_RPC_ENVELOPE_HEADROOM_BYTES = 1024;
const MAX_LARGE_MESSAGE_FRAME_BYTES = 64 * 1024 * 1024 + 64 * 1024 + 1024;
const MAX_DEFAULT_MESSAGE_FRAME_BYTES = 16 * 1024 * 1024 + 1024;
type CodexRpcCommand =
  | {
      readonly [CODEX_RPC_COMMAND]: "call";
      readonly callId: string;
      readonly frame: PreparedJsonFrame;
    }
  | { readonly [CODEX_RPC_COMMAND]: "cancel"; readonly channelId: string };

/** Queue a Codex JSON-RPC call through the same ordered structured-write stream. */
export function writeCodexRpcCall(
  child: ProviderTransportProcess,
  channelId: string,
  message: Record<string, unknown>,
  timeoutMs: number,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const callId = message.id;
    if (typeof callId !== "string") {
      reject(new Error("Codex RPC call id must be a string."));
      return;
    }
    let frame: PreparedJsonFrame;
    try {
      frame = prepareJsonFrame(
        {
          kind: "rpcCall",
          callId,
          channelId,
          timeoutMs,
          data: message,
        },
        MAX_LARGE_MESSAGE_FRAME_BYTES,
      );
    } catch (error) {
      reject(asError(error));
      return;
    }
    const budget = codexRpcBudget(child);
    const reservationError = budget.reserve(
      callId,
      frame.byteLength,
      MAX_CODEX_PENDING_INPUT_BYTES + CODEX_RPC_ENVELOPE_HEADROOM_BYTES,
    );
    if (reservationError) {
      reject(reservationError);
      return;
    }
    const command: CodexRpcCommand = {
      [CODEX_RPC_COMMAND]: "call",
      callId,
      frame,
    };
    try {
      child.requestMessages.write(command, (error) => {
        if (error) {
          budget.release(callId);
          reject(error);
        } else {
          resolve();
        }
      });
    } catch (error) {
      budget.release(callId);
      reject(asError(error));
    }
  });
}

function codexRpcBudget(child: ProviderTransportProcess): CodexRpcQueueBudget {
  const existing = CODEX_RPC_BUDGETS.get(child);
  if (existing) return existing;
  const budget = new CodexRpcQueueBudget(MAX_CODEX_PENDING_INPUT_BYTES);
  const release = (callId: unknown) => {
    if (typeof callId === "string") budget.release(callId);
  };
  child.on("rpcAccepted", release);
  child.on("rpcFailure", release);
  child.once("error", () => budget.clear());
  child.once("exit", () => budget.clear());
  CODEX_RPC_BUDGETS.set(child, budget);
  return budget;
}

/** Queue channel cancellation after its already accepted writes. */
export function cancelCodexRpcChannel(child: ProviderTransportProcess, channelId: string): void {
  const command: CodexRpcCommand = { [CODEX_RPC_COMMAND]: "cancel", channelId };
  child.requestMessages.write(command, () => undefined);
}

const READY_TIMEOUT_MS = 30_000;
const MAX_STDIN_FRAME_BYTES = 1024 * 1024;

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** Split on code-point boundaries and keep JSON data frames comfortably bounded. */
function* boundedUtf8Chunks(text: string, maxBytes: number): Iterable<string> {
  // Most protocol messages fit in one frame. Only encode the large ones.
  if (Buffer.byteLength(text) <= maxBytes) {
    if (text.length) yield text;
    return;
  }
  const data = Buffer.from(text);
  let start = 0;
  while (start < data.length) {
    let end = Math.min(start + maxBytes, data.length);
    while (end < data.length && (data[end]! & 0xc0) === 0x80) end--;
    yield data.toString("utf8", start, end);
    start = end;
  }
}

class ProviderProcess extends EventEmitter implements ProviderTransportProcess {
  readonly messages = new PassThrough({ objectMode: true, highWaterMark: 1 });
  readonly stderr = new PassThrough({ highWaterMark: 64 * 1024 });
  readonly stdin: Writable;
  readonly requestMessages: Writable;
  pid: number | undefined = undefined;
  providerPid: number | undefined = undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;

  private transport: FramedIpcTransport | undefined;
  private helper: ChildProcess | undefined;
  private ipcStream: Duplex | undefined;
  private readyResolve!: () => void;
  private readyReject!: (error: Error) => void;
  private readySettled = false;
  private failed = false;
  private exitEmitted = false;
  private closeEmitted = false;
  private helperClosed = false;
  private channelClosed = false;
  private messagesBlocked = false;
  private stderrBlocked = false;
  private readyTimer: NodeJS.Timeout | undefined;
  private writeId = 0;
  private pendingWrite: ((error?: Error | null) => void) | undefined;
  private pendingRpcAck:
    | { readonly kind: "call"; readonly callId: string }
    | { readonly kind: "cancel"; readonly channelId: string }
    | undefined;
  private readonly terminal: boolean;
  private readonly stdinDecoder = new StringDecoder("utf8");
  readonly ready = new Promise<void>((resolve, reject) => {
    this.readyResolve = resolve;
    this.readyReject = reject;
  });

  constructor(private readonly capability: NativeTransportCapability) {
    super();
    this.terminal = capability.outputMode === "terminal";
    // Consumers attach after readiness; internal listeners prevent a stream
    // error from becoming an unhandled EventEmitter error during that window.
    const ready = this.ready;
    this.stdin = new Writable({
      highWaterMark: 64 * 1024,
      construct(callback) {
        // Pre-launch SDK writes stay subject to Writable backpressure.
        void ready.then(
          () => callback(),
          (error: unknown) => callback(asError(error)),
        );
      },
      write: (chunk: Buffer | string, _encoding, callback) => {
        if (this.exitEmitted || this.failed || this.exitCode !== null || this.signalCode !== null) {
          callback(new Error("Provider already exited."));
          return;
        }
        if (this.capability.inputMode !== "raw") {
          callback(new Error("Raw stdin is available only for one-shot transports."));
          return;
        }
        const decoded =
          typeof chunk === "string" ? chunk : this.stdinDecoder.write(Buffer.from(chunk));
        this.sendText(decoded, callback);
      },
      final: (callback) => {
        if (this.exitEmitted || this.failed || this.exitCode !== null || this.signalCode !== null) {
          callback();
          return;
        }
        const tail = this.stdinDecoder.end();
        this.sendText(tail, (error) => {
          if (error) {
            callback(error);
            return;
          }
          this.send({ kind: "stdinEnd" }, callback);
        });
      },
    });
    this.requestMessages = new Writable({
      objectMode: true,
      highWaterMark: 16,
      construct(callback) {
        void ready.then(
          () => callback(),
          (error: unknown) => callback(asError(error)),
        );
      },
      write: (message: unknown, _encoding, callback) => {
        if (this.capability.inputMode !== "json-rpc") {
          callback(new Error("Structured JSON-RPC input is unavailable for this transport."));
          return;
        }
        if (
          this.capability.budgetedRpc &&
          typeof message === "object" &&
          message !== null &&
          CODEX_RPC_COMMAND in message
        ) {
          this.sendCodexRpcCommand(message as CodexRpcCommand, callback);
          return;
        }
        this.sendJson(message, callback);
      },
      final: (callback) => {
        if (this.exitEmitted || this.failed || this.exitCode !== null || this.signalCode !== null) {
          callback();
          return;
        }
        this.send({ kind: "stdinEnd" }, callback);
      },
    });
    this.ready.catch(() => undefined);
    this.stdin.on("error", () => undefined);
    this.requestMessages.on("error", () => undefined);
    this.messages.on("error", () => undefined);
    this.stderr.on("error", () => undefined);
    this.messages.on("drain", () => {
      this.messagesBlocked = false;
      this.resumeIpcIfPossible();
    });
    this.stderr.on("drain", () => {
      this.stderrBlocked = false;
      this.resumeIpcIfPossible();
    });
  }

  attachHelper(helper: ChildProcess): void {
    this.helper = helper;
    this.pid = helper.pid ?? undefined;
    helper.once("error", (error) => this.fail(error));
    helper.once("close", () => {
      this.helperClosed = true;
      // A slow consumer can leave the exit frame buffered in the bridge
      // after the helper has closed. The provider's exit frame is authoritative.
      this.finishClose();
    });
    this.readyTimer = setTimeout(
      () => this.fail(new Error("Native provider transport did not become ready in time.")),
      READY_TIMEOUT_MS,
    );
    this.readyTimer.unref();
  }

  attachTransport(
    ipcStream: Duplex,
    transport: FramedIpcTransport,
    getOutputError?: () => Error | undefined,
  ): void {
    this.ipcStream = ipcStream;
    this.transport = transport;
    transport.onMessage((message: unknown) => this.onMessage(message as TransportMessage));
    transport.onClose((error) => {
      this.channelClosed = true;
      if (!this.exitEmitted && !this.failed)
        this.fail(
          error ??
            getOutputError?.() ??
            new Error("Native provider transport closed before provider exit."),
        );
      this.finishClose();
    });
  }

  onReady(pid: number): void {
    if (this.readySettled || this.failed) return;
    this.providerPid = pid;
    this.readySettled = true;
    this.clearReadyTimer();
    this.readyResolve();
    this.emit("spawn");
  }

  send(message: unknown, callback?: (error?: Error | null) => void): void {
    const transport = this.transport;
    if (!transport?.isConnected || this.failed) {
      callback?.(new Error("Native provider transport is closed."));
      return;
    }
    transport.send(message, (error) => callback?.(error ?? undefined));
  }

  private sendJson(value: unknown, callback: (error?: Error | null) => void): void {
    if (this.pendingWrite) {
      callback(new Error("Native provider transport already has a pending write."));
      return;
    }
    const writeId = ++this.writeId;
    this.pendingWrite = callback;
    this.send({ kind: "writeJson", writeId, data: value }, (error) => {
      if (error && this.writeId === writeId) this.completeWrite(error);
    });
  }

  private sendCodexRpcCommand(
    command: CodexRpcCommand,
    callback: (error?: Error | null) => void,
  ): void {
    if (this.pendingWrite) {
      callback(new Error("Native provider transport already has a pending write."));
      return;
    }
    this.pendingWrite = callback;
    if (command[CODEX_RPC_COMMAND] === "call") {
      const callId = command.callId;
      this.pendingRpcAck = { kind: "call", callId };
      this.send(command.frame, (error) => {
        if (error && this.pendingRpcAck?.kind === "call" && this.pendingRpcAck.callId === callId)
          this.completeWrite(error);
      });
      return;
    }
    this.pendingRpcAck = { kind: "cancel", channelId: command.channelId };
    this.send({ kind: "cancelRpcChannel", channelId: command.channelId }, (error) => {
      if (
        error &&
        this.pendingRpcAck?.kind === "cancel" &&
        this.pendingRpcAck.channelId === command.channelId
      ) {
        this.completeWrite(error);
      }
    });
  }

  private sendText(text: string, callback: (error?: Error | null) => void): void {
    const chunks = boundedUtf8Chunks(text, MAX_STDIN_FRAME_BYTES)[Symbol.iterator]();
    const next = (error?: Error | null): void => {
      if (error) {
        callback(error);
        return;
      }
      const chunk = chunks.next();
      if (chunk.done) {
        callback();
        return;
      }
      // Writable serializes _write calls. Release backpressure after hostd
      // confirms each raw one-shot chunk reached provider stdin.
      const writeId = ++this.writeId;
      this.pendingWrite = next;
      this.send({ kind: "write", writeId, data: chunk.value }, (writeError) => {
        if (writeError && this.writeId === writeId) this.completeWrite(writeError);
      });
    };
    next();
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    if ((this.exitEmitted && !this.terminal) || this.closeEmitted || this.failed) return false;
    this.killed = true;
    if (!this.readySettled) {
      this.fail(new Error("Native provider startup cancelled."));
      return true;
    }
    this.send({
      kind: "kill",
      ...(typeof signal === "string" ? { signal } : {}),
    });
    return true;
  }

  ref(): this {
    this.helper?.ref();
    return this;
  }

  unref(): this {
    this.helper?.unref();
    return this;
  }

  fail(error: Error): void {
    if (this.failed || this.closeEmitted) return;
    this.failed = true;
    this.completeWrite(error);
    this.clearReadyTimer();
    this.rejectReadyIfPending(error);
    if (this.listenerCount("error") > 0) this.emit("error", error);
    if (!this.helper) this.helperClosed = true;
    this.messages.destroy();
    this.stderr.destroy();
    this.stdin.destroy();
    this.requestMessages.destroy();
    // Closing the control pipe requests native process-tree cleanup.
    // Killing the detached helper itself could strand the provider.
    this.transport?.close();
    this.helper?.stdin?.destroy();
    this.finishClose();
  }

  private completeWrite(error?: Error): void {
    const done = this.pendingWrite;
    this.pendingWrite = undefined;
    this.pendingRpcAck = undefined;
    done?.(error);
  }

  private onMessage(message: TransportMessage): void {
    if (this.failed || this.closeEmitted) return;
    if (
      this.exitEmitted &&
      message.kind !== "exit" &&
      !(this.terminal && message.kind === "terminalOutput")
    ) {
      this.fail(new Error("Native provider transport sent data after provider exit."));
      return;
    }
    switch (message.kind) {
      case "written":
        if (!this.pendingWrite || message.writeId !== this.writeId) {
          this.fail(new Error("Unexpected native provider write receipt."));
          return;
        }
        this.completeWrite();
        return;
      case "rpcAccepted":
        if (this.pendingRpcAck?.kind !== "call" || message.callId !== this.pendingRpcAck.callId) {
          this.fail(new Error("Unexpected native Codex RPC acceptance."));
          return;
        }
        this.emit("rpcAccepted", message.callId);
        this.completeWrite();
        return;
      case "rpcChannelCancelled":
        if (
          this.pendingRpcAck?.kind !== "cancel" ||
          message.channelId !== this.pendingRpcAck.channelId
        ) {
          this.fail(new Error("Unexpected native Codex RPC cancellation receipt."));
          return;
        }
        this.completeWrite();
        return;
      case "rpcResult":
        if (typeof message.callId !== "string" || !Object.hasOwn(message, "raw")) {
          this.fail(new Error("Malformed native Codex RPC result."));
          return;
        }
        this.emit("rpcResult", message.callId, message.raw);
        return;
      case "rpcFailure": {
        if (typeof message.callId !== "string" || typeof message.message !== "string") {
          this.fail(new Error("Malformed native Codex RPC failure."));
          return;
        }
        const error = new Error(message.message);
        if (this.pendingRpcAck?.kind === "call" && this.pendingRpcAck.callId === message.callId) {
          // This call was rejected before acceptance. Passing its error
          // to Writable would destroy the shared stream for sibling channels.
          this.completeWrite();
        }
        this.emit("rpcFailure", message.callId, error);
        return;
      }
      case "ready":
        if (!Number.isSafeInteger(message.pid) || (message.pid as number) <= 0) {
          this.fail(new Error("Native provider transport returned an invalid pid."));
          return;
        }
        this.onReady(message.pid as number);
        return;
      case "terminalOutput":
        if (
          !this.terminal ||
          (message.stream !== "stdout" && message.stream !== "stderr") ||
          typeof message.data !== "string"
        ) {
          this.fail(new Error("Malformed ACP terminal output."));
          return;
        }
        if (!this.messages.write(message)) {
          this.messagesBlocked = true;
          this.ipcStream?.pause();
        }
        return;
      case "message":
        if (typeof message.classification !== "string" || !Object.hasOwn(message, "raw")) {
          this.fail(new Error("Malformed provider message envelope."));
          return;
        }
        if (!this.messages.write({ classification: message.classification, raw: message.raw })) {
          this.messagesBlocked = true;
          this.ipcStream?.pause();
        }
        return;
      case "stderr":
        if (typeof message.data !== "string") {
          this.fail(new Error("Native provider transport returned malformed stderr."));
          return;
        }
        if (!this.stderr.write(message.data)) {
          this.stderrBlocked = true;
          this.ipcStream?.pause();
        }
        return;
      case "exit":
        if (this.exitEmitted) return;
        this.rejectReadyIfPending(
          new Error("Native provider transport exited before provider readiness."),
        );
        this.exitCode = typeof message.code === "number" ? message.code : null;
        this.signalCode =
          typeof message.signal === "string" ? (message.signal as NodeJS.Signals) : null;
        this.emitExit();
        if (!this.terminal) this.finishStreams();
        return;
      case "error": {
        const failure = new Error(
          typeof message.message === "string"
            ? message.message
            : "Native provider transport failed.",
        );
        if (message.code === "ENOENT" || message.code === "EACCES")
          Object.assign(failure, { nativeLaunchCode: message.code });
        this.fail(failure);
        return;
      }
      default:
        this.fail(new Error("Native provider transport sent an unknown message."));
    }
  }

  private resumeIpcIfPossible(): void {
    if (!this.messagesBlocked && !this.stderrBlocked && !this.failed) this.ipcStream?.resume();
  }

  private finishStreams(): void {
    this.clearReadyTimer();
    this.messages.end();
    this.stderr.end();
    if (!this.stdin.destroyed) this.stdin.end();
    if (!this.requestMessages.destroyed) this.requestMessages.end();
  }

  private emitExit(): void {
    if (this.exitEmitted) return;
    this.exitEmitted = true;
    this.completeWrite(new Error("Provider exited before acknowledging input."));
    this.emit("exit", this.exitCode, this.signalCode);
  }

  private finishClose(): void {
    if (this.closeEmitted || !this.helperClosed || (!this.channelClosed && !this.failed)) return;
    this.closeEmitted = true;
    if (!this.exitEmitted) {
      this.exitCode = this.helper?.exitCode || 1;
      this.signalCode = this.helper?.signalCode ?? null;
      this.emitExit();
    }
    this.clearReadyTimer();
    if (this.terminal && !this.failed) this.finishStreams();
    this.emit("close", this.exitCode, this.signalCode);
  }

  private clearReadyTimer(): void {
    if (this.readyTimer) clearTimeout(this.readyTimer);
    this.readyTimer = undefined;
  }

  private rejectReadyIfPending(error: Error): void {
    if (this.readySettled) return;
    this.readySettled = true;
    this.clearReadyTimer();
    this.readyReject(error);
  }
}

/**
 * Launch a provider through hostd. The native helper owns the process tree;
 * this adapter preserves the Node child-process stream/event surface.
 */
export function startProviderTransportSync(
  capability: NativeTransportCapability,
  spec: ProviderTransportLaunchSpec,
): StartedProviderTransport {
  const child = new ProviderProcess(capability);
  void launch(child, capability, spec).catch((error: unknown) => child.fail(asError(error)));
  return { child, ready: child.ready };
}

export async function startProviderTransport(
  capability: NativeTransportCapability,
  spec: ProviderTransportLaunchSpec,
): Promise<StartedProviderTransport> {
  const child = new ProviderProcess(capability);
  await launch(child, capability, spec);
  return { child, ready: child.ready };
}

/** Terminal commands receive exactly the caller's environment, separate from hostd. */
export function startAcpTerminalTransport(
  spec: ProviderTransportLaunchSpec & { readonly env: Readonly<Record<string, string>> },
): StartedProviderTransport {
  const child = new ProviderProcess(ACP_TERMINAL_TRANSPORT);
  void launch(child, ACP_TERMINAL_TRANSPORT, spec).catch((error: unknown) =>
    child.fail(asError(error)),
  );
  return { child, ready: child.ready };
}

export function startOneShotTransport(
  spec: ProviderTransportLaunchSpec & { readonly env: Readonly<Record<string, string>> },
): StartedProviderTransport {
  const child = new ProviderProcess(ONE_SHOT_TRANSPORT);
  void launch(child, ONE_SHOT_TRANSPORT, { ...spec, cwd: spec.cwd ?? process.cwd() }).catch(
    (error: unknown) => child.fail(asError(error)),
  );
  return { child, ready: child.ready };
}

export interface HelperIpcBridge {
  readonly stream: Duplex;
  getOutputError(): Error | undefined;
}

/**
 * Bridge `hostd`'s split stdout/stdin pipes onto a single Duplex for
 * `FramedIpcTransport`. An `ipcOutput` write failure (`EPIPE` when a fast
 * one-shot helper exits right after flushing `exit`) tears down only
 * `ipcOutput` so buffered stdout frames finish decoding.
 */
export function createHelperIpcBridge(ipcInput: Readable, ipcOutput: Writable): HelperIpcBridge {
  let outputError: Error | undefined;
  let activeWriteDone: ((error?: Error | null) => void) | undefined;

  const settleActiveWrite = (error?: Error | null): void => {
    const done = activeWriteDone;
    activeWriteDone = undefined;
    done?.(error);
  };

  const recordOutputError = (error: unknown): void => {
    const normalized = asError(error);
    outputError ??= normalized;
    if (!ipcOutput.destroyed) ipcOutput.destroy();
    settleActiveWrite(normalized);
  };

  const forwardOutput = (
    invoke: (done: (error?: Error | null) => void) => void,
    callback: (error?: Error | null) => void,
  ): void => {
    if (outputError || ipcOutput.destroyed || ipcOutput.writableEnded) {
      callback();
      return;
    }
    let settled = false;
    const done = (error?: Error | null): void => {
      if (settled) return;
      settled = true;
      if (activeWriteDone === done) activeWriteDone = undefined;
      if (error) recordOutputError(error);
      // Never pass an output error to Duplex's write/final callback: that
      // destroys `stream` and tears down `ipcInput` before buffered frames drain.
      callback();
    };
    activeWriteDone = done;
    try {
      invoke(done);
    } catch (error) {
      done(asError(error));
    }
  };

  const stream = new Duplex({
    // EOF from hostd is terminal. Finishing the writable side lets the
    // framing layer emit close once all buffered output has been decoded.
    allowHalfOpen: false,
    read() {
      ipcInput.resume();
    },
    write(chunk, encoding, callback) {
      forwardOutput((done) => {
        ipcOutput.write(chunk, encoding, done);
      }, callback);
    },
    final(callback) {
      forwardOutput((done) => {
        ipcOutput.end(() => done());
      }, callback);
    },
    destroy(error, callback) {
      ipcInput.destroy(error ?? undefined);
      if (!ipcOutput.destroyed) ipcOutput.destroy();
      callback(error);
    },
  });

  ipcInput.on("data", (chunk: Buffer) => {
    if (!stream.push(chunk)) ipcInput.pause();
  });
  ipcInput.once("end", () => stream.push(null));
  ipcInput.once("error", (error) => stream.destroy(error));
  ipcOutput.on("error", recordOutputError);
  ipcOutput.once("close", () => settleActiveWrite());

  return {
    stream,
    getOutputError: () => outputError,
  };
}

async function launch(
  child: ProviderProcess,
  capability: NativeTransportCapability,
  spec: ProviderTransportLaunchSpec,
): Promise<void> {
  const { command, args } = providerTransportCommand(capability);
  const helper = spawn(command, args, {
    stdio: ["pipe", "pipe", "inherit"],
    shell: false,
    windowsHide: true,
    detached: process.platform !== "win32",
  });
  child.attachHelper(helper);
  let ipcStream: Duplex | undefined;
  try {
    if (!helper.stdin || !helper.stdout)
      throw new Error("Native provider transport did not expose its IPC pipes.");
    const { stream: bridged, getOutputError } = createHelperIpcBridge(helper.stdout, helper.stdin);
    ipcStream = bridged;
    const transport = new FramedIpcTransport(ipcStream, {
      role: "host",
      protocolVersion: 1,
      // The provider record plus a small, fixed native envelope.
      maxFrameBytes: capability.largeFrames
        ? MAX_LARGE_MESSAGE_FRAME_BYTES
        : MAX_DEFAULT_MESSAGE_FRAME_BYTES,
    });
    child.attachTransport(ipcStream, transport, getOutputError);
    await transport.ready;
    await new Promise<void>((resolve, reject) => {
      child.send(
        {
          kind: "start",
          provider: resolveTransportMode(capability),
          command: spec.command,
          args: spec.args,
          ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
          ...(spec.env !== undefined ? { env: spec.env } : {}),
          ...(spec.gracefulStdinEof ? { gracefulStdinEof: true } : {}),
        },
        (error) => (error ? reject(error) : resolve()),
      );
    });
  } catch (error) {
    child.fail(asError(error));
    throw asError(error);
  }
}
