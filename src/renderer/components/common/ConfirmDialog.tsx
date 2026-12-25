import type { ComponentProps, ReactNode } from "react";
import { AlertDialog } from "@heroui/react";
import {
  DialogActionButton,
  DialogCancelButton,
  joinClasses,
  useDialogDismiss,
  type DialogActionVariant,
} from "./dialogPrimitives";

type AlertIconStatus = "danger" | "warning" | "default" | "accent" | "success";

export interface AlertModalHeaderProps {
  title?: ReactNode;
  description?: ReactNode;
  descriptionClassName?: string;
  status?: AlertIconStatus;
  className?: string;
  children?: ReactNode;
}

function AlertModalHeader({
  title,
  description,
  descriptionClassName,
  status,
  className,
  children,
}: AlertModalHeaderProps) {
  const hasDescription = description !== undefined && description !== null && description !== false;
  const content = (
    <>
      {title !== undefined ? <AlertDialog.Heading>{title}</AlertDialog.Heading> : null}
      {hasDescription ? (
        <p className={joinClasses("text-sm leading-5 text-muted", descriptionClassName)}>
          {description}
        </p>
      ) : null}
      {children}
    </>
  );

  if (status) {
    return (
      <AlertDialog.Header data-direct-alert-icon="" {...(className ? { className } : {})}>
        <AlertDialog.Icon status={status} />
        {content}
      </AlertDialog.Header>
    );
  }

  return <AlertDialog.Header {...(className ? { className } : {})}>{content}</AlertDialog.Header>;
}

export interface AlertModalProps {
  isOpen: boolean;
  onOpenChange?: (open: boolean) => void;
  onClose?: () => void;
  /** Locks all dismiss routes (backdrop click, Escape, and mobile back) — e.g. while an async action is running. */
  isDismissLocked?: boolean;
  isDismissable?: boolean;
  isKeyboardDismissDisabled?: boolean;
  dialogClassName?: string;
  "aria-label"?: string;
  children: ReactNode;
}

function AlertModalRoot({
  isOpen,
  onOpenChange,
  onClose,
  isDismissLocked = false,
  isDismissable = true,
  isKeyboardDismissDisabled = false,
  dialogClassName,
  "aria-label": ariaLabel,
  children,
}: AlertModalProps) {
  const effectiveDismissable = isDismissable && !isDismissLocked;
  const effectiveKeyboardDisabled = isKeyboardDismissDisabled || isDismissLocked;
  const handleOpenChange = useDialogDismiss({
    isOpen,
    canDismiss: !effectiveKeyboardDisabled,
    onOpenChange,
    onClose,
  });

  const resolvedDialogClassName = joinClasses("max-w-[440px]", dialogClassName);

  return (
    <AlertDialog.Backdrop
      isOpen={isOpen}
      onOpenChange={handleOpenChange}
      isDismissable={effectiveDismissable}
      isKeyboardDismissDisabled={effectiveKeyboardDisabled}
    >
      <AlertDialog.Container placement="center" size="md">
        <AlertDialog.Dialog
          {...(ariaLabel ? { "aria-label": ariaLabel } : {})}
          {...(resolvedDialogClassName ? { className: resolvedDialogClassName } : {})}
        >
          {children}
        </AlertDialog.Dialog>
      </AlertDialog.Container>
    </AlertDialog.Backdrop>
  );
}

function AlertModalBody(props: ComponentProps<typeof AlertDialog.Body>) {
  return <AlertDialog.Body {...props} />;
}

function AlertModalFooter(props: ComponentProps<typeof AlertDialog.Footer>) {
  return <AlertDialog.Footer {...props} />;
}

export const AlertModal = Object.assign(AlertModalRoot, {
  Header: AlertModalHeader,
  Body: AlertModalBody,
  Footer: AlertModalFooter,
  CancelButton: DialogCancelButton,
  ActionButton: DialogActionButton,
});

export function ConfirmDialog(props: {
  isOpen: boolean;
  title: string;
  body: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  confirmVariant?: DialogActionVariant;
  status?: "danger" | "warning" | "default";
  onConfirm: () => void;
  onClose: () => void;
  isPending?: boolean;
}) {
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
    isPending = false,
  } = props;

  return (
    <AlertModal isOpen={isOpen} onClose={onClose} isDismissLocked={isPending}>
      <AlertModal.Header status={status} title={title} />
      <AlertModal.Body>{body}</AlertModal.Body>
      <AlertModal.Footer>
        <AlertModal.CancelButton isDisabled={isPending}>{cancelLabel}</AlertModal.CancelButton>
        <AlertModal.ActionButton
          variant={confirmVariant}
          isPending={isPending}
          isDisabled={isPending}
          onPress={onConfirm}
        >
          {confirmLabel}
        </AlertModal.ActionButton>
      </AlertModal.Footer>
    </AlertModal>
  );
}
