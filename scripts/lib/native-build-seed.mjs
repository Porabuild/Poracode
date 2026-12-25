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
} from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Units touched more recently may still be written by an ungated Cargo run. */
const SETTLED_MS = 60_000;

/**
 * Registry packages only. Workspace crates must never be copied: Cargo compares
 * their relative paths and file times, so another checkout's build looks fresh.
 */
export function registryPackages(lockfile) {
  const names = new Set();
  const local = new Set();
  for (const block of lockfile.replaceAll("\r\n", "\n").split("[[package]]\n").slice(1)) {
    const name = /^name = "([^"]+)"$/mu.exec(block)?.[1];
    if (name) (/^source = /mu.test(block) ? names : local).add(name);
  }
  return new Set([...names].filter((name) => !local.has(name)));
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
function outputDirectories(target, depth = 3) {
  return readdirSync(target, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap(({ name }) => {
      const path = join(target, name);
      if (existsSync(join(path, "build"))) return [name];
      return depth > 1 ? outputDirectories(path, depth - 1).map((child) => join(name, child)) : [];
    });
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
          const parts = [from, ...readdirSync(from).map((part) => join(from, part))];
          if (parts.some((part) => now - statSync(part).mtimeMs < SETTLED_MS)) continue;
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
