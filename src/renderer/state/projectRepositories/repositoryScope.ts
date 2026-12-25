import {
  ROOT_REPOSITORY_ID,
  type Project,
  type ProjectLocation,
  type ProjectRepository,
  type WorktreeRepository,
} from "@/shared/contracts";
import { buildWorktreeLocation } from "@/shared/worktree";

/**
 * A repository inside or beside a project, seen as a project of its own.
 *
 * Everything the Git surfaces keep (status, branches, drafts, pull requests,
 * optimistic edits) is keyed by a project id and acts on `project.location`.
 * Giving each repository its own id and location keeps two files with the same
 * path apart and sends every action to the right checkout. The repository at
 * the project folder keeps the project's own id, so nothing changes for it.
 */
interface RepositoryScope {
  readonly owner: Project;
  readonly repositoryId: string;
  /** Set when this is the repository's checkout in a thread's worktree. */
  readonly checkout?: RepositoryCheckout;
}

export interface RepositoryCheckout {
  /** The thread's folder, which holds the checkouts of all its repositories. */
  readonly worktreePath: string;
  readonly branch: string;
  /** Where the thread's branch began. Absent when the host did not record it. */
  readonly baseCommit?: string;
}

type ScopedProject = Project & { readonly repositoryScope: RepositoryScope };

export function repositoryStatusKey(projectId: string, repositoryId: string): string {
  return repositoryId === ROOT_REPOSITORY_ID ? projectId : `${projectId}#repo:${repositoryId}`;
}

export function repositoryProject(owner: Project, repository: ProjectRepository): Project {
  if (repository.id === ROOT_REPOSITORY_ID) return owner;
  const scoped: ScopedProject = {
    ...owner,
    id: repositoryStatusKey(owner.id, repository.id),
    name: repository.name,
    location: repository.location,
    repositoryScope: { owner, repositoryId: repository.id },
  };
  return scoped;
}

/**
 * One repository's checkout in a thread's worktree. Unlike in the project's own
 * folder, the repository at its root gets its own id too: the thread's folder
 * must not be mistaken for the project's.
 */
export function repositoryCheckoutProject(
  owner: Project,
  worktreePath: string,
  repository: WorktreeRepository,
): Project {
  const scoped: ScopedProject = {
    ...owner,
    id: `${owner.id}#tree:${worktreePath}#repo:${repository.repositoryId}`,
    name: repository.name,
    location: repository.location,
    repositoryScope: {
      owner,
      repositoryId: repository.repositoryId,
      checkout: {
        worktreePath,
        branch: repository.branch,
        ...(repository.baseCommit ? { baseCommit: repository.baseCommit } : {}),
      },
    },
  };
  return scoped;
}

/** Set only for a checkout in a worktree and for a repository other than the one at the project folder. */
export function repositoryScopeOf(project: Project): RepositoryScope | undefined {
  return (project as Partial<ScopedProject>).repositoryScope;
}

/** The project that threads, the composer and the file editor know. */
export function owningProject(project: Project): Project {
  return repositoryScopeOf(project)?.owner ?? project;
}

/** The thread folder that threads and the composer know, also for one repository's checkout in it. */
export function owningWorktreePath(
  project: Project,
  worktreePath: string | undefined,
): string | undefined {
  return repositoryScopeOf(project)?.checkout?.worktreePath ?? worktreePath;
}

/** A repository's file as the owning project addresses it: relative inside it, else absolute. */
export function owningProjectPath(project: Project, filePath: string): string {
  const scope = repositoryScopeOf(project);
  if (!scope) return filePath;
  const folder = scope.checkout
    ? buildWorktreeLocation(scope.owner.location, scope.checkout.worktreePath)
    : scope.owner.location;
  return joinRepositoryPath(folder, project.location, filePath);
}

export function joinRepositoryPath(
  owner: ProjectLocation,
  repository: ProjectLocation,
  filePath: string,
): string {
  const root = folderOf(owner);
  const folder = folderOf(repository);
  const same = (a: string, b: string) => sameFolder(owner, a, b);
  const inside = same(folder.slice(0, root.length + 1), `${root}/`);
  const prefix = same(folder, root) ? "" : inside ? folder.slice(root.length + 1) : folder;
  return prefix ? `${prefix}/${filePath}` : filePath;
}

/** Whether `path`, as the host writes it, is this repository's own folder. */
export function isRepositoryFolder(project: Project, path: string): boolean {
  const { location } = project;
  const folder = folderOf(buildWorktreeLocation(location, path));
  return sameFolder(location, folderOf(location), folder);
}

function sameFolder({ kind }: ProjectLocation, a: string, b: string): boolean {
  return kind === "windows" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function folderOf(location: ProjectLocation): string {
  if (location.kind === "wsl") return location.linuxPath.replace(/\/+$/, "");
  const path = location.kind === "windows" ? location.path.replaceAll("\\", "/") : location.path;
  return path.replace(/\/+$/, "");
}
