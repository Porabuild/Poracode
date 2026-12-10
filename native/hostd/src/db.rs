//! Embedded `state.sqlite` access for `poracode-hostd`.
//!
//! The host database is owned in-process: the connection is opened and
//! migrated through `poracode-hostdb-writer` (`migrations::open_and_migrate`),
//! writes dispatch through the writer's `execute_op`, and reads run directly
//! against the migrated schema. One `Mutex<Connection>` serializes the single
//! embedded connection (SQLite itself is the lock); [`EmbeddedDb::clean_shutdown`]
//! TRUNCATE-checkpoints the WAL — deliberately keeping WAL mode, since SQLite
//! removes the sidecars itself on the true last close — before the owner lease
//! is released, mirroring the standalone writer's clean close.

use std::path::Path;
use std::sync::Mutex;

use rusqlite::Connection;
use serde_json::{Map, Value, json};

use poracode_hostdb_writer::migrations::transforms::sqlite_value_to_json;
use poracode_hostdb_writer::writer::{OpError, execute_op};

/// Default row cap applied to each conversation-search query. Bounded so a
/// broad term cannot materialize the whole database per request.
pub const SEARCH_LIMIT: usize = 50;

/// The embedded host database: one migrated SQLite connection behind a mutex.
pub struct EmbeddedDb {
    conn: Mutex<Connection>,
}

impl EmbeddedDb {
    /// Open (creating if needed) and migrate the database at `path`.
    pub fn open(path: &Path) -> Result<Self, String> {
        let conn = poracode_hostdb_writer::migrations::open_and_migrate(path)?;
        Ok(EmbeddedDb {
            conn: Mutex::new(conn),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Current `app_state.schema_version` (0 when unreadable).
    pub fn schema_version(&self) -> i64 {
        let conn = self.lock();
        schema_version_locked(&conn)
    }

    /// Dispatch one writer op (the same surface the standalone
    /// `poracode-hostdb-writer` process exposes) against the embedded
    /// connection.
    pub fn execute_op(&self, op: &str, params: &Value) -> Result<Value, OpError> {
        let conn = self.lock();
        execute_op(&conn, op, params)
    }

    /// Clean shutdown: TRUNCATE-checkpoint the WAL so the next open sees a
    /// quiescent file. WAL mode is deliberately kept (see `migrations::
    /// clean_shutdown`); SQLite removes the sidecars on the true last close.
    pub fn clean_shutdown(&self) {
        let conn = self.lock();
        poracode_hostdb_writer::migrations::clean_shutdown(&conn);
    }

    /// Whether a thread row exists (history endpoints 404 without one).
    pub fn thread_exists(&self, thread_id: &str) -> bool {
        let conn = self.lock();
        conn.query_row("SELECT 1 FROM threads WHERE id = ?", [thread_id], |row| {
            row.get::<_, i64>(0)
        })
        .is_ok()
    }

    /// All projects, in catalog order, with camelCase aliases and a
    /// structured `location` object added to the raw columns.
    pub fn projects(&self) -> Result<Value, String> {
        let conn = self.lock();
        projects_locked(&conn)
    }

    /// Threads in catalog order, optionally narrowed to one project.
    pub fn threads(&self, project_id: Option<&str>) -> Result<Value, String> {
        let conn = self.lock();
        threads_locked(&conn, project_id)
    }

    /// Combined snapshot: `{ projects, threads, schemaVersion }`. One mutex
    /// acquisition keeps the three reads on one consistent snapshot even
    /// while another thread dispatches `execute_op`.
    pub fn snapshot(&self) -> Result<Value, String> {
        let conn = self.lock();
        let projects = projects_locked(&conn)?;
        let threads = threads_locked(&conn, None)?;
        Ok(json!({
            "projects": projects,
            "threads": threads,
            "schemaVersion": schema_version_locked(&conn),
        }))
    }

    /// Runtime items for one thread (`thread_runtime_items`, position order).
    /// `None` when the thread row is absent (the endpoint answers 404).
    pub fn thread_items(&self, thread_id: &str) -> Result<Option<Value>, String> {
        let conn = self.lock();
        if thread_row_locked(&conn, thread_id)?.is_none() {
            return Ok(None);
        }
        let rows = thread_items_locked(&conn, thread_id)?;
        Ok(Some(json!({ "threadId": thread_id, "items": rows })))
    }

    /// Completed turns for one thread (`thread_completed_turns`, index order).
    /// `None` when the thread row is absent (the endpoint answers 404).
    pub fn thread_turns(&self, thread_id: &str) -> Result<Option<Value>, String> {
        let conn = self.lock();
        if thread_row_locked(&conn, thread_id)?.is_none() {
            return Ok(None);
        }
        let rows = thread_turns_locked(&conn, thread_id)?;
        Ok(Some(json!({
            "threadId": thread_id,
            "turns": rows.clone(),
            "completedTurns": rows,
        })))
    }

    /// Full thread history: the thread row plus its runtime items and
    /// completed turns, all from one locked snapshot. `None` when the thread
    /// row is absent (the endpoint answers 404).
    pub fn thread_history(&self, thread_id: &str) -> Result<Option<Value>, String> {
        let conn = self.lock();
        let Some(thread) = thread_row_locked(&conn, thread_id)? else {
            return Ok(None);
        };
        let items = thread_items_locked(&conn, thread_id)?;
        let turns = thread_turns_locked(&conn, thread_id)?;
        Ok(Some(json!({
            "threadId": thread_id,
            "thread": thread,
            "items": items,
            "turns": turns.clone(),
            "completedTurns": turns,
        })))
    }

    /// Shared settings read from `app_state`: every key maps to its parsed
    /// JSON value when the stored text parses, else the raw string.
    pub fn settings(&self) -> Result<Value, String> {
        let conn = self.lock();
        let rows = query_rows(
            &conn,
            "SELECT key, value FROM app_state ORDER BY key ASC",
            &[],
        )?;
        let mut settings = Map::new();
        for row in rows {
            let Some(key) = row.get("key").and_then(Value::as_str).map(str::to_owned) else {
                continue;
            };
            let value = match row.get("value") {
                Some(Value::String(text)) => serde_json::from_str::<Value>(text)
                    .unwrap_or_else(|_| Value::String(text.clone())),
                Some(other) => other.clone(),
                None => Value::Null,
            };
            settings.insert(key, value);
        }
        Ok(json!({
            "settings": Value::Object(settings.clone()),
            "appState": Value::Object(settings),
            "schemaVersion": poracode_hostdb_writer::migrations::read_stored_schema_version(&conn),
        }))
    }

    /// Conversation search: thread titles, runtime item payloads, and the
    /// FTS-backed conversation documents when that schema is present. An empty
    /// query is refused (it would match every row); each source is capped at
    /// [`SEARCH_LIMIT`] with deterministic ordering.
    pub fn search_conversations(&self, query: &str) -> Result<Value, String> {
        let query = query.trim();
        if query.is_empty() {
            return Err("conversation search requires a non-empty query".to_owned());
        }
        let conn = self.lock();
        let pattern = format!("%{query}%");
        let mut results: Vec<Value> = Vec::new();
        for row in query_rows_opt(
            &conn,
            &format!(
                "SELECT id, title, project_id FROM threads WHERE title LIKE ? \
                 ORDER BY id ASC LIMIT {SEARCH_LIMIT}"
            ),
            &[pattern.as_str()],
        ) {
            results.push(json!({
                "type": "thread",
                "threadId": row.get("id").cloned().unwrap_or(Value::Null),
                "title": row.get("title").cloned().unwrap_or(Value::Null),
                "projectId": row.get("project_id").cloned().unwrap_or(Value::Null),
                "text": row.get("title").cloned().unwrap_or(Value::Null),
            }));
        }
        for row in query_rows_opt(
            &conn,
            &format!(
                "SELECT thread_id, item_id, type, payload FROM thread_runtime_items \
                 WHERE payload LIKE ? ORDER BY thread_id ASC, position ASC, item_id ASC \
                 LIMIT {SEARCH_LIMIT}"
            ),
            &[pattern.as_str()],
        ) {
            results.push(json!({
                "type": "runtime_item",
                "threadId": row.get("thread_id").cloned().unwrap_or(Value::Null),
                "itemId": row.get("item_id").cloned().unwrap_or(Value::Null),
                "text": row.get("payload").cloned().unwrap_or(Value::Null),
            }));
        }
        for row in query_rows_opt(
            &conn,
            &format!(
                "SELECT thread_id, item_id, text FROM conversation_search_documents \
                 WHERE text LIKE ? ORDER BY thread_id ASC, item_id ASC LIMIT {SEARCH_LIMIT}"
            ),
            &[pattern.as_str()],
        ) {
            results.push(json!({
                "type": "conversation",
                "threadId": row.get("thread_id").cloned().unwrap_or(Value::Null),
                "itemId": row.get("item_id").cloned().unwrap_or(Value::Null),
                "text": row.get("text").cloned().unwrap_or(Value::Null),
            }));
        }
        let count = results.len();
        Ok(json!({ "query": query, "results": results, "count": count }))
    }

    /// Core usage aggregates from `usage_events`.
    pub fn core_stats(&self) -> Result<Value, String> {
        let conn = self.lock();
        let with_value = query_rows(
            &conn,
            "SELECT kind, COUNT(*) AS events, COALESCE(SUM(value), 0) AS total_value \
             FROM usage_events GROUP BY kind ORDER BY kind ASC",
            &[],
        );
        let rows = match with_value {
            Ok(rows) => rows,
            Err(_) => query_rows(
                &conn,
                "SELECT kind, COUNT(*) AS events, 0 AS total_value \
                 FROM usage_events GROUP BY kind ORDER BY kind ASC",
                &[],
            )?,
        };
        let mut by_kind = Map::new();
        let mut kinds = Vec::new();
        let mut total_events: i64 = 0;
        for row in &rows {
            let kind = row.get("kind").cloned().unwrap_or(Value::Null);
            let events = row.get("events").and_then(Value::as_i64).unwrap_or(0);
            total_events += events;
            if let Some(name) = kind.as_str() {
                by_kind.insert(name.to_owned(), json!(events));
            }
            kinds.push(json!({
                "kind": kind,
                "events": events,
                "totalValue": row.get("total_value").cloned().unwrap_or(Value::Null),
            }));
        }
        Ok(json!({
            "totalEvents": total_events,
            "byKind": Value::Object(by_kind),
            "kinds": kinds,
            "schemaVersion": poracode_hostdb_writer::migrations::read_stored_schema_version(&conn),
        }))
    }

    /// Token ledger read from `usage_token_ledger`.
    pub fn token_stats(&self) -> Result<Value, String> {
        let conn = self.lock();
        let rows = query_rows_opt(
            &conn,
            "SELECT * FROM usage_token_ledger ORDER BY provider ASC, scope_id ASC, epoch ASC",
            &[],
        );
        let mut total: i64 = 0;
        for row in &rows {
            total += row.get("last_counter").and_then(Value::as_i64).unwrap_or(0);
        }
        let count = rows.len();
        Ok(json!({
            "ledger": rows.clone(),
            "entries": rows,
            "count": count,
            "totalLastCounter": total,
            "totalTokens": total,
            "schemaVersion": poracode_hostdb_writer::migrations::read_stored_schema_version(&conn),
        }))
    }
}

/// `app_state.schema_version` read on the caller's locked connection.
fn schema_version_locked(conn: &Connection) -> i64 {
    poracode_hostdb_writer::migrations::read_stored_schema_version(conn)
}

/// All project rows on the caller's locked connection.
fn projects_locked(conn: &Connection) -> Result<Value, String> {
    let rows = query_rows(
        conn,
        "SELECT * FROM projects ORDER BY sort_order ASC, id ASC",
        &[],
    )?;
    Ok(Value::Array(
        rows.into_iter().map(with_camel_aliases).collect(),
    ))
}

/// Thread rows on the caller's locked connection (optionally one project).
fn threads_locked(conn: &Connection, project_id: Option<&str>) -> Result<Value, String> {
    let rows = match project_id {
        Some(project_id) => query_rows(
            conn,
            "SELECT * FROM threads WHERE project_id = ? \
             ORDER BY sort_order ASC, id ASC",
            &[project_id],
        )?,
        None => query_rows(
            conn,
            "SELECT * FROM threads ORDER BY sort_order ASC, id ASC",
            &[],
        )?,
    };
    Ok(Value::Array(
        rows.into_iter().map(with_camel_aliases).collect(),
    ))
}

/// The thread row (camelCase aliases) on the caller's locked connection.
fn thread_row_locked(conn: &Connection, thread_id: &str) -> Result<Option<Value>, String> {
    Ok(
        query_rows(conn, "SELECT * FROM threads WHERE id = ?", &[thread_id])?
            .into_iter()
            .next()
            .map(with_camel_aliases),
    )
}

/// Runtime items for one thread on the caller's locked connection.
fn thread_items_locked(conn: &Connection, thread_id: &str) -> Result<Vec<Value>, String> {
    query_rows(
        conn,
        "SELECT * FROM thread_runtime_items WHERE thread_id = ? ORDER BY position ASC",
        &[thread_id],
    )
}

/// Completed turns for one thread on the caller's locked connection.
fn thread_turns_locked(conn: &Connection, thread_id: &str) -> Result<Vec<Value>, String> {
    query_rows(
        conn,
        "SELECT * FROM thread_completed_turns WHERE thread_id = ? ORDER BY idx ASC",
        &[thread_id],
    )
}

/// Run a `SELECT` and map every row to a JSON object keyed by column name.
/// Blob values render as lowercase hex (the writer's convention).
fn query_rows(conn: &Connection, sql: &str, params: &[&str]) -> Result<Vec<Value>, String> {
    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    let names: Vec<String> = stmt
        .column_names()
        .iter()
        .map(|n| (*n).to_string())
        .collect();
    let mut rows = Vec::new();
    let row_iter = stmt
        .query(rusqlite::params_from_iter(params.iter()))
        .map_err(|e| e.to_string())?;
    for row in row_iter.mapped(move |row| {
        let mut map = Map::new();
        for (index, name) in names.iter().enumerate() {
            let raw: rusqlite::types::Value =
                row.get(index).unwrap_or(rusqlite::types::Value::Null);
            map.insert(name.clone(), sqlite_value_to_json(&raw));
        }
        Ok(Value::Object(map))
    }) {
        rows.push(row.map_err(|e| e.to_string())?);
    }
    Ok(rows)
}

/// [`query_rows`] that yields no rows when the query cannot run (the table or
/// column is absent on some schema vintage); search/stat reads degrade to
/// empty instead of failing the whole request.
fn query_rows_opt(conn: &Connection, sql: &str, params: &[&str]) -> Vec<Value> {
    query_rows(conn, sql, params).unwrap_or_default()
}

/// Add camelCase aliases for snake_case keys (`project_id` -> `projectId`)
/// and, for project rows, a structured `location` object. Raw columns are
/// kept verbatim so no stored field is hidden.
fn with_camel_aliases(mut row: Value) -> Value {
    let Some(map) = row.as_object().cloned() else {
        return row;
    };
    let mut out = map.clone();
    for (key, value) in &map {
        let camel = snake_to_camel(key);
        if camel != *key {
            out.insert(camel, value.clone());
        }
    }
    if map.contains_key("location_kind") {
        let text = |key: &str| map.get(key).cloned().unwrap_or(Value::Null);
        out.insert(
            "location".to_owned(),
            json!({
                "kind": text("location_kind"),
                "path": text("location_path"),
                "distro": text("location_distro"),
                "linuxPath": text("location_linux_path"),
                "uncPath": text("location_unc_path"),
            }),
        );
    }
    row = Value::Object(out);
    row
}

fn snake_to_camel(key: &str) -> String {
    let mut out = String::with_capacity(key.len());
    let mut upper_next = false;
    for ch in key.chars() {
        if ch == '_' {
            upper_next = true;
        } else if upper_next {
            out.extend(ch.to_uppercase());
            upper_next = false;
        } else {
            out.push(ch);
        }
    }
    out
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn embedded_round_trip_through_writer_ops() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open embedded db");
        assert_eq!(db.schema_version(), 84);
        db.execute_op(
            "upsert_project",
            &json!({ "project": {"id": "p1", "name": "P", "location": {"kind": "posix", "path": "/tmp/p1"}, "createdAt": "2026-01-01T00:00:00.000Z"}, "sortOrder": 0 }),
        )
        .expect("upsert project");
        db.execute_op(
            "upsert_thread",
            &json!({ "thread": {"id": "t1", "projectId": "p1", "title": "Needle thread", "agentKind": "claude", "config": {"model": "m"}, "status": "inactive", "attention": "none", "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z"}, "sortOrder": 0 }),
        )
        .expect("upsert thread");
        let snapshot = db.snapshot().expect("snapshot");
        assert_eq!(snapshot["projects"][0]["name"], "P");
        assert_eq!(snapshot["threads"][0]["title"], "Needle thread");
        assert_eq!(snapshot["threads"][0]["projectId"], "p1");
        let found = db.search_conversations("Needle").expect("search");
        assert_eq!(found["count"], 1);
        assert!(db.thread_exists("t1"));
        let history = db
            .thread_history("t1")
            .expect("history")
            .expect("thread row");
        assert_eq!(history["thread"]["title"], "Needle thread");
        assert!(
            db.thread_history("missing")
                .expect("missing history")
                .is_none()
        );
        db.clean_shutdown();
    }

    #[test]
    fn search_requires_a_query_and_applies_a_bounded_limit() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open embedded db");
        db.execute_op(
            "upsert_project",
            &json!({ "project": {"id": "p1", "name": "P", "location": {"kind": "posix", "path": "/tmp/p1"}, "createdAt": "2026-01-01T00:00:00.000Z"}, "sortOrder": 0 }),
        )
        .expect("upsert project");
        for index in 0..55 {
            db.execute_op(
                "upsert_thread",
                &json!({
                    "thread": {
                        "id": format!("t{index:03}"),
                        "projectId": "p1",
                        "title": format!("Needle {index}"),
                        "agentKind": "claude",
                        "config": {"model": "m"},
                        "status": "inactive",
                        "attention": "none",
                        "createdAt": "2026-01-01T00:00:00.000Z",
                        "updatedAt": "2026-01-01T00:00:00.000Z",
                    },
                    "sortOrder": index,
                }),
            )
            .expect("upsert thread");
        }
        // Empty and whitespace-only queries never dump the database.
        assert!(db.search_conversations("").is_err());
        assert!(db.search_conversations("   ").is_err());
        let found = db.search_conversations("Needle").expect("search");
        let results = found["results"].as_array().expect("results");
        assert_eq!(results.len(), SEARCH_LIMIT);
        assert_eq!(found["count"], SEARCH_LIMIT);
        let ids: Vec<&str> = results
            .iter()
            .map(|hit| hit["threadId"].as_str().expect("thread id"))
            .collect();
        assert_eq!(ids.first().copied(), Some("t000"));
        assert_eq!(ids.last().copied(), Some("t049"));
        assert!(ids.windows(2).all(|pair| pair[0] < pair[1]), "{ids:?}");
        db.clean_shutdown();
    }
}
