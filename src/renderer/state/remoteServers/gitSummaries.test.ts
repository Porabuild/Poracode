import { beforeEach, describe, expect, it } from "vitest";
import type { GitStatusResult, Project, Thread } from "@/shared/contracts";
import { emptyGitStateSnapshot } from "@/shared/gitState";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { clearRemoteGitState, syncRemoteGitStateSnapshot } from "./gitState";
import { clearRemoteGitSummaries, syncRemoteGitSummaries } from "./gitSummaries";

const project: Project = {
  id: "remote-project",
  remoteId: "project-1",
  remoteServerId: "desktop-1",
  name: "Remote project",
  location: { kind: "posix", path: "/repo", remoteServerId: "desktop-1" },
  createdAt: "2026-08-01T00:00:00.000Z",
};

const thread = {
  id: "remote-thread",
  remoteId: "thread-1",
  remoteServerId: "desktop-1",
  projectId: project.id,
  worktreePath: "/repo/worktree",
  worktreeBranch: "feature/test",
  archived: false,
} as Thread;

const mainThread = {
  id: "remote-main-thread",
  remoteId: "thread-main",
  remoteServerId: "desktop-1",
  projectId: project.id,
  archived: false,
} as Thread;

function status(overrides: Partial<GitStatusResult> = {}): GitStatusResult {
  return {
    isRepo: true,
    branch: "feature/test",
    tracking: "origin/feature/test",
    hasRemote: true,
    remoteInfo: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    totalInsertions: 0,
    totalDeletions: 0,
    ...overrides,
  };
}

describe("syncRemoteGitSummaries", () => {
  beforeEach(() => {
    useAppStore.setState({ projects: [project], threads: [thread] });
    useGitStore.setState({ statuses: {}, worktreeStatuses: {} });
    clearRemoteGitSummaries();
  });

  it("applies a newer host summary without discarding cached detailed files", () => {
    useGitStore.getState().setWorktreeStatus(thread.worktreePath!, status());

    syncRemoteGitSummaries("desktop-1", {
      "thread-1": {
        isRepo: true,
        branch: "feature/test",
        totalInsertions: 6,
        totalDeletions: 1,
        ahead: 0,
        behind: 0,
        pr: null,
      },
    });

    expect(useGitStore.getState().worktreeStatuses[thread.worktreePath!]).toMatchObject({
      unstaged: [],
      detail: "summary",
      totalInsertions: 6,
      totalDeletions: 1,
    });
  });

  it("keeps the host's fetch problem from the summary and clears it when the host does", () => {
    const problem = {
      remote: "origin",
      message: "fatal: unreachable",
      failedAt: "2026-12-06T10:00:00.000Z",
    };
    useGitStore.getState().setWorktreeStatus(thread.worktreePath!, status({ ahead: 1 }));
    const summary = {
      isRepo: true,
      branch: "feature/test",
      totalInsertions: 0,
      totalDeletions: 0,
      ahead: 1,
      behind: 0,
      pr: null,
    };

    syncRemoteGitSummaries("desktop-1", {
      "thread-1": { ...summary, remoteFetchProblem: problem },
    });
    expect(
      useGitStore.getState().worktreeStatuses[thread.worktreePath!]?.remoteFetchProblem,
    ).toEqual(problem);

    syncRemoteGitSummaries("desktop-1", { "thread-1": summary });
    expect(
      useGitStore.getState().worktreeStatuses[thread.worktreePath!]?.remoteFetchProblem,
    ).toBeUndefined();
  });

  it("creates an immediately displayable status from the first host summary", () => {
    syncRemoteGitSummaries("desktop-1", {
      "thread-1": {
        isRepo: true,
        branch: "feature/test",
        totalInsertions: 9,
        totalDeletions: 4,
        ahead: 2,
        behind: 1,
        pr: null,
      },
    });

    expect(useGitStore.getState().worktreeStatuses[thread.worktreePath!]).toMatchObject({
      detail: "summary",
      isRepo: true,
      branch: "feature/test",
      staged: [],
      unstaged: [],
      ahead: 2,
      behind: 1,
      totalInsertions: 9,
      totalDeletions: 4,
    });
  });

  it("preserves main-branch totals and full detail across consecutive summaries", () => {
    useAppStore.setState({ projects: [project], threads: [mainThread] });
    useGitStore
      .getState()
      .setStatus(project.id, status({ branch: "main", totalInsertions: 12, totalDeletions: 4 }));

    const summary = {
      isRepo: true,
      branch: "main",
      totalInsertions: 12,
      totalDeletions: 4,
      ahead: 0,
      behind: 0,
      pr: null,
    };
    syncRemoteGitSummaries("desktop-1", { "thread-main": summary });
    expect(useGitStore.getState().statuses[project.id]).toMatchObject({
      totalInsertions: 12,
      totalDeletions: 4,
    });

    syncRemoteGitSummaries("desktop-1", { "thread-main": { ...summary, ahead: 2 } });
    expect(useGitStore.getState().statuses[project.id]).toMatchObject({
      ahead: 2,
      totalInsertions: 12,
      totalDeletions: 4,
    });

    // A full main-project status whose file totals match the summary keeps
    // detail undefined instead of being downgraded to a summary poll.
    const unstaged = [
      { path: "src/changed.ts", status: "M", staged: false, insertions: 12, deletions: 4 },
    ];
    useGitStore
      .getState()
      .setStatus(
        project.id,
        status({ branch: "main", unstaged, totalInsertions: 12, totalDeletions: 4 }),
      );

    syncRemoteGitSummaries("desktop-1", { "thread-main": { ...summary, ahead: 3 } });
    const matched = useGitStore.getState().statuses[project.id]!;
    expect(matched.detail).toBeUndefined();
    expect(matched).toMatchObject({ ahead: 3, totalInsertions: 12, totalDeletions: 4 });
  });

  it("keeps a full cached status when summary totals match its files", () => {
    const unstaged = [
      {
        path: "src/changed.ts",
        status: "M",
        staged: false,
        insertions: 6,
        deletions: 1,
      },
    ];
    useGitStore
      .getState()
      .setWorktreeStatus(
        thread.worktreePath!,
        status({ unstaged, totalInsertions: 6, totalDeletions: 1 }),
      );

    syncRemoteGitSummaries("desktop-1", {
      "thread-1": {
        isRepo: true,
        branch: "feature/test",
        totalInsertions: 6,
        totalDeletions: 1,
        ahead: 1,
        behind: 0,
        pr: null,
      },
    });

    const result = useGitStore.getState().worktreeStatuses[thread.worktreePath!];
    expect(result?.detail).toBeUndefined();
    expect(result?.ahead).toBe(1);
  });

  it("updates summary metadata when aggregate counts match the detailed files", () => {
    const unstaged = [
      {
        path: "src/changed.ts",
        status: "M",
        staged: false,
        insertions: 6,
        deletions: 1,
      },
    ];
    useGitStore
      .getState()
      .setWorktreeStatus(
        thread.worktreePath!,
        status({ unstaged, totalInsertions: 6, totalDeletions: 1, behind: 2 }),
      );

    syncRemoteGitSummaries("desktop-1", {
      "thread-1": {
        isRepo: true,
        branch: "feature/test",
        totalInsertions: 6,
        totalDeletions: 1,
        ahead: 1,
        behind: 0,
        pr: null,
      },
    });

    expect(useGitStore.getState().worktreeStatuses[thread.worktreePath!]).toMatchObject({
      unstaged,
      ahead: 1,
      behind: 0,
      totalInsertions: 6,
      totalDeletions: 1,
    });
  });

  it("does not let a re-sent unchanged summary overwrite a newer direct status read", () => {
    const staleSummary = {
      isRepo: true,
      branch: "feature/test",
      totalInsertions: 21,
      totalDeletions: 32,
      ahead: 0,
      behind: 0,
      pr: null,
    };
    syncRemoteGitSummaries("desktop-1", { "thread-1": staleSummary });
    expect(useGitStore.getState().worktreeStatuses[thread.worktreePath!]).toMatchObject({
      totalInsertions: 21,
      totalDeletions: 32,
    });

    // The panel reads the worktree directly after a commit cleaned it.
    useGitStore.getState().setWorktreeStatus(thread.worktreePath!, status({ detail: "full" }));

    // A later broadcast or catalog page re-sends the same host summary.
    syncRemoteGitSummaries("desktop-1", { "thread-1": staleSummary });
    expect(useGitStore.getState().worktreeStatuses[thread.worktreePath!]).toMatchObject({
      detail: "full",
      totalInsertions: 0,
      totalDeletions: 0,
    });

    // A summary that actually changed is still applied.
    syncRemoteGitSummaries("desktop-1", {
      "thread-1": { ...staleSummary, totalInsertions: 3, totalDeletions: 1 },
    });
    expect(useGitStore.getState().worktreeStatuses[thread.worktreePath!]).toMatchObject({
      totalInsertions: 3,
      totalDeletions: 1,
    });
  });

  it("re-applies an unchanged summary when the store lost the status or the connection reset", () => {
    const summary = {
      isRepo: true,
      branch: "feature/test",
      totalInsertions: 5,
      totalDeletions: 2,
      ahead: 0,
      behind: 0,
      pr: null,
    };
    syncRemoteGitSummaries("desktop-1", { "thread-1": summary });
    useGitStore.getState().clearWorktreeStatus(thread.worktreePath!);
    syncRemoteGitSummaries("desktop-1", { "thread-1": summary });
    expect(useGitStore.getState().worktreeStatuses[thread.worktreePath!]?.totalInsertions).toBe(5);

    useGitStore.getState().setWorktreeStatus(thread.worktreePath!, status({ detail: "full" }));
    clearRemoteGitState("desktop-1");
    syncRemoteGitSummaries("desktop-1", { "thread-1": summary });
    expect(useGitStore.getState().worktreeStatuses[thread.worktreePath!]?.totalInsertions).toBe(5);

    // Host restart signaled by a new snapshot epoch also resets applied summaries.
    syncRemoteGitStateSnapshot("desktop-1", emptyGitStateSnapshot(), "epoch-1");
    useGitStore.getState().setWorktreeStatus(thread.worktreePath!, status({ detail: "full" }));
    syncRemoteGitStateSnapshot("desktop-1", emptyGitStateSnapshot(), "epoch-2");
    syncRemoteGitSummaries("desktop-1", { "thread-1": summary });
    expect(useGitStore.getState().worktreeStatuses[thread.worktreePath!]?.totalInsertions).toBe(5);

    // Removing a thread prunes its remembered summary so re-adding it re-applies cleanly.
    useAppStore.setState({ projects: [project], threads: [] });
    syncRemoteGitSummaries("desktop-1", {});
    useAppStore.setState({ projects: [project], threads: [thread] });
    useGitStore.getState().setWorktreeStatus(thread.worktreePath!, status({ detail: "full" }));
    syncRemoteGitSummaries("desktop-1", { "thread-1": summary });
    expect(useGitStore.getState().worktreeStatuses[thread.worktreePath!]?.totalInsertions).toBe(5);
  });
});
