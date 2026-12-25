import type { ProjectLocation, Thread } from "@/shared/contracts";
import type { ThreadDocksPlacement } from "@/shared/settings";
import { toast } from "@heroui/react";
import { friendlyError } from "@/shared/messages";
import { useAppStore } from "@/renderer/state/appStore";
import { useDevTerminalStore } from "@/renderer/state/devTerminalStore";
import { useFileEditorStore } from "@/renderer/state/fileEditorStore";
import { isTabBottomDocked } from "@/renderer/state/panelDockSelectors";
import {
  isRightPanelHiddenForFocus,
  isPanelTabForeign,
  revealRightPanelTab,
} from "@/renderer/state/panelFocusScope";
import {
  DOCKABLE_PANEL_TABS,
  usePanelStore,
  type PanelDockTarget,
  type RightPanelTab,
  type ThreadDockFocus,
} from "@/renderer/state/panelStore";
import {
  selectBrowserPanelAvailable,
  useRemoteServersStore,
} from "@/renderer/state/remoteServersStore";
import { ensureProjectMcpServersLoaded } from "@/renderer/state/projectSettings/projectSettingsLoader";
import type { ProjectSettingsSection } from "@/renderer/state/projectSettings/sections";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useUsageScopeStore } from "@/renderer/state/usageScopeStore";
import { isCompactLayoutViewport } from "@/renderer/adaptiveLayout";
import { buildFileEditorContext, resolveWorktreeBranch } from "@/renderer/utils/gitHelpers";
import { closeThreads } from "@/renderer/utils/shellUtils";
import { resolveActivePaneId } from "./currentProject";
import { showTerminalPanel } from "./terminalActions";
import { activateFileEditorContext, isFileEditorContextActive } from "./fileEditorContext";
import { openInMainWindowFromThread } from "./threadWindowActions";

function panelContextMatchesThread(
  projectId: string,
  worktreePath: string | undefined,
  ctxProjectId: string,
  ctxWorktreePath: string | undefined,
): boolean {
  if (ctxProjectId !== projectId) return false;
  if (worktreePath) return ctxWorktreePath === worktreePath;
  return ctxWorktreePath === undefined;
}

/** Clear git, files, file editor, and worktree dev-terminal tabs for this thread's project/worktree. */
export function closePanelsForUnloadedThread(thread: Thread): void {
  const { projectId, worktreePath } = thread;
  const panelStore = usePanelStore.getState();

  if (panelStore.deviceWorkspaceThreadId === thread.id) {
    panelStore.setDeviceWorkspaceThreadId(null);
  }

  if (
    panelStore.gitReviewContext &&
    panelContextMatchesThread(
      projectId,
      worktreePath,
      panelStore.gitReviewContext.projectId,
      panelStore.gitReviewContext.worktreePath,
    )
  ) {
    panelStore.setGitOverlayOpen(false);
    panelStore.setGitReviewContext(null);
  }

  if (
    panelStore.filesPanelContext &&
    panelContextMatchesThread(
      projectId,
      worktreePath,
      panelStore.filesPanelContext.projectId,
      panelStore.filesPanelContext.worktreePath,
    )
  ) {
    panelStore.setFilesPanelContext(null);
  }

  if (panelStore.subAgentPanelContext?.threadId === thread.id) {
    panelStore.setSubAgentPanelContext(null);
  }

  const fileRoot = useFileEditorStore.getState().rootContext;
  if (
    fileRoot &&
    panelContextMatchesThread(projectId, worktreePath, fileRoot.projectId, fileRoot.worktreePath)
  ) {
    useFileEditorStore.getState().clearSession();
  }

  if (worktreePath) {
    const removedTabIds = useDevTerminalStore.getState().removeTabsForWorktree(worktreePath);
    if (removedTabIds.length > 0) {
      void closeThreads(removedTabIds);
    }
  }
}

export function openSettings(): void {
  usePanelStore.getState().openSettings();
}

export function openUsageSettings(): void {
  usePanelStore.getState().openSettingsSection("usage");
}

export function openRemoteAccessSettings(): void {
  usePanelStore.getState().openSettingsSection("remoteAccess");
}

export function openProfileSettings(): void {
  usePanelStore.getState().openSettingsSection("profile");
}

export function openChangelogSettings(): void {
  usePanelStore.getState().openSettingsSection("changelog");
}

export function openWorkspaceSettings(): void {
  usePanelStore.getState().openSettingsSection("workspaces");
}

export function openMcpServersSettings(): void {
  usePanelStore.getState().openSettingsSection("mcpServers");
}

export function openMemorySettings(): void {
  usePanelStore.getState().openSettingsSection("memory");
}

export function openCrewsSettings(crewId?: string, machineId?: string): void {
  usePanelStore
    .getState()
    .openSettingsSection("crews", crewId ? `crews.${crewId}` : undefined, machineId);
}

function openUsagePanelSurface(toggle = true): void {
  const panelStore = usePanelStore.getState();
  if (isCompactLayoutViewport()) {
    panelStore.openMobileUtilityPage("usage");
    return;
  }
  // A docked Usage is not what the right panel is showing, so closing it here
  // would be a no-op the user can see; bring it back instead.
  if (
    toggle &&
    panelStore.usagePanelOpen &&
    panelStore.rightPanelTab === "usage" &&
    !isTabBottomDocked("usage")
  ) {
    closeAllPanels();
    return;
  }
  undockPanelTab("usage");
  panelStore.openUsagePanel();
}

/** Open Usage in its ordinary saved provider order. */
export function openUsagePanel(): void {
  useUsageScopeStore.getState().setPreferredProviderId(null);
  openUsagePanelSurface();
}

/** Open Usage with one provider temporarily promoted, without changing the saved order. */
export function openUsagePanelForProvider(providerId: string, desktopId?: string | null): void {
  const scope = useUsageScopeStore.getState();
  if (desktopId !== undefined) scope.setDesktopId(desktopId);
  scope.setPreferredProviderId(providerId);
  openUsagePanelSurface();
}

/** Reveal a sidebar provider in the saved order, including when Usage is already open. */
export function openUsagePanelAtProvider(providerId: string): void {
  useUsageScopeStore.getState().revealProvider(providerId);
  openUsagePanelSurface(false);
}

/** Open the docked notes panel, or close all right-side panels if it is already active. */
export function openNotesPanel(): void {
  const panelStore = usePanelStore.getState();
  if (isCompactLayoutViewport()) {
    panelStore.openMobileUtilityPage("notes");
    return;
  }
  if (
    panelStore.notesPanelOpen &&
    panelStore.rightPanelTab === "notes" &&
    !isTabBottomDocked("notes")
  ) {
    closeAllPanels();
    return;
  }
  undockPanelTab("notes");
  panelStore.openNotesPanel();
}

/** Open the mobile remote-port forwarding panel, or close it when already active. */
export function openPortsPanel(): void {
  const panelStore = usePanelStore.getState();
  if (isCompactLayoutViewport()) {
    panelStore.openMobileUtilityPage("ports");
    return;
  }
  if (panelStore.portsPanelOpen && panelStore.rightPanelTab === "ports") {
    closeAllPanels();
    return;
  }
  panelStore.openPortsPanel();
}

/**
 * Toggle the docked browser panel: reveal it (switching the right panel to the
 * browser tab) when it's hidden, or hide it when it's already the active right
 * panel. Backs both the `browser.toggle` command and the sidebar Globe button,
 * keeping the two entry points in lockstep.
 */
export function toggleBrowserPanel(): void {
  if (!selectBrowserPanelAvailable(useRemoteServersStore.getState())) return;
  const panelStore = usePanelStore.getState();
  if (isCompactLayoutViewport()) {
    if (panelStore.mobileUtilityPage === "browser") panelStore.closeMobileUtilityPage();
    else panelStore.openMobileUtilityPage("browser");
    return;
  }
  if (panelStore.browserPanelOpen && panelStore.rightPanelTab === "browser") {
    panelStore.setBrowserPanelOpen(false);
  } else {
    undockPanelTab("browser");
    panelStore.setBrowserPanelOpen(true);
    panelStore.setRightPanelTab("browser");
  }
}

export function openProjectSettings(projectId: string, section?: ProjectSettingsSection): void {
  // Settings surfaces must not read a not-yet-loaded projection as "configured
  // empty": make the private settings resident before the overlay paints, for
  // BOTH owner shapes — the loader resolves paired mirror vs managed root in
  // one place instead of a topology branch here.
  void ensureProjectMcpServersLoaded(projectId).catch((error) =>
    toast.danger(friendlyError(error)),
  );
  usePanelStore.getState().openProjectSettings(projectId, section);
}

/**
 * Switch the global docks mode. Moving to the right panel opens the Docks tab
 * right away so the docks do not simply vanish from the composer; moving back
 * closes that tab (its content now lives above the composer again).
 */
export function setThreadDocksPlacement(placement: ThreadDocksPlacement): void {
  useSharedSettings.getState().setThreadDocksPlacement(placement);
  if (placement === "right") {
    usePanelStore.getState().openThreadDocksPanel();
  } else {
    usePanelStore.getState().setThreadDocksPanelOpen(false);
  }
}

/**
 * Composer bubble click: show the Docks tab scrolled to one dock, or hide the
 * panel when the Docks tab is already showing. The bubbles are one group
 * standing in for one panel, so any of them closes it — clicking Plan while
 * Agents is showing hides the panel rather than scrolling within it.
 */
export function toggleThreadDocksPanel(focus: ThreadDockFocus): void {
  const panelStore = usePanelStore.getState();
  if (panelStore.threadDocksPanelOpen && panelStore.rightPanelTab === "docks") {
    closeAllPanels();
    return;
  }
  panelStore.openThreadDocksPanel(focus);
}

export function toggleThreadInfoPanel(
  threadId: string,
  options: { wasFocused?: boolean; wasActive: boolean },
): void {
  const app = useAppStore.getState();
  const focusedId =
    app.view.kind === "thread" ? resolveActivePaneId(app.view.panes, app.focusedPaneId) : null;
  const wasFocused = options.wasFocused ?? focusedId === threadId;
  if (!wasFocused && app.view.kind === "thread" && app.view.panes.includes(threadId)) {
    app.setFocusedPane(threadId);
  }
  if (wasFocused && options.wasActive) {
    closeAllPanels();
    return;
  }
  usePanelStore.setState({
    threadDocksPanelOpen: true,
    rightPanelTab: "docks",
    threadDocksFocus: null,
    threadDocksReturnThreadId: null,
  });
}

/** Close right-panel content. */
export function closeAllPanels(): void {
  // Bottom docks survive this (they are their own surface), but only while
  // there is a bottom row to hold them — drop stale slots first so they cannot
  // pin a panel's open flag from a row that no longer renders.
  if (useSharedSettings.getState().terminalPosition !== "bottom") {
    usePanelStore.getState().clearBottomPanelDocks();
  }
  usePanelStore.getState().closeAllPanels();
}

/** Show one subagent inside the Thread Info slot of the right panel. */
export function showSubAgentPanel(
  threadId: string,
  parentItemId: string,
  projectLocation?: ProjectLocation,
): void {
  const panelStore = usePanelStore.getState();
  const nextContext = {
    threadId,
    parentItemId,
    ...(projectLocation ? { projectLocation } : {}),
  };
  // Compact has no right panel: the same context opens a full page whose
  // Back/Forward history is owned by mobilePageHistory.
  if (isCompactLayoutViewport()) {
    if (panelStore.mobileUtilityPage === "subagent" && panelStore.subAgentPanelContext) {
      panelStore.pushSubAgentPanelContext(nextContext);
    } else {
      panelStore.setSubAgentPanelContext(nextContext);
      panelStore.openMobileUtilityPage("subagent");
    }
    return;
  }
  panelStore.setSubAgentPanelContext(nextContext);
  panelStore.setRightPanelTab("subagent");
}

/** Dismiss every panel that can occupy the right edge — used by the overlay backdrop. */
export function dismissRightOverlay(): void {
  closeAllPanels();
  useDevTerminalStore.getState().closePanel();
}

function applyFilesPanel(
  projectId: string,
  worktreePath: string | undefined,
  options: { toggleCloseIfActive: boolean },
): void {
  const project = useAppStore.getState().projects.find((item) => item.id === projectId);
  if (!project) return;

  const context = buildFileEditorContext(
    project,
    worktreePath,
    worktreePath ? resolveWorktreeBranch(projectId, worktreePath) : undefined,
  );

  const isSameContext = isFileEditorContextActive(context);
  if (!activateFileEditorContext(context)) return;

  const panelStore = usePanelStore.getState();

  if (isCompactLayoutViewport()) {
    panelStore.setFilesPanelContext(context);
    panelStore.setRightPanelTab("files");
    if (panelStore.mobileUtilityPage !== "workspace") {
      panelStore.openMobileUtilityPage("workspace");
    }
    return;
  }

  if (options.toggleCloseIfActive) {
    const filesPanelContext = panelStore.filesPanelContext;
    const rightPanelTab = panelStore.rightPanelTab;
    if (
      isSameContext &&
      filesPanelContext?.projectId === context.projectId &&
      filesPanelContext?.worktreePath === context.worktreePath &&
      rightPanelTab === "files" &&
      // A docked Files renders elsewhere, so `rightPanelTab` saying "files"
      // does not mean the user is looking at it here — toggling would close
      // nothing they can see. Pull it back into this panel instead.
      !isTabBottomDocked("files") &&
      !isRightPanelHiddenForFocus()
    ) {
      closeAllPanels();
      return;
    }
    undockPanelTab("files");
  }

  panelStore.setFilesPanelContext(context);
  panelStore.setRightPanelTab("files");
  revealRightPanelTab("files");
}

export function openFilesPanel(projectId: string, worktreePath?: string): void {
  applyFilesPanel(projectId, worktreePath, { toggleCloseIfActive: true });
}

export function showFilesPanel(projectId: string, worktreePath?: string): void {
  applyFilesPanel(projectId, worktreePath, { toggleCloseIfActive: false });
}

export function openGitReview(
  projectId: string,
  worktreePath?: string,
  originComposerId?: string,
): void {
  if (openInMainWindowFromThread({ kind: "review" })) return;
  const panelStore = usePanelStore.getState();
  if (isCompactLayoutViewport()) {
    showGitReviewPanel(projectId, worktreePath, originComposerId);
    panelStore.openMobileUtilityPage("workspace");
    return;
  }

  const mode = useSharedSettings.getState().gitReviewMode;
  const gitReviewContext = panelStore.gitReviewContext;
  const gitPanelOpen = !!gitReviewContext && panelStore.gitReviewAsPanel;
  const rightPanelTab = panelStore.rightPanelTab;
  const nextContext = {
    projectId,
    ...(worktreePath ? { worktreePath } : {}),
    ...(originComposerId ? { originComposerId } : {}),
  };

  if (mode === "panel") {
    const isSameContext =
      gitPanelOpen &&
      gitReviewContext?.projectId === projectId &&
      gitReviewContext?.worktreePath === worktreePath;

    // See `applyFilesPanel`: a docked Git is not what this panel is showing.
    if (
      isSameContext &&
      rightPanelTab === "git" &&
      !isTabBottomDocked("git") &&
      !isRightPanelHiddenForFocus()
    ) {
      closeAllPanels();
      return;
    }
  }

  panelStore.setGitReviewContext(nextContext);
  if (mode === "panel") {
    undockPanelTab("git");
    panelStore.setGitReviewAsPanel(true);
    panelStore.setRightPanelTab("git");
    revealRightPanelTab("git");
  } else {
    panelStore.setGitReviewAsPanel(false);
    panelStore.setGitOverlayOpen(true);
  }
}

export function showGitReviewPanel(
  projectId: string,
  worktreePath?: string,
  originComposerId?: string,
): void {
  if (openInMainWindowFromThread({ kind: "review" })) return;
  const panelStore = usePanelStore.getState();
  panelStore.setGitReviewContext({
    projectId,
    ...(worktreePath ? { worktreePath } : {}),
    ...(originComposerId ? { originComposerId } : {}),
  });
  panelStore.setGitReviewAsPanel(true);
  panelStore.setGitOverlayOpen(false);
  panelStore.setRightPanelTab("git");
  revealRightPanelTab("git");
}

/** Open Git review as a full page, independent of the desktop panel preference. */
export function showGitReviewPage(
  projectId: string,
  worktreePath?: string,
  originComposerId?: string,
): void {
  if (openInMainWindowFromThread({ kind: "review" })) return;
  const panelStore = usePanelStore.getState();
  if (isCompactLayoutViewport()) {
    showGitReviewPanel(projectId, worktreePath, originComposerId);
    panelStore.openMobileUtilityPage("workspace");
    return;
  }
  panelStore.setGitReviewContext({
    projectId,
    ...(worktreePath ? { worktreePath } : {}),
    ...(originComposerId ? { originComposerId } : {}),
  });
  panelStore.setGitReviewAsPanel(false);
  panelStore.setGitOverlayOpen(true);
}

export function openGitOverlay(): void {
  usePanelStore.getState().setGitOverlayOpen(true);
}

/** Project/worktree scope of the focused thread, falling back to the first project. */
function resolveCurrentThreadScope(): {
  projectId: string;
  worktreePath?: string;
  threadId?: string;
} | null {
  const appState = useAppStore.getState();
  if (appState.view.kind === "thread") {
    const paneId = resolveActivePaneId(appState.view.panes, appState.focusedPaneId);
    const thread = appState.threads.find((item) => item.id === paneId);
    if (thread) {
      return {
        projectId: thread.projectId,
        ...(thread.worktreePath ? { worktreePath: thread.worktreePath } : {}),
        ...(thread.id ? { threadId: thread.id } : {}),
      };
    }
  }
  if (appState.view.kind === "draft" || appState.view.kind === "experiment") {
    return { projectId: appState.view.projectId };
  }
  const firstProject = appState.projects[0];
  return firstProject ? { projectId: firstProject.id } : null;
}

/**
 * Open the given tab's content without stealing the active right-panel tab.
 * The `show*` actions activate the tab they open; a drag-and-drop dock must
 * leave the active tab alone, so the pre-call tab is restored afterwards.
 */
function ensurePanelTabContent(tab: RightPanelTab): void {
  const panelStore = usePanelStore.getState();
  const previousTab = panelStore.rightPanelTab;
  switch (tab) {
    case "usage":
      panelStore.setUsagePanelOpen(true);
      return;
    case "notes":
      panelStore.setNotesPanelOpen(true);
      return;
    case "browser":
      panelStore.setBrowserPanelOpen(true);
      return;
    case "git": {
      if (panelStore.gitReviewContext && !isPanelTabForeign("git")) {
        panelStore.setGitReviewAsPanel(true);
        panelStore.setGitOverlayOpen(false);
        return;
      }
      const scope = resolveCurrentThreadScope();
      if (!scope) return;
      showGitReviewPanel(scope.projectId, scope.worktreePath, scope.threadId);
      usePanelStore.getState().setRightPanelTab(previousTab);
      return;
    }
    case "files": {
      if (panelStore.filesPanelContext && !isPanelTabForeign("files")) return;
      const scope = resolveCurrentThreadScope();
      if (!scope) return;
      showFilesPanel(scope.projectId, scope.worktreePath);
      usePanelStore.getState().setRightPanelTab(previousTab);
      return;
    }
    case "terminal": {
      if (useDevTerminalStore.getState().isOpen && !isPanelTabForeign("terminal")) return;
      const scope = resolveCurrentThreadScope();
      if (!scope) return;
      showTerminalPanel(scope.projectId, scope.worktreePath);
      usePanelStore.getState().setRightPanelTab(previousTab);
      return;
    }
    default:
      return;
  }
}

/** Take a tab out of the right-panel split and any bottom dock slot holding it. */
export function undockPanelTab(tab: RightPanelTab): void {
  const panelStore = usePanelStore.getState();
  if (panelStore.rightPanelSplit?.tab === tab) panelStore.setRightPanelSplit(null);
  panelStore.clearBottomPanelDockTab(tab);
}

/** Apply a drag-and-drop dock of a right-panel tab icon onto a dock zone. */
export function dockPanelTab(tab: RightPanelTab, target: PanelDockTarget): void {
  if (!DOCKABLE_PANEL_TABS.has(tab)) return;
  if (target.zone === "bottom-panel") {
    // The terminal already owns the middle of the bottom row.
    if (tab === "terminal") return;
    const terminalStore = useDevTerminalStore.getState();
    const { left, right } = usePanelStore.getState().bottomPanelDocks;
    // Terminal can sit beside one dock (`left | terminal` or `terminal | right`),
    // but not both. When the opposite slot is free the terminal keeps the
    // remaining space; only close it when the other side is already filled.
    if (terminalStore.isOpen) {
      const oppositeOccupied = target.placement === "left" ? right !== null : left !== null;
      if (oppositeOccupied) terminalStore.closePanel();
    }
    ensurePanelTabContent(tab);
    const panelStore = usePanelStore.getState();
    if (panelStore.rightPanelSplit?.tab === tab) panelStore.setRightPanelSplit(null);
    panelStore.setBottomPanelDock(target.placement, tab);
    return;
  }
  ensurePanelTabContent(tab);
  const panelStore = usePanelStore.getState();
  panelStore.clearBottomPanelDockTab(tab);
  // The active tab cannot split with itself — pulling it back out is enough.
  if (panelStore.rightPanelTab === tab) {
    panelStore.setRightPanelSplit(null);
    return;
  }
  panelStore.setRightPanelSplit({ tab, placement: target.placement });
}

export function closeGitPanel(): void {
  usePanelStore.getState().setGitReviewContext(null);
}
