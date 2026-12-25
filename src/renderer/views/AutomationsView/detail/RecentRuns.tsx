import { Trans, useLingui } from "@lingui/react/macro";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import type { ScheduledTaskRun } from "@/shared/contracts";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { useAutomationFormat } from "../hooks/useAutomationFormat";
import { runPreview, scheduleRunStatusMessages } from "../model/scheduleRunStatus";
import { RunStatusIcon } from "../results/RunStatusIcon";

export function RecentRuns(props: {
  runs: ScheduledTaskRun[] | null;
  error: string;
  onOpen: (run: ScheduledTaskRun) => void;
}) {
  const { t, i18n } = useLingui();
  const format = useAutomationFormat();
  if (props.error && !props.runs)
    return (
      <p role="alert" className="text-xs whitespace-pre-wrap text-danger">
        {props.error}
      </p>
    );
  if (props.runs === null)
    return (
      <div className="flex justify-center py-6 text-muted">
        <PixelLoader size="md" aria-label={t`Loading previous runs`} />
      </div>
    );
  if (props.runs.length === 0)
    return (
      <p className="text-sm text-muted">
        <Trans>No runs yet.</Trans>
      </p>
    );
  return (
    <ContentSurface className="overflow-hidden p-1">
      {props.runs.map((run) => {
        const summary = runPreview(run);
        return (
          <button
            key={run.id}
            type="button"
            onClick={() => props.onOpen(run)}
            className="flex w-full items-center gap-2.5 rounded-3xl px-2.5 py-2 text-left outline-none transition-colors hover:bg-[var(--row-hover)] focus-visible:focus-ring"
          >
            <RunStatusIcon status={run.status} />
            <span
              className={`min-w-0 flex-1 truncate text-sm ${run.status === "failed" ? "text-danger" : "text-foreground"}`}
            >
              {summary ?? i18n._(scheduleRunStatusMessages[run.status])}
            </span>
            <span className="shrink-0 text-xs text-muted">{format.dateTime(run.startedAt)}</span>
          </button>
        );
      })}
    </ContentSurface>
  );
}
