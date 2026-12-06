import type { GitRemoteFetchProblem, GitStatusResult, ProjectLocation } from "@/shared/contracts";
import { formatGitErrorForLog } from "@/shared/gitErrorRedaction";
import { execGit, getLocationIdentity } from "./exec";
import { isGitProcessAdmissionError } from "./gitProcessAdmission";

const MAX_COMMON_DIR_CACHE_ENTRIES = 512;
const MAX_APPLIED_SEQUENCE_ENTRIES = 1024;
export const MAX_PROBLEM_ENTRIES = 1024;
/** A cached common dir expires so a path whose worktree is replaced by another repository's is re-read. */
export const COMMON_DIR_CACHE_TTL_MS = 60_000;
const DEFAULT_REMOTE = "origin";

/**
 * The user-facing part of a failed fetch: git's own `fatal:`/`error:` text, without the echoed
 * command line that precedes it. Messages without such a marker are kept whole.
 */
function gitDiagnostic(message: string): string {
  const start = message.search(/\b(?:fatal|error):/u);
  return start > 0 ? message.slice(start) : message;
}

type ExecGit = (location: ProjectLocation, args: string[]) => Promise<string>;

/**
 * Remembers the latest failed background fetch per repository and remote so a
 * status read can tell the user that ahead/behind may be outdated. Linked
 * worktrees share their project's record because the key is the git common dir.
 * In memory only: a restart forgets failures, and the next fetch re-records them.
 */
export class RemoteFetchProblemRegistry {
  private readonly problems = new Map<string, GitRemoteFetchProblem>();
  private readonly commonDirs = new Map<string, { commonDir: string; cachedAt: number }>();
  /** Call-order stamp: taken synchronously, so it orders updates whatever their lookups cost. */
  private sequence = 0;
  /** Newest applied stamp per record key, kept after a clear so an older update cannot resurrect it. */
  private readonly appliedSequence = new Map<string, number>();
  /** Updates still resolving their key; while any exist a clear cannot be skipped. */
  private pendingUpdates = 0;

  constructor(
    private readonly exec: ExecGit = execGit,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records a failed fetch. Never throws, so it cannot mask the fetch error. */
  async recordFailure(location: ProjectLocation, remote: string, error: unknown): Promise<void> {
    // Admission refusals mean git never ran; they say nothing about the remote.
    if (isGitProcessAdmissionError(error)) return;
    const problem: GitRemoteFetchProblem = {
      remote,
      message: gitDiagnostic(formatGitErrorForLog(error)),
      failedAt: new Date().toISOString(),
    };
    await this.update(location, remote, problem);
  }

  async clear(location: ProjectLocation, remote: string): Promise<void> {
    // Nothing recorded and no failure still resolving: skip the common-dir lookup.
    if (this.problems.size === 0 && this.pendingUpdates === 0) return;
    await this.update(location, remote, undefined);
  }

  /**
   * Applies a record (or its removal) in call order, ignoring a stamp older than one already
   * applied to either of the location's keys. A set lands on the canonical key when it resolves,
   * and a clear removes both keys.
   */
  private async update(
    location: ProjectLocation,
    remote: string,
    problem: GitRemoteFetchProblem | undefined,
  ): Promise<void> {
    const stamp = ++this.sequence;
    this.pendingUpdates += 1;
    try {
      const keys = await this.keys(location, remote);
      const newest = Math.max(
        this.appliedSequence.get(keys.fallback) ?? 0,
        keys.canonical ? (this.appliedSequence.get(keys.canonical) ?? 0) : 0,
      );
      if (newest > stamp) return;
      this.problems.delete(keys.fallback);
      if (keys.canonical) this.problems.delete(keys.canonical);
      this.markApplied(keys.fallback, stamp);
      if (keys.canonical) this.markApplied(keys.canonical, stamp);
      if (problem) this.setProblem(keys.canonical ?? keys.fallback, problem);
    } catch {
      // Best effort only.
    } finally {
      this.pendingUpdates -= 1;
    }
  }

  /**
   * Moves a record stored under the location's fallback key (written while the common dir could
   * not be resolved) to the canonical key, unless a newer update already settled the canonical one.
   */
  private migrateFallback(keys: { fallback: string; canonical?: string }): void {
    const { fallback, canonical } = keys;
    if (!canonical) return;
    const stranded = this.problems.get(fallback);
    if (!stranded) return;
    this.problems.delete(fallback);
    const fallbackStamp = this.appliedSequence.get(fallback) ?? 0;
    const canonicalStamp = this.appliedSequence.get(canonical) ?? 0;
    if (fallbackStamp <= canonicalStamp) return;
    this.setProblem(canonical, stranded);
    this.markApplied(canonical, fallbackStamp);
  }

  private setProblem(key: string, problem: GitRemoteFetchProblem): void {
    this.problems.delete(key);
    if (this.problems.size >= MAX_PROBLEM_ENTRIES) {
      const oldest = this.problems.keys().next();
      if (!oldest.done) this.problems.delete(oldest.value);
    }
    this.problems.set(key, problem);
  }

  private markApplied(key: string, stamp: number): void {
    this.appliedSequence.delete(key);
    if (this.appliedSequence.size >= MAX_APPLIED_SEQUENCE_ENTRIES) {
      const oldest = this.appliedSequence.keys().next();
      if (!oldest.done) this.appliedSequence.delete(oldest.value);
    }
    this.appliedSequence.set(key, stamp);
  }

  /**
   * Returns `status` with the problem for its tracking remote attached. Applied
   * after any status cache so clearing takes effect on the next read.
   */
  async attach(location: ProjectLocation, status: GitStatusResult): Promise<GitStatusResult>;
  async attach(
    location: ProjectLocation,
    status: GitStatusResult | null,
  ): Promise<GitStatusResult | null>;
  async attach(
    location: ProjectLocation,
    status: GitStatusResult | null,
  ): Promise<GitStatusResult | null> {
    if (!status || !status.isRepo || this.problems.size === 0) return status;
    try {
      const place = await this.locate(location);
      // A remote name may hold `/`, so every prefix of the tracking ref is a candidate; the
      // longest one with any record decides, whether that record is a failure or a later clear.
      for (const remote of candidateRemotes(status.tracking)) {
        const keys = this.keysFor(place, remote);
        this.migrateFallback(keys);
        const problem = this.problems.get(keys.canonical ?? keys.fallback);
        if (problem) return { ...status, remoteFetchProblem: { ...problem } };
        if (this.hasRecord(keys)) return status;
      }
      return status;
    } catch {
      return status;
    }
  }

  /**
   * `canonical` is keyed by the git common dir, shared by a project and its linked worktrees; it is
   * absent while that cannot be resolved. `fallback` is specific to the location.
   */
  private async keys(
    location: ProjectLocation,
    remote: string,
  ): Promise<{ fallback: string; canonical?: string }> {
    return this.keysFor(await this.locate(location), remote);
  }

  /** The location's key and common dir, looked up once so each candidate remote reuses them. */
  private async locate(
    location: ProjectLocation,
  ): Promise<{ locationKey: string; commonDir: string | undefined }> {
    // The environment keeps two WSL distros, or WSL and native, with one path string apart.
    const environment = location.kind === "wsl" ? `wsl:${location.distro}` : "native";
    const locationKey = `${environment}:${getLocationIdentity(location)}`;
    return { locationKey, commonDir: await this.commonDir(location, environment, locationKey) };
  }

  private keysFor(
    place: { locationKey: string; commonDir: string | undefined },
    remote: string,
  ): { fallback: string; canonical?: string } {
    return {
      fallback: `${place.locationKey}\0${remote}`,
      ...(place.commonDir ? { canonical: `${place.commonDir}\0${remote}` } : {}),
    };
  }

  private hasRecord(keys: { fallback: string; canonical?: string }): boolean {
    return (
      this.problems.has(keys.fallback) ||
      this.appliedSequence.has(keys.fallback) ||
      (keys.canonical !== undefined &&
        (this.problems.has(keys.canonical) || this.appliedSequence.has(keys.canonical)))
    );
  }

  private async commonDir(
    location: ProjectLocation,
    environment: string,
    locationKey: string,
  ): Promise<string | undefined> {
    const cached = this.commonDirs.get(locationKey);
    if (cached !== undefined && this.now() - cached.cachedAt < COMMON_DIR_CACHE_TTL_MS) {
      return cached.commonDir;
    }
    let output: string;
    try {
      output = (
        await this.exec(location, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
      ).trim();
    } catch {
      // Not cached: the failure may be transient.
      return undefined;
    }
    if (!output) return undefined;
    const commonDir = `${environment}:${output}`;
    // Re-inserted, so a refreshed entry is the newest one for eviction.
    this.commonDirs.delete(locationKey);
    if (this.commonDirs.size >= MAX_COMMON_DIR_CACHE_ENTRIES) {
      const oldest = this.commonDirs.keys().next();
      if (!oldest.done) this.commonDirs.delete(oldest.value);
    }
    this.commonDirs.set(locationKey, { commonDir, cachedAt: this.now() });
    return commonDir;
  }
}

/**
 * Remotes a tracking ref may belong to, longest first: `team/origin/main` is `team/origin`, then
 * `team`. An empty ref is the default remote, and a ref without a slash is its own remote.
 */
function candidateRemotes(tracking: string): string[] {
  const candidates: string[] = [];
  for (let end = tracking.lastIndexOf("/"); end > 0; end = tracking.lastIndexOf("/", end - 1)) {
    candidates.push(tracking.slice(0, end));
  }
  if (candidates.length === 0) candidates.push(tracking || DEFAULT_REMOTE);
  return candidates;
}
