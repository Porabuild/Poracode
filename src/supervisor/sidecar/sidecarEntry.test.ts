import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  SIDECAR_CANCELLED_STOP_REASON,
  SIDECAR_PROTOCOL_VERSION,
  runSidecarLoop,
  type SidecarCancelRequest,
  type SidecarEvent,
  type SidecarLoopOptions,
  type SidecarLoopResult,
  type SidecarPolicy,
  type SidecarSendPromptRequest,
  type SidecarSessionDriver,
  type SidecarStartSessionRequest,
  type SidecarTurnContext,
  type SidecarTurnResult,
} from "./sidecarEntry";

const HELLO_REQUEST = {
  type: "hello",
  protocolVersion: SIDECAR_PROTOCOL_VERSION,
  clientVersion: "test-host",
} as const;

const TEST_POLICY: SidecarPolicy = {
  idleTimeoutMs: 60_000,
  maxConcurrentSessions: 8,
};

function createDriver() {
  const startSession = vi.fn<(request: SidecarStartSessionRequest) => void>();
  const sendPrompt =
    vi.fn<
      (
        request: SidecarSendPromptRequest,
        turn: SidecarTurnContext,
      ) => SidecarTurnResult | void | Promise<SidecarTurnResult | void>
    >();
  const cancel = vi.fn<(request: SidecarCancelRequest) => void>();
  const shutdown = vi.fn<() => void>();
  const driver: SidecarSessionDriver = {
    startSession,
    sendPrompt,
    cancel,
    shutdown,
  };
  return { driver, startSession, sendPrompt, cancel, shutdown };
}

interface SidecarHarness {
  readonly input: PassThrough;
  readonly output: PassThrough;
  readonly loop: Promise<SidecarLoopResult>;
  send(request: unknown): void;
  sendRaw(line: string): void;
  nextEvent(): Promise<SidecarEvent>;
  bufferedEvents(): readonly SidecarEvent[];
  close(): void;
  dispose(): void;
}

/** Drives the loop over in-memory stdio and lets a test await output in order. */
function createHarness(
  driver: SidecarSessionDriver,
  options: SidecarLoopOptions = {},
): SidecarHarness {
  const input = new PassThrough();
  const output = new PassThrough();
  output.setEncoding("utf8");

  const events: SidecarEvent[] = [];
  const waiters: Array<(event: SidecarEvent) => void> = [];
  let outputBuffer = "";

  output.on("data", (chunk: Buffer | string) => {
    outputBuffer += String(chunk);
    for (;;) {
      const newlineIndex = outputBuffer.indexOf("\n");
      if (newlineIndex < 0) break;
      const line = outputBuffer.slice(0, newlineIndex);
      outputBuffer = outputBuffer.slice(newlineIndex + 1);
      if (!line.trim()) continue;
      const event = JSON.parse(line) as SidecarEvent;
      const waiter = waiters.shift();
      if (waiter) waiter(event);
      else events.push(event);
    }
  });

  const loop = runSidecarLoop(input, output, driver, options);

  const nextEvent = (): Promise<SidecarEvent> => {
    const event = events.shift();
    if (event) return Promise.resolve(event);
    return new Promise((resolve) => {
      waiters.push(resolve);
    });
  };

  return {
    input,
    output,
    loop,
    send(request: unknown): void {
      input.write(`${JSON.stringify(request)}\n`);
    },
    sendRaw(line: string): void {
      input.write(line);
    },
    nextEvent,
    bufferedEvents: () => [...events],
    close(): void {
      input.end();
    },
    dispose(): void {
      input.destroy();
      output.destroy();
    },
  };
}

function flushOutput(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

describe("runSidecarLoop", () => {
  it("emits hello first and accepts the host handshake before exiting on EOF", async () => {
    const { driver, startSession, shutdown } = createDriver();
    const harness = createHarness(driver, {
      policy: TEST_POLICY,
      sidecarVersion: "1.2.3",
    });

    await expect(harness.nextEvent()).resolves.toEqual({
      type: "hello",
      protocolVersion: SIDECAR_PROTOCOL_VERSION,
      sidecarVersion: "1.2.3",
    });

    harness.send(HELLO_REQUEST);
    harness.close();

    await expect(harness.loop).resolves.toEqual({ reason: "eof" });
    await flushOutput();
    expect(harness.bufferedEvents()).toEqual([]);
    expect(startSession).not.toHaveBeenCalled();
    expect(shutdown).toHaveBeenCalledTimes(1);
    harness.dispose();
  });

  it("starts a session and streams one prompt turn to turn_completed", async () => {
    const { driver, startSession, sendPrompt, shutdown } = createDriver();
    const harness = createHarness(driver, { policy: TEST_POLICY });

    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "hello" });

    harness.send(HELLO_REQUEST);
    harness.send({
      type: "start_session",
      sessionId: "session-1",
      threadId: "thread-1",
      providerId: "claude",
      cwd: "/work",
      model: "test-model",
      resumeSessionId: "vendor-session-1",
    });

    await expect(harness.nextEvent()).resolves.toEqual({
      type: "session_started",
      sessionId: "session-1",
    });
    expect(startSession).toHaveBeenCalledWith({
      type: "start_session",
      sessionId: "session-1",
      threadId: "thread-1",
      providerId: "claude",
      cwd: "/work",
      model: "test-model",
      resumeSessionId: "vendor-session-1",
    });

    sendPrompt.mockImplementation((request, turn) => {
      turn.emit({
        type: "text_delta",
        sessionId: request.sessionId,
        turnId: request.turnId,
        delta: "Hello",
      });
      turn.emit({
        type: "tool_call",
        sessionId: request.sessionId,
        turnId: request.turnId,
        toolCallId: "tool-1",
        name: "Read",
        status: "running",
        input: { path: "/work/a.ts" },
      });
      turn.emit({
        type: "tool_call",
        sessionId: request.sessionId,
        turnId: request.turnId,
        toolCallId: "tool-1",
        name: "Read",
        status: "completed",
      });
      return { stopReason: "end_turn" };
    });

    harness.send({
      type: "send_prompt",
      sessionId: "session-1",
      turnId: "turn-1",
      prompt: "hello",
    });

    await expect(harness.nextEvent()).resolves.toEqual({
      type: "text_delta",
      sessionId: "session-1",
      turnId: "turn-1",
      delta: "Hello",
    });
    await expect(harness.nextEvent()).resolves.toEqual({
      type: "tool_call",
      sessionId: "session-1",
      turnId: "turn-1",
      toolCallId: "tool-1",
      name: "Read",
      status: "running",
      input: { path: "/work/a.ts" },
    });
    await expect(harness.nextEvent()).resolves.toEqual({
      type: "tool_call",
      sessionId: "session-1",
      turnId: "turn-1",
      toolCallId: "tool-1",
      name: "Read",
      status: "completed",
    });
    await expect(harness.nextEvent()).resolves.toEqual({
      type: "turn_completed",
      sessionId: "session-1",
      turnId: "turn-1",
      stopReason: "end_turn",
    });
    expect(sendPrompt).toHaveBeenCalledWith(
      {
        type: "send_prompt",
        sessionId: "session-1",
        turnId: "turn-1",
        prompt: "hello",
      },
      expect.objectContaining({
        sessionId: "session-1",
        turnId: "turn-1",
        signal: expect.any(AbortSignal),
      }),
    );

    harness.send({ type: "shutdown" });
    await expect(harness.loop).resolves.toEqual({ reason: "shutdown" });
    expect(shutdown).toHaveBeenCalledTimes(1);
    harness.dispose();
  });

  it("cancels the active turn and reports it as turn_completed", async () => {
    const { driver, sendPrompt, cancel } = createDriver();
    const harness = createHarness(driver, { policy: TEST_POLICY });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "hello" });

    let aborted = false;
    sendPrompt.mockImplementation((request, turn) => {
      turn.emit({
        type: "text_delta",
        sessionId: request.sessionId,
        turnId: request.turnId,
        delta: "streaming",
      });
      return new Promise<void>((_resolve, reject) => {
        turn.signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new Error("aborted by host"));
          },
          { once: true },
        );
      });
    });

    harness.send(HELLO_REQUEST);
    harness.send({
      type: "start_session",
      sessionId: "session-1",
      threadId: "thread-1",
      providerId: "cursor",
      cwd: "/work",
    });
    await expect(harness.nextEvent()).resolves.toEqual({
      type: "session_started",
      sessionId: "session-1",
    });
    harness.send({
      type: "send_prompt",
      sessionId: "session-1",
      turnId: "turn-1",
      prompt: "stream",
    });
    await expect(harness.nextEvent()).resolves.toEqual({
      type: "text_delta",
      sessionId: "session-1",
      turnId: "turn-1",
      delta: "streaming",
    });

    harness.send({ type: "cancel", sessionId: "session-1", turnId: "turn-1" });

    await expect(harness.nextEvent()).resolves.toEqual({
      type: "turn_completed",
      sessionId: "session-1",
      turnId: "turn-1",
      stopReason: SIDECAR_CANCELLED_STOP_REASON,
    });
    expect(cancel).toHaveBeenCalledWith({
      type: "cancel",
      sessionId: "session-1",
      turnId: "turn-1",
    });
    expect(aborted).toBe(true);

    harness.close();
    await expect(harness.loop).resolves.toEqual({ reason: "eof" });
    harness.dispose();
  });

  it("reports an unknown request type without stopping the loop", async () => {
    const { driver } = createDriver();
    const harness = createHarness(driver, { policy: TEST_POLICY });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "hello" });

    harness.send(HELLO_REQUEST);
    harness.send({ type: "bogus_command", sessionId: "session-1" });

    await expect(harness.nextEvent()).resolves.toEqual({
      type: "error",
      sessionId: "session-1",
      code: "unknown_frame",
      message: expect.stringContaining("bogus_command"),
      fatal: false,
    });

    harness.send({ type: "shutdown" });
    await expect(harness.loop).resolves.toEqual({ reason: "shutdown" });
    harness.dispose();
  });

  it("enforces the policy's concurrent session limit", async () => {
    const { driver, startSession } = createDriver();
    const harness = createHarness(driver, {
      policy: { idleTimeoutMs: 60_000, maxConcurrentSessions: 1 },
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "hello" });

    harness.send(HELLO_REQUEST);
    harness.send({
      type: "start_session",
      sessionId: "session-1",
      threadId: "thread-1",
      providerId: "claude",
      cwd: "/work",
    });
    await expect(harness.nextEvent()).resolves.toEqual({
      type: "session_started",
      sessionId: "session-1",
    });

    harness.send({
      type: "start_session",
      sessionId: "session-2",
      threadId: "thread-2",
      providerId: "cursor",
      cwd: "/work",
    });
    await expect(harness.nextEvent()).resolves.toEqual({
      type: "error",
      sessionId: "session-2",
      code: "session_limit",
      message: "sidecar session limit of 1 is reached",
      fatal: false,
    });
    expect(startSession).toHaveBeenCalledTimes(1);

    harness.send({ type: "shutdown" });
    await expect(harness.loop).resolves.toEqual({ reason: "shutdown" });
    harness.dispose();
  });

  it("bounds one frame and keeps serving later requests", async () => {
    const { driver } = createDriver();
    const harness = createHarness(driver, {
      policy: TEST_POLICY,
      maxFrameBytes: 64,
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "hello" });

    harness.sendRaw(`${JSON.stringify({ ...HELLO_REQUEST, clientVersion: "x".repeat(200) })}\n`);
    await expect(harness.nextEvent()).resolves.toEqual({
      type: "error",
      code: "frame_too_large",
      message: "sidecar frame exceeds the 64-byte line limit",
      fatal: false,
    });

    harness.send({ type: "shutdown" });
    await expect(harness.loop).resolves.toEqual({ reason: "shutdown" });
    harness.dispose();
  });

  it("exits with a fatal error when the host speaks another protocol version", async () => {
    const { driver, shutdown } = createDriver();
    const harness = createHarness(driver, { policy: TEST_POLICY });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "hello" });

    harness.send({
      type: "hello",
      protocolVersion: SIDECAR_PROTOCOL_VERSION + 1,
      clientVersion: "future-host",
    });

    await expect(harness.nextEvent()).resolves.toEqual({
      type: "error",
      code: "protocol_version_mismatch",
      message: `host speaks sidecar protocol ${SIDECAR_PROTOCOL_VERSION + 1}; this sidecar speaks ${SIDECAR_PROTOCOL_VERSION}`,
      fatal: true,
    });
    await expect(harness.loop).resolves.toEqual({ reason: "fatal" });
    expect(shutdown).toHaveBeenCalledTimes(1);
    harness.dispose();
  });

  it("dispatches interactive RPCs and emits correlated rpc_result frames", async () => {
    const resolveServerRequest = vi.fn<NonNullable<SidecarSessionDriver["resolveServerRequest"]>>(
      async () => {},
    );
    const steerTurn = vi.fn<NonNullable<SidecarSessionDriver["steerTurn"]>>(async () => {});
    const rollback = vi.fn<NonNullable<SidecarSessionDriver["rollback"]>>(async () => ({
      providerSessionId: "s-1",
      messages: [],
    }));
    const createRevertAnchor = vi.fn<NonNullable<SidecarSessionDriver["createRevertAnchor"]>>(
      async () => ({ version: 1, data: { turn: 2 } }),
    );
    const restoreRevertAnchor = vi.fn<NonNullable<SidecarSessionDriver["restoreRevertAnchor"]>>(
      async () => ({ providerSessionId: "s-1", messages: [] }),
    );
    let emitOutOfBand: ((event: SidecarEvent) => void) | undefined;

    const driver: SidecarSessionDriver = {
      setEmitter(emit) {
        emitOutOfBand = emit;
      },
      startSession: vi.fn<SidecarSessionDriver["startSession"]>(async () => {}),
      sendPrompt: vi.fn<SidecarSessionDriver["sendPrompt"]>(async () => {}),
      cancel: vi.fn<SidecarSessionDriver["cancel"]>(async () => {}),
      resolveServerRequest,
      steerTurn,
      rollback,
      createRevertAnchor,
      restoreRevertAnchor,
    };

    const harness = createHarness(driver, { policy: TEST_POLICY });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "hello" });
    harness.send(HELLO_REQUEST);
    harness.send({
      type: "start_session",
      sessionId: "s-rpc",
      threadId: "t-rpc",
      providerId: "claude",
      cwd: "/work",
    });
    await expect(harness.nextEvent()).resolves.toEqual({
      type: "session_started",
      sessionId: "s-rpc",
    });

    emitOutOfBand?.({
      type: "request_opened",
      sessionId: "s-rpc",
      requestId: "req-1",
      method: "item/tool/requestUserInput",
      params: { question: "Allow?" },
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "request_opened",
      sessionId: "s-rpc",
      requestId: "req-1",
    });

    harness.send({
      type: "resolve_server_request",
      rpcId: "rpc-1",
      sessionId: "s-rpc",
      requestId: "req-1",
      response: { approved: true },
    });
    await expect(harness.nextEvent()).resolves.toEqual({
      type: "rpc_result",
      rpcId: "rpc-1",
      sessionId: "s-rpc",
      ok: true,
    });
    expect(resolveServerRequest).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: "req-1", response: { approved: true } }),
    );

    harness.send({
      type: "steer_turn",
      rpcId: "rpc-2",
      sessionId: "s-rpc",
      turnId: "turn-2",
      prompt: "new focus",
    });
    await expect(harness.nextEvent()).resolves.toEqual({
      type: "rpc_result",
      rpcId: "rpc-2",
      sessionId: "s-rpc",
      ok: true,
    });

    harness.send({
      type: "create_revert_anchor",
      rpcId: "rpc-3",
      sessionId: "s-rpc",
      numTurns: 1,
    });
    await expect(harness.nextEvent()).resolves.toEqual({
      type: "rpc_result",
      rpcId: "rpc-3",
      sessionId: "s-rpc",
      ok: true,
      result: { version: 1, data: { turn: 2 } },
    });

    harness.send({
      type: "restore_revert_anchor",
      rpcId: "rpc-4",
      sessionId: "s-rpc",
      anchor: { version: 1, data: { turn: 2 } },
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "rpc_result",
      rpcId: "rpc-4",
      ok: true,
    });

    harness.send({
      type: "rollback",
      rpcId: "rpc-5",
      sessionId: "s-rpc",
      numTurns: 1,
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "rpc_result",
      rpcId: "rpc-5",
      ok: true,
    });

    harness.send({ type: "shutdown" });
    await expect(harness.loop).resolves.toEqual({ reason: "shutdown" });
    harness.dispose();
  });
});
