//! What one run has seen of its thread: the unread CLI output, the turn that
//! decides completion and the requests waiting for an answer.

use std::collections::{HashMap, VecDeque};

use serde_json::{Map, Value, json};
use uuid::Uuid;

use super::*;

const PAGE_EVENTS: usize = 128;
const QUEUE_EVENTS: usize = 4_095;
const TEXT_DELTA_UNITS: usize = 4_096;
const SUMMARY_UNITS: usize = 2_000;
const MAX_PENDING_REQUESTS: usize = 16;

const PROVIDER_STOPPED: &str =
    "The provider stopped before confirmed turn completion. Inspect the retained session.";

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Outcome {
    Completed,
    Failed,
    Cancelled,
    Blocked,
}

impl Outcome {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::Blocked => "blocked",
        }
    }
}

pub(super) struct PendingRequest {
    /// The token the CLI answers with; it stays the same across reads.
    pub(super) token: String,
    pub(super) request_id: String,
    pub(super) public: Value,
    /// The supervisor's token, bound by the first read.
    pub(super) supervisor_token: Option<String>,
    pub(super) responding: bool,
}

struct Tool {
    item_type: String,
    payload: Map<String, Value>,
    output_bytes: usize,
    last_summary: Option<Value>,
}

#[derive(Default)]
pub(super) struct Stream {
    pub(super) interactive: bool,
    pub(super) tool_events: bool,
    /// Events count only once the launch of this run has been submitted.
    pub(super) observing: bool,
    idle: bool,
    revision: u64,
    checked_revision: Option<u64>,
    turn_id: Option<Value>,
    turn_state: Option<String>,
    reason: Option<(Outcome, Option<String>)>,
    queue: VecDeque<(Value, usize)>,
    bytes: usize,
    tools: HashMap<String, Tool>,
    pub(super) requests: Vec<PendingRequest>,
}

impl Stream {
    pub(super) fn reason(&self) -> Option<(Outcome, Option<String>)> {
        self.reason.clone()
    }

    pub(super) fn stopped(&self) -> bool {
        self.reason.is_some()
    }

    /// The first reason wins, except that a completion can still turn out wrong.
    pub(super) fn stop(&mut self, outcome: Outcome, error: Option<&str>) {
        if self
            .reason
            .as_ref()
            .is_none_or(|(current, _)| *current == Outcome::Completed)
        {
            self.reason = Some((outcome, error.map(str::to_owned)));
        }
    }

    fn open(&self) -> bool {
        self.observing && self.reason.is_none()
    }

    /// Apply one host event of the run's own thread.
    pub(super) fn observe(&mut self, event: &Value) {
        if !self.open() {
            return;
        }
        match event["type"].as_str() {
            Some("thread-runtime-events") => {
                for runtime in event["events"].as_array().into_iter().flatten() {
                    if !self.open() {
                        break;
                    }
                    self.runtime(runtime);
                }
            }
            Some("thread-exited") => self.stop(
                Outcome::Failed,
                Some("The provider exited before confirmed turn completion."),
            ),
            Some("thread-state") => match event["status"].as_str() {
                Some("error" | "inactive") => self.stop(Outcome::Failed, Some(PROVIDER_STOPPED)),
                status => {
                    self.idle = matches!(status, Some("idle" | "finished"));
                    self.revision += 1;
                }
            },
            _ => {}
        }
    }

    fn runtime(&mut self, event: &Value) {
        let item_id = || prefix(event["itemId"].as_str().unwrap_or("item"), 200);
        match event["type"].as_str() {
            Some("turn.started") => {
                self.idle = false;
                self.revision += 1;
                // Structured startup paints an optimistic turn before the
                // provider's own. Completion belongs to the latest one.
                let turn_id = event["turnId"].clone();
                if self.turn_id.as_ref() != Some(&turn_id) {
                    self.turn_state = None;
                }
                self.turn_id = Some(turn_id);
            }
            Some("turn.completed") if self.turn_id.as_ref() == Some(&event["turnId"]) => {
                self.turn_state = Some(event["state"].as_str().unwrap_or("failed").to_owned());
                self.revision += 1;
            }
            Some("content.delta") => {
                let delta = event["delta"].as_str().unwrap_or_default();
                let replace = event["replace"] == true;
                match event["stream"].as_str() {
                    Some("assistant_text") => self.text(&item_id(), delta, replace),
                    Some("command_output" | "file_change_output") if self.tool_events => {
                        if let Some(tool) = self.tools.get_mut(&item_id()) {
                            let earlier = if replace { 0 } else { tool.output_bytes };
                            tool.output_bytes = earlier + delta.len();
                        }
                    }
                    _ => {}
                }
            }
            Some("item.started") if self.tool_events => {
                let item_type = event["itemType"].as_str().unwrap_or_default();
                if is_tool_item(item_type) {
                    let tool = Tool {
                        item_type: item_type.to_owned(),
                        payload: event["payload"].as_object().cloned().unwrap_or_default(),
                        output_bytes: 0,
                        last_summary: None,
                    };
                    self.tools.insert(item_id(), tool);
                    self.tool_event("tool.started", &item_id());
                }
            }
            Some(kind @ ("item.updated" | "item.completed")) if self.tool_events => {
                let id = item_id();
                if let Some(tool) = self.tools.get_mut(&id) {
                    if let Some(payload) = event["payload"].as_object() {
                        tool.payload.extend(payload.clone());
                    }
                    if kind == "item.updated" {
                        self.tool_event("tool.updated", &id);
                    } else {
                        self.tool_event("tool.completed", &id);
                        self.tools.remove(&id);
                    }
                }
            }
            Some("request.opened") => self.request_opened(event),
            Some("request.resolved") => {
                let request_id = event["requestId"].as_str().unwrap_or_default();
                self.requests
                    .retain(|pending| pending.request_id != request_id);
                self.revision += 1;
            }
            Some("error") => self.stop(
                Outcome::Failed,
                Some("The provider reported an error. Inspect the retained session for details."),
            ),
            Some("background_tasks.changed") => self.revision += 1,
            _ => {}
        }
    }

    fn text(&mut self, item_id: &str, delta: &str, replace: bool) {
        let mut chunk = String::new();
        let mut units = 0;
        let mut first = true;
        for character in delta.chars() {
            if units + character.len_utf16() > TEXT_DELTA_UNITS {
                let full = std::mem::take(&mut chunk);
                if !self.enqueue(text_delta(item_id, &full, first && replace)) {
                    return;
                }
                first = false;
                units = 0;
            }
            units += character.len_utf16();
            chunk.push(character);
        }
        if !chunk.is_empty() || (replace && first) {
            self.enqueue(text_delta(item_id, &chunk, first && replace));
        }
    }

    fn request_opened(&mut self, event: &Value) {
        self.revision += 1;
        let request_type = event["requestType"].as_str().unwrap_or_default();
        let summary = event["payload"]["summary"].as_str().unwrap_or_default();
        self.enqueue(json!({
            "type": "request.required",
            "requestType": prefix(request_type, 200),
            "summary": prefix(summary, SUMMARY_UNITS),
        }));
        if !self.interactive {
            return self.stop(
                Outcome::Blocked,
                Some(
                    "The provider requires a permission or answer. This noninteractive run did not approve it; inspect the retained session in a client.",
                ),
            );
        }
        if request_type == "auth_refresh" {
            return self.stop(
                Outcome::Blocked,
                Some(
                    "Provider authentication requires the separate auth command. No task answer or credential was submitted.",
                ),
            );
        }
        let request_id = event["requestId"].as_str().unwrap_or_default().to_owned();
        self.requests
            .retain(|pending| pending.request_id != request_id);
        let token = Uuid::new_v4().to_string();
        match public_request(&token, request_type, &event["payload"]) {
            Some(public) if self.requests.len() < MAX_PENDING_REQUESTS => {
                self.requests.push(PendingRequest {
                    token,
                    request_id,
                    public,
                    supervisor_token: None,
                    responding: false,
                });
            }
            _ => self.stop(
                Outcome::Blocked,
                Some(
                    "The pending requests exceed interactive CLI review limits. Inspect the retained session in a client; no answer was submitted.",
                ),
            ),
        }
    }

    fn tool_event(&mut self, event_type: &str, item_id: &str) {
        let Some(tool) = self.tools.get_mut(item_id) else {
            return;
        };
        let summary = tool_summary(tool);
        if event_type == "tool.updated" && tool.last_summary.as_ref() == Some(&summary) {
            return;
        }
        tool.last_summary = Some(summary.clone());
        let mut event = summary;
        event["type"] = json!(event_type);
        event["itemId"] = json!(item_id);
        event["itemType"] = json!(tool.item_type);
        self.enqueue(event);
    }

    /// Queue one CLI event. A full queue ends the run rather than dropping
    /// output the caller has not read.
    fn enqueue(&mut self, event: Value) -> bool {
        let bytes = event.to_string().len();
        if self.bytes + bytes > HOST_RUN_BUFFER_BYTES - HOST_RUN_CHUNK_BYTES
            || self.queue.len() >= QUEUE_EVENTS
        {
            self.stop(
                Outcome::Failed,
                Some(
                    "CLI output exceeded the bounded unread buffer. The run was stopped; retained history was not discarded.",
                ),
            );
            return false;
        }
        self.bytes += bytes;
        self.queue.push_back((event, bytes));
        true
    }

    /// Queue the final event; the buffer keeps room for it.
    pub(super) fn finish(&mut self, event: Value) {
        let bytes = event.to_string().len();
        self.bytes += bytes;
        self.queue.push_back((event, bytes));
    }

    /// The next page of at most 128 events and one chunk of bytes.
    pub(super) fn take_page(&mut self) -> Vec<Value> {
        let mut page = Vec::new();
        let mut total = 0;
        while page.len() < PAGE_EVENTS
            && self
                .queue
                .front()
                .is_some_and(|(_, bytes)| total + bytes <= HOST_RUN_CHUNK_BYTES)
        {
            let Some((event, bytes)) = self.queue.pop_front() else {
                break;
            };
            total += bytes;
            self.bytes -= bytes;
            page.push(event);
        }
        page
    }

    /// Forget an answered request; the turn may now be settled.
    pub(super) fn answered(&mut self, token: &str) {
        self.requests.retain(|pending| pending.token != token);
        self.revision += 1;
    }

    pub(super) fn drained(&self) -> bool {
        self.queue.is_empty()
    }

    /// Returns the revision to confirm when the turn looks settled: it ended,
    /// the thread is idle and nothing waits for an answer.
    pub(super) fn settle_due(&mut self) -> Option<u64> {
        let due = self.open()
            && self.requests.is_empty()
            && self.turn_state.is_some()
            && self.idle
            && self.checked_revision != Some(self.revision);
        due.then(|| {
            self.checked_revision = Some(self.revision);
            self.revision
        })
    }

    /// Finish the turn once no background work is left, unless the thread moved
    /// on while that was being read.
    pub(super) fn settle(&mut self, revision: u64, background_idle: Result<bool, String>) {
        if revision != self.revision || !self.open() {
            return;
        }
        match background_idle {
            Ok(false) => {}
            Err(_) => self.stop(
                Outcome::Failed,
                Some("Background work could not be confirmed settled."),
            ),
            Ok(true) => match self.turn_state.clone().as_deref() {
                Some("completed") => self.stop(Outcome::Completed, None),
                state => {
                    let error =
                        format!("The provider turn ended as {}.", state.unwrap_or("unknown"));
                    self.stop(Outcome::Failed, Some(&error));
                }
            },
        }
    }
}

fn text_delta(item_id: &str, text: &str, replace: bool) -> Value {
    json!({ "type": "text.delta", "itemId": item_id, "text": text, "replace": replace })
}

/// At most `units` UTF-16 code units, the length the CLI schemas count.
pub(super) fn prefix(value: &str, units: usize) -> String {
    let mut used = 0;
    value
        .chars()
        .take_while(|character| {
            used += character.len_utf16();
            used <= units
        })
        .collect()
}

/// The request as the CLI schema accepts it, or `None` when it cannot be
/// reviewed in a terminal.
pub(super) fn public_request(token: &str, request_type: &str, payload: &Value) -> Option<Value> {
    const TYPES: [&str; 6] = [
        "command_execution_approval",
        "file_read_approval",
        "file_change_approval",
        "apply_patch_approval",
        "tool_call_approval",
        "tool_user_input",
    ];
    let fields = payload.as_object()?;
    let mut public = Map::new();
    if !TYPES.contains(&request_type) {
        return None;
    }
    for (key, value) in fields {
        let value = match key.as_str() {
            "summary" if value.is_string() => value.clone(),
            "details" => value.clone(),
            "multiSelect" if value.is_boolean() => value.clone(),
            "options" => Value::Array(
                value
                    .as_array()?
                    .iter()
                    .map(public_option)
                    .collect::<Option<_>>()?,
            ),
            _ => return None,
        };
        public.insert(key.clone(), value);
    }
    public.contains_key("summary").then_some(())?;
    let request = json!({ "requestToken": token, "requestType": request_type, "payload": public });
    (request.to_string().len() <= HOST_RUN_REQUEST_BYTES).then_some(request)
}

fn public_option(option: &Value) -> Option<Value> {
    let mut out = json!({
        "optionId": option["optionId"].as_str()?,
        "label": option["label"].as_str()?,
    });
    match &option["description"] {
        Value::Null => {}
        Value::String(description) => out["description"] = json!(description),
        _ => return None,
    }
    Some(out)
}

fn is_tool_item(item_type: &str) -> bool {
    matches!(
        item_type,
        "command_execution"
            | "file_change"
            | "tool_call"
            | "mcp_tool_call"
            | "dynamic_tool_call"
            | "web_search"
            | "image_view"
            | "plan"
    )
}

fn bounded_summary(value: &str, bytes: usize) -> String {
    let mut summary = redact_diagnostic_line(value);
    let mut end = bytes.min(summary.len());
    while !summary.is_char_boundary(end) {
        end -= 1;
    }
    summary.truncate(end);
    summary
}

/// A tool call without its arguments, paths or output.
fn tool_summary(tool: &Tool) -> Value {
    let payload = &tool.payload;
    let text = |key: &str| payload.get(key).and_then(Value::as_str);
    let count = |key: &str| {
        payload
            .get(key)
            .and_then(Value::as_array)
            .map_or(0, Vec::len)
    };
    let (tool_name, input) = match tool.item_type.as_str() {
        "command_execution" => ("bash", "command and working directory omitted".to_owned()),
        "file_change" => (
            if text("changeKind") == Some("create") {
                "write"
            } else {
                "edit"
            },
            format!(
                "{} change; path omitted",
                text("changeKind").unwrap_or("file")
            ),
        ),
        other => (
            text("name").unwrap_or(other),
            match other {
                "web_search" => "search query omitted".to_owned(),
                "image_view" => "image path omitted".to_owned(),
                "plan" => format!("plan content omitted ({} steps)", count("steps")),
                _ => format!(
                    "arguments omitted ({} fields)",
                    payload
                        .get("args")
                        .and_then(Value::as_object)
                        .map_or(0, Map::len)
                ),
            },
        ),
    };
    let number = |key: &str| payload.get(key).filter(|value| value.is_number());
    let details: Vec<String> = [
        text("status").map(|status| format!("status {status}")),
        number("exitCode").map(|code| format!("exit code {code}")),
        number("durationMs").map(|duration| format!("duration {duration} ms")),
        (tool.output_bytes > 0).then(|| format!("{} output bytes", tool.output_bytes)),
        match payload.get("result") {
            Some(Value::String(text)) => Some(format!("result text ({} bytes)", text.len())),
            Some(Value::Array(items)) => Some(format!("result list ({} items)", items.len())),
            Some(Value::Object(_)) => Some("structured result".to_owned()),
            _ => None,
        },
    ]
    .into_iter()
    .flatten()
    .collect();
    let mut summary = json!({
        "toolName": prefix(&bounded_summary(tool_name, HOST_RUN_TOOL_SUMMARY_BYTES), 128),
        "inputSummary": bounded_summary(&input, HOST_RUN_TOOL_SUMMARY_BYTES),
    });
    if !details.is_empty() {
        summary["outputSummary"] = json!(bounded_summary(
            &details.join("; "),
            HOST_RUN_TOOL_SUMMARY_BYTES
        ));
    }
    summary
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used)]

    use super::*;

    fn stream(interactive: bool) -> Stream {
        Stream {
            interactive,
            tool_events: true,
            observing: true,
            ..Stream::default()
        }
    }

    fn runtime(stream: &mut Stream, event: Value) {
        stream.observe(&json!({ "type": "thread-runtime-events", "events": [event] }));
    }

    fn status(stream: &mut Stream, status: &str) {
        stream.observe(&json!({ "type": "thread-state", "status": status }));
    }

    #[test]
    fn a_turn_completes_once_it_ended_and_the_thread_is_idle() {
        let mut run = stream(false);
        runtime(
            &mut run,
            json!({ "type": "turn.started", "turnId": "paint" }),
        );
        runtime(
            &mut run,
            json!({ "type": "turn.completed", "turnId": "paint", "state": "completed" }),
        );
        runtime(
            &mut run,
            json!({ "type": "turn.started", "turnId": "real" }),
        );
        status(&mut run, "idle");
        // The optimistic turn says nothing about the provider's one.
        assert_eq!(run.settle_due(), None);
        runtime(
            &mut run,
            json!({ "type": "turn.completed", "turnId": "real", "state": "completed" }),
        );
        let revision = run.settle_due().expect("due");
        run.settle(revision, Ok(false));
        assert_eq!(run.reason(), None);
        assert_eq!(run.settle_due(), None);
        runtime(&mut run, json!({ "type": "background_tasks.changed" }));
        let revision = run.settle_due().expect("due again");
        run.settle(revision, Ok(true));
        assert_eq!(run.reason(), Some((Outcome::Completed, None)));
    }

    #[test]
    fn text_is_split_without_breaking_characters_and_paged() {
        let mut run = stream(false);
        let delta = format!("{}{}", "a".repeat(4_095), "\u{1F600}b");
        runtime(
            &mut run,
            json!({ "type": "content.delta", "stream": "assistant_text", "itemId": "i",
                "delta": delta, "replace": true }),
        );
        let page = run.take_page();
        assert_eq!(page.len(), 2);
        assert_eq!(page[0]["text"].as_str().map(str::len), Some(4_095));
        assert_eq!(page[0]["replace"], true);
        assert_eq!(page[1]["text"], "\u{1F600}b");
        assert_eq!(page[1]["replace"], false);
        assert!(run.drained());
    }

    #[test]
    fn a_noninteractive_run_is_blocked_by_a_request_and_an_interactive_one_waits() {
        let opened = json!({ "type": "request.opened", "requestId": "r",
            "requestType": "command_execution_approval", "payload": { "summary": "Run it?" } });
        let mut run = stream(false);
        runtime(&mut run, opened.clone());
        assert_eq!(run.reason().map(|reason| reason.0), Some(Outcome::Blocked));

        let mut run = stream(true);
        runtime(&mut run, opened);
        assert_eq!(run.reason(), None);
        assert_eq!(run.requests.len(), 1);
        assert_eq!(run.requests[0].public["payload"]["summary"], "Run it?");
        runtime(
            &mut run,
            json!({ "type": "request.resolved", "requestId": "r" }),
        );
        assert!(run.requests.is_empty());
    }

    #[test]
    fn tool_events_leave_out_arguments_and_repeat_only_on_change() {
        let mut run = stream(false);
        runtime(
            &mut run,
            json!({ "type": "item.started", "itemId": "i", "itemType": "command_execution",
                "payload": { "command": "cat secret.txt" } }),
        );
        runtime(
            &mut run,
            json!({ "type": "item.updated", "itemId": "i", "payload": {} }),
        );
        runtime(
            &mut run,
            json!({ "type": "content.delta", "stream": "command_output", "itemId": "i", "delta": "abc" }),
        );
        runtime(
            &mut run,
            json!({ "type": "item.completed", "itemId": "i", "payload": { "exitCode": 0 } }),
        );
        let page = run.take_page();
        assert_eq!(
            page.iter()
                .map(|event| event["type"].clone())
                .collect::<Vec<_>>(),
            [json!("tool.started"), json!("tool.completed")]
        );
        assert_eq!(page[1]["outputSummary"], "exit code 0; 3 output bytes");
        assert!(!page[0].to_string().contains("secret"));
    }

    #[test]
    fn unread_output_beyond_the_buffer_fails_the_run() {
        let mut run = stream(false);
        for _ in 0..300 {
            runtime(
                &mut run,
                json!({ "type": "content.delta", "stream": "assistant_text", "itemId": "i",
                    "delta": "x".repeat(4_096) }),
            );
        }
        assert_eq!(run.reason().map(|reason| reason.0), Some(Outcome::Failed));
    }
}
