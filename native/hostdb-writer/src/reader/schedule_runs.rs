//! Read a single run, per-task history and the inbox from one row decoder.
use super::{
    DEFAULT_SCHEDULE_RUN_LIMIT, default_schedule_automation, non_empty, optional_non_negative_int,
    parse_json_column, parsed_payload, runtime_item_value, runtime_items_after_cursor,
    text_or_null,
};
use crate::writer::{OpResult, failed, req_str, sql_failed};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Map, Value, json};
use std::collections::HashSet;

const SELECT: &str = "SELECT r.id,r.schedule_id,r.thread_id,r.scheduled_for,r.trigger,
    r.attempt,r.iteration,r.started_at,r.completed_at,r.status,r.summary,r.error,
    r.result,r.automation_snapshot,r.unread,r.archived_at FROM scheduled_task_runs r";

struct ScheduleRunRow {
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
    unread: i64,
    archived_at: Option<String>,
}

fn read_schedule_run_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ScheduleRunRow> {
    Ok(ScheduleRunRow {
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
}

fn schedule_run_value(row: ScheduleRunRow) -> OpResult<Value> {
    let scheduled_for = non_empty(row.scheduled_for).unwrap_or_else(|| row.started_at.clone());
    let trigger = row.trigger.unwrap_or_else(|| "scheduled".to_string());
    let attempt = row.attempt.unwrap_or(1);
    let iteration = row.iteration.unwrap_or(1);
    let result = match parse_json_column(row.result, "scheduled_task_runs.result")? {
        None => Value::Null,
        Some(value) => {
            let Some(mut result) = value.as_object().cloned() else {
                return Err(failed("scheduled_task_runs.result must be an object"));
            };
            // Older hosts stored only the read state, from the moment a run started.
            if !result.contains_key("outcome") {
                if row.status == "running" {
                    result.clear();
                } else {
                    let full = schedule_run_result(
                        &row.status,
                        row.summary.as_deref(),
                        result
                            .get("changedFiles")
                            .and_then(Value::as_array)
                            .map_or(&[], Vec::as_slice),
                        result.get("stopReason").and_then(Value::as_str),
                        row.completed_at.as_deref(),
                    );
                    result = full.as_object().cloned().unwrap_or_default();
                }
            }
            // The ledger columns win over the persisted copy.
            if result.is_empty() {
                Value::Null
            } else {
                result.insert("unread".into(), Value::Bool(row.unread == 1));
                result.insert("archivedAt".into(), text_or_null(row.archived_at));
                Value::Object(result)
            }
        }
    };
    let automation_snapshot = match parse_json_column(
        row.automation_snapshot,
        "scheduled_task_runs.automation_snapshot",
    )? {
        Some(value) if value.is_object() => value,
        Some(_) => {
            return Err(failed(
                "scheduled_task_runs.automation_snapshot must be an object",
            ));
        }
        None => default_schedule_automation(),
    };
    let mut run = Map::new();
    run.insert("id".into(), Value::String(row.id));
    run.insert("scheduleId".into(), Value::String(row.schedule_id));
    run.insert("threadId".into(), Value::String(row.thread_id));
    run.insert("scheduledFor".into(), Value::String(scheduled_for));
    run.insert("trigger".into(), Value::String(trigger));
    run.insert("attempt".into(), Value::from(attempt));
    run.insert("iteration".into(), Value::from(iteration));
    run.insert("startedAt".into(), Value::String(row.started_at));
    run.insert("completedAt".into(), text_or_null(row.completed_at));
    run.insert("status".into(), Value::String(row.status));
    run.insert("summary".into(), text_or_null(row.summary));
    run.insert("error".into(), text_or_null(row.error));
    run.insert("result".into(), result);
    run.insert("automationSnapshot".into(), automation_snapshot);
    Ok(Value::Object(run))
}

/// The `result` of a run in `status`, as `scheduleRunResultSchema` expects it.
/// The unread and archive state here are only the initial ones.
pub fn schedule_run_result(
    status: &str,
    summary: Option<&str>,
    changed_files: &[Value],
    stop_reason: Option<&str>,
    completed_at: Option<&str>,
) -> Value {
    let (outcome, severity, unread) = match status {
        "succeeded" if changed_files.is_empty() => ("unknown", "info", true),
        "succeeded" => ("changed-files", "info", true),
        "cancelled" | "skipped" => ("no-findings", "info", false),
        "interrupted" | "waiting-for-approval" => ("needs-attention", "warning", true),
        _ => ("needs-attention", "error", true),
    };
    let archived_at = completed_at.filter(|_| matches!(status, "cancelled" | "skipped"));
    let changed_files: Vec<_> = changed_files
        .iter()
        .filter(|path| path.is_string())
        .take(100)
        .collect();
    json!({
        "outcome": outcome,
        "summary": summary.map(|text| slice_utf16(text, 2_000)),
        "severity": severity,
        "unread": unread,
        "archivedAt": archived_at,
        "changedFiles": changed_files,
        "stopReason": stop_reason.map(|text| slice_utf16(text, 1_000)),
    })
}

/// `dbListScheduleRuns`: one schedule's run history, newest first, capped by
/// `limit` (20 by default).
pub fn op_read_schedule_runs(conn: &Connection, params: &Value) -> OpResult<Value> {
    let schedule_id = req_str(params, "scheduleId")?;
    let limit = optional_non_negative_int(params, "limit", DEFAULT_SCHEDULE_RUN_LIMIT)?;
    let mut stmt = conn
        .prepare_cached(&format!(
            "{SELECT} WHERE r.schedule_id=? ORDER BY r.started_at DESC,r.rowid DESC LIMIT ?"
        ))
        .map_err(sql_failed)?;
    let rows = stmt
        .query_map(params![schedule_id, limit], read_schedule_run_row)
        .map_err(sql_failed)?;
    let mut runs = Vec::new();
    for row in rows {
        runs.push(schedule_run_value(row.map_err(sql_failed)?)?);
    }
    Ok(Value::Array(runs))
}

pub(crate) fn get(conn: &Connection, id: &str) -> OpResult<Value> {
    let row = conn
        .prepare_cached(&format!("{SELECT} WHERE r.id=?"))
        .map_err(sql_failed)?
        .query_row([id], read_schedule_run_row)
        .optional()
        .map_err(sql_failed)?;
    row.map_or(Ok(Value::Null), schedule_run_value)
}

/// A snapshot pairs the inbox with its global count and schedules in the
/// same read transaction. Plain inbox reads avoid the extra two scans.
pub(crate) fn inbox(conn: &Connection, input: &Value, snapshot: bool) -> OpResult<Value> {
    let clause = match req_str(input, "filter")?.as_str() {
        "unread" => "r.unread=1 AND r.archived_at IS NULL",
        "all" => "r.archived_at IS NULL",
        "archived" => "r.archived_at IS NOT NULL",
        _ => return Err(failed("Invalid inbox filter")),
    };
    let limit = optional_non_negative_int(input, "limit", 50)?;
    if !(1..=100).contains(&limit) {
        return Err(failed("Invalid inbox page size"));
    }
    let mut sql = String::from(SELECT);
    let term = input
        .get("search")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    if term.is_some() {
        sql.push_str(" LEFT JOIN scheduled_tasks t ON t.id=r.schedule_id");
    }
    sql.push_str(
        " WHERE (r.result IS NOT NULL OR r.status IN ('running','waiting-for-approval')) AND ",
    );
    sql.push_str(clause);
    let mut values: Vec<rusqlite::types::Value> = Vec::new();
    if input.get("cursor").is_some() {
        let cursor = req_str(input, "cursor")?;
        let (at, id) = cursor
            .split_once('|')
            .filter(|(at, id)| !at.is_empty() && !id.is_empty())
            .ok_or_else(|| failed("Invalid inbox cursor"))?;
        sql.push_str(" AND (r.started_at,r.id)<(?,?)");
        values.extend([at.to_owned().into(), id.to_owned().into()]);
    }
    if let Some(term) = term {
        let idx = values.len() + 1;
        values.push(crate::migrations::schedule_search_text(term).into());
        sql.push_str(&format!(
            " AND (instr(schedule_search_text(t.name),?{idx})>0
           OR instr(schedule_search_text(r.summary),?{idx})>0
           OR instr(schedule_search_text(r.error),?{idx})>0
           OR instr(schedule_search_text(r.result),?{idx})>0)"
        ));
    }
    sql.push_str(" ORDER BY r.started_at DESC,r.id DESC LIMIT ?");
    values.push(limit.into());
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let runs = {
        let mut stmt = tx.prepare_cached(&sql).map_err(sql_failed)?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(values), read_schedule_run_row)
            .map_err(sql_failed)?;
        rows.map(|row| schedule_run_value(row.map_err(sql_failed)?))
            .collect::<OpResult<Vec<Value>>>()?
    };
    let result = if snapshot {
        let count: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM scheduled_task_runs WHERE unread=1 AND archived_at IS NULL",
                [],
                |row| row.get(0),
            )
            .map_err(sql_failed)?;
        json!({"runs":runs,"unreadCount":count,"schedules":super::op_read_schedules(&tx,input)?})
    } else {
        Value::Array(runs)
    };
    tx.commit().map_err(sql_failed)?;
    Ok(result)
}

/// Return only the schedule-run summary and changed-file projection for items
/// newer than the run's captured cursor. This keeps runtime history inside the
/// native reader process instead of returning up to 500 full items to JS.
pub(crate) fn read_result_items(conn: &Connection, input: &Value) -> OpResult<Value> {
    let thread_id = req_str(input, "threadId")?;
    let cursor = input
        .get("cursor")
        .and_then(Value::as_i64)
        .filter(|value| (-1..=9_007_199_254_740_991).contains(value))
        .ok_or_else(|| failed("Invalid schedule result cursor"))?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let rows = runtime_items_after_cursor(&tx, &thread_id, cursor)?;
    let mut summary = None;
    // Only the latest nonempty top-level answer matters. Avoid loading
    // stream tails for every earlier assistant message in a long turn.
    for row in rows.iter().rev().filter(|row| {
        row.item_type == "assistant_message"
            && row.parent_item_id.as_deref().is_none_or(str::is_empty)
    }) {
        let item = runtime_item_value(&tx, &thread_id, row, true, true)?;
        if let Some(text) = assistant_summary(&item) {
            summary = Some(text);
            break;
        }
    }
    let mut seen_files = HashSet::new();
    let changed_files: Vec<_> = rows
        .iter()
        .filter(|row| row.item_type == "file_change")
        .filter_map(|row| parsed_payload(row.payload.as_deref()))
        .filter_map(|payload| successful_file_change_path(&payload))
        .filter(|path| seen_files.insert(path.clone()))
        .take(100)
        .collect();

    tx.commit().map_err(sql_failed)?;
    Ok(json!({"summary":summary,"changedFiles":changed_files}))
}

fn assistant_summary(item: &Value) -> Option<String> {
    if let Some(text) = item
        .get("streams")
        .and_then(|streams| streams.get("assistant_text"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
    {
        return Some(slice_utf16(text, 2_000));
    }
    let payload = item.get("payload")?;
    let content = payload.get("content")?.as_array()?;
    if !valid_message_payload(payload, content) {
        return None;
    }
    let text = content
        .iter()
        .filter(|block| block.get("kind").and_then(Value::as_str) == Some("text"))
        .filter_map(|block| block.get("text").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join("\n");
    let text = text.trim();
    (!text.is_empty()).then(|| slice_utf16(text, 2_000))
}

fn successful_file_change_path(payload: &Value) -> Option<String> {
    let object = payload.as_object()?;
    let path = object.get("path")?.as_str()?;
    if !matches!(
        object.get("changeKind")?.as_str()?,
        "create" | "edit" | "delete"
    ) {
        return None;
    }
    if let Some(status) = object.get("status")
        && !matches!(status.as_str()?, "running" | "success")
    {
        return None;
    }
    if let Some(error_message) = object.get("errorMessage")
        && !error_message.is_string()
    {
        return None;
    }
    if let Some(diff) = object.get("diffSummary") {
        let diff = diff.as_object()?;
        if !nonnegative_integer(diff.get("added")) || !nonnegative_integer(diff.get("removed")) {
            return None;
        }
    }
    Some(path.to_owned())
}

fn nonnegative_integer(value: Option<&Value>) -> bool {
    value
        .and_then(Value::as_i64)
        .is_some_and(|value| value >= 0)
        || value
            .and_then(Value::as_u64)
            .is_some_and(|value| value <= i64::MAX as u64)
}

fn valid_message_payload(payload: &Value, content: &[Value]) -> bool {
    content.iter().all(valid_content_block)
        && ["displayAuthoritative", "turnIndependent", "automatic"]
            .into_iter()
            .all(|key| payload.get(key).is_none_or(Value::is_boolean))
        && payload
            .get("model")
            .is_none_or(|model| model.as_str().is_some_and(|value| !value.is_empty()))
        && payload
            .get("questionAnswer")
            .is_none_or(valid_question_answer)
        && payload.get("replyForm").is_none_or(valid_reply_form)
}

fn valid_question_answer(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    if object
        .get("sourceItemId")
        .is_some_and(|id| !id.as_str().is_some_and(|id| !id.is_empty()))
    {
        return false;
    }
    let Some(questions) = object.get("questions").and_then(Value::as_array) else {
        return false;
    };
    questions.iter().all(|question| {
        let Some(question) = question.as_object() else {
            return false;
        };
        question.get("header").is_some_and(Value::is_string)
            && question.get("question").is_some_and(Value::is_string)
            && question.get("customAnswer").is_none_or(Value::is_string)
            && question
                .get("selected")
                .and_then(Value::as_array)
                .is_some_and(|selected| {
                    selected.iter().all(|selection| {
                        let Some(selection) = selection.as_object() else {
                            return false;
                        };
                        selection.get("label").is_some_and(Value::is_string)
                            && selection.get("description").is_none_or(Value::is_string)
                    })
                })
    })
}

fn valid_reply_form(value: &Value) -> bool {
    let Some(questions) = value
        .as_object()
        .and_then(|object| object.get("questions"))
        .and_then(Value::as_array)
    else {
        return false;
    };
    !questions.is_empty()
        && questions.iter().all(|question| {
            let Some(question) = question.as_object() else {
                return false;
            };
            question.get("id").is_some_and(Value::is_string)
                && question.get("question").is_some_and(Value::is_string)
                && question.get("options").is_some_and(|options| {
                    options.is_null()
                        || options.as_array().is_some_and(|options| {
                            options.iter().all(|option| {
                                option.as_object().is_some_and(|option| {
                                    option.get("optionId").is_some_and(Value::is_string)
                                        && option.get("label").is_some_and(Value::is_string)
                                })
                            })
                        })
                })
        })
}

fn valid_content_block(block: &Value) -> bool {
    let Some(object) = block.as_object() else {
        return false;
    };
    let Some(kind) = object.get("kind").and_then(Value::as_str) else {
        return false;
    };
    let string = |key: &str| object.get(key).and_then(Value::as_str).is_some();
    let optional_string = |key: &str| object.get(key).is_none_or(Value::is_string);
    match kind {
        "text" => string("text"),
        "skill" => {
            string("name")
                && string("invocation")
                && ["pluginId", "pluginName"].iter().all(|key| {
                    optional_string(key)
                        && object
                            .get(*key)
                            .and_then(Value::as_str)
                            .is_none_or(|value| !value.is_empty())
                })
        }
        "mcp" => string("name"),
        "thread" => {
            string("threadId")
                && string("title")
                && !object["threadId"].as_str().unwrap_or("").is_empty()
        }
        "diff_comment" => {
            string("path")
                && string("body")
                && object
                    .get("lineNumber")
                    .and_then(Value::as_i64)
                    .is_some_and(|n| n > 0)
                && matches!(
                    object.get("side").and_then(Value::as_str),
                    Some("old" | "new")
                )
                && object.get("staged").and_then(Value::as_bool).is_some()
        }
        "image" => {
            string("mimeType")
                && string("dataUrl")
                && ["path", "name"].iter().all(|key| optional_string(key))
                && optional_source(object)
        }
        "file" => {
            string("path")
                && optional_string("name")
                && optional_string("mimeType")
                && optional_source(object)
        }
        _ => false,
    }
}

fn optional_source(object: &Map<String, Value>) -> bool {
    match object.get("source") {
        None => true,
        Some(Value::String(value)) => matches!(value.as_str(), "attachment" | "mention"),
        _ => false,
    }
}

fn slice_utf16(value: &str, max_units: usize) -> String {
    let units = value.encode_utf16().take(max_units).collect::<Vec<_>>();
    String::from_utf16_lossy(&units)
}

#[cfg(test)]
mod stored_result_tests {
    use super::*;

    fn read(status: &str, result: &str) -> Result<Value, String> {
        let row = ScheduleRunRow {
            id: "r".into(),
            schedule_id: "s".into(),
            thread_id: "t".into(),
            scheduled_for: None,
            trigger: None,
            attempt: None,
            iteration: None,
            started_at: "2026-01-01T00:00:00.000Z".into(),
            completed_at: Some("2026-01-01T00:01:00.000Z".into()),
            status: status.into(),
            summary: None,
            error: None,
            result: Some(result.into()),
            automation_snapshot: None,
            unread: 1,
            archived_at: None,
        };
        Ok(schedule_run_value(row).map_err(|error| error.message)?["result"].clone())
    }

    #[test]
    fn partial_results_of_older_hosts_read_as_complete_results() -> Result<(), String> {
        let partial = r#"{"version":1,"unread":true,"archivedAt":null}"#;
        assert_eq!(read("running", partial)?, Value::Null);
        for (status, outcome, severity) in [
            ("succeeded", "unknown", "info"),
            ("failed", "needs-attention", "error"),
            ("cancelled", "no-findings", "info"),
            ("interrupted", "needs-attention", "warning"),
        ] {
            assert_eq!(
                read(status, partial)?,
                json!({
                    "outcome": outcome, "summary": null, "severity": severity,
                    "unread": true, "archivedAt": null, "changedFiles": [],
                    "stopReason": null
                }),
                "{status}"
            );
        }
        let complete = r#"{"outcome":"findings","summary":"kept","severity":"info",
            "unread":false,"archivedAt":null,"changedFiles":[],"stopReason":null}"#;
        assert_eq!(read("succeeded", complete)?["summary"], "kept");
        Ok(())
    }
}

#[cfg(test)]
mod result_item_tests {
    use super::*;

    fn db() -> Result<Connection, String> {
        let conn = Connection::open_in_memory().map_err(|error| error.to_string())?;
        conn.execute_batch(crate::base_schema::BASE_SCHEMA_DDL)
            .map_err(|error| error.to_string())?;
        crate::migrations::run_database_migrations(&conn, 0)?;
        conn.execute(
            "INSERT INTO projects (id,name,location_kind,location_path,created_at) \
             VALUES ('p1','P','posix','/tmp/p1','2026-01-01')",
            [],
        )
        .map_err(|error| error.to_string())?;
        conn.execute(
            "INSERT INTO threads (id,project_id,title,agent_kind,config,status,attention,created_at,updated_at) \
             VALUES ('t1','p1','T','claude','{}','inactive','none','2026-01-01','2026-01-01')",
            [],
        )
        .map_err(|error| error.to_string())?;
        Ok(conn)
    }

    fn insert_item(
        conn: &Connection,
        id: &str,
        position: i64,
        kind: &str,
        payload: &str,
        streams: &str,
        parent: Option<&str>,
    ) -> Result<(), String> {
        conn.execute(
            "INSERT INTO thread_runtime_items \
             (thread_id,item_id,position,type,state,payload,streams,parent_item_id) \
             VALUES ('t1',?,?,?,'completed',?,?,?)",
            params![id, position, kind, payload, streams, parent],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    }

    #[test]
    fn result_projection_is_cursor_scoped_deduped_and_compact() -> Result<(), String> {
        let conn = db()?;
        insert_item(
            &conn,
            "old",
            0,
            "assistant_message",
            r#"{"content":[{"kind":"text","text":"old"}]}"#,
            "{}",
            None,
        )?;
        insert_item(
            &conn,
            "message",
            1,
            "assistant_message",
            r#"{"content":[{"kind":"text","text":" payload summary "}]}"#,
            r#"{"assistant_text":" streamed summary "}"#,
            None,
        )?;
        insert_item(
            &conn,
            "child",
            2,
            "assistant_message",
            r#"{"content":[{"kind":"text","text":"child must not replace summary"}]}"#,
            "{}",
            Some("message"),
        )?;
        insert_item(
            &conn,
            "file1",
            3,
            "file_change",
            r#"{"path":"src/a.ts","changeKind":"edit","status":"success"}"#,
            "{}",
            None,
        )?;
        insert_item(
            &conn,
            "file2",
            4,
            "file_change",
            r#"{"path":"src/a.ts","changeKind":"create"}"#,
            "{}",
            None,
        )?;
        insert_item(
            &conn,
            "file3",
            5,
            "file_change",
            r#"{"path":"src/b.ts","changeKind":"delete","status":"error"}"#,
            "{}",
            None,
        )?;

        let projection = read_result_items(&conn, &json!({"threadId":"t1","cursor":0}))
            .map_err(|error| error.message)?;
        assert_eq!(
            projection,
            json!({"summary":"streamed summary","changedFiles":["src/a.ts"]})
        );
        assert_eq!(
            read_result_items(&conn, &json!({"threadId":"t1","cursor":5}))
                .map_err(|error| error.message)?,
            json!({"summary":null,"changedFiles":[]})
        );
        assert_eq!(
            read_result_items(&conn, &json!({"threadId":"t1","cursor":-1}))
                .map_err(|error| error.message)?["summary"],
            "streamed summary"
        );
        Ok(())
    }

    #[test]
    fn summary_fallback_joins_text_and_limits_to_two_thousand_utf16_units() -> Result<(), String> {
        let conn = db()?;
        let long = "x".repeat(2_001);
        let payload = json!({"content":[
            {"kind":"text","text":" first "},
            {"kind":"mcp","name":"tool"},
            {"kind":"text","text":long}
        ]});
        insert_item(
            &conn,
            "message",
            1,
            "assistant_message",
            &payload.to_string(),
            "{}",
            None,
        )?;
        let projection = read_result_items(&conn, &json!({"threadId":"t1","cursor":0}))
            .map_err(|error| error.message)?;
        // The contract trims the joined text, preserving whitespace within blocks.
        assert_eq!(
            projection["summary"],
            format!("first \n{}", "x".repeat(1993))
        );
        Ok(())
    }
}
