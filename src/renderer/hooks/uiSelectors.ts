import { useShallow } from "zustand/shallow";
import { parseDraftProjectId } from "@/shared/paneId";
import type {
  AgentStatus,
  Project,
  ProjectLocation,
  PromptSegment,
  Thread,
} from "@/shared/contracts";
import { resolveActivePaneId } from "@/renderer/actions/currentProject";
import {
  useHostAgentStatuses,
  useHostAgentsDetecting,
} from "@/renderer/hooks/useHostAgentStatuses";
import { useAppStore } from "@/renderer/state/appStore";
import { getThreadMap } from "@/renderer/state/useThread";
import { hasPendingThreadInput } from "@/renderer/state/pendingThreadInput";
import { createArrayKeyedMap } from "@/renderer/state/derivations";
import type { PendingLaunchProviderSwitch } from "@/renderer/state/slices/launchSlice";
import { isDraftContentNonEmpty } from "@/renderer/state/slices/types";
import { isTerminalTabInScope, useDevTerminalStore } from "@/renderer/state/devTerminalStore";
import { useIsRightPanelHiddenForFocus } from "@/renderer/state/panelFocusScope";
import { usePanelStore, type RightPanelTab } from "@/renderer/state/panelStore";
import { resolveHostFileAccess } from "@/renderer/state/hostFileAccess";
import { remoteOwner } from "@/renderer/state/remoteProjection";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import {
  selectActiveNativeSubAgentThreadIds,
  selectThreadHasActiveNativeSubAgent,
} from "@/renderer/state/subAgentSelectors";
import {
  useThreadHasLiveWorkflow,
  useThreadLiveWorkflowStore,
} from "@/renderer/state/threadLiveWorkflowStore";

const EMPTY_STRINGS: string[] = [];
const EMPTY_THREADS: Thread[] = [];

function selectCurrentProjectId(s: ReturnType<typeof useAppStore.getState>) {
  const v = s.view;
  if (v.kind === "draft" || v.kind === "experiment") return v.projectId;
  if (v.kind === "thread") {
    const firstPaneId = v.panes[0];
    if (!firstPaneId) return undefined;
    const draftProjectId = parseDraftProjectId(firstPaneId);
    if (draftProjectId) return draftProjectId;
    return getThreadMap(s.threads).get(firstPaneId)?.projectId;
  }
  return undefined;
}

export function useThreadHasBackgroundActivity(threadId: string): boolean {
  const hasActiveNativeSubAgent = useAppStore((s) =>
    selectThreadHasActiveNativeSubAgent(s, threadId),
  );
  const hasLiveWorkflow = useThreadHasLiveWorkflow(threadId);
  return hasActiveNativeSubAgent || hasLiveWorkflow;
}

/**
 * Whether a thread's foreground turn has closed while the provider still holds
 * it open for background work. The provider's own hold is authoritative: a
 * `working` status after the turn closed with tasks still listed, or known
 * live native-agent/workflow activity. Task `kind` is iconography only, so an
 * idle thread with a lingering task is not "waiting". Attention, errors and
 * inactive threads are never masked.
 */
export function selectThreadIsWaitingForBackground(
  state: Pick<
    ReturnType<typeof useAppStore.getState>,
    "runtimeOpenTurnByThread" | "runtimeBackgroundTasksByThread"
  >,
  thread: Pick<Thread, "id" | "status" | "attention"> | undefined,
  hasBackgroundActivity: boolean,
  inputPending = false,
): boolean {
  if (inputPending) return false;
  if (!thread || state.runtimeOpenTurnByThread[thread.id] !== false) return false;
  if (thread.attention === "needs_approval" || thread.attention === "needs_reply") return false;
  if (thread.attention === "error") return false;
  const { status } = thread;
  if (status === "working" && (state.runtimeBackgroundTasksByThread[thread.id]?.length ?? 0) > 0) {
    return true;
  }
  return (
    hasBackgroundActivity && (status === "working" || status === "idle" || status === "finished")
  );
}

export function useThreadIsWaitingForBackground(threadId: string): boolean {
  const hasBackgroundActivity = useThreadHasBackgroundActivity(threadId);
  return useAppStore((s) => {
    if (s.runtimeOpenTurnByThread[threadId] !== false) return false;
    return selectThreadIsWaitingForBackground(
      s,
      getThreadMap(s.threads).get(threadId),
      hasBackgroundActivity,
      hasPendingThreadInput(threadId),
    );
  });
}

export function useActiveNativeSubAgentThreadIds(threads: readonly Thread[]): readonly string[] {
  return useAppStore((state) => selectActiveNativeSubAgentThreadIds(state, threads));
}

/** Threads with live background activity (live workflow OR active native sub-agent), as a set. */
export function useLiveBackgroundThreadIds(threads: readonly Thread[]): ReadonlySet<string> {
  const liveWorkflowThreadIds = useThreadLiveWorkflowStore((s) => s.liveThreadIds);
  const activeNativeSubAgentThreadIds = useActiveNativeSubAgentThreadIds(threads);
  return activeNativeSubAgentThreadIds.length === 0
    ? liveWorkflowThreadIds
    : new Set([...liveWorkflowThreadIds, ...activeNativeSubAgentThreadIds]);
}

export function useCurrentProjectId(): string | undefined {
  return useAppStore(selectCurrentProjectId);
}

/** The focused pane's thread id, or null when the view is not a thread view. */
export function selectFocusedThreadId(s: ReturnType<typeof useAppStore.getState>): string | null {
  if (s.view.kind !== "thread") return null;
  return resolveActivePaneId(s.view.panes, s.focusedPaneId);
}

export function useFocusedThreadId(): string | null {
  return useAppStore(selectFocusedThreadId);
}

/** Visible pane ids used by the sidebar's pinned Done rows. */
export function useCurrentThreadIds(): string[] {
  return useAppStore(useShallow((s) => (s.view.kind === "thread" ? s.view.panes : EMPTY_STRINGS)));
}

export function useCurrentThreadIdsCount(): number {
  return useAppStore((s) => (s.view.kind === "thread" ? s.view.panes.length : 0));
}

export function useIsCurrentProjectDraft(projectId: string): boolean {
  return useAppStore((s) => {
    const v = s.view;
    if (v.kind === "draft") return v.projectId === projectId;
    if (v.kind !== "thread" || v.panes.length > 0) return false;
    return selectCurrentProjectId(s) === projectId;
  });
}

export function useCurrentWorktreePath(): string | undefined {
  return useAppStore((s) => {
    const v = s.view;
    if (v.kind !== "thread") return undefined;
    const threadMap = getThreadMap(s.threads);
    for (const threadId of v.panes) {
      const thread = threadMap.get(threadId);
      if (thread?.worktreePath) return thread.worktreePath;
    }
    return undefined;
  });
}

/**
 * Narrow per-entity boolean selectors.
 *
 * These return primitives so list items only re-render when their own
 * flag flips. Compare to broad "return-full-panel-state" selectors where
 * every row re-renders on any panel state change.
 */

function isTerminalEclipsedOnRight(
  terminalPosition: "right" | "bottom",
  rightPanelTab: string,
): boolean {
  return terminalPosition === "right" && rightPanelTab !== "terminal";
}

export function isGitPanelEclipsed(
  terminalPosition: "right" | "bottom",
  rightPanelTab: string,
): boolean {
  if (terminalPosition === "right") return rightPanelTab !== "git";
  // Bottom-terminal layout: the side slot has no terminal tab, so any other
  // tab value coerces to git (mirrors ProjectAuxiliaryPanel's activeTab).
  return (
    rightPanelTab === "files" ||
    rightPanelTab === "browser" ||
    rightPanelTab === "usage" ||
    rightPanelTab === "notes" ||
    rightPanelTab === "subagent"
  );
}

/**
 * Whether a panel tab is painted right now — as the right panel's active
 * layer, as the split section stacked with it, or in a bottom dock slot.
 * Docking never touches `rightPanelTab`, so the active-layer rules below are
 * not enough on their own (mirrors `UnifiedRightPanel`'s `isTabOnScreen`).
 * Bottom docks only render while the terminal owns the bottom edge.
 */
function isPanelTabOnScreen(
  panel: ReturnType<typeof usePanelStore.getState>,
  terminalPosition: "right" | "bottom",
  tab: RightPanelTab,
  sidePanelHidden: boolean,
): boolean {
  if (!sidePanelHidden && panel.rightPanelSplit?.tab === tab) return true;
  if (
    terminalPosition === "bottom" &&
    (panel.bottomPanelDocks.left === tab || panel.bottomPanelDocks.right === tab)
  ) {
    return true;
  }
  if (sidePanelHidden && !(tab === "terminal" && terminalPosition === "bottom")) return false;
  if (tab === "terminal") return !isTerminalEclipsedOnRight(terminalPosition, panel.rightPanelTab);
  if (tab === "git") return !isGitPanelEclipsed(terminalPosition, panel.rightPanelTab);
  return panel.rightPanelTab === tab;
}

/** Primitive subscription so a sidebar row re-renders only when its own tab's visibility flips. */
function usePanelTabOnScreen(tab: RightPanelTab): boolean {
  const terminalPosition = useSharedSettings((s) => s.terminalPosition);
  const hidden = useIsRightPanelHiddenForFocus();
  return usePanelStore((s) => isPanelTabOnScreen(s, terminalPosition, tab, hidden));
}

export function useIsProjectTerminalActive(projectId: string): boolean {
  const onScreen = usePanelTabOnScreen("terminal");
  return useDevTerminalStore((s) => {
    if (
      s.source !== "project" ||
      !s.isOpen ||
      s.activeProjectId !== projectId ||
      s.activeWorktreePath
    )
      return false;
    return onScreen;
  });
}

export function useIsProjectTerminalOpen(projectId: string): boolean {
  return useDevTerminalStore((s) =>
    s.tabs.some((t) => t.projectId === projectId && !t.worktreePath),
  );
}

export function useIsWorktreeTerminalActive(worktreePath: string | null | undefined): boolean {
  const onScreen = usePanelTabOnScreen("terminal");
  return useDevTerminalStore((s) => {
    if (
      s.source !== "project" ||
      !worktreePath ||
      !s.isOpen ||
      s.activeWorktreePath !== worktreePath
    )
      return false;
    return onScreen;
  });
}

export function useIsWorktreeTerminalOpen(worktreePath: string | null | undefined): boolean {
  return useDevTerminalStore((s) => {
    if (!worktreePath) return false;
    return s.tabs.some((t) => t.worktreePath === worktreePath);
  });
}

export function useIsProjectTerminalBusy(projectId: string): boolean {
  return useDevTerminalStore((s) =>
    s.tabs.some(
      (t) =>
        t.projectId === projectId &&
        !t.worktreePath &&
        (s.streamingTabs[t.id] || (t.splitId ? s.streamingTabs[t.splitId] : false)),
    ),
  );
}

export function useIsWorktreeTerminalBusy(worktreePath: string | null | undefined): boolean {
  return useDevTerminalStore((s) => {
    if (!worktreePath) return false;
    return s.tabs.some(
      (t) =>
        t.worktreePath === worktreePath &&
        (s.streamingTabs[t.id] || (t.splitId ? s.streamingTabs[t.splitId] : false)),
    );
  });
}

export function useRunningProjectActionIds(
  projectId: string,
  worktreePath?: string,
): readonly string[] {
  return useDevTerminalStore(
    useShallow((state) =>
      state.tabs
        .filter(
          (tab) =>
            isTerminalTabInScope(tab, projectId, worktreePath) &&
            tab.runActionId &&
            state.runningTabs[tab.id],
        )
        .map((tab) => tab.runActionId!),
    ),
  );
}

export function useIsProjectGitPanelActive(projectId: string): boolean {
  const onScreen = usePanelTabOnScreen("git");
  return usePanelStore((s) => {
    const ctx = s.gitReviewContext;
    if (!ctx || !s.gitReviewAsPanel || !onScreen) return false;
    return ctx.projectId === projectId && !ctx.worktreePath;
  });
}

export function useIsWorktreeGitPanelActive(worktreePath: string | null | undefined): boolean {
  const onScreen = usePanelTabOnScreen("git");
  return usePanelStore((s) => {
    if (!worktreePath) return false;
    const ctx = s.gitReviewContext;
    if (!ctx || !s.gitReviewAsPanel || !onScreen) return false;
    return ctx.worktreePath === worktreePath;
  });
}

export function useIsProjectFilesPanelActive(projectId: string): boolean {
  const onScreen = usePanelTabOnScreen("files");
  return usePanelStore((s) => {
    if (!onScreen) return false;
    const ctx = s.filesPanelContext;
    return ctx?.projectId === projectId && !ctx.worktreePath;
  });
}

export function useIsWorktreeFilesPanelActive(worktreePath: string | null | undefined): boolean {
  const onScreen = usePanelTabOnScreen("files");
  return usePanelStore((s) => {
    if (!worktreePath || !onScreen) return false;
    return s.filesPanelContext?.worktreePath === worktreePath;
  });
}

/**
 * The agent statuses a thread's pane offers for "Continue in another provider":
 * the statuses of the host that owns the thread (its own, or a paired host's)
 * for the project's environment, filtered to installed. The sidebar's
 * continue-in gate reads the same hook, so an enabled menu entry always
 * matches what the pane's dialog can actually offer.
 */
export function useThreadAgentStatuses(input: {
  remoteServerId: string | undefined;
  projectLocation: ProjectLocation | undefined;
}): AgentStatus[] {
  return useHostAgentStatuses(input.remoteServerId, input.projectLocation, {
    installedOnly: true,
  });
}

/** Agent statuses scoped to the project's execution environment (windows vs wsl). */
export function useProjectAgentStatuses(
  projectLocation: ProjectLocation | undefined,
): AgentStatus[] {
  return useHostAgentStatuses(undefined, projectLocation);
}

export function useDraftEnvironment(project: Project | undefined): {
  agentStatuses: AgentStatus[];
  isDetectingAgents: boolean;
  pickFiles?: () => Promise<string[] | null>;
  importFiles?: (files: readonly File[]) => Promise<string[]>;
} {
  const remoteServerId = remoteOwner(project)?.desktopId;
  // The managed host's draft lists every agent so an uninstalled one can be
  // offered for install; a paired host's agents can only be used, not installed
  // from here, so its draft lists installed agents.
  const agentStatuses = useHostAgentStatuses(remoteServerId, project?.location, {
    installedOnly: remoteServerId !== undefined,
  });
  const isDetectingAgents = useHostAgentsDetecting(remoteServerId, project?.location);
  const fileAccess = resolveHostFileAccess(project);

  return {
    agentStatuses,
    isDetectingAgents,
    // Files picked or pasted into a draft land where the owning host can read
    // them (see `resolveHostFileAccess`); a host on this machine needs nothing.
    ...(fileAccess.pickFiles ? { pickFiles: fileAccess.pickFiles } : {}),
    ...(fileAccess.importFiles ? { importFiles: fileAccess.importFiles } : {}),
  };
}

const getProjectNonArchivedThreads = createArrayKeyedMap<Thread, string, Thread[]>((threads) => {
  const byProject = new Map<string, Thread[]>();
  for (const thread of threads) {
    if (thread.archived) continue;
    const list = byProject.get(thread.projectId);
    if (list) list.push(thread);
    else byProject.set(thread.projectId, [thread]);
  }
  return byProject;
});

/** Non-archived threads for a given project, ordered as in the store. */
export function useProjectThreads(projectId: string | undefined): Thread[] {
  return useAppStore(
    useShallow((s) =>
      projectId
        ? (getProjectNonArchivedThreads(s.threads, projectId) ?? EMPTY_THREADS)
        : EMPTY_THREADS,
    ),
  );
}

/** Non-archived, non-done threads for a given project (the "active" set). */
export function useActiveProjectThreads(projectId: string | undefined): Thread[] {
  return useAppStore(
    useShallow((s) =>
      projectId
        ? (getProjectNonArchivedThreads(s.threads, projectId)?.filter(
            (t) => t.status !== "inactive" || !t.done,
          ) ?? EMPTY_THREADS)
        : EMPTY_THREADS,
    ),
  );
}

/**
 * Whether a given thread id is currently open in any pane — with an optimistic
 * override while an `openThread` switch is in flight. When `pendingActiveThreadId`
 * is set, the clicked thread highlights immediately and the previous primary pane
 * (panes[0]) de-highlights, while any secondary split panes keep their highlight
 * ("pending replaces panes[0]"). This lets the sidebar acknowledge a click a frame
 * before the heavy pane remount commits. Returns a primitive (Object.is-stable).
 */
export function useIsCurrentThread(threadId: string): boolean {
  return useAppStore((s) => {
    const pending = s.pendingActiveThreadId;
    if (pending !== null) {
      if (threadId === pending) return true;
      return s.view.kind === "thread" && s.view.panes.indexOf(threadId, 1) !== -1;
    }
    return s.view.kind === "thread" && s.view.panes.includes(threadId);
  });
}

/**
 * Group-id → display name lookups, cached per threads-array identity.
 * Object.is-stable string return lets the selector skip re-renders when name unchanged.
 */
const getGroupName = createArrayKeyedMap<Thread, string, string>((threads) => {
  const map = new Map<string, string>();
  for (const t of threads) {
    if (t.groupId && !map.has(t.groupId)) {
      map.set(t.groupId, t.groupName ?? t.title ?? "Group");
    }
  }
  return map;
});

/** Display name of the active group in thread view, or undefined. Primitive return — stable under Object.is. */
export function useActiveGroupName(): string | undefined {
  return useAppStore((s) => {
    const v = s.view;
    if (v.kind !== "thread" || !v.activeGroupId) return undefined;
    return getGroupName(s.threads, v.activeGroupId) ?? "Group";
  });
}

/** Pending launch prompt/segments for a thread, if any. */
export function useThreadPendingLaunch(threadId: string): {
  prompt: string | undefined;
  segments: PromptSegment[] | undefined;
  userMessageItemId: string | undefined;
  providerSwitch: PendingLaunchProviderSwitch | undefined;
  mentionHandoff: boolean;
  automaticPrompt: boolean;
} {
  return useAppStore(
    useShallow((s) => ({
      prompt: s.pendingThreadLaunches[threadId],
      segments: s.pendingLaunchSegments[threadId],
      userMessageItemId: s.pendingLaunchUserMessageItemIds[threadId],
      providerSwitch: s.pendingLaunchProviderSwitches[threadId],
      mentionHandoff: s.pendingLaunchMentionHandoffs[threadId] === true,
      automaticPrompt: s.pendingLaunchAutomaticPrompts[threadId] === true,
    })),
  );
}

/** Whether a persisted draft exists for this project. */
export function useHasDraft(projectId: string): boolean {
  return useAppStore((s) => projectId in s.draftContents);
}

/** Whether an already-launched thread has unsent composer content saved for it. */
export function useThreadHasDraft(threadId: string): boolean {
  return useAppStore((s) => {
    const draft = s.threadDraftContents[threadId];
    return !!draft && isDraftContentNonEmpty(draft);
  });
}
