import { execFile } from "node:child_process";
import { realpath, stat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, relative, sep, join } from "node:path";
import { promisify } from "node:util";
import {
  type ProjectLocation,
  type PrCheck,
  type PrComment,
  type PrData,
  type PrFile,
  type PrReviewDecision,
  type CloneRepoResult,
  type GhCheckAvailableResult,
  type GhGetPrChecksResult,
  type GhGetPrDetailsResult,
  type GhGetPrReviewThreadsResult,
  type GhGetPrFilesResult,
  type GhGetPrDiffResult,
  type GhListAccountsResult,
  type GhListPullRequestsResult,
  type GhListReposResult,
  type GhGetWorkflowRunLogPayload,
  type ForgeSetPrAutoMergePayload,
  type PrAttachment,
  type GhGetWorkflowRunResult,
  type GhGetWorkflowDefinitionResult,
  type GhListWorkflowRunsResult,
  type GhListWorkflowsResult,
  type GitHubAccountRef,
  type GitHubRepoSummary,
} from "@/shared/contracts";
import {
  mapGitHubApiRepo,
  mapGitHubActionsRun,
  mapGitHubActionsWorkflow,
  mapPrData,
  mapPrDetails,
  mapPrsByHeadBranch,
  mapPullRequestSummary,
  parseGhAuthAccounts,
  selectLatestPr,
} from "./githubMappers";
import { parseGitHubActionsWorkflowYaml } from "./githubWorkflowDefinition";
import { parsePrReviewThreads, PR_REVIEW_THREADS_QUERY } from "./githubReviewThreads";
import { withPrMetadata } from "./githubPrMetadata";
import { GitHubPrMetadataCommands } from "./githubPrMetadataCommands";
import { getGitHubViewedFiles, setGitHubFileViewed } from "./githubViewedFiles";
import { loadProjectDirenv } from "./githubProjectEnvironment";
import { msg as sharedMsg } from "@/shared/messages";
import { parseGitRemoteFetchLine } from "@/shared/forgeRemote";

// Re-export the pure mappers previously defined inline here so the module's
// public surface stays identical for github.test.ts and bridge consumers.
export { aggregateChecksStatus, mapGitHubApiRepo, parseGhAuthAccounts } from "./githubMappers";
import { buildAgentCommand, primeProjectShellEnv } from "./agents/base";
import type { RemoteBranchHead } from "./forges/types";
import { getLocationIdentity, resolveClonedProjectPath } from "./git/exec";
import { isTransientProcessFailure } from "./processFailure";
import type { WslBridgeClient, WslProcessExecResult } from "./wsl/bridge/client";

const execFileAsync = promisify(execFile);
const GH_TIMEOUT = 30_000;
// Cloning can pull a lot of history; give it room before timing out.
const GH_CLONE_TIMEOUT = 600_000;
// Per-account repo probe when auto-detecting which account sees a repository.
const GH_ACCOUNT_PROBE_TIMEOUT = 15_000;
// Repos per page and the page cap for the picker. The list is sorted by most
// recent push, so the first few hundred cover the realistic clone targets; the
// renderer adds client-side search over whatever we return.
const GH_REPO_PAGE_SIZE = 100;
const GH_REPO_MAX_PAGES = 5;
const PULL_REQUEST_LIST_LIMIT = 1_000;
// Closed and merged history grows without bound; the newest page is enough. History rows
// leave out the computed fields (check rollup, mergeability), which a finished review never
// needs and which make GitHub answer a 100-row page with HTTP 502/504 (cli/cli, Porabuild/Poracode).
const PULL_REQUEST_HISTORY_LIMIT = 100;
const WORKFLOW_LIST_LIMIT = 100;
const WORKFLOW_RUN_LIST_LIMIT = 50;
const PR_DIFF_MAX_BUFFER_BYTES = 50 * 1024 * 1024;
const CREATE_PR_STATUS_WAIT_MS = 15_000;
const CREATE_PR_STATUS_POLL_MS = 5_000;
const PR_VIEW_FIELDS =
  "number,url,state,title,baseRefName,headRefOid,isDraft,reviewDecision,statusCheckRollup,updatedAt,mergeable,mergeStateStatus,author,isCrossRepository";
// Bulk list: adds `headRefName` (to key per branch) and drops `author` (the icon
// doesn't need viewerDidAuthor, so we skip the extra `gh api user` lookup).
const PR_LIST_FIELDS =
  "number,headRefName,headRefOid,url,state,title,baseRefName,isDraft,reviewDecision,statusCheckRollup,updatedAt,mergeable,mergeStateStatus,isCrossRepository";
const PULL_REQUEST_LIST_FIELDS = `${PR_LIST_FIELDS},author,additions,deletions,reviewRequests,labels`;
const PULL_REQUEST_HISTORY_FIELDS = PULL_REQUEST_LIST_FIELDS.split(",")
  .filter((field) => !["statusCheckRollup", "mergeable", "mergeStateStatus"].includes(field))
  .join(",");
const PR_CHECK_FIELDS = "name,state,bucket,link,startedAt,completedAt,workflow";
const PR_CHECK_PENDING_STATES = new Set([
  "EXPECTED",
  "IN_PROGRESS",
  "PENDING",
  "QUEUED",
  "REQUESTED",
  "WAITING",
]);
// `attempt` is newer than some installed gh versions, which reject unknown
// `--json` fields outright; GitHubService retries once without it and then
// remembers the capability for the session.
const RUN_LIST_JSON_FIELDS = [
  "attempt",
  "conclusion",
  "createdAt",
  "databaseId",
  "displayTitle",
  "event",
  "headBranch",
  "headSha",
  "name",
  "number",
  "startedAt",
  "status",
  "updatedAt",
  "url",
  "workflowDatabaseId",
  "workflowName",
];
const RUN_VIEW_JSON_FIELDS = [...RUN_LIST_JSON_FIELDS, "jobs"];

function mapGhPrCheck(item: unknown): PrCheck {
  const check = item !== null && typeof item === "object" ? (item as Record<string, unknown>) : {};
  const field = (name: string): string =>
    typeof check[name] === "string" ? (check[name] as string) : "";
  const bucket = field("bucket").toLowerCase();
  const rawState = field("state").toUpperCase();

  let state = rawState;
  let conclusion = "";
  switch (bucket) {
    case "pass":
      state = "COMPLETED";
      conclusion = "SUCCESS";
      break;
    case "fail":
      state = "COMPLETED";
      conclusion = "FAILURE";
      break;
    case "pending":
      state = PR_CHECK_PENDING_STATES.has(rawState) ? rawState : "PENDING";
      break;
    case "cancel":
      state = "COMPLETED";
      conclusion = "CANCELLED";
      break;
    case "skipping":
      state = "COMPLETED";
      conclusion = "SKIPPED";
      break;
  }

  const url = field("link");
  const workflowName = field("workflow");
  const startedAt = field("startedAt");
  const completedAt = field("completedAt");
  return {
    name: field("name"),
    state,
    conclusion,
    ...(url ? { url } : {}),
    ...(workflowName ? { workflowName } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(completedAt ? { completedAt } : {}),
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// `gh` reports an unreachable remote with the GraphQL message
// "Could not resolve to a Repository with the name '<owner>/<name>'". This
// happens when the git remote points at a repo that doesn't exist on GitHub
// or that the authenticated user can't see (renamed, private, transferred).
// Polling endpoints treat this as "no PR" so the UI doesn't surface a toast
// on every branch change.
function isRepoNotFoundError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  const lower = msg.toLowerCase();
  return (
    lower.includes("could not resolve to a repository") ||
    lower.includes("no such repository") ||
    lower.includes("repository not found")
  );
}

function isNoGitHubRepositoryError(error: unknown): boolean {
  if (isRepoNotFoundError(error)) return true;
  const msg = error instanceof Error ? error.message : String(error);
  const lower = msg.toLowerCase();
  return (
    lower.includes("not a git repository") ||
    lower.includes("no repository configured") ||
    lower.includes("no git remotes") ||
    lower.includes("none of the git remotes") ||
    lower.includes("unable to determine current repository")
  );
}

function isWorkflowDefinitionUnavailable(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return msg.toLowerCase().includes("could not find workflow file");
}

// gh reports unsupported `--json` fields as `Unknown JSON field: "<name>"`
// and exits non-zero instead of ignoring them.
function isUnknownJsonFieldError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return msg.toLowerCase().includes("unknown json field");
}

// `gh` prints an empty body instead of `[]` when a repository has nothing to
// list (e.g. no workflows yet), which JSON.parse rejects.
function parseJsonListOutput(stdout: string): unknown[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  const raw = JSON.parse(trimmed) as unknown;
  return Array.isArray(raw) ? raw : [];
}

/**
 * Expected, user-resolvable gh states: the binary is absent from PATH or the
 * user has not authenticated. Background project-row surfaces (PR-status
 * prefetch) degrade these to "no PR data" — the same contract as a repo with
 * no GitHub remote — instead of failing on every refresh cycle.
 */
export class GhUnavailableError extends Error {
  constructor(
    message: string,
    readonly kind: "authentication" | "unavailable" = "unavailable",
  ) {
    super(message);
  }
}

export function classifyError(error: unknown, operation: string): Error {
  if (error instanceof GhUnavailableError) return error;
  const topMsg = error instanceof Error ? error.message : String(error);

  const seen = new Set<unknown>();
  const textParts: string[] = [];
  let hasEnoent = false;
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (current instanceof GhUnavailableError) return current;
    if (typeof current !== "object") {
      textParts.push(String(current));
      break;
    }
    const details = current as {
      code?: unknown;
      message?: unknown;
      stderr?: unknown;
      cause?: unknown;
    };
    if (details.code === "ENOENT") hasEnoent = true;
    if (typeof details.message === "string") textParts.push(details.message);
    if (typeof details.stderr === "string") textParts.push(details.stderr);
    current = details.cause;
  }

  const combined = textParts.join("\n");
  const lower = combined.toLowerCase();

  if (
    hasEnoent ||
    lower.includes("command not found") ||
    // A shell's "gh: not found", not gh api's own "gh: Not Found (HTTP 404)".
    (lower.includes("gh: not found") && !lower.includes("(http 404)")) ||
    lower.includes("is not recognized") ||
    lower.includes("enoent")
  ) {
    return new GhUnavailableError(
      `GitHub CLI (gh) is not installed or not on PATH. Install it from https://cli.github.com`,
    );
  }

  // Account-scoped failures name the account; keep them actionable instead of
  // collapsing into the generic "not authenticated" message below.
  if (lower.includes("couldn't access the github account")) {
    return error instanceof Error ? error : new Error(topMsg);
  }

  if (
    lower.includes("authentication failed") ||
    lower.includes("not logged in") ||
    lower.includes("gh auth login") ||
    lower.includes("no oauth token") ||
    // An invalid or expired GH_TOKEN fails with the API's 401 and no hint.
    lower.includes("bad credentials")
  ) {
    return new GhUnavailableError(
      `GitHub CLI is not authenticated. Run "gh auth login" in the terminal.`,
      "authentication",
    );
  }

  return new Error(`gh ${operation} failed: ${topMsg}`, { cause: error });
}

type GhScope = "project" | "runtime";

export interface RunGhOptions {
  /** Extra env (e.g. `GH_TOKEN`) merged into the gh invocation. */
  env?: Record<string, string>;
  scope?: GhScope;
  maxBufferBytes?: number;
  timeoutMs?: number;
}

export interface GitHubCommandRunner {
  run(
    location: ProjectLocation,
    args: string[],
    wslClient: WslBridgeClient | undefined,
    options?: RunGhOptions,
  ): Promise<string>;
}

function isMachineReadableGhCommand(args: readonly string[]): boolean {
  return (
    args.includes("--json") ||
    args.includes("--jq") ||
    args[0] === "api" ||
    (args[0] === "auth" && (args[1] === "status" || args[1] === "token"))
  );
}

/**
 * `gh` gives GH_REPO precedence over the repository at cwd. Strip overrides
 * inherited from either the host process or its login shell.
 */
function projectGhEnvironment(shellEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...shellEnv };
  delete env.GH_REPO;
  return env;
}

function accountGhEnvironment(
  account: GitHubAccountRef,
  token: string,
  repository?: string,
): Record<string, string> {
  const enterpriseServer =
    account.host !== "github.com" && !account.host.toLowerCase().endsWith(".ghe.com");
  return {
    GH_HOST: account.host,
    GH_TOKEN: enterpriseServer ? "" : token,
    GH_ENTERPRISE_TOKEN: enterpriseServer ? token : "",
    ...(repository ? { GH_REPO: repository } : {}),
  };
}

function repositoryFromRemoteUrl(url: string): { host: string; repository: string } | undefined {
  let host: string;
  let path: string;
  if (url.includes("://")) {
    try {
      const parsed = new URL(url);
      host = parsed.hostname;
      path = parsed.pathname;
    } catch {
      return undefined;
    }
  } else {
    const parsed = /^[^@]+@([^:]+):(.+)$/.exec(url);
    if (!parsed) return undefined;
    host = parsed[1]!;
    path = parsed[2]!;
  }
  const [owner, rawRepo] = path.replace(/^\/+|\/+$/g, "").split("/");
  const repo = rawRepo?.replace(/\.git$/, "");
  if (!owner || !repo) return undefined;
  return { host, repository: `${host}/${owner}/${repo}` };
}

function repositoryScopeForAccount(
  remoteOutput: string,
  defaultRepository: string | undefined,
  account: GitHubAccountRef,
): { matchesHost: boolean; repository?: string } {
  if (defaultRepository) {
    const parts = defaultRepository.trim().split("/");
    if (parts.length >= 2) {
      const host = parts.length === 2 ? "github.com" : parts[0]!;
      if (host.toLowerCase() !== account.host.toLowerCase()) return { matchesHost: false };
      return {
        matchesHost: true,
        repository: `${host}/${parts.at(-2)!}/${parts.at(-1)!}`,
      };
    }
  }

  const repositories = new Set<string>();
  for (const line of remoteOutput.split(/\r?\n/)) {
    const fetchLine = parseGitRemoteFetchLine(line);
    if (!fetchLine) continue;
    const parsed = repositoryFromRemoteUrl(fetchLine.url);
    if (!parsed || parsed.host.toLowerCase() !== account.host.toLowerCase()) continue;
    repositories.add(parsed.repository);
  }
  return {
    matchesHost: repositories.size > 0,
    // With multiple same-host remotes, leave resolution to gh so its configured
    // default remains authoritative instead of guessing origin.
    ...(repositories.size === 1 ? { repository: [...repositories][0] } : {}),
  };
}

async function runGh(
  location: ProjectLocation,
  args: string[],
  wslClient: WslBridgeClient | undefined,
  options?: RunGhOptions,
): Promise<string> {
  const timeoutMs = options?.timeoutMs ?? GH_TIMEOUT;
  const machineReadable = isMachineReadableGhCommand(args);
  if (location.kind === "wsl") {
    if (!wslClient) {
      throw new Error(`WSL bridge unavailable for GitHub CLI in distro "${location.distro}"`);
    }
    const result = await wslClient.processExec(location, {
      command: "gh",
      cwd: location.linuxPath,
      args,
      loginEnv: true,
      timeoutMs,
      // The bridge cannot delete a forwarded variable, so explicitly clear it
      // inside the WSL process. Local invocations remove it below.
      env: { GH_REPO: "", ...options?.env },
    });
    if (result.ok) return result.stdout;
    throw processResultToError(result);
  }

  // Native desktop launches frequently inherit a minimal PATH that does not
  // include Homebrew or other user-managed binary directories. Machine-readable
  // commands must run directly so login-shell startup output cannot corrupt JSON,
  // but they still need the PATH captured from that shell first.
  const scopedPosix = location.kind === "posix" && options?.env !== undefined;
  const projectPosix = location.kind === "posix" && options?.scope !== "runtime";
  if (location.kind === "posix" && (machineReadable || scopedPosix || projectPosix)) {
    await primeProjectShellEnv(location.path);
  }
  const spec = buildAgentCommand(
    location,
    "gh",
    args,
    undefined,
    projectPosix ? undefined : options?.env,
  );
  const cwd = spec.cwd ?? location.path;
  const baseEnv = projectGhEnvironment(spec.env);
  const projectEnv = projectPosix ? await loadProjectDirenv(cwd, baseEnv) : undefined;
  const env = projectEnv ?? baseEnv;
  // Only a repository selected by Poracode may override the Git repository at cwd.
  if (projectEnv) delete projectEnv.GH_REPO;
  const direct = machineReadable || scopedPosix || projectEnv !== undefined;
  const directCommand =
    direct && !/^(?:.*[\\/])?gh(?:\.(?:exe|com))?$/i.test(spec.command) ? "gh" : spec.command;
  const { stdout } = await execFileAsync(directCommand, direct ? args : spec.args, {
    windowsHide: true,
    timeout: timeoutMs,
    ...(cwd ? { cwd } : {}),
    ...(options?.maxBufferBytes ? { maxBuffer: options.maxBufferBytes } : {}),
    env: { ...env, ...options?.env },
  });
  return stdout;
}

const defaultGitHubCommandRunner: GitHubCommandRunner = { run: runGh };

async function runGhBatch(
  location: ProjectLocation & { kind: "wsl" },
  commands: string[][],
  wslClient: WslBridgeClient | undefined,
  env?: Record<string, string>,
): Promise<WslProcessExecResult[]> {
  if (!wslClient) {
    throw new Error(`WSL bridge unavailable for GitHub CLI in distro "${location.distro}"`);
  }
  const result = await wslClient.processBatch(location, {
    timeoutMs: GH_TIMEOUT,
    commands: commands.map((args) => ({
      command: "gh",
      cwd: location.linuxPath,
      args,
      loginEnv: true,
      // Keep batched read calls scoped to the project just like processExec.
      env: { GH_REPO: "", ...env },
    })),
  });
  return result.results;
}

function processResultToError(result: WslProcessExecResult): Error {
  const error = new Error(
    result.error || result.stderr || `process exited ${result.exitCode}`,
  ) as Error & { stdout?: string; stderr?: string; code?: number; signal?: string };
  error.stdout = result.stdout;
  error.stderr = result.stderr;
  error.code = result.exitCode;
  if (result.signal) error.signal = result.signal;
  return error;
}

async function createGhBodyFile(
  location: ProjectLocation,
  prefix: string,
  body: string,
  wslClient?: WslBridgeClient,
): Promise<{ cliPath: string; cleanup(): Promise<void> }> {
  if (location.kind === "wsl") {
    if (!wslClient) {
      throw new Error(`WSL bridge unavailable for GitHub CLI in distro "${location.distro}"`);
    }
    const tmpLocation = { ...location, linuxPath: "/tmp" };
    const dirResult = await wslClient.processExec(tmpLocation, {
      command: "mktemp",
      cwd: "/tmp",
      args: ["-d", `/tmp/${prefix}-XXXXXX`],
      loginEnv: true,
      timeoutMs: GH_TIMEOUT,
    });
    if (!dirResult.ok) throw processResultToError(dirResult);
    const dir = dirResult.stdout.trim();
    const cliPath = `${dir}/body.md`;
    await wslClient.writeNewFile(tmpLocation, cliPath, Buffer.from(body, "utf8"));
    return {
      cliPath,
      cleanup: () => wslClient.rm(tmpLocation, dir, { recursive: true, force: true }),
    };
  }

  const dirPrefix = join(tmpdir(), `${prefix}-`);
  const dir = await mkdtemp(dirPrefix);
  const filename = "body.md";
  const writePath = join(dir, filename);
  const cliPath = writePath;
  await writeFile(writePath, body, { encoding: "utf-8", flag: "wx" });
  return {
    cliPath,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

/** Read `stdout` off a child-process / bridge error, if present. */
function extractStdout(error: unknown): string {
  if (error && typeof error === "object" && "stdout" in error) {
    const value = (error as { stdout: unknown }).stdout;
    if (typeof value === "string") return value;
  }
  return "";
}

function isPendingPrChecksResult(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  return (error as { code?: unknown }).code === 8 && extractStdout(error).trim().startsWith("[");
}

/**
 * `gh pr checks` exits non-zero with "no checks reported on the '<branch>'
 * branch" until the forge registers the first check, which is the normal state
 * right after a pull request opens. That is an empty list, not a failure.
 */
function isNoPrChecksReportedResult(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  const stderr =
    error && typeof error === "object" && "stderr" in error
      ? String((error as { stderr: unknown }).stderr ?? "")
      : "";
  return /no checks reported on the '.*' branch/iu.test(`${message}\n${stderr}`);
}

/** Stable cache key for {@link GitHubService.viewerLoginCache}. */
function locationKey(location: ProjectLocation): string {
  if (location.kind === "wsl") return `wsl:${location.distro}:${location.linuxPath}`;
  return `${location.kind}:${location.path}`;
}

const REVIEW_REPO_CACHE_TTL_MS = 10_000;
const MAX_REVIEW_REPO_CACHE_ENTRIES = 128;

interface ReviewRepositorySelection {
  service: GitHubService;
  host: string;
  repository: string;
  account?: GitHubAccountRef;
}

function cloneReviewRepositorySelection(
  selection: ReviewRepositorySelection,
): ReviewRepositorySelection {
  return {
    service: selection.service,
    host: selection.host,
    repository: selection.repository,
    ...(selection.account ? { account: { ...selection.account } } : {}),
  };
}

function reviewRepositoryCacheKey(location: ProjectLocation, account?: GitHubAccountRef): string {
  const accountKey = account ? `${account.host.toLowerCase()}\0${account.login}` : "";
  return `${getLocationIdentity(location)}\0${accountKey}`;
}

export class GitHubService {
  private reviewEnvironment: Record<string, string> | undefined;
  /** `gh api user` is the same answer per (kind, path) — cache to avoid one call per PR fetch. */
  private viewerLoginCache = new Map<string, string | null>();
  /** Detected account per location that can see the project's repository; null = detection found none. */
  private actionsAccountCache = new Map<string, GitHubAccountRef | null>();
  /** Locations whose gh install rejects the `attempt` run field. */
  private unsupportedRunAttemptFieldLocations = new Set<string>();
  private reviewRepoEpoch = 0;
  private reviewRepoInFlight = new Map<
    string,
    { epoch: number; promise: Promise<ReviewRepositorySelection> }
  >();
  private reviewRepoCache = new Map<
    string,
    { value: ReviewRepositorySelection; expiresAt: number }
  >();
  private wslClient: WslBridgeClient | undefined;

  constructor(private readonly commandRunner: GitHubCommandRunner = defaultGitHubCommandRunner) {}

  setWslClient(client: WslBridgeClient | undefined): void {
    this.wslClient = client;
    this.invalidateReviewRepositoryCache();
  }

  invalidateReviewRepositoryCache(location?: ProjectLocation): void {
    this.reviewRepoEpoch += 1;
    if (!location) {
      this.reviewRepoInFlight.clear();
      this.reviewRepoCache.clear();
      return;
    }
    const prefix = `${getLocationIdentity(location)}\0`;
    for (const key of this.reviewRepoCache.keys()) {
      if (key.startsWith(prefix)) {
        this.reviewRepoCache.delete(key);
      }
    }
    for (const key of this.reviewRepoInFlight.keys()) {
      if (key.startsWith(prefix)) {
        this.reviewRepoInFlight.delete(key);
      }
    }
  }

  /** Freeze gh's actual repository choice, including a configured default or SSH alias. */
  async forReviewRepository(
    location: ProjectLocation,
    account?: GitHubAccountRef,
  ): Promise<ReviewRepositorySelection> {
    const key = reviewRepositoryCacheKey(location, account);
    const cached = this.reviewRepoCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return cloneReviewRepositorySelection(cached.value);
    }
    if (cached) {
      this.reviewRepoCache.delete(key);
    }

    const epoch = this.reviewRepoEpoch;
    let entry = this.reviewRepoInFlight.get(key);
    if (!entry || entry.epoch !== epoch) {
      const created = {
        epoch,
        promise: undefined as unknown as Promise<ReviewRepositorySelection>,
      };
      created.promise = this.resolveReviewRepositoryUncached(location, account)
        .then((selection) => {
          if (this.reviewRepoEpoch === epoch) {
            if (
              !this.reviewRepoCache.has(key) &&
              this.reviewRepoCache.size >= MAX_REVIEW_REPO_CACHE_ENTRIES
            ) {
              const oldestKey = this.reviewRepoCache.keys().next().value;
              if (oldestKey !== undefined) {
                this.reviewRepoCache.delete(oldestKey);
              }
            }
            this.reviewRepoCache.set(key, {
              value: cloneReviewRepositorySelection(selection),
              expiresAt: Date.now() + REVIEW_REPO_CACHE_TTL_MS,
            });
          }
          return selection;
        })
        .finally(() => {
          if (this.reviewRepoInFlight.get(key) === created) {
            this.reviewRepoInFlight.delete(key);
          }
        });
      this.reviewRepoInFlight.set(key, created);
      entry = created;
    }

    return cloneReviewRepositorySelection(await entry.promise);
  }

  private async resolveReviewRepositoryUncached(
    location: ProjectLocation,
    account?: GitHubAccountRef,
  ): Promise<ReviewRepositorySelection> {
    const service = new GitHubService(this.commandRunner);
    service.wslClient = this.wslClient;
    let selectedToken: string | undefined;
    if (account) {
      const [remotes, defaultRepository] = await Promise.all([
        service.listGitRemotes(location),
        service.actionsDefaultRepository(location),
      ]);
      const scope = repositoryScopeForAccount(remotes, defaultRepository, account);
      if (scope.matchesHost && scope.repository) {
        service.reviewEnvironment = {
          GH_TOKEN: "",
          GITHUB_TOKEN: "",
          GH_ENTERPRISE_TOKEN: "",
          GITHUB_ENTERPRISE_TOKEN: "",
        };
        try {
          selectedToken = await service.getAccountToken(location, account);
        } catch {
          service.reviewEnvironment = undefined;
          selectedToken = await service.getAccountToken(location, account);
        }
        service.reviewEnvironment = accountGhEnvironment(account, selectedToken, scope.repository);
      }
    }
    const raw = JSON.parse(
      await service.runGh(location, ["repo", "view", "--json", "nameWithOwner,url"]),
    ) as { nameWithOwner?: unknown; url?: unknown };
    if (typeof raw.nameWithOwner !== "string" || typeof raw.url !== "string")
      throw new Error(sharedMsg("forge.responseInvalid"));
    const url = new URL(raw.url);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      raw.nameWithOwner.split("/").length !== 2 ||
      (account && url.host.toLowerCase() !== account.host.toLowerCase())
    )
      throw new Error(sharedMsg("forge.hostMismatch"));
    service.reviewEnvironment = {
      ...service.reviewEnvironment,
      GH_HOST: url.host,
      GH_REPO: `${url.host}/${raw.nameWithOwner}`,
    };
    const repositoryEnvironment = service.reviewEnvironment;
    let token: string;
    if (selectedToken) {
      token = selectedToken;
    } else if (account) {
      service.reviewEnvironment = {
        GH_TOKEN: "",
        GITHUB_TOKEN: "",
        GH_ENTERPRISE_TOKEN: "",
        GITHUB_ENTERPRISE_TOKEN: "",
      };
      try {
        token = await service.getAccountToken(location, account);
      } catch {
        service.reviewEnvironment = undefined;
        token = await service.getAccountToken(location, account);
      }
    } else {
      try {
        token = (await service.runGh(location, ["auth", "token", "--hostname", url.host])).trim();
      } catch (error) {
        const classified = classifyError(error, "auth token");
        if (
          classified instanceof GhUnavailableError ||
          isTransientProcessFailure(error) ||
          /could not (?:load|read) the project's direnv environment/i.test(classified.message)
        ) {
          throw classified;
        }
        throw new Error(sharedMsg("forge.credentials"), { cause: error });
      }
    }
    if (!token) throw new Error(sharedMsg("forge.credentials"));
    service.reviewEnvironment = {
      ...repositoryEnvironment,
      ...accountGhEnvironment(
        { host: url.host, login: account?.login ?? "" },
        token,
        repositoryEnvironment.GH_REPO,
      ),
    };
    const login = await service.readAuthenticatedViewerLogin(location);
    if (account && login !== account.login) throw new Error(sharedMsg("forge.accountMismatch"));
    return {
      service,
      host: url.origin,
      repository: raw.nameWithOwner,
      ...(login ? { account: { host: url.host, login } } : {}),
    };
  }

  private runGh(
    location: ProjectLocation,
    args: string[],
    options?: RunGhOptions,
  ): Promise<string> {
    return this.commandRunner.run(
      location,
      args,
      this.wslClient,
      this.reviewEnvironment
        ? { ...options, env: { ...this.reviewEnvironment, ...options?.env } }
        : options,
    );
  }

  private async listGitRemotes(location: ProjectLocation): Promise<string> {
    if (location.kind === "wsl") {
      if (!this.wslClient) {
        throw new Error(`WSL bridge unavailable for Git in distro "${location.distro}"`);
      }
      const result = await this.wslClient.processExec(location, {
        command: "git",
        cwd: location.linuxPath,
        args: ["remote", "-v"],
        loginEnv: true,
        timeoutMs: GH_TIMEOUT,
      });
      if (result.ok) return result.stdout;
      throw processResultToError(result);
    }
    if (location.kind === "posix") await primeProjectShellEnv(location.path);
    const spec = buildAgentCommand(location, "git", ["remote", "-v"]);
    const { stdout } = await execFileAsync(spec.command, spec.args, {
      windowsHide: true,
      timeout: GH_TIMEOUT,
      cwd: spec.cwd ?? location.path,
      env: projectGhEnvironment(spec.env),
    });
    return stdout;
  }

  private async actionsDefaultRepository(location: ProjectLocation): Promise<string | undefined> {
    try {
      const output = await this.runGh(location, ["repo", "set-default", "--view"]);
      return output.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  private runGhBatch(
    location: ProjectLocation & { kind: "wsl" },
    commands: string[][],
  ): Promise<WslProcessExecResult[]> {
    return runGhBatch(location, commands, this.wslClient, this.reviewEnvironment);
  }

  /**
   * `gh run {list,view} --json` with a fallback for gh builds older than the
   * `attempt` field: they reject the whole call, so drop the field, retry
   * once, and skip it on every later call for this session.
   */
  private async runGhRunsJson(
    location: ProjectLocation,
    baseArgs: string[],
    fields: readonly string[],
    options?: RunGhOptions,
  ): Promise<string> {
    const invoke = (list: readonly string[]) =>
      this.runGh(location, [...baseArgs, "--json", list.join(",")], options);
    const withoutAttempt = fields.filter((field) => field !== "attempt");
    const locationCacheKey = locationKey(location);
    if (this.unsupportedRunAttemptFieldLocations.has(locationCacheKey)) {
      return invoke(withoutAttempt);
    }
    try {
      return await invoke(fields);
    } catch (error) {
      if (!isUnknownJsonFieldError(error)) throw error;
      this.unsupportedRunAttemptFieldLocations.add(locationCacheKey);
      return invoke(withoutAttempt);
    }
  }

  async checkGhAvailable(location: ProjectLocation): Promise<GhCheckAvailableResult> {
    try {
      await this.runGh(location, ["--version"]);
      return { available: true };
    } catch {
      return { available: false };
    }
  }

  /**
   * List the accounts `gh` is signed in to. Returns an empty list (rather than
   * throwing) when gh is missing or signed out, so the picker can degrade to a
   * "sign in / paste a URL" state. gh exits non-zero when any account's token
   * is invalid yet still prints the others to stdout, so we parse that too.
   */
  listAccounts(location: ProjectLocation): Promise<GhListAccountsResult> {
    return this.readAccounts(location, "runtime");
  }

  private async readAccounts(
    location: ProjectLocation,
    scope: GhScope,
  ): Promise<GhListAccountsResult> {
    try {
      const stdout = await this.runGh(location, ["auth", "status"], { scope });
      return { accounts: parseGhAuthAccounts(stdout) };
    } catch (err) {
      return { accounts: parseGhAuthAccounts(extractStdout(err)) };
    }
  }

  /**
   * Resolve the stored token for a specific account so we can scope gh to it
   * (every account listed by `gh auth status` has a retrievable token). Throws a
   * clear error rather than returning undefined, so callers never silently fall
   * back to gh's *active* account — which would list/clone the wrong account.
   */
  private async getAccountToken(
    location: ProjectLocation,
    account: GitHubAccountRef,
    scope: GhScope = "project",
  ): Promise<string> {
    let token = "";
    try {
      const stdout = await this.runGh(
        location,
        ["auth", "token", "--hostname", account.host, "--user", account.login],
        { scope },
      );
      token = stdout.trim();
    } catch {
      token = "";
    }
    if (!token) {
      throw new Error(sharedMsg("github.accountUnavailable", { login: account.login }));
    }
    return token;
  }

  /** True when a failed gh call might succeed under another signed-in account. */
  private isActionsScopeCandidate(error: unknown): boolean {
    const lower = (error instanceof Error ? error.message : String(error)).toLowerCase();
    return lower.includes("http 404") || isRepoNotFoundError(error);
  }

  /**
   * Scope Actions `gh` calls to a project's repository: an explicit
   * `ghAccount` override wins, then the detected-account cache. Returns no env
   * when there is nothing to scope, preserving gh's active-account default.
   */
  private async resolveActionsScope(
    location: ProjectLocation,
    ghAccount?: GitHubAccountRef,
  ): Promise<{ env?: Record<string, string>; account?: GitHubAccountRef }> {
    if (ghAccount) {
      const [remoteOutput, defaultRepository] = await Promise.all([
        this.listGitRemotes(location),
        this.actionsDefaultRepository(location),
      ]);
      const scope = repositoryScopeForAccount(remoteOutput, defaultRepository, ghAccount);
      if (!scope.matchesHost) {
        throw new Error(
          sharedMsg("github.accountHostMismatch", {
            login: ghAccount.login,
            host: ghAccount.host,
          }),
        );
      }
      const token = await this.getAccountToken(location, ghAccount);
      return { env: accountGhEnvironment(ghAccount, token, scope.repository), account: ghAccount };
    }
    const key = locationKey(location);
    const cached = this.actionsAccountCache.get(key);
    if (cached === null) return {};
    if (cached) {
      try {
        const [remoteOutput, defaultRepository] = await Promise.all([
          this.listGitRemotes(location),
          this.actionsDefaultRepository(location),
        ]);
        const scope = repositoryScopeForAccount(remoteOutput, defaultRepository, cached);
        if (!scope.matchesHost)
          throw new Error("cached account host no longer matches the project remote");
        const token = await this.getAccountToken(location, cached);
        return { env: accountGhEnvironment(cached, token, scope.repository), account: cached };
      } catch {
        this.actionsAccountCache.delete(key);
      }
    }
    return {};
  }

  /**
   * Probe the signed-in accounts (active first) with `gh repo view` for one
   * that can see the project's repository, and cache the answer so later
   * calls skip detection.
   */
  private async detectActionsAccount(
    location: ProjectLocation,
  ): Promise<{ env?: Record<string, string>; account?: GitHubAccountRef }> {
    const key = locationKey(location);
    const { accounts } = await this.readAccounts(location, "project");
    if (accounts.length < 2) {
      this.actionsAccountCache.set(key, null);
      return {};
    }
    const [remoteOutput, defaultRepository] = await Promise.all([
      this.listGitRemotes(location),
      this.actionsDefaultRepository(location),
    ]);
    const ordered = [...accounts.filter((a) => a.active), ...accounts.filter((a) => !a.active)];
    const probes = await Promise.all(
      ordered.map(async (account) => {
        try {
          const accountRef = { host: account.host, login: account.login };
          const scope = repositoryScopeForAccount(remoteOutput, defaultRepository, accountRef);
          if (!scope.matchesHost) return null;
          const token = await this.getAccountToken(location, account);
          const env = accountGhEnvironment(account, token, scope.repository);
          await this.runGh(location, ["repo", "view", "--json", "name,owner"], {
            env,
            timeoutMs: GH_ACCOUNT_PROBE_TIMEOUT,
          });
          return { account: accountRef, env };
        } catch {
          return null;
        }
      }),
    );
    const winner = probes.find((probe): probe is NonNullable<typeof probe> => probe !== null);
    if (!winner) {
      this.actionsAccountCache.set(key, null);
      return {};
    }
    this.actionsAccountCache.set(key, winner.account);
    return { env: winner.env, account: winner.account };
  }

  /**
   * Run an Actions operation under the resolved account scope. When an
   * unscoped call 404s — the repository is visible only to another signed-in
   * account — detect the right account and retry once.
   */
  private async runActions<T>(
    location: ProjectLocation,
    ghAccount: GitHubAccountRef | undefined,
    operation: (options?: RunGhOptions) => Promise<T>,
  ): Promise<{
    result: T;
    scope: { env?: Record<string, string>; account?: GitHubAccountRef };
  }> {
    const scope = await this.resolveActionsScope(location, ghAccount);
    try {
      return { result: await operation(scope.env ? { env: scope.env } : undefined), scope };
    } catch (err) {
      if (ghAccount || !this.isActionsScopeCandidate(err)) throw err;
      if (scope.env) this.actionsAccountCache.delete(locationKey(location));
      const detected = await this.detectActionsAccount(location);
      if (!detected.env) throw err;
      return { result: await operation({ env: detected.env }), scope: detected };
    }
  }

  /**
   * List repositories the given account can clone — its own plus org repos —
   * most-recently-pushed first. Runs `gh api user/repos` scoped to the account's
   * token (via `GH_TOKEN`) so it works for accounts that aren't gh's active one,
   * without mutating the user's active account.
   */
  async listRepos(
    location: ProjectLocation,
    account: GitHubAccountRef,
  ): Promise<GhListReposResult> {
    const token = await this.getAccountToken(location, account, "runtime");
    const env = { GH_TOKEN: token };
    try {
      const repos: GitHubRepoSummary[] = [];
      const seen = new Set<string>();
      for (let page = 1; page <= GH_REPO_MAX_PAGES; page++) {
        const path =
          `user/repos?per_page=${GH_REPO_PAGE_SIZE}` +
          `&affiliation=owner,collaborator,organization_member&sort=pushed&page=${page}`;
        const stdout = await this.runGh(location, ["api", path], { env, scope: "runtime" });
        const items = JSON.parse(stdout);
        if (!Array.isArray(items) || items.length === 0) break;
        for (const item of items) {
          const repo = mapGitHubApiRepo(item);
          if (repo && !seen.has(repo.nameWithOwner)) {
            seen.add(repo.nameWithOwner);
            repos.push(repo);
          }
        }
        if (items.length < GH_REPO_PAGE_SIZE) break;
      }
      return { repos };
    } catch (err) {
      throw classifyError(err, "repo list");
    }
  }

  /** Clone a `gh`-browsed repository into `parent/name`, scoped to its account. */
  async cloneRepo(
    parent: ProjectLocation,
    name: string,
    nameWithOwner: string,
    account: GitHubAccountRef,
  ): Promise<CloneRepoResult> {
    const token = await this.getAccountToken(parent, account, "runtime");
    try {
      await this.runGh(parent, ["repo", "clone", nameWithOwner, name], {
        timeoutMs: GH_CLONE_TIMEOUT,
        env: { GH_TOKEN: token },
        scope: "runtime",
      });
      return { path: resolveClonedProjectPath(parent, name) };
    } catch (err) {
      throw classifyError(err, "repo clone");
    }
  }

  private async readAuthenticatedViewerLogin(location: ProjectLocation): Promise<string> {
    const key = locationKey(location);
    let stdout: string;
    try {
      stdout = await this.runGh(location, ["api", "user", "--jq", ".login"]);
    } catch (error) {
      this.viewerLoginCache.delete(key);
      throw classifyError(error, "api user");
    }
    const login = stdout.trim();
    if (!login) {
      this.viewerLoginCache.delete(key);
      throw new Error(sharedMsg("forge.credentials"));
    }
    this.viewerLoginCache.set(key, login);
    return login;
  }

  private async getViewerLogin(
    location: ProjectLocation,
    forceRefresh = false,
  ): Promise<string | undefined> {
    const key = locationKey(location);
    if (!forceRefresh) {
      const cached = this.viewerLoginCache.get(key);
      if (cached !== undefined) return cached ?? undefined;
    }
    try {
      return await this.readAuthenticatedViewerLogin(location);
    } catch {
      this.viewerLoginCache.set(key, null);
      return undefined;
    }
  }

  private async viewPrData(
    location: ProjectLocation,
    branch: string,
    viewerLogin?: string,
  ): Promise<PrData> {
    const stdout = await this.runGh(location, ["pr", "view", branch, "--json", PR_VIEW_FIELDS]);
    return mapPrData(JSON.parse(stdout), viewerLogin);
  }

  private async waitForCreatedPrStatus(
    location: ProjectLocation,
    branch: string,
    viewerLogin?: string,
  ): Promise<PrData> {
    const deadline = Date.now() + CREATE_PR_STATUS_WAIT_MS;
    let latest = await this.viewPrData(location, branch, viewerLogin);
    while (
      !latest.isDraft &&
      latest.state === "open" &&
      latest.checksStatus !== "PENDING" &&
      latest.checksStatus !== "FAILURE" &&
      Date.now() < deadline
    ) {
      await delay(CREATE_PR_STATUS_POLL_MS);
      latest = await this.viewPrData(location, branch, viewerLogin);
    }
    if (!latest.isDraft && latest.state === "open" && !latest.checksStatus) {
      return { ...latest, checksStatus: "PENDING" };
    }
    return latest;
  }

  async createPr(
    location: ProjectLocation,
    branch: string,
    baseBranch: string,
    title: string,
    body: string,
    isDraft: boolean,
  ): Promise<PrData> {
    const tempFile = await createGhBodyFile(location, "poracode-pr-body", body, this.wslClient);
    try {
      const createArgs = [
        "pr",
        "create",
        "--base",
        baseBranch,
        "--head",
        branch,
        "--title",
        title,
        "--body-file",
        tempFile.cliPath,
        ...(isDraft ? ["--draft"] : []),
      ];
      await this.runGh(location, createArgs);

      // `gh pr create` doesn't support --json. GitHub can briefly return an
      // empty or incomplete statusCheckRollup before Actions queues checks, so
      // wait briefly before handing the new PR to the renderer.
      const viewerLogin = await this.getViewerLogin(location);
      return await this.waitForCreatedPrStatus(location, branch, viewerLogin);
    } catch (err) {
      throw classifyError(err, "pr create");
    } finally {
      await tempFile.cleanup().catch(() => {});
    }
  }

  async getPrForBranch(location: ProjectLocation, branch: string): Promise<PrData | null> {
    const prListArgs = [
      "pr",
      "list",
      "--head",
      branch,
      "--state",
      "all",
      "--limit",
      "20",
      "--json",
      PR_VIEW_FIELDS,
    ];

    // WSL: collapse `gh pr list` + `gh api user` (for viewerDidAuthor) into one
    // bridge batch running inside the distro.
    if (location.kind === "wsl") {
      const cachedLogin = this.viewerLoginCache.get(locationKey(location));
      const needsLogin = cachedLogin === undefined;
      const commands = [prListArgs, ...(needsLogin ? [["api", "user", "--jq", ".login"]] : [])];
      try {
        const results = await this.runGhBatch(location, commands);
        const prResult = results[0]!;
        if (!prResult.ok) {
          throw processResultToError(prResult);
        }
        let viewerLogin: string | undefined;
        if (needsLogin && results[1]?.ok) {
          viewerLogin = results[1].stdout.trim() || undefined;
          this.viewerLoginCache.set(locationKey(location), viewerLogin ?? null);
        } else if (cachedLogin) {
          viewerLogin = cachedLogin;
        }
        const items = JSON.parse(prResult.stdout);
        if (!Array.isArray(items) || items.length === 0) return null;
        const latest = selectLatestPr(items);
        return latest ? mapPrData(latest, viewerLogin) : null;
      } catch (err) {
        throw classifyError(err, "pr list");
      }
    }

    // Non-WSL: per-call spawn overhead is negligible — keep simple Promise.all.
    try {
      const [stdout, viewerLogin] = await Promise.all([
        this.runGh(location, prListArgs),
        this.getViewerLogin(location),
      ]);
      const items = JSON.parse(stdout);
      if (!Array.isArray(items) || items.length === 0) return null;
      const latest = selectLatestPr(items);
      return latest ? mapPrData(latest, viewerLogin) : null;
    } catch (err) {
      if (isRepoNotFoundError(err)) return null;
      throw classifyError(err, "pr list");
    }
  }

  /**
   * List every PR in the repo in a single `gh` call, keyed by head branch name
   * (latest PR per branch). Powers PR-status icons for all branches in the
   * branch selector without a per-branch fetch.
   */
  async listPrs(location: ProjectLocation): Promise<Record<string, PrData>> {
    const args = ["pr", "list", "--state", "all", "--limit", "100", "--json", PR_LIST_FIELDS];
    try {
      const stdout = await this.runGh(location, args);
      return mapPrsByHeadBranch(JSON.parse(stdout));
    } catch (err) {
      if (isNoGitHubRepositoryError(err)) return {};
      const classified = classifyError(err, "pr list");
      // gh missing / unauthenticated is expected-absent for a background
      // prefetch: degrade to an empty map exactly like the no-repo case.
      // Previously this rejected and the remote passthrough answered 500
      // internal_error once per project per refresh cycle.
      if (classified instanceof GhUnavailableError) return {};
      throw classified;
    }
  }

  /**
   * List PRs with viewer-specific metadata for the global Pull Requests page.
   * gh's `closed` state includes merged PRs, so closed-only adds `is:unmerged`.
   */
  async listPullRequests(
    location: ProjectLocation,
    state: "open" | "closed" | "merged" | "all" = "open",
  ): Promise<GhListPullRequestsResult> {
    const args = [
      "pr",
      "list",
      "--state",
      state,
      ...(state === "closed" ? ["--search", "is:unmerged"] : []),
      "--limit",
      String(state === "open" ? PULL_REQUEST_LIST_LIMIT : PULL_REQUEST_HISTORY_LIMIT),
      "--json",
      state === "open" ? PULL_REQUEST_LIST_FIELDS : PULL_REQUEST_HISTORY_FIELDS,
    ];

    try {
      let stdout: string;
      let viewerLogin: string | undefined;

      if (location.kind === "wsl") {
        const key = locationKey(location);
        const results = await this.runGhBatch(location, [args, ["api", "user", "--jq", ".login"]]);
        const listResult = results[0]!;
        if (!listResult.ok) throw processResultToError(listResult);
        stdout = listResult.stdout;
        viewerLogin = results[1]?.ok ? results[1].stdout.trim() || undefined : undefined;
        this.viewerLoginCache.set(key, viewerLogin ?? null);
      } else {
        // The open list is the identity refresh point; history reuses its answer.
        [stdout, viewerLogin] = await Promise.all([
          this.runGh(location, args),
          this.getViewerLogin(location, state === "open"),
        ]);
      }

      const items = JSON.parse(stdout);
      const pullRequests = Array.isArray(items)
        ? items
            .filter((item): item is Record<string, unknown> =>
              Boolean(item && typeof item === "object"),
            )
            .map((item) => mapPullRequestSummary(item, viewerLogin))
        : [];
      return {
        pullRequests,
        ...(viewerLogin ? { viewerLogin } : {}),
      };
    } catch (err) {
      if (isNoGitHubRepositoryError(err)) return { pullRequests: [] };
      throw classifyError(err, "pr list");
    }
  }

  async attachPrFiles(location: ProjectLocation, prNumber: number, attachments: PrAttachment[]) {
    const root = await realpath(location.kind === "wsl" ? location.uncPath : location.path);
    const args = ["pr", "edit", String(prNumber)];
    for (const { path, alt } of attachments) {
      if (isAbsolute(path) || path.includes(":") || path.split(/[\\/]/u).includes(".."))
        throw new Error("Use a checkout-relative attachment path.");
      const file = await realpath(join(root, path));
      const local = relative(root, file);
      if (
        isAbsolute(local) ||
        local.startsWith(".." + sep) ||
        local.includes("#") ||
        !/\.(png|jpe?g|gif|webp|mov|mp4|webm)$/iu.test(local) ||
        !(await stat(file)).isFile()
      )
        throw new Error("Attach only image or video files inside the checkout.");
      args.push("--attach", "./" + local.split(sep).join("/") + (alt ? "#" + alt : ""));
    }
    try {
      await this.runGh(location, args);
    } catch (error) {
      throw classifyError(error, "pr edit --attach");
    }
  }

  async setPrAutoMerge(
    location: ProjectLocation,
    { prNumber, enabled, method, expectedHeadSha }: ForgeSetPrAutoMergePayload,
  ) {
    const args = ["pr", "merge", String(prNumber), enabled ? "--auto" : "--disable-auto"];
    if (enabled && method) args.push("--" + method);
    if (expectedHeadSha) args.push("--match-head-commit", expectedHeadSha);
    try {
      await this.runGh(location, args);
    } catch (error) {
      throw classifyError(error, "pr merge");
    }
  }

  async mergePr(
    location: ProjectLocation,
    prNumber: number,
    method: "merge" | "squash" | "rebase",
    admin = false,
    expectedHeadSha?: string,
  ): Promise<void> {
    try {
      const args = ["pr", "merge", String(prNumber), `--${method}`];
      if (expectedHeadSha) args.push("--match-head-commit", expectedHeadSha);
      if (admin) args.push("--admin");
      await this.runGh(location, args);
    } catch (err) {
      throw classifyError(err, "pr merge");
    }
  }

  async closePr(location: ProjectLocation, prNumber: number): Promise<void> {
    try {
      await this.runGh(location, ["pr", "close", String(prNumber)]);
    } catch (err) {
      throw classifyError(err, "pr close");
    }
  }

  async editPr(
    location: ProjectLocation,
    prNumber: number,
    input: { title?: string; body?: string; baseBranch?: string },
  ): Promise<void> {
    const file =
      input.body === undefined
        ? undefined
        : await createGhBodyFile(location, "poracode-pr-edit", input.body, this.wslClient);
    try {
      await this.runGh(location, [
        "pr",
        "edit",
        String(prNumber),
        ...(input.title !== undefined ? ["--title", input.title] : []),
        ...(input.baseBranch !== undefined ? ["--base", input.baseBranch] : []),
        ...(file ? ["--body-file", file.cliPath] : []),
      ]);
    } catch (error) {
      throw classifyError(error, "pr edit");
    } finally {
      await file?.cleanup().catch(() => {});
    }
  }

  async reopenPr(location: ProjectLocation, prNumber: number): Promise<void> {
    try {
      await this.runGh(location, ["pr", "reopen", String(prNumber)]);
    } catch (err) {
      throw classifyError(err, "pr reopen");
    }
  }

  async markPrReady(location: ProjectLocation, prNumber: number): Promise<void> {
    try {
      await this.runGh(location, ["pr", "ready", String(prNumber)]);
    } catch (err) {
      throw classifyError(err, "pr ready");
    }
  }

  async markPrDraft(location: ProjectLocation, prNumber: number): Promise<void> {
    try {
      await this.runGh(location, ["pr", "ready", String(prNumber), "--undo"]);
    } catch (err) {
      throw classifyError(err, "pr ready --undo");
    }
  }

  /** Label, reviewer, reaction, review-draft and commit-diff commands on this service's scope. */
  prMetadata(location: ProjectLocation): GitHubPrMetadataCommands {
    return new GitHubPrMetadataCommands({
      run: async (args, operation, options) => {
        try {
          return await this.runGh(location, args, options);
        } catch (err) {
          throw classifyError(err, operation);
        }
      },
      runWithInput: async (args, body, operation) => {
        const file = await createGhBodyFile(
          location,
          "poracode-gh-input",
          JSON.stringify(body),
          this.wslClient,
        );
        try {
          return await this.runGh(location, [...args, "--input", file.cliPath]);
        } catch (err) {
          throw classifyError(err, operation);
        } finally {
          await file.cleanup().catch(() => {});
        }
      },
    });
  }

  /** `gh pr update-branch <n>` — merge (or rebase) the base branch into the PR branch. */
  async updatePrBranch(location: ProjectLocation, prNumber: number, rebase = false): Promise<void> {
    try {
      const args = ["pr", "update-branch", String(prNumber)];
      if (rebase) args.push("--rebase");
      await this.runGh(location, args);
    } catch (err) {
      throw classifyError(err, "pr update-branch");
    }
  }

  async getPrChecks(location: ProjectLocation, branch: string): Promise<GhGetPrChecksResult> {
    try {
      let stdout: string;
      try {
        stdout = await this.runGh(location, ["pr", "checks", branch, "--json", PR_CHECK_FIELDS]);
      } catch (err) {
        if (isNoPrChecksReportedResult(err)) return { checks: [] };
        if (!isPendingPrChecksResult(err)) throw err;
        stdout = extractStdout(err);
      }
      const items = JSON.parse(stdout);
      const checks = Array.isArray(items) ? items.map(mapGhPrCheck) : [];
      return { checks };
    } catch (err) {
      throw classifyError(err, "pr checks");
    }
  }

  async getPrFiles(location: ProjectLocation, prNumber: number): Promise<GhGetPrFilesResult> {
    try {
      const stdout = await this.runGh(location, [
        "pr",
        "view",
        String(prNumber),
        "--json",
        "files",
      ]);
      const parsed = JSON.parse(stdout) as { files?: unknown };
      const raw = Array.isArray(parsed.files) ? parsed.files : [];
      const files: PrFile[] = raw.map((entry) => {
        const e = entry as Record<string, unknown>;
        return {
          path: typeof e.path === "string" ? e.path : "",
          additions: typeof e.additions === "number" ? e.additions : 0,
          deletions: typeof e.deletions === "number" ? e.deletions : 0,
        };
      });
      return { files };
    } catch (err) {
      throw classifyError(err, "pr view --json files");
    }
  }

  async getPrDiff(location: ProjectLocation, prNumber: number): Promise<GhGetPrDiffResult> {
    try {
      const stdout = await this.runGh(location, ["pr", "diff", String(prNumber)], {
        maxBufferBytes: PR_DIFF_MAX_BUFFER_BYTES,
      });
      return { diff: stdout };
    } catch (err) {
      throw classifyError(err, "pr diff");
    }
  }

  /**
   * `metadata: false` skips the optional reactions/timeline read for callers
   * that only need core state or checks.
   */
  async getPrDetails(
    location: ProjectLocation,
    prNumber: number,
    options?: { metadata?: boolean },
  ): Promise<GhGetPrDetailsResult> {
    try {
      const [stdout, viewerLogin, metadata] = await Promise.all([
        this.runGh(location, [
          "pr",
          "view",
          String(prNumber),
          "--json",
          [
            PR_VIEW_FIELDS,
            "body",
            "headRefName",
            "additions",
            "deletions",
            "changedFiles",
            "createdAt",
            "mergedAt",
            "mergedBy",
            "closedAt",
            "commits",
            "comments",
            "reviews",
            "labels",
            "reviewRequests",
          ].join(","),
        ]),
        this.getViewerLogin(location),
        options?.metadata === false
          ? undefined
          : this.prMetadata(location)
              .readMetadata(prNumber)
              .catch(() => undefined),
      ]);
      const raw = JSON.parse(stdout) as Record<string, unknown>;
      return withPrMetadata(mapPrData(raw, viewerLogin), mapPrDetails(raw), metadata);
    } catch (err) {
      throw classifyError(err, "pr view --json (details)");
    }
  }

  async getPrReviewThreads(
    location: ProjectLocation,
    prNumber: number,
  ): Promise<GhGetPrReviewThreadsResult> {
    try {
      const stdout = await this.runGh(location, [
        "api",
        "graphql",
        "--paginate",
        "-F",
        "owner={owner}",
        "-F",
        "name={repo}",
        "-F",
        `number=${prNumber}`,
        "-f",
        `query=${PR_REVIEW_THREADS_QUERY}`,
        "--jq",
        ".data.repository.pullRequest.reviewThreads.nodes[]",
      ]);
      const threads = parsePrReviewThreads(stdout);
      return { comments: threads.flatMap((thread) => thread.comments), threads };
    } catch (err) {
      throw classifyError(err, "api pull request review threads");
    }
  }

  /**
   * Tip of `branch` in the review repository. `undefined` unless GitHub gave a
   * definite answer: only a resolved repository whose `ref` is null means the
   * branch is gone. Errors, a missing repository and a malformed id say nothing.
   */
  async remoteBranchHead(
    location: ProjectLocation,
    branch: string,
  ): Promise<RemoteBranchHead | undefined> {
    try {
      const stdout = await this.runGh(location, [
        "api",
        "graphql",
        "-F",
        "owner={owner}",
        "-F",
        "name={repo}",
        "-f",
        `qualifiedName=refs/heads/${branch}`,
        "-f",
        "query=query($owner: String!, $name: String!, $qualifiedName: String!) { repository(owner: $owner, name: $name) { ref(qualifiedName: $qualifiedName) { target { oid } } } }",
      ]);
      const body = JSON.parse(stdout) as {
        errors?: unknown;
        data?: { repository?: { ref?: { target?: { oid?: unknown } } | null } | null };
      };
      if (Array.isArray(body.errors) && body.errors.length > 0) return undefined;
      const repository = body.data?.repository;
      if (!repository || typeof repository !== "object") return undefined;
      if (repository.ref === null) return { exists: false };
      const oid = repository.ref?.target?.oid;
      return typeof oid === "string" && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/iu.test(oid)
        ? { exists: true, sha: oid }
        : undefined;
    } catch {
      return undefined;
    }
  }

  getPrViewedFiles(location: ProjectLocation, prNumber: number) {
    return getGitHubViewedFiles((args) => this.runGh(location, args), prNumber);
  }
  async editPrComment(location: ProjectLocation, commentId: string, body: string, inline: boolean) {
    const operation = inline ? "updatePullRequestReviewComment" : "updateIssueComment";
    const idField = inline ? "pullRequestReviewCommentId" : "id";
    await this.runGh(location, [
      "api",
      "graphql",
      "-f",
      `query=mutation($id: ID!, $body: String!) { ${operation}(input: {${idField}: $id, body: $body}) { clientMutationId } }`,
      "-f",
      `id=${commentId}`,
      "-f",
      `body=${body}`,
    ]);
  }

  setPrFileViewed(location: ProjectLocation, prNumber: number, path: string, viewed: boolean) {
    return setGitHubFileViewed((args) => this.runGh(location, args), prNumber, path, viewed);
  }

  async postPrComment(
    location: ProjectLocation,
    prNumber: number,
    body: string,
  ): Promise<PrComment> {
    const trimmed = body.trim();
    if (trimmed.length === 0) {
      throw new Error(sharedMsg("forge.bodyRequired"));
    }
    const tempFile = await createGhBodyFile(
      location,
      "poracode-pr-comment",
      trimmed,
      this.wslClient,
    );
    try {
      const commentArgs = ["pr", "comment", String(prNumber), "--body-file", tempFile.cliPath];
      const [stdout, viewerLogin] = await Promise.all([
        this.runGh(location, commentArgs),
        this.getViewerLogin(location),
      ]);
      // `gh pr comment` prints the URL of the new comment. Fall back to a synthesized
      // record so the renderer can append the new comment optimistically even when
      // gh's stdout shape changes between releases.
      const url = stdout.trim().split(/\s+/).pop() ?? "";
      const created: PrComment = {
        id: url || `local-${Date.now()}`,
        author: { login: viewerLogin ?? "you" },
        body: trimmed,
        createdAt: new Date().toISOString(),
        ...(url ? { url } : {}),
      };
      return created;
    } catch (err) {
      throw classifyError(err, "pr comment");
    } finally {
      await tempFile.cleanup().catch(() => {});
    }
  }

  async submitPrReview(
    location: ProjectLocation,
    prNumber: number,
    decision: PrReviewDecision,
    body: string,
  ): Promise<void> {
    const flag =
      decision === "approve"
        ? "--approve"
        : decision === "request-changes"
          ? "--request-changes"
          : "--comment";
    const trimmed = body ?? "";
    if (decision !== "approve" && trimmed.trim().length === 0) {
      throw new Error("Review body is required for comment and request-changes.");
    }

    if (trimmed.length === 0) {
      try {
        await this.runGh(location, ["pr", "review", String(prNumber), flag]);
        return;
      } catch (err) {
        throw classifyError(err, "pr review");
      }
    }

    const tempFile = await createGhBodyFile(
      location,
      "poracode-pr-review",
      trimmed,
      this.wslClient,
    );
    try {
      await this.runGh(location, [
        "pr",
        "review",
        String(prNumber),
        flag,
        "--body-file",
        tempFile.cliPath,
      ]);
    } catch (err) {
      throw classifyError(err, "pr review");
    } finally {
      await tempFile.cleanup().catch(() => {});
    }
  }

  async listWorkflows(
    location: ProjectLocation,
    ghAccount?: GitHubAccountRef,
  ): Promise<GhListWorkflowsResult> {
    try {
      const { result: workflows, scope } = await this.runActions(
        location,
        ghAccount,
        async (options) => {
          const stdout = await this.runGh(
            location,
            [
              "workflow",
              "list",
              "--all",
              "--limit",
              String(WORKFLOW_LIST_LIMIT),
              "--json",
              "id,name,path,state",
            ],
            options,
          );
          return parseJsonListOutput(stdout)
            .map(mapGitHubActionsWorkflow)
            .filter((workflow): workflow is NonNullable<typeof workflow> => workflow !== null);
        },
      );
      return { workflows, ...(scope.account ? { account: scope.account } : {}) };
    } catch (err) {
      throw classifyError(err, "workflow list");
    }
  }

  async listWorkflowRuns(
    location: ProjectLocation,
    workflowId?: number,
    ghAccount?: GitHubAccountRef,
  ): Promise<GhListWorkflowRunsResult> {
    try {
      const { result: runs } = await this.runActions(location, ghAccount, async (options) => {
        const stdout = await this.runGhRunsJson(
          location,
          [
            "run",
            "list",
            "--limit",
            String(WORKFLOW_RUN_LIST_LIMIT),
            ...(workflowId ? ["--workflow", String(workflowId)] : []),
          ],
          RUN_LIST_JSON_FIELDS,
          options,
        );
        return parseJsonListOutput(stdout)
          .map(mapGitHubActionsRun)
          .filter((run): run is NonNullable<typeof run> => run !== null);
      });
      return { runs };
    } catch (err) {
      throw classifyError(err, "run list");
    }
  }

  async getWorkflowDefinition(
    location: ProjectLocation,
    workflowId: number,
    ref?: string,
    ghAccount?: GitHubAccountRef,
  ): Promise<GhGetWorkflowDefinitionResult> {
    try {
      const { result } = await this.runActions(location, ghAccount, async (options) => {
        const defaultBranch = await this.runGh(
          location,
          ["repo", "view", "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"],
          options,
        );
        const defaultBranchName = defaultBranch.trim();
        const resolvedRef = ref ?? defaultBranchName;
        let yaml: string;
        try {
          yaml = await this.runGh(
            location,
            ["workflow", "view", String(workflowId), "--yaml", "--ref", resolvedRef],
            options,
          );
        } catch (error) {
          if (!isWorkflowDefinitionUnavailable(error)) throw error;
          return {
            definition: {
              workflowId,
              ref: resolvedRef,
              defaultBranch: defaultBranchName,
              dispatchable: false,
              triggers: [],
              inputs: [],
            },
          };
        }
        return {
          definition: {
            workflowId,
            ref: resolvedRef,
            defaultBranch: defaultBranchName,
            ...parseGitHubActionsWorkflowYaml(yaml),
          },
        };
      });
      return result;
    } catch (err) {
      throw classifyError(err, "workflow view");
    }
  }

  async getWorkflowRunLog({
    projectLocation,
    runId,
    jobId,
    failedOnly,
    maxChars,
    ghAccount,
  }: GhGetWorkflowRunLogPayload) {
    try {
      const args = [
        "run",
        "view",
        String(runId),
        ...(jobId ? ["--job", String(jobId)] : []),
        failedOnly ? "--log-failed" : "--log",
      ];
      const { result } = await this.runActions(projectLocation, ghAccount, (options) =>
        this.runGh(projectLocation, args, { ...options, maxBufferBytes: PR_DIFF_MAX_BUFFER_BYTES }),
      );
      return {
        log: result.slice(-maxChars),
        truncated: result.length > maxChars,
        totalChars: result.length,
      };
    } catch (error) {
      throw classifyError(error, "run view");
    }
  }

  async getWorkflowRun(
    location: ProjectLocation,
    runId: number,
    ghAccount?: GitHubAccountRef,
  ): Promise<GhGetWorkflowRunResult> {
    try {
      const { result: run } = await this.runActions(location, ghAccount, async (options) => {
        const stdout = await this.runGhRunsJson(
          location,
          ["run", "view", String(runId)],
          RUN_VIEW_JSON_FIELDS,
          options,
        );
        const mapped = mapGitHubActionsRun(JSON.parse(stdout));
        if (!mapped) throw new Error("GitHub returned an invalid workflow run.");
        return mapped;
      });
      return { run };
    } catch (err) {
      throw classifyError(err, "run view");
    }
  }

  async dispatchWorkflow(
    location: ProjectLocation,
    workflowId: number,
    ref: string | undefined,
    inputs: Record<string, string>,
    ghAccount?: GitHubAccountRef,
  ): Promise<void> {
    const args = [
      "workflow",
      "run",
      String(workflowId),
      ...(ref ? ["--ref", ref] : []),
      ...Object.entries(inputs).flatMap(([key, value]) => ["--raw-field", `${key}=${value}`]),
    ];
    try {
      await this.runActions(location, ghAccount, (options) => this.runGh(location, args, options));
    } catch (err) {
      throw classifyError(err, "workflow run");
    }
  }

  async rerunWorkflowRun(
    location: ProjectLocation,
    runId: number,
    failedOnly: boolean,
    ghAccount?: GitHubAccountRef,
  ): Promise<void> {
    try {
      await this.runActions(location, ghAccount, (options) =>
        this.runGh(
          location,
          ["run", "rerun", String(runId), ...(failedOnly ? ["--failed"] : [])],
          options,
        ),
      );
    } catch (err) {
      throw classifyError(err, "run rerun");
    }
  }

  async cancelWorkflowRun(
    location: ProjectLocation,
    runId: number,
    ghAccount?: GitHubAccountRef,
  ): Promise<void> {
    try {
      await this.runActions(location, ghAccount, (options) =>
        this.runGh(location, ["run", "cancel", String(runId)], options),
      );
    } catch (err) {
      throw classifyError(err, "run cancel");
    }
  }

  async deleteWorkflowRun(
    location: ProjectLocation,
    runId: number,
    ghAccount?: GitHubAccountRef,
  ): Promise<void> {
    try {
      await this.runActions(location, ghAccount, (options) =>
        this.runGh(location, ["run", "delete", String(runId)], options),
      );
    } catch (err) {
      throw classifyError(err, "run delete");
    }
  }
}
