// Warms a new worktree's private Cargo build directory with third-party crates
// that another checkout of this repository already compiled. Copy-on-write
// filesystems (ReFS Dev Drives, APFS, Btrfs) share the blocks; elsewhere this
// writes roughly what compiling the same crates would have written.

import { execFileSync } from "node:child_process";
import {
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Units touched more recently may still be written by an ungated Cargo run. */
const SETTLED_MS = 60_000;
/** Minimum interval between automatic stale-artifact sweeps per build directory. */
export const PRUNE_INTERVAL_MS = 12 * 60 * 60_000;
/** Workspace artifacts untouched longer than this may be dropped once superseded. */
export const PRUNE_MAX_AGE_MS = 2 * 24 * 60 * 60_000;
/** Artifacts built within this window of the crate's newest artifact stay together. */
export const PRUNE_WAVE_WINDOW_MS = 30 * 60_000;
const PRUNE_STAMP_FILE = ".poracode-prune-stamp";

/**
 * Splits Cargo.lock packages into third-party registry packages and local
 * workspace packages. Workspace crates are never seeded across checkouts, and
 * registry crates (which APFS/ReFS share via CoW) are never pruned.
 */
function lockfilePackages(lockfile) {
  const registry = new Set();
  const workspace = new Set();
  for (const block of lockfile.replaceAll("\r\n", "\n").split("[[package]]\n").slice(1)) {
    const name = /^name = "([^"]+)"$/mu.exec(block)?.[1];
    if (name) (/^source = /mu.test(block) ? registry : workspace).add(name);
  }
  for (const name of workspace) registry.delete(name);
  return { registry, workspace };
}

/**
 * Registry packages only. Workspace crates must never be copied: Cargo compares
 * their relative paths and file times, so another checkout's build looks fresh.
 */
export function registryPackages(lockfile) {
  return lockfilePackages(lockfile).registry;
}

export function workspacePackages(lockfile) {
  return lockfilePackages(lockfile).workspace;
}

function siblingNativeRoots(nativeRoot) {
  try {
    return execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd: nativeRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    })
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("worktree "))
      .map((line) => join(resolve(line.slice("worktree ".length)), "native"));
  } catch {
    return [];
  }
}

const readText = (path) => (existsSync(path) ? readFileSync(path, "utf8") : null);

/** Cargo output directories, from `debug` down to `smoke/<triple>/ci-release`. */
function outputDirectories(target, depth = 3, isRoot = true) {
  let entries;
  if (isRoot) {
    entries = readdirSync(target, { withFileTypes: true });
  } else {
    try {
      entries = readdirSync(target, { withFileTypes: true });
    } catch {
      return [];
    }
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .flatMap(({ name }) => {
      const path = join(target, name);
      if (existsSync(join(path, "build"))) return [name];
      return depth > 1
        ? outputDirectories(path, depth - 1, false).map((child) => join(name, child))
        : [];
    });
}

function safeMtimeMs(path, fallbackMs) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return fallbackMs;
  }
}

function latestMtimeMs(path, depth = 1, fallbackMs = Date.now()) {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return fallbackMs;
  }
  let latest = stat.mtimeMs;
  if (depth <= 0 || !stat.isDirectory()) return latest;
  let entries;
  try {
    entries = readdirSync(path, { withFileTypes: true });
  } catch {
    // Fail closed so an unreadable/rotating directory protects the crate.
    return fallbackMs;
  }
  for (const entry of entries) {
    const child = join(path, entry.name);
    const mtime = entry.isDirectory()
      ? latestMtimeMs(child, depth - 1, fallbackMs)
      : safeMtimeMs(child, fallbackMs);
    if (mtime > latest) latest = mtime;
  }
  return latest;
}

/** Maps a Cargo fingerprint stem to the prefix Cargo uses under `incremental/`. */
function incrementalPrefixForStem(stem) {
  for (const prefix of ["test-integration-test-", "test-lib-", "test-bin-", "lib-", "bin-"]) {
    if (stem.startsWith(prefix)) return stem.slice(prefix.length).replaceAll("-", "_");
  }
  return null;
}

/**
 * Inspects a Cargo build-dir unit using only O(1) directory stats (`unit`,
 * `out`, `run`) plus its `fingerprint/` metadata (<= 5 files, never walking
 * `out/*.rcgu.o`). Distinguishes compile mode (`profile` hash + `CLIPPY` dep
 * marker) and `"features"` so `cargo clippy`/`check`, `cargo test`/`build`, and
 * distinct feature sets never evict each other's active artifacts.
 */
function inspectBuildUnit(unitPath, now) {
  let mtimeMs = safeMtimeMs(unitPath, now);
  for (const sub of ["out", "run"]) {
    const subPath = join(unitPath, sub);
    if (existsSync(subPath)) {
      const subMs = safeMtimeMs(subPath, now);
      if (subMs > mtimeMs) mtimeMs = subMs;
    }
  }
  const fingerprintDir = join(unitPath, "fingerprint");
  if (!existsSync(fingerprintDir)) return { targetKey: null, incrementalPrefix: null, mtimeMs };
  const fpMs = safeMtimeMs(fingerprintDir, now);
  if (fpMs > mtimeMs) mtimeMs = fpMs;

  let entries;
  try {
    entries = readdirSync(fingerprintDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  } catch {
    return { targetKey: null, incrementalPrefix: null, mtimeMs: now };
  }
  let stem = null;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.endsWith(".json") && !stem) stem = entry.name.slice(0, -".json".length);
    const childMs = safeMtimeMs(join(fingerprintDir, entry.name), now);
    if (childMs > mtimeMs) mtimeMs = childMs;
  }
  if (!stem || stem.startsWith("run-build-script-")) {
    return { targetKey: null, incrementalPrefix: null, mtimeMs };
  }
  let profile = null;
  let features = "";
  try {
    const parsed = JSON.parse(readFileSync(join(fingerprintDir, `${stem}.json`), "utf8"));
    profile = parsed?.profile ?? null;
    features = typeof parsed?.features === "string" ? parsed.features : "";
  } catch {
    return { targetKey: null, incrementalPrefix: null, mtimeMs: now };
  }
  const depPath = join(fingerprintDir, `dep-${stem}`);
  let isClippy = false;
  if (existsSync(depPath)) {
    try {
      isClippy = readFileSync(depPath).includes("CLIPPY");
    } catch {
      return { targetKey: null, incrementalPrefix: null, mtimeMs: now };
    }
  }
  const targetKey = JSON.stringify([stem, profile, features, isClippy]);
  const incrementalPrefix = stem.startsWith("build-script-")
    ? null
    : incrementalPrefixForStem(stem);
  return { targetKey, incrementalPrefix, mtimeMs };
}

function pruneSuperseded(entries, { now, keepCount = 1 }) {
  if (entries.length <= keepCount) return 0;
  const sorted = [...entries].sort((a, b) => b.mtimeMs - a.mtimeMs);
  const newestMs = sorted[0].mtimeMs;
  let removed = 0;
  for (let index = keepCount; index < sorted.length; index += 1) {
    const entry = sorted[index];
    if (now - entry.mtimeMs <= PRUNE_MAX_AGE_MS) continue;
    if (newestMs - entry.mtimeMs <= PRUNE_WAVE_WINDOW_MS) continue;
    try {
      rmSync(entry.path, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Skip locked (e.g. Windows EBUSY/EPERM) or concurrently removed entries.
    }
  }
  return removed;
}

/**
 * Removes superseded workspace crate build hashes and incremental sessions from
 * `<nativeRoot>/<directory>` while keeping every distinct active Cargo target
 * kind (build scripts, lib, bin, tests), recent builds, active builds, and all
 * CoW-shared third-party registry crates intact.
 */
export function pruneStaleNativeBuild(
  nativeRoot,
  { directory = "target", env = process.env, now = Date.now() } = {},
) {
  const target = join(nativeRoot, directory);
  if (env.CI || env.PORACODE_NATIVE_PRUNE === "0") return null;

  // Check throttle stamp first (1 statSync) before reading Cargo.lock.
  const stampPath = join(target, PRUNE_STAMP_FILE);
  try {
    const stampMtime = statSync(stampPath, { throwIfNoEntry: false })?.mtimeMs;
    if (stampMtime !== undefined && now - stampMtime < PRUNE_INTERVAL_MS) return null;
  } catch {
    // Non-directory target or inaccessible stamp; handled below.
  }
  if (!existsSync(target)) return null;

  const lockfile = readText(join(nativeRoot, "Cargo.lock"));
  if (lockfile === null) return null;

  try {
    const workspace = workspacePackages(lockfile);
    let removedUnits = 0;
    let removedIncremental = 0;

    for (const output of outputDirectories(target, 3)) {
      const activeTargetKeysByPrefix = new Map();
      const activePrefixes = new Set();
      const buildDir = join(target, output, "build");
      if (!existsSync(buildDir)) continue;

      for (const pkgEntry of readdirSync(buildDir, { withFileTypes: true })) {
        if (!pkgEntry.isDirectory() || !workspace.has(pkgEntry.name)) continue;
        const pkgDir = join(buildDir, pkgEntry.name);
        const pkgIdent = pkgEntry.name.replaceAll("-", "_");
        let unitDirs;
        try {
          unitDirs = readdirSync(pkgDir, { withFileTypes: true }).filter((entry) =>
            entry.isDirectory(),
          );
        } catch {
          activePrefixes.add(pkgIdent);
          continue;
        }
        if (unitDirs.length === 0) continue;

        const byTarget = new Map();
        const pkgTargetsByPrefix = new Map();
        let active = false;
        for (const unitEntry of unitDirs) {
          const unitPath = join(pkgDir, unitEntry.name);
          const info = inspectBuildUnit(unitPath, now);
          if (now - info.mtimeMs < SETTLED_MS) {
            active = true;
            break;
          }
          if (!info.targetKey) continue;
          const list = byTarget.get(info.targetKey) ?? [];
          list.push({ path: unitPath, mtimeMs: info.mtimeMs });
          byTarget.set(info.targetKey, list);
          if (info.incrementalPrefix) {
            const keys = pkgTargetsByPrefix.get(info.incrementalPrefix) ?? new Set();
            keys.add(info.targetKey);
            pkgTargetsByPrefix.set(info.incrementalPrefix, keys);
          }
        }
        if (active) {
          activePrefixes.add(pkgIdent);
          continue;
        }
        for (const [prefix, keys] of pkgTargetsByPrefix.entries()) {
          const existing = activeTargetKeysByPrefix.get(prefix) ?? new Set();
          for (const key of keys) existing.add(key);
          activeTargetKeysByPrefix.set(prefix, existing);
        }
        for (const units of byTarget.values()) {
          removedUnits += pruneSuperseded(units, { now, keepCount: 1 });
        }
      }

      const incDir = join(target, output, "incremental");
      if (existsSync(incDir) && activeTargetKeysByPrefix.size > 0) {
        const byPrefix = new Map();
        for (const entry of readdirSync(incDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const sepIndex = entry.name.lastIndexOf("-");
          if (sepIndex <= 0) continue;
          const prefix = entry.name.slice(0, sepIndex);
          if (!activeTargetKeysByPrefix.has(prefix) || activePrefixes.has(prefix)) continue;
          const list = byPrefix.get(prefix) ?? [];
          list.push(join(incDir, entry.name));
          byPrefix.set(prefix, list);
        }
        for (const [prefix, sessionPaths] of byPrefix.entries()) {
          const keepCount = Math.max(1, activeTargetKeysByPrefix.get(prefix).size);
          if (sessionPaths.length <= keepCount) continue;
          const sessions = [];
          let active = false;
          for (const sessionPath of sessionPaths) {
            const mtimeMs = latestMtimeMs(sessionPath, 1, now);
            if (now - mtimeMs < SETTLED_MS) {
              active = true;
              break;
            }
            sessions.push({ path: sessionPath, mtimeMs });
          }
          if (active) continue;
          removedIncremental += pruneSuperseded(sessions, { now, keepCount });
        }
      }
    }

    const stampDate = new Date(now);
    writeFileSync(stampPath, `${stampDate.toISOString()}\n`);
    utimesSync(stampPath, stampDate, stampDate);
    return { removedUnits, removedIncremental };
  } catch (error) {
    console.warn(`[native-build-prune] skipped: ${error.message}`);
    return null;
  }
}

function findDonor(nativeRoot, roots, directory, toolchain, lockfile) {
  return roots
    .filter((root) => resolve(root) !== resolve(nativeRoot) && existsSync(join(root, directory)))
    .filter((root) => readText(join(root, "rust-toolchain.toml")) === toolchain)
    .map((root) => ({
      root,
      sameLock: readText(join(root, "Cargo.lock")) === lockfile,
      usedAt: statSync(join(root, directory)).mtimeMs,
      outputs: outputDirectories(join(root, directory)),
    }))
    .filter(({ outputs }) => outputs.length > 0)
    .sort((a, b) => Number(b.sameLock) - Number(a.sameLock) || b.usedAt - a.usedAt)[0];
}

/**
 * Seeds `<nativeRoot>/<directory>` when it does not exist yet. Best effort: Cargo
 * compiles whatever is missing. Returns the donor and package count, or null.
 */
export function seedNativeBuild(
  nativeRoot,
  { directory = "target", env = process.env, roots, now = Date.now() } = {},
) {
  const target = join(nativeRoot, directory);
  if (env.CI || existsSync(target)) return null;
  const toolchain = readText(join(nativeRoot, "rust-toolchain.toml"));
  const lockfile = readText(join(nativeRoot, "Cargo.lock"));
  if (toolchain === null || lockfile === null) return null;

  const packages = registryPackages(lockfile);
  // Same volume as the target, and ignored by Git and the source fingerprint.
  const staging = join(nativeRoot, "..", "tmp", `native-seed-${process.pid}`);
  let count = 0;
  try {
    const siblings = roots ?? siblingNativeRoots(nativeRoot);
    const donor = findDonor(nativeRoot, siblings, directory, toolchain, lockfile);
    if (!donor) return null;
    for (const output of donor.outputs) {
      const source = join(donor.root, directory, output, "build");
      for (const name of readdirSync(source)) {
        if (!packages.has(name)) continue;
        for (const unit of readdirSync(join(source, name))) {
          const from = join(source, name, unit);
          if (now - latestMtimeMs(from, 1, now) < SETTLED_MS) continue;
          const to = join(staging, output, "build", name, unit);
          mkdirSync(dirname(to), { recursive: true });
          cpSync(from, to, {
            recursive: true,
            preserveTimestamps: true,
            mode: constants.COPYFILE_FICLONE,
          });
          count += 1;
        }
      }
    }
    if (count === 0) return null;
    mkdirSync(dirname(target), { recursive: true });
    renameSync(staging, target);
    return { donor: donor.root, units: count };
  } catch (error) {
    console.warn(`[native-build-seed] skipped: ${error.message}`);
    return null;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
