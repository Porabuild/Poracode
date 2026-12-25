//! The linked Meta dashboard team's 30-day billed spend, plus subscription
//! quota (`tier` and weighted windows) when the CLI cannot report them (for
//! example at 0% usage when `muse usage --json` omits `allowance`, or when the
//! CLI is missing or signed out).

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::{
    CollectorContext, clamp_percent, http_request, json_f64, non_empty_str, parse_retry_after,
    to_epoch_ms,
};

pub(super) const API_URL: &str = "https://dev.meta.ai/api";
const DAY_MS: i64 = 86_400_000;
const DEFAULT_COOLDOWN_MS: u64 = 15 * 60_000;

/// Optional details read from the linked dashboard team.
#[derive(Clone, Default)]
pub(super) struct DashboardDetails {
    pub cost: Option<Value>,
    pub plan: Option<String>,
    pub windows: Vec<Value>,
    pub rate_limited_until: Option<u64>,
}

/// What the last read of one cookie and team left behind.
///
/// Only durable billing spend and the tier name are cached across a 429
/// cooldown — never quota percentages, which go stale across window resets.
#[derive(Default)]
struct Link {
    cost: Option<Value>,
    plan: Option<String>,
    cooldown_until: u64,
}

/// A rate limit here must not hold back the CLI reading, so it is kept apart
/// from the provider's snapshot.
static LINKS: LazyLock<Mutex<HashMap<[u8; 32], Link>>> = LazyLock::new(Mutex::default);

enum PortalReply {
    Json(Value),
    /// Session rejected (401/403) or network/transport failure.
    AuthOrTransportFailed,
    /// Non-auth error (404/5xx) or unreadable body.
    Empty,
    RateLimited(u64),
}

fn fetch_portal_json(
    http: &ureq::Agent,
    url: &str,
    headers: &[(&str, &str)],
    now_ms: u64,
) -> PortalReply {
    let Ok(reply) = http_request(http, "GET", url, headers, None) else {
        return PortalReply::AuthOrTransportFailed;
    };
    if reply.status == 429 {
        let until =
            parse_retry_after(&reply.headers, now_ms).unwrap_or(now_ms + DEFAULT_COOLDOWN_MS);
        return PortalReply::RateLimited(until);
    }
    if matches!(reply.status, 401 | 403) {
        return PortalReply::AuthOrTransportFailed;
    }
    if !(200..300).contains(&reply.status) {
        return PortalReply::Empty;
    }
    match serde_json::from_str::<Value>(&reply.body) {
        Ok(payload) => PortalReply::Json(payload),
        Err(_) => PortalReply::Empty,
    }
}

/// Build one canonical percent-unit usage window.
pub(super) fn percent_window(
    id: &str,
    label: &str,
    used_percent: f64,
    resets_at: Option<u64>,
) -> Value {
    let mut window = json!({
        "id": id,
        "label": label,
        "usedPercent": clamp_percent(used_percent),
        "unit": "percent",
    });
    if let Some(reset) = resets_at.filter(|n| *n > 0) {
        window["resetsAt"] = json!(reset);
    }
    window
}

/// Read billed spend and, when `need_quota` is set, subscription quota (`tier`
/// and windows) for the linked dashboard team.
pub(super) fn read(ctx: &CollectorContext, api: &str, need_quota: bool) -> DashboardDetails {
    let secret = |key| {
        ctx.secret(key)
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
    };
    let (Some(cookie), Some(team)) = (secret("cookie"), secret("teamId")) else {
        return DashboardDetails::default();
    };
    let key: [u8; 32] = Sha256::digest(format!("{cookie}\0{team}")).into();
    let lock = || {
        LINKS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    };
    if let Some(link) = lock().get(&key)
        && link.cooldown_until > ctx.now_ms
    {
        return DashboardDetails {
            cost: link.cost.clone(),
            plan: link.plan.clone(),
            windows: Vec::new(),
            rate_limited_until: Some(link.cooldown_until),
        };
    }

    let date = |ms: i64| {
        jiff::Timestamp::from_millisecond(ms)
            .ok()
            .map(|at| jiff::tz::Offset::UTC.to_datetime(at).date().to_string())
    };
    let Ok(now) = i64::try_from(ctx.now_ms) else {
        return DashboardDetails::default();
    };
    // The dashboard's trailing window includes today.
    let (Some(start), Some(end)) = (date(now - 29 * DAY_MS), date(now)) else {
        return DashboardDetails::default();
    };
    let team: String = url::form_urlencoded::byte_serialize(team.as_bytes()).collect();
    let spend_url = format!(
        "{api}/portal/teams/{team}/usage\
         ?metric=USAGE_BILLABLE_COST&start_date={start}&end_date={end}&timezone=UTC"
    );
    let headers = [
        ("Cookie", cookie.as_str()),
        ("Accept", "application/json"),
        ("Referer", "https://dev.meta.ai/usage"),
    ];

    let (cost, skip_quota) = match fetch_portal_json(&ctx.http, &spend_url, &headers, ctx.now_ms) {
        PortalReply::RateLimited(until) => {
            let mut links = lock();
            let link = links.entry(key).or_default();
            link.cooldown_until = until;
            return DashboardDetails {
                cost: link.cost.clone(),
                plan: link.plan.clone(),
                windows: Vec::new(),
                rate_limited_until: Some(until),
            };
        }
        PortalReply::AuthOrTransportFailed => (None, true),
        PortalReply::Empty => (None, false),
        PortalReply::Json(payload) => (
            total(&payload).map(|amount| {
                json!({ "currency": "USD", "amount": amount, "period": "30d", "estimated": false })
            }),
            false,
        ),
    };

    let (plan, windows) = if need_quota && !skip_quota {
        let quota_url = format!("{api}/portal/teams/{team}/subscription-quota");
        match fetch_portal_json(&ctx.http, &quota_url, &headers, ctx.now_ms) {
            PortalReply::RateLimited(until) => {
                let mut links = lock();
                let link = links.entry(key).or_default();
                if let Some(fresh_cost) = cost {
                    link.cost = Some(fresh_cost);
                }
                link.cooldown_until = until;
                return DashboardDetails {
                    cost: link.cost.clone(),
                    plan: link.plan.clone(),
                    windows: Vec::new(),
                    rate_limited_until: Some(until),
                };
            }
            PortalReply::Json(payload) => parse_subscription_quota(&payload),
            PortalReply::AuthOrTransportFailed | PortalReply::Empty => (None, Vec::new()),
        }
    } else {
        (None, Vec::new())
    };

    lock().insert(
        key,
        Link {
            cost: cost.clone(),
            plan: plan.clone(),
            cooldown_until: 0,
        },
    );
    DashboardDetails {
        cost,
        plan,
        windows,
        rate_limited_until: None,
    }
}

/// Portal quota weights are decimal strings; reset timestamps are Unix seconds.
pub(super) fn parse_subscription_quota(payload: &Value) -> (Option<String>, Vec<Value>) {
    let Some(quota) = payload.get("subscription_quota").and_then(Value::as_object) else {
        return (None, Vec::new());
    };
    let plan = quota.get("tier").and_then(non_empty_str).map(str::to_owned);
    let mut windows = Vec::new();
    for (used_key, limit_key, reset_key, id, label) in [
        (
            "window_weighted_used",
            "window_weighted_limit",
            "window_resets_at",
            "session-5h",
            "Session (5h)",
        ),
        (
            "weekly_weighted_used",
            "weekly_weighted_limit",
            "weekly_resets_at",
            "weekly",
            "Weekly",
        ),
    ] {
        let Some(limit) = quota
            .get(limit_key)
            .and_then(json_f64)
            .filter(|limit| *limit > 0.0)
        else {
            continue;
        };
        let used = match quota.get(used_key) {
            None | Some(Value::Null) => 0.0,
            Some(value) => match json_f64(value).filter(|used| *used >= 0.0) {
                Some(used) => used,
                None => continue,
            },
        };
        let reset = quota.get(reset_key).and_then(to_epoch_ms);
        windows.push(percent_window(id, label, (used / limit) * 100.0, reset));
    }
    (plan, windows)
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
    json_f64(raw).map(|raw| raw / 100_000_000.0)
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
