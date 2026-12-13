import type { PrLabel } from "@/shared/contracts";

/** Names to add and remove so `current` becomes `selected`; nothing for a label that stays. */
export function netLabelChange(
  current: readonly PrLabel[],
  selected: ReadonlySet<string>,
): { add: string[]; remove: string[] } {
  const currentNames = new Set(current.map((label) => label.name));
  return {
    add: [...selected].filter((name) => !currentNames.has(name)),
    remove: [...currentNames].filter((name) => !selected.has(name)),
  };
}

/** Host candidates plus the review's own labels (a truncated read may omit them), by name. */
export function mergeLabelOptions(
  candidates: readonly PrLabel[],
  current: readonly PrLabel[],
): PrLabel[] {
  const seen = new Set<string>();
  const merged: PrLabel[] = [];
  for (const label of [...current, ...candidates]) {
    if (seen.has(label.name)) continue;
    seen.add(label.name);
    merged.push(label);
  }
  return merged.sort((a, b) => a.name.localeCompare(b.name));
}

/** `current` after the host accepts `add` and `remove`; an added label keeps its name only until the reload brings its colour. */
export function applyLabelChange(
  current: readonly PrLabel[],
  add: readonly string[],
  remove: readonly string[],
): PrLabel[] {
  const removed = new Set(remove);
  const kept = current.filter((label) => !removed.has(label.name));
  const present = new Set(kept.map((label) => label.name));
  return [...kept, ...add.filter((name) => !present.has(name)).map((name) => ({ name }))];
}
