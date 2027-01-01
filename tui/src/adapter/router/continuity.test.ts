import { OpenCode, isSessionNotFoundError, type OpenCodeEvent } from "@opencode/client";
import { createData, type CreateDataInput } from "@opencode/client/solid";
import { createRoot } from "solid-js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, onTestFinished, test } from "bun:test";
import { RemoteClientError } from "@/shared/remote/clientErrors";
import { permissionPresentation } from "../../../opencode/packages/tui/src/util/permission";
import * as S from "./test-support";

const api = "http://poracode.invalid/api";
const session = "/session/ses_thread-1";
const clientFor = (router: ReturnType<typeof S.router>["value"]) =>
  OpenCode.make({
    baseUrl: "http://poracode.invalid/",
    fetch: ((request: RequestInfo | URL, init?: RequestInit) =>
      router.handle(new Request(request, init))) as typeof fetch,
  });
const get = (path: string) => new Request(api + path);
const post = (path: string, body: unknown) =>
  new Request(api + path, { method: "POST", body: JSON.stringify(body) });
const active = S.forkThread({
  status: "working",
  worktreePath: "C:/linked",
  config: { model: "m1", effort: "low" },
});
const list = async () => ({ page: { threads: [active] } });

test("active snapshots, selected effort and linked checkout agree across session, branch and diff", async () => {
  const paths: unknown[] = [];
  const { value } = S.router(
    S.promptClient({
      boundedThreadListPage: list,
      callRemoteProcedure: async (name: string, input: unknown) => {
        paths.push(input);
        return name === "getGitDiff" ? { diff: "" } : {};
      },
    }),
  );
  expect(await (await value.handle(get(session))).json()).toMatchObject({
    data: { model: { variant: "low" }, location: { directory: "C:/linked" } },
  });
  expect(await clientFor(value).session.active()).toEqual({
    "ses_thread-1": { type: "running" },
  });
  for (const path of ["/vcs", "/vcs/diff", "/vcs/status", "/vcs/branch"])
    await value.handle(get(path + "?location[directory]=C%3A%2Flinked"));
  expect(paths).toHaveLength(4);
  for (const input of paths)
    expect(input).toMatchObject({ projectLocation: { path: "C:/linked" } });
});

test("approval details reach the same presentation live and after reload", async () => {
  const payload = {
    summary: "Read for QA",
    details: {
      toolName: "command_execution",
      displayName: "Run",
      input: { command: "cat example.md", cwd: "C:/linked" },
    },
  };
  const request = { requestType: "command_execution_approval", requestId: "req", payload };
  const { value, events } = S.router(
    S.promptClient({
      threadRuntimeItemsPage: async () => ({
        items: [
          {
            id: "pending_request:req",
            type: "pending_request",
            state: "started",
            payload: request,
            streams: {},
          },
        ],
      }),
    }),
  );
  const approvals: Parameters<typeof permissionPresentation>[0][] = [];
  events.emit = (event) => {
    if (event.type === "permission.asked") approvals.push(event.data);
  };
  value.handleRemoteEvent({
    type: "thread-runtime-event",
    threadId: "thread-1",
    event: { type: "request.opened", threadId: "thread-1", ...request },
  });
  const result = await clientFor(value).permission.list({ sessionID: "ses_thread-1" });
  approvals.push(...result);
  expect(approvals).toHaveLength(2);
  for (const approval of approvals) {
    const view = permissionPresentation(approval);
    for (const detail of ["cat example.md", "C:/linked", "Read for QA"])
      expect(view.lines.join("\n")).toContain(detail);
  }
});

test("long Unicode text survives history, export and mid-turn rejoin", async () => {
  const text = Array.from({ length: 5201 }, (_, i) => `ROW ${i + 1} | 界 é 🧪 sample\n`).join("");
  const items = [
    { id: "a", type: "assistant_message", state: "started", streams: { assistant_text: text } },
  ];
  const { value, events } = S.router(
    S.promptClient({
      boundedThreadListPage: list,
      threadRuntimeItemsPage: async () => ({ items, nextCursor: null }),
    }),
  );
  const emitted: unknown[] = [];
  events.emit = (event) => {
    emitted.push(event);
  };
  const history = (await (await value.handle(get(session + "/message"))).json()) as {
    data: unknown[];
  };
  const row = { id: "msg_a", content: [{ type: "text", text }] };
  expect(history.data).toContainEqual(expect.objectContaining(row));
  expect((await value.exportSession("ses_thread-1")).messages).toContainEqual(
    expect.objectContaining(row),
  );
  const threadId = "thread-1";
  value.handleRemoteEvent({
    type: "thread-runtime-events",
    threadId,
    events: [
      { type: "content.delta", threadId, itemId: "a", stream: "assistant_text", delta: "last" },
      { type: "item.completed", threadId, itemId: "a" },
      { type: "turn.completed", threadId, turnId: "turn", state: "completed" },
    ],
  });
  expect(emitted).toContainEqual(
    expect.objectContaining({
      type: "session.text.delta",
      data: expect.objectContaining({ delta: "last" }),
    }),
  );
  expect(emitted).toContainEqual(
    expect.objectContaining({
      type: "session.text.ended",
      data: expect.objectContaining({ text: text + "last" }),
    }),
  );
});

test("failed host cancellation leaves the real queue item available for retry", async () => {
  const item = { id: "host", prompt: "later", stagedAt: 2 };
  const home = await mkdtemp(join(tmpdir(), "queue-retry-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const { value } = S.router(
    S.promptClient({
      callRemoteProcedure: async (name: string) => {
        if (name === "getThreadFollowUpQueue") return { items: [item] };
        throw new RemoteClientError("Queue changed", 409, "conflict");
      },
    }),
    home,
  );
  const url = session + "/inbox";
  await value.handle(get(url));
  const response = await value.handle(new Request(api + url + "/host", { method: "DELETE" }));
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ message: "Queue changed" });
  expect(await (await value.handle(get(url))).json()).toMatchObject({ data: [{ id: "host" }] });
  const client = clientFor(value);
  await expect(
    client.session.inbox.cancel({ sessionID: "ses_thread-1", inboxID: "host" }),
  ).rejects.toThrow("Queue changed");
});

test("advertises only supported terminal features and answers the upstream goal probe", async () => {
  const { value } = S.router();
  expect(await (await value.handle(get("/info"))).json()).toMatchObject({
    capabilities: { persistentPty: false },
  });
  expect(
    await (
      await value.handle(post("/rpc/opencode.goal/get", { input: { sessionID: "ses_thread-1" } }))
    ).json(),
  ).toEqual({ output: null });
});

test("the Solid inbox only offers the host ID for undo and renders a delivered steer once", async () => {
  const home = await mkdtemp(join(tmpdir(), "followup-"));
  const sessionID = "ses_thread-1",
    threadId = "thread-1";
  const removed: unknown[] = [];
  const { value, events } = S.router(
    S.promptClient({
      callRemoteProcedure: async (name: string, input: unknown) => {
        if (name === "removeQueuedThreadFollowUp") removed.push(input);
        if (name === "queueThreadFollowUp")
          value.handleRemoteEvent({
            type: "thread-follow-up-queue",
            threadId,
            queue: { items: [{ id: "actual", prompt: "later", stagedAt: 2 }] },
          });
      },
    }),
    home,
  );
  const client = clientFor(value);
  const root = createRoot((close) => {
    const event: CreateDataInput["event"] = {
      on: () => () => {},
      listen: (handler) => {
        events.emit = (details) => handler({ name: details.type, details });
        return () => {};
      },
    };
    return { close, store: createData({ event, api: () => client, directory: "C:/repo" }) };
  });
  try {
    S.working(value);
    const data = root.store.session;
    const pending = data.prompt({ sessionID, text: "later", delivery: "queue" });
    expect(data.input.list(sessionID)).toEqual([]);
    expect((await pending).delivery).toBe("queue");
    expect(data.input.list(sessionID)).toEqual(["actual"]);
    await client.session.inbox.cancel({ sessionID, inboxID: "actual" });
    expect(removed).toEqual([{ threadId, id: "actual" }]);
    expect(data.input.list(sessionID)).toEqual([]);
    await data.prompt({ sessionID, text: "steer", delivery: "steer" });
    value.handleRemoteEvent({
      type: "thread-pending-steer",
      threadId,
      pending: { id: "staged", prompt: "steer", stagedAt: 3 },
    });
    value.handleRemoteEvent({ type: "thread-pending-steer", threadId, pending: null });
    value.handleRemoteEvent({
      type: "thread-runtime-event",
      threadId,
      event: {
        type: "item.started",
        threadId,
        itemId: "delivered",
        itemType: "user_message",
        payload: { content: [{ kind: "text", text: "steer" }] },
      },
    });
    expect(data.message.list(sessionID).map((item) => ({ ...item }))).toMatchObject([
      { type: "user", text: "steer", id: "msg_delivered" },
    ]);
  } finally {
    root.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("an empty stream on reattach accepts the first token and a reconnect drops stale activity", async () => {
  let thread = active;
  const { value, events } = S.router(
    S.promptClient({
      boundedThreadListPage: async () => ({ page: { threads: [thread] } }),
      threadRuntimeItemsPage: async () => ({
        items: [{ id: "empty", type: "assistant_message", state: "started", streams: {} }],
        nextCursor: null,
      }),
    }),
  );
  const received: unknown[] = [];
  events.emit = (event) => {
    received.push(event);
  };
  S.working(value);
  await value.handle(get(session + "/message"));
  value.handleRemoteEvent({
    type: "thread-runtime-event",
    threadId: "thread-1",
    event: {
      type: "content.delta",
      threadId: "thread-1",
      itemId: "empty",
      stream: "assistant_text",
      delta: "first",
    },
  });
  expect(received).toContainEqual(
    expect.objectContaining({
      type: "session.text.ended",
      data: expect.objectContaining({ text: "first" }),
    }),
  );
  thread = S.forkThread({ status: "idle" });
  value.reconnect();
  expect(await clientFor(value).session.active()).toEqual({});
});

test("cold pickers read the host and separate active from archived GUI threads", async () => {
  const { value } = S.router(
    S.promptClient({
      boundedThreadListPage: async () => ({
        page: { threads: [active, S.forkThread({ id: "old", archived: true })] },
      }),
    }),
  );
  expect((await value.pickerThreads(false)).map((item) => item.id)).toEqual(["thread-1"]);
  expect((await value.pickerThreads(true)).map((item) => item.id)).toEqual(["old"]);
});

test("long prompts are sent intact, including the first and last Unicode grapheme", async () => {
  const home = await mkdtemp(join(tmpdir(), "prompt-long-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const text = "🧪 first\n" + "界 é 🧪 sample\n".repeat(6500) + "last 🧪";
  let sent = "";
  const { value } = S.router(
    S.promptClient({
      sendThreadInput: async (input: { prompt: string }) => {
        sent = input.prompt;
      },
    }),
    home,
  );
  const result = await value.handle(post(session + "/prompt", { text }));
  expect(result.status).toBe(200);
  expect(sent).toBe(text);
});

for (const request of [
  {
    requestType: "command_execution_approval",
    payload: { summary: "Review", details: { input: { cwd: "/repo", command: "ls" } } },
  },
  { requestType: "tool_user_input", payload: { ...S.elicitationPayload, summary: "Fallback" } },
]) {
  test(`restored ${request.requestType} matches live, dismisses on remote resolve and rejects stale replies`, async () => {
    const threadId = "thread-1",
      sessionID = "ses_thread-1",
      requestId = "r";
    const { value, events } = S.router(
      S.promptClient({
        threadRuntimeItemsPage: async () => ({
          items: [
            {
              id: "pending_request:r",
              type: "pending_request",
              state: "started",
              streams: {},
              payload: { requestId, ...request },
            },
          ],
        }),
      }),
    );
    const seen: OpenCodeEvent[] = [];
    events.emit = (e) => {
      seen.push(e);
    };
    const send = (event: object) =>
      value.handleRemoteEvent({
        type: "thread-runtime-event",
        threadId,
        event: { threadId, requestId, ...event },
      });
    send({ type: "request.opened", ...request });
    const live = seen.find((e) => e.type === "permission.asked");
    expect(live).toBeDefined();
    value.reconnect();
    const [restored] = await clientFor(value).permission.list({ sessionID });
    expect(restored).toEqual(live!.data);
    send({ type: "request.resolved", outcome: "declined" });
    expect(seen.at(-1)).toMatchObject({
      type: "permission.replied",
      data: { sessionID, requestID: restored.id, reply: "reject" },
    });
    const stale = await value.handle(
      post(session + "/permission/" + restored.id + "/reply", { decision: "once" }),
    );
    expect(stale.status).toBe(404);
    expect(await stale.json()).toMatchObject({
      _tag: "PermissionNotFoundError",
      requestID: restored.id,
      error: { code: "not_found" },
    });
  });
}

test("permission presentation formats the directory and bounds non-command input", () => {
  const view = (input: unknown) =>
    permissionPresentation(
      {
        action: "tool",
        resources: [],
        metadata: { requestType: "tool", summary: "Review", details: { input } },
      },
      (path) => "mapped" + path,
    ).lines;
  expect(view({ cwd: "/repo", command: "ls" })).toContain("Directory: mapped/repo");
  for (const input of [null, {}]) expect(view(input)).toEqual(["Review"]);
  const large = view({ data: "a".repeat(10000) })[1];
  expect(large.length).toBeLessThan(5000);
  expect(large.endsWith("…")).toBe(true);
});

test("unknown directories and unregistered foreign worktrees never select an arbitrary checkout", async () => {
  const paths: unknown[] = [];
  const { value } = S.router(
    S.promptClient({
      boundedThreadListPage: async () => ({
        page: {
          threads: [
            active,
            S.forkThread({
              id: "other",
              projectId: "unregistered",
              worktreePath: "/foreign-linked",
            }),
          ],
        },
      }),
      callRemoteProcedure: async (_name: string, input: unknown) => {
        paths.push(input);
        return { diff: "" };
      },
    }),
  );
  await value.handle(get(session));
  for (const dir of ["/outside", "/foreign-linked"])
    await value.handle(get("/vcs/diff?location[directory]=" + encodeURIComponent(dir)));
  expect(paths).toHaveLength(2);
  for (const input of paths)
    expect(input).toMatchObject({ projectLocation: S.promptFixture.project.location });
});

for (const status of [404, 503])
  test(`session lookup ${status} dismisses a tab only for a confirmed missing session`, async () => {
    const { value } = S.router(
      S.promptClient({
        boundedThreadListPage: async () => {
          if (status === 503) throw new RemoteClientError("Unavailable", 503, "offline");
          return { page: { threads: [] } };
        },
      }),
    );
    const error = await clientFor(value)
      .session.get({ sessionID: "ses_thread-1" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(isSessionNotFoundError(error)).toBe(status === 404);
  });

for (const status of [409, 503])
  test(`queue preserves host failure ${status}`, async () => {
    const { value } = S.router(
      S.promptClient({
        callRemoteProcedure: async () => {
          throw new RemoteClientError("Queue failed", status, "queue_error");
        },
      }),
    );
    S.working(value);
    const failed = await value.handle(
      post(session + "/prompt", { text: "later", delivery: "queue" }),
    );
    expect(failed.status).toBe(status);
    expect(await failed.json()).toMatchObject({
      message: "Queue failed",
      error: { code: "queue_error" },
    });
  });

async function liveStore(router: ReturnType<typeof S.router>) {
  const client = clientFor(router.value);
  const received: OpenCodeEvent[] = [];
  const deltaDelivered = Promise.withResolvers<void>();
  const root = createRoot((close) => {
    const event: CreateDataInput["event"] = {
      on: () => () => {},
      listen: (handler) => {
        router.events.emit = (details) => {
          received.push(details);
          handler({ name: details.type, details });
          if (details.type === "session.text.delta") deltaDelivered.resolve();
        };
        return () => {};
      },
    };
    return { close, store: createData({ event, api: () => client, directory: "C:/repo" }) };
  });
  onTestFinished(root.close);
  const sessionID = "ses_thread-1";
  const data = root.store.session;
  data.remember(await client.session.get({ sessionID }));
  return {
    received,
    deltaDelivered: deltaDelivered.promise,
    sync: () => data.message.sync(sessionID),
    status: () => data.status(sessionID),
    idleRows: () =>
      data.message
        .list(sessionID)
        .filter((row) => row.type === "idle")
        .map((row) => row.id),
    resync: () => {
      data.message.invalidate(sessionID);
      return data.message.sync(sessionID);
    },
    rows: () =>
      data.message
        .list(sessionID)
        .filter((row) => row.type === "assistant")
        .map((row) => ({
          id: row.id,
          parts: row.content.map((part) =>
            part.type === "text" || part.type === "reasoning" ? part.text : part.type,
          ),
        })),
    emit: (...events: object[]) =>
      router.value.handleRemoteEvent({
        type: "thread-runtime-events",
        threadId: "thread-1",
        events: events.map((event) => ({ ...event, threadId: "thread-1" })),
      }),
  };
}

for (const summary of ["", "prefix "])
  test(`rejoined reasoning with summary '${summary}' accepts live deltas and snapshots until completion`, async () => {
    const router = S.router(
      S.promptClient({
        boundedThreadListPage: list,
        threadRuntimeItemsPage: async () => ({
          items: [
            {
              id: "r",
              type: "reasoning",
              state: "started",
              streams: { reasoning_text: "" },
              payload: { summary },
            },
          ],
          nextCursor: null,
        }),
      }),
    );
    const store = await liveStore(router);
    await store.sync();
    if (!summary) expect(store.rows()).toEqual([]);
    const delta = { type: "content.delta", itemId: "r", stream: "reasoning_text" };
    store.emit({ ...delta, delta: "one" });
    expect(store.rows()).toEqual([{ id: "msg_r", parts: [summary + "one"] }]);
    store.emit({ ...delta, delta: "replacement", replace: true }, { ...delta, delta: " two" });
    expect(store.rows()).toEqual([{ id: "msg_r", parts: ["replacement two"] }]);
    expect(store.received.some((e) => e.type === "session.reasoning.ended")).toBe(false);
    store.emit({ type: "turn.completed", turnId: "turn", state: "completed" });
    expect(store.received.find((e) => e.type === "session.reasoning.ended")).toMatchObject({
      data: { text: "replacement two" },
    });
  });

test("in-flight history anchors later starts to one assistant and deduplicates replayed starts", async () => {
  const reading = Promise.withResolvers<void>(),
    ready = Promise.withResolvers<void>();
  const router = S.router(
    S.promptClient({
      boundedThreadListPage: list,
      threadRuntimeItemsPage: async () => {
        reading.resolve();
        await ready.promise;
        return {
          items: [
            {
              id: "first",
              type: "assistant_message",
              state: "started",
              streams: { assistant_text: "prefix" },
            },
          ],
          nextCursor: null,
        };
      },
    }),
  );
  const store = await liveStore(router);
  const synced = store.sync();
  await reading.promise;
  const start = { type: "item.started", itemType: "assistant_message" };
  store.emit(
    { ...start, itemId: "first" },
    { type: "content.delta", itemId: "first", stream: "assistant_text", delta: "prefix" },
    { ...start, itemId: "second" },
    { type: "content.delta", itemId: "second", stream: "assistant_text", delta: "next" },
  );
  ready.resolve();
  await synced;
  await store.deltaDelivered;
  expect(store.rows()).toEqual([{ id: "msg_first", parts: ["prefix", "next"] }]);
  expect(store.received.filter((e) => e.type === "session.text.started")).toHaveLength(1);
});

for (const status of ["working", "idle"])
  test(`history uses the latest ${status} status when the page arrives`, async () => {
    const reading = Promise.withResolvers<void>(),
      ready = Promise.withResolvers<void>();
    const initial = status === "working" ? "idle" : "working";
    const thread = S.forkThread({ status: initial, lastTurnEndedAt: "2026-01-02T00:00:00Z" });
    const router = S.router(
      S.promptClient({
        boundedThreadListPage: async () => ({ page: { threads: [thread] } }),
        threadRuntimeItemsPage: async () => {
          reading.resolve();
          await ready.promise;
          return {
            items: [
              {
                id: "first",
                type: "assistant_message",
                state: "started",
                streams: { assistant_text: "prefix" },
              },
              {
                id: "tool",
                type: "command_execution",
                state: "started",
                streams: {},
                payload: { command: "ls", status: "running" },
              },
            ],
            nextCursor: null,
          };
        },
      }),
    );
    const pending = clientFor(router.value).message.list({ sessionID: "ses_thread-1" });
    await reading.promise;
    router.value.handleRemoteEvent({ type: "thread-state", threadId: "thread-1", status });
    ready.resolve();
    const { data } = await pending;
    const row = data.find((r) => r.type === "assistant")!;
    expect(row.time.completed === undefined).toBe(status === "working");
    expect(row.content.find((p) => p.type === "tool")?.state.status === "running").toBe(
      status === "working",
    );
  });

test("a reconnect read replaces a mismatched provisional run with the persisted step and ordinals", async () => {
  const router = S.router(
    S.promptClient({
      boundedThreadListPage: list,
      threadRuntimeItemsPage: async () => ({
        items: [
          {
            id: "anchor",
            type: "assistant_message",
            state: "completed",
            streams: { assistant_text: "one" },
          },
          {
            id: "tail",
            type: "assistant_message",
            state: "started",
            streams: { assistant_text: "two" },
          },
        ],
        nextCursor: null,
      }),
    }),
  );
  router.value.reconnect();
  const store = await liveStore(router);
  store.emit({ type: "item.started", itemId: "tail", itemType: "assistant_message" });
  await store.sync();
  store.emit({ type: "content.delta", itemId: "tail", stream: "assistant_text", delta: "!" });
  expect(store.rows()).toEqual([{ id: "msg_anchor", parts: ["one", "two!"] }]);
});

const anchor = {
  id: "anchor",
  type: "assistant_message",
  state: "completed",
  streams: { assistant_text: "prefix" },
};
const blank = { id: "r_tail", type: "reasoning", state: "started", streams: {} };
for (const scenario of ["first", "tail", "mid-turn"]) {
  test(`sync restores a previously seen empty reasoning part (${scenario})`, async () => {
    let items = scenario === "first" ? [blank] : [anchor, blank];
    const router = S.router(
      S.promptClient({
        boundedThreadListPage: list,
        threadRuntimeItemsPage: async () => ({ items, nextCursor: null }),
      }),
    );
    router.value.reconnect();
    const store = await liveStore(router);
    if (scenario === "mid-turn") {
      items = [anchor];
      await store.sync();
      items = [anchor, blank];
    }
    store.emit({ type: "item.started", itemId: blank.id, itemType: blank.type });
    await store.resync();
    expect(store.rows()).toEqual(
      scenario === "first" ? [] : [{ id: "msg_anchor", parts: ["prefix"] }],
    );
    const delta = { type: "content.delta", itemId: blank.id, stream: "reasoning_text" };
    store.emit({ ...delta, delta: "live" });
    store.emit({ ...delta, delta: " now" });
    expect(store.rows()).toEqual(
      scenario === "first"
        ? [{ id: "msg_r_tail", parts: ["live now"] }]
        : [{ id: "msg_anchor", parts: ["prefix", "live now"] }],
    );
  });
}

for (const nextTurn of [false, true]) {
  test(
    nextTurn
      ? "an older completion cannot close the queued turn loaded by history"
      : "completion during a read does not replay a second assistant row",
    async () => {
      const reading = Promise.withResolvers<void>(),
        ready = Promise.withResolvers<void>();
      const router = S.router(
        S.promptClient({
          boundedThreadListPage: async () => ({
            page: { threads: [{ ...active, lastTurnEndedAt: "2026-01-02T00:00:00Z" }] },
          }),
          threadRuntimeItemsPage: async () => {
            reading.resolve();
            await ready.promise;
            return {
              items: [
                anchor,
                ...(nextTurn
                  ? [
                      {
                        id: "u2",
                        type: "user_message",
                        state: "completed",
                        payload: { content: [{ kind: "text", text: "next" }] },
                        streams: {},
                      },
                    ]
                  : []),
                {
                  id: "a2",
                  type: "assistant_message",
                  state: nextTurn ? "started" : "completed",
                  streams: { assistant_text: "two" },
                },
              ],
              nextCursor: null,
            };
          },
        }),
      );
      const store = await liveStore(router);
      store.emit({ type: "turn.started", turnId: "t1" });
      const syncing = store.sync();
      await reading.promise;
      const complete = { type: "turn.completed", turnId: "t1", state: "completed" };
      if (nextTurn)
        store.emit(
          complete,
          { type: "turn.started", turnId: "t2" },
          {
            type: "item.started",
            itemId: "u2",
            itemType: "user_message",
            payload: { content: [{ kind: "text", text: "next" }] },
          },
        );
      const delta = { type: "content.delta", stream: "assistant_text", itemId: "a2" };
      store.emit(
        { type: "item.started", itemId: "a2", itemType: "assistant_message" },
        { ...delta, delta: "two" },
      );
      if (!nextTurn) store.emit({ type: "item.completed", itemId: "a2" }, complete);
      router.value.handleRemoteEvent({
        type: "thread-state",
        threadId: "thread-1",
        status: nextTurn ? "working" : "idle",
      });
      ready.resolve();
      await syncing;
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (nextTurn) {
        store.emit({ ...delta, delta: "!" });
        expect(store.rows()).toEqual([
          { id: "msg_anchor", parts: ["prefix"] },
          { id: "msg_a2", parts: ["two!"] },
        ]);
        expect(store.status()).toBe("running");
        expect(store.idleRows()).toEqual([]);
      } else {
        expect(store.rows()).toEqual([{ id: "msg_anchor", parts: ["prefix", "two"] }]);
        expect(store.status()).toBe("idle");
        expect(store.idleRows()).toHaveLength(1);
      }
    },
  );
}
