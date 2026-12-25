import { ROOT_REPOSITORY_ID } from "@/shared/contracts";
import { useProjectRepositories } from "@/renderer/hooks/useProjectRepositories";
import {
  useThreadRepositories,
  useWorktreeRepositories,
} from "@/renderer/hooks/useThreadRepositories";
import { repositoryScopeOf } from "@/renderer/state/projectRepositories/repositoryScope";
import {
  namesLabel,
  repositoryControlKind,
} from "@/renderer/state/projectRepositories/repositorySelection";

export interface WorktreeControl {
  readonly names: string;
  /** Repositories already in the worktree, with the branch each is on. */
  readonly locked: ReadonlyMap<string, string | undefined>;
}

/**
 * What the repository control of a worktree shows. Undefined for a project with
 * one repository, and until it is known what the worktree holds.
 */
export function useWorktreeControl(
  projectId: string | undefined,
  worktreePath: string | undefined,
): WorktreeControl | undefined {
  const { data } = useProjectRepositories(projectId);
  const thread = useThreadRepositories(projectId, worktreePath);
  const checkouts = useWorktreeRepositories(projectId, worktreePath, data).data;
  if (thread.isMulti) {
    return {
      names: namesLabel(thread.named.map((entry) => entry.repository.name)),
      locked: new Map(
        thread.repositories.map((entry) => [
          entry.repository.id,
          repositoryScopeOf(entry.project)?.checkout?.branch,
        ]),
      ),
    };
  }
  // A worktree of only the project's own repository can still get others.
  const root = data?.repositories.find((repository) => repository.id === ROOT_REPOSITORY_ID);
  if (!checkouts || !root || data?.layout !== "superproject") return undefined;
  if (repositoryControlKind(data) !== "choose") return undefined;
  const branch = checkouts.find((entry) => entry.repositoryId === ROOT_REPOSITORY_ID)?.branch;
  return { names: root.name, locked: new Map([[ROOT_REPOSITORY_ID, branch]]) };
}
