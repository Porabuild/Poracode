import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ForgeRepository,
  GitStatusResult,
  GhPollPullRequestsResult,
  GithubPollingProblem,
  PrData,
  PrDetails,
  Project,
} from "@/shared/contracts";
import {
  gitProjectKey,
  gitTargetKey,
  pullRequestBranchKey,
  pullRequestKey,
} from "@/shared/gitState";
import { buildWorktreeLocation } from "@/shared/worktree";
import {
  GIT_REPOSITORY_BUSY_CODE,
  GitProcessAdmissionRefusalError,
} from "@/shared/gitProcessAdmission";
import {
  GitStateService,
  MAX_CONCURRENT_PR_POLLS,
  MAX_CONCURRENT_RECONCILES,
  MAX_CONCURRENT_REMOTE_FETCHES,
  MAX_CONCURRENT_STATUS_READS,
  POST_FETCH_SIBLING_READ_COOLDOWN_MS,
  REMOTE_FETCH_REFUSAL_RETRY_MS,
  TRACKING_REF_RECONCILE_RETRY_MS,
  TRACKING_REF_RECONCILE_TERMINAL_RETRY_MS,
  TURN_REMOTE_FETCH_MIN_INTERVAL_MS,
  type GitStateExecutor,
  type GitStateServiceHooks,
  type GitStateServiceOptions,
} from "./GitStateService";

const project: Project = {
  id: "project-1",
  name: "Repo",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-07-28T00:00:00.000Z",
};

function status(branch = "feature/unified"): GitStatusResult {
  return {
    isRepo: true,
    branch,
    tracking: `origin/${branch}`,
    hasRemote: true,
    remoteInfo: {
      url: "git@github.com:poracode/repo.git",
      platform: "github",
      owner: "poracode",
      repo: "repo",
    },
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    totalInsertions: 0,
    totalDeletions: 0,
  };
}

function pr(overrides: Partial<PrData> = {}): PrData {
  return {
    number: 42,
    state: "open",
    title: "Unify Git state",
    url: "https://github.test/poracode/repo/pull/42",
    baseBranch: "main",
    isDraft: false,
    checksStatus: "PENDING",
    updatedAt: "2026-07-28T12:00:00.000Z",
    ...overrides,
  };
}

function details(conclusion = ""): PrDetails {
  return {
    number: 42,
    title: "Unify Git state",
    body: "",
    baseBranch: "main",
    headBranch: "feature/unified",
    additions: 12,
    deletions: 3,
    changedFiles: 4,
    commits: [],
    comments: [],
    reviews: [],
    checks: [{ name: "build", state: "IN_PROGRESS", conclusion }],
  };
}

function summary(overrides: Partial<PrData> = {}) {
  return {
    pr: pr(overrides),
    headBranch: "feature/unified",
    additions: 0,
    deletions: 0,
    repository: "poracode/repo",
    reviewRequested: false,
  };
}

function executor(): GitStateExecutor {
  return {
    ghPollPullRequests: vi.fn<GitStateExecutor["ghPollPullRequests"]>(async function (
      this: GitStateExecutor,
      input,
    ) {
      if (input.branch) {
        const data = await this.ghGetPrForBranch({
          projectLocation: input.projectLocation,
          branch: input.branch,
        });
        return { status: "ready", prs: data ? { [input.branch]: data } : {}, pullRequests: [] };
      }
      const result = await this.ghListPullRequests(input);
      return { status: "ready", prs: {}, ...result };
    }),
    gitFetch: vi.fn<GitStateExecutor["gitFetch"]>(async () => undefined),
    gitReconcileTrackingRef: vi.fn<GitStateExecutor["gitReconcileTrackingRef"]>(async () => ({
      changed: false,
      reason: "up-to-date",
    })),
    gitListWorktrees: vi.fn<GitStateExecutor["gitListWorktrees"]>(async () => ({ worktrees: [] })),
    gitProjectSnapshot: vi.fn<GitStateExecutor["gitProjectSnapshot"]>(async () => ({
      status: status(),
      branches: { current: "feature/unified", branches: [] },
      worktrees: [],
      ghAvailable: true,
    })),
    getGitStatus: vi.fn<GitStateExecutor["getGitStatus"]>(async () => status()),
    gitWorktreeStatusBatch: vi.fn<GitStateExecutor["gitWorktreeStatusBatch"]>(async () => ({
      statuses: {},
    })),
    gitGetWorktreeSourceBranch: vi.fn<GitStateExecutor["gitGetWorktreeSourceBranch"]>(async () => ({
      sourceBranch: "main",
      commitsAhead: 1,
      sourceAhead: 0,
    })),
    ghGetPrForBranch: vi.fn<GitStateExecutor["ghGetPrForBranch"]>(async () => pr()),
    ghGetPrDetails: vi.fn<GitStateExecutor["ghGetPrDetails"]>(async () => ({
      details: details(),
    })),
    ghGetPrFiles: vi.fn<GitStateExecutor["ghGetPrFiles"]>(async () => ({ files: [] })),
    ghGetPrDiff: vi.fn<GitStateExecutor["ghGetPrDiff"]>(async () => ({ diff: "" })),
    ghGetPrReviewComments: vi.fn<GitStateExecutor["ghGetPrReviewComments"]>(async () => ({
      threads: [],
      comments: [],
    })),
    ghListPullRequests: vi.fn<GitStateExecutor["ghListPullRequests"]>(async () => ({
      pullRequests: [],
      viewerLogin: "viewer",
    })),
  };
}

function createService(overrides: Partial<GitStateServiceOptions> = {}): {
  service: GitStateService;
  executor: GitStateExecutor;
  patches: ReturnType<typeof vi.fn<NonNullable<GitStateServiceOptions["onPatch"]>>>;
} {
  const fakeExecutor = executor();
  const patches = vi.fn<NonNullable<GitStateServiceOptions["onPatch"]>>();
  return {
    executor: fakeExecutor,
    patches,
    service: new GitStateService({
      hostId: "host-1",
      executor: fakeExecutor,
      getProject: (projectId) => (projectId === project.id ? project : null),
      getProjects: () => [project],
      onPatch: patches,
      now: () => new Date("2026-07-28T12:00:00.000Z"),
      ...overrides,
    }),
  };
}

describe("GitStateService", () => {
  it("keeps interested Git snapshots through ignore-only edits and refreshes unhinted events", async () => {
    const { service, executor: fakeExecutor } = createService();
    service.setInterests("client", [{ kind: "target", projectId: project.id }]);
    await vi.waitFor(() => expect(fakeExecutor.gitProjectSnapshot).toHaveBeenCalledTimes(1));
    await service.refreshInterests([{ kind: "target", projectId: project.id }]);
    vi.mocked(fakeExecutor.gitProjectSnapshot).mockClear();
    service.observeSupervisorEvent({
      type: "project-tree-changed",
      projectId: project.id,
      gitChanged: false,
    });
    await Promise.resolve();
    expect(fakeExecutor.gitProjectSnapshot).not.toHaveBeenCalled();
    service.observeSupervisorEvent({ type: "project-tree-changed", projectId: project.id });
    await vi.waitFor(() => expect(fakeExecutor.gitProjectSnapshot).toHaveBeenCalledTimes(1));
    await service.dispose();
  });

  it("re-reads a known worktree target on its watcher change after its interest ends", async () => {
    const worktreePath = "/repo/.worktrees/feature";
    const targetKey = gitTargetKey({ hostId: "host-1", projectId: project.id, worktreePath });
    const { service, executor: fakeExecutor } = createService();
    vi.mocked(fakeExecutor.getGitStatus).mockResolvedValue({
      ...status(),
      totalInsertions: 21,
      totalDeletions: 32,
    });
    await service.refreshTarget({ projectId: project.id, worktreePath });
    expect(service.getSnapshot().targets[targetKey]?.status?.totalInsertions).toBe(21);

    // An agent commits in the worktree while no client holds an interest in it.
    vi.mocked(fakeExecutor.getGitStatus).mockClear();
    vi.mocked(fakeExecutor.getGitStatus).mockResolvedValue(status());
    service.observeSupervisorEvent({ type: "git-changed", projectId: project.id, worktreePath });
    await vi.waitFor(() =>
      expect(service.getSnapshot().targets[targetKey]?.status).toMatchObject({
        totalInsertions: 0,
        totalDeletions: 0,
      }),
    );
    expect(fakeExecutor.getGitStatus).toHaveBeenCalledExactlyOnceWith({
      projectLocation: { kind: "posix", path: worktreePath },
    });

    // A checkout the snapshot does not serve is left alone.
    vi.mocked(fakeExecutor.getGitStatus).mockClear();
    service.observeSupervisorEvent({
      type: "project-tree-changed",
      projectId: project.id,
      worktreePath: "/repo/.worktrees/unknown",
    });
    await service.dispose();
    expect(fakeExecutor.getGitStatus).not.toHaveBeenCalled();
  });

  it("re-reads a known main checkout target on its watcher change when uninterested", async () => {
    const rootTargetKey = gitTargetKey({ hostId: "host-1", projectId: project.id });
    const projectKey = gitProjectKey({ hostId: "host-1", projectId: project.id });
    const { service, executor: fakeExecutor } = createService();
    vi.mocked(fakeExecutor.gitProjectSnapshot).mockResolvedValue({
      status: { ...status("main"), totalInsertions: 21, totalDeletions: 32 },
      branches: { current: "main", branches: [] },
      worktrees: [],
      ghAvailable: false,
    });
    await service.refreshProject(project.id);
    expect(service.getSnapshot().targets[rootTargetKey]?.status?.totalInsertions).toBe(21);
    expect(service.getSnapshot().projects[projectKey]?.status?.totalInsertions).toBe(21);

    // An agent commits in the main checkout while no client holds a root interest.
    vi.mocked(fakeExecutor.getGitStatus).mockResolvedValue(status("main"));
    service.observeSupervisorEvent({ type: "git-changed", projectId: project.id });
    await vi.waitFor(() =>
      expect(service.getSnapshot().targets[rootTargetKey]?.status).toMatchObject({
        totalInsertions: 0,
        totalDeletions: 0,
      }),
    );
    expect(service.getSnapshot().projects[projectKey]?.status).toMatchObject({
      totalInsertions: 0,
      totalDeletions: 0,
    });
    expect(fakeExecutor.getGitStatus).toHaveBeenCalledExactlyOnceWith({
      projectLocation: project.location,
    });
    await service.dispose();
  });

  it("coalesces mid-read watcher changes, recovers from errors, and skips interested targets", async () => {
    const worktreePath = "/repo/.worktrees/feature";
    const targetKey = gitTargetKey({ hostId: "host-1", projectId: project.id, worktreePath });
    const { service, executor: fakeExecutor } = createService();
    vi.mocked(fakeExecutor.getGitStatus).mockResolvedValue({
      ...status("feature/a"),
      totalInsertions: 10,
      totalDeletions: 4,
    });
    await service.refreshTarget({ projectId: project.id, worktreePath });

    // Coalesce two watcher events arriving while the first background read is in flight.
    let resolveFirst!: (value: GitStatusResult) => void;
    const firstRead = new Promise<GitStatusResult>((resolve) => {
      resolveFirst = resolve;
    });
    vi.mocked(fakeExecutor.getGitStatus)
      .mockReset()
      .mockReturnValueOnce(firstRead)
      .mockResolvedValueOnce({ ...status("feature/b"), totalInsertions: 0, totalDeletions: 0 });
    service.observeSupervisorEvent({ type: "git-changed", projectId: project.id, worktreePath });
    service.observeSupervisorEvent({ type: "git-changed", projectId: project.id, worktreePath });
    service.observeSupervisorEvent({ type: "git-changed", projectId: project.id, worktreePath });
    resolveFirst({ ...status("feature/a"), totalInsertions: 5, totalDeletions: 1 });
    await vi.waitFor(() =>
      expect(service.getSnapshot().targets[targetKey]?.status).toMatchObject({
        branch: "feature/b",
        totalInsertions: 0,
        totalDeletions: 0,
      }),
    );
    expect(fakeExecutor.getGitStatus).toHaveBeenCalledTimes(2);
    // Branch change resets stale pullRequestKey to null when the new branch has no cached PR.
    expect(service.getSnapshot().targets[targetKey]?.pullRequestKey).toBeNull();

    // Rejection cleans up in-flight tracking so a subsequent watcher event still runs.
    vi.mocked(fakeExecutor.getGitStatus)
      .mockReset()
      .mockRejectedValueOnce(new Error("git index.lock"))
      .mockResolvedValueOnce({ ...status("feature/b"), totalInsertions: 3, totalDeletions: 1 });
    service.observeSupervisorEvent({ type: "git-changed", projectId: project.id, worktreePath });
    await vi.waitFor(() => expect(fakeExecutor.getGitStatus).toHaveBeenCalledTimes(1));
    service.observeSupervisorEvent({ type: "git-changed", projectId: project.id, worktreePath });
    await vi.waitFor(() =>
      expect(service.getSnapshot().targets[targetKey]?.status?.totalInsertions).toBe(3),
    );

    // Active target interest suppresses the duplicate background watcher read.
    vi.mocked(fakeExecutor.getGitStatus).mockResolvedValue(status("feature/b"));
    service.setInterests("client-1", [{ kind: "target", projectId: project.id, worktreePath }]);
    await vi.waitFor(() =>
      expect(service.getSnapshot().targets[targetKey]?.status?.totalInsertions).toBe(0),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    vi.mocked(fakeExecutor.getGitStatus).mockClear();
    service.observeSupervisorEvent({ type: "git-changed", projectId: project.id, worktreePath });
    await vi.waitFor(() => expect(fakeExecutor.getGitStatus).toHaveBeenCalledTimes(1));
    await service.dispose();
    expect(fakeExecutor.getGitStatus).toHaveBeenCalledTimes(1);
  });

  it("drops a watcher-driven status read if the project is removed mid-read", async () => {
    const worktreePath = "/repo/.worktrees/feature";
    let currentProject: Project | null = project;
    const onPatch = vi.fn<() => void>();
    const { service, executor: fakeExecutor } = createService({
      getProject: (id) => (id === project.id ? currentProject : null),
      onPatch,
    });
    vi.mocked(fakeExecutor.getGitStatus).mockResolvedValue({
      ...status(),
      totalInsertions: 9,
      totalDeletions: 2,
    });
    await service.refreshTarget({ projectId: project.id, worktreePath });
    onPatch.mockClear();

    let resolveRead!: (value: GitStatusResult) => void;
    vi.mocked(fakeExecutor.getGitStatus).mockReturnValueOnce(
      new Promise<GitStatusResult>((resolve) => {
        resolveRead = resolve;
      }),
    );
    service.observeSupervisorEvent({ type: "git-changed", projectId: project.id, worktreePath });
    await vi.waitFor(() => expect(fakeExecutor.getGitStatus).toHaveBeenCalledTimes(2));
    currentProject = null;
    resolveRead(status());
    await service.dispose();
    expect(onPatch).not.toHaveBeenCalled();
  });

  it("repairs links on Git watcher changes without client interests", async () => {
    const observe = vi.fn<(worktrees: unknown) => boolean>(() => true);
    const { service, executor: fakeExecutor } = createService({
      beginWorktreeObservation: () => observe,
    });
    service.observeSupervisorEvent({ type: "git-changed", projectId: project.id });
    await vi.waitFor(() => expect(observe).toHaveBeenCalledExactlyOnceWith([]));
    service.observeSupervisorEvent({ type: "project-tree-changed", projectId: project.id });
    await service.dispose();
    expect(fakeExecutor.gitListWorktrees).toHaveBeenCalledTimes(1);
    expect(fakeExecutor.gitProjectSnapshot).not.toHaveBeenCalled();
  });
  it.each(["snapshot", "registry"])(
    "discards superseded registry data from a %s without discarding unrelated status",
    async (kind) => {
      const beginWorktreeObservation = vi.fn<
        NonNullable<GitStateServiceOptions["beginWorktreeObservation"]>
      >(() => () => false);
      const { service, patches } = createService({ beginWorktreeObservation });
      if (kind === "snapshot") await service.refreshProject(project.id);
      else
        await service.refreshInterests([
          { kind: "target", projectId: project.id, worktreePath: "/repo/wt" },
        ]);
      const projects = Object.values(service.getSnapshot().projects);
      expect(projects.map((entry) => entry.status)).toEqual(kind === "registry" ? [] : [status()]);
      expect(
        patches.mock.calls
          .flatMap(([patch]) => Object.values(patch.projects ?? {}))
          .every((entry) => entry.worktrees === undefined),
      ).toBe(true);
      await service.dispose();
    },
  );
  it.each([false, true])(
    "preserves root status for mixed root/worktree interests (rootFirst=%s)",
    async (rootFirst) => {
      const observe = vi.fn<(worktrees: unknown) => boolean>(() => true);
      const { service, executor: fakeExecutor } = createService({
        beginWorktreeObservation: () => observe,
      });
      const interests = [
        { kind: "target" as const, projectId: project.id },
        { kind: "target" as const, projectId: project.id, worktreePath: "/repo/wt" },
      ];
      await service.refreshInterests(rootFirst ? interests : interests.reverse());
      expect(fakeExecutor.gitListWorktrees).not.toHaveBeenCalled();
      expect(fakeExecutor.gitProjectSnapshot).toHaveBeenCalledTimes(1);
      expect(Object.values(service.getSnapshot().projects)[0]?.status).toEqual(status());
      expect(
        service.getSnapshot().targets[gitTargetKey({ hostId: "host-1", projectId: project.id })]
          ?.status,
      ).toEqual(status());
      await service.dispose();
    },
  );
  it("refreshes the registry once for clients interested only in linked worktrees", async () => {
    const observe = vi.fn<(worktrees: unknown) => boolean>(() => true);
    const { service, executor: fakeExecutor } = createService({
      beginWorktreeObservation: () => observe,
    });
    await service.refreshInterests([
      { kind: "target", projectId: project.id, worktreePath: "/repo/wt-a" },
      { kind: "target", projectId: project.id, worktreePath: "/repo/wt-b" },
    ]);
    expect(fakeExecutor.gitListWorktrees).toHaveBeenCalledExactlyOnceWith({
      projectLocation: project.location,
    });
    expect(fakeExecutor.gitProjectSnapshot).not.toHaveBeenCalled();
    expect(observe).toHaveBeenCalledExactlyOnceWith([]);
    await service.dispose();
  });

  it("reconciles saved worktree links only from fresh reads, never cached notifications", async () => {
    const observe = vi.fn<(worktrees: unknown) => boolean>(() => true);
    const { service } = createService({ beginWorktreeObservation: () => observe });
    await service.refreshProject(project.id);
    expect(observe).toHaveBeenCalledExactlyOnceWith([]);
    service.observeSupervisorEvent({
      type: "github-polling-status",
      projectLocation: project.location,
      problem: { kind: "authentication", executionHost: "host", retryAt: "later" },
    });
    expect(observe).toHaveBeenCalledTimes(1);
    await service.dispose();
  });

  it("discards a worktree snapshot if the project moved during the read", async () => {
    let currentProject = project;
    const {
      service,
      executor: fakeExecutor,
      patches,
    } = createService({ getProject: () => currentProject });
    const pending =
      Promise.withResolvers<Awaited<ReturnType<GitStateExecutor["gitProjectSnapshot"]>>>();
    vi.mocked(fakeExecutor.gitProjectSnapshot).mockReturnValueOnce(pending.promise);
    const refresh = service.refreshProject(project.id);
    currentProject = { ...project, location: { kind: "posix", path: "/moved-repo" } };
    pending.resolve({ status: null, branches: null, worktrees: [], ghAvailable: false });
    await refresh;
    expect(patches).not.toHaveBeenCalled();
    await service.dispose();
  });

  it("publishes recovery from direct client polling before unrelated host patches", async () => {
    const { service, patches } = createService();
    const event = {
      type: "github-polling-status" as const,
      projectLocation: project.location,
      problem: { kind: "authentication" as const, executionHost: "host", retryAt: "later" },
    };
    service.observeSupervisorEvent(event);
    expect(Object.values(service.getSnapshot().projects)[0]?.githubPollingProblem).toEqual(
      event.problem,
    );
    service.observeSupervisorEvent({ ...event, problem: null });
    await service.refreshTarget({ projectId: project.id, worktreePath: "/repo/wt" });
    expect(Object.values(service.getSnapshot().projects)[0]?.githubPollingProblem).toBeNull();
    expect(patches).toHaveBeenCalled();
    await service.dispose();
  });

  it("releases review bundle bytes when the last interested client goes away", async () => {
    const { service, executor: fakeExecutor } = createService();
    fakeExecutor.ghGetPrFiles = vi.fn<GitStateExecutor["ghGetPrFiles"]>(async () => ({
      files: [{ path: "src/a.ts", additions: 1, deletions: 1 }],
    }));
    fakeExecutor.ghGetPrDiff = vi.fn<GitStateExecutor["ghGetPrDiff"]>(async () => ({
      diff: "diff --git a/src/a.ts b/src/a.ts",
    }));
    service.applyObservedPullRequest({ projectId: project.id, headBranch: "feature" }, pr());
    await service.refreshPullRequestReviewBundle({ projectId: project.id, prNumber: pr().number });
    const key = pullRequestKey({
      hostId: "host-1",
      projectId: project.id,
      prNumber: pr().number,
    });
    expect(service.getSnapshot().pullRequests[key]?.diff).toContain("diff --git");

    service.setInterests("client", [
      {
        kind: "pull-request",
        projectId: project.id,
        prNumber: pr().number,
        includeReviewBundle: true,
      },
    ]);
    await vi.waitFor(() => expect(fakeExecutor.ghGetPrFiles).toHaveBeenCalledTimes(2));
    expect(service.getSnapshot().pullRequests[key]?.files).toHaveLength(1);

    service.clearInterests("client");
    expect(service.getSnapshot().pullRequests[key]).toMatchObject({
      files: undefined,
      diff: undefined,
      reviewThreads: undefined,
      freshness: {
        files: undefined,
        diff: undefined,
        reviewThreads: undefined,
      },
    });
    await service.dispose();
  });

  it("does not publish a review bundle after its last interested client leaves mid-fetch", async () => {
    const { service, executor: fakeExecutor } = createService();
    await service.refreshPullRequestForBranch(project.id, "feature/unified");
    const diff = Promise.withResolvers<{ diff: string }>();
    vi.mocked(fakeExecutor.ghGetPrDetails).mockResolvedValue({ details: details(), pr: pr() });
    vi.mocked(fakeExecutor.ghGetPrDiff).mockReturnValue(diff.promise);
    service.setInterests("client", [
      {
        kind: "pull-request",
        projectId: project.id,
        prNumber: pr().number,
        includeReviewBundle: true,
      },
    ]);
    await vi.waitFor(() => expect(fakeExecutor.ghGetPrDiff).toHaveBeenCalledOnce());
    const refreshing = service.refreshPullRequestReviewBundle({
      projectId: project.id,
      prNumber: pr().number,
    });
    service.clearInterests("client");
    diff.resolve({ diff: "late diff" });
    await refreshing;

    const key = pullRequestKey({
      hostId: "host-1",
      projectId: project.id,
      prNumber: pr().number,
    });
    const state = service.getSnapshot().pullRequests[key];
    expect(state?.files).toBeUndefined();
    expect(state?.diff).toBeUndefined();
    expect(state?.reviewThreads).toBeUndefined();
    expect(state?.freshness.files).toBeUndefined();
    expect(state?.freshness.diff).toBeUndefined();
    expect(state?.freshness.reviewThreads).toBeUndefined();
    await service.dispose();
  });

  it("recovers a cached branchless review bundle after its authentication backoff", async () => {
    const { service, executor: fakeExecutor } = createService();
    service.applyObservedPullRequest({ projectId: project.id, headBranch: "feature" }, pr());
    fakeExecutor.ghPollPullRequests = vi
      .fn<GitStateExecutor["ghPollPullRequests"]>()
      .mockResolvedValueOnce({
        status: "blocked",
        problem: { kind: "authentication", executionHost: "host", retryAt: "2000-01-01T00:00:00Z" },
      })
      .mockResolvedValue({ status: "ready", prs: {}, pullRequests: [] });
    await service.refreshProjectPullRequests(project.id);
    await service.refreshPullRequestReviewBundle({ projectId: project.id, prNumber: pr().number });
    expect(fakeExecutor.ghPollPullRequests).toHaveBeenCalledTimes(2);
    expect(fakeExecutor.ghGetPrFiles).toHaveBeenCalledOnce();
    expect(Object.values(service.getSnapshot().projects)[0]?.githubPollingProblem).toBeNull();
    await service.dispose();
  });
  it("preserves stale PR associations and publishes a deduplicated problem until a successful empty read", async () => {
    const { service, executor: fakeExecutor, patches } = createService();
    await service.refreshPullRequestForBranch(project.id, "feature");
    const previous = service.getSnapshot();
    const problem = {
      kind: "authentication" as const,
      executionHost: "remote-host / WSL Ubuntu",
      retryAt: "2026-07-28T12:01:00.000Z",
    };
    vi.mocked(fakeExecutor.ghPollPullRequests).mockResolvedValue({ status: "blocked", problem });
    await service.refreshPullRequestForBranch(project.id, "feature");
    const blocked = service.getSnapshot();
    expect(blocked.pullRequestKeyByBranch).toEqual(previous.pullRequestKeyByBranch);
    expect(blocked.pullRequests).toEqual(previous.pullRequests);
    expect(Object.values(blocked.projects)[0]?.githubPollingProblem).toEqual(problem);
    const calls = patches.mock.calls.length;
    await service.refreshPullRequestForBranch(project.id, "feature");
    expect(patches).toHaveBeenCalledTimes(calls);
    await service.refreshPullRequestReviewBundle({
      projectId: project.id,
      prNumber: pr().number,
      branch: "feature",
    });
    expect(fakeExecutor.ghGetPrFiles).not.toHaveBeenCalled();
    vi.mocked(fakeExecutor.ghPollPullRequests).mockResolvedValue({
      status: "ready",
      prs: {},
      pullRequests: [],
    });
    await service.refreshPullRequestForBranch(project.id, "feature");
    expect(Object.values(service.getSnapshot().projects)[0]?.githubPollingProblem).toBeNull();
    expect(service.getSnapshot().pullRequestKeyByBranch).toEqual({});
    await service.dispose();
  });

  it("keeps unavailable first reads distinct from an empty PR list, without any attached client", async () => {
    const { service, executor: fakeExecutor } = createService();
    vi.mocked(fakeExecutor.ghPollPullRequests).mockResolvedValue({
      status: "blocked",
      problem: { kind: "authentication", executionHost: "server", retryAt: "later" },
    });
    await service.refreshProjectPullRequests(project.id);
    expect(service.getSnapshot().projectPullRequestLists).toEqual({});
    expect(
      Object.values(service.getSnapshot().projects)[0]?.githubPollingProblem?.executionHost,
    ).toBe("server");
    vi.mocked(fakeExecutor.ghPollPullRequests).mockResolvedValue({
      status: "ready",
      prs: {},
      pullRequests: [],
    });
    await service.refreshProjectPullRequests(project.id, { afterMutation: true });
    expect(fakeExecutor.ghPollPullRequests).toHaveBeenLastCalledWith({
      projectLocation: project.location,
      state: "open",
      retry: true,
    });
    expect(
      Object.values(service.getSnapshot().projectPullRequestLists)[0]?.pullRequestKeys,
    ).toEqual([]);
    await service.dispose();
  });
  beforeEach(() => {
    vi.useRealTimers();
  });

  it("joins a held snapshot and prevents post-dispose database reads and publication", async () => {
    const snapshot =
      Promise.withResolvers<Awaited<ReturnType<GitStateExecutor["gitProjectSnapshot"]>>>();
    const entered = Promise.withResolvers<void>();
    const getProject = vi.fn<GitStateServiceOptions["getProject"]>(() => project);
    const { service, executor: fakeExecutor, patches } = createService({ getProject });
    vi.mocked(fakeExecutor.gitProjectSnapshot).mockImplementation(() => {
      entered.resolve();
      return snapshot.promise;
    });
    const refreshing = service.refreshProject(project.id);
    await entered.promise;
    getProject.mockClear();
    let disposed = false;
    const disposal = Promise.resolve(service.dispose()).then(() => {
      disposed = true;
    });
    await Promise.resolve();
    expect.soft(disposed).toBe(false);
    snapshot.resolve({ status: status(), branches: null, worktrees: null, ghAvailable: true });
    await Promise.all([refreshing, disposal]);
    expect.soft(getProject).not.toHaveBeenCalled();
    expect.soft(fakeExecutor.ghGetPrForBranch).not.toHaveBeenCalled();
    expect.soft(patches).not.toHaveBeenCalled();
  });

  it.each(["success", "failure"])(
    "does not fan out after disposal during remote fetch %s",
    async (outcome) => {
      const fetch = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const getProject = vi.fn<GitStateServiceOptions["getProject"]>(() => project);
      const { service, executor: fakeExecutor, patches } = createService({ getProject });
      vi.mocked(fakeExecutor.gitFetch).mockImplementation(() => {
        entered.resolve();
        return fetch.promise;
      });
      const refreshing = service.refreshInterests([{ kind: "target", projectId: project.id }], {
        fetchRemote: true,
      });
      await entered.promise;
      getProject.mockClear();
      let disposed = false;
      const disposal = Promise.resolve(service.dispose()).then(() => {
        disposed = true;
      });
      await Promise.resolve();
      expect.soft(disposed).toBe(false);
      if (outcome === "success") fetch.resolve();
      else fetch.reject(new Error("synthetic fetch shutdown rejection"));
      await Promise.all([refreshing, disposal]);
      expect.soft(getProject).not.toHaveBeenCalled();
      expect.soft(fakeExecutor.gitProjectSnapshot).not.toHaveBeenCalled();
      expect.soft(patches).not.toHaveBeenCalled();
    },
  );

  it("joins every review-bundle branch even when another branch already rejected", async () => {
    const files = Promise.withResolvers<Awaited<ReturnType<GitStateExecutor["ghGetPrFiles"]>>>();
    const entered = Promise.withResolvers<void>();
    const { service, executor: fakeExecutor, patches } = createService();
    service.applyObservedPullRequest(
      { projectId: project.id, headBranch: "feature/unified" },
      pr(),
    );
    patches.mockClear();
    vi.mocked(fakeExecutor.ghGetPrDetails).mockRejectedValue(
      new Error("synthetic details failure"),
    );
    vi.mocked(fakeExecutor.ghGetPrFiles).mockImplementation(() => {
      entered.resolve();
      return files.promise;
    });
    const refreshing = service.refreshPullRequestReviewBundle({
      projectId: project.id,
      prNumber: 42,
    });
    void refreshing.catch(() => undefined);
    await entered.promise;
    let disposed = false;
    const disposal = Promise.resolve(service.dispose()).then(() => {
      disposed = true;
    });
    await Promise.resolve();
    expect.soft(disposed).toBe(false);
    files.resolve({ files: [] });
    await Promise.all([refreshing.catch(() => undefined), disposal]);
    expect(patches).not.toHaveBeenCalled();
  });

  it("registers a refresh before its executor synchronously initiates disposal", async () => {
    const snapshot =
      Promise.withResolvers<Awaited<ReturnType<GitStateExecutor["gitProjectSnapshot"]>>>();
    const { service, executor: fakeExecutor, patches } = createService();
    let disposed = false;
    let closing: Promise<void> | undefined;
    vi.mocked(fakeExecutor.gitProjectSnapshot).mockImplementation(() => {
      closing = service.dispose().then(() => {
        disposed = true;
      });
      return snapshot.promise;
    });
    const refreshing = service.refreshProject(project.id);
    await Promise.resolve();
    expect(disposed).toBe(false);
    snapshot.resolve({ status: status(), branches: null, worktrees: null, ghAvailable: true });
    await Promise.all([refreshing, closing]);
    expect(patches).not.toHaveBeenCalled();
    expect(fakeExecutor.ghGetPrForBranch).not.toHaveBeenCalled();
  });

  it("refuses new refresh database reads and ignores new interests/observations after disposal", async () => {
    const getProject = vi.fn<GitStateServiceOptions["getProject"]>(() => project);
    const { service, patches } = createService({ getProject });
    await service.dispose();
    await expect(service.refreshProject(project.id)).rejects.toThrow("shutting down");
    await expect(
      service.refreshTarget({ projectId: project.id, worktreePath: "/synthetic" }),
    ).rejects.toThrow("shutting down");
    await expect(service.refreshPullRequestForBranch(project.id, "fixture")).rejects.toThrow(
      "shutting down",
    );
    await expect(service.refreshProjectPullRequests(project.id)).rejects.toThrow("shutting down");
    service.setInterests("fixture-client", [{ kind: "target", projectId: project.id }]);
    service.observeSupervisorEvent({ type: "git-changed", projectId: project.id });
    service.applyObservedPullRequest({ projectId: project.id, headBranch: "fixture" }, pr());
    expect(getProject).not.toHaveBeenCalled();
    expect(patches).not.toHaveBeenCalled();
  });

  it("normalizes a branch PR once and associates every matching target", async () => {
    const { service, executor: fakeExecutor } = createService();
    const worktreeA = "/repo/.poracode/worktrees/a";
    const worktreeB = "/repo/.poracode/worktrees/b";

    await Promise.all([
      service.refreshTarget({
        projectId: project.id,
        worktreePath: worktreeA,
        branch: "feature/unified",
      }),
      service.refreshTarget({
        projectId: project.id,
        worktreePath: worktreeB,
        branch: "feature/unified",
      }),
    ]);

    const snapshot = service.getSnapshot();
    const prRef = { hostId: "host-1", projectId: project.id, prNumber: 42 };
    const prKey = pullRequestKey(prRef);
    expect(snapshot.pullRequests[prKey]?.data.title).toBe("Unify Git state");
    expect(
      snapshot.targets[
        gitTargetKey({
          hostId: "host-1",
          projectId: project.id,
          worktreePath: worktreeA,
        })
      ]?.pullRequestKey,
    ).toBe(prKey);
    expect(
      snapshot.targets[
        gitTargetKey({
          hostId: "host-1",
          projectId: project.id,
          worktreePath: worktreeB,
        })
      ]?.pullRequestKey,
    ).toBe(prKey);
    expect(fakeExecutor.ghGetPrForBranch).toHaveBeenCalledTimes(1);
  });

  it("publishes same-branch core and details changes through one canonical PR", async () => {
    const { service, executor: fakeExecutor, patches } = createService();
    const getPr = vi.mocked(fakeExecutor.ghGetPrForBranch);
    const getDetails = vi.mocked(fakeExecutor.ghGetPrDetails);
    getPr.mockResolvedValueOnce(pr()).mockResolvedValueOnce(
      pr({
        checksStatus: "SUCCESS",
        updatedAt: "2026-07-28T12:01:00.000Z",
      }),
    );
    getDetails
      .mockResolvedValueOnce({ details: details("") })
      .mockResolvedValueOnce({ details: details("SUCCESS") });

    await service.refreshPullRequestForBranch(project.id, "feature/unified", {
      includeDetails: true,
    });
    await service.refreshPullRequestForBranch(project.id, "feature/unified", {
      includeDetails: true,
    });

    const key = pullRequestKey({ hostId: "host-1", projectId: project.id, prNumber: 42 });
    expect(service.getSnapshot().pullRequests[key]?.data.checksStatus).toBe("SUCCESS");
    expect(service.getSnapshot().pullRequests[key]?.details?.checks[0]?.conclusion).toBe("SUCCESS");
    expect(
      service.getSnapshot().pullRequestKeyByBranch[
        pullRequestBranchKey({ hostId: "host-1", projectId: project.id }, "feature/unified")
      ],
    ).toBe(key);
    expect(patches).toHaveBeenCalledTimes(2);
  });

  it("refreshes merged core state when polling an existing review bundle without a branch", async () => {
    const { service, executor: fakeExecutor } = createService();
    await service.refreshPullRequestForBranch(project.id, "feature/unified");
    vi.mocked(fakeExecutor.ghGetPrDetails).mockResolvedValue({
      details: details("SUCCESS"),
      pr: pr({ state: "merged", checksStatus: "SUCCESS" }),
    });

    await service.refreshPullRequestReviewBundle({ projectId: project.id, prNumber: 42 });

    const key = pullRequestKey({ hostId: "host-1", projectId: project.id, prNumber: 42 });
    expect(service.getSnapshot().pullRequests[key]?.data.state).toBe("merged");
    expect(service.getSnapshot().pullRequests[key]?.data.checksStatus).toBe("SUCCESS");
  });

  it("keeps the previous core state when an older host returns details without pr", async () => {
    const { service } = createService();
    await service.refreshPullRequestForBranch(project.id, "feature/unified");
    await service.refreshPullRequestReviewBundle({ projectId: project.id, prNumber: 42 });
    const key = pullRequestKey({ hostId: "host-1", projectId: project.id, prNumber: 42 });
    expect(service.getSnapshot().pullRequests[key]?.data.state).toBe("open");
    expect(service.getSnapshot().pullRequests[key]?.details?.number).toBe(42);
  });

  it("advances an existing review bundle to a newly fetched head without a branch poll", async () => {
    const { service, executor: fakeExecutor } = createService();
    service.applyObservedPullRequest(
      { projectId: project.id, headBranch: "feature/unified" },
      pr({ headSha: "a".repeat(40) }),
    );
    vi.mocked(fakeExecutor.ghGetPrDetails).mockResolvedValue({
      details: details(),
      pr: pr({ headSha: "b".repeat(40) }),
    });
    vi.mocked(fakeExecutor.ghGetPrDiff).mockResolvedValue({ diff: "new head diff" });
    await service.refreshPullRequestReviewBundle({ projectId: project.id, prNumber: 42 });
    const key = pullRequestKey({ hostId: "host-1", projectId: project.id, prNumber: 42 });
    expect(service.getSnapshot().pullRequests[key]?.data.headSha).toBe("b".repeat(40));
    expect(service.getSnapshot().pullRequests[key]?.diff).toBe("new head diff");
  });

  it("keeps a newer merge observation when an older review bundle finishes", async () => {
    const { service, executor: fakeExecutor } = createService();
    await service.refreshPullRequestForBranch(project.id, "feature/unified");
    const diff = Promise.withResolvers<{ diff: string }>();
    vi.mocked(fakeExecutor.ghGetPrDetails).mockResolvedValue({ details: details(), pr: pr() });
    vi.mocked(fakeExecutor.ghGetPrDiff).mockReturnValue(diff.promise);
    const refreshing = service.refreshPullRequestReviewBundle({
      projectId: project.id,
      prNumber: 42,
    });
    await vi.waitFor(() => expect(fakeExecutor.ghGetPrDiff).toHaveBeenCalledOnce());
    service.applyObservedPullRequest(
      { projectId: project.id, headBranch: "feature/unified" },
      pr({ state: "merged", checksStatus: "SUCCESS" }),
      details("SUCCESS"),
    );
    diff.resolve({ diff: "old diff" });
    await refreshing;
    const key = pullRequestKey({ hostId: "host-1", projectId: project.id, prNumber: 42 });
    expect(service.getSnapshot().pullRequests[key]?.data.state).toBe("merged");
    expect(service.getSnapshot().pullRequests[key]?.details?.checks[0]?.conclusion).toBe("SUCCESS");
  });

  it("reads post-mutation status after a pre-mutation target refresh finishes", async () => {
    const { service, executor: fakeExecutor } = createService();
    const source =
      Promise.withResolvers<Awaited<ReturnType<GitStateExecutor["gitGetWorktreeSourceBranch"]>>>();
    vi.mocked(fakeExecutor.getGitStatus)
      .mockResolvedValueOnce({ ...status(), ahead: 1 })
      .mockResolvedValueOnce(status());
    vi.mocked(fakeExecutor.gitGetWorktreeSourceBranch).mockReturnValueOnce(source.promise);
    const target = { projectId: project.id, worktreePath: "/repo/.poracode/worktrees/a" };
    const oldRefresh = service.refreshTarget(target);
    await vi.waitFor(() => expect(fakeExecutor.gitGetWorktreeSourceBranch).toHaveBeenCalledOnce());
    const freshRefresh = service.refreshTarget({ ...target, afterMutation: true });
    source.resolve({ sourceBranch: "main", commitsAhead: 1, sourceAhead: 0 });
    await Promise.all([oldRefresh, freshRefresh]);
    expect(fakeExecutor.getGitStatus).toHaveBeenCalledTimes(2);
    expect(
      service.getSnapshot().targets[gitTargetKey({ hostId: "host-1", ...target })]?.status?.ahead,
    ).toBe(0);
  });

  it("publishes review resources when a concurrent poll returns unchanged core state", async () => {
    const { service, executor: fakeExecutor } = createService();
    await service.refreshPullRequestForBranch(project.id, "feature/unified");
    const diff = Promise.withResolvers<{ diff: string }>();
    vi.mocked(fakeExecutor.ghGetPrDetails).mockResolvedValue({ details: details(), pr: pr() });
    vi.mocked(fakeExecutor.ghGetPrDiff).mockReturnValue(diff.promise);
    const refreshing = service.refreshPullRequestReviewBundle({
      projectId: project.id,
      prNumber: 42,
    });
    await vi.waitFor(() => expect(fakeExecutor.ghGetPrDiff).toHaveBeenCalledOnce());
    await service.refreshPullRequestForBranch(project.id, "feature/unified");
    diff.resolve({ diff: "current diff" });
    await refreshing;
    const key = pullRequestKey({ hostId: "host-1", projectId: project.id, prNumber: 42 });
    expect(service.getSnapshot().pullRequests[key]?.diff).toBe("current diff");
    expect(service.getSnapshot().pullRequests[key]?.details?.number).toBe(42);
  });

  it("does not reattach an older PR when its branch refresh finishes after creation", async () => {
    const { service, executor: fakeExecutor } = createService();
    vi.mocked(fakeExecutor.ghGetPrForBranch).mockResolvedValue(pr({ number: 6, state: "merged" }));
    const target = { projectId: project.id, worktreePath: "/repo/.poracode/worktrees/a" };
    await service.refreshTarget(target);
    const oldDetails = Promise.withResolvers<{ details: PrDetails }>();
    vi.mocked(fakeExecutor.ghGetPrDetails).mockReturnValue(oldDetails.promise);
    const refreshing = service.refreshPullRequestForBranch(project.id, "feature/unified", {
      includeDetails: true,
    });
    await vi.waitFor(() => expect(fakeExecutor.ghGetPrDetails).toHaveBeenCalledOnce());
    service.applyObservedPullRequest(
      { projectId: project.id, headBranch: "feature/unified" },
      pr({ number: 7 }),
      undefined,
      { replaceBranch: true },
    );
    oldDetails.resolve({ details: { ...details(), number: 6 } });
    await refreshing;
    const key = pullRequestKey({ hostId: "host-1", projectId: project.id, prNumber: 7 });
    expect(
      service.getSnapshot().targets[gitTargetKey({ hostId: "host-1", ...target })]?.pullRequestKey,
    ).toBe(key);
  });

  it("keeps a merge observation when an older refresh for the same PR finishes", async () => {
    const { service, executor: fakeExecutor } = createService();
    await service.refreshPullRequestForBranch(project.id, "feature/unified");
    const oldDetails = Promise.withResolvers<{ details: PrDetails }>();
    vi.mocked(fakeExecutor.ghGetPrDetails).mockReturnValue(oldDetails.promise);
    const refreshing = service.refreshPullRequestForBranch(project.id, "feature/unified", {
      includeDetails: true,
    });
    await vi.waitFor(() => expect(fakeExecutor.ghGetPrDetails).toHaveBeenCalledOnce());
    service.applyObservedPullRequest(
      { projectId: project.id, headBranch: "feature/unified" },
      pr({ state: "merged", checksStatus: "SUCCESS" }),
      details("SUCCESS"),
    );
    oldDetails.resolve({ details: details() });
    await refreshing;
    const key = pullRequestKey({ hostId: "host-1", projectId: project.id, prNumber: 42 });
    expect(service.getSnapshot().pullRequests[key]?.data.state).toBe("merged");
    expect(service.getSnapshot().pullRequests[key]?.details?.checks[0]?.conclusion).toBe("SUCCESS");
  });

  it("associates targets when a concurrent project list aliases the same PR during a branch read", async () => {
    const { service, executor: fakeExecutor } = createService();
    const branchRead = Promise.withResolvers<PrData | null>();
    vi.mocked(fakeExecutor.ghGetPrForBranch).mockReturnValueOnce(branchRead.promise);
    vi.mocked(fakeExecutor.ghListPullRequests).mockResolvedValue({
      pullRequests: [summary({ state: "draft", isDraft: true, checksStatus: "FAILURE" })],
    });
    const target = { projectId: project.id, worktreePath: "/repo/.poracode/worktrees/a" };
    const refreshing = service.refreshTarget(target);
    await vi.waitFor(() => expect(fakeExecutor.ghGetPrForBranch).toHaveBeenCalledOnce());

    await service.refreshProjectPullRequests(project.id);
    branchRead.resolve(pr({ state: "draft", isDraft: true }));
    await refreshing;

    const key = pullRequestKey({ hostId: "host-1", projectId: project.id, prNumber: 42 });
    const snapshot = service.getSnapshot();
    expect(snapshot.targets[gitTargetKey({ hostId: "host-1", ...target })]?.pullRequestKey).toBe(
      key,
    );
    // The list reading landed first and is kept; the association is what was missing.
    expect(snapshot.pullRequests[key]?.data.checksStatus).toBe("FAILURE");
  });

  it("attaches an explicitly created PR to targets on a reused branch", async () => {
    const { service, executor: fakeExecutor } = createService();
    vi.mocked(fakeExecutor.ghGetPrForBranch).mockResolvedValue(pr({ number: 6, state: "merged" }));
    const target = { projectId: project.id, worktreePath: "/repo/.poracode/worktrees/a" };
    await service.refreshTarget(target);
    service.applyObservedPullRequest(
      { projectId: project.id, headBranch: "feature/unified" },
      pr({ number: 7 }),
      undefined,
      { replaceBranch: true },
    );
    const key = pullRequestKey({ hostId: "host-1", projectId: project.id, prNumber: 7 });
    expect(
      service.getSnapshot().targets[gitTargetKey({ hostId: "host-1", ...target })]?.pullRequestKey,
    ).toBe(key);
  });

  it.each(["branch", "list", "watch", "bundle"] as const)(
    "keeps a known merge when a later %s read returns stale open state",
    async (source) => {
      const { service, executor: fakeExecutor } = createService();
      const watch = { projectId: project.id, headBranch: "feature/unified" };
      service.applyObservedPullRequest(
        watch,
        pr({ state: "merged", checksStatus: "SUCCESS" }),
        details("SUCCESS"),
      );
      vi.mocked(fakeExecutor.ghGetPrDetails).mockResolvedValue({ details: details(), pr: pr() });
      vi.mocked(fakeExecutor.ghListPullRequests).mockResolvedValue({
        pullRequests: [summary()],
      });

      if (source === "branch") {
        await service.refreshPullRequestForBranch(project.id, watch.headBranch, {
          includeDetails: true,
        });
      } else if (source === "list") {
        await service.refreshProjectPullRequests(project.id);
      } else if (source === "watch") {
        service.applyObservedPullRequest(watch, pr(), details());
      } else {
        await service.refreshPullRequestReviewBundle({ projectId: project.id, prNumber: 42 });
      }

      const key = pullRequestKey({ hostId: "host-1", projectId: project.id, prNumber: 42 });
      expect(service.getSnapshot().pullRequests[key]?.data.state).toBe("merged");
      expect(service.getSnapshot().pullRequests[key]?.details?.checks[0]?.conclusion).toBe(
        "SUCCESS",
      );
    },
  );

  it("does not reattach an older PR when its project list finishes after creation", async () => {
    const { service, executor: fakeExecutor } = createService();
    const watch = { projectId: project.id, headBranch: "feature/unified" };
    service.applyObservedPullRequest(watch, pr({ number: 6, state: "merged" }));
    const list =
      Promise.withResolvers<Awaited<ReturnType<GitStateExecutor["ghListPullRequests"]>>>();
    vi.mocked(fakeExecutor.ghListPullRequests).mockReturnValue(list.promise);
    const refreshing = service.refreshProjectPullRequests(project.id);
    service.applyObservedPullRequest(watch, pr({ number: 7 }), undefined, { replaceBranch: true });
    list.resolve({
      pullRequests: [summary({ number: 6, state: "merged" })],
    });
    await refreshing;

    const branchKey = pullRequestBranchKey(
      { hostId: "host-1", projectId: project.id },
      watch.headBranch,
    );
    const key = pullRequestKey({ hostId: "host-1", projectId: project.id, prNumber: 7 });
    expect(service.getSnapshot().pullRequestKeyByBranch[branchKey]).toBe(key);
  });

  it.each(["branch", "list"] as const)(
    "keeps a created PR when a subsequent %s read returns an older PR on its branch",
    async (source) => {
      const { service, executor: fakeExecutor } = createService();
      const watch = { projectId: project.id, headBranch: "feature/unified" };
      service.applyObservedPullRequest(watch, pr({ number: 6, state: "merged" }));
      service.applyObservedPullRequest(watch, pr({ number: 7 }), undefined, {
        replaceBranch: true,
      });
      vi.mocked(fakeExecutor.ghGetPrForBranch).mockResolvedValue(
        pr({ number: 6, state: "merged" }),
      );
      vi.mocked(fakeExecutor.ghListPullRequests).mockResolvedValue({
        pullRequests: [summary({ number: 6, state: "merged" })],
      });
      if (source === "branch")
        await service.refreshPullRequestForBranch(project.id, watch.headBranch);
      else await service.refreshProjectPullRequests(project.id);
      const branchKey = pullRequestBranchKey(
        { hostId: "host-1", projectId: project.id },
        watch.headBranch,
      );
      const key = pullRequestKey({ hostId: "host-1", projectId: project.id, prNumber: 7 });
      expect(service.getSnapshot().pullRequestKeyByBranch[branchKey]).toBe(key);
    },
  );

  it.each([
    [6, 7],
    [7, 6],
  ])("selects the latest PR from a project list ordered %s, %s", async (first, second) => {
    const { service, executor: fakeExecutor } = createService();
    vi.mocked(fakeExecutor.ghListPullRequests).mockResolvedValue({
      pullRequests: [summary({ number: first }), summary({ number: second })],
    });
    await service.refreshProjectPullRequests(project.id);
    const branchKey = pullRequestBranchKey(
      { hostId: "host-1", projectId: project.id },
      "feature/unified",
    );
    expect(service.getSnapshot().pullRequestKeyByBranch[branchKey]).toBe(
      pullRequestKey({ hostId: "host-1", projectId: project.id, prNumber: 7 }),
    );
  });

  it("keeps a merge association when an older empty branch lookup finishes", async () => {
    const { service, executor: fakeExecutor } = createService();
    await service.refreshPullRequestForBranch(project.id, "feature/unified");
    const lookup = Promise.withResolvers<PrData | null>();
    vi.mocked(fakeExecutor.ghGetPrForBranch).mockReturnValue(lookup.promise);
    const refreshing = service.refreshPullRequestForBranch(project.id, "feature/unified");
    service.applyObservedPullRequest(
      { projectId: project.id, headBranch: "feature/unified" },
      pr({ state: "merged" }),
    );
    lookup.resolve(null);
    await refreshing;
    const branchKey = pullRequestBranchKey(
      { hostId: "host-1", projectId: project.id },
      "feature/unified",
    );
    expect(service.getSnapshot().pullRequestKeyByBranch[branchKey]).toBe(
      pullRequestKey({ hostId: "host-1", projectId: project.id, prNumber: 42 }),
    );
  });

  it("refreshes visible interests on a host timer without renderer focus", async () => {
    vi.useFakeTimers();
    const { service, executor: fakeExecutor } = createService({ pollIntervalMs: 1000 });
    service.start();
    service.setInterests("remote-session", [
      {
        kind: "target",
        projectId: project.id,
        worktreePath: "/repo/.poracode/worktrees/a",
        branch: "feature/unified",
        includePrDetails: true,
      },
    ]);
    await vi.waitFor(() => {
      expect(fakeExecutor.ghGetPrForBranch).toHaveBeenCalledTimes(1);
    });

    await vi.advanceTimersByTimeAsync(1000);

    expect(fakeExecutor.ghGetPrForBranch).toHaveBeenCalledTimes(2);
    expect(fakeExecutor.ghGetPrDetails).toHaveBeenCalledTimes(2);
    await service.dispose();
  });

  it("does not arm a recurring timer until a remote client has interests", async () => {
    vi.useFakeTimers();
    const { service, executor: fakeExecutor } = createService({ pollIntervalMs: 1000 });

    service.start();
    expect(vi.getTimerCount()).toBe(0);

    await service.refreshInterests(
      [
        {
          kind: "target",
          projectId: project.id,
          worktreePath: "/repo/.poracode/worktrees/a",
        },
      ],
      { fetchRemote: true },
    );

    expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await service.dispose();
  });

  it("ignores repeated identical retained interests and stops polling after disconnect", async () => {
    vi.useFakeTimers();
    const { service, executor: fakeExecutor } = createService({ pollIntervalMs: 1000 });
    const interests = [
      {
        kind: "target" as const,
        projectId: project.id,
        worktreePath: "/repo/.poracode/worktrees/a",
      },
    ];
    service.start();
    service.setInterests("remote-session", interests);
    // The worktree target plus the project root re-read after the fetch.
    await vi.waitFor(() => {
      expect(fakeExecutor.getGitStatus).toHaveBeenCalledTimes(2);
    });

    service.setInterests(
      "remote-session",
      interests.map((interest) => ({ ...interest })),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(fakeExecutor.getGitStatus).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);

    service.clearInterests("remote-session");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fakeExecutor.getGitStatus).toHaveBeenCalledTimes(2);
    await service.dispose();
  });

  it("fetches and prunes once per project before refreshing several target sources", async () => {
    const { service, executor: fakeExecutor } = createService({ remoteFetchIntervalMs: 0 });

    await service.refreshInterests(
      [
        {
          kind: "target",
          projectId: project.id,
          worktreePath: "/repo/.poracode/worktrees/a",
        },
        {
          kind: "target",
          projectId: project.id,
          worktreePath: "/repo/.poracode/worktrees/b",
        },
      ],
      { fetchRemote: true },
    );

    expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(1);
    expect(fakeExecutor.gitFetch).toHaveBeenCalledWith({
      projectLocation: project.location,
      remote: "origin",
      prune: true,
    });
    expect(fakeExecutor.gitGetWorktreeSourceBranch).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fakeExecutor.gitFetch).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(fakeExecutor.gitGetWorktreeSourceBranch).mock.invocationCallOrder[0]!,
    );
  });

  it("publishes an externally observed PR without spawning gh", async () => {
    const { service, executor: fakeExecutor, patches } = createService();
    const worktree = "/repo/.poracode/worktrees/a";
    await service.refreshTarget({
      projectId: project.id,
      worktreePath: worktree,
      branch: "feature/unified",
    });
    patches.mockClear();
    vi.mocked(fakeExecutor.ghGetPrForBranch).mockClear();

    const merged = pr({ state: "merged", checksStatus: "SUCCESS" });
    service.applyObservedPullRequest(
      { projectId: project.id, headBranch: "feature/unified" },
      merged,
      details("SUCCESS"),
    );

    const prKey = pullRequestKey({ hostId: "host-1", projectId: project.id, prNumber: 42 });
    const snapshot = service.getSnapshot();
    expect(snapshot.pullRequests[prKey]?.data.state).toBe("merged");
    expect(snapshot.pullRequests[prKey]?.details?.checks[0]?.conclusion).toBe("SUCCESS");
    expect(
      snapshot.pullRequestKeyByBranch[
        pullRequestBranchKey({ hostId: "host-1", projectId: project.id }, "feature/unified")
      ],
    ).toBe(prKey);
    expect(
      snapshot.targets[
        gitTargetKey({ hostId: "host-1", projectId: project.id, worktreePath: worktree })
      ]?.pullRequestKey,
    ).toBe(prKey);
    expect(patches).toHaveBeenCalledOnce();
    expect(fakeExecutor.ghGetPrForBranch).not.toHaveBeenCalled();
  });

  it("leaves the branch alias pointing at a newer PR for the same branch", async () => {
    const { service } = createService();
    await service.refreshTarget({
      projectId: project.id,
      worktreePath: "/repo/.poracode/worktrees/a",
      branch: "feature/unified",
    });
    const branchKey = pullRequestBranchKey(
      { hostId: "host-1", projectId: project.id },
      "feature/unified",
    );
    const newerKey = pullRequestKey({ hostId: "host-1", projectId: project.id, prNumber: 42 });

    service.applyObservedPullRequest(
      { projectId: project.id, headBranch: "feature/unified" },
      pr({ number: 7, state: "merged" }),
    );

    const snapshot = service.getSnapshot();
    expect(snapshot.pullRequestKeyByBranch[branchKey]).toBe(newerKey);
    expect(
      snapshot.pullRequests[
        pullRequestKey({ hostId: "host-1", projectId: project.id, prNumber: 7 })
      ]?.data.state,
    ).toBe("merged");
  });
});

describe("GitStateService refreshAfterTurn", () => {
  const worktreePath = "/repo/.poracode/worktrees/a";

  function createTurnService(hooks: GitStateServiceHooks = {}) {
    const fakeExecutor = executor();
    const clock = { ms: Date.parse("2026-07-28T12:00:00.000Z") };
    const patches = vi.fn<NonNullable<GitStateServiceOptions["onPatch"]>>();
    const service = new GitStateService({
      hostId: "host-1",
      executor: fakeExecutor,
      getProject: (projectId) => (projectId === project.id ? project : null),
      getProjects: () => [project],
      onPatch: patches,
      now: () => new Date(clock.ms),
      ...hooks,
    });
    return { service, executor: fakeExecutor, clock, patches };
  }

  it("fetches with prune, then refreshes the target after a mutation, with no client interests", async () => {
    const { service, executor: fakeExecutor, patches } = createTurnService();
    const refreshTarget = vi.spyOn(service, "refreshTarget");

    await service.refreshAfterTurn({ projectId: project.id, worktreePath });

    expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(1);
    expect(fakeExecutor.gitFetch).toHaveBeenCalledWith({
      projectLocation: project.location,
      remote: "origin",
      prune: true,
    });
    expect(refreshTarget).toHaveBeenCalledWith({
      projectId: project.id,
      worktreePath,
      afterMutation: true,
      prPollRetry: false,
      // The fetch ran, so a status read begun after it may be reused.
      reuseStatusReadAfter: expect.any(Number),
    });
    // The thread's worktree plus the project root, which the fetch also made stale.
    expect(fakeExecutor.getGitStatus).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fakeExecutor.gitFetch).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(fakeExecutor.getGitStatus).mock.invocationCallOrder[0]!,
    );
    expect(patches).toHaveBeenCalled();
    expect(
      service.getSnapshot().targets[
        gitTargetKey({ hostId: "host-1", projectId: project.id, worktreePath })
      ]?.status?.branch,
    ).toBe("feature/unified");
  });

  it("polls pull requests without the retry flag after a turn, so GitHub backoff is respected", async () => {
    const { service, executor: fakeExecutor } = createTurnService();

    await service.refreshAfterTurn({ projectId: project.id, worktreePath });
    await service.refreshAfterTurn({ projectId: project.id });

    const calls = vi.mocked(fakeExecutor.ghPollPullRequests).mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const [payload] of calls) expect(payload).not.toHaveProperty("retry");
  });

  it("still sends retry for an explicit refresh after a user mutation", async () => {
    const { service, executor: fakeExecutor } = createTurnService();

    await service.refreshTarget({ projectId: project.id, worktreePath, afterMutation: true });
    await service.refreshTarget({ projectId: project.id, afterMutation: true });
    await service.refreshProjectPullRequests(project.id, { afterMutation: true });

    const calls = vi.mocked(fakeExecutor.ghPollPullRequests).mock.calls;
    expect(calls).toHaveLength(3);
    for (const [payload] of calls) expect(payload).toHaveProperty("retry", true);
  });

  it("refreshes the project root without a worktree path", async () => {
    const { service, executor: fakeExecutor } = createTurnService();
    const refreshTarget = vi.spyOn(service, "refreshTarget");

    await service.refreshAfterTurn({ projectId: project.id });

    expect(refreshTarget).toHaveBeenCalledWith({
      projectId: project.id,
      afterMutation: true,
      prPollRetry: false,
      reuseStatusReadAfter: expect.any(Number),
    });
    expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(1);
    expect(fakeExecutor.gitProjectSnapshot).toHaveBeenCalledTimes(1);
  });

  it("throttles the fetch but still refreshes on a second call within the interval", async () => {
    const { service, executor: fakeExecutor, clock } = createTurnService();

    await service.refreshAfterTurn({ projectId: project.id, worktreePath });
    clock.ms += TURN_REMOTE_FETCH_MIN_INTERVAL_MS - 1;
    await service.refreshAfterTurn({ projectId: project.id, worktreePath });

    // Worktree + root after the first fetch; only the worktree inside the throttle.
    expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(1);
    expect(fakeExecutor.getGitStatus).toHaveBeenCalledTimes(3);

    clock.ms += 1;
    await service.refreshAfterTurn({ projectId: project.id, worktreePath });

    expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(2);
    expect(fakeExecutor.getGitStatus).toHaveBeenCalledTimes(5);
  });

  it("joins an in-flight fetch so a concurrent turn refresh waits for its refs", async () => {
    const { service, executor: fakeExecutor } = createTurnService();
    const fetchGate = Promise.withResolvers<undefined>();
    vi.mocked(fakeExecutor.gitFetch).mockReturnValue(fetchGate.promise);

    const first = service.refreshAfterTurn({ projectId: project.id, worktreePath });
    const second = service.refreshAfterTurn({ projectId: project.id, worktreePath });
    await vi.waitFor(() => expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(1));
    // Let any status read that is not gated on the fetch run before releasing it.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(1);
    expect(fakeExecutor.getGitStatus).not.toHaveBeenCalled();

    fetchGate.resolve(undefined);
    await Promise.all([first, second]);

    // One worktree read, which the second turn reuses (it began after the fetch
    // settled), and a single root read both turns share.
    expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(1);
    expect(fakeExecutor.getGitStatus).toHaveBeenCalledTimes(2);
  });

  it("reports a failing fetch once per distinct message and still refreshes", async () => {
    const onRemoteFetchError = vi.fn<NonNullable<GitStateServiceHooks["onRemoteFetchError"]>>();
    const { service, executor: fakeExecutor, clock } = createTurnService({ onRemoteFetchError });
    const failure = new Error("could not resolve host");
    vi.mocked(fakeExecutor.gitFetch).mockRejectedValue(failure);

    await expect(
      service.refreshAfterTurn({ projectId: project.id, worktreePath }),
    ).resolves.toBeUndefined();
    clock.ms += TURN_REMOTE_FETCH_MIN_INTERVAL_MS;
    await service.refreshAfterTurn({ projectId: project.id, worktreePath });

    // Each turn reads its worktree and the root; the second failed fetch also
    // fans out to the worktree, which tracks origin and shows no warning yet.
    expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(2);
    expect(fakeExecutor.getGitStatus).toHaveBeenCalledTimes(5);
    expect(onRemoteFetchError).toHaveBeenCalledTimes(1);
    expect(onRemoteFetchError).toHaveBeenCalledWith({ projectId: project.id, error: failure });

    clock.ms += TURN_REMOTE_FETCH_MIN_INTERVAL_MS;
    vi.mocked(fakeExecutor.gitFetch).mockRejectedValueOnce(new Error("authentication failed"));
    await service.refreshAfterTurn({ projectId: project.id, worktreePath });
    expect(onRemoteFetchError).toHaveBeenCalledTimes(2);

    // A successful fetch forgets the remembered message, so the same failure reports again.
    clock.ms += TURN_REMOTE_FETCH_MIN_INTERVAL_MS;
    vi.mocked(fakeExecutor.gitFetch).mockResolvedValueOnce(undefined);
    await service.refreshAfterTurn({ projectId: project.id, worktreePath });
    clock.ms += TURN_REMOTE_FETCH_MIN_INTERVAL_MS;
    vi.mocked(fakeExecutor.gitFetch).mockRejectedValueOnce(new Error("authentication failed"));
    await service.refreshAfterTurn({ projectId: project.id, worktreePath });
    expect(onRemoteFetchError).toHaveBeenCalledTimes(3);
  });

  it("reports failures of the interest-driven fetch through the same hook", async () => {
    const onRemoteFetchError = vi.fn<NonNullable<GitStateServiceHooks["onRemoteFetchError"]>>();
    const { service, executor: fakeExecutor } = createTurnService({ onRemoteFetchError });
    const failure = new Error("remote hung up");
    vi.mocked(fakeExecutor.gitFetch).mockRejectedValue(failure);

    await service.refreshInterests([{ kind: "target", projectId: project.id, worktreePath }], {
      fetchRemote: true,
    });

    expect(onRemoteFetchError).toHaveBeenCalledTimes(1);
    expect(onRemoteFetchError).toHaveBeenCalledWith({ projectId: project.id, error: failure });
    // The interest's worktree plus the root, whose fetch warning just appeared.
    expect(fakeExecutor.getGitStatus).toHaveBeenCalledTimes(2);
  });

  it("does not let a throwing error hook break the refresh", async () => {
    const { service, executor: fakeExecutor } = createTurnService({
      onRemoteFetchError: () => {
        throw new Error("hook failed");
      },
    });
    vi.mocked(fakeExecutor.gitFetch).mockRejectedValue(new Error("offline"));

    await expect(
      service.refreshAfterTurn({ projectId: project.id, worktreePath }),
    ).resolves.toBeUndefined();
    expect(fakeExecutor.getGitStatus).toHaveBeenCalledTimes(2);
  });

  it("does nothing for an unknown project", async () => {
    const { service, executor: fakeExecutor, patches } = createTurnService();

    await service.refreshAfterTurn({ projectId: "missing", worktreePath });

    expect(fakeExecutor.gitFetch).not.toHaveBeenCalled();
    expect(fakeExecutor.getGitStatus).not.toHaveBeenCalled();
    expect(patches).not.toHaveBeenCalled();
  });

  it("does nothing after disposal", async () => {
    const { service, executor: fakeExecutor } = createTurnService();
    await service.dispose();

    await expect(
      service.refreshAfterTurn({ projectId: project.id, worktreePath }),
    ).resolves.toBeUndefined();

    expect(fakeExecutor.gitFetch).not.toHaveBeenCalled();
    expect(fakeExecutor.getGitStatus).not.toHaveBeenCalled();
  });
});

describe("GitStateService status reads after a fetch", () => {
  const worktreePath = "/repo/.poracode/worktrees/a";
  const rootKey = gitTargetKey({ hostId: "host-1", projectId: project.id });
  const worktreeKey = (path: string) =>
    gitTargetKey({ hostId: "host-1", projectId: project.id, worktreePath: path });
  const fetchProblem = {
    remote: "origin",
    message: "offline",
    failedAt: "2026-07-28T12:00:00.000Z",
  };
  const siblingPath = (name: string) => `/repo/.poracode/worktrees/${name}`;
  const pathOf = (input: { projectLocation: unknown }) =>
    (input.projectLocation as { path: string }).path;

  function createFetchService(
    overrides: Partial<GitStateServiceOptions> & GitStateServiceHooks = {},
  ) {
    const fakeExecutor = executor();
    const clock = { ms: Date.parse("2026-07-28T12:00:00.000Z") };
    const current: { project: Project | null } = { project };
    const service = new GitStateService({
      hostId: "host-1",
      executor: fakeExecutor,
      getProject: (projectId) => (projectId === project.id ? current.project : null),
      getProjects: () => (current.project ? [current.project] : []),
      onPatch: vi.fn<NonNullable<GitStateServiceOptions["onPatch"]>>(),
      now: () => new Date(clock.ms),
      remoteFetchIntervalMs: 0,
      ...overrides,
    });
    return { service, executor: fakeExecutor, clock, current };
  }

  function statusReadsAt(fakeExecutor: GitStateExecutor, path: string): number {
    return vi
      .mocked(fakeExecutor.getGitStatus)
      .mock.calls.filter(([input]) => pathOf(input) === path).length;
  }

  /** Publishes one target per entry, each with the status the entry names. */
  async function seedTargets(
    service: GitStateService,
    fakeExecutor: GitStateExecutor,
    statuses: Readonly<Record<string, GitStatusResult>>,
  ) {
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async (input) => {
      return statuses[pathOf(input)] ?? status();
    });
    for (const path of Object.keys(statuses)) {
      await service.refreshTarget({ projectId: project.id, worktreePath: path });
    }
    vi.mocked(fakeExecutor.getGitStatus).mockClear();
  }

  it("re-reads and publishes the project root once after a worktree thread's fetch", async () => {
    const { service, executor: fakeExecutor } = createFetchService();
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async (input) =>
      pathOf(input) === "/repo" ? { ...status("main"), behind: 3 } : status(),
    );

    await service.refreshAfterTurn({ projectId: project.id, worktreePath });

    expect(statusReadsAt(fakeExecutor, "/repo")).toBe(1);
    expect(vi.mocked(fakeExecutor.gitFetch).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(fakeExecutor.getGitStatus).mock.invocationCallOrder[0]!,
    );
    const root = service.getSnapshot().targets[rootKey];
    expect(root?.status?.behind).toBe(3);
    expect(root?.ref).toEqual({ hostId: "host-1", projectId: project.id });
    // No project entry existed, so none is invented.
    expect(
      service.getSnapshot().projects[gitProjectKey({ hostId: "host-1", projectId: project.id })],
    ).toBeUndefined();
  });

  it("also updates an existing project entry's status with the root read", async () => {
    const { service, executor: fakeExecutor } = createFetchService();
    await service.refreshProject(project.id);
    vi.mocked(fakeExecutor.getGitStatus).mockResolvedValue({ ...status("main"), behind: 2 });

    await service.refreshAfterTurn({ projectId: project.id, worktreePath });

    const projectEntry =
      service.getSnapshot().projects[gitProjectKey({ hostId: "host-1", projectId: project.id })];
    expect(projectEntry?.status?.behind).toBe(2);
    expect(projectEntry?.branches).toBeDefined();
  });

  it("does not re-read the root for a second turn refresh inside the fetch throttle", async () => {
    const { service, executor: fakeExecutor, clock } = createFetchService();

    await service.refreshAfterTurn({ projectId: project.id, worktreePath });
    clock.ms += TURN_REMOTE_FETCH_MIN_INTERVAL_MS - 1;
    await service.refreshAfterTurn({ projectId: project.id, worktreePath });

    expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(1);
    expect(statusReadsAt(fakeExecutor, "/repo")).toBe(1);
  });

  it("does not read the turn's own worktree twice after the fetch", async () => {
    const { service, executor: fakeExecutor } = createFetchService();

    await service.refreshAfterTurn({ projectId: project.id, worktreePath });

    expect(statusReadsAt(fakeExecutor, worktreePath)).toBe(1);
  });

  it("reads the root once more after the fetch for a root thread, even when its snapshot has no status", async () => {
    const { service, executor: fakeExecutor } = createFetchService();
    vi.mocked(fakeExecutor.gitProjectSnapshot).mockResolvedValue({
      status: null,
      branches: { current: "main", branches: [] },
      worktrees: [],
      ghAvailable: true,
    });
    vi.mocked(fakeExecutor.getGitStatus).mockResolvedValue({ ...status("main"), behind: 4 });

    await service.refreshAfterTurn({ projectId: project.id });

    expect(fakeExecutor.gitProjectSnapshot).toHaveBeenCalledTimes(1);
    expect(statusReadsAt(fakeExecutor, "/repo")).toBe(1);
    expect(service.getSnapshot().targets[rootKey]?.status?.behind).toBe(4);
  });

  it("re-reads the root even when a read begun before the fetch settled publishes after it", async () => {
    // The fixed clock makes every timestamp equal, so only read order can tell.
    const { service, executor: fakeExecutor } = createFetchService();
    const fetchGate = Promise.withResolvers<undefined>();
    const snapshotGate =
      Promise.withResolvers<Awaited<ReturnType<GitStateExecutor["gitProjectSnapshot"]>>>();
    vi.mocked(fakeExecutor.gitFetch).mockReturnValue(fetchGate.promise);
    vi.mocked(fakeExecutor.gitProjectSnapshot).mockReturnValue(snapshotGate.promise);
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async (input) =>
      pathOf(input) === "/repo" ? { ...status("main"), behind: 5 } : status(),
    );

    const staleRead = service.refreshProject(project.id);
    const turn = service.refreshAfterTurn({ projectId: project.id, worktreePath });
    await vi.waitFor(() => expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(1));
    fetchGate.resolve(undefined);
    snapshotGate.resolve({
      status: { ...status("main"), behind: 1 },
      branches: { current: "main", branches: [] },
      worktrees: [],
      ghAvailable: true,
    });
    await Promise.all([staleRead, turn]);

    expect(statusReadsAt(fakeExecutor, "/repo")).toBe(1);
    expect(service.getSnapshot().targets[rootKey]?.status?.behind).toBe(5);
  });

  it("does not trust a fan-out read begun before a later fetch settled", async () => {
    const { service, executor: fakeExecutor, clock } = createFetchService();
    const firstRead = Promise.withResolvers<GitStatusResult>();
    let rootReads = 0;
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async (input) => {
      if (pathOf(input) !== "/repo") return status();
      rootReads += 1;
      return rootReads === 1 ? firstRead.promise : { ...status("main"), behind: 7 };
    });

    const first = service.refreshAfterTurn({ projectId: project.id, worktreePath });
    await vi.waitFor(() => expect(rootReads).toBe(1));
    clock.ms += TURN_REMOTE_FETCH_MIN_INTERVAL_MS;
    const second = service.refreshAfterTurn({ projectId: project.id, worktreePath });
    await vi.waitFor(() => expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(2));
    // Let the second fetch settle and its fan-out join the first read.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rootReads).toBe(1);
    firstRead.resolve({ ...status("main"), behind: 1 });
    await Promise.all([first, second]);

    expect(rootReads).toBe(2);
    expect(service.getSnapshot().targets[rootKey]?.status?.behind).toBe(7);
  });

  it("keeps a newer refreshProject result over a slow root fan-out read", async () => {
    const { service, executor: fakeExecutor } = createFetchService();
    await service.refreshProject(project.id);
    const slowRead = Promise.withResolvers<GitStatusResult>();
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async (input) =>
      pathOf(input) === "/repo" ? slowRead.promise : status(),
    );

    const turn = service.refreshAfterTurn({ projectId: project.id, worktreePath });
    await vi.waitFor(() => expect(statusReadsAt(fakeExecutor, "/repo")).toBe(1));
    vi.mocked(fakeExecutor.gitProjectSnapshot).mockResolvedValue({
      status: { ...status("main"), behind: 9 },
      branches: { current: "main", branches: [] },
      worktrees: [],
      ghAvailable: true,
    });
    await service.refreshProject(project.id);
    slowRead.resolve({ ...status("main"), behind: 1 });
    await turn;

    expect(service.getSnapshot().targets[rootKey]?.status?.behind).toBe(9);
    expect(
      service.getSnapshot().projects[gitProjectKey({ hostId: "host-1", projectId: project.id })]
        ?.status?.behind,
    ).toBe(9);
  });

  it("keeps a newer refreshTarget result over a slow sibling fan-out read", async () => {
    const { service, executor: fakeExecutor } = createFetchService();
    const sibling = siblingPath("sibling");
    await seedTargets(service, fakeExecutor, { [sibling]: status() });
    const slowRead = Promise.withResolvers<GitStatusResult>();
    let siblingReads = 0;
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async (input) => {
      if (pathOf(input) !== sibling) return status();
      siblingReads += 1;
      return siblingReads === 1 ? slowRead.promise : { ...status(), ahead: 4 };
    });
    vi.mocked(fakeExecutor.gitFetch).mockRejectedValueOnce(new Error("offline"));

    const turn = service.refreshAfterTurn({ projectId: project.id, worktreePath });
    await vi.waitFor(() => expect(siblingReads).toBe(1));
    await service.refreshTarget({ projectId: project.id, worktreePath: sibling });
    slowRead.resolve({ ...status(), remoteFetchProblem: fetchProblem });
    await turn;

    expect(service.getSnapshot().targets[worktreeKey(sibling)]?.status?.ahead).toBe(4);
  });

  it("still re-reads the root and rejects when the turn's own worktree read fails", async () => {
    const { service, executor: fakeExecutor } = createFetchService();
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async (input) => {
      if (pathOf(input) === worktreePath) throw new Error("worktree removed");
      return { ...status("main"), behind: 2 };
    });

    await expect(service.refreshAfterTurn({ projectId: project.id, worktreePath })).rejects.toThrow(
      "worktree removed",
    );

    expect(statusReadsAt(fakeExecutor, "/repo")).toBe(1);
    expect(service.getSnapshot().targets[rootKey]?.status?.behind).toBe(2);
  });

  it("does not delay one project's root re-read behind another project's stalled task", async () => {
    const other: Project = {
      ...project,
      id: "project-2",
      location: { kind: "posix", path: "/other" },
    };
    const fakeExecutor = executor();
    const service = new GitStateService({
      hostId: "host-1",
      executor: fakeExecutor,
      getProject: (id) => (id === project.id ? project : id === other.id ? other : null),
      getProjects: () => [project, other],
      onPatch: vi.fn<NonNullable<GitStateServiceOptions["onPatch"]>>(),
      now: () => new Date("2026-07-28T12:00:00.000Z"),
      remoteFetchIntervalMs: 0,
    });
    const stalled = Promise.withResolvers<GitStatusResult>();
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async (input) =>
      pathOf(input) === worktreePath ? stalled.promise : status(),
    );

    const refresh = service.refreshInterests(
      [
        { kind: "target", projectId: project.id, worktreePath },
        { kind: "target", projectId: other.id, worktreePath: "/other/.poracode/worktrees/b" },
      ],
      { fetchRemote: true },
    );
    await vi.waitFor(() =>
      expect(
        service.getSnapshot().targets[gitTargetKey({ hostId: "host-1", projectId: other.id })]
          ?.status,
      ).toBeDefined(),
    );

    stalled.resolve(status());
    await refresh;
    expect(statusReadsAt(fakeExecutor, "/repo")).toBe(1);
  });

  it("re-reads origin and untracked targets without a warning after a failed fetch, and no others", async () => {
    const { service, executor: fakeExecutor } = createFetchService();
    const [origin, untracked, upstream, flagged] = [
      "origin",
      "untracked",
      "upstream",
      "flagged",
    ].map(siblingPath) as [string, string, string, string];
    await seedTargets(service, fakeExecutor, {
      [origin]: status(),
      // The supervisor's registry treats an empty tracking ref as `origin`.
      [untracked]: { ...status(), tracking: "" },
      [upstream]: { ...status(), tracking: "upstream/main" },
      [flagged]: { ...status(), remoteFetchProblem: fetchProblem },
    });
    vi.mocked(fakeExecutor.gitFetch).mockRejectedValueOnce(new Error("offline"));
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async () => ({
      ...status(),
      remoteFetchProblem: fetchProblem,
    }));

    await service.refreshAfterTurn({ projectId: project.id });

    expect(statusReadsAt(fakeExecutor, origin)).toBe(1);
    expect(statusReadsAt(fakeExecutor, untracked)).toBe(1);
    expect(statusReadsAt(fakeExecutor, upstream)).toBe(0);
    expect(statusReadsAt(fakeExecutor, flagged)).toBe(0);
    expect(service.getSnapshot().targets[worktreeKey(origin)]?.status?.remoteFetchProblem).toEqual(
      fetchProblem,
    );
  });

  it("clears an origin warning the host never recorded itself, and leaves other remotes' warnings", async () => {
    const { service, executor: fakeExecutor } = createFetchService();
    const [flagged, clean, otherRemote] = ["flagged", "clean", "other"].map(siblingPath) as [
      string,
      string,
      string,
    ];
    // A fetch run elsewhere (the supervisor registry) left this warning behind.
    await seedTargets(service, fakeExecutor, {
      [flagged]: { ...status(), remoteFetchProblem: fetchProblem },
      [clean]: status(),
      [otherRemote]: { ...status(), remoteFetchProblem: { ...fetchProblem, remote: "upstream" } },
    });
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async () => status());

    await service.refreshAfterTurn({ projectId: project.id });

    expect(statusReadsAt(fakeExecutor, flagged)).toBe(1);
    expect(statusReadsAt(fakeExecutor, clean)).toBe(0);
    expect(statusReadsAt(fakeExecutor, otherRemote)).toBe(0);
    expect(
      service.getSnapshot().targets[worktreeKey(flagged)]?.status?.remoteFetchProblem,
    ).toBeUndefined();
  });

  it("re-reads a known target outside the interests after a failed interest fetch", async () => {
    const otherPath = siblingPath("other");
    const { service, executor: fakeExecutor } = createFetchService();
    await seedTargets(service, fakeExecutor, { [otherPath]: status() });
    vi.mocked(fakeExecutor.gitFetch).mockRejectedValueOnce(new Error("offline"));

    await service.refreshInterests([{ kind: "target", projectId: project.id, worktreePath }], {
      fetchRemote: true,
    });

    expect(statusReadsAt(fakeExecutor, otherPath)).toBe(1);
    expect(statusReadsAt(fakeExecutor, worktreePath)).toBe(1);
    expect(statusReadsAt(fakeExecutor, "/repo")).toBe(1);
  });

  it("treats an admission refusal as a fetch that never ran and retries it after a short window", async () => {
    const sibling = siblingPath("sibling");
    const onRemoteFetchError = vi.fn<NonNullable<GitStateServiceHooks["onRemoteFetchError"]>>();
    const {
      service,
      executor: fakeExecutor,
      clock,
    } = createFetchService({
      onRemoteFetchError,
      // The default three-minute interest interval, not the test's zero.
      remoteFetchIntervalMs: undefined,
    });
    await seedTargets(service, fakeExecutor, { [sibling]: status() });
    vi.mocked(fakeExecutor.gitFetch).mockRejectedValueOnce(
      new GitProcessAdmissionRefusalError("busy", { code: GIT_REPOSITORY_BUSY_CODE }),
    );
    const interests = [{ kind: "target" as const, projectId: project.id, worktreePath }];

    await service.refreshInterests(interests, { fetchRemote: true });

    // The interest's own target is read; no fan-out and no warning follow.
    expect(statusReadsAt(fakeExecutor, worktreePath)).toBe(1);
    expect(statusReadsAt(fakeExecutor, "/repo")).toBe(0);
    expect(statusReadsAt(fakeExecutor, sibling)).toBe(0);
    expect(onRemoteFetchError).not.toHaveBeenCalled();

    // Inside the refusal window nothing is attempted; after it the fetch retries
    // although the three-minute interval has not elapsed.
    await service.refreshInterests(interests, { fetchRemote: true });
    expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(1);
    clock.ms += REMOTE_FETCH_REFUSAL_RETRY_MS;
    vi.mocked(fakeExecutor.gitFetch).mockRejectedValueOnce(new Error("offline"));
    await service.refreshInterests(interests, { fetchRemote: true });
    expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(2);
    expect(onRemoteFetchError).toHaveBeenCalledTimes(1);
    expect(statusReadsAt(fakeExecutor, sibling)).toBe(1);
  });

  it("attempts one refused fetch for a queue of 50 turns, and another once the window passed", async () => {
    const { service, executor: fakeExecutor, clock } = createFetchService();
    const paths = Array.from({ length: 50 }, (_, i) => siblingPath(`q${i}`));
    vi.mocked(fakeExecutor.gitFetch).mockRejectedValue(
      new GitProcessAdmissionRefusalError("busy", { code: GIT_REPOSITORY_BUSY_CODE }),
    );
    const queue = [...paths];
    const worker = async () => {
      for (let path = queue.shift(); path; path = queue.shift()) {
        await service.refreshAfterTurn({ projectId: project.id, worktreePath: path });
      }
    };

    await Promise.all([worker(), worker()]);
    expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(1);

    clock.ms += REMOTE_FETCH_REFUSAL_RETRY_MS;
    await service.refreshAfterTurn({ projectId: project.id, worktreePath: paths[0]! });
    expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(2);
  });

  it("reads a sibling whose warning never appears once per cooldown, not after every fetch", async () => {
    const { service, executor: fakeExecutor, clock } = createFetchService();
    const sibling = siblingPath("registry-mismatch");
    await seedTargets(service, fakeExecutor, { [sibling]: status() });
    // The registry never reports a warning for it, so the predicate never settles.
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async () => status());
    const failedTurn = async () => {
      vi.mocked(fakeExecutor.gitFetch).mockRejectedValueOnce(new Error("offline"));
      await service.refreshAfterTurn({ projectId: project.id });
    };

    await failedTurn();
    clock.ms += TURN_REMOTE_FETCH_MIN_INTERVAL_MS;
    await failedTurn();
    clock.ms += TURN_REMOTE_FETCH_MIN_INTERVAL_MS;
    await failedTurn();
    expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(3);
    expect(statusReadsAt(fakeExecutor, sibling)).toBe(1);

    clock.ms += POST_FETCH_SIBLING_READ_COOLDOWN_MS;
    await failedTurn();
    expect(statusReadsAt(fakeExecutor, sibling)).toBe(2);
  });

  it("clears a sibling's warning when origin is restored inside the cooldown", async () => {
    const { service, executor: fakeExecutor, clock } = createFetchService();
    const sibling = siblingPath("flapping");
    await seedTargets(service, fakeExecutor, { [sibling]: status() });
    // The supervisor attaches the warning only while the last fetch failed.
    let originBroken = false;
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async () =>
      originBroken ? { ...status(), remoteFetchProblem: fetchProblem } : status(),
    );
    const siblingStatus = () =>
      service.getSnapshot().targets[
        gitTargetKey({ hostId: "host-1", projectId: project.id, worktreePath: sibling })
      ]?.status;

    // Origin breaks: the sibling gains the warning without a turn of its own.
    originBroken = true;
    vi.mocked(fakeExecutor.gitFetch).mockRejectedValueOnce(new Error("offline"));
    await service.refreshAfterTurn({ projectId: project.id });
    expect(siblingStatus()?.remoteFetchProblem).toBeDefined();

    // Restored 45 s later, well inside the cooldown: the flip still reads it.
    clock.ms += 45_000;
    originBroken = false;
    await service.refreshAfterTurn({ projectId: project.id });
    expect(statusReadsAt(fakeExecutor, sibling)).toBe(2);
    expect(siblingStatus()?.remoteFetchProblem).toBeUndefined();
  });

  it("reuses a status read begun after the fetch for a joined turn, and still polls its pull request", async () => {
    const { service, executor: fakeExecutor } = createFetchService();
    const turnPath = siblingPath("joined");
    await seedTargets(service, fakeExecutor, { [turnPath]: status() });
    const fetchGate = Promise.withResolvers<undefined>();
    vi.mocked(fakeExecutor.gitFetch).mockReturnValueOnce(fetchGate.promise);
    vi.mocked(fakeExecutor.ghPollPullRequests).mockClear();
    // The joined turn's own refresh starts after the fan-out's read has published.
    const refreshTarget = service.refreshTarget.bind(service);
    vi.spyOn(service, "refreshTarget").mockImplementation(async (input) => {
      if (input.worktreePath === turnPath) await new Promise((resolve) => setTimeout(resolve, 20));
      return refreshTarget(input);
    });
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async () => ({
      ...status(),
      remoteFetchProblem: fetchProblem,
    }));

    const starter = service.refreshAfterTurn({ projectId: project.id });
    await vi.waitFor(() => expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(1));
    const joined = service.refreshAfterTurn({ projectId: project.id, worktreePath: turnPath });
    fetchGate.reject(new Error("offline"));
    await Promise.all([starter, joined]);

    expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(1);
    // Only the fan-out read it; the joined turn reused that status.
    expect(statusReadsAt(fakeExecutor, turnPath)).toBe(1);
    expect(fakeExecutor.ghPollPullRequests).toHaveBeenCalled();
    expect(
      service.getSnapshot().targets[worktreeKey(turnPath)]?.status?.remoteFetchProblem,
    ).toEqual(fetchProblem);
  });

  it("does not let a delayed reconcile result overwrite a newer fan-out status", async () => {
    const { service, executor: fakeExecutor } = createFetchService();
    const sibling = siblingPath("reconciled");
    const sha = "a".repeat(40);
    const staleStatus = { ...status("feat"), tracking: "origin/feat", ahead: 2, headSha: sha };
    await seedTargets(service, fakeExecutor, { [sibling]: staleStatus });
    vi.mocked(fakeExecutor.ghGetPrForBranch).mockResolvedValue(
      pr({ headSha: sha, isCrossRepository: false, source: forgeFixture() }),
    );
    vi.mocked(fakeExecutor.gitReconcileTrackingRef).mockResolvedValue({
      changed: true,
      action: "fast-forwarded",
      trackingRef: "refs/remotes/origin/feat",
      from: "b".repeat(40),
      to: sha,
    });
    const reconcileRead = Promise.withResolvers<GitStatusResult>();
    let reads = 0;
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async (input) => {
      if (pathOf(input) !== sibling) return status();
      reads += 1;
      if (reads === 1) return staleStatus;
      // The reconcile's own re-read waits; the fan-out's later read is fast.
      return reads === 2 ? reconcileRead.promise : { ...staleStatus, ahead: 0, behind: 3 };
    });

    const refresh = service.refreshTarget({ projectId: project.id, worktreePath: sibling });
    await vi.waitFor(() => expect(reads).toBe(2));
    vi.mocked(fakeExecutor.gitFetch).mockRejectedValueOnce(new Error("offline"));
    await service.refreshAfterTurn({ projectId: project.id });
    expect(service.getSnapshot().targets[worktreeKey(sibling)]?.status?.behind).toBe(3);
    reconcileRead.resolve({ ...staleStatus, ahead: 1 });
    await refresh;

    expect(service.getSnapshot().targets[worktreeKey(sibling)]?.status?.behind).toBe(3);
    expect(service.getSnapshot().targets[worktreeKey(sibling)]?.status?.ahead).toBe(0);
  });

  it("publishes no source info when its status read lost to a newer one", async () => {
    const { service, executor: fakeExecutor } = createFetchService();
    const sibling = siblingPath("source-info");
    await seedTargets(service, fakeExecutor, { [sibling]: status() });
    const sourceGate = Promise.withResolvers<{
      sourceBranch: string;
      commitsAhead: number;
      sourceAhead: number;
    }>();
    vi.mocked(fakeExecutor.gitGetWorktreeSourceBranch).mockImplementation(() => sourceGate.promise);
    const before = service.getSnapshot().targets[worktreeKey(sibling)]?.sourceInfo;
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async () => status());

    const refresh = service.refreshTarget({ projectId: project.id, worktreePath: sibling });
    await vi.waitFor(() => expect(fakeExecutor.gitGetWorktreeSourceBranch).toHaveBeenCalled());
    vi.mocked(fakeExecutor.gitFetch).mockRejectedValueOnce(new Error("offline"));
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async () => ({
      ...status(),
      remoteFetchProblem: fetchProblem,
    }));
    await service.refreshAfterTurn({ projectId: project.id });
    sourceGate.resolve({ sourceBranch: "elsewhere", commitsAhead: 9, sourceAhead: 9 });
    await refresh;

    const target = service.getSnapshot().targets[worktreeKey(sibling)];
    expect(target?.status?.remoteFetchProblem).toEqual(fetchProblem);
    expect(target?.sourceInfo).toEqual(before);
  });

  it("starts no queued fan-out read once the project was removed", async () => {
    const { service, executor: fakeExecutor, current } = createFetchService();
    const names = ["s1", "s2", "s3", "s4", "s5"].map(siblingPath);
    await seedTargets(
      service,
      fakeExecutor,
      Object.fromEntries(names.map((path) => [path, status()])),
    );
    const gate = Promise.withResolvers<GitStatusResult>();
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async () => gate.promise);
    vi.mocked(fakeExecutor.gitFetch).mockRejectedValueOnce(new Error("offline"));

    const turn = service.refreshAfterTurn({ projectId: project.id });
    await vi.waitFor(() =>
      expect(fakeExecutor.getGitStatus).toHaveBeenCalledTimes(MAX_CONCURRENT_STATUS_READS),
    );
    current.project = null;
    gate.resolve({ ...status(), remoteFetchProblem: fetchProblem });
    await turn.catch(() => undefined);

    expect(fakeExecutor.getGitStatus).toHaveBeenCalledTimes(MAX_CONCURRENT_STATUS_READS);
    expect(
      names.filter(
        (path) => service.getSnapshot().targets[worktreeKey(path)]?.status?.remoteFetchProblem,
      ),
    ).toEqual([]);
  });

  it("flags 50 known worktrees from one failed fetch with bounded reads", async () => {
    const { service, executor: fakeExecutor } = createFetchService();
    const paths = Array.from({ length: 50 }, (_, i) => siblingPath(`w${i}`));
    await seedTargets(
      service,
      fakeExecutor,
      Object.fromEntries(paths.map((path) => [path, status()])),
    );
    const fetchGate = Promise.withResolvers<undefined>();
    vi.mocked(fakeExecutor.gitFetch).mockReturnValueOnce(fetchGate.promise);
    let failed = false;
    let active = 0;
    let maxActive = 0;
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      return failed ? { ...status(), remoteFetchProblem: fetchProblem } : status();
    });

    // Two turns end at a time, as the host's turn-refresh service schedules them.
    const queue = [...paths];
    const worker = async () => {
      for (let path = queue.shift(); path; path = queue.shift()) {
        await service.refreshAfterTurn({ projectId: project.id, worktreePath: path });
      }
    };
    const workers = Promise.all([worker(), worker()]);
    await vi.waitFor(() => expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    failed = true;
    fetchGate.reject(new Error("offline"));
    await workers;

    expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(1);
    for (const path of paths) {
      expect(service.getSnapshot().targets[worktreeKey(path)]?.status?.remoteFetchProblem).toEqual(
        fetchProblem,
      );
    }
    // The root is read once for the single outcome (the fan-out runs once).
    expect(statusReadsAt(fakeExecutor, "/repo")).toBe(1);
    expect(vi.mocked(fakeExecutor.getGitStatus).mock.calls.length).toBeLessThanOrEqual(2 * 50 + 1);
    expect(maxActive).toBeLessThanOrEqual(2 + MAX_CONCURRENT_STATUS_READS);
  });

  it("retries a sibling whose post-fetch read rejected, without waiting out the cooldown", async () => {
    const { service, executor: fakeExecutor, clock } = createFetchService();
    const sibling = siblingPath("flaky");
    await seedTargets(service, fakeExecutor, { [sibling]: status() });
    let siblingReads = 0;
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async (input) => {
      if (pathOf(input) === sibling && (siblingReads += 1) === 1) throw new Error("git refused");
      return status();
    });
    vi.mocked(fakeExecutor.gitFetch).mockRejectedValueOnce(new Error("offline"));
    await service.refreshAfterTurn({ projectId: project.id });
    expect(statusReadsAt(fakeExecutor, sibling)).toBe(1);

    // Same result again, well inside the cooldown: the failed read did not use it up.
    clock.ms += TURN_REMOTE_FETCH_MIN_INTERVAL_MS;
    vi.mocked(fakeExecutor.gitFetch).mockRejectedValueOnce(new Error("offline"));
    await service.refreshAfterTurn({ projectId: project.id });
    expect(statusReadsAt(fakeExecutor, sibling)).toBe(2);
  });

  it("does not publish source info looked up beside a reused status that a newer read replaced", async () => {
    const { service, executor: fakeExecutor, clock } = createFetchService();
    const turnPath = siblingPath("reused");
    await seedTargets(service, fakeExecutor, { [turnPath]: status() });
    const before = service.getSnapshot().targets[worktreeKey(turnPath)]?.sourceInfo;
    expect(before).toBeDefined();
    const sourceGate = Promise.withResolvers<{
      sourceBranch: string;
      commitsAhead: number;
      sourceAhead: number;
    }>();
    vi.mocked(fakeExecutor.gitGetWorktreeSourceBranch).mockClear();
    vi.mocked(fakeExecutor.gitGetWorktreeSourceBranch).mockImplementation(() => sourceGate.promise);
    const fetchGate = Promise.withResolvers<undefined>();
    vi.mocked(fakeExecutor.gitFetch).mockReturnValueOnce(fetchGate.promise);
    // The joined turn's own refresh starts after the fan-out's read has published.
    const refreshTarget = service.refreshTarget.bind(service);
    vi.spyOn(service, "refreshTarget").mockImplementation(async (input) => {
      if (input.worktreePath === turnPath) await new Promise((resolve) => setTimeout(resolve, 20));
      return refreshTarget(input);
    });
    let reads = 0;
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async (input) => {
      if (pathOf(input) !== turnPath) return status();
      reads += 1;
      return reads === 1 ? { ...status(), remoteFetchProblem: fetchProblem } : status();
    });

    const starter = service.refreshAfterTurn({ projectId: project.id });
    await vi.waitFor(() => expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(1));
    const joined = service.refreshAfterTurn({ projectId: project.id, worktreePath: turnPath });
    fetchGate.reject(new Error("offline"));
    await vi.waitFor(() => expect(fakeExecutor.gitGetWorktreeSourceBranch).toHaveBeenCalled());
    // A later successful fetch clears the warning with a newer read while the lookup waits.
    clock.ms += TURN_REMOTE_FETCH_MIN_INTERVAL_MS;
    await service.refreshAfterTurn({ projectId: project.id });
    expect(
      service.getSnapshot().targets[worktreeKey(turnPath)]?.status?.remoteFetchProblem,
    ).toBeUndefined();
    sourceGate.resolve({ sourceBranch: "elsewhere", commitsAhead: 9, sourceAhead: 9 });
    await Promise.all([starter, joined]);

    expect(reads).toBe(2);
    expect(service.getSnapshot().targets[worktreeKey(turnPath)]?.sourceInfo).toEqual(before);
  });

  it("blocks the next fetch for the refusal window counted from the refusal", async () => {
    const { service, executor: fakeExecutor, clock } = createFetchService();
    // The fetch waits (for a limiter slot, say) while the clock moves on, then is refused.
    vi.mocked(fakeExecutor.gitFetch).mockImplementation(async () => {
      clock.ms += 40_000;
      throw new GitProcessAdmissionRefusalError("busy", { code: GIT_REPOSITORY_BUSY_CODE });
    });

    await service.refreshAfterTurn({ projectId: project.id, worktreePath });
    expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(1);

    // 40 s after the attempt began but only moments after the refusal.
    await service.refreshAfterTurn({ projectId: project.id, worktreePath });
    expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(1);
    clock.ms += REMOTE_FETCH_REFUSAL_RETRY_MS - 1;
    await service.refreshAfterTurn({ projectId: project.id, worktreePath });
    expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(1);
    clock.ms += 1;
    await service.refreshAfterTurn({ projectId: project.id, worktreePath });
    expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(2);
  });
});

describe("GitStateService tracking-ref reconcile", () => {
  const sha = "a".repeat(40);
  const worktreePath = "/repo/.poracode/worktrees/a";
  const worktreeLocation = buildWorktreeLocation(project.location, worktreePath);
  const targetRef = { hostId: "host-1", projectId: project.id, worktreePath };

  function staleStatus(overrides: Partial<GitStatusResult> = {}): GitStatusResult {
    return { ...status("feat"), tracking: "origin/feat", ahead: 2, headSha: sha, ...overrides };
  }

  function forgeSource(overrides: Partial<ForgeRepository> = {}): ForgeRepository {
    return {
      forge: "github",
      host: "github.com",
      repository: "poracode/repo",
      remote: "origin",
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
      },
      ...overrides,
    };
  }

  function sameRepoPr(overrides: Partial<PrData> = {}): PrData {
    return pr({ headSha: sha, isCrossRepository: false, source: forgeSource(), ...overrides });
  }

  function setup(
    options: {
      status?: GitStatusResult;
      pr?: PrData | null;
      changed?: boolean;
      overrides?: Partial<GitStateServiceOptions>;
    } = {},
  ) {
    const { service, executor: fakeExecutor } = createService(options.overrides);
    vi.mocked(fakeExecutor.getGitStatus).mockResolvedValue(options.status ?? staleStatus());
    vi.mocked(fakeExecutor.ghGetPrForBranch).mockResolvedValue(
      options.pr === undefined ? sameRepoPr() : options.pr,
    );
    if (options.changed) {
      vi.mocked(fakeExecutor.gitReconcileTrackingRef).mockResolvedValue({
        changed: true,
        action: "fast-forwarded",
        trackingRef: "refs/remotes/origin/feat",
        from: "b".repeat(40),
        to: sha,
      });
    }
    return { service, fakeExecutor };
  }

  function targetAhead(service: GitStateService): number | undefined {
    return service.getSnapshot().targets[gitTargetKey(targetRef)]?.status?.ahead;
  }

  it("fast-forwards a stale tracking ref and publishes the corrected status", async () => {
    const { service, fakeExecutor } = setup({ changed: true });
    vi.mocked(fakeExecutor.getGitStatus)
      .mockResolvedValueOnce(staleStatus())
      .mockResolvedValueOnce(staleStatus({ ahead: 0 }));

    await service.refreshTarget({ projectId: project.id, worktreePath });

    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(1);
    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledWith({
      mode: "pull-request",
      projectLocation: worktreeLocation,
      branch: "feat",
      remote: "origin",
      repository: { host: "github.com", repository: "poracode/repo" },
      pr: { state: "open", headSha: sha, isCrossRepository: false },
    });
    expect(fakeExecutor.getGitStatus).toHaveBeenCalledTimes(2);
    expect(targetAhead(service)).toBe(0);
  });

  it.each<[string, { status?: GitStatusResult; pr?: PrData | null }]>([
    ["a cross-repository pull request", { pr: sameRepoPr({ isCrossRepository: true }) }],
    [
      "a pull request without a cross-repository flag",
      { pr: pr({ headSha: sha, source: forgeSource() }) },
    ],
    [
      "a pull request without a head commit",
      { pr: pr({ isCrossRepository: false, source: forgeSource() }) },
    ],
    [
      "a pull request without a source repository",
      { pr: pr({ headSha: sha, isCrossRepository: false }) },
    ],
    ["a branch without a pull request", { pr: null }],
    ["a branch that is not ahead", { status: staleStatus({ ahead: 0 }) }],
    ["a branch without an upstream", { status: staleStatus({ tracking: "" }) }],
    ["an upstream with another branch name", { status: staleStatus({ tracking: "origin/main" }) }],
    [
      "an upstream on another remote than the pull request's",
      { pr: sameRepoPr({ source: forgeSource({ remote: "upstream" }) }) },
    ],
  ])("does not reconcile for %s", async (_label, options) => {
    const { service, fakeExecutor } = setup(options);

    await service.refreshTarget({ projectId: project.id, worktreePath });

    expect(fakeExecutor.gitReconcileTrackingRef).not.toHaveBeenCalled();
    expect(fakeExecutor.getGitStatus).toHaveBeenCalledTimes(1);
  });

  it("does not reconcile when the explicit branch is not the checked-out branch", async () => {
    const { service, fakeExecutor } = setup();

    await service.refreshTarget({ projectId: project.id, worktreePath, branch: "other" });

    expect(fakeExecutor.ghPollPullRequests).toHaveBeenCalled();
    expect(fakeExecutor.gitReconcileTrackingRef).not.toHaveBeenCalled();
  });

  it("uses the pull request's remote name for the upstream check and payload", async () => {
    const { service, fakeExecutor } = setup({
      status: staleStatus({ tracking: "upstream/feat" }),
      pr: sameRepoPr({ source: forgeSource({ remote: "upstream" }) }),
    });

    await service.refreshTarget({ projectId: project.id, worktreePath });

    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "pull-request", branch: "feat", remote: "upstream" }),
    );
  });

  it("does not reconcile against a higher-numbered cached pull request that outranks the poll", async () => {
    const { service, fakeExecutor } = setup({ pr: sameRepoPr({ number: 7 }) });
    service.applyObservedPullRequest(
      { projectId: project.id, headBranch: "feat" },
      sameRepoPr({ number: 12 }),
    );

    await service.refreshTarget({ projectId: project.id, worktreePath });

    expect(fakeExecutor.ghPollPullRequests).toHaveBeenCalled();
    expect(fakeExecutor.gitReconcileTrackingRef).not.toHaveBeenCalled();
    expect(
      service.getSnapshot().pullRequests[
        pullRequestKey({ hostId: "host-1", projectId: project.id, prNumber: 12 })
      ]?.data.number,
    ).toBe(12);
  });

  it("sends the pull request's forge identity so the remote can be verified against it", async () => {
    const { service, fakeExecutor } = setup({
      pr: sameRepoPr({
        source: forgeSource({
          forge: "gitlab",
          host: "gitlab.example",
          repository: "group/sub/app",
        }),
      }),
    });

    await service.refreshTarget({ projectId: project.id, worktreePath });

    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledWith(
      expect.objectContaining({
        remote: "origin",
        repository: { host: "gitlab.example", repository: "group/sub/app" },
      }),
    );
  });

  it("does not reconcile from a cached pull request when the poll is blocked", async () => {
    const { service, fakeExecutor } = setup();
    // The first read caches the PR in the snapshot; the reconcile it triggers is forgotten.
    await service.refreshTarget({ projectId: project.id, worktreePath });
    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(1);
    vi.mocked(fakeExecutor.gitReconcileTrackingRef).mockClear();

    const problem: GithubPollingProblem = {
      kind: "authentication",
      executionHost: "host",
      retryAt: "2026-07-28T12:01:00.000Z",
    };
    vi.mocked(fakeExecutor.ghPollPullRequests).mockResolvedValue({ status: "blocked", problem });
    vi.mocked(fakeExecutor.getGitStatus).mockResolvedValue(staleStatus({ ahead: 3 }));
    vi.mocked(fakeExecutor.gitProjectSnapshot).mockResolvedValue({
      status: staleStatus({ ahead: 3 }),
      branches: { current: "feat", branches: [] },
      worktrees: [],
      ghAvailable: true,
    });

    await service.refreshTarget({ projectId: project.id, worktreePath });
    await service.refreshTarget({ projectId: project.id });
    expect(fakeExecutor.ghPollPullRequests).toHaveBeenCalledTimes(3);

    expect(
      Object.values(service.getSnapshot().pullRequests).map((entry) => entry.data.number),
    ).toEqual([42]);
    expect(fakeExecutor.gitReconcileTrackingRef).not.toHaveBeenCalled();
  });

  it("passes a merged pull request's state through", async () => {
    const { service, fakeExecutor } = setup({ pr: sameRepoPr({ state: "merged" }) });

    await service.refreshTarget({ projectId: project.id, worktreePath });

    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledWith(
      expect.objectContaining({ pr: { state: "merged", headSha: sha, isCrossRepository: false } }),
    );
  });

  it("attempts identical inputs once and again when the ahead count changes", async () => {
    const { service, fakeExecutor } = setup();

    await service.refreshTarget({ projectId: project.id, worktreePath });
    await service.refreshTarget({ projectId: project.id, worktreePath });
    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(1);

    vi.mocked(fakeExecutor.getGitStatus).mockResolvedValue(staleStatus({ ahead: 3 }));
    await service.refreshTarget({ projectId: project.id, worktreePath });
    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(2);

    await service.refreshTarget({ projectId: project.id, worktreePath });
    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(2);
  });

  describe("retries", () => {
    function setupWithClock() {
      const clock = { ms: Date.parse("2026-07-28T12:00:00.000Z") };
      const harness = setup({ overrides: { now: () => new Date(clock.ms) } });
      return { ...harness, clock };
    }

    it("retries a transient refusal only after the retry delay", async () => {
      const { service, fakeExecutor, clock } = setupWithClock();
      vi.mocked(fakeExecutor.gitReconcileTrackingRef).mockResolvedValue({
        changed: false,
        reason: "head-unknown",
      });

      await service.refreshTarget({ projectId: project.id, worktreePath });
      clock.ms += TRACKING_REF_RECONCILE_RETRY_MS - 1;
      await service.refreshTarget({ projectId: project.id, worktreePath });
      expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(1);

      clock.ms += 1;
      await service.refreshTarget({ projectId: project.id, worktreePath });
      expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(2);

      // The retry reserved the same delay again.
      await service.refreshTarget({ projectId: project.id, worktreePath });
      expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(2);
    });

    it("retries a terminal refusal only after the long delay", async () => {
      const { service, fakeExecutor, clock } = setupWithClock();
      vi.mocked(fakeExecutor.gitReconcileTrackingRef).mockResolvedValue({
        changed: false,
        reason: "not-fast-forward",
      });

      await service.refreshTarget({ projectId: project.id, worktreePath });
      clock.ms += 10 * 60_000;
      await service.refreshTarget({ projectId: project.id, worktreePath });
      expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(1);

      clock.ms += TRACKING_REF_RECONCILE_TERMINAL_RETRY_MS - 10 * 60_000 - 1;
      await service.refreshTarget({ projectId: project.id, worktreePath });
      expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(1);

      clock.ms += 31 * 60_000 - TRACKING_REF_RECONCILE_TERMINAL_RETRY_MS + 1;
      await service.refreshTarget({ projectId: project.id, worktreePath });
      expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(2);
    });

    it("retries after the retry delay when the reconcile call rejects", async () => {
      const { service, fakeExecutor, clock } = setupWithClock();
      vi.mocked(fakeExecutor.gitReconcileTrackingRef).mockRejectedValue(
        new Error("supervisor gone"),
      );

      await expect(
        service.refreshTarget({ projectId: project.id, worktreePath }),
      ).resolves.toBeUndefined();
      expect(targetAhead(service)).toBe(2);
      expect(fakeExecutor.getGitStatus).toHaveBeenCalledTimes(1);

      clock.ms += TRACKING_REF_RECONCILE_RETRY_MS - 1;
      await service.refreshTarget({ projectId: project.id, worktreePath });
      expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(1);

      clock.ms += 1;
      await service.refreshTarget({ projectId: project.id, worktreePath });
      expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(2);
    });

    it("treats a different forge identity as a different input", async () => {
      const { service, fakeExecutor } = setupWithClock();
      vi.mocked(fakeExecutor.gitReconcileTrackingRef).mockResolvedValue({
        changed: false,
        reason: "repository-mismatch",
      });

      await service.refreshTarget({ projectId: project.id, worktreePath });
      await service.refreshTarget({ projectId: project.id, worktreePath });
      expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(1);

      vi.mocked(fakeExecutor.ghGetPrForBranch).mockResolvedValue(
        sameRepoPr({ source: forgeSource({ repository: "poracode/renamed" }) }),
      );
      await service.refreshTarget({ projectId: project.id, worktreePath });
      expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(2);
    });
  });

  it("does not re-read status when nothing changed", async () => {
    const { service, fakeExecutor } = setup();
    vi.mocked(fakeExecutor.gitReconcileTrackingRef).mockResolvedValue({
      changed: false,
      reason: "commit-missing",
    });

    await service.refreshTarget({ projectId: project.id, worktreePath });

    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(1);
    expect(fakeExecutor.getGitStatus).toHaveBeenCalledTimes(1);
    expect(targetAhead(service)).toBe(2);
  });

  it("keeps the read status when the corrected status cannot be read", async () => {
    const { service, fakeExecutor } = setup({ changed: true });
    vi.mocked(fakeExecutor.getGitStatus)
      .mockResolvedValueOnce(staleStatus())
      .mockRejectedValueOnce(new Error("git busy"));

    await expect(
      service.refreshTarget({ projectId: project.id, worktreePath }),
    ).resolves.toBeUndefined();

    expect(targetAhead(service)).toBe(2);
  });

  it("reconciles the project root and corrects both its project and target status", async () => {
    const { service, fakeExecutor } = setup({ changed: true });
    vi.mocked(fakeExecutor.gitProjectSnapshot).mockResolvedValue({
      status: staleStatus(),
      branches: { current: "feat", branches: [] },
      worktrees: [],
      ghAvailable: true,
    });
    vi.mocked(fakeExecutor.getGitStatus).mockResolvedValue(staleStatus({ ahead: 0 }));

    await service.refreshTarget({ projectId: project.id });

    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(1);
    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledWith({
      mode: "pull-request",
      projectLocation: project.location,
      branch: "feat",
      remote: "origin",
      repository: { host: "github.com", repository: "poracode/repo" },
      pr: { state: "open", headSha: sha, isCrossRepository: false },
    });
    expect(fakeExecutor.getGitStatus).toHaveBeenCalledWith({ projectLocation: project.location });
    const projectRef = { hostId: "host-1", projectId: project.id };
    const snapshot = service.getSnapshot();
    expect(snapshot.projects[gitProjectKey(projectRef)]?.status?.ahead).toBe(0);
    expect(snapshot.targets[gitTargetKey(projectRef)]?.status?.ahead).toBe(0);
    expect(snapshot.projects[gitProjectKey(projectRef)]?.branches).toEqual({
      current: "feat",
      branches: [],
    });
  });
});
function forgeFixture(): ForgeRepository {
  return {
    forge: "github",
    host: "github.com",
    repository: "poracode/repo",
    remote: "origin",
    capabilities: {
      mergeMethods: ["merge"],
      reviewDecisions: ["approve"],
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
    },
  };
}

describe("GitStateService branch-head reconcile", () => {
  const sha = "a".repeat(40);
  const worktreePath = "/repo/.poracode/worktrees/a";
  const worktreeLocation = buildWorktreeLocation(project.location, worktreePath);

  function staleStatus(overrides: Partial<GitStatusResult> = {}): GitStatusResult {
    return { ...status("feat"), tracking: "origin/feat", ahead: 2, headSha: sha, ...overrides };
  }

  function setup(
    options: {
      status?: GitStatusResult;
      pr?: PrData | null;
      fetchFails?: boolean;
      blocked?: boolean;
    } = {},
  ) {
    const { service, executor: fakeExecutor } = createService();
    vi.mocked(fakeExecutor.getGitStatus).mockResolvedValue(options.status ?? staleStatus());
    vi.mocked(fakeExecutor.ghGetPrForBranch).mockResolvedValue(
      options.pr === undefined ? null : options.pr,
    );
    if (options.fetchFails)
      vi.mocked(fakeExecutor.gitFetch).mockRejectedValue(new Error("offline"));
    if (options.blocked) {
      const problem: GithubPollingProblem = {
        kind: "unavailable",
        executionHost: "local",
        retryAt: "2026-07-28T13:00:00.000Z",
      };
      vi.mocked(fakeExecutor.ghPollPullRequests).mockResolvedValue({ status: "blocked", problem });
    }
    return { service, fakeExecutor };
  }

  /** Turn refresh: fetch (maybe failing), then the target read + poll + reconcile. */
  async function refreshAfterTurn(service: GitStateService) {
    await service.refreshAfterTurn({ projectId: project.id, worktreePath });
  }

  it("asks the forge for the branch head when the poll found no PR, the fetch failed and the branch is ahead", async () => {
    const { service, fakeExecutor } = setup({ fetchFails: true });

    await refreshAfterTurn(service);

    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(1);
    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledWith({
      mode: "branch-head",
      projectLocation: worktreeLocation,
      branch: "feat",
      remote: "origin",
    });
  });

  it.each<[string, Parameters<typeof setup>[0]]>([
    ["a healthy fetch", { fetchFails: false }],
    ["a blocked poll", { fetchFails: true, blocked: true }],
    [
      "a tracking ref on another remote",
      { fetchFails: true, status: staleStatus({ tracking: "upstream/feat" }) },
    ],
    ["a branch that is not ahead", { fetchFails: true, status: staleStatus({ ahead: 0 }) }],
    ["a branch without an upstream", { fetchFails: true, status: staleStatus({ tracking: "" }) }],
  ])("does not use branch-head mode for %s", async (_label, options) => {
    const { service, fakeExecutor } = setup(options);

    await refreshAfterTurn(service);

    expect(fakeExecutor.gitReconcileTrackingRef).not.toHaveBeenCalled();
  });

  it.each<[string, PrData]>([
    [
      "a same-repository pull request without a source",
      pr({ number: 7, headSha: sha, isCrossRepository: false }),
    ],
    ["a cross-repository pull request", pr({ headSha: sha, isCrossRepository: true })],
    [
      "a pull request without a head commit",
      pr({ isCrossRepository: false, source: { ...forgeFixture() } }),
    ],
  ])(
    "treats %s as no evidence and uses branch-head mode after a failed fetch",
    async (_label, existing) => {
      const { service, fakeExecutor } = setup({ fetchFails: true, pr: existing });

      await refreshAfterTurn(service);

      expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(1);
      expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledWith({
        mode: "branch-head",
        projectLocation: worktreeLocation,
        branch: "feat",
        remote: "origin",
      });
    },
  );

  it("does not use branch-head mode for an unusable pull request when the fetch is healthy", async () => {
    const { service, fakeExecutor } = setup({
      pr: pr({ headSha: sha, isCrossRepository: true }),
    });

    await refreshAfterTurn(service);

    expect(fakeExecutor.gitReconcileTrackingRef).not.toHaveBeenCalled();
  });

  it("remembers the attempt so a repeat does not call the forge again", async () => {
    const clock = { ms: Date.parse("2026-07-28T12:00:00.000Z") };
    const { service, executor: fakeExecutor } = createService({ now: () => new Date(clock.ms) });
    vi.mocked(fakeExecutor.getGitStatus).mockResolvedValue(staleStatus());
    vi.mocked(fakeExecutor.ghGetPrForBranch).mockResolvedValue(null);
    vi.mocked(fakeExecutor.gitFetch).mockRejectedValue(new Error("offline"));
    vi.mocked(fakeExecutor.gitReconcileTrackingRef).mockResolvedValue({
      changed: false,
      reason: "head-unknown",
    });

    await service.refreshAfterTurn({ projectId: project.id, worktreePath });
    await service.refreshAfterTurn({ projectId: project.id, worktreePath });
    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(1);

    clock.ms += TRACKING_REF_RECONCILE_RETRY_MS;
    await service.refreshAfterTurn({ projectId: project.id, worktreePath });
    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(2);
  });

  it.each<"remote-branch-missing" | "up-to-date">(["remote-branch-missing", "up-to-date"])(
    "retries a branch-head %s refusal after the short delay, since the remote can change",
    async (reason) => {
      const clock = { ms: Date.parse("2026-07-28T12:00:00.000Z") };
      const { service, executor: fakeExecutor } = createService({ now: () => new Date(clock.ms) });
      vi.mocked(fakeExecutor.getGitStatus).mockResolvedValue(staleStatus());
      vi.mocked(fakeExecutor.ghGetPrForBranch).mockResolvedValue(null);
      vi.mocked(fakeExecutor.gitFetch).mockRejectedValue(new Error("offline"));
      vi.mocked(fakeExecutor.gitReconcileTrackingRef).mockResolvedValue({
        changed: false,
        reason,
      });

      await service.refreshAfterTurn({ projectId: project.id, worktreePath });
      clock.ms += TRACKING_REF_RECONCILE_RETRY_MS - 1;
      await service.refreshAfterTurn({ projectId: project.id, worktreePath });
      expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(1);

      clock.ms += 1;
      await service.refreshAfterTurn({ projectId: project.id, worktreePath });
      expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(2);
    },
  );

  it("keeps a pull-request-mode remote-branch-missing refusal terminal", async () => {
    const clock = { ms: Date.parse("2026-07-28T12:00:00.000Z") };
    const { service, executor: fakeExecutor } = createService({ now: () => new Date(clock.ms) });
    vi.mocked(fakeExecutor.getGitStatus).mockResolvedValue(staleStatus());
    vi.mocked(fakeExecutor.ghGetPrForBranch).mockResolvedValue(
      pr({ headSha: sha, isCrossRepository: false, source: forgeFixture() }),
    );
    vi.mocked(fakeExecutor.gitReconcileTrackingRef).mockResolvedValue({
      changed: false,
      reason: "remote-branch-missing",
    });

    await service.refreshTarget({ projectId: project.id, worktreePath });
    clock.ms += TRACKING_REF_RECONCILE_RETRY_MS;
    await service.refreshTarget({ projectId: project.id, worktreePath });
    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(1);

    clock.ms += TRACKING_REF_RECONCILE_TERMINAL_RETRY_MS;
    await service.refreshTarget({ projectId: project.id, worktreePath });
    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(2);
  });

  it("re-reads and publishes the status when the branch head repair changed the ref", async () => {
    const { service, fakeExecutor } = setup({ fetchFails: true });
    vi.mocked(fakeExecutor.gitReconcileTrackingRef).mockResolvedValue({
      changed: true,
      action: "fast-forwarded",
      trackingRef: "refs/remotes/origin/feat",
      from: "b".repeat(40),
      to: sha,
    });
    // The checkout reads stale, then repaired; the project root's post-fetch read is separate.
    let checkoutReads = 0;
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async ({ projectLocation }) => {
      if (
        (projectLocation as { path: string }).path !== (worktreeLocation as { path: string }).path
      )
        return staleStatus({ ahead: 0 });
      checkoutReads += 1;
      return checkoutReads === 1 ? staleStatus() : staleStatus({ ahead: 0 });
    });

    await refreshAfterTurn(service);

    expect(
      service.getSnapshot().targets[
        gitTargetKey({ hostId: "host-1", projectId: project.id, worktreePath })
      ]?.status?.ahead,
    ).toBe(0);
  });
});

describe("GitStateService project-wide pull request poll reconcile", () => {
  const sha = "a".repeat(40);
  const worktreeA = "/repo/.poracode/worktrees/a";
  const worktreeB = "/repo/.poracode/worktrees/b";
  const projectRef = { hostId: "host-1", projectId: project.id };

  const forge = forgeFixture;

  function aheadStatus(branch: string): GitStatusResult {
    return { ...status(branch), tracking: `origin/${branch}`, ahead: 2, headSha: sha };
  }

  /** A service whose snapshot already holds ahead-of-remote statuses for two worktrees. */
  async function setup(blocked = false) {
    const { service, executor: fakeExecutor } = createService();
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async ({ projectLocation }) =>
      aheadStatus(
        projectLocation.kind === "posix" && projectLocation.path === worktreeA
          ? "feat-a"
          : "feat-b",
      ),
    );
    vi.mocked(fakeExecutor.ghGetPrForBranch).mockResolvedValue(null);
    await service.refreshTarget({ projectId: project.id, worktreePath: worktreeA });
    await service.refreshTarget({ projectId: project.id, worktreePath: worktreeB });
    vi.mocked(fakeExecutor.gitReconcileTrackingRef).mockClear();
    const prA = pr({ number: 1, headSha: sha, isCrossRepository: false, source: forge() });
    const prB = pr({ number: 2, headSha: sha, isCrossRepository: false, source: forge() });
    vi.mocked(fakeExecutor.ghPollPullRequests).mockImplementation(async () =>
      blocked
        ? {
            status: "blocked",
            problem: {
              kind: "unavailable",
              executionHost: "local",
              retryAt: "2026-07-28T13:00:00.000Z",
            },
          }
        : {
            status: "ready",
            prs: { "feat-a": prA, "feat-b": prB },
            pullRequests: [
              { ...summary(), pr: prA, headBranch: "feat-a" },
              { ...summary(), pr: prB, headBranch: "feat-b" },
            ],
          },
    );
    return { service, fakeExecutor };
  }

  it("reconciles a worktree target from a fresh project-wide poll", async () => {
    const { service, fakeExecutor } = await setup();

    await service.refreshProjectPullRequests(project.id);

    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledWith({
      mode: "pull-request",
      projectLocation: buildWorktreeLocation(project.location, worktreeA),
      branch: "feat-a",
      remote: "origin",
      repository: { host: "github.com", repository: "poracode/repo" },
      pr: { state: "open", headSha: sha, isCrossRepository: false },
    });
    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(2);
  });

  it("does nothing when the project-wide poll is blocked", async () => {
    const { service, fakeExecutor } = await setup(true);

    await service.refreshProjectPullRequests(project.id);

    expect(fakeExecutor.gitReconcileTrackingRef).not.toHaveBeenCalled();
  });

  it("reconciles eligible targets one after the other, never concurrently", async () => {
    const { service, fakeExecutor } = await setup();
    let active = 0;
    let maxActive = 0;
    vi.mocked(fakeExecutor.gitReconcileTrackingRef).mockImplementation(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return { changed: false, reason: "up-to-date" };
    });

    await service.refreshProjectPullRequests(project.id);

    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(2);
    expect(maxActive).toBe(1);
  });

  it("publishes the corrected status of a reconciled worktree target", async () => {
    const { service, fakeExecutor } = await setup();
    vi.mocked(fakeExecutor.gitReconcileTrackingRef).mockResolvedValue({
      changed: true,
      action: "fast-forwarded",
      trackingRef: "refs/remotes/origin/feat-a",
      from: "b".repeat(40),
      to: sha,
    });
    vi.mocked(fakeExecutor.getGitStatus).mockImplementation(async ({ projectLocation }) => ({
      ...aheadStatus(
        projectLocation.kind === "posix" && projectLocation.path === worktreeA
          ? "feat-a"
          : "feat-b",
      ),
      ahead: 0,
    }));

    await service.refreshProjectPullRequests(project.id);

    const targets = service.getSnapshot().targets;
    expect(targets[gitTargetKey({ ...projectRef, worktreePath: worktreeA })]?.status?.ahead).toBe(
      0,
    );
    expect(targets[gitTargetKey({ ...projectRef, worktreePath: worktreeB })]?.status?.ahead).toBe(
      0,
    );
  });

  it("skips a branch whose published pull request superseded the poll while it was in flight", async () => {
    const { service, fakeExecutor } = await setup();
    const poll = vi.mocked(fakeExecutor.ghPollPullRequests).getMockImplementation()!;
    vi.mocked(fakeExecutor.ghPollPullRequests).mockImplementation(async (input) => {
      const result = await poll(input);
      // A merged pull request for feat-a lands while the open-PR poll is in flight.
      service.applyObservedPullRequest(
        { projectId: project.id, headBranch: "feat-a" },
        pr({ number: 3, state: "merged", headSha: sha, isCrossRepository: false, source: forge() }),
        undefined,
        { replaceBranch: true },
      );
      return result;
    });

    await service.refreshProjectPullRequests(project.id);

    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(1);
    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledWith(
      expect.objectContaining({ branch: "feat-b" }),
    );
  });

  it("skips a branch the poll reports without a pull request when the snapshot holds one", async () => {
    const { service, fakeExecutor } = await setup();
    service.applyObservedPullRequest(
      { projectId: project.id, headBranch: "feat-a" },
      pr({ number: 3, state: "merged", headSha: sha, isCrossRepository: false, source: forge() }),
    );
    vi.mocked(fakeExecutor.ghPollPullRequests).mockResolvedValue({
      status: "ready",
      prs: {},
      pullRequests: [],
    });

    await service.refreshProjectPullRequests(project.id);

    expect(fakeExecutor.gitReconcileTrackingRef).not.toHaveBeenCalled();
  });

  it("never runs more than the global limit of reconcile calls for 50 projects", async () => {
    const projects = new Map<string, Project>();
    for (let i = 0; i < 50; i += 1) {
      projects.set(`p${i}`, {
        ...project,
        id: `p${i}`,
        location: { kind: "posix", path: `/repo-${i}` },
      });
    }
    const { service, executor: fakeExecutor } = createService({
      getProject: (id) => projects.get(id) ?? null,
      getProjects: () => [...projects.values()],
    });
    vi.mocked(fakeExecutor.getGitStatus).mockResolvedValue(aheadStatus("feat-a"));
    vi.mocked(fakeExecutor.ghGetPrForBranch).mockResolvedValue(
      pr({ number: 1, headSha: sha, isCrossRepository: false, source: forge() }),
    );
    let active = 0;
    let maxActive = 0;
    vi.mocked(fakeExecutor.gitReconcileTrackingRef).mockImplementation(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
      return { changed: false, reason: "commit-missing" };
    });

    await Promise.all(
      [...projects.keys()].map((projectId) =>
        service.refreshTarget({ projectId, worktreePath: worktreeA }),
      ),
    );

    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(50);
    expect(maxActive).toBe(MAX_CONCURRENT_RECONCILES);
  });

  it("skips a queued repair whose pull request was observed merged while it waited for a slot", async () => {
    const { service, executor: fakeExecutor } = createService({
      getProject: (id) => ({ ...project, id, location: { kind: "posix", path: `/repo-${id}` } }),
    });
    vi.mocked(fakeExecutor.getGitStatus).mockResolvedValue(aheadStatus("feat-a"));
    vi.mocked(fakeExecutor.ghGetPrForBranch).mockResolvedValue(
      pr({ number: 1, headSha: sha, isCrossRepository: false, source: forge() }),
    );
    const gate = Promise.withResolvers<{ changed: false; reason: "commit-missing" }>();
    vi.mocked(fakeExecutor.gitReconcileTrackingRef).mockReturnValue(gate.promise);

    const running = ["a", "b"].map((projectId) =>
      service.refreshTarget({ projectId, worktreePath: worktreeA }),
    );
    await vi.waitFor(() =>
      expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(MAX_CONCURRENT_RECONCILES),
    );
    const queued = service.refreshTarget({ projectId: "c", worktreePath: worktreeA });
    await vi.waitFor(() =>
      expect(service.getSnapshot().pullRequestKeyByBranch).toHaveProperty([
        pullRequestBranchKey({ hostId: "host-1", projectId: "c" }, "feat-a"),
      ]),
    );
    // The open pull request is observed merged while its repair waits.
    service.applyObservedPullRequest(
      { projectId: "c", headBranch: "feat-a" },
      pr({ number: 1, state: "merged", headSha: sha, isCrossRepository: false, source: forge() }),
    );
    gate.resolve({ changed: false, reason: "commit-missing" });
    await Promise.all([...running, queued]);

    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(MAX_CONCURRENT_RECONCILES);
  });

  it("drops queued reconcile calls on dispose without calling the executor", async () => {
    const { service, executor: fakeExecutor } = createService({
      getProject: (id) => ({ ...project, id, location: { kind: "posix", path: `/repo-${id}` } }),
    });
    vi.mocked(fakeExecutor.getGitStatus).mockResolvedValue(aheadStatus("feat-a"));
    vi.mocked(fakeExecutor.ghGetPrForBranch).mockResolvedValue(
      pr({ number: 1, headSha: sha, isCrossRepository: false, source: forge() }),
    );
    const gate = Promise.withResolvers<{ changed: false; reason: "commit-missing" }>();
    vi.mocked(fakeExecutor.gitReconcileTrackingRef).mockReturnValue(gate.promise);

    const refreshes = ["a", "b", "c", "d"].map((projectId) =>
      service.refreshTarget({ projectId, worktreePath: worktreeA }),
    );
    await vi.waitFor(() =>
      expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(MAX_CONCURRENT_RECONCILES),
    );
    const disposed = service.dispose();
    gate.resolve({ changed: false, reason: "commit-missing" });
    await disposed;
    await Promise.allSettled(refreshes);

    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(MAX_CONCURRENT_RECONCILES);
  });
});
describe("GitStateService host-wide fetch and poll limits", () => {
  const ids = Array.from({ length: 50 }, (_, i) => `p${i}`);

  function manyProjects() {
    const projects = new Map<string, Project>(
      ids.map((id) => [id, { ...project, id, location: { kind: "posix", path: `/repo-${id}` } }]),
    );
    return createService({
      getProject: (id) => projects.get(id) ?? null,
      getProjects: () => [...projects.values()],
    });
  }

  function trackConcurrency<A extends unknown[], R>(run: (...args: A) => Promise<R>, delayMs = 2) {
    const state = { active: 0, max: 0, calls: 0 };
    const wrapped = async (...args: A) => {
      state.calls += 1;
      state.active += 1;
      state.max = Math.max(state.max, state.active);
      try {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return await run(...args);
      } finally {
        state.active -= 1;
      }
    };
    return { state, wrapped };
  }

  it("runs at most the limit of fetches and PR polls at once for interests in 50 projects", async () => {
    const { service, executor: fakeExecutor } = manyProjects();
    const fetches = trackConcurrency(async () => undefined);
    const polls = trackConcurrency(async (): Promise<GhPollPullRequestsResult> => ({
      status: "ready",
      prs: {},
      pullRequests: [],
    }));
    vi.mocked(fakeExecutor.gitFetch).mockImplementation(fetches.wrapped);
    vi.mocked(fakeExecutor.ghPollPullRequests).mockImplementation(polls.wrapped);

    await service.refreshInterests(
      ids.flatMap((projectId) => [
        { kind: "target" as const, projectId },
        { kind: "project-pull-requests" as const, projectId },
      ]),
      { fetchRemote: true },
    );

    expect(fetches.state.calls).toBe(50);
    expect(fetches.state.max).toBe(MAX_CONCURRENT_REMOTE_FETCHES);
    expect(polls.state.calls).toBe(100);
    expect(polls.state.max).toBe(MAX_CONCURRENT_PR_POLLS);
  });

  function saturatedPolls() {
    const { service, executor: fakeExecutor } = manyProjects();
    const gates: Array<PromiseWithResolvers<GhPollPullRequestsResult>> = [];
    const order: Array<{ path: string; retry: boolean }> = [];
    vi.mocked(fakeExecutor.ghPollPullRequests).mockImplementation(async (input) => {
      order.push({
        path: input.projectLocation.kind === "posix" ? input.projectLocation.path : "",
        retry: input.retry === true,
      });
      const gate = Promise.withResolvers<GhPollPullRequestsResult>();
      gates.push(gate);
      return gate.promise;
    });
    return { service, fakeExecutor, gates, order };
  }

  const ready: GhPollPullRequestsResult = { status: "ready", prs: {}, pullRequests: [] };

  it("admits a user-triggered poll queued behind background polls first", async () => {
    const { service, gates, order } = saturatedPolls();
    const background = ids
      .slice(0, MAX_CONCURRENT_PR_POLLS + 2)
      .map((id) => service.refreshProject(id));
    await vi.waitFor(() => expect(order).toHaveLength(MAX_CONCURRENT_PR_POLLS));
    const user = service.refreshProject("p40", { afterMutation: true });
    await vi.waitFor(() =>
      expect(service.getSnapshot().projects).toHaveProperty([
        gitProjectKey({ hostId: "host-1", projectId: "p40" }),
      ]),
    );

    gates[0]!.resolve(ready);
    await vi.waitFor(() => expect(order).toHaveLength(MAX_CONCURRENT_PR_POLLS + 1));

    expect(order[MAX_CONCURRENT_PR_POLLS]).toEqual({ path: "/repo-p40", retry: true });
    // Background work is not starved: it follows once no priority work waits.
    for (const gate of gates) gate.resolve(ready);
    await vi.waitFor(() => expect(order).toHaveLength(MAX_CONCURRENT_PR_POLLS + 3));
    for (const gate of gates) gate.resolve(ready);
    await Promise.all([...background, user]);
  });

  it("makes no further executor calls for waiting work after dispose", async () => {
    const { service, fakeExecutor, gates, order } = saturatedPolls();
    const fetchGate = Promise.withResolvers<undefined>();
    vi.mocked(fakeExecutor.gitFetch).mockReturnValue(fetchGate.promise);
    const refreshes = ids
      .slice(0, MAX_CONCURRENT_PR_POLLS + 3)
      .map((id) => service.refreshProject(id));
    const fetches = service.refreshInterests(
      ids.slice(0, MAX_CONCURRENT_REMOTE_FETCHES + 3).map((projectId) => ({
        kind: "target" as const,
        projectId,
        worktreePath: "/wt",
      })),
      { fetchRemote: true },
    );
    await vi.waitFor(() => expect(order).toHaveLength(MAX_CONCURRENT_PR_POLLS));
    await vi.waitFor(() =>
      expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(MAX_CONCURRENT_REMOTE_FETCHES),
    );

    const disposed = service.dispose();
    for (const gate of gates) gate.resolve(ready);
    fetchGate.resolve(undefined);
    await disposed;
    await Promise.allSettled([...refreshes, fetches]);

    expect(order).toHaveLength(MAX_CONCURRENT_PR_POLLS);
    expect(fakeExecutor.gitFetch).toHaveBeenCalledTimes(MAX_CONCURRENT_REMOTE_FETCHES);
  });
});

describe("GitStateService per-project fetch ordering", () => {
  it("lets a project refresh as soon as its own fetch settles while another fetch stalls", async () => {
    const projects = new Map<string, Project>(
      ["a", "b"].map((id) => [
        id,
        { ...project, id, location: { kind: "posix", path: `/repo-${id}` } },
      ]),
    );
    const { service, executor: fakeExecutor } = createService({
      getProject: (id) => projects.get(id) ?? null,
      getProjects: () => [...projects.values()],
    });
    const stalled = Promise.withResolvers<undefined>();
    vi.mocked(fakeExecutor.gitFetch).mockImplementation(async ({ projectLocation }) =>
      projectLocation.kind === "posix" && projectLocation.path === "/repo-a"
        ? stalled.promise
        : undefined,
    );
    const statusCalledFor = (id: string) =>
      vi
        .mocked(fakeExecutor.getGitStatus)
        .mock.calls.some(
          ([input]) =>
            JSON.stringify(input.projectLocation) ===
            JSON.stringify(buildWorktreeLocation(projects.get(id)!.location, `/wt-${id}`)),
        );

    const refreshing = service.refreshInterests(
      ["a", "b"].map((projectId) => ({
        kind: "target" as const,
        projectId,
        worktreePath: `/wt-${projectId}`,
      })),
      { fetchRemote: true },
    );
    await vi.waitFor(() => expect(statusCalledFor("b")).toBe(true));
    expect(statusCalledFor("a")).toBe(false);

    stalled.resolve(undefined);
    await refreshing;
    expect(statusCalledFor("a")).toBe(true);
  });
});

describe("GitStateService reconcile admission rechecks", () => {
  const sha = "a".repeat(40);
  const worktreeFor = (projectId: string) => `/wt-${projectId}`;

  function aheadStatus(branch: string): GitStatusResult {
    return { ...status(branch), tracking: `origin/${branch}`, ahead: 2, headSha: sha };
  }

  function sameRepoPr(overrides: Partial<PrData> = {}): PrData {
    return pr({
      number: 1,
      headSha: sha,
      isCrossRepository: false,
      source: forgeFixture(),
      ...overrides,
    });
  }

  /** Two reconciles hold every slot; the caller queues more behind them. */
  function saturated() {
    const projects = new Map<string, Project>(
      ["a", "b", "c", "d"].map((id) => [
        id,
        { ...project, id, location: { kind: "posix", path: `/repo-${id}` } },
      ]),
    );
    const { service, executor: fakeExecutor } = createService({
      getProject: (id) => projects.get(id) ?? null,
      getProjects: () => [...projects.values()],
    });
    vi.mocked(fakeExecutor.getGitStatus).mockResolvedValue(aheadStatus("feat-a"));
    vi.mocked(fakeExecutor.gitProjectSnapshot).mockResolvedValue({
      status: aheadStatus("feat-a"),
      branches: { current: "feat-a", branches: [] },
      worktrees: [],
      ghAvailable: true,
    });
    vi.mocked(fakeExecutor.ghGetPrForBranch).mockResolvedValue(sameRepoPr());
    const gate = Promise.withResolvers<{ changed: false; reason: "commit-missing" }>();
    const order: string[] = [];
    vi.mocked(fakeExecutor.gitReconcileTrackingRef).mockImplementation(async (payload) => {
      order.push(payload.projectLocation.kind === "posix" ? payload.projectLocation.path : "");
      return gate.promise;
    });
    const fill = async () => {
      const running = ["a", "b"].map((projectId) =>
        service.refreshTarget({ projectId, worktreePath: worktreeFor(projectId) }),
      );
      await vi.waitFor(() =>
        expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(
          MAX_CONCURRENT_RECONCILES,
        ),
      );
      return running;
    };
    const queuedBehind = async (
      projectId: string,
      options: { afterMutation?: boolean; root?: boolean } = {},
    ): Promise<{ readonly queued: Promise<void> }> => {
      const queued = service.refreshTarget({
        projectId,
        ...(options.root ? {} : { worktreePath: worktreeFor(projectId) }),
        ...(options.afterMutation ? { afterMutation: true } : {}),
      });
      await vi.waitFor(() =>
        expect(service.getSnapshot().pullRequestKeyByBranch).toHaveProperty([
          pullRequestBranchKey({ hostId: "host-1", projectId }, "feat-a"),
        ]),
      );
      // The reconcile call follows the publication on the next ticks.
      await new Promise((resolve) => setTimeout(resolve, 0));
      return { queued };
    };
    return { service, fakeExecutor, gate, order, projects, fill, queuedBehind };
  }

  it("admits a user mutation's reconcile before queued background reconciles", async () => {
    const { fakeExecutor, gate, order, fill, queuedBehind } = saturated();
    const running = await fill();
    const { queued: background } = await queuedBehind("c");
    const { queued: user } = await queuedBehind("d", { afterMutation: true });

    gate.resolve({ changed: false, reason: "commit-missing" });
    await Promise.all([...running, background, user]);

    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(4);
    expect(order.slice(MAX_CONCURRENT_RECONCILES)).toEqual([worktreeFor("d"), worktreeFor("c")]);
  });

  it("skips a queued repair whose pull request became cross-repository while it waited", async () => {
    const { service, fakeExecutor, gate, fill, queuedBehind } = saturated();
    const running = await fill();
    const { queued } = await queuedBehind("c");

    service.applyObservedPullRequest(
      { projectId: "c", headBranch: "feat-a" },
      sameRepoPr({ isCrossRepository: true }),
    );
    gate.resolve({ changed: false, reason: "commit-missing" });
    await Promise.all([...running, queued]);

    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(MAX_CONCURRENT_RECONCILES);
  });

  it("skips a queued repair whose project was removed while it waited", async () => {
    const { fakeExecutor, gate, projects, fill, queuedBehind } = saturated();
    const running = await fill();
    const { queued } = await queuedBehind("c");

    projects.delete("c");
    gate.resolve({ changed: false, reason: "commit-missing" });
    await Promise.all([...running, queued]);

    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(MAX_CONCURRENT_RECONCILES);
  });

  it("skips a queued repair whose project moved while it waited", async () => {
    const { fakeExecutor, gate, projects, fill, queuedBehind } = saturated();
    const running = await fill();
    const { queued } = await queuedBehind("c", { root: true });

    projects.set("c", { ...project, id: "c", location: { kind: "posix", path: "/moved" } });
    gate.resolve({ changed: false, reason: "commit-missing" });
    await Promise.all([...running, queued]);

    expect(fakeExecutor.gitReconcileTrackingRef).toHaveBeenCalledTimes(MAX_CONCURRENT_RECONCILES);
  });
});
