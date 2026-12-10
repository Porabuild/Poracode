//! Cluster 6 write operations: durable usage events and the per-thread token
//! ledger, mirroring `src/host/db/usageEvents.ts` and
//! `src/host/profile/usageLedger.ts` (`recordUsageSpentFromRuntimeEvents` for
//! a single `usage.spent` sample, writing `usage_token_ledger`,
//! `usage_token_samples`, `thread_token_usage`, and `usage_events`).
//! Historical list-price estimation is shared with Cluster 2 from
//! `usage_pricing`.

use rusqlite::{Connection, params};
use serde_json::Value;

use super::usage_ledger::{account_sample, finalize_sample, parse_money, parse_tokens};
use super::{OpResult, failed, json_string, opt_str_value, req_str, sql_failed, str_field};

pub fn execute(conn: &Connection, op: &str, params: &Value) -> Option<OpResult<Value>> {
    match op {
        "append_usage_events" => Some(op_append_usage_events(conn, params)),
        "record_usage_token_sample" => Some(op_record_sample(conn, params)),
        _ => None,
    }
}

fn now_ms(params: &Value) -> i64 {
    if let Some(value) = params.get("now").and_then(Value::as_i64) {
        return value;
    }
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[allow(clippy::too_many_arguments)]
fn insert_usage_event(
    conn: &Connection,
    ts: i64,
    kind: &str,
    provider: Option<String>,
    model: Option<String>,
    mode: Option<String>,
    fast: bool,
    effort: Option<String>,
    name: Option<String>,
    value: f64,
    cost_details: Option<String>,
) -> OpResult<()> {
    conn.execute(
        "INSERT INTO usage_events (ts, kind, provider, model, mode, fast, effort, name, value, cost_details) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            ts,
            kind,
            provider,
            model,
            mode,
            i64::from(fast),
            effort,
            name,
            value,
            cost_details
        ],
    )
    .map_err(sql_failed)?;
    Ok(())
}

fn op_append_usage_events(conn: &Connection, params: &Value) -> OpResult<Value> {
    let events = params
        .get("events")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if events.is_empty() {
        return Ok(Value::Null);
    }
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    for event in &events {
        let Some(map) = event.as_object() else {
            continue;
        };
        let ts = map.get("ts").and_then(Value::as_i64).unwrap_or(0);
        let kind = str_field(map, "kind").unwrap_or("");
        let value = map.get("value").and_then(Value::as_f64).unwrap_or(1.0);
        insert_usage_event(
            &tx,
            ts,
            kind,
            opt_str_value(map.get("provider")),
            opt_str_value(map.get("model")),
            opt_str_value(map.get("mode")),
            map.get("fast").and_then(Value::as_bool).unwrap_or(false),
            opt_str_value(map.get("effort")),
            opt_str_value(map.get("name")),
            value,
            map.get("costDetails")
                .filter(|value| !value.is_null())
                .map(json_string),
        )?;
    }
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_record_sample(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let usage_value = match params.get("usage") {
        Some(value) => value.clone(),
        None => params.clone(),
    };
    let usage = usage_value
        .as_object()
        .ok_or_else(|| failed("usage must be an object"))?;
    let thread: Option<(String, String)> = conn
        .query_row(
            "SELECT agent_kind, config FROM threads WHERE id = ?",
            [&thread_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .ok();
    let Some((thread_provider, config_raw)) = thread else {
        return Ok(Value::Null);
    };
    let thread_model: Option<String> =
        serde_json::from_str::<Value>(&config_raw)
            .ok()
            .and_then(|value| {
                value
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            });

    let helper = usage.get("helper").and_then(Value::as_object).cloned();
    let provider = helper
        .as_ref()
        .and_then(|map| map.get("agentKind").and_then(Value::as_str))
        .map(str::to_string)
        .unwrap_or(thread_provider);
    let ts = usage
        .get("occurredAt")
        .and_then(Value::as_i64)
        .unwrap_or_else(|| now_ms(params));
    let counter = usage
        .get("counter")
        .and_then(Value::as_i64)
        .ok_or_else(|| failed("usage.counter must be a number"))?;
    let scope_id = usage
        .get("scopeId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let epoch = usage.get("epoch").and_then(Value::as_i64).unwrap_or(0);
    let fresh = usage.get("fresh").and_then(Value::as_bool).unwrap_or(false);
    let cumulative = usage
        .get("counterKind")
        .and_then(Value::as_str)
        .is_some_and(|kind| kind == "cumulative");
    let sample_id = usage
        .get("sampleId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let tokens = parse_tokens(usage.get("tokens"));
    let observed = usage.get("cost").and_then(|value| parse_money(Some(value)));

    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let Some(outcome) = account_sample(
        &tx, &provider, &scope_id, epoch, counter, fresh, cumulative, &sample_id, ts, tokens,
        observed,
    )?
    else {
        // A skipped sample may still have refreshed the ledger/sample row
        // (for example a non-fresh cumulative baseline); commit those exact
        // writes like the single-op transaction always has.
        tx.commit().map_err(sql_failed)?;
        return Ok(Value::Null);
    };
    let usage_model = usage
        .get("model")
        .and_then(Value::as_str)
        .map(str::to_string);
    let accounted = finalize_sample(
        &tx,
        &thread_id,
        &provider,
        usage_model.as_deref(),
        thread_model.as_deref(),
        helper.as_ref(),
        outcome,
        ts,
    )?;
    insert_usage_event(
        &tx,
        ts,
        "tokens_v2",
        Some(provider),
        accounted.model,
        None,
        false,
        None,
        None,
        accounted.amount as f64,
        Some(accounted.cost_details),
    )?;
    tx.commit().map_err(sql_failed)?;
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

    fn seed_thread(conn: &Connection) -> Result<(), String> {
        conn.execute(
            "INSERT INTO projects (id, name, location_kind, location_path, created_at) \
             VALUES ('p1', 'P', 'posix', '/tmp/p1', '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at) \
             VALUES ('t1', 'p1', 'T', 'claude', '{\"model\":\"unknown-model-xyz\"}', 'inactive', 'none', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    #[test]
    fn cumulative_and_per_call_samples() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        let base_usage = |counter: i64, input: i64| {
            serde_json::json!({
                "counterKind": "cumulative", "counter": counter, "scopeId": "s1",
                "epoch": 1, "fresh": true, "sampleId": "unused", "occurredAt": 1000,
                "tokens": {"input": input, "output": 0, "cacheRead": 0, "cacheWrite": 0},
                "cost": {"amount": 1.5, "currency": "USD"}
            })
        };
        op(
            &conn,
            "record_usage_token_sample",
            serde_json::json!({"threadId": "t1", "usage": base_usage(100, 100)}),
        )?;
        let events: i64 = conn
            .query_row("SELECT count(*) FROM usage_events", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        assert_eq!(events, 1);
        let total: i64 = conn
            .query_row(
                "SELECT total FROM thread_token_usage WHERE thread_id = 't1'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(total, 100);
        // Equal cumulative sample counts nothing.
        op(
            &conn,
            "record_usage_token_sample",
            serde_json::json!({"threadId": "t1", "usage": base_usage(100, 100)}),
        )?;
        let events_after: i64 = conn
            .query_row("SELECT count(*) FROM usage_events", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        assert_eq!(events_after, 1);
        op(
            &conn,
            "append_usage_events",
            serde_json::json!({"events": [{"ts": 2000, "kind": "turn", "provider": "claude"}]}),
        )?;
        Ok(())
    }
}
