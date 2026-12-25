import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { memo } from "react";
import { Checkbox, Tooltip } from "@heroui/react";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { RotateCcw } from "lucide-react";
import { Button } from "@/renderer/components/common/Button";
import { AlertModal } from "@/renderer/components/common/ConfirmDialog";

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
  /** The compound revert is running server-side; actions stay locked until it
   * settles so a close cannot hide the outcome (WS6 in-progress indicator). */
  isInFlight?: boolean;
  onDontAskAgainChange: (value: boolean) => void;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <AlertModal
      isOpen={props.isOpen}
      onClose={props.onClose}
      isDismissLocked={props.isInFlight === true}
    >
      <AlertModal.Header
        title={<Trans>Revert to checkpoint?</Trans>}
        description={
          <Trans>
            This removes later messages and restores files when a checkpoint snapshot is available.
          </Trans>
        }
      />
      <AlertModal.Body>
        {!props.canRestoreFiles ? (
          <ContentSurface variant="row" className="px-2.5 py-2 text-xs leading-5 text-muted">
            <Trans>No file checkpoint is stored for this message.</Trans>
          </ContentSurface>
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
      </AlertModal.Body>
      <AlertModal.Footer>
        <AlertModal.CancelButton isDisabled={props.isInFlight === true} />
        <AlertModal.ActionButton onPress={props.onConfirm} isDisabled={props.isInFlight === true}>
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
        </AlertModal.ActionButton>
      </AlertModal.Footer>
    </AlertModal>
  );
});
