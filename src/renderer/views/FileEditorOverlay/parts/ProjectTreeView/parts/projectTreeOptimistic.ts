import type { ProjectTreeEntry } from "@/shared/contracts";
import { getBasename } from "@/shared/pathUtils";
import { useProjectTreeStore } from "@/renderer/state/projectTreeStore";

/**
 * Optimistic edits to the cached project tree. A remote host makes every mutation a network
 * round trip, so the tree changes first and the host's reload converges on the same result.
 */
type TreeSlice = {
  directoryEntries: Record<string, ProjectTreeEntry[]>;
  expandedPaths: Record<string, boolean>;
};

export function getParentPath(path: string): string {
  return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
}

function isInSubtree(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

function sortEntries(entries: ProjectTreeEntry[]): ProjectTreeEntry[] {
  return [...entries].sort((a, b) => {
    if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
}

function insertEntry(
  directoryEntries: Record<string, ProjectTreeEntry[]>,
  entry: ProjectTreeEntry,
): Record<string, ProjectTreeEntry[]> {
  const parentPath = getParentPath(entry.path);
  const siblings = directoryEntries[parentPath];
  if (!siblings || siblings.some((sibling) => sibling.path === entry.path)) return directoryEntries;
  return { ...directoryEntries, [parentPath]: sortEntries([...siblings, entry]) };
}

function removeEntryFromParent(
  directoryEntries: Record<string, ProjectTreeEntry[]>,
  path: string,
): Record<string, ProjectTreeEntry[]> {
  const parentPath = getParentPath(path);
  const siblings = directoryEntries[parentPath];
  if (!siblings?.some((sibling) => sibling.path === path)) return directoryEntries;
  return { ...directoryEntries, [parentPath]: siblings.filter((sibling) => sibling.path !== path) };
}

function remapPath(path: string, from: string, to: string): string {
  return path === from ? to : `${to}${path.slice(from.length)}`;
}

function remapSubtree(slice: TreeSlice, from: string, to: string): TreeSlice {
  const directoryEntries: Record<string, ProjectTreeEntry[]> = {};
  for (const [key, entries] of Object.entries(slice.directoryEntries)) {
    if (!isInSubtree(key, from)) {
      directoryEntries[key] = entries;
      continue;
    }
    directoryEntries[remapPath(key, from, to)] = entries.map((entry) => ({
      ...entry,
      path: remapPath(entry.path, from, to),
    }));
  }
  const expandedPaths: Record<string, boolean> = {};
  for (const [key, expanded] of Object.entries(slice.expandedPaths)) {
    expandedPaths[isInSubtree(key, from) ? remapPath(key, from, to) : key] = expanded;
  }
  return { directoryEntries, expandedPaths };
}

function dropSubtree(slice: TreeSlice, root: string): TreeSlice {
  const directoryEntries = Object.fromEntries(
    Object.entries(slice.directoryEntries).filter(([key]) => !isInSubtree(key, root)),
  );
  const expandedPaths = Object.fromEntries(
    Object.entries(slice.expandedPaths).filter(([key]) => !isInSubtree(key, root)),
  );
  return { directoryEntries, expandedPaths };
}

function differingKeys<T>(prev: Record<string, T>, next: Record<string, T>): string[] {
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  return [...keys].filter((key) => prev[key] !== next[key]);
}

/** Applies `edit` to the tree store and returns a rollback that restores only what it touched. */
function applyEdit(edit: (slice: TreeSlice) => TreeSlice): () => void {
  const before = useProjectTreeStore.getState();
  const next = edit({
    directoryEntries: before.directoryEntries,
    expandedPaths: before.expandedPaths,
  });
  const touchedEntries = differingKeys(before.directoryEntries, next.directoryEntries);
  const touchedExpanded = differingKeys(before.expandedPaths, next.expandedPaths);
  useProjectTreeStore.setState(next);
  return () => {
    useProjectTreeStore.setState((current) => {
      // A root switch resets the store; the previous root's snapshot no longer applies.
      if (current.generation !== before.generation) return {};
      const directoryEntries = { ...current.directoryEntries };
      for (const key of touchedEntries) {
        if (key in before.directoryEntries) directoryEntries[key] = before.directoryEntries[key]!;
        else delete directoryEntries[key];
      }
      const expandedPaths = { ...current.expandedPaths };
      for (const key of touchedExpanded) {
        if (key in before.expandedPaths) expandedPaths[key] = before.expandedPaths[key]!;
        else delete expandedPaths[key];
      }
      return { directoryEntries, expandedPaths };
    });
  };
}

export function optimisticCreate(entry: ProjectTreeEntry): () => void {
  return applyEdit((slice) => ({
    ...slice,
    directoryEntries: insertEntry(slice.directoryEntries, entry),
  }));
}

export function optimisticRemove(path: string): () => void {
  return applyEdit((slice) => {
    const next = dropSubtree(slice, path);
    return { ...next, directoryEntries: removeEntryFromParent(next.directoryEntries, path) };
  });
}

/** Renames or moves `path`; returns null when the move is not expressible locally. */
export function optimisticMove(path: string, nextPath: string): (() => void) | null {
  if (path === nextPath || isInSubtree(nextPath, path)) return null;
  return applyEdit((slice) => {
    const entry = slice.directoryEntries[getParentPath(path)]?.find((item) => item.path === path);
    const removed = removeEntryFromParent(slice.directoryEntries, path);
    const remapped = remapSubtree({ ...slice, directoryEntries: removed }, path, nextPath);
    if (!entry) return remapped;
    return {
      ...remapped,
      directoryEntries: insertEntry(remapped.directoryEntries, {
        ...entry,
        path: nextPath,
        name: getBasename(nextPath) || entry.name,
      }),
    };
  });
}
