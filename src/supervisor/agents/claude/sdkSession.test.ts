import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type {
  CanUseTool,
  PermissionMode,
  Query,
  SDKControlGetContextUsageResponse,
  SDKMessage,
  SDKUserMessage,
  SpawnOptions,
  SpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  ProjectLocation,
  RuntimeEvent,
  SessionRef,
  ThreadConfig,
  ThreadServerRequestId,
} from "@/shared/contracts";
import type { StructuredSessionUpdate } from "../base";
import { ClaudeSdkSession } from "./sdkSession";
import { msg } from "@/shared/messages";

const mockSdk = vi.hoisted(() => ({
  query: vi.fn<(input: unknown) => Query>(),
}));

const mockChildProcess = vi.hoisted(() => ({
  spawn:
    vi.fn<(command: string, args: string[], options: Record<string, unknown>) => SpawnedProcess>(),
}));

const mockBinaryResolver = vi.hoisted(() => ({
  resolveAgentBinaryPath:
    vi.fn<(location: ProjectLocation, binary: string) => string | undefined>(),
}));

const mockBase = vi.hoisted(() => ({
  getProjectShellEnv: vi.fn<(cwd: string) => Record<string, string> | undefined>(),
  getWslProjectShellEnv:
    vi.fn<(distro: string, cwd: string) => Record<string, string> | undefined>(),
  primeWslProjectShellEnv:
    vi.fn<(distro: string, cwd: string) => Promise<Record<string, string> | undefined>>(),
}));

const mockProcessTermination = vi.hoisted(() => ({
  awaitProcessTermination: vi
    .fn<(child: { pid?: number }, options?: { ownedProcessGroup?: boolean }) => Promise<void>>()
    .mockResolvedValue(undefined),
}));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: mockSdk.query,
}));

vi.mock("../base", async () => {
  const actual = await vi.importActual<typeof import("../base")>("../base");
  return {
    ...actual,
    getProjectShellEnv: (cwd: string) =>
      mockBase.getProjectShellEnv(cwd) ?? actual.getProjectShellEnv(cwd),
    getWslProjectShellEnv: mockBase.getWslProjectShellEnv,
    primeWslProjectShellEnv: mockBase.primeWslProjectShellEnv,
  };
});

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    spawn: mockChildProcess.spawn,
  };
});

// The private file needs a real helper process; sdkMcpConfigFile.test.ts covers it.
vi.mock("./sdkMcpConfigFile", () => ({
  writeClaudeMcpConfigFile: async () => ({ path: "mcp.json", dispose: async () => true }),
}));

vi.mock("../binaryResolver", () => ({
  resolveAgentBinaryPath: mockBinaryResolver.resolveAgentBinaryPath,
}));

vi.mock("@/shared/awaitProcessTermination", () => ({
  awaitProcessTermination: mockProcessTermination.awaitProcessTermination,
}));

// Real spawned objects are Node ChildProcess instances; ClaudeSdkSession
// registers an `exit` listener on them to track the process for teardown.
function makeFakeSpawnedChild(pid: number): SpawnedProcess {
  return {
    pid,
    once: vi.fn<(event: string, listener: (...args: unknown[]) => void) => void>(),
  } as unknown as SpawnedProcess;
}

function createFakeQuery(initCommands: Array<Record<string, string>> = []) {
  let closed = false;
  let resolveNext: ((result: IteratorResult<SDKMessage>) => void) | undefined;
  let rejectNext: ((error: unknown) => void) | undefined;
  const queuedMessages: SDKMessage[] = [];
  const setModel = vi.fn<(model?: string) => Promise<void>>().mockResolvedValue(undefined);
  const setPermissionMode = vi
    .fn<(mode: PermissionMode) => Promise<{ mode: PermissionMode } | undefined>>()
    .mockImplementation(async (mode) => ({ mode }));
  const getContextUsage = vi
    .fn<(opts?: { detail?: "summary" | "full" }) => Promise<SDKControlGetContextUsageResponse>>()
    .mockResolvedValue({
      categories: [{ name: "Messages", tokens: 42_000, color: "#3366ff", kind: "used" }],
      totalTokens: 42_000,
      maxTokens: 1_000_000,
      rawMaxTokens: 1_000_000,
      percentage: 4.2,
      gridRows: [],
      model: "claude-opus-4-7[1m]",
      memoryFiles: [],
      mcpTools: [],
      isAutoCompactEnabled: true,
      agents: [],
      apiUsage: null,
    });
  const backgroundTasks = vi.fn<(toolUseId?: string) => Promise<boolean>>().mockResolvedValue(true);

  const runtime = {
    async next(): Promise<IteratorResult<SDKMessage>> {
      if (closed) return { done: true, value: undefined };
      const queued = queuedMessages.shift();
      if (queued) return { done: false, value: queued };
      return new Promise<IteratorResult<SDKMessage>>((resolve, reject) => {
        resolveNext = resolve;
        rejectNext = reject;
      });
    },
    async return(): Promise<IteratorResult<SDKMessage>> {
      closed = true;
      return { done: true, value: undefined };
    },
    async throw(error?: unknown): Promise<IteratorResult<SDKMessage>> {
      throw error;
    },
    [Symbol.asyncIterator]() {
      return this;
    },
    interrupt: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    setPermissionMode,
    setModel,
    setMaxThinkingTokens: vi
      .fn<(maxThinkingTokens: number | null) => Promise<void>>()
      .mockResolvedValue(undefined),
    applyFlagSettings: vi.fn<(settings: unknown) => Promise<void>>().mockResolvedValue(undefined),
    initializationResult: vi.fn<() => Promise<unknown>>().mockResolvedValue({
      commands: initCommands,
    }),
    supportedCommands: vi.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    supportedModels: vi.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    getContextUsage,
    backgroundTasks,
    close: vi.fn<() => void>(() => {
      closed = true;
      resolveNext?.({ done: true, value: undefined });
    }),
  } as unknown as Query;

  return {
    runtime,
    setModel,
    setPermissionMode,
    getContextUsage,
    backgroundTasks,
    emitMessage(message: SDKMessage): void {
      const resolve = resolveNext;
      resolveNext = undefined;
      rejectNext = undefined;
      if (resolve) {
        resolve({ done: false, value: message });
      } else {
        queuedMessages.push(message);
      }
    },
    emitStreamError(error: unknown): void {
      const reject = rejectNext;
      resolveNext = undefined;
      rejectNext = undefined;
      closed = true;
      reject?.(error);
    },
  };
}

async function flushAsyncWork(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function sdkSystemMessage(
  subtype: "hook_started" | "hook_progress" | "hook_response" | "session_state_changed",
  sessionId: string,
  extra: Record<string, unknown> = {},
): SDKMessage {
  return {
    type: "system",
    subtype,
    uuid: `uuid-${subtype}`,
    session_id: sessionId,
    ...extra,
  } as unknown as SDKMessage;
}

function sdkAssistantMessage(sessionId: string, uuid: string, text: string): SDKMessage {
  return {
    type: "assistant",
    uuid,
    session_id: sessionId,
    parent_tool_use_id: null,
    message: {
      id: uuid,
      role: "assistant",
      content: [{ type: "text", text }],
    },
  } as unknown as SDKMessage;
}

function sdkAssistantMessageWithParent(
  sessionId: string,
  uuid: string,
  text: string,
  parentToolUseId: string,
): SDKMessage {
  return {
    type: "assistant",
    uuid,
    session_id: sessionId,
    parent_tool_use_id: parentToolUseId,
    message: {
      id: uuid,
      role: "assistant",
      content: [{ type: "text", text }],
    },
  } as unknown as SDKMessage;
}

function sdkSuccessResult(sessionId: string): SDKMessage {
  return {
    type: "result",
    subtype: "success",
    session_id: sessionId,
  } as unknown as SDKMessage;
}

function sdkErrorResult(sessionId: string): SDKMessage {
  return {
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    errors: ["upstream API failure"],
    session_id: sessionId,
  } as unknown as SDKMessage;
}

function sdkTaskStarted(
  sessionId: string,
  taskId: string,
  toolUseId: string,
  extra: Record<string, unknown> = {},
): SDKMessage {
  return {
    type: "system",
    subtype: "task_started",
    uuid: `uuid-task-started-${taskId}`,
    session_id: sessionId,
    task_id: taskId,
    tool_use_id: toolUseId,
    subagent_type: "general-purpose",
    ...extra,
  } as unknown as SDKMessage;
}

function sdkBackgroundTasksChanged(
  sessionId: string,
  tasks: ReadonlyArray<{ task_id: string; task_type: string; description: string }>,
): SDKMessage {
  return {
    type: "system",
    subtype: "background_tasks_changed",
    uuid: `uuid-background-tasks-${tasks.map((task) => task.task_id).join("-") || "empty"}`,
    session_id: sessionId,
    tasks,
  } as unknown as SDKMessage;
}

function sdkToolStarted(sessionId: string, toolUseId: string, toolName = "Agent"): SDKMessage {
  return {
    type: "stream_event",
    session_id: sessionId,
    event: {
      type: "content_block_start",
      index: 0,
      content_block: {
        type: "tool_use",
        id: toolUseId,
        name: toolName,
        input: { description: "Investigate" },
      },
    },
  } as unknown as SDKMessage;
}

function sdkSubAgentChildTool(
  sessionId: string,
  parentToolUseId: string,
  toolUseId: string,
): SDKMessage {
  return {
    type: "assistant",
    session_id: sessionId,
    uuid: `uuid-child-${toolUseId}`,
    parent_tool_use_id: parentToolUseId,
    message: {
      id: `msg-child-${toolUseId}`,
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: toolUseId,
          name: "Read",
          input: { file_path: "a" },
        },
      ],
    },
  } as unknown as SDKMessage;
}

function sdkTaskNotification(
  sessionId: string,
  taskId: string,
  status: "completed" | "failed" | "stopped" = "completed",
  extra: Record<string, unknown> = {},
): SDKMessage {
  return {
    type: "system",
    subtype: "task_notification",
    uuid: `uuid-task-notification-${taskId}`,
    session_id: sessionId,
    task_id: taskId,
    status,
    ...extra,
  } as unknown as SDKMessage;
}

describe("ClaudeSdkSession", () => {
  it("asks the CLI to report the files its shell commands change", async () => {
    const fake = createFakeQuery();
    const getSettings = vi.fn<() => Promise<unknown>>().mockResolvedValue({ effective: {} });
    Object.assign(fake.runtime, { getSettings });
    mockSdk.query.mockReturnValue(fake.runtime);
    const session = await ClaudeSdkSession.createSidecar({
      threadId: "thread-shell-edit-diff",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    try {
      await session.openThread(config);
      await vi.waitFor(() =>
        expect(fake.runtime.applyFlagSettings).toHaveBeenCalledWith({ bashEditDiffEnabled: true }),
      );
    } finally {
      await session.dispose();
    }
  });

  it("spawns with the managed MCP servers, so one that cannot connect never fails the turn", async () => {
    const fake = createFakeQuery();
    const setMcpServers = vi.fn<() => Promise<unknown>>();
    Object.assign(fake.runtime, { setMcpServers });
    mockSdk.query.mockReturnValue(fake.runtime);
    const server = {
      id: "docs",
      name: "docs",
      timeoutMs: 30000,
      transport: {
        type: "http" as const,
        url: "https://example.test/mcp",
        headers: { Authorization: "Bearer example" },
      },
    };
    const session = await ClaudeSdkSession.createSidecar({
      threadId: "thread-managed-mcp-spawn",
      projectLocation,
      config,
      presentationMode: "gui",
      mcpServers: [server],
    });
    try {
      await session.openThread(config);
      const { options } = mockSdk.query.mock.calls.at(-1)![0] as {
        options: { extraArgs: Record<string, string> };
      };
      expect(options.extraArgs["mcp-config"]).toBeTruthy();
      expect(JSON.stringify(options)).not.toContain("Bearer example");
      await session.updateMcpServers([server]);
      await session.startTurn("hello", config);
      expect(setMcpServers).not.toHaveBeenCalled();
    } finally {
      await session.dispose();
    }
  });

  it("does not deliver a prompt cancelled while its MCP servers change", async () => {
    const fake = createFakeQuery();
    const syncing = Promise.withResolvers<{
      added: string[];
      removed: string[];
      errors: Record<string, string>;
    }>();
    const setMcpServers = vi.fn<() => typeof syncing.promise>(() => syncing.promise);
    Object.assign(fake.runtime, { setMcpServers });
    mockSdk.query.mockReturnValue(fake.runtime);
    const servers = [
      {
        id: "docs",
        name: "docs",
        timeoutMs: 30000,
        transport: {
          type: "http" as const,
          url: "https://example.test/mcp",
          headers: { Authorization: "Bearer example" },
        },
      },
    ];
    const session = await ClaudeSdkSession.createSidecar({
      threadId: "thread-managed-mcp",
      projectLocation,
      config,
      presentationMode: "gui",
      mcpServers: servers,
    });
    try {
      await expect(
        session.updateMcpServers([
          {
            ...servers[0]!,
            transport: {
              type: "stdio",
              command: "tool",
              args: [],
              env: {},
              cwd: "/tmp",
            },
          },
        ]),
      ).rejects.toThrow("cannot enforce");
      await session.openThread(config);
      await session.updateMcpServers([]);
      const turn = session.startTurn("cancelled prompt", config);
      await vi.waitFor(() => expect(setMcpServers).toHaveBeenCalledOnce());
      const query = mockSdk.query.mock.calls.at(-1)![0] as {
        options: Record<string, unknown>;
        prompt: AsyncIterable<SDKUserMessage>;
      };
      expect(query.options).not.toHaveProperty("mcpServers");
      const next = query.prompt[Symbol.asyncIterator]().next();
      await session.interruptTurn();
      await turn;
      expect(fake.runtime.close).toHaveBeenCalled();
      const replacement = createFakeQuery();
      const replacementSync = vi.fn<() => typeof syncing.promise>().mockResolvedValue({
        added: ["docs"],
        removed: [],
        errors: {},
      });
      Object.assign(replacement.runtime, { setMcpServers: replacementSync });
      mockSdk.query.mockReturnValue(replacement.runtime);
      await session.startTurn("next prompt", config);
      const restarted = mockSdk.query.mock.calls.at(-1)![0] as {
        options: { extraArgs: Record<string, string> };
      };
      expect(restarted.options.extraArgs).not.toHaveProperty("mcp-config");
      expect(replacementSync).not.toHaveBeenCalled();
      syncing.resolve({ added: ["docs"], removed: [], errors: {} });
      await session.dispose();
      await expect(next).resolves.toMatchObject({ done: true });
    } finally {
      syncing.resolve({ added: [], removed: [], errors: {} });
      await session.dispose();
    }
  });

  it("rejects MCP working directories the SDK cannot apply", async () => {
    await expect(
      ClaudeSdkSession.create({
        threadId: "thread-mcp-cwd",
        projectLocation: wslProjectLocation,
        config,
        presentationMode: "gui",
        mcpServers: [
          {
            id: "docs",
            name: "docs",
            timeoutMs: 30000,
            transport: { type: "stdio", command: "tool", args: [], env: {}, cwd: "/work" },
          },
        ],
      }),
    ).rejects.toThrow("MCP working directories are unsupported");
  });

  it("keeps WSL MCP secrets off the command line", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const session = await ClaudeSdkSession.create({
      threadId: "thread-wsl-delivery",
      projectLocation: wslProjectLocation,
      config,
      presentationMode: "gui",
      mcpServers: [
        {
          id: "docs",
          name: "docs",
          timeoutMs: 30000,
          transport: {
            type: "http",
            url: "https://example.test/mcp",
            headers: { Authorization: "Bearer fixture" },
          },
        },
      ],
    });
    await session.openThread(config);
    const query = mockSdk.query.mock.calls.at(-1)?.[0] as { options: Record<string, unknown> };
    expect(query.options).toMatchObject({
      settingsDelivery: "argv",
      mcpServersDelivery: "initialize",
    });
    expect(query.options.extraArgs).not.toHaveProperty("mcp-config");
    await session.dispose();
  });
  const projectLocation: ProjectLocation = { kind: "windows", path: "C:\\repo" };
  const wslProjectLocation: ProjectLocation = {
    kind: "wsl",
    distro: "Ubuntu",
    linuxPath: "/home/demo/project",
    uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\demo\\project",
  };
  const config: ThreadConfig = { model: "sonnet" };
  const sessionRef: SessionRef = {
    providerSessionId: "11111111-1111-4111-8111-111111111111",
    discoveredAt: "2026-05-14T00:00:00.000Z",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockChildProcess.spawn.mockReturnValue(makeFakeSpawnedChild(1234));
    mockBase.getWslProjectShellEnv.mockReturnValue(undefined);
    mockBase.primeWslProjectShellEnv.mockResolvedValue(undefined);
    mockBinaryResolver.resolveAgentBinaryPath.mockImplementation(
      (location: ProjectLocation, binary: string) =>
        location.kind === "wsl" && binary === "claude" ? "/home/demo/.local/bin/claude" : undefined,
    );
  });

  it("keeps sidecar profile environments scoped to each Claude query", async () => {
    const firstEnv = {
      ANTHROPIC_BASE_URL: "https://local.example.test",
      ANTHROPIC_AUTH_TOKEN: "local-test-token",
      ANTHROPIC_API_KEY: "",
    };
    const secondEnv = { ANTHROPIC_AUTH_TOKEN: "other-test-token" };
    const first = await ClaudeSdkSession.createSidecar({
      threadId: "first-profile",
      projectLocation,
      config: { model: "custom-model[1m]", contextSize: "200k" },
      env: firstEnv,
    });
    const second = await ClaudeSdkSession.createSidecar({
      threadId: "second-profile",
      projectLocation,
      config,
      env: secondEnv,
    });
    firstEnv.ANTHROPIC_AUTH_TOKEN = "changed-after-create";
    mockSdk.query.mockImplementation(() => createFakeQuery().runtime);
    try {
      await first.openThread({ model: "custom-model[1m]", contextSize: "200k" });
      await second.openThread(config);
      const options = mockSdk.query.mock.calls.map(
        ([input]) => (input as { options: { model: string; env: Record<string, string> } }).options,
      );
      expect(options[0]).toMatchObject({
        model: "custom-model[1m]",
        env: {
          ANTHROPIC_BASE_URL: "https://local.example.test",
          ANTHROPIC_AUTH_TOKEN: "local-test-token",
          ANTHROPIC_API_KEY: "",
          CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000",
        },
      });
      expect(options[1]?.env.ANTHROPIC_AUTH_TOKEN).toBe("other-test-token");
    } finally {
      await first.dispose();
      await second.dispose();
    }
  });

  it.skipIf(process.platform !== "win32")(
    "overrides inherited Windows env names regardless of case",
    async () => {
      vi.stubEnv("Profile_Test_Key", "inherited");
      mockSdk.query.mockReturnValue(createFakeQuery().runtime);
      const session = await ClaudeSdkSession.createSidecar({
        threadId: "windows-profile",
        projectLocation,
        config,
        env: { PROFILE_TEST_KEY: "" },
      });
      try {
        await session.openThread(config);
        const { env } = (
          mockSdk.query.mock.calls[0]![0] as { options: { env: Record<string, string> } }
        ).options;
        expect(Object.keys(env).filter((key) => key.toLowerCase() === "profile_test_key")).toEqual([
          "PROFILE_TEST_KEY",
        ]);
        expect(env.PROFILE_TEST_KEY).toBe("");
      } finally {
        await session.dispose();
        vi.unstubAllEnvs();
      }
    },
  );

  it("waits for SDK query creation before sending the first GUI turn", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const runtimeEvents: RuntimeEvent[] = [];
    const updates: StructuredSessionUpdate[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-sdk",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: (event) => runtimeEvents.push(event),
      onUpdate: (update) => updates.push(update),
      onError: () => {},
      onClose: () => {},
    });

    await session.openThread(config);
    const startTurn = session.startTurn("hello", config);

    expect(updates.at(-1)).toMatchObject({ status: "working", attention: "working" });
    expect(runtimeEvents.some((event) => event.type === "turn.started")).toBe(true);

    await expect(startTurn).resolves.toBeUndefined();

    expect(mockSdk.query).toHaveBeenCalledTimes(1);
    expect(mockSdk.query).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          includePartialMessages: true,
          forwardSubagentText: true,
        }),
      }),
    );
    expect(fake.setModel).not.toHaveBeenCalled();
    expect(fake.setPermissionMode).not.toHaveBeenCalled();

    await session.dispose();
  });

  it("acknowledges inherited context only after the SDK consumes the prompt", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const session = await ClaudeSdkSession.create({
      threadId: "thread-fork-admission",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    const admitted = vi.fn<() => void>();
    await session.openThread(config);
    await session.startTurn("continue fork", config, undefined, { onPromptSubmitted: admitted });
    const queryInput = mockSdk.query.mock.calls.at(-1)![0] as {
      prompt: AsyncIterable<SDKUserMessage>;
    };
    const submitted = (await queryInput.prompt[Symbol.asyncIterator]().next()).value!;
    expect(admitted).not.toHaveBeenCalled();
    fake.emitMessage(
      sdkAssistantMessage("session-fork", "reply-1", "The inherited context is present."),
    );
    await flushAsyncWork();
    expect(admitted).not.toHaveBeenCalled();
    fake.emitMessage({
      ...sdkAssistantMessage("session-fork", "reply-2", "The inherited context is present."),
      user_message_uuid: submitted.uuid,
    } as SDKMessage);
    await flushAsyncWork();
    expect(admitted).toHaveBeenCalledOnce();
    fake.emitMessage(sdkAssistantMessage("session-fork", "reply-3", "Still working."));
    await flushAsyncWork();
    expect(admitted).toHaveBeenCalledOnce();
    await session.dispose();
  });

  it("awaits the spawned process tree on dispose", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const spawnedChild = makeFakeSpawnedChild(4242);
    mockChildProcess.spawn.mockReturnValue(spawnedChild);

    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-kill",
      projectLocation: wslProjectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: () => {},
      onUpdate: () => {},
      onError: () => {},
      onClose: () => {},
    });
    await session.openThread(config);

    // The SDK transport drives process spawning lazily through the custom hook;
    // invoke it the way the SDK would so the session captures the child.
    const queryInput = mockSdk.query.mock.calls[0]?.[0] as {
      options?: { spawnClaudeCodeProcess?: (opts: SpawnOptions) => SpawnedProcess };
    };
    const spawnHook = queryInput.options?.spawnClaudeCodeProcess;
    expect(spawnHook).toBeTypeOf("function");
    expect(spawnHook!({ args: [], env: {} } as unknown as SpawnOptions)).toBe(spawnedChild);
    expect(mockProcessTermination.awaitProcessTermination).not.toHaveBeenCalled();

    await session.dispose();

    expect(mockProcessTermination.awaitProcessTermination).toHaveBeenCalledTimes(1);
    expect(mockProcessTermination.awaitProcessTermination).toHaveBeenCalledWith(
      expect.objectContaining({ pid: 4242 }),
      { ownedProcessGroup: false },
    );
  });

  it("captures POSIX SDK children in an owned process group for confirmed disposal", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    mockBinaryResolver.resolveAgentBinaryPath.mockReturnValue("/usr/bin/claude");
    const session = await ClaudeSdkSession.create({
      threadId: "thread-posix-disposal",
      projectLocation: { kind: "posix", path: "/tmp/project" },
      config,
      presentationMode: "gui",
    });
    await session.openThread(config);
    const queryInput = mockSdk.query.mock.calls[0]?.[0] as {
      options: { spawnClaudeCodeProcess: (opts: SpawnOptions) => SpawnedProcess };
    };
    const options: SpawnOptions = {
      command: "/usr/bin/claude",
      args: ["--sdk"],
      cwd: "/tmp/project",
      env: { PATH: "/usr/bin" },
      signal: new AbortController().signal,
    };
    queryInput.options.spawnClaudeCodeProcess(options);
    await session.dispose();
    expect(mockProcessTermination.awaitProcessTermination).toHaveBeenCalledWith(
      expect.objectContaining({ pid: 1234 }),
      { ownedProcessGroup: true },
    );
    expect(() => queryInput.options.spawnClaudeCodeProcess(options)).toThrow(
      "cannot spawn after disposal",
    );
    expect(mockChildProcess.spawn).toHaveBeenCalledExactlyOnceWith(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      signal: options.signal,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
  });

  it("switches the SDK permission mode for plan turns instead of changing the base policy", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const planConfig: ThreadConfig = { model: "sonnet", mode: "plan" };
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-plan",
      projectLocation,
      config: planConfig,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: () => {},
      onUpdate: () => {},
      onError: () => {},
      onClose: () => {},
    });

    await session.openThread(planConfig);
    const queryInput = mockSdk.query.mock.calls[0]?.[0] as { options?: Record<string, unknown> };
    expect(queryInput.options).toMatchObject({ permissionMode: "auto" });

    await session.startTurn("plan this", planConfig);
    expect(fake.setPermissionMode).toHaveBeenCalledWith("plan");

    await session.dispose();
  });

  it("restores the configured SDK permission mode after plan turns", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const planConfig: ThreadConfig = {
      model: "sonnet",
      mode: "plan",
      approvalPolicy: "acceptEdits",
    };
    const workConfig: ThreadConfig = {
      model: "sonnet",
      mode: "agent",
      approvalPolicy: "acceptEdits",
    };
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-plan-deny",
      projectLocation,
      config: planConfig,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: () => {},
      onUpdate: () => {},
      onError: () => {},
      onClose: () => {},
    });

    await session.openThread(planConfig);
    await session.startTurn("plan this", planConfig);
    await session.startTurn("build this", workConfig);

    expect(fake.setPermissionMode).toHaveBeenNthCalledWith(1, "plan");
    expect(fake.setPermissionMode).toHaveBeenNthCalledWith(2, "acceptEdits");

    await session.dispose();
  });

  it("rejects a permission mode the CLI did not apply", async () => {
    const fake = createFakeQuery();
    fake.setPermissionMode.mockResolvedValue({ mode: "default" });
    mockSdk.query.mockReturnValue(fake.runtime);
    const planConfig: ThreadConfig = { model: "sonnet", mode: "plan" };
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-mode-mismatch",
      projectLocation,
      config: planConfig,
      presentationMode: "gui",
    });
    await session.openThread(planConfig);
    await expect(session.startTurn("plan this", planConfig)).rejects.toThrow(
      "Claude did not confirm the requested permission mode.",
    );
    await session.dispose();
  });

  it("does not enable bypass when an older CLI omits mode confirmation", async () => {
    const fake = createFakeQuery();
    fake.setPermissionMode.mockResolvedValue(undefined);
    mockSdk.query.mockReturnValue(fake.runtime);
    const planConfig: ThreadConfig = {
      model: "sonnet",
      mode: "plan",
      approvalPolicy: "bypassPermissions",
    };
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-mode-unconfirmed",
      projectLocation,
      config: planConfig,
      presentationMode: "gui",
    });
    await session.openThread(planConfig);
    await expect(session.startTurn("plan this", planConfig)).rejects.toThrow(
      "Claude did not confirm the requested permission mode.",
    );
    await session.dispose();
  });

  it("returns AskUserQuestion answers keyed by question text with SDK labels", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const runtimeEvents: RuntimeEvent[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-question",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: (event) => runtimeEvents.push(event),
      onUpdate: () => {},
      onError: () => {},
      onClose: () => {},
    });

    await session.openThread(config);
    const queryInput = mockSdk.query.mock.calls[0]?.[0] as {
      options?: { canUseTool?: CanUseTool };
    };
    const canUseTool = queryInput.options?.canUseTool;
    if (!canUseTool) throw new Error("missing canUseTool");

    const questions = [
      {
        question: "Which features should be enabled?",
        header: "Features",
        multiSelect: true,
        options: [
          { optionId: "fast", label: "Fast mode", description: "Use the fast path." },
          { optionId: "safe", label: "Safe mode", description: "Run extra checks." },
        ],
      },
    ];
    const permissionPromise = canUseTool(
      "AskUserQuestion",
      { questions },
      {
        signal: new AbortController().signal,
        toolUseID: "toolu_question",
        requestId: "req_question",
      },
    );

    const opened = runtimeEvents.find((event) => event.type === "request.opened");
    expect(opened).toMatchObject({
      type: "request.opened",
      requestType: "tool_user_input",
      payload: { summary: "Which features should be enabled?" },
    });
    if (!opened || opened.type !== "request.opened") throw new Error("missing question request");

    await session.resolveServerRequest(opened.requestId as ThreadServerRequestId, {
      answers: {
        Features: ["fast", "safe"],
      },
    });

    await expect(permissionPromise).resolves.toMatchObject({
      behavior: "allow",
      updatedInput: {
        questions,
        answers: {
          "Which features should be enabled?": "Fast mode, Safe mode",
        },
      },
    });

    await session.dispose();
  });

  it("resumes with the persisted session id without adopting transient hook ids", async () => {
    mockSdk.query.mockClear();
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const updates: StructuredSessionUpdate[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-resume",
      projectLocation,
      config,
      sessionRef,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: () => {},
      onUpdate: (update) => updates.push(update),
      onError: () => {},
      onClose: () => {},
    });

    await expect(session.openThread(config, sessionRef)).resolves.toBe(
      sessionRef.providerSessionId,
    );

    const queryInput = mockSdk.query.mock.calls[0]?.[0] as { options?: Record<string, unknown> };
    expect(queryInput.options).toMatchObject({ resume: sessionRef.providerSessionId });
    expect(queryInput.options).not.toHaveProperty("sessionId");

    fake.emitMessage(sdkSystemMessage("hook_started", "22222222-2222-4222-8222-222222222222"));
    await flushAsyncWork();
    expect(session.getSessionRef()?.providerSessionId).toBe(sessionRef.providerSessionId);

    expect(updates).not.toContainEqual(
      expect.objectContaining({
        status: "working",
        sessionRef: expect.objectContaining({
          providerSessionId: "22222222-2222-4222-8222-222222222222",
        }),
      }),
    );

    fake.emitMessage(
      sdkSystemMessage("session_state_changed", "22222222-2222-4222-8222-222222222222", {
        state: "idle",
      }),
    );
    await vi.waitFor(() => {
      expect(updates.some((update) => update.status === "idle")).toBe(true);
    });
    expect(
      updates.some(
        (update) => update.sessionRef?.providerSessionId === "22222222-2222-4222-8222-222222222222",
      ),
    ).toBe(false);

    await session.dispose();
  });

  it("starts new SDK sessions with an explicit session id without marking idle threads working", async () => {
    mockSdk.query.mockClear();
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const updates: StructuredSessionUpdate[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-new",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: () => {},
      onUpdate: (update) => updates.push(update),
      onError: () => {},
      onClose: () => {},
    });

    const openedSessionId = await session.openThread(config);
    expect(openedSessionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );

    const queryInput = mockSdk.query.mock.calls[0]?.[0] as { options?: Record<string, unknown> };
    expect(queryInput.options).not.toHaveProperty("resume");
    expect(queryInput.options).toHaveProperty("sessionId", openedSessionId);
    expect(session.getSessionRef()?.providerSessionId).toBe(openedSessionId);

    fake.emitMessage(
      sdkSystemMessage("session_state_changed", openedSessionId, {
        state: "idle",
      }),
    );

    await vi.waitFor(() => {
      expect(updates).toContainEqual(
        expect.objectContaining({
          status: "idle",
          attention: "none",
        }),
      );
    });
    expect(updates.some((update) => update.status === "working")).toBe(false);

    await session.dispose();
  });

  it("reopens the turn to working when the model resumes after idle without a new prompt", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const runtimeEvents: RuntimeEvent[] = [];
    const updates: StructuredSessionUpdate[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-wakeup",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: (event) => runtimeEvents.push(event),
      onUpdate: (update) => updates.push(update),
      onError: () => {},
      onClose: () => {},
    });

    const openedSessionId = await session.openThread(config);
    await session.startTurn("kick off some background work", config);
    await flushAsyncWork();

    // First turn settles to idle (the model scheduled a wakeup / backgrounded a task).
    fake.emitMessage(sdkAssistantMessage(openedSessionId, "assistant-uuid-1", "on it"));
    fake.emitMessage(sdkSuccessResult(openedSessionId));
    await flushAsyncWork();
    expect(updates.at(-1)).toMatchObject({ status: "idle", attention: "none" });

    const turnStartsAfterFirst = runtimeEvents.filter((e) => e.type === "turn.started").length;
    const turnCompletesAfterFirst = runtimeEvents.filter((e) => e.type === "turn.completed").length;

    // The wakeup re-invokes the model with NO new user prompt (no startTurn).
    fake.emitMessage(
      sdkAssistantMessage(openedSessionId, "assistant-uuid-2", "background job done"),
    );
    await flushAsyncWork();

    // Status flips back to working and a fresh turn is opened on the wire.
    expect(updates.at(-1)).toMatchObject({ status: "working", attention: "working" });
    expect(runtimeEvents.filter((e) => e.type === "turn.started").length).toBe(
      turnStartsAfterFirst + 1,
    );

    // The resumed turn settles cleanly back to idle with its own turn.completed.
    fake.emitMessage(sdkSuccessResult(openedSessionId));
    await flushAsyncWork();
    expect(updates.at(-1)).toMatchObject({ status: "idle", attention: "none" });
    expect(runtimeEvents.filter((e) => e.type === "turn.completed").length).toBe(
      turnCompletesAfterFirst + 1,
    );

    await session.dispose();
  });

  it("does not open a resumed turn on sub-agent chatter after idle", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const runtimeEvents: RuntimeEvent[] = [];
    const updates: StructuredSessionUpdate[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-subagent-idle",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: (event) => runtimeEvents.push(event),
      onUpdate: (update) => updates.push(update),
      onError: () => {},
      onClose: () => {},
    });

    const openedSessionId = await session.openThread(config);
    await session.startTurn("launch a background subagent", config);
    await flushAsyncWork();
    fake.emitMessage(sdkAssistantMessage(openedSessionId, "assistant-uuid-1", "launched"));
    fake.emitMessage(sdkSuccessResult(openedSessionId));
    await flushAsyncWork();
    expect(updates.at(-1)).toMatchObject({ status: "idle", attention: "none" });

    const turnStartsAfterIdle = runtimeEvents.filter((e) => e.type === "turn.started").length;

    // Sub-agent output keeps arriving AFTER the main result — must NOT reopen a turn.
    fake.emitMessage(
      sdkAssistantMessageWithParent(openedSessionId, "sub-uuid-1", "subagent working", "toolu_p"),
    );
    await flushAsyncWork();

    expect(updates.at(-1)).toMatchObject({ status: "idle", attention: "none" });
    expect(runtimeEvents.filter((e) => e.type === "turn.started").length).toBe(turnStartsAfterIdle);

    await session.dispose();
  });

  it("prepares a steer interrupt by backgrounding foreground tasks", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-steer",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: () => {},
      onUpdate: () => {},
      onError: () => {},
      onClose: () => {},
    });

    await session.openThread(config);
    await session.startTurn("first", config);
    await flushAsyncWork();

    await session.prepareSteerInterrupt!();

    expect(fake.backgroundTasks).toHaveBeenCalledTimes(1);
    expect(fake.runtime.interrupt).not.toHaveBeenCalled();

    await session.dispose();
  });

  it("rolls back SDK sessions by reopening Claude at the target assistant UUID", async () => {
    mockSdk.query.mockClear();
    const firstQuery = createFakeQuery();
    const resumedQuery = createFakeQuery();
    mockSdk.query.mockReturnValueOnce(firstQuery.runtime).mockReturnValueOnce(resumedQuery.runtime);
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-rollback",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: () => {},
      onUpdate: () => {},
      onError: () => {},
      onClose: () => {},
    });

    const openedSessionId = await session.openThread(config);
    await flushAsyncWork();

    await session.startTurn("first", config);
    firstQuery.emitMessage(sdkAssistantMessage(openedSessionId, "assistant-uuid-1", "first"));
    await flushAsyncWork();
    firstQuery.emitMessage(sdkSuccessResult(openedSessionId));
    await flushAsyncWork();

    await session.startTurn("second", config);
    firstQuery.emitMessage(sdkAssistantMessage(openedSessionId, "assistant-uuid-2", "second"));
    await flushAsyncWork();
    firstQuery.emitMessage(sdkSuccessResult(openedSessionId));
    await flushAsyncWork();

    await expect(session.rollbackThread(1)).resolves.toEqual({
      providerSessionId: openedSessionId,
      messages: [],
    });

    expect(firstQuery.runtime.close).toHaveBeenCalledTimes(1);
    expect(mockSdk.query).toHaveBeenCalledTimes(2);
    const queryInput = mockSdk.query.mock.calls[1]?.[0] as { options?: Record<string, unknown> };
    expect(queryInput.options).toMatchObject({
      resume: openedSessionId,
      resumeSessionAt: "assistant-uuid-1",
    });
    expect(queryInput.options).not.toHaveProperty("sessionId");

    await session.dispose();
  });

  it("createRevertAnchor freezes the absolute resume point without mutating the session", async () => {
    mockSdk.query.mockClear();
    const firstQuery = createFakeQuery();
    const resumedQuery = createFakeQuery();
    mockSdk.query.mockReturnValueOnce(firstQuery.runtime).mockReturnValueOnce(resumedQuery.runtime);
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-anchor",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: () => {},
      onUpdate: () => {},
      onError: () => {},
      onClose: () => {},
    });

    const openedSessionId = await session.openThread(config);
    await flushAsyncWork();
    await session.startTurn("first", config);
    firstQuery.emitMessage(sdkAssistantMessage(openedSessionId, "assistant-uuid-1", "first"));
    await flushAsyncWork();
    firstQuery.emitMessage(sdkSuccessResult(openedSessionId));
    await flushAsyncWork();
    await session.startTurn("second", config);
    firstQuery.emitMessage(sdkAssistantMessage(openedSessionId, "assistant-uuid-2", "second"));
    await flushAsyncWork();
    firstQuery.emitMessage(sdkSuccessResult(openedSessionId));
    await flushAsyncWork();

    await expect(session.createRevertAnchor(1)).resolves.toEqual({
      version: 1,
      data: { resumeSessionAt: "assistant-uuid-1", remainingTurns: 1 },
    });
    // Pure planning: no query restart, no ledger mutation (a full rollback to
    // the same anchor still works afterwards).
    expect(mockSdk.query).toHaveBeenCalledTimes(1);
    expect(firstQuery.runtime.close).not.toHaveBeenCalled();
    await expect(
      session.restoreToRevertAnchor({
        version: 1,
        data: { resumeSessionAt: "assistant-uuid-1", remainingTurns: 1 },
      }),
    ).resolves.toEqual({ providerSessionId: openedSessionId, messages: [] });

    await session.dispose();
  });

  it("restoreToRevertAnchor reopens at the anchor and is idempotent when re-issued", async () => {
    mockSdk.query.mockClear();
    const firstQuery = createFakeQuery();
    const resumedQuery = createFakeQuery();
    mockSdk.query.mockReturnValueOnce(firstQuery.runtime).mockReturnValueOnce(resumedQuery.runtime);
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-anchor-restore",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: () => {},
      onUpdate: () => {},
      onError: () => {},
      onClose: () => {},
    });

    const openedSessionId = await session.openThread(config);
    await flushAsyncWork();
    await session.startTurn("first", config);
    firstQuery.emitMessage(sdkAssistantMessage(openedSessionId, "assistant-uuid-1", "first"));
    await flushAsyncWork();
    firstQuery.emitMessage(sdkSuccessResult(openedSessionId));
    await flushAsyncWork();
    await session.startTurn("second", config);
    firstQuery.emitMessage(sdkAssistantMessage(openedSessionId, "assistant-uuid-2", "second"));
    await flushAsyncWork();
    firstQuery.emitMessage(sdkSuccessResult(openedSessionId));
    await flushAsyncWork();

    const anchor = { version: 1 as const, data: { resumeSessionAt: "assistant-uuid-1" } };
    await expect(session.restoreToRevertAnchor(anchor)).resolves.toEqual({
      providerSessionId: openedSessionId,
      messages: [],
    });
    expect(firstQuery.runtime.close).toHaveBeenCalledTimes(1);
    expect(mockSdk.query).toHaveBeenCalledTimes(2);
    const queryInput = mockSdk.query.mock.calls[1]?.[0] as { options?: Record<string, unknown> };
    expect(queryInput.options).toMatchObject({
      resume: openedSessionId,
      resumeSessionAt: "assistant-uuid-1",
    });

    // Re-issuing the already-applied anchor is a no-op: no new query spawn.
    await expect(session.restoreToRevertAnchor(anchor)).resolves.toEqual({
      providerSessionId: openedSessionId,
      messages: [],
    });
    expect(mockSdk.query).toHaveBeenCalledTimes(2);
    expect(resumedQuery.runtime.close).not.toHaveBeenCalled();

    await session.dispose();
  });

  it("lets the WSL and Windows shell env the spawn layers under win over the artifact default", async () => {
    // The Windows path layers the host process env too; an agent shell that
    // exports the variable must not decide this test.
    vi.stubEnv("CLAUDE_CODE_ARTIFACT", undefined);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const launch = async (location: ProjectLocation) => {
      mockSdk.query.mockReturnValue(createFakeQuery().runtime);
      const session = await ClaudeSdkSession.create({
        threadId: "thread-claude-cli-parity",
        projectLocation: location,
        config,
        presentationMode: "gui",
      });
      session.setListener({
        onRuntimeEvent: () => {},
        onUpdate: () => {},
        onError: () => {},
        onClose: () => {},
      });
      await session.openThread(config);
      const env = (
        mockSdk.query.mock.calls.at(-1)![0] as { options: { env: Record<string, unknown> } }
      ).options.env;
      await session.dispose();
      return env.CLAUDE_CODE_ARTIFACT;
    };

    expect(await launch(wslProjectLocation)).toBe("1");
    mockBase.primeWslProjectShellEnv.mockResolvedValueOnce({ CLAUDE_CODE_ARTIFACT: "0" });
    expect(await launch(wslProjectLocation)).toBeUndefined();

    expect(await launch(projectLocation)).toBe("1");
    mockBase.getProjectShellEnv.mockReturnValueOnce({ CLAUDE_CODE_ARTIFACT: "0" });
    expect(await launch(projectLocation)).toBeUndefined();
  });

  it("spawns WSL GUI sessions directly via wsl.exe without a login shell", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    mockBase.getWslProjectShellEnv.mockImplementation((_distro, cwd) =>
      cwd === "/home/demo/project"
        ? {
            PATH: "/home/demo/.nvm/versions/node/v24/bin:/usr/bin:/bin",
            NVM_DIR: "/home/demo/.nvm",
            LS_COLORS: "rs=0:di=01;34:ln=01",
          }
        : undefined,
    );
    const signal = new AbortController().signal;
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-wsl",
      projectLocation: wslProjectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: () => {},
      onUpdate: () => {},
      onError: () => {},
      onClose: () => {},
    });

    await session.openThread(config);
    expect(mockBase.primeWslProjectShellEnv).toHaveBeenCalledWith("Ubuntu", "/home/demo/project");

    const queryInput = mockSdk.query.mock.calls[0]?.[0] as {
      options?: {
        spawnClaudeCodeProcess?: (spawnOptions: SpawnOptions) => SpawnedProcess;
      };
    };
    const spawnClaudeCodeProcess = queryInput.options?.spawnClaudeCodeProcess;
    expect(spawnClaudeCodeProcess).toEqual(expect.any(Function));

    spawnClaudeCodeProcess?.({
      command: "/home/demo/.local/bin/claude",
      args: ["chat", "--json"],
      cwd: "/home/demo/project/subdir",
      env: {
        BROWSER: "/bin/true",
        CLAUDE_AGENT_SDK_CLIENT_APP: "poracode",
        LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local",
        PATH: "C:\\Windows\\System32",
        FOO: "bar",
      },
      signal,
    });

    expect(mockChildProcess.spawn).toHaveBeenCalledTimes(1);
    const [command, args, options] = mockChildProcess.spawn.mock.calls[0] as [
      string,
      string[],
      Record<string, unknown>,
    ];
    expect(command.toLowerCase()).toMatch(/wsl\.exe$/);
    const wslPreambleEnd = args.indexOf("--exec");
    expect(args.slice(0, wslPreambleEnd)).toEqual([
      "-d",
      "Ubuntu",
      "--cd",
      "/home/demo/project/subdir",
    ]);
    const shellArgs = args.slice(wslPreambleEnd + 1);
    expect(shellArgs.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(args).not.toContain("-l");
    expect(args).not.toContain("-i");
    expect(shellArgs[2]).toContain("exec '/home/demo/.local/bin/claude' 'chat' '--json'");
    expect(shellArgs[2]).toContain('export PORACODE_LINUX_PATH="$PORACODE_WSL_5"');
    expect(shellArgs[2]).not.toContain("LS_COLORS='rs=0");
    const launchEnv = options.env as Record<string, string>;
    expect(launchEnv.WSLENV?.split(":")).toHaveLength(6);
    expect(Object.values(launchEnv)).toEqual(
      expect.arrayContaining([
        "/home/demo/.nvm/versions/node/v24/bin:/usr/bin:/bin",
        "/home/demo/.nvm",
        "rs=0:di=01;34:ln=01",
        "/bin/true",
        "poracode",
        "bar",
      ]),
    );
    expect(launchEnv).not.toHaveProperty("PATH");
    expect(launchEnv).not.toHaveProperty("LOCALAPPDATA");
    expect(options).toMatchObject({
      signal,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    await session.dispose();
  });

  it.skipIf(process.platform !== "win32")(
    "wraps native Windows SDK .cmd shims instead of spawning them directly",
    async () => {
      const fake = createFakeQuery();
      mockSdk.query.mockReturnValue(fake.runtime);
      const signal = new AbortController().signal;
      const session = await ClaudeSdkSession.create({
        threadId: "thread-claude-windows-shim",
        projectLocation,
        config,
        presentationMode: "gui",
      });
      session.setListener({
        onRuntimeEvent: () => {},
        onUpdate: () => {},
        onError: () => {},
        onClose: () => {},
      });

      await session.openThread(config);
      const queryInput = mockSdk.query.mock.calls[0]?.[0] as {
        options?: {
          spawnClaudeCodeProcess?: (spawnOptions: SpawnOptions) => SpawnedProcess;
        };
      };
      const spawnClaudeCodeProcess = queryInput.options?.spawnClaudeCodeProcess;
      expect(spawnClaudeCodeProcess).toEqual(expect.any(Function));

      spawnClaudeCodeProcess?.({
        command: "C:\\Users\\demo\\AppData\\Roaming\\npm\\claude.cmd",
        args: ["chat", "--json"],
        cwd: "C:\\repo\\subdir",
        env: {
          CLAUDE_AGENT_SDK_CLIENT_APP: "poracode",
          FOO: "bar",
          PATH: "C:\\Windows\\System32",
        },
        signal,
      });

      expect(mockChildProcess.spawn).toHaveBeenCalledTimes(1);
      const [command, _args, options] = mockChildProcess.spawn.mock.calls[0] as [
        string,
        string[],
        Record<string, unknown>,
      ];
      expect(command).not.toBe("C:\\Users\\demo\\AppData\\Roaming\\npm\\claude.cmd");
      expect(options).toMatchObject({
        cwd: "C:\\repo\\subdir",
        env: expect.objectContaining({
          CLAUDE_AGENT_SDK_CLIENT_APP: "poracode",
          FOO: "bar",
          PATH: "C:\\Windows\\System32",
        }),
        signal,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      await session.dispose();
    },
  );

  it("surfaces live SDK slash commands on GUI sessions", async () => {
    const fake = createFakeQuery([
      {
        name: "goal",
        description: "Set a goal — keep working until the condition is met",
        argumentHint: "",
      },
    ]);
    mockSdk.query.mockReturnValue(fake.runtime);
    const updates: StructuredSessionUpdate[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-goal",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: () => {},
      onUpdate: (update) => updates.push(update),
      onError: () => {},
      onClose: () => {},
    });

    await session.openThread(config);
    await Promise.resolve();

    expect(updates).toContainEqual(
      expect.objectContaining({
        slashCommands: [
          {
            id: "goal",
            label: "goal — Set a goal — keep working until the condition is met",
            description: "Set a goal — keep working until the condition is met",
          },
        ],
      }),
    );

    await session.dispose();
  });

  it("re-flavors commands the init message also reports as skills", async () => {
    const fake = createFakeQuery([
      { name: "compact", description: "Compact the conversation", argumentHint: "" },
      { name: "code-review", description: "Review the current diff", argumentHint: "" },
    ]);
    mockSdk.query.mockReturnValue(fake.runtime);
    const updates: StructuredSessionUpdate[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-skills",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: () => {},
      onUpdate: (update) => updates.push(update),
      onError: () => {},
      onClose: () => {},
    });

    await session.openThread(config);
    await flushAsyncWork();

    fake.emitMessage({
      type: "system",
      subtype: "init",
      session_id: "claude-session",
      skills: ["code-review"],
    } as unknown as SDKMessage);
    await flushAsyncWork();

    const latest = updates.filter((update) => update.slashCommands !== undefined).at(-1);
    expect(latest?.slashCommands).toEqual([
      {
        id: "compact",
        label: "compact — Compact the conversation",
        description: "Compact the conversation",
      },
      {
        id: "code-review",
        label: "code-review — Review the current diff",
        description: "Review the current diff",
        section: "skills",
        skillName: "code-review",
        skillInvocation: "/code-review",
        skillProvider: "Claude",
        skillScope: "global",
      },
    ]);

    await session.dispose();
  });

  it("refuses rollback and defers a resize while a background command is live, then relaunches once it drains", async () => {
    const firstQuery = createFakeQuery();
    const resumedQuery = createFakeQuery();
    mockSdk.query.mockReturnValueOnce(firstQuery.runtime).mockReturnValueOnce(resumedQuery.runtime);
    const updates: StructuredSessionUpdate[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-bg-restart",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: () => {},
      onUpdate: (update) => updates.push(update),
      onError: () => {},
      onClose: () => {},
    });
    const openedSessionId = await session.openThread(config);
    await flushAsyncWork();

    await session.startTurn("start the dev server", config);
    firstQuery.emitMessage(sdkAssistantMessage(openedSessionId, "assistant-uuid-1", "started"));
    firstQuery.emitMessage(
      sdkBackgroundTasksChanged(openedSessionId, [
        { task_id: "server", task_type: "local_bash", description: "pnpm dev" },
      ]),
    );
    firstQuery.emitMessage(sdkSuccessResult(openedSessionId));
    await flushAsyncWork();
    expect(updates.at(-1)).toMatchObject({ status: "idle", attention: "none" });

    const widerWindow: ThreadConfig = { ...config, contextSize: "200k" };
    await expect(session.rollbackThread(1)).rejects.toThrow("Stop the background tasks first");
    await expect(session.createRevertAnchor(1)).rejects.toThrow("Stop the background tasks first");
    // A resize waits for the command; the prompt still runs on the live process.
    await session.startTurn("resize later", widerWindow);
    firstQuery.emitMessage(sdkAssistantMessage(openedSessionId, "assistant-uuid-resize", "ok"));
    firstQuery.emitMessage(sdkSuccessResult(openedSessionId));
    await flushAsyncWork();
    expect(firstQuery.runtime.close).not.toHaveBeenCalled();
    expect(mockSdk.query).toHaveBeenCalledTimes(1);
    expect(session.getBackgroundTasks()).toEqual([
      expect.objectContaining({ taskId: "server", kind: "command" }),
    ]);

    // The unchanged window keeps using the live process.
    await session.startTurn("follow up", config);
    firstQuery.emitMessage(sdkAssistantMessage(openedSessionId, "assistant-uuid-2", "ok"));
    firstQuery.emitMessage(sdkSuccessResult(openedSessionId));
    await flushAsyncWork();
    expect(mockSdk.query).toHaveBeenCalledTimes(1);

    firstQuery.emitMessage(sdkBackgroundTasksChanged(openedSessionId, []));
    await flushAsyncWork();
    await expect(session.rollbackThread(1)).resolves.toEqual({
      providerSessionId: openedSessionId,
      messages: [],
    });
    expect(firstQuery.runtime.close).toHaveBeenCalledTimes(1);
    expect(mockSdk.query).toHaveBeenCalledTimes(2);

    await session.dispose();
  });

  it("releases an ended process's background tasks so a relaunch is not refused", async () => {
    const firstQuery = createFakeQuery();
    const nextQuery = createFakeQuery();
    mockSdk.query.mockReturnValueOnce(firstQuery.runtime).mockReturnValueOnce(nextQuery.runtime);
    const runtimeEvents: RuntimeEvent[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-bg-ended",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: (event) => runtimeEvents.push(event),
      onUpdate: () => {},
      onError: () => {},
      onClose: () => {},
    });
    const openedSessionId = await session.openThread(config);
    await flushAsyncWork();
    await session.startTurn("start the dev server", config);
    firstQuery.emitMessage(
      sdkBackgroundTasksChanged(openedSessionId, [
        { task_id: "server", task_type: "local_bash", description: "pnpm dev" },
      ]),
    );
    firstQuery.emitMessage(sdkSuccessResult(openedSessionId));
    await flushAsyncWork();

    (firstQuery.runtime as unknown as { close: () => void }).close();
    await flushAsyncWork();
    expect(session.getBackgroundTasks()).toEqual([]);
    expect(
      runtimeEvents.filter((event) => event.type === "background_tasks.changed").at(-1),
    ).toEqual({ type: "background_tasks.changed", threadId: "thread-claude-bg-ended", tasks: [] });

    await session.startTurn("follow up", { ...config, contextSize: "200k" });
    expect(mockSdk.query).toHaveBeenCalledTimes(2);

    await session.dispose();
  });

  it("does not republish an unchanged roster for sub-agent metadata while a command is listed", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const runtimeEvents: RuntimeEvent[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-bg-quiet",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: (event) => runtimeEvents.push(event),
      onUpdate: () => {},
      onError: () => {},
      onClose: () => {},
    });
    const openedSessionId = await session.openThread(config);
    await flushAsyncWork();
    await session.startTurn("start the server and review", config);
    fake.emitMessage(
      sdkBackgroundTasksChanged(openedSessionId, [
        { task_id: "server", task_type: "local_bash", description: "pnpm dev" },
      ]),
    );
    await flushAsyncWork();
    const published = () =>
      runtimeEvents.filter((event) => event.type === "background_tasks.changed").length;
    const before = published();
    expect(before).toBeGreaterThan(0);

    fake.emitMessage(sdkTaskStarted(openedSessionId, "agent-1", "toolu_agent"));
    fake.emitMessage(
      sdkBackgroundTasksChanged(openedSessionId, [
        { task_id: "server", task_type: "local_bash", description: "pnpm dev" },
        { task_id: "agent-1", task_type: "local_agent", description: "review" },
      ]),
    );
    for (const tools of [1, 2, 3]) {
      fake.emitMessage({
        type: "system",
        subtype: "task_progress",
        session_id: openedSessionId,
        task_id: "agent-1",
        description: "review",
        last_tool_name: "Read",
        usage: { total_tokens: tools * 100, tool_uses: tools, duration_ms: tools },
      } as unknown as SDKMessage);
    }
    await flushAsyncWork();
    expect(published()).toBe(before);

    await session.dispose();
  });

  it("refreshes current SDK context usage after result messages", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const runtimeEvents: RuntimeEvent[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-context",
      projectLocation,
      config: { model: "claude-opus-4-7", contextSize: "1m" },
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: (event) => runtimeEvents.push(event),
      onUpdate: () => {},
      onError: () => {},
      onClose: () => {},
    });

    await session.openThread({ model: "claude-opus-4-7", contextSize: "1m" });
    await flushAsyncWork();

    fake.emitMessage({
      type: "result",
      subtype: "success",
      usage: { total_tokens: 4_000_000 },
      session_id: "claude-session",
    } as unknown as SDKMessage);
    await flushAsyncWork();

    expect(fake.getContextUsage).toHaveBeenCalledTimes(1);
    expect(fake.getContextUsage).toHaveBeenCalledWith({ detail: "summary" });
    expect(runtimeEvents).toContainEqual({
      type: "context.updated",
      threadId: "thread-claude-context",
      usage: {
        usedTokens: 42_000,
        maxTokens: 1_000_000,
        breakdown: [{ id: "messages-0", label: "Messages", tokens: 42_000 }],
      },
    });
    expect(
      runtimeEvents.some(
        (event) => event.type === "context.updated" && event.usage.usedTokens === 4_000_000,
      ),
    ).toBe(false);

    await session.dispose();
  });

  it("ticks the active goal on context polls without deriving tokens from apiUsage", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeQuery();
      fake.getContextUsage.mockResolvedValue({
        categories: [{ name: "Messages", tokens: 238_000, color: "#3366ff", kind: "used" }],
        totalTokens: 238_000,
        maxTokens: 1_000_000,
        rawMaxTokens: 1_000_000,
        percentage: 23.8,
        gridRows: [],
        model: "claude-opus-4-7[1m]",
        memoryFiles: [],
        mcpTools: [],
        isAutoCompactEnabled: true,
        agents: [],
        apiUsage: {
          input_tokens: 1_500,
          output_tokens: 500,
          cache_creation_input_tokens: 99_000,
          cache_read_input_tokens: 136_000,
        },
      });
      mockSdk.query.mockReturnValue(fake.runtime);
      const runtimeEvents: RuntimeEvent[] = [];
      const session = await ClaudeSdkSession.create({
        threadId: "thread-claude-goal-spend",
        projectLocation,
        config,
        presentationMode: "gui",
      });
      session.setListener({
        onRuntimeEvent: (event) => runtimeEvents.push(event),
        onUpdate: () => {},
        onError: () => {},
        onClose: () => {},
      });

      await session.openThread(config);
      await session.startTurn("/goal fix live token count", config);
      await vi.advanceTimersByTimeAsync(15_000);

      expect(runtimeEvents).toContainEqual({
        type: "context.updated",
        threadId: "thread-claude-goal-spend",
        usage: {
          usedTokens: 238_000,
          maxTokens: 1_000_000,
          breakdown: [{ id: "messages-0", label: "Messages", tokens: 238_000 }],
        },
      });
      // The goal tick re-emits the dock state (objective/status/time)…
      const goalTick = runtimeEvents.find(
        (event): event is Extract<RuntimeEvent, { type: "item.updated" }> =>
          event.type === "item.updated" &&
          (event.payload as { objective?: unknown } | undefined)?.objective ===
            "fix live token count",
      );
      expect(goalTick).toBeDefined();
      // …but the last-call `apiUsage` snapshot is NOT token spend: nothing may
      // be derived from it (that would be 237_000 here). Goal tokens accumulate
      // only from per-call assistant-message usage, so the tick still reports 0.
      expect(goalTick?.payload).toMatchObject({ tokensUsed: 0 });

      await session.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats a steered/interrupted turn as idle rather than a failed turn", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const updates: StructuredSessionUpdate[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-steer",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: () => {},
      onUpdate: (update) => updates.push(update),
      onError: () => {},
      onClose: () => {},
    });

    const openedSessionId = await session.openThread(config);
    await flushAsyncWork();

    await session.startTurn("do the thing", config);
    // The user steers → the runtime fires interruptTurn() before the turn settles.
    await session.interruptTurn();
    expect(
      (fake.runtime as unknown as { interrupt: ReturnType<typeof vi.fn> }).interrupt,
    ).toHaveBeenCalledTimes(1);

    // claude.exe reports an interrupted turn as `error_during_execution` with
    // `is_error: true` and only a `[ede_diagnostic]` line. This must resolve to
    // idle — surfacing "Claude turn failed." on every steer is the bug.
    fake.emitMessage({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["[ede_diagnostic] turn interrupted before assistant content"],
      session_id: openedSessionId,
    } as unknown as SDKMessage);
    await flushAsyncWork();

    const resultUpdate = updates.at(-1);
    expect(resultUpdate?.status).toBe("idle");
    expect(resultUpdate?.attention).toBe("none");
    expect(resultUpdate?.errorMessage).toBeUndefined();
    expect(updates.some((update) => update.status === "error")).toBe(false);

    await session.dispose();
  });

  it("keeps a goal active when interruptTurn is authoritative for the result", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const runtimeEvents: RuntimeEvent[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-goal-steer",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: (event) => runtimeEvents.push(event),
      onUpdate: () => {},
      onError: () => {},
      onClose: () => {},
    });

    const openedSessionId = await session.openThread(config);
    await flushAsyncWork();

    await session.startTurn("/goal fix the bug", config);
    await session.interruptTurn();
    const goalItemId = runtimeEvents.find(
      (event): event is Extract<RuntimeEvent, { type: "item.started" }> =>
        event.type === "item.started" && event.itemType === "goal",
    )?.itemId;
    expect(goalItemId).toBeDefined();

    // Goal spend comes from the per-call assistant message, not the result's
    // session-cumulative usage counter.
    fake.emitMessage({
      type: "assistant",
      session_id: openedSessionId,
      uuid: "uuid-msg-goal-steer",
      parent_tool_use_id: null,
      message: {
        id: "msg-goal-steer",
        role: "assistant",
        model: "claude-opus-4-8",
        content: [{ type: "text", text: "partial" }],
        usage: { input_tokens: 10_000, output_tokens: 2_000 },
      },
    } as unknown as SDKMessage);
    fake.emitMessage({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["execution stopped by user"],
      usage: { total_tokens: 12_000 },
      session_id: openedSessionId,
    } as unknown as SDKMessage);
    await flushAsyncWork();

    const goalUpdates = runtimeEvents.filter(
      (event) => event.type === "item.updated" && event.itemId === goalItemId,
    );
    expect(goalUpdates.at(-1)).toMatchObject({
      payload: {
        status: "active",
        tokensUsed: 12_000,
      },
    });
    expect(runtimeEvents).not.toContainEqual(
      expect.objectContaining({
        type: "item.updated",
        itemId: goalItemId,
        payload: expect.objectContaining({ status: "complete" }),
      }),
    );
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({
        type: "turn.completed",
        state: "interrupted",
      }),
    );

    await session.dispose();
  });

  it("stops the goal-tracking poller after an interrupted turn while keeping the goal active", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeQuery();
      mockSdk.query.mockReturnValue(fake.runtime);
      const runtimeEvents: RuntimeEvent[] = [];
      const session = await ClaudeSdkSession.create({
        threadId: "thread-claude-goal-interrupt-timer",
        projectLocation,
        config,
        presentationMode: "gui",
      });
      session.setListener({
        onRuntimeEvent: (event) => runtimeEvents.push(event),
        onUpdate: () => {},
        onError: () => {},
        onClose: () => {},
      });

      const openedSessionId = await session.openThread(config);
      await session.startTurn("/goal fix the bug", config);

      // Stop/steer mid-turn: interrupt, then the interrupted result settles it.
      await session.interruptTurn();
      fake.emitMessage({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: ["execution stopped by user"],
        session_id: openedSessionId,
      } as unknown as SDKMessage);
      await vi.advanceTimersByTimeAsync(0);

      // The goal is kept active across the stop (not completed/cleared).
      const goalItemId = runtimeEvents.find(
        (event): event is Extract<RuntimeEvent, { type: "item.started" }> =>
          event.type === "item.started" && event.itemType === "goal",
      )?.itemId;
      expect(
        runtimeEvents
          .filter((event) => event.type === "item.updated" && event.itemId === goalItemId)
          .at(-1),
      ).toMatchObject({ payload: { status: "active" } });

      // The 15s goal-tracking interval must have stopped — advancing well past
      // it produces no further context-usage polls (previously it leaked).
      const pollsAfterStop = fake.getContextUsage.mock.calls.length;
      await vi.advanceTimersByTimeAsync(45_000);
      expect(fake.getContextUsage.mock.calls.length).toBe(pollsAfterStop);

      await session.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("completes a /goal at the turn end when the CLI streams no active_goal frame", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const runtimeEvents: RuntimeEvent[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-goal-no-frames",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: (event) => runtimeEvents.push(event),
      onUpdate: () => {},
      onError: () => {},
      onClose: () => {},
    });

    const openedSessionId = await session.openThread(config);
    await flushAsyncWork();

    // A current CLI: `/goal` is armed and its Stop-hook loop runs, but goal
    // verdicts are streamed only to the CLI's own interactive surface, so no
    // active_goal frame ever reaches the SDK transport.
    fake.emitMessage({
      type: "system",
      subtype: "init",
      session_id: openedSessionId,
      claude_code_version: "2.1.251",
    } as unknown as SDKMessage);
    await flushAsyncWork();

    await session.startTurn("/goal fix the bug", config);
    fake.emitMessage({
      type: "result",
      subtype: "success",
      session_id: openedSessionId,
    } as unknown as SDKMessage);
    await flushAsyncWork();

    const goalItemId = runtimeEvents.find(
      (event): event is Extract<RuntimeEvent, { type: "item.started" }> =>
        event.type === "item.started" && event.itemType === "goal",
    )?.itemId;
    expect(goalItemId).toBeDefined();
    const lastGoalUpdate = runtimeEvents
      .filter((event) => event.type === "item.updated" && event.itemId === goalItemId)
      .at(-1);
    // Frame silence says nothing about whether the goal was armed, so the
    // clean turn end resolves it instead of failing it.
    expect(lastGoalUpdate).toMatchObject({
      payload: {
        status: "complete",
        objective: "fix the bug",
      },
    });
    expect(runtimeEvents).not.toContainEqual(
      expect.objectContaining({
        type: "item.updated",
        itemId: goalItemId,
        payload: expect.objectContaining({ status: "failed" }),
      }),
    );

    await session.dispose();
  });

  it("keeps the thread working when the main result arrives while a background task is live", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const updates: StructuredSessionUpdate[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-bg-defer",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: () => {},
      onUpdate: (update) => updates.push(update),
      onError: () => {},
      onClose: () => {},
    });

    const openedSessionId = await session.openThread(config);
    await session.startTurn("launch a background subagent", config);
    await flushAsyncWork();

    // A background subagent registers, then the main turn's result arrives.
    fake.emitMessage(sdkTaskStarted(openedSessionId, "task-1", "toolu_bg1"));
    fake.emitMessage(sdkSuccessResult(openedSessionId));
    await flushAsyncWork();

    expect(updates.at(-1)).toMatchObject({ status: "working", attention: "working" });
    expect(updates.some((update) => update.status === "idle")).toBe(false);

    await session.dispose();
  });

  it("emits the deferred idle after the resume grace once the last background task_notification drains the registry", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeQuery();
      mockSdk.query.mockReturnValue(fake.runtime);
      const updates: StructuredSessionUpdate[] = [];
      const runtimeEvents: RuntimeEvent[] = [];
      const session = await ClaudeSdkSession.create({
        threadId: "thread-claude-bg-drain",
        projectLocation,
        config,
        presentationMode: "gui",
      });
      session.setListener({
        onRuntimeEvent: (event) => runtimeEvents.push(event),
        onUpdate: (update) => updates.push(update),
        onError: () => {},
        onClose: () => {},
      });

      const openedSessionId = await session.openThread(config);
      await session.startTurn("/goal launch a background subagent", config);
      await vi.advanceTimersByTimeAsync(0);
      const goalItemId = runtimeEvents.find(
        (event): event is Extract<RuntimeEvent, { type: "item.started" }> =>
          event.type === "item.started" && event.itemType === "goal",
      )?.itemId;
      expect(goalItemId).toBeDefined();
      fake.emitMessage(sdkTaskStarted(openedSessionId, "task-1", "toolu_bg1"));
      fake.emitMessage(sdkSuccessResult(openedSessionId));
      await vi.advanceTimersByTimeAsync(0);
      expect(updates.at(-1)).toMatchObject({ status: "working", attention: "working" });

      fake.emitMessage(sdkTaskNotification(openedSessionId, "task-1"));
      await vi.advanceTimersByTimeAsync(0);

      // Held through the resume grace window — the SDK usually wakes the
      // model right after the notification.
      expect(updates.at(-1)).toMatchObject({ status: "working", attention: "working" });
      expect(runtimeEvents).not.toContainEqual(
        expect.objectContaining({
          type: "item.updated",
          itemId: goalItemId,
          payload: expect.objectContaining({ status: "complete" }),
        }),
      );

      await vi.advanceTimersByTimeAsync(4_999);
      expect(updates.at(-1)).toMatchObject({ status: "working", attention: "working" });

      await vi.advanceTimersByTimeAsync(1);
      expect(updates.at(-1)).toMatchObject({ status: "idle", attention: "none" });
      expect(runtimeEvents).toContainEqual(
        expect.objectContaining({
          type: "item.updated",
          itemId: goalItemId,
          payload: expect.objectContaining({ status: "complete" }),
        }),
      );

      await session.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a missing background-task report and cleans orphaned children at grace", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeQuery();
      mockSdk.query.mockReturnValue(fake.runtime);
      const updates: StructuredSessionUpdate[] = [];
      const runtimeEvents: RuntimeEvent[] = [];
      const session = await ClaudeSdkSession.create({
        threadId: "thread-claude-bg-missing",
        projectLocation,
        config,
        presentationMode: "gui",
      });
      session.setListener({
        onRuntimeEvent: (event) => runtimeEvents.push(event),
        onUpdate: (update) => updates.push(update),
        onError: () => {},
        onClose: () => {},
      });

      const openedSessionId = await session.openThread(config);
      await session.startTurn("launch a background subagent", config);
      await vi.advanceTimersByTimeAsync(0);

      fake.emitMessage(sdkToolStarted(openedSessionId, "toolu_bg"));
      fake.emitMessage(sdkSubAgentChildTool(openedSessionId, "toolu_bg", "toolu_child"));
      fake.emitMessage(sdkTaskStarted(openedSessionId, "task-1", "toolu_bg"));
      fake.emitMessage(
        sdkBackgroundTasksChanged(openedSessionId, [
          {
            task_id: "task-1",
            task_type: "local_agent",
            description: "Investigate",
          },
        ]),
      );
      fake.emitMessage(sdkSuccessResult(openedSessionId));
      await vi.advanceTimersByTimeAsync(0);
      expect(updates.at(-1)).toMatchObject({
        status: "working",
        attention: "working",
      });
      expect(
        runtimeEvents.some(
          (event) => event.type === "item.completed" && event.itemId === "toolu_bg",
        ),
      ).toBe(false);

      // The roster drops the task with no terminal notification. Nothing is
      // settled on the roster frame itself; the held completion's grace runs.
      fake.emitMessage(sdkBackgroundTasksChanged(openedSessionId, []));
      await vi.advanceTimersByTimeAsync(0);
      expect(
        runtimeEvents.some(
          (event) => event.type === "item.completed" && event.itemId === "toolu_bg",
        ),
      ).toBe(false);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(updates.at(-1)).toMatchObject({ status: "working", attention: "working" });
      expect(
        runtimeEvents.some(
          (event) => event.type === "item.completed" && event.itemId === "toolu_bg",
        ),
      ).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(runtimeEvents).toContainEqual({
        type: "item.completed",
        threadId: "thread-claude-bg-missing",
        itemId: "toolu_bg",
        payload: expect.objectContaining({
          status: "error",
          result: { error: msg("thread.backgroundTaskReportMissing") },
        }),
      });
      // The orphaned forwarded child is flushed as an error, not left running.
      expect(runtimeEvents).toContainEqual({
        type: "item.completed",
        threadId: "thread-claude-bg-missing",
        itemId: "toolu_child",
        payload: expect.objectContaining({ status: "error" }),
      });
      expect(updates.at(-1)).toMatchObject({
        status: "idle",
        attention: "none",
      });

      const mapperState = (
        session as unknown as {
          mapperState: { subAgentChildToolItemIds?: Set<string> };
        }
      ).mapperState;
      expect(mapperState.subAgentChildToolItemIds?.size ?? 0).toBe(0);
      // The next user turn cannot resurrect the flushed child row.
      await session.startTurn("next task please", config);
      await vi.advanceTimersByTimeAsync(0);
      expect(runtimeEvents.at(-1)).not.toMatchObject({ itemId: "toolu_child" });

      await session.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a nested Agent's missing-report error and late report at grace", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeQuery();
      mockSdk.query.mockReturnValue(fake.runtime);
      const updates: StructuredSessionUpdate[] = [];
      const runtimeEvents: RuntimeEvent[] = [];
      const session = await ClaudeSdkSession.create({
        threadId: "thread-claude-bg-nested-missing",
        projectLocation,
        config,
        presentationMode: "gui",
      });
      session.setListener({
        onRuntimeEvent: (event) => runtimeEvents.push(event),
        onUpdate: (update) => updates.push(update),
        onError: () => {},
        onClose: () => {},
      });

      const openedSessionId = await session.openThread(config);
      await session.startTurn("launch a nested background agent", config);
      await vi.advanceTimersByTimeAsync(0);
      fake.emitMessage(sdkToolStarted(openedSessionId, "toolu_bg"));
      fake.emitMessage({
        type: "assistant",
        session_id: openedSessionId,
        uuid: "uuid-child-nested",
        parent_tool_use_id: "toolu_bg",
        message: {
          id: "msg-child-nested",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_nested",
              name: "Agent",
              input: {
                description: "Nested",
                subagent_type: "general-purpose",
              },
            },
          ],
        },
      } as unknown as SDKMessage);
      fake.emitMessage(sdkTaskStarted(openedSessionId, "task-1", "toolu_bg"));
      fake.emitMessage(sdkTaskStarted(openedSessionId, "task-2", "toolu_nested"));
      fake.emitMessage(
        sdkBackgroundTasksChanged(openedSessionId, [
          {
            task_id: "task-1",
            task_type: "local_agent",
            description: "Investigate",
          },
          {
            task_id: "task-2",
            task_type: "local_agent",
            description: "Nested",
          },
        ]),
      );
      fake.emitMessage(sdkSuccessResult(openedSessionId));
      await vi.advanceTimersByTimeAsync(0);

      // Both owners leave the roster with no terminal report. Grace settles the
      // roots once each; the nested Agent row is retained, never re-completed
      // by the orphaned-child sweep (which would erase its result error).
      fake.emitMessage(sdkBackgroundTasksChanged(openedSessionId, []));
      await vi.advanceTimersByTimeAsync(5_000);
      const completionsFor = (itemId: string) =>
        runtimeEvents.filter((event) => event.type === "item.completed" && event.itemId === itemId);
      expect(completionsFor("toolu_bg")).toHaveLength(1);
      expect(completionsFor("toolu_nested")).toHaveLength(1);
      expect(completionsFor("toolu_bg")[0]).toMatchObject({
        payload: {
          status: "error",
          result: { error: msg("thread.backgroundTaskReportMissing") },
        },
      });
      expect(completionsFor("toolu_nested")[0]).toMatchObject({
        payload: {
          status: "error",
          result: { error: msg("thread.backgroundTaskReportMissing") },
        },
      });
      const mapperState = (
        session as unknown as {
          mapperState: {
            toolItemsById: Map<string, { awaitingTaskReport?: boolean }>;
            subAgentChildToolItemIds?: Set<string>;
          };
        }
      ).mapperState;
      expect(mapperState.toolItemsById.get("toolu_nested")?.awaitingTaskReport).toBe(true);
      const nestedStart = runtimeEvents.length;

      // A late report still finds the retained nested row (no tool_use_id) and
      // replaces its error in place; the parent's error is untouched.
      fake.emitMessage(
        sdkTaskNotification(openedSessionId, "task-2", "completed", {
          summary: "Nested done",
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      const nestedTail = runtimeEvents.slice(nestedStart);
      expect(nestedTail).toContainEqual({
        type: "item.completed",
        threadId: "thread-claude-bg-nested-missing",
        itemId: "toolu_nested",
        payload: expect.objectContaining({
          status: "success",
          result: "Nested done",
        }),
      });
      expect(nestedTail.some((event) => "itemId" in event && event.itemId === "toolu_bg")).toBe(
        false,
      );
      expect(mapperState.toolItemsById.has("toolu_nested")).toBe(false);
      expect(mapperState.toolItemsById.get("toolu_bg")?.awaitingTaskReport).toBe(true);

      await session.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never emits a provisional missing-report error when the notification lands in the grace", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeQuery();
      mockSdk.query.mockReturnValue(fake.runtime);
      const updates: StructuredSessionUpdate[] = [];
      const runtimeEvents: RuntimeEvent[] = [];
      const session = await ClaudeSdkSession.create({
        threadId: "thread-claude-bg-grace-terminal",
        projectLocation,
        config,
        presentationMode: "gui",
      });
      session.setListener({
        onRuntimeEvent: (event) => runtimeEvents.push(event),
        onUpdate: (update) => updates.push(update),
        onError: () => {},
        onClose: () => {},
      });

      const openedSessionId = await session.openThread(config);
      await session.startTurn("launch a background subagent", config);
      await vi.advanceTimersByTimeAsync(0);
      fake.emitMessage(sdkToolStarted(openedSessionId, "toolu_bg"));
      fake.emitMessage(sdkTaskStarted(openedSessionId, "task-1", "toolu_bg"));
      fake.emitMessage(
        sdkBackgroundTasksChanged(openedSessionId, [
          {
            task_id: "task-1",
            task_type: "local_agent",
            description: "Investigate",
          },
        ]),
      );
      fake.emitMessage(sdkSuccessResult(openedSessionId));
      await vi.advanceTimersByTimeAsync(0);
      fake.emitMessage(sdkBackgroundTasksChanged(openedSessionId, []));
      await vi.advanceTimersByTimeAsync(1_000);

      // A terminal report inside the grace wins; no provisional error is ever
      // emitted and the normal terminal payload closes the row.
      fake.emitMessage(
        sdkTaskNotification(openedSessionId, "task-1", "completed", {
          summary: "Finished normally",
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(runtimeEvents).toContainEqual({
        type: "item.completed",
        threadId: "thread-claude-bg-grace-terminal",
        itemId: "toolu_bg",
        payload: expect.objectContaining({
          status: "success",
          result: "Finished normally",
        }),
      });
      expect(
        runtimeEvents.some(
          (event) =>
            event.type === "item.completed" &&
            (event.payload as { result?: { error?: string } } | undefined)?.result?.error ===
              msg("thread.backgroundTaskReportMissing"),
        ),
      ).toBe(false);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(updates.at(-1)).toMatchObject({
        status: "idle",
        attention: "none",
      });
      await session.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not settle when the roster rejoins the task inside the grace", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeQuery();
      mockSdk.query.mockReturnValue(fake.runtime);
      const updates: StructuredSessionUpdate[] = [];
      const runtimeEvents: RuntimeEvent[] = [];
      const session = await ClaudeSdkSession.create({
        threadId: "thread-claude-bg-grace-join",
        projectLocation,
        config,
        presentationMode: "gui",
      });
      session.setListener({
        onRuntimeEvent: (event) => runtimeEvents.push(event),
        onUpdate: (update) => updates.push(update),
        onError: () => {},
        onClose: () => {},
      });

      const openedSessionId = await session.openThread(config);
      await session.startTurn("launch a background subagent", config);
      await vi.advanceTimersByTimeAsync(0);
      fake.emitMessage(sdkToolStarted(openedSessionId, "toolu_bg"));
      fake.emitMessage(sdkTaskStarted(openedSessionId, "task-1", "toolu_bg"));
      fake.emitMessage(
        sdkBackgroundTasksChanged(openedSessionId, [
          {
            task_id: "task-1",
            task_type: "local_agent",
            description: "Investigate",
          },
        ]),
      );
      fake.emitMessage(sdkSuccessResult(openedSessionId));
      await vi.advanceTimersByTimeAsync(0);
      fake.emitMessage(sdkBackgroundTasksChanged(openedSessionId, []));
      await vi.advanceTimersByTimeAsync(1_000);
      fake.emitMessage(
        sdkBackgroundTasksChanged(openedSessionId, [
          {
            task_id: "task-1",
            task_type: "local_agent",
            description: "Investigate",
          },
        ]),
      );
      await vi.advanceTimersByTimeAsync(5_000);

      expect(updates.at(-1)).toMatchObject({ status: "working", attention: "working" });
      expect(
        runtimeEvents.some(
          (event) =>
            event.type === "item.completed" &&
            event.itemId === "toolu_bg" &&
            (event.payload as { status?: string } | undefined)?.status === "error",
        ),
      ).toBe(false);

      fake.emitMessage(sdkTaskNotification(openedSessionId, "task-1"));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(updates.at(-1)).toMatchObject({
        status: "idle",
        attention: "none",
      });
      await session.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("replaces a missing-report error with a late notification after the next user turn", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeQuery();
      mockSdk.query.mockReturnValue(fake.runtime);
      const updates: StructuredSessionUpdate[] = [];
      const runtimeEvents: RuntimeEvent[] = [];
      const session = await ClaudeSdkSession.create({
        threadId: "thread-claude-bg-late",
        projectLocation,
        config,
        presentationMode: "gui",
      });
      session.setListener({
        onRuntimeEvent: (event) => runtimeEvents.push(event),
        onUpdate: (update) => updates.push(update),
        onError: () => {},
        onClose: () => {},
      });

      const openedSessionId = await session.openThread(config);
      await session.startTurn("launch a background subagent", config);
      await vi.advanceTimersByTimeAsync(0);
      fake.emitMessage(sdkToolStarted(openedSessionId, "toolu_bg"));
      fake.emitMessage(sdkTaskStarted(openedSessionId, "task-1", "toolu_bg"));
      fake.emitMessage(
        sdkBackgroundTasksChanged(openedSessionId, [
          {
            task_id: "task-1",
            task_type: "local_agent",
            description: "Investigate",
          },
        ]),
      );
      fake.emitMessage(sdkSuccessResult(openedSessionId));
      await vi.advanceTimersByTimeAsync(0);
      fake.emitMessage(sdkBackgroundTasksChanged(openedSessionId, []));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(updates.at(-1)).toMatchObject({ status: "idle", attention: "none" });
      expect(runtimeEvents).toContainEqual(
        expect.objectContaining({
          type: "item.completed",
          itemId: "toolu_bg",
          payload: expect.objectContaining({
            status: "error",
            result: { error: msg("thread.backgroundTaskReportMissing") },
          }),
        }),
      );

      // A new user turn resets the mapper; the awaiting-report row must survive
      // that reset so the late terminal notification still lands on it.
      await session.startTurn("next task please", config);
      await vi.advanceTimersByTimeAsync(0);
      const tailStart = runtimeEvents.length;
      // No tool_use_id on purpose: the launch/alias maps must locate the row.
      fake.emitMessage(
        sdkTaskNotification(openedSessionId, "task-1", "completed", {
          summary: "Actually finished",
        }),
      );
      await vi.advanceTimersByTimeAsync(0);

      const tail = runtimeEvents.slice(tailStart);
      const updated = tail.find(
        (event) => event.type === "item.updated" && event.itemId === "toolu_bg",
      );
      const completed = tail.find(
        (event) => event.type === "item.completed" && event.itemId === "toolu_bg",
      );
      expect(updated).toBeDefined();
      expect(completed).toBeDefined();
      expect((updated as { payload: unknown }).payload).toEqual(
        (completed as { payload: unknown }).payload,
      );
      expect(completed).toMatchObject({
        payload: { status: "success", result: "Actually finished" },
      });

      await session.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores a stale run's late notification and keeps the live run's row", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeQuery();
      mockSdk.query.mockReturnValue(fake.runtime);
      const updates: StructuredSessionUpdate[] = [];
      const runtimeEvents: RuntimeEvent[] = [];
      const session = await ClaudeSdkSession.create({
        threadId: "thread-claude-bg-stale",
        projectLocation,
        config,
        presentationMode: "gui",
      });
      session.setListener({
        onRuntimeEvent: (event) => runtimeEvents.push(event),
        onUpdate: (update) => updates.push(update),
        onError: () => {},
        onClose: () => {},
      });

      const openedSessionId = await session.openThread(config);
      await session.startTurn("launch a background subagent", config);
      await vi.advanceTimersByTimeAsync(0);
      fake.emitMessage(sdkToolStarted(openedSessionId, "toolu_bg"));
      fake.emitMessage(
        sdkTaskStarted(openedSessionId, "task-1", "toolu_bg", {
          run_id: "run-1",
        }),
      );
      fake.emitMessage(
        sdkBackgroundTasksChanged(openedSessionId, [
          {
            task_id: "task-1",
            task_type: "local_agent",
            description: "Investigate",
          },
        ]),
      );
      fake.emitMessage(sdkSuccessResult(openedSessionId));
      await vi.advanceTimersByTimeAsync(0);
      fake.emitMessage(sdkBackgroundTasksChanged(openedSessionId, []));
      await vi.advanceTimersByTimeAsync(1_000);

      // A newer live run of the same task and a positive level arrive inside
      // the grace: the older run is fenced and nothing may be settled.
      fake.emitMessage(
        sdkTaskStarted(openedSessionId, "task-1", "toolu_bg", {
          run_id: "run-2",
        }),
      );
      fake.emitMessage(
        sdkBackgroundTasksChanged(openedSessionId, [
          {
            task_id: "task-1",
            task_type: "local_agent",
            description: "Investigate",
          },
        ]),
      );
      await vi.advanceTimersByTimeAsync(5_000);
      expect(updates.at(-1)).toMatchObject({ status: "working", attention: "working" });
      expect(
        runtimeEvents.some(
          (event) =>
            event.type === "item.completed" &&
            event.itemId === "toolu_bg" &&
            (event.payload as { status?: string } | undefined)?.status === "error",
        ),
      ).toBe(false);

      const staleStart = runtimeEvents.length;
      fake.emitMessage(
        sdkTaskNotification(openedSessionId, "task-1", "completed", {
          run_id: "run-1",
          summary: "Old run",
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(
        runtimeEvents
          .slice(staleStart)
          .some((event) => event.type === "item.completed" && event.itemId === "toolu_bg"),
      ).toBe(false);

      fake.emitMessage(
        sdkTaskNotification(openedSessionId, "task-1", "completed", {
          run_id: "run-2",
          summary: "New run",
        }),
      );
      await vi.advanceTimersByTimeAsync(5_000);
      expect(runtimeEvents).toContainEqual({
        type: "item.completed",
        threadId: "thread-claude-bg-stale",
        itemId: "toolu_bg",
        payload: expect.objectContaining({
          status: "success",
          result: "New run",
        }),
      });

      await session.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles a grace-time resume on a NEW tool_use id before binding the new owner", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeQuery();
      mockSdk.query.mockReturnValue(fake.runtime);
      const updates: StructuredSessionUpdate[] = [];
      const runtimeEvents: RuntimeEvent[] = [];
      const session = await ClaudeSdkSession.create({
        threadId: "thread-claude-bg-newtool",
        projectLocation,
        config,
        presentationMode: "gui",
      });
      session.setListener({
        onRuntimeEvent: (event) => runtimeEvents.push(event),
        onUpdate: (update) => updates.push(update),
        onError: () => {},
        onClose: () => {},
      });

      const openedSessionId = await session.openThread(config);
      await session.startTurn("launch a background subagent", config);
      await vi.advanceTimersByTimeAsync(0);
      fake.emitMessage(sdkToolStarted(openedSessionId, "toolu_old"));
      fake.emitMessage(
        sdkTaskStarted(openedSessionId, "task-1", "toolu_old", {
          run_id: "run-1",
        }),
      );
      fake.emitMessage(
        sdkBackgroundTasksChanged(openedSessionId, [
          {
            task_id: "task-1",
            task_type: "local_agent",
            description: "Investigate",
          },
        ]),
      );
      fake.emitMessage(sdkSuccessResult(openedSessionId));
      await vi.advanceTimersByTimeAsync(0);
      fake.emitMessage(sdkBackgroundTasksChanged(openedSessionId, []));
      await vi.advanceTimersByTimeAsync(1_000);

      // A new native run under a fresh tool_use id supersedes the old binding
      // while the completion is still inside its grace.
      fake.emitMessage(sdkToolStarted(openedSessionId, "toolu_send", "SendMessage"));
      fake.emitMessage(
        sdkTaskStarted(openedSessionId, "task-1", "toolu_send", {
          run_id: "run-2",
        }),
      );
      fake.emitMessage(
        sdkBackgroundTasksChanged(openedSessionId, [
          {
            task_id: "task-1",
            task_type: "local_agent",
            description: "Investigate",
          },
        ]),
      );
      await vi.advanceTimersByTimeAsync(5_000);

      expect(updates.at(-1)).toMatchObject({ status: "working", attention: "working" });
      expect(runtimeEvents).toContainEqual({
        type: "item.completed",
        threadId: "thread-claude-bg-newtool",
        itemId: "toolu_old",
        payload: expect.objectContaining({
          status: "error",
          result: { error: msg("thread.backgroundTaskReportMissing") },
        }),
      });
      expect(
        runtimeEvents.some(
          (event) => event.type === "item.completed" && event.itemId === "toolu_send",
        ),
      ).toBe(false);

      const mapperState = (
        session as unknown as {
          mapperState: {
            activeSubAgentTaskToTool?: Map<string, string>;
            activeSubAgentToolToTask?: Map<string, string>;
            toolItemsById: Map<string, unknown>;
          };
        }
      ).mapperState;
      expect(mapperState.activeSubAgentToolToTask?.has("toolu_old") ?? false).toBe(false);
      expect(mapperState.activeSubAgentToolToTask?.get("toolu_send")).toBe("task-1");
      expect(mapperState.toolItemsById.has("toolu_old")).toBe(false);

      // Forwarded children still name the original launch id; they must land
      // under the new owner and never update the settled old row.
      const childStart = runtimeEvents.length;
      fake.emitMessage(sdkSubAgentChildTool(openedSessionId, "toolu_old", "toolu_child"));
      await vi.advanceTimersByTimeAsync(0);
      const childEvents = runtimeEvents.slice(childStart);
      expect(childEvents).toContainEqual(
        expect.objectContaining({
          type: "item.started",
          itemId: "toolu_child",
          parentItemId: "toolu_send",
        }),
      );
      expect(childEvents.some((event) => "itemId" in event && event.itemId === "toolu_old")).toBe(
        false,
      );

      fake.emitMessage(
        sdkTaskNotification(openedSessionId, "task-1", "completed", {
          run_id: "run-2",
          summary: "New run",
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(runtimeEvents).toContainEqual({
        type: "item.completed",
        threadId: "thread-claude-bg-newtool",
        itemId: "toolu_send",
        payload: expect.objectContaining({
          status: "success",
          result: "New run",
        }),
      });

      // No stale root row survives to idle.
      fake.emitMessage(sdkBackgroundTasksChanged(openedSessionId, []));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(updates.at(-1)).toMatchObject({
        status: "idle",
        attention: "none",
      });
      expect(mapperState.toolItemsById.has("toolu_send")).toBe(false);
      expect(mapperState.toolItemsById.has("toolu_old")).toBe(false);

      await session.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles the response while an independent command remains listed", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeQuery();
      mockSdk.query.mockReturnValue(fake.runtime);
      const updates: StructuredSessionUpdate[] = [];
      const runtimeEvents: RuntimeEvent[] = [];
      const session = await ClaudeSdkSession.create({
        threadId: "thread-claude-bg-bash",
        projectLocation,
        config,
        presentationMode: "gui",
      });
      session.setListener({
        onRuntimeEvent: (event) => runtimeEvents.push(event),
        onUpdate: (update) => updates.push(update),
        onError: () => {},
        onClose: () => {},
      });

      const openedSessionId = await session.openThread(config);
      await session.startTurn("run the suite in the background", config);
      await vi.advanceTimersByTimeAsync(0);

      // No `task_started` registers a sub-agent here: a backgrounded Bash is
      // reported only through the `background_tasks_changed` level.
      fake.emitMessage(
        sdkBackgroundTasksChanged(openedSessionId, [
          { task_id: "bash-1", task_type: "local_bash", description: "pnpm test" },
        ]),
      );
      fake.emitMessage(sdkSuccessResult(openedSessionId));
      await vi.advanceTimersByTimeAsync(0);
      expect(updates.at(-1)).toMatchObject({ status: "idle", attention: "none" });
      expect(runtimeEvents).toContainEqual(
        expect.objectContaining({
          type: "background_tasks.changed",
          threadId: "thread-claude-bg-bash",
          tasks: [
            expect.objectContaining({
              taskId: "bash-1",
              kind: "command",
              description: "pnpm test",
              startedAt: expect.any(Number),
            }),
          ],
        }),
      );
      expect(session.getBackgroundTasks()).toEqual([
        expect.objectContaining({ taskId: "bash-1", kind: "command", description: "pnpm test" }),
      ]);

      // The server does not keep notifications and queued follow-ups waiting.
      fake.emitMessage({
        type: "system",
        subtype: "background_tasks_changed",
        session_id: openedSessionId,
        tasks: null,
      } as unknown as SDKMessage);
      fake.emitMessage({
        type: "system",
        subtype: "task_notification",
        session_id: openedSessionId,
        task_id: "bash-1",
        status: "running",
      } as unknown as SDKMessage);
      await vi.advanceTimersByTimeAsync(0);
      expect(session.getBackgroundTasks()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(updates.at(-1)).toMatchObject({ status: "idle", attention: "none" });

      fake.emitMessage(sdkBackgroundTasksChanged(openedSessionId, []));
      await vi.advanceTimersByTimeAsync(0);
      expect(runtimeEvents.at(-1)).toEqual({
        type: "background_tasks.changed",
        threadId: "thread-claude-bg-bash",
        tasks: [],
      });
      expect(session.getBackgroundTasks()).toEqual([]);
      // Draining an independent command does not reopen the finished response.
      await vi.advanceTimersByTimeAsync(4_999);
      expect(updates.at(-1)).toMatchObject({ status: "idle", attention: "none" });
      await vi.advanceTimersByTimeAsync(1);
      expect(updates.at(-1)).toMatchObject({ status: "idle", attention: "none" });

      // A native wake-up still opens a new response without losing the process.
      fake.emitMessage(
        sdkAssistantMessage(openedSessionId, "assistant-wake", "background job done"),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(updates.at(-1)).toMatchObject({ status: "working", attention: "working" });
      fake.emitMessage(sdkSuccessResult(openedSessionId));
      await vi.advanceTimersByTimeAsync(0);
      expect(updates.at(-1)).toMatchObject({ status: "idle", attention: "none" });
      expect(mockSdk.query).toHaveBeenCalledTimes(1);
      await session.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the thread working when the model resumes within the drain grace window", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeQuery();
      mockSdk.query.mockReturnValue(fake.runtime);
      const updates: StructuredSessionUpdate[] = [];
      const runtimeEvents: RuntimeEvent[] = [];
      const session = await ClaudeSdkSession.create({
        threadId: "thread-claude-bg-drain-resume",
        projectLocation,
        config,
        presentationMode: "gui",
      });
      session.setListener({
        onRuntimeEvent: (event) => runtimeEvents.push(event),
        onUpdate: (update) => updates.push(update),
        onError: () => {},
        onClose: () => {},
      });

      const openedSessionId = await session.openThread(config);
      await session.startTurn("/goal launch a background subagent", config);
      await vi.advanceTimersByTimeAsync(0);
      const goalItemId = runtimeEvents.find(
        (event): event is Extract<RuntimeEvent, { type: "item.started" }> =>
          event.type === "item.started" && event.itemType === "goal",
      )?.itemId;
      expect(goalItemId).toBeDefined();
      fake.emitMessage(sdkTaskStarted(openedSessionId, "task-1", "toolu_bg1"));
      fake.emitMessage(sdkSuccessResult(openedSessionId));
      await vi.advanceTimersByTimeAsync(0);

      // The last task drains, and the SDK wakes the model to consume the
      // results: session-state running, then assistant activity.
      fake.emitMessage(sdkTaskNotification(openedSessionId, "task-1"));
      // Real Claude wakeups can arrive just after two seconds. Crossing the
      // old grace must not settle idle and reset the renderer's timer.
      await vi.advanceTimersByTimeAsync(2_100);
      fake.emitMessage(
        sdkSystemMessage("session_state_changed", openedSessionId, { state: "running" }),
      );
      await vi.advanceTimersByTimeAsync(500);
      fake.emitMessage({
        type: "stream_event",
        session_id: openedSessionId,
        event: { type: "message_start", message: { id: "msg-resumed" } },
      } as unknown as SDKMessage);
      await vi.advanceTimersByTimeAsync(10_000);

      // The stale held completion never settles the thread: no idle emitted,
      // so the renderer's working timer and done-notification stay untouched.
      expect(updates.some((update) => update.status === "idle")).toBe(false);
      expect(updates.at(-1)).toMatchObject({ status: "working", attention: "working" });
      expect(runtimeEvents).not.toContainEqual(
        expect.objectContaining({
          type: "item.updated",
          itemId: goalItemId,
          payload: expect.objectContaining({ status: "complete" }),
        }),
      );

      await session.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows an error immediately while background tasks remain live", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeQuery();
      mockSdk.query.mockReturnValue(fake.runtime);
      const updates: StructuredSessionUpdate[] = [];
      const session = await ClaudeSdkSession.create({
        threadId: "thread-claude-bg-error",
        projectLocation,
        config,
        presentationMode: "gui",
      });
      session.setListener({
        onRuntimeEvent: () => {},
        onUpdate: (update) => updates.push(update),
        onError: () => {},
        onClose: () => {},
      });

      const openedSessionId = await session.openThread(config);
      await session.startTurn("launch a background subagent", config);
      await vi.advanceTimersByTimeAsync(0);
      fake.emitMessage(sdkTaskStarted(openedSessionId, "task-1", "toolu_bg1"));
      fake.emitMessage(sdkErrorResult(openedSessionId));
      await vi.advanceTimersByTimeAsync(0);
      expect(updates.at(-1)).toMatchObject({ status: "error", attention: "error" });

      fake.emitMessage(sdkTaskNotification(openedSessionId, "task-1"));
      await vi.advanceTimersByTimeAsync(5_000);

      expect(updates.at(-1)).toMatchObject({ status: "error", attention: "error" });

      await session.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("only emits idle after the last of multiple concurrent background tasks closes", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const updates: StructuredSessionUpdate[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-bg-multi",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: () => {},
      onUpdate: (update) => updates.push(update),
      onError: () => {},
      onClose: () => {},
    });

    const openedSessionId = await session.openThread(config);
    await session.startTurn("launch two background subagents", config);
    await flushAsyncWork();
    fake.emitMessage(sdkTaskStarted(openedSessionId, "task-1", "toolu_bg1"));
    fake.emitMessage(sdkTaskStarted(openedSessionId, "task-2", "toolu_bg2"));
    fake.emitMessage(sdkSuccessResult(openedSessionId));
    await flushAsyncWork();
    expect(updates.at(-1)).toMatchObject({ status: "working", attention: "working" });

    fake.emitMessage(sdkTaskNotification(openedSessionId, "task-1"));
    await flushAsyncWork();
    expect(updates.at(-1)).toMatchObject({ status: "working", attention: "working" });
    expect(updates.some((update) => update.status === "idle")).toBe(false);

    fake.emitMessage(sdkTaskNotification(openedSessionId, "task-2"));
    await flushAsyncWork();
    // The drain grace holds the settle; dispose flushes it unconditionally.
    await session.dispose();
    expect(updates.at(-1)).toMatchObject({ status: "idle", attention: "none" });
  });

  it("suppresses a session-state idle while a completion is deferred behind a live task", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const updates: StructuredSessionUpdate[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-bg-session-state",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: () => {},
      onUpdate: (update) => updates.push(update),
      onError: () => {},
      onClose: () => {},
    });

    const openedSessionId = await session.openThread(config);
    await session.startTurn("launch a background subagent", config);
    await flushAsyncWork();
    fake.emitMessage(sdkTaskStarted(openedSessionId, "task-1", "toolu_bg1"));
    fake.emitMessage(sdkSuccessResult(openedSessionId));
    await flushAsyncWork();
    expect(updates.at(-1)).toMatchObject({ status: "working", attention: "working" });
    const updatesBeforeSessionState = updates.length;

    // The SDK reports the session idle while the background task is still live
    // — this must not settle the thread past the deferred completion.
    fake.emitMessage(sdkSystemMessage("session_state_changed", openedSessionId, { state: "idle" }));
    await flushAsyncWork();
    expect(updates.slice(updatesBeforeSessionState).some((u) => u.status === "idle")).toBe(false);

    fake.emitMessage(sdkTaskNotification(openedSessionId, "task-1"));
    await flushAsyncWork();
    // The drain grace holds the settle; dispose flushes it unconditionally.
    await session.dispose();
    expect(updates.at(-1)).toMatchObject({ status: "idle", attention: "none" });
  });

  it("preserves an immediate error across a later session-state idle", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const updates: StructuredSessionUpdate[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-bg-session-state-error",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: () => {},
      onUpdate: (update) => updates.push(update),
      onError: () => {},
      onClose: () => {},
    });

    const openedSessionId = await session.openThread(config);
    await session.startTurn("launch a background subagent", config);
    await flushAsyncWork();
    fake.emitMessage(sdkTaskStarted(openedSessionId, "task-1", "toolu_bg1"));
    fake.emitMessage(sdkErrorResult(openedSessionId));
    await flushAsyncWork();
    expect(updates.at(-1)).toMatchObject({ status: "error", attention: "error" });

    fake.emitMessage(sdkSystemMessage("session_state_changed", openedSessionId, { state: "idle" }));
    await flushAsyncWork();
    expect(updates.at(-1)).toMatchObject({ status: "error", attention: "error" });

    fake.emitMessage(sdkTaskNotification(openedSessionId, "task-1"));
    await flushAsyncWork();
    // A terminal background notification must not erase the response failure.
    await session.dispose();
    expect(updates.at(-1)).toMatchObject({ status: "error", attention: "error" });
    expect(updates.some((update) => update.status === "idle")).toBe(false);
  });

  it("flushes a deferred idle when the stream throws with a background task still live", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const updates: StructuredSessionUpdate[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-bg-streamthrow",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: () => {},
      onUpdate: (update) => updates.push(update),
      onError: () => {},
      onClose: () => {},
    });

    const openedSessionId = await session.openThread(config);
    await session.startTurn("launch a background subagent", config);
    await flushAsyncWork();
    fake.emitMessage(sdkTaskStarted(openedSessionId, "task-1", "toolu_bg1"));
    fake.emitMessage(sdkSuccessResult(openedSessionId));
    await flushAsyncWork();
    expect(updates.at(-1)).toMatchObject({ status: "working", attention: "working" });

    // Break the stream: the pending iteration rejects, driving the catch path.
    fake.emitStreamError(new Error("stream broke"));
    await flushAsyncWork();

    expect(updates.at(-1)).toMatchObject({ status: "idle", attention: "none" });

    await session.dispose();
  });

  it("flushes a deferred idle on dispose with a background task still live", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const updates: StructuredSessionUpdate[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-bg-dispose",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: () => {},
      onUpdate: (update) => updates.push(update),
      onError: () => {},
      onClose: () => {},
    });

    const openedSessionId = await session.openThread(config);
    await session.startTurn("launch a background subagent", config);
    await flushAsyncWork();
    fake.emitMessage(sdkTaskStarted(openedSessionId, "task-1", "toolu_bg1"));
    fake.emitMessage(sdkSuccessResult(openedSessionId));
    await flushAsyncWork();
    expect(updates.at(-1)).toMatchObject({ status: "working", attention: "working" });

    await session.dispose();

    expect(updates.at(-1)).toMatchObject({ status: "idle", attention: "none" });
  });

  it("flushes a deferred idle when the stream ends with a background task still live", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const updates: StructuredSessionUpdate[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-bg-streamexit",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: () => {},
      onUpdate: (update) => updates.push(update),
      onError: () => {},
      onClose: () => {},
    });

    const openedSessionId = await session.openThread(config);
    await session.startTurn("launch a background subagent", config);
    await flushAsyncWork();
    fake.emitMessage(sdkTaskStarted(openedSessionId, "task-1", "toolu_bg1"));
    fake.emitMessage(sdkSuccessResult(openedSessionId));
    await flushAsyncWork();
    expect(updates.at(-1)).toMatchObject({ status: "working", attention: "working" });

    // The SDK stream ends (session stop) before any task_notification arrives.
    (fake.runtime as unknown as { close: () => void }).close();
    await flushAsyncWork();

    expect(updates.at(-1)).toMatchObject({ status: "idle", attention: "none" });

    await session.dispose();
  });

  it("lets a new user turn own the status instead of the deferred completion", async () => {
    const fake = createFakeQuery();
    mockSdk.query.mockReturnValue(fake.runtime);
    const updates: StructuredSessionUpdate[] = [];
    const session = await ClaudeSdkSession.create({
      threadId: "thread-claude-bg-newturn",
      projectLocation,
      config,
      presentationMode: "gui",
    });
    session.setListener({
      onRuntimeEvent: () => {},
      onUpdate: (update) => updates.push(update),
      onError: () => {},
      onClose: () => {},
    });

    const openedSessionId = await session.openThread(config);
    await session.startTurn("first", config);
    await flushAsyncWork();
    fake.emitMessage(sdkTaskStarted(openedSessionId, "task-1", "toolu_bg1"));
    fake.emitMessage(sdkSuccessResult(openedSessionId));
    await flushAsyncWork();
    expect(updates.at(-1)).toMatchObject({ status: "working", attention: "working" });

    // A new user turn starts while the completion was deferred — it owns status.
    await session.startTurn("second", config);
    await flushAsyncWork();
    const updatesAfterNewTurn = updates.length;

    // The stale background task now closes: the cleared deferral must not fire.
    fake.emitMessage(sdkTaskNotification(openedSessionId, "task-1"));
    await flushAsyncWork();

    expect(updates.slice(updatesAfterNewTurn).some((update) => update.status === "idle")).toBe(
      false,
    );
    expect(updates.at(-1)).toMatchObject({ status: "working", attention: "working" });

    await session.dispose();
  });
});
