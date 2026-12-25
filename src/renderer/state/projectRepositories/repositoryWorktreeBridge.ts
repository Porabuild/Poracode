import type {
  AddWorktreeRepositoriesPayload,
  CreateProjectFromFoldersPayload,
  CreateRepositoryWorktreePayload,
  CreateRepositoryWorktreeResult,
  InspectWorktreeRemovalPayload,
  ListWorktreeRepositoriesPayload,
  MoveThreadToRepositoryWorktreePayload,
  MoveThreadToRepositoryWorktreeResult,
  Project,
  ProjectLocation,
  RestoreRepositoryBranchPayload,
  WorktreeRemovalRepository,
  WorktreeRepository,
} from "@/shared/contracts";
import { createProjectFromFoldersResultSchema } from "@/shared/contracts";
import { readBridge } from "@/renderer/bridge";
import { useAppStore } from "@/renderer/state/appStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";

/** Every call to the host about worktrees with several repositories. */

/** The host does not know which paired connection a client reached it through. */
export function withRemoteServer(
  project: Project | undefined,
  location: ProjectLocation,
): ProjectLocation {
  const remoteServerId = project?.location.remoteServerId ?? project?.remoteServerId;
  return remoteServerId ? { ...location, remoteServerId } : location;
}

function owned(projectId: string, repository: WorktreeRepository): WorktreeRepository {
  const project = useAppStore.getState().projects.find((entry) => entry.id === projectId);
  return { ...repository, location: withRemoteServer(project, repository.location) };
}

export async function listWorktreeRepositories(
  payload: ListWorktreeRepositoriesPayload,
): Promise<WorktreeRepository[]> {
  const repositories = await readBridge().listWorktreeRepositories(payload);
  return repositories.map((repository) => owned(payload.projectId, repository));
}

export async function createRepositoryWorktree(
  payload: CreateRepositoryWorktreePayload,
): Promise<CreateRepositoryWorktreeResult> {
  const result = await readBridge().createRepositoryWorktree(payload);
  return {
    ...result,
    repositories: result.repositories.map((repository) => owned(payload.projectId, repository)),
  };
}

export async function addWorktreeRepositories(
  payload: AddWorktreeRepositoriesPayload,
): Promise<WorktreeRepository[]> {
  const repositories = await readBridge().addWorktreeRepositories(payload);
  return repositories.map((repository) => owned(payload.projectId, repository));
}

export function inspectWorktreeRemoval(
  payload: InspectWorktreeRemovalPayload,
): Promise<WorktreeRemovalRepository[]> {
  return readBridge().inspectWorktreeRemoval(payload);
}

export async function restoreRepositoryBranch(
  payload: RestoreRepositoryBranchPayload,
): Promise<WorktreeRepository> {
  return owned(payload.projectId, await readBridge().restoreRepositoryBranch(payload));
}

export function moveThreadToRepositoryWorktree(
  payload: MoveThreadToRepositoryWorktreePayload,
): Promise<MoveThreadToRepositoryWorktreeResult> {
  return readBridge().moveThreadToRepositoryWorktree(payload);
}

/**
 * A new project has no id to route by, so a paired machine is named by its
 * connection. The returned project carries that machine's own id.
 */
export async function createProjectFromFolders(
  payload: CreateProjectFromFoldersPayload,
  connectionKey?: string,
): Promise<Project> {
  if (!connectionKey) return readBridge().createProjectFromFolders(payload);
  const result = await useRemoteServersStore
    .getState()
    .withClient(connectionKey, (client) =>
      client.callRemoteProcedure("createProjectFromFolders", payload),
    );
  return createProjectFromFoldersResultSchema.parse(result);
}
