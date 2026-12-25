//! Renewing the access token in a Codex CLI `auth.json` file.

use std::path::Path;
use std::sync::Mutex;

use serde_json::{Value, json};

use super::http_request;
use super::token_file::{self, text};

pub(super) const TOKEN_ENDPOINT: &str = "https://auth.openai.com/oauth/token";
/// Public OAuth client ID registered for the official OpenAI Codex CLI.
const DEFAULT_CLIENT_ID: &str = "app_EMoamEEZ73f0CkXaXp7hrann";
const REFRESH_SKEW_MS: u64 = 60_000;

pub(super) struct CodexCreds {
    pub(super) access_token: String,
    pub(super) account_id: Option<String>,
}

struct Stored {
    access: String,
    refresh: Option<String>,
    account_id: Option<String>,
    expires_at: Option<u64>,
    client_id: Option<String>,
}

impl Stored {
    fn parse(auth: &Value) -> Option<Self> {
        let tokens = auth.get("tokens")?;
        let access = text(tokens, "access_token")?.to_owned();
        let refresh = text(tokens, "refresh_token").map(str::to_owned);
        let account_id = text(tokens, "account_id").map(str::to_owned);
        let claims = super::jwt_claims(&access);
        let expires_at = claims
            .as_ref()
            .and_then(|c| c["exp"].as_u64())
            .map(|secs| secs.saturating_mul(1000));
        let client_id = claims
            .as_ref()
            .and_then(|c| text(c, "client_id"))
            .map(str::to_owned);
        Some(Self {
            access,
            refresh,
            account_id,
            expires_at,
            client_id,
        })
    }

    fn expires_within(&self, now_ms: u64, margin_ms: u64) -> bool {
        self.expires_at
            .is_some_and(|expiry| expiry <= now_ms.saturating_add(margin_ms))
    }

    fn creds(&self) -> CodexCreds {
        CodexCreds {
            access_token: self.access.clone(),
            account_id: self.account_id.clone(),
        }
    }
}

/// Read-only parser for an `auth.json` payload that cannot be renewed in place
/// (such as a WSL distribution's file).
pub(super) fn creds(raw: &str) -> Option<CodexCreds> {
    let val: Value = serde_json::from_str(raw).ok()?;
    Some(Stored::parse(&val)?.creds())
}

/// The credentials in `path`, renewed when the JWT access token has expired
/// (or expires within one minute) or was just `rejected` by the server.
///
/// Serializes renewals per file and re-checks the file after the grant so a
/// concurrent Codex CLI renewal, logout, or account switch always wins and is
/// never overwritten.
pub(super) fn current(
    http: &ureq::Agent,
    endpoint: &str,
    path: &Path,
    now_ms: u64,
    rejected: Option<&str>,
    renewed_generation: &Mutex<Option<String>>,
) -> Option<CodexCreds> {
    token_file::renewing(path, || {
        let (_, auth) = token_file::read(path)?;
        let stored = Stored::parse(&auth)?;
        let forced = rejected == Some(stored.access.as_str());
        let due = stored.expires_within(now_ms, REFRESH_SKEW_MS);
        let usable = !forced && !stored.expires_within(now_ms, 0);
        if !forced && !due {
            return usable.then(|| stored.creds());
        }
        let Some(refresh) = stored.refresh.as_deref() else {
            return usable.then(|| stored.creds());
        };
        let client_id = stored.client_id.as_deref().unwrap_or(DEFAULT_CLIENT_ID);
        let renewed = grant(http, endpoint, refresh, client_id);
        // Re-read after the network grant: logout, API-key switch, account swap,
        // or a concurrent CLI renewal always wins and must never be clobbered.
        let (_, mut latest) = token_file::read(path)?;
        let current_stored = Stored::parse(&latest)?;
        if current_stored.access != stored.access || current_stored.refresh != stored.refresh {
            return (!current_stored.expires_within(now_ms, REFRESH_SKEW_MS)
                && rejected != Some(current_stored.access.as_str()))
            .then(|| current_stored.creds());
        }
        let Some(tokens) = renewed else {
            return usable.then(|| stored.creds());
        };
        if let Some(obj) = latest.get_mut("tokens").and_then(Value::as_object_mut) {
            obj.insert("access_token".into(), json!(tokens.access));
            if let Some(new_refresh) = tokens.refresh {
                obj.insert("refresh_token".into(), json!(new_refresh));
            }
            if let Some(new_id) = tokens.id_token {
                obj.insert("id_token".into(), json!(new_id));
            }
        }
        if let Some(root) = latest.as_object_mut() {
            root.insert(
                "last_refresh".into(),
                json!(crate::durable::format_iso_ms(now_ms)),
            );
        }
        if let Ok(formatted) = serde_json::to_string_pretty(&latest)
            && token_file::write(path, &format!("{formatted}\n"))
        {
            super::record_renewed_credential(renewed_generation, path);
        }
        Some(CodexCreds {
            access_token: tokens.access,
            account_id: stored.account_id,
        })
    })
}

struct GrantTokens {
    access: String,
    refresh: Option<String>,
    id_token: Option<String>,
}

fn grant(
    http: &ureq::Agent,
    endpoint: &str,
    refresh_token: &str,
    client_id: &str,
) -> Option<GrantTokens> {
    let body = json!({
        "client_id": client_id,
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
        "scope": "openid profile email",
    })
    .to_string();
    let headers = [
        ("Content-Type", "application/json"),
        ("Accept", "application/json"),
        ("User-Agent", "codex-cli"),
    ];
    let reply = http_request(http, "POST", endpoint, &headers, Some(&body)).ok()?;
    if !(200..300).contains(&reply.status) {
        return None;
    }
    let parsed: Value = serde_json::from_str(&reply.body).ok()?;
    let access = text(&parsed, "access_token")?.to_owned();
    let refresh = text(&parsed, "refresh_token").map(str::to_owned);
    let id_token = text(&parsed, "id_token").map(str::to_owned);
    Some(GrantTokens {
        access,
        refresh,
        id_token,
    })
}
