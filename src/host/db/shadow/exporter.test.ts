import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, initDatabase } from "../connection";
import { nativeBindingEnv, sqliteAvailable } from "../runtimeItems.testFixtures";
import { exportShadowSnapshot } from "./exporter";
import { ShadowRefusal } from "./errors";
import {
  readShadowManifest,
  sha256File,
  SHADOW_DATABASE_FILE,
  SHADOW_MANIFEST_FILE,
} from "./manifest";
import { dbAppendThreadTerminalOutput } from "@/host/db/terminalScrollback.testFixtures";

type SqliteDatabase = InstanceType<typeof Database>;

function headerVersions(path: string): { write: number; read: number } {
  const buffer = Buffer.alloc(100);
  const descriptor = openSync(path, "r");
  try {
    readSync(descriptor, buffer, 0, buffer.length, 0);
  } finally {
    closeSync(descriptor);
  }
  return { write: buffer[18]!, read: buffer[19]! };
}

describe.skipIf(!sqliteAvailable)("shadow snapshot exporter", () => {
  let directory: string;
  let databasePath: string;
  let destination: string;
  let sqlite: SqliteDatabase;

  beforeEach(() => {
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    directory = mkdtempSync(join("tmp", "shadow-export-"));
    databasePath = join(directory, "state.sqlite");
    destination = join(directory, "snapshot");
    sqlite = initDatabase(databasePath) as SqliteDatabase;
    sqlite.exec(`
      INSERT INTO projects (id, name, location_kind, created_at)
        VALUES ('project-export', 'export', 'local', '2026-01-01T00:00:00.000Z');
      INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at)
        VALUES ('thread-export', 'project-export', 'export', 'codex', '{}',
          'working', 'working', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    dbAppendThreadTerminalOutput("thread-export", "hello", 5, undefined, {
      executionGenerationId: "exec-export",
      streamGenerationId: "stream-export",
      scopeKey: "thread-export",
      rootId: "root-export",
      highWaterByte: 5,
    });
  });

  afterEach(() => {
    closeDatabase();
    rmSync(directory, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  });

  it("publishes exactly the manifest and a rollback-journal snapshot copy", async () => {
    const manifest = await exportShadowSnapshot({
      database: sqlite,
      destination,
      sourceKind: "live",
      createdAt: "2026-12-09T12:00:00.000Z",
      ownerGeneration: "owner-generation-1",
      ownerPhase: "active",
    });
    const snapshotPath = join(destination, SHADOW_DATABASE_FILE);
    expect(readdirSync(destination).sort()).toEqual(
      [SHADOW_DATABASE_FILE, SHADOW_MANIFEST_FILE].sort(),
    );
    // The live owner connection is WAL; the published copy is converted to
    // rollback-journal mode so neither reader creates sidecars.
    expect(headerVersions(snapshotPath)).toEqual({ write: 1, read: 1 });
    for (const suffix of ["-wal", "-shm", "-journal"])
      expect(existsSync(`${snapshotPath}${suffix}`)).toBe(false);

    expect(manifest).toEqual({
      shadowFormatVersion: 1,
      schemaVersion: 84,
      databaseSha256: sha256File(snapshotPath),
      sourceKind: "live",
      createdAt: "2026-12-09T12:00:00.000Z",
      ownerGeneration: "owner-generation-1",
      ownerPhase: "active",
    });
    expect(readShadowManifest(destination)).toEqual(manifest);
    // The backup is a real database with the committed ledger row.
    const snapshot = new Database(snapshotPath, { readonly: true, fileMustExist: true });
    try {
      expect(
        snapshot
          .prepare("SELECT committed_high_water_byte FROM thread_terminal_stream_ledger")
          .get(),
      ).toEqual({ committed_high_water_byte: 5 });
    } finally {
      snapshot.close();
    }
  });

  it("refuses a destination that already exists", async () => {
    mkdirSync(destination);
    await expect(
      exportShadowSnapshot({ database: sqlite, destination, sourceKind: "live" }),
    ).rejects.toBeInstanceOf(ShadowRefusal);
    await expect(
      exportShadowSnapshot({ database: sqlite, destination, sourceKind: "live" }),
    ).rejects.toMatchObject({ code: "io" });
  });

  it("refuses invalid owner metadata and removes the partial snapshot", async () => {
    await expect(
      exportShadowSnapshot({
        database: sqlite,
        destination,
        sourceKind: "crash",
        ownerGeneration: "bad\u0000generation",
      }),
    ).rejects.toMatchObject({ code: "manifest-invalid" });
    expect(existsSync(destination)).toBe(false);
  });

  it("accepts a crash source kind with omitted owner metadata", async () => {
    const manifest = await exportShadowSnapshot({
      database: sqlite,
      destination,
      sourceKind: "crash",
    });
    expect(manifest.sourceKind).toBe("crash");
    expect(manifest.ownerGeneration).toBeNull();
    expect(manifest.ownerPhase).toBeNull();
    expect(readShadowManifest(destination)).toEqual(manifest);
  });
});
