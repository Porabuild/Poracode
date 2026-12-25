import { ROOT_REPOSITORY_ID } from "@/shared/contracts";
import {
  hasKnownRepositories,
  useProjectRepositoriesStore,
} from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import { visibleRepositories } from "@/renderer/state/projectRepositories/repositorySelection";
import {
  hasSeveralRepositories,
  useWorktreeRepositoriesStore,
} from "@/renderer/state/projectRepositories/worktreeRepositoriesStore";

/**
 * Whether a push or pull of this checkout has to say which repository it means.
 * Answers from what is already known and asks the host nothing.
 */
export function useHasSeveralRepositories(
  projectId: string,
  worktreePath: string | undefined,
): boolean {
  const inProject = useProjectRepositoriesStore((state) => {
    const data = state.entries[projectId]?.data;
    if (!data) return hasKnownRepositories(projectId);
    if (data.layout === "folder" || data.layout === "separate") return true;
    return visibleRepositories(data).some((repository) => repository.id !== ROOT_REPOSITORY_ID);
  });
  const inWorktree = useWorktreeRepositoriesStore((state) =>
    hasSeveralRepositories(state.entries, projectId, worktreePath),
  );
  return worktreePath ? inWorktree : inProject;
}
