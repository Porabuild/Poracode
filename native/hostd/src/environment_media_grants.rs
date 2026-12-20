use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use sha2::{Digest, Sha256};

use crate::auth::AuthStore;
use crate::http_v3::ENV_USE;

const TTL_MS: u64 = 120_000;
const MAX_GRANTS: usize = 256;
const MAX_SESSION_GRANTS: usize = 32;

#[derive(Clone)]
pub(crate) struct Grant {
    pub environment_id: String,
    pub identity: (String, String),
    pub child_ticket: String,
    pub session_id: String,
    pub expires_ms: u64,
    pub attachment: bool,
    pub hard_expires_ms: u64,
    pub lifetime: crate::forward_registry::ForwardLifetime,
    pub holds: Arc<AtomicUsize>,
}

pub(crate) struct MediaHold(Arc<AtomicUsize>);

impl Drop for MediaHold {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

impl Grant {
    pub(crate) fn hold(&self) -> Option<MediaHold> {
        if !self.attachment {
            return None;
        }
        self.holds.fetch_add(1, Ordering::AcqRel);
        Some(MediaHold(Arc::clone(&self.holds)))
    }

    fn retained(&self, now: u64) -> bool {
        self.expires_ms > now
            || (self.attachment
                && self.hard_expires_ms > now
                && self.holds.load(Ordering::Acquire) > 0)
    }
}

pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .and_then(|duration| u64::try_from(duration.as_millis()).ok())
        .unwrap_or(u64::MAX)
}

#[derive(Default)]
pub(crate) struct Grants(Mutex<HashMap<[u8; 32], Grant>>);

impl Drop for Grants {
    fn drop(&mut self) {
        let entries = self.0.get_mut().unwrap_or_else(|e| e.into_inner());
        for entry in entries.values() {
            entry.lifetime.revoke();
        }
    }
}

fn key(ticket: &str) -> [u8; 32] {
    Sha256::digest(ticket.as_bytes()).into()
}

pub(crate) fn valid_ticket(ticket: &str) -> bool {
    ticket.strip_prefix("pc_media_").is_some_and(|suffix| {
        suffix.len() == 43
            && suffix
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    })
}

pub(crate) fn issue(
    store: &Grants,
    mut grant: Grant,
    now: u64,
    authority_expiry: u64,
    child_expiry: u64,
) -> Result<(String, u64), ()> {
    let expires = now
        .saturating_add(TTL_MS)
        .min(authority_expiry)
        .min(child_expiry);
    if expires <= now || !valid_ticket(&grant.child_ticket) {
        return Err(());
    }
    let mut random = [0u8; 32];
    getrandom::fill(&mut random).map_err(|_| ())?;
    use base64::Engine as _;
    let ticket = format!(
        "pc_media_{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random)
    );
    let mut entries = store.0.lock().unwrap_or_else(|e| e.into_inner());
    entries.retain(|_, entry| {
        let keep = entry.retained(now);
        if !keep {
            entry.lifetime.revoke();
        }
        keep
    });
    if entries.len() >= MAX_GRANTS
        || entries
            .values()
            .filter(|entry| entry.session_id == grant.session_id)
            .count()
            >= MAX_SESSION_GRANTS
    {
        return Err(());
    }
    grant.expires_ms = expires;
    grant.hard_expires_ms = authority_expiry;
    entries.insert(key(&ticket), grant);
    Ok((ticket, expires))
}

pub(crate) fn read(store: &Grants, ticket: &str, now: u64) -> Option<Grant> {
    if !valid_ticket(ticket) {
        return None;
    }
    let mut entries = store.0.lock().unwrap_or_else(|e| e.into_inner());
    let key = key(ticket);
    if entries.get(&key).is_some_and(|entry| !entry.retained(now))
        && let Some(entry) = entries.remove(&key)
    {
        entry.lifetime.revoke();
    }
    entries
        .get(&key)
        .filter(|entry| entry.expires_ms > now && !entry.lifetime.is_revoked())
        .cloned()
}

pub(crate) fn release(store: &Grants, ticket: &str, session_id: &str, environment_id: &str) {
    if !valid_ticket(ticket) {
        return;
    }
    let mut entries = store.0.lock().unwrap_or_else(|e| e.into_inner());
    let key = key(ticket);
    if entries.get(&key).is_some_and(|entry| {
        entry.session_id == session_id && entry.environment_id == environment_id
    }) && let Some(entry) = entries.remove(&key)
    {
        entry.lifetime.revoke();
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn renew(
    store: &Grants,
    ticket: &str,
    session_id: &str,
    environment_id: &str,
    identity: &(String, String),
    now: u64,
    authority_expiry: u64,
    child_expiry: u64,
    attachment: bool,
) -> Option<u64> {
    let expires = now
        .saturating_add(TTL_MS)
        .min(authority_expiry)
        .min(child_expiry);
    if expires <= now || !valid_ticket(ticket) {
        return None;
    }
    let mut entries = store.0.lock().unwrap_or_else(|e| e.into_inner());
    let entry = entries.get_mut(&key(ticket))?;
    if entry.expires_ms <= now
        || entry.lifetime.is_revoked()
        || entry.attachment != attachment
        || entry.session_id != session_id
        || entry.environment_id != environment_id
        || &entry.identity != identity
    {
        return None;
    }
    entry.expires_ms = expires;
    entry.hard_expires_ms = authority_expiry;
    Some(expires)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn authorize_query(
    store: &Grants,
    query: &str,
    method: &str,
    path: &str,
    environment_id: &str,
    identity: &(String, String),
    auth: &AuthStore,
    now: u64,
) -> Option<Result<Grant, crate::auth::AuthError>> {
    let pairs: Vec<_> = url::form_urlencoded::parse(query.as_bytes()).collect();
    if !pairs.iter().any(|(key, _)| key == "parentMediaTicket") {
        return None;
    }
    let invalid = || crate::auth::AuthError {
        status: 401,
        code: "invalid_media_ticket",
        message: "Invalid environment media ticket.".into(),
        details: None,
    };
    if method != "GET" || path != "/api/files/media" || pairs.len() != 2 {
        return Some(Err(invalid()));
    }
    let ticket = pairs
        .iter()
        .find(|(key, _)| key == "parentMediaTicket")
        .map(|(_, value)| value.as_ref());
    let child = pairs
        .iter()
        .find(|(key, _)| key == "ticket")
        .map(|(_, value)| value.as_ref());
    let Some(grant) = ticket.and_then(|ticket| read(store, ticket, now)) else {
        return Some(Err(invalid()));
    };
    if child != Some(grant.child_ticket.as_str())
        || grant.environment_id != environment_id
        || &grant.identity != identity
    {
        return Some(Err(invalid()));
    }
    Some(
        auth.authenticate_session(&grant.session_id, ENV_USE)
            .map(|_| grant),
    )
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn scoped_grants_expire_and_cannot_be_released_or_renewed_by_another_owner() {
        let store = Grants::default();
        let identity = ("generation".to_owned(), "desktop".to_owned());
        let child = format!("pc_media_{}", "a".repeat(43));
        let grant = Grant {
            environment_id: "env".into(),
            identity: identity.clone(),
            child_ticket: child,
            session_id: "session".into(),
            expires_ms: 0,
            attachment: false,
            hard_expires_ms: 0,
            lifetime: crate::forward_registry::ForwardLifetime::new(0, None),
            holds: Arc::default(),
        };
        let mut revoked_grant = grant.clone();
        revoked_grant.lifetime = crate::forward_registry::ForwardLifetime::new(0, None);
        let (revoked_ticket, _) = issue(&store, revoked_grant, 1_000, 10_000, 8_000).unwrap();
        read(&store, &revoked_ticket, 2_000)
            .unwrap()
            .lifetime
            .revoke();
        assert!(
            renew(
                &store,
                &revoked_ticket,
                "session",
                "env",
                &identity,
                2_000,
                10_000,
                9_000,
                false
            )
            .is_none()
        );
        let (ticket, expires) = issue(&store, grant, 1_000, 10_000, 8_000).unwrap();
        assert!(
            renew(
                &store, &ticket, "session", "env", &identity, 2_000, 10_000, 9_000, true
            )
            .is_none()
        );
        assert_eq!(expires, 8_000);
        release(&store, &ticket, "other", "env");
        let live = read(&store, &ticket, 7_999).unwrap().lifetime;
        assert!(!live.is_revoked());
        assert!(
            renew(
                &store, &ticket, "session", "other", &identity, 2_000, 10_000, 9_000, false
            )
            .is_none()
        );
        assert!(
            renew(
                &store,
                &ticket,
                "session",
                "env",
                &("new".into(), "desktop".into()),
                2_000,
                10_000,
                9_000,
                false
            )
            .is_none()
        );
        assert!(read(&store, &ticket, 8_000).is_none());
        assert!(live.is_revoked());
        assert!(
            renew(
                &store, &ticket, "session", "env", &identity, 8_001, 10_000, 9_000, false
            )
            .is_none()
        );
    }

    #[test]
    fn attachment_hold_survives_admission_expiry_without_extending_admission() {
        let store = Grants::default();
        let lifetime = crate::forward_registry::ForwardLifetime::new(0, None);
        let grant = Grant {
            environment_id: "env".into(),
            identity: ("generation".into(), "desktop".into()),
            child_ticket: format!("pc_media_{}", "a".repeat(43)),
            session_id: "session".into(),
            expires_ms: 0,
            attachment: true,
            hard_expires_ms: 0,
            lifetime: lifetime.clone(),
            holds: Arc::default(),
        };
        let (ticket, expires) = issue(&store, grant, 1_000, 10_000, 8_000).unwrap();
        assert!(
            renew(
                &store,
                &ticket,
                "session",
                "env",
                &("generation".into(), "desktop".into()),
                2_000,
                10_000,
                9_000,
                false
            )
            .is_none()
        );
        let hold = read(&store, &ticket, 2_000).unwrap().hold().unwrap();
        assert!(read(&store, &ticket, expires).is_none());
        assert!(!lifetime.is_revoked());
        drop(hold);
        assert!(read(&store, &ticket, expires).is_none());
        assert!(lifetime.is_revoked());
    }

    #[test]
    fn redemption_is_bound_to_route_child_environment_identity_and_live_session() {
        let dir = tempfile::tempdir().unwrap();
        let auth = AuthStore::open(&dir.path().join("auth.json"));
        let (pairing, _, _) = auth.mint_pairing().unwrap();
        let access = auth.exchange_pairing(&pairing, None, None).unwrap()["accessToken"]
            .as_str()
            .unwrap()
            .to_owned();
        let session = auth.authenticate(&access, ENV_USE).unwrap();
        let store = Grants::default();
        let identity = ("generation".to_owned(), "desktop".to_owned());
        let child = format!("pc_media_{}", "a".repeat(43));
        let now = now_ms();
        let (ticket, _) = issue(
            &store,
            Grant {
                environment_id: "env".into(),
                identity: identity.clone(),
                child_ticket: child.clone(),
                session_id: session.session_id.clone(),
                expires_ms: 0,
                attachment: false,
                hard_expires_ms: 0,
                lifetime: crate::forward_registry::ForwardLifetime::new(0, None),
                holds: Arc::default(),
            },
            now,
            now + 60_000,
            now + 60_000,
        )
        .unwrap();
        let query = format!("ticket={child}&parentMediaTicket={ticket}");
        let check =
            |query: &str, method: &str, path: &str, env: &str, identity: &(String, String)| {
                authorize_query(&store, query, method, path, env, identity, &auth, now)
                    .is_some_and(|result| result.is_ok())
            };
        assert!(check(&query, "GET", "/api/files/media", "env", &identity));
        assert!(!check(&query, "POST", "/api/files/media", "env", &identity));
        assert!(!check(&query, "GET", "/api/files/image", "env", &identity));
        assert!(!check(
            &query,
            "GET",
            "/api/files/media",
            "other",
            &identity
        ));
        assert!(!check(
            &query,
            "GET",
            "/api/files/media",
            "env",
            &("new".into(), "desktop".into())
        ));
        assert!(!check(
            &format!("{query}&ticket={child}"),
            "GET",
            "/api/files/media",
            "env",
            &identity
        ));
        assert!(!check(
            &format!(
                "ticket=pc_media_{}&parentMediaTicket={ticket}",
                "b".repeat(43)
            ),
            "GET",
            "/api/files/media",
            "env",
            &identity
        ));
        let live = read(&store, &ticket, now).unwrap().lifetime;
        assert!(auth.register_media_lifetime(&session.session_id, &live, now + 60_000));
        auth.revoke_session(&session.session_id).unwrap();
        assert!(live.is_revoked());
        assert!(!check(&query, "GET", "/api/files/media", "env", &identity));
    }
}
