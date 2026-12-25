//! Schedule and PR watch persistence. Full saves from the managed host
//! compare the bytes it validated inside the write transaction. Runtime
//! patches never replace selections or review scopes.

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::{Map, Value};

use super::{
    OpResult, bool_to_int, failed, json_string, opt_str_value, req_str, sql_failed, str_field,
};

mod runs;
use crate::reader::schedule_runs;

pub fn execute(conn: &Connection, op: &str, params: &Value) -> Option<OpResult<Value>> {
    match op {
        "read_review_watches" => Some(crate::reader::timers::watches(conn)),
        "change_review_watch" => Some(crate::reader::timers::change_watch(conn, params)),
        "read_schedule_timer" => Some(crate::reader::timers::list(conn)),
        "admit_schedule_execution" => Some(crate::reader::timers::admit(conn, params)),
        "change_schedule_timer" => Some(crate::reader::timers::change(conn, params)),
        "upsert_schedule_reviewed" => Some(reviewed_schedule(conn, params)),
        "upsert_schedule" => Some(op_upsert_schedule(conn, params)),
        "delete_schedule" => Some(op_delete_schedule(conn, params)),
        "patch_schedule_runtime" => Some(op_patch_schedule_runtime(conn, params)),
        "read_schedule_run" => {
            Some(req_str(params, "id").and_then(|id| schedule_runs::get(conn, &id)))
        }
        "read_schedule_inbox" => Some(schedule_runs::inbox(conn, params, false)),
        "read_automations_snapshot" => Some(schedule_runs::inbox(conn, params, true)),
        "insert_schedule_run" => Some(runs::insert(conn, params)),
        "update_schedule_run" => Some(op_update_run(conn, params)),
        "update_schedule_run_state" => Some(runs::update_state(conn, params)),
        "transition_schedule_retry" => Some(runs::retry(conn, params)),
        "delete_schedule_runs" => Some(op_delete_runs(conn, params)),
        "interrupt_schedule_runs" => Some(op_interrupt_runs(conn, params)),
        "normalize_schedule_ids" => Some(op_normalize_schedule_ids(conn)),
        "upsert_pr_watch_reviewed" => Some(reviewed_watch(conn, params)),
        "upsert_pr_watch" => Some(op_upsert_pr_watch(conn, params)),
        "delete_pr_watch" => Some(op_delete_pr_watch(conn, params)),
        "patch_pr_watch_runtime" => Some(op_patch_pr_watch_runtime(conn, params)),
        _ => None,
    }
}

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

fn text_field<'a>(map: &'a Map<String, Value>, key: &str) -> &'a str {
    str_field(map, key).unwrap_or("")
}

fn default_automation_json() -> String {
    json_string(&serde_json::json!({
        "version": 1,
        "mode": {"kind": "new-thread"},
        "maxRuntimeSeconds": 3600,
        "maxIterations": null,
        "stopOnError": false,
        "misfirePolicy": "coalesce",
        "retryPolicy": {"kind": "none"},
        "completionPolicy": {"kind": "none"},
    }))
}

fn automation_json(map: &Map<String, Value>) -> String {
    match map.get("automation") {
        Some(value) if !value.is_null() => json_string(value),
        _ => default_automation_json(),
    }
}

fn id_param(params: &Value) -> OpResult<String> {
    match params.get("id").and_then(Value::as_str) {
        Some(id) => Ok(id.to_string()),
        None => req_str(params, "scheduleId"),
    }
}

/// The launcher validates the raw selection binding. Compare those same
/// bytes under the writer lock before replacing them or inserting a new row.
fn reviewed_schedule(conn: &Connection, params: &Value) -> OpResult<Value> {
    let id = req_str(&params["task"], "id")?;
    let expected = match params.get("expectedConfig") {
        Some(Value::String(raw)) => Some(raw.as_str()),
        Some(Value::Null) => None,
        _ => return Err(failed("Missing schedule configuration review")),
    };
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    let actual: Option<String> = tx
        .query_row("SELECT config FROM scheduled_tasks WHERE id=?", [id], |r| {
            r.get(0)
        })
        .optional()
        .map_err(sql_failed)?;
    if actual.as_deref() != expected {
        return Err(failed("Schedule configuration changed during save"));
    }
    op_upsert_schedule(&tx, params)?;
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

/// A model selection written by a newer app must survive a full save from this
/// one, whose read projection no longer carries it.
fn guard_stored_config(conn: &Connection, sql: &str, key: impl rusqlite::Params) -> OpResult<()> {
    let stored: Option<Option<String>> = conn
        .query_row(sql, key, |row| row.get(0))
        .optional()
        .map_err(sql_failed)?;
    match stored.flatten() {
        Some(raw) => super::mirror::guard_json(&raw),
        None => Ok(()),
    }
}

fn op_upsert_schedule(conn: &Connection, params: &Value) -> OpResult<Value> {
    let task = nested(params, "task")?;
    guard_stored_config(
        conn,
        "SELECT config FROM scheduled_tasks WHERE id=?",
        [text_field(task, "id")],
    )?;
    conn.execute(
        "INSERT INTO scheduled_tasks (\
           id, name, prompt, agent_kind, config, recurrence, enabled, project_id, \
           next_run_at, last_run_at, last_completed_at, last_status, \
           last_result, last_error, created_at, updated_at, automation, iteration_count, repositories) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
         ON CONFLICT(id) DO UPDATE SET \
           name = excluded.name, \
           prompt = excluded.prompt, \
           agent_kind = excluded.agent_kind, \
           config = excluded.config, \
           recurrence = excluded.recurrence, \
           enabled = excluded.enabled, \
           project_id = excluded.project_id, \
           next_run_at = excluded.next_run_at, \
           last_run_at = excluded.last_run_at, \
           last_completed_at = excluded.last_completed_at, \
           last_status = excluded.last_status, \
           last_result = excluded.last_result, \
           last_error = excluded.last_error, \
           updated_at = excluded.updated_at, \
           automation = excluded.automation, \
           iteration_count = excluded.iteration_count, \
           repositories = excluded.repositories",
        params![
            text_field(task, "id"),
            text_field(task, "name"),
            text_field(task, "prompt"),
            text_field(task, "agentKind"),
            task.get("config")
                .map(json_string)
                .unwrap_or_else(|| "{}".to_string()),
            task.get("recurrence")
                .map(json_string)
                .unwrap_or_else(|| "{}".to_string()),
            bool_to_int(task.get("enabled")),
            opt_str_value(task.get("projectId")),
            opt_str_value(task.get("nextRunAt")),
            opt_str_value(task.get("lastRunAt")),
            opt_str_value(task.get("lastCompletedAt")),
            text_field(task, "lastStatus"),
            opt_str_value(task.get("lastResult")),
            opt_str_value(task.get("lastError")),
            text_field(task, "createdAt"),
            text_field(task, "updatedAt"),
            automation_json(task),
            task.get("iterationCount")
                .and_then(Value::as_i64)
                .unwrap_or(0),
            task.get("repositories")
                .filter(|chosen| chosen.is_array())
                .map(json_string),
        ],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

/// Early native hosts created `sched_<uuid>` ids, which clients refuse. Keep
/// the uuid, moving the run history with it.
fn op_normalize_schedule_ids(conn: &Connection) -> OpResult<Value> {
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)
        .map_err(sql_failed)?;
    tx.execute_batch("PRAGMA defer_foreign_keys = ON")
        .map_err(sql_failed)?;
    for (table, column) in [
        ("scheduled_tasks", "id"),
        ("scheduled_task_runs", "schedule_id"),
    ] {
        tx.execute(
            &format!(
                "UPDATE {table} SET {column} = substr({column}, 7) \
                 WHERE {column} GLOB 'sched_????????-????-????-????-????????????'"
            ),
            [],
        )
        .map_err(sql_failed)?;
    }
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_delete_schedule(conn: &Connection, params: &Value) -> OpResult<Value> {
    let id = id_param(params)?;
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)
        .map_err(sql_failed)?;
    runs::mark_scheduled_threads_recall(&tx, &id, &crate::writer::now_iso())?;
    tx.execute("DELETE FROM scheduled_tasks WHERE id = ?", [&id])
        .map_err(sql_failed)?;
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

const SCHEDULE_RUNTIME_COLUMNS: &[(&str, &str)] = &[
    ("iterationCount", "iteration_count"),
    ("enabled", "enabled"),
    ("nextRunAt", "next_run_at"),
    ("lastRunAt", "last_run_at"),
    ("lastCompletedAt", "last_completed_at"),
    ("lastStatus", "last_status"),
    ("lastResult", "last_result"),
    ("lastError", "last_error"),
];

fn op_patch_schedule_runtime(conn: &Connection, params: &Value) -> OpResult<Value> {
    let id = id_param(params)?;
    let patch = nested(params, "patch")?;
    let updated_at = patch
        .get("updatedAt")
        .and_then(Value::as_str)
        .ok_or_else(|| failed("patch.updatedAt must be a string"))?;
    let mut assignments = vec!["updated_at = ?".to_string()];
    let mut values: Vec<Value> = vec![Value::String(updated_at.to_string())];
    for (field, column) in SCHEDULE_RUNTIME_COLUMNS {
        let Some(value) = patch.get(*field) else {
            continue;
        };
        assignments.push(format!("{column} = ?"));
        if *field == "enabled" {
            values.push(Value::Number(bool_to_int(Some(value)).into()));
        } else {
            values.push(value.clone());
        }
    }
    values.push(Value::String(id));
    let mut condition = String::new();
    if let Some(expected) = params.get("expected") {
        let next = expected
            .get("nextRunAt")
            .ok_or_else(|| failed("expected.nextRunAt is required"))?;
        let enabled = expected
            .get("enabled")
            .and_then(Value::as_bool)
            .ok_or_else(|| failed("expected.enabled must be a boolean"))?;
        let updated = expected
            .get("updatedAt")
            .and_then(Value::as_str)
            .ok_or_else(|| failed("expected.updatedAt must be a string"))?;
        condition.push_str(" AND next_run_at IS ? AND enabled = ? AND updated_at IS ?");
        values.push(next.clone());
        values.push(Value::Bool(enabled));
        values.push(Value::String(updated.to_owned()));
    }
    let sql = format!(
        "UPDATE scheduled_tasks SET {} WHERE id = ?{condition}",
        assignments.join(", ")
    );
    execute_mixed(&sql, conn, &values)?;
    Ok(if params.get("expected").is_some() {
        Value::Bool(conn.changes() == 1)
    } else {
        Value::Null
    })
}

fn op_update_run(conn: &Connection, params: &Value) -> OpResult<Value> {
    let id = req_str(params, "id")?;
    let patch = nested(params, "patch")?;
    let mut sets: Vec<String> = Vec::new();
    let mut values: Vec<Value> = Vec::new();
    if patch.contains_key("completedAt") {
        sets.push("completed_at = ?".to_string());
        values.push(patch.get("completedAt").cloned().unwrap_or(Value::Null));
    }
    if let Some(status) = patch.get("status").filter(|value| !value.is_null()) {
        sets.push("status = ?".to_string());
        values.push(status.clone());
    }
    if patch.contains_key("summary") {
        sets.push("summary = ?".to_string());
        values.push(patch.get("summary").cloned().unwrap_or(Value::Null));
    }
    if patch.contains_key("error") {
        sets.push("error = ?".to_string());
        values.push(patch.get("error").cloned().unwrap_or(Value::Null));
    }
    if let Some(attempt) = patch.get("attempt").filter(|value| !value.is_null()) {
        sets.push("attempt = ?".to_string());
        values.push(attempt.clone());
    }
    if let Some(iteration) = patch.get("iteration").filter(|value| !value.is_null()) {
        sets.push("iteration = ?".to_string());
        values.push(iteration.clone());
    }
    if patch.contains_key("result") {
        let result = patch.get("result").filter(|value| !value.is_null());
        sets.push("result = ?".to_string());
        sets.push("unread = ?".to_string());
        sets.push("archived_at = ?".to_string());
        values.push(result.map(json_string).map_or(Value::Null, Value::String));
        let unread = result
            .and_then(|value| value.get("unread"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        values.push(Value::Number(i64::from(unread).into()));
        values.push(
            result
                .and_then(|value| value.get("archivedAt"))
                .cloned()
                .unwrap_or(Value::Null),
        );
    }
    if sets.is_empty() {
        return Ok(Value::Null);
    }
    values.push(Value::String(id));
    let sql = format!(
        "UPDATE scheduled_task_runs SET {} WHERE id = ?",
        sets.join(", ")
    );
    execute_mixed(&sql, conn, &values)?;
    if conn.changes() != 1 {
        return Err(failed("Scheduled run no longer exists"));
    }
    Ok(Value::Null)
}

fn execute_mixed(sql: &str, conn: &Connection, values: &[Value]) -> OpResult<()> {
    let mut statement = conn.prepare(sql).map_err(sql_failed)?;
    let mut refs: Vec<rusqlite::types::Value> = Vec::new();
    for value in values {
        refs.push(match value {
            Value::Null => rusqlite::types::Value::Null,
            Value::String(text) => rusqlite::types::Value::Text(text.clone()),
            Value::Bool(flag) => rusqlite::types::Value::Integer(i64::from(*flag)),
            Value::Number(number) => {
                if let Some(int) = number.as_i64() {
                    rusqlite::types::Value::Integer(int)
                } else if let Some(float) = number.as_f64() {
                    rusqlite::types::Value::Real(float)
                } else {
                    rusqlite::types::Value::Null
                }
            }
            other => rusqlite::types::Value::Text(json_string(other)),
        });
    }
    statement
        .execute(rusqlite::params_from_iter(refs.iter()))
        .map_err(sql_failed)?;
    Ok(())
}

fn op_delete_runs(conn: &Connection, params: &Value) -> OpResult<Value> {
    let schedule_id = match params.get("scheduleId").and_then(Value::as_str) {
        Some(id) => id.to_string(),
        None => req_str(params, "id")?,
    };
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)
        .map_err(sql_failed)?;
    // Preserve scheduled-thread capture opt-out after the schedule's run rows
    // are deleted, so old automated threads are never ingested into memory.
    runs::mark_scheduled_threads_recall(&tx, &schedule_id, &crate::writer::now_iso())?;
    tx.execute(
        "DELETE FROM scheduled_task_runs WHERE schedule_id = ?",
        [&schedule_id],
    )
    .map_err(sql_failed)?;
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_interrupt_runs(conn: &Connection, params: &Value) -> OpResult<Value> {
    let schedule_id = req_str(params, "scheduleId")?;
    let completed_at = req_str(params, "completedAt")?;
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)
        .map_err(sql_failed)?;
    let mut stmt = tx
        .prepare(
            "SELECT id, summary FROM scheduled_task_runs \
             WHERE schedule_id = ? AND (status IN ('running', 'waiting-for-approval') \
               OR json_extract(result, '$.stopReason') = 'retry-pending')",
        )
        .map_err(sql_failed)?;
    let mapped = stmt
        .query_map([&schedule_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })
        .map_err(sql_failed)?;
    let mut rows = Vec::new();
    for row in mapped {
        rows.push(row.map_err(sql_failed)?);
    }
    drop(stmt);
    for (id, summary) in rows {
        let result = serde_json::json!({
            "outcome": "needs-attention",
            "summary": summary,
            "severity": "warning",
            "unread": true,
            "archivedAt": null,
            "changedFiles": [],
            "stopReason": "interrupted",
        });
        tx.execute(
            "UPDATE scheduled_task_runs \
             SET status = 'interrupted', completed_at = ?, result = ?, unread = 1, archived_at = NULL \
             WHERE id = ?",
            params![completed_at, json_string(&result), id],
        )
        .map_err(sql_failed)?;
    }
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

fn reviewed_watch(conn: &Connection, input: &Value) -> OpResult<Value> {
    let watch = &input["watch"];
    let project = req_str(watch, "projectId")?;
    let number = watch["prNumber"]
        .as_i64()
        .ok_or_else(|| failed("Missing PR number"))?;
    let expected = input
        .get("expected")
        .ok_or_else(|| failed("Missing PR watch review"))?;
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    // An absent row differs from a legacy watch with both columns NULL.
    let actual = tx
        .query_row(
            "SELECT config, review_scope FROM pr_watches WHERE project_id=? AND pr_number=?",
            params![project, number],
            |row| {
                let config: Option<String> = row.get(0)?;
                let scope: Option<String> = row.get(1)?;
                Ok(serde_json::json!({"config":config,"reviewScope":scope}))
            },
        )
        .optional()
        .map_err(sql_failed)?;
    if actual.as_ref().unwrap_or(&Value::Null) != expected {
        return Err(failed(
            "PR watch selection or review scope changed during save",
        ));
    }
    op_upsert_pr_watch(&tx, input)?;
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_upsert_pr_watch(conn: &Connection, params: &Value) -> OpResult<Value> {
    let watch = nested(params, "watch")?;
    guard_stored_config(
        conn,
        "SELECT config FROM pr_watches WHERE project_id=? AND pr_number=?",
        params![
            text_field(watch, "projectId"),
            watch.get("prNumber").and_then(Value::as_i64)
        ],
    )?;
    conn.execute(
        "INSERT INTO pr_watches (\
           project_id, pr_number, head_branch, worktree_path, watch_enabled, \
           auto_merge, agent_kind, config, last_comment_cursor, \
           last_review_comment_cursor, last_review_cursor, last_check_key, \
           active_thread_id, last_error, blocked_reason, review_scope) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
         ON CONFLICT(project_id, pr_number) DO UPDATE SET \
           head_branch = excluded.head_branch, \
           worktree_path = excluded.worktree_path, \
           watch_enabled = excluded.watch_enabled, \
           auto_merge = excluded.auto_merge, \
           agent_kind = excluded.agent_kind, \
           config = excluded.config, \
           last_comment_cursor = excluded.last_comment_cursor, \
           last_review_comment_cursor = excluded.last_review_comment_cursor, \
           last_review_cursor = excluded.last_review_cursor, \
           last_check_key = excluded.last_check_key, \
           active_thread_id = excluded.active_thread_id, \
           last_error = excluded.last_error, \
           blocked_reason = excluded.blocked_reason, \
           review_scope = COALESCE(excluded.review_scope, pr_watches.review_scope)",
        params![
            text_field(watch, "projectId"),
            watch.get("prNumber").and_then(Value::as_i64).unwrap_or(0),
            text_field(watch, "headBranch"),
            opt_str_value(watch.get("worktreePath")),
            bool_to_int(watch.get("watchEnabled")),
            bool_to_int(watch.get("autoMerge")),
            opt_str_value(watch.get("agentKind")),
            watch
                .get("config")
                .filter(|value| !value.is_null())
                .map(json_string),
            opt_str_value(watch.get("lastCommentCursor")),
            opt_str_value(watch.get("lastReviewCommentCursor")),
            opt_str_value(watch.get("lastReviewCursor")),
            opt_str_value(watch.get("lastCheckKey")),
            opt_str_value(watch.get("activeThreadId")),
            opt_str_value(watch.get("lastError")),
            opt_str_value(watch.get("blockedReason")),
            watch
                .get("reviewScope")
                .filter(|value| !value.is_null())
                .map(json_string),
        ],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_delete_pr_watch(conn: &Connection, params: &Value) -> OpResult<Value> {
    let project_id = req_str(params, "projectId")?;
    let pr_number = params
        .get("prNumber")
        .and_then(Value::as_i64)
        .ok_or_else(|| failed("params.prNumber must be a number"))?;
    conn.execute(
        "DELETE FROM pr_watches WHERE project_id = ? AND pr_number = ?",
        params![project_id, pr_number],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

const PR_WATCH_PATCH_COLUMNS: &[(&str, &str)] = &[
    ("worktreePath", "worktree_path"),
    ("lastCheckKey", "last_check_key"),
    ("activeThreadId", "active_thread_id"),
    ("lastError", "last_error"),
    ("blockedReason", "blocked_reason"),
];

fn op_patch_pr_watch_runtime(conn: &Connection, params: &Value) -> OpResult<Value> {
    let project_id = req_str(params, "projectId")?;
    let pr_number = params
        .get("prNumber")
        .and_then(Value::as_i64)
        .ok_or_else(|| failed("params.prNumber must be a number"))?;
    let patch = nested(params, "patch")?;
    let mut assignments: Vec<String> = Vec::new();
    let mut values: Vec<Value> = Vec::new();
    for (field, column) in PR_WATCH_PATCH_COLUMNS {
        let Some(value) = patch.get(*field) else {
            continue;
        };
        assignments.push(format!("{column} = ?"));
        values.push(value.clone());
    }
    if assignments.is_empty() {
        return Ok(Value::Null);
    }
    values.push(Value::String(project_id));
    values.push(Value::Number(pr_number.into()));
    let sql = format!(
        "UPDATE pr_watches SET {} WHERE project_id = ? AND pr_number = ?",
        assignments.join(", ")
    );
    execute_mixed(&sql, conn, &values)?;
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
    fn watch_save_checks_existence_selection_and_scope_in_one_transaction() -> Result<(), String> {
        use serde_json::json;
        let conn = migrated_memory_db()?;
        conn.execute(
            "INSERT INTO projects (id, name, location_kind, location_path, created_at) VALUES ('p1','P','posix','/tmp/p','2026-01-01T00:00:00.000Z')",
            [],
        ).map_err(|e|e.to_string())?;
        let watch = json!({"projectId":"p1","prNumber":7,"headBranch":"topic","autoMerge":false,"watchEnabled":false});
        let save = |expected: Value| {
            op(
                &conn,
                "upsert_pr_watch_reviewed",
                json!({"watch":watch,"expected":expected}),
            )
        };
        let legacy = json!({"config":null,"reviewScope":null});
        save(Value::Null)?;
        assert!(save(Value::Null).is_err());
        save(legacy.clone())?;
        for sql in [
            "UPDATE pr_watches SET config='future'",
            "UPDATE pr_watches SET config=NULL, review_scope='future'",
            "DELETE FROM pr_watches",
        ] {
            conn.execute(sql, []).map_err(|e| e.to_string())?;
            assert!(save(legacy.clone()).is_err());
        }
        save(Value::Null)?;
        Ok(())
    }

    #[test]
    fn scheduled_admission_and_runtime_patch_reject_changed_schedule() -> Result<(), String> {
        use serde_json::json;
        let conn = migrated_memory_db()?;
        let due = "2026-01-01T00:00:00.000Z";
        let later = "2026-02-01T00:00:00.000Z";
        op(
            &conn,
            "upsert_schedule",
            json!({"task": {
                "id": "schedule", "name": "Task", "prompt": "Run", "agentKind": "codex",
                "config": {}, "recurrence": {"kind": "interval", "everyMinutes": 60},
                "enabled": true, "nextRunAt": due, "createdAt": due, "updatedAt": due
            }}),
        )?;
        let snapshot = op(&conn, "read_schedules", json!({}))?[0].clone();
        let admit = || {
            op(
                &conn,
                "admit_schedule_execution",
                json!({
                    "task": snapshot, "scheduledFor": due
                }),
            )
        };
        let guarded_patch = || {
            op(
                &conn,
                "patch_schedule_runtime",
                json!({
                    "id": "schedule",
                    "expected": {"nextRunAt": due, "enabled": true, "updatedAt": due},
                    "patch": {"nextRunAt": "2026-03-01T00:00:00.000Z", "updatedAt": later}
                }),
            )
        };
        assert_eq!(admit()?, "accepted");
        op(
            &conn,
            "patch_schedule_runtime",
            json!({
                "id": "schedule", "patch": {"nextRunAt": later, "updatedAt": due}
            }),
        )?;
        assert_eq!(admit()?, "stale");
        assert_eq!(guarded_patch()?, false);
        assert_eq!(
            op(&conn, "read_schedules", json!({}))?[0]["nextRunAt"],
            later
        );

        op(
            &conn,
            "patch_schedule_runtime",
            json!({
                "id": "schedule", "patch": {"enabled": false, "nextRunAt": due, "updatedAt": due}
            }),
        )?;
        assert_eq!(admit()?, "stale");
        assert_eq!(guarded_patch()?, false);
        let disabled = op(&conn, "read_schedules", json!({}))?[0].clone();
        assert_eq!(disabled["enabled"], false);
        assert_eq!(disabled["nextRunAt"], due);
        assert_eq!(
            op(&conn, "admit_schedule_execution", json!({"task": disabled}))?,
            "accepted"
        );
        assert_eq!(
            op(
                &conn,
                "patch_schedule_runtime",
                json!({
                    "id": "schedule",
                    "expected": {"nextRunAt": due, "enabled": false, "updatedAt": due},
                    "patch": {"nextRunAt": later, "updatedAt": later}
                }),
            )?,
            true
        );
        assert_eq!(
            op(&conn, "read_schedules", json!({}))?[0]["nextRunAt"],
            later
        );
        Ok(())
    }

    #[test]
    fn schedule_run_and_pr_watch_round_trip() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        conn.execute(
            "INSERT INTO projects (id, name, location_kind, location_path, created_at) \
             VALUES ('p1', 'P', 'posix', '/tmp/p1', '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        let schedule_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        op(
            &conn,
            "upsert_schedule",
            serde_json::json!({"task": {
                "id": schedule_id, "name": "T", "prompt": "p", "agentKind": "claude",
                "config": {"model": "m"}, "recurrence": {"kind": "hourly", "minute": 5},
                "enabled": true, "projectId": null,
                "nextRunAt": null, "lastRunAt": null, "lastCompletedAt": null,
                "lastStatus": "never", "lastResult": null, "lastError": null,
                "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z"
            }}),
        )?;
        let automation: String = conn
            .query_row(
                "SELECT automation FROM scheduled_tasks WHERE id = ?",
                [schedule_id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert!(automation.contains("new-thread"));
        op(
            &conn,
            "patch_schedule_runtime",
            serde_json::json!({"id": schedule_id, "patch": {"lastRunAt": "2026-02-01T00:00:00.000Z", "lastStatus": "succeeded", "updatedAt": "2026-02-01T00:00:00.000Z"}}),
        )?;
        op(
            &conn,
            "upsert_pr_watch",
            serde_json::json!({"watch": {
                "projectId": "p1", "watchEnabled": true, "autoMerge": false,
                "prNumber": 7, "headBranch": "main", "agentKind": "claude",
                "config": {"model": "m"}, "lastCommentCursor": null,
                "lastReviewCommentCursor": null, "lastReviewCursor": null,
                "lastCheckKey": null, "activeThreadId": null, "lastError": null,
                "blockedReason": null
            }}),
        )?;
        let watches: i64 = conn
            .query_row("SELECT count(*) FROM pr_watches", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        assert_eq!(watches, 1);
        Ok(())
    }
}
