import type { ComponentProps, ReactNode } from "react";

export type EmptyStateDensity = "compact" | "default" | "spacious";

const DENSITY_CLASS: Record<EmptyStateDensity, string | undefined> = {
  compact: "empty-state--compact",
  default: undefined,
  spacious: "empty-state--spacious",
};

export interface EmptyStateProps extends Omit<ComponentProps<"div">, "title"> {
  icon?: ReactNode;
  title?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  /** Optional Soft hairline dashed frame for bounded panel empty states. */
  framed?: boolean;
  density?: EmptyStateDensity;
}

/**
 * Shared centered empty state for lists, sections, overlays, and pickers.
 * Unifies vertical spacing, muted typography, and optional dashed framing.
 */
export function EmptyState({
  icon,
  title,
  description,
  action,
  framed = false,
  density = "default",
  className,
  children,
  ...props
}: EmptyStateProps) {
  const rootClass = [
    "empty-state",
    DENSITY_CLASS[density],
    framed && "empty-state--framed",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div {...props} className={rootClass}>
      {icon ? (
        <div className="mb-1 text-muted" aria-hidden>
          {icon}
        </div>
      ) : null}
      {title ? <p className="text-sm font-medium text-foreground">{title}</p> : null}
      {description ? <p className="max-w-md text-xs text-muted">{description}</p> : null}
      {children}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}
