//! Migration registry, digest, runner, and connection lifecycle, mirroring
//! `src/host/db/migrations.ts` (`runDatabaseMigrations`,
//! `databaseRegistryDigestText`, `computeDatabaseRegistryDigest`) and the
//! migrate-mode bootstrap in `src/host/db/connection.ts`.

pub mod sql;
pub mod transforms;

use std::collections::HashSet;
use std::fmt::Write as _;
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use sha2::{Digest, Sha256};

use crate::base_schema::{BASE_SCHEMA_DDL, BASE_SCHEMA_DDL_SHA256};

pub const LATEST_SCHEMA_VERSION: i64 = 84;
pub const REGISTRY_FORMAT_VERSION: i64 = 1;
pub const PINNED_REGISTRY_DIGEST: &str =
    "81c37286e54fe75fd6b94d5221da0fb9bf559d753b8b06b91c7e7f654f2fa096";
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
    format!("{:x}", hasher.finalize())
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
    let value: Option<String> = conn
        .query_row(
            "SELECT value FROM app_state WHERE key = 'schema_version'",
            [],
            |row| row.get(0),
        )
        .ok();
    value
        .and_then(|raw| raw.trim().parse::<i64>().ok())
        .unwrap_or(0)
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

/// Mirror of `runDatabaseMigrations`: each migration in its own transaction,
/// writing `app_state.schema_version` at the end of each.
pub fn run_database_migrations(conn: &Connection, stored_version: i64) -> Result<(), String> {
    if stored_version > LATEST_SCHEMA_VERSION {
        return Err(format!(
            "Database schema {stored_version} is newer than supported schema {LATEST_SCHEMA_VERSION}."
        ));
    }
    for (version, _name, _rollback) in REGISTRY_MIGRATIONS {
        if *version <= stored_version {
            continue;
        }
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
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
    for (table, column, definition) in SAFE_COLUMN_REPAIRS {
        add_column_if_missing(conn, table, column, definition)?;
    }
    create_runtime_item_parent_index(conn)?;
    let schema = read_stored_schema_version(conn);
    if schema >= 58 {
        create_runtime_goal_index(conn)?;
    }
    if schema >= 70 {
        add_column_if_missing(conn, "threads", "interrupted_turn", "TEXT")?;
    }
    if schema >= 74 {
        add_column_if_missing(conn, "threads", "error_message", "TEXT")?;
    }
    if schema >= 80 {
        add_column_if_missing(conn, "thread_terminal_scrollback", "column_changes", "TEXT")?;
    }
    if schema >= 82 {
        add_column_if_missing(
            conn,
            "thread_terminal_scrollback",
            "generation_boundaries",
            "TEXT",
        )?;
    }
    conn.execute_batch(
        "UPDATE threads SET archived_at = updated_at WHERE archived = 1 AND archived_at IS NULL",
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn sidecar_path(db_path: &Path, suffix: &str) -> PathBuf {
    let mut value = db_path.as_os_str().to_owned();
    value.push(suffix);
    PathBuf::from(value)
}

pub fn remove_sidecars(db_path: &Path) {
    for suffix in ["-wal", "-shm", "-journal"] {
        let _ = std::fs::remove_file(sidecar_path(db_path, suffix));
    }
}

pub fn configure_connection(conn: &Connection, wal: bool) -> Result<(), String> {
    conn.pragma_update(None, "foreign_keys", "ON")
        .map_err(|e| e.to_string())?;
    conn.busy_timeout(std::time::Duration::from_millis(5_000))
        .map_err(|e| e.to_string())?;
    if wal {
        let _ = conn.pragma_update(None, "journal_mode", "WAL");
        let _ = conn.pragma_update(None, "synchronous", "NORMAL");
    }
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
    let result = migrate_on_connection(&conn);
    // Clean close: TRUNCATE checkpoint, journal_mode=DELETE, drop, sweep.
    let _ = conn.pragma_update(None, "wal_checkpoint", "TRUNCATE");
    let _ = conn.pragma_update(None, "journal_mode", "DELETE");
    drop(conn);
    remove_sidecars(db_path);
    result
}

pub fn migrate_on_connection(conn: &Connection) -> Result<i64, String> {
    configure_connection(conn, false)?;
    let page_count: i64 = conn
        .query_row("PRAGMA page_count", [], |row| row.get(0))
        .unwrap_or(0);
    if page_count == 0 {
        let _ = conn.pragma_update(None, "auto_vacuum", "INCREMENTAL");
    }
    conn.execute_batch(BASE_SCHEMA_DDL)
        .map_err(|e| e.to_string())?;
    let stored = read_stored_schema_version(conn);
    if stored > LATEST_SCHEMA_VERSION {
        return Err(format!(
            "Database schema {stored} is newer than supported schema {LATEST_SCHEMA_VERSION}."
        ));
    }
    sql::workspace_grants_preflight(conn)?;
    run_database_migrations(conn, stored)?;
    {
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        repair_safe_schema_drift(&tx)?;
        tx.commit().map_err(|e| e.to_string())?;
    }
    sql::ensure_conversation_search_generation(conn)?;
    let _ = conn.execute_batch(
        "
        CREATE INDEX IF NOT EXISTS idx_usage_events_ts ON usage_events (ts);
        CREATE INDEX IF NOT EXISTS idx_runtime_items_tool_calls
          ON thread_runtime_items (thread_id) WHERE type = 'tool_call';
        CREATE INDEX IF NOT EXISTS idx_runtime_inline_image_blob_hash
          ON runtime_inline_image_blobs (blob_hash);
      ",
    );
    Ok(read_stored_schema_version(conn))
}

pub fn open_and_migrate(db_path: &Path) -> Result<Connection, String> {
    if let Some(parent) = db_path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let conn = Connection::open(db_path).map_err(|e| e.to_string())?;
    migrate_on_connection(&conn)?;
    configure_connection(&conn, true)?;
    Ok(conn)
}

pub fn clean_shutdown(conn: &Connection, db_path: &Path) {
    let _ = conn.pragma_update(None, "wal_checkpoint", "TRUNCATE");
    let _ = conn.pragma_update(None, "journal_mode", "DELETE");
    let _ = conn.pragma_update(None, "wal_checkpoint", "TRUNCATE");
    let _ = db_path;
}

#[cfg(test)]
mod tests {
    use super::{
        PINNED_REGISTRY_DIGEST, REGISTRY_MIGRATIONS, read_stored_schema_version, registry_digest,
        registry_text, run_database_migrations,
    };
    use crate::base_schema::BASE_SCHEMA_DDL;
    use rusqlite::Connection;

    fn fresh_db() -> Result<Connection, String> {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        conn.pragma_update(None, "foreign_keys", "ON")
            .map_err(|e| e.to_string())?;
        conn.execute_batch(BASE_SCHEMA_DDL)
            .map_err(|e| e.to_string())?;
        Ok(conn)
    }

    #[test]
    fn registry_digest_matches_pinned_value() {
        assert_eq!(REGISTRY_MIGRATIONS.len(), 81);
        assert_eq!(registry_digest(), PINNED_REGISTRY_DIGEST);
        assert_eq!(
            PINNED_REGISTRY_DIGEST,
            "81c37286e54fe75fd6b94d5221da0fb9bf559d753b8b06b91c7e7f654f2fa096"
        );
        let text = registry_text();
        assert!(text.starts_with("poracode-database-registry/v1\nformatVersion\t1\n"));
        assert!(text.ends_with('\n'));
        assert_eq!(text.lines().count(), 5 + 81);
    }

    #[test]
    fn fresh_migration_reaches_schema_84() -> Result<(), String> {
        let conn = fresh_db()?;
        run_database_migrations(&conn, 0)?;
        assert_eq!(read_stored_schema_version(&conn), 84);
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
    fn migration_is_idempotent_at_latest_version() -> Result<(), String> {
        let conn = fresh_db()?;
        run_database_migrations(&conn, 0)?;
        run_database_migrations(&conn, 84)?;
        assert_eq!(read_stored_schema_version(&conn), 84);
        Ok(())
    }

    #[test]
    fn digest_text_rejects_no_empty_registry() {
        assert!(!registry_text().contains("migration\t17\t"));
        assert!(!registry_text().contains("migration\t18\t"));
    }
}
