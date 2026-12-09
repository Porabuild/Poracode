import { describe, expect, it, vi } from "vitest";
import type { InitializeResponse } from "@agentclientprotocol/sdk/unstable";
import type { ThreadConfig } from "@/shared/contracts";
import { makeConfigSyncSession } from "../acp/sessionTestFixture";
import { FACTORY_ACP_PROMPT_STEERING } from "./promptSteering";

const config: ThreadConfig = { model: "model-a" };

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

const initialize = (agentCapabilities: unknown): InitializeResponse =>
  ({ protocolVersion: 1, agentCapabilities }) as InitializeResponse;

describe("FACTORY_ACP_PROMPT_STEERING declaration", () => {
  it("accepts only agentCapabilities._meta.factory.promptWhileRunning === true", () => {
    expect(
      FACTORY_ACP_PROMPT_STEERING.isSupported(
        initialize({ _meta: { factory: { promptWhileRunning: true } } }),
      ),
    ).toBe(true);
  });

  it.each([
    ["absent _meta", {}],
    ["null _meta", { _meta: null }],
    ["array _meta", { _meta: ["factory"] }],
    ["primitive _meta", { _meta: "factory" }],
    ["absent factory", { _meta: {} }],
    ["other factory key", { _meta: { factory: { other: true } } }],
    ["null factory", { _meta: { factory: null } }],
    ["array factory", { _meta: { factory: ["promptWhileRunning"] } }],
    ["primitive factory", { _meta: { factory: "promptWhileRunning" } }],
    ["false flag", { _meta: { factory: { promptWhileRunning: false } } }],
    ["string flag", { _meta: { factory: { promptWhileRunning: "true" } } }],
    ["number flag", { _meta: { factory: { promptWhileRunning: 1 } } }],
  ])("rejects %s", (_label, agentCapabilities) => {
    expect(FACTORY_ACP_PROMPT_STEERING.isSupported(initialize(agentCapabilities))).toBe(false);
  });

  it("rejects the flag on the WRONG top-level result._meta location", () => {
    const response = {
      protocolVersion: 1,
      agentCapabilities: {},
      _meta: { factory: { promptWhileRunning: true } },
    } as unknown as InitializeResponse;
    expect(FACTORY_ACP_PROMPT_STEERING.isSupported(response)).toBe(false);
  });

  it("marks steers with factory delivery meta and keeps the default reply ordering", () => {
    expect(FACTORY_ACP_PROMPT_STEERING.requestMeta).toEqual({ factory: { delivery: "steer" } });
    expect(FACTORY_ACP_PROMPT_STEERING.repliesInNewAssistantItem).toBeUndefined();
  });
});

describe("Factory ACP steering session", () => {
  async function advertisedSession() {
    const fixture = makeConfigSyncSession({ promptSteering: FACTORY_ACP_PROMPT_STEERING });
    fixture.connection.initialize.mockResolvedValueOnce({
      protocolVersion: 1,
      agentCapabilities: { _meta: { factory: { promptWhileRunning: true } } },
    });
    await fixture.session.activate();
    return fixture;
  }

  it("sends a marked concurrent prompt mid-turn without cancelling, completing after both settle", async () => {
    const { connection, listener, session } = await advertisedSession();
    expect(session.steerTurn).toBeTypeOf("function");
    const main = deferred<{ stopReason: string }>();
    const steer = deferred<{ stopReason: string }>();
    connection.prompt.mockReturnValueOnce(main.promise).mockReturnValueOnce(steer.promise);

    const turn = session.startTurn("main prompt", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));

    await session.steerTurn?.("steer text", config);
    expect(connection.prompt).toHaveBeenCalledTimes(2);
    expect(connection.prompt.mock.calls[1]?.[0]).toEqual({
      sessionId: "session-1",
      prompt: [{ type: "text", text: "steer text" }],
      _meta: { factory: { delivery: "steer" } },
    });
    expect(connection.cancel).not.toHaveBeenCalled();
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
    expect(connection.prompt).toHaveBeenCalledTimes(2);
    expect(connection.cancel).not.toHaveBeenCalled();
  });

  it("paints the steer user row after closing open assistant content", async () => {
    const { connection, listener, session } = await advertisedSession();
    const main = deferred<{ stopReason: string }>();
    connection.prompt.mockReturnValueOnce(main.promise);

    const turn = session.startTurn("main prompt", config);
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

  it("falls back to cancel + ordinary resend on an old handshake without a concurrent prompt", async () => {
    const fixture = makeConfigSyncSession({ promptSteering: FACTORY_ACP_PROMPT_STEERING });
    fixture.connection.initialize.mockResolvedValueOnce({ protocolVersion: 1 });
    await fixture.session.activate();
    expect(fixture.session.steerTurn).toBeUndefined();

    const { connection, listener, session } = fixture;
    const main = deferred<{ stopReason: string }>();
    connection.prompt.mockReturnValueOnce(main.promise);

    const turn = session.startTurn("main prompt", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));

    await session.interruptTurn();
    expect(connection.cancel).toHaveBeenCalledTimes(1);
    expect(connection.prompt).toHaveBeenCalledTimes(1);

    main.resolve({ stopReason: "cancelled" });
    await turn;

    await session.startTurn("steer text", config);
    expect(connection.prompt).toHaveBeenCalledTimes(2);
    expect(connection.prompt.mock.calls[1]?.[0]).toEqual({
      sessionId: "session-1",
      prompt: [{ type: "text", text: "steer text" }],
    });
    expect(connection.prompt.mock.calls[1]?.[0]).not.toHaveProperty("_meta");
    // The cancel lands before the resent ordinary prompt.
    expect(connection.cancel.mock.invocationCallOrder[0]!).toBeLessThan(
      connection.prompt.mock.invocationCallOrder[1]!,
    );
    expect(turnEvents(listener, "turn.completed")).toHaveLength(2);
  });

  it("resends a rejected steer as an ordinary prompt after the active prompt returns", async () => {
    const { connection, listener, session } = await advertisedSession();
    const main = deferred<{ stopReason: string }>();
    const steer = deferred<{ stopReason: string }>();
    connection.prompt.mockReturnValueOnce(main.promise).mockReturnValueOnce(steer.promise);

    const turn = session.startTurn("main prompt", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));
    await session.steerTurn?.("steer text", config);
    expect(connection.prompt).toHaveBeenCalledTimes(2);
    expect(connection.prompt.mock.calls[1]?.[0]).toMatchObject({
      _meta: { factory: { delivery: "steer" } },
    });

    main.resolve({ stopReason: "end_turn" });
    steer.reject(new Error("turn closed"));
    await turn;

    expect(connection.prompt).toHaveBeenCalledTimes(3);
    expect(connection.prompt.mock.calls[2]?.[0]).toEqual({
      sessionId: "session-1",
      prompt: [{ type: "text", text: "steer text" }],
    });
    expect(connection.prompt.mock.calls[2]?.[0]).not.toHaveProperty("_meta");
    expect(turnEvents(listener, "turn.completed")).toHaveLength(1);
  });

  it("cancels on explicit Stop and does not replay queued steers", async () => {
    const { connection, listener, session } = await advertisedSession();
    const main = deferred<{ stopReason: string }>();
    const steer = deferred<{ stopReason: string }>();
    connection.prompt.mockReturnValueOnce(main.promise).mockReturnValueOnce(steer.promise);

    const turn = session.startTurn("main prompt", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));
    await session.steerTurn?.("steer text", config);
    expect(connection.prompt).toHaveBeenCalledTimes(2);

    await session.interruptTurn();
    expect(connection.cancel).toHaveBeenCalledTimes(1);

    main.resolve({ stopReason: "cancelled" });
    steer.reject(new Error("cancelled"));
    await turn;

    expect(connection.prompt).toHaveBeenCalledTimes(2);
    const completed = turnEvents(listener, "turn.completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ state: "cancelled" });
  });

  it("defers a non-text attachment steer to the next prompt without cancelling", async () => {
    const { connection, listener, session } = await advertisedSession();
    const main = deferred<{ stopReason: string }>();
    connection.prompt.mockReturnValueOnce(main.promise);

    const turn = session.startTurn("main prompt", config);
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1));
    await session.steerTurn?.("see attachment", config, [
      { kind: "attachment", path: "C:\\repo\\notes.txt", mimeType: "text/plain" },
    ]);

    expect(connection.prompt).toHaveBeenCalledTimes(1);
    expect(connection.cancel).not.toHaveBeenCalled();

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
    expect(connection.cancel).not.toHaveBeenCalled();
    expect(turnEvents(listener, "turn.completed")).toHaveLength(1);
  });
});
