import {
  ROOT_REPOSITORY_ID,
  type FileCheckpointChangedFile,
  type FileCheckpointTurn,
  type ProjectRepository,
} from "@/shared/contracts";

/** Absent for a file of the project's own repository. */
function changedFileRepositoryId(file: FileCheckpointChangedFile): string {
  return file.repositoryId ?? ROOT_REPOSITORY_ID;
}

export interface RepositoryChangedFiles {
  readonly repositoryId: string;
  readonly name: string;
  readonly files: readonly FileCheckpointChangedFile[];
}

/** Files by repository, in the project's order. A path repeated in one repository counts once. */
export function groupChangedFiles(
  files: readonly FileCheckpointChangedFile[],
  repositories: readonly ProjectRepository[],
  projectName: string,
): readonly RepositoryChangedFiles[] {
  const groups = new Map<string, Map<string, FileCheckpointChangedFile>>();
  for (const file of files) {
    const id = changedFileRepositoryId(file);
    const group = groups.get(id) ?? new Map<string, FileCheckpointChangedFile>();
    groups.set(id, group.set(file.path, file));
  }
  const known = new Map(
    repositories.map((repository, index) => [repository.id, { repository, index }]),
  );
  const order = (id: string) => known.get(id)?.index ?? Number.MAX_SAFE_INTEGER;
  return [...groups]
    .toSorted(([a], [b]) => order(a) - order(b))
    .map(([repositoryId, group]) => ({
      repositoryId,
      // A repository taken out of the project since then has only its id left.
      name:
        known.get(repositoryId)?.repository.name ??
        (repositoryId === ROOT_REPOSITORY_ID ? projectName : repositoryId),
      files: [...group.values()],
    }));
}

/** Repositories saved at this checkpoint. Undefined when the host does not say. */
export function savedRepositoryIds(
  turns: Readonly<Record<string, FileCheckpointTurn>>,
  checkpointItemId: string,
): readonly string[] | undefined {
  return Object.values(turns).find((turn) => turn.baseCheckpointItemId === checkpointItemId)
    ?.baseRepositoryIds;
}

/** Files changed by the turns that a rewind to `checkpointItemId` undoes. */
export function filesChangedSince(
  itemIds: readonly string[],
  turns: Readonly<Record<string, FileCheckpointTurn>>,
  checkpointItemId: string,
): readonly FileCheckpointChangedFile[] {
  const position = new Map(itemIds.map((id, index) => [id, index]));
  const start = position.get(checkpointItemId);
  if (start === undefined) return [];
  return Object.values(turns).flatMap((turn) =>
    (position.get(turn.baseCheckpointItemId) ?? -1) >= start ? turn.changedFiles : [],
  );
}
