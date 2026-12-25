import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import { useContext, type ReactElement, type ReactNode } from "react";
import { I18nProvider } from "@lingui/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, Thread } from "@/shared/contracts";
import { deleteProject } from "@/renderer/actions/projectActions";
import { closeExitedShell } from "@/renderer/actions/terminalTabActions";
import { openFilesPanel, showFilesPanel } from "@/renderer/actions/panelActions";
import type { PoracodeBridge } from "@/shared/ipc";
import type { RemoteDesktopClient } from "@/shared/remote/client";
import * as deviceHost from "@/renderer/hostTransport/loopbackHttpWsTransport";
import { i18n } from "@/renderer/i18n/i18n";
import { installBrowserClientRuntime, resetClientRuntimeForTest } from "@/renderer/clientRuntime";
import * as clientRuntime from "@/renderer/clientRuntime";
import { useAppStore } from "@/renderer/state/appStore";
import { useFileEditorStore, type FileEditorRootContext } from "@/renderer/state/fileEditorStore";
import { resetDevTerminalStore, useDevTerminalStore } from "@/renderer/state/devTerminalStore";
import { prefetchVisibleGitPanelPrData } from "@/renderer/state/gitRefresh";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { applySideChatPanel } from "@/renderer/components/thread/SideChat/sideChatPanelStore";
import { ProjectAuxiliaryPanel } from "./ProjectAuxiliaryPanel";
import { GlobalTerminalPanel } from "@/renderer/views/GlobalTerminalPanel/GlobalTerminalPanel";
import { usePanelVisibility } from "./AppShell/parts/usePanelVisibility";
import { ProjectFilesPanelVisibilityContext } from "@/renderer/views/FileEditorOverlay/parts/ProjectFilesPanel";

vi.mock("@/renderer/analytics/useProductViewTracking", () => ({
  productSurfaceView: vi.fn<(tab: string, mode: string) => string>(() => "git"),
  useProductViewTracking: vi.fn<() => void>(),
}));

vi.mock("@/renderer/state/gitRefresh", () => ({
  prefetchVisibleGitPanelPrData: vi.fn<(projectId: string, worktreePath?: string) => Promise<void>>(
    () => Promise.resolve(),
  ),
}));

const prefetchGitPanelPrData = vi.mocked(prefetchVisibleGitPanelPrData);

interface CapturedRightPanelProps {
  conversationModel?: ReactNode;
  subagentTitle?: ReactNode;
  activeTab: string;
  projectName?: string;
  gitContent?: ReactElement<{
    gitPanelContext: { projectId: string; worktreePath?: string } | null;
  }>;
  filesContent?: ReactElement<{ rootContext: FileEditorRootContext; visible: boolean }>;
  docksContent?: ReactElement;
  showDocksTab?: boolean;
  onTabChange: (tab: string) => void;
  onOpenFiles?: () => void;
  docksHeaderActions?: ReactElement;
  notesContent?: ReactElement<{ projectId: string }>;
  portsContent?: ReactElement;
  showPortsTab?: boolean;
  devicesContent?: ReactNode;
  showDevicesTab?: boolean;
  onOpenDevices?: () => void;
  terminalContent?: ReactElement<{ visible?: boolean }>;
  onClose: () => void;
  onBackSubagent?: () => void;
}

const unifiedRightPanelProps = vi.hoisted(() => ({
  current: null as CapturedRightPanelProps | null,
  filesVisible: true,
}));
const deviceFixture = vi.hoisted(() => ({ mounted: 0, retired: [] as string[] }));

vi.mock("@/renderer/deferredFeatures", async () => {
  const actual = await vi.importActual<typeof import("@/renderer/deferredFeatures")>(
    "@/renderer/deferredFeatures",
  );
  const { useEffect, useState } = await import("react");
  return {
    ...actual,
    DeferredDeviceWorkspace: ({ threadId, visible }: { threadId: string; visible: boolean }) => {
      const [instance] = useState(() => ++deviceFixture.mounted);
      useEffect(
        () => () => {
          deviceFixture.retired.push(threadId);
        },
        [threadId],
      );
      return (
        <div
          data-testid="fixture-device-workspace"
          data-thread={threadId}
          data-visible={String(visible)}
          data-instance={instance}
        />
      );
    },
  };
});

vi.mock("@/renderer/components/layout/UnifiedRightPanel", () => ({
  UnifiedRightPanel: (props: CapturedRightPanelProps) => {
    unifiedRightPanelProps.current = props;
    unifiedRightPanelProps.filesVisible = useContext(ProjectFilesPanelVisibilityContext);
    return <>{props.devicesContent}</>;
  },
}));

function makeThread(id: string, projectId: string, worktreePath: string): Thread {
  const now = "2026-08-03T00:00:00.000Z";
  return {
    id,
    projectId,
    worktreePath,
    title: id,
    agentKind: "codex",
    config: { model: "gpt-5.4" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    createdAt: now,
    updatedAt: now,
  };
}

const threadA = makeThread("thread-a", "project-a", "/worktree-a");
const threadB = makeThread("thread-b", "project-b", "/worktree-b");
const threadC = makeThread("thread-c", "project-c", "/worktree-c");

function makeProject(id: string): Project {
  return {
    id,
    name: `Project ${id}`,
    location: { kind: "windows", path: `C:\\${id}` },
    createdAt: "2026-08-01T00:00:00.000Z",
  };
}

function focusThread(threadId: string): void {
  useAppStore.setState({
    threads: [threadA, threadB, threadC],
    view: { kind: "thread", panes: [threadId] },
    focusedPaneId: threadId,
  });
}

function shownGitPanelContext() {
  return unifiedRightPanelProps.current?.gitContent?.props.gitPanelContext;
}

function seedImageOnlyThread(): void {
  useAppStore.setState({
    runtimeItemIdsByThread: { [threadA.id]: ["user-image"] },
    runtimeItemsByIdByThread: {
      [threadA.id]: {
        "user-image": {
          id: "user-image",
          type: "user_message",
          state: "completed",
          payload: {
            content: [
              {
                kind: "image",
                source: "attachment",
                path: "/tmp/a.png",
                name: "a.png",
              },
            ],
          },
          streams: {},
        },
      },
    },
    runtimeStructuralVersionByThread: { [threadA.id]: 1 },
  });
}

describe("ProjectAuxiliaryPanel", () => {
  it.each([true, false])("offers unpaired ports only to the native shell (%s)", (nativeShell) => {
    const capability = vi
      .spyOn(clientRuntime, "hasClientCapability")
      .mockImplementation((name) => name === "nativeShell" && nativeShell);
    useRemoteServersStore.setState({ servers: [], runtime: {} });
    usePanelStore.setState({
      portsPanelOpen: true,
      rightPanelTab: "ports",
      rightPanelFollowsThread: false,
    });
    try {
      render(
        <I18nProvider i18n={i18n}>
          <ProjectAuxiliaryPanel includeTerminal visible />
        </I18nProvider>,
      );
      expect(unifiedRightPanelProps.current?.showPortsTab).toBe(nativeShell);
      expect(Boolean(unifiedRightPanelProps.current?.portsContent)).toBe(nativeShell);
      expect(unifiedRightPanelProps.current?.activeTab === "ports").toBe(nativeShell);
    } finally {
      capability.mockRestore();
    }
  });

  it("keeps device title and actions inside the shared panel header", async () => {
    const { UnifiedRightPanel } = await vi.importActual<
      typeof import("@/renderer/components/layout/UnifiedRightPanel")
    >("@/renderer/components/layout/UnifiedRightPanel");
    const title = vi.fn<(element: HTMLDivElement | null) => void>();
    const actions = vi.fn<(element: HTMLDivElement | null) => void>();
    const panel = (activeTab: "devices" | "notes") => (
      <I18nProvider i18n={i18n}>
        <UnifiedRightPanel
          activeTab={activeTab}
          onTabChange={() => {}}
          gitContent={null}
          filesContent={null}
          browserContent={null}
          devicesContent={<div>Device body</div>}
          devicesThreadId="thread-a"
          devicesTitleRef={title}
          devicesActionsRef={actions}
          showTerminalTab={false}
          showFilesTab={false}
          showGitTab={false}
          showUsageTab={false}
          showNotesTab={false}
          showDevicesTab
          showBrowserTab={false}
          projectName="Project"
          onClose={() => {}}
        />
      </I18nProvider>
    );
    const view = render(panel("devices"));
    const rows = view.container.querySelectorAll(".poracode-overlay-header");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.contains(document.getElementById("panel-devices-thread-a"))).toBe(true);
    expect(rows[0]?.contains(title.mock.calls.at(-1)?.[0] ?? null)).toBe(true);
    expect(rows[0]?.contains(actions.mock.calls.at(-1)?.[0] ?? null)).toBe(true);
    view.rerender(panel("notes"));
    expect(view.container.querySelectorAll(".poracode-overlay-header")).toHaveLength(1);
    expect(view.container.querySelector("[data-device-header]")).toBeNull();
  });

  it("only puts side-chat metadata in the toolbar while its tab is active", () => {
    applySideChatPanel({
      id: "side",
      source: { ...threadA, presentationMode: "gui" },
      context: null,
      prompt: "",
      title: "Side chat",
    });
    render(
      <I18nProvider i18n={i18n}>
        <ProjectAuxiliaryPanel includeTerminal visible />
      </I18nProvider>,
    );
    expect(unifiedRightPanelProps.current?.activeTab).toBe("sideChat");
    expect(unifiedRightPanelProps.current?.conversationModel).toBeDefined();
    act(() => usePanelStore.getState().setRightPanelTab("git"));
    expect(unifiedRightPanelProps.current?.activeTab).toBe("git");
    expect(unifiedRightPanelProps.current?.conversationModel).toBeUndefined();
  });

  beforeEach(() => {
    applySideChatPanel(null);
    localStorage.clear();
    unifiedRightPanelProps.current = null;
    prefetchGitPanelPrData.mockClear();
    focusThread(threadA.id);
    useAppStore.setState({
      projects: [],
      runtimeBackgroundTasksByThread: {},
      runtimeItemIdsByThread: {},
      runtimeItemsByIdByThread: {},
      runtimeStructuralVersionByThread: {},
    });
    useDevTerminalStore.setState({ isOpen: false, source: "project", tabs: [] });
    useFileEditorStore.setState({ buffers: {}, overlayMode: null });
    useSharedSettings.setState({ threadDocksPlacement: "composer", terminalPosition: "right" });
    usePanelStore.setState({
      gitReviewContext: {
        projectId: threadB.projectId,
        worktreePath: threadB.worktreePath!,
        originComposerId: threadB.id,
      },
      gitReviewAsPanel: true,
      rightPanelFollowsThread: true,
      rightPanelRevealed: null,
      rightPanelTab: "git",
      rightPanelSplit: null,
      filesPanelContext: null,
      browserPanelOpen: false,
      usagePanelOpen: false,
      notesPanelOpen: false,
      portsPanelOpen: false,
      deviceWorkspaceThreadId: null,
      deviceWorkspaceDetached: false,
      threadDocksPanelOpen: false,
      threadDocksReturnThreadId: null,
      subAgentPanelOpen: false,
      subAgentPanelContext: null,
      bottomPanelDocks: { left: null, right: null },
    });
    deviceFixture.mounted = 0;
    deviceFixture.retired = [];
  });

  afterEach(() => {
    applySideChatPanel(null);
    resetClientRuntimeForTest();
    useRemoteServersStore.setState({ servers: [], runtime: {} });
  });

  it.each([true, false])(
    "floats without keeping the side panel open or retiring its controller (%s)",
    (includeTerminal) => {
      usePanelStore.setState({ gitReviewContext: null, rightPanelFollowsThread: false });
      usePanelStore.getState().setDeviceWorkspaceThreadId(threadA.id);
      const panel = render(
        <I18nProvider i18n={i18n}>
          <ProjectAuxiliaryPanel includeTerminal={includeTerminal} visible />
        </I18nProvider>,
      );
      const workspace = screen.getByTestId("fixture-device-workspace");
      const instance = workspace.getAttribute("data-instance");
      const visibility = renderHook(() => usePanelVisibility());
      expect(visibility.result.current.sidePanelOpen).toBe(true);
      act(() => usePanelStore.getState().setDeviceWorkspaceDetached(true));
      expect(visibility.result.current.sidePanelOpen).toBe(false);
      panel.rerender(
        <I18nProvider i18n={i18n}>
          <ProjectAuxiliaryPanel includeTerminal={includeTerminal} visible={false} />
        </I18nProvider>,
      );
      expect(workspace.getAttribute("data-visible")).toBe("true");
      expect(workspace.getAttribute("data-instance")).toBe(instance);
      expect(deviceFixture.retired).toEqual([]);
      act(() => usePanelStore.getState().setDeviceWorkspaceDetached(false));
      expect(visibility.result.current.sidePanelOpen).toBe(true);
      expect(workspace.getAttribute("data-visible")).toBe("false");
      expect(deviceFixture.retired).toEqual([]);
      visibility.unmount();
    },
  );

  it.each([true, false])(
    "keeps one device instance across Notes switches (terminal included: %s)",
    (includeTerminal) => {
      usePanelStore.setState({ rightPanelFollowsThread: false, notesPanelOpen: true });
      usePanelStore.getState().setDeviceWorkspaceThreadId(threadA.id);
      const panel = render(
        <I18nProvider i18n={i18n}>
          <ProjectAuxiliaryPanel includeTerminal={includeTerminal} visible />
        </I18nProvider>,
      );
      const workspace = screen.getByTestId("fixture-device-workspace");
      const instance = workspace.getAttribute("data-instance");
      expect(unifiedRightPanelProps.current?.activeTab).toBe("devices");
      expect(workspace.getAttribute("data-visible")).toBe("true");
      act(() => usePanelStore.getState().setRightPanelTab("notes"));
      expect(unifiedRightPanelProps.current?.activeTab).toBe("notes");
      expect(screen.getAllByTestId("fixture-device-workspace")).toHaveLength(1);
      expect(workspace.getAttribute("data-visible")).toBe("false");
      act(() => unifiedRightPanelProps.current?.onOpenDevices?.());
      expect(workspace.getAttribute("data-visible")).toBe("true");
      expect(workspace.getAttribute("data-instance")).toBe(instance);
      expect(deviceFixture.retired).toEqual([]);
      panel.rerender(
        <I18nProvider i18n={i18n}>
          <ProjectAuxiliaryPanel includeTerminal={includeTerminal} visible={false} />
        </I18nProvider>,
      );
      expect(workspace.getAttribute("data-visible")).toBe("false");
      act(() => unifiedRightPanelProps.current?.onClose?.());
      expect(usePanelStore.getState().deviceWorkspaceThreadId).toBeNull();
      expect(screen.queryByTestId("fixture-device-workspace")).toBeNull();
      expect(deviceFixture.retired).toEqual([threadA.id]);
    },
  );

  it("opens an exact clicked thread before follow-lock resumes and respects explicit unlocking", async () => {
    usePanelStore.getState().setDeviceWorkspaceThreadId(threadB.id);
    render(
      <I18nProvider i18n={i18n}>
        <ProjectAuxiliaryPanel includeTerminal visible />
      </I18nProvider>,
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.getByTestId("fixture-device-workspace").getAttribute("data-thread")).toBe(
      threadB.id,
    );
    act(() => focusThread(threadC.id));
    await waitFor(() =>
      expect(screen.getByTestId("fixture-device-workspace").getAttribute("data-thread")).toBe(
        threadC.id,
      ),
    );
    expect(deviceFixture.retired).toContain(threadB.id);
    act(() => {
      usePanelStore.setState({ rightPanelFollowsThread: false });
      focusThread(threadA.id);
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.getByTestId("fixture-device-workspace").getAttribute("data-thread")).toBe(
      threadC.id,
    );
  });

  it("replaces the instance on host endpoint/owner change and removes it with its unloaded thread", () => {
    usePanelStore.setState({ rightPanelFollowsThread: false });
    useAppStore.setState({
      threads: [{ ...threadA, remoteServerId: "host-a", remoteId: "host-thread" }],
    });
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "host-a",
          label: "Host A",
          endpoint: "https://host-a.example",
          accessToken: "fixture",
          scopes: [],
        },
      ],
    });
    usePanelStore.getState().setDeviceWorkspaceThreadId(threadA.id);
    render(
      <I18nProvider i18n={i18n}>
        <ProjectAuxiliaryPanel includeTerminal visible />
      </I18nProvider>,
    );
    const first = screen.getByTestId("fixture-device-workspace").getAttribute("data-instance");
    act(() => {
      void useRemoteServersStore.setState((state) => ({
        servers: state.servers.map((server) => ({
          ...server,
          endpoint: "https://replacement.example",
        })),
      }));
    });
    expect(screen.getByTestId("fixture-device-workspace").getAttribute("data-instance")).not.toBe(
      first,
    );
    expect(deviceFixture.retired).toEqual([threadA.id]);
    const second = screen.getByTestId("fixture-device-workspace").getAttribute("data-instance");
    act(() => {
      void useAppStore.setState({
        threads: [{ ...threadA, remoteServerId: "host-b", remoteId: "other-host-thread" }],
      });
    });
    expect(screen.getByTestId("fixture-device-workspace").getAttribute("data-instance")).not.toBe(
      second,
    );
    expect(screen.getAllByTestId("fixture-device-workspace")).toHaveLength(1);
    act(() => {
      void useAppStore.setState({ threads: [] });
    });
    expect(screen.queryByTestId("fixture-device-workspace")).toBeNull();
    expect(deviceFixture.retired).toEqual([threadA.id, threadA.id, threadA.id]);
  });

  it("retires the old device instance when its managed host activation changes", () => {
    usePanelStore.setState({ rightPanelFollowsThread: false });
    usePanelStore.getState().setDeviceWorkspaceThreadId(threadA.id);
    const activation = {
      seq: 1,
      endpoint: "http://127.0.0.1:12345",
      client: {} as RemoteDesktopClient,
      authority: "fixture-activation-1",
    };
    const snapshot = vi
      .spyOn(deviceHost, "readManagedLoopbackActivation")
      .mockReturnValue(activation);
    try {
      const panel = render(
        <I18nProvider i18n={i18n}>
          <ProjectAuxiliaryPanel includeTerminal visible />
        </I18nProvider>,
      );
      const first = screen.getByTestId("fixture-device-workspace").getAttribute("data-instance");
      snapshot.mockReturnValue({ ...activation, seq: 2, authority: "fixture-activation-2" });
      panel.rerender(
        <I18nProvider i18n={i18n}>
          <ProjectAuxiliaryPanel includeTerminal visible />
        </I18nProvider>,
      );
      expect(screen.getByTestId("fixture-device-workspace").getAttribute("data-instance")).not.toBe(
        first,
      );
      expect(deviceFixture.retired).toEqual([threadA.id]);
    } finally {
      snapshot.mockRestore();
    }
  });

  it("replaces a verified desktop behind the same connection and endpoint without keying consent to credentials", () => {
    usePanelStore.setState({ rightPanelFollowsThread: false });
    useAppStore.setState({
      threads: [{ ...threadA, remoteServerId: "stable-connection", remoteId: "host-thread" }],
    });
    useRemoteServersStore.setState({
      servers: [
        {
          connectionId: "stable-connection",
          desktopId: "verified-host-a",
          label: "Device host",
          endpoint: "https://same-route.example",
          accessToken: "fixture-a",
          scopes: [],
        },
      ],
    });
    usePanelStore.getState().setDeviceWorkspaceThreadId(threadA.id);
    render(
      <I18nProvider i18n={i18n}>
        <ProjectAuxiliaryPanel includeTerminal visible />
      </I18nProvider>,
    );
    const first = screen.getByTestId("fixture-device-workspace").getAttribute("data-instance");
    act(() => {
      void useRemoteServersStore.setState((state) => ({
        servers: state.servers.map((server) => ({ ...server, accessToken: "fixture-b" })),
      }));
    });
    expect(screen.getByTestId("fixture-device-workspace").getAttribute("data-instance")).toBe(
      first,
    );
    expect(deviceFixture.retired).toEqual([]);
    act(() => {
      void useRemoteServersStore.setState((state) => ({
        servers: state.servers.map((server) => ({ ...server, desktopId: "verified-host-b" })),
      }));
    });
    expect(screen.getByTestId("fixture-device-workspace").getAttribute("data-instance")).not.toBe(
      first,
    );
    expect(screen.getAllByTestId("fixture-device-workspace")).toHaveLength(1);
    expect(deviceFixture.retired).toEqual([threadA.id]);
    expect(useRemoteServersStore.getState().servers[0]).toMatchObject({
      connectionId: "stable-connection",
      endpoint: "https://same-route.example",
    });
    expect(screen.getByTestId("fixture-device-workspace").getAttribute("data-thread")).toBe(
      threadA.id,
    );
  });

  it("uses the normal right terminal slot for a global shell without a project", () => {
    useAppStore.setState({ view: { kind: "home" }, focusedPaneId: null });
    usePanelStore.setState({ gitReviewContext: null, rightPanelTab: "terminal" });
    useDevTerminalStore.getState().openGlobalPanel();
    const { result } = renderHook(() => usePanelVisibility());
    render(
      <I18nProvider i18n={i18n}>
        <ProjectAuxiliaryPanel includeTerminal visible />
      </I18nProvider>,
    );

    expect(result.current.rightPanelOpen).toBe(true);
    expect(unifiedRightPanelProps.current).toMatchObject({
      activeTab: "terminal",
      projectName: "Terminal",
    });
    expect(unifiedRightPanelProps.current?.terminalContent?.type).toBe(GlobalTerminalPanel);
    expect(unifiedRightPanelProps.current?.terminalContent?.props.visible).toBe(true);
    expect(useAppStore.getState().projects).toEqual([]);
    expect(useDevTerminalStore.getState().tabs).toEqual([]);

    act(() => unifiedRightPanelProps.current?.onClose());
    expect(useDevTerminalStore.getState().isOpen).toBe(false);
    expect(result.current.rightPanelOpen).toBe(false);
  });

  it("keeps a split project terminal visible and pauses it behind another tab", () => {
    useAppStore.setState({ projects: [makeProject("project-a")] });
    focusThread(threadA.id);
    useDevTerminalStore.getState().addTab("project-a", "Shell");
    useDevTerminalStore.getState().openPanel("project-a");
    usePanelStore.setState({ notesPanelOpen: true, rightPanelTab: "terminal" });
    render(
      <I18nProvider i18n={i18n}>
        <ProjectAuxiliaryPanel includeTerminal visible />
      </I18nProvider>,
    );
    expect(unifiedRightPanelProps.current?.terminalContent?.props.visible).toBe(true);
    act(() => usePanelStore.setState({ rightPanelTab: "notes" }));
    expect(unifiedRightPanelProps.current?.terminalContent?.props.visible).toBe(false);
    act(() =>
      usePanelStore.setState({ rightPanelSplit: { tab: "terminal", placement: "bottom" } }),
    );
    expect(unifiedRightPanelProps.current?.terminalContent?.props.visible).toBe(true);
  });

  it("preserves a git badge target when the locked panel opens", async () => {
    render(
      <I18nProvider i18n={i18n}>
        <ProjectAuxiliaryPanel includeTerminal visible />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(usePanelStore.getState().gitReviewContext).toEqual({
        projectId: threadB.projectId,
        worktreePath: threadB.worktreePath!,
        originComposerId: threadB.id,
      });
    });

    act(() => focusThread(threadC.id));

    await waitFor(() => {
      expect(usePanelStore.getState().gitReviewContext).toEqual({
        projectId: threadC.projectId,
        worktreePath: threadC.worktreePath!,
        originComposerId: threadC.id,
      });
    });
  });

  it.each(["files", "git"] as const)(
    "syncs %s when the focused thread finishes worktree provisioning",
    async (tab) => {
      const pendingThread = { ...threadA };
      delete pendingThread.worktreePath;
      useAppStore.setState({
        projects: [makeProject(threadA.projectId)],
        threads: [pendingThread],
      });
      showFilesPanel(threadA.projectId);
      usePanelStore.setState({
        rightPanelTab: tab,
        gitReviewContext: { projectId: threadA.projectId },
      });
      render(
        <I18nProvider i18n={i18n}>
          <ProjectAuxiliaryPanel includeTerminal visible />
        </I18nProvider>,
      );
      await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
      await act(async () => {
        useAppStore.setState({
          threads: [{ ...pendingThread, worktreePath: "C:\\created-worktree" }],
        });
      });
      await waitFor(() => {
        const context =
          tab === "files"
            ? usePanelStore.getState().filesPanelContext
            : usePanelStore.getState().gitReviewContext;
        expect(context?.worktreePath).toBe("C:\\created-worktree");
      });
      const displayedWorktree =
        tab === "files"
          ? unifiedRightPanelProps.current?.filesContent?.props.rootContext.worktreePath
          : unifiedRightPanelProps.current?.gitContent?.props.gitPanelContext?.worktreePath;
      expect(displayedWorktree).toBe("C:\\created-worktree");
    },
  );

  it("only refreshes the Files panel when its main or split tab is visible", () => {
    useAppStore.setState({ projects: [makeProject(threadA.projectId)] });
    showFilesPanel(threadA.projectId);
    const panel = (visible: boolean) => (
      <I18nProvider i18n={i18n}>
        <ProjectAuxiliaryPanel includeTerminal visible={visible} />
      </I18nProvider>
    );
    const view = render(panel(true));
    const visible = () =>
      unifiedRightPanelProps.filesVisible &&
      unifiedRightPanelProps.current?.filesContent?.props.visible;
    expect(visible()).toBe(true);
    act(() => usePanelStore.setState({ rightPanelTab: "usage", usagePanelOpen: true }));
    expect(visible()).toBe(false);
    act(() => usePanelStore.setState({ rightPanelSplit: { tab: "files", placement: "bottom" } }));
    expect(visible()).toBe(true);
    view.rerender(panel(false));
    expect(visible()).toBe(false);
  });

  it("keeps the remote Mac panel and prefetches its checkout while the local draft project changes", async () => {
    const localProject = makeProject("local-project");
    const macProject: Project = {
      id: "remote:mac-desktop:project:mac-project",
      remoteServerId: "mac-desktop",
      remoteId: "mac-project",
      name: "Mac Project",
      location: { kind: "posix", path: "/Users/me/repo", remoteServerId: "mac-desktop" },
      createdAt: "2026-08-01T00:00:00.000Z",
    };
    const remoteWorktreePath = "/Users/me/repo/.poracode/worktrees/mac-branch";
    const remoteContext = { projectId: macProject.id, worktreePath: remoteWorktreePath };
    useAppStore.setState({
      projects: [localProject, macProject],
      view: { kind: "draft", projectId: localProject.id },
      focusedPaneId: null,
    });
    usePanelStore.setState({
      gitReviewContext: remoteContext,
      gitReviewAsPanel: true,
      rightPanelFollowsThread: false,
      rightPanelTab: "git",
    });

    render(
      <I18nProvider i18n={i18n}>
        <ProjectAuxiliaryPanel includeTerminal visible />
      </I18nProvider>,
    );

    await waitFor(() =>
      expect(prefetchGitPanelPrData).toHaveBeenCalledWith(macProject.id, remoteWorktreePath),
    );
    expect(shownGitPanelContext()).toEqual(remoteContext);

    await act(async () => {
      useAppStore.setState({ view: { kind: "draft", projectId: macProject.id } });
    });
    expect(shownGitPanelContext()).toEqual(remoteContext);
    await act(async () => {
      useAppStore.setState({ view: { kind: "draft", projectId: localProject.id } });
    });
    expect(shownGitPanelContext()).toEqual(remoteContext);

    // The draft target never becomes the prefetch target, even when the draft
    // itself is on the remote project (which would use its root, not the worktree).
    expect(prefetchGitPanelPrData.mock.calls).toEqual([[macProject.id, remoteWorktreePath]]);
  });

  it("prefetches the pinned panel checkout while another thread is focused", async () => {
    focusThread(threadA.id);
    usePanelStore.setState({
      gitReviewContext: {
        projectId: threadB.projectId,
        worktreePath: threadB.worktreePath!,
      },
      gitReviewAsPanel: true,
      rightPanelFollowsThread: false,
      rightPanelTab: "git",
    });

    render(
      <I18nProvider i18n={i18n}>
        <ProjectAuxiliaryPanel includeTerminal visible />
      </I18nProvider>,
    );

    await waitFor(() =>
      expect(prefetchGitPanelPrData).toHaveBeenCalledWith(threadB.projectId, threadB.worktreePath),
    );
    expect(prefetchGitPanelPrData).not.toHaveBeenCalledWith(
      threadA.projectId,
      threadA.worktreePath,
    );
  });

  it("still prefetches a local panel checkout", async () => {
    focusThread(threadA.id);
    usePanelStore.setState({
      gitReviewContext: {
        projectId: threadA.projectId,
        worktreePath: threadA.worktreePath!,
      },
      gitReviewAsPanel: true,
      rightPanelFollowsThread: true,
      rightPanelTab: "git",
    });

    render(
      <I18nProvider i18n={i18n}>
        <ProjectAuxiliaryPanel includeTerminal visible />
      </I18nProvider>,
    );

    await waitFor(() =>
      expect(prefetchGitPanelPrData).toHaveBeenCalledWith(threadA.projectId, threadA.worktreePath),
    );
  });

  it.each([false, true])(
    "returns to Thread Info even if the last agent finished: %s",
    (completed) => {
      focusThread(threadA.id);
      useSharedSettings.setState({ threadDocksPlacement: "right" });
      useAppStore.setState({
        runtimeItemIdsByThread: { [threadA.id]: ["agent-1"] },
        runtimeItemsByIdByThread: {
          [threadA.id]: {
            "agent-1": {
              id: "agent-1",
              type: "tool_call",
              state: completed ? "completed" : "started",
              payload: {
                name: "spawnAgent",
                status: completed ? "success" : "running",
                isSubAgent: true,
              },
              streams: {},
            },
          },
        },
        runtimeStructuralVersionByThread: { [threadA.id]: 1 },
      });
      usePanelStore.setState({
        rightPanelTab: "subagent",
        gitReviewContext: null,
        threadDocksPanelOpen: true,
        threadDocksFocus: "agents",
        subAgentPanelOpen: true,
        subAgentPanelContext: {
          threadId: threadA.id,
          parentItemId: "agent-1",
        },
      });
      render(
        <I18nProvider i18n={i18n}>
          <ProjectAuxiliaryPanel includeTerminal visible />
        </I18nProvider>,
      );

      expect(unifiedRightPanelProps.current?.activeTab).toBe("subagent");
      expect(unifiedRightPanelProps.current?.conversationModel).toBeUndefined();
      expect(unifiedRightPanelProps.current?.subagentTitle).toBeDefined();
      expect(unifiedRightPanelProps.current?.onBackSubagent).toBeTypeOf("function");
      act(() => unifiedRightPanelProps.current?.onBackSubagent?.());
      expect(usePanelStore.getState()).toMatchObject({
        rightPanelTab: "docks",
        threadDocksPanelOpen: true,
        threadDocksFocus: null,
        threadDocksFocusThreadId: null,
        subAgentPanelContext: null,
        subAgentPanelOpen: false,
      });
      expect(unifiedRightPanelProps.current?.activeTab).toBe("docks");
      expect(unifiedRightPanelProps.current?.conversationModel).toBeUndefined();
      const visibility = renderHook(() => usePanelVisibility());
      expect(visibility.result.current.sidePanelOpen).toBe(true);

      act(() => focusThread(threadB.id));
      expect(visibility.result.current.sidePanelOpen).toBe(false);
    },
  );

  it("passes the focused worktree location to right-panel docks", async () => {
    useAppStore.setState({
      projects: [
        {
          id: threadA.projectId,
          name: "Project A",
          location: { kind: "posix", path: "/repo-a" },
          createdAt: "2026-08-03T00:00:00.000Z",
        },
      ],
      runtimeBackgroundTasksByThread: {
        [threadA.id]: [{ taskId: "task-1", kind: "other", description: "Watch" }],
      },
    });
    useSharedSettings.setState({ threadDocksPlacement: "right" });
    usePanelStore.setState({ threadDocksPanelOpen: true, rightPanelTab: "docks" });

    render(
      <I18nProvider i18n={i18n}>
        <ProjectAuxiliaryPanel includeTerminal visible />
      </I18nProvider>,
    );

    await waitFor(() => expect(unifiedRightPanelProps.current?.docksContent).toBeDefined());
    expect(unifiedRightPanelProps.current?.docksHeaderActions).toBeUndefined();
    expect(
      unifiedRightPanelProps.current?.docksContent?.props as {
        projectLocation?: { kind: string; path: string };
      },
    ).toMatchObject({ projectLocation: { kind: "posix", path: "/worktree-a" } });
  });

  it("keeps an explicitly opened image-only Thread info panel visible", () => {
    seedImageOnlyThread();
    useSharedSettings.setState({ threadDocksPlacement: "right" });
    usePanelStore.setState({
      gitReviewContext: null,
      gitReviewAsPanel: false,
      threadDocksPanelOpen: true,
      rightPanelTab: "docks",
    });

    const wrapper = ({ children }: { children: ReactNode }) => (
      <I18nProvider i18n={i18n}>{children}</I18nProvider>
    );
    const { result } = renderHook(() => usePanelVisibility(), { wrapper });
    expect(result.current.rightPanelOpen).toBe(true);

    act(() => usePanelStore.getState().setThreadDocksPanelOpen(false));
    expect(result.current.rightPanelOpen).toBe(false);
  });

  it("opens image-focused Thread info with a saved composer placement", async () => {
    seedImageOnlyThread();
    usePanelStore.setState({
      threadDocksPanelOpen: true,
      threadDocksFocus: "images",
      rightPanelTab: "docks",
    });

    const wrapper = ({ children }: { children: ReactNode }) => (
      <I18nProvider i18n={i18n}>{children}</I18nProvider>
    );
    const { result } = renderHook(() => usePanelVisibility(), { wrapper });
    expect(result.current.rightPanelOpen).toBe(true);

    render(
      <I18nProvider i18n={i18n}>
        <ProjectAuxiliaryPanel includeTerminal visible />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(unifiedRightPanelProps.current?.activeTab).toBe("docks");
      expect(unifiedRightPanelProps.current?.conversationModel).toBeUndefined();
    });
    expect(unifiedRightPanelProps.current?.docksContent).toBeDefined();
    expect(unifiedRightPanelProps.current?.docksHeaderActions).toBeUndefined();
  });

  it("offers Thread info on every thread, even before it was opened", () => {
    useAppStore.setState({ projects: [makeProject(threadA.projectId)] });
    showFilesPanel(threadA.projectId, threadA.worktreePath ?? undefined);
    render(
      <I18nProvider i18n={i18n}>
        <ProjectAuxiliaryPanel includeTerminal visible />
      </I18nProvider>,
    );
    expect(unifiedRightPanelProps.current?.activeTab).toBe("files");
    expect(unifiedRightPanelProps.current?.showDocksTab).toBe(true);

    act(() => unifiedRightPanelProps.current?.onTabChange("docks"));
    expect(unifiedRightPanelProps.current?.activeTab).toBe("docks");
    expect(unifiedRightPanelProps.current?.docksContent).toBeDefined();
  });

  describe("on a draft", () => {
    function focusDraft() {
      useAppStore.setState({
        view: { kind: "draft", projectId: threadA.projectId },
        focusedPaneId: null,
      });
    }

    beforeEach(() => {
      useAppStore.setState({ projects: [makeProject(threadA.projectId)] });
      usePanelStore.setState({ gitReviewContext: null });
      showFilesPanel(threadA.projectId, threadA.worktreePath ?? undefined);
    });

    it.each(["files", "docks", "git", "terminal"] as const)(
      "hides the previous thread's %s tab and restores it with the thread",
      (tab) => {
        usePanelStore.setState({
          rightPanelTab: tab,
          threadDocksPanelOpen: true,
          gitReviewContext: { projectId: threadA.projectId, worktreePath: threadA.worktreePath! },
        });
        useDevTerminalStore.setState({
          isOpen: true,
          source: "project",
          activeProjectId: threadA.projectId,
          activeWorktreePath: threadA.worktreePath!,
        });
        const { result } = renderHook(() => usePanelVisibility());
        expect(result.current.sidePanelOpen).toBe(true);
        act(() => focusDraft());
        expect(result.current.sidePanelOpen).toBe(false);
        act(() => focusThread(threadA.id));
        expect(result.current.sidePanelOpen).toBe(true);
        expect(usePanelStore.getState().rightPanelTab).toBe(tab);
      },
    );

    it("shows files again when the user opens them from the draft", () => {
      const { result } = renderHook(() => usePanelVisibility());
      act(() => focusDraft());
      expect(result.current.sidePanelOpen).toBe(false);
      act(() => openFilesPanel(threadA.projectId, threadA.worktreePath ?? undefined));
      expect(result.current.sidePanelOpen).toBe(true);
    });

    it("keeps usage, the draft's own checkout, and a pinned panel visible", () => {
      const { result } = renderHook(() => usePanelVisibility());
      act(() => focusDraft());
      act(() => usePanelStore.getState().openUsagePanel());
      expect(result.current.sidePanelOpen).toBe(true);

      act(() => usePanelStore.setState({ usagePanelOpen: false, rightPanelTab: "files" }));
      expect(result.current.sidePanelOpen).toBe(false);
      act(() => usePanelStore.setState({ rightPanelFollowsThread: false }));
      expect(result.current.sidePanelOpen).toBe(true);

      act(() => {
        usePanelStore.setState({ rightPanelFollowsThread: true });
        focusThread(threadA.id);
        showFilesPanel(threadA.projectId);
        focusDraft();
      });
      expect(result.current.sidePanelOpen).toBe(true);
    });

    it("opens the draft's project instead of the previous checkout", () => {
      focusDraft();
      usePanelStore.getState().openUsagePanel();
      render(
        <I18nProvider i18n={i18n}>
          <ProjectAuxiliaryPanel includeTerminal visible />
        </I18nProvider>,
      );
      act(() => unifiedRightPanelProps.current?.onOpenFiles?.());
      expect(usePanelStore.getState().filesPanelContext).toMatchObject({
        projectId: threadA.projectId,
      });
      expect(usePanelStore.getState().filesPanelContext?.worktreePath).toBeUndefined();
    });
  });

  it("leaves the browser tab when the browser panel was dismissed with it selected", async () => {
    // Closing the last browser tab clears browserPanelOpen over IPC but leaves
    // rightPanelTab on "browser"; the panel must fall back to an open panel
    // instead of rendering an empty browser layer.
    usePanelStore.setState({ rightPanelTab: "browser", browserPanelOpen: false });

    render(
      <I18nProvider i18n={i18n}>
        <ProjectAuxiliaryPanel includeTerminal visible />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(unifiedRightPanelProps.current?.activeTab).toBe("git");
    });
  });

  it.each(["browser", "docks"] as const)(
    "records a painted Git fallback from %s when follow-thread is disabled",
    async (tab) => {
      usePanelStore.setState({
        rightPanelTab: tab,
        browserPanelOpen: false,
        threadDocksPanelOpen: false,
        rightPanelFollowsThread: false,
      });
      render(
        <I18nProvider i18n={i18n}>
          <ProjectAuxiliaryPanel includeTerminal visible />
        </I18nProvider>,
      );
      await waitFor(() => expect(unifiedRightPanelProps.current?.activeTab).toBe("git"));
      expect(usePanelStore.getState().rightPanelTab).toBe("git");
    },
  );

  it("keeps the browser tab active while the browser panel is open", async () => {
    usePanelStore.setState({ rightPanelTab: "browser", browserPanelOpen: true });

    render(
      <I18nProvider i18n={i18n}>
        <ProjectAuxiliaryPanel includeTerminal visible />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(unifiedRightPanelProps.current?.activeTab).toBe("browser");
    });
  });

  it("keeps the restored Ports tab active with the terminal docked at the bottom", async () => {
    installBrowserClientRuntime({} as PoracodeBridge);
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "desktop-1",
          label: "Studio",
          endpoint: "http://192.168.1.10:3200",
          accessToken: "token",
          scopes: ["ports:forward"],
        },
      ],
      runtime: {
        "desktop-1": { status: "online", projects: [], threads: [] },
      },
    });
    usePanelStore.setState({ rightPanelTab: "ports", portsPanelOpen: true });

    render(
      <I18nProvider i18n={i18n}>
        <ProjectAuxiliaryPanel includeTerminal={false} visible />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(unifiedRightPanelProps.current?.activeTab).toBe("ports");
    });
  });

  it("keeps the Ports tab active for an Electron-as-client connection", async () => {
    // No browser runtime installed: the desktop client with a connected
    // remote server must expose the same ports panel (WS8 parity — the
    // routes are live and entry URLs open externally via the bridge).
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "desktop-1",
          label: "Studio",
          endpoint: "http://192.168.1.10:3200",
          accessToken: "token",
          scopes: ["ports:forward"],
        },
      ],
      runtime: {
        "desktop-1": { status: "online", projects: [], threads: [] },
      },
    });
    usePanelStore.setState({ rightPanelTab: "ports", portsPanelOpen: true });

    render(
      <I18nProvider i18n={i18n}>
        <ProjectAuxiliaryPanel includeTerminal={false} visible />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(unifiedRightPanelProps.current?.activeTab).toBe("ports");
    });
  });

  it("hides the Ports tab when no remote server is connected", async () => {
    useRemoteServersStore.setState({ servers: [], runtime: {} });
    usePanelStore.setState({ rightPanelTab: "ports", portsPanelOpen: true });

    render(
      <I18nProvider i18n={i18n}>
        <ProjectAuxiliaryPanel includeTerminal={false} visible />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(unifiedRightPanelProps.current?.activeTab).not.toBe("ports");
    });
  });
  describe("when the last terminal shell exits on Home", () => {
    // Notes on Home has no project of its own, so it takes the terminal's.
    function openProjectBTerminalOnHome() {
      resetDevTerminalStore();
      useAppStore.setState({
        view: { kind: "home" },
        threads: [],
        projects: [makeProject("project-a"), makeProject("project-b")],
      });
      usePanelStore.setState({ gitReviewContext: null, notesPanelOpen: true });
      const store = useDevTerminalStore.getState();
      const tab = store.addTab("project-b", "Shell");
      store.openPanel("project-b");
      return tab;
    }

    function renderPanel() {
      render(
        <I18nProvider i18n={i18n}>
          <ProjectAuxiliaryPanel includeTerminal visible />
        </I18nProvider>,
      );
    }

    function shownNotes() {
      const props = unifiedRightPanelProps.current;
      return {
        activeTab: props?.activeTab,
        projectName: props?.projectName,
        projectId: props?.notesContent?.props.projectId,
      };
    }

    const projectBNotes = {
      activeTab: "notes",
      projectName: "Project project-b",
      projectId: "project-b",
    };

    it("keeps Notes on the terminal's project when it was in front of the terminal", () => {
      const tab = openProjectBTerminalOnHome();
      usePanelStore.setState({ rightPanelTab: "notes" });
      renderPanel();
      expect(shownNotes()).toEqual(projectBNotes);

      act(() => closeExitedShell(tab.id));

      expect(shownNotes()).toEqual(projectBNotes);
    });

    it("keeps Notes on the terminal's project when it takes over from the terminal's split", () => {
      const tab = openProjectBTerminalOnHome();
      usePanelStore.setState({
        rightPanelTab: "terminal",
        rightPanelSplit: { tab: "notes", placement: "bottom" },
      });
      renderPanel();
      expect(unifiedRightPanelProps.current?.notesContent?.props.projectId).toBe("project-b");

      act(() => closeExitedShell(tab.id));

      expect(usePanelStore.getState().rightPanelSplit).toBeNull();
      expect(shownNotes()).toEqual(projectBNotes);
    });

    it("moves Notes off the terminal's project when that project is removed", async () => {
      const tab = openProjectBTerminalOnHome();
      usePanelStore.setState({ rightPanelTab: "notes" });
      renderPanel();
      act(() => closeExitedShell(tab.id));
      expect(shownNotes()).toEqual(projectBNotes);

      await act(async () => deleteProject("project-b"));

      // Notes edits are saved under the project the panel renders.
      expect(useDevTerminalStore.getState().activeProjectId).toBeNull();
      expect(shownNotes()).toEqual({
        activeTab: "notes",
        projectName: "Project project-a",
        projectId: "project-a",
      });
    });
  });
});
