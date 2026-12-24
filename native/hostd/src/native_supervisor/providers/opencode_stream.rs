//! A chat's event stream. It is live only, so after a drop it is opened again
//! and what the gap lost is read back from the server.

use std::sync::atomic::{AtomicBool, Ordering};

use poracode_supervisor::opencode_client::{OpenCodeClient, OpenCodeEventStream};

use super::*;
use crate::native_supervisor::detection::providers::opencode::OpenCodeApi;

const RECONNECT_DELAY: Duration = Duration::from_millis(250);
/// Messages of the thread whose delivery is remembered.
const MAX_MESSAGES: usize = 512;
/// Pages read back to find where the running turn started.
const MAX_PAGES: usize = 10;

#[derive(Default)]
struct Message {
    text: usize,
    reasoning: usize,
    /// How much of `text` and `reasoning` the part still being written brought.
    text_part: usize,
    reasoning_part: usize,
    settled_tools: HashSet<String>,
    ended: bool,
    /// Its text was read back, so live pieces of it that arrive late repeat it.
    repaired: bool,
}

/// What of the thread's own messages already reached the pane.
#[derive(Default)]
pub(super) struct Delivered {
    messages: HashMap<String, Message>,
    order: VecDeque<String>,
    /// An execution started and has not been reported over.
    running: bool,
}

impl Delivered {
    fn message(&mut self, id: &str) -> &mut Message {
        if !self.messages.contains_key(id) {
            if self.order.len() >= MAX_MESSAGES
                && let Some(oldest) = self.order.pop_front()
            {
                self.messages.remove(&oldest);
            }
            self.order.push_back(id.to_owned());
        }
        self.messages.entry(id.to_owned()).or_default()
    }

    /// Note an event on its way to the pane. `false` drops a live piece of a
    /// message that was already read back.
    fn observe(&mut self, session: &str, kind: &str, data: &Value, live: bool) -> bool {
        if data["sessionID"].as_str() != Some(session) {
            return true;
        }
        match kind {
            "session.execution.started" => self.running = true,
            "session.execution.succeeded"
            | "session.execution.failed"
            | "session.execution.interrupted"
            | "session.idle" => self.running = false,
            _ => {}
        }
        let Some(id) = data["assistantMessageID"].as_str() else {
            return true;
        };
        let message = self.message(id);
        match kind {
            "session.text.delta" | "session.reasoning.delta" => {
                if live && message.repaired {
                    return false;
                }
                let length = data["delta"].as_str().map_or(0, str::len);
                if kind == "session.text.delta" {
                    message.text += length;
                    message.text_part += length;
                } else {
                    message.reasoning += length;
                    message.reasoning_part += length;
                }
            }
            // The final text stands for the pieces, including any that were lost.
            "session.text.ended" | "session.reasoning.ended" => {
                if live && message.repaired {
                    return false;
                }
                let Some(length) = data["text"].as_str().map(str::len) else {
                    return true;
                };
                let Message {
                    text,
                    reasoning,
                    text_part,
                    reasoning_part,
                    ..
                } = message;
                let (total, part) = if kind == "session.text.ended" {
                    (text, text_part)
                } else {
                    (reasoning, reasoning_part)
                };
                *total = total.saturating_sub(*part) + length;
                *part = 0;
            }
            "session.tool.success" | "session.tool.failed" => {
                if let Some(tool) = data["id"].as_str() {
                    message.settled_tools.insert(tool.to_owned());
                }
            }
            "session.step.ended" | "session.step.failed" => message.ended = true,
            _ => {}
        }
        true
    }
}

/// The server's account of the thread after a gap.
#[derive(Default)]
pub(super) struct Snapshot {
    pub(super) active: bool,
    pub(super) outcome: Option<String>,
    /// Messages since the last user message, oldest first.
    pub(super) messages: Vec<Value>,
    pub(super) permissions: Vec<Value>,
    pub(super) forms: Vec<Value>,
}

/// The events that bring the pane up to date, and the messages they repeat.
/// `waiting` says that a turn was sent and has not been completed.
pub(super) fn recovery_events(
    session: &str,
    snapshot: &Snapshot,
    delivered: &Delivered,
    waiting: bool,
) -> (Vec<Value>, Vec<String>) {
    let mut events = Vec::new();
    let mut repaired = Vec::new();
    let mut push = |kind: &str, mut data: Value| {
        data["sessionID"] = json!(session);
        events.push(json!({"type": kind, "data": data}));
    };
    let answered = snapshot
        .messages
        .iter()
        .any(|message| message["type"] == "assistant");
    let in_turn = delivered.running || (waiting && (snapshot.active || answered));
    if in_turn && !delivered.running {
        push("session.execution.started", json!({}));
    }
    let unseen = Message::default();
    // Without a turn of its own, these messages are history the pane has.
    for message in snapshot.messages.iter().filter(|_| in_turn) {
        let Some(id) = message["id"].as_str() else {
            continue;
        };
        if message["type"] != "assistant" {
            continue;
        }
        let seen = delivered.messages.get(id).unwrap_or(&unseen);
        let completed = !message["time"]["completed"].is_null();
        let (mut text_seen, mut reasoning_seen) = (seen.text, seen.reasoning);
        for part in message["content"].as_array().into_iter().flatten() {
            let kind = part["type"].as_str().unwrap_or_default();
            if matches!(kind, "text" | "reasoning") {
                // Text still being written arrives with its next pieces.
                if !completed {
                    continue;
                }
                let text = part["text"].as_str().unwrap_or_default();
                let already = if kind == "text" {
                    &mut text_seen
                } else {
                    &mut reasoning_seen
                };
                let skip = (*already).min(text.len());
                *already -= skip;
                if let Some(missing) = text.get(skip..).filter(|missing| !missing.is_empty()) {
                    push(
                        &format!("session.{kind}.delta"),
                        json!({"assistantMessageID": id, "delta": missing}),
                    );
                }
            } else if kind == "tool" {
                let Some(tool) = part["id"].as_str() else {
                    continue;
                };
                if seen.settled_tools.contains(tool) {
                    continue;
                }
                let base = json!({"assistantMessageID": id, "id": tool});
                let with = |extra: &[(&str, &Value)]| {
                    let mut data = base.clone();
                    for (key, value) in extra {
                        if !value.is_null() {
                            data[*key] = (*value).clone();
                        }
                    }
                    data
                };
                let state = &part["state"];
                push(
                    "session.tool.input.started",
                    with(&[("name", &part["name"])]),
                );
                if state["status"] != "streaming" {
                    push("session.tool.called", with(&[("input", &state["input"])]));
                }
                match state["status"].as_str() {
                    Some("running") => push(
                        "session.tool.progress",
                        with(&[("metadata", &state["metadata"])]),
                    ),
                    Some("completed") => push(
                        "session.tool.success",
                        with(&[
                            ("content", &state["content"]),
                            ("metadata", &state["metadata"]),
                        ]),
                    ),
                    Some("error") => push(
                        "session.tool.failed",
                        with(&[
                            ("error", &state["error"]),
                            ("content", &state["content"]),
                            ("metadata", &state["metadata"]),
                        ]),
                    ),
                    _ => {}
                }
            }
        }
        if completed {
            repaired.push(id.to_owned());
            if !seen.ended && message["error"].is_null() {
                let mut data = json!({"assistantMessageID": id, "tokens": message["tokens"]});
                if !message["cost"].is_null() {
                    data["cost"] = message["cost"].clone();
                }
                push("session.step.ended", data);
            }
        }
    }
    for permission in &snapshot.permissions {
        events.push(json!({"type": "permission.asked", "data": permission}));
    }
    for form in &snapshot.forms {
        events.push(json!({"type": "form.created", "data": {"form": form}}));
    }
    if in_turn && !snapshot.active {
        let kind = match snapshot.outcome.as_deref() {
            Some("failed") => "session.execution.failed",
            Some("interrupted") => "session.execution.interrupted",
            _ => "session.execution.succeeded",
        };
        let error = snapshot
            .messages
            .iter()
            .rev()
            .map(|message| &message["error"])
            .find(|error| !error.is_null());
        let mut data = json!({"sessionID": session});
        if let Some(error) = error {
            data["error"] = error.clone();
        }
        events.push(json!({"type": kind, "data": data}));
    }
    (events, repaired)
}

fn list(api: &OpenCodeApi, path: &str) -> Result<Vec<Value>, String> {
    api.get(path)?["data"]
        .as_array()
        .cloned()
        .ok_or_else(|| "OpenCode sent an unreadable answer.".to_owned())
}

/// The messages since the last user message, oldest first.
fn running_turn(api: &OpenCodeApi, session: &str) -> Result<Vec<Value>, String> {
    let path = format!("/api/session/{session}/message");
    let mut query = vec![("order", "desc".to_owned()), ("limit", "50".to_owned())];
    let mut messages = Vec::new();
    'pages: for _ in 0..MAX_PAGES {
        let page = api.get_query(&path, &query)?;
        for message in page["data"].as_array().into_iter().flatten() {
            if message["type"] == "user" {
                break 'pages;
            }
            messages.push(message.clone());
        }
        let Some(cursor) = page["cursor"]["next"].as_str() else {
            break;
        };
        query = vec![("cursor", cursor.to_owned())];
    }
    messages.reverse();
    Ok(messages)
}

/// Read the thread's state. `children` are subagent sessions still running,
/// whose requests the thread shows as its own.
pub(super) fn read_snapshot(
    api: &OpenCodeApi,
    session: &str,
    children: &[String],
) -> Result<Snapshot, String> {
    let mut snapshot = Snapshot {
        messages: running_turn(api, session)?,
        ..Snapshot::default()
    };
    for id in std::iter::once(session).chain(children.iter().map(String::as_str)) {
        snapshot
            .permissions
            .extend(list(api, &format!("/api/session/{id}/permission"))?);
        snapshot
            .forms
            .extend(list(api, &format!("/api/session/{id}/form"))?);
    }
    snapshot.active = !api.get("/api/session/active")?["data"][session].is_null();
    snapshot.outcome = api.get(&format!("/api/session/{session}"))?["data"]["outcome"]
        .as_str()
        .map(str::to_owned);
    // A turn can end between the two reads: take its final content.
    if !snapshot.active {
        snapshot.messages = running_turn(api, session)?;
    }
    Ok(snapshot)
}

/// What the gap lost: the events to replay and the messages they repeat.
pub(super) type Repair = Box<dyn FnMut(&Delivered) -> (Vec<Value>, Vec<String>) + Send>;

/// The events of a chat, across reconnects.
pub(super) struct OpenCodeEventFeed {
    pub(super) client: OpenCodeClient,
    pub(super) stream: OpenCodeEventStream,
    pub(super) session: String,
    pub(super) delivered: Delivered,
    pub(super) queued: VecDeque<Value>,
    pub(super) repair: Repair,
    /// The chat is closing.
    pub(super) stopped: Arc<AtomicBool>,
    /// The server process ended, so there is nothing to reconnect to.
    pub(super) server_exited: Arc<AtomicBool>,
}

impl OpenCodeEventFeed {
    /// The next event and its SSE name. `None` when the chat or its server is
    /// gone.
    pub(super) fn next(&mut self) -> Option<(Option<String>, Value)> {
        loop {
            let (name, envelope, live) = if let Some(envelope) = self.queued.pop_front() {
                (None, envelope, false)
            } else {
                match self.stream.next_event() {
                    Ok(Some(sse)) => (
                        sse.event,
                        serde_json::from_str(&sse.data).unwrap_or_else(|_| json!({})),
                        true,
                    ),
                    _ if self.reconnect() => continue,
                    _ => return None,
                }
            };
            let kind = envelope["type"]
                .as_str()
                .or(name.as_deref())
                .unwrap_or_default();
            let data = envelope.get("data").unwrap_or(&envelope);
            if self.delivered.observe(&self.session, kind, data, live) {
                return Some((name, envelope));
            }
        }
    }

    fn gone(&self) -> bool {
        self.stopped.load(Ordering::Acquire) || self.server_exited.load(Ordering::Acquire)
    }

    fn reconnect(&mut self) -> bool {
        loop {
            if self.gone() {
                return false;
            }
            thread::sleep(RECONNECT_DELAY);
            if self.gone() {
                return false;
            }
            let Ok(stream) = self.client.subscribe_events() else {
                continue;
            };
            self.stream = stream;
            let (events, repaired) = (self.repair)(&self.delivered);
            for id in repaired {
                self.delivered.message(&id).repaired = true;
            }
            self.queued.extend(events);
            return true;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(events: &[Value]) -> Vec<&str> {
        events.iter().filter_map(|e| e["type"].as_str()).collect()
    }

    fn assistant(id: &str, completed: bool, content: Value) -> Value {
        let mut time = json!({"created": 1});
        if completed {
            time["completed"] = json!(2);
        }
        json!({"id": id, "type": "assistant", "time": time, "content": content,
            "tokens": {"input": 100, "output": 10, "reasoning": 0, "cache": {"read": 0, "write": 0}}})
    }

    #[test]
    fn a_gap_is_filled_with_only_what_was_lost() {
        let mut delivered = Delivered::default();
        delivered.observe(
            "s",
            "session.execution.started",
            &json!({"sessionID":"s"}),
            true,
        );
        let delta = json!({"sessionID":"s","assistantMessageID":"m","ordinal":0,"delta":"Hello "});
        assert!(delivered.observe("s", "session.text.delta", &delta, true));
        let snapshot = Snapshot {
            outcome: Some("succeeded".into()),
            messages: vec![assistant(
                "m",
                true,
                json!([
                    {"type":"text","text":"Hello complete world"},
                    {"type":"tool","id":"call","name":"read",
                     "state":{"status":"completed","input":{"filePath":"a"},
                        "content":[{"type":"text","text":"body"}]}},
                ]),
            )],
            ..Snapshot::default()
        };
        let (events, repaired) = recovery_events("s", &snapshot, &delivered, true);
        assert_eq!(
            kinds(&events),
            [
                "session.text.delta",
                "session.tool.input.started",
                "session.tool.called",
                "session.tool.success",
                "session.step.ended",
                "session.execution.succeeded",
            ]
        );
        assert_eq!(events[0]["data"]["delta"], "complete world");
        assert_eq!(repaired, ["m"]);

        // Once replayed, a second gap adds nothing, and late live pieces of the
        // message are dropped.
        for event in &events {
            delivered.observe(
                "s",
                event["type"].as_str().unwrap_or_default(),
                &event["data"],
                false,
            );
        }
        delivered.message("m").repaired = true;
        assert!(!delivered.observe("s", "session.text.delta", &delta, true));
        assert!(
            recovery_events("s", &snapshot, &delivered, false)
                .0
                .is_empty()
        );
    }

    #[test]
    fn a_final_text_is_counted_once_and_not_repeated_after_a_gap() {
        let mut delivered = Delivered::default();
        delivered.observe(
            "s",
            "session.execution.started",
            &json!({"sessionID":"s"}),
            true,
        );
        // A piece was lost, and the final text stood for it.
        let delta = json!({"sessionID":"s","assistantMessageID":"m","ordinal":0,"delta":"Hel"});
        delivered.observe("s", "session.text.delta", &delta, true);
        let ended = json!({"sessionID":"s","assistantMessageID":"m","ordinal":0,"text":"Hello"});
        assert!(delivered.observe("s", "session.text.ended", &ended, true));
        let snapshot = Snapshot {
            active: true,
            messages: vec![assistant(
                "m",
                true,
                json!([{"type":"text","text":"Hello"}]),
            )],
            ..Snapshot::default()
        };
        let (events, repaired) = recovery_events("s", &snapshot, &delivered, true);
        assert_eq!(kinds(&events), ["session.step.ended"]);
        assert_eq!(repaired, ["m"]);
        // A late final text of a message that was read back repeats it.
        delivered.message("m").repaired = true;
        assert!(!delivered.observe("s", "session.text.ended", &ended, true));
    }

    #[test]
    fn requests_and_an_unfinished_turn_are_restored() {
        let snapshot = Snapshot {
            active: true,
            messages: vec![assistant(
                "m",
                false,
                json!([{"type":"text","text":"half"}]),
            )],
            permissions: vec![json!({"id":"per_1","sessionID":"s","action":"bash"})],
            forms: vec![json!({"id":"frm_1","sessionID":"s"})],
            ..Snapshot::default()
        };
        let (events, repaired) = recovery_events("s", &snapshot, &Delivered::default(), true);
        assert_eq!(
            kinds(&events),
            [
                "session.execution.started",
                "permission.asked",
                "form.created"
            ]
        );
        assert!(repaired.is_empty());

        // An idle thread's earlier turn is history, not something missed.
        let idle = Snapshot {
            messages: vec![assistant("m", true, json!([{"type":"text","text":"old"}]))],
            ..Snapshot::default()
        };
        assert!(
            recovery_events("s", &idle, &Delivered::default(), false)
                .0
                .is_empty()
        );
    }
}
