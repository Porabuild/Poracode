import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import type { AgentCapability, AgentStatus } from "@/shared/contracts";
import type { MachineDescriptor } from "@/renderer/state/machines";
import { dynamicActivate } from "@/renderer/i18n/i18n";
import { useAgentStatusesStore } from "@/renderer/state/agentStatusesStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { ModelVisibilitySection } from "./ModelVisibilitySection";

const envMocks = vi.hoisted(() => ({
  mobile: false,
  catalogBuildCount: 0,
  machine: {
    id: "local",
    kind: "local" as MachineDescriptor["kind"],
    label: "Local",
    status: "online" as MachineDescriptor["status"],
    ref: { host: "local" as const, env: { kind: "native" as const } },
  } as MachineDescriptor,
}));

vi.mock("./modelVisibilityCatalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./modelVisibilityCatalog")>();
  return {
    ...actual,
    buildProviderVisibilityCatalog: (
      ...args: Parameters<typeof actual.buildProviderVisibilityCatalog>
    ) => {
      envMocks.catalogBuildCount += 1;
      return actual.buildProviderVisibilityCatalog(...args);
    },
  };
});

vi.mock("@/renderer/state/machines", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/state/machines")>();
  return {
    ...actual,
    useSelectedMachine: () => envMocks.machine,
  };
});

vi.mock("@/renderer/components/common/ResponsiveMenuSurface", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/renderer/components/common/ResponsiveMenuSurface")>();
  return {
    ...actual,
    useResponsiveMenu: () => ({ mobile: envMocks.mobile, stackSubmenus: false }),
  };
});

function makeCapabilities(overrides: Partial<AgentCapability> = {}): AgentCapability {
  return {
    models: [{ id: "m1", label: "Model 1" }],
    efforts: [],
    modelEfforts: {},
    modes: ["agent"],
    approvalPolicies: [],
    sandboxModes: [],
    supportsResume: true,
    supportsDirectInput: true,
    liveInputMode: "terminal",
    presentationMode: "terminal",
    settingDefs: [],
    ...overrides,
  };
}

function makeOrbitDualAgent(): AgentStatus {
  return {
    kind: "orbit",
    label: "Orbit",
    installed: true,
    authState: "authenticated",
    capabilities: makeCapabilities({
      presentationModes: ["terminal", "gui"],
      models: [
        { id: "shared-model", label: "Shared Model" },
        { id: "cli-only-model", label: "CLI Only Model" },
      ],
      presentationCapabilities: {
        gui: {
          presentationMode: "gui",
          liveInputMode: "server",
          models: [
            { id: "shared-model", label: "Shared Model" },
            { id: "chat-only-model", label: "Chat Only Model" },
          ],
        },
      },
    }),
    runtimeVariants: {
      cli: {
        presentationMode: "terminal",
        installed: true,
        authState: "authenticated",
        authUsesProviderLogin: true,
        capabilities: makeCapabilities({
          runtimeLabel: "CLI",
          presentationMode: "terminal",
          presentationModes: ["terminal"],
          models: [
            { id: "shared-model", label: "Shared Model" },
            { id: "cli-only-model", label: "CLI Only Model" },
          ],
        }),
      },
      acp: {
        presentationMode: "gui",
        installed: true,
        authState: "authenticated",
        authUsesProviderLogin: true,
        capabilities: makeCapabilities({
          runtimeLabel: "ACP",
          showRuntimeLabelInPicker: false,
          presentationMode: "gui",
          presentationModes: ["gui"],
          liveInputMode: "server",
          models: [
            { id: "shared-model", label: "Shared Model" },
            { id: "chat-only-model", label: "Chat Only Model" },
          ],
        }),
      },
    },
  };
}

describe("ModelVisibilitySection", () => {
  beforeEach(() => {
    envMocks.mobile = false;
    envMocks.machine = {
      id: "local",
      kind: "local",
      label: "Local",
      status: "online",
      ref: { host: "local", env: { kind: "native" } },
    };
    useAgentStatusesStore.setState({ agentStatuses: [], wslAgentStatuses: [] });
    useRemoteServersStore.setState({ servers: [], runtime: {} });
    useSharedSettings.setState({
      hiddenModels: {},
      providerOrder: [],
      machineScopeModes: {
        providerOrder: "synced",
        hiddenModels: "synced",
        disabledAgents: "synced",
      },
      machineSettings: {},
    });
  });

  afterEach(async () => {
    await act(async () => {
      await dynamicActivate("en");
    });
  });

  it("deduplicates multi-surface CLI and Chat providers, honors providerOrder, and scopes surface tabs", async () => {
    const dualSurfaceAgent = makeOrbitDualAgent();
    const singleSurfaceAgent: AgentStatus = {
      kind: "nova",
      label: "Nova",
      installed: true,
      authState: "authenticated",
      capabilities: makeCapabilities({
        models: [
          { id: "nova-pro", label: "Nova Pro" },
          { id: "nova-mini", label: "Nova Mini" },
        ],
      }),
    };

    useAgentStatusesStore.setState({
      agentStatuses: [singleSurfaceAgent, dualSurfaceAgent],
    });
    useSharedSettings.setState({
      providerOrder: ["orbit", "nova"],
    });

    render(<ModelVisibilitySection />);

    // Unique total across Orbit (3 unique models, not 4) + Nova (2 models) = 5.
    const trigger = screen.getByRole("button", { name: "Visible models" });
    expect(trigger).toHaveTextContent("5 / 5");
    fireEvent.click(trigger);

    const rail = await screen.findByRole("group", { name: "Providers" });
    const railButtons = within(rail).getAllByRole("button");
    expect(railButtons).toHaveLength(2);
    expect(railButtons[0]).toHaveTextContent(/Orbit.*3\/3/);
    expect(railButtons[1]).toHaveTextContent(/Nova.*2\/2/);

    // Surface tabs appear for multi-surface Orbit and support Left/Right arrow roving.
    const surfaceTabs = screen.getByRole("tablist", { name: "Model surface" });
    const tabs = within(surfaceTabs).getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual(["All3", "CLI2", "ACP2"]);
    expect(tabs[0]).toHaveAttribute("tabIndex", "0");
    expect(tabs[1]).toHaveAttribute("tabIndex", "-1");

    // In All view, Shared Model appears once; surface-specific models carry their badge.
    const listbox = screen.getByRole("listbox", { name: "Visible models" });
    expect(listbox).toHaveAttribute("aria-multiselectable", "true");
    expect(within(listbox).getAllByRole("option")).toHaveLength(3);
    expect(within(listbox).getByText("CLI")).toBeInTheDocument();
    expect(within(listbox).getByText("ACP")).toBeInTheDocument();

    // Toggling Shared Model in All view hides it on both CLI and ACP surfaces.
    fireEvent.click(within(listbox).getByRole("option", { name: /Shared Model/ }));
    expect(useSharedSettings.getState().hiddenModels).toEqual({
      orbit: ["shared-model"],
      "orbit-acp": ["shared-model"],
    });

    // ArrowRight on the active surface tab moves to CLI, then ArrowRight again moves to ACP.
    fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
    fireEvent.keyDown(within(surfaceTabs).getAllByRole("tab")[1]!, { key: "ArrowRight" });
    expect(screen.getByRole("checkbox", { name: "Orbit · ACP" })).toBeInTheDocument();

    fireEvent.click(within(listbox).getByRole("option", { name: /Shared Model/ }));
    expect(useSharedSettings.getState().hiddenModels).toEqual({
      orbit: ["shared-model"],
      "orbit-acp": [],
    });

    // Switching to single-surface Nova hides the surface tab bar.
    fireEvent.click(within(rail).getByRole("button", { name: /Nova/ }));
    expect(screen.queryByRole("tablist", { name: "Model surface" })).toBeNull();
  });

  it("supports keyboard ArrowDown/ArrowUp/Space navigation, search scope reset on backspace, and single-provider surface search", async () => {
    const orbit = makeOrbitDualAgent();
    useAgentStatusesStore.setState({ agentStatuses: [orbit] });

    const { rerender } = render(<ModelVisibilitySection />);
    fireEvent.click(screen.getByRole("button", { name: "Visible models" }));

    // Single-provider search keeps surface tabs and respects the selected surface.
    const surfaceTabs = await screen.findByRole("tablist", { name: "Model surface" });
    fireEvent.click(within(surfaceTabs).getByRole("tab", { name: /ACP/ }));
    const searchInput = screen.getByRole("textbox", { name: "Search models" });
    await act(async () => {
      fireEvent.change(searchInput, { target: { value: "shared" } });
    });
    expect(screen.getByRole("tablist", { name: "Model surface" })).toBeInTheDocument();

    // ArrowDown from search focuses the first option; Space toggles only ACP's key.
    fireEvent.keyDown(searchInput, { key: "ArrowDown" });
    const focusedOption = document.activeElement as HTMLElement;
    expect(focusedOption).toHaveAttribute("role", "option");
    fireEvent.keyDown(focusedOption, { key: " " });
    expect(useSharedSettings.getState().hiddenModels).toEqual({ "orbit-acp": ["shared-model"] });

    // Add a second provider, scope search to Orbit, backspace query to "", and verify scope resets to All.
    await act(async () => {
      fireEvent.change(searchInput, { target: { value: "" } });
    });
    const peer: AgentStatus = {
      kind: "peer",
      label: "Peer Agent",
      installed: true,
      authState: "authenticated",
      capabilities: makeCapabilities({
        models: [{ id: "peer-shared", label: "Shared Model" }],
      }),
    };
    act(() => {
      useAgentStatusesStore.setState({ agentStatuses: [orbit, peer] });
    });
    rerender(<ModelVisibilitySection />);

    await act(async () => {
      fireEvent.change(searchInput, { target: { value: "shared" } });
    });
    const searchRail = screen.getByRole("group", { name: "Providers" });
    fireEvent.click(within(searchRail).getByRole("button", { name: /Orbit/ }));
    await act(async () => {
      fireEvent.change(searchInput, { target: { value: "" } });
    });
    await act(async () => {
      fireEvent.change(searchInput, { target: { value: "shared" } });
    });

    // Both providers appear in cross-provider results because clearing reset searchScopeKind.
    const listbox = screen.getByRole("listbox", { name: "Visible models" });
    expect(within(listbox).getByRole("group", { name: "Orbit" })).toBeInTheDocument();
    expect(within(listbox).getByRole("group", { name: "Peer Agent" })).toBeInTheDocument();
  });

  it("scopes providers and model catalogs to the selected native, WSL, or remote machine", () => {
    const winClaude: AgentStatus = {
      kind: "claude",
      label: "Claude Code",
      installed: true,
      authState: "authenticated",
      envKind: "windows",
      capabilities: makeCapabilities({ models: [{ id: "win-model", label: "Win Model" }] }),
    };
    const ubuntuClaude: AgentStatus = {
      kind: "claude",
      label: "Claude Code",
      installed: true,
      authState: "authenticated",
      envKind: "wsl",
      envDistro: "Ubuntu",
      capabilities: makeCapabilities({
        models: [
          { id: "ubuntu-1", label: "Ubuntu 1" },
          { id: "ubuntu-2", label: "Ubuntu 2" },
        ],
      }),
    };
    const wslOnlyFx: AgentStatus = {
      kind: "fx",
      label: "fx",
      installed: true,
      authState: "authenticated",
      envKind: "wsl",
      envDistro: "Ubuntu",
      capabilities: makeCapabilities({ models: [{ id: "fx-1", label: "FX 1" }] }),
    };

    useAgentStatusesStore.setState({
      agentStatuses: [winClaude],
      wslAgentStatuses: [ubuntuClaude, wslOnlyFx],
    });

    const { rerender } = render(<ModelVisibilitySection />);
    // Native local machine sees only Windows Claude (1 model), not WSL-only fx.
    expect(screen.getByRole("button", { name: "Visible models" })).toHaveTextContent("1 / 1");

    // Selecting WSL Ubuntu switches to Ubuntu's Claude (2 models) + WSL-only fx (1 model) = 3.
    envMocks.machine = {
      id: "local/wsl:Ubuntu",
      kind: "local-wsl",
      label: "Ubuntu",
      wslDistro: "Ubuntu",
      status: "online",
      ref: { host: "local", env: { kind: "wsl", distro: "Ubuntu" } },
    };
    rerender(<ModelVisibilitySection />);
    expect(screen.getByRole("button", { name: "Visible models" })).toHaveTextContent("3 / 3");

    // The browser's local entry represents its connected host and uses that host's live inventory.
    useRemoteServersStore.setState({
      runtime: {
        studio: {
          status: "online",
          projects: [],
          threads: [],
          agentStatuses: { windows: [], wsl: [ubuntuClaude], updatedAt: "2026-01-01T00:00:00Z" },
        },
      },
    });
    envMocks.machine = { ...envMocks.machine, desktopId: "studio" };
    rerender(<ModelVisibilitySection />);
    expect(screen.getByRole("button", { name: "Visible models" })).toHaveTextContent("2 / 2");
  });

  it("disambiguates the 'All' filter chip in Japanese so it translates to 'すべて' rather than '全期間'", async () => {
    await act(async () => {
      await dynamicActivate("ja");
    });
    useAgentStatusesStore.setState({ agentStatuses: [makeOrbitDualAgent()] });

    render(<ModelVisibilitySection />);
    fireEvent.click(screen.getByRole("button", { name: "可視モデル" }));

    const surfaceTabs = await screen.findByRole("tablist");
    const firstTab = within(surfaceTabs).getAllByRole("tab")[0]!;
    expect(firstTab).toHaveTextContent("すべて");
    expect(firstTab).not.toHaveTextContent("全期間");
  });

  it("renders a compact bottom sheet with non-orphaned provider chips on mobile", async () => {
    envMocks.mobile = true;
    const peer: AgentStatus = {
      kind: "nova",
      label: "Nova",
      installed: true,
      authState: "authenticated",
      capabilities: makeCapabilities({ models: [{ id: "nova-shared", label: "Shared Model" }] }),
    };
    useAgentStatusesStore.setState({ agentStatuses: [makeOrbitDualAgent(), peer] });

    render(<ModelVisibilitySection />);
    fireEvent.click(screen.getByRole("button", { name: "Visible models" }));

    const strip = await screen.findByRole("group", { name: "Providers" });
    expect(within(strip).getAllByRole("button")).toHaveLength(2);

    const searchInput = screen.getByRole("textbox", { name: "Search models" });
    await act(async () => {
      fireEvent.change(searchInput, { target: { value: "shared" } });
    });
    const searchStrip = screen.getByRole("group", { name: "Providers" });
    expect(within(searchStrip).queryAllByRole("tab")).toHaveLength(0);
    expect(within(searchStrip).getAllByRole("button")).toHaveLength(3);
  });

  it("scopes Hide all and Show all to the focused provider, surface tab, and scope label", async () => {
    const orbit = makeOrbitDualAgent();
    const nova: AgentStatus = {
      kind: "nova",
      label: "Nova",
      installed: true,
      authState: "authenticated",
      capabilities: makeCapabilities({
        models: [
          { id: "nova-pro", label: "Nova Pro" },
          { id: "nova-mini", label: "Nova Mini" },
        ],
      }),
    };
    useAgentStatusesStore.setState({ agentStatuses: [orbit, nova] });
    useSharedSettings.setState({ providerOrder: ["orbit", "nova"] });

    render(<ModelVisibilitySection />);
    fireEvent.click(screen.getByRole("button", { name: "Visible models" }));

    await screen.findByRole("group", { name: "Providers" });
    expect(screen.getByText("Orbit · 3 of 3 visible")).toBeInTheDocument();

    // Hide all on Orbit leaves Nova completely untouched.
    fireEvent.click(screen.getByRole("button", { name: "Hide all" }));
    expect(useSharedSettings.getState().hiddenModels).toEqual({
      orbit: ["shared-model", "cli-only-model"],
      "orbit-acp": ["shared-model", "chat-only-model"],
    });
    expect(screen.getByText("Orbit · 0 of 3 visible")).toBeInTheDocument();

    // Switch to ACP surface tab and Show all: restores only ACP, keeps CLI hidden and Nova untouched.
    const surfaceTabs = screen.getByRole("tablist", { name: "Model surface" });
    fireEvent.click(within(surfaceTabs).getByRole("tab", { name: /ACP/ }));
    expect(screen.getByText("Orbit · ACP · 0 of 2 visible")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(useSharedSettings.getState().hiddenModels).toEqual({
      orbit: ["shared-model", "cli-only-model"],
      "orbit-acp": [],
    });
    expect(screen.getByText("Orbit · ACP · 2 of 2 visible")).toBeInTheDocument();
  });

  it("scopes Hide all and Show all to cross-provider search, narrowed rail selection, and disables on zero matches", async () => {
    const orbit = makeOrbitDualAgent();
    const peer: AgentStatus = {
      kind: "peer",
      label: "Peer Agent",
      installed: true,
      authState: "authenticated",
      capabilities: makeCapabilities({
        models: [
          { id: "peer-shared", label: "Shared Model" },
          { id: "peer-other", label: "Other Model" },
        ],
      }),
    };
    useAgentStatusesStore.setState({ agentStatuses: [orbit, peer] });
    useSharedSettings.setState({ providerOrder: ["orbit", "peer"] });

    render(<ModelVisibilitySection />);
    fireEvent.click(screen.getByRole("button", { name: "Visible models" }));
    const searchInput = await screen.findByRole("textbox", { name: "Search models" });

    // Cross-provider search for "shared" matches Orbit (shared-model) + Peer (peer-shared).
    await act(async () => {
      fireEvent.change(searchInput, { target: { value: "shared" } });
    });
    expect(screen.getByText("2 of 2 visible")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Hide all" }));
    expect(useSharedSettings.getState().hiddenModels).toEqual({
      orbit: ["shared-model"],
      "orbit-acp": ["shared-model"],
      peer: ["peer-shared"],
    });

    // Narrow to Peer Agent via the search rail, then Show all: restores only peer-shared.
    const searchRail = screen.getByRole("group", { name: "Providers" });
    fireEvent.click(within(searchRail).getByRole("button", { name: /Peer Agent/ }));
    expect(screen.getByText("Peer Agent · 0 of 1 visible")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(useSharedSettings.getState().hiddenModels).toEqual({
      orbit: ["shared-model"],
      "orbit-acp": ["shared-model"],
      peer: [],
    });

    // Zero matches disables both Hide all and Show all.
    await act(async () => {
      fireEvent.change(searchInput, { target: { value: "no-such-model-xyz" } });
    });
    expect(screen.getByRole("button", { name: "Show all" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Hide all" })).toBeDisabled();
  });

  it("scopes Hide all and Show all on mobile compact sheet without touching other providers", async () => {
    envMocks.mobile = true;
    const orbit = makeOrbitDualAgent();
    const nova: AgentStatus = {
      kind: "nova",
      label: "Nova",
      installed: true,
      authState: "authenticated",
      capabilities: makeCapabilities({ models: [{ id: "nova-1", label: "Nova 1" }] }),
    };
    useAgentStatusesStore.setState({ agentStatuses: [orbit, nova] });
    useSharedSettings.setState({ providerOrder: ["orbit", "nova"] });

    render(<ModelVisibilitySection />);
    fireEvent.click(screen.getByRole("button", { name: "Visible models" }));
    await screen.findByRole("group", { name: "Providers" });

    fireEvent.click(screen.getByRole("button", { name: "Hide all" }));
    expect(useSharedSettings.getState().hiddenModels).toEqual({
      orbit: ["shared-model", "cli-only-model"],
      "orbit-acp": ["shared-model", "chat-only-model"],
    });
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(useSharedSettings.getState().hiddenModels).toEqual({
      orbit: [],
      "orbit-acp": [],
    });
  });

  it("does not rebuild the provider catalog when toggling models rapidly", async () => {
    const orbit = makeOrbitDualAgent();
    useAgentStatusesStore.setState({ agentStatuses: [orbit] });

    render(<ModelVisibilitySection />);
    fireEvent.click(screen.getByRole("button", { name: "Visible models" }));
    const listbox = await screen.findByRole("listbox", { name: "Visible models" });

    const buildsBefore = envMocks.catalogBuildCount;
    fireEvent.click(within(listbox).getByRole("option", { name: /Shared Model/ }));
    fireEvent.click(within(listbox).getByRole("option", { name: /CLI Only Model/ }));
    fireEvent.click(within(listbox).getByRole("option", { name: /Chat Only Model/ }));

    expect(envMocks.catalogBuildCount).toBe(buildsBefore);
    expect(useSharedSettings.getState().hiddenModels).toEqual({
      orbit: ["shared-model", "cli-only-model"],
      "orbit-acp": ["shared-model", "chat-only-model"],
    });
  });

  it("renders primary choices above sub-provider headers and Models divider, skipping plain headers in counts and keyboard navigation", async () => {
    const { registerPrimaryModelChoices } =
      await import("@/renderer/components/providers/modelPickerLayout");
    const providerManifest = await import("@/renderer/components/providers/providerManifest");
    registerPrimaryModelChoices("featured-agent", (caps) => [
      ...caps.models.filter((m) => m.id === "adaptive").map((m) => m.id),
      ...caps.models.filter((m) => m.id === "fusion-a").map((m) => m.id),
    ]);
    const spy = vi.spyOn(providerManifest, "getProviderManifest").mockReturnValue({
      kind: "featured-agent",
      label: { id: "Featured" },
      order: 10,
      showSubProvidersBeforeUngrouped: true,
    });
    try {
      const agent: AgentStatus = {
        kind: "featured-agent",
        label: "Featured",
        installed: true,
        authState: "authenticated",
        capabilities: makeCapabilities({
          models: [
            { id: "other-1", label: "Other 1" },
            { id: "adaptive", label: "Adaptive" },
            { id: "fusion-a", label: "Fusion (A)" },
            { id: "fusion-b", label: "Fusion (B)" },
            { id: "fam-a-reg", label: "Group A Medium" },
            { id: "fam-a-prio", label: "Group A Priority" },
            { id: "fam-b", label: "Group B" },
          ],
          subProviders: [{ id: "special", label: "Special" }],
          modelSubProvider: {
            "fam-a-reg": "special",
            "fam-a-prio": "special",
            "fam-b": "special",
          },
          modelFamilies: [
            {
              model: "fusion-a",
              label: "Fusion",
              bindings: { effort: "config", fast: "config" },
              selectors: [
                {
                  id: "sidekick",
                  labelKey: "modelSelection.sidekick",
                  options: [
                    { id: "a", label: "A" },
                    { id: "b", label: "B" },
                  ],
                },
              ],
              members: [
                { model: "fusion-a", selections: { sidekick: "a" } },
                { model: "fusion-b", selections: { sidekick: "b" } },
              ],
            },
            {
              model: "fam-a-reg",
              label: "Group A",
              bindings: { effort: "config", fast: "model" },
              selectors: [],
              members: [
                { model: "fam-a-reg", selections: {}, fast: false },
                { model: "fam-a-prio", selections: {}, fast: true },
              ],
            },
          ],
        }),
      };
      useAgentStatusesStore.setState({ agentStatuses: [agent] });

      render(<ModelVisibilitySection />);
      fireEvent.click(screen.getByRole("button", { name: "Visible models" }));
      const listbox = await screen.findByRole("listbox", { name: "Visible models" });

      // Total excludes the non-interactive Models divider (5 models: Adaptive, Fusion, Group A, Group B, Other 1).
      expect(screen.getByText("5 of 5 visible")).toBeInTheDocument();

      const options = within(listbox).getAllByRole("option");
      expect(options.map((el) => el.textContent?.replaceAll(/\s+/g, " ").trim())).toEqual([
        expect.stringContaining("Adaptive"),
        expect.stringContaining("Fusion"),
        expect.stringContaining("Special"),
        expect.stringContaining("Group A"),
        expect.stringContaining("Group B"),
        expect.stringContaining("Other 1"),
      ]);
      // Models divider is rendered as non-interactive presentation row between Group B and Other 1.
      const divider = within(listbox).getByRole("presentation");
      expect(divider).toHaveTextContent("Models");

      // Keyboard ArrowDown from Group B skips the presentation Models divider straight to Other 1.
      const groupB = options[4]!;
      const other1 = options[5]!;
      act(() => {
        groupB.focus();
      });
      fireEvent.keyDown(groupB, { key: "ArrowDown" });
      expect(document.activeElement).toBe(other1);
      // ArrowUp from Other 1 skips the divider straight back to Group B.
      fireEvent.keyDown(other1, { key: "ArrowUp" });
      expect(document.activeElement).toBe(groupB);

      // Toggling the Special section header hides every member UID in that group (including Priority member).
      fireEvent.click(options[2]!);
      expect(useSharedSettings.getState().hiddenModels).toEqual({
        "featured-agent": ["fam-a-reg", "fam-a-prio", "fam-b"],
      });
      expect(screen.getByText("3 of 5 visible")).toBeInTheDocument();
    } finally {
      spy.mockRestore();
    }
  });

  it("returns focus to search on ArrowUp from index 0 and resets scrollTop on scope switch", async () => {
    const orbit = makeOrbitDualAgent();
    const peer: AgentStatus = {
      kind: "peer",
      label: "Peer Agent",
      installed: true,
      authState: "authenticated",
      capabilities: makeCapabilities({ models: [{ id: "peer-1", label: "Peer 1" }] }),
    };
    useAgentStatusesStore.setState({ agentStatuses: [orbit, peer] });

    render(<ModelVisibilitySection />);
    fireEvent.click(screen.getByRole("button", { name: "Visible models" }));
    const searchInput = await screen.findByRole("textbox", { name: "Search models" });
    const listbox = screen.getByRole("listbox", { name: "Visible models" });

    fireEvent.keyDown(searchInput, { key: "ArrowDown" });
    const firstOption = document.activeElement as HTMLElement;
    expect(firstOption).toHaveAttribute("role", "option");
    fireEvent.keyDown(firstOption, { key: "ArrowUp" });
    expect(document.activeElement).toBe(searchInput);

    listbox.scrollTop = 180;
    const rail = screen.getByRole("group", { name: "Providers" });
    fireEvent.click(within(rail).getByRole("button", { name: /Peer Agent/ }));
    expect(screen.getByRole("listbox", { name: "Visible models" }).scrollTop).toBe(0);

    listbox.scrollTop = 120;
    fireEvent.click(within(rail).getByRole("button", { name: /Orbit/ }));
    expect(screen.getByRole("listbox", { name: "Visible models" }).scrollTop).toBe(0);

    const tabs = screen.getByRole("tablist", { name: "Model surface" });
    listbox.scrollTop = 90;
    fireEvent.click(within(tabs).getByRole("tab", { name: /ACP/ }));
    expect(screen.getByRole("listbox", { name: "Visible models" }).scrollTop).toBe(0);

    listbox.scrollTop = 60;
    await act(async () => {
      fireEvent.change(searchInput, { target: { value: "shared" } });
    });
    expect(screen.getByRole("listbox", { name: "Visible models" }).scrollTop).toBe(0);
  });

  it("gives the virtualized mobile spacer shrink-0, omits duplicate bottom padding, and pins the active tabIndex option", async () => {
    envMocks.mobile = true;
    // jsdom reports 0x0 for clientWidth/clientHeight, which overrides initialRect in
    // @tanstack/virtual-core's observeElementRect and prevents any virtual items from mounting.
    const widthSpy = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
    const heightSpy = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(360);
    try {
      const manyModels = Array.from({ length: 120 }, (_, i) => ({
        id: `m-${String(i).padStart(3, "0")}`,
        label: `Model ${i}`,
      }));
      useAgentStatusesStore.setState({
        agentStatuses: [
          {
            kind: "bulk",
            label: "Bulk Provider",
            installed: true,
            authState: "authenticated",
            capabilities: makeCapabilities({ models: manyModels }),
          },
        ],
      });

      render(<ModelVisibilitySection />);
      fireEvent.click(screen.getByRole("button", { name: "Visible models" }));
      const listbox = await screen.findByRole("listbox", { name: "Visible models" });
      expect(listbox).toHaveClass("m-sheet-list");
      expect(listbox.className).not.toContain("pb-[calc(0.75rem+env(safe-area-inset-bottom))]");

      const spacer = listbox.firstElementChild as HTMLElement;
      expect(spacer).toHaveClass("shrink-0");
      // Exactly one roving-tabIndex option stays mounted initially.
      const tabbable = Array.from(
        listbox.querySelectorAll<HTMLElement>('[role="option"][tabindex="0"]'),
      );
      expect(tabbable).toHaveLength(1);
    } finally {
      widthSpy.mockRestore();
      heightSpy.mockRestore();
    }
  });

  it("bounds single-provider visibility popover with 300 models using valid max-h-[inherit] and scrolls cleanly", async () => {
    envMocks.mobile = false;
    const widthSpy = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(384);
    const heightSpy = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(360);
    try {
      const manyModels = Array.from({ length: 300 }, (_, i) => ({
        id: `pi-model-${String(i + 1).padStart(3, "0")}`,
        label: `Pi Model ${i + 1}`,
      }));
      useAgentStatusesStore.setState({
        agentStatuses: [
          {
            kind: "bulk",
            label: "Bulk Provider",
            installed: true,
            authState: "authenticated",
            capabilities: makeCapabilities({ models: manyModels }),
          },
        ],
      });

      render(<ModelVisibilitySection />);
      fireEvent.click(screen.getByRole("button", { name: "Visible models" }));
      const listbox = await screen.findByRole("listbox", { name: "Visible models" });
      const dialog = listbox.closest('[role="dialog"]');
      expect(dialog).not.toBeNull();
      expect(dialog).toHaveClass("max-h-[inherit]");
      expect(dialog!.className).not.toContain("min(28rem,inherit)");
      expect(listbox).toHaveClass("min-h-0", "flex-1", "overflow-y-auto");

      fireEvent.scroll(listbox, { target: { scrollTop: 220 * 28 } });
      expect(await within(listbox).findByText("Pi Model 225")).toBeInTheDocument();
    } finally {
      widthSpy.mockRestore();
      heightSpy.mockRestore();
    }
  });

  it("renders all models in a short 3-model single-provider visibility popover", async () => {
    envMocks.mobile = false;
    useAgentStatusesStore.setState({
      agentStatuses: [
        {
          kind: "short",
          label: "Short Provider",
          installed: true,
          authState: "authenticated",
          capabilities: makeCapabilities({
            models: [
              { id: "s1", label: "Short 1" },
              { id: "s2", label: "Short 2" },
              { id: "s3", label: "Short 3" },
            ],
          }),
        },
      ],
    });

    render(<ModelVisibilitySection />);
    fireEvent.click(screen.getByRole("button", { name: "Visible models" }));
    const listbox = await screen.findByRole("listbox", { name: "Visible models" });
    expect(within(listbox).getAllByRole("option")).toHaveLength(3);
  });
});
