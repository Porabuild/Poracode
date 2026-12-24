//! The 30-day billed spend of the dashboard team linked through a browser
//! session. Quota and plan come from the CLI; this only adds to that reading.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::{CollectorContext, http_request, parse_retry_after};

pub(super) const API_URL: &str = "https://dev.meta.ai/api";
const DAY_MS: i64 = 86_400_000;
const DEFAULT_COOLDOWN_MS: u64 = 15 * 60_000;

/// What the last read of one cookie and team left behind.
#[derive(Default)]
struct Link {
    cost: Option<Value>,
    cooldown_until: u64,
}

/// A rate limit here must not hold back the CLI reading, so it is kept apart
/// from the provider's snapshot.
static LINKS: LazyLock<Mutex<HashMap<[u8; 32], Link>>> = LazyLock::new(Mutex::default);

/// The `cost` to attach, if a team is linked and its spend is known.
pub(super) fn spend(ctx: &CollectorContext, api: &str) -> Option<Value> {
    let secret = |key| {
        ctx.secret(key)
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
    };
    let (cookie, team) = (secret("cookie")?, secret("teamId")?);
    let key: [u8; 32] = Sha256::digest(format!("{cookie}\0{team}")).into();
    let lock = || {
        LINKS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    };
    if let Some(link) = lock().get(&key)
        && link.cooldown_until > ctx.now_ms
    {
        return link.cost.clone();
    }

    let date = |ms: i64| {
        jiff::Timestamp::from_millisecond(ms)
            .ok()
            .map(|at| jiff::tz::Offset::UTC.to_datetime(at).date().to_string())
    };
    let now = i64::try_from(ctx.now_ms).ok()?;
    // The dashboard's trailing window includes today.
    let (start, end) = (date(now - 29 * DAY_MS)?, date(now)?);
    let team: String = url::form_urlencoded::byte_serialize(team.as_bytes()).collect();
    let url = format!(
        "{api}/portal/teams/{team}/usage\
         ?metric=USAGE_BILLABLE_COST&start_date={start}&end_date={end}&timezone=UTC"
    );
    let headers = [
        ("Cookie", cookie.as_str()),
        ("Accept", "application/json"),
        ("Referer", "https://dev.meta.ai/usage"),
    ];
    let reply = http_request(&ctx.http, "GET", &url, &headers, None).ok();

    let mut links = lock();
    if let Some(reply) = &reply
        && reply.status == 429
    {
        let link = links.entry(key).or_default();
        link.cooldown_until = parse_retry_after(&reply.headers, ctx.now_ms)
            .unwrap_or(ctx.now_ms + DEFAULT_COOLDOWN_MS);
        return link.cost.clone();
    }
    let cost = reply
        .filter(|reply| (200..300).contains(&reply.status))
        .and_then(|reply| serde_json::from_str::<Value>(&reply.body).ok())
        .and_then(|payload| total(&payload))
        .map(|amount| {
            json!({ "currency": "USD", "amount": amount, "period": "30d", "estimated": false })
        });
    links.insert(
        key,
        Link {
            cost: cost.clone(),
            cooldown_until: 0,
        },
    );
    cost
}

fn number(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse().ok())
        .filter(|number: &f64| number.is_finite())
}

/// One point's dollars: the formatted amount, else raw units of 1e-8 USD.
fn point_cost(value: &Value) -> Option<f64> {
    if let Some(formatted) = value.get("formatted_amount").filter(|v| !v.is_null()) {
        let text = formatted
            .as_str()
            .map_or_else(|| formatted.to_string(), str::to_owned);
        let digits: String = text
            .chars()
            .filter(|c| c.is_ascii_digit() || matches!(c, '.' | '-'))
            .collect();
        return digits.parse().ok();
    }
    let raw = if value.is_object() {
        value
            .get("amount")
            .filter(|amount| !amount.is_null())
            .or_else(|| value.get("value"))?
    } else {
        value
    };
    number(raw).map(|raw| raw / 100_000_000.0)
}

/// The TOTAL series when there is one, else the per-model series summed.
fn total(payload: &Value) -> Option<f64> {
    if payload["metric"] != "usage_billable_cost" {
        return None;
    }
    let series = payload["series"].as_array()?;
    let totals = series.iter().find(|entry| entry["type"] == "TOTAL");
    let counted = totals.map_or(series.as_slice(), std::slice::from_ref);
    let mut sum = 0.0;
    for entry in counted {
        for point in entry["data_points"].as_array()? {
            sum += point_cost(&point["value"])?;
        }
    }
    (sum.is_finite() && sum >= 0.0).then(|| (sum * 100.0).round() / 100.0)
}
