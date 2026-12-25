import type { ConfirmedRepositoryWork, WorktreeRemovalRepository } from "@/shared/contracts";
import {
  hasKnownRepositories,
  loadProjectRepositories,
  useProjectRepositoriesStore,
} from "./projectRepositoriesStore";
import { inspectWorktreeRemoval } from "./repositoryWorktreeBridge";
import { hasSeveralRepositories, useWorktreeRepositoriesStore } from "./worktreeRepositoriesStore";

/** What a removal would lose. A failed check is never the same as nothing. */
export interface WorktreeRemovalFindings {
  /** Only repositories with work that is nowhere else. */
  readonly atRisk: readonly WorktreeRemovalRepository[];
  /** Repositories without such work whose folder stays. No reason to ask by itself. */
  readonly kept?: readonly WorktreeRemovalRepository[];
  /** Every folder and branch stays, so only the threads go. */
  readonly keepsAll?: true;
  readonly failure?: {
    /** The repository that could not be checked, if the host named one. */
    readonly repositoryName?: string;
  };
}

export interface WorktreeToRemove {
  readonly projectId: string;
  readonly worktreePath: string;
}

export interface WorktreeAtRisk extends WorktreeToRemove, WorktreeRemovalFindings {}

/** The user has read which work a removal would lose, and still wants it. */
export interface RepositoryWorkConsent {
  /** Exactly the counts that were on screen. The host refuses if there is more by then. */
  readonly confirmedRepositoryWork?: ConfirmedRepositoryWork;
}

/** What confirming a dialog that shows `findings` agrees to. A failed check shows no list. */
export function consentTo(findings: WorktreeRemovalFindings): RepositoryWorkConsent {
  return findings.failure === undefined && findings.atRisk.length > 0
    ? {
        confirmedRepositoryWork: findings.atRisk.map(({ repositoryId, uncommitted, unpushed }) => ({
          repositoryId,
          uncommitted,
          unpushed,
        })),
      }
    : {};
}

/** Whether a worktree may hold several repositories. Undefined until the project was searched. */
export function mayHoldRepositories(projectId: string, worktreePath: string): boolean | undefined {
  const { entries } = useWorktreeRepositoriesStore.getState();
  if (hasSeveralRepositories(entries, projectId, worktreePath)) return true;
  if (hasKnownRepositories(projectId)) return true;
  const entry = useProjectRepositoriesStore.getState().entries[projectId];
  return entry && (entry.data || !entry.loading) ? false : undefined;
}

export async function resolveMayHoldRepositories(
  projectId: string,
  worktreePath: string,
): Promise<boolean> {
  const known = mayHoldRepositories(projectId, worktreePath);
  if (known !== undefined) return known;
  await loadProjectRepositories(projectId);
  return mayHoldRepositories(projectId, worktreePath) ?? false;
}

export async function findWorkAtRisk(
  projectId: string,
  worktreePath: string,
): Promise<WorktreeRemovalFindings> {
  try {
    const repositories = await inspectWorktreeRemoval({ projectId, worktreePath });
    const hasWork = (entry: WorktreeRemovalRepository) =>
      entry.uncommitted > 0 || entry.unpushed > 0;
    const kept = repositories.filter((entry) => entry.kept && !hasWork(entry));
    return {
      atRisk: repositories.filter(hasWork),
      ...(kept.length > 0 ? { kept } : {}),
      ...(repositories.length > 0 && repositories.every((entry) => entry.kept)
        ? { keepsAll: true as const }
        : {}),
    };
  } catch (error) {
    console.error("[git] could not inspect a worktree before removal", error);
    const repositoryName = uncheckedRepository(projectId, error);
    return { atRisk: [], failure: repositoryName === undefined ? {} : { repositoryName } };
  }
}

/** The host starts this message with the name of the repository it could not read. */
function uncheckedRepository(projectId: string, error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : "";
  return useProjectRepositoriesStore
    .getState()
    .entries[projectId]?.data?.repositories.map((repository) => repository.name)
    .find((name) => message.includes(`${name} could not be checked`));
}

export function needsAttention(findings: WorktreeRemovalFindings): boolean {
  return findings.failure !== undefined || findings.atRisk.length > 0;
}
