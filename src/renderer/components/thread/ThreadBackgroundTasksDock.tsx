import { useLayoutEffect, useRef, useState } from "react";
import { Activity, X } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import type { BackgroundTask } from "@/shared/contracts";
import type { ThreadDocksPlacement } from "@/shared/settings";
import { ThreadBackgroundTaskRow } from "./ThreadBackgroundTaskRow";
import {
  backgroundTaskActionKey,
  useThreadBackgroundTasksDockStore,
  type FinishedBackgroundTask,
} from "@/renderer/state/threadBackgroundTasksDockStore";
import {
  useVisibleFinishedThreadBackgroundTasks,
  useVisibleThreadBackgroundTasks,
} from "./useThreadDocksSummary";
import { ThreadDocksPlacementToggle } from "./ThreadDocksPlacementToggle";
import { CountBadge } from "@/renderer/components/common/CountBadge";
import {
  ThreadDockCollapseButton,
  ThreadDockHeader,
  ThreadDockIconButton,
  ThreadDockList,
  ThreadDockOlderRows,
  ThreadDockSection,
  partitionOlderDockRows,
} from "./ThreadDockUI";

export function ThreadBackgroundTasksDock({
  threadId,
  placement,
  showPlacementToggle = false,
  onDismiss,
}: {
  threadId: string;
  placement: ThreadDocksPlacement;
  showPlacementToggle?: boolean;
  /** Lets a host sheet close once the hidden dock has nothing left to show. */
  onDismiss?: () => void;
}) {
  const { t } = useLingui();
  const activeTasks = useVisibleThreadBackgroundTasks(threadId);
  const finishedTasks = useVisibleFinishedThreadBackgroundTasks(
    placement === "right" ? threadId : null,
  );
  const collapsed = useThreadBackgroundTasksDockStore((s) => s.collapsed);
  const setCollapsed = useThreadBackgroundTasksDockStore((s) => s.setCollapsed);
  const dismiss = useThreadBackgroundTasksDockStore((s) => s.dismiss);
  const removeFinished = useThreadBackgroundTasksDockStore((s) => s.removeFinished);
  const clearFinished = useThreadBackgroundTasksDockStore((s) => s.clearFinished);

  const hasActive = activeTasks.length > 0;
  const [idleExpandedThreadId, setIdleExpandedThreadId] = useState<string | null>(null);
  if (idleExpandedThreadId !== null && (idleExpandedThreadId !== threadId || hasActive)) {
    setIdleExpandedThreadId(null);
  }
  const idleExpanded = idleExpandedThreadId === threadId;
  const prevActiveStateRef = useRef({ threadId, hasActive });
  useLayoutEffect(() => {
    const prev = prevActiveStateRef.current;
    prevActiveStateRef.current = { threadId, hasActive };
    if (
      placement === "right" &&
      prev.threadId === threadId &&
      !prev.hasActive &&
      hasActive &&
      collapsed
    ) {
      setCollapsed(false);
    }
  }, [collapsed, hasActive, placement, setCollapsed, threadId]);

  if (activeTasks.length === 0 && finishedTasks.length === 0) return null;

  const {
    inlineItems: inlineFinishedTasks,
    hiddenItems: hiddenFinishedTasks,
    disclosureVariant,
  } = partitionOlderDockRows(hasActive, finishedTasks);

  const isIdleRightCard = placement === "right" && !hasActive;
  const canCollapse = isIdleRightCard || activeTasks.length + finishedTasks.length > 1;
  const isCollapsed = canCollapse && (isIdleRightCard ? !idleExpanded : collapsed);
  const toggleCollapsed = () => {
    if (isIdleRightCard) {
      setIdleExpandedThreadId((current) => (current === threadId ? null : threadId));
    } else {
      setCollapsed(!isCollapsed);
    }
  };
  const headerCount = hasActive ? activeTasks.length : finishedTasks.length;

  const closeButton = (
    <ThreadDockIconButton
      label={t`Close background tasks`}
      tooltip={hasActive ? t`Hide tasks; they keep running` : t`Dismiss finished tasks`}
      onPress={() => {
        if (hasActive) {
          dismiss(threadId, activeTasks, finishedTasks);
        } else {
          setIdleExpandedThreadId(null);
          clearFinished(threadId);
        }
        onDismiss?.();
      }}
    >
      <X className="size-3.5" />
    </ThreadDockIconButton>
  );
  const collapseButton = canCollapse ? (
    <ThreadDockCollapseButton
      collapsed={isCollapsed}
      label={isCollapsed ? t`Expand background tasks` : t`Collapse background tasks`}
      onPress={toggleCollapsed}
    />
  ) : null;

  const renderActiveRow = (task: BackgroundTask) => {
    const actionKey = task.stopAction
      ? backgroundTaskActionKey(task.stopAction)
      : task.outputAction
        ? backgroundTaskActionKey(task.outputAction)
        : "";
    return (
      <ThreadBackgroundTaskRow
        key={JSON.stringify([threadId, task.taskId, task.startedAt ?? null, actionKey])}
        threadId={threadId}
        task={task}
        placement={placement}
      />
    );
  };

  const renderFinishedRow = (item: FinishedBackgroundTask) => (
    <ThreadBackgroundTaskRow
      key={`${threadId}:${item.id}`}
      threadId={threadId}
      task={item}
      placement={placement}
      finished={{
        id: item.id,
        finishedAt: item.finishedAt,
        status: item.status,
      }}
      onRemove={() => removeFinished(threadId, item.id)}
    />
  );

  return (
    <ThreadDockSection
      placement={placement}
      collapsed={isCollapsed}
      ariaLabel={t`Background tasks`}
      className={
        placement === "composer"
          ? "[&>div>ul]:max-h-[min(18rem,calc(45dvh-3rem))]"
          : !isCollapsed
            ? "[&>div>ul]:max-h-[min(30rem,60vh)] [&>div>ul]:overflow-y-auto"
            : ""
      }
    >
      <ThreadDockHeader
        icon={Activity}
        title={t`Background tasks`}
        {...(placement === "right" && canCollapse
          ? { collapse: { collapsed: isCollapsed, onToggle: toggleCollapsed } }
          : {})}
        {...(placement === "composer" ? { countLabel: <span>{headerCount}</span> } : {})}
        actions={
          placement === "right" ? (
            <>
              {closeButton}
              {collapseButton}
            </>
          ) : (
            <>
              {showPlacementToggle ? <ThreadDocksPlacementToggle placement="composer" /> : null}
              {collapseButton}
              {closeButton}
            </>
          )
        }
      >
        {placement === "right" ? <CountBadge className="ml-auto">{headerCount}</CountBadge> : null}
      </ThreadDockHeader>
      {!isCollapsed ? (
        <ThreadDockList placement={placement} collapsed={false} gap="px">
          {hasActive
            ? activeTasks.map(renderActiveRow)
            : inlineFinishedTasks.map(renderFinishedRow)}
          {hiddenFinishedTasks.length > 0 ? (
            <li className="list-none pt-1">
              <ThreadDockOlderRows
                key={`${threadId}:${disclosureVariant}`}
                variant={disclosureVariant}
                unit="task"
                count={hiddenFinishedTasks.length}
              >
                {hiddenFinishedTasks.map(renderFinishedRow)}
              </ThreadDockOlderRows>
            </li>
          ) : null}
        </ThreadDockList>
      ) : hasActive ? (
        <ThreadDockList placement={placement} collapsed gap="px">
          {activeTasks.slice(-1).map(renderActiveRow)}
        </ThreadDockList>
      ) : null}
    </ThreadDockSection>
  );
}
