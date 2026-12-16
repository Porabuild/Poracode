import { IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { Writable, type WritableOptions } from "node:stream";
import { NATIVE_HTTP_COMPRESSION, type NativeHttpEncoding } from "./httpCompressionDirective";
import { NATIVE_STATIC_ASSET, type NativeStaticAssetDirective } from "./staticClientApp";
import {
  NATIVE_FILE_PLAYBACK,
  type NativeFilePlaybackDirective,
} from "./nativeFilePlaybackDirective";

const MAX_METADATA = 256 * 1024;
const MAX_CHUNK = 64 * 1024;
const MAX_HEADERS = 1000;

type RequestMetadata = {
  method: string;
  url: string;
  version: "1.1" | "1.0";
  rawHeaders: string[];
  headers: Record<string, string | string[]>;
  upgrade?: boolean;
};

class FrameReader {
  private chunks: Buffer[] = [];
  private offset = 0;
  private buffered = 0;
  private ended = false;
  private failure: Error | undefined;
  private wake: (() => void) | undefined;

  constructor(private readonly socket: Socket) {
    socket.on("data", this.onData);
    socket.once("end", this.onEnd);
    socket.once("error", this.onError);
    socket.once("close", this.onClose);
  }

  private onData = (chunk: Buffer) => {
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    if (this.buffered > 128 * 1024) this.socket.pause();
    this.wake?.();
  };
  private onEnd = () => {
    this.ended = true;
    this.wake?.();
  };
  private onError = (error: Error) => {
    this.failure = error;
    this.wake?.();
  };
  private onClose = () => {
    if (!this.ended) this.failure = new Error("Private HTTP channel closed prematurely.");
    this.wake?.();
  };

  private currentFailure(): Error | undefined {
    return this.failure;
  }

  private async waitForData() {
    if (this.failure) throw this.failure;
    if (this.buffered > 0) return;
    if (this.ended) throw new Error("Private HTTP channel ended prematurely.");
    await new Promise<void>((resolve) => {
      this.wake = resolve;
      if (this.buffered > 0 || this.ended || this.failure) {
        this.wake = undefined;
        resolve();
      }
    });
    this.wake = undefined;
    const failure = this.currentFailure();
    if (failure) throw failure;
    if (this.ended && this.buffered === 0)
      throw new Error("Private HTTP channel ended prematurely.");
  }

  async read(length: number): Promise<Buffer> {
    if (!Number.isSafeInteger(length) || length < 0 || length > MAX_METADATA)
      throw new Error("Invalid private HTTP frame length.");
    const output = Buffer.allocUnsafe(length);
    let written = 0;
    while (written < length) {
      if (this.buffered === 0) await this.waitForData();
      const first = this.chunks[0];
      if (!first) continue;
      const available = first.length - this.offset;
      const take = Math.min(available, length - written);
      first.copy(output, written, this.offset, this.offset + take);
      written += take;
      this.offset += take;
      this.buffered -= take;
      if (this.offset === first.length) {
        this.chunks.shift();
        this.offset = 0;
      }
      if (this.buffered < 64 * 1024) this.socket.resume();
    }
    return output;
  }

  async readFrame(max = MAX_CHUNK): Promise<Buffer> {
    const header = await this.read(4);
    const length = header.readUInt32BE(0);
    if (length > max) throw new Error("Private HTTP frame exceeds its limit.");
    if (length === 0) return Buffer.alloc(0);
    const first = this.chunks[0];
    if (this.buffered >= length && first && first.length - this.offset >= length) {
      const payload = first.subarray(this.offset, this.offset + length);
      this.offset += length;
      this.buffered -= length;
      if (this.offset === first.length) {
        this.chunks.shift();
        this.offset = 0;
      }
      if (this.buffered < 64 * 1024) this.socket.resume();
      return payload;
    }
    return this.read(length);
  }

  unshiftBuffered() {
    this.socket.pause();
    const remainder: Buffer[] = [];
    if (this.chunks.length > 0) {
      const first = this.chunks[0]!;
      remainder.push(first.subarray(this.offset));
      remainder.push(...this.chunks.slice(1));
    }
    this.socket.removeListener("data", this.onData);
    this.socket.removeListener("end", this.onEnd);
    this.socket.removeListener("error", this.onError);
    this.socket.removeListener("close", this.onClose);
    for (let i = remainder.length - 1; i >= 0; i--) {
      const chunk = remainder[i]!;
      if (chunk.length) this.socket.unshift(chunk);
    }
    this.chunks = [];
    this.buffered = 0;
  }

  close() {
    this.socket.removeListener("data", this.onData);
    this.socket.removeListener("end", this.onEnd);
    this.socket.removeListener("error", this.onError);
    this.socket.removeListener("close", this.onClose);
  }
}

function writeSocket(socket: Socket, bytes: Buffer): Promise<void> {
  if (socket.destroyed || !socket.writable)
    return Promise.reject(new Error("Private HTTP channel is closed."));
  return new Promise((resolve, reject) => {
    socket.write(bytes, (error?: Error | null) => (error ? reject(error) : resolve()));
  });
}

async function writeFrame(socket: Socket, bytes: Buffer): Promise<void> {
  if (bytes.length > MAX_METADATA) throw new Error("Private HTTP frame exceeds its limit.");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(bytes.length);
  await writeSocket(socket, header);
  if (bytes.length) await writeSocket(socket, bytes);
}

async function writeBodyTerminator(socket: Socket) {
  const terminator = Buffer.alloc(4);
  await writeSocket(socket, terminator);
}

class PrivateIncomingMessage extends IncomingMessage {
  private reading = false;
  private stopped = false;
  private onMore: (() => void) | undefined;

  constructor(
    socket: Socket,
    private readonly reader: FrameReader,
  ) {
    super(socket);
    this.once("end", () => {
      this.stopped = true;
    });
  }

  override _read(_size: number): void {
    this.onMore?.();
  }

  startBody() {
    if (this.reading || this.stopped) return;
    this.reading = true;
    void this.readBody()
      .catch((error: unknown) => {
        const failure = error instanceof Error ? error : new Error(String(error));
        this.aborted = true;
        this.destroy(failure);
      })
      .finally(() => {
        this.reading = false;
      });
  }

  private async readBody() {
    while (!this.stopped && !this.destroyed) {
      const frame = await this.reader.readFrame();
      if (frame.length === 0) {
        this.complete = true;
        this.push(null);
        return;
      }
      if (!this.push(frame)) {
        await new Promise<void>((resolve) => {
          this.onMore = () => {
            this.onMore = undefined;
            resolve();
          };
        });
      }
    }
  }
}

type HeaderValue = string | readonly string[] | number;

class PrivateServerResponse extends Writable {
  statusCode = 200;
  statusMessage: string | undefined;
  readonly socket: Socket;
  readonly connection: Socket;
  headersSent = false;
  private readonly values = new Map<string, { name: string; value: string | string[] }>();
  private headersSentPromise: Promise<void> | undefined;
  private nativeAsset: NativeStaticAssetDirective | undefined;
  private nativeFilePlayback: NativeFilePlaybackDirective | undefined;
  private nativeCompression: NativeHttpEncoding | undefined;

  constructor(socket: Socket) {
    super({ decodeStrings: true, highWaterMark: MAX_CHUNK } satisfies WritableOptions);
    this.socket = socket;
    this.connection = socket;
  }

  get rawHeaders(): string[] {
    return this.headerPairs();
  }
  get headers(): Record<string, string | string[]> {
    const result: Record<string, string | string[]> = Object.create(null) as Record<
      string,
      string | string[]
    >;
    for (const [key, entry] of this.values) result[key] = entry.value;
    return result;
  }

  setHeader(name: string, value: HeaderValue): this {
    if (this.headersSent) throw new Error("Headers already sent.");
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(name))
      throw new TypeError("Invalid HTTP header name.");
    const values = Array.isArray(value) ? value.map(String) : [String(value)];
    if (values.some((item) => /[\r\n\0]/u.test(item)))
      throw new TypeError("Invalid HTTP header value.");
    this.values.set(name.toLowerCase(), {
      name,
      value: Array.isArray(value) ? values : values[0]!,
    });
    return this;
  }

  appendHeader(name: string, value: HeaderValue): this {
    if (this.headersSent) throw new Error("Headers already sent.");
    const previous = this.values.get(name.toLowerCase());
    const additions = Array.isArray(value) ? value.map(String) : [String(value)];
    if (!previous) return this.setHeader(name, value);
    const prior = Array.isArray(previous.value) ? previous.value : [previous.value];
    this.values.set(name.toLowerCase(), { name: previous.name, value: [...prior, ...additions] });
    return this;
  }

  getHeader(name: string): string | string[] | undefined {
    return this.values.get(name.toLowerCase())?.value;
  }
  getHeaderNames(): string[] {
    return [...this.values.keys()];
  }
  getHeaders(): Record<string, string | string[]> {
    return this.headers;
  }
  hasHeader(name: string): boolean {
    return this.values.has(name.toLowerCase());
  }

  [NATIVE_STATIC_ASSET](asset: NativeStaticAssetDirective): boolean {
    if (this.headersSent || this.writableEnded || this.destroyed) return false;
    this.nativeAsset = asset;
    this.end();
    return true;
  }
  [NATIVE_FILE_PLAYBACK](directive: NativeFilePlaybackDirective): boolean {
    if (this.headersSent || this.writableEnded || this.destroyed) return false;
    this.nativeFilePlayback = directive;
    return true;
  }
  keepsChannelOpenForNativePlayback(): boolean {
    return this.nativeFilePlayback !== undefined;
  }
  [NATIVE_HTTP_COMPRESSION](encoding: NativeHttpEncoding): boolean {
    if (this.headersSent || this.writableEnded || this.destroyed) return false;
    this.nativeCompression = encoding;
    return true;
  }
  removeHeader(name: string): void {
    if (this.headersSent) throw new Error("Headers already sent.");
    this.values.delete(name.toLowerCase());
  }

  writeHead(
    statusCode: number,
    statusMessageOrHeaders?: string | Record<string, HeaderValue>,
    headers?: Record<string, HeaderValue>,
  ): this {
    if (this.headersSent) throw new Error("Headers already sent.");
    this.statusCode = statusCode;
    const selected = typeof statusMessageOrHeaders === "string" ? headers : statusMessageOrHeaders;
    if (typeof statusMessageOrHeaders === "string") this.statusMessage = statusMessageOrHeaders;
    if (selected) for (const [name, value] of Object.entries(selected)) this.setHeader(name, value);
    void this.sendHeaders().catch((error: unknown) =>
      this.destroy(error instanceof Error ? error : new Error(String(error))),
    );
    return this;
  }

  flushHeaders(): void {
    void this.sendHeaders().catch((error: unknown) =>
      this.destroy(error instanceof Error ? error : new Error(String(error))),
    );
  }
  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (error) this.socket.destroy(error);
    // Writable auto-destroys after finish. The playback lease uses the
    // still-open private channel to distinguish revocation from completion.
    else if (!this.socket.destroyed && !(this.nativeFilePlayback && this.writableFinished))
      this.socket.end();
    callback(error);
  }

  private headerPairs(): string[] {
    const result: string[] = [];
    for (const entry of this.values.values()) {
      const items = Array.isArray(entry.value) ? entry.value : [entry.value];
      for (const item of items) result.push(entry.name, item);
    }
    return result;
  }

  private sendHeaders(): Promise<void> {
    if (this.headersSentPromise) return this.headersSentPromise;
    this.headersSent = true;
    const metadata = Buffer.from(
      JSON.stringify({
        status: this.statusCode,
        rawHeaders: this.headerPairs(),
        ...(this.nativeAsset ? { asset: this.nativeAsset } : {}),
        ...(this.nativeFilePlayback ? { filePlayback: this.nativeFilePlayback } : {}),
        ...(this.nativeCompression ? { compress: this.nativeCompression } : {}),
      }),
    );
    this.headersSentPromise = writeFrame(this.socket, metadata);
    return this.headersSentPromise;
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    const send = async () => {
      await this.sendHeaders();
      for (let offset = 0; offset < chunk.length; offset += MAX_CHUNK) {
        await writeFrame(this.socket, chunk.subarray(offset, offset + MAX_CHUNK));
      }
    };
    void send().then(
      () => callback(),
      (error: unknown) => callback(error instanceof Error ? error : new Error(String(error))),
    );
  }

  override _final(callback: (error?: Error | null) => void): void {
    void this.sendHeaders()
      .then(() => writeBodyTerminator(this.socket))
      .then(
        () => {
          callback();
        },
        (error: unknown) => callback(error instanceof Error ? error : new Error(String(error))),
      );
  }
}

function validMetadata(value: unknown): value is RequestMetadata {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Partial<RequestMetadata>;
  return (
    typeof item.method === "string" &&
    item.method.length > 0 &&
    item.method.length <= 32 &&
    typeof item.url === "string" &&
    item.url.length <= 16 * 1024 &&
    (item.version === "1.0" || item.version === "1.1") &&
    Array.isArray(item.rawHeaders) &&
    item.rawHeaders.length <= MAX_HEADERS * 2 &&
    item.rawHeaders.length % 2 === 0 &&
    item.rawHeaders.every(
      (header, index) =>
        typeof header === "string" &&
        header.length <= 16 * 1024 &&
        (index % 2 === 0 || !/[\r\n\0]/u.test(header)),
    ) &&
    item.rawHeaders.every(
      (header, index) => index % 2 === 1 || /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(header),
    ) &&
    typeof item.headers === "object" &&
    item.headers !== null &&
    !Array.isArray(item.headers) &&
    Object.entries(item.headers).every(
      ([name, header]) =>
        /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(name) &&
        (typeof header === "string"
          ? !/[\r\n\0]/u.test(header)
          : Array.isArray(header) &&
            header.length <= MAX_HEADERS &&
            header.every((part) => typeof part === "string" && !/[\r\n\0]/u.test(part))),
    ) &&
    Object.keys(item.headers).length <= MAX_HEADERS
  );
}

/** Receives one Rust-parsed HTTP request on an authenticated private socket. */
export function serveHttpApplication(socket: Socket, server: Server): void {
  let finished = false;
  let activeRequest: PrivateIncomingMessage | undefined;
  let activeResponse: PrivateServerResponse | undefined;
  const reader = new FrameReader(socket);
  const fail = (error: Error) => {
    if (finished) return;
    finished = true;
    // Close without emitting an unobserved error on the raw channel.
    // The request and response streams carry the application failure.
    socket.destroy();
    reader.close();
    if (activeRequest && !activeRequest.destroyed) activeRequest.destroy(error);
    if (activeResponse && !activeResponse.destroyed) activeResponse.destroy(error);
  };
  // Keep a persistent socket error handler for the entire channel lifetime:
  // FrameReader detaches its one-shot listener on close/unshift, and Linux
  // Unix sockets can emit asynchronous ECONNRESET after half-close or upgrade.
  socket.on("error", (error: Error) => {
    if (!finished) {
      fail(error);
      return;
    }
    socket.destroy();
  });
  socket.once("close", () => {
    const premature = !finished;
    finished = true;
    reader.close();
    if (premature) {
      if (activeRequest && !activeRequest.destroyed) {
        activeRequest.aborted = true;
        activeRequest.destroy();
      }
      if (activeResponse && !activeResponse.destroyed) activeResponse.destroy();
    }
  });
  void (async () => {
    try {
      const frame = await reader.readFrame(MAX_METADATA);
      const metadata = JSON.parse(frame.toString("utf8")) as unknown;
      if (!validMetadata(metadata)) throw new Error("Malformed private HTTP request metadata.");
      const request = new PrivateIncomingMessage(socket, reader);
      activeRequest = request;
      request.method = metadata.method;
      request.url = metadata.url;
      request.httpVersion = metadata.version;
      request.httpVersionMajor = 1;
      request.httpVersionMinor = metadata.version === "1.1" ? 1 : 0;
      request.rawHeaders = [...metadata.rawHeaders];
      request.headers = metadata.headers;
      if (metadata.upgrade === true) {
        request.complete = true;
        reader.unshiftBuffered();
        if (server.listenerCount("upgrade") === 0) {
          socket.destroy();
          return;
        }
        server.emit("upgrade", request, socket, Buffer.alloc(0));
        socket.resume();
        return;
      }
      const response = new PrivateServerResponse(socket);
      activeResponse = response;
      response.once("error", fail);
      request.once("error", fail);
      response.once("finish", () => {
        finished = true;
        reader.close();
        if (!response.keepsChannelOpenForNativePlayback() && !socket.destroyed) socket.end();
      });
      response.once("close", () => {
        if (!response.writableFinished && !finished)
          fail(new Error("HTTP response closed before completion."));
      });
      server.emit("request", request, response as unknown as ServerResponse);
      request.startBody();
      socket.resume();
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  })();
}
