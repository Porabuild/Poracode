//! Shared host profile identity, device registry, and usage stats helpers.
//!
//! Used by both Desktop IPC (`desktop_ipc::service_rpc`) and Remote-v3 HTTP
//! (`http_v3::session`) so local desktop and paired remote clients read and
//! persist the same authoritative `app_state` profile records in `state.sqlite`.

use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use poracode_hostdb_writer::writer::format_iso8601;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::db::EmbeddedDb;

const HEATMAP_WINDOW_DAYS: i64 = 364;
const DAY_MS: i64 = 86_400_000;

const AVATAR_PALETTE: [&str; 6] = [
    "oklch(0.62 0.11 245)", // blue (accent)
    "oklch(0.6 0.14 295)",  // violet
    "oklch(0.58 0.15 25)",  // red
    "oklch(0.6 0.13 150)",  // green
    "oklch(0.66 0.13 78)",  // amber
    "oklch(0.6 0.12 200)",  // teal
];

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

fn title_case(value: &str) -> String {
    value
        .split(|c: char| c.is_whitespace() || matches!(c, '_' | ':' | '-'))
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => {
                    let mut out: String = first.to_uppercase().collect();
                    out.push_str(chars.as_str());
                    out
                }
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn hash_string(value: &str) -> usize {
    let mut h: i32 = 0;
    for unit in value.encode_utf16() {
        h = h.wrapping_mul(31).wrapping_add(i32::from(unit));
    }
    usize::try_from(h.wrapping_abs()).unwrap_or(0)
}

fn pick_avatar_color(seed: &str) -> &'static str {
    AVATAR_PALETTE[hash_string(seed) % AVATAR_PALETTE.len()]
}

fn slugify_handle(value: &str) -> String {
    let slug: String = value
        .to_ascii_lowercase()
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(40)
        .collect();
    if slug.is_empty() {
        "you".to_owned()
    } else {
        slug
    }
}

fn default_host_label() -> String {
    for key in ["COMPUTERNAME", "HOSTNAME"] {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return trimmed.to_owned();
            }
        }
    }
    #[cfg(unix)]
    if let Ok(raw) = std::fs::read_to_string("/proc/sys/kernel/hostname") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    #[cfg(unix)]
    {
        let mut name = [0u8; 256];
        // SAFETY: the buffer is writable for exactly the supplied size.
        if unsafe { libc::gethostname(name.as_mut_ptr().cast(), name.len()) } == 0
            && let Some(name) = std::ffi::CStr::from_bytes_until_nul(&name)
                .ok()
                .and_then(|name| name.to_str().ok())
                .filter(|name| !name.is_empty())
        {
            return name.to_owned();
        }
    }
    "This device".to_owned()
}

fn default_display_name() -> String {
    for key in ["USER", "USERNAME"] {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return title_case(trimmed);
            }
        }
    }
    for key in ["HOME", "USERPROFILE"] {
        if let Ok(val) = std::env::var(key)
            && let Some(base) = Path::new(val.trim()).file_name().and_then(|s| s.to_str())
        {
            let trimmed = base.trim();
            if !trimmed.is_empty() {
                return title_case(trimmed);
            }
        }
    }
    "You".to_owned()
}

fn default_identity() -> Value {
    let name = default_display_name();
    json!({
        "name": name,
        "handle": slugify_handle(&name),
        "avatarColor": pick_avatar_color(&name),
        "plan": "Local",
    })
}

fn valid_stored_identity(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
    let name = obj.get("name")?.as_str()?;
    let handle = obj.get("handle")?.as_str()?;
    let avatar_color = obj.get("avatarColor")?.as_str()?;
    if name.chars().count() > 80 || handle.chars().count() > 40 || avatar_color.chars().count() > 64
    {
        return None;
    }
    let mut out = json!({
        "name": name,
        "handle": handle,
        "avatarColor": avatar_color,
    });
    if let Some(plan) = obj.get("plan").and_then(Value::as_str) {
        if plan.chars().count() > 40 {
            return None;
        }
        out["plan"] = Value::String(plan.to_owned());
    }
    Some(out)
}

fn normalize_identity_input(input: &Value) -> Result<Value, String> {
    let obj = input
        .as_object()
        .ok_or_else(|| "Profile identity must be an object".to_owned())?;
    let raw_name = obj.get("name").and_then(Value::as_str).unwrap_or("").trim();
    let name = if raw_name.is_empty() {
        default_display_name()
    } else {
        raw_name.chars().take(80).collect()
    };
    let raw_handle = obj.get("handle").and_then(Value::as_str).unwrap_or("");
    let handle = if raw_handle.trim().is_empty() {
        slugify_handle(&name)
    } else {
        slugify_handle(raw_handle)
    };
    let raw_color = obj
        .get("avatarColor")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let avatar_color = if raw_color.is_empty() {
        pick_avatar_color(&name).to_owned()
    } else {
        raw_color.chars().take(64).collect()
    };
    let plan = obj
        .get("plan")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map_or_else(|| "Local".to_owned(), |p| p.chars().take(40).collect());
    Ok(json!({
        "name": name,
        "handle": handle,
        "avatarColor": avatar_color,
        "plan": plan,
    }))
}

struct ProfileContext {
    device: Value,
    devices: Vec<Value>,
    identity: Value,
}

fn read_profile_context(
    db: &EmbeddedDb,
    active: bool,
    identity: Option<&Value>,
) -> Result<ProfileContext, String> {
    let mut input = json!({
        "candidateId": Uuid::new_v4().to_string(),
        "label": default_host_label(),
        "platform": crate::platform_name(),
        "now": now_ms(),
        "active": active,
    });
    if let Some(id_val) = identity {
        input["identity"] = id_val.clone();
    }
    let receipt = db
        .execute_op("profile_snapshot", &input)
        .map_err(|e| e.message)?;
    let devices = receipt
        .get("devices")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let raw_device = receipt
        .get("device")
        .cloned()
        .filter(Value::is_object)
        .ok_or_else(|| "Native profile omitted device record.".to_owned())?;
    let device_id = raw_device
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "Native profile omitted device id.".to_owned())?;
    let current = devices
        .iter()
        .find(|d| {
            d.get("id").and_then(Value::as_str) == Some(device_id)
                && d.get("isCurrent").and_then(Value::as_bool) == Some(true)
        })
        .cloned()
        .ok_or_else(|| "Native profile omitted the registered device.".to_owned())?;
    let device = if active { current } else { raw_device };
    let identity = receipt
        .get("identity")
        .and_then(valid_stored_identity)
        .unwrap_or_else(default_identity);
    Ok(ProfileContext {
        device,
        devices,
        identity,
    })
}

fn resolve_profile_device(ctx: &ProfileContext, id: &str) -> Value {
    ctx.devices
        .iter()
        .find(|d| d.get("id").and_then(Value::as_str) == Some(id))
        .cloned()
        .unwrap_or_else(|| ctx.device.clone())
}

/// Read the registered devices list and current device id (`ProfileDevicesResponse`).
pub fn get_profile_devices(db: &EmbeddedDb) -> Result<Value, String> {
    let ctx = read_profile_context(db, false, None)?;
    Ok(json!({
        "devices": ctx.devices,
        "currentDeviceId": ctx.device["id"],
    }))
}

/// Read the current profile identity and device metadata (`ProfileIdentityResponse`).
pub fn get_profile_identity(db: &EmbeddedDb) -> Result<Value, String> {
    let ctx = read_profile_context(db, false, None)?;
    Ok(json!({
        "identity": ctx.identity,
        "device": ctx.device,
    }))
}

/// Normalize, persist, and return the updated profile identity (`ProfileIdentityResponse`).
pub fn set_profile_identity(db: &EmbeddedDb, input: &Value) -> Result<Value, String> {
    let normalized = normalize_identity_input(input)?;
    let ctx = read_profile_context(db, false, Some(&normalized))?;
    Ok(json!({
        "identity": ctx.identity,
        "device": ctx.device,
    }))
}

/// Compute local calendar day index for `epoch_ms` shifted by `offset_minutes`.
pub fn local_day_index(epoch_ms: i64, offset_minutes: i64) -> i64 {
    epoch_ms
        .saturating_add(offset_minutes.saturating_mul(60_000))
        .div_euclid(DAY_MS)
}

/// Map `ProfileStatsRequest.window` (`"7d" | "30d" | "all"`) to integer days.
pub fn stats_window_days(request: &Value) -> Option<i64> {
    match request.get("window").and_then(Value::as_str) {
        Some("7d") => Some(7),
        Some("30d") => Some(30),
        _ => None,
    }
}

fn empty_heatmap(today_index: i64, metric: &str, window_days: i64) -> Value {
    let start = today_index - (window_days - 1);
    let mut cells = Vec::with_capacity(usize::try_from(window_days.max(0)).unwrap_or(0));
    for day in start..=today_index {
        let iso = format_iso8601(day.saturating_mul(DAY_MS));
        let day_key = iso.get(..10).unwrap_or("");
        cells.push(json!({
            "day": day_key,
            "count": 0,
            "intensity": 0,
        }));
    }
    json!({
        "metric": metric,
        "windowDays": window_days,
        "cells": cells,
        "max": 0,
    })
}

fn empty_core_stats(
    device: Value,
    identity: Value,
    scope: &str,
    generated_at: i64,
    offset: i64,
    today_index: i64,
    window_days: Option<i64>,
) -> Value {
    json!({
        "scope": scope,
        "device": device,
        "generatedAt": generated_at,
        "timezoneOffsetMinutes": offset,
        "identity": identity,
        "totals": {
            "totalThreads": 0,
            "totalPrompts": 0,
            "messagesSent": 0,
            "goalsSet": 0,
            "longestTaskMs": 0,
            "currentStreakDays": 0,
            "longestStreakDays": 0,
            "activeDays": 0,
        },
        "promptHeatmap": empty_heatmap(today_index, "prompts", window_days.unwrap_or(HEATMAP_WINDOW_DAYS)),
        "insights": {
            "fastModePercent": 0,
            "skillsExplored": 0,
            "totalSkillsUsed": 0,
            "workflowRuns": 0,
            "subagentRuns": 0,
            "mcpToolCalls": 0,
        },
        "providers": [],
        "accounts": [],
        "models": [],
        "modes": [],
        "skills": [],
        "mcps": [],
        "aiActions": [],
        "availableAccounts": [],
    })
}

fn empty_period() -> Value {
    json!({
        "tokens": 0,
        "estimatedUsd": 0,
        "observed": [],
        "inputTokens": 0,
        "outputTokens": 0,
        "cacheReadTokens": 0,
        "cacheWriteTokens": 0,
        "providers": [],
        "models": [],
    })
}

fn empty_token_stats(
    device: Value,
    scope: &str,
    generated_at: i64,
    offset: i64,
    today_index: i64,
    window_days: Option<i64>,
) -> Value {
    let resolved_window = window_days.unwrap_or(HEATMAP_WINDOW_DAYS);
    json!({
        "costs": {
            "totals": {
                "tokens": 0,
                "unpricedTokens": 0,
                "categorizedTokens": 0,
                "observedTokens": 0,
                "estimatedTokens": 0,
                "observedSamples": 0,
                "estimatedSamples": 0,
                "observed": [],
                "estimatedUsd": 0,
                "categories": {
                    "input": 0,
                    "output": 0,
                    "cacheRead": 0,
                    "cacheWrite": 0,
                },
            },
            "days": [],
            "providers": [],
            "models": [],
            "accounts": [],
            "pricing": [],
            "dayProviders": [],
            "dayModels": [],
        },
        "recent": {
            "today": empty_period(),
            "yesterday": empty_period(),
            "last7d": empty_period(),
            "prev7d": empty_period(),
            "last30d": empty_period(),
            "prev30d": empty_period(),
        },
        "available": false,
        "scope": scope,
        "device": device,
        "generatedAt": generated_at,
        "timezoneOffsetMinutes": offset,
        "windowDays": resolved_window,
        "lifetimeTokens": 0,
        "peakDayTokens": 0,
        "providers": [],
        "accounts": [],
        "models": [],
        "tokenHeatmap": empty_heatmap(today_index, "tokens", resolved_window),
        "unavailableProviders": [],
    })
}

/// Compute `ProfileCoreStats` matching `profileCoreStatsSchema`.
pub fn get_profile_core_stats(db: &EmbeddedDb, request: &Value) -> Result<Value, String> {
    let offset = request
        .get("utcOffsetMinutes")
        .or_else(|| request.get("offset"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let generated_at = now_ms();
    let today_index = request
        .get("todayIndex")
        .and_then(Value::as_i64)
        .unwrap_or_else(|| local_day_index(generated_at, offset));
    let window_days = stats_window_days(request);
    let scope = request
        .get("scope")
        .and_then(Value::as_str)
        .unwrap_or("device");

    let profile = read_profile_context(db, true, None)?;
    let current_id = profile.device["id"].as_str().unwrap_or("");
    let target_id = if scope == "all" {
        current_id
    } else {
        request
            .get("deviceId")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
            .unwrap_or(current_id)
    };
    if target_id != current_id {
        return Ok(empty_core_stats(
            resolve_profile_device(&profile, target_id),
            profile.identity,
            scope,
            generated_at,
            offset,
            today_index,
            window_days,
        ));
    }

    let mut params = Map::new();
    params.insert("offset".to_owned(), json!(offset));
    params.insert("todayIndex".to_owned(), json!(today_index));
    if let Some(days) = window_days {
        params.insert("windowDays".to_owned(), json!(days));
    }
    if let Some(provider) = request
        .get("provider")
        .and_then(Value::as_str)
        .filter(|p| !p.is_empty())
    {
        params.insert("provider".to_owned(), json!(provider));
    }
    let mut projection = db
        .execute_op("read_profile_core_stats", &Value::Object(params))
        .map_err(|e| e.message)?;
    if let Some(obj) = projection.as_object_mut() {
        obj.remove("todayIndex");
        obj.insert("scope".to_owned(), json!(scope));
        obj.insert("device".to_owned(), profile.device);
        obj.insert("generatedAt".to_owned(), json!(generated_at));
        obj.insert("timezoneOffsetMinutes".to_owned(), json!(offset));
        obj.insert("identity".to_owned(), profile.identity);
    }
    label_mcp_servers(&mut projection);
    Ok(projection)
}

/// The database title-cases the whole server id; show the name inside it.
fn label_mcp_servers(stats: &mut Value) {
    let entries = stats.get_mut("mcps").and_then(Value::as_array_mut);
    for entry in entries.into_iter().flatten() {
        let Some(id) = entry["name"].as_str() else {
            continue;
        };
        let name = crate::http_v3::mcp_server_name(id);
        if name != id {
            entry["displayName"] = json!(title_case(name));
        }
    }
}

/// Compute `ProfileTokenStats` matching `profileTokenStatsSchema`.
pub fn get_profile_token_stats(db: &EmbeddedDb, request: &Value) -> Result<Value, String> {
    let offset = request
        .get("utcOffsetMinutes")
        .or_else(|| request.get("offset"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let generated_at = now_ms();
    let today_index = request
        .get("todayIndex")
        .and_then(Value::as_i64)
        .unwrap_or_else(|| local_day_index(generated_at, offset));
    let window_days = stats_window_days(request);
    let scope = request
        .get("scope")
        .and_then(Value::as_str)
        .unwrap_or("device");

    let profile = read_profile_context(db, true, None)?;
    let current_id = profile.device["id"].as_str().unwrap_or("");
    let target_id = if scope == "all" {
        current_id
    } else {
        request
            .get("deviceId")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
            .unwrap_or(current_id)
    };
    if target_id != current_id {
        return Ok(empty_token_stats(
            resolve_profile_device(&profile, target_id),
            scope,
            generated_at,
            offset,
            today_index,
            window_days,
        ));
    }

    let mut params = Map::new();
    params.insert("offset".to_owned(), json!(offset));
    params.insert("todayIndex".to_owned(), json!(today_index));
    params.insert("nowMs".to_owned(), json!(generated_at));
    if let Some(days) = window_days {
        params.insert("windowDays".to_owned(), json!(days));
    }
    if let Some(provider) = request
        .get("provider")
        .and_then(Value::as_str)
        .filter(|p| !p.is_empty())
    {
        params.insert("provider".to_owned(), json!(provider));
    }
    let mut projection = db
        .execute_op("read_profile_token_stats", &Value::Object(params))
        .map_err(|e| e.message)?;
    if let Some(obj) = projection.as_object_mut() {
        obj.remove("todayIndex");
        obj.remove("validUntil");
        obj.insert("scope".to_owned(), json!(scope));
        obj.insert("device".to_owned(), profile.device);
        obj.insert("generatedAt".to_owned(), json!(generated_at));
        obj.insert("timezoneOffsetMinutes".to_owned(), json!(offset));
    }
    Ok(projection)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_servers_are_labelled_without_their_provider_prefix() {
        let mut stats = json!({ "mcps": [
            { "name": "plugin_example_issue_tracker", "displayName": "Plugin Example Issue Tracker" },
            { "name": "codex_apps", "displayName": "Codex Apps" },
        ] });
        label_mcp_servers(&mut stats);
        assert_eq!(stats["mcps"][0]["displayName"], "Issue Tracker");
        assert_eq!(stats["mcps"][1]["displayName"], "Codex Apps");
    }

    #[test]
    fn identity_round_trip_persists_in_app_state() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite"))?;

        let initial = get_profile_identity(&db)?;
        assert!(initial["identity"]["name"].is_string());
        assert!(initial["identity"]["handle"].is_string());
        assert!(initial["device"]["id"].is_string());

        let updated = set_profile_identity(
            &db,
            &json!({
                "name": "Ada Lovelace",
                "handle": "Ada_L!",
                "avatarColor": "oklch(0.6 0.14 295)",
                "plan": "Cloud Pro",
            }),
        )?;
        assert_eq!(updated["identity"]["name"], "Ada Lovelace");
        assert_eq!(updated["identity"]["handle"], "adal");
        assert_eq!(updated["identity"]["plan"], "Cloud Pro");

        let devices = get_profile_devices(&db)?;
        assert_eq!(devices["currentDeviceId"], updated["device"]["id"]);
        assert_eq!(
            devices["devices"]
                .as_array()
                .ok_or("devices should be an array")?
                .len(),
            1
        );
        Ok(())
    }

    #[test]
    fn core_and_token_stats_normalize_params_and_include_profile_fields()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite"))?;

        let core = get_profile_core_stats(&db, &json!({ "utcOffsetMinutes": 60 }))?;
        assert_eq!(core["scope"], "device");
        assert_eq!(core["timezoneOffsetMinutes"], 60);
        assert!(core["device"]["id"].is_string());
        assert!(core["identity"]["name"].is_string());
        assert!(core["totals"].is_object());

        let tokens =
            get_profile_token_stats(&db, &json!({ "utcOffsetMinutes": -300, "window": "7d" }))?;
        assert_eq!(tokens["scope"], "device");
        assert_eq!(tokens["timezoneOffsetMinutes"], -300);
        assert_eq!(tokens["windowDays"], 7);
        assert_eq!(tokens["available"], false);

        let remote_device = get_profile_core_stats(
            &db,
            &json!({ "utcOffsetMinutes": 0, "deviceId": "other-device-id" }),
        )?;
        assert_eq!(remote_device["totals"]["totalThreads"], 0);
        Ok(())
    }
}
