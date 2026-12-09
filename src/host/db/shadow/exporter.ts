/**
 * Owner-side shadow snapshot exporter.
 *
 * Runs inside the host process while the owner lease/fence is held. The
 * database is captured with SQLite's backup API (never a racing file copy),
 * then closed in rollback-journal mode so both the TypeScript oracle and the
 * Rust reader can open it without creating sidecars:
 *
 * - `better-sqlite3` 13 has no `immutable=1` and a read-only open of a
 *   WAL-header database creates `-wal`/`-shm` beside the snapshot;
 * - the Rust reader refuses sidecars and opens `immutable=1`.
 *
 * The manifest records the exact final bytes of `state.sqlite`.
 */
import Database from "better-sqlite3";
import { chmodSync, closeSync, mkdirSync, openSync, readdirSync, readSync, rmSync } from "node:fs";
import { join } from "node:path";
import { resolveBetterSqliteNativeBindingOptions } from "../nativeBinding";
import { refuse, ShadowRefusal } from "./errors";
import {
  SHADOW_DATABASE_FILE,
  SHADOW_FORMAT_VERSION,
  SHADOW_MANIFEST_FILE,
  sha256File,
  validateMetadataString,
  writeShadowManifest,
  type ShadowManifestV1,
  type ShadowSourceKind,
} from "./manifest";
import { assertNoSidecars, parseCanonicalDecimal } from "./snapshotValidation";

type SqliteDatabase = InstanceType<typeof Database>;

const BUSY_TIMEOUT_MS = 5_000;

export interface ShadowSnapshotExportOptions {
  /** Live owner connection; the caller holds the owner lease/fence. */
  readonly database: SqliteDatabase;
  /** A directory that does not exist yet; the exporter creates it privately. */
  readonly destination: string;
  readonly sourceKind: ShadowSourceKind;
  readonly createdAt?: string;
  readonly ownerGeneration?: string | null;
  readonly ownerPhase?: string | null;
}

function ioFailure(action: string, error: unknown): never {
  if (error instanceof ShadowRefusal) throw error;
  refuse("io", `${action}: ${error instanceof Error ? error.message : String(error)}`);
}

function readSnapshotSchemaVersion(databasePath: string): number {
  let sqlite: SqliteDatabase | undefined;
  try {
    sqlite = new Database(databasePath, {
      ...resolveBetterSqliteNativeBindingOptions(),
      readonly: true,
      fileMustExist: true,
      timeout: BUSY_TIMEOUT_MS,
    });
    const row = sqlite
      .prepare(
        "SELECT typeof(value) AS t, CAST(value AS BLOB) AS v " +
          "FROM app_state WHERE key = 'schema_version'",
      )
      .get() as { t: string; v: Buffer | null } | undefined;
    if (!row || row.t !== "text" || !row.v)
      refuse("schema-invalid", "snapshot has no TEXT app_state.schema_version row");
    const schemaVersion = parseCanonicalDecimal(row.v);
    if (schemaVersion === undefined || schemaVersion < 1)
      refuse("schema-invalid", "snapshot schema_version is not a positive canonical decimal");
    return schemaVersion;
  } catch (error) {
    if (error instanceof ShadowRefusal) throw error;
    refuse("io", `reading exported snapshot schema version: ${String(error)}`);
  } finally {
    sqlite?.close();
  }
  refuse("io", "unreachable: schema version read did not return or throw");
}

/**
 * Convert an exported copy to rollback-journal mode and assert the header the
 * Rust reader expects. This is the `hostImportDatabase.checkpointImportSnapshot`
 * precedent applied to the private shadow snapshot.
 */
function checkpointSnapshot(snapshotPath: string): void {
  let sqlite: SqliteDatabase | undefined;
  try {
    sqlite = new Database(snapshotPath, {
      ...resolveBetterSqliteNativeBindingOptions(),
      fileMustExist: true,
      timeout: BUSY_TIMEOUT_MS,
    });
    if (sqlite.pragma("journal_mode = DELETE", { simple: true }) !== "delete")
      refuse("io", "SQLite shadow snapshot could not be checkpointed");
  } catch (error) {
    ioFailure("checkpointing shadow snapshot", error);
  } finally {
    sqlite?.close();
  }
  const header = Buffer.alloc(20);
  const descriptor = openSync(snapshotPath, "r");
  try {
    readSync(descriptor, header, 0, header.length, 0);
  } finally {
    closeSync(descriptor);
  }
  if (header[18] !== 1 || header[19] !== 1)
    refuse(
      "io",
      `shadow snapshot is not a rollback-journal database ` +
        `(header versions ${header[18]}/${header[19]})`,
    );
}

/** The snapshot directory contains exactly the two contract artifacts. */
function assertPublishedArtifacts(destination: string): void {
  const names = readdirSync(destination).sort();
  const expected = [SHADOW_DATABASE_FILE, SHADOW_MANIFEST_FILE].sort();
  if (names.length !== expected.length || names.some((name, index) => name !== expected[index]))
    refuse("io", `shadow snapshot directory contains unexpected entries: ${names.join(", ")}`);
  assertNoSidecars(join(destination, SHADOW_DATABASE_FILE), "sidecar-present");
}

/**
 * Export `state.sqlite` into a new private snapshot directory and write the
 * v1 manifest. The returned manifest is the exact validated one on disk.
 */
export async function exportShadowSnapshot(
  options: ShadowSnapshotExportOptions,
): Promise<ShadowManifestV1> {
  const { destination, sourceKind } = options;
  try {
    mkdirSync(destination, { mode: 0o700 });
  } catch (error) {
    ioFailure(`creating shadow snapshot directory ${destination}`, error);
  }
  const snapshotPath = join(destination, SHADOW_DATABASE_FILE);
  try {
    try {
      await options.database.backup(snapshotPath);
    } catch (error) {
      ioFailure("capturing shadow snapshot with the SQLite backup API", error);
    }
    chmodSync(snapshotPath, 0o600);
    checkpointSnapshot(snapshotPath);
    assertNoSidecars(snapshotPath, "sidecar-present");

    const schemaVersion = readSnapshotSchemaVersion(snapshotPath);
    const createdAt = options.createdAt ?? new Date().toISOString();
    validateMetadataString("createdAt", createdAt);
    const ownerGeneration = options.ownerGeneration ?? null;
    const ownerPhase = options.ownerPhase ?? null;
    if (ownerGeneration !== null) validateMetadataString("ownerGeneration", ownerGeneration);
    if (ownerPhase !== null) validateMetadataString("ownerPhase", ownerPhase);

    const manifest: ShadowManifestV1 = {
      shadowFormatVersion: SHADOW_FORMAT_VERSION,
      schemaVersion,
      databaseSha256: sha256File(snapshotPath),
      sourceKind,
      createdAt,
      ownerGeneration,
      ownerPhase,
    };
    writeShadowManifest(destination, manifest);
    assertPublishedArtifacts(destination);
    return manifest;
  } catch (error) {
    // The exporter created this directory; a half-published snapshot is not a
    // valid input for either reader, so remove the disposable tree.
    rmSync(destination, { recursive: true, force: true });
    throw error;
  }
}
