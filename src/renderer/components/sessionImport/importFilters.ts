import {
  matchesImportQuery,
  type ImportSessionFacets,
  type ImportableSession,
} from "@/shared/contracts";
import { isSameFolderPath } from "@/shared/pathUtils";
import { isWindows } from "@/renderer/bridge";

export const ALL = "all";

export interface ImportFilters {
  agentKind: string;
  folder: string;
  query: string;
}

export const EMPTY_FILTERS: ImportFilters = { agentKind: ALL, folder: ALL, query: "" };

export function isUnfilteredImport(filters: ImportFilters): boolean {
  return filters.agentKind === ALL && filters.folder === ALL && filters.query.trim() === "";
}

export function hasActiveImportFilters(filters: ImportFilters, hideImported: boolean): boolean {
  return !isUnfilteredImport(filters) || hideImported;
}

/**
 * The scan already applied these filters to every session; re-applying them
 * to the page makes the list react to a keystroke before the debounced rescan
 * lands. Both sides use the same predicate, so the rescan never drops a match.
 */
export function applyImportFilters(
  sessions: readonly ImportableSession[],
  filters: ImportFilters,
): ImportableSession[] {
  return sessions.filter(
    (session) =>
      (filters.agentKind === ALL || session.agentKind === filters.agentKind) &&
      (filters.folder === ALL || isSameFolderPath(session.cwd, filters.folder, isWindows())) &&
      matchesImportQuery(session, filters.query),
  );
}

/**
 * Mirrors the host scanner's cross-filtered facet computation so non-truncated
 * hosts can filter completely locally without issuing redundant RPCs.
 */
export function computeImportFacets(
  sessions: readonly ImportableSession[],
  filters: Pick<ImportFilters, "agentKind" | "folder">,
): ImportSessionFacets {
  const windows = isWindows();
  const agentKindSet = new Set<string>();
  const folderSet = new Set<string>();
  for (const session of sessions) {
    if (filters.folder === ALL || isSameFolderPath(session.cwd, filters.folder, windows)) {
      agentKindSet.add(session.agentKind);
    }
    if (session.cwd && (filters.agentKind === ALL || session.agentKind === filters.agentKind)) {
      folderSet.add(session.cwd);
    }
  }
  const sortCaseInsensitive = (left: string, right: string) =>
    left.toLowerCase().localeCompare(right.toLowerCase());
  return {
    agentKinds: [...agentKindSet].toSorted(sortCaseInsensitive),
    folders: [...folderSet].toSorted(sortCaseInsensitive),
  };
}

/** Drops a dropdown selection the latest scan no longer offers; adopts the scan's folder spelling. */
export function reconcileFilters(
  filters: ImportFilters,
  facets: ImportSessionFacets,
): ImportFilters {
  const folder =
    filters.folder === ALL
      ? ALL
      : (facets.folders.find((entry) => isSameFolderPath(entry, filters.folder, isWindows())) ??
        ALL);
  const agentKind = facets.agentKinds.includes(filters.agentKind) ? filters.agentKind : ALL;
  return folder === filters.folder && agentKind === filters.agentKind
    ? filters
    : { ...filters, agentKind, folder };
}

export function folderBasename(path: string): string {
  return path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;
}

/**
 * Keeps the last two path segments so worktrees or folders sharing a leaf name
 * stay distinguishable without overflowing row metadata.
 */
export function compactFolderPath(path: string): string {
  const parts = path.split(/[\\/]/u).filter(Boolean);
  if (parts.length <= 2) return path;
  return `…/${parts.slice(-2).join("/")}`;
}
