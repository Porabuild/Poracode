import {
  PR_CHECK_FAILURE_CONCLUSIONS,
  type GitHubActionsJob,
  type GitHubActionsRun,
  type GitHubActionsStep,
  type GitHubActionsWorkflow,
} from "@/shared/contracts";
import { formatElapsed } from "@/renderer/utils/formatTime";

export type RunStatusFilter = "all" | "failed" | "active" | "succeeded";
export type ActionsStatusTone = "success" | "danger" | "accent" | "warning" | "muted";

const STANDARD_WORKFLOW_PREFIX = ".github/workflows/";

/** Strips the repetitive `.github/workflows/` prefix for cleaner scanning while keeping non-standard paths intact. */
export function formatWorkflowPath(path: string): string {
  return path.startsWith(STANDARD_WORKFLOW_PREFIX)
    ? path.slice(STANDARD_WORKFLOW_PREFIX.length)
    : path;
}

export function formatRunTitle(
  run: Pick<GitHubActionsRun, "title" | "workflowName" | "name">,
  fallback: string,
): string {
  return run.title || run.workflowName || run.name || fallback;
}

export function sortAndFilterWorkflows(
  workflows: readonly GitHubActionsWorkflow[],
  pinnedIds: ReadonlySet<number>,
  query: string,
): { sorted: GitHubActionsWorkflow[]; filtered: GitHubActionsWorkflow[] } {
  const sorted = [...workflows].sort((a, b) => {
    const aPinned = pinnedIds.has(a.id);
    const bPinned = pinnedIds.has(b.id);
    if (aPinned !== bPinned) return aPinned ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  const trimmed = query.trim().toLowerCase();
  const filtered = trimmed
    ? sorted.filter(
        (workflow) =>
          workflow.name.toLowerCase().includes(trimmed) ||
          workflow.path.toLowerCase().includes(trimmed),
      )
    : sorted;
  return { sorted, filtered };
}

export function runTone(
  item: Pick<GitHubActionsRun | GitHubActionsJob | GitHubActionsStep, "status" | "conclusion">,
): ActionsStatusTone {
  const conclusion = item.conclusion.toUpperCase();
  if (conclusion === "SUCCESS") return "success";
  if (conclusion !== "CANCELLED" && PR_CHECK_FAILURE_CONCLUSIONS.has(conclusion)) {
    return "danger";
  }
  if (conclusion === "CANCELLED" || conclusion === "SKIPPED" || conclusion === "NEUTRAL") {
    return "muted";
  }
  return item.status.toLowerCase() === "in_progress" ? "accent" : "warning";
}

export function isRunCompleted(run: Pick<GitHubActionsRun, "status">): boolean {
  return run.status.toLowerCase() === "completed";
}

export function isRunFailed(run: Pick<GitHubActionsRun, "status" | "conclusion">): boolean {
  return isRunCompleted(run) && runTone(run) === "danger";
}

export function isRunSucceeded(run: Pick<GitHubActionsRun, "status" | "conclusion">): boolean {
  return isRunCompleted(run) && runTone(run) === "success";
}

export function isRunActive(run: Pick<GitHubActionsRun, "status">): boolean {
  return !isRunCompleted(run);
}

function parseTimestampMs(iso: string | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

export function formatIntervalDuration(
  startedAt: string | undefined,
  endedAt: string | undefined,
): string | null {
  const start = parseTimestampMs(startedAt);
  const end = parseTimestampMs(endedAt);
  if (start === null || end === null || end < start) return null;
  const seconds = Math.round((end - start) / 1000);
  if (seconds < 1) return "<1s";
  return formatElapsed(seconds);
}

/**
 * Formats a completed run's wall-clock duration. Prefers job bounds when
 * loaded (accurate even if a run was later re-run or updated), otherwise uses
 * the run's valid `startedAt` (falling back to `createdAt`) through `updatedAt`.
 */
export function formatRunDuration(run: GitHubActionsRun): string | null {
  if (!isRunCompleted(run)) return null;
  let minStart: number | null = null;
  let maxEnd: number | null = null;
  for (const job of run.jobs) {
    if (job.conclusion.toUpperCase() === "SKIPPED") continue;
    const s = parseTimestampMs(job.startedAt);
    const e = parseTimestampMs(job.completedAt);
    if (s !== null && (minStart === null || s < minStart)) minStart = s;
    if (e !== null && (maxEnd === null || e > maxEnd)) maxEnd = e;
  }
  if (minStart !== null && maxEnd !== null && maxEnd >= minStart) {
    const seconds = Math.round((maxEnd - minStart) / 1000);
    return seconds < 1 ? "<1s" : formatElapsed(seconds);
  }
  const fallbackStart = parseTimestampMs(run.startedAt) !== null ? run.startedAt : run.createdAt;
  return formatIntervalDuration(fallbackStart, run.updatedAt);
}

export interface RunSummaryCounts {
  total: number;
  failed: number;
  active: number;
  succeeded: number;
}

export function summarizeRuns(runs: readonly GitHubActionsRun[]): RunSummaryCounts {
  let failed = 0;
  let active = 0;
  let succeeded = 0;
  for (const run of runs) {
    if (isRunActive(run)) active += 1;
    else if (isRunFailed(run)) failed += 1;
    else if (isRunSucceeded(run)) succeeded += 1;
  }
  return { total: runs.length, failed, active, succeeded };
}

export function distinctBranches(runs: readonly GitHubActionsRun[]): string[] {
  const seen = new Set<string>();
  const branches: string[] = [];
  for (const run of runs) {
    const branch = run.headBranch.trim();
    if (!branch || seen.has(branch)) continue;
    seen.add(branch);
    branches.push(branch);
  }
  return branches;
}

export function filterRuns(
  runs: readonly GitHubActionsRun[],
  criteria: {
    status: RunStatusFilter;
    branch: string;
    query: string;
  },
): GitHubActionsRun[] {
  const trimmed = criteria.query.trim().toLowerCase();
  const normalizedNumber = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
  return runs.filter((run) => {
    if (criteria.status === "failed" && !isRunFailed(run)) return false;
    if (criteria.status === "active" && !isRunActive(run)) return false;
    if (criteria.status === "succeeded" && !isRunSucceeded(run)) return false;
    if (criteria.branch && run.headBranch !== criteria.branch) return false;
    if (!trimmed) return true;
    return (
      run.title.toLowerCase().includes(trimmed) ||
      run.workflowName.toLowerCase().includes(trimmed) ||
      run.name.toLowerCase().includes(trimmed) ||
      run.headBranch.toLowerCase().includes(trimmed) ||
      run.event.toLowerCase().includes(trimmed) ||
      run.headSha.toLowerCase().includes(trimmed) ||
      String(run.number) === normalizedNumber
    );
  });
}

export interface JobSummaryCounts {
  total: number;
  passed: number;
  failed: number;
  active: number;
}

export function summarizeJobs(jobs: readonly GitHubActionsJob[]): JobSummaryCounts {
  let passed = 0;
  let failed = 0;
  let active = 0;
  for (const job of jobs) {
    const tone = runTone(job);
    if (job.status.toLowerCase() !== "completed") active += 1;
    else if (tone === "danger") failed += 1;
    else if (tone === "success") passed += 1;
  }
  return { total: jobs.length, passed, failed, active };
}
