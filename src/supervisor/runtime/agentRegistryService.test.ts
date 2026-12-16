import { createGrokAdapter } from "../agents/grok";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentKind,
  AgentStatus,
  GetLatestAgentVersionResult,
  NpmPackageVersionQuery,
} from "@/shared/contracts";
import { defaultSharedSettings } from "@/shared/settings";
import type { AgentAdapter } from "../agents/base";
import type { AgentStatusService } from "./agentStatusService";
import type { SupervisorSharedSettingsCache } from "./supervisorSharedSettings";

const readDetectedVersionMock = vi.hoisted(() =>
  vi.fn<typeof import("../agents/base").readDetectedVersion>(),
);
const detectProbeLocationMock = vi.hoisted(() =>
  vi.fn<typeof import("../agents/base").detectProbeLocation>(),
);
const runUpdateCommandWithFallbackMock = vi.hoisted(() =>
  vi.fn<typeof import("../agents/updateAgent").runUpdateCommandWithFallback>(),
);
const acpRegistryMocks = vi.hoisted(() => ({
  fetchAcpRegistry: vi.fn<typeof import("../agents/acpRegistry").fetchAcpRegistry>(),
  backfillAcpRegistryAgentIcons:
    vi.fn<typeof import("../agents/acpRegistry").backfillAcpRegistryAgentIcons>(),
  autoUpdateAcpRegistryAgents:
    vi.fn<typeof import("../agents/acpRegistry").autoUpdateAcpRegistryAgents>(),
  cacheLocalAcpRegistryIcons:
    vi.fn<typeof import("../agents/acpRegistry").cacheLocalAcpRegistryIcons>(),
  installAcpRegistryAgent: vi.fn<typeof import("../agents/acpRegistry").installAcpRegistryAgent>(),
  readAcpRegistrySettings: vi.fn<typeof import("../agents/acpRegistry").readAcpRegistrySettings>(),
  removeAcpRegistryAgent: vi.fn<typeof import("../agents/acpRegistry").removeAcpRegistryAgent>(),
  pruneWslAcpRegistryPendingDeletes:
    vi.fn<typeof import("../agents/acpRegistry").pruneWslAcpRegistryPendingDeletes>(),
  repairAcpRegistryInstallLayouts:
    vi.fn<typeof import("../agents/acpRegistry").repairAcpRegistryInstallLayouts>(),
  pruneAcpRegistryPendingDeletes:
    vi.fn<typeof import("../agents/acpRegistryInstallDir").pruneAcpRegistryPendingDeletes>(),
}));

const getLatestVersionForAdapterMock = vi.hoisted(() =>
  vi.fn<typeof import("../agents/updateAgent").getLatestVersionForAdapter>(),
);
const getLatestSupportedNpmPackageVersionMock = vi.hoisted(() =>
  vi.fn<(query: NpmPackageVersionQuery) => Promise<GetLatestAgentVersionResult>>(),
);

vi.mock("../agents/base", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/base")>();
  return {
    ...actual,
    detectProbeLocation: detectProbeLocationMock,
    readDetectedVersion: readDetectedVersionMock,
  };
});

vi.mock("../agents/updateAgent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/updateAgent")>();
  return {
    ...actual,
    runUpdateCommandWithFallback: runUpdateCommandWithFallbackMock,
    getLatestVersionForAdapter: getLatestVersionForAdapterMock,
    getLatestSupportedNpmPackageVersion: getLatestSupportedNpmPackageVersionMock,
  };
});

vi.mock("../agents/acpRegistry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/acpRegistry")>();
  return {
    ...actual,
    fetchAcpRegistry: acpRegistryMocks.fetchAcpRegistry,
    backfillAcpRegistryAgentIcons: acpRegistryMocks.backfillAcpRegistryAgentIcons,
    autoUpdateAcpRegistryAgents: acpRegistryMocks.autoUpdateAcpRegistryAgents,
    cacheLocalAcpRegistryIcons: acpRegistryMocks.cacheLocalAcpRegistryIcons,
    installAcpRegistryAgent: acpRegistryMocks.installAcpRegistryAgent,
    readAcpRegistrySettings: acpRegistryMocks.readAcpRegistrySettings,
    removeAcpRegistryAgent: acpRegistryMocks.removeAcpRegistryAgent,
    pruneWslAcpRegistryPendingDeletes: acpRegistryMocks.pruneWslAcpRegistryPendingDeletes,
    repairAcpRegistryInstallLayouts: acpRegistryMocks.repairAcpRegistryInstallLayouts,
  };
});

vi.mock("../agents/acpRegistryInstallDir", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/acpRegistryInstallDir")>();
  return {
    ...actual,
    pruneAcpRegistryPendingDeletes: acpRegistryMocks.pruneAcpRegistryPendingDeletes,
  };
});

vi.mock("../agents/publicRegistryTransport", () => ({
  fetchPublicRegistry: async (request: {
    source: string;
    target?: string;
    url?: string;
  }): Promise<{ status: number; body: Buffer }> => {
    const target = request.target ? encodeURIComponent(request.target) : "";
    const url =
      request.source === "agent-version"
        ? request.url
        : request.source === "homebrew-cask"
          ? `https://raw.githubusercontent.com/Homebrew/homebrew-cask/HEAD/Casks/${request.target?.[0]?.toLowerCase()}/${target}.rb`
          : request.source === "homebrew-formula"
            ? `https://formulae.brew.sh/api/formula/${target}.json`
            : request.source === "npm-versions"
              ? `https://registry.npmjs.org/${target}`
              : `https://registry.npmjs.org/${target}/latest`;
    if (!url) throw new Error(`Missing URL for registry source ${request.source}`);
    const response = await fetch(url);
    const shaped = response as Response & {
      json?: () => Promise<unknown>;
      text?: () => Promise<string>;
    };
    const body =
      typeof shaped.arrayBuffer === "function"
        ? Buffer.from(await shaped.arrayBuffer())
        : typeof shaped.json === "function"
          ? Buffer.from(JSON.stringify(await shaped.json()) ?? "null")
          : Buffer.from((await shaped.text?.()) ?? "");
    return { status: response.status ?? (response.ok ? 200 : 500), body };
  },
}));

// A fictional provider that adopts an ACP registry artifact as its chat
// runtime. No built-in provider declares `firstClassAcpRegistryId` anymore —
// the standalone Antigravity ACP artifact that used to be the one adopter is
// retired — but the service-level install routing, auto-install sweep, and
// backoff machinery is generic. Appending this adapter to every registry
// build keeps that machinery exercised end-to-end; the constant identity and
// input key mean rebuilds never replace it.
const firstClassFixture = vi.hoisted(() => {
  const adapter = {
    kind: "fixture-first-class",
    label: "Fixture First-Class",
    binary: "fixture-first-class",
    firstClassAcpRegistryId: "fixture-chat-runtime",
    detectInstall: vi.fn<AgentAdapter["detectInstall"]>(),
    buildLaunchArgv: vi.fn<AgentAdapter["buildLaunchArgv"]>(),
    buildResumeArgv: vi.fn<AgentAdapter["buildResumeArgv"]>(),
    createInitialSessionRef: vi.fn<AgentAdapter["createInitialSessionRef"]>(() => undefined),
  };
  return { adapter, kind: "fixture-first-class", registryId: "fixture-chat-runtime" };
});

vi.mock("../agents/registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/registry")>();
  return {
    ...actual,
    buildAgentRegistryEntries: (
      userInstances: Parameters<typeof actual.buildAgentRegistryEntries>[0],
    ): ReturnType<typeof actual.buildAgentRegistryEntries> => [
      ...actual.buildAgentRegistryEntries(userInstances),
      {
        adapter: firstClassFixture.adapter as unknown as import("../agents/base").AgentAdapter,
        inputKey: "fixture-first-class",
      },
    ],
  };
});

import { AgentRegistryService } from "./agentRegistryService";
import { fileSettingsWriter } from "./supervisorSettingsWriter.testFixtures";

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

describe("AgentRegistryService.updateAgentBinary", () => {
  it("awaits a fresh scoped WSL status before running the updater", async () => {
    const status: AgentStatus = {
      kind: "opencode",
      label: "OpenCode",
      installed: true,
      version: "1.17.7",
      executablePath: "/home/test/.opencode/bin/opencode",
      authState: "authenticated",
      capabilities,
      envKind: "wsl",
      envDistro: "Ubuntu",
    };
    const adapter = {
      kind: "opencode",
      label: "OpenCode",
      capabilities,
      detectInstall: vi.fn<AgentAdapter["detectInstall"]>(),
      buildLaunchArgv: vi.fn<AgentAdapter["buildLaunchArgv"]>(),
      buildResumeArgv: vi.fn<AgentAdapter["buildResumeArgv"]>(),
      createInitialSessionRef: vi.fn<AgentAdapter["createInitialSessionRef"]>(() => undefined),
    } as unknown as AgentAdapter;
    const refreshAgentStatuses = vi
      .fn<AgentStatusService["refreshAgentStatuses"]>()
      .mockResolvedValue({
        windows: [],
        wsl: [status],
        fromCache: false,
      });
    const getAgentStatuses = vi.fn<AgentStatusService["getAgentStatuses"]>();
    const listWslDistros = vi.fn<AgentStatusService["listWslDistros"]>();
    const agentStatusService = {
      reconcileAgentRegistry: vi.fn<(kinds: readonly string[]) => void>(),
      refreshAgentStatuses,
      getAgentStatuses,
      listWslDistros,
    } as unknown as AgentStatusService;
    const service = new AgentRegistryService({
      adapters: new Map([["opencode", adapter]]),
      settingsPath: "C:\\data\\settings.json",
      settingsWriter: fileSettingsWriter("C:\\data\\settings.json"),
      baseDir: "C:\\data",
      acpIconsDir: "C:\\data\\icons",
      sharedSettingsCache: {
        invalidate: vi.fn<SupervisorSharedSettingsCache["invalidate"]>(),
      } as unknown as SupervisorSharedSettingsCache,
      getAgentStatusService: () => agentStatusService,
      getActiveWslProjectDistros: () => [],
      closeThreadsForAgentKind: vi.fn<(agentKind: AgentKind) => Promise<void>>(async () => {}),
    });
    runUpdateCommandWithFallbackMock.mockResolvedValue({
      ok: false,
      strategy: "built-in",
      output: "command failed",
    });

    const result = await service.updateAgentBinary({
      agentKind: "opencode",
      envKind: "wsl",
      wslDistro: "Ubuntu",
    });

    expect(refreshAgentStatuses).toHaveBeenCalledWith({
      wslDistros: ["Ubuntu"],
      scope: {
        agentKinds: ["opencode"],
        envs: [{ kind: "wsl", distro: "Ubuntu" }],
      },
    });
    expect(getAgentStatuses).not.toHaveBeenCalled();
    expect(listWslDistros).not.toHaveBeenCalled();
    expect(runUpdateCommandWithFallbackMock).toHaveBeenCalledWith(adapter, status, {
      envKind: "wsl",
      wslDistro: "Ubuntu",
      baseDir: "C:\\data",
    });
    expect(result).toEqual({
      ok: false,
      strategy: "built-in",
      output: "command failed",
    });
  });

  it("refreshes every detected provider profile that resolves to the updated executable", async () => {
    const status: AgentStatus = {
      kind: "claude:work",
      label: "Claude Work",
      installed: true,
      version: "1.0.0",
      executablePath: "/usr/local/bin/claude",
      authState: "authenticated",
      capabilities,
      envKind: "posix",
    };
    const makeAdapter = (kind: AgentAdapter["kind"], label: string) =>
      ({
        kind,
        label,
        binary: "claude",
        capabilities,
        detectInstall: vi.fn<AgentAdapter["detectInstall"]>(),
        buildLaunchArgv: vi.fn<AgentAdapter["buildLaunchArgv"]>(),
        buildResumeArgv: vi.fn<AgentAdapter["buildResumeArgv"]>(),
        createInitialSessionRef: vi.fn<AgentAdapter["createInitialSessionRef"]>(() => undefined),
      }) as unknown as AgentAdapter;
    const adapters = new Map<AgentAdapter["kind"], AgentAdapter>([
      ["claude", makeAdapter("claude", "Claude Code")],
      ["claude:personal", makeAdapter("claude:personal", "Claude Personal")],
      ["claude:work", makeAdapter("claude:work", "Claude Work")],
    ]);
    const refreshAgentStatuses = vi
      .fn<AgentStatusService["refreshAgentStatuses"]>()
      .mockResolvedValue({
        windows: [
          { ...status, kind: "claude", label: "Claude Code" },
          { ...status, kind: "claude:personal", label: "Claude Personal" },
          status,
          {
            ...status,
            kind: "codex",
            label: "Codex",
            executablePath: "/usr/local/bin/codex",
          },
        ],
        wsl: [],
        fromCache: false,
      });
    const listWslDistros = vi
      .fn<AgentStatusService["listWslDistros"]>()
      .mockResolvedValue(["Ubuntu"]);
    const agentStatusService = {
      reconcileAgentRegistry: vi.fn<(kinds: readonly string[]) => void>(),
      refreshAgentStatuses,
      getAgentStatuses: vi.fn<AgentStatusService["getAgentStatuses"]>(),
      listWslDistros,
    } as unknown as AgentStatusService;
    const service = new AgentRegistryService({
      adapters,
      settingsPath: "/data/settings.json",
      settingsWriter: fileSettingsWriter("/data/settings.json"),
      baseDir: "/data",
      acpIconsDir: "/data/icons",
      sharedSettingsCache: {
        invalidate: vi.fn<SupervisorSharedSettingsCache["invalidate"]>(),
      } as unknown as SupervisorSharedSettingsCache,
      getAgentStatusService: () => agentStatusService,
      getActiveWslProjectDistros: () => ["Ubuntu"],
      closeThreadsForAgentKind: vi.fn<(agentKind: AgentKind) => Promise<void>>(async () => {}),
    });
    runUpdateCommandWithFallbackMock.mockResolvedValue({
      ok: true,
      strategy: "built-in",
      output: "updated",
    });

    await service.updateAgentBinary({ agentKind: "claude:work", envKind: "posix" });

    expect(refreshAgentStatuses).toHaveBeenNthCalledWith(2, {
      wslDistros: ["Ubuntu"],
      scope: {
        agentKinds: ["claude", "claude:personal", "claude:work"],
      },
    });
    expect(listWslDistros).not.toHaveBeenCalled();
  });

  it("tracks the installed version for built-in updaters that require verification", async () => {
    const status: AgentStatus = {
      kind: "qwen",
      label: "Qwen Code",
      installed: true,
      version: "0.21.0",
      executablePath: "C:\\Users\\test\\AppData\\Roaming\\npm\\qwen.cmd",
      authState: "authenticated",
      capabilities,
      envKind: "windows",
      update: {
        builtIn: { binary: "qwen", args: ["update"] },
        verifyBuiltInVersionChange: true,
        npm: "@qwen-code/qwen-code",
      },
    };
    const adapter = {
      kind: "qwen",
      label: "Qwen Code",
      capabilities,
      update: status.update,
      detectInstall: vi.fn<AgentAdapter["detectInstall"]>(),
      buildLaunchArgv: vi.fn<AgentAdapter["buildLaunchArgv"]>(),
      buildResumeArgv: vi.fn<AgentAdapter["buildResumeArgv"]>(),
      createInitialSessionRef: vi.fn<AgentAdapter["createInitialSessionRef"]>(() => undefined),
    } as unknown as AgentAdapter;
    const refreshAgentStatuses = vi
      .fn<AgentStatusService["refreshAgentStatuses"]>()
      .mockResolvedValueOnce({ windows: [status], wsl: [], fromCache: false })
      .mockResolvedValue({
        windows: [{ ...status, version: "0.21.2" }],
        wsl: [],
        fromCache: false,
      });
    const listWslDistros = vi
      .fn<AgentStatusService["listWslDistros"]>()
      .mockResolvedValue(["Ubuntu"]);
    const agentStatusService = {
      reconcileAgentRegistry: vi.fn<(kinds: readonly string[]) => void>(),
      refreshAgentStatuses,
      getAgentStatuses: vi.fn<AgentStatusService["getAgentStatuses"]>(),
      listWslDistros,
    } as unknown as AgentStatusService;
    const service = new AgentRegistryService({
      adapters: new Map([["qwen", adapter]]),
      settingsPath: "C:\\data\\settings.json",
      settingsWriter: fileSettingsWriter("C:\\data\\settings.json"),
      baseDir: "C:\\data",
      acpIconsDir: "C:\\data\\icons",
      sharedSettingsCache: {
        invalidate: vi.fn<SupervisorSharedSettingsCache["invalidate"]>(),
      } as unknown as SupervisorSharedSettingsCache,
      getAgentStatusService: () => agentStatusService,
      getActiveWslProjectDistros: () => [],
      closeThreadsForAgentKind: vi.fn<(agentKind: AgentKind) => Promise<void>>(async () => {}),
    });
    detectProbeLocationMock.mockReturnValueOnce({
      kind: "windows",
      path: "C:\\Users\\test",
    });
    readDetectedVersionMock.mockResolvedValueOnce("0.21.0");
    runUpdateCommandWithFallbackMock.mockImplementationOnce(
      async (_adapter, _status, _envContext, options) => {
        expect(await options?.verifyBuiltInSuccess?.()).toBe(false);
        return { ok: true, strategy: "npm-global" };
      },
    );

    const result = await service.updateAgentBinary({ agentKind: "qwen", envKind: "windows" });

    expect(result).toEqual({ ok: true, strategy: "npm-global" });
    expect(runUpdateCommandWithFallbackMock).toHaveBeenCalledWith(
      adapter,
      status,
      { envKind: "windows", baseDir: "C:\\data" },
      { verifyBuiltInSuccess: expect.any(Function) },
    );
    expect(readDetectedVersionMock).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "windows" }),
      status.executablePath,
      ["--version"],
    );
    expect(refreshAgentStatuses).toHaveBeenCalledTimes(2);
    expect(refreshAgentStatuses).toHaveBeenNthCalledWith(2, {
      wslDistros: [],
      scope: { agentKinds: ["qwen"] },
    });
    expect(listWslDistros).not.toHaveBeenCalled();
  });

  describe("when the update fails after the package manager ran", () => {
    const status: AgentStatus = {
      kind: "launcher",
      label: "Launcher",
      installed: true,
      version: "1.0.0",
      executablePath: "C:\\Users\\test\\AppData\\Roaming\\npm\\launcher.cmd",
      authState: "authenticated",
      capabilities,
      envKind: "windows",
    };

    async function updateWithFailure(adapterOverrides: Partial<AgentAdapter>) {
      const adapter = {
        kind: "launcher",
        label: "Launcher",
        capabilities,
        detectInstall: vi.fn<AgentAdapter["detectInstall"]>(),
        buildLaunchArgv: vi.fn<AgentAdapter["buildLaunchArgv"]>(),
        buildResumeArgv: vi.fn<AgentAdapter["buildResumeArgv"]>(),
        createInitialSessionRef: vi.fn<AgentAdapter["createInitialSessionRef"]>(() => undefined),
        ...adapterOverrides,
      } as unknown as AgentAdapter;
      const refreshAgentStatuses = vi
        .fn<AgentStatusService["refreshAgentStatuses"]>()
        .mockResolvedValue({ windows: [status], wsl: [], fromCache: false });
      const service = new AgentRegistryService({
        adapters: new Map([["launcher", adapter]]),
        settingsPath: "C:\\data\\settings.json",
        settingsWriter: fileSettingsWriter("C:\\data\\settings.json"),
        baseDir: "C:\\data",
        acpIconsDir: "C:\\data\\icons",
        sharedSettingsCache: {
          invalidate: vi.fn<SupervisorSharedSettingsCache["invalidate"]>(),
        } as unknown as SupervisorSharedSettingsCache,
        getAgentStatusService: () =>
          ({
            reconcileAgentRegistry: vi.fn<(kinds: readonly string[]) => void>(),
            refreshAgentStatuses,
            getAgentStatuses: vi.fn<AgentStatusService["getAgentStatuses"]>(),
            listWslDistros: vi.fn<AgentStatusService["listWslDistros"]>(),
          }) as unknown as AgentStatusService,
        getActiveWslProjectDistros: () => [],
        closeThreadsForAgentKind: vi.fn<(agentKind: AgentKind) => Promise<void>>(async () => {}),
      });
      runUpdateCommandWithFallbackMock.mockResolvedValue({
        ok: false,
        strategy: "npm-global",
        output: "The update finished but the installed CLI does not start",
      });
      await service.updateAgentBinary({ agentKind: "launcher", envKind: "windows" });
      return refreshAgentStatuses;
    }

    it("re-detects an adapter that verifies its install, since the install changed on disk", async () => {
      const refreshAgentStatuses = await updateWithFailure({ postUpdateHealthArgs: ["--version"] });

      expect(refreshAgentStatuses).toHaveBeenCalledTimes(2);
      expect(refreshAgentStatuses).toHaveBeenLastCalledWith({
        wslDistros: [],
        scope: { agentKinds: ["launcher"] },
      });
    });

    it("keeps the status untouched for an adapter that does not verify its install", async () => {
      const refreshAgentStatuses = await updateWithFailure({});

      expect(refreshAgentStatuses).toHaveBeenCalledTimes(1);
    });
  });
});

describe("AgentRegistryService.getLatestAgentVersion", () => {
  const adapter = {
    kind: "cursor",
    label: "Cursor",
    capabilities,
    detectInstall: vi.fn<AgentAdapter["detectInstall"]>(),
    buildLaunchArgv: vi.fn<AgentAdapter["buildLaunchArgv"]>(),
    buildResumeArgv: vi.fn<AgentAdapter["buildResumeArgv"]>(),
    createInitialSessionRef: vi.fn<AgentAdapter["createInitialSessionRef"]>(() => undefined),
  } as unknown as AgentAdapter;

  function makeService(overrides?: {
    adapters?: Map<string, AgentAdapter>;
    cachedNativeStatus?: AgentStatus;
    cachedWslStatuses?: Record<string, AgentStatus>;
    refreshAgentStatuses?: AgentStatusService["refreshAgentStatuses"];
  }): AgentRegistryService {
    return new AgentRegistryService({
      adapters: overrides?.adapters ?? new Map([["cursor", adapter]]),
      settingsPath: "/data/settings.json",
      settingsWriter: fileSettingsWriter("/data/settings.json"),
      baseDir: "/data",
      acpIconsDir: "/data/icons",
      sharedSettingsCache: {
        invalidate: vi.fn<SupervisorSharedSettingsCache["invalidate"]>(),
      } as unknown as SupervisorSharedSettingsCache,
      getAgentStatusService: () =>
        ({
          reconcileAgentRegistry: vi.fn<(kinds: readonly string[]) => void>(),
          getCachedNativeStatus: () => overrides?.cachedNativeStatus,
          getCachedWslStatus: (_kind: string, distro: string) =>
            overrides?.cachedWslStatuses?.[distro],
          refreshAgentStatuses: overrides?.refreshAgentStatuses,
        }) as unknown as AgentStatusService,
      getActiveWslProjectDistros: () => [],
      closeThreadsForAgentKind: vi.fn<(agentKind: AgentKind) => Promise<void>>(async () => {}),
    });
  }

  it("probes the requested npm package window instead of the agent's own channel", async () => {
    getLatestSupportedNpmPackageVersionMock.mockReset().mockResolvedValue({
      version: "1.0.31",
      source: "npm",
    });
    getLatestVersionForAdapterMock.mockReset();

    const result = await makeService().getLatestAgentVersion({
      agentKind: "cursor",
      wslDistro: "Ubuntu",
      npmPackage: { name: "@cursor/sdk", minVersion: "1.0.24", maxExclusiveMajor: 2 },
    });

    expect(result).toEqual({ version: "1.0.31", source: "npm" });
    expect(getLatestSupportedNpmPackageVersionMock).toHaveBeenCalledWith({
      name: "@cursor/sdk",
      minVersion: "1.0.24",
      maxExclusiveMajor: 2,
    });
    expect(getLatestVersionForAdapterMock).not.toHaveBeenCalled();
  });

  it("keeps the per-agentKind probe and wires cached native status lookup when no npm package is requested", async () => {
    const cachedNativeStatus: AgentStatus = {
      kind: "cursor",
      label: "Cursor",
      installed: true,
      version: "2026.07.09",
      executablePath: "/opt/homebrew/bin/cursor-agent",
      envKind: "posix",
      authState: "authenticated",
      capabilities,
    };
    getLatestSupportedNpmPackageVersionMock.mockReset();
    getLatestVersionForAdapterMock
      .mockReset()
      .mockResolvedValue({ version: "2026.07.23", source: "homebrew-cask" });

    const result = await makeService({ cachedNativeStatus }).getLatestAgentVersion({
      agentKind: "cursor",
    });

    expect(result).toEqual({ version: "2026.07.23", source: "homebrew-cask" });
    expect(getLatestVersionForAdapterMock).toHaveBeenCalledWith(adapter, {
      getStatus: expect.any(Function),
      baseDir: "/data",
    });
    const options = getLatestVersionForAdapterMock.mock.calls[0]?.[1];
    expect(options?.getStatus?.()).toEqual(cachedNativeStatus);
    expect(getLatestSupportedNpmPackageVersionMock).not.toHaveBeenCalled();
  });
  it.each([
    ["2.0.8", "1.0.98", "2.0.9", "1.0.100"],
    ["1.0.98", "2.0.8", "1.0.100", "2.0.9"],
  ])(
    "keeps native %s and WSL %s on their own version feeds",
    async (native, wsl, nativeLatest, wslLatest) => {
      const actual =
        await vi.importActual<typeof import("../agents/updateAgent")>("../agents/updateAgent");
      actual.clearLatestVersionCache();
      getLatestVersionForAdapterMock.mockImplementation(actual.getLatestVersionForAdapter);
      const fetch = vi.fn<typeof globalThis.fetch>(
        async (url) => new Response(String(url).includes("/unified/") ? "2.0.9" : "1.0.100"),
      );
      vi.stubGlobal("fetch", fetch);
      const grok = createGrokAdapter();
      const status = (version: string, distro?: string): AgentStatus => ({
        kind: "grok",
        label: grok.label,
        installed: true,
        version,
        envKind: distro ? "wsl" : "windows",
        ...(distro ? { envDistro: distro } : {}),
        authState: "unknown",
        capabilities: grok.capabilities,
      });
      const refresh = vi.fn<AgentStatusService["refreshAgentStatuses"]>().mockResolvedValue({
        windows: [status(native)],
        wsl: [status(native, "Debian"), status(wsl, "UBUNTU")],
        fromCache: false,
      });
      const service = makeService({
        adapters: new Map([["grok", grok]]),
        cachedNativeStatus: status(native),
        cachedWslStatuses: { Debian: status(native, "Debian") },
        refreshAgentStatuses: refresh,
      });
      try {
        await expect(service.getLatestAgentVersion({ agentKind: "grok" })).resolves.toMatchObject({
          version: nativeLatest,
        });
        await expect(
          service.getLatestAgentVersion({ agentKind: "grok", wslDistro: "Ubuntu" }),
        ).resolves.toMatchObject({ version: wslLatest });
        await expect(
          service.getLatestAgentVersion({ agentKind: "grok", wslDistro: "Alpine" }),
        ).resolves.toEqual({ source: "unknown" });
        expect(refresh).toHaveBeenNthCalledWith(1, {
          wslDistros: ["Ubuntu"],
          scope: { agentKinds: ["grok"], envs: [{ kind: "wsl", distro: "Ubuntu" }] },
        });
        expect(fetch).toHaveBeenCalledTimes(2);
      } finally {
        vi.unstubAllGlobals();
        actual.clearLatestVersionCache();
        getLatestVersionForAdapterMock.mockReset();
      }
    },
  );
});

describe("AgentRegistryService.getAgentConfigDefaults", () => {
  const baseAdapter = {
    kind: "codex",
    label: "Codex",
    capabilities,
    detectInstall: vi.fn<AgentAdapter["detectInstall"]>(),
    buildLaunchArgv: vi.fn<AgentAdapter["buildLaunchArgv"]>(),
    buildResumeArgv: vi.fn<AgentAdapter["buildResumeArgv"]>(),
    createInitialSessionRef: vi.fn<AgentAdapter["createInitialSessionRef"]>(() => undefined),
  } as unknown as AgentAdapter;

  function makeService(adapter: AgentAdapter): AgentRegistryService {
    return new AgentRegistryService({
      adapters: new Map([[adapter.kind, adapter]]),
      settingsPath: "/data/settings.json",
      settingsWriter: fileSettingsWriter("/data/settings.json"),
      baseDir: "/data",
      acpIconsDir: "/data/icons",
      sharedSettingsCache: {
        invalidate: vi.fn<SupervisorSharedSettingsCache["invalidate"]>(),
      } as unknown as SupervisorSharedSettingsCache,
      getAgentStatusService: () =>
        ({
          reconcileAgentRegistry: vi.fn<(kinds: readonly string[]) => void>(),
        }) as unknown as AgentStatusService,
      getActiveWslProjectDistros: () => [],
      closeThreadsForAgentKind: vi.fn<(agentKind: AgentKind) => Promise<void>>(async () => {}),
    });
  }

  it("returns what the adapter hook reports", async () => {
    const adapter = {
      ...baseAdapter,
      readConfigDefaults: vi.fn<() => Promise<Record<string, string>>>(async () => ({
        subagentModel: "gpt-6-luna",
      })),
    } as unknown as AgentAdapter;

    expect(await makeService(adapter).getAgentConfigDefaults({ agentKind: "codex" })).toEqual({
      defaults: { subagentModel: "gpt-6-luna" },
    });
  });

  it("returns no defaults for an adapter without the hook or an unknown agent", async () => {
    const service = makeService(baseAdapter);

    expect(await service.getAgentConfigDefaults({ agentKind: "codex" })).toEqual({ defaults: {} });
    expect(await service.getAgentConfigDefaults({ agentKind: "missing" })).toEqual({
      defaults: {},
    });
  });

  it("swallows a failing hook so Settings only loses the hints", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const adapter = {
      ...baseAdapter,
      readConfigDefaults: vi.fn<() => Promise<Record<string, string>>>(async () => {
        throw new Error("boom");
      }),
    } as unknown as AgentAdapter;

    expect(await makeService(adapter).getAgentConfigDefaults({ agentKind: "codex" })).toEqual({
      defaults: {},
    });
    warn.mockRestore();
  });
});

describe("AgentRegistryService project-scoped ACP refreshes", () => {
  const settings = {
    ...defaultSharedSettings,
    agentInstances: {
      demo: {
        id: "demo",
        driver: "acp-generic",
        displayName: "Demo",
        enabled: true,
        config: { binary: "demo", cwd: "project", authMode: "none" },
      },
    },
    acpRegistryInstalledAgents: {},
  } satisfies ReturnType<typeof import("../agents/acpRegistry").readAcpRegistrySettings>;

  beforeEach(() => {
    acpRegistryMocks.pruneAcpRegistryPendingDeletes.mockReset().mockResolvedValue(undefined);
    acpRegistryMocks.pruneWslAcpRegistryPendingDeletes.mockReset().mockResolvedValue(undefined);
    acpRegistryMocks.repairAcpRegistryInstallLayouts.mockReset().mockResolvedValue(false);
    acpRegistryMocks.readAcpRegistrySettings.mockReset().mockReturnValue({
      ...settings,
      acpRegistryInstalledAgents: {
        demo: {
          id: "demo",
          name: "Demo",
          version: "1.0.0",
          installedAt: "now",
          adapterKind: "acp-generic:demo",
          installKind: "generic",
          installations: {
            wsl: {
              Ubuntu: { version: "1.0.0", target: "linux-x86_64", installedAt: "now" },
              Debian: { version: "1.0.0", target: "linux-x86_64", installedAt: "now" },
            },
          },
        },
      },
    });
  });

  function createService(activeWslDistros: string[]) {
    const closeThreadsForAgentKind = vi.fn<(agentKind: AgentKind) => Promise<void>>(async () => {});
    const refreshAgentStatuses = vi
      .fn<AgentStatusService["refreshAgentStatuses"]>()
      .mockResolvedValue({ windows: [], wsl: [], fromCache: false });
    const getAgentStatuses = vi
      .fn<AgentStatusService["getAgentStatuses"]>()
      .mockResolvedValue({ windows: [], wsl: [], fromCache: true });
    const listWslDistros = vi
      .fn<AgentStatusService["listWslDistros"]>()
      .mockResolvedValue(["Ubuntu"]);
    const agentStatusService = {
      reconcileAgentRegistry: vi.fn<(kinds: readonly string[]) => void>(),
      refreshAgentStatuses,
      getAgentStatuses,
      listWslDistros,
    } as unknown as AgentStatusService;
    const service = new AgentRegistryService({
      adapters: new Map<AgentKind, AgentAdapter>(),
      settingsPath: "/data/settings.json",
      settingsWriter: fileSettingsWriter("/data/settings.json"),
      baseDir: "/data",
      acpIconsDir: "/data/icons",
      sharedSettingsCache: {
        invalidate: vi.fn<SupervisorSharedSettingsCache["invalidate"]>(),
      } as unknown as SupervisorSharedSettingsCache,
      getAgentStatusService: () => agentStatusService,
      getActiveWslProjectDistros: () => activeWslDistros,
      closeThreadsForAgentKind,
    });
    return {
      closeThreadsForAgentKind,
      listWslDistros,
      refreshAgentStatuses,
      getAgentStatuses,
      service,
    };
  }

  it("keeps recorded WSL installs asleep at startup and during native discovery", async () => {
    const { service } = createService([]);

    await service.pruneAcpRegistryLeftoversOnLaunch();
    await service.repairAcpRegistryInstallLayoutsOnLaunch();
    await service.getAgentStatuses({ wslDistros: [] });
    await service.refreshAgentStatuses({
      wslDistros: ["Ubuntu"],
      scope: { agentKinds: ["acp-generic:demo"], envs: [{ kind: "native" }] },
    });

    expect(acpRegistryMocks.pruneAcpRegistryPendingDeletes).toHaveBeenCalledExactlyOnceWith(
      "/data",
    );
    expect(acpRegistryMocks.pruneWslAcpRegistryPendingDeletes).not.toHaveBeenCalled();
    expect(acpRegistryMocks.repairAcpRegistryInstallLayouts).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ wslDistros: [] }),
    );
  });

  it("joins maintenance for the requested distro before probing it and runs it once", async () => {
    const sweep = Promise.withResolvers<void>();
    acpRegistryMocks.pruneWslAcpRegistryPendingDeletes.mockReturnValue(sweep.promise);
    const { service } = createService(["Ubuntu"]);

    const requests = [
      service.prepareWslRegistryInstallations("Ubuntu"),
      service.prepareWslRegistryInstallations("Ubuntu"),
    ];
    expect(acpRegistryMocks.pruneWslAcpRegistryPendingDeletes).toHaveBeenCalledExactlyOnceWith(
      "Ubuntu",
    );
    expect(acpRegistryMocks.repairAcpRegistryInstallLayouts).not.toHaveBeenCalled();
    sweep.resolve();
    await Promise.all(requests);
    await service.prepareWslRegistryInstallations("Ubuntu");

    expect(acpRegistryMocks.pruneWslAcpRegistryPendingDeletes).toHaveBeenCalledTimes(1);
    expect(acpRegistryMocks.repairAcpRegistryInstallLayouts).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ wslDistros: ["Ubuntu"] }),
    );
  });

  it("prepares a requested WSL distro without sweeping the other installs", async () => {
    const { service } = createService([]);

    await service.prepareWslRegistryInstallations("Debian");

    expect(acpRegistryMocks.pruneWslAcpRegistryPendingDeletes).toHaveBeenCalledExactlyOnceWith(
      "Debian",
    );
    expect(acpRegistryMocks.repairAcpRegistryInstallLayouts).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ wslDistros: ["Debian"] }),
    );
  });

  it("propagates a partial multi-environment registry update that changed settings", async () => {
    const registry = { version: "1.0.0", agents: [] };
    acpRegistryMocks.fetchAcpRegistry.mockReset().mockResolvedValue(registry);
    acpRegistryMocks.backfillAcpRegistryAgentIcons.mockReset().mockResolvedValue(false);
    acpRegistryMocks.autoUpdateAcpRegistryAgents.mockReset().mockResolvedValue({
      updated: [],
      changed: ["demo"],
      failed: [{ id: "demo", error: "WSL update failed" }],
    });
    acpRegistryMocks.readAcpRegistrySettings.mockReset().mockReturnValue(settings);
    const { refreshAgentStatuses, service } = createService(["Ubuntu"]);

    await expect(service.listAcpRegistry()).resolves.toBe(registry);

    expect(refreshAgentStatuses).toHaveBeenCalledExactlyOnceWith({
      wslDistros: ["Ubuntu"],
      scope: { agentKinds: ["acp-generic:demo"] },
    });
  });

  it("does not enumerate WSL during launch icon propagation without a WSL project", async () => {
    acpRegistryMocks.cacheLocalAcpRegistryIcons.mockReset().mockResolvedValue(true);
    acpRegistryMocks.readAcpRegistrySettings.mockReset().mockReturnValue(settings);
    const { listWslDistros, refreshAgentStatuses, service } = createService([]);

    await service.cacheLocalAcpIconsOnLaunch();

    expect(refreshAgentStatuses).toHaveBeenCalledExactlyOnceWith({
      wslDistros: [],
      scope: { agentKinds: ["acp-generic:demo"] },
    });
    expect(listWslDistros).not.toHaveBeenCalled();
  });

  it("stops the agent's live threads before deleting its install", async () => {
    const order: string[] = [];
    acpRegistryMocks.readAcpRegistrySettings.mockReset().mockReturnValue(settings);
    acpRegistryMocks.removeAcpRegistryAgent.mockReset().mockImplementation(async () => {
      order.push("remove");
      return [];
    });
    const { closeThreadsForAgentKind, service } = createService([]);
    closeThreadsForAgentKind.mockImplementation(async () => {
      order.push("close");
    });

    await service.removeAcpRegistryAgent({ agentId: "demo" });

    expect(closeThreadsForAgentKind).toHaveBeenCalledExactlyOnceWith("acp-generic:demo");
    expect(order).toEqual(["close", "remove"]);
  });

  it("does not enumerate WSL after an ACP install without a WSL project", async () => {
    acpRegistryMocks.installAcpRegistryAgent.mockReset().mockResolvedValue([]);
    acpRegistryMocks.readAcpRegistrySettings.mockReset().mockReturnValue(settings);
    const { listWslDistros, refreshAgentStatuses, service } = createService([]);

    await service.installAcpRegistryAgent({ agentId: "demo" });

    expect(refreshAgentStatuses).toHaveBeenCalledExactlyOnceWith({
      wslDistros: [],
      scope: { agentKinds: ["acp-generic:demo"] },
    });
    expect(listWslDistros).not.toHaveBeenCalled();
  });

  it("routes first-class registry installs through the adopting kind and target", async () => {
    acpRegistryMocks.installAcpRegistryAgent.mockReset().mockResolvedValue([]);
    acpRegistryMocks.readAcpRegistrySettings.mockReset().mockReturnValue(settings);
    const { refreshAgentStatuses, service } = createService(["Ubuntu"]);
    // Populate the adapters map from the registry so the install routing below
    // resolves the adopting adapter the same way a booted supervisor would.
    service.refreshAgentRegistryAdapters();

    await service.installAcpRegistryAgent({
      agentId: firstClassFixture.registryId,
      target: { kind: "wsl", distro: "Ubuntu" },
    });

    expect(acpRegistryMocks.installAcpRegistryAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: firstClassFixture.registryId,
        target: { kind: "wsl", distro: "Ubuntu" },
        adapterKind: firstClassFixture.kind,
        installKind: "first-class",
      }),
    );
    expect(refreshAgentStatuses).toHaveBeenCalledWith({
      wslDistros: ["Ubuntu"],
      scope: { agentKinds: [firstClassFixture.kind] },
    });
  });
});

describe("AgentRegistryService first-class ACP auto-install", () => {
  const registryCapabilities = capabilities;

  function firstClassStatus(installedRuntimes: { cli: boolean; acp: boolean }): AgentStatus {
    return {
      kind: firstClassFixture.kind,
      label: "Fixture First-Class",
      installed: installedRuntimes.cli || installedRuntimes.acp,
      authState: "authenticated",
      capabilities: registryCapabilities,
      envKind: "windows",
      runtimeVariants: {
        cli: {
          presentationMode: "terminal",
          installed: installedRuntimes.cli,
          authState: "authenticated",
          authUsesProviderLogin: true,
          capabilities: registryCapabilities,
        },
        acp: {
          presentationMode: "gui",
          installed: installedRuntimes.acp,
          authState: "authenticated",
          authUsesProviderLogin: true,
          capabilities: registryCapabilities,
        },
      },
    };
  }

  function createService(optOuts: string[] = []) {
    const getAgentStatuses = vi.fn<AgentStatusService["getAgentStatuses"]>();
    const refreshAgentStatuses = vi
      .fn<AgentStatusService["refreshAgentStatuses"]>()
      .mockResolvedValue({ windows: [], wsl: [], fromCache: false });
    const agentStatusService = {
      reconcileAgentRegistry: vi.fn<(kinds: readonly string[]) => void>(),
      getAgentStatuses,
      refreshAgentStatuses,
      listWslDistros: vi.fn<AgentStatusService["listWslDistros"]>().mockResolvedValue([]),
    } as unknown as AgentStatusService;
    acpRegistryMocks.readAcpRegistrySettings.mockReset().mockReturnValue({
      ...defaultSharedSettings,
      acpRegistryAutoInstallOptOuts: optOuts,
    });
    acpRegistryMocks.installAcpRegistryAgent.mockReset().mockResolvedValue([]);
    const service = new AgentRegistryService({
      adapters: new Map([
        [firstClassFixture.kind, firstClassFixture.adapter as unknown as AgentAdapter],
      ]),
      settingsPath: "/data/settings.json",
      settingsWriter: fileSettingsWriter("/data/settings.json"),
      baseDir: "/data",
      acpIconsDir: "/data/icons",
      sharedSettingsCache: {
        invalidate: vi.fn<SupervisorSharedSettingsCache["invalidate"]>(),
      } as unknown as SupervisorSharedSettingsCache,
      getAgentStatusService: () => agentStatusService,
      getActiveWslProjectDistros: () => [],
      closeThreadsForAgentKind: vi.fn<(agentKind: AgentKind) => Promise<void>>(async () => {}),
    });
    return { getAgentStatuses, refreshAgentStatuses, service };
  }

  it.each(["acp-generic:custom", firstClassFixture.kind])(
    "never starts package repair from a scoped status refresh for %s",
    async (agentKind) => {
      const { refreshAgentStatuses, service } = createService();
      refreshAgentStatuses.mockResolvedValue({
        windows: [firstClassStatus({ cli: true, acp: false })],
        wsl: [],
        fromCache: false,
      });
      await service.refreshAgentStatuses({
        wslDistros: [],
        scope: { agentKinds: [agentKind], envs: [{ kind: "native" }] },
      });
      expect(acpRegistryMocks.installAcpRegistryAgent).not.toHaveBeenCalled();
    },
  );

  it("keeps package repair available to unscoped status discovery", async () => {
    const { refreshAgentStatuses, service } = createService();
    refreshAgentStatuses.mockResolvedValue({
      windows: [firstClassStatus({ cli: true, acp: false })],
      wsl: [],
      fromCache: false,
    });
    await service.refreshAgentStatuses({ wslDistros: [] });
    await vi.waitFor(() => expect(acpRegistryMocks.installAcpRegistryAgent).toHaveBeenCalledOnce());
  });

  it("installs the chat runtime once when only the CLI is detected", async () => {
    const { getAgentStatuses, refreshAgentStatuses, service } = createService();
    getAgentStatuses.mockResolvedValue({
      windows: [firstClassStatus({ cli: true, acp: false })],
      wsl: [],
      fromCache: false,
    });

    await service.getAgentStatuses({ wslDistros: [] });
    await service.getAgentStatuses({ wslDistros: [] });
    await vi.waitFor(() =>
      expect(acpRegistryMocks.installAcpRegistryAgent).toHaveBeenCalledTimes(1),
    );

    expect(acpRegistryMocks.installAcpRegistryAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: firstClassFixture.registryId,
        adapterKind: firstClassFixture.kind,
        installKind: "first-class",
        target: { kind: "native" },
      }),
    );
    await vi.waitFor(() =>
      expect(refreshAgentStatuses).toHaveBeenCalledWith({
        wslDistros: [],
        scope: { agentKinds: [firstClassFixture.kind] },
      }),
    );
  });

  it("installs the chat runtime into the distro that detected the CLI", async () => {
    const { getAgentStatuses, service } = createService();
    getAgentStatuses.mockResolvedValue({
      windows: [],
      wsl: [
        {
          ...firstClassStatus({ cli: true, acp: false }),
          envKind: "wsl",
          envDistro: "Ubuntu",
        },
      ],
      fromCache: false,
    });

    await service.getAgentStatuses({ wslDistros: ["Ubuntu"] });
    await vi.waitFor(() =>
      expect(acpRegistryMocks.installAcpRegistryAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: firstClassFixture.registryId,
          installKind: "first-class",
          target: { kind: "wsl", distro: "Ubuntu" },
        }),
      ),
    );
  });

  it("does not reinstall a target claimed by another discovery while the first target installs", async () => {
    const { refreshAgentStatuses, service } = createService();
    const nativeInstall = Promise.withResolvers<[]>();
    acpRegistryMocks.installAcpRegistryAgent.mockReturnValueOnce(nativeInstall.promise);
    const native = firstClassStatus({ cli: true, acp: false });
    const wsl = { ...native, envKind: "wsl" as const, envDistro: "Ubuntu" };

    service.scheduleFirstClassAcpAutoInstall({ windows: [native], wsl: [wsl] });
    await vi.waitFor(() => expect(acpRegistryMocks.installAcpRegistryAgent).toHaveBeenCalledOnce());
    service.scheduleFirstClassAcpAutoInstall({ windows: [], wsl: [wsl] });
    await vi.waitFor(() => expect(refreshAgentStatuses).toHaveBeenCalledOnce());

    nativeInstall.resolve([]);
    await vi.waitFor(() => expect(refreshAgentStatuses).toHaveBeenCalledTimes(2));
    expect(acpRegistryMocks.installAcpRegistryAgent).toHaveBeenCalledTimes(2);
  });

  it("retries a failed auto-install after the base backoff, one attempt per sweep", async () => {
    vi.useFakeTimers();
    try {
      const { getAgentStatuses, refreshAgentStatuses, service } = createService();
      getAgentStatuses.mockResolvedValue({
        windows: [firstClassStatus({ cli: true, acp: false })],
        wsl: [],
        fromCache: false,
      });
      acpRegistryMocks.installAcpRegistryAgent
        .mockRejectedValueOnce(new Error("ACP server did not complete initialization"))
        .mockResolvedValueOnce([]);

      await service.getAgentStatuses({ wslDistros: [] });
      await vi.waitFor(() =>
        expect(acpRegistryMocks.installAcpRegistryAgent).toHaveBeenCalledTimes(1),
      );

      // One download per sweep: status-query bursts inside the backoff window
      // must not start another install cycle.
      await service.getAgentStatuses({ wslDistros: [] });
      await vi.advanceTimersByTimeAsync(14 * 60_000);
      await service.getAgentStatuses({ wslDistros: [] });
      expect(acpRegistryMocks.installAcpRegistryAgent).toHaveBeenCalledTimes(1);

      // Past the base backoff the sweep retries — and a success clears chat's
      // blocker without waiting for another sweep.
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      await service.getAgentStatuses({ wslDistros: [] });
      await vi.waitFor(() =>
        expect(acpRegistryMocks.installAcpRegistryAgent).toHaveBeenCalledTimes(2),
      );
      await vi.waitFor(() =>
        expect(refreshAgentStatuses).toHaveBeenCalledWith({
          wslDistros: [],
          scope: { agentKinds: [firstClassFixture.kind] },
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("backs off exponentially and abandons a persistently failing auto-install", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { getAgentStatuses, service } = createService();
      getAgentStatuses.mockResolvedValue({
        windows: [firstClassStatus({ cli: true, acp: false })],
        wsl: [],
        fromCache: false,
      });
      acpRegistryMocks.installAcpRegistryAgent.mockRejectedValue(
        new Error("ACP server did not complete initialization"),
      );

      const expectAttempts = async (count: number) =>
        vi.waitFor(() =>
          expect(acpRegistryMocks.installAcpRegistryAgent).toHaveBeenCalledTimes(count),
        );

      // Attempt 1 fails → retry decision must name the agent and the error.
      await service.getAgentStatuses({ wslDistros: [] });
      await expectAttempts(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "auto-install of fixture-chat-runtime for fixture-first-class failed",
        ),
      );
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("(attempt 1/3)"));
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("ACP server did not complete initialization"),
      );

      // Attempt 2 only after the 15-minute base backoff.
      await vi.advanceTimersByTimeAsync(14 * 60_000);
      await service.getAgentStatuses({ wslDistros: [] });
      expect(acpRegistryMocks.installAcpRegistryAgent).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      await service.getAgentStatuses({ wslDistros: [] });
      await expectAttempts(2);

      // Attempt 3 only after the doubled 30-minute backoff.
      await vi.advanceTimersByTimeAsync(29 * 60_000);
      await service.getAgentStatuses({ wslDistros: [] });
      expect(acpRegistryMocks.installAcpRegistryAgent).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      await service.getAgentStatuses({ wslDistros: [] });
      await expectAttempts(3);

      // Budget spent: the failure is terminal for this process — no further
      // status query may re-download, even hours later.
      await vi.advanceTimersByTimeAsync(10 * 60 * 60_000);
      await service.getAgentStatuses({ wslDistros: [] });
      expect(acpRegistryMocks.installAcpRegistryAgent).toHaveBeenCalledTimes(3);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("giving up until the next app start"),
      );
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Last error:"));
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not retry after the user opts out during a failed auto-install", async () => {
    vi.useFakeTimers();
    try {
      const { getAgentStatuses, service } = createService();
      getAgentStatuses.mockResolvedValue({
        windows: [firstClassStatus({ cli: true, acp: false })],
        wsl: [],
        fromCache: false,
      });
      acpRegistryMocks.installAcpRegistryAgent.mockRejectedValueOnce(
        new Error("ACP server did not complete initialization"),
      );
      acpRegistryMocks.readAcpRegistrySettings.mockImplementation(() =>
        acpRegistryMocks.installAcpRegistryAgent.mock.calls.length === 0
          ? defaultSharedSettings
          : {
              ...defaultSharedSettings,
              acpRegistryAutoInstallOptOuts: [firstClassFixture.registryId],
            },
      );

      await service.getAgentStatuses({ wslDistros: [] });
      await vi.waitFor(() =>
        expect(acpRegistryMocks.installAcpRegistryAgent).toHaveBeenCalledTimes(1),
      );

      // The next sweep — backoff long since elapsed — re-reads the opt-out and
      // settles it instead of downloading again.
      await vi.advanceTimersByTimeAsync(15 * 60_000 + 1);
      await service.getAgentStatuses({ wslDistros: [] });
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      await service.getAgentStatuses({ wslDistros: [] });

      expect(acpRegistryMocks.installAcpRegistryAgent).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips the auto-install sweep entirely while mock agents are enforced", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const originalMock = process.env.PORACODE_MOCK_AGENTS;
    const originalDev = process.env.PORACODE_IS_DEV;
    process.env.PORACODE_MOCK_AGENTS = "1";
    process.env.PORACODE_IS_DEV = "1";
    try {
      const { getAgentStatuses, service } = createService();
      getAgentStatuses.mockResolvedValue({
        windows: [firstClassStatus({ cli: true, acp: false })],
        wsl: [],
        fromCache: false,
      });

      // The artifact probe is a session-probe lane launch, refused in an
      // enforced mock session — downloading would churn forever. No attempt,
      // and the skip is surfaced once.
      await service.getAgentStatuses({ wslDistros: [] });
      await service.getAgentStatuses({ wslDistros: [] });
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      await service.getAgentStatuses({ wslDistros: [] });
      await vi.waitFor(() => expect(warnSpy).toHaveBeenCalled());

      expect(acpRegistryMocks.installAcpRegistryAgent).not.toHaveBeenCalled();
      const skipNotes = warnSpy.mock.calls.filter((call) =>
        String(call[0]).includes("skipping first-class ACP auto-install"),
      );
      expect(skipNotes).toHaveLength(1);
    } finally {
      if (originalMock === undefined) delete process.env.PORACODE_MOCK_AGENTS;
      else process.env.PORACODE_MOCK_AGENTS = originalMock;
      if (originalDev === undefined) delete process.env.PORACODE_IS_DEV;
      else process.env.PORACODE_IS_DEV = originalDev;
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("leaves a fully installed provider alone", async () => {
    const { getAgentStatuses, service } = createService();
    getAgentStatuses.mockResolvedValue({
      windows: [firstClassStatus({ cli: true, acp: true })],
      wsl: [],
      fromCache: false,
    });

    await service.getAgentStatuses({ wslDistros: [] });

    expect(acpRegistryMocks.installAcpRegistryAgent).not.toHaveBeenCalled();
  });

  it("does not resurrect a chat runtime the user removed", async () => {
    const { getAgentStatuses, service } = createService([firstClassFixture.registryId]);
    getAgentStatuses.mockResolvedValue({
      windows: [firstClassStatus({ cli: true, acp: false })],
      wsl: [],
      fromCache: false,
    });

    await service.getAgentStatuses({ wslDistros: [] });

    expect(acpRegistryMocks.installAcpRegistryAgent).not.toHaveBeenCalled();
  });
});

describe("AgentRegistryService.refreshAgentRegistryAdapters", () => {
  const demo = {
    id: "demo",
    driver: "acp-generic",
    displayName: "Demo",
    enabled: true,
    config: { binary: "demo", cwd: "project", authMode: "none" },
  };
  const withInstances = (instances: Record<string, typeof demo>) =>
    ({
      ...defaultSharedSettings,
      agentInstances: instances,
      acpRegistryInstalledAgents: {},
    }) satisfies ReturnType<typeof import("../agents/acpRegistry").readAcpRegistrySettings>;

  function createService() {
    const adapters = new Map<AgentKind, AgentAdapter>();
    const statuses = {
      reconcileAgentRegistry: vi.fn<(kinds: readonly string[]) => void>(),
      invalidateAgentStatuses: vi.fn<() => void>(),
    };
    const service = new AgentRegistryService({
      adapters,
      settingsPath: "/data/settings.json",
      settingsWriter: fileSettingsWriter("/data/settings.json"),
      baseDir: "/data",
      acpIconsDir: "/data/icons",
      sharedSettingsCache: {
        invalidate: vi.fn<SupervisorSharedSettingsCache["invalidate"]>(),
      } as unknown as SupervisorSharedSettingsCache,
      getAgentStatusService: () => statuses as unknown as AgentStatusService,
      getActiveWslProjectDistros: () => [],
      closeThreadsForAgentKind: vi.fn<(agentKind: AgentKind) => Promise<void>>(async () => {}),
    });
    return { adapters, service, statuses };
  }

  it("keeps live adapter instances across rebuilds with unchanged registry input", () => {
    acpRegistryMocks.readAcpRegistrySettings.mockReset().mockReturnValue(withInstances({ demo }));
    const { adapters, service } = createService();

    service.refreshAgentRegistryAdapters();
    const antigravity = adapters.get("antigravity" as AgentKind);
    const claude = adapters.get("claude" as AgentKind);
    const demoAdapter = adapters.get("acp-generic:demo" as AgentKind);
    expect(antigravity).toBeDefined();
    expect(demoAdapter).toBeDefined();

    // A status poll rebuilds from the same settings: every detected adapter —
    // and the runtime state its detectInstall learned — must survive.
    service.refreshAgentRegistryAdapters();
    expect(adapters.get("antigravity" as AgentKind)).toBe(antigravity);
    expect(adapters.get("claude" as AgentKind)).toBe(claude);
    expect(adapters.get("acp-generic:demo" as AgentKind)).toBe(demoAdapter);
  });

  it("replaces only the adapters whose registry input changed", () => {
    acpRegistryMocks.readAcpRegistrySettings.mockReset().mockReturnValue(withInstances({ demo }));
    const { adapters, service, statuses } = createService();
    service.refreshAgentRegistryAdapters();
    const antigravity = adapters.get("antigravity" as AgentKind);
    const demoAdapter = adapters.get("acp-generic:demo" as AgentKind);

    acpRegistryMocks.readAcpRegistrySettings.mockReturnValue(
      withInstances({
        demo: { ...demo, config: { ...demo.config, binary: "demo-v2" } },
      }),
    );
    service.refreshAgentRegistryAdapters();
    expect(adapters.get("antigravity" as AgentKind)).toBe(antigravity);
    expect(adapters.get("acp-generic:demo" as AgentKind)).not.toBe(demoAdapter);
    expect(statuses.reconcileAgentRegistry).toHaveBeenCalledExactlyOnceWith(["acp-generic:demo"]);
    expect(statuses.invalidateAgentStatuses).not.toHaveBeenCalled();

    acpRegistryMocks.readAcpRegistrySettings.mockReturnValue(withInstances({}));
    service.refreshAgentRegistryAdapters();
    // Built-ins take no registry input, so they are never rebuilt; only the
    // instance-backed adapter disappears.
    expect(adapters.get("antigravity" as AgentKind)).toBe(antigravity);
    expect(adapters.has("acp-generic:demo" as AgentKind)).toBe(false);
  });
});
