import { Spinner, Toast, toast as heroToast, type ToastContentValue } from "@heroui/react";
import { msg } from "@lingui/core/macro";
import { Copy } from "lucide-react";
import { i18n } from "@/renderer/i18n/i18n";
import { floatingGlassToastClass } from "@/renderer/components/layout/floatingGlass";
import {
  getToastActionLabel,
  getToastBodyPress,
  hasToastDescription,
  isCopyToastAction,
  isShortSingleLineDescription,
  normalizeToastContent,
  shouldInlineToastAction,
} from "./toastContent";
import { SwipeDismissToast } from "./SwipeDismissToast";

export const TOAST_WIDTH = "min(22rem, calc(100vw - 1.5rem))";

type ToastActionButtonProps = NonNullable<ToastContentValue["actionProps"]>;

interface ToastActionProps {
  actionProps: ToastActionButtonProps;
  actionLabel: string | undefined;
  isCopyAction: boolean;
}

function ToastAction({ actionProps, actionLabel, isCopyAction }: ToastActionProps) {
  const { className, variant, ...rest } = actionProps;
  const extraClassName = typeof className === "string" ? className : "";

  if (isCopyAction) {
    const accessibleLabel = actionLabel ?? i18n._(msg`Copy details`);
    return (
      <Toast.ActionButton
        {...rest}
        aria-label={accessibleLabel}
        isIconOnly
        size="sm"
        variant="ghost"
        className={`lc-toast__action lc-toast__action--icon ${extraClassName}`}
      >
        <Copy className="size-3.5" />
      </Toast.ActionButton>
    );
  }

  return (
    <Toast.ActionButton
      size="sm"
      variant={variant ?? "secondary"}
      {...rest}
      className={`lc-toast__action ${extraClassName}`}
    />
  );
}

/** Shared toast region rendered at the bottom-end corner using floating glass chrome. */
export function AppToastProvider() {
  return (
    <Toast.Provider
      className="lc-toast-region"
      placement="bottom end"
      gap={8}
      maxVisibleToasts={3}
      width={TOAST_WIDTH}
    >
      {({ toast: toastItem }) => {
        const content = toastItem.content;
        const isObject = typeof content === "object" && content !== null;
        const isLoading = isObject ? Boolean(content.isLoading) : false;
        const rawTitle = isObject ? content.title : content;
        const rawDescription = isObject ? content.description : undefined;
        const variant = isObject ? (content.variant ?? "default") : "default";
        const indicator = isObject ? content.indicator : undefined;
        const { title, description } = normalizeToastContent(variant, rawTitle, rawDescription);
        const rawActionProps = isObject ? content.actionProps : undefined;
        const rawBodyPress = getToastBodyPress(rawActionProps);
        const handleBodyPress =
          rawBodyPress !== undefined
            ? () => {
                try {
                  rawBodyPress();
                } finally {
                  heroToast.close(toastItem.key);
                }
              }
            : undefined;
        const hasOnPress = handleBodyPress !== undefined;
        const hasActionChildren =
          rawActionProps?.children !== undefined &&
          rawActionProps.children !== null &&
          (typeof rawActionProps.children !== "string" ||
            rawActionProps.children.trim().length > 0);
        const actionLabel = hasActionChildren ? getToastActionLabel(rawActionProps) : undefined;
        const isCopyAction = hasActionChildren && isCopyToastAction(rawActionProps, actionLabel);
        const actionProps: ToastActionButtonProps | undefined =
          hasActionChildren && rawActionProps
            ? isCopyAction
              ? rawActionProps
              : {
                  ...rawActionProps,
                  onPress: (event) => {
                    try {
                      rawActionProps.onPress?.(event);
                    } finally {
                      heroToast.close(toastItem.key);
                    }
                  },
                }
            : undefined;
        const hasDescription = hasToastDescription(description);
        const inlineAction =
          Boolean(actionProps) &&
          !isCopyAction &&
          shouldInlineToastAction(actionLabel, description);
        const hasFooterAction = Boolean(actionProps) && !isCopyAction && !inlineAction;
        const isCompactInline = !hasFooterAction && (!hasDescription || inlineAction);
        const compactSingleLineDescription =
          hasOnPress && isShortSingleLineDescription(description);
        const trimmedTitleText = typeof title === "string" ? title.trim() : "";
        const hasReactNodeTitle = typeof title !== "string" && Boolean(title);
        const hitLabelledById =
          hasOnPress && hasReactNodeTitle ? `lc-toast-title-${toastItem.key}` : undefined;
        const hitAriaLabel = hitLabelledById
          ? undefined
          : trimmedTitleText || actionLabel || i18n._(msg`Open`);

        const titleClass = isCompactInline
          ? compactSingleLineDescription
            ? "lc-toast__title lc-toast__title--single"
            : "lc-toast__title"
          : isCopyAction && actionProps
            ? "lc-toast__title lc-toast__title--reserve-2"
            : "lc-toast__title lc-toast__title--reserve-1";
        const descriptionClass =
          isCompactInline && compactSingleLineDescription
            ? "lc-toast__description lc-toast__description--single"
            : "lc-toast__description";

        const mainNode = (
          <div
            className={hasOnPress ? "lc-toast__main lc-toast__main--interactive" : "lc-toast__main"}
          >
            {hasOnPress ? (
              <button
                type="button"
                onClick={handleBodyPress}
                {...(hitLabelledById
                  ? { "aria-labelledby": hitLabelledById }
                  : { "aria-label": hitAriaLabel })}
                className="lc-toast__hit"
              />
            ) : null}
            {indicator === null ? null : (
              <Toast.Indicator variant={variant}>
                {isLoading ? <Spinner color="current" size="sm" /> : indicator}
              </Toast.Indicator>
            )}
            <Toast.Content className="lc-toast__content">
              {title && (
                <Toast.Title
                  {...(hitLabelledById ? { id: hitLabelledById } : {})}
                  className={titleClass}
                >
                  {title}
                </Toast.Title>
              )}
              {hasDescription && (
                <Toast.Description className={descriptionClass}>{description}</Toast.Description>
              )}
            </Toast.Content>
          </div>
        );

        const controlsNode = (
          <>
            {actionProps && (inlineAction || isCopyAction) ? (
              <ToastAction
                actionProps={actionProps}
                actionLabel={actionLabel}
                isCopyAction={isCopyAction}
              />
            ) : null}
            <Toast.CloseButton />
          </>
        );

        return (
          <SwipeDismissToast
            toast={toastItem}
            variant={variant}
            className={`lc-toast ${floatingGlassToastClass}`}
          >
            {isCompactInline ? (
              <div className="lc-toast__body lc-toast__body--inline">
                {mainNode}
                <div className="lc-toast__controls">{controlsNode}</div>
              </div>
            ) : (
              <div className="lc-toast__body lc-toast__body--detailed">
                <div className="lc-toast__detailed-row">
                  {mainNode}
                  <div className="lc-toast__controls lc-toast__controls--overlay">
                    {controlsNode}
                  </div>
                </div>
                {hasFooterAction && actionProps ? (
                  <div
                    className={
                      indicator !== null ? "lc-toast__footer pl-[22px]" : "lc-toast__footer"
                    }
                  >
                    <ToastAction
                      actionProps={actionProps}
                      actionLabel={actionLabel}
                      isCopyAction={false}
                    />
                  </div>
                ) : null}
              </div>
            )}
          </SwipeDismissToast>
        );
      }}
    </Toast.Provider>
  );
}
