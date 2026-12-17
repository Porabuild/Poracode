import { useState, type ReactNode } from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentCapabilitySchema,
  agentStatusSchema,
  type AcpRegistryListResult,
  type AgentStatus,
  type AgentStatusesResponse,
  type InstalledAcpRegistryAgent,
  type Project,
} from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import {
  loadAcpRegistryListing,
  resetAcpRegistryListingCache,
} from "@/renderer/components/providers/useCombinedProviderRuntimeUpdates";
import "@/renderer/components/providers/antigravity";
import { resetProviderUpdateQueueStore } from "@/renderer/components/providers/settings/providerUpdateQueueStore";
import { useMachineSelectionStore } from "@/renderer/state/machineSelectionStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import type { AgentsViewTab } from "./AgentsHeader";

const statusesState = {
  agentStatuses: [] as AgentStatus[],
  wslAgentStatuses: [] as AgentStatus[],
  discoveryScanning: false,
  inFirstLaunchDiscovery: false,
};

const settingsState = {
  disabledAgents: [] as string[],
  hiddenModels: {} as Record<string, string[]>,
  providerOrder: [] as string[],
  machineScopeModes: {
    providerOrder: "synced" as const,
    hiddenModels: "synced" as const,
    disabledAgents: "synced" as const,
  },
  machineSettings: {} as Record<string, { providerOrder?: string[] }>,
  agentInstances: {} as Record<string, unknown>,
  acpRegistryInstalledAgents: {} as Record<string, InstalledAcpRegistryAgent>,
  setProviderOrder: vi.fn<(order: string[]) => void>(),
  setMachineScopeMode: vi.fn<(domain: string, mode: string) => void>(),
  setMachineProviderOrder: vi.fn<(machineId: string, order: string[]) => void>(),
  lockProviderOrderToMachine: vi.fn<(machineId: string) => void>(),
  syncAcpRegistryInstalledAgents: vi.fn<(installed: InstalledAcpRegistryAgent[]) => void>(),
};

const appState = { projects: [] as Project[] };

const bridge = {
  listAcpRegistry: vi.fn<() => Promise<AcpRegistryListResult>>(),
  getAgentStatuses: vi.fn<() => Promise<AgentStatusesResponse>>(),
  refreshAgentStatuses: vi.fn<() => Promise<AgentStatusesResponse>>(),
  getLatestAgentVersion:
    vi.fn<(payload: { agentKind: string }) => Promise<{ source: string; version?: string }>>(),
};

const remoteClientMock = vi.hoisted(() => ({
  endpoint: "https://conn-1.test",
  callRemoteProcedure: vi.fn<(procedure: string, payload: unknown) => Promise<unknown>>(),
  agentStatuses: vi.fn<() => Promise<unknown>>(),
  agentSlashCommands: vi.fn<(kind: string) => Promise<{ kind: string; commands: never[] }>>(),
}));

vi.mock("@/renderer/state/agentStatusesStore", () => {
  const useAgentStatusesStore = (selector: (state: typeof statusesState) => unknown) =>
    selector({ ...statusesState });
  useAgentStatusesStore.getState = () => ({
    ...statusesState,
    resetDiscoveredAgents: () => undefined,
  });
  return {
    useAgentStatusesStore,
    isDetectingAgentsForLocation: () => false,
  };
});

vi.mock("@/renderer/state/sharedSettingsStore", () => ({
  useSharedSettings: Object.assign(
    (selector: (state: typeof settingsState) => unknown) => selector(settingsState),
    { getState: () => settingsState },
  ),
}));

vi.mock("@/renderer/state/appStore", () => {
  const useAppStore = (selector: (state: typeof appState) => unknown) => selector(appState);
  useAppStore.getState = () => appState;
  return { useAppStore };
});

vi.mock("@/renderer/state/remoteServersStore", async () => {
  const { create } = await import("zustand");
  return {
    useRemoteServersStore: create(() => ({
      servers: [] as unknown[],
      runtime: {} as Record<string, unknown>,
      withClient: async (
        _desktopId: string,
        invoke: (client: typeof remoteClientMock) => Promise<unknown>,
      ) => invoke(remoteClientMock),
    })),
  };
});

vi.mock("@/renderer/bridge", () => ({
  isRemoteSession: () => false,
  isWindows: () => false,
  isMac: () => true,
  readBridge: () => bridge,
}));

vi.mock("@dnd-kit/react", () => ({
  DragDropProvider: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  PointerSensor: { configure: () => ({}) },
  KeyboardSensor: { configure: () => ({}) },
}));

vi.mock("@dnd-kit/react/sortable", () => ({
  isSortable: () => false,
  useSortable: () => ({ ref: () => undefined, handleRef: () => undefined, isDragging: false }),
}));

vi.mock("@/renderer/components/common", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/components/common")>();
  return {
    ...actual,
    PixelLoader: () => <span data-testid="loader" />,
  };
});

vi.mock("@/renderer/components/providers/ProviderIcon", () => ({
  ProviderIcon: (props: { fallbackLabel?: string }) => <span>{props.fallbackLabel}</span>,
  registerProviderIcon: () => undefined,
}));

import { AgentsOverviewSettings } from "./AgentsOverviewSettings";

function makeStatus(kind: string, label: string, overrides?: Partial<AgentStatus>): AgentStatus {
  return agentStatusSchema.parse({
    kind,
    label,
    installed: true,
    version: "1.0.0",
    authState: "authenticated",
    envKind: "posix",
    capabilities: {
      models: [{ id: `${kind}-default`, label: `${label} Default` }],
      efforts: [],
      modelEfforts: {},
      modes: [],
      approvalPolicies: [],
      sandboxModes: [],
      supportsResume: true,
      supportsDirectInput: true,
      liveInputMode: "terminal",
    },
    ...overrides,
  });
}

const REGISTRY_RESULT: AcpRegistryListResult = {
  version: "1",
  agents: [
    {
      id: "goose",
      name: "Goose",
      version: "1.2.0",
      description: "Goose ACP agent",
      distribution: { npx: { package: "@block/goose-acp" } },
    },
  ],
};

function Harness(props: { initialTab?: AgentsViewTab }) {
  const [activeTab, setActiveTab] = useState<AgentsViewTab>(props.initialTab ?? "installed");
  return (
    <AgentsOverviewSettings
      activeTab={activeTab}
      onSelectTab={setActiveTab}
      onOpenAgentSettings={() => undefined}
    />
  );
}

describe("AgentsOverviewSettings", () => {
  beforeEach(() => {
    resetAcpRegistryListingCache();
    resetProviderUpdateQueueStore();
    useMachineSelectionStore.setState({ selectedMachineId: "local" });
    useRemoteServersStore.setState({ servers: [], runtime: {} });
    statusesState.agentStatuses = [
      makeStatus("claude", "Claude Code"),
      makeStatus("codex", "Codex"),
      makeStatus("gemini", "Gemini"),
      makeStatus("opencode", "OpenCode"),
      makeStatus("qoder", "Qoder"),
      makeStatus("pi", "Pi"),
    ];
    statusesState.wslAgentStatuses = [];
    bridge.listAcpRegistry.mockReset().mockResolvedValue(REGISTRY_RESULT);
    bridge.getAgentStatuses
      .mockReset()
      .mockResolvedValue({ windows: [], wsl: [], fromCache: true });
    bridge.refreshAgentStatuses
      .mockReset()
      .mockResolvedValue({ windows: [], wsl: [], fromCache: false });
    bridge.getLatestAgentVersion.mockReset().mockResolvedValue({ source: "unknown" });
    remoteClientMock.callRemoteProcedure.mockReset();
  });

  it("animates directional tab switches, keeps the tablist mounted with valid ARIA links, lazy-loads Registry, and preserves panel state", async () => {
    render(<Harness />);

    const heading = screen.getByRole("heading", { name: "Agents" });
    const tablist = screen.getByRole("tablist", { name: "Agents views" });
    const installedTab = screen.getByRole("tab", { name: /Installed/ });
    const registryTab = screen.getByRole("tab", { name: "Registry" });
    const installedPanel = screen.getByRole("tabpanel", { name: /^Installed/ });

    // WAI-ARIA tab <-> tabpanel linkage on initial mount.
    const installedControls = installedTab.getAttribute("aria-controls");
    expect(installedControls).toBeTruthy();
    expect(document.getElementById(installedControls!)).toBe(installedPanel);
    expect(installedPanel).toHaveAttribute("aria-labelledby", installedTab.id);

    // Initial mount: no directional enter animation, Registry is deferred until visited.
    expect(installedPanel.className).not.toContain("poracode-tab-panel-");
    expect(installedPanel).not.toHaveAttribute("hidden");
    expect(screen.queryByRole("tabpanel", { name: "Registry" })).toBeNull();
    expect(bridge.listAcpRegistry).not.toHaveBeenCalled();

    const filterInput = screen.getByRole("searchbox", { name: "Filter providers" });
    fireEvent.change(filterInput, { target: { value: "claude" } });
    expect(filterInput).toHaveValue("claude");

    // Switch Installed -> Registry: persistent header/tablist, directional enter, header action swap.
    fireEvent.click(registryTab);

    expect(screen.getByRole("heading", { name: "Agents" })).toBe(heading);
    expect(screen.getByRole("tablist", { name: "Agents views" })).toBe(tablist);
    expect(registryTab).toHaveAttribute("aria-selected", "true");
    expect(installedPanel).toHaveAttribute("hidden");
    expect(installedPanel.className).toBe("hidden");

    const registryPanel = screen.getByRole("tabpanel", { name: "Registry" });
    expect(registryPanel).not.toHaveAttribute("hidden");
    expect(registryPanel.className).toContain("poracode-tab-panel-from-right");
    const registryControls = registryTab.getAttribute("aria-controls");
    expect(registryControls).toBeTruthy();
    expect(document.getElementById(registryControls!)).toBe(registryPanel);
    expect(registryPanel).toHaveAttribute("aria-labelledby", registryTab.id);

    const refreshRegistryButton = screen.getByRole("button", { name: "Refresh registry" });
    expect(refreshRegistryButton.closest(".poracode-right-panel-header-in")).not.toBeNull();

    await waitFor(() => expect(bridge.listAcpRegistry).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("heading", { name: "Goose" })).toBeInTheDocument();

    const searchAgentsInput = screen.getByRole("textbox", { name: "Search agents" });
    fireEvent.change(searchAgentsInput, { target: { value: "goose" } });
    expect(searchAgentsInput).toHaveValue("goose");

    // Switch Registry -> Installed: enters from left and preserves Filter providers state.
    fireEvent.click(installedTab);

    expect(screen.getByRole("tablist", { name: "Agents views" })).toBe(tablist);
    expect(installedTab).toHaveAttribute("aria-selected", "true");
    expect(installedPanel).not.toHaveAttribute("hidden");
    expect(installedPanel.className).toContain("poracode-tab-panel-from-left");
    expect(registryPanel).toHaveAttribute("hidden");
    expect(registryPanel.className).toBe("hidden");
    expect(screen.getByRole("searchbox", { name: "Filter providers" })).toBe(filterInput);
    expect(filterInput).toHaveValue("claude");
    expect(
      screen
        .getByRole("button", { name: "Refresh detected agents" })
        .closest(".poracode-right-panel-header-in"),
    ).not.toBeNull();

    // Return Installed -> Registry: enters from right, preserves Search agents state without loading flash.
    fireEvent.click(registryTab);

    expect(registryPanel).not.toHaveAttribute("hidden");
    expect(registryPanel.className).toContain("poracode-tab-panel-from-right");
    expect(screen.queryByText("Loading registry...")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Search agents" })).toBe(searchAgentsInput);
    expect(searchAgentsInput).toHaveValue("goose");
  });

  it("clears stale registry error banners on tab-switch retry and on cache-hydrated return", async () => {
    bridge.listAcpRegistry
      .mockRejectedValueOnce(new Error("Network timeout"))
      .mockResolvedValueOnce(REGISTRY_RESULT)
      .mockRejectedValueOnce(new Error("Temporary outage"))
      .mockResolvedValueOnce(REGISTRY_RESULT);

    render(<Harness />);

    const installedTab = screen.getByRole("tab", { name: /Installed/ });
    const registryTab = screen.getByRole("tab", { name: "Registry" });

    fireEvent.click(registryTab);
    expect(await screen.findByText("Network timeout")).toBeInTheDocument();

    fireEvent.click(installedTab);
    fireEvent.click(registryTab);

    // Retry clears the prior error immediately and keeps it cleared once loaded.
    expect(screen.queryByText("Network timeout")).toBeNull();
    expect(await screen.findByRole("heading", { name: "Goose" })).toBeInTheDocument();
    expect(screen.queryByText("Network timeout")).toBeNull();

    // Also clear an error when the shared listing cache is populated before returning to Registry.
    fireEvent.click(screen.getByRole("button", { name: "Refresh registry" }));
    expect(await screen.findByText("Temporary outage")).toBeInTheDocument();
    fireEvent.click(installedTab);
    await loadAcpRegistryListing();
    fireEvent.click(registryTab);
    expect(screen.queryByText("Temporary outage")).toBeNull();
    expect(screen.getByRole("heading", { name: "Goose" })).toBeInTheDocument();
  });

  it("preserves in-flight manual Refresh registry pending state across tab switches without starting duplicate requests", async () => {
    let resolveRefresh!: (value: AcpRegistryListResult) => void;
    bridge.listAcpRegistry.mockResolvedValueOnce(REGISTRY_RESULT).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        }),
    );

    render(<Harness />);

    const installedTab = screen.getByRole("tab", { name: /Installed/ });
    const registryTab = screen.getByRole("tab", { name: "Registry" });

    fireEvent.click(registryTab);
    expect(await screen.findByRole("heading", { name: "Goose" })).toBeInTheDocument();
    expect(bridge.listAcpRegistry).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Refresh registry" }));
    expect(bridge.listAcpRegistry).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Loading registry...")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh registry" })).toBeDisabled();

    fireEvent.click(installedTab);
    fireEvent.click(registryTab);

    expect(screen.getByText("Loading registry...")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh registry" })).toBeDisabled();
    expect(bridge.listAcpRegistry).toHaveBeenCalledTimes(2);

    resolveRefresh({
      version: "1",
      agents: [
        ...REGISTRY_RESULT.agents,
        {
          id: "cline",
          name: "Cline",
          version: "2.0.0",
          description: "Cline ACP agent",
          distribution: { npx: { package: "@cline/acp" } },
        },
      ],
    });

    expect(await screen.findByRole("heading", { name: "Cline" })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Refresh registry" })).not.toBeDisabled(),
    );
  });

  it("pauses background runtime probes when Registry is inactive or the selected machine is offline", async () => {
    render(<Harness />);

    const installedTab = screen.getByRole("tab", { name: /Installed/ });
    const registryTab = screen.getByRole("tab", { name: "Registry" });

    fireEvent.click(registryTab);
    expect(await screen.findByRole("heading", { name: "Goose" })).toBeInTheDocument();

    fireEvent.click(installedTab);
    bridge.getLatestAgentVersion.mockClear();
    remoteClientMock.callRemoteProcedure.mockClear();

    const antigravityCaps = agentCapabilitySchema.parse({
      models: [{ id: "agy-default", label: "Antigravity Default" }],
      liveInputMode: "terminal",
    });
    const offlineAntigravity = makeStatus("antigravity", "Antigravity", {
      runtimeVariants: {
        cli: {
          presentationMode: "terminal",
          installed: true,
          version: "1.0.0",
          authState: "authenticated",
          authUsesProviderLogin: true,
          capabilities: antigravityCaps,
        },
        acp: {
          presentationMode: "gui",
          installed: true,
          version: "1.0.0",
          authState: "authenticated",
          authUsesProviderLogin: true,
          capabilities: antigravityCaps,
        },
      },
    });
    act(() => {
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
            status: "offline",
            projects: [],
            threads: [],
            agentStatuses: {
              windows: [offlineAntigravity],
              wsl: [],
              updatedAt: new Date(0).toISOString(),
            },
          },
        },
      });
      useMachineSelectionStore.setState({ selectedMachineId: "remote:conn-1" });
    });

    await waitFor(() => expect(screen.getByText(/Studio is offline/)).toBeInTheDocument());
    expect(remoteClientMock.callRemoteProcedure).not.toHaveBeenCalled();
  });
});
