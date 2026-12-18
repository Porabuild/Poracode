import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CreateStructuredSessionInput,
  StructuredSessionHandle,
  StructuredSessionListener,
} from "../agents/base";
import {
  SIDECAR_CANCELLED_STOP_REASON,
  SIDECAR_PROTOCOL_VERSION,
  runSidecarLoop,
  type SidecarEvent,
  type SidecarLoopOptions,
  type SidecarLoopResult,
} from "./sidecarEntry";
import { createProductionSidecarDriver } from "./productionDriver";

type SessionFactoryFn = (input: CreateStructuredSessionInput) => Promise<StructuredSessionHandle>;

const claudeCreateStructuredSession = vi.fn<SessionFactoryFn>();
const cursorCreateGrokSdkSession = vi.fn<SessionFactoryFn>();

vi.mock("@/supervisor/agents/claude/sdkSession", () => ({
  ClaudeSdkSession: {
    create: claudeCreateStructuredSession,
  },
}));

vi.mock("@/supervisor/agents/cursor", () => ({
  createGrokSdkSession: cursorCreateGrokSdkSession,
}));

function makeFakeHandle(overrides: Partial<StructuredSessionHandle> = {}) {
  let listener: StructuredSessionListener | undefined;
  const activate = vi.fn<NonNullable<StructuredSessionHandle["activate"]>>(
    overrides.activate ?? (async () => {}),
  );
  const openThread = vi.fn<NonNullable<StructuredSessionHandle["openThread"]>>(
    overrides.openThread ?? (async () => "provider-session-1"),
  );
  const startTurn = vi.fn<NonNullable<StructuredSessionHandle["startTurn"]>>(
    overrides.startTurn ?? (async () => {}),
  );
  const interruptTurn = vi.fn<NonNullable<StructuredSessionHandle["interruptTurn"]>>(
    overrides.interruptTurn ?? (async () => {}),
  );
  const dispose = vi.fn<StructuredSessionHandle["dispose"]>(overrides.dispose ?? (async () => {}));

  const handle: StructuredSessionHandle = {
    launchOptions: {},
    setListener(next) {
      listener = next;
    },
    ...overrides,
    activate,
    openThread,
    startTurn,
    interruptTurn,
    dispose,
  };

  return {
    handle,
    getListener: () => listener,
    activate,
    openThread,
    startTurn,
    interruptTurn,
    dispose,
  };
}

interface SidecarHarness {
  readonly input: PassThrough;
  readonly output: PassThrough;
  readonly loop: Promise<SidecarLoopResult>;
  send(request: unknown): void;
  nextEvent(): Promise<SidecarEvent>;
  close(): void;
}

function createHarness(
  driver: ReturnType<typeof createProductionSidecarDriver>,
  options: SidecarLoopOptions = {},
): SidecarHarness {
  const input = new PassThrough();
  const output = new PassThrough();
  output.setEncoding("utf8");

  const events: SidecarEvent[] = [];
  const waiters: Array<(event: SidecarEvent) => void> = [];
  let buffer = "";

  output.on("data", (chunk: Buffer | string) => {
    buffer += String(chunk);
    for (;;) {
      const nl = buffer.indexOf("\n");
      if (nl < 0) break;
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      const event = JSON.parse(line) as SidecarEvent;
      const waiter = waiters.shift();
      if (waiter) waiter(event);
      else events.push(event);
    }
  });

  const loop = runSidecarLoop(input, output, driver, options);

  return {
    input,
    output,
    loop,
    send(request) {
      input.write(`${JSON.stringify(request)}\n`);
    },
    nextEvent() {
      const existing = events.shift();
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve) => {
        waiters.push(resolve);
      });
    },
    close() {
      input.end();
    },
  };
}

describe("createProductionSidecarDriver", () => {
  beforeEach(() => {
    claudeCreateStructuredSession.mockReset();
    cursorCreateGrokSdkSession.mockReset();
  });

  it("lazily dispatches claude and cursor sessions and streams text and tool events", async () => {
    const claudeFake = makeFakeHandle();
    const cursorFake = makeFakeHandle();
    claudeFake.startTurn.mockImplementation(async () => {
      const listener = claudeFake.getListener();
      listener?.onRuntimeEvent?.({
        type: "item.started",
        threadId: "t-claude",
        itemId: "tool-1",
        itemType: "tool_call",
        payload: { name: "Read", args: { path: "README.md" }, status: "running" },
      });
      listener?.onRuntimeEvent?.({
        type: "content.delta",
        threadId: "t-claude",
        itemId: "msg-1",
        stream: "assistant_text",
        delta: "hello ",
      });
      listener?.onRuntimeEvent?.({
        type: "item.completed",
        threadId: "t-claude",
        itemId: "tool-1",
        payload: { name: "Read", status: "success" },
      });
      listener?.onRuntimeEvent?.({
        type: "turn.completed",
        threadId: "t-claude",
        turnId: "turn-1",
        state: "completed",
      });
    });

    claudeCreateStructuredSession.mockResolvedValue(claudeFake.handle);
    cursorCreateGrokSdkSession.mockResolvedValue(cursorFake.handle);

    const driver = createProductionSidecarDriver();
    // Neither Class 3 adapter is invoked until startSession demands it.
    expect(claudeCreateStructuredSession).not.toHaveBeenCalled();
    expect(cursorCreateGrokSdkSession).not.toHaveBeenCalled();

    const harness = createHarness(driver);
    expect(await harness.nextEvent()).toMatchObject({ type: "hello" });
    harness.send({
      type: "hello",
      protocolVersion: SIDECAR_PROTOCOL_VERSION,
      clientVersion: "test-host",
    });

    harness.send({
      type: "start_session",
      sessionId: "sess-claude",
      threadId: "t-claude",
      providerId: "claude",
      cwd: "/tmp/project",
      model: "sonnet",
    });

    expect(await harness.nextEvent()).toEqual({
      type: "session_started",
      sessionId: "sess-claude",
    });
    expect(claudeCreateStructuredSession).toHaveBeenCalledTimes(1);
    expect(cursorCreateGrokSdkSession).not.toHaveBeenCalled();
    expect(claudeFake.activate).toHaveBeenCalledTimes(1);
    expect(claudeFake.openThread).toHaveBeenCalledWith({ model: "sonnet" }, undefined);

    harness.send({
      type: "send_prompt",
      sessionId: "sess-claude",
      turnId: "turn-1",
      prompt: "inspect readme",
    });

    expect(await harness.nextEvent()).toEqual({
      type: "tool_call",
      sessionId: "sess-claude",
      turnId: "turn-1",
      toolCallId: "tool-1",
      name: "Read",
      status: "running",
      input: { path: "README.md" },
    });
    expect(await harness.nextEvent()).toEqual({
      type: "text_delta",
      sessionId: "sess-claude",
      turnId: "turn-1",
      delta: "hello ",
    });
    expect(await harness.nextEvent()).toEqual({
      type: "tool_call",
      sessionId: "sess-claude",
      turnId: "turn-1",
      toolCallId: "tool-1",
      name: "Read",
      status: "completed",
    });
    expect(await harness.nextEvent()).toEqual({
      type: "turn_completed",
      sessionId: "sess-claude",
      turnId: "turn-1",
      stopReason: "end_turn",
    });

    harness.send({
      type: "start_session",
      sessionId: "sess-cursor",
      threadId: "t-cursor",
      providerId: "cursor",
      cwd: "/tmp/project",
      resumeSessionId: "sdk:agent-123",
    });
    expect(await harness.nextEvent()).toEqual({
      type: "session_started",
      sessionId: "sess-cursor",
    });
    expect(cursorCreateGrokSdkSession).toHaveBeenCalledTimes(1);
    expect(cursorFake.openThread).toHaveBeenCalledWith(
      { model: "auto" },
      expect.objectContaining({ providerSessionId: "sdk:agent-123" }),
    );

    harness.send({ type: "shutdown" });
    expect(await harness.loop).toEqual({ reason: "shutdown" });
    expect(claudeFake.dispose).toHaveBeenCalledTimes(1);
    expect(cursorFake.dispose).toHaveBeenCalledTimes(1);
  });

  it("refuses unknown providers without loading any Class 3 adapter", async () => {
    const driver = createProductionSidecarDriver();

    await expect(
      driver.startSession({
        type: "start_session",
        sessionId: "sess-unknown",
        threadId: "t-unknown",
        providerId: "codex",
        cwd: "/tmp/project",
      }),
    ).rejects.toThrow(/Unsupported sidecar provider: codex/);

    expect(claudeCreateStructuredSession).not.toHaveBeenCalled();
    expect(cursorCreateGrokSdkSession).not.toHaveBeenCalled();

    await driver.shutdown?.();
  });

  it("enforces the concurrent session limit and cleans up failed starts", async () => {
    const failing = makeFakeHandle({
      activate: vi.fn<NonNullable<StructuredSessionHandle["activate"]>>(async () => {
        throw new Error("boom during activate");
      }),
    });
    const healthy = makeFakeHandle();
    claudeCreateStructuredSession
      .mockResolvedValueOnce(failing.handle)
      .mockResolvedValueOnce(healthy.handle);

    const driver = createProductionSidecarDriver({ maxConcurrentSessions: 1 });

    // Failed start must release its slot and dispose the handle.
    await expect(
      driver.startSession({
        type: "start_session",
        sessionId: "s-fail",
        threadId: "t-1",
        providerId: "claude",
        cwd: "/tmp/project",
      }),
    ).rejects.toThrow("boom during activate");
    expect(failing.dispose).toHaveBeenCalledTimes(1);

    // Slot is free now, so one session succeeds.
    await driver.startSession({
      type: "start_session",
      sessionId: "s-1",
      threadId: "t-1",
      providerId: "claude",
      cwd: "/tmp/project",
    });

    // Second concurrent session is refused.
    await expect(
      driver.startSession({
        type: "start_session",
        sessionId: "s-2",
        threadId: "t-2",
        providerId: "claude",
        cwd: "/tmp/project",
      }),
    ).rejects.toThrow(/session limit of 1 is reached/i);

    await driver.shutdown?.();
    expect(healthy.dispose).toHaveBeenCalledTimes(1);
  });

  it("cancels active turns via interruptTurn and settles them as cancelled on shutdown", async () => {
    const fake = makeFakeHandle({
      // Simulate an async turn that stays open until interrupted or shut down.
      startTurn: vi.fn<NonNullable<StructuredSessionHandle["startTurn"]>>(async () => {}),
    });
    claudeCreateStructuredSession.mockResolvedValue(fake.handle);

    const driver = createProductionSidecarDriver();
    const harness = createHarness(driver);
    expect(await harness.nextEvent()).toMatchObject({ type: "hello" });

    harness.send({
      type: "start_session",
      sessionId: "s-cancel",
      threadId: "t-cancel",
      providerId: "claude",
      cwd: "/tmp/project",
    });
    expect(await harness.nextEvent()).toEqual({
      type: "session_started",
      sessionId: "s-cancel",
    });

    harness.send({
      type: "send_prompt",
      sessionId: "s-cancel",
      turnId: "turn-cancel",
      prompt: "long task",
    });

    // Allow send_prompt microtasks to reach handle.startTurn before cancelling.
    await vi.waitFor(() => {
      expect(fake.startTurn).toHaveBeenCalledTimes(1);
    });

    harness.send({
      type: "cancel",
      sessionId: "s-cancel",
      turnId: "turn-cancel",
    });

    expect(await harness.nextEvent()).toEqual({
      type: "turn_completed",
      sessionId: "s-cancel",
      turnId: "turn-cancel",
      stopReason: SIDECAR_CANCELLED_STOP_REASON,
    });
    await vi.waitFor(() => {
      expect(fake.interruptTurn).toHaveBeenCalledTimes(1);
    });

    harness.send({ type: "shutdown" });
    expect(await harness.loop).toEqual({ reason: "shutdown" });
    expect(fake.dispose).toHaveBeenCalledTimes(1);
  });

  it("forwards request_opened/resolved, session_status, and interactive control RPCs", async () => {
    const resolveServerRequest = vi.fn<
      NonNullable<StructuredSessionHandle["resolveServerRequest"]>
    >(async () => {});
    const steerTurn = vi.fn<NonNullable<StructuredSessionHandle["steerTurn"]>>(async () => {});
    const createRevertAnchor = vi.fn<NonNullable<StructuredSessionHandle["createRevertAnchor"]>>(
      async (numTurns) => ({ version: 1, data: { numTurns } }),
    );
    const restoreToRevertAnchor = vi.fn<
      NonNullable<StructuredSessionHandle["restoreToRevertAnchor"]>
    >(async () => ({ providerSessionId: "claude-1", messages: [] }));
    const rollbackThread = vi.fn<NonNullable<StructuredSessionHandle["rollbackThread"]>>(
      async () => ({ providerSessionId: "claude-1", messages: [] }),
    );

    const fake = makeFakeHandle({
      resolveServerRequest,
      steerTurn,
      createRevertAnchor,
      restoreToRevertAnchor,
      rollbackThread,
      getSessionRef: () => ({
        providerSessionId: "claude-1",
        discoveredAt: "2026-01-01T00:00:00Z",
      }),
    });
    claudeCreateStructuredSession.mockResolvedValue(fake.handle);

    const driver = createProductionSidecarDriver();
    const harness = createHarness(driver);
    expect(await harness.nextEvent()).toMatchObject({ type: "hello" });

    harness.send({
      type: "start_session",
      sessionId: "s-ctrl",
      threadId: "t-ctrl",
      providerId: "claude",
      cwd: "/tmp/project",
    });
    expect(await harness.nextEvent()).toEqual({
      type: "session_started",
      sessionId: "s-ctrl",
    });

    const listener = fake.getListener();
    listener?.onUpdate({ status: "working", attention: "needs_approval" });
    expect(await harness.nextEvent()).toEqual({
      type: "session_status",
      sessionId: "s-ctrl",
      status: "working",
      attention: "needs_approval",
      providerSessionId: "claude-1",
    });

    listener?.onRuntimeEvent?.({
      type: "request.opened",
      threadId: "t-ctrl",
      requestId: "req-9",
      requestType: "tool_user_input",
      payload: { summary: "Name?", details: { question: "Name?" } },
    });
    expect(await harness.nextEvent()).toEqual({
      type: "request_opened",
      sessionId: "s-ctrl",
      requestId: "req-9",
      method: "tool_user_input",
      params: { summary: "Name?", details: { question: "Name?" } },
    });

    harness.send({
      type: "resolve_server_request",
      rpcId: "rpc-a",
      sessionId: "s-ctrl",
      requestId: "req-9",
      response: { answers: { q1: "alice" } },
    });
    expect(await harness.nextEvent()).toEqual({
      type: "rpc_result",
      rpcId: "rpc-a",
      sessionId: "s-ctrl",
      ok: true,
    });
    expect(resolveServerRequest).toHaveBeenCalledWith("req-9", { answers: { q1: "alice" } });

    listener?.onRuntimeEvent?.({
      type: "request.resolved",
      threadId: "t-ctrl",
      requestId: "req-9" as never,
      method: "item/tool/requestUserInput",
    } as never);
    expect(await harness.nextEvent()).toEqual({
      type: "request_resolved",
      sessionId: "s-ctrl",
      requestId: "req-9",
    });

    harness.send({
      type: "steer_turn",
      rpcId: "rpc-b",
      sessionId: "s-ctrl",
      turnId: "turn-9",
      prompt: "pivot",
    });
    expect(await harness.nextEvent()).toMatchObject({
      type: "rpc_result",
      rpcId: "rpc-b",
      ok: true,
    });
    expect(steerTurn).toHaveBeenCalledWith("pivot", { model: "auto" }, undefined, {
      userMessageItemId: "turn-9",
    });

    harness.send({
      type: "create_revert_anchor",
      rpcId: "rpc-c",
      sessionId: "s-ctrl",
      numTurns: 2,
    });
    expect(await harness.nextEvent()).toEqual({
      type: "rpc_result",
      rpcId: "rpc-c",
      sessionId: "s-ctrl",
      ok: true,
      result: { version: 1, data: { numTurns: 2 } },
    });

    harness.send({
      type: "restore_revert_anchor",
      rpcId: "rpc-d",
      sessionId: "s-ctrl",
      anchor: { version: 1, data: { numTurns: 2 } },
    });
    expect(await harness.nextEvent()).toMatchObject({
      type: "rpc_result",
      rpcId: "rpc-d",
      ok: true,
    });
    expect(restoreToRevertAnchor).toHaveBeenCalledWith(
      { version: 1, data: { numTurns: 2 } },
      { model: "auto" },
    );

    harness.send({
      type: "rollback",
      rpcId: "rpc-e",
      sessionId: "s-ctrl",
      numTurns: 1,
    });
    expect(await harness.nextEvent()).toMatchObject({
      type: "rpc_result",
      rpcId: "rpc-e",
      ok: true,
    });
    expect(rollbackThread).toHaveBeenCalledWith(1, { model: "auto" });

    harness.send({ type: "shutdown" });
    expect(await harness.loop).toEqual({ reason: "shutdown" });
  });
});
