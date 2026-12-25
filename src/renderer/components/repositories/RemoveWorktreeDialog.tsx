import { useLingui } from "@lingui/react/macro";
import { ConfirmDialog } from "@/renderer/components/common/ConfirmDialog";
import { RemoveWorktreeSummary } from "@/renderer/components/common/RemoveWorktreeSummary";
import {
  consentTo,
  type RepositoryWorkConsent,
} from "@/renderer/state/projectRepositories/worktreeRemoval";
import { useWorktreeRemovalCheck, WorktreeRemovalRisk } from "./worktreeRemoval";

/** Confirms removing a worktree and its threads. */
export function RemoveWorktreeDialog(props: {
  isOpen: boolean;
  projectId: string;
  worktreePath: string;
  branch: string;
  threadCount: number;
  onClose: () => void;
  /** The host already refused this removal because of work it would lose. */
  hasWorkAtRisk?: boolean;
  /** Carries what the user agreed to lose, if the dialog listed any. */
  onConfirm: (consent: RepositoryWorkConsent) => void;
}) {
  const { isOpen, branch } = props;
  const { t } = useLingui();
  const check = useWorktreeRemovalCheck(
    isOpen ? props.projectId : undefined,
    isOpen ? props.worktreePath : undefined,
    props.hasWorkAtRisk,
  );
  const keepsAll = check.findings.keepsAll ?? false;
  const deletes = check.applies && !keepsAll;
  const summary = (
    <RemoveWorktreeSummary
      branchName={branch}
      threadCount={props.threadCount}
      keepsAll={keepsAll}
    />
  );
  return (
    <ConfirmDialog
      isOpen={isOpen}
      title={deletes ? t`Delete the ${branch} worktree?` : t`Remove worktree?`}
      body={
        check.applies ? (
          <div className="flex flex-col gap-3">
            <p>{summary}</p>
            <WorktreeRemovalRisk findings={check.findings} />
          </div>
        ) : (
          summary
        )
      }
      confirmLabel={deletes ? t`Delete worktree` : t`Remove`}
      isPending={check.isChecking}
      onClose={props.onClose}
      onConfirm={() => props.onConfirm(consentTo(check.findings))}
    />
  );
}
