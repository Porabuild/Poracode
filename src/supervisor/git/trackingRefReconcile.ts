import type {
  GitReconcileTrackingRefPayload,
  GitReconcileTrackingRefResult,
  GitRemoteInfo,
  ProjectLocation,
} from "@/shared/contracts";
import { parseForgeRemote } from "@/shared/forgeRemote";
import type { RemoteBranchHead } from "../forges/types";
import { isValidGitBranchName } from "./worktreeService";

type ExecGit = (
  location: ProjectLocation,
  args: string[],
  options?: { acceptedExitCodes?: readonly number[]; input?: string },
) => Promise<string>;

export interface TrackingRefReconcileDeps {
  execGit: ExecGit;
  /** Forge lookup of the branch tip; `undefined` when the forge cannot answer. */
  lookupRemoteBranchHead: (branch: string) => Promise<RemoteBranchHead | undefined>;
  /** Forge identity the remote's URL resolves to; `undefined` when it cannot be resolved. */
  resolveRemoteRepository: (
    remote: string,
  ) => Promise<{ host: string; repository: string } | undefined>;
  /** The supervisor's forge identity for the checkout; `undefined` when it has none. */
  resolveForgeRepository: () => Promise<{ host: string; repository: string } | undefined>;
}

const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
const PULL_REQUEST_REFLOG_MESSAGE = "poracode: reconcile tracking ref from PR";
const BRANCH_HEAD_REFLOG_MESSAGE = "poracode: reconcile tracking ref from forge branch";

type Target = { kind: "sha"; sha: string } | { kind: "deleted" };

const unchanged = (
  reason: Extract<GitReconcileTrackingRefResult, { changed: false }>["reason"],
): GitReconcileTrackingRefResult => ({ changed: false, reason });

/**
 * Repairs `refs/remotes/<remote>/<branch>` from what the forge reports. In
 * `pull-request` mode it does only what a successful `git fetch --prune` would
 * have done: fast-forward the ref to the remote tip, or delete it once the
 * remote branch is gone. In `branch-head` mode it only ever fast-forwards and
 * never prunes. Anything unproven, unsafe or unexpected leaves the ref
 * untouched. Never throws.
 */
export async function reconcileTrackingRef(
  location: ProjectLocation,
  payload: GitReconcileTrackingRefPayload,
  deps: TrackingRefReconcileDeps,
): Promise<GitReconcileTrackingRefResult> {
  if (payload.mode === "pull-request" && payload.pr.isCrossRepository !== false)
    return unchanged("cross-repository");
  try {
    return payload.mode === "branch-head"
      ? await reconcileBranchHead(location, payload, deps)
      : await reconcilePullRequest(location, payload, deps);
  } catch {
    // Includes a guarded update-ref refusing because a concurrent fetch moved the ref.
    return unchanged("error");
  }
}

/** Hostname plus a non-default port: two ports on one host can be different servers. */
function authorityOf(value: string): string | undefined {
  try {
    return new URL(value.includes("://") ? value : `https://${value}`).host.toLowerCase();
  } catch {
    return undefined;
  }
}

function normalizeRepository(value: string): string {
  return value
    .toLowerCase()
    .replace(/^\/+|\/+$/gu, "")
    .replace(/\.git$/u, "");
}

/** Whether two forge identities (`host` plus `repository`) name the same repository. */
export function sameRepositoryIdentity(
  a: { host: string; repository: string },
  b: { host: string; repository: string },
): boolean {
  const authorityA = authorityOf(a.host);
  const authorityB = authorityOf(b.host);
  return (
    authorityA !== undefined &&
    authorityA === authorityB &&
    normalizeRepository(a.repository) === normalizeRepository(b.repository)
  );
}

/**
 * Forge identity of a remote, only when its route is confirmed. An SSH or scp URL
 * that host-alias resolution could not turn into canonical HTTPS metadata keeps
 * its raw form and may reach any server, so it (like a file path) answers nothing.
 */
export function confirmedRemoteRepository(
  info: GitRemoteInfo | null,
  remote: string,
): { host: string; repository: string } | undefined {
  if (!info || !/^https?:\/\//iu.test(info.url)) return undefined;
  const parsed = parseForgeRemote(info.url, remote);
  return parsed ? { host: parsed.host, repository: `${info.owner}/${info.repo}` } : undefined;
}

function isReconcilable(branch: string, remote: string, headSha: string): boolean {
  return (
    isValidGitBranchName(branch) &&
    isValidGitBranchName(remote) &&
    OBJECT_ID.test(headSha.toLowerCase())
  );
}

type PullRequestPayload = Extract<GitReconcileTrackingRefPayload, { mode: "pull-request" }>;
type BranchHeadPayload = Extract<GitReconcileTrackingRefPayload, { mode: "branch-head" }>;

interface GitHelpers {
  git: (args: string[], acceptedExitCodes?: readonly number[]) => Promise<string>;
  readConfig: (key: string) => Promise<string>;
  readRef: (rev: string) => Promise<string | null>;
  isAncestor: (ancestor: string, descendant: string) => Promise<boolean>;
}

function gitHelpers(location: ProjectLocation, deps: TrackingRefReconcileDeps): GitHelpers {
  const git = (args: string[], acceptedExitCodes?: readonly number[]) =>
    deps.execGit(location, args, acceptedExitCodes ? { acceptedExitCodes } : undefined);
  // Missing config keys and refs exit 1; any other failure is unexpected and throws.
  const readConfig = async (key: string) => (await git(["config", "--get", key], [1])).trim();
  const readRef = async (rev: string) =>
    (await git(["rev-parse", "--verify", "--quiet", rev], [1])).trim().toLowerCase() || null;
  // Exact ancestry via the merge base, because execGit cannot tell exit 0 from an
  // accepted exit 1 of `merge-base --is-ancestor`. Both commits must exist.
  const isAncestor = async (ancestor: string, descendant: string) =>
    ancestor === descendant ||
    (await git(["merge-base", ancestor, descendant], [1])).trim().toLowerCase() === ancestor;
  return { git, readConfig, readRef, isAncestor };
}

/** Compare the config pair rather than `@{upstream}`, which fails once the ref is
 * gone and can be an inherited start-point upstream. */
async function upstreamMatches(
  { readConfig }: GitHelpers,
  branch: string,
  remote: string,
): Promise<boolean> {
  const [configuredRemote, configuredMerge] = await Promise.all([
    readConfig(`branch.${branch}.remote`),
    readConfig(`branch.${branch}.merge`),
  ]);
  return configuredRemote === remote && configuredMerge === `refs/heads/${branch}`;
}

/** Fast-forwards (or creates) the tracking ref to `sha`, only when that is provably safe. */
async function fastForward(
  { git, readRef, isAncestor }: GitHelpers,
  trackingRef: string,
  trackingSha: string | null,
  sha: string,
  reflogMessage: string,
): Promise<GitReconcileTrackingRefResult> {
  if (trackingSha === sha) return unchanged("up-to-date");
  // Never fetch here: a commit that is not local means a real fetch is needed.
  if (!(await readRef(`${sha}^{commit}`))) return unchanged("commit-missing");
  if (trackingSha && !(await isAncestor(trackingSha, sha))) return unchanged("not-fast-forward");
  await git([
    "update-ref",
    "-m",
    reflogMessage,
    trackingRef,
    sha,
    trackingSha ?? "0".repeat(sha.length),
  ]);
  return { changed: true, action: "fast-forwarded", trackingRef, from: trackingSha, to: sha };
}

async function reconcileBranchHead(
  location: ProjectLocation,
  payload: BranchHeadPayload,
  deps: TrackingRefReconcileDeps,
): Promise<GitReconcileTrackingRefResult> {
  const { branch, remote } = payload;
  if (!isValidGitBranchName(branch) || !isValidGitBranchName(remote)) return unchanged("error");
  const helpers = gitHelpers(location, deps);
  if (!(await upstreamMatches(helpers, branch, remote))) return unchanged("upstream-mismatch");

  const expected = await deps.resolveForgeRepository().catch(() => undefined);
  if (!expected) return unchanged("head-unknown");
  const actual = await deps.resolveRemoteRepository(remote).catch(() => undefined);
  if (!actual || !sameRepositoryIdentity(actual, expected)) return unchanged("repository-mismatch");

  const head = await deps.lookupRemoteBranchHead(branch).catch(() => undefined);
  if (!head) return unchanged("head-unknown");
  // Absence on the forge is reported but never acted on: this mode does not prune.
  if (!head.exists) return unchanged("remote-branch-missing");
  const sha = head.sha.toLowerCase();
  if (!OBJECT_ID.test(sha)) return unchanged("head-unknown");

  const trackingRef = `refs/remotes/${remote}/${branch}`;
  const trackingSha = await helpers.readRef(trackingRef);
  return fastForward(helpers, trackingRef, trackingSha, sha, BRANCH_HEAD_REFLOG_MESSAGE);
}

async function reconcilePullRequest(
  location: ProjectLocation,
  payload: PullRequestPayload,
  deps: TrackingRefReconcileDeps,
): Promise<GitReconcileTrackingRefResult> {
  const { branch, remote, pr } = payload;
  if (!isReconcilable(branch, remote, pr.headSha)) return unchanged("error");
  const headSha = pr.headSha.toLowerCase();
  const helpers = gitHelpers(location, deps);
  const { readRef, isAncestor } = helpers;

  if (!(await upstreamMatches(helpers, branch, remote))) return unchanged("upstream-mismatch");

  // The upstream pair names a remote, not a repository: make sure the remote's URL
  // is the repository the pull request belongs to before trusting its data.
  const actual = await deps.resolveRemoteRepository(remote).catch(() => undefined);
  if (!actual || !sameRepositoryIdentity(actual, payload.repository))
    return unchanged("repository-mismatch");

  const trackingRef = `refs/remotes/${remote}/${branch}`;
  const trackingSha = await readRef(trackingRef);

  let target: Target;
  if (pr.state === "open" || pr.state === "draft") {
    target = { kind: "sha", sha: headSha };
  } else {
    const head = await deps.lookupRemoteBranchHead(branch).catch(() => undefined);
    if (!head) return unchanged("head-unknown");
    if (!head.exists) {
      // A closed, unmerged PR says nothing about the branch being safe to forget.
      if (pr.state !== "merged") return unchanged("not-merged");
      target = { kind: "deleted" };
    } else {
      const sha = head.sha.toLowerCase();
      if (!OBJECT_ID.test(sha)) return unchanged("head-unknown");
      target = { kind: "sha", sha };
    }
  }

  if (target.kind === "sha")
    return fastForward(helpers, trackingRef, trackingSha, target.sha, PULL_REQUEST_REFLOG_MESSAGE);

  if (!trackingSha) return unchanged("no-tracking-ref");
  const localTip = await readRef(`refs/heads/${branch}`);
  // Without a local branch the payload's precondition does not hold.
  if (!localTip) return unchanged("error");
  // Unpushed local work must stay visible as ahead of the stale ref.
  const mergedHeadIsLocal = (await readRef(`${headSha}^{commit}`)) !== null;
  if (!mergedHeadIsLocal || !(await isAncestor(localTip, headSha)))
    return unchanged("local-not-in-merged-head");
  // One atomic transaction: the prune applies only if the local branch still sits at
  // the tip that was proven merged and the tracking ref was not moved meanwhile.
  await deps.execGit(location, ["update-ref", "--stdin"], {
    input: `verify refs/heads/${branch} ${localTip}\ndelete ${trackingRef} ${trackingSha}\n`,
  });
  return { changed: true, action: "pruned", trackingRef, from: trackingSha, to: null };
}
