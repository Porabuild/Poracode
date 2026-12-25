import { useLingui } from "@lingui/react/macro";
import type { WorktreeAtRisk } from "@/renderer/state/projectRepositories/worktreeRemoval";
import { ConfirmDialog } from "@/renderer/components/common/ConfirmDialog";
import { worktreeLabel } from "@/renderer/utils/gitHelpers";
import { WorktreeRemovalRisk } from "./worktreeRemoval";

/** Asks again when deleting several threads would lose work in their worktrees. */
export function RemoveThreadsDialog(props: {
  worktrees: readonly WorktreeAtRisk[];
  /** No worktree of these threads loses a folder. */
  keepsAll?: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useLingui();
  return (
    <ConfirmDialog
      isOpen
      title={props.keepsAll ? t`Delete threads?` : t`Delete threads and their worktrees?`}
      body={
        <div className="flex flex-col gap-4">
          {props.worktrees.map((entry) => {
            const branch = worktreeLabel(entry.projectId, entry.worktreePath);
            return (
              <section
                key={`${entry.projectId}\u0000${entry.worktreePath}`}
                aria-label={branch}
                className="flex flex-col gap-1"
              >
                <p className="truncate font-medium text-foreground">{branch}</p>
                <WorktreeRemovalRisk findings={entry} />
              </section>
            );
          })}
        </div>
      }
      confirmLabel={t`Delete`}
      onClose={props.onClose}
      onConfirm={props.onConfirm}
    />
  );
}
