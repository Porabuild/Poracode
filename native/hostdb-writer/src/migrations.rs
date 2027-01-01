//! Migration registry, digest, runner, and connection lifecycle, mirroring
//! `src/host/db/migrations.ts` (`runDatabaseMigrations`,
//! `databaseRegistryDigestText`, `computeDatabaseRegistryDigest`) and the
//! migrate-mode bootstrap in `src/host/db/connection.ts`.

#[cfg(test)]
mod contention_tests;
mod profile;
pub mod sql;
pub use profile::validate_managed_profile;
pub mod transforms;

use std::collections::HashSet;
use std::fmt::Write as _;
use std::path::Path;

use std::ffi::{c_char, c_int, c_void};
use std::ptr;

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, ffi};
use sha2::{Digest, Sha256};
use unicode_normalization::UnicodeNormalization;

use crate::base_schema::{BASE_SCHEMA_DDL, BASE_SCHEMA_DDL_SHA256};

pub const LATEST_SCHEMA_VERSION: i64 = 86;
pub const REGISTRY_FORMAT_VERSION: i64 = 1;
pub const PINNED_REGISTRY_DIGEST: &str =
    "39742151f53bff3e637e772b7a54e9704952a31702f92b02959430c5699eed1f";
const REGISTRY_MAGIC: &str = "poracode-database-registry/v1";

/// `(version, name, rollback)` in `DATABASE_MIGRATIONS` order.
pub const REGISTRY_MIGRATIONS: &[(i64, &str, &str)] = &[
    (2, "threads.done", "rollback-compatible"),
    (3, "threads.group_id", "rollback-compatible"),
    (4, "threads.group_name", "rollback-compatible"),
    (5, "projects.search_settings", "rollback-compatible"),
    (6, "threads.starred", "rollback-compatible"),
    (7, "normalize model context suffixes", "rollback-compatible"),
    (8, "thread presentation", "rollback-compatible"),
    (9, "thread runtime items", "rollback-compatible"),
    (10, "thread runtime parent item", "rollback-compatible"),
    (11, "thread turn timestamps", "rollback-compatible"),
    (12, "thread completed turns", "rollback-compatible"),
    (13, "projects.disabled", "rollback-compatible"),
    (14, "threads.done_at", "rollback-compatible"),
    (15, "thread context usage", "rollback-compatible"),
    (16, "project notes", "rollback-compatible"),
    (19, "usage events", "rollback-compatible"),
    (20, "thread status source", "rollback-compatible"),
    (21, "scheduled tasks", "rollback-compatible"),
    (22, "scheduled task runs", "rollback-compatible"),
    (23, "scheduled task project", "rollback-compatible"),
    (24, "project MCP servers", "rollback-compatible"),
    (25, "remote command receipts", "rollback-compatible"),
    (26, "thread parent", "rollback-compatible"),
    (27, "token usage ledger", "rollback-compatible"),
    (28, "pull request watches", "rollback-compatible"),
    (29, "project workspace", "rollback-compatible"),
    (30, "repair empty thread models", "rollback-compatible"),
    (31, "project worktree location", "rollback-compatible"),
    (32, "pr watch blocked reason", "rollback-compatible"),
    (33, "project GitHub account", "rollback-compatible"),
    (34, "projects.icon", "rollback-compatible"),
    (35, "threads.archived_at", "rollback-compatible"),
    (36, "runtime item stream chunks", "rollback-compatible"),
    (37, "threads.workspace_id", "rollback-compatible"),
    (38, "runtime item parent index", "rollback-compatible"),
    (39, "adopt Antigravity ACP provider", "rollback-compatible"),
    (
        40,
        "normalize Antigravity ACP model variants",
        "rollback-compatible",
    ),
    (
        41,
        "repair Antigravity persisted model variants",
        "rollback-compatible",
    ),
    (42, "main-created thread ownership", "rollback-compatible"),
    (43, "terminal scrollback", "rollback-compatible"),
    (
        44,
        "repair divergent schema 32 and 33",
        "rollback-compatible",
    ),
    (
        45,
        "checkpoint revert operations journal",
        "rollback-compatible",
    ),
    (
        46,
        "checkpoint revert provider anchor",
        "rollback-compatible",
    ),
    (
        47,
        "remote command receipt principal and request digest",
        "forward-only",
    ),
    (48, "runtime durable canonical-gap evidence", "forward-only"),
    (49, "runtime history notice acknowledgement", "forward-only"),
    (
        50,
        "deduplicate project locations and repair divergent schema 42",
        "forward-only",
    ),
    (
        51,
        "fence unconfirmed relative checkpoint rollback",
        "forward-only",
    ),
    (52, "bounded terminal scrollback chunks", "forward-only"),
    (53, "runtime growing head blocks", "forward-only"),
    (54, "runtime payload origin custody", "forward-only"),
    (55, "thread workspace grant custody", "forward-only"),
    (56, "thread workspace owner fencing", "forward-only"),
    (57, "model selection intent writer boundary", "forward-only"),
    (58, "runtime latest goal index", "rollback-compatible"),
    (
        59,
        "schedule automation policies and run inbox",
        "forward-only",
    ),
    (
        60,
        "remove unconfirmed runtime history notices",
        "forward-only",
    ),
    (
        61,
        "settle reasoning in completed runtime turns",
        "rollback-compatible",
    ),
    (
        62,
        "retain token categories and cost provenance",
        "forward-only",
    ),
    (63, "index saved conversation text", "forward-only"),
    (
        64,
        "retain independent conversation fork lineage",
        "rollback-compatible",
    ),
    (65, "pin review watch source identity", "forward-only"),
    (66, "index manual catalog ordering", "rollback-compatible"),
    (
        67,
        "record per-thread token usage by crew member",
        "rollback-compatible",
    ),
    (
        68,
        "count streamed per-call usage growth",
        "rollback-compatible",
    ),
    (69, "project branch pins", "rollback-compatible"),
    (
        70,
        "remember turns cut off before they finished",
        "rollback-compatible",
    ),
    (71, "project plugin overrides", "rollback-compatible"),
    (72, "externalize inline runtime images", "forward-only"),
    (
        73,
        "durable thread history cache revisions",
        "rollback-compatible",
    ),
    (
        74,
        "retain thread failure explanations",
        "rollback-compatible",
    ),
    (
        75,
        "clear Antigravity prompt-consumption context snapshots",
        "rollback-compatible",
    ),
    (76, "poracode memory", "rollback-compatible"),
    (77, "memory cross-env sync", "rollback-compatible"),
    (78, "guarded project notes", "forward-only"),
    (79, "adopt OpenCode provider", "forward-only"),
    (
        80,
        "terminal scrollback column history",
        "rollback-compatible",
    ),
    (81, "unify Grok Build runtime selections", "forward-only"),
    (82, "cross-host thread read grants", "rollback-compatible"),
    (83, "terminal generation boundaries", "rollback-compatible"),
    (
        84,
        "terminal stream write-back ledger",
        "rollback-compatible",
    ),
    (85, "thread pull request links", "rollback-compatible"),
    (86, "multi-repository projects", "rollback-compatible"),
];

/// Canonical registry text (format 1), byte-for-byte matching
/// `databaseRegistryDigestText()` in `migrations.ts`.
pub fn registry_text() -> String {
    let mut text = String::new();
    let _ = writeln!(text, "{REGISTRY_MAGIC}");
    let _ = writeln!(text, "formatVersion\t{REGISTRY_FORMAT_VERSION}");
    let _ = writeln!(text, "baseDdlSha256\t{BASE_SCHEMA_DDL_SHA256}");
    let _ = writeln!(text, "latestSchemaVersion\t{LATEST_SCHEMA_VERSION}");
    let _ = writeln!(text, "migrations\t{}", REGISTRY_MIGRATIONS.len());
    for (version, name, rollback) in REGISTRY_MIGRATIONS {
        let _ = writeln!(text, "migration\t{version}\t{name}\t{rollback}");
    }
    text
}

pub fn registry_digest() -> String {
    let mut hasher = Sha256::new();
    hasher.update(registry_text().as_bytes());
    hex::encode(hasher.finalize())
}

pub fn column_names(conn: &Connection, table: &str) -> HashSet<String> {
    let sql = format!("PRAGMA table_info({table})");
    let mut names = HashSet::new();
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return names;
    };
    let Ok(mapped) = stmt.query_map([], |row| row.get::<_, String>(1)) else {
        return names;
    };
    for row in mapped.flatten() {
        names.insert(row);
    }
    names
}

pub fn add_column_if_missing(
    conn: &Connection,
    table: &str,
    column: &str,
    definition: &str,
) -> Result<(), String> {
    if !column_names(conn, table).contains(column) {
        conn.execute_batch(&format!(
            "ALTER TABLE {table} ADD COLUMN {column} {definition}"
        ))
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn create_runtime_item_parent_index(conn: &Connection) -> Result<(), String> {
    add_column_if_missing(conn, "thread_runtime_items", "parent_item_id", "TEXT")?;
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_runtime_items_thread_parent \
           ON thread_runtime_items (thread_id, parent_item_id)",
    )
    .map_err(|e| e.to_string())
}

fn create_runtime_goal_index(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_runtime_items_thread_goal \
           ON thread_runtime_items (thread_id, position) WHERE type = 'goal'",
    )
    .map_err(|e| e.to_string())
}

fn write_schema_version(conn: &Connection, version: i64) -> Result<(), String> {
    conn.execute(
        "INSERT INTO app_state (key, value) VALUES ('schema_version', ?) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [version.to_string()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn read_stored_schema_version(conn: &Connection) -> i64 {
    checked_schema_version(conn).unwrap_or(0)
}

fn checked_schema_version(conn: &Connection) -> Result<i64, String> {
    stored_schema_version(conn)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Invalid database schema version.".to_string())
}

/// Return None for invalid markers. An original unversioned database may
/// lack the row, but cannot contain the runtime epoch table added in v48.
pub fn stored_schema_version(conn: &Connection) -> rusqlite::Result<Option<i64>> {
    let value = conn
        .query_row(
            "SELECT value FROM app_state WHERE key = 'schema_version'",
            [],
            |row| row.get::<_, rusqlite::types::Value>(0),
        )
        .optional()?;
    let version = match value {
        None => 0,
        Some(rusqlite::types::Value::Integer(n)) => n,
        Some(rusqlite::types::Value::Text(raw)) => match raw.trim().parse::<i64>() {
            Ok(version) => version,
            Err(_) => return Ok(None),
        },
        _ => return Ok(None),
    };
    if version < 0 || (version < 48 && conn.table_exists(None, "runtime_persistence_epoch")?) {
        return Ok(None);
    }
    Ok(Some(version))
}

fn assert_supported_schema_version(stored: i64) -> Result<(), String> {
    if stored < 0 {
        return Err("Invalid database schema version.".to_string());
    }
    if stored > LATEST_SCHEMA_VERSION {
        return Err(format!(
            "Database schema {stored} is newer than supported schema {LATEST_SCHEMA_VERSION}."
        ));
    }
    Ok(())
}

fn apply_one(conn: &Connection, version: i64) -> Result<(), String> {
    if transforms::apply_transform(conn, version)? {
        return Ok(());
    }
    if sql::apply_pure_sql(conn, version)? {
        return Ok(());
    }
    match version {
        // v57 is a deliberate data no-op (writer boundary only).
        57 => Ok(()),
        _ => Ok(()),
    }
}

/// Start a transaction that already holds the write lock. Startup shares the
/// file with a running host, and a deferred transaction that reads before it
/// writes fails at once, ignoring the busy timeout, when another connection
/// commits in between. Taking the lock first waits for that commit instead.
fn write_transaction(conn: &Connection) -> Result<Transaction<'_>, String> {
    Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(|e| e.to_string())
}

/// Mirror of `runDatabaseMigrations`: each migration in its own transaction,
/// writing `app_state.schema_version` at the end of each.
pub fn run_database_migrations(conn: &Connection, stored_version: i64) -> Result<(), String> {
    assert_supported_schema_version(stored_version)?;
    for (version, _name, _rollback) in REGISTRY_MIGRATIONS {
        if *version <= stored_version {
            continue;
        }
        let tx = write_transaction(conn)?;
        // Another connection may have migrated while this one waited.
        let current = checked_schema_version(&tx)?;
        assert_supported_schema_version(current)?;
        if *version <= current {
            continue;
        }
        apply_one(&tx, *version)?;
        write_schema_version(&tx, *version)?;
        tx.commit().map_err(|e| e.to_string())?;
    }
    Ok(())
}

const SAFE_COLUMN_REPAIRS: &[(&str, &str, &str)] = &[
    ("projects", "search_settings", "TEXT"),
    ("projects", "icon", "TEXT"),
    ("projects", "worktree_location", "TEXT"),
    ("projects", "mcp_servers", "TEXT"),
    ("projects", "gh_account", "TEXT"),
    ("projects", "worktree_base_branch", "TEXT"),
    ("projects", "pinned_branches", "TEXT"),
    ("projects", "plugin_overrides", "TEXT"),
    ("projects", "workspace_id", "TEXT"),
    ("projects", "disabled", "INTEGER NOT NULL DEFAULT 0"),
    ("threads", "done", "INTEGER NOT NULL DEFAULT 0"),
    ("threads", "done_at", "TEXT"),
    ("threads", "group_id", "TEXT"),
    ("threads", "group_name", "TEXT"),
    ("threads", "starred", "INTEGER NOT NULL DEFAULT 0"),
    (
        "threads",
        "presentation_mode",
        "TEXT NOT NULL DEFAULT 'terminal'",
    ),
    ("threads", "agent_instance_id", "TEXT"),
    ("threads", "thread_status_source", "TEXT"),
    ("threads", "parent_thread_id", "TEXT"),
    ("threads", "archived_at", "TEXT"),
    ("threads", "active_turn_started_at", "TEXT"),
    ("threads", "last_turn_started_at", "TEXT"),
    ("threads", "last_turn_ended_at", "TEXT"),
    ("thread_runtime_items", "parent_item_id", "TEXT"),
    ("scheduled_tasks", "project_id", "TEXT"),
    ("pr_watches", "blocked_reason", "TEXT"),
];

/// Mirror of `repairSafeSchemaDrift` (without its own transaction wrapper;
/// callers already run inside a migration/startup transaction or a fresh
/// transaction from `migrate_connection`).
pub fn repair_safe_schema_drift(conn: &Connection) -> Result<(), String> {
    sql::workspace_grants_preflight(conn)?;
    let mut columns = std::collections::HashMap::new();
    let mut repair_column = |table: &'static str, column: &str, definition: &str| {
        let names = columns
            .entry(table)
            .or_insert_with(|| column_names(conn, table));
        if !names.contains(column) {
            conn.execute_batch(&format!(
                "ALTER TABLE {table} ADD COLUMN {column} {definition}"
            ))
            .map_err(|e| e.to_string())?;
            names.insert(column.to_owned());
        }
        Ok::<(), String>(())
    };
    for (table, column, definition) in SAFE_COLUMN_REPAIRS {
        repair_column(table, column, definition)?;
    }
    create_runtime_item_parent_index(conn)?;
    let schema = read_stored_schema_version(conn);
    if schema >= 58 {
        create_runtime_goal_index(conn)?;
    }
    if schema >= 70 {
        repair_column("threads", "interrupted_turn", "TEXT")?;
    }
    if schema >= 74 {
        repair_column("threads", "error_message", "TEXT")?;
    }
    if schema >= 80 {
        repair_column("thread_terminal_scrollback", "column_changes", "TEXT")?;
    }
    if schema >= 82 {
        repair_column(
            "thread_terminal_scrollback",
            "generation_boundaries",
            "TEXT",
        )?;
    }
    if schema >= 86 {
        repair_column("scheduled_tasks", "repositories", "TEXT")?;
    }
    conn.execute_batch(
        "UPDATE threads SET archived_at = updated_at WHERE archived = 1 AND archived_at IS NULL",
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// The writer's own connection is rarely the last one open: the host keeps a
/// better-sqlite3 connection (and read workers) on the same file. Switching
/// journal mode or deleting `-wal`/`-shm`/`-journal` under those readers can
/// discard committed pages, so shutdown only checkpoints what this connection
/// wrote. SQLite removes the sidecars itself on the true last close.
pub fn clean_shutdown(conn: &Connection) {
    let _ = conn.pragma_update(None, "wal_checkpoint", "TRUNCATE");
}

/// `schedule_search_text` mirror of the JS worker registration: deterministic,
/// text in -> normalized text out, anything else -> empty string. Matches JS
/// `normalize("NFKC").toLowerCase()` with the same Unicode table version used
/// by git-helper search.
pub(crate) fn schedule_search_text(value: &str) -> String {
    value.nfkc().collect::<String>().to_lowercase()
}

unsafe extern "C" fn schedule_search_text_fn(
    ctx: *mut ffi::sqlite3_context,
    argc: c_int,
    argv: *mut *mut ffi::sqlite3_value,
) {
    // SAFETY: SQLite invokes the callback with a valid context and argv array
    // for the duration of the call; results are copied out before returning.
    unsafe {
        let text = if argc == 1 && ffi::sqlite3_value_type(*argv) == ffi::SQLITE_TEXT {
            let ptr = ffi::sqlite3_value_text(*argv);
            let len = ffi::sqlite3_value_bytes(*argv);
            if ptr.is_null() || len <= 0 {
                String::new()
            } else {
                String::from_utf8_lossy(std::slice::from_raw_parts(ptr.cast::<u8>(), len as usize))
                    .into_owned()
            }
        } else {
            String::new()
        };
        let normalized = schedule_search_text(&text);
        ffi::sqlite3_result_text(
            ctx,
            normalized.as_ptr().cast::<c_char>(),
            normalized.len() as c_int,
            ffi::SQLITE_TRANSIENT(),
        );
    }
}

fn register_schedule_search_text(conn: &Connection) -> Result<(), String> {
    // SAFETY: `conn.handle()` is the live database handle owned by `conn`;
    // the callback only reads through the context SQLite hands it.
    let rc = unsafe {
        ffi::sqlite3_create_function_v2(
            conn.handle(),
            c"schedule_search_text".as_ptr(),
            1,
            ffi::SQLITE_UTF8 | ffi::SQLITE_DETERMINISTIC,
            ptr::null_mut::<c_void>(),
            Some(schedule_search_text_fn),
            None,
            None,
            None,
        )
    };
    if rc != ffi::SQLITE_OK {
        return Err(format!(
            "failed to register schedule_search_text (sqlite error {rc})"
        ));
    }
    Ok(())
}

pub fn configure_connection(conn: &Connection, wal: bool) -> Result<(), String> {
    register_schedule_search_text(conn)?;
    conn.pragma_update(None, "foreign_keys", "ON")
        .map_err(|e| e.to_string())?;
    conn.busy_timeout(std::time::Duration::from_millis(5_000))
        .map_err(|e| e.to_string())?;
    if wal {
        let _ = conn.pragma_update(None, "journal_mode", "WAL");
        let _ = conn.pragma_update(None, "synchronous", "NORMAL");
    }
    let _ = conn.execute_batch("PRAGMA cache_size = -2048; PRAGMA mmap_size = 0;");
    // The host repeats more statements than the default of 16 keeps.
    conn.set_prepared_statement_cache_capacity(128);
    Ok(())
}

/// Open (creating if needed), apply BASE_SCHEMA_DDL, run pending migrations,
/// repair safe drift, ensure the conversation-search generation, build the
/// startup maintenance indexes, then checkpoint and close cleanly.
pub fn migrate_database(db_path: &Path) -> Result<i64, String> {
    if let Some(parent) = db_path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let conn = Connection::open(db_path).map_err(|e| e.to_string())?;
    // A no-op migrate must leave the file byte-identical (downgrade
    // preservation), so the close restores the journal mode found at open
    // instead of forcing DELETE.
    let original_mode: String = conn
        .pragma_query_value(None, "journal_mode", |row| row.get(0))
        .unwrap_or_else(|_| "delete".to_string());
    let version = migrate_on_connection(&conn)?;
    // Clean close: TRUNCATE checkpoint, restore original journal mode, drop.
    // Never sweep sidecars here: another host connection may still be open.
    let _ = conn.pragma_update(None, "wal_checkpoint", "TRUNCATE");
    let _ = conn.pragma_update(None, "journal_mode", &original_mode);
    drop(conn);
    Ok(version)
}

pub fn migrate_on_connection(conn: &Connection) -> Result<i64, String> {
    migrate_on_connection_with_wal(conn, false)
}

fn migrate_on_connection_with_wal(conn: &Connection, wal: bool) -> Result<i64, String> {
    configure_connection(conn, false)?;
    let has_state: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='app_state' COLLATE NOCASE)",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if has_state {
        assert_supported_schema_version(checked_schema_version(conn)?)?;
    }
    let page_count: i64 = conn
        .query_row("PRAGMA page_count", [], |row| row.get(0))
        .unwrap_or(0);
    if page_count == 0 {
        let _ = conn.pragma_update(None, "auto_vacuum", "INCREMENTAL");
    }
    if wal {
        let _ = conn.pragma_update(None, "journal_mode", "WAL");
        let _ = conn.pragma_update(None, "synchronous", "NORMAL");
    }
    // A new database has no intermediate version to preserve. Recheck
    // emptiness inside the transaction in case another opener initialized it.
    let bootstrap = if !has_state && page_count == 0 {
        let tx = write_transaction(conn)?;
        let empty: bool = tx
            .query_row(
                "SELECT NOT EXISTS(SELECT 1 FROM sqlite_schema)",
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        empty.then_some(tx)
    } else {
        None
    };
    conn.execute_batch(BASE_SCHEMA_DDL)
        .map_err(|e| e.to_string())?;
    let stored = checked_schema_version(conn)?;
    assert_supported_schema_version(stored)?;
    sql::workspace_grants_preflight(conn)?;
    const STARTUP_INDEXES: &str = "
        CREATE INDEX IF NOT EXISTS idx_usage_events_ts ON usage_events (ts);
        CREATE INDEX IF NOT EXISTS idx_runtime_items_tool_calls
          ON thread_runtime_items (thread_id) WHERE type = 'tool_call';
        CREATE INDEX IF NOT EXISTS idx_runtime_inline_image_blob_hash
          ON runtime_inline_image_blobs (blob_hash);
        CREATE INDEX IF NOT EXISTS idx_threads_catalog_updated ON threads(updated_at, id);
        CREATE INDEX IF NOT EXISTS idx_threads_catalog_created ON threads(created_at, id);
    ";
    if let Some(tx) = bootstrap {
        for &(version, _, _) in REGISTRY_MIGRATIONS {
            apply_one(&tx, version)?;
            write_schema_version(&tx, version)?;
        }
        repair_safe_schema_drift(&tx)?;
        sql::rebuild_conversation_search(&tx)?;
        tx.execute_batch(STARTUP_INDEXES)
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
    } else {
        run_database_migrations(conn, stored)?;
        let tx = write_transaction(conn)?;
        repair_safe_schema_drift(&tx)?;
        tx.commit().map_err(|e| e.to_string())?;
        sql::ensure_conversation_search_generation(conn)?;
        let _ = conn.execute_batch(STARTUP_INDEXES);
    }
    checked_schema_version(conn)
}

pub fn open_and_migrate(db_path: &Path) -> Result<Connection, String> {
    if let Some(parent) = db_path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let conn = Connection::open(db_path).map_err(|e| e.to_string())?;
    migrate_on_connection_with_wal(&conn, true)?;
    let _ = conn.execute_batch("PRAGMA shrink_memory;");
    Ok(conn)
}

#[cfg(test)]
mod tests {
    use super::{
        PINNED_REGISTRY_DIGEST, REGISTRY_MIGRATIONS, clean_shutdown, configure_connection,
        open_and_migrate, read_stored_schema_version, registry_digest, registry_text,
        run_database_migrations, schedule_search_text,
    };
    use crate::base_schema::BASE_SCHEMA_DDL;
    use rusqlite::Connection;
    use std::path::{Path, PathBuf};

    fn fresh_db() -> Result<Connection, String> {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        conn.pragma_update(None, "foreign_keys", "ON")
            .map_err(|e| e.to_string())?;
        conn.execute_batch(BASE_SCHEMA_DDL)
            .map_err(|e| e.to_string())?;
        Ok(conn)
    }

    /// A database left at `stored`, as an older app would have.
    pub(super) fn database_at(
        path: &Path,
        stored: i64,
    ) -> Result<Connection, Box<dyn std::error::Error>> {
        let db = Connection::open(path)?;
        configure_connection(&db, false)?;
        db.execute_batch(BASE_SCHEMA_DDL)?;
        for &(version, _, _) in REGISTRY_MIGRATIONS {
            if version > stored {
                break;
            }
            super::apply_one(&db, version)?;
            super::write_schema_version(&db, version)?;
        }
        Ok(db)
    }

    #[test]
    fn repairs_multiple_missing_columns_in_one_table() -> Result<(), String> {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        super::migrate_on_connection(&conn)?;
        conn.execute_batch(
            "ALTER TABLE projects DROP COLUMN icon; ALTER TABLE projects DROP COLUMN search_settings;",
        )
        .map_err(|e| e.to_string())?;

        super::repair_safe_schema_drift(&conn)?;
        let columns = super::column_names(&conn, "projects");
        assert!(columns.contains("icon"));
        assert!(columns.contains("search_settings"));
        super::repair_safe_schema_drift(&conn)
    }

    #[test]
    fn registry_digest_matches_pinned_value() {
        assert_eq!(REGISTRY_MIGRATIONS.len(), 83);
        assert_eq!(registry_digest(), PINNED_REGISTRY_DIGEST);
        assert_eq!(
            PINNED_REGISTRY_DIGEST,
            "39742151f53bff3e637e772b7a54e9704952a31702f92b02959430c5699eed1f"
        );
        let text = registry_text();
        assert!(text.starts_with("poracode-database-registry/v1\nformatVersion\t1\n"));
        assert!(text.ends_with('\n'));
        assert_eq!(text.lines().count(), 5 + 83);
    }

    #[test]
    fn fresh_migration_reaches_schema_86() -> Result<(), String> {
        let conn = fresh_db()?;
        run_database_migrations(&conn, 0)?;
        assert_eq!(read_stored_schema_version(&conn), 86);
        // Spot-check objects from across the registry.
        for table in [
            "thread_runtime_gap_notices",
            "thread_terminal_scrollback_chunks",
            "thread_runtime_item_stream_heads",
            "thread_runtime_item_payload_origins",
            "thread_workspace_grant_operations",
            "conversation_search_fts",
            "runtime_inline_image_blobs",
            "thread_history_revisions",
            "memory_entries",
            "thread_cross_host_read_grants",
            "thread_terminal_stream_ledger",
            "thread_pull_requests",
            "project_repositories",
            "project_repository_selections",
            "worktree_repositories",
            "checkpoint_repositories",
            "checkpoint_ref_cleanup",
        ] {
            let count: i64 = conn
                .query_row(
                    "SELECT count(*) FROM sqlite_master WHERE type IN ('table','view') AND name = ?",
                    [table],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())?;
            assert_eq!(count, 1, "missing table {table}");
        }
        Ok(())
    }

    #[test]
    fn refuses_invalid_or_newer_schema_before_writing() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        for (index, version) in ["invalid", "-1", "9223372036854775808", "9999"]
            .iter()
            .enumerate()
        {
            let path = dir.path().join(format!("{index}.sqlite"));
            let db = Connection::open(&path)?;
            db.execute_batch("CREATE TABLE app_state(key TEXT PRIMARY KEY, value TEXT NOT NULL)")?;
            db.execute(
                "INSERT INTO app_state VALUES ('schema_version', ?)",
                [version],
            )?;
            drop(db);
            let before = std::fs::read(&path)?;
            assert!(super::migrate_database(&path).is_err(), "{version}");
            assert_eq!(std::fs::read(&path)?, before);
            assert!(open_and_migrate(&path).is_err(), "{version}");
            assert_eq!(std::fs::read(&path)?, before);
        }
        Ok(())
    }

    #[test]
    fn missing_marker_on_migrated_profile_cannot_replay_migrations()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("state.sqlite");
        super::migrate_database(&path)?;
        let db = Connection::open(&path)?;
        db.execute("DELETE FROM app_state WHERE key='schema_version'", [])?;
        drop(db);
        let before = std::fs::read(&path)?;
        assert!(super::migrate_database(&path).is_err());
        assert_eq!(std::fs::read(&path)?, before);
        Ok(())
    }

    #[test]
    fn fresh_schema_rolls_back_as_a_unit_on_storage_exhaustion()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("state.sqlite");
        let db = Connection::open(&path)?;
        db.execute_batch("PRAGMA max_page_count=32")?;
        let result = super::migrate_on_connection(&db);
        assert!(
            matches!(&result, Err(error) if error.contains("full")),
            "{result:?}"
        );
        assert!(db.is_autocommit());
        assert_eq!(
            db.query_row("SELECT count(*) FROM sqlite_schema", [], |row| row
                .get::<_, i64>(0))?,
            0
        );
        drop(db);
        assert_eq!(
            super::migrate_database(&path)?,
            super::LATEST_SCHEMA_VERSION
        );
        let db = Connection::open(&path)?;
        super::sql::assert_conversation_search_ready(&db)?;
        assert_eq!(db.query_row("SELECT count(*) FROM sqlite_schema WHERE type='index'
            AND name IN ('idx_usage_events_ts','idx_runtime_items_tool_calls','idx_runtime_inline_image_blob_hash')", [], |row| row.get::<_, i64>(0))?, 3);
        Ok(())
    }

    #[test]
    fn interrupted_schema_changes_roll_back_and_resume() -> Result<(), Box<dyn std::error::Error>> {
        for stored in [80, 83] {
            let dir = tempfile::tempdir()?;
            let path = dir.path().join("state.sqlite");
            let db = database_at(&path, stored)?;
            db.execute_batch(
                "INSERT INTO projects(id,name,location_kind,created_at) VALUES ('p','test','local','t');
                 INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
                   VALUES ('t','p','keep','cursor','{}','idle','none','t','t');
                 CREATE TEMP TRIGGER fail_version BEFORE UPDATE OF value ON app_state
                   WHEN NEW.key = 'schema_version' BEGIN SELECT RAISE(ABORT, 'interrupted'); END;",
            )?;
            let result = run_database_migrations(&db, stored);
            assert!(
                matches!(&result, Err(err) if err.contains("interrupted")),
                "{result:?}"
            );
            assert_eq!(read_stored_schema_version(&db), stored);
            let thread = |db: &Connection| {
                db.query_row(
                    "SELECT agent_kind FROM threads WHERE id='t' AND title='keep'",
                    [],
                    |r| r.get::<_, String>(0),
                )
            };
            assert_eq!(thread(&db)?, "cursor");
            assert!(!db.table_exists(None, "thread_terminal_stream_ledger")?);
            drop(db);

            let reopened = open_and_migrate(&path)?;
            assert_eq!(
                read_stored_schema_version(&reopened),
                super::LATEST_SCHEMA_VERSION
            );
            assert_eq!(
                thread(&reopened)?,
                if stored == 80 { "grok" } else { "cursor" }
            );
            assert!(reopened.table_exists(None, "thread_terminal_stream_ledger")?);
            super::validate_managed_profile(&reopened)?;
        }
        Ok(())
    }

    /// Everything an app at schema 85 stored for worktree threads is still
    /// there, byte for byte, and the new tables start empty.
    #[test]
    fn schema_85_database_with_worktree_threads_opens_unchanged()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("state.sqlite");
        let db = database_at(&path, 85)?;
        db.execute_batch(
            "INSERT INTO projects(id,name,location_kind,location_path,created_at)
               VALUES ('p','acme-workspace','posix','/work/acme-workspace','t');
             INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,
                 worktree_path,worktree_branch,created_at,updated_at)
               VALUES ('t1','p','one','claude','{}','idle','none','/trees/fix-login','fix-login','t','t'),
                      ('t2','p','two','claude','{}','idle','none',NULL,NULL,'t','t');
             INSERT INTO thread_pull_requests(thread_id,project_id,repository,pr_number,url,source,linked_at,updated_at)
               VALUES ('t1','p','acme/api',7,'https://example.com/7','manual','t','t');
             INSERT INTO checkpoint_revert_operations(operation_key,thread_id,checkpoint_item_id,num_turns,
                 provider_phase,files_phase,truncate_phase,outcome,created_at,updated_at)
               VALUES ('k','t1','i',1,'pending','pending','pending','running',1,1);",
        )?;
        let dump = |db: &Connection| -> rusqlite::Result<Vec<String>> {
            let mut out = Vec::new();
            for table in [
                "projects",
                "threads",
                "thread_pull_requests",
                "checkpoint_revert_operations",
            ] {
                let mut stmt = db.prepare(&format!("SELECT * FROM {table} ORDER BY rowid"))?;
                let width = stmt.column_count();
                let mut rows = stmt.query([])?;
                while let Some(row) = rows.next()? {
                    for column in 0..width {
                        out.push(format!(
                            "{table}.{column}={:?}",
                            row.get::<_, rusqlite::types::Value>(column)?
                        ));
                    }
                }
            }
            Ok(out)
        };
        let before = dump(&db)?;
        drop(db);

        let opened = open_and_migrate(&path)?;
        assert_eq!(read_stored_schema_version(&opened), 86);
        assert_eq!(dump(&opened)?, before);
        for table in [
            "project_repositories",
            "project_repository_selections",
            "worktree_repositories",
            "checkpoint_repositories",
            "checkpoint_ref_cleanup",
        ] {
            let rows: i64 =
                opened.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))?;
            assert_eq!(rows, 0, "{table}");
        }
        super::validate_managed_profile(&opened)?;
        Ok(())
    }

    #[test]
    fn catalog_date_indexes_support_seek_on_new_and_reopened_databases()
    -> Result<(), Box<dyn std::error::Error>> {
        let conn = Connection::open_in_memory()?;
        for _ in 0..2 {
            super::migrate_on_connection(&conn)?;
            for order in ["updated", "created"] {
                let index = format!("idx_threads_catalog_{order}");
                let plan: String = conn.query_row(
                    &format!(
                        "EXPLAIN QUERY PLAN SELECT id FROM threads
                        WHERE ({order}_at, id) < (?1, ?2)
                        ORDER BY {order}_at DESC, id DESC LIMIT 100"
                    ),
                    ["2026-01-01", "t1"],
                    |row| row.get(3),
                )?;
                assert!(plan.contains(&index), "{plan}");
                conn.execute_batch(&format!("DROP INDEX {index}"))?;
            }
        }
        Ok(())
    }

    #[test]
    fn migration_is_idempotent_at_latest_version() -> Result<(), String> {
        let conn = fresh_db()?;
        run_database_migrations(&conn, 0)?;
        run_database_migrations(&conn, 86)?;
        assert_eq!(read_stored_schema_version(&conn), 86);
        Ok(())
    }

    #[test]
    fn digest_text_rejects_no_empty_registry() {
        assert!(!registry_text().contains("migration\t17\t"));
        assert!(!registry_text().contains("migration\t18\t"));
    }

    #[test]
    fn schedule_search_text_matches_javascript_nfkc_lowercase() {
        assert_eq!(
            schedule_search_text("ＨＥＬＬＯ　Ｗｏｒｌｄ"),
            "hello world"
        );
        assert_eq!(schedule_search_text("ﬃﬀﬅ"), "ffiffst");
        assert_eq!(schedule_search_text("x²❷"), "x2❷");
        assert_eq!(schedule_search_text("e\u{301}É"), "éé");
        assert_eq!(schedule_search_text("İ"), "i\u{307}");
    }

    #[test]
    fn clean_shutdown_keeps_wal_and_sidecars_for_other_connections() -> Result<(), String> {
        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        let db_path = dir.path().join("state.sqlite");
        let writer = open_and_migrate(&db_path)?;
        writer
            .execute(
                "INSERT INTO app_state (key, value) VALUES ('shutdown-probe', 'committed')",
                [],
            )
            .map_err(|e| e.to_string())?;
        let wal = PathBuf::from(format!("{}-wal", db_path.to_string_lossy()));
        assert!(
            wal.exists(),
            "WAL sidecar must exist while a writer is live"
        );

        // The host keeps its own better-sqlite3 connection (and read workers)
        // open during writer shutdown.
        let reader = Connection::open(&db_path).map_err(|e| e.to_string())?;
        let mode: String = reader
            .pragma_query_value(None, "journal_mode", |row| row.get(0))
            .map_err(|e| e.to_string())?;
        assert_eq!(mode, "wal");

        clean_shutdown(&writer);

        assert!(wal.exists(), "writer shutdown must not unlink the live WAL");
        let mode_after: String = reader
            .pragma_query_value(None, "journal_mode", |row| row.get(0))
            .map_err(|e| e.to_string())?;
        assert_eq!(
            mode_after, "wal",
            "routine shutdown must not leave WAL mode"
        );
        let value: String = reader
            .query_row(
                "SELECT value FROM app_state WHERE key = 'shutdown-probe'",
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(value, "committed");
        Ok(())
    }

    #[test]
    fn configure_connection_and_open_and_migrate_set_bounded_pragmas() -> Result<(), String> {
        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        let migrated_path = dir.path().join("migrated.sqlite");
        let migrated = open_and_migrate(&migrated_path)?;

        let cache_size: i64 = migrated
            .pragma_query_value(None, "cache_size", |row| row.get(0))
            .map_err(|e| e.to_string())?;
        let mmap_size: i64 = migrated
            .pragma_query_value(None, "mmap_size", |row| row.get(0))
            .map_err(|e| e.to_string())?;
        let foreign_keys: i64 = migrated
            .pragma_query_value(None, "foreign_keys", |row| row.get(0))
            .map_err(|e| e.to_string())?;
        let journal_mode: String = migrated
            .pragma_query_value(None, "journal_mode", |row| row.get(0))
            .map_err(|e| e.to_string())?;

        assert_eq!(cache_size, -2048);
        assert_eq!(mmap_size, 0);
        assert_eq!(foreign_keys, 1);
        assert_eq!(journal_mode, "wal");

        let direct_path = dir.path().join("direct.sqlite");
        let direct = Connection::open(&direct_path).map_err(|e| e.to_string())?;
        configure_connection(&direct, true)?;
        let direct_cache: i64 = direct
            .pragma_query_value(None, "cache_size", |row| row.get(0))
            .map_err(|e| e.to_string())?;
        let direct_mmap: i64 = direct
            .pragma_query_value(None, "mmap_size", |row| row.get(0))
            .map_err(|e| e.to_string())?;
        assert_eq!(direct_cache, -2048);
        assert_eq!(direct_mmap, 0);
        Ok(())
    }
}
