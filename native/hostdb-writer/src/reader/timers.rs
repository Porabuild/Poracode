//! Scheduling state for the owner. A timer may display a projected config,
//! but launches and full saves are always checked against the stored bytes.
use super::{
    SCHEDULE_SELECT, ScheduleRow, default_schedule_automation, is_recognized_selection_binding,
    read_schedule_row, required_json_column, schedule_value,
};
use crate::writer::{OpResult, failed, req_str, sql_failed};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Value, json};

fn entry(row: ScheduleRow) -> OpResult<Value> {
    let mut item = json!({"config":row.config});
    item["task"] = schedule_value(row)?;
    Ok(item)
}

pub(crate) fn list(conn: &Connection) -> OpResult<Value> {
    let mut stmt = conn
        .prepare(&format!("{SCHEDULE_SELECT} ORDER BY created_at,rowid"))
        .map_err(sql_failed)?;
    let rows = stmt.query_map([], read_schedule_row).map_err(sql_failed)?;
    let mut entries = Vec::new();
    for row in rows {
        entries.push(entry(row.map_err(sql_failed)?)?);
    }
    Ok(Value::Array(entries))
}

pub(super) fn get(conn: &Connection, id: &str) -> OpResult<Option<ScheduleRow>> {
    conn.prepare_cached(&format!("{SCHEDULE_SELECT} WHERE id=?"))
        .map_err(sql_failed)?
        .query_row([id], read_schedule_row)
        .optional()
        .map_err(sql_failed)
}

pub(crate) fn committed(conn: &Connection, id: &str) -> OpResult<Value> {
    get(conn, id)?.map_or(Ok(Value::Null), entry)
}

pub(crate) fn admit(conn: &Connection, input: &Value) -> OpResult<Value> {
    let task = &input["task"];
    let id = req_str(task, "id")?;
    let Some(row) = get(conn, &id)? else {
        return Ok(json!("missing"));
    };
    if let Some(scheduled_for) = input.get("scheduledFor").and_then(Value::as_str)
        && (row.enabled != 1
            || row.next_run_at.as_deref() != Some(scheduled_for)
            || task["updatedAt"].as_str() != Some(row.updated_at.as_str()))
    {
        return Ok(json!("stale"));
    }
    let raw = required_json_column(&row.config, "scheduled_tasks.config")?;
    let held = &task["config"];
    if [held, &raw].iter().any(|cfg| {
        cfg.get("selectionBinding")
            .is_some_and(|binding| !is_recognized_selection_binding(binding))
    }) {
        return Ok(json!("unsupported"));
    }
    let automation = match row.automation.as_deref() {
        Some(text) if !text.is_empty() => required_json_column(text, "scheduled_tasks.automation")?,
        _ => default_schedule_automation(),
    };
    // Presence matters: an omitted axis and an explicit false/empty value
    // can lead to different provider launches.
    let changed = !held.is_object()
        || !raw.is_object()
        || task["agentKind"] != row.agent_kind
        || task["prompt"] != row.prompt
        || task["projectId"] != json!(row.project_id)
        || task["automation"] != automation
        || [
            "model",
            "runtimeVariant",
            "effort",
            "fast",
            "thinking",
            "contextSize",
            "selectionBinding",
        ]
        .iter()
        .any(|key| held.get(*key) != raw.get(*key));
    Ok(json!(if changed { "stale" } else { "accepted" }))
}

pub(crate) fn change(conn: &Connection, input: &Value) -> OpResult<Value> {
    let op = req_str(input, "op")?;
    let params = &input["params"];
    let id = match op.as_str() {
        "upsert_schedule_reviewed" => req_str(&params["task"], "id")?,
        "patch_schedule_runtime" | "delete_schedule" => req_str(params, "id")?,
        _ => return Err(failed("Unknown timer operation")),
    };
    // The writer serializes requests. No later job can overtake this receipt.
    crate::writer::cluster4::execute(conn, &op, params)
        .ok_or_else(|| failed("Unsupported timer operation"))??;
    committed(conn, &id)
}

const WATCHES: &str = "SELECT project_id,pr_number,head_branch,worktree_path,watch_enabled,auto_merge,agent_kind,config,last_comment_cursor,last_review_comment_cursor,last_review_cursor,last_check_key,active_thread_id,last_error,blocked_reason,review_scope FROM pr_watches";

fn watch_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    // Keep the exact raw config and review scope for guarded replacements.
    // The UI projection and the launch snapshot have different trust rules.
    let mut result = serde_json::Map::new();
    for (index, name) in row.as_ref().column_names().enumerate() {
        let value = match name {
            "pr_number" | "watch_enabled" | "auto_merge" => Value::from(row.get::<_, i64>(index)?),
            _ => json!(row.get::<_, Option<String>>(index)?),
        };
        result.insert(name.to_owned(), value);
    }
    Ok(Value::Object(result))
}

pub(crate) fn watches(conn: &Connection) -> OpResult<Value> {
    let mut stmt = conn
        .prepare(&format!("{WATCHES} ORDER BY project_id,pr_number"))
        .map_err(sql_failed)?;
    let rows = stmt.query_map([], watch_row).map_err(sql_failed)?;
    Ok(Value::Array(
        rows.collect::<Result<_, _>>().map_err(sql_failed)?,
    ))
}

pub(crate) fn change_watch(conn: &Connection, input: &Value) -> OpResult<Value> {
    let op = req_str(input, "op")?;
    let params = &input["params"];
    let key = match op.as_str() {
        "upsert_pr_watch_reviewed" => &params["watch"],
        "patch_pr_watch_runtime" | "delete_pr_watch" => params,
        _ => return Err(failed("Unknown review watch operation")),
    };
    let project = req_str(key, "projectId")?;
    let number = key["prNumber"]
        .as_i64()
        .ok_or_else(|| failed("Invalid review number"))?;
    crate::writer::cluster4::execute(conn, &op, params)
        .ok_or_else(|| failed("Unsupported review watch operation"))??;
    let row = conn
        .prepare_cached(&format!("{WATCHES} WHERE project_id=? AND pr_number=?"))
        .map_err(sql_failed)?
        .query_row(rusqlite::params![project, number], watch_row)
        .optional()
        .map_err(sql_failed)?;
    Ok(row.unwrap_or(Value::Null))
}
