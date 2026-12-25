import type { KeyboardEvent } from "react";

const FOCUSABLE = "input:not(:disabled), button:not(:disabled)";

/**
 * Arrow keys over rows marked `data-picker-row`: up and down change the row and
 * keep the column, left and right move inside it. Up from the first row returns
 * to `before`, the search field.
 */
export function handleRowKeys(
  event: KeyboardEvent<HTMLElement>,
  before: HTMLElement | null | undefined,
): void {
  const { key } = event;
  if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(key)) return;
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const target = event.target as HTMLElement;
  const row = target.closest<HTMLElement>("[data-picker-row]");
  if (!row) return;
  event.preventDefault();
  const cells = [...row.querySelectorAll<HTMLElement>(FOCUSABLE)];
  const column = Math.max(0, cells.indexOf(target));
  if (key === "ArrowLeft" || key === "ArrowRight") {
    cells[column + (key === "ArrowRight" ? 1 : -1)]?.focus();
    return;
  }
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-picker-row]")].filter(
    (entry) => entry.querySelector(FOCUSABLE),
  );
  const next = rows.indexOf(row) + (key === "ArrowDown" ? 1 : -1);
  if (next < 0) {
    before?.focus();
    return;
  }
  const nextCells = rows[next]?.querySelectorAll<HTMLElement>(FOCUSABLE);
  nextCells?.[Math.min(column, nextCells.length - 1)]?.focus();
}
