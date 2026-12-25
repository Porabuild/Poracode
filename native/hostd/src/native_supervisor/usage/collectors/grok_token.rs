//! The Grok CLI's `auth.json`: which identity to use and how to renew it.

use std::path::Path;

use serde_json::{Map, Value, json};

use super::token_file::{self, text};
use super::{http_request, to_epoch_ms};

pub(super) const TOKEN_ENDPOINT: &str = "https://auth.x.ai/oauth2/token";
const REFRESH_SKEW_MS: u64 = 5 * 60_000;
/// `key` is last: an explicit access token wins when a file carries both.
const TOKEN_KEYS: [&str; 8] = [
    "access_token",
    "accessToken",
    "token",
    "api_key",
    "apiKey",
    "session_token",
    "jwt",
    "key",
];
const REFRESH_KEYS: [&str; 2] = ["refresh_token", "refreshToken"];
const CLIENT_ID_KEYS: [&str; 3] = ["oidc_client_id", "client_id", "clientId"];
const EXPIRY_KEYS: [&str; 4] = ["expires_at", "expiresAt", "expiry", "expires"];

struct Stored {
    /// The entry that holds the token; `None` for the file's root.
    entry: Option<String>,
    token_key: &'static str,
    access: String,
    refresh: Option<String>,
    client_id: Option<String>,
    expires_at: Option<u64>,
}

fn pick(object: &Map<String, Value>, keys: &[&'static str]) -> Option<(&'static str, String)> {
    keys.iter().find_map(|key| {
        let value = object.get(*key)?.as_str()?.trim();
        (!value.is_empty()).then(|| (*key, value.to_owned()))
    })
}

fn expiry(object: &Map<String, Value>) -> Option<u64> {
    EXPIRY_KEYS
        .iter()
        .find_map(|key| object.get(*key))
        .and_then(to_epoch_ms)
}

/// The CLI keys each login under `<issuer>::<client_id>`; the freshest wins.
fn parse(auth: &Value) -> Option<Stored> {
    let root = auth.as_object()?;
    let (entry, object) = if pick(root, &TOKEN_KEYS).is_some() {
        (None, root)
    } else {
        let mut best: Option<(u64, &String, &Map<String, Value>)> = None;
        for (name, value) in root {
            let Some(object) = value.as_object().filter(|o| pick(o, &TOKEN_KEYS).is_some()) else {
                continue;
            };
            let freshness = expiry(object)
                .or_else(|| object.get("create_time").and_then(to_epoch_ms))
                .unwrap_or(0);
            if best.is_none_or(|(prior, ..)| freshness > prior) {
                best = Some((freshness, name, object));
            }
        }
        let (_, name, object) = best?;
        (Some(name.clone()), object)
    };
    let (token_key, access) = pick(object, &TOKEN_KEYS)?;
    let client_id = pick(object, &CLIENT_ID_KEYS)
        .or_else(|| pick(root, &CLIENT_ID_KEYS))
        .map(|(_, id)| id)
        .or_else(|| {
            let (_, id) = entry.as_deref()?.rsplit_once("::")?;
            (!id.trim().is_empty()).then(|| id.trim().to_owned())
        });
    Some(Stored {
        token_key,
        access,
        refresh: pick(object, &REFRESH_KEYS).map(|(_, token)| token),
        client_id,
        expires_at: expiry(object).or_else(|| expiry(root)),
        entry,
    })
}

/// The token in an `auth.json` that cannot be renewed from here.
pub(super) fn access_token(auth: &str) -> Option<String> {
    Some(parse(&serde_json::from_str(auth).ok()?)?.access)
}

/// The access token of the file at `path`, renewed first when it expires within
/// five minutes or is the one the server just `rejected`. Renewal needs the
/// CLI's refresh token and client id.
pub(super) fn current(
    http: &ureq::Agent,
    endpoint: &str,
    path: &Path,
    now_ms: u64,
    rejected: Option<&str>,
) -> Option<String> {
    token_file::renewing(path, || {
        let (_, auth) = token_file::read(path)?;
        let stored = parse(&auth)?;
        let forced = rejected == Some(stored.access.as_str());
        let due = stored
            .expires_at
            .is_some_and(|expiry| expiry <= now_ms.saturating_add(REFRESH_SKEW_MS));
        // A token the server never saw is worth sending, even past its expiry.
        let unrenewed = (!forced).then(|| stored.access.clone());
        if !forced && !due {
            return unrenewed;
        }
        let (Some(refresh), Some(client_id)) = (&stored.refresh, &stored.client_id) else {
            return unrenewed;
        };
        let renewed = grant(http, endpoint, refresh, client_id, now_ms);
        // The CLI may have renewed meanwhile; its token wins.
        let latest = token_file::read(path).map_or(auth, |(_, latest)| latest);
        let found = parse(&latest)?;
        if found.access != stored.access {
            return Some(found.access);
        }
        let Some((access, refresh, expires_at)) = renewed else {
            return unrenewed;
        };
        if let Some(content) = updated(latest, &found, &access, &refresh, expires_at) {
            token_file::write(path, &content);
        }
        Some(access)
    })
}

/// `auth` with the new pair, in the field names and expiry unit it already uses
/// so the CLI keeps reading it.
fn updated(
    mut auth: Value,
    stored: &Stored,
    access: &str,
    refresh: &str,
    expires_at: u64,
) -> Option<String> {
    let object = match &stored.entry {
        Some(name) => auth.get_mut(name)?,
        None => &mut auth,
    }
    .as_object_mut()?;
    let refresh_key = pick(object, &REFRESH_KEYS).map_or("refresh_token", |(key, _)| key);
    let expiry_key = EXPIRY_KEYS
        .into_iter()
        .find(|key| object.contains_key(*key))
        .unwrap_or("expires_at");
    let expiry = match object.get(expiry_key) {
        Some(Value::String(_)) => json!(crate::durable::format_iso_ms(expires_at)),
        Some(Value::Number(previous)) if previous.as_f64().is_some_and(|n| n >= 1e12) => {
            json!(expires_at)
        }
        _ => json!(expires_at / 1000),
    };
    object.insert(stored.token_key.to_owned(), json!(access));
    object.insert(refresh_key.to_owned(), json!(refresh));
    object.insert(expiry_key.to_owned(), expiry);
    serde_json::to_string_pretty(&auth).ok()
}

fn grant(
    http: &ureq::Agent,
    endpoint: &str,
    refresh_token: &str,
    client_id: &str,
    now_ms: u64,
) -> Option<(String, String, u64)> {
    let body = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("grant_type", "refresh_token")
        .append_pair("client_id", client_id)
        .append_pair("refresh_token", refresh_token)
        .finish();
    let headers = [
        ("Content-Type", "application/x-www-form-urlencoded"),
        ("Accept", "application/json"),
        ("User-Agent", "Poracode"),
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
