import { Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Tooltip } from "@heroui/react";
import { CopyMinus, GitBranch } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { panelHeaderIconButtonClass } from "@/renderer/components/layout/sidebarChrome";
import { useProjectTreeStore } from "@/renderer/state/projectTreeStore";
import { hasClientCapability } from "@/renderer/clientRuntime";
import { PanelExitContent } from "@/renderer/components/layout/panelMotion";
import { DeferredDeviceWorkspace } from "@/renderer/deferredFeatures";
import {
  readManagedLoopbackActivation,
  subscribeManagedLoopbackActivation,
} from "@/renderer/hostTransport/loopbackHttpWsTransport";
import { isHomeProjectId } from "@/shared/homeScope";
import { resolveProjectLocation } from "@/shared/worktree";
import {
  productSurfaceView,
  useProductViewTracking,
} from "@/renderer/analytics/useProductViewTracking";
import { BrowserDockSlot } from "@/renderer/views/MainView/parts/RightPanel/parts/BrowserPanel/BrowserDockSlot";
import {
  extractBrowserToWindow,
  injectBrowserToMain,
} from "@/renderer/views/MainView/parts/RightPanel/parts/BrowserPanel/browserWindowActions";
import { DevTerminalPanel } from "@/renderer/views/MainView/parts/RightPanel/parts/DevTerminalPanel/DevTerminalPanel";
import { GlobalTerminalPanel } from "@/renderer/views/GlobalTerminalPanel/GlobalTerminalPanel";
import {
  UnifiedRightPanel,
  type RightPanelTab,
} from "@/renderer/components/layout/UnifiedRightPanel";
import {
  ProjectFilesPanel,
  ProjectFilesPanelVisibilityContext,
} from "@/renderer/views/FileEditorOverlay/parts/ProjectFilesPanel";
import { NotesPanel } from "@/renderer/views/MainView/parts/RightPanel/parts/NotesPanel/NotesPanel";
import { UsagePanel } from "@/renderer/views/MainView/parts/RightPanel/parts/UsagePanel/UsagePanel";
import { UsagePanelHeaderActions } from "@/renderer/views/MainView/parts/RightPanel/parts/UsagePanel/parts/UsagePanelHeaderActions";
import { PortsPanel } from "@/renderer/views/MainView/parts/RightPanel/parts/PortsPanel/PortsPanel";
import { PortsPanelHeaderActions } from "@/renderer/views/MainView/parts/RightPanel/parts/PortsPanel/parts/PortsPanelHeaderActions";
import {
  SubAgentContent,
  SubAgentHeaderText,
} from "@/renderer/components/thread/ChatPane/parts/items/SubAgentOverlay";
import { ThreadDocksPanel } from "@/renderer/components/thread/ThreadDocksPanel";
import { SideChatModelText } from "@/renderer/components/thread/SideChat/SideChatModelText";
import { SideChatBody } from "@/renderer/components/thread/SideChat/SideChatBody";
import { useSideChatPanelStore } from "@/renderer/components/thread/SideChat/sideChatPanelStore";
import { useThreadArtifacts } from "@/renderer/components/thread/threadArtifacts";
import { useThreadGalleryCollection } from "@/renderer/components/thread/useThreadGalleryImages";
import { useThreadVideos } from "@/renderer/components/thread/threadVideos";
import { useThreadDocksPanelAvailable } from "@/renderer/components/thread/useThreadDocksSummary";
import { useAppStore } from "@/renderer/state/appStore";
import { useBrowserPanelStore } from "@/renderer/state/browserPanelStore";
import { useDevTerminalStore } from "@/renderer/state/devTerminalStore";
import { useFileEditorStore, type FileEditorRootContext } from "@/renderer/state/fileEditorStore";
import { useForeignPanelContent } from "@/renderer/state/panelFocusScope";
import { usePanelStore, type GitReviewContext } from "@/renderer/state/panelStore";
import {
  selectBrowserBridgeServer,
  selectBrowserPanelAvailable,
  useRemoteServersStore,
} from "@/renderer/state/remoteServersStore";
import { prefetchVisibleGitPanelPrData } from "@/renderer/state/gitRefresh";
import {
  closeAllPanels,
  showFilesPanel,
  showGitReviewPanel,
  toggleThreadInfoPanel,
  undockPanelTab,
} from "@/renderer/actions/panelActions";
import { showTerminalPanel } from "@/renderer/actions/terminalActions";
import { selectCurrentProjectIdForView } from "@/renderer/actions/currentProject";
import { selectFocusedThreadId, useFocusedThreadId } from "@/renderer/hooks/uiSelectors";
import { getProjectMap, getThreadMap } from "@/renderer/state/useThread";
import { syncRightPanelTabToFocusedThread } from "@/renderer/hooks/useRightPanelThreadLock";
import { formatProjectScopeLabel } from "@/renderer/utils/projectScopeLabel";
import { useBottomDockedTabs } from "@/renderer/state/panelDockSelectors";
import { GitReviewPanelContent } from "./RightPanel/parts/GitReviewPanelContent";
import { resolveFilesRootContext } from "./RightPanel/parts/resolveFilesRootContext";

interface PanelProjectScope {
  projectId: string;
  worktreePath?: string;
}

function scopeFromGitContext(context: GitReviewContext | null): PanelProjectScope | null {
  if (!context) return null;
  return {
    projectId: context.projectId,
    ...(context.worktreePath ? { worktreePath: context.worktreePath } : {}),
  };
}

function scopeFromFilesContext(context: FileEditorRootContext | null): PanelProjectScope | null {
  if (!context) return null;
  return {
    projectId: context.projectId,
    ...(context.worktreePath ? { worktreePath: context.worktreePath } : {}),
  };
}

export function ProjectAuxiliaryPanel(props: {
  includeTerminal: boolean;
  visible: boolean;
  onClose?: () => void;
}) {
  const threadId = useFocusedThreadId() ?? undefined;
  const gallery = useThreadGalleryCollection(threadId, { requestPending: false });
  const videos = useThreadVideos(threadId);
  const artifacts = useThreadArtifacts(threadId);
  return (
    <ProjectAuxiliaryPanelContent
      {...props}
      mediaOrArtifactsInCurrentThread={
        gallery.images.length +
          gallery.pendingRemoteRefs.length +
          gallery.pendingRemotePaths.length +
          videos.length +
          artifacts.length >
        0
      }
    />
  );
}

function ProjectAuxiliaryPanelContent(props: {
  includeTerminal: boolean;
  visible: boolean;
  onClose?: () => void;
  mediaOrArtifactsInCurrentThread: boolean;
}) {
  const { t } = useLingui();
  const projects = useAppStore((s) => s.projects);
  const gitReviewContext = usePanelStore((s) => s.gitReviewContext);
  const gitReviewAsPanel = usePanelStore((s) => s.gitReviewAsPanel);
  const filesPanelContext = usePanelStore((s) => s.filesPanelContext);
  const subAgentPanelContext = usePanelStore((s) => s.subAgentPanelContext);
  const currentThreadId = useFocusedThreadId();
  const sideChatEntry = useSideChatPanelStore((s) =>
    s.entry?.source.id === currentThreadId ? s.entry : null,
  );
  const sideChatPanelOpen = usePanelStore((s) => s.sideChatPanelOpen);
  const rightPanelTab = usePanelStore((s) => s.rightPanelTab);
  const rightPanelSplit = usePanelStore((s) => s.rightPanelSplit);
  const bottomDocks = useBottomDockedTabs();
  const dockedTabs = [bottomDocks.left, bottomDocks.right].filter(
    (tab): tab is RightPanelTab => tab !== null,
  );
  const isBottomDocked = (tab: RightPanelTab) => dockedTabs.includes(tab);
  const setRightPanelTab = usePanelStore((s) => s.setRightPanelTab);
  const rightPanelFollowsThread = usePanelStore((s) => s.rightPanelFollowsThread);
  const browserPanelOpen = usePanelStore((s) => s.browserPanelOpen);
  const browserPanelAvailable = useRemoteServersStore(selectBrowserPanelAvailable);
  const browserExtracted = useBrowserPanelStore((s) => s.extracted);
  const usagePanelOpen = usePanelStore((s) => s.usagePanelOpen);
  const setUsagePanelOpen = usePanelStore((s) => s.setUsagePanelOpen);
  const notesPanelOpen = usePanelStore((s) => s.notesPanelOpen);
  const deviceWorkspaceThreadId = usePanelStore((s) => s.deviceWorkspaceThreadId);
  const deviceWorkspaceDetached = usePanelStore((s) => s.deviceWorkspaceDetached);
  const deviceWorkspaceThreadExists = useAppStore(
    (s) => deviceWorkspaceThreadId !== null && getThreadMap(s.threads).has(deviceWorkspaceThreadId),
  );
  const deviceHostId = useAppStore(
    (s) =>
      (deviceWorkspaceThreadId
        ? getThreadMap(s.threads).get(deviceWorkspaceThreadId)?.remoteServerId
        : undefined) ?? null,
  );
  const deviceHostThreadId = useAppStore(
    (s) =>
      (deviceWorkspaceThreadId
        ? getThreadMap(s.threads).get(deviceWorkspaceThreadId)?.remoteId
        : undefined) ?? null,
  );
  const deviceHostEndpoint = useRemoteServersStore(
    (s) =>
      s.servers.find((server) => (server.connectionId ?? server.desktopId) === deviceHostId)
        ?.endpoint ?? null,
  );
  const deviceHostDesktopId = useRemoteServersStore(
    (s) =>
      s.servers.find((server) => (server.connectionId ?? server.desktopId) === deviceHostId)
        ?.desktopId ?? null,
  );
  const managedDeviceHost = useSyncExternalStore(subscribeManagedLoopbackActivation, () =>
    deviceHostId === null ? (readManagedLoopbackActivation()?.authority ?? null) : null,
  );
  const [devicesTitleTarget, setDevicesTitleTarget] = useState<HTMLDivElement | null>(null);
  const [devicesActionsTarget, setDevicesActionsTarget] = useState<HTMLDivElement | null>(null);
  const [devicesBodyTarget, setDevicesBodyTarget] = useState<HTMLDivElement | null>(null);
  const setNotesPanelOpen = usePanelStore((s) => s.setNotesPanelOpen);
  const portsPanelOpen = usePanelStore((s) => s.portsPanelOpen);
  const setPortsPanelOpen = usePanelStore((s) => s.setPortsPanelOpen);
  const browserBridgeServer = useRemoteServersStore(selectBrowserBridgeServer);
  const portsAvailable = hasClientCapability("nativeShell") || browserBridgeServer !== undefined;
  // Reactive id of the project the notes panel should show — recomputed (and
  // re-rendered) as the user navigates between threads/drafts/projects.
  const currentProjectId = useAppStore(selectCurrentProjectIdForView);
  const setBrowserPanelOpen = usePanelStore((s) => s.setBrowserPanelOpen);
  const setBrowserOverlayOpen = usePanelStore((s) => s.setBrowserOverlayOpen);
  const setBrowserOverlayMaximized = usePanelStore((s) => s.setBrowserOverlayMaximized);
  const setGitReviewContext = usePanelStore((s) => s.setGitReviewContext);
  const setGitOverlayOpen = usePanelStore((s) => s.setGitOverlayOpen);
  const setFileEditorOverlayMode = useFileEditorStore((s) => s.setOverlayMode);
  const terminalOpen = useDevTerminalStore((s) => s.isOpen);
  const globalTerminal = useDevTerminalStore((s) => s.source === "global");
  const terminalProjectId = useDevTerminalStore((s) => s.activeProjectId);
  const terminalWorktreePath = useDevTerminalStore((s) => s.activeWorktreePath);
  const currentThreadProjectId = useAppStore((state) =>
    currentThreadId ? getThreadMap(state.threads).get(currentThreadId)?.projectId : undefined,
  );
  const currentThreadWorktreePath = useAppStore((state) =>
    currentThreadId ? getThreadMap(state.threads).get(currentThreadId)?.worktreePath : undefined,
  );
  const currentThreadProject = currentThreadProjectId
    ? getProjectMap(projects).get(currentThreadProjectId)
    : undefined;
  const currentThreadProjectLocation = currentThreadProject
    ? resolveProjectLocation(currentThreadProject.location, currentThreadWorktreePath)
    : undefined;
  const foreign = useForeignPanelContent();
  const docksInCurrentThread = useThreadDocksPanelAvailable();
  // Every thread offers the Thread info tab; pressing it sets the open flag.
  const showDocksTab = currentThreadProjectId !== undefined;
  // Media/file-only threads can render Docks without making media or file
  // presence itself an open flag. The explicit threadDocksPanelOpen state still owns dismissal.
  const docksContentAvailable = docksInCurrentThread || props.mediaOrArtifactsInCurrentThread;

  const gitPanelOpen = !!gitReviewContext && gitReviewAsPanel;
  const filesPanelOpen = filesPanelContext !== null;
  const subAgentItemExists = useAppStore((state) =>
    subAgentPanelContext
      ? state.runtimeItemsByIdByThread[subAgentPanelContext.threadId]?.[
          subAgentPanelContext.parentItemId
        ] !== undefined
      : false,
  );
  const subAgentInCurrentThread =
    subAgentPanelContext !== null &&
    subAgentPanelContext.threadId === currentThreadId &&
    subAgentItemExists;

  // Last-non-null context holders. They derive from store state during
  // render, so they are `useState` snapshots adjusted during render — never
  // refs written during render. (Change *detection* for the sync effect below
  // lives in that effect's own ref so the adopting commit still observes it.)
  const [lastGitPanelContext, setLastGitPanelContext] = useState(gitReviewContext);
  if (gitReviewContext && gitReviewAsPanel && lastGitPanelContext !== gitReviewContext) {
    setLastGitPanelContext(gitReviewContext);
  }
  const gitPanelContext = gitPanelOpen ? gitReviewContext : lastGitPanelContext;

  const [lastFilesPanelContext, setLastFilesPanelContext] = useState(filesPanelContext);
  if (filesPanelContext && lastFilesPanelContext !== filesPanelContext) {
    setLastFilesPanelContext(filesPanelContext);
  }
  const rawFilesPanelContext = filesPanelOpen ? filesPanelContext : lastFilesPanelContext;
  const resolvedFilesPanelContext = resolveFilesRootContext(rawFilesPanelContext, projects);

  const requestedTab: RightPanelTab = props.includeTerminal
    ? rightPanelTab
    : rightPanelTab === "files" ||
        rightPanelTab === "browser" ||
        rightPanelTab === "usage" ||
        rightPanelTab === "notes" ||
        rightPanelTab === "devices" ||
        rightPanelTab === "ports" ||
        rightPanelTab === "docks" ||
        rightPanelTab === "subagent" ||
        rightPanelTab === "sideChat"
      ? rightPanelTab
      : "git";

  function requestedTabIsAvailable(): boolean {
    // A bottom-docked tab already renders in the bottom row.
    if (isBottomDocked(requestedTab)) return false;
    if (requestedTab === "subagent") return subAgentInCurrentThread;
    if (requestedTab === "sideChat") return sideChatPanelOpen && sideChatEntry !== null;
    if (requestedTab === "docks") return docksContentAvailable;
    // The browser panel is dismissed out-of-band when its last tab closes (the
    // browser sync clears browserPanelOpen but leaves rightPanelTab pointing at
    // "browser"), so it must honor its open flag even when no plan is present —
    // otherwise the panel stays open on an empty browser layer.
    if (requestedTab === "browser") return browserPanelAvailable && browserPanelOpen;
    if (requestedTab === "ports") return portsAvailable && portsPanelOpen;
    if (requestedTab === "devices") return deviceWorkspaceThreadExists && !deviceWorkspaceDetached;
    if (!docksInCurrentThread) return true;
    if (requestedTab === "terminal") return terminalOpen;
    if (requestedTab === "files") return filesPanelOpen;
    if (requestedTab === "git") return gitPanelOpen;
    if (requestedTab === "usage") return usagePanelOpen;
    return requestedTab === "notes" && notesPanelOpen;
  }

  function fallbackActiveTab(): RightPanelTab {
    if (sideChatPanelOpen && sideChatEntry) return "sideChat";
    if (docksInCurrentThread) return "docks";
    if (subAgentInCurrentThread) return "subagent";
    if (deviceWorkspaceThreadExists && !deviceWorkspaceDetached) return "devices";
    if (filesPanelOpen && !foreign.files && !isBottomDocked("files")) return "files";
    if (gitPanelOpen && !foreign.git && !isBottomDocked("git")) return "git";
    if (browserPanelAvailable && browserPanelOpen && !isBottomDocked("browser")) return "browser";
    if (usagePanelOpen && !isBottomDocked("usage")) return "usage";
    if (notesPanelOpen && !isBottomDocked("notes")) return "notes";
    if (portsAvailable && portsPanelOpen) return "ports";
    if (props.includeTerminal && terminalOpen && !foreign.terminal) return "terminal";
    return "git";
  }

  const activeTab = requestedTabIsAvailable() ? requestedTab : fallbackActiveTab();
  useEffect(() => {
    if (props.visible && gitPanelOpen && activeTab === "git" && rightPanelTab !== "git") {
      setRightPanelTab("git");
    }
  }, [activeTab, gitPanelOpen, props.visible, rightPanelTab, setRightPanelTab]);
  // Tracks the last git context this sync observed (null initially, so a
  // context present on mount counts as an explicit target and wins). Read and
  // written only inside the effect — never during render.
  const prevGitReviewContextRef = useRef<GitReviewContext | null>(null);
  const prevDeviceWorkspaceThreadIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!props.visible) return;
    // A new git context is an explicit target (for example, clicking thread
    // B's badge while thread A is focused). Let that open win; the follow
    // lock will take over again on the next thread or tab change.
    const gitReviewContextChanged = prevGitReviewContextRef.current !== gitReviewContext;
    prevGitReviewContextRef.current = gitReviewContext;
    const deviceWorkspaceThreadChanged =
      prevDeviceWorkspaceThreadIdRef.current !== deviceWorkspaceThreadId;
    prevDeviceWorkspaceThreadIdRef.current = deviceWorkspaceThreadId;
    let refreshTimer: number | undefined;
    const frame = requestAnimationFrame(() => {
      const currentState = useAppStore.getState();
      const focusedThread = currentThreadId
        ? getThreadMap(currentState.threads).get(currentThreadId)
        : undefined;
      if (
        selectFocusedThreadId(currentState) !== currentThreadId ||
        focusedThread?.projectId !== currentThreadProjectId ||
        focusedThread?.worktreePath !== currentThreadWorktreePath
      )
        return;
      if (
        rightPanelFollowsThread &&
        (activeTab !== "git" || !gitReviewContextChanged) &&
        (activeTab !== "devices" || !deviceWorkspaceThreadChanged)
      ) {
        syncRightPanelTabToFocusedThread(activeTab);
      }
      if (activeTab !== "git") return;

      // Let the thread and linked-panel frames paint before paying for PR I/O.
      // The prefetch itself gates on gh availability + GitHub remote, and also
      // throttles and deduplicates per project. Prefetch the panel's displayed
      // checkout, not the focused thread: a draft has no focused thread, and a
      // pinned panel may show a different project/worktree than the focus.
      refreshTimer = window.setTimeout(() => {
        if (selectFocusedThreadId(useAppStore.getState()) !== currentThreadId) return;
        const context = usePanelStore.getState().gitReviewContext;
        if (!context || isHomeProjectId(context.projectId)) return;
        void prefetchVisibleGitPanelPrData(context.projectId, context.worktreePath);
      }, 0);
    });
    return () => {
      cancelAnimationFrame(frame);
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
    };
  }, [
    activeTab,
    currentThreadId,
    currentThreadProjectId,
    currentThreadWorktreePath,
    gitReviewContext,
    deviceWorkspaceThreadId,
    props.visible,
    rightPanelFollowsThread,
  ]);
  useProductViewTracking(productSurfaceView(activeTab, "panel"), "panel", {
    active: props.visible,
    finishWhenInactive: true,
  });

  const gitScope = scopeFromGitContext(gitPanelContext);
  const filesScope = scopeFromFilesContext(resolvedFilesPanelContext);
  const terminalScope: PanelProjectScope | null =
    terminalProjectId && !globalTerminal
      ? {
          projectId: terminalProjectId,
          ...(terminalWorktreePath ? { worktreePath: terminalWorktreePath } : {}),
        }
      : null;

  function fallbackScope(): PanelProjectScope | null {
    const firstProject = projects[0];
    return firstProject ? { projectId: firstProject.id } : null;
  }

  function activeProjectScope(): PanelProjectScope | null {
    if (activeTab === "terminal") return terminalScope ?? filesScope ?? gitScope;
    if (activeTab === "files") return filesScope ?? gitScope ?? terminalScope;
    if (activeTab === "git") return gitScope ?? filesScope ?? terminalScope;
    return filesScope ?? gitScope ?? terminalScope;
  }

  function projectNameForScope(scope: PanelProjectScope | null): string | undefined {
    if (!scope) return undefined;
    return projects.find((p) => p.id === scope.projectId)?.name;
  }

  const notesProjectId = currentProjectId ?? resolveNextProjectScope()?.projectId;

  function resolveProjectName(): string | undefined {
    switch (activeTab) {
      case "browser":
        return t`Browser`;
      case "usage":
        return t`Usage`;
      case "notes":
        return notesProjectId ? projectNameForScope({ projectId: notesProjectId }) : t`Notes`;
      case "ports":
        return t`Ports`;
      case "devices":
        return t`Devices`;
      case "terminal": {
        if (globalTerminal) return t`Terminal`;
        const terminalProjectName = projectNameForScope(terminalScope);
        return terminalProjectName
          ? formatProjectScopeLabel(terminalProjectName, terminalWorktreePath ?? undefined)
          : undefined;
      }
      case "docks":
        return t`Thread info`;
      case "subagent":
        return undefined;
      case "files":
        return resolvedFilesPanelContext?.rootLabel ?? projectNameForScope(activeProjectScope());
      default:
        return projectNameForScope(activeProjectScope());
    }
  }
  const projectName = resolveProjectName();
  const isHomeScope = isHomeProjectId(activeProjectScope()?.projectId);

  const splitTab = rightPanelSplit?.tab;
  const splitIsForeign =
    (splitTab === "files" || splitTab === "git" || splitTab === "terminal") && foreign[splitTab];

  function resolveNextProjectScope(): PanelProjectScope | null {
    // A draft opens its own project instead of the previous thread's checkout.
    if (
      (foreign.files || foreign.git || foreign.terminal) &&
      currentProjectId &&
      !isHomeProjectId(currentProjectId)
    ) {
      return { projectId: currentProjectId };
    }
    return activeProjectScope() ?? fallbackScope();
  }

  /**
   * Clicking a toolbar icon always lands the tab in this panel, so a tab that
   * currently lives in the split half or the bottom row is pulled back first —
   * otherwise the click would have no visible effect.
   */
  function pressTab(tab: RightPanelTab, open: () => void) {
    undockPanelTab(tab);
    open();
  }

  function handleOpenGit() {
    const scope = resolveNextProjectScope();
    if (!scope) return;
    const matchesCurrentThread =
      currentThreadId !== null &&
      currentThreadProjectId === scope.projectId &&
      currentThreadWorktreePath === scope.worktreePath;
    showGitReviewPanel(
      scope.projectId,
      scope.worktreePath,
      matchesCurrentThread ? currentThreadId : undefined,
    );
  }

  function handleOpenFiles() {
    const scope = resolveNextProjectScope();
    if (!scope) return;
    showFilesPanel(scope.projectId, scope.worktreePath);
  }

  function handleOpenTerminal() {
    if (globalTerminal) {
      useDevTerminalStore.getState().openGlobalPanel();
      setRightPanelTab("terminal");
      return;
    }
    const scope = resolveNextProjectScope();
    if (!scope) return;
    showTerminalPanel(scope.projectId, scope.worktreePath);
  }

  function handleClose() {
    if (props.includeTerminal) {
      useDevTerminalStore.getState().closePanel();
    }
    closeAllPanels();
    props.onClose?.();
  }

  function handleBackFromSubAgent() {
    const panel = usePanelStore.getState();
    if (panel.subAgentPanelContext) {
      panel.returnToThreadDocksPanel(panel.subAgentPanelContext.threadId);
    }
  }

  // A bottom-docked tab renders in the bottom row; keep it out of this panel so
  // singleton surfaces (the browser webview) are never mounted twice.
  const renderTerminalContent = props.includeTerminal && terminalOpen;
  const renderGitContent = gitPanelOpen && !isBottomDocked("git");
  const renderFilesContent = filesPanelOpen && !isBottomDocked("files");
  const renderBrowserContent =
    browserPanelAvailable && browserPanelOpen && !isBottomDocked("browser");
  const renderUsageContent = usagePanelOpen && !isBottomDocked("usage");
  const renderNotesContent =
    notesPanelOpen && notesProjectId !== undefined && !isBottomDocked("notes");
  const renderPortsContent = portsAvailable && portsPanelOpen;
  const renderDocksContent = docksContentAvailable;
  const renderSubAgentContent = subAgentInCurrentThread;

  const panelContent = (
    <UnifiedRightPanel
      activeTab={activeTab}
      onTabChange={(tab) => {
        if (tab === "subagent" && !renderSubAgentContent) return;
        if (tab === "docks") {
          if (currentThreadId && showDocksTab) {
            toggleThreadInfoPanel(currentThreadId, { wasActive: false });
          }
          return;
        }
        pressTab(tab, () => setRightPanelTab(tab));
      }}
      {...(renderTerminalContent
        ? {
            terminalContent: globalTerminal ? (
              <GlobalTerminalPanel
                visible={
                  props.visible && (activeTab === "terminal" || rightPanelSplit?.tab === "terminal")
                }
              />
            ) : (
              <DevTerminalPanel
                hideHeader
                visible={
                  props.visible && (activeTab === "terminal" || rightPanelSplit?.tab === "terminal")
                }
              />
            ),
          }
        : {})}
      gitContent={
        renderGitContent ? (
          <GitReviewPanelContent
            gitPanelContext={gitPanelContext}
            onClose={() => setGitReviewContext(null)}
            onExpandToOverlay={() => setGitOverlayOpen(true)}
          />
        ) : undefined
      }
      filesContent={
        renderFilesContent && resolvedFilesPanelContext ? (
          <ProjectFilesPanel
            rootContext={resolvedFilesPanelContext}
            visible={props.visible && (activeTab === "files" || rightPanelSplit?.tab === "files")}
            hideCollapseButton={activeTab === "files"}
          />
        ) : undefined
      }
      browserContent={
        renderBrowserContent ? (
          <BrowserDockSlot
            extracted={browserExtracted}
            onBringBack={injectBrowserToMain}
            onFocusWindow={extractBrowserToWindow}
          />
        ) : undefined
      }
      showBrowserTab={browserPanelAvailable}
      usageContent={
        renderUsageContent ? (
          <UsagePanel
            visible={props.visible && (activeTab === "usage" || rightPanelSplit?.tab === "usage")}
          />
        ) : undefined
      }
      notesContent={
        renderNotesContent && notesProjectId ? (
          <NotesPanel key={notesProjectId} projectId={notesProjectId} />
        ) : undefined
      }
      devicesContent={<div ref={setDevicesBodyTarget} className="flex h-full min-h-0 flex-col" />}
      devicesTitleRef={setDevicesTitleTarget}
      devicesActionsRef={setDevicesActionsTarget}
      portsContent={renderPortsContent ? <PortsPanel /> : undefined}
      {...(renderDocksContent && currentThreadId
        ? {
            docksContent: (
              <ThreadDocksPanel
                key={currentThreadId}
                threadId={currentThreadId}
                visible={
                  props.visible && (activeTab === "docks" || rightPanelSplit?.tab === "docks")
                }
                {...(currentThreadProjectLocation
                  ? { projectLocation: currentThreadProjectLocation }
                  : {})}
              />
            ),
          }
        : {})}
      subagentContent={
        renderSubAgentContent ? (
          <SubAgentContent
            key={`${subAgentPanelContext.threadId}:${subAgentPanelContext.parentItemId}`}
            threadId={subAgentPanelContext.threadId}
            parentItemId={subAgentPanelContext.parentItemId}
            hideHeader
            visible={
              props.visible && (activeTab === "subagent" || rightPanelSplit?.tab === "subagent")
            }
            initialScrollRevealDelayMs={0}
            {...(subAgentPanelContext.projectLocation
              ? { projectLocation: subAgentPanelContext.projectLocation }
              : {})}
          />
        ) : undefined
      }
      sideChatContent={
        sideChatEntry ? (
          <SideChatBody
            key={sideChatEntry.id}
            entry={sideChatEntry}
            surface="panel"
            visible={
              props.visible && (activeTab === "sideChat" || rightPanelSplit?.tab === "sideChat")
            }
          />
        ) : undefined
      }
      showSideChatTab={sideChatEntry !== null}
      conversationModel={
        activeTab === "sideChat" && sideChatEntry ? (
          <SideChatModelText entry={sideChatEntry} />
        ) : undefined
      }
      usageHeaderActions={
        <UsagePanelHeaderActions dragControlClass="poracode-overlay-header__controls" />
      }
      portsHeaderActions={
        <PortsPanelHeaderActions dragControlClass="poracode-overlay-header__controls" />
      }
      filesHeaderTitle={
        resolvedFilesPanelContext?.rootLabel ? (
          <Tooltip delay={300}>
            <Tooltip.Trigger
              className="poracode-overlay-header__controls inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-3xl bg-[color-mix(in_oklab,var(--foreground)_4%,transparent)] px-2 py-0.5 text-left outline-none"
              tabIndex={-1}
              role="none"
            >
              <GitBranch className="size-3 shrink-0 text-muted/60" />
              <span className="min-w-0 truncate text-xs font-medium text-foreground/90">
                {resolvedFilesPanelContext.rootLabel}
              </span>
            </Tooltip.Trigger>
            <Tooltip.Content placement="bottom">
              {resolvedFilesPanelContext.rootLabel}
            </Tooltip.Content>
          </Tooltip>
        ) : undefined
      }
      filesHeaderActions={
        <Tooltip delay={200}>
          <Tooltip.Trigger>
            <button
              type="button"
              className={`poracode-overlay-header__controls ${panelHeaderIconButtonClass}`}
              aria-label={t`Collapse all folders`}
              onClick={() => useProjectTreeStore.getState().collapseAll()}
            >
              <CopyMinus className="size-3.5" />
            </button>
          </Tooltip.Trigger>
          <Tooltip.Content placement="bottom">
            <Trans>Collapse all folders</Trans>
          </Tooltip.Content>
        </Tooltip>
      }
      showTerminalTab={props.includeTerminal}
      showFilesTab={!isHomeScope}
      showGitTab={!isHomeScope}
      showNotesTab={notesProjectId !== undefined}
      showDevicesTab={currentThreadId !== null || deviceWorkspaceThreadExists}
      {...((deviceWorkspaceThreadId ?? currentThreadId)
        ? { devicesThreadId: (deviceWorkspaceThreadId ?? currentThreadId)! }
        : {})}
      showPortsTab={portsAvailable}
      showDocksTab={showDocksTab}
      showSubagentTab={renderSubAgentContent}
      {...(renderSubAgentContent
        ? {
            subagentTitle: (
              <SubAgentHeaderText
                threadId={subAgentPanelContext.threadId}
                parentItemId={subAgentPanelContext.parentItemId}
                compact
                part="all"
              />
            ),
            onBackSubagent: handleBackFromSubAgent,
          }
        : {})}
      projectName={projectName}
      onExpandGitToOverlay={() => setGitOverlayOpen(true)}
      onExpandFilesToOverlay={() => setFileEditorOverlayMode("fullscreen")}
      onExpandBrowserToOverlay={() => {
        setBrowserOverlayMaximized(true);
        setBrowserOverlayOpen(true);
      }}
      onExtractBrowserToWindow={extractBrowserToWindow}
      onOpenGit={() => pressTab("git", handleOpenGit)}
      onOpenFiles={() => pressTab("files", handleOpenFiles)}
      {...(props.includeTerminal
        ? { onOpenTerminal: () => pressTab("terminal", handleOpenTerminal) }
        : {})}
      onOpenBrowser={() =>
        pressTab("browser", () => {
          if (browserExtracted) {
            extractBrowserToWindow();
            return;
          }
          setBrowserPanelOpen(true);
          setRightPanelTab("browser");
        })
      }
      onOpenUsage={() =>
        pressTab("usage", () => {
          setUsagePanelOpen(true);
          setRightPanelTab("usage");
        })
      }
      onOpenNotes={() =>
        pressTab("notes", () => {
          setNotesPanelOpen(true);
          setRightPanelTab("notes");
        })
      }
      onOpenPorts={() => {
        setPortsPanelOpen(true);
        setRightPanelTab("ports");
      }}
      onOpenDevices={() => {
        const threadId = rightPanelFollowsThread
          ? currentThreadId
          : (deviceWorkspaceThreadId ?? currentThreadId);
        if (threadId !== null) usePanelStore.getState().setDeviceWorkspaceThreadId(threadId);
      }}
      dockedTabs={dockedTabs}
      {...(rightPanelSplit && !splitIsForeign && !isBottomDocked(rightPanelSplit.tab)
        ? {
            splitTab: rightPanelSplit.tab,
            splitPlacement: rightPanelSplit.placement,
            onCloseSplit: () => usePanelStore.getState().setRightPanelSplit(null),
          }
        : {})}
      onClose={handleClose}
    />
  );
  return (
    <>
      <ProjectFilesPanelVisibilityContext value={props.visible}>
        <PanelExitContent visible={props.visible}>{panelContent}</PanelExitContent>
      </ProjectFilesPanelVisibilityContext>
      {deviceWorkspaceThreadExists && deviceWorkspaceThreadId && devicesBodyTarget
        ? createPortal(
            <Suspense fallback={null}>
              <DeferredDeviceWorkspace
                key={JSON.stringify([
                  deviceWorkspaceThreadId,
                  deviceHostId,
                  deviceHostDesktopId,
                  deviceHostThreadId,
                  deviceHostEndpoint,
                  managedDeviceHost,
                ])}
                threadId={deviceWorkspaceThreadId}
                visible={deviceWorkspaceDetached || (props.visible && activeTab === "devices")}
                titleTarget={devicesTitleTarget}
                actionsTarget={devicesActionsTarget}
              />
            </Suspense>,
            devicesBodyTarget,
          )
        : null}
    </>
  );
}
