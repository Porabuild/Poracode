import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { memo } from "react";
import { AlertDialog, Checkbox, Tooltip } from "@heroui/react";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { FolderGit2, RotateCcw } from "lucide-react";
import { Button } from "@/renderer/components/common/Button";
import type { RepositoryChangedFiles } from "@/renderer/state/projectRepositories/checkpointRepositories";

/**
 * Revert affordance data handed to rows that can revert: the checkpoint item
 * and the shared request-revert entry point (opens the confirm dialog owned
 * by `MessageList`). Rows render their own `CheckpointRevertButton` from it;
 * compact layout instead routes it through the long-press action sheet.
 */
export interface CheckpointRevertRequest {
  itemId: string;
  onRequestRevert: (itemId: string) => void;
}

export interface CheckpointGuard {
  scopeLabel: string;
  hasSharedTree: boolean;
  sharedThreadCount: number;
}

export const DEFAULT_CHECKPOINT_GUARD: CheckpointGuard = {
  scopeLabel: "this tree",
  hasSharedTree: false,
  sharedThreadCount: 0,
};

export function CheckpointRevertButton(props: {
  itemId: string;
  onRequestRevert: (itemId: string) => void;
}) {
  const { t } = useLingui();
  return (
    <Tooltip delay={300}>
      <Tooltip.Trigger>
        <Button
          variant="ghost"
          size="sm"
          isIconOnly
          aria-label={t`Revert to this checkpoint`}
          className="size-6 min-w-6 text-muted"
          onClick={(event) => event.stopPropagation()}
          onPress={() => props.onRequestRevert(props.itemId)}
        >
          <RotateCcw className="size-3.5" />
        </Button>
      </Tooltip.Trigger>
      <Tooltip.Content placement="top">
        <Trans>Revert to this checkpoint</Trans>
      </Tooltip.Content>
    </Tooltip>
  );
}

// Memoized so it doesn't re-render with its (unconditionally mounted) parent on
// every frame of a panel resize while closed — its props are stable then, so
// `memo` skips the whole React-Aria overlay subtree. Kept mounted (not gated on
// `isOpen`) so HeroUI still plays the open/close transition.
export const RevertCheckpointDialog = memo(function RevertCheckpointDialog(props: {
  isOpen: boolean;
  dontAskAgain: boolean;
  checkpointGuard: CheckpointGuard;
  canRestoreFiles: boolean;
  errorMessage?: string | undefined;
  /** Repositories whose files go back. Empty for a project with one repository. */
  repositories?: readonly RepositoryChangedFiles[];
  /** Names of repositories that the checkpoint does not hold. */
  repositoriesLeftAsIs?: string;
  /** The compound revert is running server-side; actions stay locked until it
   * settles so a close cannot hide the outcome (WS6 in-progress indicator). */
  isInFlight?: boolean;
  onDontAskAgainChange: (value: boolean) => void;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const names = props.repositoriesLeftAsIs;
  return (
    <AlertDialog.Backdrop isOpen={props.isOpen} onOpenChange={(open) => !open && props.onClose()}>
      <AlertDialog.Container size="sm">
        <AlertDialog.Dialog className="sm:max-w-[420px] !p-4">
          <AlertDialog.Header className="gap-1">
            <AlertDialog.Heading>
              <Trans>Revert to checkpoint?</Trans>
            </AlertDialog.Heading>
            <p className="text-sm leading-5 text-muted">
              <Trans>
                This removes later messages and restores files when a checkpoint snapshot is
                available.
              </Trans>
            </p>
          </AlertDialog.Header>
          <AlertDialog.Body>
            {!props.canRestoreFiles ? (
              <ContentSurface variant="row" className="px-2.5 py-2 text-xs leading-5 text-muted">
                <Trans>No file checkpoint is stored for this message.</Trans>
              </ContentSurface>
            ) : null}
            {props.repositories?.length ? (
              <>
                <p className="mb-1.5 text-xs text-muted">
                  <Trans>Files go back in these repositories. Commits stay.</Trans>
                </p>
                <ul className="flex max-h-48 flex-col gap-1 overflow-y-auto">
                  {props.repositories.map((entry) => (
                    <li key={entry.repositoryId}>
                      <ContentSurface
                        variant="row"
                        className="flex items-center gap-2 px-2.5 py-2 text-xs"
                      >
                        <FolderGit2 className="size-3.5 shrink-0 text-muted" aria-hidden />
                        <span className="min-w-0 flex-1 truncate text-foreground">
                          {entry.name}
                        </span>
                        <span className="shrink-0 text-muted">
                          <Plural value={entry.files.length} one="# file" other="# files" />
                        </span>
                      </ContentSurface>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
            {names ? (
              <p className="mt-1.5 text-xs break-words text-muted">
                <Trans>Added later and left as they are: {names}</Trans>
              </p>
            ) : null}
            {props.checkpointGuard.hasSharedTree ? (
              <div className="mt-2 rounded-lg border border-warning-soft-foreground/20 bg-warning-soft/60 px-2.5 py-2 text-xs leading-5 text-warning-soft-foreground">
                {props.checkpointGuard.sharedThreadCount === 1 ? (
                  <Trans>
                    Another chat uses this same tree. File restore could overwrite that chat&apos;s
                    changes.
                  </Trans>
                ) : (
                  <Plural
                    value={props.checkpointGuard.sharedThreadCount}
                    other="# other chats use this same tree. File restore could overwrite their changes."
                  />
                )}
              </div>
            ) : null}
            {props.errorMessage ? (
              <div className="mt-2 rounded-lg border border-danger-soft-foreground/20 bg-danger-soft/60 px-2.5 py-2 text-xs leading-5 text-danger-soft-foreground">
                {props.errorMessage}
              </div>
            ) : null}
            <div className="mt-2">
              <Checkbox isSelected={props.dontAskAgain} onChange={props.onDontAskAgainChange}>
                <Checkbox.Content>
                  <Checkbox.Control>
                    <Checkbox.Indicator />
                  </Checkbox.Control>
                  <Trans>Don&apos;t ask again</Trans>
                </Checkbox.Content>
              </Checkbox>
            </div>
          </AlertDialog.Body>
          <AlertDialog.Footer>
            <Button
              slot="close"
              variant="ghost"
              className="text-muted"
              isDisabled={props.isInFlight === true}
            >
              <Trans>Cancel</Trans>
            </Button>
            <Button
              variant="tertiary"
              onPress={props.onConfirm}
              isDisabled={props.isInFlight === true}
            >
              {props.isInFlight ? (
                <>
                  <RotateCcw className="size-3.5 animate-spin" />
                  <Trans>Reverting…</Trans>
                </>
              ) : (
                <>
                  <RotateCcw className="size-3.5" />
                  <Trans>Revert</Trans>
                </>
              )}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Dialog>
      </AlertDialog.Container>
    </AlertDialog.Backdrop>
  );
});
