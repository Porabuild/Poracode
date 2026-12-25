import { DeleteThreadPopover } from "@/renderer/views/MainView/parts/Sidebar/parts/DeleteThreadPopover";
import { ForceDeleteBranchDialog } from "@/renderer/views/MainView/parts/Sidebar/parts/ForceDeleteBranchDialog";

import { MoveThreadDialog } from "@/renderer/components/repositories/MoveThreadDialog";
import { RemoveThreadsDialog } from "@/renderer/components/repositories/RemoveThreadsDialog";
import { RemoveWorktreeDialog } from "@/renderer/components/repositories/RemoveWorktreeDialog";
import {
  useWorktreeRemovalCheck,
  WorktreeRemovalRisk,
} from "@/renderer/components/repositories/worktreeRemoval";
import { consentTo, needsAttention } from "@/renderer/state/projectRepositories/worktreeRemoval";
import { useWorktreeDeleteStore } from "@/renderer/state/worktreeDeleteStore";
import { runRendererAction, useRendererActionStore } from "@/renderer/state/rendererActionStore";

import { deleteThread, removeConfirmedThreadsAndWorktrees } from "@/renderer/actions/threadActions";
import { deleteWorktreeGroup, forceDeleteBranch } from "@/renderer/actions/worktreeActions";

export type { WorktreeDeleteDialogState } from "@/renderer/state/worktreeDeleteStore";

export function WorktreeDeleteDialogs() {
  const worktreeDeleteDialog = useWorktreeDeleteStore((s) => s.dialog);
  const closeDialog = useWorktreeDeleteStore((s) => s.closeDialog);
  const removal = worktreeDeleteDialog?.kind === "single-thread" ? worktreeDeleteDialog : undefined;
  const removalCheck = useWorktreeRemovalCheck(removal?.projectId, removal?.worktreePath);
  const branchActionKey =
    worktreeDeleteDialog?.kind === "branch-unmerged"
      ? `branch:remove:${worktreeDeleteDialog.projectId}:${worktreeDeleteDialog.worktreeBranch}`
      : "";
  const deletingBranch = useRendererActionStore((state) => !!state.pending[branchActionKey]);

  return (
    <>
      <MoveThreadDialog />
      {worktreeDeleteDialog?.kind === "single-thread" && (
        <DeleteThreadPopover
          isOpen
          anchorPosition={worktreeDeleteDialog.anchorPosition}
          {...(worktreeDeleteDialog.worktreeBranch && !removalCheck.findings.keepsAll
            ? { worktreeBranch: worktreeDeleteDialog.worktreeBranch }
            : {})}
          {...(worktreeDeleteDialog.returnFocusElement
            ? { returnFocusElement: worktreeDeleteDialog.returnFocusElement }
            : {})}
          {...(needsAttention(removalCheck.findings)
            ? { details: <WorktreeRemovalRisk findings={removalCheck.findings} /> }
            : {})}
          isDeleteDisabled={removalCheck.isChecking}
          onClose={closeDialog}
          onDelete={() => {
            // Re-resolved against the live store: `deleteThread` keeps the
            // worktree if a sibling thread appeared while this was open.
            deleteThread(
              worktreeDeleteDialog.threadId,
              worktreeDeleteDialog.worktreePath,
              worktreeDeleteDialog.projectId,
              consentTo(removalCheck.findings),
            );
            closeDialog();
          }}
        />
      )}
      {worktreeDeleteDialog?.kind === "worktree" && (
        <RemoveWorktreeDialog
          isOpen
          projectId={worktreeDeleteDialog.projectId}
          worktreePath={worktreeDeleteDialog.worktreePath}
          branch={worktreeDeleteDialog.worktreeBranch}
          threadCount={worktreeDeleteDialog.threadIds.length}
          {...(worktreeDeleteDialog.hasWorkAtRisk ? { hasWorkAtRisk: true } : {})}
          onClose={closeDialog}
          onConfirm={(consent) => {
            const { projectId, worktreePath, threadIds } = worktreeDeleteDialog;
            closeDialog();
            deleteWorktreeGroup(projectId, worktreePath, threadIds, consent);
          }}
        />
      )}
      {worktreeDeleteDialog?.kind === "threads" && (
        <RemoveThreadsDialog
          worktrees={worktreeDeleteDialog.worktrees}
          keepsAll={worktreeDeleteDialog.keepsAll ?? false}
          onClose={closeDialog}
          onConfirm={() => {
            const { threadIds, worktrees } = worktreeDeleteDialog;
            closeDialog();
            removeConfirmedThreadsAndWorktrees(threadIds, worktrees);
          }}
        />
      )}
      {worktreeDeleteDialog?.kind === "branch-unmerged" && (
        <ForceDeleteBranchDialog
          isOpen
          branch={worktreeDeleteDialog.worktreeBranch}
          errorMessage={worktreeDeleteDialog.error}
          isPending={deletingBranch}
          onClose={closeDialog}
          onForceDelete={() => {
            void runRendererAction(branchActionKey, () =>
              forceDeleteBranch(
                worktreeDeleteDialog.projectId,
                worktreeDeleteDialog.worktreeBranch,
              ),
            ).then((deleted) => {
              if (deleted) closeDialog();
            });
          }}
        />
      )}
    </>
  );
}
