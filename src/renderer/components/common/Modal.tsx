import { useLingui } from "@lingui/react/macro";
import type { ComponentProps, ReactNode } from "react";
import { Modal as HeroModal } from "@heroui/react";
import {
  DialogActionButton,
  DialogCancelButton,
  joinClasses,
  useDialogDismiss,
  type DialogActionButtonProps,
  type DialogCancelButtonProps,
} from "./dialogPrimitives";

export type ModalSize = "sm" | "md" | "lg" | "xl" | "2xl" | "cover" | "full";
export type ModalCancelButtonProps = DialogCancelButtonProps;
export type ModalActionButtonProps = DialogActionButtonProps;

const DIALOG_WIDTH_CLASS: Record<ModalSize, string> = {
  sm: "max-w-[460px]",
  md: "max-w-[560px]",
  lg: "max-w-[680px]",
  xl: "max-w-[760px]",
  "2xl": "max-w-[880px]",
  cover: "",
  full: "",
};

function heroContainerSize(size: ModalSize): ComponentProps<typeof HeroModal.Container>["size"] {
  if (size === "cover" || size === "full") return size;
  return "lg";
}

export interface ModalHeaderProps {
  title?: ReactNode;
  description?: ReactNode;
  descriptionClassName?: string;
  icon?: ReactNode;
  iconClassName?: string;
  extra?: ReactNode;
  className?: string;
  children?: ReactNode;
}

function ModalHeader({
  title,
  description,
  descriptionClassName,
  icon,
  iconClassName,
  extra,
  className,
  children,
}: ModalHeaderProps) {
  const hasDescription = description !== undefined && description !== null && description !== false;
  const content = (
    <>
      {title !== undefined ? <HeroModal.Heading>{title}</HeroModal.Heading> : null}
      {hasDescription ? (
        <p className={joinClasses("text-xs text-muted", descriptionClassName)}>{description}</p>
      ) : null}
      {extra}
      {children}
    </>
  );

  if (icon !== undefined && icon !== null && icon !== false) {
    return (
      <HeroModal.Header data-direct-modal-icon="" {...(className ? { className } : {})}>
        <HeroModal.Icon className={iconClassName ?? "bg-default text-foreground"}>
          {icon}
        </HeroModal.Icon>
        {content}
      </HeroModal.Header>
    );
  }

  return <HeroModal.Header {...(className ? { className } : {})}>{content}</HeroModal.Header>;
}

export interface ModalBodyProps extends Omit<ComponentProps<typeof HeroModal.Body>, "className"> {
  /** Removes default focus-bleed padding for edge-to-edge viewers, tables, or editors. */
  flush?: boolean;
  className?: string | undefined;
}

function ModalBody({ flush = false, className, ...rest }: ModalBodyProps) {
  const resolvedClassName = joinClasses(flush && "mx-0 p-0", className);
  return (
    <HeroModal.Body {...rest} {...(resolvedClassName ? { className: resolvedClassName } : {})} />
  );
}

export type ModalFooterProps = ComponentProps<typeof HeroModal.Footer>;

function ModalFooter(props: ModalFooterProps) {
  return <HeroModal.Footer {...props} />;
}

export type ModalDialogProps = Omit<
  ComponentProps<typeof HeroModal.Dialog>,
  "children" | "className" | "aria-label"
> & {
  [key: `data-${string}`]: string | boolean | undefined;
};

export interface ModalProps {
  isOpen: boolean;
  onOpenChange?: (open: boolean) => void;
  onClose?: () => void;
  size?: ModalSize;
  /** Locks all dismiss routes (backdrop click, Escape, close button, and mobile back) — e.g. while an async submit is pending. */
  isDismissLocked?: boolean;
  isDismissable?: boolean;
  isKeyboardDismissDisabled?: boolean;
  showCloseButton?: boolean;
  closeButtonDisabled?: boolean;
  closeButtonLabel?: string;
  /** Declarative header title. When provided, children render inside Modal.Body automatically. */
  title?: ReactNode;
  description?: ReactNode;
  descriptionClassName?: string;
  icon?: ReactNode;
  iconClassName?: string;
  headerExtra?: ReactNode;
  footer?: ReactNode;
  bodyFlush?: boolean;
  "aria-label"?: string;
  dialogClassName?: string;
  headerClassName?: string;
  bodyClassName?: string;
  footerClassName?: string;
  /** Optional node rendered inside Modal.Container before Modal.Dialog (e.g. a portal root inside the modal overlay but outside the clipped dialog). */
  containerBeforeDialog?: ReactNode;
  dialogProps?: ModalDialogProps;
  children?: ReactNode;
}

function ModalRoot({
  isOpen,
  onOpenChange,
  onClose,
  size = "sm",
  isDismissLocked = false,
  isDismissable = true,
  isKeyboardDismissDisabled = false,
  showCloseButton = true,
  closeButtonDisabled = false,
  closeButtonLabel,
  title,
  description,
  descriptionClassName,
  icon,
  iconClassName,
  headerExtra,
  footer,
  bodyFlush = false,
  "aria-label": ariaLabel,
  dialogClassName,
  headerClassName,
  bodyClassName,
  footerClassName,
  containerBeforeDialog,
  dialogProps,
  children,
}: ModalProps) {
  const effectiveDismissable = isDismissable && !isDismissLocked;
  const effectiveKeyboardDisabled = isKeyboardDismissDisabled || isDismissLocked;
  const effectiveCloseDisabled = closeButtonDisabled || isDismissLocked;
  const canBackDismiss = !effectiveKeyboardDisabled && !effectiveCloseDisabled;

  const handleOpenChange = useDialogDismiss({
    isOpen,
    canDismiss: canBackDismiss,
    onOpenChange,
    onClose,
  });

  const resolvedDialogClassName = joinClasses(DIALOG_WIDTH_CLASS[size], dialogClassName);
  const declarative = title !== undefined;
  const hasCustomGap = bodyClassName ? /\bgap-/.test(bodyClassName) : false;

  return (
    <HeroModal.Backdrop
      isOpen={isOpen}
      onOpenChange={handleOpenChange}
      isDismissable={effectiveDismissable}
      isKeyboardDismissDisabled={effectiveKeyboardDisabled}
    >
      <HeroModal.Container placement="center" scroll="inside" size={heroContainerSize(size)}>
        {containerBeforeDialog}
        <HeroModal.Dialog
          {...dialogProps}
          {...(ariaLabel ? { "aria-label": ariaLabel } : {})}
          {...(resolvedDialogClassName ? { className: resolvedDialogClassName } : {})}
        >
          {showCloseButton ? (
            <ModalCloseTrigger
              {...(effectiveCloseDisabled ? { isDisabled: true } : {})}
              {...(closeButtonLabel ? { "aria-label": closeButtonLabel } : {})}
            />
          ) : null}
          {declarative ? (
            <>
              <ModalHeader
                title={title}
                {...(description !== undefined ? { description } : {})}
                {...(descriptionClassName ? { descriptionClassName } : {})}
                {...(icon !== undefined ? { icon } : {})}
                {...(iconClassName ? { iconClassName } : {})}
                {...(headerExtra !== undefined ? { extra: headerExtra } : {})}
                {...(headerClassName ? { className: headerClassName } : {})}
              />
              {children !== undefined && children !== null && children !== false ? (
                <ModalBody
                  flush={bodyFlush}
                  className={
                    bodyFlush
                      ? bodyClassName
                      : joinClasses("flex flex-col", !hasCustomGap && "gap-3", bodyClassName)
                  }
                >
                  {children}
                </ModalBody>
              ) : null}
              {footer !== undefined && footer !== null && footer !== false ? (
                <ModalFooter {...(footerClassName ? { className: footerClassName } : {})}>
                  {footer}
                </ModalFooter>
              ) : null}
            </>
          ) : (
            children
          )}
        </HeroModal.Dialog>
      </HeroModal.Container>
    </HeroModal.Backdrop>
  );
}

function ModalHeading(props: ComponentProps<typeof HeroModal.Heading>) {
  return <HeroModal.Heading {...props} />;
}

function ModalCloseTrigger(props: ComponentProps<typeof HeroModal.CloseTrigger>) {
  const { t } = useLingui();
  const labelled = props["aria-label"] !== undefined || props["aria-labelledby"] !== undefined;
  return <HeroModal.CloseTrigger {...(!labelled ? { "aria-label": t`Close` } : {})} {...props} />;
}

export const Modal = Object.assign(ModalRoot, {
  Header: ModalHeader,
  Heading: ModalHeading,
  Body: ModalBody,
  Footer: ModalFooter,
  CloseTrigger: ModalCloseTrigger,
  CancelButton: DialogCancelButton,
  ActionButton: DialogActionButton,
});
