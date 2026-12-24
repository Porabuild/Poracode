// Shares built Rust helpers between the worktrees of one repository. A helper's
// key covers its sources, toolchain, profile and compiler settings, so a new
// worktree or smoke session stages an existing binary instead of compiling it.
//
// Local development only. CI and release builds never read or write this cache.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";

const FORMAT_VERSION = 1;
const MAX_CACHE_BYTES = 2 * 1024 ** 3;
const MAX_IDLE_MS = 14 * 24 * 60 * 60_000;
/** Another worktree may be copying an entry that was used this recently. */
const IN_USE_MS = 10 * 60_000;
const ENTRY_FILE = "entry.json";
const STAGING_PREFIX = "staging-";
/** The root may be a folder the user chose, so nothing else in it is ours to remove. */
const OWNED_NAME_RE = new RegExp(`^(?:[0-9a-f]{64}|${STAGING_PREFIX}.+)$`, "u");

/** Settings that change compiler output without changing a source file. */
const COMPILER_ENV_RE =
  /^(?:RUSTUP_TOOLCHAIN|MACOSX_DEPLOYMENT_TARGET|SDKROOT|RUSTFLAGS|RUSTC.*|CARGO_ENCODED_RUSTFLAGS|CARGO_PROFILE_.+|CARGO_TARGET_.+|CARGO_BUILD_(?:RUSTFLAGS|RUSTC.*|TARGET)|(?:HOST_|TARGET_)?(?:CC|CXX|AR|CFLAGS|CXXFLAGS)(?:_.+)?)$/u;
/** Set by the prepare scripts for every local build, or only choose a directory. */
const NEUTRAL_ENV = new Set(["CARGO_TARGET_DIR", "CARGO_PROFILE_CI_RELEASE_INCREMENTAL"]);

function compilerSettings(env) {
  const settings = Object.keys(env)
    .filter((name) => COMPILER_ENV_RE.test(name) && !NEUTRAL_ENV.has(name) && env[name])
    .sort()
    .map((name) => [name, env[name]]);
  const cargoHome = env.CARGO_HOME?.trim() || join(homedir(), ".cargo");
  for (const name of ["config.toml", "config"]) {
    const path = join(cargoHome, name);
    if (existsSync(path)) settings.push([name, readFileSync(path, "utf8")]);
  }
  return settings;
}

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** Windows refuses to rename a directory while a virus scan holds a new file in it. */
function renameWhenFree(from, to) {
  for (let attempt = 1; ; attempt++) {
    try {
      return renameSync(from, to);
    } catch (error) {
      if (attempt === 10 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

/** Cache directory for a checkout, or null when builds here must not be shared. */
export function nativeArtifactCacheRoot(repoRoot, env = process.env) {
  if (env.CI || env.PORACODE_RELEASE_BUILD === "1") return null;
  const explicit = env.PORACODE_NATIVE_ARTIFACT_CACHE?.trim();
  if (explicit) return isAbsolute(explicit) ? explicit : null;
  try {
    const common = execFileSync(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    ).trim();
    return common ? join(common, "poracode-native-artifacts") : null;
  } catch {
    return null;
  }
}

/** Opens the cache for a checkout. Returns null where it is turned off. */
export function openNativeArtifactCache(
  repoRoot,
  { env = process.env, root = nativeArtifactCacheRoot(repoRoot, env), now = Date.now } = {},
) {
  if (!root) return null;
  const settings = compilerSettings(env);
  const entryPath = (parts) =>
    join(
      root,
      createHash("sha256")
        .update(JSON.stringify([FORMAT_VERSION, settings, parts]))
        .digest("hex"),
    );

  return {
    /** Paths of the cached `names`, or null. Every hit is checked against its digest. */
    lookup(parts, names) {
      const directory = entryPath(parts);
      try {
        const entry = JSON.parse(readFileSync(join(directory, ENTRY_FILE), "utf8"));
        if (entry.formatVersion !== FORMAT_VERSION) return null;
        const paths = names.map((name) => join(directory, name));
        if (!names.every((name, index) => entry.files?.[name] === sha256(paths[index])))
          return null;
        const used = new Date(now());
        utimesSync(join(directory, ENTRY_FILE), used, used);
        return paths;
      } catch {
        return null;
      }
    },

    /** Best effort: a build that cannot be shared is still a good build. */
    store(parts, files) {
      const directory = entryPath(parts);
      let staging;
      try {
        mkdirSync(root, { recursive: true });
        staging = mkdtempSync(join(root, STAGING_PREFIX));
        const digests = {};
        for (const file of files) {
          const name = basename(file);
          copyFileSync(file, join(staging, name), constants.COPYFILE_FICLONE);
          digests[name] = sha256(join(staging, name));
        }
        writeFileSync(
          join(staging, ENTRY_FILE),
          JSON.stringify({ formatVersion: FORMAT_VERSION, files: digests }),
        );
        // A lookup just missed, so an entry that already exists is damaged or
        // was published by another worktree a moment ago. Either can go.
        rmSync(directory, { recursive: true, force: true });
        renameWhenFree(staging, directory);
        pruneNativeArtifacts(root, { now: now() });
        return true;
      } catch (error) {
        console.warn(`[native-artifact-cache] not shared: ${error.message}`);
        return false;
      } finally {
        if (staging) rmSync(staging, { recursive: true, force: true });
      }
    },
  };
}

/** Drops idle entries, then the least recently used ones above the size limit. */
export function pruneNativeArtifacts(root, { now = Date.now(), maxBytes = MAX_CACHE_BYTES } = {}) {
  const entries = [];
  for (const { name } of readdirSync(root, { withFileTypes: true })) {
    if (!OWNED_NAME_RE.test(name)) continue;
    const path = join(root, name);
    try {
      const marker = join(path, ENTRY_FILE);
      const usedAt = statSync(existsSync(marker) ? marker : path).mtimeMs;
      const bytes = readdirSync(path).reduce(
        (sum, file) => sum + statSync(join(path, file)).size,
        0,
      );
      entries.push({ path, usedAt, bytes });
    } catch {
      // Another worktree removed it.
    }
  }
  let kept = 0;
  for (const { path, usedAt, bytes } of entries.sort((a, b) => b.usedAt - a.usedAt)) {
    const idle = now - usedAt;
    if (idle < IN_USE_MS || (idle < MAX_IDLE_MS && kept + bytes <= maxBytes)) kept += bytes;
    else rmSync(path, { recursive: true, force: true });
  }
}
