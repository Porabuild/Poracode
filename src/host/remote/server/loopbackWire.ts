import type { Socket } from "node:net";

export const LOOPBACK_CHUNK_BYTES = 64 * 1024;
const MAX_HEADER_BYTES = 128 * 1024;

/** Writes one length-prefixed frame, waiting for socket backpressure to clear. */
export async function writeLoopbackFrame(socket: Socket, payload: Buffer): Promise<void> {
  if (payload.byteLength > LOOPBACK_CHUNK_BYTES) {
    throw new Error("Loopback frame exceeds 64 KiB.");
  }
  const frame = Buffer.allocUnsafe(payload.byteLength + 4);
  frame.writeUInt32BE(payload.byteLength, 0);
  payload.copy(frame, 4);
  await writeSocket(socket, frame);
}

/** Writes the initial JSON request frame (bounded separately from body chunks). */
export async function writeLoopbackRequest(socket: Socket, request: unknown): Promise<void> {
  const payload = Buffer.from(JSON.stringify(request), "utf8");
  if (payload.byteLength === 0 || payload.byteLength > MAX_HEADER_BYTES) {
    throw new Error("Loopback request header is invalid or too large.");
  }
  const frame = Buffer.allocUnsafe(payload.byteLength + 4);
  frame.writeUInt32BE(payload.byteLength, 0);
  payload.copy(frame, 4);
  await writeSocket(socket, frame);
}

async function writeSocket(socket: Socket, frame: Buffer): Promise<void> {
  if (socket.destroyed || !socket.writable) throw new Error("Loopback transport is closed.");
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      socket.removeListener("error", onError);
      reject(error);
    };
    const onClose = (): void => {
      socket.removeListener("error", onError);
      reject(new Error("Loopback transport closed while writing."));
    };
    socket.once("error", onError);
    socket.once("close", onClose);
    try {
      socket.write(frame, (error?: Error | null) => {
        socket.removeListener("error", onError);
        socket.removeListener("close", onClose);
        if (error) reject(error);
        else resolve();
      });
    } catch (error) {
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/** Reads framed JSON/body data without consuming bytes after an HTTP 101 head. */
export class LoopbackWireReader {
  private readonly socket: Socket;
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private ended = false;
  private failure: Error | undefined;
  private waiter: (() => void) | undefined;
  private detached = false;

  constructor(socket: Socket) {
    this.socket = socket;
    socket.pause();
    socket.on("data", this.onData);
    socket.once("end", this.onEnd);
    socket.once("close", this.onEnd);
    socket.once("error", this.onError);
  }

  async readFrame(): Promise<Buffer | null> {
    const prefix = await this.readExactly(4);
    const length = prefix.readUInt32BE(0);
    if (length === 0) return null;
    if (length > LOOPBACK_CHUNK_BYTES) {
      throw new Error("Loopback frame exceeds 64 KiB.");
    }
    return this.readExactly(length);
  }

  async readHeader(): Promise<Buffer | null> {
    const prefix = await this.readExactly(4);
    const length = prefix.readUInt32BE(0);
    if (length === 0) return null;
    if (length > MAX_HEADER_BYTES) throw new Error("Loopback response header is too large.");
    return this.readExactly(length);
  }

  /** Stop parsing and put any bytes coalesced after a 101 header back on socket. */
  detach(): void {
    if (this.detached) return;
    this.detached = true;
    this.socket.removeListener("data", this.onData);
    this.socket.removeListener("end", this.onEnd);
    this.socket.removeListener("close", this.onEnd);
    this.socket.removeListener("error", this.onError);
    if (this.bufferedBytes > 0) {
      const rest = Buffer.concat(this.chunks, this.bufferedBytes);
      this.chunks = [];
      this.bufferedBytes = 0;
      this.socket.unshift(rest);
    }
    this.socket.pause();
  }

  private readonly onData = (chunk: Buffer | string): void => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.socket.pause();
    if (bytes.byteLength > 0) {
      this.chunks.push(bytes);
      this.bufferedBytes += bytes.byteLength;
    }
    this.wake();
  };

  private readonly onEnd = (): void => {
    this.ended = true;
    this.wake();
  };

  private readonly onError = (error: Error): void => {
    this.failure = error;
    this.wake();
  };

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = undefined;
    waiter?.();
  }

  private async readExactly(length: number): Promise<Buffer> {
    const result = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      while (this.chunks.length > 0 && offset < length) {
        const head = this.chunks[0]!;
        const take = Math.min(head.byteLength, length - offset);
        head.copy(result, offset, 0, take);
        offset += take;
        this.bufferedBytes -= take;
        if (take === head.byteLength) this.chunks.shift();
        else this.chunks[0] = head.subarray(take);
      }
      if (offset === length) return result;
      if (this.failure) throw this.failure;
      if (this.ended || this.socket.destroyed) throw new Error("Loopback transport ended early.");
      await new Promise<void>((resolve) => {
        this.waiter = resolve;
        this.socket.resume();
      });
    }
    return result;
  }
}

/** Chunk a readable body into bounded frames and finish with a zero-length frame. */
export async function writeLoopbackBody(
  socket: Socket,
  source: AsyncIterable<Buffer | string>,
): Promise<void> {
  for await (const chunk of source) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    for (let offset = 0; offset < bytes.byteLength; offset += LOOPBACK_CHUNK_BYTES) {
      await writeLoopbackFrame(socket, bytes.subarray(offset, offset + LOOPBACK_CHUNK_BYTES));
    }
  }
  await writeLoopbackFrame(socket, Buffer.alloc(0));
}

/** Write response frames to a writable while honoring its downstream pressure. */
export async function readLoopbackBody(
  reader: LoopbackWireReader,
  destination: NodeJS.WritableStream & { readonly destroyed?: boolean },
): Promise<void> {
  for (;;) {
    // The owner tears down the corresponding upstream socket when its
    // destination closes. Stop consuming frames so this task can settle with
    // the owner instead of awaiting a frame from the already-revoked leg.
    if (destination.destroyed) return;
    const chunk = await reader.readFrame();
    if (chunk === null) {
      destination.end();
      return;
    }
    if (destination.destroyed) return;
    if (destination.write(chunk)) continue;
    await new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        destination.removeListener("drain", onDrain);
        destination.removeListener("close", onClose);
        destination.removeListener("error", onError);
      };
      const onDrain = (): void => {
        cleanup();
        resolve();
      };
      const onClose = (): void => {
        cleanup();
        resolve();
      };
      const onError = (error: Error): void => {
        cleanup();
        reject(error);
      };
      destination.once("drain", onDrain);
      destination.once("close", onClose);
      destination.once("error", onError);
    });
  }
}
