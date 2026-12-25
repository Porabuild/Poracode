import { useState } from "react";
import { Button } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { Archive, ArchiveRestore, ExternalLink, Mail, RotateCcw, Square } from "lucide-react";
import type { ScheduledTaskRun, UpdateScheduleRunStatePayload } from "@/shared/contracts";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { ItemMarkdown } from "@/renderer/components/thread/ChatPane/parts/items/ItemMarkdown";
import { useThread } from "@/renderer/state/useThread";
import { PaneHeader } from "../detail/PaneHeader";
import { ShellOutput } from "./ShellOutput";
import { useAutomationFormat } from "../hooks/useAutomationFormat";
import {
  isRunCancellable,
  isShellRun,
  scheduleRunStatusMessages,
} from "../model/scheduleRunStatus";

/** One saved run: its outcome, and what can still be done about it. */
export function RunDetail(props: {
  run: ScheduledTaskRun;
  loadError: string;
  automationName: string;
  resolveThreadId: (id: string) => string;
  canRunAgain: boolean;
  onBack?: (() => void) | undefined;
  onOpenThread: (id: string) => void;
  onRunAgain: (scheduleId: string) => void;
  /** Both resolve once the host has answered and the inbox has been refreshed. */
  onUpdate: (payload: UpdateScheduleRunStatePayload) => Promise<void>;
  onCancel: (id: string) => Promise<void>;
}) {
  const { t, i18n } = useLingui();
  const format = useAutomationFormat();
  const [busy, setBusy] = useState(false);
  const { run } = props;
  const thread = useThread(props.resolveThreadId(run.threadId));
  const archived = run.result?.archivedAt != null;

  async function act(action: Promise<void>) {
    setBusy(true);
    try {
      await action;
    } finally {
      setBusy(false);
    }
  }
  const evaluation = run.result?.completionEvaluation;
  const shell = isShellRun(run);
  // The inbox summary is shortened; a command's output is worth reading in full.
  const summary = shell ? run.summary : (run.result?.summary ?? run.summary);
  const status = run.status;
  const statusLabel = i18n._(scheduleRunStatusMessages[status]);
  const reason = run.result?.stopReason;
  const reasonLabel =
    reason === "retry-pending"
      ? t`Retry scheduled`
      : reason === "retry-cancelled"
        ? t`Retry cancelled`
        : reason === "completion-condition"
          ? t`Completion condition reached`
          : reason === "completion-evaluation-error"
            ? t`The completion check failed; the automation was paused.`
            : reason === "time-limit"
              ? t`Time limit reached`
              : reason === "approval-required" || reason === "reply-required"
                ? t`Open the conversation to continue this run.`
                : reason === "supervisor-reset" ||
                    reason === "host-shutdown" ||
                    reason === "thread-exited" ||
                    reason === "interrupted"
                  ? t`The run was interrupted.`
                  : reason === "target-busy"
                    ? t`The conversation was already working.`
                    : reason === "misfire-policy"
                      ? t`A missed run was skipped.`
                      : reason === "command-stopped"
                        ? t`The command was stopped.`
                        : null;

  return (
    <article className="space-y-6">
      <PaneHeader
        title={props.automationName}
        subtitle={`${statusLabel} · ${format.dateTime(run.startedAt)}`}
        onBack={props.onBack}
        actions={
          <>
            {shell ? null : (
              <Button
                size="sm"
                variant="tertiary"
                className="text-foreground"
                isDisabled={!thread}
                onPress={() => props.onOpenThread(run.threadId)}
              >
                <ExternalLink className="size-4" />
                <Trans>Open conversation</Trans>
              </Button>
            )}
            {isRunCancellable(run) ? (
              <Button
                size="sm"
                variant="ghost"
                isDisabled={busy}
                onPress={() => void act(props.onCancel(run.id))}
              >
                <Square className="size-3.5 fill-current" />
                <Trans>Cancel run</Trans>
              </Button>
            ) : null}
            {props.canRunAgain ? (
              <Button size="sm" variant="ghost" onPress={() => props.onRunAgain(run.scheduleId)}>
                <RotateCcw className="size-4" />
                <Trans>Run again</Trans>
              </Button>
            ) : null}
            {run.result ? (
              <>
                {run.result.unread ? null : (
                  <Button
                    size="sm"
                    variant="ghost"
                    isDisabled={busy}
                    onPress={() => void act(props.onUpdate({ id: run.id, unread: true }))}
                  >
                    <Mail className="size-4" />
                    <Trans>Mark as unread</Trans>
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  isDisabled={busy}
                  onPress={() => void act(props.onUpdate({ id: run.id, archived: !archived }))}
                >
                  {archived ? (
                    <ArchiveRestore className="size-4" />
                  ) : (
                    <Archive className="size-4" />
                  )}
                  {archived ? <Trans>Restore result</Trans> : <Trans>Archive result</Trans>}
                </Button>
              </>
            ) : null}
          </>
        }
      />
      {props.loadError ? (
        <p role="alert" className="text-sm text-danger">
          {props.loadError}
        </p>
      ) : null}
      <div className="max-w-3xl space-y-4">
        <div className="space-y-1 text-xs text-muted">
          <p>
            <Trans>
              Attempt {run.attempt ?? 1} · Iteration {run.iteration ?? 1}
            </Trans>
          </p>
          {reasonLabel ? <p>{reasonLabel}</p> : null}
        </div>
        {run.error ? (
          <p role="alert" className="text-sm whitespace-pre-wrap text-danger">
            {run.error}
          </p>
        ) : null}
        {summary && shell ? (
          <ContentSurface className="p-4">
            <ShellOutput text={summary} />
          </ContentSurface>
        ) : summary ? (
          <div className="[--lc-chat-font-size:0.875rem] [overflow-wrap:anywhere]">
            <ItemMarkdown text={summary} />
          </div>
        ) : run.error ? null : (
          <p className="text-sm">
            {status === "running" || status === "waiting-for-approval"
              ? t`The result will appear when this run finishes.`
              : shell
                ? t`The command printed nothing.`
                : t`No summary was provided.`}
          </p>
        )}
        {run.result?.changedFiles.length ? (
          <section className="space-y-2">
            <h3 className="text-xs font-medium">
              <Trans>Changed files</Trans>
            </h3>
            <ul className="space-y-1 text-xs text-muted">
              {run.result.changedFiles.map((path) => (
                <li key={path} className="font-mono [overflow-wrap:anywhere]">
                  {path}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {evaluation ? (
          <ContentSurface className="space-y-2 p-4 text-xs">
            <h3 className="font-medium">
              <Trans>AI completion check</Trans>
            </h3>
            <p>{evaluation.condition}</p>
            <p className="font-medium">
              {reason === "completion-condition"
                ? t`Completion condition reached`
                : t`Completion condition not confirmed`}
            </p>
            <p className="text-muted">{evaluation.reason}</p>
            <p className="text-muted">
              <Trans>
                Confidence:{" "}
                {new Intl.NumberFormat(i18n.locale, { style: "percent" }).format(
                  evaluation.confidence,
                )}
              </Trans>
            </p>
          </ContentSurface>
        ) : null}
        {!thread && !shell ? (
          <p className="text-xs text-muted">
            <Trans>
              The conversation is no longer available. This saved result is still accessible.
            </Trans>
          </p>
        ) : null}
      </div>
    </article>
  );
}
