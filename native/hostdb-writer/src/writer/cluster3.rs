//! Cluster 3 write operations: the `memory_*` tables, mirroring
//! `src/host/db/memoryStore.ts` row-for-row. Nested payloads arrive under
//! `entry` / `tombstone` / `candidate` / `suggestion` / `run`, or flat in
//! `params`.

use rusqlite::{Connection, params};
use serde_json::{Map, Value};

use super::{
    OpResult, bool_to_int, failed, now_iso, opt_str_value, req_str, sql_failed, str_field,
};

pub fn execute(conn: &Connection, op: &str, params: &Value) -> Option<OpResult<Value>> {
    match op {
        "upsert_memory_entry" => Some(op_upsert_entry(conn, params)),
        "delete_memory_entry" => Some(op_delete_entry(conn, params)),
        "upsert_memory_tombstone" => Some(op_upsert_tombstone(conn, params)),
        "touch_memory_entries" => Some(op_touch_entries(conn, params)),
        "insert_memory_candidate" => Some(op_insert_candidate(conn, params)),
        "set_memory_candidate_status" => Some(op_set_candidate_status(conn, params)),
        "spool_memory_capture" => Some(op_spool_capture(conn, params)),
        "delete_memory_spool" => Some(op_delete_spool(conn, params)),
        "set_memory_thread_state" => Some(op_set_thread_state(conn, params)),
        "set_memory_meta" => Some(op_set_meta(conn, params)),
        "start_memory_capture" => Some(op_start_capture(conn, params)),
        "insert_memory_dream_run" => Some(op_insert_dream_run(conn, params)),
        "mark_memory_dream_undone" => Some(op_mark_dream_undone(conn, params)),
        "upsert_memory_suggestion" => Some(op_upsert_suggestion(conn, params)),
        "delete_memory_suggestion" => Some(op_delete_suggestion(conn, params)),
        _ => None,
    }
}

#[allow(elided_lifetimes_in_paths)]
fn nested<'a>(params: &'a Value, key: &str) -> OpResult<&'a Map<String, Value>> {
    match params.get(key) {
        Some(value) => value
            .as_object()
            .ok_or_else(|| failed(format!("params.{key} must be an object"))),
        None => params
            .as_object()
            .ok_or_else(|| failed("params must be an object")),
    }
}

fn text_field(map: &Map<String, Value>, key: &str) -> String {
    str_field(map, key).unwrap_or("").to_string()
}

fn upsert_tombstone_row(
    conn: &Connection,
    id: &str,
    scope: &str,
    project_id: Option<String>,
    repo_key: Option<String>,
    deleted_at: &str,
) -> OpResult<()> {
    conn.execute(
        "INSERT INTO memory_tombstones (id, scope, project_id, repo_key, deleted_at) \
         VALUES (?, ?, ?, ?, ?) \
         ON CONFLICT(id) DO UPDATE SET \
           scope = excluded.scope, \
           project_id = excluded.project_id, \
           repo_key = COALESCE(excluded.repo_key, memory_tombstones.repo_key), \
           deleted_at = CASE \
             WHEN excluded.deleted_at > memory_tombstones.deleted_at \
               THEN excluded.deleted_at ELSE memory_tombstones.deleted_at END",
        params![id, scope, project_id, repo_key, deleted_at],
    )
    .map_err(sql_failed)?;
    Ok(())
}

fn op_upsert_entry(conn: &Connection, params: &Value) -> OpResult<Value> {
    let entry = nested(params, "entry")?;
    let id = text_field(entry, "id");
    let updated_at = text_field(entry, "updatedAt");
    conn.execute(
        "INSERT INTO memory_entries (\
           id, scope, project_id, repo_key, category, summary, body, confidence, polarity, quote, \
           locked_by_user, pinned, archived, usage_count, last_used_at, created_at, updated_at, source) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
         ON CONFLICT(id) DO UPDATE SET \
           scope = excluded.scope, \
           project_id = excluded.project_id, \
           repo_key = COALESCE(excluded.repo_key, memory_entries.repo_key), \
           category = excluded.category, \
           summary = excluded.summary, \
           body = excluded.body, \
           confidence = excluded.confidence, \
           polarity = excluded.polarity, \
           quote = excluded.quote, \
           locked_by_user = excluded.locked_by_user, \
           pinned = excluded.pinned, \
           archived = excluded.archived, \
           usage_count = excluded.usage_count, \
           last_used_at = excluded.last_used_at, \
           updated_at = excluded.updated_at, \
           source = excluded.source",
        params![
            id,
            text_field(entry, "scope"),
            opt_str_value(entry.get("projectId")),
            opt_str_value(entry.get("repoKey")),
            text_field(entry, "category"),
            text_field(entry, "summary"),
            text_field(entry, "body"),
            entry.get("confidence").and_then(Value::as_f64).unwrap_or(0.0),
            text_field(entry, "polarity"),
            opt_str_value(entry.get("quote")),
            bool_to_int(entry.get("lockedByUser")),
            bool_to_int(entry.get("pinned")),
            bool_to_int(entry.get("archived")),
            entry.get("usageCount").and_then(Value::as_i64).unwrap_or(0),
            opt_str_value(entry.get("lastUsedAt")),
            text_field(entry, "createdAt"),
            updated_at,
            text_field(entry, "source"),
        ],
    )
    .map_err(sql_failed)?;
    conn.execute(
        "DELETE FROM memory_tombstones WHERE id = ? AND deleted_at <= ?",
        params![id, updated_at],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_delete_entry(conn: &Connection, params: &Value) -> OpResult<Value> {
    let id = req_str(params, "id")?;
    let deleted_at = params
        .get("deletedAt")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(now_iso);
    let record = params
        .get("recordTombstone")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    if record {
        let existing: Option<(String, Option<String>, Option<String>)> = tx
            .query_row(
                "SELECT scope, project_id, repo_key FROM memory_entries WHERE id = ?",
                [&id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .ok();
        if let Some((scope, project_id, repo_key)) = existing {
            upsert_tombstone_row(&tx, &id, &scope, project_id, repo_key, &deleted_at)?;
        }
    }
    tx.execute("DELETE FROM memory_entries WHERE id = ?", [&id])
        .map_err(sql_failed)?;
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_upsert_tombstone(conn: &Connection, params: &Value) -> OpResult<Value> {
    let tombstone = nested(params, "tombstone")?;
    upsert_tombstone_row(
        conn,
        &text_field(tombstone, "id"),
        &text_field(tombstone, "scope"),
        opt_str_value(tombstone.get("projectId")),
        opt_str_value(tombstone.get("repoKey")),
        &text_field(tombstone, "deletedAt"),
    )?;
    Ok(Value::Null)
}

fn op_touch_entries(conn: &Connection, params: &Value) -> OpResult<Value> {
    let at = req_str(params, "at")?;
    let ids = super::params_string_array(params, "ids")?;
    if ids.is_empty() {
        return Ok(Value::Null);
    }
    let placeholders = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    let sql = format!(
        "UPDATE memory_entries SET usage_count = usage_count + 1, last_used_at = ? \
         WHERE id IN ({placeholders})"
    );
    let mut bind: Vec<Value> = vec![Value::String(at)];
    bind.extend(ids.into_iter().map(Value::String));
    conn.execute(
        &sql,
        rusqlite::params_from_iter(bind.iter().map(|value| value.as_str().unwrap_or(""))),
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_insert_candidate(conn: &Connection, params: &Value) -> OpResult<Value> {
    let candidate = nested(params, "candidate")?;
    conn.execute(
        "INSERT INTO memory_candidates (\
           id, thread_id, project_id, scope, category, statement, quote, polarity, \
           confidence, explicit, status, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            text_field(candidate, "id"),
            opt_str_value(candidate.get("threadId")),
            opt_str_value(candidate.get("projectId")),
            text_field(candidate, "scope"),
            text_field(candidate, "category"),
            text_field(candidate, "statement"),
            opt_str_value(candidate.get("quote")),
            text_field(candidate, "polarity"),
            candidate
                .get("confidence")
                .and_then(Value::as_f64)
                .unwrap_or(0.0),
            bool_to_int(candidate.get("explicit")),
            text_field(candidate, "status"),
            text_field(candidate, "createdAt"),
        ],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_set_candidate_status(conn: &Connection, params: &Value) -> OpResult<Value> {
    let id = req_str(params, "id")?;
    let status = req_str(params, "status")?;
    conn.execute(
        "UPDATE memory_candidates SET status = ? WHERE id = ?",
        params![status, id],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_spool_capture(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let created_at = req_str(params, "createdAt")?;
    let text = req_str(params, "text")?;
    let id = params
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    conn.execute(
        "INSERT INTO memory_capture_spool (id, thread_id, project_id, text, created_at) \
         VALUES (?, ?, ?, ?, ?)",
        params![
            id,
            thread_id,
            opt_str_value(params.get("projectId")),
            text,
            created_at
        ],
    )
    .map_err(sql_failed)?;
    Ok(serde_json::json!({"id": id}))
}

fn op_delete_spool(conn: &Connection, params: &Value) -> OpResult<Value> {
    let id = req_str(params, "id")?;
    conn.execute("DELETE FROM memory_capture_spool WHERE id = ?", [&id])
        .map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_set_thread_state(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let updated_at = req_str(params, "updatedAt")?;
    let current: (String, i64, Option<String>) = conn
        .query_row(
            "SELECT mode, last_item_position, next_attempt_at FROM memory_thread_state \
             WHERE thread_id = ?",
            [&thread_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap_or_else(|_| ("learn".to_string(), -1, None));
    let mode = params
        .get("mode")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or(current.0);
    let cursor = params
        .get("cursor")
        .and_then(Value::as_i64)
        .unwrap_or(current.1);
    let next_attempt: Option<String> = match params.get("nextAttemptAt") {
        None => current.2,
        Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text.clone()),
        Some(_) => current.2,
    };
    conn.execute(
        "INSERT INTO memory_thread_state (thread_id, mode, last_item_position, next_attempt_at, updated_at) \
         VALUES (?, ?, ?, ?, ?) \
         ON CONFLICT(thread_id) DO UPDATE SET \
           mode = excluded.mode, \
           last_item_position = excluded.last_item_position, \
           next_attempt_at = excluded.next_attempt_at, \
           updated_at = excluded.updated_at",
        params![thread_id, mode, cursor, next_attempt, updated_at],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_set_meta(conn: &Connection, params: &Value) -> OpResult<Value> {
    let key = req_str(params, "key")?;
    let value = req_str(params, "value")?;
    conn.execute(
        "INSERT INTO memory_meta (key, value) VALUES (?, ?) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_start_capture(conn: &Connection, params: &Value) -> OpResult<Value> {
    let now = req_str(params, "now")?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    tx.execute(
        "INSERT INTO memory_thread_state (thread_id, mode, last_item_position, updated_at) \
         SELECT thread_id, 'learn', MAX(position), ? FROM thread_runtime_items \
         WHERE parent_item_id IS NULL AND type IN ('user_message', 'assistant_message') \
         GROUP BY thread_id \
         ON CONFLICT(thread_id) DO UPDATE SET \
           last_item_position = MAX(last_item_position, excluded.last_item_position), \
           next_attempt_at = NULL, \
           updated_at = excluded.updated_at",
        [&now],
    )
    .map_err(sql_failed)?;
    tx.execute(
        "INSERT INTO memory_meta (key, value) VALUES ('captureCutoffAt', ?) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [&now],
    )
    .map_err(sql_failed)?;
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_insert_dream_run(conn: &Connection, params: &Value) -> OpResult<Value> {
    let run = nested(params, "run")?;
    conn.execute(
        "INSERT INTO memory_dream_runs (id, scope_key, started_at, finished_at, report_json, undo_json, undone) \
         VALUES (?, 'all', ?, ?, ?, ?, ?)",
        params![
            text_field(run, "id"),
            text_field(run, "startedAt"),
            opt_str_value(run.get("finishedAt")),
            text_field(run, "report"),
            opt_str_value(run.get("undo")),
            bool_to_int(run.get("undone")),
        ],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_mark_dream_undone(conn: &Connection, params: &Value) -> OpResult<Value> {
    let id = req_str(params, "id")?;
    conn.execute(
        "UPDATE memory_dream_runs SET undone = 1 WHERE id = ?",
        [&id],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_upsert_suggestion(conn: &Connection, params: &Value) -> OpResult<Value> {
    let suggestion = nested(params, "suggestion")?;
    conn.execute(
        "INSERT INTO memory_skill_suggestions (\
           id, project_id, name, description, body, scope, availability, why, status, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
         ON CONFLICT(id) DO UPDATE SET \
           name = excluded.name, \
           description = excluded.description, \
           body = excluded.body, \
           scope = excluded.scope, \
           availability = excluded.availability, \
           status = excluded.status, \
           updated_at = excluded.updated_at",
        params![
            text_field(suggestion, "id"),
            opt_str_value(suggestion.get("projectId")),
            text_field(suggestion, "name"),
            text_field(suggestion, "description"),
            text_field(suggestion, "body"),
            text_field(suggestion, "scope"),
            text_field(suggestion, "availability"),
            text_field(suggestion, "why"),
            text_field(suggestion, "status"),
            text_field(suggestion, "createdAt"),
            text_field(suggestion, "updatedAt"),
        ],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_delete_suggestion(conn: &Connection, params: &Value) -> OpResult<Value> {
    let id = req_str(params, "id")?;
    conn.execute("DELETE FROM memory_skill_suggestions WHERE id = ?", [&id])
        .map_err(sql_failed)?;
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::run_database_migrations;

    fn migrated_memory_db() -> Result<Connection, String> {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        conn.pragma_update(None, "foreign_keys", "ON")
            .map_err(|e| e.to_string())?;
        conn.execute_batch(crate::base_schema::BASE_SCHEMA_DDL)
            .map_err(|e| e.to_string())?;
        run_database_migrations(&conn, 0)?;
        Ok(conn)
    }

    fn op(conn: &Connection, name: &str, params: Value) -> Result<Value, String> {
        super::super::execute_op(conn, name, &params).map_err(|e| e.message)
    }

    #[test]
    fn memory_entry_candidate_and_meta_round_trip() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        op(
            &conn,
            "upsert_memory_entry",
            serde_json::json!({"entry": {
                "id": "m1", "scope": "global", "projectId": null, "repoKey": null,
                "category": "fact", "summary": "s", "body": "b", "confidence": 0.5,
                "polarity": "positive", "quote": null, "lockedByUser": false,
                "pinned": true, "archived": false, "usageCount": 0, "lastUsedAt": null,
                "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z",
                "source": "manual"
            }}),
        )?;
        op(
            &conn,
            "touch_memory_entries",
            serde_json::json!({"ids": ["m1"], "at": "2026-02-01T00:00:00.000Z"}),
        )?;
        let count: i64 = conn
            .query_row(
                "SELECT usage_count FROM memory_entries WHERE id = 'm1'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(count, 1);
        op(
            &conn,
            "delete_memory_entry",
            serde_json::json!({"id": "m1", "deletedAt": "2026-03-01T00:00:00.000Z"}),
        )?;
        let tombstones: i64 = conn
            .query_row("SELECT count(*) FROM memory_tombstones", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        assert_eq!(tombstones, 1);
        op(
            &conn,
            "set_memory_meta",
            serde_json::json!({"key": "k", "value": "v"}),
        )?;
        Ok(())
    }
}
