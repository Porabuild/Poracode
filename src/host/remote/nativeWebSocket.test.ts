import { createConnection, createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createNativeWebSocket, type NativeWebSocketOptions } from "./nativeWebSocket";

interface SocketPair {
  readonly server: Server;
  readonly nativeSide: Socket;
  readonly appSide: Socket;
}

async function createSocketPair(): Promise<SocketPair> {
  const server = createServer();
  const accepted = new Promise<Socket>((resolve) => server.once("connection", resolve));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing loopback address.");
  const appSide = createConnection(address.port, "127.0.0.1");
  try {
    await new Promise<void>((resolve, reject) => {
      appSide.once("connect", resolve);
      appSide.once("error", reject);
    });
  } catch (error) {
    appSide.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw error;
  }
  return { server, nativeSide: await accepted, appSide };
}

function encodeRecord(opcode: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const length = payload.length + 1;
  const frame = Buffer.allocUnsafe(length + 4);
  frame.writeUInt32BE(length, 0);
  frame[4] = opcode;
  payload.copy(frame, 5);
  return frame;
}

class RecordReader {
  private chunks: Buffer[] = [];
  private length = 0;
  private wake: (() => void) | undefined;

  constructor(socket: Socket) {
    socket.on("data", (chunk: Buffer) => {
      this.chunks.push(chunk);
      this.length += chunk.length;
      this.wake?.();
    });
  }

  async read(): Promise<{ opcode: number; payload: Buffer }> {
    const header = await this.take(4);
    const length = header.readUInt32BE(0);
    const record = await this.take(length);
    return { opcode: record[0]!, payload: record.subarray(1) };
  }

  private async take(size: number): Promise<Buffer> {
    while (this.length < size) {
      await new Promise<void>((resolve) => {
        this.wake = resolve;
        if (this.length >= size) resolve();
      });
      this.wake = undefined;
    }
    const result = Buffer.allocUnsafe(size);
    let written = 0;
    while (written < size) {
      const first = this.chunks[0]!;
      const take = Math.min(first.length, size - written);
      first.copy(result, written, 0, take);
      written += take;
      this.length -= take;
      if (take === first.length) this.chunks.shift();
      else this.chunks[0] = first.subarray(take);
    }
    return result;
  }
}

const pairs: SocketPair[] = [];
const adapters: ReturnType<typeof createNativeWebSocket>[] = [];

async function createAdapter(options?: NativeWebSocketOptions) {
  const pair = await createSocketPair();
  pairs.push(pair);
  const ws = createNativeWebSocket(pair.nativeSide, options);
  adapters.push(ws);
  return { ...pair, ws, reader: new RecordReader(pair.appSide) };
}

afterEach(async () => {
  for (const ws of adapters.splice(0)) ws.terminate();
  for (const pair of pairs.splice(0)) {
    pair.appSide.destroy();
    pair.nativeSide.destroy();
    await new Promise<void>((resolve) => pair.server.close(() => resolve()));
  }
});

describe("native remote WebSocket adapter", () => {
  it("frames outgoing text and binary messages as complete native records", async () => {
    const { ws, appSide, reader } = await createAdapter();
    const textSent = new Promise<void>((resolve, reject) =>
      ws.send("hello", (error) => (error ? reject(error) : resolve())),
    );
    await expect(reader.read()).resolves.toEqual({ opcode: 0x1, payload: Buffer.from("hello") });
    // Native receipt confirms Rust finished writing the frame to the public WS.
    // The callback and bufferedAmount stay retained until this record arrives.
    appSide.write(encodeRecord(0x10));
    await textSent;

    const binarySent = new Promise<void>((resolve, reject) =>
      ws.send(Buffer.from([1, 2, 3]), { binary: true }, (error) =>
        error ? reject(error) : resolve(),
      ),
    );
    await expect(reader.read()).resolves.toEqual({ opcode: 0x2, payload: Buffer.from([1, 2, 3]) });
    appSide.write(encodeRecord(0x10));
    await binarySent;
  });

  it("emits complete text, binary, ping and pong records without auto-pong", async () => {
    const { ws, appSide } = await createAdapter();
    const messages: Array<[Buffer | ArrayBuffer | Buffer[], boolean]> = [];
    const pinged = Promise.withResolvers<Buffer>();
    const ponged = Promise.withResolvers<Buffer>();
    ws.on("message", (data, binary) => messages.push([data, binary]));
    ws.once("ping", (data) => pinged.resolve(data));
    ws.once("pong", (data) => ponged.resolve(data));
    const echoed = new RecordReader(appSide);
    let adapterBytes = 0;
    appSide.on("data", (chunk: Buffer) => {
      adapterBytes += chunk.length;
    });

    const records = Buffer.concat([
      encodeRecord(0x1, Buffer.from("hello")),
      encodeRecord(0x2, Buffer.from([0xff, 0x00])),
      encodeRecord(0x9, Buffer.from("probe")),
      encodeRecord(0xa, Buffer.from("reply")),
    ]);
    for (let offset = 0; offset < records.length; offset += 3) {
      appSide.write(records.subarray(offset, offset + 3));
    }

    await expect(pinged.promise).resolves.toEqual(Buffer.from("probe"));
    await expect(ponged.promise).resolves.toEqual(Buffer.from("reply"));
    expect(messages).toEqual([
      [Buffer.from("hello"), false],
      [Buffer.from([0xff, 0x00]), true],
    ]);
    // A received ping gets no transport-generated pong. Only application code
    // may emit a pong so remote outbound budget admission remains authoritative.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(adapterBytes).toBe(0);
    const pong = new Promise<void>((resolve, reject) =>
      ws.pong(Buffer.from("probe"), false, (error) => (error ? reject(error) : resolve())),
    );
    await expect(echoed.read()).resolves.toEqual({ opcode: 0xa, payload: Buffer.from("probe") });
    appSide.write(encodeRecord(0x10));
    await pong;
  });

  it("echoes a received close record and reports its code and reason after EOF", async () => {
    const { ws, appSide, reader } = await createAdapter();
    const closed = Promise.withResolvers<{ code: number; reason: Buffer }>();
    ws.once("close", (code, reason) => closed.resolve({ code, reason }));
    const payload = Buffer.concat([Buffer.from([0x03, 0xe8]), Buffer.from("bye")]);
    appSide.write(encodeRecord(0x8, payload));
    await expect(reader.read()).resolves.toEqual({ opcode: 0x8, payload });
    appSide.end();
    await expect(closed.promise).resolves.toEqual({ code: 1000, reason: Buffer.from("bye") });
    expect(ws.readyState).toBe(ws.CLOSED);
  });

  it("accounts RFC frame bytes until native confirms the public write", async () => {
    const { ws, nativeSide, appSide, reader } = await createAdapter();
    nativeSide.cork();
    const sent = new Promise<void>((resolve, reject) =>
      ws.send("a retained message", (error) => (error ? reject(error) : resolve())),
    );
    expect(ws.bufferedAmount).toBe(Buffer.byteLength("a retained message") + 2);
    nativeSide.uncork();
    await reader.read();
    appSide.write(encodeRecord(0x10));
    await sent;
    expect(ws.bufferedAmount).toBe(0);
  });

  it("holds message events while paused but still consumes write receipts", async () => {
    const { ws, appSide } = await createAdapter();
    const seen: string[] = [];
    ws.pause();
    ws.on("message", (data) => seen.push(data.toString()));
    appSide.write(
      Buffer.concat([
        encodeRecord(0x1, Buffer.from("one")),
        encodeRecord(0x1, Buffer.from("two")),
      ]),
    );
    const sent = new Promise<void>((resolve, reject) =>
      ws.send("while-paused", (error) => (error ? reject(error) : resolve())),
    );
    const reader = new RecordReader(appSide);
    await expect(reader.read()).resolves.toEqual({
      opcode: 0x1,
      payload: Buffer.from("while-paused"),
    });
    appSide.write(encodeRecord(0x10));
    await expect(sent).resolves.toBeUndefined();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(seen).toEqual([]);
    expect(ws.isPaused).toBe(true);
    ws.resume();
    expect(seen).toEqual(["one", "two"]);
  });

  it("destroys the private socket when a native record exceeds the payload bound", async () => {
    const { ws, appSide } = await createAdapter({ maxPayload: 3 });
    const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
    appSide.write(encodeRecord(0x1, Buffer.from("four")));
    await expect(closed).resolves.toBeUndefined();
    expect(ws.readyState).toBe(ws.CLOSED);
  });

  it(
    "fails each outstanding send callback exactly once when the private socket closes",
    async () => {
    const { ws, reader } = await createAdapter();
    let callbackCount = 0;
    const failed = Promise.withResolvers<Error | undefined>();
    ws.send("pending", (error) => {
      callbackCount++;
      failed.resolve(error);
    });
    await reader.read();
    expect(ws.bufferedAmount).toBeGreaterThan(0);
    const closed = Promise.withResolvers<void>();
    ws.once("close", () => closed.resolve());
    ws.terminate();
    await expect(closed.promise).resolves.toBeUndefined();
    await expect(failed.promise).resolves.toBeInstanceOf(Error);
    expect(callbackCount).toBe(1);
    expect(ws.bufferedAmount).toBe(0);
    },
  );

  it("terminates a close handshake that does not receive its peer response", async () => {
    const { ws, reader } = await createAdapter({ closeTimeoutMs: 10 });
    const closed = Promise.withResolvers<void>();
    ws.once("close", () => closed.resolve());
    ws.close(1000, "done");
    await expect(reader.read()).resolves.toMatchObject({ opcode: 0x8 });
    await expect(closed.promise).resolves.toBeUndefined();
    expect(ws.readyState).toBe(ws.CLOSED);
  });
});
