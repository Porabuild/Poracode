import { createProcessIpcTransport, type ProcessIpcSource } from "./framedChild.testFixtures";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { tcpDesktopReadyChannel } from "./framedChild";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FRAMED_IPC_FRAME_HEADER_BYTES,
  FRAMED_IPC_FRAME_KIND_JSON,
  FRAMED_IPC_FRAME_KIND_NATIVE_REQUEST,
  FRAMED_IPC_MAX_FRAME_BYTES,
  FRAMED_IPC_PROTOCOL_VERSION,
  FramedIpcTransport,
  prepareJsonFrame,
  type FramedIpcHello,
  type FramedIpcTransportOptions,
} from "./framedIpcTransport";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    try {
      cleanup();
    } catch {
      // A failed assertion must not leak the remaining loopback sockets.
    }
  }
});

interface LoopbackSockets {
  server: Server;
  hostSocket: Socket;
  supervisorSocket: Socket;
}

async function connectLoopbackSockets(): Promise<LoopbackSockets> {
  const server = createServer();
  const accepted = new Promise<Socket>((resolve, reject) => {
    server.once("connection", resolve);
    server.once("error", reject);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  const hostSocket = connect({ host: "127.0.0.1", port: address.port });
  const supervisorSocket = await accepted;
  cleanups.push(() => {
    hostSocket.destroy();
    supervisorSocket.destroy();
    server.close();
  });
  return { server, hostSocket, supervisorSocket };
}

function hello(role: FramedIpcHello["role"]): FramedIpcHello {
  return { kind: "hello", protocolVersion: FRAMED_IPC_PROTOCOL_VERSION, role };
}

function encodeFrame(payload: unknown, kind = FRAMED_IPC_FRAME_KIND_JSON): Buffer {
  const json = Buffer.from(JSON.stringify(payload), "utf8");
  const frame = Buffer.alloc(FRAMED_IPC_FRAME_HEADER_BYTES + json.byteLength);
  frame.writeUInt32BE(json.byteLength, 0);
  frame[FRAMED_IPC_FRAME_HEADER_BYTES - 1] = kind;
  json.copy(frame, FRAMED_IPC_FRAME_HEADER_BYTES);
  return frame;
}

interface TestPair {
  host: FramedIpcTransport;
  supervisor: FramedIpcTransport;
  hostSocket: Socket;
  supervisorSocket: Socket;
}

async function createPair(
  options: {
    host?: Omit<FramedIpcTransportOptions, "role">;
    supervisor?: Omit<FramedIpcTransportOptions, "role">;
  } = {},
): Promise<TestPair> {
  const { hostSocket, supervisorSocket } = await connectLoopbackSockets();
  const host = new FramedIpcTransport(hostSocket, { role: "host", ...options.host });
  const supervisor = new FramedIpcTransport(supervisorSocket, {
    role: "supervisor",
    ...options.supervisor,
  });
  cleanups.push(() => {
    host.close();
    supervisor.close();
  });
  return { host, supervisor, hostSocket, supervisorSocket };
}

function collectMessages(transport: FramedIpcTransport): unknown[] {
  const messages: unknown[] = [];
  transport.onMessage((message) => messages.push(message));
  return messages;
}

describe("FramedIpcTransport", () => {
  it("negotiates the versioned handshake over a real loopback socket", async () => {
    const { host, supervisor } = await createPair();
    const [hostHello, supervisorHello] = await Promise.all([host.ready, supervisor.ready]);

    expect(hostHello).toEqual({
      kind: "hello",
      protocolVersion: FRAMED_IPC_PROTOCOL_VERSION,
      role: "supervisor",
    });
    expect(supervisorHello).toEqual({
      kind: "hello",
      protocolVersion: FRAMED_IPC_PROTOCOL_VERSION,
      role: "host",
    });
    expect(host.isConnected).toBe(true);
    expect(supervisor.isConnected).toBe(true);
  });

  it("accepts a matching session token in the peer hello", async () => {
    const { host, supervisor } = await createPair({
      host: { expectedToken: "session-token" },
      supervisor: { token: "session-token" },
    });
    const [hostHello, supervisorHello] = await Promise.all([host.ready, supervisor.ready]);

    expect(hostHello).toEqual({
      kind: "hello",
      protocolVersion: FRAMED_IPC_PROTOCOL_VERSION,
      role: "supervisor",
      token: "session-token",
    });
    expect(supervisorHello).toEqual({
      kind: "hello",
      protocolVersion: FRAMED_IPC_PROTOCOL_VERSION,
      role: "host",
    });
    expect(host.isConnected).toBe(true);
    expect(supervisor.isConnected).toBe(true);
  });

  it("fails closed when the peer presents the wrong session token", async () => {
    const { host, supervisor } = await createPair({
      host: { expectedToken: "session-token" },
      supervisor: { token: "not-the-session-token" },
    });
    const hostClosed = new Promise<Error | undefined>((resolve) => host.onClose(resolve));
    const supervisorClosed = new Promise<Error | undefined>((resolve) =>
      supervisor.onClose(resolve),
    );

    const [hostReady] = await Promise.allSettled([host.ready, supervisor.ready]);
    expect(hostReady.status).toBe("rejected");
    expect((await hostClosed)?.message).toMatch(/session token mismatch/);
    await supervisorClosed;
    expect(host.isConnected).toBe(false);
    expect(supervisor.isConnected).toBe(false);
  });

  it("fails closed when the required session token is missing", async () => {
    const { host, supervisor } = await createPair({
      host: { expectedToken: "session-token" },
    });
    const hostClosed = new Promise<Error | undefined>((resolve) => host.onClose(resolve));
    const supervisorClosed = new Promise<Error | undefined>((resolve) =>
      supervisor.onClose(resolve),
    );

    const [hostReady] = await Promise.allSettled([host.ready, supervisor.ready]);
    expect(hostReady.status).toBe("rejected");
    expect((await hostClosed)?.message).toMatch(/missing the session token/);
    await supervisorClosed;
    expect(host.isConnected).toBe(false);
    expect(supervisor.isConnected).toBe(false);
  });

  it("round-trips small JSON frames in both directions", async () => {
    const { host, supervisor } = await createPair();
    await Promise.all([host.ready, supervisor.ready]);

    const fromHost = new Promise<unknown>((resolve) => supervisor.onMessage(resolve));
    const request = { id: "req-1", type: "ping", payload: { nested: ["a", 1, true] } };
    expect(host.send(request)).toBe(true);
    await expect(fromHost).resolves.toEqual(request);

    const fromSupervisor = new Promise<unknown>((resolve) => host.onMessage(resolve));
    const reply = { replyTo: "req-1", ok: true, data: null };
    expect(supervisor.send(reply)).toBe(true);
    await expect(fromSupervisor).resolves.toEqual(reply);
  });

  it("reuses a prepared ordinary JSON frame at its exact byte limit", async () => {
    const message = { text: "x".repeat(256) };
    const maxFrameBytes = Buffer.byteLength(JSON.stringify(message), "utf8");
    const { host, supervisor, supervisorSocket } = await createPair({ host: { maxFrameBytes } });
    await Promise.all([host.ready, supervisor.ready]);

    const prepared = prepareJsonFrame(message, maxFrameBytes);
    expect(prepared.byteLength).toBe(maxFrameBytes + FRAMED_IPC_FRAME_HEADER_BYTES);
    expect(() => prepareJsonFrame(message, maxFrameBytes - 1)).toThrow(/exceeds/);

    const wireFrame = new Promise<Buffer>((resolve) => {
      supervisorSocket.once("data", (chunk) => resolve(Buffer.from(chunk)));
    });
    const received = new Promise<unknown>((resolve) => supervisor.onMessage(resolve));
    expect(host.send(prepared)).toBe(true);

    const frame = await wireFrame;
    expect(frame.readUInt32BE(0)).toBe(maxFrameBytes);
    expect(frame[FRAMED_IPC_FRAME_HEADER_BYTES - 1]).toBe(FRAMED_IPC_FRAME_KIND_JSON);
    await expect(received).resolves.toEqual(message);
  });

  it("enforces the receiving transport limit when sending a prepared frame", async () => {
    const { host, supervisor } = await createPair({ host: { maxFrameBytes: 160 } });
    await Promise.all([host.ready, supervisor.ready]);
    const prepared = prepareJsonFrame({ text: "x".repeat(256) }, 512);
    const sent = new Promise<Error | null>((resolve) => {
      expect(host.send(prepared, resolve)).toBe(false);
    });

    await expect(sent).resolves.toMatchObject({ message: expect.stringContaining("exceeds") });
    host.close();
  });

  it("sends native request frames only from a token-authenticated supervisor", async () => {
    const { host, supervisor, hostSocket } = await createPair({
      host: { expectedToken: "native-relay-token" },
      supervisor: { token: "native-relay-token" },
    });
    await Promise.all([host.ready, supervisor.ready]);

    const rawFrame = new Promise<Buffer>((resolve) => {
      hostSocket.once("data", (chunk) => resolve(Buffer.from(chunk)));
    });
    const flushed = new Promise<Error | null>((resolve) => {
      expect(supervisor.sendNativeRequest({ op: "native.query", params: { id: 7 } }, resolve)).toBe(
        true,
      );
    });
    expect(await flushed).toBeNull();
    const frame = await rawFrame;
    expect(frame[FRAMED_IPC_FRAME_HEADER_BYTES - 1]).toBe(FRAMED_IPC_FRAME_KIND_NATIVE_REQUEST);
    expect(frame.subarray(FRAMED_IPC_FRAME_HEADER_BYTES).toString("utf8")).toBe(
      JSON.stringify({ op: "native.query", params: { id: 7 } }),
    );

    const pair = await createPair({
      host: { expectedToken: "native-relay-token" },
      supervisor: { token: "native-relay-token" },
    });
    await Promise.all([pair.host.ready, pair.supervisor.ready]);
    const prepared = prepareJsonFrame({ op: "native.prepared" });
    const preparedError = new Promise<Error | null>((resolve) => {
      expect(pair.supervisor.sendNativeRequest(prepared, resolve)).toBe(false);
    });
    await expect(preparedError).resolves.toMatchObject({
      message: expect.stringContaining("Prepared frames can only be sent as ordinary JSON"),
    });
  });

  it("refuses native request frames from unauthenticated or host-role channels", async () => {
    const { host, supervisor } = await createPair();
    await Promise.all([host.ready, supervisor.ready]);
    const unauthenticatedCallback = vi.fn<(error: Error | null) => void>();
    expect(supervisor.sendNativeRequest({ op: "native.query" }, unauthenticatedCallback)).toBe(
      false,
    );
    await vi.waitFor(() =>
      expect(unauthenticatedCallback).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringMatching(/authenticated supervisor/) }),
      ),
    );

    const hostCallback = vi.fn<(error: Error | null) => void>();
    expect(host.sendNativeRequest({ op: "native.query" }, hostCallback)).toBe(false);
    await vi.waitFor(() =>
      expect(hostCallback).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringMatching(/authenticated supervisor/) }),
      ),
    );
  });

  it("rejects native request frame kinds on Node inbound channels", async () => {
    const { host, supervisorSocket } = await createPair();
    const closed = new Promise<Error | undefined>((resolve) => host.onClose(resolve));
    await host.ready;
    supervisorSocket.write(
      encodeFrame({ op: "native.query" }, FRAMED_IPC_FRAME_KIND_NATIVE_REQUEST),
    );
    expect((await closed)?.message).toContain(
      `frame kind ${FRAMED_IPC_FRAME_KIND_NATIVE_REQUEST} is not supported`,
    );
  });

  it("decodes frames split across TCP chunks", async () => {
    const { hostSocket, supervisorSocket } = await connectLoopbackSockets();
    const host = new FramedIpcTransport(hostSocket, { role: "host" });
    cleanups.push(() => host.close());
    const messages = collectMessages(host);

    const bytes = Buffer.concat([encodeFrame(hello("supervisor")), encodeFrame({ id: 1 })]);
    supervisorSocket.write(bytes.subarray(0, 3));
    await new Promise((resolve) => setImmediate(resolve));
    supervisorSocket.write(bytes.subarray(3, 9));
    await new Promise((resolve) => setImmediate(resolve));
    supervisorSocket.write(bytes.subarray(9));

    await host.ready;
    await vi.waitFor(() => expect(messages).toEqual([{ id: 1 }]));
  });

  it("decodes multiple coalesced frames from one TCP chunk", async () => {
    const { hostSocket, supervisorSocket } = await connectLoopbackSockets();
    const host = new FramedIpcTransport(hostSocket, { role: "host" });
    cleanups.push(() => host.close());
    const messages = collectMessages(host);

    supervisorSocket.write(
      Buffer.concat([
        encodeFrame(hello("supervisor")),
        encodeFrame({ id: 1 }),
        encodeFrame({ id: 2 }),
        encodeFrame({ id: 3 }),
      ]),
    );

    await host.ready;
    await vi.waitFor(() => expect(messages).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]));
  });

  it("rejects invalid UTF-8 even inside a JSON string", async () => {
    const { host, supervisorSocket } = await createPair();
    const closed = new Promise<Error | undefined>((resolve) => host.onClose(resolve));
    const bytes = encodeFrame("x");
    bytes[FRAMED_IPC_FRAME_HEADER_BYTES + 1] = 0xff;
    supervisorSocket.write(bytes);
    expect((await closed)?.message).toContain("UTF-8");
  });

  it("reports a partial frame when its peer closes", async () => {
    const { host, supervisorSocket } = await createPair();
    const closed = new Promise<Error | undefined>((resolve) => host.onClose(resolve));
    supervisorSocket.end(encodeFrame({ body: "unfinished" }).subarray(0, -2));
    expect((await closed)?.message).toContain("Truncated");
  });

  it("round-trips a 4 MiB payload through the framed transport", async () => {
    const { host, supervisor } = await createPair();
    await Promise.all([host.ready, supervisor.ready]);
    const messages = collectMessages(supervisor);
    const data = "x".repeat(4 * 1024 * 1024);

    host.send({ id: "large", data });

    await vi.waitFor(() => expect(messages).toHaveLength(1), { timeout: 10_000 });
    expect((messages[0] as { data: string }).data).toHaveLength(data.length);
  });

  it("fails closed when the peer advertises a different protocol version", async () => {
    const { host, supervisor } = await createPair({
      supervisor: { protocolVersion: FRAMED_IPC_PROTOCOL_VERSION + 1 },
    });
    const hostClosed = new Promise<Error | undefined>((resolve) => host.onClose(resolve));
    const supervisorClosed = new Promise<Error | undefined>((resolve) =>
      supervisor.onClose(resolve),
    );

    const [hostReady, supervisorReady] = await Promise.allSettled([host.ready, supervisor.ready]);
    expect(hostReady.status).toBe("rejected");
    expect(supervisorReady.status).toBe("rejected");
    expect((await hostClosed)?.message).toMatch(/protocol version mismatch/);
    expect((await supervisorClosed)?.message).toMatch(/protocol version mismatch/);
    expect(host.isConnected).toBe(false);
    expect(supervisor.isConnected).toBe(false);
  });

  it("fails closed on an oversized advertised frame length", async () => {
    const { hostSocket, supervisorSocket } = await connectLoopbackSockets();
    const host = new FramedIpcTransport(hostSocket, { role: "host" });
    cleanups.push(() => host.close());
    const messages = collectMessages(host);
    const closed = new Promise<Error | undefined>((resolve) => host.onClose(resolve));

    const oversizedHeader = Buffer.alloc(FRAMED_IPC_FRAME_HEADER_BYTES);
    oversizedHeader.writeUInt32BE(FRAMED_IPC_MAX_FRAME_BYTES + 1, 0);
    oversizedHeader[FRAMED_IPC_FRAME_HEADER_BYTES - 1] = FRAMED_IPC_FRAME_KIND_JSON;
    supervisorSocket.write(Buffer.concat([encodeFrame(hello("supervisor")), oversizedHeader]));

    const error = await closed;
    expect(error?.message).toMatch(/exceeds the .* limit/);
    expect(host.isConnected).toBe(false);
    expect(messages).toHaveLength(0);
  });

  it("rejects a handshake frame limit that is not a positive 32-bit integer", async () => {
    const { hostSocket } = await connectLoopbackSockets();
    for (const maxHandshakeFrameBytes of [Number.NaN, 0, 1.5, 2 ** 32]) {
      expect(
        () => new FramedIpcTransport(hostSocket, { role: "host", maxHandshakeFrameBytes }),
      ).toThrow(/handshake frame limit/);
    }
  });

  it("returns false from send under backpressure and emits drain when flushed", () => {
    class FakeDuplex extends EventEmitter {
      destroyed = false;
      writable = true;
      writeResult = true;
      readonly writes: Array<{
        chunk: Buffer;
        callback: ((error?: Error | null) => void) | undefined;
      }> = [];

      write(chunk: Buffer, callback?: (error?: Error | null) => void): boolean {
        this.writes.push({ chunk, callback });
        return this.writeResult;
      }

      destroy(): void {
        this.destroyed = true;
      }
    }

    const socket = new FakeDuplex();
    const transport = new FramedIpcTransport(socket as unknown as Duplex, { role: "host" });
    const drains: unknown[] = [];
    transport.on("drain", () => drains.push(true));

    socket.writeResult = false;
    let flushed: Error | null | undefined;
    const accepted = transport.send({ id: 1 }, (error) => {
      flushed = error;
    });

    expect(accepted).toBe(false);
    expect(flushed).toBeUndefined();
    expect(drains).toHaveLength(0);

    socket.emit("drain");
    expect(drains).toHaveLength(1);

    socket.writes.at(-1)?.callback?.();
    expect(flushed).toBeNull();
    transport.close();
  });

  it("notifies a clean close when the peer disconnects", async () => {
    const { host, supervisor, hostSocket } = await createPair();
    await Promise.all([host.ready, supervisor.ready]);
    const closed = new Promise<Error | undefined>((resolve) => supervisor.onClose(resolve));

    hostSocket.end();

    await expect(closed).resolves.toBeUndefined();
    expect(supervisor.isConnected).toBe(false);
  });
});

class FakeProcessIpc extends EventEmitter {
  connected = true;
  readonly sent: unknown[] = [];
  readonly send = vi.fn<(message: unknown, callback?: (error: Error | null) => void) => boolean>(
    (message, callback) => {
      this.sent.push(message);
      callback?.(null);
      return true;
    },
  );
}

function asProcessSource(source: FakeProcessIpc): ProcessIpcSource {
  return source as unknown as ProcessIpcSource;
}

describe("ProcessIpcTransport", () => {
  it("routes sends, inbound messages, and disconnect through the process channel", async () => {
    const source = new FakeProcessIpc();
    const transport = createProcessIpcTransport(asProcessSource(source));
    const messages: unknown[] = [];
    transport.onMessage((message) => messages.push(message));
    const closed = vi.fn<() => void>();
    transport.onClose(closed);

    expect(transport.isConnected).toBe(true);
    const sent = vi.fn<(error: Error | null) => void>();
    expect(transport.send({ id: 1 }, sent)).toBe(true);
    await Promise.resolve();
    expect(source.sent).toEqual([{ id: 1 }]);
    expect(sent).toHaveBeenCalledWith(null);

    source.emit("message", { id: 2 });
    expect(messages).toEqual([{ id: 2 }]);

    source.connected = false;
    source.emit("disconnect");

    expect(closed).toHaveBeenCalledOnce();
    expect(transport.isConnected).toBe(false);
    const refused = vi.fn<(error: Error | null) => void>();
    expect(transport.send({ id: 3 }, refused)).toBe(false);
    await Promise.resolve();
    expect(refused).toHaveBeenCalledWith(expect.any(Error));
    transport.close();
  });

  it("closes only the adapter, leaving the underlying process connected", () => {
    const source = new FakeProcessIpc();
    const transport = createProcessIpcTransport(asProcessSource(source));
    transport.onMessage(() => undefined);
    transport.close();

    expect(transport.isConnected).toBe(false);
    expect(source.listenerCount("message")).toBe(0);
    expect(source.listenerCount("disconnect")).toBe(0);
    expect(source.connected).toBe(true);
  });

  it("wraps the current process's parent IPC channel by default", () => {
    const transport = createProcessIpcTransport();
    expect(transport.isConnected).toBe(process.connected === true);
    transport.close();
  });
});

describe("TCP desktop readiness", () => {
  function channel() {
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdout }) as unknown as ChildProcess;
    const readyChannel = tcpDesktopReadyChannel(child);
    const closed = vi.fn<(error?: Error) => void>();
    readyChannel.onClose(closed);
    return { stdout, closed };
  }

  it("does not expose malformed token-bearing input", () => {
    const { stdout, closed } = channel();
    stdout.write('{"type":"ready","desktopIpc":{"token":"private-token" invalid\n');
    expect(closed).toHaveBeenCalledOnce();
    expect(closed.mock.calls[0]?.[0]?.message).toBe("Invalid desktop IPC ready line.");
    expect(closed.mock.calls[0]?.[0]?.message).not.toContain("private-token");
  });

  it("rejects oversized lines before a newline", () => {
    const { stdout, closed } = channel();
    stdout.write(Buffer.alloc(16 * 1024, 97));
    expect(closed).not.toHaveBeenCalled();
    stdout.write("a");
    expect(closed).toHaveBeenCalledOnce();
    expect(closed.mock.calls[0]?.[0]?.message).toBe("Desktop IPC ready line exceeds the limit.");
  });

  it.each([
    { host: "localhost", port: 1234 },
    { host: "192.0.2.1", port: 1234 },
    { host: "127.0.0.1", port: 0 },
    { host: "127.0.0.1", port: 65536 },
    { host: "127.0.0.1", port: 1.5 },
  ])("rejects invalid coordinates %o", ({ host, port }) => {
    const { stdout, closed } = channel();
    const line = JSON.stringify({
      type: "ready",
      desktopIpc: { transport: "tcp", host, port, token: "private-token" },
    });
    stdout.write(line.slice(0, 10));
    stdout.write(line.slice(10) + "\n");
    expect(closed).toHaveBeenCalledOnce();
    expect(closed.mock.calls[0]?.[0]?.message).toBe("Invalid desktop IPC ready line.");
  });
});
