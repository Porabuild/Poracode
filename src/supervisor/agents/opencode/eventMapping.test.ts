import { describe, expect, it } from "vitest";
import type { RuntimeEvent } from "@/shared/contracts";
import { isVisibleRuntimeItem } from "@/shared/runtimeItemVisibility";
import { isAskUserQuestionToolName } from "@/shared/toolCallClassification";
import type { V2Event } from "./clientTypes";
import {
  closeOpenCodeItems,
  createOpenCodeMapperState,
  mapOpenCodeEvent,
  readOpenCodeEventSessionID,
  setOpenCodeContextWindowTokens,
  setOpenCodeSessionId,
  steerOpenCodeTurn,
} from "./eventMapping";

const SESSION = "ses_probe";
const ASSISTANT = "msg_assist";

let seq = 0;

function event(type: string, data: Record<string, unknown>): V2Event {
  seq += 1;
  return { id: `evt-${seq}`, created: 1, type, data } as unknown as V2Event;
}

function stateFor(sessionID = SESSION) {
  const state = createOpenCodeMapperState("thread-1");
  setOpenCodeSessionId(state, sessionID, { fresh: true });
  return state;
}

function mapAll(state: ReturnType<typeof stateFor>, events: V2Event[]): RuntimeEvent[] {
  return events.flatMap((entry) => mapOpenCodeEvent(entry, state));
}

function typesOf(events: RuntimeEvent[]): string[] {
  return events.map((entry) => entry.type);
}

it("maps completed goal tools into the goal dock while retaining the native tool row", () => {
  const state = stateFor();
  const goal = {
    id: "goal-1",
    sessionID: SESSION,
    objective: "Complete a task",
    status: "active",
    updatedAt: 100,
  };
  mapAll(state, [
    event("session.tool.input.started", {
      sessionID: SESSION,
      assistantMessageID: ASSISTANT,
      id: "tool-1",
      name: "create_goal",
    }),
  ]);
  const events = mapAll(state, [
    event("session.tool.success", {
      sessionID: SESSION,
      assistantMessageID: ASSISTANT,
      id: "tool-1",
      content: [{ type: "text", text: JSON.stringify({ goal }) }],
    }),
  ]);
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: "item.started",
        itemType: "goal",
        payload: expect.objectContaining({ objective: "Complete a task", status: "active" }),
      }),
      expect.objectContaining({
        type: "item.updated",
        payload: expect.objectContaining({ status: "success", result: JSON.stringify({ goal }) }),
      }),
    ]),
  );
});

/** Full clean-turn sequence captured live from `tmp/probe-v2-clean.txt`. */
function probeTurnEvents(): V2Event[] {
  return [
    event("session.inbox.enqueued", {
      sessionID: SESSION,
      inboxID: "msg_user_1",
      item: { type: "user", payload: { text: "Say hello in one word." }, delivery: "steer" },
    }),
    event("session.execution.started", { sessionID: SESSION }),
    event("session.step.started", {
      sessionID: SESSION,
      assistantMessageID: ASSISTANT,
      agent: "build",
      model: { id: "deepseek-v4.1-flash", providerID: "opencode-go" },
    }),
    event("session.reasoning.started", {
      sessionID: SESSION,
      assistantMessageID: ASSISTANT,
      ordinal: 0,
    }),
    event("session.reasoning.delta", {
      sessionID: SESSION,
      assistantMessageID: ASSISTANT,
      ordinal: 0,
      delta: "The user asked to say hello in one word. ",
    }),
    event("session.text.started", {
      sessionID: SESSION,
      assistantMessageID: ASSISTANT,
      ordinal: 0,
    }),
    event("session.reasoning.ended", {
      sessionID: SESSION,
      assistantMessageID: ASSISTANT,
      ordinal: 0,
      text: 'The user asked to say hello in one word. Just say "Hello".',
    }),
    event("session.text.delta", {
      sessionID: SESSION,
      assistantMessageID: ASSISTANT,
      ordinal: 0,
      delta: "Hel",
    }),
    event("session.text.delta", {
      sessionID: SESSION,
      assistantMessageID: ASSISTANT,
      ordinal: 0,
      delta: "lo",
    }),
    event("session.text.ended", {
      sessionID: SESSION,
      assistantMessageID: ASSISTANT,
      ordinal: 0,
      text: "Hello",
    }),
    event("session.step.streamed", { sessionID: SESSION, assistantMessageID: ASSISTANT }),
    event("session.step.ended", {
      sessionID: SESSION,
      assistantMessageID: ASSISTANT,
      finish: "stop",
      cost: 0.00168105,
      tokens: { input: 10995, output: 2, reasoning: 51, cache: { read: 0, write: 0 } },
    }),
    event("session.usage.updated", {
      sessionID: SESSION,
      cost: 0.00168105,
      tokens: { input: 10995, output: 2, reasoning: 51, cache: { read: 0, write: 0 } },
    }),
    event("session.execution.succeeded", { sessionID: SESSION }),
  ];
}

describe("mapOpenCodeEvent", () => {
  it("maps the live probe turn to reasoning, assistant text, usage, and turn bookkeeping", () => {
    const state = stateFor();
    const events = mapAll(state, probeTurnEvents());

    // The prompt was not painted by the runtime here, so the inbox echo opens
    // the user row; then reasoning streams, closes on its `ended`, the
    // assistant row opens on the first text delta and closes on step end.
    expect(typesOf(events)).toEqual([
      "item.started", // user_message (echo)
      "item.completed",
      "turn.started",
      "item.started", // reasoning
      "content.delta",
      "content.delta", // reasoning tail from `reasoning.ended`
      "item.completed", // reasoning closes on `ended`
      "item.started", // assistant_message
      "content.delta", // "Hel"
      "content.delta", // "lo"
      "item.completed", // assistant row closes on step.ended
      "context.updated",
      "usage.spent",
      "turn.completed",
    ]);

    const reasoningRows = events.filter(
      (e): e is Extract<RuntimeEvent, { type: "item.started" }> =>
        e.type === "item.started" && e.itemType === "reasoning",
    );
    expect(reasoningRows).toHaveLength(1);

    const deltas = events.filter(
      (e): e is Extract<RuntimeEvent, { type: "content.delta" }> => e.type === "content.delta",
    );
    const reasoningText = deltas
      .filter((e) => e.stream === "reasoning_text")
      .map((e) => e.delta)
      .join("");
    expect(reasoningText).toBe('The user asked to say hello in one word. Just say "Hello".');
    const assistantText = deltas
      .filter((e) => e.stream === "assistant_text")
      .map((e) => e.delta)
      .join("");
    expect(assistantText).toBe("Hello");

    const spent = events.find((e) => e.type === "usage.spent") as Extract<
      RuntimeEvent,
      { type: "usage.spent" }
    >;
    expect(spent.usage).toMatchObject({
      counterKind: "per-call",
      counter: 11048,
      scopeId: SESSION,
      epoch: 0,
      fresh: true,
      sampleId: ASSISTANT,
    });

    expect(events.at(-1)).toEqual({
      type: "turn.completed",
      threadId: "thread-1",
      turnId: "opencode-ses_probe-1",
      state: "completed",
    });
    expect(state.turnActive).toBe(false);
    expect(state.messages.size).toBe(0);
  });

  it("reuses the runtime's optimistic user id and paints unprompted ones", () => {
    const state = stateFor();
    state.pendingUserMessageItemIds.push("user-optimistic");

    const echoed = mapAll(state, [
      event("session.inbox.enqueued", {
        sessionID: SESSION,
        inboxID: "msg_user_1",
        item: { type: "user", payload: { text: "hi" }, delivery: "queue" },
      }),
    ]);
    expect(echoed).toEqual([]);
    expect(state.userItems.get("msg_user_1")).toBe("user-optimistic");

    const external = mapAll(state, [
      event("session.inbox.enqueued", {
        sessionID: SESSION,
        inboxID: "msg_user_2",
        item: { type: "user", payload: { text: "from elsewhere" }, delivery: "queue" },
      }),
    ]);
    expect(typesOf(external)).toEqual(["item.started", "item.completed"]);
    expect(external[0]).toMatchObject({
      itemType: "user_message",
      payload: { content: [{ kind: "text", text: "from elsewhere" }] },
    });

    const nonUser = mapAll(state, [
      event("session.inbox.enqueued", {
        sessionID: SESSION,
        inboxID: "msg_synth",
        item: { type: "synthetic", payload: { text: "compaction" }, delivery: "queue" },
      }),
    ]);
    expect(nonUser).toEqual([]);
  });

  it("streams a tool from input through progress to success", () => {
    const state = stateFor();
    const events = mapAll(state, [
      event("session.execution.started", { sessionID: SESSION }),
      event("session.tool.input.started", {
        sessionID: SESSION,
        assistantMessageID: ASSISTANT,
        id: "tool_1",
        name: "bash",
      }),
      event("session.tool.input.delta", {
        sessionID: SESSION,
        assistantMessageID: ASSISTANT,
        id: "tool_1",
        delta: '{"command":"ls',
      }),
      event("session.tool.input.delta", {
        sessionID: SESSION,
        assistantMessageID: ASSISTANT,
        id: "tool_1",
        delta: ' -la"}',
      }),
      event("session.tool.input.ended", {
        sessionID: SESSION,
        assistantMessageID: ASSISTANT,
        id: "tool_1",
        text: '{"command":"ls -la"}',
      }),
      event("session.tool.called", {
        sessionID: SESSION,
        assistantMessageID: ASSISTANT,
        id: "tool_1",
        input: { command: "ls -la" },
        executed: true,
      }),
      event("session.tool.progress", {
        sessionID: SESSION,
        assistantMessageID: ASSISTANT,
        id: "tool_1",
        metadata: { description: "listing files", stepCount: 2 },
      }),
      event("session.tool.success", {
        sessionID: SESSION,
        assistantMessageID: ASSISTANT,
        id: "tool_1",
        content: [{ type: "text", text: "file-a\nfile-b" }],
        executed: true,
      }),
      event("session.execution.succeeded", { sessionID: SESSION }),
    ]);

    expect(typesOf(events)).toEqual([
      "turn.started",
      "item.started",
      "item.updated", // input.ended parses the streamed JSON
      "item.updated", // tool.called
      "item.updated", // progress
      "item.updated", // success payload
      "item.completed",
      "turn.completed",
    ]);

    const started = events[1] as Extract<RuntimeEvent, { type: "item.started" }>;
    expect(started.itemType).toBe("command_execution");
    expect(started.payload).toMatchObject({ name: "bash", status: "running", command: "" });

    const updated = events.filter(
      (e): e is Extract<RuntimeEvent, { type: "item.updated" }> => e.type === "item.updated",
    );
    expect(updated[2]?.payload).toMatchObject({
      command: "ls -la",
      status: "running",
      progress: { description: "listing files", stepCount: 2 },
    });
    expect(updated[3]?.payload).toMatchObject({
      command: "ls -la",
      status: "success",
      result: "file-a\nfile-b",
      progress: { description: "listing files", stepCount: 2 },
    });
  });

  it("maps a failed tool call with an error message and no duplicate row", () => {
    const state = stateFor();
    const events = mapAll(state, [
      event("session.tool.failed", {
        sessionID: SESSION,
        assistantMessageID: ASSISTANT,
        id: "tool_1",
        error: { type: "ToolError", message: "boom" },
        content: [{ type: "text", text: "partial output" }],
        executed: true,
      }),
    ]);

    // Late results still open the row before closing it so the renderer sees
    // a typed item.
    expect(typesOf(events)).toEqual(["item.started", "item.completed"]);
    const started = events[0] as Extract<RuntimeEvent, { type: "item.started" }>;
    expect(started.payload).toMatchObject({ status: "error", errorMessage: "boom" });
    const completed = events[1] as Extract<RuntimeEvent, { type: "item.completed" }>;
    expect(completed.payload).toMatchObject({ status: "error", errorMessage: "boom" });
  });

  it("does not treat cumulative session billing totals as current context", () => {
    const state = stateFor();
    expect(
      mapOpenCodeEvent(
        event("session.usage.updated", {
          sessionID: SESSION,
          tokens: { input: 54536, output: 2782, reasoning: 623, cache: { read: 139724, write: 0 } },
        }),
        state,
      ),
    ).toEqual([]);
  });

  it("announces the model window once and stamps it on later step samples", () => {
    const state = stateFor();

    expect(setOpenCodeContextWindowTokens(state, 1_000_000)).toEqual([
      { type: "context.updated", threadId: "thread-1", usage: { maxTokens: 1_000_000 } },
    ]);
    // Unchanged and cleared windows emit nothing: a cleared value just stops
    // stamping the old model onto samples while the new window resolves.
    expect(setOpenCodeContextWindowTokens(state, 1_000_000)).toEqual([]);
    expect(setOpenCodeContextWindowTokens(state, undefined)).toEqual([]);

    setOpenCodeContextWindowTokens(state, 1_000_000);
    const events = mapAll(state, [
      event("session.step.ended", {
        sessionID: SESSION,
        assistantMessageID: ASSISTANT,
        tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      }),
    ]);
    expect(events.find((entry) => entry.type === "context.updated")).toMatchObject({
      usage: { usedTokens: 11, maxTokens: 1_000_000 },
    });
  });

  it("reports step usage once per step and feeds the context dock", () => {
    const state = stateFor();
    const tokens = { input: 100, output: 10, reasoning: 5, cache: { read: 3, write: 1 } };
    const first = mapAll(state, [
      event("session.step.ended", { sessionID: SESSION, assistantMessageID: ASSISTANT, tokens }),
      event("session.step.ended", { sessionID: SESSION, assistantMessageID: ASSISTANT, tokens }),
    ]);

    const spent = first.filter((e) => e.type === "usage.spent");
    expect(spent).toEqual([
      {
        type: "usage.spent",
        threadId: "thread-1",
        usage: {
          counterKind: "per-call",
          counter: 119,
          tokens: { input: 100, output: 15, cacheRead: 3, cacheWrite: 1 },
          scopeId: SESSION,
          epoch: 0,
          fresh: true,
          sampleId: ASSISTANT,
        },
      },
    ]);
    expect(first.filter((e) => e.type === "context.updated")).toHaveLength(2);

    expect(state.usageSpentMessages.has(ASSISTANT)).toBe(true);
    expect(state.usageScopeSampled).toBe(true);
  });

  it.each([{ input: 10 }, { input: 10, output: 5, reasoning: 0, cache: { read: 3 } }])(
    "keeps partial token categories unknown while retaining reported cost: %j",
    (tokens) => {
      const events = mapOpenCodeEvent(
        event("session.step.ended", {
          sessionID: SESSION,
          assistantMessageID: ASSISTANT,
          cost: 0.002,
          tokens,
        }),
        stateFor(),
      );
      const spent = events.find((mapped) => mapped.type === "usage.spent");
      expect(spent?.usage.counter).toBeGreaterThan(0);
      expect(spent?.usage.cost).toEqual({ amount: 0.002, currency: "USD" });
      expect(spent?.usage.tokens).toBeUndefined();
      expect(spent?.usage.model).toBeUndefined();
    },
  );

  it("retains step-reported USD cost and step model without overlapping the session total", () => {
    const events = mapAll(stateFor(), probeTurnEvents());
    const spent = events.filter((mapped) => mapped.type === "usage.spent");
    expect(spent).toHaveLength(1);
    expect(spent[0]?.usage.cost).toEqual({ amount: 0.00168105, currency: "USD" });
    expect(spent[0]?.usage.model).toBe("opencode-go/deepseek-v4.1-flash");
  });

  it("retains explicitly reported zero-token, zero-cost steps exactly once", () => {
    const state = stateFor();
    const step = event("session.step.ended", {
      sessionID: SESSION,
      assistantMessageID: ASSISTANT,
      finish: "stop",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    const events = mapOpenCodeEvent(step, state);
    expect(events.find((mapped) => mapped.type === "usage.spent")?.usage).toMatchObject({
      counter: 0,
      cost: { amount: 0, currency: "USD" },
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    expect(mapOpenCodeEvent(step, state).some((mapped) => mapped.type === "usage.spent")).toBe(
      false,
    );
  });

  it("opens a permission request and resolves it by reply kind", () => {
    const state = stateFor();
    const opened = mapAll(state, [
      event("permission.asked", {
        id: "perm_1",
        sessionID: SESSION,
        action: "bash",
        resources: ["ls -la", "rm -rf /"],
        save: ["ls *"],
        metadata: { description: "list the repo" },
      }),
    ]);
    expect(opened).toEqual([
      {
        type: "request.opened",
        threadId: "thread-1",
        requestId: "opencode-perm-perm_1",
        requestType: "command_execution_approval",
        payload: {
          summary: "Permission required",
          details: {
            toolName: "bash",
            displayName: "command",
            decisionReason: "OpenCode wants to run a command.",
            input: { command: "ls -la", commands: ["ls -la", "rm -rf /"] },
          },
          options: [
            { optionId: "reject", label: "Deny" },
            { optionId: "once", label: "Allow" },
            { optionId: "always", label: "Allow always" },
          ],
        },
      },
    ]);

    const replied = mapAll(state, [
      event("permission.replied", { sessionID: SESSION, requestID: "perm_1", reply: "once" }),
    ]);
    expect(replied).toEqual([
      {
        type: "request.resolved",
        threadId: "thread-1",
        requestId: "opencode-perm-perm_1",
        outcome: "accepted",
      },
    ]);
  });

  it("opens an edit permission as a file-change request without a save option", () => {
    const state = stateFor();
    const opened = mapAll(state, [
      event("permission.asked", {
        id: "perm_2",
        sessionID: SESSION,
        action: "edit",
        resources: ["src/a.ts"],
        metadata: {},
      }),
    ]);
    const request = opened[0] as Extract<RuntimeEvent, { type: "request.opened" }>;
    expect(request.requestType).toBe("file_change_approval");
    expect(request.payload.details).toMatchObject({
      toolName: "edit",
      input: { path: "src/a.ts" },
    });
    expect(request.payload.options).toEqual([
      { optionId: "reject", label: "Deny" },
      { optionId: "once", label: "Allow" },
    ]);
  });

  it("maps a V2 form into the shared typed form contract", () => {
    const state = stateFor();
    const opened = mapAll(state, [
      event("form.created", {
        sessionID: SESSION,
        form: {
          id: "form_1",
          sessionID: SESSION,
          title: "Deploy target",
          fields: [
            {
              key: "env",
              title: "Environment",
              description: "Where should this deploy?",
              type: "string",
              options: [
                { value: "prod", label: "Production", description: "Live site" },
                { value: "staging", label: "Staging" },
              ],
            },
          ],
        },
      }),
    ]);
    expect(opened).toEqual([
      {
        type: "request.opened",
        threadId: "thread-1",
        requestId: "opencode-form-form_1",
        requestType: "tool_user_input",
        payload: {
          summary: "Deploy target",
          details: {
            structuredElicitation: {
              mode: "form",
              message: "Deploy target",
              sourceText: "OpenCode",
              links: [],
              requestedSchema: {
                type: "object",
                required: ["env"],
                properties: {
                  env: {
                    type: "string",
                    title: "Environment",
                    description: "Where should this deploy?",
                    allowCustom: false,
                    oneOf: [
                      { const: "prod", title: "Production" },
                      { const: "staging", title: "Staging" },
                    ],
                  },
                },
              },
            },
          },
        },
      },
    ]);

    expect(
      mapAll(state, [
        event("form.replied", { sessionID: SESSION, id: "form_1", answer: { env: "prod" } }),
      ]),
    ).toEqual([
      {
        type: "request.resolved",
        threadId: "thread-1",
        requestId: "opencode-form-form_1",
        outcome: "answered",
      },
    ]);
    expect(mapAll(state, [event("form.cancelled", { sessionID: SESSION, id: "form_1" })])).toEqual([
      {
        type: "request.resolved",
        threadId: "thread-1",
        requestId: "opencode-form-form_1",
        outcome: "cancelled",
      },
    ]);
  });

  it("settles interrupted and failed executions with their open rows", () => {
    const state = stateFor();
    const interrupted = mapAll(state, [
      event("session.execution.started", { sessionID: SESSION }),
      event("session.text.delta", {
        sessionID: SESSION,
        assistantMessageID: ASSISTANT,
        ordinal: 0,
        delta: "partial",
      }),
      event("session.execution.interrupted", { sessionID: SESSION, reason: "user" }),
    ]);
    expect(typesOf(interrupted)).toEqual([
      "turn.started",
      "item.started",
      "content.delta",
      "item.completed", // assistant row closed
      "turn.completed",
    ]);
    expect(interrupted.at(-1)).toMatchObject({ state: "interrupted" });

    const failed = mapAll(state, [
      event("session.execution.started", { sessionID: SESSION }),
      event("session.execution.failed", {
        sessionID: SESSION,
        error: { type: "ProviderAuthError", message: "auth expired" },
      }),
    ]);
    expect(typesOf(failed)).toEqual(["turn.started", "turn.completed", "error"]);
    expect(failed.at(-1)).toMatchObject({ message: "auth expired" });

    // A new turn surfaces the same message again — the dedup is per turn.
    const repeat = mapAll(state, [
      event("session.execution.started", { sessionID: SESSION }),
      event("session.execution.failed", {
        sessionID: SESSION,
        error: { type: "ProviderAuthError", message: "auth expired" },
      }),
    ]);
    expect(typesOf(repeat)).toEqual(["turn.started", "turn.completed", "error"]);
  });

  it("treats an aborted step as a normal stop instead of an error", () => {
    const state = stateFor();
    // The server's own Stop sequence: running tools and the in-flight step
    // fail with `type: "aborted"`, then the execution reports the interrupt.
    const events = mapAll(state, [
      event("session.execution.started", { sessionID: SESSION }),
      event("session.text.delta", {
        sessionID: SESSION,
        assistantMessageID: ASSISTANT,
        ordinal: 0,
        delta: "partial",
      }),
      event("session.tool.input.started", {
        sessionID: SESSION,
        assistantMessageID: ASSISTANT,
        id: "call_1",
        name: "bash",
      }),
      event("session.tool.failed", {
        sessionID: SESSION,
        assistantMessageID: ASSISTANT,
        id: "call_1",
        error: { type: "aborted", message: "Tool execution interrupted" },
      }),
      event("session.step.failed", {
        sessionID: SESSION,
        assistantMessageID: ASSISTANT,
        error: { type: "aborted", message: "Step interrupted" },
      }),
      event("session.execution.interrupted", { sessionID: SESSION, reason: "user" }),
    ]);

    expect(events.filter((entry) => entry.type === "error")).toEqual([]);
    // Open rows still close, and the turn settles as an interruption.
    expect(events.filter((entry) => entry.type === "item.completed")).toHaveLength(2);
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", state: "interrupted" });
    expect(state.turnActive).toBe(false);
  });

  it("keeps reporting a real step failure after an aborted one", () => {
    const state = stateFor();
    // The guard is per event, never per turn: a non-abort step failure later
    // in the same execution still paints its row.
    const events = mapAll(state, [
      event("session.execution.started", { sessionID: SESSION }),
      event("session.step.failed", {
        sessionID: SESSION,
        assistantMessageID: "msg_aborted",
        error: { type: "aborted", message: "Step interrupted" },
      }),
      event("session.step.failed", {
        sessionID: SESSION,
        assistantMessageID: ASSISTANT,
        error: { type: "ProviderAuthError", message: "auth expired" },
      }),
      event("session.execution.failed", {
        sessionID: SESSION,
        error: { type: "ProviderAuthError", message: "auth expired" },
      }),
    ]);

    expect(events.filter((entry) => entry.type === "error")).toEqual([
      { type: "error", threadId: "thread-1", message: "auth expired" },
    ]);
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", state: "failed" });
  });

  it.each(["completed", "failed"] as const)(
    "keeps retry notices non-fatal when the turn ends %s",
    (outcome) => {
      const state = stateFor();
      const events = mapAll(state, [
        event("session.execution.started", { sessionID: SESSION }),
        event("session.retry.scheduled", {
          sessionID: SESSION,
          assistantMessageID: ASSISTANT,
          attempt: 2,
          at: 123,
          error: { type: "RateLimit", message: "slow down" },
        }),
      ]);
      expect(typesOf(events)).toEqual(["turn.started", "warning"]);
      expect(state.turnActive).toBe(true);

      const settled = mapAll(
        state,
        outcome === "failed"
          ? [
              event("session.step.failed", {
                sessionID: SESSION,
                assistantMessageID: ASSISTANT,
                error: { type: "RateLimit", message: "slow down" },
              }),
              event("session.execution.failed", {
                sessionID: SESSION,
                error: { type: "RateLimit", message: "slow down" },
              }),
            ]
          : [event("session.execution.succeeded", { sessionID: SESSION })],
      );
      // Retry warnings must not consume the dedup key for a later final error.
      expect(settled.filter((entry) => entry.type === "error")).toEqual(
        outcome === "failed" ? [{ type: "error", threadId: "thread-1", message: "slow down" }] : [],
      );
      expect(settled.at(-1)).toMatchObject({ type: "turn.completed", state: outcome });
      expect(state.turnActive).toBe(false);
    },
  );

  it("tolerates a stream that settles before its deltas (beta reordering)", () => {
    const state = stateFor();
    // `ended` without `started` or deltas: the assistant row still opens and
    // the full text lands.
    const first = mapAll(state, [
      event("session.text.ended", {
        sessionID: SESSION,
        assistantMessageID: ASSISTANT,
        ordinal: 0,
        text: "done",
      }),
    ]);
    expect(typesOf(first)).toEqual(["item.started", "content.delta"]);
    expect(first[1]).toMatchObject({ delta: "done", stream: "assistant_text" });

    // A repeated `ended` for the same ordinal is fully deduped.
    expect(
      mapAll(state, [
        event("session.text.ended", {
          sessionID: SESSION,
          assistantMessageID: ASSISTANT,
          ordinal: 0,
          text: "done",
        }),
      ]),
    ).toEqual([]);
  });

  it("tolerates out-of-order tools and unknown or foreign events", () => {
    const state = stateFor();

    // Progress for an unknown tool is dropped.
    expect(
      mapAll(state, [
        event("session.tool.progress", {
          sessionID: SESSION,
          assistantMessageID: ASSISTANT,
          id: "tool_missing",
          metadata: { description: "nope" },
        }),
      ]),
    ).toEqual([]);

    // Unknown event types fall through.
    expect(mapAll(state, [event("session.brand.new.event", { sessionID: SESSION })])).toEqual([]);

    // Another session's traffic on the shared server is ignored.
    expect(
      mapAll(state, [
        event("session.execution.started", { sessionID: "ses_other" }),
        event("permission.asked", {
          id: "perm_x",
          sessionID: "ses_other",
          action: "bash",
          resources: [],
        }),
      ]),
    ).toEqual([]);

    // Catalog/environment chrome carries no session id at all.
    expect(mapAll(state, [event("catalog.updated", {})])).toEqual([]);
  });

  it("closes open items and the turn on forced completion", () => {
    const state = stateFor();
    mapAll(state, [
      event("session.execution.started", { sessionID: SESSION }),
      event("session.tool.input.started", {
        sessionID: SESSION,
        assistantMessageID: ASSISTANT,
        id: "tool_1",
        name: "bash",
      }),
    ]);
    const events = closeOpenCodeItems(state);
    expect(typesOf(events)).toEqual(["item.completed", "turn.completed"]);
    expect(events[0]).toMatchObject({ payload: { status: "error" } });
    expect(events[1]).toMatchObject({ state: "interrupted" });
    expect(state.turnActive).toBe(false);
  });

  it("paints a steer message without touching the open turn", () => {
    const state = stateFor();
    mapAll(state, [event("session.execution.started", { sessionID: SESSION })]);
    const events = steerOpenCodeTurn(state, "focus on tests", undefined, "user-steer");
    expect(events).toEqual([
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "user-steer",
        itemType: "user_message",
        payload: { content: [{ kind: "text", text: "focus on tests" }] },
      },
      { type: "item.completed", threadId: "thread-1", itemId: "user-steer" },
    ]);
    expect(state.turnActive).toBe(true);
  });
});

describe("OpenCode tool rows for identifier-named native tools", () => {
  const toolEvent = (type: string, id: string, data: Record<string, unknown>) =>
    event(type, { sessionID: SESSION, assistantMessageID: ASSISTANT, id, ...data });

  it("renders a model-invoked skill load as the canonical skill row", () => {
    const state = stateFor();
    // Before the input streams the row is announced under the shared skill name.
    const started = mapAll(state, [
      toolEvent("session.tool.input.started", "call-skill", { name: "skill" }),
    ]);
    expect(started[0]).toMatchObject({
      type: "item.started",
      itemType: "tool_call",
      payload: { name: "Skill", status: "running" },
    });
    expect((started[0] as { payload: Record<string, unknown> }).payload).not.toHaveProperty("args");
    const events = mapAll(state, [
      toolEvent("session.tool.input.ended", "call-skill", {
        text: JSON.stringify({ id: "gh-cli" }),
      }),
      toolEvent("session.tool.success", "call-skill", {
        content: [{ type: "text", text: "<skill_content>" }],
        metadata: { name: "gh-cli", directory: "/skills/gh-cli" },
      }),
    ]);
    expect(events[0]).toMatchObject({
      type: "item.updated",
      payload: {
        name: "Skill",
        title: "Skill: gh-cli",
        args: { skill: "gh-cli", id: "gh-cli" },
      },
    });
    expect(events.at(-1)).toMatchObject({
      type: "item.completed",
      payload: { name: "Skill", title: "Skill: gh-cli", status: "success" },
    });
  });

  it("titles a Code Mode call with the tools its script invoked once it finishes", () => {
    const state = stateFor();
    const [started] = mapAll(state, [
      toolEvent("session.tool.input.started", "call-exec", { name: "execute" }),
    ]);
    expect(started).toMatchObject({
      payload: { name: "Execute", status: "running" },
    });
    // A running row's title must stay stable while it shimmers, so live
    // metadata never renames it; progress the row can show still applies.
    const progress = mapAll(state, [
      toolEvent("session.tool.progress", "call-exec", {
        metadata: { toolCalls: [{ tool: "poracode.gh_get_pr", status: "completed" }] },
      }),
      toolEvent("session.tool.progress", "call-exec", {
        metadata: {
          description: "calling poracode.git_status",
          toolCalls: [
            { tool: "poracode.gh_get_pr", status: "completed" },
            { tool: "poracode.git_status", status: "running" },
          ],
        },
      }),
    ]);
    expect(progress).toEqual([
      expect.objectContaining({
        type: "item.updated",
        payload: expect.objectContaining({
          name: "Execute",
          progress: { description: "calling poracode.git_status" },
        }),
      }),
    ]);
    const settled = mapAll(state, [
      toolEvent("session.tool.success", "call-exec", {
        content: [{ type: "text", text: '{"ok":true}' }],
        metadata: {
          toolCalls: [
            { tool: "poracode.gh_get_pr", status: "completed" },
            { tool: "search", status: "completed" },
            { tool: "poracode.read_thread", status: "completed" },
            { tool: "poracode.git_status", status: "completed" },
            { tool: "search", status: "completed" },
            { tool: "poracode.list_threads", status: "error" },
          ],
          truncated: false,
        },
      }),
    ]);
    // Repeated paths count once; the fourth and later calls fold into "+N".
    expect(settled.map((entry) => entry.type)).toEqual(["item.updated", "item.completed"]);
    expect(settled.at(-1)).toMatchObject({
      type: "item.completed",
      payload: {
        name: "Execute: poracode.gh_get_pr, search, poracode.read_thread +2",
        title: "Execute: poracode.gh_get_pr, search, poracode.read_thread +2",
        status: "success",
        result: '{"ok":true}',
      },
    });
  });

  it("titles a failed Code Mode call from its final metadata", () => {
    const state = stateFor();
    mapAll(state, [toolEvent("session.tool.input.started", "call-exec", { name: "execute" })]);
    const settled = mapAll(state, [
      toolEvent("session.tool.failed", "call-exec", {
        error: { type: "test", message: "script failed" },
        metadata: { toolCalls: [{ tool: "search", status: "error" }], error: true },
      }),
    ]);
    expect(settled.at(-1)).toMatchObject({
      type: "item.completed",
      payload: { name: "Execute: search", status: "error", errorMessage: "script failed" },
    });
  });

  it("keeps the question tool row, which is the only record of the exchange", () => {
    const state = stateFor();
    // No `question_answer` row is emitted for OpenCode forms, so the row may
    // not take a spelling the shared pane hides behind the question form.
    const [, completed] = mapAll(state, [
      toolEvent("session.tool.input.started", "call-q", { name: "question" }),
      toolEvent("session.tool.success", "call-q", {
        content: [{ type: "text", text: "answered" }],
      }),
    ]);
    const payload = (completed as { payload: Record<string, unknown> }).payload;
    expect(payload).toMatchObject({ name: "Question", title: "Question" });
    expect(isAskUserQuestionToolName(payload.name)).toBe(false);
    expect(
      isVisibleRuntimeItem({
        type: "tool_call",
        state: "completed",
        payload,
        streams: {},
      }),
    ).toBe(true);
  });

  it("extracts session ids from experimental.job.updated payloads and rejects empty ones", () => {
    expect(
      readOpenCodeEventSessionID(
        event("experimental.job.updated", {
          info: {
            kind: "shell",
            id: "sh_1",
            sessionID: "ses_job",
            status: "running",
            time: { started: 1 },
            shellID: "sh_1",
            command: "pwd",
          },
        }),
      ),
    ).toBe("ses_job");
    expect(
      readOpenCodeEventSessionID(
        event("experimental.job.updated", {
          info: { kind: "codemode", id: "cm_1", sessionID: "", status: "running" },
        }),
      ),
    ).toBeUndefined();
    expect(
      readOpenCodeEventSessionID(event("form.created", { form: { id: "f1", sessionID: "" } })),
    ).toBeUndefined();
  });
});
