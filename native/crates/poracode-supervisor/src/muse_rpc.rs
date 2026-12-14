//! Nonblocking JSON-RPC ownership for the Muse MSP provider transport.
//!
//! The supervisor submits private `msp` commands. This registry allocates the
//! provider-visible numeric ids and translates matched responses back to the
//! caller's opaque string ids. It does not parse Muse session or turn payloads.

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

const MAX_TIMEOUT: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_PENDING_REQUESTS: usize = 4_096;
const MAX_SERVER_REQUESTS: usize = 4_096;
const MAX_REQUEST_ID_BYTES: usize = 128;
const MAX_METHOD_BYTES: usize = 256;

#[derive(Debug)]
struct Pending {
    request_id: String,
    method: String,
    deadline: Instant,
}

/// Registry that can be driven by an async event loop without blocking reads.
#[derive(Debug, Default)]
pub struct MuseRpcRegistry {
    next_id: u64,
    pending: HashMap<u64, Pending>,
    by_request: HashMap<String, u64>,
    server_requests: HashSet<String>,
    initialized: bool,
    initialized_notified: bool,
    initialize_id: Option<u64>,
}

impl MuseRpcRegistry {
    /// Earliest pending request deadline, for an event loop using
    /// `recv_timeout` without periodic polling.
    pub fn next_deadline(&self) -> Option<Instant> {
        self.pending.values().map(|pending| pending.deadline).min()
    }

    /// Decode a private host command and return the provider JSON-RPC frame.
    /// Cancellation is local: late provider responses are dropped.
    pub fn outbound(&mut self, command: &Value, now: Instant) -> Result<Option<Value>, String> {
        let object = command
            .as_object()
            .ok_or_else(|| "Muse RPC command must be an object".to_owned())?;
        match object.get("msp").and_then(Value::as_str) {
            Some("request") => self.request(object, now).map(Some),
            Some("notification") => self.notification(object).map(Some),
            Some("respond") => self.respond(object).map(Some),
            Some("cancel") => {
                let request_id = string_field(object, "requestId")?;
                if let Some(id) = self.by_request.remove(request_id) {
                    self.pending.remove(&id);
                    if self.initialize_id == Some(id) {
                        self.initialize_id = None;
                    }
                }
                Ok(None)
            }
            Some(other) => Err(format!("unsupported Muse RPC command: {other}")),
            None => Err("Muse RPC command is missing msp".to_owned()),
        }
    }

    /// Process one native-classified provider message.
    ///
    /// Notifications and server requests are returned unchanged. Matched
    /// responses are rewritten to the opaque host
    /// request id; duplicate, expired, and unsolicited responses are dropped.
    pub fn translate(
        &mut self,
        classification: &str,
        raw: Value,
        now: Instant,
    ) -> Result<Option<Value>, String> {
        if classification != "response" {
            if classification == "request" {
                let id = raw
                    .get("id")
                    .filter(|id| id.is_number() || id.is_string())
                    .ok_or_else(|| "Muse server request has an invalid id".to_owned())?;
                let key = id_key(id)?;
                if self.server_requests.len() >= MAX_SERVER_REQUESTS
                    && !self.server_requests.contains(&key)
                {
                    return Err("too many outstanding Muse server requests".to_owned());
                }
                if !self.server_requests.insert(key) {
                    return Ok(None);
                }
            }
            return Ok(Some(raw));
        }

        let Some(numeric_id) = raw.get("id").and_then(Value::as_u64) else {
            return Ok(None);
        };
        let Some(pending) = self.pending.remove(&numeric_id) else {
            return Ok(None);
        };
        self.by_request.remove(&pending.request_id);
        if now >= pending.deadline {
            return Ok(Some(error_response(
                pending.request_id,
                &pending.method,
                "Muse MSP request timed out.",
                "ETIMEDOUT",
            )));
        }

        if self.initialize_id == Some(numeric_id) {
            self.initialize_id = None;
            if let Some(result) = raw.get("result") {
                let version = result
                    .get("schema")
                    .and_then(|schema| schema.get("version"))
                    .and_then(Value::as_u64)
                    .unwrap_or_default();
                if version != 1 {
                    return Ok(Some(error_response(
                        pending.request_id,
                        "initialize",
                        &format!("Unsupported Muse MSP schema version: {version}"),
                        "EPROTO",
                    )));
                }
                self.initialized = true;
            }
        }

        let mut response = raw.as_object().cloned().unwrap_or_default();
        response.insert("id".to_owned(), Value::String(pending.request_id));
        Ok(Some(Value::Object(response)))
    }

    /// Expire pending requests. Returned values are raw JSON-RPC error
    /// responses; the event loop sends them with `response` classification.
    pub fn timeouts(&mut self, now: Instant) -> Vec<Value> {
        let expired = self
            .pending
            .iter()
            .filter(|(_, pending)| pending.deadline <= now)
            .map(|(id, _)| *id)
            .collect::<Vec<_>>();
        expired
            .into_iter()
            .filter_map(|id| {
                let pending = self.pending.remove(&id)?;
                self.by_request.remove(&pending.request_id);
                if self.initialize_id == Some(id) {
                    self.initialize_id = None;
                }
                Some(error_response(
                    pending.request_id,
                    &pending.method,
                    "Muse MSP request timed out.",
                    "ETIMEDOUT",
                ))
            })
            .collect()
    }

    fn request(&mut self, command: &Map<String, Value>, now: Instant) -> Result<Value, String> {
        let request_id = string_field(command, "requestId")?.to_owned();
        if request_id.is_empty() || request_id.len() > MAX_REQUEST_ID_BYTES {
            return Err("Muse MSP request id is empty or exceeds 128 bytes".to_owned());
        }
        if self.by_request.contains_key(&request_id) {
            return Err("Muse MSP request id is already pending".to_owned());
        }
        let method = string_field(command, "method")?.to_owned();
        if method.trim().is_empty() || method.len() > MAX_METHOD_BYTES {
            return Err("Muse MSP method must be non-empty and at most 256 bytes".to_owned());
        }
        if self.pending.len() >= MAX_PENDING_REQUESTS {
            return Err("too many outstanding Muse MSP requests".to_owned());
        }
        if method == "initialize" {
            if self.initialized || self.initialize_id.is_some() || !self.pending.is_empty() {
                return Err("Muse MSP initialize is out of sequence".to_owned());
            }
        } else if !self.initialized_notified {
            return Err("Muse MSP request sent before initialized notification".to_owned());
        }
        let timeout_ms = match command.get("timeoutMs") {
            Some(value) => value
                .as_u64()
                .ok_or_else(|| "Muse MSP timeoutMs must be a positive integer".to_owned())?,
            None => 30_000,
        };
        let timeout = Duration::from_millis(timeout_ms);
        if timeout.is_zero() || timeout > MAX_TIMEOUT {
            return Err("Muse MSP timeout must be between 1ms and 24h".to_owned());
        }
        let id = self.allocate_id()?;
        self.pending.insert(
            id,
            Pending {
                request_id: request_id.clone(),
                method: method.clone(),
                deadline: now + timeout,
            },
        );
        self.by_request.insert(request_id, id);
        if method == "initialize" {
            self.initialize_id = Some(id);
        }
        let mut frame = json!({"jsonrpc":"2.0","id":id,"method":method});
        if let Some(params) = command.get("params") {
            frame["params"] = params.clone();
        }
        Ok(frame)
    }

    fn notification(&mut self, command: &Map<String, Value>) -> Result<Value, String> {
        let method = string_field(command, "method")?;
        if method.trim().is_empty() || method.len() > MAX_METHOD_BYTES {
            return Err("Muse MSP method must be non-empty and at most 256 bytes".to_owned());
        }
        if method == "initialized" {
            if !self.initialized || self.initialize_id.is_some() || self.initialized_notified {
                return Err("Muse MSP initialized notification is out of sequence".to_owned());
            }
            self.initialized_notified = true;
        } else if !self.initialized_notified {
            return Err("Muse MSP notification sent before initialized notification".to_owned());
        }
        let mut frame = json!({"jsonrpc":"2.0","method":method});
        if let Some(params) = command.get("params") {
            frame["params"] = params.clone();
        }
        Ok(frame)
    }

    fn respond(&mut self, command: &Map<String, Value>) -> Result<Value, String> {
        let id = command
            .get("id")
            .filter(|id| id.is_number() || id.is_string())
            .ok_or_else(|| "Muse server response id must be a string or number".to_owned())?;
        let key = id_key(id)?;
        if !self.server_requests.contains(&key) {
            return Err("Muse server request was already answered or is unknown".to_owned());
        }
        let has_result = command.get("result").is_some();
        let has_error = command.get("error").is_some();
        if has_result == has_error {
            return Err("Muse server response requires exactly one of result or error".to_owned());
        }
        self.server_requests.remove(&key);
        let mut frame = json!({"jsonrpc":"2.0","id":id});
        frame[if has_result { "result" } else { "error" }] = command
            .get(if has_result { "result" } else { "error" })
            .cloned()
            .unwrap_or(Value::Null);
        Ok(frame)
    }

    fn allocate_id(&mut self) -> Result<u64, String> {
        self.next_id = self
            .next_id
            .checked_add(1)
            .ok_or_else(|| "Muse MSP request id space exhausted".to_owned())?;
        Ok(self.next_id)
    }
}

fn string_field<'a>(object: &'a Map<String, Value>, name: &str) -> Result<&'a str, String> {
    object
        .get(name)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("Muse RPC command is missing string field {name}"))
}

fn id_key(id: &Value) -> Result<String, String> {
    match id {
        Value::String(value) if value.len() <= MAX_REQUEST_ID_BYTES => Ok(format!("s:{value}")),
        Value::Number(value) if value.to_string().len() <= MAX_REQUEST_ID_BYTES => {
            Ok(format!("n:{value}"))
        }
        Value::String(_) | Value::Number(_) => {
            Err("Muse server request id exceeds 128 bytes".to_owned())
        }
        _ => Err("Muse server request id must be a string or number".to_owned()),
    }
}

fn error_response(request_id: String, method: &str, message: &str, code: &str) -> Value {
    json!({
        "jsonrpc":"2.0",
        "id":request_id,
        "error":{"code":-32000,"message":message,"data":{"kind":code,"method":method}}
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn command(msp: &str, rest: Value) -> Value {
        let mut value = rest.as_object().cloned().unwrap_or_default();
        value.insert("msp".to_owned(), json!(msp));
        Value::Object(value)
    }

    fn required_frame(frame: Option<Value>, operation: &str) -> Result<Value, String> {
        frame.ok_or_else(|| format!("{operation} did not produce a provider frame"))
    }

    fn required_translation(frame: Option<Value>, operation: &str) -> Result<Value, String> {
        frame.ok_or_else(|| format!("{operation} did not produce a host message"))
    }

    #[test]
    fn correlates_out_of_order_responses_to_opaque_ids() -> Result<(), String> {
        let now = Instant::now();
        let mut registry = MuseRpcRegistry::default();
        let init = required_frame(
            registry.outbound(
                &command(
                    "request",
                    json!({"requestId":"init","method":"initialize","params":{}}),
                ),
                now,
            )?,
            "initialize",
        )?;
        assert_eq!(init["id"], 1);
        let init_result = required_translation(
            registry.translate(
                "response",
                json!({"jsonrpc":"2.0","id":1,"result":{"schema":{"version":1},"extra":true}}),
                now,
            )?,
            "initialize response",
        )?;
        assert_eq!(init_result["id"], "init");
        required_frame(
            registry.outbound(
                &command("notification", json!({"method":"initialized"})),
                now,
            )?,
            "initialized notification",
        )?;
        let a = required_frame(
            registry.outbound(
                &command("request", json!({"requestId":"a","method":"a","params":{}})),
                now,
            )?,
            "first request",
        )?;
        let b = required_frame(
            registry.outbound(
                &command("request", json!({"requestId":"b","method":"b","params":{}})),
                now,
            )?,
            "second request",
        )?;
        let response_b = registry.translate(
            "response",
            json!({"id":b["id"],"result":{"v":2}}),
            now,
        )?;
        assert_eq!(
            required_translation(response_b, "second response")?["id"],
            "b"
        );
        let response_a = registry.translate(
            "response",
            json!({"id":a["id"],"result":{"v":1}}),
            now,
        )?;
        assert_eq!(
            required_translation(response_a, "first response")?["id"],
            "a"
        );
        Ok(())
    }

    #[test]
    fn expires_and_cancels_without_leaking_late_responses() -> Result<(), String> {
        let now = Instant::now();
        let mut registry = MuseRpcRegistry {
            initialized: true,
            initialized_notified: true,
            ..MuseRpcRegistry::default()
        };
        required_frame(
            registry.outbound(
                &command(
                    "request",
                    json!({"requestId":"slow","method":"slow","timeoutMs":1}),
                ),
                now,
            )?,
            "timed request",
        )?;
        assert_eq!(registry.timeouts(now + Duration::from_millis(2)).len(), 1);
        assert!(
            registry
                .translate(
                    "response",
                    json!({"id":1,"result":{}}),
                    now + Duration::from_millis(3)
                )?
                .is_none()
        );
        required_frame(
            registry.outbound(
                &command("request", json!({"requestId":"cancel","method":"cancel"})),
                now,
            )?,
            "cancelled request",
        )?;
        assert!(
            registry.outbound(&command("cancel", json!({"requestId":"cancel"})), now)?
                .is_none()
        );
        Ok(())
    }

    #[test]
    fn server_requests_preserve_numeric_and_string_ids_and_answer_once() -> Result<(), String> {
        let mut registry = MuseRpcRegistry::default();
        let inbound = json!({"jsonrpc":"2.0","id":"approval-7","method":"approval/request","params":{"x":1,"unknown":true}});
        let translated = required_translation(
            registry.translate("request", inbound.clone(), Instant::now())?,
            "server request",
        )?;
        assert_eq!(translated, inbound);
        let answer = required_frame(
            registry.outbound(
                &command(
                    "respond",
                    json!({"id":"approval-7","result":{"approved":true}}),
                ),
                Instant::now(),
            )?,
            "server request response",
        )?;
        assert_eq!(answer["id"], "approval-7");
        assert!(
            registry
                .outbound(
                    &command("respond", json!({"id":"approval-7","result":{}})),
                    Instant::now()
                )
                .is_err()
        );
        Ok(())
    }

    #[test]
    fn rejects_bad_handshake_order_and_schema() -> Result<(), String> {
        let now = Instant::now();
        let mut registry = MuseRpcRegistry::default();
        assert!(
            registry
                .outbound(
                    &command("notification", json!({"method":"initialized"})),
                    now
                )
                .is_err()
        );
        required_frame(
            registry.outbound(
                &command("request", json!({"requestId":"init","method":"initialize"})),
                now,
            )?,
            "initialize request",
        )?;
        let result = required_translation(
            registry.translate(
                "response",
                json!({"id":1,"result":{"schema":{"version":2}}}),
                now,
            )?,
            "unsupported schema response",
        )?;
        assert_eq!(result["error"]["data"]["kind"], "EPROTO");
        assert!(
            registry
                .outbound(
                    &command("notification", json!({"method":"initialized"})),
                    now
                )
                .is_err()
        );
        Ok(())
    }
}
