import {
  PR_CHECK_FAILURE_CONCLUSIONS,
  type PrCheck,
  type PrData,
  type PrDetails,
  type PrReviewThread,
} from "@/shared/contracts";
import type { PrWatchSignalEvaluator, WatchSignals } from "./prWatchSignals";

function collectSignals(
  pr: PrData,
  details: PrDetails,
  reviewThreads: PrReviewThread[],
  queueEnabled: boolean,
): WatchSignals {
  const allUnresolvedThreads = reviewThreads.filter((thread) => !thread.isResolved);
  const failedChecks = details.checks.filter(isFailedCheck);
  const checksPending = pr.checksStatus === "PENDING" || details.checks.some(isPendingCheck);
  const reviewBlocked =
    pr.mergeStateStatus === "BLOCKED" &&
    (allUnresolvedThreads.length > 0 || pr.reviewDecision === "CHANGES_REQUESTED");
  const unresolvedThreads = reviewBlocked ? allUnresolvedThreads : [];
  const blockingReviews =
    reviewBlocked && pr.reviewDecision === "CHANGES_REQUESTED"
      ? details.reviews.filter((review) => review.state === "CHANGES_REQUESTED")
      : [];
  const mergeIssue =
    pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY"
      ? "DIRTY"
      : pr.mergeStateStatus === "BEHIND" && !queueEnabled
        ? "BEHIND"
        : reviewBlocked
          ? "REVIEW"
          : null;
  const headOid = details.commits.at(-1)?.oid ?? "";
  const issueKey = checksPending
    ? undefined
    : !pr.isDraft && (failedChecks.length > 0 || mergeIssue)
      ? JSON.stringify([
          headOid,
          mergeIssue,
          failedChecks
            .map((check) => [check.name, check.state, check.conclusion, check.completedAt ?? ""])
            .toSorted(),
          unresolvedThreads
            .map((thread) => [
              thread.id,
              thread.isOutdated,
              thread.comments.map((comment) => comment.id).toSorted(),
            ])
            .toSorted(),
          blockingReviews.map((review) => review.id).toSorted(),
        ])
      : null;
  return { unresolvedThreads, blockingReviews, failedChecks, mergeIssue, issueKey };
}

function isFailedCheck(check: PrCheck): boolean {
  return (
    PR_CHECK_FAILURE_CONCLUSIONS.has(check.conclusion.toUpperCase()) ||
    check.state.toUpperCase() === "FAILURE" ||
    check.state.toUpperCase() === "ERROR"
  );
}

function isPendingCheck(check: PrCheck): boolean {
  if (isFailedCheck(check) || check.conclusion) return false;
  return !["COMPLETED", "SUCCESS", "NEUTRAL", "SKIPPED"].includes(check.state.toUpperCase());
}

function getPassiveBlockerKey(pr: PrData): string | null {
  const reviewDecision = pr.reviewDecision?.toUpperCase();
  if (
    reviewDecision !== "REVIEW_REQUIRED" &&
    pr.mergeStateStatus !== "BLOCKED" &&
    pr.mergeStateStatus !== "HAS_HOOKS"
  )
    return null;
  return JSON.stringify([
    "passive",
    pr.updatedAt,
    reviewDecision ?? "",
    pr.checksStatus ?? "",
    pr.mergeable ?? "",
    pr.mergeStateStatus ?? "",
  ]);
}

function isReadyForAutoMerge(pr: PrData, checks: PrCheck[], queueEnabled: boolean): boolean {
  const reviewDecision = pr.reviewDecision?.toUpperCase();
  return (
    (!pr.source ||
      (pr.source.capabilities.autoMerge &&
        pr.source.capabilities.expectedHeadMerge &&
        Boolean(pr.headSha))) &&
    pr.state === "open" &&
    !pr.isDraft &&
    pr.mergeable === "MERGEABLE" &&
    (pr.mergeStateStatus === "CLEAN" ||
      (pr.mergeStateStatus === "BEHIND" && queueEnabled && pr.checksStatus === "SUCCESS")) &&
    reviewDecision !== "CHANGES_REQUESTED" &&
    reviewDecision !== "REVIEW_REQUIRED" &&
    pr.checksStatus !== "PENDING" &&
    pr.checksStatus !== "FAILURE" &&
    !checks.some((check) => isFailedCheck(check) || isPendingCheck(check))
  );
}

/** Pure TypeScript oracle retained for unit fixtures; production uses hostd. */
export const testPrWatchSignalEvaluator: PrWatchSignalEvaluator = {
  async evaluatePassiveBlockerKey(pr) {
    return getPassiveBlockerKey(pr);
  },
  async evaluate(pr, details, reviewThreads, queueEnabled = false) {
    return {
      signals: collectSignals(pr, details, reviewThreads, queueEnabled),
      autoMergeReady: isReadyForAutoMerge(pr, details.checks, queueEnabled),
    };
  },
};
