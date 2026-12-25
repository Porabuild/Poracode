import { create } from "zustand";
import { ROOT_REPOSITORY_ID, type WorktreeRepository } from "@/shared/contracts";
import { isUnsupportedByHost } from "./projectRepositoriesStore";
import { listWorktreeRepositories, restoreRepositoryBranch } from "./repositoryWorktreeBridge";

interface WorktreeRepositoriesEntry {
  /** The last answer. A later failure keeps it and sets `error`. */
  readonly data?: readonly WorktreeRepository[];
  readonly error?: unknown;
  readonly loading: boolean;
}

/** The repositories checked out in each worktree, as the host reports them. */
export const useWorktreeRepositoriesStore = create<{
  entries: Record<string, WorktreeRepositoriesEntry>;
}>(() => ({ entries: {} }));

export function worktreeRepositoriesKey(projectId: string, worktreePath: string): string {
  return `${projectId}\u0000${worktreePath}`;
}

/** Raised by every answer that is newer than the lists still being read. */
const revisions = new Map<string, number>();
const pending = new Map<string, Promise<void>>();
/** What the last read was made for, so many surfaces cause one read. */
const readFor = new Map<string, unknown>();

function setEntry(key: string, entry: WorktreeRepositoriesEntry): void {
  useWorktreeRepositoriesStore.setState((state) => ({
    entries: { ...state.entries, [key]: entry },
  }));
}

export function readWorktreeRepositories(
  projectId: string,
  worktreePath: string,
): readonly WorktreeRepository[] | undefined {
  return useWorktreeRepositoriesStore.getState().entries[
    worktreeRepositoriesKey(projectId, worktreePath)
  ]?.data;
}

/** Whether this worktree is known to hold more than the project's own repository. */
export function hasSeveralRepositories(
  entries: Record<string, WorktreeRepositoriesEntry>,
  projectId: string,
  worktreePath: string | undefined,
): boolean {
  if (!worktreePath) return false;
  return (
    entries[worktreeRepositoriesKey(projectId, worktreePath)]?.data?.some(
      (entry) => entry.repositoryId !== ROOT_REPOSITORY_ID,
    ) ?? false
  );
}

/** Stores an answer that came with another call: a launch, an addition or a repair. */
export function acceptWorktreeRepositories(
  projectId: string,
  worktreePath: string,
  data: readonly WorktreeRepository[],
): void {
  const key = worktreeRepositoriesKey(projectId, worktreePath);
  revisions.set(key, (revisions.get(key) ?? 0) + 1);
  setEntry(key, { data, loading: false });
}

export function loadWorktreeRepositories(projectId: string, worktreePath: string): Promise<void> {
  const key = worktreeRepositoriesKey(projectId, worktreePath);
  const running = pending.get(key);
  if (running) return running;
  const revision = revisions.get(key) ?? 0;
  const { error: _error, ...previous } = useWorktreeRepositoriesStore.getState().entries[key] ?? {
    loading: true,
  };
  setEntry(key, { ...previous, loading: true });
  const run = (async () => {
    try {
      const data = await listWorktreeRepositories({ projectId, worktreePath });
      if ((revisions.get(key) ?? 0) === revision) {
        acceptWorktreeRepositories(projectId, worktreePath, data);
      }
    } catch (error) {
      if ((revisions.get(key) ?? 0) !== revision) return;
      if (isUnsupportedByHost(error)) acceptWorktreeRepositories(projectId, worktreePath, []);
      else setEntry(key, { ...previous, error, loading: false });
    } finally {
      pending.delete(key);
    }
  })();
  pending.set(key, run);
  return run;
}

/** Reads the list once for each `version`, which is the project's own repository list. */
export function ensureWorktreeRepositories(
  projectId: string,
  worktreePath: string,
  version: unknown,
): void {
  const key = worktreeRepositoriesKey(projectId, worktreePath);
  if (readFor.has(key) && readFor.get(key) === version) return;
  readFor.set(key, version);
  const running = pending.get(key);
  // A change notice that arrives during a read needs another one.
  if (running) void running.then(() => loadWorktreeRepositories(projectId, worktreePath));
  else void loadWorktreeRepositories(projectId, worktreePath);
}

/** Puts a repository back on the thread's branch. Its files and commits are kept. */
export async function restoreWorktreeBranch(
  projectId: string,
  worktreePath: string,
  repositoryId: string,
): Promise<void> {
  const restored = await restoreRepositoryBranch({ projectId, worktreePath, repositoryId });
  const current = readWorktreeRepositories(projectId, worktreePath);
  if (!current) return loadWorktreeRepositories(projectId, worktreePath);
  acceptWorktreeRepositories(
    projectId,
    worktreePath,
    current.map((entry) => (entry.repositoryId === repositoryId ? restored : entry)),
  );
}

export function __resetWorktreeRepositoriesForTest(): void {
  for (const map of [revisions, pending, readFor]) map.clear();
  useWorktreeRepositoriesStore.setState({ entries: {} });
}
