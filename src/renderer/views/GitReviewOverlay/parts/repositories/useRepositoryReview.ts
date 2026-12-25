import { useEffect, useEffectEvent } from "react";
import { ROOT_REPOSITORY_ID, type GitStatusResult, type Project } from "@/shared/contracts";
import {
  useRepositoryChanges,
  type RepositoryChanges,
  type ThreadRepository,
} from "@/renderer/hooks/useThreadRepositories";
import { useProjectRepositoriesStore } from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import { repositoryScopeOf } from "@/renderer/state/projectRepositories/repositoryScope";
import { readRepositoryDetails } from "@/renderer/state/projectRepositories/repositoryStatuses";
import { hasCommitsToPush, hasUnpushedBranch } from "./publishRepository";

export interface RepositoryReview {
  readonly all: readonly RepositoryChanges[];
  readonly changed: readonly RepositoryChanges[];
  /** Repositories the footer offers: with changes or, when none has any, with commits to push. */
  readonly pending: readonly RepositoryChanges[];
  /** The repository committed last, while that commit is not pushed. Its push comes next. */
  readonly next: RepositoryChanges | undefined;
  /** Repositories the list shows: with changes, or with a branch that needs attention. */
  readonly listed: readonly RepositoryChanges[];
  /** Repositories that left their thread's branch. */
  readonly drifted: readonly RepositoryChanges[];
  /** Repositories whose changes could not be read. */
  readonly failed: readonly RepositoryChanges[];
  /**
   * The one repository that branch, sync, commit and pull request controls act
   * on. Absent while several are pending and none is chosen, and while a
   * repository away from the thread's branch has to be shown.
   */
  readonly active: RepositoryChanges | undefined;
  readonly filter: string | null;
  readonly setFilter: (repositoryId: string | null) => void;
  /** Chooses a repository only until it is committed. */
  readonly pickToCommit: (repositoryId: string) => void;
  /** A commit was made in the active repository. */
  readonly onCommitted: () => void;
  readonly loading: boolean;
}

function hasChanges(status: GitStatusResult | undefined): boolean {
  return (
    status !== undefined &&
    (status.staged.length > 0 ||
      status.unstaged.length > 0 ||
      (status.conflictFiles?.length ?? 0) > 0 ||
      status.mergeInProgress === true)
  );
}

export function useRepositoryReview(
  project: Project,
  repositories: readonly ThreadRepository[],
  isVisible: boolean,
): RepositoryReview {
  const all = useRepositoryChanges(repositories, isVisible);
  const chosen = useProjectRepositoriesStore((state) => state.filters[project.id]);
  const setFilter = useProjectRepositoriesStore((state) => state.setFilter);
  const pickToCommit = useProjectRepositoriesStore((state) => state.pickToCommit);
  const finishCommit = useProjectRepositoriesStore((state) => state.finishCommit);
  const lastCommitted = useProjectRepositoriesStore((state) => state.lastCommitted[project.id]);
  const statusErrors = useProjectRepositoriesStore((state) => state.statusErrors);
  const filtered = all.find((entry) => entry.repository.id === chosen);
  const changed = all.filter((entry) => hasChanges(entry.status));
  const failed = all.filter((entry) => statusErrors[entry.project.id] !== undefined);
  const loading = all.some(
    (entry) => entry.status === undefined && statusErrors[entry.project.id] === undefined,
  );
  const drifted = all.filter((entry) => {
    const branch = repositoryScopeOf(entry.project)?.checkout?.branch;
    return entry.status !== undefined && branch !== undefined && entry.status.branch !== branch;
  });
  const listed = filtered
    ? [filtered]
    : all.filter((entry) => changed.includes(entry) || drifted.includes(entry));
  const usable = all.filter((entry) => !drifted.includes(entry));
  const committed = usable.find((entry) => entry.project.id === lastCommitted);
  const next = committed && hasUnpushedBranch(committed) ? committed : undefined;
  const pending = usable.some((entry) => changed.includes(entry))
    ? usable.filter((entry) => changed.includes(entry))
    : usable.filter(hasCommitsToPush);
  function activeRepository(): RepositoryChanges | undefined {
    if (filtered) return drifted.includes(filtered) ? undefined : filtered;
    if (drifted.length > 0) return undefined;
    // The list offers its push beside the changes of the others.
    if (next) return changed.some((entry) => entry !== next) ? undefined : next;
    if (pending.length > 0) return pending.length === 1 ? pending[0] : undefined;
    return committed ?? all.find((entry) => entry.repository.id === ROOT_REPOSITORY_ID);
  }
  const active = activeRepository();

  // The project's own repository already gets these from the background refresh.
  const detailsKey =
    isVisible && active && repositoryScopeOf(active.project) ? active.project.id : undefined;
  const readDetails = useEffectEvent(() => {
    if (active) void readRepositoryDetails(active.project);
  });
  useEffect(() => {
    if (detailsKey) readDetails();
  }, [detailsKey]);

  return {
    all,
    changed,
    listed,
    drifted,
    pending,
    next,
    failed,
    active,
    filter: filtered?.repository.id ?? null,
    setFilter: (repositoryId) => setFilter(project.id, repositoryId),
    pickToCommit: (repositoryId) => pickToCommit(project.id, repositoryId),
    onCommitted: () => active && finishCommit(project.id, active.repository.id, active.project.id),
    loading,
  };
}
