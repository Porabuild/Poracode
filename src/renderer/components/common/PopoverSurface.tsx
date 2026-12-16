import type { ComponentProps } from "react";

/**
 * Shared floating popover, hover-card, and detached menu surface. Applies the
 * canonical `.poracode-popover-surface` material (frosted
 * `--overlay`, borderless, unified 8px radius, `--overlay-shadow`), matching
 * HeroUI's `.popover`, `.dropdown__popover`, `.select__popover`, and `.tooltip`.
 * Callers own positioning, sizing, padding, and interaction.
 */
export function PopoverSurface({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      {...props}
      className={className ? `poracode-popover-surface ${className}` : "poracode-popover-surface"}
    />
  );
}
