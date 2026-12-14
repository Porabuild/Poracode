import {
  dbAppendThreadCompletedTurn,
  dbReplaceThreadCompletedTurns,
  replaceThreadRuntimeSnapshotUnchecked,
} from "@/host/db/runtimeMutations.testFixtures";
import { dbMarkLiveThreadsInactive } from "@/host/db/liveThreads.testFixtures";
import { readConversationSearchBatch } from "../conversationSearchReads.testFixtures";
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
import type {
  Project,
  ProjectDraftConfig,
  PrWatch,
  RuntimeEvent,
  ScheduledTask,
  ScheduledTaskRun,
  Thread,
} from "@/shared/contracts";
import type { MemoryEntry, MemorySkillSuggestion, MemoryTombstone } from "@/shared/memory";
import { recordUsageSpentFromRuntimeEvents } from "@/host/profile/usageLedger.testFixtures";
import { closeDatabase, getSqlite, initDatabase } from "../connection";
import { dbGetThread } from "../projectsThreads.testFixtures";
import { dbSetState } from "../appState.testFixtures";
import { dbDeleteThread, dbRetargetThread, dbUpsertThread } from "../threadWrites.testFixtures";
import { dbDeleteProject, dbUpdateProject, dbUpsertProject } from "../projectWrites.testFixtures";
import {
  dbCompareAndSetProjectNotes,
  dbGetProjectNotes,
  dbSetProjectNotes,
} from "../notes.testFixtures";
import {
  dbUpdateThreadMetadata,
  dbSetThreadGroup,
  dbSetThreadsDone,
  dbTouchThreadUpdatedAt,
  dbReorderProjectRelative,
  dbReorderThreadBlockRelative,
  dbSetProjectLastDraftConfig,
  dbSetProjectWorkspace,
  dbSetThreadWorkspace,
} from "../catalogIntents.testFixtures";
import { dbArchiveDoneThreads } from "../threadHousekeeping.testFixtures";
import {
  dbAppendThreadTerminalOutput,
  dbClearThreadTerminalScrollback,
  dbMarkThreadTerminalGeneration,
} from "@/host/db/terminalScrollback.testFixtures";
import { computeDatabaseRegistryDigest } from "../migrations";
import { dbTruncateThreadRuntimeAfter } from "@/host/db/runtimeTruncation.testFixtures";
import { type PersistedCompletedTurn, type PersistedRuntimeItem } from "../runtimeItems";
import {
  applyThreadRuntimeEventsNow,
  pruneTrailingInterruptedReasoningItems,
  replaceThreadContextUsageInSqlite,
} from "../runtimeItemsWriter.testFixtures";
import {
  dbDeleteMemoryEntry,
  dbDeleteMemorySpool,
  dbDeleteMemorySuggestion,
  dbInsertMemoryCandidate,
  dbInsertMemoryDreamRun,
  dbMarkMemoryDreamUndone,
  dbSetCandidateStatus,
  dbSetMemoryMeta,
  dbSetMemoryThreadState,
  dbSpoolMemoryCapture,
  dbStartMemoryCapture,
  dbTouchMemoryEntries,
  dbUpsertMemoryEntry,
  dbUpsertMemorySuggestion,
  dbUpsertMemoryTombstone,
} from "../memoryStore.testFixtures";
import type { MemoryCandidateRow } from "../memoryReference.testFixtures";
import {
  dbDeleteSchedule,
  dbPatchScheduleRuntime,
  dbUpsertSchedule,
} from "../schedules.testFixtures";
import {
  dbDeleteScheduleRuns,
  dbInsertScheduleRun,
  dbInterruptScheduleRuns,
  dbUpdateScheduleRun,
  dbUpdateScheduleRunState,
} from "../scheduleRuns.testFixtures";
import { dbDeletePrWatch, dbPatchPrWatchRuntime, dbUpsertPrWatch } from "../prWatches.testFixtures";
import {
  dbClaimCheckpointRevertOperation,
  dbUpdateCheckpointRevertPhases,
} from "@/host/db/checkpointRevert.testFixtures";

import { ensureConversationSearchGeneration } from "../conversationSearchSchema";
import {
  dbClaimRemoteCommand,
  dbCompleteRemoteCommand,
  dbFailRemoteCommand,
  dbMarkRemoteCommandUncertain,
  dbResetRemoteCommand,
} from "../remoteCommandReceipts.testFixtures";
import { dbReadThreadWorkspaceGrantOwner } from "../workspaceGrantReads.testFixtures";
import {
  dbBeginThreadWorkspaceGrantOperation,
  dbCommitThreadWorkspaceGrants,
  dbMarkThreadWorkspaceGrantDispatched,
  dbSettleThreadWorkspaceGrantFailure,
} from "../workspaceGrantWrites.testFixtures";
import { type UsageEventInput } from "../usageEvents.testFixtures";
import { dbAppendUsageEvents } from "../usageEvents.testFixtures";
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
} from "../rustWriter";
import { databaseReadOperations } from "../databaseReadOperations.testFixtures";
import { parseCatalogReadNegotiation } from "../../remote/server/catalogPages";
import { encodeDatabaseReadFailure } from "../databaseReadErrors";
import {
  readBoundedCompletedTurnPage,
  readBoundedHistoryItems,
  readBoundedHistorySnapshotData,
} from "../../remote/server/boundedHistoryDatabaseReads.testFixtures";
import { resolveCatalogEffectiveCaps } from "../../remote/server/catalogPageBudget";
import { dbSyncAll, dbSyncChanges } from "../sync.testFixtures";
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

function nativeReadComparison(dbPath: string) {
  const ops: { op: string; params: Record<string, unknown> }[] = [];
  const expected: unknown[] = [];
  const compare = (op: string, params: Record<string, unknown>, read: () => unknown) => {
    ops.push({ op, params });
    try {
      expected.push(read());
    } catch (error) {
      expected.push({ $poracodeReadFailure: encodeDatabaseReadFailure(error) });
    }
  };

  return {
    compare,
    verify() {
      const actual = runRustWriterBatchSync(dbPath, ops);
      expect(actual).toHaveLength(expected.length);
      for (const [i, request] of ops.entries()) {
        expect({ request, result: actual[i] }).toEqual({ request, result: expected[i] });
      }
      return actual.length;
    },
  };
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
  it("native history matches the wire contract for snapshots, compact tools, live files and older pages", () => {
    const dbPath = join(makeTempDir("poracode-history-"), "state.sqlite");
    initDatabase(dbPath);
    const db = getSqlite();
    seedProjectThread(db, "history");
    const threadId = "thread-history";
    const insert = db.prepare(
      "INSERT INTO thread_runtime_items (thread_id,item_id,position,type,state,payload,streams,parent_item_id) VALUES (?,?,?,?,?,?,?,?)",
    );
    const changes = {
      changeKind: "create",
      path: "a",
      diffSummary: { added: 0, removed: 7 },
      result: { changes: [{ path: "a", kind: { type: "add" }, diff: "answer\n".repeat(500) }] },
    };
    for (const [position, type] of [
      "user_message",
      "assistant_message",
      "command_execution",
      "tool_call",
      "file_change",
      "user_message",
      "reasoning",
      "command_execution",
      "file_change",
      "assistant_message",
    ].entries()) {
      const payload =
        type === "file_change" ? changes : type === "tool_call" ? { name: "Read" } : {};
      const streams =
        type === "assistant_message"
          ? { assistant_text: "café\n🌐" }
          : type === "command_execution"
            ? { stdout: "body\n".repeat(600) }
            : {};
      insert.run(
        threadId,
        "i" + position,
        position,
        type,
        position === 8 ? "updated" : "completed",
        JSON.stringify(payload),
        JSON.stringify(streams),
        null,
      );
    }
    db.prepare(
      "INSERT INTO thread_runtime_item_payload_origins(thread_id,item_id,format_owner_key,origin_format_version) VALUES (?,?,'codex.file-change/v1',1)",
    ).run(threadId, "i4");
    const caps = resolveCatalogEffectiveCaps({});
    const ops: { op: string; params: Record<string, unknown> }[] = [];
    const expected: unknown[] = [];
    db.transaction(() => {
      for (const compactDetails of [true, false]) {
        for (const targetTimelineEntryCount of [2, 40]) {
          const input = {
            compactDetails,
            deferFileChangeBodies: true,
            deferUnsettledFileChanges: false,
            includeTerminalScrollback: false,
            completedTurnsLimit: 10,
            targetTimelineEntryCount,
            caps,
          };
          ops.push({ op: "read_bounded_snapshot", params: { threadId, input } });
          expected.push(readBoundedHistorySnapshotData(threadId, input));
        }
        for (const query of [
          { limit: 3 },
          { limit: 10, conversationOnly: true },
          { limit: 5, beforePosition: 7 },
          { limit: 10, targetTimelineEntryCount: 2 },
          { limit: 10 },
        ]) {
          for (const threadTurnActive of [true, false]) {
            const input = { threadId, ...query };
            ops.push({
              op: "read_bounded_history_items",
              params: {
                input,
                caps,
                compactDetails,
                deferFileChangeBodies: true,
                threadTurnActive,
              },
            });
            expected.push(
              readBoundedHistoryItems(
                input,
                caps,
                undefined,
                compactDetails,
                true,
                threadTurnActive,
              ),
            );
          }
        }
      }
    })();
    const actual = runRustWriterBatchSync(dbPath, ops);
    expect(actual).toHaveLength(expected.length);
    expect(actual).toEqual(expected);
  });

  it("matches native history when a tool run or a single row exceeds the conservative bound", () => {
    const dbPath = join(makeTempDir("poracode-large-history-"), "state.sqlite");
    initDatabase(dbPath);
    const db = getSqlite();
    seedProjectThread(db, "large");
    const threadId = "thread-large";
    const caps = resolveCatalogEffectiveCaps({});
    const insert = db.prepare(
      "INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload,streams) VALUES (?,?,?,?,'completed',?,'{}')",
    );
    const { compare, verify } = nativeReadComparison(dbPath);
    db.transaction(() => {
      insert.run(
        threadId,
        "large",
        0,
        "user_message",
        JSON.stringify({ text: "x".repeat(6 * 1024 * 1024) }),
      );
      const tool = JSON.stringify({ name: "Read", text: "y".repeat(380 * 1024) });
      for (let i = 1; i <= 16; i++) insert.run(threadId, "t" + i, i, "tool_call", tool);
      for (const beforePosition of [1, 17]) {
        const input = { threadId, limit: 40, beforePosition };
        compare("read_bounded_history_items", { input, caps, compactDetails: false }, () =>
          readBoundedHistoryItems(input, caps, undefined, false),
        );
      }
    })();
    expect(verify()).toBe(2);
  });

  it("matches native image history with authorized paths, missing refs and read tools", () => {
    const dbPath = join(makeTempDir("poracode-history-images-"), "state.sqlite");
    initDatabase(dbPath);
    const db = getSqlite();
    seedProjectThread(db, "images");
    const threadId = "thread-images";
    const hash = "a".repeat(64);
    const stub = {
      $poracodeInlineImageBlob: 1,
      hash,
      mime: "image/png",
      bytes: 9201,
      width: 21,
      height: 17,
      oriented: 1,
    };
    const inline = "data:image/png;base64," + "A".repeat(8400);
    const insert = db.prepare(
      "INSERT INTO thread_runtime_items (thread_id,item_id,position,type,state,payload,streams) VALUES (?,?,?,'tool_call','completed',?,'{}')",
    );
    for (const [position, payload] of [
      { name: "Read", images: [stub] },
      { name: "View", result: { images: [stub] } },
      { name: "Create", result: { content: [{ data: inline }] } },
      { name: "Read", args: { path: "/tmp/.poracode/attachments/abc.png" }, images: [inline] },
      { name: "Read", status: "error", images: [inline] },
      { name: "Read", result: { text: "not an image" } },
    ].entries())
      insert.run(threadId, "i" + position, position, JSON.stringify(payload));
    db.prepare(
      "INSERT INTO runtime_inline_image_blobs (blob_hash,encoding,header,mime,raw_bytes,inline_utf8_bytes,width,height) VALUES (?,'raw_base64','','image/png',X'00',9201,21,17)",
    ).run(hash);
    db.prepare(
      "INSERT INTO thread_runtime_item_image_refs(thread_id,item_id,path_json,blob_hash) VALUES (?,'i0',?,?)",
    ).run(threadId, JSON.stringify(["images", 0]), hash);
    const { compare, verify } = nativeReadComparison(dbPath);
    const caps = resolveCatalogEffectiveCaps({});
    db.transaction(() => {
      for (const targetTimelineEntryCount of [1, 2, 40]) {
        const input = {
          compactDetails: true,
          includeTerminalScrollback: false,
          completedTurnsLimit: 10,
          targetTimelineEntryCount,
          caps,
        };
        compare("read_bounded_snapshot", { threadId, input }, () =>
          readBoundedHistorySnapshotData(threadId, input),
        );
        const page = { threadId, limit: 20, targetTimelineEntryCount };
        compare("read_bounded_history_items", { input: page, caps, compactDetails: true }, () =>
          readBoundedHistoryItems(page, caps, undefined, true),
        );
      }
    })();
    expect(verify()).toBe(6);
  });

  it("matches native cursors and typed refusals for empty, missing and oversized history", () => {
    const dbPath = join(makeTempDir("poracode-history-caps-"), "state.sqlite");
    initDatabase(dbPath);
    const db = getSqlite();
    seedProjectThread(db, "caps");
    dbReplaceThreadCompletedTurns(
      "thread-caps",
      [1, 2, 3].map((i) => ({
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: "2026-01-02T00:00:00.000Z",
        anchorItemId: "item-" + i,
      })),
    );
    db.prepare(
      "INSERT INTO thread_runtime_items (thread_id,item_id,position,type,state,payload) VALUES ('thread-caps','item-1',1,'user_message','completed',?)",
    ).run(JSON.stringify({ text: "Hello 🌎" }));
    const normal = resolveCatalogEffectiveCaps({});
    const { compare, verify } = nativeReadComparison(dbPath);
    db.transaction(() => {
      for (const threadId of ["thread-caps", "missing"]) {
        for (const caps of [
          normal,
          { ...normal, maxWireBytes: 1 },
          { ...normal, maxDecodeBytes: 1 },
        ]) {
          for (const cursorIdx of [undefined, 0, 2]) {
            const input = {
              threadId,
              caps,
              limit: 2,
              ...(cursorIdx === undefined ? {} : { cursorIdx }),
            };
            compare("read_completed_turn_page", { input }, () =>
              readBoundedCompletedTurnPage(input),
            );
            const page = {
              threadId,
              limit: 2,
              ...(cursorIdx === undefined ? {} : { beforePosition: cursorIdx }),
            };
            compare(
              "read_bounded_history_items",
              { input: page, caps, compactDetails: false },
              () => readBoundedHistoryItems(page, caps, undefined, false),
            );
          }
          const snapshot = {
            compactDetails: false,
            includeTerminalScrollback: false,
            completedTurnsLimit: 2,
            targetTimelineEntryCount: 40,
            caps,
          };
          compare("read_bounded_snapshot", { threadId, input: snapshot }, () =>
            readBoundedHistorySnapshotData(threadId, snapshot),
          );
        }
      }
    })();
    expect(verify()).toBe(42);
  });

  it("matches native catalog cursors, prefix trimming, shell hashes and size errors", () => {
    const dbPath = join(makeTempDir("poracode-catalog-"), "state.sqlite");
    initDatabase(dbPath);
    const db = getSqlite();
    for (const suffix of ["a", "b", "c", "d"]) seedProjectThread(db, suffix);
    const { compare, verify } = nativeReadComparison(dbPath);
    const projection = { seq: 9, snapshotEpoch: "sample", gitSummaries: {} };
    const base = parseCatalogReadNegotiation(
      new URL("http://host/api/threads?reads=bounded-v1"),
      "thread-list",
    );
    db.transaction(() => {
      for (const caps of [
        base.caps,
        ...[1, 220, 680, 1250, 2050].map((maxWireBytes) => ({ ...base.caps, maxWireBytes })),
        { ...base.caps, maxDecodeBytes: 1700 },
      ]) {
        const negotiation = { ...base, caps, summaries: true };
        compare("read_catalog_thread_page", { projection, negotiation }, () =>
          databaseReadOperations.catalogThreadPage(projection, negotiation, undefined),
        );
        compare("read_catalog_project_page", { negotiation }, () =>
          databaseReadOperations.catalogProjectPage(negotiation, undefined),
        );
        compare("read_catalog_shell", { projection, negotiation }, () =>
          databaseReadOperations.catalogShell(projection, negotiation),
        );
      }
      for (const mode of ["inventory", "page"] as const) {
        const negotiation = { ...base, mode, limit: 2 };
        for (const cursor of [undefined, "invalid"]) {
          compare("read_catalog_thread_page", { projection, negotiation, cursor }, () =>
            databaseReadOperations.catalogThreadPage(projection, negotiation, cursor),
          );
          compare("read_catalog_project_page", { negotiation, cursor }, () =>
            databaseReadOperations.catalogProjectPage(negotiation, cursor),
          );
          const phase1Query = { mode, limit: 2, ...(cursor ? { cursor } : {}) };
          compare("read_catalog_project_phase1", { query: phase1Query }, () =>
            databaseReadOperations.catalogProjectPhase1(phase1Query),
          );
        }
      }
      compare(
        "read_catalog_project_summaries",
        { ids: ["project-c", "missing", "project-a", "project-c"] },
        () =>
          databaseReadOperations.catalogProjectSummaries([
            "project-c",
            "missing",
            "project-a",
            "project-c",
          ]),
      );
      compare("read_catalog_project_summaries", { ids: [] }, () =>
        databaseReadOperations.catalogProjectSummaries([]),
      );
    })();
    expect(verify()).toBe(35);
  });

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
      // Former schema-6 probe: the byte before `]` is a multi-byte scalar, so
      // the suffix matcher must reject it without splitting a UTF-8 boundary.
      db.prepare(
        "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at) VALUES ('t-utf8', 'project-v7', 'E', 'claude', ?, 'inactive', 'none', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      ).run('{"model":"foo[1μ]"}');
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
        UPDATE runtime_persistence_epoch SET epoch=1, armed=1 WHERE id=1;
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

  it("mirrors renderer snapshots and incremental saves with identical logical rows", () => {
    const project: Project = {
      id: "p",
      name: "Project",
      location: { kind: "posix", path: "/tmp/mirror" },
      createdAt: TS_SEED,
    };
    const thread: Thread = {
      id: "t",
      projectId: "p",
      title: "Original",
      agentKind: "claude",
      config: { model: "original" },
      status: "inactive",
      attention: "none",
      canResumeWithConfig: true,
      archived: false,
      done: false,
      starred: false,
      presentationMode: "gui",
      createdAt: TS_SEED,
      updatedAt: TS_SEED,
    };
    const initial = {
      projects: [project],
      threads: [thread, { ...thread, id: "removed" }],
      viewJson: '{"kind":"home"}',
    };
    const change = {
      projects: [{ project: { ...project, name: "Renamed" }, sortOrder: 1 }],
      threads: [
        { thread: { ...thread, title: "Updated", config: { model: "stale" } }, sortOrder: 1 },
      ],
      deletedProjectIds: [],
      deletedThreadIds: ["removed"],
      projectOrder: ["p"],
      threadOrder: ["t"],
      viewJson: '{"kind":"draft","projectId":"p"}',
    };
    const result = runDualWriteParity(createLatestSeedDir(), {
      applyOracle: (_dir, dbPath) => {
        initDatabase(dbPath);
        try {
          dbSyncAll(initial.projects, initial.threads, initial.viewJson);
          dbSyncChanges(change);
        } finally {
          closeDatabase();
        }
        normalizeMintedColumns(dbPath);
      },
      applyCandidate: (_dir, dbPath) => {
        runRustWriterBatchSync(dbPath, [
          { op: "sync_all", params: initial },
          { op: "sync_changes", params: { ...change } },
        ]);
        normalizeMintedColumns(dbPath);
      },
    });
    expect(result.mismatches).toEqual([]);
    expect(result.ok).toBe(true);
  });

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
    let beforeRetarget: Thread | null = null;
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
          beforeRetarget = dbGetThread("t4");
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
            op: "patch_project",
            params: {
              id: "p1",
              createdAt: TS_SEED,
              changes: {
                name: { before: "P1", after: "P1 renamed" },
                icon: { before: null, after: "lucide:star" },
              },
            },
          },
          { op: "upsert_thread", params: { thread: t1Updated, sortOrder: 0 } },
          ...[
            { kind: "rename", title: "T3 starred" },
            { kind: "set-done", done: true },
            { kind: "set-starred", starred: true },
            { kind: "unarchive" },
          ].map((change) => ({
            op: "catalog_thread_edit",
            params: { threadId: "t3", changes: [change], now: "2026-02-03T00:00:00.000Z" },
          })),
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
            op: "catalog_intent_v2",
            params: { kind: "project-workspace", projectId: "p2", workspaceId: "ws-1" },
          },
          {
            op: "catalog_intent_v2",
            params: { kind: "thread-workspace", threadId: "t3", workspaceId: "ws-1" },
          },
          {
            op: "catalog_intent_v2",
            params: { kind: "project-draft", projectId: "p1", lastDraftConfig: draft },
          },
          {
            op: "catalog_intent_v2",
            params: {
              kind: "reorder-project",
              projectId: "p3",
              targetProjectId: "p1",
              placement: "before",
            },
          },
          {
            op: "catalog_intent_v2",
            params: {
              kind: "reorder-threads",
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
              currentEpoch: 1,
              revision: "xh1:" + createHash("sha256").digest("hex"),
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
            op: "catalog_save_thread",
            params: { kind: "retarget", expected: beforeRetarget, thread: t4Retargeted },
          },
          { op: "delete_thread", params: { threadId: "t3" } },
          { op: "delete_project", params: { projectId: "pdel" } },
          {
            op: "clear_thread_terminal_scrollback_v2",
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
            op: "append_thread_terminal_output_v2",
            params: {
              threadId: "t1",
              data: "hello",
              outputLength: 5,
              streamCommit: withAt(commit("e1", "s1", 5)),
            },
          },
          {
            op: "append_thread_terminal_output_v2",
            params: {
              threadId: "t1",
              data: " world",
              outputLength: 11,
              streamCommit: withAt(commit("e1", "s1", 11)),
            },
          },
          {
            op: "append_thread_terminal_output_v2",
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
            op: "append_thread_terminal_output_v2",
            params: {
              threadId: "t1",
              data: "!",
              outputLength: 16,
              streamCommit: withAt(commit("e1", "s2", 19)),
            },
          },
          {
            op: "append_thread_terminal_output_v2",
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
            op: "append_thread_terminal_output_v2",
            params: {
              threadId: "t1",
              data: "NEW",
              outputLength: 3,
              streamCommit: withAt(commit("e2", "s9", 3)),
            },
          },
          {
            op: "append_thread_terminal_output_v2",
            params: { threadId: "t2", data: "to-clear", outputLength: 8 },
          },
          { op: "clear_thread_terminal_scrollback_v2", params: { threadId: "t2" } },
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
      await client.exec("append_thread_terminal_output_v2", {
        threadId: "t1",
        data: "hello",
        outputLength: 5,
        streamCommit: { ...commit("e1", "s1", 5), committedAt: "2026-01-01T00:00:00.000Z" },
      });
      await client.exec("append_thread_terminal_output_v2", {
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

  // ── Cluster 2: runtime items ─────────────────────────────────────

  it("matches on the Cluster 2 runtime-item write sequence", () => {
    const seedDir = createLatestSeedDir((db) => {
      seedProjectThread(db, "c2");
    });
    const items: PersistedRuntimeItem[] = [
      {
        id: "i1",
        type: "user_message",
        state: "completed",
        payload: { content: [{ kind: "text", text: "hi" }] },
        streams: {},
      },
      {
        id: "i2",
        type: "assistant_message",
        state: "completed",
        payload: { content: [{ kind: "text", text: "hello" }] },
        streams: { assistant_text: "hello world" },
      },
      {
        id: "i3",
        type: "reasoning",
        state: "completed",
        streams: { reasoning_text: "thinking" },
      },
    ];
    const turn1: PersistedCompletedTurn = {
      startedAt: "2026-01-01T00:00:00.000Z",
      endedAt: "2026-01-02T00:00:00.000Z",
      anchorItemId: "i2",
    };
    const turn2: PersistedCompletedTurn = {
      startedAt: "2026-01-03T00:00:00.000Z",
      endedAt: "2026-01-04T00:00:00.000Z",
      anchorItemId: "i3",
    };

    const result = runDualWriteParity(seedDir, {
      applyOracle: (_dir, dbPath) => {
        initDatabase(dbPath);
        try {
          replaceThreadRuntimeSnapshotUnchecked("thread-c2", items, [], undefined);
          dbAppendThreadCompletedTurn("thread-c2", turn1);
          dbAppendThreadCompletedTurn("thread-c2", turn1);
          dbAppendThreadCompletedTurn("thread-c2", turn2);
          dbReplaceThreadCompletedTurns("thread-c2", [turn1]);
          const sqlite = getSqlite();
          replaceThreadContextUsageInSqlite(sqlite, "thread-c2", { usedTokens: 42 });
          pruneTrailingInterruptedReasoningItems(sqlite, "thread-c2");
          const truncated = dbTruncateThreadRuntimeAfter("thread-c2", "i1");
          expect(truncated.truncated).toBe(true);
          expect(truncated.removedCompletedTurnAnchors).toEqual(["i2"]);
          replaceThreadContextUsageInSqlite(sqlite, "thread-c2", null);
          // The production clear is the async mutation-gate wrapper around
          // exactly this delete plus durable-gap clearing (no gap rows here).
          sqlite.prepare("DELETE FROM thread_runtime_items WHERE thread_id = ?").run("thread-c2");
          sqlite.prepare("DELETE FROM thread_runtime_gaps WHERE thread_id = ?").run("thread-c2");
          sqlite
            .prepare("DELETE FROM thread_runtime_epoch_touches WHERE thread_id = ?")
            .run("thread-c2");
          sqlite.pragma("wal_checkpoint(TRUNCATE)");
        } finally {
          closeDatabase();
        }
        normalizeMintedColumns(dbPath);
      },
      applyCandidate: (_dir, dbPath) => {
        runRustWriterBatchSync(dbPath, [
          { op: "replace_thread_runtime_items", params: { threadId: "thread-c2", items } },
          { op: "append_thread_completed_turn", params: { threadId: "thread-c2", turn: turn1 } },
          { op: "append_thread_completed_turn", params: { threadId: "thread-c2", turn: turn1 } },
          { op: "append_thread_completed_turn", params: { threadId: "thread-c2", turn: turn2 } },
          {
            op: "replace_thread_completed_turns",
            params: { threadId: "thread-c2", turns: [turn1] },
          },
          {
            op: "replace_thread_context_usage",
            params: { threadId: "thread-c2", usage: { usedTokens: 42 } },
          },
          {
            op: "prune_trailing_interrupted_reasoning_items",
            params: { threadId: "thread-c2" },
          },
          {
            op: "truncate_thread_runtime_after",
            params: { threadId: "thread-c2", itemId: "i1" },
          },
          {
            op: "replace_thread_context_usage",
            params: { threadId: "thread-c2", usage: null },
          },
          { op: "clear_thread_runtime_items", params: { threadId: "thread-c2" } },
        ] as RustWriterBatchOperation[]);
        normalizeMintedColumns(dbPath);
      },
    });
    expect(result.mismatches).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("matches on non-ASCII runtime payloads and historical usage estimates", () => {
    const seedDir = createLatestSeedDir((db) => {
      seedProjectThread(db, "c2u");
    });
    const occurredAt = Date.parse("2026-10-16T12:00:00Z");
    const events: RuntimeEvent[] = [
      {
        type: "item.started",
        threadId: "thread-c2u",
        itemId: "unicode-1",
        itemType: "assistant_message",
        payload: {
          content: [{ kind: "text", text: "Привет, мир 👋" }],
        },
      },
      {
        type: "content.delta",
        threadId: "thread-c2u",
        itemId: "unicode-1",
        stream: "assistant_text",
        delta: "Продолжение 👋",
      },
      {
        type: "usage.spent",
        threadId: "thread-c2u",
        usage: {
          counterKind: "per-call",
          counter: 1_600_000,
          scopeId: "unicode-scope",
          epoch: 0,
          sampleId: "unicode-sample-1",
          occurredAt,
          model: "claude-sonnet-4-6",
          tokens: { input: 1_000_000, output: 100_000, cacheRead: 500_000, cacheWrite: 0 },
        },
      },
    ];

    const result = runDualWriteParity(seedDir, {
      applyOracle: (_dir, dbPath) => {
        initDatabase(dbPath);
        try {
          applyThreadRuntimeEventsNow("thread-c2u", events);
          getSqlite().pragma("wal_checkpoint(TRUNCATE)");
        } finally {
          closeDatabase();
        }
        normalizeMintedColumns(dbPath);
      },
      applyCandidate: (_dir, dbPath) => {
        runRustWriterBatchSync(dbPath, [
          {
            op: "apply_thread_runtime_events",
            params: { threadId: "thread-c2u", events },
          },
        ]);
        normalizeMintedColumns(dbPath);
      },
    });
    expect(result.mismatches).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("serializes SQLite extended error codes from both writer error paths", () => {
    const seedDir = createLatestSeedDir((db) => {
      seedProjectThread(db, "c2e");
    });
    const dbPath = join(seedDir, "state.sqlite");
    const db = new Database(dbPath);
    try {
      db.exec(`
        CREATE TRIGGER fail_runtime_insert BEFORE INSERT ON thread_runtime_items
          BEGIN SELECT RAISE(ABORT, 'forced runtime constraint'); END;
        CREATE TRIGGER fail_app_state_insert BEFORE INSERT ON app_state
          BEGIN SELECT RAISE(ABORT, 'forced app_state constraint'); END;
      `);
    } finally {
      db.close();
    }

    const results = runRustWriterBatchSync(dbPath, [
      {
        op: "apply_thread_runtime_events",
        params: {
          threadId: "thread-c2e",
          events: [
            {
              type: "item.started",
              threadId: "thread-c2e",
              itemId: "blocked-1",
              itemType: "assistant_message",
            },
          ],
        },
      },
    ]);
    const outcome = results[0] as {
      outcome?: string;
      error?: { code?: string; name?: string };
    };
    expect(outcome.outcome).toBe("failed");
    expect(outcome.error?.code).toBe("SQLITE_CONSTRAINT_TRIGGER");
    expect(outcome.error?.name).toBe("SqliteError");

    let topLevel: { code?: string } | undefined;
    try {
      runRustWriterBatchSync(dbPath, [
        { op: "set_state", params: { key: "blocked", value: "yes" } },
      ]);
    } catch (error) {
      topLevel = error as { code?: string };
    }
    expect(topLevel?.code).toBe("SQLITE_CONSTRAINT_TRIGGER");
  });

  // ── Cluster 3: memory store ──────────────────────────────────────

  it("matches on the Cluster 3 memory write sequence", () => {
    const seedDir = createLatestSeedDir((db) => {
      seedProjectThread(db, "c3");
      db.exec(`
        INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, streams)
          VALUES ('thread-c3', 'mi1', 3, 'user_message', 'completed', '{}'),
                 ('thread-c3', 'mi2', 7, 'assistant_message', 'completed', '{}');
      `);
    });
    const entryV1: MemoryEntry = {
      id: "m1",
      scope: "global",
      projectId: null,
      repoKey: "repo-1",
      category: "user",
      summary: "first",
      body: "body one",
      confidence: 0.9,
      polarity: "positive",
      quote: null,
      lockedByUser: false,
      pinned: true,
      archived: false,
      usageCount: 0,
      lastUsedAt: null,
      createdAt: TS_SEED,
      updatedAt: TS_SEED,
      source: "user",
    };
    const entryV2: MemoryEntry = {
      ...entryV1,
      summary: "second",
      repoKey: null,
      updatedAt: "2026-02-01T00:00:00.000Z",
    };
    const tombstone: MemoryTombstone = {
      id: "m-old",
      scope: "global",
      projectId: null,
      repoKey: null,
      deletedAt: "2026-01-15T00:00:00.000Z",
    };
    const candidate: MemoryCandidateRow = {
      id: "cand-1",
      threadId: "thread-c3",
      projectId: null,
      scope: "global",
      category: "feedback",
      statement: "prefers tabs",
      quote: "use tabs",
      polarity: "positive",
      confidence: 0.7,
      explicit: true,
      status: "pending",
      createdAt: TS_SEED,
    };
    const suggestion: MemorySkillSuggestion = {
      id: "sug-1",
      projectId: null,
      name: "Helper",
      description: "desc",
      body: "body",
      scope: "global",
      availability: "shared",
      why: "because",
      status: "suggested",
      createdAt: TS_SEED,
      updatedAt: TS_SEED,
    };
    const normalizeSpoolId = (dbPath: string): void => {
      const db = new Database(dbPath);
      try {
        db.prepare("UPDATE memory_capture_spool SET id = 'spool-fixed-1'").run();
        db.pragma("wal_checkpoint(TRUNCATE)");
      } finally {
        db.close();
      }
      removeSidecars(dbPath);
    };

    const result = runDualWriteParity(seedDir, {
      applyOracle: (_dir, dbPath) => {
        initDatabase(dbPath);
        try {
          const sqlite = getSqlite();
          dbUpsertMemoryEntry(entryV1);
          dbUpsertMemoryEntry(entryV2);
          dbTouchMemoryEntries(["m1"], "2026-02-10T00:00:00.000Z");
          dbUpsertMemoryTombstone(tombstone);
          dbUpsertMemoryTombstone({ ...tombstone, deletedAt: "2026-01-01T00:00:00.000Z" });
          dbDeleteMemoryEntry("m1", "2026-03-01T00:00:00.000Z", true);
          dbInsertMemoryCandidate(candidate);
          dbSetCandidateStatus("cand-1", "accepted");
          // Production spool mints a random id; normalize it after the run.
          dbSpoolMemoryCapture({
            threadId: "thread-c3",
            projectId: null,
            text: "keep me",
            createdAt: TS_SEED,
          });
          dbSpoolMemoryCapture({
            threadId: "thread-c3",
            projectId: null,
            text: "delete me",
            createdAt: "2026-01-02T00:00:00.000Z",
          });
          const spoolRows = sqlite
            .prepare("SELECT id, text FROM memory_capture_spool ORDER BY created_at ASC")
            .all() as Array<{ id: string; text: string }>;
          const deleteId = spoolRows.find((row) => row.text === "delete me")?.id;
          if (deleteId) dbDeleteMemorySpool(deleteId);
          dbStartMemoryCapture("2026-04-01T00:00:00.000Z");
          dbSetMemoryThreadState({
            threadId: "thread-c3",
            mode: "recall",
            cursor: 9,
            updatedAt: "2026-04-02T00:00:00.000Z",
          });
          dbSetMemoryThreadState({
            threadId: "thread-c3",
            cursor: 11,
            updatedAt: "2026-04-03T00:00:00.000Z",
          });
          dbSetMemoryMeta("k1", "v1");
          dbSetMemoryMeta("k1", "v2");
          dbInsertMemoryDreamRun({
            id: "dream-1",
            startedAt: TS_SEED,
            finishedAt: "2026-01-02T00:00:00.000Z",
            report: "Promoted 1",
            undo: null,
            undone: false,
          });
          dbMarkMemoryDreamUndone("dream-1");
          dbUpsertMemorySuggestion(suggestion);
          // project_id is not part of the TS conflict update; it stays NULL.
          dbUpsertMemorySuggestion({
            ...suggestion,
            projectId: "project-c3",
            status: "dismissed",
            updatedAt: "2026-02-01T00:00:00.000Z",
          });
          dbUpsertMemorySuggestion({ ...suggestion, id: "sug-2" });
          dbDeleteMemorySuggestion("sug-2");
          sqlite.pragma("wal_checkpoint(TRUNCATE)");
        } finally {
          closeDatabase();
        }
        normalizeSpoolId(dbPath);
      },
      applyCandidate: (_dir, dbPath) => {
        runRustWriterBatchSync(dbPath, [
          { op: "upsert_memory_entry", params: { entry: entryV1 } },
          { op: "upsert_memory_entry", params: { entry: entryV2 } },
          {
            op: "touch_memory_entries",
            params: { ids: ["m1"], at: "2026-02-10T00:00:00.000Z" },
          },
          { op: "upsert_memory_tombstone", params: { tombstone } },
          {
            op: "upsert_memory_tombstone",
            params: { tombstone: { ...tombstone, deletedAt: "2026-01-01T00:00:00.000Z" } },
          },
          {
            op: "delete_memory_entry",
            params: { id: "m1", deletedAt: "2026-03-01T00:00:00.000Z", recordTombstone: true },
          },
          { op: "insert_memory_candidate", params: { candidate } },
          { op: "set_memory_candidate_status", params: { id: "cand-1", status: "accepted" } },
          {
            op: "spool_memory_capture",
            params: {
              id: "spool-fixed-1",
              threadId: "thread-c3",
              projectId: null,
              text: "keep me",
              createdAt: TS_SEED,
            },
          },
          {
            op: "spool_memory_capture",
            params: {
              id: "spool-del-1",
              threadId: "thread-c3",
              projectId: null,
              text: "delete me",
              createdAt: "2026-01-02T00:00:00.000Z",
            },
          },
          { op: "delete_memory_spool", params: { id: "spool-del-1" } },
          { op: "start_memory_capture", params: { now: "2026-04-01T00:00:00.000Z" } },
          {
            op: "set_memory_thread_state",
            params: {
              threadId: "thread-c3",
              mode: "recall",
              cursor: 9,
              updatedAt: "2026-04-02T00:00:00.000Z",
            },
          },
          {
            op: "set_memory_thread_state",
            params: { threadId: "thread-c3", cursor: 11, updatedAt: "2026-04-03T00:00:00.000Z" },
          },
          { op: "set_memory_meta", params: { key: "k1", value: "v1" } },
          { op: "set_memory_meta", params: { key: "k1", value: "v2" } },
          {
            op: "insert_memory_dream_run",
            params: {
              run: {
                id: "dream-1",
                startedAt: TS_SEED,
                finishedAt: "2026-01-02T00:00:00.000Z",
                report: "Promoted 1",
                undo: null,
                undone: false,
              },
            },
          },
          { op: "mark_memory_dream_undone", params: { id: "dream-1" } },
          { op: "upsert_memory_suggestion", params: { suggestion } },
          {
            op: "upsert_memory_suggestion",
            params: {
              suggestion: {
                ...suggestion,
                projectId: "project-c3",
                status: "dismissed",
                updatedAt: "2026-02-01T00:00:00.000Z",
              },
            },
          },
          {
            op: "upsert_memory_suggestion",
            params: { suggestion: { ...suggestion, id: "sug-2" } },
          },
          { op: "delete_memory_suggestion", params: { id: "sug-2" } },
        ] as RustWriterBatchOperation[]);
      },
    });
    expect(result.mismatches).toEqual([]);
    expect(result.ok).toBe(true);
  });

  // ── Cluster 4: schedules + PR watches ────────────────────────────

  it("matches on the Cluster 4 schedule and PR-watch write sequence", () => {
    const seedDir = createLatestSeedDir((db) => {
      seedProjectThread(db, "c4");
    });
    const scheduleId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const schedule2Id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const run1Id = "11111111-1111-4111-8111-111111111111";
    const run2Id = "22222222-2222-4222-8222-222222222222";
    const run3Id = "33333333-3333-4333-8333-333333333333";
    const task: ScheduledTask = {
      id: scheduleId,
      name: "Nightly",
      prompt: "do the thing",
      agentKind: "claude",
      config: { model: "m" },
      recurrence: { kind: "hourly", minute: 5 },
      enabled: true,
      projectId: null,
      nextRunAt: null,
      lastRunAt: null,
      lastCompletedAt: null,
      lastStatus: "never",
      lastResult: null,
      lastError: null,
      createdAt: TS_SEED,
      updatedAt: TS_SEED,
    };
    const task2: ScheduledTask = { ...task, id: schedule2Id, name: "Second" };
    const runResult = {
      outcome: "findings" as const,
      summary: "found things",
      severity: "info" as const,
      unread: true,
      archivedAt: null,
      changedFiles: [] as string[],
      stopReason: null,
    };
    const run1: ScheduledTaskRun = {
      id: run1Id,
      scheduleId,
      threadId: "thread-c4",
      startedAt: "2026-02-01T00:00:00.000Z",
      completedAt: null,
      status: "running",
      summary: null,
      error: null,
      result: null,
    };
    const run2: ScheduledTaskRun = {
      ...run1,
      id: run2Id,
      startedAt: "2026-02-02T00:00:00.000Z",
      completedAt: "2026-02-02T01:00:00.000Z",
      status: "succeeded",
      summary: "ok",
      result: runResult,
    };
    const run3: ScheduledTaskRun = {
      ...run1,
      id: run3Id,
      startedAt: "2026-02-03T00:00:00.000Z",
      summary: "pending work",
    };
    const runForTask2: ScheduledTaskRun = {
      ...run1,
      id: "44444444-4444-4444-8444-444444444444",
      scheduleId: schedule2Id,
    };
    const watch: PrWatch = {
      projectId: "project-c4",
      prNumber: 7,
      headBranch: "main",
      watchEnabled: true,
      autoMerge: false,
      agentKind: "claude",
      config: { model: "m" },
      lastCommentCursor: null,
      lastReviewCommentCursor: null,
      lastReviewCursor: null,
      lastCheckKey: null,
      activeThreadId: null,
      lastError: null,
      blockedReason: null,
    };
    const watch2: PrWatch = { ...watch, prNumber: 8, headBranch: "dev" };
    const archiveAt = "2026-03-01T00:00:00.000Z";

    const result = runDualWriteParity(seedDir, {
      applyOracle: (_dir, dbPath) => {
        initDatabase(dbPath);
        try {
          dbUpsertSchedule(task);
          dbUpsertSchedule(task2);
          dbPatchScheduleRuntime(scheduleId, {
            lastRunAt: "2026-02-01T00:00:00.000Z",
            lastStatus: "succeeded",
            updatedAt: "2026-02-01T00:00:00.000Z",
          });
          dbInsertScheduleRun(run1);
          dbInsertScheduleRun(run2);
          dbInsertScheduleRun(run3);
          dbInsertScheduleRun(runForTask2);
          dbUpdateScheduleRun(run1Id, {
            status: "succeeded",
            completedAt: "2026-02-01T01:00:00.000Z",
            summary: "done",
          });
          dbUpdateScheduleRunState({ id: run2Id, unread: false }, archiveAt);
          dbUpdateScheduleRunState({ id: run2Id, archived: true }, archiveAt);
          dbInterruptScheduleRuns(scheduleId, "2026-02-04T00:00:00.000Z");
          dbDeleteScheduleRuns(schedule2Id);
          dbDeleteSchedule(schedule2Id);
          dbUpsertPrWatch(watch);
          dbUpsertPrWatch(watch2);
          dbPatchPrWatchRuntime("project-c4", 7, {
            lastCheckKey: "ck-1",
            activeThreadId: "thread-c4",
          });
          dbUpsertPrWatch({ ...watch, headBranch: "main-renamed" });
          dbDeletePrWatch("project-c4", 8);
          getSqlite().pragma("wal_checkpoint(TRUNCATE)");
        } finally {
          closeDatabase();
        }
        removeSidecars(dbPath);
      },
      applyCandidate: (_dir, dbPath) => {
        runRustWriterBatchSync(dbPath, [
          { op: "upsert_schedule", params: { task } },
          { op: "upsert_schedule", params: { task: task2 } },
          {
            op: "patch_schedule_runtime",
            params: {
              id: scheduleId,
              patch: {
                lastRunAt: "2026-02-01T00:00:00.000Z",
                lastStatus: "succeeded",
                updatedAt: "2026-02-01T00:00:00.000Z",
              },
            },
          },
          { op: "insert_schedule_run", params: { run: run1 } },
          { op: "insert_schedule_run", params: { run: run2 } },
          { op: "insert_schedule_run", params: { run: run3 } },
          { op: "insert_schedule_run", params: { run: runForTask2 } },
          {
            op: "update_schedule_run",
            params: {
              id: run1Id,
              patch: {
                status: "succeeded",
                completedAt: "2026-02-01T01:00:00.000Z",
                summary: "done",
              },
            },
          },
          {
            op: "update_schedule_run_state",
            params: { id: run2Id, unread: false, archivedAt: archiveAt },
          },
          {
            op: "update_schedule_run_state",
            params: { id: run2Id, archived: true, archivedAt: archiveAt },
          },
          {
            op: "interrupt_schedule_runs",
            params: { scheduleId, completedAt: "2026-02-04T00:00:00.000Z" },
          },
          { op: "delete_schedule_runs", params: { scheduleId: schedule2Id } },
          { op: "delete_schedule", params: { id: schedule2Id } },
          { op: "upsert_pr_watch", params: { watch } },
          { op: "upsert_pr_watch", params: { watch: watch2 } },
          {
            op: "patch_pr_watch_runtime",
            params: {
              projectId: "project-c4",
              prNumber: 7,
              patch: { lastCheckKey: "ck-1", activeThreadId: "thread-c4" },
            },
          },
          { op: "upsert_pr_watch", params: { watch: { ...watch, headBranch: "main-renamed" } } },
          { op: "delete_pr_watch", params: { projectId: "project-c4", prNumber: 8 } },
        ] as RustWriterBatchOperation[]);
      },
    });
    expect(result.mismatches).toEqual([]);
    expect(result.ok).toBe(true);
  });

  // ── Cluster 5: checkpoint/search/receipts/forks/grants ───────────

  it("matches on the Cluster 5 write sequence", () => {
    const seedDir = createLatestSeedDir((db) => {
      seedProjectThread(db, "c5");
      db.exec(`
        INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload, streams)
          VALUES ('thread-c5', 'ci1', 0, 'user_message', 'completed', '{"content":[{"kind":"text","text":"question"}]}', '{}'),
                 ('thread-c5', 'ci2', 1, 'assistant_message', 'completed', '{"content":[{"kind":"text","text":"answer"}]}', '{}'),
                 ('thread-c5', 'ci3', 2, 'assistant_message', 'completed', '{"content":[{"kind":"text","text":"more"}]}', '{}');
        INSERT INTO thread_completed_turns (thread_id, idx, started_at, ended_at, anchor_item_id)
          VALUES ('thread-c5', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', 'ci2');
      `);
    });
    const forkItems = [
      {
        id: "ci1",
        type: "user_message",
        state: "completed",
        payload: { content: [{ kind: "text", text: "question" }] },
        streams: {},
      },
    ];
    const grantCandidate = [{ kind: "posix" as const, path: "/extra" }];
    const normalizeWallClockColumns = (dbPath: string): void => {
      const db = new Database(dbPath);
      try {
        db.exec(`
          UPDATE checkpoint_revert_operations SET created_at = 1000, updated_at = 2000;
          UPDATE remote_command_receipts SET created_at = 1000, updated_at = 2000;
        `);
        db.pragma("wal_checkpoint(TRUNCATE)");
      } finally {
        db.close();
      }
      removeSidecars(dbPath);
    };
    const readGrantOwner = (dbPath: string): { owner: string; revision: number } => {
      const db = new Database(dbPath, { readonly: true, fileMustExist: true });
      try {
        const row = db
          .prepare(
            `SELECT workspace_grant_revision AS revision,
             json_array(t.id, t.created_at, t.project_id, p.created_at,
               p.location_kind, p.location_path, p.location_distro, p.location_linux_path, p.location_unc_path,
               t.worktree_path, t.agent_kind, t.agent_instance_id, t.presentation_mode,
               json_extract(t.config, '$.executionEnvironment'),
               t.workspace_owner_incarnation, t.workspace_grant_revision) AS owner
             FROM threads t JOIN projects p ON p.id = t.project_id WHERE t.id = 'thread-c5'`,
          )
          .get() as { revision: number; owner: string };
        return { owner: row.owner, revision: row.revision };
      } finally {
        db.close();
      }
    };

    const result = runDualWriteParity(seedDir, {
      applyOracle: (_dir, dbPath) => {
        initDatabase(dbPath);
        try {
          const sqlite = getSqlite();
          const claimed = dbClaimCheckpointRevertOperation({
            operationKey: "op-c5",
            threadId: "thread-c5",
            checkpointItemId: "ci1",
            projectLocationJson: null,
            configJson: null,
          });
          expect(claimed).toMatchObject({ kind: "claimed", row: { numTurns: 1 } });
          dbUpdateCheckpointRevertPhases("op-c5", {
            providerPhase: "completed",
            outcome: "completed",
          });
          const replay = dbClaimCheckpointRevertOperation({
            operationKey: "op-c5",
            threadId: "thread-c5",
            checkpointItemId: "ci1",
            projectLocationJson: null,
            configJson: null,
          });
          expect(replay.kind).toBe("replay");
          dbClaimCheckpointRevertOperation({
            operationKey: "op-c5-b",
            threadId: "thread-c5",
            checkpointItemId: "ci1",
            projectLocationJson: null,
            configJson: null,
          });
          dbUpdateCheckpointRevertPhases("op-c5-b", { filesPhase: "failed" });

          // Compare the native index to the former SQL projection on the
          // same canonical rows, including both sides of the conversation.
          ensureConversationSearchGeneration(sqlite);
          const documents = readConversationSearchBatch();
          expect(documents).toHaveLength(3);
          sqlite
            .transaction(() => {
              const current = sqlite.prepare(
                "SELECT revision FROM conversation_search_pending WHERE thread_id = ? AND item_id = ?",
              );
              const remove = sqlite.prepare(
                "DELETE FROM conversation_search_documents WHERE thread_id = ? AND item_id = ?",
              );
              const insert = sqlite.prepare(
                `INSERT INTO conversation_search_documents(id, thread_id, item_id, text)
                 SELECT rowid, thread_id, item_id, ? FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?`,
              );
              const complete = sqlite.prepare(
                "DELETE FROM conversation_search_pending WHERE thread_id = ? AND item_id = ?",
              );
              for (const document of documents) {
                const row = current.get(document.threadId, document.itemId) as
                  | { revision: number }
                  | undefined;
                if (row?.revision !== document.revision) continue;
                remove.run(document.threadId, document.itemId);
                if (document.text.trim())
                  insert.run(document.text, document.threadId, document.itemId);
                complete.run(document.threadId, document.itemId);
              }
            })
            .immediate();

          expect(
            dbClaimRemoteCommand("cmd-c5", {
              route: "/api/x",
              principalId: "p1",
              requestDigest: "d1",
            }).state,
          ).toBe("claimed");
          dbCompleteRemoteCommand("cmd-c5", { ok: true });
          expect(
            dbClaimRemoteCommand("cmd-c5", {
              route: "/api/x",
              principalId: "p1",
              requestDigest: "d1",
            }).state,
          ).toBe("completed");
          dbClaimRemoteCommand("cmd-c5-2", {
            route: "/api/x",
            principalId: "p1",
            requestDigest: "d2",
          });
          dbMarkRemoteCommandUncertain("cmd-c5-2");
          dbClaimRemoteCommand("cmd-c5-3", {
            route: "/api/x",
            principalId: "p1",
            requestDigest: "d3",
          });
          dbFailRemoteCommand("cmd-c5-3");
          dbClaimRemoteCommand("cmd-c5-4", {
            route: "/api/x",
            principalId: "p1",
            requestDigest: "d4",
          });
          dbResetRemoteCommand("cmd-c5-4");
          expect(
            dbClaimRemoteCommand("cmd-c5-4", {
              route: "/api/x",
              principalId: "p1",
              requestDigest: "d4",
            }).state,
          ).toBe("claimed");

          sqlite
            .prepare(
              "INSERT INTO thread_fork_contexts (thread_id, version, content) VALUES (?, 1, ?)",
            )
            .run("thread-c5", JSON.stringify(forkItems));
          getSqlite()
            .prepare("UPDATE thread_fork_contexts SET delivered = 1 WHERE thread_id = ?")
            .run("thread-c5");

          const firstOwner = dbReadThreadWorkspaceGrantOwner("thread-c5");
          dbBeginThreadWorkspaceGrantOperation({
            threadId: "thread-c5",
            operationToken: "grant-op-1",
            expectedRevision: firstOwner.revision,
            owner: firstOwner.owner,
            candidate: grantCandidate,
          });
          dbMarkThreadWorkspaceGrantDispatched("thread-c5", "grant-op-1");
          expect(dbCommitThreadWorkspaceGrants("thread-c5", "grant-op-1")).toBe(
            firstOwner.revision + 1,
          );
          const secondOwner = dbReadThreadWorkspaceGrantOwner("thread-c5");
          dbBeginThreadWorkspaceGrantOperation({
            threadId: "thread-c5",
            operationToken: "grant-op-2",
            expectedRevision: secondOwner.revision,
            owner: secondOwner.owner,
            candidate: [],
          });
          dbSettleThreadWorkspaceGrantFailure("thread-c5", "grant-op-2", "failed");
          sqlite.pragma("wal_checkpoint(TRUNCATE)");
        } finally {
          closeDatabase();
        }
        normalizeWallClockColumns(dbPath);
      },
      applyCandidate: (_dir, dbPath) => {
        const claimParams = {
          threadId: "thread-c5",
          checkpointItemId: "ci1",
          projectLocationJson: null,
          configJson: null,
        };
        const firstOwner = readGrantOwner(dbPath);
        runRustWriterBatchSync(dbPath, [
          {
            op: "claim_checkpoint_revert_operation",
            params: { ...claimParams, operationKey: "op-c5", now: 1000 },
          },
          {
            op: "update_checkpoint_revert_phases",
            params: {
              operationKey: "op-c5",
              update: { providerPhase: "completed", outcome: "completed" },
              now: 2000,
            },
          },
          {
            op: "claim_checkpoint_revert_operation",
            params: { ...claimParams, operationKey: "op-c5", now: 3000 },
          },
          {
            op: "claim_checkpoint_revert_operation",
            params: { ...claimParams, operationKey: "op-c5-b", now: 1000 },
          },
          {
            op: "update_checkpoint_revert_phases",
            params: { operationKey: "op-c5-b", update: { filesPhase: "failed" }, now: 2000 },
          },
          {
            op: "index_pending_conversations",
            params: {},
          },
          {
            op: "claim_remote_command",
            params: {
              commandId: "cmd-c5",
              route: "/api/x",
              principalId: "p1",
              requestDigest: "d1",
              now: 1000,
            },
          },
          {
            op: "complete_remote_command",
            params: { commandId: "cmd-c5", response: { ok: true }, now: 2000 },
          },
          {
            op: "claim_remote_command",
            params: {
              commandId: "cmd-c5",
              route: "/api/x",
              principalId: "p1",
              requestDigest: "d1",
              now: 3000,
            },
          },
          {
            op: "claim_remote_command",
            params: {
              commandId: "cmd-c5-2",
              route: "/api/x",
              principalId: "p1",
              requestDigest: "d2",
              now: 1000,
            },
          },
          {
            op: "mark_remote_command_uncertain",
            params: { commandId: "cmd-c5-2", now: 2000 },
          },
          {
            op: "claim_remote_command",
            params: {
              commandId: "cmd-c5-3",
              route: "/api/x",
              principalId: "p1",
              requestDigest: "d3",
              now: 1000,
            },
          },
          { op: "fail_remote_command", params: { commandId: "cmd-c5-3", now: 2000 } },
          {
            op: "claim_remote_command",
            params: {
              commandId: "cmd-c5-4",
              route: "/api/x",
              principalId: "p1",
              requestDigest: "d4",
              now: 1000,
            },
          },
          { op: "reset_remote_command", params: { commandId: "cmd-c5-4", now: 2000 } },
          {
            op: "claim_remote_command",
            params: {
              commandId: "cmd-c5-4",
              route: "/api/x",
              principalId: "p1",
              requestDigest: "d4",
              now: 3000,
            },
          },
          {
            op: "create_thread_fork_context",
            params: { threadId: "thread-c5", version: 1, content: forkItems },
          },
          {
            op: "acknowledge_thread_fork_initial_instructions",
            params: { threadId: "thread-c5" },
          },
          {
            op: "begin_thread_workspace_grant_operation",
            params: {
              threadId: "thread-c5",
              operationToken: "grant-op-1",
              expectedRevision: firstOwner.revision,
              owner: firstOwner.owner,
              candidate: grantCandidate,
            },
          },
          {
            op: "mark_thread_workspace_grant_dispatched",
            params: { threadId: "thread-c5", operationToken: "grant-op-1" },
          },
          {
            op: "commit_thread_workspace_grants",
            params: { threadId: "thread-c5", operationToken: "grant-op-1" },
          },
        ] as RustWriterBatchOperation[]);
        const secondOwner = readGrantOwner(dbPath);
        runRustWriterBatchSync(dbPath, [
          {
            op: "begin_thread_workspace_grant_operation",
            params: {
              threadId: "thread-c5",
              operationToken: "grant-op-2",
              expectedRevision: secondOwner.revision,
              owner: secondOwner.owner,
              candidate: [],
            },
          },
          {
            op: "settle_thread_workspace_grant_failure",
            params: { threadId: "thread-c5", operationToken: "grant-op-2", state: "failed" },
          },
        ] as RustWriterBatchOperation[]);
        normalizeWallClockColumns(dbPath);
      },
    });
    expect(result.mismatches).toEqual([]);
    expect(result.ok).toBe(true);
  });

  // ── Cluster 6: usage events + token ledger ───────────────────────

  it("matches on the Cluster 6 usage write sequence", () => {
    const seedDir = createLatestSeedDir((db) => {
      seedProjectThread(db, "c6");
      db.prepare("UPDATE threads SET config = ? WHERE id = 'thread-c6'").run(
        '{"model":"unknown-model-xyz"}',
      );
    });
    const appendEvents: UsageEventInput[] = [
      {
        ts: 1,
        kind: "turn",
        provider: "claude",
        model: "unknown-model-xyz",
        value: 1,
      },
      {
        ts: 2,
        kind: "tokens",
        provider: "claude",
        fast: true,
        value: 3,
        costDetails: {
          version: 1,
          tokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        },
      },
    ];
    const usageEvents: RuntimeEvent[] = [
      {
        type: "usage.spent",
        threadId: "thread-c6",
        usage: {
          counterKind: "cumulative",
          counter: 100,
          scopeId: "scope-c6",
          epoch: 1,
          fresh: true,
          sampleId: "cum-0",
          occurredAt: 1000,
          model: "unknown-model-xyz",
          tokens: { input: 60, output: 40, cacheRead: 0, cacheWrite: 0 },
          cost: { amount: 1.5, currency: "USD" },
        },
      },
      {
        type: "usage.spent",
        threadId: "thread-c6",
        usage: {
          counterKind: "cumulative",
          counter: 150,
          scopeId: "scope-c6",
          epoch: 1,
          sampleId: "cum-1",
          occurredAt: 2000,
          model: "unknown-model-xyz",
          tokens: { input: 90, output: 55, cacheRead: 0, cacheWrite: 0 },
          cost: { amount: 2.25, currency: "USD" },
        },
      },
      {
        type: "usage.spent",
        threadId: "thread-c6",
        usage: {
          counterKind: "cumulative",
          counter: 150,
          scopeId: "scope-c6",
          epoch: 1,
          sampleId: "cum-2",
          occurredAt: 2500,
          tokens: { input: 90, output: 55, cacheRead: 0, cacheWrite: 0 },
        },
      },
      {
        type: "usage.spent",
        threadId: "thread-c6",
        usage: {
          counterKind: "per-call",
          counter: 40,
          scopeId: "scope-c6",
          epoch: 1,
          sampleId: "call-c6-1",
          occurredAt: 3000,
          tokens: { input: 10, output: 30, cacheRead: 0, cacheWrite: 0 },
          cost: { amount: 0.25, currency: "USD" },
        },
      },
      {
        type: "usage.spent",
        threadId: "thread-c6",
        usage: {
          counterKind: "per-call",
          counter: 40,
          scopeId: "scope-c6",
          epoch: 1,
          sampleId: "call-c6-1",
          occurredAt: 3100,
          tokens: { input: 10, output: 30, cacheRead: 0, cacheWrite: 0 },
        },
      },
      {
        type: "usage.spent",
        threadId: "thread-c6",
        usage: {
          counterKind: "per-call",
          counter: 55,
          scopeId: "scope-c6",
          epoch: 1,
          sampleId: "call-c6-1",
          occurredAt: 3200,
          tokens: { input: 15, output: 40, cacheRead: 0, cacheWrite: 0 },
          cost: { amount: 0.25, currency: "USD" },
        },
      },
      {
        type: "usage.spent",
        threadId: "thread-c6",
        usage: {
          counterKind: "per-call",
          counter: 100,
          scopeId: "scope-c6-tiny",
          epoch: 1,
          sampleId: "call-c6-tiny-3e-6",
          occurredAt: 3300,
          tokens: { input: 60, output: 40, cacheRead: 0, cacheWrite: 0 },
          cost: { amount: 0.000003, currency: "USD" },
        },
      },
      {
        type: "usage.spent",
        threadId: "thread-c6",
        usage: {
          counterKind: "per-call",
          counter: 100,
          scopeId: "scope-c6-tiny",
          epoch: 1,
          sampleId: "call-c6-tiny-4e-6",
          occurredAt: 3400,
          tokens: { input: 60, output: 40, cacheRead: 0, cacheWrite: 0 },
          cost: { amount: 0.000004, currency: "USD" },
        },
      },
      {
        type: "usage.spent",
        threadId: "thread-c6",
        usage: {
          counterKind: "per-call",
          counter: 1_600_000,
          scopeId: "scope-c6-priced",
          epoch: 1,
          sampleId: "call-c6-priced",
          occurredAt: Date.parse("2026-10-16T12:00:00Z"),
          model: "claude-sonnet-4-6",
          tokens: { input: 1_000_000, output: 100_000, cacheRead: 500_000, cacheWrite: 0 },
        },
      },
    ];

    const result = runDualWriteParity(seedDir, {
      applyOracle: (_dir, dbPath) => {
        initDatabase(dbPath);
        try {
          dbAppendUsageEvents(appendEvents);
          for (const event of usageEvents) {
            recordUsageSpentFromRuntimeEvents("thread-c6", [event]);
          }
          getSqlite().pragma("wal_checkpoint(TRUNCATE)");
        } finally {
          closeDatabase();
        }
        removeSidecars(dbPath);
      },
      applyCandidate: (_dir, dbPath) => {
        runRustWriterBatchSync(dbPath, [
          { op: "append_usage_events", params: { events: appendEvents } },
          ...usageEvents.map((event) => ({
            op: "record_usage_token_sample",
            params: {
              threadId: "thread-c6",
              usage: (event as Extract<RuntimeEvent, { type: "usage.spent" }>).usage,
            },
          })),
        ] as RustWriterBatchOperation[]);
      },
    });
    expect(result.mismatches).toEqual([]);
    expect(result.ok).toBe(true);
  });
});
