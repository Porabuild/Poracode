//! Acknowledging a loss of history changes evidence only. A later refusal
//! can land between dispatch and BEGIN, even within the same episode.
use super::{OpResult, failed, sql_failed};
use rusqlite::{Connection, Transaction, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Acknowledgement {
    thread_id: String,
    episode_id: String,
    current_epoch: i64,
    reason: String,
    refused_events: i64,
    refused_bytes: i64,
    extra_events: i64,
    extra_bytes: i64,
    now: i64,
}

pub(super) fn acknowledge(conn: &Connection, params: &Value) -> OpResult<Value> {
    let ack: Acknowledgement = serde_json::from_value(params.clone())
        .map_err(|_| failed("Invalid gap acknowledgement"))?;
    const MAX_SAFE: i64 = 9_007_199_254_740_991;
    if [
        ack.current_epoch,
        ack.refused_events,
        ack.refused_bytes,
        ack.extra_events,
        ack.extra_bytes,
    ]
    .into_iter()
    .any(|value| !(0..=MAX_SAFE).contains(&value))
    {
        return Err(failed("Invalid history loss counters"));
    }
    let episode =
        uuid::Uuid::parse_str(&ack.episode_id).map_err(|_| failed("Invalid gap identity"))?;
    if episode.to_string() != ack.episode_id {
        return Err(failed("Expected a canonical gap identity"));
    }
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    let armed = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM runtime_persistence_epoch
          WHERE id=1 AND armed=1 AND epoch=?)",
            [ack.current_epoch],
            |row| row.get::<_, bool>(0),
        )
        .map_err(sql_failed)?;
    if !armed {
        return Err(failed("Runtime history owner is no longer armed"));
    }
    let changed = tx
        .execute(
            "DELETE FROM thread_runtime_gaps
         WHERE thread_id=? AND episode_id=? COLLATE NOCASE
           AND refused_events=? AND refused_bytes=?",
            params![
                ack.thread_id,
                ack.episode_id,
                ack.refused_events,
                ack.refused_bytes
            ],
        )
        .map_err(sql_failed)?;
    if changed != 1 {
        return Ok(Value::Null);
    }
    tx.execute(
        "DELETE FROM thread_runtime_epoch_touches WHERE thread_id=? AND epoch!=?",
        params![ack.thread_id, ack.current_epoch],
    )
    .map_err(sql_failed)?;
    let counters = tx
        .query_row(
            "INSERT INTO thread_runtime_gap_notices
         (thread_id, acknowledged_token, source, reason, refused_events, refused_bytes,
          acknowledged_count, first_acknowledged_at, last_acknowledged_at)
         VALUES (?1,?2,'exact',?3,?4+?5,?6+?7,1,?8,?8)
         ON CONFLICT(thread_id) DO UPDATE SET
          acknowledged_token=excluded.acknowledged_token, source=excluded.source,
          reason=excluded.reason,
          refused_events=refused_events+excluded.refused_events,
          refused_bytes=refused_bytes+excluded.refused_bytes,
          acknowledged_count=acknowledged_count+1,
          last_acknowledged_at=excluded.last_acknowledged_at
         RETURNING refused_events, refused_bytes, acknowledged_count, first_acknowledged_at",
            params![
                ack.thread_id,
                format!("gap2:e{episode}"),
                ack.reason,
                ack.refused_events,
                ack.extra_events,
                ack.refused_bytes,
                ack.extra_bytes,
                ack.now
            ],
            |row| {
                Ok(json!({
                    "refusedEvents":row.get::<_,i64>(0)?,
                    "refusedBytes":row.get::<_,i64>(1)?,
                    "acknowledgedCount":row.get::<_,i64>(2)?,
                    "firstAcknowledgedAt":row.get::<_,i64>(3)?,
                }))
            },
        )
        .map_err(sql_failed)?;
    if ["refusedEvents", "refusedBytes", "acknowledgedCount"]
        .iter()
        .any(|key| {
            counters[*key]
                .as_i64()
                .is_none_or(|value| !(0..=MAX_SAFE).contains(&value))
        })
    {
        return Err(failed("History loss counters out of range"));
    }
    tx.commit().map_err(sql_failed)?;
    Ok(counters)
}
