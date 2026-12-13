import { Activity, X } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import type { ThreadDocksPlacement } from "@/shared/settings";
import { ThreadBackgroundTaskRow } from "./ThreadBackgroundTaskRow";
import { backgroundTaskActionKey } from "./useThreadBackgroundTaskOutput";
import { useThreadBackgroundTasksDockStore } from "@/renderer/state/threadBackgroundTasksDockStore";
import { useVisibleThreadBackgroundTasks } from "./useThreadDocksSummary";
import { ThreadDocksPlacementToggle } from "./ThreadDocksPlacementToggle";
import {
  ThreadDockCollapseButton,
  ThreadDockCountBadge,
  ThreadDockHeader,
  ThreadDockIconButton,
  ThreadDockList,
  ThreadDockSection,
} from "./ThreadDockUI";

/**
 * Existing compact dock for commands, watchers and detached jobs. Providers
 * can advertise timing, progress and independent Stop through the shared task
 * contract. Sub-agent runs are not listed here;
 * they have their own dock. Collapsed, it keeps the header count and the
 * newest task, mirroring how the collapsed Plan keeps its in-progress steps.
 */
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
  const tasks = useVisibleThreadBackgroundTasks(threadId);
  const collapsed = useThreadBackgroundTasksDockStore((s) => s.collapsed);
  const setCollapsed = useThreadBackgroundTasksDockStore((s) => s.setCollapsed);
  const dismiss = useThreadBackgroundTasksDockStore((s) => s.dismiss);
  if (tasks.length === 0) return null;

  const shown = collapsed ? tasks.slice(-1) : tasks;
  const closeButton = (
    <ThreadDockIconButton
      label={t`Close background tasks`}
      tooltip={t`Hide tasks; they keep running`}
      onPress={() => {
        dismiss(threadId, tasks);
        onDismiss?.();
      }}
    >
      <X className="size-3.5" />
    </ThreadDockIconButton>
  );
  const collapseButton =
    tasks.length > 1 ? (
      <ThreadDockCollapseButton
        collapsed={collapsed}
        label={collapsed ? t`Expand background tasks` : t`Collapse background tasks`}
        onPress={() => setCollapsed(!collapsed)}
      />
    ) : null;

  return (
    <ThreadDockSection
      placement={placement}
      collapsed={collapsed}
      ariaLabel={t`Background tasks`}
      className={
        placement === "composer"
          ? "[&>div>ul]:max-h-[min(18rem,calc(45dvh-3rem))]"
          : !collapsed
            ? "[&>div>ul]:max-h-[min(30rem,60vh)] [&>div>ul]:overflow-y-auto"
            : ""
      }
    >
      <ThreadDockHeader
        icon={Activity}
        title={t`Background tasks`}
        {...(placement === "right" && tasks.length > 1
          ? { collapse: { collapsed, onToggle: () => setCollapsed(!collapsed) } }
          : {})}
        {...(placement === "composer" ? { countLabel: <span>{tasks.length}</span> } : {})}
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
        {placement === "right" ? <ThreadDockCountBadge>{tasks.length}</ThreadDockCountBadge> : null}
      </ThreadDockHeader>
      <ThreadDockList placement={placement} collapsed={collapsed} gap="px">
        {shown.map((task) => {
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
        })}
      </ThreadDockList>
    </ThreadDockSection>
  );
}
