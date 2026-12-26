//! Cluster 3 write operations: the `memory_*` tables, mirroring
//! `src/host/db/memoryStore.ts` row-for-row. Nested payloads arrive under
//! `entry` / `tombstone` / `candidate` / `suggestion` / `run`, or flat in
//! `params`.

mod memory;
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::{Map, Value};

use super::{
    OpResult, bool_to_int, failed, now_iso, opt_str_value, req_str, sql_failed, str_field,
};

pub fn execute(conn: &Connection, op: &str, params: &Value) -> Option<OpResult<Value>> {
    match op {
        "edit_memory_catalog" => Some(atomic(conn, |tx| memory::edit_catalog(tx, params))),
        "save_user_memory" => Some(atomic(conn, |tx| memory::save_user(tx, params))),
        "capture_memory" => Some(atomic(conn, |tx| memory::capture(tx, params))),
        "consolidate_memory" => Some(atomic(conn, |tx| memory::dream(tx, params))),
        "preclean_memory_dream" => Some(atomic(conn, |tx| memory::preclean(tx, params))),
        "undo_memory_dream" => Some(atomic(conn, |tx| memory::undo(tx, params))),
        "sync_memory" => Some(atomic(conn, |tx| memory::sync(tx, params))),
        "read_memory_dream_schedule" => Some(memory::schedule(conn)),
        "read_memory_dream_buckets" => Some(memory::buckets(conn, params)),
        "read_memory_dream_context" => Some(memory::context(conn, params)),
        "read_memory_capture_hints" => Some(memory::capture_hints(conn, params)),
        "read_memory_capture_slice" => Some(memory::next_slice(conn, params)),
        "read_memory_spool" => Some(memory::spool(conn)),
        "read_memory_project_ids" => Some(memory::projects(conn)),
        "read_memory_status" => Some(memory::status(conn, params)),
        "read_memory_suggestions" => Some(memory::suggestions(conn, params)),
        "read_memory_thread_mode" => Some(memory::thread_mode(conn, params)),
        "analyze_memory_observations" => Some(memory::analyze(params)),
        "read_launch_memory" => Some(memory::launch(conn, params)),
        "read_memory_entries" => Some(memory::list(conn, params)),
        "upsert_memory_entry" => Some(atomic(conn, |tx| op_upsert_entry(tx, params))),
        "delete_memory_entry" => Some(atomic(conn, |tx| op_delete_entry(tx, params))),
        "upsert_memory_tombstone" => Some(op_upsert_tombstone(conn, params)),
        "touch_memory_entries" => Some(op_touch_entries(conn, params)),
        "insert_memory_candidate" => Some(op_insert_candidate(conn, params)),
        "set_memory_candidate_status" => Some(op_set_candidate_status(conn, params)),
        "spool_memory_capture" => Some(op_spool_capture(conn, params)),
        "delete_memory_spool" => Some(op_delete_spool(conn, params)),
        "set_memory_thread_state" => Some(atomic(conn, |tx| op_set_thread_state(tx, params))),
        "set_memory_meta" => Some(op_set_meta(conn, params)),
        "start_memory_capture" => Some(op_start_capture(conn, params)),
        "insert_memory_dream_run" => Some(op_insert_dream_run(conn, params)),
        "mark_memory_dream_undone" => Some(op_mark_dream_undone(conn, params)),
        "upsert_memory_suggestion" => Some(op_upsert_suggestion(conn, params)),
        "delete_memory_suggestion" => Some(op_delete_suggestion(conn, params)),
        _ => None,
    }
}

fn atomic(
    conn: &Connection,
    apply: impl FnOnce(&Connection) -> OpResult<Value>,
) -> OpResult<Value> {
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    let result = apply(&tx)?;
    tx.commit().map_err(sql_failed)?;
    Ok(result)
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
    if record {
        let existing: Option<(String, Option<String>, Option<String>)> = conn
            .query_row(
                "SELECT scope, project_id, repo_key FROM memory_entries WHERE id = ?",
                [&id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(sql_failed)?;
        if let Some((scope, project_id, repo_key)) = existing {
            upsert_tombstone_row(conn, &id, &scope, project_id, repo_key, &deleted_at)?;
        }
    }
    conn.execute("DELETE FROM memory_entries WHERE id = ?", [&id])
        .map_err(sql_failed)?;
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

pub(super) fn spool_deletions(db: &Connection, input: &Value, deleted: &[String]) -> OpResult<()> {
    memory::spool_deletions(db, input, deleted)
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
        .optional()
        .map_err(sql_failed)?
        .unwrap_or_else(|| ("learn".to_string(), -1, None));
    if let Some(cursor) = params.get("expectedCursor")
        && (cursor.as_i64() != Some(current.1)
            || current.0 != "learn"
            || !conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM threads WHERE id=?)",
                    [&thread_id],
                    |row| row.get::<_, bool>(0),
                )
                .map_err(sql_failed)?)
    {
        return Ok(Value::Null);
    }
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
    if params["onlyIfMissing"] == Value::Bool(true) && tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM memory_meta WHERE key='captureCutoffAt' AND value!='')",[],|r|r.get::<_,bool>(0)
    ).map_err(sql_failed)? {return Ok(Value::Null);}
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
    fn capture_slice_limits_are_applied_before_transport() -> Result<(), String> {
        use serde_json::json;
        let db = migrated_memory_db()?;
        db.execute_batch("INSERT INTO projects(id,name,location_kind,created_at) VALUES('p','project','posix','2026-01-01');
          INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at,done)
          VALUES('t','p','Title','test','{}','idle','none','2026-01-01','2026-01-01',1);").map_err(|e|e.to_string())?;
        for (index, text) in ["hello", "🦀", "unread"].iter().enumerate() {
            db.execute(
                "INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload)
               VALUES('t',?1,?2,'user_message','completed',?3)",
                (index.to_string(), index as i64, text),
            )
            .map_err(|e| e.to_string())?;
        }
        let read = |bytes| {
            op(
                &db,
                "read_memory_capture_slice",
                json!({"after":"","nowMs":0,"settleMs":null,"remainingRows":500,"remainingBytes":bytes}),
            )
        };
        let first = read(40)?;
        assert_eq!(first["cursor"], 0);
        assert_eq!(first["bytes"], 21);
        assert_eq!(read(41)?["cursor"], 1);
        assert_eq!(read(1)?, Value::Null);
        db.execute(
            "UPDATE thread_runtime_items SET payload=printf('%.*c',2097153,'x') WHERE position=0",
            [],
        )
        .map_err(|e| e.to_string())?;
        let oversized = read(2097152)?;
        assert_eq!(oversized["cursor"], 0);
        assert_eq!(oversized["text"], "");
        op(
            &db,
            "set_memory_meta",
            json!({"key":"captureCutoffAt","value":"2026-01-02T00:00:00Z"}),
        )?;
        let historical = read(200)?;
        assert_eq!(historical["cursor"], 2);
        assert_eq!(historical["text"], "");
        op(
            &db,
            "set_memory_thread_state",
            json!({"threadId":"t","mode":"incognito","updatedAt":"x"}),
        )?;
        assert_eq!(read(1000)?, Value::Null);
        Ok(())
    }

    #[test]
    fn stale_model_result_cannot_restore_deleted_content() -> Result<(), String> {
        use serde_json::json;
        let db = migrated_memory_db()?;
        let saved = op(
            &db,
            "save_user_memory",
            json!({
                "scope":"global","category":"user","summary":"Prefer tests",
                "body":"Prefer tests","polarity":"positive","pinned":false,"now":"1"
            }),
        )?;
        let review = op(&db, "read_memory_dream_context", json!({}))?;
        assert_eq!(review["existing"][0]["id"], saved["id"]);
        op(
            &db,
            "delete_memory_entry",
            json!({"id":saved["id"],"deletedAt":"2"}),
        )?;
        let error = op(
            &db,
            "consolidate_memory",
            json!({
                "runId":"d","now":"3","projectRepoKeys":{},"revision":review["revision"],
                "consolidated":[{"scope":"global","category":"user","statement":"Prefer tests",
                    "explicit":true,"polarity":"positive"}],
                "retireIds":[],"reviewedCandidateIds":[],"suggestSkills":false,
                "skillThreshold":3,"archiveUnusedDays":0
            }),
        )
        .err()
        .ok_or("accepted late model response")?;
        assert!(error.contains("changed during consolidation"));
        assert_eq!(op(&db, "read_memory_entries", json!({}))?, json!([]));
        Ok(())
    }

    #[test]
    fn rejected_capture_preserves_spool_and_replay_cannot_duplicate() -> Result<(), String> {
        use serde_json::json;
        let conn = migrated_memory_db()?;
        op(
            &conn,
            "spool_memory_capture",
            json!({"id":"q","threadId":"t","text":"always test","createdAt":"now"}),
        )?;
        let capture = json!({"origin":"spool","spoolId":"q","threadId":"t","now":"now","observations":[{"scope":"global","category":"user","statement":"always test","explicit":true,"polarity":"positive"}]});
        conn.execute_batch("CREATE TRIGGER reject BEFORE INSERT ON memory_entries BEGIN SELECT RAISE(ABORT,'refused'); END;").map_err(|e|e.to_string())?;
        assert!(op(&conn, "capture_memory", capture.clone()).is_err());
        conn.execute_batch("DROP TRIGGER reject")
            .map_err(|e| e.to_string())?;
        assert_eq!(op(&conn, "capture_memory", capture.clone())?, json!(true));
        assert_eq!(op(&conn, "capture_memory", capture)?, json!(false));
        assert_eq!(
            op(&conn, "read_memory_entries", json!({}))?
                .as_array()
                .map(Vec::len),
            Some(1)
        );
        Ok(())
    }

    #[test]
    fn capture_caps_bursts_and_deduplicates_near_duplicates() -> Result<(), String> {
        use serde_json::json;
        let conn = migrated_memory_db()?;
        op(
            &conn,
            "spool_memory_capture",
            json!({"id":"q1","threadId":"t","text":"notes","createdAt":"2026-12-25T00:00:00Z"}),
        )?;
        let statements = [
            "Prefer bun over npm for workspace scripts.",
            "Keep cargo builds capped to four parallel jobs.",
            "Run swift format before committing native iOS changes.",
            "Validate gradle unit tests after editing Android views.",
            "Start local postgres container on port 5439.",
            "Configure redis eviction policy to allkeys-lru locally.",
            "Use nginx upstream keepalive for local proxy benchmarks.",
            "Mount docker cache volumes read-only during CI dry runs.",
        ];
        let observations: Vec<Value> = statements
            .iter()
            .map(|statement| {
                json!({
                    "scope":"global","category":"feedback",
                    "statement": statement,
                    "polarity":"positive","explicit":true
                })
            })
            .collect();
        assert_eq!(
            op(
                &conn,
                "capture_memory",
                json!({"origin":"spool","spoolId":"q1","threadId":"t","now":"2026-12-25T00:00:00Z","observations":observations})
            )?,
            json!(true)
        );
        // Capped to MAX_OBSERVATIONS_PER_CAPTURE (5): 3 immediate active
        // promotions plus 2 staged as pending candidates for Dream.
        assert_eq!(
            op(&conn, "read_memory_entries", json!({}))?
                .as_array()
                .map(Vec::len),
            Some(3)
        );
        let staged_pending: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM memory_candidates WHERE status='pending'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(staged_pending, 2);

        // A near-duplicate paraphrase reinforces rather than creating a second row.
        op(
            &conn,
            "spool_memory_capture",
            json!({"id":"q2","threadId":"t2","text":"notes","createdAt":"2026-12-25T00:01:00Z"}),
        )?;
        op(
            &conn,
            "capture_memory",
            json!({
                "origin":"spool","spoolId":"q2","threadId":"t2","now":"2026-12-25T00:01:00Z",
                "observations":[
                    {"scope":"global","category":"feedback","statement":"Do not commit, push, or open a PR until the user explicitly asks.","polarity":"negative","explicit":true}
                ]
            }),
        )?;
        op(
            &conn,
            "spool_memory_capture",
            json!({"id":"q3","threadId":"t3","text":"notes","createdAt":"2026-12-25T00:02:00Z"}),
        )?;
        op(
            &conn,
            "capture_memory",
            json!({
                "origin":"spool","spoolId":"q3","threadId":"t3","now":"2026-12-25T00:02:00Z",
                "observations":[
                    {"scope":"global","category":"feedback","statement":"Do not commit, push, or open a PR until the user explicitly says so.","polarity":"negative","explicit":true}
                ]
            }),
        )?;
        assert_eq!(
            op(&conn, "read_memory_entries", json!({}))?
                .as_array()
                .map(Vec::len),
            Some(4)
        );

        // Compatible polarity ("fact" vs existing "positive") reinforces instead of
        // falsely staging a conflict, while an actual negative reversal on the same
        // topic stages a conflict (and a different numeric port does not).
        op(
            &conn,
            "spool_memory_capture",
            json!({"id":"q4","threadId":"t4","text":"notes","createdAt":"2026-12-25T00:03:00Z"}),
        )?;
        op(
            &conn,
            "capture_memory",
            json!({
                "origin":"spool","spoolId":"q4","threadId":"t4","now":"2026-12-25T00:03:00Z",
                "observations":[
                    {"scope":"global","category":"feedback","statement":"Prefer bun over npm for workspace scripts.","polarity":"fact","explicit":true},
                    {"scope":"global","category":"feedback","statement":"Always listen on port 3000 for local preview servers.","polarity":"positive","explicit":true}
                ]
            }),
        )?;
        let conflicts_after_fact: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM memory_candidates WHERE status='conflict'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(conflicts_after_fact, 0);

        op(
            &conn,
            "spool_memory_capture",
            json!({"id":"q5","threadId":"t5","text":"notes","createdAt":"2026-12-25T00:04:00Z"}),
        )?;
        op(
            &conn,
            "capture_memory",
            json!({
                "origin":"spool","spoolId":"q5","threadId":"t5","now":"2026-12-25T00:04:00Z",
                "observations":[
                    {"scope":"global","category":"feedback","statement":"Never listen on port 4000 for local preview servers.","polarity":"negative","explicit":true},
                    {"scope":"global","category":"feedback","statement":"Never prefer bun over npm for workspace scripts.","polarity":"negative","explicit":true}
                ]
            }),
        )?;
        let conflict_statements: Vec<String> = conn
            .prepare("SELECT statement FROM memory_candidates WHERE status='conflict'")
            .map_err(|e| e.to_string())?
            .query_map([], |r| r.get(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        assert_eq!(
            conflict_statements,
            vec!["Never prefer bun over npm for workspace scripts."]
        );
        Ok(())
    }

    #[test]
    fn scoped_dream_buckets_separate_projects_backfill_repo_orphans_and_undo_multi_batch()
    -> Result<(), String> {
        use serde_json::json;
        let conn = migrated_memory_db()?;
        conn.execute_batch(
            "INSERT INTO projects(id,name,location_kind,created_at) VALUES ('p1','App','posix','2026-01-01'), ('p2','Other','posix','2026-01-01')",
        )
        .map_err(|e| e.to_string())?;
        // Orphaned synced row (projectId=NULL, repoKey set) should land in p1's bucket.
        for (id, scope, pid, rk, summary, src, locked) in [
            (
                "g-lock",
                "global",
                None,
                None,
                "Always show screenshots",
                "user",
                true,
            ),
            (
                "g1",
                "global",
                None,
                None,
                "PC has RTX 5080 GPU and Ryzen 9800X3D",
                "dream",
                false,
            ),
            (
                "g2",
                "global",
                None,
                None,
                "Machine has Ryzen 9800X3D and RTX 5080 GPU",
                "learned",
                false,
            ),
            (
                "p1-a",
                "project",
                Some("p1"),
                Some("repo/app"),
                "Orphan sibling note A about widgets",
                "learned",
                false,
            ),
            (
                "p1-orphan",
                "project",
                None,
                Some("repo/app"),
                "Orphan synced note B about widgets",
                "learned",
                false,
            ),
            (
                "p2-a",
                "project",
                Some("p2"),
                Some("repo/other"),
                "Other repo note",
                "learned",
                false,
            ),
        ] {
            op(
                &conn,
                "upsert_memory_entry",
                json!({"entry": {
                    "id": id, "scope": scope, "projectId": pid, "repoKey": rk,
                    "category": if scope == "global" { "user" } else { "project" },
                    "summary": summary, "body": summary, "confidence": 0.75,
                    "polarity": "fact", "quote": null, "lockedByUser": locked,
                    "pinned": locked, "archived": false, "usageCount": 0,
                    "lastUsedAt": null, "createdAt": "2026-12-20T00:00:00Z",
                    "updatedAt": "2026-12-20T00:00:00Z", "source": src,
                }}),
            )?;
        }
        let repo_keys = json!({"p1": "repo/app", "p2": "repo/other"});
        let buckets = op(
            &conn,
            "read_memory_dream_buckets",
            json!({"projectRepoKeys": repo_keys}),
        )?;
        let buckets = buckets.as_array().ok_or("buckets array")?;
        let p1_bucket = buckets
            .iter()
            .find(|b| b["repoKey"] == "repo/app")
            .ok_or("missing p1 bucket")?;
        assert_eq!(p1_bucket["projectId"], "p1");
        assert_eq!(p1_bucket["editableCount"], 2);
        assert_eq!(p1_bucket["learnedCount"], 2);

        // Fetch p1 context; edit p2 concurrently; p1 commit STILL succeeds because revision is bucket-scoped!
        let p1_ctx = op(
            &conn,
            "read_memory_dream_context",
            json!({"bucket": {"scope":"project","projectId":"p1","repoKey":"repo/app"}, "projectRepoKeys": repo_keys}),
        )?;
        assert_eq!(p1_ctx["existing"].as_array().map(Vec::len), Some(2));
        op(
            &conn,
            "delete_memory_entry",
            json!({"id": "p2-a", "deletedAt": "2026-12-25T00:00:01Z"}),
        )?;

        let run_id = "multi-batch-run";
        let batch1 = op(
            &conn,
            "consolidate_memory",
            json!({
                "runId": run_id, "now": "2026-12-25T00:00:00Z", "projectRepoKeys": repo_keys,
                "revision": p1_ctx["revision"],
                "bucket": {"scope":"project","projectId":"p1","repoKey":"repo/app"},
                "modelReview": true, "appendRun": false, "expireUnused": false,
                "consolidated": [{"scope":"project","category":"project","statement":"Consolidated widget rule.","polarity":"fact","explicit":false}],
                "retireIds": ["p1-a", "p1-orphan"], "reviewedCandidateIds": [],
                "suggestSkills": false, "skillThreshold": 3, "archiveUnusedDays": 0
            }),
        )?;
        assert_eq!(batch1["promoted"], 1);
        assert_eq!(batch1["retired"], 2);

        // Second batch appends into the SAME Dream run for global bucket.
        let g_ctx = op(
            &conn,
            "read_memory_dream_context",
            json!({"bucket": {"scope":"global"}, "projectRepoKeys": repo_keys}),
        )?;
        assert_eq!(g_ctx["protected"].as_array().map(Vec::len), Some(1));
        assert_eq!(g_ctx["existing"].as_array().map(Vec::len), Some(2));
        let batch2 = op(
            &conn,
            "consolidate_memory",
            json!({
                "runId": run_id, "now": "2026-12-25T00:00:05Z", "projectRepoKeys": repo_keys,
                "revision": g_ctx["revision"],
                "bucket": {"scope":"global"},
                "modelReview": true, "appendRun": true, "expireUnused": false,
                "consolidated": [], "retireIds": ["g1", "g2"], "reviewedCandidateIds": [],
                "suggestSkills": false, "skillThreshold": 3, "archiveUnusedDays": 0
            }),
        )?;
        assert_eq!(batch2["promoted"], 1);
        assert_eq!(batch2["retired"], 4);

        // One single undo rolls back BOTH batches cleanly!
        assert_eq!(
            op(
                &conn,
                "undo_memory_dream",
                json!({"id": run_id, "now": "2026-12-25T00:01:00Z"})
            )?,
            json!({"ok": true})
        );
        let restored: Vec<String> = op(&conn, "read_memory_entries", json!({}))?
            .as_array()
            .ok_or("entries")?
            .iter()
            .filter_map(|e| e["id"].as_str().map(str::to_owned))
            .collect();
        assert!(restored.contains(&"g1".to_owned()));
        assert!(restored.contains(&"g2".to_owned()));
        assert!(restored.contains(&"p1-a".to_owned()));
        assert!(restored.contains(&"p1-orphan".to_owned()));
        assert_eq!(restored.len(), 5); // g-lock, g1, g2, p1-a, p1-orphan (p2-a was deleted)
        Ok(())
    }

    #[test]
    fn preclean_retires_noise_and_near_duplicates_preserving_protected_and_undo()
    -> Result<(), String> {
        use serde_json::json;
        let conn = migrated_memory_db()?;
        for (id, summary, src, conf, locked) in [
            (
                "prot",
                "Show before/after screenshots for UI changes",
                "user",
                1.0,
                true,
            ),
            (
                "dup-prot",
                "Show before/after screenshots for UI changes!",
                "learned",
                0.75,
                false,
            ),
            (
                "gpu-dream",
                "The user's PC has an AMD Ryzen 7 9800X3D CPU and an NVIDIA RTX 5080 GPU.",
                "dream",
                0.85,
                false,
            ),
            (
                "gpu-dup",
                "The user's machine has an NVIDIA RTX 5080 GPU and an AMD Ryzen 7 9800X3D CPU.",
                "learned",
                0.75,
                false,
            ),
            (
                "noise-qa",
                "Nightly remote QA. Reply exactly REMOTE_OK. Do not use any tools.",
                "learned",
                0.75,
                false,
            ),
            (
                "noise-en",
                "The user communicates in English.",
                "dream",
                0.85,
                false,
            ),
            (
                "good",
                "Prefer root-cause fixes over adapter workarounds.",
                "learned",
                0.75,
                false,
            ),
        ] {
            op(
                &conn,
                "upsert_memory_entry",
                json!({"entry": {
                    "id": id, "scope": "global", "projectId": null, "repoKey": null,
                    "category": "feedback", "summary": summary, "body": summary,
                    "confidence": conf, "polarity": "fact", "quote": null,
                    "lockedByUser": locked, "pinned": locked, "archived": false,
                    "usageCount": 0, "lastUsedAt": null, "createdAt": "2026-12-20T00:00:00Z",
                    "updatedAt": "2026-12-20T00:00:00Z", "source": src,
                }}),
            )?;
        }
        op(
            &conn,
            "insert_memory_candidate",
            json!({"id":"c-dup","scope":"global","statement":"Prefer root-cause fixes over adapter workarounds!","category":"feedback","polarity":"positive","confidence":0.5,"status":"pending","createdAt":"2026-12-21T00:00:00Z"}),
        )?;
        let res = op(
            &conn,
            "preclean_memory_dream",
            json!({"runId":"pre-1","now":"2026-12-25T00:00:00Z","projectRepoKeys":{},"archiveUnusedDays":60}),
        )?;
        assert_eq!(res["changed"], true);
        assert_eq!(res["retired"], 4); // dup-prot, gpu-dup, noise-qa, noise-en
        assert_eq!(res["candidatesCleared"], 1);
        let remaining: Vec<String> = op(&conn, "read_memory_entries", json!({}))?
            .as_array()
            .ok_or("entries")?
            .iter()
            .filter_map(|e| e["id"].as_str().map(str::to_owned))
            .collect();
        assert_eq!(remaining.len(), 3);
        assert!(remaining.contains(&"prot".to_owned()));
        assert!(remaining.contains(&"gpu-dream".to_owned()));
        assert!(remaining.contains(&"good".to_owned()));

        // Undo reverts preclean completely.
        assert_eq!(
            op(
                &conn,
                "undo_memory_dream",
                json!({"id":"pre-1","now":"2026-12-25T00:01:00Z"})
            )?,
            json!({"ok": true})
        );
        assert_eq!(
            op(&conn, "read_memory_entries", json!({}))?
                .as_array()
                .map(Vec::len),
            Some(7)
        );
        Ok(())
    }

    #[test]
    fn failed_dream_or_undo_rolls_back_and_preserves_approved_suggestions() -> Result<(), String> {
        use serde_json::json;
        let conn = migrated_memory_db()?;
        for id in ["a", "b"] {
            op(
                &conn,
                "insert_memory_candidate",
                json!({"id":id,"scope":"global","statement":"Always test","category":"user","polarity":"positive","confidence":0.5,"status":"pending","createdAt":"now"}),
            )?;
        }
        let input = json!({"runId":"dream","now":"2026-12-13T00:00:00.000Z","projectRepoKeys":{},"consolidated":[],"retireIds":[],"reviewedCandidateIds":[],"suggestSkills":true,"skillThreshold":2,"archiveUnusedDays":0});
        let undo = json!({"id":"dream","now":"2026-12-13T00:01:00.000Z"});
        conn.execute_batch("CREATE TRIGGER reject BEFORE INSERT ON memory_meta BEGIN SELECT RAISE(ABORT,'refused'); END;").map_err(|e|e.to_string())?;
        assert!(op(&conn, "consolidate_memory", input.clone()).is_err());
        assert_eq!(op(&conn, "read_memory_entries", json!({}))?, json!([]));
        conn.execute_batch("DROP TRIGGER reject")
            .map_err(|e| e.to_string())?;
        let outcome = op(&conn, "consolidate_memory", input)?;
        assert_eq!(outcome["suggested"], 1);
        assert_eq!(outcome["promoted"], 1);
        conn.execute_batch("UPDATE memory_skill_suggestions SET status='approved'; CREATE TRIGGER reject BEFORE UPDATE ON memory_dream_runs BEGIN SELECT RAISE(ABORT,'refused'); END;").map_err(|e|e.to_string())?;
        assert!(op(&conn, "undo_memory_dream", undo.clone()).is_err());
        assert_eq!(
            op(&conn, "read_memory_entries", json!({}))?
                .as_array()
                .map(Vec::len),
            Some(1)
        );
        conn.execute_batch("DROP TRIGGER reject")
            .map_err(|e| e.to_string())?;
        assert_eq!(
            op(&conn, "undo_memory_dream", undo.clone())?,
            json!({"ok":true})
        );
        assert_eq!(op(&conn, "undo_memory_dream", undo)?, json!({"ok":false}));
        let status: String = conn
            .query_row("SELECT status FROM memory_skill_suggestions", [], |r| {
                r.get(0)
            })
            .map_err(|e| e.to_string())?;
        assert_eq!(status, "approved");
        Ok(())
    }

    #[test]
    fn sync_propagates_new_deletions_even_without_a_local_entry() -> Result<(), String> {
        use serde_json::json;
        let conn = migrated_memory_db()?;
        let input = json!({"projectRepoKeys":{}, "state":{"entries":[], "tombstones":[
            {"id":"removed", "scope":"global", "deletedAt":"3"}
        ]}});
        let result = op(&conn, "sync_memory", input.clone())?;
        assert_eq!(result["changed"], true);
        assert_eq!(result["state"]["tombstones"][0]["id"], "removed");
        assert_eq!(op(&conn, "sync_memory", input)?["changed"], false);
        Ok(())
    }

    #[test]
    fn sync_rejects_cross_repository_deletions_and_is_idempotent() -> Result<(), String> {
        use serde_json::json;
        let conn = migrated_memory_db()?;
        let mut input = json!({"projectRepoKeys":{},"state":{"entries":[{"id":"x","scope":"project","repoKey":"repo-a","projectId":"foreign","category":"feedback","summary":"Use rust","body":"Rust","confidence":1,"polarity":"positive","pinned":false,"archived":false,"lockedByUser":true,"usageCount":0,"createdAt":"1","updatedAt":"2","source":"user"}],"tombstones":[]}});
        let receipt = op(&conn, "sync_memory", input.clone())?;
        assert_eq!(receipt["changed"], true);
        assert!(receipt["state"]["entries"][0]["projectId"].is_null());
        assert_eq!(op(&conn, "sync_memory", input.clone())?["changed"], false);
        input["state"]["tombstones"] =
            json!([{"id":"x","scope":"project","repoKey":"repo-b","deletedAt":"3"}]);
        assert_eq!(
            op(&conn, "sync_memory", input.clone())?["state"],
            receipt["state"]
        );
        input["state"]["tombstones"][0]["repoKey"] = json!("repo-a");
        assert_eq!(
            op(&conn, "sync_memory", input)?["state"]["entries"],
            json!([])
        );
        Ok(())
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

    #[test]
    fn capture_demotes_assistant_only_explicit_notes_and_skips_scheduled_threads()
    -> Result<(), String> {
        use serde_json::json;
        let conn = migrated_memory_db()?;
        conn.execute_batch(
            "INSERT INTO projects(id,name,location_kind,created_at) VALUES ('p1','P','posix','2026-01-01');
             INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at,last_turn_ended_at)
               VALUES ('t1','p1','T','codex','{}','idle','none','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z'),
                      ('t-sched','p1','Cron','codex','{}','idle','none','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');
             INSERT INTO scheduled_tasks(id,name,prompt,agent_kind,config,recurrence,enabled,project_id,created_at,updated_at)
               VALUES ('s1','Daily','run checks','codex','{}','{}',1,'p1','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');
             INSERT INTO scheduled_task_runs(id,schedule_id,thread_id,started_at,status)
               VALUES ('r1','s1','t-sched','2026-01-01T00:00:00.000Z','completed');
             INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload)
               VALUES ('t1','u1',1,'user_message','completed','{\"text\":\"Always keep diffs small and prefer Vitest over Jest, avoid snapshots, and keep logs quiet.\"}'),
                      ('t-sched','u2',1,'user_message','completed','{\"text\":\"Always run automated cron report daily.\"}');",
        )
        .map_err(|e| e.to_string())?;

        // Scheduled task threads must never be surfaced by read_memory_capture_slice.
        let slice = op(
            &conn,
            "read_memory_capture_slice",
            json!({"after":"t1","nowMs":1_800_000_000_000i64,"settleMs":0,"remainingRows":100,"remainingBytes":100_000}),
        )?;
        assert!(
            slice.is_null(),
            "scheduled thread should be skipped: {slice}"
        );

        // Ungrounded explicit observation (only from assistant recap) is demoted to
        // pending candidate; grounded user rules promote immediately up to cap of 3.
        let user_text = "Always keep diffs small and prefer Vitest over Jest, avoid snapshots, and keep logs quiet.";
        op(
            &conn,
            "capture_memory",
            json!({
                "origin": "thread",
                "expectedCursor": -1,
                "cursor": 1,
                "threadId": "t1",
                "projectId": "p1",
                "now": "2026-01-02T00:00:00.000Z",
                "userText": user_text,
                "observations": [
                    {"scope":"global","category":"project","statement":"Dream consolidation uses an inverted index for buckets.","polarity":"fact","explicit":true},
                    {"scope":"global","category":"feedback","statement":"Always keep diffs small.","quote":"Always keep diffs small","polarity":"positive","explicit":true},
                    {"scope":"global","category":"feedback","statement":"Prefer Vitest over Jest.","quote":"prefer Vitest over Jest","polarity":"positive","explicit":true},
                    {"scope":"global","category":"feedback","statement":"Avoid snapshot assertions in tests.","quote":"avoid snapshots","polarity":"negative","explicit":true},
                    {"scope":"global","category":"feedback","statement":"Keep build and test logs quiet.","quote":"keep logs quiet","polarity":"positive","explicit":true}
                ]
            }),
        )?;

        let entries = op(&conn, "read_memory_entries", json!({}))?;
        let summaries: Vec<&str> = entries
            .as_array()
            .ok_or("entries array")?
            .iter()
            .filter_map(|e| e["summary"].as_str())
            .collect();
        // 3 grounded explicit observations promoted immediately; assistant summary
        // and 4th explicit observation staged as pending candidates.
        assert_eq!(summaries.len(), 3, "entries={summaries:?}");
        assert!(
            !summaries.iter().any(|s| s.contains("inverted index")),
            "assistant summary leaked to active entries: {summaries:?}"
        );
        let pending_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM memory_candidates WHERE status='pending'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(pending_count, 2);
        Ok(())
    }

    #[test]
    fn conflict_reversal_reaches_dream_and_undo_restores_conflict_status() -> Result<(), String> {
        use serde_json::json;
        let conn = migrated_memory_db()?;
        conn.execute_batch(
            "INSERT INTO projects(id,name,location_kind,created_at) VALUES ('p1','P','posix','2026-01-01');
             INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at,last_turn_ended_at)
               VALUES ('t1','p1','T','codex','{}','idle','none','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');
             INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload)
               VALUES ('t1','u1',1,'user_message','completed','{\"text\":\"Always use Jest.\"}'),
                      ('t1','u2',2,'user_message','completed','{\"text\":\"Never use Jest.\"}');",
        )
        .map_err(|e| e.to_string())?;

        op(
            &conn,
            "capture_memory",
            json!({
                "origin": "thread", "expectedCursor": -1, "cursor": 1,
                "threadId": "t1", "projectId": "p1", "now": "2026-01-01T00:00:00.000Z",
                "observations": [{"scope":"global","category":"feedback","statement":"Always use Jest.","polarity":"positive","explicit":true}]
            }),
        )?;
        op(
            &conn,
            "capture_memory",
            json!({
                "origin": "thread", "expectedCursor": 1, "cursor": 2,
                "threadId": "t1", "projectId": "p1", "now": "2026-01-02T00:00:00.000Z",
                "observations": [{"scope":"global","category":"feedback","statement":"Never use Jest.","polarity":"negative","explicit":true}]
            }),
        )?;

        // Conflict candidate is counted in status, triggers scheduled Dream,
        // survives preclean, and reaches Dream context with conflict=true.
        let status = op(&conn, "read_memory_status", json!({}))?;
        assert_eq!(status["pendingCandidates"], 1);
        assert_ne!(
            op(&conn, "read_memory_dream_schedule", json!({}))?,
            json!(false)
        );

        let preclean = op(
            &conn,
            "preclean_memory_dream",
            json!({"runId":"r-pre","now":"2026-01-03T00:00:00.000Z","projectRepoKeys":{},"archiveUnusedDays":0,"recordLastDream":false}),
        )?;
        assert_eq!(preclean["changed"], false);

        let ctx = op(
            &conn,
            "read_memory_dream_context",
            json!({"bucket":{"scope":"global"},"projectRepoKeys":{}}),
        )?;
        assert_eq!(ctx["pending"].as_array().map(Vec::len), Some(1));
        assert_eq!(ctx["pending"][0]["conflict"], true);
        let old_id = ctx["existing"][0]["id"]
            .as_str()
            .ok_or("old id")?
            .to_owned();
        let cand_id = ctx["pending"][0]["id"]
            .as_str()
            .ok_or("cand id")?
            .to_owned();

        op(
            &conn,
            "consolidate_memory",
            json!({
                "runId": "r-dream",
                "now": "2026-01-03T00:00:00.000Z",
                "revision": ctx["revision"],
                "bucket": {"scope":"global"},
                "projectRepoKeys": {},
                "modelReview": true,
                "expireUnused": false,
                "suggestSkills": false,
                "skillThreshold": 3,
                "archiveUnusedDays": 60,
                "retireIds": [old_id],
                "reviewedCandidateIds": [cand_id],
                "consolidated": [{"scope":"global","category":"feedback","statement":"Never use Jest.","polarity":"negative","explicit":true}]
            }),
        )?;

        let after = op(&conn, "read_memory_entries", json!({}))?;
        assert_eq!(after.as_array().map(Vec::len), Some(1));
        assert_eq!(after[0]["summary"], "Never use Jest.");

        // Undo restores both the old entry and the conflict status of the candidate.
        assert_eq!(
            op(
                &conn,
                "undo_memory_dream",
                json!({"id":"r-dream","now":"2026-01-04T00:00:00.000Z"})
            )?,
            json!({"ok": true})
        );
        let restored_status: String = conn
            .query_row(
                "SELECT status FROM memory_candidates WHERE id=?",
                [&cand_id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(restored_status, "conflict");
        let restored = op(&conn, "read_memory_entries", json!({}))?;
        assert_eq!(restored.as_array().map(Vec::len), Some(1));
        assert_eq!(restored[0]["summary"], "Always use Jest.");
        Ok(())
    }

    #[test]
    fn dream_promotes_non_git_projects_preserves_fresh_over_expired_and_handles_pre_upgrade_undo()
    -> Result<(), String> {
        use serde_json::json;
        let conn = migrated_memory_db()?;
        conn.execute_batch(
            "INSERT INTO projects(id,name,location_kind,created_at)
               VALUES ('p-ssh','SSHRepo','posix','2026-01-01'),
                      ('p-a','A','posix','2026-01-01'),
                      ('p-b','B','posix','2026-01-01'),
                      ('p-c','C','posix','2026-01-01');
             INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at,last_turn_ended_at)
               VALUES ('t-ssh','p-ssh','T','codex','{}','idle','none','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z'),
                      ('t-cron','p-a','Cron','codex','{}','idle','none','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');
             INSERT INTO scheduled_tasks(id,name,prompt,agent_kind,config,recurrence,enabled,project_id,created_at,updated_at)
               VALUES ('sched-1','Daily','run','codex','{}','{}',1,'p-a','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');
             INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload)
               VALUES ('t-cron','u1',1,'user_message','completed','{\"text\":\"Always run automated daily report.\"}');",
        )
        .map_err(|e| e.to_string())?;

        // 1. Scheduled thread stays excluded from capture even after its run rows are deleted.
        op(
            &conn,
            "insert_schedule_run",
            json!({"run":{"id":"run-1","scheduleId":"sched-1","threadId":"t-cron","startedAt":"2026-01-01T00:00:00.000Z","status":"completed"}}),
        )?;
        op(
            &conn,
            "delete_schedule_runs",
            json!({"scheduleId":"sched-1"}),
        )?;
        let cron_slice = op(
            &conn,
            "read_memory_capture_slice",
            json!({"after":"","nowMs":1_800_000_000_000i64,"settleMs":0,"remainingRows":100,"remainingBytes":100_000}),
        )?;
        assert!(
            cron_slice.is_null(),
            "pruned/deleted cron thread leaked: {cron_slice}"
        );

        // 2. Non-git / SSH project with 0 active entries promotes model-reviewed Dream output.
        op(
            &conn,
            "insert_memory_candidate",
            json!({"candidate":{
                "id":"c-ssh","threadId":"t-ssh","projectId":"p-ssh","scope":"project",
                "category":"feedback","statement":"Use staging tunnel port 9443 for deploys.",
                "quote":null,"polarity":"positive","confidence":0.7,"explicit":false,
                "status":"pending","createdAt":"2026-12-20T00:00:00.000Z"
            }}),
        )?;
        let ctx = op(
            &conn,
            "read_memory_dream_context",
            json!({"bucket":{"scope":"project","projectId":"p-ssh","repoKey":null},"projectRepoKeys":{}}),
        )?;
        let dream_res = op(
            &conn,
            "consolidate_memory",
            json!({
                "runId": "r-ssh",
                "now": "2026-12-25T00:00:00.000Z",
                "revision": ctx["revision"],
                "bucket": {"scope":"project","projectId":"p-ssh","repoKey":null},
                "projectRepoKeys": {},
                "modelReview": true,
                "expireUnused": false,
                "suggestSkills": false,
                "skillThreshold": 3,
                "archiveUnusedDays": 60,
                "retireIds": [],
                "reviewedCandidateIds": ["c-ssh"],
                "consolidated": [{"scope":"project","category":"feedback","statement":"Use staging tunnel port 9443 for deploys.","polarity":"positive","explicit":true}]
            }),
        )?;
        assert_eq!(dream_res["promoted"], 1);
        let ssh_entries = op(&conn, "read_memory_entries", json!({"projectId":"p-ssh"}))?;
        assert_eq!(ssh_entries.as_array().map(Vec::len), Some(1));

        // 3. Preclean retires expired dream entries without dropping fresh near-duplicates
        //    or opposite-polarity entries.
        for (id, src, pol, updated, summary) in [
            (
                "e-exp",
                "dream",
                "positive",
                "2026-06-01T00:00:00.000Z",
                "Always run bun fmt before committing changes.",
            ),
            (
                "e-fresh",
                "learned",
                "positive",
                "2026-12-24T00:00:00.000Z",
                "Always run bun fmt before committing code changes.",
            ),
            (
                "e-pos",
                "dream",
                "positive",
                "2026-12-20T00:00:00.000Z",
                "Enable auto-format on save for Rust source files.",
            ),
            (
                "e-neg",
                "learned",
                "negative",
                "2026-12-24T00:00:00.000Z",
                "Disable auto-format on save for Rust source files.",
            ),
        ] {
            op(
                &conn,
                "upsert_memory_entry",
                json!({"entry":{
                    "id":id,"scope":"global","projectId":null,"repoKey":null,
                    "category":"feedback","summary":summary,"body":summary,
                    "confidence":if src == "dream" { 0.85 } else { 0.75 },
                    "polarity":pol,"quote":null,"lockedByUser":false,"pinned":false,
                    "archived":false,"usageCount":0,"lastUsedAt":null,
                    "createdAt":updated,"updatedAt":updated,"source":src
                }}),
            )?;
        }
        let pre = op(
            &conn,
            "preclean_memory_dream",
            json!({"runId":"r-pre","now":"2026-12-25T00:00:00.000Z","projectRepoKeys":{},"archiveUnusedDays":60,"recordLastDream":false}),
        )?;
        assert_eq!(pre["retired"], 1);
        let surviving: Vec<String> = op(&conn, "read_memory_entries", json!({}))?
            .as_array()
            .ok_or("entries")?
            .iter()
            .filter_map(|e| e["id"].as_str().map(str::to_owned))
            .collect();
        assert!(!surviving.contains(&"e-exp".to_owned()));
        assert!(surviving.contains(&"e-fresh".to_owned()));
        assert!(surviving.contains(&"e-pos".to_owned()));
        assert!(surviving.contains(&"e-neg".to_owned()));

        // 4. Multi-project sub-threshold schedule stays false (3 buckets x 2 learned = 6 total, 0 buckets >= 5).
        conn.execute_batch("DELETE FROM memory_entries; DELETE FROM memory_candidates;")
            .map_err(|e| e.to_string())?;
        for (pid, suffix) in [
            ("p-a", "a1"),
            ("p-a", "a2"),
            ("p-b", "b1"),
            ("p-b", "b2"),
            ("p-c", "c1"),
            ("p-c", "c2"),
        ] {
            op(
                &conn,
                "upsert_memory_entry",
                json!({"entry":{
                    "id":suffix,"scope":"project","projectId":pid,"repoKey":null,
                    "category":"project","summary":format!("Unique project note {suffix}."),
                    "body":"b","confidence":0.75,"polarity":"fact","quote":null,
                    "lockedByUser":false,"pinned":false,"archived":false,"usageCount":0,
                    "lastUsedAt":null,"createdAt":"2026-12-24T00:00:00.000Z",
                    "updatedAt":"2026-12-24T00:00:00.000Z","source":"learned"
                }}),
            )?;
        }
        assert_eq!(
            op(&conn, "read_memory_dream_schedule", json!({}))?,
            json!(false)
        );

        // 5. Pre-upgrade undo_json (missing `conflictCandidateIds` and `finished_at IS NULL`) undoes cleanly.
        op(
            &conn,
            "upsert_memory_entry",
            json!({"entry":{
                "id":"legacy-created","scope":"global","projectId":null,"repoKey":null,
                "category":"feedback","summary":"Legacy dream entry.","body":"Legacy dream entry.",
                "confidence":0.85,"polarity":"positive","quote":null,"lockedByUser":false,
                "pinned":false,"archived":false,"usageCount":0,"lastUsedAt":null,
                "createdAt":"2026-10-01T00:00:00.000Z","updatedAt":"2026-10-01T00:00:00.000Z","source":"dream"
            }}),
        )?;
        let legacy_undo = json!({
            "restore": [],
            "createdIds": ["legacy-created"],
            "suggestionIds": [],
            "candidateIds": []
        })
        .to_string();
        conn.execute(
            "INSERT INTO memory_dream_runs(id,scope_key,started_at,finished_at,report_json,undo_json,undone)
             VALUES ('legacy-run','all','2026-10-01T00:00:00.000Z',NULL,'Promoted 1. Suggested 0 skills.',?,0)",
            [&legacy_undo],
        )
        .map_err(|e| e.to_string())?;
        assert_eq!(
            op(
                &conn,
                "undo_memory_dream",
                json!({"id":"legacy-run","now":"2026-12-25T00:00:00.000Z"})
            )?,
            json!({"ok": true})
        );
        let remaining_legacy: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM memory_entries WHERE id='legacy-created'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(remaining_legacy, 0);
        Ok(())
    }
}
