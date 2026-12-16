import { STATUS_CACHE_VERSION } from "@/shared/agentStatusCache";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentStatus } from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import { encryptSecret } from "@/shared/secretStorage";
import type { AgentAdapter } from "../agents/base";

vi.mock("../agents/base", async (importActual) => {
  const actual = await importActual<typeof import("../agents/base")>();
  return {
    ...actual,
    primeExecutablePathCache: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    invalidateExecutablePathCache: vi.fn<() => void>(),
  };
});

vi.mock("../agents/base/processRuntime", () => ({
  resolveExecutablePathAsync: vi.fn<(command: string) => Promise<string | undefined>>(
    async (command) => command,
  ),
}));

import { invalidateExecutablePathCache } from "../agents/base";
import {
  AgentStatusService,
  detectWslAgentStatuses,
  type AgentStatusServiceOptions,
} from "./agentStatusService";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "poracode-agent-status-"));
  tempDirs.push(dir);
  return dir;
}

const originalProcessPlatform = process.platform;

afterEach(() => {
  Object.defineProperty(process, "platform", {
    value: originalProcessPlatform,
    configurable: true,
  });
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const capabilities: AgentStatus["capabilities"] = {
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
  settingDefs: [],
};

function makeStatus(): AgentStatus {
  return {
    kind: "codex",
    label: "Codex",
    installed: true,
    authState: "authenticated",
    capabilities,
  };
}

function makeAdapter(
  kind: string,
  label: string,
  detectInstall: AgentAdapter["detectInstall"],
): AgentAdapter {
  return {
    kind,
    label,
    capabilities,
    detectInstall,
    buildLaunchArgv: vi.fn<AgentAdapter["buildLaunchArgv"]>(),
    buildResumeArgv: vi.fn<AgentAdapter["buildResumeArgv"]>(),
    createInitialSessionRef: vi.fn<AgentAdapter["createInitialSessionRef"]>(() => undefined),
  } as unknown as AgentAdapter;
}

function makeService(
  detectInstall: AgentAdapter["detectInstall"],
  onStartupDetectionComplete?: AgentStatusServiceOptions["onStartupDetectionComplete"],
  initialCacheVersion?: number,
): {
  service: AgentStatusService;
  statusCachePath: string;
} {
  const dir = makeTempDir();
  const statusCachePath = join(dir, "agent-statuses.json");
  const adapter = makeAdapter("codex", "Codex", detectInstall);
  if (initialCacheVersion !== undefined) {
    writeFileSync(
      statusCachePath,
      JSON.stringify({
        version: initialCacheVersion,
        windows: [makeStatus()],
        wsl: [],
      }),
    );
  }

  return {
    service: new AgentStatusService({
      adapters: new Map([["codex", adapter]]),
      settingsPath: join(dir, "settings.json"),
      statusCachePath,
      emit: vi.fn<(event: SupervisorEvent) => void>(),
      ...(onStartupDetectionComplete ? { onStartupDetectionComplete } : {}),
    }),
    statusCachePath,
  };
}

function makeMultiAdapterService(
  adapters: AgentAdapter[],
  prepareWslEnvironment?: (distro: string) => Promise<void>,
  listWslDistros?: AgentStatusServiceOptions["listWslDistros"],
): {
  service: AgentStatusService;
  statusCachePath: string;
  settingsPath: string;
  emit: ReturnType<typeof vi.fn<(event: SupervisorEvent) => void>>;
} {
  const dir = makeTempDir();
  const statusCachePath = join(dir, "agent-statuses.json");
  const settingsPath = join(dir, "settings.json");
  const emit = vi.fn<(event: SupervisorEvent) => void>();
  const service = new AgentStatusService({
    adapters: new Map(adapters.map((a) => [a.kind, a])),
    settingsPath,
    statusCachePath,
    emit,
    ...(prepareWslEnvironment ? { prepareWslEnvironment } : {}),
    ...(listWslDistros ? { listWslDistros } : {}),
  });
  return { service, statusCachePath, settingsPath, emit };
}

describe("AgentStatusService", () => {
  it("uses the native host reader once and caches defensive copies", async () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    const deferred = Promise.withResolvers<unknown>();
    const listWslDistros = vi.fn<() => Promise<unknown>>(() => deferred.promise);
    const { service } = makeMultiAdapterService([], undefined, listWslDistros);
    const first = service.listWslDistros();
    const concurrent = service.listWslDistros();
    expect(listWslDistros).toHaveBeenCalledOnce();
    deferred.resolve(["Ubuntu", "Debian"]);
    const [firstResult, concurrentResult] = await Promise.all([first, concurrent]);
    expect(firstResult).toEqual(["Ubuntu", "Debian"]);
    expect(concurrentResult).toEqual(firstResult);
    firstResult.pop();
    await expect(service.listWslDistros()).resolves.toEqual(["Ubuntu", "Debian"]);
    expect(listWslDistros).toHaveBeenCalledOnce();
  });

  it("runs automatic startup detection only once across status reads", async () => {
    const probe = Promise.withResolvers<AgentStatus>();
    const detectInstall = vi.fn<AgentAdapter["detectInstall"]>().mockReturnValue(probe.promise);
    const onStartupDetectionComplete =
      vi.fn<NonNullable<AgentStatusServiceOptions["onStartupDetectionComplete"]>>();
    const { service, statusCachePath } = makeService(detectInstall, onStartupDetectionComplete);

    const first = await service.getAgentStatuses({ wslDistros: [] });

    expect(first).toEqual({ windows: [], wsl: [], fromCache: false });
    expect(onStartupDetectionComplete).not.toHaveBeenCalled();
    probe.resolve(makeStatus());
    await vi.waitFor(() => {
      expect(detectInstall).toHaveBeenCalledTimes(1);
      expect(existsSync(statusCachePath)).toBe(true);
      expect(onStartupDetectionComplete).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          windows: [expect.objectContaining(makeStatus())],
          wsl: [],
        }),
      );
    });

    const second = await service.getAgentStatuses({ wslDistros: [] });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(second.fromCache).toBe(true);
    expect(detectInstall).toHaveBeenCalledTimes(1);
    expect(onStartupDetectionComplete).toHaveBeenCalledOnce();
  });

  it("re-runs startup detection on a warm binary so auth and capabilities refresh", async () => {
    const executable = join(makeTempDir(), "codex");
    writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const firstDetect = vi.fn<AgentAdapter["detectInstall"]>().mockResolvedValue({
      ...makeStatus(),
      authState: "missing",
      version: "1.2.3",
    });
    const firstAdapter = makeAdapter("codex", "Codex", firstDetect);
    (firstAdapter as { binary: string }).binary = executable;
    const first = makeMultiAdapterService([firstAdapter]);
    await first.service.getAgentStatuses({ wslDistros: [] });
    await vi.waitFor(() => {
      expect(existsSync(`${first.statusCachePath}.binaries.json`)).toBe(true);
    });

    const refreshedCapabilities: AgentStatus["capabilities"] = {
      ...capabilities,
      modelEfforts: { model: ["low", "high"] },
    };
    const secondDetect = vi.fn<AgentAdapter["detectInstall"]>().mockResolvedValue({
      ...makeStatus(),
      authState: "authenticated",
      capabilities: refreshedCapabilities,
    });
    const secondAdapter = makeAdapter("codex", "Codex", secondDetect);
    (secondAdapter as { binary: string }).binary = executable;
    const completed = vi.fn<NonNullable<AgentStatusServiceOptions["onStartupDetectionComplete"]>>();
    const second = new AgentStatusService({
      adapters: new Map([["codex", secondAdapter]]),
      settingsPath: first.settingsPath,
      statusCachePath: first.statusCachePath,
      emit: vi.fn<(event: SupervisorEvent) => void>(),
      onStartupDetectionComplete: completed,
    });
    await second.getAgentStatuses({ wslDistros: [] });
    await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
    // The matching binary must not replay the previous accepted status: auth
    // and catalog probes still run, and their fresh results win.
    expect(secondDetect).toHaveBeenCalledOnce();
    const accepted = second.getCachedNativeStatus("codex");
    expect(accepted?.authState).toBe("authenticated");
    expect(accepted?.capabilities.modelEfforts).toEqual({ model: ["low", "high"] });
    // Only the version string may be reused when the fresh probe omits it.
    expect(accepted?.version).toBe("1.2.3");
    expect(second.getCachedVersion("codex")).toBe("1.2.3");
  });

  it.each(["startup", "update", "rediscover"])(
    "replaces cached reasoning capabilities after %s discovery",
    async (trigger) => {
      const stale = makeStatus();
      const fresh = {
        ...stale,
        capabilities: {
          ...capabilities,
          modelEfforts: { model: ["low", "high"] },
        },
      };
      const detectInstall = vi.fn<AgentAdapter["detectInstall"]>().mockResolvedValue(stale);
      const fixture = makeService(detectInstall);
      await fixture.service.refreshAgentStatuses({ wslDistros: [] });
      detectInstall.mockResolvedValue(fresh);
      const service =
        trigger === "startup"
          ? new AgentStatusService({
              adapters: new Map([["codex", makeAdapter("codex", "Codex", detectInstall)]]),
              settingsPath: join(dirname(fixture.statusCachePath), "settings.json"),
              statusCachePath: fixture.statusCachePath,
              emit: vi.fn<(event: SupervisorEvent) => void>(),
            })
          : fixture.service;
      if (trigger === "startup") {
        await service.getAgentStatuses({ wslDistros: [] });
      } else {
        await service.refreshAgentStatuses({
          wslDistros: [],
          ...(trigger === "update" ? { scope: { agentKinds: ["codex"] } } : {}),
        });
      }
      await vi.waitFor(() => {
        const saved = JSON.parse(readFileSync(fixture.statusCachePath, "utf8")) as {
          windows: AgentStatus[];
        };
        expect(saved.windows[0]?.capabilities.modelEfforts).toEqual({
          model: ["low", "high"],
        });
      });
      expect(service.getCachedCapabilities("codex")?.modelEfforts).toEqual({
        model: ["low", "high"],
      });
      expect(detectInstall).toHaveBeenCalledTimes(2);
    },
  );

  it("distinguishes a missing status cache from a cached unavailable provider", async () => {
    const detectInstall = vi
      .fn<AgentAdapter["detectInstall"]>()
      .mockResolvedValue({ ...makeStatus(), authState: "missing" });
    const { service } = makeService(detectInstall);

    expect(service.getCachedCapabilities("codex")).toBeUndefined();
    await service.refreshAgentStatuses({ wslDistros: [] });
    expect(service.getCachedCapabilities("codex")).toBeNull();
  });

  it("runs startup detection again when a new WSL distro is requested", async () => {
    const detectInstall = vi.fn<AgentAdapter["detectInstall"]>().mockResolvedValue(makeStatus());
    const adapter = makeAdapter("codex", "Codex", detectInstall);
    const prepareWslEnvironment = vi
      .fn<(distro: string) => Promise<void>>()
      .mockResolvedValue(undefined);
    const { service, emit } = makeMultiAdapterService([adapter], prepareWslEnvironment);

    await service.getAgentStatuses({ wslDistros: [] });
    await vi.waitFor(() => {
      expect(detectInstall).toHaveBeenCalledTimes(1);
    });
    expect(prepareWslEnvironment).not.toHaveBeenCalled();

    await service.getAgentStatuses({ wslDistros: ["Ubuntu"] });

    await vi.waitFor(() => {
      expect(detectInstall).toHaveBeenCalledTimes(3);
    });
    expect(prepareWslEnvironment).toHaveBeenCalledExactlyOnceWith("Ubuntu");
    const detected = emit.mock.calls
      .map(([event]) => event)
      .filter((event) => event.type === "agent-detected")
      .map((event) => event.status);
    expect(detected).toContainEqual(
      expect.objectContaining({
        kind: "codex",
        envKind: "wsl",
        envDistro: "Ubuntu",
      }),
    );
  });

  it.each(["full", "cold-native", "scoped-default", "scoped-native", "scoped-wsl"])(
    "prepares exactly the WSL environments resolved for %s discovery",
    async (mode) => {
      const prepareWslEnvironment = vi
        .fn<(distro: string) => Promise<void>>()
        .mockResolvedValue(undefined);
      const preparedAtProbe: boolean[] = [];
      const detectInstall = vi.fn<AgentAdapter["detectInstall"]>(async (ctx) => {
        if (ctx?.envKind === "wsl")
          preparedAtProbe.push(prepareWslEnvironment.mock.calls.length > 0);
        return makeStatus();
      });
      const { service } = makeMultiAdapterService(
        [makeAdapter("codex", "Codex", detectInstall)],
        prepareWslEnvironment,
      );
      if (mode.startsWith("scoped")) await service.refreshAgentStatuses({ wslDistros: [] });
      const envs =
        mode === "scoped-wsl"
          ? [{ kind: "wsl" as const, distro: "Ubuntu" }]
          : mode.endsWith("native")
            ? [{ kind: "native" as const }]
            : [];

      await service.refreshAgentStatuses({
        wslDistros: mode === "scoped-wsl" ? [] : ["Ubuntu"],
        ...(mode !== "full" ? { scope: { agentKinds: ["codex"], envs } } : {}),
      });

      expect(prepareWslEnvironment.mock.calls).toEqual(mode.endsWith("native") ? [] : [["Ubuntu"]]);
      expect(preparedAtProbe).toEqual(mode.endsWith("native") ? [] : [true]);
    },
  );

  it("does not begin WSL probes after discovery is cancelled during preparation", async () => {
    const preparation = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const prepareWslEnvironment = vi.fn<(distro: string) => Promise<void>>(() => {
      started.resolve();
      return preparation.promise;
    });
    const detectInstall = vi.fn<AgentAdapter["detectInstall"]>().mockResolvedValue(makeStatus());
    const { service, emit } = makeMultiAdapterService(
      [makeAdapter("codex", "Codex", detectInstall)],
      prepareWslEnvironment,
    );
    const refresh = service
      .refreshAgentStatuses({ wslDistros: ["Ubuntu"] })
      .catch((error) => error);
    await started.promise;

    service.cancelAgentDiscovery();
    await expect(refresh).resolves.toMatchObject({
      message: "Agent discovery cancelled",
    });
    preparation.resolve();
    await new Promise((resolve) => setImmediate(resolve));

    expect(detectInstall.mock.calls.every(([ctx]) => ctx?.envKind !== "wsl")).toBe(true);
    expect(
      emit.mock.calls.some(
        ([event]) => event.type === "agent-detected" && event.status.envKind === "wsl",
      ),
    ).toBe(false);
  });

  it("keeps explicit refresh able to probe again", async () => {
    const detectInstall = vi.fn<AgentAdapter["detectInstall"]>().mockResolvedValue(makeStatus());
    const { service } = makeService(detectInstall);

    await service.getAgentStatuses({ wslDistros: [] });
    await vi.waitFor(() => {
      expect(detectInstall).toHaveBeenCalledTimes(1);
    });

    await service.refreshAgentStatuses({ wslDistros: [] });

    expect(detectInstall).toHaveBeenCalledTimes(2);
  });

  it.each([35, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66])(
    "invalidates the previous model catalog cache generation v%i",
    async (version) => {
      const detectInstall = vi.fn<AgentAdapter["detectInstall"]>();
      const { service } = makeService(detectInstall, undefined, version);
      await service.ready;
      expect(STATUS_CACHE_VERSION).toBe(91);
      expect(service.getCachedCapabilities("codex")).toBeUndefined();
    },
  );

  it("invalidates v90 cached codex defaults and accepts the current generation v91", async () => {
    const staleDetect = vi.fn<AgentAdapter["detectInstall"]>();
    const stale = makeService(staleDetect, undefined, 90);
    await stale.service.ready;
    expect(stale.service.getCachedCapabilities("codex")).toBeUndefined();

    const detectInstall = vi.fn<AgentAdapter["detectInstall"]>();
    const { service } = makeService(detectInstall, undefined, 91);
    await service.ready;
    expect(STATUS_CACHE_VERSION).toBe(91);
    expect(service.getCachedCapabilities("codex")).toEqual(capabilities);
  });

  it("keeps serving the last-known inventory while rewriting the disk cache during a full refresh", async () => {
    const detectInstall = vi.fn<AgentAdapter["detectInstall"]>().mockResolvedValue({
      ...makeStatus(),
      capabilities: {
        ...capabilities,
        models: [{ id: "stale", label: "Stale" }],
      },
    });
    const { service, statusCachePath } = makeService(detectInstall);

    await service.refreshAgentStatuses({ wslDistros: ["Ubuntu"] });
    expect(existsSync(statusCachePath)).toBe(true);

    expect(service.getCachedCapabilities("codex")?.models.map((model) => model.id)).toEqual([
      "stale",
    ]);

    detectInstall.mockClear();
    detectInstall.mockImplementation(async () => {
      expect(existsSync(statusCachePath)).toBe(false);
      expect(service.getCachedCapabilities("codex")?.models.map((model) => model.id)).toEqual([
        "stale",
      ]);
      // A second client or a reconnect can read the same inventory mid-refresh.
      const response = await service.getAgentStatuses({ wslDistros: [] });
      expect(response.windows[0]?.capabilities.models.map((model) => model.id)).toEqual(["stale"]);
      return {
        ...makeStatus(),
        capabilities: {
          ...capabilities,
          models: [{ id: "fresh", label: "Fresh" }],
        },
      };
    });

    await service.refreshAgentStatuses({ wslDistros: [] });

    expect(detectInstall).toHaveBeenCalledTimes(1);
    const cached = JSON.parse(readFileSync(statusCachePath, "utf8")) as {
      windows: AgentStatus[];
      wsl: AgentStatus[];
    };
    expect(cached.windows[0]?.capabilities.models.map((model) => model.id)).toEqual(["fresh"]);
    expect(cached.wsl[0]?.capabilities.models.map((model) => model.id)).toEqual(["stale"]);
    expect(service.getCachedCapabilities("codex")?.models.map((model) => model.id)).toEqual([
      "fresh",
    ]);
  });

  it("busts the binary-path cache on explicit refresh but not on passive reads", async () => {
    const detectInstall = vi.fn<AgentAdapter["detectInstall"]>().mockResolvedValue(makeStatus());
    const { service } = makeService(detectInstall);
    vi.mocked(invalidateExecutablePathCache).mockClear();

    // Passive read must keep serving from the TTL cache — no invalidation.
    await service.getAgentStatuses({ wslDistros: [] });
    expect(invalidateExecutablePathCache).not.toHaveBeenCalled();

    // Explicit full refresh re-reads PATH (e.g. after an install adds a binary).
    await service.refreshAgentStatuses({ wslDistros: [] });
    expect(invalidateExecutablePathCache).toHaveBeenCalledTimes(1);

    // Scoped refresh (the post-install path) must invalidate too.
    await service.refreshAgentStatuses({
      wslDistros: [],
      scope: { agentKinds: ["codex"] },
    });
    expect(invalidateExecutablePathCache).toHaveBeenCalledTimes(2);
  });

  it("does not auto-probe after an explicit refresh already ran", async () => {
    const detectInstall = vi.fn<AgentAdapter["detectInstall"]>().mockResolvedValue(makeStatus());
    const { service } = makeService(detectInstall);

    await service.refreshAgentStatuses({ wslDistros: [] });
    await service.getAgentStatuses({ wslDistros: [] });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(detectInstall).toHaveBeenCalledTimes(1);
  });

  it("exposes cached native and WSL versions for projection compatibility checks", async () => {
    const detectInstall = vi
      .fn<AgentAdapter["detectInstall"]>()
      .mockResolvedValue({ ...makeStatus(), version: "2.1.203" });
    const { service } = makeService(detectInstall);

    expect(service.getCachedVersion("codex")).toBeUndefined();
    await service.refreshAgentStatuses({ wslDistros: ["Ubuntu"] });

    expect(service.getCachedVersion("codex")).toBe("2.1.203");
    expect(service.getCachedVersion("codex", "Ubuntu")).toBe("2.1.203");
  });

  it("scoped refresh probes only the requested adapter and merges into the cache", async () => {
    const codexStatus: AgentStatus = {
      ...makeStatus(),
      kind: "codex",
      label: "Codex",
    };
    const claudeStatus: AgentStatus = {
      ...makeStatus(),
      kind: "claude",
      label: "Claude",
    };
    const codexDetect = vi.fn<AgentAdapter["detectInstall"]>().mockResolvedValue(codexStatus);
    const claudeDetect = vi.fn<AgentAdapter["detectInstall"]>().mockResolvedValue(claudeStatus);
    const codexAdapter = makeAdapter("codex", "Codex", codexDetect);
    const claudeAdapter = makeAdapter("claude", "Claude", claudeDetect);
    const { service, emit } = makeMultiAdapterService([codexAdapter, claudeAdapter]);

    // Seed the cache with a baseline full detection.
    await service.refreshAgentStatuses({ wslDistros: [] });
    expect(codexDetect).toHaveBeenCalledTimes(1);
    expect(claudeDetect).toHaveBeenCalledTimes(1);
    emit.mockClear();

    // Updated codex status — only codex should be re-probed.
    codexDetect.mockResolvedValueOnce({
      ...codexStatus,
      authState: "missing",
      loginCommand: "codex login",
    });

    const response = await service.refreshAgentStatuses({
      wslDistros: [],
      scope: { agentKinds: ["codex"] },
    });

    expect(codexDetect).toHaveBeenCalledTimes(2);
    expect(claudeDetect).toHaveBeenCalledTimes(1);

    const all = [...response.windows, ...response.wsl];
    const merged = all.find((s) => s.kind === "codex");
    expect(merged?.authState).toBe("missing");
    expect(merged?.loginCommand).toBe("codex login");
    expect(all.some((s) => s.kind === "claude")).toBe(true);

    // Scoped path streams a per-status update event, not the terminal lists.
    const updates = emit.mock.calls.filter(([e]) => e.type === "agent-status-updated");
    expect(updates).toHaveLength(1);
    const terminal = emit.mock.calls.filter(
      ([e]) => e.type === "windows-agent-statuses" || e.type === "wsl-agent-statuses",
    );
    expect(terminal).toHaveLength(0);
  });

  it("streams WSL agent detection events during full detection", async () => {
    const detectInstall = vi.fn<AgentAdapter["detectInstall"]>().mockResolvedValue(makeStatus());
    const adapter = makeAdapter("codex", "Codex", detectInstall);
    const { service, emit } = makeMultiAdapterService([adapter]);

    await service.refreshAgentStatuses({ wslDistros: ["Ubuntu"] });

    const detected = emit.mock.calls
      .map(([event]) => event)
      .filter((event) => event.type === "agent-detected")
      .map((event) => event.status);
    expect(detected).toContainEqual(
      expect.objectContaining({
        kind: "codex",
        envKind: "wsl",
        envDistro: "Ubuntu",
      }),
    );
  });

  it("aborts the underlying WSL probe when its launch deadline expires", async () => {
    vi.useFakeTimers();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let signal: AbortSignal | undefined;
    const detectInstall = vi.fn<AgentAdapter["detectInstall"]>((ctx) => {
      signal = ctx?.signal;
      return new Promise(() => undefined);
    });
    const adapter = makeAdapter("codex", "Codex", detectInstall);

    try {
      const pending = detectWslAgentStatuses([adapter], ["Ubuntu"]);
      await vi.advanceTimersByTimeAsync(60_000);
      const statuses = await pending;

      expect(signal?.aborted).toBe(true);
      expect(statuses).toEqual([
        expect.objectContaining({
          kind: "codex",
          installed: false,
          envKind: "wsl",
          envDistro: "Ubuntu",
        }),
      ]);
    } finally {
      error.mockRestore();
      vi.useRealTimers();
    }
  });

  it("passes provider settings to native, WSL, and scoped detection", async () => {
    const detectInstall = vi.fn<AgentAdapter["detectInstall"]>().mockResolvedValue(makeStatus());
    const adapter = makeAdapter("grok", "Grok Build", detectInstall);
    const { service, settingsPath } = makeMultiAdapterService([adapter]);
    const initialSettings = {
      sdkApiKey: "sdk-key",
    };
    const storedInitialSettings = {
      ...initialSettings,
      sdkApiKey: encryptSecret(dirname(settingsPath), initialSettings.sdkApiKey),
    };
    writeFileSync(
      settingsPath,
      JSON.stringify({
        agentSettings: {
          cursor: { ...storedInitialSettings, structuredRuntime: "sdk" },
        },
      }),
      "utf8",
    );

    await service.refreshAgentStatuses({ wslDistros: ["Ubuntu"] });

    expect(detectInstall).toHaveBeenCalledWith({
      envKind: process.platform === "win32" ? "windows" : "posix",
      agentSettings: initialSettings,
      signal: expect.any(AbortSignal),
    });
    expect(detectInstall).toHaveBeenCalledWith(
      expect.objectContaining({
        envKind: "wsl",
        wslDistro: "Ubuntu",
        agentSettings: initialSettings,
        signal: expect.any(AbortSignal),
      }),
    );

    const updatedSettings = {
      sdkApiKey: "updated-sdk-key",
    };
    const storedUpdatedSettings = {
      ...updatedSettings,
      sdkApiKey: encryptSecret(dirname(settingsPath), updatedSettings.sdkApiKey),
    };
    writeFileSync(
      settingsPath,
      JSON.stringify({ agentSettings: { grok: storedUpdatedSettings } }),
      "utf8",
    );
    detectInstall.mockClear();

    await service.refreshAgentStatuses({
      wslDistros: ["Ubuntu"],
      scope: {
        agentKinds: ["grok"],
        envs: [{ kind: "wsl", distro: "Ubuntu" }],
      },
    });

    expect(detectInstall).toHaveBeenCalledExactlyOnceWith({
      envKind: "wsl",
      wslDistro: "Ubuntu",
      agentSettings: updatedSettings,
      signal: expect.any(AbortSignal),
    });
  });

  describe("startup discovery hint", () => {
    const originalPlatform = process.platform;

    function useStartupSignals(
      platform: NodeJS.Platform,
      signals: { isDev?: string; devServerUrl?: string },
    ): void {
      Object.defineProperty(process, "platform", {
        value: platform,
        configurable: true,
      });
      vi.stubEnv("PORACODE_IS_DEV", signals.isDev ?? "");
      vi.stubEnv("VITE_DEV_SERVER_URL", signals.devServerUrl ?? "");
    }

    afterEach(() => {
      Object.defineProperty(process, "platform", {
        value: originalPlatform,
        configurable: true,
      });
      vi.unstubAllEnvs();
    });

    it("supplies a cold hint only to the native target of a macOS dev startup sweep", async () => {
      useStartupSignals("darwin", { isDev: "1" });
      const detectInstall = vi.fn<AgentAdapter["detectInstall"]>().mockResolvedValue(makeStatus());
      const { service } = makeMultiAdapterService([makeAdapter("codex", "Codex", detectInstall)]);

      await service.getAgentStatuses({ wslDistros: ["Ubuntu"] });
      await vi.waitFor(() => {
        expect(detectInstall).toHaveBeenCalledTimes(2);
      });

      const native = detectInstall.mock.calls.find(([ctx]) => ctx?.envKind === "posix")?.[0];
      const wsl = detectInstall.mock.calls.find(([ctx]) => ctx?.envKind === "wsl")?.[0];
      expect(native?.startupDiscovery).toEqual({});
      expect(wsl?.startupDiscovery).toBeUndefined();
    });

    it("supplies the previous accepted native status on a warm macOS dev startup", async () => {
      useStartupSignals("darwin", { devServerUrl: "http://localhost:5173" });
      const detectInstall = vi.fn<AgentAdapter["detectInstall"]>().mockResolvedValue(makeStatus());
      const { service } = makeService(detectInstall, undefined, STATUS_CACHE_VERSION);

      await service.getAgentStatuses({ wslDistros: [] });
      await vi.waitFor(() => {
        expect(detectInstall).toHaveBeenCalledTimes(1);
      });

      expect(detectInstall.mock.calls[0]?.[0]?.startupDiscovery).toEqual({
        previousStatus: expect.objectContaining({
          kind: "codex",
          installed: true,
          capabilities,
        }),
      });
    });

    it.each<[string, NodeJS.Platform, { isDev?: string; devServerUrl?: string }]>([
      ["production", "darwin", {}],
      ["non-macOS dev", "linux", { isDev: "1" }],
      ["non-macOS dev server", "win32", { devServerUrl: "http://localhost:5173" }],
    ])("does not supply the hint for %s startup", async (_label, platform, signals) => {
      useStartupSignals(platform, signals);
      const detectInstall = vi.fn<AgentAdapter["detectInstall"]>().mockResolvedValue(makeStatus());
      const { service } = makeService(detectInstall);

      await service.getAgentStatuses({ wslDistros: [] });
      await vi.waitFor(() => {
        expect(detectInstall).toHaveBeenCalledTimes(1);
      });

      expect(detectInstall.mock.calls[0]?.[0]?.startupDiscovery).toBeUndefined();
    });

    it("does not let a passive macOS dev sweep take a target from a scoped native refresh", async () => {
      useStartupSignals("darwin", { isDev: "1" });
      const scopedProbe = Promise.withResolvers<AgentStatus>();
      const detectInstall = vi
        .fn<AgentAdapter["detectInstall"]>()
        .mockReturnValueOnce(scopedProbe.promise)
        .mockResolvedValue(makeStatus());
      const onStartupDetectionComplete =
        vi.fn<NonNullable<AgentStatusServiceOptions["onStartupDetectionComplete"]>>();
      const { service, statusCachePath } = makeService(detectInstall, onStartupDetectionComplete);

      const scopedRefresh = service.refreshAgentStatuses({
        wslDistros: [],
        scope: { agentKinds: ["codex"], envs: [{ kind: "native" }] },
      });
      await vi.waitFor(() => expect(detectInstall).toHaveBeenCalledOnce());

      // The first passive read arrives while the explicit scoped native probe
      // is still running. It must leave that target with the scoped job.
      await service.getAgentStatuses({ wslDistros: [] });

      scopedProbe.resolve({
        ...makeStatus(),
        capabilities: {
          ...capabilities,
          models: [{ id: "live", label: "Live" }],
        },
      });
      await scopedRefresh;
      await vi.waitFor(() => expect(onStartupDetectionComplete).toHaveBeenCalledOnce());

      expect(detectInstall).toHaveBeenCalledOnce();
      const cached = JSON.parse(readFileSync(statusCachePath, "utf8")) as {
        windows: AgentStatus[];
      };
      expect(cached.windows[0]?.capabilities.models.map((model) => model.id)).toEqual(["live"]);
      expect(service.getCachedCapabilities("codex")?.models.map((model) => model.id)).toEqual([
        "live",
      ]);
    });

    it("never supplies the hint to explicit full, scoped, or selected probes", async () => {
      useStartupSignals("darwin", { isDev: "1" });
      const detectInstall = vi.fn<AgentAdapter["detectInstall"]>().mockResolvedValue(makeStatus());
      const { service } = makeService(detectInstall);

      await service.refreshAgentStatuses({ wslDistros: [] });
      await service.refreshAgentStatuses({
        wslDistros: [],
        scope: { agentKinds: ["codex"] },
      });
      await service.probeSelectedAgent({ version: 1, agentKind: "codex" });

      expect(detectInstall).toHaveBeenCalledTimes(3);
      for (const [ctx] of detectInstall.mock.calls) {
        expect(ctx?.startupDiscovery).toBeUndefined();
      }
    });
  });
});
