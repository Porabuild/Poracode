import { encodePortableCrossHostThreadReference } from "@/shared/contracts/appCrossHostThreadRead";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentKind, ThreadConfig } from "@/shared/contracts";
import type { AgentAdapter, StructuredSessionHandle } from "../agents/base";
import type { SessionRuntime } from "./sessionTypes";
import type { ThreadSessionManagerOptions } from "./threadSession/managerOptions";

const harness = vi.hoisted(() => {
  const spawn = vi.fn<
    (
      command: string,
      args: string[],
      options: { env: Record<string, string>; cwd?: string },
    ) => {
      pid: number;
      kill: () => void;
      onData: () => void;
      onExit: () => void;
      write: () => void;
      resize: () => void;
    }
  >();
  spawn.mockImplementation(() => ({
    pid: process.pid,
    kill: vi.fn<() => void>(),
    onData: vi.fn<() => void>(),
    onExit: vi.fn<() => void>(),
    write: vi.fn<() => void>(),
    resize: vi.fn<() => void>(),
  }));
  return { spawn, proofEnabled: true };
});

vi.mock("../pty/execdPtySpawn", () => ({ spawnExecdPty: harness.spawn }));
vi.mock("../agents/appControlsMcp/deviceProof", () => ({
  withDeviceProof: (identity: { threadId?: string } | undefined) =>
    harness.proofEnabled && identity?.threadId
      ? { ...identity, deviceProof: "fixture-proof" }
      : identity,
}));

// Never let PtyLifecycle.kill escalate to a real process-tree kill on the
// mocked PTY's pid.
vi.mock("@/shared/processTree", () => ({
  terminateProcessTree: vi.fn<(pid: number) => void>(),
  terminateChildProcessTree: vi.fn<() => void>(),
}));

vi.mock("../agents/base", async (importActual) => {
  const actual = await importActual<typeof import("../agents/base")>();
  return {
    ...actual,
    primeProjectShellEnv: vi.fn<(cwd: string) => Promise<Record<string, string> | undefined>>(() =>
      Promise.resolve(undefined),
    ),
  };
});

// Race guards are synchronized by the awaited lifecycle callbacks themselves;
// skip the production-only process settle pause.
vi.mock("node:timers/promises", async (importActual) => {
  const actual = await importActual<typeof import("node:timers/promises")>();
  return {
    ...actual,
    setTimeout: vi.fn<(delay?: number) => Promise<void>>(async () => undefined),
  };
});

import { primeProjectShellEnv } from "../agents/base";
import { ThreadSessionManager } from "./threadSessionManager";

const primeMock = vi.mocked(primeProjectShellEnv);

const AGENT_KIND: AgentKind = "term-test";
const THREAD_ID = "thread-term";
const PROJECT_LOCATION = { kind: "posix", path: "/repo" } as const;
const CONFIG: ThreadConfig = { model: "term-test/model" };

const managersToDispose: ThreadSessionManager[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const manager of managersToDispose.splice(0)) {
    await manager.dispose();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  harness.spawn.mockClear();
  harness.proofEnabled = true;
  primeMock.mockReset();
  primeMock.mockImplementation(() => Promise.resolve(undefined));
  vi.unstubAllEnvs();
});

function createManager(
  adapter: AgentAdapter,
  extraOptions: Partial<ThreadSessionManagerOptions> = {},
): ThreadSessionManager {
  const tempDir = mkdtempSync(join(tmpdir(), "poracode-restart-term-"));
  tempDirs.push(tempDir);
  const manager = new ThreadSessionManager({
    emit: vi.fn<() => void>(),
    isDev: false,
    logsDir: join(tempDir, "logs"),
    settingsPath: join(tempDir, "settings.json"),
    readDisableCliHookPlugin: () => false,
    adapters: new Map([[AGENT_KIND, adapter]]),
    resolveWindowsShell: () => ({
      shell: "powershell.exe",
      kind: "powershell",
      args: ["-NoLogo"],
    }),
    ...extraOptions,
  });
  managersToDispose.push(manager);
  return manager;
}

function createStructuredSession(
  overrides: Partial<StructuredSessionHandle> = {},
): StructuredSessionHandle {
  return {
    launchOptions: {},
    activate: vi.fn<NonNullable<StructuredSessionHandle["activate"]>>(async () => undefined),
    openThread: vi.fn<NonNullable<StructuredSessionHandle["openThread"]>>(
      async () => "ses_existing",
    ),
    setListener: vi.fn<StructuredSessionHandle["setListener"]>(),
    dispose: vi.fn<StructuredSessionHandle["dispose"]>(async () => undefined),
    ...overrides,
  };
}

function createTerminalAdapter(
  input: {
    liveInputMode?: "terminal" | "server";
    structuredSession?: StructuredSessionHandle;
  } = {},
): AgentAdapter {
  return {
    kind: AGENT_KIND,
    label: AGENT_KIND,
    binary: AGENT_KIND,
    capabilities: {
      models: [],
      efforts: [],
      modelEfforts: {},
      modes: [],
      approvalPolicies: [],
      sandboxModes: [],
      supportsResume: true,
      supportsDirectInput: true,
      liveInputMode: input.liveInputMode ?? "terminal",
      presentationMode: "terminal",
      presentationModes: ["terminal"],
      settingDefs: [],
    },
    detectInstall: vi.fn<AgentAdapter["detectInstall"]>(),
    buildLaunchArgv: vi.fn<AgentAdapter["buildLaunchArgv"]>(() => ({
      binary: AGENT_KIND,
      args: ["--fresh"],
    })),
    buildResumeArgv: vi.fn<AgentAdapter["buildResumeArgv"]>((_location, _config, prompt) => ({
      binary: AGENT_KIND,
      args: ["resume", "ses_existing", ...(prompt.length > 0 ? [prompt] : [])],
    })),
    createInitialSessionRef: vi.fn<AgentAdapter["createInitialSessionRef"]>(() => undefined),
    ...(input.structuredSession
      ? {
          createStructuredSession: vi.fn<NonNullable<AgentAdapter["createStructuredSession"]>>(
            async () => input.structuredSession!,
          ),
        }
      : {}),
  };
}

function seedInactiveSession(
  manager: ThreadSessionManager,
  adapter: AgentAdapter,
  overrides: Partial<SessionRuntime> = {},
): SessionRuntime {
  const session = {
    instanceId: "instance-old",
    threadId: THREAD_ID,
    agentKind: AGENT_KIND,
    adapter,
    projectLocation: PROJECT_LOCATION,
    config: CONFIG,
    terminalSize: { cols: 100, rows: 30 },
    launchPrompt: "",
    sessionRef: { providerSessionId: "ses_existing" },
    status: "inactive",
    attention: "none",
    canResumeWithConfig: true,
    outputLength: 0,
    prevChunk: "",
    lastStrippedPtyChunk: "",
    ptyOscCarry: "",
    presentationMode: "terminal",
    mcpLaunchSnapshot: { mcpServers: [], disabledBuiltInMcpServerIds: [] },
    ...overrides,
  } as SessionRuntime;
  manager.sessions.set(THREAD_ID, session);
  return session;
}

async function restart(manager: ThreadSessionManager, prompt = "resume work"): Promise<void> {
  await manager.sendThreadInput({ threadId: THREAD_ID, prompt, config: CONFIG });
}

describe("ThreadSessionManager terminal restart", () => {
  it.each(["before ready", "text", "enter", "exit", "none"] as const)(
    "settles deferred restart Send at the final write when interruption is %s",
    async (interruption) => {
      vi.stubEnv("PORACODE_APP_CONTROLS_MCP_URL", "http://127.0.0.1:12345");
      vi.stubEnv("PORACODE_APP_CONTROLS_MCP_TOKEN", "fixture-token");
      const adapter = createTerminalAdapter();
      adapter.capabilities = { ...adapter.capabilities, mcpScope: { terminal: "launch" } };
      adapter.shouldDeferPromptToTerminal = () => true;
      adapter.isReadyForInitialPrompt = (text) => text.includes("ready");
      adapter.buildDirectInput = () => ["partial text", "\r"];
      const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
        async () => {},
      );
      const activate =
        vi.fn<NonNullable<ThreadSessionManagerOptions["activateCrossHostThreadReads"]>>();
      const revoke = vi.fn<NonNullable<ThreadSessionManagerOptions["revokeCrossHostThreadReads"]>>(
        async () => {},
      );
      const manager = createManager(adapter, {
        grantCrossHostThreadReads: grant,
        activateCrossHostThreadReads: activate,
        revokeCrossHostThreadReads: revoke,
      });
      seedInactiveSession(manager, adapter, {
        threadMentionToolsAvailable: true,
        crossHostThreadReadsAvailable: true,
      });
      let onData: ((text: string) => void) | undefined;
      let onExit: ((event: { exitCode: number }) => void) | undefined;
      let stop: Promise<void> | undefined;
      const write = vi.fn<(text: string) => void>((text) => {
        if (
          (interruption === "text" && text === "partial text") ||
          (interruption === "enter" && text === "\r")
        )
          stop = manager.interruptThread({ threadId: THREAD_ID });
      });
      harness.spawn.mockReturnValueOnce({
        pid: process.pid,
        kill: () => {},
        onData: (listener: (text: string) => void) => {
          onData = listener;
        },
        onExit: (listener: (event: { exitCode: number }) => void) => {
          onExit = listener;
        },
        write,
        resize: () => {},
      } as unknown as ReturnType<typeof harness.spawn>);
      let settled = false;
      const send = manager.sendThreadInput(
        {
          threadId: THREAD_ID,
          prompt: "look",
          config: CONFIG,
          segments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
        },
        true,
      );
      const outcome = send.then(
        () => {
          settled = true;
          return undefined;
        },
        (error: unknown) => {
          settled = true;
          return error;
        },
      );
      await vi.waitFor(() => expect(onData).toBeDefined());
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(write).not.toHaveBeenCalled();
      if (interruption === "before ready") await manager.interruptThread({ threadId: THREAD_ID });
      else if (interruption === "exit") onExit?.({ exitCode: 1 });
      else onData?.("ready");
      const result = await outcome;
      await stop;
      const submitted = interruption === "enter" || interruption === "none";
      const staged = submitted || interruption === "text";
      expect(result instanceof Error).toBe(!submitted);
      expect(write.mock.calls).toEqual(
        submitted ? [["partial text"], ["\r"]] : staged ? [["partial text"]] : [],
      );
      expect(grant).toHaveBeenCalledTimes(staged ? 1 : 0);
      expect(activate.mock.calls).toEqual(submitted ? [[THREAD_ID, grant.mock.calls[0]![3]]] : []);
      await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(interruption === "text" ? 1 : 0));
      expect(revoke.mock.calls).toEqual(
        interruption === "text" ? [[THREAD_ID, grant.mock.calls[0]![3]]] : [],
      );
    },
  );

  it("respawns an inactive terminal thread through buildResumeArgv with the prompt as launch arg", async () => {
    const adapter = createTerminalAdapter();
    const manager = createManager(adapter);
    const old = seedInactiveSession(manager, adapter);

    await restart(manager);

    expect(adapter.buildResumeArgv).toHaveBeenCalledTimes(1);
    expect(adapter.buildResumeArgv).toHaveBeenCalledWith(
      PROJECT_LOCATION,
      CONFIG,
      "resume work",
      { providerSessionId: "ses_existing" },
      expect.objectContaining({ agentSettings: expect.any(Object) }),
    );
    expect(adapter.buildLaunchArgv).not.toHaveBeenCalled();
    expect(harness.spawn).toHaveBeenCalledTimes(1);

    const restarted = manager.sessions.get(THREAD_ID);
    expect(restarted).toBeDefined();
    expect(restarted!.instanceId).not.toBe(old.instanceId);
    expect(restarted!.status).toBe("launching");
    expect(restarted!.launchPrompt).toBe("resume work");
    expect(restarted!.sessionRef).toEqual({ providerSessionId: "ses_existing" });
    expect(restarted!.presentationMode).toBe("terminal");
    expect(restarted!.launchConfig).toEqual(CONFIG);
    expect(restarted!.structuredSession).toBeUndefined();
  });

  it("merges CLI hook extras into the resume argv and injects the hook env into the PTY", async () => {
    const adapter = createTerminalAdapter();
    const manager = createManager(adapter, {
      resolvePluginEnvForSpawn: async () => ({
        env: { PORACODE_HOOK_URL: "http://127.0.0.1:9/hook", PORACODE_HOOK_SECRET: "s3cret" },
        extraArgs: ["--hook-flag"],
      }),
    });
    seedInactiveSession(manager, adapter);

    await restart(manager);

    expect(harness.spawn).toHaveBeenCalledTimes(1);
    const [, spawnArgs, spawnOptions] = harness.spawn.mock.calls[0]!;
    // Posix launch specs may wrap the argv in a login-shell `-c` script, so
    // assert on the flattened command line instead of positional args.
    const commandLine = spawnArgs.join(" ");
    expect(commandLine).toContain("resume");
    expect(commandLine).toContain("--hook-flag");
    expect(spawnOptions.env.PORACODE_HOOK_URL).toBe("http://127.0.0.1:9/hook");
    expect(spawnOptions.env.PORACODE_HOOK_SECRET).toBe("s3cret");
    expect(manager.sessions.get(THREAD_ID)?.cliHookEnvInjected).toBe(true);
  });

  it("keeps the replacement structured session on a server-controlled terminal restart", async () => {
    const structuredSession = createStructuredSession();
    const adapter = createTerminalAdapter({ liveInputMode: "server", structuredSession });
    const manager = createManager(adapter);
    seedInactiveSession(manager, adapter);

    await restart(manager);

    expect(structuredSession.activate).toHaveBeenCalledTimes(1);
    expect(structuredSession.openThread).toHaveBeenCalledWith(CONFIG, {
      providerSessionId: "ses_existing",
    });
    expect(structuredSession.setListener).toHaveBeenCalledTimes(1);
    expect(structuredSession.dispose).not.toHaveBeenCalled();
    // Server-controlled flow owns the prompt: the PTY resume argv must not
    // carry it as a launch arg.
    expect(adapter.buildResumeArgv).toHaveBeenCalledWith(
      PROJECT_LOCATION,
      CONFIG,
      "",
      { providerSessionId: "ses_existing" },
      expect.anything(),
    );
    const restarted = manager.sessions.get(THREAD_ID);
    expect(restarted?.structuredSession).toBe(structuredSession);
    expect(harness.spawn).toHaveBeenCalledTimes(1);
  });

  it("disposes a non-kept structured session on a terminal-input restart", async () => {
    const structuredSession = createStructuredSession();
    const adapter = createTerminalAdapter({ liveInputMode: "terminal", structuredSession });
    const manager = createManager(adapter);
    seedInactiveSession(manager, adapter);

    await restart(manager);

    // liveInputMode "terminal" + terminal presentation → the replacement
    // structured session is discarded before the PTY spawns.
    expect(structuredSession.dispose).toHaveBeenCalledTimes(1);
    expect(harness.spawn).toHaveBeenCalledTimes(1);
    expect(manager.sessions.get(THREAD_ID)?.structuredSession).toBeUndefined();
  });
});

describe("ThreadSessionManager terminal restart race guards", () => {
  it("reports local and foreign mention eligibility independently for a prompt without mentions", async () => {
    vi.stubEnv("PORACODE_APP_CONTROLS_MCP_URL", "http://127.0.0.1:12345");
    vi.stubEnv("PORACODE_APP_CONTROLS_MCP_TOKEN", "fixture-token");
    harness.proofEnabled = false;
    const adapter = createTerminalAdapter();
    adapter.capabilities = { ...adapter.capabilities, mcpScope: { terminal: "launch" } };
    const manager = createManager(adapter);
    await manager.startThread({
      threadId: THREAD_ID,
      agentKind: AGENT_KIND,
      projectLocation: PROJECT_LOCATION,
      config: CONFIG,
      prompt: "hello",
      initialSize: { cols: 80, rows: 24 },
      presentationMode: "terminal",
    });
    expect(manager.getThreadSnapshots()[0]).toMatchObject({
      threadMentionToolsAvailable: true,
      crossHostThreadReadsAvailable: false,
    });
  });
  it.each(["initial", "restart"] as const)(
    "revokes the exact pending grant when PTY spawn fails during %s",
    async (phase) => {
      vi.stubEnv("PORACODE_APP_CONTROLS_MCP_URL", "http://127.0.0.1:12345");
      vi.stubEnv("PORACODE_APP_CONTROLS_MCP_TOKEN", "fixture-token");
      const adapter = createTerminalAdapter();
      adapter.capabilities = { ...adapter.capabilities, mcpScope: { terminal: "launch" } };
      const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
        async () => {},
      );
      const revoke = vi.fn<NonNullable<ThreadSessionManagerOptions["revokeCrossHostThreadReads"]>>(
        async () => {},
      );
      const activate =
        vi.fn<NonNullable<ThreadSessionManagerOptions["activateCrossHostThreadReads"]>>();
      const manager = createManager(adapter, {
        grantCrossHostThreadReads: grant,
        revokeCrossHostThreadReads: revoke,
        activateCrossHostThreadReads: activate,
      });
      if (phase === "restart")
        seedInactiveSession(manager, adapter, {
          threadMentionToolsAvailable: true,
          crossHostThreadReadsAvailable: true,
        });
      harness.spawn.mockImplementationOnce(() => {
        throw new Error("pty spawn failed");
      });
      const segments = [
        { kind: "thread" as const, threadId: foreignThreadReference(), title: "Source" },
      ];
      const request =
        phase === "restart"
          ? manager.sendThreadInput(
              { threadId: THREAD_ID, prompt: "look", config: CONFIG, segments },
              true,
            )
          : manager.startThread({
              threadId: THREAD_ID,
              agentKind: AGENT_KIND,
              projectLocation: PROJECT_LOCATION,
              config: CONFIG,
              prompt: "look",
              segments,
              initialSize: { cols: 80, rows: 24 },
              presentationMode: "terminal",
              trustedUserPrompt: true,
            });
      await expect(request).rejects.toThrow(/pty spawn failed|Cannot start shell|Failed to spawn/i);
      expect(harness.spawn).toHaveBeenCalledOnce();
      expect(grant).toHaveBeenCalledOnce();
      expect(revoke).toHaveBeenCalledExactlyOnceWith(THREAD_ID, grant.mock.calls[0]![3]);
      expect(activate).not.toHaveBeenCalled();
    },
  );
  it("does not spawn a replacement if Stop wins during grant confirmation", async () => {
    const adapter = createTerminalAdapter();
    const cleanup = vi.fn<() => void>();
    vi.mocked(adapter.buildResumeArgv).mockReturnValue({ binary: AGENT_KIND, args: [], cleanup });
    let manager!: ThreadSessionManager;
    const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
      async () => {
        manager.sessions.delete(THREAD_ID);
      },
    );
    const revoke = vi.fn<NonNullable<ThreadSessionManagerOptions["revokeCrossHostThreadReads"]>>(
      async () => {},
    );
    manager = createManager(adapter, {
      grantCrossHostThreadReads: grant,
      activateCrossHostThreadReads:
        vi.fn<NonNullable<ThreadSessionManagerOptions["activateCrossHostThreadReads"]>>(),
      revokeCrossHostThreadReads: revoke,
    });
    seedInactiveSession(manager, adapter, {
      threadMentionToolsAvailable: true,
      crossHostThreadReadsAvailable: true,
    });
    await manager.sendThreadInput(
      {
        threadId: THREAD_ID,
        prompt: "look",
        config: CONFIG,
        segments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
      },
      true,
    );
    expect(harness.spawn).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(revoke).toHaveBeenCalledExactlyOnceWith(THREAD_ID, grant.mock.calls[0]![3]);
  });

  it.each(["initial", "restart"] as const)(
    "cleans the prepared command when grant admission fails during %s",
    async (phase) => {
      vi.stubEnv("PORACODE_APP_CONTROLS_MCP_URL", "http://127.0.0.1:12345");
      vi.stubEnv("PORACODE_APP_CONTROLS_MCP_TOKEN", "fixture-token");
      const adapter = createTerminalAdapter();
      adapter.capabilities = { ...adapter.capabilities, mcpScope: { terminal: "launch" } };
      const cleanup = vi.fn<() => void>();
      const argv = { binary: AGENT_KIND, args: [], cleanup };
      vi.mocked(adapter.buildLaunchArgv).mockReturnValue(argv);
      vi.mocked(adapter.buildResumeArgv).mockReturnValue(argv);
      const manager = createManager(adapter, {
        grantCrossHostThreadReads: async () => {
          throw new Error("grant refused");
        },
        activateCrossHostThreadReads: () => {},
        revokeCrossHostThreadReads: async () => {},
      });
      const segments = [
        { kind: "thread" as const, threadId: foreignThreadReference(), title: "Source" },
      ];
      if (phase === "restart") {
        seedInactiveSession(manager, adapter, {
          threadMentionToolsAvailable: true,
          crossHostThreadReadsAvailable: true,
        });
      }
      const request =
        phase === "restart"
          ? manager.sendThreadInput(
              { threadId: THREAD_ID, prompt: "look", config: CONFIG, segments },
              true,
            )
          : manager.startThread({
              threadId: THREAD_ID,
              agentKind: AGENT_KIND,
              projectLocation: PROJECT_LOCATION,
              config: CONFIG,
              prompt: "look",
              segments,
              initialSize: { cols: 80, rows: 24 },
              presentationMode: "terminal",
              trustedUserPrompt: true,
            });
      await expect(request).rejects.toThrow("grant refused");
      expect(harness.spawn).not.toHaveBeenCalled();
      expect(cleanup).toHaveBeenCalledOnce();
    },
  );

  it("stops after the old structured session's dispose when the thread was replaced (guard 1)", async () => {
    const replacement = createStructuredSession();
    const adapter = createTerminalAdapter({ structuredSession: replacement });
    const manager = createManager(adapter);
    const oldStructured = createStructuredSession({
      dispose: vi.fn<StructuredSessionHandle["dispose"]>(async () => {
        manager.sessions.delete(THREAD_ID);
      }),
    });
    seedInactiveSession(manager, adapter, { structuredSession: oldStructured });

    await restart(manager);

    expect(oldStructured.dispose).toHaveBeenCalledTimes(1);
    expect(adapter.createStructuredSession).not.toHaveBeenCalled();
    expect(adapter.buildResumeArgv).not.toHaveBeenCalled();
    expect(harness.spawn).not.toHaveBeenCalled();
  });

  it("stops after the first shell-env prime when the thread was replaced (guard 2)", async () => {
    const adapter = createTerminalAdapter({ structuredSession: createStructuredSession() });
    const manager = createManager(adapter);
    seedInactiveSession(manager, adapter);
    primeMock.mockImplementationOnce(async () => {
      manager.sessions.delete(THREAD_ID);
      return undefined;
    });

    await restart(manager);

    expect(primeMock).toHaveBeenCalledTimes(1);
    expect(adapter.createStructuredSession).not.toHaveBeenCalled();
    expect(harness.spawn).not.toHaveBeenCalled();
  });

  it("disposes the replacement structured session created after the thread was replaced (guard 3)", async () => {
    const replacement = createStructuredSession();
    const adapter = createTerminalAdapter({ structuredSession: replacement });
    const manager = createManager(adapter);
    seedInactiveSession(manager, adapter);
    vi.mocked(adapter.createStructuredSession!).mockImplementationOnce(async () => {
      manager.sessions.delete(THREAD_ID);
      return replacement;
    });

    await restart(manager);

    expect(replacement.dispose).toHaveBeenCalledTimes(1);
    expect(replacement.activate).not.toHaveBeenCalled();
    expect(harness.spawn).not.toHaveBeenCalled();
  });

  it("disposes the replacement when the thread is replaced during activate (guard 4)", async () => {
    const replacement = createStructuredSession();
    const adapter = createTerminalAdapter({ structuredSession: replacement });
    const manager = createManager(adapter);
    seedInactiveSession(manager, adapter);
    vi.mocked(replacement.activate!).mockImplementationOnce(async () => {
      manager.sessions.delete(THREAD_ID);
    });

    await restart(manager);

    expect(replacement.dispose).toHaveBeenCalledTimes(1);
    expect(replacement.openThread).not.toHaveBeenCalled();
    expect(harness.spawn).not.toHaveBeenCalled();
  });

  it("disposes the replacement when the thread is replaced during openThread (guard 5)", async () => {
    const replacement = createStructuredSession();
    const adapter = createTerminalAdapter({ structuredSession: replacement });
    const manager = createManager(adapter);
    seedInactiveSession(manager, adapter);
    vi.mocked(replacement.openThread!).mockImplementationOnce(async () => {
      manager.sessions.delete(THREAD_ID);
      return "ses_existing";
    });

    await restart(manager);

    expect(replacement.dispose).toHaveBeenCalledTimes(1);
    expect(adapter.buildResumeArgv).not.toHaveBeenCalled();
    expect(harness.spawn).not.toHaveBeenCalled();
  });

  it("disposes the replacement when the thread is replaced while resolving hook extras (guard 6)", async () => {
    const replacement = createStructuredSession();
    const adapter = createTerminalAdapter({ structuredSession: replacement });
    let manager!: ThreadSessionManager;
    manager = createManager(adapter, {
      resolvePluginEnvForSpawn: async () => {
        manager.sessions.delete(THREAD_ID);
        return { env: {}, extraArgs: [] };
      },
    });
    seedInactiveSession(manager, adapter);

    await restart(manager);

    expect(replacement.dispose).toHaveBeenCalledTimes(1);
    expect(adapter.buildResumeArgv).not.toHaveBeenCalled();
    expect(harness.spawn).not.toHaveBeenCalled();
  });

  it("disposes the replacement when the thread is replaced during the pre-spawn prime (guard 7)", async () => {
    const replacement = createStructuredSession();
    const adapter = createTerminalAdapter({ structuredSession: replacement });
    const manager = createManager(adapter);
    seedInactiveSession(manager, adapter);
    let primeCalls = 0;
    primeMock.mockImplementation(async () => {
      primeCalls += 1;
      if (primeCalls === 2) {
        manager.sessions.delete(THREAD_ID);
      }
      return undefined;
    });

    await restart(manager);

    expect(primeCalls).toBe(2);
    expect(adapter.buildResumeArgv).toHaveBeenCalledTimes(1);
    expect(replacement.dispose).toHaveBeenCalledTimes(1);
    expect(harness.spawn).not.toHaveBeenCalled();
  });

  it("stops after discarding the non-kept structured session when the thread was replaced (guard 8)", async () => {
    const manager0: { current?: ThreadSessionManager } = {};
    const replacement = createStructuredSession({
      dispose: vi.fn<StructuredSessionHandle["dispose"]>(async () => {
        manager0.current?.sessions.delete(THREAD_ID);
      }),
    });
    const adapter = createTerminalAdapter({
      liveInputMode: "terminal",
      structuredSession: replacement,
    });
    const manager = createManager(adapter);
    manager0.current = manager;
    seedInactiveSession(manager, adapter);

    await restart(manager);

    expect(replacement.dispose).toHaveBeenCalledTimes(1);
    expect(adapter.buildResumeArgv).toHaveBeenCalledTimes(1);
    expect(harness.spawn).not.toHaveBeenCalled();
  });
});

function foreignThreadReference(sourceThreadId = "source", sourceHostId = "mac"): string {
  return encodePortableCrossHostThreadReference({
    sourceHostId,
    sourceThreadId,
    grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
  });
}
