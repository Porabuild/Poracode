import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve, toNamespacedPath } from "node:path";
import {
  EXECD_MAX_BYTES,
  execdManifestSchema,
  type ExecdTarget,
} from "./contracts/execdArtifact.ts";
import { readBoundedRuntimeFileSync } from "./readBoundedRuntimeFile.ts";
import { isWindowsGuiExecutable } from "./windowsGuiExecutable.ts";

export function hasExecdFileCustody(path: string): boolean {
  const absolute = resolve(path);
  if (!lstatSync(absolute).isFile()) return false;
  // Windows paths are case-insensitive, but a junction can still alias a
  // different directory. Reject reparse points separately from case changes.
  let current = absolute;
  for (;;) {
    const parent = dirname(current);
    if (parent === current) break;
    if (lstatSync(current).isSymbolicLink()) return false;
    current = parent;
  }
  const actual = realpathSync.native(absolute);
  return process.platform === "win32"
    ? toNamespacedPath(actual).toLowerCase() === toNamespacedPath(absolute).toLowerCase()
    : actual === absolute;
}

export function readExecdArtifact(root: string, target: ExecdTarget) {
  root = resolve(root);
  for (const pending of [
    "manifest.json.pending",
    "win32-x64/execd-v1.exe.pending.exe",
    "win32-arm64/execd-v1.exe.pending.exe",
    "darwin-x64/execd-v1.pending",
    "darwin-arm64/execd-v1.pending",
    "linux-x64/execd-v1.pending",
    "linux-arm64/execd-v1.pending",
  ]) {
    try {
      lstatSync(join(root, pending));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    throw new Error("A partial execd publication exists; preserve and inspect it.");
  }
  const manifestPath = join(root, "manifest.json");
  if (!hasExecdFileCustody(manifestPath)) throw new Error("Invalid execd manifest custody.");
  const manifest = execdManifestSchema.parse(
    JSON.parse(readBoundedRuntimeFileSync(manifestPath, 16_384).toString("utf8")),
  );
  const artifact = manifest.targets[target];
  if (!artifact) throw new Error(`No staged execd for ${target}. Rebuild this runtime.`);
  const path = join(root, artifact.relativePath);
  if (!hasExecdFileCustody(path)) throw new Error("Invalid execd artifact custody.");
  const bytes = readBoundedRuntimeFileSync(path, EXECD_MAX_BYTES + 1);
  if (bytes.length !== artifact.bytes || bytes.length > EXECD_MAX_BYTES)
    throw new Error("Execd artifact size differs from its manifest.");
  if (createHash("sha256").update(bytes).digest("hex") !== artifact.sha256)
    throw new Error("Execd artifact digest differs from its manifest.");
  if (
    (target === "win32-x64" || target === "win32-arm64") &&
    !isWindowsGuiExecutable(bytes, target, EXECD_MAX_BYTES)
  )
    throw new Error("Execd artifact is not the selected native Windows executable.");
  return { path, manifest, artifact };
}
