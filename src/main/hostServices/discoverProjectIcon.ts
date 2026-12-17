import { existsSync, readdirSync, realpathSync, statSync, type Dirent } from "node:fs";
import { basename, extname, join, posix, relative, resolve, sep } from "node:path";
import type { ProjectLocation } from "@/shared/contracts";
import { getProjectFsPath } from "@/shared/wsl";

/** Max bytes for a candidate icon file on disk before skipping. */
const MAX_RASTER_BYTES = 8 * 1024 * 1024;
const MAX_SVG_BYTES = 2 * 1024 * 1024;

/** Bounded BFS traversal limits so large monorepos stay fast. */
const MAX_WALK_DEPTH = 4;
const MAX_WALK_DIRS = 400;
const MAX_WALK_ENTRIES = 8000;
const MAX_DIR_ENTRIES = 128;

/** Cap on what the picker lists so a monorepo cannot flood the popover. */
const MAX_LISTED_ICONS = 12;

const IMAGES = new Set([".svg", ".png", ".ico", ".jpg", ".jpeg", ".webp"]);
const RASTERS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

const SKIP_DIRS = new Set([
  "node_modules",
  "target",
  "dist",
  "out",
  "build",
  "DerivedData",
  "Pods",
  "vendor",
  "third_party",
  "artifacts",
  "examples",
  "fixtures",
  "test",
  "tests",
  "coverage",
  "tmp",
  "research",
  "tools",
]);

const APP_ICON_DIRS = new Set([
  "src-tauri/icons",
  "resources",
  "icons",
  "extension/icons",
  "packaging",
]);

const ASSET_PARENTS = new Set([
  "",
  "public",
  "static",
  "assets",
  "icons",
  "packaging",
  "resources",
  "art",
  "app",
  "site",
  "web",
  "website",
]);

export type DiscoveredIconKind = "appiconset" | "icns" | "windows" | "file";

export interface IconCandidate {
  /** Project-relative path using forward slashes. */
  readonly rel: string;
  readonly kind: DiscoveredIconKind;
  readonly tier: number;
  readonly subtier: number;
  readonly depth: number;
  readonly named: boolean;
}

/**
 * Direct probes for paths the BFS walk skips (`build/`, dot-folders like `.idea/`)
 * or standard iOS/macOS/Electron/Tauri catalogs that a busy tree shouldn't hide.
 */
const FIXED_PROBES: ReadonlyArray<{
  readonly rel: string;
  readonly kind: DiscoveredIconKind;
  readonly tier: number;
  readonly subtier: number;
}> = [
  { rel: "Assets.xcassets/AppIcon.appiconset", kind: "appiconset", tier: 0, subtier: 0 },
  { rel: "ios/App/Assets.xcassets/AppIcon.appiconset", kind: "appiconset", tier: 0, subtier: 0 },
  {
    rel: "ios/App/App/Assets.xcassets/AppIcon.appiconset",
    kind: "appiconset",
    tier: 0,
    subtier: 0,
  },
  { rel: "build/icon.icns", kind: "icns", tier: 0, subtier: 2 },
  { rel: "build/icon.svg", kind: "file", tier: 0, subtier: 3 },
  { rel: "build/icon.png", kind: "file", tier: 0, subtier: 4 },
  { rel: "src-tauri/icons/128x128@2x.png", kind: "file", tier: 0, subtier: 4 },
  { rel: "resources/windows", kind: "windows", tier: 0, subtier: 5 },
  { rel: ".idea/icon.svg", kind: "file", tier: 2, subtier: 2 },
  { rel: ".idea/icon.png", kind: "file", tier: 3, subtier: 3 },
];

export interface DiscoveryScanResult {
  readonly root: string;
  readonly candidates: readonly IconCandidate[];
  readonly complete: boolean;
}

function isContainedPath(container: string, target: string): boolean {
  const normContainer = container.endsWith(sep) ? container : `${container}${sep}`;
  if (process.platform === "win32") {
    return target.toLowerCase().startsWith(normContainer.toLowerCase());
  }
  return target.startsWith(normContainer);
}

/** Resolve symlinks and verify `target` stays strictly inside `container`. */
export function resolveContainedFile(container: string, target: string): string | null {
  try {
    const resolvedContainer = realpathSync(container);
    const resolvedTarget = realpathSync(target);
    if (resolvedTarget === resolvedContainer) return null;
    if (!isContainedPath(resolvedContainer, resolvedTarget)) return null;
    return resolvedTarget;
  } catch {
    return null;
  }
}

function isNamed(rel: string, repoName: string): boolean {
  if (repoName.length < 2) return false;
  return rel
    .toLowerCase()
    .split("/")
    .slice(-3)
    .some((segment) => segment.includes(repoName));
}

function classifyWalkedFile(
  lower: string,
  relDir: string,
  parentName: string,
):
  | { readonly kind: DiscoveredIconKind; readonly tier: number; readonly subtier: number }
  | undefined {
  if (lower.endsWith(".icns")) return { kind: "icns", tier: 0, subtier: 2 };
  if (lower === "app-icon.svg") return { kind: "file", tier: 0, subtier: 3 };
  if (lower === "app-icon.png") return { kind: "file", tier: 0, subtier: 4 };
  if (APP_ICON_DIRS.has(relDir)) {
    if (lower === "icon.svg") return { kind: "file", tier: 0, subtier: 3 };
    if (lower === "icon.png") return { kind: "file", tier: 0, subtier: 4 };
  }
  if (lower === "apple-touch-icon.png") return { kind: "file", tier: 1, subtier: 0 };
  if (lower === "favicon.svg") return { kind: "file", tier: 2, subtier: 0 };
  if (lower === "favicon.png") return { kind: "file", tier: 3, subtier: 0 };
  if (lower === "favicon.ico") return { kind: "file", tier: 3, subtier: 2 };

  if (!ASSET_PARENTS.has(parentName)) return undefined;
  if (lower === "icon.svg") return { kind: "file", tier: 2, subtier: 1 };
  if (lower === "icon.png") return { kind: "file", tier: 3, subtier: 1 };
  if (lower === "logo.svg") return { kind: "file", tier: 4, subtier: 0 };
  if (lower === "logo.png") return { kind: "file", tier: 4, subtier: 1 };
  return undefined;
}

function compareCandidate(a: IconCandidate, b: IconCandidate): number {
  const aGroup = a.tier === 0 ? 0 : 1;
  const bGroup = b.tier === 0 ? 0 : 1;
  if (aGroup !== bGroup) return aGroup - bGroup;
  // Shallower depth beats tier within web icons (root favicon beats nested site icon),
  // while tier still breaks ties at the same depth (apple-touch-icon > favicon.svg > png > logo).
  if (a.depth !== b.depth) return a.depth - b.depth;
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.named !== b.named) return a.named ? -1 : 1;
  if (a.subtier !== b.subtier) return a.subtier - b.subtier;
  return a.rel.localeCompare(b.rel);
}

/**
 * Scan a project directory for icon candidates in priority order.
 * Mirrors OpenCode's tiered discovery (fixed probes + bounded BFS walk).
 */
export function scanProjectIconCandidates(rootDir: string): DiscoveryScanResult | null {
  let root: string;
  try {
    root = realpathSync(resolve(rootDir));
  } catch {
    return null;
  }

  let rootEntries: Dirent[];
  try {
    rootEntries = readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }

  let complete = true;
  const repoName = basename(root).toLowerCase();
  const byRel = new Map<string, IconCandidate>();

  const add = (rel: string, kind: DiscoveredIconKind, tier: number, subtier: number) => {
    const normalized = rel.split(sep).join("/");
    const depth = normalized.split("/").length;
    const next: IconCandidate = {
      rel: normalized,
      kind,
      tier,
      subtier,
      depth,
      named: isNamed(normalized, repoName),
    };
    const existing = byRel.get(normalized);
    if (!existing || compareCandidate(next, existing) < 0) {
      byRel.set(normalized, next);
    }
  };

  for (const probe of FIXED_PROBES) {
    const full = join(root, ...probe.rel.split("/"));
    if (existsSync(full)) add(probe.rel, probe.kind, probe.tier, probe.subtier);
  }

  const queue: Array<{
    readonly dir: string;
    readonly rel: string;
    readonly depth: number;
    readonly entries?: Dirent[];
  }> = [{ dir: root, rel: "", depth: 0, entries: rootEntries }];

  let dirsVisited = 0;
  let entriesVisited = 0;

  for (let head = 0; head < queue.length; head += 1) {
    if (dirsVisited >= MAX_WALK_DIRS || entriesVisited >= MAX_WALK_ENTRIES) {
      complete = false;
      break;
    }
    dirsVisited += 1;
    const current = queue[head]!;
    let entries = current.entries;
    if (!entries) {
      try {
        entries = readdirSync(current.dir, { withFileTypes: true });
      } catch {
        complete = false;
        continue;
      }
    }
    const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
    const relDir = current.rel.toLowerCase();
    const parentName = relDir ? posix.basename(relDir) : "";

    for (const entry of sorted) {
      if (entriesVisited >= MAX_WALK_ENTRIES) {
        complete = false;
        break;
      }
      entriesVisited += 1;
      if (entry.name.startsWith(".")) continue;

      const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
      const childDepth = current.depth + 1;
      const lower = entry.name.toLowerCase();

      if (entry.isDirectory()) {
        if (lower.endsWith(".appiconset")) {
          add(rel, "appiconset", 0, 0);
          continue;
        }
        if (childDepth < MAX_WALK_DEPTH && !SKIP_DIRS.has(entry.name)) {
          queue.push({ dir: join(current.dir, entry.name), rel, depth: childDepth });
        }
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;

      const classified = classifyWalkedFile(lower, relDir, parentName);
      if (classified) {
        add(rel, classified.kind, classified.tier, classified.subtier);
      }
    }
  }

  return {
    root,
    candidates: Array.from(byRel.values()).sort(compareCandidate),
    complete,
  };
}

/** Pick the best image file inside an `.appiconset` or `resources/windows` directory. */
export function pickDirectoryIconFile(
  root: string,
  dirPath: string,
  windows: boolean,
): string | null {
  let entries: Dirent[];
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }

  const rank = (file: string): number => {
    if (windows) {
      const size = Number(file.match(/^icon-(\d+)\.png$/i)?.[1]);
      return Number.isFinite(size) ? Math.abs(size - 128) : 9999;
    }
    if (/128|256/.test(file)) return 0;
    if (/512|64/.test(file)) return 1;
    return 2;
  };

  const files = entries
    .flatMap((entry) => {
      if (!entry.isFile() && !entry.isSymbolicLink()) return [];
      const ok = windows
        ? /^icon-\d+\.png$/i.test(entry.name)
        : IMAGES.has(extname(entry.name).toLowerCase());
      return ok ? [entry.name] : [];
    })
    .sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, MAX_DIR_ENTRIES);

  for (const name of files) {
    const resolved = resolveContainedFile(root, join(dirPath, name));
    if (!resolved) continue;
    if (isReadableImageFile(resolved)) return resolved;
  }
  return null;
}

export function isReadableImageFile(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  if (!IMAGES.has(ext) && ext !== ".icns") return false;
  try {
    const stats = statSync(filePath);
    const maxBytes = RASTERS.has(ext) || ext === ".icns" ? MAX_RASTER_BYTES : MAX_SVG_BYTES;
    return stats.isFile() && stats.size > 0 && stats.size <= maxBytes;
  } catch {
    return false;
  }
}

/**
 * Every browser-renderable icon image inside a project folder, in priority order
 * and relative to the project root (forward slashes). Used by ProjectIconPicker.
 */
export function listProjectIconFiles(location: ProjectLocation): string[] {
  let rootPath: string;
  try {
    rootPath = getProjectFsPath(location);
  } catch {
    return [];
  }
  if (!rootPath) return [];
  const scan = scanProjectIconCandidates(rootPath);
  if (!scan) return [];

  const found: string[] = [];
  const seen = new Set<string>();
  const pushRelative = (absPath: string) => {
    const rel = relative(scan.root, absPath).split(sep).join("/");
    if (!rel || rel.startsWith("..") || seen.has(rel)) return;
    seen.add(rel);
    found.push(rel);
  };

  for (const candidate of scan.candidates) {
    if (found.length >= MAX_LISTED_ICONS) break;
    // `.icns` cannot render directly in an <img> tag via file:// URL; host cache encodes it.
    if (candidate.kind === "icns") continue;
    const absTarget = resolveContainedFile(scan.root, join(scan.root, ...candidate.rel.split("/")));
    if (!absTarget) continue;
    if (candidate.kind === "appiconset" || candidate.kind === "windows") {
      const picked = pickDirectoryIconFile(scan.root, absTarget, candidate.kind === "windows");
      if (picked) pushRelative(picked);
      continue;
    }
    if (isReadableImageFile(absTarget)) {
      pushRelative(absTarget);
    }
  }

  return found;
}

/** Best browser-renderable icon image path relative to the project root, or null. */
export function detectProjectIconFile(location: ProjectLocation): string | null {
  return listProjectIconFiles(location)[0] ?? null;
}
