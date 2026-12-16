import { dbMarkLiveThreadsInactive } from "@/host/db/liveThreads.testFixtures";
import { constants, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import Database from "@/shared/sqliteCompat";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, getSqlite, initDatabase } from "./connection";
import { DATABASE_MIGRATIONS, LATEST_SCHEMA_VERSION } from "./migrations";
import { dbGetThread } from "./projectsThreads.testFixtures";
import { nativeBindingEnv, sqliteAvailable } from "./runtimeItems.testFixtures";
import {
  createSchema53PayloadOriginDatabase,
  migrateSchema53FixtureThrough,
} from "./runtimePayloadOrigins.testFixtures";

describe.skipIf(!sqliteAvailable)("cut-off turn marker schema70", () => {
  let root: string;
  let template: { directory: string; path: string } | undefined;
  const previousBinding = process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;

  beforeAll(() => {
    mkdirSync("tmp", { recursive: true });
    const templateDirectory = mkdtempSync(join("tmp", "interrupted-turn-template-"));
    const templatePath = join(templateDirectory, "state.sqlite");
    try {
      createSchema53PayloadOriginDatabase(templatePath).close();
      // The per-test copy carries only state.sqlite, so the closed template
      // must have checkpointed every committed byte into it.
      const leftovers = readdirSync(templateDirectory).filter((name) => name !== "state.sqlite");
      if (leftovers.length > 0) {
        throw new Error(`interrupted-turn template left side files: ${leftovers.join(", ")}`);
      }
      template = { directory: templateDirectory, path: templatePath };
    } catch (error) {
      rmSync(templateDirectory, { recursive: true, force: true });
      throw error;
    }
  });

  afterAll(() => {
    if (template) rmSync(template.directory, { recursive: true, force: true });
  });

  beforeEach(() => {
    if (!template) throw new Error("interrupted-turn template was not built");
    mkdirSync("tmp", { recursive: true });
    root = mkdtempSync(join("tmp", "interrupted-turn-"));
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
  });
  afterEach(() => {
    closeDatabase();
    rmSync(root, { recursive: true, force: true });
    if (previousBinding === undefined) delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
    else process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = previousBinding;
  });

  /** Copy the once-built closed schema-53 fixture into this test's directory. */
  function schema53Fixture(name: string): {
    path: string;
    sqlite: InstanceType<typeof Database>;
  } {
    if (!template) throw new Error("interrupted-turn template was not built");
    const path = join(root, name);
    copyFileSync(template.path, path, constants.COPYFILE_EXCL);
    const sqlite = new Database(path, {
      ...(nativeBindingEnv ? { nativeBinding: nativeBindingEnv } : {}),
    });
    sqlite.pragma("foreign_keys = ON");
    return { path, sqlite };
  }

  /** A real schema 68 artifact with one thread caught mid-turn. */
  function upgradeSchema68(): unknown[] {
    const { path, sqlite: old } = schema53Fixture("legacy.sqlite");
    migrateSchema53FixtureThrough(old, 68);
    expect(old.prepare("PRAGMA table_info(threads)").all()).not.toContainEqual(
      expect.objectContaining({ name: "interrupted_turn" }),
    );
    old.prepare("UPDATE threads SET status = 'working' WHERE id = 'thread-2'").run();
    const before = old.prepare("SELECT * FROM threads ORDER BY id").all();
    expect(
      DATABASE_MIGRATIONS.filter((migration) => migration.version > 68).map(
        (migration) => migration.version,
      ),
    ).toEqual([69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84]);
    old.close();
    initDatabase(path);
    return before;
  }

  it("advances a schema 68 artifact without inventing a turn to resume", () => {
    const before = upgradeSchema68();
    expect(getSqlite().prepare("SELECT * FROM threads ORDER BY id").all()).toEqual(
      before.map((row) => ({ ...(row as object), interrupted_turn: null, error_message: null })),
    );
    expect(dbGetThread("thread-2")).not.toHaveProperty("interruptedTurn");
    expect(
      getSqlite().prepare("SELECT value FROM app_state WHERE key='schema_version'").get(),
    ).toEqual({ value: String(LATEST_SCHEMA_VERSION) });
  });

  it("marks only turns still running at boot as cut off by the restart", () => {
    upgradeSchema68();
    getSqlite().prepare("UPDATE threads SET status = 'idle' WHERE id = 'thread-1'").run();
    dbMarkLiveThreadsInactive();
    expect(dbGetThread("thread-2")).toMatchObject({
      status: "inactive",
      interruptedTurn: "restart",
    });
    expect(dbGetThread("thread-1")).not.toHaveProperty("interruptedTurn");
  });

  it("retains a pre-upgrade live turn through custody block and release", () => {
    upgradeSchema68();
    dbMarkLiveThreadsInactive([], ["thread-2"]);
    expect(dbGetThread("thread-2")).toMatchObject({
      status: "error",
      interruptedTurn: "restart",
      errorMessage: expect.stringContaining("custody is unresolved"),
    });
    dbMarkLiveThreadsInactive([], [], ["thread-2"]);
    expect(dbGetThread("thread-2")).toMatchObject({
      status: "inactive",
      interruptedTurn: "restart",
    });
  });

  it("preserves markers from the unpublished schema66 PR when applying migration70", () => {
    const { path, sqlite: old } = schema53Fixture("pr-build.sqlite");
    migrateSchema53FixtureThrough(old, 65);
    old.exec("ALTER TABLE threads ADD COLUMN interrupted_turn TEXT");
    old.prepare("UPDATE threads SET interrupted_turn = 'error' WHERE id = 'thread-1'").run();
    old.prepare("UPDATE app_state SET value = '66' WHERE key = 'schema_version'").run();
    old.close();
    initDatabase(path);
    expect(dbGetThread("thread-1")?.interruptedTurn).toBe("error");
    expect(
      getSqlite()
        .prepare("SELECT name FROM sqlite_master WHERE name LIKE '%catalog_manual' ORDER BY name")
        .all(),
    ).toEqual([{ name: "idx_projects_catalog_manual" }, { name: "idx_threads_catalog_manual" }]);
  });

  it("upgrades released schema69 without changing branch pins or inventing a marker", () => {
    const { path, sqlite: old } = schema53Fixture("released-69.sqlite");
    migrateSchema53FixtureThrough(old, 69);
    old
      .prepare("UPDATE projects SET worktree_base_branch = ?, pinned_branches = ?")
      .run("main", '["main","release"]');
    const projects = old.prepare("SELECT * FROM projects ORDER BY id").all();
    const threads = old.prepare("SELECT * FROM threads ORDER BY id").all();
    old.close();
    initDatabase(path);
    expect(getSqlite().prepare("SELECT * FROM projects ORDER BY id").all()).toEqual(projects);
    expect(getSqlite().prepare("SELECT * FROM threads ORDER BY id").all()).toEqual(
      threads.map((row) => ({ ...(row as object), interrupted_turn: null, error_message: null })),
    );
  });

  it("preserves PR schema69 markers and installs the released branch-pin columns", () => {
    const { path, sqlite: old } = schema53Fixture("pr-69.sqlite");
    migrateSchema53FixtureThrough(old, 68);
    old.exec("ALTER TABLE threads ADD COLUMN interrupted_turn TEXT");
    old.prepare("UPDATE threads SET interrupted_turn = 'error' WHERE id = 'thread-1'").run();
    old.prepare("UPDATE app_state SET value = '69' WHERE key = 'schema_version'").run();
    old.close();
    initDatabase(path);
    expect(dbGetThread("thread-1")?.interruptedTurn).toBe("error");
    expect(getSqlite().prepare("PRAGMA table_info(projects)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "worktree_base_branch" }),
        expect.objectContaining({ name: "pinned_branches" }),
      ]),
    );
    expect(
      getSqlite().prepare("SELECT value FROM app_state WHERE key='schema_version'").get(),
    ).toEqual({ value: String(LATEST_SCHEMA_VERSION) });
  });

  it("keeps an earlier failure across a restart", () => {
    upgradeSchema68();
    getSqlite()
      .prepare(
        "UPDATE threads SET status = 'idle', interrupted_turn = 'error' WHERE id = 'thread-1'",
      )
      .run();
    dbMarkLiveThreadsInactive();
    expect(dbGetThread("thread-1")?.interruptedTurn).toBe("error");
  });

  it("reads a marker from a newer release as nothing to resume", () => {
    upgradeSchema68();
    getSqlite()
      .prepare("UPDATE threads SET interrupted_turn = 'quota' WHERE id = 'thread-2'")
      .run();
    expect(dbGetThread("thread-2")).not.toHaveProperty("interruptedTurn");
  });
});
