import {
  ROOT_REPOSITORY_ID,
  type GitBranchListResult,
  type ProjectRepositories,
  type ProjectRepository,
} from "@/shared/contracts";
import {
  localBranchNameFromRef,
  qualifiedRemoteName,
  resolveWorktreeOriginRef,
} from "@/shared/worktreeBaseRef";

/** Above this many repositories the user picks, instead of removing most of them. */
export const MAX_PRESELECTED_REPOSITORIES = 8;

/** Repositories a user can see, the one at the project folder first. */
export function visibleRepositories(
  data: ProjectRepositories | undefined,
): readonly ProjectRepository[] {
  if (!data || data.layout === "single") return [];
  const root = data.layout === "superproject" ? data.repositories.find(isRoot) : undefined;
  const others = data.repositories.filter(
    (repository) => !repository.hidden && !isRoot(repository),
  );
  return root && !root.hidden ? [root, ...others] : others;
}

/**
 * Whether the repository at the project folder is one of equals: the others
 * were added next to it. With repositories found inside it, it only holds them.
 */
export function listsRootRepository(data: ProjectRepositories | undefined): boolean {
  const visible = visibleRepositories(data);
  return visible.some(isRoot) && !visible.some((repository) => repository.source === "found");
}

/** The repositories that pickers and labels name. */
export function choosableRepositories(
  data: ProjectRepositories | undefined,
): readonly ProjectRepository[] {
  const visible = visibleRepositories(data);
  return listsRootRepository(data) ? visible : visible.filter((entry) => !isRoot(entry));
}

/**
 * What a new worktree is made of when these are ticked. A listed root is always
 * part of it, and any root can be used alone.
 */
export function launchRepositories(
  data: ProjectRepositories | undefined,
  selected: readonly string[],
): readonly ProjectRepository[] {
  const picked = choosableRepositories(data).filter(
    (repository) =>
      repository.state === "ready" && (isRoot(repository) || selected.includes(repository.id)),
  );
  return picked.length > 0
    ? picked
    : visibleRepositories(data).filter(
        (repository) => isRoot(repository) && repository.state === "ready",
      );
}

function isRoot(repository: ProjectRepository): boolean {
  return repository.id === ROOT_REPOSITORY_ID;
}

/** Repositories a thread can use, with the one at the project folder if there is one. */
function usableRepositoryCount(data: ProjectRepositories | undefined): number {
  if (!data) return 0;
  const own = data.layout === "superproject" ? 1 : 0;
  return (
    own +
    choosableRepositories(data).filter((entry) => !isRoot(entry) && entry.state === "ready").length
  );
}

export type RepositoryControlKind = "choose" | "branch-only" | "none";

/**
 * Whether the composer offers repositories instead of one branch. A project of
 * separate folders has no checkout of its own, so it can only use worktrees. A
 * plain folder with one repository has nothing to choose and works in place.
 */
export function repositoryControlKind(
  data: ProjectRepositories | undefined,
): RepositoryControlKind {
  if (!data || data.layout === "single") return "none";
  if (data.layout === "separate" || usableRepositoryCount(data) >= 2) return "choose";
  return data.layout === "folder" ? "branch-only" : "none";
}

/**
 * What a new thread starts with: the last thread's repositories, else all of a
 * few. Leaves out the project's own one, which is not the user's to tick.
 */
export function defaultSelection(data: ProjectRepositories): readonly string[] {
  const usable = choosableRepositories(data)
    .filter((repository) => !isRoot(repository) && repository.state === "ready")
    .map((repository) => repository.id);
  // The last thread used the project's own repository alone.
  if (data.lastSelection?.length && data.lastSelection.every((id) => id === ROOT_REPOSITORY_ID)) {
    return [];
  }
  const last = usable.filter((id) => data.lastSelection?.includes(id));
  if (last.length > 0) return last;
  return usable.length <= MAX_PRESELECTED_REPOSITORIES ? usable : [];
}

export type RepositoryBase =
  /** `ref` goes to the host; `name` is what the user reads. */
  | { readonly state: "ready"; readonly name: string; readonly ref: string }
  | { readonly state: "loading"; readonly name: string }
  | { readonly state: "missing"; readonly name: string }
  | { readonly state: "unreadable"; readonly name: string }
  | { readonly state: "none"; readonly name: "" };

/** The branch a status or list names. Undefined for a detached HEAD. */
export function checkedOutBranch(branch: string | undefined): string | undefined {
  return branch && !["HEAD", "detached", "(detached)"].includes(branch) ? branch : undefined;
}

/** The branch a new worktree of this repository starts from. */
export function resolveRepositoryBase(input: {
  repository: ProjectRepository;
  /** Chosen for this thread. */
  chosen: string | undefined;
  branches: GitBranchListResult | undefined;
  hasReadError: boolean;
  currentBranch: string | undefined;
  /** Uncommitted changes can only be copied onto the branch they were made on. */
  withChanges: boolean;
  /** The base branch set for the whole project. Used for its own repository. */
  projectBase?: string | undefined;
}): RepositoryBase {
  const { repository, branches } = input;
  const currentBranch = checkedOutBranch(input.currentBranch);
  if (input.withChanges) {
    return currentBranch
      ? { state: "ready", name: currentBranch, ref: currentBranch }
      : { state: "none", name: "" };
  }
  const list = branches?.branches;
  const has = (wanted: string, name: string) =>
    list?.some(
      (branch) =>
        branch.name === wanted || branch.name === name || qualifiedRemoteName(branch) === wanted,
    ) ?? false;
  // As in a project with one repository, a project setting that is gone is ignored.
  const projectBase =
    input.projectBase && isRoot(repository) && (!list || has(input.projectBase, input.projectBase))
      ? input.projectBase
      : undefined;
  const wanted =
    input.chosen ??
    repository.baseBranch ??
    projectBase ??
    branches?.defaultBranch ??
    currentBranch ??
    "";
  const name = localBranchNameFromRef(wanted, list ?? []);
  if (input.hasReadError && !list) return { state: "unreadable", name };
  if (!list) return { state: "loading", name };
  if (!wanted) return { state: "none", name: "" };
  return has(wanted, name)
    ? { state: "ready", name, ref: resolveWorktreeOriginRef(wanted, list) }
    : { state: "missing", name: wanted };
}

/** As many names as fit, then how many more there are. */
function fitNames(
  names: readonly string[],
  budget = 24,
): { readonly shown: string; readonly rest: number } {
  let shown = names[0] ?? "";
  let count = Math.min(1, names.length);
  for (const name of names.slice(1)) {
    if (shown.length + name.length + 2 > budget) break;
    shown = `${shown}, ${name}`;
    count += 1;
  }
  return { shown, rest: names.length - count };
}

/** `api, web-app +5`. */
export function namesLabel(names: readonly string[], budget?: number): string {
  const { shown, rest } = fitNames(names, budget);
  return rest > 0 ? `${shown} +${rest}` : shown;
}

interface SharedBranch {
  readonly name: string;
  /** How many of the asked repositories have it. */
  readonly count: number;
}

/** Branch names over several repositories, the most common first. */
export function sharedBranches(
  lists: readonly (GitBranchListResult | undefined)[],
): readonly SharedBranch[] {
  const counts = new Map<string, number>();
  for (const list of lists) {
    for (const name of new Set(list?.branches.map((branch) => branch.name))) {
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  return [...counts]
    .map(([name, count]) => ({ name, count }))
    .toSorted((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}
