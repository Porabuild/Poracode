import { msg } from "@lingui/core/macro";
import {
  ROOT_REPOSITORY_ID,
  type CreateRepositoryWorktreeResult,
  type Project,
  type ProjectRepository,
  type RepositorySelection,
  type WorktreeRepository,
} from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { generateWorktreeBranch } from "@/shared/worktreeBranch";
import { i18n } from "@/renderer/i18n/i18n";
import { useGitStore } from "@/renderer/state/gitStore";
import {
  hasKnownRepositories,
  loadProjectRepositories,
  useProjectRepositoriesStore,
} from "@/renderer/state/projectRepositories/projectRepositoriesStore";
import {
  loadRepositoryBranches,
  useRepositoryBranchErrors,
} from "@/renderer/state/projectRepositories/repositoryBranches";
import { repositoryProject } from "@/renderer/state/projectRepositories/repositoryScope";
import {
  defaultSelection,
  launchRepositories,
  repositoryControlKind,
  resolveRepositoryBase,
  type RepositoryBase,
} from "@/renderer/state/projectRepositories/repositorySelection";
import {
  clearRepositoryDraft,
  recordRepositoryFailure,
  repositoryDraft,
  sameLaunch,
  useRepositorySelectionStore,
  type RepositoryLaunchAttempt,
} from "@/renderer/state/projectRepositories/repositorySelectionStore";
import {
  addWorktreeRepositories,
  createRepositoryWorktree,
} from "@/renderer/state/projectRepositories/repositoryWorktreeBridge";
import {
  acceptWorktreeRepositories,
  readWorktreeRepositories,
} from "@/renderer/state/projectRepositories/worktreeRepositoriesStore";
import { isRemoteCommandOutcomeUncertainError } from "./threadCommandOutcomeActions";
import { primeWorktreeGitState, runWorktreeSetupScript } from "./worktreeLaunchActions";

/** Why a repository cannot start a worktree, named by repository. */
function repositoryBaseProblem(name: string, base: RepositoryBase): string | undefined {
  const branch = base.name;
  switch (base.state) {
    case "missing":
      return i18n._(msg`${name}: ${branch} not found`);
    case "unreadable":
      return i18n._(msg`${name}: couldn't read the branches`);
    case "none":
      return i18n._(msg`${name}: choose a branch`);
    default:
      return undefined;
  }
}

/** Base branches of these repositories, read first if needed. Throws, naming the repository. */
export async function resolveSelections(
  project: Project,
  repositories: readonly ProjectRepository[],
  bases: Readonly<Record<string, string>>,
  withChanges: boolean,
): Promise<RepositorySelection[]> {
  const entries = repositories.map((repository) => ({
    repository,
    project: repositoryProject(project, repository),
  }));
  if (!withChanges) await loadRepositoryBranches(entries.map((entry) => entry.project));
  const git = useGitStore.getState();
  const { errors } = useRepositoryBranchErrors.getState();
  return entries.map(({ repository, project: scoped }) => {
    const base = resolveRepositoryBase({
      repository,
      chosen: bases[repository.id],
      branches: git.branches[scoped.id],
      hasReadError: errors[scoped.id] !== undefined,
      currentBranch: git.statuses[scoped.id]?.branch ?? repository.currentBranch,
      withChanges,
      projectBase: project.worktreeBaseBranch,
    });
    if (base.state === "ready") return { repositoryId: repository.id, baseBranch: base.ref };
    const { name } = repository;
    throw new Error(
      repositoryBaseProblem(name, base) ?? i18n._(msg`${name}: couldn't read the branches`),
    );
  });
}

/** Whether it is already known that this launch uses one branch, as it always has. */
export function launchesWithoutRepositories(projectId: string, useWorktree: boolean): boolean {
  const entry = useProjectRepositoriesStore.getState().entries[projectId];
  if (entry?.data) return repositoryControlKind(entry.data) === "none";
  if (entry?.loading) return false;
  // A search that failed must not stop a project that never had several.
  return !useWorktree || !hasKnownRepositories(projectId);
}

type RepositoryLaunchPlan =
  | { readonly kind: "one-branch" }
  | { readonly kind: "main-checkout" }
  | { readonly kind: "worktree"; readonly attempt: RepositoryLaunchAttempt };

/**
 * What a new thread of this project launches in. Waits for a list that is still
 * being read, so a project with repositories never starts as if it had none.
 */
export async function planRepositoryLaunch(
  project: Project,
  input: { useWorktree: boolean; withChanges: boolean },
): Promise<RepositoryLaunchPlan> {
  const read = () => useProjectRepositoriesStore.getState().entries[project.id];
  if (read()?.loading && !read()?.data) await loadProjectRepositories(project.id);
  const isKnown = hasKnownRepositories(project.id);
  if (!read()?.data && input.useWorktree && isKnown) await loadProjectRepositories(project.id);
  const data = read()?.data;
  if (!data) {
    if (!input.useWorktree || !isKnown) return { kind: "one-branch" };
    throw new Error(i18n._(msg`Couldn't look for repositories in this folder.`));
  }
  const kind = repositoryControlKind(data);
  if (kind === "none") return { kind: "one-branch" };
  if (kind === "branch-only" || (!input.useWorktree && data.layout !== "separate")) {
    return { kind: "main-checkout" };
  }
  const draft = repositoryDraft(useRepositorySelectionStore.getState().drafts, project.id);
  const selections = await resolveSelections(
    project,
    launchRepositories(data, draft.selected ?? defaultSelection(data)),
    draft.bases,
    input.withChanges,
  );
  if (selections.length === 0) throw new Error(i18n._(msg`Choose repositories`));
  const attempt =
    draft.attempt && sameLaunch(draft.attempt, selections, input.withChanges)
      ? draft.attempt
      : {
          operationKey: crypto.randomUUID(),
          branch: generateWorktreeBranch(),
          selections,
          withChanges: input.withChanges,
        };
  return { kind: "worktree", attempt };
}

/** Makes the worktrees of a new thread. All of them, or an error and none. */
export async function createThreadRepositoryWorktree(
  project: Project,
  threadId: string,
  attempt: RepositoryLaunchAttempt,
): Promise<CreateRepositoryWorktreeResult> {
  try {
    const result = await createRepositoryWorktree({
      projectId: project.id,
      branch: attempt.branch,
      selections: [...attempt.selections],
      operationKey: attempt.operationKey,
      ...(attempt.withChanges ? { transferUncommitted: true, keepChangesInSource: true } : {}),
    });
    clearRepositoryDraft(project.id);
    acceptWorktreeRepositories(project.id, result.worktreePath, result.repositories);
    // The host now remembers this selection for the next thread.
    if (useProjectRepositoriesStore.getState().entries[project.id]) {
      void loadProjectRepositories(project.id);
    }
    return result;
  } catch (error) {
    recordRepositoryFailure(
      project.id,
      { message: friendlyError(error), threadId },
      isRemoteCommandOutcomeUncertainError(error) ? attempt : undefined,
    );
    throw error;
  }
}

/** Runs each repository's setup script in its checkout, the project's own first. */
function runRepositorySetupScripts(
  project: Project,
  worktreePath: string,
  repositories: readonly WorktreeRepository[],
): void {
  const settings = useProjectRepositoriesStore.getState().entries[project.id]?.data?.repositories;
  const ordered = repositories.toSorted(
    (a, b) =>
      Number(b.repositoryId === ROOT_REPOSITORY_ID) - Number(a.repositoryId === ROOT_REPOSITORY_ID),
  );
  for (const repository of ordered) {
    if (repository.repositoryId === ROOT_REPOSITORY_ID) {
      const script = project.scripts?.setupScript;
      if (script) void runWorktreeSetupScript(project, worktreePath, script);
      continue;
    }
    const script = settings?.find((entry) => entry.id === repository.repositoryId)?.setupScript;
    if (script) void runWorktreeSetupScript(project, worktreePath, script, { repository });
  }
}

export function initializeRepositoryWorktree(
  project: Project,
  worktreePath: string,
  repositories: readonly WorktreeRepository[],
): void {
  void primeWorktreeGitState(project, worktreePath);
  runRepositorySetupScripts(project, worktreePath, repositories);
}

/** Adds repositories to a running thread's folder and sets up only the new ones. */
export async function addRepositoriesToThread(
  project: Project,
  worktreePath: string,
  selections: readonly RepositorySelection[],
  operationKey: string,
): Promise<void> {
  const before = new Set(
    readWorktreeRepositories(project.id, worktreePath)?.map((entry) => entry.repositoryId),
  );
  const repositories = await addWorktreeRepositories({
    projectId: project.id,
    worktreePath,
    selections: [...selections],
    operationKey,
  });
  // The host may answer with the whole set or only with what it added.
  const known = new Map(
    readWorktreeRepositories(project.id, worktreePath)?.map((entry) => [entry.repositoryId, entry]),
  );
  for (const repository of repositories) known.set(repository.repositoryId, repository);
  acceptWorktreeRepositories(project.id, worktreePath, [...known.values()]);
  runRepositorySetupScripts(
    project,
    worktreePath,
    repositories.filter((entry) => !before.has(entry.repositoryId)),
  );
}
