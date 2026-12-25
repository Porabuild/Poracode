//! Renewing the access token in a Claude Code credentials file.

use std::path::Path;
use std::sync::Mutex;

use serde_json::{Value, json};

use super::http_request;
use super::token_file::{self, text};

pub(super) const TOKEN_ENDPOINT: &str = "https://platform.claude.com/v1/oauth/token";
const CLIENT_ID: &str = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const REFRESH_SKEW_MS: u64 = 5 * 60_000;

struct Stored {
    access: String,
    refresh: Option<String>,
    expires_at: Option<u64>,
}

impl Stored {
    fn parse(credentials: &Value) -> Option<Self> {
        let oauth = credentials.get("claudeAiOauth").unwrap_or(credentials);
        Some(Self {
            access: text(oauth, "accessToken")?.to_owned(),
            refresh: text(oauth, "refreshToken").map(str::to_owned),
            expires_at: oauth["expiresAt"].as_u64(),
        })
    }

    fn expires_within(&self, now_ms: u64, margin_ms: u64) -> bool {
        self.expires_at
            .is_some_and(|expiry| expiry <= now_ms.saturating_add(margin_ms))
    }
}

/// Whether a token that cannot be renewed from here has already lapsed.
pub(super) fn expired(credentials: &str, now_ms: u64) -> bool {
    serde_json::from_str(credentials)
        .ok()
        .and_then(|credentials| Stored::parse(&credentials))
        .is_some_and(|stored| stored.expires_within(now_ms, 0))
}

/// The credentials to use from the file at `path`, renewed first when the token
/// expires within five minutes or is the one the server just `rejected`.
pub(super) fn current(
    http: &ureq::Agent,
    endpoint: &str,
    path: &Path,
    now_ms: u64,
    rejected: Option<&str>,
    renewed_generation: &Mutex<Option<String>>,
) -> Option<String> {
    token_file::renewing(path, || {
        let (content, credentials) = token_file::read(path)?;
        let stored = Stored::parse(&credentials)?;
        let forced = rejected == Some(stored.access.as_str());
        if !forced && !stored.expires_within(now_ms, REFRESH_SKEW_MS) {
            return Some(content);
        }
        let usable = !forced && !stored.expires_within(now_ms, 0);
        let Some(refresh) = stored.refresh.as_deref() else {
            return usable.then_some(content);
        };
        let renewed = grant(http, endpoint, refresh, now_ms);
        // The CLI may have renewed meanwhile; its token wins.
        let latest = token_file::read(path);
        if let Some((latest_content, latest)) = &latest
            && let Some(other) = Stored::parse(latest)
            && other.access != stored.access
            && !other.expires_within(now_ms, REFRESH_SKEW_MS)
        {
            return Some(latest_content.clone());
        }
        let Some((access, refresh, expires_at)) = renewed else {
            return usable.then_some(content);
        };
        let mut merged = latest.map_or(credentials, |(_, latest)| latest);
        let oauth = if merged["claudeAiOauth"].is_object() {
            &mut merged["claudeAiOauth"]
        } else {
            &mut merged
        };
        oauth["accessToken"] = json!(access);
        oauth["refreshToken"] = json!(refresh);
        oauth["expiresAt"] = json!(expires_at);
        let merged = merged.to_string();
        if token_file::write(path, &merged) {
            super::record_renewed_credential(renewed_generation, path);
        }
        Some(merged)
    })
}

/// The CLI's own refresh grant: access token, refresh token and expiry.
fn grant(
    http: &ureq::Agent,
    endpoint: &str,
    refresh_token: &str,
    now_ms: u64,
) -> Option<(String, String, u64)> {
    let body = json!({
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
        "client_id": CLIENT_ID,
    })
    .to_string();
    // The token endpoint only serves the CLI's own user agent.
    let headers = [
        ("Content-Type", "application/json"),
        ("Accept", "application/json"),
        ("User-Agent", "claude-cli/2.1.219 (external, cli)"),
    ];
    let reply = http_request(http, "POST", endpoint, &headers, Some(&body)).ok()?;
    if !(200..300).contains(&reply.status) {
        return None;
    }
    let parsed: Value = serde_json::from_str(&reply.body).ok()?;
    let access = text(&parsed, "access_token")?.to_owned();
    let expires_in = parsed["expires_in"].as_f64().filter(|secs| *secs > 0.0)?;
    let refresh = text(&parsed, "refresh_token").unwrap_or(refresh_token);
    let expires_at = now_ms.saturating_add((expires_in * 1000.0) as u64);
    Some((access, refresh.to_owned(), expires_at))
}
