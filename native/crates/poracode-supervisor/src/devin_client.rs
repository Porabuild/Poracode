//! Devin `acp` JSONL client (performance-plan Phase 6.5).
//!
//! Devin's structured runtime is its ACP server, `devin acp`: newline-delimited
//! JSON-RPC 2.0 over stdio. This client owns the handshake
//! (`initialize`/`session/new`), id-correlated requests, and the turn stream
//! the supervisor needs (`session/prompt` with `session/update`
//! notifications). It works over any [`Read`]/[`Write`] pair and uses only
//! `serde_json` and `std` — no additional dependency.
//!
//! Vendor payloads are normalized here: assistant and thought chunks become
//! text and reasoning deltas, `tool_call`/`tool_call_update` notifications
//! become [`DevinToolCallUpdate`]s with parsed text content and locations, the
//! prompt response's `stopReason` settles the turn, and a JSON-RPC error is
//! both dispatched as [`DevinEvent::Error`] and returned as
//! [`DevinClientError::Rpc`]. Unknown `sessionUpdate` kinds and unrelated
//! notifications still reach the caller so additive Devin builds cannot abort
//! a turn. Agent-initiated requests are answered `-32601` so the host never
//! waits on a wedged client.

use std::collections::VecDeque;
use std::fmt;
use std::io::{self, BufReader, Read, Write};

use crate::acp_client::ContentBlock;
use serde_json::{Value, json};

/// ACP protocol version this Devin client implements.
pub const DEVIN_PROTOCOL_VERSION: u32 = 1;

/// Inputs for one `session/new`.
#[derive(Clone)]
pub struct DevinStartSession {
    /// Working directory the session runs in.
    pub cwd: String,
    /// MCP servers negotiated for this session, kept in ACP shape.
    pub mcp_servers: Vec<Value>,
    /// Optional `_meta` object forwarded with the request.
    pub meta: Option<Value>,
}

impl DevinStartSession {
    /// A session in `cwd` with no MCP servers.
    pub fn new(cwd: impl Into<String>) -> Self {
        Self {
            cwd: cwd.into(),
            mcp_servers: Vec::new(),
            meta: None,
        }
    }
}

/// Validated `initialize` result.
#[derive(Clone, Debug, PartialEq)]
pub struct DevinInitialize {
    /// Negotiated protocol version.
    pub protocol_version: u32,
    /// Agent name, when reported.
    pub agent_name: Option<String>,
    /// Agent version, when reported.
    pub agent_version: Option<String>,
    /// Whether `session/load` is advertised.
    pub load_session: bool,
    /// Whether `session/resume` is advertised.
    pub supports_resume: bool,
    /// Raw result object.
    pub raw: Value,
}

/// One `session/new` result.
#[derive(Clone, Debug, PartialEq)]
pub struct DevinSession {
    /// Host session id.
    pub session_id: String,
    /// Result `_meta`, when reported.
    pub meta: Option<Value>,
    /// Raw result object.
    pub raw: Value,
}

/// Phase of a Devin tool-call notification.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DevinToolCallPhase {
    /// The call opened (`tool_call`).
    Started,
    /// A later revision (`tool_call_update`).
    Updated,
}

/// One normalized `tool_call` or `tool_call_update` notification.
#[derive(Clone, Debug, PartialEq)]
pub struct DevinToolCallUpdate {
    /// Lifecycle phase.
    pub phase: DevinToolCallPhase,
    /// Provider tool-call id.
    pub tool_call_id: String,
    /// Human-readable title.
    pub title: Option<String>,
    /// Provider tool kind (`read`, `edit`, `execute`, ...).
    pub kind: Option<String>,
    /// Provider status word, verbatim (`in_progress`, `completed`, ...).
    pub status: Option<String>,
    /// Model-authored arguments, verbatim.
    pub raw_input: Option<Value>,
    /// Concatenated text content reported by the call.
    pub content_text: Option<String>,
    /// Paths the call touched.
    pub locations: Vec<String>,
    /// Raw update object.
    pub raw: Value,
}

impl DevinToolCallUpdate {
    /// Whether the provider marked this call terminal.
    pub fn is_terminal(&self) -> bool {
        matches!(
            self.status.as_deref(),
            Some("completed" | "failed" | "cancelled")
        )
    }
}

/// Turn state derived from the prompt response's `stopReason`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DevinTurnStatus {
    /// `end_turn`.
    Completed,
    /// `cancelled` (a Stop).
    Cancelled,
    /// `refusal`.
    Refused,
    /// A stop reason this client does not model yet.
    Other(String),
}

/// One settled `session/prompt` response.
#[derive(Clone, Debug, PartialEq)]
pub struct DevinTurnCompletion {
    /// Why the turn stopped.
    pub stop_reason: String,
    /// Canonical turn status.
    pub status: DevinTurnStatus,
    /// Response `_meta`, when reported.
    pub meta: Option<Value>,
    /// Raw response object.
    pub raw: Value,
}

/// A JSON-RPC error received while a prompt was running.
#[derive(Clone, Debug, PartialEq)]
pub struct DevinStreamError {
    /// JSON-RPC error code.
    pub code: i64,
    /// Provider error message.
    pub message: String,
    /// Structured error data.
    pub data: Option<Value>,
    /// Raw error object.
    pub raw: Value,
}

/// One normalized Devin event.
///
/// `ToolCall` and `TurnCompleted` are boxed so the enum stays small on the
/// read path.
#[derive(Clone, Debug, PartialEq)]
pub enum DevinEvent {
    /// Visible assistant text.
    TextDelta {
        /// Appended text.
        text: String,
        /// Raw update object.
        raw: Value,
    },
    /// Assistant reasoning text.
    ReasoningDelta {
        /// Appended reasoning text.
        text: String,
        /// Raw update object.
        raw: Value,
    },
    /// A `tool_call` or `tool_call_update` notification.
    ToolCall(Box<DevinToolCallUpdate>),
    /// The `session/prompt` response settled the turn.
    TurnCompleted(Box<DevinTurnCompletion>),
    /// A JSON-RPC error that ended the prompt.
    Error(Box<DevinStreamError>),
    /// An agent-initiated request, already answered.
    ServerRequest {
        /// JSON-RPC id to answer.
        id: Value,
        /// Requested method.
        method: String,
        /// Request params.
        params: Value,
        /// Raw frame object.
        raw: Value,
    },
    /// A `session/update` kind this client does not normalize yet.
    SessionUpdate {
        /// `sessionUpdate` kind.
        kind: String,
        /// Raw update object.
        raw: Value,
    },
    /// A notification this client does not model yet.
    Notification {
        /// JSON-RPC method.
        method: String,
        /// Notification params.
        params: Value,
    },
}

/// A structured Devin JSON-RPC error.
#[derive(Debug)]
pub struct DevinRpcError {
    /// Method that failed.
    pub method: String,
    /// JSON-RPC error code.
    pub code: i64,
    /// Provider error message.
    pub message: String,
    /// Structured error data.
    pub data: Option<Value>,
}

/// Why a Devin JSONL call failed.
#[derive(Debug)]
pub enum DevinClientError {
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
    /// The agent rejected a request.
    Rpc(Box<DevinRpcError>),
    /// The agent negotiated a protocol version this client does not implement.
    UnsupportedProtocolVersion {
        /// Version this client implements.
        supported: u32,
        /// Version the agent reported.
        received: u32,
    },
    /// The stream ended before the prompt settled.
    Closed,
}

impl fmt::Display for DevinClientError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(f, "Devin JSONL transport error: {error}"),
            Self::MalformedJson { message, .. } => {
                write!(f, "malformed Devin JSONL line: {message}")
            }
            Self::InvalidMessage(message) => write!(f, "invalid Devin message: {message}"),
            Self::Rpc(error) => write!(
                f,
                "Devin {} failed ({}): {}",
                error.method, error.code, error.message
            ),
            Self::UnsupportedProtocolVersion {
                supported,
                received,
            } => write!(
                f,
                "Devin protocol version {received} is incompatible with supported version {supported}"
            ),
            Self::Closed => write!(f, "Devin closed the JSONL stream"),
        }
    }
}

impl std::error::Error for DevinClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(error) => Some(error),
            _ => None,
        }
    }
}

impl From<io::Error> for DevinClientError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

/// A served request this client refuses to answer with a result.
#[derive(Clone, Debug, PartialEq)]
pub struct DevinRequestError {
    /// JSON-RPC error code.
    pub code: i64,
    /// What the agent is told.
    pub message: String,
}

/// Answers a request the agent makes of this client; `None` for a method it
/// does not serve.
pub type DevinRequestHandler =
    Box<dyn FnMut(&str, &Value) -> Option<Result<Value, DevinRequestError>> + Send>;

/// A blocking Devin JSONL client over a [`Read`]/[`Write`] pair.
pub struct DevinClient<R, W> {
    reader: BufReader<R>,
    writer: W,
    next_id: u64,
    request_handler: Option<DevinRequestHandler>,
    capability_meta: Option<Value>,
    oob_waiters: crate::json_lines::OobResponseWaiters,
    /// Notifications read while a request waited for its response.
    held: VecDeque<Value>,
}

impl<R: Read, W: Write> DevinClient<R, W> {
    /// Build a client over the agent's stdout/stdin (or any test pipe).
    pub fn new(reader: R, writer: W) -> Self {
        Self {
            reader: BufReader::new(reader),
            writer,
            next_id: 1,
            request_handler: None,
            capability_meta: None,
            oob_waiters: Default::default(),
            held: VecDeque::new(),
        }
    }

    /// Responses to requests written outside this client, keyed by request id.
    pub fn oob_waiters(&self) -> crate::json_lines::OobResponseWaiters {
        std::sync::Arc::clone(&self.oob_waiters)
    }

    /// Serve the agent's own requests; without this every one is refused.
    pub fn set_request_handler(&mut self, handler: DevinRequestHandler) {
        self.request_handler = Some(handler);
    }

    /// Vendor capabilities to advertise in `clientCapabilities._meta`; set
    /// before [`Self::initialize`], and only for what the handler serves.
    pub fn set_capability_meta(&mut self, meta: Value) {
        self.capability_meta = Some(meta);
    }

    /// The writer side, for tests and diagnostics.
    pub fn writer(&self) -> &W {
        &self.writer
    }

    /// Run the ACP handshake, advertising no filesystem or terminal support.
    /// Devin sends sub-agent metadata and streaming message ids only to a
    /// client that asks for them, so those vendor flags are advertised.
    pub fn initialize(
        &mut self,
        client_name: &str,
        client_version: &str,
    ) -> Result<DevinInitialize, DevinClientError> {
        if client_name.trim().is_empty() || client_version.trim().is_empty() {
            return Err(invalid("Devin client name and version must not be empty"));
        }
        let mut capabilities = json!({
            "fs": { "readTextFile": false, "writeTextFile": false },
            "terminal": false,
            "elicitation": { "form": {}, "url": {} },
            "_meta": {
                "cognition.ai/subagentSupport": true,
                "cognition.ai/partialContent": true,
                "cognition.ai/messageGrouping": true
            }
        });
        for (key, value) in self
            .capability_meta
            .iter()
            .filter_map(Value::as_object)
            .flatten()
        {
            capabilities["_meta"][key] = value.clone();
        }
        let result = self.request(
            "initialize",
            json!({
                "protocolVersion": DEVIN_PROTOCOL_VERSION,
                "clientCapabilities": capabilities,
                "clientInfo": { "name": client_name, "version": client_version }
            }),
        )?;
        let protocol_version = result
            .get("protocolVersion")
            .and_then(Value::as_u64)
            .and_then(|version| u32::try_from(version).ok())
            .ok_or_else(|| invalid("Devin initialize response is missing protocolVersion"))?;
        if protocol_version != DEVIN_PROTOCOL_VERSION {
            return Err(DevinClientError::UnsupportedProtocolVersion {
                supported: DEVIN_PROTOCOL_VERSION,
                received: protocol_version,
            });
        }
        let agent = result.get("agentInfo").and_then(Value::as_object);
        let capabilities = result.get("agentCapabilities").and_then(Value::as_object);
        let load_session = capabilities
            .and_then(|caps| caps.get("loadSession"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let supports_resume = capabilities
            .and_then(|caps| caps.get("sessionCapabilities"))
            .and_then(Value::as_object)
            .and_then(|session_caps| session_caps.get("resume"))
            .is_some_and(|resume| !resume.is_null());
        Ok(DevinInitialize {
            protocol_version,
            agent_name: agent
                .and_then(|agent| agent.get("name"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            agent_version: agent
                .and_then(|agent| agent.get("version"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            load_session,
            supports_resume,
            raw: result,
        })
    }

    /// Open a new session and return its id.
    pub fn start_session(
        &mut self,
        request: &DevinStartSession,
    ) -> Result<DevinSession, DevinClientError> {
        if request.cwd.trim().is_empty() {
            return Err(invalid("Devin session cwd must not be empty"));
        }
        let mut params = json!({
            "cwd": request.cwd,
            "mcpServers": request.mcp_servers
        });
        if let Some(meta) = &request.meta {
            params["_meta"] = meta.clone();
        }
        let result = self.request("session/new", params)?;
        let session_id = result
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| invalid("Devin session/new did not return a session id"))?;
        Ok(DevinSession {
            session_id: session_id.to_owned(),
            meta: result.get("_meta").cloned(),
            raw: result,
        })
    }

    /// Load an existing Devin ACP session (`session/load`).
    pub fn load_session(
        &mut self,
        session_id: &str,
        request: &DevinStartSession,
    ) -> Result<DevinSession, DevinClientError> {
        self.load_session_with_updates(session_id, request, &mut |_| {})
    }

    /// Load an existing Devin ACP session (`session/load`) while streaming
    /// historical `session/update` replay notifications to `on_event`.
    pub fn load_session_with_updates(
        &mut self,
        session_id: &str,
        request: &DevinStartSession,
        on_event: &mut dyn FnMut(&DevinEvent),
    ) -> Result<DevinSession, DevinClientError> {
        self.open_existing_session("session/load", session_id, request, on_event)
    }

    /// Resume an existing Devin ACP session (`session/resume`).
    pub fn resume_session(
        &mut self,
        session_id: &str,
        request: &DevinStartSession,
    ) -> Result<DevinSession, DevinClientError> {
        self.resume_session_with_updates(session_id, request, &mut |_| {})
    }

    /// Resume an existing Devin ACP session (`session/resume`) while
    /// streaming `session/update` notifications to `on_event`.
    pub fn resume_session_with_updates(
        &mut self,
        session_id: &str,
        request: &DevinStartSession,
        on_event: &mut dyn FnMut(&DevinEvent),
    ) -> Result<DevinSession, DevinClientError> {
        self.open_existing_session("session/resume", session_id, request, on_event)
    }

    /// Set an advertised session configuration option.
    pub fn set_config_option(
        &mut self,
        session_id: &str,
        config_id: &str,
        value: &str,
    ) -> Result<Value, DevinClientError> {
        ensure_session_id(session_id)?;
        self.request(
            "session/set_config_option",
            json!({"sessionId": session_id, "configId": config_id, "value": value}),
        )
    }

    /// Close an open Devin ACP session (`session/close`).
    pub fn close_session(&mut self, session_id: &str) -> Result<(), DevinClientError> {
        ensure_session_id(session_id)?;
        self.request("session/close", json!({ "sessionId": session_id }))?;
        Ok(())
    }

    fn open_existing_session(
        &mut self,
        method: &str,
        session_id: &str,
        request: &DevinStartSession,
        on_event: &mut dyn FnMut(&DevinEvent),
    ) -> Result<DevinSession, DevinClientError> {
        ensure_session_id(session_id)?;
        if request.cwd.trim().is_empty() {
            return Err(invalid("Devin session cwd must not be empty"));
        }
        let mut params = json!({
            "sessionId": session_id,
            "cwd": request.cwd,
            "mcpServers": request.mcp_servers
        });
        if let Some(meta) = &request.meta {
            params["_meta"] = meta.clone();
        }
        let id = self.reserve_id()?;
        self.send_message(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        }))?;
        let result = loop {
            let raw = self.read_message()?;
            match classify_frame(&raw)? {
                DevinFrame::Response {
                    id: response_id,
                    result,
                    error,
                } => {
                    if !response_matches(response_id, id) {
                        if self.deliver_oob(response_id, result, error) {
                            continue;
                        }
                        return Err(invalid(format!(
                            "unexpected Devin response id {response_id}, expected {id}"
                        )));
                    }
                    if let Some(error) = error {
                        return Err(parse_rpc_error(method, error));
                    }
                    break result
                        .cloned()
                        .ok_or_else(|| invalid(format!("{method} response carries no result")))?;
                }
                DevinFrame::Notification {
                    method: notif_method,
                    params: notif_params,
                } => {
                    if notif_method == "session/update" {
                        if belongs_to_session(&notif_params, session_id) {
                            for event in parse_session_update(&notif_params)? {
                                on_event(&event);
                            }
                        }
                        continue;
                    }
                    on_event(&DevinEvent::Notification {
                        method: notif_method.to_owned(),
                        params: notif_params,
                    });
                }
                DevinFrame::ServerRequest {
                    id: request_id,
                    method: request_method,
                    params: request_params,
                } => {
                    self.answer_agent_request(&request_id, request_method, &request_params)?;
                    on_event(&DevinEvent::ServerRequest {
                        id: request_id,
                        method: request_method.to_owned(),
                        params: request_params,
                        raw: raw.clone(),
                    });
                }
                DevinFrame::Unknown => {}
            }
        };
        let resolved_id = match result.get("sessionId") {
            Some(value) => value
                .as_str()
                .filter(|resolved| !resolved.is_empty())
                .ok_or_else(|| invalid(format!("Devin {method} returned an empty sessionId")))?
                .to_owned(),
            None => session_id.to_owned(),
        };
        Ok(DevinSession {
            session_id: resolved_id,
            meta: result.get("_meta").cloned(),
            raw: result,
        })
    }

    /// Send one prompt and stream its events to `on_event` until the agent
    /// returns the prompt response.
    pub fn send_prompt(
        &mut self,
        session_id: &str,
        prompt: &str,
        on_event: &mut dyn FnMut(&DevinEvent),
    ) -> Result<DevinTurnCompletion, DevinClientError> {
        if prompt.trim().is_empty() {
            return Err(invalid("Devin prompt must not be empty"));
        }
        let content = [ContentBlock::Text {
            text: prompt.to_owned(),
        }];
        self.send_prompt_content(session_id, &content, on_event, &mut || {})
    }

    /// [`Self::send_prompt`] for prepared content blocks. `on_sent` runs once
    /// the request is written, so a later write cannot precede it.
    pub fn send_prompt_content(
        &mut self,
        session_id: &str,
        content: &[ContentBlock],
        on_event: &mut dyn FnMut(&DevinEvent),
        on_sent: &mut dyn FnMut(),
    ) -> Result<DevinTurnCompletion, DevinClientError> {
        ensure_session_id(session_id)?;
        if content.is_empty() {
            return Err(invalid("Devin prompt must not be empty"));
        }
        let request_id = self.reserve_id()?;
        self.send_message(&json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "method": "session/prompt",
            "params": { "sessionId": session_id, "prompt": content }
        }))?;
        on_sent();
        match self.await_prompt(&request_id.to_string(), session_id, on_event)? {
            Ok(result) => completed_prompt(&result, on_event),
            Err(error) => {
                let stream_error = parse_stream_error(&error);
                on_event(&DevinEvent::Error(Box::new(stream_error)));
                Err(parse_rpc_error("session/prompt", &error))
            }
        }
    }

    /// Wait for the answer to a `session/prompt` written outside this client,
    /// streaming what the agent sends meanwhile. Remove its waiter first. A
    /// refusal is returned without an error event: the caller may resend.
    pub fn session_prompt_reply(
        &mut self,
        session_id: &str,
        request_id: &str,
        on_event: &mut dyn FnMut(&DevinEvent),
    ) -> Result<DevinTurnCompletion, DevinClientError> {
        match self.await_prompt(request_id, session_id, on_event)? {
            Ok(result) => completed_prompt(&result, on_event),
            Err(error) => Err(parse_rpc_error("session/prompt", &error)),
        }
    }

    /// Whether a message is waiting that [`Self::pump_idle`] can handle
    /// without reading from the transport.
    pub fn has_buffered_input(&self) -> bool {
        !self.held.is_empty() || self.reader.buffer().contains(&b'\n')
    }

    /// Takes the settings updates that arrived while a request waited, for a
    /// caller whose response is newer than they are. Other notifications stay.
    pub fn take_held_settings(&mut self, session_id: &str) -> Vec<DevinEvent> {
        let mut settings = Vec::new();
        self.held.retain(|frame| {
            let update = &frame["params"]["update"];
            match update["sessionUpdate"].as_str() {
                Some(kind @ ("config_option_update" | "current_mode_update"))
                    if frame["method"] == "session/update"
                        && belongs_to_session(&frame["params"], session_id) =>
                {
                    settings.push(DevinEvent::SessionUpdate {
                        kind: kind.to_owned(),
                        raw: update.clone(),
                    });
                    false
                }
                _ => true,
            }
        });
        settings
    }

    /// Handle one line the agent sent while no prompt was in flight: a session
    /// update, one of its own requests, or the answer to a request written
    /// outside this client. Call it once there is something to read. False once
    /// the agent has closed the stream.
    pub fn pump_idle(
        &mut self,
        session_id: &str,
        on_event: &mut dyn FnMut(&DevinEvent),
    ) -> Result<bool, DevinClientError> {
        use crate::json_lines::ObjectLine;
        if let Some(raw) = self.held.pop_front() {
            self.handle_frame(classify_frame(&raw)?, &raw, session_id, on_event)?;
            return Ok(true);
        }
        let line = crate::json_lines::read_object_line(&mut self.reader, |line, message| {
            DevinClientError::MalformedJson { line, message }
        })?;
        match line {
            ObjectLine::Object(raw) => {
                match classify_frame(&raw)? {
                    DevinFrame::Response { id, result, error } => {
                        self.deliver_oob(id, result, error);
                    }
                    frame => self.handle_frame(frame, &raw, session_id, on_event)?,
                }
                Ok(true)
            }
            ObjectLine::Skipped => Ok(true),
            ObjectLine::Closed => Ok(false),
        }
    }

    /// A message from the agent that is not a response.
    fn handle_frame(
        &mut self,
        frame: DevinFrame<'_>,
        raw: &Value,
        session_id: &str,
        on_event: &mut dyn FnMut(&DevinEvent),
    ) -> Result<(), DevinClientError> {
        match frame {
            DevinFrame::Notification { method, params } => {
                if method == "session/update" {
                    if belongs_to_session(&params, session_id) {
                        for event in parse_session_update(&params)? {
                            on_event(&event);
                        }
                    }
                } else {
                    on_event(&DevinEvent::Notification {
                        method: method.to_owned(),
                        params,
                    });
                }
            }
            DevinFrame::ServerRequest { id, method, params } => {
                self.answer_agent_request(&id, method, &params)?;
                on_event(&DevinEvent::ServerRequest {
                    id,
                    method: method.to_owned(),
                    params,
                    raw: raw.clone(),
                });
            }
            DevinFrame::Response { .. } | DevinFrame::Unknown => {}
        }
        Ok(())
    }

    /// Reads until the prompt `request_id` is answered: the inner result is
    /// the response's `result` or `error` member.
    fn await_prompt(
        &mut self,
        request_id: &str,
        session_id: &str,
        on_event: &mut dyn FnMut(&DevinEvent),
    ) -> Result<Result<Value, Value>, DevinClientError> {
        // What the agent said before this prompt comes first.
        while let Some(raw) = self.held.pop_front() {
            self.handle_frame(classify_frame(&raw)?, &raw, session_id, on_event)?;
        }
        loop {
            let raw = self.read_message()?;
            match classify_frame(&raw)? {
                DevinFrame::Response { id, result, error } => {
                    let expected = id.as_str() == Some(request_id)
                        || id.as_u64().is_some_and(|id| id.to_string() == request_id);
                    if !expected {
                        if self.deliver_oob(id, result, error) {
                            continue;
                        }
                        return Err(invalid(format!(
                            "unexpected Devin response id {id} while awaiting session/prompt"
                        )));
                    }
                    if let Some(error) = error {
                        return Ok(Err(error.clone()));
                    }
                    return result
                        .cloned()
                        .map(Ok)
                        .ok_or_else(|| invalid("session/prompt response carries no result"));
                }
                frame => self.handle_frame(frame, &raw, session_id, on_event)?,
            }
        }
    }

    /// Hands a response to whoever wrote its request outside this client.
    fn deliver_oob(&self, id: &Value, result: Option<&Value>, error: Option<&Value>) -> bool {
        let outcome = match error {
            Some(error) => Err(parse_rpc_error("session/prompt", error).to_string()),
            None => Ok(result.cloned().unwrap_or(Value::Null)),
        };
        crate::json_lines::try_deliver_oob_response(&self.oob_waiters, id, outcome)
    }

    /// Ask the agent to cancel the session's in-flight turn.
    ///
    /// `session/cancel` is a JSON-RPC notification in ACP, so this returns
    /// without waiting for an acknowledgement; the prompt response settles the
    /// turn with `stopReason: "cancelled"`.
    pub fn cancel(&mut self, session_id: &str) -> Result<(), DevinClientError> {
        ensure_session_id(session_id)?;
        self.send_message(&json!({
            "jsonrpc": "2.0",
            "method": "session/cancel",
            "params": { "sessionId": session_id }
        }))
    }

    fn request(&mut self, method: &str, params: Value) -> Result<Value, DevinClientError> {
        let id = self.reserve_id()?;
        self.send_message(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        }))?;
        loop {
            let raw = self.read_message()?;
            match classify_frame(&raw)? {
                DevinFrame::Response {
                    id: response_id,
                    result,
                    error,
                } => {
                    if !response_matches(response_id, id) {
                        if self.deliver_oob(response_id, result, error) {
                            continue;
                        }
                        return Err(invalid(format!(
                            "unexpected Devin response id {response_id}, expected {id}"
                        )));
                    }
                    if let Some(error) = error {
                        return Err(parse_rpc_error(method, error));
                    }
                    return result
                        .cloned()
                        .ok_or_else(|| invalid(format!("{method} response carries no result")));
                }
                DevinFrame::ServerRequest {
                    id: request_id,
                    method: request_method,
                    params,
                } => {
                    self.answer_agent_request(&request_id, request_method, &params)?;
                }
                DevinFrame::Notification { .. } => self.held.push_back(raw),
                DevinFrame::Unknown => {}
            }
        }
    }

    fn answer_agent_request(
        &mut self,
        id: &Value,
        method: &str,
        params: &Value,
    ) -> Result<(), DevinClientError> {
        let handler = self.request_handler.as_mut();
        let message = match handler.and_then(|handler| handler(method, params)) {
            Some(Ok(result)) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
            Some(Err(error)) => json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": error.code, "message": error.message }
            }),
            None => json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": format!("Unknown method: {method}") }
            }),
        };
        self.send_message(&message)
    }

    fn read_message(&mut self) -> Result<Value, DevinClientError> {
        crate::json_lines::read_message(
            &mut self.reader,
            DevinClientError::Closed,
            |line, message| DevinClientError::MalformedJson { line, message },
        )
    }

    fn reserve_id(&mut self) -> Result<u64, DevinClientError> {
        let id = self.next_id;
        self.next_id = self
            .next_id
            .checked_add(1)
            .ok_or_else(|| invalid("Devin JSON-RPC request id overflow"))?;
        Ok(id)
    }

    fn send_message(&mut self, message: &Value) -> Result<(), DevinClientError> {
        crate::json_lines::write_message(&mut self.writer, message)?;
        Ok(())
    }
}

fn completed_prompt(
    result: &Value,
    on_event: &mut dyn FnMut(&DevinEvent),
) -> Result<DevinTurnCompletion, DevinClientError> {
    let completion = parse_turn_completion(result)?;
    on_event(&DevinEvent::TurnCompleted(Box::new(completion.clone())));
    Ok(completion)
}

fn parse_turn_completion(result: &Value) -> Result<DevinTurnCompletion, DevinClientError> {
    let stop_reason = result
        .get("stopReason")
        .and_then(Value::as_str)
        .filter(|reason| !reason.is_empty())
        .ok_or_else(|| invalid("Devin session/prompt response is missing stopReason"))?
        .to_owned();
    let status = match stop_reason.as_str() {
        "end_turn" => DevinTurnStatus::Completed,
        "cancelled" => DevinTurnStatus::Cancelled,
        "refusal" => DevinTurnStatus::Refused,
        other => DevinTurnStatus::Other(other.to_owned()),
    };
    Ok(DevinTurnCompletion {
        stop_reason,
        status,
        meta: result.get("_meta").cloned(),
        raw: result.clone(),
    })
}

fn parse_session_update(params: &Value) -> Result<Vec<DevinEvent>, DevinClientError> {
    let update = params
        .get("update")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid("session/update is missing the update object"))?;
    let kind = update
        .get("sessionUpdate")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("session/update is missing a string sessionUpdate"))?;
    match kind {
        "agent_message_chunk" => Ok(content_texts(update.get("content"))
            .into_iter()
            .map(|text| DevinEvent::TextDelta {
                text,
                raw: Value::Object(update.clone()),
            })
            .collect()),
        "agent_thought_chunk" => Ok(content_texts(update.get("content"))
            .into_iter()
            .map(|text| DevinEvent::ReasoningDelta {
                text,
                raw: Value::Object(update.clone()),
            })
            .collect()),
        "tool_call" => Ok(vec![DevinEvent::ToolCall(Box::new(parse_tool_call(
            update,
            DevinToolCallPhase::Started,
        )?))]),
        "tool_call_update" => Ok(vec![DevinEvent::ToolCall(Box::new(parse_tool_call(
            update,
            DevinToolCallPhase::Updated,
        )?))]),
        _ => Ok(vec![DevinEvent::SessionUpdate {
            kind: kind.to_owned(),
            raw: Value::Object(update.clone()),
        }]),
    }
}

fn parse_tool_call(
    update: &serde_json::Map<String, Value>,
    phase: DevinToolCallPhase,
) -> Result<DevinToolCallUpdate, DevinClientError> {
    let tool_call_id = update
        .get("toolCallId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| invalid("Devin tool call is missing a toolCallId"))?
        .to_owned();
    let locations = update
        .get("locations")
        .and_then(Value::as_array)
        .map(|locations| {
            locations
                .iter()
                .filter_map(|location| location.get("path").and_then(Value::as_str))
                .filter(|path| !path.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let content_text = {
        let texts = content_texts(update.get("content"));
        (!texts.is_empty()).then(|| texts.join("\n"))
    };
    Ok(DevinToolCallUpdate {
        phase,
        tool_call_id,
        title: update
            .get("title")
            .and_then(Value::as_str)
            .filter(|title| !title.is_empty())
            .map(str::to_owned),
        kind: update
            .get("kind")
            .and_then(Value::as_str)
            .map(str::to_owned),
        status: update
            .get("status")
            .and_then(Value::as_str)
            .map(str::to_owned),
        raw_input: update
            .get("rawInput")
            .filter(|input| !input.is_null())
            .filter(|input| input.as_str() != Some(""))
            .cloned(),
        content_text,
        locations,
        raw: Value::Object(update.clone()),
    })
}

fn content_texts(content: Option<&Value>) -> Vec<String> {
    match content {
        Some(Value::Array(blocks)) => blocks.iter().filter_map(content_text).collect(),
        Some(block) => content_text(block).into_iter().collect(),
        None => Vec::new(),
    }
}

fn content_text(block: &Value) -> Option<String> {
    if let Some(text) = block
        .get("text")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        return Some(text.to_owned());
    }
    block.get("content").and_then(content_text)
}

fn belongs_to_session(params: &Value, session_id: &str) -> bool {
    match params.get("sessionId") {
        None | Some(Value::Null) => true,
        Some(Value::String(id)) => id == session_id,
        Some(_) => false,
    }
}

/// One parsed JSON-RPC frame.
enum DevinFrame<'a> {
    Response {
        id: &'a Value,
        result: Option<&'a Value>,
        error: Option<&'a Value>,
    },
    Notification {
        method: &'a str,
        params: Value,
    },
    ServerRequest {
        id: Value,
        method: &'a str,
        params: Value,
    },
    Unknown,
}

fn classify_frame(raw: &Value) -> Result<DevinFrame<'_>, DevinClientError> {
    let object = raw
        .as_object()
        .ok_or_else(|| invalid("Devin message must be an object"))?;
    if object.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return Ok(DevinFrame::Unknown);
    }
    let params = object
        .get("params")
        .filter(|params| params.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));
    if let Some(method) = object.get("method") {
        let method = method
            .as_str()
            .ok_or_else(|| invalid("Devin method must be a string"))?;
        return match object.get("id") {
            None | Some(Value::Null) => Ok(DevinFrame::Notification { method, params }),
            Some(id) if id.is_number() || id.is_string() => Ok(DevinFrame::ServerRequest {
                id: id.clone(),
                method,
                params,
            }),
            Some(_) => Err(invalid("Devin request id must be a number or string")),
        };
    }
    let Some(id) = object.get("id") else {
        return Ok(DevinFrame::Unknown);
    };
    if !id.is_number() && !id.is_string() {
        return Ok(DevinFrame::Unknown);
    }
    if object.get("result").is_some() || object.get("error").is_some() {
        return Ok(DevinFrame::Response {
            id,
            result: object.get("result"),
            error: object.get("error"),
        });
    }
    Ok(DevinFrame::Unknown)
}

fn response_matches(frame_id: &Value, expected: u64) -> bool {
    match frame_id {
        Value::Number(number) => number.as_u64() == Some(expected),
        Value::String(text) => text == &expected.to_string(),
        _ => false,
    }
}

fn parse_stream_error(error: &Value) -> DevinStreamError {
    DevinStreamError {
        code: error.get("code").and_then(Value::as_i64).unwrap_or(-32603),
        message: error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Devin JSON-RPC error")
            .to_owned(),
        data: error.get("data").cloned(),
        raw: error.clone(),
    }
}

fn parse_rpc_error(method: &str, error: &Value) -> DevinClientError {
    DevinClientError::Rpc(Box::new(DevinRpcError {
        method: method.to_owned(),
        code: error.get("code").and_then(Value::as_i64).unwrap_or(-32603),
        message: error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Devin JSON-RPC error")
            .to_owned(),
        data: error.get("data").cloned(),
    }))
}

fn ensure_session_id(session_id: &str) -> Result<(), DevinClientError> {
    if session_id.trim().is_empty() {
        return Err(invalid("Devin session id must not be empty"));
    }
    Ok(())
}

fn invalid(message: impl Into<String>) -> DevinClientError {
    DevinClientError::InvalidMessage(message.into())
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn scripted(lines: &[Value]) -> DevinClient<Cursor<Vec<u8>>, Vec<u8>> {
        let mut input = Vec::new();
        for line in lines {
            input.extend_from_slice(line.to_string().as_bytes());
            input.push(b'\n');
        }
        DevinClient::new(Cursor::new(input), Vec::new())
    }

    #[test]
    fn a_served_agent_request_is_answered_with_its_result() {
        let mut client = scripted(&[
            json!({"jsonrpc":"2.0","id":7,"method":"session/request_permission",
                "params":{"sessionId":"session-1"}}),
            json!({"jsonrpc":"2.0","id":8,"method":"fs/read_text_file","params":{}}),
            response(1, json!({"stopReason":"end_turn"})),
        ]);
        client.set_request_handler(Box::new(|method, params| {
            (method == "session/request_permission")
                .then(|| Ok(json!({ "asked": params["sessionId"] })))
        }));
        client
            .send_prompt("session-1", "hello", &mut |_| {})
            .expect("prompt");
        let written = written_messages(client.writer());
        assert_eq!(written[1]["id"], 7);
        assert_eq!(written[1]["result"], json!({"asked":"session-1"}));
        assert_eq!(written[2]["error"]["code"], -32601);
    }

    fn client_with_raw_input(input: &str) -> DevinClient<Cursor<Vec<u8>>, Vec<u8>> {
        DevinClient::new(Cursor::new(input.as_bytes().to_vec()), Vec::new())
    }

    fn written_messages(writer: &[u8]) -> Vec<Value> {
        writer
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| serde_json::from_slice(line).expect("written JSON"))
            .collect()
    }

    fn response(id: u64, result: Value) -> Value {
        json!({ "jsonrpc": "2.0", "id": id, "result": result })
    }

    fn update(update: Value) -> Value {
        json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": { "sessionId": "session-1", "update": update }
        })
    }

    fn text_chunk(kind: &str, text: &str) -> Value {
        update(json!({
            "sessionUpdate": kind,
            "content": { "type": "text", "text": text }
        }))
    }

    #[test]
    fn initialize_sends_the_handshake_and_parses_the_agent() {
        let mut client = scripted(&[response(
            1,
            json!({
                "protocolVersion": DEVIN_PROTOCOL_VERSION,
                "agentInfo": { "name": "devin", "version": "3000.11.234" },
                "agentCapabilities": { "loadSession": true }
            }),
        )]);
        let initialize = client.initialize("poracode", "1.0.0").expect("initialize");
        assert_eq!(initialize.protocol_version, DEVIN_PROTOCOL_VERSION);
        assert_eq!(initialize.agent_name.as_deref(), Some("devin"));
        assert_eq!(initialize.agent_version.as_deref(), Some("3000.11.234"));

        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["method"], "initialize");
        assert_eq!(
            messages[0]["params"]["protocolVersion"],
            DEVIN_PROTOCOL_VERSION
        );
        assert_eq!(messages[0]["params"]["clientInfo"]["name"], "poracode");
        assert_eq!(
            messages[0]["params"]["clientCapabilities"]["fs"]["readTextFile"],
            json!(false)
        );
        assert_eq!(
            messages[0]["params"]["clientCapabilities"]["terminal"],
            json!(false)
        );
        assert_eq!(
            messages[0]["params"]["clientCapabilities"]["elicitation"],
            json!({ "form": {}, "url": {} })
        );
        for flag in ["subagentSupport", "partialContent", "messageGrouping"] {
            assert_eq!(
                messages[0]["params"]["clientCapabilities"]["_meta"]
                    [format!("cognition.ai/{flag}")],
                json!(true),
                "{flag}"
            );
        }
    }

    #[test]
    fn initialize_rejects_other_protocol_versions() {
        for version in [0, DEVIN_PROTOCOL_VERSION + 1] {
            let mut client = scripted(&[response(1, json!({ "protocolVersion": version }))]);
            match client.initialize("poracode", "1.0.0") {
                Err(DevinClientError::UnsupportedProtocolVersion {
                    supported,
                    received,
                }) => {
                    assert_eq!(supported, DEVIN_PROTOCOL_VERSION);
                    assert_eq!(received, version);
                }
                other => panic!("expected a protocol-version rejection, got {other:?}"),
            }
        }
    }

    #[test]
    fn start_session_sends_cwd_servers_and_meta() {
        let mut client = scripted(&[response(
            1,
            json!({ "sessionId": "session-1", "_meta": { "modes": [] } }),
        )]);
        let mut request = DevinStartSession::new("/tmp/project");
        request.mcp_servers = vec![json!({ "name": "files", "command": "files-mcp" })];
        request.meta = Some(json!({ "cognition.ai/experimental": true }));

        let session = client.start_session(&request).expect("session/new");

        assert_eq!(session.session_id, "session-1");
        assert_eq!(session.meta, Some(json!({ "modes": [] })));
        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["method"], "session/new");
        assert_eq!(messages[0]["params"]["cwd"], "/tmp/project");
        assert_eq!(messages[0]["params"]["mcpServers"][0]["name"], "files");
        assert_eq!(
            messages[0]["params"]["_meta"],
            json!({ "cognition.ai/experimental": true })
        );
    }

    #[test]
    fn mcp_servers_are_forwarded_on_new_load_and_resume() {
        let mut client = scripted(&[
            response(1, json!({"sessionId":"session-1"})),
            response(2, json!({})),
            response(3, json!({"sessionId":"session-1"})),
        ]);
        let mut request = DevinStartSession::new("/work");
        request.mcp_servers = vec![
            json!({"name":"local", "command":"fixture", "args":[], "env":[]}),
            json!({"type":"http", "name":"remote", "url":"https://example.test/mcp",
                "headers":[{"name":"Authorization", "value":"Bearer fixture"}]}),
            json!({"type":"sse", "name":"stream", "url":"https://example.test/sse",
                "headers":[]}),
        ];
        client.start_session(&request).expect("new");
        client.load_session("session-1", &request).expect("load");
        client
            .resume_session("session-1", &request)
            .expect("resume");
        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 3);
        for (message, method) in
            messages
                .iter()
                .zip(["session/new", "session/load", "session/resume"])
        {
            assert_eq!(message["method"], method);
            assert_eq!(message["params"]["mcpServers"], json!(request.mcp_servers));
        }
    }

    #[test]
    fn start_session_validates_the_cwd_and_response() {
        let mut client = scripted(&[]);
        match client.start_session(&DevinStartSession::new("  ")) {
            Err(DevinClientError::InvalidMessage(message)) => {
                assert!(message.contains("cwd"), "{message}");
            }
            other => panic!("expected an empty-cwd rejection, got {other:?}"),
        }
        assert!(written_messages(client.writer()).is_empty());

        let mut client = scripted(&[response(1, json!({ "modes": [] }))]);
        match client.start_session(&DevinStartSession::new("/tmp/project")) {
            Err(DevinClientError::InvalidMessage(message)) => {
                assert!(message.contains("session id"), "{message}");
            }
            other => panic!("expected a missing-session-id rejection, got {other:?}"),
        }
    }

    #[test]
    fn send_prompt_streams_text_thoughts_tools_and_stop_reason() {
        let mut client = scripted(&[
            text_chunk("agent_message_chunk", "Hel"),
            text_chunk("agent_message_chunk", "lo"),
            text_chunk("agent_thought_chunk", "thinking"),
            update(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "toolu_1",
                "title": "Reading …",
                "kind": "read",
                "rawInput": "",
                "_meta": { "cognition.ai/inferenceToolName": "read" }
            })),
            update(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "toolu_1",
                "status": "in_progress"
            })),
            update(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "toolu_1",
                "title": "Reading notes.txt",
                "status": "completed",
                "locations": [{ "path": "notes.txt" }],
                "content": [{
                    "type": "content",
                    "content": { "type": "text", "text": "5 lines" }
                }]
            })),
            response(
                1,
                json!({ "stopReason": "end_turn", "_meta": { "usage": {} } }),
            ),
        ]);
        let mut seen = Vec::new();

        let completion = client
            .send_prompt("session-1", "Read the notes", &mut |event| {
                seen.push(event.clone());
            })
            .expect("session/prompt");

        assert_eq!(completion.stop_reason, "end_turn");
        assert_eq!(completion.status, DevinTurnStatus::Completed);
        assert_eq!(completion.meta, Some(json!({ "usage": {} })));
        assert!(matches!(
            &seen[0],
            DevinEvent::TextDelta { text, .. } if text == "Hel"
        ));
        assert!(matches!(
            &seen[1],
            DevinEvent::TextDelta { text, .. } if text == "lo"
        ));
        assert!(matches!(
            &seen[2],
            DevinEvent::ReasoningDelta { text, .. } if text == "thinking"
        ));
        match &seen[3] {
            DevinEvent::ToolCall(tool) => {
                assert_eq!(tool.phase, DevinToolCallPhase::Started);
                assert_eq!(tool.tool_call_id, "toolu_1");
                assert_eq!(tool.kind.as_deref(), Some("read"));
                assert!(tool.raw_input.is_none());
                assert!(!tool.is_terminal());
            }
            other => panic!("expected the opening tool call, got {other:?}"),
        }
        match &seen[4] {
            DevinEvent::ToolCall(tool) => {
                assert_eq!(tool.phase, DevinToolCallPhase::Updated);
                assert_eq!(tool.status.as_deref(), Some("in_progress"));
            }
            other => panic!("expected the tool call update, got {other:?}"),
        }
        match &seen[5] {
            DevinEvent::ToolCall(tool) => {
                assert_eq!(tool.status.as_deref(), Some("completed"));
                assert_eq!(tool.title.as_deref(), Some("Reading notes.txt"));
                assert_eq!(tool.locations, vec!["notes.txt".to_owned()]);
                assert_eq!(tool.content_text.as_deref(), Some("5 lines"));
                assert!(tool.is_terminal());
            }
            other => panic!("expected the terminal tool call, got {other:?}"),
        }
        assert!(matches!(
            &seen[6],
            DevinEvent::TurnCompleted(done) if done.stop_reason == "end_turn"
        ));

        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["method"], "session/prompt");
        assert_eq!(messages[0]["params"]["sessionId"], "session-1");
        assert_eq!(messages[0]["params"]["prompt"][0]["type"], "text");
        assert_eq!(messages[0]["params"]["prompt"][0]["text"], "Read the notes");
    }

    #[test]
    fn concurrent_prompt_replies_resolve_in_either_order() {
        let reply = |id: &str| json!({"jsonrpc":"2.0","id":id,"result":{"stopReason":"end_turn","usage":{"totalTokens":12}}});
        let mut client = scripted(&[
            reply("early"),
            response(1, json!({"stopReason":"end_turn"})),
            reply("late"),
        ]);
        let early = steer_waiter(&client, "early");
        client
            .send_prompt("s", "hello", &mut |_| {})
            .expect("prompt");
        assert_eq!(
            early.try_recv().expect("routed").expect("reply")["usage"]["totalTokens"],
            12
        );
        let late = client
            .session_prompt_reply("s", "late", &mut |_| {})
            .expect("late reply");
        assert_eq!(late.raw["usage"]["totalTokens"], 12);
    }

    #[test]
    fn updates_sent_while_a_request_waits_are_kept() {
        let mut client = scripted(&[
            text_chunk("agent_message_chunk", "before"),
            update(json!({"sessionUpdate":"current_mode_update","currentModeId":"bypass"})),
            response(1, json!({"configOptions":[]})),
        ]);
        client
            .set_config_option("session-1", "mode", "ask")
            .expect("set");
        assert!(client.has_buffered_input());
        assert_eq!(client.take_held_settings("session-1").len(), 1);
        let mut seen = Vec::new();
        assert!(
            client
                .pump_idle("session-1", &mut |event| seen.push(event.clone()))
                .expect("held")
        );
        assert!(
            matches!(seen[..], [DevinEvent::TextDelta { .. }]),
            "{seen:?}"
        );
        assert!(!client.has_buffered_input());
    }

    #[test]
    fn late_steer_after_stop_does_not_break_next_config_selection() {
        let mut client = scripted(&[
            json!({"jsonrpc":"2.0","id":"poracode-steer-cancelled","result":{"stopReason":"cancelled"}}),
            response(1, json!({"configOptions":[]})),
        ]);
        assert!(client.set_config_option("s", "mode", "ask").is_ok());
    }

    #[test]
    fn send_prompt_maps_cancelled_and_refused_stop_reasons() {
        for (reason, status) in [
            ("cancelled", DevinTurnStatus::Cancelled),
            ("refusal", DevinTurnStatus::Refused),
            (
                "future_stop",
                DevinTurnStatus::Other("future_stop".to_owned()),
            ),
        ] {
            let mut client = scripted(&[response(1, json!({ "stopReason": reason }))]);
            let completion = client
                .send_prompt("session-1", "Ping", &mut |_| {})
                .expect("session/prompt");
            assert_eq!(completion.status, status);
        }
    }

    #[test]
    fn send_prompt_reports_rpc_errors_as_events_and_errors() {
        let mut client = scripted(&[json!({
            "jsonrpc": "2.0",
            "id": 1,
            "error": {
                "code": -32000,
                "message": "quota exhausted",
                "data": { "quota": "daily" }
            }
        })]);
        let mut seen = Vec::new();
        match client.send_prompt("session-1", "Ping", &mut |event| {
            seen.push(event.clone());
        }) {
            Err(DevinClientError::Rpc(error)) => {
                assert_eq!(error.method, "session/prompt");
                assert_eq!(error.code, -32000);
                assert_eq!(error.message, "quota exhausted");
                assert_eq!(error.data, Some(json!({ "quota": "daily" })));
            }
            other => panic!("expected an RPC rejection, got {other:?}"),
        }
        assert!(matches!(
            &seen[0],
            DevinEvent::Error(error)
                if error.code == -32000 && error.message == "quota exhausted"
        ));
    }

    #[test]
    fn send_prompt_ignores_updates_for_other_sessions() {
        let mut client = scripted(&[
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "session-other",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "wrong" }
                    }
                }
            }),
            text_chunk("agent_message_chunk", "right"),
            response(1, json!({ "stopReason": "end_turn" })),
        ]);
        let mut seen = Vec::new();
        client
            .send_prompt("session-1", "Ping", &mut |event| seen.push(event.clone()))
            .expect("session/prompt");
        assert_eq!(seen.len(), 2);
        assert!(matches!(
            &seen[0],
            DevinEvent::TextDelta { text, .. } if text == "right"
        ));
        assert!(matches!(&seen[1], DevinEvent::TurnCompleted(_)));
    }

    #[test]
    fn send_prompt_answers_permission_requests_with_method_not_found() {
        let mut client = scripted(&[
            json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "session/request_permission",
                "params": {
                    "sessionId": "session-1",
                    "toolCall": { "toolCallId": "toolu_1" },
                    "options": [{ "optionId": "allow", "name": "Allow", "kind": "allow_once" }]
                }
            }),
            response(1, json!({ "stopReason": "end_turn" })),
        ]);
        let mut seen = Vec::new();
        client
            .send_prompt("session-1", "Ping", &mut |event| seen.push(event.clone()))
            .expect("session/prompt");
        assert!(seen.iter().any(|event| matches!(
            event,
            DevinEvent::ServerRequest { id, method, .. }
                if id == &json!(5) && method == "session/request_permission"
        )));
        let messages = written_messages(client.writer());
        assert_eq!(messages[1]["id"], 5);
        assert_eq!(messages[1]["error"]["code"], -32601);
        assert!(
            messages[1]["error"]["message"]
                .as_str()
                .is_some_and(|message| message.contains("session/request_permission"))
        );
    }

    #[test]
    fn send_prompt_reports_unknown_session_updates_and_notifications() {
        let mut client = scripted(&[
            update(json!({ "sessionUpdate": "future_update", "value": 1 })),
            json!({
                "jsonrpc": "2.0",
                "method": "unrelated/notification",
                "params": { "sessionId": "session-1" }
            }),
            response(1, json!({ "stopReason": "end_turn" })),
        ]);
        let mut seen = Vec::new();
        client
            .send_prompt("session-1", "Ping", &mut |event| seen.push(event.clone()))
            .expect("session/prompt");
        assert!(matches!(
            &seen[0],
            DevinEvent::SessionUpdate { kind, .. } if kind == "future_update"
        ));
        assert!(matches!(
            &seen[1],
            DevinEvent::Notification { method, .. } if method == "unrelated/notification"
        ));
    }

    #[test]
    fn send_prompt_validates_inputs_without_writing() {
        let mut client = scripted(&[]);
        match client.send_prompt("session-1", "  ", &mut |_| {}) {
            Err(DevinClientError::InvalidMessage(message)) => {
                assert!(message.contains("prompt"), "{message}");
            }
            other => panic!("expected an empty-prompt rejection, got {other:?}"),
        }
        match client.send_prompt("  ", "Ping", &mut |_| {}) {
            Err(DevinClientError::InvalidMessage(message)) => {
                assert!(message.contains("session id"), "{message}");
            }
            other => panic!("expected an empty-session rejection, got {other:?}"),
        }
        assert!(written_messages(client.writer()).is_empty());
    }

    #[test]
    fn cancel_writes_the_session_cancel_notification() {
        let mut client = scripted(&[]);
        client.cancel("session-1").expect("session/cancel");
        client.cancel(" session-1 ").expect("session/cancel");
        assert!(matches!(
            client.cancel("  "),
            Err(DevinClientError::InvalidMessage(message)) if message.contains("session id")
        ));
        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0]["jsonrpc"], "2.0");
        assert_eq!(messages[0]["method"], "session/cancel");
        assert_eq!(messages[0]["params"]["sessionId"], "session-1");
        assert!(messages[0].get("id").is_none());
    }

    #[test]
    fn malformed_and_closed_streams_are_reported() {
        let mut client = client_with_raw_input("not json\n");
        match client.send_prompt("session-1", "Ping", &mut |_| {}) {
            Err(DevinClientError::MalformedJson { line, .. }) => {
                assert_eq!(line, "not json");
            }
            other => panic!("expected a malformed JSON error, got {other:?}"),
        }

        let mut client = scripted(&[]);
        assert!(matches!(
            client.send_prompt("session-1", "Ping", &mut |_| {}),
            Err(DevinClientError::Closed)
        ));

        let mut client = client_with_raw_input("{\"jsonrpc\":\"2.0\",\"method\":5}\n");
        match client.send_prompt("session-1", "Ping", &mut |_| {}) {
            Err(DevinClientError::InvalidMessage(message)) => {
                assert!(message.contains("method"), "{message}");
            }
            other => panic!("expected an invalid-method error, got {other:?}"),
        }
    }

    #[test]
    fn unexpected_response_ids_and_missing_stop_reasons_are_protocol_errors() {
        let mut client = scripted(&[response(9, json!({ "stopReason": "end_turn" }))]);
        match client.send_prompt("session-1", "Ping", &mut |_| {}) {
            Err(DevinClientError::InvalidMessage(message)) => {
                assert!(
                    message.contains("unexpected Devin response id 9"),
                    "{message}"
                );
            }
            other => panic!("expected an uncorrelated-response rejection, got {other:?}"),
        }

        let mut client = scripted(&[response(1, json!({ "_meta": {} }))]);
        match client.send_prompt("session-1", "Ping", &mut |_| {}) {
            Err(DevinClientError::InvalidMessage(message)) => {
                assert!(message.contains("stopReason"), "{message}");
            }
            other => panic!("expected a missing-stopReason rejection, got {other:?}"),
        }
    }

    #[test]
    fn tool_content_blocks_join_and_text_blocks_are_ignored_without_text() {
        let mut client = scripted(&[
            update(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "toolu_1",
                "status": "completed",
                "rawInput": { "file_path": "notes.txt" },
                "content": [
                    { "type": "content", "content": { "type": "text", "text": "first" } },
                    { "type": "content", "content": { "type": "text", "text": "second" } },
                    { "type": "image", "mimeType": "image/png", "data": "..." }
                ]
            })),
            response(1, json!({ "stopReason": "end_turn" })),
        ]);
        let mut seen = Vec::new();
        client
            .send_prompt("session-1", "Ping", &mut |event| seen.push(event.clone()))
            .expect("session/prompt");
        match &seen[0] {
            DevinEvent::ToolCall(tool) => {
                assert_eq!(tool.content_text.as_deref(), Some("first\nsecond"));
                assert_eq!(tool.raw_input, Some(json!({ "file_path": "notes.txt" })));
            }
            other => panic!("expected a tool call, got {other:?}"),
        }
    }

    #[test]
    fn initialize_capabilities_and_session_load_resume_close_work() {
        let mut client = scripted(&[
            response(
                1,
                json!({
                    "protocolVersion": 1,
                    "agentCapabilities": {
                        "loadSession": true,
                        "sessionCapabilities": { "resume": {} }
                    }
                }),
            ),
            update(json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "replayed" }
            })),
            response(2, json!({ "_meta": { "restored": true } })),
            response(3, json!({ "sessionId": "session-resumed" })),
            response(4, json!({})),
        ]);
        let init = client.initialize("poracode", "0.1.0").expect("initialize");
        assert!(init.load_session);
        assert!(init.supports_resume);

        let mut replayed = Vec::new();
        let loaded = client
            .load_session_with_updates(
                "session-1",
                &DevinStartSession::new("/work/project"),
                &mut |event| replayed.push(event.clone()),
            )
            .expect("session/load");
        assert_eq!(loaded.session_id, "session-1");
        assert!(matches!(
            replayed.first(),
            Some(DevinEvent::TextDelta { text, .. }) if text == "replayed"
        ));

        let resumed = client
            .resume_session("session-1", &DevinStartSession::new("/work/project"))
            .expect("session/resume");
        assert_eq!(resumed.session_id, "session-resumed");

        client
            .close_session("session-resumed")
            .expect("session/close");

        let messages = written_messages(client.writer());
        assert_eq!(messages[1]["method"], "session/load");
        assert_eq!(messages[1]["params"]["sessionId"], "session-1");
        assert_eq!(messages[2]["method"], "session/resume");
        assert_eq!(messages[3]["method"], "session/close");
    }

    fn steer_waiter<R: Read, W: Write>(
        client: &DevinClient<R, W>,
        id: &str,
    ) -> std::sync::mpsc::Receiver<Result<Value, String>> {
        let (tx, reply) = std::sync::mpsc::channel();
        client
            .oob_waiters()
            .lock()
            .expect("waiters")
            .insert(id.to_owned(), tx);
        reply
    }

    #[test]
    fn a_steer_answered_during_the_turn_reaches_its_sender() {
        let mut client = scripted(&[
            json!({"jsonrpc":"2.0","id":"poracode-steer-1",
                "error":{"code":-32000,"message":"turn closed"}}),
            response(1, json!({"stopReason":"end_turn"})),
        ]);
        let reply = steer_waiter(&client, "poracode-steer-1");
        let mut sent = 0;
        let mut errors = 0;
        let completion = client
            .send_prompt_content(
                "session-1",
                &[ContentBlock::Text {
                    text: "hello".to_owned(),
                }],
                &mut |event| errors += usize::from(matches!(event, DevinEvent::Error(_))),
                &mut || sent += 1,
            )
            .expect("prompt");
        assert_eq!(completion.status, DevinTurnStatus::Completed);
        assert_eq!((sent, errors), (1, 0));
        assert!(matches!(reply.try_recv(), Ok(Err(message)) if message.contains("turn closed")));
    }

    #[test]
    fn a_steer_reply_is_read_after_the_turn() {
        let mut client = scripted(&[
            text_chunk("agent_message_chunk", "steered"),
            json!({"jsonrpc":"2.0","id":"poracode-steer-1","result":{"stopReason":"end_turn"}}),
            json!({"jsonrpc":"2.0","id":"poracode-steer-2",
                "error":{"code":-32000,"message":"refused"}}),
            // A steer abandoned by a cancel answers during the next prompt.
            json!({"jsonrpc":"2.0","id":"poracode-steer-3","result":{"stopReason":"cancelled"}}),
            response(1, json!({"stopReason":"end_turn"})),
            json!({"jsonrpc":"2.0","id":"stranger","result":{}}),
        ]);
        let mut events = Vec::new();
        let mut collect = |event: &DevinEvent| events.push(event.clone());
        client
            .session_prompt_reply("session-1", "poracode-steer-1", &mut collect)
            .expect("steer reply");
        assert!(matches!(
            client.session_prompt_reply("session-1", "poracode-steer-2", &mut collect),
            Err(DevinClientError::Rpc(error)) if error.message == "refused"
        ));
        client
            .send_prompt("session-1", "next", &mut collect)
            .expect("prompt");
        assert!(
            client
                .send_prompt("session-1", "more", &mut collect)
                .is_err()
        );
        assert!(matches!(
            events.first(),
            Some(DevinEvent::TextDelta { text, .. }) if text == "steered"
        ));
        assert!(
            !events
                .iter()
                .any(|event| matches!(event, DevinEvent::Error(_)))
        );
    }
}
