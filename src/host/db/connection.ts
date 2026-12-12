import Database from "better-sqlite3";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BASE_SCHEMA_DDL } from "./baseSchema";
import { resolveBetterSqliteNativeBindingOptions } from "./nativeBinding";
import { releaseAsyncDatabaseReads } from "./asyncReads";
import {
  assertRequiredDatabaseSchema,
  assertSupportedDatabaseSchemaVersion,
  computeDatabaseRegistryDigest,
  LATEST_SCHEMA_VERSION,
  repairSafeSchemaDrift,
  runDatabaseMigrations,
} from "./migrations";
import {
  readHostDbWriterHelloFromBinary,
  runRustDatabaseMigrateSync,
  tryResolveHostDbWriterBinary,
} from "./rustWriter";
import { assertThreadWorkspaceGrantsPreflight } from "./threadWorkspaceGrantsSchema56";
import {
  assertConversationSearchReady,
  ensureConversationSearchGeneration,
  preflightConversationSearchGeneration,
} from "./conversationSearchSchema";
import { reclaimOrphanInlineImageBlobs } from "./runtimeInlineImages";
import { recoverInterruptedSessionImports } from "./sessionImportJournal";
import {
  WRITER_HANDOFF_JOURNAL_FILE,
  assertWriterHandoffAllowsSourceOpen,
} from "./writerHandoffJournal";

let _sqlite: InstanceType<typeof Database> | undefined;

/**
 * Monotonic counter bumped ONLY by writes the profile actually reads — the
 * durable usage_events log (dbAppendUsageEvents) and identity edits. The profile
 * caches key on this, so high-frequency chat persistence (runtime snapshots/
 * turns) does NOT churn the cache during active sessions.
 */
let _profileDataGeneration = 0;
let _profileUsageResetGeneration = 0;
export function getProfileDataGeneration(): number {
  return _profileDataGeneration;
}
export function getProfileUsageResetGeneration(): number {
  return _profileUsageResetGeneration;
}
export function bumpProfileDataGeneration(): void {
  _profileDataGeneration++;
}

/** How long durable usage events are retained (well beyond the 364-day heatmap). */
const USAGE_EVENTS_RETENTION_DAYS = 730;
const REMOTE_COMMAND_RECEIPTS_RETENTION_DAYS = 30;

function openDatabase(dbPath: string): InstanceType<typeof Database> {
  const options = resolveBetterSqliteNativeBindingOptions();
  return new Database(dbPath, options);
}

/**
 * Slice 5e writer-handoff fence: once the journal records that the Rust
 * target owns the writer (`completed`, or ambiguous `validated`), the
 * TypeScript source must not open the database again — two live writers
 * would corrupt it. `initReadOnlyDatabase` intentionally skips this check:
 * read-only workers may keep reading while Rust owns writes.
 *
 * Fast no-op when no `writer-handoff.json` sits beside the database (the
 * common case for every existing SQLite caller): one `existsSync` stat and
 * return, matching `assertWriterHandoffAllowsSourceOpen`'s own ENOENT path.
 * When a journal does exist, its stored `profileNamespace` is read from the
 * file so the strict journal reader's namespace check matches the owner
 * that wrote it; a foreign `dataRoot` still fails closed in that reader.
 * Production journals store the canonical profile namespace, which is also
 * `dirname(dbPath)` minus the `.host-v1` suffix — the fallback below.
 */
function assertWriterHandoffFence(dbPath: string): void {
  if (dbPath === ":memory:") return;
  const dataRoot = dirname(dbPath);
  const journalPath = join(dataRoot, WRITER_HANDOFF_JOURNAL_FILE);
  if (!existsSync(journalPath)) return;
  let profileNamespace = dataRoot.endsWith(".host-v1")
    ? dataRoot.slice(0, -".host-v1".length)
    : dataRoot;
  try {
    const parsed = JSON.parse(readFileSync(journalPath, "utf8")) as {
      profileNamespace?: unknown;
    };
    if (typeof parsed.profileNamespace === "string" && parsed.profileNamespace.length > 0) {
      profileNamespace = parsed.profileNamespace;
    }
  } catch {
    // Malformed journal: let the validating reader below refuse loudly.
  }
  assertWriterHandoffAllowsSourceOpen({ dataRoot, profileNamespace });
}

/**
 * Per-process cache of the Rust writer `--hello` schema check, keyed by
 * binary path: the handshake subprocess runs at most once per binary per
 * process, however often `initDatabase` is called.
 */
const rustWriterSchemaMatchCache = new Map<string, boolean>();

function rustWriterBinaryMatchesSchema(binaryPath: string): boolean {
  const cached = rustWriterSchemaMatchCache.get(binaryPath);
  if (cached !== undefined) return cached;
  let matches = false;
  try {
    const hello = readHostDbWriterHelloFromBinary(binaryPath);
    matches =
      hello.latestSchemaVersion === LATEST_SCHEMA_VERSION &&
      hello.registryDigest === computeDatabaseRegistryDigest();
  } catch {
    // A binary that cannot answer `--hello` is treated as not usable; the
    // TypeScript migration path below remains the fallback.
    matches = false;
  }
  rustWriterSchemaMatchCache.set(binaryPath, matches);
  return matches;
}

/**
 * Rust migration pass: when a staged/packaged
 * `poracode-hostdb-writer` binary exists and its `--hello` reports the
 * current schema version and registry digest, run its `--migrate` BEFORE
 * better-sqlite3 opens the file. The Rust migrator sets
 * `auto_vacuum = INCREMENTAL` on brand-new databases exactly like the
 * TypeScript path below, and afterwards `runDatabaseMigrations` is an
 * instant no-op because `schema_version` is already at
 * `LATEST_SCHEMA_VERSION`; the TypeScript startup maintenance/pruning
 * after the open still runs unchanged. There is no opt-out flag. Never
 * builds anything at runtime: with no binary present this is a silent no-op.
 */
const RUST_MIGRATE_STAMP_SUFFIX = ".hostdb-migrate-stamp.json";

interface RustMigrateStamp {
  readonly version: 2;
  readonly schemaVersion: number;
  readonly registryDigest: string;
  readonly binaryMtimeMs: number;
  readonly binarySize: number;
  /**
   * Main SQLite file fingerprint when the stamp was written. `user_version` is
   * always 0 here (the app schema version lives in `app_state`), so it cannot
   * distinguish a database restored from an older backup; the file itself can.
   */
  readonly databaseMtimeMs: number;
  readonly databaseSize: number;
}

function rustMigrateStampPath(dbPath: string): string {
  return `${dbPath}${RUST_MIGRATE_STAMP_SUFFIX}`;
}

function readRustMigrateStamp(dbPath: string): RustMigrateStamp | null {
  try {
    const parsed = JSON.parse(readFileSync(rustMigrateStampPath(dbPath), "utf8")) as Partial<
      Record<keyof RustMigrateStamp, unknown>
    >;
    if (
      parsed.version !== 2 ||
      parsed.schemaVersion !== LATEST_SCHEMA_VERSION ||
      parsed.registryDigest !== computeDatabaseRegistryDigest() ||
      typeof parsed.binaryMtimeMs !== "number" ||
      typeof parsed.binarySize !== "number" ||
      typeof parsed.databaseMtimeMs !== "number" ||
      typeof parsed.databaseSize !== "number"
    )
      return null;
    return parsed as unknown as RustMigrateStamp;
  } catch {
    return null;
  }
}

/**
 * P3: a matching stamp means this database already reached the target schema
 * with the same writer binary and has not changed since, so the startup
 * `spawnSync --hello`/`--migrate` handshake can be skipped entirely. The stamp
 * is a cache, never authority: a missing, unreadable, or database-changed file
 * simply runs the handshake again.
 */
function rustMigrateStampMatches(dbPath: string, binaryPath: string): boolean {
  const stamp = readRustMigrateStamp(dbPath);
  if (!stamp) return false;
  let binaryMtimeMs: number;
  let binarySize: number;
  let databaseMtimeMs: number;
  let databaseSize: number;
  try {
    const binary = statSync(binaryPath);
    binaryMtimeMs = binary.mtimeMs;
    binarySize = binary.size;
    const database = statSync(dbPath);
    databaseMtimeMs = database.mtimeMs;
    databaseSize = database.size;
  } catch {
    return false;
  }
  return (
    stamp.binaryMtimeMs === binaryMtimeMs &&
    stamp.binarySize === binarySize &&
    stamp.databaseMtimeMs === databaseMtimeMs &&
    stamp.databaseSize === databaseSize
  );
}

function writeRustMigrateStamp(dbPath: string, binaryPath: string): void {
  try {
    const binary = statSync(binaryPath);
    const database = statSync(dbPath);
    const stamp: RustMigrateStamp = {
      version: 2,
      schemaVersion: LATEST_SCHEMA_VERSION,
      registryDigest: computeDatabaseRegistryDigest(),
      binaryMtimeMs: binary.mtimeMs,
      binarySize: binary.size,
      databaseMtimeMs: database.mtimeMs,
      databaseSize: database.size,
    };
    writeFileSync(rustMigrateStampPath(dbPath), JSON.stringify(stamp), "utf8");
  } catch (error) {
    // A missing stamp only costs one extra migration next launch.
    console.warn("[db] could not write the Rust migration stamp:", error);
  }
}

function runRustDatabaseMigrateIfAvailable(dbPath: string): void {
  const binary = tryResolveHostDbWriterBinary();
  if (!binary) return;
  // Check the stamp before the `--hello` handshake so a warm boot skips both
  // subprocesses, not only the migration one.
  if (rustMigrateStampMatches(dbPath, binary)) return;
  if (!rustWriterBinaryMatchesSchema(binary)) return;
  console.log(`[db] running Rust database migration via ${binary}`);
  runRustDatabaseMigrateSync(binary, dbPath);
  writeRustMigrateStamp(dbPath, binary);
}

function readStoredSchemaVersion(sqlite: InstanceType<typeof Database>): number {
  const row = sqlite.prepare("SELECT value FROM app_state WHERE key = 'schema_version'").get() as
    | { value: string }
    | undefined;
  return Number(row?.value ?? "0");
}

/** Workers validate the existing schema; they never migrate, prune, or arm it. */
export function initReadOnlyDatabase(dbPath: string): void {
  const sqlite = new Database(dbPath, {
    ...resolveBetterSqliteNativeBindingOptions(),
    readonly: true,
    fileMustExist: true,
  });
  try {
    preflightConversationSearchGeneration(sqlite);
    sqlite.pragma("query_only = ON");
    sqlite.pragma("busy_timeout = 250");
    sqlite.pragma("cache_size = -4096");
    sqlite.pragma("mmap_size = 0");
    sqlite.pragma("temp_store = FILE");
    assertRequiredDatabaseSchema(sqlite);
    assertSupportedDatabaseSchemaVersion(readStoredSchemaVersion(sqlite));
    assertConversationSearchReady(sqlite);
    _sqlite = sqlite;
    _profileDataGeneration++;
    _profileUsageResetGeneration++;
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

export function initDatabase(
  dbPath: string,
  options: { schemaMode?: "migrate" | "validate" } = {},
) {
  console.log(`[db] opening ${dbPath}`);
  // The writer-handoff fence runs first: once the Rust target owns the
  // writer, this process must not touch the database file at all — not
  // even through the Rust migrator.
  assertWriterHandoffFence(dbPath);
  if (options.schemaMode !== "validate" && dbPath !== ":memory:") {
    runRustDatabaseMigrateIfAvailable(dbPath);
  }
  const sqlite = openDatabase(dbPath);
  if (
    options.schemaMode !== "validate" &&
    Number(sqlite.pragma("page_count", { simple: true }) ?? 0) === 0
  ) {
    // Enable incremental auto-vacuum on brand-new databases before page 1 or WAL
    // headers are written so purged transcripts and image blobs return disk space.
    sqlite.pragma("auto_vacuum = INCREMENTAL");
  }
  try {
    preflightConversationSearchGeneration(sqlite);
    if (options.schemaMode === "validate") {
      assertRequiredDatabaseSchema(sqlite);
      assertSupportedDatabaseSchemaVersion(readStoredSchemaVersion(sqlite));
      assertConversationSearchReady(sqlite);
    }
  } catch (error) {
    sqlite.close();
    throw error;
  }
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("journal_size_limit = 33554432");
  sqlite.pragma("synchronous = NORMAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");
  sqlite.pragma("cache_size = -8192");
  sqlite.pragma("mmap_size = 0");
  sqlite.pragma("temp_store = FILE");
  // SQLite lower() handles ASCII only; schedule search uses the same deterministic
  // Unicode normalization for persisted text and the user's query.
  sqlite.function("schedule_search_text", { deterministic: true }, (value: unknown) =>
    typeof value === "string" ? value.normalize("NFKC").toLowerCase() : "",
  );

  // Read-then-write transactions use BEGIN IMMEDIATE to reserve SQLite's
  // single writer before taking a snapshot.

  const previousSqlite = _sqlite;
  _sqlite = sqlite;
  _profileDataGeneration++;
  _profileUsageResetGeneration++;

  if (options.schemaMode === "validate") {
    console.log("[db] validated");
    return sqlite;
  }

  // Create tables if they don't exist.
  sqlite.exec(BASE_SCHEMA_DDL);

  const storedVersion = readStoredSchemaVersion(sqlite);

  // Admit workspace custody read-only before any pending migration commits a
  // forward-only schema_version: a refused database must keep its stored
  // version so an older build can still open it.
  assertSupportedDatabaseSchemaVersion(storedVersion);
  assertThreadWorkspaceGrantsPreflight(sqlite);
  runDatabaseMigrations(sqlite, storedVersion);
  repairSafeSchemaDrift(sqlite);
  assertRequiredDatabaseSchema(sqlite);
  try {
    ensureConversationSearchGeneration(sqlite);
    recoverInterruptedSessionImports(sqlite);
  } catch (error) {
    sqlite.close();
    _sqlite = previousSqlite;
    throw error;
  }

  // These secondary indexes speed up startup maintenance. They are optional
  // for readers and older owners, so the stored schema version stays valid.
  try {
    sqlite.transaction(() => {
      sqlite.exec(`
        CREATE INDEX IF NOT EXISTS idx_usage_events_ts ON usage_events (ts);
        CREATE INDEX IF NOT EXISTS idx_runtime_items_tool_calls
          ON thread_runtime_items (thread_id) WHERE type = 'tool_call';
        -- Walk hashes without scanning the image bytes in the WITHOUT ROWID table.
        CREATE INDEX IF NOT EXISTS idx_runtime_inline_image_blob_hash
          ON runtime_inline_image_blobs (blob_hash);
      `);
    })();
  } catch (error) {
    console.warn("[db] could not build startup maintenance indexes:", error);
  }

  // Bound the durable usage log: drop events older than the retention window so
  // a long-lived install can't accumulate unboundedly (aggregation reads scan
  // this table). Runs once per startup; cheap on a bounded table. Migration and
  // schema validation above guarantee this table exists, so SQLite failures here
  // must remain observable instead of being mistaken for legacy schema drift.
  const cutoff = Date.now() - USAGE_EVENTS_RETENTION_DAYS * 86_400_000;
  sqlite.prepare("DELETE FROM usage_events WHERE ts < ?").run(cutoff);

  const receiptCutoff = Date.now() - REMOTE_COMMAND_RECEIPTS_RETENTION_DAYS * 86_400_000;
  sqlite.prepare("DELETE FROM remote_command_receipts WHERE updated_at < ?").run(receiptCutoff);

  // No command can still be executing across a process restart, but an
  // interrupted command may already have produced an external side effect.
  // Deleting its receipt would turn a deterministic client retry into a second
  // execution, so interrupted rows are preserved as `uncertain` (B2): a retry
  // gets a typed ambiguous outcome and is reconciled through the operation's
  // own durable journal where one exists. Refreshing `updated_at` keeps the
  // unresolved row inside the retention window for that reconciliation.
  sqlite
    .prepare(
      `UPDATE remote_command_receipts
       SET state = 'uncertain', updated_at = ?
       WHERE state = 'in_progress'`,
    )
    .run(Date.now());

  // Bound the revert journal: settled operations are replay history and age
  // out with the same retention window. `running` rows are kept regardless of
  // age — they are the only durable record of an interrupted compound revert
  // and the resume path needs their frozen plan.
  sqlite
    .prepare(
      "DELETE FROM checkpoint_revert_operations WHERE outcome != 'running' AND updated_at < ?",
    )
    .run(receiptCutoff);
  reclaimDatabaseSpace(sqlite);

  console.log("[db] initialized");
  return sqlite;
}

/** Worker-only attach of a pre-validated writable SQLite connection. */
export function attachEditableDatabaseHandle(sqlite: InstanceType<typeof Database>): void {
  _sqlite = sqlite;
  _profileDataGeneration++;
  _profileUsageResetGeneration++;
}

export interface DatabaseSpaceReclamationResult {
  readonly deletedOrphanBlobs: number;
  readonly reclaimedFreelistPages: number;
}

/**
 * Bounded space reclamation after startup pruning or thread-housekeeping purges:
 * removes unreferenced content-addressed inline image blobs, returns bounded
 * freelist pages to disk on `auto_vacuum = INCREMENTAL` databases (existing
 * non-incremental profiles keep `auto_vacuum = NONE` without a blocking full
 * `VACUUM` and reuse freed pages in-place), checkpoints idle WAL frames
 * passively (bounded by `journal_size_limit = 32 MiB`), and shrinks SQLite's
 * in-memory page cache.
 */
export function reclaimDatabaseSpace(
  sqlite: InstanceType<typeof Database>,
  options: {
    readonly maxOrphanBlobs?: number;
    readonly maxVacuumPages?: number;
  } = {},
): DatabaseSpaceReclamationResult {
  const maxOrphanBlobs = options.maxOrphanBlobs ?? 256;
  const maxVacuumPages = options.maxVacuumPages ?? 1024;
  const deletedOrphanBlobs = reclaimOrphanInlineImageBlobs(sqlite, maxOrphanBlobs);

  let reclaimedFreelistPages = 0;
  if (!sqlite.inTransaction) {
    const autoVacuum = Number(sqlite.pragma("auto_vacuum", { simple: true }) ?? 0);
    if (autoVacuum === 2 && Number.isSafeInteger(maxVacuumPages) && maxVacuumPages > 0) {
      const freelistBefore = Number(sqlite.pragma("freelist_count", { simple: true }) ?? 0);
      if (freelistBefore > 0) {
        sqlite.pragma(`incremental_vacuum(${Math.min(freelistBefore, maxVacuumPages)})`);
        const freelistAfter = Number(sqlite.pragma("freelist_count", { simple: true }) ?? 0);
        reclaimedFreelistPages = Math.max(0, freelistBefore - freelistAfter);
      }
    }
    sqlite.pragma("wal_checkpoint(PASSIVE)");
  }

  sqlite.pragma("shrink_memory");
  return { deletedOrphanBlobs, reclaimedFreelistPages };
}

export function isDatabaseInitialized(): boolean {
  return _sqlite !== undefined;
}

/** better-sqlite3 handle; every DB module issues prepared statements against it. */
export function getSqlite(): InstanceType<typeof Database> {
  if (!_sqlite) throw new Error("Database not initialized");
  return _sqlite;
}

/**
 * Hooks run while the database is still open, before it closes. Registered by
 * modules that buffer writes (see `runtimeItems.ts`) so nothing queued is lost
 * on shutdown. Registration order is preserved; a failed hook leaves the
 * database open so its buffered writes can be retried instead of discarded.
 */
const beforeCloseHooks: Array<() => void> = [];

export function registerBeforeDatabaseClose(hook: () => void): void {
  beforeCloseHooks.push(hook);
}

export function closeDatabase() {
  const sqlite = _sqlite;
  if (sqlite) {
    releaseAsyncDatabaseReads();
    for (const hook of beforeCloseHooks) hook();
    // With journal_mode=WAL + synchronous=NORMAL, committed transactions live
    // in the -wal file and only become durable across an OS crash/power loss
    // after a checkpoint. Fold the WAL back into the main db on shutdown so the
    // most recent writes (threads/messages the user just made) are not at risk
    // if `close()`'s implicit checkpoint is skipped on an unclean exit.
    try {
      sqlite.pragma("wal_checkpoint(TRUNCATE)");
    } catch (error) {
      console.error("[db] wal_checkpoint on close failed:", error);
    }
    sqlite.close();
  }
  _sqlite = undefined;
  _profileDataGeneration++;
  _profileUsageResetGeneration++;
}
