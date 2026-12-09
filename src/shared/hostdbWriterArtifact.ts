import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve, toNamespacedPath } from "node:path";
import {
  HOSTDB_WRITER_MAX_BYTES,
  hostDbWriterManifestSchema,
  hostDbWriterTargetFilename,
  type HostDbWriterManifest,
  type HostDbWriterTarget,
} from "./contracts/hostdbWriterArtifact.ts";
import { readBoundedRuntimeFileSync } from "./readBoundedRuntimeFile.ts";

function hasHostDbWriterFileCustody(path: string): boolean {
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

export interface HostDbWriterArtifact {
  readonly path: string;
  readonly manifest: HostDbWriterManifest;
  readonly bytes: number;
}

/**
 * Read and validate the staged hostdb writer for one target. The manifest
 * must declare the target, the binary must be a custody-clean regular file
 * with a plausible size, and the manifest schema pins protocol/schema/digest.
 */
export function readHostDbWriterArtifact(
  root: string,
  target: HostDbWriterTarget,
): HostDbWriterArtifact {
  root = resolve(root);
  const manifestPath = join(root, "manifest.json");
  if (!hasHostDbWriterFileCustody(manifestPath))
    throw new Error("Invalid hostdb writer manifest custody.");
  const manifest: HostDbWriterManifest = hostDbWriterManifestSchema.parse(
    JSON.parse(readBoundedRuntimeFileSync(manifestPath, 16_384).toString("utf8")),
  );
  if (!manifest.targets.includes(target))
    throw new Error(`No staged hostdb writer for ${target}. Rebuild this runtime.`);
  const path = join(root, target, hostDbWriterTargetFilename(target));
  if (!hasHostDbWriterFileCustody(path)) throw new Error("Invalid hostdb writer artifact custody.");
  const bytes = statSync(path).size;
  if (bytes === 0 || bytes > HOSTDB_WRITER_MAX_BYTES)
    throw new Error("Hostdb writer artifact size differs from its manifest.");
  return { path, manifest, bytes };
}
