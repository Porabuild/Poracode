import { z } from "zod";

// Staged `poracode-hostdb-writer` artifact contract (Slice 5d). The manifest
// is written by `scripts/prepare-hostdb-writer.mjs` through the shared
// native-helper driver into `resources/hostdb-writer/manifest.json`, with one
// binary per staged target directory (`<target>/poracode-hostdb-writer[.exe]`).
// Version fields declare the expected contract: a writer whose registry
// digest or schema version differs is refused, never migrated or re-adopted.
export const HOSTDB_WRITER_MANIFEST_VERSION = 1;
export const HOSTDB_WRITER_PROTOCOL_VERSION = 1;
export const HOSTDB_WRITER_LATEST_SCHEMA_VERSION = 84;
export const HOSTDB_WRITER_MAX_BYTES = 64 * 1024 * 1024;
export const HOSTDB_WRITER_FILENAME = "poracode-hostdb-writer";
export const HOSTDB_WRITER_WINDOWS_FILENAME = "poracode-hostdb-writer.exe";

export type HostDbWriterTarget =
  | "darwin-universal"
  | "darwin-arm64"
  | "darwin-x64"
  | "linux-x64"
  | "linux-arm64"
  | "win32-x64"
  | "win32-arm64";

export const HOSTDB_WRITER_TARGETS: readonly HostDbWriterTarget[] = [
  "darwin-universal",
  "darwin-arm64",
  "darwin-x64",
  "linux-x64",
  "linux-arm64",
  "win32-x64",
  "win32-arm64",
];

export function hostDbWriterTargetFilename(target: string): string {
  return target.startsWith("win32-") ? HOSTDB_WRITER_WINDOWS_FILENAME : HOSTDB_WRITER_FILENAME;
}

const targetSchema = z.enum(
  HOSTDB_WRITER_TARGETS as unknown as [HostDbWriterTarget, ...HostDbWriterTarget[]],
);

export const hostDbWriterManifestSchema = z.strictObject({
  formatVersion: z.literal(HOSTDB_WRITER_MANIFEST_VERSION),
  helper: z.literal("poracode-hostdb-writer"),
  helperVersion: z.string().min(1),
  protocolVersion: z.literal(HOSTDB_WRITER_PROTOCOL_VERSION),
  latestSchemaVersion: z.literal(HOSTDB_WRITER_LATEST_SCHEMA_VERSION),
  registryDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  targets: z
    .array(targetSchema)
    .min(1)
    .refine(
      (targets) => new Set(targets).size === targets.length,
      "Staged hostdb writer targets must be unique.",
    ),
  builtAt: z.iso.datetime(),
  gitSha: z.string().min(1).nullable(),
});
export type HostDbWriterManifest = z.infer<typeof hostDbWriterManifestSchema>;
