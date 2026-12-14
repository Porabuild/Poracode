import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import type { WebSocket } from "ws";

const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;
const OP_WRITE_RECEIPT = 0x10;
const DEFAULT_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_PAUSED_EVENT_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_PAUSED_EVENT_COUNT = 1024;
const CLOSE_NO_STATUS = 1005;
const CLOSE_ABNORMAL = 1006;

export interface NativeWebSocketOptions {
  /** Maximum complete message payload, matching the native listener bound. */
  readonly maxPayload?: number;
  /** Bound complete messages retained while the consumer has paused events. */
  readonly maxPausedEventBytes?: number;
  /** Bound zero-length messages retained while the consumer has paused events. */
  readonly maxPausedEventCount?: number;
  /** Maximum time to wait for the peer close response. */
  readonly closeTimeoutMs?: number;
}

type QueuedEvent =
  | { readonly type: "message"; readonly data: Buffer; readonly binary: boolean }
  | { readonly type: "ping" | "pong"; readonly data: Buffer }
  | { readonly type: "close"; readonly code: number; readonly reason: Buffer };

interface PendingWrite {
  readonly retainedBytes: number;
  readonly callback: ((error?: Error) => void) | undefined;
  settled: boolean;
}

/**
 * ws-compatible event surface over the authenticated private listener pipe.
 * The native listener owns RFC 6455 parsing, masking, fragmentation, control
 * replies and the public close handshake. The pipe carries complete records:
 * u32be(length including opcode), opcode byte, payload.
 */
class NativeWebSocketAdapter extends EventEmitter {
  static readonly CONNECTING = 0 as const;
  static readonly OPEN = 1 as const;
  static readonly CLOSING = 2 as const;
  static readonly CLOSED = 3 as const;

  readonly CONNECTING = 0 as const;
  readonly OPEN = 1 as const;
  readonly CLOSING = 2 as const;
  readonly CLOSED = 3 as const;
  readonly extensions = "";
  readonly protocol = "";
  readonly url = "";
  binaryType: "nodebuffer" | "arraybuffer" | "fragments" = "nodebuffer";

  private state: 0 | 1 | 2 | 3 = NativeWebSocketAdapter.OPEN;
  private readonly inputChunks: Buffer[] = [];
  private inputBytes = 0;
  private inputHeadOffset = 0;
  private pendingRecordLength: number | undefined;
  private paused = false;
  private receivedClose: Buffer | undefined;
  private sentClose = false;
  private closeEmitted = false;
  private readonly pendingEvents: QueuedEvent[] = [];
  private readonly pendingWrites: PendingWrite[] = [];
  private readonly maxPayload: number;
  private readonly maxPausedEventBytes: number;
  private readonly maxPausedEventCount: number;
  private pausedEventBytes = 0;
  private readonly closeTimeoutMs: number;
  private closeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly socket: Socket,
    options: NativeWebSocketOptions = {},
  ) {
    super();
    this.maxPayload = options.maxPayload ?? DEFAULT_MAX_PAYLOAD_BYTES;
    this.maxPausedEventBytes = options.maxPausedEventBytes ?? DEFAULT_MAX_PAUSED_EVENT_BYTES;
    this.maxPausedEventCount = options.maxPausedEventCount ?? DEFAULT_MAX_PAUSED_EVENT_COUNT;
    this.closeTimeoutMs = options.closeTimeoutMs ?? 30_000;
    socket.on("data", this.onData);
    socket.once("end", this.onEnd);
    socket.once("close", this.onClose);
    socket.once("error", this.onError);
  }

  get readyState(): 0 | 1 | 2 | 3 {
    return this.state;
  }

  /** Queued RFC6455 bytes, not the private 4-byte envelope overhead. */
  get bufferedAmount(): number {
    return this.pendingAmount;
  }

  private pendingAmount = 0;

  get isPaused(): boolean {
    return this.paused;
  }

  private onData = (chunk: Buffer): void => {
    if (this.state === NativeWebSocketAdapter.CLOSED) return;
    if (chunk.length === 0) return;
    this.inputChunks.push(chunk);
    this.inputBytes += chunk.length;
    this.parseInput();
  };

  private parseInput(): void {
    for (;;) {
      if (this.pendingRecordLength === undefined) {
        if (this.inputBytes < 4) return;
        const header = this.takeInput(4);
        const length = header.readUInt32BE(0);
        if (length < 1 || length > Math.max(this.maxPayload, 125) + 1) {
          this.fail(new Error("Invalid native WebSocket message length."));
          return;
        }
        this.pendingRecordLength = length;
      }
      const length = this.pendingRecordLength;
      if (this.inputBytes < length) return;
      const record = this.takeInput(length);
      this.pendingRecordLength = undefined;
      const opcode = record[0]!;
      const payload = record.subarray(1);
      if (opcode === OP_TEXT || opcode === OP_BINARY) {
        if (payload.length > this.maxPayload) {
          this.fail(new Error("Native WebSocket message exceeds the payload limit."));
          return;
        }
        this.queueEvent({ type: "message", data: payload, binary: opcode === OP_BINARY });
      } else if (opcode === OP_PING || opcode === OP_PONG) {
        if (payload.length > 125) {
          this.fail(new Error("Invalid native WebSocket control frame."));
          return;
        }
        // Deliberately do not auto-pong. The application sends a budgeted pong
        // through this adapter so control traffic follows outbound admission.
        this.queueEvent({ type: opcode === OP_PING ? "ping" : "pong", data: payload });
      } else if (opcode === OP_WRITE_RECEIPT) {
        if (payload.length !== 0) {
          this.fail(new Error("Invalid native WebSocket write receipt."));
          return;
        }
        this.acknowledgeWrite();
      } else if (opcode === OP_CLOSE) {
        if (payload.length === 1) {
          this.fail(new Error("Invalid native WebSocket close frame."));
          return;
        }
        this.receivedClose = Buffer.from(payload);
        this.state = NativeWebSocketAdapter.CLOSING;
        if (!this.sentClose) {
          this.sentClose = true;
          this.writeRecord(OP_CLOSE, this.receivedClose, () => undefined, false);
          this.startCloseTimeout();
        }
      } else {
        this.fail(new Error(`Invalid native WebSocket opcode ${opcode}.`));
        return;
      }
    }
  }

  private takeInput(size: number): Buffer {
    if (size === 0) return Buffer.alloc(0);
    const first = this.inputChunks[0]!;
    const available = first.length - this.inputHeadOffset;
    if (available >= size) {
      const value = first.subarray(this.inputHeadOffset, this.inputHeadOffset + size);
      this.inputHeadOffset += size;
      this.inputBytes -= size;
      if (this.inputHeadOffset === first.length) {
        this.inputChunks.shift();
        this.inputHeadOffset = 0;
      }
      return value;
    }
    const output = Buffer.allocUnsafe(size);
    let written = 0;
    while (written < size) {
      const chunk = this.inputChunks[0]!;
      const remaining = chunk.length - this.inputHeadOffset;
      const take = Math.min(remaining, size - written);
      chunk.copy(output, written, this.inputHeadOffset, this.inputHeadOffset + take);
      written += take;
      this.inputHeadOffset += take;
      this.inputBytes -= take;
      if (this.inputHeadOffset === chunk.length) {
        this.inputChunks.shift();
        this.inputHeadOffset = 0;
      }
    }
    return output;
  }

  private queueEvent(event: QueuedEvent): void {
    if (this.paused) {
      const retainedBytes = event.type === "close" ? event.reason.length : event.data.length;
      if (
        event.type !== "close" &&
        (this.pausedEventBytes + retainedBytes > this.maxPausedEventBytes ||
          this.pendingEvents.length >= this.maxPausedEventCount)
      ) {
        this.pendingEvents.length = 0;
        this.pausedEventBytes = 0;
        this.fail(new Error("Paused native WebSocket event queue exceeds its limit."));
        return;
      }
      this.pausedEventBytes += retainedBytes;
      this.pendingEvents.push(event);
      return;
    }
    this.emitQueuedEvent(event);
  }

  private emitQueuedEvent(event: QueuedEvent): void {
    switch (event.type) {
      case "message": {
        const data = this.toWebSocketData(event.data);
        this.emit("message", data, event.binary);
        return;
      }
      case "ping":
      case "pong":
        this.emit(event.type, event.data);
        return;
      case "close":
        this.emitClose(event.code, event.reason);
    }
  }

  private toWebSocketData(data: Buffer): Buffer | ArrayBuffer | Buffer[] {
    if (this.binaryType === "arraybuffer") {
      return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    }
    if (this.binaryType === "fragments") return data.length ? [data] : [];
    return data;
  }

  private onEnd = (): void => {
    this.finishClose();
  };

  private onClose = (): void => {
    this.finishClose();
  };

  private onError = (error: Error): void => {
    this.fail(error);
  };

  private finishClose(): void {
    if (this.closeEmitted) return;
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.closeTimer = undefined;
    this.state = NativeWebSocketAdapter.CLOSED;
    this.failOutstanding(new Error("WebSocket closed before native write acknowledgement."));
    // Teardown must reach the owner's close listener even when a consumer had
    // paused delivery while an upgrade was being attached.
    if (this.paused) {
      this.pendingEvents.length = 0;
      this.pausedEventBytes = 0;
      this.paused = false;
    }
    const payload = this.receivedClose;
    const code =
      payload === undefined
        ? CLOSE_ABNORMAL
        : payload.length >= 2
          ? payload.readUInt16BE(0)
          : CLOSE_NO_STATUS;
    const reason = payload && payload.length > 2 ? payload.subarray(2) : Buffer.alloc(0);
    this.queueEvent({ type: "close", code, reason });
  }

  private emitClose(code: number, reason: Buffer): void {
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    this.emit("close", code, reason);
  }

  private emitError(error: Error): void {
    if (this.listenerCount("error") > 0) this.emit("error", error);
  }

  private fail(error: Error): void {
    this.emitError(error);
    this.state = NativeWebSocketAdapter.CLOSING;
    this.failOutstanding(error);
    this.pendingEvents.length = 0;
    this.pausedEventBytes = 0;
    this.paused = false;
    this.socket.destroy();
  }

  private acknowledgeWrite(): void {
    const pending = this.pendingWrites.shift();
    if (!pending) {
      this.fail(new Error("Unexpected native WebSocket write receipt."));
      return;
    }
    this.settleWrite(pending);
  }

  private settleWrite(pending: PendingWrite, error?: Error): void {
    if (pending.settled) return;
    pending.settled = true;
    this.pendingAmount = Math.max(0, this.pendingAmount - pending.retainedBytes);
    try {
      pending.callback?.(error);
    } catch (callbackError) {
      process.nextTick(() => {
        throw callbackError;
      });
    }
  }

  private failOutstanding(error: Error): void {
    for (const pending of this.pendingWrites.splice(0)) this.settleWrite(pending, error);
  }

  private startCloseTimeout(): void {
    if (this.closeTimer || this.closeTimeoutMs <= 0) return;
    this.closeTimer = setTimeout(() => this.terminate(), this.closeTimeoutMs);
    this.closeTimer.unref?.();
  }

  send(
    data: string | Buffer | ArrayBuffer | ArrayBufferView | readonly Buffer[],
    options?:
      | { readonly binary?: boolean; readonly compress?: boolean; readonly fin?: boolean }
      | ((error?: Error) => void),
    callback?: (error?: Error) => void,
  ): void {
    if (typeof options === "function") {
      callback = options;
      options = undefined;
    }
    const binary = options?.binary ?? typeof data !== "string";
    this.writeRecord(binary ? OP_BINARY : OP_TEXT, toBuffer(data), callback);
  }

  ping(
    data?: string | Buffer | ArrayBuffer | ArrayBufferView,
    maskOrCallback?: boolean | ((error?: Error) => void),
    callback?: (error?: Error) => void,
  ): void {
    const completion = typeof maskOrCallback === "function" ? maskOrCallback : callback;
    this.writeControl(OP_PING, toBuffer(data), completion);
  }

  pong(
    data?: string | Buffer | ArrayBuffer | ArrayBufferView,
    maskOrCallback?: boolean | ((error?: Error) => void),
    callback?: (error?: Error) => void,
  ): void {
    const completion = typeof maskOrCallback === "function" ? maskOrCallback : callback;
    this.writeControl(OP_PONG, toBuffer(data), completion);
  }

  close(code?: number, reason: string | Buffer = ""): void {
    if (this.state >= NativeWebSocketAdapter.CLOSING) return;
    let payload = Buffer.alloc(0);
    if (code !== undefined) {
      const reasonBytes = Buffer.isBuffer(reason) ? reason : Buffer.from(reason, "utf8");
      if (!validCloseCode(code) || reasonBytes.length > 123) {
        throw new TypeError("Invalid WebSocket close code or reason.");
      }
      payload = Buffer.allocUnsafe(2 + reasonBytes.length);
      payload.writeUInt16BE(code, 0);
      reasonBytes.copy(payload, 2);
    }
    this.sentClose = true;
    this.state = NativeWebSocketAdapter.CLOSING;
    this.writeRecord(OP_CLOSE, payload, () => undefined, false);
    this.startCloseTimeout();
  }

  terminate(): void {
    if (this.state === NativeWebSocketAdapter.CLOSED) return;
    this.state = NativeWebSocketAdapter.CLOSING;
    this.socket.destroy();
  }

  pause(): void {
    if (this.state >= NativeWebSocketAdapter.CLOSED || this.paused) return;
    this.paused = true;
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    for (const event of this.pendingEvents.splice(0)) {
      this.pausedEventBytes -= event.type === "close" ? event.reason.length : event.data.length;
      this.emitQueuedEvent(event);
    }
  }

  private writeControl(
    opcode: number,
    payload: Buffer,
    callback?: (error?: Error) => void,
  ): void {
    if (payload.length > 125) throw new RangeError("WebSocket control payload exceeds 125 bytes.");
    this.writeRecord(opcode, payload, callback);
  }

  private writeRecord(
    opcode: number,
    payload: Buffer,
    callback?: (error?: Error) => void,
    requireOpen = true,
  ): void {
    if (requireOpen && this.state !== NativeWebSocketAdapter.OPEN) {
      const error = new Error("WebSocket is not open.");
      if (callback) {
        process.nextTick(callback, error);
        return;
      }
      throw error;
    }
    const recordLength = payload.length + 1;
    const frame = Buffer.allocUnsafe(recordLength + 4);
    frame.writeUInt32BE(recordLength, 0);
    frame[4] = opcode;
    payload.copy(frame, 5);
    const expectsReceipt = opcode !== OP_CLOSE;
    const pending = expectsReceipt
      ? {
          retainedBytes: websocketFrameBytes(payload.length, opcode >= OP_CLOSE),
          callback,
          settled: false,
        }
      : undefined;
    if (pending) {
      this.pendingWrites.push(pending);
      this.pendingAmount += pending.retainedBytes;
    }
    try {
      this.socket.write(frame, (error?: Error | null) => {
        if (error) {
          if (pending) this.fail(error);
          else callback?.(error);
        } else if (!pending) {
          callback?.();
        }
      });
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      if (pending) this.fail(failure);
      else callback?.(failure);
    }
  }
}

function toBuffer(
  data?: string | Buffer | ArrayBuffer | ArrayBufferView | readonly Buffer[],
): Buffer {
  if (data === undefined) return Buffer.alloc(0);
  if (typeof data === "string") return Buffer.from(data, "utf8");
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (Array.isArray(data)) return Buffer.concat([...data]);
  throw new TypeError("Unsupported WebSocket payload type.");
}

function websocketFrameBytes(payloadBytes: number, control: boolean): number {
  return payloadBytes +
    (control || payloadBytes <= 125 ? 2 : payloadBytes <= 0xffff ? 4 : 10);
}

function validCloseCode(code: number): boolean {
  return (
    Number.isInteger(code) &&
    code >= 1000 &&
    code <= 4999 &&
    ![1004, 1005, 1006, 1015].includes(code)
  );
}

/** Wrap a private socket after the native listener has accepted HTTP 101. */
export function createNativeWebSocket(socket: Socket, options?: NativeWebSocketOptions): WebSocket {
  return new NativeWebSocketAdapter(socket, options) as unknown as WebSocket;
}
