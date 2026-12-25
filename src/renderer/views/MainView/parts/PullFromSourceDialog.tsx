import { useState } from "react";
import { toast } from "@heroui/react";
import { Trans } from "@lingui/react/macro";
import { buildWorktreeLocation } from "@/shared/worktree";
import { msg } from "@/shared/messages";
import { openGitReviewForWorktree } from "@/renderer/actions/gitActions";
import {
  refreshGitStatusForWorktree,
  runGitPullFromSource,
  showGitActionError,
} from "@/renderer/actions/gitCommandRunner";
import { AlertModal } from "@/renderer/components/common/ConfirmDialog";
import { useAppStore } from "@/renderer/state/appStore";
import {
  gitReviewActionStoreKey,
  useGitReviewActionStore,
} from "@/renderer/state/gitReviewActionStore";
import { usePullFromSourceDialogStore } from "@/renderer/state/pullFromSourceDialogStore";

export function PullFromSourceDialog() {
  const dialog = usePullFromSourceDialogStore((s) => s.dialog);
  const closeDialog = usePullFromSourceDialogStore((s) => s.closeDialog);
  const project = useAppStore((s) => s.projects.find((p) => p.id === dialog?.projectId));
  const [isPulling, setIsPulling] = useState(false);

  if (!dialog || !project) return null;

  const activeDialog = dialog;
  const activeProject = project;

  function handleClose() {
    closeDialog();
  }

  async function handleStashPullReapply() {
    setIsPulling(true);
    try {
      const stashPreservedMessage = msg("git.pull.stashPreserved");
      const result = await runGitPullFromSource({
        worktreeLocation: buildWorktreeLocation(activeProject.location, activeDialog.worktreePath),
        sourceBranch: activeDialog.sourceBranch,
        preserveLocalChanges: true,
      });
      await refreshGitStatusForWorktree(
        buildWorktreeLocation(activeProject.location, activeDialog.worktreePath),
        activeDialog.worktreePath,
      );
      useGitReviewActionStore
        .getState()
        .patch(gitReviewActionStoreKey(activeDialog.projectId, activeDialog.worktreePath), {
          pullStashCommit: result.conflicting ? (result.stashCommit ?? null) : null,
        });
      closeDialog();
      if (result.conflicting) {
        const detail = result.conflictFiles?.length
          ? `\nConflicts:\n${result.conflictFiles.join("\n")}`
          : "";
        const stashNote = result.stashCommit
          ? `\n${msg("git.pull.reapplyAfterMerge")}`
          : result.stashPreserved
            ? `\n${stashPreservedMessage}`
            : "";
        toast.danger((result.error ?? msg("git.merge.conflicts")) + detail + stashNote);
        openGitReviewForWorktree(activeDialog.projectId, activeDialog.worktreePath);
        activeDialog.onComplete?.();
        return;
      }
      if (!result.merged) {
        const fallback = msg("git.pull.failed", { detail: msg("git.merge.failed") });
        const message = result.error ?? fallback;
        const stashNote =
          result.stashPreserved && !message.includes(stashPreservedMessage)
            ? `\n${stashPreservedMessage}`
            : "";
        toast.danger(message + stashNote);
        return;
      }
      activeDialog.onComplete?.();
    } catch (error) {
      showGitActionError(error, { logPrefix: "[git] stash pull from source failed" });
    } finally {
      setIsPulling(false);
    }
  }

  return (
    <AlertModal isOpen onClose={handleClose} isDismissLocked={isPulling}>
      <AlertModal.Header
        title={<Trans>Pull from {activeDialog.sourceBranch}?</Trans>}
        description={
          <Trans>
            This worktree has local changes. Poracode can temporarily stash them, pull from{" "}
            {activeDialog.sourceBranch}, then re-apply your changes.
          </Trans>
        }
      />
      <AlertModal.Footer>
        <AlertModal.CancelButton isDisabled={isPulling} />
        <AlertModal.ActionButton
          onPress={() => void handleStashPullReapply()}
          isPending={isPulling}
        >
          <Trans>Stash & Pull</Trans>
        </AlertModal.ActionButton>
      </AlertModal.Footer>
    </AlertModal>
  );
}
