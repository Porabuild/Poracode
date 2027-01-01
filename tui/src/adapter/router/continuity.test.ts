import { OpenCode } from "@opencode/client";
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
