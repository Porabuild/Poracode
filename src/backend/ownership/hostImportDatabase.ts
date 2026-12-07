import Database from "better-sqlite3";
import { chmodSync, lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveBetterSqliteNativeBindingOptions } from "@/host/db/nativeBinding";
import { LATEST_SCHEMA_VERSION } from "@/host/db/migrations";
import { readAndValidateSchema } from "../executionCustody/schema";
import {
  EXECUTION_CUSTODY_DATABASE_FILE,
  EXECUTION_CUSTODY_DATABASE_FILES,
} from "./hostImportFiles";

export function executionCustodyFilePresent(source: string): boolean {
  try {
    const metadata = lstatSync(join(source, EXECUTION_CUSTODY_DATABASE_FILE));
    if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size === 0) {
      throw new Error("Execution custody database must be a regular, independently copied file.");
    }
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

export function assertNoExecutionCustodyJournals(source: string): void {
  for (const name of EXECUTION_CUSTODY_DATABASE_FILES.slice(1)) {
    try {
      lstatSync(join(source, name));
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        continue;
      }
      throw error;
    }
    throw new Error(
      `Offline backup still contains ${name}; stop its owner and create a consistent backup.`,
    );
  }
}

function validateExecutionCustody(database: InstanceType<typeof Database>): void {
  // Initialized older schemas remain valid until the activated journal migrates them.
  if (readAndValidateSchema(database) === 0) {
    throw new Error("Execution custody database uses an unsupported schema version.");
  }
}

/** Close a delivered snapshot in rollback-journal mode, with no pending WAL. */
export function checkpointImportSnapshot(path: string): void {
  const database = new Database(path, {
    ...resolveBetterSqliteNativeBindingOptions(),
    fileMustExist: true,
    timeout: 5_000,
  });
  try {
    if (database.pragma("journal_mode = DELETE", { simple: true }) !== "delete") {
      throw new Error("SQLite snapshot could not be checkpointed.");
    }
  } finally {
    database.close();
  }
}

/** Validate a private snapshot and leave it independent of SQLite WAL sidecars. */
export function finalizeExecutionCustodySnapshot(path: string): void {
  const database = new Database(path, {
    ...resolveBetterSqliteNativeBindingOptions(),
    fileMustExist: true,
    timeout: 5_000,
  });
  try {
    validateExecutionCustody(database);
    if (database.pragma("journal_mode = DELETE", { simple: true }) !== "delete") {
      throw new Error("Execution custody snapshot could not be checkpointed.");
    }
  } finally {
    database.close();
  }
  chmodSync(path, 0o600);
}

/**
 * A lock on an explicitly offline BACKUP, never the original profile. SQLite
 * requires a writable descriptor for exclusive locking and may create/clean
 * journal bookkeeping; this does not promise byte-untouched backup files.
 */
export class OfflineImportDatabase {
  private constructor(
    private readonly database: InstanceType<typeof Database>,
    readonly schemaVersion: number,
    private readonly executionCustody: InstanceType<typeof Database> | undefined,
    private readonly executionCustodyIdentity: ReturnType<typeof lstatSync> | undefined,
  ) {}

  static open(source: string): OfflineImportDatabase {
    for (const name of [
      "server.lock",
      "state.sqlite-wal",
      "state.sqlite-shm",
      "state.sqlite-journal",
    ]) {
      let present = false;
      try {
        lstatSync(join(source, name));
        present = true;
      } catch (error) {
        if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") {
          throw error;
        }
      }
      if (present) {
        throw new Error(
          `Offline backup still contains ${name}; stop its owner and create a consistent backup.`,
        );
      }
    }
    assertNoExecutionCustodyJournals(source);
    const hasExecutionCustody = executionCustodyFilePresent(source);
    const path = join(source, "state.sqlite");
    const metadata = lstatSync(path);
    if (!metadata.isFile() || metadata.nlink !== 1) {
      throw new Error("Offline backup state.sqlite must be a regular, independently copied file.");
    }
    const database = new Database(path, {
      ...resolveBetterSqliteNativeBindingOptions(),
      fileMustExist: true,
      timeout: 0,
    });
    try {
      database.pragma("locking_mode = EXCLUSIVE");
      database.exec("BEGIN EXCLUSIVE; COMMIT");
      database.pragma("query_only = ON");
      if (database.pragma("quick_check", { simple: true }) !== "ok") {
        throw new Error("Offline backup database failed SQLite integrity verification.");
      }
      const row = database
        .prepare<[], { value: string }>("SELECT value FROM app_state WHERE key = 'schema_version'")
        .get();
      const schemaVersion = row ? Number(row.value) : 0;
      if (
        !Number.isInteger(schemaVersion) ||
        schemaVersion < 0 ||
        schemaVersion > LATEST_SCHEMA_VERSION
      ) {
        throw new Error("Offline backup database uses an unsupported schema version.");
      }
      let executionCustody: InstanceType<typeof Database> | undefined;
      try {
        if (hasExecutionCustody) {
          executionCustody = new Database(join(source, EXECUTION_CUSTODY_DATABASE_FILE), {
            ...resolveBetterSqliteNativeBindingOptions(),
            fileMustExist: true,
            timeout: 0,
          });
          executionCustody.pragma("locking_mode = EXCLUSIVE");
          executionCustody.exec("BEGIN EXCLUSIVE; COMMIT");
          executionCustody.pragma("query_only = ON");
          validateExecutionCustody(executionCustody);
        }
        return new OfflineImportDatabase(
          database,
          schemaVersion,
          executionCustody,
          hasExecutionCustody
            ? lstatSync(join(source, EXECUTION_CUSTODY_DATABASE_FILE))
            : undefined,
        );
      } catch (error) {
        executionCustody?.close();
        throw error;
      }
    } catch (error) {
      database.close();
      throw error;
    }
  }

  async copyExecutionCustodyTo(destination: string, assertOwner: () => void): Promise<boolean> {
    if (!this.executionCustody) return false;
    assertOwner();
    await this.executionCustody.backup(destination, {
      progress: () => {
        assertOwner();
        return 100;
      },
    });
    assertOwner();
    finalizeExecutionCustodySnapshot(destination);
    assertNoExecutionCustodyJournals(dirname(destination));
    return true;
  }

  assertExecutionCustodyUnchanged(source: string): void {
    const present = executionCustodyFilePresent(source);
    if (present !== (this.executionCustodyIdentity !== undefined)) {
      throw new Error("Offline backup execution custody database changed during import.");
    }
    if (!present) {
      assertNoExecutionCustodyJournals(source);
      return;
    }
    const current = lstatSync(join(source, EXECUTION_CUSTODY_DATABASE_FILE));
    if (
      current.dev !== this.executionCustodyIdentity!.dev ||
      current.ino !== this.executionCustodyIdentity!.ino
    ) {
      throw new Error("Offline backup execution custody database changed during import.");
    }
  }

  async copyTo(destination: string, assertOwner: () => void): Promise<void> {
    assertOwner();
    await this.database.backup(destination, {
      progress: () => {
        assertOwner();
        return 100;
      },
    });
    assertOwner();
    checkpointImportSnapshot(destination);
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      try {
        lstatSync(`${destination}${suffix}`);
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
          continue;
        }
        throw error;
      }
      throw new Error(`SQLite snapshot still contains ${suffix} bookkeeping.`);
    }
    chmodSync(destination, 0o600);
  }

  close(): void {
    this.executionCustody?.close();
    this.database.close();
  }
}
