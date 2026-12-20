//! OAuth / Connect-RPC / API-token usage collectors: Claude, Codex, Copilot,
//! Gemini, Command Code, and Devin.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};
#[cfg(any(target_os = "macos", test))]
use unicode_normalization::UnicodeNormalization;

use crate::native_supervisor::binary_exec::resolve_binary;

#[cfg(target_os = "macos")]
use super::super::secrets::read_mac_keychain_password;
use super::super::secrets::{find_windows_credential_matching, read_windows_credential_target};
use super::{
    CollectorContext, HttpReply, clamp_percent, http_request, json_f64, parse_retry_after,
    simple_snapshot, to_epoch_ms,
};

// ── Claude ─────────────────────────────────────────────────────────────────

const CLAUDE_USAGE_ENDPOINT: &str = "https://api.anthropic.com/api/oauth/usage";
const CLAUDE_OAUTH_BETA: &str = "oauth-2025-04-20";
const CLAUDE_RATE_LIMIT_COOLDOWN_MS: u64 = 5 * 60_000;

struct ClaudeCreds {
    access_token: String,
    plan: Option<String>,
    authenticated_as: Option<String>,
}

fn title_case(value: &str) -> String {
    value
        .split(|c: char| c.is_whitespace() || c == '_' || c == '-')
        .filter(|s| !s.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => {
                    format!(
                        "{}{}",
                        first.to_uppercase(),
                        chars.as_str().to_ascii_lowercase()
                    )
                }
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn format_claude_plan(value: Option<&str>, rate_limit_tier: Option<&str>) -> Option<String> {
    let trimmed = value?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower == "ultra" || lower == "ultra subscription" {
        return Some("Ultra".to_owned());
    }
    if lower == "max" || lower == "max subscription" {
        let tier = rate_limit_tier.unwrap_or("").trim().to_ascii_lowercase();
        return Some(if tier.ends_with("_20x") {
            "Ultra".to_owned()
        } else {
            "Max".to_owned()
        });
    }
    if lower.ends_with("subscription") {
        Some(title_case(trimmed))
    } else {
        Some(format!("{} Subscription", title_case(trimmed)))
    }
}

fn parse_claude_creds_blob(raw: &str, email_fallback: Option<String>) -> Option<ClaudeCreds> {
    let val: Value = serde_json::from_str(raw).ok()?;
    let oauth = val.get("claudeAiOauth").unwrap_or(&val);
    let access_token = oauth["accessToken"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_owned();
    let plan = format_claude_plan(
        oauth["subscriptionType"].as_str(),
        oauth["rateLimitTier"].as_str(),
    );
    let authenticated_as = oauth["email"]
        .as_str()
        .or_else(|| val["oauthAccount"]["emailAddress"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or(email_fallback);
    Some(ClaudeCreds {
        access_token,
        plan,
        authenticated_as,
    })
}

#[cfg(any(target_os = "macos", test))]
fn claude_keychain_services(
    config_dir: Option<&str>,
    secure_dir: Option<&str>,
    default_dir: &str,
    custom_oauth: bool,
) -> Vec<String> {
    let use_default = secure_dir.map_or(config_dir.is_none_or(str::is_empty), str::is_empty);
    let suffix = if use_default {
        String::new()
    } else {
        let dir = secure_dir
            .or(config_dir)
            .filter(|s| !s.is_empty())
            .unwrap_or(default_dir);
        let normalized: String = dir.nfc().collect();
        format!("-{}", &crate::auth::sha256_hex(&normalized)[..8])
    };
    let mut names = vec![format!("Claude Code-credentials{suffix}")];
    if custom_oauth {
        names.push(format!("Claude Code-custom-oauth-credentials{suffix}"));
    }
    names.push(format!("Claude Code-local-oauth-credentials{suffix}"));
    names
}

#[cfg(any(target_os = "macos", test))]
fn claude_keychain_account(user: &str) -> &str {
    if !user.is_empty()
        && user
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
    {
        user
    } else {
        "claude-code-user"
    }
}

#[cfg(target_os = "macos")]
fn scoped_claude_keychain(ctx: &CollectorContext) -> Option<ClaudeCreds> {
    let default_dir = ctx.home_dir()?.join(".claude");
    let config_dir = ctx.env_var("CLAUDE_CONFIG_DIR");
    let secure_dir = ctx
        .env_overrides
        .get("CLAUDE_SECURESTORAGE_CONFIG_DIR")
        .cloned()
        .or_else(|| {
            if ctx.isolated_home {
                None
            } else {
                std::env::var("CLAUDE_SECURESTORAGE_CONFIG_DIR").ok()
            }
        });
    let user = ctx
        .env_var("USER")
        .or_else(|| {
            let mut command = std::process::Command::new("/usr/bin/id");
            command.arg("-un");
            let output = crate::native_supervisor::binary_exec::run_command_with_timeout(
                command,
                std::time::Duration::from_secs(2),
            )
            .ok()?;
            output
                .status
                .success()
                .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
        })
        .unwrap_or_default();
    let account = claude_keychain_account(&user);
    let services = claude_keychain_services(
        config_dir.as_deref(),
        secure_dir.as_deref(),
        default_dir.to_str()?,
        ctx.env_var("CLAUDE_CODE_CUSTOM_OAUTH_URL").is_some(),
    );
    if ctx.isolated_home && secure_dir.as_deref() == Some("") {
        return None;
    }
    services.iter().find_map(|service| {
        let blob = read_mac_keychain_password(service, Some(account))?;
        parse_claude_creds_blob(&blob, None)
    })
}

fn resolve_claude_creds(ctx: &CollectorContext) -> Option<ClaudeCreds> {
    if let Some(custom_dir) = ctx.env_var("CLAUDE_CONFIG_DIR") {
        if let Ok(raw) = fs::read_to_string(Path::new(&custom_dir).join(".credentials.json"))
            && let Some(creds) = parse_claude_creds_blob(&raw, None)
        {
            return Some(creds);
        }
        #[cfg(target_os = "macos")]
        return scoped_claude_keychain(ctx);
        #[cfg(not(target_os = "macos"))]
        return None;
    }
    if ctx.isolated_home {
        return None;
    }
    let email_fallback = ctx.home_dir().and_then(|h| {
        let raw = fs::read_to_string(h.join(".claude.json")).ok()?;
        let parsed: Value = serde_json::from_str(&raw).ok()?;
        parsed["oauthAccount"]["emailAddress"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    });

    if let Some(home) = ctx.home_dir() {
        for dir in [home.join(".claude"), home.join(".config").join("claude")] {
            if let Ok(raw) = fs::read_to_string(dir.join(".credentials.json"))
                && let Some(creds) = parse_claude_creds_blob(&raw, email_fallback.clone())
            {
                return Some(creds);
            }
        }
    }

    if let Some(blob) = find_windows_credential_matching(|target, secret| {
        let lower_secret = secret.to_ascii_lowercase();
        let lower_target = target.to_ascii_lowercase();
        lower_secret.contains("claudeaioauth")
            || (lower_target.contains("claude") && lower_secret.contains("accesstoken"))
    }) && let Some(creds) = parse_claude_creds_blob(&blob, email_fallback.clone())
    {
        return Some(creds);
    }
    #[cfg(target_os = "macos")]
    if let Some(creds) = scoped_claude_keychain(ctx) {
        return Some(creds);
    }
    None
}

fn normalize_claude_percent(val: &Value) -> Option<f64> {
    let n = json_f64(val)?;
    (n >= 0.0).then(|| clamp_percent(n))
}

pub fn parse_claude_usage(
    body: &Value,
    now_ms: u64,
    plan: Option<&str>,
    authenticated_as: Option<&str>,
) -> Value {
    let mut windows: Vec<Value> = Vec::new();
    let fixed_specs = [
        ("session-5h", "Session (5h)", body.get("five_hour")),
        ("weekly", "Weekly", body.get("seven_day")),
        ("weekly-opus", "Weekly (Opus)", body.get("seven_day_opus")),
        (
            "weekly-sonnet",
            "Weekly (Sonnet)",
            body.get("seven_day_sonnet"),
        ),
        (
            "weekly-fable",
            "Weekly (Fable)",
            body.get("seven_day_fable")
                .filter(|v| !v.is_null())
                .or_else(|| body.get("seven_day_fable_5")),
        ),
    ];
    for (id, label, raw_opt) in fixed_specs {
        if let Some(raw) = raw_opt
            && let Some(pct) = normalize_claude_percent(&raw["utilization"])
        {
            let mut w = Map::new();
            w.insert("id".into(), json!(id));
            w.insert("label".into(), json!(label));
            w.insert("usedPercent".into(), json!(pct));
            w.insert("unit".into(), json!("percent"));
            if let Some(resets_at) = to_epoch_ms(&raw["resets_at"]) {
                w.insert("resetsAt".into(), json!(resets_at));
            }
            windows.push(Value::Object(w));
        }
    }

    if let Some(limits) = body.get("limits").and_then(Value::as_array) {
        for limit in limits {
            let Some(pct) = normalize_claude_percent(&limit["percent"]) else {
                continue;
            };
            let target = match limit["kind"].as_str() {
                Some("session") => Some(("session-5h", "Session (5h)")),
                Some("weekly_all") => Some(("weekly", "Weekly")),
                Some("weekly_scoped") => {
                    match limit["scope"]["model"]["display_name"]
                        .as_str()
                        .map(|s| s.trim().to_ascii_lowercase())
                        .as_deref()
                    {
                        Some("opus") => Some(("weekly-opus", "Weekly (Opus)")),
                        Some("sonnet") => Some(("weekly-sonnet", "Weekly (Sonnet)")),
                        Some("fable") => Some(("weekly-fable", "Weekly (Fable)")),
                        _ => None,
                    }
                }
                _ => None,
            };
            let Some((id, label)) = target else {
                continue;
            };
            if windows.iter().any(|w| w["id"].as_str() == Some(id)) {
                continue;
            }
            let mut w = Map::new();
            w.insert("id".into(), json!(id));
            w.insert("label".into(), json!(label));
            w.insert("usedPercent".into(), json!(pct));
            w.insert("unit".into(), json!("percent"));
            if let Some(resets_at) = to_epoch_ms(&limit["resets_at"]) {
                w.insert("resetsAt".into(), json!(resets_at));
            }
            windows.push(Value::Object(w));
        }
    }

    if let Some(extra) = body
        .get("extra_usage")
        .filter(|e| e["is_enabled"].as_bool() == Some(true))
    {
        let used_cents = json_f64(&extra["used_credits"]);
        let limit_cents = json_f64(&extra["monthly_limit"]);
        let pct = normalize_claude_percent(&extra["utilization"])
            .or_else(|| {
                if let (Some(u), Some(l)) = (used_cents, limit_cents)
                    && l > 0.0
                {
                    Some(clamp_percent((u / l) * 100.0))
                } else {
                    None
                }
            })
            .unwrap_or(0.0);
        let mut w = Map::new();
        w.insert("id".into(), json!("extra-usage"));
        w.insert("label".into(), json!("Extra usage"));
        w.insert("usedPercent".into(), json!(pct));
        w.insert("unit".into(), json!("usd"));
        if let Some(u) = used_cents {
            w.insert("used".into(), json!(u / 100.0));
        }
        if let Some(l) = limit_cents {
            w.insert("limit".into(), json!(l / 100.0));
        }
        w.insert(
            "currency".into(),
            json!(extra["currency"].as_str().unwrap_or("USD")),
        );
        windows.push(Value::Object(w));
    }

    let mut snap = Map::new();
    snap.insert("providerId".into(), json!("claude"));
    snap.insert("status".into(), json!("ok"));
    snap.insert("windows".into(), Value::Array(windows));
    snap.insert("fetchedAt".into(), json!(now_ms));
    if let Some(p) = plan.filter(|s| !s.is_empty()) {
        snap.insert("plan".into(), json!(p));
    }
    if let Some(a) = authenticated_as.filter(|s| !s.is_empty()) {
        snap.insert("authenticatedAs".into(), json!(a));
    }
    Value::Object(snap)
}

pub fn collect_claude(ctx: &CollectorContext) -> Value {
    let Some(creds) = resolve_claude_creds(ctx) else {
        return simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
    };
    let auth_header = format!("Bearer {}", creds.access_token);
    let reply = match http_request(
        &ctx.http,
        "GET",
        CLAUDE_USAGE_ENDPOINT,
        &[
            ("Authorization", &auth_header),
            ("anthropic-beta", CLAUDE_OAUTH_BETA),
            ("Accept", "application/json"),
            ("User-Agent", "claude-code/2.1.0"),
        ],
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
            Some(&format!("access token rejected ({})", reply.status)),
            None,
        );
    }
    if reply.status == 429 {
        let until = parse_retry_after(&reply.headers, ctx.now_ms)
            .unwrap_or(ctx.now_ms + CLAUDE_RATE_LIMIT_COOLDOWN_MS);
        return simple_snapshot(
            &ctx.provider_id,
            "rate-limited",
            ctx.now_ms,
            None,
            Some(until),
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
    ctx.with_provider_id(parse_claude_usage(
        &parsed,
        ctx.now_ms,
        creds.plan.as_deref(),
        creds.authenticated_as.as_deref(),
    ))
}

// ── Codex ──────────────────────────────────────────────────────────────────

const CODEX_USAGE_ENDPOINT: &str = "https://chatgpt.com/backend-api/wham/usage";
const CODEX_SESSION_MINUTES: f64 = 300.0;
const CODEX_WEEKLY_MINUTES: f64 = 10_080.0;

struct CodexCreds {
    access_token: String,
    account_id: Option<String>,
}

fn resolve_codex_creds(ctx: &CollectorContext) -> Option<CodexCreds> {
    let auth_path = if let Some(home) = ctx.env_var("CODEX_HOME") {
        PathBuf::from(home).join("auth.json")
    } else if ctx.isolated_home {
        return None;
    } else {
        ctx.home_dir()?.join(".codex").join("auth.json")
    };
    let raw = fs::read_to_string(auth_path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let access_token = val["tokens"]["access_token"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_owned();
    let account_id = val["tokens"]["account_id"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    Some(CodexCreds {
        access_token,
        account_id,
    })
}

fn format_codex_plan_label(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mapped = match trimmed.to_ascii_lowercase().as_str() {
        "free" => Some("ChatGPT Free"),
        "go" => Some("ChatGPT Go"),
        "plus" => Some("ChatGPT Plus"),
        "pro" => Some("ChatGPT Pro 20x"),
        "prolite" => Some("ChatGPT Pro 5x"),
        "team" => Some("ChatGPT Team"),
        "business" => Some("ChatGPT Business"),
        "enterprise" => Some("ChatGPT Enterprise"),
        "edu" => Some("ChatGPT Edu"),
        _ => None,
    };
    if let Some(m) = mapped {
        return Some(m.to_owned());
    }
    let mut chars = trimmed.chars();
    Some(match chars.next() {
        Some(f) => format!("{}{}", f.to_uppercase(), chars.as_str()),
        None => trimmed.to_owned(),
    })
}

fn codex_window_cadence(raw: Option<&Value>, fallback: &'static str) -> &'static str {
    let Some(w) = raw else {
        return fallback;
    };
    let limit_secs = json_f64(&w["limit_window_seconds"]);
    let window_mins = json_f64(&w["window_minutes"]).or_else(|| limit_secs.map(|s| s / 60.0));
    if let Some(m) = window_mins {
        if (m - CODEX_WEEKLY_MINUTES).abs() < 0.5 {
            return "weekly";
        }
        if (m - CODEX_SESSION_MINUTES).abs() < 0.5 {
            return "session-5h";
        }
    }
    fallback
}

fn codex_window_reset(raw: &Value, now_ms: u64) -> Option<u64> {
    to_epoch_ms(&raw["reset_at"])
        .or_else(|| to_epoch_ms(&raw["resets_at"]))
        .or_else(|| {
            json_f64(&raw["reset_after_seconds"]).map(|s| now_ms + (s * 1000.0).round() as u64)
        })
}

fn build_codex_window(
    id: &str,
    label: &str,
    raw: Option<&Value>,
    header_percent: Option<f64>,
    now_ms: u64,
) -> Option<Value> {
    let pct_raw = raw
        .and_then(|r| json_f64(&r["used_percent"]))
        .or(header_percent)?;
    if pct_raw < 0.0 {
        return None;
    }
    let mut w = Map::new();
    w.insert("id".into(), json!(id));
    w.insert("label".into(), json!(label));
    w.insert("usedPercent".into(), json!(clamp_percent(pct_raw)));
    w.insert("unit".into(), json!("percent"));
    if let Some(r) = raw
        && let Some(reset_ms) = codex_window_reset(r, now_ms)
    {
        w.insert("resetsAt".into(), json!(reset_ms));
    }
    Some(Value::Object(w))
}

fn codex_limit_id(raw: &str) -> String {
    let slug: String = raw
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let collapsed = slug.trim_matches('-').to_owned();
    if collapsed.is_empty() {
        "additional".to_owned()
    } else {
        collapsed
    }
}

pub fn parse_codex_usage(body: &Value, headers: &HashMap<String, String>, now_ms: u64) -> Value {
    let primary_header = headers
        .get("x-codex-primary-used-percent")
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|n| n.is_finite());
    let secondary_header = headers
        .get("x-codex-secondary-used-percent")
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|n| n.is_finite());

    let mut windows = Vec::new();
    let primary_raw = body.pointer("/rate_limit/primary_window");
    let primary_cadence = codex_window_cadence(primary_raw, "session-5h");
    if let Some(w) = build_codex_window(
        primary_cadence,
        if primary_cadence == "weekly" {
            "Weekly"
        } else {
            "Session (5h)"
        },
        primary_raw,
        primary_header,
        now_ms,
    ) {
        windows.push(w);
    }

    let secondary_raw = body.pointer("/rate_limit/secondary_window");
    let secondary_cadence = codex_window_cadence(secondary_raw, "weekly");
    if let Some(w) = build_codex_window(
        secondary_cadence,
        if secondary_cadence == "weekly" {
            "Weekly"
        } else {
            "Session (5h)"
        },
        secondary_raw,
        secondary_header,
        now_ms,
    ) {
        windows.push(w);
    }

    if let Some(extras) = body["additional_rate_limits"].as_array() {
        for extra in extras {
            let feature = extra["metered_feature"]
                .as_str()
                .or_else(|| extra["limit_name"].as_str())
                .unwrap_or("additional");
            let id = codex_limit_id(feature);
            let label = extra["limit_name"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Additional Codex");
            let p_raw = extra.pointer("/rate_limit/primary_window");
            let p_cad = codex_window_cadence(p_raw, "session-5h");
            let p_lbl = if p_cad == "weekly" {
                format!("{label} Weekly")
            } else {
                format!("{label} (5h)")
            };
            if let Some(w) =
                build_codex_window(&format!("codex:{id}:{p_cad}"), &p_lbl, p_raw, None, now_ms)
            {
                windows.push(w);
            }
            let s_raw = extra.pointer("/rate_limit/secondary_window");
            let s_cad = codex_window_cadence(s_raw, "weekly");
            let s_lbl = if s_cad == "weekly" {
                format!("{label} Weekly")
            } else {
                format!("{label} (5h)")
            };
            if let Some(w) =
                build_codex_window(&format!("codex:{id}:{s_cad}"), &s_lbl, s_raw, None, now_ms)
            {
                windows.push(w);
            }
        }
    }

    let mut snap = Map::new();
    snap.insert("providerId".into(), json!("codex"));
    snap.insert("status".into(), json!("ok"));
    snap.insert("windows".into(), Value::Array(windows));
    snap.insert("fetchedAt".into(), json!(now_ms));
    if let Some(plan) = format_codex_plan_label(body["plan_type"].as_str()) {
        snap.insert("plan".into(), json!(plan));
    }
    let balance = json_f64(&body["credits"]["balance"])
        .map(|b| b.max(0.0))
        .or_else(|| {
            if body["credits"]["has_credits"].as_bool() == Some(false) {
                Some(0.0)
            } else {
                headers
                    .get("x-codex-credits-balance")
                    .and_then(|s| s.trim().parse::<f64>().ok())
                    .filter(|n| n.is_finite())
                    .map(|b| b.max(0.0))
            }
        });
    if let Some(bal) = balance {
        let mut credits = Map::new();
        credits.insert("balance".into(), json!(bal));
        if body["credits"]["unlimited"].as_bool() == Some(true) {
            credits.insert("unlimited".into(), json!(true));
        }
        snap.insert("credits".into(), Value::Object(credits));
    } else if body["credits"]["unlimited"].as_bool() == Some(true) {
        snap.insert("credits".into(), json!({ "balance": 0, "unlimited": true }));
    }
    Value::Object(snap)
}

pub fn collect_codex(ctx: &CollectorContext) -> Value {
    let Some(creds) = resolve_codex_creds(ctx) else {
        return simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
    };
    let auth_header = format!("Bearer {}", creds.access_token);
    let mut headers: Vec<(&str, &str)> = vec![
        ("Authorization", &auth_header),
        ("Accept", "application/json"),
        ("User-Agent", "codex-cli"),
    ];
    let acct_id = creds.account_id.unwrap_or_default();
    if !acct_id.is_empty() {
        headers.push(("ChatGPT-Account-Id", &acct_id));
    }
    let reply = match http_request(&ctx.http, "GET", CODEX_USAGE_ENDPOINT, &headers, None) {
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
        let until = parse_retry_after(&reply.headers, ctx.now_ms);
        return simple_snapshot(&ctx.provider_id, "rate-limited", ctx.now_ms, None, until);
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
    ctx.with_provider_id(parse_codex_usage(&parsed, &reply.headers, ctx.now_ms))
}

// ── GitHub Copilot ─────────────────────────────────────────────────────────

const COPILOT_USER_ENDPOINT: &str = "https://api.github.com/copilot_internal/user";

fn resolve_copilot_token(ctx: &CollectorContext) -> Option<String> {
    if let Some(secret) = ctx.secret("token") {
        return Some(secret);
    }
    for var in ["COPILOT_GITHUB_TOKEN", "COPILOT_API_TOKEN"] {
        if let Some(val) = ctx.env_var(var) {
            return Some(val);
        }
    }
    let cfg_path = if let Some(home) = ctx.env_var("COPILOT_HOME") {
        PathBuf::from(home).join("config.json")
    } else if !ctx.isolated_home {
        ctx.home_dir()?.join(".copilot").join("config.json")
    } else {
        return None;
    };
    if let Ok(raw) = fs::read_to_string(cfg_path)
        && let Ok(val) = serde_json::from_str::<Value>(&raw)
        && let Some(host) = val["lastLoggedInUser"]["host"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        && let Some(login) = val["lastLoggedInUser"]["login"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        let target = format!("copilot-cli/{host}:{login}");
        if let Some(tok) = read_windows_credential_target(&target) {
            return Some(tok);
        }
    }
    None
}

#[test]
fn free_copilot_sku_takes_precedence_over_individual_account_type() {
    let free = json!({"copilot_plan":"individual","access_type_sku":"free_limited_copilot"});
    assert_eq!(parse_copilot_usage(&free, 0)["plan"], "Copilot Free");
    assert_eq!(
        parse_copilot_usage(&json!({"copilot_plan":"individual"}), 0)["plan"],
        "Copilot Pro"
    );
}

fn copilot_plan_label(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    match trimmed.to_ascii_lowercase().as_str() {
        "free" => Some("Copilot Free".to_owned()),
        "individual" | "copilot_pro" => Some("Copilot Pro".to_owned()),
        "copilot_pro_plus" => Some("Copilot Pro+".to_owned()),
        "business" => Some("Copilot Business".to_owned()),
        "enterprise" => Some("Copilot Enterprise".to_owned()),
        _ => Some(trimmed.to_owned()),
    }
}

pub fn parse_copilot_usage(body: &Value, now_ms: u64) -> Value {
    let plan_kind = body["copilot_plan"]
        .as_str()
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let sku_kind = body["access_type_sku"]
        .as_str()
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    // GitHub also calls free personal accounts "individual". The SKU
    // distinguishes those from paid personal plans.
    let plan = if sku_kind == "free_limited_copilot" {
        copilot_plan_label(Some("free"))
    } else {
        copilot_plan_label(body["copilot_plan"].as_str())
    };
    let mut windows = Vec::new();
    let paid_reset = to_epoch_ms(&body["quota_reset_date"]);
    let premium = body.pointer("/quota_snapshots/premium_interactions");
    let unlimited_premium = premium.and_then(|q| q["unlimited"].as_bool()) == Some(true);

    if let Some(q) = premium
        && !unlimited_premium
    {
        let entitlement = json_f64(&q["entitlement"]);
        let remaining = json_f64(&q["remaining"]);
        let used_pct = json_f64(&q["percent_remaining"])
            .map(|r| 100.0 - r)
            .or_else(|| {
                if let (Some(e), Some(r)) = (entitlement, remaining)
                    && e > 0.0
                {
                    Some(((e - r) / e) * 100.0)
                } else {
                    None
                }
            });
        if let Some(pct) = used_pct {
            let mut w = Map::new();
            w.insert("id".into(), json!("monthly"));
            w.insert("label".into(), json!("Premium requests"));
            w.insert("usedPercent".into(), json!(clamp_percent(pct)));
            w.insert("unit".into(), json!("requests"));
            if let Some(resets_at) = paid_reset {
                w.insert("resetsAt".into(), json!(resets_at));
            }
            if let Some(e) = entitlement {
                w.insert("limit".into(), json!(e));
                if let Some(r) = remaining {
                    w.insert("used".into(), json!((e - r).max(0.0)));
                }
            }
            windows.push(Value::Object(w));
        }
    } else if plan_kind.is_empty() || plan_kind == "free" || sku_kind == "free_limited_copilot" {
        let remaining = json_f64(&body["limited_user_quotas"]["chat"]);
        let cap = json_f64(&body["monthly_quotas"]["chat"]);
        if let (Some(rem), Some(limit)) = (remaining, cap)
            && limit > 0.0
        {
            let free_reset = to_epoch_ms(&body["limited_user_reset_date"]).or(paid_reset);
            let mut w = Map::new();
            w.insert("id".into(), json!("monthly"));
            w.insert("label".into(), json!("Chat (monthly)"));
            w.insert(
                "usedPercent".into(),
                json!(clamp_percent(((limit - rem) / limit) * 100.0)),
            );
            w.insert("unit".into(), json!("requests"));
            w.insert("limit".into(), json!(limit));
            w.insert("used".into(), json!((limit - rem).max(0.0)));
            if let Some(resets_at) = free_reset {
                w.insert("resetsAt".into(), json!(resets_at));
            }
            windows.push(Value::Object(w));
        }
    }

    let mut snap = Map::new();
    snap.insert("providerId".into(), json!("copilot"));
    snap.insert("status".into(), json!("ok"));
    snap.insert("windows".into(), Value::Array(windows));
    snap.insert("fetchedAt".into(), json!(now_ms));
    if let Some(p) = plan {
        snap.insert("plan".into(), json!(p));
    }
    if let Some(login) = body["login"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        snap.insert("authenticatedAs".into(), json!(login));
    }
    if unlimited_premium {
        snap.insert("credits".into(), json!({ "balance": 0, "unlimited": true }));
    }
    Value::Object(snap)
}

// Ask gh to perform the authenticated read itself. Never export its token,
// inherit a project directory, or use the default account for a custom home.
#[cfg(target_os = "macos")]
fn github_cli_quota(ctx: &CollectorContext) -> Option<Value> {
    use crate::native_supervisor::binary_exec::{
        command_for_binary, run_command_with_output_limit,
    };
    if ctx.isolated_home || ctx.provider_id != "copilot" || ctx.env_var("COPILOT_HOME").is_some() {
        return None;
    }
    let gh = resolve_binary("gh")?;
    let args = ["api", "--hostname", "github.com", "/copilot_internal/user"].map(String::from);
    let mut cmd = command_for_binary(&gh, &args);
    cmd.current_dir(ctx.home_dir()?)
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1");
    let output =
        run_command_with_output_limit(cmd, std::time::Duration::from_secs(10), 256 * 1024).ok()?;
    if !output.status.success() {
        return None;
    }
    let body: Value = serde_json::from_slice(&output.stdout).ok()?;
    Some(copilot_snapshot(ctx, &body))
}

pub fn collect_copilot(ctx: &CollectorContext) -> Value {
    let Some(token) = resolve_copilot_token(ctx) else {
        #[cfg(target_os = "macos")]
        if let Some(snap) = github_cli_quota(ctx) {
            return snap;
        }
        return simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
    };
    let auth_header = format!("token {token}");
    let reply = match http_request(
        &ctx.http,
        "GET",
        COPILOT_USER_ENDPOINT,
        &[
            ("Authorization", &auth_header),
            ("Accept", "application/json"),
            ("Editor-Version", "vscode/1.99.0"),
            ("Editor-Plugin-Version", "copilot-chat/0.26.0"),
            ("User-Agent", "GitHubCopilotChat/0.26.0"),
            ("X-GitHub-Api-Version", "2025-04-01"),
        ],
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
    copilot_snapshot(ctx, &parsed)
}

fn copilot_snapshot(ctx: &CollectorContext, parsed: &Value) -> Value {
    let snap = parse_copilot_usage(parsed, ctx.now_ms);
    if snap["windows"].as_array().is_some_and(Vec::is_empty) && snap.get("plan").is_none() {
        return simple_snapshot(
            &ctx.provider_id,
            "auth-missing",
            ctx.now_ms,
            Some("Copilot usage login required"),
            None,
        );
    }
    ctx.with_provider_id(snap)
}

// ── Gemini ─────────────────────────────────────────────────────────────────

const GEMINI_LOAD_ENDPOINT: &str = "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
const GEMINI_QUOTA_ENDPOINT: &str =
    "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota";
const GEMINI_TOKEN_ENDPOINT: &str = "https://oauth2.googleapis.com/token";
const GEMINI_LOAD_BODY: &str = r#"{"metadata":{"ideType":"GEMINI_CLI","pluginType":"GEMINI"}}"#;

struct GeminiCreds {
    access_token: String,
    refresh_token: Option<String>,
    expiry_ms: Option<u64>,
    email: Option<String>,
}

fn gemini_config_dir(ctx: &CollectorContext) -> Option<PathBuf> {
    if let Some(custom) = ctx.env_var("GEMINI_CLI_HOME") {
        let p = PathBuf::from(custom);
        return Some(if p.file_name().is_some_and(|n| n == ".gemini") {
            p
        } else {
            p.join(".gemini")
        });
    }
    if let Some(custom) = ctx.env_var("GEMINI_HOME") {
        let p = PathBuf::from(custom);
        return Some(if p.file_name().is_some_and(|n| n == ".gemini") {
            p
        } else {
            p.join(".gemini")
        });
    }
    if ctx.isolated_home {
        return None;
    }
    ctx.home_dir().map(|h| h.join(".gemini"))
}

fn gemini_uses_api_key(ctx: &CollectorContext) -> bool {
    gemini_config_dir(ctx)
        .and_then(|dir| fs::read(dir.join("settings.json")).ok())
        .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
        .is_some_and(|v| v["security"]["auth"]["selectedType"] == "gemini-api-key")
}

fn parse_gemini_stored_token(raw: &str) -> Option<Value> {
    let val: Value = serde_json::from_str(raw).ok()?;
    let token = if val["token"].is_object() {
        val["token"].clone()
    } else {
        val
    };
    token["access_token"]
        .as_str()
        .or_else(|| token["accessToken"].as_str())
        .filter(|s| !s.trim().is_empty())?;
    Some(token)
}

#[cfg(test)]
mod gemini_stored_token_tests {
    use super::parse_gemini_stored_token;

    #[test]
    fn accepts_native_and_keychain_envelopes_only_with_a_token() {
        assert!(parse_gemini_stored_token(r#"{"access_token":"test"}"#).is_some());
        assert!(parse_gemini_stored_token(r#"{"token":{"accessToken":"test"}}"#).is_some());
        assert!(parse_gemini_stored_token(r#"{"token":{"accessToken":" "}}"#).is_none());
        assert!(parse_gemini_stored_token("{").is_none());
    }
}

fn resolve_gemini_creds(ctx: &CollectorContext) -> Option<GeminiCreds> {
    let dir = gemini_config_dir(ctx)?;
    let path = dir.join("oauth_creds.json");
    let val = match fs::read_to_string(&path) {
        Ok(raw) => parse_gemini_stored_token(&raw)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            // Keychain is shared with the default CLI profile only.
            if ctx.isolated_home
                || ctx.provider_id != "gemini"
                || ctx.env_var("GEMINI_CLI_HOME").is_some()
                || ctx.env_var("GEMINI_HOME").is_some()
            {
                return None;
            }
            #[cfg(target_os = "macos")]
            {
                let raw = read_mac_keychain_password("gemini-cli-oauth", Some("main-account"))?;
                parse_gemini_stored_token(&raw)?
            }
            #[cfg(not(target_os = "macos"))]
            return None;
        }
        Err(_) => return None,
    };
    let access_token = val["access_token"]
        .as_str()
        .or_else(|| val["accessToken"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_owned();
    let refresh_token = val["refresh_token"]
        .as_str()
        .or_else(|| val["refreshToken"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let expiry_ms = to_epoch_ms(&val["expiry_date"]).or_else(|| to_epoch_ms(&val["expiresAt"]));
    let email = fs::read_to_string(dir.join("google_accounts.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|g| {
            g["active"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        });
    Some(GeminiCreds {
        access_token,
        refresh_token,
        expiry_ms,
        email,
    })
}

fn extract_oauth_client_pair_from_js(content: &str) -> Option<(String, String)> {
    let find_quoted_after = |key: &str, hay: &str| -> Option<(String, usize)> {
        let pos = hay.find(key)?;
        let after = &hay[pos + key.len()..];
        let eq = after.find('=')?;
        let rhs = after[eq + 1..].trim_start();
        let quote = rhs.chars().next().filter(|c| *c == '\'' || *c == '"')?;
        let rest = &rhs[1..];
        let end = rest.find(quote)?;
        Some((rest[..end].to_owned(), pos + key.len() + eq + 2 + end))
    };
    let (client_id, end_id) = find_quoted_after("OAUTH_CLIENT_ID", content)?;
    let tail = &content[end_id..content.len().min(end_id + 400)];
    let (client_secret, _) = find_quoted_after("OAUTH_CLIENT_SECRET", tail)?;
    Some((client_id, client_secret))
}

fn discover_gemini_oauth_client() -> Option<(String, String)> {
    let bin = resolve_binary("gemini")?;
    let mut roots = Vec::new();
    if let Some(parent) = bin.parent() {
        roots.push(parent.to_path_buf());
        if let Some(gp) = parent.parent() {
            roots.push(gp.join("node_modules/@google/gemini-cli-core"));
            roots.push(
                gp.join("lib/node_modules/@google/gemini-cli/node_modules/@google/gemini-cli-core"),
            );
        }
    }
    if let Ok(canon) = fs::canonicalize(&bin)
        && let Some(p) = canon.parent()
    {
        for anc in p.ancestors().take(5) {
            roots.push(anc.join("node_modules/@google/gemini-cli-core"));
            roots.push(anc.to_path_buf());
        }
    }
    let rels = [
        "dist/src/code_assist/oauth2.js",
        "src/code_assist/oauth2.js",
        "oauth2.js",
    ];
    for root in roots {
        for rel in rels {
            if let Ok(text) = fs::read_to_string(root.join(rel))
                && let Some(pair) = extract_oauth_client_pair_from_js(&text)
            {
                return Some(pair);
            }
        }
    }
    None
}

fn gemini_refresh_matches_source(ctx: &CollectorContext, refresh_token: &str) -> bool {
    !gemini_uses_api_key(ctx)
        && resolve_gemini_creds(ctx)
            .and_then(|creds| creds.refresh_token)
            .is_some_and(|current| current == refresh_token)
}

fn refresh_gemini_access_token(
    ctx: &CollectorContext,
    refresh_token: &str,
) -> Result<Option<String>, ()> {
    if !gemini_refresh_matches_source(ctx, refresh_token) {
        return Err(());
    }
    let fresh = exchange_gemini_token(ctx, refresh_token);
    gemini_refresh_matches_source(ctx, refresh_token)
        .then_some(fresh)
        .ok_or(())
}

fn exchange_gemini_token(ctx: &CollectorContext, refresh_token: &str) -> Option<String> {
    let (client_id, client_secret) = discover_gemini_oauth_client()?;
    let encoded: String = form_urlencoded::Serializer::new(String::new())
        .append_pair("client_id", &client_id)
        .append_pair("client_secret", &client_secret)
        .append_pair("refresh_token", refresh_token)
        .append_pair("grant_type", "refresh_token")
        .finish();
    let reply = http_request(
        &ctx.http,
        "POST",
        GEMINI_TOKEN_ENDPOINT,
        &[("Content-Type", "application/x-www-form-urlencoded")],
        Some(&encoded),
    )
    .ok()?;
    if !(200..300).contains(&reply.status) {
        return None;
    }
    let parsed: Value = serde_json::from_str(&reply.body).ok()?;
    parsed["access_token"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn gemini_tier_label(tier: &Value) -> Option<String> {
    if tier.is_null() {
        return None;
    }
    if let Some(id) = tier["id"].as_str() {
        let mapped = match id {
            "free-tier" => Some("Gemini (Free)"),
            "legacy-tier" => Some("Gemini (Legacy)"),
            "standard-tier" => Some("Gemini Code Assist (Standard)"),
            "enterprise-tier" => Some("Gemini Code Assist (Enterprise)"),
            _ => None,
        };
        if let Some(m) = mapped {
            return Some(m.to_owned());
        }
    }
    tier["name"]
        .as_str()
        .or_else(|| tier["id"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn gemini_quota_group(model_id: &str) -> (String, String) {
    let lower = model_id.to_ascii_lowercase();
    if lower.contains("flash-lite") {
        return ("flash-lite".to_owned(), "Flash Lite".to_owned());
    }
    if lower.contains("flash") {
        return ("flash".to_owned(), "Flash".to_owned());
    }
    if lower.contains("pro") {
        return ("pro".to_owned(), "Pro".to_owned());
    }
    let cleaned = if let Some(idx) = lower.find("-preview").or_else(|| lower.find("-exp")) {
        model_id[..idx].to_owned()
    } else {
        model_id.to_owned()
    };
    (cleaned.clone(), cleaned)
}

struct GeminiGroupBucket {
    id: String,
    label: String,
    remaining_fraction: f64,
    resets_at: Option<u64>,
}

fn collect_gemini_buckets(node: &Value, out: &mut BTreeMap<String, GeminiGroupBucket>) {
    match node {
        Value::Array(arr) => {
            for item in arr {
                collect_gemini_buckets(item, out);
            }
        }
        Value::Object(obj) => {
            let model_id = obj
                .get("modelId")
                .or_else(|| obj.get("model"))
                .and_then(Value::as_str);
            if let Some(mid) = model_id
                && let Some(rem) = obj.get("remainingFraction").and_then(json_f64)
            {
                let clamped = rem.clamp(0.0, 1.0);
                let resets_at = obj
                    .get("resetTime")
                    .or_else(|| obj.get("resetsAt"))
                    .and_then(to_epoch_ms);
                let (id, label) = gemini_quota_group(mid);
                match out.get_mut(&id) {
                    Some(prev) if clamped < prev.remaining_fraction => {
                        prev.remaining_fraction = clamped;
                        prev.resets_at = resets_at.or(prev.resets_at);
                    }
                    Some(prev) if prev.resets_at.is_none() && resets_at.is_some() => {
                        prev.resets_at = resets_at;
                    }
                    None => {
                        out.insert(
                            id.clone(),
                            GeminiGroupBucket {
                                id,
                                label,
                                remaining_fraction: clamped,
                                resets_at,
                            },
                        );
                    }
                    _ => {}
                }
            }
            for val in obj.values() {
                collect_gemini_buckets(val, out);
            }
        }
        _ => {}
    }
}

pub fn parse_gemini_usage(load: &Value, quota: Option<&Value>, now_ms: u64) -> Value {
    let active_tier = load
        .get("paidTier")
        .filter(|v| !v.is_null())
        .or_else(|| load.get("currentTier"));
    let plan = active_tier
        .and_then(gemini_tier_label)
        .or_else(|| gemini_tier_label(&load["currentTier"]));

    let parse_credits = |tier: &Value| -> Option<Value> {
        let entries = tier.get("availableCredits")?.as_array()?;
        if entries.is_empty() {
            return None;
        }
        let mut total = 0.0;
        let mut saw = false;
        for entry in entries {
            if let Some(n) = json_f64(&entry["creditAmount"]) {
                total += n;
                saw = true;
            }
        }
        saw.then(|| json!({ "balance": total, "label": "AI credits" }))
    };
    let credits = active_tier
        .and_then(parse_credits)
        .or_else(|| parse_credits(&load["currentTier"]));

    let mut groups = BTreeMap::new();
    if let Some(q) = quota {
        collect_gemini_buckets(q, &mut groups);
    }
    let rank = |id: &str| match id {
        "flash" => 0,
        "flash-lite" => 1,
        "pro" => 2,
        _ => 3,
    };
    let mut bucket_list: Vec<GeminiGroupBucket> = groups.into_values().collect();
    bucket_list.sort_by_key(|b| (rank(&b.id), b.id.clone()));

    let windows: Vec<Value> = bucket_list
        .into_iter()
        .map(|b| {
            let mut w = Map::new();
            w.insert("id".into(), json!(format!("gemini:{}", b.id)));
            w.insert("label".into(), json!(b.label));
            w.insert(
                "usedPercent".into(),
                json!(clamp_percent((1.0 - b.remaining_fraction) * 100.0)),
            );
            w.insert("unit".into(), json!("requests"));
            if let Some(r) = b.resets_at {
                w.insert("resetsAt".into(), json!(r));
            }
            Value::Object(w)
        })
        .collect();

    let mut snap = Map::new();
    snap.insert("providerId".into(), json!("gemini"));
    snap.insert("status".into(), json!("ok"));
    snap.insert("windows".into(), Value::Array(windows));
    snap.insert("fetchedAt".into(), json!(now_ms));
    if let Some(p) = plan {
        snap.insert("plan".into(), json!(p));
    }
    if let Some(c) = credits {
        snap.insert("credits".into(), c);
    }
    Value::Object(snap)
}

pub fn collect_gemini(ctx: &CollectorContext) -> Value {
    // AI Studio API keys do not expose an account usage or remaining-quota API.
    // Ignore stale OAuth credentials when the CLI explicitly selects an API key.
    if gemini_uses_api_key(ctx) {
        return simple_snapshot(&ctx.provider_id, "unsupported", ctx.now_ms, None, None);
    }
    let Some(mut creds) = resolve_gemini_creds(ctx) else {
        return simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
    };
    if creds
        .expiry_ms
        .is_some_and(|exp| exp <= ctx.now_ms.saturating_add(60_000))
        && let Some(ref rt) = creds.refresh_token
    {
        match refresh_gemini_access_token(ctx, rt) {
            Ok(Some(token)) => creds.access_token = token,
            Ok(None) => {}
            Err(()) => {
                return simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
            }
        }
    }

    let post_with = |tok: &str, url: &str, body: &str| -> Result<HttpReply, String> {
        let auth = format!("Bearer {tok}");
        http_request(
            &ctx.http,
            "POST",
            url,
            &[
                ("Authorization", &auth),
                ("Content-Type", "application/json"),
                ("Accept", "application/json"),
            ],
            Some(body),
        )
    };

    let mut load_res = match post_with(&creds.access_token, GEMINI_LOAD_ENDPOINT, GEMINI_LOAD_BODY)
    {
        Ok(r) => r,
        Err(err) => {
            return simple_snapshot(&ctx.provider_id, "error", ctx.now_ms, Some(&err), None);
        }
    };
    if (load_res.status == 401 || load_res.status == 403)
        && let Some(ref rt) = creds.refresh_token
        && let Ok(Some(fresh)) = refresh_gemini_access_token(ctx, rt)
    {
        creds.access_token = fresh;
        if let Ok(retried) = post_with(&creds.access_token, GEMINI_LOAD_ENDPOINT, GEMINI_LOAD_BODY)
        {
            load_res = retried;
        }
    }
    if load_res.status == 401 || load_res.status == 403 {
        return simple_snapshot(
            &ctx.provider_id,
            "auth-missing",
            ctx.now_ms,
            Some(&format!("token rejected ({})", load_res.status)),
            None,
        );
    }
    if load_res.status == 429 {
        return simple_snapshot(
            &ctx.provider_id,
            "rate-limited",
            ctx.now_ms,
            None,
            parse_retry_after(&load_res.headers, ctx.now_ms),
        );
    }
    if !(200..300).contains(&load_res.status) {
        return simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some(&format!("HTTP {}", load_res.status)),
            None,
        );
    }
    let Ok(load_json) = serde_json::from_str::<Value>(&load_res.body) else {
        return simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some("invalid JSON response"),
            None,
        );
    };

    let quota_body = if let Some(proj) = load_json["cloudaicompanionProject"].as_str() {
        json!({ "project": proj }).to_string()
    } else {
        "{}".to_owned()
    };
    let quota_json = post_with(&creds.access_token, GEMINI_QUOTA_ENDPOINT, &quota_body)
        .ok()
        .filter(|r| (200..300).contains(&r.status))
        .and_then(|r| serde_json::from_str::<Value>(&r.body).ok());

    let mut snap = parse_gemini_usage(&load_json, quota_json.as_ref(), ctx.now_ms);
    if let Some(email) = creds.email
        && let Some(obj) = snap.as_object_mut()
    {
        obj.insert("authenticatedAs".into(), json!(email));
    }
    ctx.with_provider_id(snap)
}

// ── Command Code ───────────────────────────────────────────────────────────

const COMMANDCODE_BASE: &str = "https://api.commandcode.ai";

fn resolve_commandcode_token(ctx: &CollectorContext) -> Option<(String, Option<String>)> {
    if let Some(key) = ctx.env_var("COMMAND_CODE_API_KEY") {
        return Some((key, None));
    }
    if !ctx.isolated_home
        && let Some(home) = ctx.home_dir()
    {
        for rel in [".commandcode/auth.json", ".commandcode/credentials.json"] {
            if let Ok(raw) = fs::read_to_string(home.join(rel))
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
                && let Some(key) = val["apiKey"]
                    .as_str()
                    .or_else(|| val["api_key"].as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            {
                let user_name = val["userName"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                return Some((key.to_owned(), user_name));
            }
        }
    }
    None
}

fn commandcode_plan_spec(plan_id: &str) -> Option<(&'static str, f64)> {
    let norm = plan_id.trim().to_ascii_lowercase().replace('_', "-");
    let plans = [
        ("individual-provider", ("Provider", 15.0)),
        ("individual-pro-v1", ("Pro", 80.0)),
        ("individual-ultra", ("Ultra", 300.0)),
        ("individual-goat", ("GOAT", 70.0)),
        ("individual-max", ("Max", 150.0)),
        ("individual-pro", ("Pro", 30.0)),
        ("individual-go", ("Go", 10.0)),
        ("teams-pro", ("Teams Pro", 40.0)),
    ];
    plans
        .into_iter()
        .find(|(prefix, _)| norm.starts_with(prefix))
        .map(|(_, spec)| spec)
}

fn commandcode_rolling_window(id: &str, label: &str, limit: &Value) -> Option<Value> {
    if !limit.is_object() {
        return None;
    }
    let used = json_f64(&limit["used"]);
    let cap = json_f64(&limit["cap"]);
    if used.is_none() && cap.is_none() {
        return None;
    }
    let used_val = used.unwrap_or(0.0).max(0.0);
    let cap_val = cap.filter(|c| *c > 0.0);
    let used_pct = if let Some(c) = cap_val {
        ((used_val / c) * 100.0).clamp(0.0, 100.0)
    } else if used_val > 0.0 {
        100.0
    } else {
        0.0
    };
    let mut w = Map::new();
    w.insert("id".into(), json!(id));
    w.insert("label".into(), json!(label));
    w.insert("usedPercent".into(), json!(used_pct));
    w.insert("unit".into(), json!("usd"));
    w.insert("currency".into(), json!("USD"));
    w.insert("used".into(), json!((used_val * 10000.0).round() / 10000.0));
    if let Some(c) = cap_val {
        w.insert("limit".into(), json!((c * 10000.0).round() / 10000.0));
    }
    if let Some(reset_ms) = to_epoch_ms(&limit["resetAt"]) {
        w.insert("resetsAt".into(), json!(reset_ms));
    }
    Some(Value::Object(w))
}

pub fn parse_commandcode_usage(
    credits_body: &Value,
    summary_body: &Value,
    subs_body: &Value,
    whoami_body: Option<&Value>,
    now_ms: u64,
    fallback_user: Option<&str>,
) -> Value {
    let credits = credits_body.get("credits");
    let window_limits = credits_body
        .get("windowLimits")
        .filter(|v| v.is_object())
        .or_else(|| credits.and_then(|c| c.get("windowLimits")));
    let subscription = subs_body.get("data");

    let monthly_rem = credits
        .and_then(|c| json_f64(&c["monthlyCredits"]))
        .unwrap_or(0.0)
        .max(0.0);
    let purchased_rem = credits
        .and_then(|c| json_f64(&c["purchasedCredits"]))
        .unwrap_or(0.0)
        .max(0.0);
    let free_rem = credits
        .and_then(|c| json_f64(&c["freeCredits"]))
        .unwrap_or(0.0)
        .max(0.0);
    let total_remaining = monthly_rem + purchased_rem + free_rem;
    let total_spent = json_f64(&summary_body["totalCost"]).unwrap_or(0.0).max(0.0);

    let plan_id = subscription.and_then(|s| s["planId"].as_str());
    let known_plan = plan_id.and_then(commandcode_plan_spec);
    let active_alloc = if subscription.and_then(|s| s["status"].as_str()) == Some("active") {
        known_plan.map(|(_, alloc)| alloc)
    } else {
        None
    };
    let total_pool = if let Some(alloc) = active_alloc {
        alloc.max(monthly_rem) + purchased_rem + free_rem
    } else {
        total_spent + total_remaining
    };
    let used = (total_pool - total_remaining).max(0.0);
    let used_pct = if total_pool > 0.0 {
        ((used / total_pool) * 100.0).clamp(0.0, 100.0)
    } else {
        0.0
    };

    let mut windows = Vec::new();
    if let Some(wl) = window_limits {
        if let Some(w) = commandcode_rolling_window("session-5h", "5-hour limit", &wl["fiveHour"]) {
            windows.push(w);
        }
        if let Some(w) = commandcode_rolling_window("weekly", "Weekly limit", &wl["weekly"]) {
            windows.push(w);
        }
    }

    let has_credit_data =
        credits.is_some_and(|c| !c.is_null()) || json_f64(&summary_body["totalCost"]).is_some();
    let mut monthly = Map::new();
    monthly.insert("id".into(), json!("monthly"));
    monthly.insert("label".into(), json!("Monthly credits"));
    monthly.insert("usedPercent".into(), json!(used_pct));
    monthly.insert("unit".into(), json!("usd"));
    monthly.insert("currency".into(), json!("USD"));
    if has_credit_data {
        monthly.insert("used".into(), json!((used * 10000.0).round() / 10000.0));
    }
    if total_pool > 0.0 {
        monthly.insert(
            "limit".into(),
            json!((total_pool * 10000.0).round() / 10000.0),
        );
    }
    if let Some(end) = subscription.and_then(|s| to_epoch_ms(&s["currentPeriodEnd"])) {
        monthly.insert("resetsAt".into(), json!(end));
    }
    windows.push(Value::Object(monthly));

    let plan = known_plan.map(|(l, _)| l.to_owned()).or_else(|| {
        plan_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    });
    let auth_as = whoami_body
        .and_then(|w| {
            w["user"]["email"]
                .as_str()
                .or_else(|| w["user"]["userName"].as_str())
                .or_else(|| w["user"]["name"].as_str())
                .or_else(|| w["org"]["name"].as_str())
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(fallback_user);

    let mut snap = Map::new();
    snap.insert("providerId".into(), json!("commandcode"));
    snap.insert("status".into(), json!("ok"));
    snap.insert("windows".into(), Value::Array(windows));
    snap.insert("fetchedAt".into(), json!(now_ms));
    if let Some(p) = plan {
        snap.insert("plan".into(), json!(p));
    }
    if let Some(a) = auth_as {
        snap.insert("authenticatedAs".into(), json!(a));
    }
    Value::Object(snap)
}

pub fn collect_commandcode(ctx: &CollectorContext) -> Value {
    let Some((api_key, fallback_user)) = resolve_commandcode_token(ctx) else {
        return simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
    };
    let auth = format!("Bearer {api_key}");
    let get = |url: &str| -> Result<HttpReply, String> {
        http_request(
            &ctx.http,
            "GET",
            url,
            &[
                ("Authorization", &auth),
                ("Accept", "application/json"),
                ("Content-Type", "application/json"),
            ],
            None,
        )
    };

    let whoami_reply = get(&format!("{COMMANDCODE_BASE}/alpha/whoami"));
    let whoami_json = whoami_reply
        .as_ref()
        .ok()
        .filter(|r| (200..300).contains(&r.status))
        .and_then(|r| serde_json::from_str::<Value>(&r.body).ok());
    let org_id = whoami_json
        .as_ref()
        .and_then(|w| w["org"]["id"].as_str())
        .map(str::to_owned);
    let org_suffix = org_id
        .as_deref()
        .map(|id| {
            format!(
                "?{}",
                form_urlencoded::Serializer::new(String::new())
                    .append_pair("orgId", id)
                    .finish()
            )
        })
        .unwrap_or_default();

    let credits_reply = match get(&format!(
        "{COMMANDCODE_BASE}/alpha/billing/credits{org_suffix}"
    )) {
        Ok(r) => r,
        Err(err) => {
            return simple_snapshot(&ctx.provider_id, "error", ctx.now_ms, Some(&err), None);
        }
    };
    if credits_reply.status == 401 || credits_reply.status == 403 {
        return simple_snapshot(
            &ctx.provider_id,
            "auth-missing",
            ctx.now_ms,
            Some(&format!("token rejected ({})", credits_reply.status)),
            None,
        );
    }
    if credits_reply.status == 429 {
        return simple_snapshot(
            &ctx.provider_id,
            "rate-limited",
            ctx.now_ms,
            None,
            parse_retry_after(&credits_reply.headers, ctx.now_ms),
        );
    }
    if !(200..300).contains(&credits_reply.status) {
        return simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some(&format!("HTTP {}", credits_reply.status)),
            None,
        );
    }
    let Ok(credits_json) = serde_json::from_str::<Value>(&credits_reply.body) else {
        return simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some("invalid JSON response"),
            None,
        );
    };
    let subs_json = get(&format!(
        "{COMMANDCODE_BASE}/alpha/billing/subscriptions{org_suffix}"
    ))
    .ok()
    .filter(|r| (200..300).contains(&r.status))
    .and_then(|r| serde_json::from_str::<Value>(&r.body).ok())
    .unwrap_or(Value::Null);

    let mut summary_params = form_urlencoded::Serializer::new(String::new());
    if let Some(id) = org_id.as_deref() {
        summary_params.append_pair("orgId", id);
    }
    if let Some(since) = subs_json["data"]["currentPeriodStart"].as_str() {
        summary_params.append_pair("since", since);
    }
    let summary_q = summary_params.finish();
    let summary_url = if summary_q.is_empty() {
        format!("{COMMANDCODE_BASE}/alpha/usage/summary")
    } else {
        format!("{COMMANDCODE_BASE}/alpha/usage/summary?{summary_q}")
    };
    let summary_json = get(&summary_url)
        .ok()
        .filter(|r| (200..300).contains(&r.status))
        .and_then(|r| serde_json::from_str::<Value>(&r.body).ok())
        .unwrap_or(Value::Null);

    ctx.with_provider_id(parse_commandcode_usage(
        &credits_json,
        &summary_json,
        &subs_json,
        whoami_json.as_ref(),
        ctx.now_ms,
        fallback_user.as_deref(),
    ))
}

// ── Devin ──────────────────────────────────────────────────────────────────

fn resolve_devin_token(ctx: &CollectorContext) -> Option<(String, Option<String>)> {
    if let Some(key) = ctx
        .env_var("WINDSURF_API_KEY")
        .or_else(|| ctx.env_var("DEVIN_API_KEY"))
    {
        return Some((key, None));
    }
    let cred_path = if let Some(dir) = ctx.env_var("DEVIN_CONFIG_DIR") {
        PathBuf::from(dir).join("credentials.toml")
    } else if !ctx.isolated_home {
        let root = if cfg!(windows) {
            ctx.env_var("APPDATA")
                .map(PathBuf::from)
                .unwrap_or(ctx.home_dir()?.join("AppData/Roaming"))
        } else {
            ctx.env_var("XDG_DATA_HOME")
                .map(PathBuf::from)
                .unwrap_or(ctx.home_dir()?.join(".local/share"))
        };
        root.join("devin/credentials.toml")
    } else {
        return None;
    };
    let raw = fs::read_to_string(cred_path).ok()?;
    parse_devin_credentials(&raw)
}

fn parse_devin_credentials(raw: &str) -> Option<(String, Option<String>)> {
    let doc = raw.parse::<toml_edit::DocumentMut>().ok()?;
    let field = |name: &str| {
        doc.get(name)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
    };
    if let Some(key) = field("windsurf_api_key") {
        return Some((key.to_owned(), field("api_server_url").map(str::to_owned)));
    }
    let key = ["api_key", "apiKey", "key", "token"]
        .iter()
        .find_map(|name| field(name))?;
    let base = ["base_url", "baseUrl"].iter().find_map(|name| field(name));
    Some((key.to_owned(), base.map(str::to_owned)))
}

pub fn parse_devin_usage(data: &Value, now_ms: u64) -> Value {
    let plan_status = &data["userStatus"]["planStatus"];
    if !plan_status.is_object() {
        return simple_snapshot("devin", "error", now_ms, None, None);
    }
    let plan_name = plan_status["planInfo"]["planName"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let hide_daily = plan_status["planInfo"]["hideDailyQuota"].as_bool() == Some(true);

    let mut windows = Vec::new();
    let mut push_win = |id: &str, label: &str, rem_key: &str, reset_key: &str| {
        let rem = json_f64(&plan_status[rem_key]).map(|v| v.clamp(0.0, 100.0));
        let reset_sec = json_f64(&plan_status[reset_key]).filter(|v| *v > 0.0);
        if rem.is_none() && reset_sec.is_none() {
            return;
        }
        let mut w = Map::new();
        w.insert("id".into(), json!(id));
        w.insert("label".into(), json!(label));
        w.insert(
            "usedPercent".into(),
            json!(clamp_percent(100.0 - rem.unwrap_or(0.0))),
        );
        if let Some(sec) = reset_sec {
            w.insert("resetsAt".into(), json!((sec * 1000.0).round() as u64));
        }
        windows.push(Value::Object(w));
    };

    if !hide_daily {
        push_win(
            "daily",
            "Daily",
            "dailyQuotaRemainingPercent",
            "dailyQuotaResetAtUnix",
        );
    }
    push_win(
        "weekly",
        "Weekly",
        "weeklyQuotaRemainingPercent",
        "weeklyQuotaResetAtUnix",
    );

    let credits = json_f64(&plan_status["overageBalanceMicros"]).map(|micros| {
        json!({
            "balance": micros / 1_000_000.0,
            "currency": "USD",
        })
    });

    if windows.is_empty() && credits.is_none() {
        let status = if plan_name.is_some() {
            "unsupported"
        } else {
            "error"
        };
        return simple_snapshot("devin", status, now_ms, None, None);
    }

    let mut snap = Map::new();
    snap.insert("providerId".into(), json!("devin"));
    snap.insert("status".into(), json!("ok"));
    snap.insert("windows".into(), Value::Array(windows));
    snap.insert("fetchedAt".into(), json!(now_ms));
    if let Some(p) = plan_name {
        snap.insert("plan".into(), json!(p));
    }
    if let Some(c) = credits {
        snap.insert("credits".into(), c);
    }
    Value::Object(snap)
}

pub fn collect_devin(ctx: &CollectorContext) -> Value {
    let Some((api_key, base_url_opt)) = resolve_devin_token(ctx) else {
        return simple_snapshot(&ctx.provider_id, "auth-missing", ctx.now_ms, None, None);
    };
    let base = base_url_opt
        .as_deref()
        .unwrap_or("https://server.codeium.com");
    let Ok(mut url) = url::Url::parse(base) else {
        return simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some("invalid baseUrl"),
            None,
        );
    };
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return simple_snapshot(
            &ctx.provider_id,
            "error",
            ctx.now_ms,
            Some("unsafe baseUrl"),
            None,
        );
    }
    url.set_path("/exa.seat_management_pb.SeatManagementService/GetUserStatus");
    url.set_query(None);
    url.set_fragment(None);

    let body = json!({
        "metadata": {
            "apiKey": api_key,
            "ideName": "devin",
            "ideVersion": "1.108.2",
            "extensionName": "devin",
            "extensionVersion": "1.108.2",
            "locale": "en",
        }
    })
    .to_string();

    let reply = match http_request(
        &ctx.http,
        "POST",
        url.as_str(),
        &[
            ("Content-Type", "application/json"),
            ("Connect-Protocol-Version", "1"),
        ],
        Some(&body),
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
    ctx.with_provider_id(parse_devin_usage(&parsed, ctx.now_ms))
}

#[cfg(test)]
mod devin_credentials_tests {
    use super::parse_devin_credentials;

    #[test]
    fn reads_native_toml_fields_only() {
        let credentials = parse_devin_credentials(
            "windsurf_api_key = 'fixture-key'\napi_server_url = 'https://example.com'\nother = 'ignored'",
        );
        assert_eq!(
            credentials,
            Some((
                "fixture-key".to_owned(),
                Some("https://example.com".to_owned())
            ))
        );
        assert_eq!(
            parse_devin_credentials(
                "token = 'legacy'\nbase_url = 'https://example.com'\napi_server_url = 'https://other.example'"
            ),
            Some(("legacy".to_owned(), Some("https://example.com".to_owned())))
        );
        assert_eq!(
            parse_devin_credentials(
                "windsurf_api_key = 'native'\ntoken = 'legacy'\nbase_url = 'https://other.example'"
            ),
            Some(("native".to_owned(), None))
        );
        assert!(parse_devin_credentials("windsurf_api_key = [").is_none());
    }
}

#[cfg(test)]
mod claude_keychain_tests {
    use super::{claude_keychain_account, claude_keychain_services};

    #[test]
    fn service_names_match_claude_profiles() {
        assert_eq!(
            claude_keychain_services(None, None, "/home/user/.claude", false),
            [
                "Claude Code-credentials",
                "Claude Code-local-oauth-credentials"
            ]
        );
        assert_eq!(
            claude_keychain_services(Some("/tmp/poracode-claude"), None, "/default", true),
            [
                "Claude Code-credentials-a76f884d",
                "Claude Code-custom-oauth-credentials-a76f884d",
                "Claude Code-local-oauth-credentials-a76f884d",
            ]
        );
        assert_eq!(
            claude_keychain_services(Some("/other"), Some(""), "/default", false),
            claude_keychain_services(None, None, "/default", false)
        );
        assert_eq!(
            claude_keychain_services(Some("/e\u{301}"), None, "/default", false),
            claude_keychain_services(Some("/é"), None, "/default", false)
        );
    }

    #[test]
    fn account_names_match_claude_validation() {
        assert_eq!(claude_keychain_account("user.name-1"), "user.name-1");
        assert_eq!(claude_keychain_account("bad user"), "claude-code-user");
        assert_eq!(claude_keychain_account(""), "claude-code-user");
    }
}

#[cfg(test)]
mod gemini_refresh_tests {
    use super::{CollectorContext, gemini_refresh_matches_source};

    #[test]
    fn api_key_selection_does_not_use_stale_oauth_credentials()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let config = dir.path().join(".gemini");
        std::fs::create_dir(&config)?;
        std::fs::write(
            config.join("settings.json"),
            r#"{"security":{"auth":{"selectedType":"gemini-api-key"}}}"#,
        )?;
        std::fs::write(
            config.join("oauth_creds.json"),
            r#"{"access_token":"stale"}"#,
        )?;
        let ctx = CollectorContext {
            provider_id: "gemini:test".into(),
            secrets: std::sync::Arc::new(super::super::super::secrets::UsageSecretStore::new(
                dir.path().to_path_buf(),
            )),
            http: ureq::Agent::config_builder().build().into(),
            env_overrides: [(
                "GEMINI_CLI_HOME".into(),
                dir.path().to_string_lossy().into_owned(),
            )]
            .into_iter()
            .collect(),
            now_ms: 0,
            isolated_home: true,
        };
        assert_eq!(super::collect_gemini(&ctx)["status"], "unsupported");
        Ok(())
    }

    #[test]
    fn refresh_rejects_rotated_or_removed_credentials() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let config = dir.path().join(".gemini");
        std::fs::create_dir(&config)?;
        let path = config.join("oauth_creds.json");
        std::fs::write(
            &path,
            r#"{"access_token":"first","refresh_token":"first-refresh"}"#,
        )?;
        let ctx = CollectorContext {
            provider_id: "gemini:test".into(),
            secrets: std::sync::Arc::new(super::super::super::secrets::UsageSecretStore::new(
                dir.path().to_path_buf(),
            )),
            http: ureq::Agent::config_builder().build().into(),
            env_overrides: [(
                "GEMINI_CLI_HOME".into(),
                dir.path().to_string_lossy().into_owned(),
            )]
            .into_iter()
            .collect(),
            now_ms: 0,
            isolated_home: true,
        };
        assert!(gemini_refresh_matches_source(&ctx, "first-refresh"));
        std::fs::write(
            &path,
            r#"{"access_token":"second","refresh_token":"second-refresh"}"#,
        )?;
        assert!(super::refresh_gemini_access_token(&ctx, "first-refresh").is_err());
        assert!(gemini_refresh_matches_source(&ctx, "second-refresh"));
        std::fs::remove_file(path)?;
        assert!(super::refresh_gemini_access_token(&ctx, "second-refresh").is_err());
        Ok(())
    }
}
