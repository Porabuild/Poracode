import type Database from "@/shared/sqliteCompat";
import type { NativeRuntimeEpoch } from "./nativeRuntimeEpoch";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  WRITER_HANDOFF_JOURNAL_FILE,
  assertWriterHandoffAllowsSourceOpen,
} from "./writerHandoffJournal";

export interface ManagedProfileConnection {
  readonly name: string;
  readonly readonly: true;
  readonly epoch: NativeRuntimeEpoch;
  open: boolean;
  readSchemaVersion(): Promise<unknown>;
}

export type ProfileConnection = InstanceType<typeof Database> | ManagedProfileConnection;
let connection: ProfileConnection | undefined;

export function isManagedProfileConnection(
  value: ProfileConnection,
): value is ManagedProfileConnection {
  return "epoch" in value;
}

export function getProfileConnection(): ProfileConnection {
  if (!connection) throw new Error("Database not initialized");
  return connection;
}

/**
 * Monotonic counter bumped ONLY by writes the profile actually reads — the
 * durable usage_events log and identity edits. The profile
 * caches key on this, so high-frequency chat persistence (runtime snapshots/
 * turns) does NOT churn the cache during active sessions.
 */
let _profileDataGeneration = 0;
export function getProfileDataGeneration(): number {
  return _profileDataGeneration;
}
export function bumpProfileDataGeneration(): void {
  _profileDataGeneration++;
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
export function assertWriterHandoffFence(dbPath: string): void {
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

export function readStoredSchemaVersion(sqlite: InstanceType<typeof Database>): number {
  const row = sqlite.prepare("SELECT value FROM app_state WHERE key = 'schema_version'").get() as
    | { value: string }
    | undefined;
  return Number(row?.value ?? "0");
}

/** Rust holds the live SQLite connection. This identity binds caches, runtime
 * evidence and settings admission to the writer that armed this profile. */
export function attachManagedProfile(
  dbPath: string,
  epoch: NativeRuntimeEpoch,
  readSchemaVersion: () => Promise<unknown>,
): ManagedProfileConnection {
  assertWriterHandoffFence(dbPath);
  const profile: ManagedProfileConnection = {
    name: dbPath,
    epoch,
    readonly: true,
    open: true,
    readSchemaVersion,
  };
  attachProfileConnection(profile);
  return profile;
}

export function configureProfileReads(sqlite: InstanceType<typeof Database>) {
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("cache_size = -8192");
  sqlite.pragma("mmap_size = 0");
  sqlite.pragma("temp_store = FILE");
  // SQLite lower() handles ASCII only; schedule search uses the same deterministic
  // Unicode normalization for persisted text and the user's query.
  sqlite.function("schedule_search_text", { deterministic: true }, (value: unknown) =>
    typeof value === "string" ? value.normalize("NFKC").toLowerCase() : "",
  );
}
export function attachProfileConnection(sqlite: ProfileConnection) {
  connection = sqlite;
  _profileDataGeneration++;
}
export function isDatabaseInitialized(): boolean {
  return connection !== undefined;
}

/** Direct handles belong to the offline tools and reference fixtures only. */
export function getSqlite(): InstanceType<typeof Database> {
  const profile = getProfileConnection();
  if (isManagedProfileConnection(profile))
    throw new Error("Managed profiles require native database operations");
  return profile;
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
  const sqlite = connection;
  if (sqlite) {
    for (const hook of beforeCloseHooks) hook();
    // With journal_mode=WAL + synchronous=NORMAL, committed transactions live
    // in the -wal file and only become durable across an OS crash/power loss
    // after a checkpoint. Fold the WAL back into the main db on shutdown so the
    // most recent writes (threads/messages the user just made) are not at risk
    // if `close()`'s implicit checkpoint is skipped on an unclean exit.
    try {
      if (!sqlite.readonly) sqlite.pragma("wal_checkpoint(TRUNCATE)");
    } catch (error) {
      console.error("[db] wal_checkpoint on close failed:", error);
    }
    if (isManagedProfileConnection(sqlite)) sqlite.open = false;
    else sqlite.close();
  }
  connection = undefined;
  _profileDataGeneration++;
}
