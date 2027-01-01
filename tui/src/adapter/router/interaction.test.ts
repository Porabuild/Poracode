import "../../../opencode/packages/tui/test/preload";
import { expect, test } from "bun:test";
import { createAppFixture } from "../../../opencode/packages/tui/test/fixture/app";
import { directory, json } from "../../../opencode/packages/tui/test/fixture/tui-client";
import * as S from "./test-support";

const sessionID = "ses_thread-1";
const session = {
  id: sessionID,
  projectID: "proj_test",
  agent: "build",
  title: "QA",
  location: { directory },
  time: { created: 1, updated: 1 },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
};

async function mount(router: ReturnType<typeof S.router>, live = false) {
  const setup = await createAppFixture({
    appName: "poracode",
    width: 120,
    height: 36,
    args: { sessionID },
    config: { animations: false, tabs: { mode: "off" } },
    fetch: (url, request) => {
      if (url.pathname === "/api/session") return json({ data: [], cursor: {} });
      if (url.pathname === `/api/session/${sessionID}`) return json({ data: session });
      if (live && (url.pathname.endsWith("/message") || url.pathname === "/api/session/active"))
        return router.value.handle(request);
      if (url.pathname.endsWith("/message")) return json({ data: [], cursor: {} });
      if (url.pathname.includes("/permission") || url.pathname.includes("/inbox"))
        return router.value.handle(request);
    },
  });
  router.events.emit = (event) => setup.events.emit(event);
  return setup;
}

test("a restored command is readable before accepting in both approval layouts", async () => {
  const replies: unknown[] = [];
  const router = S.router(
    S.promptClient({
      threadRuntimeItemsPage: async () => ({
        items: [
          {
            id: "pending_request:req",
            type: "pending_request",
            state: "started",
            streams: {},
            payload: {
              requestId: "req",
              requestType: "command_execution_approval",
              payload: {
                summary: "Read example.md for QA",
                details: {
                  toolName: "command_execution",
                  displayName: "Run",
                  input: { command: "cat example.md", cwd: "/demo/linked" },
                },
              },
            },
          },
        ],
      }),
      resolveRequest: async (input: unknown) => {
        replies.push(input);
      },
    }),
  );
  await using setup = await mount(router);
  await setup.waitForFrame((frame) => frame.includes("Permission required"));
  for (const layout of ["normal", "fullscreen"]) {
    if (layout === "fullscreen") {
      setup.mockInput.pressKey("f", { ctrl: true });
      await setup.flush();
    }
    const frame = setup.captureCharFrame();
    expect(frame).toContain("cat example.md");
    expect(frame).toContain("/demo/linked");
    expect(frame).toContain("Read example.md for QA");
    expect(replies).toHaveLength(0);
  }
  setup.mockInput.pressEnter();
  await setup.waitFor(() => replies.length === 1);
  expect(replies).toMatchObject([{ requestId: "req", response: { optionId: "allow" } }]);
});

test("Ctrl+U restores a queued prompt only after acknowledgement and returns focus", async () => {
  const removed: unknown[] = [];
  const ack = Promise.withResolvers<void>();
  const router = S.router(
    S.promptClient({
      callRemoteProcedure: async (name: string, input: unknown) => {
        if (name === "getThreadFollowUpQueue")
          return { items: [{ id: "host-row", prompt: "should-not-run", stagedAt: 2 }] };
        if (name === "removeQueuedThreadFollowUp") {
          removed.push(input);
          await ack.promise;
        }
      },
    }),
  );
  await using setup = await mount(router);
  try {
    await setup.waitForFrame((frame) => frame.includes("should-not-run"));
    setup.mockInput.pressKey("x", { ctrl: true });
    setup.mockInput.pressKey("q");
    await setup.waitForFrame((frame) => frame.includes("Queued prompts"));
    setup.mockInput.pressKey("u", { ctrl: true });
    await setup.waitFor(() => removed.length > 0);
    expect(removed).toEqual([{ threadId: "thread-1", id: "host-row" }]);
    expect(setup.captureCharFrame()).toContain("Queued prompts");
    ack.resolve();
    await setup.waitForFrame(
      (frame) => !frame.includes("Queued prompts") && frame.includes("should-not-run"),
    );
    await setup.mockInput.typeText("-edited");
    await setup.waitForFrame((frame) => frame.includes("should-not-run-edited"));
    expect(setup.captureCharFrame().split("should-not-run")).toHaveLength(2);
  } finally {
    ack.resolve();
  }
});

test("joining a live reply displays new tokens before completion and keeps the prefix", async () => {
  const threadId = "thread-1";
  const router = S.router(
    S.promptClient({
      boundedThreadListPage: async () => ({
        page: {
          threads: [
            S.forkThread({ status: "working", lastTurnEndedAt: "2026-01-02T00:00:00.000Z" }),
          ],
        },
      }),
      threadRuntimeItemsPage: async () => ({
        items: [
          {
            id: "a",
            type: "assistant_message",
            state: "started",
            streams: { assistant_text: "stream 067" },
          },
        ],
        nextCursor: null,
      }),
    }),
  );
  await using setup = await mount(router, true);
  await setup.waitForFrame((frame) => frame.includes("stream 067"));
  const next = {
    type: "content.delta",
    threadId,
    itemId: "a",
    stream: "assistant_text",
    delta: " 068",
  };
  router.value.handleRemoteEvent({ type: "thread-runtime-event", threadId, event: next });
  await setup.waitForFrame((frame) => frame.includes("stream 067 068"));
  router.value.handleRemoteEvent({
    type: "thread-runtime-events",
    threadId,
    events: [
      { ...next, delta: " DONE" },
      { type: "item.completed", threadId, itemId: "a" },
      { type: "turn.completed", threadId, turnId: "turn", state: "completed" },
    ],
  });
  await setup.waitForFrame((frame) => frame.includes("stream 067 068 DONE"));
  expect(setup.captureCharFrame().split("stream 067")).toHaveLength(2);
});
