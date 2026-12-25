import { Activity } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import type { BackgroundTask } from "@/shared/contracts";
import {
  BACKGROUND_TASK_CATEGORY_ICONS,
  BACKGROUND_TASK_CATEGORY_LABELS,
  backgroundTaskCategory,
} from "./backgroundTaskPresentation";
import { TaskElapsed } from "./TaskElapsed";
import { ThreadToolPreviewCard, ThreadToolPreviewNote } from "./ThreadToolPreviewCard";
import { useThreadBackgroundTasks } from "./useThreadDocksSummary";

const MAX_PREVIEW_TASKS = 8;

/** Read-only list of a thread's running tasks, for a tooltip that cannot hold controls. */
export function ThreadBackgroundTasksPreview({ threadId }: { threadId: string }) {
  const { t } = useLingui();
  const tasks = useThreadBackgroundTasks(threadId);
  const count = tasks.length;
  const hidden = count - MAX_PREVIEW_TASKS;
  return (
    <ThreadToolPreviewCard icon={Activity} title={t`Running background tasks: ${count}`}>
      <ul className="-mx-3 mt-2 space-y-2.5 border-t border-[var(--hairline)] px-3 pt-2.5 pb-0.5">
        {tasks.slice(0, MAX_PREVIEW_TASKS).map((task) => (
          <TaskItem key={JSON.stringify([task.taskId, task.startedAt ?? null])} task={task} />
        ))}
      </ul>
      {hidden > 0 ? <ThreadToolPreviewNote>{t`+${hidden} more`}</ThreadToolPreviewNote> : null}
    </ThreadToolPreviewCard>
  );
}

function TaskItem({ task }: { task: BackgroundTask }) {
  const { t } = useLingui();
  const category = backgroundTaskCategory(task);
  const CategoryIcon = BACKGROUND_TASK_CATEGORY_ICONS[category];
  const description = task.description.trim();
  const command = task.command?.trim();
  const label = description || command || t`Background task`;
  const labelIsCommand = label === command;
  const progress = task.progress?.trim();
  const showProgress = progress && progress !== label && progress !== command;
  return (
    <li className="flex min-w-0 items-start gap-1.5 text-[11px] leading-4">
      <CategoryIcon className="mt-px size-3.5 shrink-0 text-muted" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p
          className={`line-clamp-2 break-words text-foreground/90 ${labelIsCommand ? "font-mono" : ""}`}
        >
          {label}
        </p>
        {command && !labelIsCommand ? (
          <p className="truncate font-mono text-muted">{command}</p>
        ) : null}
        <p className="flex min-w-0 gap-1 text-muted">
          <span className="shrink-0">{t(BACKGROUND_TASK_CATEGORY_LABELS[category])}</span>
          {task.startedAt !== undefined ? (
            <>
              <span aria-hidden="true">·</span>
              <TaskElapsed startedAt={task.startedAt} className="" />
            </>
          ) : null}
          {showProgress ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="truncate">{progress}</span>
            </>
          ) : null}
        </p>
      </div>
    </li>
  );
}
