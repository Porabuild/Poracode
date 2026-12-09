import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentKind } from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import type {
  AgentAdapter,
  StructuredSessionHandle,
  StructuredSessionListener,
} from "../agents/base";
import type { SessionRuntime } from "./sessionTypes";

vi.mock("../pty/execdPtySpawn", () => ({
  spawnExecdPty: vi.fn<() => unknown>(() => ({
    pid: 123,
    kill: vi.fn<() => void>(),
    onData: vi.fn<() => void>(),
    onExit: vi.fn<() => void>(),
    write: vi.fn<() => void>(),
  })),
}));

import { ThreadSessionManager } from "./threadSessionManager";
import { observeRestartErrors } from "./threadSessionManager.restartTestHelpers";

/**
 * Covers the restart-failure settle path: when a sessionRef restart fails
 * (e.g. a provider-side `sessionInUse` lock error after an orphaned host
 * survived teardown), the submitted turn must settle with a visible error —
 * an error item plus an errored thread state — instead of stranding the
 * thread "working" forever with the send lost.
 */

const AGENT_KIND: AgentKind = "fixture-agent";
const THREAD_ID = "thread-restart-failure";
const PROJECT_LOCATION = {
  kind: "wsl",
  distro: "fixture-distro",
  linuxPath: "/tmp/fixture-project",
  uncPath: "\\\\wsl.localhost\\fixture-distro\\tmp\\fixture-project",
} as const;

const managersToDispose: ThreadSessionManager[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const manager of managersToDispose.splice(0)) {
    await manager.dispose();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createAdapter(): AgentAdapter {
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
      liveInputMode: "server",
      presentationMode: "gui",
      presentationModes: ["gui"],
      settingDefs: [],
    },
  } as unknown as AgentAdapter;
}

function createManager(emit: (event: SupervisorEvent) => void): ThreadSessionManager {
  const tempDir = mkdtempSync(join(tmpdir(), "poracode-restart-failure-"));
  tempDirs.push(tempDir);
  const manager = new ThreadSessionManager({
    emit,
    isDev: false,
    logsDir: join(tempDir, "logs"),
    settingsPath: join(tempDir, "settings.json"),
    readDisableCliHookPlugin: () => false,
    adapters: new Map([[AGENT_KIND, createAdapter()]]),
    resolveWindowsShell: () => ({
      shell: "powershell.exe",
      kind: "powershell",
      args: ["-NoLogo"],
    }),
  });
  managersToDispose.push(manager);
  return manager;
}

function createStructuredSession(onStartTurn: () => void, error: Error): StructuredSessionHandle {
  let listener: StructuredSessionListener | undefined;
  const startTurn = vi.fn<NonNullable<StructuredSessionHandle["startTurn"]>>(async () => {
    listener?.onUpdate({ status: "working", attention: "working" });
    onStartTurn();
    throw error;
  });
  return {
    launchOptions: {},
    activate: vi.fn<NonNullable<StructuredSessionHandle["activate"]>>(async () => undefined),
    openThread: vi.fn<NonNullable<StructuredSessionHandle["openThread"]>>(
      async () => "provider-thread",
    ),
    startTurn,
    setListener: vi.fn<(next: StructuredSessionListener) => void>((next) => {
      listener = next;
    }),
    dispose: vi.fn<() => Promise<void>>(async () => undefined),
  };
}

function createSession(
  adapter: AgentAdapter,
  instanceId = "instance-restart-failure",
): SessionRuntime {
  return {
    instanceId,
    threadId: THREAD_ID,
    agentKind: AGENT_KIND,
    adapter,
    projectLocation: PROJECT_LOCATION,
    config: { model: `${AGENT_KIND}/model` },
    terminalSize: { cols: 80, rows: 24 },
    launchPrompt: "",
    status: "idle",
    attention: "none",
    canResumeWithConfig: true,
    sessionRef: { providerSessionId: "provider-session-1" },
    mcpLaunchSnapshot: {
      mcpServers: [],
      disabledBuiltInMcpServerIds: [],
    },
    outputLength: 0,
    prevChunk: "",
    lastStrippedPtyChunk: "",
    ptyOscCarry: "",
    presentationMode: "gui",
  } as unknown as SessionRuntime;
}

describe("ThreadSessionManager restart failure settle", () => {
  it("settles the turn with an error item and errored state when the restart fails", async () => {
    const restartError = new Error("session provider-session-1 is already in use");
    const runtime = observeRestartErrors(THREAD_ID, restartError.message);
    const manager = createManager(runtime.emit);
    const adapter = createAdapter();
    const session = createSession(adapter);
    manager.sessions.set(THREAD_ID, session);

    vi.spyOn(
      (manager as unknown as { spawnPipeline: { restartThread: () => Promise<void> } })
        .spawnPipeline,
      "restartThread",
    ).mockRejectedValue(restartError);

    await expect(
      manager.sendThreadInput({
        threadId: THREAD_ID,
        prompt: "follow-up marker",
        config: { model: `${AGENT_KIND}/model` },
      }),
    ).rejects.toThrow(/already in use/);

    const stateEvent = runtime.events.find(
      (event) =>
        event.type === "thread-state" &&
        event.threadId === THREAD_ID &&
        event.status === "error" &&
        event.errorMessage === restartError.message,
    );
    expect(stateEvent).toBeDefined();

    await runtime.waitForExpectedError();
    manager.flushCanonicalEventsForShutdown();
    expect(runtime.errors).toHaveLength(1);
  });

  it("settles a replacement that reports working before startTurn rejects", async () => {
    const restartError = new Error("replacement turn failed");
    const runtime = observeRestartErrors(THREAD_ID, restartError.message);
    const replacement = createStructuredSession(() => undefined, restartError);
    const adapter = createAdapter();
    adapter.createStructuredSession = vi.fn<NonNullable<AgentAdapter["createStructuredSession"]>>(
      async () => replacement,
    );
    const manager = createManager(runtime.emit);
    const session = createSession(adapter);
    manager.sessions.set(THREAD_ID, session);

    await expect(
      manager.sendThreadInput({
        threadId: THREAD_ID,
        prompt: "replacement marker",
        config: { model: "fixture-model" },
      }),
    ).rejects.toThrow("replacement turn failed");

    const current = manager.sessions.get(THREAD_ID);
    expect(current?.structuredSession).toBe(replacement);
    expect(current).toMatchObject({ status: "error", attention: "error" });
    expect(
      runtime.events.some(
        (event) =>
          event.type === "thread-state" &&
          event.threadId === THREAD_ID &&
          event.status === "working",
      ),
    ).toBe(true);

    await runtime.waitForExpectedError();
    manager.flushCanonicalEventsForShutdown();
    expect(runtime.errors).toHaveLength(1);
  });

  it("does not fail a replacement after a newer session becomes current", async () => {
    const runtime = observeRestartErrors(THREAD_ID);
    let manager!: ThreadSessionManager;
    const restartError = new Error("stale replacement turn failed");
    const newerSession = createSession(createAdapter(), "instance-newer");
    const replacement = createStructuredSession(
      () => manager.sessions.set(THREAD_ID, newerSession),
      restartError,
    );
    const adapter = createAdapter();
    adapter.createStructuredSession = vi.fn<NonNullable<AgentAdapter["createStructuredSession"]>>(
      async () => replacement,
    );
    manager = createManager(runtime.emit);
    const session = createSession(adapter);
    manager.sessions.set(THREAD_ID, session);

    await expect(
      manager.sendThreadInput({
        threadId: THREAD_ID,
        prompt: "stale replacement marker",
        config: { model: "fixture-model" },
      }),
    ).rejects.toThrow("stale replacement turn failed");

    expect(manager.sessions.get(THREAD_ID)).toBe(newerSession);
    expect(newerSession.status).toBe("idle");
    manager.flushCanonicalEventsForShutdown();
    expect(manager.hasPendingCanonicalEvents()).toBe(false);
    expect(runtime.allErrors).toEqual([]);
  });
});
