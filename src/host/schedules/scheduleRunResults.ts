import type { ScheduleRunResult, ScheduleRunStatus } from "@/shared/contracts";

export function buildScheduleRunResult(input: {
  status: Exclude<ScheduleRunStatus, "running">;
  summary: string | null;
  changedFiles: string[];
  completedAt: string;
  stopReason: string | null;
  completionEvaluation?: NonNullable<ScheduleRunResult["completionEvaluation"]>;
}): ScheduleRunResult {
  if (input.status === "succeeded") {
    const outcome = input.changedFiles.length > 0 ? "changed-files" : "unknown";
    const unread = true;
    return {
      outcome,
      summary: input.summary,
      severity: "info",
      unread,
      archivedAt: unread ? null : input.completedAt,
      changedFiles: input.changedFiles,
      stopReason: input.stopReason,
      ...(input.completionEvaluation ? { completionEvaluation: input.completionEvaluation } : {}),
    };
  }
  if (input.status === "cancelled" || input.status === "skipped") {
    return {
      outcome: "no-findings",
      summary: input.summary,
      severity: "info",
      unread: false,
      archivedAt: input.completedAt,
      changedFiles: input.changedFiles,
      stopReason: input.stopReason,
    };
  }
  return {
    outcome: "needs-attention",
    summary: input.summary,
    severity:
      input.status === "interrupted" || input.status === "waiting-for-approval"
        ? "warning"
        : "error",
    unread: true,
    archivedAt: null,
    changedFiles: input.changedFiles,
    stopReason: input.stopReason,
  };
}
