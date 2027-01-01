import type { RouterContext } from "./context";
import { createRemoteEvents } from "./remoteEvents";
import { expect, test } from "bun:test";
import * as S from "./test-support";
import { agentStatusSchema } from "@/shared/contracts";
import { remoteProjectSchema } from "@/shared/remote/protocol/resources";
import type { RemoteDesktopClient } from "@/shared/remote/client";

test("starts SSE with server.connected and closes streams on resync", async () => {
  const { events, value } = S.router();
  const response = await value.handle(new Request("http://poracode.invalid/api/event"));
  const reader = response.body!.getReader();
  const first = await reader.read();
  const data = new TextDecoder().decode(first.value).match(/^data: (.+)$/mu)?.[1];
  expect(JSON.parse(data!).type).toBe("server.connected");
  events.resync();
  expect((await reader.read()).done).toBe(true);
});

test("sends an OpenCode session interrupt to the mapped remote thread", async () => {
  let interruptedThreadID: string | undefined;
  const client = S.promptClient({
    interruptThread: async (threadID: string) => {
      interruptedThreadID = threadID;
    },
  });
  const { value } = S.router(client);
  S.working(value);
  const response = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/interrupt", {
      method: "POST",
    }),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ interrupted: true });
  expect(interruptedThreadID).toBe("thread-1");
});

test("maps usage.spent, context.updated, and persisted occupancy to usage events", async () => {
  const project = remoteProjectSchema.parse({
    id: "project-1",
    name: "project",
    location: { kind: "windows", path: "C:/repo" },
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  const thread = {
    id: "thread-1",
    projectId: "project-1",
    agentKind: "codex",
    presentationMode: "gui",
    config: { model: "gpt-5" },
    title: "Thread",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    archived: false,
  };
  const client = {
    boundedProjectListPage: async () => ({ projects: [project] }),
    boundedThreadListPage: async () => ({ page: { threads: [thread] } }),
    threadRuntimeItemsPage: async () => ({ items: [], nextCursor: null }),
    threadCompletedTurns: async () => [],
    threadContextUsage: async () => ({ usedTokens: 42_000, maxTokens: 200_000 }),
  } as unknown as RemoteDesktopClient;
  const { value } = S.router(client);
  const stream = await value.handle(new Request("http://poracode.invalid/api/event"));
  const reader = stream.body!.getReader();
  const decoder = new TextDecoder();
  const queue: Array<{ type: string; data: Record<string, unknown> }> = [];
  const readEvent = async (timeoutMs = 4_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const queued = queue.shift();
      if (queued) return queued;
      const chunk = await Promise.race([
        reader.read(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 300)),
      ]);
      if (!chunk || chunk.done) break;
      for (const line of decoder.decode(chunk.value).matchAll(/^data: (.+)$/gmu)) {
        queue.push(JSON.parse(line[1]!));
      }
    }
    return queue.shift() ?? null;
  };
  expect((await readEvent())?.type).toBe("server.connected");

  // On-load: persisted context occupancy emits session.usage.updated.
  await value.handle(new Request("http://poracode.invalid/api/session/ses_thread-1/message"));
  const loaded = await readEvent();
  expect(loaded?.type).toBe("session.usage.updated");
  expect(loaded?.data).toMatchObject({
    sessionID: "ses_thread-1",
    cost: 0,
    tokens: { input: 42_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  });

  // Crew helper usage forwarded into the thread never reaches the lead's usage line.
  value.handleRemoteEvent({
    type: "thread-runtime-event",
    threadId: "thread-1",
    event: {
      type: "usage.spent",
      threadId: "thread-1",
      usage: {
        counterKind: "cumulative",
        counter: 9_000,
        scopeId: "helper-session",
        epoch: 0,
        sampleId: "helper-sample",
        tokens: { input: 8_000, output: 1_000, cacheRead: 0, cacheWrite: 0 },
        cost: { amount: 9, currency: "USD" },
        helper: { agentKind: "codex", crewRoleId: "builder" },
      },
    },
  });

  // usage.spent maps canonical categories to the OpenCode token buckets.
  value.handleRemoteEvent({
    type: "thread-runtime-event",
    threadId: "thread-1",
    event: {
      type: "usage.spent",
      threadId: "thread-1",
      usage: {
        counterKind: "cumulative",
        counter: 1,
        scopeId: "thread-1",
        epoch: 0,
        sampleId: "sample-1",
        tokens: { input: 100, output: 50, cacheRead: 20, cacheWrite: 5 },
        cost: { amount: 1.5, currency: "USD" },
      },
    },
  });
  const spent = await readEvent();
  expect(spent?.type).toBe("session.usage.updated");
  expect(spent?.data).toMatchObject({
    sessionID: "ses_thread-1",
    cost: 1.5,
    tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 20, write: 5 } },
  });

  // context.updated carries window occupancy and keeps the last spend.
  value.handleRemoteEvent({
    type: "thread-runtime-event",
    threadId: "thread-1",
    event: {
      type: "context.updated",
      threadId: "thread-1",
      usage: { usedTokens: 9_000, maxTokens: 200_000 },
    },
  });
  const context = await readEvent();
  expect(context?.type).toBe("session.usage.updated");
  expect(context?.data).toMatchObject({
    sessionID: "ses_thread-1",
    cost: 1.5,
    tokens: { input: 9_000 },
  });
});

test("agent-status changes emit list-refresh events, never resync", async () => {
  const { events, value } = S.router(S.promptClient());
  const emitted: string[] = [];
  const emit = events.emit.bind(events);
  const resync = events.resync.bind(events);
  events.emit = ((event: unknown) => {
    emitted.push(String((event as { type?: string })?.type));
    return emit(event as never);
  }) as never;
  events.resync = (() => {
    emitted.push("resync");
    return resync();
  }) as never;
  value.handleRemoteEvent({
    type: "windows-agent-statuses",
    statuses: [
      agentStatusSchema.parse({
        kind: "codex",
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: {
          presentationMode: "gui",
          presentationModes: ["gui"],
          models: [],
          modes: ["agent"],
        },
      }),
    ],
  });
  expect(emitted).toEqual(
    expect.arrayContaining([
      "agent.updated",
      "provider.updated",
      "model.updated",
      "integration.updated",
    ]),
  );
  expect(emitted).not.toContain("resync");
});

test("a duplicate turn.started emits one session.execution.started", async () => {
  const { events, value } = S.router(S.promptClient());
  const emitted: unknown[] = [];
  const emit = events.emit.bind(events);
  events.emit = ((event: unknown) => {
    emitted.push(event);
    return emit(event as never);
  }) as never;
  S.working(value);
  value.handleRemoteEvent({
    type: "thread-runtime-event",
    threadId: "thread-1",
    event: { type: "turn.started", threadId: "thread-1", turnId: "turn-1" },
  });
  value.handleRemoteEvent({
    type: "thread-runtime-event",
    threadId: "thread-1",
    event: { type: "turn.started", threadId: "thread-1", turnId: "turn-2" },
  });
  expect(
    emitted.filter((e) => (e as { type?: string }).type === "session.execution.started"),
  ).toHaveLength(1);
});

test("refreshing a thread on a later page renames it without a false deletion", async () => {
  let title = "Before";
  let inventories = 0;
  let pages = 0;
  const { events, value } = S.router(
    S.promptClient({
      boundedProjectListPage: async () => {
        inventories++;
        return { projects: [S.forkProject()] };
      },
      boundedThreadListPage: async ({ cursor }: { cursor?: string }) => {
        pages++;
        return {
          negotiation: "bounded",
          page: cursor
            ? {
                reads: "bounded-v1",
                nextCursor: null,
                threads: [S.forkThread({ id: "older", title })],
              }
            : { reads: "bounded-v1", threads: [S.forkThread()], nextCursor: "c1" },
        };
      },
    }),
  );
  await value.handle(new Request("http://poracode.invalid/api/session/ses_older"));
  const reader = events.subscribe().body!.getReader();
  try {
    await reader.read();
    const initialPages = pages;
    const initialInventories = inventories;
    title = "After";
    value.handleRemoteEvent({ type: "remote-threads-changed", threadIds: ["older"] });
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("session.renamed");
    expect(pages).toBe(initialPages + 2);
    expect(inventories).toBe(initialInventories + 1);
    value.handleRemoteEvent({
      type: "remote-threads-changed",
      threadIds: ["older"],
      deleted: true,
    });
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("session.deleted");
    expect(pages).toBe(initialPages + 2);
    expect(inventories).toBe(initialInventories + 1);
  } finally {
    events.dispose();
  }
});

test("a truncated catalog never implies deletion, but a subsequent explicit deletion evicts the row", async () => {
  let scanning = false;
  let calls = 0;
  let projects = 0;
  const { events, value } = S.router(
    S.promptClient({
      boundedProjectListPage: async () => {
        projects++;
        return { projects: [S.forkProject()] };
      },
      boundedThreadListPage: async () => {
        calls++;
        return {
          negotiation: "bounded",
          page: {
            reads: "bounded-v1",
            threads: scanning ? [] : [S.forkThread()],
            nextCursor: scanning ? String(calls) : null,
          },
        };
      },
    }),
  );
  const url = "http://poracode.invalid/api/session/ses_thread-1";
  await value.handle(new Request(url));
  const reader = events.subscribe().body!.getReader();
  try {
    await reader.read();
    const start = projects;
    scanning = true;
    calls = 0;
    const change = { type: "remote-threads-changed", threadIds: ["thread-1"] };
    value.handleRemoteEvent(change);
    value.handleRemoteEvent({ ...change, deleted: true });
    const event = await reader.read();
    expect(new TextDecoder().decode(event.value)).toContain("session.deleted");
    expect(calls).toBe(10);
    expect(projects).toBe(start + 1);
    scanning = false;
    value.handleRemoteEvent(change);
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("session.created");
    expect(projects).toBe(start + 1);
  } finally {
    events.dispose();
  }
});

test("failed refresh metadata cannot restore a deleted thread or prevent eviction", async () => {
  const thread = S.forkThread();
  const threadCache = new Map([[thread.id, thread]]);
  const page = Promise.withResolvers<void>();
  const ctx = {
    threadCache,
    input: { events: { resync: () => {} } },
    async findThreadsById() {
      await page.promise;
      threadCache.set(thread.id, thread);
      return { matches: new Map([[thread.id, thread]]), exhausted: true };
    },
    async projectInventory() {
      throw new Error("offline");
    },
    async statusListNow() {
      throw new Error("unavailable");
    },
  } as unknown as RouterContext;
  const { refreshChangedThreads } = createRemoteEvents(ctx);
  const refresh = refreshChangedThreads([thread.id]).catch(async () => {
    await expect(refreshChangedThreads([thread.id], true)).rejects.toThrow("unavailable");
  });
  await Bun.sleep(0);
  page.resolve();
  await refresh;
  expect(threadCache.has(thread.id)).toBe(false);
});
