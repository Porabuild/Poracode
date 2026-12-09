import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentKind, ProviderRevertAnchor } from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import {
  StructuredSessionUnavailableError,
  type AgentAdapter,
  type StructuredSessionHandle,
} from "../agents/base";
import type { WindowsShellPreference } from "../shellPreference";
import type { SessionRuntime } from "./sessionTypes";
import { unwrapConfirmedIpcThreadLaunchFailure } from "./threadSession/unpublishedStartFailure";

const captureSupervisorException = vi.hoisted(() =>
  vi.fn<(error: unknown, tags?: Record<string, string>) => void>(),
);

vi.mock("../diagnostics/sentry", async (importActual) => {
  const actual = await importActual<typeof import("../diagnostics/sentry")>();
  return { ...actual, captureSupervisorException };
});

vi.mock("../agents/base", async (importActual) => {
  const actual = await importActual<typeof import("../agents/base")>();
  return {
    ...actual,
    getRefreshedWindowsPath: vi.fn<() => string | undefined>(() => undefined),
    primeProjectShellEnv: vi.fn<(cwd: string) => Promise<Record<string, string> | undefined>>(() =>
      Promise.resolve(undefined),
    ),
  };
});

// These tests synchronize lifecycle races with explicit deferred promises;
// the production-only 150ms process-settle pause adds no behavioral coverage.
vi.mock("node:timers/promises", async (importActual) => {
  const actual = await importActual<typeof import("node:timers/promises")>();
  return {
    ...actual,
    setTimeout: vi.fn<(delay?: number) => Promise<void>>(async () => undefined),
  };
});

import { ThreadSessionManager } from "./threadSessionManager";
import { spawnExecdPty as spawnPty } from "../pty/execdPtySpawn";

vi.mock("../pty/execdPtySpawn", () => ({
  spawnExecdPty: vi.fn<
    () => {
      pid: number;
      kill: () => void;
      onData: () => void;
      onExit: () => void;
      write: () => void;
    }
  >(() => ({
    pid: 123,
    kill: vi.fn<() => void>(),
    onData: vi.fn<() => void>(),
    onExit: vi.fn<() => void>(),
    write: vi.fn<() => void>(),
  })),
}));

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createManager(
  agentKind: AgentKind,
  adapter: AgentAdapter,
  emit: (event: SupervisorEvent) => void = vi.fn<(event: SupervisorEvent) => void>(),
  resolveWindowsShell: () => WindowsShellPreference = () => ({
    shell: "powershell.exe",
    kind: "powershell" as const,
    args: ["-NoLogo"],
  }),
  extraOptions: Partial<ConstructorParameters<typeof ThreadSessionManager>[0]> = {},
): ThreadSessionManager {
  const tempDir = mkdtempSync(join(tmpdir(), "poracode-start-close-"));
  tempDirs.push(tempDir);
  const manager = new ThreadSessionManager({
    emit,
    isDev: false,
    logsDir: join(tempDir, "logs"),
    settingsPath: join(tempDir, "settings.json"),
    readDisableCliHookPlugin: () => false,
    adapters: new Map([[agentKind, adapter]]),
    resolveWindowsShell,
    ...extraOptions,
  });
  managersToDispose.push(manager);
  return manager;
}

function createStructuredSession(
  activation: Promise<void>,
  onActivate?: () => void,
): StructuredSessionHandle {
  return {
    launchOptions: {},
    activate: vi.fn<NonNullable<StructuredSessionHandle["activate"]>>(() => {
      onActivate?.();
      return activation;
    }),
    openThread: vi.fn<NonNullable<StructuredSessionHandle["openThread"]>>(async () => "ses_test"),
    setListener: vi.fn<StructuredSessionHandle["setListener"]>(),
    dispose: vi.fn<StructuredSessionHandle["dispose"]>(async () => undefined),
  };
}

function createAdapter(
  agentKind: AgentKind,
  structuredSession: StructuredSessionHandle,
): AgentAdapter {
  return {
    kind: agentKind,
    label: agentKind,
    binary: agentKind,
    capabilities: {
      models: [],
      efforts: [],
      modelEfforts: {},
      modes: [],
      approvalPolicies: [],
      sandboxModes: [],
      supportsResume: true,
      supportsDirectInput: true,
      liveInputMode: "terminal",
      presentationMode: "terminal",
      presentationModes: ["terminal", "gui"],
      settingDefs: [],
    },
    detectInstall: vi.fn<AgentAdapter["detectInstall"]>(),
    buildLaunchArgv: vi.fn<AgentAdapter["buildLaunchArgv"]>(() => ({
      binary: agentKind,
      args: [],
    })),
    buildResumeArgv: vi.fn<AgentAdapter["buildResumeArgv"]>(() => ({
      binary: agentKind,
      args: [],
    })),
    createInitialSessionRef: vi.fn<AgentAdapter["createInitialSessionRef"]>(() => undefined),
    createStructuredSession: vi.fn<NonNullable<AgentAdapter["createStructuredSession"]>>(
      async () => structuredSession,
    ),
  };
}

function createInactiveRuntime(
  agentKind: AgentKind,
  adapter: AgentAdapter,
  structuredSession: StructuredSessionHandle,
): SessionRuntime {
  return {
    instanceId: `instance-${agentKind}`,
    threadId: `thread-${agentKind}`,
    agentKind,
    adapter,
    projectLocation: { kind: "windows", path: "C:\\repo" },
    config: { model: `${agentKind}/model` },
    terminalSize: { cols: 80, rows: 24 },
    launchPrompt: "",
    sessionRef: { providerSessionId: "ses_existing", discoveredAt: "2026-09-08T00:00:00.000Z" },
    status: "inactive",
    attention: "none",
    canResumeWithConfig: true,
    outputLength: 0,
    prevChunk: "",
    lastStrippedPtyChunk: "",
    ptyOscCarry: "",
    presentationMode: "gui",
    structuredSession,
    mcpLaunchSnapshot: { mcpServers: [], disabledBuiltInMcpServerIds: [] },
  } as unknown as SessionRuntime;
}

const guardedStructuredProviders = ["codex", "opencode"] as const;
const managersToDispose: ThreadSessionManager[] = [];
const tempDirs: string[] = [];

beforeEach(() => {
  vi.stubEnv("PORACODE_APP_CONTROLS_MCP_URL", undefined);
  vi.stubEnv("PORACODE_APP_CONTROLS_MCP_TOKEN", undefined);
});

afterEach(async () => {
  for (const manager of managersToDispose.splice(0)) {
    await manager.dispose();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  vi.unstubAllEnvs();
});

describe("MCP App startup ownership", () => {
  it.each(["factory-failure", "close-during-prepare"])(
    "retires prepared routes after %s",
    async (scenario) => {
      const prepared = deferred<[]>();
      const structured = createStructuredSession(Promise.resolve());
      const adapter = createAdapter("codex", structured);
      if (scenario === "factory-failure")
        vi.mocked(adapter.createStructuredSession!).mockRejectedValueOnce(
          new Error("factory failed"),
        );
      const mcpApps = {
        prepare: vi.fn<
          NonNullable<ConstructorParameters<typeof ThreadSessionManager>[0]["mcpApps"]>["prepare"]
        >(() => prepared.promise),
        releaseThread: vi.fn<(threadId: string) => Promise<void>>().mockResolvedValue(undefined),
        modelContext: vi.fn<(threadId: string) => string | undefined>(),
      };
      const manager = createManager("codex", adapter, undefined, undefined, { mcpApps });
      const starting = manager.startThread({
        threadId: "app-start",
        projectLocation: { kind: "posix", path: process.cwd() },
        agentKind: "codex",
        config: { model: "test" },
        prompt: "",
        initialSize: { cols: 80, rows: 24 },
        presentationMode: "gui",
      });
      const settled = starting.catch((error: unknown) => error);
      await vi.waitFor(() => expect(mcpApps.prepare).toHaveBeenCalledOnce());
      mcpApps.releaseThread.mockClear();
      const closing =
        scenario === "close-during-prepare"
          ? manager.closeThread({ threadId: "app-start" })
          : Promise.resolve();
      prepared.resolve([]);
      await Promise.all([settled, closing]);
      expect(manager.sessions.has("app-start")).toBe(false);
      expect(mcpApps.releaseThread).toHaveBeenCalledWith("app-start");
    },
  );
});

describe("accepted structured turn interruption", () => {
  it("does not offer resume when the owner deliberately retires an accepted turn", async () => {
    const structured = createStructuredSession(Promise.resolve());
    const adapter = createAdapter("fixture", structured);
    const events: SupervisorEvent[] = [];
    const manager = createManager("fixture", adapter, (event) => events.push(event));
    await manager.startThread({
      threadId: "retired-close",
      agentKind: "fixture",
      projectLocation: { kind: "posix", path: process.cwd() },
      config: { model: "fixture/model" },
      prompt: "Explain the code",
      initialSize: { cols: 80, rows: 24 },
      presentationMode: "gui",
    });
    const session = manager.sessions.get("retired-close")!;
    const listener = vi.mocked(structured.setListener).mock.calls.at(-1)![0];
    vi.mocked(structured.dispose).mockImplementation(async () => listener.onClose());
    await manager.closeThread({ threadId: session.threadId });
    expect(session.interruptedTurn).toBeNull();
    expect(
      events.some((event) => event.type === "thread-state" && event.interruptedTurn === "error"),
    ).toBe(false);
  });

  it.each([false, true])(
    "marks unexpected close after accepted start (stop=%s)",
    async (stopped) => {
      const structured = createStructuredSession(Promise.resolve());
      const adapter = createAdapter("fixture", structured);
      const events: SupervisorEvent[] = [];
      const manager = createManager("fixture", adapter, (event) => events.push(event));
      await manager.startThread({
        threadId: "accepted-close",
        agentKind: "fixture",
        projectLocation: { kind: "posix", path: process.cwd() },
        config: { model: "fixture/model" },
        prompt: "Explain the code",
        initialSize: { cols: 80, rows: 24 },
        presentationMode: "gui",
      });
      const session = manager.sessions.get("accepted-close")!;
      expect(session.status).toBe("working");
      session.turnStopRequested = stopped;
      const listener = vi.mocked(structured.setListener).mock.calls.at(-1)![0];
      listener.onClose();
      expect(session.status).toBe("inactive");
      expect(session.interruptedTurn).toBe(stopped ? null : "error");
      expect(
        events.some((event) => event.type === "thread-state" && event.interruptedTurn === "error"),
      ).toBe(!stopped);
    },
  );
});

describe("ThreadSessionManager provider-session routing", () => {
  it("routes parsed metadata only to its adapter's current root or child owner", () => {
    const firstSession = createStructuredSession(Promise.resolve());
    firstSession.ownsProviderSession = (sessionId) => sessionId === "ses_child";
    const adapter = createAdapter("opencode", firstSession);
    adapter.capabilities.crossagentMcpRouting = "provider-session";
    adapter.readMcpSessionId = (metadata) =>
      typeof metadata.nativeSessionId === "string" ? metadata.nativeSessionId : undefined;
    const manager = createManager("opencode", adapter);
    const first = createInactiveRuntime("opencode", adapter, firstSession);
    const second = {
      ...createInactiveRuntime("opencode", adapter, createStructuredSession(Promise.resolve())),
      threadId: "thread-second",
      sessionRef: { providerSessionId: "ses_second", discoveredAt: "2026-09-08T00:00:00.000Z" },
    };
    manager.sessions.set(first.threadId, first);
    manager.sessions.set(second.threadId, second);

    expect(manager.getThreadIdByProviderMcpMetadata({ nativeSessionId: "ses_existing" })).toBe(
      first.threadId,
    );
    expect(manager.getThreadIdByProviderMcpMetadata({ nativeSessionId: "ses_second" })).toBe(
      second.threadId,
    );
    expect(manager.getThreadIdByProviderMcpMetadata({ nativeSessionId: "ses_child" })).toBe(
      first.threadId,
    );
    expect(
      manager.getThreadIdByProviderMcpMetadata({ nativeSessionId: "ses_unknown" }),
    ).toBeUndefined();

    const foreignAdapter = createAdapter("codex", createStructuredSession(Promise.resolve()));
    foreignAdapter.capabilities.crossagentMcpRouting = "provider-session";
    second.adapter = foreignAdapter;
    expect(
      manager.getThreadIdByProviderMcpMetadata({ nativeSessionId: "ses_second" }),
    ).toBeUndefined();

    first.sessionRef = {
      providerSessionId: "ses_resumed",
      discoveredAt: "2026-09-09T00:00:00.000Z",
    };
    expect(
      manager.getThreadIdByProviderMcpMetadata({ nativeSessionId: "ses_existing" }),
    ).toBeUndefined();
    expect(manager.getThreadIdByProviderMcpMetadata({ nativeSessionId: "ses_resumed" })).toBe(
      first.threadId,
    );
    manager.sessions.delete(first.threadId);
    expect(
      manager.getThreadIdByProviderMcpMetadata({ nativeSessionId: "ses_child" }),
    ).toBeUndefined();
  });

  it("rejects ambiguous metadata rather than choosing a parent by registration order", () => {
    const session = createStructuredSession(Promise.resolve());
    const adapter = createAdapter("opencode", session);
    adapter.capabilities.crossagentMcpRouting = "provider-session";
    adapter.readMcpSessionId = () => "ses_existing";
    const manager = createManager("opencode", adapter);
    const first = createInactiveRuntime("opencode", adapter, session);
    const second = { ...first, threadId: "thread-second" };
    manager.sessions.set(first.threadId, first);
    manager.sessions.set(second.threadId, second);
    expect(manager.getThreadIdByProviderMcpMetadata({})).toBeUndefined();
    manager.sessions.delete(second.threadId);
    expect(manager.getThreadIdByProviderMcpMetadata({})).toBe(first.threadId);
    delete adapter.capabilities.crossagentMcpRouting;
    expect(manager.getThreadIdByProviderMcpMetadata({})).toBeUndefined();
  });

  it("resolves both root and provider-owned child sessions to the live thread", () => {
    const structuredSession = createStructuredSession(Promise.resolve());
    structuredSession.ownsProviderSession = (sessionId) => sessionId === "ses_child";
    const adapter = createAdapter("opencode", structuredSession);
    adapter.capabilities.crossagentMcpRouting = "provider-session";
    const manager = createManager("opencode", adapter);
    const runtime = createInactiveRuntime("opencode", adapter, structuredSession);
    manager.sessions.set(runtime.threadId, runtime);
    manager.sessionsBySessionId.set("ses_existing", runtime);

    expect(manager.getThreadIdByProviderSessionId("ses_existing")).toBe(runtime.threadId);
    expect(manager.getThreadIdByProviderSessionId("ses_child")).toBe(runtime.threadId);
    expect(manager.getThreadIdByProviderSessionId("ses_unknown")).toBeUndefined();

    delete adapter.capabilities.crossagentMcpRouting;
    expect(manager.getThreadIdByProviderSessionId("ses_existing")).toBeUndefined();
  });
});

describe("ThreadSessionManager always-on Poracode MCP", () => {
  beforeEach(() => {
    vi.stubEnv("PORACODE_APP_CONTROLS_MCP_URL", "http://127.0.0.1:9321");
    vi.stubEnv("PORACODE_APP_CONTROLS_MCP_TOKEN", "fixture-token");
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["gui", false, false],
    ["gui", true, false],
    ["terminal", false, false],
    ["terminal", true, false],
    ["gui", false, true],
    ["gui", true, true],
    ["terminal", false, true],
    ["terminal", true, true],
  ] as const)(
    "attaches for %s (resume=%s, provider settings=%s) despite old client disables",
    async (presentationMode, resume, providerSettings) => {
      const structured = createStructuredSession(Promise.resolve());
      const adapter = createAdapter("fixture", structured);
      if (providerSettings) adapter.capabilities.mcpConfigSource = "agentSettings";
      const manager = createManager("fixture", adapter);
      await manager.startThread({
        threadId: "always-on",
        agentKind: "fixture",
        projectLocation: { kind: "posix", path: process.cwd() },
        config: { model: "fixture/model", pluginOverrides: { "app-controls": false } },
        prompt: "",
        initialSize: { cols: 80, rows: 24 },
        presentationMode,
        ...(resume
          ? {
              sessionRef: {
                providerSessionId: "ses_existing",
                discoveredAt: "2026-10-21T00:00:00.000Z",
              },
            }
          : {}),
        disabledBuiltInMcpServerIds: ["app-controls"],
        disabledBuiltInMcpTools: { "app-controls": ["create_thread"] },
      });
      expect(adapter.createStructuredSession).toHaveBeenCalledWith(
        expect.objectContaining({
          mcpServers: [
            expect.objectContaining({
              id: "app-controls",
              name: "poracode",
              disabledTools: ["create_thread"],
              transport: expect.objectContaining({ type: "http" }),
            }),
          ],
        }),
      );
      const input = vi.mocked(adapter.createStructuredSession!).mock.calls[0]![0];
      const transport = input.mcpServers![0]!.transport;
      expect(transport.type).toBe("http");
      if (transport.type !== "http") throw new Error("Expected HTTP MCP transport");
      expect(new URL(transport.url).searchParams.getAll("disable")).toEqual(["create_thread"]);
      const buildArgv = resume ? adapter.buildResumeArgv : adapter.buildLaunchArgv;
      const terminalServers =
        presentationMode === "terminal"
          ? vi.mocked(buildArgv).mock.calls[0]?.[4]?.mcpServers
          : input.mcpServers;
      expect(terminalServers).toEqual(input.mcpServers);
    },
  );
});

describe("ThreadSessionManager revert anchors (WS2 stage 3)", () => {
  function installRuntime(overrides: { status?: string } = {}): {
    manager: ThreadSessionManager;
    runtime: SessionRuntime;
    structuredSession: StructuredSessionHandle;
  } {
    const structuredSession = createStructuredSession(Promise.resolve());
    const adapter = createAdapter("codex", structuredSession);
    const manager = createManager("codex", adapter);
    const runtime = createInactiveRuntime("codex", adapter, structuredSession);
    if (overrides.status) runtime.status = overrides.status as SessionRuntime["status"];
    manager.sessions.set(runtime.threadId, runtime);
    return { manager, runtime, structuredSession };
  }

  it("createRevertAnchor rejects when the structured provider lacks the hook", async () => {
    const { manager } = installRuntime();
    await expect(
      manager.createRevertAnchor({ threadId: "thread-codex", numTurns: 1 }),
    ).rejects.toThrow(/does not support revert anchors/);
  });

  it("refuses anchors while the thread is working", async () => {
    const { manager } = installRuntime({ status: "working" });
    await expect(
      manager.createRevertAnchor({ threadId: "thread-codex", numTurns: 1 }),
    ).rejects.toThrow(/Cannot roll back a thread while the agent is working/);
    await expect(
      manager.restoreToRevertAnchor({
        threadId: "thread-codex",
        anchor: { version: 1, data: {} },
      }),
    ).rejects.toThrow(/Cannot roll back a thread while the agent is working/);
  });

  it("createRevertAnchor returns the provider anchor; restoreToRevertAnchor adopts a forked session ref", async () => {
    const { manager, runtime, structuredSession } = installRuntime();
    const anchor: ProviderRevertAnchor = {
      version: 1,
      data: { variant: "fork", sourceThreadId: "ses_existing", lastTurnId: "turn-2", numTurns: 2 },
    };
    structuredSession.createRevertAnchor = vi
      .fn<NonNullable<StructuredSessionHandle["createRevertAnchor"]>>()
      .mockResolvedValue(anchor);
    structuredSession.restoreToRevertAnchor = vi
      .fn<NonNullable<StructuredSessionHandle["restoreToRevertAnchor"]>>()
      .mockResolvedValue({ providerSessionId: "ses_forked", messages: [] });

    await expect(
      manager.createRevertAnchor({ threadId: runtime.threadId, numTurns: 2 }),
    ).resolves.toEqual({
      anchor,
    });
    expect(structuredSession.createRevertAnchor).toHaveBeenCalledWith(2);

    await manager.restoreToRevertAnchor({ threadId: runtime.threadId, anchor });
    expect(structuredSession.restoreToRevertAnchor).toHaveBeenCalledWith(anchor);
    expect(runtime.sessionRef?.providerSessionId).toBe("ses_forked");
    expect(runtime.canResumeWithConfig).toBe(true);
  });
});

describe("ThreadSessionManager Windows shells", () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    vi.mocked(spawnPty).mockClear();
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
  });

  it("resolves the current shell preference for every shell launch", async () => {
    const structuredSession = createStructuredSession(Promise.resolve());
    const adapter = createAdapter("codex", structuredSession);
    const resolveWindowsShell = vi.fn<() => WindowsShellPreference>(() => ({
      shell: "C:\\Program Files\\WindowsApps\\PowerShell\\pwsh.exe",
      kind: "pwsh" as const,
      args: ["-NoLogo", "-NoProfile"],
    }));
    const manager = createManager("codex", adapter, undefined, resolveWindowsShell);

    await manager.startShell({
      shellId: "shell:preferred",
      projectLocation: { kind: "windows", path: process.cwd() },
    });

    expect(resolveWindowsShell).toHaveBeenCalledWith("preferred");
    expect(spawnPty).toHaveBeenCalledWith(
      "C:\\Program Files\\WindowsApps\\PowerShell\\pwsh.exe",
      ["-NoLogo", "-NoProfile"],
      expect.objectContaining({ cwd: process.cwd() }),
    );
  });

  it("requests a PowerShell host for login and install overlays", async () => {
    const structuredSession = createStructuredSession(Promise.resolve());
    const adapter = createAdapter("codex", structuredSession);
    const resolveWindowsShell = vi.fn<
      (runtime?: "preferred" | "powershell") => WindowsShellPreference
    >(() => ({
      shell: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      kind: "powershell" as const,
      args: ["-NoLogo"],
    }));
    const manager = createManager("codex", adapter, undefined, resolveWindowsShell);

    await manager.startShell({
      shellId: "login:preferred",
      projectLocation: { kind: "windows", path: process.cwd() },
      windowsShellRuntime: "powershell",
    });

    expect(resolveWindowsShell).toHaveBeenCalledWith("powershell");
    expect(spawnPty).toHaveBeenCalledWith(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      ["-NoLogo"],
      expect.objectContaining({ cwd: process.cwd() }),
    );
  });
});

describe("retirement closes the turn locally first", () => {
  it("publishes what the session settles before its events are fenced", async () => {
    const structured = createStructuredSession(Promise.resolve());
    const adapter = createAdapter("fixture", structured);
    const events: SupervisorEvent[] = [];
    const manager = createManager("fixture", adapter, (event) => events.push(event));
    await manager.startThread({
      threadId: "settled-close",
      agentKind: "fixture",
      projectLocation: { kind: "posix", path: process.cwd() },
      config: { model: "fixture/model" },
      prompt: "Explain the code",
      initialSize: { cols: 80, rows: 24 },
      presentationMode: "gui",
    });
    const session = manager.sessions.get("settled-close")!;
    const listener = vi.mocked(structured.setListener).mock.calls.at(-1)![0];
    // A session that holds background agent rows settles them here; a fenced
    // session's later events never reach storage.
    const forceCompleteTurn = vi.fn<() => void>(() => {
      listener.onRuntimeEvent?.({
        type: "item.completed",
        threadId: session.threadId,
        itemId: "held-agent",
        payload: {
          name: "Agent",
          isSubAgent: true,
          subAgentBackground: true,
          status: "error",
          subAgentStatus: "cancelled",
        },
      });
    });
    structured.forceCompleteTurn = forceCompleteTurn;
    vi.mocked(structured.dispose).mockImplementation(async () => listener.onClose());
    await manager.closeThread({ threadId: session.threadId });
    const settled = events.findIndex(
      (event) =>
        event.type === "thread-runtime-event" &&
        event.event.type === "item.completed" &&
        event.event.itemId === "held-agent",
    );
    const inactive = events.findIndex(
      (event) => event.type === "thread-state" && event.status === "inactive",
    );
    expect(forceCompleteTurn).toHaveBeenCalledOnce();
    expect(settled).toBeGreaterThanOrEqual(0);
    expect(inactive).toBeGreaterThan(settled);
  });

  it("settles crossagent runs cancelled by close while the session is still registered", async () => {
    const structured = createStructuredSession(Promise.resolve());
    const adapter = createAdapter("fixture", structured);
    const events: SupervisorEvent[] = [];
    let manager!: ReturnType<typeof createManager>;
    const cancelAll = vi.fn<(threadId: string) => void>((threadId) => {
      manager.appendSubagentRuntimeEvent(threadId, {
        type: "item.completed",
        threadId,
        itemId: "sub:run-1",
        payload: {
          name: "Builder",
          isCrossagent: true,
          status: "error",
          crossagentStatus: "cancelled",
        },
      });
    });
    manager = createManager("fixture", adapter, (event) => events.push(event), undefined, {
      crossagentMcp: {
        register: () => undefined,
        registerProviderSession: () => undefined,
        unregister: vi.fn<(threadId: string) => void>(),
        interrupt: async () => undefined,
        cancelAll,
        resolveChildRequest: async () => false,
      },
    });
    await manager.startThread({
      threadId: "crossagent-settled-close",
      agentKind: "fixture",
      projectLocation: { kind: "posix", path: process.cwd() },
      config: { model: "fixture/model" },
      prompt: "Explain the code",
      initialSize: { cols: 80, rows: 24 },
      presentationMode: "gui",
    });
    await manager.closeThread({ threadId: "crossagent-settled-close" });
    const settled = events.findIndex(
      (event) =>
        event.type === "thread-runtime-event" &&
        event.event.type === "item.completed" &&
        event.event.itemId === "sub:run-1",
    );
    const inactive = events.findIndex(
      (event) => event.type === "thread-state" && event.status === "inactive",
    );
    expect(cancelAll).toHaveBeenCalledExactlyOnceWith("crossagent-settled-close");
    expect(settled).toBeGreaterThanOrEqual(0);
    expect(inactive).toBeGreaterThan(settled);
  });
});

describe("ThreadSessionManager reopen", () => {
  it("keeps another client's live runtime even when the caller has stale config", async () => {
    const structured = createStructuredSession(Promise.resolve());
    const adapter = createAdapter("codex", structured);
    const manager = createManager("codex", adapter);
    const live = createInactiveRuntime("codex", adapter, structured);
    live.status = "working";
    manager.sessions.set(live.threadId, live);
    await expect(
      manager.ensureThreadRunning({
        threadId: live.threadId,
        projectLocation: live.projectLocation,
        agentKind: live.agentKind,
        config: { model: "stale-model" },
        prompt: "",
        initialSize: live.terminalSize,
      }),
    ).resolves.toEqual({ threadId: live.threadId });
    expect(manager.sessions.get(live.threadId)).toBe(live);
    expect(live.status).toBe("working");
    expect(structured.dispose).not.toHaveBeenCalled();
    expect(adapter.createStructuredSession).not.toHaveBeenCalled();
  });

  it("joins concurrent reopens and permits a later reopen after unload", async () => {
    const activation = deferred();
    const structured = createStructuredSession(activation.promise);
    const adapter = createAdapter("codex", structured);
    const manager = createManager("codex", adapter);
    const payload = {
      threadId: "reopen-race",
      projectLocation: { kind: "posix" as const, path: process.cwd() },
      agentKind: "codex" as const,
      config: { model: "test" },
      prompt: "",
      initialSize: { cols: 80, rows: 24 },
      sessionRef: { providerSessionId: "ses_existing", discoveredAt: "2026-09-08T00:00:00.000Z" },
      presentationMode: "gui" as const,
    };
    const first = manager.ensureThreadRunning(payload);
    const second = manager.ensureThreadRunning(payload);
    let secondSettled = false;
    void second.then(() => {
      secondSettled = true;
    });
    await vi.waitFor(() => expect(structured.activate).toHaveBeenCalledOnce());
    expect(secondSettled).toBe(false);
    activation.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual([
      { threadId: payload.threadId },
      { threadId: payload.threadId },
    ]);
    expect(adapter.createStructuredSession).toHaveBeenCalledOnce();
    const live = manager.sessions.get(payload.threadId);
    await manager.ensureThreadRunning(payload);
    expect(manager.sessions.get(payload.threadId)).toBe(live);
    expect(structured.dispose).not.toHaveBeenCalled();
    await manager.closeThread({ threadId: payload.threadId });
    await manager.ensureThreadRunning(payload);
    expect(adapter.createStructuredSession).toHaveBeenCalledTimes(2);
  });

  it("does not turn a pending launch failure into another launch or success", async () => {
    const activation = deferred();
    const structured = createStructuredSession(activation.promise);
    const adapter = createAdapter("codex", structured);
    const manager = createManager("codex", adapter);
    const payload = {
      threadId: "failed-reopen",
      projectLocation: { kind: "posix" as const, path: process.cwd() },
      agentKind: "codex" as const,
      config: { model: "test" },
      prompt: "",
      initialSize: { cols: 80, rows: 24 },
      presentationMode: "gui" as const,
    };
    const results = Promise.allSettled([
      manager.ensureThreadRunning(payload),
      manager.ensureThreadRunning(payload),
    ]);
    await vi.waitFor(() => expect(structured.activate).toHaveBeenCalledOnce());
    activation.reject(new Error("activation failed"));
    expect((await results).map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(adapter.createStructuredSession).toHaveBeenCalledOnce();
  });
});

describe("ThreadSessionManager start guards", () => {
  it("settles a submitted GUI turn when opening fails before the runtime is published", async () => {
    const structured = createStructuredSession(Promise.resolve());
    structured.openThread = vi.fn<NonNullable<StructuredSessionHandle["openThread"]>>(async () => {
      throw new Error("The selected configuration was rejected");
    });
    const events: SupervisorEvent[] = [];
    const manager = createManager("fixture", createAdapter("fixture", structured), (event) =>
      events.push(event),
    );
    await expect(
      manager.startThread({
        threadId: "failed-open",
        projectLocation: { kind: "posix", path: "/fixture" },
        agentKind: "fixture",
        config: { model: "fixture-model" },
        prompt: "A submitted message",
        initialSize: { cols: 80, rows: 24 },
        presentationMode: "gui",
      }),
    ).rejects.toThrow("The selected configuration was rejected");
    expect(manager.sessions.has("failed-open")).toBe(false);
    expect(structured.dispose).toHaveBeenCalledOnce();
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "thread-state",
        threadId: "failed-open",
        status: "error",
        errorMessage: "The selected configuration was rejected",
        forceCloseActiveTurn: true,
        // The submitted message never ran: offer to resume it.
        interruptedTurn: "error",
        canResumeWithConfig: true,
      }),
    );
    const runtimeEvents = events.flatMap((event) =>
      event.type === "thread-runtime-event"
        ? [event.event]
        : event.type === "thread-runtime-events"
          ? event.events
          : event.type === "thread-runtime-events-multi"
            ? event.batches.flatMap((batch) => batch.events)
            : [],
    );
    expect(runtimeEvents.filter((event) => event.type === "error")).toEqual([
      {
        type: "error",
        threadId: "failed-open",
        message: "The selected configuration was rejected",
      },
    ]);
  });

  it("retains an allocated reference when later opening configuration fails", async () => {
    const reference = {
      providerSessionId: "owned-pending-resource",
      discoveredAt: "2026-10-08T00:00:00Z",
      executionIdentity: "opaque-owner-scope",
    };
    const structured = createStructuredSession(Promise.resolve());
    let allocated = false;
    structured.getSessionRef = () => (allocated ? reference : undefined);
    structured.openThread = async () => {
      allocated = true;
      throw new Error("Requested selection unavailable");
    };
    structured.dispose = vi.fn<StructuredSessionHandle["dispose"]>(async () => {
      allocated = false;
    });
    const events: SupervisorEvent[] = [];
    const manager = createManager("fixture", createAdapter("fixture", structured), (event) =>
      events.push(event),
    );
    await expect(
      manager.startThread({
        threadId: "failed-allocated-open",
        projectLocation: { kind: "posix", path: "/fixture" },
        agentKind: "fixture",
        config: { model: "fixture-model" },
        prompt: "Never sent",
        initialSize: { cols: 80, rows: 24 },
        presentationMode: "gui",
      }),
    ).rejects.toThrow("Requested selection unavailable");
    expect(structured.dispose).toHaveBeenCalledOnce();
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "thread-state",
        threadId: "failed-allocated-open",
        agentKind: "fixture",
        status: "error",
        canResumeWithConfig: true,
        sessionRef: reference,
        sessionConfigOptions: null,
      }),
    );
    expect(manager.sessions.has("failed-allocated-open")).toBe(false);
    expect(structured.getSessionRef()).toBeUndefined();
  });

  it("resolves failed-open resume custody against the active GUI presentation override", async () => {
    const reference = {
      providerSessionId: "owned-pending-resource",
      discoveredAt: "2026-10-08T00:00:00Z",
      executionIdentity: "opaque-owner-scope",
    };
    const structured = createStructuredSession(Promise.resolve());
    let allocated = false;
    structured.getSessionRef = () => (allocated ? reference : undefined);
    structured.openThread = async () => {
      allocated = true;
      throw new Error("Requested selection unavailable");
    };
    structured.dispose = vi.fn<StructuredSessionHandle["dispose"]>(async () => {
      allocated = false;
    });
    const adapter = createAdapter("fixture", structured);
    adapter.capabilities.supportsResume = false;
    adapter.capabilities.presentationCapabilities = { gui: { supportsResume: true } };
    const events: SupervisorEvent[] = [];
    const manager = createManager("fixture", adapter, (event) => events.push(event));
    await expect(
      manager.startThread({
        threadId: "failed-open-gui-resume",
        projectLocation: { kind: "posix", path: "/fixture" },
        agentKind: "fixture",
        config: { model: "fixture-model" },
        prompt: "Never sent",
        initialSize: { cols: 80, rows: 24 },
        presentationMode: "gui",
      }),
    ).rejects.toThrow("Requested selection unavailable");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "thread-state",
        threadId: "failed-open-gui-resume",
        status: "error",
        canResumeWithConfig: true,
        sessionRef: reference,
      }),
    );
  });

  it("respects a GUI presentation override that rejects failed-open resume custody", async () => {
    const reference = {
      providerSessionId: "owned-pending-resource",
      discoveredAt: "2026-10-08T00:00:00Z",
      executionIdentity: "opaque-owner-scope",
    };
    const structured = createStructuredSession(Promise.resolve());
    let allocated = false;
    structured.getSessionRef = () => (allocated ? reference : undefined);
    structured.openThread = async () => {
      allocated = true;
      throw new Error("Requested selection unavailable");
    };
    structured.dispose = vi.fn<StructuredSessionHandle["dispose"]>(async () => {
      allocated = false;
    });
    const adapter = createAdapter("fixture", structured);
    adapter.capabilities.presentationCapabilities = { gui: { supportsResume: false } };
    const events: SupervisorEvent[] = [];
    const manager = createManager("fixture", adapter, (event) => events.push(event));
    await expect(
      manager.startThread({
        threadId: "failed-open-gui-no-resume",
        projectLocation: { kind: "posix", path: "/fixture" },
        agentKind: "fixture",
        config: { model: "fixture-model" },
        prompt: "Never sent",
        initialSize: { cols: 80, rows: 24 },
        presentationMode: "gui",
      }),
    ).rejects.toThrow("Requested selection unavailable");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "thread-state",
        threadId: "failed-open-gui-no-resume",
        status: "error",
        canResumeWithConfig: false,
        sessionRef: reference,
      }),
    );
  });

  it("keeps the GUI-resolved reference when an interrupted failed open is published inactive", async () => {
    const reference = {
      providerSessionId: "owned-pending-resource",
      discoveredAt: "2026-10-08T00:00:00Z",
      executionIdentity: "opaque-owner-scope",
    };
    const openSettled = deferred();
    const structured = createStructuredSession(Promise.resolve());
    let allocated = false;
    structured.getSessionRef = () => (allocated ? reference : undefined);
    structured.openThread = async () => {
      allocated = true;
      await openSettled.promise;
      throw new Error("Requested selection unavailable");
    };
    structured.dispose = vi.fn<StructuredSessionHandle["dispose"]>(async () => {
      allocated = false;
    });
    const adapter = createAdapter("fixture", structured);
    adapter.capabilities.supportsResume = false;
    adapter.capabilities.presentationCapabilities = { gui: { supportsResume: true } };
    const events: SupervisorEvent[] = [];
    const manager = createManager("fixture", adapter, (event) => events.push(event));
    const start = manager.startThread({
      threadId: "interrupted-open-gui-resume",
      projectLocation: { kind: "posix", path: "/fixture" },
      agentKind: "fixture",
      config: { model: "fixture-model" },
      prompt: "Never sent",
      initialSize: { cols: 80, rows: 24 },
      presentationMode: "gui",
    });
    await vi.waitFor(() => expect(allocated).toBe(true));
    await manager.interruptThread({ threadId: "interrupted-open-gui-resume" });
    openSettled.resolve();
    await expect(start).resolves.toEqual({ threadId: "interrupted-open-gui-resume" });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "thread-state",
        threadId: "interrupted-open-gui-resume",
        status: "inactive",
        canResumeWithConfig: true,
        sessionRef: reference,
      }),
    );
  });

  it("keeps the base terminal projection false even when a GUI override allows resume", async () => {
    const reference = {
      providerSessionId: "owned-pending-resource",
      discoveredAt: "2026-10-08T00:00:00Z",
      executionIdentity: "opaque-owner-scope",
    };
    const openSettled = deferred();
    const structured = createStructuredSession(Promise.resolve());
    let allocated = false;
    structured.getSessionRef = () => (allocated ? reference : undefined);
    structured.openThread = async () => {
      allocated = true;
      await openSettled.promise;
      throw new Error("Requested selection unavailable");
    };
    structured.dispose = vi.fn<StructuredSessionHandle["dispose"]>(async () => {
      allocated = false;
    });
    const adapter = createAdapter("fixture", structured);
    adapter.capabilities.supportsResume = false;
    adapter.capabilities.presentationCapabilities = { gui: { supportsResume: true } };
    const events: SupervisorEvent[] = [];
    const manager = createManager("fixture", adapter, (event) => events.push(event));
    const start = manager.startThread({
      threadId: "interrupted-open-terminal-base",
      projectLocation: { kind: "posix", path: "/fixture" },
      agentKind: "fixture",
      config: { model: "fixture-model" },
      prompt: "Never sent",
      initialSize: { cols: 80, rows: 24 },
      presentationMode: "terminal",
    });
    await vi.waitFor(() => expect(allocated).toBe(true));
    await manager.interruptThread({ threadId: "interrupted-open-terminal-base" });
    openSettled.resolve();
    await expect(start).resolves.toEqual({ threadId: "interrupted-open-terminal-base" });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "thread-state",
        threadId: "interrupted-open-terminal-base",
        status: "inactive",
        canResumeWithConfig: false,
        sessionRef: reference,
      }),
    );
  });

  it("carries the presentation-resolved custody flag through a failed retirement", async () => {
    const reference = {
      providerSessionId: "owned-pending-resource",
      discoveredAt: "2026-10-08T00:00:00Z",
      executionIdentity: "opaque-owner-scope",
    };
    const structured = createStructuredSession(Promise.resolve());
    let allocated = false;
    structured.getSessionRef = () => (allocated ? reference : undefined);
    structured.openThread = async () => {
      allocated = true;
      throw new Error("Requested selection unavailable");
    };
    structured.dispose = vi.fn<StructuredSessionHandle["dispose"]>(async () => {
      allocated = false;
      throw new Error("Retirement rejected");
    });
    const adapter = createAdapter("fixture", structured);
    adapter.capabilities.supportsResume = false;
    adapter.capabilities.presentationCapabilities = { gui: { supportsResume: true } };
    const events: SupervisorEvent[] = [];
    const manager = createManager("fixture", adapter, (event) => events.push(event));
    await expect(
      manager.startThread({
        threadId: "failed-open-retirement-parity",
        projectLocation: { kind: "posix", path: "/fixture" },
        agentKind: "fixture",
        config: { model: "fixture-model" },
        prompt: "Never sent",
        initialSize: { cols: 80, rows: 24 },
        presentationMode: "gui",
      }),
    ).rejects.toThrow("Retirement rejected");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "thread-state",
        threadId: "failed-open-retirement-parity",
        status: "error",
        canResumeWithConfig: true,
        sessionRef: reference,
      }),
    );
  });

  it("publishes the complete structured reference immediately after open", async () => {
    const structuredSession = createStructuredSession(Promise.resolve());
    const reference = {
      providerSessionId: "ses_test",
      discoveredAt: "2026-10-07T10:00:00Z",
      executionIdentity: "opaque-account-scope",
    };
    structuredSession.getSessionRef = () => reference;
    const adapter = createAdapter("fixture", structuredSession);
    const manager = createManager("fixture", adapter);
    await manager.startThread({
      threadId: "bound-session",
      projectLocation: { kind: "posix", path: "/fixture" },
      agentKind: "fixture",
      config: { model: "model" },
      prompt: "",
      initialSize: { cols: 80, rows: 24 },
      presentationMode: "gui",
    });
    expect(
      manager.getThreadSnapshots().find((entry) => entry.threadId === "bound-session")?.sessionRef,
    ).toEqual(reference);
  });

  it("waits for a reconnect before delivering input to the new live session", async () => {
    const activation = deferred();
    const structuredSession = createStructuredSession(activation.promise);
    structuredSession.startTurn = vi.fn<NonNullable<StructuredSessionHandle["startTurn"]>>(
      async () => undefined,
    );
    const adapter = createAdapter("codex", structuredSession);
    const manager = createManager("codex", adapter);
    const start = manager.startThread({
      threadId: "reconnecting-input",
      projectLocation: { kind: "windows", path: "C:\\repo" },
      agentKind: "codex",
      config: { model: "codex/model" },
      prompt: "",
      initialSize: { cols: 80, rows: 24 },
      sessionRef: {
        providerSessionId: "ses_existing",
        discoveredAt: "2026-08-15T00:00:00.000Z",
      },
      presentationMode: "gui",
    });
    await vi.waitFor(() => expect(structuredSession.activate).toHaveBeenCalledOnce());

    const delivered = vi.fn<() => void>();
    const send = manager
      .sendThreadInput({
        threadId: "reconnecting-input",
        prompt: "send after reconnect",
        config: { model: "codex/model" },
      })
      .then(delivered);
    await Promise.resolve();
    expect(delivered).not.toHaveBeenCalled();

    activation.resolve();
    await start;
    await send;
    expect(structuredSession.startTurn).toHaveBeenCalledWith(
      "send after reconnect",
      { model: "codex/model" },
      undefined,
      {
        userMessageItemId: expect.stringMatching(/^user-/),
        onPromptSubmitted: expect.any(Function),
      },
    );
  });

  it("reclassifies a premature reconnect steer from authoritative idle state", async () => {
    const activation = deferred();
    const structuredSession = createStructuredSession(activation.promise);
    structuredSession.startTurn = vi.fn<NonNullable<StructuredSessionHandle["startTurn"]>>(
      async () => undefined,
    );
    structuredSession.interruptTurn = vi.fn<NonNullable<StructuredSessionHandle["interruptTurn"]>>(
      async () => undefined,
    );
    structuredSession.steerTurn = vi.fn<NonNullable<StructuredSessionHandle["steerTurn"]>>(
      async () => undefined,
    );
    const adapter = createAdapter("codex", structuredSession);
    const manager = createManager("codex", adapter);
    const start = manager.startThread({
      threadId: "reconnecting-steer",
      projectLocation: { kind: "windows", path: "C:\\repo" },
      agentKind: "codex",
      config: { model: "codex/model" },
      prompt: "",
      initialSize: { cols: 80, rows: 24 },
      sessionRef: {
        providerSessionId: "ses_existing",
        discoveredAt: "2026-08-15T00:00:00.000Z",
      },
      presentationMode: "gui",
    });
    await vi.waitFor(() => expect(structuredSession.activate).toHaveBeenCalledOnce());

    const steer = manager.setPendingSteer({
      threadId: "reconnecting-steer",
      prompt: "normal turn after reconnect",
      config: { model: "codex/model" },
    });
    activation.resolve();
    await start;
    await steer;

    expect(structuredSession.startTurn).toHaveBeenCalledWith(
      "normal turn after reconnect",
      { model: "codex/model" },
      undefined,
      {
        userMessageItemId: expect.stringMatching(/^user-/),
        onPromptSubmitted: expect.any(Function),
      },
    );
    expect(structuredSession.interruptTurn).not.toHaveBeenCalled();
    expect(structuredSession.steerTurn).not.toHaveBeenCalled();
  });

  it("lets the IPC boundary exclusively own a structured GUI factory failure", async () => {
    captureSupervisorException.mockClear();
    const structuredSession = createStructuredSession(Promise.resolve());
    const adapter = createAdapter("codex", structuredSession);
    vi.mocked(adapter.createStructuredSession!).mockRejectedValueOnce(
      new Error("factory output with private provider details"),
    );
    const manager = createManager("codex", adapter);

    await expect(
      manager.startThread({
        threadId: "factory-failure",
        projectLocation: { kind: "windows", path: "C:\\repo" },
        agentKind: "codex",
        config: { model: "codex/model" },
        prompt: "",
        initialSize: { cols: 80, rows: 24 },
        presentationMode: "gui",
      }),
    ).rejects.toMatchObject({
      name: "StructuredRuntimeDiagnosticError",
      message: "Structured runtime session creation failed.",
    });
    expect(captureSupervisorException).not.toHaveBeenCalled();
  });

  it("preserves explicit structured session refusals without falling back to a process launch", async () => {
    captureSupervisorException.mockClear();
    const adapter = createAdapter("codex", createStructuredSession(Promise.resolve()));
    const refusal = new StructuredSessionUnavailableError(
      "The saved conversation cannot be resumed.",
    );
    vi.mocked(adapter.createStructuredSession!).mockRejectedValueOnce(refusal);
    const manager = createManager("codex", adapter);

    await expect(
      manager.startThread({
        threadId: "factory-refusal",
        projectLocation: { kind: "windows", path: "C:\\repo" },
        agentKind: "codex",
        config: { model: "codex/model" },
        prompt: "",
        initialSize: { cols: 80, rows: 24 },
        presentationMode: "gui",
      }),
    ).rejects.toBe(refusal);
    expect(captureSupervisorException).not.toHaveBeenCalled();
  });

  it("reports an optional terminal structured factory failure once and falls back", async () => {
    captureSupervisorException.mockClear();
    const structuredSession = createStructuredSession(Promise.resolve());
    const adapter = createAdapter("codex", structuredSession);
    vi.mocked(adapter.createStructuredSession!).mockRejectedValueOnce(
      new Error("factory output with private provider details"),
    );
    const manager = createManager("codex", adapter);

    await expect(
      manager.startThread({
        threadId: "terminal-factory-failure",
        projectLocation: { kind: "windows", path: "C:\\repo" },
        agentKind: "codex",
        config: { model: "codex/model" },
        prompt: "",
        initialSize: { cols: 80, rows: 24 },
        presentationMode: "terminal",
      }),
    ).resolves.toEqual({ threadId: "terminal-factory-failure" });
    expect(captureSupervisorException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        name: "StructuredRuntimeDiagnosticError",
        message: "Structured runtime session creation failed.",
      }),
      expect.objectContaining({
        "poracode.feature_area": "structured-runtime-session-creation",
      }),
    );
  });

  it("settles a closed working session so consumers never freeze at working", async () => {
    const structuredSession = createStructuredSession(Promise.resolve());
    const adapter = createAdapter("codex", structuredSession);
    const emit = vi.fn<(event: SupervisorEvent) => void>();
    const manager = createManager("codex", adapter, emit);
    const runtime = createInactiveRuntime("codex", adapter, structuredSession);
    runtime.threadId = "closed-thread";
    runtime.status = "working";
    runtime.attention = "working";
    manager.sessions.set(runtime.threadId, runtime);

    await manager.closeThread({ threadId: runtime.threadId });

    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "thread-state",
        threadId: "closed-thread",
        status: "inactive",
        attention: "none",
        forceCloseActiveTurn: true,
      }),
    );
  });

  it("rejects a prompt for a closed session instead of dropping it", async () => {
    const structuredSession = createStructuredSession(Promise.resolve());
    const adapter = createAdapter("codex", structuredSession);
    const manager = createManager("codex", adapter);
    const runtime = createInactiveRuntime("codex", adapter, structuredSession);
    runtime.threadId = "closed-thread";
    manager.sessions.set(runtime.threadId, runtime);
    await manager.closeThread({ threadId: runtime.threadId });

    await expect(
      manager.sendThreadInput({
        threadId: "closed-thread",
        prompt: "late",
        config: { model: "codex/model" },
      }),
    ).rejects.toThrow("Unknown thread session: closed-thread");
    // Raw keystrokes racing a close stay idempotent — only prompts must survive.
    await expect(
      manager.writeTerminal({ threadId: "closed-thread", data: "late" }),
    ).resolves.toBeUndefined();
  });

  it.each(guardedStructuredProviders)(
    "delivers a prompt sent while a %s start is still in flight",
    async (agentKind) => {
      const activation = deferred<void>();
      const activationStarted = deferred<void>();
      const structuredSession: StructuredSessionHandle = {
        ...createStructuredSession(activation.promise, () => activationStarted.resolve()),
        startTurn: vi.fn<NonNullable<StructuredSessionHandle["startTurn"]>>(async () => undefined),
      };
      const adapter = createAdapter(agentKind, structuredSession);
      const manager = createManager(agentKind, adapter);

      const start = manager.startThread({
        threadId: `thread-${agentKind}`,
        projectLocation: { kind: "windows", path: "C:\\repo" },
        agentKind,
        config: { model: `${agentKind}/model` },
        prompt: "",
        initialSize: { cols: 80, rows: 24 },
        presentationMode: "gui",
      });
      await activationStarted.promise;

      // The session only lands in the map when the start settles; a prompt
      // typed during the spawn must wait for it, not fail as unknown.
      const send = manager.sendThreadInput({
        threadId: `thread-${agentKind}`,
        prompt: "queued while starting",
        config: { model: `${agentKind}/model` },
      });
      activation.resolve();
      await start;
      await expect(send).resolves.toBeUndefined();
      expect(structuredSession.startTurn).toHaveBeenCalledWith(
        "queued while starting",
        expect.objectContaining({ model: `${agentKind}/model` }),
        undefined,
        expect.objectContaining({ userMessageItemId: expect.any(String) }),
      );
    },
  );

  it("recovers a closed thread's state on interrupt", async () => {
    const structuredSession = createStructuredSession(Promise.resolve());
    const adapter = createAdapter("codex", structuredSession);
    const emit = vi.fn<(event: SupervisorEvent) => void>();
    const manager = createManager("codex", adapter, emit);
    const runtime = createInactiveRuntime("codex", adapter, structuredSession);
    runtime.threadId = "closed-thread";
    manager.sessions.set(runtime.threadId, runtime);
    await manager.closeThread({ threadId: runtime.threadId });
    emit.mockClear();

    await expect(manager.interruptThread({ threadId: "closed-thread" })).resolves.toBeUndefined();
    expect(emit).toHaveBeenCalledWith({
      type: "thread-state",
      threadId: "closed-thread",
      status: "inactive",
      attention: "none",
      canResumeWithConfig: false,
      forceCloseActiveTurn: true,
      interruptedTurn: null,
    });
  });

  it("cancels crossagent runs on interrupt before the no-session return, keeping close separate", async () => {
    const structuredSession = createStructuredSession(Promise.resolve());
    const adapter = createAdapter("codex", structuredSession);
    const interrupt = vi.fn<(threadId: string) => Promise<void>>(async () => undefined);
    const unregister = vi.fn<(threadId: string) => void>();
    const cancelAll = vi.fn<(threadId: string) => void>();
    const manager = createManager("codex", adapter, undefined, undefined, {
      crossagentMcp: {
        register: () => undefined,
        registerProviderSession: () => undefined,
        unregister,
        interrupt,
        cancelAll,
        resolveChildRequest: async () => false,
      },
    });

    await manager.interruptThread({ threadId: "no-live-session" });

    expect(interrupt).toHaveBeenCalledWith("no-live-session");
    expect(cancelAll).not.toHaveBeenCalled();
    expect(unregister).not.toHaveBeenCalled();
  });

  it("reports a crossagent retirement failure from Stop on the no-session path", async () => {
    const structuredSession = createStructuredSession(Promise.resolve());
    const adapter = createAdapter("codex", structuredSession);
    const interrupt = vi.fn<(threadId: string) => Promise<void>>(async () => {
      throw new Error("Child disposal refused");
    });
    const manager = createManager("codex", adapter, undefined, undefined, {
      crossagentMcp: {
        register: () => undefined,
        registerProviderSession: () => undefined,
        unregister: () => {},
        interrupt,
        cancelAll: () => {},
        resolveChildRequest: async () => false,
      },
    });

    await expect(manager.interruptThread({ threadId: "no-live-session" })).rejects.toThrow(
      "Child disposal refused",
    );
  });

  it("issues provider Stop without waiting for slow crossagent teardown", async () => {
    const structuredSession = createStructuredSession(Promise.resolve());
    const adapter = createAdapter("codex", structuredSession);
    const retirement = deferred();
    const interrupt = vi.fn<(threadId: string) => Promise<void>>(() => retirement.promise);
    const manager = createManager("codex", adapter, undefined, undefined, {
      crossagentMcp: {
        register: () => undefined,
        registerProviderSession: () => undefined,
        unregister: () => {},
        interrupt,
        cancelAll: () => {},
        resolveChildRequest: async () => false,
      },
    });
    const runtime = createInactiveRuntime("codex", adapter, structuredSession);
    runtime.status = "working";
    runtime.interruptedTurn = null;
    runtime.reportedInterruptedTurn = null;
    manager.sessions.set(runtime.threadId, runtime);
    structuredSession.interruptTurn = vi.fn<NonNullable<StructuredSessionHandle["interruptTurn"]>>(
      async () => undefined,
    );

    const stopping = manager.interruptThread({ threadId: runtime.threadId });

    expect(interrupt).toHaveBeenCalledWith(runtime.threadId);
    expect(structuredSession.interruptTurn).toHaveBeenCalledOnce();
    retirement.resolve();
    await stopping;
  });

  it("retires a cut-off turn when Stop reaches a live session after the failure", async () => {
    const structuredSession = createStructuredSession(Promise.resolve());
    const adapter = createAdapter("codex", structuredSession);
    const emit = vi.fn<(event: SupervisorEvent) => void>();
    const manager = createManager("codex", adapter, emit);
    const runtime = createInactiveRuntime("codex", adapter, structuredSession);
    runtime.status = "error";
    runtime.interruptedTurn = "error";
    manager.sessions.set(runtime.threadId, runtime);

    await manager.interruptThread({ threadId: runtime.threadId });

    expect(runtime.interruptedTurn).toBeNull();
    expect(runtime.turnStopRequested).toBe(true);
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "thread-state",
        threadId: runtime.threadId,
        interruptedTurn: null,
      }),
    );
  });

  it("publishes accepted Stop before the provider acknowledges cancellation", async () => {
    const structuredSession = createStructuredSession(Promise.resolve());
    const adapter = createAdapter("codex", structuredSession);
    const emit = vi.fn<(event: SupervisorEvent) => void>();
    const manager = createManager("codex", adapter, emit);
    const runtime = createInactiveRuntime("codex", adapter, structuredSession);
    runtime.status = "working";
    runtime.interruptedTurn = null;
    runtime.reportedInterruptedTurn = null;
    manager.sessions.set(runtime.threadId, runtime);
    const cancellation = deferred<void>();
    structuredSession.interruptTurn = vi.fn<NonNullable<StructuredSessionHandle["interruptTurn"]>>(
      () => cancellation.promise,
    );

    const stopping = manager.interruptThread({ threadId: runtime.threadId });

    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "thread-state",
        status: "working",
        interruptedTurn: null,
        turnStopRequested: true,
      }),
    );
    cancellation.resolve();
    await stopping;
  });

  it("preserves bookkeeping errors for never-known session ids", async () => {
    const structuredSession = createStructuredSession(Promise.resolve());
    const adapter = createAdapter("codex", structuredSession);
    const emit = vi.fn<(event: SupervisorEvent) => void>();
    const manager = createManager("codex", adapter, emit);

    await expect(
      manager.sendThreadInput({
        threadId: "never-known",
        prompt: "late",
        config: { model: "codex/model" },
      }),
    ).rejects.toThrow("Unknown thread session: never-known");
    await expect(manager.writeTerminal({ threadId: "never-known", data: "late" })).rejects.toThrow(
      "Unknown thread session: never-known",
    );
    // Interrupt is idempotent "ensure not running", so it settles rather than throws.
    await expect(manager.interruptThread({ threadId: "never-known" })).resolves.toBeUndefined();
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "never-known", status: "inactive" }),
    );
  });

  it("bounds removal tombstones and clears one when the thread id is reused", async () => {
    const structuredSession = createStructuredSession(Promise.resolve());
    const adapter = createAdapter("codex", structuredSession);
    const manager = createManager("codex", adapter);
    const internal = manager as unknown as {
      recentlyRemovedThreadIds: Set<string>;
      rememberRemovedThread(threadId: string): void;
    };

    for (let index = 0; index < 257; index++) {
      internal.rememberRemovedThread(`removed-${index}`);
    }
    expect(internal.recentlyRemovedThreadIds.size).toBe(256);
    expect(internal.recentlyRemovedThreadIds.has("removed-0")).toBe(false);
    expect(internal.recentlyRemovedThreadIds.has("removed-256")).toBe(true);

    internal.rememberRemovedThread("reused-thread");
    await manager.startThread({
      threadId: "reused-thread",
      projectLocation: { kind: "windows", path: "C:\\repo" },
      agentKind: "codex",
      config: { model: "codex/model" },
      prompt: "",
      initialSize: { cols: 80, rows: 24 },
      presentationMode: "gui",
    });
    expect(internal.recentlyRemovedThreadIds.has("reused-thread")).toBe(false);
  });

  it("passes an empty MCP set to provider-owned structured sessions", async () => {
    const structuredSession = createStructuredSession(Promise.resolve());
    const adapter = createAdapter("opencode", structuredSession);
    adapter.capabilities.mcpConfigSource = "agentSettings";
    adapter.capabilities.agentSettingsDefaults = { crossagentMcp: true };
    adapter.capabilities.crossagentMcpRouting = "provider-session";
    const events: SupervisorEvent[] = [];
    const manager = createManager("opencode", adapter, (event) => events.push(event));

    await manager.startThread({
      threadId: "thread-opencode-empty-mcp",
      projectLocation: { kind: "windows", path: "C:\\repo" },
      agentKind: "opencode",
      config: { model: "opencode/model" },
      prompt: "hello",
      initialSize: { cols: 80, rows: 24 },
      presentationMode: "gui",
    });

    expect(adapter.createStructuredSession).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({ crossagentMcp: true }),
        mcpServers: [],
      }),
    );
    expect(manager.getThreadSnapshots()[0]?.launchConfig).toEqual(
      expect.objectContaining({ crossagentMcp: true }),
    );
    expect(manager.getThreadSnapshots()[0]?.threadMentionToolsAvailable).toBe(false);
    expect(
      events.find((event) => event.type === "thread-state" && event.status === "working"),
    ).toEqual(
      expect.objectContaining({ launchConfig: expect.objectContaining({ crossagentMcp: true }) }),
    );
  });

  it("does not emit a stale launch state after an MCP reload's session closes", async () => {
    const updateMcpServers = vi.fn<NonNullable<StructuredSessionHandle["updateMcpServers"]>>();
    const update = deferred<void>();
    updateMcpServers.mockReturnValue(update.promise);
    const structuredSession = createStructuredSession(Promise.resolve());
    structuredSession.updateMcpServers = updateMcpServers;
    const adapter = createAdapter("opencode", structuredSession);
    adapter.capabilities.mcpConfigSource = "agentSettings";
    const events: SupervisorEvent[] = [];
    const manager = createManager("opencode", adapter, (event) => events.push(event));

    await manager.startThread({
      threadId: "thread-reload-race",
      projectLocation: { kind: "windows", path: "C:\\repo" },
      agentKind: "opencode",
      config: { model: "opencode/model" },
      prompt: "",
      initialSize: { cols: 80, rows: 24 },
      presentationMode: "gui",
    });

    const reload = manager.reloadAgentMcpServers({ agentKind: "opencode" });
    await vi.waitFor(() => expect(updateMcpServers).toHaveBeenCalled());
    await manager.closeThread({ threadId: "thread-reload-race" });
    const eventCountAfterClose = events.length;

    update.resolve();
    await reload;

    expect(
      events.slice(eventCountAfterClose).filter((event) => event.type === "thread-state"),
    ).toEqual([]);
  });

  it.each(guardedStructuredProviders)(
    "disposes a %s structured GUI session that is closed before activation completes",
    async (agentKind) => {
      const activation = deferred<void>();
      const activationStarted = deferred<void>();
      const structuredSession = createStructuredSession(activation.promise, () =>
        activationStarted.resolve(),
      );
      const adapter = createAdapter(agentKind, structuredSession);
      const manager = createManager(agentKind, adapter);

      const start = manager.startThread({
        threadId: `thread-${agentKind}`,
        projectLocation: { kind: "windows", path: "C:\\repo" },
        agentKind,
        config: { model: `${agentKind}/model` },
        prompt: "",
        initialSize: { cols: 80, rows: 24 },
        presentationMode: "gui",
      });
      await activationStarted.promise;
      expect(structuredSession.activate).toHaveBeenCalledTimes(1);

      await manager.closeThread({ threadId: `thread-${agentKind}` });
      activation.resolve();
      await start;

      expect(structuredSession.dispose).toHaveBeenCalledTimes(1);
      expect(structuredSession.openThread).not.toHaveBeenCalled();
      expect(manager.sessions.has(`thread-${agentKind}`)).toBe(false);
    },
  );

  it.each(guardedStructuredProviders)(
    "disposes a %s structured GUI session that is interrupted before activation completes",
    async (agentKind) => {
      const activation = deferred<void>();
      const activationStarted = deferred<void>();
      const structuredSession = createStructuredSession(activation.promise, () =>
        activationStarted.resolve(),
      );
      const adapter = createAdapter(agentKind, structuredSession);
      const manager = createManager(agentKind, adapter);

      const start = manager.startThread({
        threadId: `thread-${agentKind}`,
        projectLocation: { kind: "windows", path: "C:\\repo" },
        agentKind,
        config: { model: `${agentKind}/model` },
        prompt: "hello",
        initialSize: { cols: 80, rows: 24 },
        presentationMode: "gui",
      });
      await activationStarted.promise;
      expect(structuredSession.activate).toHaveBeenCalledTimes(1);

      await manager.interruptThread({ threadId: `thread-${agentKind}` });
      activation.resolve();
      await start;

      expect(structuredSession.dispose).toHaveBeenCalledTimes(1);
      expect(structuredSession.openThread).not.toHaveBeenCalled();
      expect(manager.sessions.has(`thread-${agentKind}`)).toBe(false);
    },
  );

  it.each(guardedStructuredProviders)(
    "disposes a %s structured GUI session when the manager is disposed during activation",
    async (agentKind) => {
      const activation = deferred<void>();
      const activationStarted = deferred<void>();
      const structuredSession = createStructuredSession(activation.promise, () =>
        activationStarted.resolve(),
      );
      const adapter = createAdapter(agentKind, structuredSession);
      const manager = createManager(agentKind, adapter);

      const start = manager.startThread({
        threadId: `thread-${agentKind}`,
        projectLocation: { kind: "windows", path: "C:\\repo" },
        agentKind,
        config: { model: `${agentKind}/model` },
        prompt: "hello",
        initialSize: { cols: 80, rows: 24 },
        presentationMode: "gui",
      });
      await activationStarted.promise;
      expect(structuredSession.activate).toHaveBeenCalledTimes(1);

      await manager.dispose();
      activation.resolve();
      await start;

      expect(structuredSession.dispose).toHaveBeenCalledTimes(1);
      expect(structuredSession.openThread).not.toHaveBeenCalled();
      expect(manager.sessions.has(`thread-${agentKind}`)).toBe(false);
    },
  );

  it.each(guardedStructuredProviders)(
    "disposes a replacement %s structured GUI session when the thread is closed during restart",
    async (agentKind) => {
      const activation = deferred<void>();
      const activationStarted = deferred<void>();
      const replacementSession = createStructuredSession(activation.promise, () =>
        activationStarted.resolve(),
      );
      const adapter = createAdapter(agentKind, replacementSession);
      const existingSession = createInactiveRuntime(
        agentKind,
        adapter,
        createStructuredSession(Promise.resolve()),
      );
      const manager = createManager(agentKind, adapter);
      manager.sessions.set(existingSession.threadId, existingSession);

      const restart = manager.sendThreadInput({
        threadId: existingSession.threadId,
        prompt: "resume work",
        config: { model: `${agentKind}/model` },
      });
      await activationStarted.promise;
      expect(replacementSession.activate).toHaveBeenCalledTimes(1);

      await manager.closeThread({ threadId: existingSession.threadId });
      activation.resolve();
      await restart;

      expect(replacementSession.dispose).toHaveBeenCalledTimes(1);
      expect(replacementSession.openThread).not.toHaveBeenCalled();
      expect(manager.sessions.has(existingSession.threadId)).toBe(false);
    },
  );
});

describe("ThreadSessionManager fork mention handoff", () => {
  beforeEach(() => {
    vi.stubEnv("PORACODE_APP_CONTROLS_MCP_URL", "http://127.0.0.1:9321");
    vi.stubEnv("PORACODE_APP_CONTROLS_MCP_TOKEN", "fixture-token");
  });
  function forkLaunchPayload() {
    return {
      threadId: "thread-fork-mention",
      projectLocation: { kind: "windows" as const, path: "C:\repo" },
      agentKind: "codex" as AgentKind,
      config: { model: "codex/model" },
      prompt: "@Source Continue where the previous provider left off.",
      segments: [
        { kind: "thread" as const, threadId: "source-1", title: "Source" },
        { kind: "text" as const, content: " " },
        { kind: "text" as const, content: "Continue where the previous provider left off." },
      ],
      initialSize: { cols: 80, rows: 24 },
      presentationMode: "gui" as const,
      // The app-controls server carries `read_thread`; restricting it makes the
      // mention unresolvable for this session.
      disabledBuiltInMcpTools: { "app-controls": ["read_thread"] },
    };
  }

  function warningMessages(events: SupervisorEvent[]): string[] {
    const out: string[] = [];
    for (const event of events) {
      if (event.type === "thread-runtime-event") {
        if (event.event.type === "warning") out.push(event.event.message);
      } else if (event.type === "thread-runtime-events") {
        for (const runtimeEvent of event.events) {
          if (runtimeEvent.type === "warning") out.push(runtimeEvent.message);
        }
      } else if (event.type === "thread-runtime-events-multi") {
        for (const batch of event.batches) {
          for (const runtimeEvent of batch.events) {
            if (runtimeEvent.type === "warning") out.push(runtimeEvent.message);
          }
        }
      }
    }
    return out;
  }

  it("starts a fork whose mention cannot be honored, without the mention and with a note", async () => {
    const structuredSession = createStructuredSession(Promise.resolve());
    structuredSession.startTurn = vi.fn<NonNullable<StructuredSessionHandle["startTurn"]>>(
      async () => undefined,
    );
    const adapter = createAdapter("codex", structuredSession);
    const supervisorEvents: SupervisorEvent[] = [];
    const manager = createManager("codex", adapter, (event) => supervisorEvents.push(event));

    await manager.startThread({ ...forkLaunchPayload(), mentionHandoff: true });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(structuredSession.startTurn).toHaveBeenCalledTimes(1);
    const [, , turnSegments] = vi.mocked(structuredSession.startTurn).mock.calls[0]!;
    expect(turnSegments).toEqual([
      { kind: "text", content: " " },
      { kind: "text", content: "Continue where the previous provider left off." },
    ]);
    expect(warningMessages(supervisorEvents)).toContainEqual(
      expect.stringContaining("was forked without transferring context"),
    );
    expect(manager.getThreadSnapshots()[0]?.threadMentionToolsAvailable).toBe(false);
  });

  it("still fails a user-typed mention when the tool is unavailable", async () => {
    const structuredSession = createStructuredSession(Promise.resolve());
    const adapter = createAdapter("codex", structuredSession);
    const manager = createManager("codex", adapter);

    await expect(manager.startThread(forkLaunchPayload())).rejects.toThrow(
      "Thread mentions require the Poracode read_thread tool",
    );
  });
});

it("releases launch reservations when config rewriting fails, permitting a retry", async () => {
  const structured = createStructuredSession(Promise.resolve());
  const adapter = createAdapter("fixture", structured);
  adapter.createStructuredSession = async () => undefined;
  const cleanup = vi.fn<() => void>();
  adapter.buildLaunchArgv = () => ({ binary: "fixture", args: [], cleanup });
  adapter.rewriteLaunchArgsForConfig = vi
    .fn<NonNullable<AgentAdapter["rewriteLaunchArgsForConfig"]>>()
    .mockRejectedValueOnce(new Error("catalog unavailable"))
    .mockImplementation(async (args: string[]) => args);
  const manager = createManager("fixture", adapter);
  const payload = {
    threadId: "rewrite-retry",
    agentKind: "fixture",
    projectLocation: { kind: "posix" as const, path: process.cwd() },
    config: { model: "model" },
    prompt: "hello",
    initialSize: { cols: 80, rows: 24 },
    presentationMode: "terminal" as const,
  };
  await expect(manager.startThread(payload)).rejects.toThrow("catalog unavailable");
  expect(cleanup).toHaveBeenCalledOnce();
  await expect(manager.startThread(payload)).resolves.toEqual({ threadId: payload.threadId });
  expect(spawnPty).toHaveBeenCalled();
});

it("wraps only genuine pre-runtime IPC launch failures without cross-attempt leakage", async () => {
  const sharedError = new Error("provider rejected initial open");
  const openFailed = createStructuredSession(Promise.resolve());
  openFailed.openThread = async () => {
    throw sharedError;
  };
  const manager = createManager("codex", createAdapter("codex", openFailed));
  const failure = await manager
    .startThreadForIpc({
      threadId: "fresh-open-failure",
      agentKind: "codex",
      projectLocation: { kind: "posix", path: process.cwd() },
      config: { model: "gpt-5" },
      prompt: "start thread",
      initialSize: { cols: 80, rows: 24 },
      presentationMode: "gui",
    })
    .catch((error: unknown) => error);
  expect(unwrapConfirmedIpcThreadLaunchFailure(failure)).toEqual({
    rawError: sharedError,
    confirmedLaunchFailure: true,
  });

  // A failure after `openThread` allocated a native sessionRef must stay uncertain.
  const allocatedSession = createStructuredSession(Promise.resolve());
  allocatedSession.openThread = async () => {
    throw sharedError;
  };
  allocatedSession.getSessionRef = () => ({
    providerSessionId: "allocated-native-session",
    discoveredAt: "2026-11-10T00:00:00.000Z",
  });
  const allocatedManager = createManager("codex", createAdapter("codex", allocatedSession));
  const allocatedFailure = await allocatedManager
    .startThreadForIpc({
      threadId: "allocated-ref-failure",
      agentKind: "codex",
      projectLocation: { kind: "posix", path: process.cwd() },
      config: { model: "gpt-5" },
      prompt: "start thread",
      initialSize: { cols: 80, rows: 24 },
      presentationMode: "gui",
    })
    .catch((error: unknown) => error);
  expect(unwrapConfirmedIpcThreadLaunchFailure(allocatedFailure)).toEqual({
    rawError: sharedError,
    confirmedLaunchFailure: false,
  });

  // A session replacement that already tore down a live session must stay uncertain,
  // even when rejecting with the exact same Error object.
  const liveSession = createStructuredSession(Promise.resolve());
  const replacementAdapter = createAdapter("codex", liveSession);
  const replacementManager = createManager("codex", replacementAdapter);
  await replacementManager.startThreadForIpc({
    threadId: "replace-existing",
    agentKind: "codex",
    projectLocation: { kind: "posix", path: process.cwd() },
    config: { model: "gpt-5" },
    prompt: "",
    initialSize: { cols: 80, rows: 24 },
    presentationMode: "gui",
  });
  liveSession.openThread = async () => {
    throw sharedError;
  };
  const replacementFailure = await replacementManager
    .startThreadForIpc({
      threadId: "replace-existing",
      agentKind: "codex",
      projectLocation: { kind: "posix", path: process.cwd() },
      config: { model: "gpt-5" },
      prompt: "restart",
      initialSize: { cols: 80, rows: 24 },
      presentationMode: "gui",
    })
    .catch((error: unknown) => error);
  expect(unwrapConfirmedIpcThreadLaunchFailure(replacementFailure)).toEqual({
    rawError: sharedError,
    confirmedLaunchFailure: false,
  });

  const leakOnDispose = createStructuredSession(Promise.resolve());
  leakOnDispose.openThread = async () => {
    throw new Error("open failed before unconfirmed dispose");
  };
  leakOnDispose.dispose = vi.fn<StructuredSessionHandle["dispose"]>(async () => {
    throw new Error("dispose hung");
  });
  const leakManager = createManager("codex", createAdapter("codex", leakOnDispose));
  const unconfirmed = await leakManager
    .startThreadForIpc({
      threadId: "unconfirmed-dispose",
      agentKind: "codex",
      projectLocation: { kind: "posix", path: process.cwd() },
      config: { model: "gpt-5" },
      prompt: "start thread",
      initialSize: { cols: 80, rows: 24 },
      presentationMode: "gui",
    })
    .catch((error: unknown) => error);
  expect(unwrapConfirmedIpcThreadLaunchFailure(unconfirmed).confirmedLaunchFailure).toBe(false);
});

describe("ThreadSessionManager resolveMcpSessionIdentity", () => {
  it("resolves a pooled provider session to its thread and gates by server toggle and disabled tools", async () => {
    const structuredSession = createStructuredSession(Promise.resolve());
    const baseAdapter = createAdapter("codex", structuredSession);
    const adapter: AgentAdapter = {
      ...baseAdapter,
      capabilities: {
        ...baseAdapter.capabilities,
        crossagentMcpRouting: "provider-session",
        presentationMode: "gui",
        presentationModes: ["gui"],
      },
      readMcpSessionId: (meta) =>
        typeof meta["ai.opencode/sessionID"] === "string"
          ? meta["ai.opencode/sessionID"]
          : undefined,
    };
    const manager = createManager("codex", adapter);
    await manager.startThreadForIpc({
      threadId: "pooled-thread",
      agentKind: "codex",
      projectLocation: { kind: "posix", path: process.cwd() },
      config: { model: "gpt-5", browserMcp: true, chromeMcp: false },
      prompt: "Inspect page title",
      initialSize: { cols: 80, rows: 24 },
      presentationMode: "gui",
      disabledBuiltInMcpTools: { browser: ["browser_click"] },
    });

    await expect(
      manager.resolveMcpSessionIdentity({
        metadata: { "ai.opencode/sessionID": "ses_test" },
        serverId: "browser",
      }),
    ).resolves.toEqual({
      threadId: "pooled-thread",
      title: "Inspect page title",
      disabledTools: ["browser_click"],
    });

    await expect(
      manager.resolveMcpSessionIdentity({
        metadata: { "ai.opencode/sessionID": "ses_test" },
        serverId: "chrome",
      }),
    ).resolves.toBeNull();

    await expect(
      manager.resolveMcpSessionIdentity({
        metadata: { "ai.opencode/sessionID": "unknown" },
        serverId: "browser",
      }),
    ).resolves.toBeNull();
  });
});
