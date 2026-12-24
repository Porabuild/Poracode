//! Grok Build quota for an account that signs in with an SDK API key. The key is
//! exchanged for a short-lived session the dashboard endpoints accept. It goes
//! into that one `Authorization` header and nowhere else: no error text carries
//! a transport detail, a header or a response body.

use std::collections::BTreeMap;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Map, Value, json};

use super::{
    CollectorContext, HttpReply, clamp_percent, http_request, json_f64, parse_retry_after,
    sdk_account, simple_snapshot, to_epoch_ms,
};

pub(super) struct Endpoints<'a> {
    pub(super) exchange: &'a str,
    pub(super) period: &'a str,
    pub(super) plan: &'a str,
    pub(super) shared: &'a str,
    pub(super) billing: &'a str,
    pub(super) aggregated: &'a str,
}

pub(super) const ENDPOINTS: Endpoints<'_> = Endpoints {
    exchange: "https://api2.cursor.sh/auth/exchange_user_api_key",
    period: "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
    plan: "https://api2.cursor.sh/aiserver.v1.DashboardService/GetPlanInfo",
    shared: "https://cursor.com/api/dashboard/get-sand-usage-status",
    billing: "https://cursor.com/api/dashboard/v2/usage-status?scope=user",
    aggregated: "https://api2.cursor.sh/aiserver.v1.DashboardService/GetAggregatedUsageEvents",
};

/// The key this account's sessions sign in with. A profile's is its own, put in
/// its overrides; the default account may also inherit one from the host.
pub(super) fn api_key(ctx: &CollectorContext) -> Option<String> {
    let account = sdk_account("grok")?;
    std::iter::once(account.key_env)
        .chain(account.aliases.iter().copied())
        .find_map(|name| ctx.env_var(name))
}

/// The key decides the answer unless it fails and the CLI login can read one.
pub(super) fn collect(
    ctx: &CollectorContext,
    key: &str,
    endpoints: &Endpoints<'_>,
    cli: impl FnOnce() -> Value,
) -> Value {
    let by_key = quota(ctx, key, endpoints);
    if by_key["status"] == "ok" || by_key["status"] == "rate-limited" {
        return by_key;
    }
    let by_cli = cli();
    if by_cli["status"] == "ok" {
        by_cli
    } else {
        by_key
    }
}

fn quota(ctx: &CollectorContext, key: &str, endpoints: &Endpoints<'_>) -> Value {
    match quota_inner(ctx, key, endpoints) {
        Ok(snapshot) | Err(snapshot) => snapshot,
    }
}

fn quota_inner(
    ctx: &CollectorContext,
    key: &str,
    endpoints: &Endpoints<'_>,
) -> Result<Value, Value> {
    let failed = |status: &str, error: Option<&str>| {
        simple_snapshot(&ctx.provider_id, status, ctx.now_ms, error, None)
    };
    let post = |url: &str, token: &str, body: &str| {
        let auth = format!("Bearer {token}");
        let headers = [
            ("Authorization", auth.as_str()),
            ("Content-Type", "application/json"),
            ("Connect-Protocol-Version", "1"),
        ];
        http_request(&ctx.http, "POST", url, &headers, Some(body))
    };
    // The body of a required request, or what its failure says about the account.
    let required = |reply: Result<HttpReply, String>| -> Result<Value, Value> {
        let reply = reply.map_err(|_| failed("error", Some("Grok Build API request failed")))?;
        match reply.status {
            200..300 => serde_json::from_str(&reply.body)
                .map_err(|_| failed("error", Some("invalid JSON response"))),
            401 | 403 => Err(failed(
                "auth-missing",
                Some(&format!("session rejected ({})", reply.status)),
            )),
            429 => Err(simple_snapshot(
                &ctx.provider_id,
                "rate-limited",
                ctx.now_ms,
                None,
                parse_retry_after(&reply.headers, ctx.now_ms),
            )),
            status => Err(failed("error", Some(&format!("HTTP {status}")))),
        }
    };
    let optional = |reply: Result<HttpReply, String>| -> Option<Value> {
        let reply = reply
            .ok()
            .filter(|reply| (200..300).contains(&reply.status))?;
        serde_json::from_str(&reply.body).ok()
    };

    if key.chars().any(char::is_control) {
        return Err(failed("auth-missing", None));
    }
    let exchanged = required(post(endpoints.exchange, key, "{}"))?;
    let token = exchanged["accessToken"]
        .as_str()
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .ok_or_else(|| failed("auth-missing", None))?;

    let period = required(post(
        endpoints.period,
        token,
        r#"{"includePooledUsage":true}"#,
    ))?;
    let plan_name = optional(post(endpoints.plan, token, "{}"))
        .and_then(|plan| text(&plan["planInfo"]["planName"]).map(str::to_owned));

    let claims = jwt_claims(token);
    let user_id = claims["sub"]
        .as_str()
        .and_then(|sub| sub.rsplit('|').next())
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let cookie = user_id.map(|id| {
        format!(
            "WorkosCursorSessionToken={}%3A%3A{token}",
            encode_component(id)
        )
    });
    let web = |method: &str, url: &str| {
        let cookie = cookie.as_deref()?;
        let headers = [
            ("Cookie", cookie),
            ("Content-Type", "application/json"),
            ("Origin", "https://cursor.com"),
        ];
        let body = (method == "POST").then_some("{}");
        optional(http_request(&ctx.http, method, url, &headers, body))
    };

    let mut additional = Additional {
        shared: web("POST", endpoints.shared).unwrap_or_default(),
        ..Additional::default()
    };
    if additional.shared["isUnified"] == true {
        additional.billing = web("GET", endpoints.billing).unwrap_or_default();
    } else if let Some(start) = to_epoch_ms(&period["billingCycleStart"]) {
        // The current cycle so far, not up to its future end.
        let end =
            to_epoch_ms(&period["billingCycleEnd"]).map_or(ctx.now_ms, |end| end.min(ctx.now_ms));
        // Connect JSON writes int64 as a string.
        let body = json!({"startDate": start.to_string(), "endDate": end.to_string()});
        additional.aggregated =
            optional(post(endpoints.aggregated, token, &body.to_string())).unwrap_or_default();
    }

    let account_plan = plan_name.map(|name| display_plan(&name));
    let mut snapshot = parse(&period, account_plan.as_deref(), &additional, ctx.now_ms);
    snapshot.insert("providerId".into(), json!(ctx.provider_id));
    if let Some(email) = text(&claims["email"]) {
        snapshot.insert("authenticatedAs".into(), json!(email));
    }
    Ok(Value::Object(snapshot))
}

#[derive(Default)]
struct Additional {
    shared: Value,
    billing: Value,
    aggregated: Value,
}

fn text(value: &Value) -> Option<&str> {
    value.as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn jwt_claims(token: &str) -> Value {
    token
        .split('.')
        .nth(1)
        .and_then(|payload| URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok())
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

/// `encodeURIComponent`.
fn encode_component(value: &str) -> String {
    value
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
                char::from(b).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}

fn brandless(plan: &str) -> (&str, bool) {
    for brand in ["cursor ", "grok build "] {
        if let Some((head, rest)) = plan.split_at_checked(brand.len())
            && head.eq_ignore_ascii_case(brand)
        {
            return (rest, true);
        }
    }
    (plan, false)
}

fn display_plan(plan: &str) -> String {
    let (tier, branded) = brandless(plan);
    let known = match tier.to_ascii_lowercase().as_str() {
        "free" => "Free",
        "free_trial" => "Free Trial",
        "pro" => "Pro",
        "pro_plus" | "pro+" => "Pro+",
        "ultra" | "unified_ultra" => "Ultra",
        "business" => "Business",
        "team" => "Team",
        "enterprise" => "Enterprise",
        "plus" | "unified_plus" => "Plus",
        "premium" | "unified_premium" => "Premium",
        "super" | "unified_super" => "Super",
        _ if branded => return format!("Grok Build {tier}"),
        _ => return plan.to_owned(),
    };
    format!("Grok Build {known}")
}

fn usd(value: &Value) -> Option<f64> {
    json_f64(value).map(|cents| cents.max(0.0) / 100.0)
}

fn percent(value: &Value) -> Option<f64> {
    value.as_f64().map(clamp_percent)
}

/// Map one billing period onto the windows its plan has.
fn parse(
    period: &Value,
    account_plan: Option<&str>,
    additional: &Additional,
    now_ms: u64,
) -> Map<String, Value> {
    let membership = period["membershipType"].as_str().map(str::trim);
    let plan = membership.filter(|m| !m.is_empty()).or(account_plan);
    let tier = brandless(membership.or(account_plan).unwrap_or_default())
        .0
        .to_ascii_lowercase();
    let shared = &additional.shared;
    let unified = shared["isUnified"] == true
        || tier.starts_with("unified_")
        || matches!(tier.as_str(), "plus" | "premium" | "super");

    let mut windows = Vec::new();
    let mut snapshot = Map::new();
    let mut status = "ok";
    if unified {
        let has_limit = match shared["includedLimitZero"].as_bool() {
            Some(zero) => !zero,
            None => shared["hasNonZeroIncludedLimit"] == true,
        };
        let weekly = percent(&shared["usagePercent"])
            .zip(to_epoch_ms(&shared["nextResetTimestampUtc"]))
            .filter(|(_, reset)| has_limit && *reset > now_ms);
        match weekly {
            Some((used, reset)) => windows.push(json!({
                "id": "weekly", "label": "Weekly", "usedPercent": used,
                "unit": "percent", "resetsAt": reset
            })),
            None => {
                status = "error";
                snapshot.insert("error".into(), json!("Shared weekly usage unavailable"));
            }
        }
        monthly_spend(&additional.billing, now_ms, &mut windows, &mut snapshot);
    } else {
        plan_windows(period, &additional.aggregated, &mut windows, &mut snapshot);
    }
    if let Some(plan) = plan {
        snapshot.insert("plan".into(), json!(display_plan(plan)));
    }
    snapshot.insert("status".into(), json!(status));
    snapshot.insert("windows".into(), Value::Array(windows));
    snapshot.insert("fetchedAt".into(), json!(now_ms));
    snapshot
}

/// Spend beyond the shared pool, of a plan on the unified billing system.
fn monthly_spend(
    billing: &Value,
    now_ms: u64,
    windows: &mut Vec<Value>,
    snapshot: &mut Map<String, Value>,
) {
    let monthly = &billing["monthlyUsage"];
    let cents = |value: &Value| value.as_f64().filter(|c| *c >= 0.0).map(|c| c / 100.0);
    let used = cents(&monthly["usedCents"]);
    let limit = cents(&monthly["limitCents"]).filter(|limit| *limit > 0.0);
    let started = to_epoch_ms(&monthly["periodStart"]).is_some_and(|start| start <= now_ms);
    let end = to_epoch_ms(&monthly["resetsAt"]).filter(|end| *end > now_ms);
    let (true, Some(used), true, Some(end)) =
        (billing["availability"] == "available", used, started, end)
    else {
        return;
    };
    if let Some(limit) = limit {
        windows.push(json!({
            "id": "extra-usage", "label": "Extra usage", "unit": "usd", "currency": "USD",
            "used": used, "limit": limit,
            "usedPercent": (used / limit * 100.0).min(100.0), "resetsAt": end
        }));
    } else if used > 0.0 {
        snapshot.insert(
            "cost".into(),
            json!({"amount": used, "currency": "USD", "period": "cycle", "estimated": false}),
        );
    }
}

fn plan_windows(
    period: &Value,
    aggregated: &Value,
    windows: &mut Vec<Value>,
    snapshot: &mut Map<String, Value>,
) {
    let reset = to_epoch_ms(&period["billingCycleEnd"]);
    let with_reset = |mut window: Value| {
        if let Some(reset) = reset {
            window["resetsAt"] = json!(reset);
        }
        window
    };
    let split = Split::read(aggregated, &period["autoBucketModels"]);
    let usage = &period["planUsage"];
    if let Some(used) = percent(&usage["autoPercentUsed"]) {
        let mut window = json!({
            "id": "cursor-auto", "label": "Grok Build Models",
            "usedPercent": used, "unit": "percent"
        });
        if let Some(split) = &split {
            if split.auto.cents > 0.0 {
                window["currency"] = json!("USD");
                window["used"] = json!(split.auto.usd());
            }
            if let Some(breakdown) = split.auto.breakdown() {
                window["breakdown"] = breakdown;
            }
        }
        windows.push(with_reset(window));
    }
    // Plan dollars cover both pools, so only the split rows are API spend.
    if let Some(used) = percent(&usage["apiPercentUsed"]) {
        let mut window = json!({
            "id": "cursor-api", "label": "API", "usedPercent": used,
            "unit": "percent", "currency": "USD"
        });
        if let Some(split) = &split {
            window["used"] = json!(split.api.usd());
            if let Some(breakdown) = split.api.breakdown() {
                window["breakdown"] = breakdown;
            }
        }
        windows.push(with_reset(window));
    }
    if let Some(window) = on_demand(&period["spendLimitUsage"]) {
        windows.push(with_reset(window));
    }
    if let Some(tokens) = split.and_then(|split| split.tokens) {
        snapshot.insert("tokens".into(), tokens);
    }
}

#[derive(Default)]
struct Pool {
    cents: f64,
    models: BTreeMap<String, (f64, u64)>,
}

impl Pool {
    fn usd(&self) -> f64 {
        self.cents.round() / 100.0
    }

    fn breakdown(&self) -> Option<Value> {
        let mut models: Vec<_> = self
            .models
            .iter()
            .map(|(label, (cents, tokens))| (label, cents.round() / 100.0, *tokens))
            .filter(|(_, used, tokens)| *used > 0.0 || *tokens > 0)
            .collect();
        models.sort_by(|a, b| b.1.total_cmp(&a.1).then(b.2.cmp(&a.2)).then(a.0.cmp(b.0)));
        let rows: Vec<Value> = models
            .into_iter()
            .map(|(label, used, tokens)| {
                let mut row = json!({"label": label});
                if used > 0.0 {
                    row["used"] = json!(used);
                    row["currency"] = json!("USD");
                }
                if tokens > 0 {
                    row["tokens"] = json!(tokens);
                }
                row
            })
            .collect();
        (!rows.is_empty()).then_some(Value::Array(rows))
    }
}

/// Included spend of the cycle, divided between the two pools.
struct Split {
    auto: Pool,
    api: Pool,
    tokens: Option<Value>,
}

impl Split {
    /// `None` when any spend cannot be assigned, so nothing is guessed.
    fn read(aggregated: &Value, auto_models: &Value) -> Option<Self> {
        let auto_models: Vec<&str> = auto_models
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|model| !model.is_empty())
            .collect();
        let count = |value: &Value| {
            json_f64(value)
                .filter(|n| *n > 0.0)
                .map_or(0, |n| n.round() as u64)
        };
        let fields = [
            ("input", "inputTokens", "totalInputTokens"),
            ("output", "outputTokens", "totalOutputTokens"),
            ("cacheRead", "cacheReadTokens", "totalCacheReadTokens"),
            ("cacheWrite", "cacheWriteTokens", "totalCacheWriteTokens"),
        ];
        let (mut auto, mut api) = (Pool::default(), Pool::default());
        let mut summed = [0_u64; 4];
        let mut priced = false;
        for entry in aggregated["aggregations"].as_array()? {
            let tokens = fields.map(|(_, key, _)| count(&entry[key]));
            let total: u64 = tokens.iter().sum();
            let cents = json_f64(&entry["totalCents"]);
            // A zero is omitted from the JSON of a row that has tokens.
            let spend = match cents {
                Some(cents) if cents >= 0.0 => cents,
                None if entry["totalCents"].is_null() && total > 0 => 0.0,
                _ => continue,
            };
            let model = entry["modelIntent"].as_str();
            let pool = match (entry["tier"].as_u64(), model) {
                (Some(2), _) => &mut auto,
                (Some(1), _) => &mut api,
                (_, Some(model)) if !auto_models.is_empty() => {
                    if auto_models.contains(&model) {
                        &mut auto
                    } else {
                        &mut api
                    }
                }
                _ if spend > 0.0 => return None,
                _ => continue,
            };
            priced |= cents.is_some();
            for (sum, n) in summed.iter_mut().zip(tokens) {
                *sum = sum.saturating_add(n);
            }
            pool.cents += spend;
            if let Some(model) = model.map(str::trim).filter(|m| !m.is_empty()) {
                let row = pool.models.entry(model.to_owned()).or_default();
                row.0 += spend;
                row.1 = row.1.saturating_add(total);
            }
        }
        if !priced {
            return None;
        }
        let mut tokens = Map::new();
        let mut total = 0_u64;
        for ((name, _, key), summed) in fields.into_iter().zip(summed) {
            let n = json_f64(&aggregated[key])
                .filter(|n| *n >= 0.0)
                .map_or(summed, |n| n.round() as u64);
            total = total.saturating_add(n);
            if name != "cacheWrite" || n > 0 {
                tokens.insert(name.into(), json!(n));
            }
        }
        let tokens = (total > 0).then(|| {
            tokens.insert("total".into(), json!(total));
            tokens.insert("period".into(), json!("cycle"));
            Value::Object(tokens)
        });
        Some(Self { auto, api, tokens })
    }
}

/// The on-demand meter. Personal and pooled spend each pair with their own cap.
fn on_demand(spend: &Value) -> Option<Value> {
    let total = usd(&spend["totalSpend"]);
    let individual = usd(&spend["individualUsed"]);
    let pooled = usd(&spend["pooledUsed"]);
    let individual_limit = usd(&spend["individualLimit"]);
    let pooled_limit = usd(&spend["pooledLimit"]);
    let own = (individual.or(total).unwrap_or(0.0), individual_limit);
    let team = (pooled.or(total).unwrap_or(0.0), pooled_limit);

    let capped = |scope: (f64, Option<f64>)| scope.1.is_some_and(|limit| limit > 0.0);
    let present = |scope: (f64, Option<f64>)| scope.0 > 0.0 || capped(scope);
    let kind = spend["limitType"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let (used, limit) = match kind.as_str() {
        "team" | "pooled" if present(team) => team,
        "user" | "individual" if present(own) => own,
        _ if present(team) && capped(team) => team,
        _ if present(own) && capped(own) => own,
        _ if team.0 > 0.0 => team,
        _ if present(own) => own,
        _ => return None,
    };
    // The period payload has no enabled flag: an allowance is what shows it.
    let limit = limit.filter(|limit| *limit > 0.0)?;
    let mut window = json!({
        "id": "extra-usage", "label": "On-demand", "unit": "usd", "currency": "USD",
        "used": used, "limit": limit, "usedPercent": (used / limit * 100.0).min(100.0)
    });
    if let (Some(own), Some(team)) = (individual, pooled.or(total))
        && (team != own
            || (pooled_limit.is_some_and(|l| l > 0.0) && individual_limit.is_none_or(|l| l <= 0.0)))
    {
        let row = |label: &str, used: f64, limit: Option<f64>| {
            let mut row = json!({"label": label, "used": used, "currency": "USD"});
            if let Some(limit) = limit.filter(|l| *l > 0.0) {
                row["limit"] = json!(limit);
            }
            row
        };
        window["breakdown"] = json!([
            row("Personal", own, individual_limit),
            row("Team pooled", team, pooled_limit)
        ]);
    }
    Some(window)
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::super::test_server::{context, server};
    use super::*;

    const KEY: &str = "crsr_fixture_secret";
    /// `{"sub":"github|user 1","email":"work@example.invalid"}`
    const EXCHANGED: &str = r#"{"accessToken":"h.eyJzdWIiOiJnaXRodWJ8dXNlciAxIiwiZW1haWwiOiJ3b3JrQGV4YW1wbGUuaW52YWxpZCJ9.s"}"#;
    const NOW: u64 = 1_700_000_000_000;

    fn endpoints(urls: &[String; 6]) -> Endpoints<'_> {
        Endpoints {
            exchange: &urls[0],
            period: &urls[1],
            plan: &urls[2],
            shared: &urls[3],
            billing: &urls[4],
            aggregated: &urls[5],
        }
    }

    fn urls(base: &str) -> [String; 6] {
        [
            "exchange",
            "period",
            "plan",
            "shared",
            "billing",
            "aggregated",
        ]
        .map(|path| format!("{base}/{path}"))
    }

    fn run(
        reply: impl Fn(&str) -> (u16, &'static str) + Send + 'static,
        cli: &'static str,
    ) -> (Value, Vec<String>) {
        let home = tempfile::tempdir().expect("home");
        let (base, seen) = server(reply);
        let mut ctx = context("grok:work", home.path());
        ctx.now_ms = NOW;
        let urls = urls(&base);
        let snapshot = collect(&ctx, KEY, &endpoints(&urls), || json!({"status": cli}));
        let requests = seen.lock().expect("requests").clone();
        (snapshot, requests)
    }

    fn path(request: &str) -> &str {
        request
            .split_whitespace()
            .nth(1)
            .unwrap_or_default()
            .trim_start_matches('/')
    }

    #[test]
    fn a_key_reads_both_pools_and_is_sent_only_to_the_exchange() {
        let (snapshot, requests) = run(
            |request| match path(request) {
                "exchange" => (200, EXCHANGED),
                "period" => (
                    200,
                    r#"{"membershipType":"pro","billingCycleStart":"1699000000000",
                        "billingCycleEnd":"1701000000000","autoBucketModels":["composer"],
                        "planUsage":{"autoPercentUsed":20,"apiPercentUsed":30},
                        "spendLimitUsage":{"individualUsed":500,"individualLimit":1000,
                            "pooledUsed":900,"pooledLimit":2000,"limitType":"user"}}"#,
                ),
                "shared" => (200, r#"{"isUnified":false}"#),
                "aggregated" => (
                    200,
                    r#"{"aggregations":[
                        {"modelIntent":"composer","totalCents":"250","inputTokens":"10"},
                        {"modelIntent":"other","totalCents":125,"outputTokens":4}]}"#,
                ),
                _ => (404, "{}"),
            },
            "error",
        );
        assert_eq!(snapshot["status"], "ok", "{snapshot}");
        assert_eq!(snapshot["providerId"], "grok:work");
        assert_eq!(snapshot["plan"], "Grok Build Pro");
        assert_eq!(snapshot["authenticatedAs"], "work@example.invalid");
        assert_eq!(snapshot["windows"][0]["id"], "cursor-auto");
        assert_eq!(snapshot["windows"][0]["used"], 2.5);
        assert_eq!(snapshot["windows"][1]["id"], "cursor-api");
        assert_eq!(snapshot["windows"][1]["used"], 1.25);
        assert_eq!(snapshot["windows"][2]["used"], 5.0);
        assert_eq!(snapshot["windows"][2]["limit"], 10.0);
        assert_eq!(snapshot["windows"][2]["breakdown"][1]["used"], 9.0);
        assert_eq!(snapshot["tokens"]["total"], 14);

        for request in &requests {
            assert_eq!(
                request.contains(KEY),
                path(request) == "exchange",
                "{request}"
            );
        }
        let web = requests
            .iter()
            .find(|request| path(request) == "shared")
            .expect("shared request");
        assert!(web.contains("WorkosCursorSessionToken=user%201%3A%3Ah."));
        assert!(!snapshot.to_string().contains(KEY));
    }

    #[test]
    fn a_unified_plan_shows_the_weekly_pool_and_extra_spend() {
        let (snapshot, requests) = run(
            |request| match path(request) {
                "exchange" => (200, EXCHANGED),
                "period" => (200, "{}"),
                "plan" => (200, r#"{"planInfo":{"planName":"Premium"}}"#),
                "shared" => (
                    200,
                    r#"{"isUnified":true,"usagePercent":8.927,"hasNonZeroIncludedLimit":true,
                        "nextResetTimestampUtc":"2030-01-01T00:00:00Z"}"#,
                ),
                "billing" => (
                    200,
                    r#"{"availability":"available","monthlyUsage":{"usedCents":725,
                        "limitCents":1000,"periodStart":"2020-01-01T00:00:00Z",
                        "resetsAt":"2030-01-01T00:00:00Z"}}"#,
                ),
                _ => (404, "{}"),
            },
            "error",
        );
        assert_eq!(snapshot["plan"], "Grok Build Premium");
        assert_eq!(snapshot["windows"][0]["id"], "weekly");
        assert_eq!(snapshot["windows"][0]["usedPercent"], 8.9);
        assert_eq!(snapshot["windows"][1]["used"], 7.25);
        assert!(!requests.iter().any(|request| path(request) == "aggregated"));
    }

    #[test]
    fn a_refused_key_falls_back_to_a_working_cli_login() {
        let (snapshot, _) = run(|_| (401, "{}"), "ok");
        assert_eq!(snapshot, json!({"status": "ok"}));
        let (snapshot, requests) = run(|_| (401, "crsr_fixture_secret"), "auth-missing");
        assert_eq!(snapshot["status"], "auth-missing");
        assert_eq!(snapshot["error"], "session rejected (401)");
        assert_eq!(requests.len(), 1);
        assert!(!snapshot.to_string().contains(KEY));
    }

    #[test]
    fn a_rate_limit_stands_without_asking_the_cli_login() {
        let (snapshot, _) = run(|_| (429, "{}"), "ok");
        assert_eq!(snapshot["status"], "rate-limited");
    }

    #[test]
    fn an_unreachable_host_names_neither_the_key_nor_the_request() {
        let home = tempfile::tempdir().expect("home");
        let ctx = context("grok", home.path());
        let urls = urls("http://127.0.0.1:0");
        let snapshot = collect(&ctx, KEY, &endpoints(&urls), || json!({"status": "error"}));
        assert_eq!(snapshot["error"], "Grok Build API request failed");
    }
}
