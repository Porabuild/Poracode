import { msg } from "@lingui/core/macro";
import type { ScheduledTaskRun } from "@/shared/contracts";
import { stripMarkdownForPreview } from "@/renderer/components/thread/ChatPane/promptRailTarget";

export const scheduleRunStatusMessages = {
  running: msg`Running`,
  "waiting-for-approval": msg`Waiting for approval`,
  succeeded: msg`Succeeded`,
  failed: msg`Failed`,
  cancelled: msg`Cancelled`,
  skipped: msg`Skipped`,
  interrupted: msg`Interrupted`,
} satisfies Record<ScheduledTaskRun["status"], ReturnType<typeof msg>>;

/** Whether Cancel still has something to stop: a live turn or a pending retry. */
export function isRunCancellable(run: ScheduledTaskRun): boolean {
  return (
    run.status === "running" ||
    run.status === "waiting-for-approval" ||
    run.result?.stopReason === "retry-pending"
  );
}

/** Shell runs save plain terminal output and have no conversation. */
export function isShellRun(run: ScheduledTaskRun): boolean {
  return run.automationSnapshot?.action === "shell";
}

/** One plain line for a list row; the full Markdown is rendered where the run is opened. */
export function runPreview(run: ScheduledTaskRun): string | null {
  if (run.error) return run.error;
  if (isShellRun(run)) return run.summary?.trimEnd().split("\n").at(-1)?.trim() || null;
  const summary = run.result?.summary ?? run.summary;
  return summary ? stripMarkdownForPreview(summary) : null;
}
