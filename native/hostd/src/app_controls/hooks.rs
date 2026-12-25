//! `POST /v1/agent-event` on the loopback listener, for CLIs this host
//! launched itself.

use sha2::{Digest, Sha256};

use super::*;

pub(super) const HOOK_PATH: &str = "/v1/agent-event";
const MAX_HOOK_BODY_BYTES: usize = 64 * 1024;

/// Applies one hook envelope and answers with a status and body.
pub(crate) type HookSink = Box<dyn Fn(&[u8]) -> (u16, Value) + Send + Sync>;

impl AppControlsMcpServer {
    /// The first sink wins; the server outlives session restarts.
    pub(crate) fn set_hook_sink(&self, sink: HookSink) {
        let _ = self.hook_sink.set(sink);
    }

    /// The URL and bearer secret a launched CLI reports to, starting the
    /// loopback listener if needed.
    pub(crate) fn hook_ingress(self: &Arc<Self>) -> Result<(String, String), String> {
        let addr = self.loopback_addr()?;
        let secret = self
            .hook_secret
            .get_or_init(|| format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple()))
            .clone();
        Ok((
            format!("http://127.0.0.1:{}{HOOK_PATH}", addr.port()),
            secret,
        ))
    }

    pub(super) fn handle_hook_event(
        &self,
        method: &str,
        headers: &[(String, String)],
        body: &[u8],
    ) -> McpHttpResponse {
        if method != "POST" {
            return McpHttpResponse::empty(405, vec![("Allow".to_owned(), "POST".to_owned())]);
        }
        let token = headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case("authorization"))
            .and_then(|(_, value)| value.strip_prefix("Bearer "));
        let authorized = token
            .zip(self.hook_secret.get())
            .is_some_and(|(token, secret)| {
                Sha256::digest(token.as_bytes()) == Sha256::digest(secret.as_bytes())
            });
        if !authorized {
            return McpHttpResponse::json(401, json!({ "error": "unauthorized" }), Vec::new());
        }
        match self.hook_sink.get() {
            Some(sink) if body.len() <= MAX_HOOK_BODY_BYTES => {
                let (status, reply) = sink(body);
                McpHttpResponse::json(status, reply, Vec::new())
            }
            Some(_) => McpHttpResponse::json(413, json!({ "error": "too_large" }), Vec::new()),
            None => McpHttpResponse::json(503, json!({ "error": "unavailable" }), Vec::new()),
        }
    }
}
