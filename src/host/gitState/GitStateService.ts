import type {
  GhPollPullRequestsPayload,
  GhPollPullRequestsResult,
  GitReconcileTrackingRefPayload,
  GitStatusResult,
  GithubPollingProblem,
  PrData,
  PrDetails,
  Project,
  ProjectLocation,
} from "@/shared/contracts";
import type { GitStateServiceOptions } from "./gitStateExecutor";
export type { GitStateExecutor, GitStateServiceOptions } from "./gitStateExecutor";
import {
  applyGitStatePatch,
  emptyGitStateSnapshot,
  gitProjectKey,
  gitTargetKey,
  pullRequestBranchKey,
  pullRequestKey,
  type GitStateInterest,
  type GitStatePatch,
  type GitStateSnapshot,
  type GitTargetRef,
  type PullRequestState,
} from "@/shared/gitState";
import type { SupervisorEvent } from "@/shared/ipc";
import { buildWorktreeLocation } from "@/shared/worktree";
import { isGitProcessAdmissionRefusal } from "@/shared/gitProcessAdmission";
import { projectLocationKey } from "@/shared/projectIdentity";
import { PriorityConcurrencyLimiter, type LimiterLane } from "./PriorityConcurrencyLimiter";

const DEFAULT_POLL_INTERVAL_MS = 30_000;
const DEFAULT_REMOTE_FETCH_INTERVAL_MS = 3 * 60_000;
/** Bound on remembered reconcile inputs so a long-lived host cannot grow the map forever. */
const MAX_RECONCILE_ATTEMPTS = 256;
/** How long a reconcile attempt that may succeed later (a missing object, an error) waits. */
export const TRACKING_REF_RECONCILE_RETRY_MS = 5 * 60_000;
/**
 * How long a refusal that the same inputs will repeat waits. Not forever: the
 * refusal can rest on repository state (a remote's URL, a ref) that the inputs
 * do not capture.
 */
export const TRACKING_REF_RECONCILE_TERMINAL_RETRY_MS = 30 * 60_000;
/** Refusals that the same inputs will repeat: retried only after the long delay. */
const TERMINAL_RECONCILE_REASONS: ReadonlySet<string> = new Set([
  "cross-repository",
  "upstream-mismatch",
  "repository-mismatch",
  "not-merged",
  "up-to-date",
  "not-fast-forward",
  "local-not-in-merged-head",
  "no-tracking-ref",
  "remote-branch-missing",
]);
/**
 * Refusals that depend on the remote's current state. In branch-head mode the
 * inputs do not capture the remote, so they are retried after the short delay.
 */
const BRANCH_HEAD_TRANSIENT_REASONS: ReadonlySet<string> = new Set([
  "up-to-date",
  "remote-branch-missing",
]);
/** Most `gitReconcileTrackingRef` calls in flight at once across all projects. */
export const MAX_CONCURRENT_RECONCILES = 2;
/** Most `git fetch` processes running at once across all projects. */
export const MAX_CONCURRENT_REMOTE_FETCHES = 2;
/** Most `ghPollPullRequests` calls in flight at once across all projects. */
export const MAX_CONCURRENT_PR_POLLS = 4;
/** Status-only reads that follow a remote fetch, host-wide. */
export const MAX_CONCURRENT_STATUS_READS = 2;
/** Minimum spacing between the fetches that follow an agent turn's end. */
export const TURN_REMOTE_FETCH_MIN_INTERVAL_MS = 30_000;
/**
 * A worktree target is fan-out-read for the same fetch result (failing or
 * working) at most once per this window; a flip to the other result reads it
 * again at once, so a warning set by one fetch is cleared by the next.
 */
export const POST_FETCH_SIBLING_READ_COOLDOWN_MS = 5 * 60_000;
/** After git refuses to start a fetch (admission), the next attempt waits this long. */
export const REMOTE_FETCH_REFUSAL_RETRY_MS = 30_000;

/** Host-side hooks that observe the service without changing what it publishes. */
export interface GitStateServiceHooks {
  /**
   * Called when a background `git fetch` rejects, at most once per distinct
   * error message per project until a fetch for that project succeeds.
   */
  readonly onRemoteFetchError?:
    | ((input: { projectId: string; error: unknown }) => void)
    | undefined;
}

/**
 * One PR reading folded into its snapshot entry. `existing` is spread first so a
 * core/details publish keeps the review-bundle fields (`files`, `diff`,
 * `reviewThreads`) and their freshness stamps, which only
 * {@link GitStateService.refreshPullRequestReviewBundle} fetches.
 */
function mergePullRequestState(input: {
  readonly existing: PullRequestState | undefined;
  readonly ref: PullRequestState["ref"];
  readonly data: PullRequestState["data"];
  readonly details: PrDetails | undefined;
  readonly at: string;
}): PullRequestState {
  // GitHub cannot reopen a merged PR; lagging reads must not undo that observation.
  if (input.existing?.data.state === "merged" && input.data.state !== "merged") {
    return input.existing;
  }
  return {
    ...input.existing,
    ref: input.ref,
    data: input.data,
    ...(input.details ? { details: input.details } : {}),
    freshness: {
      ...input.existing?.freshness,
      core: input.at,
      ...(input.details ? { details: input.at } : {}),
    },
  };
}

/** What a settled remote fetch tells the refreshes that wait on it. */
type RemoteFetchOutcome = {
  /**
   * The status-read stamp when the fetch settled. A status read stamped above it
   * began after the fetch's refs landed; a lower one may predate them.
   */
  readonly completedStamp: number;
  /** The fetch failed, so the fetch-problem warning is now true. */
  readonly failed: boolean;
};

export class GitStateService {
  private snapshot: GitStateSnapshot = emptyGitStateSnapshot();
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly pendingWork = new Set<Promise<unknown>>();
  private readonly interestsByOwner = new Map<string, readonly GitStateInterest[]>();
  private readonly lastRemoteFetchAt = new Map<string, number>();
  private readonly lastRemoteFetchError = new Map<string, string>();
  /** Reconcile input key → epoch ms before which it is not retried. */
  private readonly reconcileAttempts = new Map<string, number>();
  private readonly reconcileLimiter = new PriorityConcurrencyLimiter(MAX_CONCURRENT_RECONCILES);
  private readonly fetchLimiter = new PriorityConcurrencyLimiter(MAX_CONCURRENT_REMOTE_FETCHES);
  private readonly prPollLimiter = new PriorityConcurrencyLimiter(MAX_CONCURRENT_PR_POLLS);
  private readonly statusLimiter = new PriorityConcurrencyLimiter(MAX_CONCURRENT_STATUS_READS);
  private readonly remoteFetchInFlight = new Map<string, Promise<RemoteFetchOutcome | undefined>>();
  /**
   * Orders status reads without the wall clock: a stamp is taken when a read
   * starts and a publish is accepted only while no newer read has published.
   * The per-target maps below are bounded by the known targets, like
   * `snapshot.targets` (the snapshot has no removal path to prune them from).
   */
  private statusReadStamp = 0;
  private readonly publishedStatusStamp = new Map<string, number>();
  /** Worktree target key → its last post-fetch fan-out read: when, and for which fetch result. */
  private readonly siblingReadAt = new Map<
    string,
    { readonly at: number; readonly failed: boolean }
  >();
  /** Project id → epoch ms before which a refused fetch is not attempted again. */
  private readonly fetchRefusedUntil = new Map<string, number>();
  private readonly fannedOutFetches = new WeakSet<RemoteFetchOutcome>();
  /** Watcher-driven reads of known, uninterested targets; `rerun` marks a change mid-read. */
  private readonly knownTargetReads = new Map<string, { rerun: boolean }>();
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private disposed = false;
  private disposal: Promise<void> | null = null;

  constructor(private readonly options: GitStateServiceOptions & GitStateServiceHooks) {}

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.schedulePollIfNeeded();
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposed = true;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    this.interestsByOwner.clear();
    this.lastRemoteFetchAt.clear();
    this.remoteFetchInFlight.clear();
    this.lastRemoteFetchError.clear();
    this.reconcileAttempts.clear();
    this.publishedStatusStamp.clear();
    this.siblingReadAt.clear();
    this.fetchRefusedUntil.clear();
    // Queued work wakes up, sees the disposal and gives up without a call.
    this.reconcileLimiter.close();
    this.fetchLimiter.close();
    this.prPollLimiter.close();
    this.statusLimiter.close();
    this.disposal = Promise.allSettled([...this.pendingWork]).then(() => undefined);
    return this.disposal;
  }

  private beginStatusRead(): number {
    return ++this.statusReadStamp;
  }

  /** False when a read that started later already published this target's status. */
  private acceptStatusRead(targetKey: string, stamp: number): boolean {
    if ((this.publishedStatusStamp.get(targetKey) ?? 0) > stamp) return false;
    this.publishedStatusStamp.set(targetKey, stamp);
    return true;
  }

  getSnapshot(): GitStateSnapshot {
    return this.snapshot;
  }

  setInterests(ownerId: string, interests: readonly GitStateInterest[]): void {
    if (this.disposed) return;
    if (interests.length === 0) {
      this.clearInterests(ownerId);
      return;
    }
    const previous = this.interestsByOwner.get(ownerId);
    if (previous && this.interestsEqual(previous, interests)) return;
    this.interestsByOwner.set(ownerId, interests);
    this.releaseUninterestedReviewBundles();
    this.schedulePollIfNeeded();
    void this.refreshInterests(interests, { fetchRemote: true });
  }

  clearInterests(ownerId: string): void {
    this.interestsByOwner.delete(ownerId);
    this.releaseUninterestedReviewBundles();
    if (this.interestsByOwner.size === 0 && this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private hasReviewBundleInterest(projectId: string, prNumber: number): boolean {
    const key = pullRequestKey({
      hostId: this.options.hostId,
      projectId,
      prNumber,
    });
    for (const interests of this.interestsByOwner.values()) {
      for (const interest of interests) {
        if (
          interest.kind === "pull-request" &&
          interest.includeReviewBundle === true &&
          pullRequestKey({
            hostId: this.options.hostId,
            projectId: interest.projectId,
            prNumber: interest.prNumber,
          }) === key
        )
          return true;
      }
    }
    return false;
  }

  /**
   * B5: review bundles (diffs, files, threads) can be tens of megabytes and
   * are fetched only for a client that declared `includeReviewBundle`. When the
   * last such interest ends, drop the bundle fields and their freshness stamps
   * from the snapshot while keeping the PR's core/details rows.
   */
  private releaseUninterestedReviewBundles(): void {
    if (this.disposed) return;
    const held = new Set<string>();
    for (const interests of this.interestsByOwner.values()) {
      for (const interest of interests) {
        if (interest.kind === "pull-request" && interest.includeReviewBundle === true) {
          held.add(
            pullRequestKey({
              hostId: this.options.hostId,
              projectId: interest.projectId,
              prNumber: interest.prNumber,
            }),
          );
        }
      }
    }
    const released: Record<string, PullRequestState> = {};
    for (const [key, state] of Object.entries(this.snapshot.pullRequests)) {
      if (held.has(key)) continue;
      if (
        state.files === undefined &&
        state.diff === undefined &&
        state.reviewThreads === undefined &&
        state.freshness.files === undefined &&
        state.freshness.diff === undefined &&
        state.freshness.reviewThreads === undefined
      )
        continue;
      released[key] = {
        ...state,
        files: undefined,
        diff: undefined,
        reviewThreads: undefined,
        freshness: {
          ...state.freshness,
          files: undefined,
          diff: undefined,
          reviewThreads: undefined,
        },
      };
    }
    if (Object.keys(released).length > 0) this.publish({ pullRequests: released });
  }

  observeSupervisorEvent(event: SupervisorEvent): void {
    if (this.disposed) return;
    if (event.type === "github-polling-status") {
      const locationKey = projectLocationKey(event.projectLocation);
      for (const project of this.options.getProjects()) {
        const locations = [
          project.location,
          ...Object.values(this.snapshot.targets)
            .filter((target) => target.ref.projectId === project.id && target.ref.worktreePath)
            .map((target) => buildWorktreeLocation(project.location, target.ref.worktreePath!)),
        ];
        if (locations.some((location) => projectLocationKey(location) === locationKey))
          this.publishPollingProblem(project.id, event.problem);
      }
      return;
    }
    if (event.type !== "git-changed" && event.type !== "project-tree-changed") return;
    if (event.type === "project-tree-changed" && event.gitChanged === false) return;
    void this.refreshInterestedProject(event.projectId, event.type === "git-changed");
    this.refreshKnownTargetStatus(event.projectId, event.worktreePath);
  }

  /**
   * Re-read a target the snapshot already serves when its watcher reports a
   * change and no interest covers it. Interests are capped, but every known
   * target keeps feeding remote thread summaries, so without this a checkout an
   * agent commits in while out of interest would keep showing its pre-commit
   * +/- until something else reads it. Watchers only run for checkouts some
   * client keeps visible, so this stays bounded by what is on screen. A change
   * during an in-flight read schedules one more read.
   */
  private refreshKnownTargetStatus(projectId: string, worktreePath?: string): void {
    const ref: GitTargetRef = {
      hostId: this.options.hostId,
      projectId,
      ...(worktreePath ? { worktreePath } : {}),
    };
    const targetKey = gitTargetKey(ref);
    const projectKey = gitProjectKey({ hostId: this.options.hostId, projectId });
    const hasStatus = Boolean(
      this.snapshot.targets[targetKey]?.status ??
      (!worktreePath ? this.snapshot.projects[projectKey]?.status : undefined),
    );
    if (!hasStatus) return;
    for (const interests of this.interestsByOwner.values()) {
      for (const interest of interests) {
        if (
          interest.kind === "target" &&
          interest.projectId === projectId &&
          interest.worktreePath === worktreePath
        ) {
          return;
        }
      }
    }
    const inFlight = this.knownTargetReads.get(targetKey);
    if (inFlight) {
      inFlight.rerun = true;
      return;
    }
    const entry = { rerun: false };
    this.knownTargetReads.set(targetKey, entry);
    void this.track(async () => {
      try {
        do {
          entry.rerun = false;
          await this.statusLimiter
            .run("background", () => this.readKnownTargetStatus(projectId, ref, targetKey))
            .catch(() => undefined);
        } while (entry.rerun && !this.disposed);
      } finally {
        this.knownTargetReads.delete(targetKey);
      }
    });
  }

  private async readKnownTargetStatus(
    projectId: string,
    ref: GitTargetRef,
    targetKey: string,
  ): Promise<void> {
    const project = this.options.getProject(projectId);
    if (this.disposed || !project) return;
    const locationKey = projectLocationKey(project.location);
    const projectLocation = ref.worktreePath
      ? buildWorktreeLocation(project.location, ref.worktreePath)
      : project.location;
    const stamp = this.beginStatusRead();
    const status = await this.options.executor.getGitStatus({ projectLocation });
    const currentProject = this.options.getProject(projectId);
    if (
      this.disposed ||
      !currentProject ||
      projectLocationKey(currentProject.location) !== locationKey
    ) {
      return;
    }
    const projectKey = gitProjectKey({ hostId: this.options.hostId, projectId });
    const existingTarget = this.snapshot.targets[targetKey];
    const existingProject = ref.worktreePath ? undefined : this.snapshot.projects[projectKey];
    if (!existingTarget && !existingProject) return;
    if (!this.acceptStatusRead(targetKey, stamp)) return;
    const refreshedAt = this.timestamp();
    const branchChanged = existingTarget?.status?.branch !== status.branch;
    const nextPullRequestKey = branchChanged
      ? status.branch
        ? (this.snapshot.pullRequestKeyByBranch[
            pullRequestBranchKey({ hostId: this.options.hostId, projectId }, status.branch)
          ] ?? null)
        : null
      : existingTarget?.pullRequestKey;
    this.publish({
      ...(existingProject
        ? { projects: { [projectKey]: { ...existingProject, status, refreshedAt } } }
        : {}),
      targets: {
        [targetKey]: {
          ...existingTarget,
          ref,
          status,
          ...(nextPullRequestKey !== undefined ? { pullRequestKey: nextPullRequestKey } : {}),
          refreshedAt,
        },
      },
    });
  }

  async refreshProject(
    projectId: string,
    options: {
      readonly afterMutation?: boolean | undefined;
      /** Bypass the supervisor's GitHub backoff for the PR poll; defaults to `afterMutation`. */
      readonly prPollRetry?: boolean | undefined;
    } = {},
  ): Promise<void> {
    const project = this.requireProject(projectId);
    await this.dedupe(
      `project:${projectId}`,
      async () => {
        const observe = this.options.beginWorktreeObservation?.(projectId, project.location);
        const stamp = this.beginStatusRead();
        const result = await this.options.executor.gitProjectSnapshot({
          projectLocation: project.location,
          includeGhCheck: true,
        });
        if (this.disposed) return;
        const currentProject = this.options.getProject(projectId);
        if (
          !currentProject ||
          projectLocationKey(currentProject.location) !== projectLocationKey(project.location)
        )
          return;
        const worktrees =
          result.worktrees && observe && (await observe(result.worktrees)) === false
            ? undefined
            : result.worktrees;
        if (observe && result.worktrees) {
          const latest = this.disposed ? null : this.options.getProject(projectId);
          if (
            !latest ||
            projectLocationKey(latest.location) !== projectLocationKey(project.location)
          )
            return;
        }
        const refreshedAt = this.timestamp();
        const projectRef = { hostId: this.options.hostId, projectId };
        const projectKey = gitProjectKey(projectRef);
        const targetRef: GitTargetRef = projectRef;
        const targetKey = gitTargetKey(targetRef);
        // A newer read (a post-fetch status read, a reconcile) may have published
        // while the snapshot ran; its status stays.
        const publishStatus = result.status ? this.acceptStatusRead(targetKey, stamp) : false;
        this.publish({
          projects: {
            [projectKey]: {
              ...this.snapshot.projects[projectKey],
              ref: projectRef,
              ...(result.status && publishStatus ? { status: result.status } : {}),
              ...(result.branches ? { branches: result.branches } : {}),
              ...(worktrees ? { worktrees } : {}),
              ...(result.ghAvailable !== null ? { ghAvailable: result.ghAvailable } : {}),
              refreshedAt,
            },
          },
          targets: {
            [targetKey]: {
              ...this.snapshot.targets[targetKey],
              ref: targetRef,
              ...(result.status && publishStatus ? { status: result.status } : {}),
              refreshedAt,
            },
          },
        });

        if (result.status?.branch && result.ghAvailable !== false) {
          const { data: pr, fresh } = await this.pollPullRequestForBranch(
            projectId,
            result.status.branch,
            options,
          );
          if (fresh) {
            await this.reconcileTrackingRef({
              projectId,
              location: project.location,
              resolveLocation: () => this.options.getProject(projectId)?.location,
              priority: options.prPollRetry ?? options.afterMutation,
              status: result.status,
              pr,
              currentStatus: () => this.snapshot.targets[targetKey]?.status,
              publishStatus: (next, readStamp) => {
                if (!this.acceptStatusRead(targetKey, readStamp)) return;
                const existingProject = this.snapshot.projects[projectKey];
                const existingTarget = this.snapshot.targets[targetKey];
                const nextRefreshedAt = this.timestamp();
                this.publish({
                  projects: {
                    [projectKey]: {
                      ...existingProject,
                      ref: projectRef,
                      status: next,
                      refreshedAt: nextRefreshedAt,
                    },
                  },
                  targets: {
                    [targetKey]: {
                      ...existingTarget,
                      ref: targetRef,
                      status: next,
                      refreshedAt: nextRefreshedAt,
                    },
                  },
                });
              },
            });
          }
        }
      },
      options.afterMutation,
    );
  }

  private async refreshWorktrees(projectId: string): Promise<void> {
    const project = this.requireProject(projectId);
    await this.dedupe(`worktrees:${projectId}`, async () => {
      const observe = this.options.beginWorktreeObservation?.(projectId, project.location);
      const { worktrees } = await this.options.executor.gitListWorktrees({
        projectLocation: project.location,
      });
      if (this.disposed) return;
      const currentProject = this.options.getProject(projectId);
      if (
        !currentProject ||
        projectLocationKey(currentProject.location) !== projectLocationKey(project.location)
      )
        return;
      if (observe) {
        if (!(await observe(worktrees))) return;
        const latest = this.disposed ? null : this.options.getProject(projectId);
        if (!latest || projectLocationKey(latest.location) !== projectLocationKey(project.location))
          return;
      }
      const ref = { hostId: this.options.hostId, projectId };
      const key = gitProjectKey(ref);
      this.publish({
        projects: {
          [key]: { ...this.snapshot.projects[key], ref, worktrees, refreshedAt: this.timestamp() },
        },
      });
    });
  }

  async refreshTarget(input: {
    readonly projectId: string;
    readonly worktreePath?: string | undefined;
    readonly branch?: string | undefined;
    readonly includePrDetails?: boolean | undefined;
    readonly afterMutation?: boolean | undefined;
    /** Bypass the supervisor's GitHub backoff for the PR poll; defaults to `afterMutation`. */
    readonly prPollRetry?: boolean | undefined;
    /**
     * Post-turn refreshes only: a published status of this worktree target
     * stamped above this is reused instead of read again. A turn that joined an
     * in-flight fetch ended before that fetch settled, so a read begun after the
     * fetch already shows the turn's changes and the fetched refs.
     */
    readonly reuseStatusReadAfter?: number | undefined;
  }): Promise<void> {
    if (!input.worktreePath) {
      await this.refreshProject(input.projectId, input);
      return;
    }
    const project = this.requireProject(input.projectId);
    const targetRef: GitTargetRef = {
      hostId: this.options.hostId,
      projectId: input.projectId,
      worktreePath: input.worktreePath,
    };
    const targetKey = gitTargetKey(targetRef);
    await this.dedupe(
      `target:${targetKey}`,
      async () => {
        const projectLocation = buildWorktreeLocation(project.location, input.worktreePath!);
        const reusable =
          input.reuseStatusReadAfter !== undefined &&
          (this.publishedStatusStamp.get(targetKey) ?? 0) > input.reuseStatusReadAfter
            ? this.snapshot.targets[targetKey]?.status
            : undefined;
        const reusedStamp = reusable ? this.publishedStatusStamp.get(targetKey) : undefined;
        let stamp: number | undefined;
        let status: GitStatusResult;
        if (reusable) {
          status = reusable;
        } else {
          const lane: LimiterLane = input.afterMutation ? "priority" : "background";
          const loaded = await this.statusLimiter.run(lane, async () => {
            stamp = this.beginStatusRead();
            return this.options.executor.getGitStatus({ projectLocation });
          });
          if (!loaded || this.disposed) return;
          status = loaded;
        }
        if (this.disposed) return;
        const branch = input.branch ?? status.branch;
        const sourceInfo = branch
          ? await this.options.executor
              .gitGetWorktreeSourceBranch({
                projectLocation: project.location,
                branch,
              })
              .catch(() => undefined)
          : undefined;
        if (this.disposed) return;
        // A newer read may have published while the source lookup ran; then
        // neither its status nor the source info computed beside it is published.
        const accepted = stamp === undefined || this.acceptStatusRead(targetKey, stamp);
        // A reused status was not read here: a read that published during the
        // lookup (a reconcile, a fan-out) may name another branch than `sourceInfo`.
        const sourceCurrent =
          stamp !== undefined || this.publishedStatusStamp.get(targetKey) === reusedStamp;
        this.publish({
          targets: {
            [targetKey]: {
              ...this.snapshot.targets[targetKey],
              ref: targetRef,
              ...(accepted && stamp !== undefined ? { status } : {}),
              ...(accepted && sourceCurrent && sourceInfo ? { sourceInfo } : {}),
              refreshedAt: this.timestamp(),
            },
          },
        });
        if (branch) {
          const { data: pr, fresh } = await this.pollPullRequestForBranch(input.projectId, branch, {
            includeDetails: input.includePrDetails,
            afterMutation: input.afterMutation,
            prPollRetry: input.prPollRetry,
          });
          // An explicit `input.branch` can name a branch other than the checkout.
          // A cached reading (blocked poll) is not forge evidence to reconcile against.
          if (fresh && branch === status.branch) {
            await this.reconcileTrackingRef({
              projectId: input.projectId,
              location: projectLocation,
              resolveLocation: () => {
                const current = this.options.getProject(input.projectId);
                return current
                  ? buildWorktreeLocation(current.location, input.worktreePath!)
                  : undefined;
              },
              priority: input.prPollRetry ?? input.afterMutation,
              status,
              pr,
              currentStatus: () => this.snapshot.targets[targetKey]?.status,
              publishStatus: (next, readStamp) => {
                if (!this.acceptStatusRead(targetKey, readStamp)) return;
                this.publish({
                  targets: {
                    [targetKey]: {
                      ...this.snapshot.targets[targetKey],
                      ref: targetRef,
                      status: next,
                      refreshedAt: this.timestamp(),
                    },
                  },
                });
              },
            });
          }
        }
      },
      input.afterMutation,
    );
  }

  async refreshPullRequestForBranch(
    projectId: string,
    branch: string,
    options: {
      readonly includeDetails?: boolean | undefined;
      readonly afterMutation?: boolean | undefined;
    } = {},
  ): Promise<PullRequestState["data"] | null> {
    return (await this.pollPullRequestForBranch(projectId, branch, options)).data;
  }

  /**
   * One branch's PR read. `fresh` is false when the data is only what the
   * snapshot already held (the poll was blocked, or the service shut down), so
   * callers that act on forge facts can tell a new reading from a cached one.
   */
  private async pollPullRequestForBranch(
    projectId: string,
    branch: string,
    options: {
      readonly includeDetails?: boolean | undefined;
      readonly afterMutation?: boolean | undefined;
      readonly prPollRetry?: boolean | undefined;
    },
  ): Promise<{ data: PullRequestState["data"] | null; fresh: boolean }> {
    const project = this.requireProject(projectId);
    const projectRef = { hostId: this.options.hostId, projectId };
    const branchKey = pullRequestBranchKey(projectRef, branch);
    return this.dedupe(
      `pr-branch:${branchKey}:${Boolean(options.includeDetails)}`,
      async () => {
        const initialBranchKey = this.snapshot.pullRequestKeyByBranch[branchKey];
        const initialPullRequests = this.snapshot.pullRequests;
        const result = await this.pollPullRequests(
          {
            projectLocation: project.location,
            branch,
          },
          options.prPollRetry ?? options.afterMutation,
        );
        if (!result || this.disposed) return { data: null, fresh: false };
        this.publishPollingProblem(projectId, result.status === "blocked" ? result.problem : null);
        if (result.status === "blocked") {
          return {
            data: initialBranchKey
              ? (this.snapshot.pullRequests[initialBranchKey]?.data ?? null)
              : null,
            fresh: false,
          };
        }
        const data = result.prs[branch] ?? null;
        const readKey = data ? pullRequestKey({ ...projectRef, prNumber: data.number }) : null;
        // Another reader moved the branch alias during this fetch. Aliasing it to
        // the PR read here (a concurrent project list, say) agrees with this read,
        // so only a different association wins over it.
        const aliasMovedElsewhere = () => {
          const currentKey = this.snapshot.pullRequestKeyByBranch[branchKey];
          return currentKey !== initialBranchKey && currentKey !== readKey;
        };
        if (aliasMovedElsewhere()) {
          const currentKey = this.snapshot.pullRequestKeyByBranch[branchKey];
          // Snapshot data another reader published, not what this poll read.
          return {
            data: currentKey ? (this.snapshot.pullRequests[currentKey]?.data ?? null) : null,
            fresh: false,
          };
        }
        const current = initialBranchKey ? this.snapshot.pullRequests[initialBranchKey] : undefined;
        if (
          current &&
          ((!data && current.data.state === "merged") ||
            (data && current.data.number > data.number))
        ) {
          // The snapshot's PR outranks this reading, so reconcile must not act on it.
          return { data: current.data, fresh: false };
        }
        if (!data) {
          this.publish({
            pullRequestKeyByBranch: { [branchKey]: null },
            targets: this.targetsForBranch(projectId, branch, null),
          });
          return { data: null, fresh: true };
        }

        const ref = { ...projectRef, prNumber: data.number };
        const key = pullRequestKey(ref);
        const fetchedAt = this.timestamp();
        const details = options.includeDetails
          ? await this.options.executor
              .ghGetPrDetails({
                projectLocation: project.location,
                prNumber: data.number,
              })
              .then((detailsResult) => detailsResult.details)
              .catch(() => undefined)
          : undefined;
        if (this.disposed) return { data: null, fresh: false };
        if (aliasMovedElsewhere()) {
          const currentKey = this.snapshot.pullRequestKeyByBranch[branchKey];
          // Snapshot data another reader published, not what this poll read.
          return {
            data: currentKey ? (this.snapshot.pullRequests[currentKey]?.data ?? null) : null,
            fresh: false,
          };
        }
        const latest = this.snapshot.pullRequests[key];
        // A reading of this same PR published during the fetch is kept, but the
        // branch and its targets still associate with it.
        const keepLatest =
          latest !== undefined &&
          latest.data !== initialPullRequests[key]?.data &&
          JSON.stringify(latest.data) !== JSON.stringify(data);
        this.publish({
          ...(keepLatest
            ? {}
            : {
                pullRequests: {
                  [key]: mergePullRequestState({
                    existing: latest,
                    ref,
                    data,
                    details,
                    at: fetchedAt,
                  }),
                },
              }),
          pullRequestKeyByBranch: { [branchKey]: key },
          targets: this.targetsForBranch(projectId, branch, key),
        });
        return keepLatest ? { data: latest.data, fresh: false } : { data, fresh: true };
      },
      options.afterMutation,
    );
  }

  /**
   * Fold a PR reading taken outside this service — the PR-watch loop, which
   * polls its own watches — into the snapshot so remote clients see it on the
   * next patch instead of waiting for their own poll to come around. Publishes
   * only; it never spawns `gh`. `watch` is structural so callers can hand over
   * their `PrWatch` row as-is.
   *
   * The branch alias is left alone when it already points at a different PR:
   * that means a newer PR for the same head branch was discovered elsewhere,
   * and the watched PR must not steal the branch back. An explicit creation
   * can replace that association when a branch is reused for a new PR.
   */
  applyObservedPullRequest(
    watch: { readonly projectId: string; readonly headBranch: string },
    data: PullRequestState["data"],
    details?: PrDetails,
    options: { readonly replaceBranch?: boolean } = {},
  ): void {
    if (this.disposed) return;
    const projectRef = { hostId: this.options.hostId, projectId: watch.projectId };
    const ref = { ...projectRef, prNumber: data.number };
    const key = pullRequestKey(ref);
    const branchKey = pullRequestBranchKey(projectRef, watch.headBranch);
    const existingBranchKey = this.snapshot.pullRequestKeyByBranch[branchKey];
    const ownsBranch =
      options.replaceBranch || existingBranchKey === undefined || existingBranchKey === key;
    this.publish({
      pullRequests: {
        [key]: mergePullRequestState({
          existing: this.snapshot.pullRequests[key],
          ref,
          data,
          details,
          at: this.timestamp(),
        }),
      },
      ...(ownsBranch
        ? {
            pullRequestKeyByBranch: { [branchKey]: key },
            targets: this.targetsForBranch(watch.projectId, watch.headBranch, key),
          }
        : {}),
    });
  }

  async refreshPullRequestReviewBundle(input: {
    readonly projectId: string;
    readonly prNumber: number;
    readonly branch?: string | undefined;
  }): Promise<void> {
    const project = this.requireProject(input.projectId);
    const ref = {
      hostId: this.options.hostId,
      projectId: input.projectId,
      prNumber: input.prNumber,
    };
    const key = pullRequestKey(ref);
    await this.dedupe(`pr-bundle:${key}`, async () => {
      // A bundle fetched for a declared interest must not be published after
      // that last interest disappears while the `gh` calls are in flight.
      // Explicit callers (no interest at all) still receive their bundle.
      const demandedByInterest = this.hasReviewBundleInterest(input.projectId, input.prNumber);
      if (input.branch) {
        await this.refreshPullRequestForBranch(input.projectId, input.branch);
      } else if (
        !this.snapshot.pullRequests[key] ||
        this.snapshot.projects[gitProjectKey(ref)]?.githubPollingProblem
      ) {
        await this.refreshProjectPullRequests(input.projectId);
      }
      if (this.disposed) return;
      if (this.snapshot.projects[gitProjectKey(ref)]?.githubPollingProblem) return;
      const initialCore = this.snapshot.pullRequests[key]?.data;
      const initialDetails = this.snapshot.pullRequests[key]?.details;
      const [details, files, diff, reviews] = await Promise.allSettled([
        this.options.executor.ghGetPrDetails({
          projectLocation: project.location,
          prNumber: input.prNumber,
        }),
        this.options.executor.ghGetPrFiles({
          projectLocation: project.location,
          prNumber: input.prNumber,
        }),
        this.options.executor.ghGetPrDiff({
          projectLocation: project.location,
          prNumber: input.prNumber,
        }),
        this.options.executor.ghGetPrReviewComments({
          projectLocation: project.location,
          prNumber: input.prNumber,
        }),
      ]);
      if (this.disposed) return;
      if (details.status === "rejected") throw details.reason;
      if (files.status === "rejected") throw files.reason;
      if (diff.status === "rejected") throw diff.reason;
      if (reviews.status === "rejected") throw reviews.reason;
      const existing = this.snapshot.pullRequests[key];
      if (!existing) {
        throw new Error(
          `Pull request ${input.projectId}#${input.prNumber} has no core state; refresh its branch or project list first.`,
        );
      }
      const coreChanged =
        existing.data !== initialCore &&
        JSON.stringify(existing.data) !== JSON.stringify(initialCore);
      const readHead = details.value.pr?.headSha ?? initialCore?.headSha;
      if (coreChanged && readHead && existing.data.headSha && readHead !== existing.data.headSha)
        return;
      const staleMergeRead =
        existing.data.state === "merged" &&
        details.value.pr !== undefined &&
        details.value.pr.state !== "merged";
      const updateCore = details.value.pr && !coreChanged && !staleMergeRead;
      const updateDetails = !coreChanged && !staleMergeRead && existing.details === initialDetails;
      const publishBundle =
        !demandedByInterest || this.hasReviewBundleInterest(input.projectId, input.prNumber);
      const fetchedAt = this.timestamp();
      this.publish({
        pullRequests: {
          [key]: {
            ...existing,
            ...(updateCore ? { data: details.value.pr } : {}),
            ...(updateDetails ? { details: details.value.details } : {}),
            ...(publishBundle
              ? {
                  files: files.value.files,
                  diff: diff.value.diff,
                  reviewThreads: reviews.value.threads,
                  freshness: {
                    ...existing.freshness,
                    ...(updateCore ? { core: fetchedAt } : {}),
                    ...(updateDetails ? { details: fetchedAt } : {}),
                    files: fetchedAt,
                    diff: fetchedAt,
                    reviewThreads: fetchedAt,
                  },
                }
              : {}),
          },
        },
      });
    });
  }

  async refreshProjectPullRequests(
    projectId: string,
    options: {
      readonly afterMutation?: boolean | undefined;
      readonly prPollRetry?: boolean | undefined;
    } = {},
  ): Promise<void> {
    const project = this.requireProject(projectId);
    const projectRef = { hostId: this.options.hostId, projectId };
    const projectKey = gitProjectKey(projectRef);
    await this.dedupe(
      `pr-list:${projectKey}`,
      async () => {
        const initialBranchKeys = this.snapshot.pullRequestKeyByBranch;
        const result = await this.pollPullRequests(
          {
            projectLocation: project.location,
            state: "open",
          },
          options.prPollRetry ?? options.afterMutation,
        );
        if (!result || this.disposed) return;
        this.publishPollingProblem(projectId, result.status === "blocked" ? result.problem : null);
        if (result.status === "blocked") return;
        const refreshedAt = this.timestamp();
        const pullRequests: Record<string, PullRequestState> = {};
        const aliases: Record<string, string> = {};
        const keys: string[] = [];
        for (const summary of result.pullRequests) {
          const ref = { ...projectRef, prNumber: summary.pr.number };
          const key = pullRequestKey(ref);
          const existing = this.snapshot.pullRequests[key];
          keys.push(key);
          pullRequests[key] = mergePullRequestState({
            existing,
            ref,
            data: summary.pr,
            details: undefined,
            at: refreshedAt,
          });
          const branchKey = pullRequestBranchKey(projectRef, summary.headBranch);
          const currentKey = aliases[branchKey] ?? this.snapshot.pullRequestKeyByBranch[branchKey];
          const current = currentKey
            ? (pullRequests[currentKey] ?? this.snapshot.pullRequests[currentKey])
            : undefined;
          if (
            this.snapshot.pullRequestKeyByBranch[branchKey] === initialBranchKeys[branchKey] &&
            (!current || current.data.number <= summary.pr.number)
          ) {
            aliases[branchKey] = key;
          }
        }
        this.publish({
          pullRequests,
          pullRequestKeyByBranch: aliases,
          projectPullRequestLists: {
            [projectKey]: {
              project: projectRef,
              pullRequestKeys: keys,
              ...(result.viewerLogin ? { viewerLogin: result.viewerLogin } : {}),
              refreshedAt,
            },
          },
        });
        await this.reconcileProjectTargets(
          projectId,
          project,
          result.prs,
          options.prPollRetry ?? options.afterMutation,
        );
      },
      options.afterMutation,
    );
  }

  /**
   * Repairs stale tracking refs for every known target of a project from one
   * fresh project-wide PR poll, so clients that only hold project-level
   * interests still get the repair. Sequential so a project with many
   * worktrees never starts a burst of git processes; the reconcile memo keeps
   * repeated polls cheap.
   */
  private async reconcileProjectTargets(
    projectId: string,
    project: Project,
    prs: Readonly<Record<string, PrData>>,
    priority: boolean | undefined,
  ): Promise<void> {
    const hostId = this.options.hostId;
    const projectKey = gitProjectKey({ hostId, projectId });
    const rootTargetKey = gitTargetKey({ hostId, projectId });
    const candidates = Object.entries(this.snapshot.targets).filter(
      ([, target]) => target.ref.projectId === projectId && target.ref.hostId === hostId,
    );
    for (const [targetKey, target] of candidates) {
      if (this.disposed) return;
      const targetStatus = target.status;
      if (!targetStatus?.branch || !targetStatus.tracking || targetStatus.ahead <= 0) continue;
      const worktreePath = target.ref.worktreePath;
      const location = worktreePath
        ? buildWorktreeLocation(project.location, worktreePath)
        : project.location;
      const isRoot = targetKey === rootTargetKey;
      const polled = prs[targetStatus.branch] ?? null;
      // Another reader may have published a newer reading while this poll ran;
      // the poll is only evidence while the snapshot still agrees with it.
      const published = this.publishedPullRequest(projectId, targetStatus.branch);
      const agrees = polled
        ? published?.number === polled.number &&
          published.state === polled.state &&
          published.headSha === polled.headSha
        : published === null;
      if (!agrees) continue;
      await this.reconcileTrackingRef({
        projectId,
        location,
        resolveLocation: () => {
          const current = this.options.getProject(projectId);
          if (!current) return undefined;
          return worktreePath
            ? buildWorktreeLocation(current.location, worktreePath)
            : current.location;
        },
        priority,
        status: targetStatus,
        pr: polled,
        currentStatus: () => this.snapshot.targets[targetKey]?.status,
        publishStatus: (next, readStamp) => {
          if (!this.acceptStatusRead(targetKey, readStamp)) return;
          const refreshedAt = this.timestamp();
          const existingTarget = this.snapshot.targets[targetKey];
          this.publish({
            ...(isRoot
              ? {
                  projects: {
                    [projectKey]: {
                      ...this.snapshot.projects[projectKey],
                      ref: { hostId, projectId },
                      status: next,
                      refreshedAt,
                    },
                  },
                }
              : {}),
            targets: {
              [targetKey]: {
                ...existingTarget,
                ref: target.ref,
                status: next,
                refreshedAt,
              },
            },
          });
        },
      });
    }
  }

  private publishedPullRequest(projectId: string, branch: string): PrData | null {
    const branchKey = pullRequestBranchKey({ hostId: this.options.hostId, projectId }, branch);
    const key = this.snapshot.pullRequestKeyByBranch[branchKey];
    return (key ? this.snapshot.pullRequests[key]?.data : undefined) ?? null;
  }

  /**
   * Converge the host's view of a thread's checkout after its agent turn ends:
   * the agent may have fetched, committed, pushed, or opened a pull request.
   * Runs for the host regardless of which clients are attached, so reconnecting
   * and remote clients read fresh state instead of waiting for their next poll.
   */
  async refreshAfterTurn(target: {
    readonly projectId: string;
    readonly worktreePath?: string | undefined;
  }): Promise<void> {
    if (this.disposed || !this.options.getProject(target.projectId)) return;
    await this.track(async () => {
      const outcome = await this.fetchRemoteForProject(
        target.projectId,
        TURN_REMOTE_FETCH_MIN_INTERVAL_MS,
      );
      if (this.disposed) return;
      // The fan-out never waits on the turn's own refresh: a removed worktree
      // makes that refresh throw, yet the project root and its siblings still
      // need the fetch's result.
      const [refresh] = await Promise.allSettled([
        this.refreshTarget({
          projectId: target.projectId,
          ...(target.worktreePath ? { worktreePath: target.worktreePath } : {}),
          afterMutation: true,
          // A background convergence must respect the supervisor's rate-limit and
          // auth backoff and join an in-flight poll instead of forcing a new one.
          prPollRetry: false,
          ...(outcome ? { reuseStatusReadAfter: outcome.completedStamp } : {}),
        }),
        outcome && !this.disposed
          ? this.refreshStatusesAfterFetch(target.projectId, outcome)
          : Promise.resolve(),
      ]);
      if (refresh.status === "rejected") throw refresh.reason;
    });
  }

  /**
   * Brings the statuses a fetch made stale up to date with status-only reads,
   * once per fetch outcome: the project root (read by the sidebar project
   * header), and every known worktree target whose fetch warning disagrees with
   * the outcome (a failed fetch warns the targets that track an origin ref; a
   * successful one clears warnings, wherever the failure was recorded). Reads
   * share one small host-wide limit so a project with many worktrees cannot
   * flood the executor. Never throws.
   */
  private async refreshStatusesAfterFetch(
    projectId: string,
    outcome: RemoteFetchOutcome,
  ): Promise<void> {
    if (this.fannedOutFetches.has(outcome)) return;
    this.fannedOutFetches.add(outcome);
    const project = this.options.getProject(projectId);
    if (this.disposed || !project) return;
    const locationKey = projectLocationKey(project.location);
    const hostId = this.options.hostId;
    const refs: GitTargetRef[] = [{ hostId, projectId }];
    for (const { ref } of Object.values(this.snapshot.targets)) {
      if (ref.hostId === hostId && ref.projectId === projectId && ref.worktreePath) refs.push(ref);
    }
    const now = (this.options.now?.() ?? new Date()).getTime();
    await Promise.allSettled(
      refs
        .filter((ref) => {
          if (!this.needsStatusRead(ref, outcome)) return false;
          // A warning that never settles (the registry disagrees with the
          // predicate) must not repeat the read after every fetch with the same
          // result; a flip (origin broken, then restored) always reads again.
          const lastRead = ref.worktreePath ? this.siblingReadAt.get(gitTargetKey(ref)) : undefined;
          return (
            lastRead === undefined ||
            lastRead.failed !== outcome.failed ||
            now - lastRead.at >= POST_FETCH_SIBLING_READ_COOLDOWN_MS
          );
        })
        .map((ref) => this.readStatusAfterFetch(projectId, locationKey, ref, outcome)),
    );
  }

  /**
   * Whether a target's published status may still predate the fetch's result.
   * Ordered by read stamps, not clocks; worktree targets also compare the
   * warning clients are shown with what the fetch implies.
   */
  private needsStatusRead(ref: GitTargetRef, outcome: RemoteFetchOutcome): boolean {
    const targetKey = gitTargetKey(ref);
    if ((this.publishedStatusStamp.get(targetKey) ?? 0) > outcome.completedStamp) return false;
    if (!ref.worktreePath) return true;
    const status = this.snapshot.targets[targetKey]?.status;
    // A warning about another remote is not this fetch's to clear. The
    // supervisor's registry treats an empty tracking ref as `origin`.
    if (!outcome.failed) return status?.remoteFetchProblem?.remote === "origin";
    return Boolean(
      status?.isRepo &&
      (!status.tracking || status.tracking.startsWith("origin/")) &&
      !status.remoteFetchProblem,
    );
  }

  /**
   * One status-only read of a target after a fetch. A read that joined an
   * earlier in-flight one (begun before the fetch settled) is repeated once.
   */
  private async readStatusAfterFetch(
    projectId: string,
    locationKey: string,
    ref: GitTargetRef,
    outcome: RemoteFetchOutcome,
  ): Promise<void> {
    const targetKey = gitTargetKey(ref);
    const projectUnchanged = (): Project | undefined => {
      const current = this.options.getProject(projectId);
      return !this.disposed && current && projectLocationKey(current.location) === locationKey
        ? current
        : undefined;
    };
    const read = async (): Promise<void> => {
      // Runs when the limiter grants a slot, possibly long after it was queued.
      const project = projectUnchanged();
      if (!project || !this.needsStatusRead(ref, outcome)) return;
      const stamp = this.beginStatusRead();
      const projectLocation = ref.worktreePath
        ? buildWorktreeLocation(project.location, ref.worktreePath)
        : project.location;
      const status = await this.options.executor.getGitStatus({ projectLocation });
      // Only a read that ran uses up the cooldown; a rejected one is retried.
      if (ref.worktreePath) {
        this.siblingReadAt.set(targetKey, {
          at: (this.options.now?.() ?? new Date()).getTime(),
          failed: outcome.failed,
        });
      }
      if (!projectUnchanged() || !this.acceptStatusRead(targetKey, stamp)) return;
      const refreshedAt = this.timestamp();
      const projectKey = gitProjectKey({ hostId: this.options.hostId, projectId });
      const existingProject = ref.worktreePath ? undefined : this.snapshot.projects[projectKey];
      this.publish({
        ...(existingProject
          ? { projects: { [projectKey]: { ...existingProject, status, refreshedAt } } }
          : {}),
        targets: {
          [targetKey]: { ...this.snapshot.targets[targetKey], ref, status, refreshedAt },
        },
      });
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!projectUnchanged() || !this.needsStatusRead(ref, outcome)) return;
      try {
        await this.dedupe(`status:${targetKey}`, () => this.statusLimiter.run("background", read));
      } catch {
        return;
      }
    }
  }

  async refreshInterests(
    explicitInterests?: readonly GitStateInterest[],
    options: { readonly fetchRemote?: boolean } = {},
  ): Promise<void> {
    if (this.disposed) return;
    const interests =
      explicitInterests ??
      [...this.interestsByOwner.values()].flatMap((ownerInterests) => ownerInterests);
    await this.track(async () => {
      const fetches = options.fetchRemote
        ? this.startRemoteFetches(interests)
        : new Map<string, Promise<RemoteFetchOutcome | undefined>>();
      if (this.disposed) return;
      // A project's tasks wait only for that project's own fetch, so one slow
      // or stalled remote never delays another project's refresh.
      const afterFetch = (projectId: string, run: () => Promise<void>): Promise<void> => {
        const fetch = fetches.get(projectId);
        return fetch ? fetch.then(() => (this.disposed ? undefined : run())) : run();
      };
      const tasks = new Map<string, Promise<void>>();
      const rootProjects = new Set(
        interests
          .filter((interest) => interest.kind === "target" && !interest.worktreePath)
          .map((interest) => interest.projectId),
      );
      for (const interest of interests) {
        if (interest.kind === "target") {
          // A worktree-only client still needs registry observations to follow
          // moves/renames in its saved thread links after reconnect or a poll.
          if (
            interest.worktreePath &&
            !rootProjects.has(interest.projectId) &&
            this.options.beginWorktreeObservation
          ) {
            const projectKey = `worktrees:${interest.projectId}`;
            if (!tasks.has(projectKey))
              tasks.set(
                projectKey,
                afterFetch(interest.projectId, () => this.refreshWorktrees(interest.projectId)),
              );
          }
          const key = JSON.stringify(interest);
          tasks.set(
            key,
            afterFetch(interest.projectId, () => this.refreshTarget(interest)),
          );
          continue;
        }
        if (interest.kind === "project-pull-requests") {
          tasks.set(
            `list:${interest.projectId}`,
            afterFetch(interest.projectId, () =>
              this.refreshProjectPullRequests(interest.projectId),
            ),
          );
          continue;
        }
        const key = `pr:${interest.projectId}:${interest.prNumber}:${interest.branch ?? ""}`;
        const task = afterFetch(interest.projectId, () =>
          interest.includeReviewBundle
            ? this.refreshPullRequestReviewBundle(interest)
            : interest.branch
              ? this.refreshPullRequestForBranch(interest.projectId, interest.branch).then(
                  () => undefined,
                )
              : Promise.resolve(),
        );
        tasks.set(key, task);
      }
      // Each project's fan-out starts when its own fetch settles, never behind
      // another project's stalled task.
      for (const [projectId, fetch] of fetches) {
        tasks.set(
          `fan-out:${projectId}`,
          fetch.then((outcome) =>
            outcome && !this.disposed
              ? this.refreshStatusesAfterFetch(projectId, outcome)
              : undefined,
          ),
        );
      }
      await Promise.allSettled(tasks.values());
    });
  }

  private schedulePollIfNeeded(): void {
    if (!this.started || this.disposed || this.pollTimer || this.interestsByOwner.size === 0) {
      return;
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.refreshInterests(undefined, { fetchRemote: true }).finally(() => {
        this.schedulePollIfNeeded();
      });
    }, this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.pollTimer.unref?.();
  }

  /**
   * One `ghPollPullRequests` under the host-wide limit. A poll that carries the
   * retry flag is work a user is waiting on and is admitted before background
   * polls. Resolves to undefined once the service is disposed.
   */
  private pollPullRequests(
    payload: Omit<GhPollPullRequestsPayload, "retry">,
    retry: boolean | undefined,
  ): Promise<GhPollPullRequestsResult | undefined> {
    const lane: LimiterLane = retry ? "priority" : "background";
    return this.prPollLimiter.run(lane, () =>
      this.options.executor.ghPollPullRequests({ ...payload, ...(retry ? { retry: true } : {}) }),
    );
  }

  /**
   * Starts the throttled remote fetch of every project that has a target
   * interest and returns each project's fetch so its refresh tasks can wait for
   * only that one. The fetches never reject.
   */
  private startRemoteFetches(
    interests: readonly GitStateInterest[],
  ): Map<string, Promise<RemoteFetchOutcome | undefined>> {
    const projectIds = new Set(
      interests
        .filter((interest) => interest.kind === "target")
        .map((interest) => interest.projectId),
    );
    const interval = this.options.remoteFetchIntervalMs ?? DEFAULT_REMOTE_FETCH_INTERVAL_MS;
    return new Map(
      [...projectIds].map((projectId) => [
        projectId,
        this.fetchRemoteForProject(projectId, interval),
      ]),
    );
  }

  /**
   * Throttled `git fetch origin --prune` for one project. The attempt is stamped
   * before it runs so a failing remote is not retried more often than a healthy
   * one. A caller arriving while a fetch is running joins it instead of reading
   * the checkout before the fetch's refs land. Failures are reported through
   * `onRemoteFetchError` and never thrown. Resolves to what the fetch changed,
   * or to undefined when it was throttled, never ran, or the service shut down.
   */
  private async fetchRemoteForProject(
    projectId: string,
    minIntervalMs: number,
  ): Promise<RemoteFetchOutcome | undefined> {
    if (this.disposed) return undefined;
    const inFlight = this.remoteFetchInFlight.get(projectId);
    if (inFlight) return inFlight;
    const now = (this.options.now?.() ?? new Date()).getTime();
    if (now < (this.fetchRefusedUntil.get(projectId) ?? 0)) return undefined;
    const previousFetchAt = this.lastRemoteFetchAt.get(projectId);
    if (now - (previousFetchAt ?? 0) < minIntervalMs) return undefined;
    this.lastRemoteFetchAt.set(projectId, now);
    this.fetchRefusedUntil.delete(projectId);
    const fetching: Promise<RemoteFetchOutcome | undefined> = (async () => {
      try {
        const project = this.requireProject(projectId);
        const ran = await this.fetchLimiter.run("background", async () => {
          await this.options.executor.gitFetch({
            projectLocation: project.location,
            remote: "origin",
            prune: true,
          });
          return true;
        });
        // Undefined: the service shut down while the fetch waited for a slot.
        if (!ran || this.disposed) return undefined;
        this.lastRemoteFetchError.delete(projectId);
      } catch (error) {
        if (this.disposed) return undefined;
        // An admission refusal means git never ran: it says nothing about the
        // remote, so it neither flags the project nor fans out status reads
        // while the host is already busy. The interval stamp is rolled back and
        // a short refusal window stops a queue of turns from hammering a busy host.
        if (isGitProcessAdmissionRefusal(error)) {
          if (previousFetchAt === undefined) this.lastRemoteFetchAt.delete(projectId);
          else this.lastRemoteFetchAt.set(projectId, previousFetchAt);
          // From the refusal, not from before the fetch waited for its slot.
          const refusedAt = (this.options.now?.() ?? new Date()).getTime();
          this.fetchRefusedUntil.set(projectId, refusedAt + REMOTE_FETCH_REFUSAL_RETRY_MS);
          return undefined;
        }
        this.reportRemoteFetchError(projectId, error);
        return { completedStamp: this.statusReadStamp, failed: true };
      }
      return { completedStamp: this.statusReadStamp, failed: false };
    })().finally(() => {
      if (this.remoteFetchInFlight.get(projectId) === fetching) {
        this.remoteFetchInFlight.delete(projectId);
      }
    });
    this.remoteFetchInFlight.set(projectId, fetching);
    return fetching;
  }

  private reportRemoteFetchError(projectId: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (this.lastRemoteFetchError.get(projectId) === message) return;
    this.lastRemoteFetchError.set(projectId, message);
    try {
      this.options.onRemoteFetchError?.({ projectId, error });
    } catch {
      // Diagnostics must never break a refresh.
    }
  }

  /**
   * Repairs a stale local remote-tracking ref (the ahead count of a branch whose
   * pull request already contains its commits) from what the forge reported,
   * without waiting for a successful fetch. Best effort: it never throws. An
   * identical input waits {@link TRACKING_REF_RECONCILE_TERMINAL_RETRY_MS} after
   * a refusal the same inputs will repeat, and
   * {@link TRACKING_REF_RECONCILE_RETRY_MS} after a transient one (a commit not
   * fetched yet, an error).
   */
  private async reconcileTrackingRef(input: {
    readonly projectId: string;
    readonly location: ProjectLocation;
    readonly status: GitStatusResult;
    readonly pr: PrData | null;
    /** The status the snapshot publishes for this checkout right now. */
    readonly currentStatus: () => GitStatusResult | undefined;
    readonly publishStatus: (status: GitStatusResult, stamp: number) => void;
    /** The checkout location recomputed from the current project, for the admission recheck. */
    readonly resolveLocation: () => ProjectLocation | undefined;
    /** Work a user is waiting on is admitted before background reconciles. */
    readonly priority?: boolean | undefined;
  }): Promise<void> {
    try {
      const { pr, status, location } = input;
      if (this.disposed || !status.branch || !status.tracking || status.ahead <= 0) return;
      let key: string;
      let payload: GitReconcileTrackingRefPayload;
      // A pull request that cannot identify its repository or head is no evidence
      // for pull-request mode; the supervisor's identity check guards the
      // branch-head fallback against writing from the wrong repository.
      const source = pr?.source;
      if (pr && source && pr.headSha && pr.isCrossRepository === false) {
        const remote = source.remote;
        if (status.tracking !== `${remote}/${status.branch}`) return;
        key = [
          "pull-request",
          input.projectId,
          projectLocationKey(location),
          status.branch,
          pr.number,
          pr.state,
          pr.headSha,
          status.headSha ?? "",
          status.tracking,
          status.ahead,
          source.host,
          source.repository,
        ].join("|");
        payload = {
          mode: "pull-request",
          projectLocation: location,
          branch: status.branch,
          remote,
          repository: { host: source.host, repository: source.repository },
          pr: { state: pr.state, headSha: pr.headSha, isCrossRepository: false },
        };
      } else {
        // No usable pull request: the forge's own branch tip is the only evidence,
        // and only worth asking for when this host's fetch could not refresh the ref.
        if (!this.lastRemoteFetchError.has(input.projectId)) return;
        if (status.tracking !== `origin/${status.branch}`) return;
        key = [
          "branch-head",
          input.projectId,
          projectLocationKey(location),
          status.branch,
          status.headSha ?? "",
          status.tracking,
          status.ahead,
        ].join("|");
        payload = {
          mode: "branch-head",
          projectLocation: location,
          branch: status.branch,
          remote: "origin",
        };
      }
      const now = (this.options.now?.() ?? new Date()).getTime();
      const retryAfter = this.reconcileAttempts.get(key);
      if (retryAfter !== undefined && now < retryAfter) return;
      if (retryAfter === undefined && this.reconcileAttempts.size >= MAX_RECONCILE_ATTEMPTS) {
        this.reconcileAttempts.clear();
      }
      // Reserved before the call so a concurrent refresh does not duplicate it.
      this.reconcileAttempts.set(key, now + TRACKING_REF_RECONCILE_RETRY_MS);
      const outcome = await this.reconcileLimiter
        .run(input.priority ? "priority" : "background", async () => {
          // The evidence may have changed while this waited for a slot.
          if (!this.reconcileEvidenceHolds(input, payload)) return "stale" as const;
          return this.options.executor.gitReconcileTrackingRef(payload);
        })
        .catch(() => undefined);
      if (outcome === "stale") {
        // Not attempted, so a later poll with fresh evidence may retry.
        this.reconcileAttempts.delete(key);
        return;
      }
      const result = outcome;
      if (!result) return;
      if (result.changed) this.reconcileAttempts.delete(key);
      else if (
        TERMINAL_RECONCILE_REASONS.has(result.reason) &&
        !(payload.mode === "branch-head" && BRANCH_HEAD_TRANSIENT_REASONS.has(result.reason))
      ) {
        this.reconcileAttempts.set(key, now + TRACKING_REF_RECONCILE_TERMINAL_RETRY_MS);
      }
      if (this.disposed || !result.changed) return;
      const readStamp = this.beginStatusRead();
      const next = await this.options.executor
        .getGitStatus({ projectLocation: location })
        .catch(() => undefined);
      if (next && !this.disposed) input.publishStatus(next, readStamp);
    } catch {
      // Reconciliation is an optimization over the next fetch; it must not fail a refresh.
    }
  }

  /**
   * Whether what a reconcile payload was built from still holds: the published
   * status of the checkout, the published pull request of its branch, and for
   * branch-head mode the failed fetch and the absence of a usable pull request.
   */
  private reconcileEvidenceHolds(
    input: {
      readonly projectId: string;
      readonly status: GitStatusResult;
      readonly pr: PrData | null;
      readonly currentStatus: () => GitStatusResult | undefined;
      readonly resolveLocation: () => ProjectLocation | undefined;
    },
    payload: GitReconcileTrackingRefPayload,
  ): boolean {
    if (this.disposed) return false;
    const { status, projectId } = input;
    // The project may have been removed or moved while this waited for a slot.
    const resolved = input.resolveLocation();
    if (!resolved || projectLocationKey(resolved) !== projectLocationKey(payload.projectLocation)) {
      return false;
    }
    const current = input.currentStatus();
    if (
      !current ||
      current.branch !== status.branch ||
      current.tracking !== status.tracking ||
      current.ahead !== status.ahead ||
      current.headSha !== status.headSha
    ) {
      return false;
    }
    const published = this.publishedPullRequest(projectId, payload.branch);
    if (payload.mode === "pull-request") {
      return (
        published !== null &&
        published.number === input.pr?.number &&
        published.state === payload.pr.state &&
        published.headSha === payload.pr.headSha &&
        published.isCrossRepository === false &&
        published.source?.host === payload.repository.host &&
        published.source.repository === payload.repository.repository &&
        published.source.remote === payload.remote
      );
    }
    const usable =
      published !== null &&
      published.isCrossRepository === false &&
      Boolean(published.headSha) &&
      Boolean(published.source);
    return !usable && this.lastRemoteFetchError.has(projectId);
  }

  private async refreshInterestedProject(
    projectId: string,
    registryChanged = false,
  ): Promise<void> {
    if (this.disposed) return;
    const interests = [...this.interestsByOwner.values()]
      .flat()
      .filter((interest) => interest.projectId === projectId);
    if (interests.length === 0) {
      // Desktop status-only polling does not request a project snapshot. The
      // host still repairs its durable links when its Git watcher signals a change.
      if (
        registryChanged &&
        this.options.beginWorktreeObservation &&
        this.options.getProject(projectId)
      ) {
        await this.track(async () => {
          await Promise.allSettled([this.refreshWorktrees(projectId)]);
        });
      }
      return;
    }
    await this.refreshInterests(interests);
  }

  private targetsForBranch(
    projectId: string,
    branch: string,
    prKey: string | null,
  ): Record<string, GitStateSnapshot["targets"][string]> {
    const targets: Record<string, GitStateSnapshot["targets"][string]> = {};
    for (const [key, target] of Object.entries(this.snapshot.targets)) {
      if (
        target.ref.projectId !== projectId ||
        target.ref.hostId !== this.options.hostId ||
        target.status?.branch !== branch
      ) {
        continue;
      }
      targets[key] = {
        ...target,
        pullRequestKey: prKey,
      };
    }
    return targets;
  }

  private publish(patch: Omit<GitStatePatch, "revision">): void {
    if (this.disposed) return;
    const revision = this.snapshot.revision + 1;
    const revisioned = { ...patch, revision };
    this.snapshot = applyGitStatePatch(this.snapshot, revisioned);
    this.options.onPatch?.(revisioned);
  }

  private publishPollingProblem(projectId: string, problem: GithubPollingProblem | null): void {
    const ref = { hostId: this.options.hostId, projectId };
    const key = gitProjectKey(ref);
    const existing = this.snapshot.projects[key];
    if (JSON.stringify(existing?.githubPollingProblem ?? null) === JSON.stringify(problem)) return;
    this.publish({
      projects: {
        [key]: {
          ...existing,
          ref,
          refreshedAt: existing?.refreshedAt ?? this.timestamp(),
          githubPollingProblem: problem,
        },
      },
    });
  }

  private interestsEqual(
    left: readonly GitStateInterest[],
    right: readonly GitStateInterest[],
  ): boolean {
    if (left.length !== right.length) return false;
    return left.every(
      (interest, index) => JSON.stringify(interest) === JSON.stringify(right[index]),
    );
  }

  private dedupe<T>(key: string, task: () => Promise<T>, afterMutation = false): Promise<T> {
    this.assertOpen();
    const existing = this.inFlight.get(key);
    if (existing) {
      if (!afterMutation) return existing as Promise<T>;
      return existing.catch(() => undefined).then(() => this.dedupe(key, task, true));
    }
    return this.track(task, key);
  }

  private track<T>(task: () => Promise<T>, key?: string): Promise<T> {
    this.assertOpen();
    const result = Promise.withResolvers<T>();
    const pending = result.promise.finally(() => {
      this.pendingWork.delete(pending);
      if (key !== undefined && this.inFlight.get(key) === pending) this.inFlight.delete(key);
    });
    // Register both lifetime and dedupe identity before an adapter can initiate
    // shutdown or re-enter the same refresh synchronously.
    this.pendingWork.add(pending);
    if (key !== undefined) this.inFlight.set(key, pending);
    try {
      void task().then(result.resolve, result.reject);
    } catch (error) {
      result.reject(error);
    }
    return pending;
  }

  private requireProject(projectId: string): Project {
    this.assertOpen();
    const project = this.options.getProject(projectId);
    if (!project) throw new Error(`Project "${projectId}" was not found.`);
    return project;
  }

  private assertOpen(): void {
    if (this.disposed) throw new Error("Git state service is shutting down.");
  }

  private timestamp(): string {
    return (this.options.now?.() ?? new Date()).toISOString();
  }
}
