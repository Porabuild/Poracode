//! Cluster 6 write operations: durable usage events and the per-thread token
//! ledger, mirroring `src/host/db/usageEvents.ts` and
//! `src/host/profile/usageLedger.ts` (`recordUsageSpentFromRuntimeEvents` for
//! a single `usage.spent` sample, writing `usage_token_ledger`,
//! `usage_token_samples`, `thread_token_usage`, and `usage_events`).
//!
//! Deviation: historical list-price estimation (`historicalTokenEstimate` in
//! `@poracode/agents-usage`) is not ported; samples that price under a known
//! model will carry no `estimate` and zero estimated thread cost here. All
//! counter/sample/token-delta logic is identical.

use rusqlite::{Connection, params};
use serde_json::{Map, Value};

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

#[derive(Clone, Default)]
struct TokenCategories {
    input: i64,
    output: i64,
    cache_read: i64,
    cache_write: i64,
    cache_write_1h: Option<i64>,
}

fn parse_tokens(value: Option<&Value>) -> Option<TokenCategories> {
    let object = value?.as_object()?;
    let get = |key: &str| object.get(key).and_then(Value::as_i64);
    Some(TokenCategories {
        input: get("input")?,
        output: get("output")?,
        cache_read: get("cacheRead")?,
        cache_write: get("cacheWrite")?,
        cache_write_1h: get("cacheWrite1h"),
    })
}

fn parse_tokens_lenient(value: Option<&Value>) -> Option<TokenCategories> {
    let parsed = parse_tokens(value)?;
    if parsed.input < 0
        || parsed.output < 0
        || parsed.cache_read < 0
        || parsed.cache_write < 0
        || parsed.cache_write_1h.is_some_and(|v| v < 0)
    {
        return None;
    }
    Some(parsed)
}

fn tokens_to_json(tokens: &TokenCategories) -> Value {
    let mut map = Map::new();
    map.insert("input".to_string(), Value::Number(tokens.input.into()));
    map.insert("output".to_string(), Value::Number(tokens.output.into()));
    map.insert(
        "cacheRead".to_string(),
        Value::Number(tokens.cache_read.into()),
    );
    map.insert(
        "cacheWrite".to_string(),
        Value::Number(tokens.cache_write.into()),
    );
    if let Some(one_h) = tokens.cache_write_1h {
        map.insert("cacheWrite1h".to_string(), Value::Number(one_h.into()));
    }
    Value::Object(map)
}

fn token_delta(current: &TokenCategories, previous: &TokenCategories) -> Option<TokenCategories> {
    let delta = TokenCategories {
        input: current.input - previous.input,
        output: current.output - previous.output,
        cache_read: current.cache_read - previous.cache_read,
        cache_write: current.cache_write - previous.cache_write,
        cache_write_1h: match (current.cache_write_1h, previous.cache_write_1h) {
            (Some(cur), Some(prev)) => Some(cur - prev),
            _ => None,
        },
    };
    if delta.input < 0
        || delta.output < 0
        || delta.cache_read < 0
        || delta.cache_write < 0
        || delta.cache_write_1h.is_some_and(|v| v < 0)
    {
        return None;
    }
    Some(delta)
}

#[derive(Clone)]
struct Money {
    amount: f64,
    currency: String,
}

fn parse_money(value: Option<&Value>) -> Option<Money> {
    let object = value?.as_object()?;
    let amount = object.get("amount").and_then(Value::as_f64)?;
    let currency = object.get("currency").and_then(Value::as_str)?;
    if !(amount.is_finite() && amount >= 0.0)
        || currency.len() != 3
        || !currency.chars().all(|ch| ch.is_ascii_uppercase())
    {
        return None;
    }
    Some(Money {
        amount,
        currency: currency.to_string(),
    })
}

fn money_to_json(money: &Money) -> Value {
    serde_json::json!({"amount": money.amount, "currency": money.currency})
}

fn base_agent_kind(kind: &str) -> &str {
    match kind.find(':') {
        Some(index) if index > 0 => &kind[..index],
        _ => kind,
    }
}

fn cost_details_json(version_tokens: Option<&TokenCategories>, observed: Option<&Money>) -> String {
    let mut map = Map::new();
    map.insert("version".to_string(), Value::Number(1.into()));
    if let Some(tokens) = version_tokens {
        map.insert("tokens".to_string(), tokens_to_json(tokens));
    }
    if let Some(observed) = observed {
        map.insert("observed".to_string(), money_to_json(observed));
    }
    json_string(&Value::Object(map))
}

/// Validate a stored `usage_token_ledger.cost_details` row the way
/// `usageCostRecordSchema.safeParse` does for the fields the ledger reads.
/// Returns `None` for "no usable previous record", `Some(Err(()))` for an
/// invalid record (the sample is skipped), `Some(Ok(..))` for a valid one.
type StoredCostRecord = (Option<TokenCategories>, Option<Money>);

fn parse_stored_cost_record(raw: &Option<String>) -> Option<Result<StoredCostRecord, ()>> {
    let raw = raw.as_deref()?;
    let parsed: Value = serde_json::from_str(raw).ok()?;
    let object = parsed.as_object()?;
    if object.get("version").and_then(Value::as_i64) != Some(1) {
        return Some(Err(()));
    }
    let tokens = match object.get("tokens") {
        None => None,
        Some(value) => match parse_tokens_lenient(Some(value)) {
            Some(tokens) => Some(tokens),
            None => return Some(Err(())),
        },
    };
    let observed = match object.get("observed") {
        None => None,
        Some(value) => match parse_money(Some(value)) {
            Some(money) => Some(money),
            None => return Some(Err(())),
        },
    };
    Some(Ok((tokens, observed)))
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
        .cloned()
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
    let mut tokens: Option<TokenCategories> = parse_tokens(usage.get("tokens"));
    let mut observed: Option<Money> = usage.get("cost").and_then(parse_money_once);
    let mut observed_delta_order = false;
    let mut amount: i64 = 0;

    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    if cumulative {
        let base = base_agent_kind(&provider).to_string();
        let mut stmt = tx
            .prepare(
                "SELECT last_counter, cost_details FROM usage_token_ledger \
                 WHERE scope_id = ? AND epoch = ? \
                   AND (provider = ? OR substr(provider, 1, instr(provider, ':') - 1) = ?) \
                 ORDER BY last_counter DESC",
            )
            .map_err(sql_failed)?;
        let mapped = stmt
            .query_map(params![scope_id, epoch, base, base], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, Option<String>>(1)?))
            })
            .map_err(sql_failed)?;
        let mut baselines = Vec::new();
        for row in mapped {
            baselines.push(row.map_err(sql_failed)?);
        }
        drop(stmt);
        match baselines.first() {
            None => {
                tx.execute(
                    "INSERT INTO usage_token_ledger (provider, scope_id, epoch, last_counter, cost_details) \
                     VALUES (?, ?, ?, ?, ?) \
                     ON CONFLICT(provider, scope_id, epoch) DO UPDATE SET \
                       last_counter = excluded.last_counter, cost_details = excluded.cost_details",
                    params![
                        provider,
                        scope_id,
                        epoch,
                        counter,
                        cost_details_json(tokens.as_ref(), observed.as_ref())
                    ],
                )
                .map_err(sql_failed)?;
                amount = if fresh { counter } else { 0 };
            }
            Some((last_counter, _)) => {
                let delta = counter - last_counter;
                if delta > 0 {
                    let mut parsed_records: Vec<Option<Result<_, ()>>> = Vec::new();
                    let mut invalid = false;
                    for (_, raw) in &baselines {
                        match parse_stored_cost_record(raw) {
                            Some(Err(())) => {
                                invalid = true;
                                parsed_records.push(Some(Err(())));
                            }
                            other => parsed_records.push(other),
                        }
                    }
                    if invalid {
                        return Ok(Value::Null);
                    }
                    let previous = parsed_records
                        .first()
                        .and_then(|record| record.clone())
                        .and_then(Result::ok);
                    let previous_tokens = previous
                        .as_ref()
                        .and_then(|(prev_tokens, _)| prev_tokens.clone());
                    let previous_observed = previous
                        .as_ref()
                        .and_then(|(_, prev_observed)| prev_observed.clone());
                    tokens = match (&tokens, &previous_tokens) {
                        (Some(current), Some(previous)) => token_delta(current, previous),
                        _ => None,
                    };
                    observed_delta_order = true;
                    observed = match (&observed, &previous_observed) {
                        (Some(current_cost), Some(previous_cost))
                            if current_cost.currency == previous_cost.currency
                                && current_cost.amount >= previous_cost.amount =>
                        {
                            Some(Money {
                                amount: current_cost.amount - previous_cost.amount,
                                currency: current_cost.currency.clone(),
                            })
                        }
                        _ => None,
                    };
                    let original_tokens = parse_tokens(usage.get("tokens"));
                    let original_observed = usage.get("cost").and_then(parse_money_once);
                    tx.execute(
                        "INSERT INTO usage_token_ledger (provider, scope_id, epoch, last_counter, cost_details) \
                         VALUES (?, ?, ?, ?, ?) \
                         ON CONFLICT(provider, scope_id, epoch) DO UPDATE SET \
                           last_counter = excluded.last_counter, cost_details = excluded.cost_details",
                        params![
                            provider,
                            scope_id,
                            epoch,
                            counter,
                            cost_details_json(original_tokens.as_ref(), original_observed.as_ref())
                        ],
                    )
                    .map_err(sql_failed)?;
                    amount = delta;
                }
            }
        }
    } else {
        let sample_id = usage
            .get("sampleId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let counted_tokens_json: Option<String> = tokens
            .as_ref()
            .map(|value| json_string(&tokens_to_json(value)));
        let prior: Option<(Option<i64>, Option<String>)> = tx
            .query_row(
                "SELECT counted, counted_tokens FROM usage_token_samples WHERE sample_id = ?",
                [&sample_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .ok();
        match prior {
            None => {
                tx.execute(
                    "INSERT INTO usage_token_samples (sample_id, ts, counted, counted_tokens) \
                     VALUES (?, ?, ?, ?)",
                    params![sample_id, ts, counter, counted_tokens_json],
                )
                .map_err(sql_failed)?;
                amount = counter;
            }
            Some((counted, counted_tokens_raw)) => {
                let Some(prior_counted) = counted else {
                    return Ok(Value::Null);
                };
                if counter <= prior_counted {
                    return Ok(Value::Null);
                }
                let previous_tokens = counted_tokens_raw
                    .as_deref()
                    .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                    .and_then(|value| parse_tokens_lenient(Some(&value)));
                tokens = match (&tokens, &previous_tokens) {
                    (Some(current), Some(previous)) => token_delta(current, previous),
                    _ => None,
                };
                observed = None;
                tx.execute(
                    "UPDATE usage_token_samples SET counted = ?, counted_tokens = ? WHERE sample_id = ?",
                    params![counter, counted_tokens_json, sample_id],
                )
                .map_err(sql_failed)?;
                amount = counter - prior_counted;
            }
        }
    }

    if amount < 0 || (amount == 0 && (cumulative || observed.is_none())) {
        tx.commit().map_err(sql_failed)?;
        return Ok(Value::Null);
    }
    if let Some(current) = &tokens
        && current.input + current.output + current.cache_read + current.cache_write != amount
    {
        tokens = None;
    }
    let usage_model = usage
        .get("model")
        .and_then(Value::as_str)
        .map(str::to_string);
    let model: Option<String> = match &usage_model {
        Some(model) => Some(model.clone()),
        None => {
            if helper.is_some() {
                None
            } else {
                thread_model
            }
        }
    };
    let mut cost_map = Map::new();
    cost_map.insert("version".to_string(), Value::Number(1.into()));
    if let Some(usage_model_value) = &usage_model {
        cost_map.insert(
            "model".to_string(),
            Value::String(usage_model_value.clone()),
        );
    }
    if let Some(current_tokens) = &tokens {
        cost_map.insert("tokens".to_string(), tokens_to_json(current_tokens));
    }
    if let Some(current_observed) = &observed {
        // The delta branch in usageLedger.ts constructs {currency, amount}.
        let observed_json = if observed_delta_order {
            serde_json::json!({"currency": current_observed.currency, "amount": current_observed.amount})
        } else {
            money_to_json(current_observed)
        };
        cost_map.insert("observed".to_string(), observed_json);
    }
    let cost_details = json_string(&Value::Object(cost_map));
    insert_usage_event(
        &tx,
        ts,
        "tokens_v2",
        Some(provider.clone()),
        model.clone(),
        None,
        false,
        None,
        None,
        amount as f64,
        Some(cost_details),
    )?;
    if amount > 0 {
        let usd = observed
            .as_ref()
            .filter(|money| money.currency == "USD")
            .map(|money| money.amount);
        let member = match &helper {
            None => "lead".to_string(),
            Some(map) => match map.get("crewRoleId").and_then(Value::as_str) {
                Some(role) => format!("role:{role}"),
                None => "helper".to_string(),
            },
        };
        let (input, output, cache_read, cache_write) =
            tokens.as_ref().map_or((0, 0, 0, 0), |value| {
                (
                    value.input,
                    value.output,
                    value.cache_read,
                    value.cache_write,
                )
            });
        tx.execute(
            "INSERT INTO thread_token_usage \
               (thread_id, member, provider, model, input, output, cache_read, cache_write, total, \
                cost_usd, priced_total, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
             ON CONFLICT(thread_id, member, provider, model) DO UPDATE SET \
               input = input + excluded.input, \
               output = output + excluded.output, \
               cache_read = cache_read + excluded.cache_read, \
               cache_write = cache_write + excluded.cache_write, \
               total = total + excluded.total, \
               cost_usd = cost_usd + excluded.cost_usd, \
               priced_total = priced_total + excluded.priced_total, \
               updated_at = excluded.updated_at",
            params![
                thread_id,
                member,
                provider,
                model.clone().unwrap_or_default(),
                input,
                output,
                cache_read,
                cache_write,
                amount,
                usd.unwrap_or(0.0),
                if usd.is_some() { amount } else { 0 },
                ts
            ],
        )
        .map_err(sql_failed)?;
    }
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

fn parse_money_once(value: &Value) -> Option<Money> {
    parse_money(Some(value))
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
