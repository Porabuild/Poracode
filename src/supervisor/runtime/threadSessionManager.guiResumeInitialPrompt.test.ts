import { encodePortableCrossHostThreadReference } from "@/shared/contracts/appCrossHostThreadRead";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnExecdPty as spawn } from "../pty/execdPtySpawn";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentKind, PromptSegment, SessionRef } from "@/shared/contracts";
import type { AppThreadRequestsPayload } from "@/shared/contracts/appThreadRequests";
import { crewFingerprint } from "@/shared/crew";
import { decodeThreadIdentity } from "@/shared/browserMcpThread";
import * as browserMcp from "../agents/browserMcp";
import * as terminalEnv from "./threadSession/terminalEnv";
import { unwrapConfirmedIpcThreadLaunchFailure } from "./threadSession/unpublishedStartFailure";
import type { SupervisorEvent } from "@/shared/ipc";
import type {
  AgentAdapter,
  StructuredSessionHandle,
  StructuredSessionListener,
} from "../agents/base";
import type { SessionRuntime } from "./sessionTypes";

// These tests synchronize lifecycle races with explicit deferred promises;
// the production-only 150ms process-settle pause adds no behavioral coverage.
vi.mock("node:timers/promises", async (importActual) => {
  const actual = await importActual<typeof import("node:timers/promises")>();
  return {
    ...actual,
    setTimeout: vi.fn<(delay?: number) => Promise<void>>(async () => undefined),
  };
});

vi.mock("../agents/base", async (importActual) => {
  const actual = await importActual<typeof import("../agents/base")>();
  return {
    ...actual,
    primeProjectShellEnv: vi.fn<(cwd: string) => Promise<Record<string, string> | undefined>>(() =>
      Promise.resolve(undefined),
    ),
  };
});

vi.mock("../pty/execdPtySpawn", () => ({
  spawnExecdPty: vi.fn<() => unknown>(() => ({
    pid: 123,
    kill: vi.fn<() => void>(),
    onData: vi.fn<() => void>(),
    onExit: vi.fn<() => void>(),
    write: vi.fn<() => void>(),
  })),
}));

vi.mock("../agents/appControlsMcp/deviceProof", () => ({
  withDeviceProof: (identity: { threadId?: string } | undefined) =>
    identity?.threadId ? { ...identity, deviceProof: "fixture-proof" } : identity,
}));

import { ThreadSessionManager, type ThreadSessionManagerOptions } from "./threadSessionManager";

/**
 * GUI resume prompt admission, through the real start pipeline.
 *
 * A GUI launch whose payload carries an explicit prompt must admit that prompt
 * exactly once after a successful open — whether the open is fresh or a resume
 * of an owned provider reference. `openThread` cannot carry a prompt, so the
 * optimistic user emission at the top of the pipeline paired with the initial
 * startTurn after open is the only delivery path; skipping either for a
 * resumed open silently drops the user's message (the host opens idle, the
 * renderer keeps only its local optimistic copy, and no canonical row exists).
 * An empty-prompt reopen stays load-only.
 */

const AGENT_KIND: AgentKind = "fixture-agent";
const THREAD_ID = "thread-gui-resume-prompt";
const PROJECT_LOCATION = { kind: "posix", path: "/fixture-resume" } as const;
const OWNED_REF: SessionRef = {
  providerSessionId: "owned-resume-target",
  discoveredAt: "2026-10-08T00:00:00.000Z",
  executionIdentity: "opaque-owner-scope",
};
const INITIAL_SIZE = { cols: 80, rows: 24 } as const;

const managersToDispose: ThreadSessionManager[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const manager of managersToDispose.splice(0)) {
    await manager.dispose();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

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

/** The router batches runtime events behind a short flush timer. */
const flushRuntimeEvents = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));

it("does not publish a GUI session stopped during the terminal environment probe", async () => {
  const ready = deferred();
  const release = deferred();
  const original = terminalEnv.resolveTerminalColorEnvAsync;
  vi.spyOn(terminalEnv, "resolveTerminalColorEnvAsync").mockImplementation(async (...args) => {
    ready.resolve();
    await release.promise;
    return original(...args);
  });
  const gui = createStructuredSession();
  const { adapter } = createAdapter(gui);
  const manager = createManager(adapter, () => {});
  const launch = manager.startThread({
    threadId: THREAD_ID,
    agentKind: AGENT_KIND,
    projectLocation: PROJECT_LOCATION,
    config: { model: "fixture" },
    prompt: "ordinary",
    initialSize: INITIAL_SIZE,
    presentationMode: "gui",
  });
  await ready.promise;
  await manager.interruptThread({ threadId: THREAD_ID });
  release.resolve();
  await launch;
  expect(gui.startTurn).not.toHaveBeenCalled();
  expect(manager.sessions.has(THREAD_ID)).toBe(false);
});

it("reserves deferred terminal admission during grant staging", async () => {
  vi.stubEnv("PORACODE_APP_CONTROLS_MCP_URL", "http://127.0.0.1:12345/mcp");
  vi.stubEnv("PORACODE_APP_CONTROLS_MCP_TOKEN", "fixture-token");
  const { adapter } = createAdapter(createStructuredSession());
  adapter.capabilities = { ...adapter.capabilities, presentationModes: ["gui", "terminal"] };
  adapter.resolveLaunchCapabilities = ({ presentationMode }) =>
    presentationMode === "terminal"
      ? { ...adapter.capabilities, presentationMode, liveInputMode: "terminal" }
      : adapter.capabilities;
  adapter.buildLaunchArgv = () => ({ binary: "fixture-agent", args: [] });
  adapter.shouldDeferPromptToTerminal = () => true;
  adapter.isReadyForInitialPrompt = (text) => text.includes("ready");
  adapter.buildDirectInput = (text) => [text, "\r"];
  const confirmation = deferred();
  const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
    () => confirmation.promise,
  );
  const manager = createManager(adapter, () => {}, {
    grantCrossHostThreadReads: grant,
    activateCrossHostThreadReads: () => {},
    revokeCrossHostThreadReads: async () => {},
  });
  let onData: ((text: string) => void) | undefined;
  const write = vi.fn<(text: string) => void>();
  vi.mocked(spawn).mockReturnValueOnce({
    pid: 123,
    kill() {},
    onData(callback: (text: string) => void) {
      onData = callback;
      return { dispose() {} };
    },
    onExit() {
      return { dispose() {} };
    },
    write,
  } as unknown as ReturnType<typeof spawn>);
  await manager.startThread({
    threadId: THREAD_ID,
    agentKind: AGENT_KIND,
    projectLocation: PROJECT_LOCATION,
    config: { model: "fixture" },
    prompt: "first",
    initialSize: INITIAL_SIZE,
    presentationMode: "terminal",
    trustedUserPrompt: true,
    segments: [{ kind: "thread", title: "Source", threadId: foreignThreadReference() }],
  });
  onData?.("ready");
  await vi.waitFor(() => expect(grant).toHaveBeenCalledOnce());
  const second = manager.sendThreadInput(
    { threadId: THREAD_ID, config: { model: "fixture" }, prompt: "second" },
    true,
  );
  await flushRuntimeEvents();
  expect(write).not.toHaveBeenCalled();
  confirmation.resolve();
  await second;
  expect(write.mock.calls[0]?.[0]).toContain(foreignThreadReference());
  expect(write.mock.calls.slice(1).map(([text]) => text)).toEqual(["\r", "second", "\r"]);
});

it("reserves draining steer admission during grant staging", async () => {
  vi.stubEnv("PORACODE_APP_CONTROLS_MCP_URL", "http://127.0.0.1:12345/mcp");
  vi.stubEnv("PORACODE_APP_CONTROLS_MCP_TOKEN", "fixture-token");
  const gui = createStructuredSession();
  const { adapter } = createAdapter(gui);
  const confirmation = deferred();
  const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
    () => confirmation.promise,
  );
  const manager = createManager(adapter, () => {}, {
    grantCrossHostThreadReads: grant,
    activateCrossHostThreadReads: () => {},
    revokeCrossHostThreadReads: async () => {},
  });
  const base = { threadId: THREAD_ID, config: { model: "fixture" } };
  await manager.startThread({
    ...base,
    agentKind: AGENT_KIND,
    projectLocation: PROJECT_LOCATION,
    initialSize: INITIAL_SIZE,
    presentationMode: "gui",
    prompt: "",
  });
  const first = manager.setPendingSteer(
    {
      ...base,
      prompt: "one",
      segments: [{ kind: "thread", title: "Source", threadId: foreignThreadReference() }],
    },
    { trustedUserPrompt: true },
  );
  await vi.waitFor(() => expect(grant).toHaveBeenCalledOnce());
  const second = manager.sendThreadInput({ ...base, prompt: "two" }, true);
  await flushRuntimeEvents();
  expect(gui.startTurn).not.toHaveBeenCalled();
  confirmation.resolve();
  await Promise.all([first, second]);
  expect(gui.startTurn.mock.calls[0]?.[0]).toContain(foreignThreadReference());
});

type StartTurnCall = {
  prompt: string;
  config: unknown;
  segments: PromptSegment[] | undefined;
  options:
    | {
        userMessageItemId?: string;
        inlineInstructions?: string;
        turnContext?: string;
        onPromptSubmitted?: () => void;
      }
    | undefined;
};

function createStructuredSession(autoAdmit = true) {
  const startTurnCalls: StartTurnCall[] = [];
  let listener: StructuredSessionListener | undefined;
  return {
    launchOptions: {},
    activate: vi.fn<NonNullable<StructuredSessionHandle["activate"]>>(async () => undefined),
    openThread: vi.fn<NonNullable<StructuredSessionHandle["openThread"]>>(
      async () => "opened-provider-thread",
    ),
    startTurn: vi.fn<NonNullable<StructuredSessionHandle["startTurn"]>>(
      async (prompt, config, segments, options) => {
        startTurnCalls.push({
          prompt,
          config,
          segments,
          options: options as StartTurnCall["options"],
        });
        listener?.onUpdate({ status: "working", attention: "working" });
        if (autoAdmit) options?.onPromptSubmitted?.();
        return undefined;
      },
    ),
    setListener: vi.fn<StructuredSessionHandle["setListener"]>((next) => {
      listener = next;
    }),
    dispose: vi.fn<StructuredSessionHandle["dispose"]>(async () => undefined),
    startTurnCalls,
  };
}

function createAdapter(structured: StructuredSessionHandle): {
  adapter: AgentAdapter;
  createStructuredSession: ReturnType<
    typeof vi.fn<NonNullable<AgentAdapter["createStructuredSession"]>>
  >;
} {
  const structuredFactory = vi.fn<NonNullable<AgentAdapter["createStructuredSession"]>>(
    async () => structured,
  );
  const adapter = {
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
      liveInputMode: "server",
      presentationMode: "gui",
      presentationModes: ["gui"],
      mcpScope: { terminal: "launch", gui: "always" },
      settingDefs: [],
    },
    createStructuredSession: structuredFactory,
  } as unknown as AgentAdapter;
  return { adapter, createStructuredSession: structuredFactory };
}

function createManager(
  adapter: AgentAdapter,
  emit: (event: SupervisorEvent) => void,
  preparation: Pick<
    ThreadSessionManagerOptions,
    | "resolvePluginLaunchContributions"
    | "filterPluginSkillSegments"
    | "buildSkillTurnInjection"
    | "crossagentMcp"
    | "grantCrossHostThreadReads"
    | "activateCrossHostThreadReads"
    | "revokeCrossHostThreadReads"
    | "wslHostAccess"
  > = {},
): ThreadSessionManager {
  const tempDir = mkdtempSync(join(tmpdir(), "poracode-gui-resume-prompt-"));
  tempDirs.push(tempDir);
  const manager = new ThreadSessionManager({
    emit,
    isDev: false,
    logsDir: join(tempDir, "logs"),
    settingsPath: join(tempDir, "settings.json"),
    readDisableCliHookPlugin: () => false,
    adapters: new Map([[AGENT_KIND, adapter]]),
    ...preparation,
    resolveWindowsShell: () => ({
      shell: "powershell.exe",
      kind: "powershell" as const,
      args: ["-NoLogo"],
    }),
  });
  managersToDispose.push(manager);
  return manager;
}

it.each(["missing ingress", "disabled tool", "provider settings", "wsl host access"])(
  "rejects a foreign mention before publication when %s is unavailable",
  async (reason) => {
    vi.stubEnv(
      "PORACODE_APP_CONTROLS_MCP_URL",
      reason === "missing ingress" ? "" : "http://127.0.0.1:12345",
    );
    vi.stubEnv("PORACODE_APP_CONTROLS_MCP_TOKEN", "fixture-token");
    const gui = createStructuredSession();
    const { adapter, createStructuredSession: factory } = createAdapter(gui);
    if (reason === "provider settings")
      adapter.capabilities = { ...adapter.capabilities, mcpConfigSource: "agentSettings" };
    const emit = vi.fn<(event: SupervisorEvent) => void>();
    const manager = createManager(
      adapter,
      emit,
      reason === "wsl host access"
        ? { wslHostAccess: { resolveHostAccess: async () => undefined } as never }
        : {},
    );
    const error = await manager
      .startThreadForIpc({
        threadId: THREAD_ID,
        agentKind: AGENT_KIND,
        projectLocation:
          reason === "wsl host access"
            ? {
                kind: "wsl",
                distro: "Ubuntu",
                linuxPath: "/repo",
                uncPath: "\\\\wsl.localhost\\Ubuntu\\repo",
              }
            : PROJECT_LOCATION,
        config: { model: "fixture" },
        prompt: "look",
        initialSize: INITIAL_SIZE,
        presentationMode: "gui",
        trustedUserPrompt: true,
        segments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
        ...(reason === "disabled tool"
          ? { disabledBuiltInMcpTools: { "app-controls": ["read_thread"] } }
          : {}),
      })
      .catch((failure: unknown) => failure);
    expect(unwrapConfirmedIpcThreadLaunchFailure(error)).toMatchObject({
      confirmedLaunchFailure: true,
      rawError: { code: "thread_read_unavailable" },
    });
    expect(factory).not.toHaveBeenCalled();
    await flushRuntimeEvents();
    expect(userMessageItemIds(emit.mock.calls.map(([event]) => event))).toEqual([]);
  },
);

it("uses the built-in app-controls despite a custom server with the same id", async () => {
  vi.stubEnv("PORACODE_APP_CONTROLS_MCP_URL", "http://127.0.0.1:12345");
  vi.stubEnv("PORACODE_APP_CONTROLS_MCP_TOKEN", "fixture-token");
  const gui = createStructuredSession();
  const { adapter } = createAdapter(gui);
  const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
    async () => {},
  );
  const manager = createManager(adapter, () => {}, {
    grantCrossHostThreadReads: grant,
    activateCrossHostThreadReads:
      vi.fn<NonNullable<ThreadSessionManagerOptions["activateCrossHostThreadReads"]>>(),
    revokeCrossHostThreadReads: vi.fn<
      NonNullable<ThreadSessionManagerOptions["revokeCrossHostThreadReads"]>
    >(async () => {}),
  });
  await manager.startThread({
    threadId: THREAD_ID,
    agentKind: AGENT_KIND,
    projectLocation: PROJECT_LOCATION,
    config: { model: "fixture" },
    prompt: "look",
    initialSize: INITIAL_SIZE,
    presentationMode: "gui",
    trustedUserPrompt: true,
    segments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
    mcpServers: [
      {
        id: "app-controls",
        name: "custom",
        description: "",
        enabled: true,
        timeoutMs: 15000,
        disabledTools: ["read_thread"],
        transport: { type: "stdio", command: "custom", args: [], env: {} },
      },
    ],
  });
  expect(gui.startTurn).toHaveBeenCalledOnce();
  expect(grant).toHaveBeenCalledOnce();
});

it("keeps pooled provider-owned MCP available for foreign mentions", async () => {
  vi.stubEnv("PORACODE_APP_CONTROLS_MCP_URL", "http://127.0.0.1:12345");
  vi.stubEnv("PORACODE_APP_CONTROLS_MCP_TOKEN", "fixture-token");
  const gui = createStructuredSession();
  const { adapter: baseAdapter, createStructuredSession: factory } = createAdapter(gui);
  const adapter: AgentAdapter = {
    ...baseAdapter,
    poolsDirectoryMcp: true,
    capabilities: { ...baseAdapter.capabilities, mcpConfigSource: "agentSettings" },
  };
  const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
    async () => {},
  );
  const manager = createManager(adapter, () => {}, {
    grantCrossHostThreadReads: grant,
    activateCrossHostThreadReads:
      vi.fn<NonNullable<ThreadSessionManagerOptions["activateCrossHostThreadReads"]>>(),
    revokeCrossHostThreadReads: vi.fn<
      NonNullable<ThreadSessionManagerOptions["revokeCrossHostThreadReads"]>
    >(async () => {}),
  });
  await manager.startThread({
    threadId: THREAD_ID,
    agentKind: AGENT_KIND,
    projectLocation: PROJECT_LOCATION,
    config: { model: "fixture" },
    prompt: "look",
    initialSize: INITIAL_SIZE,
    presentationMode: "gui",
    trustedUserPrompt: true,
    segments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
  });
  const server = factory.mock.calls[0]![0].mcpServers?.find((item) => item.id === "app-controls");
  expect(server?.transport.type).toBe("http");
  expect(
    server?.transport.type === "http" && decodeThreadIdentity(server.transport.url).pooled,
  ).toBe(true);
  expect(grant).toHaveBeenCalledOnce();
});

it.each(["fresh", "resume"] as const)(
  "activates a %s GUI grant only after provider admission",
  async (kind) => {
    vi.stubEnv("PORACODE_APP_CONTROLS_MCP_URL", "http://127.0.0.1:12345/mcp");
    vi.stubEnv("PORACODE_APP_CONTROLS_MCP_TOKEN", "fixture-token");
    const gui = createStructuredSession();
    const completion = deferred();
    gui.startTurn.mockImplementation(() => completion.promise);
    const { adapter } = createAdapter(gui);
    const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
      async () => {},
    );
    const activate =
      vi.fn<NonNullable<ThreadSessionManagerOptions["activateCrossHostThreadReads"]>>();
    const revoke = vi.fn<NonNullable<ThreadSessionManagerOptions["revokeCrossHostThreadReads"]>>(
      async () => {},
    );
    const manager = createManager(adapter, () => {}, {
      grantCrossHostThreadReads: grant,
      activateCrossHostThreadReads: activate,
      revokeCrossHostThreadReads: revoke,
    });
    await manager.startThread({
      threadId: THREAD_ID,
      agentKind: AGENT_KIND,
      projectLocation: PROJECT_LOCATION,
      config: { model: "fixture" },
      prompt: "look",
      initialSize: INITIAL_SIZE,
      presentationMode: "gui",
      trustedUserPrompt: true,
      segments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
      ...(kind === "resume" ? { sessionRef: OWNED_REF } : {}),
    });
    expect(grant).toHaveBeenCalledOnce();
    expect(activate).not.toHaveBeenCalled();
    gui.startTurn.mock.calls[0]?.[3]?.onPromptSubmitted?.();
    expect(activate).toHaveBeenCalledExactlyOnceWith(THREAD_ID, grant.mock.calls[0]![3]);
    completion.resolve();
  },
);

it("does not deliver a GUI prompt when its session stops during staging", async () => {
  vi.stubEnv("PORACODE_APP_CONTROLS_MCP_URL", "http://127.0.0.1:12345/mcp");
  vi.stubEnv("PORACODE_APP_CONTROLS_MCP_TOKEN", "fixture-token");
  const gui = createStructuredSession();
  const { adapter } = createAdapter(gui);
  const confirmation = deferred();
  const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
    () => confirmation.promise,
  );
  const activate =
    vi.fn<NonNullable<ThreadSessionManagerOptions["activateCrossHostThreadReads"]>>();
  const revoke = vi.fn<NonNullable<ThreadSessionManagerOptions["revokeCrossHostThreadReads"]>>(
    async () => {},
  );
  const manager = createManager(adapter, () => {}, {
    grantCrossHostThreadReads: grant,
    activateCrossHostThreadReads: activate,
    revokeCrossHostThreadReads: revoke,
  });
  const starting = manager.startThread({
    threadId: THREAD_ID,
    agentKind: AGENT_KIND,
    projectLocation: PROJECT_LOCATION,
    config: { model: "fixture" },
    prompt: "look",
    initialSize: INITIAL_SIZE,
    presentationMode: "gui",
    trustedUserPrompt: true,
    segments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
  });
  await vi.waitFor(() => expect(grant).toHaveBeenCalledOnce());
  await manager.interruptThread({ threadId: THREAD_ID });
  confirmation.resolve();
  await starting;
  expect(gui.startTurn).not.toHaveBeenCalled();
  expect(activate).not.toHaveBeenCalled();
  expect(revoke).toHaveBeenCalledExactlyOnceWith(THREAD_ID, grant.mock.calls[0]![3]);
});

it.each(["before readiness", "during staging"] as const)(
  "does not deliver a deferred terminal prompt after Stop %s",
  async (stopAt) => {
    vi.stubEnv("PORACODE_APP_CONTROLS_MCP_URL", "http://127.0.0.1:12345/mcp");
    vi.stubEnv("PORACODE_APP_CONTROLS_MCP_TOKEN", "fixture-token");
    const gui = createStructuredSession();
    const { adapter } = createAdapter(gui);
    adapter.capabilities = { ...adapter.capabilities, presentationModes: ["gui", "terminal"] };
    adapter.resolveLaunchCapabilities = ({ presentationMode }) =>
      presentationMode === "terminal"
        ? { ...adapter.capabilities, presentationMode, liveInputMode: "terminal" }
        : adapter.capabilities;
    adapter.buildLaunchArgv = () => ({ binary: "fixture-agent", args: [] });
    adapter.shouldDeferPromptToTerminal = () => true;
    adapter.isReadyForInitialPrompt = (text) => text.includes("ready");
    let onData: ((text: string) => void) | undefined;
    const write = vi.fn<(text: string) => void>();
    vi.mocked(spawn).mockReturnValueOnce({
      pid: 123,
      kill() {},
      onData(listener: (text: string) => void) {
        onData = listener;
        return { dispose() {} };
      },
      onExit() {
        return { dispose() {} };
      },
      write,
    } as unknown as ReturnType<typeof spawn>);
    const confirmation = deferred();
    const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
      () => confirmation.promise,
    );
    const activate =
      vi.fn<NonNullable<ThreadSessionManagerOptions["activateCrossHostThreadReads"]>>();
    const revoke = vi.fn<NonNullable<ThreadSessionManagerOptions["revokeCrossHostThreadReads"]>>(
      async () => {},
    );
    const manager = createManager(adapter, () => {}, {
      grantCrossHostThreadReads: grant,
      activateCrossHostThreadReads: activate,
      revokeCrossHostThreadReads: revoke,
    });
    await manager.startThread({
      threadId: THREAD_ID,
      agentKind: AGENT_KIND,
      projectLocation: PROJECT_LOCATION,
      config: { model: "fixture" },
      prompt: "look",
      initialSize: INITIAL_SIZE,
      presentationMode: "terminal",
      trustedUserPrompt: true,
      segments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
    });
    if (stopAt === "before readiness") await manager.interruptThread({ threadId: THREAD_ID });
    onData?.("ready");
    const expectedCalls = stopAt === "during staging" ? 1 : 0;
    await vi.waitFor(() => expect(grant).toHaveBeenCalledTimes(expectedCalls));
    if (stopAt === "during staging") await manager.interruptThread({ threadId: THREAD_ID });
    confirmation.resolve();
    await flushRuntimeEvents();
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(expectedCalls));
    expect(revoke.mock.calls).toEqual(expectedCalls ? [[THREAD_ID, grant.mock.calls[0]![3]]] : []);
    expect(write).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
  },
);

it("does not deliver a staged native steer after Stop", async () => {
  vi.stubEnv("PORACODE_APP_CONTROLS_MCP_URL", "http://127.0.0.1:12345/mcp");
  vi.stubEnv("PORACODE_APP_CONTROLS_MCP_TOKEN", "fixture-token");
  const gui = createStructuredSession();
  const steerTurn = vi.fn<NonNullable<StructuredSessionHandle["steerTurn"]>>(async () => {});
  const { adapter } = createAdapter({ ...gui, steerTurn });
  const confirmation = deferred();
  const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
    () => confirmation.promise,
  );
  const activate =
    vi.fn<NonNullable<ThreadSessionManagerOptions["activateCrossHostThreadReads"]>>();
  const revoke = vi.fn<NonNullable<ThreadSessionManagerOptions["revokeCrossHostThreadReads"]>>(
    async () => {},
  );
  const manager = createManager(adapter, () => {}, {
    grantCrossHostThreadReads: grant,
    activateCrossHostThreadReads: activate,
    revokeCrossHostThreadReads: revoke,
  });
  await manager.startThread({
    threadId: THREAD_ID,
    agentKind: AGENT_KIND,
    projectLocation: PROJECT_LOCATION,
    config: { model: "fixture" },
    prompt: "",
    initialSize: INITIAL_SIZE,
    presentationMode: "gui",
  });
  manager.sessions.get(THREAD_ID)!.status = "working";
  const pending = manager.sendThreadInput(
    {
      threadId: THREAD_ID,
      prompt: "look",
      config: { model: "fixture" },
      segments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
    },
    true,
  );
  await vi.waitFor(() => expect(grant).toHaveBeenCalledOnce());
  await manager.interruptThread({ threadId: THREAD_ID });
  confirmation.resolve();
  await expect(pending).rejects.toThrow("Thread was stopped before the steer was delivered.");
  expect(steerTurn).not.toHaveBeenCalled();
  expect(activate).not.toHaveBeenCalled();
  expect(revoke).toHaveBeenCalledExactlyOnceWith(THREAD_ID, grant.mock.calls[0]![3]);
});

it("reserves direct input until a staged grant reaches the provider, not turn completion", async () => {
  vi.stubEnv("PORACODE_APP_CONTROLS_MCP_URL", "http://127.0.0.1:12345/mcp");
  vi.stubEnv("PORACODE_APP_CONTROLS_MCP_TOKEN", "fixture-token");
  const gui = createStructuredSession();
  const completion = deferred();
  gui.startTurn.mockImplementation(() => completion.promise);
  const { adapter } = createAdapter(gui);
  const confirmation = deferred();
  const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
    () => confirmation.promise,
  );
  const manager = createManager(adapter, () => {}, {
    grantCrossHostThreadReads: grant,
    activateCrossHostThreadReads:
      vi.fn<NonNullable<ThreadSessionManagerOptions["activateCrossHostThreadReads"]>>(),
    revokeCrossHostThreadReads: async () => {},
  });
  await manager.startThread({
    threadId: THREAD_ID,
    agentKind: AGENT_KIND,
    projectLocation: PROJECT_LOCATION,
    config: { model: "fixture" },
    prompt: "",
    initialSize: INITIAL_SIZE,
    presentationMode: "gui",
  });
  const first = manager.sendThreadInput(
    {
      threadId: THREAD_ID,
      prompt: "first",
      config: { model: "fixture" },
      segments: [
        { kind: "text", content: "first " },
        { kind: "thread", threadId: foreignThreadReference(), title: "Source" },
      ],
    },
    true,
  );
  await vi.waitFor(() => expect(grant).toHaveBeenCalledOnce());
  let secondSettled = false;
  const second = manager
    .sendThreadInput({ threadId: THREAD_ID, prompt: "second", config: { model: "fixture" } }, true)
    .then(() => {
      secondSettled = true;
    });
  await Promise.resolve();
  expect(gui.startTurn).not.toHaveBeenCalled();
  expect(secondSettled).toBe(false);
  confirmation.resolve();
  await vi.waitFor(() => expect(gui.startTurn).toHaveBeenCalledOnce());
  gui.startTurn.mock.calls[0]?.[3]?.onPromptSubmitted?.();
  await first;
  await second;
  expect(gui.startTurn).toHaveBeenCalledOnce();
  expect(gui.startTurn.mock.calls[0]![0]).toContain("first");
  expect(manager.sessions.get(THREAD_ID)?.pendingSteer?.prompt).toContain("second");
  completion.resolve();
});

it.each(["initial", "steer"] as const)(
  "prevents Send overtaking %s provider admission",
  async (path) => {
    vi.stubEnv("PORACODE_APP_CONTROLS_MCP_URL", "http://127.0.0.1:12345/mcp");
    vi.stubEnv("PORACODE_APP_CONTROLS_MCP_TOKEN", "fixture-token");
    const gui = createStructuredSession();
    const completion = deferred();
    let submit: (() => void) | undefined;
    if (path === "initial")
      gui.startTurn.mockImplementation((_prompt, _config, _segments, options) => {
        submit = options?.onPromptSubmitted;
        return completion.promise;
      });
    const steerTurn = vi.fn<NonNullable<StructuredSessionHandle["steerTurn"]>>(async () => {});
    if (path === "steer")
      steerTurn.mockImplementationOnce((_prompt, _config, _segments, options) => {
        submit = options?.onPromptSubmitted;
        return completion.promise;
      });
    const { adapter } = createAdapter({ ...gui, steerTurn });
    const confirmation = deferred();
    const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
      () => confirmation.promise,
    );
    const manager = createManager(adapter, () => {}, {
      grantCrossHostThreadReads: grant,
      activateCrossHostThreadReads: () => {},
      revokeCrossHostThreadReads: async () => {},
    });
    const base = {
      threadId: THREAD_ID,
      agentKind: AGENT_KIND,
      projectLocation: PROJECT_LOCATION,
      config: { model: "fixture" },
      initialSize: INITIAL_SIZE,
      presentationMode: "gui" as const,
    };
    const mention = {
      prompt: "first",
      segments: [
        { kind: "text" as const, content: "first " },
        { kind: "thread" as const, threadId: foreignThreadReference(), title: "Source" },
      ],
    };
    let first: Promise<unknown>;
    if (path === "initial")
      first = manager.startThread({ ...base, ...mention, trustedUserPrompt: true });
    else {
      await manager.startThread({ ...base, prompt: "" });
      manager.sessions.get(THREAD_ID)!.status = "working";
      first = manager.setPendingSteer(
        { threadId: THREAD_ID, config: base.config, ...mention },
        { trustedUserPrompt: true },
      );
    }
    await vi.waitFor(() => expect(grant).toHaveBeenCalledOnce());
    const second = manager.sendThreadInput(
      { threadId: THREAD_ID, prompt: "second", config: base.config },
      true,
    );
    await flushRuntimeEvents();
    expect(steerTurn).not.toHaveBeenCalled();
    confirmation.resolve();
    await vi.waitFor(() => expect(submit).toBeDefined());
    await flushRuntimeEvents();
    expect(steerTurn).toHaveBeenCalledTimes(path === "steer" ? 1 : 0);
    submit?.();
    await Promise.all([first, second]);
    expect(steerTurn).toHaveBeenCalledTimes(path === "steer" ? 2 : 1);
    completion.resolve();
  },
);

it("does not steer after Stop during skill preparation", async () => {
  const gui = createStructuredSession();
  const steerTurn = vi.fn<NonNullable<StructuredSessionHandle["steerTurn"]>>(async () => {});
  const { adapter } = createAdapter({ ...gui, steerTurn, interruptTurn: async () => {} });
  const preparing = deferred();
  const resume = deferred();
  const manager = createManager(adapter, () => {}, {
    buildSkillTurnInjection: async () => {
      preparing.resolve();
      await resume.promise;
      return "skill";
    },
  });
  await manager.startThread({
    threadId: THREAD_ID,
    agentKind: AGENT_KIND,
    projectLocation: PROJECT_LOCATION,
    config: { model: "fixture" },
    initialSize: INITIAL_SIZE,
    presentationMode: "gui",
    prompt: "",
  });
  manager.sessions.get(THREAD_ID)!.status = "working";
  const send = manager.setPendingSteer(
    {
      threadId: THREAD_ID,
      config: { model: "fixture" },
      prompt: "follow up",
      segments: [
        {
          kind: "skill",
          name: "fixture",
          path: "/fixture/SKILL.md",
          invocation: "$fixture",
          provider: "fixture",
          scope: "global",
        },
      ],
    },
    { trustedUserPrompt: true },
  );
  await preparing.promise;
  await manager.interruptThread({ threadId: THREAD_ID });
  resume.resolve();
  await expect(send).rejects.toThrow("Thread was stopped before the steer was delivered.");
  expect(steerTurn).not.toHaveBeenCalled();
});

it.each(["partial text", "\r"])(
  "fences a deferred terminal prompt when Stop follows %s",
  async (stopAfter) => {
    vi.stubEnv("PORACODE_APP_CONTROLS_MCP_URL", "http://127.0.0.1:12345/mcp");
    vi.stubEnv("PORACODE_APP_CONTROLS_MCP_TOKEN", "fixture-token");
    const { adapter } = createAdapter(createStructuredSession());
    adapter.capabilities = { ...adapter.capabilities, presentationModes: ["gui", "terminal"] };
    adapter.resolveLaunchCapabilities = ({ presentationMode }) =>
      presentationMode === "terminal"
        ? { ...adapter.capabilities, presentationMode, liveInputMode: "terminal" }
        : adapter.capabilities;
    adapter.buildLaunchArgv = () => ({ binary: "fixture-agent", args: [] });
    adapter.shouldDeferPromptToTerminal = () => true;
    adapter.isReadyForInitialPrompt = (text) => text.includes("ready");
    adapter.buildDirectInput = () => ["partial text", "\r"];
    let onData: ((text: string) => void) | undefined;
    let stop: Promise<void> | undefined;
    const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
      async () => {},
    );
    const activate =
      vi.fn<NonNullable<ThreadSessionManagerOptions["activateCrossHostThreadReads"]>>();
    const revoke = vi.fn<NonNullable<ThreadSessionManagerOptions["revokeCrossHostThreadReads"]>>(
      async () => {},
    );
    const manager = createManager(adapter, () => {}, {
      grantCrossHostThreadReads: grant,
      activateCrossHostThreadReads: activate,
      revokeCrossHostThreadReads: revoke,
    });
    const write = vi.fn<(text: string) => void>((text) => {
      if (text === stopAfter) stop = manager.interruptThread({ threadId: THREAD_ID });
    });
    vi.mocked(spawn).mockReturnValueOnce({
      pid: 123,
      kill() {},
      onData(listener: (text: string) => void) {
        onData = listener;
        return { dispose() {} };
      },
      onExit() {
        return { dispose() {} };
      },
      write,
    } as unknown as ReturnType<typeof spawn>);
    await manager.startThread({
      threadId: THREAD_ID,
      agentKind: AGENT_KIND,
      projectLocation: PROJECT_LOCATION,
      config: { model: "fixture" },
      prompt: "look",
      initialSize: INITIAL_SIZE,
      presentationMode: "terminal",
      trustedUserPrompt: true,
      segments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
    });
    onData?.("ready");
    const stoppedBeforeEnter = stopAfter === "partial text";
    await vi.waitFor(() => expect(stoppedBeforeEnter ? revoke : activate).toHaveBeenCalledOnce());
    await stop;
    expect(write.mock.calls).toEqual(
      stoppedBeforeEnter ? [["partial text"]] : [["partial text"], ["\r"]],
    );
    expect(activate.mock.calls).toEqual(
      stoppedBeforeEnter ? [] : [[THREAD_ID, grant.mock.calls[0]![3]]],
    );
    expect(revoke.mock.calls).toEqual(
      stoppedBeforeEnter ? [[THREAD_ID, grant.mock.calls[0]![3]]] : [],
    );
  },
);

it("revokes a GUI grant when admission arrives after Stop", async () => {
  vi.stubEnv("PORACODE_APP_CONTROLS_MCP_URL", "http://127.0.0.1:12345/mcp");
  vi.stubEnv("PORACODE_APP_CONTROLS_MCP_TOKEN", "fixture-token");
  const gui = createStructuredSession();
  const completion = deferred();
  gui.startTurn.mockImplementation(() => completion.promise);
  const { adapter } = createAdapter(gui);
  const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
    async () => {},
  );
  const activate =
    vi.fn<NonNullable<ThreadSessionManagerOptions["activateCrossHostThreadReads"]>>();
  const revoke = vi.fn<NonNullable<ThreadSessionManagerOptions["revokeCrossHostThreadReads"]>>(
    async () => {},
  );
  const manager = createManager(adapter, () => {}, {
    grantCrossHostThreadReads: grant,
    activateCrossHostThreadReads: activate,
    revokeCrossHostThreadReads: revoke,
  });
  await manager.startThread({
    threadId: THREAD_ID,
    agentKind: AGENT_KIND,
    projectLocation: PROJECT_LOCATION,
    config: { model: "fixture" },
    prompt: "look",
    initialSize: INITIAL_SIZE,
    presentationMode: "gui",
    trustedUserPrompt: true,
    segments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
  });
  await manager.interruptThread({ threadId: THREAD_ID });
  gui.startTurn.mock.calls[0]?.[3]?.onPromptSubmitted?.();
  completion.resolve();
  await Promise.resolve();
  expect(activate).not.toHaveBeenCalled();
  expect(revoke).toHaveBeenCalledExactlyOnceWith(THREAD_ID, grant.mock.calls[0]![3]);
});

it("does not activate a GUI grant when a provider resolves without submission", async () => {
  vi.stubEnv("PORACODE_APP_CONTROLS_MCP_URL", "http://127.0.0.1:12345/mcp");
  vi.stubEnv("PORACODE_APP_CONTROLS_MCP_TOKEN", "fixture-token");
  const gui = createStructuredSession();
  gui.startTurn.mockImplementation(async () => undefined);
  const { adapter } = createAdapter(gui);
  const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
    async () => {},
  );
  const activate =
    vi.fn<NonNullable<ThreadSessionManagerOptions["activateCrossHostThreadReads"]>>();
  const revoke = vi.fn<NonNullable<ThreadSessionManagerOptions["revokeCrossHostThreadReads"]>>(
    async () => {},
  );
  const manager = createManager(adapter, () => {}, {
    grantCrossHostThreadReads: grant,
    activateCrossHostThreadReads: activate,
    revokeCrossHostThreadReads: revoke,
  });
  await manager.startThread({
    threadId: THREAD_ID,
    agentKind: AGENT_KIND,
    projectLocation: PROJECT_LOCATION,
    config: { model: "fixture" },
    prompt: "look",
    initialSize: INITIAL_SIZE,
    presentationMode: "gui",
    trustedUserPrompt: true,
    segments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
  });
  await Promise.resolve();
  expect(activate).not.toHaveBeenCalled();
  await manager.interruptThread({ threadId: THREAD_ID });
  expect(revoke).toHaveBeenCalledExactlyOnceWith(THREAD_ID, grant.mock.calls[0]![3]);
});

it("keeps a direct Send accepted when Stop immediately follows provider admission", async () => {
  vi.stubEnv("PORACODE_APP_CONTROLS_MCP_URL", "http://127.0.0.1:12345/mcp");
  vi.stubEnv("PORACODE_APP_CONTROLS_MCP_TOKEN", "fixture-token");
  const gui = createStructuredSession();
  const completion = deferred();
  const { adapter } = createAdapter(gui);
  const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
    async () => {},
  );
  const activate =
    vi.fn<NonNullable<ThreadSessionManagerOptions["activateCrossHostThreadReads"]>>();
  const revoke = vi.fn<NonNullable<ThreadSessionManagerOptions["revokeCrossHostThreadReads"]>>(
    async () => {},
  );
  const manager = createManager(adapter, () => {}, {
    grantCrossHostThreadReads: grant,
    activateCrossHostThreadReads: activate,
    revokeCrossHostThreadReads: revoke,
  });
  await manager.startThread({
    threadId: THREAD_ID,
    agentKind: AGENT_KIND,
    projectLocation: PROJECT_LOCATION,
    config: { model: "fixture" },
    prompt: "",
    initialSize: INITIAL_SIZE,
    presentationMode: "gui",
  });
  let stop: Promise<void> | undefined;
  gui.startTurn.mockImplementation((_prompt, _config, _segments, options) => {
    options?.onPromptSubmitted?.();
    stop = manager.interruptThread({ threadId: THREAD_ID });
    return completion.promise;
  });
  await expect(
    manager.sendThreadInput(
      {
        threadId: THREAD_ID,
        prompt: "look",
        config: { model: "fixture" },
        segments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
      },
      true,
    ),
  ).resolves.toBeUndefined();
  await stop;
  expect(activate).toHaveBeenCalledExactlyOnceWith(THREAD_ID, grant.mock.calls[0]![3]);
  expect(revoke).not.toHaveBeenCalled();
  completion.resolve();
});

it("pins the terminal launch view and submits its deferred prompt exactly once", async () => {
  const gui = createStructuredSession();
  const { adapter } = createAdapter(gui);
  adapter.capabilities = { ...adapter.capabilities, presentationModes: ["gui", "terminal"] };
  adapter.resolveLaunchCapabilities = ({ presentationMode }) =>
    presentationMode === "terminal"
      ? { ...adapter.capabilities, presentationMode, liveInputMode: "terminal" }
      : adapter.capabilities;
  adapter.buildLaunchArgv = () => ({ binary: "fixture-agent", args: [] });
  adapter.shouldDeferPromptToTerminal = () => true;
  adapter.isReadyForInitialPrompt = (text) => text.includes("ready");
  adapter.buildDirectInput = (text) => [text, "\r"];
  let onData: ((text: string) => void) | undefined;
  const write = vi.fn<(text: string) => void>();
  const onExit = vi.fn<() => { dispose(): void }>(() => ({ dispose() {} }));
  vi.mocked(spawn).mockReturnValueOnce({
    pid: 123,
    kill() {},
    onData(listener: (text: string) => void) {
      onData = listener;
      return { dispose() {} };
    },
    onExit,
    write,
  } as unknown as ReturnType<typeof spawn>);
  const manager = createManager(adapter, () => {});
  await manager.startThread({
    threadId: THREAD_ID,
    agentKind: AGENT_KIND,
    projectLocation: PROJECT_LOCATION,
    config: { model: "fixture" },
    prompt: "initial terminal prompt",
    initialSize: INITIAL_SIZE,
    presentationMode: "terminal",
  });
  expect(onData).toBeDefined();
  onData?.("ready");
  onData?.("ready");
  await waitFor(
    () => write.mock.calls.flat().includes("initial terminal prompt"),
    "terminal prompt",
  );
  expect(write.mock.calls.flat().filter((text) => text === "initial terminal prompt")).toHaveLength(
    1,
  );
  expect(gui.startTurn).not.toHaveBeenCalled();
});

function runtimeEvents(events: SupervisorEvent[]): unknown[] {
  return events.flatMap((event) =>
    event.type === "thread-runtime-event"
      ? [event.event]
      : event.type === "thread-runtime-events"
        ? event.events
        : event.type === "thread-runtime-events-multi"
          ? event.batches.flatMap((batch) => batch.events)
          : [],
  );
}

function userMessageItemIds(events: SupervisorEvent[]): string[] {
  return runtimeEvents(events)
    .filter(
      (event) =>
        (event as { type: string; itemType?: string }).type === "item.started" &&
        (event as { itemType?: string }).itemType === "user_message",
    )
    .map((event) => (event as { itemId: string }).itemId);
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function startResumedThread(
  manager: ThreadSessionManager,
  input: {
    prompt: string;
    segments?: PromptSegment[];
    userMessageItemId?: string;
  },
): Promise<unknown> {
  return manager.startThread({
    threadId: THREAD_ID,
    projectLocation: PROJECT_LOCATION,
    agentKind: AGENT_KIND,
    config: { model: `${AGENT_KIND}/model` },
    prompt: input.prompt,
    ...(input.segments ? { segments: input.segments } : {}),
    sessionRef: { ...OWNED_REF },
    initialSize: INITIAL_SIZE,
    presentationMode: "gui",
    ...(input.userMessageItemId ? { userMessageItemId: input.userMessageItemId } : {}),
  });
}

describe("native plugin metadata demand", () => {
  it.each([false, true])(
    "retains per-thread tool choices on launch, follow-up and live refresh (resume: %s)",
    async (resume) => {
      const structured = createStructuredSession();
      const { adapter, createStructuredSession: factory } = createAdapter(structured);
      const contributions = vi.fn<
        NonNullable<ThreadSessionManagerOptions["resolvePluginLaunchContributions"]>
      >(async () => ({
        mcpServers: [],
        builtInMcpServerIds: ["browser"],
        nativePlugins: [],
      }));
      const policy = vi.fn<NonNullable<ThreadSessionManagerOptions["filterPluginSkillSegments"]>>(
        async ({ segments }) => segments,
      );
      const manager = createManager(adapter, () => {}, {
        resolvePluginLaunchContributions: contributions,
        filterPluginSkillSegments: policy,
      });
      const config = {
        model: "fixture-model",
        pluginOverrides: { github: true },
        mcpServerOverrides: { custom: true },
      };
      const segments: PromptSegment[] = [
        {
          kind: "skill",
          name: "fixture",
          path: "/fixture/SKILL.md",
          invocation: "$fixture",
          provider: "fixture",
          scope: "global",
        },
      ];
      await manager.startThread({
        threadId: THREAD_ID,
        projectLocation: PROJECT_LOCATION,
        agentKind: AGENT_KIND,
        config,
        prompt: "$fixture",
        segments,
        initialSize: INITIAL_SIZE,
        presentationMode: "gui",
        disabledBuiltInMcpServerIds: ["browser"],
        ...(resume ? { sessionRef: { ...OWNED_REF } } : {}),
      });
      expect(contributions).toHaveBeenCalledWith(PROJECT_LOCATION, AGENT_KIND, {
        includeExternalServers: true,
        pluginOverrides: config.pluginOverrides,
      });
      expect(policy).toHaveBeenCalledWith(
        expect.objectContaining({ pluginOverrides: config.pluginOverrides }),
      );
      manager.sessions.get(THREAD_ID)!.status = "idle";
      await manager.sendThreadInput({
        threadId: THREAD_ID,
        prompt: "$fixture again",
        segments,
        config: { model: "fixture-model" },
      });
      await vi.waitFor(() => expect(structured.startTurn).toHaveBeenCalledTimes(2));
      const retained = manager.sessions.get(THREAD_ID)!.config;
      expect(retained).toMatchObject(config);
      const resolve = factory.mock.calls[0]![0].resolveMcpServersForTurn!;
      const servers = await resolve(retained, () => true);
      expect(contributions).toHaveBeenLastCalledWith(PROJECT_LOCATION, AGENT_KIND, {
        includeExternalServers: false,
        pluginOverrides: config.pluginOverrides,
      });
      expect(servers.some((server) => server.id === "browser")).toBe(false);
    },
  );
  it("applies project plugin switches beneath thread choices on launch, follow-up and refresh", async () => {
    const structured = createStructuredSession();
    const { adapter, createStructuredSession: factory } = createAdapter(structured);
    const contributions = vi.fn<
      NonNullable<ThreadSessionManagerOptions["resolvePluginLaunchContributions"]>
    >(async () => ({ mcpServers: [], builtInMcpServerIds: [], nativePlugins: [] }));
    const policy = vi.fn<NonNullable<ThreadSessionManagerOptions["filterPluginSkillSegments"]>>(
      async ({ segments }) => segments,
    );
    const manager = createManager(adapter, () => {}, {
      resolvePluginLaunchContributions: contributions,
      filterPluginSkillSegments: policy,
    });
    const segments: PromptSegment[] = [
      {
        kind: "skill",
        name: "fixture",
        path: "/fixture/SKILL.md",
        invocation: "$fixture",
        provider: "fixture",
        scope: "global",
      },
    ];
    const effective = { sentry: true, github: true };
    await manager.startThread({
      threadId: THREAD_ID,
      projectLocation: PROJECT_LOCATION,
      agentKind: AGENT_KIND,
      config: { model: "fixture-model", pluginOverrides: { github: true } },
      prompt: "$fixture",
      segments,
      initialSize: INITIAL_SIZE,
      presentationMode: "gui",
      projectPluginOverrides: { sentry: true, github: false },
    });
    expect(contributions).toHaveBeenCalledWith(PROJECT_LOCATION, AGENT_KIND, {
      includeExternalServers: true,
      pluginOverrides: effective,
    });
    expect(policy).toHaveBeenCalledWith(expect.objectContaining({ pluginOverrides: effective }));

    manager.sessions.get(THREAD_ID)!.status = "idle";
    policy.mockClear();
    await manager.sendThreadInput({
      threadId: THREAD_ID,
      prompt: "$fixture again",
      segments,
      config: { model: "fixture-model" },
    });
    await vi.waitFor(() => expect(structured.startTurn).toHaveBeenCalledTimes(2));
    expect(policy).toHaveBeenCalledWith(expect.objectContaining({ pluginOverrides: effective }));
    // The project layer stays out of the thread's own persisted choices.
    expect(manager.sessions.get(THREAD_ID)!.config.pluginOverrides).toEqual({ github: true });

    const resolve = factory.mock.calls[0]![0].resolveMcpServersForTurn!;
    await resolve(manager.sessions.get(THREAD_ID)!.config, () => true);
    expect(contributions).toHaveBeenLastCalledWith(PROJECT_LOCATION, AGENT_KIND, {
      includeExternalServers: false,
      pluginOverrides: effective,
    });
  });
  it("starts and submits plain text without waiting for native plugin inventory", async () => {
    const structured = createStructuredSession();
    const { adapter } = createAdapter(structured);
    const inventory = vi.fn<NonNullable<AgentAdapter["listNativePlugins"]>>(
      () => new Promise(() => {}),
    );
    adapter.listNativePlugins = inventory;
    const contributions = vi.fn<
      NonNullable<ThreadSessionManagerOptions["resolvePluginLaunchContributions"]>
    >(async (_location, _kind, selection) => ({
      mcpServers: [],
      builtInMcpServerIds: [],
      nativePlugins: selection?.nativePluginAdapter
        ? [...(await selection.nativePluginAdapter.listNativePlugins!({ envKind: "posix" }))]
        : [],
    }));
    const manager = createManager(adapter, () => {}, {
      resolvePluginLaunchContributions: contributions,
    });
    await manager.startThread({
      threadId: THREAD_ID,
      projectLocation: PROJECT_LOCATION,
      agentKind: AGENT_KIND,
      config: { model: "fixture-model" },
      prompt: "Reply OK",
      initialSize: INITIAL_SIZE,
      presentationMode: "gui",
    });
    expect(structured.startTurn).toHaveBeenCalledOnce();
    manager.sessions.get(THREAD_ID)!.status = "idle";
    await manager.sendThreadInput({
      threadId: THREAD_ID,
      prompt: "Reply OK again",
      config: { model: "fixture-model" },
    });
    await vi.waitFor(() => expect(structured.startTurn).toHaveBeenCalledTimes(2));
    expect(contributions).toHaveBeenCalledWith(PROJECT_LOCATION, AGENT_KIND, {
      includeExternalServers: true,
    });
    expect(inventory).not.toHaveBeenCalled();
  });

  it.each(["start", "followup", "restart"] as const)(
    "provides native plugin metadata for an explicit plugin skill on %s",
    async (phase) => {
      const structured = createStructuredSession();
      const { adapter, createStructuredSession: factory } = createAdapter(structured);
      const nativePlugins = [{ name: "fixture-plugin", root: "/profile/plugins/fixture-plugin" }];
      const inventory = vi.fn<NonNullable<AgentAdapter["listNativePlugins"]>>(
        async () => nativePlugins,
      );
      adapter.listNativePlugins = inventory;
      const replacementInventory = vi.fn<NonNullable<AgentAdapter["listNativePlugins"]>>(
        async () => [{ name: "fixture-plugin", root: "/other-profile/plugins/fixture-plugin" }],
      );
      const replacementAdapter = {
        ...adapter,
        listNativePlugins: replacementInventory,
      };
      const contributions = vi.fn<
        NonNullable<ThreadSessionManagerOptions["resolvePluginLaunchContributions"]>
      >(async (_location, _kind, selection) => ({
        mcpServers: [],
        builtInMcpServerIds: [],
        nativePlugins: selection?.nativePluginAdapter
          ? [...(await selection.nativePluginAdapter.listNativePlugins!({ envKind: "posix" }))]
          : [],
      }));
      const policy = vi.fn<NonNullable<ThreadSessionManagerOptions["filterPluginSkillSegments"]>>(
        async ({ segments }) => segments,
      );
      const injection = vi.fn<NonNullable<ThreadSessionManagerOptions["buildSkillTurnInjection"]>>(
        async () => undefined,
      );
      const manager = createManager(adapter, () => {}, {
        resolvePluginLaunchContributions: contributions,
        filterPluginSkillSegments: policy,
        buildSkillTurnInjection: injection,
      });
      const segments: PromptSegment[] = [
        {
          kind: "skill",
          name: "fixture-skill",
          path: "/fixture-plugin/skills/fixture-skill/SKILL.md",
          invocation: "$fixture-skill",
          provider: "fixture",
          scope: "global",
          pluginId: "fixture-plugin",
        },
      ];
      if (phase === "start") {
        await startResumedThread(manager, { prompt: "$fixture-skill", segments });
      } else {
        await startResumedThread(manager, { prompt: "" });
        (manager as unknown as { options: ThreadSessionManagerOptions }).options.adapters.set(
          AGENT_KIND,
          replacementAdapter,
        );
        if (phase === "restart") manager.sessions.get(THREAD_ID)!.status = "inactive";
        await manager.sendThreadInput({
          threadId: THREAD_ID,
          prompt: "$fixture-skill",
          segments,
          config: { model: "fixture-model" },
        });
      }
      await vi.waitFor(() => expect(structured.startTurn).toHaveBeenCalledOnce());
      expect(contributions).toHaveBeenLastCalledWith(PROJECT_LOCATION, AGENT_KIND, {
        includeExternalServers: phase === "start",
        nativePluginAdapter: adapter,
      });
      expect(policy).toHaveBeenCalledWith(
        expect.objectContaining({
          agentKind: AGENT_KIND,
          projectLocation: PROJECT_LOCATION,
          nativePlugins,
          segments,
        }),
      );
      expect(injection).toHaveBeenCalledWith(expect.objectContaining({ nativePlugins, segments }));
      expect(manager.sessions.get(THREAD_ID)?.nativePlugins).toEqual(nativePlugins);
      expect(inventory).toHaveBeenCalledOnce();
      expect(replacementInventory).not.toHaveBeenCalled();
      expect(factory).toHaveBeenCalledTimes(phase === "restart" ? 2 : 1);
    },
  );
});

describe("forwarded child request resolution", () => {
  it("awaits child resolution, propagates rejection, and falls through only for unhandled requests", async () => {
    const parentResolve = vi.fn<NonNullable<StructuredSessionHandle["resolveServerRequest"]>>(
      async () => undefined,
    );
    const { adapter } = createAdapter({
      ...createStructuredSession(),
      resolveServerRequest: parentResolve,
    });
    const resolveChildRequest =
      vi.fn<NonNullable<ThreadSessionManagerOptions["crossagentMcp"]>["resolveChildRequest"]>();
    const manager = createManager(adapter, () => {}, {
      crossagentMcp: {
        register: () => undefined,
        registerProviderSession: () => undefined,
        unregister: () => {},
        interrupt: async () => {},
        cancelAll: () => {},
        resolveChildRequest,
      },
    });
    await manager.startThread({
      threadId: THREAD_ID,
      projectLocation: PROJECT_LOCATION,
      agentKind: AGENT_KIND,
      config: { model: "fixture-model" },
      prompt: "",
      initialSize: INITIAL_SIZE,
      presentationMode: "gui",
    });
    const request = {
      threadId: THREAD_ID,
      requestId: "child::permission",
      method: "requestPermission",
      response: { optionId: "always" },
    };
    const child = deferred<boolean>();
    resolveChildRequest.mockReturnValueOnce(child.promise);
    const settled = vi.fn<() => void>();
    const pending = manager.resolveThreadServerRequest(request);
    void pending.then(settled, settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    expect(parentResolve).not.toHaveBeenCalled();
    child.reject(new Error("Unavailable persistent approval"));
    await expect(pending).rejects.toThrow("Unavailable persistent approval");
    expect(parentResolve).not.toHaveBeenCalled();

    resolveChildRequest.mockResolvedValueOnce(true);
    await manager.resolveThreadServerRequest(request);
    expect(parentResolve).not.toHaveBeenCalled();
    resolveChildRequest.mockResolvedValueOnce(false);
    await manager.resolveThreadServerRequest(request);
    expect(parentResolve).toHaveBeenCalledWith(request.requestId, request.response);

    manager.appendSubagentRuntimeEvent(THREAD_ID, {
      type: "request.opened",
      threadId: THREAD_ID,
      requestId: request.requestId,
      requestType: "tool_call_approval",
      payload: { summary: "Confirm", options: [{ optionId: "deny", label: "Deny" }] },
    });
    const listed = await manager.appThreadRequests({
      version: 1,
      input: { action: "list", threadId: THREAD_ID },
    });
    if (listed.action !== "list") throw new Error("Expected live child requests.");
    const requestToken = listed.requests[0]?.requestToken;
    if (!requestToken) throw new Error("Expected a reply token for the forwarded request.");
    const childTarget = {
      version: 1,
      input: {
        action: "reply",
        threadId: THREAD_ID,
        requestId: request.requestId,
        requestToken,
        reply: { kind: "options", optionIds: ["deny"] },
      },
    } satisfies AppThreadRequestsPayload;
    resolveChildRequest.mockClear();
    await expect(
      manager.appThreadRequests({
        ...childTarget,
        input: { ...childTarget.input, threadId: "another-parent" },
      }),
    ).rejects.toThrow(/no longer pending/u);
    expect(resolveChildRequest).not.toHaveBeenCalled();
    resolveChildRequest.mockResolvedValueOnce(true);
    await expect(manager.appThreadRequests(childTarget)).resolves.toEqual({
      action: "reply",
      submitted: true,
    });
    expect(resolveChildRequest).toHaveBeenCalledExactlyOnceWith(
      request.requestId,
      { optionId: "deny" },
      THREAD_ID,
      true,
    );
    await expect(manager.appThreadRequests(childTarget)).rejects.toThrow(/no longer pending/u);
  });
});

describe("live built-in MCP resolution", () => {
  it.each([true, false])(
    "does not mutate a replacement's Crossagents credentials after old browser preparation (%s)",
    async (oldCrossagentMcp) => {
      const policies = new Map<string, readonly string[]>();
      const register = vi.fn<NonNullable<ThreadSessionManagerOptions["crossagentMcp"]>["register"]>(
        (threadId, disabledTools = []) => {
          policies.set(threadId, disabledTools);
          return {
            url: "http://127.0.0.1:12346/mcp",
            token: "fixture-token",
            headers: { Authorization: "Bearer fixture-token" },
          };
        },
      );
      const unregister = vi.fn<(threadId: string) => void>((threadId) => {
        policies.delete(threadId);
      });
      const { adapter, createStructuredSession: factory } =
        createAdapter(createStructuredSession());
      const manager = createManager(adapter, () => {}, {
        crossagentMcp: {
          register,
          registerProviderSession: register,
          unregister,
          interrupt: vi.fn<(threadId: string) => Promise<void>>(),
          cancelAll: vi.fn<(threadId: string) => void>(),
          resolveChildRequest: vi
            .fn<NonNullable<ThreadSessionManagerOptions["crossagentMcp"]>["resolveChildRequest"]>()
            .mockResolvedValue(false),
        },
      });
      const launch = {
        threadId: THREAD_ID,
        projectLocation: PROJECT_LOCATION,
        agentKind: AGENT_KIND,
        prompt: "",
        initialSize: INITIAL_SIZE,
        presentationMode: "gui" as const,
      };
      await manager.startThread({
        ...launch,
        config: { model: "fixture-model", crossagentMcp: oldCrossagentMcp },
      });
      const old = manager.sessions.get(THREAD_ID);
      const resolve = factory.mock.calls[0]![0].resolveMcpServersForTurn!;
      const prepared = deferred<browserMcp.BrowserMcpHttpConfig | undefined>();
      const browser = vi
        .spyOn(browserMcp, "resolveBrowserMcpHttpConfigForLaunch")
        .mockImplementation(async (_location, enabled) => (enabled ? prepared.promise : undefined));
      const pending = resolve(
        { model: "fixture-model", browserMcp: true, crossagentMcp: oldCrossagentMcp },
        () => manager.sessions.get(THREAD_ID) === old,
      );
      await vi.waitFor(() => expect(browser).toHaveBeenCalledOnce());
      await manager.closeThread({ threadId: THREAD_ID });
      await manager.startThread({
        ...launch,
        config: { model: "fixture-model", crossagentMcp: true },
        disabledBuiltInMcpTools: { crossagents: ["spawn_thread"] },
      });
      expect(policies.get(THREAD_ID)).toEqual(["spawn_thread"]);
      prepared.resolve(undefined);
      await pending;
      expect(policies.get(THREAD_ID)).toEqual(["spawn_thread"]);
    },
  );

  it("refreshes plugin enablement on a resumed thread while retaining tool restrictions and identity", async () => {
    vi.stubEnv("PORACODE_BROWSER_MCP_URL", "http://127.0.0.1:12345");
    vi.stubEnv("PORACODE_BROWSER_MCP_TOKEN", "fixture-token");
    const { adapter, createStructuredSession: factory } = createAdapter(createStructuredSession());
    const contributions = vi
      .fn<NonNullable<ThreadSessionManagerOptions["resolvePluginLaunchContributions"]>>()
      .mockResolvedValue({
        mcpServers: [],
        builtInMcpServerIds: [],
        nativePlugins: [],
      });
    const manager = createManager(adapter, () => {}, {
      resolvePluginLaunchContributions: contributions,
    });
    await manager.startThread({
      threadId: THREAD_ID,
      projectLocation: PROJECT_LOCATION,
      agentKind: AGENT_KIND,
      config: { model: "fixture-model" },
      prompt: "",
      sessionRef: OWNED_REF,
      initialSize: INITIAL_SIZE,
      presentationMode: "gui",
      disabledBuiltInMcpTools: { browser: ["eval"] },
    });
    const resolve = factory.mock.calls[0]![0].resolveMcpServersForTurn!;
    expect(
      (await resolve({ model: "fixture-model" }, () => true)).some(
        (server) => server.id === "browser",
      ),
    ).toBe(false);
    contributions.mockResolvedValue({
      mcpServers: [],
      builtInMcpServerIds: ["browser"],
      nativePlugins: [],
    });
    const browser = (await resolve({ model: "fixture-model" }, () => true)).find(
      (server) => server.id === "browser",
    );
    expect(browser?.transport.type).toBe("http");
    if (browser?.transport.type !== "http") throw new Error("browser server missing");
    expect(decodeThreadIdentity(browser.transport.url)).toEqual({
      threadId: THREAD_ID,
      disabledTools: ["eval"],
    });
    expect(browser.transport.headers).toEqual({ Authorization: "Bearer fixture-token" });
    expect(factory).toHaveBeenCalledOnce();
  });

  it("keeps launch-time server disables authoritative after a plugin is enabled", async () => {
    vi.stubEnv("PORACODE_BROWSER_MCP_URL", "http://127.0.0.1:12345");
    vi.stubEnv("PORACODE_BROWSER_MCP_TOKEN", "fixture-token");
    const { adapter, createStructuredSession: factory } = createAdapter(createStructuredSession());
    const manager = createManager(adapter, () => {}, {
      resolvePluginLaunchContributions: async () => ({
        mcpServers: [],
        builtInMcpServerIds: ["browser"],
        nativePlugins: [],
      }),
    });
    await manager.startThread({
      threadId: THREAD_ID,
      projectLocation: PROJECT_LOCATION,
      agentKind: AGENT_KIND,
      config: { model: "fixture-model", browserMcp: true },
      prompt: "",
      initialSize: INITIAL_SIZE,
      presentationMode: "gui",
      disabledBuiltInMcpServerIds: ["browser"],
    });
    const resolve = factory.mock.calls[0]![0].resolveMcpServersForTurn!;
    const servers = await resolve({ model: "fixture-model", browserMcp: true }, () => true);
    expect(servers.some((server) => server.id === "browser")).toBe(false);
  });
});

describe("GUI resume initial prompt admission", () => {
  it("forces Crossagents for an initial crew turn and records brief delivery on the session", async () => {
    const structured = createStructuredSession(false);
    const { adapter, createStructuredSession: factory } = createAdapter(structured);
    adapter.capabilities.mcpScope = { gui: "always" };
    const crew = {
      version: 1 as const,
      name: "Ship crew",
      policy: "crew-only" as const,
      roles: [
        {
          id: "builder",
          label: "Builder",
          selection: { agentKind: "codex", model: "gpt-5.5" },
        },
      ],
    };
    const crossagentConfig = {
      url: "http://127.0.0.1:43210/mcp",
      token: "fixture-token",
      headers: { Authorization: "Bearer fixture-token" },
    };
    type CrossagentHooks = NonNullable<ThreadSessionManagerOptions["crossagentMcp"]>;
    const register = vi.fn<CrossagentHooks["register"]>(() => crossagentConfig);
    const manager = createManager(adapter, () => {}, {
      crossagentMcp: {
        register,
        registerProviderSession: register,
        unregister: vi.fn<CrossagentHooks["unregister"]>(),
        interrupt: vi.fn<CrossagentHooks["interrupt"]>(),
        cancelAll: vi.fn<CrossagentHooks["cancelAll"]>(),
        resolveChildRequest: vi.fn<CrossagentHooks["resolveChildRequest"]>(async () => false),
      },
    });
    await manager.startThread({
      threadId: THREAD_ID,
      projectLocation: PROJECT_LOCATION,
      agentKind: AGENT_KIND,
      config: { model: "fixture-model", crossagentMcp: false, crew },
      prompt: "Delegate the implementation",
      initialSize: INITIAL_SIZE,
      presentationMode: "gui",
    });

    const session = manager.sessions.get(THREAD_ID)!;
    expect(register).toHaveBeenCalledWith(THREAD_ID, []);
    expect(session.launchConfig?.crossagentMcp).toBe(true);
    expect(manager.getThreadConfig(THREAD_ID)?.crew).toEqual(crew);
    expect(manager.getThreadConfig("missing")).toBeUndefined();
    expect(structured.startTurnCalls[0]?.options?.inlineInstructions).toContain(
      '[crew] The user gave this thread a Poracode crew named "Ship crew"',
    );
    expect(session.crewBriefDelivered).toBeUndefined();
    const resolveForTurn = factory.mock.calls[0]![0].resolveMcpServersForTurn!;
    const perTurnServers = await resolveForTurn(
      { model: "fixture-model", crossagentMcp: false, crew },
      () => true,
    );
    expect(perTurnServers.some((server) => server.id === "crossagents")).toBe(true);
    structured.startTurnCalls[0]?.options?.onPromptSubmitted?.();
    expect(session.crewBriefDelivered).toBe(crewFingerprint(crew));
  });

  it("exposes the launch crew through getThreadConfig during openThread for MCP initialize and clears it on failure", async () => {
    const crew = {
      version: 1 as const,
      name: "Ship crew",
      policy: "crew-only" as const,
      roles: [
        { id: "sidekick", label: "Sidekick", selection: { agentKind: "codex", model: "gpt-5.5" } },
      ],
    };
    let crewDuringOpen: unknown;
    let shouldFailOpen = false;
    const structured = createStructuredSession();
    structured.openThread.mockImplementation(async () => {
      crewDuringOpen = manager.getThreadConfig(THREAD_ID)?.crew;
      if (shouldFailOpen) throw new Error("open failed");
      return "session-1";
    });
    const { adapter } = createAdapter(structured);
    const manager = createManager(adapter, () => {});

    await manager.startThread({
      threadId: THREAD_ID,
      projectLocation: PROJECT_LOCATION,
      agentKind: AGENT_KIND,
      config: { model: "fixture-model", crew },
      prompt: "/goal Ship feature",
      initialSize: INITIAL_SIZE,
      presentationMode: "gui",
    });
    expect(crewDuringOpen).toEqual(crew);

    // Once live, removing the crew from the session config is immediately visible.
    const session = manager.sessions.get(THREAD_ID)!;
    session.config = { ...session.config, crew: null };
    expect(manager.getThreadConfig(THREAD_ID)?.crew).toBeNull();

    // A failed openThread must not leak a stale pending launch config.
    await manager.closeThread({ threadId: THREAD_ID });
    crewDuringOpen = undefined;
    shouldFailOpen = true;
    await expect(
      manager.startThread({
        threadId: THREAD_ID,
        projectLocation: PROJECT_LOCATION,
        agentKind: AGENT_KIND,
        config: { model: "fixture-model", crew },
        prompt: "/goal Retry",
        initialSize: INITIAL_SIZE,
        presentationMode: "gui",
      }),
    ).rejects.toThrow("open failed");
    expect(crewDuringOpen).toEqual(crew);
    expect(manager.getThreadConfig(THREAD_ID)).toBeUndefined();
  });

  it("admits an explicit resume prompt exactly once against the exact owned reference", async () => {
    const structured = createStructuredSession();
    const { adapter, createStructuredSession: structuredFactory } = createAdapter(structured);
    const events: SupervisorEvent[] = [];
    const manager = createManager(adapter, (event) => events.push(event));

    const segments: PromptSegment[] = [{ kind: "text", content: "resumed prompt payload" }];
    await startResumedThread(manager, {
      prompt: "ignored while segments are present",
      segments,
      userMessageItemId: "user-renderer-optimistic",
    });
    await flushRuntimeEvents();

    // The factory receives the exact owned reference so the open resumes it.
    expect(structuredFactory).toHaveBeenCalledOnce();
    expect(structuredFactory.mock.calls[0]?.[0].sessionRef).toEqual(OWNED_REF);
    expect(structured.openThread).toHaveBeenCalledOnce();
    expect(structured.openThread.mock.calls[0]?.[1]).toEqual(OWNED_REF);

    // The initial turn is admitted exactly once, with the segment-derived
    // prompt, the effective segments, and the renderer's optimistic item id
    // so the canonical admission binds to the row the chat pane painted.
    expect(structured.startTurnCalls).toHaveLength(1);
    expect(structured.startTurnCalls[0]).toMatchObject({
      prompt: "resumed prompt payload",
      segments,
      options: { userMessageItemId: "user-renderer-optimistic" },
    });

    // Canonical user admission with the renderer's id: exactly one
    // turn.started and exactly one user_message row, deduped against the
    // renderer's optimistic copy by the shared id.
    expect(
      runtimeEvents(events).filter((event) => (event as { type: string }).type === "turn.started"),
    ).toHaveLength(1);
    expect(userMessageItemIds(events)).toEqual(["user-renderer-optimistic"]);

    // The runtime is published working with the owned reference intact.
    const session = manager.sessions.get(THREAD_ID);
    expect(session?.structuredSession).toBe(structured);
    expect(session?.sessionRef).toEqual(OWNED_REF);
    expect(session?.status).toBe("working");
    expect(
      events.some(
        (event) =>
          event.type === "thread-state" &&
          event.threadId === THREAD_ID &&
          event.status === "working",
      ),
    ).toBe(true);
  });

  it("keeps a fresh first prompt distinct: open without a reference and one admitted turn", async () => {
    const structured = createStructuredSession();
    const { adapter, createStructuredSession: structuredFactory } = createAdapter(structured);
    const events: SupervisorEvent[] = [];
    const manager = createManager(adapter, (event) => events.push(event));

    await manager.startThread({
      threadId: THREAD_ID,
      projectLocation: PROJECT_LOCATION,
      agentKind: AGENT_KIND,
      config: { model: `${AGENT_KIND}/model` },
      prompt: "first fresh prompt",
      initialSize: INITIAL_SIZE,
      presentationMode: "gui",
      userMessageItemId: "user-fresh-optimistic",
    });
    await flushRuntimeEvents();

    // Fresh open: no reference reaches the factory or the open call.
    expect(structuredFactory.mock.calls[0]?.[0].sessionRef).toBeUndefined();
    expect(structured.openThread.mock.calls[0]?.[1]).toBeUndefined();
    expect(structured.startTurnCalls).toHaveLength(1);
    expect(structured.startTurnCalls[0]).toMatchObject({
      prompt: "first fresh prompt",
      options: { userMessageItemId: "user-fresh-optimistic" },
    });
    expect(userMessageItemIds(events)).toEqual(["user-fresh-optimistic"]);
  });

  it("keeps an empty-prompt resume load-only: no optimistic user row and no turn", async () => {
    const structured = createStructuredSession();
    const { adapter } = createAdapter(structured);
    const events: SupervisorEvent[] = [];
    const manager = createManager(adapter, (event) => events.push(event));

    await startResumedThread(manager, { prompt: "   " });
    await flushRuntimeEvents();

    expect(structured.openThread).toHaveBeenCalledOnce();
    expect(structured.startTurn).not.toHaveBeenCalled();
    expect(userMessageItemIds(events)).toEqual([]);
    // Load-only reopen still publishes an idle runtime holding the reference.
    const session = manager.sessions.get(THREAD_ID);
    expect(session?.sessionRef).toEqual(OWNED_REF);
    expect(session?.status).toBe("idle");
  });

  it("starts nothing when the resumed open fails before publication", async () => {
    const structured = createStructuredSession();
    structured.openThread.mockImplementation(async () => {
      throw new Error("The resumed session could not be loaded");
    });
    const { adapter } = createAdapter(structured);
    const events: SupervisorEvent[] = [];
    const manager = createManager(adapter, (event) => events.push(event));

    await expect(
      startResumedThread(manager, {
        prompt: "prompt that must not be delivered",
        userMessageItemId: "user-doomed-resume",
      }),
    ).rejects.toThrow("The resumed session could not be loaded");

    expect(structured.startTurn).not.toHaveBeenCalled();
    expect(structured.dispose).toHaveBeenCalledOnce();
    expect(manager.sessions.has(THREAD_ID)).toBe(false);
    // The optimistic admission paired with the (never reached) startTurn is
    // still published with the renderer's id — the same shape a fresh failed
    // open leaves behind — and the failure is visible.
    await waitFor(
      () => runtimeEvents(events).some((event) => (event as { type: string }).type === "error"),
      "error item",
    );
    expect(userMessageItemIds(events)).toEqual(["user-doomed-resume"]);
    expect(events.some((event) => event.type === "thread-state" && event.status === "error")).toBe(
      true,
    );
  });

  it("interrupts a pending resumed open without starting a turn or replacing the owned reference", async () => {
    const structured = createStructuredSession();
    const openStarted = deferred();
    const openRelease = deferred();
    structured.openThread.mockImplementation(async () => {
      openStarted.resolve();
      await openRelease.promise;
      return "opened-provider-thread";
    });
    const { adapter } = createAdapter(structured);
    const events: SupervisorEvent[] = [];
    const manager = createManager(adapter, (event) => events.push(event));

    const startPromise = startResumedThread(manager, {
      prompt: "prompt sent during an interrupted resume",
      userMessageItemId: "user-interrupted-resume",
    });
    await openStarted.promise;
    await manager.interruptThread({ threadId: THREAD_ID });
    openRelease.resolve();
    await startPromise;
    await flushRuntimeEvents();

    expect(structured.startTurn).not.toHaveBeenCalled();
    expect(structured.dispose).toHaveBeenCalledOnce();
    expect(manager.sessions.has(THREAD_ID)).toBe(false);
    // No publication ever replaced the owned reference with a new identity.
    expect(
      events.some((event) => event.type === "thread-state" && event.sessionRef !== undefined),
    ).toBe(false);
  });

  it("does not admit a resumed prompt after interruption during launch preparation", async () => {
    const structured = createStructuredSession();
    const preparationStarted = deferred();
    const preparationRelease = deferred();
    const { adapter, createStructuredSession: createSession } = createAdapter(structured);
    const events: SupervisorEvent[] = [];
    const manager = createManager(adapter, (event) => events.push(event), {
      resolvePluginLaunchContributions: async () => {
        preparationStarted.resolve();
        await preparationRelease.promise;
        return { mcpServers: [], builtInMcpServerIds: [], nativePlugins: [] };
      },
    });

    const startPromise = startResumedThread(manager, {
      prompt: "prompt cancelled before admission",
      userMessageItemId: "user-cancelled-preparation",
    });
    await preparationStarted.promise;
    await manager.interruptThread({ threadId: THREAD_ID });
    preparationRelease.resolve();
    await startPromise;
    await flushRuntimeEvents();

    expect(createSession).not.toHaveBeenCalled();
    expect(structured.openThread).not.toHaveBeenCalled();
    expect(structured.startTurn).not.toHaveBeenCalled();
    expect(manager.sessions.has(THREAD_ID)).toBe(false);
    expect(userMessageItemIds(events)).toEqual([]);
    expect(
      runtimeEvents(events).some((event) => (event as { type: string }).type === "turn.started"),
    ).toBe(false);
    const states = events.filter((event) => event.type === "thread-state");
    expect(states.some((event) => event.status === "working")).toBe(false);
    expect(states.at(-1)?.status).toBe("idle");
  });

  it("settles a failed resumed initial turn on its own session instance", async () => {
    const structured = createStructuredSession();
    structured.startTurn.mockImplementation(async () => {
      throw new Error("resumed initial turn rejected");
    });
    const { adapter } = createAdapter(structured);
    const events: SupervisorEvent[] = [];
    const manager = createManager(adapter, (event) => events.push(event));

    await startResumedThread(manager, {
      prompt: "prompt whose turn fails",
      userMessageItemId: "user-failing-resume",
    });

    const session = manager.sessions.get(THREAD_ID);
    expect(session).toBeDefined();
    await waitFor(() => manager.sessions.get(THREAD_ID)?.status === "error", "error settle");
    expect(manager.sessions.get(THREAD_ID)?.instanceId).toBe(session?.instanceId);
    await flushRuntimeEvents();
    const errorItem = runtimeEvents(events).find(
      (event) => (event as { type: string }).type === "error",
    );
    expect((errorItem as { message?: string } | undefined)?.message).toBe(
      "resumed initial turn rejected",
    );
  });

  it("fences a late resumed-turn failure away from a newer published session", async () => {
    const structured = createStructuredSession();
    const newerSession = {
      instanceId: "instance-newer",
      threadId: THREAD_ID,
      status: "idle",
      attention: "none",
    } as unknown as SessionRuntime;
    structured.startTurn.mockImplementation(async () => {
      manager.sessions.set(THREAD_ID, newerSession);
      throw new Error("stale resumed turn rejection");
    });
    const { adapter } = createAdapter(structured);
    const events: SupervisorEvent[] = [];
    const manager = createManager(adapter, (event) => events.push(event));

    await startResumedThread(manager, {
      prompt: "prompt racing a replacement",
      userMessageItemId: "user-racing-resume",
    });

    await waitFor(() => manager.sessions.get(THREAD_ID) === newerSession, "replacement observed");
    await flushRuntimeEvents();
    expect(newerSession.status).toBe("idle");
    expect(
      runtimeEvents(events).some((event) => (event as { type: string }).type === "error"),
    ).toBe(false);
  });
});

function foreignThreadReference(sourceThreadId = "source", sourceHostId = "mac"): string {
  return encodePortableCrossHostThreadReference({
    sourceHostId,
    sourceThreadId,
    grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
  });
}
