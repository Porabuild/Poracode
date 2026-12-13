import { useAppStore } from "@/renderer/state/appStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useProject, useThread } from "@/renderer/state/useThread";
import { useHostAgentStatuses } from "@/renderer/hooks/useHostAgentStatuses";
import {
  resolveThreadContextUsageSummary,
  type ThreadContextUsageSummary,
} from "./threadContextUsage";
import {
  selectActiveSubAgentParentItemIds,
  selectTerminalSubAgentParentItemIds,
  selectTerminalSubAgentParentItemsInView,
} from "@/renderer/state/subAgentSelectors";
import { useThreadHistoryIndexEntry } from "@/renderer/state/threadHistoryIndex";
import { useThreadSubAgentDockStore } from "@/renderer/state/threadSubAgentDockStore";
import {
  threadGoalDockFingerprint,
  useThreadGoalDockStore,
  type ThreadGoalDockDismissal,
} from "@/renderer/state/threadGoalDockStore";
import { useThreadTodoDockStore } from "@/renderer/state/threadTodoDockStore";
import {
  backgroundTasksKey,
  useThreadBackgroundTasksDockStore,
} from "@/renderer/state/threadBackgroundTasksDockStore";
import type { AppStoreState } from "@/renderer/state/slices/shared";
import type { AgentStatus, BackgroundTask, Thread } from "@/shared/contracts";
import { useFocusedThreadId } from "@/renderer/hooks/uiSelectors";
import {
  selectThreadGoalDockItem,
  selectThreadGoalDockState,
  type ThreadGoalDockState,
} from "./threadGoalState";
import { selectThreadTodoDockState, type ThreadTodoDockState } from "./threadTodoState";

const EMPTY_TASKS: readonly BackgroundTask[] = Object.freeze([]) as readonly BackgroundTask[];

export interface ThreadDocksSummary {
  goal: ThreadGoalDockState | null;
  plan: ThreadTodoDockState | null;
  /** Visible (non-dismissed) agent dock rows: running plus settled Older rows. */
  agentCount: number;
  /** Visible (non-dismissed) still-running agent rows — composer placement stays active-only. */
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
  const activeAgentCount = visibleAgentCount(activeIds);
  // The right-panel Agents dock keeps settled runs under its "Older"
  // disclosure, so its count covers active plus terminal rows; composer
  // consumers use activeAgentCount to stay live-only.
  const agentCount = activeAgentCount + visibleAgentCount(terminalIds);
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
  const isReturnTarget = usePanelStore(
    (s) => currentThreadId !== null && s.threadDocksReturnThreadId === currentThreadId,
  );
  const hasReturnTarget = usePanelStore((state) => state.threadDocksReturnThreadId !== null);
  const retiredTodoSourceItemId = useThreadTodoDockStore((state) =>
    currentThreadId ? state.byThreadId[currentThreadId]?.retiredSourceItemId : undefined,
  );
  const dismissedGoal = useThreadGoalDockStore((state) =>
    currentThreadId ? state.dismissedByThread[currentThreadId] : undefined,
  );
  const dismissedAgentIds = useThreadSubAgentDockStore((state) =>
    currentThreadId ? state.dismissedByThread[currentThreadId] : undefined,
  );
  const dismissedBackgroundTasksKey = useThreadBackgroundTasksDockStore((state) =>
    currentThreadId ? state.dismissedTasksKeyByThread[currentThreadId] : undefined,
  );
  return useAppStore((state) =>
    currentThreadId !== null && threadDocksPanelOpen
      ? isReturnTarget ||
        (!hasReturnTarget && state.threads.some((thread) => thread.id === currentThreadId)) ||
        selectThreadHasDockContent(
          state,
          currentThreadId,
          retiredTodoSourceItemId,
          dismissedAgentIds,
          dismissedGoal,
          dismissedBackgroundTasksKey,
        )
      : false,
  );
}
