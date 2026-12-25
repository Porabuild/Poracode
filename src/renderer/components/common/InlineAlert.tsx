import type { ComponentProps, ReactNode } from "react";

export type InlineAlertTone = "danger" | "warning" | "success" | "info";
export type InlineAlertDensity = "default" | "compact";

const TONE_CLASS: Record<InlineAlertTone, string> = {
  danger: "inline-alert--danger",
  warning: "inline-alert--warning",
  success: "inline-alert--success",
  info: "inline-alert--info",
};

export interface InlineAlertProps extends Omit<ComponentProps<"div">, "title" | "role"> {
  tone: InlineAlertTone;
  density?: InlineAlertDensity;
  icon?: ReactNode;
  title?: ReactNode;
  action?: ReactNode;
  /** Defaults to `"alert"` for `danger` and `"status"` for other tones. */
  role?: "alert" | "status" | "none";
}

/**
 * Shared boxed callout for inline errors, warnings, and status banners.
 * Uses the Soft hairline radius (8px) with semantic border and tint tokens.
 */
export function InlineAlert({
  tone,
  density = "default",
  icon,
  title,
  action,
  role,
  className,
  children,
  ...props
}: InlineAlertProps) {
  const resolvedRole =
    role === "none" ? undefined : (role ?? (tone === "danger" ? "alert" : "status"));
  const rootClass = [
    "inline-alert",
    TONE_CLASS[tone],
    density === "compact" && "inline-alert--compact",
    icon && "flex items-start gap-2",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  const content = (
    <>
      {title ? <p className="font-medium">{title}</p> : null}
      {children}
      {action ? <div className="mt-2">{action}</div> : null}
    </>
  );

  return (
    <div {...props} {...(resolvedRole ? { role: resolvedRole } : {})} className={rootClass}>
      {icon ? (
        <>
          <span className="mt-0.5 shrink-0" aria-hidden>
            {icon}
          </span>
          <div className="min-w-0 flex-1">{content}</div>
        </>
      ) : (
        content
      )}
    </div>
  );
}
