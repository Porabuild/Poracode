//! Native state for authenticated remote WebSocket sessions.
//!
//! The public socket and frame parser stay with the managed listener. This
//! module owns session-scoped interests and validates client commands before
//! the handler performs application work. Connection ids are capabilities
//! bound to the socket lease acquired during upgrade.
use std::collections::{HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use uuid::Uuid;

#[derive(Default)]
pub(super) struct Sessions {
    sessions: HashMap<Uuid, Session>,
    heartbeat_generation: u64,
    heartbeat_sweep_id: u64,
}

struct Session {
    lease: Uuid,
    principal: String,
    scopes: HashSet<String>,
    expires_at_ms: u64,
    live: bool,
    responsive: bool,
    item_interests: Option<Vec<String>>,
    git_interests: Vec<Value>,
    terminal_watches: HashSet<String>,
    vision_watches: HashSet<String>,
    browser_watching: bool,
}

impl Sessions {
    pub(super) fn release(&mut self, lease: Uuid) {
        self.sessions.retain(|_, session| session.lease != lease);
    }

    pub(super) fn dispatch(&mut self, op: &str, params: &Value) -> Result<Value, String> {
        match op {
            "host.listener.ws.open" => self.open(params),
            "host.listener.ws.message" => self.message(params),
            "host.listener.ws.heartbeat" => self.heartbeat(params),
            "host.listener.ws.close" => self.close(params),
            _ => Err("Unknown listener WebSocket operation".into()),
        }
    }

    fn open(&mut self, params: &Value) -> Result<Value, String> {
        let id = uuid(params, "connectionId")?;
        let lease = uuid(params, "leaseId")?;
        let principal = bounded_string(params, "principalId", 256)?;
        if self.sessions.contains_key(&id) {
            return Err("WebSocket connection already registered".into());
        }
        if self.sessions.values().any(|s| s.lease == lease) {
            return Err("WebSocket lease already registered".into());
        }
        let expires_at_ms = params["expiresAtMs"]
            .as_u64()
            .filter(|expires| *expires > now_ms())
            .ok_or("Invalid WebSocket session expiry")?;
        let scope_values = params["scopes"]
            .as_array()
            .ok_or("Missing session scopes")?;
        if scope_values.len() > 32 {
            return Err("Too many WebSocket session scopes".into());
        }
        let mut scopes = HashSet::with_capacity(scope_values.len());
        for value in scope_values {
            let scope = value.as_str().ok_or("Invalid WebSocket scope")?;
            if scope.is_empty() || scope.len() > 64 || !scopes.insert(scope.to_owned()) {
                return Err("Invalid WebSocket scope".into());
            }
        }
        if !scopes.contains("session:read") {
            return Err("WebSocket session requires session:read".into());
        }
        let session = Session {
            lease,
            principal,
            scopes,
            expires_at_ms,
            live: true,
            responsive: true,
            item_interests: None,
            git_interests: Vec::new(),
            terminal_watches: HashSet::new(),
            vision_watches: HashSet::new(),
            browser_watching: false,
        };
        self.sessions.insert(id, session);
        Ok(json!({"accepted":true,"expiresAtMs":expires_at_ms}))
    }

    fn message(&mut self, params: &Value) -> Result<Value, String> {
        let id = uuid(params, "connectionId")?;
        let session = self
            .sessions
            .get_mut(&id)
            .ok_or("Unknown WebSocket connection")?;
        if let Some(expires_at_ms) = params["expiresAtMs"].as_u64() {
            session.expires_at_ms = expires_at_ms;
        }
        if !session.live || session.expires_at_ms <= now_ms() {
            session.live = false;
            return Ok(json!({"accepted":false,"reason":"expired"}));
        }
        let text = params["text"].as_str().ok_or("Missing WebSocket message")?;
        if text.len() > 16 * 1024 * 1024 {
            return Ok(json!({"accepted":false,"reason":"message_too_large"}));
        }
        let message: Value = match serde_json::from_str::<Value>(text) {
            Ok(value) if value.is_object() => value,
            _ => return Ok(json!({"accepted":false,"reason":"invalid_message"})),
        };
        let Some(kind) = message["type"].as_str() else {
            return Ok(json!({"accepted":false,"reason":"invalid_message"}));
        };
        if !valid_message(kind, &message) {
            return Ok(json!({"accepted":false,"reason":"invalid_message"}));
        }
        match kind {
            "thread-item-interests" => {
                if !session.has_scope("session:read") {
                    return Ok(denied());
                }
                session.item_interests = message["threadIds"].as_array().map(|values| {
                    values
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                });
            }
            "git-state-interests" => {
                if !session.has_scope("session:read") {
                    return Ok(denied());
                }
                session.git_interests =
                    message["interests"].as_array().cloned().unwrap_or_default();
            }
            "terminal-watch" => {
                if !session.has_scope("terminal:read") {
                    return Ok(denied());
                }
                if session.terminal_watches.len() < 256
                    || session
                        .terminal_watches
                        .contains(message["id"].as_str().unwrap_or_default())
                {
                    session
                        .terminal_watches
                        .insert(message["id"].as_str().unwrap_or_default().to_owned());
                }
            }
            "terminal-unwatch" => {
                session
                    .terminal_watches
                    .remove(message["id"].as_str().unwrap_or_default());
            }
            "agent-vision-watch" => {
                if !session.has_scope("session:read") {
                    return Ok(denied());
                }
                let watch_id = message["watchId"].as_str().unwrap_or_default();
                if session.vision_watches.len() < 32 || session.vision_watches.contains(watch_id) {
                    session.vision_watches.insert(watch_id.to_owned());
                }
            }
            "agent-vision-unwatch" => {
                session
                    .vision_watches
                    .remove(message["watchId"].as_str().unwrap_or_default());
            }
            "browser-watch" => {
                if !session.has_scope("session:read") {
                    return Ok(denied());
                }
                session.browser_watching = true;
            }
            "browser-unwatch" => {
                session.browser_watching = false;
            }
            "terminal-input" if !session.has_scope("terminal:operate") => return Ok(denied()),
            "browser-input" if !session.has_scope("session:operate") => return Ok(denied()),
            "cross-host-read-result" if !session.has_scope("session:operate") => {
                return Ok(denied());
            }
            _ => {}
        }
        Ok(json!({"accepted":true,"message":message,"state":session.summary()}))
    }

    fn heartbeat(&mut self, params: &Value) -> Result<Value, String> {
        match params["action"].as_str() {
            Some("pong") => {
                let id = uuid(params, "connectionId")?;
                let session = self
                    .sessions
                    .get_mut(&id)
                    .ok_or("Unknown WebSocket connection")?;
                session.live = session.expires_at_ms > now_ms();
                session.responsive = session.live;
                Ok(json!({"live":session.live}))
            }
            Some("sweep") => {
                let generation = params["generation"]
                    .as_u64()
                    .filter(|generation| *generation > 0)
                    .ok_or("Invalid WebSocket heartbeat generation")?;
                let sweep_id = params["sweepId"]
                    .as_u64()
                    .filter(|sweep_id| *sweep_id > 0)
                    .ok_or("Invalid WebSocket heartbeat sweep ID")?;
                let connections = params["connections"]
                    .as_array()
                    .ok_or("Missing WebSocket connections")?;
                if connections.len() > 4096 {
                    return Err("Too many WebSocket heartbeat entries".into());
                }
                let now = now_ms();
                if generation < self.heartbeat_generation
                    || (generation == self.heartbeat_generation
                        && sweep_id <= self.heartbeat_sweep_id)
                {
                    return Ok(json!({"stale":true,"ping":[],"terminate":[]}));
                }
                if generation > self.heartbeat_generation {
                    self.heartbeat_generation = generation;
                    self.heartbeat_sweep_id = 0;
                    for session in self.sessions.values_mut() {
                        session.live = session.expires_at_ms > now;
                        session.responsive = session.live;
                    }
                }
                self.heartbeat_sweep_id = sweep_id;
                let mut ping = Vec::new();
                let mut terminate = Vec::new();
                let mut seen = HashSet::with_capacity(connections.len());
                for entry in connections {
                    let Some(id) = entry["connectionId"]
                        .as_str()
                        .and_then(|id| Uuid::parse_str(id).ok())
                    else {
                        continue;
                    };
                    if !seen.insert(id) {
                        continue;
                    }
                    let Some(session) = self.sessions.get_mut(&id) else {
                        terminate.push(id.to_string());
                        continue;
                    };
                    if let Some(expiry) = entry["expiresAtMs"].as_u64() {
                        session.expires_at_ms = expiry;
                    }
                    if !session.live || session.expires_at_ms <= now || !session.responsive {
                        session.live = false;
                        terminate.push(id.to_string());
                    } else {
                        session.responsive = false;
                        ping.push(id.to_string());
                    }
                }
                Ok(json!({"ping":ping,"terminate":terminate}))
            }
            _ => Err("Invalid WebSocket heartbeat action".into()),
        }
    }

    fn close(&mut self, params: &Value) -> Result<Value, String> {
        let id = uuid(params, "connectionId")?;
        if let Some(expected_lease) = params["leaseId"].as_str() {
            let expected_lease =
                Uuid::parse_str(expected_lease).map_err(|_| "Invalid WebSocket lease")?;
            if self
                .sessions
                .get(&id)
                .is_some_and(|s| s.lease != expected_lease)
            {
                return Err("WebSocket lease does not own connection".into());
            }
        }
        self.sessions.remove(&id);
        Ok(json!({"ok":true}))
    }
}

impl Session {
    fn has_scope(&self, scope: &str) -> bool {
        self.scopes.contains(scope)
    }
    fn summary(&self) -> Value {
        json!({
            "principalId":self.principal,
            "expiresAtMs":self.expires_at_ms,
            "itemInterests":self.item_interests,
            "gitInterests":self.git_interests,
            "terminalWatches":self.terminal_watches,
            "visionWatches":self.vision_watches,
            "browserWatching":self.browser_watching,
        })
    }
}

const MAX_TERMINAL_WS_INPUT_CHARS: usize = 65_536;

fn valid_message(kind: &str, message: &Value) -> bool {
    let string = |name: &str, max: usize| {
        message[name]
            .as_str()
            .is_some_and(|v| !v.is_empty() && v.encode_utf16().count() <= max)
    };
    match kind {
        "ping" => {
            (message.get("id").is_none() || string("id", usize::MAX))
                && (message.get("sentAt").is_none() || message["sentAt"].is_number())
        }
        "thread-item-interests" => message["threadIds"].as_array().is_some_and(|v| {
            v.len() <= 200
                && v.iter()
                    .all(|id| id.as_str().is_some_and(|s| !s.is_empty()))
        }),
        "git-state-interests" => message["interests"]
            .as_array()
            .is_some_and(|v| v.len() <= 500 && v.iter().all(valid_git_interest)),
        "terminal-watch" => {
            string("id", usize::MAX) && message.get("cursorSync").is_none_or(valid_cursor_sync)
        }
        "terminal-unwatch" => string("id", usize::MAX),
        "terminal-input" => string("id", usize::MAX) && string("data", MAX_TERMINAL_WS_INPUT_CHARS),
        "terminal-watch-baseline-ack" => {
            string("id", usize::MAX) && valid_cursor_ack(&message["cursorSync"])
        }
        "agent-vision-watch" => {
            message["version"].as_u64() == Some(1)
                && string("threadId", 256)
                && string("watchId", 128)
        }
        "agent-vision-unwatch" => string("watchId", 128),
        "browser-watch" | "browser-unwatch" => true,
        "browser-input" => valid_browser_input(&message["input"]),
        "cross-host-read-result" => valid_cross_host_result(message),
        _ => false,
    }
}

fn valid_git_interest(value: &Value) -> bool {
    let required = |key: &str| value[key].as_str().is_some_and(|s| !s.is_empty());
    let optional = |key: &str| {
        value
            .get(key)
            .is_none_or(|v| v.as_str().is_some_and(|s| !s.is_empty()))
    };
    match value["kind"].as_str() {
        Some("target") => {
            required("projectId")
                && optional("worktreePath")
                && optional("branch")
                && value.get("includePrDetails").is_none_or(Value::is_boolean)
        }
        Some("pull-request") => {
            required("projectId")
                && value["prNumber"].as_u64().is_some_and(|n| n > 0)
                && optional("branch")
                && value
                    .get("includeReviewBundle")
                    .is_none_or(Value::is_boolean)
        }
        Some("project-pull-requests") => required("projectId"),
        _ => false,
    }
}

fn valid_cursor(value: &Value) -> bool {
    value
        .as_u64()
        .is_some_and(|cursor| cursor <= 9_007_199_254_740_991)
}

fn valid_cursor_sync(value: &Value) -> bool {
    let nonempty = |key: &str| value[key].as_str().is_some_and(|s| !s.is_empty());
    let positive = |key: &str| {
        value
            .get(key)
            .is_none_or(|v| v.as_u64().is_some_and(|n| n > 0))
    };
    value["version"].as_u64().is_some_and(|v| v > 0)
        && nonempty("watchId")
        && positive("maxChunkBytes")
        && positive("maxWindowBytes")
        && value.get("resume").is_none_or(|resume| {
            resume["generation"].as_str().is_some_and(|s| !s.is_empty())
                && valid_cursor(&resume["cursor"])
        })
}

fn valid_cursor_ack(value: &Value) -> bool {
    value["version"].as_u64() == Some(2)
        && value["watchId"].as_str().is_some_and(|s| !s.is_empty())
        && valid_cursor(&value["throughCursor"])
}

fn valid_cross_host_result(message: &Value) -> bool {
    let uuid = |key: &str| {
        message[key]
            .as_str()
            .is_some_and(|value| Uuid::parse_str(value).is_ok_and(|id| id.get_version_num() == 4))
    };
    let portable = |key: &str, max: usize| {
        message[key].as_str().is_some_and(|s| {
            !s.is_empty() && s.encode_utf16().count() <= max && !s.chars().any(char::is_control)
        })
    };
    let reference = message["reference"].as_str().is_some_and(|value| {
        let Some(encoded) = value
            .strip_prefix("xhost-thread-read:v1.")
            .or_else(|| value.strip_prefix("xhost-thread-read:v2."))
        else {
            return false;
        };
        value.len() <= 2048
            && !encoded.is_empty()
            && encoded
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    });
    let outcome = match message["outcome"]["status"].as_str() {
        Some("ok") => {
            exact_object_fields(&message["outcome"], &["status", "page"])
                && valid_relay_page(&message["outcome"]["page"])
        }
        Some("error") => {
            exact_object_fields(&message["outcome"], &["status", "code"])
                && matches!(
                    message["outcome"]["code"].as_str(),
                    Some(
                        "unavailable"
                            | "cancelled"
                            | "timeout"
                            | "401"
                            | "403"
                            | "404"
                            | "409"
                            | "500"
                    )
                )
        }
        _ => false,
    };
    let exact_fields = exact_object_fields(
        message,
        &[
            "type",
            "requestId",
            "targetThreadId",
            "reference",
            "sourceHostId",
            "sourceThreadId",
            "grantId",
            "outcome",
        ],
    );
    exact_fields
        && uuid("requestId")
        && uuid("grantId")
        && portable("targetThreadId", 512)
        && portable("sourceHostId", 256)
        && portable("sourceThreadId", 512)
        && reference
        && outcome
}

fn exact_object_fields(value: &Value, expected: &[&str]) -> bool {
    value.as_object().is_some_and(|object| {
        object.len() == expected.len() && expected.iter().all(|key| object.contains_key(*key))
    })
}

fn valid_relay_page(page: &Value) -> bool {
    let exact_fields = |object: &Value, required: &[&str], optional: &[&str]| {
        object.as_object().is_some_and(|fields| {
            required.iter().all(|field| fields.contains_key(*field))
                && fields
                    .keys()
                    .all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
        })
    };
    if !exact_fields(
        page,
        &["threadId", "messageCount", "items"],
        &["nextCursor"],
    ) || !page["threadId"]
        .as_str()
        .is_some_and(|value| !value.is_empty())
        || page["messageCount"].as_u64().is_none()
        || page
            .get("nextCursor")
            .is_some_and(|value| !valid_cursor(value))
    {
        return false;
    }
    page["items"].as_array().is_some_and(|items| {
        items.len() <= 100
            && items.iter().all(|item| {
                exact_fields(
                    item,
                    &["itemId", "role", "type", "state"],
                    &["text", "truncated"],
                ) && item["itemId"]
                    .as_str()
                    .is_some_and(|value| !value.is_empty())
                    && matches!(item["role"].as_str(), Some("user" | "assistant"))
                    && item["type"].as_str().is_some_and(|value| !value.is_empty())
                    && matches!(
                        item["state"].as_str(),
                        Some("started" | "updated" | "completed")
                    )
                    && item.get("text").is_none_or(Value::is_string)
                    && item
                        .get("truncated")
                        .is_none_or(|value| value == &json!(true))
            })
    })
}

fn valid_browser_input(input: &Value) -> bool {
    let finite = |value: &Value| value.as_f64().is_some_and(f64::is_finite);
    match input["kind"].as_str() {
        Some("tap") => finite(&input["x"]) && finite(&input["y"]),
        Some("scroll") => ["x", "y", "deltaX", "deltaY"]
            .iter()
            .all(|key| finite(&input[*key])),
        Some("insert-text") => input["text"]
            .as_str()
            .is_some_and(|s| !s.is_empty() && s.encode_utf16().count() <= 1024),
        Some("key") => matches!(
            input["key"].as_str(),
            Some(
                "enter"
                    | "backspace"
                    | "tab"
                    | "escape"
                    | "arrow-up"
                    | "arrow-down"
                    | "arrow-left"
                    | "arrow-right"
            )
        ),
        _ => false,
    }
}

fn denied() -> Value {
    json!({"accepted":false,"reason":"scope_denied"})
}
fn uuid(params: &Value, key: &str) -> Result<Uuid, String> {
    params[key]
        .as_str()
        .ok_or_else(|| format!("Missing {key}"))?
        .parse()
        .map_err(|_| format!("Invalid {key}"))
}
fn bounded_string(params: &Value, key: &str, max: usize) -> Result<String, String> {
    let value = params[key]
        .as_str()
        .filter(|s| {
            !s.is_empty()
                && s.encode_utf16().count() <= max
                && s.trim() == *s
                && !s.chars().any(char::is_control)
        })
        .ok_or_else(|| format!("Invalid {key}"))?;
    Ok(value.to_owned())
}
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn opened() -> (Sessions, Uuid, Uuid) {
        let mut sessions = Sessions::default();
        let connection = Uuid::new_v4();
        let lease = Uuid::new_v4();
        sessions
            .dispatch(
                "host.listener.ws.open",
                &json!({
                    "connectionId":connection.to_string(),
                    "leaseId":lease.to_string(),
                    "principalId":"session-a",
                    "scopes":["session:read","terminal:read"],
                    "expiresAtMs":now_ms()+60_000,
                }),
            )
            .unwrap();
        (sessions, connection, lease)
    }

    #[test]
    fn records_bounded_connection_interests_and_releases_by_socket_lease() {
        let (mut sessions, connection, lease) = opened();
        let result = sessions
            .dispatch(
                "host.listener.ws.message",
                &json!({
                    "connectionId":connection.to_string(),
                    "text":"{\"type\":\"thread-item-interests\",\"threadIds\":[\"t1\"]}",
                }),
            )
            .unwrap();
        assert_eq!(result["accepted"], true);
        assert_eq!(result["state"]["itemInterests"], json!(["t1"]));
        sessions.release(lease);
        assert!(sessions.sessions.is_empty());
    }

    #[test]
    fn rejects_unauthorized_commands_and_malformed_payloads() {
        let (mut sessions, connection, _) = opened();
        let denied = sessions
            .dispatch(
                "host.listener.ws.message",
                &json!({
                    "connectionId":connection.to_string(),
                    "text":"{\"type\":\"browser-input\",\"input\":{\"kind\":\"tap\",\"x\":1,\"y\":2}}",
                }),
            )
            .unwrap();
        assert_eq!(denied["reason"], "scope_denied");
        let malformed = sessions
            .dispatch(
                "host.listener.ws.message",
                &json!({"connectionId":connection.to_string(),"text":"{bad"}),
            )
            .unwrap();
        assert_eq!(malformed["reason"], "invalid_message");
    }

    #[test]
    fn expiry_and_close_are_bound_to_the_registered_lease() {
        let (mut sessions, connection, lease) = opened();
        let wrong_lease = Uuid::new_v4();
        assert!(
            sessions
                .dispatch(
                    "host.listener.ws.close",
                    &json!({"connectionId":connection.to_string(),"leaseId":wrong_lease.to_string()}),
                )
                .is_err()
        );
        assert_eq!(sessions.sessions.len(), 1);
        sessions
            .dispatch(
                "host.listener.ws.close",
                &json!({"connectionId":connection.to_string(),"leaseId":lease.to_string()}),
            )
            .unwrap();
        assert!(sessions.sessions.is_empty());
    }

    #[test]
    fn validates_terminal_input_scope_and_length() {
        let (mut sessions, connection, _) = opened();
        let denied = sessions
            .dispatch(
                "host.listener.ws.message",
                &json!({
                    "connectionId": connection.to_string(),
                    "text": "{\"type\":\"terminal-input\",\"id\":\"t1\",\"data\":\"ls\\r\"}",
                }),
            )
            .unwrap();
        assert_eq!(denied["reason"], "scope_denied");

        let oper_conn = Uuid::new_v4();
        let oper_lease = Uuid::new_v4();
        sessions
            .dispatch(
                "host.listener.ws.open",
                &json!({
                    "connectionId": oper_conn.to_string(),
                    "leaseId": oper_lease.to_string(),
                    "principalId": "session-oper",
                    "scopes": ["session:read", "terminal:read", "terminal:operate"],
                    "expiresAtMs": now_ms() + 60_000,
                }),
            )
            .unwrap();
        let accepted = sessions
            .dispatch(
                "host.listener.ws.message",
                &json!({
                    "connectionId": oper_conn.to_string(),
                    "text": "{\"type\":\"terminal-input\",\"id\":\"t1\",\"data\":\"ls\\r\"}",
                }),
            )
            .unwrap();
        assert_eq!(accepted["accepted"], true);

        let too_large = "x".repeat(MAX_TERMINAL_WS_INPUT_CHARS + 1);
        let rejected = sessions
            .dispatch(
                "host.listener.ws.message",
                &json!({
                    "connectionId": oper_conn.to_string(),
                    "text": json!({"type": "terminal-input", "id": "t1", "data": too_large}).to_string(),
                }),
            )
            .unwrap();
        assert_eq!(rejected["reason"], "invalid_message");
    }
}
