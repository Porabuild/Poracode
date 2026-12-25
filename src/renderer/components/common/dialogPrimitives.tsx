import { useLingui } from "@lingui/react/macro";
import { Button, type ButtonProps } from "./Button";
import { useMobileBackHandler } from "./mobileSheetStack";

export function joinClasses(
  ...classes: Array<string | false | null | undefined>
): string | undefined {
  const joined = classes.filter(Boolean).join(" ");
  return joined || undefined;
}

export function useDialogDismiss(options: {
  isOpen: boolean;
  canDismiss: boolean;
  onOpenChange?: ((open: boolean) => void) | undefined;
  onClose?: (() => void) | undefined;
}) {
  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen && !options.canDismiss) return;
    options.onOpenChange?.(nextOpen);
    if (!nextOpen) options.onClose?.();
  }

  // Stay registered on the mobile back stack for the entire open lifetime of
  // the dialog (matching BottomSheet) without subscribing to useCompactLayout()
  // (which mutates html[data-compact-layout] on mount). Desktop never invokes
  // consumeTopMobileBackHandler(), while compact mobile back gestures either
  // close the dialog or are swallowed when the dialog is dismiss-locked.
  useMobileBackHandler(
    options.isOpen,
    () => {
      if (options.canDismiss) handleOpenChange(false);
    },
    1,
    { respectPaneVisibility: false },
  );

  return handleOpenChange;
}

export interface DialogCancelButtonProps extends Omit<ButtonProps, "variant" | "className"> {
  /** Whether clicking closes the dialog via HeroUI slot="close". Defaults to true when onPress is not supplied. */
  closeOnPress?: boolean;
  className?: string;
}

export function DialogCancelButton({
  children,
  className,
  closeOnPress,
  onPress,
  slot,
  ...rest
}: DialogCancelButtonProps) {
  const { t } = useLingui();
  const useCloseSlot = closeOnPress ?? onPress === undefined;
  const resolvedSlot = slot ?? (useCloseSlot ? "close" : undefined);
  const resolvedClassName = joinClasses("text-muted", className);
  return (
    <Button
      {...rest}
      variant="ghost"
      {...(resolvedSlot ? { slot: resolvedSlot } : {})}
      {...(onPress ? { onPress } : {})}
      {...(resolvedClassName ? { className: resolvedClassName } : {})}
    >
      {children ?? t`Cancel`}
    </Button>
  );
}

export type DialogActionVariant = "tertiary" | "secondary" | "danger" | "primary";

export interface DialogActionButtonProps extends Omit<ButtonProps, "variant"> {
  variant?: DialogActionVariant;
}

export function DialogActionButton({ variant = "tertiary", ...rest }: DialogActionButtonProps) {
  return <Button {...rest} variant={variant} />;
}
