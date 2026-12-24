import "@/renderer/testUtils/clientDraftDatabase";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/renderer/components/providers/bootstrap";
import type { Thread } from "@/shared/contracts";
import { agentStatusSchema } from "@/shared/contracts";
import { closeAllPanels } from "@/renderer/actions/panelActions";
import { ThreadDocksPanel } from "./ThreadDocksPanel";
import { AppProvider } from "@/renderer/components/ui/provider";
import { useAppStore } from "@/renderer/state/appStore";
import { clearPendingRuntimeEvents } from "@/renderer/state/remote";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useDevTerminalStore } from "@/renderer/state/devTerminalStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useThreadSubAgentDockStore } from "@/renderer/state/threadSubAgentDockStore";
import { useThreadGoalDockStore } from "@/renderer/state/threadGoalDockStore";
import { useThreadTodoDockStore } from "@/renderer/state/threadTodoDockStore";
import { useThreadBackgroundTasksDockStore } from "@/renderer/state/threadBackgroundTasksDockStore";
import { useThreadTransferStore } from "@/renderer/state/threadTransferStore";
import { ThreadView } from "./ThreadView";
import { ThreadToolRail } from "./ThreadToolRail";

const { bridge, captureFileCheckpoint, runtimeActions } = vi.hoisted(() => ({
  bridge: {
    startThread: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    ensureThreadRunning: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    interruptThread: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    setPendingSteer: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    queueThreadFollowUp: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    clearPendingSteer: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    writeTerminal: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    searchProjectFiles: vi
      .fn<() => Promise<{ entries: unknown[]; totalIndexed: number }>>()
      .mockResolvedValue({ entries: [], totalIndexed: 0 }),
    dbGetThreadRuntimeItems: vi.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    dbGetThreadCompletedTurns: vi.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    dbGetThreadContextUsage: vi.fn<() => Promise<unknown | null>>().mockResolvedValue(null),
    getProviderUsage: vi.fn<() => Promise<null>>().mockResolvedValue(null),
    setRendererEventInterests: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  },
  captureFileCheckpoint: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  runtimeActions: {
    changeThreadConfig: vi.fn<() => void>(),
    resolveThreadServerRequest: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    submitThreadInput: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  },
}));

vi.mock("@/renderer/actions/threadRuntimeActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/actions/threadRuntimeActions")>()),
  changeThreadConfig: runtimeActions.changeThreadConfig,
  resolveThreadServerRequest: runtimeActions.resolveThreadServerRequest,
  submitThreadInput: runtimeActions.submitThreadInput,
}));

vi.mock("../../bridge", () => ({
  readBridge: () => bridge,
  isRemoteSession: () => false,
  isCompactClientSurface: () => false,
  isDevApp: () => false,
  isMac: () => false,
}));

const transferAvailability = vi.hoisted(() => ({ available: false }));
vi.mock("@/renderer/hooks/useThreadTransferAvailable", () => ({
  useThreadTransferAvailable: () => transferAvailability.available,
}));

vi.mock("@/renderer/state/fileCheckpointActions", () => ({
  captureFileCheckpoint,
  hydrateFileCheckpoints: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  finalizeFileCheckpoint: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
}));

vi.mock("./TerminalPane", () => ({
  TerminalPane: (props: { onTerminalResize?: (size: { cols: number; rows: number }) => void }) => (
    <div>
      terminal pane
      <button onClick={() => props.onTerminalResize?.({ cols: 120, rows: 40 })} type="button">
        report terminal size
      </button>
    </div>
  ),
}));

function renderThreadView(props: Parameters<typeof ThreadView>[0]) {
  return render(
    <AppProvider>
      <ThreadView {...props} />
    </AppProvider>,
  );
}

const HANDOFF_AGENTS = [
  agentStatusSchema.parse({
    kind: "claude",
    label: "Claude",
    installed: true,
    authState: "authenticated",
    capabilities: {},
  }),
];

function handoffThread(id: string): Thread {
  return {
    id,
    projectId: "project-1",
    title: "Handoff",
    agentKind: "codex",
    config: { model: "gpt-5.4" },
    presentationMode: "gui",
    status: "idle",
    attention: "none",
    canResumeWithConfig: true,
    archived: false,
    done: false,
    starred: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function hasAncestorWithClassFragment(element: HTMLElement | null, fragment: string): boolean {
  let current = element;
  while (current) {
    if (typeof current.className === "string" && current.className.includes(fragment)) {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

describe("ThreadView", () => {
  afterEach(() => {
    clearPendingRuntimeEvents();
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useSharedSettings.setState({
      agentSettings: {},
      collapseTerminalComposer: false,
      followUpBehavior: "steer",
      threadDocksPlacement: "composer",
    });
    useThreadTodoDockStore.setState({
      defaultCollapsed: false,
      byThreadId: {},
    });
    useThreadSubAgentDockStore.setState({ dismissedByThread: {} });
    useThreadGoalDockStore.setState({ dismissedByThread: {} });
    useThreadBackgroundTasksDockStore.setState({
      collapsed: false,
      dismissedTasksKeyByThread: {},
    });
    usePanelStore.setState({ rightPanelTab: "git" });
    useDevTerminalStore.getState().closePanel();
    useThreadTransferStore.setState({ sourceThreadId: null });
    transferAvailability.available = false;
    useAppStore.setState({
      runtimeItemIdsByThread: {},
      runtimeItemsByIdByThread: {},
      runtimeBackgroundTasksByThread: {},
      runtimeStructuralVersionByThread: {},
      runtimeRequestsByThread: {},
      threadDraftContents: {},
      provisioningWorktreeThreadIds: {},
      connectingThreadIds: {},
    });
  });

  it("fills the desktop pane so the composer stays at the bottom", () => {
    const { container } = renderThreadView({
      thread: {
        id: "thread-desktop-layout",
        projectId: "project-1",
        title: "Desktop layout",
        agentKind: "codex",
        config: { model: "gpt-5.4" },
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
        archived: false,
        done: false,
        starred: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: undefined,
      projectLocation: { kind: "windows", path: "C:\\repo" },
    });

    expect(container.querySelector("[data-poracode-thread-pane]")).toHaveClass(
      "flex",
      "min-h-0",
      "flex-col",
    );
  });

  it("opens a new draft in the exact project from the header breadcrumb", () => {
    useAppStore.setState({ view: { kind: "home" } });
    renderThreadView({
      thread: {
        id: "thread-project-breadcrumb",
        projectId: "remote:desktop-1:project:p1",
        title: "Breadcrumb",
        agentKind: "codex",
        config: { model: "gpt-5.4" },
        status: "idle",
        attention: "none",
        canResumeWithConfig: false,
        archived: false,
        done: false,
        starred: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: undefined,
      projectLocation: { kind: "windows", path: "C:\\repo" },
      projectName: "Repo",
      isWsl: true,
    });

    const projectButton = screen.getByRole("button", { name: "New thread in Repo" });
    expect(projectButton.className).toContain("h-6");
    expect(projectButton.className).toContain("poracode-thread-pane-project");
    expect(within(projectButton).getByText("Repo")).toBeInTheDocument();
    // The breadcrumb belongs beside the title, not in the right-side actions.
    expect(projectButton.closest("[data-poracode-thread-header-controls]")).toBeNull();
    expect(screen.getByText("WSL")).toBeInTheDocument();
    fireEvent.click(projectButton);

    expect(useAppStore.getState().view).toEqual({
      kind: "draft",
      projectId: "remote:desktop-1:project:p1",
    });
  });

  it("keeps machine transfer on the main pane's contextual handoff", async () => {
    transferAvailability.available = true;
    renderThreadView({
      thread: handoffThread("thread-main-handoff"),
      agentStatus: undefined,
      projectLocation: { kind: "windows", path: "C:\\repo" },
      dragHandleRef: vi.fn<(element: Element | null) => void>(),
      installedAgents: HANDOFF_AGENTS,
      onContinueInProvider: vi.fn<() => void>(),
    });

    const handoff = screen.getByRole("button", { name: "Hand off thread" });
    expect(handoff.closest("[data-poracode-thread-drag-target]")).toBeNull();
    fireEvent.click(handoff);
    const menu = await screen.findByRole("menu", { name: "Hand off thread" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Move to another machine" }));
    expect(useThreadTransferStore.getState().sourceThreadId).toBe("thread-main-handoff");
  });

  it("keeps machine transfer out of detached windows while provider handoff remains", async () => {
    transferAvailability.available = true;
    renderThreadView({
      thread: handoffThread("thread-window-handoff"),
      agentStatus: undefined,
      projectLocation: { kind: "windows", path: "C:\\repo" },
      surface: "window",
      installedAgents: HANDOFF_AGENTS,
      onContinueInProvider: vi.fn<() => void>(),
    });

    expect(screen.queryByRole("button", { name: "Hand off thread" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Continue in another provider" }));
    await screen.findByRole("dialog", { name: "Continue in another provider" });
  });

  it.each(["gui", "terminal"] as const)(
    "accepts panel attachment drops only for GUI presentation (%s)",
    (presentationMode) => {
      const now = new Date().toISOString();
      const { container } = renderThreadView({
        thread: {
          id: `thread-drop-${presentationMode}`,
          projectId: "project-1",
          title: "Attachment drop",
          agentKind: "codex",
          config: { model: "gpt-5.4" },
          status: "idle",
          attention: "none",
          canResumeWithConfig: true,
          archived: false,
          done: false,
          starred: false,
          presentationMode,
          createdAt: now,
          updatedAt: now,
        },
        agentStatus: {
          kind: "codex",
          label: "Codex",
          installed: true,
          authState: "authenticated",
          capabilities: {
            models: [{ id: "gpt-5.4", label: "5.4" }],
            efforts: ["low"],
            modelEfforts: {},
            modes: ["agent"],
            approvalPolicies: [{ id: "on-request", label: "On Request" }],
            sandboxModes: [{ id: "read-only", label: "Read Only" }],
            supportsResume: true,
            supportsDirectInput: true,
            liveInputMode: presentationMode === "gui" ? "server" : "terminal",
            presentationMode,
            settingDefs: [],
          },
        },
        projectLocation: { kind: "windows", path: "C:\\repo" },
      });
      const panel = container.querySelector("[data-poracode-thread-pane]")!;
      const dataTransfer = {
        types: ["application/poracode-composer-file"],
        files: [],
        getData: () => JSON.stringify({ path: "C:\\repo\\notes.txt", type: "file" }),
      };

      fireEvent.dragEnter(panel, { dataTransfer });
      expect(screen.queryByText("Drop here to attach") !== null).toBe(presentationMode === "gui");
      fireEvent.drop(panel, { dataTransfer });
      expect(screen.queryByText("notes.txt") !== null).toBe(presentationMode === "gui");
      expect(screen.queryByText("Drop here to attach")).not.toBeInTheDocument();

      if (presentationMode === "terminal") {
        fireEvent.drop(screen.getByRole("textbox"), { dataTransfer });
      }
      expect(screen.getByText("notes.txt")).toBeInTheDocument();
    },
  );

  it("does not render MCP controls in active-thread headers", () => {
    renderThreadView({
      thread: {
        id: "thread-browser-mcp",
        projectId: "project-1",
        title: "Browser thread",
        agentKind: "codex",
        config: {
          model: "gpt-5.4",
          browserMcp: true,
          computerUse: true,
        },
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
        archived: false,
        done: false,
        starred: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: {
        kind: "codex",
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "gpt-5.4", label: "5.4" }],
          efforts: ["low"],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "on-request", label: "On Request" }],
          sandboxModes: [{ id: "read-only", label: "Read Only" }],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "terminal",
          presentationMode: "terminal",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
    });

    expect(screen.queryByLabelText("Browser MCP enabled for this thread")).toBeNull();
    expect(
      screen.queryByLabelText(
        "Computer Use enabled — the agent drives desktop apps in the background; it only takes over the mouse and keyboard when a step explicitly needs the foreground or when a system-approved desktop portal requires it",
      ),
    ).toBeNull();
    expect(screen.queryByLabelText("Disable Browser MCP")).toBeNull();
    expect(screen.queryByLabelText("Disable Computer Use")).toBeNull();
    expect(runtimeActions.changeThreadConfig).not.toHaveBeenCalled();
  });

  it("keeps thread actions reachable without duplicate compact title chrome", async () => {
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

    const prevProjects = useAppStore.getState().projects;
    useAppStore.setState({
      projects: [
        {
          id: "project-1",
          name: "Repo",
          location: { kind: "windows", path: "C:\\repo" },
          createdAt: "2026-07-01T00:00:00.000Z",
          scripts: { actions: [] },
        } as never,
      ],
    });
    try {
      const { container } = renderThreadView({
        thread: {
          id: "thread-mobile-header",
          projectId: "project-1",
          title: "Mobile thread",
          agentKind: "codex",
          config: { model: "gpt-5.4" },
          status: "idle",
          attention: "none",
          canResumeWithConfig: true,
          archived: false,
          done: false,
          starred: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        agentStatus: undefined,
        projectLocation: { kind: "windows", path: "C:\\repo" },
        onMarkDone: () => undefined,
      });

      const header = container.querySelector("[data-poracode-thread-header]");
      expect(header).toHaveAttribute("data-compact", "true");
      expect(header).not.toHaveClass("hidden");
      expect(header?.querySelector(".poracode-thread-pane-title")).not.toBeNull();
      expect(header?.querySelector("[data-poracode-thread-actions]")).toBeNull();
      expect(screen.queryByRole("button", { name: "Mark Done" })).toBeNull();
      expect(screen.queryByRole("button", { name: /^Thread actions/ })).toBeNull();
      expect(screen.queryByRole("button", { name: "Thread info" })).toBeNull();
      const toolsTrigger = screen.getByRole("button", { name: "Show thread tools" });
      expect(screen.queryByRole("menu")).toBeNull();

      fireEvent.click(toolsTrigger);

      expect(await screen.findByRole("menu")).toBeInTheDocument();
      expect(toolsTrigger).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByRole("menuitem", { name: "Thread info" })).toBeInTheDocument();
      fireEvent.click(await screen.findByRole("menuitem", { name: "Terminal" }));
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    } finally {
      useAppStore.setState({ projects: prevProjects });
    }
  });

  it.each([
    { done: false, label: "Mark Done" },
    { done: true, label: "Unmark Done" },
  ])("toggles done from the header when done is $done", ({ done, label }) => {
    const onMarkDone = vi.fn<() => void>();
    renderThreadView({
      thread: {
        id: "thread-header-done",
        projectId: "project-1",
        title: "Header done thread",
        agentKind: "codex",
        config: { model: "gpt-5.4" },
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
        archived: false,
        done,
        starred: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: undefined,
      projectLocation: { kind: "windows", path: "C:\\repo" },
      onMarkDone,
    });

    fireEvent.click(screen.getByRole("button", { name: label }));

    expect(onMarkDone).toHaveBeenCalledOnce();
  });

  it("shows the Done button once a mounted pane gains the action", () => {
    const props: Parameters<typeof ThreadView>[0] = {
      thread: handoffThread("thread-gains-done"),
      agentStatus: undefined,
      projectLocation: { kind: "windows", path: "C:\\repo" },
    };
    const { rerender } = renderThreadView(props);
    expect(screen.queryByRole("button", { name: "Mark Done" })).toBeNull();

    rerender(
      <AppProvider>
        <ThreadView {...props} onMarkDone={() => undefined} />
      </AppProvider>,
    );

    const button = screen.getByRole("button", { name: "Mark Done" });
    // The tooltip wrapper must not add a second, inert button stop.
    expect(button.parentElement?.closest('[role="button"], [tabindex="0"]')).toBeNull();
  });

  it("does not infer MCP enablement from the provider identity", () => {
    renderThreadView({
      thread: {
        id: "thread-opencode-browser-mcp",
        projectId: "project-1",
        title: "OpenCode browser thread",
        agentKind: "opencode",
        config: {
          model: "opencode/big-pickle",
        },
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
        archived: false,
        done: false,
        starred: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: {
        kind: "opencode",
        label: "OpenCode",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "opencode/big-pickle", label: "Big Pickle" }],
          efforts: [],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "default", label: "Default" }],
          sandboxModes: [],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "gui",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
    });

    expect(screen.queryByLabelText("Browser MCP enabled for this thread")).toBeNull();
    expect(screen.queryByLabelText("Disable Browser MCP")).toBeNull();
    expect(runtimeActions.changeThreadConfig).not.toHaveBeenCalled();
  });

  it("starts a queued launch after the terminal reports its first size", async () => {
    const onLaunchConsumed = vi.fn<() => void>();

    renderThreadView({
      thread: {
        id: "thread-launch",
        projectId: "project-1",
        title: "Queued Codex thread",
        agentKind: "codex",
        config: {
          model: "gpt-5.4",
        },
        status: "launching",
        attention: "none",
        canResumeWithConfig: false,
        archived: false,
        done: false,
        starred: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: {
        kind: "codex",
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "gpt-5.4", label: "5.4" }],
          efforts: ["low"],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "on-request", label: "On Request" }],
          sandboxModes: [{ id: "read-only", label: "Read Only" }],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "terminal",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
      pendingLaunchPrompt: "hi",
      onLaunchConsumed,
    });

    expect(bridge.startThread).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("report terminal size"));

    await waitFor(() => {
      expect(onLaunchConsumed).toHaveBeenCalledTimes(1);
      expect(bridge.startThread).toHaveBeenCalledWith({
        threadId: "thread-launch",
        projectLocation: {
          kind: "windows",
          path: "C:\\repo",
        },
        agentKind: "codex",
        config: {
          model: "gpt-5.4",
        },
        prompt: "hi",
        mcpServers: [],
        disabledBuiltInMcpServerIds: [],
        disabledBuiltInMcpTools: {},
        projectPluginOverrides: {},
        initialSize: {
          cols: 120,
          rows: 40,
        },
      });
    });
  });

  it("marks an automatic queued launch in the start request", async () => {
    const onLaunchConsumed = vi.fn<() => void>();

    renderThreadView({
      thread: {
        id: "thread-automatic-launch",
        projectId: "project-1",
        title: "Automatic queued Codex thread",
        agentKind: "codex",
        config: {
          model: "gpt-5.4",
        },
        status: "launching",
        attention: "none",
        canResumeWithConfig: false,
        archived: false,
        done: false,
        starred: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: {
        kind: "codex",
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "gpt-5.4", label: "5.4" }],
          efforts: ["low"],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "on-request", label: "On Request" }],
          sandboxModes: [{ id: "read-only", label: "Read Only" }],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "terminal",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
      pendingLaunchPrompt: "hi",
      pendingLaunchAutomaticPrompt: true,
      onLaunchConsumed,
    });

    fireEvent.click(screen.getByText("report terminal size"));

    await waitFor(() => {
      expect(onLaunchConsumed).toHaveBeenCalledTimes(1);
      expect(bridge.startThread).toHaveBeenCalledWith(
        expect.objectContaining({ prompt: "hi", automaticPrompt: true }),
      );
    });
  });

  it("renders a GUI launch prompt and marks working before awaiting the file checkpoint", async () => {
    let resolveCapture!: () => void;
    captureFileCheckpoint.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveCapture = resolve;
      }),
    );
    const thread: Thread = {
      id: "thread-gui-launch",
      projectId: "project-1",
      title: "Queued chat thread",
      agentKind: "codex",
      config: {
        model: "gpt-5.4",
      },
      status: "launching",
      attention: "none",
      canResumeWithConfig: false,
      archived: false,
      done: false,
      starred: false,
      presentationMode: "gui",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    useAppStore.setState({ threads: [thread] });

    renderThreadView({
      thread,
      agentStatus: {
        kind: "codex",
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "gpt-5.4", label: "5.4" }],
          efforts: ["low"],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "on-request", label: "On Request" }],
          sandboxModes: [{ id: "read-only", label: "Read Only" }],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "gui",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
      pendingLaunchPrompt: "hi",
      onLaunchConsumed: () => undefined,
    });

    await waitFor(() => expect(captureFileCheckpoint).toHaveBeenCalled());

    const optimisticItemId = useAppStore.getState().runtimeItemIdsByThread[thread.id]?.[0];
    expect(optimisticItemId).toEqual(expect.stringMatching(/^user-/));
    expect(useAppStore.getState().threads.find((item) => item.id === thread.id)?.status).toBe(
      "working",
    );
    expect(bridge.startThread).not.toHaveBeenCalled();

    resolveCapture();

    await waitFor(() => expect(bridge.startThread).toHaveBeenCalled());
  });

  it.each(["success", "failure"])(
    "settles a stored GUI reconnect on %s without another start",
    async (outcome) => {
      const onLaunchFailed = vi.fn<(message: string) => void>();
      if (outcome === "failure")
        bridge.ensureThreadRunning.mockRejectedValueOnce(new Error("resume unavailable"));
      const thread: Thread = {
        id: "thread-gui-reconnect",
        projectId: "project-1",
        title: "Reconnecting chat thread",
        agentKind: "codex",
        config: { model: "gpt-5.4" },
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
        sessionRef: {
          providerSessionId: "session-gui-reconnect",
          discoveredAt: new Date().toISOString(),
        },
        archived: false,
        done: false,
        starred: false,
        presentationMode: "gui",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      useAppStore.setState({
        threads: [thread],
        connectingThreadIds: { [thread.id]: "connection-1" },
      });

      renderThreadView({
        thread,
        agentStatus: {
          kind: "codex",
          label: "Codex",
          installed: true,
          authState: "authenticated",
          capabilities: {
            models: [{ id: "gpt-5.4", label: "5.4" }],
            efforts: ["low"],
            modelEfforts: {},
            modes: ["agent"],
            approvalPolicies: [{ id: "on-request", label: "On Request" }],
            sandboxModes: [{ id: "read-only", label: "Read Only" }],
            supportsResume: true,
            supportsDirectInput: true,
            liveInputMode: "server",
            presentationMode: "gui",
            settingDefs: [],
          },
        },
        projectLocation: { kind: "windows", path: "C:\\repo" },
        pendingLaunchPrompt: "",
        onLaunchConsumed: () => undefined,
        onLaunchFailed,
      });

      await waitFor(() => expect(bridge.ensureThreadRunning).toHaveBeenCalledTimes(1));
      expect(bridge.startThread).not.toHaveBeenCalled();
      await waitFor(() => {
        expect(useAppStore.getState().connectingThreadIds[thread.id]).toBeUndefined();
      });
      expect(onLaunchFailed.mock.calls).toEqual(
        outcome === "failure" ? [["resume unavailable"]] : [],
      );
    },
  );

  it("forwards launch rejection messages to the launch failure callback", async () => {
    bridge.startThread.mockRejectedValueOnce(new Error("launcher boom"));
    const onLaunchConsumed = vi.fn<() => void>();
    const onLaunchFailed = vi.fn<(message: string) => void>();

    renderThreadView({
      thread: {
        id: "thread-launch-error",
        projectId: "project-1",
        title: "Queued Codex thread",
        agentKind: "codex",
        config: {
          model: "gpt-5.4",
        },
        status: "launching",
        attention: "none",
        canResumeWithConfig: false,
        archived: false,
        done: false,
        starred: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: {
        kind: "codex",
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "gpt-5.4", label: "5.4" }],
          efforts: ["low"],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "on-request", label: "On Request" }],
          sandboxModes: [{ id: "read-only", label: "Read Only" }],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "terminal",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
      pendingLaunchPrompt: "hi",
      onLaunchConsumed,
      onLaunchFailed,
    });

    fireEvent.click(screen.getByText("report terminal size"));

    await waitFor(() => {
      expect(onLaunchConsumed).toHaveBeenCalledTimes(1);
      expect(onLaunchFailed).toHaveBeenCalledWith("launcher boom");
    });
  });

  it("strips Electron IPC framing from launch errors before surfacing them", async () => {
    bridge.startThread.mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'poracode:start-thread': Error: This conversation can't be resumed.",
      ),
    );
    const onLaunchFailed = vi.fn<(message: string) => void>();

    renderThreadView({
      thread: {
        id: "thread-launch-ipc-error",
        projectId: "project-1",
        title: "Cursor resume",
        agentKind: "cursor",
        config: { model: "auto" },
        status: "launching",
        attention: "none",
        canResumeWithConfig: false,
        archived: false,
        done: false,
        starred: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: {
        kind: "cursor",
        label: "Cursor",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "auto", label: "Auto" }],
          efforts: [],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "default", label: "Default" }],
          sandboxModes: [],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "terminal",
          presentationMode: "terminal",
          settingDefs: [],
        },
      },
      projectLocation: { kind: "posix", path: "/tmp" },
      pendingLaunchPrompt: "hi",
      onLaunchConsumed: () => undefined,
      onLaunchFailed,
    });

    fireEvent.click(screen.getByText("report terminal size"));

    await waitFor(() => {
      expect(onLaunchFailed).toHaveBeenCalledWith("This conversation can't be resumed.");
    });
  });

  it("renders a server-mode composer for Codex live threads", () => {
    renderThreadView({
      thread: {
        id: "thread-1",
        projectId: "project-1",
        title: "Codex thread",
        agentKind: "codex",
        config: {
          model: "gpt-5.4",
        },
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
        archived: false,
        done: false,
        starred: false,
        sessionRef: {
          providerSessionId: "session-1",
          discoveredAt: new Date().toISOString(),
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: {
        kind: "codex",
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "gpt-5.4", label: "5.4" }],
          efforts: ["low"],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "on-request", label: "On Request" }],
          sandboxModes: [{ id: "read-only", label: "Read Only" }],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "terminal",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
    });

    expect(
      screen.getByPlaceholderText("Ask Codex anything about this workspace"),
    ).toBeInTheDocument();
    expect(screen.getByText("terminal pane")).toBeInTheDocument();
  });

  it("disables the composer for inactive Codex threads", () => {
    renderThreadView({
      thread: {
        id: "thread-inactive",
        projectId: "project-1",
        title: "Inactive Codex thread",
        agentKind: "codex",
        config: {
          model: "gpt-5.4",
        },
        status: "inactive",
        attention: "none",
        canResumeWithConfig: false,
        archived: false,
        done: false,
        starred: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: {
        kind: "codex",
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "gpt-5.4", label: "5.4" }],
          efforts: ["low"],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "on-request", label: "On Request" }],
          sandboxModes: [{ id: "read-only", label: "Read Only" }],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "terminal",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
    });

    expect(screen.getByPlaceholderText("Ask Codex anything about this workspace")).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("shows a loading overlay without the composer while a terminal Codex thread is launching", () => {
    renderThreadView({
      thread: {
        id: "thread-launching",
        projectId: "project-1",
        title: "Launching Codex thread",
        agentKind: "codex",
        config: {
          model: "gpt-5.4",
        },
        status: "launching",
        attention: "none",
        canResumeWithConfig: false,
        archived: false,
        done: false,
        starred: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: {
        kind: "codex",
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "gpt-5.4", label: "5.4" }],
          efforts: ["low"],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "on-request", label: "On Request" }],
          sandboxModes: [{ id: "read-only", label: "Read Only" }],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "terminal",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
    });

    expect(screen.getByRole("img", { name: "Loading" })).toBeInTheDocument();
    // Terminal composer stays hidden during launching — only the loader overlay is visible.
    expect(
      screen.queryByPlaceholderText("Ask Codex anything about this workspace"),
    ).not.toBeInTheDocument();
  });

  it("disables only Send while a GUI ACP thread is launching", () => {
    renderThreadView({
      thread: {
        id: "thread-gui-launching",
        projectId: "project-1",
        title: "Launching GUI Codex thread",
        agentKind: "codex",
        config: {
          model: "gpt-5.4",
        },
        status: "launching",
        attention: "none",
        canResumeWithConfig: false,
        presentationMode: "gui",
        sessionRef: {
          providerSessionId: "session-gui-launching",
          discoveredAt: new Date().toISOString(),
        },
        archived: false,
        done: false,
        starred: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: {
        kind: "codex",
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "gpt-5.4", label: "5.4" }],
          efforts: ["low"],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "on-request", label: "On Request" }],
          sandboxModes: [{ id: "read-only", label: "Read Only" }],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "gui",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
    });

    expect(screen.queryByText("terminal pane")).not.toBeInTheDocument();
    const input = screen.getByPlaceholderText("Ask Codex anything about this workspace");
    expect(input).toBeInTheDocument();
    expect(input.getAttribute("aria-disabled")).not.toBe("true");
    expect(screen.getAllByLabelText("Select model")[0]).not.toBeDisabled();
    input.textContent = "test";
    fireEvent.input(input);
    expect(screen.queryByLabelText("Stop response")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Send message")).toBeDisabled();
  });

  it("keeps Claude live threads terminal-driven", () => {
    renderThreadView({
      thread: {
        id: "thread-2",
        projectId: "project-1",
        title: "Claude thread",
        agentKind: "claude",
        config: {
          model: "sonnet",
        },
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
        archived: false,
        done: false,
        starred: false,
        sessionRef: {
          providerSessionId: "session-2",
          discoveredAt: new Date().toISOString(),
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: {
        kind: "claude",
        label: "Claude Code",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "sonnet", label: "Sonnet" }],
          efforts: ["low"],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "default", label: "Default" }],
          sandboxModes: [],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "terminal",
          presentationMode: "terminal",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
    });

    expect(
      screen.queryByPlaceholderText("Ask Codex anything about this workspace"),
    ).not.toBeInTheDocument();
    expect(screen.getByText("terminal pane")).toBeInTheDocument();
  });

  it("hides the terminal pane for server-backed GUI presentation", () => {
    renderThreadView({
      thread: {
        id: "thread-gui",
        projectId: "project-1",
        title: "GUI Codex thread",
        agentKind: "codex",
        config: {
          model: "gpt-5.4",
        },
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
        archived: false,
        done: false,
        starred: false,
        sessionRef: {
          providerSessionId: "session-gui",
          discoveredAt: new Date().toISOString(),
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: {
        kind: "codex",
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "gpt-5.4", label: "5.4" }],
          efforts: ["low"],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "on-request", label: "On Request" }],
          sandboxModes: [{ id: "read-only", label: "Read Only" }],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "gui",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
    });

    expect(screen.queryByText("terminal pane")).not.toBeInTheDocument();
    expect(
      screen.getByPlaceholderText("Ask Codex anything about this workspace"),
    ).toBeInTheDocument();
  });

  it("renders ExitPlanMode as an approval and leaves plan mode when accepted", async () => {
    const now = new Date().toISOString();
    const rawSummary = 'ExitPlanMode: {"plan":"# Plan"}';

    useAppStore.setState({
      projects: [
        {
          id: "project-1",
          name: "Repo",
          location: { kind: "windows", path: "C:\\repo" },
          createdAt: now,
        },
      ],
      runtimeRequestsByThread: {
        "thread-claude-plan": [
          {
            requestId: "perm-plan",
            threadId: "thread-claude-plan",
            requestType: "tool_user_input",
            receivedAt: now,
            payload: {
              summary: "Proposed plan",
              details: {
                toolName: "ExitPlanMode",
                input: {
                  planFilePath: "C:\\Users\\sdsle\\.claude\\plans\\plan.md",
                },
              },
              options: [
                { optionId: "deny", label: "No, keep planning" },
                { optionId: "default", label: "Yes, and manually approve edits" },
                { optionId: "auto", label: "Yes, and switch to Auto" },
              ],
            },
          },
        ],
      },
    });

    renderThreadView({
      thread: {
        id: "thread-claude-plan",
        projectId: "project-1",
        title: "Claude plan thread",
        agentKind: "claude",
        config: {
          model: "opus",
          mode: "plan",
        },
        status: "needs_reply",
        attention: "needs_reply",
        canResumeWithConfig: true,
        archived: false,
        done: false,
        starred: false,
        presentationMode: "gui",
        sessionRef: {
          providerSessionId: "session-claude-plan",
          discoveredAt: now,
        },
        createdAt: now,
        updatedAt: now,
      },
      agentStatus: {
        kind: "claude",
        label: "Claude Code",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "opus", label: "Opus" }],
          efforts: ["low"],
          modelEfforts: {},
          modes: ["agent", "plan"],
          approvalPolicies: [
            { id: "auto", label: "Auto" },
            { id: "bypassPermissions", label: "Bypass Permissions" },
          ],
          sandboxModes: [],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "gui",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
    });

    expect(screen.getByText("Proposed plan")).toBeInTheDocument();
    expect(screen.queryByText(rawSummary)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open plan" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "No, keep planning" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Yes, and switch to Auto" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Yes, and manually approve edits" }));

    await waitFor(() => {
      expect(runtimeActions.changeThreadConfig).toHaveBeenCalledWith("thread-claude-plan", {
        model: "opus",
        mode: "agent",
        approvalPolicy: "default",
      });
      expect(runtimeActions.resolveThreadServerRequest).toHaveBeenCalledWith("thread-claude-plan", {
        requestId: "perm-plan",
        method: "requestPermission",
        response: { optionId: "default" },
        analytics: {
          outcome: "accepted",
          requestType: "tool_user_input",
        },
      });
    });
  });

  it("keeps plan mode when a plan review asks for revisions", async () => {
    const now = new Date().toISOString();

    useAppStore.setState({
      projects: [
        {
          id: "project-1",
          name: "Repo",
          location: { kind: "windows", path: "C:\\repo" },
          createdAt: now,
        },
      ],
      runtimeRequestsByThread: {
        "thread-kimi-revise": [
          {
            requestId: "perm-plan",
            threadId: "thread-kimi-revise",
            requestType: "tool_user_input",
            receivedAt: now,
            payload: {
              summary: "Proposed plan",
              details: {
                toolName: "ExitPlanMode",
                input: {
                  planFilePath: "C:\\Users\\sdsle\\.claude\\plans\\plan.md",
                },
              },
              options: [
                { optionId: "plan_approve", label: "Approve" },
                { optionId: "plan_revise", label: "Revise" },
                { optionId: "plan_reject_and_exit", label: "Reject and Exit" },
              ],
            },
          },
        ],
      },
    });

    renderThreadView({
      thread: {
        id: "thread-kimi-revise",
        projectId: "project-1",
        title: "Claude plan thread",
        agentKind: "claude",
        config: {
          model: "opus",
          mode: "plan",
        },
        status: "needs_reply",
        attention: "needs_reply",
        canResumeWithConfig: true,
        archived: false,
        done: false,
        starred: false,
        presentationMode: "gui",
        sessionRef: {
          providerSessionId: "session-claude-plan",
          discoveredAt: now,
        },
        createdAt: now,
        updatedAt: now,
      },
      agentStatus: {
        kind: "claude",
        label: "Claude Code",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "opus", label: "Opus" }],
          efforts: ["low"],
          modelEfforts: {},
          modes: ["agent", "plan"],
          approvalPolicies: [
            { id: "auto", label: "Auto" },
            { id: "bypassPermissions", label: "Bypass Permissions" },
          ],
          sandboxModes: [],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "gui",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
    });

    expect(screen.getByText("Proposed plan")).toBeInTheDocument();

    // "Revise" reads as positive to the negative-option pattern, but Kimi keeps
    // plan mode active for it — the composer must not drop out of plan mode.
    fireEvent.click(screen.getByRole("button", { name: "Revise" }));

    await waitFor(() => {
      expect(runtimeActions.resolveThreadServerRequest).toHaveBeenCalledWith("thread-kimi-revise", {
        requestId: "perm-plan",
        method: "requestPermission",
        response: { optionId: "plan_revise" },
        analytics: {
          outcome: "accepted",
          requestType: "tool_user_input",
        },
      });
    });
    expect(runtimeActions.changeThreadConfig).not.toHaveBeenCalled();
  });

  it("uses the ACP composer controls for per-thread GUI presentation", () => {
    useSharedSettings.setState({ collapseTerminalComposer: true });

    renderThreadView({
      thread: {
        id: "thread-gui-codex",
        projectId: "project-1",
        title: "GUI Codex thread",
        agentKind: "codex",
        config: {
          model: "gpt-5.4",
          effort: "medium",
        },
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
        archived: false,
        done: false,
        starred: false,
        presentationMode: "gui",
        sessionRef: {
          providerSessionId: "session-gui",
          discoveredAt: new Date().toISOString(),
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: {
        kind: "codex",
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "gpt-5.4", label: "5.4" }],
          efforts: ["low", "medium"],
          modelEfforts: {},
          fastModels: ["gpt-5.4"],
          modes: ["agent"],
          approvalPolicies: [
            { id: "on-request", label: "On Request" },
            { id: "on-failure", label: "On Failure" },
            { id: "never", label: "Never" },
          ],
          sandboxModes: [
            { id: "read-only", label: "Read Only" },
            { id: "workspace-write", label: "Workspace Write" },
            { id: "danger-full-access", label: "Danger Full Access" },
          ],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "terminal",
          presentationMode: "terminal",
          presentationModes: ["terminal", "gui"],
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
    });

    expect(screen.queryByText("terminal pane")).not.toBeInTheDocument();
    expect(
      screen.getByPlaceholderText("Ask Codex anything about this workspace"),
    ).toBeInTheDocument();
    expect(screen.getAllByText("5.4").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Medium").length).toBeGreaterThan(0);
    expect(screen.queryByText("Normal")).not.toBeInTheDocument();
    expect(screen.getAllByLabelText("Fast").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Work" })).not.toBeInTheDocument();
    expect(screen.getAllByText("Default permissions").length).toBeGreaterThan(0);
    expect(screen.queryByLabelText("Collapse composer")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Show composer")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Add attachment or capability" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Plan" }));
    expect(runtimeActions.changeThreadConfig).toHaveBeenCalledWith(
      "thread-gui-codex",
      expect.objectContaining({
        mode: "plan",
      }),
    );
  });

  it("shows the plan chip without duplicating the latest plan row or hiding the live timer", async () => {
    const now = Date.now();
    const activeTurnStartedAt = new Date(now - 70_000).toISOString();
    const createdAt = new Date(now - 80_000).toISOString();

    useAppStore.setState({
      runtimeItemIdsByThread: {
        "thread-gui-plan": ["plan-old", "plan-1"],
      },
      runtimeItemsByIdByThread: {
        "thread-gui-plan": {
          "plan-old": {
            id: "plan-old",
            type: "plan",
            state: "completed",
            payload: {
              steps: [{ step: "Old inline todo", status: "completed" }],
            },
            streams: {},
          },
          "plan-1": {
            id: "plan-1",
            type: "plan",
            state: "updated",
            payload: {
              steps: [
                { step: "Build ACP todo dock", status: "in_progress" },
                { step: "Wire ACP todo placement", status: "pending" },
              ],
            },
            streams: {},
          },
        },
      },
    });

    renderThreadView({
      thread: {
        id: "thread-gui-plan",
        projectId: "project-1",
        title: "GUI Copilot thread",
        agentKind: "copilot",
        config: {
          model: "gpt-5.4",
        },
        status: "working",
        attention: "working",
        canResumeWithConfig: true,
        archived: false,
        done: false,
        starred: false,
        presentationMode: "gui",
        sessionRef: {
          providerSessionId: "session-gui-plan",
          discoveredAt: new Date().toISOString(),
        },
        createdAt,
        updatedAt: createdAt,
        activeTurnStartedAt,
      },
      agentStatus: {
        kind: "copilot",
        label: "Copilot",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "gpt-5.4", label: "5.4" }],
          efforts: ["high"],
          defaultEffort: "high",
          modelEfforts: {},
          modes: ["agent", "plan"],
          approvalPolicies: [{ id: "default", label: "Default" }],
          sandboxModes: [],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "gui",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
    });

    expect(screen.queryByLabelText("Thread todo dock")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show Plan" })).toHaveTextContent("0/2");
    expect(screen.queryByText("Build ACP todo dock")).not.toBeInTheDocument();
    expect(screen.queryByText("Old inline todo")).not.toBeInTheDocument();
    expect(screen.queryByText("No messages yet")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/^Working for 1m/)).toBeInTheDocument());
  });

  it("shows the active GUI goal chip outside the chat transcript", () => {
    useAppStore.setState({
      runtimeItemIdsByThread: {
        "thread-gui-goal": ["goal-1"],
      },
      runtimeItemsByIdByThread: {
        "thread-gui-goal": {
          "goal-1": {
            id: "goal-1",
            type: "goal",
            state: "completed",
            payload: {
              action: "set",
              objective: "Ship GUI goal dock",
              status: "active",
              tokensUsed: 120,
              timeUsedSeconds: 5,
              updatedAt: Date.now() / 1000,
            },
            streams: {},
          },
        },
      },
    });

    renderThreadView({
      thread: {
        id: "thread-gui-goal",
        projectId: "project-1",
        title: "GUI Codex goal thread",
        agentKind: "codex",
        config: {
          model: "gpt-5.4",
        },
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
        archived: false,
        done: false,
        starred: false,
        presentationMode: "gui",
        sessionRef: {
          providerSessionId: "session-gui-goal",
          discoveredAt: new Date().toISOString(),
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: {
        kind: "codex",
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "gpt-5.4", label: "5.4" }],
          efforts: ["low"],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "on-request", label: "On Request" }],
          sandboxModes: [{ id: "read-only", label: "Read Only" }],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "gui",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
    });

    expect(screen.queryByLabelText("Thread goal dock")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show Goal" })).toBeInTheDocument();
    expect(screen.queryByText("Ship GUI goal dock")).not.toBeInTheDocument();
    expect(screen.queryByText("Goal set")).not.toBeInTheDocument();
    expect(screen.queryByText("No messages yet")).not.toBeInTheDocument();
  });

  it("keeps a completed GUI goal chip", () => {
    useAppStore.setState({
      runtimeItemIdsByThread: {
        "thread-gui-goal-complete": ["goal-1"],
      },
      runtimeItemsByIdByThread: {
        "thread-gui-goal-complete": {
          "goal-1": {
            id: "goal-1",
            type: "goal",
            state: "completed",
            payload: {
              action: "updated",
              objective: "Ship completed GUI goal dock",
              status: "complete",
              tokensUsed: 120,
              timeUsedSeconds: 5,
              updatedAt: Date.now() / 1000,
            },
            streams: {},
          },
        },
      },
    });

    renderThreadView({
      thread: {
        id: "thread-gui-goal-complete",
        projectId: "project-1",
        title: "GUI completed goal thread",
        agentKind: "claude",
        config: {
          model: "sonnet",
        },
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
        archived: false,
        done: false,
        starred: false,
        presentationMode: "gui",
        sessionRef: {
          providerSessionId: "session-gui-goal-complete",
          discoveredAt: new Date().toISOString(),
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: {
        kind: "claude",
        label: "Claude Code",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "sonnet", label: "Sonnet" }],
          efforts: ["low"],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "default", label: "Default" }],
          sandboxModes: [],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "gui",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
    });

    expect(screen.queryByLabelText("Thread goal dock")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show Goal" })).toBeInTheDocument();
  });

  it("opens Thread Info from chips despite a saved composer placement", () => {
    useAppStore.setState({
      view: { kind: "thread", panes: ["thread-gui-plan"] },
      runtimeItemIdsByThread: {
        "thread-gui-plan": ["subagent-1", "plan-1"],
      },
      runtimeItemsByIdByThread: {
        "thread-gui-plan": {
          "subagent-1": {
            id: "subagent-1",
            type: "tool_call",
            state: "started",
            payload: {
              name: "spawnAgent",
              status: "running",
              isSubAgent: true,
              args: { description: "dismissed reviewer" },
            },
            streams: {},
          },
          "plan-1": {
            id: "plan-1",
            type: "plan",
            state: "updated",
            payload: {
              steps: [
                { step: "Build ACP todo dock", status: "in_progress" },
                { step: "Wire ACP todo placement", status: "pending" },
              ],
            },
            streams: {},
          },
        },
      },
      runtimeBackgroundTasksByThread: {
        "thread-gui-plan": [
          { taskId: "task-1", kind: "command", description: "Run background checks" },
        ],
      },
    });
    useThreadSubAgentDockStore.setState({
      dismissedByThread: { "thread-gui-plan": { "subagent-1": true } },
    });

    renderThreadView({
      thread: {
        id: "thread-gui-plan",
        projectId: "project-1",
        title: "GUI Codex thread",
        agentKind: "codex",
        config: {
          model: "gpt-5.4",
        },
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
        archived: false,
        done: false,
        starred: false,
        presentationMode: "gui",
        sessionRef: {
          providerSessionId: "session-gui-plan",
          discoveredAt: new Date().toISOString(),
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: {
        kind: "codex",
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "gpt-5.4", label: "5.4" }],
          efforts: ["low"],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "on-request", label: "On Request" }],
          sandboxModes: [{ id: "read-only", label: "Read Only" }],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "gui",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
    });

    expect(screen.queryByLabelText("Thread todo dock")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Background tasks")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Show docks in the right panel" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show Plan" }));
    expect(usePanelStore.getState().rightPanelTab).toBe("docks");
    expect(usePanelStore.getState().threadDocksPanelOpen).toBe(true);
    // Compact bubbles stand in for the docks above the composer. They are one
    // group for one panel: while the Docks tab shows, every bubble is pressed
    // and reads "Hide", because clicking any of them hides the panel.
    expect(screen.getByRole("button", { name: "Hide Plan" })).toBeInTheDocument();
    const backgroundBubble = screen.getByRole("button", { name: "Hide Background tasks" });
    expect(backgroundBubble).toHaveClass("poracode-floating-chrome--bubble");
    expect(backgroundBubble).toHaveAttribute("aria-pressed", "true");
    expect(backgroundBubble.querySelector("svg.lucide-activity")).not.toHaveClass(
      "motion-safe:animate-pulse",
    );
    expect(backgroundBubble.querySelector("svg.lucide-loader-circle")).toBeNull();

    // Closing the right panel leaves the chips available.
    act(() => closeAllPanels());
    expect(usePanelStore.getState().threadDocksPanelOpen).toBe(false);
    expect(screen.queryByLabelText("Thread todo dock")).not.toBeInTheDocument();
    expect(useSharedSettings.getState().threadDocksPlacement).toBe("composer");
    expect(screen.getByRole("button", { name: "Show Plan" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    // The bubble reopens the Docks tab focused on the plan.
    fireEvent.click(screen.getByRole("button", { name: "Show Plan" }));
    expect(usePanelStore.getState().threadDocksPanelOpen).toBe(true);
    expect(usePanelStore.getState().threadDocksFocus).toBe("plan");
    expect(screen.getByRole("button", { name: "Hide Plan" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // Any other bubble closes the shared panel instead of re-focusing it.
    fireEvent.click(screen.getByRole("button", { name: "Hide Background tasks" }));
    expect(usePanelStore.getState().threadDocksPanelOpen).toBe(false);

    // Reopening from that bubble focuses its own dock.
    fireEvent.click(screen.getByRole("button", { name: "Show Background tasks" }));
    expect(usePanelStore.getState().threadDocksPanelOpen).toBe(true);
    expect(usePanelStore.getState().threadDocksFocus).toBe("backgroundTasks");
    fireEvent.click(screen.getByRole("button", { name: "Hide Background tasks" }));
    expect(usePanelStore.getState().threadDocksPanelOpen).toBe(false);

    expect(screen.queryByLabelText("Thread todo dock")).not.toBeInTheDocument();
  });

  it("keeps todo dock collapse scoped to each thread", () => {
    useAppStore.setState({
      runtimeItemIdsByThread: {
        "thread-gui-plan-a": ["plan-a"],
        "thread-gui-plan-b": ["plan-b"],
      },
      runtimeItemsByIdByThread: {
        "thread-gui-plan-a": {
          "plan-a": {
            id: "plan-a",
            type: "plan",
            state: "updated",
            payload: {
              steps: [
                { step: "Plan A active step", status: "in_progress" },
                { step: "Plan A pending step", status: "pending" },
              ],
            },
            streams: {},
          },
        },
        "thread-gui-plan-b": {
          "plan-b": {
            id: "plan-b",
            type: "plan",
            state: "updated",
            payload: {
              steps: [
                { step: "Plan B active step", status: "in_progress" },
                { step: "Plan B pending step", status: "pending" },
              ],
            },
            streams: {},
          },
        },
      },
    });

    const { rerender } = renderThreadView({
      thread: {
        id: "thread-gui-plan-a",
        projectId: "project-1",
        title: "GUI Codex thread A",
        agentKind: "codex",
        config: {
          model: "gpt-5.4",
        },
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
        archived: false,
        done: false,
        starred: false,
        presentationMode: "gui",
        sessionRef: {
          providerSessionId: "session-gui-plan-a",
          discoveredAt: new Date().toISOString(),
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: {
        kind: "codex",
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "gpt-5.4", label: "5.4" }],
          efforts: ["low"],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "on-request", label: "On Request" }],
          sandboxModes: [{ id: "read-only", label: "Read Only" }],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "gui",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
    });

    const dock = render(
      <AppProvider>
        <ThreadDocksPanel threadId="thread-gui-plan-a" />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Collapse todo dock" }));

    expect(useThreadTodoDockStore.getState().byThreadId["thread-gui-plan-a"]).toMatchObject({
      collapsed: true,
    });
    expect(screen.getByLabelText("Thread todo dock")).toHaveAttribute("data-collapsed", "true");

    dock.unmount();
    rerender(
      <AppProvider>
        <ThreadView
          thread={{
            id: "thread-gui-plan-b",
            projectId: "project-1",
            title: "GUI Codex thread B",
            agentKind: "codex",
            config: {
              model: "gpt-5.4",
            },
            status: "idle",
            attention: "none",
            canResumeWithConfig: true,
            archived: false,
            done: false,
            starred: false,
            presentationMode: "gui",
            sessionRef: {
              providerSessionId: "session-gui-plan-b",
              discoveredAt: new Date().toISOString(),
            },
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }}
          agentStatus={{
            kind: "codex",
            label: "Codex",
            installed: true,
            authState: "authenticated",
            capabilities: {
              models: [{ id: "gpt-5.4", label: "5.4" }],
              efforts: ["low"],
              modelEfforts: {},
              modes: ["agent"],
              approvalPolicies: [{ id: "on-request", label: "On Request" }],
              sandboxModes: [{ id: "read-only", label: "Read Only" }],
              supportsResume: true,
              supportsDirectInput: true,
              liveInputMode: "server",
              presentationMode: "gui",
              settingDefs: [],
            },
          }}
          projectLocation={{
            kind: "windows",
            path: "C:\\repo",
          }}
        />
      </AppProvider>,
    );

    render(
      <AppProvider>
        <ThreadDocksPanel threadId="thread-gui-plan-b" />
      </AppProvider>,
    );
    expect(screen.getByLabelText("Thread todo dock")).toHaveAttribute("data-placement", "right");
    expect(screen.getByLabelText("Thread todo dock")).toHaveAttribute("data-collapsed", "false");
    expect(screen.getByText("Plan B pending step")).toBeInTheDocument();
  });

  it("offers the runtime debug inspector from the Thread actions menu for GUI threads", async () => {
    const now = new Date().toISOString();
    useAppStore.setState({
      projects: [
        {
          id: "project-1",
          name: "Repo",
          location: { kind: "windows", path: "C:\\repo" },
          createdAt: now,
        },
      ],
    });
    renderThreadView({
      thread: {
        id: "thread-gui-debug",
        projectId: "project-1",
        title: "GUI Codex debug thread",
        agentKind: "codex",
        config: {
          model: "gpt-5.4",
        },
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
        archived: false,
        done: false,
        starred: false,
        presentationMode: "gui",
        sessionRef: {
          providerSessionId: "session-gui-debug",
          discoveredAt: new Date().toISOString(),
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: {
        kind: "codex",
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "gpt-5.4", label: "5.4" }],
          efforts: ["low"],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "on-request", label: "On Request" }],
          sandboxModes: [{ id: "read-only", label: "Read Only" }],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "gui",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
    });

    expect(screen.queryByRole("button", { name: "Show runtime debug panel" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /^Thread actions:/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Show runtime debug panel" }));

    expect(screen.getByText("Runtime debug")).toBeInTheDocument();
    expect(screen.getByText("No runtime items yet for this thread.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^Thread actions:/ }));
    expect(
      await screen.findByRole("menuitem", { name: "Hide runtime debug panel" }),
    ).toBeInTheDocument();
  });

  it("keeps send disabled while a Codex thread is running", () => {
    renderThreadView({
      thread: {
        id: "thread-3",
        projectId: "project-1",
        title: "Codex thread",
        agentKind: "codex",
        config: {
          model: "gpt-5.4",
        },
        status: "working",
        attention: "none",
        canResumeWithConfig: true,
        archived: false,
        done: false,
        starred: false,
        sessionRef: {
          providerSessionId: "session-3",
          discoveredAt: new Date().toISOString(),
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: {
        kind: "codex",
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "gpt-5.4", label: "5.4" }],
          efforts: ["low"],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "on-request", label: "On Request" }],
          sandboxModes: [{ id: "read-only", label: "Read Only" }],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "terminal",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
    });

    const input = screen.getByPlaceholderText("Ask Codex anything about this workspace");
    input.textContent = "test";
    fireEvent.input(input);

    expect(screen.getByLabelText("Send message")).toBeDisabled();
  });

  it("keeps terminal presentation inside the same max-width shell as GUI", () => {
    renderThreadView({
      thread: {
        id: "thread-terminal-layout",
        projectId: "project-1",
        title: "Codex terminal thread",
        agentKind: "codex",
        config: {
          model: "gpt-5.4",
        },
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
        sessionRef: {
          providerSessionId: "session-layout",
          discoveredAt: new Date().toISOString(),
        },
        presentationMode: "terminal",
        archived: false,
        done: false,
        starred: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: {
        kind: "codex",
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "gpt-5.4", label: "5.4" }],
          efforts: ["low"],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "on-request", label: "On Request" }],
          sandboxModes: [{ id: "read-only", label: "Read Only" }],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "terminal",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
    });

    const terminalPane = screen.getByText("terminal pane");
    expect(hasAncestorWithClassFragment(terminalPane.parentElement, "max-w-[920px]")).toBe(true);
    expect(hasAncestorWithClassFragment(terminalPane.parentElement, "max-w-[1040px]")).toBe(true);
    const composer = screen.getByPlaceholderText("Ask Codex anything about this workspace");
    expect(hasAncestorWithClassFragment(composer, "max-w-[920px]")).toBe(true);
  });

  it("opens header thread tools as a standard dropdown menu", async () => {
    useAppStore.setState({
      projects: [
        {
          id: "project-1",
          name: "Repo",
          location: { kind: "windows", path: "C:\\repo" },
          createdAt: new Date().toISOString(),
        },
      ],
    });
    renderThreadView({
      thread: {
        id: "thread-split-tool-menu",
        projectId: "project-1",
        title: "Split pane thread",
        agentKind: "codex",
        config: {
          model: "gpt-5.4",
        },
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
        archived: false,
        done: false,
        starred: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: undefined,
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
      paneCount: 2,
      onMarkDone: () => undefined,
    });

    const headerTrigger = screen.getByRole("button", { name: "Show thread tools" });
    const headerRail = headerTrigger.closest("[data-poracode-thread-tool-rail]");

    expect(headerRail).toHaveAttribute("data-placement", "header");
    expect(screen.queryByRole("button", { name: "Thread info" })).toBeNull();
    expect(screen.getByRole("button", { name: /^Thread actions:/ })).toBeInTheDocument();
    expect(hasAncestorWithClassFragment(headerRail as HTMLElement, "@container")).toBe(true);
    expect(document.querySelector("[data-poracode-device-toggle]")).toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("button", { name: "Mark Done" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open in new window" })).toBeNull();

    fireEvent.pointerEnter(headerRail as HTMLElement);
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.click(headerTrigger);
    const menu = await screen.findByRole("menu");
    expect(menu).toBeInTheDocument();
    const labels = within(menu)
      .getAllByRole("menuitem")
      .map((item) => item.textContent);
    expect(labels).toEqual(["Git", "Files", "Terminal", "Notes", "Devices", "Thread info"]);

    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("opens the narrow tools menu on deliberate hover and survives pointer travel into it", async () => {
    const thread: Thread = {
      id: "thread-split-tools-hover",
      projectId: "project-1",
      title: "Hovered tools thread",
      agentKind: "codex",
      config: { model: "gpt-5.4" },
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
      archived: false,
      done: false,
      starred: false,
      worktreePath: "C:\\repo\\worktree",
      worktreeBranch: "feature",
      sessionRef: { providerSessionId: "session-hover", discoveredAt: "2026-10-19" },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    useAppStore.setState({
      projects: [
        {
          id: "project-1",
          name: "Repo",
          location: { kind: "windows", path: "C:\\repo" },
          createdAt: new Date().toISOString(),
        },
      ],
      threads: [thread],
    });
    renderThreadView({
      thread,
      agentStatus: undefined,
      projectLocation: { kind: "windows", path: "C:\\repo" },
      paneCount: 2,
    });
    const launcher = screen.getByRole("button", { name: "Show thread tools" });

    fireEvent.mouseEnter(launcher);
    const menu = await screen.findByRole("menu");
    expect(launcher).toHaveAttribute("aria-expanded", "true");

    fireEvent.mouseLeave(launcher);
    fireEvent.mouseEnter(menu);
    await act(() => new Promise((resolve) => setTimeout(resolve, 250)));
    expect(screen.getByRole("menu")).toBeInTheDocument();

    const info = within(menu).getByRole("menuitem", { name: "Thread info" });
    fireEvent.pointerEnter(info, { pointerType: "mouse" });
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Repo");
    expect(tooltip).toHaveTextContent("feature");
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(usePanelStore.getState().threadDocksPanelOpen).toBe(false);

    fireEvent.mouseLeave(menu);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("renames a desktop thread inline from the Thread actions menu", async () => {
    const now = new Date().toISOString();
    const target: Thread = {
      id: "thread-header-rename",
      projectId: "project-1",
      title: "Original title",
      agentKind: "codex",
      config: { model: "gpt-5.4" },
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
      archived: false,
      done: false,
      starred: false,
      createdAt: now,
      updatedAt: now,
    };
    useAppStore.setState({
      projects: [
        {
          id: "project-1",
          name: "Repo",
          location: { kind: "windows", path: "C:\\repo" },
          createdAt: now,
        },
      ],
      threads: [target],
    });
    renderThreadView({
      thread: target,
      agentStatus: undefined,
      projectLocation: { kind: "windows", path: "C:\\repo" },
    });

    fireEvent.click(screen.getByRole("button", { name: /^Thread actions:/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const input = screen.getByRole("textbox", { name: "Rename thread" });
    expect(input.parentElement).toHaveClass("text-xs", "font-normal");
    fireEvent.change(input, { target: { value: "Renamed inline" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(useAppStore.getState().threads.find((thread) => thread.id === target.id)?.title).toBe(
        "Renamed inline",
      ),
    );
  });

  it("offers Move back to main window in the detached header menu", async () => {
    const now = new Date().toISOString();
    const target: Thread = {
      id: "thread-detached-menu",
      projectId: "project-1",
      title: "Detached thread",
      agentKind: "codex",
      config: { model: "gpt-5.4" },
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
      archived: false,
      done: false,
      starred: false,
      createdAt: now,
      updatedAt: now,
    };
    useAppStore.setState({
      projects: [
        {
          id: "project-1",
          name: "Repo",
          location: { kind: "windows", path: "C:\\repo" },
          createdAt: now,
        },
      ],
      threads: [target],
    });
    renderThreadView({
      thread: target,
      agentStatus: undefined,
      projectLocation: { kind: "windows", path: "C:\\repo" },
      surface: "window",
    });

    expect(screen.queryByRole("button", { name: "Move back to main window" })).toBeNull();
    expect(screen.getByRole("button", { name: "Thread info" })).toBeInTheDocument();
    expect(document.querySelector("[data-poracode-thread-tool-rail]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Thread actions:/ }));
    expect(
      await screen.findByRole("menuitem", { name: "Move back to main window" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Open in New Window" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Continue in..." })).toBeNull();
  });

  it("dismisses an open header menu when the keep-alive slot switches thread", async () => {
    const now = new Date().toISOString();
    const first: Thread = {
      id: "thread-header-swap-a",
      projectId: "project-1",
      title: "First thread",
      agentKind: "codex",
      config: { model: "gpt-5.4" },
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
      archived: false,
      done: false,
      starred: false,
      createdAt: now,
      updatedAt: now,
    };
    const second: Thread = { ...first, id: "thread-header-swap-b", title: "Second thread" };
    useAppStore.setState({
      projects: [
        {
          id: "project-1",
          name: "Repo",
          location: { kind: "windows", path: "C:\\repo" },
          createdAt: now,
        },
      ],
      threads: [first, second],
      view: { kind: "thread", panes: [first.id] },
    });
    const props: Parameters<typeof ThreadView>[0] = {
      thread: first,
      agentStatus: undefined,
      projectLocation: { kind: "windows", path: "C:\\repo" },
    };
    const { rerender } = renderThreadView(props);
    fireEvent.click(screen.getByRole("button", { name: /^Thread actions:/ }));
    expect(await screen.findByRole("menu")).toBeInTheDocument();

    rerender(
      <AppProvider>
        <ThreadView {...props} thread={second} />
      </AppProvider>,
    );

    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("dismisses an open header menu when the pane is hidden", async () => {
    const now = new Date().toISOString();
    const target: Thread = {
      id: "thread-header-hidden",
      projectId: "project-1",
      title: "Hidden thread",
      agentKind: "codex",
      config: { model: "gpt-5.4" },
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
      archived: false,
      done: false,
      starred: false,
      createdAt: now,
      updatedAt: now,
    };
    useAppStore.setState({
      projects: [
        {
          id: "project-1",
          name: "Repo",
          location: { kind: "windows", path: "C:\\repo" },
          createdAt: now,
        },
      ],
      threads: [target],
    });
    const props: Parameters<typeof ThreadView>[0] = {
      thread: target,
      agentStatus: undefined,
      projectLocation: { kind: "windows", path: "C:\\repo" },
    };
    const { rerender } = renderThreadView(props);
    fireEvent.click(screen.getByRole("button", { name: /^Thread actions:/ }));
    expect(await screen.findByRole("menu")).toBeInTheDocument();

    rerender(
      <AppProvider>
        <ThreadView {...props} hidden />
      </AppProvider>,
    );

    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("selects Devices for the exact tool-menu thread and only marks that entry active", async () => {
    const rail = (threadId: string) => (
      <AppProvider>
        <ThreadToolRail
          threadId={threadId}
          projectId="project-1"
          worktreePath="C:\\feature"
          paneCount={2}
        />
      </AppProvider>
    );
    const openMenu = () =>
      fireEvent.click(screen.getByRole("button", { name: "Show thread tools" }));
    usePanelStore.setState({
      deviceWorkspaceThreadId: null,
      rightPanelTab: "git",
      notesPanelOpen: true,
    });
    const view = render(rail("first"));
    openMenu();
    const first = await screen.findByRole("menuitem", { name: "Devices" });
    expect(first.querySelector("[data-tool-active]")).toBeNull();
    fireEvent.click(first);
    expect(usePanelStore.getState()).toMatchObject({
      deviceWorkspaceThreadId: "first",
      rightPanelTab: "devices",
      notesPanelOpen: true,
    });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    view.rerender(rail("second"));
    openMenu();
    const second = await screen.findByRole("menuitem", { name: "Devices" });
    expect(second.querySelector("[data-tool-active]")).toBeNull();
    fireEvent.click(second);
    expect(usePanelStore.getState().deviceWorkspaceThreadId).toBe("second");
    expect(screen.queryByRole("menuitem", { name: "Browser" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Usage" })).toBeNull();
  });

  it("opens Thread info when its previous return destination belongs to another thread", async () => {
    const thread: Thread = {
      id: "thread-info-target",
      projectId: "project-1",
      title: "Thread info",
      agentKind: "codex",
      config: { model: "gpt-5.4" },
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
      archived: false,
      done: false,
      starred: false,
      createdAt: "2026-10-19",
      updatedAt: "2026-10-19",
    };
    closeAllPanels();
    useAppStore.setState({
      threads: [thread],
      view: { kind: "thread", panes: [thread.id] },
      focusedPaneId: thread.id,
    });
    usePanelStore.setState({
      threadDocksPanelOpen: true,
      rightPanelTab: "docks",
      threadDocksReturnThreadId: "another-thread",
      threadDocksFocus: "agents",
    });
    renderThreadView({
      thread,
      agentStatus: undefined,
      projectLocation: { kind: "windows", path: "C:/repo" },
      paneCount: 2,
    });
    fireEvent.click(screen.getByRole("button", { name: "Show thread tools" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Thread info" }));
    expect(usePanelStore.getState()).toMatchObject({
      threadDocksPanelOpen: true,
      threadDocksFocus: null,
      threadDocksReturnThreadId: null,
      rightPanelTab: "docks",
    });
  });

  describe("header launcher toggle", () => {
    const originalTerminalPosition = useSharedSettings.getState().terminalPosition;
    const renderLauncher = () => {
      const thread: Thread = {
        id: "thread-header-toggle",
        projectId: "project-1",
        title: "Header toggle",
        agentKind: "codex",
        config: { model: "gpt-5.4" },
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
        archived: false,
        done: false,
        starred: false,
        createdAt: "2026-10-19",
        updatedAt: "2026-10-19",
      };
      closeAllPanels();
      useDevTerminalStore.getState().closePanel();
      useAppStore.setState({
        projects: [
          {
            id: "project-1",
            name: "Repo",
            location: { kind: "windows", path: "C:\\repo" },
            createdAt: "2026-10-19",
          },
        ],
        threads: [thread],
        view: { kind: "thread", panes: [thread.id] },
        focusedPaneId: thread.id,
      });
      renderThreadView({
        thread,
        agentStatus: undefined,
        projectLocation: { kind: "windows", path: "C:/repo" },
        paneCount: 2,
      });
      return screen.getByRole("button", { name: "Show thread tools" });
    };
    const openScopedTerminal = () =>
      useDevTerminalStore.setState({
        isOpen: true,
        explicitlyOpened: true,
        activeProjectId: "project-1",
        activeWorktreePath: null,
      });

    afterEach(() => {
      useSharedSettings.setState({ terminalPosition: originalTerminalPosition });
      useDevTerminalStore.getState().closePanel();
    });

    it("keeps the tools menu available while Thread info holds the panel", async () => {
      const launcher = renderLauncher();
      act(() =>
        usePanelStore.setState({
          threadDocksPanelOpen: true,
          rightPanelTab: "docks",
          threadDocksFocus: null,
          threadDocksReturnThreadId: null,
        }),
      );
      expect(launcher).not.toHaveAttribute("aria-expanded", "true");

      fireEvent.click(launcher);
      const menu = await screen.findByRole("menu");
      const item = within(menu).getByRole("menuitem", { name: /^Thread info/ });
      expect(item.querySelector("[data-tool-active]")).not.toBeNull();

      fireEvent.click(item);
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      expect(usePanelStore.getState().threadDocksPanelOpen).toBe(false);
    });

    it("previews Thread info from the tools menu without opening the panel", async () => {
      const launcher = renderLauncher();
      fireEvent.click(launcher);
      const menu = await screen.findByRole("menu");
      const item = within(menu).getByRole("menuitem", { name: "Thread info" });

      fireEvent.pointerEnter(item, { pointerType: "mouse" });
      const tooltip = await screen.findByRole("tooltip");
      expect(tooltip).toHaveTextContent("Repo");
      expect(screen.getByRole("menu")).toBeInTheDocument();
      expect(usePanelStore.getState().threadDocksPanelOpen).toBe(false);
    });

    it("hides Notes, which is panel-wide, from any pane's launcher", () => {
      const launcher = renderLauncher();
      act(() => usePanelStore.setState({ notesPanelOpen: true, rightPanelTab: "notes" }));
      fireEvent.click(launcher);
      expect(usePanelStore.getState().notesPanelOpen).toBe(false);
    });

    it("keeps the panel and offers no menu when a key other than activation hits the icon", async () => {
      const launcher = renderLauncher();
      act(() => usePanelStore.setState({ notesPanelOpen: true, rightPanelTab: "notes" }));
      launcher.focus();
      fireEvent.keyDown(launcher, { key: "ArrowDown" });
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(usePanelStore.getState().notesPanelOpen).toBe(true);
      expect(screen.queryByRole("menu")).toBeNull();
    });

    it("hides a right-docked terminal, which closeAllPanels alone leaves open", () => {
      useSharedSettings.setState({ terminalPosition: "right" });
      const launcher = renderLauncher();
      act(() => {
        openScopedTerminal();
        usePanelStore.setState({ rightPanelTab: "terminal" });
      });
      fireEvent.click(launcher);
      expect(useDevTerminalStore.getState().isOpen).toBe(false);
    });

    it("still opens the menu for a bottom-docked terminal and marks it active", async () => {
      useSharedSettings.setState({ terminalPosition: "bottom" });
      const launcher = renderLauncher();
      act(() => {
        openScopedTerminal();
        usePanelStore.setState({ usagePanelOpen: true, rightPanelTab: "usage" });
      });
      fireEvent.click(launcher);
      const item = await screen.findByRole("menuitem", { name: /^Terminal/ });
      expect(item.querySelector("[data-tool-active]")).not.toBeNull();
      expect(item).toHaveAccessibleName("Terminal Active");
      expect(usePanelStore.getState().usagePanelOpen).toBe(true);
      expect(useDevTerminalStore.getState().isOpen).toBe(true);
    });

    it("does not reopen an open menu after a tool took the panel and released it", async () => {
      const launcher = renderLauncher();
      fireEvent.click(launcher);
      expect(await screen.findByRole("menu")).toBeInTheDocument();
      act(() => usePanelStore.setState({ notesPanelOpen: true, rightPanelTab: "notes" }));
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      act(() => closeAllPanels());
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(screen.queryByRole("menu")).toBeNull();
    });
  });

  it("keeps the thread tool menu mounted with base-checkout tools disabled while a new worktree is provisioning", async () => {
    const thread: Thread = {
      id: "thread-worktree-provisioning",
      projectId: "project-1",
      title: "Provisioning worktree",
      agentKind: "codex",
      config: { model: "gpt-5.4" },
      status: "launching",
      attention: "none",
      canResumeWithConfig: false,
      worktreeBranch: "poracode/feature",
      archived: false,
      done: false,
      starred: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const props: Parameters<typeof ThreadView>[0] = {
      thread,
      agentStatus: undefined,
      projectLocation: { kind: "windows", path: "C:\\repo" },
      paneCount: 2,
    };
    useAppStore.setState({
      provisioningWorktreeThreadIds: { [thread.id]: true },
    });
    const { rerender } = renderThreadView(props);

    const toolsButton = screen.getByRole("button", { name: "Show thread tools" });
    expect(toolsButton).toBeInTheDocument();
    expect(document.querySelector("[data-poracode-thread-info]")).toBeNull();
    expect(screen.getByText("Creating worktree…")).toBeInTheDocument();

    fireEvent.click(toolsButton);
    const menu = await screen.findByRole("menu");
    const gitItem = within(menu).getByRole("menuitem", { name: /Git/ });
    const filesItem = within(menu).getByRole("menuitem", { name: /Files/ });
    const terminalItem = within(menu).getByRole("menuitem", { name: /Terminal/ });
    const notesItem = within(menu).getByRole("menuitem", { name: "Notes" });
    const devicesItem = within(menu).getByRole("menuitem", { name: "Devices" });
    const infoItem = within(menu).getByRole("menuitem", { name: "Thread info" });

    expect(gitItem).toHaveTextContent("Creating worktree…");
    expect(gitItem).toHaveAttribute("aria-disabled", "true");
    expect(filesItem).toHaveAttribute("aria-disabled", "true");
    expect(terminalItem).toHaveAttribute("aria-disabled", "true");
    expect(notesItem).not.toHaveAttribute("aria-disabled", "true");
    expect(devicesItem).not.toHaveAttribute("aria-disabled", "true");
    expect(infoItem).not.toHaveAttribute("aria-disabled", "true");

    fireEvent.click(gitItem);
    fireEvent.click(filesItem);
    fireEvent.click(terminalItem);
    expect(usePanelStore.getState().gitReviewAsPanel).toBe(false);
    expect(usePanelStore.getState().filesPanelContext).toBeNull();
    expect(useDevTerminalStore.getState().isOpen).toBe(false);

    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    rerender(
      <AppProvider>
        <ThreadView
          {...props}
          thread={{
            ...thread,
            status: "error",
            attention: "error",
            errorMessage: "Host refused launch",
            worktreePath: "C:\\worktrees\\feature",
          }}
        />
      </AppProvider>,
    );

    const settledToolsButton = screen.getByRole("button", { name: "Show thread tools" });
    expect(settledToolsButton).toBeInTheDocument();
    expect(document.querySelector("[data-poracode-thread-info]")).toBeNull();
    expect(screen.queryByText("Creating worktree…")).toBeNull();

    fireEvent.click(settledToolsButton);
    const settledMenu = await screen.findByRole("menu");
    expect(within(settledMenu).getByRole("menuitem", { name: "Git" })).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(within(settledMenu).getByRole("menuitem", { name: "Files" })).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(within(settledMenu).getByRole("menuitem", { name: "Terminal" })).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("renders the wide floating side rail from frame 1 while a new worktree is provisioning", async () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.hasAttribute("data-poracode-thread-pane")) {
        return {
          width: 1200,
          height: 800,
          top: 0,
          right: 1200,
          bottom: 800,
          left: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return originalRect.call(this);
    });
    const thread: Thread = {
      id: "thread-wide-worktree-provisioning",
      projectId: "project-1",
      title: "Provisioning wide rail",
      agentKind: "codex",
      config: { model: "gpt-5.4" },
      status: "launching",
      attention: "none",
      canResumeWithConfig: false,
      worktreeBranch: "poracode/feature",
      archived: false,
      done: false,
      starred: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const props: Parameters<typeof ThreadView>[0] = {
      thread,
      agentStatus: undefined,
      projectLocation: { kind: "windows", path: "C:\\repo" },
      paneCount: 1,
    };
    useAppStore.setState({
      threads: [thread],
      view: { kind: "thread", panes: [thread.id] },
      focusedPaneId: thread.id,
      provisioningWorktreeThreadIds: { [thread.id]: true },
    });
    closeAllPanels();

    try {
      const { rerender } = renderThreadView(props);

      const rail = await waitFor(() => {
        const element = document.querySelector(
          '[data-poracode-thread-tool-rail][data-placement="side"]',
        );
        expect(element).not.toBeNull();
        return element as HTMLElement;
      });
      expect(document.querySelector("[data-poracode-thread-info]")).toBeNull();
      const buttons = within(rail).getAllByRole("button");
      expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
        "Git",
        "Files",
        "Terminal",
        "Notes",
        "Devices",
        "Thread info",
      ]);

      const gitBtn = within(rail).getByRole("button", { name: "Git" });
      const filesBtn = within(rail).getByRole("button", { name: "Files" });
      const terminalBtn = within(rail).getByRole("button", { name: "Terminal" });
      const infoBtn = within(rail).getByRole("button", { name: "Thread info" });

      expect(gitBtn).toHaveAttribute("aria-disabled", "true");
      expect(filesBtn).toHaveAttribute("aria-disabled", "true");
      expect(terminalBtn).toHaveAttribute("aria-disabled", "true");
      expect(infoBtn).not.toHaveAttribute("aria-disabled", "true");

      // Clicking or activating with keyboard on disabled base-checkout tools must not open panels.
      fireEvent.click(gitBtn);
      fireEvent.click(filesBtn);
      fireEvent.click(terminalBtn);
      fireEvent.focus(gitBtn);
      expect(await screen.findByRole("dialog", { name: "Git" })).toHaveTextContent(
        "Creating worktree…",
      );
      fireEvent.keyDown(gitBtn, { key: "Enter" });
      fireEvent.keyDown(gitBtn, { key: " " });
      expect(usePanelStore.getState().gitReviewAsPanel).toBe(false);
      expect(usePanelStore.getState().filesPanelContext).toBeNull();
      expect(useDevTerminalStore.getState().isOpen).toBe(false);

      // Hovering disabled Git tool shows "Creating worktree…" preview card.
      fireEvent.blur(gitBtn);
      fireEvent.pointerEnter(gitBtn, { pointerType: "mouse" });
      expect(await screen.findByRole("dialog", { name: "Git" })).toHaveTextContent(
        "Creating worktree…",
      );

      // Thread info works immediately from the side rail.
      fireEvent.click(infoBtn);
      expect(usePanelStore.getState()).toMatchObject({
        threadDocksPanelOpen: true,
        rightPanelTab: "docks",
      });

      // Close side panel again and settle worktreePath.
      act(() => closeAllPanels());
      rerender(
        <AppProvider>
          <ThreadView
            {...props}
            thread={{
              ...thread,
              status: "working",
              worktreePath: "C:\\worktrees\\feature",
            }}
          />
        </AppProvider>,
      );

      const settledRail = await waitFor(() => {
        const element = document.querySelector(
          '[data-poracode-thread-tool-rail][data-placement="side"]',
        );
        expect(element).not.toBeNull();
        return element as HTMLElement;
      });
      expect(within(settledRail).getByRole("button", { name: "Git" })).not.toHaveAttribute(
        "aria-disabled",
        "true",
      );
      expect(within(settledRail).getByRole("button", { name: "Files" })).not.toHaveAttribute(
        "aria-disabled",
        "true",
      );
      expect(within(settledRail).getByRole("button", { name: "Terminal" })).not.toHaveAttribute(
        "aria-disabled",
        "true",
      );
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each([
    ["steer", "Steer current turn"],
    ["queue", "Queue message"],
  ] as const)("allows %s and stop on a working GUI thread", async (behavior, label) => {
    const threadId = `thread-gui-working-${behavior}`;
    useSharedSettings.setState({ followUpBehavior: behavior });
    renderThreadView({
      thread: {
        id: threadId,
        projectId: "project-1",
        title: "Codex GUI thread",
        agentKind: "codex",
        config: {
          model: "gpt-5.4",
        },
        status: "working",
        attention: "none",
        canResumeWithConfig: true,
        sessionRef: {
          providerSessionId: "session-gui",
          discoveredAt: new Date().toISOString(),
        },
        presentationMode: "gui",
        archived: false,
        done: false,
        starred: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: {
        kind: "codex",
        label: "Codex",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "gpt-5.4", label: "5.4" }],
          efforts: ["low"],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "on-request", label: "On Request" }],
          sandboxModes: [{ id: "read-only", label: "Read Only" }],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "gui",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
    });

    // With empty input and agent working, stop button replaces send
    const stopButton = await screen.findByLabelText("Stop response");
    fireEvent.click(stopButton);

    await waitFor(() => {
      expect(bridge.interruptThread).toHaveBeenCalledWith({ threadId });
    });
    expect(stopButton.querySelector('[aria-label="Loading"]')).toBeInTheDocument();

    // A follow-up remains available while Stop is pending and uses the configured action.
    const input = screen.getByPlaceholderText("Ask Codex anything about this workspace");
    input.textContent = "test";
    fireEvent.input(input);

    const submitButton = screen.getByRole("button", { name: label });
    expect(submitButton).not.toBeDisabled();
    fireEvent.click(submitButton);

    const expected = behavior === "queue" ? bridge.queueThreadFollowUp : bridge.setPendingSteer;
    const unused = behavior === "queue" ? bridge.setPendingSteer : bridge.queueThreadFollowUp;
    await waitFor(() => {
      expect(expected).toHaveBeenCalledWith({
        threadId,
        prompt: "test",
        config: { model: "gpt-5.4" },
        segments: [{ kind: "text", content: "test" }],
      });
    });
    expect(unused).not.toHaveBeenCalled();
    expect(runtimeActions.submitThreadInput).not.toHaveBeenCalled();
  });

  it("allows stopping a GUI provider before a session ref is discovered", async () => {
    renderThreadView({
      thread: {
        id: "thread-gui-starting",
        projectId: "project-1",
        title: "GUI thread",
        agentKind: "generic-gui",
        config: {
          model: "model-a",
        },
        status: "working",
        attention: "working",
        canResumeWithConfig: false,
        presentationMode: "gui",
        archived: false,
        done: false,
        starred: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      agentStatus: {
        kind: "generic-gui",
        label: "Generic",
        installed: true,
        authState: "authenticated",
        capabilities: {
          models: [{ id: "model-a", label: "Model A" }],
          efforts: ["low"],
          modelEfforts: {},
          modes: ["agent"],
          approvalPolicies: [{ id: "on-request", label: "On Request" }],
          sandboxModes: [{ id: "read-only", label: "Read Only" }],
          supportsResume: true,
          supportsDirectInput: true,
          liveInputMode: "server",
          presentationMode: "gui",
          settingDefs: [],
        },
      },
      projectLocation: {
        kind: "windows",
        path: "C:\\repo",
      },
    });

    fireEvent.click(screen.getByLabelText("Stop response"));

    await waitFor(() => {
      expect(bridge.interruptThread).toHaveBeenCalledWith({ threadId: "thread-gui-starting" });
    });
  });

  it("does not nest overlay-header control markers in detached thread windows", () => {
    const { container } = renderThreadView({
      surface: "window",
      thread: handoffThread("detached-window-thread"),
      agentStatus: HANDOFF_AGENTS[0],
      projectLocation: { kind: "windows", path: "C:\\repo" },
      projectName: "Repo",
    });

    const header = container.querySelector("[data-poracode-thread-header]");
    expect(header?.className).toContain("poracode-overlay-header");
    const controls = container.querySelectorAll(".poracode-overlay-header__controls");
    expect(controls.length).toBeGreaterThan(0);
    for (const control of controls) {
      expect(control.querySelectorAll(".poracode-overlay-header__controls")).toHaveLength(0);
    }
    expect(container.querySelector("[data-poracode-thread-header-controls]")?.className).toContain(
      "poracode-thread-header-controls",
    );
  });
});
