//! Commit a transcript and its dependent rows as one authoritative change.
//! A new thread is never visible without its inherited context.
use rusqlite::{Connection, Transaction, TransactionBehavior, params};
use serde_json::{Value, json};

use super::{
    OpResult, ThreadUpsertOptions, cluster2, failed, json_string, req_str, req_value,
    run_thread_upsert, sql_failed,
};

fn clear_evidence(tx: &Connection, id: &str, params: &Value) -> OpResult<()> {
    let epoch = req_value(params, "currentEpoch")?;
    let epoch = if epoch.is_null() {
        None
    } else {
        Some(
            epoch
                .as_i64()
                .ok_or_else(|| failed("Invalid snapshot epoch"))?,
        )
    };
    let gap = req_value(params, "gap")?;
    // Ingress can record another refusal between posting and BEGIN. Only
    // supersede the exact episode and counts observed at the posting boundary.
    if !gap.is_null() {
        let episode = req_value(gap, "episodeId")?;
        if !(episode.is_null() || episode.is_string()) {
            return Err(failed("Invalid gap episode"));
        }
        let events = gap["refusedEvents"]
            .as_i64()
            .ok_or_else(|| failed("Invalid gap count"))?;
        let bytes = gap["refusedBytes"]
            .as_i64()
            .ok_or_else(|| failed("Invalid gap size"))?;
        tx.execute(
            "DELETE FROM thread_runtime_gaps WHERE thread_id=? AND episode_id IS ?
              AND refused_events=? AND refused_bytes=?",
            params![id, episode.as_str(), events, bytes],
        )
        .map_err(sql_failed)?;
    }
    tx.execute(
        "DELETE FROM thread_runtime_epoch_touches WHERE thread_id=?1 AND (?2 IS NULL OR epoch!=?2)",
        params![id, epoch],
    )
    .map_err(sql_failed)?;
    Ok(())
}

fn create_target(tx: &Connection, id: &str, params: &Value, thread: &Value) -> OpResult<()> {
    let sort_order = params["sortOrder"]
        .as_i64()
        .ok_or_else(|| failed("Invalid sort order"))?;
    run_thread_upsert(
        tx,
        thread,
        sort_order,
        &ThreadUpsertOptions {
            runtime_owner: None,
            write_thread_status_source: true,
            write_error_message: true,
        },
    )?;
    tx.execute(
        "INSERT OR IGNORE INTO main_created_threads(thread_id) VALUES (?)",
        [id],
    )
    .map_err(sql_failed)?;
    Ok(())
}

pub(super) fn replace(conn: &Connection, params: &Value, create: bool) -> OpResult<Value> {
    let id = req_str(params, "threadId")?;
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    let snapshot;
    let params = if create {
        let plan = match crate::reader::fork::select(&tx, params, true)? {
            Ok(plan) => plan,
            Err(reason) => return Ok(json!(reason)),
        };
        create_target(&tx, &id, params, &plan.thread)?;
        let (items, turns) = plan.materialize(&tx, params)?;
        let mut data = params.clone();
        data["items"] = items;
        data["turns"] = turns;
        data["contextUsage"] = Value::Null;
        snapshot = data;
        &snapshot
    } else {
        params
    };
    let items = req_value(params, "items")?
        .as_array()
        .ok_or_else(|| failed("Invalid snapshot items"))?;
    let turns = params
        .get("turns")
        .map(|v| v.as_array().ok_or_else(|| failed("Invalid snapshot turns")))
        .transpose()?;
    if !create
        && !tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM threads WHERE id=?)",
                [&id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(sql_failed)?
    {
        return Ok(json!("absent"));
    }
    clear_evidence(&tx, &id, params)?;
    cluster2::replace_items_in_tx(&tx, &id, items)?;
    if let Some(turns) = turns {
        for turn in turns {
            req_str(turn, "startedAt")?;
            req_str(turn, "endedAt")?;
        }
        cluster2::replace_turns_in_tx(&tx, &id, turns)?;
    }
    if let Some(usage) = params.get("contextUsage") {
        cluster2::replace_usage_in_tx(&tx, &id, Some(usage))?;
    }
    if create {
        let source = req_str(params, "sourceThreadId")?;
        tx.execute("INSERT INTO thread_runtime_item_payload_origins
             (thread_id,item_id,format_owner_key,origin_format_version)
             SELECT ?1,o.item_id,o.format_owner_key,o.origin_format_version
             FROM thread_runtime_item_payload_origins o
             JOIN thread_runtime_items s ON s.thread_id=o.thread_id AND s.item_id=o.item_id
             JOIN thread_runtime_items c ON c.thread_id=?1 AND c.item_id=s.item_id AND c.payload=s.payload
             WHERE o.thread_id=?2", params![id,source]).map_err(sql_failed)?;
        tx.execute(
            "INSERT INTO thread_fork_contexts(thread_id,version,content) VALUES (?,1,?)",
            params![id, json_string(&params["items"])],
        )
        .map_err(sql_failed)?;
        // Inherit the parent thread's memory privacy mode (e.g. incognito) and
        // advance the capture cursor past all copied inherited turns so forking
        // neither leaks incognito history nor re-captures parent turns.
        let updated_at = params["createdAt"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map_or_else(super::now_iso, str::to_owned);
        tx.execute(
            "INSERT INTO memory_thread_state(thread_id,mode,last_item_position,updated_at)
             VALUES (
               ?1,
               COALESCE((SELECT mode FROM memory_thread_state WHERE thread_id=?2), 'learn'),
               COALESCE((SELECT MAX(position) FROM thread_runtime_items WHERE thread_id=?1), -1),
               ?3
             )
             ON CONFLICT(thread_id) DO UPDATE SET
               mode = excluded.mode,
               last_item_position = MAX(last_item_position, excluded.last_item_position),
               updated_at = excluded.updated_at",
            params![id, source, updated_at],
        )
        .map_err(sql_failed)?;
    }
    tx.commit().map_err(sql_failed)?;
    Ok(json!("applied"))
}
