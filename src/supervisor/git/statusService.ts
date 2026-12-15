import { readFile, stat } from "node:fs/promises";
import { join, posix } from "node:path";
import {
  type GitDiffBatchResult,
  type GitDiffResult,
  type GitFileChange,
  type GitFileContentResult,
  type GitRemoteInfo,
  type GitStatusDetail,
  type GitStatusResult,
  type ProjectLocation,
} from "@/shared/contracts";
import { getProjectFsPath, joinProjectPosixPath, toWslUncPath } from "@/shared/wsl";
import type { WslBridgeClient } from "../wsl/bridge/client";
import { ForgeRuntime } from "../forges/runtime";
import { resolveGitRemoteInfo } from "./remoteIdentity";
import { normalizeProjectRelativePath, resolveContainedProjectEntryPath } from "../projectPaths";
import {
  execGit,
  execGitBatchWslBridge,
  GIT_DIFF_TIMEOUT,
  GIT_STATUS_TIMEOUT,
  getLocationIdentity,
  toForwardSlash,
} from "./exec";
import {
  admitGitProcess,
  gitProcessAdmissionUsage,
  isGitProcessAdmissionError,
} from "./gitProcessAdmission";
import { isNativeGitHelperActive, queryNativeGitStatusBatch } from "./gitNativeHelperClient";
import type { NativeGitStatusEntry } from "./gitNativeHelperProtocol";
import { writeWorktreeConfig } from "./worktreeService";
import { buildWorktreeLocation } from "@/shared/worktree";
import {
  applyNumstatCounts,
  buildGitStatusResultFromOutputs,
  buildGitStatusSummaryFromOutput,
  expandUntrackedEntries,
  LS_FILES_UNTRACKED_ARGS,
  nonRepoSummaryStatus,
  numstatFromBatchResult,
  parseDiffNumstat,
  parseRemoteInfo,
  isInheritedStartPointUpstream,
  parseStatusPorcelainV2,
  sumChangeTotals,
  type ParsedPorcelainStatus,
} from "./statusParsing";

interface UntrackedStatsCacheEntry {
  signature: string;
  insertions: number;
}

const BINARY_SCAN_BYTES = 8000;
const MAX_MERGE_MESSAGE_BYTES = 64 * 1024;

function stripCommitMessageComments(message: string): string {
  return message.replace(/^\s*#.*$\n?/gm, "").trim();
}

function isProbablyBinary(buffer: Buffer): boolean {
  const scanLength = Math.min(buffer.length, BINARY_SCAN_BYTES);
  if (scanLength === 0) {
    return false;
  }

  let suspiciousBytes = 0;
  for (let i = 0; i < scanLength; i++) {
    const byte = buffer[i]!;
    if (byte === 0) {
      return true;
    }
    if (byte < 7 || (byte > 13 && byte < 32)) {
      suspiciousBytes++;
    }
  }

  return suspiciousBytes / scanLength > 0.3;
}

function countTextLines(buffer: Buffer): number {
  if (buffer.length === 0) {
    return 0;
  }

  const content = buffer.toString("utf-8");
  return content.endsWith("\n") ? content.split("\n").length - 1 : content.split("\n").length;
}

export class GitStatusService {
  private readonly untrackedStatsCache = new Map<string, UntrackedStatsCacheEntry>();
  private readonly statusInFlight = new Map<string, Promise<GitStatusResult>>();
  private readonly statusSummaryInFlight = new Map<string, Promise<GitStatusResult>>();
  private wslClient: WslBridgeClient | undefined;
  private readonly remoteIdentityRuntime = new ForgeRuntime(() => this.wslClient);

  setWslClient(client: WslBridgeClient | undefined): void {
    this.wslClient = client;
    this.invalidateStatus();
  }

  /** Resolves SSH host aliases (for example `github.com-work`) to the canonical host. */
  resolveRemoteInfo(
    location: ProjectLocation,
    info: GitRemoteInfo | null,
  ): Promise<GitRemoteInfo | null> {
    return resolveGitRemoteInfo(location, info, this.remoteIdentityRuntime);
  }

  invalidateStatus(location?: ProjectLocation): void {
    if (!location) {
      this.statusInFlight.clear();
      this.statusSummaryInFlight.clear();
      return;
    }
    const key = getLocationIdentity(location);
    this.statusInFlight.delete(key);
    this.statusSummaryInFlight.delete(key);
  }

  async getStatus(location: ProjectLocation): Promise<GitStatusResult> {
    const key = getLocationIdentity(location);
    let pending = this.statusInFlight.get(key);
    if (!pending) {
      pending = this.computeStatus(location).finally(() => {
        if (this.statusInFlight.get(key) === pending) {
          this.statusInFlight.delete(key);
        }
      });
      this.statusInFlight.set(key, pending);
    }
    return structuredClone(await pending);
  }

  private async computeStatus(location: ProjectLocation): Promise<GitStatusResult> {
    if (location.kind === "wsl") {
      return this.getStatusBatchedWsl(location);
    }

    const nativeStatus = await this.tryNativeStatusSingle(location, "full");
    if (nativeStatus) {
      return nativeStatus;
    }

    try {
      await execGit(location, ["rev-parse", "--is-inside-work-tree"], {
        timeout: GIT_STATUS_TIMEOUT,
      });
    } catch (error) {
      if (isGitProcessAdmissionError(error)) throw error;
      return {
        isRepo: false,
        branch: "",
        tracking: "",
        hasRemote: false,
        remoteInfo: null,
        ahead: 0,
        behind: 0,
        staged: [],
        unstaged: [],
        totalInsertions: 0,
        totalDeletions: 0,
      };
    }

    const [statusOutput, remoteOutput, stagedNumstat, unstagedNumstat] = await Promise.all([
      execGit(location, ["status", "--porcelain=v2", "-b"], { timeout: GIT_STATUS_TIMEOUT }),
      execGit(location, ["remote", "-v"], { timeout: GIT_STATUS_TIMEOUT }).catch((error) => {
        if (isGitProcessAdmissionError(error)) throw error;
        console.warn("[git] 'remote -v' failed:", error);
        return "";
      }),
      // `null` on failure, NOT "" — an empty numstat is a real answer ("no file
      // has a diff") that `applyNumstatCounts` prunes against.
      execGit(location, ["diff", "--cached", "--numstat"], { timeout: GIT_STATUS_TIMEOUT }).catch(
        (error) => {
          if (isGitProcessAdmissionError(error)) throw error;
          console.warn("[git] 'diff --cached --numstat' failed:", error);
          return null;
        },
      ),
      execGit(location, ["diff", "--numstat"], { timeout: GIT_STATUS_TIMEOUT }).catch((error) => {
        if (isGitProcessAdmissionError(error)) throw error;
        console.warn("[git] 'diff --numstat' failed:", error);
        return null;
      }),
    ]);

    const parsed = parseStatusPorcelainV2(statusOutput);
    await this.clearInheritedStartPointUpstream(location, parsed);
    const { hasRemote, remoteInfo } = parseRemoteInfo(remoteOutput);
    applyNumstatCounts(parsed, stagedNumstat, unstagedNumstat);

    await this.replaceUntrackedEntries(location, parsed);

    const { totalInsertions, totalDeletions } = sumChangeTotals(parsed);

    const base: GitStatusResult = {
      isRepo: true,
      branch: parsed.branch,
      ...(parsed.headSha ? { headSha: parsed.headSha } : {}),
      tracking: parsed.tracking,
      hasRemote,
      remoteInfo: await resolveGitRemoteInfo(location, remoteInfo, this.remoteIdentityRuntime),
      ahead: parsed.ahead,
      behind: parsed.behind,
      staged: parsed.staged,
      unstaged: parsed.unstaged,
      totalInsertions,
      totalDeletions,
    };
    return this.applyParsedMergeState(location, parsed, base);
  }

  async getStatusSummary(location: ProjectLocation): Promise<GitStatusResult> {
    const key = getLocationIdentity(location);
    let pending = this.statusSummaryInFlight.get(key);
    if (!pending) {
      pending = this.computeStatusSummary(location).finally(() => {
        if (this.statusSummaryInFlight.get(key) === pending) {
          this.statusSummaryInFlight.delete(key);
        }
      });
      this.statusSummaryInFlight.set(key, pending);
    }
    return structuredClone(await pending);
  }

  private async computeStatusSummary(location: ProjectLocation): Promise<GitStatusResult> {
    if (location.kind === "wsl") {
      const results = await execGitBatchWslBridge(
        location,
        [
          { cwd: location.linuxPath, args: ["status", "--porcelain=v2", "-b"] },
          { cwd: location.linuxPath, args: LS_FILES_UNTRACKED_ARGS },
        ],
        GIT_STATUS_TIMEOUT,
      );
      const result = results[0];
      const untracked = results[1];
      if (!result?.ok) return nonRepoSummaryStatus();
      const summary = buildGitStatusSummaryFromOutput(
        result.stdout,
        untracked?.ok ? untracked.stdout : "",
      );
      await this.clearInheritedStartPointUpstream(location, summary);
      return summary;
    }

    const nativeSummary = await this.tryNativeStatusSingle(location, "summary");
    if (nativeSummary) {
      return nativeSummary;
    }

    try {
      const [statusOutput, untrackedOutput] = await Promise.all([
        execGit(location, ["status", "--porcelain=v2", "-b"], { timeout: GIT_STATUS_TIMEOUT }),
        execGit(location, LS_FILES_UNTRACKED_ARGS, { timeout: GIT_STATUS_TIMEOUT }).catch(
          (error) => {
            if (isGitProcessAdmissionError(error)) throw error;
            console.warn("[git] ls-files untracked failed:", error);
            return "";
          },
        ),
      ]);
      const summary = buildGitStatusSummaryFromOutput(statusOutput, untrackedOutput);
      await this.clearInheritedStartPointUpstream(location, summary);
      return summary;
    } catch (error) {
      if (isGitProcessAdmissionError(error)) throw error;
      console.warn("[git] status summary failed, treating as non-repo:", error);
      return nonRepoSummaryStatus();
    }
  }

  /**
   * Apply untracked-file stats and conflict-file enrichment to a status result
   * built from raw outputs. Exposed for the snapshot orchestrator that bypasses
   * the per-method git calls in favor of one batched WSL spawn.
   */
  async enrichStatus(location: ProjectLocation, base: GitStatusResult): Promise<GitStatusResult> {
    return this.enrichStatusInternal(location, base);
  }

  /**
   * Re-parse the porcelain status output to recover `mergeInProgress` and
   * `conflictFiles` after `buildGitStatusResultFromOutputs` / `enrichStatus`,
   * which both drop those fields. Without this, the project snapshot path
   * (used on app refresh) reports no merge in progress even when the working
   * tree has unmerged paths.
   */
  async applyMergeState(
    location: ProjectLocation,
    statusOutput: string,
    base: GitStatusResult,
  ): Promise<GitStatusResult> {
    if (!base.isRepo) return base;
    return this.applyParsedMergeState(location, parseStatusPorcelainV2(statusOutput), base);
  }

  private async clearInheritedStartPointUpstream(
    location: ProjectLocation,
    status: { branch: string; tracking: string; ahead: number; behind: number },
  ): Promise<void> {
    if (!status.branch || !status.tracking) return;
    const slash = status.tracking.indexOf("/");
    if (slash <= 0 || status.tracking.slice(slash + 1) === status.branch) return;
    let poracodeSource: string | null = null;
    try {
      const result = await execGit(location, [
        "config",
        "--get",
        `branch.${status.branch}.poracodeSource`,
      ]);
      poracodeSource = result.trim() || null;
    } catch (error) {
      if (isGitProcessAdmissionError(error)) throw error;
      return;
    }
    if (
      !isInheritedStartPointUpstream({
        branch: status.branch,
        tracking: status.tracking,
        poracodeSource,
      })
    ) {
      return;
    }
    try {
      await writeWorktreeConfig(location, ["branch", "--unset-upstream", status.branch]);
    } catch (error) {
      if (isGitProcessAdmissionError(error)) throw error;
      console.warn("[git] failed to unset inherited worktree upstream:", error);
      return;
    }
    status.tracking = "";
    status.ahead = 0;
    status.behind = 0;
  }

  private async applyParsedMergeState(
    location: ProjectLocation,
    parsed: ParsedPorcelainStatus,
    base: GitStatusResult,
  ): Promise<GitStatusResult> {
    if (!parsed.mergeInProgress) return base;
    const [conflictFileChanges, mergeMessage] = await Promise.all([
      this.buildConflictFileChanges(location, parsed.conflictFiles),
      this.getMergeMessage(location),
    ]);
    return {
      ...base,
      mergeInProgress: true,
      conflictFiles: conflictFileChanges,
      ...(mergeMessage ? { mergeMessage } : {}),
    };
  }

  private async getMergeMessage(location: ProjectLocation): Promise<string | undefined> {
    try {
      const mergeMessagePath = (
        await execGit(location, ["rev-parse", "--path-format=absolute", "--git-path", "MERGE_MSG"])
      ).trim();
      if (!mergeMessagePath) return undefined;

      const raw =
        location.kind === "wsl"
          ? await this.readMergeMessageWsl(location, mergeMessagePath)
          : await readFile(mergeMessagePath, "utf8");
      const message = stripCommitMessageComments(raw);
      return message || undefined;
    } catch (error) {
      if (isGitProcessAdmissionError(error)) throw error;
      return undefined;
    }
  }

  private async readMergeMessageWsl(
    location: ProjectLocation & { kind: "wsl" },
    mergeMessagePath: string,
  ): Promise<string> {
    if (!this.wslClient) throw new Error("WSL bridge unavailable");
    const result = await this.wslClient.readFile(
      { ...location, linuxPath: posix.dirname(mergeMessagePath) },
      mergeMessagePath,
      { maxBytes: MAX_MERGE_MESSAGE_BYTES },
    );
    if (result.tooLarge) return "";
    return Buffer.from(result.contentBase64, "base64").toString("utf8");
  }

  private async getStatusBatchedWsl(
    location: ProjectLocation & { kind: "wsl" },
  ): Promise<GitStatusResult> {
    const cwd = location.linuxPath;
    const results = await execGitBatchWslBridge(
      location,
      [
        { cwd, args: ["rev-parse", "--is-inside-work-tree"] },
        { cwd, args: ["status", "--porcelain=v2", "-b"] },
        { cwd, args: ["remote", "-v"] },
        { cwd, args: ["diff", "--cached", "--numstat"] },
        { cwd, args: ["diff", "--numstat"] },
      ],
      GIT_STATUS_TIMEOUT,
    );
    const isRepo = results[0]!.ok;
    const base = buildGitStatusResultFromOutputs({
      isRepo,
      statusOutput: results[1]!.stdout,
      remoteOutput: results[2]!.stdout,
      stagedNumstat: numstatFromBatchResult(results[3]),
      unstagedNumstat: numstatFromBatchResult(results[4]),
    });
    if (!isRepo) return base;
    const enriched = await this.enrichStatusInternal(location, base);
    return this.applyMergeState(location, results[1]!.stdout, enriched);
  }

  /**
   * Run `rev-parse + status + remote + diff --cached + diff` for each of N
   * worktree paths through the in-distro bridge.
   */
  async getWorktreeStatusBatchWsl(
    location: ProjectLocation & { kind: "wsl" },
    worktreePaths: string[],
  ): Promise<Record<string, GitStatusResult>> {
    if (worktreePaths.length === 0) return {};

    const PER_WORKTREE_CMDS = 5;
    const bridgeCommands: { cwd: string; args: string[] }[] = [];
    for (const cwd of worktreePaths) {
      bridgeCommands.push(
        { cwd, args: ["rev-parse", "--is-inside-work-tree"] },
        { cwd, args: ["status", "--porcelain=v2", "-b"] },
        { cwd, args: ["remote", "-v"] },
        { cwd, args: ["diff", "--cached", "--numstat"] },
        { cwd, args: ["diff", "--numstat"] },
      );
    }
    const results = await execGitBatchWslBridge(location, bridgeCommands, GIT_STATUS_TIMEOUT);

    const out: Record<string, GitStatusResult> = {};
    await Promise.all(
      worktreePaths.map(async (path, i) => {
        const off = i * PER_WORKTREE_CMDS;
        const isRepo = results[off]!.ok;
        const statusOutput = results[off + 1]!.stdout;
        const base = buildGitStatusResultFromOutputs({
          isRepo,
          statusOutput,
          remoteOutput: results[off + 2]!.stdout,
          stagedNumstat: numstatFromBatchResult(results[off + 3]),
          unstagedNumstat: numstatFromBatchResult(results[off + 4]),
        });
        if (!isRepo) {
          out[path] = base;
          return;
        }
        const wtLocation: ProjectLocation = {
          kind: "wsl",
          distro: location.distro,
          linuxPath: path,
          uncPath: toWslUncPath(location.distro, path),
        };
        try {
          const enriched = await this.enrichStatusInternal(wtLocation, base);
          out[path] = await this.applyMergeState(wtLocation, statusOutput, enriched);
        } catch (error) {
          if (isGitProcessAdmissionError(error)) throw error;
          // Fall back to the raw batched result rather than dropping the
          // worktree from the response — callers prefer slightly stale data
          // over a missing key.
          out[path] = base;
        }
      }),
    );
    return out;
  }

  async getWorktreeStatusSummaryBatchWsl(
    location: ProjectLocation & { kind: "wsl" },
    worktreePaths: string[],
  ): Promise<Record<string, GitStatusResult>> {
    if (worktreePaths.length === 0) return {};

    const PER_WORKTREE_CMDS = 2;
    const bridgeCommands: { cwd: string; args: string[] }[] = [];
    for (const cwd of worktreePaths) {
      bridgeCommands.push(
        { cwd, args: ["status", "--porcelain=v2", "-b"] },
        { cwd, args: LS_FILES_UNTRACKED_ARGS },
      );
    }
    const results = await execGitBatchWslBridge(location, bridgeCommands, GIT_STATUS_TIMEOUT);

    const out: Record<string, GitStatusResult> = {};
    for (let i = 0; i < worktreePaths.length; i += 1) {
      const off = i * PER_WORKTREE_CMDS;
      const statusResult = results[off];
      if (!statusResult) continue;
      const untrackedResult = results[off + 1];
      out[worktreePaths[i]!] = statusResult.ok
        ? buildGitStatusSummaryFromOutput(
            statusResult.stdout,
            untrackedResult?.ok ? untrackedResult.stdout : "",
          )
        : nonRepoSummaryStatus();
    }
    return out;
  }

  private async enrichStatusInternal(
    location: ProjectLocation,
    base: GitStatusResult,
  ): Promise<GitStatusResult> {
    if (!base.isRepo) return base;
    // The parsed status has unstaged untracked entries with status "?" but no
    // insertion/deletion counts; replaceUntrackedEntries fills them in.
    const parsed: ParsedPorcelainStatus = {
      branch: base.branch,
      headSha: base.headSha ?? "",
      tracking: base.tracking,
      ahead: base.ahead,
      behind: base.behind,
      staged: base.staged,
      unstaged: base.unstaged,
      conflictFiles: [],
      mergeInProgress: false,
    };
    await this.clearInheritedStartPointUpstream(location, parsed);
    await this.replaceUntrackedEntries(location, parsed);
    const { totalInsertions, totalDeletions } = sumChangeTotals(parsed);
    return {
      ...base,
      remoteInfo: await resolveGitRemoteInfo(location, base.remoteInfo, this.remoteIdentityRuntime),
      tracking: parsed.tracking,
      ahead: parsed.ahead,
      behind: parsed.behind,
      staged: parsed.staged,
      unstaged: parsed.unstaged,
      totalInsertions,
      totalDeletions,
    };
  }

  private async buildConflictFileChanges(
    location: ProjectLocation,
    paths: string[],
  ): Promise<GitFileChange[]> {
    const headNumstat = await execGit(location, ["diff", "HEAD", "--numstat"], {
      timeout: GIT_STATUS_TIMEOUT,
    }).catch((err: unknown) => {
      if (isGitProcessAdmissionError(err)) throw err;
      console.warn("[git] conflict numstat failed; counts will show as 0", err);
      return "";
    });
    const stats = new Map<string, { insertions: number; deletions: number }>();
    for (const entry of parseDiffNumstat(headNumstat)) {
      stats.set(entry.path, { insertions: entry.insertions, deletions: entry.deletions });
    }
    return paths.map((path) => {
      const entry = stats.get(path);
      return {
        path,
        status: "U",
        staged: false,
        insertions: entry?.insertions ?? 0,
        deletions: entry?.deletions ?? 0,
      };
    });
  }

  async getDiff(
    location: ProjectLocation,
    filePath?: string,
    staged?: boolean,
    maxBuffer?: number,
  ): Promise<GitDiffResult> {
    if (filePath) filePath = normalizeProjectRelativePath(filePath);
    const args = ["diff"];
    if (staged) args.push("--cached");
    if (filePath) args.push("--", filePath);

    let diff = await execGit(location, args, {
      timeout: GIT_DIFF_TIMEOUT,
      ...(maxBuffer ? { maxBuffer } : {}),
    });
    if (filePath && /^diff --(?:cc|combined)\b/m.test(diff)) {
      const headDiff = await execGit(location, ["diff", "HEAD", "--", filePath], {
        timeout: GIT_DIFF_TIMEOUT,
        ...(maxBuffer ? { maxBuffer } : {}),
      }).catch((error) => {
        if (isGitProcessAdmissionError(error)) throw error;
        console.warn(`[git] diff HEAD -- ${filePath} failed:`, error);
        return "";
      });
      if (headDiff.trim()) diff = headDiff;
    }
    if (!diff.trim() && filePath) {
      // Deleted/index-only paths need no live file. Only the no-index fallback
      // reads working-tree bytes, so enforce the boundary at that point.
      try {
        if (location.kind === "wsl") {
          if (!this.wslClient) throw new Error("WSL bridge unavailable.");
          const result = await this.wslClient.stat(
            location,
            [joinProjectPosixPath(location, filePath)],
            { follow: true },
          );
          if (!result.stats[0]?.exists) return { diff };
        } else {
          await resolveContainedProjectEntryPath(location, filePath);
        }
      } catch {
        return { diff };
      }
      diff = await execGit(location, ["diff", "--no-index", "--", "/dev/null", filePath], {
        timeout: GIT_DIFF_TIMEOUT,
        allowNonZeroExit: true,
        ...(maxBuffer ? { maxBuffer } : {}),
      }).catch((error) => {
        if (isGitProcessAdmissionError(error)) throw error;
        console.warn(`[git] diff --no-index for ${filePath} failed:`, error);
        if (maxBuffer) throw error;
        return "";
      });
    }

    return { diff };
  }

  async getDiffBatch(
    location: ProjectLocation,
    untrackedPaths: string[],
  ): Promise<GitDiffBatchResult> {
    const [stagedRaw, unstagedRaw] = await Promise.all([
      execGit(location, ["diff", "--cached"], { timeout: GIT_DIFF_TIMEOUT }).catch((error) => {
        if (isGitProcessAdmissionError(error)) throw error;
        console.warn("[git] diff --cached failed:", error);
        return "";
      }),
      execGit(location, ["diff"], { timeout: GIT_DIFF_TIMEOUT }).catch((error) => {
        if (isGitProcessAdmissionError(error)) throw error;
        console.warn("[git] diff failed:", error);
        return "";
      }),
    ]);

    const staged = this.splitCombinedDiff(stagedRaw);
    const unstaged = this.splitCombinedDiff(unstagedRaw);

    if (untrackedPaths.length > 0) {
      const untrackedResults = await Promise.all(
        untrackedPaths.map(async (filePath) => ({
          filePath,
          diff: (await this.getDiff(location, filePath, false)).diff,
        })),
      );
      for (const { filePath, diff } of untrackedResults) {
        if (diff.trim()) {
          unstaged[filePath] = diff;
        }
      }
    }

    return { staged, unstaged };
  }

  async getFileContent(
    location: ProjectLocation,
    filePath: string,
    staged: boolean,
  ): Promise<GitFileContentResult> {
    filePath = normalizeProjectRelativePath(filePath);
    if (staged) {
      const [oldContent, newContent] = await Promise.all([
        execGit(location, ["show", `HEAD:${filePath}`], { timeout: GIT_DIFF_TIMEOUT }).catch(
          (error) => {
            if (isGitProcessAdmissionError(error)) throw error;
            return ""; // expected for newly added files not yet in HEAD
          },
        ),
        execGit(location, ["show", `:${filePath}`], { timeout: GIT_DIFF_TIMEOUT }).catch(
          (error) => {
            if (isGitProcessAdmissionError(error)) throw error;
            return ""; // expected for deleted files not in the index
          },
        ),
      ]);
      return { oldContent, newContent };
    }

    const [oldContent, newContent] = await Promise.all([
      execGit(location, ["show", `:${filePath}`], { timeout: GIT_DIFF_TIMEOUT }).catch((error) => {
        if (isGitProcessAdmissionError(error)) throw error;
        return ""; // expected for untracked files not in the index
      }),
      this.readProjectWorkingFile(location, filePath).catch(
        () => "", // expected for deleted files
      ),
    ]);
    return { oldContent, newContent };
  }

  private async readProjectWorkingFile(location: ProjectLocation, path: string): Promise<string> {
    if (location.kind === "wsl") {
      if (!this.wslClient) throw new Error("WSL bridge unavailable.");
      const result = await this.wslClient.readFile(location, joinProjectPosixPath(location, path));
      if (result.tooLarge) throw new Error("File exceeds the read limit.");
      return Buffer.from(result.contentBase64, "base64").toString("utf8");
    }
    return readFile(await resolveContainedProjectEntryPath(location, path), "utf8");
  }

  private splitCombinedDiff(raw: string): Record<string, string> {
    if (!raw.trim()) {
      return {};
    }
    const result: Record<string, string> = {};
    for (const chunk of raw.split(/(?=^diff --git )/m)) {
      if (!chunk.trim()) continue;
      const headerMatch = chunk.match(/^diff --git (?:"a\/.+?"|a\/.+?) (?:"b\/(.+?)"|b\/(.+?))$/m);
      const matched = headerMatch?.[1] ?? headerMatch?.[2];
      if (!matched) continue;
      result[toForwardSlash(matched)] = chunk;
    }
    return result;
  }

  private async replaceUntrackedEntries(
    location: ProjectLocation,
    parsed: ParsedPorcelainStatus,
  ): Promise<void> {
    if (!parsed.unstaged.some((file) => file.status === "?")) return;

    const lsFilesOutput = await execGit(location, LS_FILES_UNTRACKED_ARGS, {
      timeout: GIT_STATUS_TIMEOUT,
    }).catch((error) => {
      if (isGitProcessAdmissionError(error)) throw error;
      console.warn("[git] ls-files untracked failed:", error);
      return "";
    });
    // Share the row-shaping with the summary path so the two never disagree on
    // untracked-entry shape (the key the renderer's count backfill matches on).
    expandUntrackedEntries(parsed, lsFilesOutput);

    // The full path additionally counts insertions per untracked file; the
    // expanded rows arrive with counts at 0, so fill them in here.
    await Promise.all(
      parsed.unstaged.map(async (file) => {
        if (file.status !== "?") return;
        file.insertions = await this.readUntrackedInsertions(location, file.path);
      }),
    );
  }

  private async readUntrackedInsertions(
    location: ProjectLocation,
    filePath: string,
  ): Promise<number> {
    const absolutePath = join(getProjectFsPath(location), filePath);
    try {
      const stats = await stat(absolutePath);
      if (!stats.isFile()) {
        return 0;
      }
      const cacheKey = `${getLocationIdentity(location)}|${filePath}`;
      const signature = `${stats.size}:${stats.mtimeMs}`;
      const cached = this.untrackedStatsCache.get(cacheKey);
      if (cached?.signature === signature) {
        return cached.insertions;
      }
      const content = await readFile(absolutePath);
      const buffer = typeof content === "string" ? Buffer.from(content) : content;
      const insertions = isProbablyBinary(buffer) ? 0 : countTextLines(buffer);
      this.untrackedStatsCache.set(cacheKey, { signature, insertions });
      return insertions;
    } catch {
      return 0;
    }
  }

  async getWorktreeStatusBatchNative(
    location: ProjectLocation & { kind: "posix" | "windows" },
    worktreePaths: string[],
    detail: GitStatusDetail,
  ): Promise<Record<string, GitStatusResult> | null> {
    if (worktreePaths.length === 0) return {};
    if (!isNativeGitHelperActive()) return null;
    if (
      process.env.GIT_CONFIG_COUNT !== undefined ||
      process.env.GIT_CONFIG_PARAMETERS !== undefined
    )
      return null;

    const classLimit = Math.max(1, gitProcessAdmissionUsage().short.limit);
    const units = Math.min(classLimit, worktreePaths.length * (detail === "summary" ? 2 : 4));
    const ticket = await admitGitProcess("short", {
      units,
      environment: location.kind,
      subcommand: "status",
    });
    let rawBatch: Record<string, NativeGitStatusEntry> | null;
    try {
      rawBatch = await queryNativeGitStatusBatch({
        paths: worktreePaths,
        detail,
        timeoutMs: GIT_STATUS_TIMEOUT,
        maxConcurrency: units,
      });
    } finally {
      ticket.release();
    }
    if (!rawBatch) return null;

    const out: Record<string, GitStatusResult> = {};
    await Promise.all(
      worktreePaths.map(async (path) => {
        const entry = rawBatch[path];
        if (!entry) return;
        const wtLocation = buildWorktreeLocation(location, path);
        out[path] = await this.materializeNativeEntry(wtLocation, entry);
      }),
    );
    return out;
  }

  private async tryNativeStatusSingle(
    location: ProjectLocation & { kind: "posix" | "windows" },
    detail: GitStatusDetail,
  ): Promise<GitStatusResult | null> {
    if (!isNativeGitHelperActive()) return null;

    // libgit2 does not apply Git's inherited command-line config environment.
    if (
      process.env.GIT_CONFIG_COUNT !== undefined ||
      process.env.GIT_CONFIG_PARAMETERS !== undefined
    )
      return null;

    const classLimit = Math.max(1, gitProcessAdmissionUsage().short.limit);
    const units = Math.min(classLimit, detail === "summary" ? 2 : 4);
    const ticket = await admitGitProcess("short", {
      units,
      environment: location.kind,
      subcommand: "status",
    });
    let rawBatch: Record<string, NativeGitStatusEntry> | null;
    try {
      rawBatch = await queryNativeGitStatusBatch({
        paths: [location.path],
        detail,
        timeoutMs: GIT_STATUS_TIMEOUT,
        maxConcurrency: units,
      });
    } finally {
      ticket.release();
    }
    const entry = rawBatch?.[location.path];
    if (!entry) return null;
    return this.materializeNativeEntry(location, entry);
  }

  private async materializeNativeEntry(
    location: ProjectLocation,
    entry: NativeGitStatusEntry,
  ): Promise<GitStatusResult> {
    if (entry.detail === "summary") {
      if (!entry.isRepo) return nonRepoSummaryStatus();
      return {
        detail: "summary",
        isRepo: true,
        branch: entry.branch,
        ...(entry.headSha ? { headSha: entry.headSha } : {}),
        tracking: entry.tracking,
        hasRemote: entry.hasRemote,
        remoteInfo: null,
        ahead: entry.ahead,
        behind: entry.behind,
        staged: entry.staged,
        unstaged: entry.unstaged,
        totalInsertions: entry.totalInsertions,
        totalDeletions: entry.totalDeletions,
        ...(entry.mergeInProgress
          ? {
              mergeInProgress: true,
              conflictFiles: entry.conflictFiles ?? [],
            }
          : {}),
      };
    }

    if (!entry.isRepo) {
      return {
        isRepo: false,
        branch: "",
        tracking: "",
        hasRemote: false,
        remoteInfo: null,
        ahead: 0,
        behind: 0,
        staged: [],
        unstaged: [],
        totalInsertions: 0,
        totalDeletions: 0,
      };
    }

    const { hasRemote, remoteInfo } = parseRemoteInfo(entry.remoteOutput ?? "");
    const resolvedRemote = await resolveGitRemoteInfo(
      location,
      remoteInfo,
      this.remoteIdentityRuntime,
      entry.hasSshOverrides,
    );
    return {
      isRepo: true,
      branch: entry.branch,
      ...(entry.headSha ? { headSha: entry.headSha } : {}),
      tracking: entry.tracking,
      hasRemote: entry.hasRemote || hasRemote,
      remoteInfo: resolvedRemote,
      ahead: entry.ahead,
      behind: entry.behind,
      staged: entry.staged,
      unstaged: entry.unstaged,
      totalInsertions: entry.totalInsertions,
      totalDeletions: entry.totalDeletions,
      ...(entry.mergeInProgress
        ? {
            mergeInProgress: true,
            conflictFiles: entry.conflictFiles ?? [],
            ...(entry.mergeMessage ? { mergeMessage: entry.mergeMessage } : {}),
          }
        : {}),
    };
  }
}
