import { msg } from "@lingui/core/macro";
import type { MessageDescriptor } from "@lingui/core";
import {
  PR_CHECK_FAILURE_CONCLUSIONS,
  type PrCheck,
  type PrData,
  type PrMergeMethod,
  type PrState,
} from "@/shared/contracts";
import { formatElapsed } from "@/renderer/utils/formatTime";

export type PrStatusTone = "merged" | "draft" | "danger" | "warning" | "success";
export type PrChecksStatus = "FAILURE" | "PENDING" | "SUCCESS";
export type PrChecksTone = "danger" | "warning" | "success";
export type PrCheckTone = PrChecksTone | "neutral";
export interface PrMergeStatus {
  reviewDecision?: PrData["reviewDecision"] | undefined;
  mergeable?: PrData["mergeable"] | undefined;
  mergeStateStatus?: PrData["mergeStateStatus"] | undefined;
}
export type PrCheckDisplayStatus =
  | "passed"
  | "failed"
  | "running"
  | "pending"
  | "cancelled"
  | "skipped"
  | "neutral"
  | "completed"
  | "unknown";

export const PR_CHECK_STATUS_LABEL: Record<PrCheckDisplayStatus, MessageDescriptor> = {
  passed: msg`Passed`,
  failed: msg`Failed`,
  running: msg`Running`,
  pending: msg`Pending`,
  cancelled: msg`Cancelled`,
  skipped: msg`Skipped`,
  neutral: msg`Neutral`,
  completed: msg`Completed`,
  unknown: msg`Unknown`,
};

export const PR_CHECK_TONE_TEXT_CLASS: Record<PrCheckTone, string> = {
  success: "text-success",
  danger: "text-danger",
  warning: "text-warning",
  neutral: "text-muted/70",
};

export function getPrCheckPresentation(check: PrCheck): {
  status: PrCheckDisplayStatus;
  tone: PrCheckTone;
} {
  const conclusion = check.conclusion.toUpperCase();
  const state = check.state.toUpperCase();
  const value = conclusion || state;

  if (value === "SUCCESS") return { status: "passed", tone: "success" };
  if (value === "IN_PROGRESS") return { status: "running", tone: "warning" };
  if (
    value === "PENDING" ||
    value === "QUEUED" ||
    value === "EXPECTED" ||
    value === "WAITING" ||
    value === "REQUESTED"
  ) {
    return { status: "pending", tone: "warning" };
  }
  if (value === "CANCELLED" || value === "CANCELED" || value === "STALE") {
    return { status: "cancelled", tone: "danger" };
  }
  if (value === "SKIPPED") return { status: "skipped", tone: "neutral" };
  if (value === "NEUTRAL") return { status: "neutral", tone: "neutral" };
  if (PR_CHECK_FAILURE_CONCLUSIONS.has(value) || value === "ERROR") {
    return { status: "failed", tone: "danger" };
  }
  if (value === "COMPLETED") return { status: "completed", tone: "neutral" };
  return { status: "unknown", tone: "neutral" };
}

export function countPassedPrChecks(checks: readonly PrCheck[]): number {
  return checks.filter((check) => getPrCheckPresentation(check).tone === "success").length;
}

export interface PrChecksSummary {
  total: number;
  /** Checks excluding skipped ones, so skipped checks are never counted as incomplete. */
  relevantTotal: number;
  passed: number;
  failed: number;
  active: number;
  skipped: number;
  completed: number;
  /** Completion ratio in `[0, 1]`, or `null` when no checks were reported. */
  progress: number | null;
  tone: PrCheckTone;
}

export function summarizePrChecks(checks: readonly PrCheck[]): PrChecksSummary {
  let passed = 0;
  let failed = 0;
  let active = 0;
  let skipped = 0;
  let completed = 0;

  for (const check of checks) {
    const presentation = getPrCheckPresentation(check);
    if (presentation.status === "skipped") {
      skipped += 1;
      continue;
    }
    if (presentation.status === "running" || presentation.status === "pending") {
      active += 1;
      continue;
    }
    completed += 1;
    if (presentation.tone === "success") {
      passed += 1;
    } else if (presentation.tone === "danger") {
      failed += 1;
    }
  }

  const total = checks.length;
  const relevantTotal = total - skipped;
  const progress = total === 0 ? null : relevantTotal === 0 ? 1 : completed / relevantTotal;
  const tone: PrCheckTone =
    failed > 0 ? "danger" : active > 0 ? "warning" : total > 0 ? "success" : "neutral";

  return {
    total,
    relevantTotal,
    passed,
    failed,
    active,
    skipped,
    completed,
    progress,
    tone,
  };
}

function checkDisplaySortRank(check: PrCheck): number {
  const presentation = getPrCheckPresentation(check);
  if (presentation.tone === "danger") return 0;
  if (presentation.status === "running") return 1;
  if (presentation.status === "pending") return 2;
  if (presentation.status === "skipped") return 4;
  return 3;
}

export function sortPrChecksForDisplay(checks: readonly PrCheck[]): PrCheck[] {
  return [...checks].sort((a, b) => checkDisplaySortRank(a) - checkDisplaySortRank(b));
}

export function isPrCheckActive(check: PrCheck): boolean {
  const status = getPrCheckPresentation(check).status;
  return status === "running" || status === "pending";
}

export function isPrActive(state: PrState | null | undefined): boolean {
  return state === "open" || state === "draft";
}

/** Whether a PR should be shown for a workspace scope (merged PRs stay visible on worktrees). */
export function isPrVisible(state: PrState | null | undefined, isWorktree: boolean): boolean {
  return isPrActive(state) || (isWorktree && state === "merged");
}

export function formatPrCheckDuration(check: PrCheck, now = Date.now()): string | undefined {
  if (!check.startedAt) return undefined;
  const startedAt = Date.parse(check.startedAt);
  if (!Number.isFinite(startedAt) || startedAt <= 0) return undefined;

  const completedAt = check.completedAt ? Date.parse(check.completedAt) : undefined;
  const endedAt =
    completedAt !== undefined && Number.isFinite(completedAt)
      ? completedAt
      : isPrCheckActive(check)
        ? now
        : undefined;
  if (endedAt === undefined || endedAt < startedAt) return undefined;

  const totalSeconds = Math.round((endedAt - startedAt) / 1000);
  if (totalSeconds < 1) return "<1s";
  return formatElapsed(totalSeconds);
}

export function aggregatePrChecksStatus(
  checks: readonly PrCheck[] | undefined,
): PrChecksStatus | undefined {
  if (!checks || checks.length === 0) return undefined;
  let hasPending = false;
  for (const check of checks) {
    const conclusion = check.conclusion.toUpperCase();
    const state = check.state.toUpperCase();
    if (PR_CHECK_FAILURE_CONCLUSIONS.has(conclusion) || state === "ERROR" || state === "FAILURE") {
      return "FAILURE";
    }
    if (state && state !== "COMPLETED" && state !== "SUCCESS") {
      hasPending = true;
    }
  }
  return hasPending ? "PENDING" : "SUCCESS";
}

const CHECKS_STATUS_TONE: Record<PrChecksStatus, PrChecksTone> = {
  FAILURE: "danger",
  PENDING: "warning",
  SUCCESS: "success",
};

function normalizeChecksStatus(checksStatus: string | undefined): PrChecksStatus | undefined {
  const status = checksStatus?.toUpperCase();
  if (status === "FAILURE" || status === "ERROR") return "FAILURE";
  if (status === "PENDING") return "PENDING";
  if (status === "SUCCESS") return "SUCCESS";
  return undefined;
}

export function getChecksStatusTone(
  checksStatus: PrChecksStatus | undefined,
): PrChecksTone | undefined {
  return checksStatus ? CHECKS_STATUS_TONE[checksStatus] : undefined;
}

export function combineChecksStatus(
  detailsStatus: string | undefined,
  prStatus: string | undefined,
): PrChecksStatus | undefined {
  const normalizedDetails = normalizeChecksStatus(detailsStatus);
  const normalizedPr = normalizeChecksStatus(prStatus);
  if (normalizedDetails === "PENDING" || normalizedPr === "PENDING") return "PENDING";
  if (normalizedDetails === "FAILURE" || normalizedPr === "FAILURE") return "FAILURE";
  if (normalizedDetails === "SUCCESS" || normalizedPr === "SUCCESS") return "SUCCESS";
  return undefined;
}

export type PrStatusPhrase =
  | "draft"
  | "queued"
  | "merged"
  | "closed"
  | "checks-pending"
  | "awaiting-review"
  | "behind"
  | "blocked"
  | "checks-failed"
  | "checks-passed"
  | "open";

/** Words for the same decision as the status color, so the color is not the only signal. */
export function describePrStatus(
  state: PrState | null | undefined,
  checksStatus: string | undefined,
  mergeStatus?: PrMergeStatus | null,
  isInMergeQueue?: boolean,
): PrStatusPhrase {
  if (state === "draft") return "draft";
  if (state === "merged") return "merged";
  if (state === "closed") return "closed";
  if (isInMergeQueue && state === "open") return "queued";
  if (isPrBlockedOnlyByPendingChecks(checksStatus, mergeStatus)) return "checks-pending";
  if (isPrBlockedOnlyByPendingReview(checksStatus, mergeStatus)) return "awaiting-review";
  if (isPrMergeBlocked(mergeStatus)) return "blocked";
  if (mergeStatus?.mergeStateStatus === "BEHIND") return "behind";
  const tone = getPrStatusTone(state ?? undefined, checksStatus, mergeStatus, isInMergeQueue);
  if (tone === "danger") return "checks-failed";
  if (mergeStatus?.mergeStateStatus === "UNSTABLE" || tone === "warning") return "checks-pending";
  if (checksStatus) return "checks-passed";
  return "open";
}

export const PR_STATUS_LABEL: Record<PrStatusPhrase, MessageDescriptor> = {
  draft: msg`Draft`,
  queued: msg`Queued`,
  merged: msg`Merged`,
  closed: msg`Closed`,
  "checks-pending": msg`Checks pending`,
  "awaiting-review": msg`Awaiting review`,
  behind: msg`Behind base`,
  blocked: msg`Merging is blocked`,
  "checks-failed": msg`Checks failed`,
  "checks-passed": msg`Checks passed`,
  open: msg`Open`,
};

export function getPrStatusTone(
  state: PrState | undefined,
  checksStatus: string | undefined,
  mergeStatus?: PrMergeStatus | null,
  isInMergeQueue?: boolean,
): PrStatusTone {
  if (state === "merged") return "merged";
  if (state === "draft") return "draft";
  if (state === "closed") return "danger";
  if (isInMergeQueue && state === "open") return "warning";
  if (isPrBlockedOnlyByPendingChecks(checksStatus, mergeStatus)) return "warning";
  if (isPrBlockedOnlyByPendingReview(checksStatus, mergeStatus)) return "warning";
  if (isPrMergeBlocked(mergeStatus)) return "danger";
  if (mergeStatus?.mergeStateStatus === "BEHIND") return "warning";
  const checksTone = getChecksStatusTone(normalizeChecksStatus(checksStatus));
  if (checksTone) return checksTone;
  return "success";
}

function hasHardMergeBlocker(
  checksStatus: string | undefined,
  status: PrMergeStatus | null | undefined,
): boolean {
  const reviewDecision = status?.reviewDecision?.toUpperCase();
  return (
    reviewDecision === "CHANGES_REQUESTED" ||
    status?.mergeable === "CONFLICTING" ||
    status?.mergeStateStatus === "DIRTY" ||
    status?.mergeStateStatus === "HAS_HOOKS" ||
    normalizeChecksStatus(checksStatus) === "FAILURE"
  );
}

/**
 * GitHub reports protected PRs as BLOCKED while required checks are running.
 * Treat that otherwise-ambiguous merge state as pending unless GitHub also
 * reports a concrete review or conflict blocker.
 */
export function isPrBlockedOnlyByPendingChecks(
  checksStatus: string | undefined,
  status: PrMergeStatus | null | undefined,
): boolean {
  return (
    normalizeChecksStatus(checksStatus) === "PENDING" &&
    status?.mergeStateStatus === "BLOCKED" &&
    !hasHardMergeBlocker(checksStatus, status)
  );
}

/**
 * Waiting for required review approval is a pending state, not a failure.
 * GitHub's classic merge box still paints this red ("Merging is blocked");
 * the newer merge widget uses "Awaiting approval", and VS Code lists the
 * missing review as its own requirement rather than a failed merge.
 */
export function isPrBlockedOnlyByPendingReview(
  checksStatus: string | undefined,
  status: PrMergeStatus | null | undefined,
): boolean {
  return (
    status?.reviewDecision?.toUpperCase() === "REVIEW_REQUIRED" &&
    status?.mergeStateStatus !== "BEHIND" &&
    status?.mergeStateStatus !== "UNSTABLE" &&
    !hasHardMergeBlocker(checksStatus, status)
  );
}

export function isPrMergeBlocked(status: PrMergeStatus | null | undefined): boolean {
  const reviewDecision = status?.reviewDecision?.toUpperCase();
  return (
    hasHardMergeBlocker(undefined, status) ||
    reviewDecision === "REVIEW_REQUIRED" ||
    status?.mergeStateStatus === "BLOCKED"
  );
}

export const PR_TONE_BG_CLASS: Record<PrStatusTone, string> = {
  merged: "bg-[var(--pr-merged)]",
  draft: "bg-gray-400",
  danger: "bg-danger",
  warning: "bg-warning",
  success: "bg-success",
};

export const PR_TONE_TEXT_CLASS: Record<PrStatusTone, string> = {
  merged: "text-[color:var(--pr-merged)]",
  draft: "text-gray-400",
  danger: "text-danger",
  warning: "text-warning",
  success: "text-success",
};

export type NormalizedMergeQueueRemovalReason =
  | "checks-failed"
  | "merge-conflict"
  | "manual"
  | "stale"
  | "other";

export function normalizeMergeQueueRemovalReason(
  reason: string | null | undefined,
): NormalizedMergeQueueRemovalReason {
  const normalized = reason?.trim().toLowerCase().replaceAll("_", "-");
  if (normalized === "checks-failed") return "checks-failed";
  if (normalized === "merge-conflict") return "merge-conflict";
  if (normalized === "manual" || normalized === "manually-removed") return "manual";
  if (normalized === "stale") return "stale";
  return "other";
}

export function getMergeQueueStateMessage(state: string): MessageDescriptor {
  if (state === "awaiting-checks" || state === "awaiting_checks") {
    return msg`Waiting for merge queue checks.`;
  }
  if (state === "mergeable") return msg`Ready to merge from queue.`;
  if (state === "locked") return msg`Queue entry locked while merging.`;
  if (state === "unmergeable") return msg`Queue entry cannot be merged.`;
  return msg`Queued for merge.`;
}

export function getMergeQueueRemovalMessage(
  reason: string | null | undefined,
  style: "label" | "sentence" = "label",
): MessageDescriptor {
  const normalized = normalizeMergeQueueRemovalReason(reason);
  if (style === "sentence") {
    if (normalized === "checks-failed") return msg`Removed from merge queue: checks failed.`;
    if (normalized === "merge-conflict") return msg`Removed from merge queue: merge conflict.`;
    return msg`Removed from merge queue.`;
  }
  if (normalized === "checks-failed") return msg`Removed from merge queue: checks failed`;
  if (normalized === "merge-conflict") return msg`Removed from merge queue: merge conflict`;
  return msg`Removed from merge queue`;
}

const mergeQueueEtaFormatters = new Map<string, Intl.NumberFormat>();

function getMergeQueueEtaFormatter(locale: string, unit: "second" | "minute" | "hour") {
  const key = `${locale}:${unit}`;
  let formatter = mergeQueueEtaFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, {
      style: "unit",
      unit,
      unitDisplay: "narrow",
    });
    mergeQueueEtaFormatters.set(key, formatter);
  }
  return formatter;
}

export const DEFAULT_MERGE_METHODS: readonly PrMergeMethod[] = ["squash", "merge", "rebase"];

export const PR_MERGE_METHOD_LABEL: Record<PrMergeMethod, MessageDescriptor> = {
  merge: msg`Merge commit`,
  squash: msg`Squash and merge`,
  rebase: msg`Rebase and merge`,
};

export interface PrControlFlags {
  isClosed: boolean;
  isMerged: boolean;
  isDraft: boolean;
  isOpen: boolean;
  isQueued: boolean;
  isBehind: boolean;
  isConflicting: boolean;
  isEnqueueBlocked: boolean;
  effectiveState: PrState;
}

/** Shared lifecycle and merge-readiness flags for PR rows and quick actions. */
export function derivePrControlFlags(item: {
  state: PrState;
  isDraft?: boolean | undefined;
  isInMergeQueue?: boolean | undefined;
  mergeable?: PrData["mergeable"] | undefined;
  mergeStateStatus?: PrData["mergeStateStatus"] | undefined;
  reviewDecision?: PrData["reviewDecision"] | undefined;
}): PrControlFlags {
  const isClosed = item.state === "closed";
  const isMerged = item.state === "merged";
  const isDraft = !isClosed && !isMerged && (item.state === "draft" || Boolean(item.isDraft));
  const isOpen = item.state === "open" && !isDraft;
  const isQueued = Boolean(item.isInMergeQueue) && isOpen;
  const isBehind = isOpen && !isQueued && item.mergeStateStatus === "BEHIND";
  const isConflicting = item.mergeable === "CONFLICTING" || item.mergeStateStatus === "DIRTY";
  const isEnqueueBlocked = isConflicting || item.reviewDecision === "CHANGES_REQUESTED";
  const effectiveState: PrState = isDraft && item.state === "open" ? "draft" : item.state;
  return {
    isClosed,
    isMerged,
    isDraft,
    isOpen,
    isQueued,
    isBehind,
    isConflicting,
    isEnqueueBlocked,
    effectiveState,
  };
}

export function formatMergeQueueEta(seconds: number, locale: string): string {
  const roundedSeconds = Math.max(1, Math.round(seconds));
  if (roundedSeconds < 60) {
    return getMergeQueueEtaFormatter(locale, "second").format(roundedSeconds);
  }
  const minutes = Math.round(roundedSeconds / 60);
  if (minutes < 60) {
    return getMergeQueueEtaFormatter(locale, "minute").format(minutes);
  }
  const rem = minutes % 60;
  const hours = getMergeQueueEtaFormatter(locale, "hour").format(Math.floor(minutes / 60));
  return rem > 0 ? `${hours} ${getMergeQueueEtaFormatter(locale, "minute").format(rem)}` : hours;
}
