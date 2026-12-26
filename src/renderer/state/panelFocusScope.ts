import { useEffect, useSyncExternalStore } from "react";
import { useShallow } from "zustand/shallow";
import { isHomeProjectId } from "@/shared/homeScope";
import { isDraftPaneId } from "@/shared/paneId";
import {
  resolveActivePaneId,
  selectCurrentProjectIdForView,
} from "@/renderer/actions/currentProject";
import { useSideChatPanelStore } from "@/renderer/components/thread/SideChat/sideChatPanelStore";
import { useAppStore } from "./appStore";
import { useDevTerminalStore } from "./devTerminalStore";
import { usePanelStore, type ScopedPanelTab } from "./panelStore";
import { useSharedSettings } from "./sharedSettingsStore";

type AppState = ReturnType<typeof useAppStore.getState>;

/** What the main view is focused on, as far as the right panel is concerned. */
interface PanelFocus {
  key: string;
  isDraft: boolean;
  /** Null for drafts and pages: thread-bound tabs have nothing to show there. */
  threadId: string | null;
  projectId: string | undefined;
  /** The follow lock re-scopes Files, Git and Terminal to this thread itself. */
  followable: boolean;
}

function selectPanelFocus(state: AppState): PanelFocus {
  const { view } = state;
  const projectId = selectCurrentProjectIdForView(state);
  if (view.kind !== "thread") {
    const isDraft = view.kind === "draft";
    const key = isDraft
      ? `draft:${state.draftVisit}:${projectId}`
      : `${view.kind}:${projectId ?? ""}`;
    return { key, isDraft, threadId: null, projectId, followable: false };
  }
  const paneId = resolveActivePaneId(view.panes, state.focusedPaneId);
  const isDraft = isDraftPaneId(paneId);
  return {
    key: paneId,
    isDraft,
    threadId: isDraft ? null : paneId,
    projectId,
    followable: !isDraft && !isHomeProjectId(projectId),
  };
}

export function selectPanelFocusKey(state: AppState): string {
  return selectPanelFocus(state).key;
}

export interface ForeignPanelContent {
  files: boolean;
  git: boolean;
  terminal: boolean;
  /** The selected tab belongs to another thread, so the whole panel stays hidden. */
  hidden: boolean;
}

type TerminalScope = Pick<
  ReturnType<typeof useDevTerminalStore.getState>,
  "isOpen" | "source" | "activeProjectId" | "activeWorktreePath"
>;

const NOTHING_FOREIGN: ForeignPanelContent = {
  files: false,
  git: false,
  terminal: false,
  hidden: false,
};

function resolveForeignPanelContent(
  focus: PanelFocus,
  panel: ReturnType<typeof usePanelStore.getState>,
  terminal: TerminalScope,
  sideChatThreadId: string | undefined,
  terminalPosition: "right" | "bottom",
): ForeignPanelContent {
  // With the terminal at the bottom, the side panel shows Git for its tab value.
  const isBottom = terminalPosition === "bottom";
  const tab = isBottom && panel.rightPanelTab === "terminal" ? "git" : panel.rightPanelTab;
  const docks = panel.bottomPanelDocks;
  const docked = isBottom && (docks.left === tab || docks.right === tab);
  // A background tab can keep the panel open after the selected Git review closes.
  const emptyDraftGit =
    focus.isDraft && tab === "git" && (!panel.gitReviewContext || !panel.gitReviewAsPanel);
  if (!panel.rightPanelFollowsThread) {
    return emptyDraftGit && !docked ? { ...NOTHING_FOREIGN, hidden: true } : NOTHING_FOREIGN;
  }
  const revealed = panel.rightPanelRevealed;
  const isForeignScope = (
    scopedTab: ScopedPanelTab,
    projectId: string | null,
    worktreePath: string | null | undefined,
  ) =>
    !focus.followable &&
    !(revealed?.focusKey === focus.key && revealed.tabs.includes(scopedTab)) &&
    ((scopedTab === "git" && focus.isDraft) || projectId !== focus.projectId || !!worktreePath);
  const files =
    panel.filesPanelContext !== null &&
    isForeignScope(
      "files",
      panel.filesPanelContext.projectId,
      panel.filesPanelContext.worktreePath,
    );
  const git =
    panel.gitReviewContext !== null &&
    panel.gitReviewAsPanel &&
    isForeignScope("git", panel.gitReviewContext.projectId, panel.gitReviewContext.worktreePath);
  const terminalForeign =
    terminal.isOpen &&
    terminal.source === "project" &&
    isForeignScope("terminal", terminal.activeProjectId, terminal.activeWorktreePath);

  if (docked) {
    return { files, git, terminal: terminalForeign, hidden: false };
  }
  let hidden = false;
  if (tab === "files") hidden = files;
  else if (tab === "git") hidden = git || emptyDraftGit;
  else if (tab === "terminal") hidden = terminalForeign;
  else if (tab === "docks") hidden = panel.threadDocksPanelOpen && focus.threadId === null;
  else if (focus.threadId === null || !panel.threadDocksPanelOpen) {
    // An open Thread info still has content for the focused thread to fall back to.
    if (tab === "subagent") {
      hidden =
        panel.subAgentPanelOpen &&
        panel.subAgentPanelContext !== null &&
        panel.subAgentPanelContext.threadId !== focus.threadId;
    } else if (tab === "sideChat") {
      hidden =
        panel.sideChatPanelOpen &&
        sideChatThreadId !== undefined &&
        sideChatThreadId !== focus.threadId;
    }
  }
  return { files, git, terminal: terminalForeign, hidden };
}

/**
 * Right-panel content left over from another thread that the focused view
 * cannot replace. While the panel follows the thread, drafts, pages and Home
 * threads hide it instead of showing stale content; its state is kept, so it
 * returns with the thread. Explicit opens win until the focus changes.
 */
export function useForeignPanelContent(): ForeignPanelContent {
  const focus = useAppStore(useShallow(selectPanelFocus));
  const terminalPosition = useSharedSettings((s) => s.terminalPosition);
  const sideChatThreadId = useSideChatPanelStore((s) => s.entry?.source.id);
  const terminal = useDevTerminalStore(
    useShallow((s): TerminalScope => ({
      isOpen: s.isOpen,
      source: s.source,
      activeProjectId: s.activeProjectId,
      activeWorktreePath: s.activeWorktreePath,
    })),
  );
  return usePanelStore(
    useShallow((s) =>
      resolveForeignPanelContent(focus, s, terminal, sideChatThreadId, terminalPosition),
    ),
  );
}

function readForeignPanelContent(): ForeignPanelContent {
  return resolveForeignPanelContent(
    selectPanelFocus(useAppStore.getState()),
    usePanelStore.getState(),
    useDevTerminalStore.getState(),
    useSideChatPanelStore.getState().entry?.source.id,
    useSharedSettings.getState().terminalPosition,
  );
}

export function isRightPanelHiddenForFocus(): boolean {
  return readForeignPanelContent().hidden;
}

function subscribeToHiddenInputs(listener: () => void): () => void {
  const unsubscribes = [
    useAppStore.subscribe(listener),
    usePanelStore.subscribe(listener),
    useDevTerminalStore.subscribe(listener),
    useSideChatPanelStore.subscribe(listener),
    useSharedSettings.subscribe(listener),
  ];
  return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
}

/** Boolean subscription for rows and buttons, which must not re-render on every focus change. */
export function useIsRightPanelHiddenForFocus(): boolean {
  return useSyncExternalStore(subscribeToHiddenInputs, isRightPanelHiddenForFocus);
}

/** Record an explicit open so the focused view shows that tab whatever its scope. */
export function revealRightPanelTab(tab: ScopedPanelTab): void {
  const panel = usePanelStore.getState();
  const focusKey = selectPanelFocusKey(useAppStore.getState());
  const previous = panel.rightPanelRevealed;
  const tabs = previous?.focusKey === focusKey ? previous.tabs : [];
  if (!tabs.includes(tab)) panel.setRightPanelRevealed({ focusKey, tabs: [...tabs, tab] });
  // A bottom terminal has its own row and must not bring the side panel back.
  if (tab === "terminal" && useSharedSettings.getState().terminalPosition === "bottom") return;
  // Openers that leave the tab alone would otherwise stay behind another thread's tab.
  if (isRightPanelHiddenForFocus()) panel.setRightPanelTab(tab);
}

export function isPanelTabForeign(tab: ScopedPanelTab): boolean {
  return readForeignPanelContent()[tab];
}

/** A reveal lasts for one visit: returning to the same draft hides stale tabs again. */
export function useResetPanelRevealOnFocusChange(): void {
  const focusKey = useAppStore(selectPanelFocusKey);
  useEffect(() => {
    const { rightPanelRevealed, setRightPanelRevealed } = usePanelStore.getState();
    if (rightPanelRevealed && rightPanelRevealed.focusKey !== focusKey) setRightPanelRevealed(null);
  }, [focusKey]);
}
