//! Run updates must see committed results. A missing or corrupt row is
//! never a blank result that a late reader or retry can overwrite.
use super::{default_automation_json, nested, text_field};
use crate::reader::schedule_runs::get;
use crate::writer::{OpResult, failed, json_string, now_iso, opt_str_value, req_str, sql_failed};
use rusqlite::{Connection, Transaction, TransactionBehavior, params};
use serde_json::{Value, json};

const MAX_READ_RUNS: i64 = 20;

pub(super) fn mark_scheduled_threads_recall(
    conn: &Connection,
    schedule_id: &str,
    now: &str,
) -> OpResult<()> {
    conn.execute(
        "INSERT INTO memory_thread_state(thread_id, mode, last_item_position, updated_at) \
         SELECT DISTINCT thread_id, 'recall', -1, ?2 FROM scheduled_task_runs \
         WHERE schedule_id = ?1 AND thread_id IS NOT NULL AND thread_id != '' \
         ON CONFLICT(thread_id) DO NOTHING",
        params![schedule_id, now],
    )
    .map_err(sql_failed)?;
    Ok(())
}

fn prune_schedule_runs(conn: &Connection, schedule_id: &str, now: &str) -> OpResult<()> {
    mark_scheduled_threads_recall(conn, schedule_id, now)?;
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

pub(super) fn insert(conn: &Connection, params: &Value) -> OpResult<Value> {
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
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    tx.execute(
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
    let thread_id = text_field(run, "threadId");
    if !thread_id.is_empty() {
        tx.execute(
            "INSERT INTO memory_thread_state(thread_id, mode, last_item_position, updated_at) \
             VALUES (?1, 'recall', -1, ?2) ON CONFLICT(thread_id) DO NOTHING",
            params![thread_id, started_at],
        )
        .map_err(sql_failed)?;
    }
    prune_schedule_runs(&tx, text_field(run, "scheduleId"), started_at)?;
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

fn mutate(
    conn: &Connection,
    id: &str,
    allow_missing: bool,
    apply: impl FnOnce(&mut Value) -> OpResult<()>,
) -> OpResult<Value> {
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    let mut run = get(&tx, id)?;
    if run.is_null() {
        if allow_missing {
            return Ok(Value::Null);
        }
        return Err(failed("Scheduled run no longer exists"));
    }
    apply(&mut run)?;
    let result = &run["result"];
    let unread = result["unread"]
        .as_bool()
        .ok_or_else(|| failed("Invalid unread status"))?;
    let changed = tx
        .execute(
            "UPDATE scheduled_task_runs SET result=?, unread=?, archived_at=? WHERE id=?",
            params![
                json_string(result),
                i64::from(unread),
                result["archivedAt"].as_str(),
                id
            ],
        )
        .map_err(sql_failed)?;
    if changed != 1 {
        return Err(failed("Scheduled run update refused"));
    }
    let committed = get(&tx, id)?;
    if committed.is_null() {
        return Err(failed("Missing scheduled run after update"));
    }
    tx.commit().map_err(sql_failed)?;
    Ok(committed)
}

pub(super) fn update_state(conn: &Connection, input: &Value) -> OpResult<Value> {
    let id = req_str(input, "id")?;
    let archived = input["archived"].as_bool();
    let unread = input["unread"].as_bool();
    if archived.is_none() && unread.is_none() {
        return Err(failed("Expected archived or unread"));
    }
    mutate(conn, &id, true, |run| {
        if run["result"].is_null() {
            run["result"] = json!({
                "outcome":"unknown","summary":run["summary"],
                "severity":if run["error"].as_str().is_some_and(|e|!e.is_empty()){"error"}else{"info"},
                "unread":false,"archivedAt":null,"changedFiles":[],"stopReason":null
            });
        }
        let result = &mut run["result"];
        if let Some(unread) = unread {
            result["unread"] = Value::Bool(unread);
        }
        match archived {
            Some(true) => {
                result["unread"] = Value::Bool(false);
                result["archivedAt"] =
                    Value::String(opt_str_value(input.get("archivedAt")).unwrap_or_else(now_iso));
            }
            Some(false) => result["archivedAt"] = Value::Null,
            None => {}
        }
        Ok(())
    })
}

pub(super) fn retry(conn: &Connection, input: &Value) -> OpResult<Value> {
    let id = req_str(input, "id")?;
    let phase = req_str(input, "phase")?;
    mutate(conn, &id, false, |run| {
        if run["status"] != "failed" || !run["result"].is_object() {
            return Err(failed("Retry requires a failed attempt with a result"));
        }
        let result = &mut run["result"];
        let reason = result["stopReason"].as_str();
        match phase.as_str() {
            "retry-pending" if !matches!(reason, Some("retry-attempt" | "retry-cancelled")) => {}
            "retry-attempt" | "retry-cancelled" if reason == Some("retry-pending") => {}
            _ => return Err(failed("Stale schedule retry transition")),
        }
        result["unread"] = Value::Bool(phase == "retry-cancelled");
        result["archivedAt"] = if phase == "retry-attempt" {
            Value::String(now_iso())
        } else {
            Value::Null
        };
        result["stopReason"] = Value::String(phase);
        Ok(())
    })?;
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::reader::schedule_runs::inbox;
    use crate::writer::{execute_op, tests::thread_fixture};

    fn db() -> Result<Connection, String> {
        let conn = thread_fixture()?;
        crate::migrations::configure_connection(&conn, false)?;
        execute_op(&conn,"upsert_schedule_reviewed",&json!({"expectedConfig":null,"task":{"id":"s","name":"test","config":{"model":"original"},"enabled":true,"lastStatus":"never","createdAt":"now","updatedAt":"now"}})).map_err(|e|e.message)?;
        for id in ["a", "b", "c"] {
            insert(&conn,&json!({"id":id,"threadId":"t1","scheduleId":"s","status":"failed","startedAt":"2026","summary":"Ｃａｆｅ́ ﬁle","result":{"unread":true,"archivedAt":null,"stopReason":"runtime-error","changedFiles":["partial"]}})).map_err(|e|e.message)?;
        }
        Ok(conn)
    }
    #[test]
    fn snapshot_pages_ties_searches_unicode_and_counts_the_whole_inbox() -> Result<(), String> {
        let conn = db()?;
        let first = inbox(
            &conn,
            &json!({"filter":"unread","search":"CAFÉ FILE","limit":1}),
            true,
        )
        .map_err(|e| e.message)?;
        assert_eq!(first["runs"][0]["id"], "c");
        assert_eq!(first["runs"].as_array().map(Vec::len), Some(1));
        assert_eq!(first["unreadCount"], 3);
        let second = inbox(
            &conn,
            &json!({"filter":"all","cursor":"2026|c","search":"café"}),
            false,
        )
        .map_err(|e| e.message)?;
        assert_eq!(second[0]["id"], "b");
        assert_eq!(second[1]["id"], "a");
        assert!(inbox(&conn, &json!({"filter":"all","limit":101}), false).is_err());
        let archived = update_state(
            &conn,
            &json!({"id":"b","archived":true,"unread":true,"archivedAt":"today"}),
        )
        .map_err(|e| e.message)?;
        assert_eq!(archived["result"]["unread"], false);
        let page = inbox(&conn, &json!({"filter":"archived"}), true).map_err(|e| e.message)?;
        assert_eq!(page["runs"], json!([archived]));
        assert_eq!(page["unreadCount"], 2);
        Ok(())
    }
    #[test]
    fn unread_changes_do_not_overwrite_corrupt_rows_or_acknowledge_failed_readback()
    -> Result<(), String> {
        let conn = db()?;
        conn.execute_batch(
            "UPDATE scheduled_task_runs SET result='broken' WHERE id='a';
        UPDATE scheduled_task_runs SET result=X'ff' WHERE id='b';
        CREATE TRIGGER reject AFTER UPDATE ON scheduled_task_runs WHEN NEW.id='c'
        BEGIN UPDATE scheduled_task_runs SET result='bad' WHERE id='c'; END;",
        )
        .map_err(|e| e.to_string())?;
        for id in ["a", "b", "c"] {
            assert!(update_state(&conn, &json!({"id":id,"unread":false})).is_err());
        }
        let intact: i64 = conn
            .query_row(
                "SELECT count(*) FROM scheduled_task_runs WHERE unread=1",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(intact, 3);
        assert_eq!(
            get(&conn, "c").map_err(|e| e.message)?["result"]["changedFiles"],
            json!(["partial"])
        );
        Ok(())
    }
    #[test]
    fn retry_updates_preserve_details_and_reject_stale_completion() -> Result<(), String> {
        let conn = db()?;
        for id in ["a", "b", "c"] {
            retry(&conn, &json!({"id":id,"phase":"retry-pending"})).map_err(|e| e.message)?;
        }
        retry(&conn, &json!({"id":"a","phase":"retry-attempt"})).map_err(|e| e.message)?;
        retry(&conn, &json!({"id":"b","phase":"retry-cancelled"})).map_err(|e| e.message)?;
        assert!(retry(&conn, &json!({"id":"b","phase":"retry-attempt"})).is_err());
        execute_op(
            &conn,
            "interrupt_schedule_runs",
            &json!({"scheduleId":"s","completedAt":"now"}),
        )
        .map_err(|e| e.message)?;
        assert!(retry(&conn, &json!({"id":"c","phase":"retry-attempt"})).is_err());
        let a = get(&conn, "a").map_err(|e| e.message)?;
        assert!(a["result"]["archivedAt"].is_string());
        assert_eq!(a["result"]["changedFiles"], json!(["partial"]));
        assert_eq!(
            get(&conn, "b").map_err(|e| e.message)?["result"]["unread"],
            true
        );
        assert_eq!(
            get(&conn, "c").map_err(|e| e.message)?["status"],
            "interrupted"
        );
        Ok(())
    }

    #[test]
    fn changed_config_or_deleted_schedule_cannot_be_replaced_by_a_stale_review()
    -> Result<(), String> {
        let conn = db()?;
        let request = json!({"expectedConfig":r#"{"model":"original"}"#,"task":{"id":"s","config":{},"lastStatus":"never","createdAt":"today","updatedAt":"today"}});
        conn.execute_batch("UPDATE scheduled_tasks SET config='unsupported'")
            .map_err(|e| e.to_string())?;
        assert!(execute_op(&conn, "upsert_schedule_reviewed", &request).is_err());
        conn.execute_batch("DELETE FROM scheduled_tasks")
            .map_err(|e| e.to_string())?;
        assert!(execute_op(&conn, "upsert_schedule_reviewed", &request).is_err());
        Ok(())
    }

    #[test]
    fn prune_refusal_rolls_back_the_run_insert() -> Result<(), String> {
        let conn = db()?;
        for i in 0..20 {
            insert(&conn,&json!({"id":format!("row-{i}"),"threadId":"t1","scheduleId":"s","status":"succeeded","startedAt":"today"})).map_err(|e|e.message)?;
        }
        conn.execute_batch("CREATE TRIGGER block BEFORE DELETE ON scheduled_task_runs BEGIN SELECT RAISE(ABORT,'refused'); END;").map_err(|e|e.to_string())?;
        assert!(insert(&conn,&json!({"id":"new","threadId":"t1","scheduleId":"s","status":"succeeded","startedAt":"today"})).is_err());
        assert_eq!(get(&conn, "new").map_err(|e| e.message)?, Value::Null);
        Ok(())
    }
}
