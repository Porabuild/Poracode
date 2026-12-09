import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeEvent, SessionRef } from "@/shared/contracts";
import { applyRuntimeEventsToState } from "@/renderer/state/slices/runtimeEventReducer";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";
import type { AppStoreState } from "@/renderer/state/slices/shared";
import { createKnownSessionRef, type StructuredSessionUpdate } from "../base";
import { PiRpcClient } from "./rpcClient";
import { PiRpcSession } from "./rpcSession";
import { readToolVideoSources } from "@/shared/chatVideo";

// A minimal stand-in for `pi --mode rpc` so the session's protocol handling is
// exercised deterministically without a live provider or the (removed) SDK.
const MOCK_PI_SOURCE = `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }
rl.on("line", (line) => {
  let req;
  try { req = JSON.parse(line); } catch { return; }
  const { id, type } = req;
  if (type === "prompt") {
    if ((req.message || "").includes("REJECT_PROMPT")) {
      send({ type: "response", id, command: "prompt", success: false, error: "MOCK_PROMPT_REJECTED" });
      return;
    }
    send({ type: "response", id, command: "prompt", success: true });
    const text = req.message || "";
    if (text.includes("GOAL_PLUGIN") && !text.includes("CODEX_GOAL_PLUGIN")) {
      const goal = { id: "pi-goal-1", text: "Finish the goal smoke", status: "active", startedAt: 1700000000000, updatedAt: 1700000000000, iteration: 0, tokenBudget: 10000, tokensUsed: 0, timeUsedSeconds: 0 };
      send({ type: "entry_appended", entry: { type: "custom", customType: "goal-state", data: { goal } } });
      send({ type: "entry_appended", entry: { type: "custom", customType: "goal-state", data: { goal: { ...goal, status: "paused", updatedAt: 1700000001000, iteration: 1, tokensUsed: 4000, timeUsedSeconds: 1 } } } });
      send({ type: "entry_appended", entry: { type: "custom", customType: "goal-state", data: { goal: { ...goal, status: "complete", updatedAt: 1700000002000, iteration: 1, tokensUsed: 5000, timeUsedSeconds: 2 } } } });
      send({ type: "entry_appended", entry: { type: "custom", customType: "goal-state", data: { goal: null } } });
      send({ type: "agent_start" });
      send({ type: "agent_settled" });
      return;
    }
    if (text.includes("GENERIC_PLUGIN")) {
      send({ type: "extension_ui_request", id: "status-1", method: "setStatus", statusKey: "plugin-progress", statusText: "halfway" });
      send({ type: "entry_appended", entry: { type: "custom", customType: "plugin-progress", data: { current: 1, total: 2 } } });
      send({ type: "agent_start" });
      send({ type: "agent_settled" });
      return;
    }
    if (text.includes("CODEX_GOAL_PLUGIN")) {
      const goal = { goalId: "codex-goal-1", objective: "Finish the Codex-style goal", status: "active", tokenBudget: 10000, usage: { tokensUsed: 0, activeSeconds: 0 }, createdAt: 1700000000000, updatedAt: 1700000000000 };
      send({ type: "entry_appended", entry: { type: "custom", customType: "pi-codex-goal", data: { version: 1, kind: "set", source: "tool", goal, at: 1700000000000 } } });
      send({ type: "entry_appended", entry: { type: "custom", customType: "pi-codex-goal", data: { version: 1, kind: "usage", source: "runtime", goalId: "codex-goal-1", status: "budgetLimited", usage: { tokensUsed: 10000, activeSeconds: 7 }, updatedAt: 1700000001000, at: 1700000001000 } } });
      send({ type: "entry_appended", entry: { type: "custom", customType: "pi-codex-goal", data: { version: 1, kind: "set", source: "tool", goal: { ...goal, status: "complete", usage: { tokensUsed: 12000, activeSeconds: 9 }, updatedAt: 1700000002000 }, at: 1700000002000 } } });
      send({ type: "entry_appended", entry: { type: "custom", customType: "pi-codex-goal", data: { version: 1, kind: "clear", source: "tool", clearedGoalId: "codex-goal-1", at: 1700000003000 } } });
      send({ type: "agent_start" });
      send({ type: "agent_settled" });
      return;
    }
    if (text.includes("MCP_VISUAL") || text.includes("MCP_VIDEO")) {
      send({ type: "agent_start" });
      send({ type: "tool_execution_start", toolCallId: "app-call", toolName: "mcp__fixture__chart", args: {} });
      const details = text.includes("MCP_VIDEO") ? { content: [{type:"resource_link",uri:"file:///tmp/demo.mp4",mimeType:"video/mp4",name:"Demo"}] } : { content: [{ type: "resource", resource: { uri: "ui://fixture/chart", mimeType: "text/html;profile=mcp-app", text: "<h1>Chart</h1>" } }], structuredContent: { value: 42 } };
      send({ type: "tool_execution_end", toolCallId: "app-call", toolName: "mcp__fixture__chart", result: { content: [{ type: "text", text: "Fallback" }], details } });
      send({ type: "agent_settled" });
      return;
    }
    if (text.includes("DIALOG")) {
      send({ type: "extension_ui_request", id: "dlg-1", method: "select", title: "Pick one", options: ["alpha", "beta"] });
      return;
    }
    if (text.includes("ECHO")) {
      send({ type: "agent_start" });
      send({ type: "message_start" });
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "SAW:" + text } });
      send({ type: "message_end" });
      send({ type: "agent_settled" });
      return;
    }
    if (text.includes("CRASH")) {
      send({ type: "agent_start" });
      process.exit(1);
    }
    if (text.startsWith("FINAL_ERROR")) {
      send({ type: "agent_start" });
      const recovered = text.includes("RECOVERED");
      const errorMessage = recovered ? "Temporary provider overload" : "OAuth refresh failed for anthropic: Refresh token expired";
      const message = { role: "assistant", content: [], stopReason: "error", ...(text.includes("NO_DETAIL") ? {} : { errorMessage }) };
      send({ type: "message_start", message });
      send({ type: "message_end", message });
      if (text.includes("EXIT")) {
        process.stdout.write("", () => process.exit(1));
        return;
      }
      send({ type: "turn_end", message, toolResults: [] });
      send({ type: "agent_end", messages: [message], willRetry: recovered });
      if (recovered) {
        send({ type: "auto_retry_start", errorMessage });
        send({ type: "agent_start" });
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "RECOVERED" } });
        send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "RECOVERED" }], stopReason: "stop" } });
        send({ type: "auto_retry_end", success: true });
      }
      send({ type: "agent_settled", aborted: false });
      return;
    }
    if (text.includes("FAIL")) {
      send({ type: "agent_start" });
      send({ type: "message_update", assistantMessageEvent: { type: "error", error: { errorMessage: "MOCK_PROVIDER_ERROR" } } });
      send({ type: "agent_settled" });
      return;
    }
    send({ type: "agent_start" });
    send({ type: "turn_start" });
    send({ type: "message_start" });
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "MOCK_" } });
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "RESPONSE" } });
    send({ type: "message_end" });
    send({ type: "turn_end" });
    send({ type: "agent_end" });
    send({ type: "agent_settled" });
    return;
  }
  if (type === "extension_ui_response") {
    send({ type: "agent_start" });
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "DIALOG_DONE:" + (req.value ?? "cancelled") } });
    send({ type: "agent_settled" });
    return;
  }
  if (type === "get_state") {
    send({ type: "response", id, command: "get_state", success: true, data: { sessionId: "mock-session-1", isStreaming: false } });
    return;
  }
  if (type === "get_session_stats") {
    send({ type: "response", id, command: "get_session_stats", success: true, data: { sessionId: "mock-session-1", contextUsage: { tokens: 100, contextWindow: 1000, percent: 10 }, tokens: { input: 60, output: 25, cacheRead: 10, cacheWrite: 5, total: 100 }, cost: 0.01 } });
    return;
  }
  if (type === "get_commands") {
    send({ type: "response", id, command: "get_commands", success: true, data: { commands: [{ name: "mock-command", description: "A mock command" }] } });
    return;
  }
  if (type === "abort" || type === "set_model" || type === "set_thinking_level" || type === "steer") {
    if (type === "steer" && req.message === "REJECT_STEER") {
      send({ type: "response", id, command: type, success: false, error: "MOCK_STEER_REJECTED" });
      return;
    }
    send({ type: "response", id, command: type, success: true });
    return;
  }
});
`;

describe("PiRpcSession (mock pi --mode rpc)", () => {
  let projectDir: string;
  let mockBinary: string;
  const sessions: PiRpcSession[] = [];
  let waiters: AbortController;

  beforeEach(() => {
    waiters = new AbortController();
  });

  afterEach(async () => {
    waiters.abort();
    const results = await Promise.allSettled(
      sessions.splice(0).map((session) => session.dispose()),
    );
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length) throw new AggregateError(failures, "Pi test session cleanup failed");
  });

  async function waitFor(
    events: RuntimeEvent[],
    predicate: (event: RuntimeEvent) => boolean,
  ): Promise<RuntimeEvent> {
    const signal = AbortSignal.any([waiters.signal, AbortSignal.timeout(10_000)]);
    for (;;) {
      signal.throwIfAborted();
      const found = events.find(predicate);
      if (found) return found;
      await delay(5, undefined, { signal });
    }
  }

  beforeAll(() => {
    projectDir = mkdtempSync(join(tmpdir(), "poracode-pi-rpc-mock-"));
    mockBinary = join(projectDir, "mock-pi.mjs");
    writeFileSync(mockBinary, MOCK_PI_SOURCE, "utf8");
    const spawn = PiRpcClient.spawn;
    vi.spyOn(PiRpcClient, "spawn").mockImplementation((spec) =>
      spawn({ ...spec, command: process.execPath, args: [mockBinary, ...spec.args] }),
    );
  });
  afterAll(() => {
    vi.restoreAllMocks();
    rmSync(projectDir, { recursive: true, force: true });
  });

  function makeSession() {
    const events: RuntimeEvent[] = [];
    const updates: StructuredSessionUpdate[] = [];
    return { events, updates };
  }

  async function createSession(sessionRef?: SessionRef) {
    const { events, updates } = makeSession();
    const session = await PiRpcSession.create(
      {
        threadId: "thread-mock",
        projectLocation: { kind: "posix", path: projectDir },
        config: { model: "mock/model", effort: "off" },
        presentationMode: "gui",
        ...(sessionRef ? { sessionRef } : {}),
      },
      { binary: mockBinary },
    );
    sessions.push(session);
    session.setListener({
      onClose() {},
      onError() {},
      onUpdate(update) {
        updates.push(update);
      },
      onRuntimeEvent(event) {
        events.push(event);
      },
    });
    return { session, events, updates };
  }

  function makeHistory(savedItems: RuntimeChatItem[] = []) {
    const state = {
      threads: [],
      runtimeItemIdsByThread: { "thread-mock": savedItems.map((item) => item.id) },
      runtimeItemsByIdByThread: {
        "thread-mock": Object.fromEntries(savedItems.map((item) => [item.id, item])),
      },
      runtimeRequestsByThread: {},
      runtimeContextByThread: {},
      runtimeBackgroundTasksByThread: {},
      runtimeStructuralVersionByThread: {},
      runtimeCompletedTurnsByThread: {},
      runtimeOpenTurnByThread: {},
    } as unknown as AppStoreState;
    return {
      state,
      apply(events: RuntimeEvent[]) {
        Object.assign(state, applyRuntimeEventsToState(state, "thread-mock", events));
      },
    };
  }

  it("preserves bridge MCP resource details instead of flattening them to prose", async () => {
    const { session, events } = await createSession();
    try {
      await session.startTurn("MCP_VISUAL", { model: "mock/model", effort: "off" });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "item.completed",
          payload: expect.objectContaining({
            result: {
              content: [
                {
                  type: "resource",
                  resource: {
                    uri: "ui://fixture/chart",
                    mimeType: "text/html;profile=mcp-app",
                    text: "<h1>Chart</h1>",
                  },
                },
              ],
              structuredContent: { value: 42 },
            },
          }),
        }),
      );
    } finally {
      await session.dispose();
    }
  });

  it("preserves MCP video resources through the RPC subprocess", async () => {
    const { session, events } = await createSession();
    try {
      await session.startTurn("MCP_VIDEO", { model: "mock/model", effort: "off" });
      const completed = events.find(
        (event) =>
          event.type === "item.completed" &&
          "payload" in event &&
          (event.payload as { name?: unknown })?.name === "mcp__fixture__chart",
      );
      const result =
        completed && "payload" in completed
          ? (completed.payload as { result?: unknown }).result
          : undefined;
      expect(readToolVideoSources(result)).toEqual([
        { src: "file:///tmp/demo.mp4", mimeType: "video/mp4", name: "Demo" },
      ]);
    } finally {
      await session.dispose();
    }
  });

  it("keeps canonical item and turn identities distinct when resuming in a new RPC process", async () => {
    const first = await createSession();
    try {
      const providerSessionId = await first.session.openThread();
      await first.session.startTurn("ECHO_FIRST", { model: "mock/model", effort: "off" });
      await first.session.startTurn("ECHO_FOLLOWUP", { model: "mock/model", effort: "off" });
      const firstHistory = makeHistory();
      firstHistory.apply(first.events);
      const savedItems = Object.values(firstHistory.state.runtimeItemsByIdByThread["thread-mock"]!);
      await first.session.dispose();
      const resumed = await createSession(createKnownSessionRef(providerSessionId));
      try {
        expect(await resumed.session.openThread()).toBe(providerSessionId);
        await resumed.session.startTurn("ECHO_SECOND", { model: "mock/model", effort: "off" });
        const events = [...first.events, ...resumed.events];
        const itemIds = events
          .filter((event) => event.type === "item.started")
          .map((event) => event.itemId);
        const assistantIds = events.flatMap((event) =>
          event.type === "item.started" && event.itemType === "assistant_message"
            ? [event.itemId]
            : [],
        );
        const turnIds = events
          .filter((event) => event.type === "turn.started")
          .map((event) => event.turnId);
        expect(assistantIds).toHaveLength(3);
        expect(new Set(assistantIds).size).toBe(3);
        expect(new Set(itemIds).size).toBe(itemIds.length);
        expect(turnIds).toHaveLength(3);
        expect(new Set(turnIds).size).toBe(3);
        const reopenedHistory = makeHistory(savedItems);
        reopenedHistory.apply(resumed.events);
        const items = reopenedHistory.state.runtimeItemsByIdByThread["thread-mock"]!;
        expect(savedItems.map((item) => items[item.id])).toEqual(savedItems);
        expect(reopenedHistory.state.runtimeItemIdsByThread["thread-mock"]).toHaveLength(6);
        expect(
          Object.values(items)
            .filter((item) => item.type === "assistant_message")
            .map((item) => item.streams.assistant_text),
        ).toEqual(["SAW:ECHO_FIRST", "SAW:ECHO_FOLLOWUP", "SAW:ECHO_SECOND"]);
      } finally {
        await resumed.session.dispose();
      }
    } finally {
      await first.session.dispose();
    }
  });

  it("fails a turn whose process dies without a Stop", async () => {
    const { session, events } = await createSession();
    try {
      await session.startTurn("CRASH", { model: "mock/model", effort: "off" });
      await waitFor(events, (event) => event.type === "session.exited");
      expect(
        events.filter((event) => event.type === "turn.completed").map((event) => event.state),
      ).toEqual(["failed"]);
    } finally {
      await session.dispose();
    }
  });

  it("preserves legacy saved replies across resumed failure, stop and the next live turn", async () => {
    const legacy = {
      id: "pi-assistant-2",
      type: "assistant_message" as const,
      state: "completed" as const,
      payload: { content: [] },
      streams: { assistant_text: "OLD_SAVED_REPLY" },
    };
    const history = makeHistory([legacy]);
    const { session, events } = await createSession(createKnownSessionRef("mock-session-1"));
    const config = { model: "mock/model", effort: "off" };
    try {
      await session.openThread();
      await session.startTurn("ECHO_RESUMED", config);
      await session.startTurn("FAIL", config);
      const stoppedTurn = session.startTurn("DIALOG", config);
      await waitFor(events, (event) => event.type === "request.opened");
      await session.interruptTurn();
      session.forceCompleteTurn();
      await stoppedTurn;
      await session.startTurn("ECHO_AFTER_STOP", config);
      history.apply(events);
      const items = history.state.runtimeItemsByIdByThread["thread-mock"]!;
      expect(items[legacy.id]).toMatchObject(legacy);
      expect(
        Object.values(items)
          .filter((item) => item.type === "assistant_message")
          .map((item) => item.streams.assistant_text),
      ).toEqual([
        "OLD_SAVED_REPLY",
        "SAW:ECHO_RESUMED",
        "DIALOG_DONE:cancelled",
        "SAW:ECHO_AFTER_STOP",
      ]);
      expect(
        events.filter((event) => event.type === "turn.completed").map((event) => event.state),
      ).toEqual(["completed", "failed", "cancelled", "completed"]);
      expect(events.filter((event) => event.type === "request.resolved")).toEqual([
        expect.objectContaining({ outcome: "cancelled" }),
      ]);
    } finally {
      await session.dispose();
    }
  });

  it.each([false, true])(
    "confirms the CLI session identity before a turn (resume=%s)",
    async (resume) => {
      const { session, updates } = await createSession(
        resume
          ? {
              providerSessionId: "mock-session-1",
              discoveredAt: "2026-09-13T23:00:00Z",
            }
          : undefined,
      );
      try {
        expect(await session.openThread()).toBe("mock-session-1");
        expect(updates.at(-1)).toMatchObject({
          status: "idle",
          sessionRef: { providerSessionId: "mock-session-1" },
        });
        const args = vi.mocked(PiRpcClient.spawn).mock.calls.at(-1)![0].args;
        const sessionFlag = args.indexOf("--session");
        // A Windows temp path used in the POSIX fixture goes through the
        // login-shell command wrapper; inspect its quoted argument as well.
        const shellSession = args
          .find((arg) => arg.includes("'--session'"))
          ?.match(/'--session'\s+'([^']+)'/u)?.[1];
        expect(sessionFlag < 0 ? shellSession : args[sessionFlag + 1]).toBe(
          resume ? "mock-session-1" : undefined,
        );
      } finally {
        await session.dispose();
      }
    },
  );

  async function disposeSettledSession(
    session: PiRpcSession,
    events: RuntimeEvent[],
    updates: StructuredSessionUpdate[],
  ): Promise<void> {
    await waitFor(events, (event) => event.type === "context.updated");
    await waitFor(
      events,
      () => updates.filter((update) => update.slashCommands !== undefined).length >= 2,
    );
    await session.dispose();
  }

  it("shares concurrent disposal until the RPC process has exited", async () => {
    const { session, events } = await createSession();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const originalClose = PiRpcClient.prototype.close;
    const close = vi.spyOn(PiRpcClient.prototype, "close").mockImplementationOnce(async function (
      this: PiRpcClient,
    ) {
      await pending;
      await originalClose.call(this);
    });
    try {
      const first = session.dispose();
      expect(session.dispose()).toBe(first);
      expect(events.some((event) => event.type === "session.exited")).toBe(false);
      release();
      await first;
      expect(close).toHaveBeenCalledTimes(1);
      expect(events.filter((event) => event.type === "session.exited")).toHaveLength(1);
    } finally {
      release();
      close.mockRestore();
      await session.dispose();
    }
  });

  it("retries an unconfirmed RPC shutdown without reporting an early session exit", async () => {
    const { session, events } = await createSession();
    const close = vi
      .spyOn(PiRpcClient.prototype, "close")
      .mockRejectedValueOnce(new Error("Still alive"));
    try {
      await expect(session.dispose()).rejects.toThrow("Still alive");
      expect(events.some((event) => event.type === "session.exited")).toBe(false);
      await session.dispose();
      expect(close).toHaveBeenCalledTimes(2);
      expect(events.filter((event) => event.type === "session.exited")).toHaveLength(1);
    } finally {
      close.mockRestore();
      await session.dispose();
    }
  });

  it("streams a turn into canonical events and publishes session ref + context", async () => {
    const { session, events, updates } = await createSession();
    await session.startTurn?.("hello", { model: "mock/model", effort: "off" });

    const text = events
      .filter(
        (e): e is Extract<RuntimeEvent, { type: "content.delta" }> =>
          e.type === "content.delta" && e.stream === "assistant_text",
      )
      .map((e) => e.delta)
      .join("");
    expect(text).toBe("MOCK_RESPONSE");
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "session.started" }),
        expect.objectContaining({ type: "turn.started" }),
        expect.objectContaining({ type: "item.started", itemType: "assistant_message" }),
        expect.objectContaining({ type: "turn.completed", state: "completed" }),
      ]),
    );
    // Context usage + session ref publish asynchronously after the turn settles.
    await waitFor(events, (e) => e.type === "context.updated");
    expect(events).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "context.updated" })]),
    );
    await waitFor(events, () =>
      updates.some((u) => u.sessionRef?.providerSessionId === "mock-session-1"),
    );
    expect(updates.every((update) => update.sessionRef?.providerSessionId !== "")).toBe(true);
    expect(updates.at(-1)?.sessionRef?.providerSessionId).toBe("mock-session-1");
    await disposeSettledSession(session, events, updates);
  });

  it("rejects a fallback steer when the fresh prompt is explicitly refused", async () => {
    const { session } = await createSession();
    const admitted = vi.fn<() => void>();
    try {
      await expect(
        session.steerTurn("REJECT_PROMPT", { model: "mock/model", effort: "off" }, undefined, {
          onPromptSubmitted: admitted,
        }),
      ).rejects.toThrow("MOCK_PROMPT_REJECTED");
      expect(admitted).not.toHaveBeenCalled();
    } finally {
      await session.dispose();
    }
  });

  it("rejects steering when the provider refuses the correction", async () => {
    const { session, events, updates } = await createSession();
    const config = { model: "mock/model", effort: "off" };
    const turn = session.startTurn("DIALOG", config);
    const request = (await waitFor(events, (event) => event.type === "request.opened")) as Extract<
      RuntimeEvent,
      { type: "request.opened" }
    >;
    try {
      await expect(session.steerTurn("REJECT_STEER", config)).rejects.toThrow(
        "MOCK_STEER_REJECTED",
      );
    } finally {
      await session.resolveServerRequest(request.requestId, { optionId: "alpha" });
      await turn;
      await disposeSettledSession(session, events, updates);
    }
  });

  it("publishes cumulative usage.spent from get_session_stats tokens.total", async () => {
    const { session, events, updates } = await createSession();
    await session.startTurn?.("hello", { model: "mock/model", effort: "off" });

    // Spend publishes after the turn settles, off the same stats response as
    // context.updated — tokens.total (billed cumulative), not contextUsage.
    const spent = await waitFor(events, (e) => e.type === "usage.spent");
    expect(spent).toMatchObject({
      type: "usage.spent",
      threadId: "thread-mock",
      usage: {
        counterKind: "cumulative",
        counter: 100,
        tokens: { input: 60, output: 25, cacheRead: 10, cacheWrite: 5 },
        cost: { amount: 0.01, currency: "USD" },
        scopeId: "mock-session-1",
        epoch: 0,
        fresh: true,
        sampleId: "mock-session-1:0:100",
        model: "mock/model",
      },
    });
    await disposeSettledSession(session, events, updates);
  });

  it("sends inline instructions to pi without painting them into the user's message", async () => {
    const { session, events, updates } = await createSession();
    await session.startTurn?.("ECHO please", { model: "mock/model", effort: "off" }, undefined, {
      userMessageItemId: "user-1",
      inlineInstructions: "[provider handoff] read_thread first",
    });

    const seen = events
      .filter(
        (e): e is Extract<RuntimeEvent, { type: "content.delta" }> =>
          e.type === "content.delta" && e.stream === "assistant_text",
      )
      .map((e) => e.delta)
      .join("");
    expect(seen).toBe("SAW:ECHO please\n\n[provider handoff] read_thread first");
    // The painted user_message stays the user's own text.
    const userMessage = events.find(
      (event) => event.type === "item.started" && event.itemType === "user_message",
    );
    expect(JSON.stringify(userMessage)).toContain("ECHO please");
    expect(JSON.stringify(userMessage)).not.toContain("provider handoff");
    await disposeSettledSession(session, events, updates);
  });

  it("delivers inline instructions with a steer, live and as a fresh turn", async () => {
    const { session, events, updates } = await createSession();
    const config = { model: "mock/model", effort: "off" };
    const request = vi.spyOn(PiRpcClient.prototype, "request");
    try {
      // No turn in flight: the steer starts one with the same provider message.
      await session.steerTurn("ECHO fresh", config, undefined, {
        inlineInstructions: "[client context] tab A",
      });
      const seen = events
        .filter(
          (e): e is Extract<RuntimeEvent, { type: "content.delta" }> =>
            e.type === "content.delta" && e.stream === "assistant_text",
        )
        .map((e) => e.delta)
        .join("");
      expect(seen).toBe("SAW:ECHO fresh\n\n[client context] tab A");

      const turn = session.startTurn("DIALOG", config);
      const opened = (await waitFor(events, (event) => event.type === "request.opened")) as Extract<
        RuntimeEvent,
        { type: "request.opened" }
      >;
      const submitted = vi.fn<() => void>();
      await session.steerTurn("summarize this page instead", config, undefined, {
        inlineInstructions: "[client context] tab B",
        onPromptSubmitted: submitted,
      });
      expect(submitted).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledWith("steer", {
        message: "summarize this page instead\n\n[client context] tab B",
      });
      await session.resolveServerRequest(opened.requestId, { optionId: "alpha" });
      await turn;
    } finally {
      request.mockRestore();
      await disposeSettledSession(session, events, updates);
    }
  });

  it("surfaces a provider error as a failed turn", async () => {
    const { session, events, updates } = await createSession();
    await session.startTurn?.("FAIL please", { model: "mock/model", effort: "off" });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "error", message: "MOCK_PROVIDER_ERROR" }),
        expect.objectContaining({ type: "turn.completed", state: "failed" }),
      ]),
    );
    await disposeSettledSession(session, events, updates);
    expect(updates.filter((update) => update.slashCommands !== undefined).at(-1)).toMatchObject({
      status: "error",
      errorMessage: "MOCK_PROVIDER_ERROR",
    });
  });

  it("clears a persisted provider error when the next turn succeeds", async () => {
    const { session, events, updates } = await createSession();
    await session.startTurn("FAIL please", { model: "mock/model", effort: "off" });
    await waitFor(events, () =>
      updates.some(
        (update) =>
          update.slashCommands !== undefined &&
          update.status === "error" &&
          update.errorMessage === "MOCK_PROVIDER_ERROR",
      ),
    );

    await session.startTurn("ECHO recovered", { model: "mock/model", effort: "off" });
    await disposeSettledSession(session, events, updates);
    const finalUpdate = updates.filter((update) => update.slashCommands !== undefined).at(-1);
    expect(finalUpdate).toMatchObject({ status: "idle" });
    expect(finalUpdate?.errorMessage).toBeUndefined();
  });

  it.each([
    { prompt: "FINAL_ERROR", message: "OAuth refresh failed for anthropic: Refresh token expired" },
    {
      prompt: "FINAL_ERROR_EXIT",
      message: "OAuth refresh failed for anthropic: Refresh token expired",
    },
    { prompt: "FINAL_ERROR_NO_DETAIL", message: "Pi model request failed." },
  ])(
    "fails a turn whose error only arrives in the final assistant message ($prompt)",
    async ({ prompt, message }) => {
      const { session, events } = await createSession();
      try {
        await session.startTurn(prompt, { model: "mock/model", effort: "off" });
        expect(events.filter((event) => event.type === "error")).toEqual([
          expect.objectContaining({ message }),
        ]);
        expect(events).toContainEqual(
          expect.objectContaining({ type: "turn.completed", state: "failed" }),
        );
      } finally {
        await session.dispose();
      }
    },
  );

  it("allows a successful final assistant message to recover a failed attempt", async () => {
    const { session, events } = await createSession();
    try {
      await session.startTurn("FINAL_ERROR_RECOVERED", { model: "mock/model", effort: "off" });
      expect(events.filter((event) => event.type === "error")).toEqual([]);
      expect(events).toContainEqual(
        expect.objectContaining({ type: "content.delta", delta: "RECOVERED" }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({ type: "turn.completed", state: "completed" }),
      );
    } finally {
      await session.dispose();
    }
  });

  it("maps persisted pi-goal lifecycle entries into a canonical goal item", async () => {
    const { session, events, updates } = await createSession();
    await session.startTurn?.("GOAL_PLUGIN", { model: "mock/model", effort: "off" });

    const goalEvents = events.filter(
      (event): event is Extract<RuntimeEvent, { type: "item.started" | "item.updated" }> =>
        (event.type === "item.started" && event.itemType === "goal") ||
        event.type === "item.updated",
    );
    expect(goalEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "item.started",
          itemType: "goal",
          payload: expect.objectContaining({
            action: "set",
            objective: "Finish the goal smoke",
            status: "active",
            tokenBudget: 10000,
          }),
        }),
        expect.objectContaining({
          type: "item.updated",
          payload: expect.objectContaining({ status: "paused", tokensUsed: 4000 }),
        }),
        expect.objectContaining({
          type: "item.updated",
          payload: expect.objectContaining({ status: "complete", tokensUsed: 5000 }),
        }),
      ]),
    );
    expect(
      goalEvents.some(
        (event) =>
          event.type === "item.updated" &&
          (event.payload as { action?: string }).action === "cleared",
      ),
    ).toBe(false);
    await disposeSettledSession(session, events, updates);
  });

  it("maps pi-codex-goal session entries into the native goal lifecycle", async () => {
    const { session, events, updates } = await createSession();
    await session.startTurn?.("CODEX_GOAL_PLUGIN", { model: "mock/model", effort: "off" });

    const goalEvents = events.filter(
      (event): event is Extract<RuntimeEvent, { type: "item.started" | "item.updated" }> =>
        (event.type === "item.started" && event.itemType === "goal") ||
        event.type === "item.updated",
    );
    expect(goalEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "item.started",
          itemType: "goal",
          payload: expect.objectContaining({
            objective: "Finish the Codex-style goal",
            status: "active",
          }),
        }),
        expect.objectContaining({
          type: "item.updated",
          payload: expect.objectContaining({ status: "budget_limited", tokensUsed: 10000 }),
        }),
        expect.objectContaining({
          type: "item.updated",
          payload: expect.objectContaining({ status: "complete", tokensUsed: 12000 }),
        }),
      ]),
    );
    expect(
      goalEvents.some(
        (event) =>
          event.type === "item.updated" &&
          (event.payload as { action?: string }).action === "cleared",
      ),
    ).toBe(false);
    await disposeSettledSession(session, events, updates);
  });

  it("preserves unknown Pi plugin status and custom entries as generic activity", async () => {
    const { session, events, updates } = await createSession();
    await session.startTurn?.("GENERIC_PLUGIN", { model: "mock/model", effort: "off" });

    const activities = events.filter(
      (event): event is Extract<RuntimeEvent, { type: "item.started" }> =>
        event.type === "item.started" && event.itemType === "dynamic_tool_call",
    );
    expect(activities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          payload: expect.objectContaining({ name: "plugin-progress", result: "halfway" }),
        }),
        expect.objectContaining({
          payload: expect.objectContaining({
            name: "plugin-progress",
            result: { current: 1, total: 2 },
          }),
        }),
      ]),
    );
    await disposeSettledSession(session, events, updates);
  });

  it("maps an extension UI dialog to a server request and resolves it", async () => {
    const { session, events, updates } = await createSession();
    const turn = session.startTurn?.("DIALOG", { model: "mock/model", effort: "off" });
    const request = (await waitFor(events, (e) => e.type === "request.opened")) as Extract<
      RuntimeEvent,
      { type: "request.opened" }
    >;
    expect(request.payload.summary).toBe("Pick one");
    await session.resolveServerRequest?.(request.requestId, { optionId: "alpha" });
    await turn;
    const text = events
      .filter(
        (e): e is Extract<RuntimeEvent, { type: "content.delta" }> =>
          e.type === "content.delta" && e.stream === "assistant_text",
      )
      .map((e) => e.delta)
      .join("");
    expect(text).toBe("DIALOG_DONE:alpha");
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "request.resolved", outcome: "answered" }),
      ]),
    );
    await disposeSettledSession(session, events, updates);
  });
});
