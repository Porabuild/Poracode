import { describe, expect, it } from "vitest";
import type { GitStatusResult } from "./contracts";
import {
  applyGitStatePatch,
  mergedPrBasePullRemote,
  emptyGitStateSnapshot,
  gitProjectKey,
  gitTargetKey,
  pullRequestBranchKey,
  pullRequestKey,
  gitStatePatchSchema,
  gitStateSnapshotSchema,
} from "./gitState";

describe("git state references", () => {
  it("accepts pre-upgrade snapshots without polling metadata and round-trips additive host problems", () => {
    const old = {
      ...emptyGitStateSnapshot(),
      projects: {
        legacy: { ref: { hostId: "host", projectId: "project" }, refreshedAt: "before" },
      },
    };
    expect(gitStateSnapshotSchema.parse(old)).toEqual(old);
    const current = applyGitStatePatch(old, {
      revision: 1,
      projects: {
        legacy: {
          ...old.projects.legacy,
          githubPollingProblem: { kind: "authentication", executionHost: "host", retryAt: "later" },
        },
      },
    });
    expect(gitStateSnapshotSchema.parse(current).projects.legacy?.githubPollingProblem?.kind).toBe(
      "authentication",
    );
  });
  it("namespaces project, target, branch, and PR identities by host", () => {
    const project = { hostId: "host-a", projectId: "project-a" };
    expect(gitProjectKey(project)).not.toBe(
      gitProjectKey({ hostId: "host-b", projectId: "project-a" }),
    );
    expect(gitTargetKey(project)).not.toBe(
      gitTargetKey({ ...project, worktreePath: "/repo/worktree" }),
    );
    expect(pullRequestBranchKey(project, "feature/a")).not.toBe(
      pullRequestBranchKey(project, "feature/b"),
    );
    expect(pullRequestKey({ ...project, prNumber: 42 })).not.toBe(
      pullRequestKey({ ...project, prNumber: 43 }),
    );
  });

  it("does not collide when key parts contain separators", () => {
    expect(
      gitTargetKey({
        hostId: "host\u0000project",
        projectId: "a",
        worktreePath: "/worktree",
      }),
    ).not.toBe(
      gitTargetKey({
        hostId: "host",
        projectId: "project\u0000a",
        worktreePath: "/worktree",
      }),
    );
  });
});

describe("applyGitStatePatch", () => {
  it("applies normalized upserts and removals in revision order", () => {
    const projectRef = { hostId: "host-a", projectId: "project-a" };
    const projectKey = gitProjectKey(projectRef);
    const prKey = pullRequestKey({ ...projectRef, prNumber: 42 });
    const branchKey = pullRequestBranchKey(projectRef, "feature/a");
    const now = "2026-07-28T12:00:00.000Z";
    const project = { ref: projectRef, refreshedAt: now };
    const pr = {
      ref: { ...projectRef, prNumber: 42 },
      data: {
        number: 42,
        state: "open" as const,
        title: "Unify PR state",
        url: "https://example.test/pull/42",
        baseBranch: "main",
        isDraft: false,
        updatedAt: now,
      },
      freshness: { core: now },
    };

    const first = applyGitStatePatch(emptyGitStateSnapshot(), {
      revision: 1,
      projects: { [projectKey]: project },
      pullRequests: { [prKey]: pr },
      pullRequestKeyByBranch: { [branchKey]: prKey },
    });
    expect(first.projects[projectKey]).toBe(project);
    expect(first.pullRequests[prKey]).toBe(pr);
    expect(first.pullRequestKeyByBranch[branchKey]).toBe(prKey);

    const stale = applyGitStatePatch(first, {
      revision: 1,
      removePullRequests: [prKey],
    });
    expect(stale).toBe(first);

    const removed = applyGitStatePatch(first, {
      revision: 2,
      removePullRequests: [prKey],
      pullRequestKeyByBranch: { [branchKey]: null },
    });
    expect(removed.pullRequests[prKey]).toBeUndefined();
    expect(removed.pullRequestKeyByBranch[branchKey]).toBeUndefined();
  });
});

describe("mergedPrBasePullRemote", () => {
  const cleanBaseStatus: GitStatusResult = {
    isRepo: true,
    branch: "main",
    tracking: "origin/main",
    hasRemote: true,
    remoteInfo: null,
    ahead: 0,
    behind: 1,
    staged: [],
    unstaged: [],
    totalInsertions: 0,
    totalDeletions: 0,
  };

  it("a clean base checkout tracking origin/main", () => {
    expect(mergedPrBasePullRemote(cleanBaseStatus, "main")).toEqual("origin");
  });

  it.each<[string, Partial<GitStatusResult>]>([
    ["a checkout on another branch", { branch: "feature" }],
    ["a checkout with no remote", { hasRemote: false }],
    ["an empty tracking string", { tracking: "" }],
    ["a checkout one commit ahead", { ahead: 1 }],
    [
      "a checkout with one staged change",
      {
        staged: [{ path: "a.ts", status: "modified", staged: false, insertions: 1, deletions: 0 }],
      },
    ],
    [
      "a checkout with one unstaged change",
      {
        unstaged: [
          { path: "b.ts", status: "modified", staged: false, insertions: 1, deletions: 0 },
        ],
      },
    ],
    ["a checkout with a merge in progress", { mergeInProgress: true }],
    ["tracking without a remote separator", { tracking: "main" }],
  ])("%s", (_name, overrides) => {
    expect(mergedPrBasePullRemote({ ...cleanBaseStatus, ...overrides }, "main")).toEqual(null);
  });

  it("tracking u/release/next on a clean base checkout", () => {
    expect(
      mergedPrBasePullRemote(
        { ...cleanBaseStatus, branch: "release/next", tracking: "u/release/next" },
        "release/next",
      ),
    ).toEqual("u");
  });

  it("tracking with a leading remote separator", () => {
    expect(mergedPrBasePullRemote({ ...cleanBaseStatus, tracking: "/main" }, "main")).toEqual(null);
  });

  it("a checkout with full merge status and an unmerged file", () => {
    const status: GitStatusResult = {
      ...cleanBaseStatus,
      detail: "full",
      headSha: "0123456789abcdef0123456789abcdef01234567",
      mergeInProgress: true,
      mergeMessage: "Merge branch 'feature'",
      // Git status reports unmerged entries separately from staged and unstaged changes.
      conflictFiles: [{ path: "a.ts", status: "U", staged: false, insertions: 4, deletions: 1 }],
    };
    expect(mergedPrBasePullRemote(status, "main")).toEqual(null);
  });

  it("keeps merged PR detection null for a base checkout with a staged change", () => {
    const status: GitStatusResult = {
      ...cleanBaseStatus,
      staged: [{ path: "a.ts", status: "M", staged: true, insertions: 0, deletions: 0 }],
    };
    expect(status.staged).toEqual([
      { path: "a.ts", status: "M", staged: true, insertions: 0, deletions: 0 },
    ]);
    expect(mergedPrBasePullRemote(status, "main")).toEqual(null);
  });
});

it("accepts older Git patches and never persists file invalidations", () => {
  const old = { revision: 1, targets: {} };
  expect(gitStatePatchSchema.parse(old)).toEqual(old);
  const patch = gitStatePatchSchema.parse({
    ...old,
    treeChanged: { hostId: "host", projectId: "p" },
  });
  expect(applyGitStatePatch(emptyGitStateSnapshot(), patch)).not.toHaveProperty("treeChanged");
  expect(gitStatePatchSchema.safeParse({ ...old, treeChanged: {} }).success).toBe(false);
});
