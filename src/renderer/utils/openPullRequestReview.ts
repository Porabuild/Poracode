import { resolvePrKey } from "@/renderer/state/gitSelectors";
import { useGitStore } from "@/renderer/state/gitStore";
import { usePanelStore } from "@/renderer/state/panelStore";

/**
 * Opens a pull request of a project by number. The checkout's own row holds only the
 * pull request of its branch, so any other one (a stack layer, a linked pull request)
 * loads into a row of its own; sharing the branch row would never finish loading.
 */
export function openPullRequestReview(input: {
  projectId: string;
  worktreePath?: string | undefined;
  prNumber: number;
}): void {
  const { projectId, worktreePath, prNumber } = input;
  const branchPr = useGitStore.getState().prData[resolvePrKey(projectId, worktreePath)];
  usePanelStore.getState().setPrReviewContext(
    branchPr?.number === prNumber
      ? { projectId, ...(worktreePath ? { worktreePath } : {}), prNumber }
      : {
          projectId,
          prNumber,
          prKey: `__review:${projectId}#${prNumber}`,
          skipLocalSync: true,
        },
  );
}
