// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { PrCheck } from "@/shared/contracts";
import {
  describePrStatus,
  formatMergeQueueEta,
  getMergeQueueRemovalMessage,
  getMergeQueueStateMessage,
  getPrStatusTone,
  isPrBlockedOnlyByPendingChecks,
  isPrVisible,
  isPrBlockedOnlyByPendingReview,
  isPrMergeBlocked,
  sortPrChecksForDisplay,
  summarizePrChecks,
  type PrMergeStatus,
} from "./prStatus";

const pendingReview: PrMergeStatus = {
  reviewDecision: "REVIEW_REQUIRED",
  mergeable: "MERGEABLE",
  mergeStateStatus: "BLOCKED",
};

describe("PR merge status tone", () => {
  it("treats required reviews as a pending wait, not a failure", () => {
    expect(isPrBlockedOnlyByPendingReview("SUCCESS", pendingReview)).toBe(true);
    expect(isPrBlockedOnlyByPendingChecks("SUCCESS", pendingReview)).toBe(false);
    expect(isPrMergeBlocked(pendingReview)).toBe(true);
    expect(getPrStatusTone("open", "SUCCESS", pendingReview)).toBe("warning");
  });

  it("still treats required reviews as pending when GitHub omits merge-state fields", () => {
    expect(getPrStatusTone("open", "SUCCESS", { reviewDecision: "REVIEW_REQUIRED" })).toBe(
      "warning",
    );
  });

  it.each(["BEHIND", "UNSTABLE"] as const)(
    "does not hide a %s merge blocker behind an awaiting-review status",
    (mergeStateStatus) => {
      const status = { ...pendingReview, mergeStateStatus };

      expect(isPrBlockedOnlyByPendingReview("SUCCESS", status)).toBe(false);
      expect(isPrMergeBlocked(status)).toBe(true);
    },
  );

  it("keeps running checks as pending even when a review is also required", () => {
    expect(isPrBlockedOnlyByPendingChecks("PENDING", pendingReview)).toBe(true);
    expect(getPrStatusTone("open", "PENDING", pendingReview)).toBe("warning");
  });

  it("keeps requested changes, conflicts, and failed checks as danger", () => {
    expect(
      getPrStatusTone("open", "SUCCESS", {
        reviewDecision: "CHANGES_REQUESTED",
        mergeStateStatus: "BLOCKED",
      }),
    ).toBe("danger");
    expect(
      getPrStatusTone("open", "SUCCESS", {
        mergeable: "CONFLICTING",
        mergeStateStatus: "DIRTY",
      }),
    ).toBe("danger");
    expect(getPrStatusTone("open", "FAILURE", pendingReview)).toBe("danger");
  });

  it("names a behind branch instead of calling it pending checks", () => {
    expect(describePrStatus("open", "SUCCESS", { mergeStateStatus: "BEHIND" })).toBe("behind");
    expect(describePrStatus("open", "SUCCESS", pendingReview)).toBe("awaiting-review");
    expect(describePrStatus("open", "FAILURE", { mergeStateStatus: "UNSTABLE" })).toBe(
      "checks-failed",
    );
    expect(describePrStatus("open", "SUCCESS")).toBe("checks-passed");
  });

  it("treats open PRs in the merge queue as queued with a warning tone", () => {
    expect(describePrStatus("open", "SUCCESS", undefined, true)).toBe("queued");
    expect(getPrStatusTone("open", "SUCCESS", undefined, true)).toBe("warning");
    expect(describePrStatus("open", "FAILURE", pendingReview, true)).toBe("queued");
    expect(getPrStatusTone("open", "FAILURE", pendingReview, true)).toBe("warning");
    expect(describePrStatus("merged", "SUCCESS", undefined, true)).toBe("merged");
    expect(getPrStatusTone("merged", "SUCCESS", undefined, true)).toBe("merged");
    expect(describePrStatus("draft", "SUCCESS", undefined, true)).toBe("draft");
    expect(describePrStatus("closed", "SUCCESS", undefined, true)).toBe("closed");
  });
});

describe("PR checks summary and sorting", () => {
  it("excludes skipped checks from relevantTotal so skipped checks are not shown as incomplete", () => {
    const checks: PrCheck[] = [
      { name: "Lint", state: "COMPLETED", conclusion: "SUCCESS" },
      { name: "Typecheck", state: "COMPLETED", conclusion: "SUCCESS" },
      { name: "iOS", state: "COMPLETED", conclusion: "SKIPPED" },
      { name: "Android", state: "COMPLETED", conclusion: "SKIPPED" },
    ];

    expect(summarizePrChecks(checks)).toEqual({
      total: 4,
      relevantTotal: 2,
      passed: 2,
      failed: 0,
      active: 0,
      skipped: 2,
      completed: 2,
      progress: 1,
      tone: "success",
    });
  });

  it("tracks running, failed, and skipped checks accurately", () => {
    const checks: PrCheck[] = [
      { name: "Lint", state: "COMPLETED", conclusion: "SUCCESS" },
      { name: "E2E", state: "COMPLETED", conclusion: "FAILURE" },
      { name: "Build", state: "IN_PROGRESS", conclusion: "" },
      { name: "Deploy", state: "QUEUED", conclusion: "" },
      { name: "Docs", state: "COMPLETED", conclusion: "SKIPPED" },
    ];

    expect(summarizePrChecks(checks)).toEqual({
      total: 5,
      relevantTotal: 4,
      passed: 1,
      failed: 1,
      active: 2,
      skipped: 1,
      completed: 2,
      progress: 0.5,
      tone: "danger",
    });
  });

  describe("summarizePrChecks", () => {
    describe("handles empty and all-skipped check lists cleanly", () => {
      it("[]", () => {
        expect(summarizePrChecks([])).toEqual({
          total: 0,
          relevantTotal: 0,
          passed: 0,
          failed: 0,
          active: 0,
          skipped: 0,
          completed: 0,
          progress: null,
          tone: "neutral",
        });
      });

      it('[name "iOS", state "COMPLETED", conclusion "SKIPPED"]', () => {
        expect(
          summarizePrChecks([{ name: "iOS", state: "COMPLETED", conclusion: "SKIPPED" }]),
        ).toEqual({
          total: 1,
          relevantTotal: 0,
          passed: 0,
          failed: 0,
          active: 0,
          skipped: 1,
          completed: 0,
          progress: 1,
          tone: "success",
        });
      });
    });
  });

  it("sorts failed, then running, then pending, then passed, then skipped checks", () => {
    const checks: PrCheck[] = [
      { name: "Passed 1", state: "COMPLETED", conclusion: "SUCCESS" },
      { name: "Skipped 1", state: "COMPLETED", conclusion: "SKIPPED" },
      { name: "Pending 1", state: "QUEUED", conclusion: "" },
      { name: "Running 1", state: "IN_PROGRESS", conclusion: "" },
      { name: "Failed 1", state: "COMPLETED", conclusion: "FAILURE" },
      { name: "Passed 2", state: "COMPLETED", conclusion: "SUCCESS" },
    ];

    expect(sortPrChecksForDisplay(checks)).toEqual([
      { name: "Failed 1", state: "COMPLETED", conclusion: "FAILURE" },
      { name: "Running 1", state: "IN_PROGRESS", conclusion: "" },
      { name: "Pending 1", state: "QUEUED", conclusion: "" },
      { name: "Passed 1", state: "COMPLETED", conclusion: "SUCCESS" },
      { name: "Passed 2", state: "COMPLETED", conclusion: "SUCCESS" },
      { name: "Skipped 1", state: "COMPLETED", conclusion: "SKIPPED" },
    ]);
    expect(checks).toEqual([
      { name: "Passed 1", state: "COMPLETED", conclusion: "SUCCESS" },
      { name: "Skipped 1", state: "COMPLETED", conclusion: "SKIPPED" },
      { name: "Pending 1", state: "QUEUED", conclusion: "" },
      { name: "Running 1", state: "IN_PROGRESS", conclusion: "" },
      { name: "Failed 1", state: "COMPLETED", conclusion: "FAILURE" },
      { name: "Passed 2", state: "COMPLETED", conclusion: "SUCCESS" },
    ]);
  });
});

describe("isPrVisible", () => {
  it("shows open and draft PRs everywhere, merged PRs only on worktrees, and hides closed PRs", () => {
    expect(isPrVisible("open", false)).toBe(true);
    expect(isPrVisible("draft", false)).toBe(true);
    expect(isPrVisible("merged", false)).toBe(false);
    expect(isPrVisible("merged", true)).toBe(true);
    expect(isPrVisible("closed", true)).toBe(false);
    expect(isPrVisible(undefined, true)).toBe(false);
  });
});

describe("merge queue formatting helpers", () => {
  it("formats merge queue ETA in seconds, minutes, and hours with consistent boundary rounding", () => {
    expect(formatMergeQueueEta(0.4, "en")).toBe("1s");
    expect(formatMergeQueueEta(42, "en")).toBe("42s");
    expect(formatMergeQueueEta(59.5, "en")).toBe("1m");
    expect(formatMergeQueueEta(180, "en")).toBe("3m");
    expect(formatMergeQueueEta(3600, "en")).toBe("1h");
    expect(formatMergeQueueEta(5400, "en")).toBe("1h 30m");
  });

  it("maps merge queue state and removal reasons to message descriptors", () => {
    expect(getMergeQueueStateMessage("awaiting-checks").message).toBe(
      "Waiting for merge queue checks.",
    );
    expect(getMergeQueueStateMessage("awaiting_checks").message).toBe(
      "Waiting for merge queue checks.",
    );
    expect(getMergeQueueStateMessage("mergeable").message).toBe("Ready to merge from queue.");
    expect(getMergeQueueStateMessage("locked").message).toBe("Queue entry locked while merging.");
    expect(getMergeQueueStateMessage("unmergeable").message).toBe("Queue entry cannot be merged.");
    expect(getMergeQueueStateMessage("queued").message).toBe("Queued for merge.");

    expect(getMergeQueueRemovalMessage("checks_failed", "label").message).toBe(
      "Removed from merge queue: checks failed",
    );
    expect(getMergeQueueRemovalMessage("merge-conflict", "sentence").message).toBe(
      "Removed from merge queue: merge conflict.",
    );
    expect(getMergeQueueRemovalMessage("manual", "sentence").message).toBe(
      "Removed from merge queue.",
    );
  });
});
