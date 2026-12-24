import type { RuntimeEvent } from "@/shared/contracts";
import { attachErrorDetails, msg } from "@/shared/messages";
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
  type SidecarPromptConfig,
  type SidecarTurnContext,
  SIDECAR_FORCE_STOP_ACTION,
  SIDECAR_STEER_CONTEXT_ACTION,
} from "./sidecarEntry";
import { createProductionSidecarDriver } from "./productionDriver";

type SessionFactoryFn = (input: CreateStructuredSessionInput) => Promise<StructuredSessionHandle>;

const claudeCreateStructuredSession = vi.fn<SessionFactoryFn>();
const cursorCreateGrokSdkSession = vi.fn<SessionFactoryFn>();
const primeProjectShellEnv = vi.fn<(cwd: string) => Promise<undefined>>();

// A real probe would start the user's login shell.
vi.mock("@/supervisor/agents/base/processRuntime", () => ({ primeProjectShellEnv }));

vi.mock("@/supervisor/agents/claude/sdkSession", () => ({
  ClaudeSdkSession: {
    createSidecar: claudeCreateStructuredSession,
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

  it("synchronizes scoped Claude WSL relay grants and rejects other launches", async () => {
    const updateMcpServers = vi
      .fn<NonNullable<StructuredSessionHandle["updateMcpServers"]>>()
      .mockResolvedValue(undefined);
    const fake = makeFakeHandle({
      updateMcpServers,
      startTurn: async () => ({ outcome: "completed-without-turn" }),
    });
    claudeCreateStructuredSession.mockResolvedValue(fake.handle);
    const driver = createProductionSidecarDriver();
    const relayPath = "/mnt/c/Poracode/resources/poracode-mcp-relay.exe";
    const server = {
      id: "browser",
      name: "browser",
      description: "",
      enabled: true,
      timeoutMs: 30000,
      transport: {
        type: "stdio" as const,
        command: relayPath,
        args: [
          "--launch-file",
          "C:\\Temp\\poracode-mcp-12345678-1234-1234-1234-123456789abc\\mcp.json",
        ],
        env: {},
      },
    };
    const start = {
      type: "start_session" as const,
      sessionId: "s",
      threadId: "t",
      providerId: "claude",
      cwd: "/work",
      wslLocation: { distro: "Ubuntu", linuxPath: "/work", relayPath },
    };
    await expect(
      driver.startSession({ ...start, providerId: "cursor", mcpServers: [server] }),
    ).rejects.toThrow("WSL");
    await expect(
      driver.startSession({
        ...start,
        mcpServers: [{ ...server, transport: { ...server.transport, command: "/bin/sh" } }],
      }),
    ).rejects.toThrow("WSL");
    await driver.startSession({ ...start, mcpServers: [server] });
    expect(claudeCreateStructuredSession).toHaveBeenCalledWith(
      expect.objectContaining({ mcpServers: [server] }),
    );
    const lazy = makeFakeHandle({
      updateMcpServers,
      startTurn: async () => ({ outcome: "completed-without-turn" }),
    });
    claudeCreateStructuredSession.mockResolvedValueOnce(lazy.handle);
    await driver.startSession({
      ...start,
      sessionId: "lazy",
      wslLocation: { distro: "Ubuntu", linuxPath: "/work" },
    });
    const prompt = {
      type: "send_prompt" as const,
      sessionId: "lazy",
      turnId: "turn",
      prompt: "hello",
    };
    const context: SidecarTurnContext = {
      sessionId: "lazy",
      turnId: "turn",
      signal: new AbortController().signal,
      emit: () => {},
    };
    await expect(driver.sendPrompt({ ...prompt, mcpServers: [server] }, context)).rejects.toThrow(
      "WSL",
    );
    await driver.sendPrompt({ ...prompt, relayPath, mcpServers: [server] }, context);
    expect(updateMcpServers).toHaveBeenLastCalledWith([server]);
    await expect(
      driver.sendPrompt({ ...prompt, relayPath: "/mnt/c/other.exe", mcpServers: [] }, context),
    ).rejects.toThrow("identity");
    await driver.sendPrompt({ ...prompt, mcpServers: [] }, context);
    expect(updateMcpServers).toHaveBeenLastCalledWith([]);
    await driver.shutdown?.();
  });

  it("routes Claude WSL sessions to the Linux location without host grants", async () => {
    const fake = makeFakeHandle();
    claudeCreateStructuredSession.mockResolvedValueOnce(fake.handle);
    const driver = createProductionSidecarDriver();
    const request = {
      type: "start_session" as const,
      sessionId: "wsl",
      threadId: "thread",
      providerId: "claude",
      cwd: "/home/user/repo",
      wslLocation: { distro: "Ubuntu", linuxPath: "/home/user/repo" },
    };
    await driver.startSession(request);
    expect(claudeCreateStructuredSession).toHaveBeenCalledWith(
      expect.objectContaining({
        projectLocation: {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/home/user/repo",
          uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\user\\repo",
        },
      }),
    );
    await expect(
      driver.startSession({ ...request, sessionId: "bad", profileEnv: {} }),
    ).rejects.toThrow("WSL");
    await expect(
      driver.startSession({ ...request, sessionId: "bad", cwd: "/other" }),
    ).rejects.toThrow("WSL");
    const cursor = makeFakeHandle();
    cursorCreateGrokSdkSession.mockResolvedValueOnce(cursor.handle);
    await driver.startSession({ ...request, sessionId: "cursor-wsl", providerId: "cursor" });
    expect(cursorCreateGrokSdkSession).toHaveBeenCalledWith(
      expect.objectContaining({
        projectLocation: {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/home/user/repo",
          uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\user\\repo",
        },
      }),
    );
    await expect(
      driver.startSession({ ...request, sessionId: "bad", providerId: "cursor", profileEnv: {} }),
    ).rejects.toThrow("WSL");
    await expect(
      driver.startSession({
        ...request,
        sessionId: "bad",
        providerId: "cursor",
        mcpServers: [{} as never],
      }),
    ).rejects.toThrow("WSL");
    await expect(
      driver.startSession({ ...request, sessionId: "bad", mcpServers: [{} as never] }),
    ).rejects.toThrow("WSL");
    expect(claudeCreateStructuredSession).toHaveBeenCalledTimes(1);
    await driver.shutdown?.();
  });

  it("passes profile environments only to the matching provider session", async () => {
    const first = makeFakeHandle();
    const second = makeFakeHandle();
    const cursor = makeFakeHandle();
    claudeCreateStructuredSession
      .mockResolvedValueOnce(first.handle)
      .mockResolvedValueOnce(second.handle);
    cursorCreateGrokSdkSession.mockResolvedValueOnce(cursor.handle);
    const driver = createProductionSidecarDriver();
    const start = {
      type: "start_session" as const,
      threadId: "t",
      providerId: "claude",
      cwd: "/work",
    };
    await driver.startSession({
      ...start,
      sessionId: "one",
      contextSize: "200k",
      profileEnv: { TOKEN: "synthetic", EMPTY: "" },
    });
    await driver.startSession({ ...start, sessionId: "two" });
    expect(claudeCreateStructuredSession).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        env: { TOKEN: "synthetic", EMPTY: "" },
        config: { model: "auto", contextSize: "200k" },
      }),
    );
    expect(claudeCreateStructuredSession.mock.calls[1]?.[0]).not.toHaveProperty("env");
    await driver.startSession({
      ...start,
      sessionId: "three",
      providerId: "cursor",
      profileEnv: { TOKEN: "cursor fixture" },
    });
    expect(cursorCreateGrokSdkSession).toHaveBeenCalledWith(
      expect.objectContaining({ env: { TOKEN: "cursor fixture" } }),
    );
    await driver.shutdown?.();
  });

  it("replaces prompt settings on each turn and passes steer settings", async () => {
    const fake = makeFakeHandle({ waitsForInterruptedTurnCompletion: true });
    const steerTurn = vi.fn<NonNullable<StructuredSessionHandle["steerTurn"]>>(async () => {});
    fake.handle.steerTurn = steerTurn;
    claudeCreateStructuredSession.mockResolvedValueOnce(fake.handle);
    const driver = createProductionSidecarDriver();
    await driver.startSession({
      type: "start_session",
      sessionId: "s",
      threadId: "t",
      providerId: "claude",
      cwd: "/work",
      model: "launch",
    });
    const submit = async (turnId: string, config?: SidecarPromptConfig) => {
      const controller = new AbortController();
      const turn = driver.sendPrompt(
        {
          type: "send_prompt",
          sessionId: "s",
          turnId,
          prompt: "hello",
          ...(config ? { config } : {}),
        },
        {
          sessionId: "s",
          turnId,
          signal: controller.signal,
          emit: () => {},
        },
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      controller.abort();
      await turn;
      fake.getListener()?.onRuntimeEvent?.({
        type: "turn.completed",
        threadId: "t",
        turnId,
        state: "interrupted",
      });
    };
    await submit("one", { model: "new", mode: "plan", fast: true });
    await driver.steerTurn?.({
      type: "steer_turn",
      rpcId: "r",
      sessionId: "s",
      turnId: "steer",
      prompt: "pivot",
      segments: [{ kind: "attachment", path: "/work/shot.png" }],
      config: { model: "other", effort: "high" },
    });
    expect(steerTurn).toHaveBeenCalledWith(
      "pivot",
      { model: "other", effort: "high" },
      [{ kind: "attachment", path: "/work/shot.png" }],
      { userMessageItemId: "steer" },
    );
    await submit("two");
    expect(fake.startTurn).toHaveBeenNthCalledWith(
      1,
      "hello",
      { model: "new", mode: "plan", fast: true },
      undefined,
    );
    expect(fake.startTurn).toHaveBeenNthCalledWith(2, "hello", { model: "launch" }, undefined);
    await driver.shutdown?.();
  });

  it("starts the provider with the host's saved agent settings", async () => {
    const fake = makeFakeHandle();
    claudeCreateStructuredSession.mockResolvedValueOnce(fake.handle);
    const harness = createHarness(createProductionSidecarDriver());
    await harness.nextEvent();
    harness.send({
      type: "start_session",
      sessionId: "s",
      threadId: "t",
      providerId: "claude",
      cwd: "/work",
      agentSettings: { chromeIntegration: false, scrollSpeed: "3" },
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "session_started" });
    expect(claudeCreateStructuredSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentSettings: { chromeIntegration: false, scrollSpeed: "3" },
      }),
    );
    harness.close();
    await harness.loop;
  });

  it("runs a provider session action and explains a failed one", async () => {
    const invokeSessionAction = vi
      .fn<NonNullable<StructuredSessionHandle["invokeSessionAction"]>>()
      .mockResolvedValueOnce({ output: "done" })
      .mockRejectedValueOnce(new Error("task is gone"));
    const fake = makeFakeHandle({ invokeSessionAction });
    claudeCreateStructuredSession.mockResolvedValueOnce(fake.handle);
    const harness = createHarness(createProductionSidecarDriver());
    await harness.nextEvent();
    harness.send({
      type: "start_session",
      sessionId: "s",
      threadId: "t",
      providerId: "claude",
      cwd: "/work",
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "session_started" });
    const invoke = (rpcId: string) =>
      harness.send({
        type: "invoke_session_action",
        rpcId,
        sessionId: "s",
        actionId: "background-task.output.v1",
        payload: { taskId: "task" },
      });
    invoke("one");
    await expect(harness.nextEvent()).resolves.toEqual({
      type: "rpc_result",
      rpcId: "one",
      sessionId: "s",
      ok: true,
      result: { output: "done" },
    });
    expect(invokeSessionAction).toHaveBeenCalledWith("background-task.output.v1", {
      taskId: "task",
    });
    invoke("two");
    await expect(harness.nextEvent()).resolves.toMatchObject({
      rpcId: "two",
      ok: false,
      error: attachErrorDetails(msg("thread.sessionActionFailed"), "task is gone"),
    });
    harness.close();
    await harness.loop;
  });

  it("force-completes a stopped session and returns what stayed unconfirmed", async () => {
    const forceCompleteTurn = vi.fn<() => void>();
    const forcedStopWarning = vi
      .fn<() => Promise<string | undefined>>()
      .mockResolvedValueOnce("Background work may still be running.")
      .mockResolvedValueOnce(undefined);
    const fake = makeFakeHandle({ forceCompleteTurn, forcedStopWarning });
    claudeCreateStructuredSession.mockResolvedValueOnce(fake.handle);
    const driver = createProductionSidecarDriver();
    await driver.startSession({
      type: "start_session",
      sessionId: "s",
      threadId: "t",
      providerId: "claude",
      cwd: "/work",
    });
    const stop = () =>
      driver.invokeSessionAction!({
        type: "invoke_session_action",
        rpcId: "stop",
        sessionId: "s",
        actionId: SIDECAR_FORCE_STOP_ACTION,
        payload: {},
      });
    await expect(stop()).resolves.toEqual({ warning: "Background work may still be running." });
    await expect(stop()).resolves.toEqual({});
    expect(forceCompleteTurn).toHaveBeenCalledTimes(2);
    expect(fake.dispose).not.toHaveBeenCalled();
    await driver.shutdown?.();
  });

  it("lets only a session that can delegate be steered mid-turn", async () => {
    const steerContext = vi.fn<(text: string) => Promise<void>>(async () => {});
    claudeCreateStructuredSession.mockResolvedValueOnce(makeFakeHandle({ steerContext }).handle);
    const driver = createProductionSidecarDriver();
    const start = {
      type: "start_session" as const,
      threadId: "t",
      providerId: "claude",
      cwd: "/work",
    };
    const server = {
      id: "crossagents",
      name: "crossagents",
      description: "",
      enabled: true,
      timeoutMs: 30000,
      transport: { type: "http" as const, url: "http://127.0.0.1/mcp", headers: {} },
    };
    await driver.startSession({ ...start, sessionId: "lead", mcpServers: [server] });
    expect(claudeCreateStructuredSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ mayReceiveContextSteers: true }),
    );
    await driver.invokeSessionAction?.({
      type: "invoke_session_action",
      rpcId: "steer",
      sessionId: "lead",
      actionId: SIDECAR_STEER_CONTEXT_ACTION,
      payload: { text: "delegate" },
    });
    expect(steerContext).toHaveBeenCalledWith("delegate");

    claudeCreateStructuredSession.mockResolvedValueOnce(makeFakeHandle({}).handle);
    await driver.startSession({ ...start, sessionId: "plain" });
    expect(claudeCreateStructuredSession.mock.lastCall?.[0]).not.toHaveProperty(
      "mayReceiveContextSteers",
    );
    await driver.shutdown?.();
  });

  it("releases only the ended session and reuses its capacity", async () => {
    const first = makeFakeHandle();
    const second = makeFakeHandle();
    const third = makeFakeHandle();
    claudeCreateStructuredSession
      .mockResolvedValueOnce(first.handle)
      .mockResolvedValueOnce(second.handle)
      .mockResolvedValueOnce(third.handle);
    const driver = createProductionSidecarDriver({ maxConcurrentSessions: 2 });
    const start = (sessionId: string) =>
      driver.startSession({
        type: "start_session",
        sessionId,
        threadId: sessionId,
        providerId: "claude",
        cwd: "/work",
      });
    await start("first");
    await start("second");
    await driver.endSession?.({ type: "end_session", sessionId: "first" });
    expect(first.dispose).toHaveBeenCalledTimes(1);
    expect(second.dispose).not.toHaveBeenCalled();
    await start("third");
    await driver.shutdown?.();
    expect(first.dispose).toHaveBeenCalledTimes(1);
    expect(second.dispose).toHaveBeenCalledTimes(1);
    expect(third.dispose).toHaveBeenCalledTimes(1);
  });

  it("retries a failed release without interrupting another session", async () => {
    const first = makeFakeHandle();
    const second = makeFakeHandle();
    const third = makeFakeHandle();
    first.dispose.mockRejectedValueOnce(new Error("dispose failed"));
    claudeCreateStructuredSession
      .mockResolvedValueOnce(first.handle)
      .mockResolvedValueOnce(second.handle)
      .mockResolvedValueOnce(third.handle);
    const driver = createProductionSidecarDriver({ maxConcurrentSessions: 2 });
    const start = (sessionId: string) =>
      driver.startSession({
        type: "start_session",
        sessionId,
        threadId: sessionId,
        providerId: "claude",
        cwd: "/work",
      });
    await start("first");
    await start("second");
    await driver.endSession?.({ type: "end_session", sessionId: "first" });
    expect(first.dispose).toHaveBeenCalledTimes(2);
    expect(second.dispose).not.toHaveBeenCalled();
    await start("third");
    await driver.shutdown?.();
    expect(first.dispose).toHaveBeenCalledTimes(2);
    expect(second.dispose).toHaveBeenCalledTimes(1);
    expect(third.dispose).toHaveBeenCalledTimes(1);
  });

  it("retains failed releases within the session limit and retries them at shutdown", async () => {
    const first = makeFakeHandle();
    const second = makeFakeHandle();
    first.dispose
      .mockRejectedValueOnce(new Error("dispose failed"))
      .mockRejectedValueOnce(new Error("dispose failed"));
    claudeCreateStructuredSession
      .mockResolvedValueOnce(first.handle)
      .mockResolvedValueOnce(second.handle);
    const driver = createProductionSidecarDriver({ maxConcurrentSessions: 2 });
    const emit = vi.fn<(event: SidecarEvent) => void>();
    driver.setEmitter?.(emit);
    const start = (sessionId: string) =>
      driver.startSession({
        type: "start_session",
        sessionId,
        threadId: sessionId,
        providerId: "claude",
        cwd: "/work",
      });
    await start("first");
    await start("second");
    await expect(driver.endSession?.({ type: "end_session", sessionId: "first" })).rejects.toThrow(
      "dispose failed",
    );
    await expect(start("third")).rejects.toThrow("session limit");
    first.getListener()?.onRuntimeEvent?.({
      type: "request.resolved",
      threadId: "first",
      requestId: "request-1",
      outcome: "cancelled",
    });
    expect(emit).not.toHaveBeenCalled();
    expect(second.dispose).not.toHaveBeenCalled();
    await driver.shutdown?.();
    expect(first.dispose).toHaveBeenCalledTimes(3);
    expect(second.dispose).toHaveBeenCalledTimes(1);
  });

  it("reports a sanitized shutdown error after attempting every release", async () => {
    const first = makeFakeHandle();
    const second = makeFakeHandle();
    first.dispose.mockRejectedValue(new Error("sensitive provider detail"));
    claudeCreateStructuredSession
      .mockResolvedValueOnce(first.handle)
      .mockResolvedValueOnce(second.handle);
    const driver = createProductionSidecarDriver();
    for (const sessionId of ["first", "second"]) {
      await driver.startSession({
        type: "start_session",
        sessionId,
        threadId: sessionId,
        providerId: "claude",
        cwd: "/work",
      });
    }
    await expect(driver.endSession?.({ type: "end_session", sessionId: "first" })).rejects.toThrow(
      "sensitive provider detail",
    );
    await expect(driver.shutdown?.()).rejects.toEqual(
      new Error("Sidecar provider session cleanup failed."),
    );
    expect(first.dispose).toHaveBeenCalledTimes(3);
    expect(second.dispose).toHaveBeenCalledTimes(1);
  });

  it("disposes a provider created after its session was ended", async () => {
    const fake = makeFakeHandle();
    let finishFactory!: (handle: StructuredSessionHandle) => void;
    claudeCreateStructuredSession.mockReturnValueOnce(
      new Promise((resolve) => {
        finishFactory = resolve;
      }),
    );
    const driver = createProductionSidecarDriver();
    const start = driver.startSession({
      type: "start_session",
      sessionId: "first",
      threadId: "first",
      providerId: "claude",
      cwd: "/work",
    });
    await driver.endSession?.({ type: "end_session", sessionId: "first" });
    finishFactory(fake.handle);
    await expect(start).rejects.toThrow("shut down before activation");
    expect(fake.dispose).toHaveBeenCalledTimes(1);
    expect(fake.activate).not.toHaveBeenCalled();
    await driver.shutdown?.();
  });

  it.each([true, false])("streams one tool result (denied=%s)", async (denied) => {
    const claudeFake = makeFakeHandle();
    const cursorFake = makeFakeHandle();
    const emitted: RuntimeEvent[] = [];
    claudeFake.startTurn.mockImplementation(async () => {
      const listener = {
        onRuntimeEvent: (event: RuntimeEvent) => {
          emitted.push(event);
          claudeFake.getListener()?.onRuntimeEvent?.(event);
        },
      };
      listener.onRuntimeEvent({
        type: "item.started",
        threadId: "t-claude",
        itemId: "tool-1",
        itemType: "tool_call",
        payload: { name: "Read", args: { path: "README.md" }, status: "running" },
      });
      listener.onRuntimeEvent({
        type: "content.delta",
        threadId: "t-claude",
        itemId: "msg-1",
        stream: "assistant_text",
        delta: "hello ",
      });
      listener.onRuntimeEvent({
        type: "content.delta",
        threadId: "t-claude",
        itemId: "reason-1",
        stream: "reasoning_text",
        delta: "thinking",
      });
      listener.onRuntimeEvent({
        type: "usage.spent",
        threadId: "t-claude",
        usage: {
          counterKind: "per-call",
          counter: 12,
          scopeId: "scope",
          epoch: 0,
          sampleId: "sample",
        },
      });
      if (denied)
        listener.onRuntimeEvent({
          type: "item.updated",
          threadId: "t-claude",
          itemId: "tool-1",
          payload: { status: "error", result: { text: "User declined tool execution" } },
        });
      listener.onRuntimeEvent({
        type: "item.completed",
        threadId: "t-claude",
        itemId: "tool-1",
        ...(denied
          ? {}
          : { payload: { name: "Read", status: "success", result: { text: "contents" } } }),
      });
      listener.onRuntimeEvent({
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
      mcpServers: [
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

    expect(await harness.nextEvent()).toEqual({
      type: "session_started",
      sessionId: "sess-claude",
    });
    expect(claudeCreateStructuredSession).toHaveBeenCalledTimes(1);
    expect(claudeCreateStructuredSession).toHaveBeenCalledWith(
      expect.objectContaining({
        mcpServers: [
          expect.objectContaining({
            name: "docs",
            transport: expect.objectContaining({
              type: "http",
              headers: { Authorization: "Bearer example" },
            }),
          }),
        ],
      }),
    );
    expect(cursorCreateGrokSdkSession).not.toHaveBeenCalled();
    expect(claudeFake.activate).toHaveBeenCalledTimes(1);
    expect(claudeFake.openThread).toHaveBeenCalledWith({ model: "sonnet" }, undefined);

    harness.send({
      type: "send_prompt",
      sessionId: "sess-claude",
      turnId: "turn-1",
      prompt: "inspect readme",
    });

    // Every canonical event arrives as the provider reported it.
    for (let index = 0; index < (denied ? 7 : 6); index += 1) {
      expect(await harness.nextEvent()).toEqual({
        type: "runtime_event",
        sessionId: "sess-claude",
        event: emitted[index],
      });
    }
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

  it("keeps a profile session's error reasons and drops its launch values", async () => {
    const startTurn = vi
      .fn<NonNullable<StructuredSessionHandle["startTurn"]>>()
      .mockRejectedValue(new Error("Usage limit reached for /profiles/work (key fixture-key)"));
    const fake = makeFakeHandle({ startTurn });
    claudeCreateStructuredSession.mockResolvedValueOnce(fake.handle);
    const harness = createHarness(createProductionSidecarDriver());
    await harness.nextEvent();
    harness.send({
      type: "start_session",
      sessionId: "s",
      threadId: "t",
      providerId: "claude",
      cwd: "/work",
      profileEnv: { CLAUDE_CONFIG_DIR: "/profiles/work", API_KEY: "fixture-key" },
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "session_started" });

    fake.getListener()!.onRuntimeEvent!({
      type: "warning",
      threadId: "t",
      message: "Retrying after a rate limit in /profiles/work",
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      event: { message: "Retrying after a rate limit in <redacted>" },
    });
    fake.getListener()!.onRuntimeEvent!({
      type: "error",
      threadId: "t",
      message: "Please sign in again: fixture-key",
      reason: "auth_required",
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      event: { message: "Please sign in again: <redacted>", reason: "auth_required" },
    });
    harness.send({ type: "send_prompt", sessionId: "s", turnId: "one", prompt: "hello" });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "error",
      message: "Usage limit reached for <redacted> (key <redacted>)",
    });
    harness.close();
    await harness.loop;
  });

  it("drops an SDK key that arrived in the agent settings", async () => {
    const startTurn = vi
      .fn<NonNullable<StructuredSessionHandle["startTurn"]>>()
      .mockRejectedValue(new Error("Rejected key fixture-saved-key"));
    cursorCreateGrokSdkSession.mockResolvedValueOnce(makeFakeHandle({ startTurn }).handle);
    const harness = createHarness(createProductionSidecarDriver());
    await harness.nextEvent();
    harness.send({
      type: "start_session",
      sessionId: "s",
      threadId: "t",
      providerId: "cursor",
      cwd: "/work",
      agentSettings: { sdkApiKey: "fixture-saved-key" },
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "session_started" });
    harness.send({ type: "send_prompt", sessionId: "s", turnId: "one", prompt: "hello" });
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "error",
      message: "Rejected key <redacted>",
    });
    harness.close();
    await harness.loop;
  });

  it("reads the project's shell environment before starting the provider", async () => {
    const order: string[] = [];
    primeProjectShellEnv.mockImplementationOnce(async (cwd) => {
      order.push(cwd);
      return undefined;
    });
    claudeCreateStructuredSession.mockImplementationOnce(async () => {
      order.push("provider");
      return makeFakeHandle().handle;
    });
    const driver = createProductionSidecarDriver();
    await driver.startSession({
      type: "start_session",
      sessionId: "s",
      threadId: "t",
      providerId: "claude",
      cwd: "/work/project",
    });
    expect(order).toEqual(["/work/project", "provider"]);
    await driver.shutdown?.();
  });

  it("reports a session's slash commands when they change", async () => {
    const fake = makeFakeHandle();
    claudeCreateStructuredSession.mockResolvedValueOnce(fake.handle);
    const harness = createHarness(createProductionSidecarDriver());
    await harness.nextEvent();
    harness.send({
      type: "start_session",
      sessionId: "s",
      threadId: "t",
      providerId: "claude",
      cwd: "/work",
    });
    await expect(harness.nextEvent()).resolves.toMatchObject({ type: "session_started" });
    const slashCommands = [{ id: "ship", label: "ship", description: "Ship it" }];
    const update = { status: "idle", attention: "none", slashCommands } as const;

    fake.getListener()!.onUpdate(update);
    await expect(harness.nextEvent()).resolves.toMatchObject({
      type: "session_status",
      slashCommands,
    });
    // Every update repeats the inventory; only a change needs the wire.
    fake.getListener()!.onUpdate(update);
    await expect(harness.nextEvent()).resolves.not.toHaveProperty("slashCommands");
    fake.getListener()!.onUpdate({ ...update, slashCommands: [] });
    await expect(harness.nextEvent()).resolves.toMatchObject({ slashCommands: [] });
    harness.close();
    await harness.loop;
  });

  it("keeps many chat sessions open by default", async () => {
    claudeCreateStructuredSession.mockImplementation(async () => makeFakeHandle().handle);
    const driver = createProductionSidecarDriver();
    for (let index = 0; index < 64; index++) {
      await expect(
        Promise.resolve(
          driver.startSession({
            type: "start_session",
            sessionId: `s-${index}`,
            threadId: `t-${index}`,
            providerId: "claude",
            cwd: "/tmp/project",
          }),
        ),
      ).resolves.toBeUndefined();
    }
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

  it("forwards session notices after the turn has settled", async () => {
    const fake = makeFakeHandle();
    claudeCreateStructuredSession.mockResolvedValue(fake.handle);
    const driver = createProductionSidecarDriver();
    const harness = createHarness(driver);
    expect(await harness.nextEvent()).toMatchObject({ type: "hello" });
    harness.send({
      type: "start_session",
      sessionId: "s-notice",
      threadId: "t-notice",
      providerId: "claude",
      cwd: "/tmp/project",
    });
    expect(await harness.nextEvent()).toEqual({ type: "session_started", sessionId: "s-notice" });
    fake.getListener()?.onRuntimeEvent?.({
      type: "warning",
      threadId: "t-notice",
      message: "Claude could not save its session transcript.",
      presentation: "notice",
    });
    expect(await harness.nextEvent()).toEqual({
      type: "runtime_event",
      sessionId: "s-notice",
      event: {
        type: "warning",
        threadId: "t-notice",
        message: "Claude could not save its session transcript.",
        presentation: "notice",
      },
    });
    harness.close();
    await harness.loop;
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
      type: "runtime_event",
      sessionId: "s-ctrl",
      event: {
        type: "request.opened",
        threadId: "t-ctrl",
        requestId: "req-9",
        requestType: "tool_user_input",
        payload: { summary: "Name?", details: { question: "Name?" } },
      },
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
      requestId: "req-9",
      outcome: "accepted",
    });
    expect(await harness.nextEvent()).toEqual({
      type: "runtime_event",
      sessionId: "s-ctrl",
      event: {
        type: "request.resolved",
        threadId: "t-ctrl",
        requestId: "req-9",
        outcome: "accepted",
      },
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

  it.each([
    { providerId: "claude", factory: claudeCreateStructuredSession },
    { providerId: "cursor", factory: cursorCreateGrokSdkSession },
  ])(
    "resolves each $providerId turn's MCP set and rejects invalid updates before starting",
    async ({ providerId, factory }) => {
      const updateMcpServers = vi
        .fn<NonNullable<StructuredSessionHandle["updateMcpServers"]>>()
        .mockResolvedValue(undefined);
      const fake = makeFakeHandle({ updateMcpServers });
      factory.mockResolvedValue(fake.handle);
      const driver = createProductionSidecarDriver();
      const harness = createHarness(driver);
      expect(await harness.nextEvent()).toMatchObject({ type: "hello" });
      const server = {
        id: "docs",
        name: "docs",
        description: "",
        enabled: true,
        timeoutMs: 30000,
        transport: {
          type: "http" as const,
          url: "https://example.test/mcp",
          headers: { Authorization: "Bearer example" },
        },
      };
      harness.send({
        type: "start_session",
        sessionId: "s",
        threadId: "t",
        providerId,
        cwd: "/tmp/project",
        mcpServers: [server],
      });
      expect(await harness.nextEvent()).toMatchObject({ type: "session_started" });
      expect(factory).toHaveBeenCalledWith(expect.objectContaining({ mcpServers: [server] }));

      fake.startTurn.mockImplementation(async () => ({ outcome: "completed-without-turn" }));
      harness.send({
        type: "send_prompt",
        sessionId: "s",
        turnId: "one",
        prompt: "one",
        mcpServers: [],
      });
      expect(await harness.nextEvent()).toMatchObject({ type: "turn_completed", turnId: "one" });
      expect(updateMcpServers).toHaveBeenLastCalledWith([]);
      expect(fake.startTurn).toHaveBeenCalledTimes(1);

      harness.send({
        type: "send_prompt",
        sessionId: "s",
        turnId: "bad",
        prompt: "bad",
        mcpServers: [{ ...server, disabledTools: ["read"] }],
      });
      expect(await harness.nextEvent()).toMatchObject({ type: "error", code: "turn_failed" });
      expect(await harness.nextEvent()).toMatchObject({ type: "turn_completed", turnId: "bad" });
      expect(fake.startTurn).toHaveBeenCalledTimes(1);
      expect(updateMcpServers).toHaveBeenLastCalledWith([]);

      harness.send({
        type: "send_prompt",
        sessionId: "s",
        turnId: "invalid",
        prompt: "invalid",
        mcpServers: [{ secret: "not a server" }],
      });
      expect(await harness.nextEvent()).toMatchObject({
        type: "error",
        code: "turn_failed",
        message: "Invalid MCP configuration.",
      });
      expect(await harness.nextEvent()).toMatchObject({
        type: "turn_completed",
        turnId: "invalid",
      });
      expect(fake.startTurn).toHaveBeenCalledTimes(1);

      harness.send({
        type: "send_prompt",
        sessionId: "s",
        turnId: "two",
        prompt: "two",
        mcpServers: [server],
      });
      expect(await harness.nextEvent()).toMatchObject({ type: "turn_completed", turnId: "two" });
      expect(updateMcpServers).toHaveBeenLastCalledWith([server]);
      harness.send({ type: "shutdown" });
      await harness.loop;
    },
  );

  it("preserves ordinary provider errors with an empty MCP set", async () => {
    const fake = makeFakeHandle({
      updateMcpServers: async () => {},
      startTurn: async () => {
        throw new Error("provider unavailable");
      },
    });
    claudeCreateStructuredSession.mockResolvedValue(fake.handle);
    const harness = createHarness(createProductionSidecarDriver());
    expect(await harness.nextEvent()).toMatchObject({ type: "hello" });
    harness.send({
      type: "start_session",
      sessionId: "s",
      threadId: "t",
      providerId: "claude",
      cwd: "/tmp/project",
    });
    expect(await harness.nextEvent()).toMatchObject({ type: "session_started" });
    harness.send({
      type: "send_prompt",
      sessionId: "s",
      turnId: "one",
      prompt: "one",
      mcpServers: [],
    });
    expect(await harness.nextEvent()).toMatchObject({
      type: "error",
      message: "provider unavailable",
    });
    expect(await harness.nextEvent()).toMatchObject({ type: "turn_completed", turnId: "one" });
    harness.send({ type: "shutdown" });
    await harness.loop;
  });

  it("does not admit a new turn while the previous interrupt is pending", async () => {
    const interrupt = Promise.withResolvers<void>();
    const fake = makeFakeHandle({
      waitsForInterruptedTurnCompletion: true,
      interruptTurn: () => interrupt.promise,
    });
    claudeCreateStructuredSession.mockResolvedValue(fake.handle);
    const driver = createProductionSidecarDriver();
    await driver.startSession({
      type: "start_session",
      sessionId: "s",
      threadId: "t",
      providerId: "claude",
      cwd: "/tmp/project",
    });
    const first = new AbortController();
    const submit = (turnId: string, signal: AbortSignal) =>
      driver.sendPrompt(
        { type: "send_prompt", sessionId: "s", turnId, prompt: turnId },
        { sessionId: "s", turnId, signal, emit: () => {} },
      );
    const running = submit("first", first.signal);
    await vi.waitFor(() => expect(fake.startTurn).toHaveBeenCalledOnce());
    const cancel = driver.cancel({ type: "cancel", sessionId: "s", turnId: "first" });
    first.abort();
    await running;
    const skipped = new AbortController();
    const skippedTurn = submit("skipped", skipped.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    skipped.abort();
    await skippedTurn;
    const second = new AbortController();
    const next = submit("second", second.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fake.startTurn).toHaveBeenCalledOnce();
    expect(fake.interruptTurn).toHaveBeenCalledOnce();
    fake.getListener()?.onRuntimeEvent?.({
      type: "turn.completed",
      threadId: "t",
      turnId: "first",
      state: "interrupted",
    });
    interrupt.resolve();
    await cancel;
    await vi.waitFor(() => expect(fake.startTurn).toHaveBeenCalledTimes(2));
    second.abort();
    await next;
    await driver.shutdown?.();
  });

  it("waits for the Claude result after interrupt acknowledgement before starting a follow-up", async () => {
    const fake = makeFakeHandle({ waitsForInterruptedTurnCompletion: true });
    claudeCreateStructuredSession.mockResolvedValue(fake.handle);
    const driver = createProductionSidecarDriver();
    await driver.startSession({
      type: "start_session",
      sessionId: "s",
      threadId: "t",
      providerId: "claude",
      cwd: "/tmp/project",
    });
    const submit = (turnId: string, signal: AbortSignal) =>
      driver.sendPrompt(
        { type: "send_prompt", sessionId: "s", turnId, prompt: turnId },
        { sessionId: "s", turnId, signal, emit: () => {} },
      );
    const first = new AbortController();
    const running = submit("first", first.signal);
    await vi.waitFor(() => expect(fake.startTurn).toHaveBeenCalledOnce());
    await driver.cancel({ type: "cancel", sessionId: "s", turnId: "first" });
    await running;
    const second = new AbortController();
    const next = submit("second", second.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fake.startTurn).toHaveBeenCalledOnce();
    fake.getListener()?.onRuntimeEvent?.({
      type: "turn.completed",
      threadId: "t",
      turnId: "old-provider-turn",
      state: "interrupted",
    });
    await vi.waitFor(() => expect(fake.startTurn).toHaveBeenCalledTimes(2));
    second.abort();
    await next;
    await driver.shutdown?.();
  });

  it("does not start a follow-up after interruption fails", async () => {
    const fake = makeFakeHandle({
      waitsForInterruptedTurnCompletion: true,
      interruptTurn: async () => {
        throw new Error("interrupt failed");
      },
    });
    claudeCreateStructuredSession.mockResolvedValue(fake.handle);
    const driver = createProductionSidecarDriver();
    await driver.startSession({
      type: "start_session",
      sessionId: "s",
      threadId: "t",
      providerId: "claude",
      cwd: "/tmp/project",
    });
    const submit = (turnId: string) =>
      driver.sendPrompt(
        { type: "send_prompt", sessionId: "s", turnId, prompt: turnId },
        { sessionId: "s", turnId, signal: new AbortController().signal, emit: () => {} },
      );
    const running = submit("first");
    await vi.waitFor(() => expect(fake.startTurn).toHaveBeenCalledOnce());
    await expect(
      driver.cancel({ type: "cancel", sessionId: "s", turnId: "first" }),
    ).rejects.toThrow("interrupt failed");
    await running;
    await expect(submit("second")).rejects.toThrow("interrupt failed");
    expect(fake.startTurn).toHaveBeenCalledOnce();
    await driver.shutdown?.();
  });

  it("releases a pending interruption when the session closes", async () => {
    const interrupt = Promise.withResolvers<void>();
    const fake = makeFakeHandle({
      waitsForInterruptedTurnCompletion: true,
      interruptTurn: () => interrupt.promise,
    });
    claudeCreateStructuredSession.mockResolvedValue(fake.handle);
    const driver = createProductionSidecarDriver();
    await driver.startSession({
      type: "start_session",
      sessionId: "s",
      threadId: "t",
      providerId: "claude",
      cwd: "/tmp/project",
    });
    const running = driver.sendPrompt(
      { type: "send_prompt", sessionId: "s", turnId: "first", prompt: "first" },
      { sessionId: "s", turnId: "first", signal: new AbortController().signal, emit: () => {} },
    );
    await vi.waitFor(() => expect(fake.startTurn).toHaveBeenCalledOnce());
    const cancel = driver.cancel({ type: "cancel", sessionId: "s", turnId: "first" });
    await vi.waitFor(() => expect(fake.interruptTurn).toHaveBeenCalledOnce());
    fake.getListener()?.onClose?.();
    await Promise.all([
      expect(running).rejects.toThrow("closed unexpectedly"),
      expect(cancel).rejects.toThrow("closed during interruption"),
    ]);
    interrupt.resolve();
    await driver.shutdown?.();
  });

  it("does not settle a newer turn when a cancelled MCP update rejects late", async () => {
    const pending = Promise.withResolvers<void>();
    const updateMcpServers = vi.fn<NonNullable<StructuredSessionHandle["updateMcpServers"]>>(
      () => pending.promise,
    );
    const fake = makeFakeHandle({ updateMcpServers });
    claudeCreateStructuredSession.mockResolvedValue(fake.handle);
    const harness = createHarness(createProductionSidecarDriver());
    expect(await harness.nextEvent()).toMatchObject({ type: "hello" });
    harness.send({
      type: "start_session",
      sessionId: "s",
      threadId: "t",
      providerId: "claude",
      cwd: "/tmp/project",
    });
    expect(await harness.nextEvent()).toMatchObject({ type: "session_started" });
    harness.send({
      type: "send_prompt",
      sessionId: "s",
      turnId: "first",
      prompt: "first",
      mcpServers: [],
    });
    await vi.waitFor(() => expect(updateMcpServers).toHaveBeenCalledOnce());
    harness.send({ type: "cancel", sessionId: "s", turnId: "first" });
    expect(await harness.nextEvent()).toMatchObject({ type: "turn_completed", turnId: "first" });
    harness.send({ type: "send_prompt", sessionId: "s", turnId: "second", prompt: "second" });
    await vi.waitFor(() =>
      expect(fake.startTurn).toHaveBeenCalledWith("second", { model: "auto" }, undefined),
    );
    pending.reject(new Error("late update failure"));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    harness.send({ type: "cancel", sessionId: "s", turnId: "second" });
    expect(await harness.nextEvent()).toMatchObject({
      type: "turn_completed",
      turnId: "second",
      stopReason: SIDECAR_CANCELLED_STOP_REASON,
    });
    harness.send({ type: "shutdown" });
    await harness.loop;
  });
});
