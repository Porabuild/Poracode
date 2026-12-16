import type Database from "@/shared/sqliteCompat";
import type { Project } from "@/shared/contracts";
import { readDatabaseAsync } from "@/host/db/asyncReads";
import { getAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import { isHomeProject } from "@/shared/homeScope";
import {
  isValidProjectIconDataUrl,
  parseProjectIcon,
  projectSupportsFileIcons,
} from "@/shared/projectIcon";
import { getProjectFsPath } from "@/shared/wsl";
import { resolveProjectIconDataUrl } from "./encodeProjectIcon";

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

interface StoredProjectIconCache {
  readonly version: 1;
  readonly entries: Record<string, CachedProjectIconEntry>;
}

const REFRESH_DEBOUNCE_MS = 120;
const REFRESH_CONCURRENCY = 4;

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

function parseStoredCache(raw: string | undefined): Record<string, CachedProjectIconEntry> {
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

// Per-native-writer in-memory cache so synchronous `dbGetProjects()` /
// `dbGetProject()` reads can attach cached icons without holding a Node SQLite handle.
let nativeReadMemo = new WeakMap<object, Record<string, CachedProjectIconEntry>>();

function currentNativeWriter(): object | null {
  try {
    return getAsyncDatabaseWrites();
  } catch {
    return null;
  }
}

function rememberNativeProjectIconCacheEntries(
  entries: Record<string, CachedProjectIconEntry>,
  writer: object | null = currentNativeWriter(),
): void {
  if (!writer) return;
  nativeReadMemo.set(writer, entries);
}

export function getCachedNativeProjectIconEntries(): Record<string, CachedProjectIconEntry> {
  const writer = currentNativeWriter();
  if (!writer) return {};
  return nativeReadMemo.get(writer) ?? {};
}

export function clearNativeProjectIconCacheForTests(): void {
  nativeReadMemo = new WeakMap();
}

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

export async function readProjectIconCacheEntriesAsync(): Promise<
  Record<string, CachedProjectIconEntry>
> {
  const writer = currentNativeWriter();
  const raw = await readDatabaseAsync("state", [PROJECT_ICON_CACHE_KEY]);
  const entries = parseStoredCache(raw ?? undefined);
  if (writer && currentNativeWriter() === writer) {
    rememberNativeProjectIconCacheEntries(entries, writer);
  }
  return entries;
}

function writeProjectIconCacheEntries(
  sqlite: Database.Database,
  entries: Record<string, CachedProjectIconEntry>,
): void {
  const payload: StoredProjectIconCache = { version: 1, entries };
  sqlite
    .prepare(
      "INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .run(PROJECT_ICON_CACHE_KEY, JSON.stringify(payload));
  readMemo.delete(sqlite);
}

async function writeProjectIconCacheEntriesAsync(
  writer: NonNullable<ReturnType<typeof getAsyncDatabaseWrites>>,
  entries: Record<string, CachedProjectIconEntry>,
): Promise<void> {
  const payload: StoredProjectIconCache = { version: 1, entries };
  await writer.executeOp("set_state", {
    key: PROJECT_ICON_CACHE_KEY,
    value: JSON.stringify(payload),
  });
  if (currentNativeWriter() === writer) {
    rememberNativeProjectIconCacheEntries(entries, writer);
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

/** Attach cached `iconDataUrl` onto a single project from the in-memory native cache. */
export function attachCachedProjectIconFromMemory(project: Project): Project {
  const entries = getCachedNativeProjectIconEntries();
  if (Object.keys(entries).length === 0) return project;
  return attachCachedProjectIcon(project, entries);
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

/** Attach cached `iconDataUrl` onto a batch of projects from the in-memory native cache. */
export function attachCachedProjectIconsFromMemory(projects: readonly Project[]): Project[] {
  if (projects.length === 0) return [];
  const entries = getCachedNativeProjectIconEntries();
  if (Object.keys(entries).length === 0) return [...projects];
  return projects.map((project) => attachCachedProjectIcon(project, entries));
}

async function computeRefreshedProjectIconCache(
  existing: Record<string, CachedProjectIconEntry>,
  projects: readonly Project[],
  isCancelled?: () => boolean,
): Promise<Record<string, CachedProjectIconEntry> | null> {
  if (isCancelled?.()) return null;
  const next: Record<string, CachedProjectIconEntry> = {};
  const liveIds = new Set(projects.map((p) => p.id));

  // Keep valid entries for live projects and drop removed projects.
  for (const [id, entry] of Object.entries(existing)) {
    if (liveIds.has(id)) next[id] = entry;
  }

  const work: Array<{ project: Project; key: string }> = [];
  let changed = Object.keys(next).length !== Object.keys(existing).length;

  for (const project of projects) {
    const key = projectIconCacheKey(project);
    if (!key) {
      if (next[project.id]) {
        delete next[project.id];
        changed = true;
      }
      continue;
    }
    const current = next[project.id];
    if (
      current &&
      current.key === key &&
      current.discoveryVersion >= PROJECT_ICON_DISCOVERY_VERSION
    ) {
      continue;
    }
    work.push({ project, key });
  }

  let cursor = 0;
  const worker = async () => {
    while (cursor < work.length) {
      if (isCancelled?.()) return;
      const item = work[cursor]!;
      cursor += 1;
      const spec = parseProjectIcon(item.project.icon);
      const resolved = await resolveProjectIconDataUrl(item.project.location, spec);
      if (isCancelled?.()) return;
      const prev = next[item.project.id];
      // Preserve an existing cached icon if a scan was incomplete (e.g. offline drive).
      if (!resolved.dataUrl && !resolved.complete && prev?.key === item.key && prev.dataUrl) {
        continue;
      }
      const updated: CachedProjectIconEntry = {
        key: item.key,
        dataUrl: resolved.dataUrl,
        discoveryVersion: PROJECT_ICON_DISCOVERY_VERSION,
      };
      if (
        !prev ||
        prev.key !== updated.key ||
        prev.dataUrl !== updated.dataUrl ||
        prev.discoveryVersion !== updated.discoveryVersion
      ) {
        next[item.project.id] = updated;
        changed = true;
      }
    }
  };

  if (work.length > 0) {
    const workers = Array.from({ length: Math.min(REFRESH_CONCURRENCY, work.length) }, () =>
      worker(),
    );
    await Promise.all(workers);
  }

  if (!changed || isCancelled?.()) return null;
  return next;
}

/**
 * Scan and persist `iconDataUrl` for any project whose cache entry is missing,
 * stale (different rootPath or icon spec), or from an older discovery version.
 * Returns `true` when at least one project's resolved icon changed.
 */
export async function refreshProjectIconCache(
  sqlite: Database.Database,
  projects: readonly Project[],
  options?: { readonly isCancelled?: () => boolean },
): Promise<boolean> {
  const isCancelled = options?.isCancelled;
  if (isCancelled?.()) return false;
  const existing = readProjectIconCacheEntries(sqlite);
  const next = await computeRefreshedProjectIconCache(existing, projects, isCancelled);
  if (!next) return false;
  writeProjectIconCacheEntries(sqlite, next);
  return true;
}

/**
 * Native async variant backed by `poracode-hostd` / `poracode-hostdb-writer`
 * `app_state` RPC ops (`read_state_keys` / `set_state`). Updates the in-memory
 * native cache so synchronous `dbGetProjects()` / `dbGetProject()` callers see
 * resolved icons without touching SQLite directly.
 */
export async function refreshNativeProjectIconCache(
  projects: readonly Project[],
  options?: { readonly isCancelled?: () => boolean },
): Promise<boolean> {
  const isCancelled = options?.isCancelled;
  if (isCancelled?.()) return false;
  const writer = getAsyncDatabaseWrites();
  if (!writer?.isReady) return false;
  const existing = await readProjectIconCacheEntriesAsync();
  if (isCancelled?.() || currentNativeWriter() !== writer) return false;
  const next = await computeRefreshedProjectIconCache(existing, projects, isCancelled);
  if (!next || isCancelled?.() || currentNativeWriter() !== writer) return false;
  await writeProjectIconCacheEntriesAsync(writer, next);
  return true;
}

function hasAnyCachedIconDataUrl(entries: Record<string, CachedProjectIconEntry>): boolean {
  return Object.values(entries).some((entry) => entry.dataUrl !== null);
}

/**
 * Debounced background coordinator owned by the host runtime. Runs off the hot
 * path on startup and after project mutations, and notifies listeners once when
 * any project's cached icon changes.
 */
export class ProjectIconRefreshCoordinator {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlightPromise: Promise<void> | null = null;
  private pending = false;
  private disposed = false;
  private hydratedFromNativeStore = false;

  constructor(
    private readonly deps: {
      readonly getSqlite?: () => Database.Database | null;
      readonly getProjects: () => readonly Project[];
      readonly onUpdated: () => void;
    },
  ) {}

  schedule(): void {
    if (this.disposed) return;
    if (this.inFlightPromise) {
      this.pending = true;
      return;
    }
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run();
    }, REFRESH_DEBOUNCE_MS);
  }

  private run(): Promise<void> {
    if (this.disposed || this.inFlightPromise) return this.inFlightPromise ?? Promise.resolve();
    this.pending = false;
    let task: Promise<void> | null = null;
    task = (async () => {
      try {
        const projects = this.deps.getProjects();
        if (this.deps.getSqlite) {
          const sqlite = this.deps.getSqlite();
          if (!sqlite || this.disposed) return;
          const updated = await refreshProjectIconCache(sqlite, projects, {
            isCancelled: () => this.disposed,
          });
          if (updated && !this.disposed) {
            this.deps.onUpdated();
          }
          return;
        }
        const hadMemo = Object.keys(getCachedNativeProjectIconEntries()).length > 0;
        const updated = await refreshNativeProjectIconCache(projects, {
          isCancelled: () => this.disposed,
        });
        const hydratedNow =
          !this.hydratedFromNativeStore &&
          !hadMemo &&
          hasAnyCachedIconDataUrl(getCachedNativeProjectIconEntries());
        if (Object.keys(getCachedNativeProjectIconEntries()).length > 0) {
          this.hydratedFromNativeStore = true;
        }
        if ((updated || hydratedNow) && !this.disposed) {
          this.deps.onUpdated();
        }
      } catch {
        // Best-effort derived cache; never disrupt host startup or project mutations.
      } finally {
        if (this.inFlightPromise === task) {
          this.inFlightPromise = null;
        }
        if (this.pending && !this.disposed) {
          this.pending = false;
          this.schedule();
        }
      }
    })();
    this.inFlightPromise = task;
    return task;
  }

  dispose(): Promise<void> {
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    return this.inFlightPromise ?? Promise.resolve();
  }
}
