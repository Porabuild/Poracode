import { useEffect, useEffectEvent } from "react";
import { useShallow } from "zustand/shallow";
import {
  ROOT_REPOSITORY_ID,
  type Project,
  type ProjectRepositories,
  type ProjectRepository,
} from "@/shared/contracts";
import { useGitStore } from "@/renderer/state/gitStore";
import {
  loadRepositoryBranches,
  useRepositoryBranchErrors,
} from "@/renderer/state/projectRepositories/repositoryBranches";
import { useProjectRepositoriesStore } from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import { repositoryProject } from "@/renderer/state/projectRepositories/repositoryScope";
import {
  choosableRepositories,
  launchRepositories,
  resolveRepositoryBase,
  visibleRepositories,
  type RepositoryBase,
} from "@/renderer/state/projectRepositories/repositorySelection";

export interface RepositoryChoice {
  readonly repository: ProjectRepository;
  /** The repository in the project's own folder. */
  readonly project: Project;
  readonly isSelected: boolean;
  /** The project's own repository: part of every thread, but with a base to choose. */
  readonly isRequired: boolean;
  /** Already in the thread, on this branch. Cannot be taken out. */
  readonly lockedBranch?: string;
  readonly base: RepositoryBase;
}

/** A repository that is on disk and can be put into a thread. */
export function isUsable(choice: RepositoryChoice): boolean {
  return choice.repository.state === "ready";
}

/**
 * Selected repositories without a base branch to start from. A list that could
 * not be read is no missing choice: starting the thread reads it again.
 */
export function blockedChoices(choices: readonly RepositoryChoice[]): readonly RepositoryChoice[] {
  return choices.filter(
    (choice) =>
      choice.isSelected && (choice.base.state === "missing" || choice.base.state === "none"),
  );
}

export function unreadableChoices(
  choices: readonly RepositoryChoice[],
): readonly RepositoryChoice[] {
  return choices.filter((choice) => choice.isSelected && choice.base.state === "unreadable");
}

/**
 * The project's repositories with what a new worktree would start from. Reads
 * branch lists only for the selected ones: a project can have a hundred.
 */
export function useRepositoryChoices(input: {
  project: Project;
  repositories: readonly ProjectRepository[];
  selected: readonly string[];
  bases: Readonly<Record<string, string>>;
  withChanges?: boolean;
  /** Repositories already in the thread, with the branch each is on. */
  locked?: ReadonlyMap<string, string>;
}): readonly RepositoryChoice[] {
  const { project, repositories, selected, bases, withChanges = false, locked } = input;
  const entries = repositories.map((repository) => ({
    repository,
    project: repositoryProject(project, repository),
  }));
  const lists = useGitStore(
    useShallow((state) => entries.map((entry) => state.branches[entry.project.id])),
  );
  const branches = useGitStore(
    useShallow((state) => entries.map((entry) => state.statuses[entry.project.id]?.branch)),
  );
  const errors = useRepositoryBranchErrors((state) => state.errors);
  const isSelected = (id: string) => selected.includes(id) && !locked?.has(id);

  const loadKey = withChanges
    ? ""
    : entries
        .filter((entry) => isSelected(entry.repository.id) && entry.repository.state === "ready")
        .map((entry) => entry.project.id)
        .join("\n");
  // A new answer about the project also means that its host can be reached again.
  const answer = useProjectRepositoriesStore((state) => state.entries[project.id]?.data);
  const load = useEffectEvent(() => {
    const wanted = new Set(loadKey.split("\n"));
    void loadRepositoryBranches(
      entries.flatMap((entry) => (wanted.has(entry.project.id) ? [entry.project] : [])),
    );
  });
  useEffect(() => {
    if (loadKey && answer) load();
  }, [loadKey, answer]);

  return entries.map((entry, index) => {
    const { repository } = entry;
    const lockedBranch = locked?.get(repository.id);
    return {
      ...entry,
      isSelected: isSelected(repository.id),
      isRequired: repository.id === ROOT_REPOSITORY_ID,
      ...(lockedBranch !== undefined ? { lockedBranch } : {}),
      base: resolveRepositoryBase({
        repository,
        chosen: bases[repository.id],
        branches: lists[index],
        hasReadError: errors[entry.project.id] !== undefined,
        currentBranch: branches[index] ?? repository.currentBranch,
        withChanges,
        projectBase: project.worktreeBaseBranch,
      }),
    };
  });
}

export interface LaunchChoices {
  /** The project's repositories, with its own one first. */
  readonly all: readonly RepositoryChoice[];
  /** What the picker lists. */
  readonly listed: readonly RepositoryChoice[];
  /** What a new worktree is made of, which can be more than what is ticked. */
  readonly used: readonly RepositoryChoice[];
}

/** The choices of a worktree that is still to be made. */
export function useLaunchChoices(input: {
  project: Project;
  data: ProjectRepositories | undefined;
  selected: readonly string[];
  bases: Readonly<Record<string, string>>;
  withChanges: boolean;
}): LaunchChoices {
  const { data, selected, ...rest } = input;
  const all = useRepositoryChoices({
    ...rest,
    repositories: visibleRepositories(data),
    selected: launchRepositories(data, selected).map((repository) => repository.id),
  });
  const listed = new Set(choosableRepositories(data).map((repository) => repository.id));
  return {
    all,
    listed: all.filter((choice) => listed.has(choice.repository.id)),
    used: all.filter((choice) => choice.isSelected),
  };
}
