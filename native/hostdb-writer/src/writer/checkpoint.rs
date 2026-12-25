//! Durable checkpoint journal. A lost confirmation must never let a retry
//! remove messages written after the original rewind.
use super::{
    OpResult, cluster2::truncate_in_transaction, cluster5::now_ms, failed, json_string,
    opt_str_value, req_str, sql_failed,
};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const PROVIDER_PHASES: &[&str] = &[
    "pending",
    "completed",
    "failed",
    "ambiguous",
    "skipped_no_turns",
    "skipped_missing_checkpoint",
];
const FILES_PHASES: &[&str] = &[
    "pending",
    "completed",
    "failed",
    "skipped_no_location",
    "skipped_missing_checkpoint",
];
const TRUNCATE_PHASES: &[&str] = &["pending", "completed", "noop"];
const OUTCOMES: &[&str] = &[
    "running",
    "completed",
    "completed_local_only",
    "ambiguous",
    "failed",
];

fn phase<'a>(value: &'a str, allowed: &[&str]) -> OpResult<&'a str> {
    if allowed.contains(&value) {
        Ok(value)
    } else {
        Err(failed("Invalid checkpoint revert journal phase."))
    }
}

type CheckpointRowTuple = (
    String,
    String,
    String,
    i64,
    Option<String>,
    Option<String>,
    Option<String>,
    String,
    String,
    String,
    Option<String>,
    String,
    i64,
    i64,
);

fn checkpoint_row_to_json(conn: &Connection, operation_key: &str) -> OpResult<Option<Value>> {
    let row: Option<CheckpointRowTuple> = conn
        .query_row(
            "SELECT operation_key, thread_id, checkpoint_item_id, num_turns, \
             project_location_json, config_json, provider_anchor_json, provider_phase, \
             files_phase, truncate_phase, removed_anchors_json, outcome, created_at, updated_at \
             FROM checkpoint_revert_operations WHERE operation_key = ?",
            [operation_key],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                    row.get(8)?,
                    row.get(9)?,
                    row.get(10)?,
                    row.get(11)?,
                    row.get(12)?,
                    row.get(13)?,
                ))
            },
        )
        .optional()
        .map_err(sql_failed)?;
    let Some(row) = row else {
        return Ok(None);
    };
    let removed_anchors = row
        .10
        .as_deref()
        .map(serde_json::from_str::<Vec<String>>)
        .transpose()
        .map_err(|_| failed("Invalid checkpoint revert anchors."))?
        .unwrap_or_default();
    Ok(Some(serde_json::json!({
        "operationKey": row.0,
        "threadId": row.1,
        "checkpointItemId": row.2,
        "numTurns": row.3,
        "projectLocationJson": row.4,
        "configJson": row.5,
        "providerAnchorJson": row.6,
        "providerPhase": phase(&row.7, PROVIDER_PHASES)?,
        "filesPhase": phase(&row.8, FILES_PHASES)?,
        "truncatePhase": phase(&row.9, TRUNCATE_PHASES)?,
        "removedAnchors": removed_anchors,
        "outcome": phase(&row.11, OUTCOMES)?,
        "createdAt": row.12,
        "updatedAt": row.13,
    })))
}

/// The journal row of an operation, or null before its first attempt.
pub(super) fn read(conn: &Connection, params: &Value) -> OpResult<Value> {
    let row = checkpoint_row_to_json(conn, &req_str(params, "operationKey")?)?;
    Ok(row.unwrap_or_default())
}

fn count_rollback_turns(
    conn: &Connection,
    thread_id: &str,
    checkpoint: Option<i64>,
) -> OpResult<i64> {
    let Some(position) = checkpoint else {
        return Ok(0);
    };
    let completed: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM thread_completed_turns WHERE thread_id = ?",
            [thread_id],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;
    if completed > 0 {
        return conn
            .query_row(
                "SELECT COUNT(DISTINCT c.anchor_item_id) FROM thread_completed_turns c \
                 JOIN thread_runtime_items i \
                   ON i.thread_id = c.thread_id AND i.item_id = c.anchor_item_id \
                 WHERE c.thread_id = ? AND i.position > ?",
                params![thread_id, position],
                |row| row.get(0),
            )
            .map_err(sql_failed);
    }
    conn.query_row(
        "SELECT COUNT(*) FROM thread_runtime_items \
         WHERE thread_id = ? AND position > ? AND type = 'assistant_message'",
        params![thread_id, position],
        |row| row.get(0),
    )
    .map_err(sql_failed)
}

pub(super) fn claim(
    conn: &Connection,
    params: &Value,
    require_checkpoint: bool,
) -> OpResult<Value> {
    let operation_key = req_str(params, "operationKey")?;
    let thread_id = req_str(params, "threadId")?;
    let checkpoint_item_id = req_str(params, "checkpointItemId")?;
    let explicit_location: Option<Option<String>> = match params.get("explicitProjectLocationJson")
    {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(text)) => Some(Some(text.clone())),
        Some(_) => return Err(failed("Invalid explicit project location.")),
    };
    let now = now_ms(params);
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    // Admission and claim share one snapshot. Missing targets must not
    // allocate a journal row or start any provider or file work.
    let position: Option<i64> = tx
        .query_row(
            "SELECT position FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?",
            params![thread_id, checkpoint_item_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql_failed)?;
    let missing = require_checkpoint && position.is_none();
    if let Some(existing) = checkpoint_row_to_json(&tx, &operation_key)? {
        let stored_thread = existing
            .get("threadId")
            .and_then(Value::as_str)
            .unwrap_or("");
        let stored_checkpoint = existing
            .get("checkpointItemId")
            .and_then(Value::as_str)
            .unwrap_or("");
        if stored_thread != thread_id || stored_checkpoint != checkpoint_item_id {
            return Err(failed(format!(
                "Checkpoint revert operation key \"{operation_key}\" was already used for a different target."
            )));
        }
        if let Some(explicit) = &explicit_location {
            let stored_location = existing
                .get("projectLocationJson")
                .and_then(Value::as_str)
                .map(str::to_string);
            if explicit != &stored_location {
                return Err(failed(format!(
                    "Checkpoint revert operation key \"{operation_key}\" was already used with a different project location."
                )));
            }
        }
        let outcome = existing
            .get("outcome")
            .and_then(Value::as_str)
            .unwrap_or("");
        let kind = if matches!(outcome, "completed" | "completed_local_only" | "ambiguous") {
            "replay"
        } else {
            "resume"
        };
        if missing && kind == "resume" {
            update(
                &tx,
                &json!({"operationKey":operation_key,"now":now,
                "update":{"outcome":"completed","truncatePhase":"noop","removedAnchors":[]}}),
            )?;
            tx.commit().map_err(sql_failed)?;
            return Ok(json!({"kind":"missing"}));
        }
        if require_checkpoint {
            let result = plan_claim(&tx, existing, kind, now)?;
            tx.commit().map_err(sql_failed)?;
            return Ok(result);
        }
        return Ok(json!({"kind":kind,"row":existing}));
    }
    if missing {
        return Ok(json!({"kind":"missing"}));
    }
    let num_turns = count_rollback_turns(&tx, &thread_id, position)?;
    tx.execute(
        "INSERT INTO checkpoint_revert_operations \
           (operation_key, thread_id, checkpoint_item_id, num_turns, \
            project_location_json, config_json, provider_phase, files_phase, \
            truncate_phase, removed_anchors_json, outcome, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, 'pending', 'pending', 'pending', NULL, 'running', ?, ?)",
        params![
            operation_key,
            thread_id,
            checkpoint_item_id,
            num_turns,
            opt_str_value(params.get("projectLocationJson")),
            opt_str_value(params.get("configJson")),
            now,
            now,
        ],
    )
    .map_err(sql_failed)?;
    let row = checkpoint_row_to_json(&tx, &operation_key)?
        .ok_or_else(|| failed("Failed to read back the claimed checkpoint revert operation."))?;
    let result = if require_checkpoint {
        plan_claim(&tx, row, "claimed", now)?
    } else {
        json!({"kind":"claimed","row":row})
    };
    tx.commit().map_err(sql_failed)?;
    Ok(result)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Step {
    Plan,
    Restore,
    Rollback,
    Files,
    Finish,
    Failed,
    Replay,
}

fn local_step(row: &Value) -> Step {
    if row["filesPhase"] == "pending" || row["filesPhase"] == "failed" {
        Step::Files
    } else {
        Step::Finish
    }
}

/// Only an explicit resume may retry a failed absolute restore. Relative
/// rollback is never planned from disk: its dispatch receipt is ambiguous
/// until the supervisor confirms it, including across a process crash.
fn plan_claim(tx: &Transaction<'_>, mut row: Value, kind: &str, now: i64) -> OpResult<Value> {
    let step = if kind == "replay" {
        Step::Replay
    } else {
        let empty = row["numTurns"] == 0 && row["providerPhase"] == "pending";
        if empty || row["outcome"] == "failed" {
            // Reacquire the deletion guard before any retry can touch the worktree.
            let mut changes = json!({"outcome":"running"});
            if empty {
                changes["providerPhase"] = json!("skipped_no_turns");
            }
            row = record(tx, &row, changes, now)?;
        }
        if (row["providerPhase"] == "pending" || row["providerPhase"] == "failed")
            && row["providerAnchorJson"].is_string()
        {
            Step::Restore
        } else if row["providerPhase"] == "pending" {
            Step::Plan
        } else {
            local_step(&row)
        }
    };
    Ok(json!({"kind":kind,"step":step,"row":row}))
}

fn record(tx: &Transaction<'_>, row: &Value, changes: Value, now: i64) -> OpResult<Value> {
    let key = req_str(row, "operationKey")?;
    update(tx, &json!({"operationKey":key,"now":now,"update":changes}))?;
    checkpoint_row_to_json(tx, &key)?.ok_or_else(|| failed("Lost checkpoint revert journal."))
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Event {
    Anchored { anchor: Value },
    Unsupported,
    ProviderCompleted,
    ProviderFailed,
    ProviderAmbiguous,
    RollbackRefused,
    FilesCompleted,
    FilesSkipped,
    FilesFailed,
}

/// The bridge reports an external effect. It cannot choose a new target,
/// clear a completed phase, or authorize a second relative rollback.
pub(super) fn advance(conn: &Connection, params: &Value) -> OpResult<Value> {
    use Event as E;
    let key = req_str(params, "operationKey")?;
    let event = Event::deserialize(&params["event"]).map_err(|e| failed(e.to_string()))?;
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    let row = checkpoint_row_to_json(&tx, &key)?
        .ok_or_else(|| failed("Missing checkpoint revert journal."))?;
    if row["threadId"] != req_str(params, "threadId")?
        || row["checkpointItemId"] != req_str(params, "checkpointItemId")?
        || row["outcome"] != "running"
    {
        return Err(failed("Checkpoint revert target changed or settled."));
    }
    let pending = row["providerPhase"] == "pending";
    let anchored = row["providerAnchorJson"].is_string();
    let relative = !anchored && row["providerPhase"] == "ambiguous";
    let restoring = relative || (anchored && (pending || row["providerPhase"] == "failed"));
    let files = !pending && local_step(&row) == Step::Files;
    let (changes, next) = match event {
        E::Anchored { anchor }
            if pending && !anchored && anchor["version"] == 1 && anchor.get("data").is_some() =>
        {
            (
                json!({"providerAnchorJson":json_string(&anchor)}),
                Step::Restore,
            )
        }
        E::Unsupported if pending && !anchored => {
            (json!({"providerPhase":"ambiguous"}), Step::Rollback)
        }
        E::RollbackRefused if relative => (json!({"providerPhase":"pending"}), Step::Plan),
        E::ProviderCompleted if restoring => {
            (json!({"providerPhase":"completed"}), local_step(&row))
        }
        E::ProviderFailed if restoring || pending => {
            (json!({"providerPhase":"failed"}), local_step(&row))
        }
        E::ProviderAmbiguous if restoring || pending => {
            (json!({"providerPhase":"ambiguous"}), local_step(&row))
        }
        E::FilesCompleted if files => (json!({"filesPhase":"completed"}), Step::Finish),
        E::FilesSkipped if files => (json!({"filesPhase":"skipped_no_location"}), Step::Finish),
        E::FilesFailed if files => (
            json!({"filesPhase":"failed","outcome":"failed"}),
            Step::Failed,
        ),
        _ => return Err(failed("Invalid checkpoint revert transition.")),
    };
    let row = record(&tx, &row, changes, now_ms(params))?;
    tx.commit().map_err(sql_failed)?;
    Ok(json!({"step":next,"row":row}))
}

pub(super) fn update(conn: &Connection, params: &Value) -> OpResult<Value> {
    let operation_key = req_str(params, "operationKey")?;
    let fields = params
        .get("update")
        .and_then(Value::as_object)
        .ok_or_else(|| failed("params.update must be an object"))?;
    let text = |key: &str| {
        fields
            .get(key)
            .map(|v| {
                v.as_str()
                    .ok_or_else(|| failed(format!("Invalid checkpoint field: {key}")))
            })
            .transpose()
    };
    let anchors = fields
        .get("removedAnchors")
        .map(|value| {
            if !value
                .as_array()
                .is_some_and(|items| items.iter().all(Value::is_string))
            {
                return Err(failed("Invalid checkpoint revert anchors."));
            }
            Ok(json_string(value))
        })
        .transpose()?;
    let changes = conn
        .execute(
            "UPDATE checkpoint_revert_operations SET
         updated_at = ?,
         provider_phase = coalesce(?, provider_phase),
         provider_anchor_json = coalesce(?, provider_anchor_json),
         files_phase = coalesce(?, files_phase),
         truncate_phase = coalesce(?, truncate_phase),
         outcome = coalesce(?, outcome),
         removed_anchors_json = coalesce(?, removed_anchors_json)
         WHERE operation_key = ? AND outcome IN ('running', 'failed')",
            params![
                now_ms(params),
                text("providerPhase")?
                    .map(|v| phase(v, PROVIDER_PHASES))
                    .transpose()?,
                text("providerAnchorJson")?,
                text("filesPhase")?
                    .map(|v| phase(v, FILES_PHASES))
                    .transpose()?,
                text("truncatePhase")?
                    .map(|v| phase(v, TRUNCATE_PHASES))
                    .transpose()?,
                text("outcome")?.map(|v| phase(v, OUTCOMES)).transpose()?,
                anchors,
                operation_key,
            ],
        )
        .map_err(sql_failed)?;
    if changes == 0 {
        return Err(failed(format!(
            "Cannot update checkpoint revert operation \"{operation_key}\": missing or already settled."
        )));
    }
    Ok(Value::Null)
}

/// Commit the mutation, removed anchors and terminal outcome together.
/// Older journals can already have a committed truncate awaiting settlement.
pub(super) fn finish(conn: &Connection, params: &Value) -> OpResult<Value> {
    let key = req_str(params, "operationKey")?;
    let thread = req_str(params, "threadId")?;
    let item = req_str(params, "itemId")?;
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    let row = checkpoint_row_to_json(&tx, &key)?
        .ok_or_else(|| failed("Missing checkpoint revert journal."))?;
    if row["threadId"] != thread || row["checkpointItemId"] != item {
        return Err(failed("Checkpoint revert journal target changed."));
    }
    if row["outcome"] != "running" && row["outcome"] != "failed" {
        return Ok(json!({"row":row,"truncated":false,"clearedInterruptedTurn":false}));
    }
    if row["providerPhase"] == "pending"
        || row["filesPhase"] == "pending"
        || row["filesPhase"] == "failed"
    {
        return Err(failed("Checkpoint revert prerequisites are incomplete."));
    }
    let outcome = match row["providerPhase"].as_str() {
        Some("ambiguous") => "ambiguous",
        Some("failed") => "completed_local_only",
        _ => "completed",
    };
    let mut changes = json!({"outcome":outcome});
    let mut receipt = if row["truncatePhase"] == "pending" {
        let mut truncated = truncate_in_transaction(&tx, &thread, &item)?;
        if truncated.get("activeStatus").is_some() || truncated["inherited"] == true {
            return Ok(truncated);
        }
        changes["truncatePhase"] = json!(if truncated["truncated"] == true {
            "completed"
        } else {
            "noop"
        });
        changes["removedAnchors"] = truncated
            .as_object_mut()
            .and_then(|result| result.remove("removedCompletedTurnAnchors"))
            .ok_or_else(|| failed("Missing truncation anchors."))?;
        truncated
    } else {
        json!({"truncated":false,"clearedInterruptedTurn":false})
    };
    update(
        &tx,
        &json!({"operationKey":key,"now":now_ms(params),"update":changes}),
    )?;
    receipt["row"] = checkpoint_row_to_json(&tx, &key)?
        .ok_or_else(|| failed("Lost checkpoint revert journal."))?;
    tx.commit().map_err(sql_failed)?;
    Ok(receipt)
}

/// Pre-binding receipts lack a request digest. Match their canonical command
/// key and any retained journal without attributing them to a new principal.
pub(super) fn matches_remote_target(
    tx: &Transaction<'_>,
    command: &str,
    target: &Value,
) -> OpResult<bool> {
    let key = req_str(target, "operationKey")?;
    let thread = req_str(target, "threadId")?;
    let item = req_str(target, "checkpointItemId")?;
    if command
        .strip_prefix("checkpoint-revert:")
        .is_some_and(|stored| stored != key)
    {
        return Ok(false);
    }
    tx.query_row(
        "SELECT NOT EXISTS (SELECT 1 FROM checkpoint_revert_operations
          WHERE operation_key = ? AND (thread_id <> ? OR checkpoint_item_id <> ?))",
        params![key, thread, item],
        |row| row.get(0),
    )
    .map_err(sql_failed)
}
