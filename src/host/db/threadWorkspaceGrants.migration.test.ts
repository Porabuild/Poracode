import { constants, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import Database from "@/shared/sqliteCompat";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, initDatabase } from "./connection";
import {
  assertRequiredDatabaseSchema,
  DATABASE_MIGRATIONS,
  LATEST_SCHEMA_VERSION,
  repairSafeSchemaDrift,
  runDatabaseMigrations,
} from "./migrations";
import {
  createSchema53PayloadOriginDatabase,
  captureSchema53PayloadOriginEvidence,
} from "./runtimePayloadOrigins.testFixtures";
import { nativeBindingEnv } from "./runtimeItems.testFixtures";
import { dbGetThread } from "./projectsThreads.testFixtures";
import { ensureConversationSearchGeneration } from "./conversationSearchSchema";
import {
  dbGetUnresolvedThreadWorkspaceGrantOperation,
  dbReadThreadWorkspaceGrantOwner,
} from "./workspaceGrantReads.testFixtures";
import {
  dbBeginThreadWorkspaceGrantOperation,
  dbMarkThreadWorkspaceGrantDispatched,
} from "./workspaceGrantWrites.testFixtures";

let directory: string;
let pristineDirectory: string;
let pristinePath: string;
let pristineReady = false;

// One real schema-53 fixture per file; each case copies the closed database
// into its own isolated directory before applying migrations 54 and 55.
beforeAll(() => {
  const previousNativeBindingEnv = process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  try {
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    mkdirSync("tmp", { recursive: true });
    pristineDirectory = mkdtempSync(join("tmp", "workspace-grant-pristine-"));
    pristinePath = join(pristineDirectory, "state.sqlite");
    // journal_mode stays "delete" on this path, so closing checkpoints the file.
    createSchema53PayloadOriginDatabase(pristinePath).close();
    // The per-test copy carries only state.sqlite, so the closed fixture must
    // have checkpointed every committed byte into it.
    const leftovers = readdirSync(pristineDirectory).filter((name) => name !== "state.sqlite");
    if (leftovers.length > 0) {
      throw new Error(`workspace grant fixture left side files: ${leftovers.join(", ")}`);
    }
    pristineReady = true;
  } finally {
    if (previousNativeBindingEnv === undefined) {
      delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
    } else {
      process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = previousNativeBindingEnv;
    }
    if (!pristineReady && pristineDirectory) {
      rmSync(pristineDirectory, { recursive: true, force: true });
    }
  }
});
afterAll(() => {
  if (pristineDirectory) rmSync(pristineDirectory, { recursive: true, force: true });
});
beforeEach(() => {
  if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
  mkdirSync("tmp", { recursive: true });
  directory = mkdtempSync(join("tmp", "workspace-grant-migration-"));
});
afterEach(() => {
  closeDatabase();
  rmSync(directory, { recursive: true, force: true });
  delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
});

// Actual historical prefix, never latest schema with new columns removed.
function schema54() {
  const path = join(directory, "state.sqlite");
  copyFileSync(pristinePath, path, constants.COPYFILE_EXCL);
  const sqlite = new Database(path, {
    ...(nativeBindingEnv ? { nativeBinding: nativeBindingEnv } : {}),
  });
  sqlite.pragma("foreign_keys = ON");
  DATABASE_MIGRATIONS.find(({ version }) => version === 54)!.migrate(sqlite);
  sqlite.prepare("UPDATE app_state SET value = '54' WHERE key = 'schema_version'").run();
  return { sqlite, path };
}

describe("workspace grant migration 54 to 55", () => {
  it("upgrades real historical schema54, preserves old bytes and defaults only legacy grants", () => {
    const { sqlite, path } = schema54();
    // The frozen fixture stores model-less configs; current public reads parse
    // the persisted thread config strictly, so give this copy a current row.
    sqlite.exec(`UPDATE threads SET config = '{"model":"fixture"}'`);
    try {
      const before = captureSchema53PayloadOriginEvidence(sqlite);
      expect(sqlite.prepare("PRAGMA table_info(threads)").all()).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "additional_directories" })]),
      );
      expect(() => assertRequiredDatabaseSchema(sqlite)).toThrow(/additional_directories/);
      runDatabaseMigrations(sqlite, 54);
      assertRequiredDatabaseSchema(sqlite);
      expect(captureSchema53PayloadOriginEvidence(sqlite)).toEqual(before);
      expect(
        sqlite
          .prepare("SELECT additional_directories, workspace_grant_revision FROM threads")
          .all(),
      ).toEqual([
        { additional_directories: "[]", workspace_grant_revision: 0 },
        { additional_directories: "[]", workspace_grant_revision: 0 },
      ]);
      expect(
        sqlite.prepare("SELECT value FROM app_state WHERE key = 'schema_version'").get(),
      ).toEqual({ value: String(LATEST_SCHEMA_VERSION) });
      expect(sqlite.prepare("SELECT * FROM thread_workspace_grant_operations").all()).toEqual([]);
      ensureConversationSearchGeneration(sqlite);
    } finally {
      sqlite.close();
    }
    initDatabase(path, { schemaMode: "validate" });
    expect(dbGetThread("thread-1")).toMatchObject({
      additionalDirectories: [],
      workspaceGrantRevision: 0,
    });
    const { owner, revision } = dbReadThreadWorkspaceGrantOwner("thread-1");
    dbBeginThreadWorkspaceGrantOperation({
      threadId: "thread-1",
      operationToken: "crash",
      owner,
      expectedRevision: revision,
      candidate: [{ kind: "posix", path: "/pending" }],
    });
    dbMarkThreadWorkspaceGrantDispatched("thread-1", "crash");
    closeDatabase();
    initDatabase(path);
    expect(dbGetUnresolvedThreadWorkspaceGrantOperation("thread-1")?.state).toBe("dispatched");
    expect(dbGetThread("thread-1")?.additionalDirectories).toEqual([]);
  });

  it("rolls back columns, journal and version together if migration55 cannot commit", () => {
    const { sqlite } = schema54();
    try {
      sqlite.exec(`CREATE TRIGGER fail_schema55 BEFORE UPDATE OF value ON app_state
        WHEN NEW.key = 'schema_version' AND NEW.value = '55'
        BEGIN SELECT RAISE(ABORT, 'schema55 failure'); END;`);
      expect(() => runDatabaseMigrations(sqlite, 54)).toThrow("schema55 failure");
      expect(sqlite.prepare("PRAGMA table_info(threads)").all()).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "additional_directories" })]),
      );
      expect(
        sqlite
          .prepare(
            "SELECT name FROM sqlite_master WHERE name = 'thread_workspace_grant_operations'",
          )
          .get(),
      ).toBeUndefined();
      expect(
        sqlite.prepare("SELECT value FROM app_state WHERE key = 'schema_version'").get(),
      ).toEqual({ value: "54" });
      sqlite.exec("DROP TRIGGER fail_schema55");
      runDatabaseMigrations(sqlite, 54);
      assertRequiredDatabaseSchema(sqlite);
    } finally {
      sqlite.close();
    }
  });

  it("validate-only refuses schema54 without mutating it", () => {
    const { sqlite, path } = schema54();
    sqlite.close();
    expect(() => initDatabase(path, { schemaMode: "validate" })).toThrow(/schema is incomplete/);
    const refused = new Database(path, {
      ...(nativeBindingEnv ? { nativeBinding: nativeBindingEnv } : {}),
      readonly: true,
      fileMustExist: true,
    });
    try {
      expect(
        refused.prepare("SELECT value FROM app_state WHERE key = 'schema_version'").get(),
      ).toEqual({ value: "54" });
    } finally {
      refused.close();
    }
  });

  it.each([
    "workspace_grant_thread_retarget",
    "workspace_grant_project_delete",
    "workspace_grant_one_unresolved",
  ])("refuses missing custody guard %s even in repair mode", (name) => {
    const { sqlite, path } = schema54();
    runDatabaseMigrations(sqlite, 54);
    sqlite.exec(`DROP ${name.endsWith("unresolved") ? "INDEX" : "TRIGGER"} ${name}`);
    expect(() => repairSafeSchemaDrift(sqlite)).toThrow(/workspace grant custody/);
    expect(() => assertRequiredDatabaseSchema(sqlite)).toThrow(/workspace grant custody/);
    sqlite.close();
    expect(() => initDatabase(path)).toThrow(/workspace grant custody/);
  });

  it("refuses missing committed columns instead of silently repairing lost authorization", () => {
    const { sqlite } = schema54();
    try {
      // A database falsely claiming 55 must not receive additive empty-grant repair.
      sqlite.prepare("UPDATE app_state SET value = '55' WHERE key = 'schema_version'").run();
      expect(() => repairSafeSchemaDrift(sqlite)).toThrow(/workspace grant custody/);
      expect(() => assertRequiredDatabaseSchema(sqlite)).toThrow(/additional_directories/);
    } finally {
      sqlite.close();
    }
  });
});
