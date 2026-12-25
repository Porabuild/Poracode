import { useEffect, useEffectEvent } from "react";
import { useShallow } from "zustand/shallow";
import {
  ROOT_REPOSITORY_ID,
  type GitStatusResult,
  type Project,
  type ProjectRepositories,
  type ProjectRepository,
  type WorktreeRepository,
} from "@/shared/contracts";
import {
  repositoryCheckoutProject,
  repositoryProject,
} from "@/renderer/state/projectRepositories/repositoryScope";
import {
  listsRootRepository,
  visibleRepositories,
} from "@/renderer/state/projectRepositories/repositorySelection";
import { watchRepositoryStatuses } from "@/renderer/state/projectRepositories/repositoryStatuses";
import {
  ensureWorktreeRepositories,
  loadWorktreeRepositories,
  useWorktreeRepositoriesStore,
  worktreeRepositoriesKey,
} from "@/renderer/state/projectRepositories/worktreeRepositoriesStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { useProject } from "@/renderer/state/useThread";
import { useProjectRepositories } from "./useProjectRepositories";

export interface ThreadRepository {
  readonly repository: ProjectRepository;
  /** Pass this to the Git surfaces instead of the thread's project. */
  readonly project: Project;
}

export interface ThreadRepositories {
  /** False for a single-repository project and for a worktree of only its root. */
  readonly isMulti: boolean;
  /** The project folder itself is not a repository, so Git must not be set up there. */
  readonly isFolder: boolean;
  /** Repositories that are on disk. Empty unless `isMulti`. */
  readonly repositories: readonly ThreadRepository[];
  /** Those that a label names: without a root that only holds the others. */
  readonly named: readonly ThreadRepository[];
  readonly loading: boolean;
  readonly error: unknown;
  readonly retry: () => void;
}

const NONE: readonly ThreadRepository[] = [];

function namedRepositories(
  repositories: readonly ThreadRepository[],
  data: ProjectRepositories | undefined,
): readonly ThreadRepository[] {
  return listsRootRepository(data)
    ? repositories
    : repositories.filter((entry) => entry.repository.id !== ROOT_REPOSITORY_ID);
}

/**
 * Which repositories a thread works in: its project's own ones, or the set
 * checked out in its worktree. The one place the client answers this.
 */
export function useThreadRepositories(
  projectId: string | undefined,
  worktreePath: string | undefined,
): ThreadRepositories {
  const project = useProject(projectId);
  const list = useProjectRepositories(projectId);
  const { data } = list;
  const worktree = useWorktreeRepositories(projectId, worktreePath, data);
  if (worktreePath) {
    return {
      ...worktreeThreadRepositories(project, worktreePath, data, worktree.data),
      loading: list.loading || worktree.loading,
      error: worktree.error ?? list.error,
      retry: () => {
        list.retry();
        worktree.retry();
      },
    };
  }
  const visible = visibleRepositories(data);
  const isFolder = data?.layout === "folder" || data?.layout === "separate";
  const isMulti =
    project !== undefined &&
    (isFolder || visible.some((repository) => repository.id !== ROOT_REPOSITORY_ID));
  const repositories = isMulti
    ? visible.flatMap((repository) =>
        repository.state === "ready"
          ? [{ repository, project: repositoryProject(project, repository) }]
          : [],
      )
    : NONE;
  return {
    isMulti,
    isFolder,
    repositories,
    named: namedRepositories(repositories, data),
    loading: list.loading,
    error: list.error,
    retry: list.retry,
  };
}

/** The repositories checked out in a worktree. Nothing is asked for a single-repository project. */
export function useWorktreeRepositories(
  projectId: string | undefined,
  worktreePath: string | undefined,
  project: ProjectRepositories | undefined,
): {
  readonly data: readonly WorktreeRepository[] | undefined;
  readonly loading: boolean;
  readonly error: unknown;
  readonly retry: () => void;
} {
  const applies = projectId && worktreePath && project && project.layout !== "single";
  const entry = useWorktreeRepositoriesStore((state) =>
    applies ? state.entries[worktreeRepositoriesKey(projectId, worktreePath)] : undefined,
  );
  useEffect(() => {
    if (applies) ensureWorktreeRepositories(projectId, worktreePath, project);
  }, [applies, project, projectId, worktreePath]);
  return {
    data: entry?.data,
    loading: Boolean(applies) && (entry === undefined || entry.loading),
    error: entry?.error,
    retry: () => {
      if (applies) void loadWorktreeRepositories(projectId, worktreePath);
    },
  };
}

function worktreeThreadRepositories(
  project: Project | undefined,
  worktreePath: string,
  list: ProjectRepositories | undefined,
  checkouts: readonly WorktreeRepository[] | undefined,
): Pick<ThreadRepositories, "isMulti" | "isFolder" | "repositories" | "named"> {
  // A worktree of only the project's own repository works as it always has.
  const isMulti =
    project !== undefined &&
    (checkouts?.some((checkout) => checkout.repositoryId !== ROOT_REPOSITORY_ID) ?? false);
  if (!isMulti || !checkouts) {
    return { isMulti: false, isFolder: false, repositories: NONE, named: NONE };
  }
  const isRoot = (checkout: WorktreeRepository) => checkout.repositoryId === ROOT_REPOSITORY_ID;
  const repositories = checkouts
    .filter((checkout) => checkout.state === "ready")
    .toSorted((a, b) => Number(isRoot(b)) - Number(isRoot(a)))
    .map((checkout): ThreadRepository => ({
      repository: {
        ...(list?.repositories.find((entry) => entry.id === checkout.repositoryId) ?? {
          source: "found",
          submodule: false,
          hidden: false,
        }),
        id: checkout.repositoryId,
        name: checkout.name,
        location: checkout.location,
        state: "ready",
      },
      project: repositoryCheckoutProject(project, worktreePath, checkout),
    }));
  return {
    isMulti,
    isFolder: !checkouts.some(isRoot),
    repositories,
    named: namedRepositories(repositories, list),
  };
}

export interface RepositoryChanges extends ThreadRepository {
  readonly status: GitStatusResult | undefined;
}

/** Statuses of these repositories, kept current while `enabled`. */
export function useRepositoryChanges(
  repositories: readonly ThreadRepository[],
  enabled: boolean,
  options: { isPassive?: boolean } = {},
): readonly RepositoryChanges[] {
  const statuses = useGitStore(
    useShallow((state) => repositories.map((entry) => state.statuses[entry.project.id])),
  );
  // Restart only when the set itself changes, not on every edit to its settings.
  const watchKey = enabled
    ? JSON.stringify(repositories.map((entry) => [entry.project.id, entry.project.location]))
    : "";
  const watch = useEffectEvent(() =>
    watchRepositoryStatuses(
      repositories.map((entry) => entry.project),
      options,
    ),
  );
  useEffect(() => (watchKey ? watch() : undefined), [watchKey]);
  return repositories.map((entry, index) => ({ ...entry, status: statuses[index] }));
}

export function changedFileCount(status: GitStatusResult | undefined): number {
  if (!status) return 0;
  // A file with staged and unstaged edits is one changed file.
  return new Set(
    [...status.staged, ...status.unstaged, ...(status.conflictFiles ?? [])].map(
      (file) => file.path,
    ),
  ).size;
}
