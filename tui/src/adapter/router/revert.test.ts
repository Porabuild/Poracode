import { setImmediate } from "node:timers/promises";
import { expect, spyOn, test } from "bun:test";
import { RemoteClientError } from "@/shared/remote/client";
import * as S from "./test-support";

async function completeTurn(router: ReturnType<typeof S.router>["value"]) {
  router.handleRemoteEvent({
    type: "thread-runtime-events",
    threadId: "thread-1",
    events: [
      { type: "turn.completed", threadId: "thread-1", turnId: "turn-1", state: "completed" },
    ],
  });
  // The background reconcile awaits only in-memory fixture calls.
  await setImmediate();
}

test("revert.stage anchors on the previous turn; commit runs the revert, clear drops it", async () => {
  const reverts: { threadId: string; checkpointItemId: string; operationKey: string }[] = [];
  const items = [
    { id: "u1", type: "user_message", state: "completed", streams: {}, payload: {} },
    {
      id: "t1",
      type: "tool_call",
      state: "completed",
      streams: {},
      payload: { name: "read", status: "completed" },
    },
    { id: "p1", type: "plan", state: "completed", streams: {}, payload: {} },
    { id: "e1", type: "error", state: "completed", streams: {}, payload: {} },
    {
      id: "n1",
      type: "assistant_message",
      state: "completed",
      streams: {},
      payload: {},
      parentItemId: "t1",
    },
    { id: "u2", type: "user_message", state: "completed", streams: {}, payload: {} },
  ];
  let outcome: Record<string, unknown> = { outcome: "completed" };
  let refusal: Error | undefined;
  const client = S.promptClient({
    threadRuntimeItemsPage: async () => ({ items, nextCursor: null }),
    checkpointRevert: async (input: never) => {
      reverts.push(input);
      if (refusal) throw refusal;
      return outcome;
    },
  });
  const { value } = S.router(client);
  const stage = (messageID: string, session = "ses_thread-1", files?: boolean) =>
    value.handle(
      new Request(`http://poracode.invalid/api/session/${session}/revert/stage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messageID, files }),
      }),
    );
  const post = (path: string) =>
    value.handle(
      new Request(`http://poracode.invalid${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );

  // An early interrupt or a keep-files action must never stage a file rewind.
  expect((await stage("msg_u2", "ses_thread-1", false)).status).toBe(400);
  expect((await post("/api/session/ses_thread-1/revert/commit")).status).toBe(204);
  expect(reverts).toHaveLength(0);

  // Staging marks the boundary but never touches the host — /redo can undo it.
  const staged = await stage("msg_u2");
  expect(staged.status).toBe(200);
  expect(await staged.json()).toEqual({ data: { messageID: "msg_u2" } });
  expect(reverts).toHaveLength(0);
  const stagedInfo = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1"),
  );
  const stagedBody = (await stagedInfo.json()) as { data?: { revert?: { messageID: string } } };
  expect(stagedBody.data?.revert).toEqual({ messageID: "msg_u2" });

  // Clear (POST or the generated client's DELETE) drops the pending revert.
  expect((await post("/api/session/ses_thread-1/revert/clear")).status).toBe(204);
  expect(reverts).toHaveLength(0);
  const clearedInfo = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1"),
  );
  expect(
    ((await clearedInfo.json()) as { data?: { revert?: unknown } }).data?.revert,
  ).toBeUndefined();

  // The first user message has no earlier turn to revert to.
  expect((await stage("msg_u1")).status).toBe(400);
  expect(reverts).toHaveLength(0);

  // Commit performs the checkpoint revert against the staged target.
  await stage("msg_u2");
  expect((await post("/api/session/ses_thread-1/revert/commit")).status).toBe(204);
  expect(reverts.at(-1)).toMatchObject({ threadId: "thread-1", checkpointItemId: "t1" });
  expect(reverts.at(-1)!.operationKey).toMatch(/^ckpt-revert\./u);

  // Commit failure keeps the stage's outcome mapping and the pending revert.
  await stage("msg_u2");
  outcome = { outcome: "ambiguous" };
  expect((await post("/api/session/ses_thread-1/revert/commit")).status).toBe(409);
  outcome = { outcome: "failed" };
  expect((await post("/api/session/ses_thread-1/revert/commit")).status).toBe(400);
  // The host names the repository that blocks a rewind; the client shows only `message`.
  refusal = new RemoteClientError(
    "Nothing was restored. web-app: a merge is in progress.",
    409,
    "checkpoint_repository_blocked",
  );
  const blocked = await post("/api/session/ses_thread-1/revert/commit");
  expect(blocked.status).toBe(409);
  expect(await blocked.json()).toEqual({
    message: "Nothing was restored. web-app: a merge is in progress.",
    error: {
      code: "checkpoint_repository_blocked",
      message: "Nothing was restored. web-app: a merge is in progress.",
    },
  });
  refusal = undefined;
  outcome = { outcome: "completed" };
  expect((await post("/api/session/ses_thread-1/revert/commit")).status).toBe(204);

  // Virtual subsessions are read-only.
  expect((await stage("msg_u2", "ses_thread-1__task-1")).status).toBe(400);

  // Commit with nothing staged is a no-op success.
  expect((await post("/api/session/ses_thread-1/revert/commit")).status).toBe(204);
});

test("a prompt commits a pending staged revert before sending", async () => {
  const reverts: { threadId: string; checkpointItemId: string }[] = [];
  const sent: unknown[] = [];
  const items = [
    { id: "u1", type: "user_message", state: "completed", streams: {}, payload: {} },
    {
      id: "t1",
      type: "tool_call",
      state: "completed",
      streams: {},
      payload: { name: "read", status: "completed" },
    },
    { id: "u2", type: "user_message", state: "completed", streams: {}, payload: {} },
  ];
  const client = S.promptClient({
    threadRuntimeItemsPage: async () => ({ items, nextCursor: null }),
    checkpointRevert: async (input: never) => {
      reverts.push(input);
      return { outcome: "completed" };
    },
    sendThreadInput: async (input: never) => {
      sent.push(input);
      return {};
    },
  });
  const { value } = S.router(client);
  const staged = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/revert/stage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messageID: "msg_u2" }),
    }),
  );
  expect(staged.status).toBe(200);
  expect(reverts).toHaveLength(0);
  const prompt = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    }),
  );
  expect(prompt.status).toBe(200);
  expect(reverts.at(-1)).toMatchObject({ threadId: "thread-1", checkpointItemId: "t1" });
  expect(sent).toHaveLength(1);
});

test("runtime.truncated resyncs live sessions like a thread reset", async () => {
  const client = S.promptClient({ sendThreadInput: async () => ({}) });
  const { value } = S.router(client);
  const stream = await value.handle(new Request("http://poracode.invalid/api/event"));
  const reader = stream.body!.getReader();
  await reader.read(); // server.connected
  value.handleRemoteEvent({
    type: "thread-runtime-event",
    threadId: "thread-1",
    event: {
      type: "runtime.truncated",
      threadId: "thread-1",
      itemId: "a1",
      removedCompletedTurnAnchors: [],
    },
  });
  // The resync closes the SSE stream so the TUI refetches fresh history.
  const next = await reader.read();
  expect(next.done).toBe(true);
});

test("file checkpoints: created before dispatch, reconciled to anchors", async () => {
  const calls: { name: string; payload: unknown }[] = [];
  const finalized = Promise.withResolvers<void>();
  let anchorVisible = false;
  const client = S.promptClient({
    sendThreadInput: async (payload: unknown) => {
      calls.push({ name: "send", payload });
      return {};
    },
    setPendingSteer: async (payload: unknown) => {
      calls.push({ name: "steer", payload });
    },
    threadRuntimeItemsPage: async () => ({
      items: [
        { id: "u1", type: "user_message", state: "completed", streams: {}, payload: {} },
        { id: "anchor-1", type: "assistant_message", state: "completed", streams: {}, payload: {} },
      ],
      nextCursor: null,
    }),
    threadCompletedTurns: async () =>
      anchorVisible ? [{ turnId: "turn-1", anchorItemId: "anchor-1" }] : [],
    callRemoteProcedure: async (name: string, payload: unknown) => {
      calls.push({ name, payload });
      if (name === "finalizeFileCheckpoint") finalized.resolve();
      return name === "listFileCheckpoints"
        ? { checkpoints: [{ checkpointItemId: "u1" }], turns: [] }
        : null;
    },
  });
  const { value } = S.router(client);
  await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hi", messageID: "msg_u1" }),
    }),
  );
  expect(calls.map(({ name }) => name)).toEqual(["createFileCheckpoint", "send"]);
  expect(calls[0]!.payload).toMatchObject({ threadId: "thread-1", checkpointItemId: "u1" });

  S.working(value);
  await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "steer me", delivery: "steer" }),
    }),
  );
  expect(calls.map(({ name }) => name)).toEqual(["createFileCheckpoint", "send", "steer"]);

  await completeTurn(value);
  expect(calls.at(-1)?.name).toBe("listFileCheckpoints");
  anchorVisible = true;
  await finalized.promise;
  const finalize = calls.filter((call) => call.name === "finalizeFileCheckpoint");
  expect(finalize).toHaveLength(1);
  expect(finalize[0]!.payload).toMatchObject({
    threadId: "thread-1",
    checkpointItemId: "anchor-1",
    baseCheckpointItemId: "u1",
  });
});

test("checkpoint reconcile skips item listing when no turn needs finalizing", async () => {
  let itemPages = 0;
  let listed = 0;
  const client = S.promptClient({
    threadRuntimeItemsPage: async () => {
      itemPages += 1;
      return { items: [], nextCursor: null };
    },
    threadCompletedTurns: async () => [{ turnId: "turn-1", anchorItemId: "anchor-1" }],
    callRemoteProcedure: async (name: string) => {
      if (name === "listFileCheckpoints") listed += 1;
      return { checkpoints: [], turns: [{ checkpointItemId: "anchor-1" }] };
    },
  });
  const { value } = S.router(client);
  const retryTimer = spyOn(globalThis, "setTimeout");
  try {
    await completeTurn(value);
    expect(listed).toBe(1);
    expect(itemPages).toBe(0);
    expect(retryTimer).not.toHaveBeenCalled();
  } finally {
    retryTimer.mockRestore();
  }
});

test("session load reconciles checkpoints for turns finished while closed", async () => {
  const calls: { name: string; payload: unknown }[] = [];
  const client = S.promptClient({
    threadRuntimeItemsPage: async () => ({
      items: [
        { id: "u1", type: "user_message", state: "completed", streams: {}, payload: {} },
        { id: "anchor-1", type: "assistant_message", state: "completed", streams: {}, payload: {} },
      ],
      nextCursor: null,
    }),
    threadCompletedTurns: async () => [{ turnId: "turn-1", anchorItemId: "anchor-1" }],
    callRemoteProcedure: async (name: string, payload: unknown) => {
      calls.push({ name, payload });
      return name === "listFileCheckpoints"
        ? { checkpoints: [{ checkpointItemId: "u1" }], turns: [] }
        : null;
    },
  });
  const { value } = S.router(client);
  await value.handle(new Request("http://poracode.invalid/api/session/ses_thread-1/message"));
  await setImmediate();
  expect(calls).toContainEqual({
    name: "finalizeFileCheckpoint",
    payload: expect.objectContaining({
      threadId: "thread-1",
      checkpointItemId: "anchor-1",
      baseCheckpointItemId: "u1",
    }),
  });
});

test("does not finalize a captured base when the completed anchor is missing from history", async () => {
  const calls: { name: string; payload: unknown }[] = [];
  const client = S.promptClient({
    threadRuntimeItemsPage: async () => ({
      items: [{ id: "u1", type: "user_message", state: "completed", streams: {}, payload: {} }],
      nextCursor: null,
    }),
    threadCompletedTurns: async () => [{ turnId: "turn-1", anchorItemId: "anchor-1" }],
    callRemoteProcedure: async (name: string, payload: unknown) => {
      calls.push({ name, payload });
      return name === "listFileCheckpoints"
        ? { checkpoints: [{ checkpointItemId: "u1" }], turns: [] }
        : null;
    },
  });
  const { value } = S.router(client);
  await completeTurn(value);
  expect(calls.map(({ name }) => name)).toEqual(["listFileCheckpoints"]);
});

test("an anchor whose base was never captured stops paging on later turns", async () => {
  const procedures: string[] = [];
  let itemPages = 0;
  const client = S.promptClient({
    threadRuntimeItemsPage: async () => {
      itemPages += 1;
      return {
        items: [
          { id: "u1", type: "user_message", state: "completed", streams: {}, payload: {} },
          {
            id: "anchor-1",
            type: "assistant_message",
            state: "completed",
            streams: {},
            payload: {},
          },
        ],
        nextCursor: null,
      };
    },
    threadCompletedTurns: async () => [{ turnId: "turn-1", anchorItemId: "anchor-1" }],
    callRemoteProcedure: async (name: string) => {
      procedures.push(name);
      return { checkpoints: [], turns: [] };
    },
  });
  const { value } = S.router(client);
  await completeTurn(value);
  expect(itemPages).toBe(1);
  await completeTurn(value);
  expect(procedures).toEqual(["listFileCheckpoints", "listFileCheckpoints"]);
  expect(itemPages).toBe(1);
});

test("a checkpoint failure never blocks the prompt", async () => {
  const client = S.promptClient({
    sendThreadInput: async () => ({}),
    callRemoteProcedure: async (name: string) => {
      if (name === "createFileCheckpoint") throw new Error("checkpoint store down");
      return null;
    },
  });
  const { value } = S.router(client);
  const response = await value.handle(
    new Request("http://poracode.invalid/api/session/ses_thread-1/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hi" }),
    }),
  );
  expect(response.status).toBe(200);
});
