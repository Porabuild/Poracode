import type { FileCheckpointTurn } from "@/shared/contracts";
import { useThreadRepositories } from "@/renderer/hooks/useThreadRepositories";
import { useAppStore } from "@/renderer/state/appStore";
import {
  filesChangedSince,
  groupChangedFiles,
  savedRepositoryIds,
  type RepositoryChangedFiles,
} from "@/renderer/state/projectRepositories/checkpointRepositories";
import { useProject } from "@/renderer/state/useThread";

const NO_ITEMS: readonly string[] = [];
const NO_TURNS: Readonly<Record<string, FileCheckpointTurn>> = {};

interface RewindRepositories {
  /** Repositories a rewind puts files back in. */
  readonly restored: readonly RepositoryChangedFiles[];
  /** Names of the thread's repositories that the checkpoint does not hold. */
  readonly leftAsIs: string;
}

const NOTHING: RewindRepositories = { restored: [], leftAsIs: "" };

/** What a rewind does to each repository. Nothing for a project with one repository. */
export function useRewindRepositories(input: {
  threadId: string;
  checkpointItemId: string | undefined;
  projectId: string | undefined;
  worktreePath: string | undefined;
}): RewindRepositories {
  const { threadId, checkpointItemId } = input;
  // Nothing is looked up until the dialog names a checkpoint.
  const projectId = checkpointItemId ? input.projectId : undefined;
  const project = useProject(projectId);
  const { isMulti, repositories } = useThreadRepositories(projectId, input.worktreePath);
  const itemIds = useAppStore((state) =>
    isMulti ? (state.runtimeItemIdsByThread[threadId] ?? NO_ITEMS) : NO_ITEMS,
  );
  const turns = useAppStore((state) =>
    isMulti ? (state.fileCheckpointTurnsByThread[threadId] ?? NO_TURNS) : NO_TURNS,
  );
  const checkpoint = useAppStore((state) =>
    isMulti && checkpointItemId
      ? state.fileCheckpointsByThread[threadId]?.[checkpointItemId]
      : undefined,
  );
  if (!isMulti || !checkpointItemId || !project) return NOTHING;
  const saved = savedRepositoryIds(checkpoint);
  const current = repositories.map((entry) => entry.repository);
  const changed = groupChangedFiles(
    filesChangedSince(itemIds, turns, checkpointItemId),
    current,
    project.name,
  );
  if (!saved) return { restored: changed, leftAsIs: "" };
  return {
    restored: changed.filter((entry) => saved.includes(entry.repositoryId)),
    leftAsIs: current
      .filter((repository) => !repository.hidden && !saved.includes(repository.id))
      .map((repository) => repository.name)
      .join(", "),
  };
}
