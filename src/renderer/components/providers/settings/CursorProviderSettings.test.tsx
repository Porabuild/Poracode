import { localProfileTransactionFixture } from "./localAgentProfiles.testFixtures";
import { act, fireEvent, screen } from "@testing-library/react";
import type { ChangeEvent, KeyboardEvent, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";

const toastMock = vi.hoisted(() => ({
  danger: vi.fn<(message: string) => void>(),
  success: vi.fn<(message: string) => void>(),
}));

vi.mock("@heroui/react", async () => {
  return {
    Button: (props: {
      children?: ReactNode;
      "aria-label"?: string;
      isDisabled?: boolean;
      isPending?: boolean;
      onPress?: () => void;
    }) => (
      <button
        type="button"
        aria-label={props["aria-label"]}
        disabled={props.isDisabled}
        data-pending={props.isPending || undefined}
        onClick={props.onPress}
      >
        {props.children}
      </button>
    ),
    toast: toastMock,
  };
});

vi.mock("@/renderer/components/common", async () => {
  const React = await import("react");
  return {
    Input: React.forwardRef<
      HTMLInputElement,
      {
        "aria-label"?: string;
        value: string;
        disabled?: boolean;
        placeholder?: string;
        onChange: (event: ChangeEvent<HTMLInputElement>) => void;
        onFocus?: () => void;
        onBlur?: () => void;
        onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
      }
    >((props, ref) => (
      <input
        ref={ref}
        aria-label={props["aria-label"]}
        value={props.value}
        disabled={props.disabled}
        placeholder={props.placeholder}
        onChange={props.onChange}
        onFocus={props.onFocus}
        onBlur={props.onBlur}
        onKeyDown={props.onKeyDown}
      />
    )),
    PixelLoader: () => <span data-testid="pixel-loader" />,
    // Destructive profile removal routes through the shared confirm dialog, so
    // the stub renders its real actions instead of swallowing them.
    ConfirmDialog: (props: {
      isOpen: boolean;
      title: string;
      body: ReactNode;
      confirmLabel: string;
      onConfirm: () => void;
      onClose: () => void;
    }) =>
      props.isOpen ? (
        <div role="alertdialog" aria-label={props.title}>
          <div>{props.body}</div>
          <button type="button" onClick={props.onConfirm}>
            {props.confirmLabel}
          </button>
          <button type="button" onClick={props.onClose}>
            Cancel
          </button>
        </div>
      ) : null,
  };
});

const bridgeMock = vi.hoisted(() => ({
  refreshAgentStatuses: vi.fn<(...args: unknown[]) => Promise<void>>(),
  getLatestAgentVersion:
    vi.fn<(payload: unknown) => Promise<{ version?: string; source?: string }>>(),
  setProfileEnvironment:
    vi.fn<
      (payload: { instanceId: string; environment: unknown }) => Promise<AgentInstanceConfig>
    >(),
  createProfile:
    vi.fn<
      (payload: {
        driver: string;
        id: string;
        displayName: string;
        environment?: unknown;
      }) => Promise<AgentInstanceConfig>
    >(),
}));
const flushSharedSettingsMock = vi.hoisted(() => vi.fn<() => Promise<void>>());
const setAgentSettingMock = vi.hoisted(() =>
  vi.fn<(agentKind: string, key: string, value: boolean | string) => void>(),
);
const setAgentSecretSettingMock = vi.hoisted(() =>
  vi.fn<(agentKind: string, key: string, value: string) => Promise<boolean>>(),
);
const setAgentInstanceMock = vi.hoisted(() => vi.fn<(instance: AgentInstanceConfig) => void>());
const removeAgentInstanceMock = vi.hoisted(() => vi.fn<(instanceId: string) => void>());
const runAgentInstallCommandMock = vi.hoisted(() =>
  vi.fn<
    (input: {
      label: string;
      command: unknown;
      onCommandComplete?: (exitCode: number) => void;
      purpose?: string;
    }) => boolean
  >(),
);

vi.mock("@/renderer/actions/agentLoginActions", () => ({
  runAgentInstallCommand: runAgentInstallCommandMock,
  runAgentLoginCommand: vi.fn<(input: unknown) => boolean>(() => true),
}));

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => ({ ...bridgeMock, ...localTransactions }),
  isMac: () => false,
  isWindows: () => false,
}));

vi.mock("@/renderer/state/sharedSettingsStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/state/sharedSettingsStore")>();
  return { ...actual, flushSharedSettings: flushSharedSettingsMock };
});

const pairedProfiles = vi.hoisted(() => ({
  read: vi.fn<
    (key: string | undefined) => { profiles: Record<string, AgentInstanceConfig> } | undefined
  >(),
  command: vi.fn<typeof import("@/renderer/state/pairedHostProfiles").commandPairedHostProfiles>(),
}));

vi.mock("@/renderer/state/pairedHostProfiles", () => ({
  usePairedHostProfiles: pairedProfiles.read,
  commandPairedHostProfiles: pairedProfiles.command,
}));

import { AgentSettingsHostProvider, createAgentSettingsHost } from "./AgentSettingsHostContext";
import { LOCAL_AGENT_MANAGEMENT_HOST } from "./agentManagementHost";
import { useCursorSdkPackageOperations } from "@/renderer/components/providers/cursor/sdkPackageOperation";
import { GrokProviderSettings } from "../grok/profileSettings";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";

const localTransactions = localProfileTransactionFixture(() => useSharedSettings.getState());
import { CursorProviderSettings } from "./CursorProviderSettings";
import { NATIVE_AGENT_REGISTRY_ENTRIES } from "../../../views/SettingsOverlay/parts/agentRegistryNative";
import type { AgentCapability, AgentInstanceConfig, AgentStatus } from "@/shared/contracts";

const runtimeCapabilities: AgentCapability = {
  models: [
    { id: "composer-2.5", label: "Composer 2.5" },
    { id: "gpt-5.6", label: "GPT-5.6" },
  ],
  efforts: ["low", "medium", "high"],
  modelEfforts: { "composer-2.5": [], "gpt-5.6": ["low", "medium", "high"] },
  contextSizes: [
    { id: "272k", label: "272K" },
    { id: "1m", label: "1M" },
  ],
  modelContextSizes: { "gpt-5.6": ["272k", "1m"] },
  fastModels: ["gpt-5.6"],
  thinkingModels: ["gpt-5.6"],
  modes: ["agent", "plan"],
  approvalPolicies: [],
  sandboxModes: [],
  supportsResume: true,
  supportsDirectInput: false,
  liveInputMode: "server",
  presentationMode: "gui",
  settingDefs: [],
};

const runtimeStatus: AgentStatus = {
  kind: "grok",
  label: "Grok Build",
  installed: true,
  authState: "authenticated",
  capabilities: runtimeCapabilities,
  runtimeVariants: {
    acp: {
      presentationMode: "gui",
      installed: true,
      authState: "authenticated",
      authUsesProviderLogin: true,
      capabilities: runtimeCapabilities,
    },
    sdk: {
      presentationMode: "gui",
      installed: true,
      version: "1.0.24",
      installationSource: "global-npm",
      authState: "authenticated",
      authUsesProviderLogin: false,
      capabilities: { ...runtimeCapabilities, runtimeLabel: "SDK" },
    },
  },
};

beforeEach(() => {
  pairedProfiles.read.mockReset();
  pairedProfiles.command.mockReset();
  bridgeMock.refreshAgentStatuses.mockReset().mockResolvedValue(undefined);
  // The SDK row only offers an update when npm publishes a newer supported
  // release than the detected one (1.0.24 in these fixtures).
  bridgeMock.getLatestAgentVersion
    .mockReset()
    .mockResolvedValue({ version: "1.5.3", source: "npm" });
  bridgeMock.setProfileEnvironment.mockReset().mockImplementation(async ({ instanceId }) => ({
    id: instanceId,
    driver: "grok",
    displayName: "Work",
    environment: { CURSOR_API_KEY: { value: "lc-safe:encrypted", sensitive: true } },
  }));
  bridgeMock.createProfile
    .mockReset()
    .mockImplementation(async ({ id, displayName, environment }) => ({
      id,
      driver: "grok",
      displayName,
      ...(environment
        ? { environment: { CURSOR_API_KEY: { value: "lc-safe:encrypted", sensitive: true } } }
        : {}),
    }));
  flushSharedSettingsMock.mockReset().mockResolvedValue(undefined);
  localTransactions.settingsTransactionMutate
    .mockReset()
    .mockImplementation(localTransactions.committed);
  setAgentSettingMock.mockReset();
  setAgentSecretSettingMock.mockReset().mockResolvedValue(true);
  setAgentInstanceMock.mockReset();
  removeAgentInstanceMock.mockReset();
  runAgentInstallCommandMock.mockReset().mockReturnValue(true);
  toastMock.danger.mockReset();
  toastMock.success.mockReset();
  useCursorSdkPackageOperations.setState({ pendingEnvKeys: new Set<string>() });
  useSharedSettings.setState({
    agentSettings: {},
    agentInstances: {},
    setAgentSetting: setAgentSettingMock,
    setAgentSecretSetting: setAgentSecretSettingMock,
    setAgentInstance: setAgentInstanceMock,
    removeAgentInstance: removeAgentInstanceMock,
  });
});

describe("CursorProviderSettings", () => {
  it("registers CLI, ACP, SDK and profiles on a single native provider", () => {
    const grok = NATIVE_AGENT_REGISTRY_ENTRIES.find((entry) => entry.id === "grok");
    expect(grok?.settingsPanel).toBe(GrokProviderSettings);
    expect(grok?.runtimeSlots?.runtimes.map(({ id }) => id)).toEqual(["acp", "sdk"]);
    expect(NATIVE_AGENT_REGISTRY_ENTRIES.some((entry) => entry.id === "cursor")).toBe(false);
  });

  it("offers SDK setup without legacy runtime selection", () => {
    render(<CursorProviderSettings agentKind="grok" wslDistros={[]} />);

    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(screen.queryByRole("button", { name: /sign in|logout|ACP/iu })).toBeNull();
    expect(screen.getByText("SDK")).toBeInTheDocument();
  });

  it("masks a saved API key", () => {
    useSharedSettings.setState({
      agentSettings: {
        grok: {
          structuredRuntime: "sdk",
          sdkApiKey: "lc-safe:encrypted",
        },
      },
    });

    render(<CursorProviderSettings agentKind="grok" statuses={[runtimeStatus]} wslDistros={[]} />);

    expect(screen.getByLabelText("Grok Build SDK API key")).toHaveValue("***********");
    expect(screen.queryByText(/package path/i)).not.toBeInTheDocument();
  });

  it("lists Grok Build profiles under the base provider and opens their settings", () => {
    const onOpenProfile = vi.fn<(kind: string) => void>();
    useSharedSettings.setState({
      agentInstances: {
        work: {
          id: "work",
          driver: "grok",
          displayName: "Work",
          environment: {
            CURSOR_API_KEY: { value: "lc-safe:encrypted", sensitive: true },
          },
        },
      },
    });

    render(
      <GrokProviderSettings
        agentKind="grok"
        statuses={[runtimeStatus]}
        wslDistros={[]}
        onOpenProfile={onOpenProfile}
      />,
    );

    const openButton = screen.getByRole("button", { name: "Open Work" });
    const chevron = openButton.querySelector("svg");
    expect(chevron).not.toBeNull();
    fireEvent.click(chevron!);
    expect(onOpenProfile).toHaveBeenCalledWith("grok:work");
    expect(screen.getAllByRole("button", { name: "Open Work" })).toHaveLength(1);
  });

  it("adds a Grok Build profile with a optional encrypted API key", async () => {
    const onOpenProfile = vi.fn<(kind: string) => void>();
    setAgentInstanceMock.mockImplementation((instance) => {
      useSharedSettings.setState((state) => ({
        agentInstances: { ...state.agentInstances, [instance.id]: instance },
      }));
    });
    let resolveRefresh!: () => void;
    bridgeMock.refreshAgentStatuses.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveRefresh = resolve;
      }),
    );
    useSharedSettings.setState({
      agentInstances: {},
    });
    render(
      <GrokProviderSettings
        agentKind="grok"
        statuses={[runtimeStatus]}
        wslDistros={[]}
        onOpenProfile={onOpenProfile}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Add profile" }));
    fireEvent.change(screen.getByLabelText("New profile name"), {
      target: { value: "Work" },
    });
    fireEvent.change(screen.getByLabelText("New profile SDK API key"), {
      target: { value: " profile-key " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create profile" }));

    await vi.waitFor(() => {
      expect(bridgeMock.createProfile).toHaveBeenCalledWith({
        driver: "grok",
        id: "work",
        displayName: "Work",
        environment: { CURSOR_API_KEY: { value: "profile-key", sensitive: true } },
      });
    });
    const openProfile = screen.getByRole("button", { name: "Open Work" });
    expect(openProfile).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remove profile Work" })).toBeDisabled();
    fireEvent.click(openProfile);
    expect(onOpenProfile).not.toHaveBeenCalled();
    resolveRefresh();
    await vi.waitFor(() => expect(onOpenProfile).toHaveBeenCalledWith("grok:work"));
    expect(bridgeMock.createProfile).toHaveBeenCalledTimes(1);
    expect(setAgentSettingMock).not.toHaveBeenCalled();
    expect(setAgentInstanceMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: "work", driver: "grok", displayName: "Work" }),
    );
  });

  it("does not offer a fake cancellation after profile creation starts", async () => {
    let resolveCreate!: (instance: AgentInstanceConfig) => void;
    bridgeMock.createProfile.mockReturnValueOnce(
      new Promise<AgentInstanceConfig>((resolve) => {
        resolveCreate = resolve;
      }),
    );
    render(<GrokProviderSettings agentKind="grok" statuses={[runtimeStatus]} wslDistros={[]} />);

    fireEvent.click(screen.getByRole("button", { name: "Add profile" }));
    fireEvent.change(screen.getByLabelText("New profile name"), { target: { value: "Work" } });
    fireEvent.change(screen.getByLabelText("New profile SDK API key"), {
      target: { value: "profile-key" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create profile" }));

    await vi.waitFor(() => expect(bridgeMock.createProfile).toHaveBeenCalledOnce());
    expect(screen.getByRole("button", { name: "Cancel new profile" })).toBeDisabled();
    expect(screen.getByLabelText("New profile name")).toBeDisabled();

    resolveCreate({ id: "work", driver: "grok", displayName: "Work" });
    await vi.waitFor(() => expect(screen.queryByLabelText("New profile name")).toBeNull());
  });

  it("gives each Grok Build profile remove button a distinct accessible name", () => {
    useSharedSettings.setState({
      agentInstances: {
        work: { id: "work", driver: "grok", displayName: "Work" },
        personal: { id: "personal", driver: "grok", displayName: "Personal" },
      },
    });

    render(<GrokProviderSettings agentKind="grok" statuses={[runtimeStatus]} wslDistros={[]} />);

    expect(screen.getByRole("button", { name: "Remove profile Work" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove profile Personal" })).toBeTruthy();
  });

  it("persists profile removal before refreshing the supervisor registry", async () => {
    const pending = Promise.withResolvers<void>();
    localTransactions.settingsTransactionMutate.mockImplementationOnce(async (input) => {
      await pending.promise;
      return localTransactions.committed(input);
    });
    useSharedSettings.setState({
      agentInstances: {
        work: { id: "work", driver: "grok", displayName: "Work" },
      },
    });
    render(<GrokProviderSettings agentKind="grok" statuses={[runtimeStatus]} wslDistros={[]} />);

    fireEvent.click(screen.getByRole("button", { name: "Remove profile Work" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await vi.waitFor(() => expect(localTransactions.settingsTransactionMutate).toHaveBeenCalled());
    expect(removeAgentInstanceMock).not.toHaveBeenCalled();
    expect(bridgeMock.refreshAgentStatuses).not.toHaveBeenCalled();

    pending.resolve();
    await vi.waitFor(() => expect(bridgeMock.refreshAgentStatuses).toHaveBeenCalled());
    expect(removeAgentInstanceMock).toHaveBeenCalledWith("work");
  });

  it("keeps profile-scoped settings when removal persistence fails", async () => {
    localTransactions.settingsTransactionMutate.mockRejectedValueOnce(new Error("write failed"));
    useSharedSettings.setState({
      agentInstances: {
        work: { id: "work", driver: "grok", displayName: "Work" },
      },
      agentSettings: { "cursor:work": { structuredRuntime: "sdk" } },
      providerOrder: ["cursor", "cursor:work"],
    });
    render(<GrokProviderSettings agentKind="grok" statuses={[runtimeStatus]} wslDistros={[]} />);

    fireEvent.click(screen.getByRole("button", { name: "Remove profile Work" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));

    await vi.waitFor(() => expect(toastMock.danger).toHaveBeenCalledWith("write failed"));
    const state = useSharedSettings.getState();
    expect(state.agentInstances.work?.displayName).toBe("Work");
    expect(state.agentSettings["cursor:work"]).toEqual({ structuredRuntime: "sdk" });
    expect(state.providerOrder).toEqual(["cursor", "cursor:work"]);
  });

  it("reports a removal refresh failure without claiming ordinary success", async () => {
    bridgeMock.refreshAgentStatuses.mockRejectedValueOnce(new Error("refresh failed"));
    useSharedSettings.setState({
      agentInstances: {
        work: { id: "work", driver: "grok", displayName: "Work" },
      },
    });
    render(<GrokProviderSettings agentKind="grok" statuses={[runtimeStatus]} wslDistros={[]} />);

    fireEvent.click(screen.getByRole("button", { name: "Remove profile Work" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));

    await vi.waitFor(() =>
      expect(toastMock.danger).toHaveBeenCalledWith(
        "Profile removed, but statuses could not be refreshed.",
      ),
    );
    expect(toastMock.success).not.toHaveBeenCalledWith("Profile removed.");
  });

  it("keeps API-key focus while typing in the add form", () => {
    render(<GrokProviderSettings agentKind="grok" statuses={[runtimeStatus]} wslDistros={[]} />);

    fireEvent.click(screen.getByRole("button", { name: "Add profile" }));
    const apiKey = screen.getByLabelText("New profile SDK API key");
    apiKey.focus();
    fireEvent.change(apiKey, { target: { value: "profile-key" } });

    expect(apiKey).toHaveFocus();
    expect(apiKey).toHaveValue("profile-key");
  });

  it("replaces a Grok Build profile key through the profile secret path", async () => {
    useSharedSettings.setState({
      agentInstances: {
        work: {
          id: "work",
          driver: "grok",
          displayName: "Work",
          environment: {
            CURSOR_API_KEY: { value: "lc-safe:encrypted", sensitive: true },
          },
        },
      },
    });
    const profileStatus = { ...runtimeStatus, kind: "grok:work", label: "Grok Build Work" };

    render(
      <GrokProviderSettings agentKind="grok:work" statuses={[profileStatus]} wslDistros={[]} />,
    );

    const field = screen.getByLabelText("Grok Build SDK API key");
    expect(field).toHaveValue("***********");
    expect(screen.queryByRole("radiogroup", { name: "Structured runtime" })).toBeNull();
    expect(screen.queryByRole("radio", { name: /ACP/ })).toBeNull();
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: " replacement-key " } });
    fireEvent.click(screen.getByRole("button", { name: "Save Grok Build SDK API key" }));

    await vi.waitFor(() => {
      expect(bridgeMock.setProfileEnvironment).toHaveBeenCalledWith({
        instanceId: "work",
        environment: { CURSOR_API_KEY: { value: "replacement-key", sensitive: true } },
      });
      expect(bridgeMock.refreshAgentStatuses).toHaveBeenCalledWith([], {
        agentKinds: ["grok:work"],
      });
    });
    expect(
      screen.getByRole("button", { name: "Remove Grok Build SDK API key" }),
    ).toBeInTheDocument();
  });

  it("confirms a saved profile key even when status refresh fails", async () => {
    bridgeMock.refreshAgentStatuses.mockRejectedValueOnce(new Error("refresh failed"));
    useSharedSettings.setState({
      agentInstances: {
        work: {
          id: "work",
          driver: "grok",
          displayName: "Work",
          environment: {
            CURSOR_API_KEY: { value: "lc-safe:encrypted", sensitive: true },
          },
        },
      },
    });
    render(
      <GrokProviderSettings
        agentKind="grok:work"
        statuses={[{ ...runtimeStatus, kind: "grok:work", label: "Grok Build Work" }]}
        wslDistros={[]}
      />,
    );

    const field = screen.getByLabelText("Grok Build SDK API key");
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: "replacement-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Grok Build SDK API key" }));

    await vi.waitFor(() => {
      expect(toastMock.success).toHaveBeenCalledWith("Grok Build SDK API key saved.");
      expect(toastMock.danger).toHaveBeenCalledWith("refresh failed");
    });
  });

  it("adds and clears a profile SDK key on the paired host while preserving its other environment", async () => {
    const otherCredential = { value: "lc-redacted", sensitive: true };
    const primary: AgentInstanceConfig = {
      id: "work",
      driver: "grok",
      displayName: "Remote Work",
      environment: { OTHER_CREDENTIAL: otherCredential },
    };
    const keyed: AgentInstanceConfig = {
      ...primary,
      environment: {
        ...primary.environment,
        CURSOR_API_KEY: { value: "lc-redacted", sensitive: true },
      },
    };
    useSharedSettings.setState({
      agentInstances: { work: { id: "work", driver: "grok", displayName: "Local Work" } },
    });
    let remote = primary;
    pairedProfiles.read.mockImplementation((key) =>
      key === "paired" ? { profiles: { work: remote } } : undefined,
    );
    pairedProfiles.command.mockImplementation(async (_key, command) => {
      if (command.kind === "set-environment") {
        remote = command.environment?.CURSOR_API_KEY ? keyed : primary;
      }
      return { profiles: { work: remote } };
    });
    const rediscoverAgents = vi.fn<typeof LOCAL_AGENT_MANAGEMENT_HOST.rediscoverAgents>();
    const host = createAgentSettingsHost({
      host: {
        ...LOCAL_AGENT_MANAGEMENT_HOST,
        key: "paired",
        connectionKey: "paired",
        isRemote: true,
        rediscoverAgents,
      },
      isOnline: true,
      wslDistros: [],
    });
    render(
      <AgentSettingsHostProvider host={host}>
        <GrokProviderSettings agentKind="grok:work" statuses={[]} wslDistros={[]} />
      </AgentSettingsHostProvider>,
    );

    expect(screen.getByLabelText("Profile name")).toHaveValue("Remote Work");
    const field = screen.getByLabelText("Grok Build SDK API key");
    expect(field).toHaveValue("");
    fireEvent.change(field, { target: { value: "added-sdk-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Grok Build SDK API key" }));
    const removeKey = await screen.findByRole("button", { name: "Remove Grok Build SDK API key" });
    await vi.waitFor(() => expect(removeKey).toBeEnabled());
    expect(field).toHaveValue("***********");
    expect(pairedProfiles.command).toHaveBeenNthCalledWith(1, "paired", {
      kind: "set-environment",
      instanceId: "work",
      environment: {
        OTHER_CREDENTIAL: otherCredential,
        CURSOR_API_KEY: { value: "added-sdk-key", sensitive: true },
      },
    });

    fireEvent.focus(field);
    fireEvent.blur(field);
    expect(field).toHaveValue("***********");
    expect(pairedProfiles.command).toHaveBeenCalledTimes(1);

    fireEvent.click(removeKey);
    await vi.waitFor(() => expect(field).toHaveValue(""));
    expect(pairedProfiles.command).toHaveBeenNthCalledWith(2, "paired", {
      kind: "set-environment",
      instanceId: "work",
      environment: { OTHER_CREDENTIAL: otherCredential },
    });
    await vi.waitFor(() => expect(rediscoverAgents).toHaveBeenCalledTimes(2));
    expect(rediscoverAgents).toHaveBeenCalledWith([], { agentKinds: ["grok:work"] });
    expect(bridgeMock.setProfileEnvironment).not.toHaveBeenCalled();
    expect(setAgentSettingMock).not.toHaveBeenCalled();
    expect(useSharedSettings.getState().agentInstances.work?.displayName).toBe("Local Work");
  });

  it("replaces the masked key on focus and restores the mask when left empty", () => {
    useSharedSettings.setState({
      agentSettings: { grok: { structuredRuntime: "sdk", sdkApiKey: "lc-safe:encrypted" } },
    });
    render(<CursorProviderSettings agentKind="grok" statuses={[runtimeStatus]} wslDistros={[]} />);

    const field = screen.getByLabelText("Grok Build SDK API key");
    fireEvent.focus(field);
    expect(field).toHaveValue("");
    fireEvent.blur(field);
    expect(field).toHaveValue("***********");
  });

  it("shows the installed SDK model controls and modes", () => {
    render(<CursorProviderSettings agentKind="grok" statuses={[runtimeStatus]} wslDistros={[]} />);

    expect(screen.getByText("Installed · Authenticated")).toBeInTheDocument();
    expect(screen.getByText("2 models · Modes: Work, Plan")).toBeInTheDocument();
    expect(screen.getByText("Authenticated")).toBeInTheDocument();
  });

  it("shows the SDK account email on the main SDK card", () => {
    const withEmail: AgentStatus = {
      ...runtimeStatus,
      runtimeVariants: {
        ...runtimeStatus.runtimeVariants,
        sdk: {
          ...runtimeStatus.runtimeVariants!.sdk!,
          providerMetadata: { authenticatedAs: "sdk@example.com" },
        },
      },
    };
    render(<CursorProviderSettings agentKind="grok" statuses={[withEmail]} wslDistros={[]} />);

    expect(screen.getByText("Installed · Authenticated · sdk@example.com")).toBeInTheDocument();
    expect(screen.getByText("Authenticated · sdk@example.com")).toBeInTheDocument();
  });

  it("shows the SDK account email on a Grok Build profile", () => {
    useSharedSettings.setState({
      agentInstances: {
        work: {
          id: "work",
          driver: "grok",
          displayName: "Work",
          environment: { CURSOR_API_KEY: { value: "lc-safe:encrypted", sensitive: true } },
        },
      },
    });
    const withEmail: AgentStatus = {
      ...runtimeStatus,
      kind: "grok:work",
      label: "Grok Build Work",
      runtimeVariants: {
        ...runtimeStatus.runtimeVariants,
        sdk: {
          ...runtimeStatus.runtimeVariants!.sdk!,
          providerMetadata: { authenticatedAs: "work@yieldmo.com" },
        },
      },
    };
    render(<GrokProviderSettings agentKind="grok:work" statuses={[withEmail]} wslDistros={[]} />);

    expect(screen.getAllByText("Authenticated · work@yieldmo.com").length).toBeGreaterThan(0);
  });

  it("refreshes the shared SDK after updating from a profile with a stale base status", async () => {
    useSharedSettings.setState({
      agentInstances: {
        work: {
          id: "work",
          driver: "grok",
          environment: { CURSOR_API_KEY: { value: "lc-safe:encrypted", sensitive: true } },
        },
      },
    });
    const profile = { ...runtimeStatus, kind: "grok:work" };
    const base = {
      ...runtimeStatus,
      runtimeVariants: { acp: runtimeStatus.runtimeVariants!.acp! },
    };
    render(
      <GrokProviderSettings
        agentKind="grok:work"
        statuses={[profile]}
        hostStatuses={[base, profile]}
        wslDistros={[]}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Update Grok Build SDK to v1.5.3" }));
    const updated = {
      ...runtimeStatus,
      runtimeVariants: {
        ...runtimeStatus.runtimeVariants,
        sdk: { ...runtimeStatus.runtimeVariants!.sdk!, version: "1.5.3" },
      },
    };
    bridgeMock.refreshAgentStatuses.mockResolvedValueOnce({
      windows: [updated, { ...updated, kind: profile.kind }],
      wsl: [],
      fromCache: false,
    } as never);
    await act(async () => runAgentInstallCommandMock.mock.calls[0]![0].onCommandComplete?.(0));

    expect(bridgeMock.refreshAgentStatuses).toHaveBeenCalledWith([], {
      agentKinds: ["grok", "grok:work"],
    });
    expect(toastMock.success).toHaveBeenCalledWith("Grok Build SDK updated to v1.5.3.");
    expect(toastMock.danger).not.toHaveBeenCalled();
  });

  it("uses the environment with the installed SDK", async () => {
    const acpOnly: AgentStatus = {
      ...runtimeStatus,
      runtimeVariants: {
        acp: runtimeStatus.runtimeVariants!.acp!,
        sdk: {
          ...runtimeStatus.runtimeVariants!.sdk!,
          installed: false,
          authState: "unknown",
          capabilities: { ...runtimeCapabilities, models: [] },
        },
      },
    };
    const sdkOnly: AgentStatus = {
      ...runtimeStatus,
      runtimeVariants: {
        acp: {
          ...runtimeStatus.runtimeVariants!.acp!,
          installed: false,
          authState: "unknown",
          capabilities: { ...runtimeCapabilities, models: [] },
        },
        sdk: runtimeStatus.runtimeVariants!.sdk!,
      },
    };

    render(
      <CursorProviderSettings
        agentKind="grok"
        statuses={[acpOnly, sdkOnly]}
        wslDistros={["Ubuntu"]}
      />,
    );

    expect(
      await screen.findByText(
        (_, element) => element?.textContent === "@cursor/sdk · v1.0.24 → v1.5.3",
      ),
    ).toBeInTheDocument();
  });

  it("shows the separately detected SDK version and runs its package update", async () => {
    useSharedSettings.setState({
      agentInstances: {
        work: {
          id: "work",
          driver: "grok",
          displayName: "Work",
          environment: {
            CURSOR_API_KEY: { value: "lc-safe:encrypted", sensitive: true },
          },
        },
      },
    });
    render(<CursorProviderSettings agentKind="grok" statuses={[runtimeStatus]} wslDistros={[]} />);

    expect(
      await screen.findByText(
        (_, element) => element?.textContent === "@cursor/sdk · v1.0.24 → v1.5.3",
      ),
    ).toBeInTheDocument();
    const updateButton = await vi.waitFor(() =>
      screen.getByRole("button", { name: "Update Grok Build SDK to v1.5.3" }),
    );
    expect(updateButton).toHaveTextContent("v1.5.3");
    fireEvent.click(updateButton);

    expect(runAgentInstallCommandMock).toHaveBeenCalledWith(
      expect.objectContaining({
        label: "Update Grok Build SDK",
        purpose: "update",
      }),
    );
    const input = runAgentInstallCommandMock.mock.calls[0]![0];
    const command = input.command as (project: {
      id: string;
      name: string;
      location: { kind: "windows"; path: string };
      createdAt: string;
    }) => string;
    expect(
      command({
        id: "project",
        name: "Project",
        location: { kind: "windows", path: "C:\\repo" },
        createdAt: "2026-07-27T00:00:00.000Z",
      }),
    ).toContain("npm install -g '@cursor/sdk@1.5.3'");
    bridgeMock.refreshAgentStatuses.mockResolvedValueOnce({
      windows: [
        {
          ...runtimeStatus,
          runtimeVariants: {
            ...runtimeStatus.runtimeVariants,
            sdk: { ...runtimeStatus.runtimeVariants!.sdk!, version: "1.5.3" },
          },
        },
      ],
      wsl: [],
      fromCache: false,
    } as never);
    await act(async () => input.onCommandComplete?.(0));
    await vi.waitFor(() =>
      expect(bridgeMock.refreshAgentStatuses).toHaveBeenCalledWith([], {
        agentKinds: ["grok", "grok:work"],
      }),
    );
    expect(toastMock.success).toHaveBeenCalledWith("Grok Build SDK updated to v1.5.3.");
    expect(toastMock.danger).not.toHaveBeenCalled();
  });

  it("keeps the SDK update pending across a remount while detection catches up", async () => {
    useSharedSettings.setState({
      agentInstances: {
        work: {
          id: "work",
          driver: "grok",
          displayName: "Work",
          environment: {
            CURSOR_API_KEY: { value: "lc-safe:encrypted", sensitive: true },
          },
        },
      },
    });
    let resolveRefresh!: (response: unknown) => void;
    bridgeMock.refreshAgentStatuses.mockReturnValueOnce(
      new Promise<unknown>((resolve) => {
        resolveRefresh = resolve;
      }) as never,
    );
    const first = render(
      <CursorProviderSettings agentKind="grok" statuses={[runtimeStatus]} wslDistros={[]} />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Update Grok Build SDK to v1.5.3" }));
    expect(runAgentInstallCommandMock).toHaveBeenCalledTimes(1);
    const input = runAgentInstallCommandMock.mock.calls[0]![0];
    await act(async () => input.onCommandComplete?.(0));

    // The main `cursor` status re-detects slowly; remounting (navigation to
    // another settings surface and back) must not offer a second update.
    first.unmount();
    const second = render(
      <CursorProviderSettings agentKind="grok" statuses={[runtimeStatus]} wslDistros={[]} />,
    );
    const pendingButton = await screen.findByRole("button", {
      name: "Update Grok Build SDK to v1.5.3",
    });
    expect(pendingButton).toHaveAttribute("data-pending");
    expect(pendingButton).toHaveTextContent("Updating");
    fireEvent.click(pendingButton);
    expect(runAgentInstallCommandMock).toHaveBeenCalledTimes(1);

    const freshStatus: AgentStatus = {
      ...runtimeStatus,
      runtimeVariants: {
        ...runtimeStatus.runtimeVariants,
        sdk: { ...runtimeStatus.runtimeVariants!.sdk!, version: "1.5.3" },
      },
    };
    await act(async () => resolveRefresh({ windows: [freshStatus], wsl: [], fromCache: false }));
    await vi.waitFor(() =>
      expect(toastMock.success).toHaveBeenCalledWith("Grok Build SDK updated to v1.5.3."),
    );
    expect(useCursorSdkPackageOperations.getState().pendingEnvKeys.size).toBe(0);

    second.unmount();
    render(<CursorProviderSettings agentKind="grok" statuses={[freshStatus]} wslDistros={[]} />);
    expect(screen.queryByRole("button", { name: /Update Grok Build SDK/u })).toBeNull();
  });

  it("clears the shared SDK update pending state on a non-zero exit", async () => {
    render(<CursorProviderSettings agentKind="grok" statuses={[runtimeStatus]} wslDistros={[]} />);

    fireEvent.click(await screen.findByRole("button", { name: "Update Grok Build SDK to v1.5.3" }));
    const input = runAgentInstallCommandMock.mock.calls[0]![0];
    await act(async () => input.onCommandComplete?.(1));

    const button = screen.getByRole("button", { name: "Update Grok Build SDK to v1.5.3" });
    expect(button).not.toHaveAttribute("data-pending");
    expect(toastMock.danger).toHaveBeenCalledWith("Unable to update Grok Build SDK.");
    expect(useCursorSdkPackageOperations.getState().pendingEnvKeys.size).toBe(0);
  });

  it("does not treat another environment's SDK version as this update", async () => {
    const wslStatus: AgentStatus = {
      ...runtimeStatus,
      envKind: "wsl",
      envDistro: "Ubuntu",
      runtimeVariants: {
        ...runtimeStatus.runtimeVariants,
        sdk: {
          ...runtimeStatus.runtimeVariants!.sdk!,
          version: "1.0.38",
        },
      },
    };
    render(<CursorProviderSettings agentKind="grok" statuses={[wslStatus]} wslDistros={[]} />);

    fireEvent.click(await screen.findByRole("button", { name: "Update Grok Build SDK to v1.5.3" }));
    const input = runAgentInstallCommandMock.mock.calls[0]![0];
    bridgeMock.refreshAgentStatuses.mockResolvedValueOnce({
      windows: [
        {
          ...runtimeStatus,
          runtimeVariants: {
            ...runtimeStatus.runtimeVariants,
            sdk: { ...runtimeStatus.runtimeVariants!.sdk!, version: "1.5.3" },
          },
        },
      ],
      wsl: [wslStatus],
      fromCache: false,
    } as never);
    await act(async () => input.onCommandComplete?.(0));

    await vi.waitFor(() =>
      expect(toastMock.danger).toHaveBeenCalledWith("Unable to update Grok Build SDK."),
    );
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it("hides the SDK update button when the newest supported release is installed", async () => {
    const upToDateStatus: AgentStatus = {
      ...runtimeStatus,
      runtimeVariants: {
        ...runtimeStatus.runtimeVariants,
        sdk: {
          ...runtimeStatus.runtimeVariants!.sdk!,
          version: "1.0.26",
        },
      },
    };
    bridgeMock.getLatestAgentVersion.mockResolvedValue({ version: "1.0.26", source: "npm" });
    render(<CursorProviderSettings agentKind="grok" statuses={[upToDateStatus]} wslDistros={[]} />);

    await vi.waitFor(() => expect(bridgeMock.getLatestAgentVersion).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /Update Grok Build SDK/u })).toBeNull();
  });

  it("hides the SDK update button when the version probe fails", async () => {
    bridgeMock.getLatestAgentVersion.mockRejectedValue(new Error("offline"));
    render(<CursorProviderSettings agentKind="grok" statuses={[runtimeStatus]} wslDistros={[]} />);

    await vi.waitFor(() => expect(bridgeMock.getLatestAgentVersion).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /Update Grok Build SDK/u })).toBeNull();
  });

  it("offers SDK installation when the package is not detected", () => {
    const withoutSdk: AgentStatus = {
      ...runtimeStatus,
      runtimeVariants: {
        ...runtimeStatus.runtimeVariants,
        sdk: {
          ...runtimeStatus.runtimeVariants!.sdk!,
          installed: false,
          authState: "missing",
        },
      },
    };
    render(<CursorProviderSettings agentKind="grok" statuses={[withoutSdk]} wslDistros={[]} />);

    fireEvent.click(screen.getByRole("button", { name: "Install Grok Build SDK" }));
    expect(runAgentInstallCommandMock).toHaveBeenCalledWith(
      expect.objectContaining({
        label: "Install Grok Build SDK",
      }),
    );
  });

  it("keeps profile management outside the SDK section", () => {
    useSharedSettings.setState({
      agentInstances: { work: { id: "work", driver: "grok", displayName: "Work" } },
    });
    render(<CursorProviderSettings agentKind="grok" statuses={[runtimeStatus]} wslDistros={[]} />);
    expect(screen.queryByRole("button", { name: "Add profile" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Open Work" })).toBeNull();
  });

  it("saves an SDK API key through the encrypted setting path and refreshes detection", async () => {
    const missingSdkAuth: AgentStatus = {
      ...runtimeStatus,
      runtimeVariants: {
        ...runtimeStatus.runtimeVariants,
        sdk: {
          ...runtimeStatus.runtimeVariants!.sdk!,
          authState: "missing",
          capabilities: { ...runtimeCapabilities, models: [] },
        },
      },
    };
    render(<CursorProviderSettings agentKind="grok" statuses={[missingSdkAuth]} wslDistros={[]} />);

    fireEvent.change(screen.getByLabelText("Grok Build SDK API key"), {
      target: { value: " cursor-secret " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Grok Build SDK API key" }));

    await vi.waitFor(() => {
      expect(setAgentSecretSettingMock).toHaveBeenCalledWith("grok", "sdkApiKey", "cursor-secret");
      expect(bridgeMock.refreshAgentStatuses).toHaveBeenCalled();
    });
    expect(screen.getByText("Installed · API key required")).toBeInTheDocument();
    expect(toastMock.success).toHaveBeenCalledWith("Grok Build SDK API key saved.");
  });
  it("submits the add form from Enter in either field", async () => {
    render(<GrokProviderSettings agentKind="grok" statuses={[runtimeStatus]} wslDistros={[]} />);

    fireEvent.click(screen.getByRole("button", { name: "Add profile" }));
    fireEvent.change(screen.getByLabelText("New profile name"), {
      target: { value: "Work" },
    });
    const apiKey = screen.getByLabelText("New profile SDK API key");
    fireEvent.change(apiKey, { target: { value: "profile-key" } });
    fireEvent.keyDown(apiKey, { key: "Enter" });

    await vi.waitFor(() =>
      expect(bridgeMock.createProfile).toHaveBeenCalledWith({
        driver: "grok",
        id: "work",
        displayName: "Work",
        environment: { CURSOR_API_KEY: { value: "profile-key", sensitive: true } },
      }),
    );
  });

  it("blocks a duplicate profile name instead of creating a second identical row", () => {
    useSharedSettings.setState({
      agentInstances: { work: { id: "work", driver: "grok", displayName: "Work" } },
    });
    render(<GrokProviderSettings agentKind="grok" statuses={[runtimeStatus]} wslDistros={[]} />);

    fireEvent.click(screen.getByRole("button", { name: "Add profile" }));
    fireEvent.change(screen.getByLabelText("New profile name"), {
      target: { value: " work " },
    });
    fireEvent.change(screen.getByLabelText("New profile SDK API key"), {
      target: { value: "profile-key" },
    });

    expect(screen.getByText("A profile with this name already exists.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create profile" })).toBeDisabled();
    fireEvent.keyDown(screen.getByLabelText("New profile SDK API key"), { key: "Enter" });
    expect(bridgeMock.createProfile).not.toHaveBeenCalled();
  });

  it("creates a CLI and ACP profile without a key or runtime setting", async () => {
    render(<GrokProviderSettings agentKind="grok" statuses={[]} wslDistros={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "Add profile" }));
    const name = screen.getByLabelText("New profile name");
    fireEvent.change(name, { target: { value: "Work" } });
    fireEvent.keyDown(name, { key: "Enter" });
    await vi.waitFor(() =>
      expect(bridgeMock.createProfile).toHaveBeenCalledWith({
        driver: "grok",
        id: "work",
        displayName: "Work",
      }),
    );
    expect(setAgentSettingMock).not.toHaveBeenCalled();
  });

  it("keeps a profile until its removal is confirmed", () => {
    useSharedSettings.setState({
      agentInstances: { work: { id: "work", driver: "grok", displayName: "Work" } },
    });
    render(<GrokProviderSettings agentKind="grok" statuses={[runtimeStatus]} wslDistros={[]} />);

    fireEvent.click(screen.getByRole("button", { name: "Remove profile Work" }));
    expect(removeAgentInstanceMock).not.toHaveBeenCalled();
    expect(screen.getByRole("alertdialog", { name: "Remove profile?" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(removeAgentInstanceMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Remove profile Work" })).toBeTruthy();
  });

  it("labels each profile row with its eligible runtimes", () => {
    useSharedSettings.setState({
      agentInstances: {
        work: {
          id: "work",
          driver: "grok",
          displayName: "Work",
          environment: { CURSOR_API_KEY: { value: "lc-safe:encrypted", sensitive: true } },
        },
        personal: { id: "personal", driver: "grok", displayName: "Personal" },
      },
      agentSettings: { "cursor:personal": { structuredRuntime: "acp" } },
    });
    render(<GrokProviderSettings agentKind="grok" statuses={[runtimeStatus]} wslDistros={[]} />);

    const rowText = screen.getAllByRole("button").map((button) => button.textContent);
    expect(rowText).toContain("PersonalCLI and ACP");
    expect(rowText).toContain("WorkCLI, ACP and SDK");
  });

  it("renames a profile without changing its key and refreshes its unified status", async () => {
    const environment = { CURSOR_API_KEY: { value: "lc-safe:encrypted", sensitive: true } };
    useSharedSettings.setState({
      agentInstances: { work: { id: "work", driver: "grok", displayName: "Work", environment } },
    });
    const profileStatus = { ...runtimeStatus, kind: "grok:work", label: "Grok Build Work" };
    render(
      <GrokProviderSettings agentKind="grok:work" statuses={[profileStatus]} wslDistros={[]} />,
    );

    const nameField = screen.getByLabelText("Profile name");
    expect(nameField).toHaveValue("Work");
    fireEvent.change(nameField, { target: { value: " Day job " } });
    fireEvent.keyDown(nameField, { key: "Enter" });

    await vi.waitFor(() => expect(toastMock.success).toHaveBeenCalledWith("Profile renamed."));
    expect(setAgentInstanceMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: "work", displayName: "Day job", environment }),
    );
    expect(bridgeMock.refreshAgentStatuses).toHaveBeenCalledWith([], {
      agentKinds: ["grok:work"],
    });
  });

  it("reports the profile key's detected auth state instead of restating the section", () => {
    useSharedSettings.setState({
      agentInstances: {
        work: {
          id: "work",
          driver: "grok",
          displayName: "Work",
          environment: { CURSOR_API_KEY: { value: "lc-safe:encrypted", sensitive: true } },
        },
      },
    });
    const unauthenticated: AgentStatus = {
      ...runtimeStatus,
      kind: "grok:work",
      label: "Grok Build Work",
      runtimeVariants: {
        ...runtimeStatus.runtimeVariants,
        sdk: { ...runtimeStatus.runtimeVariants!.sdk!, authState: "missing" },
      },
    };
    render(
      <GrokProviderSettings agentKind="grok:work" statuses={[unauthenticated]} wslDistros={[]} />,
    );

    expect(screen.queryByText("Separate API key")).toBeNull();
    expect(screen.getAllByText("API key required").length).toBeGreaterThan(0);
  });
});
