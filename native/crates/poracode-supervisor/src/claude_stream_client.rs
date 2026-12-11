//! Claude CLI `stream-json` control-protocol client (performance-plan Phase 6.5,
//! Decision 9 spike).
//!
//! The spike speaks the protocol Claude Code uses for
//! `-p --input-format stream-json --output-format stream-json --verbose`:
//! newline-delimited JSON over stdin/stdout. It is deliberately standalone and
//! uses only `serde`, `serde_json`, and `std`, so the spike can be measured
//! against the Agent SDK sidecar without adding a dependency.
//!
//! Outbound frames are `user` prompt messages, `control_request` frames
//! (`interrupt`), and `control_response` frames that answer the CLI's
//! `can_use_tool` permission requests through a [`ClaudeControlHandler`].
//! Inbound frames are streaming `system` (init/session id), `assistant`
//! (text/thinking/tool_use blocks), `control_request`, `control_response`, and
//! `result` (turn completion, usage, cost, and error subtypes). Frames this
//! client does not model yet reach the caller as [`ClaudeStreamFrame::Other`],
//! and an assistant content block it does not model stays
//! [`ClaudeContentBlock::Other`], so an additive CLI build cannot abort a turn.
//!
//! The client is blocking: callers read one frame at a time with
//! [`ClaudeStreamClient::next_frame`] or run a complete prompt with
//! [`ClaudeStreamClient::run_turn`]. An interrupt is sent through
//! [`ClaudeStreamClient::interrupt`] and settles as a normal `result` frame.

use std::fmt;
use std::io::{self, BufRead, BufReader, Read, Write};

use serde_json::{Value, json};

/// CLI flags that select the stream-json control protocol.
pub const CLAUDE_STREAM_PROTOCOL_ARGS: [&str; 7] = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-prompt-tool=stdio",
];

/// Token counts reported on assistant messages and result frames.
#[derive(Clone, Debug, PartialEq)]
pub struct ClaudeUsage {
    /// Prompt tokens.
    pub input_tokens: Option<u64>,
    /// Completion tokens.
    pub output_tokens: Option<u64>,
    /// Prompt tokens written to the prompt cache.
    pub cache_creation_input_tokens: Option<u64>,
    /// Prompt tokens read from the prompt cache.
    pub cache_read_input_tokens: Option<u64>,
    /// Raw usage object, so callers can reach vendor fields.
    pub raw: Value,
}

impl ClaudeUsage {
    fn parse(value: &Value) -> Option<Self> {
        let object = value.as_object()?;
        Some(Self {
            input_tokens: object.get("input_tokens").and_then(Value::as_u64),
            output_tokens: object.get("output_tokens").and_then(Value::as_u64),
            cache_creation_input_tokens: object
                .get("cache_creation_input_tokens")
                .and_then(Value::as_u64),
            cache_read_input_tokens: object
                .get("cache_read_input_tokens")
                .and_then(Value::as_u64),
            raw: value.clone(),
        })
    }
}

/// One assistant message content block.
#[derive(Clone, Debug, PartialEq)]
pub enum ClaudeContentBlock {
    /// Visible assistant text.
    Text {
        /// Text payload.
        text: String,
    },
    /// Assistant reasoning text.
    Thinking {
        /// Reasoning payload.
        thinking: String,
    },
    /// A tool invocation requested by the model.
    ToolUse {
        /// Tool-call id.
        id: String,
        /// Tool name.
        name: String,
        /// Model-authored arguments.
        input: Value,
    },
    /// A content block this client does not model yet.
    Other {
        /// Block type.
        block_type: String,
        /// Raw block object.
        raw: Value,
    },
}

/// A streamed `assistant` frame.
#[derive(Clone, Debug, PartialEq)]
pub struct ClaudeAssistant {
    /// Anthropic message id, when reported.
    pub message_id: Option<String>,
    /// Model that produced the message, when reported.
    pub model: Option<String>,
    /// Content blocks in message order.
    pub blocks: Vec<ClaudeContentBlock>,
    /// Message usage, when reported.
    pub usage: Option<ClaudeUsage>,
    /// Session id, when reported.
    pub session_id: Option<String>,
    /// Parent tool-use id for sub-agent messages, when reported.
    pub parent_tool_use_id: Option<String>,
    /// Raw frame object.
    pub raw: Value,
}

impl ClaudeAssistant {
    /// Concatenated visible text blocks.
    pub fn text(&self) -> String {
        self.blocks
            .iter()
            .filter_map(|block| match block {
                ClaudeContentBlock::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect()
    }

    /// Concatenated thinking blocks.
    pub fn thinking(&self) -> String {
        self.blocks
            .iter()
            .filter_map(|block| match block {
                ClaudeContentBlock::Thinking { thinking } => Some(thinking.as_str()),
                _ => None,
            })
            .collect()
    }
}

/// A streamed `system` frame, including the `init` handshake.
#[derive(Clone, Debug, PartialEq)]
pub struct ClaudeSystem {
    /// System subtype (`init`, `status`, ...).
    pub subtype: String,
    /// Session id the CLI assigned.
    pub session_id: Option<String>,
    /// Model selected for the session, when reported.
    pub model: Option<String>,
    /// Tools the session may call, when reported.
    pub tools: Vec<String>,
    /// Working directory, when reported.
    pub cwd: Option<String>,
    /// Raw frame object.
    pub raw: Value,
}

/// One tool-permission request emitted mid-turn.
#[derive(Clone, Debug, PartialEq)]
pub struct ClaudePermissionRequest {
    /// Control request id to echo in the response.
    pub request_id: String,
    /// Tool the CLI wants to run.
    pub tool_name: String,
    /// Model-authored tool arguments.
    pub input: Value,
    /// Permission suggestions the CLI offered, kept opaque.
    pub permission_suggestions: Vec<Value>,
    /// Blocked path, when the CLI reported one.
    pub blocked_path: Option<String>,
    /// Raw inner request object.
    pub raw: Value,
}

/// An inbound `control_request` frame.
#[derive(Clone, Debug, PartialEq)]
pub struct ClaudeControlRequest {
    /// Control request id to echo in the response.
    pub request_id: String,
    /// Control subtype (`can_use_tool`, ...).
    pub subtype: String,
    /// Parsed permission request for `can_use_tool`.
    pub permission: Option<ClaudePermissionRequest>,
    /// Raw frame object.
    pub raw: Value,
}

/// An inbound `control_response` frame.
#[derive(Clone, Debug, PartialEq)]
pub struct ClaudeControlResponse {
    /// `success` or `error`.
    pub subtype: String,
    /// Control request id the response answers.
    pub request_id: Option<String>,
    /// Response payload, when successful.
    pub response: Option<Value>,
    /// Error message, when failed.
    pub error: Option<String>,
    /// Raw frame object.
    pub raw: Value,
}

impl ClaudeControlResponse {
    /// Whether the CLI reported success.
    pub fn is_success(&self) -> bool {
        self.subtype == "success"
    }
}

/// A settled turn `result` frame.
#[derive(Clone, Debug, PartialEq)]
pub struct ClaudeResult {
    /// Result subtype (`success`, `error_max_turns`, ...).
    pub subtype: String,
    /// Whether the turn ended in an error.
    pub is_error: bool,
    /// Final assistant text, when reported.
    pub result: Option<String>,
    /// Turn token usage, when reported.
    pub usage: Option<ClaudeUsage>,
    /// Total turn cost in US dollars, when reported.
    pub total_cost_usd: Option<f64>,
    /// Wall-clock duration in milliseconds, when reported.
    pub duration_ms: Option<u64>,
    /// API duration in milliseconds, when reported.
    pub duration_api_ms: Option<u64>,
    /// Number of turns in the session, when reported.
    pub num_turns: Option<u64>,
    /// Per-model usage, kept opaque.
    pub model_usage: Option<Value>,
    /// Error messages reported by an error result.
    pub errors: Vec<String>,
    /// Session id, when reported.
    pub session_id: Option<String>,
    /// Raw frame object.
    pub raw: Value,
}

impl ClaudeResult {
    /// Whether the turn completed without an error result.
    pub fn is_success(&self) -> bool {
        !self.is_error
    }
}

/// One parsed stream-json frame.
#[derive(Clone, Debug, PartialEq)]
pub enum ClaudeStreamFrame {
    /// A `system` frame.
    System(ClaudeSystem),
    /// An `assistant` frame.
    Assistant(ClaudeAssistant),
    /// A `control_request` from the CLI.
    ControlRequest(ClaudeControlRequest),
    /// A `control_response` from the CLI.
    ControlResponse(ClaudeControlResponse),
    /// The turn settled.
    Result(ClaudeResult),
    /// A frame type this client does not model yet.
    Other {
        /// Frame type.
        frame_type: String,
        /// Raw frame object.
        raw: Value,
    },
}

/// The answer to one `can_use_tool` request.
#[derive(Clone, Debug, PartialEq)]
pub enum ClaudePermissionDecision {
    /// Run the tool, optionally with rewritten input.
    Allow {
        /// Replacement tool input; the original input is echoed when absent.
        updated_input: Option<Value>,
    },
    /// Refuse the tool with a message the model can read.
    Deny {
        /// Why the tool was refused.
        message: String,
    },
}

impl ClaudePermissionDecision {
    /// Allow the tool with its original input.
    pub fn allow() -> Self {
        Self::Allow {
            updated_input: None,
        }
    }

    /// Allow the tool with rewritten input.
    pub fn allow_with_input(updated_input: Value) -> Self {
        Self::Allow {
            updated_input: Some(updated_input),
        }
    }

    /// Refuse the tool.
    pub fn deny(message: impl Into<String>) -> Self {
        Self::Deny {
            message: message.into(),
        }
    }
}

/// Handler for CLI-initiated permission requests.
///
/// The default refuses every tool, so a client that never installs a policy
/// still answers the CLI and cannot wedge a turn.
pub trait ClaudeControlHandler {
    /// Answer one `can_use_tool` request.
    fn can_use_tool(&mut self, _request: &ClaudePermissionRequest) -> ClaudePermissionDecision {
        ClaudePermissionDecision::deny("tool use is not permitted by this client")
    }
}

/// Why a stream-json call failed.
#[derive(Debug)]
pub enum ClaudeStreamError {
    /// The transport failed.
    Io(io::Error),
    /// A line on the stream was not valid JSON.
    MalformedJson {
        /// The offending line.
        line: String,
        /// JSON parser message.
        message: String,
    },
    /// The JSON was valid but not the frame the protocol requires.
    InvalidMessage(String),
    /// The stream ended before the turn settled.
    Closed,
}

impl fmt::Display for ClaudeStreamError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(formatter, "Claude stream transport error: {error}"),
            Self::MalformedJson { message, .. } => {
                write!(formatter, "malformed Claude stream-json line: {message}")
            }
            Self::InvalidMessage(message) => {
                write!(formatter, "invalid Claude stream frame: {message}")
            }
            Self::Closed => write!(formatter, "Claude CLI closed the stream-json stream"),
        }
    }
}

impl std::error::Error for ClaudeStreamError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(error) => Some(error),
            _ => None,
        }
    }
}

impl From<io::Error> for ClaudeStreamError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

/// A blocking stream-json client over a [`Read`]/[`Write`] pair.
pub struct ClaudeStreamClient<R, W> {
    reader: BufReader<R>,
    writer: W,
    next_request_id: u64,
}

impl<R: Read, W: Write> ClaudeStreamClient<R, W> {
    /// Build a client over the CLI's stdout/stdin (or any test pipe).
    pub fn new(reader: R, writer: W) -> Self {
        Self {
            reader: BufReader::new(reader),
            writer,
            next_request_id: 1,
        }
    }

    /// The writer side, for tests and diagnostics.
    pub fn writer(&self) -> &W {
        &self.writer
    }

    /// Send one `user` prompt message.
    pub fn send_user_prompt(&mut self, prompt: &str) -> Result<(), ClaudeStreamError> {
        if prompt.trim().is_empty() {
            return Err(invalid("Claude prompt must not be empty"));
        }
        self.send_message(&json!({
            "type": "user",
            "message": {
                "role": "user",
                "content": [{ "type": "text", "text": prompt }]
            }
        }))
    }

    /// Send an `interrupt` control request and return its request id.
    ///
    /// The CLI settles the interrupted turn with a normal `result` frame.
    pub fn interrupt(&mut self) -> Result<String, ClaudeStreamError> {
        let request_id = self.reserve_request_id();
        self.send_message(&json!({
            "type": "control_request",
            "request_id": &request_id,
            "request": { "subtype": "interrupt" }
        }))?;
        Ok(request_id)
    }

    /// Read and parse the next NDJSON frame.
    pub fn next_frame(&mut self) -> Result<ClaudeStreamFrame, ClaudeStreamError> {
        let raw = self.read_message()?;
        parse_frame(raw)
    }

    /// Send a prompt and consume frames until the turn's `result` settles.
    ///
    /// Every frame reaches `on_event` after any control request has been
    /// answered. The settled result is returned even when `is_error` is true;
    /// inspect [`ClaudeResult::is_success`] or the subtype to classify it.
    pub fn run_turn(
        &mut self,
        prompt: &str,
        handler: &mut dyn ClaudeControlHandler,
        on_event: &mut dyn FnMut(&ClaudeStreamFrame),
    ) -> Result<ClaudeResult, ClaudeStreamError> {
        self.send_user_prompt(prompt)?;
        loop {
            let frame = self.next_frame()?;
            if let ClaudeStreamFrame::ControlRequest(request) = &frame {
                self.answer_control_request(request, handler)?;
            }
            on_event(&frame);
            if let ClaudeStreamFrame::Result(result) = frame {
                return Ok(result);
            }
        }
    }

    fn answer_control_request(
        &mut self,
        request: &ClaudeControlRequest,
        handler: &mut dyn ClaudeControlHandler,
    ) -> Result<(), ClaudeStreamError> {
        if let Some(permission) = &request.permission {
            let decision = handler.can_use_tool(permission);
            let response = match decision {
                ClaudePermissionDecision::Allow { updated_input } => json!({
                    "behavior": "allow",
                    "updatedInput": updated_input.unwrap_or_else(|| permission.input.clone())
                }),
                ClaudePermissionDecision::Deny { message } => json!({
                    "behavior": "deny",
                    "message": message
                }),
            };
            return self.send_message(&json!({
                "type": "control_response",
                "response": {
                    "subtype": "success",
                    "request_id": &request.request_id,
                    "response": response
                }
            }));
        }
        self.send_message(&json!({
            "type": "control_response",
            "response": {
                "subtype": "error",
                "request_id": &request.request_id,
                "error": format!("unsupported control request subtype: {}", request.subtype)
            }
        }))
    }

    fn reserve_request_id(&mut self) -> String {
        let request_id = format!("req-{}", self.next_request_id);
        self.next_request_id = self.next_request_id.saturating_add(1);
        request_id
    }

    fn read_message(&mut self) -> Result<Value, ClaudeStreamError> {
        loop {
            let mut line = String::new();
            let read = self.reader.read_line(&mut line)?;
            if read == 0 {
                return Err(ClaudeStreamError::Closed);
            }
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            return serde_json::from_str(trimmed).map_err(|error| {
                ClaudeStreamError::MalformedJson {
                    line: trimmed.to_owned(),
                    message: error.to_string(),
                }
            });
        }
    }

    fn send_message(&mut self, message: &Value) -> Result<(), ClaudeStreamError> {
        serde_json::to_writer(&mut self.writer, message)
            .map_err(|error| invalid(format!("could not encode Claude stream frame: {error}")))?;
        self.writer.write_all(b"\n")?;
        self.writer.flush()?;
        Ok(())
    }
}

fn parse_frame(raw: Value) -> Result<ClaudeStreamFrame, ClaudeStreamError> {
    let frame_type = raw
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("stream-json frame is missing a string type"))?
        .to_owned();
    match frame_type.as_str() {
        "system" => Ok(ClaudeStreamFrame::System(parse_system(raw))),
        "assistant" => Ok(ClaudeStreamFrame::Assistant(parse_assistant(raw)?)),
        "control_request" => Ok(ClaudeStreamFrame::ControlRequest(parse_control_request(
            raw,
        )?)),
        "control_response" => Ok(ClaudeStreamFrame::ControlResponse(parse_control_response(
            raw,
        )?)),
        "result" => Ok(ClaudeStreamFrame::Result(parse_result(raw)?)),
        _ => Ok(ClaudeStreamFrame::Other { frame_type, raw }),
    }
}

fn parse_system(raw: Value) -> ClaudeSystem {
    let tools = raw
        .get("tools")
        .and_then(Value::as_array)
        .map(|tools| {
            tools
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    ClaudeSystem {
        subtype: string_field(&raw, "subtype").unwrap_or_default(),
        session_id: string_field(&raw, "session_id"),
        model: string_field(&raw, "model"),
        tools,
        cwd: string_field(&raw, "cwd"),
        raw,
    }
}

fn parse_assistant(raw: Value) -> Result<ClaudeAssistant, ClaudeStreamError> {
    let message = raw
        .get("message")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid("assistant frame is missing the message object"))?;
    let blocks = parse_content_blocks(message.get("content"))?;
    Ok(ClaudeAssistant {
        message_id: message.get("id").and_then(Value::as_str).map(str::to_owned),
        model: message
            .get("model")
            .and_then(Value::as_str)
            .map(str::to_owned),
        blocks,
        usage: message.get("usage").and_then(ClaudeUsage::parse),
        session_id: string_field(&raw, "session_id"),
        parent_tool_use_id: string_field(&raw, "parent_tool_use_id"),
        raw,
    })
}

fn parse_content_blocks(
    content: Option<&Value>,
) -> Result<Vec<ClaudeContentBlock>, ClaudeStreamError> {
    match content {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::String(text)) => Ok(vec![ClaudeContentBlock::Text { text: text.clone() }]),
        Some(Value::Array(blocks)) => blocks.iter().map(parse_content_block).collect(),
        Some(_) => Err(invalid(
            "assistant message content must be an array or a string",
        )),
    }
}

fn parse_content_block(block: &Value) -> Result<ClaudeContentBlock, ClaudeStreamError> {
    let block_type = block
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("assistant content block is missing a string type"))?;
    match block_type {
        "text" => Ok(ClaudeContentBlock::Text {
            text: string_field(block, "text").unwrap_or_default(),
        }),
        "thinking" => Ok(ClaudeContentBlock::Thinking {
            thinking: string_field(block, "thinking").unwrap_or_default(),
        }),
        "tool_use" => Ok(ClaudeContentBlock::ToolUse {
            id: required_string(block, "id")?,
            name: required_string(block, "name")?,
            input: block.get("input").cloned().unwrap_or(Value::Null),
        }),
        _ => Ok(ClaudeContentBlock::Other {
            block_type: block_type.to_owned(),
            raw: block.clone(),
        }),
    }
}

fn parse_control_request(raw: Value) -> Result<ClaudeControlRequest, ClaudeStreamError> {
    let request_id = required_string(&raw, "request_id")?;
    let request = raw
        .get("request")
        .ok_or_else(|| invalid("control_request frame is missing the request object"))?;
    let subtype = required_string(request, "subtype")?;
    let permission = if subtype == "can_use_tool" {
        Some(ClaudePermissionRequest {
            request_id: request_id.clone(),
            tool_name: required_string(request, "tool_name")?,
            input: request.get("input").cloned().unwrap_or(Value::Null),
            permission_suggestions: request
                .get("permission_suggestions")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default(),
            blocked_path: string_field(request, "blocked_path"),
            raw: request.clone(),
        })
    } else {
        None
    };
    Ok(ClaudeControlRequest {
        request_id,
        subtype,
        permission,
        raw,
    })
}

fn parse_control_response(raw: Value) -> Result<ClaudeControlResponse, ClaudeStreamError> {
    let response = raw
        .get("response")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid("control_response frame is missing the response object"))?;
    let subtype = response
        .get("subtype")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("control_response frame is missing the string field subtype"))?;
    Ok(ClaudeControlResponse {
        subtype: subtype.to_owned(),
        request_id: response
            .get("request_id")
            .and_then(Value::as_str)
            .map(str::to_owned),
        response: response.get("response").cloned(),
        error: response
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_owned),
        raw,
    })
}

fn parse_result(raw: Value) -> Result<ClaudeResult, ClaudeStreamError> {
    let subtype = required_string(&raw, "subtype")?;
    let errors = raw
        .get("errors")
        .and_then(Value::as_array)
        .map(|errors| {
            errors
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    Ok(ClaudeResult {
        subtype,
        is_error: raw
            .get("is_error")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        result: string_field(&raw, "result"),
        usage: raw.get("usage").and_then(ClaudeUsage::parse),
        total_cost_usd: raw.get("total_cost_usd").and_then(Value::as_f64),
        duration_ms: raw.get("duration_ms").and_then(Value::as_u64),
        duration_api_ms: raw.get("duration_api_ms").and_then(Value::as_u64),
        num_turns: raw.get("num_turns").and_then(Value::as_u64),
        model_usage: raw.get("modelUsage").cloned(),
        errors,
        session_id: string_field(&raw, "session_id"),
        raw,
    })
}

fn string_field(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_owned)
}

fn required_string(value: &Value, key: &str) -> Result<String, ClaudeStreamError> {
    string_field(value, key)
        .ok_or_else(|| invalid(format!("frame is missing the string field {key}")))
}

fn invalid(message: impl Into<String>) -> ClaudeStreamError {
    ClaudeStreamError::InvalidMessage(message.into())
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn scripted(lines: &[Value]) -> ClaudeStreamClient<Cursor<Vec<u8>>, Vec<u8>> {
        let mut input = Vec::new();
        for line in lines {
            input.extend_from_slice(line.to_string().as_bytes());
            input.push(b'\n');
        }
        ClaudeStreamClient::new(Cursor::new(input), Vec::new())
    }

    fn client_with_raw_input(input: &str) -> ClaudeStreamClient<Cursor<Vec<u8>>, Vec<u8>> {
        ClaudeStreamClient::new(Cursor::new(input.as_bytes().to_vec()), Vec::new())
    }

    fn written_messages(writer: &[u8]) -> Vec<Value> {
        writer
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| serde_json::from_slice(line).expect("written JSON"))
            .collect()
    }

    struct RecordingHandler {
        requests: Vec<ClaudePermissionRequest>,
        decision: ClaudePermissionDecision,
    }

    impl RecordingHandler {
        fn new(decision: ClaudePermissionDecision) -> Self {
            Self {
                requests: Vec::new(),
                decision,
            }
        }
    }

    impl ClaudeControlHandler for RecordingHandler {
        fn can_use_tool(&mut self, request: &ClaudePermissionRequest) -> ClaudePermissionDecision {
            self.requests.push(request.clone());
            self.decision.clone()
        }
    }

    fn system_init() -> Value {
        json!({
            "type": "system",
            "subtype": "init",
            "session_id": "session-1",
            "model": "claude-test",
            "cwd": "/work/project",
            "tools": ["Bash", "Read"]
        })
    }

    fn assistant(content: Value) -> Value {
        json!({
            "type": "assistant",
            "message": {
                "id": "msg-1",
                "role": "assistant",
                "model": "claude-test",
                "content": content,
                "usage": { "input_tokens": 12, "output_tokens": 3 }
            },
            "parent_tool_use_id": null,
            "session_id": "session-1"
        })
    }

    #[test]
    fn run_turn_streams_assistant_frames_and_parses_the_result() {
        let mut client = scripted(&[
            system_init(),
            assistant(json!([{ "type": "text", "text": "Hel" }])),
            assistant(json!([{ "type": "text", "text": "lo" }])),
            assistant(json!([
                { "type": "thinking", "thinking": "Plan the answer" },
                {
                    "type": "tool_use",
                    "id": "toolu-1",
                    "name": "Read",
                    "input": { "file_path": "/work/project/README.md" }
                }
            ])),
            json!({
                "type": "result",
                "subtype": "success",
                "is_error": false,
                "result": "Hello",
                "session_id": "session-1",
                "total_cost_usd": 0.0123,
                "duration_ms": 1200,
                "duration_api_ms": 900,
                "num_turns": 2,
                "usage": { "input_tokens": 40, "output_tokens": 10 },
                "modelUsage": { "claude-test": { "inputTokens": 40, "outputTokens": 10 } }
            }),
        ]);
        let mut events = Vec::new();

        let result = client
            .run_turn(
                "Explain the change",
                &mut RecordingHandler::new(ClaudePermissionDecision::allow()),
                &mut |frame| events.push(frame.clone()),
            )
            .expect("turn result");

        assert!(result.is_success());
        assert_eq!(result.subtype, "success");
        assert_eq!(result.result.as_deref(), Some("Hello"));
        assert_eq!(result.total_cost_usd, Some(0.0123));
        assert_eq!(result.duration_ms, Some(1200));
        assert_eq!(result.num_turns, Some(2));
        assert_eq!(
            result.usage.as_ref().and_then(|usage| usage.output_tokens),
            Some(10)
        );

        assert_eq!(events.len(), 5);
        let ClaudeStreamFrame::System(system) = &events[0] else {
            panic!("expected a system frame");
        };
        assert_eq!(system.subtype, "init");
        assert_eq!(system.session_id.as_deref(), Some("session-1"));
        assert_eq!(system.tools, ["Bash", "Read"]);

        let assistant_text: Vec<String> = events
            .iter()
            .filter_map(|event| match event {
                ClaudeStreamFrame::Assistant(assistant) => Some(assistant.text()),
                _ => None,
            })
            .collect();
        assert_eq!(assistant_text, ["Hel", "lo", ""]);

        let ClaudeStreamFrame::Assistant(assistant) = &events[3] else {
            panic!("expected an assistant frame");
        };
        assert_eq!(assistant.thinking(), "Plan the answer");
        assert_eq!(
            assistant.blocks[1],
            ClaudeContentBlock::ToolUse {
                id: "toolu-1".to_owned(),
                name: "Read".to_owned(),
                input: json!({ "file_path": "/work/project/README.md" })
            }
        );
        assert_eq!(
            assistant
                .usage
                .as_ref()
                .and_then(|usage| usage.input_tokens),
            Some(12)
        );

        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 1);
        assert_eq!(
            messages[0],
            json!({
                "type": "user",
                "message": {
                    "role": "user",
                    "content": [{ "type": "text", "text": "Explain the change" }]
                }
            })
        );
    }

    #[test]
    fn run_turn_answers_a_can_use_tool_request_and_keeps_reading() {
        let mut client = scripted(&[
            system_init(),
            assistant(json!([{
                "type": "tool_use",
                "id": "toolu-1",
                "name": "Bash",
                "input": { "command": "ls" }
            }])),
            json!({
                "type": "control_request",
                "request_id": "req-7",
                "request": {
                    "subtype": "can_use_tool",
                    "tool_name": "Bash",
                    "input": { "command": "ls" },
                    "permission_suggestions": [{ "type": "addRules", "rules": [] }],
                    "blocked_path": null
                }
            }),
            json!({
                "type": "result",
                "subtype": "success",
                "is_error": false,
                "result": "done",
                "session_id": "session-1"
            }),
        ]);
        let mut handler =
            RecordingHandler::new(ClaudePermissionDecision::allow_with_input(json!({
                "command": "ls -la"
            })));
        let mut events = Vec::new();

        let result = client
            .run_turn("List files", &mut handler, &mut |frame| {
                events.push(frame.clone())
            })
            .expect("turn result");
        assert!(result.is_success());

        assert_eq!(handler.requests.len(), 1);
        let request = &handler.requests[0];
        assert_eq!(request.request_id, "req-7");
        assert_eq!(request.tool_name, "Bash");
        assert_eq!(request.input, json!({ "command": "ls" }));
        assert_eq!(request.permission_suggestions.len(), 1);
        assert_eq!(request.blocked_path, None);

        assert!(matches!(events[2], ClaudeStreamFrame::ControlRequest(_)));
        assert!(matches!(events[3], ClaudeStreamFrame::Result(_)));

        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0]["type"], "user");
        assert_eq!(
            messages[1],
            json!({
                "type": "control_response",
                "response": {
                    "subtype": "success",
                    "request_id": "req-7",
                    "response": {
                        "behavior": "allow",
                        "updatedInput": { "command": "ls -la" }
                    }
                }
            })
        );
    }

    #[test]
    fn run_turn_answers_a_denied_tool_request() {
        let mut client = scripted(&[
            json!({
                "type": "control_request",
                "request_id": "req-9",
                "request": {
                    "subtype": "can_use_tool",
                    "tool_name": "Bash",
                    "input": { "command": "rm -rf /" }
                }
            }),
            json!({ "type": "result", "subtype": "success", "is_error": false }),
        ]);
        let mut handler = RecordingHandler::new(ClaudePermissionDecision::deny("not allowed"));

        client
            .run_turn("Delete everything", &mut handler, &mut |_| {})
            .expect("turn result");

        let messages = written_messages(client.writer());
        assert_eq!(
            messages[1],
            json!({
                "type": "control_response",
                "response": {
                    "subtype": "success",
                    "request_id": "req-9",
                    "response": {
                        "behavior": "deny",
                        "message": "not allowed"
                    }
                }
            })
        );
    }

    #[test]
    fn interrupt_sends_correlated_control_requests_and_parses_responses() {
        let mut client = scripted(&[]);
        assert_eq!(client.interrupt().expect("interrupt"), "req-1");
        assert_eq!(client.interrupt().expect("interrupt"), "req-2");

        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 2);
        assert_eq!(
            messages[0],
            json!({
                "type": "control_request",
                "request_id": "req-1",
                "request": { "subtype": "interrupt" }
            })
        );
        assert_eq!(messages[1]["request_id"], "req-2");

        let mut response_client = scripted(&[json!({
            "type": "control_response",
            "response": { "subtype": "success", "request_id": "req-1", "response": {} }
        })]);
        let frame = response_client.next_frame().expect("control response");
        match frame {
            ClaudeStreamFrame::ControlResponse(response) => {
                assert!(response.is_success());
                assert_eq!(response.request_id.as_deref(), Some("req-1"));
            }
            other => panic!("expected a control response, got {other:?}"),
        }
    }

    #[test]
    fn control_response_without_subtype_is_rejected() {
        let mut client = scripted(&[json!({
            "type": "control_response",
            "response": { "request_id": "req-1", "response": {} }
        })]);
        match client.next_frame() {
            Err(ClaudeStreamError::InvalidMessage(message)) => {
                assert!(message.contains("subtype"), "{message}");
            }
            other => panic!("expected a missing-subtype error, got {other:?}"),
        }
    }

    #[test]
    fn protocol_args_enable_stdio_permission_prompting() {
        assert!(
            CLAUDE_STREAM_PROTOCOL_ARGS.contains(&"--permission-prompt-tool=stdio"),
            "{CLAUDE_STREAM_PROTOCOL_ARGS:?}"
        );
    }

    #[test]
    fn run_turn_returns_error_results_with_usage_and_messages() {
        let mut client = scripted(&[
            system_init(),
            json!({
                "type": "result",
                "subtype": "error_max_turns",
                "is_error": true,
                "result": "Reached the turn limit",
                "session_id": "session-1",
                "num_turns": 3,
                "total_cost_usd": 0.02,
                "usage": { "input_tokens": 100, "output_tokens": 25 },
                "errors": ["max turns exceeded"]
            }),
        ]);
        let mut events = Vec::new();

        let result = client
            .run_turn(
                "Keep going",
                &mut RecordingHandler::new(ClaudePermissionDecision::allow()),
                &mut |frame| events.push(frame.clone()),
            )
            .expect("turn result");

        assert!(!result.is_success());
        assert!(result.is_error);
        assert_eq!(result.subtype, "error_max_turns");
        assert_eq!(result.result.as_deref(), Some("Reached the turn limit"));
        assert_eq!(result.errors, ["max turns exceeded"]);
        assert_eq!(result.num_turns, Some(3));
        assert_eq!(
            result.usage.as_ref().and_then(|usage| usage.input_tokens),
            Some(100)
        );
        assert!(matches!(events.last(), Some(ClaudeStreamFrame::Result(_))));
    }

    #[test]
    fn malformed_lines_and_early_close_are_typed_errors() {
        let mut malformed = client_with_raw_input("{\"type\":\"assistant\"\n");
        match malformed.next_frame() {
            Err(ClaudeStreamError::MalformedJson { line, .. }) => {
                assert_eq!(line, "{\"type\":\"assistant\"");
            }
            other => panic!("expected a malformed JSON error, got {other:?}"),
        }

        let mut closed = scripted(&[]);
        assert!(matches!(
            closed.next_frame(),
            Err(ClaudeStreamError::Closed)
        ));
    }
}
