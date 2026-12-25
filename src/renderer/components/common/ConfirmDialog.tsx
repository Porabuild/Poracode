import { AlertDialog } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import { Button } from "./Button";

type ConfirmVariant = "danger" | "primary" | "secondary";

export function ConfirmDialog(props: {
  isOpen: boolean;
  title: string;
  body: React.ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  confirmVariant?: ConfirmVariant;
  status?: "danger" | "warning";
  /** Another way to go on, shown between cancel and confirm. */
  secondaryAction?: { label: string; onPress: () => void } | undefined;
  onConfirm: () => void;
  onClose: () => void;
  isPending?: boolean;
}) {
  const { t } = useLingui();
  const {
    isOpen,
    title,
    body,
    confirmLabel,
    cancelLabel,
    confirmVariant = "danger",
    status = "danger",
    onConfirm,
    onClose,
  } = props;
  const resolvedCancelLabel = cancelLabel ?? t`Cancel`;

  return (
    <AlertDialog.Backdrop isOpen={isOpen} onOpenChange={(open) => !open && onClose()}>
      <AlertDialog.Container>
        <AlertDialog.Dialog>
          <AlertDialog.Header data-direct-alert-icon="">
            <AlertDialog.Icon status={status} />
            <AlertDialog.Heading>{title}</AlertDialog.Heading>
          </AlertDialog.Header>
          <AlertDialog.Body>{body}</AlertDialog.Body>
          <AlertDialog.Footer>
            <Button slot="close" variant="ghost" className="text-muted">
              {resolvedCancelLabel}
            </Button>
            {props.secondaryAction ? (
              <Button variant="secondary" onPress={props.secondaryAction.onPress}>
                {props.secondaryAction.label}
              </Button>
            ) : null}
            <Button
              variant={confirmVariant}
              isPending={props.isPending ?? false}
              isDisabled={props.isPending ?? false}
              onPress={onConfirm}
            >
              {confirmLabel}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Dialog>
      </AlertDialog.Container>
    </AlertDialog.Backdrop>
  );
}
