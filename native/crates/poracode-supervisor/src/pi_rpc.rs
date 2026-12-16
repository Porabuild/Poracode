//! Nonblocking request registry for Pi's JSONL RPC protocol.
//!
//! The supervisor submits private request/cancel commands. The registry
//! assigns opaque provider IDs, bounds request lifetime, correlates responses,
//! and leaves Pi events and idless replies untouched.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

const MAX_TIMEOUT: Duration = Duration::from_secs(24 * 60 * 60);
const DEFAULT_TIMEOUT: Duration = MAX_TIMEOUT;
const MAX_PENDING: usize = 4_096;
const MAX_ID_BYTES: usize = 128;
const MAX_COMMAND_BYTES: usize = 256;

#[derive(Debug)]
struct Pending {
    command: String,
    deadline: Instant,
}

/// Request/deadline authority for one Pi provider process.
#[derive(Debug, Default)]
pub struct PiRpcRegistry {
    pending: HashMap<String, Pending>,
}

impl PiRpcRegistry {
    /// Decode a private Pi command and return the JSONL message to write to Pi.
    /// A send command passes provider messages unchanged; cancel returns `None`.
    pub fn outbound(&mut self, command: &Value, now: Instant) -> Result<Option<Value>, String> {
        let object = command
            .as_object()
            .ok_or_else(|| "Pi RPC command must be an object".to_owned())?;
        match object.get("pi").and_then(Value::as_str) {
            Some("request") => self.request(object, now).map(Some),
            Some("send") => {
                if object
                    .keys()
                    .any(|key| !matches!(key.as_str(), "pi" | "message"))
                {
                    return Err("Pi RPC send command contains an unknown wrapper field".to_owned());
                }
                let message = object
                    .get("message")
                    .filter(|message| message.is_object())
                    .cloned()
                    .ok_or_else(|| "Pi RPC send message must be an object".to_owned())?;
                Ok(Some(message))
            }
            Some("cancel") => {
                if object
                    .keys()
                    .any(|key| !matches!(key.as_str(), "pi" | "requestId"))
                {
                    return Err(
                        "Pi RPC cancel command contains an unknown wrapper field".to_owned()
                    );
                }
                let request_id = string_field(object, "requestId")?;
                if request_id.is_empty() || request_id.len() > MAX_ID_BYTES {
                    return Err(
                        "Pi RPC request id must be non-empty and at most 128 bytes".to_owned()
                    );
                }
                self.pending.remove(request_id);
                Ok(None)
            }
            Some(other) => Err(format!("unsupported Pi RPC command: {other}")),
            None => Err("Pi RPC command is missing pi".to_owned()),
        }
    }

    /// Correlate one native-classified provider message.
    ///
    /// Non-response events, including responses with no string id, are
    /// returned unchanged. Matched responses retain every provider field and
    /// late, duplicate, unsolicited, and unknown string-id responses drop.
    pub fn translate(&mut self, classification: &str, raw: Value, now: Instant) -> Option<Value> {
        if classification != "response" {
            return Some(raw);
        }
        let Some(request_id) = raw.get("id").and_then(Value::as_str) else {
            return Some(raw);
        };
        let pending = self.pending.remove(request_id)?;
        if now >= pending.deadline {
            return Some(timeout_response(request_id, &pending.command));
        }
        Some(raw)
    }

    /// Emit and remove requests whose deadlines have passed.
    pub fn timeouts(&mut self, now: Instant) -> Vec<Value> {
        let expired = self
            .pending
            .iter()
            .filter(|(_, pending)| pending.deadline <= now)
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        expired
            .into_iter()
            .filter_map(|id| {
                let pending = self.pending.remove(&id)?;
                Some(timeout_response(&id, &pending.command))
            })
            .collect()
    }

    /// Earliest outstanding deadline, for event loops using `recv_timeout`.
    pub fn next_deadline(&self) -> Option<Instant> {
        self.pending.values().map(|pending| pending.deadline).min()
    }

    fn request(&mut self, object: &Map<String, Value>, now: Instant) -> Result<Value, String> {
        if object
            .keys()
            .any(|key| !matches!(key.as_str(), "pi" | "requestId" | "message" | "timeoutMs"))
        {
            return Err("Pi RPC command contains an unknown wrapper field".to_owned());
        }
        let request_id = string_field(object, "requestId")?;
        if request_id.is_empty() || request_id.len() > MAX_ID_BYTES {
            return Err("Pi RPC request id must be non-empty and at most 128 bytes".to_owned());
        }
        if self.pending.contains_key(request_id) {
            return Err("Pi RPC request id is already pending".to_owned());
        }
        if self.pending.len() >= MAX_PENDING {
            return Err("too many outstanding Pi RPC requests".to_owned());
        }
        let mut message = object
            .get("message")
            .and_then(Value::as_object)
            .cloned()
            .ok_or_else(|| "Pi RPC request message must be an object".to_owned())?;
        let command = message
            .get("type")
            .and_then(Value::as_str)
            .filter(|command| !command.trim().is_empty() && command.len() <= MAX_COMMAND_BYTES)
            .ok_or_else(|| {
                "Pi RPC request type must be non-empty and at most 256 bytes".to_owned()
            })?
            .to_owned();
        let timeout_ms = match object.get("timeoutMs") {
            Some(value) => value
                .as_u64()
                .ok_or_else(|| "Pi RPC timeoutMs must be a positive integer".to_owned())?,
            None => DEFAULT_TIMEOUT.as_millis() as u64,
        };
        let timeout = Duration::from_millis(timeout_ms);
        if timeout.is_zero() || timeout > MAX_TIMEOUT {
            return Err("Pi RPC timeout must be between 1ms and 24h".to_owned());
        }
        message.insert("id".to_owned(), Value::String(request_id.to_owned()));
        self.pending.insert(
            request_id.to_owned(),
            Pending {
                command,
                deadline: now + timeout,
            },
        );
        Ok(Value::Object(message))
    }
}

fn string_field<'a>(object: &'a Map<String, Value>, name: &str) -> Result<&'a str, String> {
    object
        .get(name)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("Pi RPC command is missing string field {name}"))
}

fn timeout_response(request_id: &str, command: &str) -> Value {
    json!({
        "type": "response",
        "id": request_id,
        "command": command,
        "success": false,
        "error": "Pi RPC request timed out."
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn good<T: Default, E>(result: Result<T, E>) -> T {
        assert!(result.is_ok());
        result.unwrap_or_default()
    }

    fn present<T: Default>(value: Option<T>) -> T {
        assert!(value.is_some());
        value.unwrap_or_default()
    }

    fn request(id: &str, command: &str, timeout_ms: Option<u64>) -> Value {
        let mut value = json!({
            "pi": "request",
            "requestId": id,
            "message": {"type": command, "payload": {"unknown": true}}
        });
        if let Some(timeout_ms) = timeout_ms {
            value["timeoutMs"] = json!(timeout_ms);
        }
        value
    }

    #[test]
    fn registers_request_and_preserves_full_matched_response() {
        let now = Instant::now();
        let mut registry = PiRpcRegistry::default();
        let outbound = present(good(
            registry.outbound(&request("pi-rpc-1", "prompt", None), now),
        ));
        assert_eq!(outbound["id"], "pi-rpc-1");
        assert!(outbound["payload"]["unknown"].as_bool().unwrap_or(false));
        assert_eq!(registry.next_deadline(), Some(now + DEFAULT_TIMEOUT));
        let response =
            json!({"type":"response","id":"pi-rpc-1","success":true,"data":{"x":1},"future":7});
        assert_eq!(
            registry.translate("response", response.clone(), now),
            Some(response)
        );
        assert!(
            registry
                .translate(
                    "response",
                    json!({"type":"response","id":"pi-rpc-1","success":true}),
                    now
                )
                .is_none()
        );
    }

    #[test]
    fn preserves_idless_responses_and_events_as_events() {
        let mut registry = PiRpcRegistry::default();
        let idless = json!({"type":"response","success":true,"data":{"notification":true}});
        assert_eq!(
            registry.translate("response", idless.clone(), Instant::now()),
            Some(idless)
        );
        let event = json!({"type":"agent_end","unknown":{"kept":true}});
        assert_eq!(
            registry.translate("agent_end", event.clone(), Instant::now()),
            Some(event)
        );
    }

    #[test]
    fn timeout_drops_late_response_without_affecting_other_requests() {
        let now = Instant::now();
        let mut registry = PiRpcRegistry::default();
        good(registry.outbound(&request("slow", "slow", Some(1)), now));
        good(registry.outbound(&request("fast", "fast", Some(1000)), now));
        let expired = registry.timeouts(now + Duration::from_millis(2));
        assert_eq!(expired.len(), 1);
        assert_eq!(expired[0]["id"], "slow");
        assert!(
            registry
                .translate(
                    "response",
                    json!({"type":"response","id":"slow","success":true}),
                    now + Duration::from_millis(3)
                )
                .is_none()
        );
        assert!(
            registry
                .translate(
                    "response",
                    json!({"type":"response","id":"fast","success":true}),
                    now + Duration::from_millis(3)
                )
                .is_some()
        );
    }

    #[test]
    fn overwrites_spoofed_ids_and_rejects_duplicate_handles_and_bad_bounds() {
        let now = Instant::now();
        let mut registry = PiRpcRegistry::default();
        let mut spoof = request("id", "prompt", None);
        spoof["message"]["id"] = json!("wrong");
        assert_eq!(present(good(registry.outbound(&spoof, now)))["id"], "id");
        assert!(
            registry
                .outbound(&request("id", "prompt", None), now)
                .is_err()
        );
        assert!(
            registry
                .outbound(&request(&"x".repeat(129), "prompt", None), now)
                .is_err()
        );
        assert!(
            registry
                .outbound(&request("timeout", "prompt", Some(0)), now)
                .is_err()
        );
        assert_eq!(
            present(good(registry.outbound(
                &json!({"pi":"send","message":{"type":"extension_ui_response","id":"ui-1"}}),
                now
            )))["id"],
            "ui-1"
        );
    }

    #[test]
    fn cancel_suppresses_pending_replies_and_drop_releases_state() {
        let now = Instant::now();
        let mut registry = PiRpcRegistry::default();
        good(registry.outbound(&request("cancel", "prompt", None), now));
        assert!(
            good(registry.outbound(&json!({"pi":"cancel","requestId":"cancel"}), now)).is_none()
        );
        assert!(
            registry
                .translate(
                    "response",
                    json!({"type":"response","id":"cancel","success":true}),
                    now
                )
                .is_none()
        );
        good(registry.outbound(&request("close", "prompt", None), now));
        drop(registry);
    }
}
