import Database from "@/shared/sqliteCompat";
import { resolveBetterSqliteNativeBindingOptions } from "./nativeBinding";
import { NativeRuntimeEpoch } from "./nativeRuntimeEpoch";
import {
  attachRuntimePersistenceDurableGapFromCurrentConnection,
  drainManagedRuntimeWrites,
} from "./runtimePersistenceRuntime";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getProfileConnection, initDatabase, closeDatabase } from "./connection";
import {
  getAsyncDatabaseWrites,
  startManagedDatabase,
  enableAsyncDatabaseWrites,
  closeAsyncDatabaseWrites,
} from "@/host/db/asyncWrites";
import { resolveHostDbWriterBinary } from "@/host/db/rustWriter";

export async function startNativeTestWriter(path: string) {
  const writer = enableAsyncDatabaseWrites(path, resolveHostDbWriterBinary());
  try {
    await writer.waitUntilReady();
  } catch (error) {
    await closeAsyncDatabaseWrites();
    throw error;
  }
}

export async function openNativeTestDatabase() {
  const dir = mkdtempSync(join(tmpdir(), "poracode-native-test-"));
  const path = join(dir, "state.sqlite");
  async function cleanup() {
    await closeAsyncDatabaseWrites();
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  }
  try {
    initDatabase(path);
    await startNativeTestWriter(path);
    return cleanup;
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export async function startManagedTestWriter(path: string) {
  await startManagedDatabase(path, resolveHostDbWriterBinary(), ["--serve", "--database", path]);
  try {
    const epoch = await NativeRuntimeEpoch.arm(getAsyncDatabaseWrites()!);
    attachRuntimePersistenceDurableGapFromCurrentConnection(epoch);
    return async () => {
      try {
        await drainManagedRuntimeWrites();
      } finally {
        await closeAsyncDatabaseWrites();
      }
    };
  } catch (error) {
    await closeAsyncDatabaseWrites();
    throw error;
  }
}

/** Inject external changes or failures without weakening the managed reader. */
export function withFixtureWriter<T>(change: (db: Database.Database) => T): T {
  const db = new Database(getProfileConnection().name, {
    ...resolveBetterSqliteNativeBindingOptions(),
    fileMustExist: true,
  });
  try {
    db.pragma("foreign_keys=ON");
    return change(db);
  } finally {
    db.close();
  }
}

/** Inspect committed storage independently of the managed profile's live connection. */
export function inspectFixtureDatabase<T>(read: (db: Database.Database) => T): T {
  const db = new Database(getProfileConnection().name, {
    ...resolveBetterSqliteNativeBindingOptions(),
    fileMustExist: true,
    readonly: true,
  });
  try {
    return read(db);
  } finally {
    db.close();
  }
}
