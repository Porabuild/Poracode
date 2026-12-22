import {
  cloneElement,
  isValidElement,
  useState,
  type MouseEvent,
  type MouseEventHandler,
  type ReactNode,
} from "react";
import type { MessageDescriptor } from "@lingui/core";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ContextMenuEntry, ContextMenuProps } from "@/renderer/components/common";
import type {
  AcpRegistryListResult,
  AgentStatus,
  AgentStatusesResponse,
  InstalledAcpRegistryAgent,
  NpmPackageVersionQuery,
  Project,
} from "@/shared/contracts";
import { agentCapabilitySchema } from "@/shared/contracts";
import type { RemoteAgentStatuses } from "@/shared/remote/protocol";
import { RemoteClientError } from "@/shared/remote/clientErrors";
import type { RemoteServerRecord, RemoteServersState } from "@/renderer/state/remoteServers/types";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useMachineSelectionStore } from "@/renderer/state/machineSelectionStore";
import { useSettingsHostStore } from "@/renderer/state/settingsHostStore";
import { __resetBrowserBridgeForTest } from "@/renderer/state/remoteServers/browserBridge";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { pushEscapeHandler } from "@/renderer/components/layout/overlayEscapeStack";
import { reconcileAcpRegistryInstalls } from "@/renderer/state/reconcileAcpRegistryInstalls";
import { dynamicActivate } from "@/renderer/i18n/i18n";
import { msg } from "@/shared/messages";

const statusesState = {
  agentStatuses: [] as AgentStatus[],
  wslAgentStatuses: [] as AgentStatus[],
};

const settingsState = {
  disabledAgents: [] as string[],
  providerOrder: [] as string[],
  machineScopeModes: {
    providerOrder: "synced" as const,
    hiddenModels: "synced" as const,
    disabledAgents: "synced" as const,
  },
  machineSettings: {} as Record<string, { providerOrder?: string[] }>,
  setProviderOrder: vi.fn<(order: string[]) => void>(),
  setMachineScopeMode: vi.fn<(domain: string, mode: string) => void>(),
  setMachineProviderOrder: vi.fn<(machineId: string, order: string[]) => void>(),
  lockProviderOrderToMachine: vi.fn<(machineId: string) => void>(),
  setAgentDisabled: vi.fn<(kind: string, disabled: boolean) => void>(),
  acpRegistryInstalledAgents: {} as Record<string, InstalledAcpRegistryAgent>,
  syncAcpRegistryInstalledAgents:
    vi.fn<(installed: InstalledAcpRegistryAgent[], agentIds?: readonly string[]) => void>(),
};

const appState = { projects: [] as Project[] };
const session = { remote: false };

const bridge = {
  getLatestAgentVersion:
    vi.fn<
      (payload: {
        agentKind: string;
        npmPackage?: NpmPackageVersionQuery;
      }) => Promise<{ source: string; version?: string }>
    >(),
  updateAgentBinary: vi.fn<
    (payload: { agentKind: string; envKind: string; wslDistro?: string }) => Promise<{
      ok: boolean;
      output?: string;
    }>
  >(),
  updateAcpRegistryAgent:
    vi.fn<(payload: { agentId: string }) => Promise<{ installed: InstalledAcpRegistryAgent[] }>>(),
  refreshAgentStatuses: vi.fn<(...args: unknown[]) => Promise<AgentStatusesResponse>>(),
  listAcpRegistry: vi.fn<() => Promise<AcpRegistryListResult>>(),
};

const toastMock = vi.hoisted(() => ({
  success: vi.fn<(message: string) => void>(),
  danger: vi.fn<(message: string) => void>(),
}));

const remoteCalls = {
  callRemoteProcedure: vi.fn<(procedure: string, payload: unknown) => Promise<unknown>>(),
  agentStatuses: vi.fn<() => Promise<RemoteAgentStatuses>>(),
  agentSlashCommands: vi.fn<(kind: string) => Promise<{ kind: string; commands: never[] }>>(),
};
const remoteWithClientCalls: string[] = [];
const connectionProcedures = new Map<
  string,
  (procedure: string, payload: unknown) => Promise<unknown>
>();
const remoteClient = {
  endpoint: "https://conn-1.test",
  callRemoteProcedure: remoteCalls.callRemoteProcedure,
  agentStatuses: remoteCalls.agentStatuses,
  agentSlashCommands: remoteCalls.agentSlashCommands,
};
const remoteWithClient: RemoteServersState["withClient"] = async (desktopId, invoke) => {
  remoteWithClientCalls.push(desktopId);
  const callRemoteProcedure = connectionProcedures.get(desktopId);
  return invoke(
    (callRemoteProcedure ? { ...remoteClient, callRemoteProcedure } : remoteClient) as never,
  );
};

const REMOTE_MACHINE_ID = "remote:conn-1";
const REMOTE_SERVERS: RemoteServerRecord[] = [
  {
    desktopId: "conn-1",
    connectionId: "conn-1",
    label: "Studio",
    endpoint: "https://conn-1.test",
    accessToken: "fixture",
    scopes: ["session:read", "session:operate"],
  },
];

function remoteStatuses(version = "1.2.0"): RemoteAgentStatuses {
  return {
    windows: [makeStatus({ kind: "claude", label: "Claude Code", version, envKind: "posix" })],
    wsl: [],
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function selectRemoteMachine(statuses: RemoteAgentStatuses): void {
  useRemoteServersStore.setState({
    servers: REMOTE_SERVERS,
    runtime: {
      "conn-1": { status: "online", projects: [], threads: [], agentStatuses: statuses },
    },
    withClient: remoteWithClient,
  });
  useMachineSelectionStore.setState({ selectedMachineId: REMOTE_MACHINE_ID });
}

/** A remote client whose bridge host is `desktopId`, so its local entries point there. */
function selectBridgeHost(desktopId: string, statuses: RemoteAgentStatuses): void {
  useRemoteServersStore.setState({
    servers: [
      {
        desktopId,
        connectionId: desktopId,
        label: `Bridge ${desktopId}`,
        endpoint: `https://${desktopId}.test`,
        accessToken: "fixture",
        scopes: ["session:read", "session:operate"],
      },
    ],
    runtime: {
      [desktopId]: { status: "online", projects: [], threads: [], agentStatuses: statuses },
    },
    withClient: remoteWithClient,
  });
  useSettingsHostStore.getState().choose(desktopId);
}

vi.mock("@/renderer/state/agentStatusesStore", () => ({
  useAgentStatusesStore: (selector: (state: typeof statusesState) => unknown) =>
    selector(statusesState),
  isDetectingAgentsForLocation: () => false,
}));

vi.mock("@/renderer/state/sharedSettingsStore", () => ({
  useSharedSettings: Object.assign(
    (selector: (state: typeof settingsState) => unknown) => selector(settingsState),
    { getState: () => settingsState },
  ),
}));

vi.mock("@/renderer/state/appStore", () => ({
  useAppStore: Object.assign(
    (selector: (state: typeof appState) => unknown) => selector(appState),
    {
      getState: () => appState,
    },
  ),
}));

vi.mock("@/renderer/bridge", () => ({
  isRemoteSession: () => session.remote,
  readBridge: () => bridge,
}));

const runAgentInstallCommand = vi.hoisted(() =>
  vi.fn<
    (input: {
      command: string;
      project: Project;
      onCommandComplete: (exitCode: number) => void;
    }) => boolean
  >(),
);

vi.mock("@/renderer/actions/agentLoginActions", () => ({ runAgentInstallCommand }));

vi.mock("@/renderer/state/remoteServersStore", async () => {
  const { create } = await import("zustand");
  return {
    useRemoteServersStore: create(() => ({
      servers: [],
      runtime: {},
      withClient: vi.fn<RemoteServersState["withClient"]>(),
    })),
  };
});

vi.mock("@heroui/react", () => ({
  toast: toastMock,
  Button: (props: {
    children?: ReactNode;
    "aria-label"?: string;
    "aria-disabled"?: boolean;
    isPending?: boolean;
    isDisabled?: boolean;
    onPress?: () => void;
  }) => (
    <button
      type="button"
      aria-label={props["aria-label"]}
      aria-disabled={props["aria-disabled"]}
      disabled={props.isDisabled}
      onClick={props.onPress}
    >
      {props.children}
    </button>
  ),
}));

vi.mock("@dnd-kit/react", () => ({
  DragDropProvider: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  PointerSensor: { configure: () => ({}) },
  KeyboardSensor: { configure: () => ({}) },
}));

vi.mock("@dnd-kit/react/sortable", () => ({
  isSortable: () => false,
  useSortable: () => ({ ref: () => {}, handleRef: () => {}, isDragging: false }),
}));

vi.mock("@/renderer/components/common", () => {
  function ContextMenu({ items, onAction, children }: ContextMenuProps) {
    const [open, setOpen] = useState(false);
    const openMenu = (event: MouseEvent) => {
      event.preventDefault();
      setOpen(true);
    };
    const trigger = isValidElement<{ onContextMenu?: MouseEventHandler }>(children) ? (
      cloneElement(children, {
        onContextMenu: (event) => {
          children.props.onContextMenu?.(event);
          if (!event.defaultPrevented) openMenu(event);
        },
      })
    ) : (
      <div onContextMenu={openMenu}>{children}</div>
    );
    const flatItems = items.filter(
      (entry): entry is Exclude<ContextMenuEntry, { type: "separator" | "submenu" }> =>
        !("type" in entry),
    );

    return (
      <>
        {trigger}
        {open ? (
          <div role="menu">
            {flatItems.map((item) => (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                disabled={item.isDisabled}
                onClick={() => {
                  setOpen(false);
                  onAction(item.id);
                }}
              >
                {item.label}
              </button>
            ))}
          </div>
        ) : null}
      </>
    );
  }

  return {
    ContextMenu,
    PixelLoader: () => <span data-testid="loader" role="img" aria-label="Loading" />,
    ToggleSwitch: (props: { "aria-label"?: string; isSelected?: boolean }) => (
      <input type="checkbox" aria-label={props["aria-label"]} checked={props.isSelected} readOnly />
    ),
  };
});

vi.mock("@/renderer/components/providers/ProviderIcon", () => ({
  ProviderIcon: (props: { fallbackLabel?: string }) => <span>{props.fallbackLabel}</span>,
  registerProviderIcon: () => undefined,
}));

import { registerCombinedRuntimeUpdates } from "@/renderer/components/providers/providerComposer";
import "@/renderer/components/providers/grok";
import { reserveCursorSdkPackage } from "@/renderer/components/providers/cursor/sdkPackageOperation";
import { resetAcpRegistryListingCache } from "@/renderer/components/providers/useCombinedProviderRuntimeUpdates";
import { resetProviderUpdateQueueStore } from "@/renderer/components/providers/settings/providerUpdateQueueStore";
import { ModelOrderSection as ModelOrderSectionView } from "./ModelOrderSection";

function ModelOrderSection() {
  return <ModelOrderSectionView onOpenAgentSettings={() => undefined} />;
}

/** Lingui descriptors without the macro, so extraction never sees test-only ids. */
function runtimeLabel(id: string): MessageDescriptor {
  return { id };
}

function ledgerLines(ledger: HTMLElement): string[] {
  return Array.from(ledger.children).map((line) =>
    Array.from(line.children)
      .map((segment) => segment.textContent ?? "")
      .join(" "),
  );
}

async function findRuntimeLedger(lines: string[]): Promise<HTMLElement> {
  const ledger = await screen.findByTitle(lines.join(" · "));
  expect(ledgerLines(ledger)).toEqual(lines);
  return ledger;
}

function makeStatus(overrides: Partial<AgentStatus> & { kind: string }): AgentStatus {
  return {
    label: overrides.kind,
    installed: true,
    envKind: "posix",
    capabilities: {},
    ...overrides,
  } as AgentStatus;
}

function cursorWorkStatus(version = "1.4.0", installationSource = "global-inferred"): AgentStatus {
  const capabilities = agentCapabilitySchema.parse({});
  return makeStatus({
    kind: "grok:work",
    label: "Grok Build Work",
    version,
    envKind: "windows",
    authState: "authenticated",
    capabilities,
    runtimeVariants: {
      sdk: {
        presentationMode: "gui",
        installed: true,
        version,
        installationSource,
        authState: "authenticated",
        authUsesProviderLogin: false,
        capabilities,
      },
    },
  });
}

describe("ModelOrderSection provider updates", () => {
  beforeEach(() => {
    resetAcpRegistryListingCache();
    resetProviderUpdateQueueStore();
    registerCombinedRuntimeUpdates("multi-runtime", ({ agentStatus }) => [
      {
        id: "cli",
        label: runtimeLabel("CLI"),
        installed: agentStatus.runtimeVariants?.cli?.installed === true,
        ...(agentStatus.runtimeVariants?.cli?.version
          ? { installedVersion: agentStatus.runtimeVariants.cli.version }
          : {}),
        channel: { kind: "agent-binary" },
      },
      {
        id: "acp",
        label: runtimeLabel("ACP"),
        installed: agentStatus.runtimeVariants?.acp?.installed === true,
        ...(agentStatus.runtimeVariants?.acp?.version
          ? { installedVersion: agentStatus.runtimeVariants.acp.version }
          : {}),
        channel: { kind: "acp-registry", agentId: "runtime-acp" },
      },
    ]);
    session.remote = false;
    statusesState.agentStatuses = [];
    statusesState.wslAgentStatuses = [];
    settingsState.disabledAgents = [];
    settingsState.providerOrder = [];
    settingsState.acpRegistryInstalledAgents = {};
    settingsState.syncAcpRegistryInstalledAgents.mockReset();
    toastMock.success.mockReset();
    toastMock.danger.mockReset();
    bridge.getLatestAgentVersion.mockReset().mockResolvedValue({ source: "unknown" });
    bridge.updateAgentBinary.mockReset().mockResolvedValue({ ok: true });
    bridge.updateAcpRegistryAgent.mockReset().mockResolvedValue({ installed: [] });
    bridge.refreshAgentStatuses
      .mockReset()
      .mockResolvedValue({ windows: [], wsl: [] } as unknown as AgentStatusesResponse);
    bridge.listAcpRegistry.mockReset().mockResolvedValue({ version: "1", agents: [] });
    runAgentInstallCommand.mockReset().mockImplementation(({ onCommandComplete }) => {
      onCommandComplete(0);
      return true;
    });
    remoteCalls.callRemoteProcedure.mockReset();
    remoteCalls.agentStatuses.mockReset().mockResolvedValue(remoteStatuses());
    remoteCalls.agentSlashCommands.mockReset();
    remoteWithClientCalls.length = 0;
    connectionProcedures.clear();
    useRemoteServersStore.setState({ servers: [], runtime: {}, withClient: remoteWithClient });
    useMachineSelectionStore.setState({ selectedMachineId: "local" });
    useSettingsHostStore.setState({ desktopId: null });
    __resetBrowserBridgeForTest();
  });

  it("shows the installed version of every provider", async () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "claude", label: "Claude Code", version: "1.2.3" }),
      makeStatus({ kind: "codex", label: "Codex" }),
    ];

    render(<ModelOrderSection />);

    expect(await screen.findByText("v1.2.3")).toBeTruthy();
    expect(screen.getByText("—")).toBeTruthy();
  });

  it("keeps fixed header and row heights when update controls appear", async () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "claude", label: "Claude Code", version: "1.2.3" }),
    ];
    let resolveLatest!: (value: { source: string; version?: string }) => void;
    bridge.getLatestAgentVersion.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLatest = resolve;
        }),
    );

    render(<ModelOrderSection />);

    const header = screen.getByText("Providers").parentElement;
    const row = screen.getByRole("button", { name: "Claude Code" }).closest(".content-surface-row");
    if (!header || !row) throw new Error("provider header or row missing");
    expect(header).toHaveClass("min-h-6", "items-center");
    expect(row).toHaveClass("min-h-9", "shrink-0", "items-center");

    await act(async () => {
      resolveLatest({ source: "npm", version: "1.3.0" });
    });
    expect(
      await screen.findByRole("button", { name: "Update Claude Code to v1.3.0" }),
    ).toBeTruthy();
    expect(screen.getByText("Providers").parentElement).toHaveClass("min-h-6", "items-center");
    expect(
      screen.getByRole("button", { name: "Claude Code" }).closest(".content-surface-row"),
    ).toHaveClass("min-h-9", "shrink-0", "items-center");
  });

  it("distinguishes profiles with the same name by provider", () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "grok:work", label: "Work" }),
      makeStatus({ kind: "claude:work", label: "Work" }),
    ];
    render(<ModelOrderSection />);

    expect(screen.getByRole("button", { name: "Grok Build Work" })).toHaveTextContent(
      "Grok Build Work",
    );
    expect(screen.getByRole("button", { name: "Claude Code Work" })).toHaveTextContent(
      "Claude Code Work",
    );
  });

  it("opens the selected machine's provider profile by clicking its row button without nested buttons", () => {
    const profile = cursorWorkStatus();
    selectRemoteMachine({ ...remoteStatuses(), windows: [profile] });
    const onOpenAgentSettings = vi.fn<(kind: string) => void>();
    render(<ModelOrderSectionView onOpenAgentSettings={onOpenAgentSettings} />);

    expect(screen.queryByRole("button", { name: /^Reorder /u })).toBeNull();

    const rowButton = screen.getByRole("button", { name: "Grok Build Work" });
    expect(rowButton.querySelector("button")).toBeNull();
    expect(rowButton.closest(".content-surface-row")).not.toBeNull();
    fireEvent.click(rowButton);
    expect(onOpenAgentSettings).toHaveBeenCalledExactlyOnceWith("grok:work");
    expect(useMachineSelectionStore.getState().selectedMachineId).toBe(REMOTE_MACHINE_ID);
  });

  it("opens row actions on right click without rendering a more-actions button", async () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "claude", label: "Claude Code", version: "1.2.3" }),
      makeStatus({ kind: "codex", label: "Codex", version: "0.177.4" }),
      makeStatus({ kind: "qoder", label: "Qoder", version: "1.1.113" }),
    ];
    Object.assign(settingsState, { disabledAgents: ["qoder"] });
    settingsState.setProviderOrder.mockClear();
    settingsState.setAgentDisabled.mockClear();

    try {
      render(<ModelOrderSection />);
      expect(screen.queryByRole("button", { name: /^Actions for /u })).toBeNull();

      const codexRow = screen
        .getByRole("button", { name: "Codex" })
        .closest<HTMLElement>(".content-surface-row");
      expect(codexRow).not.toBeNull();
      fireEvent.contextMenu(codexRow!);

      const activeMenu = screen.getByRole("menu");
      expect(within(activeMenu).getByRole("menuitem", { name: "Move to top" })).toBeInTheDocument();
      expect(within(activeMenu).getByRole("menuitem", { name: "Disable" })).toBeInTheDocument();
      fireEvent.click(within(activeMenu).getByRole("menuitem", { name: "Move to top" }));
      expect(settingsState.setProviderOrder).toHaveBeenCalledWith(["codex", "claude", "qoder"]);

      fireEvent.contextMenu(codexRow!);
      fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Disable" }));
      await waitFor(() =>
        expect(settingsState.setAgentDisabled).toHaveBeenCalledWith("codex", true),
      );

      const qoderRow = screen
        .getByRole("button", { name: "Qoder" })
        .closest<HTMLElement>(".content-surface-row");
      expect(qoderRow).not.toBeNull();
      fireEvent.contextMenu(qoderRow!);
      const disabledMenu = screen.getByRole("menu");
      fireEvent.click(within(disabledMenu).getByRole("menuitem", { name: "Enable" }));
      await waitFor(() =>
        expect(settingsState.setAgentDisabled).toHaveBeenCalledWith("qoder", false),
      );
    } finally {
      Object.assign(settingsState, { disabledAgents: [] });
    }
  });

  it("shows Checking for updates while probes are pending and clears when settled", async () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "claude", label: "Claude Code", version: "1.2.3" }),
    ];
    let resolveLatest!: (value: { source: string; version?: string }) => void;
    bridge.getLatestAgentVersion.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLatest = resolve;
        }),
    );

    render(<ModelOrderSection />);
    expect(screen.getByText("Checking for updates…")).toBeInTheDocument();

    await act(async () => {
      resolveLatest({ source: "npm", version: "1.3.0" });
    });
    await waitFor(() => expect(screen.queryByText("Checking for updates…")).toBeNull());
    expect(
      await screen.findByRole("button", { name: "Update Claude Code to v1.3.0" }),
    ).toBeTruthy();
  });

  it("isolates Update all per environment when switching machines", async () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "claude", label: "Claude Code", version: "1.2.3", envKind: "windows" }),
    ];
    statusesState.wslAgentStatuses = [
      makeStatus({
        kind: "claude",
        label: "Claude Code",
        version: "1.1.0",
        envKind: "wsl",
        envDistro: "Ubuntu",
      }),
    ];
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "1.3.0" });
    let resolveWindowsUpdate!: (value: { ok: boolean }) => void;
    let resolveWslUpdate!: (value: { ok: boolean }) => void;
    bridge.updateAgentBinary.mockImplementation(
      ({ envKind }) =>
        new Promise((resolve) => {
          if (envKind === "windows") resolveWindowsUpdate = resolve;
          else resolveWslUpdate = resolve;
        }),
    );

    const view = render(<ModelOrderSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Update all (1)" }));
    expect(screen.getByText("Updating (0/1)")).toBeInTheDocument();

    act(() => useMachineSelectionStore.setState({ selectedMachineId: "local/wsl:Ubuntu" }));
    view.rerender(<ModelOrderSection />);

    // Switching to WSL Ubuntu allows independent Update all while Windows is updating.
    expect(screen.queryByText("Updating (0/1)")).toBeNull();
    const wslUpdateAll = await screen.findByRole("button", { name: "Update all (1)" });
    expect(wslUpdateAll).not.toHaveAttribute("aria-disabled", "true");
    fireEvent.click(wslUpdateAll);
    expect(screen.getByText("Updating (0/1)")).toBeInTheDocument();
    expect(bridge.updateAgentBinary).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveWindowsUpdate({ ok: true });
      resolveWslUpdate({ ok: true });
    });
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledTimes(2));
  });

  it("separates disabled providers with a one-click Enable button and keeps rows unfiltered by status", async () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "claude", label: "Claude Code", version: "1.2.3" }),
      makeStatus({
        kind: "gemini",
        label: "Gemini",
        version: "0.73.0",
        authState: "missing",
      }),
      makeStatus({ kind: "qoder", label: "Qoder", version: "1.1.113" }),
    ];
    Object.assign(settingsState, { disabledAgents: ["qoder"] });
    bridge.getLatestAgentVersion.mockImplementation(async ({ agentKind }) =>
      agentKind === "claude" ? { source: "npm", version: "1.3.0" } : { source: "unknown" },
    );

    try {
      render(<ModelOrderSection />);
      expect(await screen.findByText("Disabled (1)")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Enable Qoder" })).toBeInTheDocument();
      expect(await screen.findByRole("button", { name: "Update all (1)" })).toBeInTheDocument();
      expect(screen.getByText("Login")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Updates 1" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Login 1" })).toBeNull();
    } finally {
      Object.assign(settingsState, { disabledAgents: [] });
    }
  });

  it("clears the filter on Escape before dismissing an outer overlay", () => {
    statusesState.agentStatuses = ["claude", "codex", "gemini", "opencode", "qoder", "pi"].map(
      (kind) => makeStatus({ kind, label: kind.toUpperCase(), version: "1.0.0" }),
    );
    const onClose = vi.fn<() => void>();
    const removeEscape = pushEscapeHandler(onClose);
    try {
      render(<ModelOrderSection />);
      const filterInput = screen.getByRole("searchbox", { name: "Filter providers" });
      fireEvent.change(filterInput, { target: { value: "claude" } });
      expect(filterInput).toHaveValue("claude");

      fireEvent.keyDown(filterInput, { key: "Escape" });
      expect(filterInput).toHaveValue("");
      expect(onClose).not.toHaveBeenCalled();

      fireEvent.keyDown(filterInput, { key: "Escape" });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      removeEscape();
    }
  });

  it("excludes disabled providers from version probing and Update all", async () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "claude", label: "Claude Code", version: "1.2.3" }),
      makeStatus({ kind: "qoder", label: "Qoder", version: "1.1.113" }),
    ];
    Object.assign(settingsState, { disabledAgents: ["qoder"] });
    bridge.getLatestAgentVersion.mockImplementation(async ({ agentKind }) =>
      agentKind === "claude"
        ? { source: "npm", version: "1.3.0" }
        : { source: "npm", version: "2.0.0" },
    );
    bridge.updateAgentBinary.mockResolvedValue({ ok: true });

    try {
      render(<ModelOrderSection />);
      expect(await screen.findByRole("button", { name: "Update all (1)" })).toBeInTheDocument();
      expect(screen.getByText("v1.1.113")).toBeInTheDocument();
      expect(bridge.getLatestAgentVersion).toHaveBeenCalledTimes(1);
      expect(bridge.getLatestAgentVersion).toHaveBeenCalledWith({ agentKind: "claude" });

      fireEvent.click(screen.getByRole("button", { name: "Update all (1)" }));
      await waitFor(() => expect(toastMock.success).toHaveBeenCalledTimes(1));
      expect(bridge.updateAgentBinary).toHaveBeenCalledTimes(1);
      expect(bridge.updateAgentBinary).toHaveBeenCalledWith(
        expect.objectContaining({ agentKind: "claude" }),
      );
    } finally {
      Object.assign(settingsState, { disabledAgents: [] });
    }
  });

  it("offers and verifies the Grok Build Work SDK update on Windows without a project", async () => {
    statusesState.agentStatuses = [cursorWorkStatus()];
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "1.4.1" });
    bridge.refreshAgentStatuses.mockResolvedValue({
      windows: [cursorWorkStatus("1.4.1")],
      wsl: [],
      fromCache: false,
    });
    render(<ModelOrderSection />);

    expect(await screen.findByText("v1.4.0")).toBeVisible();
    expect(bridge.getLatestAgentVersion.mock.calls).toEqual([
      [
        {
          agentKind: "grok:work",
          npmPackage: { name: "@cursor/sdk", minVersion: "1.0.38", maxExclusiveMajor: 2 },
        },
      ],
    ]);
    fireEvent.click(
      await screen.findByRole("button", { name: "Update Grok Build Work to v1.4.1" }),
    );

    await screen.findByText("v1.4.1");
    expect(runAgentInstallCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.stringContaining("npm install -g '@cursor/sdk@1.4.1'"),
        project: expect.objectContaining({ location: { kind: "windows", path: "." } }),
      }),
    );
    expect(bridge.refreshAgentStatuses).toHaveBeenCalledWith([], {
      agentKinds: ["grok:work"],
      envs: [{ kind: "native" }],
    });
    expect(bridge.updateAgentBinary).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Update Grok Build Work to v1.4.1" })).toBeNull();
  });

  it("keeps offering the SDK update if the package remains on the old version", async () => {
    const status = cursorWorkStatus();
    statusesState.agentStatuses = [status];
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "1.4.1" });
    bridge.refreshAgentStatuses.mockResolvedValue({ windows: [status], wsl: [], fromCache: false });
    render(<ModelOrderSection />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Update Grok Build Work to v1.4.1" }),
    );

    await waitFor(() =>
      expect(toastMock.danger).toHaveBeenCalledWith("Unable to update Grok Build SDK."),
    );
    expect(screen.getByRole("button", { name: "Update Grok Build Work to v1.4.1" })).toBeEnabled();
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it("leaves an SDK operation started on another screen running", async () => {
    const status = cursorWorkStatus();
    statusesState.agentStatuses = [status];
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "1.4.1" });
    const release = reserveCursorSdkPackage(status);
    expect(release).toBeDefined();
    try {
      render(<ModelOrderSection />);
      fireEvent.click(
        await screen.findByRole("button", { name: "Update Grok Build Work to v1.4.1" }),
      );
      await waitFor(() =>
        expect(toastMock.danger).toHaveBeenCalledWith("Unable to update Grok Build SDK."),
      );
      expect(runAgentInstallCommand).not.toHaveBeenCalled();
      expect(reserveCursorSdkPackage(status, "local")).toBeUndefined();
    } finally {
      release?.();
    }
  });

  it("does not offer an update to retired Cursor CLI inventory", () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "cursor", label: "Cursor", version: "2026.11.10-abcdef" }),
      cursorWorkStatus("1.4.0", "project"),
    ];
    render(<ModelOrderSection />);

    expect(screen.getByText("v1.4.0")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Cursor" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Update /u })).toBeNull();
    expect(bridge.getLatestAgentVersion).not.toHaveBeenCalled();
  });

  it("updates the package shared by Grok Build and its Work profile only once during Update all", async () => {
    const sdk = cursorWorkStatus();
    const cursor = makeStatus({
      ...sdk,
      kind: "grok",
      label: "Grok Build",
      version: "2026.11.13-eacade1",
      runtimeVariants: {
        ...sdk.runtimeVariants,
        acp: {
          presentationMode: "gui",
          installed: true,
          version: "2026.11.13-eacade1",
          authState: "authenticated",
          authUsesProviderLogin: true,
          capabilities: sdk.capabilities,
        },
      },
    });
    statusesState.agentStatuses = [cursor, sdk];
    bridge.getLatestAgentVersion.mockImplementation(async ({ npmPackage }) =>
      npmPackage
        ? { source: "npm", version: "1.4.1" }
        : { source: "unknown", version: cursor.version! },
    );
    bridge.refreshAgentStatuses.mockResolvedValue({
      windows: [
        {
          ...cursor,
          runtimeVariants: {
            ...cursor.runtimeVariants,
            ...cursorWorkStatus("1.4.1").runtimeVariants,
          },
        },
        cursorWorkStatus("1.4.1"),
      ],
      wsl: [],
      fromCache: false,
    });
    render(<ModelOrderSection />);

    fireEvent.click(await screen.findByRole("button", { name: "Update all (2)" }));

    expect(await screen.findAllByText("v1.4.1")).toHaveLength(2);
    expect(runAgentInstallCommand).toHaveBeenCalledOnce();
    expect(bridge.updateAgentBinary).not.toHaveBeenCalled();
    expect(bridge.refreshAgentStatuses).toHaveBeenCalledExactlyOnceWith([], {
      agentKinds: expect.arrayContaining(["grok", "grok:work"]),
      envs: [{ kind: "native" }],
    });
    expect(toastMock.danger).not.toHaveBeenCalled();
  });

  it("runs a paired host's SDK update in the selected WSL distro and verifies on that host", async () => {
    const inWsl = (version: string): AgentStatus => ({
      ...cursorWorkStatus(version, "global-pnpm"),
      envKind: "wsl",
      envDistro: "Ubuntu",
    });
    const statuses = { ...remoteStatuses(), windows: [], wsl: [inWsl("1.4.0")] };
    selectRemoteMachine(statuses);
    useMachineSelectionStore.setState({ selectedMachineId: `${REMOTE_MACHINE_ID}/wsl:Ubuntu` });
    remoteCalls.callRemoteProcedure.mockImplementation(async (procedure) => {
      if (procedure === "getLatestAgentVersion") return { source: "npm", version: "1.4.1" };
      if (procedure === "refreshAgentStatuses") {
        return { windows: [], wsl: [inWsl("1.4.1")], fromCache: false };
      }
      throw new Error(`unexpected procedure: ${procedure}`);
    });
    remoteCalls.agentStatuses.mockResolvedValue({ ...statuses, wsl: [inWsl("1.4.1")] });
    render(<ModelOrderSection />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Update Grok Build Work to v1.4.1" }),
    );

    await screen.findByText("v1.4.1");
    expect(runAgentInstallCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.stringContaining("pnpm add -g '@cursor/sdk@1.4.1'"),
        project: expect.objectContaining({
          remoteServerId: "conn-1",
          location: expect.objectContaining({
            kind: "wsl",
            distro: "Ubuntu",
            remoteServerId: "conn-1",
          }),
        }),
      }),
    );
    expect(remoteCalls.callRemoteProcedure).toHaveBeenCalledWith("refreshAgentStatuses", {
      wslDistros: ["Ubuntu"],
      scope: { agentKinds: ["grok:work"], envs: [{ kind: "wsl", distro: "Ubuntu" }] },
    });
    expect(bridge.getLatestAgentVersion).not.toHaveBeenCalled();
    expect(bridge.refreshAgentStatuses).not.toHaveBeenCalled();
  });

  it("probes the bridge host's providers from a remote client", async () => {
    // A remote client labels its bridge host as the local machine; that host
    // runs the agents, so its providers are probed and updated over the same
    // connection as any paired machine.
    session.remote = true;
    const statuses = remoteStatuses("1.2.3");
    const bridgeCall = vi.fn<(procedure: string, payload: unknown) => Promise<unknown>>(
      async (procedure) => {
        if (procedure === "getLatestAgentVersion") return { version: "1.3.0" };
        if (procedure === "updateAgentBinary") return { ok: true };
        if (procedure === "listAcpRegistry") return { version: "1", agents: [] };
        throw new Error(`unexpected procedure: ${procedure}`);
      },
    );
    connectionProcedures.set("conn-bridge", bridgeCall);
    selectBridgeHost("conn-bridge", statuses);

    render(<ModelOrderSection />);

    fireEvent.click(await screen.findByRole("button", { name: "Update Claude Code to v1.3.0" }));

    await waitFor(() =>
      expect(bridgeCall).toHaveBeenCalledWith("updateAgentBinary", {
        agentKind: "claude",
        envKind: "posix",
      }),
    );
    expect(remoteWithClientCalls).toContain("conn-bridge");
    expect(remoteWithClientCalls.every((key) => key === "conn-bridge")).toBe(true);
    expect(bridge.getLatestAgentVersion).not.toHaveBeenCalled();
    expect(bridge.updateAgentBinary).not.toHaveBeenCalled();
  });

  it("re-probes when the bridge host changes", async () => {
    session.remote = true;
    const statuses = remoteStatuses("1.2.3");
    statusesState.agentStatuses = statuses.windows;
    connectionProcedures.set("bridge-a", async (procedure) => {
      if (procedure === "getLatestAgentVersion") return { version: "1.3.0" };
      if (procedure === "listAcpRegistry") return { version: "1", agents: [] };
      throw new Error(`unexpected procedure: ${procedure}`);
    });
    connectionProcedures.set("bridge-b", async (procedure) => {
      if (procedure === "getLatestAgentVersion") return { version: "1.4.0" };
      if (procedure === "listAcpRegistry") return { version: "1", agents: [] };
      throw new Error(`unexpected procedure: ${procedure}`);
    });
    selectBridgeHost("bridge-a", statuses);

    render(<ModelOrderSection />);

    expect(
      await screen.findByRole("button", { name: "Update Claude Code to v1.3.0" }),
    ).toBeTruthy();

    act(() => selectBridgeHost("bridge-b", statuses));

    expect(
      await screen.findByRole("button", { name: "Update Claude Code to v1.4.0" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Update Claude Code to v1.3.0" })).toBeNull();
    expect(remoteWithClientCalls).toContain("bridge-b");
  });

  it("shows and updates a paired machine's provider through its host", async () => {
    const statuses = remoteStatuses();
    remoteCalls.callRemoteProcedure.mockImplementation(async (procedure) => {
      if (procedure === "getLatestAgentVersion") return { version: "1.3.0" };
      if (procedure === "updateAgentBinary") {
        remoteCalls.agentStatuses.mockResolvedValue(remoteStatuses("1.3.0"));
        return { ok: true };
      }
      if (procedure === "listAcpRegistry") return { version: "1", agents: [] };
      throw new Error(`unexpected procedure: ${procedure}`);
    });
    selectRemoteMachine(statuses);

    render(<ModelOrderSection />);

    expect(await screen.findByText("v1.2.0")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Update Claude Code to v1.3.0" }));

    await waitFor(() =>
      expect(remoteCalls.callRemoteProcedure).toHaveBeenCalledWith("updateAgentBinary", {
        agentKind: "claude",
        envKind: "posix",
      }),
    );
    expect(remoteWithClientCalls.every((key) => key === "conn-1")).toBe(true);
    expect(bridge.getLatestAgentVersion).not.toHaveBeenCalled();
    expect(bridge.updateAgentBinary).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(toastMock.success).toHaveBeenCalledWith("Claude Code updated to v1.3.0."),
    );
  });

  it("updates a paired machine's ACP registry provider through its host", async () => {
    const statuses: RemoteAgentStatuses = {
      windows: [
        makeStatus({
          kind: "acp-generic:pi-acp",
          label: "Pi",
          version: "0.1.0",
          envKind: "posix",
        }),
      ],
      wsl: [],
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    remoteCalls.callRemoteProcedure.mockImplementation(async (procedure) => {
      if (procedure === "listAcpRegistry")
        return {
          version: "1",
          agents: [
            {
              id: "pi-acp",
              name: "Pi",
              version: "0.2.0",
              description: "Pi agent",
              distribution: {},
            },
          ],
        };
      if (procedure === "updateAcpRegistryAgent") return { installed: [] };
      throw new Error(`unexpected procedure: ${procedure}`);
    });
    selectRemoteMachine(statuses);

    render(<ModelOrderSection />);

    fireEvent.click(await screen.findByRole("button", { name: "Update Pi to v0.2.0" }));

    await waitFor(() =>
      expect(remoteCalls.callRemoteProcedure).toHaveBeenCalledWith("updateAcpRegistryAgent", {
        agentId: "pi-acp",
      }),
    );
    expect(remoteWithClientCalls).toContain("conn-1");
    expect(remoteWithClientCalls.every((key) => key === "conn-1")).toBe(true);
    expect(settingsState.syncAcpRegistryInstalledAgents).not.toHaveBeenCalled();
    expect(bridge.updateAcpRegistryAgent).not.toHaveBeenCalled();
  });

  it("leaves a paired machine's version visible when its host predates remote updates", async () => {
    // Older hosts reject the update procedures with a 403; the row must still
    // show what is installed, just without an offered update.
    remoteCalls.callRemoteProcedure.mockRejectedValue(
      new RemoteClientError("not allowed", 403, "git_procedure_not_allowed"),
    );
    selectRemoteMachine(remoteStatuses());

    render(<ModelOrderSection />);

    expect(await screen.findByText("v1.2.0")).toBeTruthy();
    await waitFor(() =>
      expect(remoteCalls.callRemoteProcedure).toHaveBeenCalledWith("getLatestAgentVersion", {
        agentKind: "claude",
      }),
    );
    expect(screen.queryByRole("button", { name: /^Update/u })).toBeNull();
    expect(bridge.getLatestAgentVersion).not.toHaveBeenCalled();
  });

  it("scopes each provider row's version to the selected machine", async () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "claude", label: "Claude Code", version: "1.2.3", envKind: "windows" }),
      makeStatus({ kind: "codex", label: "Codex", version: "1.0.0", envKind: "windows" }),
    ];
    statusesState.wslAgentStatuses = [
      makeStatus({
        kind: "claude",
        label: "Claude Code",
        version: "1.1.0",
        envKind: "wsl",
        envDistro: "Ubuntu",
      }),
      makeStatus({
        kind: "codex",
        label: "Codex",
        version: "1.0.0",
        envKind: "wsl",
        envDistro: "Ubuntu",
      }),
    ];

    render(<ModelOrderSection />);

    // The default scope is the local machine, so only its versions render —
    // the WSL copy belongs to the "local/wsl:Ubuntu" machine.
    expect(await screen.findByText("v1.2.3")).toBeTruthy();
    expect(screen.getByText("v1.0.0")).toBeTruthy();
    expect(screen.queryByText(/WSL/)).toBeNull();
  });

  it("offers a per-provider update when the published version is newer", async () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "claude", label: "Claude Code", version: "1.2.3" }),
    ];
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "1.3.0" });

    render(<ModelOrderSection />);

    fireEvent.click(await screen.findByRole("button", { name: "Update Claude Code to v1.3.0" }));

    await waitFor(() =>
      expect(bridge.updateAgentBinary).toHaveBeenCalledWith({
        agentKind: "claude",
        envKind: "posix",
      }),
    );
    await waitFor(() =>
      expect(toastMock.success).toHaveBeenCalledWith("Claude Code updated to v1.3.0."),
    );
  });

  it("leaves a provider with independently versioned runtimes off the binary update lane", async () => {
    // Antigravity's root version is whichever runtime is installed — comparing
    // it against the agy binary's upstream would offer a bogus update.
    registerCombinedRuntimeUpdates("antigravity", () => [
      {
        id: "cli",
        label: runtimeLabel("agy CLI"),
        installed: false,
        channel: { kind: "agent-binary" },
      },
      {
        id: "acp",
        label: runtimeLabel("Antigravity ACP"),
        installed: true,
        installedVersion: "0.3.0",
        channel: { kind: "acp-registry", agentId: "antigravity-acp" },
      },
    ]);
    statusesState.agentStatuses = [
      makeStatus({ kind: "claude", label: "Claude Code", version: "1.3.0" }),
      makeStatus({ kind: "antigravity", label: "Antigravity", version: "0.3.0" }),
    ];
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "1.3.0" });

    render(<ModelOrderSection />);

    await waitFor(() =>
      expect(bridge.getLatestAgentVersion).toHaveBeenCalledWith({ agentKind: "claude" }),
    );
    expect(bridge.getLatestAgentVersion).toHaveBeenCalledWith({ agentKind: "antigravity" });
    expect(screen.queryByRole("button", { name: /^Update/u })).toBeNull();
  });

  function combinedStatus(cli = "1.4.5", acp = "1.4.1"): AgentStatus {
    return makeStatus({
      kind: "multi-runtime",
      label: "Multi Runtime",
      version: cli,
      runtimeVariants: {
        cli: {
          installed: true,
          version: cli,
          presentationMode: "terminal",
          authState: "authenticated",
          authUsesProviderLogin: true,
          capabilities: agentCapabilitySchema.parse({}),
        },
        acp: {
          installed: true,
          version: acp,
          presentationMode: "gui",
          authState: "authenticated",
          authUsesProviderLogin: true,
          capabilities: agentCapabilitySchema.parse({}),
        },
      },
    });
  }

  function mockCombinedLatest(cli = "1.5.3", acp = "1.4.5"): void {
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: cli });
    bridge.listAcpRegistry.mockResolvedValue({
      version: "1",
      agents: [
        {
          id: "runtime-acp",
          name: "Runtime ACP",
          version: acp,
          description: "Runtime ACP",
          distribution: {},
        },
      ],
    });
  }

  it.each([
    { cli: "1.4.5", acp: "1.4.1", binary: true, registry: true, target: undefined },
    { cli: "1.4.5", acp: "1.4.5", binary: true, registry: false, target: "1.5.3" },
    { cli: "1.5.3", acp: "1.4.1", binary: false, registry: true, target: "1.4.5" },
  ])(
    "updates independently versioned runtimes from $cli / $acp",
    async ({ cli, acp, binary, registry, target }) => {
      statusesState.agentStatuses = [combinedStatus(cli, acp)];
      mockCombinedLatest();
      bridge.updateAcpRegistryAgent.mockResolvedValue({ installed: [] });
      bridge.refreshAgentStatuses.mockResolvedValue({
        windows: [combinedStatus("1.5.3", "1.4.5")],
        wsl: [],
      } as unknown as AgentStatusesResponse);
      const buttonName = target ? `Update Multi Runtime to v${target}` : "Update Multi Runtime";
      const cliLine = `CLI v${cli}${cli === "1.4.5" ? " → v1.5.3" : ""}`;
      const acpLine = `ACP v${acp}${acp === "1.4.1" ? " → v1.4.5" : ""}`;

      render(<ModelOrderSection />);
      const button = await screen.findByRole("button", { name: buttonName });
      await findRuntimeLedger([cliLine, acpLine]);
      fireEvent.click(button);

      await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith("Multi Runtime updated."));
      expect(bridge.updateAgentBinary).toHaveBeenCalledTimes(binary ? 1 : 0);
      expect(bridge.updateAcpRegistryAgent).toHaveBeenCalledTimes(registry ? 1 : 0);
      expect(bridge.updateAgentBinary.mock.calls.map(([payload]) => payload)).toEqual(
        binary ? [{ agentKind: "multi-runtime", envKind: "posix" }] : [],
      );
      expect(bridge.updateAcpRegistryAgent.mock.calls.map(([payload]) => payload)).toEqual(
        registry ? [{ agentId: "runtime-acp", target: { kind: "native" } }] : [],
      );
      expect(screen.queryByRole("button", { name: buttonName })).toBeNull();
      expect(screen.queryByRole("button", { name: /^Update all/u })).toBeNull();
      expect(toastMock.danger).not.toHaveBeenCalled();
    },
  );

  it("counts a combined provider once in Update all and updates both runtimes", async () => {
    statusesState.agentStatuses = [
      combinedStatus(),
      makeStatus({ kind: "claude", label: "Claude Code", version: "1.0.0" }),
    ];
    mockCombinedLatest();
    bridge.refreshAgentStatuses.mockResolvedValue({
      windows: [combinedStatus("1.5.3", "1.4.5")],
      wsl: [],
    } as unknown as AgentStatusesResponse);
    render(<ModelOrderSection />);
    await findRuntimeLedger(["CLI v1.4.5 → v1.5.3", "ACP v1.4.1 → v1.4.5"]);
    fireEvent.click(await screen.findByRole("button", { name: "Update all (2)" }));
    await waitFor(() => expect(bridge.updateAgentBinary).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(bridge.updateAcpRegistryAgent).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith("Multi Runtime updated."));
  });

  it("retains the update and reports failure when refreshed runtime versions are stale", async () => {
    statusesState.agentStatuses = [combinedStatus()];
    mockCombinedLatest();
    bridge.refreshAgentStatuses.mockResolvedValue({
      windows: [combinedStatus()],
      wsl: [],
    } as unknown as AgentStatusesResponse);
    render(<ModelOrderSection />);
    await findRuntimeLedger(["CLI v1.4.5 → v1.5.3", "ACP v1.4.1 → v1.4.5"]);
    fireEvent.click(screen.getByRole("button", { name: "Update Multi Runtime" }));
    await waitFor(() =>
      expect(toastMock.danger).toHaveBeenCalledWith("Unable to refresh Multi Runtime status."),
    );
    expect(toastMock.success).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Update Multi Runtime" })).toBeTruthy();
  });

  it("rechecks lagging inventory during Update all without repeating either installer", async () => {
    const sdk = cursorWorkStatus();
    const multi = combinedStatus("1.4.5", "1.4.5");
    statusesState.agentStatuses = [sdk, multi];
    mockCombinedLatest();
    bridge.getLatestAgentVersion.mockImplementation(async ({ npmPackage }) => ({
      source: "npm",
      version: npmPackage ? "1.4.1" : "1.5.3",
    }));
    const reads = new Set<string>();
    bridge.refreshAgentStatuses.mockImplementation(async (_distros, scope) => {
      const {
        agentKinds: [kind],
      } = scope as { agentKinds: string[] };
      const fresh = reads.has(kind!);
      reads.add(kind!);
      return {
        windows:
          kind === sdk.kind
            ? [fresh ? cursorWorkStatus("1.4.1") : sdk]
            : [fresh ? combinedStatus("1.5.3", "1.4.5") : multi],
        wsl: [],
        fromCache: false,
      };
    });
    render(<ModelOrderSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Update all (2)" }));
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledTimes(2));
    expect(runAgentInstallCommand).toHaveBeenCalledOnce();
    expect(bridge.updateAgentBinary).toHaveBeenCalledOnce();
    expect(toastMock.danger).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /^Update all/u })).toBeNull();
  });

  it("verifies a sibling profile joining an in-flight shared SDK update after statuses re-render", async () => {
    const initialWork = cursorWorkStatus();
    const initialCursor = makeStatus({
      ...initialWork,
      kind: "grok",
      label: "Grok Build",
      version: "2026.11.13-eacade1",
      runtimeVariants: {
        ...initialWork.runtimeVariants,
        acp: {
          presentationMode: "gui",
          installed: true,
          version: "2026.11.13-eacade1",
          authState: "authenticated",
          authUsesProviderLogin: true,
          capabilities: initialWork.capabilities,
        },
      },
    });
    statusesState.agentStatuses = [initialCursor, initialWork];
    bridge.getLatestAgentVersion.mockImplementation(async ({ npmPackage }) =>
      npmPackage
        ? { source: "npm", version: "1.4.1" }
        : { source: "unknown", version: initialCursor.version! },
    );
    let completeCommand!: (code: number) => void;
    runAgentInstallCommand.mockImplementationOnce(({ onCommandComplete }) => {
      completeCommand = onCommandComplete;
      return true;
    });
    bridge.refreshAgentStatuses.mockResolvedValue({
      windows: [
        {
          ...initialCursor,
          runtimeVariants: {
            ...initialCursor.runtimeVariants,
            ...cursorWorkStatus("1.4.1").runtimeVariants,
          },
        },
        cursorWorkStatus("1.4.1"),
      ],
      wsl: [],
      fromCache: false,
    });

    const view = render(<ModelOrderSection />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Update Grok Build Work to v1.4.1" }),
    );
    await waitFor(() => expect(runAgentInstallCommand).toHaveBeenCalledOnce());
    expect(
      screen.getByRole("status", { name: "Updating Grok Build Work to v1.4.1" }),
    ).toHaveTextContent("Updating to v1.4.1");

    // A status refresh replaces the Cursor object reference while the SDK update is in flight.
    statusesState.agentStatuses = [{ ...initialCursor }, initialWork];
    view.rerender(<ModelOrderSection />);
    fireEvent.click(screen.getByRole("button", { name: "Update Grok Build to v1.4.1" }));
    await Promise.resolve();

    await act(async () => completeCommand(0));

    await waitFor(() => expect(toastMock.success).toHaveBeenCalledTimes(2));
    expect(runAgentInstallCommand).toHaveBeenCalledOnce();
    expect(toastMock.danger).not.toHaveBeenCalled();
  });

  it("updates combined runtimes on the paired host and keeps verified versions host-scoped", async () => {
    session.remote = true;
    statusesState.agentStatuses = [combinedStatus()];
    const statuses: RemoteAgentStatuses = {
      windows: [combinedStatus()],
      wsl: [],
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    remoteCalls.callRemoteProcedure.mockImplementation(async (procedure) => {
      if (procedure === "getLatestAgentVersion") return { version: "1.5.3" };
      if (procedure === "listAcpRegistry")
        return {
          version: "1",
          agents: [
            {
              id: "runtime-acp",
              name: "ACP",
              version: "1.4.5",
              description: "Runtime ACP",
              distribution: {},
            },
          ],
        };
      if (procedure === "updateAgentBinary") return { ok: true };
      if (procedure === "updateAcpRegistryAgent") return { installed: [] };
      throw new Error(`unexpected procedure: ${procedure}`);
    });
    remoteCalls.agentStatuses.mockResolvedValue({
      ...statuses,
      windows: [combinedStatus("1.5.3", "1.4.5")],
    });
    selectBridgeHost("bridge-a", statuses);
    render(<ModelOrderSection />);
    await findRuntimeLedger(["CLI v1.4.5 → v1.5.3", "ACP v1.4.1 → v1.4.5"]);
    fireEvent.click(screen.getByRole("button", { name: "Update Multi Runtime" }));
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith("Multi Runtime updated."));
    expect(remoteCalls.callRemoteProcedure).toHaveBeenCalledWith("updateAgentBinary", {
      agentKind: "multi-runtime",
      envKind: "posix",
    });
    expect(remoteCalls.callRemoteProcedure).toHaveBeenCalledWith("updateAcpRegistryAgent", {
      agentId: "runtime-acp",
      target: { kind: "native" },
    });
    expect(bridge.updateAgentBinary).not.toHaveBeenCalled();
    expect(bridge.updateAcpRegistryAgent).not.toHaveBeenCalled();
    expect(settingsState.syncAcpRegistryInstalledAgents).not.toHaveBeenCalled();

    act(() => selectBridgeHost("bridge-b", statuses));
    expect(await screen.findByRole("button", { name: "Update Multi Runtime" })).toBeTruthy();
    await findRuntimeLedger(["CLI v1.4.5 → v1.5.3", "ACP v1.4.1 → v1.4.5"]);
  });

  it("routes both runtime updates to only the selected WSL distro", async () => {
    statusesState.agentStatuses = [combinedStatus("1.5.3", "1.4.5")];
    statusesState.wslAgentStatuses = [
      { ...combinedStatus(), envKind: "wsl", envDistro: "Ubuntu" },
      { ...combinedStatus(), envKind: "wsl", envDistro: "Debian" },
    ];
    useMachineSelectionStore.setState({ selectedMachineId: "local/wsl:Ubuntu" });
    mockCombinedLatest();
    bridge.refreshAgentStatuses.mockResolvedValue({
      windows: statusesState.agentStatuses,
      wsl: [{ ...combinedStatus("1.5.3", "1.4.5"), envKind: "wsl", envDistro: "Ubuntu" }],
    } as unknown as AgentStatusesResponse);
    render(<ModelOrderSection />);
    await findRuntimeLedger(["CLI v1.4.5 → v1.5.3", "ACP v1.4.1 → v1.4.5"]);
    fireEvent.click(screen.getByRole("button", { name: "Update all (1)" }));
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith("Multi Runtime updated."));
    expect(bridge.updateAgentBinary.mock.calls).toEqual([
      [
        {
          agentKind: "multi-runtime",
          envKind: "wsl",
          wslDistro: "Ubuntu",
        },
      ],
    ]);
    expect(bridge.updateAcpRegistryAgent.mock.calls).toEqual([
      [
        {
          agentId: "runtime-acp",
          target: { kind: "wsl", distro: "Ubuntu" },
        },
      ],
    ]);
  });

  it("compares each runtime independently when both are current", async () => {
    statusesState.agentStatuses = [combinedStatus("1.5.3", "1.4.5")];
    mockCombinedLatest();
    render(<ModelOrderSection />);
    await waitFor(() => expect(bridge.listAcpRegistry).toHaveBeenCalled());
    await findRuntimeLedger(["CLI v1.5.3", "ACP v1.4.5"]);
    expect(screen.queryByText(/→/u)).toBeNull();
    expect(screen.queryByRole("button", { name: /^Update/u })).toBeNull();
  });

  it("hides the update control while the provider is current", async () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "claude", label: "Claude Code", version: "1.3.0" }),
    ];
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "1.3.0" });

    render(<ModelOrderSection />);

    await waitFor(() => expect(bridge.getLatestAgentVersion).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /^Update/u })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Update all/u })).toBeNull();
  });

  it("updates every outdated provider from the Update all control", async () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "claude", label: "Claude Code", version: "1.2.3" }),
      makeStatus({ kind: "codex", label: "Codex", version: "0.9.0" }),
      makeStatus({ kind: "gemini", label: "Gemini", version: "2.0.0" }),
    ];
    bridge.getLatestAgentVersion.mockImplementation(({ agentKind }) =>
      Promise.resolve(
        agentKind === "gemini"
          ? { source: "npm", version: "2.0.0" }
          : { source: "npm", version: agentKind === "claude" ? "1.3.0" : "1.0.0" },
      ),
    );

    render(<ModelOrderSection />);

    fireEvent.click(await screen.findByRole("button", { name: "Update all (2)" }));

    await waitFor(() => expect(bridge.updateAgentBinary).toHaveBeenCalledTimes(2));
    expect(bridge.updateAgentBinary.mock.calls.map(([payload]) => payload.agentKind)).toEqual([
      "claude",
      "codex",
    ]);
  });

  it("shows queued, updating, and probing phases during Update all", async () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "test-a", label: "Agent A", version: "1.0.0" }),
      makeStatus({ kind: "test-b", label: "Agent B", version: "1.0.0" }),
      makeStatus({ kind: "test-c", label: "Agent C", version: "1.0.0" }),
      makeStatus({ kind: "test-d", label: "Agent D", version: "1.0.0" }),
    ];
    settingsState.providerOrder = statusesState.agentStatuses.map((agent) => agent.kind);
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "2.0.0" });
    const resolveUpdates = new Map<string, (value: { ok: boolean }) => void>();
    const resolveRefreshes: Array<(value: AgentStatusesResponse) => void> = [];
    bridge.updateAgentBinary.mockImplementation(
      ({ agentKind }) =>
        new Promise((resolve) => {
          resolveUpdates.set(agentKind, resolve);
        }),
    );
    bridge.refreshAgentStatuses.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRefreshes.push(resolve);
        }),
    );

    render(<ModelOrderSection />);
    const updateAllButton = await screen.findByRole("button", { name: "Update all (4)" });
    updateAllButton.focus();
    fireEvent.click(updateAllButton);

    const firstProgress = await screen.findByRole("status", {
      name: "Updating providers (0 of 4 complete)",
    });
    expect(firstProgress.querySelector("span.truncate")).toBeTruthy();
    expect(
      screen.getByRole("status", { name: "Agent D queued for update to v2.0.0" }),
    ).toBeTruthy();
    expect(document.activeElement).toBe(updateAllButton);
    expect(updateAllButton).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText("Updating (0/4)")).toBeTruthy();
    expect(screen.getAllByText("Updating to v2.0.0")).toHaveLength(3);
    expect(screen.getByText("Queued for v2.0.0")).toBeTruthy();
    expect(bridge.updateAgentBinary).toHaveBeenCalledTimes(3);

    await act(async () => {
      resolveUpdates.get("test-b")?.({ ok: true });
    });

    expect(await screen.findByRole("status", { name: "Probing Agent B v2.0.0" })).toBeTruthy();
    expect(screen.getByText("Probing v2.0.0")).toBeTruthy();
    expect(screen.getByText("Queued for v2.0.0")).toBeTruthy();
    expect(screen.getByText("Updating (0/4)")).toBeTruthy();

    await act(async () => {
      resolveRefreshes.shift()?.({ windows: [], wsl: [] } as unknown as AgentStatusesResponse);
    });

    expect(await screen.findByRole("status", { name: "Updating Agent D to v2.0.0" })).toBeTruthy();
    expect(screen.getByText("Updating (1/4)")).toBeTruthy();
    expect(bridge.updateAgentBinary).toHaveBeenCalledTimes(4);
    expect(screen.queryByText("Queued for v2.0.0")).toBeNull();

    await act(async () => {
      for (const kind of ["test-a", "test-c", "test-d"]) {
        resolveUpdates.get(kind)?.({ ok: true });
      }
    });

    expect(await screen.findByRole("status", { name: "Probing Agent D v2.0.0" })).toBeTruthy();
    expect(screen.getAllByText("Probing v2.0.0")).toHaveLength(3);

    await act(async () => {
      for (const resolve of resolveRefreshes) {
        resolve({ windows: [], wsl: [] } as unknown as AgentStatusesResponse);
      }
    });
    await waitFor(() => expect(screen.queryByText(/Updating \(/u)).toBeNull());
    expect(toastMock.success).toHaveBeenCalledTimes(4);
  });

  it("keeps an individual provider's versioned row status until refresh finishes", async () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "claude", label: "Claude Code", version: "1.2.3" }),
    ];
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "1.3.0" });
    let resolveUpdate!: (value: { ok: boolean }) => void;
    bridge.updateAgentBinary.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveUpdate = resolve;
        }),
    );
    let resolveRefresh!: (value: AgentStatusesResponse) => void;
    bridge.refreshAgentStatuses.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        }),
    );

    const view = render(<ModelOrderSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Update Claude Code to v1.3.0" }));

    const rowStatus = await screen.findByRole("status", {
      name: "Updating Claude Code to v1.3.0",
    });
    expect(rowStatus).toHaveClass("min-w-[6.5rem]", "max-w-[12rem]", "shrink-0");
    expect(rowStatus.querySelector("span.truncate")).toHaveTextContent("Updating to v1.3.0");

    await act(async () => {
      resolveUpdate({ ok: true });
    });

    await waitFor(() => expect(bridge.refreshAgentStatuses).toHaveBeenCalled());
    expect(screen.getByRole("status", { name: "Probing Claude Code v1.3.0" })).toHaveTextContent(
      "Probing v1.3.0",
    );

    statusesState.agentStatuses = [
      makeStatus({ kind: "claude", label: "Claude Code", version: "1.3.0" }),
    ];
    view.rerender(<ModelOrderSection />);

    expect(screen.getByRole("status", { name: "Probing Claude Code v1.3.0" })).toHaveTextContent(
      "Probing v1.3.0",
    );

    await act(async () => {
      resolveRefresh({ windows: [], wsl: [] } as unknown as AgentStatusesResponse);
    });
  });

  it("offers updates only on base providers, not their profiles", async () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "claude", label: "Claude Code", version: "1.2.3" }),
      makeStatus({ kind: "claude:work", label: "Claude Z AI", version: "1.2.3" }),
    ];
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "1.3.0" });

    render(<ModelOrderSection />);

    expect(
      await screen.findByRole("button", { name: "Update Claude Code to v1.3.0" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Update Claude Z AI to v1.3.0" })).toBeNull();
    expect(bridge.getLatestAgentVersion).toHaveBeenCalledTimes(1);
    expect(bridge.getLatestAgentVersion).toHaveBeenCalledWith({ agentKind: "claude" });

    fireEvent.click(screen.getByRole("button", { name: "Update all (1)" }));

    await waitFor(() => expect(bridge.updateAgentBinary).toHaveBeenCalledTimes(1));
    expect(bridge.updateAgentBinary).toHaveBeenCalledWith({
      agentKind: "claude",
      envKind: "posix",
    });
  });

  it("updates only the selected machine's environment", async () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "claude", label: "Claude Code", version: "1.2.3", envKind: "windows" }),
    ];
    // A WSL copy belongs to another machine and must not be touched by an
    // update-all run scoped to the local machine.
    statusesState.wslAgentStatuses = [
      makeStatus({
        kind: "claude",
        label: "Claude Code",
        version: "1.1.0",
        envKind: "wsl",
        envDistro: "Ubuntu",
      }),
    ];
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "1.3.0" });

    render(<ModelOrderSection />);

    fireEvent.click(await screen.findByRole("button", { name: "Update all (1)" }));

    await waitFor(() => expect(bridge.updateAgentBinary).toHaveBeenCalledTimes(1));
    expect(bridge.updateAgentBinary.mock.calls.map(([payload]) => payload)).toEqual([
      { agentKind: "claude", envKind: "windows" },
    ]);
  });

  it("reports a failed update without claiming success", async () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "claude", label: "Claude Code", version: "1.2.3" }),
    ];
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "1.3.0" });
    bridge.updateAgentBinary.mockResolvedValue({ ok: false, output: "npm ERR! EACCES" });

    render(<ModelOrderSection />);

    fireEvent.click(await screen.findByRole("button", { name: "Update Claude Code to v1.3.0" }));

    await waitFor(() =>
      expect(toastMock.danger).toHaveBeenCalledWith(
        "Unable to update Claude Code: npm ERR! EACCES",
      ),
    );
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it("reports a no-op exit-0 binary update instead of claiming success", async () => {
    const geminiStatus = makeStatus({ kind: "gemini", label: "Gemini", version: "0.69.0" });
    statusesState.agentStatuses = [geminiStatus];
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "0.70.0" });
    bridge.updateAgentBinary.mockResolvedValue({
      ok: true,
      output: "Warning: gemini-cli 0.69.0 already installed",
    });
    bridge.refreshAgentStatuses.mockResolvedValue({
      windows: [geminiStatus],
      wsl: [],
    } as unknown as AgentStatusesResponse);

    render(<ModelOrderSection />);

    fireEvent.click(await screen.findByRole("button", { name: "Update Gemini to v0.70.0" }));

    await waitFor(() =>
      expect(toastMock.danger).toHaveBeenCalledWith(
        "Unable to update Gemini: Warning: gemini-cli 0.69.0 already installed",
      ),
    );
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it("reports a failed machine update without claiming success", async () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "claude", label: "Claude Code", version: "1.2.3", envKind: "windows" }),
    ];
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "1.3.0" });
    bridge.updateAgentBinary.mockResolvedValue({ ok: false, output: "npm ERR! EACCES" });

    render(<ModelOrderSection />);

    fireEvent.click(await screen.findByRole("button", { name: "Update Claude Code to v1.3.0" }));

    await waitFor(() => expect(bridge.updateAgentBinary).toHaveBeenCalledTimes(1));
    expect(bridge.updateAgentBinary.mock.calls.map(([payload]) => payload)).toEqual([
      { agentKind: "claude", envKind: "windows" },
    ]);
    expect(toastMock.danger).toHaveBeenCalledWith("Unable to update Claude Code: npm ERR! EACCES");
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it("translates the supervisor's queue-timeout detail in a non-English locale", async () => {
    const supervisorOutput = msg("agent.updateQueueTimeout");
    await dynamicActivate("es");
    try {
      statusesState.agentStatuses = [
        makeStatus({ kind: "test-agent", label: "Test Agent", version: "1.2.3" }),
      ];
      bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "1.3.0" });
      bridge.updateAgentBinary.mockResolvedValue({ ok: false, output: supervisorOutput });
      render(<ModelOrderSection />);

      fireEvent.click(await screen.findByRole("button", { name: /Test Agent.*v1\.3\.0/u }));

      const translated = msg("agent.updateQueueTimeout");
      expect(translated).not.toBe(supervisorOutput);
      await waitFor(() => expect(toastMock.danger).toHaveBeenCalledOnce());
      expect(toastMock.danger.mock.calls[0]?.[0]).toContain(translated);
      expect(toastMock.danger.mock.calls[0]?.[0]).not.toContain(supervisorOutput);
      expect(toastMock.success).not.toHaveBeenCalled();
    } finally {
      await dynamicActivate("en");
    }
  });

  it("disables per-provider updates while an update-all run is active", async () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "claude", label: "Claude Code", version: "1.2.3" }),
      makeStatus({ kind: "codex", label: "Codex", version: "0.9.0" }),
    ];
    let resolveCodexProbe!: (value: { source: string; version?: string }) => void;
    bridge.getLatestAgentVersion.mockImplementation(({ agentKind }) =>
      agentKind === "claude"
        ? Promise.resolve({ source: "npm", version: "1.3.0" })
        : new Promise((resolve) => {
            resolveCodexProbe = resolve;
          }),
    );
    let resolveClaudeUpdate!: (value: { ok: boolean; output?: string }) => void;
    bridge.updateAgentBinary.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveClaudeUpdate = resolve;
        }),
    );

    render(<ModelOrderSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Update all (1)" }));

    await act(async () => {
      resolveCodexProbe({ source: "npm", version: "1.0.0" });
    });
    const codexButton = screen.getByRole("button", {
      name: "Update Codex to v1.0.0",
    }) as HTMLButtonElement;
    expect(codexButton.disabled).toBe(true);

    await act(async () => {
      resolveClaudeUpdate({ ok: true });
    });
    await waitFor(() => expect(codexButton.disabled).toBe(false));
    await waitFor(() =>
      expect(toastMock.success).toHaveBeenCalledWith("Claude Code updated to v1.3.0."),
    );
  });

  it("shares registry discovery and preserves concurrent combined and generic updates", async () => {
    const before = ["runtime-acp", "test-b"].map((id) => ({
      id,
      name: id,
      version: "1.0.0",
      installedAt: "2026-10-13",
      adapterKind: `acp-generic:${id}`,
      installKind: "generic" as const,
    }));
    statusesState.agentStatuses = [
      combinedStatus("1.5.3", "1.0.0"),
      makeStatus({ kind: "acp-generic:test-b", label: "test-b", version: "1.0.0" }),
    ];
    settingsState.acpRegistryInstalledAgents = Object.fromEntries(
      before.map((record) => [record.id, record]),
    );
    settingsState.syncAcpRegistryInstalledAgents.mockImplementation((installed, ids) => {
      settingsState.acpRegistryInstalledAgents = reconcileAcpRegistryInstalls(
        settingsState.acpRegistryInstalledAgents,
        installed,
        ids,
      );
    });
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "1.5.3" });
    bridge.listAcpRegistry.mockResolvedValue({
      version: "1",
      agents: before.map((record) => ({ id: record.id, version: "2.0.0" })),
    } as unknown as AcpRegistryListResult);
    let finishCombined!: () => void;
    bridge.updateAcpRegistryAgent.mockImplementation(({ agentId }) => {
      const result = {
        installed: before.map((record) => ({
          ...record,
          version: record.id === agentId ? "2.0.0" : "1.0.0",
        })),
      };
      return agentId === "runtime-acp"
        ? new Promise((resolve) => {
            finishCombined = () => resolve(result);
          })
        : Promise.resolve(result);
    });
    bridge.refreshAgentStatuses.mockResolvedValue({
      windows: [combinedStatus("1.5.3", "2.0.0")],
      wsl: [],
    } as unknown as AgentStatusesResponse);
    render(<ModelOrderSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Update all (2)" }));
    await waitFor(() =>
      expect(toastMock.success).toHaveBeenCalledWith("test-b updated to v2.0.0."),
    );
    expect(bridge.listAcpRegistry).toHaveBeenCalledTimes(1);
    await act(async () => finishCombined());
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith("Multi Runtime updated."));
    expect(settingsState.acpRegistryInstalledAgents["test-b"]?.version).toBe("2.0.0");
    expect(settingsState.acpRegistryInstalledAgents["runtime-acp"]?.version).toBe("2.0.0");
    expect(settingsState.syncAcpRegistryInstalledAgents).toHaveBeenCalledWith(expect.any(Array), [
      "runtime-acp",
    ]);
  });

  it("keeps both registry updates current when their replies contain stale sibling versions", async () => {
    const before = ["test-a", "test-b"].map((id) => ({
      id,
      name: id,
      version: "1.0.0",
      installedAt: "2026-10-13",
      adapterKind: `acp-generic:${id}`,
      installKind: "generic" as const,
    }));
    statusesState.agentStatuses = before.map((record) =>
      makeStatus({ kind: record.adapterKind, label: record.name, version: record.version }),
    );
    settingsState.acpRegistryInstalledAgents = Object.fromEntries(
      before.map((record) => [record.id, record]),
    );
    settingsState.syncAcpRegistryInstalledAgents.mockImplementation((installed, ids) => {
      settingsState.acpRegistryInstalledAgents = reconcileAcpRegistryInstalls(
        settingsState.acpRegistryInstalledAgents,
        installed,
        ids,
      );
    });
    bridge.listAcpRegistry.mockResolvedValue({
      version: "1",
      agents: before.map((record) => ({ id: record.id, version: "2.0.0" })),
    } as unknown as AcpRegistryListResult);
    bridge.updateAcpRegistryAgent.mockImplementation(async ({ agentId }) => ({
      installed: before.map((record) => ({
        ...record,
        version: record.id === agentId ? "2.0.0" : "1.0.0",
      })),
    }));
    render(<ModelOrderSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Update all (2)" }));
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledTimes(2));
    expect(settingsState.acpRegistryInstalledAgents["test-a"]?.version).toBe("2.0.0");
    expect(settingsState.acpRegistryInstalledAgents["test-b"]?.version).toBe("2.0.0");
    expect(screen.queryByRole("button", { name: /^Update/u })).toBeNull();
  });

  it("routes ACP registry instances through the registry update", async () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "acp-generic:pi-acp", label: "Pi", version: "0.1.0" }),
    ];
    settingsState.acpRegistryInstalledAgents = {
      "pi-acp": { id: "pi-acp", version: "0.1.0" } as InstalledAcpRegistryAgent,
    };
    bridge.listAcpRegistry.mockResolvedValue({
      version: "1",
      agents: [{ id: "pi-acp", version: "0.2.0" }],
    } as unknown as AcpRegistryListResult);

    render(<ModelOrderSection />);

    fireEvent.click(await screen.findByRole("button", { name: "Update Pi to v0.2.0" }));

    await waitFor(() =>
      expect(bridge.updateAcpRegistryAgent).toHaveBeenCalledWith({ agentId: "pi-acp" }),
    );
    expect(bridge.updateAgentBinary).not.toHaveBeenCalled();
  });

  it("defers combined-runtime probing until an offline remote machine comes online", async () => {
    const status = combinedStatus("1.4.5", "1.4.1");
    useRemoteServersStore.setState({
      servers: REMOTE_SERVERS,
      runtime: {
        "conn-1": {
          status: "offline",
          projects: [],
          threads: [],
          agentStatuses: {
            windows: [status],
            wsl: [],
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        },
      },
      withClient: remoteWithClient,
    });
    useMachineSelectionStore.setState({ selectedMachineId: REMOTE_MACHINE_ID });
    remoteCalls.callRemoteProcedure.mockImplementation(async (procedure) => {
      if (procedure === "getLatestAgentVersion") return { source: "npm", version: "1.5.3" };
      if (procedure === "listAcpRegistry") {
        return {
          version: "1",
          agents: [
            {
              id: "runtime-acp",
              name: "Runtime ACP",
              version: "1.4.5",
              description: "Runtime ACP",
              distribution: {},
            },
          ],
        };
      }
      return undefined;
    });

    const view = render(<ModelOrderSection />);
    expect(remoteCalls.callRemoteProcedure).not.toHaveBeenCalled();

    act(() => {
      useRemoteServersStore.setState((prev) => ({
        ...prev,
        runtime: {
          ...prev.runtime,
          "conn-1": {
            status: "online",
            projects: [],
            threads: [],
            agentStatuses: {
              windows: [status],
              wsl: [],
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          },
        },
      }));
    });
    view.rerender(<ModelOrderSection />);

    expect(await screen.findByRole("button", { name: "Update Multi Runtime" })).toBeInTheDocument();
    expect(remoteCalls.callRemoteProcedure).toHaveBeenCalledWith("getLatestAgentVersion", {
      agentKind: "multi-runtime",
    });
    expect(remoteCalls.callRemoteProcedure).toHaveBeenCalledWith("listAcpRegistry", {
      forceRefresh: undefined,
    });
  });

  it("retains cached registry latest versions for the previous host when switching hosts", async () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "acp-generic:pi-acp", label: "Pi", version: "0.1.0" }),
    ];
    settingsState.acpRegistryInstalledAgents = {
      "pi-acp": { id: "pi-acp", version: "0.1.0" } as InstalledAcpRegistryAgent,
    };
    bridge.listAcpRegistry.mockResolvedValue({
      version: "1",
      agents: [{ id: "pi-acp", version: "0.2.0" }],
    } as unknown as AcpRegistryListResult);

    const view = render(<ModelOrderSection />);
    expect(await screen.findByRole("button", { name: "Update Pi to v0.2.0" })).toBeInTheDocument();

    selectRemoteMachine(remoteStatuses());
    view.rerender(<ModelOrderSection />);
    expect(screen.queryByRole("button", { name: "Update Pi to v0.2.0" })).toBeNull();

    act(() => useMachineSelectionStore.setState({ selectedMachineId: "local" }));
    view.rerender(<ModelOrderSection />);
    expect(screen.getByRole("button", { name: "Update Pi to v0.2.0" })).toBeInTheDocument();
  });

  it("does not re-probe versions when providers are reordered", async () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "claude", label: "Claude Code", version: "1.2.3" }),
      makeStatus({ kind: "codex", label: "Codex", version: "0.9.0" }),
    ];
    bridge.getLatestAgentVersion.mockResolvedValue({ source: "npm", version: "1.3.0" });

    const view = render(<ModelOrderSection />);
    await waitFor(() => expect(bridge.getLatestAgentVersion).toHaveBeenCalledTimes(2));

    settingsState.providerOrder = ["codex", "claude"];
    view.rerender(<ModelOrderSection />);
    await act(async () => undefined);
    expect(bridge.getLatestAgentVersion).toHaveBeenCalledTimes(2);
  });

  it("disables Disable/Enable actions while offline or while remote host settings are not ready", () => {
    statusesState.agentStatuses = [
      makeStatus({ kind: "claude", label: "Claude Code", version: "1.2.3" }),
    ];
    settingsState.disabledAgents = [];
    selectRemoteMachine({
      windows: [
        makeStatus({ kind: "claude", label: "Claude Code", version: "1.2.3", envKind: "posix" }),
      ],
      wsl: [],
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    render(<ModelOrderSection />);
    const claudeRow = screen
      .getByRole("button", { name: "Claude Code" })
      .closest<HTMLElement>(".content-surface-row");
    expect(claudeRow).not.toBeNull();
    fireEvent.contextMenu(claudeRow!);
    expect(
      within(screen.getByRole("menu")).getByRole("menuitem", { name: "Disable" }),
    ).toBeDisabled();
  });

  it("resets custom order and renders an empty-filter state when no providers match", () => {
    statusesState.agentStatuses = ["claude", "codex", "gemini", "opencode", "qoder", "pi"].map(
      (kind) => makeStatus({ kind, label: kind.toUpperCase(), version: "1.0.0" }),
    );
    settingsState.providerOrder = ["pi", "qoder"];
    settingsState.setProviderOrder.mockClear();

    render(<ModelOrderSection />);
    fireEvent.click(screen.getByRole("button", { name: "Reset order" }));
    expect(settingsState.setProviderOrder).toHaveBeenCalledWith([]);

    fireEvent.change(screen.getByRole("searchbox", { name: "Filter providers" }), {
      target: { value: "does-not-exist" },
    });
    expect(screen.getByText("No matching providers.")).toBeInTheDocument();
  });

  it("anchors the Filter providers input next to the Providers heading outside the right action group", () => {
    statusesState.agentStatuses = ["claude", "codex", "gemini", "opencode", "qoder", "pi"].map(
      (kind) => makeStatus({ kind, label: kind.toUpperCase(), version: "1.0.0" }),
    );
    settingsState.providerOrder = ["pi", "qoder"];

    render(<ModelOrderSection />);
    const providersHeading = screen.getByText("Providers");
    const filterInput = screen.getByRole("searchbox", { name: "Filter providers" });
    const resetButton = screen.getByRole("button", { name: "Reset order" });
    const filterLabel = filterInput.closest("label");

    expect(filterLabel).not.toBeNull();
    expect(providersHeading.nextElementSibling).toBe(filterLabel);
    expect(filterInput.closest(".ml-auto")).toBeNull();
    expect(resetButton.closest(".ml-auto")).not.toBeNull();
  });
});
