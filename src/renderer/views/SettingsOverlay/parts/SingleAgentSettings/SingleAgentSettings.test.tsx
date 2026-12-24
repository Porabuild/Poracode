import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AcpRegistryListResult,
  AgentInstanceConfig,
  AgentStatusesResponse,
  AgentStatus,
  InstalledAcpRegistryAgent,
  Project,
} from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { pushEscapeHandler } from "@/renderer/components/layout/overlayEscapeStack";

const statusesState = {
  agentStatuses: [] as AgentStatus[],
  wslAgentStatuses: [] as AgentStatus[],
};

const sharedSettingsState = {
  disabledAgents: [] as string[],
  hiddenModels: {} as Record<string, string[]>,
  agentSettings: {} as Record<string, Record<string, unknown>>,
  agentInstances: {} as Record<string, AgentInstanceConfig>,
  acpRegistryInstalledAgents: {} as Record<string, unknown>,
  providerOrder: [] as string[],
  machineScopeModes: {
    providerOrder: "synced" as const,
    hiddenModels: "synced" as const,
    disabledAgents: "synced" as const,
  },
  machineSettings: {} as Record<string, { providerOrder?: string[] }>,
  setProviderOrder: vi.fn<(order: string[]) => void>(),
  setMachineProviderOrder: vi.fn<(machineId: string, order: string[]) => void>(),
  syncAcpRegistryInstalledAgents: vi.fn<(installed: InstalledAcpRegistryAgent[]) => void>(),
  setAgentDisabled: vi.fn<(kind: string, disabled: boolean) => void>(),
  setHiddenModels: vi.fn<(kind: string, hidden: string[]) => void>(),
  setAgentSetting: vi.fn<(kind: string, key: string, value: unknown) => void>(),
  setAgentInstance: vi.fn<(instance: AgentInstanceConfig) => void>(),
};

const appState = {
  projects: [] as Project[],
};

const toastMock = vi.hoisted(() => ({
  danger: vi.fn<(message: string) => void>(),
  success: vi.fn<(message: string) => void>(),
}));

vi.mock("@heroui/react", () => {
  function Button(props: {
    children?: ReactNode;
    "aria-label"?: string;
    "data-acp-auth-save"?: string;
    isDisabled?: boolean;
    isIconOnly?: boolean;
    isPending?: boolean;
    onPress?: () => void;
    title?: string;
  }) {
    return (
      <button
        type="button"
        aria-label={props["aria-label"]}
        title={props.title}
        data-acp-auth-save={props["data-acp-auth-save"]}
        disabled={props.isDisabled}
        onClick={props.onPress}
      >
        {props.isPending ? "Saving" : props.children}
      </button>
    );
  }

  function Switch(props: {
    children?: ReactNode;
    isSelected?: boolean;
    onChange?: (selected: boolean) => void;
  }) {
    return (
      <label>
        <input
          type="checkbox"
          checked={props.isSelected}
          onChange={(event) => props.onChange?.(event.target.checked)}
        />
        {props.children}
      </label>
    );
  }
  Switch.Control = (props: { children?: ReactNode }) => <span>{props.children}</span>;
  Switch.Thumb = () => <span />;

  function RadioGroup(props: { children?: ReactNode; "aria-label"?: string }) {
    return (
      <div role="radiogroup" aria-label={props["aria-label"]}>
        {props.children}
      </div>
    );
  }

  function Radio(props: { children?: ReactNode; value: string }) {
    return (
      <label>
        <input type="radio" value={props.value} />
        {props.children}
      </label>
    );
  }
  Radio.Content = (props: { children?: ReactNode }) => <span>{props.children}</span>;

  function Wrapper(props: { children?: ReactNode }) {
    return <div>{props.children}</div>;
  }

  function Input(props: {
    "aria-label"?: string;
    placeholder?: string;
    value?: string;
    onChange?: (event: { target: { value: string } }) => void;
  }) {
    return (
      <input
        aria-label={props["aria-label"]}
        placeholder={props.placeholder}
        value={props.value}
        onChange={props.onChange}
      />
    );
  }

  function ListBox(props: { children?: ReactNode }) {
    return <div>{props.children}</div>;
  }
  ListBox.Item = (props: { children?: ReactNode }) => <div>{props.children}</div>;
  ListBox.ItemIndicator = () => <span />;

  const Popover = Wrapper as typeof Wrapper & {
    Trigger: typeof Wrapper;
    Content: typeof Wrapper;
    Dialog: typeof Wrapper;
  };
  Popover.Trigger = Wrapper;
  Popover.Content = Wrapper;
  Popover.Dialog = Wrapper;

  const Tooltip = Wrapper as typeof Wrapper & {
    Trigger: typeof Wrapper;
    Content: typeof Wrapper;
  };
  Tooltip.Trigger = Wrapper;
  Tooltip.Content = Wrapper;

  function Dropdown(props: { children?: ReactNode }) {
    return <div>{props.children}</div>;
  }
  Dropdown.Popover = Wrapper;
  Dropdown.Menu = (props: {
    children?: ReactNode;
    onAction?: (key: string) => void;
    "aria-label"?: string;
  }) => (
    <div role="menu" aria-label={props["aria-label"]}>
      {props.children}
    </div>
  );
  Dropdown.Item = (props: { children?: ReactNode; id?: string; textValue?: string }) => (
    <button type="button" role="menuitem">
      {props.children}
    </button>
  );

  const Disclosure = Object.assign(Wrapper, {
    Heading: Wrapper,
    Trigger: Wrapper,
    Indicator: () => null,
    Content: Wrapper,
    Body: Wrapper,
  });
  const Card = Object.assign(Wrapper, {
    Header: Wrapper,
    Title: Wrapper,
    Content: Wrapper,
  });

  const Modal = Object.assign(Wrapper, {
    Backdrop: (props: { children?: ReactNode; isOpen?: boolean }) =>
      props.isOpen ? <div>{props.children}</div> : null,
    Container: Wrapper,
    Dialog: Wrapper,
    CloseTrigger: () => null,
    Header: Wrapper,
    Heading: Wrapper,
    Body: Wrapper,
    Footer: Wrapper,
  });

  return {
    Modal,
    Button,
    Card,
    Disclosure,
    Dropdown,
    Input,
    Label: (props: { children?: ReactNode }) => <span>{props.children}</span>,
    ListBox,
    ListLayout: () => null,
    Popover,
    Radio,
    RadioGroup,
    Switch,
    Tooltip,
    toast: toastMock,
    useMediaQuery: () => true,
    Virtualizer: Wrapper,
  };
});

const refreshAgentStatusesMock = vi.hoisted(() =>
  vi.fn<() => Promise<AgentStatusesResponse | void>>(),
);
const setAcpRegistryAgentAuthMock = vi.hoisted(() =>
  vi.fn<(payload: { agentId: string; environment: Record<string, string> }) => Promise<unknown>>(),
);
const authenticateAcpAgentMock = vi.hoisted(() =>
  vi.fn<
    (payload: {
      agentKind: string;
      methodId: string;
      envKind?: AgentStatus["envKind"];
      wslDistro?: string;
    }) => Promise<void>
  >(),
);
const logoutAcpAgentMock = vi.hoisted(() =>
  vi.fn<
    (payload: {
      agentKind: string;
      envKind?: AgentStatus["envKind"];
      wslDistro?: string;
    }) => Promise<void>
  >(),
);
const focusWindowMock = vi.hoisted(() => vi.fn<() => Promise<void>>());

const listAcpRegistryMock = vi.hoisted(() => vi.fn<() => Promise<AcpRegistryListResult>>());

const getLatestAgentVersionMock = vi.hoisted(() =>
  vi
    .fn<
      (payload: {
        agentKind: string;
        wslDistro?: string;
        npmPackage?: { name: string };
      }) => Promise<{ version?: string; source?: string }>
    >()
    .mockResolvedValue({}),
);

const resolveAgentAccountMock = vi.hoisted(() =>
  vi
    .fn<
      (payload: { wslDistros?: string[] }) => Promise<{
        account?: { authenticatedAs?: string; organization?: string; plan?: string };
      }>
    >()
    .mockResolvedValue({}),
);

const updateAgentBinaryMock = vi.hoisted(() =>
  vi
    .fn<
      (payload: { agentKind: string; envKind: string; wslDistro?: string }) => Promise<{
        ok: boolean;
        output?: string;
        strategy?: string;
      }>
    >()
    .mockResolvedValue({ ok: true }),
);
const updateAcpRegistryAgentMock = vi.hoisted(() =>
  vi.fn<() => Promise<{ installed: InstalledAcpRegistryAgent[] }>>(),
);
const installAcpRegistryAgentMock = vi.hoisted(() =>
  vi.fn<() => Promise<{ installed: InstalledAcpRegistryAgent[] }>>(),
);
const getAgentHookPluginStatusesMock = vi.hoisted(() =>
  vi.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
);
const installAgentHookPluginMock = vi.hoisted(() =>
  vi.fn<() => Promise<unknown>>().mockResolvedValue({}),
);
const uninstallAgentHookPluginMock = vi.hoisted(() =>
  vi.fn<() => Promise<unknown>>().mockResolvedValue({}),
);

vi.mock("@/renderer/bridge", () => ({
  isMac: () => false,
  isWindows: () => true,
  isRemoteSession: () => false,
  readBridge: () => ({
    refreshAgentStatuses: refreshAgentStatusesMock,
    setAcpRegistryAgentAuth: setAcpRegistryAgentAuthMock,
    authenticateAcpAgent: authenticateAcpAgentMock,
    logoutAcpAgent: logoutAcpAgentMock,
    focusWindow: focusWindowMock,
    listAcpRegistry: listAcpRegistryMock,
    getLatestAgentVersion: getLatestAgentVersionMock,
    resolveAgentAccount: resolveAgentAccountMock,
    updateAgentBinary: updateAgentBinaryMock,
    updateAcpRegistryAgent: updateAcpRegistryAgentMock,
    installAcpRegistryAgent: installAcpRegistryAgentMock,
    getAgentHookPluginStatuses: getAgentHookPluginStatusesMock,
    getNativeMcpSetup: async () => ({
      supported: false,
      candidates: [],
      installedNames: [],
      modifiedNames: [],
    }),
    installAgentHookPlugin: installAgentHookPluginMock,
    uninstallAgentHookPlugin: uninstallAgentHookPluginMock,
  }),
}));

const runAgentLoginCommandMock = vi.hoisted(() =>
  vi.fn<
    (input: {
      label: string;
      command: string;
      env?: Record<string, string>;
      onCommandComplete?: (exitCode: number) => void;
      project?: Project;
    }) => boolean
  >(),
);
const runAgentInstallCommandMock = vi.hoisted(() =>
  vi.fn<
    (input: {
      label: string;
      command: (project: Project) => string;
      onCommandComplete?: (exitCode: number) => void;
      project?: Project;
    }) => boolean
  >(),
);

// The Codex advanced section has its own test file and needs real HeroUI parts
// this module-wide mock does not provide.
vi.mock("@/renderer/components/providers/settings/CodexAdvancedSettings", () => ({
  CodexAdvancedSettings: () => null,
}));

vi.mock("@/renderer/actions/agentLoginActions", () => ({
  runAgentInstallCommand: runAgentInstallCommandMock,
  runAgentLoginCommand: runAgentLoginCommandMock,
}));

vi.mock("@/renderer/state/appStore", () => ({
  useAppStore: Object.assign(
    (selector: (state: typeof appState) => unknown) => selector(appState),
    { getState: () => appState },
  ),
}));

vi.mock("@/renderer/state/agentStatusesStore", () => ({
  useAgentStatusesStore: Object.assign(
    (
      selector: (state: {
        agentStatuses: AgentStatus[];
        wslAgentStatuses: AgentStatus[];
      }) => unknown,
    ) => selector(statusesState),
    { getState: () => statusesState },
  ),
}));

const remoteClientMock = vi.hoisted(() => ({
  endpoint: "https://conn-1.test",
  callRemoteProcedure: vi.fn<(procedure: string, payload: unknown) => Promise<unknown>>(),
  agentStatuses: vi.fn<() => Promise<unknown>>(),
  agentSlashCommands: vi.fn<(kind: string) => Promise<{ kind: string; commands: never[] }>>(),
}));

vi.mock("@/renderer/state/remoteServersStore", async () => {
  const { create } = await import("zustand");
  const useRemoteServersStore = create(() => ({
    servers: [] as unknown[],
    runtime: {} as Record<string, unknown>,
    withClient: async (
      _desktopId: string,
      invoke: (client: typeof remoteClientMock) => Promise<unknown>,
    ) => invoke(remoteClientMock),
  }));
  return { useRemoteServersStore };
});

vi.mock("@/renderer/state/sharedSettingsStore", () => ({
  useSharedSettings: Object.assign(
    (selector: (state: typeof sharedSettingsState) => unknown) => selector(sharedSettingsState),
    { getState: () => sharedSettingsState },
  ),
}));

vi.mock("@/renderer/components/common", () => ({
  Input: (props: {
    "aria-label"?: string;
    value?: string;
    onBlur?: (event: { relatedTarget: EventTarget | null }) => void;
    onChange?: (event: { target: { value: string } }) => void;
    onFocus?: () => void;
    type?: string;
  }) => (
    <input
      aria-label={props["aria-label"]}
      type={props.type}
      value={props.value}
      onBlur={(event) => props.onBlur?.({ relatedTarget: event.relatedTarget })}
      onFocus={() => props.onFocus?.()}
      onChange={(event) => props.onChange?.({ target: { value: event.target.value } })}
    />
  ),
  PixelLoader: () => <span data-testid="pixel-loader" />,
  // Reached through the Cursor panel's profile list, which confirms removals.
  ConfirmDialog: () => null,
  Select: () => <select aria-label="mock-select" />,
  ToggleSwitch: (props: {
    "aria-label": string;
    isDisabled?: boolean;
    isSelected?: boolean;
    onChange?: (selected: boolean) => void;
  }) => (
    <input
      type="checkbox"
      role="switch"
      aria-label={props["aria-label"]}
      aria-checked={props.isSelected}
      checked={props.isSelected}
      disabled={props.isDisabled}
      onChange={(event) => props.onChange?.(event.target.checked)}
    />
  ),
}));

import { useMachineSelectionStore } from "@/renderer/state/machineSelectionStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useProviderUsageStore } from "@/renderer/state/providerUsageStore";
import "@/renderer/components/providers/antigravity";
import "@/renderer/components/providers/grok";
import { resetAcpRegistryListingCache } from "@/renderer/components/providers/useCombinedProviderRuntimeUpdates";
import { SingleAgentSettings } from "./SingleAgentSettings";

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

function makeAntigravityStatus(cliVersion: string, acpVersion: string): AgentStatus {
  return makeStatus("antigravity", {
    label: "Antigravity",
    version: cliVersion,
    envKind: "windows",
    runtimeVariants: {
      cli: {
        presentationMode: "terminal",
        installed: true,
        version: cliVersion,
        authState: "authenticated",
        authUsesProviderLogin: true,
        loginCommand: "agy",
        authMethods: [
          { type: "terminal", id: "antigravity-login", name: "Antigravity login", args: [] },
        ],
        capabilities: baseCapabilities,
      },
      acp: {
        presentationMode: "gui",
        installed: true,
        version: acpVersion,
        authState: "authenticated",
        authUsesProviderLogin: true,
        authLogoutSupported: true,
        authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
        capabilities: {
          ...baseCapabilities,
          presentationMode: "gui",
          liveInputMode: "server",
        },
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

/** Finds the single matching environment row, optionally for `title`. */
function envRow(title?: string): HTMLElement {
  const rows = Array.from(document.querySelectorAll<HTMLElement>('[class*="group/env"]'));
  const matches = title ? rows.filter((row) => within(row).queryByText(title) !== null) : rows;
  if (matches.length !== 1) {
    const found = title ? `${title} environment rows` : "environment rows";
    throw new Error(`Unable to find exactly one ${found} (found ${matches.length})`);
  }
  return matches[0]!;
}

describe("SingleAgentSettings", () => {
  beforeEach(() => {
    resetAcpRegistryListingCache();
    statusesState.agentStatuses = [];
    statusesState.wslAgentStatuses = [];
    appState.projects = [];
    sharedSettingsState.disabledAgents = [];
    sharedSettingsState.hiddenModels = {};
    sharedSettingsState.agentSettings = {};
    sharedSettingsState.agentInstances = {};
    sharedSettingsState.setAgentDisabled.mockReset();
    sharedSettingsState.setHiddenModels.mockReset();
    sharedSettingsState.setAgentSetting.mockReset();
    sharedSettingsState.setAgentInstance.mockReset();
    sharedSettingsState.syncAcpRegistryInstalledAgents.mockReset();
    refreshAgentStatusesMock.mockReset().mockImplementation(async () => ({
      windows: statusesState.agentStatuses,
      wsl: statusesState.wslAgentStatuses,
      fromCache: false,
    }));
    setAcpRegistryAgentAuthMock.mockReset().mockResolvedValue({});
    authenticateAcpAgentMock.mockReset().mockResolvedValue(undefined);
    logoutAcpAgentMock.mockReset().mockResolvedValue(undefined);
    focusWindowMock.mockReset().mockResolvedValue(undefined);
    listAcpRegistryMock.mockReset().mockImplementation(() => new Promise(() => {}));
    getLatestAgentVersionMock.mockReset().mockImplementation(() => new Promise(() => {}));
    resolveAgentAccountMock.mockReset().mockImplementation(() => new Promise(() => {}));
    updateAgentBinaryMock.mockReset().mockResolvedValue({ ok: true });
    updateAcpRegistryAgentMock.mockReset().mockResolvedValue({ installed: [] });
    getAgentHookPluginStatusesMock.mockReset().mockImplementation(() => new Promise(() => {}));
    toastMock.danger.mockReset();
    toastMock.success.mockReset();
    runAgentInstallCommandMock.mockReset().mockReturnValue(true);
    runAgentLoginCommandMock.mockReset().mockReturnValue(true);
    useProviderUsageStore.setState({ snapshots: {} });
    useMachineSelectionStore.setState({ selectedMachineId: "local" });
    remoteClientMock.callRemoteProcedure.mockReset();
    remoteClientMock.agentStatuses.mockReset();
    remoteClientMock.agentSlashCommands
      .mockReset()
      .mockResolvedValue({ kind: "antigravity", commands: [] });
    useRemoteServersStore.setState({ servers: [], runtime: {} });
  });

  /** Scope the Agents pages to another machine, as the machine bar would. */
  const selectMachine = (machineId: string) => {
    act(() => useMachineSelectionStore.getState().setSelectedMachine(machineId));
  };

  it("refreshes only the selected profile and machine and keeps pending state scoped", async () => {
    const kind = "acp-generic:work";
    statusesState.agentStatuses = [makeStatus(kind)];
    statusesState.wslAgentStatuses = [makeStatus(kind, { envKind: "wsl", envDistro: "Ubuntu" })];
    let finishRefresh!: (response: AgentStatusesResponse) => void;
    refreshAgentStatusesMock.mockReturnValueOnce(
      new Promise((resolve) => {
        finishRefresh = resolve;
      }),
    );
    render(<SingleAgentSettings agentKind={kind} />);
    const refresh = screen.getByRole("button", { name: "Refresh agent" });
    fireEvent.click(refresh);
    expect(refreshAgentStatusesMock).toHaveBeenCalledExactlyOnceWith([], {
      agentKinds: [kind],
      envs: [{ kind: "native" }],
    });
    expect(refresh).toBeDisabled();
    selectMachine("local/wsl:Ubuntu");
    expect(screen.getByRole("button", { name: "Refresh agent" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Refresh agent" }));
    expect(refreshAgentStatusesMock).toHaveBeenLastCalledWith(["Ubuntu"], {
      agentKinds: [kind],
      envs: [{ kind: "wsl", distro: "Ubuntu" }],
    });
    selectMachine("local");
    expect(screen.getByRole("button", { name: "Refresh agent" })).toBeDisabled();
    await act(async () => {
      finishRefresh({ windows: [], wsl: [], fromCache: false });
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Refresh agent" })).toBeEnabled(),
    );
  });

  it("offers an individual probe before detection and allows retry after failure", async () => {
    sharedSettingsState.agentInstances.fixture = {
      id: "fixture",
      driver: "acp-generic",
      displayName: "Fixture",
      enabled: true,
    };
    refreshAgentStatusesMock.mockRejectedValueOnce(new Error("Probe failed"));
    render(<SingleAgentSettings agentKind="acp-generic:fixture" />);
    fireEvent.click(screen.getByRole("button", { name: "Refresh agent" }));
    await waitFor(() => expect(toastMock.danger).toHaveBeenCalledWith("Probe failed"));
    expect(screen.getByRole("button", { name: "Refresh agent" })).toBeEnabled();
    expect(refreshAgentStatusesMock).toHaveBeenCalledExactlyOnceWith([], {
      agentKinds: ["acp-generic:fixture"],
      envs: [{ kind: "native" }],
    });
  });

  it("shows configured provider metadata without inventing an installation verdict or starting a probe", () => {
    sharedSettingsState.agentInstances.fixture = {
      id: "fixture",
      driver: "acp-generic",
      displayName: "Configured fixture",
      enabled: true,
    };
    render(<SingleAgentSettings agentKind="acp-generic:fixture" />);
    expect(screen.getByText("Configured fixture")).toBeInTheDocument();
    expect(
      screen.getByText(
        "This provider configuration has no detected runtime on the selected machine.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("This agent is not installed.")).not.toBeInTheDocument();
    expect(screen.queryByText("Agent is active and ready")).not.toBeInTheDocument();
    expect(refreshAgentStatusesMock).not.toHaveBeenCalled();
  });

  it("shows disabled configuration while old detection retires and removes its identity after configuration removal", () => {
    sharedSettingsState.agentInstances.fixture = {
      id: "fixture",
      driver: "acp-generic",
      displayName: "Renamed fixture",
      enabled: false,
    };
    statusesState.agentStatuses = [makeStatus("acp-generic:fixture", { label: "Old fixture" })];
    const { rerender } = render(<SingleAgentSettings agentKind="acp-generic:fixture" />);
    expect(screen.getByText("Agent is currently disabled")).toBeInTheDocument();
    expect(screen.queryByText("Agent is active and ready")).not.toBeInTheDocument();
    statusesState.agentStatuses = [];
    rerender(<SingleAgentSettings agentKind="acp-generic:fixture" />);
    expect(screen.getByText("Renamed fixture")).toBeInTheDocument();
    expect(screen.getByText("Agent is currently disabled")).toBeInTheDocument();
    sharedSettingsState.agentInstances = {};
    rerender(<SingleAgentSettings agentKind="acp-generic:fixture" />);
    expect(screen.getByText("Agent not found")).toBeInTheDocument();
    expect(screen.queryByText("Renamed fixture")).not.toBeInTheDocument();
    expect(refreshAgentStatusesMock).not.toHaveBeenCalled();
  });

  it("renders identity metadata as a single compact summary line", () => {
    statusesState.agentStatuses = [
      makeStatus("claude", {
        label: "Claude Code",
        version: "2.1.138",
        providerMetadata: {
          authenticatedAs: "user@example.com",
          organization: "Yieldmo",
          plan: "Team Subscription",
          authMethod: "Claude.ai",
        },
      }),
    ];

    render(<SingleAgentSettings agentKind="claude" />);

    expect(screen.getByText(/user@example.com/)).toBeInTheDocument();
    expect(screen.getByText(/Yieldmo/)).toBeInTheDocument();
    expect(screen.getByText(/Team Subscription/)).toBeInTheDocument();
    // Auth method is intentionally omitted from the summary when richer
    // identity fields are available.
    expect(screen.queryByText("Auth method")).not.toBeInTheDocument();
    expect(screen.queryByText("Claude.ai")).not.toBeInTheDocument();
  });

  it("prefers the live usage plan over the one baked into provider credentials", () => {
    // Codex derives its detected plan from the `chatgpt_plan_type` claim of the
    // cached OAuth id_token, so an upgrade keeps reporting the old tier until
    // that token is refreshed. The usage snapshot is read live.
    statusesState.agentStatuses = [
      makeStatus("codex", {
        label: "Codex",
        providerMetadata: {
          authenticatedAs: "user@example.com",
          plan: "ChatGPT Pro 5x",
        },
      }),
    ];
    useProviderUsageStore.getState().setSnapshots([
      {
        providerId: "codex",
        status: "ok",
        plan: "ChatGPT Pro 20x",
        windows: [],
        fetchedAt: 1,
      },
    ]);

    render(<SingleAgentSettings agentKind="codex" />);

    expect(screen.getByText(/ChatGPT Pro 20x/)).toBeInTheDocument();
    expect(screen.queryByText(/ChatGPT Pro 5x/)).not.toBeInTheDocument();
  });

  it("keeps the detected plan when the live usage snapshot is for another account", () => {
    statusesState.agentStatuses = [
      makeStatus("codex", {
        label: "Codex",
        providerMetadata: {
          authenticatedAs: "user@example.com",
          plan: "ChatGPT Pro 5x",
        },
      }),
    ];
    useProviderUsageStore.getState().setSnapshots([
      {
        providerId: "codex",
        status: "ok",
        plan: "ChatGPT Pro 20x",
        authenticatedAs: "someone-else@example.com",
        windows: [],
        fetchedAt: 1,
      },
    ]);

    render(<SingleAgentSettings agentKind="codex" />);

    expect(screen.getByText(/ChatGPT Pro 5x/)).toBeInTheDocument();
    expect(screen.queryByText(/ChatGPT Pro 20x/)).not.toBeInTheDocument();
  });

  it("keeps the detected plan when the live usage read failed", () => {
    statusesState.agentStatuses = [
      makeStatus("codex", {
        label: "Codex",
        providerMetadata: {
          authenticatedAs: "user@example.com",
          plan: "ChatGPT Pro 5x",
        },
      }),
    ];
    useProviderUsageStore
      .getState()
      .setSnapshots([{ providerId: "codex", status: "error", windows: [], fetchedAt: 1 }]);

    render(<SingleAgentSettings agentKind="codex" />);

    expect(screen.getByText(/ChatGPT Pro 5x/)).toBeInTheDocument();
  });

  it("does not lend the live plan to an environment that is not signed in", () => {
    statusesState.agentStatuses = [
      makeStatus("codex", {
        label: "Codex",
        envKind: "windows",
        providerMetadata: { authenticatedAs: "user@example.com", plan: "ChatGPT Pro 5x" },
      }),
    ];
    statusesState.wslAgentStatuses = [
      makeStatus("codex", {
        label: "Codex",
        authState: "missing",
        envKind: "wsl",
        envDistro: "Ubuntu",
      }),
    ];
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
    useProviderUsageStore.getState().setSnapshots([
      {
        providerId: "codex",
        status: "ok",
        plan: "ChatGPT Pro 20x",
        windows: [],
        fetchedAt: 1,
      },
    ]);

    render(<SingleAgentSettings agentKind="codex" />);

    expect(within(envRow()).getByText(/ChatGPT Pro 20x/)).toBeInTheDocument();
    selectMachine("local/wsl:Ubuntu");
    expect(within(envRow()).queryByText(/ChatGPT Pro/)).not.toBeInTheDocument();
  });

  it("renders a Claude profile editor before detection has reported the profile status", () => {
    sharedSettingsState.agentInstances = {
      glm: {
        id: "glm",
        driver: "claude",
        displayName: "GLM",
        config: { configDir: "~/.poracode/claude-profiles/glm" },
      },
    };

    render(<SingleAgentSettings agentKind="claude:glm" />);

    expect(screen.getByText("Claude Code GLM")).toBeInTheDocument();
    expect(screen.getByLabelText("Claude profile config directory")).toHaveValue(
      "~/.poracode/claude-profiles/glm",
    );
    expect(screen.queryByText("This agent is not installed.")).not.toBeInTheDocument();
  });

  it("summarizes OpenCode connected providers on a single line", () => {
    statusesState.agentStatuses = [
      makeStatus("opencode", {
        label: "OpenCode",
        providerMetadata: {
          connectedProviders: [
            { label: "Copilot", detail: "OAuth" },
            { label: "OpenAI", detail: "OAuth" },
          ],
        },
      }),
    ];

    render(<SingleAgentSettings agentKind="opencode" />);

    expect(screen.getByText(/2 providers/)).toBeInTheDocument();
    expect(screen.getByText(/Copilot, OpenAI/)).toBeInTheDocument();
  });

  it("falls back to the auth method when no identity is available", () => {
    statusesState.agentStatuses = [
      makeStatus("codex", {
        label: "Codex",
        providerMetadata: { authMethod: "ChatGPT" },
      }),
    ];

    render(<SingleAgentSettings agentKind="codex" />);

    expect(screen.getByText("via ChatGPT")).toBeInTheDocument();
  });

  it("shows a login action when the agent reports missing auth", async () => {
    statusesState.agentStatuses = [
      makeStatus("gemini", {
        label: "Gemini",
        authState: "missing",
        loginCommand: "gemini auth login",
      }),
    ];

    render(<SingleAgentSettings agentKind="gemini" />);

    expect(screen.getAllByText("Login required").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: /login/i }));
    expect(runAgentLoginCommandMock).toHaveBeenCalledWith({
      label: "Gemini",
      command: "gemini auth login",
      onCommandComplete: expect.any(Function),
      status: statusesState.agentStatuses[0],
    });
  });

  it("shows the concise login command while executing its platform wrapper", () => {
    statusesState.agentStatuses = [
      makeStatus("grok", {
        label: "Grok Build",
        authState: "missing",
        loginCommand: "wsl.exe -d 'Ubuntu' --exec bash -l -i -c 'grok login'",
        loginCommandDisplay: "grok login",
      }),
    ];

    render(<SingleAgentSettings agentKind="grok" />);

    expect(screen.getByText("Run grok login to sign in.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /login/i }));
    expect(runAgentLoginCommandMock).toHaveBeenCalledWith({
      label: "Grok Build",
      command: "wsl.exe -d 'Ubuntu' --exec bash -l -i -c 'grok login'",
      onCommandComplete: expect.any(Function),
      status: statusesState.agentStatuses[0],
    });
  });

  it("opens WSL login actions in the matching project distro", async () => {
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

    render(<SingleAgentSettings agentKind="codex" />);
    selectMachine("local/wsl:Ubuntu");

    fireEvent.click(screen.getByRole("button", { name: /login/i }));
    expect(runAgentLoginCommandMock).toHaveBeenCalledWith({
      label: "Codex WSL",
      command: "codex login",
      onCommandComplete: expect.any(Function),
      status: statusesState.wslAgentStatuses[0],
      project: wslProject,
    });
  });

  it.each([
    { cliAuth: "missing", sdkAuth: "authenticated", wslDistro: "Ubuntu" },
    { cliAuth: "authenticated", sdkAuth: "missing", wslDistro: undefined },
  ] as const)(
    "shows independent CLI and SDK controls with CLI $cliAuth and SDK $sdkAuth",
    async ({ cliAuth, sdkAuth, wslDistro }) => {
      const status = makeStatus("grok", {
        label: "Grok Build",
        version: "2.0.8",
        authState: cliAuth,
        update: { builtIn: { binary: "grok", args: ["update"] } },
        ...(wslDistro ? { envKind: "wsl", envDistro: wslDistro } : { envKind: "windows" }),
        runtimeVariants: {
          acp: {
            installed: true,
            version: "2.0.8",
            authState: cliAuth,
            authUsesProviderLogin: true,
            presentationMode: "gui",
            capabilities: { ...baseCapabilities, runtimeLabel: "ACP" },
            loginCommand: "grok login",
            authLogoutSupported: true,
            preferTerminalLogin: true,
            authMethods: [
              { type: "terminal", id: "grok-login", name: "Grok Build login", args: ["login"] },
            ],
          },
          sdk: {
            installed: true,
            version: "1.5.2",
            installationSource: "global-npm",
            authState: sdkAuth,
            authUsesProviderLogin: false,
            presentationMode: "gui",
            capabilities: { ...baseCapabilities, runtimeLabel: "SDK" },
          },
        },
      });
      if (wslDistro) {
        appState.projects = [
          makeProject({
            id: "wsl-project",
            name: "WSL Project",
            location: {
              kind: "wsl",
              distro: wslDistro,
              linuxPath: "/tmp/project",
              uncPath: "\\\\wsl.localhost\\Ubuntu\\tmp\\project",
            },
          }),
        ];
        statusesState.wslAgentStatuses = [status];
        selectMachine("local/wsl:Ubuntu");
      } else {
        statusesState.agentStatuses = [status];
      }
      getLatestAgentVersionMock.mockImplementation(async ({ npmPackage }) =>
        npmPackage
          ? { version: "1.5.3", source: "npm" }
          : { version: "2.0.9", source: "version-url" },
      );

      render(<SingleAgentSettings agentKind="grok" />);

      const cliRow = envRow("CLI / ACP");
      expect(cliRow).toHaveTextContent("v2.0.8");
      expect(cliRow).not.toHaveTextContent(/v1\.5/u);
      expect(
        within(cliRow).getByRole("button", { name: cliAuth === "missing" ? "Login" : "Logout" }),
      ).toBeEnabled();
      const cliUpdate = await within(cliRow).findByRole("button", { name: /Update to v2\.0\.9/iu });
      expect(cliUpdate).toBeEnabled();
      expect(
        await screen.findByRole("button", { name: "Update Grok Build SDK to v1.5.3" }),
      ).toBeEnabled();
      expect(screen.getAllByLabelText("Grok Build SDK API key")).toHaveLength(1);
      expect(
        screen.getByText(
          sdkAuth === "authenticated"
            ? "Installed · Authenticated"
            : "Installed · API key required",
        ),
      ).toBeInTheDocument();
      expect(getLatestAgentVersionMock).toHaveBeenCalledWith({
        agentKind: "grok",
        ...(wslDistro ? { wslDistro } : {}),
      });
      const updated = {
        ...status,
        version: "2.0.9",
        runtimeVariants: {
          ...status.runtimeVariants,
          acp: { ...status.runtimeVariants!.acp!, version: "2.0.9" },
        },
      };
      refreshAgentStatusesMock.mockResolvedValue({
        windows: wslDistro ? [] : [updated],
        wsl: wslDistro ? [updated] : [],
        fromCache: false,
      });
      fireEvent.click(cliUpdate);
      await waitFor(() =>
        expect(updateAgentBinaryMock).toHaveBeenCalledWith({
          agentKind: "grok",
          envKind: wslDistro ? "wsl" : "windows",
          ...(wslDistro ? { wslDistro } : {}),
        }),
      );
      expect(runAgentInstallCommandMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    { kind: "grok", cliAuth: "authenticated", sdkAuth: "missing" },
    { kind: "grok", cliAuth: "missing", sdkAuth: "authenticated" },
    { kind: "grok:work", cliAuth: "authenticated", sdkAuth: "missing" },
    { kind: "grok:work", cliAuth: "missing", sdkAuth: "authenticated" },
  ] as const)(
    "offers exactly one CLI auth action for $kind with CLI $cliAuth and SDK $sdkAuth",
    async ({ kind, cliAuth, sdkAuth }) => {
      const isProfile = kind === "grok:work";
      const label = isProfile ? "Grok Build Work" : "Grok Build";
      const cliAccount = isProfile ? "work-cli@example.test" : "main-cli@example.test";
      const sdkAccount = "sdk@example.test";
      const profileEnv = { GROK_HOME: "C:\\profiles\\grok-work" };
      if (isProfile) {
        sharedSettingsState.agentInstances.work = {
          id: "work",
          driver: "grok",
          displayName: "Work",
          environment: { CURSOR_API_KEY: { value: "saved-sdk-key", sensitive: true } },
        };
      }
      statusesState.agentStatuses = [
        makeStatus(kind, {
          label,
          authState: cliAuth,
          envKind: "windows",
          runtimeVariants: {
            acp: {
              installed: true,
              version: "2.0.9",
              authState: cliAuth,
              authUsesProviderLogin: true,
              presentationMode: "gui",
              capabilities: { ...baseCapabilities, runtimeLabel: "ACP" },
              ...(cliAuth === "authenticated"
                ? { authLogoutSupported: true, providerMetadata: { authenticatedAs: cliAccount } }
                : {
                    loginCommand: "grok login",
                    ...(isProfile
                      ? {
                          authMethods: [
                            {
                              type: "terminal",
                              id: "grok-login",
                              name: "Grok Build login",
                              env: profileEnv,
                            },
                          ],
                        }
                      : {}),
                  }),
            },
            sdk: {
              installed: true,
              authState: sdkAuth,
              authUsesProviderLogin: false,
              presentationMode: "gui",
              capabilities: { ...baseCapabilities, runtimeLabel: "SDK" },
              ...(sdkAuth === "authenticated"
                ? { providerMetadata: { authenticatedAs: sdkAccount } }
                : {}),
            },
          },
        }),
      ];

      render(<SingleAgentSettings agentKind={kind} />);

      const cliRow = envRow("CLI / ACP");
      const action = within(cliRow).getByRole("button", {
        name: cliAuth === "authenticated" ? "Logout" : "Login",
      });
      expect(screen.getAllByRole("button", { name: /^(?:re-)?log(?:in|out)$/iu })).toEqual([
        action,
      ]);
      // A working API key makes the CLI login optional, so it is not a warning.
      expect(screen.queryByText("Login required")).not.toBeInTheDocument();
      expect(within(cliRow).queryAllByText("Not signed in")).toHaveLength(
        cliAuth === "missing" ? 1 : 0,
      );
      expect(screen.queryByText("Credentials are configured.")).not.toBeInTheDocument();
      expect(screen.getAllByLabelText("Grok Build SDK API key")).toHaveLength(1);
      expect(cliRow).not.toHaveTextContent(sdkAccount);
      const sdkStatusLabel =
        sdkAuth === "authenticated" ? /sdk@example\.test/u : /API key required/u;
      expect(screen.getAllByText(sdkStatusLabel).length).toBeGreaterThan(0);

      const isLogout = cliAuth === "authenticated";
      expect(cliRow.textContent?.includes(cliAccount)).toBe(isLogout);
      await act(async () => {
        fireEvent.click(action);
      });

      const expectedLogoutCalls = isLogout ? [[{ agentKind: kind, envKind: "windows" }]] : [];
      const expectedLogin = {
        label,
        command: "grok login",
        ...(isProfile ? { env: profileEnv } : {}),
        onCommandComplete: expect.any(Function),
        status: expect.objectContaining({ kind, envKind: "windows", authState: "missing" }),
      };
      const expectedLoginCalls = isLogout ? [] : [[expectedLogin]];
      expect(logoutAcpAgentMock.mock.calls).toEqual(expectedLogoutCalls);
      expect(runAgentLoginCommandMock.mock.calls).toEqual(expectedLoginCalls);
      expect(refreshAgentStatusesMock).toHaveBeenCalledTimes(isLogout ? 1 : 0);
    },
  );

  it("opens the SDK companion in the primary profile and signs in to its own CLI home", async () => {
    let resolveRefresh!: () => void;
    refreshAgentStatusesMock.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveRefresh = resolve;
      }),
    );
    const windowsProject = makeProject({
      id: "windows-project",
      name: "Windows Project",
      location: { kind: "windows", path: "C:\\project" },
    });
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
    appState.projects = [windowsProject, wslProject];
    sharedSettingsState.agentInstances.work = { id: "work", driver: "grok", displayName: "Work" };
    statusesState.agentStatuses = [
      makeStatus("grok:work", {
        label: "Grok Build Work",
        authState: "missing",
        loginCommand: "grok login",
        authMethods: [
          { type: "terminal", id: "grok-login", name: "Grok Build login", args: ["login"] },
        ],
        envKind: "windows",
      }),
    ];
    statusesState.wslAgentStatuses = [
      makeStatus("grok:work", {
        label: "Grok Build Work",
        authState: "missing",
        loginCommand: "grok login",
        authMethods: [
          {
            type: "terminal",
            id: "grok-login",
            name: "Grok Build login",
            args: ["login"],
            env: { GROK_HOME: "/home/demo/.grok-work" },
          },
        ],
        envKind: "wsl",
        envDistro: "Ubuntu",
      }),
    ];

    render(<SingleAgentSettings agentKind="cursor:work" />);

    expect(screen.getAllByLabelText("Profile name")).toHaveLength(1);
    expect(screen.getAllByLabelText("Grok Build SDK API key")).toHaveLength(1);
    const windowsRow = envRow();
    expect(within(windowsRow).getByRole("button", { name: /login/i })).toBeInTheDocument();
    expect(windowsRow).not.toHaveTextContent(/Local|WSL/);

    selectMachine("local/wsl:Ubuntu");
    const wslRow = envRow();
    expect(within(wslRow).getByRole("button", { name: /login/i })).toBeInTheDocument();

    fireEvent.click(within(wslRow).getByRole("button", { name: /login/i }));

    const loginInput = runAgentLoginCommandMock.mock.calls[0]?.[0];
    expect(loginInput).toEqual({
      label: "Grok Build Work",
      command: "grok login",
      env: { GROK_HOME: "/home/demo/.grok-work" },
      onCommandComplete: expect.any(Function),
      status: statusesState.wslAgentStatuses[0],
      project: wslProject,
    });
    expect(screen.getByRole("status", { name: /logging in/i })).toBeInTheDocument();

    await act(async () => {
      loginInput?.onCommandComplete?.(0);
    });
    expect(screen.getByRole("status", { name: /logging in/i })).toBeInTheDocument();
    expect(
      screen.getByText("Refreshing WSL · Ubuntu Grok Build Work authentication status."),
    ).toBeInTheDocument();
    expect(refreshAgentStatusesMock).toHaveBeenCalledWith(["Ubuntu"], {
      agentKinds: ["grok:work"],
      envs: [{ kind: "wsl", distro: "Ubuntu" }],
    });
    await act(async () => {
      resolveRefresh();
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.queryByRole("status", { name: /logging in/i })).not.toBeInTheDocument(),
    );
  });

  it("saves ACP env-var auth through the supervisor and refreshes detection", async () => {
    statusesState.agentStatuses = [
      makeStatus("acp-generic:glm-acp-agent", {
        label: "GLM Agent",
        authState: "missing",
        authMethods: [
          {
            type: "env_var",
            id: "zai",
            name: "Z.AI API key",
            vars: [{ name: "Z_AI_API_KEY", label: "Z.AI API key" }],
          },
        ],
      }),
    ];

    render(<SingleAgentSettings agentKind="acp-generic:glm-acp-agent" />);

    fireEvent.change(screen.getByLabelText("Z.AI API key"), {
      target: { value: "sk-test" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(setAcpRegistryAgentAuthMock).toHaveBeenCalledWith({
      agentId: "glm-acp-agent",
      environment: { Z_AI_API_KEY: "sk-test" },
    });
    await waitFor(() => expect(refreshAgentStatusesMock).toHaveBeenCalled());
  });

  it("keeps ACP env-var auth editable after credentials are accepted", async () => {
    statusesState.agentStatuses = [
      makeStatus("acp-generic:glm-acp-agent", {
        label: "GLM Agent",
        authState: "authenticated",
        authMethods: [
          {
            type: "env_var",
            id: "zai",
            name: "Z.AI API key",
            vars: [{ name: "Z_AI_API_KEY", label: "Z.AI API key" }],
          },
        ],
      }),
    ];

    render(<SingleAgentSettings agentKind="acp-generic:glm-acp-agent" />);

    expect(screen.getByText("Z.AI API key")).toBeInTheDocument();
    const input = screen.getByLabelText("Z.AI API key");
    expect(input).toHaveValue("***********");
    expect(input).toHaveAttribute("type", "text");
    fireEvent.focus(input);
    expect(input).toHaveValue("");
    expect(input).toHaveAttribute("type", "password");
    fireEvent.blur(input);
    expect(input).toHaveValue("***********");
    fireEvent.focus(input);
    fireEvent.change(input, {
      target: { value: "sk-unsaved" },
    });
    fireEvent.blur(input);
    expect(input).toHaveValue("***********");
    fireEvent.focus(input);
    fireEvent.change(input, {
      target: { value: "sk-next" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(setAcpRegistryAgentAuthMock).toHaveBeenCalledWith({
      agentId: "glm-acp-agent",
      environment: { Z_AI_API_KEY: "sk-next" },
    });
    await waitFor(() => expect(input).toHaveValue("***********"));
    expect(toastMock.success).toHaveBeenCalledWith("GLM Agent credentials saved.");
  });

  it("does not show re-login actions for accepted ACP env-var credentials", async () => {
    statusesState.agentStatuses = [
      makeStatus("acp-generic:glm-acp-agent", {
        label: "GLM Agent",
        authState: "authenticated",
        authMethods: [
          {
            type: "env_var",
            id: "zai",
            name: "Z.AI API key",
            vars: [{ name: "Z_AI_API_KEY", label: "Z.AI API key" }],
          },
          { id: "login", name: "Login" },
        ],
      }),
    ];

    render(<SingleAgentSettings agentKind="acp-generic:glm-acp-agent" />);

    expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /re-login/i })).toBeNull();
  });

  it("shows an error toast when ACP env-var auth save fails", async () => {
    setAcpRegistryAgentAuthMock.mockRejectedValueOnce(new Error("bad key"));
    statusesState.agentStatuses = [
      makeStatus("acp-generic:glm-acp-agent", {
        label: "GLM Agent",
        authState: "missing",
        authMethods: [
          {
            type: "env_var",
            id: "zai",
            name: "Z.AI API key",
            vars: [{ name: "Z_AI_API_KEY", label: "Z.AI API key" }],
          },
        ],
      }),
    ];

    render(<SingleAgentSettings agentKind="acp-generic:glm-acp-agent" />);

    fireEvent.change(screen.getByLabelText("Z.AI API key"), {
      target: { value: "sk-bad" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(toastMock.danger).toHaveBeenCalledWith("bad key"));
  });

  it("runs ACP agent-owned auth through the supervisor and refocuses the app", async () => {
    statusesState.agentStatuses = [
      makeStatus("acp-generic:sso-agent", {
        label: "SSO Agent",
        authState: "missing",
        authMethods: [{ id: "browser-login", name: "Browser login" }],
      }),
    ];

    render(<SingleAgentSettings agentKind="acp-generic:sso-agent" />);

    const row = envRow();
    fireEvent.click(within(row).getByRole("button", { name: /login/i }));

    expect(authenticateAcpAgentMock).toHaveBeenCalledWith({
      agentKind: "acp-generic:sso-agent",
      methodId: "browser-login",
    });
    await waitFor(() => expect(focusWindowMock).toHaveBeenCalled());
    await waitFor(() => expect(refreshAgentStatusesMock).toHaveBeenCalled());
    expect(toastMock.success).toHaveBeenCalledWith("SSO Agent authenticated.");
  });

  it("prefers terminal login for Grok when it advertises both ACP and a loginCommand", async () => {
    statusesState.agentStatuses = [
      makeStatus("grok", {
        label: "Grok Build",
        authState: "missing",
        loginCommand: "grok login --device-auth",
        // Probe-reported: Grok's CLI login is the supported sign-in path.
        preferTerminalLogin: true,
        authMethods: [{ id: "grok.com", name: "Grok" }],
      }),
    ];

    render(<SingleAgentSettings agentKind="grok" />);

    const row = envRow();
    fireEvent.click(within(row).getByRole("button", { name: /login/i }));

    expect(runAgentLoginCommandMock).toHaveBeenCalledWith({
      label: "Grok Build",
      command: "grok login --device-auth",
      onCommandComplete: expect.any(Function),
      status: statusesState.agentStatuses[0],
    });
    expect(authenticateAcpAgentMock).not.toHaveBeenCalled();
  });

  it("surfaces the lazily-resolved Antigravity account and a Re-login (no Logout) button", async () => {
    statusesState.agentStatuses = [
      makeStatus("antigravity", {
        label: "Antigravity",
        version: "1.0.8",
        authState: "authenticated",
        loginCommand: "agy",
        authMethods: [
          { type: "terminal", id: "antigravity-login", name: "Antigravity login", args: [] },
        ],
      }),
    ];
    resolveAgentAccountMock.mockResolvedValue({
      account: { authenticatedAs: "user@example.com", plan: "Google AI Pro" },
    });

    render(<SingleAgentSettings agentKind="antigravity" />);

    // Account line resolves out-of-band via the bridge, so it appears async.
    expect(await screen.findByText(/user@example\.com · Google AI Pro/)).toBeInTheDocument();
    expect(resolveAgentAccountMock).toHaveBeenCalledWith({
      agentKind: "antigravity",
      wslDistros: [],
    });

    const row = envRow();
    // No `agy logout` exists, so authLogoutSupported is absent → Re-login, never Logout.
    expect(within(row).getByRole("button", { name: /re-login/i })).toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: /logout/i })).not.toBeInTheDocument();
  });

  it("reports the Antigravity CLI runtime on the environment row, with one update action", async () => {
    statusesState.agentStatuses = [makeAntigravityStatus("1.2.0", "1.2.0")];
    getLatestAgentVersionMock.mockResolvedValue({ version: "1.3.0", source: "npm" });
    refreshAgentStatusesMock.mockResolvedValue({
      windows: [makeAntigravityStatus("1.3.0", "1.3.0")],
      wsl: [],
      fromCache: false,
    });

    render(<SingleAgentSettings agentKind="antigravity" />);

    expect(screen.queryByRole("list", { name: "Runtime" })).not.toBeInTheDocument();
    // The Chat runtime ships inside the agy CLI, so the only row is the CLI's;
    // there is no separately installable or updatable ACP artifact anymore.
    const cliRow = envRow("CLI");
    expect(document.querySelectorAll('[class*="group/env"]')).toHaveLength(1);
    expect(cliRow).toHaveTextContent("v1.2.0");

    const update = await within(cliRow).findByRole("button", { name: /Update to v1.3.0/i });
    fireEvent.click(update);

    await waitFor(() => {
      expect(updateAgentBinaryMock).toHaveBeenCalledWith({
        agentKind: "antigravity",
        envKind: "windows",
      });
    });
    expect(updateAcpRegistryAgentMock).not.toHaveBeenCalled();
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith("Antigravity updated."));
  });

  it("offers no separate install for the Antigravity chat runtime when only the CLI is detected", async () => {
    // The Chat runtime is the CLI's built-in `agy acp` server: when detection
    // has not proven it (an older agy, or a failed probe), the answer is
    // updating the CLI itself — never a separate registry install.
    const halfInstalled = makeAntigravityStatus("1.2.0", "1.0.0");
    statusesState.agentStatuses = [
      {
        ...halfInstalled,
        runtimeVariants: {
          ...halfInstalled.runtimeVariants,
          acp: { ...halfInstalled.runtimeVariants!.acp!, installed: false, version: undefined },
        },
      },
    ];

    render(<SingleAgentSettings agentKind="antigravity" />);

    const cliRow = envRow("CLI");
    expect(document.querySelectorAll('[class*="group/env"]')).toHaveLength(1);
    expect(cliRow).toHaveTextContent("v1.2.0");
    expect(cliRow).not.toHaveTextContent("not installed");
    expect(screen.queryByRole("button", { name: /Install ACP/i })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /Install ACP/i })).toBeNull();
    expect(installAcpRegistryAgentMock).not.toHaveBeenCalled();
  });

  it("shows Login (not the shared account) for an Antigravity env that isn't signed in", async () => {
    statusesState.agentStatuses = [
      makeStatus("antigravity", {
        label: "Antigravity",
        version: "1.0.8",
        authState: "unknown",
        loginCommand: "agy",
        authMethods: [
          { type: "terminal", id: "antigravity-login", name: "Antigravity login", args: [] },
        ],
      }),
    ];
    // Even once the shared account resolves, it must not appear on an env whose
    // own auth state is unauthenticated (avoids "account + Login required").
    resolveAgentAccountMock.mockResolvedValue({
      account: { authenticatedAs: "user@example.com", plan: "Google AI Pro" },
    });

    render(<SingleAgentSettings agentKind="antigravity" />);

    await waitFor(() =>
      expect(resolveAgentAccountMock).toHaveBeenCalledWith({
        agentKind: "antigravity",
        wslDistros: [],
      }),
    );
    const row = envRow();
    expect(within(row).queryByText(/user@example\.com/)).not.toBeInTheDocument();

    fireEvent.click(within(row).getByRole("button", { name: /login/i }));
    expect(runAgentLoginCommandMock).toHaveBeenCalledWith({
      label: "Antigravity",
      command: "agy",
      onCommandComplete: expect.any(Function),
      status: statusesState.agentStatuses[0],
    });
  });

  it("signs in only through the shared CLI account when the Chat runtime is not authenticated", async () => {
    // agy holds one account shared by the CLI and its built-in `agy acp`
    // server, so the settings page keeps a single CLI row: no per-runtime
    // Chat login picker, even when the server's own auth state lags behind.
    const authed = makeAntigravityStatus("1.1.27", "1.1.1");
    statusesState.agentStatuses = [
      {
        ...authed,
        authLogoutSupported: true,
        presentationAuthStates: { terminal: "authenticated", gui: "missing" },
        presentationAuthUsesProviderLogin: { terminal: true, gui: true },
        authMethods: [
          { id: "oauth-personal", name: "Log in with Google" },
          { id: "oauth-business", name: "Log in with Gemini Enterprise" },
          { id: "gemini-api-key", name: "Gemini API Key" },
          { id: "agent-platform", name: "Gemini Enterprise Agent Platform" },
        ],
        runtimeVariants: {
          ...authed.runtimeVariants,
          acp: {
            ...authed.runtimeVariants!.acp!,
            authState: "missing",
            authLogoutSupported: true,
            authMethods: [
              { id: "oauth-personal", name: "Log in with Google" },
              { id: "oauth-business", name: "Log in with Gemini Enterprise" },
              { id: "gemini-api-key", name: "Gemini API Key" },
              { id: "agent-platform", name: "Gemini Enterprise Agent Platform" },
            ],
          },
        },
      },
    ];

    render(<SingleAgentSettings agentKind="antigravity" />);

    const cliRow = envRow("CLI");
    expect(document.querySelectorAll('[class*="group/env"]')).toHaveLength(1);
    expect(screen.queryByText("Login required")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /log in with google/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /more sign-in methods/i })).toBeNull();

    // The one sign-in surface the row keeps is the shared CLI account's.
    fireEvent.click(within(cliRow).getByRole("button", { name: /re-login/i }));
    expect(runAgentLoginCommandMock).toHaveBeenCalledWith({
      label: "Antigravity",
      command: "agy",
      onCommandComplete: expect.any(Function),
      status: expect.objectContaining({ kind: "antigravity" }),
    });
    expect(authenticateAcpAgentMock).not.toHaveBeenCalled();
  });

  it("combines an agent's model surfaces in one visibility selector", () => {
    const authed = makeAntigravityStatus("1.1.27", "1.1.1");
    const cliCapabilities = {
      ...baseCapabilities,
      runtimeLabel: "CLI",
      models: [{ id: "gemini-3.1-pro", label: "Gemini 3.1 Pro" }],
    };
    const acpCapabilities = {
      ...baseCapabilities,
      runtimeLabel: "ACP",
      showRuntimeLabelInPicker: false,
      presentationMode: "gui" as const,
      liveInputMode: "server" as const,
      models: [{ id: "gemini-3.8-flash", label: "Gemini 3.8 Flash" }],
    };
    statusesState.agentStatuses = [
      {
        ...authed,
        capabilities: {
          ...cliCapabilities,
          presentationModes: ["terminal", "gui"],
          presentationCapabilities: { gui: acpCapabilities },
        },
        runtimeVariants: {
          cli: { ...authed.runtimeVariants!.cli!, capabilities: cliCapabilities },
          acp: { ...authed.runtimeVariants!.acp!, capabilities: acpCapabilities },
        },
      },
    ];

    render(<SingleAgentSettings agentKind="antigravity" />);

    expect(screen.getAllByText("Visible models")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Visible models" })).toHaveTextContent("2 / 2");
  });

  it("shows a native Windows install row when Grok is only installed in WSL", async () => {
    const windowsProject = makeProject({
      id: "windows-project",
      name: "Windows Project",
      location: { kind: "windows", path: "C:\\project" },
    });
    appState.projects = [
      windowsProject,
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
    statusesState.agentStatuses = [
      makeStatus("grok", {
        label: "Grok Build",
        installed: false,
        authState: "missing",
        envKind: "windows",
      }),
    ];
    statusesState.wslAgentStatuses = [
      makeStatus("grok", {
        label: "Grok Build",
        version: "0.2.11",
        envKind: "wsl",
        envDistro: "Ubuntu",
      }),
    ];

    render(<SingleAgentSettings agentKind="grok" />);

    const windowsRow = envRow();
    expect(within(windowsRow).getByText("Not installed")).toBeInTheDocument();
    fireEvent.click(within(windowsRow).getByRole("button", { name: "Install" }));

    expect(runAgentInstallCommandMock).toHaveBeenCalledWith({
      label: "Grok Build",
      command: expect.any(Function),
      onCommandComplete: expect.any(Function),
      project: windowsProject,
    });
  });

  it("offers Muse's native PowerShell installer for a native Windows environment", () => {
    appState.projects = [
      makeProject({
        id: "windows-project",
        name: "Windows Project",
        location: { kind: "windows", path: "C:\\project" },
      }),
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
    statusesState.agentStatuses = [
      makeStatus("muse", {
        label: "Muse Code",
        installed: false,
        authState: "missing",
        envKind: "windows",
      }),
    ];
    statusesState.wslAgentStatuses = [
      makeStatus("muse", {
        label: "Muse Code",
        version: "1.0.2",
        envKind: "wsl",
        envDistro: "Ubuntu",
      }),
    ];

    render(<SingleAgentSettings agentKind="muse" />);

    const windowsRow = envRow();
    fireEvent.click(within(windowsRow).getByRole("button", { name: "Install" }));
    const installInput = runAgentInstallCommandMock.mock.calls[0]?.[0] as
      | { command: (project: Project) => string }
      | undefined;
    expect(installInput?.command(appState.projects[0]!)).toContain(
      "irm https://dev.meta.ai/install.ps1 | iex",
    );
  });

  it("shows a WSL install row when Grok is only installed on Windows", async () => {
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
    appState.projects = [
      makeProject({
        id: "windows-project",
        name: "Windows Project",
        location: { kind: "windows", path: "C:\\project" },
      }),
      wslProject,
    ];
    statusesState.agentStatuses = [
      makeStatus("grok", {
        label: "Grok Build",
        version: "0.2.14",
        envKind: "windows",
      }),
    ];
    statusesState.wslAgentStatuses = [
      makeStatus("grok", {
        label: "Grok Build",
        installed: false,
        authState: "missing",
        envKind: "wsl",
        envDistro: "Ubuntu",
      }),
    ];

    render(<SingleAgentSettings agentKind="grok" />);
    selectMachine("local/wsl:Ubuntu");

    const wslRow = envRow();
    expect(within(wslRow).getByText("Not installed")).toBeInTheDocument();
    fireEvent.click(within(wslRow).getByRole("button", { name: "Install" }));

    expect(runAgentInstallCommandMock).toHaveBeenCalledWith({
      label: "Grok Build",
      command: expect.any(Function),
      onCommandComplete: expect.any(Function),
      project: wslProject,
    });
  });

  it("keeps ACP auth preferred for non-Grok agents that also expose loginCommand", async () => {
    statusesState.agentStatuses = [
      makeStatus("acp-generic:sso-agent", {
        label: "SSO Agent",
        authState: "missing",
        loginCommand: "sso-agent login",
        authMethods: [{ id: "browser-login", name: "Browser login" }],
      }),
    ];

    render(<SingleAgentSettings agentKind="acp-generic:sso-agent" />);

    const row = envRow();
    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: /login/i }));
    });

    expect(authenticateAcpAgentMock).toHaveBeenCalledWith({
      agentKind: "acp-generic:sso-agent",
      methodId: "browser-login",
    });
    expect(runAgentLoginCommandMock).not.toHaveBeenCalled();
  });

  it("hides malformed ACP API key methods while keeping browser login available", async () => {
    statusesState.agentStatuses = [
      makeStatus("acp-generic:factory-droid", {
        label: "Factory Droid",
        authState: "missing",
        authMethods: [
          { id: "login", name: "Login" },
          {
            id: "factory-key",
            name: "Factory API Key",
            vars: [{ name: "FACTORY_API_KEY", label: "Factory API Key" }],
          } as never,
        ],
      }),
    ];

    render(<SingleAgentSettings agentKind="acp-generic:factory-droid" />);

    expect(screen.queryByLabelText("Factory API Key")).toBeNull();
    expect(screen.queryByRole("button", { name: "Factory API Key" })).toBeNull();
    const row = envRow();
    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: "Login" }));
    });

    expect(authenticateAcpAgentMock).toHaveBeenCalledWith({
      agentKind: "acp-generic:factory-droid",
      methodId: "login",
    });
  });

  it("shows auth controls when probe advertised methods but authState is still unknown", () => {
    statusesState.agentStatuses = [
      makeStatus("acp-generic:factory-droid", {
        label: "Factory Droid",
        authState: "unknown",
        authMethods: [
          { id: "login", name: "Login" },
          {
            id: "factory-key",
            name: "Factory API Key",
            vars: [{ name: "FACTORY_API_KEY", label: "Factory API Key" }],
          } as never,
        ],
      }),
    ];

    render(<SingleAgentSettings agentKind="acp-generic:factory-droid" />);

    expect(screen.queryByLabelText("Factory API Key")).toBeNull();
    expect(screen.queryByRole("button", { name: "Factory API Key" })).toBeNull();
    const row = envRow();
    expect(within(row).getByRole("button", { name: "Login" })).toBeInTheDocument();
  });

  it("does not request login when ACP session setup succeeded without proving auth", () => {
    statusesState.agentStatuses = [
      makeStatus("acp-generic:ready-agent", {
        label: "Ready Agent",
        authState: "unknown",
        acpSessionEstablished: true,
        authMethods: [{ id: "login", name: "Login" }],
      }),
    ];

    render(<SingleAgentSettings agentKind="acp-generic:ready-agent" />);

    const row = envRow();
    expect(within(row).queryByRole("button", { name: "Login" })).not.toBeInTheDocument();
    expect(screen.queryByText("Login required")).not.toBeInTheDocument();
  });

  it("keeps login required for an unready WSL env when native ACP setup succeeded", () => {
    statusesState.agentStatuses = [
      makeStatus("acp-generic:ready-agent", {
        label: "Ready Agent",
        authState: "unknown",
        acpSessionEstablished: true,
        authMethods: [{ id: "login", name: "Login" }],
        envKind: "windows",
      }),
    ];
    statusesState.wslAgentStatuses = [
      makeStatus("acp-generic:ready-agent", {
        label: "Ready Agent",
        authState: "unknown",
        authMethods: [{ id: "login", name: "Login" }],
        envKind: "wsl",
        envDistro: "Ubuntu",
      }),
    ];

    render(<SingleAgentSettings agentKind="acp-generic:ready-agent" />);

    expect(within(envRow()).queryByRole("button", { name: "Login" })).toBeNull();
    selectMachine("local/wsl:Ubuntu");
    expect(screen.getAllByText("Login required").length).toBeGreaterThan(0);
    expect(within(envRow()).getByRole("button", { name: "Login" })).toBeVisible();
  });

  it("offers logout (not re-login) for an authenticated ACP agent env", async () => {
    statusesState.agentStatuses = [
      makeStatus("acp-generic:sso-agent", {
        label: "SSO Agent",
        authState: "authenticated",
        authMethods: [{ id: "browser-login", name: "Browser login" }],
      }),
    ];

    render(<SingleAgentSettings agentKind="acp-generic:sso-agent" />);

    expect(screen.queryByRole("button", { name: /re-login/i })).toBeNull();
    const row = envRow();
    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: /logout/i }));
    });

    expect(logoutAcpAgentMock).toHaveBeenCalledWith({ agentKind: "acp-generic:sso-agent" });
  });

  it("runs ACP agent-owned auth in the selected WSL environment", async () => {
    statusesState.agentStatuses = [
      makeStatus("acp-generic:sso-agent", {
        label: "SSO Agent",
        authState: "missing",
        authMethods: [{ id: "browser-login", name: "Browser login" }],
        envKind: "windows",
      }),
    ];
    statusesState.wslAgentStatuses = [
      makeStatus("acp-generic:sso-agent", {
        label: "SSO Agent",
        authState: "missing",
        authMethods: [{ id: "browser-login", name: "Browser login" }],
        envKind: "wsl",
        envDistro: "Ubuntu",
      }),
    ];

    render(<SingleAgentSettings agentKind="acp-generic:sso-agent" />);
    selectMachine("local/wsl:Ubuntu");

    const row = envRow();
    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: /login/i }));
    });

    expect(authenticateAcpAgentMock).toHaveBeenCalledWith({
      agentKind: "acp-generic:sso-agent",
      methodId: "browser-login",
      envKind: "wsl",
      wslDistro: "Ubuntu",
    });
  });

  it("shows pending feedback while ACP agent-owned auth is running", async () => {
    let resolveAuth!: () => void;
    authenticateAcpAgentMock.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveAuth = resolve;
      }),
    );
    statusesState.wslAgentStatuses = [
      makeStatus("acp-generic:factory-droid", {
        label: "Factory Droid",
        authState: "missing",
        authMethods: [{ id: "login", name: "Login" }],
        envKind: "wsl",
        envDistro: "Ubuntu",
      }),
    ];

    render(<SingleAgentSettings agentKind="acp-generic:factory-droid" />);
    selectMachine("local/wsl:Ubuntu");

    const row = envRow();
    fireEvent.click(within(row).getByRole("button", { name: /login/i }));

    expect(screen.getByText(/Waiting for WSL · Ubuntu Login authentication/u)).toBeInTheDocument();

    resolveAuth();
    await waitFor(() => expect(refreshAgentStatusesMock).toHaveBeenCalled());
  });

  it("shows Windows login when WSL is signed in but Windows status omitted auth methods", () => {
    statusesState.agentStatuses = [
      makeStatus("acp-generic:factory-droid", {
        label: "Factory Droid",
        authState: "unknown",
        envKind: "windows",
      }),
    ];
    statusesState.wslAgentStatuses = [
      makeStatus("acp-generic:factory-droid", {
        label: "Factory Droid",
        authState: "authenticated",
        authMethods: [{ id: "login", name: "Login" }],
        envKind: "wsl",
        envDistro: "Ubuntu",
      }),
    ];

    render(<SingleAgentSettings agentKind="acp-generic:factory-droid" />);

    expect(screen.getAllByText("Login required").length).toBeGreaterThan(0);
    expect(screen.getByText(/Complete Login sign-in\./u)).toBeInTheDocument();
    const windowsRow = envRow();
    expect(within(windowsRow).getByRole("button", { name: /login/i })).toBeInTheDocument();
    expect(windowsRow).not.toHaveTextContent(/Local/);
  });

  it("labels the remaining WSL auth action when Windows is already signed in", async () => {
    statusesState.agentStatuses = [
      makeStatus("acp-generic:factory-droid", {
        label: "Factory Droid",
        authState: "authenticated",
        authMethods: [{ id: "login", name: "Login" }],
        envKind: "windows",
      }),
    ];
    statusesState.wslAgentStatuses = [
      makeStatus("acp-generic:factory-droid", {
        label: "Factory Droid",
        authState: "missing",
        authMethods: [{ id: "login", name: "Login" }],
        envKind: "wsl",
        envDistro: "Ubuntu",
      }),
    ];

    render(<SingleAgentSettings agentKind="acp-generic:factory-droid" />);

    // Each machine owns its env row: the local machine shows logout plus an
    // attention hint pointing at the WSL machine; switching reveals login.
    const windowsRow = envRow();
    expect(within(windowsRow).getByRole("button", { name: /logout/i })).toBeInTheDocument();
    expect(screen.getByText("Needs attention on WSL · Ubuntu")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Switch" }));
    const wslRow = envRow();
    expect(within(wslRow).getByRole("button", { name: /login/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /re-login/i })).toBeNull();
    expect(screen.getByText(/Complete Login sign-in\./u)).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(within(wslRow).getByRole("button", { name: /login/i }));
    });

    expect(authenticateAcpAgentMock).toHaveBeenCalledWith({
      agentKind: "acp-generic:factory-droid",
      methodId: "login",
      envKind: "wsl",
      wslDistro: "Ubuntu",
    });
  });

  it("logs out the selected authenticated ACP environment", async () => {
    let resolveLogout!: () => void;
    logoutAcpAgentMock.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveLogout = resolve;
      }),
    );
    statusesState.agentStatuses = [
      makeStatus("acp-generic:factory-droid", {
        label: "Factory Droid",
        authState: "authenticated",
        authMethods: [{ id: "login", name: "Login" }],
        envKind: "windows",
      }),
    ];
    statusesState.wslAgentStatuses = [
      makeStatus("acp-generic:factory-droid", {
        label: "Factory Droid",
        authState: "missing",
        authLogoutSupported: true,
        authMethods: [{ id: "login", name: "Login" }],
        envKind: "wsl",
        envDistro: "Ubuntu",
      }),
    ];

    render(<SingleAgentSettings agentKind="acp-generic:factory-droid" />);

    const windowsRow = envRow();
    fireEvent.click(within(windowsRow).getByRole("button", { name: /logout/i }));

    expect(screen.getByRole("status", { name: /logging out/i })).toBeInTheDocument();
    expect(logoutAcpAgentMock).toHaveBeenCalledWith({
      agentKind: "acp-generic:factory-droid",
      envKind: "windows",
    });
    resolveLogout();
    await waitFor(() => expect(refreshAgentStatusesMock).toHaveBeenCalled());
  });

  it("does not show native ACP logout when the agent did not advertise logout support", () => {
    statusesState.agentStatuses = [
      makeStatus("gemini", {
        label: "Gemini",
        authState: "authenticated",
        authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
        envKind: "windows",
      }),
    ];

    render(<SingleAgentSettings agentKind="gemini" />);

    expect(screen.queryByRole("button", { name: /logout/i })).toBeNull();
  });

  it("offers re-login for authenticated native ACP agents without logout support", async () => {
    statusesState.agentStatuses = [
      makeStatus("copilot", {
        label: "GitHub Copilot",
        authState: "authenticated",
        authMethods: [{ id: "github-copilot-login", name: "Copilot login" }],
        envKind: "windows",
      }),
    ];

    render(<SingleAgentSettings agentKind="copilot" />);

    const row = envRow();
    fireEvent.click(within(row).getByRole("button", { name: /re-login/i }));

    expect(authenticateAcpAgentMock).toHaveBeenCalledWith({
      agentKind: "copilot",
      methodId: "github-copilot-login",
      envKind: "windows",
    });
    await waitFor(() => expect(focusWindowMock).toHaveBeenCalled());
  });

  it("runs terminal re-login for authenticated native ACP terminal auth agents", () => {
    const windowsProject = makeProject({
      id: "windows-project",
      name: "Windows Project",
      location: { kind: "windows", path: "C:\\project" },
    });
    appState.projects = [windowsProject];
    runAgentLoginCommandMock.mockReturnValue(true);
    statusesState.agentStatuses = [
      makeStatus("copilot", {
        label: "GitHub Copilot",
        authState: "authenticated",
        loginCommand: "copilot login",
        authMethods: [
          {
            type: "terminal",
            id: "copilot-login",
            name: "Log in with Copilot CLI",
            args: ["login"],
          },
        ],
        envKind: "windows",
      }),
    ];

    render(<SingleAgentSettings agentKind="copilot" />);

    const row = envRow();
    fireEvent.click(within(row).getByRole("button", { name: /re-login/i }));

    expect(authenticateAcpAgentMock).not.toHaveBeenCalled();
    expect(runAgentLoginCommandMock).toHaveBeenCalledWith(
      expect.objectContaining({
        label: "GitHub Copilot",
        command: "copilot login",
        project: windowsProject,
      }),
    );
  });

  it("refreshes terminal authentication after the login console is manually closed", async () => {
    const windowsProject = makeProject({
      id: "windows-project",
      name: "Windows Project",
      location: { kind: "windows", path: "C:\\project" },
    });
    appState.projects = [windowsProject];
    runAgentLoginCommandMock.mockReturnValue(true);
    statusesState.agentStatuses = [
      makeStatus("qwen", {
        label: "Qwen Code",
        authState: "missing",
        loginCommand: "qwen -i /auth",
        authMethods: [
          {
            type: "terminal",
            id: "qwen-terminal-login",
            name: "Login",
          },
        ],
        envKind: "windows",
      }),
    ];

    render(<SingleAgentSettings agentKind="qwen" />);
    fireEvent.click(within(envRow()).getByRole("button", { name: /login/i }));
    const loginInput = runAgentLoginCommandMock.mock.calls[0]?.[0];

    await act(async () => {
      loginInput?.onCommandComplete?.(-1);
    });

    expect(refreshAgentStatusesMock).toHaveBeenCalledWith([], {
      agentKinds: ["qwen"],
      envs: [{ kind: "native" }],
    });
  });

  it("runs native ACP agent-owned auth in the selected environment", async () => {
    statusesState.agentStatuses = [
      makeStatus("gemini", {
        label: "Gemini",
        authState: "missing",
        authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
        envKind: "windows",
      }),
    ];

    render(<SingleAgentSettings agentKind="gemini" />);

    const row = envRow();
    fireEvent.click(within(row).getByRole("button", { name: /login/i }));

    expect(authenticateAcpAgentMock).toHaveBeenCalledWith({
      agentKind: "gemini",
      methodId: "oauth-personal",
      envKind: "windows",
    });
    await waitFor(() => expect(focusWindowMock).toHaveBeenCalled());
  });

  it("logs out native ACP agents only when ACP logout is advertised", async () => {
    statusesState.agentStatuses = [
      makeStatus("gemini", {
        label: "Gemini",
        authState: "authenticated",
        authLogoutSupported: true,
        authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
        envKind: "windows",
      }),
    ];

    render(<SingleAgentSettings agentKind="gemini" />);

    const row = envRow();
    fireEvent.click(within(row).getByRole("button", { name: /logout/i }));

    expect(logoutAcpAgentMock).toHaveBeenCalledWith({
      agentKind: "gemini",
      envKind: "windows",
    });
    await waitFor(() => expect(refreshAgentStatusesMock).toHaveBeenCalled());
  });

  it("checks the selected Grok installation without mixing native and WSL targets", async () => {
    await import("@/renderer/components/providers/grok");
    const platformSpy = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    const acp = (version: string) => ({
      acp: {
        presentationMode: "gui" as const,
        installed: true,
        version,
        authState: "authenticated" as const,
        authUsesProviderLogin: true,
        capabilities: baseCapabilities,
      },
    });
    statusesState.agentStatuses = [
      makeStatus("grok", {
        label: "Grok Build",
        version: "2.0.8",
        runtimeVariants: acp("2.0.8"),
        envKind: "windows",
        update: { builtIn: { binary: "grok", args: ["update"] } },
      }),
    ];
    statusesState.wslAgentStatuses = [
      makeStatus("grok", {
        label: "Grok Build",
        version: "1.0.98",
        runtimeVariants: acp("1.0.98"),
        envKind: "wsl",
        envDistro: "Ubuntu",
        update: { builtIn: { binary: "grok", args: ["update"] } },
      }),
    ];
    getLatestAgentVersionMock.mockImplementation(async ({ npmPackage, wslDistro }) =>
      npmPackage
        ? { version: "1.5.3", source: "npm" }
        : { version: wslDistro ? "1.0.100" : "2.0.9", source: "version-url" },
    );

    render(<SingleAgentSettings agentKind="grok" />);

    expect(
      await within(envRow()).findByRole("button", { name: /Update to v2\.0\.9/i }),
    ).toBeInTheDocument();
    selectMachine("local/wsl:Ubuntu");
    expect(within(envRow()).queryByRole("button", { name: /Update to v2\.0\.9/i })).toBeNull();
    fireEvent.click(await within(envRow()).findByRole("button", { name: /Update to v1\.0\.100/i }));
    expect(
      getLatestAgentVersionMock.mock.calls
        .map(([payload]) => payload)
        .filter((payload) => !payload.npmPackage),
    ).toEqual([{ agentKind: "grok" }, { agentKind: "grok", wslDistro: "Ubuntu" }]);
    await waitFor(() =>
      expect(updateAgentBinaryMock).toHaveBeenCalledWith({
        agentKind: "grok",
        envKind: "wsl",
        wslDistro: "Ubuntu",
      }),
    );
    platformSpy.mockRestore();
  });

  it("keeps Windows and WSL update loaders independent", async () => {
    const platformSpy = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    statusesState.agentStatuses = [
      makeStatus("claude", {
        label: "Claude Code",
        version: "1.0.0",
        envKind: "windows",
        update: { builtIn: { binary: "claude", args: ["update"] } },
      }),
    ];
    statusesState.wslAgentStatuses = [
      makeStatus("claude", {
        label: "Claude Code",
        version: "1.0.0",
        envKind: "wsl",
        envDistro: "Ubuntu",
        update: { builtIn: { binary: "claude", args: ["update"] } },
      }),
    ];
    getLatestAgentVersionMock.mockResolvedValue({
      version: "1.1.0",
      source: "npm",
    });
    let resolveWindowsUpdate!: (result: { ok: boolean }) => void;
    let resolveWslUpdate!: (result: { ok: boolean }) => void;
    const windowsUpdate = new Promise<{ ok: boolean }>((resolve) => {
      resolveWindowsUpdate = resolve;
    });
    const wslUpdate = new Promise<{ ok: boolean }>((resolve) => {
      resolveWslUpdate = resolve;
    });
    updateAgentBinaryMock.mockImplementation((payload) =>
      payload.envKind === "wsl" ? wslUpdate : windowsUpdate,
    );

    render(<SingleAgentSettings agentKind="claude" />);

    fireEvent.click(
      await within(envRow()).findByRole("button", {
        name: /Update to v1\.1\.0/i,
      }),
    );
    await waitFor(() =>
      expect(
        within(envRow()).getByRole("status", {
          name: "Updating Claude Code",
        }),
      ).toBeInTheDocument(),
    );

    selectMachine("local/wsl:Ubuntu");
    fireEvent.click(
      await within(envRow()).findByRole("button", {
        name: /Update to v1\.1\.0/i,
      }),
    );
    await waitFor(() =>
      expect(
        within(envRow()).getByRole("status", {
          name: "Updating Claude Code",
        }),
      ).toBeInTheDocument(),
    );

    resolveWslUpdate({ ok: false });
    await waitFor(() =>
      expect(
        within(envRow()).queryByRole("status", {
          name: "Updating Claude Code",
        }),
      ).toBeNull(),
    );

    // The Windows loader survives the machine switches independently.
    selectMachine("local");
    expect(
      within(envRow()).getByRole("status", {
        name: "Updating Claude Code",
      }),
    ).toBeInTheDocument();

    resolveWindowsUpdate({ ok: false });
    await waitFor(() =>
      expect(
        within(envRow()).queryByRole("status", {
          name: "Updating Claude Code",
        }),
      ).toBeNull(),
    );
    platformSpy.mockRestore();
  });

  it("reports the new version in the toast after a successful update", async () => {
    statusesState.agentStatuses = [
      makeStatus("claude", { label: "Claude Code", version: "1.0.0" }),
    ];
    getLatestAgentVersionMock.mockResolvedValueOnce({ version: "1.1.0", source: "npm" });
    refreshAgentStatusesMock.mockImplementation(async () => {
      statusesState.agentStatuses = [
        makeStatus("claude", { label: "Claude Code", version: "1.1.0" }),
      ];
      return { windows: statusesState.agentStatuses, wsl: [], fromCache: false };
    });

    render(<SingleAgentSettings agentKind="claude" />);
    const row = envRow();
    fireEvent.click(await within(row).findByRole("button", { name: /Update to v1\.1\.0/i }));

    await waitFor(() =>
      expect(toastMock.success).toHaveBeenCalledWith("Claude Code updated to v1.1.0."),
    );
  });

  it("reports up-to-date when the update command leaves the version unchanged", async () => {
    statusesState.agentStatuses = [
      makeStatus("claude", { label: "Claude Code", version: "1.0.0" }),
    ];
    getLatestAgentVersionMock.mockResolvedValueOnce({ version: "1.1.0", source: "npm" });

    render(<SingleAgentSettings agentKind="claude" />);
    const row = envRow();
    fireEvent.click(await within(row).findByRole("button", { name: /Update to v1\.1\.0/i }));

    await waitFor(() =>
      expect(toastMock.success).toHaveBeenCalledWith("Claude Code is already up to date."),
    );
  });

  it("shows an error toast when ACP agent-owned auth fails", async () => {
    authenticateAcpAgentMock.mockRejectedValueOnce(new Error("browser closed"));
    statusesState.agentStatuses = [
      makeStatus("acp-generic:sso-agent", {
        label: "SSO Agent",
        authState: "missing",
        authMethods: [{ id: "browser-login", name: "Browser login" }],
      }),
    ];

    render(<SingleAgentSettings agentKind="acp-generic:sso-agent" />);

    fireEvent.click(screen.getByRole("button", { name: /login/i }));

    await waitFor(() => expect(toastMock.danger).toHaveBeenCalledWith("browser closed"));
  });

  it("compares and updates a remote machine's agent on that machine's host", async () => {
    const remoteStatus = makeAntigravityStatus("1.2.0", "1.0.0");
    const updatedStatus = makeAntigravityStatus("1.3.0", "1.0.0");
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
          status: "online",
          projects: [],
          threads: [],
          agentStatuses: {
            windows: [remoteStatus],
            wsl: [],
            updatedAt: new Date(0).toISOString(),
          },
        },
      },
    });
    remoteClientMock.callRemoteProcedure.mockImplementation(async (procedure) => {
      if (procedure === "getLatestAgentVersion") return { version: "1.3.0", source: "npm" };
      if (procedure === "listAcpRegistry") return { version: "1.0.0", agents: [] };
      if (procedure === "updateAgentBinary") return { ok: true };
      throw new Error(`Unexpected procedure ${procedure}`);
    });
    remoteClientMock.agentStatuses.mockResolvedValue({
      windows: [updatedStatus],
      wsl: [],
      updatedAt: new Date(0).toISOString(),
    });

    render(<SingleAgentSettings agentKind="antigravity" />);
    selectMachine("remote:conn-1");

    const cliRow = envRow("CLI");
    // The floating machine picker already names the scope, so the page must not
    // repeat the machine or environment labels above/on the row.
    expect(screen.queryByText("On Studio")).toBeNull();
    expect(screen.queryByText("Local")).toBeNull();
    for (const row of document.querySelectorAll('[class*="group/env"]')) {
      expect(row).not.toHaveTextContent(/Local/);
    }
    expect(document.querySelectorAll('[class*="group/env"]')).toHaveLength(1);
    expect(within(cliRow).getByText("v1.2.0")).toBeInTheDocument();
    const update = await within(cliRow).findByRole("button", { name: /Update to v1\.3\.0/i });
    expect(
      screen.queryByText("Install and sign-in are not yet available on remote machines."),
    ).toBeNull();

    fireEvent.click(update);

    await waitFor(() =>
      expect(remoteClientMock.callRemoteProcedure).toHaveBeenCalledWith("updateAgentBinary", {
        agentKind: "antigravity",
        envKind: "windows",
      }),
    );
    expect(updateAgentBinaryMock).not.toHaveBeenCalled();
    expect(refreshAgentStatusesMock).not.toHaveBeenCalled();
    await waitFor(() => expect(remoteClientMock.agentStatuses).toHaveBeenCalled());
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith("Antigravity updated."));
    expect(remoteClientMock.agentStatuses).toHaveBeenCalledWith({ omitSlashCommands: true });
  });

  it.each([
    ["online", null],
    ["offline", null],
    ["online", "Ubuntu"],
  ] as const)("scopes remote refresh to one profile when %s in %s", async (status, distro) => {
    const kind = "acp-generic:work";
    const statuses = {
      windows: [makeStatus(kind)],
      wsl: distro ? [makeStatus(kind, { envKind: "wsl", envDistro: distro })] : [],
      updatedAt: new Date(0).toISOString(),
    };
    appState.projects = [
      makeProject({
        id: "local-wsl",
        name: "Local WSL",
        location: {
          kind: "wsl",
          distro: "Debian",
          linuxPath: "/project",
          uncPath: "\\\\wsl.localhost\\Debian\\project",
        },
      }),
    ];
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
      runtime: { "conn-1": { status, projects: [], threads: [], agentStatuses: statuses } },
    });
    remoteClientMock.callRemoteProcedure.mockImplementation(async (procedure) => {
      if (procedure === "refreshAgentStatuses")
        return { windows: statuses.windows, wsl: [], fromCache: false };
      if (procedure === "getLatestAgentVersion") return {};
      throw new Error(`Unexpected procedure ${procedure}`);
    });
    remoteClientMock.agentStatuses.mockResolvedValue(statuses);
    render(<SingleAgentSettings agentKind={kind} />);
    selectMachine(distro ? `remote:conn-1/wsl:${distro}` : "remote:conn-1");
    const refresh = screen.getByRole("button", { name: "Refresh agent" });
    expect(refresh).toHaveProperty("disabled", status === "offline");
    fireEvent.click(refresh);
    await waitFor(() =>
      expect(remoteClientMock.agentStatuses).toHaveBeenCalledTimes(status === "online" ? 1 : 0),
    );
    expect(
      remoteClientMock.callRemoteProcedure.mock.calls.filter(
        ([procedure]) => procedure === "refreshAgentStatuses",
      ),
    ).toEqual(
      status === "online"
        ? [
            [
              "refreshAgentStatuses",
              {
                wslDistros: distro ? [distro] : [],
                scope: {
                  agentKinds: [kind],
                  envs: [distro ? { kind: "wsl", distro } : { kind: "native" }],
                },
              },
            ],
          ]
        : [],
    );
    expect(refreshAgentStatusesMock).not.toHaveBeenCalled();
  });

  it("installs, detects, authenticates, and logs out agents on an online remote machine", async () => {
    const installedCodex = makeStatus("codex", {
      label: "Codex",
      installed: true,
      version: "0.140.0",
      envKind: "posix",
      authState: "missing",
      loginCommand: "codex login",
    });
    const uninstalledCodex = makeStatus("codex", {
      label: "Codex",
      installed: false,
      envKind: "posix",
    });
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
            windows: [uninstalledCodex],
            wsl: [],
            updatedAt: new Date(0).toISOString(),
          },
        },
      },
    });
    remoteClientMock.callRemoteProcedure.mockImplementation(async (procedure) => {
      if (procedure === "getLatestAgentVersion") return {};
      if (procedure === "refreshAgentStatuses") {
        return { windows: [installedCodex], wsl: [], fromCache: false };
      }
      throw new Error(`Unexpected procedure ${procedure}`);
    });
    remoteClientMock.agentStatuses.mockResolvedValue({
      windows: [installedCodex],
      wsl: [],
      updatedAt: new Date(1).toISOString(),
    });
    runAgentInstallCommandMock.mockReturnValue(true);
    runAgentLoginCommandMock.mockReturnValue(true);

    render(<SingleAgentSettings agentKind="codex" />);
    selectMachine("remote:conn-1");

    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    const installCall = runAgentInstallCommandMock.mock.calls.at(-1)?.[0];
    expect(installCall?.project?.remoteServerId).toBe("conn-1");
    expect(installCall?.project?.location).toEqual({
      kind: "posix",
      path: "~",
      remoteServerId: "conn-1",
    });
    await act(async () => installCall?.onCommandComplete?.(0));
    await waitFor(() =>
      expect(remoteClientMock.callRemoteProcedure).toHaveBeenCalledWith("refreshAgentStatuses", {
        wslDistros: [],
        scope: { agentKinds: ["codex"], envs: [{ kind: "native" }] },
      }),
    );

    // Once installed with missing auth, Login targets the remote machine's host.
    const loginButton = await screen.findByRole("button", { name: "Login" });
    fireEvent.click(loginButton);
    const loginCall = runAgentLoginCommandMock.mock.calls.at(-1)?.[0];
    expect(loginCall?.project?.remoteServerId).toBe("conn-1");
    expect(loginCall?.command).toBe("codex login");
  });

  it("supports remote ACP auth, env-var credentials, logout, and Detect on remote machines", async () => {
    const kind = "acp-generic:custom";
    const remoteAgent = makeStatus(kind, {
      label: "Custom ACP",
      installed: true,
      version: "1.0.0",
      envKind: "posix",
      authState: "missing",
      authMethods: [
        { id: "sso", name: "SSO" },
        {
          id: "api-key",
          name: "API Key",
          type: "env_var",
          vars: [{ name: "CUSTOM_KEY", label: "Custom Key" }],
        },
      ],
    });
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
            windows: [remoteAgent],
            wsl: [],
            updatedAt: new Date(0).toISOString(),
          },
        },
      },
    });
    let envSaved = false;
    remoteClientMock.callRemoteProcedure.mockImplementation(async (procedure, payload) => {
      if (procedure === "listAcpRegistry") return { version: "1.0.0", agents: [] };
      if (procedure === "authenticateAcpAgent") return undefined;
      if (procedure === "setAcpRegistryAgentAuth") {
        const env = (payload as { environment?: Record<string, string> }).environment ?? {};
        envSaved = Boolean(env.CUSTOM_KEY);
        return { installed: [] };
      }
      if (procedure === "refreshAgentStatuses") {
        return {
          windows: [
            envSaved ? { ...remoteAgent, authState: "authenticated" as const } : remoteAgent,
          ],
          wsl: [],
          fromCache: false,
        };
      }
      throw new Error(`Unexpected procedure ${procedure}`);
    });
    remoteClientMock.agentStatuses.mockImplementation(async () => ({
      windows: [envSaved ? { ...remoteAgent, authState: "authenticated" as const } : remoteAgent],
      wsl: [],
      updatedAt: new Date(envSaved ? 2 : 1).toISOString(),
    }));

    render(<SingleAgentSettings agentKind={kind} />);
    selectMachine("remote:conn-1");

    fireEvent.click(screen.getByRole("button", { name: "Login" }));
    await waitFor(() =>
      expect(remoteClientMock.callRemoteProcedure).toHaveBeenCalledWith("authenticateAcpAgent", {
        agentKind: kind,
        methodId: "sso",
        envKind: "posix",
      }),
    );
    expect(authenticateAcpAgentMock).not.toHaveBeenCalled();
    expect(focusWindowMock).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Custom Key"), { target: { value: "secret-123" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(remoteClientMock.callRemoteProcedure).toHaveBeenCalledWith("setAcpRegistryAgentAuth", {
        agentId: "custom",
        environment: { CUSTOM_KEY: "secret-123" },
      }),
    );
    expect(setAcpRegistryAgentAuthMock).not.toHaveBeenCalled();

    // Logout in the env-var credentials card clears the saved env vars on the remote host,
    // while Logout on the environment row invokes logoutAcpAgent.
    const logoutButtons = await screen.findAllByRole("button", { name: "Logout" });
    expect(logoutButtons).toHaveLength(2);
    fireEvent.click(logoutButtons[1]!);
    await waitFor(() =>
      expect(remoteClientMock.callRemoteProcedure).toHaveBeenCalledWith("setAcpRegistryAgentAuth", {
        agentId: "custom",
        environment: { CUSTOM_KEY: "" },
      }),
    );
    expect(setAcpRegistryAgentAuthMock).not.toHaveBeenCalled();

    remoteClientMock.callRemoteProcedure.mockImplementation(async (procedure) => {
      if (procedure === "listAcpRegistry") return { version: "1.0.0", agents: [] };
      if (procedure === "logoutAcpAgent") return undefined;
      if (procedure === "refreshAgentStatuses") {
        return {
          windows: [{ ...remoteAgent, authState: "authenticated" as const }],
          wsl: [],
          fromCache: false,
        };
      }
      throw new Error(`Unexpected procedure ${procedure}`);
    });
    fireEvent.click((await screen.findAllByRole("button", { name: "Logout" }))[0]!);
    await waitFor(() =>
      expect(remoteClientMock.callRemoteProcedure).toHaveBeenCalledWith("logoutAcpAgent", {
        agentKind: kind,
        envKind: "posix",
      }),
    );
    expect(logoutAcpAgentMock).not.toHaveBeenCalled();
  });

  it("runs Detect for Antigravity on an online remote machine without a registry install offer", async () => {
    // The Chat runtime ships inside the agy CLI, so a CLI-only detection
    // offers nothing to install — on any host. The machine-scoped Detect
    // action is unaffected.
    const cliOnlyStatus = makeAntigravityStatus("1.2.0", "1.0.0");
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
            windows: [cliOnlyStatus],
            wsl: [],
            updatedAt: new Date(0).toISOString(),
          },
        },
      },
    });
    remoteClientMock.callRemoteProcedure.mockImplementation(async (procedure) => {
      if (procedure === "listAcpRegistry") return { version: "1.0.0", agents: [] };
      if (procedure === "getLatestAgentVersion") return {};
      if (procedure === "refreshAgentStatuses") {
        return { windows: [cliOnlyStatus], wsl: [], fromCache: false };
      }
      throw new Error(`Unexpected procedure ${procedure}`);
    });
    remoteClientMock.agentStatuses.mockResolvedValue({
      windows: [makeAntigravityStatus("1.2.0", "1.0.0")],
      wsl: [],
      updatedAt: new Date(1).toISOString(),
    });

    render(<SingleAgentSettings agentKind="antigravity" />);
    selectMachine("remote:conn-1");

    // Exactly one row (the CLI's); no registry-artifact install exists anymore.
    expect(envRow("CLI")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Install ACP/i })).toBeNull();

    // Switching to an online remote WSL machine with no status yet enables Detect.
    useRemoteServersStore.setState({
      runtime: {
        "conn-1": {
          status: "online",
          projects: [],
          threads: [],
          agentStatuses: {
            windows: [cliOnlyStatus],
            wsl: [makeStatus("codex", { envKind: "wsl", envDistro: "Ubuntu" })],
            updatedAt: new Date(1).toISOString(),
          },
        },
      },
    });
    selectMachine("remote:conn-1/wsl:Ubuntu");
    fireEvent.click(await screen.findByRole("button", { name: "Detect agents on this machine" }));
    await waitFor(() =>
      expect(remoteClientMock.callRemoteProcedure).toHaveBeenCalledWith("refreshAgentStatuses", {
        wslDistros: ["Ubuntu"],
        scope: { agentKinds: ["antigravity"], envs: [{ kind: "wsl", distro: "Ubuntu" }] },
      }),
    );
    expect(refreshAgentStatusesMock).not.toHaveBeenCalled();
    expect(installAcpRegistryAgentMock).not.toHaveBeenCalled();
  });

  it("renders breadcrumb navigation and quick-switcher without prev/next buttons", () => {
    statusesState.agentStatuses = [
      makeStatus("claude", { label: "Claude Code", version: "2.1.347" }),
      makeStatus("claude:zai", { label: "Claude Z.AI", version: "2.1.347" }),
      makeStatus("codex", { label: "Codex", version: "0.177.4" }),
      makeStatus("qoder", { label: "Qoder", version: "1.1.113" }),
    ];
    sharedSettingsState.disabledAgents = ["qoder"];
    const onBackToAgents = vi.fn<() => void>();
    const onSelectAgent = vi.fn<(kind: string) => void>();

    render(
      <SingleAgentSettings
        agentKind="claude:zai"
        onBackToAgents={onBackToAgents}
        onSelectAgent={onSelectAgent}
      />,
    );

    const nav = screen.getByRole("navigation", { name: "Agent navigation" });
    expect(within(nav).getByRole("button", { name: "Agents" })).toBeInTheDocument();
    const claudeButtons = within(nav).getAllByRole("button", { name: "Claude Code" });
    expect(claudeButtons.length).toBeGreaterThanOrEqual(1);
    expect(within(nav).getByRole("button", { name: "Switch agent" })).toHaveTextContent("Z.AI");
    expect(within(nav).queryByRole("button", { name: /Previous|Next/i })).toBeNull();

    // Quick-switcher lists active agents and separated Disabled section.
    expect(within(nav).getByText("Disabled")).toBeInTheDocument();
    fireEvent.click(within(nav).getByRole("button", { name: "Codex" }));
    expect(onSelectAgent).toHaveBeenCalledWith("codex");

    // Clicking parent in profile breadcrumb navigates to parent provider.
    fireEvent.click(claudeButtons[0]!);
    expect(onSelectAgent).toHaveBeenCalledWith("claude");

    // Escape (outside inputs/dialogs) and "<- Agents" navigate back to Agents overview.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onBackToAgents).toHaveBeenCalledTimes(1);
    fireEvent.click(within(nav).getByRole("button", { name: "Agents" }));
    expect(onBackToAgents).toHaveBeenCalledTimes(2);
  });

  it("routes Escape to onBackToAgents without dismissing an outer overlay", () => {
    statusesState.agentStatuses = [
      makeStatus("claude", { label: "Claude Code", version: "2.1.347" }),
    ];
    const onBackToAgents = vi.fn<() => void>();
    const onClose = vi.fn<() => void>();
    const removeEscape = pushEscapeHandler(onClose);
    try {
      render(<SingleAgentSettings agentKind="claude" onBackToAgents={onBackToAgents} />);
      fireEvent.keyDown(window, { key: "Escape" });
      expect(onBackToAgents).toHaveBeenCalledTimes(1);
      expect(onClose).not.toHaveBeenCalled();

      // IME composition or focused input must not trigger back navigation, while an
      // empty settings sidebar search input still backs out.
      const regularInput = document.createElement("input");
      document.body.append(regularInput);
      regularInput.focus();
      fireEvent.keyDown(regularInput, { key: "Escape" });
      expect(onBackToAgents).toHaveBeenCalledTimes(1);

      fireEvent.keyDown(window, { key: "Escape", isComposing: true });
      expect(onBackToAgents).toHaveBeenCalledTimes(1);

      const searchScope = document.createElement("div");
      searchScope.setAttribute("data-poracode-find-scope", "settings");
      const emptySearchInput = document.createElement("input");
      searchScope.append(emptySearchInput);
      document.body.append(searchScope);
      emptySearchInput.focus();
      fireEvent.keyDown(emptySearchInput, { key: "Escape" });
      expect(onBackToAgents).toHaveBeenCalledTimes(2);

      regularInput.remove();
      searchScope.remove();
    } finally {
      removeEscape();
    }
  });
});
