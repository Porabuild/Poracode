import { useSideChatPanelStore } from "@/renderer/components/thread/SideChat/sideChatPanelStore";
import { useDevTerminalStore } from "@/renderer/state/devTerminalStore";
import { useBottomDockedTabs } from "@/renderer/state/panelDockSelectors";
import { useForeignPanelContent } from "@/renderer/state/panelFocusScope";
import { usePanelStore, type RightPanelTab } from "@/renderer/state/panelStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useAppStore } from "@/renderer/state/appStore";
import { useThreadDocksPanelAvailable } from "@/renderer/components/thread/useThreadDocksSummary";
import { useThreadArtifacts } from "@/renderer/components/thread/threadArtifacts";
import { useThreadGalleryCollection } from "@/renderer/components/thread/useThreadGalleryImages";
import { useThreadVideos } from "@/renderer/components/thread/threadVideos";
import { getThreadMap } from "@/renderer/state/useThread";
import { useFocusedThreadId } from "@/renderer/hooks/uiSelectors";

/**
 * Whether the dev terminal panel is currently shown to the user. An explicitly
 * opened terminal shows regardless of the focused thread — the user asked for
 * it. Once the follow lock re-scopes it (setPanelScope clears the marker),
 * visibility depends on matching the focused thread's scope.
 */
export function useBottomTerminalVisible(): boolean {
  const devTerminalOpen = useDevTerminalStore((s) => s.isOpen);
  const globalTerminal = useDevTerminalStore((s) => s.source === "global");
  const devTerminalExplicitlyOpened = useDevTerminalStore((s) => s.explicitlyOpened);
  const rightPanelFollowsThread = usePanelStore((s) => s.rightPanelFollowsThread);
  const currentThreadId = useFocusedThreadId();
  const currentThreadScope = useAppStore((state) => {
    if (currentThreadId === null) return null;
    const thread = getThreadMap(state.threads).get(currentThreadId);
    return thread ? `${thread.projectId}\0${thread.worktreePath ?? ""}` : null;
  });
  const activeTerminalScopeHasTabs = useDevTerminalStore((state) => {
    if (currentThreadScope === null) return false;
    const activeScope = `${state.activeProjectId ?? ""}\0${state.activeWorktreePath ?? ""}`;
    return (
      activeScope === currentThreadScope &&
      state.tabs.some(
        (tab) =>
          tab.projectId === state.activeProjectId &&
          (tab.worktreePath ?? null) === state.activeWorktreePath,
      )
    );
  });

  return (
    devTerminalOpen &&
    (globalTerminal ||
      !rightPanelFollowsThread ||
      devTerminalExplicitlyOpened ||
      (currentThreadId !== null && activeTerminalScopeHasTabs))
  );
}

export function usePanelVisibility() {
  const devTerminalOpen = useDevTerminalStore((s) => s.isOpen);
  const gitReviewContext = usePanelStore((s) => s.gitReviewContext);
  const gitReviewAsPanel = usePanelStore((s) => s.gitReviewAsPanel);
  const filesPanelContext = usePanelStore((s) => s.filesPanelContext);
  const subAgentPanelContext = usePanelStore((s) => s.subAgentPanelContext);
  const subAgentPanelOpen = usePanelStore((s) => s.subAgentPanelOpen);
  const browserPanelOpen = usePanelStore((s) => s.browserPanelOpen);
  const usagePanelOpen = usePanelStore((s) => s.usagePanelOpen);
  const notesPanelOpen = usePanelStore((s) => s.notesPanelOpen);
  const devicesPanelOpen = usePanelStore(
    (s) => s.deviceWorkspaceThreadId !== null && !s.deviceWorkspaceDetached,
  );
  const portsPanelOpen = usePanelStore((s) => s.portsPanelOpen);
  const sideChatOpen = usePanelStore((s) => s.sideChatPanelOpen);
  const bottomDocks = useBottomDockedTabs();
  const terminalPosition = useSharedSettings((s) => s.terminalPosition);
  const currentThreadId = useFocusedThreadId();
  const sideChatScoped = useSideChatPanelStore((s) => s.entry?.source.id === currentThreadId);
  const sideChatPanelOpen = sideChatOpen && sideChatScoped;
  const bottomTerminalOpen = useBottomTerminalVisible();
  const informationalDocksPanelOpen = useThreadDocksPanelAvailable();
  const threadDocksPanelOpen = usePanelStore((s) => s.threadDocksPanelOpen);
  const gallery = useThreadGalleryCollection(currentThreadId ?? undefined, {
    requestPending: false,
  });
  const videos = useThreadVideos(currentThreadId ?? undefined);
  const artifacts = useThreadArtifacts(currentThreadId ?? undefined);
  const hasMediaOrArtifacts =
    gallery.images.length +
      gallery.pendingRemoteRefs.length +
      gallery.pendingRemotePaths.length +
      videos.length +
      artifacts.length >
    0;
  const docksPanelOpen =
    informationalDocksPanelOpen || (threadDocksPanelOpen && hasMediaOrArtifacts);

  const isTerminalRight = terminalPosition === "right";
  const foreign = useForeignPanelContent();
  const gitPanelOpen = !!gitReviewContext && gitReviewAsPanel && !foreign.git;
  const filesPanelOpen = filesPanelContext !== null && !foreign.files;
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
  const scopedSubAgentPanelOpen =
    subAgentPanelOpen && subAgentPanelContext !== null && subAgentInCurrentThread;

  // Docked panels keep the bottom row open on their own, so a dropped Usage or
  // Git stays on screen after the terminal is closed.
  const hasBottomDocks = bottomDocks.left !== null || bottomDocks.right !== null;
  const rightPanelOpen = isTerminalRight
    ? !foreign.hidden &&
      ((devTerminalOpen && !foreign.terminal) ||
        gitPanelOpen ||
        filesPanelOpen ||
        docksPanelOpen ||
        scopedSubAgentPanelOpen ||
        sideChatPanelOpen ||
        browserPanelOpen ||
        usagePanelOpen ||
        notesPanelOpen ||
        devicesPanelOpen ||
        portsPanelOpen)
    : bottomTerminalOpen || hasBottomDocks;
  // A bottom-docked tab must not keep the right aside open on its own — it is
  // already rendered in the bottom row.
  const isDocked = (tab: RightPanelTab) => bottomDocks.left === tab || bottomDocks.right === tab;
  const sideGitPanelOpen =
    !isTerminalRight &&
    !foreign.hidden &&
    ((gitPanelOpen && !isDocked("git")) ||
      (filesPanelOpen && !isDocked("files")) ||
      docksPanelOpen ||
      scopedSubAgentPanelOpen ||
      sideChatPanelOpen ||
      (browserPanelOpen && !isDocked("browser")) ||
      (usagePanelOpen && !isDocked("usage")) ||
      (notesPanelOpen && !isDocked("notes")) ||
      devicesPanelOpen ||
      portsPanelOpen);
  const sidePanelOpen = isTerminalRight ? rightPanelOpen : sideGitPanelOpen;

  return { rightPanelOpen, gitPanelOpen: sideGitPanelOpen, sidePanelOpen };
}
