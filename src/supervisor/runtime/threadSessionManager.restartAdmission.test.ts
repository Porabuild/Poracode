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
import { encodePortableCrossHostThreadReference } from "@/shared/contracts/appCrossHostThreadRead";
import * as terminalEnv from "./threadSession/terminalEnv";

// Reporting the first failed turn synchronously loads the telemetry SDK.
// Keep the admission deadline focused on the real thread state and error event.
vi.mock("../diagnostics/sentry", async (importActual) => {
  const actual = await importActual<typeof import("../diagnostics/sentry")>();
  return {
    ...actual,
    captureSupervisorException: vi.fn<typeof actual.captureSupervisorException>(),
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

import { ThreadSessionManager, type ThreadSessionManagerOptions } from "./threadSessionManager";
import { observeRestartErrors } from "./threadSessionManager.restartTestHelpers";

const AGENT_KIND: AgentKind = "fixture-agent";
const THREAD_ID = "thread-restart-admission";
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
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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

function createManager(
  emit: (event: SupervisorEvent) => void,
  overrides: Pick<
    ThreadSessionManagerOptions,
    | "prepareSkillsForLaunch"
    | "grantCrossHostThreadReads"
    | "activateCrossHostThreadReads"
    | "revokeCrossHostThreadReads"
  > = {},
): ThreadSessionManager {
  const tempDir = mkdtempSync(join(tmpdir(), "poracode-restart-admission-"));
  tempDirs.push(tempDir);
  const manager = new ThreadSessionManager({
    emit,
    isDev: false,
    logsDir: join(tempDir, "logs"),
    settingsPath: join(tempDir, "settings.json"),
    readDisableCliHookPlugin: () => false,
    adapters: new Map([[AGENT_KIND, createAdapter()]]),
    ...overrides,
    resolveWindowsShell: () => ({
      shell: "powershell.exe",
      kind: "powershell",
      args: ["-NoLogo"],
    }),
  });
  managersToDispose.push(manager);
  return manager;
}

function createSession(adapter: AgentAdapter): SessionRuntime {
  return {
    instanceId: "instance-restart-admission",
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

describe("ThreadSessionManager restart admission", () => {
  it("keeps a granted restart pending until the provider explicitly admits it", async () => {
    let submitted: (() => void) | undefined;
    const startTurn = vi.fn<NonNullable<StructuredSessionHandle["startTurn"]>>(
      async (_prompt, _config, _segments, options) => {
        submitted = options?.onPromptSubmitted;
      },
    );
    const replacement: StructuredSessionHandle = {
      launchOptions: {},
      openThread: async () => "provider-thread",
      startTurn,
      setListener: () => {},
      dispose: async () => {},
    };
    const adapter = createAdapter();
    adapter.createStructuredSession = async () => replacement;
    const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
      async () => {},
    );
    const activate =
      vi.fn<NonNullable<ThreadSessionManagerOptions["activateCrossHostThreadReads"]>>();
    const manager = createManager(() => {}, {
      grantCrossHostThreadReads: grant,
      activateCrossHostThreadReads: activate,
      revokeCrossHostThreadReads: async () => {},
    });
    const session = createSession(adapter);
    session.status = "inactive";
    session.threadMentionToolsAvailable = true;
    session.crossHostThreadReadsAvailable = true;
    manager.sessions.set(THREAD_ID, session);
    const reference = encodePortableCrossHostThreadReference({
      sourceHostId: "source-host",
      sourceThreadId: "source-thread",
      grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
    });
    let settled = false;
    const send = manager
      .sendThreadInput(
        {
          threadId: THREAD_ID,
          prompt: "look",
          config: { model: "fixture-model" },
          segments: [{ kind: "thread", threadId: reference, title: "Source" }],
        },
        true,
      )
      .then(() => {
        settled = true;
      });
    await vi.waitFor(() => expect(startTurn).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(activate).not.toHaveBeenCalled();
    submitted?.();
    await send;
    expect(activate).toHaveBeenCalledExactlyOnceWith(THREAD_ID, grant.mock.calls[0]![3]);
  });

  it("rejects a stopped granted restart even if its provider promise remains pending", async () => {
    const completion = Promise.withResolvers<void>();
    let submitted: (() => void) | undefined;
    const startTurn = vi.fn<NonNullable<StructuredSessionHandle["startTurn"]>>(
      (_prompt, _config, _segments, options) => {
        submitted = options?.onPromptSubmitted;
        return completion.promise;
      },
    );
    const adapter = createAdapter();
    adapter.createStructuredSession = async () => ({
      launchOptions: {},
      openThread: async () => "provider-thread",
      startTurn,
      setListener: () => {},
      dispose: async () => {},
    });
    const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
      async () => {},
    );
    const activate =
      vi.fn<NonNullable<ThreadSessionManagerOptions["activateCrossHostThreadReads"]>>();
    const revoke = vi.fn<NonNullable<ThreadSessionManagerOptions["revokeCrossHostThreadReads"]>>(
      async () => {},
    );
    const manager = createManager(() => {}, {
      grantCrossHostThreadReads: grant,
      activateCrossHostThreadReads: activate,
      revokeCrossHostThreadReads: revoke,
    });
    const session = createSession(adapter);
    session.status = "inactive";
    session.threadMentionToolsAvailable = true;
    session.crossHostThreadReadsAvailable = true;
    manager.sessions.set(THREAD_ID, session);
    const reference = encodePortableCrossHostThreadReference({
      sourceHostId: "source-host",
      sourceThreadId: "source-thread",
      grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
    });
    const send = manager.sendThreadInput(
      {
        threadId: THREAD_ID,
        prompt: "look",
        config: { model: "fixture-model" },
        segments: [{ kind: "thread", threadId: reference, title: "Source" }],
      },
      true,
    );
    const rejected = send.catch((error: unknown) => error);
    await vi.waitFor(() => expect(startTurn).toHaveBeenCalledOnce());
    await manager.interruptThread({ threadId: THREAD_ID });
    expect(await rejected).toMatchObject({
      message: "Thread was stopped before the prompt was delivered.",
    });
    submitted?.();
    completion.resolve();
    expect(activate).not.toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledExactlyOnceWith(THREAD_ID, grant.mock.calls[0]![3]);
  });

  it("does not start a replacement when Stop lands during restart preparation", async () => {
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const adapter = createAdapter();
    const factory = vi.fn<NonNullable<AgentAdapter["createStructuredSession"]>>(async () => {
      throw new Error("must not start");
    });
    adapter.createStructuredSession = factory;
    const manager = createManager(() => {}, {
      prepareSkillsForLaunch: async () => {
        ready.resolve();
        await release.promise;
      },
    });
    const session = createSession(adapter);
    manager.sessions.set(THREAD_ID, session);
    const send = manager.sendThreadInput({
      threadId: THREAD_ID,
      prompt: "cancelled",
      config: { model: "fixture-model" },
    });
    const rejected = send.catch((error: unknown) => error);
    await ready.promise;
    await manager.interruptThread({ threadId: THREAD_ID });
    release.resolve();
    expect(await rejected).toMatchObject({
      message: "Thread was stopped before the prompt was delivered.",
    });
    expect(factory).not.toHaveBeenCalled();
    expect(manager.sessions.get(THREAD_ID)).toBe(session);
  });

  it("does not publish a GUI replacement stopped during its terminal environment probe", async () => {
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(terminalEnv, "resolveTerminalColorEnvAsync").mockImplementation(async () => {
      ready.resolve();
      await release.promise;
      return { TERM: "xterm-256color", COLORTERM: "truecolor" };
    });
    const startTurn = vi.fn<NonNullable<StructuredSessionHandle["startTurn"]>>(async () => {});
    const dispose = vi.fn<StructuredSessionHandle["dispose"]>(async () => {});
    const adapter = createAdapter();
    adapter.createStructuredSession = async () => ({
      launchOptions: {},
      openThread: async () => "provider-thread",
      startTurn,
      setListener: () => {},
      dispose,
    });
    const manager = createManager(() => {});
    const session = createSession(adapter);
    manager.sessions.set(THREAD_ID, session);
    const send = manager.sendThreadInput({
      threadId: THREAD_ID,
      prompt: "cancelled",
      config: { model: "fixture-model" },
    });
    const rejected = send.catch((error: unknown) => error);
    await ready.promise;
    await manager.interruptThread({ threadId: THREAD_ID });
    release.resolve();
    expect(await rejected).toMatchObject({
      message: "Thread was stopped before the prompt was delivered.",
    });
    expect(startTurn).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
    expect(manager.sessions.get(THREAD_ID)).toBe(session);
  });
  it("resolves a restarted direct submit once the provider accepts the prompt, before the turn completes", async () => {
    const turnDone = Promise.withResolvers<void>();
    let listener: StructuredSessionListener | undefined;
    const startTurn = vi.fn<NonNullable<StructuredSessionHandle["startTurn"]>>(
      async (_prompt, _config, _segments, options) => {
        listener?.onUpdate({ status: "working", attention: "working" });
        options?.onPromptSubmitted?.();
        await turnDone.promise;
      },
    );
    const replacement: StructuredSessionHandle = {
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
    const adapter = createAdapter();
    adapter.createStructuredSession = vi.fn<NonNullable<AgentAdapter["createStructuredSession"]>>(
      async () => replacement,
    );
    const manager = createManager(() => undefined);
    const session = createSession(adapter);
    manager.sessions.set(THREAD_ID, session);

    let settled = false;
    const send = manager
      .sendThreadInput({
        threadId: THREAD_ID,
        prompt: "restart admission marker",
        config: { model: "fixture-model" },
      })
      .then(() => {
        settled = true;
      });

    await vi.waitFor(() => expect(settled).toBe(true));

    expect(startTurn).toHaveBeenCalledOnce();
    expect(startTurn.mock.calls[0]?.[0]).toBe("restart admission marker");
    const current = manager.sessions.get(THREAD_ID);
    expect(current?.structuredSession).toBe(replacement);
    expect(current).toMatchObject({ status: "working", attention: "working" });

    turnDone.resolve();
    await send;
  });

  it("settles a turn that fails after admission on the thread without rejecting the submit", async () => {
    const failTurn = Promise.withResolvers<void>();
    let listener: StructuredSessionListener | undefined;
    const turnError = new Error("turn failed after admission");
    const startTurn = vi.fn<NonNullable<StructuredSessionHandle["startTurn"]>>(
      async (_prompt, _config, _segments, options) => {
        listener?.onUpdate({ status: "working", attention: "working" });
        options?.onPromptSubmitted?.();
        await failTurn.promise;
        throw turnError;
      },
    );
    const replacement: StructuredSessionHandle = {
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
    const adapter = createAdapter();
    adapter.createStructuredSession = vi.fn<NonNullable<AgentAdapter["createStructuredSession"]>>(
      async () => replacement,
    );
    const runtime = observeRestartErrors(THREAD_ID, turnError.message);
    const manager = createManager(runtime.emit);
    const session = createSession(adapter);
    manager.sessions.set(THREAD_ID, session);

    const send = manager.sendThreadInput({
      threadId: THREAD_ID,
      prompt: "restart admission failure marker",
      config: { model: "fixture-model" },
    });

    await expect(send).resolves.toBeUndefined();

    failTurn.resolve();
    await runtime.waitForExpectedError(1_000);
    manager.flushCanonicalEventsForShutdown();

    expect(manager.sessions.get(THREAD_ID)).toMatchObject({
      status: "error",
      attention: "error",
    });
    expect(runtime.errors).toHaveLength(1);
  });

  it("restarts an idle thread whose handle needs a fresh process for the next config", async () => {
    const startTurn = vi.fn<NonNullable<StructuredSessionHandle["startTurn"]>>(
      async (_prompt, _config, _segments, options) => {
        options?.onPromptSubmitted?.();
      },
    );
    let listener: StructuredSessionListener | undefined;
    const replacement: StructuredSessionHandle = {
      launchOptions: {},
      activate: vi.fn<NonNullable<StructuredSessionHandle["activate"]>>(async () => undefined),
      openThread: vi.fn<NonNullable<StructuredSessionHandle["openThread"]>>(
        async () => "provider-thread",
      ),
      startTurn,
      requiresRestartForConfig: vi.fn<
        NonNullable<StructuredSessionHandle["requiresRestartForConfig"]>
      >(() => false),
      setListener: vi.fn<(next: StructuredSessionListener) => void>((next) => {
        listener = next;
      }),
      dispose: vi.fn<() => Promise<void>>(async () => undefined),
    };
    const adapter = createAdapter();
    adapter.createStructuredSession = vi.fn<NonNullable<AgentAdapter["createStructuredSession"]>>(
      async () => replacement,
    );
    const manager = createManager(() => undefined);
    const session = createSession(adapter);
    const modeBoundaryStart = vi.fn<NonNullable<StructuredSessionHandle["startTurn"]>>(
      async () => undefined,
    );
    session.structuredSession = {
      launchOptions: {},
      setListener: vi.fn<(next: StructuredSessionListener) => void>(),
      dispose: vi.fn<() => Promise<void>>(async () => undefined),
      startTurn: modeBoundaryStart,
      requiresRestartForConfig: vi.fn<
        NonNullable<StructuredSessionHandle["requiresRestartForConfig"]>
      >(() => true),
    };
    manager.sessions.set(THREAD_ID, session);

    await manager.sendThreadInput({
      threadId: THREAD_ID,
      prompt: "mode switch marker",
      config: { model: "fixture-model" },
    });

    // The retired handle never sees the prompt: the replacement does, once.
    // The restart's provider admission settles asynchronously.
    await vi.waitFor(() => expect(startTurn).toHaveBeenCalledOnce());
    expect(modeBoundaryStart).not.toHaveBeenCalled();
    expect(startTurn.mock.calls[0]?.[0]).toBe("mode switch marker");
    expect(listener).toBeDefined();
  });

  it("reports a failed mode restart without an unhandled rejection or duplicate prompt", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const adapter = createAdapter();
      adapter.createStructuredSession = vi.fn<NonNullable<AgentAdapter["createStructuredSession"]>>(
        async () => {
          throw new Error("replacement launch failed");
        },
      );
      const events: SupervisorEvent[] = [];
      const manager = createManager((event) => events.push(event));
      const session = createSession(adapter);
      const retiredStart = vi.fn<NonNullable<StructuredSessionHandle["startTurn"]>>(
        async () => undefined,
      );
      session.structuredSession = {
        launchOptions: {},
        setListener: vi.fn<(next: StructuredSessionListener) => void>(),
        dispose: vi.fn<() => Promise<void>>(async () => undefined),
        startTurn: retiredStart,
        requiresRestartForConfig: vi.fn<
          NonNullable<StructuredSessionHandle["requiresRestartForConfig"]>
        >(() => true),
      };
      manager.sessions.set(THREAD_ID, session);

      // A mode change restarts before provider admission, so a launch failure
      // must reject the submit: reporting success here would lose the composer
      // text while the prompt row was never painted. The launcher reports the
      // failure as a wrapped diagnostic error.
      await expect(
        manager.sendThreadInput({
          threadId: THREAD_ID,
          prompt: "mode switch failure marker",
          config: { model: "fixture-model" },
        }),
      ).rejects.toMatchObject({
        name: "StructuredRuntimeDiagnosticError",
        message: "Structured runtime session creation failed.",
      });

      expect(retiredStart).not.toHaveBeenCalled();
      // The failure is reported on the thread once the router's 16ms flush
      // timer runs; the exact wording belongs to the shared restart reporter.
      await vi.waitFor(() =>
        expect(
          events.filter(
            (event) => event.type === "thread-runtime-event" && event.event.type === "error",
          ),
        ).toHaveLength(1),
      );
      // A restart that fails before provider admission paints no prompt row,
      // so nothing is duplicated; the retirement/launch failure is reported
      // on the thread instead.
      expect(
        events.filter(
          (event) =>
            event.type === "thread-runtime-event" &&
            event.event.type === "item.started" &&
            event.event.itemType === "user_message",
        ),
      ).toHaveLength(0);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
