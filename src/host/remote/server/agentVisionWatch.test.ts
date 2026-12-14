import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { dbGetThread } from "@/host/db/projectsThreads.testFixtures";
import type { AgentVision } from "@/shared/agentVision";
import type { AuthenticatedRemoteSession } from "../auth";
import type { RemoteServerContext } from "./context";
import { watchAgentVision } from "./agentVisionWatch";

const mockDbGetThread = vi.hoisted(() => vi.fn<() => { id: string }>(() => ({ id: "thread" })));

vi.mock("@/host/db/asyncReads", () => ({
  readDatabaseAsync: async (_op: string, [id]: string[]) => dbGetThread(id!),
}));
vi.mock("@/host/db", () => ({
  dbGetThread: mockDbGetThread,
}));
vi.mock("@/host/db/projectsThreads.testFixtures", () => ({
  dbGetThread: mockDbGetThread,
}));
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

function fixture() {
  const socket = { readyState: WebSocket.OPEN, bufferedAmount: 0 } as WebSocket;
  const scopes: AuthenticatedRemoteSession["scopes"][number][] = ["session:read"];
  const session = {
    scopes,
    expiresAtMs: Date.now() + 10000,
  } as unknown as AuthenticatedRemoteSession;
  const read = vi.fn<() => Promise<AgentVision | null>>(async () => null);
  const send = vi.fn<RemoteServerContext["sendRaw"]>();
  const ctx = {
    stopping: false,
    clients: new Map([[socket, session]]),
    auth: { accessSessionExpiresAtMs: () => session.expiresAtMs },
    options: { readAgentVision: read },
    runIngressWork: (operation: () => unknown) => Promise.resolve(operation()),
    sendRaw: send,
  } as unknown as RemoteServerContext;
  return { socket, session, scopes, read, send, ctx };
}

describe("Agent Vision watch lifecycle", () => {
  it("rejects missing permission and drops a frame if the connection is revoked during capture", async () => {
    vi.useFakeTimers();
    const { socket, session, scopes, read, send, ctx } = fixture();
    scopes.length = 0;
    watchAgentVision(ctx, socket, session, "thread", "watch")();
    expect(read).not.toHaveBeenCalled();
    scopes.push("session:read");
    const pending = Promise.withResolvers<AgentVision | null>();
    read.mockReturnValue(pending.promise);
    const stop = watchAgentVision(ctx, socket, session, "thread", "watch");
    await vi.advanceTimersByTimeAsync(0);
    ctx.clients.delete(socket);
    pending.resolve(null);
    await vi.advanceTimersByTimeAsync(1000);
    expect(send).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
    stop();
  });

  it("cancels a pending native membership check before starting capture", async () => {
    vi.useFakeTimers();
    const { socket, session, ctx, read } = fixture();
    watchAgentVision(ctx, socket, session, "thread", "watch")();
    await vi.advanceTimersByTimeAsync(100);
    expect(read).not.toHaveBeenCalled();
  });

  it("skips congested sockets before and after capture without queuing frames", async () => {
    vi.useFakeTimers();
    const { socket, session, read, send, ctx } = fixture();
    Object.defineProperty(socket, "bufferedAmount", { value: 2000000, writable: true });
    const stop = watchAgentVision(ctx, socket, session, "thread", "watch");
    await vi.advanceTimersByTimeAsync(67);
    expect(read).not.toHaveBeenCalled();
    const pending = Promise.withResolvers<AgentVision | null>();
    read.mockReturnValue(pending.promise);
    Object.defineProperty(socket, "bufferedAmount", { value: 0 });
    await vi.advanceTimersByTimeAsync(67);
    Object.defineProperty(socket, "bufferedAmount", { value: 2000000 });
    pending.resolve(null);
    await vi.advanceTimersByTimeAsync(67);
    expect(send).not.toHaveBeenCalled();
    stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(dbGetThread).toHaveBeenCalledWith("thread");
  });
});
