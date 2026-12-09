/**
 * Snapshot manifest v1 (`manifest.json`) and database digest helpers.
 *
 * Shape and validation mirror `native/hostdb-shadow/src/manifest.rs`: exact
 * key set, exact types, lowercase SHA-256, and the three known source kinds.
 */
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { refuse } from "./errors";

export const SHADOW_FORMAT_VERSION = 1;
export const SHADOW_MANIFEST_FILE = "manifest.json";
export const SHADOW_DATABASE_FILE = "state.sqlite";

/** The Rust reader refuses a manifest above this size. */
export const MAX_MANIFEST_BYTES = 64 * 1024;

export type ShadowSourceKind = "live" | "old-release" | "crash";

export const SHADOW_SOURCE_KINDS: readonly ShadowSourceKind[] = ["live", "old-release", "crash"];

export interface ShadowManifestV1 {
  readonly shadowFormatVersion: 1;
  readonly schemaVersion: number;
  readonly databaseSha256: string;
  readonly sourceKind: ShadowSourceKind;
  readonly createdAt: string;
  readonly ownerGeneration: string | null;
  readonly ownerPhase: string | null;
}

const MANIFEST_KEYS = new Set([
  "shadowFormatVersion",
  "schemaVersion",
  "databaseSha256",
  "sourceKind",
  "createdAt",
  "ownerGeneration",
  "ownerPhase",
]);

const CONTROL_CHARACTER = /\p{Cc}/u;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function sha256File(path: string): string {
  // A snapshot database is bounded by the host's own state size; hash it in
  // one read so the digest is of the exact bytes the reader opens.
  return sha256Bytes(readFileSync(path));
}

/** Validate an owner metadata string exactly like the Rust manifest reader. */
export function validateMetadataString(field: string, value: string): void {
  if (value.length === 0) refuse("manifest-invalid", `${field} must not be empty`);
  if (Buffer.byteLength(value, "utf8") > 256)
    refuse("manifest-invalid", `${field} exceeds 256 bytes`);
  if (CONTROL_CHARACTER.test(value))
    refuse("manifest-invalid", `${field} contains control characters`);
}

function invalid(detail: string): never {
  return refuse("manifest-invalid", detail);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse and validate manifest bytes. Refusals are `manifest-invalid`. */
export function parseShadowManifest(bytes: Uint8Array): ShadowManifestV1 {
  if (bytes.length > MAX_MANIFEST_BYTES)
    invalid(`manifest is ${bytes.length} bytes, above the ${MAX_MANIFEST_BYTES}-byte limit`);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    invalid("manifest is not valid UTF-8");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    invalid(`manifest is not valid v1 JSON: ${error instanceof Error ? error.message : error}`);
  }
  if (!isPlainObject(raw)) invalid("manifest is not a JSON object");
  for (const key of Object.keys(raw)) {
    if (!MANIFEST_KEYS.has(key)) invalid(`manifest has unknown field ${JSON.stringify(key)}`);
  }
  if (raw.shadowFormatVersion !== SHADOW_FORMAT_VERSION)
    invalid(
      `unsupported shadowFormatVersion ${JSON.stringify(raw.shadowFormatVersion)}; ` +
        `this reader implements ${SHADOW_FORMAT_VERSION}`,
    );
  if (
    typeof raw.schemaVersion !== "number" ||
    !Number.isSafeInteger(raw.schemaVersion) ||
    raw.schemaVersion < 1
  )
    invalid(`schemaVersion ${JSON.stringify(raw.schemaVersion)} is not a positive integer`);
  if (typeof raw.databaseSha256 !== "string" || !SHA256_HEX.test(raw.databaseSha256))
    invalid("databaseSha256 must be exactly 64 lowercase hexadecimal characters");
  if (
    typeof raw.sourceKind !== "string" ||
    !SHADOW_SOURCE_KINDS.includes(raw.sourceKind as ShadowSourceKind)
  )
    invalid(
      `unknown sourceKind ${JSON.stringify(raw.sourceKind)}; ` +
        'expected "live", "old-release", or "crash"',
    );
  if (typeof raw.createdAt !== "string") invalid("createdAt must be a string");
  validateMetadataString("createdAt", raw.createdAt);
  const optionalMetadata = (field: string, value: unknown): string | null => {
    if (value === undefined || value === null) return null;
    if (typeof value !== "string") invalid(`${field} must be a string or null`);
    validateMetadataString(field, value);
    return value;
  };
  return {
    shadowFormatVersion: SHADOW_FORMAT_VERSION,
    schemaVersion: raw.schemaVersion,
    databaseSha256: raw.databaseSha256,
    sourceKind: raw.sourceKind as ShadowSourceKind,
    createdAt: raw.createdAt,
    ownerGeneration: optionalMetadata("ownerGeneration", raw.ownerGeneration),
    ownerPhase: optionalMetadata("ownerPhase", raw.ownerPhase),
  };
}

/** Read and validate `<snapshot-dir>/manifest.json`. */
export function readShadowManifest(snapshotDir: string): ShadowManifestV1 {
  const path = join(snapshotDir, SHADOW_MANIFEST_FILE);
  let bytes: Buffer;
  let metadata: ReturnType<typeof lstatSync>;
  try {
    metadata = lstatSync(path);
  } catch (error) {
    return refuse("io", `reading manifest metadata ${path}: ${String(error)}`);
  }
  if (!metadata.isFile()) invalid(`${path} is not a regular file`);
  if (metadata.size > MAX_MANIFEST_BYTES)
    invalid(`${path} is ${metadata.size} bytes, above the ${MAX_MANIFEST_BYTES}-byte limit`);
  try {
    const descriptor = openSync(path, "r");
    try {
      const buffer = Buffer.alloc(metadata.size);
      let offset = 0;
      while (offset < buffer.length) {
        const read = readSync(descriptor, buffer, offset, buffer.length - offset, offset);
        if (read === 0) break;
        offset += read;
      }
      bytes = buffer.subarray(0, offset);
    } finally {
      closeSync(descriptor);
    }
  } catch (error) {
    return refuse("io", `reading manifest ${path}: ${String(error)}`);
  }
  return parseShadowManifest(bytes);
}

/**
 * Serialize and write the manifest after validating the exact bytes the Rust
 * reader will parse. Always includes `ownerGeneration`/`ownerPhase`, which the
 * v1 reader accepts as `null`.
 */
export function writeShadowManifest(snapshotDir: string, manifest: ShadowManifestV1): void {
  const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  // Validate the exact bytes the Rust reader will parse before publishing.
  parseShadowManifest(bytes);
  writeFileSync(join(snapshotDir, SHADOW_MANIFEST_FILE), bytes);
}
