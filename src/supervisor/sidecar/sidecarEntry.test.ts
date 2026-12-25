import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  SIDECAR_CANCELLED_STOP_REASON,
  DEFAULT_MAX_FRAME_BYTES,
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
  it("accepts only scoped WSL relay files and pins the first relay identity", async () => {
    const { driver, startSession, sendPrompt } = createDriver();
    const harness = createHarness(driver);
    await harness.nextEvent();
    harness.send(HELLO_REQUEST);
    const relayPath = "/mnt/c/Poracode/resources/poracode-mcp-relay.exe";
    const server = {
      id: "computer-use",
      name: "computer_use",
      enabled: true,
      timeoutMs: 30000,
      description: "",
      transport: {
        type: "stdio",
        command: relayPath,
        args: [
          "--launch-file",
          "C:\\Temp\\poracode-mcp-12345678-1234-1234-1234-123456789abc\\mcp.json",
        ],
        env: {},
      },
    };
    const start = {
      type: "start_session",
      sessionId: "s",
      threadId: "t",
      providerId: "claude",
      cwd: "/work",
      wslLocation: { distro: "Ubuntu", linuxPath: "/work" },
    };
    for (const change of [
      { wslLocation: { ...start.wslLocation, relayPath: "/mnt/c/../bad.exe" } },
      { mcpServers: [server] },
      {
        wslLocation: { ...start.wslLocation, relayPath },
        mcpServers: [{ ...server, transport: { ...server.transport, command: "/bin/sh" } }],
      },
      {
        wslLocation: { ...start.wslLocation, relayPath },
        mcpServers: [
          {
            ...server,
            transport: {
              ...server.transport,
              args: ["--launch-file", "C:\\Temp\\other\\mcp.json"],
            },
          },
        ],
      },
      {
        wslLocation: { ...start.wslLocation, relayPath },
        mcpServers: [{ ...server, transport: { ...server.transport, env: { KEY: "value" } } }],
      },
    ]) {
      harness.send({ ...start, ...change });
      await expect(harness.nextEvent()).resolves.toMatchObject({
        type: "error",
        code: "invalid_frame",
      });
    }
    harness.send(start);
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "session_started" });
    expect(startSession).toHaveBeenCalledWith(start);
    const prompt = { type: "send_prompt", sessionId: "s", turnId: "one", prompt: "hello" };
    harness.send({ ...prompt, relayPath, mcpServers: [server] });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "turn_completed",
      turnId: "one",
    });
    expect(sendPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ relayPath, mcpServers: [server] }),
      expect.anything(),
    );
    harness.send({ ...prompt, turnId: "bad", relayPath: "/mnt/c/other.exe", mcpServers: [server] });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "error",
      code: "turn_failed",
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "turn_completed",
      turnId: "bad",
    });
    harness.send({ ...prompt, turnId: "two", mcpServers: [] });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "turn_completed",
      turnId: "two",
    });
    expect(sendPrompt).toHaveBeenLastCalledWith(
      expect.objectContaining({ relayPath, mcpServers: [] }),
      expect.anything(),
    );
    harness.close();
    await harness.loop;
    harness.dispose();
  });

  it("validates prompt and steer settings without forwarding unknown fields", async () => {
    const { driver, sendPrompt } = createDriver();
    const steerTurn = vi.fn<NonNullable<SidecarSessionDriver["steerTurn"]>>();
    driver.steerTurn = steerTurn;
    const harness = createHarness(driver);
    await harness.nextEvent();
    harness.send({
      type: "start_session",
      sessionId: "s",
      threadId: "t",
      providerId: "claude",
      cwd: "/work",
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "session_started" });
    const prompt = { type: "send_prompt", sessionId: "s", turnId: "turn", prompt: "hello" };
    harness.send({ ...prompt, config: { model: "m", env: { TOKEN: "synthetic" } } });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "error",
      code: "turn_failed",
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "turn_completed",
      stopReason: "failed",
    });
    expect(sendPrompt).not.toHaveBeenCalled();
    const config = {
      model: "m",
      mode: "plan",
      fast: false,
      effort: "high",
      workflows: true,
      thinking: false,
      sandboxMode: "read-only",
    };
    const segments = [{ kind: "attachment", path: "/work/shot.png" }];
    harness.send({ ...prompt, config, segments });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "turn_completed" });
    expect(sendPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ config, segments }),
      expect.anything(),
    );
    const steer = {
      type: "steer_turn",
      rpcId: "r",
      sessionId: "s",
      turnId: "steer",
      prompt: "pivot",
    };
    harness.send({ ...steer, config: { model: "m", fast: "true" } });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "error",
      code: "invalid_frame",
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "rpc_result", ok: false });
    expect(steerTurn).not.toHaveBeenCalled();
    harness.send({ ...steer, config, segments });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "rpc_result", ok: true });
    expect(steerTurn).toHaveBeenCalledWith(expect.objectContaining({ config, segments }));
    harness.close();
    await harness.loop;
    harness.dispose();
  });

  it("validates WSL locations and rejects conflicting startup options", async () => {
    const { driver, startSession } = createDriver();
    const harness = createHarness(driver);
    await harness.nextEvent();
    harness.send(HELLO_REQUEST);
    const start = {
      type: "start_session",
      sessionId: "s",
      threadId: "t",
      providerId: "claude",
      cwd: "/home/user/repo",
      wslLocation: { distro: "Ubuntu", linuxPath: "/home/user/repo" },
    };
    for (const change of [
      { cwd: "/different" },
      { wslLocation: { distro: "-bad", linuxPath: "/home/user/repo" } },
      { wslLocation: { distro: "Ubuntu", linuxPath: "/home/../repo" }, cwd: "/home/../repo" },
      { profileEnv: {} },
      { mcpServers: [{}] },
    ]) {
      harness.send({ ...start, ...change });
      await expect(harness.nextEvent()).resolves.toMatchObject({
        type: "error",
        code: "invalid_frame",
      });
    }
    expect(startSession).not.toHaveBeenCalled();
    harness.send(start);
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "session_started" });
    expect(startSession).toHaveBeenCalledWith(start);
    harness.close();
    await harness.loop;
    harness.dispose();
  });

  it("passes only valid profile environment maps to the driver", async () => {
    const { driver, startSession } = createDriver();
    const harness = createHarness(driver);
    await harness.nextEvent();
    harness.send(HELLO_REQUEST);
    const start = {
      type: "start_session",
      sessionId: "s",
      threadId: "t",
      providerId: "claude",
      cwd: "/work",
      contextSize: "200k",
    };
    harness.send({ ...start, profileEnv: { TOKEN: 123 } });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "error",
      code: "invalid_frame",
    });
    harness.send({ ...start, contextSize: 200000 });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "error",
      code: "invalid_frame",
    });
    expect(startSession).not.toHaveBeenCalled();
    harness.send({ ...start, profileEnv: { TOKEN: "synthetic", EMPTY: "" } });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "session_started" });
    expect(startSession).toHaveBeenCalledWith({
      ...start,
      profileEnv: { TOKEN: "synthetic", EMPTY: "" },
    });
    harness.close();
    await harness.loop;
    harness.dispose();
  });

  it("explains startup errors without repeating profile values", async () => {
    const { driver, startSession } = createDriver();
    startSession.mockRejectedValue(new Error("Model not found for synthetic secret"));
    const harness = createHarness(driver);
    await harness.nextEvent();
    harness.send(HELLO_REQUEST);
    harness.send({
      type: "start_session",
      sessionId: "s",
      threadId: "t",
      providerId: "claude",
      cwd: "/work",
      profileEnv: { TOKEN: "synthetic secret" },
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      code: "session_start_failed",
      message: "Model not found for <redacted>",
    });
    harness.close();
    await harness.loop;
    harness.dispose();
  });

  it.each(["invalid MCP", "driver exception"])("reports %s as a failed turn", async (failure) => {
    const { driver, sendPrompt } = createDriver();
    sendPrompt.mockRejectedValue(new Error("provider failed"));
    const harness = createHarness(driver);
    await harness.nextEvent();
    harness.send({
      type: "start_session",
      sessionId: "s",
      threadId: "t",
      providerId: "claude",
      cwd: "/work",
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "session_started" });
    harness.send({
      type: "send_prompt",
      sessionId: "s",
      turnId: "turn",
      prompt: "hello",
      ...(failure === "invalid MCP" ? { mcpServers: "invalid" } : {}),
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "error",
      code: "turn_failed",
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "turn_completed",
      sessionId: "s",
      turnId: "turn",
      stopReason: "failed",
    });
    expect(sendPrompt).toHaveBeenCalledTimes(failure === "invalid MCP" ? 0 : 1);
    harness.close();
    await harness.loop;
    harness.dispose();
  });

  it("ends an active session without stopping the sidecar", async () => {
    const { driver, sendPrompt, shutdown } = createDriver();
    const endSession = vi.fn<NonNullable<SidecarSessionDriver["endSession"]>>();
    driver.endSession = endSession;
    sendPrompt.mockImplementation(
      (_request, turn) =>
        new Promise((resolve) =>
          turn.signal.addEventListener("abort", () => resolve(), { once: true }),
        ),
    );
    const harness = createHarness(driver);
    await harness.nextEvent();
    harness.send({
      type: "start_session",
      sessionId: "s",
      threadId: "t",
      providerId: "claude",
      cwd: "/work",
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "session_started" });
    harness.send({ type: "send_prompt", sessionId: "s", turnId: "turn", prompt: "hello" });
    await flushOutput();
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    harness.send({ type: "end_session", sessionId: "s" });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "turn_completed",
      sessionId: "s",
      turnId: "turn",
      stopReason: SIDECAR_CANCELLED_STOP_REASON,
    });
    expect(endSession).toHaveBeenCalledExactlyOnceWith({ type: "end_session", sessionId: "s" });
    expect(shutdown).not.toHaveBeenCalled();
    harness.send({ type: "send_prompt", sessionId: "s", turnId: "other", prompt: "hello" });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "error",
      code: "unknown_session",
    });
    harness.close();
    await harness.loop;
    harness.dispose();
  });

  it("accepts scoped browser and Chrome endpoints from the host", async () => {
    const { driver, startSession } = createDriver();
    const harness = createHarness(driver, { policy: TEST_POLICY });
    await harness.nextEvent();
    harness.send(HELLO_REQUEST);
    const servers = ["browser", "chrome"].map((name) => ({
      id: name,
      name,
      enabled: true,
      timeoutMs: 30000,
      description: "",
      transport: {
        type: "http",
        url: "http://127.0.0.1:12345/mcp",
        headers: { Authorization: "Bearer synthetic" },
      },
    }));
    harness.send({
      type: "start_session",
      sessionId: "session-1",
      threadId: "thread-1",
      providerId: "claude",
      cwd: "/work",
      mcpServers: servers,
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "session_started" });
    expect(startSession).toHaveBeenCalledWith(expect.objectContaining({ mcpServers: servers }));
    harness.close();
    await harness.loop;
    harness.dispose();
  });

  it.each([
    { id: "browser", name: "chrome", url: "http://127.0.0.1:12345/mcp" },
    { id: "custom", name: "browser", url: "http://127.0.0.1:12345/mcp" },
    { id: "browser", name: "browser", url: "http://example.test:12345/mcp" },
    { id: "chrome", name: "chrome", url: "http://user:pass@127.0.0.1:12345/mcp" },
    { id: "chrome", name: "chrome", url: "http://127.0.0.1:12345/mcp?token=synthetic" },
  ])("rejects an invalid scoped endpoint %#", async ({ id, name, url }) => {
    const { driver, startSession } = createDriver();
    const harness = createHarness(driver, { policy: TEST_POLICY });
    await harness.nextEvent();
    harness.send(HELLO_REQUEST);
    harness.send({
      type: "start_session",
      sessionId: "session-1",
      threadId: "thread-1",
      providerId: "claude",
      cwd: "/work",
      mcpServers: [
        {
          id,
          name,
          enabled: true,
          timeoutMs: 30000,
          transport: { type: "http", url, headers: { Authorization: "Bearer synthetic" } },
        },
      ],
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "error",
      code: "invalid_frame",
    });
    expect(startSession).not.toHaveBeenCalled();
    harness.close();
    await harness.loop;
    harness.dispose();
  });

  it("rejects computer-use endpoints containing user information", async () => {
    const { driver, startSession } = createDriver();
    const harness = createHarness(driver, { policy: TEST_POLICY });
    await harness.nextEvent();
    harness.send(HELLO_REQUEST);
    harness.send({
      type: "start_session",
      sessionId: "session-1",
      threadId: "thread-1",
      providerId: "claude",
      cwd: "/work",
      mcpServers: [
        {
          id: "computer-use",
          name: "computer_use",
          enabled: true,
          timeoutMs: 30000,
          transport: {
            type: "http",
            url: "http://user:pass@127.0.0.1:12345/mcp",
            headers: { Authorization: "Bearer example" },
          },
        },
      ],
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "error",
      code: "invalid_frame",
    });
    expect(startSession).not.toHaveBeenCalled();
    harness.close();
    await harness.loop;
    harness.dispose();
  });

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
      mcpServers: [
        {
          id: "computer-use",
          name: "computer_use",
          enabled: true,
          timeoutMs: 30000,
          description: "",
          transport: {
            type: "http",
            url: "http://127.0.0.1:12345/mcp",
            headers: { Authorization: "Bearer example" },
          },
        },
        {
          id: "docs",
          name: "docs",
          enabled: true,
          timeoutMs: 30000,
          description: "",
          transport: {
            type: "http",
            url: "https://example.test/mcp",
            headers: { Authorization: "Bearer example" },
          },
        },
      ],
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
      mcpServers: [
        {
          id: "computer-use",
          name: "computer_use",
          enabled: true,
          timeoutMs: 30000,
          description: "",
          transport: {
            type: "http",
            url: "http://127.0.0.1:12345/mcp",
            headers: { Authorization: "Bearer example" },
          },
        },
        {
          id: "docs",
          name: "docs",
          enabled: true,
          timeoutMs: 30000,
          description: "",
          transport: {
            type: "http",
            url: "https://example.test/mcp",
            headers: { Authorization: "Bearer example" },
          },
        },
      ],
    });

    const events: SidecarEvent[] = [
      {
        type: "runtime_event",
        sessionId: "session-1",
        event: {
          type: "content.delta",
          threadId: "thread-1",
          itemId: "reason-1",
          stream: "reasoning_text",
          delta: "Thinking",
        },
      },
      {
        type: "runtime_event",
        sessionId: "session-1",
        event: {
          type: "item.started",
          threadId: "thread-1",
          itemId: "tool-1",
          itemType: "file_change",
          parentItemId: "agent-1",
          payload: { name: "Read", status: "running" },
        },
      },
    ];
    sendPrompt.mockImplementation((_request, turn) => {
      for (const event of events) turn.emit(event);
      return { stopReason: "end_turn" };
    });

    harness.send({
      type: "send_prompt",
      sessionId: "session-1",
      turnId: "turn-1",
      prompt: "hello",
    });

    for (const event of events) await expect(harness.nextEvent()).resolves.toEqual(event);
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
        type: "session_status",
        sessionId: request.sessionId,
        status: "working",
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
      type: "session_status",
      sessionId: "session-1",
      status: "working",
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

  it("refuses a host that still speaks the narrowed version 4 events", async () => {
    const { driver } = createDriver();
    const harness = createHarness(driver, { policy: TEST_POLICY });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      protocolVersion: SIDECAR_PROTOCOL_VERSION,
    });
    harness.send({ type: "hello", protocolVersion: 4, clientVersion: "older-host" });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "error",
      code: "protocol_version_mismatch",
      fatal: true,
    });
    await expect(harness.loop).resolves.toEqual({ reason: "fatal" });
    harness.dispose();
  });

  it("cancels a turn the provider started while no host turn is running", async () => {
    const { driver, cancel } = createDriver();
    const harness = createHarness(driver, { policy: TEST_POLICY });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "hello" });
    harness.send(HELLO_REQUEST);
    harness.send({
      type: "start_session",
      sessionId: "session-1",
      threadId: "thread-1",
      providerId: "claude",
      cwd: "/work",
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "session_started" });
    harness.send({ type: "cancel", sessionId: "session-1", turnId: "turn-own" });
    harness.send({ type: "shutdown" });
    await expect(harness.loop).resolves.toEqual({ reason: "shutdown" });
    expect(cancel).toHaveBeenCalledWith({
      type: "cancel",
      sessionId: "session-1",
      turnId: "turn-own",
    });
    harness.dispose();
  });

  it("keeps every outgoing frame within the host's line limit", async () => {
    const delta = "\u{1F600}".repeat(DEFAULT_MAX_FRAME_BYTES / 4);
    const output = "x".repeat(DEFAULT_MAX_FRAME_BYTES + 1);
    const { driver, sendPrompt } = createDriver();
    const harness = createHarness(driver, { policy: TEST_POLICY });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "hello" });
    harness.send(HELLO_REQUEST);
    harness.send({
      type: "start_session",
      sessionId: "session-1",
      threadId: "thread-1",
      providerId: "claude",
      cwd: "/work",
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "session_started" });
    sendPrompt.mockImplementation((_request, turn) => {
      turn.emit({
        type: "runtime_event",
        sessionId: "session-1",
        event: {
          type: "content.delta",
          threadId: "thread-1",
          itemId: "message",
          stream: "assistant_text",
          delta,
          replace: true,
        },
      });
      turn.emit({
        type: "runtime_event",
        sessionId: "session-1",
        event: {
          type: "item.completed",
          threadId: "thread-1",
          itemId: "tool-1",
          payload: {
            status: "success",
            result: output,
            images: [`data:image/png;base64,${output}`],
          },
        },
      });
      return { stopReason: "end_turn" };
    });
    harness.send({ type: "send_prompt", sessionId: "session-1", turnId: "t", prompt: "go" });

    const events: Extract<SidecarEvent, { type: "runtime_event" }>["event"][] = [];
    for (;;) {
      const frame = await harness.nextEvent();
      // The host counts the newline against its limit.
      expect(Buffer.byteLength(`${JSON.stringify(frame)}\n`)).toBeLessThanOrEqual(
        DEFAULT_MAX_FRAME_BYTES,
      );
      if (frame.type === "turn_completed") break;
      if (frame.type === "runtime_event") events.push(frame.event);
    }
    const deltas = events.filter((event) => event.type === "content.delta");
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.map((event) => event.delta).join("")).toBe(delta);
    expect(deltas.map((event) => event.replace)).toEqual([
      true,
      ...deltas.slice(1).map(() => undefined),
    ]);
    for (const event of deltas) expect(event.delta.isWellFormed()).toBe(true);
    expect(events.at(-1)).toMatchObject({
      type: "item.completed",
      itemId: "tool-1",
      payload: { status: "success", result: expect.stringContaining("[truncated "), images: [] },
    });
    harness.close();
    await harness.loop;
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
      type: "runtime_event",
      sessionId: "s-rpc",
      event: {
        type: "request.opened",
        threadId: "t-rpc",
        requestId: "req-1",
        requestType: "tool_user_input",
        payload: { summary: "Allow?" },
      },
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "runtime_event",
      sessionId: "s-rpc",
      event: { type: "request.opened", requestId: "req-1" },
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
