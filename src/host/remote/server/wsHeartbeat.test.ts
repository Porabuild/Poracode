import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { bindWebSocketSessionIdentity } from "./wsSessionIdentity";
import { WebSocketHeartbeat } from "./wsHeartbeat";

class FakeSocket {
  readyState: number = WebSocket.OPEN;
  terminated = false;
  terminate(): void {
    this.terminated = true;
  }
}

function asWs(socket: FakeSocket): WebSocket {
  return socket as unknown as WebSocket;
}

describe("native WebSocket heartbeat", () => {
  it("routes the native sweep ping through the budgeted sender", async () => {
    const socket = new FakeSocket();
    const ws = asWs(socket);
    bindWebSocketSessionIdentity(ws, { connectionId: "connection-1", leaseId: "lease-1" });
    const sendPing = vi.fn<(ws: WebSocket) => void>();
    const heartbeat = new WebSocketHeartbeat({
      intervalMs: 10,
      clients: new Map([[ws, {}]]),
      nativeSweep: async () => ({ ping: ["connection-1"], terminate: [] }),
      sendPing,
    });
    vi.useFakeTimers();
    heartbeat.start();
    try {
      await vi.advanceTimersByTimeAsync(10);
      expect(sendPing).toHaveBeenCalledExactlyOnceWith(ws);
      expect(socket.terminated).toBe(false);
    } finally {
      heartbeat.stop();
      vi.useRealTimers();
    }
  });

  it("terminates sockets rejected by native liveness", async () => {
    const socket = new FakeSocket();
    const ws = asWs(socket);
    bindWebSocketSessionIdentity(ws, { connectionId: "connection-2", leaseId: "lease-2" });
    const heartbeat = new WebSocketHeartbeat({
      intervalMs: 10,
      clients: new Map([[ws, {}]]),
      nativeSweep: async () => ({ ping: [], terminate: ["connection-2"] }),
      sendPing: () => {},
    });
    heartbeat.start();
    try {
      await vi.waitFor(() => expect(socket.terminated).toBe(true));
    } finally {
      heartbeat.stop();
    }
  });

  it("fails closed when the native liveness owner cannot answer", async () => {
    const socket = new FakeSocket();
    const ws = asWs(socket);
    bindWebSocketSessionIdentity(ws, { connectionId: "connection-3", leaseId: "lease-3" });
    const heartbeat = new WebSocketHeartbeat({
      intervalMs: 10,
      clients: new Map([[ws, {}]]),
      nativeSweep: async () => {
        throw new Error("owner gone");
      },
      sendPing: () => {},
    });
    heartbeat.start();
    try {
      await vi.waitFor(() => expect(socket.terminated).toBe(true));
    } finally {
      heartbeat.stop();
    }
  });

  it("ignores an old sweep after stop and restart", async () => {
    const socket = new FakeSocket();
    const ws = asWs(socket);
    bindWebSocketSessionIdentity(ws, { connectionId: "connection-race", leaseId: "lease-race" });
    const pending = new Map<
      number,
      (state: { ping: readonly string[]; terminate: readonly string[] }) => void
    >();
    const generations: number[] = [];
    const sendPing = vi.fn<(socket: WebSocket) => void>();
    const heartbeat = new WebSocketHeartbeat({
      intervalMs: 10,
      clients: new Map([[ws, {}]]),
      nativeSweep: (generation) => {
        generations.push(generation);
        return new Promise((resolve) => pending.set(generation, resolve));
      },
      sendPing,
    });
    vi.useFakeTimers();
    heartbeat.start();
    await vi.advanceTimersByTimeAsync(10);
    heartbeat.stop();
    heartbeat.start();
    try {
      await vi.advanceTimersByTimeAsync(10);
      expect(generations).toHaveLength(2);
      pending.get(generations[1]!)?.({ ping: ["connection-race"], terminate: [] });
      await Promise.resolve();
      pending.get(generations[0]!)?.({ ping: [], terminate: ["connection-race"] });
      await Promise.resolve();
      expect(sendPing).toHaveBeenCalledExactlyOnceWith(ws);
      expect(socket.terminated).toBe(false);
    } finally {
      heartbeat.stop();
      vi.useRealTimers();
    }
  });
});
