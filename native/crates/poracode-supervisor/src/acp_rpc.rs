//! Bounded request correlation helpers for the ACP provider transport.
//!
//! Host-originated JSON-RPC requests are tracked by their wire id while they
//! are in flight. Agent-originated requests use an independent id namespace
//! and are not entered into this tracker.

use std::collections::HashSet;

use serde_json::{Value, json};

/// Maximum number of outstanding host-to-agent ACP requests per process.
pub const MAX_PENDING_REQUESTS: usize = 1024;
/// Maximum encoded request-id size retained by the pending registry.
pub const MAX_REQUEST_ID_BYTES: usize = 256;

/// Return the canonical key for a JSON-RPC id supported by ACP.
///
/// Strings, numbers, and null are preserved as distinct identities. Boolean,
/// array, and object ids are invalid JSON-RPC request ids.
pub fn id_key(id: &Value) -> Option<String> {
    match id {
        Value::String(_) | Value::Number(_) | Value::Null => serde_json::to_string(id)
            .ok()
            .filter(|key| key.len() <= MAX_REQUEST_ID_BYTES),
        _ => None,
    }
}

/// Extract an outbound request id. Notifications and host responses have no
/// pending response to correlate and return `Ok(None)`.
pub fn outbound_request_id(message: &Value) -> Result<Option<(String, Value)>, &'static str> {
    let Some(envelope) = message.as_object() else {
        return Err("ACP message must be a JSON object");
    };
    if !envelope.contains_key("method") {
        return Ok(None);
    }
    let Some(id) = envelope.get("id") else {
        return Ok(None);
    };
    let key = id_key(id).ok_or("ACP request id must be a string, number, or null")?;
    Ok(Some((key, id.clone())))
}

/// Result of registering a host-originated ACP request id.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RegisterRequest {
    /// The request may be sent to the provider.
    Registered,
    /// This id is already pending or is suppressing a late duplicate reply.
    Duplicate,
    /// The combined pending and suppressed-id budget is full.
    AtCapacity,
}

/// Outcome when the provider replies with an ACP response id.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ResolveResponse {
    /// A currently pending host request was matched.
    Matched,
    /// A response to a rejected duplicate id arrived and was suppressed.
    Suppressed,
    /// No host request is waiting for this response.
    Unmatched,
}

/// Bounded correlation state for host-originated ACP requests.
#[derive(Debug, Default)]
pub struct RequestRegistry {
    pending: HashSet<String>,
    suppressed: HashSet<String>,
}

impl RequestRegistry {
    /// Register an outbound id before its request is queued to provider stdin.
    pub fn register(&mut self, id: String) -> RegisterRequest {
        if self.suppressed.contains(&id) {
            return RegisterRequest::Duplicate;
        }
        if self.pending.remove(&id) {
            // Two in-flight calls sharing one JSON-RPC id are ambiguous. Reject
            // the id and consume the provider's eventual response as stale.
            self.suppressed.insert(id);
            return RegisterRequest::Duplicate;
        }
        if self.pending.len() + self.suppressed.len() >= MAX_PENDING_REQUESTS {
            return RegisterRequest::AtCapacity;
        }
        self.pending.insert(id);
        RegisterRequest::Registered
    }

    /// Resolve a provider response, ignoring late and duplicate replies.
    pub fn resolve(&mut self, id: &str) -> ResolveResponse {
        if self.suppressed.remove(id) {
            return ResolveResponse::Suppressed;
        }
        if self.pending.remove(id) {
            return ResolveResponse::Matched;
        }
        ResolveResponse::Unmatched
    }
}

/// Return an ACP JSON-RPC error response preserving the request id.
pub fn error_response(id: &Value, code: i64, message: &str) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message }
    }))
    .unwrap_or_default()
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn ids_preserve_wire_type_and_accept_null() {
        assert_ne!(id_key(&json!(1)), id_key(&json!("1")));
        assert!(id_key(&Value::Null).is_some());
        assert!(id_key(&json!(true)).is_none());
        assert!(id_key(&json!({})).is_none());
    }

    #[test]
    fn only_requests_are_registered_for_response_correlation() {
        assert!(matches!(
            outbound_request_id(&json!({"jsonrpc":"2.0","method":"session/prompt"})),
            Ok(None)
        ));
        assert!(matches!(
            outbound_request_id(&json!({"jsonrpc":"2.0","id":0,"method":"session/prompt"})),
            Ok(Some((key, Value::Number(_)))) if key == "0"
        ));
        assert!(matches!(
            outbound_request_id(&json!({"jsonrpc":"2.0","id":0,"result":{}})),
            Ok(None)
        ));
        assert!(outbound_request_id(&json!({"jsonrpc":"2.0","id":false,"method":"x"})).is_err());
    }

    #[test]
    fn registry_rejects_duplicate_ids_and_suppresses_the_late_provider_response() {
        let mut registry = RequestRegistry::default();
        assert_eq!(
            registry.register("0".to_owned()),
            RegisterRequest::Registered
        );
        assert_eq!(
            registry.register("0".to_owned()),
            RegisterRequest::Duplicate
        );
        assert_eq!(registry.resolve("0"), ResolveResponse::Suppressed);
        assert_eq!(registry.resolve("0"), ResolveResponse::Unmatched);
        assert_eq!(
            registry.register("0".to_owned()),
            RegisterRequest::Registered
        );
        assert_eq!(registry.resolve("0"), ResolveResponse::Matched);
    }

    #[test]
    fn registry_caps_pending_and_suppressed_ids_in_aggregate() {
        let mut registry = RequestRegistry::default();
        for id in 0..MAX_PENDING_REQUESTS {
            assert_eq!(
                registry.register(id.to_string()),
                RegisterRequest::Registered
            );
        }
        assert_eq!(
            registry.register("0".to_owned()),
            RegisterRequest::Duplicate
        );
        assert_eq!(
            registry.register("overflow".to_owned()),
            RegisterRequest::AtCapacity
        );
        assert_eq!(registry.resolve("0"), ResolveResponse::Suppressed);
        assert_eq!(
            registry.register("overflow".to_owned()),
            RegisterRequest::Registered
        );
    }

    #[test]
    fn local_error_response_keeps_the_original_id() {
        let raw = error_response(&json!(7), -32600, "invalid request");
        let response: Value = serde_json::from_slice(&raw).expect("valid JSON-RPC response");
        assert_eq!(response["id"], 7);
        assert_eq!(response["error"]["code"], -32600);
    }
}
