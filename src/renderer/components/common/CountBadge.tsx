import type { ComponentPropsWithoutRef } from "react";

/**
 * Compact soft-square numeric counter shared by thread dock headers and
 * collapsible sidebar sections.
 */
export function CountBadge({ className = "", ...props }: ComponentPropsWithoutRef<"span">) {
  return (
    <span
      {...props}
      className={`shrink-0 rounded border border-[var(--hairline-soft)] bg-foreground/[0.04] px-1.5 py-0.5 text-[11px] leading-none tabular-nums text-muted${
        className ? ` ${className}` : ""
      }`}
    />
  );
}
