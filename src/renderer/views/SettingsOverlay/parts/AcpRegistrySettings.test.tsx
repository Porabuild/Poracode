import { CURSOR_SDK_INSTALL_SPEC } from "@/shared/agents/cursorSdkPackage";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AcpRegistryListResult,
  AgentStatusesResponse,
  AgentStatus,
  InstalledAcpRegistryAgent,
  Project,
  AcpRegistryInstallTarget,
} from "@/shared/contracts";
import { useMachineSelectionStore } from "@/renderer/state/machineSelectionStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { resetAcpRegistryListingCache } from "@/renderer/components/providers/useCombinedProviderRuntimeUpdates";
import { getProviderManifests } from "@/renderer/components/providers/providerManifest";

const statusesState = {
  agentStatuses: [] as AgentStatus[],
  wslAgentStatuses: [] as AgentStatus[],
};

const appState = {
  projects: [] as Project[],
};

const settingsState = {
  acpRegistryInstalledAgents: {} as Record<string, InstalledAcpRegistryAgent>,
  syncAcpRegistryInstalledAgents: vi.fn<(installed: InstalledAcpRegistryAgent[]) => void>(),
};

const bridge = {
  platform: "darwin" as NodeJS.Platform,
  listAcpRegistry: vi.fn<() => Promise<AcpRegistryListResult>>(),
  getAgentStatuses: vi.fn<() => Promise<AgentStatusesResponse>>(),
  refreshAgentStatuses: vi.fn<() => Promise<AgentStatusesResponse>>(),
  installAcpRegistryAgent: vi.fn<
    (payload: { agentId: string; target?: AcpRegistryInstallTarget }) => Promise<{
      installed: InstalledAcpRegistryAgent[];
    }>
  >(),
  updateAcpRegistryAgent: vi.fn<
    (payload: { agentId: string; target?: AcpRegistryInstallTarget }) => Promise<{
      installed: InstalledAcpRegistryAgent[];
    }>
  >(),
  updateAgentBinary: vi.fn<
    (payload: { agentKind: string; envKind: string; wslDistro?: string }) => Promise<{
      ok: boolean;
      output?: string;
    }>
  >(),
  removeAcpRegistryAgent:
    vi.fn<(payload: { agentId: string }) => Promise<{ installed: InstalledAcpRegistryAgent[] }>>(),
  authenticateAcpAgent:
    vi.fn<
      (payload: {
        agentKind: string;
        methodId: string;
        envKind?: AgentStatus["envKind"];
        wslDistro?: string;
      }) => Promise<void>
    >(),
  focusWindow: vi.fn<() => Promise<void>>(),
  openExternal: vi.fn<(url: string) => Promise<void>>(),
  getLatestAgentVersion:
    vi.fn<(payload: { agentKind: string }) => Promise<{ source: string; version?: string }>>(),
};

const runAgentInstallCommandMock = vi.hoisted(() => vi.fn<(input: unknown) => boolean>());
const runAgentLoginCommandMock = vi.hoisted(() => vi.fn<(input: unknown) => boolean>());
const resetDiscoveredAgentsMock = vi.hoisted(() => vi.fn<() => void>());
const remoteClientMock = vi.hoisted(() => ({
  endpoint: "https://conn-1.test",
  callRemoteProcedure: vi.fn<(procedure: string, payload: unknown) => Promise<unknown>>(),
  agentStatuses: vi.fn<() => Promise<unknown>>(),
  agentSlashCommands: vi.fn<(kind: string) => Promise<{ kind: string; commands: never[] }>>(),
}));

vi.mock("@/renderer/state/agentStatusesStore", () => {
  const useAgentStatusesStore = (
    selector: (state: {
      agentStatuses: AgentStatus[];
      wslAgentStatuses: AgentStatus[];
      resetDiscoveredAgents: () => void;
    }) => unknown,
  ) =>
    selector({
      ...statusesState,
      resetDiscoveredAgents: resetDiscoveredAgentsMock,
    });
  useAgentStatusesStore.getState = () => ({
    ...statusesState,
    resetDiscoveredAgents: resetDiscoveredAgentsMock,
  });
  return {
    useAgentStatusesStore,
    isDetectingAgentsForLocation: () => false,
  };
});

vi.mock("@/renderer/state/remoteServersStore", async () => {
  const { create } = await import("zustand");
  const store = create(() => ({
    servers: [] as unknown[],
    runtime: {} as Record<string, unknown>,
    withClient: async (
      _desktopId: string,
      invoke: (client: typeof remoteClientMock) => Promise<unknown>,
    ) => invoke(remoteClientMock),
  }));
  return { useRemoteServersStore: store };
});

vi.mock("@/renderer/state/appStore", () => {
  const useAppStore = (selector: (state: typeof appState) => unknown) => selector(appState);
  useAppStore.getState = () => appState;
  return { useAppStore };
});

vi.mock("@/renderer/state/sharedSettingsStore", () => ({
  useSharedSettings: Object.assign(
    (selector: (state: typeof settingsState) => unknown) => selector(settingsState),
    { getState: () => settingsState },
  ),
}));

vi.mock("@/renderer/bridge", () => ({
  isRemoteSession: () => false,
  isWindows: () => bridge.platform === "win32",
  isMac: () => bridge.platform === "darwin",
  readBridge: () => bridge,
}));

vi.mock("@/renderer/actions/agentLoginActions", () => ({
  runAgentLoginCommand: runAgentLoginCommandMock,
  runAgentInstallCommand: runAgentInstallCommandMock,
}));

vi.mock("@/renderer/components/common", () => ({
  PixelLoader: () => <span data-testid="loader" />,
}));

vi.mock("@/renderer/components/providers/ProviderIcon", () => ({
  ProviderIcon: (props: { fallbackLabel?: string }) => <span>{props.fallbackLabel}</span>,
  registerProviderIcon: vi.fn<() => void>(),
}));

import { AcpRegistrySettings } from "./AcpRegistrySettings";
import "@/renderer/components/providers/antigravity";
import {
  APP_SUPPORTED_ACP_AGENT_IDS,
  KNOWN_NATIVE_FAMILY_ACP_AGENT_IDS,
  NATIVE_AGENT_REGISTRY_ENTRIES,
  REGISTRY_AGENT_FAMILY_KIND,
} from "./agentRegistryNative";

describe("native ACP registry aliases", () => {
  const aliases = NATIVE_AGENT_REGISTRY_ENTRIES.flatMap((entry) =>
    (entry.acpRegistryAliases ?? []).map((alias) => ({ ...alias, familyKind: entry.id })),
  );

  it("derives unique registry ids and their native family mappings", () => {
    const aliasIds = aliases.map((alias) => alias.id);

    expect(new Set(aliasIds).size).toBe(aliasIds.length);
    expect([...KNOWN_NATIVE_FAMILY_ACP_AGENT_IDS].toSorted()).toEqual(aliasIds.toSorted());
    expect(REGISTRY_AGENT_FAMILY_KIND).toEqual({
      "claude-acp": "claude",
      "codex-acp": "codex",
      cursor: "grok",
      "factory-droid": "factory",
      gemini: "gemini",
      "github-copilot": "copilot",
      "github-copilot-cli": "copilot",
      "grok-build": "grok",
      opencode: "opencode",
      "pi-acp": "pi",
      qoder: "qoder",
    });
  });

  it("derives the native-support subset from alias metadata", () => {
    const aliasesWithNativeSupport = aliases
      .filter((alias) => alias.nativeSupport === true)
      .map((alias) => alias.id)
      .toSorted();

    expect([...APP_SUPPORTED_ACP_AGENT_IDS].toSorted()).toEqual(aliasesWithNativeSupport);
    expect([...APP_SUPPORTED_ACP_AGENT_IDS].toSorted()).toEqual([
      "factory-droid",
      "gemini",
      "github-copilot",
      "github-copilot-cli",
      "grok-build",
      "qoder",
    ]);
    expect(
      [...APP_SUPPORTED_ACP_AGENT_IDS].every((id) => KNOWN_NATIVE_FAMILY_ACP_AGENT_IDS.has(id)),
    ).toBe(true);
  });

  it("keeps native agents in parity with renderer provider manifests", () => {
    expect(NATIVE_AGENT_REGISTRY_ENTRIES.map((entry) => entry.id).toSorted()).toEqual(
      getProviderManifests()
        .map((manifest) => manifest.kind)
        .toSorted(),
    );
  });
});

const baseCapabilities = {
  models: [],
  efforts: [],
  modelEfforts: {},
  modes: [],
  approvalPolicies: [],
  sandboxModes: [],
  supportsResume: true,
  supportsDirectInput: true,
  liveInputMode: "terminal" as const,
  presentationMode: "terminal" as const,
  settingDefs: [],
};

function makeStatus(kind: AgentStatus["kind"], input: Partial<AgentStatus> = {}): AgentStatus {
  return {
    kind,
    label: kind,
    installed: true,
    authState: "authenticated",
    capabilities: baseCapabilities,
    ...input,
  };
}

function makeGrokSdkStatus(input: {
  sdkInstalled: boolean;
  sdkVersion?: string;
  sdkInstallationSource?: string;
}): AgentStatus {
  return makeStatus("grok", {
    label: "Grok Build",
    installed: input.sdkInstalled,
    ...(input.sdkVersion ? { version: input.sdkVersion } : {}),
    envKind: "posix",
    runtimeVariants: {
      sdk: {
        presentationMode: "gui",
        installed: input.sdkInstalled,
        ...(input.sdkVersion ? { version: input.sdkVersion } : {}),
        ...(input.sdkInstallationSource ? { installationSource: input.sdkInstallationSource } : {}),
        authState: "authenticated",
        authUsesProviderLogin: false,
        capabilities: baseCapabilities,
      },
    },
  });
}

function makeAntigravityStatus(input: {
  cliInstalled: boolean;
  acpInstalled: boolean;
  cliVersion?: string;
  acpVersion?: string;
}): AgentStatus {
  return makeStatus("antigravity", {
    label: "Antigravity",
    envKind: bridge.platform === "win32" ? "windows" : "posix",
    runtimeVariants: {
      cli: {
        presentationMode: "terminal",
        installed: input.cliInstalled,
        ...(input.cliVersion ? { version: input.cliVersion } : {}),
        authState: "authenticated",
        authUsesProviderLogin: true,
        capabilities: baseCapabilities,
      },
      acp: {
        presentationMode: "gui",
        installed: input.acpInstalled,
        ...(input.acpVersion ? { version: input.acpVersion } : {}),
        authState: "authenticated",
        authUsesProviderLogin: true,
        capabilities: { ...baseCapabilities, presentationMode: "gui", liveInputMode: "server" },
      },
    },
  });
}

function makeProject(input: { id: string; name: string; location: Project["location"] }): Project {
  return {
    id: input.id,
    name: input.name,
    disabled: false,
    createdAt: new Date(0).toISOString(),
    location: input.location,
  };
}

async function chooseCardInstall(card: HTMLElement, actionName: string): Promise<void> {
  const solo = within(card).queryByRole("button", { name: actionName });
  if (solo) {
    fireEvent.click(solo);
    return;
  }
  fireEvent.click(within(card).getByRole("button", { name: "Install" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: actionName }));
}

function withHostPlatform<T>(platform: NodeJS.Platform, run: () => T): T {
  const previous = bridge.platform;
  bridge.platform = platform;
  try {
    return run();
  } finally {
    bridge.platform = previous;
  }
}

const registry: AcpRegistryListResult = {
  version: "1.0.0",
  agents: [
    {
      id: "codex-acp",
      name: "Codex ACP",
      version: "1.0.0",
      description: "Codex through ACP",
      distribution: { npx: { package: "codex-acp" } },
    },
    {
      id: "glm-acp-agent",
      name: "GLM Agent",
      version: "1.1.3",
      description: "GLM through ACP",
      distribution: { npx: { package: "glm-acp-agent" } },
    },
    {
      id: "cursor",
      name: "Cursor",
      version: "1.0.0",
      description: "Cursor through ACP",
      distribution: { npx: { package: "cursor-acp" } },
    },
    {
      id: "gemini",
      name: "Gemini",
      version: "1.0.0",
      description: "Gemini through ACP",
      distribution: { npx: { package: "gemini-acp" } },
    },
    {
      id: "github-copilot",
      name: "GitHub Copilot",
      version: "1.0.0",
      description: "Copilot through ACP",
      distribution: { npx: { package: "copilot-acp" } },
    },
    {
      id: "grok-build",
      name: "Grok Build",
      version: "0.2.11",
      description: "xAI's coding agent and CLI",
      distribution: {
        binary: { windows: { archive: "https://example.com/grok.zip", cmd: "grok" } },
      },
    },
    {
      id: "factory-droid",
      name: "Factory Droid",
      version: "0.170.0",
      description: "Factory Droid through ACP",
      distribution: { npx: { package: "droid" } },
    },
  ],
};

const emptyStatusesResponse: AgentStatusesResponse = { windows: [], wsl: [], fromCache: false };

function installedRecord(input: {
  id: string;
  name: string;
  version: string;
  adapterKind: string;
}): InstalledAcpRegistryAgent {
  return {
    id: input.id,
    name: input.name,
    version: input.version,
    installedAt: new Date(0).toISOString(),
    adapterKind: input.adapterKind,
    installKind: "generic",
  };
}

describe("AcpRegistrySettings", () => {
  beforeEach(() => {
    resetAcpRegistryListingCache();
    useMachineSelectionStore.setState({ selectedMachineId: "local" });
    useRemoteServersStore.setState({ servers: [], runtime: {} });
    remoteClientMock.callRemoteProcedure.mockReset();
    remoteClientMock.agentStatuses.mockReset();
    remoteClientMock.agentSlashCommands.mockReset().mockResolvedValue({ kind: "", commands: [] });
    bridge.platform = "darwin";
    statusesState.agentStatuses = [];
    statusesState.wslAgentStatuses = [];
    appState.projects = [];
    settingsState.acpRegistryInstalledAgents = {};
    bridge.listAcpRegistry.mockReset().mockResolvedValue(registry);
    bridge.getAgentStatuses.mockReset().mockResolvedValue(emptyStatusesResponse);
    bridge.refreshAgentStatuses.mockReset().mockResolvedValue(emptyStatusesResponse);
    bridge.installAcpRegistryAgent.mockReset().mockResolvedValue({ installed: [] });
    bridge.updateAcpRegistryAgent.mockReset().mockResolvedValue({ installed: [] });
    bridge.updateAgentBinary.mockReset().mockResolvedValue({ ok: true });
    bridge.removeAcpRegistryAgent.mockReset().mockResolvedValue({ installed: [] });
    bridge.authenticateAcpAgent.mockReset().mockResolvedValue(undefined);
    bridge.focusWindow.mockReset().mockResolvedValue(undefined);
    bridge.openExternal.mockReset().mockResolvedValue(undefined);
    bridge.getLatestAgentVersion.mockReset().mockResolvedValue({ source: "unknown" });
    runAgentLoginCommandMock.mockReset().mockReturnValue(true);
    runAgentInstallCommandMock.mockReset().mockReturnValue(true);
    resetDiscoveredAgentsMock.mockReset();
    settingsState.syncAcpRegistryInstalledAgents.mockReset().mockImplementation((installed) => {
      settingsState.acpRegistryInstalledAgents = Object.fromEntries(
        installed.map((record) => [record.id, record]),
      );
    });
  });

  const selectMachine = (machineId: string) => {
    act(() => useMachineSelectionStore.getState().setSelectedMachine(machineId));
  };

  it("loads the registry through one shared listing on mount", async () => {
    // listAcpRegistry runs the supervisor's registry auto-update sweep; the
    // page mount and the combined-runtime probes must share one listing, not
    // race two sweeps into the same install dirs.
    statusesState.agentStatuses = [
      makeAntigravityStatus({ cliInstalled: true, acpInstalled: true }),
    ];

    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    await vi.waitFor(() => expect(bridge.listAcpRegistry).toHaveBeenCalledTimes(1));
  });

  it("shows detected native providers without offering a native install", async () => {
    statusesState.agentStatuses = [
      makeStatus("codex", {
        label: "Codex",
        version: "0.130.0",
        envKind: "posix",
      }),
    ];

    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const codexCard = (await screen.findByText(/First-class Codex CLI integration/u)).closest(
      '[data-slot="card"]',
    );
    expect(codexCard).toBeTruthy();
    expect(within(codexCard as HTMLElement).getByText("Detected")).toBeInTheDocument();
    expect(within(codexCard as HTMLElement).queryByRole("button", { name: "Install" })).toBeNull();
  });

  it("hides native-preferred ACP wrappers", async () => {
    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    expect(screen.queryByText("Codex ACP")).not.toBeInTheDocument();
    expect(screen.queryByText("Cursor through ACP")).not.toBeInTheDocument();
    expect(screen.queryByText("Gemini through ACP")).not.toBeInTheDocument();
    expect(screen.queryByText("Copilot through ACP")).not.toBeInTheDocument();
    expect(screen.queryByText("xAI's coding agent and CLI")).not.toBeInTheDocument();
    expect(screen.getAllByText("GLM Agent").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Show advanced ACP" })).toBeNull();
  });

  it("keeps a restored Cursor ACP registration out of the registry", async () => {
    settingsState.acpRegistryInstalledAgents = {
      cursor: installedRecord({
        id: "cursor",
        name: "Cursor",
        version: "0.0.1",
        adapterKind: "acp-generic:cursor",
      }),
    };
    statusesState.agentStatuses = [makeStatus("acp-generic:cursor", { label: "Cursor" })];

    render(<AcpRegistrySettings />);

    expect(
      await screen.findByText("Run Grok Build in a terminal or use ACP for chat."),
    ).toBeVisible();
    expect(screen.queryByText("Cursor through ACP")).not.toBeInTheDocument();
    expect(bridge.installAcpRegistryAgent).not.toHaveBeenCalled();
    expect(bridge.updateAcpRegistryAgent).not.toHaveBeenCalled();
  });

  it("opens native install commands in the terminal", async () => {
    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const codexCard = screen
      .getByText(/First-class Codex CLI integration/u)
      .closest('[data-slot="card"]');
    expect(codexCard).toBeTruthy();

    fireEvent.click(within(codexCard as HTMLElement).getByRole("button", { name: "Install" }));

    await waitFor(() => {
      expect(runAgentInstallCommandMock).toHaveBeenCalledWith(
        expect.objectContaining({
          label: "Codex",
        }),
      );
    });
  });

  it("offers both installers on the single Grok Build tile and runs the chosen SDK installer", async () => {
    render(<AcpRegistrySettings />);

    const card = (
      await screen.findByText("Run Grok Build in a terminal or use ACP for chat.")
    ).closest<HTMLElement>('[data-slot="card"]')!;
    fireEvent.click(within(card).getByRole("button", { name: "Install" }));
    expect(await screen.findByRole("menuitem", { name: "Install CLI / ACP" })).toBeVisible();
    fireEvent.click(screen.getByRole("menuitem", { name: "Install Grok Build SDK" }));

    const install = runAgentInstallCommandMock.mock.calls.at(-1)?.[0] as
      | { command: (project: Project) => string }
      | undefined;
    const command = install?.command(
      makeProject({
        id: "project",
        name: "Project",
        location: { kind: "posix", path: "/repo" },
      }),
    );
    expect(command).toContain(`npm install -g '${CURSOR_SDK_INSTALL_SPEC}'`);
    expect(command).not.toContain("curl");
  });

  it("shows the SDK version and updates its managed package", async () => {
    statusesState.agentStatuses = [
      makeGrokSdkStatus({
        sdkInstalled: true,
        sdkVersion: "1.0.31",
        sdkInstallationSource: "global-npm",
      }),
    ];

    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const cursorCard = screen
      .getByText(/Run Grok Build in a terminal or use ACP for chat/u)
      .closest('[data-slot="card"]');
    expect(cursorCard).toBeTruthy();
    expect(
      within(cursorCard as HTMLElement).getByText(/SDK v1\.0\.31 \(global npm\)/u),
    ).toBeInTheDocument();

    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "1.0.40" });
    fireEvent.click(within(cursorCard as HTMLElement).getByRole("button", { name: "Update SDK" }));

    await waitFor(() =>
      expect(runAgentInstallCommandMock).toHaveBeenCalledWith(
        expect.objectContaining({
          label: "Update Grok Build SDK",
          command: expect.any(Function),
          onCommandComplete: expect.any(Function),
        }),
      ),
    );
    const updateInput = runAgentInstallCommandMock.mock.calls.at(-1)?.[0] as
      | { command: (project: Project) => string }
      | undefined;
    expect(
      updateInput?.command(
        makeProject({
          id: "project",
          name: "Project",
          location: { kind: "posix", path: "/repo" },
        }),
      ),
    ).toContain("npm install -g '@cursor/sdk@1.0.40'");
  });

  it("reports a Grok Build SDK background update failure when the command exits non-zero", async () => {
    statusesState.agentStatuses = [
      makeGrokSdkStatus({
        sdkInstalled: true,
        sdkVersion: "1.0.31",
        sdkInstallationSource: "global-npm",
      }),
    ];
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "1.0.40" });

    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const cursorCard = screen
      .getByText(/Run Grok Build in a terminal or use ACP for chat/u)
      .closest('[data-slot="card"]');
    fireEvent.click(within(cursorCard as HTMLElement).getByRole("button", { name: "Update SDK" }));

    await waitFor(() => expect(runAgentInstallCommandMock).toHaveBeenCalledOnce());
    const updateInput = runAgentInstallCommandMock.mock.calls.at(-1)?.[0] as
      | { onCommandComplete: (exitCode: number) => void }
      | undefined;
    await act(async () => updateInput?.onCommandComplete(1));

    expect(await screen.findByText("Unable to update Grok Build SDK.")).toBeInTheDocument();
  });

  it("shows externally managed SDK versions without a misleading update action", async () => {
    statusesState.agentStatuses = [
      makeGrokSdkStatus({
        sdkInstalled: true,
        sdkVersion: "1.0.31",
        sdkInstallationSource: "project",
      }),
    ];

    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const cursorCard = screen
      .getByText(/Run Grok Build in a terminal or use ACP for chat/u)
      .closest('[data-slot="card"]');
    expect(cursorCard).toBeTruthy();
    expect(
      within(cursorCard as HTMLElement).getByText(/SDK v1\.0\.31 \(project managed\)/u),
    ).toBeInTheDocument();
    expect(
      within(cursorCard as HTMLElement).queryByRole("button", { name: "Update SDK" }),
    ).toBeNull();
  });

  it("fresh-installs Antigravity from the built-in card without any registry artifact", async () => {
    const detected = {
      windows: [
        makeAntigravityStatus({
          cliInstalled: true,
          acpInstalled: true,
          cliVersion: "1.2.0",
          acpVersion: "1.2.0",
        }),
      ],
      wsl: [],
      fromCache: false,
    };
    bridge.refreshAgentStatuses.mockResolvedValue(detected);
    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const antigravityCard = screen
      .getByText(/First-class Antigravity integration/u)
      .closest('[data-slot="card"]');
    expect(antigravityCard).toBeTruthy();

    // The CLI is the only runtime, so there is one solo install action — no
    // menu offering a separate Chat artifact.
    fireEvent.click(
      within(antigravityCard as HTMLElement).getByRole("button", { name: "Install Antigravity" }),
    );
    expect(screen.queryByRole("menuitem", { name: "Install ACP" })).toBeNull();
    const installInput = runAgentInstallCommandMock.mock.calls.at(-1)?.[0] as
      | { command: (project: Project) => string; onCommandComplete: (code: number) => void }
      | undefined;
    expect(
      installInput?.command(
        makeProject({
          id: "posix-project",
          name: "Project",
          location: { kind: "posix", path: "/repo" },
        }),
      ),
    ).toContain("https://antigravity.google/cli/install.sh");
    await act(async () => installInput?.onCommandComplete(0));
    await waitFor(() => {
      expect(bridge.refreshAgentStatuses).toHaveBeenCalledWith([], {
        agentKinds: ["antigravity"],
      });
    });
    // The chat server ships inside the agy CLI: the registry is never touched.
    expect(bridge.installAcpRegistryAgent).not.toHaveBeenCalled();
    expect(bridge.updateAcpRegistryAgent).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(within(antigravityCard as HTMLElement).queryByText("Installing")).toBeNull();
    });
    expect(screen.queryByText("Unable to refresh Antigravity status.")).toBeNull();
  });

  it("offers no separate Chat install for a CLI-only Antigravity install", async () => {
    statusesState.agentStatuses = [
      makeAntigravityStatus({ cliInstalled: true, acpInstalled: false, cliVersion: "1.2.0" }),
    ];
    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const card = screen
      .getByText(/First-class Antigravity integration/u)
      .closest('[data-slot="card"]');
    expect(card).toBeTruthy();
    // The chat server is part of the CLI, not a separate artifact: the card
    // lists the CLI alone and offers nothing to install.
    const runtimeRows = within(card as HTMLElement).getAllByRole("listitem");
    expect(runtimeRows).toHaveLength(1);
    expect(runtimeRows[0]).toHaveTextContent("Antigravityv1.2.0");
    expect(within(card as HTMLElement).queryByText("Antigravity ACP")).toBeNull();
    expect(within(card as HTMLElement).queryByRole("button", { name: /Install/u })).toBeNull();
    expect(bridge.installAcpRegistryAgent).not.toHaveBeenCalled();
    expect(runAgentInstallCommandMock).not.toHaveBeenCalled();
  });

  it("reconciles the CLI through the unified card when detection reports it missing", async () => {
    statusesState.agentStatuses = [
      makeAntigravityStatus({ cliInstalled: false, acpInstalled: true, acpVersion: "1.0.0" }),
    ];
    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const card = screen
      .getByText(/First-class Antigravity integration/u)
      .closest('[data-slot="card"]');
    expect(card).toBeTruthy();
    // A status whose CLI is missing can only be a partial or corrupt install:
    // the one install action is the CLI installer itself, never a registry
    // artifact, and no ACP version row exists.
    const runtimeRows = within(card as HTMLElement).getAllByRole("listitem");
    expect(runtimeRows).toHaveLength(1);
    expect(runtimeRows[0]).toHaveTextContent("Antigravity");
    expect(within(card as HTMLElement).queryByText("Antigravity ACP")).toBeNull();
    fireEvent.click(
      within(card as HTMLElement).getByRole("button", { name: "Install Antigravity" }),
    );

    expect(runAgentInstallCommandMock).toHaveBeenCalledWith(
      expect.objectContaining({ label: "Antigravity", command: expect.any(Function) }),
    );
    expect(bridge.installAcpRegistryAgent).not.toHaveBeenCalled();
  });

  it("silently updates an outdated CLI while reconciling a fresh Antigravity install", async () => {
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "1.3.0" });
    const cliOutdated = {
      windows: [
        makeAntigravityStatus({
          cliInstalled: true,
          acpInstalled: true,
          cliVersion: "1.2.0",
          acpVersion: "1.2.0",
        }),
      ],
      wsl: [],
      fromCache: false,
    };
    bridge.refreshAgentStatuses
      .mockResolvedValueOnce(cliOutdated)
      .mockResolvedValueOnce(cliOutdated)
      .mockResolvedValue({
        windows: [
          makeAntigravityStatus({
            cliInstalled: true,
            acpInstalled: true,
            cliVersion: "1.3.0",
            acpVersion: "1.3.0",
          }),
        ],
        wsl: [],
        fromCache: false,
      });
    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const card = screen
      .getByText(/First-class Antigravity integration/u)
      .closest('[data-slot="card"]');
    expect(card).toBeTruthy();
    fireEvent.click(
      within(card as HTMLElement).getByRole("button", { name: "Install Antigravity" }),
    );
    const input = runAgentInstallCommandMock.mock.calls.at(-1)?.[0] as
      | { onCommandComplete: (code: number) => void }
      | undefined;
    await act(async () => input?.onCommandComplete(0));

    // One action reconciles everything: the shell installer lands the CLI and
    // the combined updater brings it current through the binary channel —
    // the registry is never involved.
    await waitFor(() => {
      expect(bridge.updateAgentBinary).toHaveBeenCalledWith({
        agentKind: "antigravity",
        envKind: "posix",
      });
    });
    expect(bridge.installAcpRegistryAgent).not.toHaveBeenCalled();
    expect(bridge.updateAcpRegistryAgent).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(within(card as HTMLElement).queryByText("Installing")).toBeNull();
    });
    expect(screen.queryByText("Unable to refresh Antigravity status.")).toBeNull();
  });

  it("offers and completes an Antigravity CLI update from the probed version", async () => {
    statusesState.agentStatuses = [
      makeAntigravityStatus({
        cliInstalled: true,
        acpInstalled: true,
        cliVersion: "1.2.0",
        acpVersion: "1.2.0",
      }),
    ];
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "1.3.0" });
    bridge.refreshAgentStatuses.mockResolvedValue({
      windows: [
        makeAntigravityStatus({
          cliInstalled: true,
          acpInstalled: true,
          cliVersion: "1.3.0",
          acpVersion: "1.3.0",
        }),
      ],
      wsl: [],
      fromCache: false,
    });
    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const card = screen
      .getByText(/First-class Antigravity integration/u)
      .closest('[data-slot="card"]');
    fireEvent.click(await within(card as HTMLElement).findByRole("button", { name: "Update" }));

    await waitFor(() => {
      expect(bridge.updateAgentBinary).toHaveBeenCalledWith({
        agentKind: "antigravity",
        envKind: "posix",
      });
    });
    expect(bridge.updateAcpRegistryAgent).not.toHaveBeenCalled();
  });

  it("accepts a newer CLI version published while the combined update runs", async () => {
    statusesState.agentStatuses = [
      makeAntigravityStatus({
        cliInstalled: true,
        acpInstalled: true,
        cliVersion: "1.2.0",
        acpVersion: "1.2.0",
      }),
    ];
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "1.3.0" });
    // Detection after the update reports an even newer CLI: agy published
    // 1.4.0 while the update ran, and anything at or past the target verifies.
    bridge.refreshAgentStatuses.mockResolvedValue({
      windows: [
        makeAntigravityStatus({
          cliInstalled: true,
          acpInstalled: true,
          cliVersion: "1.4.0",
          acpVersion: "1.4.0",
        }),
      ],
      wsl: [],
      fromCache: false,
    });
    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const card = screen
      .getByText(/First-class Antigravity integration/u)
      .closest('[data-slot="card"]');
    await within(card as HTMLElement).findByRole("button", { name: "Update" });
    const runtimeRows = within(card as HTMLElement).getAllByRole("listitem");
    expect(runtimeRows).toHaveLength(1);
    expect(runtimeRows[0]).toHaveTextContent("Antigravityv1.2.0 → v1.3.0");

    fireEvent.click(within(card as HTMLElement).getByRole("button", { name: "Update" }));

    await waitFor(() => {
      expect(bridge.updateAgentBinary).toHaveBeenCalledWith({
        agentKind: "antigravity",
        envKind: "posix",
      });
    });
    expect(bridge.updateAcpRegistryAgent).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(within(card as HTMLElement).queryByRole("button", { name: "Update" })).toBeNull();
    });
    expect(screen.queryByText("Unable to refresh Antigravity status.")).toBeNull();
  });

  it("reports an Antigravity CLI detection failure after updating", async () => {
    statusesState.agentStatuses = [
      makeAntigravityStatus({
        cliInstalled: true,
        acpInstalled: true,
        cliVersion: "1.2.0",
        acpVersion: "1.2.0",
      }),
    ];
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "1.3.0" });
    bridge.refreshAgentStatuses.mockRejectedValueOnce(new Error("CLI detection failed"));
    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const card = screen
      .getByText(/First-class Antigravity integration/u)
      .closest('[data-slot="card"]');
    fireEvent.click(await within(card as HTMLElement).findByRole("button", { name: "Update" }));

    expect(await screen.findByText("CLI detection failed")).toBeInTheDocument();
  });

  it("does not report a successful update when refreshed detection is missing", async () => {
    statusesState.agentStatuses = [
      makeAntigravityStatus({
        cliInstalled: true,
        acpInstalled: true,
        cliVersion: "1.2.0",
        acpVersion: "1.2.0",
      }),
    ];
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "1.3.0" });
    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const card = screen
      .getByText(/First-class Antigravity integration/u)
      .closest('[data-slot="card"]');
    fireEvent.click(await within(card as HTMLElement).findByRole("button", { name: "Update" }));

    expect(await screen.findByText("Unable to refresh Antigravity status.")).toBeInTheDocument();
  });

  it("keeps a pre-adoption generic install of a native-support alias listed", async () => {
    settingsState.acpRegistryInstalledAgents = {
      gemini: installedRecord({
        id: "gemini",
        name: "Gemini",
        version: "1.0.0",
        adapterKind: "acp-generic:gemini",
      }),
    };

    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    // Hiding it would strip the only surface that can update or remove it.
    expect(screen.getByText("Gemini through ACP")).toBeInTheDocument();
  });

  it("never surfaces the retired antigravity-acp registry artifact", async () => {
    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    // The artifact is retired: the upstream listing no longer serves it, the
    // settings migration strips its install records, and installs of it are
    // refused — the native card is the only Antigravity surface left.
    expect(screen.queryByText("Official Antigravity registry runtime")).not.toBeInTheDocument();
    expect(screen.queryByText(/antigravity-acp/u)).not.toBeInTheDocument();
    expect(screen.getByText(/First-class Antigravity integration/u)).toBeInTheDocument();
  });

  it("routes Antigravity installation into the selected WSL distro", async () => {
    bridge.platform = "win32";
    const project = makeProject({
      id: "wsl-project",
      name: "WSL Project",
      location: {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/repo",
        uncPath: "\\\\wsl.localhost\\Ubuntu\\repo",
      },
    });
    appState.projects = [project];
    bridge.refreshAgentStatuses.mockResolvedValue({
      windows: [],
      wsl: [
        {
          ...makeAntigravityStatus({
            cliInstalled: true,
            acpInstalled: true,
            cliVersion: "1.2.0",
            acpVersion: "1.2.0",
          }),
          envKind: "wsl",
          envDistro: "Ubuntu",
        },
      ],
      fromCache: false,
    });
    render(<AcpRegistrySettings />);
    selectMachine("local/wsl:Ubuntu");

    await screen.findByRole("heading", { name: "Agent Registry" });
    // The heading paints before the mount's registry listing settles, so wait
    // for the loaded Antigravity card instead of racing the pending state.
    const card = (await screen.findByText(/First-class Antigravity integration/u)).closest(
      '[data-slot="card"]',
    );
    await chooseCardInstall(card as HTMLElement, "Install Antigravity");
    const input = runAgentInstallCommandMock.mock.calls.at(-1)?.[0] as
      | { project?: Project; onCommandComplete: (code: number) => void }
      | undefined;
    expect(input?.project).toBe(project);
    await act(async () => input?.onCommandComplete(0));

    await waitFor(() => {
      expect(bridge.refreshAgentStatuses).toHaveBeenCalledWith(["Ubuntu"], {
        agentKinds: ["antigravity"],
      });
    });
    // The registry artifact is gone: WSL gets the shell installer alone.
    expect(bridge.installAcpRegistryAgent).not.toHaveBeenCalled();
  });

  it("reports when the freshly installed CLI is not detected afterwards", async () => {
    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const card = screen
      .getByText(/First-class Antigravity integration/u)
      .closest('[data-slot="card"]');
    fireEvent.click(
      within(card as HTMLElement).getByRole("button", { name: "Install Antigravity" }),
    );
    const input = runAgentInstallCommandMock.mock.calls.at(-1)?.[0] as
      | { onCommandComplete: (code: number) => void }
      | undefined;
    await act(async () => input?.onCommandComplete(0));

    // The installer exited cleanly but detection never sees the CLI: the
    // install is not reported as successful.
    expect(await screen.findByText("Unable to refresh Antigravity status.")).toBeInTheDocument();
    expect(bridge.refreshAgentStatuses).toHaveBeenCalledWith([], {
      agentKinds: ["antigravity"],
    });
    expect(bridge.installAcpRegistryAgent).not.toHaveBeenCalled();
  });

  it("offers app-supported providers as native installs", async () => {
    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });

    const cases = [
      { pattern: /First-class Factory Droid integration/u, label: "Factory Droid" },
      { pattern: /First-class Gemini CLI integration/u, label: "Gemini" },
      { pattern: /First-class GitHub Copilot CLI integration/u, label: "GitHub Copilot" },
    ];

    for (const expected of cases) {
      const card = screen.getByText(expected.pattern).closest('[data-slot="card"]');
      expect(card).toBeTruthy();

      fireEvent.click(within(card as HTMLElement).getByRole("button", { name: "Install" }));

      await waitFor(() => {
        expect(runAgentInstallCommandMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            label: expected.label,
          }),
        );
      });
    }
  });

  it("offers Grok Build CLI as a native Windows install", async () => {
    bridge.platform = "win32";
    const windowsProject = makeProject({
      id: "windows-project",
      name: "Windows Project",
      location: { kind: "windows", path: "C:\\repo" },
    });
    appState.projects = [windowsProject];

    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const grokCard = (
      await screen.findByText(/Run Grok Build in a terminal or use ACP for chat/u)
    ).closest('[data-slot="card"]');
    expect(grokCard).toBeTruthy();
    expect(within(grokCard as HTMLElement).queryByText(/Windows is not supported/u)).toBeNull();

    fireEvent.click(within(grokCard as HTMLElement).getByRole("button", { name: "Install" }));

    fireEvent.click(await screen.findByRole("menuitem", { name: "Install CLI / ACP" }));

    await waitFor(() => {
      expect(runAgentInstallCommandMock).toHaveBeenCalledWith(
        expect.objectContaining({
          label: "Grok Build",
        }),
      );
    });
    const installInput = runAgentInstallCommandMock.mock.calls[0]?.[0] as
      | { command: (project: Project) => string }
      | undefined;
    const command = installInput?.command(windowsProject);
    expect(command).toContain("irm https://grok.com/product/build/install.ps1 | iex");
  });

  it("runs Muse's native Windows install through the PowerShell installer", async () => {
    bridge.platform = "win32";
    const windowsProject = makeProject({
      id: "windows-project",
      name: "Windows Project",
      location: { kind: "windows", path: "C:\\repo" },
    });
    appState.projects = [windowsProject];

    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const museCard = screen
      .getByText(/First-class Muse Code integration/u)
      .closest('[data-slot="card"]');
    expect(museCard).toBeTruthy();
    fireEvent.click(within(museCard as HTMLElement).getByRole("button", { name: "Install" }));

    expect(runAgentInstallCommandMock).toHaveBeenCalledWith(
      expect.objectContaining({
        label: "Muse Code",
      }),
    );
    const installInput = runAgentInstallCommandMock.mock.calls[0]?.[0] as
      | { command: (project: Project) => string }
      | undefined;
    expect(installInput?.command(windowsProject)).toContain(
      "irm https://dev.meta.ai/install.ps1 | iex",
    );
  });

  it("keeps brew install commands mac-only", () => {
    const wslProject = makeProject({
      id: "wsl-project",
      name: "WSL Project",
      location: {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/home/demo/project",
        uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\demo\\project",
      },
    });
    const macProject = makeProject({
      id: "mac-project",
      name: "Mac Project",
      location: { kind: "posix", path: "/Users/demo/project" },
    });
    const entries = new Map(NATIVE_AGENT_REGISTRY_ENTRIES.map((entry) => [entry.id, entry]));

    expect(entries.get("codex")?.installCommand(wslProject)).toContain(
      "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
    );
    expect(entries.get("codex")?.installCommand(wslProject)).not.toContain("brew install");
    expect(entries.get("codex")?.installCommand(wslProject)).toContain(
      "npm install -g @openai/codex",
    );
    expect(entries.get("claude")?.installCommand(wslProject)).toContain(
      "curl -fsSL https://claude.ai/install.sh | bash",
    );
    expect(entries.get("claude")?.installCommand(wslProject)).not.toContain("brew install");
    expect(entries.get("opencode")?.installCommand(wslProject)).toContain("@opencode/cli@^2.4.1");
    expect(entries.get("opencode")?.installCommand(wslProject)).not.toContain("brew install");
    expect(entries.get("antigravity")?.installCommand(wslProject)).toContain(
      "curl -fsSL https://antigravity.google/cli/install.sh -o",
    );
    expect(entries.get("grok")?.docsUrl).toBe("https://grok.com/product/build");
    expect(entries.has("cursor")).toBe(false);
    expect(entries.get("grok")?.installCommand(macProject)).toContain(
      "curl -fsSL https://grok.com/product/build/install.sh | bash",
    );
    expect(entries.get("grok")?.installCommand(wslProject)).toContain(
      "curl -fsSL https://grok.com/product/build/install.sh | bash",
    );
    expect(entries.get("muse")?.installCommand(wslProject)).toContain(
      "curl -fsSL https://dev.meta.ai/install.sh | bash",
    );
    expect(entries.get("factory")?.installCommand(wslProject)).toContain(
      "curl -fsSL https://app.factory.ai/cli | sh",
    );
    expect(
      entries
        .get("grok")
        ?.runtimeSlots?.runtimes.find(({ id }) => id === "sdk")
        ?.installCommand?.(wslProject),
    ).toContain(`npm install -g '${CURSOR_SDK_INSTALL_SPEC}'`);
    expect(entries.get("gemini")?.installCommand(wslProject)).toContain(
      "npm install -g @google/gemini-cli",
    );
    expect(entries.get("commandcode")?.installCommand(wslProject)).toContain(
      'prefix="$(npm config get prefix)"',
    );
    expect(entries.get("commandcode")?.installCommand(wslProject)).toContain(
      'ln -sf "$prefix/bin/command-code" "$HOME/.local/bin/command-code"',
    );
    expect(entries.get("qwen")?.installCommand(wslProject)).toContain(
      "curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash",
    );
    expect(entries.get("qwen")?.installCommand(wslProject)).not.toContain("brew install");
    expect(entries.get("copilot")?.installCommand(wslProject)).toContain(
      "curl -fsSL https://gh.io/copilot-install | bash",
    );
    expect(entries.get("copilot")?.installCommand(wslProject)).not.toContain("brew install");
    expect(entries.get("fx")?.installCommand(wslProject)).toContain(
      "curl -fsSL https://fx.sh/setup.sh | bash",
    );

    withHostPlatform("darwin", () => {
      expect(entries.get("codex")?.installCommand(macProject)).toContain(
        "brew install --cask codex",
      );
      expect(entries.get("claude")?.installCommand(macProject)).toContain(
        "brew install --cask claude-code",
      );
      expect(entries.get("opencode")?.installCommand(macProject)).toContain("@opencode/cli@^2.4.1");
      const geminiMacInstall = entries.get("gemini")?.installCommand(macProject);
      expect(geminiMacInstall).toContain("npm install -g @google/gemini-cli");
      expect(geminiMacInstall).toContain("brew install gemini-cli");
      expect(geminiMacInstall!.indexOf("npm install -g @google/gemini-cli")).toBeLessThan(
        geminiMacInstall!.indexOf("brew install gemini-cli"),
      );
      expect(entries.get("qwen")?.installCommand(macProject)).toContain("brew install qwen-code");
      expect(entries.get("copilot")?.installCommand(macProject)).toContain(
        "brew install --cask copilot-cli",
      );
      expect(entries.get("fx")?.installCommand(macProject)).toContain(
        "curl -fsSL https://fx.sh/setup.sh | bash",
      );
    });

    withHostPlatform("win32", () => {
      const windowsProject = makeProject({
        id: "windows-project",
        name: "Windows Project",
        location: { kind: "windows", path: "C:\\repo" },
      });

      expect(entries.get("grok")?.installCommand(windowsProject)).toContain(
        "irm https://grok.com/product/build/install.ps1 | iex",
      );
      expect(entries.get("factory")?.installCommand(windowsProject)).toContain(
        "irm https://app.factory.ai/cli/windows | iex",
      );
      expect(
        entries
          .get("grok")
          ?.runtimeSlots?.runtimes.find(({ id }) => id === "sdk")
          ?.installCommand?.(windowsProject),
      ).toContain(`npm install -g '${CURSOR_SDK_INSTALL_SPEC}'`);
      expect(entries.get("gemini")?.installCommand(windowsProject)).toContain(
        "npm install -g @google/gemini-cli",
      );
      expect(entries.get("qwen")?.installCommand(windowsProject)).toContain(
        "irm https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.ps1 | iex",
      );
      expect(entries.get("copilot")?.installCommand(windowsProject)).toContain(
        "winget install GitHub.Copilot",
      );
    });
  });

  it("keeps ACP registry install pending until agent refresh completes", async () => {
    let resolveRefresh: (() => void) | undefined;
    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    await waitFor(() => expect(bridge.getAgentStatuses).toHaveBeenCalledTimes(1));
    bridge.refreshAgentStatuses.mockReturnValueOnce(
      new Promise<AgentStatusesResponse>((resolve) => {
        resolveRefresh = () => resolve(emptyStatusesResponse);
      }),
    );

    const glmCard = screen.getByText("GLM through ACP").closest('[data-slot="card"]');
    expect(glmCard).toBeTruthy();
    fireEvent.click(within(glmCard as HTMLElement).getByRole("button", { name: "Install" }));

    await screen.findByRole("button", { name: "Installing" });
    expect(screen.getByRole("button", { name: "Installing" })).toBeInTheDocument();

    resolveRefresh?.();
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Installing" })).toBeNull();
    });
  });

  it("keeps ACP registry installs visible after leaving and returning to the registry", async () => {
    const installed = [
      installedRecord({
        id: "glm-acp-agent",
        name: "GLM Agent",
        version: "1.1.3",
        adapterKind: "acp-generic:glm-acp-agent",
      }),
    ];
    bridge.installAcpRegistryAgent.mockResolvedValueOnce({ installed });
    const view = render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const glmCard = screen.getByText("GLM through ACP").closest('[data-slot="card"]');
    expect(glmCard).toBeTruthy();

    fireEvent.click(within(glmCard as HTMLElement).getByRole("button", { name: "Install" }));

    await waitFor(() => {
      expect(settingsState.syncAcpRegistryInstalledAgents).toHaveBeenCalledWith(installed);
    });

    view.unmount();
    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const remountedCard = screen.getByText("GLM through ACP").closest('[data-slot="card"]');
    expect(remountedCard).toBeTruthy();
    expect(
      within(remountedCard as HTMLElement).getByRole("button", { name: "Delete" }),
    ).toBeInTheDocument();
  });

  it("keeps registry-installed agents deletable after status rescan", async () => {
    settingsState.acpRegistryInstalledAgents = {
      "glm-acp-agent": installedRecord({
        id: "glm-acp-agent",
        name: "GLM Agent",
        version: "1.1.3",
        adapterKind: "acp-generic:glm-acp-agent",
      }),
    };
    statusesState.agentStatuses = [
      makeStatus("acp-generic:glm-acp-agent", {
        label: "GLM Agent",
        envKind: "windows",
      }),
    ];

    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const glmCard = screen.getByText("GLM through ACP").closest('[data-slot="card"]');
    expect(glmCard).toBeTruthy();

    fireEvent.click(within(glmCard as HTMLElement).getByRole("button", { name: "Delete" }));

    await waitFor(() => {
      expect(bridge.removeAcpRegistryAgent).toHaveBeenCalledWith({ agentId: "glm-acp-agent" });
    });
  });

  it("uses project-backed WSL targets on Windows", async () => {
    bridge.platform = "win32";
    const wslProject = makeProject({
      id: "wsl-project",
      name: "WSL Project",
      location: {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/home/demo/project",
        uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\demo\\project",
      },
    });
    appState.projects = [wslProject];

    render(<AcpRegistrySettings />);
    selectMachine("local/wsl:Ubuntu");

    await screen.findByRole("heading", { name: "Agent Registry" });
    const codexCard = screen
      .getByText(/First-class Codex CLI integration/u)
      .closest('[data-slot="card"]');
    expect(codexCard).toBeTruthy();

    fireEvent.click(within(codexCard as HTMLElement).getByRole("button", { name: "Install" }));

    await waitFor(() => {
      expect(runAgentInstallCommandMock).toHaveBeenCalledWith(
        expect.objectContaining({
          label: "Codex",
          project: wslProject,
        }),
      );
    });
  });

  it("shows WSL detection separately from local detection", async () => {
    bridge.platform = "win32";
    appState.projects = [
      makeProject({
        id: "wsl-project",
        name: "WSL Project",
        location: {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/home/demo/project",
          uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\demo\\project",
        },
      }),
    ];
    statusesState.wslAgentStatuses = [
      makeStatus("codex", {
        label: "Codex WSL",
        envKind: "wsl",
        envDistro: "Ubuntu",
      }),
    ];

    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const localCodexCard = screen
      .getByText(/First-class Codex CLI integration/u)
      .closest('[data-slot="card"]');
    expect(localCodexCard).toBeTruthy();
    expect(within(localCodexCard as HTMLElement).queryByText("Detected")).toBeNull();
    expect(
      within(localCodexCard as HTMLElement).getByRole("button", { name: "Install" }),
    ).toBeInTheDocument();

    selectMachine("local/wsl:Ubuntu");

    const wslCodexCard = screen
      .getByText(/First-class Codex CLI integration/u)
      .closest('[data-slot="card"]');
    expect(wslCodexCard).toBeTruthy();
    expect(within(wslCodexCard as HTMLElement).getByText("Detected")).toBeInTheDocument();
    expect(
      within(wslCodexCard as HTMLElement).queryByRole("button", { name: "Install" }),
    ).toBeNull();
  });

  it("shows WSL detection for app-supported native providers", async () => {
    statusesState.agentStatuses = [
      { ...makeGrokSdkStatus({ sdkInstalled: true }), envKind: "windows" },
    ];
    statusesState.wslAgentStatuses = [
      { ...makeGrokSdkStatus({ sdkInstalled: true }), envKind: "wsl", envDistro: "Ubuntu" },
    ];

    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const cursorCard = screen
      .getByText(/Run Grok Build in a terminal or use ACP for chat/u)
      .closest('[data-slot="card"]');
    expect(cursorCard).toBeTruthy();
    expect(within(cursorCard as HTMLElement).getByText("Detected")).toBeInTheDocument();
    expect(screen.queryByText("Cursor through ACP")).not.toBeInTheDocument();

    selectMachine("local/wsl:Ubuntu");
    const wslCursorCard = screen
      .getByText(/Run Grok Build in a terminal or use ACP for chat/u)
      .closest('[data-slot="card"]');
    expect(wslCursorCard).toBeTruthy();
    expect(within(wslCursorCard as HTMLElement).getByText("Detected")).toBeInTheDocument();
    expect(screen.queryByText("Cursor through ACP")).not.toBeInTheDocument();
  });

  it("does not label generic ACP registry agent statuses as detected", async () => {
    statusesState.agentStatuses = [
      makeStatus("acp-generic:glm-acp-agent", {
        label: "GLM Agent",
        envKind: "windows",
      }),
    ];

    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const glmCard = screen.getByText("GLM through ACP").closest('[data-slot="card"]');
    expect(glmCard).toBeTruthy();
    expect(within(glmCard as HTMLElement).queryByText("Detected")).toBeNull();
    expect(
      within(glmCard as HTMLElement).getByRole("button", { name: "Install" }),
    ).toBeInTheDocument();
  });

  it("opens missing-auth WSL login commands in the matching WSL project", async () => {
    bridge.platform = "win32";
    const wslProject = makeProject({
      id: "wsl-project",
      name: "WSL Project",
      location: {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/home/demo/project",
        uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\demo\\project",
      },
    });
    appState.projects = [wslProject];
    statusesState.wslAgentStatuses = [
      makeStatus("codex", {
        label: "Codex WSL",
        authState: "missing",
        loginCommand: "codex login",
        envKind: "wsl",
        envDistro: "Ubuntu",
      }),
    ];

    render(<AcpRegistrySettings />);
    selectMachine("local/wsl:Ubuntu");

    await screen.findByRole("heading", { name: "Agent Registry" });
    const codexCard = screen
      .getByText(/First-class Codex CLI integration/u)
      .closest('[data-slot="card"]');
    expect(codexCard).toBeTruthy();

    fireEvent.click(within(codexCard as HTMLElement).getByRole("button", { name: "Login" }));

    expect(runAgentLoginCommandMock).toHaveBeenCalledWith(
      expect.objectContaining({
        label: "Codex WSL",
        command: "codex login",
        project: wslProject,
        onCommandComplete: expect.any(Function),
      }),
    );
  });

  it("preserves a native provider's terminal-login preference", async () => {
    statusesState.agentStatuses = [
      makeStatus("grok", {
        label: "Grok Build",
        authState: "missing",
        authMethods: [{ id: "agent-auth", name: "Agent auth", type: "agent" }],
        loginCommand: "grok login --device-auth",
        preferTerminalLogin: true,
      }),
    ];

    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const grokCard = screen
      .getByText(/Run Grok Build in a terminal or use ACP for chat/u)
      .closest('[data-slot="card"]');
    expect(grokCard).toBeTruthy();

    fireEvent.click(within(grokCard as HTMLElement).getByRole("button", { name: "Login" }));

    expect(runAgentLoginCommandMock).toHaveBeenCalledWith(
      expect.objectContaining({
        label: "Grok Build",
        command: "grok login --device-auth",
      }),
    );
    expect(bridge.authenticateAcpAgent).not.toHaveBeenCalled();
  });

  it("runs ACP agent-owned auth from registry cards", async () => {
    settingsState.acpRegistryInstalledAgents = {
      "glm-acp-agent": {
        id: "glm-acp-agent",
        name: "GLM Agent",
        version: "1.1.3",
        installedAt: new Date(0).toISOString(),
        adapterKind: "acp-generic:glm-acp-agent",
        installKind: "generic",
      },
    };
    statusesState.agentStatuses = [
      makeStatus("acp-generic:glm-acp-agent", {
        label: "GLM Agent",
        authState: "missing",
        authMethods: [{ id: "sso", name: "SSO" }],
      }),
    ];

    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const glmCard = screen.getByText("GLM through ACP").closest('[data-slot="card"]');
    expect(glmCard).toBeTruthy();

    fireEvent.click(within(glmCard as HTMLElement).getByRole("button", { name: "Login" }));

    expect(bridge.authenticateAcpAgent).toHaveBeenCalledWith({
      agentKind: "acp-generic:glm-acp-agent",
      methodId: "sso",
    });
    await waitFor(() => expect(bridge.focusWindow).toHaveBeenCalled());
    await waitFor(() => expect(bridge.refreshAgentStatuses).toHaveBeenCalled());
  });

  it("does not infer login is required from auth methods after ACP session setup", async () => {
    settingsState.acpRegistryInstalledAgents = {
      "glm-acp-agent": {
        id: "glm-acp-agent",
        name: "GLM Agent",
        version: "1.1.3",
        installedAt: new Date(0).toISOString(),
        adapterKind: "acp-generic:glm-acp-agent",
        installKind: "generic",
      },
    };
    statusesState.agentStatuses = [
      makeStatus("acp-generic:glm-acp-agent", {
        label: "GLM Agent",
        authState: "unknown",
        acpSessionEstablished: true,
        authMethods: [{ id: "sso", name: "SSO" }],
      }),
    ];

    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const glmCard = screen.getByText("GLM through ACP").closest('[data-slot="card"]');
    expect(glmCard).toBeTruthy();
    expect(within(glmCard as HTMLElement).queryByRole("button", { name: "Login" })).toBeNull();
  });

  it("runs Factory agent-owned auth from its native card", async () => {
    statusesState.agentStatuses = [
      makeStatus("factory", {
        label: "Factory Droid",
        authState: "missing",
        authMethods: [{ id: "device-pairing", name: "Sign in with browser", type: "agent" }],
      }),
    ];

    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const factoryCard = screen
      .getByText(/First-class Factory Droid integration/u)
      .closest('[data-slot="card"]');
    expect(factoryCard).toBeTruthy();

    fireEvent.click(within(factoryCard as HTMLElement).getByRole("button", { name: "Login" }));

    expect(bridge.authenticateAcpAgent).toHaveBeenCalledWith({
      agentKind: "factory",
      methodId: "device-pairing",
    });
    await waitFor(() => expect(bridge.focusWindow).toHaveBeenCalled());
    await waitFor(() =>
      expect(bridge.refreshAgentStatuses).toHaveBeenCalledWith([], {
        agentKinds: ["factory"],
        envs: [{ kind: "native" }],
      }),
    );
  });

  it("shows an Update button when the registry advertises a newer ACP version", async () => {
    settingsState.acpRegistryInstalledAgents = {
      "glm-acp-agent": {
        id: "glm-acp-agent",
        name: "GLM Agent",
        version: "1.0.0",
        installedAt: new Date(0).toISOString(),
        adapterKind: "acp-generic:glm-acp-agent",
        installKind: "generic",
      },
    };
    statusesState.agentStatuses = [makeStatus("acp-generic:glm-acp-agent", { label: "GLM Agent" })];

    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const glmCard = screen.getByText("GLM through ACP").closest('[data-slot="card"]');
    expect(glmCard).toBeTruthy();
    const updateButton = within(glmCard as HTMLElement).getByRole("button", {
      name: /Update to v1\.1\.3/u,
    });

    fireEvent.click(updateButton);

    await waitFor(() => {
      expect(bridge.updateAcpRegistryAgent).toHaveBeenCalledWith({ agentId: "glm-acp-agent" });
    });
  });

  it("hides the Update button when the installed ACP version is current", async () => {
    settingsState.acpRegistryInstalledAgents = {
      "glm-acp-agent": {
        id: "glm-acp-agent",
        name: "GLM Agent",
        version: "1.1.3",
        installedAt: new Date(0).toISOString(),
        adapterKind: "acp-generic:glm-acp-agent",
        installKind: "generic",
      },
    };

    render(<AcpRegistrySettings />);

    await screen.findByRole("heading", { name: "Agent Registry" });
    const glmCard = screen.getByText("GLM through ACP").closest('[data-slot="card"]');
    expect(glmCard).toBeTruthy();
    expect(
      within(glmCard as HTMLElement).queryByRole("button", { name: /Update to v/u }),
    ).toBeNull();
  });

  it("runs ACP registry auth in the selected WSL environment", async () => {
    settingsState.acpRegistryInstalledAgents = {
      "glm-acp-agent": {
        id: "glm-acp-agent",
        name: "GLM Agent",
        version: "1.1.3",
        installedAt: new Date(0).toISOString(),
        adapterKind: "acp-generic:glm-acp-agent",
        installKind: "generic",
      },
    };
    statusesState.agentStatuses = [
      makeStatus("acp-generic:glm-acp-agent", {
        label: "GLM Agent",
        authState: "missing",
        authMethods: [{ id: "sso", name: "SSO" }],
        envKind: "windows",
      }),
    ];
    statusesState.wslAgentStatuses = [
      makeStatus("acp-generic:glm-acp-agent", {
        label: "GLM Agent",
        authState: "missing",
        authMethods: [{ id: "sso", name: "SSO" }],
        envKind: "wsl",
        envDistro: "Ubuntu",
      }),
    ];

    render(<AcpRegistrySettings />);
    selectMachine("local/wsl:Ubuntu");

    await screen.findByRole("heading", { name: "Agent Registry" });
    const glmCard = screen.getByText("GLM through ACP").closest('[data-slot="card"]');
    expect(glmCard).toBeTruthy();

    await act(async () => {
      fireEvent.click(within(glmCard as HTMLElement).getByRole("button", { name: "Login" }));
    });

    expect(bridge.authenticateAcpAgent).toHaveBeenCalledWith({
      agentKind: "acp-generic:glm-acp-agent",
      methodId: "sso",
      envKind: "wsl",
      wslDistro: "Ubuntu",
    });
  });

  it("fills the full viewport height without outer bottom padding and reserves scope-bar room inside the scroll area", async () => {
    const { container, rerender } = render(<AcpRegistrySettings />);
    await screen.findByRole("heading", { name: "Agent Registry" });

    const root = container.firstElementChild as HTMLElement;
    const inner = root.firstElementChild as HTMLElement;
    const scrollArea = container.querySelector<HTMLElement>("[data-settings-scroll-area]");
    expect(root).toHaveClass("h-full", "min-h-0");
    expect(root).not.toHaveClass("pb-8");
    expect(inner).toHaveClass("min-h-0", "flex-1");
    expect(scrollArea).toHaveClass("min-h-0", "flex-1", "overflow-y-auto", "pb-8");
    expect(scrollArea).not.toHaveClass("pb-20");

    act(() => {
      useRemoteServersStore.setState({
        servers: [
          {
            connectionId: "conn-1",
            desktopId: "conn-1",
            label: "Studio",
            endpoint: "https://conn-1.test",
            accessToken: "token",
            scopes: [],
          },
        ],
      });
    });
    rerender(<AcpRegistrySettings />);

    // A paired machine with no project is not a scope the pill offers, so it
    // must not reserve bar room either.
    expect(scrollArea).toHaveClass("pb-8");
    expect(scrollArea).not.toHaveClass("pb-20");

    act(() => {
      appState.projects = [
        {
          id: "studio-project",
          name: "Studio project",
          createdAt: "2026-01-01T00:00:00.000Z",
          location: { kind: "posix", path: "/studio", remoteServerId: "conn-1" },
        },
      ];
    });
    rerender(<AcpRegistrySettings />);

    expect(scrollArea).toHaveClass("pb-20");
    expect(scrollArea).not.toHaveClass("pb-8");

    act(() => {
      appState.projects = [];
    });
  });

  it("scopes ACP registry installs per machine and passes the selected WSL target", async () => {
    bridge.platform = "win32";
    appState.projects = [
      makeProject({
        id: "wsl-project",
        name: "WSL Project",
        location: {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/home/demo/project",
          uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\demo\\project",
        },
      }),
    ];
    settingsState.acpRegistryInstalledAgents = {
      "glm-acp-agent": {
        ...installedRecord({
          id: "glm-acp-agent",
          name: "GLM Agent",
          version: "1.1.3",
          adapterKind: "acp-generic:glm-acp-agent",
        }),
        installations: {
          native: {
            version: "1.1.3",
            target: "windows-x86_64",
            installedAt: new Date(0).toISOString(),
          },
        },
      },
    };

    render(<AcpRegistrySettings />);
    await screen.findByRole("heading", { name: "Agent Registry" });

    // Native machine sees the Windows install as deletable.
    const localGlmCard = screen
      .getByText("GLM through ACP")
      .closest('[data-slot="card"]') as HTMLElement;
    expect(within(localGlmCard).getByRole("button", { name: "Delete" })).toBeInTheDocument();

    // Switching to WSL Ubuntu offers installing there instead of mirroring the Windows install.
    selectMachine("local/wsl:Ubuntu");
    const wslGlmCard = screen
      .getByText("GLM through ACP")
      .closest('[data-slot="card"]') as HTMLElement;
    expect(within(wslGlmCard).queryByRole("button", { name: "Delete" })).toBeNull();
    fireEvent.click(within(wslGlmCard).getByRole("button", { name: "Install" }));

    await waitFor(() => {
      expect(bridge.installAcpRegistryAgent).toHaveBeenCalledWith({
        agentId: "glm-acp-agent",
        target: { kind: "wsl", distro: "Ubuntu" },
      });
    });
  });

  it("scopes registry, detection, probes, installs, updates, auth, and deletes to the selected remote machine", async () => {
    useRemoteServersStore.setState({
      servers: [
        {
          connectionId: "conn-1",
          desktopId: "conn-1",
          label: "Studio",
          endpoint: "https://conn-1.test",
          accessToken: "token",
          platform: "linux",
          scopes: [],
        },
      ],
      runtime: {
        "conn-1": {
          status: "online",
          projects: [],
          threads: [],
          agentStatuses: {
            windows: [
              makeStatus("codex", {
                label: "Codex",
                version: "0.140.0",
                envKind: "posix",
              }),
              makeStatus("claude", {
                label: "Claude Code",
                installed: false,
                envKind: "posix",
              }),
              makeStatus("acp-generic:glm-acp-agent", {
                label: "GLM Agent",
                version: "1.0.0",
                authState: "missing",
                authMethods: [{ id: "sso", name: "SSO" }],
                envKind: "posix",
              }),
            ],
            wsl: [],
            updatedAt: new Date(0).toISOString(),
          },
        },
      },
    });
    let glmUpdated = false;
    remoteClientMock.callRemoteProcedure.mockImplementation(async (procedure) => {
      if (procedure === "listAcpRegistry") return registry;
      if (procedure === "getLatestAgentVersion") return { source: "npm", version: "2.0.0" };
      if (procedure === "updateAcpRegistryAgent") {
        glmUpdated = true;
        return { installed: [] };
      }
      if (procedure === "installAcpRegistryAgent") return { installed: [] };
      if (procedure === "removeAcpRegistryAgent") return { installed: [] };
      if (procedure === "authenticateAcpAgent") return undefined;
      if (procedure === "refreshAgentStatuses") return { windows: [], wsl: [], fromCache: false };
      throw new Error(`Unexpected procedure ${procedure}`);
    });
    remoteClientMock.agentStatuses.mockImplementation(async () => ({
      windows: [
        makeStatus("codex", { label: "Codex", version: "0.140.0", envKind: "posix" }),
        makeStatus("acp-generic:glm-acp-agent", {
          label: "GLM Agent",
          version: glmUpdated ? "1.1.3" : "1.0.0",
          ...(glmUpdated
            ? {}
            : { authState: "missing" as const, authMethods: [{ id: "sso", name: "SSO" }] }),
          envKind: "posix",
        }),
      ],
      wsl: [],
      updatedAt: new Date(glmUpdated ? 2 : 1).toISOString(),
    }));

    render(<AcpRegistrySettings />);
    selectMachine("remote:conn-1");

    await waitFor(() =>
      expect(remoteClientMock.callRemoteProcedure).toHaveBeenCalledWith("listAcpRegistry", {}),
    );

    const codexCard = screen
      .getByText(/First-class Codex CLI integration/u)
      .closest('[data-slot="card"]') as HTMLElement;
    expect(within(codexCard).getByText("Detected")).toBeInTheDocument();
    expect(within(codexCard).getByText("v0.140.0")).toBeInTheDocument();

    // Uninstalled native providers probe the remote host and install using the
    // remote machine's platform (Linux bash, not local macOS Homebrew) and host.
    const claudeCard = screen
      .getByText(/First-class Claude Code integration/u)
      .closest('[data-slot="card"]') as HTMLElement;
    expect(await within(claudeCard).findByText("v2.0.0")).toBeInTheDocument();
    fireEvent.click(within(claudeCard).getByRole("button", { name: "Install" }));
    const installInput = runAgentInstallCommandMock.mock.calls.at(-1)?.[0] as
      | {
          project?: Project;
          command: (project: Project) => string;
          onCommandComplete: (code: number) => void;
        }
      | undefined;
    expect(installInput?.project?.remoteServerId).toBe("conn-1");
    expect(installInput?.project?.location).toEqual({
      kind: "posix",
      path: "~",
      remoteServerId: "conn-1",
    });
    const linuxCommand = installInput!.command(installInput!.project!);
    expect(linuxCommand).toContain("https://claude.ai/install.sh");
    expect(linuxCommand).not.toContain("brew");
    await act(async () => installInput?.onCommandComplete(0));
    await waitFor(() =>
      expect(remoteClientMock.callRemoteProcedure).toHaveBeenCalledWith("refreshAgentStatuses", {
        wslDistros: [],
        scope: { agentKinds: ["claude"] },
      }),
    );

    // Outdated generic ACP agent on remote shows remote Update, Login, and Delete.
    const glmCard = screen
      .getByText("GLM through ACP")
      .closest('[data-slot="card"]') as HTMLElement;
    expect(within(glmCard).getByText("v1.0.0")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(within(glmCard).getByRole("button", { name: "Login" }));
    });
    expect(remoteClientMock.callRemoteProcedure).toHaveBeenCalledWith("authenticateAcpAgent", {
      agentKind: "acp-generic:glm-acp-agent",
      methodId: "sso",
      envKind: "posix",
    });
    expect(bridge.authenticateAcpAgent).not.toHaveBeenCalled();

    fireEvent.click(within(glmCard).getByRole("button", { name: /Update to v1\.1\.3/u }));

    await waitFor(() =>
      expect(remoteClientMock.callRemoteProcedure).toHaveBeenCalledWith("updateAcpRegistryAgent", {
        agentId: "glm-acp-agent",
      }),
    );
    expect(settingsState.syncAcpRegistryInstalledAgents).not.toHaveBeenCalled();
    expect(bridge.updateAcpRegistryAgent).not.toHaveBeenCalled();

    const refreshedGlmCard = (await screen.findByText("GLM through ACP")).closest(
      '[data-slot="card"]',
    ) as HTMLElement;
    fireEvent.click(await within(refreshedGlmCard).findByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(remoteClientMock.callRemoteProcedure).toHaveBeenCalledWith("removeAcpRegistryAgent", {
        agentId: "glm-acp-agent",
      }),
    );
    expect(bridge.removeAcpRegistryAgent).not.toHaveBeenCalled();
  });

  it("installs ACP registry agents on a remote WSL machine with the matching target", async () => {
    useRemoteServersStore.setState({
      servers: [
        {
          connectionId: "conn-1",
          desktopId: "conn-1",
          label: "Studio",
          endpoint: "https://conn-1.test",
          accessToken: "token",
          platform: "win32",
          scopes: [],
        },
      ],
      runtime: {
        "conn-1": {
          status: "online",
          projects: [],
          threads: [],
          agentStatuses: {
            windows: [],
            wsl: [
              makeStatus("codex", {
                label: "Codex",
                installed: true,
                envKind: "wsl",
                envDistro: "Ubuntu",
              }),
            ],
            updatedAt: new Date(0).toISOString(),
          },
        },
      },
    });
    remoteClientMock.callRemoteProcedure.mockImplementation(async (procedure) => {
      if (procedure === "listAcpRegistry") return registry;
      if (procedure === "getLatestAgentVersion") return { source: "npm", version: "2.0.0" };
      if (procedure === "installAcpRegistryAgent") return { installed: [] };
      throw new Error(`Unexpected procedure ${procedure}`);
    });
    remoteClientMock.agentStatuses.mockResolvedValue({
      windows: [],
      wsl: [
        makeStatus("codex", {
          label: "Codex",
          installed: true,
          envKind: "wsl",
          envDistro: "Ubuntu",
        }),
        makeStatus("acp-generic:glm-acp-agent", {
          label: "GLM Agent",
          version: "1.1.3",
          envKind: "wsl",
          envDistro: "Ubuntu",
        }),
      ],
      updatedAt: new Date(1).toISOString(),
    });

    render(<AcpRegistrySettings />);
    selectMachine("remote:conn-1/wsl:Ubuntu");

    const glmCard = (await screen.findByText("GLM through ACP")).closest(
      '[data-slot="card"]',
    ) as HTMLElement;
    fireEvent.click(within(glmCard).getByRole("button", { name: "Install" }));

    await waitFor(() =>
      expect(remoteClientMock.callRemoteProcedure).toHaveBeenCalledWith("installAcpRegistryAgent", {
        agentId: "glm-acp-agent",
        target: { kind: "wsl", distro: "Ubuntu" },
      }),
    );
    expect(bridge.installAcpRegistryAgent).not.toHaveBeenCalled();
    expect(settingsState.syncAcpRegistryInstalledAgents).not.toHaveBeenCalled();
  });

  it("shows an offline notice and disables remote installs, updates, deletes, and refresh when offline", async () => {
    useRemoteServersStore.setState({
      servers: [
        {
          connectionId: "conn-1",
          desktopId: "conn-1",
          label: "Studio",
          endpoint: "https://conn-1.test",
          accessToken: "token",
          scopes: [],
        },
      ],
      runtime: {
        "conn-1": {
          status: "offline",
          projects: [],
          threads: [],
          agentStatuses: {
            windows: [
              makeStatus("codex", {
                label: "Codex",
                version: "0.140.0",
                envKind: "posix",
              }),
            ],
            wsl: [],
            updatedAt: new Date(0).toISOString(),
          },
        },
      },
    });

    render(<AcpRegistrySettings />);
    selectMachine("remote:conn-1");

    expect(
      await screen.findByText("Studio is offline. Showing last known status."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh registry" })).toBeDisabled();
    const claudeCard = screen
      .getByText(/First-class Claude Code integration/u)
      .closest('[data-slot="card"]') as HTMLElement;
    expect(within(claudeCard).getByRole("button", { name: "Install" })).toBeDisabled();
    expect(remoteClientMock.callRemoteProcedure).not.toHaveBeenCalled();
  });
});
