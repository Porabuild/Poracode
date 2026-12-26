import { Button } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { EmptyState } from "@/renderer/components/common/EmptyState";
import type { ScheduledTaskRun, ScheduleRunInboxQuery } from "@/shared/contracts";
import { useAutomationFormat } from "../hooks/useAutomationFormat";
import { isShellRun, runPreview } from "../model/scheduleRunStatus";
import { RunStatusIcon } from "./RunStatusIcon";

/**
 * Opening an unread result marks it read, which drops it from the unread query.
 * Keep the open result in place so the row does not vanish under the pointer.
 */
export function withOpenRun(
  runs: readonly ScheduledTaskRun[],
  open: ScheduledTaskRun | null,
): ScheduledTaskRun[] {
  if (!open || runs.some((run) => run.id === open.id)) return [...runs];
  return [...runs, open].sort((left, right) => right.startedAt.localeCompare(left.startedAt));
}

export function ResultsList(props: {
  /** Null while the first page loads. */
  runs: ScheduledTaskRun[] | null;
  filter: ScheduleRunInboxQuery["filter"];
  hasQuery: boolean;
  selectedId: string | null;
  automationName: (scheduleId: string) => string;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  onOpen: (run: ScheduledTaskRun) => void;
}) {
  const { t } = useLingui();
  const compact = useCompactLayout();
  const format = useAutomationFormat();
  if (props.runs === null)
    return (
      <div className="flex justify-center py-10 text-muted">
        <PixelLoader size="md" aria-label={t`Loading results`} />
      </div>
    );

  return (
    <div className="space-y-0.5">
      {props.runs.map((run) => {
        const unread = run.result?.unread === true;
        const selected = run.id === props.selectedId;
        const name = props.automationName(run.scheduleId);
        return (
          <button
            key={run.id}
            type="button"
            aria-label={t`View result for ${name}`}
            aria-current={selected ? "true" : undefined}
            onClick={() => props.onOpen(run)}
            className={`flex w-full items-start rounded-3xl text-left outline-none transition-colors focus-visible:focus-ring ${
              compact ? "gap-2.5 px-2.5 py-2" : "gap-2 px-2 py-1.5"
            } ${selected ? "bg-[var(--row-active)]" : "hover:bg-[var(--row-hover)]"}`}
          >
            <span className={compact ? "mt-1" : "mt-0.5"}>
              <RunStatusIcon status={run.status} />
            </span>
            <span className="min-w-0 flex-1 space-y-0.5">
              <span className="flex items-center gap-2">
                <span
                  className={`min-w-0 flex-1 truncate text-foreground ${
                    compact ? "text-sm" : "text-xs"
                  } ${unread ? "font-semibold" : "font-medium"}`}
                >
                  {name}
                </span>
                {unread ? (
                  <span
                    role="img"
                    aria-label={t`Unread`}
                    className="size-1.5 shrink-0 rounded-full bg-accent"
                  />
                ) : null}
              </span>
              <span
                className={`line-clamp-2 ${compact ? "text-xs" : "text-[11px]"} ${
                  run.status === "failed" ? "text-danger" : "text-foreground/80"
                }`}
              >
                {runPreview(run) ??
                  (isShellRun(run) ? (
                    <Trans>The command printed nothing.</Trans>
                  ) : (
                    <Trans>No summary was provided.</Trans>
                  ))}
              </span>
              <span className={`block truncate text-muted ${compact ? "text-xs" : "text-[10px]"}`}>
                {format.dateTime(run.startedAt)}
              </span>
            </span>
          </button>
        );
      })}
      {props.runs.length === 0 ? (
        <EmptyState density="compact">
          {props.hasQuery ? (
            <Trans>No matching results.</Trans>
          ) : props.filter === "unread" ? (
            <Trans>You’re all caught up.</Trans>
          ) : props.filter === "archived" ? (
            <Trans>No archived results.</Trans>
          ) : (
            <Trans>No results yet.</Trans>
          )}
        </EmptyState>
      ) : null}
      {props.hasMore ? (
        <div className="flex justify-center pt-2">
          <Button
            variant="ghost"
            size="sm"
            isPending={props.loadingMore}
            onPress={props.onLoadMore}
          >
            <Trans>Load older results</Trans>
          </Button>
        </div>
      ) : null}
    </div>
  );
}
