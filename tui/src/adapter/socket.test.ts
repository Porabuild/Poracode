import { REMOTE_SOCKET_POLICY } from "@/shared/remote/socketPolicy";
import { expect, spyOn, test } from "bun:test";
import type { RemoteDesktopClient } from "@/shared/remote/client";
import { connectRemoteSocket } from "./connection";

test("invalid frames resync once and replay interests and terminal watches once on reconnect", async () => {
  const reconnected = Promise.withResolvers<void>();
  let resyncs = 0;
  let connections = 0;
  const messages: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, listener) {
      if (!listener.upgrade(request)) return new Response(null, { status: 400 });
    },
    websocket: {
      open() {
        connections++;
      },
      message(peer, data) {
        const message = JSON.parse(String(data));
        messages.push(message);
        if (message.type !== "terminal-watch") return;
        if (connections === 1) peer.send("invalid");
        else reconnected.resolve();
      },
    },
  });
  const client = {
    websocketTicket: async () => "ticket",
    websocketUrl: () => `ws://127.0.0.1:${server.port}/`,
    tryParseSocketMessage: () => undefined,
  } as unknown as RemoteDesktopClient;
  const socket = connectRemoteSocket(
    client,
    () => {},
    () => {
      resyncs++;
    },
  );
  try {
    socket.watchTerminal("terminal", () => {});
    await socket.setThreadInterests(["thread"]);
    await reconnected.promise;
    expect(resyncs).toBe(1);
    const subscription = [
      { type: "thread-item-interests", threadIds: ["thread"] },
      { type: "terminal-watch", id: "terminal" },
    ];
    expect(messages).toEqual([...subscription, ...subscription]);
  } finally {
    socket.dispose();
    await server.stop(true);
  }
});

test("dispose cancels the handshake timer before a pending upgrade completes", async () => {
  const pending = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      pending.resolve();
      return response.promise;
    },
  });
  const client = {
    websocketTicket: async () => "ticket",
    websocketUrl: () => `ws://127.0.0.1:${server.port}/`,
  } as unknown as RemoteDesktopClient;
  const timers = spyOn(globalThis, "setTimeout");
  const clear = spyOn(globalThis, "clearTimeout");
  const socket = connectRemoteSocket(
    client,
    () => {},
    () => {},
  );
  try {
    await pending.promise;
    const index = timers.mock.calls.findIndex(
      ([, ms]) => ms === REMOTE_SOCKET_POLICY.connectTimeoutMs,
    );
    expect(index).toBeGreaterThanOrEqual(0);
    const timer = timers.mock.results[index]!.value;
    socket.dispose();
    expect(clear).toHaveBeenCalledWith(timer);
  } finally {
    timers.mockRestore();
    clear.mockRestore();
    socket.dispose();
    response.resolve(new Response(null, { status: 503 }));
    await server.stop(true);
  }
});

test("a host outage preserves the tab until reconnect can refresh it", async () => {
  const disconnected = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const synced = Promise.withResolvers<void>();
  let connections = 0;
  let refreshes = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, listener) {
      if (!listener.upgrade(request)) return new Response(null, { status: 400 });
    },
    websocket: {
      open() {
        connections++;
      },
      message(peer) {
        if (connections === 1) peer.close();
      },
    },
  });
  const client = {
    websocketTicket: async () => {
      if (connections) {
        disconnected.resolve();
        await resume.promise;
      }
      return "ticket";
    },
    websocketUrl: () => `ws://127.0.0.1:${server.port}/`,
  } as unknown as RemoteDesktopClient;
  const socket = connectRemoteSocket(
    client,
    () => {},
    () => {
      refreshes++;
      synced.resolve();
    },
  );
  try {
    await socket.setThreadInterests(["thread"]);
    await disconnected.promise;
    expect(refreshes).toBe(0);
    resume.resolve();
    await synced.promise;
    expect(connections).toBe(2);
    expect(refreshes).toBe(1);
  } finally {
    resume.resolve();
    socket.dispose();
    await server.stop(true);
  }
});
