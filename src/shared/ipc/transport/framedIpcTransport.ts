import type { ChildProcess } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Duplex } from "node:stream";

/**
 * Versioned, length-prefixed JSON framing for the host <-> supervisor IPC
 * channel. The wire format mirrors the Rust `poracode-framing` crate exactly:
 *
 * `[u32 BE payload_len][u8 frame_kind=0x01][UTF-8 JSON payload]`
 *
 * `payload_len` counts only the JSON payload, not the frame-kind byte, so one
 * frame occupies `5 + payload_len` bytes. The payload ceiling matches the
 * supervisor's 16 MiB bulk queue bound; a larger advertised length fails the
 * channel closed as soon as its header arrives.
 */
export const FRAMED_IPC_PROTOCOL_VERSION = 1;
export const FRAMED_IPC_MAX_FRAME_BYTES = 16 * 1024 * 1024;
export const FRAMED_IPC_FRAME_HEADER_BYTES = 5;
export const FRAMED_IPC_FRAME_KIND_JSON = 0x01;

const MAX_U32 = 0xffff_ffff;

export type FramedIpcRole = "host" | "supervisor";

/** First frame on every framed channel; negotiation completes before messages flow. */
export interface FramedIpcHello {
  readonly kind: "hello";
  readonly protocolVersion: number;
  readonly role: FramedIpcRole;
  /**
   * Shared session token presented by the supervisor. The host listener
   * verifies it against `expectedToken`; host hellos omit it.
   */
  readonly token?: string;
}

export type FramedIpcSendCallback = (error: Error | null) => void;

/**
 * The transport seam consumed by `SupervisorIpcSender`-driven callers. One
 * implementation wraps Node fork IPC; another carries the same frames over a
 * Unix socket / named pipe for the Rust hostd supervisor.
 */
export interface FramedIpcChannel<Outbound = unknown, Inbound = unknown> {
  readonly isConnected: boolean;
  /**
   * Returns `false` when the channel's write buffer is full. The callback then
   * fires once that frame is flushed; a `drain` event also fires at that point.
   */
  send(message: Outbound, callback?: FramedIpcSendCallback): boolean;
  onMessage(listener: (message: Inbound) => void): () => void;
  onClose(listener: (error?: Error) => void): () => void;
  close(): void;
}

export interface FramedIpcTransportOptions {
  /** Local side of the channel; the peer must declare the opposite role. */
  readonly role: FramedIpcRole;
  /** Protocol version this side speaks. Defaults to `FRAMED_IPC_PROTOCOL_VERSION`. */
  readonly protocolVersion?: number;
  /** Maximum JSON payload bytes accepted or produced. Defaults to 16 MiB. */
  readonly maxFrameBytes?: number;
  /** Session token presented in this side's hello frame. */
  readonly token?: string;
  /**
   * Session token the peer must present in its hello frame. When set, a
   * missing or mismatched peer token fails the channel closed before any
   * message is accepted.
   */
  readonly expectedToken?: string;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function isFramedIpcHello(value: unknown): value is FramedIpcHello {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record.kind === "hello" &&
    typeof record.protocolVersion === "number" &&
    Number.isInteger(record.protocolVersion) &&
    (record.role === "host" || record.role === "supervisor") &&
    (record.token === undefined || typeof record.token === "string")
  );
}

/**
 * Constant-time session-token comparison. Both sides are hashed to a fixed
 * length first so `timingSafeEqual` never sees mismatched buffer lengths and
 * the digest comparison cannot be short-circuited by an early exit.
 */
function sessionTokensMatch(expected: string, presented: string): boolean {
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  const presentedDigest = createHash("sha256").update(presented, "utf8").digest();
  return timingSafeEqual(expectedDigest, presentedDigest);
}

function peerRoleOf(role: FramedIpcRole): FramedIpcRole {
  return role === "host" ? "supervisor" : "host";
}

function encodeJsonFrame(message: unknown, maxFrameBytes: number): Buffer {
  const json = JSON.stringify(message);
  if (json === undefined) throw new Error("Framed IPC message is not JSON-serializable.");
  const payload = Buffer.from(json, "utf8");
  if (payload.byteLength > maxFrameBytes)
    throw new Error(
      `Framed IPC frame payload of ${payload.byteLength} bytes exceeds the ${maxFrameBytes}-byte limit.`,
    );
  const frame = Buffer.allocUnsafe(FRAMED_IPC_FRAME_HEADER_BYTES + payload.byteLength);
  frame.writeUInt32BE(payload.byteLength, 0);
  frame[FRAMED_IPC_FRAME_HEADER_BYTES - 1] = FRAMED_IPC_FRAME_KIND_JSON;
  payload.copy(frame, FRAMED_IPC_FRAME_HEADER_BYTES);
  return frame;
}

/**
 * Bidirectional framed JSON transport over any Node byte stream. Construction
 * sends this side's hello immediately; inbound frames are rejected until the
 * peer's matching hello arrives. Malformed, oversized, version-mismatched, or
 * token-refused frames fail the channel closed: the socket is destroyed and
 * every close listener observes the error.
 */
export class FramedIpcTransport extends EventEmitter implements FramedIpcChannel<unknown, unknown> {
  readonly role: FramedIpcRole;
  readonly protocolVersion: number;
  readonly maxFrameBytes: number;
  readonly token: string | undefined;
  /** Resolves after the peer's hello is accepted; rejects when the channel fails. */
  readonly ready: Promise<FramedIpcHello>;

  private readonly socket: Duplex;
  private readonly expectedPeerRole: FramedIpcRole;
  private readonly expectedToken: string | undefined;
  private readonly readyDeferred = Promise.withResolvers<FramedIpcHello>();
  private readonly messageListeners = new Set<(message: unknown) => void>();
  private readonly closeListeners = new Set<(error?: Error) => void>();
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private handshakeComplete = false;
  private closed = false;
  private closeEmitted = false;
  private closeError: Error | undefined;

  constructor(socket: Duplex, options: FramedIpcTransportOptions) {
    super();
    const protocolVersion = options.protocolVersion ?? FRAMED_IPC_PROTOCOL_VERSION;
    const maxFrameBytes = options.maxFrameBytes ?? FRAMED_IPC_MAX_FRAME_BYTES;
    if (!Number.isInteger(protocolVersion) || protocolVersion < 1)
      throw new Error(`Invalid framed IPC protocol version: ${protocolVersion}`);
    if (!Number.isInteger(maxFrameBytes) || maxFrameBytes < 1 || maxFrameBytes > MAX_U32)
      throw new Error(`Invalid framed IPC frame limit: ${maxFrameBytes}`);
    if (options.token !== undefined && options.token.length === 0)
      throw new Error("Framed IPC session token must not be empty.");
    if (options.expectedToken !== undefined && options.expectedToken.length === 0)
      throw new Error("Framed IPC expected session token must not be empty.");

    this.role = options.role;
    this.protocolVersion = protocolVersion;
    this.maxFrameBytes = maxFrameBytes;
    this.token = options.token;
    this.expectedToken = options.expectedToken;
    this.expectedPeerRole = peerRoleOf(options.role);
    this.socket = socket;
    this.ready = this.readyDeferred.promise;
    // Consumers that only observe `close` must not trigger an unhandled rejection.
    void this.ready.catch(() => undefined);

    socket.on("data", this.handleData);
    socket.on("drain", this.handleDrain);
    socket.on("error", this.handleSocketError);
    socket.on("close", this.handleSocketClose);

    const hello: FramedIpcHello = {
      kind: "hello",
      protocolVersion: this.protocolVersion,
      role: this.role,
      ...(this.token !== undefined ? { token: this.token } : {}),
    };
    try {
      socket.write(encodeJsonFrame(hello, this.maxFrameBytes), (error?: Error | null) => {
        if (error) this.fail(error);
      });
    } catch (error) {
      this.fail(asError(error));
    }
  }

  get isConnected(): boolean {
    return !this.closed && !this.socket.destroyed && this.socket.writable !== false;
  }

  send(message: unknown, callback?: FramedIpcSendCallback): boolean {
    if (this.closed || !this.isConnected) {
      const error = this.closeError ?? new Error("Framed IPC transport is closed.");
      if (callback) queueMicrotask(() => callback(error));
      return false;
    }

    let frame: Buffer;
    try {
      frame = encodeJsonFrame(message, this.maxFrameBytes);
    } catch (error) {
      const failure = asError(error);
      if (callback) queueMicrotask(() => callback(failure));
      return false;
    }

    try {
      return this.socket.write(frame, (error?: Error | null) => {
        callback?.(error ?? null);
      });
    } catch (error) {
      const failure = asError(error);
      if (callback) queueMicrotask(() => callback(failure));
      return false;
    }
  }

  onMessage(listener: (message: unknown) => void): () => void {
    if (this.closed) return () => undefined;
    this.messageListeners.add(listener);
    return () => {
      this.messageListeners.delete(listener);
    };
  }

  onClose(listener: (error?: Error) => void): () => void {
    if (this.closed) {
      queueMicrotask(() => listener(this.closeError));
      return () => undefined;
    }
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  /** Detach and destroy the underlying stream. A clean close reports no error. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.detachSocket();
    this.buffer = Buffer.alloc(0);
    this.socket.destroy();
    this.readyDeferred.reject(new Error("Framed IPC transport closed before its handshake."));
    this.emitClose(undefined);
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = error;
    this.detachSocket();
    this.buffer = Buffer.alloc(0);
    this.socket.destroy();
    this.readyDeferred.reject(error);
    this.emitClose(error);
  }

  private emitClose(error: Error | undefined): void {
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    this.emit("close", error);
    for (const listener of this.closeListeners) listener(error);
    this.closeListeners.clear();
  }

  private detachSocket(): void {
    this.socket.off("data", this.handleData);
    this.socket.off("drain", this.handleDrain);
    this.socket.off("error", this.handleSocketError);
    this.socket.off("close", this.handleSocketClose);
  }

  private readonly handleData = (chunk: Buffer | string): void => {
    if (this.closed) return;
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    this.buffer = this.buffer.length === 0 ? bytes : Buffer.concat([this.buffer, bytes]);
    this.decodeFrames();
  };

  private readonly handleDrain = (): void => {
    if (this.closed) return;
    this.emit("drain");
  };

  private readonly handleSocketError = (error: Error): void => {
    this.fail(error);
  };

  private readonly handleSocketClose = (): void => {
    if (this.closed) return;
    this.closed = true;
    this.detachSocket();
    this.buffer = Buffer.alloc(0);
    this.readyDeferred.reject(new Error("Framed IPC transport closed before its handshake."));
    this.emitClose(undefined);
  };

  private decodeFrames(): void {
    while (!this.closed && this.buffer.length >= FRAMED_IPC_FRAME_HEADER_BYTES) {
      const payloadLength = this.buffer.readUInt32BE(0);
      if (payloadLength > this.maxFrameBytes) {
        this.fail(
          new Error(
            `Framed IPC frame payload of ${payloadLength} bytes exceeds the ${this.maxFrameBytes}-byte limit.`,
          ),
        );
        return;
      }
      const frameLength = FRAMED_IPC_FRAME_HEADER_BYTES + payloadLength;
      if (this.buffer.length < frameLength) return;

      const frameKind = this.buffer[FRAMED_IPC_FRAME_HEADER_BYTES - 1];
      const payload = this.buffer.subarray(
        FRAMED_IPC_FRAME_HEADER_BYTES,
        FRAMED_IPC_FRAME_HEADER_BYTES + payloadLength,
      );
      this.buffer = this.buffer.subarray(frameLength);

      if (frameKind !== FRAMED_IPC_FRAME_KIND_JSON) {
        this.fail(new Error(`Framed IPC frame kind ${frameKind} is not supported.`));
        return;
      }

      let message: unknown;
      try {
        message = JSON.parse(payload.toString("utf8"));
      } catch {
        this.fail(new Error("Framed IPC message is not valid UTF-8 JSON."));
        return;
      }
      this.acceptMessage(message);
    }
  }

  private acceptMessage(message: unknown): void {
    if (!this.handshakeComplete) {
      if (!isFramedIpcHello(message)) {
        this.fail(new Error("Framed IPC handshake is malformed."));
        return;
      }
      if (message.protocolVersion !== this.protocolVersion) {
        this.fail(
          new Error(
            `Framed IPC protocol version mismatch: peer ${message.protocolVersion}, local ${this.protocolVersion}.`,
          ),
        );
        return;
      }
      if (message.role !== this.expectedPeerRole) {
        this.fail(
          new Error(
            `Framed IPC role mismatch: peer ${message.role}, expected ${this.expectedPeerRole}.`,
          ),
        );
        return;
      }
      if (this.expectedToken !== undefined) {
        if (message.token === undefined) {
          this.fail(new Error("Framed IPC handshake is missing the session token."));
          return;
        }
        if (!sessionTokensMatch(this.expectedToken, message.token)) {
          this.fail(new Error("Framed IPC handshake session token mismatch."));
          return;
        }
      }
      this.handshakeComplete = true;
      this.readyDeferred.resolve(message);
      this.emit("ready", message);
      return;
    }

    if (isFramedIpcHello(message)) {
      this.fail(new Error("Framed IPC peer repeated its handshake."));
      return;
    }
    for (const listener of this.messageListeners) listener(message);
  }
}

type NodeIpcSerializable = string | object | number | boolean | bigint;

/**
 * Adapter over Node's fork IPC (`ChildProcess.send` / `"message"` events) so
 * the supervisor client can switch between fork IPC and a framed socket
 * without changing its call sites. `close()` only detaches this adapter; the
 * supervisor process lifecycle stays with the caller.
 */
export class NodeIpcTransport extends EventEmitter implements FramedIpcChannel<unknown, unknown> {
  private readonly child: ChildProcess;
  private readonly messageListeners = new Set<(message: unknown) => void>();
  private readonly closeListeners = new Set<(error?: Error) => void>();
  private closed = false;
  private watching = false;

  constructor(child: ChildProcess) {
    super();
    this.child = child;
  }

  get isConnected(): boolean {
    return !this.closed && this.child.connected;
  }

  send(message: unknown, callback?: FramedIpcSendCallback): boolean {
    if (this.closed || !this.child.connected) {
      const error = new Error("Node IPC transport is not connected.");
      if (callback) queueMicrotask(() => callback(error));
      return false;
    }

    let accepted = false;
    let completed = false;
    const finish = (error: Error | null): void => {
      if (completed) return;
      completed = true;
      queueMicrotask(() => {
        callback?.(error);
        if (!accepted && error === null) this.emit("drain");
      });
    };

    try {
      accepted = this.child.send(message as NodeIpcSerializable, (error) => {
        finish(error ?? null);
      });
    } catch (error) {
      finish(asError(error));
      return false;
    }
    return accepted;
  }

  onMessage(listener: (message: unknown) => void): () => void {
    if (this.closed) return () => undefined;
    this.messageListeners.add(listener);
    this.watch();
    return () => {
      this.messageListeners.delete(listener);
    };
  }

  onClose(listener: (error?: Error) => void): () => void {
    if (this.closed) {
      queueMicrotask(() => listener());
      return () => undefined;
    }
    this.closeListeners.add(listener);
    this.watch();
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.detach();
  }

  private watch(): void {
    if (this.watching) return;
    this.watching = true;
    this.child.on("message", this.handleChildMessage);
    this.child.on("disconnect", this.handleChildClose);
    this.child.on("close", this.handleChildClose);
  }

  private detach(): void {
    if (!this.watching) return;
    this.watching = false;
    this.child.off("message", this.handleChildMessage);
    this.child.off("disconnect", this.handleChildClose);
    this.child.off("close", this.handleChildClose);
  }

  private readonly handleChildMessage = (message: unknown): void => {
    if (this.closed) return;
    for (const listener of this.messageListeners) listener(message);
  };

  private readonly handleChildClose = (): void => {
    if (this.closed) return;
    this.closed = true;
    this.detach();
    for (const listener of this.closeListeners) listener();
    this.closeListeners.clear();
  };
}

/** Wrap a forked supervisor child's Node IPC channel in the transport interface. */
export function createNodeIpcTransport(child: ChildProcess): FramedIpcChannel<unknown, unknown> {
  return new NodeIpcTransport(child);
}

/**
 * The subset of the global `process` used by the fork-IPC adapter. Injectable
 * so tests can drive the adapter without a real parent channel.
 */
export interface ProcessIpcSource {
  readonly connected: boolean;
  send?(message: NodeIpcSerializable, callback?: FramedIpcSendCallback): boolean;
  on(event: string, listener: (...args: never[]) => void): unknown;
  off(event: string, listener: (...args: never[]) => void): unknown;
}

/**
 * Adapter over the child side of Node's fork IPC (`process.send` /
 * `"message"` / `"disconnect"`). It lets the backend host use the same
 * `FramedIpcChannel` contract whether it was forked by Node or attached to a
 * framed socket. `close()` only detaches this adapter; the process lifecycle
 * stays with the caller.
 */
export class ProcessIpcTransport
  extends EventEmitter
  implements FramedIpcChannel<unknown, unknown>
{
  private readonly source: ProcessIpcSource;
  private readonly messageListeners = new Set<(message: unknown) => void>();
  private readonly closeListeners = new Set<(error?: Error) => void>();
  private closed = false;
  private watching = false;

  constructor(source: ProcessIpcSource) {
    super();
    this.source = source;
  }

  get isConnected(): boolean {
    return !this.closed && this.source.connected;
  }

  send(message: unknown, callback?: FramedIpcSendCallback): boolean {
    if (this.closed || !this.source.connected || !this.source.send) {
      const error = new Error("Process IPC transport is not connected.");
      if (callback) queueMicrotask(() => callback(error));
      return false;
    }

    let accepted = false;
    let completed = false;
    const finish = (error: Error | null): void => {
      if (completed) return;
      completed = true;
      queueMicrotask(() => {
        callback?.(error);
        if (!accepted && error === null) this.emit("drain");
      });
    };

    try {
      accepted = this.source.send(message as NodeIpcSerializable, (error) => {
        finish(error ?? null);
      });
    } catch (error) {
      finish(asError(error));
      return false;
    }
    return accepted;
  }

  onMessage(listener: (message: unknown) => void): () => void {
    if (this.closed) return () => undefined;
    this.messageListeners.add(listener);
    this.watch();
    return () => {
      this.messageListeners.delete(listener);
    };
  }

  onClose(listener: (error?: Error) => void): () => void {
    if (this.closed) {
      queueMicrotask(() => listener());
      return () => undefined;
    }
    this.closeListeners.add(listener);
    this.watch();
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.detach();
  }

  private watch(): void {
    if (this.watching) return;
    this.watching = true;
    this.source.on("message", this.handleSourceMessage);
    this.source.on("disconnect", this.handleSourceClose);
  }

  private detach(): void {
    if (!this.watching) return;
    this.watching = false;
    this.source.off("message", this.handleSourceMessage);
    this.source.off("disconnect", this.handleSourceClose);
  }

  private readonly handleSourceMessage = (message: unknown): void => {
    if (this.closed) return;
    for (const listener of this.messageListeners) listener(message);
  };

  private readonly handleSourceClose = (): void => {
    if (this.closed) return;
    this.closed = true;
    this.detach();
    for (const listener of this.closeListeners) listener();
    this.closeListeners.clear();
  };
}

/**
 * Wrap this process's parent IPC channel (`process.send` / `"message"` /
 * `"disconnect"`) in the transport interface. Child processes such as the
 * backend host share the exact same channel contract as a framed socket.
 */
export function createProcessIpcTransport(
  source: ProcessIpcSource = process,
): FramedIpcChannel<unknown, unknown> {
  return new ProcessIpcTransport(source);
}
