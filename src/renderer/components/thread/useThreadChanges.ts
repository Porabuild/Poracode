import { useShallow } from "zustand/shallow";
import {
  useRepositoryChanges,
  useThreadRepositories,
  type RepositoryChanges,
} from "@/renderer/hooks/useThreadRepositories";
import { useGitStore } from "@/renderer/state/gitStore";

interface ThreadChanges {
  readonly insertions: number;
  readonly deletions: number;
  /** Repositories with changed lines. Empty for a project with one repository. */
  readonly repositories: readonly RepositoryChanges[];
}

/** Changed lines in a thread's checkout, over all of its repositories. */
export function useThreadChanges(
  projectId: string | undefined,
  worktreePath: string | undefined,
): ThreadChanges {
  const threadRepositories = useThreadRepositories(projectId, worktreePath);
  const changes = useRepositoryChanges(threadRepositories.repositories, threadRepositories.isMulti);
  const own = useGitStore(
    useShallow((state) => {
      const status = !projectId
        ? undefined
        : worktreePath
          ? state.worktreeStatuses[worktreePath]
          : state.statuses[projectId];
      return {
        insertions: status?.totalInsertions ?? 0,
        deletions: status?.totalDeletions ?? 0,
      };
    }),
  );
  if (!threadRepositories.isMulti) return { ...own, repositories: [] };
  const sum = (read: (entry: RepositoryChanges) => number | undefined) =>
    changes.reduce((total, entry) => total + (read(entry) ?? 0), 0);
  return {
    insertions: sum((entry) => entry.status?.totalInsertions),
    deletions: sum((entry) => entry.status?.totalDeletions),
    repositories: changes.filter(
      ({ status }) => status && (status.totalInsertions > 0 || status.totalDeletions > 0),
    ),
  };
}
