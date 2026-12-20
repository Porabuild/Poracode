/**
 * Workspace filesystem helpers for the N-1 qualification run: file hashing,
 * the outside-the-checkout prefix guard, scratch repo init, and the
 * platform-shaped project location.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function resolveExistingAncestors(path) {
  const resolved = resolve(path);
  try {
    lstatSync(resolved);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const parent = dirname(resolved);
    if (parent === resolved) throw error;
    return join(resolveExistingAncestors(parent), basename(resolved));
  }
  return realpathSync(resolved);
}

export function assertPrefixOutsideCheckout(prefix, repoRoot) {
  const resolvedPrefix = resolveExistingAncestors(prefix);
  const resolvedRoot = resolveExistingAncestors(repoRoot);
  const rel = relative(resolvedRoot, resolvedPrefix);
  // Windows returns an absolute path when the roots are on different drives.
  if (!isAbsolute(rel) && !rel.startsWith(`..${sep}`)) {
    throw new Error(
      `install prefix must live outside the checkout: ${resolvedPrefix} is inside ${resolvedRoot}`,
    );
  }
}

export function createQualificationDirectory(parent) {
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(realpathSync(parent), "poracode-n1-run-"));
  return {
    directory,
    remove() {
      if (!lstatSync(directory).isDirectory() || realpathSync(directory) !== directory) {
        throw new Error("qualification directory changed before cleanup");
      }
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

export function gitInit(dir) {
  mkdirSync(dir, { recursive: true });
  const run = (args) => spawnSync("git", args, { cwd: dir, encoding: "utf8", timeout: 60_000 });
  if (run(["init"]).status !== 0) throw new Error(`git init failed in ${dir}`);
  writeFileSync(join(dir, "README.md"), "n1 qualification\n");
  run(["add", "README.md"]);
  const commit = run([
    "-c",
    "user.email=n1qual@poracode.local",
    "-c",
    "user.name=n1qual",
    "commit",
    "-m",
    "init",
  ]);
  if (commit.status !== 0) throw new Error(`git commit failed in ${dir}`);
}

export function makeProjectLocation(cwd) {
  return process.platform === "win32"
    ? { kind: "windows", path: cwd }
    : { kind: "posix", path: cwd };
}
