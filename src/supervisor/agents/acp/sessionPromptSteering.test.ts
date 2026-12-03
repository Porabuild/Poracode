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

function runtimeEvents(listener: {
  onRuntimeEvent: { mock: { calls: unknown[][] } };
}): RuntimeEventRecord[] {
  return listener.onRuntimeEvent.mock.calls.map((call) => call[0] as RuntimeEventRecord);
}

function turnEvents(listener: { onRuntimeEvent: { mock: { calls: unknown[][] } } }, type: string) {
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
