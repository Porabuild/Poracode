import {
  findWorkAtRisk,
  mayHoldRepositories,
  needsAttention,
  resolveMayHoldRepositories,
  type WorktreeAtRisk,
  type WorktreeToRemove,
} from "@/renderer/state/projectRepositories/worktreeRemoval";
import { loadWorktreeRepositories } from "@/renderer/state/projectRepositories/worktreeRepositoriesStore";
import { useWorktreeDeleteStore } from "@/renderer/state/worktreeDeleteStore";
import { resolveWorktreeBranch, worktreeLabel } from "@/renderer/utils/gitHelpers";
import { deleteWorktreeGroup } from "./worktreeActions";

const checking = new Set<string>();

/**
 * Runs a removal that nothing else confirms, or asks when it would lose work in
 * a worktree with several repositories or that could not be checked. For one
 * known to hold a single repository, the host refuses and the user is asked then.
 */
export function removeUnlessAtRisk(
  worktrees: readonly WorktreeToRemove[],
  remove: () => void,
  ask: (atRisk: readonly WorktreeAtRisk[]) => void,
): void {
  const candidates = worktrees.filter(
    (entry) => mayHoldRepositories(entry.projectId, entry.worktreePath) !== false,
  );
  if (candidates.length === 0) {
    remove();
    return;
  }
  const key = JSON.stringify(candidates.map((entry) => [entry.projectId, entry.worktreePath]));
  if (checking.has(key)) return;
  checking.add(key);
  void Promise.all(
    candidates.map(async ({ projectId, worktreePath }): Promise<WorktreeAtRisk[]> => {
      if (!(await resolveMayHoldRepositories(projectId, worktreePath))) return [];
      const findings = await findWorkAtRisk(projectId, worktreePath);
      return needsAttention(findings) ? [{ projectId, worktreePath, ...findings }] : [];
    }),
  )
    .then((found) => {
      const atRisk = found.flat();
      if (atRisk.length > 0) ask(atRisk);
      else remove();
    })
    .finally(() => checking.delete(key));
}

/**
 * Removes a worktree and its threads. One with several repositories is confirmed
 * first, any other only if the host refuses because of unsaved work.
 */
export async function requestWorktreeGroupRemoval(
  projectId: string,
  worktreePath: string,
  threadIds: string[],
): Promise<void> {
  const mayHold =
    mayHoldRepositories(projectId, worktreePath) ??
    (await resolveMayHoldRepositories(projectId, worktreePath));
  if (!mayHold) {
    deleteWorktreeGroup(projectId, worktreePath, threadIds);
    return;
  }
  // Only the host knows the branch of a worktree without a thread.
  if (!resolveWorktreeBranch(projectId, worktreePath)) {
    await loadWorktreeRepositories(projectId, worktreePath);
  }
  useWorktreeDeleteStore.getState().setDialog({
    kind: "worktree",
    projectId,
    worktreePath,
    worktreeBranch: worktreeLabel(projectId, worktreePath),
    threadIds,
  });
}
