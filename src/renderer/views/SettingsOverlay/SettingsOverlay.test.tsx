import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import type { ReactNode, Ref } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentStatus, Project } from "@/shared/contracts";
import type { PoracodeBridge } from "@/shared/ipc";
import {
  defaultMemorySettings,
  type MemoryCommandPayload,
  type RemoteMemoryCatalogCommand,
} from "@/shared/memory";
import type { RemoteDesktopClient } from "@/shared/remote/client";
import { MemorySettings } from "./parts/MemorySettings";
import { installBrowserClientRuntime, resetClientRuntimeForTest } from "@/renderer/clientRuntime";
import { resetAdaptiveLayoutForTest } from "@/renderer/adaptiveLayout";

const statusesState = {
  agentStatuses: [] as AgentStatus[],
  wslAgentStatuses: [] as AgentStatus[],
  inFirstLaunchDiscovery: false,
};

const appState = {
  projects: [] as Project[],
  openSchedules: vi.fn<() => void>(),
};

const bridgeState = {
  remote: false,
  memoryCommand: vi.fn<(command: MemoryCommandPayload) => Promise<unknown>>(async (command) =>
    command.action === "list" ? [] : undefined,
  ),
};

const sharedSettingsState = {
  disabledAgents: [] as string[],
  hiddenModels: {},
  memory: defaultMemorySettings,
};

vi.mock("@/renderer/state/agentStatusesStore", () => ({
  useAgentStatusesStore: (selector: (state: typeof statusesState) => unknown) =>
    selector(statusesState),
}));

vi.mock("@/renderer/state/appStore", () => ({
  useAppStore: (selector: (state: typeof appState) => unknown) => selector(appState),
}));

vi.mock("@/renderer/state/sharedSettingsStore", () => ({
  useSharedSettings: (selector: (state: typeof sharedSettingsState) => unknown) =>
    selector(sharedSettingsState),
}));

vi.mock("@/renderer/components/layout/PageLayout", () => ({
  PageLayout: (props: {
    sidebar: ReactNode;
    content: ReactNode;
    compactHome?: boolean;
    compactTitle?: string;
    onCompactBack?: () => void;
  }) => (
    <div data-compact-home={props.compactHome || undefined} data-compact-title={props.compactTitle}>
      <aside>{props.sidebar}</aside>
      <main>{props.content}</main>
      {props.onCompactBack ? (
        <button type="button" onClick={props.onCompactBack}>
          Mobile back
        </button>
      ) : null}
    </div>
  ),
}));

vi.mock("@/renderer/components/common", () => ({
  Button: (props: {
    children: ReactNode;
    onPress?: () => void;
    ref?: Ref<HTMLButtonElement>;
    "aria-label"?: string;
    isDisabled?: boolean;
  }) => (
    <button
      type="button"
      aria-label={props["aria-label"]}
      disabled={props.isDisabled}
      onClick={props.onPress}
      ref={props.ref}
    >
      {props.children}
    </button>
  ),
  PixelLoader: () => <span />,
  ToggleSwitch: () => <span />,
  TuxIcon: () => <span />,
  Select: (props: {
    options?: { id: string; label: string; isDisabled?: boolean }[];
    onChange?: (id: string) => void;
  }) => (
    <span data-testid="machine-select">
      {props.options?.map((option) => (
        <button
          key={option.id}
          type="button"
          disabled={option.isDisabled}
          onClick={() => props.onChange?.(option.id)}
        >
          {option.label}
        </button>
      ))}
    </span>
  ),
  SidebarButton: (props: {
    icon?: ReactNode;
    label: string;
    onPress?: () => void;
    suffix?: ReactNode;
    ariaDescribedBy?: string;
  }) => (
    <>
      <button type="button" aria-describedby={props.ariaDescribedBy} onClick={props.onPress}>
        {props.icon}
        {props.label}
        {props.suffix}
      </button>
    </>
  ),
}));

vi.mock("@/renderer/components/providers/ProviderIcon", () => ({
  ProviderIcon: () => <span />,
}));

vi.mock("@/renderer/views/MainView/parts/AppShell/AppShell", () => ({
  useSidebar: () => ({
    isCollapsed: false,
    collapse: () => undefined,
    expand: () => undefined,
  }),
}));

vi.mock("@/renderer/bridge", () => ({
  isDevApp: () => false,
  isRemoteSession: () => bridgeState.remote,
  isWindows: () => false,
  readBridge: () => ({
    openExternal: vi.fn<() => Promise<void>>(async () => undefined),
    memoryCommand: bridgeState.memoryCommand,
  }),
}));

vi.mock("./parts/GeneralSettings", () => ({
  GeneralSettings: () => <div data-settings-anchor="general.language">General</div>,
}));

vi.mock("./parts/ImportSettings", () => ({
  ImportSettings: (props: { connectionKey?: string }) => (
    <div data-testid="import-host" data-import-host={props.connectionKey ?? "local"}>
      Import sessions
    </div>
  ),
}));
vi.mock("./parts/SkillsSettings", () => ({
  SkillsSettings: (props: { connectionKey?: string; hostPlatform?: string }) => (
    <div
      data-testid="skills-host"
      data-skills-host={props.connectionKey ?? "local"}
      data-skills-platform={props.hostPlatform ?? ""}
    >
      Skills
    </div>
  ),
}));
vi.mock("./parts/PluginsSettings", async () => {
  const { useEffect } = await import("react");
  return {
    PluginsSettings: (props: { connectionKey?: string }) => {
      useEffect(() => {
        mixedMounts.plugins += 1;
      }, []);
      return <div data-testid="plugin-host" data-plugin-host={props.connectionKey ?? "local"} />;
    },
  };
});
vi.mock("./parts/CrewsSettings", () => ({
  CrewsSettings: (props: { machineKey?: string }) => (
    <div data-testid="crews-host" data-crews-machine={props.machineKey ?? "local"}>
      Crews
    </div>
  ),
}));

const profileMounts = vi.hoisted(() => ({ count: 0 }));
const mixedMounts = vi.hoisted(() => ({ threads: 0, git: 0, plugins: 0 }));
vi.mock("./parts/ProfileSettings", async () => {
  const { useEffect } = await import("react");
  return {
    ProfileSettings: () => {
      useEffect(() => {
        profileMounts.count += 1;
      }, []);
      return <div>Profile content</div>;
    },
  };
});

vi.mock("./parts/AppearanceSettings", () => ({
  AppearanceSettings: () => <div data-settings-anchor="appearance.mode">Appearance</div>,
}));

vi.mock("./parts/TerminalSettings", () => ({
  TerminalSettings: (props: {
    connectionKey?: string;
    unavailable?: boolean;
    hostLabel?: string;
    hostPlatform?: string;
  }) => (
    <div
      data-testid="terminal-target"
      data-target={scopedTarget(props)}
      data-host-label={props.hostLabel ?? ""}
      data-host-platform={props.hostPlatform ?? ""}
    >
      Terminal
    </div>
  ),
}));

vi.mock("./parts/ThreadSettings", async () => {
  const { useEffect } = await import("react");
  return {
    ThreadSettings: (props: {
      connectionKey?: string;
      unavailable?: boolean;
      hostLabel?: string;
    }) => {
      useEffect(() => {
        mixedMounts.threads += 1;
      }, []);
      return (
        <div
          data-testid="threads-target"
          data-target={scopedTarget(props)}
          data-host-label={props.hostLabel ?? ""}
        >
          Threads
        </div>
      );
    },
  };
});

vi.mock("./parts/GitSettings", async () => {
  const { useEffect } = await import("react");
  return {
    GitSettings: (props: { connectionKey?: string; unavailable?: boolean; hostLabel?: string }) => {
      useEffect(() => {
        mixedMounts.git += 1;
      }, []);
      return (
        <div
          data-testid="git-target"
          data-target={scopedTarget(props)}
          data-host-label={props.hostLabel ?? ""}
        >
          Git
        </div>
      );
    },
  };
});

vi.mock("./parts/NotificationSettings", () => ({
  NotificationSettings: () => <div>Notifications</div>,
}));

vi.mock("./parts/AISettings", () => ({
  AISettings: (props: { connectionKey?: string }) => (
    <div data-testid="ai-host" data-ai-host={props.connectionKey ?? "local"}>
      AI Helpers
    </div>
  ),
}));

vi.mock("./parts/AgentsOverviewSettings", () => ({
  AgentsOverviewSettings: (props: {
    activeTab: "installed" | "registry";
    onSelectTab: (tab: "installed" | "registry") => void;
    onOpenAgentSettings: (kind: string) => void;
  }) => (
    <div>
      <div>
        {props.activeTab === "registry" ? "Agent Registry Settings" : "Agents General Settings"}
      </div>
      <div role="tablist" aria-label="Agents views">
        <button
          type="button"
          role="tab"
          aria-selected={props.activeTab === "installed"}
          onClick={() => props.onSelectTab("installed")}
        >
          Installed
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={props.activeTab === "registry"}
          onClick={() => props.onSelectTab("registry")}
        >
          Registry
        </button>
      </div>
      <button type="button" onClick={() => props.onOpenAgentSettings("claude")}>
        {props.activeTab === "registry" ? "Open Claude from Registry" : "Open Claude detail"}
      </button>
    </div>
  ),
}));

vi.mock("./parts/SearchSettings", () => ({
  SearchSettings: (props: { connectionKey?: string; unavailable?: boolean }) => (
    <div data-testid="search-target" data-target={scopedTarget(props)}>
      Search
    </div>
  ),
}));

vi.mock("./parts/ShortcutsSettings", () => ({
  ShortcutsSettings: () => <div>Shortcuts</div>,
}));

vi.mock("./parts/UsageSettings", () => ({
  UsageSettings: () => <div>Provider Usage</div>,
}));

vi.mock("./parts/ArchivedThreadsSettings", () => ({
  ArchivedThreadsSettings: () => <div>Archived</div>,
}));

vi.mock("./parts/McpServersSettings", () => ({
  McpServersSettings: ({ connectionKey, local }: { connectionKey?: string; local: boolean }) => (
    <span>
      {connectionKey
        ? `MCP settings for ${connectionKey}`
        : local
          ? "Local MCP settings"
          : "Offline MCP settings"}
    </span>
  ),
}));

vi.mock("./parts/AboutSettings", () => ({
  AboutSettings: () => <div>About</div>,
}));

vi.mock("./parts/DevSettings", () => ({
  DevSettings: () => <div>Dev</div>,
}));

vi.mock("./parts/SingleAgentSettings", () => ({
  SingleAgentSettings: (props: { agentKind: string; onBackToAgents?: () => void }) => (
    <div>
      <div>Agent {props.agentKind}</div>
      {props.onBackToAgents ? (
        <button type="button" onClick={props.onBackToAgents}>
          Back to Agents
        </button>
      ) : null}
    </div>
  ),
}));

import { SettingsOverlay, settingsSectionProductProperties } from "./SettingsOverlay";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useMachineSelectionStore } from "@/renderer/state/machineSelectionStore";
import { useWslDistroListStore } from "@/renderer/state/machines";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import type { RemoteServerRecord, RemoteServerRuntime } from "@/renderer/state/remoteServers/types";
import { useSettingsHostStore } from "@/renderer/state/settingsHostStore";
import { __resetBrowserBridgeForTest } from "@/renderer/state/remoteServers/browserBridge";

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

/** The compact layout: every media query is unmatched except the width limit. */
function stubCompactLayout(): void {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      media: query,
      matches: query === "(max-width: 767px)",
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => true,
    })),
  );
}

/** Where a host-scoped page is pointed: a paired connection, "unavailable", or this client's host. */
function scopedTarget(props: { connectionKey?: string; unavailable?: boolean }): string {
  return props.connectionKey ?? (props.unavailable ? "unavailable" : "local");
}

describe("SettingsOverlay", () => {
  afterEach(() => {
    cleanup();
    resetClientRuntimeForTest();
    vi.unstubAllGlobals();
    resetAdaptiveLayoutForTest();
    appState.projects = [];
    useWslDistroListStore.setState({ distros: [], loadedFor: null });
    useMachineSelectionStore.setState({ selectedMachineId: "local" });
    useRemoteServersStore.setState({ servers: [], runtime: {} });
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  });

  it("keeps a directly opened Profile available while a saved desktop is offline", () => {
    installBrowserClientRuntime({} as PoracodeBridge);
    bridgeState.remote = true;
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "offline",
          label: "Studio",
          endpoint: "https://desktop.example.test",
          accessToken: "token",
          scopes: [],
        },
      ],
      runtime: { offline: { status: "offline", projects: [], threads: [] } },
    });
    usePanelStore.getState().openSettingsSection("profile");
    render(<SettingsOverlay onClose={() => undefined} />);
    expect(screen.getByText("Profile content")).toBeInTheDocument();
    expect(screen.queryByText("No remote environments connected yet.")).toBeNull();
  });

  beforeEach(() => {
    statusesState.agentStatuses = [];
    statusesState.wslAgentStatuses = [];
    sharedSettingsState.disabledAgents = [];
    appState.projects = [];
    appState.openSchedules.mockReset();
    bridgeState.remote = false;
    bridgeState.memoryCommand.mockClear();
    useRemoteServersStore.setState({ servers: [], runtime: {} });
    useSettingsHostStore.setState({ desktopId: null });
    __resetBrowserBridgeForTest();
    usePanelStore.setState({
      settingsSection: null,
      settingsAnchor: null,
      settingsMachineId: null,
    });
  });

  it("offers a host picker on Plugins so a paired machine's packages can be managed", () => {
    useRemoteServersStore.setState({
      servers: [
        {
          connectionId: "studio-connection",
          desktopId: "studio-desktop",
          label: "Studio",
          endpoint: "https://studio.example.test",
          accessToken: "token",
          scopes: ["session:read", "session:operate"],
        },
      ],
      runtime: {
        "studio-connection": { status: "online", projects: [], threads: [] },
      },
    });
    usePanelStore.getState().openSettingsSection("plugins");
    render(<SettingsOverlay onClose={() => undefined} />);

    expect(screen.getByTestId("machine-select")).toBeInTheDocument();
    expect(screen.getByTestId("plugin-host")).toHaveAttribute("data-plugin-host", "local");

    fireEvent.click(screen.getByRole("button", { name: "Studio" }));

    expect(screen.getByTestId("plugin-host")).toHaveAttribute(
      "data-plugin-host",
      "studio-connection",
    );
  });

  it("offers a host picker on desktop Memory settings to inspect a paired host", () => {
    useRemoteServersStore.setState({
      servers: [
        {
          connectionId: "studio-connection",
          desktopId: "studio-desktop",
          label: "Studio",
          endpoint: "https://studio.example.test",
          accessToken: "token",
          scopes: ["session:read", "session:operate"],
          memoryCatalogAvailable: true,
        },
      ],
      runtime: {
        "studio-connection": { status: "online", projects: [], threads: [] },
      },
    });
    usePanelStore.getState().openSettingsSection("memory");
    render(<SettingsOverlay onClose={() => undefined} />);

    expect(screen.getByRole("button", { name: "Studio" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dream now" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Studio" }));

    expect(screen.queryByRole("button", { name: "Dream now" })).toBeNull();
  });

  it("opens memory list management in a dialog and opens an editor modal to add a memory", async () => {
    usePanelStore.getState().openSettingsSection("memory");
    render(<SettingsOverlay onClose={() => undefined} />);

    expect(screen.getByRole("button", { name: "Dream now" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Memories" })).toBeNull();
    expect(bridgeState.memoryCommand).not.toHaveBeenCalledWith({ action: "list" });

    fireEvent.click(screen.getByRole("button", { name: "Manage memories" }));
    const dialog = await screen.findByRole("dialog", { name: "Memories" });
    expect(await within(dialog).findByText("No memories yet.")).toBeInTheDocument();
    expect(bridgeState.memoryCommand).toHaveBeenCalledWith({ action: "list" });

    fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
    const addDialog = await screen.findByRole("dialog", { name: "Add a memory" });
    const textarea = within(addDialog).getByRole("textbox", { name: "Memory" });
    expect(textarea).toHaveFocus();
    fireEvent.keyDown(textarea, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add a memory" })).toBeNull());
    expect(screen.getByRole("dialog", { name: "Memories" })).toBeInTheDocument();
  });

  it("focuses the memory editor modal and returns focus to its row when editing is cancelled", async () => {
    bridgeState.memoryCommand
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce([{ id: "memory-1", scope: "global", summary: "Always use bun" }]);
    usePanelStore.getState().openSettingsSection("memory");
    render(<SettingsOverlay onClose={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "Manage memories" }));

    const dialog = await screen.findByRole("dialog", { name: "Memories" });
    fireEvent.click(await within(dialog).findByRole("button", { name: "Edit" }));
    const editDialog = await screen.findByRole("dialog", { name: "Edit memory" });
    const editor = within(editDialog).getByRole("textbox", { name: "Memory" });
    expect(editor).toHaveFocus();
    fireEvent.keyDown(editor, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit memory" })).toBeNull());
    expect(within(dialog).getByRole("button", { name: "Edit" })).toHaveFocus();
  });

  it("filters the memory catalog by summary and body", async () => {
    bridgeState.memoryCommand.mockResolvedValueOnce(undefined).mockResolvedValueOnce([
      { id: "memory-1", scope: "global", summary: "Use bun", body: "Use bun for checks" },
      { id: "memory-2", scope: "project", summary: "Use SQLite", body: "Keep a local ledger" },
    ]);
    render(<MemorySettings />);
    fireEvent.click(screen.getByRole("button", { name: "Manage memories" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Memories" }));
    expect(await dialog.findByText("Use bun")).toBeInTheDocument();
    const search = dialog.getByRole("searchbox", { name: "Search memories" });
    fireEvent.change(search, { target: { value: "LEDGER" } });
    expect(dialog.getByText("Use SQLite")).toBeInTheDocument();
    expect(dialog.queryByText("Use bun")).toBeNull();
    fireEvent.change(search, { target: { value: "something else" } });
    expect(dialog.getByText("No results")).toBeInTheDocument();
  });

  it("manages a projected project's catalog on its owning connection", async () => {
    const projectId = "remote:owner-b:project:project-b";
    appState.projects = [
      {
        id: projectId,
        remoteServerId: "owner-b",
        remoteId: "project-b",
        name: "Remote project",
        location: { kind: "posix", path: "/remote/project" },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    const ownerConnections: string[] = [];
    const memoryCatalog = vi.fn<(command: RemoteMemoryCatalogCommand) => Promise<unknown>>(
      async (command) => ({
        action: command.action,
        result: command.action === "list" ? [] : undefined,
      }),
    );
    const client = { memoryCatalog } as unknown as RemoteDesktopClient;
    const previousWithClient = useRemoteServersStore.getState().withClient;
    useRemoteServersStore.setState({
      servers: ["owner-a", "owner-b"].map((id) => ({
        desktopId: id,
        label: id,
        endpoint: `https://${id}.test`,
        accessToken: "fixture",
        scopes: ["session:operate"],
        memoryCatalogAvailable: true,
      })),
      withClient: async (connectionKey, invoke) => {
        ownerConnections.push(connectionKey);
        return invoke(client);
      },
    });
    try {
      render(<MemorySettings projectId={projectId} />);
      fireEvent.click(screen.getByRole("button", { name: "Manage memories" }));
      const dialog = await screen.findByRole("dialog", { name: "Memories" });
      expect(await within(dialog).findByText("No memories yet.")).toBeInTheDocument();
      expect(ownerConnections).toEqual(["owner-b", "owner-b"]);
      expect(memoryCatalog).toHaveBeenNthCalledWith(1, {
        action: "status",
        projectId: "project-b",
      });
      expect(memoryCatalog).toHaveBeenNthCalledWith(2, { action: "list", projectId: "project-b" });
      expect(bridgeState.memoryCommand).not.toHaveBeenCalled();
    } finally {
      useRemoteServersStore.setState({ withClient: previousWithClient });
    }
  });

  it("keeps catalog commands off a connection whose older host omitted the capability", () => {
    bridgeState.remote = true;
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "legacy-host",
          label: "Legacy host",
          endpoint: "https://legacy.example.test",
          accessToken: "fixture",
          scopes: ["session:operate"],
        },
      ],
      runtime: { "legacy-host": { status: "online", projects: [], threads: [] } },
    });
    render(<MemorySettings />);
    expect(screen.queryByRole("button", { name: "Manage memories" })).toBeNull();
    expect(
      screen.getByText("Memory catalog management is unavailable on this connection."),
    ).toBeInTheDocument();
    expect(bridgeState.memoryCommand).not.toHaveBeenCalled();
  });

  it("scrolls to an initially requested setting anchor and consumes the request", async () => {
    const scrollIntoView = vi.fn<(options?: ScrollIntoViewOptions | boolean) => void>();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    usePanelStore.getState().openSettingsSection("general", "general.language");
    render(<SettingsOverlay onClose={() => undefined} />);
    await waitFor(() =>
      expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" }),
    );
    expect(within(screen.getByRole("main")).getByText("General")).toHaveClass(
      "poracode-setting-highlight",
    );
    expect(usePanelStore.getState().settingsSection).toBeNull();
    expect(usePanelStore.getState().activeSettingsSection).toBe("general");
    expect(usePanelStore.getState().settingsAnchor).toBeNull();
  });

  it("repeats a same-section setting request while the overlay is open", async () => {
    const scrollIntoView = vi.fn<(options?: ScrollIntoViewOptions | boolean) => void>();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    render(<SettingsOverlay onClose={() => undefined} />);
    act(() => usePanelStore.getState().openSettingsSection("appearance", "appearance.mode"));
    await waitFor(() =>
      expect(within(screen.getByRole("main")).getByText("Appearance")).toHaveClass(
        "poracode-setting-highlight",
      ),
    );
    scrollIntoView.mockClear();
    act(() => usePanelStore.getState().openSettingsSection("appearance", "appearance.mode"));
    await waitFor(() =>
      expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" }),
    );
  });
  it("ports the nightly mobile settings index and keeps its drill-down local", () => {
    stubCompactLayout();

    const { container } = render(<SettingsOverlay onClose={() => undefined} />);
    const layout = container.querySelector("[data-compact-title]");
    const main = screen.getByRole("main");
    expect(layout).not.toHaveAttribute("data-compact-home");
    expect(layout).toHaveAttribute("data-compact-title", "Settings");
    expect(
      within(main).getByText("Stored on this device; the desktop keeps its own values."),
    ).toBeInTheDocument();
    expect(within(main).getByRole("button", { name: /Desktop Settings/ })).toBeInTheDocument();

    fireEvent.click(within(main).getByRole("button", { name: /Appearance/ }));
    expect(layout).toHaveAttribute("data-compact-title", "Appearance");
    expect(within(main).getByText("Appearance")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Mobile back" }));
    expect(layout).toHaveAttribute("data-compact-title", "Settings");
    expect(within(main).getByRole("button", { name: /Desktop Settings/ })).toBeInTheDocument();
  });

  it("returns direct compact settings pages to the main page", () => {
    stubCompactLayout();
    const onClose = vi.fn<() => void>();
    usePanelStore.setState({ settingsSection: "remoteServers" });

    const { container } = render(<SettingsOverlay onClose={onClose} />);
    expect(container.querySelector("[data-compact-title]")).toHaveAttribute(
      "data-compact-title",
      "Connections",
    );

    fireEvent.click(screen.getByRole("button", { name: "Mobile back" }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: /Desktop Settings/ })).not.toBeInTheDocument();
  });

  it("uses the compact page history when returning from Usage settings", () => {
    stubCompactLayout();
    const onClose = vi.fn<() => void>();
    const onBack = vi.fn<() => void>();
    usePanelStore.setState({ settingsSection: "usage" });

    render(<SettingsOverlay onClose={onClose} onBack={onBack} />);
    fireEvent.click(screen.getByRole("button", { name: "Mobile back" }));

    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("ports the nightly Desktop Settings index and returns detail pages to it", () => {
    stubCompactLayout();

    const { container } = render(<SettingsOverlay onClose={() => undefined} />);
    const layout = container.querySelector("[data-compact-title]");
    const main = screen.getByRole("main");

    fireEvent.click(within(main).getByRole("button", { name: /Desktop Settings/ }));
    expect(layout).toHaveAttribute("data-compact-title", "Desktop Settings");
    expect(
      within(main).getByText("Edits the paired desktop and syncs back to it."),
    ).toBeInTheDocument();
    expect(
      within(main)
        .getAllByRole("button")
        .map((button) => button.textContent?.replace(/\s+/gu, " ").trim()),
    ).toEqual([
      "ProfileIdentity and usage stats",
      "Provider UsageTracking and display",
      "AutomationsAutomated tasks on this desktop",
      "AI HelpersTitle, commit, and conflict models",
      "SkillsShared skills across agents",
      "MemoryShared notes across providers",
      "MCP ServersConfigured MCP servers",
      "PluginsSkill and MCP bundles",
      "AgentsInstalled agents, registry, and model order",
      "CrewsSaved crews for the model picker",
      "Import sessions",
      "WorktreesStorage location and base folder",
      "ThreadsFollow-up and archive behavior",
      "SearchFile search exclusions",
      "Archived ThreadsRestore or delete",
    ]);

    fireEvent.click(within(main).getByRole("button", { name: /AI Helpers/ }));
    expect(layout).toHaveAttribute("data-compact-title", "AI Helpers");
    fireEvent.click(screen.getByRole("button", { name: "Mobile back" }));
    expect(layout).toHaveAttribute("data-compact-title", "Desktop Settings");
  });

  it("opens the host-backed Skills, Plugins, Search and Threads pages from the compact index", () => {
    stubCompactLayout();

    const { container } = render(<SettingsOverlay onClose={() => undefined} />);
    const layout = container.querySelector("[data-compact-title]");
    const main = screen.getByRole("main");
    fireEvent.click(within(main).getByRole("button", { name: /Desktop Settings/ }));

    // Each page renders against the host and returns to the Desktop Settings index.
    fireEvent.click(within(main).getByRole("button", { name: /^Skills/ }));
    expect(screen.getByTestId("skills-host")).toHaveAttribute("data-skills-host", "local");
    expect(layout).toHaveAttribute("data-compact-title", "Skills");
    fireEvent.click(screen.getByRole("button", { name: "Mobile back" }));
    expect(layout).toHaveAttribute("data-compact-title", "Desktop Settings");

    fireEvent.click(within(main).getByRole("button", { name: /^Plugins/ }));
    expect(screen.getByTestId("plugin-host")).toHaveAttribute("data-plugin-host", "local");
    fireEvent.click(screen.getByRole("button", { name: "Mobile back" }));

    fireEvent.click(within(main).getByRole("button", { name: /^Search/ }));
    expect(within(main).getByText("Search")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Mobile back" }));

    fireEvent.click(within(main).getByRole("button", { name: /^Threads/ }));
    expect(within(main).getByText("Threads")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Mobile back" }));
    expect(layout).toHaveAttribute("data-compact-title", "Desktop Settings");

    // Keybindings belong to this device's keyboard, not to the host.
    fireEvent.click(screen.getByRole("button", { name: "Mobile back" }));
    fireEvent.click(within(main).getByRole("button", { name: /^Shortcuts/ }));
    expect(within(main).getByText("Shortcuts")).toBeInTheDocument();
  });

  it("opens remote Desktop Settings with its machine selector in the PWA", () => {
    stubCompactLayout();
    bridgeState.remote = true;
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "desktop-1",
          label: "Studio",
          endpoint: "https://desktop.example.test",
          accessToken: "token",
          scopes: ["projects:manage"],
        },
      ],
      runtime: {
        "desktop-1": {
          status: "online",
          projects: [],
          threads: [],
        },
      },
    });

    const { container } = render(<SettingsOverlay onClose={() => undefined} />);
    const main = screen.getByRole("main");
    const desktopSettings = within(main).getByRole("button", { name: /Desktop Settings/ });
    expect(desktopSettings).toBeEnabled();
    // Crews and Git are host settings, so they live with the paired host's pages.
    expect(within(main).queryByRole("button", { name: /^Crews/ })).toBeNull();
    expect(within(main).queryByRole("button", { name: /^Git/ })).toBeNull();
    expect(desktopSettings).toHaveTextContent("Agents, skills, MCP, plugins, usage, and more");
    expect(within(main).getByRole("button", { name: /^General/ })).toHaveTextContent(
      "Language, home scope, and shortcuts",
    );
    // Keybindings act on this device's keyboard.
    expect(within(main).getByRole("button", { name: /^Shortcuts/ })).toHaveTextContent(
      "Keyboard shortcuts on this device",
    );

    fireEvent.click(desktopSettings);

    // The index page takes its height from this flex column and scrolls inside
    // it; in a block wrapper its last rows would be clipped on a phone.
    expect(document.querySelector(".m-machine-scoped-content > div")).toHaveClass(
      "flex",
      "flex-col",
      "h-full",
      "min-h-0",
    );
    expect(within(main).getByRole("button", { name: "Connections" })).toHaveTextContent("Studio");
    expect(within(main).getByRole("button", { name: /^Crews/ })).toBeInTheDocument();
    // Skills, plugins, search and thread defaults act on the paired host too.
    for (const name of [/^Skills/, /^Plugins/, /^Agents/, /^Threads/, /^Search/]) {
      expect(within(main).getByRole("button", { name })).toBeInTheDocument();
    }
    fireEvent.click(within(main).getByRole("button", { name: /^Agents/ }));
    expect(container.querySelector("[data-compact-title]")).toHaveAttribute(
      "data-compact-title",
      "Agents",
    );
    fireEvent.click(screen.getByRole("button", { name: "Mobile back" }));
    expect(container.querySelector("[data-compact-title]")).toHaveAttribute(
      "data-compact-title",
      "Desktop Settings",
    );
    expect(within(main).getByRole("button", { name: /^Git/ })).toHaveTextContent(
      "Pull request defaults",
    );
    fireEvent.click(within(main).getByRole("button", { name: "Import sessions" }));
    expect(container.querySelector("[data-compact-title]")).toHaveAttribute(
      "data-compact-title",
      "Import",
    );
    expect(within(main).getByText("Import sessions")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Mobile back" }));
    expect(within(main).getByRole("button", { name: "Import sessions" })).toBeInTheDocument();
    fireEvent.click(within(main).getByRole("button", { name: /^Archived Threads/ }));
    expect(container.querySelector("[data-compact-title]")).toHaveAttribute(
      "data-compact-title",
      "Archived Threads",
    );
    expect(within(main).getByText("Archived")).toBeInTheDocument();
  });

  it("scopes a PWA's host-backed pages with the host bar and remounts them per host", () => {
    installBrowserClientRuntime({} as PoracodeBridge);
    bridgeState.remote = true;
    profileMounts.count = 0;
    const host = (desktopId: string, label: string) => ({
      desktopId,
      label,
      endpoint: `https://${desktopId}.example.test`,
      accessToken: "token",
      scopes: [],
    });
    useRemoteServersStore.setState({
      servers: [host("pc", "PC"), host("mac", "Mac")],
      runtime: {
        pc: { status: "online", projects: [], threads: [] },
        mac: { status: "online", projects: [], threads: [] },
      },
    });
    usePanelStore.getState().openSettingsSection("profile");
    render(<SettingsOverlay onClose={() => undefined} />);
    expect(screen.getByText("Profile content")).toBeInTheDocument();
    expect(screen.getByTestId("machine-select")).toBeInTheDocument();
    expect(profileMounts.count).toBe(1);

    act(() => useSettingsHostStore.getState().choose("mac"));
    expect(profileMounts.count).toBe(2);

    fireEvent.click(screen.getByRole("button", { name: /^Appearance/ }));
    expect(screen.queryByTestId("machine-select")).toBeNull();
  });

  it("keeps the archive machine picker outside the settings scroll area", () => {
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "mac",
          label: "Studio Mac",
          endpoint: "https://mac.example.test",
          accessToken: "token",
          scopes: [],
        },
      ],
    });
    usePanelStore.getState().openSettingsSection("archived");
    render(<SettingsOverlay onClose={() => undefined} />);

    const scrollArea = screen.getByText("Archived").closest("[data-settings-scroll-area]");
    expect(scrollArea).toHaveClass("pb-20");
    expect(scrollArea).not.toContainElement(screen.getByTestId("machine-select"));
    expect(screen.getByRole("main")).toContainElement(screen.getByTestId("machine-select"));
  });

  it("switches MCP settings to a paired host from the bottom machine selector", () => {
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "remote-id",
          connectionId: "paired",
          label: "Studio Mac",
          endpoint: "https://mac.example.test",
          accessToken: "token",
          scopes: ["projects:manage"],
        },
      ],
      runtime: { paired: { status: "online", projects: [], threads: [] } },
    });
    usePanelStore.getState().openSettingsSection("mcpServers");
    render(<SettingsOverlay onClose={() => undefined} />);

    const scrollArea = screen
      .getByText("Local MCP settings")
      .closest("[data-settings-scroll-area]");
    const selector = screen.getByTestId("machine-select");
    expect(scrollArea).toHaveClass("pb-20");
    expect(scrollArea).not.toContainElement(selector);
    fireEvent.click(within(selector).getByRole("button", { name: "Studio Mac" }));
    expect(screen.getByText("MCP settings for paired")).toBeInTheDocument();
  });

  it("shows the floating machine selector for Agent Registry when multiple machines host projects", () => {
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "mac",
          label: "Studio Mac",
          endpoint: "https://mac.example.test",
          accessToken: "token",
          scopes: [],
        },
      ],
    });
    appState.projects = [
      {
        id: "mac-project",
        name: "Mac project",
        location: { kind: "posix", path: "/repo", remoteServerId: "mac" },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    usePanelStore.getState().openSettingsSection("acpRegistry");
    render(<SettingsOverlay onClose={() => undefined} />);

    const main = screen.getByRole("main");
    expect(within(main).getByText("Agent Registry Settings")).toBeInTheDocument();
    expect(within(main).getByTestId("machine-select")).toBeInTheDocument();
    expect(
      screen.getByText("Agent Registry Settings").closest(".min-h-0.flex-1"),
    ).not.toContainElement(screen.getByTestId("machine-select"));
  });

  it("leaves a paired machine with no projects out of the Agent Registry selector", () => {
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "mac",
          label: "Studio Mac",
          endpoint: "https://mac.example.test",
          accessToken: "token",
          scopes: [],
        },
      ],
    });
    usePanelStore.getState().openSettingsSection("acpRegistry");
    render(<SettingsOverlay onClose={() => undefined} />);

    expect(screen.getByText("Agent Registry Settings")).toBeInTheDocument();
    expect(screen.queryByTestId("machine-select")).toBeNull();
  });

  it("reserves scope-bar room on Agents only when a second machine hosts a project", () => {
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "mac",
          label: "Studio Mac",
          endpoint: "https://mac.example.test",
          accessToken: "token",
          scopes: [],
        },
      ],
    });
    usePanelStore.getState().openSettingsSection("agentsGeneral");
    const { rerender } = render(<SettingsOverlay onClose={() => undefined} />);

    const scrollArea = screen
      .getByText("Agents General Settings")
      .closest("[data-settings-scroll-area]");
    expect(scrollArea).toHaveClass("pb-8");
    expect(scrollArea).not.toHaveClass("pb-20");

    act(() => {
      appState.projects = [
        {
          id: "mac-project",
          name: "Mac project",
          location: { kind: "posix", path: "/repo", remoteServerId: "mac" },
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ];
    });
    rerender(<SettingsOverlay onClose={() => undefined} />);

    expect(scrollArea).toHaveClass("pb-20");
    expect(scrollArea).not.toHaveClass("pb-8");
  });

  it("reserves scope-bar room on Agent Registry inside the overlay scroll area", () => {
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "mac",
          label: "Studio Mac",
          endpoint: "https://mac.example.test",
          accessToken: "token",
          scopes: [],
        },
      ],
    });
    appState.projects = [
      {
        id: "mac-project",
        name: "Mac project",
        location: { kind: "posix", path: "/repo", remoteServerId: "mac" },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    usePanelStore.getState().openSettingsSection("acpRegistry");
    render(<SettingsOverlay onClose={() => undefined} />);

    const scrollArea = screen
      .getByText("Agent Registry Settings")
      .closest("[data-settings-scroll-area]");
    expect(scrollArea).toHaveClass("pb-20");
    expect(scrollArea).not.toHaveClass("pb-8");
  });

  it("opens Automations from the compact Desktop Settings index", () => {
    stubCompactLayout();
    const onClose = vi.fn<() => void>();

    render(<SettingsOverlay onClose={onClose} />);
    const main = screen.getByRole("main");
    fireEvent.click(within(main).getByRole("button", { name: /Desktop Settings/ }));
    fireEvent.click(within(main).getByRole("button", { name: /Automations/ }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(appState.openSchedules).toHaveBeenCalledTimes(1);
  });

  it("uses bounded analytics properties for regular and agent settings", () => {
    expect(settingsSectionProductProperties("general")).toEqual({
      key: "settings:general",
      properties: { settings_section: "general", settings_scope: "application" },
    });
    expect(settingsSectionProductProperties("agents:claude:private-profile")).toEqual({
      key: "settings:agent:claude",
      properties: {
        provider: "claude",
        settings_section: "agent",
        settings_scope: "application",
      },
    });
  });

  it("groups sidebar sections under labeled headers", () => {
    const { container } = render(<SettingsOverlay onClose={() => undefined} />);

    const headers = [...container.querySelectorAll("aside p")].map((el) => el.textContent);
    expect(headers).toEqual(["Personal", "Workspace", "Agents", "Remote", "About"]);

    const labels = screen.getAllByRole("button").map((button) => button.textContent);
    expect(labels.indexOf("Notifications")).toBeLessThan(labels.indexOf("Terminal"));
    expect(labels.indexOf("Archived Threads")).toBeLessThan(labels.indexOf("Agents"));
    expect(labels.indexOf("Provider Usage")).toBeGreaterThan(labels.indexOf("MCP Servers"));
    expect(labels.indexOf("Changelog")).toBeGreaterThan(labels.indexOf("Remote Environments"));
  });

  it("returns a deep link into a Desktop Settings row to that screen on a phone", () => {
    stubCompactLayout();
    const { container } = render(<SettingsOverlay onClose={() => undefined} />);

    act(() => usePanelStore.getState().openSettingsSection("import"));
    expect(container.querySelector("[data-compact-title]")).toHaveAttribute(
      "data-compact-title",
      "Import",
    );
    fireEvent.click(screen.getByRole("button", { name: "Mobile back" }));
    expect(container.querySelector("[data-compact-title]")).toHaveAttribute(
      "data-compact-title",
      "Desktop Settings",
    );
  });

  it("hides the Remote group and the desktop machine's own pages on remote sessions", () => {
    bridgeState.remote = true;
    const { container } = render(<SettingsOverlay onClose={() => undefined} />);

    const headers = [...container.querySelectorAll("aside p")].map((el) => el.textContent);
    expect(headers).toEqual(["Personal", "Workspace", "Agents", "About"]);
    expect(screen.getByRole("button", { name: "Audio" })).toBeInTheDocument();
    for (const name of ["Privacy", "Remote Access", "Browser", "About"]) {
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole("button", { name: "Archived Threads" }));
    expect(screen.getByText("Archived")).toBeInTheDocument();
  });

  it("lists the host-backed pages on remote sessions and renders them against the bridge host", () => {
    installBrowserClientRuntime({} as PoracodeBridge);
    bridgeState.remote = true;
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "desktop-1",
          label: "Studio",
          endpoint: "https://desktop.example.test",
          accessToken: "token",
          scopes: ["session:read", "session:operate"],
        },
      ],
      runtime: { "desktop-1": { status: "online", projects: [], threads: [] } },
    });
    const { container } = render(<SettingsOverlay onClose={() => undefined} />);
    const nav = within(container.querySelector("aside") as HTMLElement);
    const main = within(screen.getByRole("main"));

    // The same host-backed rows the desktop lists.
    for (const name of ["Shortcuts", "Threads", "Search", "Skills", "MCP Servers", "Plugins"]) {
      expect(nav.getByRole("button", { name })).toBeInTheDocument();
    }
    fireEvent.click(nav.getByRole("button", { name: "Skills" }));
    expect(main.getByTestId("skills-host")).toHaveAttribute("data-skills-host", "local");
    fireEvent.click(nav.getByRole("button", { name: "MCP Servers" }));
    expect(main.getByText("MCP settings for desktop-1")).toBeInTheDocument();
    fireEvent.click(nav.getByRole("button", { name: "Plugins" }));
    expect(main.getByTestId("plugin-host")).toHaveAttribute("data-plugin-host", "local");
    fireEvent.click(nav.getByRole("button", { name: "Search" }));
    expect(main.getByTestId("search-target")).toHaveAttribute("data-target", "desktop-1");
    fireEvent.click(nav.getByRole("button", { name: "Threads" }));
    expect(main.getByTestId("threads-target")).toHaveAttribute("data-target", "desktop-1");
    fireEvent.click(nav.getByRole("button", { name: "Shortcuts" }));
    expect(main.getByText("Shortcuts")).toBeInTheDocument();

    // Agents opens the unified Agents overview; no individual agent tree in the sidebar.
    expect(nav.queryByRole("button", { name: "Models" })).toBeNull();
    expect(nav.queryByRole("button", { name: "Agent Registry" })).toBeNull();
    fireEvent.click(nav.getByRole("button", { name: "Agents" }));
    expect(main.getByText("Agents General Settings")).toBeInTheDocument();
  });

  it("reaches WSL-only installed agents and profiles via Settings search without sidebar clutter", () => {
    statusesState.agentStatuses = [
      makeStatus("claude", {
        label: "Claude Code",
        envKind: "posix",
      }),
      makeStatus("claude:home", {
        label: "Claude Home",
        envKind: "posix",
      }),
    ];
    statusesState.wslAgentStatuses = [
      makeStatus("gemini", {
        label: "Gemini",
        envKind: "wsl",
        envDistro: "Ubuntu",
      }),
    ];

    render(<SettingsOverlay onClose={() => undefined} />);

    // Sidebar keeps a single flat Agents entry at rest (only Personal -> General exists).
    fireEvent.click(screen.getByRole("button", { name: "Agents" }));
    expect(screen.getAllByRole("button", { name: "General" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Agent Registry" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Claude Code" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Gemini" })).toBeNull();

    // Searching in Settings surfaces installed agents, WSL agents, profiles, and Registry.
    const search = screen.getByPlaceholderText("Search settings");
    fireEvent.change(search, { target: { value: "Gemini" } });
    fireEvent.click(screen.getByRole("button", { name: "Gemini" }));
    expect(screen.getByText("Agent gemini")).toBeInTheDocument();

    fireEvent.change(search, { target: { value: "Claude Home" } });
    fireEvent.click(screen.getByRole("button", { name: "Claude Home" }));
    expect(screen.getByText("Agent claude:home")).toBeInTheDocument();

    fireEvent.change(search, { target: { value: "Registry" } });
    fireEvent.click(screen.getByRole("button", { name: "Agent Registry" }));
    expect(screen.getByText("Agent Registry Settings")).toBeInTheDocument();
  });

  it.each([
    ["cursor", "grok"],
    ["cursor:work", "grok:work"],
    ["claude:work", "claude:work"],
    ["acp-generic:example", "acp-generic:example"],
  ] as const)("opens a linked Settings page for %s as %s", (linkedKind, canonicalKind) => {
    usePanelStore.setState({ settingsSection: `agents:${linkedKind}` });

    render(<SettingsOverlay onClose={() => undefined} />);

    expect(
      within(screen.getByRole("main")).getByText(`Agent ${canonicalKind}`),
    ).toBeInTheDocument();
    expect(usePanelStore.getState().activeSettingsSection).toBe(`agents:${canonicalKind}`);
  });

  it("keeps Agents on the overview when clicked again or returned from an agent page", () => {
    usePanelStore.getState().openSettingsSection("agents:claude");
    render(<SettingsOverlay onClose={() => undefined} />);
    expect(within(screen.getByRole("main")).getByText("Agent claude")).toBeInTheDocument();

    const agentsButton = screen.getByRole("button", { name: "Agents" });
    fireEvent.click(agentsButton);
    expect(
      within(screen.getByRole("main")).getByText("Agents General Settings"),
    ).toBeInTheDocument();

    fireEvent.click(agentsButton);
    expect(
      within(screen.getByRole("main")).getByText("Agents General Settings"),
    ).toBeInTheDocument();
    expect(within(screen.getByRole("main")).queryByText("General")).toBeNull();
  });

  it("returns compact back from an agent detail page to the Agents overview", () => {
    stubCompactLayout();
    const { container } = render(<SettingsOverlay onClose={() => undefined} />);
    const main = screen.getByRole("main");

    fireEvent.click(within(main).getByRole("button", { name: /Desktop Settings/ }));
    fireEvent.click(within(main).getByRole("button", { name: /^Agents/ }));
    act(() => {
      usePanelStore.getState().openSettingsSection("agents:claude");
    });
    expect(within(main).getByText("Agent claude")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Mobile back" }));
    expect(within(main).getByText("Agents General Settings")).toBeInTheDocument();
    expect(container.querySelector("[data-compact-title]")).toHaveAttribute(
      "data-compact-title",
      "Agents",
    );

    // Backing out once more returns to Desktop Settings rather than device root.
    fireEvent.click(screen.getByRole("button", { name: "Mobile back" }));
    expect(container.querySelector("[data-compact-title]")).toHaveAttribute(
      "data-compact-title",
      "Desktop Settings",
    );
  });

  it("restores Agents scroll after viewing an agent and resets on machine switch or compact exit", () => {
    useWslDistroListStore.setState({ distros: ["Ubuntu"], loadedFor: "local" });
    appState.projects = [
      {
        id: "wsl-project",
        name: "WSL project",
        location: {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/repo",
          uncPath: "\\\\wsl$\\Ubuntu\\repo",
        },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    usePanelStore.getState().openSettingsSection("agentsGeneral");
    const { container } = render(<SettingsOverlay onClose={() => undefined} />);
    const main = screen.getByRole("main");

    const initialScroller = container.querySelector<HTMLElement>("[data-settings-scroll-area]")!;
    initialScroller.scrollTop = 180;
    fireEvent.scroll(initialScroller);

    fireEvent.click(within(main).getByRole("button", { name: "Open Claude detail" }));
    expect(within(main).getByText("Agent claude")).toBeInTheDocument();

    fireEvent.click(within(main).getByRole("button", { name: "Back to Agents" }));
    const restoredScroller = container.querySelector<HTMLElement>("[data-settings-scroll-area]")!;
    expect(restoredScroller.scrollTop).toBe(180);

    // Switching machines clears saved scroll and resets live scrollTop.
    act(() => useMachineSelectionStore.setState({ selectedMachineId: "local/wsl:Ubuntu" }));
    expect(restoredScroller.scrollTop).toBe(0);

    // Returning from agent detail after compact exit to Desktop Settings does not keep stale scroll.
    cleanup();
    stubCompactLayout();
    const compact = render(<SettingsOverlay onClose={() => undefined} />);
    const compactMain = screen.getByRole("main");
    fireEvent.click(within(compactMain).getByRole("button", { name: /Desktop Settings/ }));
    fireEvent.click(within(compactMain).getByRole("button", { name: /^Agents/ }));
    const compactScroller = compact.container.querySelector<HTMLElement>(
      "[data-settings-scroll-area]",
    )!;
    compactScroller.scrollTop = 210;
    fireEvent.scroll(compactScroller);
    fireEvent.click(screen.getByRole("button", { name: "Mobile back" }));
    fireEvent.click(within(compactMain).getByRole("button", { name: /^Agents/ }));
    expect(
      compact.container.querySelector<HTMLElement>("[data-settings-scroll-area]")!.scrollTop,
    ).toBe(0);
  });

  it("keeps the scroll container and tablist mounted with keyboard focus across Installed and Registry switches", () => {
    usePanelStore.getState().openSettingsSection("agentsGeneral");
    const { container } = render(<SettingsOverlay onClose={() => undefined} />);
    const main = screen.getByRole("main");
    const scrollerBefore = container.querySelector("[data-settings-scroll-area]");
    expect(scrollerBefore).not.toBeNull();

    const registryTab = within(main).getByRole("tab", { name: "Registry" });
    registryTab.focus();
    fireEvent.click(registryTab);
    expect(within(main).getByText("Agent Registry Settings")).toBeInTheDocument();
    expect(container.querySelector("[data-settings-scroll-area]")).toBe(scrollerBefore);
    const activeRegistryTab = within(main).getByRole("tab", { name: "Registry" });
    expect(activeRegistryTab).toBe(registryTab);
    expect(activeRegistryTab).toHaveAttribute("aria-selected", "true");
    expect(activeRegistryTab).toHaveFocus();

    const installedTab = within(main).getByRole("tab", { name: "Installed" });
    installedTab.focus();
    fireEvent.click(installedTab);
    expect(within(main).getByText("Agents General Settings")).toBeInTheDocument();
    expect(container.querySelector("[data-settings-scroll-area]")).toBe(scrollerBefore);
    const activeInstalledTab = within(main).getByRole("tab", { name: "Installed" });
    expect(activeInstalledTab).toBe(installedTab);
    expect(activeInstalledTab).toHaveAttribute("aria-selected", "true");
    expect(activeInstalledTab).toHaveFocus();
  });

  it("resets scroll above 48px and clears saved list scroll when switching Agents tabs, while preserving small offsets", () => {
    usePanelStore.getState().openSettingsSection("agentsGeneral");
    const { container } = render(<SettingsOverlay onClose={() => undefined} />);
    const main = screen.getByRole("main");
    const initialScroller = container.querySelector<HTMLElement>("[data-settings-scroll-area]")!;

    // Seed saved Agents list scroll from viewing an individual agent detail page,
    // then confirm switching Agents tabs clears it while resetting large scroll offsets.
    initialScroller.scrollTop = 190;
    fireEvent.scroll(initialScroller);
    fireEvent.click(within(main).getByRole("button", { name: "Open Claude detail" }));
    fireEvent.click(within(main).getByRole("button", { name: "Back to Agents" }));
    const overviewScroller = container.querySelector<HTMLElement>("[data-settings-scroll-area]")!;
    expect(overviewScroller.scrollTop).toBe(190);

    overviewScroller.scrollTop = 240;
    fireEvent.scroll(overviewScroller);
    fireEvent.click(within(main).getByRole("tab", { name: "Registry" }));
    expect(overviewScroller.scrollTop).toBe(0);

    // Small offsets (<= 48px) stay untouched so the sticky header does not jump under the cursor.
    overviewScroller.scrollTop = 24;
    fireEvent.scroll(overviewScroller);
    fireEvent.click(within(main).getByRole("tab", { name: "Installed" }));
    expect(overviewScroller.scrollTop).toBe(24);
  });

  it("routes split general sections from the sidebar", () => {
    render(<SettingsOverlay onClose={() => undefined} />);

    expect(screen.queryByRole("button", { name: "Automations" })).not.toBeInTheDocument();

    for (const section of ["Appearance", "Terminal", "Threads", "Git", "Shortcuts"]) {
      fireEvent.click(screen.getByRole("button", { name: section }));
      expect(within(screen.getByRole("main")).getByText(section)).toBeInTheDocument();
    }
  });

  it("owns normal settings scrolling at the overlay level", () => {
    const { container } = render(<SettingsOverlay onClose={() => undefined} />);
    const firstScroller = container.querySelector<HTMLElement>("[data-settings-scroll-area]");
    expect(firstScroller).not.toBeNull();
    firstScroller!.scrollTop = 240;

    fireEvent.click(screen.getByRole("button", { name: "Provider Usage" }));

    const nextScroller = container.querySelector<HTMLElement>("[data-settings-scroll-area]");
    expect(nextScroller).not.toBeNull();
    expect(nextScroller).not.toBe(firstScroller);
    expect(nextScroller!.scrollTop).toBe(0);
    expect(within(screen.getByRole("main")).getByText("Provider Usage")).toBeInTheDocument();
  });

  it("marks the Agents entry in the sidebar when an active agent needs attention and ignores disabled or retired agents", () => {
    statusesState.agentStatuses = [
      makeStatus("acp-generic:factory-droid", {
        label: "Factory Droid",
        authState: "missing",
        envKind: "windows",
      }),
    ];

    const { rerender } = render(<SettingsOverlay onClose={() => undefined} />);

    const agentsButton = screen.getByRole("button", { name: "Agents" });
    expect(agentsButton.querySelector(".bg-warning")).not.toBeNull();
    expect(agentsButton).toHaveAccessibleDescription("Agents need attention");

    // Disabled agents and retired picker entries must not trigger a phantom warning dot.
    sharedSettingsState.disabledAgents = ["acp-generic:factory-droid"];
    rerender(<SettingsOverlay onClose={() => undefined} />);
    expect(screen.getByRole("button", { name: "Agents" }).querySelector(".bg-warning")).toBeNull();
    expect(screen.getByRole("button", { name: "Agents" })).not.toHaveAccessibleDescription(
      "Agents need attention",
    );

    sharedSettingsState.disabledAgents = [];
    statusesState.agentStatuses = [
      makeStatus("cursor", {
        label: "Cursor",
        authState: "missing",
        envKind: "windows",
      }),
    ];
    rerender(<SettingsOverlay onClose={() => undefined} />);
    expect(screen.getByRole("button", { name: "Agents" }).querySelector(".bg-warning")).toBeNull();
  });

  it("keeps the refresh action out of the settings sidebar", () => {
    render(<SettingsOverlay onClose={() => undefined} />);
    expect(
      screen.queryByRole("button", { name: "Refresh detected agents" }),
    ).not.toBeInTheDocument();
  });

  it("searches across individual settings, not just sections", () => {
    render(<SettingsOverlay onClose={() => undefined} />);

    // "sleep" matches no section label, but a setting under General.
    fireEvent.change(screen.getByPlaceholderText("Search settings"), {
      target: { value: "sleep" },
    });

    expect(screen.getByText("Prevent system sleep")).toBeInTheDocument();
    // The section list is replaced — unrelated sections are gone.
    expect(screen.queryByRole("button", { name: "Audio" })).not.toBeInTheDocument();
  });

  it("surfaces the description snippet when only the description matches", () => {
    render(<SettingsOverlay onClose={() => undefined} />);

    fireEvent.change(screen.getByPlaceholderText("Search settings"), {
      target: { value: "awake" },
    });

    expect(
      screen.getByText(/Keep the system awake while any selected condition applies/),
    ).toBeInTheDocument();
  });

  it("navigates to the section when a setting result is clicked", () => {
    render(<SettingsOverlay onClose={() => undefined} />);

    fireEvent.change(screen.getByPlaceholderText("Search settings"), {
      target: { value: "sleep" },
    });
    fireEvent.click(screen.getByText("Prevent system sleep"));

    expect(within(screen.getByRole("main")).getByText("General")).toBeInTheDocument();
  });

  it("restores the section list when the query is cleared", () => {
    render(<SettingsOverlay onClose={() => undefined} />);
    const input = screen.getByPlaceholderText("Search settings");

    fireEvent.change(input, { target: { value: "sleep" } });
    expect(screen.queryByRole("button", { name: "Audio" })).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: "" } });
    expect(screen.getByRole("button", { name: "Audio" })).toBeInTheDocument();
  });

  it("exposes the remote machine selector and passes connectionKey for Skills, AI Helpers, and Import", () => {
    useRemoteServersStore.setState({
      servers: [
        {
          connectionId: "remote-mac",
          desktopId: "remote-mac",
          label: "Mac Studio",
          endpoint: "https://mac.example",
          accessToken: "tok",
          scopes: ["session:read", "session:operate", "projects:manage"],
          platform: "darwin",
        },
      ],
      runtime: {
        "remote-mac": {
          status: "online",
          projects: [],
          threads: [],
          agentStatuses: { windows: [], wsl: [], updatedAt: "2026-11-24T00:00:00.000Z" },
        },
      },
    });

    render(<SettingsOverlay onClose={() => undefined} />);

    fireEvent.click(screen.getByRole("button", { name: "Skills" }));
    expect(screen.getByTestId("skills-host")).toHaveAttribute("data-skills-host", "local");
    fireEvent.click(
      within(screen.getByTestId("machine-select")).getByRole("button", { name: "Mac Studio" }),
    );
    expect(screen.getByTestId("skills-host")).toHaveAttribute("data-skills-host", "remote-mac");
    expect(screen.getByTestId("skills-host")).toHaveAttribute("data-skills-platform", "darwin");

    fireEvent.click(screen.getByRole("button", { name: "AI Helpers" }));
    expect(screen.getByTestId("ai-host")).toHaveAttribute("data-ai-host", "remote-mac");

    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    expect(screen.getByTestId("import-host")).toHaveAttribute("data-import-host", "remote-mac");
  });

  it("excludes WSL distros and remote machines without active projects from the Crews env selector", () => {
    const paired = (desktopId: string, label: string): RemoteServerRecord => ({
      connectionId: desktopId,
      desktopId,
      label,
      endpoint: `https://${desktopId}.example`,
      accessToken: "tok",
      scopes: ["session:read", "session:operate"],
      platform: "darwin",
    });
    const online: RemoteServerRuntime = {
      status: "online",
      projects: [],
      threads: [],
      agentStatuses: { windows: [], wsl: [], updatedAt: "2026-11-24T00:00:00.000Z" },
    };
    useWslDistroListStore.setState({
      distros: ["Ubuntu", "docker-desktop", "Debian"],
      loadedFor: "local",
    });
    useRemoteServersStore.setState({
      servers: [paired("mac", "MacBook"), paired("studio", "Studio")],
      runtime: { mac: online, studio: online },
    });
    appState.projects = [
      {
        id: "mac-project",
        name: "Mac project",
        createdAt: "2026-11-24T00:00:00.000Z",
        remoteServerId: "mac",
        location: { kind: "posix", path: "/Users/me/repo", remoteServerId: "mac" },
      },
      // Disabled WSL project must not add Ubuntu to the selector.
      {
        id: "ubuntu-disabled",
        name: "Ubuntu disabled",
        disabled: true,
        createdAt: "2026-11-24T00:00:00.000Z",
        location: {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/home/me/repo",
          uncPath: "\\\\wsl$\\Ubuntu\\home\\me\\repo",
        },
      },
    ];

    render(<SettingsOverlay onClose={() => undefined} />);

    fireEvent.click(screen.getByRole("button", { name: "Crews" }));
    const select = screen.getByTestId("machine-select");
    const labels = within(select)
      .getAllByRole("button")
      .map((button) => button.textContent);
    expect(labels).toEqual(["Local", "MacBook"]);

    fireEvent.click(within(select).getByRole("button", { name: "MacBook" }));
    expect(screen.getByTestId("crews-host")).toHaveAttribute("data-crews-machine", "remote:mac");
  });

  it("hides the Crews env selector when no non-local environment has an active project", () => {
    useWslDistroListStore.setState({
      distros: ["Ubuntu", "docker-desktop"],
      loadedFor: "local",
    });

    render(<SettingsOverlay onClose={() => undefined} />);

    fireEvent.click(screen.getByRole("button", { name: "Crews" }));
    expect(screen.getByTestId("crews-host")).toHaveAttribute("data-crews-machine", "local");
    expect(screen.queryByTestId("machine-select")).not.toBeInTheDocument();
  });

  it("opens Crews scoped to the host named by a cross-section deep link", () => {
    useRemoteServersStore.setState({
      servers: [
        {
          connectionId: "mac",
          desktopId: "mac",
          label: "MacBook",
          endpoint: "https://mac.example",
          accessToken: "tok",
          scopes: ["session:read", "session:operate"],
          platform: "darwin",
        },
      ],
      runtime: {
        mac: {
          status: "online",
          projects: [],
          threads: [],
          agentStatuses: { windows: [], wsl: [], updatedAt: "2026-11-24T00:00:00.000Z" },
        },
      },
    });
    appState.projects = [
      {
        id: "mac-project",
        name: "Mac project",
        createdAt: "2026-11-24T00:00:00.000Z",
        remoteServerId: "mac",
        location: { kind: "posix", path: "/Users/me/repo", remoteServerId: "mac" },
      },
    ];
    usePanelStore.getState().openSettingsSection("crews", "crews.crew-1", "remote:mac");

    render(<SettingsOverlay onClose={() => undefined} />);

    expect(screen.getByTestId("crews-host")).toHaveAttribute("data-crews-machine", "remote:mac");
  });

  it("keeps mixed Threads and Git pages mounted across host switches while updating host target", () => {
    installBrowserClientRuntime({} as PoracodeBridge);
    bridgeState.remote = true;
    mixedMounts.threads = 0;
    mixedMounts.git = 0;
    const host = (desktopId: string, label: string, platform: "darwin" | "win32") => ({
      desktopId,
      label,
      endpoint: `https://${desktopId}.example.test`,
      accessToken: "token",
      scopes: [],
      platform,
    });
    useRemoteServersStore.setState({
      servers: [host("pc", "PC", "win32"), host("mac", "Mac", "darwin")],
      runtime: {
        pc: { status: "online", projects: [], threads: [] },
        mac: { status: "online", projects: [], threads: [] },
      },
    });
    usePanelStore.getState().openSettingsSection("threads");
    render(<SettingsOverlay onClose={() => undefined} />);

    expect(screen.getByTestId("threads-target")).toHaveAttribute("data-target", "pc");
    expect(screen.getByTestId("threads-target")).toHaveAttribute("data-host-label", "PC");
    expect(mixedMounts.threads).toBe(1);

    act(() => useSettingsHostStore.getState().choose("mac"));
    expect(screen.getByTestId("threads-target")).toHaveAttribute("data-target", "mac");
    expect(screen.getByTestId("threads-target")).toHaveAttribute("data-host-label", "Mac");
    expect(mixedMounts.threads).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: /^Git/ }));
    expect(screen.getByTestId("git-target")).toHaveAttribute("data-target", "mac");
    expect(mixedMounts.git).toBe(1);

    act(() => useSettingsHostStore.getState().choose("pc"));
    expect(screen.getByTestId("git-target")).toHaveAttribute("data-target", "pc");
    expect(screen.getByTestId("git-target")).toHaveAttribute("data-host-label", "PC");
    expect(mixedMounts.git).toBe(1);
  });

  it("shows the bottom host bar on Terminal only when a Windows host is available", () => {
    installBrowserClientRuntime({} as PoracodeBridge);
    bridgeState.remote = true;
    const host = (desktopId: string, label: string, platform: "darwin" | "win32") => ({
      desktopId,
      label,
      endpoint: `https://${desktopId}.example.test`,
      accessToken: "token",
      scopes: [],
      platform,
    });
    useRemoteServersStore.setState({
      servers: [host("mac-a", "Mac A", "darwin"), host("mac-b", "Mac B", "darwin")],
      runtime: {
        "mac-a": { status: "online", projects: [], threads: [] },
        "mac-b": { status: "online", projects: [], threads: [] },
      },
    });
    usePanelStore.getState().openSettingsSection("terminal");
    const { rerender } = render(<SettingsOverlay onClose={() => undefined} />);
    expect(screen.queryByTestId("machine-select")).toBeNull();

    act(() => {
      useRemoteServersStore.setState({
        servers: [host("mac-a", "Mac A", "darwin"), host("win-pc", "Win PC", "win32")],
        runtime: {
          "mac-a": { status: "online", projects: [], threads: [] },
          "win-pc": { status: "online", projects: [], threads: [] },
        },
      });
    });
    rerender(<SettingsOverlay onClose={() => undefined} />);
    expect(screen.getByTestId("machine-select")).toBeInTheDocument();
  });

  it("syncs bottom MachineSelect with SettingsHostStore in remote PWA and remounts pure-host pages", () => {
    installBrowserClientRuntime({} as PoracodeBridge);
    bridgeState.remote = true;
    mixedMounts.threads = 0;
    mixedMounts.plugins = 0;
    const host = (desktopId: string, label: string, platform: "darwin" | "win32") => ({
      desktopId,
      label,
      endpoint: `https://${desktopId}.example.test`,
      accessToken: "token",
      scopes: [],
      platform,
    });
    useRemoteServersStore.setState({
      servers: [host("pc", "PC", "win32"), host("mac", "Mac", "darwin")],
      runtime: {
        pc: { status: "online", projects: [], threads: [] },
        mac: { status: "online", projects: [], threads: [] },
      },
    });
    usePanelStore.getState().openSettingsSection("threads");
    render(<SettingsOverlay onClose={() => undefined} />);

    expect(screen.getByTestId("threads-target")).toHaveAttribute("data-target", "pc");
    expect(screen.getByTestId("threads-target")).toHaveAttribute("data-host-label", "PC");

    fireEvent.click(
      within(screen.getByTestId("machine-select")).getByRole("button", { name: "Mac" }),
    );
    expect(useSettingsHostStore.getState().desktopId).toBe("mac");
    expect(screen.getByTestId("threads-target")).toHaveAttribute("data-target", "mac");
    expect(screen.getByTestId("threads-target")).toHaveAttribute("data-host-label", "Mac");
    expect(mixedMounts.threads).toBe(1);

    // Switching back via SettingsHostBar (on Profile) must keep Threads synchronized.
    fireEvent.click(screen.getByRole("button", { name: /^Profile/ }));
    fireEvent.click(
      within(screen.getByTestId("machine-select")).getByRole("button", { name: "PC" }),
    );
    fireEvent.click(screen.getByRole("button", { name: /^Threads/ }));
    expect(screen.getByTestId("threads-target")).toHaveAttribute("data-target", "pc");
    expect(screen.getByTestId("threads-target")).toHaveAttribute("data-host-label", "PC");

    // Pure-host sections like Plugins must remount when switching hosts via MachineSelect.
    fireEvent.click(screen.getByRole("button", { name: /^Plugins/ }));
    expect(screen.getByTestId("plugin-host")).toHaveAttribute("data-plugin-host", "local");
    expect(mixedMounts.plugins).toBe(1);
    fireEvent.click(
      within(screen.getByTestId("machine-select")).getByRole("button", { name: "Mac" }),
    );
    expect(mixedMounts.plugins).toBe(2);
  });

  it("shows hostLabel on desktop mixed pages only when paired hosts exist", () => {
    usePanelStore.getState().openSettingsSection("threads");
    const { rerender } = render(<SettingsOverlay onClose={() => undefined} />);
    expect(screen.getByTestId("threads-target")).toHaveAttribute("data-target", "local");
    expect(screen.getByTestId("threads-target")).toHaveAttribute("data-host-label", "");

    act(() => {
      useRemoteServersStore.setState({
        servers: [
          {
            desktopId: "mac",
            label: "Studio Mac",
            endpoint: "https://mac.example.test",
            accessToken: "token",
            scopes: [],
            platform: "darwin",
          },
        ],
        runtime: { mac: { status: "online", projects: [], threads: [] } },
      });
    });
    rerender(<SettingsOverlay onClose={() => undefined} />);
    expect(screen.getByTestId("threads-target")).toHaveAttribute("data-host-label", "Local");
    fireEvent.click(
      within(screen.getByTestId("machine-select")).getByRole("button", { name: "Studio Mac" }),
    );
    expect(screen.getByTestId("threads-target")).toHaveAttribute("data-target", "mac");
    expect(screen.getByTestId("threads-target")).toHaveAttribute("data-host-label", "Studio Mac");
  });

  it("supports Worktrees in compact Desktop Settings, tracks Connections -> Desktop -> detail depth, and hides duplicate picker on Memory", () => {
    stubCompactLayout();
    bridgeState.remote = true;
    const prevConnectAll = useRemoteServersStore.getState().connectAll;
    useRemoteServersStore.setState({
      connectAll: vi.fn<() => Promise<void>>(async () => undefined),
      servers: [
        {
          desktopId: "desktop-1",
          label: "Studio",
          endpoint: "https://desktop.example.test",
          accessToken: "token",
          scopes: ["projects:manage"],
        },
        {
          desktopId: "desktop-2",
          label: "Workstation",
          endpoint: "https://workstation.example.test",
          accessToken: "token",
          scopes: ["projects:manage"],
        },
      ],
      runtime: {
        "desktop-1": { status: "online", projects: [], threads: [] },
        "desktop-2": { status: "online", projects: [], threads: [] },
      },
    });

    try {
      const onClose = vi.fn<() => void>();
      usePanelStore.setState({ settingsSection: "remoteServers" });
      const { container } = render(<SettingsOverlay onClose={onClose} />);
      const main = screen.getByRole("main");

      // Connections -> Studio -> Desktop Settings -> AI Helpers has depth 3 and steps back one level at a time.
      expect(container.querySelector("[data-compact-title]")).toHaveAttribute(
        "data-compact-title",
        "Connections",
      );
      fireEvent.click(within(main).getByRole("button", { name: /Studio/ }));
      fireEvent.click(screen.getByRole("button", { name: "Desktop Settings" }));
      expect(container.querySelector("[data-compact-title]")).toHaveAttribute(
        "data-compact-title",
        "Desktop Settings",
      );
      fireEvent.click(within(main).getByRole("button", { name: /^AI Helpers/ }));
      expect(container.querySelector("[data-compact-title]")).toHaveAttribute(
        "data-compact-title",
        "AI Helpers",
      );

      fireEvent.click(screen.getByRole("button", { name: "Mobile back" }));
      expect(container.querySelector("[data-compact-title]")).toHaveAttribute(
        "data-compact-title",
        "Desktop Settings",
      );
      fireEvent.click(screen.getByRole("button", { name: "Mobile back" }));
      expect(container.querySelector("[data-compact-title]")).toHaveAttribute(
        "data-compact-title",
        "Connections",
      );
      fireEvent.click(screen.getByRole("button", { name: "Mobile back" }));
      expect(onClose).toHaveBeenCalledTimes(1);

      // Re-opening Desktop Settings from root resets mobileDesktopParent and opens Worktrees & Memory cleanly.
      cleanup();
      usePanelStore.setState({ settingsSection: null });
      const rootRender = render(<SettingsOverlay onClose={() => undefined} />);
      const rootMain = screen.getByRole("main");
      fireEvent.click(within(rootMain).getByRole("button", { name: /Desktop Settings/ }));
      fireEvent.click(within(rootMain).getByRole("button", { name: /^Worktrees/ }));
      expect(rootRender.container.querySelector("[data-compact-title]")).toHaveAttribute(
        "data-compact-title",
        "Worktrees",
      );
      fireEvent.click(screen.getByRole("button", { name: "Mobile back" }));
      expect(rootRender.container.querySelector("[data-compact-title]")).toHaveAttribute(
        "data-compact-title",
        "Desktop Settings",
      );

      fireEvent.click(within(rootMain).getByRole("button", { name: /^Memory/ }));
      expect(rootRender.container.querySelector("[data-compact-title]")).toHaveAttribute(
        "data-compact-title",
        "Memory",
      );
      expect(rootRender.container.querySelector(".m-settings__scope--lifted")).toBeNull();
      expect(
        rootRender.container.querySelectorAll('.m-settings__scope [data-testid="machine-select"]'),
      ).toHaveLength(1);

      fireEvent.click(screen.getByRole("button", { name: "Mobile back" }));
      fireEvent.click(screen.getByRole("button", { name: "Mobile back" }));
      expect(rootRender.container.querySelector("[data-compact-title]")).toHaveAttribute(
        "data-compact-title",
        "Settings",
      );
    } finally {
      useRemoteServersStore.setState({ connectAll: prevConnectAll });
    }
  });
});
