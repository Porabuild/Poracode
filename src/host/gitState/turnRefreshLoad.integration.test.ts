import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  ForgeRepository,
  GhPollPullRequestsResult,
  GitReconcileTrackingRefResult,
  PrData,
  Project,
  ThreadStatus,
} from "@/shared/contracts";
import { parseForgeRemote } from "@/shared/forgeRemote";
import type { GitStateInterest } from "@/shared/gitState";
import type { SupervisorEvent } from "@/shared/ipc";
import { getProjectShellEnv } from "@/supervisor/agents/base/processRuntime";
import { GitService } from "@/supervisor/git";
import { GitStateService, type GitStateExecutor } from "./GitStateService";
import {
  ThreadTurnGitRefreshService,
  type ThreadTurnGitRefreshTarget,
} from "./ThreadTurnGitRefreshService";

/**
 * Load test for the post-turn git refresh and the interest-driven poll with
 * REAL git: a user with many threads in many worktrees (or projects) must never
 * see a burst of git or gh work when their turns end together, restoring
 * threads at app start must trigger nothing, and stale remote-tracking refs are
 * repaired once per branch under the host-wide limits. Only `gh` is faked (no
 * network); every git call goes through the supervisor's real `GitService`
 * against real repositories on disk, with the user's git configuration hidden.
 */

const WORKTREE_COUNT = 50;
const PROJECT_COUNT = 20;
const QUIET_MS = 50;
const GH_POLL_MS = 50;
const MAX_REFRESH_CONCURRENCY = 2;
// Bound on concurrent status reads: 2 turn refreshes + 2 post-fetch reads. Git processes are
// further capped by the supervisor's admission control.
const MAX_STATUS_READ_CONCURRENCY = 2;
const MAX_FETCH_CONCURRENCY = 2;
const MAX_PR_POLL_CONCURRENCY = 4;
const MAX_RECONCILE_CONCURRENCY = 2;
const PR_REFLOG_MESSAGE = "poracode: reconcile tracking ref from PR";
/** Refuses instantly (connection refused), yet parses as a confirmed forge identity. */
const UNREACHABLE_FORGE_URL = "https://127.0.0.1:1/owner/repo.git";
const MISSING_COMMIT = "1".repeat(40);

function git(cwd: string, ...args: string[]): string {
  // Prevent detached `git maintenance` / `gc --auto` (`worktree prune`) from racing worktree setup.
  return execFileSync(
    "git",
    ["-c", "commit.gpgsign=false", "-c", "maintenance.auto=false", "-c", "gc.auto=0", ...args],
    {
      cwd,
      // Read per call: the isolation stubs are installed in `beforeAll`.
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_AUTHOR_NAME: "Load Test",
        GIT_AUTHOR_EMAIL: "load@test.invalid",
        GIT_COMMITTER_NAME: "Load Test",
        GIT_COMMITTER_EMAIL: "load@test.invalid",
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
}

interface Meter {
  calls: number;
  current: number;
  max: number;
}

class Meters {
  private readonly meters = new Map<string, Meter>();
  readonly inputs = new Map<string, unknown[]>();

  meter(name: string): Meter {
    let meter = this.meters.get(name);
    if (!meter) {
      meter = { calls: 0, current: 0, max: 0 };
      this.meters.set(name, meter);
    }
    return meter;
  }

  calls(name: string): number {
    return this.meters.get(name)?.calls ?? 0;
  }

  max(name: string): number {
    return this.meters.get(name)?.max ?? 0;
  }

  current(name: string): number {
    return this.meters.get(name)?.current ?? 0;
  }

  totalCalls(): number {
    let total = 0;
    for (const meter of this.meters.values()) total += meter.calls;
    return total;
  }

  idle(): boolean {
    return [...this.meters.values()].every((meter) => meter.current === 0);
  }

  signature(): string {
    return [...this.meters].map(([name, meter]) => `${name}:${meter.calls}`).join(",");
  }

  summary(): Record<string, { calls: number; maxConcurrent: number }> {
    return Object.fromEntries(
      [...this.meters].map(([name, meter]) => [
        name,
        { calls: meter.calls, maxConcurrent: meter.max },
      ]),
    );
  }

  instrument<A extends unknown[], R>(
    name: string,
    run: (...args: A) => Promise<R>,
  ): (...args: A) => Promise<R> {
    return async (...args: A) => {
      const meter = this.meter(name);
      meter.calls += 1;
      meter.current += 1;
      meter.max = Math.max(meter.max, meter.current);
      const inputs = this.inputs.get(name) ?? [];
      inputs.push(args[0]);
      this.inputs.set(name, inputs);
      try {
        return await run(...args);
      } finally {
        meter.current -= 1;
      }
    };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** `vi.waitFor` for a plain predicate. */
async function waitUntil(predicate: () => boolean, timeout: number): Promise<void> {
  await vi.waitFor(
    () => {
      if (!predicate()) throw new Error("condition not met");
    },
    { timeout, interval: 10 },
  );
}

/** Waits for some work to start, then for every instrumented call to finish and stay finished. */
async function waitQuiet(meters: Meters, timeout: number): Promise<void> {
  await waitUntil(() => meters.totalCalls() > 0, timeout);
  let stableSince = performance.now();
  let last = meters.signature();
  await waitUntil(() => {
    const signature = meters.signature();
    if (!meters.idle() || signature !== last) {
      last = signature;
      stableSince = performance.now();
      return false;
    }
    return performance.now() - stableSince >= 400;
  }, timeout);
}

function localLocation(path: string): Project["location"] {
  return { kind: process.platform === "win32" ? "windows" : "posix", path };
}

function localProject(id: string, path: string): Project {
  return {
    id,
    name: id,
    location: localLocation(path),
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function threadState(threadId: string, status: ThreadStatus): SupervisorEvent {
  return {
    type: "thread-state",
    threadId,
    status,
    attention: "none",
    canResumeWithConfig: false,
  };
}

interface ThreadFixture {
  readonly projectId: string;
  readonly worktreePath?: string;
}

type PullRequestSummaries = Extract<GhPollPullRequestsResult, { status: "ready" }>["pullRequests"];

interface Harness {
  readonly meters: Meters;
  readonly gitState: GitStateService;
  readonly turnRefresh: ThreadTurnGitRefreshService;
  readonly refreshTargets: ThreadTurnGitRefreshTarget[];
  readonly errors: unknown[];
  readonly fetchErrors: unknown[];
  readonly reconcileResults: GitReconcileTrackingRefResult[];
  dispose(): Promise<void>;
}

const liveHarnesses: Harness[] = [];

/** Real `GitService` behind the executor, wrapped to record concurrency and calls. */
function buildHarness(options: {
  readonly projects: readonly Project[];
  readonly threads?: ReadonlyMap<string, ThreadFixture>;
  readonly quietMs?: number;
  readonly prForBranch?: (branch: string) => PrData | undefined;
  readonly pullRequestList?: () => PullRequestSummaries;
}): Harness {
  const meters = new Meters();
  const gitService = new GitService();
  const reconcileResults: GitReconcileTrackingRefResult[] = [];
  const m = meters.instrument.bind(meters);
  const unexpected = (name: string) =>
    m(name, (): Promise<never> => Promise.reject(new Error(`unexpected executor call: ${name}`)));
  const executor: GitStateExecutor = {
    ghPollPullRequests: m("ghPollPullRequests", async (input) => {
      await sleep(GH_POLL_MS);
      if (input.branch) {
        const pr = options.prForBranch?.(input.branch);
        return { status: "ready", prs: pr ? { [input.branch]: pr } : {}, pullRequests: [] };
      }
      return { status: "ready", prs: {}, pullRequests: options.pullRequestList?.() ?? [] };
    }),
    gitFetch: m("gitFetch", (input) =>
      gitService.fetch(input.projectLocation, input.remote, input.prune),
    ),
    // The real supervisor reconcile, including its real remote-identity check.
    gitReconcileTrackingRef: m("gitReconcileTrackingRef", async (input) => {
      const result = await gitService.reconcileTrackingRef(input);
      reconcileResults.push(result);
      return result;
    }),
    gitProjectSnapshot: m("gitProjectSnapshot", async (input) => {
      const [status, branches, worktrees] = await Promise.all([
        gitService.getStatus(input.projectLocation),
        gitService.listBranches(input.projectLocation, true),
        gitService.listWorktrees(input.projectLocation),
      ]);
      return { status, branches, worktrees: worktrees.worktrees, ghAvailable: true };
    }),
    gitListWorktrees: m("gitListWorktrees", (input) =>
      gitService.listWorktrees(input.projectLocation),
    ),
    getGitStatus: m("getGitStatus", (input) => gitService.getStatus(input.projectLocation)),
    gitWorktreeStatusBatch: m("gitWorktreeStatusBatch", async (input) => ({
      statuses: await gitService.getWorktreeStatusBatch(
        input.projectLocation,
        input.worktreePaths,
        input.detail ?? "full",
      ),
    })),
    gitGetWorktreeSourceBranch: m("gitGetWorktreeSourceBranch", (input) =>
      gitService.getWorktreeSourceBranch(input.projectLocation, input.branch),
    ),
    ghGetPrForBranch: unexpected("ghGetPrForBranch"),
    ghGetPrDetails: unexpected("ghGetPrDetails"),
    ghGetPrFiles: unexpected("ghGetPrFiles"),
    ghGetPrDiff: unexpected("ghGetPrDiff"),
    ghGetPrReviewComments: unexpected("ghGetPrReviewComments"),
    ghListPullRequests: unexpected("ghListPullRequests"),
  };
  const projectsById = new Map(options.projects.map((project) => [project.id, project]));
  const fetchErrors: unknown[] = [];
  const gitState = new GitStateService({
    hostId: "host-1",
    executor,
    getProject: (projectId) => projectsById.get(projectId) ?? null,
    getProjects: () => options.projects,
    onRemoteFetchError: ({ error }) => fetchErrors.push(error),
  });
  const threads = options.threads ?? new Map<string, ThreadFixture>();
  const refreshTargets: ThreadTurnGitRefreshTarget[] = [];
  const errors: unknown[] = [];
  const turnRefresh = new ThreadTurnGitRefreshService({
    getThread: (threadId) => threads.get(threadId),
    refreshAfterTurn: meters.instrument(
      "refreshAfterTurn",
      (target: ThreadTurnGitRefreshTarget) => {
        refreshTargets.push(target);
        return gitState.refreshAfterTurn(target);
      },
    ),
    quietMs: options.quietMs ?? QUIET_MS,
    onError: ({ error }) => errors.push(error),
  });
  const harness: Harness = {
    meters,
    gitState,
    turnRefresh,
    refreshTargets,
    errors,
    fetchErrors,
    reconcileResults,
    async dispose() {
      turnRefresh.dispose();
      await gitState.dispose();
    },
  };
  liveHarnesses.push(harness);
  return harness;
}

function endTurns(harness: Harness, threadIds: readonly string[]): void {
  for (const id of threadIds)
    harness.turnRefresh.observeSupervisorEvent(threadState(id, "working"));
  for (const id of threadIds) harness.turnRefresh.observeSupervisorEvent(threadState(id, "idle"));
}

let root: string;
let mainRepo: string;
let bareRemote: string;
let worktreePaths: string[];
const results: Record<string, unknown> = {};

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "turn-refresh-load-")));
  // Fixtures and every GitService call must not see the user's git configuration
  // (a global `core.hooksPath` or identity). `execGit` spreads `process.env`.
  const emptyConfig = join(root, "empty-gitconfig");
  writeFileSync(emptyConfig, "");
  vi.stubEnv("GIT_CONFIG_GLOBAL", emptyConfig);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  if (process.platform === "win32") {
    // Use this Git installation directly. Its cmd launcher otherwise starts
    // a second process for each of the hundreds of real Git calls per burst.
    const bin = join(git(root, "--exec-path"), "../../bin");
    if (existsSync(join(bin, "git.exe"))) vi.stubEnv("PATH", `${bin};${process.env.PATH}`);
  }
}, 30_000);

afterEach(async () => {
  // Also runs after a timed-out test: no service may outlive its scenario.
  await Promise.allSettled(liveHarnesses.splice(0).map((harness) => harness.dispose()));
});

afterAll(() => {
  vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true });
  // Reported once so the numbers survive a passing run.
  console.info(`turnRefreshLoad results ${JSON.stringify(results, null, 2)}`);
});

interface RepairBranch {
  readonly branch: string;
  readonly path: string;
  /** The pushed commit: local tip of the branch, also at the bare remote. */
  readonly sha: string;
  /** What the tracking ref pointed at before the push (the branch's fork point). */
  readonly baseSha: string;
}

describe("post-turn git refresh under load (real git)", () => {
  describe("50 threads in 50 worktrees of one project", () => {
    beforeAll(() => {
      const startedAt = performance.now();
      bareRemote = join(root, "worktrees-remote.git");
      mainRepo = join(root, "worktrees-main");
      git(root, "init", "--bare", "-b", "main", bareRemote);
      git(bareRemote, "config", "maintenance.auto", "false");
      git(bareRemote, "config", "gc.auto", "0");
      mkdirSync(mainRepo);
      git(mainRepo, "init", "-b", "main");
      // Exercise competing config writers even on Git versions that wait for a lock.
      git(mainRepo, "config", "core.configLockTimeout", "0");
      git(mainRepo, "config", "maintenance.auto", "false");
      git(mainRepo, "config", "gc.auto", "0");
      git(mainRepo, "remote", "add", "origin", bareRemote);
      git(mainRepo, "commit", "--allow-empty", "-m", "initial");
      git(mainRepo, "push", "-u", "origin", "main");
      const branches = Array.from({ length: WORKTREE_COUNT }, (_, i) => `feature/wt-${i}`);
      for (const branch of branches) git(mainRepo, "branch", branch, "main");
      git(mainRepo, "push", "-u", "origin", ...branches);
      worktreePaths = [];
      branches.forEach((branch, i) => {
        const path = join(root, `wt-${i}`);
        git(mainRepo, "worktree", "add", path, branch);
        git(path, "commit", "--allow-empty", "-m", `local commit ${i}`);
        worktreePaths.push(path);
      });
      results["setup50WorktreesMs"] = Math.round(performance.now() - startedAt);
    }, 120_000);

    it("sanity: git config is isolated and every worktree is one commit ahead", async () => {
      expect(git(mainRepo, "config", "--list", "--show-origin")).not.toContain(".gitconfig");
      expect(git(mainRepo, "config", "--global", "--list")).toBe("");
      const gitService = new GitService();
      // On POSIX a hook-capable command primes the login-shell environment that `execGit`
      // spreads over `process.env`; it must not bring the user's config back.
      await gitService.fetch(localLocation(mainRepo), "origin", true);
      const shellEnv = getProjectShellEnv(mainRepo);
      expect(shellEnv?.GIT_CONFIG_GLOBAL ?? process.env.GIT_CONFIG_GLOBAL).toBe(
        process.env.GIT_CONFIG_GLOBAL,
      );
      for (const path of [worktreePaths[0]!, worktreePaths[WORKTREE_COUNT - 1]!]) {
        const status = await gitService.getStatus(localLocation(path));
        expect(status.ahead).toBe(1);
        expect(status.behind).toBe(0);
        expect(status.tracking).toMatch(/^origin\/feature\/wt-/);
      }
    });

    function worktreeFixture() {
      const projects = [localProject("p1", mainRepo)];
      const threads = new Map<string, ThreadFixture>(
        worktreePaths.map((worktreePath, i) => [`t${i}`, { projectId: "p1", worktreePath }]),
      );
      return { projects, threads };
    }

    const threadIds = () => worktreePaths.map((_, i) => `t${i}`);

    it("scenario 1: 50 turns ending at the same instant never burst", async () => {
      const harness = buildHarness(worktreeFixture());
      const { meters } = harness;
      const startedAt = performance.now();
      endTurns(harness, threadIds());
      await waitUntil(() => meters.calls("refreshAfterTurn") === WORKTREE_COUNT, 25_000);
      await waitUntil(() => meters.current("refreshAfterTurn") === 0, 25_000);
      const wallMs = Math.round(performance.now() - startedAt);
      // Nothing more arrives after the burst has settled.
      await sleep(QUIET_MS * 4);

      const statusPaths = (meters.inputs.get("getGitStatus") ?? []).map(
        (input) => (input as { projectLocation: { path: string } }).projectLocation.path,
      );
      results["scenario1"] = { wallMs, ...meters.summary() };

      expect(harness.errors).toEqual([]);
      expect(meters.calls("refreshAfterTurn")).toBe(WORKTREE_COUNT);
      expect(meters.max("refreshAfterTurn")).toBeLessThanOrEqual(MAX_REFRESH_CONCURRENCY);
      expect(meters.max("ghPollPullRequests")).toBeLessThanOrEqual(MAX_REFRESH_CONCURRENCY);
      expect(meters.calls("ghPollPullRequests")).toBe(WORKTREE_COUNT);
      expect(meters.calls("gitFetch")).toBe(1);
      expect(meters.max("gitFetch")).toBe(1);
      expect(meters.max("getGitStatus")).toBeLessThanOrEqual(
        MAX_REFRESH_CONCURRENCY + MAX_STATUS_READ_CONCURRENCY,
      );
      expect(meters.max("gitGetWorktreeSourceBranch")).toBeLessThanOrEqual(MAX_REFRESH_CONCURRENCY);
      const sources = git(mainRepo, "config", "--get-regexp", "^branch\\..*\\.poracodesource$");
      expect(sources.split(/\r?\n/u).sort()).toEqual(
        threadIds()
          .map((_, i) => `branch.feature/wt-${i}.poracodesource main`)
          .sort(),
      );
      expect(meters.calls("gitReconcileTrackingRef")).toBe(0);
      // Every worktree once, plus one project-root read after the single shared fetch.
      expect(statusPaths).toHaveLength(WORKTREE_COUNT + 1);
      expect([...statusPaths].sort()).toEqual([...worktreePaths, mainRepo].sort());
      // Worktree targets never fall back to project-wide reads.
      expect(meters.calls("gitProjectSnapshot")).toBe(0);
      expect(meters.calls("gitListWorktrees")).toBe(0);
      expect(meters.calls("gitWorktreeStatusBatch")).toBe(0);
      expect(wallMs).toBeLessThan(25_000);
    }, 40_000);

    it("scenario 2: app-start restores (launching then idle) trigger nothing", async () => {
      const harness = buildHarness(worktreeFixture());
      const { meters } = harness;
      for (const id of threadIds()) {
        harness.turnRefresh.observeSupervisorEvent(threadState(id, "launching"));
      }
      for (const id of threadIds()) {
        harness.turnRefresh.observeSupervisorEvent(threadState(id, "idle"));
      }
      await sleep(QUIET_MS * 2 + 250);
      results["scenario2"] = { ...meters.summary() };

      expect(meters.calls("refreshAfterTurn")).toBe(0);
      expect(meters.totalCalls()).toBe(0);
      expect(harness.errors).toEqual([]);
    });

    it("scenario 3: ten rapid turns on one worktree collapse into one refresh", async () => {
      const quietMs = 150;
      const harness = buildHarness({
        projects: [localProject("p1", mainRepo)],
        threads: new Map([["t0", { projectId: "p1", worktreePath: worktreePaths[0]! }]]),
        quietMs,
      });
      const { meters } = harness;
      for (let cycle = 0; cycle < 10; cycle++) {
        harness.turnRefresh.observeSupervisorEvent(threadState("t0", "working"));
        await sleep(20);
        harness.turnRefresh.observeSupervisorEvent(threadState("t0", "idle"));
        await sleep(20);
      }
      await waitUntil(() => meters.calls("refreshAfterTurn") >= 1, 10_000);
      await waitUntil(() => meters.current("refreshAfterTurn") === 0, 10_000);
      // A second refresh would have to wait out the cooldown; none may start.
      await sleep(quietMs * 3);
      results["scenario3"] = { ...meters.summary() };

      expect(meters.calls("refreshAfterTurn")).toBe(1);
      expect(meters.max("refreshAfterTurn")).toBe(1);
      // The worktree and, after the fetch, the project root.
      expect(meters.calls("getGitStatus")).toBe(2);
      expect(meters.calls("gitFetch")).toBe(1);
      expect(harness.refreshTargets).toEqual([
        { projectId: "p1", worktreePath: worktreePaths[0]! },
      ]);
    }, 30_000);

    describe("stale tracking refs with a failing origin fetch", () => {
      const repair: RepairBranch[] = [];
      const forgeHost = parseForgeRemote(UNREACHABLE_FORGE_URL, "origin")!.host;
      const source: ForgeRepository = {
        forge: "github",
        host: forgeHost,
        repository: "owner/repo",
        remote: "origin",
        capabilities: {
          mergeMethods: [],
          reviewDecisions: [],
          draft: false,
          reopen: false,
          updateBranch: false,
          rebaseBranch: false,
          edit: false,
          checks: false,
          reviewThreads: false,
          expectedHeadMerge: false,
          autoMerge: false,
          autoFix: false,
          adminMerge: false,
        },
      };

      const pullRequestFor = (index: number, headSha: string): PrData => ({
        source,
        number: index + 1,
        state: "open",
        headSha,
        isCrossRepository: false,
        title: `PR ${index + 1}`,
        url: `https://127.0.0.1:1/owner/repo/pull/${index + 1}`,
        baseBranch: "main",
        isDraft: false,
        checksStatus: "PENDING",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });

      /** Forge facts for every branch: `headSha` picks the real pushed commit or a missing one. */
      function forge(headShaOf: (entry: RepairBranch) => string) {
        const prs = new Map(
          repair.map((entry, index) => [entry.branch, pullRequestFor(index, headShaOf(entry))]),
        );
        return {
          prForBranch: (branch: string) => prs.get(branch),
          pullRequestList: (): PullRequestSummaries =>
            [...prs].map(([headBranch, pr]) => ({
              pr,
              headBranch,
              additions: 0,
              deletions: 0,
              repository: "owner/repo",
              reviewRequested: false,
            })),
        };
      }

      /** Every tracking ref in one git call. */
      function trackingShas(): Map<string, string> {
        const lines = git(
          mainRepo,
          "for-each-ref",
          "--format=%(refname:strip=3) %(objectname)",
          "refs/remotes/origin/feature",
        ).split("\n");
        return new Map(lines.map((line) => line.split(" ") as [string, string]));
      }

      function lastReflogMessage(entry: RepairBranch): string {
        const file = join(mainRepo, ".git", "logs", "refs", "remotes", "origin", entry.branch);
        const last = readFileSync(file, "utf8").trim().split("\n").at(-1) ?? "";
        return last.slice(last.indexOf("\t") + 1);
      }

      const sampled = () => [repair[0]!, repair[Math.floor(repair.length / 2)]!, repair.at(-1)!];

      function makeStale(): void {
        execFileSync("git", ["update-ref", "--stdin"], {
          cwd: mainRepo,
          input: repair
            .map((entry) => `update refs/remotes/origin/${entry.branch} ${entry.baseSha}\n`)
            .join(""),
          env: { ...process.env },
        });
      }

      function expectAllStale(): void {
        const shas = trackingShas();
        for (const entry of repair) expect(shas.get(entry.branch)).toBe(entry.baseSha);
        for (const entry of sampled()) {
          expect(git(entry.path, "rev-list", "--count", `origin/${entry.branch}..HEAD`)).toBe("1");
        }
      }

      function expectAllRepaired(): void {
        const shas = trackingShas();
        for (const entry of repair) {
          expect(shas.get(entry.branch)).toBe(entry.sha);
          expect(lastReflogMessage(entry)).toBe(PR_REFLOG_MESSAGE);
        }
        for (const entry of sampled()) {
          expect(git(entry.path, "rev-list", "--count", `origin/${entry.branch}..HEAD`)).toBe("0");
        }
      }

      beforeAll(() => {
        const startedAt = performance.now();
        const baseShas = trackingShas();
        const tips = new Map(
          git(
            mainRepo,
            "for-each-ref",
            "--format=%(refname:strip=2) %(objectname)",
            "refs/heads/feature",
          )
            .split("\n")
            .map((line) => line.split(" ") as [string, string]),
        );
        // Git updates tracking refs when the pushed URL spells a configured remote's URL
        // exactly, so push through a different spelling of the same repository.
        git(
          mainRepo,
          "push",
          `file://${bareRemote}`,
          ...worktreePaths.map((_, i) => `refs/heads/feature/wt-${i}:refs/heads/feature/wt-${i}`),
        );
        worktreePaths.forEach((path, i) => {
          const branch = `feature/wt-${i}`;
          repair.push({ branch, path, sha: tips.get(branch)!, baseSha: baseShas.get(branch)! });
        });
        // From here every fetch of origin fails; the URL still names a forge repository.
        git(mainRepo, "remote", "set-url", "origin", UNREACHABLE_FORGE_URL);
        results["setupRepairMs"] = Math.round(performance.now() - startedAt);
      }, 120_000);

      it("precondition: pushed commits are missing from the tracking refs, fetch fails", async () => {
        expectAllStale();
        expect(git(bareRemote, "rev-parse", "feature/wt-0")).toBe(repair[0]!.sha);
        await expect(
          new GitService().fetch(localLocation(mainRepo), "origin", true),
        ).rejects.toThrow(/127\.0\.0\.1/);
      });

      it("scenario 5: 50 turn ends repair every tracking ref once under the limits", async () => {
        expectAllStale();
        const harness = buildHarness({
          ...worktreeFixture(),
          ...forge((entry) => entry.sha),
        });
        const { meters } = harness;
        const startedAt = performance.now();
        endTurns(harness, threadIds());
        await waitUntil(() => meters.calls("refreshAfterTurn") === WORKTREE_COUNT, 30_000);
        await waitUntil(() => meters.current("refreshAfterTurn") === 0, 30_000);
        const wallMs = Math.round(performance.now() - startedAt);
        await sleep(QUIET_MS * 4);
        results["scenario5"] = {
          wallMs,
          fetchErrors: harness.fetchErrors.length,
          ...meters.summary(),
        };

        expect(harness.errors).toEqual([]);
        expect(meters.calls("refreshAfterTurn")).toBe(WORKTREE_COUNT);
        expect(meters.max("refreshAfterTurn")).toBeLessThanOrEqual(MAX_REFRESH_CONCURRENCY);
        // One project: one failing fetch attempt for the whole burst.
        expect(meters.calls("gitFetch")).toBe(1);
        expect(meters.max("gitFetch")).toBeLessThanOrEqual(MAX_FETCH_CONCURRENCY);
        expect(harness.fetchErrors).toHaveLength(1);
        expect(meters.max("ghPollPullRequests")).toBeLessThanOrEqual(MAX_PR_POLL_CONCURRENCY);
        expect(meters.calls("gitReconcileTrackingRef")).toBe(WORKTREE_COUNT);
        expect(meters.max("gitReconcileTrackingRef")).toBeLessThanOrEqual(
          MAX_RECONCILE_CONCURRENCY,
        );
        expect(harness.reconcileResults).toHaveLength(WORKTREE_COUNT);
        for (const result of harness.reconcileResults) {
          expect(result).toMatchObject({ changed: true, action: "fast-forwarded" });
        }
        expectAllRepaired();
      }, 45_000);

      it("scenario 6: interest-driven poll repairs each branch once, not per poll", async () => {
        makeStale();
        expectAllStale();
        const harness = buildHarness({
          projects: worktreeFixture().projects,
          ...forge((entry) => entry.sha),
        });
        const { meters, gitState } = harness;
        const interests: GitStateInterest[] = [
          { kind: "target", projectId: "p1" },
          { kind: "project-pull-requests", projectId: "p1" },
          ...worktreePaths.map((worktreePath): GitStateInterest => ({
            kind: "target",
            projectId: "p1",
            worktreePath,
          })),
        ];
        const startedAt = performance.now();
        gitState.setInterests("client", interests);
        await waitQuiet(meters, 40_000);
        const firstCycleMs = Math.round(performance.now() - startedAt);
        const afterFirst = {
          reconcile: meters.calls("gitReconcileTrackingRef"),
          fetch: meters.calls("gitFetch"),
          polls: meters.calls("ghPollPullRequests"),
        };

        // A second poll cycle on the same interests: nothing is left to repair.
        const secondStartedAt = performance.now();
        await gitState.refreshInterests(undefined, { fetchRemote: true });
        const secondCycleMs = Math.round(performance.now() - secondStartedAt);
        results["scenario6"] = {
          firstCycleMs,
          secondCycleMs,
          afterFirstCycle: afterFirst,
          fetchErrors: harness.fetchErrors.length,
          ...meters.summary(),
        };

        expect(afterFirst.reconcile).toBe(WORKTREE_COUNT);
        expect(afterFirst.fetch).toBe(1);
        expect(meters.calls("gitReconcileTrackingRef")).toBe(WORKTREE_COUNT);
        expect(meters.calls("gitFetch")).toBe(1);
        expect(meters.max("gitFetch")).toBeLessThanOrEqual(MAX_FETCH_CONCURRENCY);
        expect(meters.max("ghPollPullRequests")).toBeLessThanOrEqual(MAX_PR_POLL_CONCURRENCY);
        expect(meters.max("gitReconcileTrackingRef")).toBeLessThanOrEqual(
          MAX_RECONCILE_CONCURRENCY,
        );
        for (const result of harness.reconcileResults) {
          expect(result).toMatchObject({ changed: true, action: "fast-forwarded" });
        }
        expectAllRepaired();
      }, 60_000);

      it("scenario 7: a refused repair is memoized, so a second poll does not retry it", async () => {
        makeStale();
        expectAllStale();
        const harness = buildHarness({
          projects: worktreeFixture().projects,
          ...forge(() => MISSING_COMMIT),
        });
        const { meters, gitState } = harness;
        const interests: GitStateInterest[] = worktreePaths.map(
          (worktreePath): GitStateInterest => ({ kind: "target", projectId: "p1", worktreePath }),
        );
        gitState.setInterests("client", interests);
        await waitQuiet(meters, 40_000);
        const afterFirst = meters.calls("gitReconcileTrackingRef");
        const pollsAfterFirst = meters.calls("ghPollPullRequests");
        await gitState.refreshInterests(undefined, { fetchRemote: true });
        await waitQuiet(meters, 40_000);
        results["scenario7"] = { afterFirst, pollsAfterFirst, ...meters.summary() };

        expect(afterFirst).toBe(WORKTREE_COUNT);
        // The second cycle polled again, yet attempted no reconcile.
        expect(meters.calls("ghPollPullRequests")).toBeGreaterThan(pollsAfterFirst);
        expect(meters.calls("gitReconcileTrackingRef")).toBe(WORKTREE_COUNT);
        expect(meters.max("gitReconcileTrackingRef")).toBeLessThanOrEqual(
          MAX_RECONCILE_CONCURRENCY,
        );
        expect(meters.max("ghPollPullRequests")).toBeLessThanOrEqual(MAX_PR_POLL_CONCURRENCY);
        for (const result of harness.reconcileResults) {
          expect(result).toEqual({ changed: false, reason: "commit-missing" });
        }
        // Refused: no ref moved.
        expectAllStale();
      }, 60_000);
    });
  });

  describe("20 projects, one thread each", () => {
    const projectPaths: string[] = [];

    beforeAll(() => {
      const startedAt = performance.now();
      // One seeded bare repository is cloned per project: fewer git processes than init + push.
      const seed = join(root, "seed.git");
      const seedWork = join(root, "seed-work");
      git(root, "init", "--bare", "-b", "main", seed);
      git(seed, "config", "maintenance.auto", "false");
      git(seed, "config", "gc.auto", "0");
      mkdirSync(seedWork);
      git(seedWork, "init", "-b", "main");
      git(seedWork, "config", "maintenance.auto", "false");
      git(seedWork, "config", "gc.auto", "0");
      git(seedWork, "remote", "add", "origin", seed);
      git(seedWork, "commit", "--allow-empty", "-m", "initial");
      git(seedWork, "push", "origin", "main");
      for (let i = 0; i < PROJECT_COUNT; i++) {
        const remote = join(root, `proj-${i}-remote.git`);
        const repo = join(root, `proj-${i}`);
        git(root, "clone", "--bare", "--quiet", seed, remote);
        git(remote, "config", "maintenance.auto", "false");
        git(remote, "config", "gc.auto", "0");
        git(root, "clone", "--quiet", remote, repo);
        git(repo, "config", "maintenance.auto", "false");
        git(repo, "config", "gc.auto", "0");
        git(repo, "commit", "--allow-empty", "-m", "local commit");
        projectPaths.push(repo);
      }
      results["setupProjectsMs"] = Math.round(performance.now() - startedAt);
    }, 120_000);

    const projectsAndThreads = () => {
      const projects = projectPaths.map((path, i) => localProject(`p${i}`, path));
      const threads = new Map<string, ThreadFixture>(
        projects.map((project, i) => [`t${i}`, { projectId: project.id }]),
      );
      return { projects, threads };
    };

    function fetchedPaths(meters: Meters): string[] {
      return (meters.inputs.get("gitFetch") ?? []).map(
        (input) => (input as { projectLocation: { path: string } }).projectLocation.path,
      );
    }

    it("scenario 4: 20 projects ending together fetch each remote once, two at a time", async () => {
      const harness = buildHarness(projectsAndThreads());
      const { meters } = harness;
      const startedAt = performance.now();
      endTurns(
        harness,
        projectPaths.map((_, i) => `t${i}`),
      );
      await waitUntil(() => meters.calls("refreshAfterTurn") === PROJECT_COUNT, 25_000);
      await waitUntil(() => meters.current("refreshAfterTurn") === 0, 25_000);
      const wallMs = Math.round(performance.now() - startedAt);
      await sleep(QUIET_MS * 4);
      results["scenario4"] = { wallMs, ...meters.summary() };

      expect(harness.errors).toEqual([]);
      expect(meters.calls("refreshAfterTurn")).toBe(PROJECT_COUNT);
      expect(meters.max("refreshAfterTurn")).toBeLessThanOrEqual(MAX_REFRESH_CONCURRENCY);
      expect(meters.max("gitFetch")).toBeLessThanOrEqual(MAX_FETCH_CONCURRENCY);
      expect(meters.max("ghPollPullRequests")).toBeLessThanOrEqual(MAX_PR_POLL_CONCURRENCY);
      expect(meters.max("gitProjectSnapshot")).toBeLessThanOrEqual(MAX_REFRESH_CONCURRENCY);
      expect(meters.calls("gitFetch")).toBe(PROJECT_COUNT);
      expect([...fetchedPaths(meters)].sort()).toEqual([...projectPaths].sort());
      expect(wallMs).toBeLessThan(25_000);
    }, 40_000);

    it("scenario 8: 20 projects of one client's interests fetch two at a time, once each", async () => {
      const { projects } = projectsAndThreads();
      const harness = buildHarness({ projects });
      const { meters, gitState } = harness;
      const startedAt = performance.now();
      gitState.setInterests(
        "client",
        projects.map((project): GitStateInterest => ({ kind: "target", projectId: project.id })),
      );
      await waitQuiet(meters, 30_000);
      const wallMs = Math.round(performance.now() - startedAt);
      await gitState.refreshInterests(undefined, { fetchRemote: true });
      results["scenario8"] = { wallMs, ...meters.summary() };

      expect(meters.max("gitFetch")).toBeLessThanOrEqual(MAX_FETCH_CONCURRENCY);
      expect(meters.max("ghPollPullRequests")).toBeLessThanOrEqual(MAX_PR_POLL_CONCURRENCY);
      // The second cycle sits inside the remote fetch window: no project is refetched.
      expect(meters.calls("gitFetch")).toBe(PROJECT_COUNT);
      expect([...fetchedPaths(meters)].sort()).toEqual([...projectPaths].sort());
    }, 40_000);
  });
});
