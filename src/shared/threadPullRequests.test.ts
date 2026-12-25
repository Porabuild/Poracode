import { describe, expect, it } from "vitest";
import {
  dedupeThreadPullRequests,
  orderThreadPullRequestsForDisplay,
  resolveThreadPullRequestBadge,
} from "./threadPullRequests";
import type { ThreadPullRequestLink } from "./contracts/threadPullRequest";

function link(
  overrides: Partial<ThreadPullRequestLink> & { number: number },
): ThreadPullRequestLink {
  return {
    projectId: "proj-1",
    repository: "Porabuild/Poracode",
    url: `https://github.com/Porabuild/Poracode/pull/${overrides.number}`,
    source: "created",
    title: `PR #${overrides.number}`,
    state: "open",
    isDraft: false,
    linkedAt: "2026-12-22T00:00:00.000Z",
    updatedAt: "2026-12-22T00:00:00.000Z",
    ...overrides,
  };
}

describe("threadPullRequests", () => {
  it("deduplicates by project, lowercased repository, and PR number", () => {
    const result = dedupeThreadPullRequests([
      link({
        number: 10,
        repository: "Acme/Repo",
        title: "old",
        updatedAt: "2026-12-22T01:00:00.000Z",
      }),
      link({
        number: 10,
        repository: "acme/repo",
        title: "new",
        updatedAt: "2026-12-22T02:00:00.000Z",
      }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0]?.title).toBe("new");
  });

  it("marks requested changes as needing attention even when checks pass", () => {
    const badge = resolveThreadPullRequestBadge([
      link({ number: 1, checksStatus: "SUCCESS", reviewDecision: "CHANGES_REQUESTED" }),
    ]);

    expect(badge?.tone).toBe("danger");
  });

  it("prioritizes queued over open, draft, merged, and closed for the badge", () => {
    const badge = resolveThreadPullRequestBadge([
      link({ number: 1, state: "merged" }),
      link({ number: 2, state: "open", checksStatus: "FAILURE" }),
      link({
        number: 3,
        state: "open",
        isInMergeQueue: true,
        mergeQueue: { state: "awaiting-checks", position: 1 },
      }),
    ]);

    expect(badge?.count).toBe(3);
    expect(badge?.primaryState).toBe("queued");
    expect(badge?.tone).toBe("queued");
    expect(badge?.isInMergeQueue).toBe(true);
    expect(badge?.primaryLink.number).toBe(3);
  });

  it("orders stacked PRs together with depth and active groups before merged and closed", () => {
    const ordered = orderThreadPullRequestsForDisplay([
      link({ number: 5, state: "closed", updatedAt: "2026-12-22T05:00:00.000Z" }),
      link({ number: 4, state: "merged", updatedAt: "2026-12-22T04:00:00.000Z" }),
      link({
        number: 2,
        state: "open",
        headBranch: "feat/part-2",
        baseBranch: "feat/part-1",
        updatedAt: "2026-12-22T03:00:00.000Z",
      }),
      link({
        number: 1,
        state: "open",
        isInMergeQueue: true,
        headBranch: "feat/part-1",
        baseBranch: "master",
        updatedAt: "2026-12-22T02:00:00.000Z",
      }),
    ]);

    expect(ordered.map((row) => [row.effective.number, row.depth, row.isInStack])).toEqual([
      [1, 0, true],
      [2, 1, true],
      [4, 0, false],
      [5, 0, false],
    ]);
  });
});
