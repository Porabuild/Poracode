import { normalize, posix as posixPath, win32 as win32Path } from "node:path";
import { mapWithConcurrency } from "@/shared/concurrency";
import {
  type CreateExperimentWorktreesPayload,
  type CreateExperimentWorktreesResult,
  fullCommitOidSchema,
  type GitAddWorktreeResult,
  type GitBranchListResult,
  type GitGetWorktreeOwnerResult,
  type GitGetWorktreeSourceBranchResult,
  type GitSwitchBranchResult,
  type GitWorktreeInfo,
  type GitWorktreeListResult,
  type ProjectLocation,
  type RemoveExperimentWorktreesPayload,
  type RemoveExperimentWorktreesResult,
} from "@/shared/contracts";
import { errorDetail, msg } from "@/shared/messages";
import { buildWorktreeLocation } from "@/shared/worktree";
import { rm } from "node:fs/promises";
import {
  computeDefaultWorktreePath,
  ensureWorktreeParentExists,
  execGit,
  execGitWithCheckoutReservation,
  getLocationIdentity,
  GIT_HOOK_TIMEOUT,
  GIT_NETWORK_TIMEOUT,
  GIT_STATUS_TIMEOUT,
  GIT_WORKTREE_ADD_TIMEOUT,
  GIT_WORKTREE_REMOVE_TIMEOUT,
  normalizeWorktreePath,
  removeWslPathViaBridge,
  reserveWorktreeCheckout,
  resolveBuiltInWorktreeRoot,
  type WorktreePathOptions,
} from "./exec";
import { copyIgnoredFilesIntoWorktree } from "./copyIgnoredFiles";
import { parseStatusPorcelainV2 } from "./statusParsing";

const WORKTREE_OWNER_REFLOG_PREFIX = "poracode experiment owner ";
const EXPERIMENT_WORKTREE_CREATE_CONCURRENCY = 2;

// Linked worktrees share config.lock. Serialize only metadata mutations and
// wait outside the Git process pool, including when another service owns the write.
const configDirectoryLookups = new Map<string, Promise<string>>();
const configWrites = new Map<string, Promise<void>>();

export async function writeWorktreeConfig(
  location: ProjectLocation,
  args: string[],
  options?: { acceptedExitCodes: readonly number[] },
): Promise<void> {
  const cwd = getLocationIdentity(location);
  let lookup = configDirectoryLookups.get(cwd);
  if (!lookup) {
    lookup = execGit(location, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).finally(
      () => configDirectoryLookups.delete(cwd),
    );
    configDirectoryLookups.set(cwd, lookup);
  }
  const key = getLocationIdentity(buildWorktreeLocation(location, (await lookup).trimEnd()));
  const previous = configWrites.get(key);
  const done = Promise.withResolvers<void>();
  configWrites.set(key, done.promise);
  try {
    if (previous) await previous;
    await execGit(location, args, options);
  } finally {
    done.resolve();
    if (configWrites.get(key) === done.promise) configWrites.delete(key);
  }
}

export function isValidGitBranchName(branch: string): boolean {
  if (!branch || branch === "@" || branch === "HEAD" || branch.startsWith("-")) return false;
  if (branch.startsWith("/") || branch.endsWith("/") || branch.endsWith(".")) return false;
  if (branch.includes("//") || branch.includes("..") || branch.includes("@{")) return false;
  for (let index = 0; index < branch.length; index += 1) {
    const code = branch.charCodeAt(index);
    if (code <= 32 || code === 127) return false;
  }
  if (/[~^:?*\x5b\\]/u.test(branch)) return false;
  return branch
    .split("/")
    .every(
      (segment) => segment.length > 0 && !segment.startsWith(".") && !segment.endsWith(".lock"),
    );
}

function trimTrailingSeparators(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  return trimmed || path;
}

function isPathUnderRoot(path: string, root: string): boolean {
  if (path === root) return true;
  if (!path.startsWith(root)) return false;
  const next = path.charAt(root.length);
  return next === "/" || next === "\\";
}

async function removeWorktreeDirectory(location: ProjectLocation, path: string): Promise<void> {
  if (location.kind === "wsl") {
    const removed = await removeWslPathViaBridge(location, path, { recursive: true, force: true });
    if (!removed) throw new Error(`WSL bridge unavailable to delete "${path}"`);
    return;
  }
  await rm(path, { recursive: true, force: true });
}

/** Argv for `git branch` to feed {@link parseBranchListOutput}. */
export function buildBranchListArgs(includeRemote: boolean): string[] {
  const args = ["branch", "--format=%(refname)\t%(objectname)\t%(HEAD)\t%(symref)", "--sort=-HEAD"];
  if (includeRemote) args.push("-a");
  return args;
}

export function parseBranchListOutput(output: string): GitBranchListResult {
  let current = "";
  // `refs/remotes/<remote>/HEAD` points at that remote's default branch. Use
  // origin's; another remote's only when the repository has no origin refs.
  let originDefault: string | undefined;
  let otherDefault: string | undefined;
  let hasOrigin = false;
  const branches: GitBranchListResult["branches"] = [];
  for (const line of output.trim().split("\n")) {
    if (!line) continue;
    const parts = line.split("\t");
    const ref = parts[0]!;
    const commit = parts[1] ?? "";
    const isCurrent = parts[2] === "*";
    if (ref.startsWith("refs/remotes/origin/")) hasOrigin = true;
    if (ref.endsWith("/HEAD")) {
      const target = parts[3]?.trim().match(/^refs\/remotes\/(.+)$/)?.[1];
      if (target && ref === "refs/remotes/origin/HEAD") originDefault = target;
      else otherDefault ??= target;
      continue;
    }

    const isRemoteBranch = ref.startsWith("refs/remotes/");
    let remoteName: string | undefined;
    const name = isRemoteBranch
      ? (() => {
          const match = ref.match(/^refs\/remotes\/([^/]+)\/(.*)/);
          remoteName = match?.[1];
          return match?.[2] ?? ref;
        })()
      : ref.replace(/^refs\/heads\//, "");

    if (isCurrent) current = name;
    branches.push({
      name,
      current: isCurrent,
      commit,
      isRemote: isRemoteBranch,
      ...(remoteName ? { remote: remoteName } : {}),
    });
  }
  const defaultBranch = originDefault ?? (hasOrigin ? undefined : otherDefault);
  return { current, branches, ...(defaultBranch ? { defaultBranch } : {}) };
}

export function parseWorktreeListOutput(
  raw: string,
  locationKind: ProjectLocation["kind"],
): GitWorktreeListResult {
  const worktrees: GitWorktreeInfo[] = [];
  for (const block of raw.split(/\r?\n\r?\n+/).filter(Boolean)) {
    const lines = block.trim().split(/\r?\n/);
    let path = "";
    let commit = "";
    let branch = "";
    for (const line of lines) {
      if (line.startsWith("worktree ")) {
        const rawPath = line.slice(9);
        if (locationKind === "wsl") {
          path = rawPath;
        } else if (locationKind === "windows") {
          path = win32Path.normalize(rawPath);
        } else {
          path = posixPath.normalize(rawPath);
        }
      } else if (line.startsWith("HEAD ")) {
        commit = line.slice(5);
      } else if (line.startsWith("branch ")) {
        const fullRef = line.slice(7);
        branch = fullRef.startsWith("refs/heads/") ? fullRef.slice(11) : fullRef;
      }
    }
    if (path) {
      worktrees.push({ path, branch, commit, isMain: worktrees.length === 0 });
    }
  }
  return { worktrees };
}

export class GitWorktreeService {
  private readonly inFlightFetches = new Map<string, Promise<void>>();

  async listBranches(
    location: ProjectLocation,
    includeRemote: boolean,
  ): Promise<GitBranchListResult> {
    const args = buildBranchListArgs(includeRemote);
    const output = await execGit(location, args);
    return parseBranchListOutput(output);
  }

  async fetch(location: ProjectLocation, remote: string, prune: boolean): Promise<void> {
    const key = JSON.stringify([location, remote, prune]);
    const existing = this.inFlightFetches.get(key);
    if (existing) return existing;
    const pending = this.performFetch(location, remote, prune).finally(() => {
      if (this.inFlightFetches.get(key) === pending) this.inFlightFetches.delete(key);
    });
    this.inFlightFetches.set(key, pending);
    return pending;
  }

  private async performFetch(
    location: ProjectLocation,
    remote: string,
    prune: boolean,
  ): Promise<void> {
    let remotes: string;
    try {
      remotes = await execGit(location, ["remote"], { timeout: GIT_STATUS_TIMEOUT });
    } catch (error) {
      if (error instanceof Error && error.message.includes("not a git repository")) return;
      throw error;
    }
    if (!remotes.split(/\r?\n/).includes(remote)) return;

    // This path serves both explicit fetches and periodic refreshes. Disable
    // automatic maintenance so a damaged repository cannot make every poll
    // retry a failed gc and accumulate large temporary packs.
    const args = ["fetch", "--no-auto-gc", remote];
    if (prune) args.push("--prune");
    await execGit(location, args, { timeout: GIT_NETWORK_TIMEOUT });
  }

  async addRemote(location: ProjectLocation, remote: string, url: string): Promise<void> {
    await execGit(location, ["remote", "add", remote, url], { timeout: GIT_STATUS_TIMEOUT });
  }

  async pull(
    location: ProjectLocation,
    remote: string,
    preserveLocalChanges = false,
  ): Promise<void> {
    if (preserveLocalChanges) {
      await this.pullWithStash(location, remote, false);
      return;
    }
    await this.runPull(location, remote, false);
  }

  async pullRebase(
    location: ProjectLocation,
    remote: string,
    preserveLocalChanges = false,
  ): Promise<void> {
    if (preserveLocalChanges) {
      await this.pullWithStash(location, remote, true);
      return;
    }
    await this.runPull(location, remote, true);
  }

  private async runPull(location: ProjectLocation, remote: string, rebase: boolean): Promise<void> {
    await execGit(location, ["pull", rebase ? "--rebase" : "--no-rebase", remote], {
      timeout: GIT_NETWORK_TIMEOUT,
    });
  }

  private async pullWithStash(
    location: ProjectLocation,
    remote: string,
    rebase: boolean,
  ): Promise<void> {
    const stashCommit = await this.pushTransferStash(
      location,
      `Poracode: before pull from ${remote}`,
    );

    try {
      await this.runPull(location, remote, rebase);
    } catch (error: unknown) {
      if (stashCommit) {
        throw new Error(`${errorDetail(error)}\n${msg("git.pull.stashPreserved")}`, {
          cause: error,
        });
      }
      throw error;
    }

    if (!stashCommit) return;

    if (!(await this.applyStashInto(location, stashCommit))) {
      throw new Error(`${msg("git.pull.reapplyConflicts")}\n${msg("git.pull.stashPreserved")}`);
    }
    await this.dropStashBySha(location, stashCommit);
  }

  async push(
    location: ProjectLocation,
    remote: string,
    branch?: string,
    setUpstream?: boolean,
  ): Promise<void> {
    const args = ["push"];
    if (setUpstream) args.push("--set-upstream");
    if (setUpstream && !branch) {
      branch = (await this.getCurrentBranch(location)) ?? undefined;
    }
    args.push(remote);
    if (branch) args.push(branch);
    await execGit(location, args, { timeout: GIT_NETWORK_TIMEOUT });
  }

  async listWorktrees(location: ProjectLocation): Promise<GitWorktreeListResult> {
    const raw = await execGit(location, ["worktree", "list", "--porcelain"]);
    return parseWorktreeListOutput(raw, location.kind);
  }

  async addOwnedWorktreesBatch(
    payload: CreateExperimentWorktreesPayload,
  ): Promise<CreateExperimentWorktreesResult> {
    const { projectLocation: location } = payload;
    const sourceBranch = await this.validateFrozenSourceBranch(
      location,
      payload.sourceBranch,
      payload.baseCommit,
    );
    const root = payload.worktreeRoot ?? (await resolveBuiltInWorktreeRoot(location));
    const prepared = await Promise.all(
      payload.candidates.map(async (candidate) => ({
        candidate,
        path: await computeDefaultWorktreePath(location, candidate.branch, {
          root,
          ...(payload.worktreeOmitRepoDir ? { omitRepoDir: true } : {}),
        }),
      })),
    );
    await ensureWorktreeParentExists(location, prepared[0]!.path);
    const results: CreateExperimentWorktreesResult["candidates"] = payload.candidates.map(
      (candidate) => ({ threadId: candidate.threadId, branch: candidate.branch }),
    );
    const ready: Array<{
      index: number;
      candidate: (typeof prepared)[number]["candidate"];
      path: string;
    }> = [];

    for (let index = 0; index < prepared.length; index += 1) {
      const item = prepared[index]!;
      try {
        await this.prepareOwnedBranch(
          location,
          item.candidate.branch,
          payload.baseCommit,
          sourceBranch,
          item.candidate.ownerToken,
        );
        ready.push({ index, candidate: item.candidate, path: item.path });
      } catch (error) {
        results[index] = {
          threadId: item.candidate.threadId,
          branch: item.candidate.branch,
          error: errorDetail(error),
        };
      }
    }

    let nextIndex = 0;
    const failedCreates: Array<{ index: number; branch: string; detail: string }> = [];
    const successfulCreates: typeof ready = [];
    const createNext = async () => {
      while (nextIndex < ready.length) {
        const item = ready[nextIndex++]!;
        try {
          await execGit(location, ["worktree", "add", item.path, item.candidate.branch]);
          successfulCreates.push(item);
          results[item.index] = {
            threadId: item.candidate.threadId,
            branch: item.candidate.branch,
            path: item.path,
          };
        } catch (error) {
          failedCreates.push({
            index: item.index,
            branch: item.candidate.branch,
            detail: errorDetail(error),
          });
        }
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(EXPERIMENT_WORKTREE_CREATE_CONCURRENCY, ready.length) },
        createNext,
      ),
    );
    const copyIgnoredPatterns = payload.copyIgnoredPatterns;
    if (copyIgnoredPatterns?.length) {
      let nextCopyIndex = 0;
      const copyNext = async () => {
        while (nextCopyIndex < successfulCreates.length) {
          const item = successfulCreates[nextCopyIndex++]!;
          await copyIgnoredFilesIntoWorktree(location, item.path, copyIgnoredPatterns).catch(
            (error) => {
              console.warn("[supervisor] failed to copy ignored files into worktree:", error);
            },
          );
        }
      };
      await Promise.all(
        Array.from(
          {
            length: Math.min(EXPERIMENT_WORKTREE_CREATE_CONCURRENCY, successfulCreates.length),
          },
          copyNext,
        ),
      );
    }
    for (const failure of failedCreates) {
      let detail = failure.detail;
      try {
        await this.deleteBranchWithPruneRetry(location, failure.branch, true);
      } catch (rollbackError) {
        detail = msg("experiment.worktree.creationRollbackFailed", {
          detail,
          branch: failure.branch,
          rollback: errorDetail(rollbackError),
        });
      }
      const candidate = payload.candidates[failure.index]!;
      results[failure.index] = {
        threadId: candidate.threadId,
        branch: candidate.branch,
        error: detail,
      };
    }
    return { candidates: results };
  }

  async removeOwnedWorktreesBatch(
    payload: RemoveExperimentWorktreesPayload,
    onWorktreesResolved?: (
      worktrees: readonly { threadId: string; path: string }[],
    ) => Promise<void>,
  ): Promise<RemoveExperimentWorktreesResult> {
    const { projectLocation: location } = payload;
    const { worktrees } = await this.listWorktrees(location);
    const results: RemoveExperimentWorktreesResult["candidates"] = [];
    const worktreeByPath = new Map(
      worktrees.map((worktree) => [normalizeWorktreePath(location, worktree.path), worktree]),
    );
    const worktreeByBranch = new Map(worktrees.map((worktree) => [worktree.branch, worktree]));
    const resolvedCandidates = payload.candidates.map((candidate) => {
      const atRecordedPath = candidate.worktreePath
        ? worktreeByPath.get(normalizeWorktreePath(location, candidate.worktreePath))
        : undefined;
      const pathBranchMismatch =
        atRecordedPath !== undefined && atRecordedPath.branch !== candidate.branch;
      return {
        candidate,
        atRecordedPath,
        pathBranchMismatch,
        worktree: pathBranchMismatch
          ? undefined
          : (atRecordedPath ?? worktreeByBranch.get(candidate.branch)),
      };
    });
    type VerifiedCandidate = (typeof resolvedCandidates)[number] & {
      branchExists?: boolean;
      ownerToken?: string | null;
      error?: string;
    };
    const verifiedCandidates = await Promise.all(
      resolvedCandidates.map(async (resolved): Promise<VerifiedCandidate> => {
        const { candidate, atRecordedPath, pathBranchMismatch, worktree } = resolved;
        try {
          if (atRecordedPath && pathBranchMismatch) {
            throw new Error(
              msg("experiment.merge.worktreeBranchMismatch", {
                expected: candidate.branch,
                actual: atRecordedPath.branch,
              }),
            );
          }
          const [branchExists, owner] = await Promise.all([
            this.branchExists(location, candidate.branch),
            this.getWorktreeOwner(location, candidate.branch),
          ]);
          if (
            (worktree || branchExists || owner.ownerToken) &&
            owner.ownerToken !== candidate.ownerToken
          ) {
            throw new Error(
              msg("experiment.worktree.ownerMismatch", {
                expected: candidate.ownerToken,
                actual: owner.ownerToken ?? msg("experiment.worktree.noOwner"),
              }),
            );
          }
          return { ...resolved, branchExists, ownerToken: owner.ownerToken };
        } catch (error) {
          return { ...resolved, error: errorDetail(error) };
        }
      }),
    );
    if (onWorktreesResolved) {
      const resolved = verifiedCandidates.flatMap((item) => {
        return !item.error && item.worktree && !item.worktree.isMain
          ? [{ threadId: item.candidate.threadId, path: item.worktree.path }]
          : [];
      });
      await onWorktreesResolved(resolved);
    }

    for (const item of verifiedCandidates) {
      const { candidate, worktree } = item;
      try {
        if (item.error) throw new Error(item.error);
        if (!worktree && !item.branchExists && !item.ownerToken) {
          results.push({ threadId: candidate.threadId, branch: candidate.branch });
          continue;
        }
        if (worktree) {
          if (worktree.isMain) throw new Error("Cannot remove the main worktree.");
          await this.removeVerifiedWorktree(location, worktree);
        }
        if (item.branchExists) {
          await this.deleteBranchWithPruneRetry(location, candidate.branch, true);
        } else {
          await this.clearWorktreeBranchMetadata(location, candidate.branch);
        }
        results.push({ threadId: candidate.threadId, branch: candidate.branch });
      } catch (error) {
        results.push({
          threadId: candidate.threadId,
          branch: candidate.branch,
          ...(candidate.worktreePath ? { path: candidate.worktreePath } : {}),
          error: errorDetail(error),
        });
      }
    }
    return { candidates: results };
  }

  private async removeVerifiedWorktree(
    location: ProjectLocation,
    worktree: GitWorktreeInfo,
  ): Promise<void> {
    try {
      await execGit(location, ["worktree", "remove", "--force", "--force", worktree.path], {
        timeout: GIT_WORKTREE_REMOVE_TIMEOUT,
      });
    } catch (error) {
      if (!(await this.removeWorktreeRegistration(location, worktree))) throw error;
    }
  }

  private async removeWorktreeRegistration(
    location: ProjectLocation,
    worktree: GitWorktreeInfo,
  ): Promise<boolean> {
    await removeWorktreeDirectory(location, worktree.path).catch((error) => {
      console.warn("[git] failed to delete worktree directory during fallback:", error);
    });
    await execGit(location, ["worktree", "prune"]);
    const targetPath = normalizeWorktreePath(location, worktree.path);
    const { worktrees } = await this.listWorktrees(location);
    return !worktrees.some((entry) => normalizeWorktreePath(location, entry.path) === targetPath);
  }

  async addWorktree(
    location: ProjectLocation,
    path: string | undefined,
    branch?: string,
    createBranch?: boolean,
    startPoint?: string,
    copyIgnoredPatterns?: string[],
    transferUncommitted?: boolean,
    keepChangesInSource?: boolean,
    worktreePlacement?: WorktreePathOptions,
    sourceBranchOverride?: string,
    ownerToken?: string,
  ): Promise<GitAddWorktreeResult> {
    const resolvedPath =
      path ??
      (branch ? await computeDefaultWorktreePath(location, branch, worktreePlacement) : undefined);
    if (!resolvedPath) {
      throw new Error(msg("git.worktree.noBranch"));
    }
    await ensureWorktreeParentExists(location, resolvedPath);

    // A bare remote-tracking branch name (e.g. "feature/x" when only
    // `origin/feature/x` exists locally) is not a valid object on its own, so
    // `git worktree add -b <new> <path> feature/x` fails with "not a valid
    // object name". Qualify it with its remote before forking.
    const resolvedStartPoint =
      startPoint && createBranch
        ? await this.resolveStartPointRef(location, startPoint)
        : startPoint;
    const validatedSourceBranch = sourceBranchOverride
      ? await this.validateFrozenSourceBranch(location, sourceBranchOverride, resolvedStartPoint)
      : undefined;
    // Do not move source changes until this checkout has capacity to start.
    const checkout = await reserveWorktreeCheckout(location);
    try {
      const ownedBranchPrepared = Boolean(ownerToken);
      if (ownerToken) {
        if (!branch || !createBranch || !resolvedStartPoint || !validatedSourceBranch) {
          throw new Error(msg("experiment.worktree.ownerNeedsFrozenSource"));
        }
        await this.prepareOwnedBranch(
          location,
          branch,
          resolvedStartPoint,
          validatedSourceBranch,
          ownerToken,
        );
      }

      // Optionally bring the main checkout's uncommitted changes into the new
      // worktree: stash (including untracked files), create the worktree, then
      // apply the stash into it. With `keepChangesInSource` we also re-apply the
      // stash in the source (a COPY); otherwise the source is left clean (a MOVE).
      // The stash list is shared across a repository's worktrees, so we pin the
      // exact stash commit by SHA rather than trusting `stash@{0}`.
      const carryChanges =
        transferUncommitted === true && (await this.hasUncommittedChanges(location));
      const stashSha = carryChanges
        ? await this.pushTransferStash(
            location,
            `Poracode: ${keepChangesInSource ? "copy" : "move"} changes to ${branch ?? resolvedPath}`,
          )
        : undefined;

      const args = ["worktree", "add"];
      if (createBranch && branch && !ownedBranchPrepared) {
        // `--no-track` is required when the start-point is a remote-tracking
        // ref (`origin/master`). Without it git's default autoSetupMerge wires
        // the new branch's upstream to that start-point, so the worktree
        // `poracode/clever-falcon-…` reports as tracking origin/master and
        // shows "behind" whenever master moves. The fork base is recorded
        // separately in `branch.<name>.poracodeSource`.
        args.push(
          "--no-track",
          "-b",
          branch,
          resolvedPath,
          ...(resolvedStartPoint ? [resolvedStartPoint] : []),
        );
      } else {
        args.push(resolvedPath, ...(branch ? [branch] : []));
      }
      try {
        try {
          await execGitWithCheckoutReservation(location, args, checkout, GIT_WORKTREE_ADD_TIMEOUT);
        } finally {
          checkout.release();
        }
      } catch (error) {
        // Creation failed — put the changes back on the source before bailing out.
        if (stashSha) await this.restoreSourceStash(location, stashSha);
        if (ownedBranchPrepared && branch) {
          try {
            await this.deleteBranchWithPruneRetry(location, branch, true);
          } catch (rollbackError) {
            throw new Error(
              msg("experiment.worktree.creationRollbackFailed", {
                detail: errorDetail(error),
                branch,
                rollback: errorDetail(rollbackError),
              }),
              { cause: rollbackError },
            );
          }
        }
        throw error;
      }

      let changesTransferred: boolean | undefined;
      if (stashSha) {
        changesTransferred = await this.applyStashInto(
          buildWorktreeLocation(location, resolvedPath),
          stashSha,
        );
        if (keepChangesInSource) {
          // Copy: restore the source working tree (then drop the stash). This is
          // independent of the worktree apply, so the source keeps its changes
          // even if the worktree apply conflicted.
          await this.restoreSourceStash(location, stashSha);
        } else if (changesTransferred) {
          // Move: drop the stash on success; a conflicting apply keeps it so the
          // work stays recoverable (reported via `changesTransferred: false`).
          await this.dropStashBySha(location, stashSha);
        }
      }

      if (branch && createBranch && !ownedBranchPrepared) {
        // Record the resolved (qualified) start-point so the diff base matches
        // what we actually forked from — e.g. "origin/feature/x", not "feature/x".
        const sourceBranch =
          validatedSourceBranch ?? resolvedStartPoint ?? (await this.getCurrentBranch(location));
        if (sourceBranch && sourceBranch !== branch) {
          if (validatedSourceBranch) {
            try {
              await this.writeWorktreeSourceBranchStrict(location, branch, sourceBranch);
            } catch (metadataError) {
              const rollbackFailures: string[] = [];
              try {
                await execGit(location, ["worktree", "remove", "--force", resolvedPath]);
              } catch (rollbackError) {
                rollbackFailures.push(
                  msg("experiment.worktree.rollbackWorktree", {
                    path: resolvedPath,
                    detail: errorDetail(rollbackError),
                  }),
                );
              }
              try {
                await this.deleteBranchWithPruneRetry(location, branch, true);
              } catch (rollbackError) {
                rollbackFailures.push(
                  msg("experiment.worktree.rollbackBranch", {
                    branch,
                    detail: errorDetail(rollbackError),
                  }),
                );
              }
              if (rollbackFailures.length > 0) {
                throw new Error(
                  msg("experiment.worktree.sourceMetadataRollbackFailed", {
                    detail: errorDetail(metadataError),
                    rollback: rollbackFailures.join("; "),
                  }),
                  { cause: metadataError },
                );
              }
              throw metadataError;
            }
          } else {
            await this.writeWorktreeSourceBranch(location, branch, sourceBranch);
          }
        }
        // `--no-track` covers current git; unset in case an older git still
        // wired the remote-tracking start-point as upstream.
        await writeWorktreeConfig(location, ["branch", "--unset-upstream", branch]).catch(
          () => undefined,
        );
      }

      if (copyIgnoredPatterns?.length) {
        try {
          await copyIgnoredFilesIntoWorktree(location, resolvedPath, copyIgnoredPatterns);
        } catch (err) {
          // Non-fatal: the worktree itself was created successfully.
          console.warn("[supervisor] failed to copy ignored files into worktree:", err);
        }
      }

      return {
        path: resolvedPath,
        ...(changesTransferred !== undefined ? { changesTransferred } : {}),
      };
    } finally {
      checkout.release();
    }
  }

  async removeWorktree(
    location: ProjectLocation,
    path: string,
    force: boolean,
    deleteBranch?: boolean,
    expectedBranch?: string,
    expectedOwnerToken?: string,
  ): Promise<void> {
    const targetPath = normalizeWorktreePath(location, path);
    let branchToDelete: string | undefined;
    let registeredWorktree: GitWorktreeInfo | undefined;
    let listedWorktrees = false;

    try {
      const { worktrees } = await this.listWorktrees(location);
      listedWorktrees = true;
      registeredWorktree = worktrees.find(
        (entry) => normalizeWorktreePath(location, entry.path) === targetPath,
      );
      if (registeredWorktree?.isMain) {
        throw new Error("Cannot remove the main worktree.");
      }
      if (expectedBranch && registeredWorktree && registeredWorktree.branch !== expectedBranch) {
        throw new Error(
          msg("experiment.merge.worktreeBranchMismatch", {
            expected: expectedBranch,
            actual: registeredWorktree.branch,
          }),
        );
      }
      if (expectedOwnerToken && registeredWorktree) {
        if (!expectedBranch) {
          throw new Error(msg("experiment.worktree.expectedOwnerNeedsBranch"));
        }
        await this.assertWorktreeOwner(location, expectedBranch, expectedOwnerToken);
      }
      if (deleteBranch) {
        branchToDelete = registeredWorktree?.branch;
        if (branchToDelete === "detached") branchToDelete = undefined;
      }
    } catch (error) {
      if (deleteBranch && !expectedBranch && !expectedOwnerToken) {
        console.error("[supervisor] failed to identify branch for worktree removal:", error);
      } else {
        throw error;
      }
    }

    if (force && listedWorktrees && !registeredWorktree) {
      await execGit(location, ["worktree", "prune"]);
      return;
    }

    const removeArgs = ["worktree", "remove", ...(force ? ["--force", "--force"] : []), path];
    try {
      await execGit(location, removeArgs, { timeout: GIT_WORKTREE_REMOVE_TIMEOUT });
      if (branchToDelete) {
        await this.deleteBranchAfterWorktreeRemoval(
          location,
          branchToDelete,
          force,
          expectedOwnerToken,
        );
      }
    } catch (error) {
      if (!force || registeredWorktree?.isMain) {
        throw error;
      }
      // `git worktree remove` refuses husks left by an interrupted removal
      // (directory present, `.git` link gone), and `git worktree prune` skips
      // entries whose directory still exists — delete the directory ourselves
      // so the prune below can drop the registration. Only for paths git
      // actually listed as worktrees; never rm an arbitrary caller path.
      if (registeredWorktree) {
        if (!(await this.removeWorktreeRegistration(location, registeredWorktree))) throw error;
      } else {
        await execGit(location, ["worktree", "prune"]);
        const { worktrees } = await this.listWorktrees(location);
        if (
          worktrees.some(
            (worktree) => normalizeWorktreePath(location, worktree.path) === targetPath,
          )
        ) {
          throw error;
        }
      }
      if (branchToDelete) {
        await this.deleteBranchAfterWorktreeRemoval(
          location,
          branchToDelete,
          force,
          expectedOwnerToken,
        );
      }
    }
  }

  private async deleteBranchAfterWorktreeRemoval(
    location: ProjectLocation,
    branch: string,
    force: boolean,
    expectedOwnerToken: string | undefined,
  ): Promise<void> {
    const operation = this.deleteBranch(location, branch, force, expectedOwnerToken);
    if (expectedOwnerToken) {
      await operation;
      return;
    }
    await operation.catch((error) => {
      console.warn(`[git] failed to delete branch ${branch} after worktree removal:`, error);
    });
  }

  async deleteRemoteBranch(
    location: ProjectLocation,
    remote: string,
    branch: string,
  ): Promise<void> {
    await execGit(location, ["push", remote, "--delete", branch], { timeout: GIT_NETWORK_TIMEOUT });
    await execGit(location, ["update-ref", "-d", `refs/remotes/${remote}/${branch}`]).catch(
      (error) => {
        console.warn(`[git] failed to delete local ref refs/remotes/${remote}/${branch}:`, error);
      },
    );
  }

  async deleteBranch(
    location: ProjectLocation,
    branch: string,
    force: boolean,
    expectedOwnerToken?: string,
  ): Promise<void> {
    if (expectedOwnerToken) {
      await this.assertWorktreeOwner(location, branch, expectedOwnerToken);
      if (!(await this.branchExists(location, branch))) {
        await this.clearWorktreeBranchMetadata(location, branch);
        return;
      }
    }
    // The caller decides whether a force delete is safe (e.g. the PR is merged).
    // We intentionally don't second-guess that here: a soft delete simply
    // surfaces git's "not fully merged" error so the UI can offer a force option.
    await this.deleteBranchWithPruneRetry(location, branch, force);
  }

  async switchBranch(
    location: ProjectLocation,
    branch: string,
    createNew: boolean,
  ): Promise<GitSwitchBranchResult> {
    const args = ["switch"];
    if (createNew) args.push("-c", branch);
    else args.push(branch);
    await execGit(location, args);

    const statusOutput = await execGit(location, ["status", "--porcelain=v2", "-b"], {
      timeout: GIT_STATUS_TIMEOUT,
    });
    const parsed = parseStatusPorcelainV2(statusOutput);
    return {
      branch,
      created: createNew,
      tracking: parsed.tracking,
      ahead: parsed.ahead,
      behind: parsed.behind,
    };
  }

  async getWorktreeSourceBranch(
    location: ProjectLocation,
    branch: string,
    sourceBranchOverride?: string,
  ): Promise<GitGetWorktreeSourceBranchResult> {
    const sourceBranch =
      sourceBranchOverride && sourceBranchOverride !== branch
        ? sourceBranchOverride
        : await this.readWorktreeSourceBranch(location, branch);
    let commitsAhead = 0;
    let sourceAhead = 0;
    if (sourceBranch) {
      try {
        const sourceRef = await this.resolveSourceRef(location, sourceBranch);
        const output = await execGit(location, [
          "rev-list",
          "--left-right",
          "--count",
          `${sourceRef}...${branch}`,
        ]);
        const parts = output.trim().split(/\s+/);
        sourceAhead = parseInt(parts[0]!, 10) || 0;
        commitsAhead = parseInt(parts[1]!, 10) || 0;
      } catch {
        // branches may not share history
      }
    }
    return { sourceBranch, commitsAhead, sourceAhead };
  }

  async getWorktreeSourceBranchesBatch(
    location: ProjectLocation,
    branches: readonly string[],
    concurrency = 4,
  ): Promise<Record<string, GitGetWorktreeSourceBranchResult>> {
    const uniqueBranches = [...new Set(branches.filter(Boolean))];
    if (uniqueBranches.length === 0) return {};

    // Read all configured `branch.<name>.poracodeSource` entries in one git call.
    const configuredSources = new Map<string, string>();
    try {
      const configOutput = await execGit(
        location,
        ["config", "--get-regexp", "^branch\\..*\\.poracodesource$"],
        { acceptedExitCodes: [1] },
      );
      for (const line of configOutput.split(/\r?\n/u)) {
        const spaceIndex = line.indexOf(" ");
        if (spaceIndex <= 0) continue;
        const key = line.slice(0, spaceIndex);
        const value = line.slice(spaceIndex + 1).trim();
        if (!value) continue;
        const match = /^branch\.(.+)\.poracodesource$/i.exec(key);
        if (match?.[1]) configuredSources.set(match[1], value);
      }
    } catch {
      // Fall back to per-branch inference below.
    }

    const sourceRefCache = new Map<string, Promise<string>>();
    const resolveCachedSourceRef = (sourceBranch: string): Promise<string> => {
      let cached = sourceRefCache.get(sourceBranch);
      if (!cached) {
        cached = this.resolveSourceRef(location, sourceBranch);
        sourceRefCache.set(sourceBranch, cached);
      }
      return cached;
    };

    const entries = await mapWithConcurrency(uniqueBranches, concurrency, async (branch) => {
      const sourceBranch =
        configuredSources.get(branch) ?? (await this.inferWorktreeSourceBranch(location, branch));
      let commitsAhead = 0;
      let sourceAhead = 0;
      if (sourceBranch) {
        try {
          const sourceRef = await resolveCachedSourceRef(sourceBranch);
          const output = await execGit(location, [
            "rev-list",
            "--left-right",
            "--count",
            `${sourceRef}...${branch}`,
          ]);
          const parts = output.trim().split(/\s+/);
          sourceAhead = parseInt(parts[0]!, 10) || 0;
          commitsAhead = parseInt(parts[1]!, 10) || 0;
        } catch {
          // branches may not share history
        }
      }
      return [branch, { sourceBranch, commitsAhead, sourceAhead }] as const;
    });

    return Object.fromEntries(entries);
  }

  async getWorktreeOwner(
    location: ProjectLocation,
    branch: string,
  ): Promise<GitGetWorktreeOwnerResult> {
    return { ownerToken: await this.readWorktreeOwner(location, branch) };
  }

  /**
   * Resolve a worktree start-point into a ref `git worktree add` can fork from.
   * A bare remote-tracking branch name (e.g. "feature/x" when only
   * `origin/feature/x` exists) is not a valid object on its own, so we qualify
   * it with its remote. Local branches, tags, SHAs and already-qualified remote
   * refs resolve directly and pass through unchanged. When the name lives on
   * several remotes we prefer `origin` (matching this module's origin-centric
   * defaults — fetch/resolveFetchedSourceRef); a genuinely origin-less clash
   * stays ambiguous, so we leave it for git to report rather than guessing.
   */
  private async resolveStartPointRef(
    location: ProjectLocation,
    startPoint: string,
  ): Promise<string> {
    if (await this.refResolves(location, startPoint)) return startPoint;

    let remotesRaw: string;
    try {
      remotesRaw = await execGit(location, ["remote"], { timeout: GIT_STATUS_TIMEOUT });
    } catch {
      return startPoint;
    }
    const remotes = remotesRaw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const matchingRemotes: string[] = [];
    for (const remote of remotes) {
      if (await this.refResolves(location, `refs/remotes/${remote}/${startPoint}`)) {
        matchingRemotes.push(remote);
      }
    }
    if (matchingRemotes.length === 1) return `${matchingRemotes[0]}/${startPoint}`;
    if (matchingRemotes.includes("origin")) return `origin/${startPoint}`;
    return startPoint;
  }

  /** True when `ref` resolves to an object in this repository. */
  private async refResolves(location: ProjectLocation, ref: string): Promise<boolean> {
    try {
      await execGit(location, ["rev-parse", "--verify", "--quiet", ref]);
      return true;
    } catch {
      return false;
    }
  }

  async resolveFetchedSourceRef(location: ProjectLocation, sourceBranch: string): Promise<string> {
    await this.fetch(location, "origin", true);
    return this.resolveSourceRef(location, sourceBranch);
  }

  /**
   * Resolve against already-fetched refs for passive status reads. Periodic
   * project fetches keep these refs current; a status query must not start its
   * own network operation for every historical worktree.
   */
  private async resolveSourceRef(location: ProjectLocation, sourceBranch: string): Promise<string> {
    if (sourceBranch.startsWith("origin/")) return sourceBranch;

    const remoteRef = `origin/${sourceBranch}`;
    try {
      await execGit(location, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remoteRef}`]);
      return remoteRef;
    } catch {
      return sourceBranch;
    }
  }

  async writeWorktreeSourceBranch(
    location: ProjectLocation,
    branch: string,
    sourceBranch: string,
  ): Promise<void> {
    await this.writeWorktreeSourceBranchStrict(location, branch, sourceBranch).catch((error) => {
      console.warn(`[git] failed to write poracodeSource config for branch ${branch}:`, error);
    });
  }

  private async writeWorktreeSourceBranchStrict(
    location: ProjectLocation,
    branch: string,
    sourceBranch: string,
  ): Promise<void> {
    await writeWorktreeConfig(location, [
      "config",
      `branch.${branch}.poracodeSource`,
      sourceBranch,
    ]);
  }

  private async writeWorktreeOwnerStrict(
    location: ProjectLocation,
    branch: string,
    ownerToken: string,
  ): Promise<void> {
    await writeWorktreeConfig(location, ["config", `branch.${branch}.poracodeOwner`, ownerToken]);
  }

  private async prepareOwnedBranch(
    location: ProjectLocation,
    branch: string,
    startPoint: string,
    sourceBranch: string,
    ownerToken: string,
  ): Promise<void> {
    const branchRef = `refs/heads/${branch}`;
    const zeroOid = "0".repeat(startPoint.length);
    await execGit(location, [
      "update-ref",
      "--create-reflog",
      "-m",
      `${WORKTREE_OWNER_REFLOG_PREFIX}${ownerToken}`,
      branchRef,
      startPoint,
      zeroOid,
    ]);
    try {
      await this.writeWorktreeOwnerStrict(location, branch, ownerToken);
      await this.writeWorktreeSourceBranchStrict(location, branch, sourceBranch);
    } catch (metadataError) {
      try {
        await this.deleteBranchWithPruneRetry(location, branch, true);
      } catch (rollbackError) {
        throw new Error(
          msg("experiment.worktree.metadataRollbackFailed", {
            detail: errorDetail(metadataError),
            branch,
            rollback: errorDetail(rollbackError),
          }),
          { cause: rollbackError },
        );
      }
      throw metadataError;
    }
  }

  private async validateFrozenSourceBranch(
    location: ProjectLocation,
    sourceBranch: string,
    startPoint: string | undefined,
  ): Promise<string> {
    if (!startPoint || !fullCommitOidSchema.safeParse(startPoint).success) {
      throw new Error(msg("experiment.worktree.frozenSourceNeedsCommit"));
    }
    if (!(await this.branchExists(location, sourceBranch))) {
      throw new Error(msg("experiment.worktree.frozenSourceNotLocal", { branch: sourceBranch }));
    }
    const [sourceCommit, startCommit] = await Promise.all([
      execGit(location, ["rev-parse", "--verify", `refs/heads/${sourceBranch}^{commit}`]),
      execGit(location, ["rev-parse", "--verify", `${startPoint}^{commit}`]),
    ]);
    if (sourceCommit.trim() !== startCommit.trim()) {
      throw new Error(msg("experiment.worktree.sourceMoved", { branch: sourceBranch }));
    }
    return sourceBranch;
  }

  /** Re-point linked worktrees after the main repo (or a worktree) moved on disk. */
  async repairWorktrees(location: ProjectLocation): Promise<number> {
    await execGit(location, ["worktree", "repair"]);
    const { worktrees } = await this.listWorktrees(location);
    return worktrees.filter((worktree) => !worktree.isMain).length;
  }

  /**
   * Remove orphaned Poracode-managed worktrees (registered but not in the
   * active set). A worktree counts as managed only when it lives under one of
   * `managedRoots` — the resolved global root, the project-relative root, and the
   * legacy default. Per-project *custom* bases are intentionally excluded so we
   * never auto-delete a user-chosen directory.
   */
  async pruneWorktrees(
    location: ProjectLocation,
    activeWorktreePaths: string[],
    managedRoots?: string[],
  ): Promise<void> {
    await execGit(location, ["worktree", "prune"]);
    const { worktrees } = await this.listWorktrees(location);
    const roots = (
      managedRoots && managedRoots.length > 0
        ? managedRoots
        : [await resolveBuiltInWorktreeRoot(location)]
    ).map((root) => trimTrailingSeparators(normalize(root).toLowerCase()));

    for (const worktree of worktrees) {
      if (worktree.isMain) continue;
      const normalizedPath = normalize(worktree.path).toLowerCase();
      const isManaged = roots.some((root) => isPathUnderRoot(normalizedPath, root));
      const isActive = activeWorktreePaths.some(
        (path) => normalize(path).toLowerCase() === normalizedPath,
      );
      if (isManaged && !isActive) {
        await this.removeWorktree(location, worktree.path, true).catch((error) => {
          console.warn(`[git] failed to remove stale worktree ${worktree.path}:`, error);
        });
      }
    }
  }

  private async deleteBranchWithPruneRetry(
    location: ProjectLocation,
    branch: string,
    force: boolean,
  ): Promise<void> {
    const args = ["branch", force ? "-D" : "-d", branch];
    try {
      await execGit(location, args);
    } catch (error) {
      if (!this.shouldRetryBranchDeleteAfterPrune(error)) {
        throw error;
      }
      await execGit(location, ["worktree", "prune"]).catch((pruneErr) => {
        console.warn("[git] worktree prune before branch delete retry failed:", pruneErr);
      });
      await execGit(location, args);
    }
  }

  private shouldRetryBranchDeleteAfterPrune(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /used by worktree|checked out at|is already checked out|worktree/i.test(message);
  }

  private async readWorktreeSourceBranch(
    location: ProjectLocation,
    branch: string,
  ): Promise<string | null> {
    try {
      const result = await execGit(location, [
        "config",
        "--get",
        `branch.${branch}.poracodeSource`,
      ]);
      const sourceBranch = result.trim() || null;
      if (sourceBranch) {
        return sourceBranch;
      }
    } catch {
      // no explicit source branch configured
    }
    return this.inferWorktreeSourceBranch(location, branch);
  }

  private async readWorktreeOwner(
    location: ProjectLocation,
    branch: string,
  ): Promise<string | null> {
    if (!isValidGitBranchName(branch)) return null;
    const configuredOwner = await execGit(
      location,
      ["config", "--get", `branch.${branch}.poracodeOwner`],
      { acceptedExitCodes: [1] },
    );
    if (configuredOwner.trim()) return configuredOwner.trim();
    if (!(await this.branchExists(location, branch))) return null;

    const reflog = await execGit(location, ["reflog", "show", branch, "--format=%gs"]);
    const ownerEntry = reflog
      .split(/\r?\n/u)
      .find((line) => line.startsWith(WORKTREE_OWNER_REFLOG_PREFIX));
    return ownerEntry?.slice(WORKTREE_OWNER_REFLOG_PREFIX.length).trim() || null;
  }

  private async assertWorktreeOwner(
    location: ProjectLocation,
    branch: string,
    expectedOwnerToken: string,
  ): Promise<void> {
    const ownerToken = await this.readWorktreeOwner(location, branch);
    if (ownerToken !== expectedOwnerToken) {
      throw new Error(
        msg("experiment.worktree.ownerMismatch", {
          expected: expectedOwnerToken,
          actual: ownerToken ?? msg("experiment.worktree.noOwner"),
        }),
      );
    }
  }

  private async branchExists(location: ProjectLocation, branch: string): Promise<boolean> {
    if (!isValidGitBranchName(branch)) return false;
    const output = await execGit(
      location,
      ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
      {
        acceptedExitCodes: [1],
      },
    );
    return output.trim().length > 0;
  }

  private async clearWorktreeBranchMetadata(
    location: ProjectLocation,
    branch: string,
  ): Promise<void> {
    await writeWorktreeConfig(location, ["config", "--remove-section", `branch.${branch}`], {
      acceptedExitCodes: [5],
    });
  }

  private async inferWorktreeSourceBranch(
    location: ProjectLocation,
    branch: string,
  ): Promise<string | null> {
    try {
      const { worktrees } = await this.listWorktrees(location);
      const mainWorktreeBranch = worktrees.find((worktree) => worktree.isMain)?.branch || null;
      if (mainWorktreeBranch && mainWorktreeBranch !== branch) {
        await execGit(location, ["merge-base", mainWorktreeBranch, branch]);
        await this.writeWorktreeSourceBranch(location, branch, mainWorktreeBranch);
        return mainWorktreeBranch;
      }
    } catch {
      // worktree inference failed
    }

    try {
      const reflog = await execGit(location, ["reflog", "show", branch, "--format=%gs"]);
      const creationLine = reflog
        .split("\n")
        .find((line) => line.startsWith("branch: Created from"));
      if (creationLine) {
        const source = creationLine
          .replace("branch: Created from refs/heads/", "")
          .replace("branch: Created from ", "")
          .trim();
        if (source && source !== "HEAD" && source !== branch && !/^[0-9a-f]+$/i.test(source)) {
          await execGit(location, ["rev-parse", "--verify", `refs/heads/${source}`]);
          return source;
        }
      }
    } catch {
      // reflog unavailable
    }

    try {
      const ref = await execGit(location, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
      const defaultBranch = ref.trim().replace(/^refs\/remotes\/origin\//, "");
      if (defaultBranch && defaultBranch !== branch) {
        await execGit(location, ["merge-base", defaultBranch, branch]);
        return defaultBranch;
      }
    } catch {
      // remote HEAD not configured
    }

    return null;
  }

  private async getCurrentBranch(location: ProjectLocation): Promise<string | null> {
    try {
      const result = await execGit(location, ["branch", "--show-current"]);
      return result.trim() || null;
    } catch {
      return null;
    }
  }

  private async hasUncommittedChanges(location: ProjectLocation): Promise<boolean> {
    const status = await execGit(location, ["status", "--porcelain"], {
      timeout: GIT_STATUS_TIMEOUT,
    });
    return status.trim().length > 0;
  }

  /** Resolve the SHA of the topmost stash entry, or null when the list is empty. */
  private async topStashSha(location: ProjectLocation): Promise<string | null> {
    try {
      const out = await execGit(location, ["rev-parse", "--verify", "--quiet", "stash@{0}"]);
      return out.trim() || null;
    } catch {
      return null;
    }
  }

  /**
   * Stash the working tree (including untracked files) and return the concrete
   * stash commit SHA so callers can pin operations to it instead of `stash@{0}`
   * (which a concurrent stash in another worktree could shadow).
   *
   * Returns undefined when the push saved nothing — `git status` can report a
   * dirty tree that `git stash push` ignores (e.g. a dirty submodule). We detect
   * that by comparing the top-of-stack SHA before and after the push; without
   * this guard, pinning `stash@{0}` would latch onto an unrelated pre-existing
   * user stash and later drop it, destroying work the operation never touched.
   */
  private async pushTransferStash(
    location: ProjectLocation,
    message: string,
  ): Promise<string | undefined> {
    const before = await this.topStashSha(location);
    await execGit(location, ["stash", "push", "-u", "-m", message]);
    const after = await this.topStashSha(location);
    if (!after || after === before) return undefined;
    return after;
  }

  /** Apply a specific stash commit into a checkout. Returns whether it applied cleanly. */
  private async applyStashInto(location: ProjectLocation, stashSha: string): Promise<boolean> {
    try {
      await execGit(location, ["stash", "apply", "--index", stashSha], {
        timeout: GIT_HOOK_TIMEOUT,
      });
      return true;
    } catch (err) {
      console.warn("[supervisor] failed to apply transferred changes:", err);
      return false;
    }
  }

  /**
   * Re-apply the transfer stash into the source checkout and drop it. The drop
   * only runs if the apply succeeded, so a failed restore never discards the
   * user's only copy of the changes.
   */
  private async restoreSourceStash(location: ProjectLocation, stashSha: string): Promise<void> {
    const restored = await this.applyStashInto(location, stashSha);
    if (restored) await this.dropStashBySha(location, stashSha);
  }

  /** Drop the stash entry whose commit matches {@link stashSha}, resolved by SHA. */
  private async dropStashBySha(location: ProjectLocation, stashSha: string): Promise<void> {
    try {
      const list = await execGit(location, ["stash", "list", "--format=%H %gd"]);
      // Each line is "<full-sha> stash@{N}"; both fields are space-free.
      for (const line of list.split("\n")) {
        const [hash, ref] = line.trim().split(" ");
        if (hash === stashSha && ref) {
          await execGit(location, ["stash", "drop", ref]);
          return;
        }
      }
    } catch (err) {
      console.warn("[supervisor] failed to drop transfer stash:", err);
    }
  }
}
