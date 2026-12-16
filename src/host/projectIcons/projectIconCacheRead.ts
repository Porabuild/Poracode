import type Database from "better-sqlite3";
import type { Project } from "@/shared/contracts";
import { isHomeProject } from "@/shared/homeScope";
import {
  isValidProjectIconDataUrl,
  parseProjectIcon,
  projectSupportsFileIcons,
} from "@/shared/projectIcon";
import { getProjectFsPath } from "@/shared/wsl";

/**
 * Derived/disposable host cache for resolved project icon `data:` URLs.
 * Stored in `app_state` under a versioned key so no SQLite schema migration
 * or Rust writer digest bump is required. Incrementing `DISCOVERY_VERSION`
 * causes the background refresher to re-probe existing projects safely.
 */
export const PROJECT_ICON_CACHE_KEY = "project-icon-cache:v1";
export const PROJECT_ICON_DISCOVERY_VERSION = 1;

export interface CachedProjectIconEntry {
  readonly key: string;
  readonly dataUrl: string | null;
  readonly discoveryVersion: number;
}

export interface StoredProjectIconCache {
  readonly version: 1;
  readonly entries: Record<string, CachedProjectIconEntry>;
}

/** Build the cache key tying a cached icon to a project's root path and icon spec. */
export function projectIconCacheKey(
  project: Pick<Project, "id" | "icon" | "location" | "remoteServerId">,
): string | null {
  if (isHomeProject(project) || !projectSupportsFileIcons(project)) return null;
  const spec = parseProjectIcon(project.icon);
  if (spec?.kind === "lucide" || spec?.kind === "none") return null;
  let rootPath: string;
  try {
    rootPath = getProjectFsPath(project.location);
  } catch {
    return null;
  }
  if (!rootPath) return null;
  const specKey = spec?.kind === "file" ? `file:${spec.path}` : "auto";
  return `${rootPath}|${specKey}`;
}

/** Parse a stored `project-icon-cache:v1` JSON blob safely. */
export function parseStoredCache(raw: string | undefined): Record<string, CachedProjectIconEntry> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Partial<StoredProjectIconCache>;
    if (parsed?.version !== 1 || !parsed.entries || typeof parsed.entries !== "object") {
      return {};
    }
    const entries: Record<string, CachedProjectIconEntry> = {};
    for (const [projectId, entry] of Object.entries(parsed.entries)) {
      if (
        !entry ||
        typeof entry !== "object" ||
        typeof entry.key !== "string" ||
        typeof entry.discoveryVersion !== "number"
      ) {
        continue;
      }
      if (entry.dataUrl !== null && !isValidProjectIconDataUrl(entry.dataUrl)) continue;
      entries[projectId] = {
        key: entry.key,
        dataUrl: entry.dataUrl,
        discoveryVersion: entry.discoveryVersion,
      };
    }
    return entries;
  } catch {
    return {};
  }
}

// Per-database-handle parse cache keyed by the raw JSON string stored in
// `app_state` (for direct SQLite unit tests).
const readMemo = new WeakMap<
  Database.Database,
  { raw: string; entries: Record<string, CachedProjectIconEntry> }
>();

/** Invalidate the per-database parse memo after writing updated cache entries. */
export function invalidateProjectIconCacheReadMemo(sqlite: Database.Database): void {
  readMemo.delete(sqlite);
}

/** Read cached project icon entries from a SQLite handle without async DB dependencies. */
export function readProjectIconCacheEntries(
  sqlite: Database.Database,
): Record<string, CachedProjectIconEntry> {
  try {
    const row = sqlite
      .prepare("SELECT value FROM app_state WHERE key = ?")
      .get(PROJECT_ICON_CACHE_KEY) as { value: string } | undefined;
    if (!row?.value) {
      readMemo.delete(sqlite);
      return {};
    }
    const cached = readMemo.get(sqlite);
    if (cached && cached.raw === row.value) {
      return cached.entries;
    }
    const entries = parseStoredCache(row.value);
    readMemo.set(sqlite, { raw: row.value, entries });
    return entries;
  } catch {
    return {};
  }
}

/**
 * Attach cached `iconDataUrl` onto a single project without touching the disk.
 * Safe to call on the synchronous DB read path.
 */
export function attachCachedProjectIcon(
  project: Project,
  entries: Record<string, CachedProjectIconEntry>,
): Project {
  const key = projectIconCacheKey(project);
  if (!key) return project;
  const entry = entries[project.id];
  if (!entry || entry.key !== key || !entry.dataUrl) return project;
  return { ...project, iconDataUrl: entry.dataUrl };
}

/** Attach cached `iconDataUrl` onto a batch of projects using one cache lookup. */
export function attachCachedProjectIcons(
  projects: readonly Project[],
  sqlite: Database.Database,
): Project[] {
  if (projects.length === 0) return [];
  const entries = readProjectIconCacheEntries(sqlite);
  if (Object.keys(entries).length === 0) return [...projects];
  return projects.map((project) => attachCachedProjectIcon(project, entries));
}
