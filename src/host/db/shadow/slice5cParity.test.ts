/**
 * Slice 5c parity suite: the Rust `poracode-hostdb-writer` migration engine
 * and Cluster 1 writer must produce byte-identical logical state to the
 * TypeScript oracle (`initDatabase` + the production `db*` writers).
 *
 * Random-minted values that are cloned with the seed (workspace owner
 * incarnations, history-revision incarnations) are identical across twins by
 * construction; values minted *during* a migration (gap episode ids) or
 * generated from the wall clock / UUIDs by the production writers
 * (guarded-notes CAS, ledger `committed_at`) are normalized to fixed values
 * on both twins after the sequence, inside each apply function, before the
 * harness compares rows.
 */
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Project, ProjectDraftConfig, Thread } from "@/shared/contracts";
import { closeDatabase, getSqlite, initDatabase } from "../connection";
import {
  dbDeleteProject,
  dbDeleteThread,
  dbMarkLiveThreadsInactive,
  dbRetargetThread,
  dbSetState,
  dbSetThreadGroup,
  dbSetThreadsDone,
  dbTouchThreadUpdatedAt,
  dbUpdateProject,
  dbUpdateThreadMetadata,
  dbUpsertProject,
  dbUpsertThread,
} from "../projectsThreads";
import { dbCompareAndSetProjectNotes, dbGetProjectNotes, dbSetProjectNotes } from "../notes";
import {
  dbReorderProjectRelative,
  dbReorderThreadBlockRelative,
  dbSetProjectLastDraftConfig,
  dbSetProjectWorkspace,
  dbSetThreadWorkspace,
} from "../catalogIntents";
import { dbArchiveDoneThreads } from "../threadHousekeeping";
import {
  dbAppendThreadTerminalOutput,
  dbClearThreadTerminalScrollback,
  dbMarkThreadTerminalGeneration,
} from "../terminalScrollback";
import { computeDatabaseRegistryDigest } from "../migrations";
import {
  nativeBindingEnv,
  removeConversationSearchFixtureSchema,
  removeCostSchemaForDowngrade,
  sqliteAvailable,
} from "../runtimeItems.testFixtures";
import { BASE_SCHEMA_DDL } from "../baseSchema";
import { compareShadowSnapshot } from "./comparator";
import { exportShadowSnapshot } from "./exporter";
import {
  migrateDatabaseWithRustWriter,
  readHostDbWriterHello,
  runRustWriterBatchSync,
  RustHostDbWriterClient,
  type RustWriterBatchOperation,
} from "./rustWriter";
import { runDualWriteParity, type WriteParityResult } from "./writeParityHarness";

type SqliteDatabase = InstanceType<typeof Database>;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function removeSidecars(dbPath: string): void {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const candidate = `${dbPath}${suffix}`;
    if (existsSync(candidate)) rmSync(candidate, { force: true });
  }
}

/**
 * Replace values minted randomly during migration (v49 episode ids, v56
 * owner incarnations, v73 history incarnations) with deterministic
 * per-row values on one twin. The owner-incarnation trigger is dropped and
 * recreated with its exact stored SQL so the update can land.
 */
function normalizeMintedColumns(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    const tables = new Set(
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
          name: string;
        }[]
      ).map((row) => row.name),
    );
    const hasColumn = (table: string, column: string): boolean =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(
        (row) => row.name === column,
      );
    if (tables.has("threads") && hasColumn("threads", "workspace_owner_incarnation")) {
      db.exec("DROP TRIGGER IF EXISTS workspace_grant_owner_insert");
      db.exec("DROP TRIGGER IF EXISTS workspace_grant_owner_immutable");
      db.exec("UPDATE threads SET workspace_owner_incarnation = 'seeded-' || id");
      db.exec(
        "CREATE TRIGGER workspace_grant_owner_insert AFTER INSERT ON threads BEGIN\n" +
          "    UPDATE threads SET workspace_owner_incarnation = lower(hex(randomblob(16))) WHERE id = NEW.id;\n" +
          "  END",
      );
      db.exec(
        "CREATE TRIGGER workspace_grant_owner_immutable BEFORE UPDATE OF workspace_owner_incarnation ON threads\n" +
          "    WHEN OLD.workspace_owner_incarnation != '' AND NEW.workspace_owner_incarnation IS NOT OLD.workspace_owner_incarnation\n" +
          "    BEGIN SELECT RAISE(ABORT, 'Workspace owner incarnation is immutable'); END",
      );
    }
    if (tables.has("thread_history_revisions")) {
      db.exec("UPDATE thread_history_revisions SET incarnation = 'seeded-' || thread_id");
    }
    if (tables.has("thread_runtime_gaps") && hasColumn("thread_runtime_gaps", "episode_id")) {
      db.exec(
        "UPDATE thread_runtime_gaps SET episode_id = 'seeded-' || thread_id WHERE episode_id IS NOT NULL",
      );
    }
  } finally {
    try {
      db.pragma("wal_checkpoint(TRUNCATE)");
    } catch {
      // A DELETE-journal database has nothing to checkpoint.
    }
    db.close();
  }
  removeSidecars(dbPath);
}

/** Create a fully migrated (schema 84) seed database, then run `setup`. */
function createLatestSeedDir(setup?: (db: SqliteDatabase) => void): string {
  const dir = makeTempDir("poracode-slice5c-seed-");
  const dbPath = join(dir, "state.sqlite");
  initDatabase(dbPath);
  try {
    setup?.(getSqlite());
  } finally {
    closeDatabase();
  }
  return dir;
}

function downgradeSeed(dir: string, fromVersion: number): void {
  const dbPath = join(dir, "state.sqlite");
  const db = new Database(dbPath);
  try {
    if (fromVersion <= 62) {
      const hasCost = (
        db.prepare("PRAGMA table_info(usage_events)").all() as { name: string }[]
      ).some((row) => row.name === "cost_details");
      if (hasCost) removeCostSchemaForDowngrade(db);
    }
    if (fromVersion <= 63) removeConversationSearchFixtureSchema(db);
    db.prepare("UPDATE app_state SET value = ? WHERE key = 'schema_version'").run(
      String(fromVersion),
    );
    db.pragma("wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
  removeSidecars(dbPath);
}

/**
 * Create a seed at `targetVersion - 1`, apply the fixture's pre-migration
 * rows with direct SQL, and rewrite the stored schema version.
 */
function createVersionedSeedDir(
  targetVersion: number,
  setup: (db: SqliteDatabase) => void,
): string {
  const dir = createLatestSeedDir();
  downgradeSeed(dir, targetVersion - 1);
  const db = new Database(join(dir, "state.sqlite"));
  try {
    db.pragma("foreign_keys = OFF");
    setup(db);
    db.pragma("wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
  removeSidecars(join(dir, "state.sqlite"));
  return dir;
}

function oracleMigrate(dbPath: string): void {
  initDatabase(dbPath);
  closeDatabase();
  normalizeMintedColumns(dbPath);
}

function candidateMigrate(dbPath: string): void {
  migrateDatabaseWithRustWriter(dbPath);
  normalizeMintedColumns(dbPath);
}

function expectMigrationParity(seedDir: string): WriteParityResult {
  const result = runDualWriteParity(seedDir, {
    applyOracle: (_dir, dbPath) => oracleMigrate(dbPath),
    applyCandidate: (_dir, dbPath) => candidateMigrate(dbPath),
  });
  expect(result.mismatches).toEqual([]);
  expect(result.ok).toBe(true);
  expect(result.oracleSchemaVersion).toBe(84);
  expect(result.candidateSchemaVersion).toBe(84);
  return result;
}

function seedProjectThread(db: SqliteDatabase, suffix: string): void {
  db.prepare(
    "INSERT INTO projects (id, name, location_kind, location_path, created_at) VALUES (?, ?, 'posix', ?, '2026-01-01T00:00:00.000Z')",
  ).run(`project-${suffix}`, `Project ${suffix}`, `/tmp/slice5c-${suffix}`);
  db.prepare(
    "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at) VALUES (?, ?, ?, 'claude', ?, 'inactive', 'none', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
  ).run(`thread-${suffix}`, `project-${suffix}`, `Thread ${suffix}`, '{"model":"seed"}');
}

beforeEach(() => {
  if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
});

afterEach(() => {
  closeDatabase();
  delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(!sqliteAvailable)("slice 5c Rust writer parity", { timeout: 180_000 }, () => {
  it("advertises the pinned registry digest in --hello", () => {
    const hello = readHostDbWriterHello();
    expect(hello.helper).toBe("poracode-hostdb-writer");
    expect(hello.protocolVersion).toBe(1);
    expect(hello.latestSchemaVersion).toBe(84);
    expect(hello.registryDigest).toBe(
      "81c37286e54fe75fd6b94d5221da0fb9bf559d753b8b06b91c7e7f654f2fa096",
    );
    expect(hello.registryDigest).toBe(computeDatabaseRegistryDigest());
  });

  it("migrates a fresh database from schema 1 to 84 byte-for-byte", async () => {
    const seedDir = makeTempDir("poracode-slice5c-fresh-");
    writeFileSync(join(seedDir, "state.sqlite"), Buffer.alloc(0));
    // A 0-byte file is the pre-BASE state; both engines bootstrap schema 1
    // and run every migration. The TS oracle path is exactly initDatabase.

    const result = runDualWriteParity(seedDir, {
      applyOracle: (_dir, dbPath) => oracleMigrate(dbPath),
      applyCandidate: (_dir, dbPath) => candidateMigrate(dbPath),
    });
    expect(result.mismatches).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.oracleSchemaVersion).toBe(84);
    expect(result.tablesCompared).toContain("thread_terminal_stream_ledger");
    expect(result.tablesCompared).toContain("projects");
    expect(result.tablesCompared).toContain("conversation_search_meta");

    // The Rust-migrated database also projects identically through the
    // shadow comparator (TS oracle reader vs hostdb-shadow reader).
    const rustDir = makeTempDir("poracode-slice5c-fresh-rust-");
    const rustDbPath = join(rustDir, "state.sqlite");
    writeFileSync(rustDbPath, Buffer.alloc(0));
    migrateDatabaseWithRustWriter(rustDbPath);
    expect(readdirSync(rustDir)).not.toContain("state.sqlite-wal");
    const db = new Database(rustDbPath);
    try {
      const snapshotDir = join(rustDir, "snapshot");
      await exportShadowSnapshot({
        database: db,
        destination: snapshotDir,
        sourceKind: "live",
        createdAt: "2026-12-09T00:00:00.000Z",
        ownerGeneration: "slice5c-fresh",
        ownerPhase: "active",
      });
      const comparison = compareShadowSnapshot(snapshotDir);
      expect(comparison.mismatches).toEqual([]);
      expect(comparison.ok).toBe(true);
    } finally {
      db.close();
    }
  });

  it("matches the TS oracle on the v7 context-suffix fold and v30 empty-model repair", () => {
    const seedDir = createVersionedSeedDir(7, (db) => {
      seedProjectThread(db, "v7");
      db.prepare("UPDATE threads SET config = ?").run('{"model":"gpt-x[128K]"}');
      db.prepare(
        "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at) VALUES ('t-sfx2', 'project-v7', 'B', 'claude', ?, 'inactive', 'none', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      ).run('{"model":"gpt-y[64m]","contextSize":"32k"}');
      db.prepare(
        "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at) VALUES ('t-empty', 'project-v7', 'C', 'claude', ?, 'inactive', 'none', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      ).run('{"model":"   "}');
      db.prepare(
        "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at) VALUES ('t-bad', 'project-v7', 'D', 'claude', '{}', 'inactive', 'none', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      ).run();
      db.prepare("UPDATE projects SET last_draft_config = ?").run('{"model":"draft[200k]"}');
    });
    expect(expectMigrationParity(seedDir).ok).toBe(true);
  });

  it("matches on v36 runtime-stream normalization into head + tail chunks", () => {
    const seedDir = createVersionedSeedDir(36, (db) => {
      seedProjectThread(db, "v36");
      const streams = JSON.stringify({
        stdout: "x".repeat(300_000),
        stderr: "small",
      });
      db.prepare(
        "INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, streams) VALUES ('thread-v36', 'item-1', 1, 'tool_call', 'completed', ?)",
      ).run(streams);
    });
    expect(expectMigrationParity(seedDir).ok).toBe(true);
  });

  it("matches on v39 Antigravity adoption plus v40/v41 model-variant repair", () => {
    const seedDir = createVersionedSeedDir(39, (db) => {
      seedProjectThread(db, "ag");
      db.prepare(
        "UPDATE threads SET agent_kind = 'acp-generic:antigravity-acp', agent_instance_id = 'inst-1', config = ? WHERE id = 'thread-ag'",
      ).run('{"model":"gemini-3-flash-agent"}');
      db.prepare(
        "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, presentation_mode, created_at, updated_at) VALUES ('ag-gui', 'project-ag', 'G', 'antigravity', ?, 'inactive', 'none', 'gui', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      ).run('{"model":"gemini-3.5-flash-low","effort":"Low"}');
      db.prepare(
        "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, presentation_mode, created_at, updated_at) VALUES ('ag-term', 'project-ag', 'T', 'antigravity', ?, 'inactive', 'none', 'terminal', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      ).run('{"model":"gemini-3.5-flash-low","effort":"Low"}');
      db.prepare("UPDATE projects SET last_draft_config = ?").run(
        '{"agentKind":"acp-generic:antigravity-acp","model":"gemini-pro-agent"}',
      );
    });
    expect(expectMigrationParity(seedDir).ok).toBe(true);
  });

  it("matches on v49 gap episode backfill and v60 notice removal", () => {
    const seedDir = createVersionedSeedDir(49, (db) => {
      seedProjectThread(db, "gap");
      db.prepare(
        "INSERT INTO thread_runtime_gaps (thread_id, reason, refused_events, refused_bytes, epoch, created_at, episode_id) VALUES ('thread-gap', 'overflow', 3, 42, 7, 1000, NULL)",
      ).run();
      db.prepare(
        "INSERT INTO thread_runtime_gap_notices (thread_id, acknowledged_token, source, reason, refused_events, refused_bytes, acknowledged_count, first_acknowledged_at, last_acknowledged_at) VALUES ('thread-gap', 'tok-suspect', 'suspect', 'unclean-epoch', 0, 0, 1, 100, 100), ('thread-gap2', 'tok-gap', 'gap', 'overflow', 1, 2, 1, 100, 100)",
      ).run();
    });
    expect(expectMigrationParity(seedDir).ok).toBe(true);
  });

  it("matches on v50 duplicate-project repair with divergent schema 42", () => {
    const seedDir = createVersionedSeedDir(50, (db) => {
      // The v2 lineage used version 42 for main-created ownership on master;
      // simulate its absence at the v49 boundary (v50 reasserts the table).
      db.exec("DROP TABLE main_created_threads");
      db.exec(`
        INSERT INTO projects (id, name, location_kind, location_path, sort_order, created_at)
          VALUES ('older', 'Original', 'posix', '/tmp/dup42', 1, '2024-01-01T00:00:00.000Z'),
                 ('newer', 'Readded', 'posix', '/tmp/dup42/', 0, '2026-01-01T00:00:00.000Z');
        UPDATE projects SET scripts = '{"setupScript":"keep me","actions":[]}' WHERE id = 'newer';
        INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at)
          VALUES ('surviving', 'newer', 'Work', 'claude', '{"model":"m"}', 'inactive', 'none', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
        INSERT INTO scheduled_tasks (id, name, prompt, agent_kind, config, recurrence, project_id, created_at, updated_at)
          VALUES ('sched-dup', 'S', 'prompt', 'claude', '{"model":"m"}', '{}', 'newer', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
        INSERT INTO pr_watches (project_id, pr_number, head_branch, watch_enabled, active_thread_id, agent_kind, config)
          VALUES ('older', 7, 'main', 0, NULL, 'claude', '{"model":"canon"}'),
                 ('newer', 7, 'main', 1, 'fix-thread', 'claude', '{"model":"dup"}');
        INSERT INTO project_notes (project_id, doc, todos, updated_at, revision)
          VALUES ('older', '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"A"}]}]}', '[{"id":"shared","text":"canon","done":false,"createdAt":"2026-01-01T00:00:00.000Z"}]', '2026-01-02T00:00:00.000Z', NULL),
                 ('newer', '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"B"}]}]}', '[{"id":"shared","text":"dup","done":true,"createdAt":"2026-01-01T00:00:00.000Z"},{"id":"only-dup","text":"d","done":false,"createdAt":"2026-01-01T00:00:00.000Z"}]', '2026-01-03T00:00:00.000Z', NULL);
        INSERT INTO app_state (key, value) VALUES
          ('view', '{"kind":"draft","projectId":"newer"}'),
          ('groupLayouts', '{"g1":{"panes":["draft:newer#abc"]}}'),
          ('poracode-experiments-v1', '{"state":{"experiments":{"e1":{"projectId":"newer"}}},"version":1}');
      `);
    });
    expect(expectMigrationParity(seedDir).ok).toBe(true);
  });

  it("matches on v52 bounded terminal scrollback chunks over legacy rows", () => {
    const seedDir = createVersionedSeedDir(52, (db) => {
      seedProjectThread(db, "sb");
      db.exec(`
        INSERT INTO thread_terminal_scrollback (thread_id, transcript, output_length, chunked, stored_chars, next_seq)
          VALUES ('thread-sb', 'legacy transcript', 17, 0, 0, 0);
      `);
      db.prepare(
        "INSERT INTO thread_terminal_scrollback (thread_id, transcript, output_length, chunked, stored_chars, next_seq) VALUES ('thread-sb2', '', 5, 1, 5, 1)",
      ).run();
      db.prepare(
        "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at) VALUES ('thread-sb2', 'project-sb', 'SB2', 'claude', '{}', 'inactive', 'none', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      ).run();
      db.prepare(
        "INSERT INTO thread_terminal_scrollback_chunks (thread_id, seq, chars, data) VALUES ('thread-sb2', 0, 5, ?)",
      ).run(Buffer.from("hello", "utf16le"));
    });
    expect(expectMigrationParity(seedDir).ok).toBe(true);
  });

  it("matches on v59 schedule automation backfill", () => {
    const seedDir = createVersionedSeedDir(59, (db) => {
      seedProjectThread(db, "sched");
      db.prepare(
        "INSERT INTO scheduled_tasks (id, name, prompt, agent_kind, config, recurrence, created_at, updated_at) VALUES ('task-1', 'T', 'prompt', 'claude', '{}', '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      ).run();
      const insertRun = db.prepare(
        "INSERT INTO scheduled_task_runs (id, schedule_id, thread_id, started_at, completed_at, status, summary) VALUES (?, 'task-1', 'thread-sched', '2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', ?, ?)",
      );
      insertRun.run("run-failed", "failed", "boom ".repeat(600));
      insertRun.run("run-ok", "completed", "fine");
      insertRun.run("run-running", "running", null);
    });
    expect(expectMigrationParity(seedDir).ok).toBe(true);
  });

  it("matches on v72 inline image externalization", () => {
    const seedDir = createVersionedSeedDir(72, (db) => {
      seedProjectThread(db, "img");
      const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const ihdrLength = Buffer.alloc(4);
      ihdrLength.writeUInt32BE(13, 0);
      const ihdrData = Buffer.alloc(13);
      ihdrData.writeUInt32BE(3, 0);
      ihdrData.writeUInt32BE(5, 4);
      ihdrData[8] = 8;
      ihdrData[9] = 2;
      const png = Buffer.concat([
        pngSignature,
        ihdrLength,
        Buffer.from("IHDR", "utf8"),
        ihdrData,
        Buffer.alloc(4),
        Buffer.alloc(9_000),
      ]);
      const dataUrl = `data:image/png;base64,${png.toString("base64")}`;
      const payload = JSON.stringify({
        content: [{ type: "image", data: dataUrl }],
      });
      db.prepare(
        "INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload) VALUES ('thread-img', 'item-img', 1, 'tool_call', 'completed', ?)",
      ).run(payload);
      db.prepare(
        "INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload) VALUES ('thread-img', 'item-small', 2, 'tool_call', 'completed', ?)",
      ).run(JSON.stringify({ content: [{ type: "text", text: "small" }] }));
    });
    expect(expectMigrationParity(seedDir).ok).toBe(true);
  });

  it("matches on v75 Antigravity prompt-consumption context clearing", () => {
    const seedDir = createVersionedSeedDir(75, (db) => {
      seedProjectThread(db, "ctx");
      db.prepare("UPDATE threads SET agent_kind = 'antigravity' WHERE id = 'thread-ctx'").run();
      db.prepare(
        "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at) VALUES ('thread-ctx2', 'project-ctx', 'C2', 'antigravity', '{}', 'inactive', 'none', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'), ('thread-ctx3', 'project-ctx', 'C3', 'claude', '{}', 'inactive', 'none', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      ).run();
      db.prepare(
        "INSERT INTO thread_context_usage (thread_id, usage) VALUES ('thread-ctx', ?), ('thread-ctx2', ?), ('thread-ctx3', ?)",
      ).run(
        '{"usedTokens":5,"breakdown":[{"x":1}],"maxTokens":1000,"windowTokens":200}',
        '{"usedTokens":5,"breakdown":[]}',
        '{"usedTokens":5,"breakdown":[]}',
      );
    });
    expect(expectMigrationParity(seedDir).ok).toBe(true);
  });

  it("matches on v79 OpenCode provider adoption across every carrier", () => {
    const seedDir = createVersionedSeedDir(79, (db) => {
      seedProjectThread(db, "oc");
      const crewConfig = JSON.stringify({
        model: "m",
        selectionBinding: { version: 1, owner: { agentKind: "opencode2" } },
        crew: {
          lead: { agentKind: "opencode2" },
          roles: [
            {
              selection: { agentKind: "opencode2" },
              fallbacks: [{ agentKind: "opencode2" }],
            },
          ],
        },
      });
      db.prepare(
        "UPDATE threads SET agent_kind = 'opencode2', config = ? WHERE id = 'thread-oc'",
      ).run(crewConfig);
      db.prepare("UPDATE projects SET last_draft_config = ?").run(
        '{"agentKind":"opencode2","model":"m"}',
      );
      db.prepare(
        "INSERT INTO scheduled_tasks (id, name, prompt, agent_kind, config, recurrence, created_at, updated_at) VALUES ('task-oc2', 'T', 'p', 'opencode2', ?, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      ).run('{"agentKind":"opencode2"}');
      db.prepare(
        "INSERT INTO pr_watches (project_id, pr_number, head_branch, agent_kind, config) VALUES ('project-oc', 4, 'dev', 'opencode2', ?)",
      ).run('{"agentKind":"opencode2","model":"m"}');
      const now = Date.now();
      db.prepare(
        "INSERT INTO usage_events (ts, kind, provider, model) VALUES (?, 'tokens', 'opencode2', 'm')",
      ).run(now);
      db.exec(`
        INSERT INTO usage_token_ledger (provider, scope_id, epoch, last_counter, cost_details)
          VALUES ('opencode2', 'scope-1', 1, 10, '{"a":1}'), ('opencode', 'scope-1', 1, 7, '{"b":2}');
        INSERT INTO thread_token_usage (thread_id, member, provider, model, input, output, cache_read, cache_write, total, cost_usd, priced_total, updated_at)
          VALUES ('thread-oc', 'lead', 'opencode2', 'm', 3, 4, 0, 0, 7, 0.5, 7, 100),
                 ('thread-oc', 'lead', 'opencode', 'm', 1, 2, 0, 0, 3, 0.25, 3, 200);
      `);
    });
    expect(expectMigrationParity(seedDir).ok).toBe(true);
  });

  it("matches on v81 Grok SDK runtime-selection unification", () => {
    const seedDir = createVersionedSeedDir(81, (db) => {
      seedProjectThread(db, "grok");
      const insertThread = db.prepare(
        "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, session_ref, created_at, updated_at) VALUES (?, 'project-grok', ?, ?, ?, 'inactive', 'none', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      );
      insertThread.run(
        "grok-sdk",
        "SDK",
        "cursor:work",
        '{"model":"m"}',
        '{"providerSessionId":"sdk:abc"}',
      );
      insertThread.run(
        "grok-retired",
        "Retired",
        "cursor",
        '{"model":"m"}',
        '{"providerSessionId":"acp:old"}',
      );
      insertThread.run("grok-history", "History", "cursor:work", '{"model":"m"}', null);
      insertThread.run("grok-new", "New", "cursor:work", '{"model":"m"}', null);
      db.prepare(
        "INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload) VALUES ('grok-history', 'item-1', 1, 'user_message', 'completed', '{}')",
      ).run();
      db.prepare(
        "INSERT INTO scheduled_tasks (id, name, prompt, agent_kind, config, recurrence, created_at, updated_at) VALUES ('task-grok', 'T', 'p', 'cursor:work', ?, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      ).run('{"model":"m"}');
      db.prepare(
        "INSERT INTO pr_watches (project_id, pr_number, head_branch, agent_kind, config) VALUES ('project-grok', 9, 'main', 'cursor', ?)",
      ).run('{"model":"m"}');
      db.prepare("UPDATE projects SET last_draft_config = ?").run(
        '{"agentKind":"cursor","model":"m"}',
      );
    });
    expect(expectMigrationParity(seedDir).ok).toBe(true);
  });

  // ── Cluster 1 write sequence ───────────────────────────────────────

  const TS_SEED = "2026-01-01T00:00:00.000Z";

  function clusterSeed(): string {
    return createLatestSeedDir((db) => {
      db.exec(`
        INSERT INTO projects (id, name, location_kind, location_path, sort_order, created_at) VALUES
          ('p1', 'P1', 'posix', '/tmp/cluster-p1', 0, '${TS_SEED}'),
          ('p2', 'P2', 'posix', '/tmp/cluster-p2', 1, '${TS_SEED}'),
          ('p3', 'P3', 'posix', '/tmp/cluster-p3', 2, '${TS_SEED}'),
          ('pdel', 'Pdel', 'posix', '/tmp/cluster-pdel', 3, '${TS_SEED}');
        INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, sort_order, done, done_at, created_at, updated_at) VALUES
          ('t1', 'p1', 'T1', 'claude', '{"model":"seed"}', 'working', 'working', 0, 0, NULL, '${TS_SEED}', '${TS_SEED}'),
          ('t2', 'p1', 'T2', 'claude', '{"model":"seed"}', 'inactive', 'none', 1, 1, '2026-01-15T00:00:00.000Z', '${TS_SEED}', '${TS_SEED}'),
          ('t3', 'p2', 'T3', 'claude', '{"model":"seed"}', 'inactive', 'none', 0, 0, NULL, '${TS_SEED}', '${TS_SEED}'),
          ('t4', 'p2', 'T4', 'claude', '{"model":"seed"}', 'inactive', 'none', 1, 0, NULL, '${TS_SEED}', '${TS_SEED}'),
          ('tdel', 'pdel', 'Tdel', 'claude', '{"model":"seed"}', 'inactive', 'none', 0, 0, NULL, '${TS_SEED}', '${TS_SEED}');
        INSERT INTO project_notes (project_id, doc, todos, updated_at, revision)
          VALUES ('pdel', NULL, '[]', '${TS_SEED}', NULL);
        INSERT INTO thread_terminal_scrollback (thread_id, transcript, output_length, chunked, stored_chars, next_seq)
          VALUES ('t1', 'seed-scroll', 11, 0, 0, 0);
      `);
    });
  }

  function normalizeClusterCas(dbPath: string): void {
    const db = new Database(dbPath);
    try {
      db.prepare(
        "UPDATE project_notes SET updated_at = '2026-04-01T00:00:00.000Z', revision = 'cas-fixed-revision' WHERE project_id = 'p1'",
      ).run();
      db.pragma("wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }
    removeSidecars(dbPath);
  }

  function notesBaseRevision(): string {
    const doc = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "hello" }] }],
    };
    const todos = [{ id: "a", text: "first", done: false, createdAt: TS_SEED }];
    const payload = JSON.stringify([
      null,
      "2026-02-10T00:00:00.000Z",
      JSON.stringify(doc),
      JSON.stringify(todos),
    ]);
    return createHash("sha256").update(payload, "utf8").digest("hex");
  }

  it("matches on the Cluster 1 child-process write sequence", () => {
    const seedDir = clusterSeed();
    const p4: Project = {
      id: "p4",
      name: "P4",
      location: { kind: "posix", path: "/tmp/cluster-p4" },
      createdAt: TS_SEED,
    };
    const t1Updated: Thread = {
      id: "t1",
      projectId: "p1",
      title: "T1 renamed",
      agentKind: "claude",
      config: { model: "seed-v2" },
      status: "working",
      attention: "working",
      canResumeWithConfig: false,
      archived: false,
      done: false,
      starred: false,
      presentationMode: "terminal",
      createdAt: TS_SEED,
      updatedAt: "2026-02-01T00:00:00.000Z",
    };
    const t4Retargeted: Thread = {
      id: "t4",
      projectId: "p2",
      title: "T4",
      agentKind: "codex",
      config: { model: "x2" },
      status: "inactive",
      attention: "none",
      canResumeWithConfig: true,
      archived: false,
      done: false,
      starred: false,
      presentationMode: "terminal",
      createdAt: TS_SEED,
      updatedAt: TS_SEED,
    };
    const draft: ProjectDraftConfig = { agentKind: "claude", model: "m2" };
    const casBase = notesBaseRevision();

    const result = runDualWriteParity(seedDir, {
      applyOracle: (_dir, dbPath) => {
        initDatabase(dbPath);
        try {
          dbSetState("slice5c", "yes");
          dbUpsertProject(p4, 3);
          const currentP1 = getSqlite().prepare("SELECT * FROM projects WHERE id = 'p1'").get() as {
            id: string;
          };
          void currentP1;
          dbUpdateProject({
            id: "p1",
            name: "P1 renamed",
            icon: "lucide:star",
            location: { kind: "posix", path: "/tmp/cluster-p1" },
            createdAt: TS_SEED,
          });
          dbUpsertThread(t1Updated, 0);
          dbUpdateThreadMetadata("t3", (current) => ({
            ...current,
            title: "T3 starred",
            done: true,
            doneAt: "2026-02-03T00:00:00.000Z",
            starred: true,
            archived: false,
            updatedAt: "2026-02-03T00:00:00.000Z",
          }));
          dbSetThreadsDone(["t1"], "2026-02-01T00:00:00.000Z");
          dbTouchThreadUpdatedAt("t2", "2026-02-02T00:00:00.000Z");
          dbTouchThreadUpdatedAt("t2", "2025-01-01T00:00:00.000Z");
          dbSetThreadGroup("t2", "g1", "Group 1");
          dbSetProjectWorkspace("p2", "ws-1");
          dbSetThreadWorkspace("t3", "ws-1");
          dbSetProjectLastDraftConfig("p1", draft);
          dbReorderProjectRelative({
            projectId: "p3",
            targetProjectId: "p1",
            placement: "before",
          });
          dbReorderThreadBlockRelative({
            projectId: "p1",
            anchorThreadId: "t2",
            threadIds: ["t2"],
            targetThreadId: "t1",
            placement: "before",
          });
          dbSetProjectNotes({
            projectId: "p1",
            doc: {
              type: "doc",
              content: [{ type: "paragraph", content: [{ type: "text", text: "hello" }] }],
            },
            todos: [{ id: "a", text: "first", done: false, createdAt: TS_SEED }],
            updatedAt: "2026-02-10T00:00:00.000Z",
          });
          const liveBase = dbGetProjectNotes("p1")?.revision;
          expect(liveBase).toBe(casBase);
          const saved = dbCompareAndSetProjectNotes({
            projectId: "p1",
            baseRevision: casBase,
            replacement: {
              doc: null,
              todos: [{ id: "b", text: "second", done: true, createdAt: TS_SEED }],
            },
          });
          expect(saved.status).toBe("saved");
          const conflict = dbCompareAndSetProjectNotes({
            projectId: "p1",
            baseRevision: "stale-revision",
            replacement: { doc: null, todos: [] },
          });
          expect(conflict.status).toBe("conflict");
          dbArchiveDoneThreads({
            now: "2026-03-02T00:00:00.000Z",
            cutoff: "2026-03-01T00:00:00.000Z",
            excludeThreadIds: [],
          });
          dbMarkLiveThreadsInactive([], [], undefined, [
            {
              id: "t4",
              agentKind: "claude",
              status: "inactive",
              canResumeWithConfig: true,
            },
          ]);
          dbRetargetThread("t4", () => t4Retargeted);
          dbDeleteThread("t3");
          dbDeleteProject("pdel");
          dbClearThreadTerminalScrollback("t1");
        } finally {
          closeDatabase();
        }
        normalizeClusterCas(dbPath);
      },
      applyCandidate: (_dir, dbPath) => {
        const ops: RustWriterBatchOperation[] = [
          { op: "set_state", params: { key: "slice5c", value: "yes" } },
          { op: "upsert_project", params: { project: p4, sortOrder: 3 } },
          {
            op: "update_project",
            params: {
              project: {
                id: "p1",
                name: "P1 renamed",
                icon: "lucide:star",
                location: { kind: "posix", path: "/tmp/cluster-p1" },
                createdAt: TS_SEED,
              },
            },
          },
          { op: "upsert_thread", params: { thread: t1Updated, sortOrder: 0 } },
          {
            op: "update_thread_metadata",
            params: {
              threadId: "t3",
              title: "T3 starred",
              done: true,
              doneAt: "2026-02-03T00:00:00.000Z",
              starred: true,
              archived: false,
              archivedAt: null,
              updatedAt: "2026-02-03T00:00:00.000Z",
            },
          },
          {
            op: "set_threads_done",
            params: { threadIds: ["t1"], doneAt: "2026-02-01T00:00:00.000Z" },
          },
          {
            op: "touch_thread_updated_at",
            params: { threadId: "t2", updatedAt: "2026-02-02T00:00:00.000Z" },
          },
          {
            op: "touch_thread_updated_at",
            params: { threadId: "t2", updatedAt: "2025-01-01T00:00:00.000Z" },
          },
          {
            op: "set_thread_group",
            params: { threadId: "t2", groupId: "g1", groupName: "Group 1" },
          },
          {
            op: "set_project_workspace",
            params: { projectId: "p2", workspaceId: "ws-1" },
          },
          {
            op: "set_thread_workspace",
            params: { threadId: "t3", workspaceId: "ws-1" },
          },
          {
            op: "set_project_last_draft_config",
            params: { projectId: "p1", lastDraftConfig: draft },
          },
          {
            op: "reorder_project_relative",
            params: { projectId: "p3", targetProjectId: "p1", placement: "before" },
          },
          {
            op: "reorder_thread_block_relative",
            params: {
              projectId: "p1",
              anchorThreadId: "t2",
              threadIds: ["t2"],
              targetThreadId: "t1",
              placement: "before",
            },
          },
          {
            op: "set_project_notes",
            params: {
              notes: {
                projectId: "p1",
                doc: {
                  type: "doc",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "hello" }] }],
                },
                todos: [{ id: "a", text: "first", done: false, createdAt: TS_SEED }],
                updatedAt: "2026-02-10T00:00:00.000Z",
              },
            },
          },
          {
            op: "compare_and_set_project_notes",
            params: {
              projectId: "p1",
              baseRevision: casBase,
              replacement: {
                doc: null,
                todos: [{ id: "b", text: "second", done: true, createdAt: TS_SEED }],
              },
              updatedAt: "2026-04-01T00:00:00.000Z",
              revision: "cas-fixed-revision",
            },
          },
          {
            op: "compare_and_set_project_notes",
            params: {
              projectId: "p1",
              baseRevision: "stale-revision",
              replacement: { doc: null, todos: [] },
            },
          },
          {
            op: "archive_done_threads",
            params: {
              now: "2026-03-02T00:00:00.000Z",
              cutoff: "2026-03-01T00:00:00.000Z",
              excludeThreadIds: [],
            },
          },
          {
            op: "mark_live_threads_inactive",
            params: {
              pendingStopThreadIds: [],
              custodyBlockedThreadIds: [],
              admittedStates: [
                {
                  id: "t4",
                  agentKind: "claude",
                  status: "inactive",
                  canResumeWithConfig: true,
                },
              ],
            },
          },
          {
            op: "retarget_thread",
            params: { threadId: "t4", thread: t4Retargeted },
          },
          { op: "delete_thread", params: { threadId: "t3" } },
          { op: "delete_project", params: { projectId: "pdel" } },
          {
            op: "clear_thread_terminal_scrollback",
            params: { threadId: "t1" },
          },
        ];
        runRustWriterBatchSync(dbPath, ops);
        normalizeClusterCas(dbPath);
      },
    });
    expect(result.mismatches).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.oracleSchemaVersion).toBe(84);
  });

  it("matches on terminal scrollback appends with ledger write-back", async () => {
    const seedDir = createLatestSeedDir((db) => {
      db.exec(`
        INSERT INTO projects (id, name, location_kind, location_path, created_at)
          VALUES ('p1', 'P1', 'posix', '/tmp/scroll-p1', '${TS_SEED}');
        INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at) VALUES
          ('t1', 'p1', 'T1', 'claude', '{"model":"seed"}', 'inactive', 'none', '${TS_SEED}', '${TS_SEED}'),
          ('t2', 'p1', 'T2', 'claude', '{"model":"seed"}', 'inactive', 'none', '${TS_SEED}', '${TS_SEED}');
      `);
    });
    const normalizeLedger = (dbPath: string): void => {
      const db = new Database(dbPath);
      try {
        db.exec(
          "UPDATE thread_terminal_stream_ledger SET committed_at = '2026-01-01T00:00:00.000Z'",
        );
        db.pragma("wal_checkpoint(TRUNCATE)");
      } finally {
        db.close();
      }
      removeSidecars(dbPath);
    };
    const commit = (
      executionGenerationId: string,
      streamGenerationId: string,
      highWaterByte: number,
    ) => ({
      executionGenerationId,
      streamGenerationId,
      scopeKey: "t1",
      rootId: "root-1",
      highWaterByte,
    });

    const result = runDualWriteParity(seedDir, {
      applyOracle: (_dir, dbPath) => {
        initDatabase(dbPath);
        try {
          dbAppendThreadTerminalOutput("t1", "hello", 5, undefined, commit("e1", "s1", 5));
          dbAppendThreadTerminalOutput("t1", " world", 11, undefined, commit("e1", "s1", 11));
          dbAppendThreadTerminalOutput("t1", "β日本語", 15, undefined, commit("e1", "s2", 18));
          dbMarkThreadTerminalGeneration("t1", { fromCursor: 5, generation: "gen-2" });
          dbAppendThreadTerminalOutput("t1", "!", 16, undefined, commit("e1", "s2", 19));
          dbAppendThreadTerminalOutput(
            "t1",
            "ab",
            18,
            [
              { fromCursor: 11, columns: 80 },
              { fromCursor: 15, columns: 120 },
            ],
            commit("e1", "s2", 21),
          );
          dbAppendThreadTerminalOutput("t1", "NEW", 3, undefined, commit("e2", "s9", 3));
          dbAppendThreadTerminalOutput("t2", "to-clear", 8);
          dbClearThreadTerminalScrollback("t2");
        } finally {
          closeDatabase();
        }
        normalizeLedger(dbPath);
      },
      applyCandidate: (_dir, dbPath) => {
        const withAt = (c: ReturnType<typeof commit>) => ({
          ...c,
          committedAt: "2026-01-01T00:00:00.000Z",
        });
        runRustWriterBatchSync(dbPath, [
          {
            op: "append_thread_terminal_output",
            params: {
              threadId: "t1",
              data: "hello",
              outputLength: 5,
              streamCommit: withAt(commit("e1", "s1", 5)),
            },
          },
          {
            op: "append_thread_terminal_output",
            params: {
              threadId: "t1",
              data: " world",
              outputLength: 11,
              streamCommit: withAt(commit("e1", "s1", 11)),
            },
          },
          {
            op: "append_thread_terminal_output",
            params: {
              threadId: "t1",
              data: "β日本語",
              outputLength: 15,
              streamCommit: withAt(commit("e1", "s2", 18)),
            },
          },
          {
            op: "mark_thread_terminal_generation",
            params: { threadId: "t1", boundary: { fromCursor: 5, generation: "gen-2" } },
          },
          {
            op: "append_thread_terminal_output",
            params: {
              threadId: "t1",
              data: "!",
              outputLength: 16,
              streamCommit: withAt(commit("e1", "s2", 19)),
            },
          },
          {
            op: "append_thread_terminal_output",
            params: {
              threadId: "t1",
              data: "ab",
              outputLength: 18,
              columnChanges: [
                { fromCursor: 11, columns: 80 },
                { fromCursor: 15, columns: 120 },
              ],
              streamCommit: withAt(commit("e1", "s2", 21)),
            },
          },
          {
            op: "append_thread_terminal_output",
            params: {
              threadId: "t1",
              data: "NEW",
              outputLength: 3,
              streamCommit: withAt(commit("e2", "s9", 3)),
            },
          },
          {
            op: "append_thread_terminal_output",
            params: { threadId: "t2", data: "to-clear", outputLength: 8 },
          },
          { op: "clear_thread_terminal_scrollback", params: { threadId: "t2" } },
        ] as RustWriterBatchOperation[]);
        normalizeLedger(dbPath);
      },
    });
    expect(result.mismatches).toEqual([]);
    expect(result.ok).toBe(true);

    // The same appends replayed through the async --serve client project
    // identically through compareShadowSnapshot.
    const liveDir = makeTempDir("poracode-slice5c-scroll-live-");
    const liveDbPath = join(liveDir, "state.sqlite");
    initDatabase(liveDbPath);
    try {
      getSqlite().exec(`
        INSERT INTO projects (id, name, location_kind, location_path, created_at)
          VALUES ('p1', 'P1', 'posix', '/tmp/scroll-live', '${TS_SEED}');
        INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at)
          VALUES ('t1', 'p1', 'T1', 'claude', '{"model":"seed"}', 'inactive', 'none', '${TS_SEED}', '${TS_SEED}');
      `);
    } finally {
      closeDatabase();
    }
    const client = new RustHostDbWriterClient(liveDbPath);
    try {
      expect(await client.exec("ping")).toEqual({ pong: true });
      await client.exec("append_thread_terminal_output", {
        threadId: "t1",
        data: "hello",
        outputLength: 5,
        streamCommit: { ...commit("e1", "s1", 5), committedAt: "2026-01-01T00:00:00.000Z" },
      });
      await client.exec("append_thread_terminal_output", {
        threadId: "t1",
        data: " world",
        outputLength: 11,
        streamCommit: { ...commit("e1", "s1", 11), committedAt: "2026-01-01T00:00:00.000Z" },
      });
    } finally {
      await client.shutdown();
    }
    expect(readdirSync(liveDir).filter((name) => /-wal|-shm|-journal/.test(name))).toEqual([]);
    const liveDb = new Database(liveDbPath);
    try {
      const snapshotDir = join(liveDir, "snapshot");
      await exportShadowSnapshot({
        database: liveDb,
        destination: snapshotDir,
        sourceKind: "live",
        createdAt: "2026-12-09T00:00:00.000Z",
        ownerGeneration: "slice5c-scroll",
        ownerPhase: "active",
      });
      const comparison = compareShadowSnapshot(snapshotDir);
      expect(comparison.mismatches).toEqual([]);
      expect(comparison.ok).toBe(true);
      if (comparison.oracle.kind !== "projection") throw new Error("expected projection");
      const canonical = comparison.oracle.bytes.toString("utf8");
      expect(canonical).toContain("committed_high_water_byte=INT:11");
      expect(canonical).toContain("commit_seq=INT:2");
    } finally {
      liveDb.close();
    }
  });

  it("serves async NDJSON requests and shuts down with zero sidecars", async () => {
    const dir = makeTempDir("poracode-slice5c-serve-");
    const dbPath = join(dir, "state.sqlite");
    writeFileSync(dbPath, Buffer.alloc(0));
    // Server startup performs the same bootstrap as --migrate.
    const client = new RustHostDbWriterClient(dbPath);
    try {
      expect(await client.exec("ping")).toEqual({ pong: true });
      await client.exec("set_state", { key: "async-key", value: "async-value" });
      await client.exec("migrate", {});
    } finally {
      await client.shutdown();
    }
    expect(readdirSync(dir).filter((name) => /-wal|-shm|-journal/.test(name))).toEqual([]);
    const db = new Database(dbPath);
    try {
      expect(db.prepare("SELECT value FROM app_state WHERE key = 'schema_version'").get()).toEqual({
        value: "84",
      });
      expect(db.prepare("SELECT value FROM app_state WHERE key = 'async-key'").get()).toEqual({
        value: "async-value",
      });
    } finally {
      db.close();
    }
    // BASE_SCHEMA_DDL is referenced so a future edit to the seed strategy
    // keeps the schema-1 bootstrap honest.
    expect(BASE_SCHEMA_DDL).toContain("CREATE TABLE IF NOT EXISTS projects");
  });
});
