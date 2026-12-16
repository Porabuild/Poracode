import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  MAX_TERMINAL_WS_INPUT_CHARS,
  REMOTE_PROTOCOL_VERSION_HEADER,
  REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
} from "@/shared/remote";
import {
  RemoteAccessServer,
  type RemoteAccessServerInfo,
  type RemoteAccessServerOptions,
} from "../RemoteAccessServer.testFixtures";

vi.mock("@/host/db", () => {
  const appState = new Map<string, string>();
  let profileDataGeneration = 0;
  return {
    dbAppendThreadCompletedTurn: vi.fn<(...args: unknown[]) => void>(),
    dbApplyThreadRuntimeEvents: vi.fn<(...args: unknown[]) => void>(),
    dbClaimRemoteCommand: vi.fn<() => { state: "claimed" }>(() => ({ state: "claimed" })),
    dbCompleteRemoteCommand: vi.fn<(...args: unknown[]) => void>(),
    dbFailRemoteCommand: vi.fn<(...args: unknown[]) => void>(),
    dbDeleteThread: vi.fn<(threadId: string) => void>(),
    dbGetProject: vi.fn<(projectId: string) => unknown>(() => null),
    dbGetProjectNotes: vi.fn<(projectId: string) => unknown>(() => null),
    dbGetProjects: vi.fn<() => unknown[]>(() => []),
    dbGetThreadCompletedTurns: vi.fn<() => unknown[]>(() => []),
    dbGetThreadContextUsage: vi.fn<() => null>(() => null),
    dbGetLatestThreadRuntimeAnchorItemId: vi.fn<() => null>(() => null),
    dbGetThreadRuntimeItems: vi.fn<() => unknown[]>(() => []),
    dbGetThreadRuntimeItemsPage: vi.fn<() => { items: unknown[]; nextCursor: number | null }>(
      () => ({ items: [], nextCursor: null }),
    ),
    dbGetThreadRuntimeSummaries: vi.fn<() => Record<string, unknown>>(() => ({})),
    dbGetThreadTerminalScrollback: vi.fn<() => string>(() => ""),
    dbGetThreadTerminalScrollbackRecord: vi.fn<
      () => { transcript: string; outputLength: number } | null
    >(() => null),
    dbGetThread: vi.fn<(threadId: string) => unknown>(() => null),
    dbGetThreads: vi.fn<() => unknown[]>(() => []),
    dbReplaceThreadRuntimeSnapshot: vi.fn<(...args: unknown[]) => void>(),
    dbUpdateProject: vi.fn<(project: unknown) => void>(),
    dbUpsertProject: vi.fn<(project: unknown, sortOrder: number) => void>(),
    dbDeleteProject: vi.fn<(projectId: string) => void>(),
    dbUpsertThread: vi.fn<(thread: unknown, sortOrder: number) => void>(),
    dbGetState: vi.fn<(key: string) => string | null>((key) => appState.get(key) ?? null),
    dbSetState: vi.fn<(key: string, value: string) => void>((key, value) => {
      appState.set(key, value);
    }),
    dbSetProjectNotes: vi.fn<(notes: unknown) => void>(),
    dbTruncateThreadRuntimeAfter: vi.fn<(...args: unknown[]) => void>(),
    dbGetAllUsageEvents: vi.fn<() => unknown[]>(() => []),
    getProfileDataGeneration: vi.fn<() => number>(() => profileDataGeneration),
    bumpProfileDataGeneration: vi.fn<() => void>(() => {
      profileDataGeneration++;
    }),
  };
});

const servers: RemoteAccessServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.dispose()));
});

async function startServer(
  overrides: Partial<RemoteAccessServerOptions> = {},
): Promise<{ server: RemoteAccessServer; info: RemoteAccessServerInfo }> {
  const server = new RemoteAccessServer({
    host: "127.0.0.1",
    port: 0,
    appVersion: "1.0.0-test",
    identity: { desktopId: "desktop-test", label: "Test Desktop" },
    ownsSupervisorPersistence: false,
    truncateThreadRuntime: () => {},
    callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => ({}) as never),
    ...overrides,
  });
  servers.push(server);
  const info = await server.start();
  return { server, info };
}

async function openAuthenticatedWs(
  info: RemoteAccessServerInfo,
  scopes: readonly string[] = ["session:read", "terminal:read", "terminal:operate"],
): Promise<WebSocket> {
  const pairing = new URL(info.pairingUrl);
  const credential = new URLSearchParams(pairing.hash.slice(1)).get("token");
  expect(credential).toBeTruthy();

  const exchange = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grantType: "pairing-token",
      credential,
      scopes,
      client: { label: "ws-terminal-input-test", deviceType: "desktop" },
    }),
  });
  expect(exchange.status).toBe(200);
  const { accessToken } = (await exchange.json()) as { accessToken: string };
  const ticketRes = await fetch(new URL("/api/auth/websocket-ticket", info.httpBaseUrl), {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
    },
  });
  expect(ticketRes.status).toBe(200);
  const { ticket } = (await ticketRes.json()) as { ticket: string };
  const wsUrl = new URL("/ws", info.wsBaseUrl);
  wsUrl.searchParams.set("ticket", ticket);
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return ws;
}

describe("WebSocket terminal-input", () => {
  it("advertises terminalInput v1 capability on the environment descriptor", async () => {
    const { info } = await startServer();
    const res = await fetch(new URL("/.well-known/poracode/environment", info.httpBaseUrl));
    expect(res.status).toBe(200);
    const descriptor = (await res.json()) as {
      capabilities?: { terminalInput?: { versions: number[] } };
    };
    expect(descriptor.capabilities?.terminalInput).toEqual({ versions: [1] });
  });

  it("preserves FIFO order and coalesces queued terminal-input writes while in flight", async () => {
    const firstWrite = Promise.withResolvers<void>();
    const writes: Array<{ threadId: string; data: string }> = [];
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
      async (procedure, payload) => {
        if (procedure === "writeTerminal") {
          const entry = payload as { threadId: string; data: string };
          writes.push(entry);
          if (writes.length === 1) await firstWrite.promise;
        }
        return undefined as never;
      },
    );
    const { info } = await startServer({ callSupervisor });
    const ws = await openAuthenticatedWs(info);
    try {
      ws.send(JSON.stringify({ type: "terminal-input", id: "thread-1", data: "a" }));
      await vi.waitFor(() => expect(writes).toEqual([{ threadId: "thread-1", data: "a" }]));

      ws.send(JSON.stringify({ type: "terminal-input", id: "thread-1", data: "b" }));
      ws.send(JSON.stringify({ type: "terminal-input", id: "thread-1", data: "c\r" }));
      // Wait briefly so both frames arrive at the server before releasing the first write.
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(writes).toHaveLength(1);

      firstWrite.resolve();
      await vi.waitFor(() =>
        expect(writes).toEqual([
          { threadId: "thread-1", data: "a" },
          { threadId: "thread-1", data: "bc\r" },
        ]),
      );
    } finally {
      ws.close();
    }
  });

  it("ignores terminal-input when the session lacks terminal:operate scope", async () => {
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
      async () => undefined as never,
    );
    const { info } = await startServer({ callSupervisor });
    const ws = await openAuthenticatedWs(info, ["session:read", "terminal:read"]);
    try {
      ws.send(JSON.stringify({ type: "terminal-input", id: "thread-1", data: "ls\r" }));
      ws.send(JSON.stringify({ type: "ping", id: "barrier" }));
      await new Promise<void>((resolve) => {
        ws.on("message", (raw) => {
          const parsed = JSON.parse(raw.toString()) as { type?: string; id?: string };
          if (parsed.type === "pong" && parsed.id === "barrier") resolve();
        });
      });
      expect(callSupervisor).not.toHaveBeenCalledWith("writeTerminal", expect.anything());
    } finally {
      ws.close();
    }
  });

  it("drops frames that would exceed the per-terminal pending buffer cap while draining", async () => {
    const firstWrite = Promise.withResolvers<void>();
    const writes: Array<{ threadId: string; data: string }> = [];
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
      async (procedure, payload) => {
        if (procedure === "writeTerminal") {
          const entry = payload as { threadId: string; data: string };
          writes.push(entry);
          if (writes.length === 1) await firstWrite.promise;
        }
        return undefined as never;
      },
    );
    const { info } = await startServer({ callSupervisor });
    const ws = await openAuthenticatedWs(info);
    try {
      ws.send(JSON.stringify({ type: "terminal-input", id: "thread-1", data: "a" }));
      await vi.waitFor(() => expect(writes).toHaveLength(1));

      const full = "x".repeat(MAX_TERMINAL_WS_INPUT_CHARS);
      ws.send(JSON.stringify({ type: "terminal-input", id: "thread-1", data: full }));
      ws.send(JSON.stringify({ type: "terminal-input", id: "thread-1", data: "overflow" }));
      await new Promise((resolve) => setTimeout(resolve, 25));

      firstWrite.resolve();
      await vi.waitFor(() => expect(writes).toHaveLength(2));
      expect(writes[1]!.data).toBe(full);
    } finally {
      ws.close();
    }
  });

  it("discards unsent buffered bytes when the socket closes mid-drain", async () => {
    const firstWrite = Promise.withResolvers<void>();
    const writes: Array<{ threadId: string; data: string }> = [];
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
      async (procedure, payload) => {
        if (procedure === "writeTerminal") {
          const entry = payload as { threadId: string; data: string };
          writes.push(entry);
          if (writes.length === 1) await firstWrite.promise;
        }
        return undefined as never;
      },
    );
    const { info } = await startServer({ callSupervisor });
    const ws = await openAuthenticatedWs(info);
    ws.send(JSON.stringify({ type: "terminal-input", id: "thread-1", data: "a" }));
    await vi.waitFor(() => expect(writes).toHaveLength(1));

    ws.send(JSON.stringify({ type: "terminal-input", id: "thread-1", data: "buffered" }));
    await new Promise((resolve) => setTimeout(resolve, 25));
    const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
    ws.close();
    await closed;

    firstWrite.resolve();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(writes).toEqual([{ threadId: "thread-1", data: "a" }]);
  });

  it("cleans up after a failed supervisor write and accepts subsequent input", async () => {
    let failFirst = true;
    const writes: Array<{ threadId: string; data: string }> = [];
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
      async (procedure, payload) => {
        if (procedure === "writeTerminal") {
          const entry = payload as { threadId: string; data: string };
          if (failFirst) {
            failFirst = false;
            throw new Error("terminal temporarily unavailable");
          }
          writes.push(entry);
        }
        return undefined as never;
      },
    );
    const { info } = await startServer({ callSupervisor });
    const ws = await openAuthenticatedWs(info);
    try {
      ws.send(JSON.stringify({ type: "terminal-input", id: "thread-1", data: "first" }));
      await vi.waitFor(() =>
        expect(callSupervisor).toHaveBeenCalledWith("writeTerminal", {
          threadId: "thread-1",
          data: "first",
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 25));

      ws.send(JSON.stringify({ type: "terminal-input", id: "thread-1", data: "recovered" }));
      await vi.waitFor(() => expect(writes).toEqual([{ threadId: "thread-1", data: "recovered" }]));
    } finally {
      ws.close();
    }
  });
});
