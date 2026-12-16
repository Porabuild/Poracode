import { describe, expect, it, vi } from "vitest";
import type { PromptResponse } from "@agentclientprotocol/sdk/unstable";
import type { ThreadConfig } from "@/shared/contracts";
import type { AcpPromptSteering } from "./promptSteering";
import { mapAcpGoalSlashCommand } from "./canonicalMapping/goal";
import { makeConfigSyncSession } from "./sessionTestFixture";

const config: ThreadConfig = { model: "model-a" };

const steering: AcpPromptSteering = {
  isSupported: (initialize) =>
    (initialize.agentCapabilities?._meta as { steer?: boolean } | undefined)?.steer === true,
  requestMeta: { vendor: { steer: true } },
};

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type RuntimeEventRecord = { type: string; [key: string]: unknown };

function runtimeEvents(listener: { onRuntimeEvent: { calls: unknown[][] } }): RuntimeEventRecord[] {
  return listener.onRuntimeEvent.calls.map((call) => call[0] as RuntimeEventRecord);
}

function turnEvents(listener: { onRuntimeEvent: { calls: unknown[][] } }, type: string) {
  return runtimeEvents(listener).filter((event) => event.type === type);
}

async function advertisedSession() {
  const fixture = makeConfigSyncSession({ promptSteering: steering });
  fixture.connection.initialize.mockResolvedValueOnce({
    protocolVersion: 1,
    agentCapabilities: { _meta: { steer: true } },
  });
  await fixture.session.activate();
  return fixture;
}

describe("ACP prompt steering capability", () => {
  it("exposes steerTurn only when declared and advertised", async () => {
    const withoutOption = makeConfigSyncSession();
    await withoutOption.session.activate();
    expect(withoutOption.session.steerTurn).toBeUndefined();

    const notAdvertised = makeConfigSyncSession({ promptSteering: steering });
    await notAdvertised.session.activate();
    expect(notAdvertised.session.steerTurn).toBeUndefined();

    const advertised = await advertisedSession();
    expect(advertised.session.steerTurn).toBeTypeOf("function");
  });
});

describe("ACP prompt steering turn", () => {
  it("sends a marked prompt while the turn runs and completes after its answer", async () => {
    const { connection, listener, session } = await advertisedSession();
    const main = deferred<{ stopReason: string }>();
    const steer = deferred<{ stopReason: string }>();
    connection.prompt.mockReturnValueOnce(main.promise).mockReturnValueOnce(steer.promise);

    const turn = session.startTurn("first prompt", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));

    await session.steerTurn?.("steer text", config, undefined, { userMessageItemId: "user-steer" });
    expect(connection.prompt).toHaveBeenCalledTimes(2);
    expect(connection.prompt.mock.calls[1]?.[0]).toEqual({
      sessionId: "session-1",
      prompt: [{ type: "text", text: "steer text" }],
      _meta: steering.requestMeta,
    });
    expect(turnEvents(listener, "turn.started")).toHaveLength(1);
    expect(turnEvents(listener, "turn.completed")).toHaveLength(0);

    main.resolve({ stopReason: "end_turn" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(turnEvents(listener, "turn.completed")).toHaveLength(0);

    steer.resolve({ stopReason: "end_turn" });
    await turn;
    const completed = turnEvents(listener, "turn.completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ state: "completed" });
    expect(turnEvents(listener, "turn.started")).toHaveLength(1);
  });

  it("falls back to an ordinary turn when nothing is in flight", async () => {
    const { connection, listener, session } = await advertisedSession();

    await session.steerTurn?.("fresh prompt", config);

    expect(connection.prompt).toHaveBeenCalledTimes(1);
    expect(connection.prompt.mock.calls[0]?.[0]).not.toHaveProperty("_meta");
    expect(turnEvents(listener, "turn.started")).toHaveLength(1);
    expect(turnEvents(listener, "turn.completed")).toHaveLength(1);
  });

  it("resends a rejected steer as an ordinary prompt", async () => {
    const { connection, listener, session } = await advertisedSession();
    const main = deferred<{ stopReason: string }>();
    const steer = deferred<{ stopReason: string }>();
    connection.prompt.mockReturnValueOnce(main.promise).mockReturnValueOnce(steer.promise);

    const turn = session.startTurn("first prompt", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));
    await session.steerTurn?.("steer text", config);

    main.resolve({ stopReason: "end_turn" });
    steer.reject(new Error("turn closed"));
    await turn;

    expect(connection.prompt).toHaveBeenCalledTimes(3);
    expect(connection.prompt.mock.calls[2]?.[0]).toEqual({
      sessionId: "session-1",
      prompt: [{ type: "text", text: "steer text" }],
    });
    expect(turnEvents(listener, "turn.completed")).toHaveLength(1);
  });

  it("does not resend a steer after Stop cancels the turn", async () => {
    const { connection, listener, session } = await advertisedSession();
    const main = deferred<{ stopReason: string }>();
    const steer = deferred<{ stopReason: string }>();
    connection.prompt.mockReturnValueOnce(main.promise).mockReturnValueOnce(steer.promise);

    const turn = session.startTurn("first prompt", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));
    await session.steerTurn?.("steer text", config);
    await session.interruptTurn();

    main.resolve({ stopReason: "cancelled" });
    steer.reject(new Error("cancelled"));
    await turn;

    expect(connection.prompt).toHaveBeenCalledTimes(2);
    const completed = turnEvents(listener, "turn.completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ state: "cancelled" });
  });

  it("defers non-text steers until the running turn ends", async () => {
    const { connection, listener, session } = await advertisedSession();
    const main = deferred<{ stopReason: string }>();
    connection.prompt.mockReturnValueOnce(main.promise);

    const turn = session.startTurn("first prompt", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));
    await session.steerTurn?.("see attachment", config, [
      { kind: "attachment", path: "C:\\repo\\notes.txt", mimeType: "text/plain" },
    ]);

    // No marked prompt is sent while the non-text steer waits.
    expect(connection.prompt).toHaveBeenCalledTimes(1);

    main.resolve({ stopReason: "end_turn" });
    await turn;

    expect(connection.prompt).toHaveBeenCalledTimes(2);
    const resent = connection.prompt.mock.calls[1]?.[0];
    expect(resent).not.toHaveProperty("_meta");
    expect(resent?.prompt).toEqual([
      {
        type: "resource_link",
        uri: expect.stringContaining("notes.txt"),
        name: "notes.txt",
        mimeType: "text/plain",
      },
      { type: "text", text: "see attachment" },
    ]);
    expect(turnEvents(listener, "turn.completed")).toHaveLength(1);
  });

  it("joins a steer accepted while the drain awaits an earlier steer", async () => {
    const fixture = makeConfigSyncSession({
      promptSteering: steering,
      behavior: { promptUsageCounterKind: "per-call", promptUsageReportsContext: false },
    });
    fixture.connection.initialize.mockResolvedValueOnce({
      protocolVersion: 1,
      agentCapabilities: { _meta: { steer: true } },
    });
    await fixture.session.activate();
    const { connection, listener, session } = fixture;
    (session as unknown as Record<string, unknown>)["usageScopeId"] = "scope-1";

    const main = deferred<{ stopReason: string; usage: { totalTokens: number } }>();
    const steerOne = deferred<{ stopReason: string; usage: { totalTokens: number } }>();
    const steerTwo = deferred<{ stopReason: string; usage: { totalTokens: number } }>();
    connection.prompt
      .mockReturnValueOnce(main.promise as never)
      .mockReturnValueOnce(steerOne.promise as never)
      .mockReturnValueOnce(steerTwo.promise as never);

    const turn = session.startTurn("first prompt", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));
    await session.steerTurn?.("steer one", config);
    expect(connection.prompt).toHaveBeenCalledTimes(2);

    main.resolve({ stopReason: "end_turn", usage: { totalTokens: 10 } });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // promptInFlight stays true during the drain, so this joins the same turn.
    await session.steerTurn?.("steer two", config);
    expect(connection.prompt).toHaveBeenCalledTimes(3);
    expect(connection.prompt.mock.calls[1]?.[0]).toMatchObject({ _meta: steering.requestMeta });
    expect(connection.prompt.mock.calls[2]?.[0]).toMatchObject({ _meta: steering.requestMeta });

    steerOne.resolve({ stopReason: "end_turn", usage: { totalTokens: 20 } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(turnEvents(listener, "turn.completed")).toHaveLength(0);

    steerTwo.resolve({ stopReason: "end_turn", usage: { totalTokens: 30 } });
    await turn;

    expect(turnEvents(listener, "turn.completed")).toHaveLength(1);
    const turnId = turnEvents(listener, "turn.started")[0]?.["turnId"];
    const sampleIds = runtimeEvents(listener)
      .filter((event) => event.type === "usage.spent")
      .map((event) => (event["usage"] as { sampleId: string }).sampleId);
    expect(sampleIds).toEqual([
      `acp-prompt-v1:scope-1:0:${String(turnId)}`,
      `acp-prompt-v1:scope-1:0:${String(turnId)}:steer-1`,
      `acp-prompt-v1:scope-1:0:${String(turnId)}:steer-2`,
    ]);
  });

  it("paints the user row after closing open assistant content", async () => {
    const { connection, listener, session } = await advertisedSession();
    const main = deferred<{ stopReason: string }>();
    connection.prompt.mockReturnValueOnce(main.promise);

    const turn = session.startTurn("first prompt", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));
    session.handleSessionUpdate({
      sessionId: "session-1",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } },
    } as never);

    const assistantStart = runtimeEvents(listener).find(
      (event) => event.type === "item.started" && event["itemType"] === "assistant_message",
    );
    expect(assistantStart).toBeDefined();

    await session.steerTurn?.("steer text", config, undefined, { userMessageItemId: "user-steer" });

    const events = runtimeEvents(listener);
    const assistantCompletedIndex = events.findIndex(
      (event) => event.type === "item.completed" && event["itemId"] === assistantStart?.["itemId"],
    );
    const userStartedIndex = events.findIndex(
      (event) => event.type === "item.started" && event["itemId"] === "user-steer",
    );
    expect(assistantCompletedIndex).toBeGreaterThanOrEqual(0);
    expect(userStartedIndex).toBeGreaterThan(assistantCompletedIndex);

    main.resolve({ stopReason: "end_turn" });
    await turn;
  });

  it("paints the user row without closing open assistant content when the reply opens a new item", async () => {
    const fixture = makeConfigSyncSession({
      promptSteering: { ...steering, repliesInNewAssistantItem: true },
    });
    fixture.connection.initialize.mockResolvedValueOnce({
      protocolVersion: 1,
      agentCapabilities: { _meta: { steer: true } },
    });
    await fixture.session.activate();
    const { connection, listener, session } = fixture;
    const main = deferred<{ stopReason: string }>();
    connection.prompt.mockReturnValueOnce(main.promise);

    const turn = session.startTurn("first prompt", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));
    session.handleSessionUpdate({
      sessionId: "session-1",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } },
    } as never);

    const assistantStart = runtimeEvents(listener).find(
      (event) => event.type === "item.started" && event["itemType"] === "assistant_message",
    );
    expect(assistantStart).toBeDefined();

    await session.steerTurn?.("steer text", config, undefined, { userMessageItemId: "user-steer" });

    const events = runtimeEvents(listener);
    expect(
      events.some(
        (event) =>
          event.type === "item.completed" && event["itemId"] === assistantStart?.["itemId"],
      ),
    ).toBe(false);
    expect(
      events.some((event) => event.type === "item.started" && event["itemId"] === "user-steer"),
    ).toBe(true);
    expect(
      events.some((event) => event.type === "item.completed" && event["itemId"] === "user-steer"),
    ).toBe(true);

    main.resolve({ stopReason: "end_turn" });
    await turn;
  });
});

describe("ACP prompt usage sample identity hook", () => {
  const sampleIdHook = (response: PromptResponse): string | undefined =>
    typeof response._meta?.sampleId === "string" ? `native:${response._meta.sampleId}` : undefined;

  it("folds replies repeating one native sample and separates a new identity", async () => {
    const fixture = makeConfigSyncSession({
      promptSteering: steering,
      behavior: {
        promptUsageCounterKind: "per-call",
        promptUsageReportsContext: false,
        promptUsageSampleId: sampleIdHook,
      },
    });
    fixture.connection.initialize.mockResolvedValueOnce({
      protocolVersion: 1,
      agentCapabilities: { _meta: { steer: true } },
    });
    await fixture.session.activate();
    const { connection, listener, session } = fixture;
    (session as unknown as Record<string, unknown>)["usageScopeId"] = "scope-1";

    const usage = { totalTokens: 10 };
    const main = deferred<{ stopReason: string; usage: typeof usage; _meta: unknown }>();
    const steerOne = deferred<{ stopReason: string; usage: typeof usage; _meta: unknown }>();
    const steerTwo = deferred<{ stopReason: string; usage: typeof usage; _meta: unknown }>();
    connection.prompt
      .mockReturnValueOnce(main.promise as never)
      .mockReturnValueOnce(steerOne.promise as never)
      .mockReturnValueOnce(steerTwo.promise as never);

    const turn = session.startTurn("first prompt", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));
    await session.steerTurn?.("steer one", config);

    main.resolve({ stopReason: "end_turn", usage, _meta: { sampleId: "sample-a" } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await session.steerTurn?.("steer two", config);

    steerOne.resolve({ stopReason: "end_turn", usage, _meta: { sampleId: "sample-a" } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    steerTwo.resolve({ stopReason: "end_turn", usage, _meta: { sampleId: "sample-b" } });
    await turn;

    const sampleIds = runtimeEvents(listener)
      .filter((event) => event.type === "usage.spent")
      .map((event) => (event["usage"] as { sampleId: string }).sampleId);
    expect(sampleIds).toEqual([
      "acp-prompt-v1:scope-1:0:native:sample-a",
      "acp-prompt-v1:scope-1:0:native:sample-a",
      "acp-prompt-v1:scope-1:0:native:sample-b",
    ]);
  });

  it("keeps the per-turn/per-steer fallback when the hook finds no identity", async () => {
    const fixture = makeConfigSyncSession({
      promptSteering: steering,
      behavior: {
        promptUsageCounterKind: "per-call",
        promptUsageReportsContext: false,
        promptUsageSampleId: sampleIdHook,
      },
    });
    fixture.connection.initialize.mockResolvedValueOnce({
      protocolVersion: 1,
      agentCapabilities: { _meta: { steer: true } },
    });
    await fixture.session.activate();
    const { connection, listener, session } = fixture;
    (session as unknown as Record<string, unknown>)["usageScopeId"] = "scope-1";

    const usage = { totalTokens: 10 };
    const main = deferred<{ stopReason: string; usage: typeof usage }>();
    const steer = deferred<{ stopReason: string; usage: typeof usage }>();
    connection.prompt
      .mockReturnValueOnce(main.promise as never)
      .mockReturnValueOnce(steer.promise as never);

    const turn = session.startTurn("first prompt", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));
    await session.steerTurn?.("steer one", config);

    main.resolve({ stopReason: "end_turn", usage });
    await new Promise((resolve) => setTimeout(resolve, 0));
    steer.resolve({ stopReason: "end_turn", usage });
    await turn;

    const turnId = turnEvents(listener, "turn.started")[0]?.["turnId"];
    const sampleIds = runtimeEvents(listener)
      .filter((event) => event.type === "usage.spent")
      .map((event) => (event["usage"] as { sampleId: string }).sampleId);
    expect(sampleIds).toEqual([
      `acp-prompt-v1:scope-1:0:${String(turnId)}`,
      `acp-prompt-v1:scope-1:0:${String(turnId)}:steer-1`,
    ]);
    expect(sampleIds[0]).not.toBe(sampleIds[1]);
  });

  it("maps /goal slash commands during steerRunningTurn when goalCommandMapper is configured", async () => {
    const { connection, listener, session } = await advertisedSession();
    (session as unknown as Record<string, unknown>)["goalCommandMapper"] = mapAcpGoalSlashCommand;
    const main = deferred<{ stopReason: string }>();
    const steer = deferred<{ stopReason: string }>();
    connection.prompt.mockReturnValueOnce(main.promise).mockReturnValueOnce(steer.promise);

    const turn = session.startTurn("/goal set Ship steering test", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));

    await session.steerTurn?.("/goal clear", config, undefined, { userMessageItemId: "u-clear" });

    const goalEvents = runtimeEvents(listener).filter(
      (event) =>
        (event.type === "item.started" && event["itemType"] === "goal") ||
        (event.type === "item.updated" &&
          (event["payload"] as { action?: string } | undefined)?.action === "cleared"),
    );
    expect(goalEvents.map((event) => event.type)).toEqual(["item.started", "item.updated"]);
    expect(goalEvents[0]).toMatchObject({
      type: "item.started",
      itemType: "goal",
      payload: {
        action: "set",
        objective: "Ship steering test",
        status: "active",
      },
    });
    expect(goalEvents[1]).toMatchObject({
      type: "item.updated",
      payload: {
        action: "cleared",
      },
    });

    main.resolve({ stopReason: "end_turn" });
    steer.resolve({ stopReason: "end_turn" });
    await turn;
  });
});

describe("held-prompt supersession and non-text steering", () => {
  const supersedingSteering: AcpPromptSteering = {
    ...steering,
    supersedesHeldPrompt: true,
    supportsNonTextPrompt: true,
  };

  async function supersedingSession(
    extraBehavior?: Record<string, unknown>,
    extraOverrides?: { isDroppedSessionError?: (error: unknown) => boolean },
  ) {
    const fixture = makeConfigSyncSession({
      promptSteering: supersedingSteering,
      behavior: {
        promptUsageCounterKind: "per-call",
        promptUsageReportsContext: false,
        ...extraBehavior,
      },
      ...extraOverrides,
    });
    fixture.connection.initialize.mockResolvedValueOnce({
      protocolVersion: 1,
      agentCapabilities: { _meta: { steer: true } },
    });
    await fixture.session.activate();
    (fixture.session as unknown as Record<string, unknown>)["usageScopeId"] = "scope-1";
    return fixture;
  }

  function advertiseModelOptions(session: {
    handleSessionUpdate(params: { update: unknown }): void;
  }) {
    session.handleSessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "config_option_update",
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            currentValue: "model-a",
            options: [
              { value: "model-a", name: "Model A" },
              { value: "model-b", name: "Model B" },
            ],
          },
        ],
      },
    } as never);
  }

  it("sends a steer immediately during an orphan wakeup over a held background-wait prompt", async () => {
    const { connection, listener, session } = await supersedingSession();
    const held = deferred<{ stopReason: string; usage: { totalTokens: number } }>();
    const steerReply = deferred<{ stopReason: string; usage: { totalTokens: number } }>();
    connection.prompt
      .mockReturnValueOnce(held.promise as never)
      .mockReturnValueOnce(steerReply.promise as never);

    const turn1 = session.startTurn("start background task", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));

    // Background command + plan + text reply -> background hold -> idle.
    session.handleSessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "plan",
        entries: [{ content: "Watch task", status: "in_progress" }],
      },
    } as never);
    session.handleSessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "bg-cmd-1",
        title: "sleep 30",
        kind: "execute",
        status: "in_progress",
        rawInput: { command: "sleep 30" },
      },
    } as never);
    session.handleSessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Started." },
      },
    } as never);
    expect(session.holdTurnForBackgroundWork()).toBe(true);

    // Background task wakes the agent up inside an orphan turn (working).
    session.handleSessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Woke up to check task..." },
      },
    } as never);
    expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "working", attention: "working" }]);

    // User steers while the orphan turn is working and prompt 1 is still held.
    let submitted = false;
    const steerTurn = session.steerTurn?.("steer immediately", config, undefined, {
      userMessageItemId: "user-steer-1",
      onPromptSubmitted: () => {
        submitted = true;
      },
    });
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(2));
    expect(connection.cancel).not.toHaveBeenCalled();

    // Server resolves the held prompt as soon as the new prompt arrives, then answers prompt 2.
    held.resolve({ stopReason: "end_turn", usage: { totalTokens: 100 } });
    await turn1;
    // Turn 2 is STILL running — late resolution of Turn 1 must not paint idle or seal the plan.
    expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "working", attention: "working" }]);

    session.handleSessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "STEER_ACK" },
      },
    } as never);
    expect(submitted).toBe(true);
    steerReply.resolve({ stopReason: "end_turn", usage: { totalTokens: 25 } });
    await steerTurn;

    expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "idle", attention: "none" }]);
    const spentTotals = runtimeEvents(listener)
      .filter((event) => event.type === "usage.spent")
      .map((event) => (event["usage"] as { counter: number }).counter);
    expect(spentTotals).toEqual([100, 25]);
    // Plan item was preserved across the hold and sealed cleanly once Turn 2 completed.
    expect(
      runtimeEvents(listener).filter(
        (event) => event.type === "item.completed" && String(event["itemId"]).startsWith("plan-"),
      ),
    ).toHaveLength(1);
  });

  it("sends an idle follow-up immediately during background-wait hold without waiting for held resolution", async () => {
    const { connection, listener, session } = await supersedingSession();
    const held = deferred<{ stopReason: string }>();
    const followUp = deferred<{ stopReason: string }>();
    connection.prompt.mockReturnValueOnce(held.promise).mockReturnValueOnce(followUp.promise);

    const turn1 = session.startTurn("launch timer", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));
    expect(session.holdTurnForBackgroundWork()).toBe(true);

    const turn2 = session.startTurn("idle follow-up", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(2));

    // Held prompt rejects late after Turn 2 took ownership — must NOT fail Turn 2.
    held.reject(new Error("superseded"));
    await turn1;
    expect(runtimeEvents(listener).some((event) => event.type === "error")).toBe(false);

    followUp.resolve({ stopReason: "end_turn" });
    await turn2;
    expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "idle", attention: "none" }]);
  });

  it("supports chained background holds and wakes a queued startTurn as soon as the active turn holds", async () => {
    const { connection, listener, session } = await supersedingSession();
    const p1 = deferred<{ stopReason: string }>();
    const p2 = deferred<{ stopReason: string }>();
    const p3 = deferred<{ stopReason: string }>();
    connection.prompt
      .mockReturnValueOnce(p1.promise)
      .mockReturnValueOnce(p2.promise)
      .mockReturnValueOnce(p3.promise);

    // Turn 1 starts, Turn 2 queues behind it before hold; once Turn 1 holds, Turn 2 wakes immediately.
    const t1 = session.startTurn("turn 1", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));
    const t2 = session.startTurn("turn 2", config);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(connection.prompt).toHaveBeenCalledTimes(1);

    expect(session.holdTurnForBackgroundWork()).toBe(true);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(2));
    p1.resolve({ stopReason: "end_turn" });
    await t1;

    // Turn 2 also enters background-wait hold, then Turn 3 supersedes Turn 2.
    expect(session.holdTurnForBackgroundWork()).toBe(true);
    const t3 = session.startTurn("turn 3", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(3));

    p2.reject(new Error("late failure on superseded turn 2"));
    await t2;
    expect(runtimeEvents(listener).some((event) => event.type === "error")).toBe(false);

    p3.resolve({ stopReason: "end_turn" });
    await t3;
    expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "idle", attention: "none" }]);
  });

  it("retires a held steer inside drainPendingSteers cleanly when superseded by a newer turn", async () => {
    const { connection, listener, session } = await supersedingSession();
    const main = deferred<{ stopReason: string; usage: { totalTokens: number } }>();
    const steer = deferred<{ stopReason: string; usage: { totalTokens: number } }>();
    const nextTurn = deferred<{ stopReason: string; usage: { totalTokens: number } }>();
    connection.prompt
      .mockReturnValueOnce(main.promise as never)
      .mockReturnValueOnce(steer.promise as never)
      .mockReturnValueOnce(nextTurn.promise as never);

    const t1 = session.startTurn("turn 1", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));
    await session.steerTurn?.("steer launching bg task", config);
    expect(connection.prompt).toHaveBeenCalledTimes(2);

    // A steer sitting in pendingSteers prevents holding until drain starts it.
    expect(session.holdTurnForBackgroundWork()).toBe(false);

    // Main finishes; drainPendingSteers awaits steer. Now the steer itself enters hold.
    main.resolve({ stopReason: "end_turn", usage: { totalTokens: 10 } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(session.holdTurnForBackgroundWork()).toBe(true);

    // User sends Turn 2 while the steer's prompt is held.
    const t2 = session.startTurn("turn 2", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(3));

    // Even if the superseded steer rejects, drainPendingSteers must NOT resend it over Turn 2.
    steer.reject(new Error("superseded"));
    await t1;
    expect(connection.prompt).toHaveBeenCalledTimes(3);

    nextTurn.resolve({ stopReason: "end_turn", usage: { totalTokens: 30 } });
    await t2;
    expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "idle", attention: "none" }]);
  });

  it("sends non-text steers concurrently when supportsNonTextPrompt is true", async () => {
    const { connection, session } = await supersedingSession();
    const main = deferred<{ stopReason: string }>();
    const steer = deferred<{ stopReason: string }>();
    connection.prompt.mockReturnValueOnce(main.promise).mockReturnValueOnce(steer.promise);

    const turn = session.startTurn("first prompt", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));

    await session.steerTurn?.("see attachment", config, [
      { kind: "attachment", path: "C:\\repo\\notes.txt", mimeType: "text/plain" },
    ]);

    expect(connection.prompt).toHaveBeenCalledTimes(2);
    expect(connection.prompt.mock.calls[1]?.[0]).toEqual({
      sessionId: "session-1",
      prompt: [
        {
          type: "resource_link",
          uri: expect.stringContaining("notes.txt"),
          name: "notes.txt",
          mimeType: "text/plain",
        },
        { type: "text", text: "see attachment" },
      ],
      _meta: steering.requestMeta,
    });

    main.resolve({ stopReason: "end_turn" });
    steer.resolve({ stopReason: "end_turn" });
    await turn;
  });

  it("keeps queuing behind held prompts when supersedesHeldPrompt is not enabled", async () => {
    const fixture = makeConfigSyncSession({ promptSteering: steering });
    fixture.connection.initialize.mockResolvedValueOnce({
      protocolVersion: 1,
      agentCapabilities: { _meta: { steer: true } },
    });
    await fixture.session.activate();
    const { connection, session } = fixture;
    const held = deferred<{ stopReason: string }>();
    connection.prompt.mockReturnValueOnce(held.promise);

    const t1 = session.startTurn("launch bg", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));
    expect(session.holdTurnForBackgroundWork()).toBe(true);

    const t2 = session.startTurn("follow-up", config);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(connection.prompt).toHaveBeenCalledTimes(1);

    held.resolve({ stopReason: "end_turn" });
    await t2;
    await t1;
    expect(connection.prompt).toHaveBeenCalledTimes(2);
  });

  it("gates held-prompt supersession on initialize negotiation even when declared", async () => {
    const fixture = makeConfigSyncSession({ promptSteering: supersedingSteering });
    // Initialize response omits steer capability advertisement -> steerTurn stays undefined.
    await fixture.session.activate();
    expect(fixture.session.steerTurn).toBeUndefined();

    const { connection, session } = fixture;
    const held = deferred<{ stopReason: string }>();
    connection.prompt.mockReturnValueOnce(held.promise);

    const t1 = session.startTurn("launch bg", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));
    expect(session.holdTurnForBackgroundWork()).toBe(true);

    const t2 = session.startTurn("follow-up", config);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(connection.prompt).toHaveBeenCalledTimes(1);

    held.resolve({ stopReason: "end_turn" });
    await t2;
    await t1;
    expect(connection.prompt).toHaveBeenCalledTimes(2);
  });

  it("preserves FIFO ordering when a turn queues before hold and another arrives before its microtask", async () => {
    const { connection, session } = await supersedingSession();
    const p1 = deferred<{ stopReason: string }>();
    const p2 = deferred<{ stopReason: string }>();
    const p3 = deferred<{ stopReason: string }>();
    connection.prompt
      .mockReturnValueOnce(p1.promise)
      .mockReturnValueOnce(p2.promise)
      .mockReturnValueOnce(p3.promise);

    const t1 = session.startTurn("first", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));

    // Turn 2 enters the serialization queue behind active Turn 1.
    const t2 = session.startTurn("second", config);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(connection.prompt).toHaveBeenCalledTimes(1);

    // Turn 1 enters background hold (releasing Turn 2's barrier), and Turn 3
    // arrives synchronously before Turn 2's microtask resumes.
    expect(session.holdTurnForBackgroundWork()).toBe(true);
    const t3 = session.startTurn("third", config);

    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(2));
    expect(connection.prompt.mock.calls[1]?.[0]).toMatchObject({
      prompt: [{ type: "text", text: "second" }],
    });

    p2.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(3));
    expect(connection.prompt.mock.calls[2]?.[0]).toMatchObject({
      prompt: [{ type: "text", text: "third" }],
    });

    p3.resolve({ stopReason: "end_turn" });
    p1.resolve({ stopReason: "end_turn" });
    await Promise.all([t1, t2, t3]);
  });

  it("restores held-prompt state on pre-prompt config failure and settles late held resolution/rejection cleanly", async () => {
    const { connection, listener, session } = await supersedingSession(
      { strictConfigSelection: true },
      { isDroppedSessionError: (error) => error instanceof Error && error.message === "dropped" },
    );
    advertiseModelOptions(session);

    const held = deferred<{ stopReason: string; usage?: { totalTokens: number } }>();
    const nextPrompt = deferred<{ stopReason: string }>();
    connection.prompt
      .mockReturnValueOnce(held.promise as never)
      .mockReturnValueOnce(nextPrompt.promise as never);

    const t1 = session.startTurn("start bg", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));
    expect(session.holdTurnForBackgroundWork()).toBe(true);

    // Next turn fails in config sync before issuing a prompt on the wire.
    connection.setSessionConfigOption.mockRejectedValueOnce(new Error("transient config error"));
    await expect(session.startTurn("switch model", { model: "model-b" })).rejects.toMatchObject({
      name: "AcpConfigSelectionError",
    });
    expect(connection.prompt).toHaveBeenCalledTimes(1);

    // Held-prompt state is restored: an orphan post-task report still opens cleanly
    // and resolves cancelled when the held prompt later settles as dropped.
    session.handleSessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "late failure report" },
      },
    } as never);
    held.reject(new Error("dropped"));
    await t1;

    const completed = turnEvents(listener, "turn.completed");
    expect(completed.at(-1)).toMatchObject({ state: "cancelled" });
    expect(listener.onClose.calls.length).toBeGreaterThanOrEqual(1);
  });

  it("cancels an in-flight held prompt when interruptTurn lands during follow-up config sync", async () => {
    const { connection, listener, session } = await supersedingSession();
    advertiseModelOptions(session);

    const held = deferred<{ stopReason: string }>();
    const pendingConfig = deferred<{ configOptions: unknown[] }>();
    connection.prompt.mockReturnValueOnce(held.promise);
    connection.setSessionConfigOption.mockReturnValueOnce(pendingConfig.promise as never);

    const t1 = session.startTurn("start bg", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));
    expect(session.holdTurnForBackgroundWork()).toBe(true);

    const t2 = session.startTurn("follow-up with config", { model: "model-b" });
    await vi.waitFor(() => expect(connection.setSessionConfigOption).toHaveBeenCalledOnce());

    // Stop while t2 is awaiting applyCurrentConfig must cancel the still-held wire prompt.
    await session.interruptTurn();
    expect(connection.cancel).toHaveBeenCalledTimes(1);

    pendingConfig.resolve({
      configOptions: [
        {
          id: "model",
          category: "model",
          type: "select",
          currentValue: "model-b",
          options: [
            { value: "model-a", name: "Model A" },
            { value: "model-b", name: "Model B" },
          ],
        },
      ],
    });
    await t2;
    expect(connection.prompt).toHaveBeenCalledTimes(1);
    expect(turnEvents(listener, "turn.completed").at(-1)).toMatchObject({ state: "cancelled" });

    // Late resolution of the cancelled held prompt clears heldPromptGeneration cleanly.
    session.handleSessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "cancelled report" },
      },
    } as never);
    held.resolve({ stopReason: "cancelled" });
    await t1;

    expect((session as unknown as { agentWorkInFlight: boolean }).agentWorkInFlight).toBe(false);
    expect(turnEvents(listener, "turn.completed").at(-1)).toMatchObject({ state: "cancelled" });
  });

  it("falls back to startTurn from steerRunningTurn if hold fires while preparing outbound blocks", async () => {
    const { connection, listener, session } = await supersedingSession();
    const main = deferred<{ stopReason: string }>();
    const followUp = deferred<{ stopReason: string }>();
    connection.prompt.mockReturnValueOnce(main.promise).mockReturnValueOnce(followUp.promise);

    const t1 = session.startTurn("launch task", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));

    const prep = deferred<Array<{ type: "text"; text: string }>>();
    const originalOutbound = (
      session as unknown as {
        outboundPromptBlocks: (...args: unknown[]) => Promise<unknown[]>;
      }
    ).outboundPromptBlocks.bind(session);
    const spy = vi
      .spyOn(
        session as unknown as { outboundPromptBlocks: (...args: unknown[]) => Promise<unknown[]> },
        "outboundPromptBlocks",
      )
      .mockImplementationOnce(async () => prep.promise)
      .mockImplementation((...args: unknown[]) => originalOutbound(...args));

    const steerPromise = session.steerTurn?.("follow up", config, undefined, {
      userMessageItemId: "user-steer-row",
    });
    await vi.waitFor(() => expect(spy).toHaveBeenCalledOnce());

    expect(session.holdTurnForBackgroundWork()).toBe(true);
    prep.resolve([{ type: "text", text: "follow up" }]);

    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(2));
    // Fallback sent an ordinary prompt (without steer _meta) and preserved userMessageItemId.
    expect(connection.prompt.mock.calls[1]?.[0]).toEqual({
      sessionId: "session-1",
      prompt: [{ type: "text", text: "follow up" }],
    });
    const userMessages = runtimeEvents(listener).filter(
      (event) => event.type === "item.started" && event.itemType === "user_message",
    );
    expect(userMessages.at(-1)).toMatchObject({ itemId: "user-steer-row" });

    followUp.resolve({ stopReason: "end_turn" });
    main.resolve({ stopReason: "end_turn" });
    await Promise.all([t1, steerPromise]);
  });

  it("attributes usage for late-resolving held steers and resent steers when superseded", async () => {
    const sampleIds = (listener: { onRuntimeEvent: { calls: unknown[][] } }) =>
      runtimeEvents(listener)
        .filter((event) => event.type === "usage.spent")
        .map((event) => (event["usage"] as { sampleId?: string } | undefined)?.sampleId ?? "");

    // 1. Late-resolving folded steer after held-prompt supersession.
    const lateFixture = await supersedingSession();
    const lateMain = deferred<{ stopReason: string; usage: { totalTokens: number } }>();
    const lateSteer = deferred<{ stopReason: string; usage: { totalTokens: number } }>();
    const lateNext = deferred<{ stopReason: string; usage: { totalTokens: number } }>();
    lateFixture.connection.prompt
      .mockReturnValueOnce(lateMain.promise as never)
      .mockReturnValueOnce(lateSteer.promise as never)
      .mockReturnValueOnce(lateNext.promise as never);

    const lateT1 = lateFixture.session.startTurn("turn 1", config);
    await vi.waitFor(() => expect(lateFixture.connection.prompt).toHaveBeenCalledTimes(1));
    await lateFixture.session.steerTurn?.("steer 1", config);
    lateMain.resolve({ stopReason: "end_turn", usage: { totalTokens: 10 } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(lateFixture.session.holdTurnForBackgroundWork()).toBe(true);

    const lateT2 = lateFixture.session.startTurn("turn 2", config);
    await vi.waitFor(() => expect(lateFixture.connection.prompt).toHaveBeenCalledTimes(3));
    lateSteer.resolve({ stopReason: "end_turn", usage: { totalTokens: 12 } });
    await lateT1;
    expect(sampleIds(lateFixture.listener).some((id) => id.endsWith(":steer-1"))).toBe(true);
    lateNext.resolve({ stopReason: "end_turn", usage: { totalTokens: 20 } });
    await lateT2;

    // 2. Late-resolving resent steer after rejected steer + held-prompt supersession.
    const { connection, listener, session } = await supersedingSession();
    const main = deferred<{ stopReason: string; usage: { totalTokens: number } }>();
    const steer = deferred<{ stopReason: string; usage: { totalTokens: number } }>();
    const resent = deferred<{ stopReason: string; usage: { totalTokens: number } }>();
    const nextTurn = deferred<{ stopReason: string; usage: { totalTokens: number } }>();
    connection.prompt
      .mockReturnValueOnce(main.promise as never)
      .mockReturnValueOnce(steer.promise as never)
      .mockReturnValueOnce(resent.promise as never)
      .mockReturnValueOnce(nextTurn.promise as never);

    const t1 = session.startTurn("turn 1", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));
    await session.steerTurn?.("steer 1", config);

    main.resolve({ stopReason: "end_turn", usage: { totalTokens: 10 } });
    // Rejected steer resends as a prompt inside drainPendingSteers.
    steer.reject(new Error("unfolded"));
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(3));

    // Resent steer holds and is superseded by Turn 2.
    expect(session.holdTurnForBackgroundWork()).toBe(true);
    const t2 = session.startTurn("turn 2", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(4));

    // Resent steer resolves late after supersession -> still records :steer-1 usage without clobbering Turn 2.
    resent.resolve({ stopReason: "end_turn", usage: { totalTokens: 25 } });
    await t1;
    expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "working", attention: "working" }]);

    nextTurn.resolve({ stopReason: "end_turn", usage: { totalTokens: 40 } });
    await t2;

    expect(sampleIds(listener).some((id) => id.endsWith(":steer-1"))).toBe(true);
    expect(listener.onUpdate.calls.at(-1)).toEqual([{ status: "idle", attention: "none" }]);
  });

  it("retires heldPromptGeneration and orphan turns when a superseded held steer resolves after pre-prompt config failure", async () => {
    const { connection, listener, session } = await supersedingSession({
      strictConfigSelection: true,
    });
    advertiseModelOptions(session);

    const main = deferred<{ stopReason: string; usage: { totalTokens: number } }>();
    const steer = deferred<{ stopReason: string; usage: { totalTokens: number } }>();
    connection.prompt
      .mockReturnValueOnce(main.promise as never)
      .mockReturnValueOnce(steer.promise as never);

    const t1 = session.startTurn("turn 1", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));
    await session.steerTurn?.("steer bg", config);

    main.resolve({ stopReason: "end_turn", usage: { totalTokens: 10 } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(session.holdTurnForBackgroundWork()).toBe(true);

    // Superseding Turn 2 aborts in applyCurrentConfig -> held state restored for Turn 1's steer.
    connection.setSessionConfigOption.mockRejectedValueOnce(new Error("transient config error"));
    await expect(session.startTurn("turn 2", { model: "model-b" })).rejects.toMatchObject({
      name: "AcpConfigSelectionError",
    });

    session.handleSessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "post-task summary" },
      },
    } as never);
    steer.resolve({ stopReason: "end_turn", usage: { totalTokens: 15 } });
    await t1;

    expect((session as unknown as { agentWorkInFlight: boolean }).agentWorkInFlight).toBe(false);
    expect(turnEvents(listener, "turn.completed").at(-1)).toMatchObject({ state: "completed" });
  });

  it("does not resend a rejected held steer onto an idle turn and closes orphan reports as cancelled", async () => {
    const { connection, listener, session } = await supersedingSession();
    const main = deferred<{ stopReason: string; usage: { totalTokens: number } }>();
    const steer = deferred<{ stopReason: string; usage: { totalTokens: number } }>();
    connection.prompt
      .mockReturnValueOnce(main.promise as never)
      .mockReturnValueOnce(steer.promise as never);

    const t1 = session.startTurn("turn 1", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));
    await session.steerTurn?.("steer bg", config);

    main.resolve({ stopReason: "end_turn", usage: { totalTokens: 10 } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(session.holdTurnForBackgroundWork()).toBe(true);

    session.handleSessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "partial report" },
      },
    } as never);
    steer.reject(new Error("held steer aborted"));
    await t1;

    expect(connection.prompt).toHaveBeenCalledTimes(2);
    expect((session as unknown as { agentWorkInFlight: boolean }).agentWorkInFlight).toBe(false);
    expect(turnEvents(listener, "turn.completed").at(-1)).toMatchObject({ state: "cancelled" });
  });
});
