import type { Project, ProjectLocation, Thread } from "@/shared/contracts";
import { projectEnvironmentKey } from "@/renderer/state/projectGroups/projectGroups";

function buildProjectLocationKey(location: ProjectLocation): string {
  switch (location.kind) {
    case "windows":
    case "posix":
      return `${location.kind}:${location.path}`;
    case "wsl":
      return `${location.kind}:${location.distro}:${location.linuxPath}:${location.uncPath}`;
  }
}

const activeProjectKeys = new WeakMap<
  readonly Project[],
  { all: string; byId: ReadonlyMap<string, string> }
>();

export function buildActiveProjectsKey(
  projects: readonly Project[],
  scopeProjectId?: string,
): string {
  let keys = activeProjectKeys.get(projects);
  if (!keys) {
    const byId = new Map<string, string>();
    for (const project of projects) {
      if (!project.disabled) {
        byId.set(project.id, `${project.id}:${buildProjectLocationKey(project.location)}`);
      }
    }
    keys = { all: [...byId.values()].sort().join("|"), byId };
    activeProjectKeys.set(projects, keys);
  }
  return scopeProjectId === undefined ? keys.all : (keys.byId.get(scopeProjectId) ?? "");
}

const branchPrPrefetchThreadKeysCache = new WeakMap<
  readonly Thread[],
  ReadonlyMap<string, string>
>();

/**
 * Per-project identity of the thread fields the bulk branch-PR prefetch depends
 * on: which worktree branches a project shows (`applyPrefetchedPrData`) and
 * whether a thread is running (WSL poll eligibility; a finished turn may have
 * opened a PR). The `threads` array changes identity on every streamed runtime
 * update, so subscribing to it directly re-ran `gh pr list` for every project
 * on each throttle window while any agent was working.
 */
export function buildBranchPrPrefetchThreadKeys(
  threads: readonly Thread[],
): ReadonlyMap<string, string> {
  const cached = branchPrPrefetchThreadKeysCache.get(threads);
  if (cached) return cached;
  const entriesByProject = new Map<string, string[]>();
  for (const thread of threads) {
    const entry = [
      thread.id,
      thread.archived ? "1" : "0",
      thread.status === "inactive" ? "0" : "1",
      thread.worktreePath ?? "",
      thread.worktreeBranch ?? "",
    ].join("\0");
    const entries = entriesByProject.get(thread.projectId);
    if (entries) entries.push(entry);
    else entriesByProject.set(thread.projectId, [entry]);
  }
  const keys = new Map<string, string>();
  for (const [projectId, entries] of entriesByProject) {
    keys.set(projectId, entries.sort().join("\u0001"));
  }
  branchPrPrefetchThreadKeysCache.set(threads, keys);
  return keys;
}

function isWatchProtected(thread: Thread): boolean {
  return (
    Boolean(thread.starred) ||
    thread.status === "working" ||
    thread.status === "launching" ||
    thread.status === "needs_approval" ||
    thread.status === "needs_reply" ||
    thread.status === "error"
  );
}

const worktreeWatchThreadKeysCache = new WeakMap<readonly Thread[], ReadonlyMap<string, string>>();

/**
 * Per-project structural key of thread fields that determine which worktree
 * paths `getProjectActiveWorktreePaths` watches/polls. Volatile runtime updates
 * (turn timing, slashCommands, sessionConfigOptions, idle/finished transitions
 * that keep `threadIsProtected` identical) reuse the same string so
 * `syncActiveWorktrees` does not re-sort and rebuild sidebar rows on every
 * background thread tick.
 */
export function buildWorktreeWatchThreadKeys(
  threads: readonly Thread[],
): ReadonlyMap<string, string> {
  const cached = worktreeWatchThreadKeysCache.get(threads);
  if (cached) return cached;
  const entriesByProject = new Map<string, string[]>();
  for (const thread of threads) {
    const entry = [
      thread.id,
      thread.archived ? "1" : "0",
      thread.done ? "1" : "0",
      thread.starred ? "1" : "0",
      isWatchProtected(thread) ? "1" : "0",
      thread.groupId ?? "",
      thread.worktreePath ?? "",
      thread.worktreeBranch ?? "",
      thread.updatedAt,
      thread.createdAt,
    ].join("\0");
    const entries = entriesByProject.get(thread.projectId);
    if (entries) entries.push(entry);
    else entriesByProject.set(thread.projectId, [entry]);
  }
  const keys = new Map<string, string>();
  for (const [projectId, entries] of entriesByProject) {
    keys.set(projectId, entries.join("\u0001"));
  }
  worktreeWatchThreadKeysCache.set(threads, keys);
  return keys;
}

/** Project ids whose key differs between two per-project key maps, including added/removed ones. */
export function diffProjectKeys(
  previous: ReadonlyMap<string, string>,
  next: ReadonlyMap<string, string>,
): Set<string> {
  const changed = new Set<string>();
  for (const [projectId, key] of next) {
    if (previous.get(projectId) !== key) changed.add(projectId);
  }
  for (const projectId of previous.keys()) {
    if (!next.has(projectId)) changed.add(projectId);
  }
  return changed;
}

/** Compare immutable rows directly while membership and order are stable. */
export function diffGitThreadInputs(previous: readonly Thread[], next: readonly Thread[]) {
  const prefetch = new Set<string>();
  let watchesChanged = false;
  if (previous.length === next.length) {
    for (let i = 0; i < next.length; i++) {
      const a = previous[i]!;
      const b = next[i]!;
      if (a === b) continue;
      if (a.id !== b.id || a.projectId !== b.projectId) return diffCatalog();
      const worktreeChanged =
        Boolean(a.archived) !== Boolean(b.archived) ||
        (a.worktreePath ?? "") !== (b.worktreePath ?? "") ||
        (a.worktreeBranch ?? "") !== (b.worktreeBranch ?? "");
      if (worktreeChanged || (a.status === "inactive") !== (b.status === "inactive")) {
        prefetch.add(b.projectId);
      }
      watchesChanged ||=
        worktreeChanged ||
        Boolean(a.done) !== Boolean(b.done) ||
        Boolean(a.starred) !== Boolean(b.starred) ||
        isWatchProtected(a) !== isWatchProtected(b) ||
        (a.groupId ?? "") !== (b.groupId ?? "") ||
        a.updatedAt !== b.updatedAt ||
        a.createdAt !== b.createdAt;
    }
    return { watchesChanged, prefetch };
  }
  return diffCatalog();

  function diffCatalog() {
    // Watch order matters within projects, while PR prefetch ignores order.
    return {
      watchesChanged:
        diffProjectKeys(buildWorktreeWatchThreadKeys(previous), buildWorktreeWatchThreadKeys(next))
          .size > 0,
      prefetch: diffProjectKeys(
        buildBranchPrPrefetchThreadKeys(previous),
        buildBranchPrPrefetchThreadKeys(next),
      ),
    };
  }
}

function buildStringSetKey(values: Iterable<string>): string {
  return [...new Set(values)].sort().join("\0");
}

function parseStringSetKey(key: string): string[] {
  return key ? key.split("\0") : [];
}

export function buildWslProjectDistrosKey(projects: readonly Project[]): string {
  return buildStringSetKey(
    projects.flatMap((project) =>
      !project.disabled && project.location.kind === "wsl" ? [project.location.distro] : [],
    ),
  );
}

export function parseWslProjectDistrosKey(key: string): string[] {
  return parseStringSetKey(key);
}

/**
 * Machine ids that host at least one active (non-disabled) project. Settings
 * scope pickers use it to offer only the machines the user actually works on,
 * instead of every enumerated WSL distro and paired desktop.
 */
export function buildActiveProjectMachinesKey(projects: readonly Project[]): string {
  return buildStringSetKey(
    projects
      .filter((project) => !project.disabled)
      .map((project) => projectEnvironmentKey(project)),
  );
}

export function parseActiveProjectMachinesKey(key: string): string[] {
  return parseStringSetKey(key);
}
