import type { KeyboardEvent } from "react";

/**
 * Roving-tabindex arrow navigation for a terminal tablist: selects and focuses
 * the neighbouring tab for the orientation's arrow keys, Home, and End.
 * Returns true when the key was handled.
 */
export function handleTerminalTabArrowKeys(
  event: KeyboardEvent<HTMLElement>,
  options: {
    orientation: "horizontal" | "vertical";
    tabIds: readonly string[];
    currentId: string;
    onSelect: (id: string) => void;
  },
): boolean {
  const { orientation, tabIds, currentId, onSelect } = options;
  const prevKey = orientation === "vertical" ? "ArrowUp" : "ArrowLeft";
  const nextKey = orientation === "vertical" ? "ArrowDown" : "ArrowRight";
  const index = tabIds.indexOf(currentId);
  if (index === -1 || tabIds.length < 2) return false;

  let nextIndex: number;
  if (event.key === prevKey) nextIndex = (index - 1 + tabIds.length) % tabIds.length;
  else if (event.key === nextKey) nextIndex = (index + 1) % tabIds.length;
  else if (event.key === "Home") nextIndex = 0;
  else if (event.key === "End") nextIndex = tabIds.length - 1;
  else return false;

  const nextId = tabIds[nextIndex];
  if (nextId === undefined) return false;
  event.preventDefault();
  onSelect(nextId);
  const tabs = event.currentTarget
    .closest('[role="tablist"]')
    ?.querySelectorAll<HTMLElement>('[role="tab"]');
  tabs?.[nextIndex]?.focus();
  return true;
}
