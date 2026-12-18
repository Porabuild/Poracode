//! Cloud-API and local-CLI usage collectors: Grok Build, Kimi, z.ai, Qoder,
//! Factory Droid, Qwen (Alibaba Coding Plan), OpenCode, Antigravity, Muse, and fx.

use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use serde_json::{Map, Value, json};

use crate::native_supervisor::binary_exec::{
    command_for_binary, resolve_binary, run_command_with_timeout,
};

use super::super::ring_layouts::rings_from_candidate_lists;
use super::{
    CollectorContext, HttpReply, clamp_percent, http_request, json_f64, parse_retry_after,
    simple_snapshot, to_epoch_ms,
};

fn classify_cli_exit_failure(provider_id: &str, out: &std::process::Output, now_ms: u64) -> Value {
    let raw = {
        let stderr = String::from_utf8_lossy(&out.stderr);
        if stderr.trim().is_empty() {
            String::from_utf8_lossy(&out.stdout).into_owned()
        } else {
            stderr.into_owned()
        }
    };
    let snippet: String = raw
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("")
        .chars()
        .take(240)
        .collect();
    let lower = raw.to_ascii_lowercase();
    let is_auth = snippet.is_empty()
        || [
            "not signed in",
            "not logged in",
            "sign in",
            "login",
            "unauthorized",
            "unauthenticated",
            "auth",
            "credential",
            "token",
        ]
        .iter()
        .any(|needle| lower.contains(needle));
    let status = if is_auth { "auth-missing" } else { "error" };
    simple_snapshot(
        provider_id,
        status,
        now_ms,
        (!snippet.is_empty()).then_some(snippet.as_str()),
        None,
    )
}

// ── Grok Build ─────────────────────────────────────────────────────────────

const GROK_BILLING_ENDPOINT: &str = "https://cli-chat-proxy.grok.com/v1/billing";
const GROK_CREDITS_ENDPOINT: &str = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const GROK_SETTINGS_ENDPOINT: &str = "https://cli-chat-proxy.grok.com/v1/settings";

fn pick_first_str(obj: &Map<String, Value>, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(s) = obj.get(*key).and_then(Value::as_str).map(str::trim)
            && !s.is_empty()
        {
            return Some(s.to_owned());
        }
    }
    None
}

fn resolve_grok_bearer(ctx: &CollectorContext) -> Option<String> {
    for var in ["GROK_API_KEY", "XAI_API_KEY"] {
        if let Some(val) = ctx.env_var(var) {
            return Some(val);
        }
    }
    let auth_path = if let Some(home) = ctx.env_var("GROK_HOME") {
        PathBuf::from(home).join("auth.json")
    } else if !ctx.isolated_home {
        ctx.home_dir()?.join(".grok").join("auth.json")
    } else {
        return None;
    };
    let raw = fs::read_to_string(auth_path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let obj = val.as_object()?;
    let token_keys = [
        "access_token",
        "accessToken",
        "token",
        "api_key",
        "apiKey",
        "session_token",
        "jwt",
        "key",
    ];
    if let Some(direct) = pick_first_str(obj, &token_keys) {
        return Some(direct);
    }
    // OIDC-era CLI stores entries under "<issuer>::<client_id>" sub-objects.
    let mut best: Option<(u64, String)> = None;
    for sub in obj.values().filter_map(Value::as_object) {
        if let Some(tok) = pick_first_str(sub, &token_keys) {
            let exp = sub
                .get("expires_at")
                .or_else(|| sub.get("expiresAt"))
                .and_then(to_epoch_ms)
                .unwrap_or(0);
            if best.as_ref().is_none_or(|(b_exp, _)| exp >= *b_exp) {
                best = Some((exp, tok));
            }
        }
    }
    best.map(|(_, t)| t)
}

fn grok_billing_has_data(billing: &Value, now_ms: u64) -> bool {
    let cfg = &billing["config"];
    if !cfg.is_object() {
        return false;
    }
    if let Some(pct) = json_f64(&cfg["creditUsagePercent"])
        && (0.0..=100.0).contains(&pct)
    {
        return true;
    }
    if let Some(limit) = json_f64(&cfg["monthlyLimit"]["val"])
        && limit > 0.0
    {
        return true;
    }
    if cfg["isUnifiedBillingUser"].as_bool() == Some(true)
        && !cfg
            .as_object()
            .is_some_and(|m| m.contains_key("creditUsagePercent"))
    {
        let start = to_epoch_ms(&cfg["currentPeriod"]["start"]);
        let end = to_epoch_ms(&cfg["currentPeriod"]["end"]);
        if let (Some(s), Some(e)) = (start, end) {
            return s <= now_ms && now_ms < e;
        }
    }
    false
}

pub fn parse_grok_usage(billing: &Value, settings: Option<&Value>, now_ms: u64) -> Value {
    let cfg = &billing["config"];
    let limit = json_f64(&cfg["monthlyLimit"]["val"]).filter(|l| *l > 0.0);
    let used = json_f64(&cfg["used"]["val"]);
    let used_pct = json_f64(&cfg["creditUsagePercent"])
        .filter(|p| (0.0..=100.0).contains(p))
        .or_else(|| {
            if let (Some(l), Some(u)) = (limit, used) {
                Some((u / l) * 100.0)
            } else {
                None
            }
        })
        .unwrap_or(0.0);
    let period_start = to_epoch_ms(&cfg["currentPeriod"]["start"])
        .or_else(|| to_epoch_ms(&cfg["billingPeriodStart"]));
    let resets_at =
        to_epoch_ms(&cfg["currentPeriod"]["end"]).or_else(|| to_epoch_ms(&cfg["billingPeriodEnd"]));

    let label = match (period_start, resets_at) {
        (Some(s), Some(e)) if e > s => {
            let days = (e - s) as f64 / 86_400_000.0;
            if days <= 10.0 {
                "Weekly credits"
            } else if days <= 40.0 {
                "Monthly credits"
            } else {
                "Credits"
            }
        }
        (_, Some(e)) if e > now_ms => {
            let days_left = (e - now_ms) as f64 / 86_400_000.0;
            if days_left > 8.0 && days_left <= 40.0 {
                "Monthly credits"
            } else {
                "Credits"
            }
        }
        _ => "Credits",
    };

    let mut w = Map::new();
    w.insert("id".into(), json!("monthly"));
    w.insert("label".into(), json!(label));
    w.insert("usedPercent".into(), json!(clamp_percent(used_pct)));
    w.insert("unit".into(), json!("credits"));
    if let (Some(u), Some(l)) = (used, limit) {
        w.insert("used".into(), json!(u));
        w.insert("limit".into(), json!(l));
    }
    if let Some(r) = resets_at {
        w.insert("resetsAt".into(), json!(r));
    }

    let mut snap = Map::new();
    snap.insert("providerId".into(), json!("grok"));
    snap.insert("status".into(), json!("ok"));
    snap.insert("windows".into(), json!([Value::Object(w)]));
    snap.insert("fetchedAt".into(), json!(now_ms));
    if let Some(plan) = settings
        .and_then(|s| s["subscription_tier_display"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        snap.insert("plan".into(), json!(plan));
    }
    Value::Object(snap)
}

pub fn collect_grok(ctx: &CollectorContext) -> Value {
    let bearer = resolve_grok_bearer(ctx);
    let Some(token) = bearer else {
        return simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
    };
    let auth = format!("Bearer {token}");
    let get = |url: &str| -> Result<HttpReply, String> {
        http_request(
            &ctx.http,
            "GET",
            url,
            &[
                ("Authorization", &auth),
                ("Accept", "application/json"),
                ("x-xai-client", "xai-grok-cli"),
            ],
            None,
        )
    };

    let mut reply = match get(GROK_CREDITS_ENDPOINT) {
        Ok(r) => r,
        Err(err) => {
            return simple_snapshot(&ctx.provider_id, "error", ctx.now_ms, Some(&err), None);
        }
    };
    let mut parsed = serde_json::from_str::<Value>(&reply.body).ok();
    let needs_plain_fallback = (200..300).contains(&reply.status)
        && parsed
            .as_ref()
            .is_none_or(|b| !grok_billing_has_data(b, ctx.now_ms));
    if needs_plain_fallback && let Ok(plain_reply) = get(GROK_BILLING_ENDPOINT) {
        reply = plain_reply;
        parsed = serde_json::from_str::<Value>(&reply.body).ok();
    }

    if reply.status == 401 || reply.status == 403 {
        return simple_snapshot(
            &ctx.provider_id,
            "auth-missing",
            ctx.now_ms,
            Some(&format!("token rejected ({})", reply.status)),
            None,
        );
    }
    if reply.status == 429 {
        return simple_snapshot(
            &ctx.provider_id,
            "rate-limited",
            ctx.now_ms,
            None,
            parse_retry_after(&reply.headers, ctx.now_ms),
        );
    }
    if !(200..300).contains(&reply.status) {
        return simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some(&format!("HTTP {}", reply.status)),
            None,
        );
    }
    let Some(billing_json) = parsed.filter(|b| grok_billing_has_data(b, ctx.now_ms)) else {
        return simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some("missing billing data"),
            None,
        );
    };

    let settings_json = get(GROK_SETTINGS_ENDPOINT)
        .ok()
        .filter(|r| (200..300).contains(&r.status))
        .and_then(|r| serde_json::from_str::<Value>(&r.body).ok());
    ctx.with_provider_id(parse_grok_usage(
        &billing_json,
        settings_json.as_ref(),
        ctx.now_ms,
    ))
}

// ── Kimi Code ──────────────────────────────────────────────────────────────

const KIMI_USAGES_ENDPOINT: &str = "https://api.kimi.com/coding/v1/usages";

fn resolve_kimi_token(ctx: &CollectorContext) -> Option<(String, Option<String>)> {
    if let Some(secret) = ctx.secret("apiKey") {
        return Some((secret, None));
    }
    for var in ["KIMI_CODE_API_KEY", "KIMI_API_KEY"] {
        if let Some(val) = ctx.env_var(var) {
            return Some((val, ctx.env_var("KIMI_CODE_BASE_URL")));
        }
    }
    if !ctx.isolated_home
        && let Some(home) = ctx.home_dir()
    {
        for rel in [
            ".kimi-code/credentials/kimi-code.json",
            ".kimi/credentials/kimi-code.json",
        ] {
            if let Ok(raw) = fs::read_to_string(home.join(rel))
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
                && let Some(tok) = val["access_token"]
                    .as_str()
                    .or_else(|| val["accessToken"].as_str())
                    .or_else(|| val["token"].as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            {
                return Some((tok.to_owned(), ctx.env_var("KIMI_CODE_BASE_URL")));
            }
        }
    }
    None
}

fn format_kimi_plan(level: Option<&str>) -> Option<String> {
    let norm = level?.trim().to_ascii_uppercase();
    if norm.is_empty() {
        return None;
    }
    match norm.as_str() {
        "LEVEL_FREE" => Some("Adagio".to_owned()),
        "LEVEL_TRIAL" => Some("Andante".to_owned()),
        "LEVEL_BASIC" => Some("Moderato".to_owned()),
        "LEVEL_INTERMEDIATE" => Some("Allegretto 2x".to_owned()),
        "LEVEL_ADVANCED" => Some("Allegro 5x".to_owned()),
        "LEVEL_STANDARD" => Some("Vivace 10x".to_owned()),
        _ => {
            let clean = norm
                .strip_prefix("LEVEL_")
                .unwrap_or(&norm)
                .replace('_', " ")
                .to_ascii_lowercase();
            let mut chars = clean.chars();
            Some(match chars.next() {
                Some(f) => format!("{}{}", f.to_uppercase(), chars.as_str()),
                None => clean,
            })
        }
    }
}

fn kimi_detail_window(detail: &Value, id: &str, label: &str) -> Option<Value> {
    let limit = json_f64(&detail["limit"]).filter(|l| *l > 0.0)?;
    let used = json_f64(&detail["used"])
        .or_else(|| json_f64(&detail["remaining"]).map(|rem| (limit - rem).max(0.0)))?;
    let pct = clamp_percent((used.clamp(0.0, limit) / limit) * 100.0);
    let mut w = Map::new();
    w.insert("id".into(), json!(id));
    w.insert("label".into(), json!(label));
    w.insert("usedPercent".into(), json!(pct));
    let reset = to_epoch_ms(&detail["resetTime"])
        .or_else(|| to_epoch_ms(&detail["resetAt"]))
        .or_else(|| to_epoch_ms(&detail["reset_time"]))
        .or_else(|| to_epoch_ms(&detail["reset_at"]));
    if let Some(r) = reset {
        w.insert("resetsAt".into(), json!(r));
    }
    Some(Value::Object(w))
}

pub fn parse_kimi_usage(body: &Value, now_ms: u64) -> Value {
    let mut windows = Vec::new();
    if let Some(limits) = body["limits"].as_array() {
        let mut best_5h: Option<(u64, &Value)> = None;
        for entry in limits {
            let detail = &entry["detail"];
            if !detail.is_object() {
                continue;
            }
            let dur = json_f64(&entry["window"]["duration"]).unwrap_or(0.0);
            let mins = match entry["window"]["timeUnit"].as_str() {
                Some("TIME_UNIT_MINUTE") if dur > 0.0 => Some(dur.round() as u64),
                Some("TIME_UNIT_HOUR") if dur > 0.0 => Some((dur * 60.0).round() as u64),
                Some("TIME_UNIT_DAY") if dur > 0.0 => Some((dur * 1440.0).round() as u64),
                _ => None,
            };
            if let Some(m) = mins
                && m > 360
            {
                continue;
            }
            let rank = mins.unwrap_or(u64::MAX);
            if best_5h.is_none_or(|(best_m, _)| rank < best_m) {
                best_5h = Some((rank, detail));
            }
        }
        if let Some((_, detail)) = best_5h
            && let Some(w) = kimi_detail_window(detail, "session-5h", "Session (5h)")
        {
            windows.push(w);
        }
    }
    if body["usage"].is_object()
        && let Some(w) = kimi_detail_window(&body["usage"], "weekly", "Weekly")
    {
        windows.push(w);
    }

    let plan = format_kimi_plan(body["user"]["membership"]["level"].as_str());
    let mut snap = Map::new();
    snap.insert("providerId".into(), json!("kimi"));
    snap.insert("status".into(), json!("ok"));
    snap.insert("windows".into(), Value::Array(windows));
    snap.insert("fetchedAt".into(), json!(now_ms));
    if let Some(p) = plan {
        snap.insert("plan".into(), json!(p));
    }
    Value::Object(snap)
}

pub fn collect_kimi(ctx: &CollectorContext) -> Value {
    let Some((token, base_url)) = resolve_kimi_token(ctx) else {
        return simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
    };
    let endpoint = match base_url {
        Some(base) => {
            let trimmed = base.trim_end_matches('/');
            if trimmed.ends_with("/coding/v1") {
                format!("{trimmed}/usages")
            } else if trimmed.ends_with("/coding") {
                format!("{trimmed}/v1/usages")
            } else {
                format!("{trimmed}/coding/v1/usages")
            }
        }
        None => KIMI_USAGES_ENDPOINT.to_owned(),
    };
    let auth = format!("Bearer {token}");
    let reply = match http_request(
        &ctx.http,
        "GET",
        &endpoint,
        &[("Authorization", &auth), ("Accept", "application/json")],
        None,
    ) {
        Ok(r) => r,
        Err(err) => {
            return simple_snapshot(&ctx.provider_id, "error", ctx.now_ms, Some(&err), None);
        }
    };
    if reply.status == 401 || reply.status == 403 {
        return simple_snapshot(
            &ctx.provider_id,
            "auth-missing",
            ctx.now_ms,
            Some(&format!("token rejected ({})", reply.status)),
            None,
        );
    }
    if reply.status == 429 {
        return simple_snapshot(
            &ctx.provider_id,
            "rate-limited",
            ctx.now_ms,
            None,
            parse_retry_after(&reply.headers, ctx.now_ms),
        );
    }
    if !(200..300).contains(&reply.status) {
        return simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some(&format!("HTTP {}", reply.status)),
            None,
        );
    }
    let Ok(parsed) = serde_json::from_str::<Value>(&reply.body) else {
        return simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some("invalid JSON response"),
            None,
        );
    };
    ctx.with_provider_id(parse_kimi_usage(&parsed, ctx.now_ms))
}

// ── z.ai ───────────────────────────────────────────────────────────────────

const ZAI_GLOBAL_ENDPOINT: &str = "https://api.z.ai/api/monitor/usage/quota/limit";

fn resolve_zai_key(ctx: &CollectorContext) -> Option<String> {
    ctx.secret("apiKey").or_else(|| ctx.env_var("Z_AI_API_KEY"))
}

pub fn parse_zai_usage(data: &Value, now_ms: u64) -> Value {
    let limits = data["limits"].as_array().cloned().unwrap_or_default();
    let mut token_limits: Vec<(f64, Value)> = Vec::new();
    let mut time_limit: Option<Value> = None;

    for raw in limits {
        match raw["type"].as_str() {
            Some("TOKENS_LIMIT") => {
                let num_val = json_f64(&raw["number"]).unwrap_or(0.0);
                let mins = match raw["unit"].as_u64() {
                    Some(5) if num_val > 0.0 => num_val,
                    Some(3) if num_val > 0.0 => num_val * 60.0,
                    Some(1) if num_val > 0.0 => num_val * 1440.0,
                    Some(6) if num_val > 0.0 => num_val * 7.0 * 1440.0,
                    _ => f64::INFINITY,
                };
                token_limits.push((mins, raw));
            }
            Some("TIME_LIMIT") => time_limit = Some(raw),
            _ => {}
        }
    }

    let build_win = |raw: &Value, id: &str, label: &str| -> Value {
        let pct = if let Some(limit) = json_f64(&raw["usage"]).filter(|l| *l > 0.0) {
            let from_rem = json_f64(&raw["remaining"]).map(|r| limit - r);
            let curr = json_f64(&raw["currentValue"]);
            let used_raw = match (from_rem, curr) {
                (Some(r), Some(c)) => Some(r.max(c)),
                (Some(r), None) => Some(r),
                (None, Some(c)) => Some(c),
                (None, None) => None,
            };
            if let Some(u) = used_raw {
                clamp_percent((u.clamp(0.0, limit) / limit) * 100.0)
            } else {
                clamp_percent(json_f64(&raw["percentage"]).unwrap_or(0.0))
            }
        } else {
            clamp_percent(json_f64(&raw["percentage"]).unwrap_or(0.0))
        };
        let mut w = Map::new();
        w.insert("id".into(), json!(id));
        w.insert("label".into(), json!(label));
        w.insert("usedPercent".into(), json!(pct));
        if let Some(r) = to_epoch_ms(&raw["nextResetTime"]) {
            w.insert("resetsAt".into(), json!(r));
        }
        Value::Object(w)
    };

    let mut windows = Vec::new();
    token_limits.sort_by(|a, b| a.0.total_cmp(&b.0));
    if token_limits.len() >= 2 {
        windows.push(build_win(&token_limits[0].1, "session-5h", "Session (5h)"));
        if let Some((_, last)) = token_limits.last() {
            windows.push(build_win(last, "weekly", "Weekly"));
        }
    } else if let Some((mins, only)) = token_limits.first() {
        let (id, label) = if *mins <= 360.0 {
            ("session-5h", "Session (5h)")
        } else if *mins <= 14_400.0 {
            ("weekly", "Weekly")
        } else {
            ("monthly", "Monthly")
        };
        windows.push(build_win(only, id, label));
    }
    if let Some(tl) = time_limit {
        windows.push(build_win(&tl, "monthly", "MCP"));
    }

    let plan = data["planName"]
        .as_str()
        .or_else(|| data["plan"].as_str())
        .or_else(|| data["plan_type"].as_str())
        .or_else(|| data["packageName"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            let level = data["level"].as_str()?.trim();
            match level.to_ascii_lowercase().as_str() {
                "lite" => Some("Lite".to_owned()),
                "pro" => Some("Pro".to_owned()),
                "max" => Some("Max".to_owned()),
                "" => None,
                _ => Some(level.to_owned()),
            }
        });

    let mut snap = Map::new();
    snap.insert("providerId".into(), json!("zai"));
    snap.insert("status".into(), json!("ok"));
    snap.insert("windows".into(), Value::Array(windows));
    snap.insert("fetchedAt".into(), json!(now_ms));
    if let Some(p) = plan {
        snap.insert("plan".into(), json!(p));
    }
    Value::Object(snap)
}

pub fn collect_zai(ctx: &CollectorContext) -> Value {
    let Some(api_key) = resolve_zai_key(ctx) else {
        return simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
    };
    let endpoint = ctx
        .env_var("Z_AI_QUOTA_URL")
        .unwrap_or_else(|| ZAI_GLOBAL_ENDPOINT.to_owned());
    let auth = format!("Bearer {api_key}");
    let reply = match http_request(
        &ctx.http,
        "GET",
        &endpoint,
        &[("Authorization", &auth), ("Accept", "application/json")],
        None,
    ) {
        Ok(r) => r,
        Err(err) => {
            return simple_snapshot(&ctx.provider_id, "error", ctx.now_ms, Some(&err), None);
        }
    };
    if reply.status == 401 || reply.status == 403 {
        return simple_snapshot(
            &ctx.provider_id,
            "auth-missing",
            ctx.now_ms,
            Some(&format!("API key rejected ({})", reply.status)),
            None,
        );
    }
    if reply.status == 429 {
        return simple_snapshot(
            &ctx.provider_id,
            "rate-limited",
            ctx.now_ms,
            None,
            parse_retry_after(&reply.headers, ctx.now_ms),
        );
    }
    if !(200..300).contains(&reply.status) {
        return simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some(&format!("HTTP {}", reply.status)),
            None,
        );
    }
    let Ok(parsed) = serde_json::from_str::<Value>(&reply.body) else {
        return simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some("invalid JSON response"),
            None,
        );
    };
    if parsed.get("success").and_then(Value::as_bool) == Some(false) {
        let code = parsed["code"].as_u64();
        let status = if matches!(code, Some(401 | 403)) {
            "auth-missing"
        } else {
            "error"
        };
        let msg = parsed["msg"]
            .as_str()
            .or_else(|| parsed["message"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        return simple_snapshot(&ctx.provider_id, status, ctx.now_ms, msg, None);
    }
    let Some(data) = parsed
        .get("data")
        .or_else(|| parsed.get("limits").is_some().then_some(&parsed))
    else {
        return simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some("missing usage data"),
            None,
        );
    };
    ctx.with_provider_id(parse_zai_usage(data, ctx.now_ms))
}

// ── Qoder ──────────────────────────────────────────────────────────────────

const QODER_USAGES_ENDPOINT: &str = "https://qoder.com/api/v2/me/usages/big_model_credits";

pub fn parse_qoder_usage(payload: &Value, now_ms: u64) -> Value {
    let data = payload
        .get("data")
        .filter(|v| v.is_object())
        .unwrap_or(payload);
    if !data.is_object() {
        return simple_snapshot("qoder", "error", now_ms, Some("missing usage data"), None);
    }

    let extract_new = |block: &Value| -> (Option<f64>, Option<f64>) {
        if !block.is_object() {
            return (None, None);
        }
        let used = json_f64(&block["used"])
            .or_else(|| json_f64(&block["used_value"]))
            .or_else(|| json_f64(&block["usedValue"]));
        let rem = json_f64(&block["remaining"])
            .or_else(|| json_f64(&block["remaining_value"]))
            .or_else(|| json_f64(&block["remainingValue"]));
        let mut limit = json_f64(&block["total"])
            .or_else(|| json_f64(&block["limit"]))
            .or_else(|| json_f64(&block["limit_value"]))
            .or_else(|| json_f64(&block["limitValue"]))
            .or_else(|| json_f64(&block["quota"]))
            .or_else(|| json_f64(&block["cap"]));
        if limit.is_none()
            && let (Some(u), Some(r)) = (used, rem)
        {
            limit = Some(u + r);
        }
        (used, limit)
    };

    let (u1, l1) = extract_new(&data["userQuota"]);
    let (u2, l2) = extract_new(&data["user_quota"]);
    let (used, limit) = if u1.is_some() || l1.is_some() {
        (u1, l1)
    } else if u2.is_some() || l2.is_some() {
        (u2, l2)
    } else {
        let block = data
            .get("totalQuota")
            .or_else(|| data.get("total_quota"))
            .or_else(|| data.get("planQuota"))
            .or_else(|| data.get("plan_quota"))
            .unwrap_or(data);
        let summary = block
            .get("quota_summary")
            .or_else(|| block.get("quotaSummary"))
            .unwrap_or(block);
        let u = json_f64(&summary["used_value"]).or_else(|| json_f64(&summary["usedValue"]));
        let l = json_f64(&summary["limit_value"]).or_else(|| json_f64(&summary["limitValue"]));
        (u, l)
    };

    let pct_direct = json_f64(&data["totalUsagePercentage"])
        .or_else(|| json_f64(&data["total_usage_percentage"]));
    let used_pct = pct_direct.or_else(|| {
        if let (Some(u), Some(l)) = (used, limit)
            && l > 0.0
        {
            Some((u / l) * 100.0)
        } else {
            None
        }
    });
    let Some(pct) = used_pct else {
        return simple_snapshot("qoder", "error", now_ms, Some("missing usage data"), None);
    };

    let mut w = Map::new();
    w.insert("id".into(), json!("monthly"));
    w.insert("label".into(), json!("Credits"));
    w.insert("usedPercent".into(), json!(clamp_percent(pct)));
    w.insert("unit".into(), json!("credits"));
    if let (Some(u), Some(l)) = (used, limit) {
        w.insert("used".into(), json!(u));
        w.insert("limit".into(), json!(l));
    }
    if let Some(reset) = to_epoch_ms(&data["nextResetAt"])
        .or_else(|| to_epoch_ms(&data["next_reset_at"]))
        .or_else(|| to_epoch_ms(&data["expiresAt"]))
        .or_else(|| to_epoch_ms(&data["expires_at"]))
    {
        w.insert("resetsAt".into(), json!(reset));
    }

    let mut snap = Map::new();
    snap.insert("providerId".into(), json!("qoder"));
    snap.insert("status".into(), json!("ok"));
    snap.insert("windows".into(), json!([Value::Object(w)]));
    snap.insert("fetchedAt".into(), json!(now_ms));
    if let Some(plan) = data["planName"]
        .as_str()
        .or_else(|| data["plan_name"].as_str())
        .or_else(|| data["planTier"].as_str())
        .or_else(|| data["plan_tier"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        snap.insert("plan".into(), json!(plan));
    }
    Value::Object(snap)
}

pub fn collect_qoder(ctx: &CollectorContext) -> Value {
    let cookie = ctx.secret("cookie");
    let bearer = ctx
        .secret("apiKey")
        .or_else(|| ctx.env_var("QODER_PERSONAL_ACCESS_TOKEN"))
        .or_else(|| ctx.env_var("QODER_API_KEY"));
    if cookie.is_none() && bearer.is_none() {
        return simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
    }

    let try_req = |header_name: &str, header_val: &str| -> Result<HttpReply, String> {
        http_request(
            &ctx.http,
            "GET",
            QODER_USAGES_ENDPOINT,
            &[(header_name, header_val), ("Accept", "application/json")],
            None,
        )
    };

    let mut reply = match (&cookie, &bearer) {
        (Some(c), _) => match try_req("Cookie", c) {
            Ok(r) => r,
            Err(err) => {
                return simple_snapshot(&ctx.provider_id, "error", ctx.now_ms, Some(&err), None);
            }
        },
        (None, Some(b)) => {
            let auth = format!("Bearer {b}");
            match try_req("Authorization", &auth) {
                Ok(r) => r,
                Err(err) => {
                    return simple_snapshot(
                        &ctx.provider_id,
                        "error",
                        ctx.now_ms,
                        Some(&err),
                        None,
                    );
                }
            }
        }
        (None, None) => {
            return simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
        }
    };

    if (reply.status == 401 || reply.status == 403)
        && cookie.is_some()
        && let Some(ref b) = bearer
    {
        let auth = format!("Bearer {b}");
        if let Ok(retried) = try_req("Authorization", &auth) {
            reply = retried;
        }
    }

    if reply.status == 401 || reply.status == 403 {
        return simple_snapshot(
            &ctx.provider_id,
            "auth-missing",
            ctx.now_ms,
            Some(&format!("session rejected ({})", reply.status)),
            None,
        );
    }
    if reply.status == 429 {
        return simple_snapshot(
            &ctx.provider_id,
            "rate-limited",
            ctx.now_ms,
            None,
            parse_retry_after(&reply.headers, ctx.now_ms),
        );
    }
    if !(200..300).contains(&reply.status) {
        return simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some(&format!("HTTP {}", reply.status)),
            None,
        );
    }
    let Ok(parsed) = serde_json::from_str::<Value>(&reply.body) else {
        return simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some("invalid JSON response"),
            None,
        );
    };
    ctx.with_provider_id(parse_qoder_usage(&parsed, ctx.now_ms))
}

// ── Factory Droid ──────────────────────────────────────────────────────────

const FACTORY_BILLING_LIMITS_ENDPOINT: &str = "https://api.factory.ai/api/billing/limits";
const FACTORY_AUTH_ME_ENDPOINT: &str = "https://app.factory.ai/api/app/auth/me";
const FACTORY_WORKOS_CLIENT_ID: &str = "client_01HNM792M5G5G1A2THWPXKFMXB";
const FACTORY_WORKOS_AUTH_URL: &str = "https://api.workos.com/user_management/authenticate";

pub fn collect_factory(ctx: &CollectorContext) -> Value {
    let mut bearer = ctx
        .secret("apiKey")
        .or_else(|| ctx.env_var("FACTORY_API_KEY"));
    if bearer.is_none()
        && let Some(refresh_tok) = ctx.secret("refreshToken")
    {
        let body = json!({
            "client_id": FACTORY_WORKOS_CLIENT_ID,
            "grant_type": "refresh_token",
            "refresh_token": refresh_tok,
        })
        .to_string();
        if let Ok(reply) = http_request(
            &ctx.http,
            "POST",
            FACTORY_WORKOS_AUTH_URL,
            &[("Content-Type", "application/json")],
            Some(&body),
        ) && (200..300).contains(&reply.status)
            && let Ok(parsed) = serde_json::from_str::<Value>(&reply.body)
            && let Some(access) = parsed["access_token"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            if let Some(new_rt) = parsed["refresh_token"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                ctx.set_secret("refreshToken", new_rt);
            }
            bearer = Some(access.to_owned());
        }
    }
    let Some(token) = bearer else {
        return simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
    };
    let auth = format!("Bearer {token}");
    let reply = match http_request(
        &ctx.http,
        "GET",
        FACTORY_BILLING_LIMITS_ENDPOINT,
        &[("Authorization", &auth), ("Accept", "application/json")],
        None,
    ) {
        Ok(r) => r,
        Err(err) => {
            return simple_snapshot(&ctx.provider_id, "error", ctx.now_ms, Some(&err), None);
        }
    };
    if reply.status == 401 || reply.status == 403 {
        return simple_snapshot(
            &ctx.provider_id,
            "auth-missing",
            ctx.now_ms,
            Some(&format!("token rejected ({})", reply.status)),
            None,
        );
    }
    if reply.status == 429 {
        return simple_snapshot(
            &ctx.provider_id,
            "rate-limited",
            ctx.now_ms,
            None,
            parse_retry_after(&reply.headers, ctx.now_ms),
        );
    }
    if !(200..300).contains(&reply.status) {
        return simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some(&format!("HTTP {}", reply.status)),
            None,
        );
    }
    let Ok(parsed) = serde_json::from_str::<Value>(&reply.body) else {
        return simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some("invalid JSON response"),
            None,
        );
    };

    let standard = &parsed["limits"]["standard"];
    let mut windows = Vec::new();
    for (id, label, key) in [
        ("session-5h", "Session (5h)", "fiveHour"),
        ("weekly", "Weekly", "weekly"),
        ("monthly", "Monthly", "monthly"),
    ] {
        let raw = &standard[key];
        if !raw.is_object() {
            continue;
        }
        let resets_at = json_f64(&raw["secondsRemaining"])
            .filter(|s| *s > 0.0)
            .map(|s| ctx.now_ms + (s * 1000.0).round() as u64)
            .or_else(|| to_epoch_ms(&raw["windowEnd"]).filter(|ms| *ms > ctx.now_ms));
        let pct = if resets_at.is_none()
            && !raw["windowEnd"].is_null()
            && raw["secondsRemaining"].is_null()
        {
            0.0
        } else {
            clamp_percent(json_f64(&raw["usedPercent"]).unwrap_or(0.0))
        };
        let mut w = Map::new();
        w.insert("id".into(), json!(id));
        w.insert("label".into(), json!(label));
        w.insert("usedPercent".into(), json!(pct));
        w.insert("unit".into(), json!("percent"));
        if let Some(r) = resets_at {
            w.insert("resetsAt".into(), json!(r));
        }
        windows.push(Value::Object(w));
    }

    let me = http_request(
        &ctx.http,
        "GET",
        FACTORY_AUTH_ME_ENDPOINT,
        &[("Authorization", &auth), ("Accept", "application/json")],
        None,
    )
    .ok()
    .filter(|r| (200..300).contains(&r.status))
    .and_then(|r| serde_json::from_str::<Value>(&r.body).ok());

    let mut snap = Map::new();
    snap.insert("providerId".into(), json!(ctx.provider_id));
    snap.insert("status".into(), json!("ok"));
    snap.insert("windows".into(), Value::Array(windows));
    snap.insert("fetchedAt".into(), json!(ctx.now_ms));
    if let Some(me_val) = me {
        if let Some(tier) = me_val
            .pointer("/organization/subscription/factoryTier")
            .and_then(Value::as_str)
        {
            snap.insert("plan".into(), json!(format!("Factory {tier}")));
        }
        if let Some(email) = me_val.pointer("/userProfile/email").and_then(Value::as_str) {
            snap.insert("authenticatedAs".into(), json!(email));
        }
    }
    Value::Object(snap)
}

// ── Qwen (Alibaba Coding Plan) ─────────────────────────────────────────────

pub fn collect_qwen(ctx: &CollectorContext) -> Value {
    let cookie = ctx.secret("cookie");
    if cookie.is_none() {
        return simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
    }
    // Alibaba Coding Plan console relies on browser-captured cookies + region API calls.
    simple_snapshot(
        &ctx.provider_id,
        "unsupported",
        ctx.now_ms,
        Some("Qwen Token Plan requires active console session"),
        None,
    )
}

// ── OpenCode ───────────────────────────────────────────────────────────────

const OPENCODE_GO_USAGE_URL: &str = "https://opencode.ai/zen/go/v1/usage";

fn resolve_opencode_go_key(ctx: &CollectorContext) -> Option<String> {
    if let Some(secret) = ctx.secret("apiKey") {
        return Some(secret);
    }
    if ctx.isolated_home {
        return None;
    }
    let home = ctx.home_dir()?;
    let path = home.join(".local/share/opencode/auth.json");
    let raw = fs::read_to_string(path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    val["opencode-go"]["key"]
        .as_str()
        .or_else(|| val["opencode"]["key"].as_str())
        .or_else(|| val["opencode-go"]["apiKey"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

pub fn collect_opencode(ctx: &CollectorContext) -> Value {
    let Some(api_key) = resolve_opencode_go_key(ctx) else {
        let has_cookie = ctx.secret("cookie").is_some();
        return simple_snapshot(
            &ctx.provider_id,
            if has_cookie { "ok" } else { "auth-missing" },
            ctx.now_ms,
            None,
            None,
        );
    };
    let auth = format!("Bearer {api_key}");
    let reply = match http_request(
        &ctx.http,
        "GET",
        OPENCODE_GO_USAGE_URL,
        &[("Authorization", &auth), ("Accept", "application/json")],
        None,
    ) {
        Ok(r) => r,
        Err(err) => {
            return simple_snapshot(&ctx.provider_id, "error", ctx.now_ms, Some(&err), None);
        }
    };
    if reply.status == 401 || reply.status == 403 {
        return simple_snapshot(
            &ctx.provider_id,
            "auth-missing",
            ctx.now_ms,
            Some(&format!("OpenCode Go key rejected ({})", reply.status)),
            None,
        );
    }
    if reply.status == 429 {
        return simple_snapshot(
            &ctx.provider_id,
            "rate-limited",
            ctx.now_ms,
            None,
            parse_retry_after(&reply.headers, ctx.now_ms),
        );
    }
    if !(200..300).contains(&reply.status) {
        return simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some(&format!("HTTP {}", reply.status)),
            None,
        );
    }
    let Ok(parsed) = serde_json::from_str::<Value>(&reply.body) else {
        return simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some("invalid JSON response"),
            None,
        );
    };
    let mut windows = Vec::new();
    for (id, label, key) in [
        ("session-5h", "Rolling (5h)", "rolling5h"),
        ("weekly", "Weekly", "weekly"),
        ("monthly", "Monthly", "monthly"),
    ] {
        let block = parsed
            .get("windows")
            .and_then(|w| w.get(key))
            .or_else(|| parsed.get(key));
        if let Some(b) = block
            && let Some(pct) = json_f64(&b["usedPercent"]).or_else(|| json_f64(&b["percent"]))
        {
            let mut w = Map::new();
            w.insert("id".into(), json!(id));
            w.insert("label".into(), json!(label));
            w.insert("usedPercent".into(), json!(clamp_percent(pct)));
            w.insert("unit".into(), json!("percent"));
            if let Some(r) = to_epoch_ms(&b["resetsAt"]) {
                w.insert("resetsAt".into(), json!(r));
            }
            windows.push(Value::Object(w));
        }
    }
    let mut snap = Map::new();
    snap.insert("providerId".into(), json!(ctx.provider_id));
    snap.insert("status".into(), json!("ok"));
    snap.insert("windows".into(), Value::Array(windows));
    snap.insert("fetchedAt".into(), json!(ctx.now_ms));
    snap.insert("plan".into(), json!("OpenCode Go"));
    Value::Object(snap)
}

// ── Antigravity CLI (`/usage --output-format json`) ────────────────────────

pub fn parse_antigravity_usage(body: &Value, now_ms: u64) -> Option<Value> {
    let container = body
        .get("response")
        .filter(|v| v.is_object())
        .or_else(|| body.pointer("/command/data").filter(|v| v.is_object()))
        .or_else(|| body.get("data").filter(|v| v.is_object()))
        .unwrap_or(body);
    let groups = container.get("groups")?.as_array()?;
    let mut windows = Vec::new();
    for (gi, group) in groups.iter().enumerate() {
        let raw_name = group["displayName"]
            .as_str()
            .or_else(|| group["name"].as_str())
            .unwrap_or("")
            .trim();
        let no_suffix = raw_name
            .strip_suffix(" Models")
            .or_else(|| raw_name.strip_suffix(" models"))
            .or_else(|| raw_name.strip_suffix(" model"))
            .unwrap_or(raw_name)
            .trim();
        let (group_key, group_label) = if no_suffix.eq_ignore_ascii_case("gemini") {
            ("gemini".to_owned(), "Gemini".to_owned())
        } else if no_suffix.is_empty() || no_suffix.to_ascii_lowercase().starts_with("claude") {
            ("claude".to_owned(), "Claude".to_owned())
        } else {
            let slug: String = no_suffix
                .to_ascii_lowercase()
                .chars()
                .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
                .collect::<String>()
                .trim_matches('-')
                .to_owned();
            let key = if slug.is_empty() {
                format!("group-{}", gi + 1)
            } else {
                slug
            };
            (key, no_suffix.to_owned())
        };

        let Some(buckets) = group["buckets"].as_array() else {
            continue;
        };
        for bucket in buckets {
            let rem_opt = json_f64(&bucket["remainingFraction"])
                .or_else(|| json_f64(&bucket["remaining_fraction"]))
                .or_else(|| json_f64(&bucket["remaining"]["remainingFraction"]))
                .or_else(|| json_f64(&bucket["remaining"]["remaining_fraction"]))
                .or_else(|| {
                    (bucket["remaining"]["case"].as_str() == Some("remainingFraction"))
                        .then(|| json_f64(&bucket["remaining"]["value"]))
                        .flatten()
                });
            let Some(rem) = rem_opt else {
                continue;
            };
            let raw_win = bucket["window"].as_str().unwrap_or("").trim();
            let (cad_key, cad_label) = match raw_win.to_ascii_lowercase().as_str() {
                "5h" => ("session-5h".to_owned(), "5h".to_owned()),
                "daily" | "24h" | "1d" => ("daily".to_owned(), "Daily".to_owned()),
                "weekly" | "7d" => ("weekly".to_owned(), "Weekly".to_owned()),
                "monthly" | "30d" => ("monthly".to_owned(), "Monthly".to_owned()),
                "" => continue,
                other => (other.to_owned(), other.to_owned()),
            };
            let id = format!("antigravity:{group_key}:{cad_key}");
            if windows
                .iter()
                .any(|w: &Value| w["id"].as_str() == Some(&id))
            {
                continue;
            }
            let mut w = Map::new();
            w.insert("id".into(), json!(id));
            w.insert(
                "label".into(),
                json!(format!("{group_label} · {cad_label}")),
            );
            w.insert(
                "usedPercent".into(),
                json!(clamp_percent((1.0 - rem.clamp(0.0, 1.0)) * 100.0)),
            );
            if let Some(reset) =
                to_epoch_ms(&bucket["resetTime"]).or_else(|| to_epoch_ms(&bucket["reset_time"]))
            {
                w.insert("resetsAt".into(), json!(reset));
            }
            windows.push(Value::Object(w));
        }
    }
    (!windows.is_empty()).then(|| {
        json!({
            "providerId": "antigravity",
            "status": "ok",
            "windows": windows,
            "fetchedAt": now_ms,
        })
    })
}

fn is_fast_antigravity_cadence(cadence: &str) -> bool {
    cadence == "session-5h"
        || cadence == "daily"
        || (cadence.is_ascii()
            && cadence.len() >= 2
            && matches!(cadence.as_bytes().last(), Some(b's' | b'm' | b'h'))
            && cadence[..cadence.len() - 1]
                .chars()
                .all(|c| c.is_ascii_digit()))
}

pub fn pick_antigravity_rings(
    windows: &[Value],
    selected_ring_group: Option<&str>,
) -> Option<(Option<String>, Option<String>)> {
    struct GroupEntry {
        key: String,
        outer: Vec<String>,
        inner: Vec<String>,
    }

    let mut groups: Vec<GroupEntry> = vec![
        GroupEntry {
            key: "gemini".to_owned(),
            outer: vec!["antigravity:gemini:session-5h".to_owned()],
            inner: vec!["antigravity:gemini:weekly".to_owned()],
        },
        GroupEntry {
            key: "claude".to_owned(),
            outer: vec!["antigravity:claude:session-5h".to_owned()],
            inner: vec!["antigravity:claude:weekly".to_owned()],
        },
    ];

    for w in windows {
        let Some(id) = w["id"].as_str() else {
            continue;
        };
        let Some(rest) = id.strip_prefix("antigravity:") else {
            continue;
        };
        let Some((group_key, cadence)) = rest.split_once(':') else {
            continue;
        };
        if groups.iter().all(|g| g.key != group_key) {
            groups.push(GroupEntry {
                key: group_key.to_owned(),
                outer: Vec::new(),
                inner: Vec::new(),
            });
        }
        if let Some(entry) = groups.iter_mut().find(|g| g.key == group_key) {
            let bucket = if is_fast_antigravity_cadence(cadence) {
                &mut entry.outer
            } else {
                &mut entry.inner
            };
            if !bucket.iter().any(|existing| existing == id) {
                bucket.push(id.to_owned());
            }
        }
    }

    let mut legacy_gemini: Vec<(&str, f64)> = windows
        .iter()
        .filter_map(|w| {
            let id = w["id"].as_str()?;
            if id == "antigravity:gemini-pro" || id == "antigravity:gemini-flash" {
                Some((id, w["usedPercent"].as_f64().unwrap_or(0.0)))
            } else {
                None
            }
        })
        .collect();
    legacy_gemini.sort_by(|a, b| b.1.total_cmp(&a.1));
    if let Some(gemini) = groups.iter_mut().find(|g| g.key == "gemini") {
        for (id, _) in legacy_gemini {
            if !gemini.outer.iter().any(|s| s == id) {
                gemini.outer.push(id.to_owned());
            }
        }
    }
    if windows
        .iter()
        .any(|w| w["id"].as_str() == Some("antigravity:claude"))
        && let Some(claude) = groups.iter_mut().find(|g| g.key == "claude")
        && !claude.outer.iter().any(|s| s == "antigravity:claude")
    {
        claude.outer.push("antigravity:claude".to_owned());
    }
    if let Some(argon) = windows
        .iter()
        .find(|w| w["id"].as_str() == Some("antigravity:gemini-argon"))
        && let Some(argon_id) = argon["id"].as_str()
    {
        if groups.iter().all(|g| g.key != "gemini-4-argon") {
            groups.push(GroupEntry {
                key: "gemini-4-argon".to_owned(),
                outer: Vec::new(),
                inner: Vec::new(),
            });
        }
        if let Some(entry) = groups.iter_mut().find(|g| g.key == "gemini-4-argon")
            && !entry.outer.iter().any(|s| s == argon_id)
        {
            entry.outer.push(argon_id.to_owned());
        }
    }

    for entry in &mut groups {
        if entry.key != "gemini" && entry.key != "claude" {
            if entry.inner.is_empty() && entry.outer.len() > 1 {
                entry.inner = entry.outer.split_off(1);
            } else if entry.outer.is_empty() && entry.inner.len() > 1 {
                let tail = entry.inner.split_off(1);
                entry.outer = std::mem::take(&mut entry.inner);
                entry.inner = tail;
            }
        }
    }

    let selected = selected_ring_group
        .and_then(|key| groups.iter().find(|g| g.key == key))
        .or_else(|| groups.first())?;
    rings_from_candidate_lists(windows, &selected.outer, &selected.inner)
}

pub fn collect_antigravity(ctx: &CollectorContext) -> Value {
    let Some(bin) = resolve_binary("agy") else {
        return simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
    };
    let args = vec![
        "-p".to_owned(),
        "/usage".to_owned(),
        "--output-format".to_owned(),
        "json".to_owned(),
    ];
    let mut cmd = command_for_binary(&bin, &args);
    cmd.env("AGY_CLI_DISABLE_AUTO_UPDATE", "true");
    let out = match run_command_with_timeout(cmd, Duration::from_secs(20)) {
        Ok(out) => out,
        Err(err) => {
            return simple_snapshot(&ctx.provider_id, "error", ctx.now_ms, Some(&err), None);
        }
    };
    if !out.status.success() {
        return classify_cli_exit_failure(&ctx.provider_id, &out, ctx.now_ms);
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let parsed = match serde_json::from_str::<Value>(stdout.trim()) {
        Ok(parsed) => parsed,
        Err(err) => {
            return simple_snapshot(
                &ctx.provider_id,
                "error",
                ctx.now_ms,
                Some(&format!("invalid JSON output: {err}")),
                None,
            );
        }
    };
    parse_antigravity_usage(&parsed, ctx.now_ms)
        .map(|s| ctx.with_provider_id(s))
        .unwrap_or_else(|| {
            simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None)
        })
}

// ── Muse (`muse usage --json`) ─────────────────────────────────────────────

pub fn collect_muse(ctx: &CollectorContext) -> Value {
    let Some(bin) = resolve_binary("muse") else {
        return simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
    };
    let args = vec!["usage".to_owned(), "--json".to_owned()];
    let mut cmd = command_for_binary(&bin, &args);
    cmd.env("MUSE_NO_AUTO_UPDATE", "1");
    let out = match run_command_with_timeout(cmd, Duration::from_secs(15)) {
        Ok(out) => out,
        Err(err) => {
            return simple_snapshot(&ctx.provider_id, "error", ctx.now_ms, Some(&err), None);
        }
    };
    if !out.status.success() {
        return classify_cli_exit_failure(&ctx.provider_id, &out, ctx.now_ms);
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let parsed = match serde_json::from_str::<Value>(stdout.trim()) {
        Ok(parsed) => parsed,
        Err(err) => {
            return simple_snapshot(
                &ctx.provider_id,
                "error",
                ctx.now_ms,
                Some(&format!("invalid JSON output: {err}")),
                None,
            );
        }
    };
    let mut windows = Vec::new();
    for (id, label, keys) in [
        (
            "session-5h",
            "Session (5h)",
            &["session", "fiveHour", "session5h"][..],
        ),
        ("weekly", "Weekly", &["weekly", "sevenDay"][..]),
    ] {
        for k in keys {
            if let Some(b) = parsed.get(*k)
                && let Some(pct) = json_f64(&b["usedPercent"]).or_else(|| json_f64(&b["percent"]))
            {
                let mut w = Map::new();
                w.insert("id".into(), json!(id));
                w.insert("label".into(), json!(label));
                w.insert("usedPercent".into(), json!(clamp_percent(pct)));
                if let Some(r) = to_epoch_ms(&b["resetsAt"]) {
                    w.insert("resetsAt".into(), json!(r));
                }
                windows.push(Value::Object(w));
                break;
            }
        }
    }
    if windows.is_empty() {
        return simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
    }
    let mut snap = Map::new();
    snap.insert("providerId".into(), json!(ctx.provider_id));
    snap.insert("status".into(), json!("ok"));
    snap.insert("windows".into(), Value::Array(windows));
    snap.insert("fetchedAt".into(), json!(ctx.now_ms));
    if let Some(plan) = parsed["plan"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        snap.insert("plan".into(), json!(plan));
    }
    Value::Object(snap)
}

// ── fx (`fx usage --json`) ─────────────────────────────────────────────────

pub fn collect_fx(ctx: &CollectorContext) -> Value {
    let Some(bin) = resolve_binary("fx") else {
        return simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
    };
    let args = vec!["usage".to_owned(), "--json".to_owned()];
    let mut cmd = command_for_binary(&bin, &args);
    cmd.env("FX_AUTO_UPGRADE", "0");
    let out = match run_command_with_timeout(cmd, Duration::from_secs(15)) {
        Ok(out) => out,
        Err(err) => {
            return simple_snapshot(&ctx.provider_id, "error", ctx.now_ms, Some(&err), None);
        }
    };
    if !out.status.success() {
        return classify_cli_exit_failure(&ctx.provider_id, &out, ctx.now_ms);
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut parsed = match serde_json::from_str::<Value>(stdout.trim()) {
        Ok(parsed) => parsed,
        Err(err) => {
            return simple_snapshot(
                &ctx.provider_id,
                "error",
                ctx.now_ms,
                Some(&format!("invalid JSON output: {err}")),
                None,
            );
        }
    };
    if parsed.get("windows").is_some_and(Value::is_array) {
        if let Some(obj) = parsed.as_object_mut() {
            obj.insert("providerId".into(), json!(ctx.provider_id));
            obj.entry("status").or_insert_with(|| json!("ok"));
            obj.insert("fetchedAt".into(), json!(ctx.now_ms));
        }
        return parsed;
    }
    simple_snapshot(&ctx.provider_id, "error", ctx.now_ms, None, None)
}
