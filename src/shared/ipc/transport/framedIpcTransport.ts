import { createHash, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Duplex } from "node:stream";

/**
 * Versioned, length-prefixed JSON framing for the host <-> supervisor IPC
 * channel. The wire format mirrors the Rust `poracode-framing` crate exactly:
 *
 * Ordinary frames use
 * `[u32 BE payload_len][u8 frame_kind=0x01][UTF-8 JSON payload]`. The one-way
 * native request exception uses kind `0x53` only for authenticated supervisor
 * sends; Node inbound decoding continues to reject every non-JSON kind.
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
export const FRAMED_IPC_FRAME_KIND_NATIVE_REQUEST = 0x53;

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
 * Versioned channel shared by backend and supervisor processes.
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
  /**
   * Largest inbound payload accepted before the peer's hello. A listener that
   * checks a token sets it so an unauthenticated peer cannot make it allocate a
   * full frame. Defaults to `maxFrameBytes`.
   */
  readonly maxHandshakeFrameBytes?: number;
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

function encodeJsonFrame(
  message: unknown,
  maxFrameBytes: number,
  kind = FRAMED_IPC_FRAME_KIND_JSON,
): Buffer {
  const json = JSON.stringify(message);
  if (json === undefined) throw new Error("Framed IPC message is not JSON-serializable.");
  const size = Buffer.byteLength(json, "utf8");
  if (size > maxFrameBytes)
    throw new Error(
      `Framed IPC frame payload of ${size} bytes exceeds the ${maxFrameBytes}-byte limit.`,
    );
  const frame = Buffer.allocUnsafe(FRAMED_IPC_FRAME_HEADER_BYTES + size);
  frame.writeUInt32BE(size, 0);
  frame[FRAMED_IPC_FRAME_HEADER_BYTES - 1] = kind;
  frame.write(json, FRAMED_IPC_FRAME_HEADER_BYTES, size, "utf8");
  return frame;
}

/** Opaque, pre-encoded ordinary JSON frame ready for `FramedIpcTransport.send`. */
export interface PreparedJsonFrame {
  /** Total wire bytes, including the framed IPC header. */
  readonly byteLength: number;
}

const preparedJsonFrames = new WeakMap<
  object,
  { readonly frame: Buffer; readonly payloadBytes: number }
>();

/** Encode an ordinary JSON frame once while allowing callers to reserve its exact IPC bytes. */
export function prepareJsonFrame(
  message: unknown,
  maxFrameBytes = FRAMED_IPC_MAX_FRAME_BYTES,
): PreparedJsonFrame {
  if (!Number.isInteger(maxFrameBytes) || maxFrameBytes < 1 || maxFrameBytes > MAX_U32) {
    throw new Error(`Invalid framed IPC frame limit: ${maxFrameBytes}`);
  }
  const frame = encodeJsonFrame(message, maxFrameBytes);
  const prepared = Object.freeze({ byteLength: frame.byteLength });
  preparedJsonFrames.set(prepared, {
    frame,
    payloadBytes: frame.readUInt32BE(0),
  });
  return prepared;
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
  private readonly maxHandshakeFrameBytes: number;
  private readonly expectedPeerRole: FramedIpcRole;
  private readonly expectedToken: string | undefined;
  private readonly readyDeferred = Promise.withResolvers<FramedIpcHello>();
  private readonly messageListeners = new Set<(message: unknown) => void>();
  private readonly closeListeners = new Set<(error?: Error) => void>();
  private readonly header = Buffer.allocUnsafe(FRAMED_IPC_FRAME_HEADER_BYTES);
  private headerBytes = 0;
  private body: Buffer | undefined;
  private bodyBytes = 0;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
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
    const maxHandshakeFrameBytes = options.maxHandshakeFrameBytes ?? maxFrameBytes;
    if (
      !Number.isInteger(maxHandshakeFrameBytes) ||
      maxHandshakeFrameBytes < 1 ||
      maxHandshakeFrameBytes > MAX_U32
    )
      throw new Error(`Invalid framed IPC handshake frame limit: ${maxHandshakeFrameBytes}`);
    if (options.token !== undefined && options.token.length === 0)
      throw new Error("Framed IPC session token must not be empty.");
    if (options.expectedToken !== undefined && options.expectedToken.length === 0)
      throw new Error("Framed IPC expected session token must not be empty.");

    this.role = options.role;
    this.protocolVersion = protocolVersion;
    this.maxFrameBytes = maxFrameBytes;
    this.maxHandshakeFrameBytes = Math.min(maxHandshakeFrameBytes, maxFrameBytes);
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
    return this.sendFrame(message, FRAMED_IPC_FRAME_KIND_JSON, callback);
  }

  /**
   * Send a JSON request to the authenticated native relay. This frame kind is
   * deliberately unavailable to host-role channels and unauthenticated
   * supervisor channels; Node-side inbound decoders continue to accept only
   * ordinary JSON frames.
   */
  sendNativeRequest(message: unknown, callback?: FramedIpcSendCallback): boolean {
    if (this.role !== "supervisor" || this.token === undefined || !this.handshakeComplete) {
      if (callback) {
        queueMicrotask(() =>
          callback(new Error("Native IPC requests require an authenticated supervisor channel.")),
        );
      }
      return false;
    }
    return this.sendFrame(message, FRAMED_IPC_FRAME_KIND_NATIVE_REQUEST, callback);
  }

  private sendFrame(message: unknown, kind: number, callback?: FramedIpcSendCallback): boolean {
    if (this.closed || !this.isConnected) {
      const error = this.closeError ?? new Error("Framed IPC transport is closed.");
      if (callback) queueMicrotask(() => callback(error));
      return false;
    }

    let frame: Buffer;
    try {
      const prepared =
        message !== null && typeof message === "object"
          ? preparedJsonFrames.get(message)
          : undefined;
      if (prepared) {
        if (kind !== FRAMED_IPC_FRAME_KIND_JSON) {
          throw new Error("Prepared frames can only be sent as ordinary JSON.");
        }
        if (prepared.payloadBytes > this.maxFrameBytes) {
          throw new Error(
            `Framed IPC frame payload of ${prepared.payloadBytes} bytes exceeds the ${this.maxFrameBytes}-byte limit.`,
          );
        }
        frame = prepared.frame;
      } else {
        frame = encodeJsonFrame(message, this.maxFrameBytes, kind);
      }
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
    this.body = undefined;
    this.socket.destroy();
    this.readyDeferred.reject(new Error("Framed IPC transport closed before its handshake."));
    this.emitClose(undefined);
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = error;
    this.detachSocket();
    this.body = undefined;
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
    let offset = 0;
    while (!this.closed && offset < bytes.length) {
      if (!this.body) {
        const count = bytes.copy(
          this.header,
          this.headerBytes,
          offset,
          offset + FRAMED_IPC_FRAME_HEADER_BYTES - this.headerBytes,
        );
        this.headerBytes += count;
        offset += count;
        if (this.headerBytes < FRAMED_IPC_FRAME_HEADER_BYTES) return;
        this.headerBytes = 0;
        const length = this.header.readUInt32BE(0);
        const limit = this.handshakeComplete ? this.maxFrameBytes : this.maxHandshakeFrameBytes;
        if (length > limit) {
          this.fail(
            new Error(
              "Framed IPC frame payload of " +
                length +
                " bytes exceeds the " +
                limit +
                "-byte limit.",
            ),
          );
          return;
        }
        const kind = this.header[FRAMED_IPC_FRAME_HEADER_BYTES - 1];
        if (kind !== FRAMED_IPC_FRAME_KIND_JSON) {
          this.fail(new Error("Framed IPC frame kind " + kind + " is not supported."));
          return;
        }
        // Decode a complete frame in place. Allocate once for a split frame,
        // without recopying its entire prefix for every incoming pipe chunk.
        if (bytes.length - offset >= length) {
          this.decodeMessage(bytes.subarray(offset, offset + length));
          offset += length;
          continue;
        }
        this.body = Buffer.allocUnsafe(length);
        this.bodyBytes = 0;
      }
      const count = bytes.copy(this.body, this.bodyBytes, offset);
      this.bodyBytes += count;
      offset += count;
      if (this.bodyBytes !== this.body.length) return;
      const body = this.body;
      this.body = undefined;
      this.decodeMessage(body);
    }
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
    if (this.headerBytes || this.body) {
      this.fail(new Error("Truncated framed IPC message."));
      return;
    }
    this.closed = true;
    this.detachSocket();
    this.body = undefined;
    this.readyDeferred.reject(new Error("Framed IPC transport closed before its handshake."));
    this.emitClose(undefined);
  };

  private decodeMessage(payload: Buffer): void {
    let message: unknown;
    try {
      message = JSON.parse(this.decoder.decode(payload));
    } catch {
      this.fail(new Error("Framed IPC message is not valid UTF-8 JSON."));
      return;
    }
    this.acceptMessage(message);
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
