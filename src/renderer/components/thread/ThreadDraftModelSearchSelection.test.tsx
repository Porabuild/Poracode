import "@/renderer/testUtils/clientDraftDatabase";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import type { AgentStatus, Project } from "@/shared/contracts";
import { useAgentStatusesStore } from "@/renderer/state/agentStatusesStore";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";

vi.mock("@/renderer/components/newsLine/NewsLine", () => ({
  NewsLine: () => <div data-testid="news-line" />,
}));

vi.mock("@/renderer/actions/experimentActions", () => ({
  launchExperiment: vi.fn<() => Promise<string | null>>(async () => null),
}));

import "@/renderer/components/providers/bootstrap";
import { ThreadDraftView } from "./ThreadDraftView";

const project: Project = {
  id: "project-draft-search",
  name: "Repo",
  location: {
    kind: "posix",
    path: "/tmp/repo-draft-search",
  },
  createdAt: "2026-04-01T00:00:00.000Z",
};

const codexStatus: AgentStatus = {
  kind: "codex",
  label: "Codex",
  installed: true,
  authState: "authenticated",
  capabilities: {
    models: [
      { id: "gpt-5.4", label: "GPT-5.4" },
      { id: "gpt-5.4-mini", label: "GPT-5.4 Mini" },
      { id: "gpt-5.3-codex", label: "GPT-5.3 Codex" },
    ],
    fastModels: ["gpt-5.4-mini"],
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    modelEfforts: {
      "gpt-5.4": ["low", "medium", "high"],
      "gpt-5.4-mini": ["low", "medium", "high"],
      "gpt-5.3-codex": ["low", "high"],
    },
    modes: ["agent"],
    approvalPolicies: [{ id: "on-request", label: "On Request" }],
    sandboxModes: [{ id: "workspace-write", label: "Workspace Write" }],
    defaultApprovalPolicy: "on-request",
    defaultSandboxMode: "workspace-write",
    supportsResume: true,
    supportsDirectInput: true,
    liveInputMode: "server",
    presentationMode: "terminal",
    presentationModes: ["terminal", "gui"],
    settingDefs: [],
  },
};

const claudeStatus: AgentStatus = {
  kind: "claude",
  label: "Claude",
  installed: true,
  authState: "authenticated",
  capabilities: {
    models: [
      { id: "claude-sonnet-4-7", label: "Sonnet 4.7" },
      { id: "claude-opus-4-7", label: "Opus 4.7" },
    ],
    fastModels: ["claude-opus-4-7"],
    efforts: ["low", "high"],
    defaultEffort: "high",
    modelEfforts: {
      "claude-sonnet-4-7": ["low", "high"],
      "claude-opus-4-7": ["low", "high"],
    },
    modes: ["agent"],
    approvalPolicies: [{ id: "auto", label: "Auto mode" }],
    sandboxModes: [],
    defaultApprovalPolicy: "auto",
    supportsResume: true,
    supportsDirectInput: true,
    liveInputMode: "server",
    presentationMode: "gui",
    presentationModes: ["gui"],
    settingDefs: [],
  },
};

function makeGrokDualSurfaceStatus(): AgentStatus {
  const cliModels = [{ id: "cli-default", label: "CLI Default" }];
  const acpModels = [
    { id: "gui-default", label: "GUI Default" },
    { id: "gui-pro", label: "GUI Pro" },
    { id: "shared-model", label: "Shared model" },
  ];
  const sdkModels = [
    { id: "shared-model", label: "Shared model" },
    { id: "sdk-pro", label: "SDK Pro" },
  ];
  return {
    kind: "grok",
    label: "Grok Build",
    installed: true,
    authState: "authenticated",
    capabilities: {
      models: acpModels,
      efforts: [],
      modelEfforts: {},
      modes: ["agent"],
      approvalPolicies: [{ id: "default", label: "Default" }],
      sandboxModes: [],
      defaultApprovalPolicy: "default",
      supportsResume: true,
      supportsDirectInput: true,
      liveInputMode: "server",
      presentationMode: "gui",
      presentationModes: ["terminal", "gui"],
      presentationCapabilities: {
        terminal: { runtimeLabel: "CLI", models: cliModels },
      },
      settingDefs: [],
    },
    runtimeVariants: {
      acp: {
        installed: true,
        authState: "authenticated",
        authUsesProviderLogin: true,
        presentationMode: "gui",
        capabilities: {
          models: acpModels,
          efforts: [],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "default", label: "Default" }],
          sandboxModes: [],
          defaultApprovalPolicy: "default",
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "gui",
          presentationModes: ["gui"],
          runtimeLabel: "ACP",
          settingDefs: [],
        },
      },
      sdk: {
        installed: true,
        authState: "authenticated",
        authUsesProviderLogin: false,
        presentationMode: "gui",
        capabilities: {
          models: sdkModels,
          efforts: [],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "default", label: "Default" }],
          sandboxModes: [],
          defaultApprovalPolicy: "default",
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "gui",
          presentationModes: ["gui"],
          runtimeLabel: "SDK",
          settingDefs: [],
        },
      },
    },
  };
}

function modelPickerButton(): HTMLElement {
  return screen.getByRole("button", { name: "Select model" });
}

async function openModelPicker() {
  fireEvent.click(modelPickerButton());
  const search = await screen.findByPlaceholderText("Search models...");
  const listbox = screen.getByRole("listbox", { name: "Models" });
  return { search, listbox };
}

function activeOption(listbox: HTMLElement): HTMLElement {
  const active = listbox.querySelector<HTMLElement>('[role="option"][data-active="true"]');
  if (!active) throw new Error("Expected an active option in listbox");
  return active;
}

function dispatchPointerMove(
  target: HTMLElement,
  coords: { clientX: number; clientY: number; movementX: number; movementY: number },
) {
  const event = new PointerEvent("pointermove", {
    bubbles: true,
    clientX: coords.clientX,
    clientY: coords.clientY,
  });
  Object.defineProperties(event, {
    movementX: { value: coords.movementX },
    movementY: { value: coords.movementY },
  });
  act(() => {
    target.dispatchEvent(event);
  });
}

async function submitPrompt(promptText = "ship the fix") {
  const textbox = screen.getByRole("textbox");
  textbox.textContent = promptText;
  fireEvent.input(textbox);
  const submit = screen.getByRole("button", { name: "Launch thread" });
  await waitFor(() => expect(submit).not.toBeDisabled());
  fireEvent.click(submit);
}

describe("ThreadDraftView model search & selection end-to-end", () => {
  beforeEach(() => {
    useAgentStatusesStore.setState({
      agentStatuses: [],
      wslAgentStatuses: [],
      windowsLoaded: true,
      wslLoaded: false,
      inFirstLaunchDiscovery: false,
      discoveryScope: undefined,
      discoveredAgents: [],
    });
    useSharedSettings.setState({
      favoriteModels: [],
      recentModels: [],
      providerConfigs: {},
      providerModelPreferences: {},
      crews: [],
      agentSettings: {},
      hiddenModels: {},
      disabledAgents: [],
      lastPresentationModeByAgent: {},
      enabledMcpServers: {},
      disabledBuiltInMcpServers: {},
      newsLineEnabled: false,
      sharedSettingsHydrated: true,
    });
    useGitStore.setState({ statuses: {} });
    useAppStore.setState({
      projects: [project],
      pendingDraftWorktreeSelections: {},
      draftVisit: 0,
      draftContents: {},
      draftContentDiscardRequests: {},
    });
    useRemoteServersStore.setState({
      servers: [],
      runtime: {},
      hostUpdates: {},
      hostUpdateRestarts: {},
    });
  });

  it.each(["click", "enter"] as const)(
    "keeps a searched non-default cross-provider model selected across concurrent store updates (%s)",
    async (activation) => {
      const onStart = vi.fn<(input: unknown) => void>();
      const statuses = [codexStatus, claudeStatus];
      useAgentStatusesStore.setState({ agentStatuses: statuses });
      useSharedSettings.setState({
        lastPresentationModeByAgent: { codex: "terminal", claude: "gui" },
      });

      render(<ThreadDraftView project={project} agentStatuses={statuses} onStart={onStart} />);
      await waitFor(() => expect(modelPickerButton()).toHaveTextContent("GPT-5.4"));

      const { search, listbox } = await openModelPicker();
      fireEvent.change(search, { target: { value: "Opus 4.7" } });
      const option = await within(listbox).findByRole("option", { name: /^Opus 4\.7/u });

      act(() => {
        if (activation === "click") {
          fireEvent.click(option);
        } else {
          fireEvent.keyDown(search, { key: "Enter" });
        }
        // Simulate concurrent store writes firing right as the selection commits.
        useGitStore.getState().setStatus(project.id, {
          isRepo: true,
          branch: "feat/model-search",
          tracking: "origin/main",
          hasRemote: true,
          remoteInfo: null,
          ahead: 0,
          behind: 0,
          staged: [],
          unstaged: [],
          totalInsertions: 0,
          totalDeletions: 0,
        });
        useAgentStatusesStore.setState({
          agentStatuses: statuses.map((status) => ({ ...status })),
        });
        useSharedSettings.setState({ disabledAgents: [] });
      });

      await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
      await waitFor(() => {
        expect(modelPickerButton()).toHaveTextContent("Opus 4.7");
        expect(useAppStore.getState().projects[0]?.lastDraftConfig).toMatchObject({
          agentKind: "claude",
          model: "claude-opus-4-7",
        });
        expect(useSharedSettings.getState().providerConfigs.claude?.model).toBe("claude-opus-4-7");
      });

      await submitPrompt();
      await waitFor(() =>
        expect(onStart).toHaveBeenCalledWith(
          expect.objectContaining({
            agentKind: "claude",
            presentationMode: "gui",
            config: expect.objectContaining({ model: "claude-opus-4-7" }),
          }),
        ),
      );
    },
  );

  it("selects the second match when pressing ArrowDown and Enter immediately after searching", async () => {
    const onStart = vi.fn<(input: unknown) => void>();
    const statuses = [codexStatus, claudeStatus];
    render(<ThreadDraftView project={project} agentStatuses={statuses} onStart={onStart} />);
    await waitFor(() => expect(modelPickerButton()).toHaveTextContent("GPT-5.4"));

    const { search } = await openModelPicker();
    fireEvent.change(search, { target: { value: "5.4" } });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });

    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    await waitFor(() => {
      expect(modelPickerButton()).toHaveTextContent("GPT-5.4 Mini");
      expect(useAppStore.getState().projects[0]?.lastDraftConfig).toMatchObject({
        agentKind: "codex",
        model: "gpt-5.4-mini",
      });
    });

    await submitPrompt();
    await waitFor(() =>
      expect(onStart).toHaveBeenCalledWith(
        expect.objectContaining({
          agentKind: "codex",
          config: expect.objectContaining({ model: "gpt-5.4-mini" }),
        }),
      ),
    );
  });

  it("resets active row on search narrowing with identical rows and ignores <4px pointer jitter", async () => {
    render(<ThreadDraftView project={project} agentStatuses={[codexStatus]} onStart={() => {}} />);
    await waitFor(() => expect(modelPickerButton()).toHaveTextContent("GPT-5.4"));

    const { search, listbox } = await openModelPicker();
    // Wait for WindowedProviderModelList's initial mount pointer guard (150ms) to lift.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 180));
    });

    const firstRow = within(listbox).getByRole("option", { name: /^GPT-5\.4$/u });
    const secondRow = within(listbox).getByRole("option", { name: /^GPT-5\.4 Mini/u });

    // Establish pointer baseline over row 1, then search "GPT-5" (matches both GPT-5.4 & Mini).
    dispatchPointerMove(firstRow, { clientX: 100, clientY: 100, movementX: 10, movementY: 0 });
    fireEvent.change(search, { target: { value: "GPT-5" } });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(activeOption(listbox)).toHaveTextContent("GPT-5.4 Mini");

    // Micro-jitter (< 4px) on the resting pointer must not steal the active row back to row 1.
    dispatchPointerMove(firstRow, { clientX: 101, clientY: 101, movementX: 1, movementY: 1 });
    expect(activeOption(listbox)).toHaveTextContent("GPT-5.4 Mini");

    // Narrowing "GPT-5" -> "GPT-5.4" keeps the same two rows, yet resets active back to row 1.
    fireEvent.change(search, { target: { value: "GPT-5.4" } });
    expect(activeOption(listbox)).toHaveTextContent("GPT-5.4");

    // ArrowDown moves back to row 2, jitter ignores < 4px, and >= 4px pointer motion updates hover.
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(activeOption(listbox)).toHaveTextContent("GPT-5.4 Mini");
    dispatchPointerMove(firstRow, { clientX: 102, clientY: 101, movementX: 1, movementY: 0 });
    expect(activeOption(listbox)).toHaveTextContent("GPT-5.4 Mini");

    dispatchPointerMove(firstRow, { clientX: 120, clientY: 100, movementX: 18, movementY: -1 });
    expect(activeOption(listbox)).toHaveTextContent("GPT-5.4");

    // Moving active with ArrowDown again and jittering over row 1 still commits row 2 on Enter.
    expect(secondRow).toBeInTheDocument();
    fireEvent.keyDown(search, { key: "ArrowDown" });
    dispatchPointerMove(firstRow, { clientX: 121, clientY: 101, movementX: 1, movementY: 1 });
    fireEvent.keyDown(search, { key: "Enter" });

    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    await waitFor(() => expect(modelPickerButton()).toHaveTextContent("GPT-5.4 Mini"));
  });

  it("preserves the keyboard-active search row across background agentStatuses updates", async () => {
    const onStart = vi.fn<(input: unknown) => void>();
    const view = render(
      <ThreadDraftView project={project} agentStatuses={[codexStatus]} onStart={onStart} />,
    );
    await waitFor(() => expect(modelPickerButton()).toHaveTextContent("GPT-5.4"));

    const { search, listbox } = await openModelPicker();
    fireEvent.change(search, { target: { value: "GPT-5" } });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(activeOption(listbox)).toHaveTextContent("GPT-5.4 Mini");

    // Simulate a background provider refresh adding another model while searching.
    const refreshedCodex: AgentStatus = {
      ...codexStatus,
      capabilities: {
        ...codexStatus.capabilities,
        models: [...codexStatus.capabilities.models, { id: "gpt-5.6", label: "GPT-5.6" }],
      },
    };
    view.rerender(
      <ThreadDraftView project={project} agentStatuses={[refreshedCodex]} onStart={onStart} />,
    );

    expect(activeOption(listbox)).toHaveTextContent("GPT-5.4 Mini");
    fireEvent.keyDown(search, { key: "Enter" });

    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    await waitFor(() => {
      expect(modelPickerButton()).toHaveTextContent("GPT-5.4 Mini");
      expect(useAppStore.getState().projects[0]?.lastDraftConfig?.model).toBe("gpt-5.4-mini");
    });
  });

  it("switches surfaces and runtimes accurately for searched same-provider models", async () => {
    const grokStatus = makeGrokDualSurfaceStatus();
    const initialDraft = {
      agentKind: "grok",
      model: "cli-default",
      // Simulate leftover GUI runtimeVariant carried on the project draft while CLI is active.
      runtimeVariant: "acp",
      mode: "agent" as const,
    };
    const grokProject: Project = { ...project, lastDraftConfig: initialDraft };
    useAppStore.setState({ projects: [grokProject] });
    useSharedSettings.setState({
      lastPresentationModeByAgent: { grok: "terminal" },
      providerConfigs: {
        grok: {
          model: "cli-default",
          runtimeVariant: "acp",
          effort: "",
          mode: "agent",
          approvalPolicy: "default",
          approvalsReviewer: "",
          sandboxMode: "",
        },
      },
    });
    const onStart = vi.fn<(input: unknown) => void>();

    render(
      <ThreadDraftView
        project={grokProject}
        agentStatuses={[grokStatus]}
        lastDraftConfig={initialDraft}
        onStart={onStart}
      />,
    );
    await waitFor(() => expect(modelPickerButton()).toHaveTextContent("CLI Default"));

    // 1) From CLI, search and pick a non-default GUI (ACP) model.
    const firstOpen = await openModelPicker();
    fireEvent.change(firstOpen.search, { target: { value: "GUI Pro" } });
    fireEvent.click(
      await within(firstOpen.listbox).findByRole("option", { name: "GUI Pro · ACP" }),
    );

    await waitFor(() => {
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(modelPickerButton()).toHaveTextContent("GUI Pro");
      expect(screen.getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true");
      expect(useAppStore.getState().projects[0]?.lastDraftConfig).toMatchObject({
        agentKind: "grok",
        model: "gui-pro",
        runtimeVariant: "acp",
      });
    });

    // 2) From ACP, search "Shared model" and pick the SDK runtime variant of the same model ID.
    const secondOpen = await openModelPicker();
    fireEvent.change(secondOpen.search, { target: { value: "Shared model" } });
    fireEvent.click(
      await within(secondOpen.listbox).findByRole("option", { name: "Shared model · SDK" }),
    );

    await waitFor(() => {
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(modelPickerButton()).toHaveTextContent("Shared model");
      expect(modelPickerButton()).toHaveTextContent("SDK");
      expect(useAppStore.getState().projects[0]?.lastDraftConfig).toMatchObject({
        agentKind: "grok",
        model: "shared-model",
        runtimeVariant: "sdk",
      });
      expect(useSharedSettings.getState().providerConfigs.grok).toMatchObject({
        model: "shared-model",
        runtimeVariant: "sdk",
      });
    });

    await submitPrompt();
    await waitFor(() =>
      expect(onStart).toHaveBeenCalledWith(
        expect.objectContaining({
          agentKind: "grok",
          presentationMode: "gui",
          config: expect.objectContaining({
            model: "shared-model",
            runtimeVariant: "sdk",
          }),
        }),
      ),
    );
  });

  it("normalizes legacy bracketed favorite rows on both cross-provider and same-provider picks", async () => {
    const onStart = vi.fn<(input: unknown) => void>();
    useSharedSettings.setState({
      favoriteModels: [
        { agentKind: "claude", modelId: "claude-opus-4-7[fast=true]", presentationMode: "gui" },
        { agentKind: "codex", modelId: "gpt-5.4-mini[fast=true]", presentationMode: "gui" },
      ],
      lastPresentationModeByAgent: { codex: "gui", claude: "gui" },
    });

    render(
      <ThreadDraftView
        project={project}
        agentStatuses={[codexStatus, claudeStatus]}
        onStart={onStart}
      />,
    );
    await waitFor(() => expect(modelPickerButton()).toHaveTextContent("GPT-5.4"));

    // Cross-provider bracketed favorite via search + Enter (first match is in Favorites).
    const firstOpen = await openModelPicker();
    fireEvent.change(firstOpen.search, { target: { value: "opus" } });
    fireEvent.keyDown(firstOpen.search, { key: "Enter" });

    await waitFor(() => {
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(modelPickerButton()).toHaveTextContent("Opus 4.7");
      expect(useAppStore.getState().projects[0]?.lastDraftConfig).toMatchObject({
        agentKind: "claude",
        model: "claude-opus-4-7",
        fast: true,
      });
    });

    // Switch back to Codex non-fast model, then pick Codex's bracketed favorite via search + click.
    const switchOpen = await openModelPicker();
    fireEvent.change(switchOpen.search, { target: { value: "GPT-5.4" } });
    fireEvent.click(within(switchOpen.listbox).getByRole("option", { name: /^GPT-5\.4$/u }));
    await waitFor(() => {
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(modelPickerButton()).toHaveTextContent("GPT-5.4");
    });

    const secondOpen = await openModelPicker();
    fireEvent.change(secondOpen.search, { target: { value: "mini" } });
    fireEvent.click(
      within(secondOpen.listbox).getAllByRole("option", { name: /^GPT-5\.4 Mini/u })[0]!,
    );

    await waitFor(() => {
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(modelPickerButton()).toHaveTextContent("GPT-5.4 Mini");
      expect(useAppStore.getState().projects[0]?.lastDraftConfig).toMatchObject({
        agentKind: "codex",
        model: "gpt-5.4-mini",
        fast: true,
      });
    });

    await submitPrompt();
    await waitFor(() =>
      expect(onStart).toHaveBeenCalledWith(
        expect.objectContaining({
          agentKind: "codex",
          config: expect.objectContaining({
            model: "gpt-5.4-mini",
            fast: true,
          }),
        }),
      ),
    );
  });

  it("preserves cross-provider favorite pick, saved preferences, context size, and crew clear across empty-catalog probe gap", async () => {
    const savedCrew = {
      id: "crew-probe-gap",
      name: "Release Crew",
      policy: "crew-only" as const,
      lead: {
        agentKind: "codex",
        model: "gpt-5.4",
        effort: "medium",
      },
      roles: [
        {
          id: "reviewer",
          label: "Reviewer",
          selection: { agentKind: "codex", model: "gpt-5.4-mini" },
        },
      ],
      updatedAt: 1,
    };
    const crewBinding = {
      version: 1 as const,
      crewId: savedCrew.id,
      name: savedCrew.name,
      policy: savedCrew.policy,
      roles: savedCrew.roles,
    };
    const emptyCatalogClaude: AgentStatus = {
      ...claudeStatus,
      capabilities: {
        ...claudeStatus.capabilities,
        models: [],
        modelContextSizes: { "claude-opus-4-7": ["200k", "1m"] },
        defaultContextSize: "200k",
      },
    };
    const populatedClaude: AgentStatus = {
      ...claudeStatus,
      capabilities: {
        ...claudeStatus.capabilities,
        modelContextSizes: { "claude-opus-4-7": ["200k", "1m"] },
        defaultContextSize: "200k",
      },
    };
    const initialDraft = {
      agentKind: "codex",
      model: "gpt-5.4",
      effort: "medium",
      mode: "agent" as const,
      crew: crewBinding,
      worktreeMode: false,
    };
    const probeProject: Project = {
      ...project,
      lastDraftConfig: initialDraft,
    };
    useAppStore.setState({ projects: [probeProject] });
    useSharedSettings.setState({
      crews: [savedCrew],
      favoriteModels: [
        { agentKind: "claude", modelId: "claude-opus-4-7", presentationMode: "gui" },
      ],
      providerConfigs: {
        claude: {
          model: "claude-sonnet-4-7",
          effort: "high",
          contextSize: "1m",
          fast: false,
          mode: "agent",
          approvalPolicy: "auto",
          approvalsReviewer: "",
          sandboxMode: "",
        },
      },
      providerModelPreferences: {
        claude: {
          "claude-opus-4-7": { effort: "low", fast: true },
        },
      },
      lastPresentationModeByAgent: { codex: "gui", claude: "gui" },
    });
    const onStart = vi.fn<(input: unknown) => void>();

    const view = render(
      <ThreadDraftView
        project={probeProject}
        agentStatuses={[codexStatus, emptyCatalogClaude]}
        lastDraftConfig={initialDraft}
        onStart={onStart}
      />,
    );
    await waitFor(() => expect(modelPickerButton()).toHaveTextContent("Release Crew"));

    const { search, listbox } = await openModelPicker();
    fireEvent.change(search, { target: { value: "opus" } });
    fireEvent.click(within(listbox).getByRole("option", { name: /Claude Opus 4/u }));

    await waitFor(() => {
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(modelPickerButton()).toHaveTextContent(/Claude Opus 4|claude-opus-4-7/u);
    });

    // Probe finishes and delivers Claude's real model catalog: selection, saved
    // preferences, target contextSize, and cleared Crew must all hold.
    view.rerender(
      <ThreadDraftView
        project={probeProject}
        agentStatuses={[codexStatus, populatedClaude]}
        lastDraftConfig={initialDraft}
        onStart={onStart}
      />,
    );

    await waitFor(() => {
      expect(modelPickerButton()).toHaveTextContent("Opus 4.7");
      const savedDraft = useAppStore.getState().projects[0]?.lastDraftConfig;
      expect(savedDraft).toMatchObject({
        agentKind: "claude",
        model: "claude-opus-4-7",
        effort: "low",
        fast: true,
        contextSize: "1m",
        crew: null,
      });
    });

    await submitPrompt();
    await waitFor(() =>
      expect(onStart).toHaveBeenCalledWith(
        expect.objectContaining({
          agentKind: "claude",
          config: expect.objectContaining({
            model: "claude-opus-4-7",
            effort: "low",
            fast: true,
            contextSize: "1m",
            crew: null,
          }),
        }),
      ),
    );
  });

  it("preserves non-default approvalPolicy, sandboxMode, and plan mode across same-provider CLI -> ACP -> SDK switches", async () => {
    const baseGrok = makeGrokDualSurfaceStatus();
    const withPlanAndApproval = (
      caps: AgentStatus["capabilities"],
    ): AgentStatus["capabilities"] => ({
      ...caps,
      modes: ["agent", "plan"],
      approvalPolicies: [
        { id: "default", label: "Default" },
        { id: "on-failure", label: "On failure" },
      ],
      sandboxModes: [{ id: "workspace-write", label: "Workspace Write" }],
    });
    const grokWithControls: AgentStatus = {
      ...baseGrok,
      capabilities: withPlanAndApproval(baseGrok.capabilities),
      runtimeVariants: {
        acp: {
          ...baseGrok.runtimeVariants!.acp!,
          capabilities: withPlanAndApproval(baseGrok.runtimeVariants!.acp!.capabilities),
        },
        sdk: {
          ...baseGrok.runtimeVariants!.sdk!,
          capabilities: withPlanAndApproval(baseGrok.runtimeVariants!.sdk!.capabilities),
        },
      },
    };
    const initialDraft = {
      agentKind: "grok",
      model: "cli-default",
      mode: "agent" as const,
      approvalPolicy: "on-failure",
      sandboxMode: "workspace-write",
    };
    const grokProject: Project = { ...project, lastDraftConfig: initialDraft };
    useAppStore.setState({ projects: [grokProject] });
    useSharedSettings.setState({
      lastPresentationModeByAgent: { grok: "terminal" },
      providerConfigs: {
        grok: {
          model: "cli-default",
          effort: "",
          mode: "agent",
          approvalPolicy: "on-failure",
          approvalsReviewer: "",
          sandboxMode: "workspace-write",
        },
      },
    });
    const onStart = vi.fn<(input: unknown) => void>();

    render(
      <ThreadDraftView
        project={grokProject}
        agentStatuses={[grokWithControls]}
        lastDraftConfig={initialDraft}
        onStart={onStart}
      />,
    );
    await waitFor(() => expect(modelPickerButton()).toHaveTextContent("CLI Default"));

    const firstOpen = await openModelPicker();
    fireEvent.change(firstOpen.search, { target: { value: "Shared model" } });
    fireEvent.click(
      await within(firstOpen.listbox).findByRole("option", { name: "Shared model · ACP" }),
    );
    await waitFor(() => {
      expect(useAppStore.getState().projects[0]?.lastDraftConfig).toMatchObject({
        agentKind: "grok",
        model: "shared-model",
        runtimeVariant: "acp",
        approvalPolicy: "on-failure",
        sandboxMode: "workspace-write",
      });
    });

    const secondOpen = await openModelPicker();
    fireEvent.change(secondOpen.search, { target: { value: "Shared model" } });
    fireEvent.click(
      await within(secondOpen.listbox).findByRole("option", { name: "Shared model · SDK" }),
    );
    await waitFor(() => {
      expect(useAppStore.getState().projects[0]?.lastDraftConfig).toMatchObject({
        agentKind: "grok",
        model: "shared-model",
        runtimeVariant: "sdk",
        approvalPolicy: "on-failure",
        sandboxMode: "workspace-write",
      });
    });

    // Enable Plan mode on SDK (which exposes Plan/Work controls) and switch back to ACP.
    fireEvent.click(screen.getByRole("button", { name: "Add attachment or capability" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Plan" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Remove Plan" })).toBeVisible());

    const thirdOpen = await openModelPicker();
    fireEvent.change(thirdOpen.search, { target: { value: "Shared model" } });
    fireEvent.click(
      await within(thirdOpen.listbox).findByRole("option", { name: "Shared model · ACP" }),
    );
    await waitFor(() => {
      expect(useAppStore.getState().projects[0]?.lastDraftConfig).toMatchObject({
        agentKind: "grok",
        model: "shared-model",
        runtimeVariant: "acp",
        approvalPolicy: "on-failure",
        sandboxMode: "workspace-write",
      });
    });

    await submitPrompt();
    await waitFor(() =>
      expect(onStart).toHaveBeenCalledWith(
        expect.objectContaining({
          agentKind: "grok",
          config: expect.objectContaining({
            model: "shared-model",
            runtimeVariant: "acp",
            mode: "plan",
            approvalPolicy: "on-failure",
            sandboxMode: "workspace-write",
          }),
        }),
      ),
    );
  });

  it("ignores 1px jitter after hovering a section header before search and ArrowDown", async () => {
    render(
      <ThreadDraftView
        project={project}
        agentStatuses={[codexStatus, claudeStatus]}
        onStart={() => {}}
      />,
    );
    await waitFor(() => expect(modelPickerButton()).toHaveTextContent("GPT-5.4"));

    const { search, listbox } = await openModelPicker();
    const headers = within(listbox).getAllByRole("presentation");
    expect(headers.length).toBeGreaterThan(0);
    dispatchPointerMove(headers[0]!, { clientX: 100, clientY: 145, movementX: 0, movementY: 0 });

    fireEvent.change(search, { target: { value: "GPT-5" } });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(activeOption(listbox)).toHaveTextContent("GPT-5.4 Mini");

    const firstRow = within(listbox).getByRole("option", { name: /^GPT-5\.4$/u });
    dispatchPointerMove(firstRow, { clientX: 100, clientY: 146, movementX: 0, movementY: 1 });
    expect(activeOption(listbox)).toHaveTextContent("GPT-5.4 Mini");
  });

  it("displays Fast state, selection check, clean unfavorite, and thinking=false on legacy bracketed favorites", async () => {
    const claudeWithThinking: AgentStatus = {
      ...claudeStatus,
      capabilities: {
        ...claudeStatus.capabilities,
        thinkingModels: ["claude-opus-4-7"],
      },
    };
    const codexWithBracketedThinking: AgentStatus = {
      ...codexStatus,
      capabilities: {
        ...codexStatus.capabilities,
        thinkingModels: ["gpt-5.4-mini"],
      },
    };
    useSharedSettings.setState({
      favoriteModels: [
        { agentKind: "claude", modelId: "claude-opus-4-7[fast=true]", presentationMode: "gui" },
        { agentKind: "codex", modelId: "gpt-5.4-mini[thinking=false]", presentationMode: "gui" },
      ],
      lastPresentationModeByAgent: { codex: "gui", claude: "gui" },
    });

    render(
      <ThreadDraftView
        project={project}
        agentStatuses={[codexWithBracketedThinking, claudeWithThinking]}
        onStart={() => {}}
      />,
    );
    await waitFor(() => expect(modelPickerButton()).toHaveTextContent("GPT-5.4"));

    // 1) Same-provider bracketed favorite honors [thinking=false] on a thinking-capable model.
    const firstOpen = await openModelPicker();
    fireEvent.change(firstOpen.search, { target: { value: "mini" } });
    fireEvent.click(
      within(firstOpen.listbox).getAllByRole("option", { name: /GPT-5\.4 Mini/u })[0]!,
    );
    await waitFor(() => {
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(useAppStore.getState().projects[0]?.lastDraftConfig).toMatchObject({
        agentKind: "codex",
        model: "gpt-5.4-mini",
        thinking: false,
      });
    });

    // 2) Cross-provider bracketed favorite shows filled Fast icon, aria-selected on reopen,
    // and toggling the star removes it cleanly without duplication.
    const secondOpen = await openModelPicker();
    const opusRowsBefore = within(secondOpen.listbox).getAllByRole("option", {
      name: /Opus 4\.7/u,
    });
    expect(within(opusRowsBefore[0]!).getByRole("img", { name: "Fast mode" })).toBeInTheDocument();
    fireEvent.click(opusRowsBefore[0]!);

    await waitFor(() => {
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(modelPickerButton()).toHaveTextContent("Opus 4.7");
    });

    const reopen = await openModelPicker();
    const opusRowsSelected = within(reopen.listbox).getAllByRole("option", { name: /Opus 4\.7/u });
    expect(opusRowsSelected[0]).toHaveAttribute("aria-selected", "true");
    const countBeforeUnfavorite = opusRowsSelected.length;

    const removeFavButton = within(opusRowsSelected[0]!).getByRole("button", {
      name: "Remove from favorites",
    });
    fireEvent.click(removeFavButton);
    await waitFor(() => {
      expect(
        useSharedSettings.getState().favoriteModels.filter((entry) => entry.agentKind === "claude"),
      ).toEqual([]);
      const opusRowsAfter = within(reopen.listbox).getAllByRole("option", {
        name: /Opus 4\.7/u,
      });
      expect(countBeforeUnfavorite).toBe(2);
      expect(
        opusRowsAfter.every(
          (row) => within(row).queryByRole("button", { name: "Remove from favorites" }) === null,
        ),
      ).toBe(true);
    });

    fireEvent.keyDown(reopen.search, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    const afterCloseOpen = await openModelPicker();
    const opusRowsReopened = within(afterCloseOpen.listbox).getAllByRole("option", {
      name: /Opus 4\.7/u,
    });
    expect(opusRowsReopened.every((row) => !row.id.includes("fav:"))).toBe(true);
  });
});
