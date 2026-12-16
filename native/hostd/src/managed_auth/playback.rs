//! Volatile, session-scoped playback admission tickets and in-flight holds.
use crate::auth::{now_ms, sha256_hex as hash_ticket};
use std::collections::HashMap;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Value, json};

use crate::auth::AuthStore;

const TICKET_PREFIX: &str = "pc_media_";
const TTL_MS: u64 = 120_000;
const MAX_PER_STORE: usize = 256;
const MAX_PER_SESSION: usize = 32;
const MAX_STORES: usize = 64;

#[derive(Default)]
pub(super) struct Playback {
    stores: HashMap<String, HashMap<String, Grant>>,
}

struct Grant {
    session_id: String,
    expires_at_ms: u64,
    authority_expires_at_ms: u64,
    holds: u64,
}

impl Playback {
    pub(super) fn dispatch(&mut self, store: &AuthStore, params: &Value) -> Result<Value, String> {
        let now = now_ms();
        let ticket = if params["action"] == "issue" {
            let mut bytes = [0u8; 32];
            getrandom::fill(&mut bytes)
                .map_err(|_| "Playback ticket generation failed".to_owned())?;
            Some(format!("{TICKET_PREFIX}{}", URL_SAFE_NO_PAD.encode(bytes)))
        } else {
            None
        };
        self.dispatch_at(store, params, now, ticket.as_deref())
    }

    fn dispatch_at(
        &mut self,
        auth: &AuthStore,
        params: &Value,
        now: u64,
        issued_ticket: Option<&str>,
    ) -> Result<Value, String> {
        let store_id = params
            .get("storeId")
            .and_then(Value::as_str)
            .and_then(normalize_uuid)
            .ok_or_else(|| "Invalid playback store identity".to_owned())?;
        match params.get("action").and_then(Value::as_str) {
            Some("issue") => self.issue(auth, params, &store_id, now, issued_ticket),
            Some(action @ ("read" | "renew" | "hold")) => {
                let key = hash_ticket(params["ticket"].as_str().unwrap_or_default());
                let Some(grants) = self.stores.get_mut(&store_id) else {
                    return Ok(invalid_ticket());
                };
                let Some(grant) = grants.get_mut(&key) else {
                    return Ok(invalid_ticket());
                };
                if grant.authority_expires_at_ms <= now
                    || !auth.session_exists(&grant.session_id)
                    || (grant.expires_at_ms <= now && grant.holds == 0)
                {
                    grants.remove(&key);
                    return Ok(invalid_ticket());
                }
                if grant.expires_at_ms <= now {
                    return Ok(invalid_ticket());
                }
                if action == "renew" {
                    if params["sessionId"] != grant.session_id {
                        return Ok(invalid_ticket());
                    }
                    let (authority, expiry) = deadlines(params, now)?;
                    if expiry <= now {
                        return Ok(invalid_ticket());
                    }
                    grant.authority_expires_at_ms = authority;
                    grant.expires_at_ms = expiry;
                } else if action == "hold" {
                    let Some(count) = grant.holds.checked_add(1) else {
                        return Ok(invalid_ticket());
                    };
                    grant.holds = count;
                }
                Ok(success(&key, grant))
            }
            Some(action @ ("unhold" | "retire")) => {
                let key = params["key"].as_str().unwrap_or_default();
                if let Some(grants) = self.stores.get_mut(&store_id)
                    && let Some(grant) = grants.get_mut(key)
                {
                    grant.holds = grant.holds.saturating_sub(1);
                    if action == "retire"
                        || grant.authority_expires_at_ms <= now
                        || (grant.holds == 0 && grant.expires_at_ms <= now)
                    {
                        grants.remove(key);
                    }
                    if grants.is_empty() {
                        self.stores.remove(&store_id);
                    }
                }
                Ok(json!({"ok":true}))
            }
            Some("clear") => {
                self.stores.remove(&store_id);
                Ok(json!({"ok":true}))
            }
            _ => Err("Unsupported playback grant action".to_owned()),
        }
    }

    fn issue(
        &mut self,
        auth: &AuthStore,
        params: &Value,
        store_id: &str,
        now: u64,
        ticket: Option<&str>,
    ) -> Result<Value, String> {
        let session_id = required_session(params)?;
        if !auth.session_exists(session_id) {
            return Ok(invalid_ticket());
        }
        let (authority_expiry, expires_at) = deadlines(params, now)?;
        if expires_at <= now {
            return Ok(invalid_ticket());
        }
        let Some(ticket) = ticket else {
            return Err("Missing issued playback ticket".to_owned());
        };
        self.prune(now);
        if !self.stores.contains_key(store_id) && self.stores.len() >= MAX_STORES {
            return Ok(busy());
        }
        let grants = self.stores.entry(store_id.to_owned()).or_default();
        let session_count = grants
            .values()
            .filter(|grant| grant.session_id == session_id)
            .count();
        if grants.len() >= MAX_PER_STORE || session_count >= MAX_PER_SESSION {
            return Ok(busy());
        }
        let key = hash_ticket(ticket);
        if grants.contains_key(&key) {
            return Ok(busy());
        }
        grants.insert(
            key.clone(),
            Grant {
                session_id: session_id.to_owned(),
                expires_at_ms: expires_at,
                authority_expires_at_ms: authority_expiry,
                holds: 0,
            },
        );
        Ok(json!({
            "ok":true,
            "ticket":ticket,
            "key":key,
            "expiresAtMs":expires_at,
            "sessionId":session_id
        }))
    }

    pub(super) fn revoke_session(&mut self, id: &str) {
        self.stores.retain(|_, grants| {
            grants.retain(|_, grant| grant.session_id != id);
            !grants.is_empty()
        });
    }

    fn prune(&mut self, now: u64) {
        self.stores.retain(|_, grants| {
            grants.retain(|_, grant| {
                grant.authority_expires_at_ms > now
                    && (grant.expires_at_ms > now || grant.holds > 0)
            });
            !grants.is_empty()
        });
    }

    #[cfg(test)]
    fn size(&self, store_id: &str) -> usize {
        self.stores.get(store_id).map_or(0, HashMap::len)
    }
}

fn success(key: &str, grant: &Grant) -> Value {
    json!({
        "ok":true,
        "key":key,
        "expiresAtMs":grant.expires_at_ms,
        "sessionId":grant.session_id
    })
}

fn required_session(params: &Value) -> Result<&str, String> {
    params
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Missing playback session ID".to_owned())
}

fn deadlines(params: &Value, now: u64) -> Result<(u64, u64), String> {
    let authority =
        super::optional_u64(params, "authorityExpiresAtMs")?.ok_or("Missing playback deadline")?;
    let limit = super::optional_u64(params, "admissionExpiresAtMs")?.unwrap_or(u64::MAX);
    Ok((
        authority,
        now.saturating_add(TTL_MS).min(authority).min(limit),
    ))
}

fn normalize_uuid(value: &str) -> Option<String> {
    uuid::Uuid::parse_str(value).ok().map(|id| id.to_string())
}

fn invalid_ticket() -> Value {
    json!({"error":{"code":"invalid_media_ticket","message":"The media preview has expired.","status":401}})
}

fn busy() -> Value {
    json!({"error":{"code":"media_grants_busy","message":"Too many media previews are open.","status":429}})
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use crate::auth::AuthStore;
    use tempfile::tempdir;

    fn context() -> (tempfile::TempDir, AuthStore, String, String) {
        let dir = tempdir().expect("temp dir");
        let auth = AuthStore::open_managed(&dir.path().join("remote-access-auth.json"))
            .expect("auth store");
        let (pairing, _, _) = auth.mint_pairing().expect("pairing");
        let session = auth
            .exchange_pairing(&pairing, None, None)
            .expect("exchange");
        let session_id = session["sessionId"]
            .as_str()
            .expect("session id")
            .to_owned();
        let store_id = uuid::Uuid::new_v4().to_string();
        (dir, auth, session_id, store_id)
    }

    fn issue_params(store_id: &str, session_id: &str, authority_expiry: u64) -> Value {
        json!({
            "storeId":store_id,
            "action":"issue",
            "sessionId":session_id,
            "authorityExpiresAtMs":authority_expiry
        })
    }

    #[test]
    fn issues_hashed_base64url_ticket_and_reads_only_during_admission() {
        let (_dir, auth, session, store_id) = context();
        let now = now_ms();
        let mut playback = Playback::default();
        let ticket = format!("{TICKET_PREFIX}{}", URL_SAFE_NO_PAD.encode([7u8; 32]));
        let issued = playback
            .dispatch_at(
                &auth,
                &issue_params(&store_id, &session, now + TTL_MS + 10_000),
                now,
                Some(&ticket),
            )
            .expect("issue");
        assert_eq!(issued["ticket"], ticket);
        assert_eq!(issued["key"], hash_ticket(&ticket));
        assert_eq!(
            URL_SAFE_NO_PAD
                .decode(&ticket[TICKET_PREFIX.len()..])
                .expect("decode")
                .len(),
            32
        );
        assert_eq!(issued["expiresAtMs"], now + TTL_MS);
        let read = playback
            .dispatch_at(
                &auth,
                &json!({"storeId":store_id,"action":"read","ticket":ticket}),
                now + 1,
                None,
            )
            .expect("read");
        assert_eq!(read["sessionId"], session);
        assert_eq!(read["key"], hash_ticket(&ticket));
        let expired = playback
            .dispatch_at(
                &auth,
                &json!({"storeId":store_id,"action":"read","ticket":ticket}),
                now + TTL_MS,
                None,
            )
            .expect("expired read");
        assert_eq!(expired["error"]["code"], "invalid_media_ticket");
        assert_eq!(playback.size(&store_id), 0);
    }

    #[test]
    fn holds_preserve_storage_but_not_admission_until_unheld() {
        let (_dir, auth, session, store_id) = context();
        let now = now_ms();
        let mut playback = Playback::default();
        let ticket = format!("{TICKET_PREFIX}{}", URL_SAFE_NO_PAD.encode([8u8; 32]));
        let issued = playback
            .dispatch_at(
                &auth,
                &issue_params(&store_id, &session, now + TTL_MS * 2),
                now,
                Some(&ticket),
            )
            .expect("issue");
        let key = issued["key"].as_str().expect("key");
        assert!(
            playback
                .dispatch_at(
                    &auth,
                    &json!({"storeId":store_id,"action":"hold","ticket":ticket}),
                    now + 1,
                    None,
                )
                .expect("hold")["ok"]
                .as_bool()
                .unwrap_or(false)
        );
        assert_eq!(playback.size(&store_id), 1);
        assert_eq!(
            playback
                .dispatch_at(
                    &auth,
                    &json!({"storeId":store_id,"action":"read","ticket":ticket}),
                    now + TTL_MS,
                    None,
                )
                .expect("read after admission expiry")["error"]["code"],
            "invalid_media_ticket"
        );
        assert_eq!(playback.size(&store_id), 1);
        playback
            .dispatch_at(
                &auth,
                &json!({"storeId":store_id,"action":"unhold","key":key}),
                now + TTL_MS,
                None,
            )
            .expect("unhold");
        assert_eq!(playback.size(&store_id), 0);
    }

    #[test]
    fn caps_store_and_session_and_prunes_before_issue() {
        let (_dir, auth, session, store_id) = context();
        let now = now_ms();
        let mut playback = Playback::default();
        for index in 0..MAX_PER_SESSION {
            let ticket = format!(
                "{TICKET_PREFIX}{}",
                URL_SAFE_NO_PAD.encode([index as u8; 32])
            );
            let params = issue_params(&store_id, &session, now + TTL_MS * 10);
            assert_eq!(
                playback
                    .dispatch_at(&auth, &params, now, Some(&ticket))
                    .expect("issue")["ok"],
                true
            );
        }
        let next_ticket = format!("{TICKET_PREFIX}{}", URL_SAFE_NO_PAD.encode([99u8; 32]));
        let busy = playback
            .dispatch_at(
                &auth,
                &issue_params(&store_id, &session, now + TTL_MS * 10),
                now,
                Some(&next_ticket),
            )
            .expect("busy result");
        assert_eq!(busy["error"]["code"], "media_grants_busy");
        let pruned = playback
            .dispatch_at(
                &auth,
                &issue_params(&store_id, &session, now + TTL_MS * 10),
                now + TTL_MS,
                Some(&next_ticket),
            )
            .expect("pruned issue");
        assert_eq!(pruned["ok"], true);
        assert_eq!(playback.size(&store_id), 1);
    }

    #[test]
    fn clear_removes_only_the_selected_store() {
        let (_dir, auth, session, store_id) = context();
        let now = now_ms();
        let mut playback = Playback::default();
        let ticket = format!("{TICKET_PREFIX}{}", URL_SAFE_NO_PAD.encode([4u8; 32]));
        playback
            .dispatch_at(
                &auth,
                &issue_params(&store_id, &session, now + TTL_MS * 2),
                now,
                Some(&ticket),
            )
            .expect("issue");
        assert_eq!(
            playback
                .dispatch_at(
                    &auth,
                    &json!({"storeId":store_id,"action":"clear"}),
                    now,
                    None
                )
                .expect("clear")["ok"],
            true
        );
        assert_eq!(playback.size(&store_id), 0);
    }
}
