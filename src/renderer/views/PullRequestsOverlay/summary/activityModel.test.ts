// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { PrDetails } from "@/shared/contracts";
import { buildActivity, filterActivity, type ActivityEntry } from "./activityModel";

const commentA = {
  kind: "comment",
  at: "2026-01-01",
  data: { id: "a", author: { login: "x" }, body: "", createdAt: "2026-01-01" },
} as const;
const commentB = {
  kind: "comment",
  at: "2026-01-02",
  data: { id: "b", author: { login: "x" }, body: "", createdAt: "2026-01-02" },
} as const;
const reviewR = {
  kind: "review",
  at: "2026-01-03",
  data: {
    id: "r",
    author: { login: "x" },
    state: "APPROVED",
    body: "",
    submittedAt: "2026-01-03",
  },
} as const;

describe("buildActivity", () => {
  it("orders comments and reviews oldest first", () => {
    const details: PrDetails = {
      source: {
        forge: "github",
        host: "https://github.com",
        repository: "owner/repo",
        remote: "origin",
        account: { forge: "github", host: "https://github.com", login: "viewer" },
        capabilities: {
          mergeMethods: ["merge", "squash", "rebase"],
          reviewDecisions: ["approve", "request-changes", "comment"],
          draft: true,
          reopen: true,
          updateBranch: true,
          rebaseBranch: true,
          edit: true,
          checks: true,
          reviewThreads: true,
          expectedHeadMerge: true,
          autoMerge: true,
          autoFix: true,
          adminMerge: true,
          labels: true,
          reviewRequests: true,
          convertToDraft: true,
          commitDiffs: true,
          reactions: ["+1", "-1", "laugh", "hooray", "confused", "heart", "rocket", "eyes"],
          reviewDrafts: true,
        },
      },
      number: 42,
      title: "Improve the overlay",
      body: "",
      author: { login: "author" },
      baseBranch: "main",
      headBranch: "feature/test",
      additions: 0,
      deletions: 0,
      changedFiles: 0,
      mergedAt: null,
      mergedBy: null,
      closedAt: null,
      commits: [],
      comments: [commentB.data, commentA.data],
      reviews: [reviewR.data],
      checks: [],
    };
    expect(buildActivity(details)).toEqual([commentA, commentB, reviewR]);
  });
});

describe("filterActivity", () => {
  it("reverses all entries for newest first", () => {
    const entries: ActivityEntry[] = [commentA, commentB, reviewR];
    expect(filterActivity(entries, "all", "newest")).toEqual([reviewR, commentB, commentA]);
  });

  it("keeps only comments oldest first", () => {
    const entries: ActivityEntry[] = [commentA, commentB, reviewR];
    expect(filterActivity(entries, "comments", "oldest")).toEqual([commentA, commentB]);
  });

  it("keeps only reviews oldest first", () => {
    const entries: ActivityEntry[] = [commentA, commentB, reviewR];
    expect(filterActivity(entries, "reviews", "oldest")).toEqual([reviewR]);
  });
});
