use crate::relay_client::RelayForwardOrigin;
use aws_lc_rs::hmac;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use std::{
    collections::HashMap,
    net::IpAddr,
    path::Path,
    sync::{Mutex, MutexGuard},
    time::{Duration, Instant},
};
use url::Url;
use uuid::Uuid;

const COOKIE_NAME: &str = "__Host-poracode-forward";
const ENTER_TTL: Duration = Duration::from_secs(10 * 60);
const EXCHANGE_TTL: Duration = Duration::from_secs(60);
const SESSION_TTL: Duration = Duration::from_secs(12 * 60 * 60);
const MAX_ENTERS: usize = 4096;
const MAX_EXCHANGES: usize = 8192;
const MAX_SESSIONS: usize = 4096;

pub fn derive_forward_owner(secret: &str, desktop_id: &str) -> Result<String, String> {
    let invalid = || "Invalid forward origin identity.".to_owned();
    let key = URL_SAFE_NO_PAD.decode(secret).map_err(|_| invalid())?;
    if key.len() != 32 || URL_SAFE_NO_PAD.encode(&key) != secret || desktop_id.is_empty() {
        return Err(invalid());
    }
    let key = hmac::Key::new(hmac::HMAC_SHA256, &key);
    let mut context = hmac::Context::with_key(&key);
    context.update(b"poracode-forward-origin-v1\0");
    context.update(desktop_id.as_bytes());
    let digest = context.sign();
    Ok(digest.as_ref()[..12]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

pub fn direct_origin(
    base_dir: &Path,
    desktop_id: &str,
    base_url: &str,
) -> Result<RelayForwardOrigin, String> {
    let url = Url::parse(base_url.trim()).map_err(|_| "Invalid forward base URL.")?;
    let host = url.host_str().ok_or("Invalid forward base URL.")?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
        || host.parse::<IpAddr>().is_ok()
        || host.len() > 193
        || host.split('.').any(|label| {
            label.is_empty()
                || label.len() > 63
                || !label.as_bytes()[0].is_ascii_alphanumeric()
                || !label.as_bytes()[label.len() - 1].is_ascii_alphanumeric()
                || !label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
    {
        return Err("Invalid forward base URL.".into());
    }
    let secret = crate::managed_secret::read_or_create(base_dir)?;
    Ok(RelayForwardOrigin {
        base_url: url.origin().ascii_serialization(),
        owner_id: derive_forward_owner(&secret, desktop_id)?,
    })
}

struct Entry {
    forward_id: String,
    origin: String,
    expires: Instant,
}

#[derive(Default)]
struct State {
    enters: HashMap<String, Entry>,
    exchanges: HashMap<String, Entry>,
    sessions: HashMap<String, Entry>,
}

#[derive(Default)]
pub struct ForwardAuth {
    state: Mutex<State>,
}

fn token() -> Option<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).ok()?;
    Some(URL_SAFE_NO_PAD.encode(bytes))
}

fn valid_token(value: &str) -> bool {
    value.len() == 43
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn valid_origin(forward_id: &str, origin: &str) -> bool {
    let Ok(id) = Uuid::parse_str(forward_id) else {
        return false;
    };
    if id.to_string() != forward_id {
        return false;
    }
    let Ok(url) = Url::parse(origin) else {
        return false;
    };
    if url.scheme() != "https" || url.origin().ascii_serialization() != origin {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let Some((label, base)) = host.split_once('.') else {
        return false;
    };
    let Some(owner) = label
        .strip_prefix("f-")
        .and_then(|s| s.strip_suffix(&format!("-{}", id.simple())))
    else {
        return false;
    };
    !base.is_empty()
        && owner.len() == 24
        && owner
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn strict_cookie(header: &str) -> Option<&str> {
    let mut found = None;
    for crumb in header.split(';') {
        let Some((name, value)) = crumb.split_once('=') else {
            continue;
        };
        if name.trim() == COOKIE_NAME {
            if found.is_some() {
                return None;
            }
            found = Some(value.trim());
        }
    }
    found.filter(|value| valid_token(value))
}

impl ForwardAuth {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }

    pub fn issue_enter(&self, forward_id: &str, origin: &str) -> Option<String> {
        if !valid_origin(forward_id, origin) {
            return None;
        }
        let token = token()?;
        let now = Instant::now();
        let mut state = self.state();
        state.enters.retain(|_, entry| entry.expires > now);
        if state.enters.len() >= MAX_ENTERS {
            return None;
        }
        state.enters.insert(
            token.clone(),
            Entry {
                forward_id: forward_id.to_owned(),
                origin: origin.to_owned(),
                expires: now + ENTER_TTL,
            },
        );
        Some(format!("/forward/{forward_id}/enter?fwt={token}"))
    }

    pub fn begin_exchange_for_origin(
        &self,
        forward_id: &str,
        enter_token: &str,
        expected_origin: &str,
    ) -> Option<String> {
        if !valid_token(enter_token) {
            return None;
        }
        let now = Instant::now();
        let mut state = self.state();
        let entry = state.enters.get(enter_token)?;
        if entry.forward_id != forward_id || entry.origin != expected_origin || entry.expires <= now
        {
            return None;
        }
        let origin = entry.origin.clone();
        let capability = token()?;
        state.exchanges.retain(|_, entry| entry.expires > now);
        if state.exchanges.len() >= MAX_EXCHANGES {
            return None;
        }
        state.exchanges.insert(
            capability.clone(),
            Entry {
                forward_id: forward_id.to_owned(),
                origin: origin.clone(),
                expires: now + EXCHANGE_TTL,
            },
        );
        Some(format!(
            "{origin}/.poracode-forward/exchange?fx={capability}"
        ))
    }

    pub fn exchange(&self, forward_id: &str, origin: &str, capability: &str) -> Option<String> {
        if !valid_token(capability) {
            return None;
        }
        let now = Instant::now();
        let mut state = self.state();
        let entry = state.exchanges.get(capability)?;
        if entry.forward_id != forward_id || entry.origin != origin || entry.expires <= now {
            return None;
        }
        state.sessions.retain(|_, entry| entry.expires > now);
        if state.sessions.len() >= MAX_SESSIONS {
            return None;
        }
        let session = token()?;
        state.exchanges.remove(capability);
        state.sessions.insert(
            session.clone(),
            Entry {
                forward_id: forward_id.to_owned(),
                origin: origin.to_owned(),
                expires: now + SESSION_TTL,
            },
        );
        Some(session)
    }

    pub fn authorize(&self, forward_id: &str, origin: &str, cookie: &str) -> bool {
        let Some(session) = strict_cookie(cookie) else {
            return false;
        };
        let now = Instant::now();
        let mut state = self.state();
        let Some(entry) = state.sessions.get_mut(session) else {
            return false;
        };
        if entry.forward_id != forward_id || entry.origin != origin || entry.expires <= now {
            return false;
        }
        entry.expires = now + SESSION_TTL;
        true
    }

    pub fn revoke(&self, forward_id: &str) {
        let mut state = self.state();
        state
            .enters
            .retain(|_, entry| entry.forward_id != forward_id);
        state
            .exchanges
            .retain(|_, entry| entry.forward_id != forward_id);
        state
            .sessions
            .retain(|_, entry| entry.forward_id != forward_id);
    }
}

pub fn cookie_header(session: &str) -> String {
    format!(
        "{COOKIE_NAME}={session}; Max-Age={}; Path=/; Secure; HttpOnly; SameSite=Lax",
        SESSION_TTL.as_secs()
    )
}

pub fn origin_matches(expected: &str, supplied: Option<&str>) -> bool {
    supplied.is_none_or(|origin| origin == expected)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used)]
    use super::*;

    const ID: &str = "12345678-1234-4234-8234-123456789abc";
    const ORIGIN: &str =
        "https://f-0123456789abcdef01234567-12345678123442348234123456789abc.apps.example.test";

    #[test]
    fn exchange_is_single_use_and_session_is_bound_and_revocable() {
        let auth = ForwardAuth::default();
        let path = auth.issue_enter(ID, ORIGIN).expect("enter path");
        let enter = path.split_once("fwt=").expect("enter token").1;
        assert!(
            auth.begin_exchange_for_origin("other", enter, ORIGIN)
                .is_none()
        );
        let url = auth
            .begin_exchange_for_origin(ID, enter, ORIGIN)
            .expect("exchange URL");
        let cap = url.split_once("fx=").expect("exchange capability").1;
        assert!(auth.exchange(ID, "https://other.example", cap).is_none());
        let session = auth.exchange(ID, ORIGIN, cap).expect("session");
        assert!(auth.exchange(ID, ORIGIN, cap).is_none());
        assert!(auth.begin_exchange_for_origin(ID, enter, ORIGIN).is_some());
        let cookie = cookie_header(&session);
        assert!(cookie.contains("; Secure; HttpOnly; SameSite=Lax"));
        assert!(auth.authorize(ID, ORIGIN, &cookie));
        assert!(!auth.authorize("other", ORIGIN, &cookie));
        assert!(!auth.authorize(ID, "https://other.example", &cookie));
        assert!(!auth.authorize(
            ID,
            ORIGIN,
            &format!("{COOKIE_NAME}={session}; {COOKIE_NAME}={session}")
        ));
        auth.revoke(ID);
        assert!(!auth.authorize(ID, ORIGIN, &cookie));
        assert!(auth.begin_exchange_for_origin(ID, enter, ORIGIN).is_none());
    }

    #[test]
    fn direct_origin_matches_node_owner_vector_and_validates_base() -> Result<(), String> {
        let secret = URL_SAFE_NO_PAD.encode([7u8; 32]);
        assert_eq!(
            derive_forward_owner(&secret, "host-a")?,
            "dcb2e61b004a889d8d1bbe5b"
        );
        assert!(derive_forward_owner(&format!("{secret}="), "host-a").is_err());
        assert!(derive_forward_owner(&secret, "").is_err());
        let dir = tempfile::tempdir().map_err(|error| error.to_string())?;
        let path = dir.path().join("forward-origin-secret.v1.json");
        std::fs::write(
            &path,
            serde_json::json!({"version": 1, "originSecret": secret}).to_string(),
        )
        .map_err(|error| error.to_string())?;
        let origin = direct_origin(dir.path(), "host-a", " https://Apps.Example.test:443/ ")?;
        assert_eq!(origin.base_url, "https://apps.example.test");
        assert_eq!(origin.owner_id, "dcb2e61b004a889d8d1bbe5b");
        for invalid in [
            "http://apps.example.test",
            "https://127.0.0.1",
            "https://user@apps.example.test",
            "https://apps.example.test/path",
            "https://apps.example.test/?q=1",
            "https://bad_label.test",
        ] {
            assert!(direct_origin(dir.path(), "host-a", invalid).is_err());
        }
        Ok(())
    }

    #[test]
    fn bounded_state_refuses_admission_and_wrong_ingress() {
        let auth = ForwardAuth::default();
        let path = auth.issue_enter(ID, ORIGIN).expect("enter path");
        let enter = path.split_once("fwt=").expect("enter token").1;
        assert!(
            auth.begin_exchange_for_origin(ID, enter, "https://other.example")
                .is_none()
        );
        {
            let mut state = auth.state();
            for index in 1..MAX_ENTERS {
                state.enters.insert(
                    index.to_string(),
                    Entry {
                        forward_id: ID.to_owned(),
                        origin: ORIGIN.to_owned(),
                        expires: Instant::now() + ENTER_TTL,
                    },
                );
            }
        }
        assert!(auth.issue_enter(ID, ORIGIN).is_none());
    }

    #[test]
    fn rejects_invalid_origin_and_expired_tokens() {
        let auth = ForwardAuth::default();
        assert!(auth.issue_enter(ID, "http://example.test").is_none());
        assert!(auth.issue_enter(ID, "https://example.test").is_none());
        assert!(auth.issue_enter("invalid", ORIGIN).is_none());
        assert!(!origin_matches(ORIGIN, Some("null")));
        assert!(origin_matches(ORIGIN, None));
        let path = auth.issue_enter(ID, ORIGIN).expect("enter path");
        let enter = path.split_once("fwt=").expect("enter token").1;
        let url = auth
            .begin_exchange_for_origin(ID, enter, ORIGIN)
            .expect("exchange URL");
        let cap = url.split_once("fx=").expect("exchange capability").1;
        auth.state()
            .exchanges
            .get_mut(cap)
            .expect("exchange record")
            .expires = Instant::now();
        assert!(auth.exchange(ID, ORIGIN, cap).is_none());
        let url = auth
            .begin_exchange_for_origin(ID, enter, ORIGIN)
            .expect("fresh exchange URL");
        let cap = url.split_once("fx=").expect("fresh capability").1;
        let session = auth.exchange(ID, ORIGIN, cap).expect("session");
        auth.state()
            .sessions
            .get_mut(&session)
            .expect("session record")
            .expires = Instant::now();
        assert!(!auth.authorize(ID, ORIGIN, &cookie_header(&session)));
        auth.state()
            .enters
            .get_mut(enter)
            .expect("enter record")
            .expires = Instant::now();
        assert!(auth.begin_exchange_for_origin(ID, enter, ORIGIN).is_none());
    }
}
