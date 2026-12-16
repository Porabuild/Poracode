//! One-shot path grants. A failed redemption spends the ticket as well.
use crate::auth::{iso, sha256_hex};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use std::collections::VecDeque;

const TTL_MS: u64 = 30_000;
const MAX_LIVE: usize = 256;

#[derive(Default)]
pub(super) struct ImageTicketStore(VecDeque<StoredTicket>);
struct StoredTicket {
    digest: String,
    path: String,
    session_id: String,
    expires: u64,
}

impl ImageTicketStore {
    pub(super) fn issue(
        &mut self,
        path: String,
        session_id: String,
        now: u64,
    ) -> Result<Value, String> {
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).map_err(|_| "Image ticket generation failed")?;
        let ticket = format!("lc_img_{}", URL_SAFE_NO_PAD.encode(bytes));
        let expires = now.saturating_add(TTL_MS);
        self.0.retain(|value| value.expires > now);
        if self.0.len() >= MAX_LIVE {
            self.0.pop_front();
        }
        self.0.push_back(StoredTicket {
            digest: sha256_hex(&ticket),
            path,
            session_id,
            expires,
        });
        Ok(json!({"ticket":ticket,"expiresAt":iso(expires)}))
    }

    pub(super) fn consume(&mut self, ticket: &str, path: &str, now: u64) -> Option<String> {
        let digest = sha256_hex(ticket);
        let index = self.0.iter().position(|entry| entry.digest == digest)?;
        let entry = self.0.remove(index)?;
        (entry.path == path && entry.expires > now).then_some(entry.session_id)
    }
    pub(super) fn revoke_session(&mut self, id: &str) {
        self.0.retain(|entry| entry.session_id != id);
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scoped_single_use_and_expiry() -> Result<(), String> {
        let mut store = ImageTicketStore::default();
        for (path, now, valid) in [("/a", 1, true), ("/b", 1, false), ("/a", TTL_MS, false)] {
            let result = store.issue("/a".into(), "session".into(), 0)?;
            assert_eq!(result["expiresAt"], iso(TTL_MS));
            let token = result["ticket"].as_str().ok_or("no ticket")?;
            assert_eq!(
                store.consume(token, path, now).as_deref(),
                valid.then_some("session")
            );
            assert!(store.consume(token, "/a", 1).is_none());
        }
        assert!(store.consume("unknown", "/a", 1).is_none());
        Ok(())
    }
    #[test]
    fn bounded_fifo_and_revocation() -> Result<(), String> {
        let mut store = ImageTicketStore::default();
        let mut tokens = vec![];
        for _ in 0..=MAX_LIVE {
            let reply = store.issue("/a".into(), "s".into(), 0)?;
            tokens.push(reply["ticket"].as_str().ok_or("missing ticket")?.to_owned());
        }
        assert_eq!(store.0.len(), MAX_LIVE);
        assert!(store.consume(&tokens[0], "/a", 1).is_none());
        assert!(store.consume(&tokens[1], "/a", 1).is_some());
        store.revoke_session("s");
        assert!(store.0.is_empty());
        Ok(())
    }
}
