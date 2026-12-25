//! Pi `--mode rpc` JSONL client (performance-plan Phase 6.5).
//!
//! Pi speaks newline-delimited JSON over stdio: commands are written to its
//! stdin (`{"type":"prompt",...}`), and command responses plus asynchronous
//! events stream back on stdout. The live nonblocking registry owns request
//! correlation and deadlines; this module classifies responses and normalizes
//! event types (`message_update`, `tool_execution_start`,
//! `tool_execution_end`, `agent_end`). The blocking client remains available
//! for deterministic protocol consumers and tests.
//!
//! A command may carry an `id`; Pi answers it with
//! `{"type":"response","id":...,"success":bool,"data":...,"error":...}`.
//! Events that this client does not model still reach the callback as
//! [`PiEvent::Other`] so a newer Pi build cannot abort a turn.

use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::io::{self, BufReader, Read, Write};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde_json::{Value, json};

const MAX_PENDING_EVENTS: usize = 16_384;

/// Run the hostd-owned Pi process transport.
///
/// Session policy remains in the supervisor. This entry point gives the
/// provider's JSONL stream a Rust-owned child lifetime and private framed
/// control channel.
pub fn serve_pi_transport() -> io::Result<()> {
    crate::provider_transport::serve_provider_transport("pi")
}

/// Validate one Pi RPC JSONL message without changing or normalizing its data.
pub fn validate_transport_message(message: &Value) -> Result<(), String> {
    classify_transport_message(message).map(|_| ())
}

/// Classify an already parsed Pi JSONL envelope at the native boundary.
///
/// This is intentionally a small stable discriminator. The complete original
/// value remains attached to the transport frame, so unknown provider fields
/// and future event variants survive unchanged.
pub fn classify_transport_message(message: &Value) -> Result<&'static str, String> {
    if message.get("type").and_then(Value::as_str) == Some("response") {
        if message.get("success").and_then(Value::as_bool).is_none() {
            return Err("Pi response is missing a boolean success flag".to_owned());
        }
        // Pi can emit idless responses for unsolicited extension/runtime
        // activity. The client historically forwards those through its event
        // handlers; only the native registry correlates string-id replies.
        return Ok("response");
    }
    const EXTRA_EVENTS: &[&str] = &[
        "message_end",
        "tool_execution_update",
        "agent_start",
        "compaction_start",
        "compaction_end",
        "auto_retry_start",
        "auto_retry_end",
        "agent_settled",
        "extension_ui_request",
        "entry_appended",
    ];
    if let Some(name) = message["type"].as_str()
        && let Some(&kind) = EXTRA_EVENTS.iter().find(|&&candidate| candidate == name)
    {
        return Ok(kind);
    }
    match parse_event(message).map_err(|error| error.to_string())? {
        PiEvent::MessageUpdate(_) => Ok("message_update"),
        PiEvent::ToolExecutionStart(_) => Ok("tool_execution_start"),
        PiEvent::ToolExecutionEnd(_) => Ok("tool_execution_end"),
        PiEvent::AgentEnd(_) => Ok("agent_end"),
        PiEvent::Other { .. } => Ok("other"),
    }
}

/// One normalized `message_update` notification.
#[derive(Clone, Debug, PartialEq)]
pub struct PiMessageUpdate {
    /// The normalized `assistantMessageEvent` payload.
    pub assistant_message_event: PiAssistantMessageEvent,
    /// The raw event object, so callers can reach vendor fields.
    pub raw: Value,
}

/// The assistant message event carried by `message_update`.
#[derive(Clone, Debug, PartialEq)]
pub enum PiAssistantMessageEvent {
    /// A chunk of visible assistant text.
    TextDelta {
        /// Text appended to the message.
        delta: String,
    },
    /// A chunk of assistant reasoning.
    ThinkingDelta {
        /// Reasoning text appended to the message.
        delta: String,
    },
    /// The model request failed.
    Error {
        /// Human-readable provider error.
        message: String,
        /// The raw nested error object.
        raw: Value,
    },
    /// An assistant event type this client does not model yet.
    Other {
        /// Assistant event type.
        event_type: String,
        /// The raw assistant event object.
        raw: Value,
    },
}

/// One `tool_execution_start` notification.
#[derive(Clone, Debug, PartialEq)]
pub struct PiToolExecutionStart {
    /// Pi tool-call id used to correlate the end event.
    pub tool_call_id: String,
    /// Tool name, for example `bash` or `mcp__server__tool`.
    pub tool_name: String,
    /// Tool arguments, when reported.
    pub args: Option<Value>,
    /// The raw event object, so callers can reach vendor fields.
    pub raw: Value,
}

/// One `tool_execution_end` notification.
#[derive(Clone, Debug, PartialEq)]
pub struct PiToolExecutionEnd {
    /// Pi tool-call id.
    pub tool_call_id: String,
    /// Tool name.
    pub tool_name: String,
    /// Tool result, when reported.
    pub result: Option<Value>,
    /// Whether Pi marked the tool result as an error.
    pub is_error: bool,
    /// The raw event object, so callers can reach vendor fields.
    pub raw: Value,
}

/// The `agent_end` notification that settles a prompt.
#[derive(Clone, Debug, PartialEq)]
pub struct PiAgentEnd {
    /// Messages reported for the run, when present.
    pub messages: Option<Value>,
    /// Whether Pi will retry the agent run.
    pub will_retry: bool,
    /// The raw event object, so callers can reach vendor fields.
    pub raw: Value,
}

impl PiAgentEnd {
    /// Authentication failures may arrive only in the final assistant message,
    /// without a streaming error event.
    pub fn final_error(&self) -> Option<&str> {
        if self.will_retry {
            return None;
        }
        let last = self.messages.as_ref()?.as_array()?.last()?;
        if last["role"] != "assistant" || last["stopReason"] != "error" {
            return None;
        }
        Some(
            last["errorMessage"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("Pi model request failed"),
        )
    }
}

/// One parsed Pi RPC event.
#[derive(Clone, Debug, PartialEq)]
pub enum PiEvent {
    /// `message_update`.
    MessageUpdate(PiMessageUpdate),
    /// `tool_execution_start`.
    ToolExecutionStart(PiToolExecutionStart),
    /// `tool_execution_end`.
    ToolExecutionEnd(PiToolExecutionEnd),
    /// `agent_end`.
    AgentEnd(PiAgentEnd),
    /// An event type this client does not model yet.
    Other {
        /// Pi event type.
        event_type: String,
        /// Raw event object.
        raw: Value,
    },
}

/// Why a Pi RPC call failed.
#[derive(Debug)]
pub enum PiClientError {
    /// The transport failed.
    Io(io::Error),
    /// A line on the stream was not valid JSON.
    MalformedJson {
        /// The offending line.
        line: String,
        /// JSON parser message.
        message: String,
    },
    /// The JSON was valid but not the event the protocol requires.
    InvalidMessage(String),
    /// Pi answered a command with `success: false`.
    Rejected {
        /// Provider error message.
        message: String,
        /// Optional structured data from the response.
        data: Option<Value>,
    },
    /// The stream ended before the prompted run settled.
    Closed,
}

impl fmt::Display for PiClientError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(f, "Pi RPC transport error: {error}"),
            Self::MalformedJson { message, .. } => {
                write!(f, "malformed Pi JSONL line: {message}")
            }
            Self::InvalidMessage(message) => write!(f, "invalid Pi RPC message: {message}"),
            Self::Rejected { message, .. } => write!(f, "Pi rejected the command: {message}"),
            Self::Closed => write!(f, "Pi closed the RPC stream"),
        }
    }
}

impl std::error::Error for PiClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(error) => Some(error),
            _ => None,
        }
    }
}

impl From<io::Error> for PiClientError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

type ExtensionHandler = Box<dyn Fn(&Value) -> Option<Value> + Send>;

/// How far one prompted run has got.
#[derive(Default)]
struct PiRun {
    accepted: bool,
    /// Pi said a run follows, which it then always settles.
    announced: bool,
    started: bool,
    end: Option<PiAgentEnd>,
    /// Since when the prompt looks finished without having been settled.
    quiet_since: Option<Instant>,
}

impl PiRun {
    fn accept(&mut self, disposition: Option<&str>) {
        self.accepted = true;
        self.announced = matches!(disposition, Some("started" | "queued"));
        if !self.started || self.quiet_since.is_some() {
            self.quiet_since = Some(Instant::now());
        }
    }

    fn settles(&mut self, event: &PiEvent) -> bool {
        match event {
            PiEvent::AgentEnd(end) => {
                self.started = true;
                self.quiet_since = (!end.will_retry).then(Instant::now);
                self.end = Some(end.clone());
                return false;
            }
            PiEvent::Other { event_type, .. } if event_type == "agent_start" => self.started = true,
            // One left over from an earlier run precedes the acknowledgement.
            PiEvent::Other { event_type, .. } if event_type == "agent_settled" => {
                return self.accepted;
            }
            _ => {}
        }
        if self.started {
            self.quiet_since = None;
        }
        false
    }

    /// Set while nothing says whether more follows: a command can start no run,
    /// and older versions end one without settling it.
    fn unsettled_since(&self) -> Option<Instant> {
        self.quiet_since
            .filter(|_| self.accepted && !self.announced)
    }
}

/// A blocking Pi RPC client over a [`Read`]/[`Write`] pair.
///
/// Reads are line-framed. [`Self::prompt`] correlates Pi's command response
/// and streams events to its callback until `agent_settled`; [`Self::next_event`]
/// reads a single event for callers that want to own the settle loop.
pub struct PiClient<R, W> {
    reader: BufReader<R>,
    writer: W,
    next_id: u64,
    pending_events: VecDeque<PiEvent>,
    extension_handler: Option<ExtensionHandler>,
    oob_waiters: crate::json_lines::OobResponseWaiters,
}

impl<R: Read, W: Write> PiClient<R, W> {
    /// Build a client over Pi's stdout/stdin (or any test pipe).
    pub fn new(reader: R, writer: W) -> Self {
        Self {
            reader: BufReader::new(reader),
            writer,
            next_id: 1,
            pending_events: VecDeque::new(),
            extension_handler: None,
            oob_waiters: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Borrow the out-of-band response waiter map for async `steer` delivery.
    pub fn oob_waiters(&self) -> crate::json_lines::OobResponseWaiters {
        Arc::clone(&self.oob_waiters)
    }

    /// The writer side, for tests and diagnostics.
    pub fn writer(&self) -> &W {
        &self.writer
    }

    /// Extensions may ask a question before Pi acknowledges a command. The
    /// handler returns the response, or `None` when it answers by itself or the
    /// request needs none. Status updates reach the event callback instead.
    pub fn set_extension_handler(
        &mut self,
        handler: impl Fn(&Value) -> Option<Value> + Send + 'static,
    ) {
        self.extension_handler = Some(Box::new(handler));
    }

    /// Send one prompt and stream its events to `on_event` until Pi reports
    /// `agent_settled`. Retries, queued work and compaction keep a run going
    /// past `agent_end`; the last one is returned.
    ///
    /// Pi acknowledges the prompt with a correlated `response`; a rejected
    /// prompt returns [`PiClientError::Rejected`] without settling a run.
    pub fn prompt(
        &mut self,
        message: &str,
        on_event: &mut dyn FnMut(&PiEvent),
    ) -> Result<Option<PiAgentEnd>, PiClientError> {
        self.prompt_until(message, Vec::new(), on_event, &mut |_| false)
    }

    /// [`Self::prompt`] with images, for a caller that can watch the stream. A
    /// command can be accepted and start no agent run, and older versions never
    /// settle one. Unless Pi announced a run it will settle, `no_more` is asked
    /// before each read, with the time since when nothing was going on, and may
    /// wait for data. Returning true ends the prompt.
    pub fn prompt_until(
        &mut self,
        message: &str,
        images: Vec<Value>,
        on_event: &mut dyn FnMut(&PiEvent),
        no_more: &mut dyn FnMut(Instant) -> bool,
    ) -> Result<Option<PiAgentEnd>, PiClientError> {
        if message.trim().is_empty() && images.is_empty() {
            return Err(invalid("prompt message must not be empty"));
        }
        let request_id = self.reserve_id()?.to_string();
        let mut request = json!({
            "id": &request_id,
            "type": "prompt",
            "message": message,
            "source": "rpc"
        });
        if !images.is_empty() {
            request["images"] = Value::Array(images);
        }
        self.send_message(&request)?;

        let mut run = PiRun::default();
        loop {
            while let Some(queued) = self.pending_events.pop_front() {
                on_event(&queued);
                if run.settles(&queued) {
                    return Ok(run.end);
                }
            }
            if let Some(since) = run.unsettled_since()
                && !self.reader.buffer().contains(&b'\n')
                && no_more(since)
            {
                return Ok(run.end);
            }
            let raw = self.read_message()?;
            if raw["type"] == "response" && raw["id"] == request_id.as_str() {
                if raw["success"] != true {
                    return Err(PiClientError::Rejected {
                        message: raw
                            .get("error")
                            .map(value_to_string)
                            .filter(|message| !message.is_empty())
                            .unwrap_or_else(|| "unknown Pi error".to_owned()),
                        data: raw.get("data").cloned(),
                    });
                }
                let disposition = raw["data"]["disposition"].as_str();
                if disposition == Some("handled") {
                    return Ok(None);
                }
                run.accept(disposition);
                continue;
            }
            let event = parse_event(&raw)?;
            on_event(&event);
            if run.settles(&event) {
                return Ok(run.end);
            }
        }
    }

    /// Send a correlated command (`get_session_stats`, `switch_session`, `abort`, ...),
    /// buffering any intervening events for [`Self::next_event`] or [`Self::prompt`].
    pub fn request(
        &mut self,
        command: &str,
        params: Value,
    ) -> Result<Option<Value>, PiClientError> {
        if command.trim().is_empty() {
            return Err(invalid("Pi RPC command must not be empty"));
        }
        let request_id = self.reserve_id()?.to_string();
        let mut message = match params {
            Value::Null => serde_json::Map::new(),
            Value::Object(map) => map,
            _ => return Err(invalid("Pi RPC params must be an object or null")),
        };
        message.insert("id".to_owned(), Value::String(request_id.clone()));
        message.insert("type".to_owned(), Value::String(command.to_owned()));
        self.send_message(&Value::Object(message))?;

        loop {
            let raw = self.read_message()?;
            if raw.get("type").and_then(Value::as_str) == Some("response") {
                // Pi answers a command it does not know without an id.
                let unknown = raw.get("id").is_none() && raw["command"] == command;
                if unknown || raw.get("id").and_then(Value::as_str) == Some(request_id.as_str()) {
                    if raw.get("success").and_then(Value::as_bool) != Some(true) {
                        return Err(PiClientError::Rejected {
                            message: raw
                                .get("error")
                                .map(value_to_string)
                                .filter(|message| !message.is_empty())
                                .unwrap_or_else(|| "unknown Pi error".to_owned()),
                            data: raw.get("data").cloned(),
                        });
                    }
                    return Ok(raw.get("data").cloned());
                }
                if raw.get("id").is_some() {
                    return Err(invalid(format!(
                        "unexpected Pi command response id while awaiting {command}"
                    )));
                }
            }
            if self.pending_events.len() >= MAX_PENDING_EVENTS {
                return Err(invalid("Pi pending event buffer exceeded limit"));
            }
            self.pending_events.push_back(parse_event(&raw)?);
        }
    }

    /// Query `get_session_stats` and return the non-empty `sessionId`.
    pub fn get_session_id(&mut self) -> Result<String, PiClientError> {
        let data = self.request("get_session_stats", Value::Null)?;
        data.as_ref()
            .and_then(|value| value.get("sessionId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| invalid("Pi get_session_stats did not return a sessionId"))
    }

    /// Switch/resume an existing Pi session file (`switch_session`).
    pub fn switch_session(&mut self, session_path: &str) -> Result<(), PiClientError> {
        if session_path.trim().is_empty() {
            return Err(invalid("Pi sessionPath must not be empty"));
        }
        self.request("switch_session", json!({ "sessionPath": session_path }))?;
        Ok(())
    }

    /// Send a correlated `abort` command and await its response.
    pub fn abort_request(&mut self) -> Result<(), PiClientError> {
        self.request("abort", Value::Null)?;
        Ok(())
    }

    /// Send the `abort` command without waiting for a correlated response.
    ///
    /// Pi settles the interrupted run by emitting `agent_end`; keep reading
    /// with [`Self::next_event`] or an active [`Self::prompt`] call.
    pub fn abort(&mut self) -> Result<(), PiClientError> {
        self.send_message(&json!({ "type": "abort" }))
    }

    /// Read and parse the next event.
    ///
    /// Returns `None` when Pi closes the stream. A correlated command response
    /// (carrying an `id`) with no active request is a protocol error; idless
    /// responses are surfaced as [`PiEvent::Other`].
    pub fn next_event(&mut self) -> Result<Option<PiEvent>, PiClientError> {
        if let Some(queued) = self.pending_events.pop_front() {
            return Ok(Some(queued));
        }
        let raw = match self.read_message() {
            Ok(raw) => raw,
            Err(PiClientError::Closed) => return Ok(None),
            Err(error) => return Err(error),
        };
        if raw.get("type").and_then(Value::as_str) == Some("response") && raw.get("id").is_some() {
            return Err(invalid(
                "unexpected Pi command response with no pending request",
            ));
        }
        parse_event(&raw).map(Some)
    }

    fn read_message(&mut self) -> Result<Value, PiClientError> {
        loop {
            let raw = crate::json_lines::read_message(
                &mut self.reader,
                PiClientError::Closed,
                |line, message| PiClientError::MalformedJson { line, message },
            )?;
            if raw["type"] == "extension_ui_request"
                && raw["method"] != "setStatus"
                && let Some(handler) = &self.extension_handler
            {
                if let Some(reply) = handler(&raw) {
                    self.send_message(&reply)?;
                }
                continue;
            }
            if raw["type"] == "response"
                && let Some(id) = raw.get("id")
            {
                let result = if raw["success"] == true {
                    Ok(raw["data"].clone())
                } else {
                    Err(raw
                        .get("error")
                        .map(value_to_string)
                        .filter(|m| !m.is_empty())
                        .unwrap_or_else(|| "Pi steer rejected".to_owned()))
                };
                if crate::json_lines::try_deliver_oob_response(&self.oob_waiters, id, result)
                    || id
                        .as_str()
                        .is_some_and(|id| id.starts_with("poracode-steer-"))
                {
                    continue;
                }
            }
            return Ok(raw);
        }
    }

    fn reserve_id(&mut self) -> Result<u64, PiClientError> {
        let id = self.next_id;
        self.next_id = self
            .next_id
            .checked_add(1)
            .ok_or_else(|| invalid("Pi RPC command id overflow"))?;
        Ok(id)
    }

    fn send_message(&mut self, message: &Value) -> Result<(), PiClientError> {
        crate::json_lines::write_message(&mut self.writer, message)?;
        Ok(())
    }
}

fn parse_event(raw: &Value) -> Result<PiEvent, PiClientError> {
    let object = raw
        .as_object()
        .ok_or_else(|| invalid("Pi RPC message must be an object"))?;
    let event_type = object
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("Pi RPC message is missing a string type"))?;
    match event_type {
        "message_update" => Ok(PiEvent::MessageUpdate(parse_message_update(raw)?)),
        "tool_execution_start" => Ok(PiEvent::ToolExecutionStart(parse_tool_start(raw)?)),
        "tool_execution_end" => Ok(PiEvent::ToolExecutionEnd(parse_tool_end(raw)?)),
        "agent_end" => Ok(PiEvent::AgentEnd(PiAgentEnd {
            messages: raw.get("messages").cloned(),
            will_retry: raw
                .get("willRetry")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            raw: raw.clone(),
        })),
        _ => Ok(PiEvent::Other {
            event_type: event_type.to_owned(),
            raw: raw.clone(),
        }),
    }
}

fn parse_message_update(raw: &Value) -> Result<PiMessageUpdate, PiClientError> {
    let update = raw
        .get("assistantMessageEvent")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid("message_update is missing the assistantMessageEvent object"))?;
    let event_type = update
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("assistantMessageEvent is missing a string type"))?;
    let assistant_message_event = match event_type {
        "text_delta" => PiAssistantMessageEvent::TextDelta {
            delta: required_string(raw, "assistantMessageEvent.delta")?,
        },
        "thinking_delta" => PiAssistantMessageEvent::ThinkingDelta {
            delta: required_string(raw, "assistantMessageEvent.delta")?,
        },
        "error" => {
            let error = raw
                .get("assistantMessageEvent")
                .and_then(|event| event.get("error"))
                .cloned()
                .unwrap_or(Value::Null);
            let message = error
                .get("errorMessage")
                .or_else(|| error.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("Pi model request failed")
                .to_owned();
            PiAssistantMessageEvent::Error {
                message,
                raw: error,
            }
        }
        _ => PiAssistantMessageEvent::Other {
            event_type: event_type.to_owned(),
            raw: raw
                .get("assistantMessageEvent")
                .cloned()
                .unwrap_or(Value::Null),
        },
    };
    Ok(PiMessageUpdate {
        assistant_message_event,
        raw: raw.clone(),
    })
}

fn parse_tool_start(raw: &Value) -> Result<PiToolExecutionStart, PiClientError> {
    Ok(PiToolExecutionStart {
        tool_call_id: required_string(raw, "toolCallId")?,
        tool_name: required_string(raw, "toolName")?,
        args: raw.get("args").cloned(),
        raw: raw.clone(),
    })
}

fn parse_tool_end(raw: &Value) -> Result<PiToolExecutionEnd, PiClientError> {
    Ok(PiToolExecutionEnd {
        tool_call_id: required_string(raw, "toolCallId")?,
        tool_name: required_string(raw, "toolName")?,
        result: raw.get("result").cloned(),
        is_error: raw.get("isError").and_then(Value::as_bool).unwrap_or(false),
        raw: raw.clone(),
    })
}

fn required_string(value: &Value, field: &str) -> Result<String, PiClientError> {
    let mut cursor = value;
    for segment in field.split('.') {
        cursor = cursor
            .get(segment)
            .ok_or_else(|| invalid(format!("Pi event is missing a string {field}")))?;
    }
    let text = cursor
        .as_str()
        .filter(|text| !text.is_empty())
        .ok_or_else(|| invalid(format!("Pi event is missing a string {field}")))?;
    Ok(text.to_owned())
}

fn value_to_string(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn invalid(message: impl Into<String>) -> PiClientError {
    PiClientError::InvalidMessage(message.into())
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn scripted(lines: &[Value]) -> PiClient<Cursor<Vec<u8>>, Vec<u8>> {
        let mut input = Vec::new();
        for line in lines {
            input.extend_from_slice(line.to_string().as_bytes());
            input.push(b'\n');
        }
        PiClient::new(Cursor::new(input), Vec::new())
    }

    fn client_with_raw_input(input: &str) -> PiClient<Cursor<Vec<u8>>, Vec<u8>> {
        PiClient::new(Cursor::new(input.as_bytes().to_vec()), Vec::new())
    }

    fn written_messages(writer: &[u8]) -> Vec<Value> {
        writer
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| serde_json::from_slice(line).expect("written JSON"))
            .collect()
    }

    fn event(event_type: &str, fields: Value) -> Value {
        let mut object = json!({ "type": event_type });
        if let Some(fields) = fields.as_object() {
            for (key, value) in fields {
                object[key] = value.clone();
            }
        }
        object
    }

    fn prompt_response(id: u64, success: bool, error: Option<&str>) -> Value {
        let mut response = json!({
            "type": "response",
            "id": format!("{id}"),
            "command": "prompt",
            "success": success
        });
        if let Some(error) = error {
            response["error"] = json!(error);
        }
        response
    }

    #[test]
    fn transport_validation_accepts_pi_responses_and_events() {
        assert!(validate_transport_message(&prompt_response(1, true, None)).is_ok());
        assert!(validate_transport_message(&event("agent_end", json!({}))).is_ok());
        assert!(validate_transport_message(&json!({ "type": "message_update" })).is_err());
    }

    #[test]
    fn classifies_typed_events_and_preserves_unknown_provider_events() {
        let cases = [
            (prompt_response(1, true, None), "response"),
            (
                event(
                    "message_update",
                    json!({
                        "assistantMessageEvent": { "type": "text_delta", "delta": "hello" }
                    }),
                ),
                "message_update",
            ),
            (
                event(
                    "tool_execution_start",
                    json!({ "toolCallId":"t1", "toolName":"bash" }),
                ),
                "tool_execution_start",
            ),
            (
                event(
                    "tool_execution_end",
                    json!({ "toolCallId":"t1", "toolName":"bash" }),
                ),
                "tool_execution_end",
            ),
            (
                event("agent_end", json!({ "future": {"retained": true} })),
                "agent_end",
            ),
            (
                event("message_end", json!({"message":{"role":"assistant"}})),
                "message_end",
            ),
            (
                event("tool_execution_update", json!({"toolCallId":"t1"})),
                "tool_execution_update",
            ),
            (event("agent_start", json!({})), "agent_start"),
            (event("compaction_start", json!({})), "compaction_start"),
            (event("compaction_end", json!({})), "compaction_end"),
            (event("auto_retry_start", json!({})), "auto_retry_start"),
            (event("auto_retry_end", json!({})), "auto_retry_end"),
            (event("agent_settled", json!({})), "agent_settled"),
            (
                event("extension_ui_request", json!({"id":"x"})),
                "extension_ui_request",
            ),
            (
                event("entry_appended", json!({"entry":{}})),
                "entry_appended",
            ),
            (event("future_event", json!({ "opaque": 7 })), "other"),
        ];
        for (message, expected) in cases {
            assert_eq!(classify_transport_message(&message), Ok(expected));
        }
        let future = event("future_event", json!({ "opaque": 7 }));
        assert_eq!(future["opaque"], json!(7));
    }

    #[test]
    fn accepts_idless_response_and_rejects_malformed_messages_before_classification() {
        assert_eq!(
            classify_transport_message(&json!({"type":"response","success":true})),
            Ok("response")
        );
        assert!(classify_transport_message(&json!({"type":"response","id":4})).is_err());
        assert!(
            classify_transport_message(&json!({"type":"tool_execution_start","toolName":"bash"}))
                .is_err()
        );
    }

    #[test]
    fn prompt_streams_text_thinking_tools_and_agent_end() {
        let mut client = scripted(&[
            prompt_response(1, true, None),
            event(
                "message_update",
                json!({ "assistantMessageEvent": { "type": "text_delta", "delta": "Hel" } }),
            ),
            event(
                "message_update",
                json!({ "assistantMessageEvent": { "type": "text_delta", "delta": "lo" } }),
            ),
            event(
                "message_update",
                json!({ "assistantMessageEvent": { "type": "thinking_delta", "delta": "hmm" } }),
            ),
            event(
                "tool_execution_start",
                json!({ "toolCallId": "call-1", "toolName": "bash", "args": { "command": "ls" } }),
            ),
            event(
                "tool_execution_end",
                json!({
                    "toolCallId": "call-1",
                    "toolName": "bash",
                    "result": { "content": [{ "type": "text", "text": "file.txt" }] },
                    "isError": false
                }),
            ),
            event(
                "agent_end",
                json!({ "messages": [{ "role": "assistant" }], "willRetry": false }),
            ),
            event("agent_settled", json!({})),
        ]);
        let mut seen = Vec::new();

        let outcome = client
            .prompt("List the files", &mut |event| seen.push(event.clone()))
            .expect("prompt")
            .expect("agent_end");

        assert_eq!(outcome.messages, Some(json!([{ "role": "assistant" }])));
        assert!(!outcome.will_retry);
        assert_eq!(seen.len(), 7);
        assert_eq!(
            seen[0],
            PiEvent::MessageUpdate(PiMessageUpdate {
                assistant_message_event: PiAssistantMessageEvent::TextDelta {
                    delta: "Hel".to_owned()
                },
                raw: json!({
                    "type": "message_update",
                    "assistantMessageEvent": { "type": "text_delta", "delta": "Hel" }
                }),
            })
        );
        assert!(matches!(
            &seen[1],
            PiEvent::MessageUpdate(PiMessageUpdate {
                assistant_message_event: PiAssistantMessageEvent::TextDelta { delta },
                ..
            }) if delta == "lo"
        ));
        assert!(matches!(
            &seen[2],
            PiEvent::MessageUpdate(PiMessageUpdate {
                assistant_message_event: PiAssistantMessageEvent::ThinkingDelta { delta },
                ..
            }) if delta == "hmm"
        ));
        assert!(matches!(
            &seen[3],
            PiEvent::ToolExecutionStart(PiToolExecutionStart {
                tool_call_id,
                tool_name,
                args: Some(args),
                ..
            }) if tool_call_id == "call-1" && tool_name == "bash" && args["command"] == "ls"
        ));
        assert!(matches!(
            &seen[4],
            PiEvent::ToolExecutionEnd(PiToolExecutionEnd {
                tool_call_id,
                tool_name,
                result: Some(result),
                is_error: false,
                ..
            }) if tool_call_id == "call-1"
                && tool_name == "bash"
                && result["content"][0]["text"] == "file.txt"
        ));
        assert!(matches!(seen[5], PiEvent::AgentEnd(_)));

        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["id"], "1");
        assert_eq!(messages[0]["type"], "prompt");
        assert_eq!(messages[0]["message"], "List the files");
        assert_eq!(messages[0]["source"], "rpc");
    }

    #[test]
    fn disposition_waits_for_retries_and_queued_work_before_stats() {
        let mut client = scripted(&[
            json!({"type":"response","id":"1","success":true,"data":{"disposition":"started"}}),
            event(
                "agent_end",
                json!({"willRetry":true,"messages":[{"role":"assistant","stopReason":"error"}]}),
            ),
            event("auto_retry_start", json!({})),
            event(
                "agent_end",
                json!({"messages":[{"role":"assistant","stopReason":"stop"}]}),
            ),
            event("agent_start", json!({})),
            event(
                "agent_end",
                json!({"messages":[{"role":"assistant","stopReason":"stop","text":"last"}]}),
            ),
            event("agent_settled", json!({"aborted":false})),
            json!({"type":"response","id":"poracode-steer-late","success":true}),
            json!({"type":"response","id":"2","success":true,"data":{"sessionId":"saved"}}),
        ]);
        let mut count = 0;
        let end = client
            .prompt("ping", &mut |_| count += 1)
            .expect("prompt")
            .expect("agent_end");
        assert_eq!(count, 6);
        assert_eq!(end.raw["messages"][0]["text"], "last");
        assert_eq!(client.get_session_id().expect("stats"), "saved");
    }

    #[test]
    fn an_unannounced_run_may_end_once_nothing_follows_its_last_end() {
        let mut client = scripted(&[
            prompt_response(1, true, None),
            event("agent_start", json!({})),
            event("agent_end", json!({"willRetry":true})),
            event("agent_start", json!({})),
            event("agent_end", json!({"messages":[{"text":"last"}]})),
        ]);
        let mut seen = 0;
        let mut asked = 0;
        let end = client
            .prompt_until("ping", Vec::new(), &mut |_| seen += 1, &mut |_| {
                asked += 1;
                true
            })
            .expect("prompt")
            .expect("agent_end");
        assert_eq!((seen, asked), (4, 1));
        assert_eq!(end.raw["messages"][0]["text"], "last");
    }

    #[test]
    fn extension_dialog_can_precede_a_handled_response_without_an_agent_run() {
        let mut client = scripted(&[
            event(
                "extension_ui_request",
                json!({"method":"select","id":"dialog"}),
            ),
            json!({"type":"response","id":"1","success":true,"data":{"disposition":"handled"}}),
            json!({"type":"response","id":"2","success":true,"data":{"disposition":"queued"}}),
            event("agent_end", json!({})),
            event("agent_settled", json!({"aborted":true})),
        ]);
        client.set_extension_handler(|event| {
            Some(json!({"type":"extension_ui_response","id":event["id"],"value":"chosen"}))
        });
        let mut seen = Vec::new();
        client
            .prompt("/pick", &mut |event| seen.push(event.clone()))
            .expect("handled command");
        assert!(seen.is_empty());
        let image = json!({"type":"image","data":"AA==","mimeType":"image/png"});
        client
            .prompt_until(
                "look",
                vec![image.clone()],
                &mut |event| seen.push(event.clone()),
                &mut |_| false,
            )
            .expect("queued");
        let frames = written_messages(client.writer());
        assert_eq!(
            frames[1],
            json!({"type":"extension_ui_response","id":"dialog","value":"chosen"})
        );
        assert_eq!(frames[2]["images"][0], image);
        assert_eq!(seen.len(), 2);
    }

    #[test]
    fn prompt_reports_a_rejected_prompt() {
        let mut client = scripted(&[prompt_response(1, false, Some("model is unavailable"))]);
        match client.prompt("Ping", &mut |_| {}) {
            Err(PiClientError::Rejected { message, data }) => {
                assert_eq!(message, "model is unavailable");
                assert!(data.is_none());
            }
            other => panic!("expected a rejected prompt, got {other:?}"),
        }
    }

    #[test]
    fn final_error_only_reports_the_last_failed_assistant_response() {
        let failure = json!({"role":"assistant","stopReason":"error","errorMessage":"Authentication required"});
        let mut end = PiAgentEnd {
            messages: Some(json!([failure])),
            will_retry: false,
            raw: Value::Null,
        };
        assert_eq!(end.final_error(), Some("Authentication required"));
        end.will_retry = true;
        assert_eq!(end.final_error(), None);
        end.will_retry = false;
        end.messages = Some(json!([failure,{"role":"assistant","stopReason":"stop"}]));
        assert_eq!(end.final_error(), None);
    }

    #[test]
    fn prompt_maps_assistant_error_events() {
        let mut client = scripted(&[
            prompt_response(1, true, None),
            event(
                "message_update",
                json!({
                    "assistantMessageEvent": {
                        "type": "error",
                        "error": { "errorMessage": "OAuth refresh failed" }
                    }
                }),
            ),
            event("agent_end", json!({ "willRetry": true })),
            event("agent_settled", json!({})),
        ]);
        let mut seen = Vec::new();

        let outcome = client
            .prompt("Ping", &mut |event| seen.push(event.clone()))
            .expect("prompt")
            .expect("agent_end");

        assert!(outcome.will_retry);
        assert!(matches!(
            &seen[0],
            PiEvent::MessageUpdate(PiMessageUpdate {
                assistant_message_event: PiAssistantMessageEvent::Error { message, .. },
                ..
            }) if message == "OAuth refresh failed"
        ));
    }

    #[test]
    fn prompt_keeps_unknown_events_and_assistant_variants() {
        let mut client = scripted(&[
            prompt_response(1, true, None),
            event("compaction_start", json!({})),
            event(
                "message_update",
                json!({ "assistantMessageEvent": { "type": "tool_call_delta", "delta": "x" } }),
            ),
            event("agent_end", json!({})),
            event("agent_settled", json!({})),
        ]);
        let mut seen = Vec::new();

        client
            .prompt("Ping", &mut |event| seen.push(event.clone()))
            .expect("prompt");

        assert_eq!(
            seen[0],
            PiEvent::Other {
                event_type: "compaction_start".to_owned(),
                raw: json!({ "type": "compaction_start" }),
            }
        );
        assert!(matches!(
            &seen[1],
            PiEvent::MessageUpdate(PiMessageUpdate {
                assistant_message_event: PiAssistantMessageEvent::Other {
                    event_type,
                    ..
                },
                ..
            }) if event_type == "tool_call_delta"
        ));
    }

    #[test]
    fn abort_writes_the_abort_command_without_an_id() {
        let mut client = scripted(&[]);
        client.abort().expect("abort");
        let messages = written_messages(client.writer());
        assert_eq!(messages, vec![json!({ "type": "abort" })]);
    }

    #[test]
    fn abort_rejects_nothing_on_an_empty_stream() {
        let mut client = scripted(&[]);
        client.abort().expect("abort");
        assert!(client.next_event().expect("closed stream").is_none());
    }

    #[test]
    fn next_event_returns_events_until_the_stream_closes() {
        let mut client = scripted(&[
            event("agent_start", json!({})),
            event("agent_settled", json!({ "aborted": false })),
        ]);

        assert_eq!(
            client.next_event().expect("agent_start"),
            Some(PiEvent::Other {
                event_type: "agent_start".to_owned(),
                raw: json!({ "type": "agent_start" }),
            })
        );
        assert!(matches!(
            client.next_event().expect("agent_settled"),
            Some(PiEvent::Other { event_type, .. }) if event_type == "agent_settled"
        ));
        assert!(client.next_event().expect("closed stream").is_none());
    }

    #[test]
    fn a_command_pi_does_not_know_is_rejected_although_the_reply_has_no_id() {
        let mut client = scripted(&[json!({"type":"response","command":"get_commands",
            "success":false,"error":"Unknown command: get_commands"})]);
        match client.request("get_commands", Value::Null) {
            Err(PiClientError::Rejected { message, .. }) => {
                assert_eq!(message, "Unknown command: get_commands");
            }
            other => panic!("expected a rejection, got {other:?}"),
        }
    }

    #[test]
    fn next_event_rejects_an_uncorrelated_response() {
        let mut client = scripted(&[prompt_response(1, true, None)]);
        match client.next_event() {
            Err(PiClientError::InvalidMessage(message)) => {
                assert!(message.contains("response"), "{message}");
            }
            other => panic!("expected an uncorrelated-response rejection, got {other:?}"),
        }
    }

    #[test]
    fn tool_events_require_call_ids_and_names() {
        let mut client = scripted(&[
            prompt_response(1, true, None),
            event(
                "tool_execution_start",
                json!({ "toolName": "bash", "args": {} }),
            ),
        ]);
        match client.prompt("Ping", &mut |_| {}) {
            Err(PiClientError::InvalidMessage(message)) => {
                assert!(message.contains("toolCallId"), "{message}");
            }
            other => panic!("expected a missing-tool-call-id rejection, got {other:?}"),
        }

        let mut client = scripted(&[
            prompt_response(1, true, None),
            event(
                "tool_execution_end",
                json!({ "toolCallId": "call-1", "result": {} }),
            ),
        ]);
        match client.prompt("Ping", &mut |_| {}) {
            Err(PiClientError::InvalidMessage(message)) => {
                assert!(message.contains("toolName"), "{message}");
            }
            other => panic!("expected a missing-tool-name rejection, got {other:?}"),
        }
    }

    #[test]
    fn prompt_rejects_an_empty_message_without_writing() {
        let mut client = scripted(&[]);
        match client.prompt("   ", &mut |_| {}) {
            Err(PiClientError::InvalidMessage(message)) => {
                assert!(message.contains("message"), "{message}");
            }
            other => panic!("expected an empty-message rejection, got {other:?}"),
        }
        assert!(written_messages(client.writer()).is_empty());
    }

    #[test]
    fn malformed_json_lines_are_reported_with_the_offending_line() {
        let mut client = client_with_raw_input("not json\n");
        match client.next_event() {
            Err(PiClientError::MalformedJson { line, .. }) => assert_eq!(line, "not json"),
            other => panic!("expected a malformed JSON error, got {other:?}"),
        }
    }

    #[test]
    fn invalid_envelopes_are_protocol_errors() {
        let mut client = client_with_raw_input("{\"type\":5}\n");
        match client.next_event() {
            Err(PiClientError::InvalidMessage(message)) => {
                assert!(message.contains("type"), "{message}");
            }
            other => panic!("expected an invalid-type error, got {other:?}"),
        }

        let mut client = client_with_raw_input("{\"type\":\"message_update\"}\n");
        match client.next_event() {
            Err(PiClientError::InvalidMessage(message)) => {
                assert!(message.contains("assistantMessageEvent"), "{message}");
            }
            other => panic!("expected a missing-assistant-event error, got {other:?}"),
        }
    }

    #[test]
    fn a_closed_stream_is_reported_before_agent_end() {
        let mut client = scripted(&[]);
        assert!(matches!(
            client.prompt("Ping", &mut |_| {}),
            Err(PiClientError::Closed)
        ));
    }

    #[test]
    fn session_stats_switch_session_and_abort_request_correlate_replies() {
        let mut client = scripted(&[
            event("agent_start", json!({})),
            json!({
                "type": "response",
                "id": "1",
                "command": "get_session_stats",
                "success": true,
                "data": { "sessionId": "pi-ses-1" }
            }),
            json!({
                "type": "response",
                "id": "2",
                "command": "switch_session",
                "success": true
            }),
            json!({
                "type": "response",
                "id": "3",
                "command": "abort",
                "success": true
            }),
            json!({
                "type": "response",
                "command": "abort",
                "success": true
            }),
        ]);
        assert_eq!(client.get_session_id().expect("get_session_id"), "pi-ses-1");
        client
            .switch_session("/sessions/pi-ses-1.jsonl")
            .expect("switch_session");
        client.abort_request().expect("abort_request");
        assert!(matches!(
            client.next_event().expect("buffered agent_start"),
            Some(PiEvent::Other { ref event_type, .. }) if event_type == "agent_start"
        ));
        assert!(matches!(
            client.next_event().expect("idless abort response"),
            Some(PiEvent::Other { ref event_type, .. }) if event_type == "response"
        ));

        let messages = written_messages(client.writer());
        assert_eq!(messages[0]["type"], "get_session_stats");
        assert_eq!(messages[1]["type"], "switch_session");
        assert_eq!(messages[1]["sessionPath"], "/sessions/pi-ses-1.jsonl");
        assert_eq!(messages[2]["type"], "abort");
    }
}
