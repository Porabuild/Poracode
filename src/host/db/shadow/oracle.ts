/**
 * TypeScript oracle: the canonical projection read from an owner-exported
 * snapshot directory.
 *
 * `better-sqlite3` cannot open `immutable=1`, and a read-only open of a
 * WAL-header database creates `-wal`/`-shm` beside it. The oracle therefore
 * reads a private byte copy of `state.sqlite` inside the system temp
 * directory, exactly as the crate README requires; the snapshot directory is
 * never opened by SQLite and is hashed again after the read.
 */
import Database from "better-sqlite3";
import { copyFileSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBetterSqliteNativeBindingOptions } from "../nativeBinding";
import { refuse, ShadowRefusal } from "./errors";
import { SHADOW_DATABASE_FILE, readShadowManifest, sha256File } from "./manifest";
import {
  MIN_SCHEMA_WITH_LEDGER,
  assertNoSidecars,
  readAndValidateSchemaVersion,
  readLedgerProjection,
  validateLedgerAbsent,
  validateSnapshotHeader,
} from "./snapshotValidation";
import type { ShadowProjection } from "./canonicalFormat";

type SqliteDatabase = InstanceType<typeof Database>;

const BUSY_TIMEOUT_MS = 5_000;

function sqliteFailure(error: unknown): never {
  if (error instanceof ShadowRefusal) throw error;
  refuse("sqlite", error instanceof Error ? error.message : String(error));
}

function readProjection(snapshotDir: string): ShadowProjection {
  let directory;
  try {
    directory = lstatSync(snapshotDir);
  } catch (error) {
    refuse("io", `reading snapshot directory ${snapshotDir}: ${String(error)}`);
  }
  if (!directory.isDirectory()) refuse("io", `${snapshotDir} is not a directory`);

  const manifest = readShadowManifest(snapshotDir);
  const databasePath = join(snapshotDir, SHADOW_DATABASE_FILE);
  let databaseMetadata;
  try {
    databaseMetadata = lstatSync(databasePath);
  } catch (error) {
    refuse("io", `reading snapshot database ${databasePath}: ${String(error)}`);
  }
  if (!databaseMetadata.isFile()) refuse("io", `${databasePath} is not a regular file`);

  assertNoSidecars(databasePath, "sidecar-present");
  validateSnapshotHeader(databasePath);
  if (sha256File(databasePath) !== manifest.databaseSha256)
    refuse(
      "hash-mismatch",
      `${databasePath} sha256 does not match manifest ${manifest.databaseSha256}`,
    );

  const copyDirectory = mkdtempSync(join(tmpdir(), "poracode-hostdb-shadow-oracle-"));
  try {
    const copyPath = join(copyDirectory, SHADOW_DATABASE_FILE);
    copyFileSync(databasePath, copyPath);
    let projection: ShadowProjection;
    let sqlite: SqliteDatabase | undefined;
    try {
      sqlite = new Database(copyPath, {
        ...resolveBetterSqliteNativeBindingOptions(),
        fileMustExist: true,
        timeout: BUSY_TIMEOUT_MS,
      });
      sqlite.pragma("query_only = ON");
      sqlite.pragma("temp_store = MEMORY");
      sqlite.pragma("cache_size = -4096");
      sqlite.pragma("mmap_size = 0");
      if (sqlite.pragma("query_only", { simple: true }) !== 1)
        refuse("schema-invalid", "could not enforce PRAGMA query_only=ON");
      const schemaVersion = readAndValidateSchemaVersion(sqlite, manifest);
      if (schemaVersion !== manifest.schemaVersion)
        refuse("schema-invalid", "schema version changed between manifest and database reads");
      let ledger: ShadowProjection["ledger"];
      if (schemaVersion >= MIN_SCHEMA_WITH_LEDGER) {
        ledger = readLedgerProjection(sqlite);
      } else {
        validateLedgerAbsent(sqlite);
        ledger = { kind: "absent" };
      }
      projection = { schemaVersion, ledger };
    } catch (error) {
      sqliteFailure(error);
    } finally {
      sqlite?.close();
    }
    // The original snapshot is the authority: a read that created a sidecar
    // or changed its bytes is itself a comparison failure.
    assertNoSidecars(databasePath, "snapshot-mutated");
    if (sha256File(databasePath) !== manifest.databaseSha256)
      refuse("snapshot-mutated", `${databasePath} sha256 changed during the read`);
    return projection;
  } finally {
    rmSync(copyDirectory, { recursive: true, force: true });
  }
}

/** Read the canonical projection from a snapshot directory. */
export function projectSnapshotWithOracle(snapshotDir: string): ShadowProjection {
  return readProjection(snapshotDir);
}
