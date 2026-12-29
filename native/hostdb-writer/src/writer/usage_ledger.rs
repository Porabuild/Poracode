//! Shared usage-ledger core for Cluster 2 (`apply_runtime_event_batches`,
//! which records `usage.spent` inside the runtime-items transaction) and
//! Cluster 6 (`record_usage_token_sample`, a single sample op).
//!
//! Both paths persist the same `usage_token_ledger` /
//! `usage_token_samples` / `thread_token_usage` rows, but they emit different
//! `usage_events.cost_details` shapes: this module owns the ledger's
//! `{version,tokens,observed}` record, while the event reconciliation record
//! (`version,model,tokens,observed,estimate`) stays in `usage_pricing` and is
//! built by `finalize_sample`.
//!
//! Provider-native payloads are parsed here exactly once for both clusters:
//! token/money validation, cumulative baselines, per-call sample dedupe,
//! delta reconciliation, and ledger/sample persistence.

use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Map, Value};

use super::usage_pricing::{
    ObservedCost, PricingTokens, cost_details_json as event_cost_details_json,
    historical_token_estimate,
};
use super::{OpResult, json_string, sql_failed};
use crate::migrations::transforms::base_agent_kind;

#[derive(Clone, Default)]
pub(crate) struct TokenCategories {
    input: i64,
    output: i64,
    cache_read: i64,
    cache_write: i64,
    cache_write_1h: Option<i64>,
}

pub(crate) fn parse_tokens(value: Option<&Value>) -> Option<TokenCategories> {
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

fn pricing_tokens(tokens: &TokenCategories) -> PricingTokens {
    PricingTokens {
        input: tokens.input,
        output: tokens.output,
        cache_read: tokens.cache_read,
        cache_write: tokens.cache_write,
        cache_write_1h: tokens.cache_write_1h,
    }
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
pub(crate) struct Money {
    amount: f64,
    currency: String,
}

pub(crate) fn parse_money(value: Option<&Value>) -> Option<Money> {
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

/// Persisted `usage_token_ledger.cost_details`. This is deliberately the
/// ledger shape (`version`, `tokens`, `observed`), not the richer
/// `usage_events.cost_details` record built by `finalize_sample`.
fn ledger_cost_details_json(
    version_tokens: Option<&TokenCategories>,
    observed: Option<&Money>,
) -> String {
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

/// Validate a stored ledger cost record the way
/// `usageCostRecordSchema.safeParse` does for the fields the ledger reads.
/// `None` means "no stored record", `Some(Err(()))` an invalid one (skip the
/// sample), `Some(Ok(..))` a usable record.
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

/// Result of applying one `usage.spent` sample to the ledger tables.
pub(crate) struct SampleOutcome {
    pub(crate) amount: i64,
    tokens: Option<TokenCategories>,
    observed: Option<Money>,
    observed_delta_order: bool,
}

#[allow(clippy::too_many_arguments)]
fn write_ledger(
    conn: &Connection,
    provider: &str,
    scope_id: &str,
    epoch: i64,
    counter: i64,
    tokens: Option<&TokenCategories>,
    observed: Option<&Money>,
) -> OpResult<()> {
    conn.execute(
        "INSERT INTO usage_token_ledger (provider, scope_id, epoch, last_counter, cost_details) \
         VALUES (?, ?, ?, ?, ?) \
         ON CONFLICT(provider, scope_id, epoch) DO UPDATE SET \
           last_counter = excluded.last_counter, cost_details = excluded.cost_details",
        params![
            provider,
            scope_id,
            epoch,
            counter,
            ledger_cost_details_json(tokens, observed)
        ],
    )
    .map_err(sql_failed)?;
    Ok(())
}

/// Apply one usage sample exactly as `usageLedger.ts` does, updating
/// `usage_token_ledger` (cumulative) or `usage_token_samples` (per-call) and
/// returning the reconciled delta. `None` means the sample contributes
/// nothing; any ledger/sample write that preceded that decision has already
/// happened and belongs to the caller's transaction.
#[allow(clippy::too_many_arguments)]
pub(crate) fn account_sample(
    conn: &Connection,
    provider: &str,
    scope_id: &str,
    epoch: i64,
    counter: i64,
    fresh: bool,
    cumulative: bool,
    sample_id: &str,
    ts: i64,
    tokens: Option<TokenCategories>,
    observed: Option<Money>,
) -> OpResult<Option<SampleOutcome>> {
    let original_tokens = tokens.clone();
    let original_observed = observed.clone();
    let mut tokens = tokens;
    let mut observed = observed;
    let mut observed_delta_order = false;
    let mut amount: i64 = 0;

    if cumulative {
        let base = base_agent_kind(provider).to_string();
        let mut stmt = conn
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
                write_ledger(
                    conn,
                    provider,
                    scope_id,
                    epoch,
                    counter,
                    tokens.as_ref(),
                    observed.as_ref(),
                )?;
                amount = if fresh { counter } else { 0 };
            }
            Some((last_counter, _)) => {
                let delta = counter - last_counter;
                if delta > 0 {
                    let mut previous: Option<StoredCostRecord> = None;
                    for (index, (_, raw)) in baselines.iter().enumerate() {
                        match parse_stored_cost_record(raw) {
                            Some(Err(())) => return Ok(None),
                            Some(Ok(record)) if index == 0 => {
                                previous = Some(record);
                            }
                            _ => {}
                        }
                    }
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
                    write_ledger(
                        conn,
                        provider,
                        scope_id,
                        epoch,
                        counter,
                        original_tokens.as_ref(),
                        original_observed.as_ref(),
                    )?;
                    amount = delta;
                }
            }
        }
    } else {
        let counted_tokens_json: Option<String> = tokens
            .as_ref()
            .map(|value| json_string(&tokens_to_json(value)));
        let prior: Option<(Option<i64>, Option<String>)> = conn
            .query_row(
                "SELECT counted, counted_tokens FROM usage_token_samples WHERE sample_id = ?",
                [sample_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(super::sql_failed)?;
        match prior {
            None => {
                conn.execute(
                    "INSERT INTO usage_token_samples (sample_id, ts, counted, counted_tokens) \
                     VALUES (?, ?, ?, ?)",
                    params![sample_id, ts, counter, counted_tokens_json],
                )
                .map_err(sql_failed)?;
                amount = counter;
            }
            Some((None, _)) => return Ok(None),
            Some((Some(prior_counted), counted_tokens_raw)) => {
                if counter <= prior_counted {
                    return Ok(None);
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
                conn.execute(
                    "UPDATE usage_token_samples SET counted = ?, counted_tokens = ? \
                     WHERE sample_id = ?",
                    params![counter, counted_tokens_json, sample_id],
                )
                .map_err(sql_failed)?;
                amount = counter - prior_counted;
            }
        }
    }

    if amount < 0 || (amount == 0 && (cumulative || observed.is_none())) {
        return Ok(None);
    }
    if let Some(current) = &tokens
        && current.input + current.output + current.cache_read + current.cache_write != amount
    {
        tokens = None;
    }
    Ok(Some(SampleOutcome {
        amount,
        tokens,
        observed,
        observed_delta_order,
    }))
}

/// Finalized sample data for `usage_events.cost_details` and
/// `thread_token_usage`. The ledger/sample tables are already written by
/// `account_sample`; this only builds the event record and rolls the priced
/// delta into the per-thread usage row.
pub(crate) struct AccountedUsage {
    pub(crate) amount: i64,
    pub(crate) model: Option<String>,
    pub(crate) cost_details: String,
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn finalize_sample(
    conn: &Connection,
    thread_id: &str,
    provider: &str,
    usage_model: Option<&str>,
    thread_model: Option<&str>,
    helper: Option<&Map<String, Value>>,
    outcome: SampleOutcome,
    ts: i64,
) -> OpResult<AccountedUsage> {
    let model: Option<String> = match usage_model {
        Some(model) => Some(model.to_string()),
        None => {
            if helper.is_some() {
                None
            } else {
                thread_model.map(str::to_string)
            }
        }
    };
    let estimate_tokens = outcome.tokens.as_ref().map(pricing_tokens);
    let estimate = estimate_tokens
        .as_ref()
        .and_then(|tokens| historical_token_estimate(model.as_deref(), tokens, ts));
    let observed_cost = outcome.observed.as_ref().map(|money| ObservedCost {
        amount: money.amount,
        currency: money.currency.as_str(),
    });
    let cost_details = event_cost_details_json(
        usage_model,
        estimate_tokens.as_ref(),
        observed_cost,
        outcome.observed_delta_order,
        estimate.as_ref(),
    );
    if outcome.amount > 0 {
        let usd = estimate
            .as_ref()
            .map(|estimate| estimate.amount)
            .or_else(|| {
                outcome
                    .observed
                    .as_ref()
                    .filter(|money| money.currency == "USD")
                    .map(|money| money.amount)
            });
        let member = match helper {
            None => "lead".to_string(),
            Some(map) => match map.get("crewRoleId").and_then(Value::as_str) {
                Some(role) => format!("role:{role}"),
                None => "helper".to_string(),
            },
        };
        let (input, output, cache_read, cache_write) =
            outcome.tokens.as_ref().map_or((0, 0, 0, 0), |value| {
                (
                    value.input,
                    value.output,
                    value.cache_read,
                    value.cache_write,
                )
            });
        conn.execute(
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
                outcome.amount,
                usd.unwrap_or(0.0),
                if usd.is_some() { outcome.amount } else { 0 },
                ts
            ],
        )
        .map_err(sql_failed)?;
    }
    Ok(AccountedUsage {
        amount: outcome.amount,
        model,
        cost_details,
    })
}
