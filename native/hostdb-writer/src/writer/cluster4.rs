//! Cluster 4 write operations: schedules, schedule runs, and PR watches,
//! mirroring `src/host/db/schedules.ts`, `scheduleRuns.ts`, and `prWatches.ts`.
//!
//! The TypeScript guarded full-save checks (`assertSelectionJsonReplaceable`,
//! unsupported review-scope refusal) are not reproduced: the standalone writer
//! stores caller-validated payloads verbatim, as Cluster 1 does for threads.

use rusqlite::{Connection, params};
use serde_json::{Map, Value};

use super::{
    OpResult, bool_to_int, failed, json_string, now_iso, opt_str_value, req_str, sql_failed,
    str_field,
};

const MAX_READ_RUNS: i64 = 20;

pub fn execute(conn: &Connection, op: &str, params: &Value) -> Option<OpResult<Value>> {
    match op {
        "upsert_schedule" => Some(op_upsert_schedule(conn, params)),
        "delete_schedule" => Some(op_delete_schedule(conn, params)),
        "patch_schedule_runtime" => Some(op_patch_schedule_runtime(conn, params)),
        "insert_schedule_run" => Some(op_insert_run(conn, params)),
        "update_schedule_run" => Some(op_update_run(conn, params)),
        "update_schedule_run_state" => Some(op_update_run_state(conn, params)),
        "delete_schedule_runs" => Some(op_delete_runs(conn, params)),
        "interrupt_schedule_runs" => Some(op_interrupt_runs(conn, params)),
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

fn op_upsert_schedule(conn: &Connection, params: &Value) -> OpResult<Value> {
    let task = nested(params, "task")?;
    conn.execute(
        "INSERT INTO scheduled_tasks (\
           id, name, prompt, agent_kind, config, recurrence, enabled, project_id, \
           next_run_at, last_run_at, last_completed_at, last_status, \
           last_result, last_error, created_at, updated_at, automation, iteration_count) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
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
           iteration_count = excluded.iteration_count",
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
        ],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_delete_schedule(conn: &Connection, params: &Value) -> OpResult<Value> {
    let id = id_param(params)?;
    conn.execute("DELETE FROM scheduled_tasks WHERE id = ?", [&id])
        .map_err(sql_failed)?;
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
    let sql = format!(
        "UPDATE scheduled_tasks SET {} WHERE id = ?",
        assignments.join(", ")
    );
    execute_mixed(&sql, conn, &values)?;
    Ok(Value::Null)
}

fn prune_schedule_runs(conn: &Connection, schedule_id: &str) -> OpResult<()> {
    conn.execute(
        "DELETE FROM scheduled_task_runs \
         WHERE schedule_id = ? AND unread = 0 \
           AND status NOT IN ('running', 'waiting-for-approval') \
           AND COALESCE(json_extract(result, '$.stopReason'), '') != 'retry-pending' \
           AND id NOT IN (\
             SELECT id FROM scheduled_task_runs \
             WHERE schedule_id = ? AND unread = 0 \
               AND status NOT IN ('running', 'waiting-for-approval') \
               AND COALESCE(json_extract(result, '$.stopReason'), '') != 'retry-pending' \
             ORDER BY started_at DESC, rowid DESC LIMIT ?)",
        params![schedule_id, schedule_id, MAX_READ_RUNS],
    )
    .map_err(sql_failed)?;
    Ok(())
}

fn op_insert_run(conn: &Connection, params: &Value) -> OpResult<Value> {
    let run = nested(params, "run")?;
    let result = run.get("result").filter(|value| !value.is_null());
    let unread = result
        .and_then(|value| value.get("unread"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let archived_at = result
        .and_then(|value| value.get("archivedAt"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let started_at = text_field(run, "startedAt");
    let scheduled_for =
        opt_str_value(run.get("scheduledFor")).unwrap_or_else(|| started_at.to_string());
    let trigger = opt_str_value(run.get("trigger")).unwrap_or_else(|| "scheduled".to_string());
    let automation_snapshot = match run.get("automationSnapshot") {
        Some(value) if !value.is_null() => json_string(value),
        _ => default_automation_json(),
    };
    conn.execute(
        "INSERT INTO scheduled_task_runs (\
           id, schedule_id, thread_id, scheduled_for, trigger, attempt, iteration, \
           started_at, completed_at, status, summary, error, result, \
           automation_snapshot, unread, archived_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            text_field(run, "id"),
            text_field(run, "scheduleId"),
            text_field(run, "threadId"),
            scheduled_for,
            trigger,
            run.get("attempt").and_then(Value::as_i64).unwrap_or(1),
            run.get("iteration").and_then(Value::as_i64).unwrap_or(1),
            started_at,
            opt_str_value(run.get("completedAt")),
            text_field(run, "status"),
            opt_str_value(run.get("summary")),
            opt_str_value(run.get("error")),
            result.map(json_string),
            automation_snapshot,
            i64::from(unread),
            archived_at,
        ],
    )
    .map_err(sql_failed)?;
    prune_schedule_runs(conn, text_field(run, "scheduleId"))?;
    Ok(Value::Null)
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

struct RunRow {
    id: String,
    schedule_id: String,
    thread_id: String,
    scheduled_for: Option<String>,
    trigger: Option<String>,
    attempt: Option<i64>,
    iteration: Option<i64>,
    started_at: String,
    completed_at: Option<String>,
    status: String,
    summary: Option<String>,
    error: Option<String>,
    result: Option<String>,
    automation_snapshot: Option<String>,
    unread: Option<i64>,
    archived_at: Option<String>,
}

fn read_run(conn: &Connection, id: &str) -> OpResult<Option<RunRow>> {
    let found = conn
        .query_row(
            "SELECT id, schedule_id, thread_id, scheduled_for, trigger, attempt, iteration, \
         started_at, completed_at, status, summary, error, result, \
         automation_snapshot, unread, archived_at FROM scheduled_task_runs WHERE id = ?",
            [id],
            |row| {
                Ok(RunRow {
                    id: row.get(0)?,
                    schedule_id: row.get(1)?,
                    thread_id: row.get(2)?,
                    scheduled_for: row.get(3)?,
                    trigger: row.get(4)?,
                    attempt: row.get(5)?,
                    iteration: row.get(6)?,
                    started_at: row.get(7)?,
                    completed_at: row.get(8)?,
                    status: row.get(9)?,
                    summary: row.get(10)?,
                    error: row.get(11)?,
                    result: row.get(12)?,
                    automation_snapshot: row.get(13)?,
                    unread: row.get(14)?,
                    archived_at: row.get(15)?,
                })
            },
        )
        .ok();
    Ok(found)
}

fn parse_result(row: &RunRow) -> Option<Map<String, Value>> {
    let raw = row.result.as_deref()?;
    let mut parsed = serde_json::from_str::<Value>(raw)
        .ok()?
        .as_object()?
        .clone();
    parsed.insert(
        "unread".to_string(),
        Value::Bool(row.unread.unwrap_or(0) == 1),
    );
    parsed.insert(
        "archivedAt".to_string(),
        row.archived_at.clone().map_or(Value::Null, Value::String),
    );
    Some(parsed)
}

fn run_to_json(row: &RunRow) -> Value {
    let result = parse_result(row);
    let default_result = || {
        serde_json::json!({
            "outcome": "unknown",
            "summary": row.summary,
            "severity": if row.error.is_some() { "error" } else { "info" },
            "unread": false,
            "archivedAt": null,
            "changedFiles": [],
            "stopReason": null,
        })
    };
    let automation_snapshot: Value = row
        .automation_snapshot
        .as_deref()
        .and_then(|raw| serde_json::from_str(raw).ok())
        .unwrap_or_else(|| serde_json::from_str(&default_automation_json()).unwrap_or(Value::Null));
    serde_json::json!({
        "id": row.id,
        "scheduleId": row.schedule_id,
        "threadId": row.thread_id,
        "scheduledFor": row.scheduled_for.clone().filter(|v| !v.is_empty()).unwrap_or_else(|| row.started_at.clone()),
        "trigger": row.trigger.clone().unwrap_or_else(|| "scheduled".to_string()),
        "attempt": row.attempt.unwrap_or(1),
        "iteration": row.iteration.unwrap_or(1),
        "startedAt": row.started_at,
        "completedAt": row.completed_at,
        "status": row.status,
        "summary": row.summary,
        "error": row.error,
        "result": result.map_or_else(default_result, Value::Object),
        "automationSnapshot": automation_snapshot,
    })
}

fn op_update_run_state(conn: &Connection, params: &Value) -> OpResult<Value> {
    let id = req_str(params, "id")?;
    let archived_at_param = params
        .get("archivedAt")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(now_iso);
    let Some(row) = read_run(conn, &id)? else {
        return Ok(Value::Null);
    };
    let mut current_result = parse_result(&row).unwrap_or_else(|| {
        serde_json::json!({
            "outcome": "unknown",
            "summary": row.summary,
            "severity": if row.error.is_some() { "error" } else { "info" },
            "unread": false,
            "archivedAt": null,
            "changedFiles": [],
            "stopReason": null,
        })
        .as_object()
        .cloned()
        .unwrap_or_default()
    });
    let archived_flag = params.get("archived").and_then(Value::as_bool);
    let unread_flag = params.get("unread").and_then(Value::as_bool);
    let current_unread = current_result
        .get("unread")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let next_unread = if archived_flag == Some(true) {
        false
    } else {
        unread_flag.unwrap_or(current_unread)
    };
    let next_archived: Value = match archived_flag {
        None => current_result
            .get("archivedAt")
            .cloned()
            .unwrap_or(Value::Null),
        Some(true) => Value::String(archived_at_param),
        Some(false) => Value::Null,
    };
    current_result.insert("unread".to_string(), Value::Bool(next_unread));
    current_result.insert("archivedAt".to_string(), next_archived.clone());
    conn.execute(
        "UPDATE scheduled_task_runs SET result = ?, unread = ?, archived_at = ? WHERE id = ?",
        params![
            json_string(&Value::Object(current_result)),
            i64::from(next_unread),
            next_archived.as_str(),
            id
        ],
    )
    .map_err(sql_failed)?;
    let updated = read_run(conn, &id)?;
    Ok(updated.map_or(Value::Null, |row| run_to_json(&row)))
}

fn op_delete_runs(conn: &Connection, params: &Value) -> OpResult<Value> {
    let schedule_id = match params.get("scheduleId").and_then(Value::as_str) {
        Some(id) => id.to_string(),
        None => req_str(params, "id")?,
    };
    conn.execute(
        "DELETE FROM scheduled_task_runs WHERE schedule_id = ?",
        [&schedule_id],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_interrupt_runs(conn: &Connection, params: &Value) -> OpResult<Value> {
    let schedule_id = req_str(params, "scheduleId")?;
    let completed_at = req_str(params, "completedAt")?;
    let mut stmt = conn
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
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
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

fn op_upsert_pr_watch(conn: &Connection, params: &Value) -> OpResult<Value> {
    let watch = nested(params, "watch")?;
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
