// @vitest-environment node

import { describe, expect, it, vi } from "vitest";
import type { ThreadConfig } from "@/shared/contracts";
import type { AgentAdapter, StructuredSessionHandle } from "../../agents/base";
import type { SessionRuntime } from "../sessionTypes";
import { shouldPrimeNativeProjectShellEnv } from "./helpers";
import {
  InvalidSessionRecoveryCoordinator,
  type InvalidSessionRecoveryContext,
} from "./invalidSessionRecovery";
import type { PtyLifecycle } from "./ptyLifecycle";
import { SessionRetirement } from "./sessionRetirement";

const THREAD_ID = "thread-recover";
const PROJECT_LOCATION = { kind: "posix", path: "/repo" } as const;
const LOGICAL_PROJECT_LOCATION = { kind: "windows", path: "C:\\repo" } as const;
const CONFIG: ThreadConfig = { model: "recover-test/model" };

function createHarness() {
  const events: string[] = [];
  const buildLaunchArgv = vi.fn<AgentAdapter["buildLaunchArgv"]>(() => {
    events.push("build");
    return { binary: "recover-test", args: ["--fresh"] };
  });
  const adapter = {
    kind: "recover-test",
    label: "Recovery Test",
    binary: "recover-test",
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
      presentationModes: ["terminal"],
      settingDefs: [],
    },
    detectInstall: vi.fn<AgentAdapter["detectInstall"]>(),
    buildLaunchArgv,
    buildResumeArgv: vi.fn<AgentAdapter["buildResumeArgv"]>(),
  } as unknown as AgentAdapter;
  const dispose = vi.fn<StructuredSessionHandle["dispose"]>(async () => {
    events.push("dispose");
  });
  const session = {
    instanceId: "instance-recover",
    threadId: THREAD_ID,
    agentKind: adapter.kind,
    adapter,
    logicalProjectLocation: LOGICAL_PROJECT_LOCATION,
    projectLocation: PROJECT_LOCATION,
    config: CONFIG,
    mcpLaunchSnapshot: { mcpServers: [], disabledBuiltInMcpServerIds: [] },
    terminalSize: { cols: 100, rows: 30 },
    launchPrompt: "",
    sessionRef: {
      providerSessionId: "ses_existing",
      discoveredAt: "2026-01-01T00:00:00.000Z",
    },
    status: "launching",
    attention: "none",
    canResumeWithConfig: true,
    outputLength: 0,
    prevChunk: "",
    lastStrippedPtyChunk: "",
    ptyOscCarry: "",
    structuredSession: {
      launchOptions: {},
      setListener: vi.fn<StructuredSessionHandle["setListener"]>(),
      dispose,
    },
  } as SessionRuntime;

  let currentSession: SessionRuntime | undefined = session;
  const spawnThread = vi.fn<
    (
      input: Parameters<InvalidSessionRecoveryContext["spawnPipeline"]["spawnThread"]>[0],
    ) => SessionRuntime
  >((_input) => {
    events.push("spawn");
    return {} as SessionRuntime;
  });
  const resolveMcpServersForLaunch = vi.fn<
    InvalidSessionRecoveryContext["spawnPipeline"]["resolveMcpServersForLaunch"]
  >(async () => {
    events.push("mcp");
    return [];
  });
  const resolveMcpLaunchConfig = vi.fn<
    InvalidSessionRecoveryContext["spawnPipeline"]["resolveMcpLaunchConfig"]
  >((config) => config);
  const composeLaunchOptions = vi.fn<
    InvalidSessionRecoveryContext["spawnPipeline"]["composeLaunchOptions"]
  >(() => {
    events.push("compose");
    return { agentSettings: {} };
  });
  const resolveCliHookPluginExtras = vi.fn<
    InvalidSessionRecoveryContext["cliHookPlugin"]["resolveCliHookPluginExtras"]
  >(async () => {
    events.push("hooks");
    return {
      env: { PORACODE_HOOK_URL: "http://127.0.0.1/hook" },
      extraArgs: [],
    };
  });
  const clearSessionTimers = vi.fn<
    InvalidSessionRecoveryContext["outputPipeline"]["clearSessionTimers"]
  >(() => {
    events.push("clear");
  });
  const kill = vi.fn<InvalidSessionRecoveryContext["ptyLifecycle"]["kill"]>(() => {
    events.push("kill");
  });
  const waitForExit = vi.fn<PtyLifecycle["waitForExit"]>(async () => true);
  const failStructuredSession = vi.fn<InvalidSessionRecoveryContext["failStructuredSession"]>();
  const settleAfterStructuredDispose = vi.fn<
    InvalidSessionRecoveryContext["settleAfterStructuredDispose"]
  >(async () => {
    events.push("settle");
  });
  const primeProjectShellEnv = vi.fn<InvalidSessionRecoveryContext["primeProjectShellEnv"]>(
    async () => {
      events.push("prime");
    },
  );
  const resolveLaunchSpec = vi.fn<InvalidSessionRecoveryContext["resolveLaunchSpec"]>(
    (_location, argv) => {
      events.push("resolve");
      return {
        command: argv.binary,
        args: argv.args,
        ...(argv.cleanup ? { cleanup: argv.cleanup } : {}),
      };
    },
  );

  const context: InvalidSessionRecoveryContext = {
    spawnPipeline: {
      resolveMcpLaunchConfig,
      resolveMcpServersForLaunch,
      composeLaunchOptions,
      spawnThread,
    } as unknown as InvalidSessionRecoveryContext["spawnPipeline"],
    cliHookPlugin: {
      resolveCliHookPluginExtras,
    } as unknown as InvalidSessionRecoveryContext["cliHookPlugin"],
    outputPipeline: { clearSessionTimers },
    ptyLifecycle: { kill },
    retirement: new SessionRetirement(
      {
        kill,
        killShell: () => undefined,
        waitForExit,
      },
      settleAfterStructuredDispose,
    ),
    isCurrentSession: (candidate) => currentSession?.instanceId === candidate.instanceId,
    failStructuredSession,
    settleAfterStructuredDispose,
    primeProjectShellEnv,
    resolveLaunchSpec,
  };

  return {
    coordinator: new InvalidSessionRecoveryCoordinator(context),
    session,
    events,
    buildLaunchArgv,
    dispose,
    spawnThread,
    resolveMcpServersForLaunch,
    resolveCliHookPluginExtras,
    resolveLaunchSpec,
    settleAfterStructuredDispose,
    primeProjectShellEnv,
    kill,
    waitForExit,
    failStructuredSession,
    setCurrentSession(next: SessionRuntime | undefined) {
      currentSession = next;
    },
  };
}

describe("InvalidSessionRecoveryCoordinator", () => {
  it("refuses approved roots before retirement, argv building, or spawn", async () => {
    const harness = createHarness();
    const session: SessionRuntime = {
      ...harness.session,
      workspaceScope: {
        primaryLocation: LOGICAL_PROJECT_LOCATION,
        additionalDirectories: [{ kind: "windows", path: "C:\\extra" }],
        revision: 1,
      },
    };
    harness.setCurrentSession(session);
    await expect(harness.coordinator.recover(session)).rejects.toThrow("workspace directories");
    expect(harness.events).toEqual([]);
    expect(harness.spawnThread).not.toHaveBeenCalled();
  });
  it("disposes, settles, kills, and respawns without the stale session ref", async () => {
    const harness = createHarness();

    await harness.coordinator.recover(harness.session);

    expect(harness.events).toEqual([
      "clear",
      "dispose",
      "settle",
      "kill",
      "mcp",
      "hooks",
      "compose",
      "build",
      ...(shouldPrimeNativeProjectShellEnv(harness.session.projectLocation) ? ["prime"] : []),
      "resolve",
      "spawn",
    ]);
    expect(harness.spawnThread).toHaveBeenCalledTimes(1);
    const spawnInput = harness.spawnThread.mock.calls[0]![0];
    expect(spawnInput).not.toHaveProperty("sessionRef");
    expect(spawnInput.mcpLaunchSnapshot).toBe(harness.session.mcpLaunchSnapshot);
    expect(spawnInput.launchConfig).toEqual(CONFIG);
    expect(spawnInput.logicalProjectLocation).toEqual(LOGICAL_PROJECT_LOCATION);
    expect(spawnInput).toMatchObject({
      threadId: THREAD_ID,
      launchPrompt: "",
      extraEnv: { PORACODE_HOOK_URL: "http://127.0.0.1/hook" },
    });
  });

  it("returns the same in-flight recovery when the banner repeats", async () => {
    const harness = createHarness();
    let finishSettle: (() => void) | undefined;
    harness.settleAfterStructuredDispose.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishSettle = resolve;
        }),
    );

    const first = harness.coordinator.recover(harness.session);
    const second = harness.coordinator.recover(harness.session);

    expect(second).toBe(first);
    await vi.waitFor(() => expect(finishSettle).toBeTypeOf("function"));
    finishSettle?.();
    await first;
    expect(harness.spawnThread).toHaveBeenCalledTimes(1);
  });

  it("aborts before teardown when the session was already replaced", async () => {
    const harness = createHarness();
    harness.setCurrentSession(undefined);

    await harness.coordinator.recover(harness.session);

    expect(harness.dispose).not.toHaveBeenCalled();
    expect(harness.spawnThread).not.toHaveBeenCalled();
  });

  it("aborts after teardown when dispose replaced the session", async () => {
    const harness = createHarness();
    harness.dispose.mockImplementation(async () => {
      harness.events.push("dispose");
      harness.setCurrentSession(undefined);
    });

    await harness.coordinator.recover(harness.session);

    expect(harness.kill).toHaveBeenCalledTimes(1);
    expect(harness.resolveMcpServersForLaunch).not.toHaveBeenCalled();
    expect(harness.spawnThread).not.toHaveBeenCalled();
  });

  it("aborts before argv construction when hook resolution replaced the session", async () => {
    const harness = createHarness();
    harness.resolveCliHookPluginExtras.mockImplementation(async () => {
      harness.setCurrentSession(undefined);
      return { env: {}, extraArgs: [] };
    });

    await harness.coordinator.recover(harness.session);

    expect(harness.buildLaunchArgv).not.toHaveBeenCalled();
    expect(harness.spawnThread).not.toHaveBeenCalled();
  });

  it("aborts before spawn when pre-spawn priming replaced the session", async () => {
    const harness = createHarness();
    harness.session.logicalProjectLocation = PROJECT_LOCATION;
    harness.session.projectLocation = PROJECT_LOCATION;
    harness.primeProjectShellEnv.mockImplementation(async () => {
      harness.setCurrentSession(undefined);
    });

    await harness.coordinator.recover(harness.session);

    expect(harness.buildLaunchArgv).toHaveBeenCalledTimes(1);
    expect(harness.primeProjectShellEnv).toHaveBeenCalledTimes(1);
    expect(harness.spawnThread).not.toHaveBeenCalled();
  });

  it("disposes staged launch files when the session was replaced before spawn", async () => {
    const harness = createHarness();
    harness.session.logicalProjectLocation = PROJECT_LOCATION;
    harness.session.projectLocation = PROJECT_LOCATION;
    const cleanup = vi.fn<() => Promise<void>>(async () => {});
    harness.buildLaunchArgv.mockResolvedValue({
      binary: "recover-test",
      args: ["--fresh"],
      cleanup,
    });
    harness.primeProjectShellEnv.mockImplementation(async () => {
      harness.setCurrentSession(undefined);
    });

    await harness.coordinator.recover(harness.session);

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(harness.spawnThread).not.toHaveBeenCalled();
  });

  it("disposes staged launch files when resolveLaunchSpec rejects", async () => {
    const harness = createHarness();
    const cleanup = vi.fn<() => Promise<void>>(async () => {});
    harness.buildLaunchArgv.mockResolvedValue({
      binary: "recover-test",
      args: ["--fresh"],
      cleanup,
    });
    harness.resolveLaunchSpec.mockRejectedValue(new Error("unprepared WSL environment"));

    await expect(harness.coordinator.recover(harness.session)).rejects.toThrow(
      "unprepared WSL environment",
    );
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("disposes command cleanup when spawnThread throws", async () => {
    const harness = createHarness();
    const cleanup = vi.fn<() => Promise<void>>(async () => {});
    harness.buildLaunchArgv.mockResolvedValue({
      binary: "recover-test",
      args: ["--fresh"],
      cleanup,
    });
    harness.spawnThread.mockImplementation(() => {
      throw new Error("pty spawn failed");
    });

    await expect(harness.coordinator.recover(harness.session)).rejects.toThrow("pty spawn failed");
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("exposes launch failures through the awaitable recovery", async () => {
    const harness = createHarness();
    harness.resolveMcpServersForLaunch.mockRejectedValue(new Error("browser MCP unavailable"));

    await expect(harness.coordinator.recover(harness.session)).rejects.toThrow(
      "browser MCP unavailable",
    );
    expect(harness.spawnThread).not.toHaveBeenCalled();
  });

  it("reports a shared recovery failure only once when the banner repeats", async () => {
    const harness = createHarness();
    const error = new Error("browser MCP unavailable");
    harness.resolveMcpServersForLaunch.mockRejectedValue(error);

    const first = harness.coordinator.recover(harness.session);
    const second = harness.coordinator.recover(harness.session);

    expect(second).toBe(first);
    await expect(first).rejects.toBe(error);
    await expect(second).rejects.toBe(error);
    expect(harness.failStructuredSession).toHaveBeenCalledExactlyOnceWith(harness.session, error);
  });

  it("still kills the PTY and reports the failure when dispose rejects", async () => {
    const harness = createHarness();
    const error = new Error("structured dispose failed");
    harness.dispose.mockImplementation(async () => {
      harness.events.push("dispose");
      throw error;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await expect(harness.coordinator.recover(harness.session)).rejects.toBe(error);

      expect(harness.events).toEqual(["clear", "dispose", "kill"]);
      expect(harness.resolveMcpServersForLaunch).not.toHaveBeenCalled();
      expect(harness.spawnThread).not.toHaveBeenCalled();
      expect(harness.failStructuredSession).toHaveBeenCalledExactlyOnceWith(harness.session, error);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("structured session disposal failed"),
        error,
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("does not start a successor while the PTY exit is unconfirmed", async () => {
    const harness = createHarness();
    harness.session.pty = {} as unknown as NonNullable<SessionRuntime["pty"]>;
    harness.waitForExit.mockResolvedValue(false);

    await expect(harness.coordinator.recover(harness.session)).rejects.toThrow(
      "retirement was not confirmed",
    );

    expect(harness.events).toEqual(["clear", "dispose", "settle", "kill"]);
    expect(harness.resolveMcpServersForLaunch).not.toHaveBeenCalled();
    expect(harness.spawnThread).not.toHaveBeenCalled();
    expect(harness.failStructuredSession).toHaveBeenCalledExactlyOnceWith(
      harness.session,
      expect.objectContaining({
        message: expect.stringContaining("retirement was not confirmed"),
      }),
    );
  });
});
