import { create } from "zustand";
import { mapWithConcurrency } from "@/shared/concurrency";
import type { Project } from "@/shared/contracts";
import { readBridge } from "@/renderer/bridge";
import { useGitStore } from "@/renderer/state/gitStore";

const MAX_CONCURRENT_BRANCH_READS = 3;

/** Branch lists that could not be read, by the repository's status key. */
export const useRepositoryBranchErrors = create<{ errors: Record<string, unknown> }>(() => ({
  errors: {},
}));

const pending = new Map<string, Promise<void>>();

function setError(key: string, error: unknown): void {
  useRepositoryBranchErrors.setState((state) => {
    if (state.errors[key] === error) return state;
    const { [key]: _previous, ...rest } = state.errors;
    return { errors: error === undefined ? rest : { ...rest, [key]: error } };
  });
}

function readBranches(project: Project): Promise<void> {
  const running = pending.get(project.id);
  if (running) return running;
  const run = readBridge()
    .gitListBranches({ projectLocation: project.location, includeRemote: true })
    .then(
      (branches) => {
        useGitStore.getState().setBranches(project.id, branches);
        setError(project.id, undefined);
      },
      (error: unknown) => setError(project.id, error),
    )
    .finally(() => pending.delete(project.id));
  pending.set(project.id, run);
  return run;
}

/**
 * Branch lists of these repositories, a few at a time. Lists that are already
 * there are kept unless `refresh` is set. Never rejects: see the errors store.
 */
export async function loadRepositoryBranches(
  repositories: readonly Project[],
  options: { refresh?: boolean } = {},
): Promise<void> {
  const known = useGitStore.getState().branches;
  await mapWithConcurrency(
    repositories.filter((project) => options.refresh || known[project.id] === undefined),
    MAX_CONCURRENT_BRANCH_READS,
    readBranches,
  );
}

export function __resetRepositoryBranchesForTest(): void {
  pending.clear();
  useRepositoryBranchErrors.setState({ errors: {} });
}
