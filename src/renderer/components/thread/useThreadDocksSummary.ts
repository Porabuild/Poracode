import { useAppStore } from "@/renderer/state/appStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useProject, useThread } from "@/renderer/state/useThread";
import { useHostAgentStatuses } from "@/renderer/hooks/useHostAgentStatuses";
import {
  resolveThreadContextUsageSummary,
  type ThreadContextUsageSummary,
} from "./threadContextUsage";
import { getRuntimeItemPayload } from "@/renderer/state/slices/runtimeEventSlice";
import { useShallow } from "zustand/shallow";
import {
  selectActiveSubAgentParentItemIds,
  selectTerminalSubAgentParentItemIds,
  selectTerminalSubAgentParentItemsInView,
} from "@/renderer/state/subAgentSelectors";
import { useThreadHistoryIndexEntry } from "@/renderer/state/threadHistoryIndex";
import { useThreadSubAgentDockStore } from "@/renderer/state/threadSubAgentDockStore";
import { useWorkflowRunStore } from "@/renderer/state/workflowRunStore";
import {
  threadGoalDockFingerprint,
  useThreadGoalDockStore,
  type ThreadGoalDockDismissal,
} from "@/renderer/state/threadGoalDockStore";
import { useThreadTodoDockStore } from "@/renderer/state/threadTodoDockStore";
import {
  backgroundTasksKey,
  finishedTasksKey,
  useThreadBackgroundTasksDockStore,
  type FinishedBackgroundTask,
} from "@/renderer/state/threadBackgroundTasksDockStore";
import type { AppStoreState } from "@/renderer/state/slices/shared";
import {
  isWorkflowRunLive,
  type AgentStatus,
  type BackgroundTask,
  type Thread,
  type ToolCallPayload,
} from "@/shared/contracts";
import { isWorkflowTool } from "@/shared/toolCallClassification";
import { deriveWorkflowRegistration } from "@/shared/toolPresentationAdapters";
import { useFocusedThreadId } from "@/renderer/hooks/uiSelectors";
import {
  selectThreadGoalDockItem,
  selectThreadGoalDockState,
  type ThreadGoalDockState,
} from "./threadGoalState";
import { selectThreadTodoDockState, type ThreadTodoDockState } from "./threadTodoState";

const EMPTY_TASKS: readonly BackgroundTask[] = Object.freeze([]);
const EMPTY_FINISHED_TASKS: readonly FinishedBackgroundTask[] = Object.freeze([]);
const EMPTY_IDS: readonly string[] = Object.freeze([]);

interface VisibleWorkflowStatus {
  manifestWorkflowIds: readonly string[];
  settledWithoutManifestCount: number;
}

interface VisibleWorkflowCacheEntry {
  activeIds: readonly string[];
  structuralVersion: number;
  dismissed: Readonly<Record<string, true>> | undefined;
  result: VisibleWorkflowStatus;
}

const EMPTY_WORKFLOW_STATUS: VisibleWorkflowStatus = Object.freeze({
  manifestWorkflowIds: EMPTY_IDS,
  settledWithoutManifestCount: 0,
});
const visibleWorkflowCache = new Map<string, VisibleWorkflowCacheEntry>();

function selectVisibleWorkflowStatus(
  state: AppStoreState,
  threadId: string,
  activeIds: readonly string[],
  dismissed: Readonly<Record<string, true>> | undefined,
): VisibleWorkflowStatus {
  if (activeIds.length === 0) return EMPTY_WORKFLOW_STATUS;
  const structuralVersion = state.runtimeStructuralVersionByThread?.[threadId] ?? 0;
  const cached = visibleWorkflowCache.get(threadId);
  if (
    cached &&
    cached.activeIds === activeIds &&
    cached.structuralVersion === structuralVersion &&
    cached.dismissed === dismissed
  ) {
    return cached.result;
  }

  const itemsById = state.runtimeItemsByIdByThread[threadId];
  let ids: string[] | null = null;
  let settledWithoutManifestCount = 0;
  for (const id of activeIds) {
    if (dismissed?.[id]) continue;
    const item = itemsById?.[id];
    const payload = item ? getRuntimeItemPayload<ToolCallPayload>(item, "tool_call") : undefined;
    if (!payload || !isWorkflowTool(payload)) continue;
    if (
      item?.state === "completed" &&
      payload.status !== "running" &&
      !deriveWorkflowRegistration(payload)
    ) {
      settledWithoutManifestCount += 1;
    } else {
      (ids ??= []).push(id);
    }
  }
  const result =
    ids === null && settledWithoutManifestCount === 0
      ? EMPTY_WORKFLOW_STATUS
      : { manifestWorkflowIds: ids ?? EMPTY_IDS, settledWithoutManifestCount };
  if (visibleWorkflowCache.size > 64) visibleWorkflowCache.clear();
  visibleWorkflowCache.set(threadId, { activeIds, structuralVersion, dismissed, result });
  return result;
}

export interface ThreadDocksSummary {
  goal: ThreadGoalDockState | null;
  plan: ThreadTodoDockState | null;
  /** Visible (non-dismissed) agent dock rows: running plus settled rows. */
  agentCount: number;
  /**
   * Visible (non-dismissed) still-running agent rows — composer strip and
   * composer bubbles stay active-only.
   */
  activeAgentCount: number;
  backgroundTaskCount: number;
}

/**
 * Whether the thread currently has anything an informational dock would show.
 * Store-level (non-hook) so panel-visibility hooks can call it inside their
 * own selectors. Dismissed plan, goal, and agent rows are all excluded.
 */
export function selectThreadHasDockContent(
  state: AppStoreState,
  threadId: string,
  retiredTodoSourceItemId: string | undefined,
  dismissedAgentIds: Readonly<Record<string, true>> | undefined,
  dismissedGoal: ThreadGoalDockDismissal | undefined,
  dismissedBackgroundTasksKey: string | undefined,
  hasFinishedBackgroundTasks = false,
): boolean {
  if (selectVisibleThreadTodoDockState(state, threadId, retiredTodoSourceItemId) !== null) {
    return true;
  }
  if (selectVisibleThreadGoalDockState(state, threadId, dismissedGoal) !== null) return true;
  if (
    selectActiveSubAgentParentItemIds(state, threadId).some((id) => !dismissedAgentIds?.[id]) ||
    selectTerminalSubAgentParentItemIds(state, threadId).some((id) => !dismissedAgentIds?.[id])
  ) {
    return true;
  }
  if (hasFinishedBackgroundTasks) return true;
  const backgroundTasks = state.runtimeBackgroundTasksByThread[threadId] ?? [];
  return (
    backgroundTasks.length > 0 &&
    backgroundTasksKey(backgroundTasks) !== dismissedBackgroundTasksKey
  );
}

export function selectVisibleThreadGoalDockState(
  state: AppStoreState,
  threadId: string,
  dismissedGoal: ThreadGoalDockDismissal | undefined,
): ThreadGoalDockState | null {
  const item = selectThreadGoalDockItem(state, threadId);
  return item !== null &&
    item.id === dismissedGoal?.sourceItemId &&
    threadGoalDockFingerprint(item) === dismissedGoal.fingerprint
    ? null
    : selectThreadGoalDockState(state, threadId);
}

/** Plan dock state for a thread unless the user dismissed that plan. */
export function selectVisibleThreadTodoDockState(
  state: AppStoreState,
  threadId: string,
  retiredSourceItemId: string | undefined,
): ThreadTodoDockState | null {
  const plan = selectThreadTodoDockState(state, threadId);
  return plan !== null && plan.sourceItemId !== retiredSourceItemId ? plan : null;
}

export function useVisibleThreadGoalDockState(threadId: string): ThreadGoalDockState | null {
  const dismissedGoal = useThreadGoalDockStore((s) => s.dismissedByThread[threadId]);
  return useAppStore((s) => selectVisibleThreadGoalDockState(s, threadId, dismissedGoal));
}

/** Live provider-reported background tasks for a thread (empty when none). */
export function useThreadBackgroundTasks(threadId: string): readonly BackgroundTask[] {
  return useAppStore((s) => s.runtimeBackgroundTasksByThread[threadId] ?? EMPTY_TASKS);
}

/** Live background tasks unless the user dismissed this exact reported set. */
export function useVisibleThreadBackgroundTasks(threadId: string): readonly BackgroundTask[] {
  const tasks = useThreadBackgroundTasks(threadId);
  const dismissedKey = useThreadBackgroundTasksDockStore(
    (s) => s.dismissedTasksKeyByThread[threadId],
  );
  return tasks.length > 0 && backgroundTasksKey(tasks) !== dismissedKey ? tasks : EMPTY_TASKS;
}

type FinishedTasksVisibility = "none" | "visible" | "unlessActiveDismissed";

function selectFinishedTasksVisibility(
  state: ReturnType<typeof useThreadBackgroundTasksDockStore.getState>,
  threadId: string | null,
): FinishedTasksVisibility {
  if (!threadId) return "none";
  const finished = state.finishedByThread[threadId];
  if (!finished || finished.length === 0) return "none";
  const dismissedFinishedKey = state.dismissedFinishedKeyByThread[threadId];
  return dismissedFinishedKey !== undefined && finishedTasksKey(finished) === dismissedFinishedKey
    ? "unlessActiveDismissed"
    : "visible";
}

function activeDismissalMatchesLiveTasks(
  tasks: readonly BackgroundTask[] | undefined,
  dismissedTasksKey: string | undefined,
): boolean {
  return (
    tasks !== undefined &&
    tasks.length > 0 &&
    dismissedTasksKey !== undefined &&
    backgroundTasksKey(tasks) === dismissedTasksKey
  );
}

/** Finished background tasks unless hidden alongside an actively dismissed live dock. */
export function useVisibleFinishedThreadBackgroundTasks(
  threadId: string | null,
): readonly FinishedBackgroundTask[] {
  const finishedTasks = useThreadBackgroundTasksDockStore((s) =>
    threadId ? (s.finishedByThread[threadId] ?? EMPTY_FINISHED_TASKS) : EMPTY_FINISHED_TASKS,
  );
  const dismissedTasksKey = useThreadBackgroundTasksDockStore((s) =>
    threadId ? s.dismissedTasksKeyByThread[threadId] : undefined,
  );
  const dismissedFinishedKey = useThreadBackgroundTasksDockStore((s) =>
    threadId ? s.dismissedFinishedKeyByThread[threadId] : undefined,
  );
  const activeDismissalActive = useAppStore((s) => {
    if (!threadId || dismissedTasksKey === undefined || dismissedFinishedKey === undefined) {
      return false;
    }
    return activeDismissalMatchesLiveTasks(
      s.runtimeBackgroundTasksByThread[threadId],
      dismissedTasksKey,
    );
  });
  if (finishedTasks.length === 0) return EMPTY_FINISHED_TASKS;
  if (activeDismissalActive && finishedTasksKey(finishedTasks) === dismissedFinishedKey) {
    return EMPTY_FINISHED_TASKS;
  }
  return finishedTasks;
}

/** Primitive boolean availability of the right-panel background tasks section. */
export function useHasVisibleBackgroundTasks(threadId: string): boolean {
  const dismissedTasksKey = useThreadBackgroundTasksDockStore(
    (s) => s.dismissedTasksKeyByThread[threadId],
  );
  const finishedVisibility = useThreadBackgroundTasksDockStore((s) =>
    selectFinishedTasksVisibility(s, threadId),
  );
  return useAppStore((s) => {
    const tasks = s.runtimeBackgroundTasksByThread[threadId];
    const hasVisibleActive =
      tasks !== undefined &&
      tasks.length > 0 &&
      (dismissedTasksKey === undefined || backgroundTasksKey(tasks) !== dismissedTasksKey);
    if (hasVisibleActive) return true;
    if (finishedVisibility === "visible") return true;
    if (finishedVisibility === "unlessActiveDismissed") {
      return !activeDismissalMatchesLiveTasks(tasks, dismissedTasksKey);
    }
    return false;
  });
}

/** Compact per-dock facts for the composer bubbles. */
export function useThreadDocksSummary(
  threadId: string,
  goal: ThreadGoalDockState | null,
  plan: ThreadTodoDockState | null,
): ThreadDocksSummary {
  const activeIds = useAppStore((s) => selectActiveSubAgentParentItemIds(s, threadId));
  const historyIndexEntry = useThreadHistoryIndexEntry(threadId);
  const terminalSelection = useAppStore((s) =>
    selectTerminalSubAgentParentItemsInView(
      threadId,
      s.runtimeItemIdsByThread[threadId],
      s.runtimeItemsByIdByThread[threadId],
      s.runtimeStructuralVersionByThread?.[threadId] ?? 0,
      historyIndexEntry,
    ),
  );
  const terminalIds = terminalSelection.itemIds;
  const dismissed = useThreadSubAgentDockStore((s) => s.dismissedByThread[threadId]);
  const visibleAgentCount = (ids: readonly string[]) =>
    dismissed ? ids.filter((id) => !dismissed[id]).length : ids.length;
  const visibleActiveCount = visibleAgentCount(activeIds);
  // A Workflow tool call finishes on the parent SDK stream at launch while its
  // manifest keeps updating on disk, and ActiveSubAgentRow keeps the row for
  // 1.5s after completion (or never auto-dismisses when the right panel stays
  // closed). Drop settled workflows from activeAgentCount immediately so the
  // composer bubble and relaunch guard stay strictly active-only.
  const manifestWorkflowIds = useAppStore(
    useShallow(
      (s) => selectVisibleWorkflowStatus(s, threadId, activeIds, dismissed).manifestWorkflowIds,
    ),
  );
  const settledWithoutManifestCount = useAppStore(
    (s) =>
      selectVisibleWorkflowStatus(s, threadId, activeIds, dismissed).settledWithoutManifestCount,
  );
  const finishedWorkflowCount = useWorkflowRunStore((s) => {
    if (manifestWorkflowIds.length === 0) return 0;
    let count = 0;
    for (const id of manifestWorkflowIds) {
      const run = s.byItemId[id]?.run;
      if (run && !isWorkflowRunLive(run)) count += 1;
    }
    return count;
  });
  const activeAgentCount = Math.max(
    0,
    visibleActiveCount - settledWithoutManifestCount - finishedWorkflowCount,
  );
  // The right-panel Agents dock shows settled runs (up to 4 inline when idle,
  // with overflow or active-time runs under its collapsed disclosure), so its
  // count covers active plus terminal rows; composer consumers use
  // activeAgentCount to stay live-only.
  const agentCount = visibleActiveCount + visibleAgentCount(terminalIds);
  const backgroundTaskCount = useVisibleThreadBackgroundTasks(threadId).length;
  return { goal, plan, agentCount, activeAgentCount, backgroundTaskCount };
}

/** Plan dock state for a thread unless the user dismissed that plan. */
export function useVisibleThreadTodoDockState(threadId: string): ThreadTodoDockState | null {
  const retired = useThreadTodoDockStore((s) => s.byThreadId[threadId]?.retiredSourceItemId);
  return useAppStore((s) => selectVisibleThreadTodoDockState(s, threadId, retired));
}

/** Thread, host agent status, and resolved context usage summary without git subscriptions. */
export function useThreadContextSummary(threadId: string): {
  thread: Thread | undefined;
  agentStatus: AgentStatus | undefined;
  summary: ThreadContextUsageSummary | undefined;
} {
  const thread = useThread(threadId);
  const project = useProject(thread?.projectId);
  const hostAgentStatuses = useHostAgentStatuses(
    thread?.remoteServerId ?? project?.remoteServerId,
    project?.location,
  );
  const reportedUsage = useAppStore((state) => state.runtimeContextByThread[threadId]);
  if (!thread) return { thread: undefined, agentStatus: undefined, summary: undefined };
  const agentStatus = hostAgentStatuses.find((status) => status.kind === thread.agentKind);
  const summary = resolveThreadContextUsageSummary({
    thread,
    agentStatus,
    reportedUsage,
  });
  return { thread, agentStatus, summary };
}

/**
 * Whether the focused thread can show Thread Info, including an empty page
 * reached with Back. Panel visibility and the auxiliary panel must agree on
 * this so completing the last task cannot discard the return destination.
 * Image availability is handled separately because the panel's explicit open
 * state, rather than the existence of gallery content, owns dismissal.
 */
export function useThreadDocksPanelAvailable(): boolean {
  const currentThreadId = useFocusedThreadId();
  const threadDocksPanelOpen = usePanelStore((s) => s.threadDocksPanelOpen);
  const activePanelThreadId = currentThreadId && threadDocksPanelOpen ? currentThreadId : null;
  const isReturnTarget = usePanelStore(
    (s) => activePanelThreadId !== null && s.threadDocksReturnThreadId === activePanelThreadId,
  );
  const hasReturnTarget = usePanelStore((state) => state.threadDocksReturnThreadId !== null);
  const retiredTodoSourceItemId = useThreadTodoDockStore((state) =>
    activePanelThreadId ? state.byThreadId[activePanelThreadId]?.retiredSourceItemId : undefined,
  );
  const dismissedGoal = useThreadGoalDockStore((state) =>
    activePanelThreadId ? state.dismissedByThread[activePanelThreadId] : undefined,
  );
  const dismissedAgentIds = useThreadSubAgentDockStore((state) =>
    activePanelThreadId ? state.dismissedByThread[activePanelThreadId] : undefined,
  );
  const dismissedBackgroundTasksKey = useThreadBackgroundTasksDockStore((state) =>
    activePanelThreadId ? state.dismissedTasksKeyByThread[activePanelThreadId] : undefined,
  );
  const finishedBackgroundTasksVisibility = useThreadBackgroundTasksDockStore((state) =>
    selectFinishedTasksVisibility(state, activePanelThreadId),
  );
  return useAppStore((state) => {
    if (!activePanelThreadId) return false;
    if (
      isReturnTarget ||
      (!hasReturnTarget && state.threads.some((thread) => thread.id === activePanelThreadId))
    ) {
      return true;
    }
    const hasVisibleFinishedBackgroundTasks =
      finishedBackgroundTasksVisibility === "visible" ||
      (finishedBackgroundTasksVisibility === "unlessActiveDismissed" &&
        !activeDismissalMatchesLiveTasks(
          state.runtimeBackgroundTasksByThread[activePanelThreadId],
          dismissedBackgroundTasksKey,
        ));
    return selectThreadHasDockContent(
      state,
      activePanelThreadId,
      retiredTodoSourceItemId,
      dismissedAgentIds,
      dismissedGoal,
      dismissedBackgroundTasksKey,
      hasVisibleFinishedBackgroundTasks,
    );
  });
}
