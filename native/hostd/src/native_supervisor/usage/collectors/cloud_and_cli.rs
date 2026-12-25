//! Cloud-API and local-CLI usage collectors: Grok Build, Kimi, z.ai, Qoder,
//! Factory Droid, Qwen (Alibaba Coding Plan), OpenCode, Antigravity, Muse, and fx.

use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use serde_json::{Map, Value, json};

use crate::native_supervisor::binary_exec::{command_for_binary, run_command_with_timeout};
use crate::native_supervisor::detection::binary::{extract_semver_like, parse_semver_triplet};
use crate::native_supervisor::detection::providers::antigravity::{
    LOGIN_STATUS_MIN_VERSION, parse_antigravity_model_variants_output,
};

use super::super::ring_layouts::rings_from_candidate_lists;
use super::grok_sdk;
use super::grok_token;
use super::grok_web;
use super::kimi_token;
use super::muse_dashboard;
use super::opencode_web;
use super::token_file;
use super::{
    CollectorContext, HttpReply, clamp_percent, http_request, json_f64, non_empty_str,
    parse_retry_after, simple_snapshot, to_epoch_ms, wsl_signins::WslSignIns,
};

// ── Grok Build ─────────────────────────────────────────────────────────────

const GROK_BILLING_ENDPOINT: &str = "https://cli-chat-proxy.grok.com/v1/billing";
const GROK_CREDITS_ENDPOINT: &str = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const GROK_SETTINGS_ENDPOINT: &str = "https://cli-chat-proxy.grok.com/v1/settings";

const GROK_ENDPOINTS: GrokEndpoints<'_> = GrokEndpoints {
    billing: GROK_BILLING_ENDPOINT,
    credits: GROK_CREDITS_ENDPOINT,
    settings: GROK_SETTINGS_ENDPOINT,
    token: grok_token::TOKEN_ENDPOINT,
    web: grok_web::ENDPOINT,
};

struct GrokEndpoints<'a> {
    billing: &'a str,
    credits: &'a str,
    settings: &'a str,
    token: &'a str,
    web: &'a str,
}

/// Where the CLI keeps its login, unless an API key is configured instead.
fn grok_auth_path(ctx: &CollectorContext) -> Option<PathBuf> {
    if let Some(home) = ctx.env_var("GROK_HOME") {
        Some(PathBuf::from(home).join("auth.json"))
    } else if ctx.isolated_home {
        None
    } else {
        Some(ctx.home_dir()?.join(".grok").join("auth.json"))
    }
}

/// The token to send, and the CLI's login file when it came from there.
fn resolve_grok_bearer(
    ctx: &CollectorContext,
    token_endpoint: &str,
) -> Option<(String, Option<PathBuf>)> {
    for var in ["GROK_API_KEY", "XAI_API_KEY"] {
        if let Some(val) = ctx.env_var(var) {
            return Some((val, None));
        }
    }
    let path = grok_auth_path(ctx)?;
    if let Some(token) = grok_token::current(&ctx.http, token_endpoint, &path, ctx.now_ms, None) {
        return Some((token, Some(path)));
    }
    let (wsl, script) = grok_distro_login(ctx)?;
    let token = wsl
        .outputs(&script)
        .find_map(|auth| grok_token::access_token(&auth))?;
    Some((token, None))
}

/// How to read the same account's login where a distribution keeps it.
fn grok_distro_login(ctx: &CollectorContext) -> Option<(&WslSignIns, String)> {
    let read = |folder: &str| format!(r#"cat "$HOME/{folder}/auth.json" 2>/dev/null"#);
    if !ctx.isolated_home {
        return Some((ctx.wsl()?, read(".grok")));
    }
    // A profile keeps the same folder under the distribution's home.
    let home = ctx.env_var("GROK_HOME")?.replace('\\', "/");
    let (_, kept) = home.rsplit_once("/.poracode/grok-profiles/")?;
    Some((
        ctx.wsl.as_deref()?,
        read(&format!(".poracode/grok-profiles/{kept}")),
    ))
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

/// The cycle's length names it; a reset alone cannot tell a near month from a week.
fn grok_window_label(
    period_start: Option<u64>,
    resets_at: Option<u64>,
    now_ms: u64,
) -> &'static str {
    match (period_start, resets_at) {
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
    }
}

pub fn parse_grok_usage(billing: &Value, settings: Option<&Value>, now_ms: u64) -> Value {
    let cfg = &billing["config"];
    let limit = json_f64(&cfg["monthlyLimit"]["val"]).filter(|l| *l > 0.0);
    let used = json_f64(&cfg["used"]["val"]);
    let used_pct = json_f64(&cfg["creditUsagePercent"])
        .filter(|p| (0.0..=100.0).contains(p))
        .or(match (limit, used) {
            (Some(l), Some(u)) => Some((u / l) * 100.0),
            _ => None,
        })
        .unwrap_or(0.0);
    let period_start = to_epoch_ms(&cfg["currentPeriod"]["start"])
        .or_else(|| to_epoch_ms(&cfg["billingPeriodStart"]));
    let resets_at =
        to_epoch_ms(&cfg["currentPeriod"]["end"]).or_else(|| to_epoch_ms(&cfg["billingPeriodEnd"]));

    let label = grok_window_label(period_start, resets_at, now_ms);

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

/// An SDK API key reads the quota first, as its sessions use it.
pub fn collect_grok(ctx: &CollectorContext) -> Value {
    let cli = || collect_grok_from(ctx, &GROK_ENDPOINTS);
    match grok_sdk::api_key(ctx) {
        Some(key) => grok_sdk::collect(ctx, &key, &grok_sdk::ENDPOINTS, cli),
        None => cli(),
    }
}

/// The CLI login first: it alone names the plan and the credit amounts, and can
/// be renewed. The grok.com browser session covers whoever has no usable one.
fn collect_grok_from(ctx: &CollectorContext, endpoints: &GrokEndpoints<'_>) -> Value {
    let by_token = grok_token_quota(ctx, endpoints);
    if let Some(snapshot) = &by_token
        && snapshot["status"] == "ok"
    {
        return snapshot.clone();
    }
    let missing = || simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
    let Some(cookie) = ctx.secret("cookie") else {
        return by_token.unwrap_or_else(missing);
    };
    match grok_web::fetch(&ctx.http, endpoints.web, &cookie, ctx.now_ms) {
        Ok(quota) => {
            let label = grok_window_label(quota.period_start, quota.resets_at, ctx.now_ms);
            let mut window = json!({
                "id": "monthly", "label": label,
                "usedPercent": clamp_percent(quota.used_percent), "unit": "credits"
            });
            if let Some(reset) = quota.resets_at {
                window["resetsAt"] = json!(reset);
            }
            let mut snapshot = json!({
                "providerId": ctx.provider_id, "status": "ok",
                "windows": [window], "fetchedAt": ctx.now_ms
            });
            // The session names no plan; a token the proxy has not refused may.
            if !by_token.is_some_and(|snapshot| snapshot["status"] == "auth-missing")
                && let Some(settings) = grok_settings(ctx, endpoints)
                && let Some(plan) = settings["subscription_tier_display"].as_str()
                && !plan.trim().is_empty()
            {
                snapshot["plan"] = json!(plan.trim());
            }
            snapshot
        }
        // A verdict on the CLI login is the one the user can act on. A blip
        // keeps the stored session rather than reading as signed out.
        Err(failure) => match (by_token.filter(|s| s["status"] != "error"), failure) {
            (Some(verdict), _) => verdict,
            (None, grok_web::Failure::SignedOut) => missing(),
            (None, grok_web::Failure::Unavailable(detail)) => simple_snapshot(
                &ctx.provider_id,
                "error",
                ctx.now_ms,
                Some(&format!("grok.com session check failed ({detail})")),
                None,
            ),
        },
    }
}

fn grok_get(ctx: &CollectorContext, token: &str, url: &str) -> Result<HttpReply, String> {
    let auth = format!("Bearer {token}");
    let headers = [
        ("Authorization", auth.as_str()),
        ("Accept", "application/json"),
        ("x-xai-client", "xai-grok-cli"),
    ];
    http_request(&ctx.http, "GET", url, &headers, None)
}

fn grok_settings(ctx: &CollectorContext, endpoints: &GrokEndpoints<'_>) -> Option<Value> {
    let (token, _) = resolve_grok_bearer(ctx, endpoints.token)?;
    let reply = grok_get(ctx, &token, endpoints.settings).ok()?;
    (200..300)
        .contains(&reply.status)
        .then(|| serde_json::from_str(&reply.body).ok())
        .flatten()
}

/// `None` without a CLI token or API key.
fn grok_token_quota(ctx: &CollectorContext, endpoints: &GrokEndpoints<'_>) -> Option<Value> {
    let (mut token, auth_path) = resolve_grok_bearer(ctx, endpoints.token)?;
    let send = |token: &str, url: &str| grok_get(ctx, token, url);

    let mut first = send(&token, endpoints.credits);
    if first
        .as_ref()
        .is_ok_and(|reply| matches!(reply.status, 401 | 403))
        && let Some(path) = auth_path.as_deref()
        && let Some(renewed) =
            grok_token::current(&ctx.http, endpoints.token, path, ctx.now_ms, Some(&token))
    {
        token = renewed;
        first = send(&token, endpoints.credits);
    }
    let get = |url: &str| send(&token, url);
    let mut reply = match first {
        Ok(r) => r,
        Err(err) => {
            return Some(simple_snapshot(
                &ctx.provider_id,
                "error",
                ctx.now_ms,
                Some(&err),
                None,
            ));
        }
    };
    let mut parsed = serde_json::from_str::<Value>(&reply.body).ok();
    let needs_plain_fallback = (200..300).contains(&reply.status)
        && parsed
            .as_ref()
            .is_none_or(|b| !grok_billing_has_data(b, ctx.now_ms));
    if needs_plain_fallback && let Ok(plain_reply) = get(endpoints.billing) {
        reply = plain_reply;
        parsed = serde_json::from_str::<Value>(&reply.body).ok();
    }

    if reply.status == 401 || reply.status == 403 {
        return Some(simple_snapshot(
            &ctx.provider_id,
            "auth-missing",
            ctx.now_ms,
            Some(&format!("token rejected ({})", reply.status)),
            None,
        ));
    }
    if reply.status == 429 {
        return Some(simple_snapshot(
            &ctx.provider_id,
            "rate-limited",
            ctx.now_ms,
            None,
            parse_retry_after(&reply.headers, ctx.now_ms),
        ));
    }
    if !(200..300).contains(&reply.status) {
        return Some(simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some(&format!("HTTP {}", reply.status)),
            None,
        ));
    }
    let Some(billing_json) = parsed.filter(|b| grok_billing_has_data(b, ctx.now_ms)) else {
        return Some(simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some("missing billing data"),
            None,
        ));
    };

    let settings_json = get(endpoints.settings)
        .ok()
        .filter(|r| (200..300).contains(&r.status))
        .and_then(|r| serde_json::from_str::<Value>(&r.body).ok());
    Some(ctx.with_provider_id(parse_grok_usage(
        &billing_json,
        settings_json.as_ref(),
        ctx.now_ms,
    )))
}

// ── Kimi Code ──────────────────────────────────────────────────────────────

const KIMI_USAGES_ENDPOINT: &str = "https://api.kimi.com/coding/v1/usages";

// Resolve only the active managed CLI identity. Other credential files may
// belong to a different account, and CLI tokens must stay on official hosts.
fn kimi_cli_identity(home: &std::path::Path) -> Option<(String, String)> {
    let config = fs::read_to_string(home.join("config.toml"))
        .ok()?
        .parse::<toml_edit::DocumentMut>()
        .ok()?;
    let provider = config.get("providers")?.get("managed:kimi-code")?;
    let oauth = provider.get("oauth")?;
    if oauth.get("storage")?.as_str()? != "file" {
        return None;
    }
    let key = oauth.get("key")?.as_str()?;
    let name = key.strip_prefix("oauth/").unwrap_or(key);
    if name.is_empty()
        || !name.as_bytes()[0].is_ascii_alphanumeric()
        || !name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
    {
        return None;
    }
    let api = match provider.get("base_url") {
        Some(value) => Some(value.as_str()?),
        None => None,
    };
    let auth = match oauth.get("oauth_host") {
        Some(value) => Some(value.as_str()?),
        None => None,
    };
    let api_region = match api {
        None => None,
        Some(
            "https://api.kimi.ai/coding/v1"
            | "https://api.kimi.ai/coding/v1/"
            | "https://api.kimi.ai/coding"
            | "https://api.kimi.ai/coding/",
        ) => Some("ai"),
        Some(
            "https://api.kimi.com/coding/v1"
            | "https://api.kimi.com/coding/v1/"
            | "https://api.kimi.com/coding"
            | "https://api.kimi.com/coding/",
        ) => Some("com"),
        _ => return None,
    };
    let auth_region = match auth {
        None => None,
        Some("https://auth.kimi.ai" | "https://auth.kimi.ai/") => Some("ai"),
        Some("https://auth.kimi.com" | "https://auth.kimi.com/") => Some("com"),
        _ => return None,
    };
    if api_region.is_some() && auth_region.is_some() && api_region != auth_region {
        return None;
    }
    let region = api_region.or(auth_region).unwrap_or_else(|| {
        if fs::read_to_string(home.join("region")).is_ok_and(|r| r.trim() == "global") {
            "ai"
        } else {
            "com"
        }
    });
    Some((
        name.to_owned(),
        format!("https://api.kimi.{region}/coding/v1"),
    ))
}

struct KimiLogin {
    home: PathBuf,
    name: String,
    base: String,
}

/// The CLI's configured OAuth login, unless a key or endpoint override replaces it.
fn kimi_cli_login(ctx: &CollectorContext) -> Option<KimiLogin> {
    if ctx.isolated_home
        || ctx.env_var("KIMI_CODE_BASE_URL").is_some()
        || ctx.env_var("KIMI_CODE_OAUTH_HOST").is_some()
        || ctx.env_var("KIMI_OAUTH_HOST").is_some()
    {
        return None;
    }
    let home = ctx.home_dir()?.join(".kimi-code");
    let (name, base) = kimi_cli_identity(&home)?;
    Some(KimiLogin { home, name, base })
}

/// A working token for the CLI's login. `rejected` forces a renewal.
fn kimi_cli_token(
    ctx: &CollectorContext,
    login: &KimiLogin,
    oauth_host: Option<&str>,
    rejected: Option<&str>,
) -> Result<Option<String>, String> {
    let path = login
        .home
        .join("credentials")
        .join(format!("{}.json", login.name));
    let stored = token_file::read(&path);
    let Some((_, saved)) = stored else {
        return Ok(None);
    };
    if let Some(token) = kimi_token::fresh(&saved, ctx.now_ms)
        && rejected != Some(token.as_str())
    {
        return Ok(Some(token));
    }
    // The identity check admits only Kimi's own hosts.
    let own_host = login
        .base
        .trim_end_matches("/coding/v1")
        .replacen("://api.", "://auth.", 1);
    kimi_token::renew(
        &kimi_token::Renewal {
            http: &ctx.http,
            oauth_host: oauth_host.unwrap_or(&own_host),
            home: &login.home,
            name: &login.name,
            now_ms: ctx.now_ms,
        },
        rejected,
    )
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

    // Current Kimi Code responses can contain ratio pools instead of the
    // legacy singular usage object. Prefer the detailed 5h counter when present.
    for (key, id, label) in [
        ("limit_5h", "session-5h", "Session (5h)"),
        ("limit_7d", "weekly", "Weekly"),
        ("limit_month_total", "monthly", "Monthly"),
        ("limit_month_code", "monthly-code", "Monthly (Code)"),
    ] {
        if windows.iter().any(|w| w["id"] == id) {
            continue;
        }
        let pool = &body["usages"][key];
        let Some(ratio) = json_f64(&pool["used_ratio"])
            .or_else(|| json_f64(&pool["usedRatio"]))
            .filter(|r| r.is_finite() && (0.0..=1.0).contains(r))
        else {
            continue;
        };
        let mut window = json!({"id": id, "label": label, "usedPercent": ratio * 100.0});
        if let Some(reset) =
            to_epoch_ms(&pool["reset_time"]).or_else(|| to_epoch_ms(&pool["resetTime"]))
        {
            window["resetsAt"] = json!(reset);
        }
        windows.push(window);
    }
    let plan = format_kimi_plan(body["user"]["membership"]["level"].as_str());
    if windows.is_empty() && plan.is_none() {
        return simple_snapshot(
            "kimi",
            "error",
            now_ms,
            Some("Kimi returned no quota information."),
            None,
        );
    }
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

/// Test servers stand in for Kimi's hosts.
#[derive(Default)]
struct KimiEndpoints<'a> {
    usages: Option<&'a str>,
    oauth_host: Option<&'a str>,
}

pub fn collect_kimi(ctx: &CollectorContext) -> Value {
    collect_kimi_from(ctx, &KimiEndpoints::default())
}

fn collect_kimi_from(ctx: &CollectorContext, endpoints: &KimiEndpoints<'_>) -> Value {
    let auth_missing = || simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
    let failed =
        |error: &str| simple_snapshot(&ctx.provider_id, "error", ctx.now_ms, Some(error), None);
    let api_key = ctx.secret("apiKey").map(|key| (key, None)).or_else(|| {
        let key = ["KIMI_CODE_API_KEY", "KIMI_API_KEY"]
            .iter()
            .find_map(|var| ctx.env_var(var))?;
        Some((key, ctx.env_var("KIMI_CODE_BASE_URL")))
    });
    let (mut token, base_url, login) = match api_key {
        Some((key, base)) => (key, base, None),
        None => {
            let Some(login) = kimi_cli_login(ctx) else {
                return auth_missing();
            };
            match kimi_cli_token(ctx, &login, endpoints.oauth_host, None) {
                Ok(Some(token)) => (token, Some(login.base.clone()), Some(login)),
                Ok(None) => return auth_missing(),
                Err(error) => return failed(&error),
            }
        }
    };
    let endpoint = endpoints.usages.map_or_else(
        || match base_url {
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
        },
        str::to_owned,
    );
    let device_id = login
        .as_ref()
        .and_then(|login| fs::read_to_string(login.home.join("device_id")).ok())
        .map(|id| id.trim().to_owned())
        .filter(|id| !id.is_empty());
    let request = |token: &str| {
        let auth = format!("Bearer {token}");
        let mut headers = vec![
            ("Authorization", auth.as_str()),
            ("Accept", "application/json"),
        ];
        if login.is_some() {
            headers.push(("X-Msh-Platform", "kimi_code_cli"));
            if let Some(id) = device_id.as_deref() {
                headers.push(("X-Msh-Device-Id", id));
            }
        }
        http_request(&ctx.http, "GET", &endpoint, &headers, None)
    };
    let mut reply = request(&token);
    if reply
        .as_ref()
        .is_ok_and(|reply| matches!(reply.status, 401 | 403))
        && let Some(login) = &login
    {
        match kimi_cli_token(ctx, login, endpoints.oauth_host, Some(&token)) {
            Ok(Some(renewed)) => {
                token = renewed;
                reply = request(&token);
            }
            Ok(None) => {}
            Err(error) => return failed(&error),
        }
    }
    let reply = match reply {
        Ok(r) => r,
        Err(err) => return failed(&err),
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

fn resolve_zai_key(ctx: &CollectorContext, endpoint: &str) -> Option<String> {
    if let Some(key) = ctx.secret("apiKey").or_else(|| ctx.env_var("Z_AI_API_KEY")) {
        return Some(key);
    }
    // A local OpenCode credential belongs only to its original service.
    if endpoint != ZAI_GLOBAL_ENDPOINT
        || ctx.isolated_home
        || ctx.provider_id != "zai"
        || ctx.env_var("OPENCODE_DB").is_some()
    {
        return None;
    }
    let root = match ctx.env_var("XDG_DATA_HOME") {
        Some(dir) => PathBuf::from(dir),
        None => ctx.home_dir()?.join(".local/share"),
    };
    if !root.is_absolute() {
        return None;
    }
    read_opencode_zai_key(&root.join("opencode"))
}

fn read_opencode_zai_key(dir: &std::path::Path) -> Option<String> {
    let legacy = || {
        let data: Value = serde_json::from_slice(&fs::read(dir.join("auth.json")).ok()?).ok()?;
        let entry = &data["zai-coding-plan"];
        if entry["type"] != "api" && entry["type"] != "key" {
            return None;
        }
        entry["key"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };
    let path = dir.join("opencode.db");
    if !path.try_exists().ok()? {
        return legacy();
    }
    let db = rusqlite::Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .ok()?;
    let has_table: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='credential')",
            [],
            |r| r.get(0),
        )
        .ok()?;
    if !has_table {
        return legacy();
    }
    // An empty native store, an inactive account or an ambiguous choice must
    // not resurrect an old key. Confirm NULL migration rows in both stores.
    let mut stmt = db
        .prepare(
            "SELECT active, value FROM credential
        WHERE integration_id='zai-coding-plan' AND (active=1 OR active IS NULL)
        ORDER BY active DESC LIMIT 2",
        )
        .ok()?;
    let mut rows = stmt.query([]).ok()?;
    let row = rows.next().ok()??;
    let active: Option<bool> = row.get(0).ok()?;
    let val: Value = serde_json::from_str(&row.get::<_, String>(1).ok()?).ok()?;
    if val["type"] != "key" {
        return None;
    }
    let key = val["key"].as_str()?.trim();
    if key.is_empty()
        || rows
            .next()
            .ok()?
            .is_some_and(|r| r.get::<_, Option<bool>>(0).ok() == Some(active))
    {
        return None;
    }
    if active.is_none() && legacy()? != key {
        return None;
    }
    Some(key.to_owned())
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

/// The quota endpoint of another region's host, such as BigModel CN.
fn zai_host_endpoint(raw: &str) -> Option<String> {
    let raw = raw.trim().trim_matches(['"', '\'']).trim();
    let raw = if raw.contains("://") {
        raw.to_owned()
    } else {
        format!("https://{raw}")
    };
    let mut url = url::Url::parse(&super::qwen::quota_override(&raw)?).ok()?;
    if url.path() == "/" {
        url.set_path("/api/monitor/usage/quota/limit");
    }
    Some(url.to_string())
}

pub fn collect_zai(ctx: &CollectorContext) -> Value {
    let endpoint = ctx
        .env_var("Z_AI_QUOTA_URL")
        .or_else(|| zai_host_endpoint(&ctx.env_var("Z_AI_API_HOST")?))
        .unwrap_or_else(|| ZAI_GLOBAL_ENDPOINT.to_owned());
    let Some(api_key) = resolve_zai_key(ctx, &endpoint) else {
        return simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
    };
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
    let used_pct = pct_direct.or(match (used, limit) {
        (Some(u), Some(l)) if l > 0.0 => Some((u / l) * 100.0),
        _ => None,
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

/// Where a token taken from the environment is read, when the environment also
/// names another host. The browser session stays on qoder.com.
fn qoder_token_endpoint(ctx: &CollectorContext) -> Option<String> {
    let raw = ctx
        .env_var("QODER_ENDPOINT")
        .or_else(|| ctx.env_var("QODER_BASE_URL"))?;
    let raw = raw.trim_matches(['"', '\'']);
    let raw = if raw.contains("://") {
        raw.to_owned()
    } else {
        format!("https://{raw}")
    };
    let mut url = url::Url::parse(&super::qwen::quota_override(&raw)?).ok()?;
    let path = url.path().trim_end_matches('/').to_owned();
    let rest = if path.ends_with("/usages/big_model_credits") {
        ""
    } else if path.ends_with("/api/v2/me") {
        "/usages/big_model_credits"
    } else if path.ends_with("/api/v2") {
        "/me/usages/big_model_credits"
    } else {
        "/api/v2/me/usages/big_model_credits"
    };
    url.set_path(&format!("{path}{rest}"));
    Some(url.to_string())
}

pub fn collect_qoder(ctx: &CollectorContext) -> Value {
    let cookie = ctx.secret("cookie");
    let saved = ctx.secret("apiKey");
    let inherited = ctx
        .env_var("QODER_PERSONAL_ACCESS_TOKEN")
        .or_else(|| ctx.env_var("QODER_API_KEY"));
    let token_endpoint = (saved.is_none() && inherited.is_some())
        .then(|| qoder_token_endpoint(ctx))
        .flatten()
        .unwrap_or_else(|| QODER_USAGES_ENDPOINT.to_owned());
    let bearer = saved.or(inherited);
    if cookie.is_none() && bearer.is_none() {
        return simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
    }

    let try_req = |header_name: &str, header_val: &str| -> Result<HttpReply, String> {
        let endpoint = if header_name == "Cookie" {
            QODER_USAGES_ENDPOINT
        } else {
            &token_endpoint
        };
        http_request(
            &ctx.http,
            "GET",
            endpoint,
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

const FACTORY_ENDPOINTS: FactoryEndpoints<'_> = FactoryEndpoints {
    billing_limits: "https://api.factory.ai/api/billing/limits",
    auth_me: "https://app.factory.ai/api/app/auth/me",
    sign_in: "https://api.workos.com/user_management/authenticate",
};

struct FactoryEndpoints<'a> {
    billing_limits: &'a str,
    auth_me: &'a str,
    sign_in: &'a str,
}

pub fn collect_factory(ctx: &CollectorContext) -> Value {
    collect_factory_from(ctx, &FACTORY_ENDPOINTS)
}

fn collect_factory_from(ctx: &CollectorContext, endpoints: &FactoryEndpoints<'_>) -> Value {
    let auth_missing = || simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
    let fetch = |token: &str| fetch_factory_usage(ctx, endpoints, token);
    if let Some(key) = ctx
        .secret("apiKey")
        .or_else(|| ctx.env_var("FACTORY_API_KEY"))
    {
        return fetch(&key).unwrap_or_else(|rejected| rejected);
    }
    // The names the in-app browser sign-in stores its tokens under.
    let stored = |key| {
        ctx.secret(key)
            .and_then(|raw| super::factory_credentials::unwrap_token(&raw))
    };
    let Some(refresh_token) = stored("refresh-token") else {
        // A configured sign-in that fails must never switch to the CLI account.
        return super::factory_credentials::read_factory_cli_token(ctx)
            .map_or_else(auth_missing, |token| {
                fetch(&token).unwrap_or_else(|rejected| rejected)
            });
    };
    // Each refresh rotates the refresh token, so use the access token while it lasts.
    if let Some(access) = stored("access-token")
        && super::factory_credentials::likely_valid(&access, ctx.now_ms)
        && let Ok(snapshot) = fetch(&access)
    {
        return snapshot;
    }
    match super::factory_credentials::refresh(&ctx.http, endpoints.sign_in, &refresh_token) {
        Ok(tokens) => {
            ctx.set_secret("access-token", &tokens.access);
            if let Some(rotated) = &tokens.refresh {
                ctx.set_secret("refresh-token", rotated);
            }
            fetch(&tokens.access).unwrap_or_else(|rejected| rejected)
        }
        Err(super::factory_credentials::RefreshError::Invalid) => auth_missing(),
        Err(super::factory_credentials::RefreshError::Transient) => simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some("WorkOS token refresh failed"),
            None,
        ),
    }
}

/// `Err` is the snapshot for a token Factory rejected.
fn fetch_factory_usage(
    ctx: &CollectorContext,
    endpoints: &FactoryEndpoints<'_>,
    token: &str,
) -> Result<Value, Value> {
    let auth = format!("Bearer {token}");
    let reply = match http_request(
        &ctx.http,
        "GET",
        endpoints.billing_limits,
        &[("Authorization", &auth), ("Accept", "application/json")],
        None,
    ) {
        Ok(r) => r,
        Err(err) => {
            return Ok(simple_snapshot(
                &ctx.provider_id,
                "error",
                ctx.now_ms,
                Some(&err),
                None,
            ));
        }
    };
    if reply.status == 401 || reply.status == 403 {
        return Err(simple_snapshot(
            &ctx.provider_id,
            "auth-missing",
            ctx.now_ms,
            Some(&format!("token rejected ({})", reply.status)),
            None,
        ));
    }
    if reply.status == 429 {
        return Ok(simple_snapshot(
            &ctx.provider_id,
            "rate-limited",
            ctx.now_ms,
            None,
            parse_retry_after(&reply.headers, ctx.now_ms),
        ));
    }
    if !(200..300).contains(&reply.status) {
        return Ok(simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some(&format!("HTTP {}", reply.status)),
            None,
        ));
    }
    let Ok(parsed) = serde_json::from_str::<Value>(&reply.body) else {
        return Ok(simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some("invalid JSON response"),
            None,
        ));
    };

    let mut windows = Vec::new();
    for (pool, id, label, key) in [
        ("standard", "session-5h", "Session (5h)", "fiveHour"),
        ("standard", "weekly", "Weekly", "weekly"),
        ("standard", "monthly", "Monthly", "monthly"),
        ("core", "factory:core:session-5h", "Core (5h)", "fiveHour"),
        ("core", "factory:core:weekly", "Core Weekly", "weekly"),
        ("core", "factory:core:monthly", "Core Monthly", "monthly"),
    ] {
        let raw = &parsed["limits"][pool][key];
        if !raw.is_object()
            || (pool == "core"
                && raw["windowEnd"].is_null()
                && raw["secondsRemaining"].is_null()
                && json_f64(&raw["usedPercent"]).unwrap_or_default() <= 0.0)
        {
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
        endpoints.auth_me,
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
    Ok(Value::Object(snap))
}

// ── Qwen (Alibaba Coding Plan) ─────────────────────────────────────────────

// Qwen Code can route one model to DeepSeek and another to Alibaba.
// The selected model's binding, not its name, determines the billing account.
fn qwen_deepseek_key(settings: &Value) -> Option<&str> {
    if settings["security"]["auth"]["selectedType"] != "openai" {
        return None;
    }
    let selected = settings["model"]["name"].as_str()?;
    let mut entries = settings["modelProviders"]["openai"]
        .as_array()?
        .iter()
        .filter(|entry| entry["id"] == selected);
    let entry = entries.next()?;
    if entries.next().is_some()
        || entry["envKey"] != "DEEPSEEK_API_KEY"
        || !matches!(
            entry["baseUrl"].as_str()?.trim_end_matches('/'),
            "https://api.deepseek.com" | "https://api.deepseek.com/v1"
        )
    {
        return None;
    }
    settings["env"]["DEEPSEEK_API_KEY"]
        .as_str()
        .map(str::trim)
        .filter(|key| !key.is_empty())
}

fn qwen_deepseek_balance(ctx: &CollectorContext) -> Option<Value> {
    if ctx.isolated_home
        || ctx.provider_id != "qwen"
        || ["QWEN_HOME", "QWEN_CODE_HOME", "OPENAI_BASE_URL"]
            .iter()
            .any(|k| ctx.env_var(k).is_some())
    {
        return None;
    }
    let path = ctx.home_dir()?.join(".qwen/settings.json");
    if !fs::symlink_metadata(&path).ok()?.is_file() {
        return None;
    }
    let settings: Value = serde_json::from_slice(&fs::read(&path).ok()?).ok()?;
    let key = qwen_deepseek_key(&settings)?;
    if ctx
        .env_var("DEEPSEEK_API_KEY")
        .is_some_and(|env| env != key)
    {
        return None;
    }
    let auth = format!("Bearer {key}");
    let reply = http_request(
        &ctx.http,
        "GET",
        "https://api.deepseek.com/user/balance",
        &[("Authorization", &auth), ("Accept", "application/json")],
        None,
    );
    let current: Value = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    if qwen_deepseek_key(&current) != Some(key) {
        return None;
    }
    let error = |status: &str| simple_snapshot("qwen", status, ctx.now_ms, None, None);
    let Ok(reply) = reply else {
        return Some(error("error"));
    };
    match reply.status {
        401 | 403 => Some(error("auth-missing")),
        429 => Some(error("rate-limited")),
        200 => {
            let body: Value = serde_json::from_str(&reply.body).unwrap_or_default();
            let balance =
                body["balance_infos"]
                    .as_array()
                    .and_then(|entries| match entries.as_slice() {
                        [one] if matches!(one["currency"].as_str(), Some("USD" | "CNY")) => {
                            json_f64(&one["total_balance"])
                                .filter(|n| n.is_finite())
                                .map(|n| json!({"currency":one["currency"],"balance":n}))
                        }
                        _ => None,
                    });
            Some(match balance {
                Some(credits) => {
                    json!({"providerId":"qwen","status":"ok","windows":[],"plan":"DeepSeek","credits":credits,"fetchedAt":ctx.now_ms})
                }
                None => error("error"),
            })
        }
        _ => Some(error("error")),
    }
}

pub fn collect_qwen(ctx: &CollectorContext) -> Value {
    super::qwen::collect(ctx, &super::qwen::official_regions(), || {
        qwen_deepseek_balance(ctx)
    })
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
    let mut dirs = Vec::new();
    if let Some(root) = ctx.env_var("XDG_DATA_HOME") {
        dirs.push(PathBuf::from(root).join("opencode"));
    }
    dirs.push(home.join(".local/share/opencode"));
    if cfg!(target_os = "macos") {
        dirs.push(home.join("Library/Application Support/opencode"));
    }
    if cfg!(windows) {
        for key in ["APPDATA", "LOCALAPPDATA"] {
            if let Some(root) = ctx.env_var(key) {
                dirs.push(PathBuf::from(root).join("opencode"));
            }
        }
    }
    let database = ctx
        .env_var("OPENCODE_DB")
        .unwrap_or_else(|| "opencode.db".to_owned());
    for dir in &dirs {
        let path = dir.join(&database);
        if path.exists() {
            // A native credential table is authoritative even when empty.
            // Never resurrect a removed account from legacy auth.json.
            if let Some(key) = read_opencode_native_key(&path) {
                return key;
            }
        }
    }
    for dir in dirs {
        let Some(val) = fs::read_to_string(dir.join("auth.json"))
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        else {
            continue;
        };
        for id in ["opencode-go", "opencode"] {
            if let Some(key) = val[id]["key"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return Some(key.to_owned());
            }
        }
    }
    None
}

// Outer None means the database predates the native credential table.
// An unreadable database fails closed and cannot fall back to stale JSON.
fn read_opencode_native_key(path: &std::path::Path) -> Option<Option<String>> {
    let flags =
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW;
    let db = match rusqlite::Connection::open_with_flags(path, flags) {
        Ok(db) => db,
        Err(_) => return Some(None),
    };
    let present: Result<bool, _> = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='credential')",
        [],
        |row| row.get(0),
    );
    match present {
        Ok(false) => return None,
        Err(_) => return Some(None),
        Ok(true) => {}
    }
    let key = db
        .query_row(
            "SELECT json_extract(value, '$.key') FROM credential
         WHERE integration_id IN ('opencode-go','opencode') AND active=1
           AND json_valid(value) AND json_extract(value, '$.type')='key'
           AND length(trim(json_extract(value, '$.key'))) > 0
         ORDER BY CASE integration_id WHEN 'opencode-go' THEN 0 ELSE 1 END LIMIT 1",
            [],
            |row| row.get::<_, String>(0),
        )
        .ok()
        .map(|key| key.trim().to_owned());
    Some(key)
}

fn parse_opencode_go_windows(parsed: &Value) -> Option<Vec<Value>> {
    let native = parsed.get("usage").filter(|value| value.is_object());
    let mut windows = Vec::new();
    let mut has_rolling = false;
    let mut has_weekly = false;
    for (id, label, native_key, legacy_key) in [
        ("session-5h", "Rolling", "rolling", "rolling5h"),
        ("weekly", "Weekly", "weekly", "weekly"),
        ("monthly", "Monthly", "monthly", "monthly"),
    ] {
        let block = if let Some(usage) = native {
            usage.get(native_key)
        } else {
            parsed
                .get("windows")
                .and_then(|windows| windows.get(legacy_key))
                .or_else(|| parsed.get(legacy_key))
        };
        let Some(block) = block else { continue };
        let percent = if native.is_some() {
            block["percent"].as_f64().filter(|value| value.is_finite())
        } else {
            json_f64(&block["usedPercent"]).or_else(|| json_f64(&block["percent"]))
        };
        let Some(percent) = percent else { continue };
        has_rolling |= id == "session-5h";
        has_weekly |= id == "weekly";
        let label = if native.is_none() && id == "session-5h" {
            "Rolling (5h)"
        } else {
            label
        };
        let mut window = json!({
            "id": id, "label": label, "usedPercent": clamp_percent(percent), "unit": "percent"
        });
        if let Some(reset) = to_epoch_ms(&block["resetsAt"]) {
            window["resetsAt"] = json!(reset);
        }
        windows.push(window);
    }
    (has_rolling && has_weekly).then_some(windows)
}

pub fn collect_opencode(ctx: &CollectorContext) -> Value {
    collect_opencode_from(ctx, opencode_web::BASE_URL)
}

/// Go windows from the API key, else from the browser session, which alone
/// knows the Zen balance.
fn collect_opencode_from(ctx: &CollectorContext, web: &str) -> Value {
    let by_key = opencode_go_quota(ctx);
    let session = ctx
        .secret("cookie")
        .and_then(|cookie| opencode_web::session(&ctx.http, web, &cookie, ctx.now_ms));
    let balance = session.as_ref().and_then(|session| session.balance);
    let from_session = |plan: &str, windows: &[Value]| {
        json!({
            "providerId": ctx.provider_id, "status": "ok", "plan": plan,
            "windows": windows, "fetchedAt": ctx.now_ms
        })
    };
    let mut snapshot = match (by_key, session) {
        (Some(by_key), _) if by_key["status"] == "ok" => by_key,
        (_, Some(session)) if !session.go_windows.is_empty() => {
            from_session("OpenCode Go", &session.go_windows)
        }
        // A key without server windows surfaces its failure, so the last
        // successful reading is retained.
        (Some(by_key), _) => by_key,
        (None, Some(_)) => from_session("Zen", &[]),
        (None, None) => simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None),
    };
    if let Some(balance) = balance {
        snapshot["credits"] =
            json!({"balance": balance, "currency": "USD", "label": "Zen balance"});
    }
    snapshot
}

/// `None` without a Go API key.
fn opencode_go_quota(ctx: &CollectorContext) -> Option<Value> {
    let api_key = resolve_opencode_go_key(ctx)?;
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
            return Some(simple_snapshot(
                &ctx.provider_id,
                "error",
                ctx.now_ms,
                Some(&err),
                None,
            ));
        }
    };
    if reply.status == 401 || reply.status == 403 {
        return Some(simple_snapshot(
            &ctx.provider_id,
            "auth-missing",
            ctx.now_ms,
            Some(&format!("OpenCode Go key rejected ({})", reply.status)),
            None,
        ));
    }
    if reply.status == 429 {
        return Some(simple_snapshot(
            &ctx.provider_id,
            "rate-limited",
            ctx.now_ms,
            None,
            parse_retry_after(&reply.headers, ctx.now_ms),
        ));
    }
    if !(200..300).contains(&reply.status) {
        return Some(simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some(&format!("HTTP {}", reply.status)),
            None,
        ));
    }
    let Ok(parsed) = serde_json::from_str::<Value>(&reply.body) else {
        return Some(simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some("invalid JSON response"),
            None,
        ));
    };
    let Some(windows) = parse_opencode_go_windows(&parsed) else {
        return Some(simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some("OpenCode Go usage response missing core windows"),
            None,
        ));
    };
    let mut snap = Map::new();
    snap.insert("providerId".into(), json!(ctx.provider_id));
    snap.insert("status".into(), json!("ok"));
    snap.insert("windows".into(), Value::Array(windows));
    snap.insert("fetchedAt".into(), json!(ctx.now_ms));
    snap.insert("plan".into(), json!("OpenCode Go"));
    Some(Value::Object(snap))
}

// ── Antigravity quota reports ──────────────────────────────────────────────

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
            if bucket["disabled"] == true {
                continue;
            }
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
            // Epoch zero stands for an untouched bucket.
            if let Some(reset) = to_epoch_ms(&bucket["resetTime"])
                .or_else(|| to_epoch_ms(&bucket["reset_time"]))
                .filter(|reset| *reset > 0)
            {
                w.insert("resetsAt".into(), json!(reset));
            }
            windows.push(Value::Object(w));
        }
    }
    sort_antigravity_windows(&mut windows);
    (!windows.is_empty()).then(|| {
        json!({
            "providerId": "antigravity",
            "status": "ok",
            "windows": windows,
            "fetchedAt": now_ms,
        })
    })
}

/// The CLI lists weekly limits first. Clients show windows in snapshot order,
/// so keep the reported group order and put the shortest cadence first in each.
fn sort_antigravity_windows(windows: &mut [Value]) {
    fn split_id(window: &Value) -> (&str, &str) {
        let id = window["id"].as_str().unwrap_or("");
        id.rsplit_once(':').unwrap_or((id, ""))
    }
    let mut groups: Vec<String> = Vec::new();
    for window in windows.iter() {
        let group = split_id(window).0;
        if !groups.iter().any(|known| known == group) {
            groups.push(group.to_owned());
        }
    }
    windows.sort_by_key(|window| {
        let (group, cadence) = split_id(window);
        (
            groups.iter().position(|known| known == group),
            antigravity_cadence_seconds(cadence).unwrap_or(u64::MAX),
        )
    });
}

fn antigravity_cadence_seconds(cadence: &str) -> Option<u64> {
    const HOUR: u64 = 3600;
    const DAY: u64 = 24 * HOUR;
    let (digits, unit) = match cadence {
        "session-5h" => return Some(5 * HOUR),
        "daily" => return Some(DAY),
        "weekly" => return Some(7 * DAY),
        "monthly" => return Some(30 * DAY),
        other => [('s', 1), ('m', 60), ('h', HOUR), ('d', DAY), ('w', 7 * DAY)]
            .into_iter()
            .find_map(|(suffix, unit)| Some((other.strip_suffix(suffix)?, unit)))?,
    };
    Some(digits.parse::<u64>().ok()?.saturating_mul(unit))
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

// The native usage command emits a SUCCESS envelope containing tab-separated
// quota rows. Accept only known limit labels and bounded numeric percentages.
fn parse_antigravity_usage_report(body: &Value, now: u64) -> Option<Value> {
    if body["status"].as_str()? != "SUCCESS" {
        return None;
    }
    let mut windows = Vec::new();
    for line in body["response"].as_str()?.lines() {
        let fields: Vec<_> = line.split('\t').collect();
        if fields.len() != 4 {
            continue;
        }
        let group = match fields[0] {
            "Gemini Models" => ("gemini", "Gemini"),
            "Claude and GPT models" => ("claude", "Claude and GPT"),
            _ => continue,
        };
        let cadence = match fields[1] {
            "Weekly Limit Remaining" => ("weekly", "Weekly"),
            "Five Hour Limit Remaining" => ("session-5h", "5h"),
            _ => continue,
        };
        let Some(percent) = fields[2]
            .strip_suffix('%')
            .and_then(|s| s.parse::<f64>().ok())
            .filter(|n| n.is_finite() && (0.0..=100.0).contains(n))
        else {
            continue;
        };
        let id = format!("antigravity:{}:{}", group.0, cadence.0);
        if windows.iter().any(|w: &Value| w["id"] == id) {
            continue;
        }
        let mut window = json!({"id": id, "label": format!("{} · {}", group.1, cadence.1),
            "usedPercent": 100.0 - percent});
        if let Some(reset) = to_epoch_ms(&json!(fields[3])).filter(|n| *n > 0) {
            window["resetsAt"] = json!(reset);
        }
        windows.push(window);
    }
    sort_antigravity_windows(&mut windows);
    (!windows.is_empty()).then(|| {
        json!({"providerId": "antigravity", "status": "ok",
        "windows": windows, "fetchedAt": now})
    })
}

pub fn collect_antigravity(ctx: &CollectorContext) -> Value {
    if ctx.isolated_home || ctx.provider_id != "antigravity" {
        return simple_snapshot(&ctx.provider_id, "unsupported", ctx.now_ms, None, None);
    }
    let native = collect_native_antigravity(ctx);
    if native["status"] == "ok" {
        return native;
    }
    // Signed in only inside a distribution: its own CLI reports the quota.
    antigravity_distro_report(ctx).unwrap_or(native)
}

fn antigravity_distro_report(ctx: &CollectorContext) -> Option<Value> {
    // The script arrives on stdin, so the CLI must not read it.
    const RUN: &str =
        "cd /tmp && AGY_CLI_DISABLE_AUTO_UPDATE=true BROWSER=/bin/true timeout 30 agy";
    let version =
        format!("command -v agy >/dev/null 2>&1 && {RUN} --version </dev/null 2>/dev/null");
    let login = format!("{RUN} login --status </dev/null >/dev/null 2>&1 && printf ok");
    let legacy_auth = r#"( [ -d "$HOME/.gemini/antigravity-cli" ] || [ -d "$HOME/.gemini/antigravity-acp" ] || [ -f "$HOME/.gemini/antigravity/auth.json" ] || [ -f "$HOME/.agy/auth.json" ] ) </dev/null && printf ok"#;
    let usage = format!("{RUN} -p /usage --output-format json </dev/null 2>/dev/null");
    ctx.wsl()?.shells().find_map(|run| {
        let ver = run(&version)?;
        if !reports_antigravity_usage(&ver) {
            return None;
        }
        let check = if antigravity_reports_login(&ver) {
            login.as_str()
        } else {
            legacy_auth
        };
        if run(check).as_deref().map(str::trim) != Some("ok") {
            return None;
        }
        run(&usage).and_then(|printed| parse_antigravity_print(&printed, ctx.now_ms))
    })
}

fn collect_native_antigravity(ctx: &CollectorContext) -> Value {
    let Some(bin) = ctx.resolve_cli("agy") else {
        return simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
    };
    collect_antigravity_cli(&bin, &ctx.provider_id, ctx.now_ms)
}

fn collect_antigravity_cli(bin: &std::path::Path, provider_id: &str, now_ms: u64) -> Value {
    let unavailable = || {
        simple_snapshot(
            provider_id,
            "error",
            now_ms,
            Some("Antigravity quota report is unavailable."),
            None,
        )
    };
    let from_print = |report: PrintReport| match report {
        PrintReport::Quota(snapshot) => snapshot,
        PrintReport::SignedOut => simple_snapshot(provider_id, "auth-missing", now_ms, None, None),
        PrintReport::Unavailable => unavailable(),
    };
    if !cfg!(target_os = "macos") {
        return from_print(antigravity_print_report(bin, now_ms));
    }
    let Ok(dir) = tempfile::tempdir() else {
        return unavailable();
    };
    let run = |args: &[&str], seconds: u64| {
        let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
        let mut cmd = command_for_binary(bin, &args);
        quiet_antigravity_probe(&mut cmd, dir.path())?;
        run_command_with_timeout(cmd, Duration::from_secs(seconds)).ok()
    };
    if let Some(version_out) = run(&["--version"], 10).filter(|out| out.status.success()) {
        let version = format!(
            "{}\n{}",
            String::from_utf8_lossy(&version_out.stdout),
            String::from_utf8_lossy(&version_out.stderr)
        );
        if antigravity_reports_login(&version) {
            match run(&["login", "--status"], 20).and_then(|out| out.status.code()) {
                Some(0) => {}
                Some(1) => return simple_snapshot(provider_id, "auth-missing", now_ms, None, None),
                _ => return unavailable(),
            }
        }
    }
    // Old versions may interpret unknown subcommands as user prompts.
    let help = command_for_binary(bin, &["--help".to_owned()]);
    if let Ok(help) = run_command_with_timeout(help, Duration::from_secs(4))
        && [help.stdout, help.stderr].iter().any(|data| {
            String::from_utf8_lossy(data).lines().any(|line| {
                line.split_whitespace().next() == Some("usage") && line.contains("quota")
            })
        })
        && let Some(out) = run(&["usage", "--json"], 30).filter(|out| out.status.success())
        && let Some(snapshot) = serde_json::from_slice::<Value>(&out.stdout)
            .ok()
            .and_then(|body| {
                parse_antigravity_usage_report(&body, now_ms)
                    .or_else(|| parse_antigravity_usage(&body, now_ms))
            })
    {
        return snapshot;
    }
    from_print(antigravity_print_report(bin, now_ms))
}

/// Keeps a quota read from opening a browser, updating the CLI or picking up a
/// project's configuration.
fn quiet_antigravity_probe(cmd: &mut std::process::Command, dir: &std::path::Path) -> Option<()> {
    cmd.env("BROWSER", "/usr/bin/false");
    // The CLI checks for the literal "true".
    cmd.env("AGY_CLI_DISABLE_AUTO_UPDATE", "true");
    cmd.current_dir(dir);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Some CLI versions invoke the platform browser helper directly.
        for name in ["open", "xdg-open"] {
            let stub = dir.join(name);
            fs::write(&stub, "#!/bin/sh\nexit 1\n").ok()?;
            fs::set_permissions(&stub, fs::Permissions::from_mode(0o700)).ok()?;
        }
        let mut paths = vec![dir.to_path_buf()];
        paths.extend(std::env::split_paths(
            &std::env::var_os("PATH").unwrap_or_default(),
        ));
        cmd.env("PATH", std::env::join_paths(paths).ok()?);
    }
    Some(())
}

#[derive(Debug, PartialEq)]
enum PrintReport {
    Quota(Value),
    SignedOut,
    Unavailable,
}

/// `agy -p /usage`, the report Windows and Linux have. Its version is checked
/// first, then the sign-in: a signed-out CLI answers a prompt by opening its
/// sign-in page, and on Windows nothing in the environment stops that.
fn antigravity_print_report(bin: &std::path::Path, now_ms: u64) -> PrintReport {
    let Ok(dir) = tempfile::tempdir() else {
        return PrintReport::Unavailable;
    };
    let run = |args: &[&str], seconds: u64| {
        let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
        let mut cmd = command_for_binary(bin, &args);
        quiet_antigravity_probe(&mut cmd, dir.path())?;
        run_command_with_timeout(cmd, Duration::from_secs(seconds)).ok()
    };
    let read = |args: &[&str], seconds: u64| {
        run(args, seconds)
            .filter(|out| out.status.success())
            .map(|out| String::from_utf8_lossy(&out.stdout).into_owned())
    };
    let Some(version) = run(&["--version"], 10)
        .filter(|out| out.status.success())
        .map(|out| {
            format!(
                "{}\n{}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            )
        })
        .filter(|v| reports_antigravity_usage(v))
    else {
        return PrintReport::Unavailable;
    };
    if antigravity_reports_login(&version) {
        match run(&["login", "--status"], 20).and_then(|out| out.status.code()) {
            Some(0) => {}
            Some(1) => return PrintReport::SignedOut,
            _ => return PrintReport::Unavailable,
        }
    } else if read(&["models"], 15).is_none_or(|printed| {
        // A signed-out CLI lists no models.
        parse_antigravity_model_variants_output(&printed, &[]).is_empty()
    }) {
        return PrintReport::Unavailable;
    }
    read(&["-p", "/usage", "--output-format", "json"], 30)
        .and_then(|printed| parse_antigravity_print(&printed, now_ms))
        .map_or(PrintReport::Unavailable, PrintReport::Quota)
}

fn antigravity_reports_login(version: &str) -> bool {
    extract_semver_like(version)
        .and_then(|version| parse_semver_triplet(&version))
        .is_some_and(|version| version >= LOGIN_STATUS_MIN_VERSION)
}

/// An older CLI sends `/usage` to the model as a prompt.
fn reports_antigravity_usage(version: &str) -> bool {
    extract_semver_like(version)
        .and_then(|version| parse_semver_triplet(&version))
        .is_some_and(|version| version >= (1, 1, 11))
}

fn parse_antigravity_print(printed: &str, now_ms: u64) -> Option<Value> {
    let body: Value = serde_json::from_str(printed.trim()).ok()?;
    if body["status"] != "SUCCESS" || !body["error"].as_str().is_none_or(str::is_empty) {
        return None;
    }
    if body["command"]["name"] == "usage"
        && let Some(snapshot) = parse_antigravity_usage(&body["command"]["data"], now_ms)
    {
        return Some(snapshot);
    }
    parse_antigravity_usage_report(&body, now_ms)
}

// ── Muse (`muse usage --json`) ─────────────────────────────────────────────

struct MuseCliQuota {
    snapshot: Value,
    /// Ids of windows backed by real server measurements (not synthesized 0%
    /// placeholders from `server_sent_no_usage` or an omitted window slot).
    real_window_ids: Vec<&'static str>,
    /// True when the CLI explicitly reported a signed-in non-subscription
    /// account (for example `api_key` or `no_allowance`).
    no_subscription: bool,
}

impl MuseCliQuota {
    fn plain(snapshot: Value) -> Self {
        Self {
            snapshot,
            real_window_ids: Vec::new(),
            no_subscription: false,
        }
    }

    fn needs_dashboard_quota(&self) -> bool {
        if self.no_subscription {
            return false;
        }
        let missing_plan = self.snapshot.get("plan").and_then(non_empty_str).is_none();
        self.snapshot["status"] != "ok" || missing_plan || self.real_window_ids.len() < 2
    }
}

pub fn collect_muse(ctx: &CollectorContext) -> Value {
    collect_muse_from(ctx, muse_dashboard::API_URL)
}

/// The CLI's quota, plus the linked team's spend and (when the CLI omitted
/// quota or plan, such as at 0% usage) dashboard subscription quota.
fn collect_muse_from(ctx: &CollectorContext, dashboard: &str) -> Value {
    let cli = muse_quota(ctx);
    collect_muse_with_cli(ctx, cli, dashboard)
}

fn collect_muse_with_cli(ctx: &CollectorContext, cli: MuseCliQuota, dashboard: &str) -> Value {
    let need_quota = cli.needs_dashboard_quota();
    let details = muse_dashboard::read(ctx, dashboard, need_quota);
    merge_muse_dashboard(cli, details)
}

fn merge_muse_dashboard(cli: MuseCliQuota, details: muse_dashboard::DashboardDetails) -> Value {
    let MuseCliQuota {
        mut snapshot,
        real_window_ids,
        no_subscription: _,
    } = cli;
    if let Some(cost) = details.cost {
        snapshot["cost"] = cost;
    }
    let cli_ok = snapshot["status"] == "ok";
    if snapshot.get("plan").and_then(non_empty_str).is_none()
        && let Some(plan) = details.plan.as_deref()
    {
        snapshot["plan"] = json!(plan);
    }
    if !details.windows.is_empty() {
        let cli_windows = snapshot["windows"]
            .take()
            .as_array()
            .cloned()
            .unwrap_or_default();
        snapshot["windows"] = Value::Array(merge_muse_window_lists(
            cli_windows,
            details.windows,
            &real_window_ids,
        ));
        if !cli_ok {
            snapshot["status"] = json!("ok");
            if let Some(obj) = snapshot.as_object_mut() {
                obj.remove("error");
            }
        }
    } else if !cli_ok {
        if let Some(until) = details.rate_limited_until {
            snapshot["status"] = json!("rate-limited");
            snapshot["rateLimitedUntil"] = json!(until);
            if let Some(obj) = snapshot.as_object_mut() {
                obj.remove("error");
            }
        } else if details.plan.is_some()
            && matches!(
                snapshot["status"].as_str(),
                Some("auth-missing" | "unsupported")
            )
        {
            snapshot["status"] = json!("ok");
        }
    }
    snapshot
}

fn merge_muse_window_lists(
    mut cli_windows: Vec<Value>,
    mut dashboard_windows: Vec<Value>,
    real_cli_ids: &[&'static str],
) -> Vec<Value> {
    let take_by_id = |list: &mut Vec<Value>, id: &str| {
        list.iter()
            .position(|w| w["id"].as_str() == Some(id))
            .map(|idx| list.remove(idx))
    };
    let mut out = Vec::new();
    for id in ["session-5h", "weekly"] {
        let from_cli = take_by_id(&mut cli_windows, id);
        let from_dash = take_by_id(&mut dashboard_windows, id);
        let chosen = if real_cli_ids.contains(&id) {
            from_cli.or(from_dash)
        } else {
            from_dash.or(from_cli)
        };
        if let Some(window) = chosen {
            out.push(window);
        }
    }
    out
}

fn muse_quota(ctx: &CollectorContext) -> MuseCliQuota {
    let native = collect_native_muse(ctx);
    if native.snapshot["status"] != "auth-missing" && native.snapshot["status"] != "unsupported" {
        return native;
    }
    // Signed in only inside a distribution: its own CLI reports the quota.
    ctx.wsl()
        .into_iter()
        .flat_map(|wsl| {
            wsl.outputs("cd /tmp && MUSE_NO_AUTO_UPDATE=1 muse usage --json 2>/dev/null")
        })
        .filter_map(|printed| serde_json::from_str::<Value>(&printed).ok())
        .map(|report| parse_muse_usage_report(&report, &ctx.provider_id, ctx.now_ms))
        .find(|cli| cli.snapshot["status"] != "auth-missing")
        .unwrap_or(native)
}

fn collect_native_muse(ctx: &CollectorContext) -> MuseCliQuota {
    match ctx.resolve_cli("muse") {
        Some(bin) => read_muse_cli_report(&bin, &ctx.provider_id, ctx.now_ms),
        None => MuseCliQuota::plain(simple_snapshot(
            &ctx.provider_id,
            "auth-missing",
            ctx.now_ms,
            None,
            None,
        )),
    }
}

/// What the CLI prints may name the account, so none of it reaches the
/// snapshot.
fn read_muse_cli_report(bin: &std::path::Path, provider_id: &str, now_ms: u64) -> MuseCliQuota {
    let plain =
        |status| MuseCliQuota::plain(simple_snapshot(provider_id, status, now_ms, None, None));
    let run = |args: &[&str], seconds| {
        let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
        let mut cmd = command_for_binary(bin, &args);
        cmd.env("MUSE_NO_AUTO_UPDATE", "1");
        run_command_with_timeout(cmd, Duration::from_secs(seconds))
            .ok()
            .map(|out| {
                let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
                let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
                (out.status.success(), stdout, stderr)
            })
    };
    let Some((true, stdout, stderr)) = run(&["--version"], 8) else {
        return plain("error");
    };
    // `usage --json` first shipped in 1.4.13.
    let version = extract_semver_like(&format!("{stdout}\n{stderr}"))
        .and_then(|version| parse_semver_triplet(&version));
    if version.is_none_or(|version| version < (1, 4, 13)) {
        return plain("unsupported");
    }
    let Some((succeeded, stdout, stderr)) = run(&["usage", "--json"], 15) else {
        return plain("error");
    };
    if succeeded && let Ok(report) = serde_json::from_str::<Value>(stdout.trim()) {
        return parse_muse_usage_report(&report, provider_id, now_ms);
    }
    let said = format!("{stdout}\n{stderr}").to_ascii_lowercase();
    let says = |words: &[&str]| words.iter().any(|word| said.contains(word));
    if says(&[
        "not logged in",
        "login required",
        "log in required",
        "no account",
    ]) {
        plain("auth-missing")
    } else if !succeeded && says(&["unknown", "unrecognized", "unexpected"]) {
        plain("unsupported")
    } else {
        plain("error")
    }
}

#[cfg(test)]
fn parse_muse_usage(parsed: &Value, provider_id: &str, now_ms: u64) -> Value {
    parse_muse_usage_report(parsed, provider_id, now_ms).snapshot
}

fn parse_muse_usage_report(parsed: &Value, provider_id: &str, now_ms: u64) -> MuseCliQuota {
    if parsed["schemaVersion"].as_u64() != Some(1) {
        return MuseCliQuota::plain(simple_snapshot(provider_id, "error", now_ms, None, None));
    }
    let allowance = &parsed["allowance"];
    let reason = parsed["reason"]
        .as_str()
        .map(str::trim)
        .unwrap_or_default()
        .to_ascii_lowercase();
    let signed_out = reason.contains("not logged in");
    if allowance.is_null() && parsed.get("allowance").is_some() {
        if signed_out {
            return MuseCliQuota::plain(simple_snapshot(
                provider_id,
                "auth-missing",
                now_ms,
                None,
                None,
            ));
        }
        // An active subscription before its first turn in a fresh window reports
        // `allowance: null` with `reason: "server_sent_no_usage"`. Show 0% bars
        // rather than "No windows reported".
        if reason == "server_sent_no_usage" {
            return MuseCliQuota::plain(json!({
                "providerId": provider_id,
                "status": "ok",
                "windows": [
                    muse_dashboard::percent_window("session-5h", "Session (5h)", 0.0, None),
                    muse_dashboard::percent_window("weekly", "Weekly", 0.0, None),
                ],
                "fetchedAt": now_ms,
            }));
        }
        return MuseCliQuota {
            snapshot: simple_snapshot(provider_id, "ok", now_ms, None, None),
            real_window_ids: Vec::new(),
            no_subscription: true,
        };
    }
    if !allowance.is_object() {
        return MuseCliQuota::plain(simple_snapshot(provider_id, "error", now_ms, None, None));
    }
    let mut windows = Vec::new();
    let mut real_window_ids = Vec::new();
    for (id, label, key) in [
        ("session-5h", "Session (5h)", "window"),
        ("weekly", "Weekly", "weekly"),
    ] {
        let block = &allowance[key];
        if block.is_null() {
            windows.push(muse_dashboard::percent_window(id, label, 0.0, None));
        } else if let Some(pct) = block["usedPercent"]
            .as_f64()
            .filter(|p| p.is_finite() && *p >= 0.0)
        {
            let reset = block["resetsAtMs"].as_u64().filter(|n| *n > 0);
            windows.push(muse_dashboard::percent_window(id, label, pct, reset));
            real_window_ids.push(id);
        }
    }
    let plan = allowance.get("tier").and_then(non_empty_str);
    if real_window_ids.is_empty() && plan.is_none() {
        return MuseCliQuota::plain(simple_snapshot(
            provider_id,
            if signed_out { "auth-missing" } else { "error" },
            now_ms,
            None,
            None,
        ));
    }
    let mut snap = Map::new();
    snap.insert("providerId".into(), json!(provider_id));
    snap.insert("status".into(), json!("ok"));
    snap.insert("windows".into(), Value::Array(windows));
    snap.insert("fetchedAt".into(), json!(now_ms));
    if let Some(plan) = plan {
        snap.insert("plan".into(), json!(plan));
    }
    MuseCliQuota {
        snapshot: Value::Object(snap),
        real_window_ids,
        no_subscription: false,
    }
}

// ── fx (`fx usage --json`) ─────────────────────────────────────────────────

fn parse_fx_usage(body: &Value, now: u64) -> Value {
    let error = |at| {
        simple_snapshot(
            "fx",
            "error",
            at,
            Some("fx usage returned unreadable output"),
            None,
        )
    };
    if body["kind"].as_str() != Some("usage") {
        return error(now);
    }
    let at = body["fetched_at_ms"].as_u64().unwrap_or(now);
    match body["status"].as_str() {
        Some("failed") => {
            return simple_snapshot("fx", "error", at, Some("fx usage could not refresh"), None);
        }
        Some("unavailable") => {
            let missing = matches!(
                body["reason"].as_str(),
                Some("no_gateway_sign_in" | "no_team" | "refresh_needed")
            );
            return simple_snapshot(
                "fx",
                if missing {
                    "auth-missing"
                } else {
                    "unsupported"
                },
                at,
                None,
                None,
            );
        }
        Some("ready" | "fetching") => {}
        _ => return error(at),
    }
    let mut result = simple_snapshot("fx", "ok", at, None, None);
    let mut windows = Vec::new();
    match body["source"].as_str() {
        Some("chatgpt") => {
            let codex = &body["codex"];
            if let Some(plan) = codex["plan"].as_str() {
                let label = match plan.to_ascii_lowercase().as_str() {
                    "pro" => "ChatGPT Pro 20x".to_owned(),
                    "plus" => "ChatGPT Plus".to_owned(),
                    "free" => "ChatGPT Free".to_owned(),
                    _ => plan.to_owned(),
                };
                result["plan"] = json!(label);
            }
            let mut used = std::collections::HashSet::new();
            for limit in codex["limits"].as_array().into_iter().flatten() {
                let name = limit["name"].as_str().unwrap_or("");
                for slot in ["primary", "secondary"] {
                    let w = &limit[slot];
                    let (Some(percent), Some(seconds)) =
                        (w["used_percent"].as_f64(), w["window_seconds"].as_f64())
                    else {
                        continue;
                    };
                    let (mut id, label) = match seconds as u64 {
                        18_000 => ("session-5h".to_owned(), "Session (5h)".to_owned()),
                        604_800 => ("weekly".to_owned(), "Weekly".to_owned()),
                        _ => (
                            format!("codex:{name}-{seconds}"),
                            format!("{name} ({}h)", (seconds / 3600.0).round()),
                        ),
                    };
                    if used.contains(&id) {
                        id = format!("codex:{name}-{seconds}");
                    }
                    let mut occurrence = 2;
                    while !used.insert(id.clone()) {
                        id = format!("codex:{name}-{seconds}-{occurrence}");
                        occurrence += 1;
                    }
                    let mut window =
                        json!({"id": id, "label": label, "usedPercent": percent.clamp(0.0, 100.0)});
                    if let Some(reset) = w["resets_at_ms"].as_u64().filter(|v| *v > 0) {
                        window["resetsAt"] = json!(reset);
                    }
                    windows.push(window);
                }
            }
            let credits = &codex["credits"];
            if credits["unlimited"].as_bool() == Some(true) {
                result["credits"] = json!({"balance": 0, "unlimited": true});
            } else if credits["has_credits"].as_bool() == Some(true) {
                let balance = credits["balance"]
                    .as_f64()
                    .or_else(|| credits["balance"].as_str()?.parse::<f64>().ok())
                    .filter(|v| v.is_finite());
                if let Some(balance) = balance {
                    result["credits"] = json!({"balance": balance});
                }
            }
        }
        Some("ai_gateway") => {
            let budget = &body["budget"];
            if let (Some(limit), Some(spent)) = (
                budget["limit"].as_f64().filter(|v| *v > 0.0),
                budget["spent"].as_f64().filter(|v| *v >= 0.0),
            ) {
                match budget["period"].as_str() {
                    Some(period @ ("daily" | "weekly" | "monthly")) => windows.push(json!({"id":period,"label":"Budget","usedPercent":(spent / limit * 100.0).clamp(0.0,100.0),"used":spent,"limit":limit,"unit":"usd","currency":"USD"})),
                    Some("none") => { result["credits"] = json!({"balance":(limit-spent).max(0.0),"currency":"USD","label":"Budget left"}); }
                    _ => {}
                }
            }
            let totals = &body["totals"];
            if let Some(spend) = totals["spend"].as_f64().filter(|v| *v >= 0.0) {
                result["cost"] =
                    json!({"currency":"USD","amount":spend,"period":"cycle","estimated":false});
            }
            let mut tokens = Map::new();
            for (src, dest) in [
                ("total_tokens", "total"),
                ("input_tokens", "input"),
                ("output_tokens", "output"),
                ("cache_read_tokens", "cacheRead"),
                ("cache_write_tokens", "cacheWrite"),
            ] {
                if let Some(value) = totals[src].as_f64().filter(|v| *v >= 0.0) {
                    tokens.insert(dest.into(), json!(value));
                }
            }
            if !tokens.is_empty() {
                tokens.insert("period".into(), json!("cycle"));
                result["tokens"] = Value::Object(tokens);
            }
        }
        Some("grok") => {
            let grok = &body["grok"];
            if let Some(plan) = grok["settings"]["plan"].as_str() {
                result["plan"] = json!(plan);
            }
            if let Some(percent) = grok["used_percent"].as_f64() {
                let period = if grok["period"].as_str() == Some("weekly") {
                    "weekly"
                } else {
                    "monthly"
                };
                let mut window = json!({"id": period, "label": if period == "weekly" { "Weekly" } else { "Monthly" }, "usedPercent": percent.clamp(0.0, 100.0)});
                if let Some(reset) = grok["resets_at_ms"].as_u64().filter(|v| *v > 0) {
                    window["resetsAt"] = json!(reset);
                }
                windows.push(window);
            }
            if let (Some(cap), Some(used)) = (
                grok["on_demand_cap_cents"].as_f64().filter(|v| *v > 0.0),
                grok["on_demand_used_cents"].as_f64(),
            ) {
                windows.push(json!({"id":"extra-usage","label":"On-demand","usedPercent":(used / cap * 100.0).clamp(0.0,100.0),"used":used / 100.0,"limit":cap / 100.0,"unit":"usd","currency":"USD"}));
            }
            if let Some(cents) = grok["prepaid_cents"].as_f64().filter(|v| *v >= 0.0) {
                result["credits"] =
                    json!({"balance":cents / 100.0,"currency":"USD","label":"Prepaid"});
            }
        }
        _ => {}
    }
    result["windows"] = json!(windows);
    result
}

#[cfg(test)]
mod cli_usage_tests {
    use super::*;

    #[test]
    fn qwen_billing_follows_the_selected_endpoint_and_key() {
        let mut settings = json!({"security":{"auth":{"selectedType":"openai"}},"model":{"name":"deepseek-flash"},
            "env":{"DEEPSEEK_API_KEY":"dedicated"},"modelProviders":{"openai":[
            {"id":"deepseek-flash","baseUrl":"https://api.deepseek.com","envKey":"DEEPSEEK_API_KEY"},
            {"id":"deepseek-v4.1-flash","baseUrl":"https://token-plan.ap-southeast-1.maas.aliyuncs.com","envKey":"BAILIAN_TOKEN_PLAN_API_KEY"}]}});
        assert_eq!(qwen_deepseek_key(&settings), Some("dedicated"));
        settings["model"]["name"] = json!("deepseek-v4.1-flash");
        assert_eq!(qwen_deepseek_key(&settings), None);
        settings["model"]["name"] = json!("deepseek-flash");
        settings["modelProviders"]["openai"][0]["baseUrl"] =
            json!("https://api.deepseek.com.invalid");
        assert_eq!(qwen_deepseek_key(&settings), None);
    }

    #[test]
    fn zai_migrated_key_requires_matching_legacy_and_native_records()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        fs::write(
            dir.path().join("auth.json"),
            r#"{"zai-coding-plan":{"type":"api","key":"old"}}"#,
        )?;
        let db = rusqlite::Connection::open(dir.path().join("opencode.db"))?;
        db.execute_batch(
            r#"CREATE TABLE credential(integration_id TEXT, active INTEGER, value TEXT);
        INSERT INTO credential VALUES('zai-coding-plan',NULL,'{"type":"key","key":"old"}');"#,
        )?;
        assert_eq!(
            read_opencode_zai_key(&dir.path().canonicalize()?).as_deref(),
            Some("old")
        );
        db.execute_batch(r#"UPDATE credential SET value='{"type":"key","key":"new"}';"#)?;
        assert!(read_opencode_zai_key(&dir.path().canonicalize()?).is_none());
        db.execute_batch("UPDATE credential SET active=1;")?;
        assert_eq!(
            read_opencode_zai_key(&dir.path().canonicalize()?).as_deref(),
            Some("new")
        );
        db.execute_batch("DELETE FROM credential;")?;
        assert!(read_opencode_zai_key(&dir.path().canonicalize()?).is_none());
        Ok(())
    }

    #[test]
    fn kimi_cli_identity_rejects_untrusted_hosts_and_paths()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let config = |base: &str, key: &str, auth: &str| {
            format!(
                "[providers.\"managed:kimi-code\"]\nbase_url = {base:?}\n[providers.\"managed:kimi-code\".oauth]\nstorage = \"file\"\nkey = {key:?}\noauth_host = {auth:?}\n"
            )
        };
        let path = dir.path().join("config.toml");
        fs::write(
            &path,
            config(
                "https://api.kimi.com/coding/v1",
                "oauth/kimi-code",
                "https://auth.kimi.com",
            ),
        )?;
        assert_eq!(
            kimi_cli_identity(dir.path()),
            Some(("kimi-code".into(), "https://api.kimi.com/coding/v1".into()))
        );
        for (base, key, auth) in [
            (
                "https://example.com/coding/v1",
                "kimi-code",
                "https://auth.kimi.com",
            ),
            (
                "https://api.kimi.com/coding/v1",
                "../other",
                "https://auth.kimi.com",
            ),
            (
                "https://api.kimi.com/coding/v1",
                "kimi-code",
                "https://auth.kimi.ai",
            ),
        ] {
            fs::write(&path, config(base, key, auth))?;
            assert!(kimi_cli_identity(dir.path()).is_none());
        }
        Ok(())
    }

    #[test]
    fn opencode_go_usage_requires_native_core_windows() -> Result<(), &'static str> {
        let windows = parse_opencode_go_windows(&json!({
            "usage": {
                "rolling": {"percent": 25, "resetsAt": "2026-01-01T00:00:00Z"},
                "weekly": {"percent": 105},
                "monthly": {"percent": 42}
            }
        }))
        .ok_or("missing native windows")?;
        assert_eq!(windows.len(), 3);
        assert_eq!(windows[0]["id"], "session-5h");
        assert_eq!(windows[0]["usedPercent"], 25.0);
        assert_eq!(windows[0]["resetsAt"], 1767225600000_u64);
        assert_eq!(windows[1]["usedPercent"], 100.0);
        assert_eq!(windows[2]["id"], "monthly");
        assert!(
            parse_opencode_go_windows(&json!({"usage": {"rolling": {"percent": 1}}})).is_none()
        );
        assert!(
            parse_opencode_go_windows(
                &json!({"usage": {"rolling": {"percent": "1"}, "weekly": {"percent": 1}}})
            )
            .is_none()
        );
        assert!(parse_opencode_go_windows(&json!({})).is_none());
        assert!(
            parse_opencode_go_windows(&json!({"windows": {
                "rolling5h": {"usedPercent": 10}, "weekly": {"usedPercent": 20}
            }}))
            .is_some()
        );
        Ok(())
    }

    #[test]
    fn muse_allowance_uses_versioned_native_schema() {
        let usage = parse_muse_usage(
            &json!({
                "schemaVersion": 1,
                "allowance": {
                    "tier": "Muse Code Power Usage",
                    "window": {"usedPercent": 12.34, "resetsAtMs": 12345},
                    "weekly": {"usedPercent": 60}
                }
            }),
            "muse",
            100,
        );
        assert_eq!(usage["status"], "ok");
        assert_eq!(usage["plan"], "Muse Code Power Usage");
        assert_eq!(usage["windows"][0]["usedPercent"], 12.3);
        assert_eq!(usage["windows"][0]["resetsAt"], 12345);
        assert_eq!(usage["windows"][1]["usedPercent"], 60.0);

        // Zero usage before the first turn in a new window still renders 0% bars.
        let zero = parse_muse_usage(
            &json!({
                "schemaVersion": 1,
                "allowance": null,
                "reason": "server_sent_no_usage",
                "hint": "the server sent no usage data for this subscription"
            }),
            "muse",
            100,
        );
        assert_eq!(zero["status"], "ok");
        assert_eq!(zero["windows"][0]["id"], "session-5h");
        assert_eq!(zero["windows"][0]["usedPercent"], 0.0);
        assert!(zero["windows"][0].get("resetsAt").is_none());
        assert_eq!(zero["windows"][1]["id"], "weekly");
        assert_eq!(zero["windows"][1]["usedPercent"], 0.0);
        assert!(zero["windows"][1].get("resetsAt").is_none());

        // An active allowance with a reset 5h window fills the absent slot at 0%
        // and clamps over-quota weekly values to 100%.
        let partial = parse_muse_usage(
            &json!({
                "schemaVersion": 1,
                "allowance": {
                    "tier": "Muse Code Everyday Usage",
                    "window": null,
                    "weekly": {"usedPercent": 112.4}
                }
            }),
            "muse",
            100,
        );
        assert_eq!(partial["status"], "ok");
        assert_eq!(partial["plan"], "Muse Code Everyday Usage");
        assert_eq!(partial["windows"][0]["id"], "session-5h");
        assert_eq!(partial["windows"][0]["usedPercent"], 0.0);
        assert_eq!(partial["windows"][1]["id"], "weekly");
        assert_eq!(partial["windows"][1]["usedPercent"], 100.0);

        // Malformed window objects are omitted rather than fabricated as 0%.
        let malformed_slot = parse_muse_usage(
            &json!({
                "schemaVersion": 1,
                "allowance": {
                    "tier": "Muse Code Everyday Usage",
                    "window": {"usedPercent": -5},
                    "weekly": {"usedPercent": 20}
                }
            }),
            "muse",
            100,
        );
        assert_eq!(malformed_slot["windows"].as_array().map(Vec::len), Some(1));
        assert_eq!(malformed_slot["windows"][0]["id"], "weekly");

        assert_eq!(
            parse_muse_usage(
                &json!({"schemaVersion":1,"allowance":null,"reason":"not logged in"}),
                "muse",
                100
            )["status"],
            "auth-missing"
        );
        let no_plan = parse_muse_usage(
            &json!({"schemaVersion":1,"allowance":null,"reason":"api_key"}),
            "muse",
            100,
        );
        assert_eq!(no_plan["status"], "ok");
        assert_eq!(no_plan["windows"].as_array().map(Vec::len), Some(0));
        assert_eq!(
            parse_muse_usage(&json!({"schemaVersion":1,"allowance":null}), "muse", 100)["status"],
            "ok"
        );
        assert_eq!(
            parse_muse_usage(&json!({"schemaVersion":1,"allowance":{}}), "muse", 100)["status"],
            "error"
        );
        assert_eq!(
            parse_muse_usage(&json!({"schemaVersion":2,"allowance":null}), "muse", 100)["status"],
            "error"
        );
    }

    #[test]
    fn opencode_native_credentials_are_authoritative() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        // macOS places the temporary directory beneath the /var symlink.
        // SQLITE_OPEN_NOFOLLOW rejects symlinks in all path components.
        let path = dir.path().canonicalize()?.join("opencode.db");
        let db = rusqlite::Connection::open(&path)?;
        db.execute_batch("CREATE TABLE credential (integration_id TEXT, active INTEGER, value TEXT);
            INSERT INTO credential VALUES ('opencode-go', 1, '{\"type\":\"key\",\"key\":\"fixture-go\"}');
            INSERT INTO credential VALUES ('opencode', 1, '{\"type\":\"oauth\",\"key\":\"ignored\"}');")?;
        assert_eq!(
            read_opencode_native_key(&path),
            Some(Some("fixture-go".to_owned()))
        );
        db.execute_batch("UPDATE credential SET active=0")?;
        assert_eq!(read_opencode_native_key(&path), Some(None));
        Ok(())
    }

    #[test]
    fn empty_kimi_response_is_not_a_successful_quota_read() {
        assert_eq!(parse_kimi_usage(&json!({}), 100)["status"], "error");
    }

    #[test]
    fn kimi_ratio_pools_preserve_monthly_and_detailed_session_windows() -> Result<(), &'static str>
    {
        let snapshot = parse_kimi_usage(
            &json!({
                "limits": [{
                    "window": {"duration": 300, "timeUnit": "TIME_UNIT_MINUTE"},
                    "detail": {"limit": "100", "used": "25"}
                }],
                "usages": {
                    "limit_5h": {"used_ratio": 0.0},
                    "limit_month_total": {"used_ratio": 0.0795, "reset_time": "2026-10-22T00:00:00Z"},
                    "limit_month_code": {"usedRatio": 0.0,"resetTime":"2026-10-22T00:00:00Z"},
                    "limit_7d": {"used_ratio": null}
                }
            }),
            100,
        );
        let windows = snapshot["windows"].as_array().ok_or("quota windows")?;
        assert_eq!(windows.len(), 3);
        assert_eq!(windows[0]["usedPercent"], 25.0);
        assert_eq!(windows[1]["id"], "monthly");
        assert!((windows[1]["usedPercent"].as_f64().ok_or("monthly usage")? - 7.95).abs() < 0.001);
        assert!(windows[1]["resetsAt"].is_number());
        assert_eq!(windows[2]["id"], "monthly-code");
        assert_eq!(windows[2]["resetsAt"], windows[1]["resetsAt"]);
        Ok(())
    }

    #[test]
    fn maps_vendor_usage_envelope_and_auth_failures() {
        let ready = json!({
            "kind": "usage", "schema_version": 2, "status": "ready",
            "source": "grok", "fetched_at_ms": 123,
            "grok": {"period": "weekly", "used_percent": 25,
                     "resets_at_ms": 456, "prepaid_cents": 150}
        });
        let result = parse_fx_usage(&ready, 100);
        assert_eq!(result["status"], "ok");
        assert_eq!(result["windows"][0]["id"], "weekly");
        assert_eq!(result["windows"][0]["resetsAt"], 456);
        assert_eq!(result["credits"]["balance"], 1.5);
        let missing = json!({"kind":"usage","status":"unavailable","reason":"no_gateway_sign_in"});
        assert_eq!(parse_fx_usage(&missing, 100)["status"], "auth-missing");
        assert_eq!(
            parse_fx_usage(&json!({"windows":[]}), 100)["status"],
            "error"
        );
    }
}

pub fn collect_fx(ctx: &CollectorContext) -> Value {
    collect_fx_on(ctx, cfg!(windows))
}

/// `fx usage` has no Windows build, so Windows reports "unsupported" without
/// spawning anything; a missing binary elsewhere means the app is not installed.
fn collect_fx_on(ctx: &CollectorContext, windows: bool) -> Value {
    if windows {
        return simple_snapshot(&ctx.provider_id, "unsupported", ctx.now_ms, None, None);
    }
    let Some(bin) = ctx.resolve_cli("fx") else {
        return simple_snapshot(
            &ctx.provider_id,
            "app-not-running",
            ctx.now_ms,
            Some("fx is not installed"),
            None,
        );
    };
    let args = vec![
        "usage".to_owned(),
        "--json".to_owned(),
        "--period".to_owned(),
        "month".to_owned(),
    ];
    let mut cmd = command_for_binary(&bin, &args);
    cmd.env("FX_AUTO_UPGRADE", "0");
    cmd.env("FX_NO_OPEN_BROWSER", "1");
    let out = match run_command_with_timeout(cmd, Duration::from_secs(15)) {
        Ok(out) => out,
        Err(err) => {
            return simple_snapshot(&ctx.provider_id, "error", ctx.now_ms, Some(&err), None);
        }
    };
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
    parse_fx_usage(&parsed, ctx.now_ms)
}

#[cfg(test)]
mod antigravity_tests {
    use super::*;

    #[test]
    fn quota_windows_list_the_five_hour_limit_before_weekly_in_each_group() {
        let expected = [
            "antigravity:gemini:session-5h",
            "antigravity:gemini:weekly",
            "antigravity:claude:session-5h",
            "antigravity:claude:weekly",
        ];
        let ids = |snapshot: Option<Value>| -> Vec<String> {
            snapshot
                .iter()
                .filter_map(|quota| quota["windows"].as_array())
                .flatten()
                .filter_map(|w| w["id"].as_str().map(str::to_owned))
                .collect()
        };
        let buckets = json!([
            {"window":"weekly", "remainingFraction":0.94},
            {"window":"5h", "remainingFraction":1},
        ]);
        let structured = json!({"groups":[
            {"displayName":"Gemini Models", "buckets":buckets},
            {"displayName":"Claude and GPT models", "buckets":buckets},
        ]});
        assert_eq!(ids(parse_antigravity_usage(&structured, 1)), expected);
        let text = json!({"status":"SUCCESS","response":"Gemini Models\tWeekly Limit Remaining\t94%\t\nGemini Models\tFive Hour Limit Remaining\t100%\t\nClaude and GPT models\tWeekly Limit Remaining\t100%\t\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t\n"});
        assert_eq!(ids(parse_antigravity_usage_report(&text, 1)), expected);

        let buckets = ["rolling", "monthly", "720m", "weekly", "3d", "5h", "5ч"]
            .map(|window| json!({"window":window, "remainingFraction":1}));
        let unusual = json!({"groups":[{"displayName":"Gemini Models", "buckets":buckets}]});
        assert_eq!(
            ids(parse_antigravity_usage(&unusual, 1)),
            [
                "session-5h",
                "720m",
                "3d",
                "weekly",
                "monthly",
                "rolling",
                "5ч"
            ]
            .map(|cadence| format!("antigravity:gemini:{cadence}"))
        );
    }

    #[test]
    fn native_quota_report_requires_success_and_valid_rows() -> Result<(), &'static str> {
        let report = json!({"status":"SUCCESS","response":"Gemini Models\tWeekly Limit Remaining\t20%\t2026-12-24T01:25:42Z\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t\n"});
        let result = parse_antigravity_usage_report(&report, 123).ok_or("missing quota")?;
        assert_eq!(result["windows"][0]["usedPercent"], 80.0);
        assert_eq!(result["windows"][1]["usedPercent"], 0.0);
        assert!(
            parse_antigravity_usage_report(
                &json!({"status":"ERROR","response":report["response"]}),
                123
            )
            .is_none()
        );
        assert!(parse_antigravity_usage_report(&json!({"status":"SUCCESS","response":"Gemini Models\tWeekly Limit Remaining\t101%\t"}), 123).is_none());
        Ok(())
    }

    #[test]
    fn isolated_or_non_default_antigravity_is_unsupported_and_missing_cli_is_auth_missing()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let make_ctx = |provider_id: &str, isolated_home: bool| CollectorContext {
            provider_id: provider_id.into(),
            secrets: std::sync::Arc::new(super::super::super::secrets::UsageSecretStore::new(
                dir.path().to_path_buf(),
            )),
            http: ureq::Agent::config_builder().build().into(),
            env_overrides: [("PATH".into(), dir.path().to_string_lossy().into_owned())]
                .into_iter()
                .collect(),
            now_ms: 123,
            isolated_home,
            home: Some(dir.path().to_path_buf()),
            wsl: None,
            renewed_generation: std::sync::Mutex::new(None),
        };

        let isolated = collect_antigravity(&make_ctx("antigravity", true));
        assert_eq!(isolated["providerId"], "antigravity");
        assert_eq!(isolated["status"], "unsupported");
        assert_eq!(isolated["windows"], json!([]));
        assert_eq!(isolated["fetchedAt"], 123);

        let profile = collect_antigravity(&make_ctx("antigravity:work", false));
        assert_eq!(profile["providerId"], "antigravity:work");
        assert_eq!(profile["status"], "unsupported");

        let missing = collect_antigravity(&make_ctx("antigravity", false));
        assert_eq!(missing["providerId"], "antigravity");
        assert_eq!(missing["status"], "auth-missing");
        assert_eq!(missing["windows"], json!([]));
        Ok(())
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod factory_sign_in_tests {
    use super::super::test_server::{context, server};
    use super::*;
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use std::sync::{Arc, Mutex};

    /// A loopback server that refreshes a token and reports an empty quota.
    fn factory_server() -> (String, Arc<Mutex<Vec<String>>>) {
        server(|request| {
            if request.starts_with("POST /sign-in") {
                (200, r#"{"access_token":"fresh","refresh_token":"rotated"}"#)
            } else if request.contains("Bearer stale") {
                (401, "{}")
            } else {
                (200, r#"{"limits":{}}"#)
            }
        })
    }

    #[test]
    fn factory_uses_the_browser_sign_in_and_rotates_it_only_when_needed() {
        let (base, seen) = factory_server();
        let root = tempfile::tempdir().expect("root");
        let ctx = context("factory", root.path());
        let urls = ["billing", "me", "sign-in"].map(|path| format!("{base}/{path}"));
        let endpoints = FactoryEndpoints {
            billing_limits: &urls[0],
            auth_me: &urls[1],
            sign_in: &urls[2],
        };
        // The names the sign-in window stores.
        ctx.set_secret("refresh-token", "original");
        let expired = format!("x.{}.y", URL_SAFE_NO_PAD.encode(r#"{"exp":1}"#));
        ctx.set_secret("access-token", &expired);

        let snapshot = collect_factory_from(&ctx, &endpoints);

        assert_eq!(snapshot["status"], "ok");
        assert_eq!(ctx.secret("access-token").as_deref(), Some("fresh"));
        assert_eq!(ctx.secret("refresh-token").as_deref(), Some("rotated"));
        let refreshes = |seen: &Mutex<Vec<String>>| {
            let seen = seen.lock().unwrap();
            seen.iter()
                .filter(|r| r.starts_with("POST /sign-in"))
                .count()
        };
        assert_eq!(refreshes(&seen), 1);

        // A token that still works is not traded in.
        assert_eq!(collect_factory_from(&ctx, &endpoints)["status"], "ok");
        assert_eq!(refreshes(&seen), 1);

        // A rejected one is.
        ctx.set_secret("access-token", "stale");
        assert_eq!(collect_factory_from(&ctx, &endpoints)["status"], "ok");
        assert_eq!(refreshes(&seen), 2);
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod renewal_tests {
    use super::super::test_server::{context, server};
    use super::*;

    #[test]
    fn grok_renews_an_expired_login_and_keeps_the_file_shape() {
        let (base, seen) = server(|request| {
            if request.starts_with("POST /token") {
                (
                    200,
                    r#"{"access_token":"fresh","refresh_token":"rotated","expires_in":3600}"#,
                )
            } else {
                (200, r#"{"config":{"creditUsagePercent":10}}"#)
            }
        });
        let home = tempfile::tempdir().expect("home");
        let path = home.path().join("auth.json");
        fs::write(
            &path,
            r#"{"issuer::client-1":{"key":"old","refresh_token":"original","expires_at":5,"email":"a@b"}}"#,
        )
        .expect("auth");
        let mut ctx = context("grok", home.path());
        ctx.env_overrides.insert(
            "GROK_HOME".into(),
            home.path().to_string_lossy().into_owned(),
        );
        let url = |path: &str| format!("{base}/{path}");
        let (billing, credits, settings, token) = (
            url("billing"),
            url("credits"),
            url("settings"),
            url("token"),
        );

        let snapshot = collect_grok_from(
            &ctx,
            &GrokEndpoints {
                billing: &billing,
                credits: &credits,
                settings: &settings,
                token: &token,
                web: "",
            },
        );

        assert_eq!(snapshot["status"], "ok");
        let stored: Value =
            serde_json::from_str(&fs::read_to_string(&path).expect("auth")).expect("json");
        let entry = &stored["issuer::client-1"];
        assert_eq!(entry["key"], "fresh");
        assert_eq!(entry["refresh_token"], "rotated");
        assert_eq!(entry["expires_at"], (ctx.now_ms + 3_600_000) / 1000);
        assert_eq!(entry["email"], "a@b");
        let seen = seen.lock().unwrap();
        // Requests carry tokens, so a failure must not print them.
        assert!(seen[0].contains("client_id=client-1"));
        assert!(seen[1].contains("Bearer fresh"));
    }

    #[test]
    fn kimi_renews_a_rejected_token_once() {
        let (base, seen) = server(|request| {
            if request.starts_with("POST /api/oauth/token") {
                (
                    200,
                    r#"{"access_token":"fresh","refresh_token":"rotated","expires_in":900}"#,
                )
            } else if request.contains("Bearer revoked") {
                (401, "{}")
            } else {
                (200, r#"{"usage":{"limit":100,"used":10}}"#)
            }
        });
        let home = tempfile::tempdir().expect("home");
        let cli = home.path().join(".kimi-code");
        fs::create_dir_all(cli.join("credentials")).expect("dirs");
        fs::write(
            cli.join("config.toml"),
            "[providers.\"managed:kimi-code\"]\n[providers.\"managed:kimi-code\".oauth]\n\
             storage = \"file\"\nkey = \"oauth/kimi-code\"\n",
        )
        .expect("config");
        let path = cli.join("credentials/kimi-code.json");
        fs::write(
            &path,
            r#"{"access_token":"revoked","refresh_token":"original","expires_at":9999999999}"#,
        )
        .expect("credential");
        let ctx = context("kimi", home.path());
        let usages = format!("{base}/usages");

        let snapshot = collect_kimi_from(
            &ctx,
            &KimiEndpoints {
                usages: Some(&usages),
                oauth_host: Some(&base),
            },
        );

        assert_eq!(snapshot["status"], "ok", "{snapshot}");
        let stored: Value =
            serde_json::from_str(&fs::read_to_string(&path).expect("file")).expect("json");
        assert_eq!(stored["access_token"], "fresh");
        assert_eq!(stored["refresh_token"], "rotated");
        assert_eq!(seen.lock().unwrap().len(), 3);
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod browser_session_tests {
    use super::super::test_server::{context, server};
    use super::*;
    use base64::Engine as _;

    /// `{1: {1: 42.5, 5: {1: 1900000000}}}` as one `grpc-web-text` frame.
    fn credits_frame() -> &'static str {
        let mut config = vec![0x0d];
        config.extend(42.5_f32.to_le_bytes());
        let reset = [0x08, 0x80, 0xe6, 0xfe, 0x89, 0x07];
        config.extend([0x2a, reset.len() as u8]);
        config.extend(reset);
        let mut message = vec![0x0a, config.len() as u8];
        message.extend(config);
        let mut frame = vec![0, 0, 0, 0, message.len() as u8];
        frame.extend(message);
        Box::leak(
            base64::engine::general_purpose::STANDARD
                .encode(frame)
                .into_boxed_str(),
        )
    }

    fn signed_in(provider: &str, home: &std::path::Path, cookie: &str) -> CollectorContext {
        let ctx = context(provider, home);
        assert!(
            ctx.secrets
                .set_key_base64("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
                .is_ok()
        );
        ctx.set_secret("cookie", cookie);
        ctx
    }

    #[test]
    fn a_grok_browser_session_reports_credits_without_a_cli_login() {
        let frame = credits_frame();
        let (base, seen) = server(move |_| (200, frame));
        let home = tempfile::tempdir().expect("home");
        let ctx = signed_in("grok", home.path(), "sso=session");
        let (web, cli) = (format!("{base}/web"), format!("{base}/cli"));

        let snapshot = collect_grok_from(
            &ctx,
            &GrokEndpoints {
                billing: &cli,
                credits: &cli,
                settings: &cli,
                token: &cli,
                web: &web,
            },
        );

        assert_eq!(snapshot["status"], "ok", "{snapshot}");
        assert_eq!(snapshot["windows"][0]["usedPercent"], 42.5);
        assert_eq!(snapshot["windows"][0]["resetsAt"], 1_900_000_000_000_u64);
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert!(seen[0].starts_with("POST /web"));
    }

    #[test]
    fn an_opencode_browser_session_reports_go_windows_and_zen_balance() {
        let (base, _) = server(|request| {
            if !request.contains("cookie: auth=live\r\n") {
                (401, "{}")
            } else if request.contains("x-server-id: def39973") {
                (200, r#"[{id:"wrk_1"}]"#)
            } else if request.contains("x-server-id: 7abeebee") {
                (
                    200,
                    "rollingUsage:$R[1]={usagePercent:10,resetInSec:60},weeklyUsage:{usagePercent:20}",
                )
            } else {
                (200, "balance:1250000000,monthlyLimit:null")
            }
        });
        let home = tempfile::tempdir().expect("home");
        let ctx = signed_in("opencode", home.path(), "theme=dark; auth=live");

        let snapshot = collect_opencode_from(&ctx, &base);

        assert_eq!(snapshot["status"], "ok", "{snapshot}");
        assert_eq!(snapshot["windows"][0]["usedPercent"], 10.0);
        assert_eq!(snapshot["windows"][0]["resetsAt"], 1_000_000 + 60_000);
        assert_eq!(snapshot["windows"][1]["usedPercent"], 20.0);
        assert_eq!(snapshot["credits"]["balance"], 12.5);
        assert_eq!(snapshot["credits"]["label"], "Zen balance");

        ctx.set_secret("cookie", "auth=stale");
        assert_eq!(collect_opencode_from(&ctx, &base)["status"], "auth-missing");
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod muse_spend_tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::super::test_server::{context, server};
    use super::*;

    fn linked_muse(cookie: &str, team: &str) -> (tempfile::TempDir, CollectorContext) {
        let home = tempfile::tempdir().expect("home");
        let ctx = context("muse", home.path());
        assert!(
            ctx.secrets
                .set_key_base64("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
                .is_ok()
        );
        ctx.set_secret("cookie", cookie);
        ctx.set_secret("teamId", team);
        (home, ctx)
    }

    const SPEND_BODY: &str = r#"{"metric":"usage_billable_cost","series":[
        {"type":"TOTAL","data_points":[{"value":"1000000000"},
            {"value":{"formatted_amount":"$2.50"}}]},
        {"type":"MODEL","data_points":[{"value":900}]}]}"#;

    const QUOTA_ZERO_BODY: &str = r#"{"subscription_quota":{
        "tier":"Muse Code Everyday Usage",
        "window_weighted_used":"0",
        "window_weighted_limit":"20000000000",
        "window_resets_at":1788558965,
        "weekly_weighted_used":"0",
        "weekly_weighted_limit":"60000000000",
        "weekly_resets_at":1788739200
    }}"#;

    #[test]
    fn a_linked_dashboard_adds_billed_spend_and_backs_off_alone() {
        let served = AtomicUsize::new(0);
        let (base, seen) = server(move |_| {
            if served.fetch_add(1, Ordering::SeqCst) == 0 {
                (200, SPEND_BODY)
            } else {
                (429, "{}")
            }
        });
        let home = tempfile::tempdir().expect("home");
        let ctx = context("muse", home.path());
        assert!(
            ctx.secrets
                .set_key_base64("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
                .is_ok()
        );
        let api_key_cli = || {
            parse_muse_usage_report(
                &json!({"schemaVersion": 1, "allowance": null, "reason": "api_key"}),
                "muse",
                100,
            )
        };
        assert!(
            collect_muse_with_cli(&ctx, api_key_cli(), &base)
                .get("cost")
                .is_none()
        );
        ctx.set_secret("cookie", "session=muse-spend-429");
        ctx.set_secret("teamId", "42");

        for _ in 0..3 {
            let snapshot = collect_muse_with_cli(&ctx, api_key_cli(), &base);
            assert_eq!(snapshot["cost"]["amount"], 12.5, "{snapshot}");
            assert_eq!(snapshot["cost"]["period"], "30d");
            assert_eq!(snapshot["windows"].as_array().map(Vec::len), Some(0));
            assert!(snapshot.get("plan").is_none());
        }

        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2, "the /usage rate limit is honoured");
        assert!(seen[0].starts_with(
            "GET /portal/teams/42/usage?metric=USAGE_BILLABLE_COST&start_date=1969-12-03&end_date=1970-01-01"
        ));
        assert!(seen[1].starts_with("GET /portal/teams/42/usage?"));
    }

    #[test]
    fn dashboard_supplies_plan_and_zero_windows_when_cli_reports_no_usage() {
        let (base, seen) = server(|request| {
            if request.contains("/subscription-quota") {
                (200, QUOTA_ZERO_BODY)
            } else {
                (200, SPEND_BODY)
            }
        });
        let (_home, ctx) = linked_muse("session=muse-zero", "77");
        let cli = parse_muse_usage_report(
            &json!({
                "schemaVersion": 1,
                "allowance": null,
                "reason": "server_sent_no_usage"
            }),
            "muse",
            100,
        );
        let snapshot = collect_muse_with_cli(&ctx, cli, &base);
        assert_eq!(snapshot["status"], "ok");
        assert_eq!(snapshot["plan"], "Muse Code Everyday Usage");
        assert_eq!(snapshot["windows"][0]["id"], "session-5h");
        assert_eq!(snapshot["windows"][0]["usedPercent"], 0.0);
        assert_eq!(snapshot["windows"][0]["resetsAt"], 1788558965000u64);
        assert_eq!(snapshot["windows"][1]["id"], "weekly");
        assert_eq!(snapshot["windows"][1]["usedPercent"], 0.0);
        assert_eq!(snapshot["windows"][1]["resetsAt"], 1788739200000u64);
        assert_eq!(snapshot["cost"]["amount"], 12.5);
        let requests = seen.lock().unwrap();
        assert_eq!(requests.len(), 2);
        assert!(requests[0].contains("/portal/teams/77/usage?"));
        assert!(requests[1].contains("/portal/teams/77/subscription-quota"));
    }

    #[test]
    fn stale_dashboard_windows_never_overwrite_live_cli_zero_bars_on_429() {
        let step = AtomicUsize::new(0);
        let (base, seen) = server(move |request| {
            let n = step.fetch_add(1, Ordering::SeqCst);
            match n {
                0 => (200, SPEND_BODY),
                1 if request.contains("/subscription-quota") => (
                    200,
                    r#"{"subscription_quota":{
                        "tier":"Muse Code Power Usage",
                        "window_weighted_used":"50",
                        "window_weighted_limit":"200",
                        "window_resets_at":1788558965,
                        "weekly_weighted_used":"60",
                        "weekly_weighted_limit":"100"
                    }}"#,
                ),
                // Poll 2: /usage transiently fails (500) and /subscription-quota hits 429.
                2 => (500, "{}"),
                _ => (429, "{}"),
            }
        });
        let (_home, ctx) = linked_muse("session=muse-no-stale", "78");

        // Poll 1: partial CLI (weekly real 60%, 5h absent) + 200 dashboard upgrades 5h only.
        let partial = parse_muse_usage_report(
            &json!({
                "schemaVersion": 1,
                "allowance": {
                    "window": null,
                    "weekly": {"usedPercent": 61.0, "resetsAtMs": 99999}
                }
            }),
            "muse",
            100,
        );
        let first = collect_muse_with_cli(&ctx, partial, &base);
        assert_eq!(first["plan"], "Muse Code Power Usage");
        assert_eq!(first["windows"][0]["id"], "session-5h");
        assert_eq!(first["windows"][0]["usedPercent"], 25.0);
        assert_eq!(first["windows"][0]["resetsAt"], 1788558965000u64);
        assert_eq!(first["windows"][1]["id"], "weekly");
        assert_eq!(first["windows"][1]["usedPercent"], 61.0);
        assert_eq!(first["windows"][1]["resetsAt"], 99999);
        assert_eq!(first["cost"]["amount"], 12.5);

        // Poll 2: CLI reset to 0% (`server_sent_no_usage`), dashboard /usage 500 + quota 429.
        // Cached cost and plan survive; stale 25%/60% windows must NOT overwrite live 0% bars.
        let reset = parse_muse_usage_report(
            &json!({
                "schemaVersion": 1,
                "allowance": null,
                "reason": "server_sent_no_usage"
            }),
            "muse",
            200,
        );
        let second = collect_muse_with_cli(&ctx, reset, &base);
        assert_eq!(second["status"], "ok");
        assert_eq!(second["plan"], "Muse Code Power Usage");
        assert_eq!(second["cost"]["amount"], 12.5);
        assert_eq!(second["windows"][0]["usedPercent"], 0.0);
        assert_eq!(second["windows"][1]["usedPercent"], 0.0);

        // Poll 3 during cooldown makes zero additional HTTP requests.
        let third = collect_muse_with_cli(
            &ctx,
            parse_muse_usage_report(
                &json!({"schemaVersion": 1, "allowance": null, "reason": "server_sent_no_usage"}),
                "muse",
                300,
            ),
            &base,
        );
        assert_eq!(third["windows"][0]["usedPercent"], 0.0);
        assert_eq!(seen.lock().unwrap().len(), 4);
    }

    #[test]
    fn signed_out_cli_surfaces_dashboard_rate_limit_and_skips_quota_on_401() {
        // Cold 429 with signed-out CLI surfaces rate-limited instead of auth-missing.
        let (base_429, seen_429) = server(|_| (429, "{}"));
        let (_home1, ctx1) = linked_muse("session=muse-429-only", "79");
        let signed_out =
            || MuseCliQuota::plain(simple_snapshot("muse", "auth-missing", 100, None, None));
        let limited = collect_muse_with_cli(&ctx1, signed_out(), &base_429);
        assert_eq!(limited["status"], "rate-limited");
        assert!(limited["rateLimitedUntil"].as_u64().is_some());
        assert_eq!(seen_429.lock().unwrap().len(), 1);

        // 401 on /usage skips /subscription-quota (only 1 request).
        let (base_401, seen_401) = server(|_| (401, "{}"));
        let (_home2, ctx2) = linked_muse("session=muse-401", "80");
        let rejected = collect_muse_with_cli(&ctx2, signed_out(), &base_401);
        assert_eq!(rejected["status"], "auth-missing");
        assert_eq!(seen_401.lock().unwrap().len(), 1);
    }

    #[test]
    fn cli_allowance_stays_authoritative_and_skips_dashboard_quota_request() {
        let (base, seen) = server(|_| (200, SPEND_BODY));
        let (_home, ctx) = linked_muse("session=muse-cli-wins", "88");

        let cli = parse_muse_usage_report(
            &json!({
                "schemaVersion": 1,
                "allowance": {
                    "tier": "Muse Code Power Usage",
                    "window": {"usedPercent": 15.0, "resetsAtMs": 5555},
                    "weekly": {"usedPercent": 42.0, "resetsAtMs": 9999}
                }
            }),
            "muse",
            100,
        );
        let snapshot = collect_muse_with_cli(&ctx, cli, &base);
        assert_eq!(snapshot["plan"], "Muse Code Power Usage");
        assert_eq!(snapshot["windows"][0]["usedPercent"], 15.0);
        assert_eq!(snapshot["windows"][1]["usedPercent"], 42.0);
        let requests = seen.lock().unwrap();
        assert_eq!(requests.len(), 1);
        assert!(requests[0].contains("/portal/teams/88/usage?"));
    }

    #[test]
    fn dashboard_quota_parser_and_merge_handle_zero_errors_and_malformed_weights() {
        let (plan, windows) = muse_dashboard::parse_subscription_quota(&json!({
            "subscription_quota": {
                "tier": "Muse Code Power Usage",
                "window_weighted_used": null,
                "window_weighted_limit": "10",
                "weekly_weighted_used": "15",
                "weekly_weighted_limit": "10"
            }
        }));
        assert_eq!(plan.as_deref(), Some("Muse Code Power Usage"));
        assert_eq!(windows.len(), 2);
        assert_eq!(windows[0]["id"], "session-5h");
        assert_eq!(windows[0]["usedPercent"], 0.0);
        assert_eq!(windows[1]["id"], "weekly");
        assert_eq!(windows[1]["usedPercent"], 100.0);

        let (_, rejected) = muse_dashboard::parse_subscription_quota(&json!({
            "subscription_quota": {
                "window_weighted_used": "-1",
                "window_weighted_limit": "10",
                "weekly_weighted_used": true,
                "weekly_weighted_limit": "10"
            }
        }));
        assert!(rejected.is_empty());

        let (_, zero_limit) = muse_dashboard::parse_subscription_quota(&json!({
            "subscription_quota": {
                "window_weighted_used": "1",
                "window_weighted_limit": "0"
            }
        }));
        assert!(zero_limit.is_empty());

        // Plan-only dashboard quota preserves synthesized 0% CLI windows.
        let cli = parse_muse_usage_report(
            &json!({
                "schemaVersion": 1,
                "allowance": null,
                "reason": "server_sent_no_usage"
            }),
            "muse",
            100,
        );
        let merged = merge_muse_dashboard(
            cli,
            muse_dashboard::DashboardDetails {
                cost: None,
                plan: Some("Muse Code Everyday Usage".to_owned()),
                windows: Vec::new(),
                rate_limited_until: None,
            },
        );
        assert_eq!(merged["status"], "ok");
        assert_eq!(merged["plan"], "Muse Code Everyday Usage");
        assert_eq!(merged["windows"][0]["usedPercent"], 0.0);
        assert_eq!(merged["windows"][1]["usedPercent"], 0.0);

        // Plan-only dashboard promotes signed-out CLI to ok.
        let signed_out =
            MuseCliQuota::plain(simple_snapshot("muse", "auth-missing", 100, None, None));
        let plan_only = merge_muse_dashboard(
            signed_out,
            muse_dashboard::DashboardDetails {
                cost: None,
                plan: plan.clone(),
                windows: Vec::new(),
                rate_limited_until: None,
            },
        );
        assert_eq!(plan_only["status"], "ok");
        assert_eq!(plan_only["plan"], "Muse Code Power Usage");

        // Dashboard windows clear a CLI error status and its error field.
        let cli_err = MuseCliQuota::plain(simple_snapshot(
            "muse",
            "error",
            100,
            Some("cli failed"),
            None,
        ));
        let recovered = merge_muse_dashboard(
            cli_err,
            muse_dashboard::DashboardDetails {
                cost: None,
                plan,
                windows,
                rate_limited_until: None,
            },
        );
        assert_eq!(recovered["status"], "ok");
        assert!(recovered.get("error").is_none());
        assert_eq!(recovered["plan"], "Muse Code Power Usage");
        assert_eq!(recovered["windows"][0]["usedPercent"], 0.0);
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod antigravity_cli_tests {
    use super::*;

    /// A CLI of `version` that answers any other call with `report.json`, and
    /// keeps what it was asked.
    fn cli(dir: &std::path::Path, version: &str) -> PathBuf {
        #[cfg(windows)]
        let (name, body) = (
            "agy.cmd",
            format!(
                "@echo off\r\necho %*>>\"%~dp0asked\"\r\nif \"%~1\"==\"--version\" (echo {version}) else if \"%~1\"==\"login\" (if exist \"%~dp0signed-out\" exit /b 1) else (type \"%~dp0report.json\")\r\n"
            ),
        );
        #[cfg(not(windows))]
        let (name, body) = (
            "agy",
            format!(
                "#!/bin/sh\nhere=$(dirname \"$0\")\necho \"$*\" >> \"$here/asked\"\nif [ \"$1\" = --version ]; then echo {version}; elif [ \"$1\" = login ]; then test ! -e \"$here/signed-out\"; else cat \"$here/report.json\"; fi\n"
            ),
        );
        let path = dir.join(name);
        fs::write(&path, body).expect("cli");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).expect("mode");
        }
        path
    }

    /// Asking a signed-out CLI for its quota opens a sign-in page.
    #[test]
    fn a_signed_out_cli_is_not_asked_for_its_quota() {
        let dir = tempfile::tempdir().expect("fixture");
        fs::write(dir.path().join("signed-out"), "").expect("state");
        fs::write(dir.path().join("report.json"), "").expect("report");
        for (version, expected) in [
            ("99.0.0", PrintReport::SignedOut),
            ("1.1.11", PrintReport::Unavailable),
        ] {
            assert_eq!(
                antigravity_print_report(&cli(dir.path(), version), 7),
                expected
            );
        }
        let asked = fs::read_to_string(dir.path().join("asked")).expect("calls");
        assert!(!asked.contains("/usage"), "{asked}");
    }

    #[test]
    fn print_mode_reports_quota_only_from_a_cli_that_has_the_command() {
        let dir = tempfile::tempdir().expect("fixture");
        let buckets = json!([
            {"window":"5h", "remainingFraction":0.25, "resetTime":"1970-01-01T00:00:00Z"},
            {"window":"weekly", "remainingFraction":1, "disabled":true},
        ]);
        let report = json!({"status":"SUCCESS", "command":{"name":"usage",
            "data":{"groups":[{"displayName":"Gemini Models", "buckets":buckets}]}}});
        fs::write(dir.path().join("report.json"), report.to_string()).expect("report");
        let asked = || fs::read_to_string(dir.path().join("asked")).expect("calls");

        let old = cli(dir.path(), "1.1.10");
        assert_eq!(antigravity_print_report(&old, 7), PrintReport::Unavailable);
        assert!(!asked().contains("/usage"), "{}", asked());

        let new = cli(dir.path(), "1.6.2");
        let snapshot = match antigravity_print_report(&new, 7) {
            PrintReport::Quota(snapshot) => Some(snapshot),
            _ => None,
        }
        .expect("quota");
        assert_eq!(snapshot["status"], "ok");
        assert_eq!(
            snapshot["windows"],
            json!([{"id":"antigravity:gemini:session-5h", "label":"Gemini · 5h", "usedPercent":75.0}])
        );
        assert!(
            asked().contains("-p /usage --output-format json"),
            "{}",
            asked()
        );

        let answer = json!({"status":"SUCCESS", "response":"I can help with usage."});
        fs::write(dir.path().join("report.json"), answer.to_string()).expect("report");
        assert_eq!(antigravity_print_report(&new, 7), PrintReport::Unavailable);

        let tsv = json!({"status":"SUCCESS", "response":"Gemini Models\tFive Hour Limit Remaining\t25%\t2026-12-24T01:25:42Z\n"});
        fs::write(dir.path().join("report.json"), tsv.to_string()).expect("report");
        let snapshot = match antigravity_print_report(&new, 7) {
            PrintReport::Quota(snapshot) => Some(snapshot),
            _ => None,
        }
        .expect("tsv quota");
        assert_eq!(snapshot["status"], "ok");
        assert_eq!(
            snapshot["windows"][0]["id"],
            "antigravity:gemini:session-5h"
        );
        assert_eq!(snapshot["windows"][0]["usedPercent"], 75.0);
    }

    #[test]
    fn cli_collection_works_without_profile_dir_and_reads_version_from_stderr() {
        let dir = tempfile::tempdir().expect("fixture");
        let report = json!({"status":"SUCCESS", "command":{"name":"usage",
            "data":{"groups":[{"displayName":"Gemini Models",
                "buckets":[{"window":"5h", "remainingFraction":0.4}]}]}}});
        fs::write(dir.path().join("report.json"), report.to_string()).expect("report");
        #[cfg(windows)]
        let (name, body) = (
            "agy.cmd",
            "@echo off\r\nif \"%~1\"==\"--version\" (echo 1.6.3 1>&2 & exit /b 0)\r\nif \"%~1\"==\"login\" (exit /b 0)\r\ntype \"%~dp0report.json\"\r\n",
        );
        #[cfg(not(windows))]
        let (name, body) = (
            "agy",
            "#!/bin/sh\nhere=$(dirname \"$0\")\nif [ \"$1\" = --version ]; then echo 1.6.3 >&2; elif [ \"$1\" = login ]; then exit 0; else cat \"$here/report.json\"; fi\n",
        );
        let bin = dir.path().join(name);
        fs::write(&bin, body).expect("cli");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&bin, fs::Permissions::from_mode(0o700)).expect("mode");
        }
        let snapshot = collect_antigravity_cli(&bin, "antigravity", 99);
        assert_eq!(snapshot["status"], "ok", "{snapshot}");
        assert_eq!(snapshot["windows"][0]["usedPercent"], 60.0);
    }

    #[test]
    fn cli_collection_maps_signed_out_to_auth_missing_without_calling_usage() {
        let dir = tempfile::tempdir().expect("fixture");
        fs::write(dir.path().join("signed-out"), "").expect("state");
        fs::write(dir.path().join("report.json"), "").expect("report");
        let snapshot = collect_antigravity_cli(&cli(dir.path(), "1.6.3"), "antigravity", 99);
        assert_eq!(snapshot["status"], "auth-missing", "{snapshot}");
        let asked = fs::read_to_string(dir.path().join("asked")).expect("calls");
        assert!(!asked.contains("/usage"), "{asked}");
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod muse_cli_tests {
    use super::*;

    /// A CLI of `version` whose `usage` fails, saying `complaint`.
    fn cli(dir: &std::path::Path, version: &str, complaint: &str) -> PathBuf {
        #[cfg(windows)]
        let (name, body) = (
            "muse.cmd",
            format!(
                "@echo off\r\nif \"%~1\"==\"--version\" (echo muse {version}& exit /b 0)\r\necho {complaint} 1>&2\r\nexit /b 1\r\n"
            ),
        );
        #[cfg(not(windows))]
        let (name, body) = (
            "muse",
            format!(
                "#!/bin/sh\nif [ \"$1\" = --version ]; then echo muse {version}; exit 0; fi\necho '{complaint}' >&2\nexit 1\n"
            ),
        );
        let path = dir.join(name);
        fs::write(&path, body).expect("cli");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).expect("mode");
        }
        path
    }

    #[test]
    fn an_old_cli_is_unsupported_and_no_cli_text_is_kept() {
        let dir = tempfile::tempdir().expect("fixture");
        let read = |version, complaint| {
            read_muse_cli_report(&cli(dir.path(), version, complaint), "muse", 7).snapshot
        };
        let private = "quota service failed for someone@example.invalid";
        assert_eq!(read("1.4.12", private)["status"], "unsupported");
        let failed = read("1.4.13", private);
        assert_eq!(failed["status"], "error");
        assert!(!failed.to_string().contains("someone"), "{failed}");
        assert_eq!(read("1.5.0", "not logged in")["status"], "auth-missing");
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod region_override_tests {
    use super::super::test_server::context;
    use super::*;

    #[test]
    fn a_zai_api_host_names_the_region_over_https_only() {
        let endpoint = |raw| zai_host_endpoint(raw);
        assert_eq!(
            endpoint("open.bigmodel.cn").as_deref(),
            Some("https://open.bigmodel.cn/api/monitor/usage/quota/limit")
        );
        assert_eq!(
            endpoint("'https://open.bigmodel.cn/quota'").as_deref(),
            Some("https://open.bigmodel.cn/quota")
        );
        assert_eq!(endpoint("http://open.bigmodel.cn"), None);
        assert_eq!(endpoint("https://user:pw@open.bigmodel.cn"), None);
    }

    #[test]
    fn a_qoder_host_override_is_completed_to_the_usage_path() {
        let home = tempfile::tempdir().expect("home");
        let mut ctx = context("qoder", home.path());
        assert_eq!(qoder_token_endpoint(&ctx), None);
        for (raw, expected) in [
            ("qoder.example.test", "/api/v2/me/usages/big_model_credits"),
            (
                "https://qoder.example.test/api/v2/",
                "/api/v2/me/usages/big_model_credits",
            ),
            (
                "https://qoder.example.test/x/api/v2/me",
                "/x/api/v2/me/usages/big_model_credits",
            ),
        ] {
            ctx.env_overrides
                .insert("QODER_BASE_URL".into(), raw.into());
            assert_eq!(
                qoder_token_endpoint(&ctx),
                Some(format!("https://qoder.example.test{expected}")),
                "{raw}"
            );
        }
        ctx.env_overrides
            .insert("QODER_ENDPOINT".into(), "http://plain.test".into());
        assert_eq!(qoder_token_endpoint(&ctx), None);
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod fx_state_tests {
    use super::super::test_server::context;
    use super::*;

    #[test]
    fn windows_reports_unsupported_without_looking_for_fx() {
        let home = tempfile::tempdir().expect("home");
        let ctx = context("fx", home.path());
        let snapshot = collect_fx_on(&ctx, true);
        assert_eq!(snapshot["status"], "unsupported");
    }

    #[test]
    fn missing_binary_reports_app_not_running() {
        let home = tempfile::tempdir().expect("home");
        let mut ctx = context("fx", home.path());
        ctx.env_overrides
            .insert("PATH".into(), home.path().to_string_lossy().into_owned());
        let snapshot = collect_fx_on(&ctx, false);
        assert_eq!(snapshot["status"], "app-not-running");
        assert_eq!(snapshot["error"], "fx is not installed");
    }
}
