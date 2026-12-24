//! ACP (Agent Client Protocol) client over JSON-RPC 2.0 (performance-plan
//! Phase 6.4).
//!
//! The client speaks the protocol's stdio transport: one JSON-RPC 2.0
//! message per line (NDJSON). It works over any [`Read`]/[`Write`] pair, or
//! over a spawned agent process through [`AcpProcess`]. Only `serde`,
//! `serde_json`, and `std` are used — no additional dependency.
//!
//! Scope: the four calls the supervisor needs from a Class 1 agent —
//! `initialize`, `session/new`, `session/prompt`, and `session/cancel`.
//! `session/prompt` dispatches `session/update` notifications to a callback
//! until the turn response arrives. Agent-initiated client requests
//! (`session/request_permission`, `fs/read_text_file`, `fs/write_text_file`,
//! and the `terminal/*` methods) are dispatched to an [`AcpClientHandler`] and
//! answered with its JSON-RPC `result` or error; the default [`NoopHandler`]
//! answers `method not found`. [`AcpClient::initialize`] advertises no
//! filesystem or terminal capabilities; use
//! [`AcpClient::initialize_with_capabilities`] when the handler serves them, so
//! an agent that gates those requests on `clientCapabilities` sends them.
//!
//! Vendor payloads are normalized at this boundary: an unknown
//! `session/update` kind still reaches the callback as
//! [`SessionUpdateKind::Other`], and an unknown content-block type becomes
//! [`ContentBlock::Unknown`], so a newer agent payload cannot abort a turn.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt;
use std::io::{self, BufReader, Read, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, ExitStatus, Stdio};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// ACP protocol version this client implements.
pub const PROTOCOL_VERSION: u32 = 1;

/// Oldest agent protocol version this client accepts.
pub const MIN_PROTOCOL_VERSION: u32 = 1;

/// Client identity sent in the `initialize` request.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientInfo {
    /// Stable client name.
    pub name: String,
    /// Client version string.
    pub version: String,
    /// Optional human-readable title.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

impl ClientInfo {
    /// Client identity with no title.
    pub fn new(name: impl Into<String>, version: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            version: version.into(),
            title: None,
        }
    }
}

/// Client filesystem and terminal capabilities advertised during `initialize`.
///
/// Advertise only the methods the session's [`AcpClientHandler`] actually
/// serves: ACP agents gate `fs/*` and `terminal/*` requests on these flags.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpClientCapabilities {
    /// The client serves `fs/read_text_file`.
    #[serde(default)]
    pub fs_read: bool,
    /// The client serves `fs/write_text_file`.
    #[serde(default)]
    pub fs_write: bool,
    /// The client serves the `terminal/*` methods.
    #[serde(default)]
    pub terminal: bool,
}

impl AcpClientCapabilities {
    /// Every client-side filesystem and terminal method is served.
    pub const fn all() -> Self {
        Self {
            fs_read: true,
            fs_write: true,
            terminal: true,
        }
    }
}

/// The agent capabilities returned by `initialize`.
///
/// ACP marks the whole object optional; absent capability objects default to
/// "not supported".
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCapabilities {
    /// The agent can load an existing session.
    #[serde(default)]
    pub load_session: bool,
    /// Prompt content kinds the agent accepts.
    #[serde(default)]
    pub prompt_capabilities: PromptCapabilities,
    /// MCP transports the agent accepts.
    #[serde(default)]
    pub mcp_capabilities: McpCapabilities,
    /// Session lifecycle capabilities (`resume`, `close`, ...).
    #[serde(default)]
    pub session_capabilities: SessionCapabilities,
    /// Vendor extensions the agent advertises.
    #[serde(default, rename = "_meta", skip_serializing_if = "Value::is_null")]
    pub meta: Value,
}

/// Session lifecycle capabilities advertised during `initialize`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCapabilities {
    /// Present (non-null) when `session/resume` is supported.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume: Option<Value>,
    /// Present (non-null) when `session/close` is supported.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub close: Option<Value>,
}

impl SessionCapabilities {
    /// Whether the agent advertises `session/resume`.
    pub fn supports_resume(&self) -> bool {
        self.resume.as_ref().is_some_and(|value| !value.is_null())
    }

    /// Whether the agent advertises `session/close`.
    pub fn supports_close(&self) -> bool {
        self.close.as_ref().is_some_and(|value| !value.is_null())
    }
}

/// Result of opening, loading, or resuming an ACP session.
#[derive(Clone, Debug, PartialEq)]
pub struct SessionOpenOutcome {
    /// Active session id (from the response or the requested id on load/resume).
    pub session_id: String,
    /// Agent modes state, when reported.
    pub modes: Option<Value>,
    /// Agent config options, when reported.
    pub config_options: Option<Value>,
    /// Raw JSON-RPC result object.
    pub raw: Value,
}

/// Prompt content kinds the agent accepts.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptCapabilities {
    /// Image content blocks are accepted.
    #[serde(default)]
    pub image: bool,
    /// Audio content blocks are accepted.
    #[serde(default)]
    pub audio: bool,
    /// Embedded resource content blocks are accepted.
    #[serde(default)]
    pub embedded_context: bool,
}

/// MCP transports the agent accepts.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCapabilities {
    /// Streamable HTTP MCP servers are accepted.
    #[serde(default)]
    pub http: bool,
    /// SSE MCP servers are accepted.
    #[serde(default)]
    pub sse: bool,
}

/// The agent's implementation identity.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    /// Stable agent name.
    pub name: String,
    /// Agent version string.
    pub version: String,
    /// Optional human-readable title.
    #[serde(default)]
    pub title: Option<String>,
}

/// A validated `initialize` response.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InitializeResponse {
    /// Protocol version the agent selected. Must be within the client's
    /// supported window.
    pub protocol_version: u32,
    /// Agent capabilities.
    #[serde(default)]
    pub agent_capabilities: AgentCapabilities,
    /// Agent implementation identity.
    #[serde(default)]
    pub agent_info: Option<AgentInfo>,
    /// Authentication methods offered by the agent, kept opaque.
    #[serde(default)]
    pub auth_methods: Vec<Value>,
    /// Extensions on the initialization result itself, separate from agentCapabilities.
    #[serde(default, rename = "_meta")]
    pub meta: Value,
}

/// A validated `session/prompt` response.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PromptResponse {
    /// Why the turn stopped (`end_turn`, `max_tokens`, `cancelled`, ...).
    pub stop_reason: String,
    /// Optional token counts. A malformed sample must not invalidate the turn.
    #[serde(default)]
    pub usage: Value,
    /// Optional provider-specific response metadata.
    #[serde(default, rename = "_meta")]
    pub meta: Value,
}

/// One variable in a stdio MCP server environment.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvVariable {
    /// Environment variable name.
    pub name: String,
    /// Environment variable value.
    pub value: String,
}

/// One header for an HTTP or SSE MCP server.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpHeader {
    /// Header name.
    pub name: String,
    /// Header value.
    pub value: String,
}

/// An MCP server passed to `session/new`. ACP requires every list, also when
/// empty, and gives stdio servers no `type`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum McpServer {
    /// A streamable HTTP MCP server.
    Http {
        /// Server name.
        name: String,
        /// Server URL.
        url: String,
        /// Extra headers.
        headers: Vec<HttpHeader>,
    },
    /// An SSE MCP server.
    Sse {
        /// Server name.
        name: String,
        /// Server URL.
        url: String,
        /// Extra headers.
        headers: Vec<HttpHeader>,
    },
    /// A stdio MCP server.
    #[serde(untagged)]
    Stdio {
        /// Server name.
        name: String,
        /// Executable to run.
        command: String,
        /// Static arguments.
        args: Vec<String>,
        /// Environment overrides.
        env: Vec<EnvVariable>,
    },
}

impl McpServer {
    /// A stdio server with no environment overrides.
    pub fn stdio(name: impl Into<String>, command: impl Into<String>, args: Vec<String>) -> Self {
        Self::Stdio {
            name: name.into(),
            command: command.into(),
            args,
            env: Vec::new(),
        }
    }
}

/// Contents of an embedded resource block.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceContents {
    /// Resource URI.
    pub uri: String,
    /// MIME type of the contents.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    /// UTF-8 text contents.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// Base64-encoded binary contents.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blob: Option<String>,
}

/// One prompt or streamed content block.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ContentBlock {
    /// Plain text.
    Text {
        /// Text payload.
        text: String,
    },
    /// Base64-encoded image.
    Image {
        /// Base64 image data.
        data: String,
        /// Image MIME type.
        #[serde(rename = "mimeType")]
        mime_type: String,
        /// Optional source URI.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        uri: Option<String>,
    },
    /// Base64-encoded audio.
    Audio {
        /// Base64 audio data.
        data: String,
        /// Audio MIME type.
        #[serde(rename = "mimeType")]
        mime_type: String,
    },
    /// A link to a resource the agent may read.
    ResourceLink {
        /// Resource URI.
        uri: String,
        /// Display name.
        name: String,
        /// Optional title.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        /// Optional description.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        /// Optional MIME type.
        #[serde(rename = "mimeType", default, skip_serializing_if = "Option::is_none")]
        mime_type: Option<String>,
        /// Optional size in bytes.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        size: Option<u64>,
    },
    /// An embedded resource.
    Resource {
        /// Embedded contents.
        resource: ResourceContents,
    },
    /// A content type this client does not model yet.
    #[serde(other)]
    Unknown,
}

impl ContentBlock {
    /// A text content block.
    pub fn text(text: impl Into<String>) -> Self {
        Self::Text { text: text.into() }
    }
}

/// One `session/update` notification.
#[derive(Clone, Debug, PartialEq)]
pub struct SessionUpdate {
    /// Session the update belongs to.
    pub session_id: String,
    /// Normalized update kind.
    pub kind: SessionUpdateKind,
    /// The raw `update` object, so callers can reach vendor fields.
    pub payload: Value,
}

/// Normalized `session/update` kinds.
#[derive(Clone, Debug, PartialEq)]
pub enum SessionUpdateKind {
    /// A chunk of the agent's visible message.
    AgentMessageChunk(ContentBlock),
    /// A chunk of the agent's reasoning trace.
    AgentThoughtChunk(ContentBlock),
    /// The agent started a tool call.
    ToolCall {
        /// Tool-call correlation id.
        tool_call_id: String,
    },
    /// The agent updated a tool call.
    ToolCallUpdate {
        /// Tool-call correlation id.
        tool_call_id: String,
    },
    /// A kind this client does not model yet.
    Other(String),
}

/// Why an ACP call failed.
#[derive(Debug)]
pub enum AcpClientError {
    /// The transport failed.
    Io(io::Error),
    /// A line on the stream was not valid JSON.
    MalformedJson {
        /// The offending line.
        line: String,
        /// JSON parser message.
        message: String,
    },
    /// The JSON was valid but not the message the protocol requires.
    InvalidMessage(String),
    /// The agent answered a request with a JSON-RPC error.
    Rpc {
        /// JSON-RPC error code.
        code: i64,
        /// JSON-RPC error message.
        message: String,
        /// Optional structured error data.
        data: Option<Value>,
    },
    /// The agent selected a protocol version this client cannot speak.
    UnsupportedProtocolVersion {
        /// Highest version this client supports.
        supported: u32,
        /// Version the agent selected.
        received: u32,
    },
    /// A session id was empty.
    EmptySessionId,
    /// The stream ended before the response arrived.
    Closed,
}

impl fmt::Display for AcpClientError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(f, "ACP transport error: {error}"),
            Self::MalformedJson { message, .. } => {
                write!(f, "malformed JSON-RPC line: {message}")
            }
            Self::InvalidMessage(message) => write!(f, "invalid ACP message: {message}"),
            Self::Rpc { code, message, .. } => {
                write!(f, "agent JSON-RPC error {code}: {message}")
            }
            Self::UnsupportedProtocolVersion {
                supported,
                received,
            } => write!(
                f,
                "agent protocol version {received} is not supported (this client supports {supported})"
            ),
            Self::EmptySessionId => write!(f, "session id must not be empty"),
            Self::Closed => write!(f, "agent closed the ACP stream"),
        }
    }
}

impl std::error::Error for AcpClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(error) => Some(error),
            _ => None,
        }
    }
}

impl From<io::Error> for AcpClientError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

/// A JSON-RPC error sent back to the agent for an agent-initiated request.
#[derive(Clone, Debug, PartialEq)]
pub struct RpcError {
    /// JSON-RPC error code (for example `-32601` for an unknown method).
    pub code: i64,
    /// Human-readable error message.
    pub message: String,
    /// Optional structured error data.
    pub data: Option<Value>,
}

impl RpcError {
    /// An error with no structured data.
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            data: None,
        }
    }

    /// The standard JSON-RPC `method not found` error for `method`.
    pub fn method_not_found(method: &str) -> Self {
        Self::new(-32601, format!("method not found: {method}"))
    }
}

/// Handler for client-side ACP methods an agent may call mid-turn.
///
/// Every method defaults to a JSON-RPC `method not found` error, so a handler
/// implements only the capabilities it supports. Advertise those capabilities
/// with [`AcpClient::initialize_with_capabilities`]; [`AcpClient::initialize`]
/// advertises none, so an agent that gates these requests on
/// `clientCapabilities` will not send them.
pub trait AcpClientHandler {
    /// Reply to a `session/request_permission` request.
    fn request_permission(&mut self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("session/request_permission"))
    }

    /// Reply to an `fs/read_text_file` request.
    fn fs_read_text_file(&mut self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("fs/read_text_file"))
    }

    /// Reply to an `fs/write_text_file` request.
    fn fs_write_text_file(&mut self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("fs/write_text_file"))
    }

    /// Reply to a `terminal/create` request.
    fn terminal_create(&mut self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("terminal/create"))
    }

    /// Reply to a `terminal/output` request.
    fn terminal_output(&mut self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("terminal/output"))
    }

    /// Reply to a `terminal/wait_for_exit` request.
    fn terminal_wait_for_exit(&mut self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("terminal/wait_for_exit"))
    }

    /// A `session/prompt` was written.
    fn prompt_sent(&mut self) {}

    /// Asked while a prompt waits, after each message and whenever the reader
    /// reports `WouldBlock`. True ends the wait: the agent has finished its
    /// reply and answers the request later.
    fn reply_ended_out_of_band(&mut self) -> bool {
        false
    }

    /// `session/update` parameters the handler has on its own, asked while a
    /// prompt waits, after each message and whenever the reader reports
    /// `WouldBlock`.
    fn ready_updates(&mut self) -> Vec<Value> {
        Vec::new()
    }

    /// Take over a request whose answer is not ready yet. A handler that
    /// returns true writes the response for `id` to the agent itself, while
    /// updates and other requests keep being served.
    fn defer_reply(&mut self, _id: &Value, _method: &str, _params: &Value) -> bool {
        false
    }

    /// A notification outside the protocol.
    fn extension_notification(&mut self, _method: &str, _params: &Value) -> Extension {
        Extension::default()
    }

    /// The answer to a request an [`Extension`] asked for.
    fn extension_response(&mut self, _method: &str, _outcome: Result<Value, String>) -> Extension {
        Extension::default()
    }

    /// Reply to a `terminal/kill` request.
    fn terminal_kill(&mut self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("terminal/kill"))
    }

    /// Reply to a `terminal/release` request.
    fn terminal_release(&mut self, _params: Value) -> Result<Value, RpcError> {
        Err(RpcError::method_not_found("terminal/release"))
    }

    /// Reply to an `elicitation/create` request. Elicitation is always
    /// advertised, so a client with no way to ask declines.
    fn elicitation(&mut self, _params: Value) -> Result<Value, RpcError> {
        Ok(json!({ "action": "decline" }))
    }
}

/// What a handler makes of a vendor message: session updates to show, and a
/// request of its own to send.
#[derive(Debug, Default)]
pub struct Extension {
    /// `session/update` parameters.
    pub updates: Vec<Value>,
    /// A method and its parameters, answered through
    /// [`AcpClientHandler::extension_response`].
    pub request: Option<(String, Value)>,
}

/// An [`AcpClientHandler`] that supports no client-side methods.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopHandler;

impl AcpClientHandler for NoopHandler {}

/// A reply read off the wire: its id and outcome.
type InboundResponse = (Value, Result<Value, String>);

/// Whether an agent's error says it no longer holds the session it was asked
/// about, given the error's code, message and data.
pub type DroppedSessionCheck = fn(code: i64, message: &str, data: Option<&Value>) -> bool;

/// A blocking ACP client over a [`Read`]/[`Write`] pair.
///
/// Reads are line-framed. The client serializes its own request ids and
/// returns the first JSON-RPC response whose id matches the request it sent;
/// unrelated notifications (`session/update`) are dispatched to the prompt
/// callback and agent-initiated requests are dispatched to an
/// [`AcpClientHandler`].
pub struct AcpClient<R, W> {
    reader: BufReader<R>,
    writer: W,
    next_id: u64,
    oob_waiters: crate::json_lines::OobResponseWaiters,
    /// Command lists that arrived while a request had nobody to hear them.
    unheard: VecDeque<SessionUpdate>,
    dropped_check: Option<DroppedSessionCheck>,
    session_dropped: bool,
    config_options_shape: Option<fn(&mut Value)>,
    /// Prompts whose wait ended before their answer.
    unanswered: HashSet<String>,
    late_reply: bool,
    /// Extension requests waiting for their answer: id to method.
    asked: HashMap<String, String>,
    initialize_meta: Option<Value>,
}

impl<R: Read, W: Write> AcpClient<R, W> {
    /// Build a client over an agent's stdout/stdin (or any test pipe).
    pub fn new(reader: R, writer: W) -> Self {
        Self {
            reader: BufReader::new(reader),
            writer,
            next_id: 1,
            oob_waiters: Arc::new(Mutex::new(HashMap::new())),
            unheard: VecDeque::new(),
            dropped_check: None,
            session_dropped: false,
            config_options_shape: None,
            unanswered: HashSet::new(),
            late_reply: false,
            asked: HashMap::new(),
            initialize_meta: None,
        }
    }

    /// Borrow the out-of-band response waiter map for mid-turn ACP prompt steering.
    pub fn oob_waiters(&self) -> crate::json_lines::OobResponseWaiters {
        Arc::clone(&self.oob_waiters)
    }

    /// The writer side, for tests and diagnostics.
    /// Send `meta` as the `_meta` of `initialize`, for an agent that turns
    /// its own extensions on there.
    pub fn set_initialize_meta(&mut self, meta: Value) {
        self.initialize_meta = Some(meta);
    }

    /// Recognize errors of an agent that drops live sessions.
    pub fn set_dropped_session_check(&mut self, check: DroppedSessionCheck) {
        self.dropped_check = Some(check);
    }

    /// Rewrite every `configOptions` list the agent reports, whether in the
    /// answer to a request or in a session update.
    pub fn set_config_options_shape(&mut self, shape: fn(&mut Value)) {
        self.config_options_shape = Some(shape);
    }

    fn shape_config_options(&self, holder: &mut Value) {
        if let Some(shape) = self.config_options_shape
            && let Some(options) = holder.get_mut("configOptions")
            && options.is_array()
        {
            shape(options);
        }
    }

    /// Whether [`Self::pump_idle`] read the answer to a prompt whose wait had
    /// ended, since the last call.
    pub fn take_late_reply(&mut self) -> bool {
        std::mem::take(&mut self.late_reply)
    }

    /// Whether a request was answered that way since the last call.
    pub fn take_dropped_session(&mut self) -> bool {
        std::mem::take(&mut self.session_dropped)
    }

    pub fn writer(&self) -> &W {
        &self.writer
    }

    /// Run the ACP handshake and validate the agent's protocol version and
    /// capability shapes, advertising no client capabilities.
    pub fn initialize(
        &mut self,
        client_info: &ClientInfo,
    ) -> Result<InitializeResponse, AcpClientError> {
        self.initialize_with_capabilities(client_info, AcpClientCapabilities::default())
    }

    /// Run the ACP handshake and validate the agent's protocol version and
    /// capability shapes, advertising `capabilities`.
    ///
    /// Advertise only methods the session's [`AcpClientHandler`] serves: an
    /// agent may send `fs/*` or `terminal/*` requests once it sees the flag.
    pub fn initialize_with_capabilities(
        &mut self,
        client_info: &ClientInfo,
        capabilities: AcpClientCapabilities,
    ) -> Result<InitializeResponse, AcpClientError> {
        let mut params = json!({
            "protocolVersion": PROTOCOL_VERSION,
            "clientCapabilities": {
                "fs": {
                    "readTextFile": capabilities.fs_read,
                    "writeTextFile": capabilities.fs_write
                },
                "terminal": capabilities.terminal,
                "elicitation": { "form": {}, "url": {} }
            },
            "clientInfo": client_info
        });
        if let Some(meta) = &self.initialize_meta {
            params["_meta"] = meta.clone();
        }
        let result = self.request("initialize", params)?;
        let response: InitializeResponse = serde_json::from_value(result).map_err(|error| {
            AcpClientError::InvalidMessage(format!("invalid ACP initialize response: {error}"))
        })?;
        if response.protocol_version < MIN_PROTOCOL_VERSION
            || response.protocol_version > PROTOCOL_VERSION
        {
            return Err(AcpClientError::UnsupportedProtocolVersion {
                supported: PROTOCOL_VERSION,
                received: response.protocol_version,
            });
        }
        Ok(response)
    }

    /// Open a new agent session and return its id.
    pub fn session_new(
        &mut self,
        cwd: &str,
        mcp_servers: &[McpServer],
    ) -> Result<String, AcpClientError> {
        self.session_new_outcome(cwd, mcp_servers)
            .map(|outcome| outcome.session_id)
    }

    /// Open a session and retain its advertised configuration.
    pub fn session_new_outcome(
        &mut self,
        cwd: &str,
        mcp_servers: &[McpServer],
    ) -> Result<SessionOpenOutcome, AcpClientError> {
        if cwd.is_empty() {
            return Err(AcpClientError::InvalidMessage(
                "session cwd must not be empty".to_owned(),
            ));
        }
        let result = self.request(
            "session/new",
            json!({
                "cwd": cwd,
                "mcpServers": mcp_servers
            }),
        )?;
        let response: NewSessionResponse =
            serde_json::from_value(result.clone()).map_err(|error| {
                AcpClientError::InvalidMessage(format!("invalid ACP session/new response: {error}"))
            })?;
        ensure_session_id(&response.session_id)?;
        Ok(SessionOpenOutcome {
            session_id: response.session_id,
            modes: result.get("modes").cloned(),
            config_options: result.get("configOptions").cloned(),
            raw: result,
        })
    }

    /// Set an advertised session configuration option.
    pub fn session_set_config_option(
        &mut self,
        session_id: &str,
        config_id: &str,
        value: &str,
    ) -> Result<Value, AcpClientError> {
        self.session_set_config_option_with_handler(session_id, config_id, value, &mut NoopHandler)
    }

    /// Handle agent requests during a configuration change, before the prompt starts.
    pub fn session_set_config_option_with_handler(
        &mut self,
        session_id: &str,
        config_id: &str,
        value: &str,
        handler: &mut dyn AcpClientHandler,
    ) -> Result<Value, AcpClientError> {
        ensure_session_id(session_id)?;
        self.request_streaming_with_handler(
            "session/set_config_option",
            json!({"sessionId":session_id, "configId":config_id, "value":value}),
            &mut |_| {},
            handler,
        )
    }

    /// Switch the session to one of its advertised modes (`session/set_mode`),
    /// serving agent requests made while it does.
    pub fn session_set_mode_with_handler(
        &mut self,
        session_id: &str,
        mode_id: &str,
        handler: &mut dyn AcpClientHandler,
    ) -> Result<(), AcpClientError> {
        ensure_session_id(session_id)?;
        self.request_streaming_with_handler(
            "session/set_mode",
            json!({"sessionId":session_id, "modeId":mode_id}),
            &mut |_| {},
            handler,
        )?;
        Ok(())
    }

    /// Set the model for agents using the legacy ACP model method.
    pub fn session_set_model(
        &mut self,
        session_id: &str,
        model: &str,
    ) -> Result<(), AcpClientError> {
        ensure_session_id(session_id)?;
        self.request(
            "session/set_model",
            json!({ "sessionId": session_id, "modelId": model }),
        )?;
        Ok(())
    }

    /// Load an existing ACP session (`session/load`), dispatching replay
    /// `session/update` notifications to `on_update`.
    pub fn session_load(
        &mut self,
        session_id: &str,
        cwd: &str,
        mcp_servers: &[McpServer],
        on_update: &mut dyn FnMut(&SessionUpdate),
    ) -> Result<SessionOpenOutcome, AcpClientError> {
        let mut handler = NoopHandler;
        self.session_load_with_handler(session_id, cwd, mcp_servers, on_update, &mut handler)
    }

    /// Load an existing ACP session (`session/load`) while dispatching replay
    /// updates and any agent-initiated client requests.
    pub fn session_load_with_handler(
        &mut self,
        session_id: &str,
        cwd: &str,
        mcp_servers: &[McpServer],
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
    ) -> Result<SessionOpenOutcome, AcpClientError> {
        self.open_existing_session(
            "session/load",
            session_id,
            cwd,
            mcp_servers,
            on_update,
            handler,
        )
    }

    /// Resume an existing ACP session (`session/resume`), dispatching any
    /// `session/update` notifications to `on_update`.
    pub fn session_resume(
        &mut self,
        session_id: &str,
        cwd: &str,
        mcp_servers: &[McpServer],
        on_update: &mut dyn FnMut(&SessionUpdate),
    ) -> Result<SessionOpenOutcome, AcpClientError> {
        let mut handler = NoopHandler;
        self.session_resume_with_handler(session_id, cwd, mcp_servers, on_update, &mut handler)
    }

    /// Resume an existing ACP session (`session/resume`) while dispatching
    /// updates and any agent-initiated client requests.
    pub fn session_resume_with_handler(
        &mut self,
        session_id: &str,
        cwd: &str,
        mcp_servers: &[McpServer],
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
    ) -> Result<SessionOpenOutcome, AcpClientError> {
        self.open_existing_session(
            "session/resume",
            session_id,
            cwd,
            mcp_servers,
            on_update,
            handler,
        )
    }

    /// Close a session (`session/close`) on a shared agent process.
    pub fn session_close(&mut self, session_id: &str) -> Result<(), AcpClientError> {
        ensure_session_id(session_id)?;
        self.request("session/close", json!({ "sessionId": session_id }))?;
        Ok(())
    }

    fn open_existing_session(
        &mut self,
        method: &str,
        session_id: &str,
        cwd: &str,
        mcp_servers: &[McpServer],
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
    ) -> Result<SessionOpenOutcome, AcpClientError> {
        ensure_session_id(session_id)?;
        if cwd.is_empty() {
            return Err(AcpClientError::InvalidMessage(
                "session cwd must not be empty".to_owned(),
            ));
        }
        let params = json!({
            "sessionId": session_id,
            "cwd": cwd,
            "mcpServers": mcp_servers
        });
        let result = self.request_streaming_with_handler(method, params, on_update, handler)?;
        let object = result.as_object().ok_or_else(|| {
            AcpClientError::InvalidMessage(format!(
                "invalid ACP {method} response: expected object"
            ))
        })?;
        let resolved_id = match object.get("sessionId") {
            Some(value) => {
                let id = value.as_str().ok_or_else(|| {
                    AcpClientError::InvalidMessage(format!(
                        "invalid ACP {method} response: sessionId must be a string"
                    ))
                })?;
                if id.is_empty() {
                    return Err(AcpClientError::EmptySessionId);
                }
                id.to_owned()
            }
            None => session_id.to_owned(),
        };
        Ok(SessionOpenOutcome {
            session_id: resolved_id,
            modes: object.get("modes").cloned(),
            config_options: object.get("configOptions").cloned(),
            raw: result,
        })
    }

    /// Send one prompt turn, dispatching `session/update` notifications to
    /// `on_update` until the agent returns the turn response.
    ///
    /// Agent-initiated client requests are answered by a [`NoopHandler`],
    /// which reports every method as not found. Use
    /// [`Self::session_prompt_with_handler`] to serve them.
    pub fn session_prompt(
        &mut self,
        session_id: &str,
        content: &[ContentBlock],
        on_update: &mut dyn FnMut(&SessionUpdate),
    ) -> Result<PromptResponse, AcpClientError> {
        let mut handler = NoopHandler;
        self.session_prompt_with_handler(session_id, content, on_update, &mut handler)
    }

    /// Send one prompt turn, dispatching `session/update` notifications to
    /// `on_update` and agent-initiated client requests to `handler` until the
    /// agent returns the turn response.
    pub fn session_prompt_with_handler(
        &mut self,
        session_id: &str,
        content: &[ContentBlock],
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
    ) -> Result<PromptResponse, AcpClientError> {
        self.session_prompt_with_handler_on_sent(
            session_id,
            content,
            on_update,
            handler,
            &mut || {},
        )
    }

    /// Release dispatch ownership after the prompt has been written, before waiting for its response.
    pub fn session_prompt_with_handler_on_sent(
        &mut self,
        session_id: &str,
        content: &[ContentBlock],
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
        on_sent: &mut dyn FnMut(),
    ) -> Result<PromptResponse, AcpClientError> {
        ensure_session_id(session_id)?;
        let params = json!({
            "sessionId": session_id,
            "prompt": content
        });
        let result = self.request_streaming_with_handler_on_sent(
            "session/prompt",
            params,
            on_update,
            handler,
            on_sent,
        )?;
        parse_prompt_response(result)
    }

    /// Wait for the answer to a `session/prompt` written outside this client,
    /// dispatching what the agent sends meanwhile. Remove its waiter first.
    pub fn session_prompt_reply(
        &mut self,
        request_id: &str,
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
    ) -> Result<PromptResponse, AcpClientError> {
        let result = self.receive_response(&json!(request_id), true, on_update, handler)?;
        parse_prompt_response(result)
    }

    /// Read a pending extension response while continuing to dispatch session updates.
    pub fn extension_reply(
        &mut self,
        request_id: &str,
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
    ) -> Result<Value, AcpClientError> {
        self.receive_response(&json!(request_id), false, on_update, handler)
    }

    /// Cancel the in-flight turn for a session.
    ///
    /// `session/cancel` is a JSON-RPC notification in ACP, so this method
    /// writes the notification and returns without waiting for an answer.
    pub fn session_cancel(&mut self, session_id: &str) -> Result<(), AcpClientError> {
        ensure_session_id(session_id)?;
        self.send_notification("session/cancel", json!({ "sessionId": session_id }))
    }

    fn request(&mut self, method: &str, params: Value) -> Result<Value, AcpClientError> {
        let mut commands = None;
        let mut keep_commands = |update: &SessionUpdate| {
            if update.payload["sessionUpdate"] == "available_commands_update" {
                commands = Some(update.clone());
            }
        };
        let mut handler = NoopHandler;
        let result =
            self.request_streaming_with_handler(method, params, &mut keep_commands, &mut handler);
        self.unheard.extend(commands);
        result
    }

    /// Whether something is waiting that [`Self::pump_idle`] can handle
    /// without reading from the transport.
    pub fn has_buffered_input(&self) -> bool {
        !self.unheard.is_empty() || self.reader.buffer().contains(&b'\n')
    }

    /// Handle one line the agent sent while no request was waiting: a session
    /// update, one of its own requests, or a late reply. It reads one line, so
    /// call it once there is something to read. False once the agent has
    /// closed the stream.
    pub fn pump_idle(
        &mut self,
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
    ) -> Result<bool, AcpClientError> {
        use crate::json_lines::ObjectLine;
        if let Some(update) = self.unheard.pop_front() {
            on_update(&update);
            return Ok(true);
        }
        let line = crate::json_lines::read_object_line(&mut self.reader, |line, message| {
            AcpClientError::MalformedJson { line, message }
        })?;
        match line {
            ObjectLine::Object(message) => {
                if let Some((id, outcome)) = self.serve_inbound(&message, on_update, handler)? {
                    if self.unanswered.remove(&id.to_string()) {
                        self.late_reply = true;
                        return Ok(true);
                    }
                    // Nothing is waiting, so only an out-of-band request can
                    // still claim its reply.
                    crate::json_lines::try_deliver_oob_response(&self.oob_waiters, &id, outcome);
                }
                Ok(true)
            }
            ObjectLine::Skipped => Ok(true),
            ObjectLine::Closed => Ok(false),
        }
    }

    fn request_streaming_with_handler(
        &mut self,
        method: &str,
        params: Value,
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
    ) -> Result<Value, AcpClientError> {
        self.request_streaming_with_handler_on_sent(method, params, on_update, handler, &mut || {})
    }

    fn request_streaming_with_handler_on_sent(
        &mut self,
        method: &str,
        params: Value,
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
        on_sent: &mut dyn FnMut(),
    ) -> Result<Value, AcpClientError> {
        let id = self.next_id;
        self.next_id = self.next_id.checked_add(1).ok_or_else(|| {
            AcpClientError::InvalidMessage("JSON-RPC request id overflow".to_owned())
        })?;
        self.send_message(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        }))?;
        on_sent();
        let prompt = method == "session/prompt";
        if prompt {
            handler.prompt_sent();
        }
        self.receive_response(&json!(id), prompt, on_update, handler)
    }

    fn receive_response(
        &mut self,
        id: &Value,
        prompt: bool,
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
    ) -> Result<Value, AcpClientError> {
        loop {
            if prompt {
                for params in handler.ready_updates() {
                    on_update(&parse_session_update(&params)?);
                }
            }
            if prompt && handler.reply_ended_out_of_band() {
                self.unanswered.insert(id.to_string());
                return Ok(json!({ "stopReason": "end_turn" }));
            }
            let message = match self.read_message() {
                Err(AcpClientError::Io(error)) if error.kind() == io::ErrorKind::WouldBlock => {
                    continue;
                }
                // One broken line must not end a running turn: the agent is
                // told, and the answer is still waited for.
                Err(AcpClientError::MalformedJson { message, .. }) if prompt => {
                    eprintln!("[acp] ignored a malformed message: {message}");
                    self.send_message(&json!({
                        "jsonrpc": "2.0",
                        "id": null,
                        "error": { "code": -32700, "message": "Parse error" }
                    }))?;
                    continue;
                }
                message => message?,
            };
            let Some((response_id, outcome)) = self.serve_inbound(&message, on_update, handler)?
            else {
                continue;
            };
            if response_id != *id {
                if self.unanswered.remove(&response_id.to_string()) {
                    continue;
                }
                // Grok can send a synthetic reload reply between prompt turns.
                if response_id.as_str() == Some("skills-reload")
                    || crate::json_lines::try_deliver_oob_response(
                        &self.oob_waiters,
                        &response_id,
                        outcome,
                    )
                {
                    continue;
                }
                return Err(AcpClientError::InvalidMessage(format!(
                    "unexpected JSON-RPC response id {response_id}, expected {id}"
                )));
            }
            if let Some(error) = message.get("error") {
                let error = parse_rpc_error(error);
                if let AcpClientError::Rpc {
                    code,
                    message,
                    data,
                } = &error
                    && self
                        .dropped_check
                        .is_some_and(|check| check(*code, message, data.as_ref()))
                {
                    self.session_dropped = true;
                }
                return Err(error);
            }
            let result = message.get("result").ok_or_else(|| {
                AcpClientError::InvalidMessage(
                    "JSON-RPC response carries neither result nor error".to_owned(),
                )
            })?;
            let mut result = result.clone();
            self.shape_config_options(&mut result);
            return Ok(result);
        }
    }

    /// Serve an agent request or notification. A response is returned to the
    /// caller as its id and outcome.
    fn serve_inbound(
        &mut self,
        message: &Value,
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
    ) -> Result<Option<InboundResponse>, AcpClientError> {
        let object = message.as_object().ok_or_else(|| {
            AcpClientError::InvalidMessage("JSON-RPC message must be an object".to_owned())
        })?;
        if object.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            return Err(AcpClientError::InvalidMessage(
                "JSON-RPC message is missing jsonrpc 2.0".to_owned(),
            ));
        }

        if let Some(raw_method) = object.get("method") {
            let method_name = raw_method.as_str().ok_or_else(|| {
                AcpClientError::InvalidMessage("JSON-RPC method must be a string".to_owned())
            })?;
            if let Some(request_id) = object.get("id") {
                // Agent-initiated request: dispatch it to the handler and
                // answer with its result or error.
                let params = object.get("params").cloned().unwrap_or(Value::Null);
                self.dispatch_agent_request(request_id.clone(), method_name, params, handler)?;
            } else if method_name == "session/update" {
                let params = object.get("params").ok_or_else(|| {
                    AcpClientError::InvalidMessage(
                        "session/update notification is missing params".to_owned(),
                    )
                })?;
                let mut update = parse_session_update(params)?;
                self.shape_config_options(&mut update.payload);
                on_update(&update);
            } else {
                let params = object.get("params").unwrap_or(&Value::Null);
                let made = handler.extension_notification(method_name, params);
                self.run_extension(made, on_update)?;
            }
            return Ok(None);
        }

        let response_id = object.get("id").ok_or_else(|| {
            AcpClientError::InvalidMessage("JSON-RPC response is missing an id".to_owned())
        })?;
        let outcome = match object.get("error") {
            Some(error) => Err(parse_rpc_error(error).to_string()),
            None => Ok(object.get("result").cloned().unwrap_or(Value::Null)),
        };
        if let Some(method) = self.asked.remove(&response_id.to_string()) {
            let made = handler.extension_response(&method, outcome);
            self.run_extension(made, on_update)?;
            return Ok(None);
        }
        Ok(Some((response_id.clone(), outcome)))
    }

    fn run_extension(
        &mut self,
        made: Extension,
        on_update: &mut dyn FnMut(&SessionUpdate),
    ) -> Result<(), AcpClientError> {
        for params in &made.updates {
            on_update(&parse_session_update(params)?);
        }
        let Some((method, params)) = made.request else {
            return Ok(());
        };
        let id = self.next_id;
        self.next_id = self.next_id.checked_add(1).ok_or_else(|| {
            AcpClientError::InvalidMessage("JSON-RPC request id overflow".to_owned())
        })?;
        self.send_message(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        }))?;
        self.asked.insert(json!(id).to_string(), method);
        Ok(())
    }

    fn read_message(&mut self) -> Result<Value, AcpClientError> {
        crate::json_lines::read_object_message(
            &mut self.reader,
            AcpClientError::Closed,
            |line, message| AcpClientError::MalformedJson { line, message },
        )
    }

    fn send_message(&mut self, message: &Value) -> Result<(), AcpClientError> {
        crate::json_lines::write_message(&mut self.writer, message)?;
        Ok(())
    }

    fn send_notification(&mut self, method: &str, params: Value) -> Result<(), AcpClientError> {
        self.send_message(&json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        }))
    }

    fn dispatch_agent_request(
        &mut self,
        id: Value,
        method: &str,
        params: Value,
        handler: &mut dyn AcpClientHandler,
    ) -> Result<(), AcpClientError> {
        if handler.defer_reply(&id, method, &params) {
            return Ok(());
        }
        let outcome = match method {
            "session/request_permission" => handler.request_permission(params),
            "fs/read_text_file" => handler.fs_read_text_file(params),
            "fs/write_text_file" => handler.fs_write_text_file(params),
            "terminal/create" => handler.terminal_create(params),
            "terminal/output" => handler.terminal_output(params),
            "terminal/wait_for_exit" => handler.terminal_wait_for_exit(params),
            "terminal/kill" => handler.terminal_kill(params),
            "terminal/release" => handler.terminal_release(params),
            "elicitation/create" => handler.elicitation(params),
            _ => Err(RpcError::method_not_found(method)),
        };
        match outcome {
            Ok(result) => self.send_result(id, result),
            Err(error) => self.send_rpc_error(id, &error),
        }
    }

    fn send_result(&mut self, id: Value, result: Value) -> Result<(), AcpClientError> {
        self.send_message(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": result
        }))
    }

    fn send_rpc_error(&mut self, id: Value, error: &RpcError) -> Result<(), AcpClientError> {
        let mut payload = json!({
            "code": error.code,
            "message": error.message,
        });
        if let Some(data) = &error.data {
            payload["data"] = data.clone();
        }
        self.send_message(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": payload
        }))
    }
}

/// An agent process driven over its stdio pipes.
///
/// Dropping the process kills and reaps the child so a failed session cannot
/// leave an orphan behind.
pub struct AcpProcess {
    child: Child,
    client: AcpClient<ChildStdout, ChildStdin>,
}

impl AcpProcess {
    /// Spawn an agent with piped stdin and stdout and wrap it in a client.
    ///
    /// The command's stderr is left to the caller (inherit by default) so
    /// agent diagnostics stay visible.
    pub fn spawn(mut command: Command) -> Result<Self, AcpClientError> {
        command.stdin(Stdio::piped()).stdout(Stdio::piped());
        let mut child = command.spawn()?;
        let stdin = child.stdin.take().ok_or_else(|| {
            AcpClientError::InvalidMessage("spawned agent has no stdin pipe".to_owned())
        })?;
        let stdout = child.stdout.take().ok_or_else(|| {
            AcpClientError::InvalidMessage("spawned agent has no stdout pipe".to_owned())
        })?;
        Ok(Self {
            child,
            client: AcpClient::new(stdout, stdin),
        })
    }

    /// Operating-system process id.
    pub fn id(&self) -> u32 {
        self.child.id()
    }

    /// The ACP client side.
    pub fn client(&self) -> &AcpClient<ChildStdout, ChildStdin> {
        &self.client
    }

    /// The mutable ACP client side.
    pub fn client_mut(&mut self) -> &mut AcpClient<ChildStdout, ChildStdin> {
        &mut self.client
    }

    /// Send the child a kill signal.
    pub fn kill(&mut self) -> io::Result<()> {
        self.child.kill()
    }

    /// Wait for the child to exit.
    pub fn wait(&mut self) -> io::Result<ExitStatus> {
        self.child.wait()
    }
}

impl Drop for AcpProcess {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Run the native ACP provider transport selected by hostd's dedicated mode.
/// The transport owns one provider child and validates its JSONL stdio.
pub fn serve_acp_transport() -> io::Result<()> {
    crate::provider_transport::serve_provider_transport("acp")
}

/// Restore the optional-field tolerance of ACP 1.x before the 2.x SDK schema
/// sees incoming client requests. Returns true when the JSON value changed.
pub fn normalize_legacy_client_request(message: &mut Value) -> bool {
    let Some(envelope) = message.as_object_mut() else {
        return false;
    };
    if !envelope.contains_key("id") || !envelope.contains_key("params") {
        return false;
    }
    let Some(method) = envelope
        .get("method")
        .and_then(Value::as_str)
        .map(str::to_owned)
    else {
        return false;
    };
    let Some(params) = envelope.get_mut("params").and_then(Value::as_object_mut) else {
        return false;
    };
    let mut changed = false;
    match method.as_str() {
        "fs/read_text_file" => {
            for key in ["line", "limit"] {
                if params
                    .get(key)
                    .is_some_and(|value| !value.is_null() && !is_js_uint32(value))
                {
                    params.remove(key);
                    changed = true;
                }
            }
        }
        "terminal/create" => {
            if params.get("args").is_some_and(|value| !value.is_array()) {
                params.insert("args".to_owned(), Value::Array(Vec::new()));
                changed = true;
            }
            if let Some(args) = params.get_mut("args").and_then(Value::as_array_mut) {
                let original_len = args.len();
                args.retain(Value::is_string);
                changed |= args.len() != original_len;
            }
            if params.get("env").is_some_and(|value| !value.is_array()) {
                params.insert("env".to_owned(), Value::Array(Vec::new()));
                changed = true;
            }
            if let Some(env) = params.get_mut("env").and_then(Value::as_array_mut) {
                let original_len = env.len();
                env.retain(|entry| {
                    entry.as_object().is_some_and(|fields| {
                        fields.get("name").is_some_and(Value::is_string)
                            && fields.get("value").is_some_and(Value::is_string)
                    })
                });
                changed |= env.len() != original_len;
            }
            if params
                .get("cwd")
                .is_some_and(|value| !value.is_null() && !value.is_string())
            {
                params.remove("cwd");
                changed = true;
            }
            if params
                .get("outputByteLimit")
                .is_some_and(|value| !value.is_null() && !is_js_non_negative_integer(value))
            {
                params.remove("outputByteLimit");
                changed = true;
            }
        }
        _ => {}
    }
    changed
}

fn is_js_uint32(value: &Value) -> bool {
    value.as_f64().is_some_and(|number| {
        number.is_finite() && number.fract() == 0.0 && (0.0..=4_294_967_295.0).contains(&number)
    })
}

fn is_js_non_negative_integer(value: &Value) -> bool {
    value
        .as_f64()
        .is_some_and(|number| number.is_finite() && number.fract() == 0.0 && number >= 0.0)
}

/// Classify and normalize a parsed ACP JSON-RPC envelope for the shared native
/// transport. `noise` represents input the former TypeScript stream adapter
/// ignored, including non-envelopes and the synthetic skills-reload response.
pub fn classify_transport_message(message: &Value) -> Result<&'static str, String> {
    let Some(envelope) = message.as_object() else {
        return Ok("noise");
    };
    if envelope
        .get("jsonrpc")
        .is_some_and(|version| version != "2.0")
    {
        return Ok("noise");
    }
    if let Some(method) = envelope.get("method") {
        if method.as_str().is_none_or(str::is_empty) {
            return Ok("noise");
        }
        return if envelope.contains_key("id") {
            Ok("request")
        } else {
            Ok("notification")
        };
    }
    if envelope.contains_key("id")
        && envelope.contains_key("result") != envelope.contains_key("error")
    {
        if envelope.get("id").and_then(Value::as_str) == Some("skills-reload") {
            return Ok("noise");
        }
        return Ok("response");
    }
    Ok("noise")
}

/// JSON-RPC parse error previously synthesized by the TypeScript ACP stream
/// adapter. Keep the exact SDK wire shape and omit `data` when unavailable.
pub const TRANSPORT_PARSE_ERROR: &[u8] =
    br#"{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}"#;

/// Validate one outbound ACP JSON-RPC envelope before native JSONL encoding.
/// ACP clients may omit the optional version marker for compatibility; when
/// present it must be 2.0. A parse-error response with a null id is valid.
pub fn validate_transport_message(message: &Value) -> Result<(), String> {
    let envelope = message
        .as_object()
        .ok_or_else(|| "ACP message must be a JSON object".to_owned())?;
    if envelope
        .get("jsonrpc")
        .is_some_and(|version| version != "2.0")
    {
        return Err("ACP JSON-RPC version must be 2.0".to_owned());
    }
    if let Some(method) = envelope.get("method") {
        if !method.as_str().is_some_and(|method| !method.is_empty()) {
            return Err("ACP JSON-RPC method must be a non-empty string".to_owned());
        }
        return Ok(());
    }
    if envelope.contains_key("id")
        && envelope.contains_key("result") != envelope.contains_key("error")
    {
        return Ok(());
    }
    Err("ACP message is not a JSON-RPC request, notification, or response".to_owned())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewSessionResponse {
    session_id: String,
}

fn parse_prompt_response(result: Value) -> Result<PromptResponse, AcpClientError> {
    serde_json::from_value(result).map_err(|error| {
        AcpClientError::InvalidMessage(format!("invalid ACP session/prompt response: {error}"))
    })
}

fn ensure_session_id(session_id: &str) -> Result<(), AcpClientError> {
    if session_id.is_empty() {
        return Err(AcpClientError::EmptySessionId);
    }
    Ok(())
}

/// Reads the parameters of a `session/update`.
pub fn parse_session_update(params: &Value) -> Result<SessionUpdate, AcpClientError> {
    let session_id = params
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            AcpClientError::InvalidMessage(
                "session/update is missing a non-empty sessionId".to_owned(),
            )
        })?;
    let update = params.get("update").ok_or_else(|| {
        AcpClientError::InvalidMessage("session/update is missing the update object".to_owned())
    })?;
    let kind_name = update
        .get("sessionUpdate")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            AcpClientError::InvalidMessage(
                "session/update is missing a string sessionUpdate kind".to_owned(),
            )
        })?;
    let kind = match kind_name {
        "agent_message_chunk" => SessionUpdateKind::AgentMessageChunk(parse_content_block(update)?),
        "agent_thought_chunk" => SessionUpdateKind::AgentThoughtChunk(parse_content_block(update)?),
        "tool_call" => SessionUpdateKind::ToolCall {
            tool_call_id: parse_tool_call_id(update)?,
        },
        "tool_call_update" => SessionUpdateKind::ToolCallUpdate {
            tool_call_id: parse_tool_call_id(update)?,
        },
        other => SessionUpdateKind::Other(other.to_owned()),
    };
    Ok(SessionUpdate {
        session_id: session_id.to_owned(),
        kind,
        payload: update.clone(),
    })
}

fn parse_content_block(update: &Value) -> Result<ContentBlock, AcpClientError> {
    let content = update.get("content").ok_or_else(|| {
        AcpClientError::InvalidMessage(
            "session/update content chunk is missing the content block".to_owned(),
        )
    })?;
    serde_json::from_value(content.clone()).map_err(|error| {
        AcpClientError::InvalidMessage(format!("invalid session/update content: {error}"))
    })
}

fn parse_tool_call_id(update: &Value) -> Result<String, AcpClientError> {
    update
        .get("toolCallId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| {
            AcpClientError::InvalidMessage(
                "tool-call update is missing a non-empty toolCallId".to_owned(),
            )
        })
}

fn parse_rpc_error(value: &Value) -> AcpClientError {
    let code = value.get("code").and_then(Value::as_i64).unwrap_or(-32603);
    let message = value
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("unknown JSON-RPC error")
        .to_owned();
    AcpClientError::Rpc {
        code,
        message,
        data: value.get("data").cloned(),
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn scripted(lines: &[Value]) -> AcpClient<Cursor<Vec<u8>>, Vec<u8>> {
        let mut input = Vec::new();
        for line in lines {
            input.extend_from_slice(line.to_string().as_bytes());
            input.push(b'\n');
        }
        AcpClient::new(Cursor::new(input), Vec::new())
    }

    fn client_with_raw_input(input: &str) -> AcpClient<Cursor<Vec<u8>>, Vec<u8>> {
        AcpClient::new(Cursor::new(input.as_bytes().to_vec()), Vec::new())
    }

    #[test]
    fn a_broken_line_during_a_prompt_does_not_fail_it() {
        let reply = json!({"jsonrpc":"2.0","id":1,"result":{"stopReason":"end_turn"}});
        let mut client = client_with_raw_input(&format!("{{not json\n{reply}\n"));
        let response = client
            .session_prompt("s1", &[ContentBlock::text("hello")], &mut |_| {})
            .expect("the prompt is answered");
        assert_eq!(response.stop_reason, "end_turn");
    }

    #[test]
    fn classifies_acp_requests_notifications_and_responses() {
        assert_eq!(
            classify_transport_message(&json!({"jsonrpc":"2.0","id":1,"method":"session/new"})),
            Ok("request")
        );
        assert_eq!(
            classify_transport_message(&json!({"jsonrpc":"2.0","method":"session/update"})),
            Ok("notification")
        );
        assert_eq!(
            classify_transport_message(&json!({"jsonrpc":"2.0","id":"r","result":{}})),
            Ok("response")
        );
    }

    #[test]
    fn classifies_unknown_envelopes_as_noise() {
        assert_eq!(classify_transport_message(&json!(null)), Ok("noise"));
        assert_eq!(
            classify_transport_message(&json!({"jsonrpc":"1.0","method":"x"})),
            Ok("noise")
        );
        assert_eq!(
            classify_transport_message(&json!({"id":1,"result":{},"error":{}})),
            Ok("noise")
        );
    }

    #[test]
    fn suppresses_the_legacy_skills_reload_response_but_not_other_responses() {
        assert_eq!(
            classify_transport_message(&json!({"jsonrpc":"2.0","id":"skills-reload","result":{}})),
            Ok("noise")
        );
        assert_eq!(
            classify_transport_message(&json!({"jsonrpc":"2.0","id":"other","result":{}})),
            Ok("response")
        );
        assert!(
            serde_json::from_slice::<Value>(TRANSPORT_PARSE_ERROR).is_ok_and(|value| {
                value
                    == json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}})
            })
        );
    }

    #[test]
    fn restores_legacy_optional_parameter_tolerance_for_client_requests() {
        let mut read = json!({
            "jsonrpc":"2.0", "id":1, "method":"fs/read_text_file",
            "params":{"line":"bad", "limit":-1, "path":"/x", "vendor":true}
        });
        assert!(normalize_legacy_client_request(&mut read));
        assert_eq!(
            read,
            json!({"jsonrpc":"2.0","id":1,"method":"fs/read_text_file","params":{"path":"/x","vendor":true}})
        );

        let mut create = json!({
            "jsonrpc":"2.0", "id":2, "method":"terminal/create",
            "params":{
                "args":["a",1,"b"],
                "env":[{"name":"A","value":"1"},{"bad":1},{"name":"MISSING"}],
                "cwd":1, "outputByteLimit":-1, "vendor":"preserved"
            }
        });
        assert!(normalize_legacy_client_request(&mut create));
        assert_eq!(
            create["params"],
            json!({"args":["a","b"],"env":[{"name":"A","value":"1"}],"vendor":"preserved"})
        );

        let mut valid = json!({
            "jsonrpc":"2.0", "id":3, "method":"terminal/create",
            "params":{"args":["a"],"env":[],"cwd":null,"outputByteLimit":1.0}
        });
        assert!(!normalize_legacy_client_request(&mut valid));
        assert_eq!(valid["params"]["outputByteLimit"], json!(1.0));
    }

    #[test]
    fn legacy_tolerance_is_limited_to_matching_requests_and_preserves_nulls() {
        let mut notification = json!({
            "jsonrpc":"2.0", "method":"terminal/create",
            "params":{"args":1,"cwd":null,"outputByteLimit":null}
        });
        assert!(!normalize_legacy_client_request(&mut notification));
        assert_eq!(notification["params"]["args"], json!(1));

        let mut extension = json!({
            "jsonrpc":"2.0", "id":4, "method":"vendor/terminal.create",
            "params":{"args":1}
        });
        assert!(!normalize_legacy_client_request(&mut extension));
        assert_eq!(extension["params"]["args"], json!(1));

        let mut nulls = json!({
            "jsonrpc":"2.0", "id":5, "method":"terminal/create",
            "params":{"cwd":null,"outputByteLimit":null}
        });
        assert!(!normalize_legacy_client_request(&mut nulls));
        assert_eq!(nulls["params"]["cwd"], Value::Null);
        assert_eq!(nulls["params"]["outputByteLimit"], Value::Null);
    }

    #[test]
    fn validates_outbound_acp_parse_errors_and_rejects_invalid_envelopes() {
        assert!(
            validate_transport_message(&json!({
                "jsonrpc": "2.0",
                "id": null,
                "error": { "code": -32700, "message": "Parse error" }
            }))
            .is_ok()
        );
        assert!(
            validate_transport_message(&json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {}
            }))
            .is_ok()
        );
        assert!(validate_transport_message(&json!({"jsonrpc":"2.0","method":""})).is_err());
        assert!(validate_transport_message(&json!({"jsonrpc":"1.0","method":"x"})).is_err());
        assert!(validate_transport_message(&json!({"result":{},"error":{}})).is_err());
    }

    fn written_messages(writer: &[u8]) -> Vec<Value> {
        writer
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| serde_json::from_slice(line).expect("written JSON"))
            .collect()
    }

    #[derive(Default)]
    struct RecordingHandler {
        calls: Vec<&'static str>,
        permission_params: Value,
    }

    impl AcpClientHandler for RecordingHandler {
        fn request_permission(&mut self, params: Value) -> Result<Value, RpcError> {
            self.calls.push("session/request_permission");
            self.permission_params = params;
            Ok(json!({
                "outcome": { "outcome": "selected", "optionId": "allow-once" }
            }))
        }

        fn fs_read_text_file(&mut self, _params: Value) -> Result<Value, RpcError> {
            self.calls.push("fs/read_text_file");
            Ok(json!({ "content": "file body" }))
        }

        fn fs_write_text_file(&mut self, _params: Value) -> Result<Value, RpcError> {
            self.calls.push("fs/write_text_file");
            Ok(json!({}))
        }

        fn terminal_create(&mut self, _params: Value) -> Result<Value, RpcError> {
            self.calls.push("terminal/create");
            Ok(json!({ "terminalId": "terminal-1" }))
        }

        fn terminal_output(&mut self, _params: Value) -> Result<Value, RpcError> {
            self.calls.push("terminal/output");
            Ok(json!({ "output": "done", "truncated": false }))
        }

        fn terminal_wait_for_exit(&mut self, _params: Value) -> Result<Value, RpcError> {
            self.calls.push("terminal/wait_for_exit");
            Ok(json!({ "exitCode": 0 }))
        }

        fn terminal_kill(&mut self, _params: Value) -> Result<Value, RpcError> {
            self.calls.push("terminal/kill");
            Ok(json!({}))
        }

        fn terminal_release(&mut self, _params: Value) -> Result<Value, RpcError> {
            self.calls.push("terminal/release");
            Ok(json!({}))
        }
    }

    struct FailingHandler;

    impl AcpClientHandler for FailingHandler {
        fn terminal_create(&mut self, _params: Value) -> Result<Value, RpcError> {
            let mut error = RpcError::new(-32602, "missing command");
            error.data = Some(json!({ "field": "command" }));
            Err(error)
        }
    }

    fn initialize_response(protocol_version: u32) -> Value {
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "result": {
                "protocolVersion": protocol_version,
                "agentCapabilities": {
                    "loadSession": true,
                    "promptCapabilities": {
                        "image": true,
                        "audio": false,
                        "embeddedContext": true
                    },
                    "mcpCapabilities": {
                        "http": true,
                        "sse": false
                    }
                },
                "agentInfo": {
                    "name": "fake-agent",
                    "version": "0.1.0"
                },
                "authMethods": []
            }
        })
    }

    #[test]
    fn initialize_validates_protocol_version_and_agent_capabilities() {
        let mut client = scripted(&[initialize_response(PROTOCOL_VERSION)]);
        let initialized = client
            .initialize(&ClientInfo::new("poracode", "0.1.0"))
            .expect("initialize");

        assert_eq!(initialized.protocol_version, PROTOCOL_VERSION);
        assert!(initialized.agent_capabilities.load_session);
        assert!(initialized.agent_capabilities.prompt_capabilities.image);
        assert!(!initialized.agent_capabilities.prompt_capabilities.audio);
        assert!(
            initialized
                .agent_capabilities
                .prompt_capabilities
                .embedded_context
        );
        assert!(initialized.agent_capabilities.mcp_capabilities.http);
        assert!(!initialized.agent_capabilities.mcp_capabilities.sse);
        assert_eq!(
            initialized
                .agent_info
                .as_ref()
                .map(|info| info.name.as_str()),
            Some("fake-agent")
        );

        let requests = written_messages(client.writer());
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0]["jsonrpc"], "2.0");
        assert_eq!(requests[0]["method"], "initialize");
        assert_eq!(requests[0]["params"]["protocolVersion"], PROTOCOL_VERSION);
        assert_eq!(requests[0]["params"]["clientInfo"]["name"], "poracode");
        assert_eq!(
            requests[0]["params"]["clientCapabilities"]["terminal"],
            false
        );
        assert_eq!(
            requests[0]["params"]["clientCapabilities"]["fs"]["readTextFile"],
            false
        );
        assert_eq!(
            requests[0]["params"]["clientCapabilities"]["fs"]["writeTextFile"],
            false
        );
    }

    #[test]
    fn initialize_with_capabilities_advertises_the_served_client_methods() {
        let mut client = scripted(&[initialize_response(PROTOCOL_VERSION)]);
        client
            .initialize_with_capabilities(
                &ClientInfo::new("poracode", "0.1.0"),
                AcpClientCapabilities {
                    fs_read: true,
                    fs_write: false,
                    terminal: true,
                },
            )
            .expect("initialize");

        let requests = written_messages(client.writer());
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0]["method"], "initialize");
        assert!(
            requests[0]["params"]["clientCapabilities"]["fs"]["readTextFile"]
                .as_bool()
                .expect("readTextFile")
        );
        assert!(
            !requests[0]["params"]["clientCapabilities"]["fs"]["writeTextFile"]
                .as_bool()
                .expect("writeTextFile")
        );
        assert!(
            requests[0]["params"]["clientCapabilities"]["terminal"]
                .as_bool()
                .expect("terminal")
        );
    }

    #[test]
    fn initialize_rejects_an_unsupported_protocol_version() {
        for version in [0, PROTOCOL_VERSION + 1] {
            let mut client = scripted(&[initialize_response(version)]);
            match client.initialize(&ClientInfo::new("poracode", "0.1.0")) {
                Err(AcpClientError::UnsupportedProtocolVersion {
                    supported,
                    received,
                }) => {
                    assert_eq!(supported, PROTOCOL_VERSION);
                    assert_eq!(received, version);
                }
                other => panic!("expected a protocol version rejection, got {other:?}"),
            }
        }
    }

    #[test]
    fn initialize_validates_the_agent_capability_shape() {
        let mut response = initialize_response(PROTOCOL_VERSION);
        response["result"]["agentCapabilities"]["promptCapabilities"]["image"] = json!("yes");
        let mut client = scripted(&[response]);
        match client.initialize(&ClientInfo::new("poracode", "0.1.0")) {
            Err(AcpClientError::InvalidMessage(message)) => {
                assert!(message.contains("initialize response"), "{message}");
            }
            other => panic!("expected an invalid capability rejection, got {other:?}"),
        }
    }

    #[test]
    fn session_options_are_retained_and_selection_requests_use_wire_values() {
        let options = json!([{"id":"model","type":"select","category":"model","currentValue":"a"}]);
        let mut client = scripted(&[
            json!({"jsonrpc":"2.0","id":1,"result":{"sessionId":"s","configOptions":options}}),
            json!({"jsonrpc":"2.0","id":2,"result":{"configOptions":[]}}),
            json!({"jsonrpc":"2.0","id":3,"result":{}}),
        ]);
        let opened = client.session_new_outcome("/work", &[]).expect("open");
        assert_eq!(opened.config_options, Some(options));
        client
            .session_set_config_option("s", "model", "b")
            .expect("select");
        client
            .session_set_model("s", "legacy")
            .expect("legacy select");
        let requests = written_messages(client.writer());
        assert_eq!(requests[1]["method"], "session/set_config_option");
        assert_eq!(
            requests[1]["params"],
            json!({"sessionId":"s","configId":"model","value":"b"})
        );
        assert_eq!(requests[2]["method"], "session/set_model");
        assert_eq!(
            requests[2]["params"],
            json!({"sessionId":"s","modelId":"legacy"})
        );
    }

    #[test]
    fn session_new_returns_the_session_id_and_sends_cwd_and_mcp_servers() {
        let mut client = scripted(&[json!({
            "jsonrpc": "2.0",
            "id": 1,
            "result": { "sessionId": "session-1" }
        })]);
        let servers = [
            McpServer::stdio("poracode", "poracode-mcp", vec!["--stdio".to_owned()]),
            McpServer::Http {
                name: "remote".to_owned(),
                url: "https://example.test/mcp".to_owned(),
                headers: vec![HttpHeader {
                    name: "Authorization".to_owned(),
                    value: "Bearer token".to_owned(),
                }],
            },
            McpServer::Sse {
                name: "events".to_owned(),
                url: "https://example.test/sse".to_owned(),
                headers: Vec::new(),
            },
        ];

        let session_id = client
            .session_new("/work/project", &servers)
            .expect("session/new");

        assert_eq!(session_id, "session-1");
        let requests = written_messages(client.writer());
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0]["method"], "session/new");
        assert_eq!(requests[0]["params"]["cwd"], "/work/project");
        assert_eq!(
            requests[0]["params"]["mcpServers"],
            json!([
                {"name": "poracode", "command": "poracode-mcp", "args": ["--stdio"], "env": []},
                {"type": "http", "name": "remote", "url": "https://example.test/mcp",
                    "headers": [{"name": "Authorization", "value": "Bearer token"}]},
                {"type": "sse", "name": "events", "url": "https://example.test/sse", "headers": []},
            ])
        );
    }

    #[test]
    fn session_resume_preserves_required_empty_mcp_arrays() {
        let mut client = scripted(&[json!({"jsonrpc":"2.0","id":1,"result":{}})]);
        let servers = [
            McpServer::stdio("local", "tool", vec![]),
            McpServer::Http {
                name: "remote".to_owned(),
                url: "https://example.test/mcp".to_owned(),
                headers: vec![],
            },
            McpServer::Sse {
                name: "events".to_owned(),
                url: "https://example.test/sse".to_owned(),
                headers: vec![],
            },
        ];
        client
            .session_resume("existing", "/work/project", &servers, &mut |_| {})
            .expect("session/resume");
        let requests = written_messages(client.writer());
        let sent = &requests[0]["params"]["mcpServers"];
        assert_eq!(sent[0]["args"], json!([]));
        assert_eq!(sent[0]["env"], json!([]));
        assert_eq!(sent[1]["headers"], json!([]));
        assert_eq!(sent[2]["headers"], json!([]));
    }

    #[test]
    fn session_new_rejects_an_empty_session_id() {
        let mut client = scripted(&[json!({
            "jsonrpc": "2.0",
            "id": 1,
            "result": { "sessionId": "" }
        })]);
        assert!(matches!(
            client.session_new("/work", &[]),
            Err(AcpClientError::EmptySessionId)
        ));
    }

    #[test]
    fn session_prompt_dispatches_streaming_updates_until_the_turn_response() {
        let updates = [
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "session-1",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "Hello" }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "session-1",
                    "update": {
                        "sessionUpdate": "agent_thought_chunk",
                        "content": { "type": "text", "text": "Thinking" }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "session-1",
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "tool-1",
                        "title": "Read file",
                        "kind": "read",
                        "status": "pending"
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "session-1",
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "tool-1",
                        "status": "completed"
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "session-1",
                    "update": {
                        "sessionUpdate": "available_commands_update",
                        "availableCommands": []
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "session-1",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "future_content", "value": 1 }
                    }
                }
            }),
        ];
        let mut lines = updates.to_vec();
        lines.push(json!({
            "jsonrpc": "2.0",
            "id": 1,
            "result": { "stopReason": "end_turn", "usage": {"totalTokens": 42} }
        }));
        let mut client = scripted(&lines);
        let mut seen = Vec::new();

        let response = client
            .session_prompt("session-1", &[ContentBlock::text("Ping")], &mut |update| {
                seen.push(update.clone())
            })
            .expect("session/prompt");

        assert_eq!(response.stop_reason, "end_turn");
        assert_eq!(response.usage["totalTokens"], 42);
        assert_eq!(seen.len(), 6);
        assert_eq!(seen[0].session_id, "session-1");
        assert_eq!(
            seen[0].kind,
            SessionUpdateKind::AgentMessageChunk(ContentBlock::Text {
                text: "Hello".to_owned()
            })
        );
        assert_eq!(
            seen[1].kind,
            SessionUpdateKind::AgentThoughtChunk(ContentBlock::Text {
                text: "Thinking".to_owned()
            })
        );
        assert_eq!(
            seen[2].kind,
            SessionUpdateKind::ToolCall {
                tool_call_id: "tool-1".to_owned()
            }
        );
        assert_eq!(
            seen[3].kind,
            SessionUpdateKind::ToolCallUpdate {
                tool_call_id: "tool-1".to_owned()
            }
        );
        assert_eq!(
            seen[4].kind,
            SessionUpdateKind::Other("available_commands_update".to_owned())
        );
        assert_eq!(
            seen[5].kind,
            SessionUpdateKind::AgentMessageChunk(ContentBlock::Unknown)
        );

        let requests = written_messages(client.writer());
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0]["method"], "session/prompt");
        assert_eq!(requests[0]["params"]["sessionId"], "session-1");
        assert_eq!(requests[0]["params"]["prompt"][0]["type"], "text");
        assert_eq!(requests[0]["params"]["prompt"][0]["text"], "Ping");
    }

    #[test]
    fn grok_skills_reload_does_not_consume_the_next_prompt_response() {
        let mut client = scripted(&[
            json!({"jsonrpc":"2.0","id":1,"result":{"stopReason":"end_turn"}}),
            json!({"jsonrpc":"2.0","id":"skills-reload","result":{}}),
            json!({"jsonrpc":"2.0","id":2,"result":{"stopReason":"cancelled"}}),
        ]);
        for expected in ["end_turn", "cancelled"] {
            let result = client
                .session_prompt("session-1", &[], &mut |_| {})
                .expect("prompt");
            assert_eq!(result.stop_reason, expected);
        }
    }

    #[test]
    fn session_prompt_answers_agent_requests_and_keeps_reading() {
        let mut client = scripted(&[
            json!({
                "jsonrpc": "2.0",
                "id": 99,
                "method": "session/request_permission",
                "params": { "sessionId": "session-1" }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": { "stopReason": "end_turn" }
            }),
        ]);
        let mut updates = 0;
        client
            .session_prompt("session-1", &[], &mut |_| updates += 1)
            .expect("session/prompt");
        assert_eq!(updates, 0);

        let requests = written_messages(client.writer());
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0]["method"], "session/prompt");
        assert_eq!(requests[1]["id"], 99);
        assert_eq!(requests[1]["error"]["code"], -32601);
        assert!(
            requests[1]["error"]["message"]
                .as_str()
                .expect("message")
                .contains("session/request_permission")
        );
    }

    #[test]
    fn session_prompt_with_handler_dispatches_every_client_method() {
        let methods = [
            "session/request_permission",
            "fs/read_text_file",
            "fs/write_text_file",
            "terminal/create",
            "terminal/output",
            "terminal/wait_for_exit",
            "terminal/kill",
            "terminal/release",
        ];
        let mut lines = Vec::new();
        for (index, method) in methods.iter().enumerate() {
            lines.push(json!({
                "jsonrpc": "2.0",
                "id": 100 + index,
                "method": method,
                "params": { "sessionId": "session-1", "index": index }
            }));
        }
        lines.push(json!({
            "jsonrpc": "2.0",
            "id": 1,
            "result": { "stopReason": "end_turn" }
        }));
        let mut client = scripted(&lines);
        let mut handler = RecordingHandler::default();

        let response = client
            .session_prompt_with_handler(
                "session-1",
                &[ContentBlock::text("Ping")],
                &mut |_| {},
                &mut handler,
            )
            .expect("session/prompt");

        assert_eq!(response.stop_reason, "end_turn");
        assert_eq!(handler.calls, methods);
        assert_eq!(handler.permission_params["sessionId"], "session-1");
        assert_eq!(handler.permission_params["index"], 0);

        let messages = written_messages(client.writer());
        assert_eq!(messages[0]["method"], "session/prompt");
        assert_eq!(messages.len(), methods.len() + 1);
        assert_eq!(messages[1]["result"]["outcome"]["optionId"], "allow-once");
        assert_eq!(messages[2]["result"]["content"], "file body");
        assert_eq!(messages[4]["result"]["terminalId"], "terminal-1");
        assert_eq!(messages[5]["result"]["output"], "done");
        assert_eq!(messages[6]["result"]["exitCode"], 0);
        for (index, _) in methods.iter().enumerate() {
            assert_eq!(messages[index + 1]["id"], 100 + index as u64);
            assert!(messages[index + 1].get("error").is_none());
        }
    }

    #[test]
    fn elicitation_is_advertised_and_answered() {
        let mut client = scripted(&[
            initialize_response(PROTOCOL_VERSION),
            json!({
                "jsonrpc": "2.0",
                "id": 70,
                "method": "elicitation/create",
                "params": { "sessionId": "session-1", "mode": "form", "message": "Name?" }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "result": { "stopReason": "end_turn" }
            }),
        ]);
        client
            .initialize(&ClientInfo::new("poracode", "0.1.0"))
            .expect("initialize");
        client
            .session_prompt_with_handler("session-1", &[], &mut |_| {}, &mut NoopHandler)
            .expect("session/prompt");

        let messages = written_messages(client.writer());
        assert_eq!(
            messages[0]["params"]["clientCapabilities"]["elicitation"],
            json!({ "form": {}, "url": {} })
        );
        // A client with no way to ask turns the request down.
        assert_eq!(messages[2]["id"], 70);
        assert_eq!(messages[2]["result"], json!({ "action": "decline" }));
    }

    #[test]
    fn idle_lines_are_served_one_at_a_time() {
        let mut client = scripted(&[
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {"sessionId": "session-1", "update": {"sessionUpdate": "plan"}}
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 9,
                "method": "terminal/create",
                "params": {"sessionId": "session-1"}
            }),
            json!({"jsonrpc": "2.0", "id": "late", "result": {}}),
        ]);
        let mut updates = 0;
        let mut handler = FailingHandler;
        for _ in 0..3 {
            assert!(
                client
                    .pump_idle(&mut |_| updates += 1, &mut handler)
                    .expect("idle line")
            );
        }
        assert_eq!(updates, 1);
        assert_eq!(written_messages(client.writer())[0]["id"], 9);
        assert!(
            !client
                .pump_idle(&mut |_| {}, &mut handler)
                .expect("closed stream")
        );
    }

    #[test]
    fn commands_sent_while_the_session_opens_are_kept() {
        let mut client = scripted(&[
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {"sessionId": "session-1", "update": {
                    "sessionUpdate": "available_commands_update",
                    "availableCommands": [{"name": "init"}]
                }}
            }),
            json!({"jsonrpc": "2.0", "id": 1, "result": {"sessionId": "session-1"}}),
        ]);
        client
            .session_new_outcome("/work", &[])
            .expect("session/new");
        assert!(client.has_buffered_input());
        let mut heard = Vec::new();
        client
            .pump_idle(
                &mut |update| heard.push(update.payload.clone()),
                &mut NoopHandler,
            )
            .expect("kept update");
        assert_eq!(heard[0]["availableCommands"][0]["name"], "init");
        assert!(!client.has_buffered_input());
    }

    #[test]
    fn a_deferred_reply_is_left_to_the_handler() {
        struct Deferring(Vec<Value>);
        impl AcpClientHandler for Deferring {
            fn defer_reply(&mut self, id: &Value, method: &str, _params: &Value) -> bool {
                self.0.push(id.clone());
                method == "terminal/wait_for_exit"
            }
        }
        let mut client = scripted(&[
            json!({
                "jsonrpc": "2.0",
                "id": 70,
                "method": "terminal/wait_for_exit",
                "params": { "sessionId": "session-1" }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": { "stopReason": "end_turn" }
            }),
        ]);
        let mut handler = Deferring(Vec::new());
        client
            .session_prompt_with_handler("session-1", &[], &mut |_| {}, &mut handler)
            .expect("session/prompt");

        assert_eq!(handler.0, [json!(70)]);
        assert_eq!(written_messages(client.writer()).len(), 1);
    }

    #[test]
    fn a_handler_error_is_returned_to_the_agent_and_the_turn_continues() {
        let mut client = scripted(&[
            json!({
                "jsonrpc": "2.0",
                "id": 70,
                "method": "terminal/create",
                "params": { "sessionId": "session-1" }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": { "stopReason": "end_turn" }
            }),
        ]);
        let mut handler = FailingHandler;

        let response = client
            .session_prompt_with_handler("session-1", &[], &mut |_| {}, &mut handler)
            .expect("session/prompt");

        assert_eq!(response.stop_reason, "end_turn");
        let messages = written_messages(client.writer());
        assert_eq!(messages[1]["id"], 70);
        assert_eq!(messages[1]["error"]["code"], -32602);
        assert_eq!(messages[1]["error"]["message"], "missing command");
        assert_eq!(messages[1]["error"]["data"]["field"], "command");
    }

    #[test]
    fn an_unknown_agent_request_is_still_answered_method_not_found() {
        let mut client = scripted(&[
            json!({
                "jsonrpc": "2.0",
                "id": 71,
                "method": "session/elicitation",
                "params": {}
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": { "stopReason": "end_turn" }
            }),
        ]);
        let mut handler = NoopHandler;

        client
            .session_prompt_with_handler("session-1", &[], &mut |_| {}, &mut handler)
            .expect("session/prompt");

        let messages = written_messages(client.writer());
        assert_eq!(messages[1]["error"]["code"], -32601);
        assert!(
            messages[1]["error"]["message"]
                .as_str()
                .expect("message")
                .contains("session/elicitation")
        );
    }

    #[test]
    fn a_default_handler_answers_every_client_method_with_method_not_found() {
        let methods = [
            "session/request_permission",
            "fs/read_text_file",
            "fs/write_text_file",
            "terminal/create",
            "terminal/output",
            "terminal/wait_for_exit",
            "terminal/kill",
            "terminal/release",
        ];
        let mut lines = Vec::new();
        for (index, method) in methods.iter().enumerate() {
            lines.push(json!({
                "jsonrpc": "2.0",
                "id": 100 + index,
                "method": method,
                "params": {}
            }));
        }
        lines.push(json!({
            "jsonrpc": "2.0",
            "id": 1,
            "result": { "stopReason": "end_turn" }
        }));
        let mut client = scripted(&lines);

        client
            .session_prompt("session-1", &[], &mut |_| {})
            .expect("session/prompt");

        let messages = written_messages(client.writer());
        assert_eq!(messages.len(), methods.len() + 1);
        for (index, method) in methods.iter().enumerate() {
            assert_eq!(messages[index + 1]["id"], 100 + index as u64);
            assert_eq!(messages[index + 1]["error"]["code"], -32601);
            assert!(
                messages[index + 1]["error"]["message"]
                    .as_str()
                    .expect("message")
                    .contains(method)
            );
        }
    }

    #[test]
    fn prompt_dispatch_callback_runs_before_response_read() {
        use std::cell::Cell;
        use std::io::{BufRead, Read};
        use std::rc::Rc;

        struct CheckedReader {
            dispatched: Rc<Cell<bool>>,
            data: std::io::Cursor<Vec<u8>>,
        }
        impl Read for CheckedReader {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                assert!(self.dispatched.get());
                self.data.read(buf)
            }
        }
        impl BufRead for CheckedReader {
            fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
                assert!(self.dispatched.get());
                self.data.fill_buf()
            }
            fn consume(&mut self, amount: usize) {
                self.data.consume(amount);
            }
        }

        let dispatched = Rc::new(Cell::new(false));
        let reader = CheckedReader {
            dispatched: Rc::clone(&dispatched),
            data: std::io::Cursor::new(
                b"{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"stopReason\":\"cancelled\"}}\n"
                    .to_vec(),
            ),
        };
        let mut client = AcpClient::new(reader, Vec::<u8>::new());
        let mut handler = NoopHandler;
        let result = client.session_prompt_with_handler_on_sent(
            "session-1",
            &[ContentBlock::text("hello")],
            &mut |_| {},
            &mut handler,
            &mut || dispatched.set(true),
        );
        assert!(result.is_ok());
        assert!(dispatched.get());
    }

    #[test]
    fn a_steer_reply_is_awaited_after_the_prompt_it_joined() {
        let mut client = scripted(&[
            json!({"jsonrpc":"2.0","id":1,"result":{"stopReason":"end_turn"}}),
            json!({
                "jsonrpc":"2.0",
                "method":"session/update",
                "params":{"sessionId":"s1","update":{
                    "sessionUpdate":"agent_message_chunk",
                    "content":{"type":"text","text":"steered"}
                }}
            }),
            json!({"jsonrpc":"2.0","id":"poracode-steer-1","result":{"stopReason":"end_turn"}}),
        ]);
        let mut updates = 0;
        let mut on_update = |_: &SessionUpdate| updates += 1;
        client
            .session_prompt("s1", &[ContentBlock::text("hello")], &mut on_update)
            .expect("prompt");
        client
            .session_prompt_reply("poracode-steer-1", &mut on_update, &mut NoopHandler)
            .expect("steer reply");
        assert_eq!(updates, 1);
    }

    #[test]
    fn session_cancel_sends_a_json_rpc_notification() {
        let mut client = scripted(&[]);
        client.session_cancel("session-1").expect("session/cancel");

        let requests = written_messages(client.writer());
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0]["jsonrpc"], "2.0");
        assert_eq!(requests[0]["method"], "session/cancel");
        assert_eq!(requests[0]["params"]["sessionId"], "session-1");
        assert!(requests[0].get("id").is_none());
    }

    #[test]
    fn text_an_agent_prints_to_stdout_is_skipped() {
        let input = format!(
            "Welcome to the agent!\n\n[warn] slow start\n\u{feff}  {}\n",
            initialize_response(PROTOCOL_VERSION)
        );
        let mut client = client_with_raw_input(&input);
        client
            .initialize(&ClientInfo::new("poracode", "0.1.0"))
            .expect("initialize");
    }

    #[test]
    fn malformed_json_lines_are_reported_with_the_offending_line() {
        let mut client = client_with_raw_input("{not json\n");
        match client.initialize(&ClientInfo::new("poracode", "0.1.0")) {
            Err(AcpClientError::MalformedJson { line, .. }) => assert_eq!(line, "{not json"),
            other => panic!("expected a malformed JSON error, got {other:?}"),
        }
    }

    #[test]
    fn invalid_json_rpc_envelopes_are_protocol_errors() {
        let mut client = client_with_raw_input("{\"id\":1,\"result\":{}}\n");
        match client.initialize(&ClientInfo::new("poracode", "0.1.0")) {
            Err(AcpClientError::InvalidMessage(message)) => {
                assert!(message.contains("jsonrpc"), "{message}");
            }
            other => panic!("expected an invalid-envelope error, got {other:?}"),
        }

        let mut client = client_with_raw_input("{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{}}\n");
        match client.initialize(&ClientInfo::new("poracode", "0.1.0")) {
            Err(AcpClientError::InvalidMessage(message)) => {
                assert!(message.contains("unexpected"), "{message}");
            }
            other => panic!("expected an unexpected-id error, got {other:?}"),
        }

        let mut client = client_with_raw_input(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32602,\"message\":\"Invalid params\",\"data\":{\"field\":\"cwd\"}}}\n",
        );
        match client.initialize(&ClientInfo::new("poracode", "0.1.0")) {
            Err(AcpClientError::Rpc {
                code,
                message,
                data,
            }) => {
                assert_eq!(code, -32602);
                assert_eq!(message, "Invalid params");
                assert_eq!(data.expect("error data")["field"], "cwd");
            }
            other => panic!("expected an RPC error, got {other:?}"),
        }
    }

    #[test]
    fn session_load_resume_and_close_round_trip_capabilities_and_replay() {
        let mut client = scripted(&[
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": {
                    "protocolVersion": 1,
                    "agentCapabilities": {
                        "loadSession": true,
                        "sessionCapabilities": {
                            "resume": {},
                            "close": {}
                        }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "ses-1",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "replayed" }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "result": {
                    "modes": { "currentModeId": "default" },
                    "configOptions": []
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "result": {
                    "sessionId": "ses-1-resumed"
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 4,
                "result": {}
            }),
        ]);
        let init = client
            .initialize(&ClientInfo::new("poracode", "0.1.0"))
            .expect("initialize");
        assert!(init.agent_capabilities.load_session);
        assert!(
            init.agent_capabilities
                .session_capabilities
                .supports_resume()
        );
        assert!(
            init.agent_capabilities
                .session_capabilities
                .supports_close()
        );

        let mut replayed = Vec::new();
        let loaded = client
            .session_load("ses-1", "/repo", &[], &mut |update| {
                replayed.push(update.clone())
            })
            .expect("session/load");
        assert_eq!(loaded.session_id, "ses-1");
        assert_eq!(replayed.len(), 1);
        assert_eq!(
            replayed[0].kind,
            SessionUpdateKind::AgentMessageChunk(ContentBlock::Text {
                text: "replayed".to_owned()
            })
        );

        let resumed = client
            .session_resume("ses-1", "/repo", &[], &mut |_| {})
            .expect("session/resume");
        assert_eq!(resumed.session_id, "ses-1-resumed");

        client
            .session_close("ses-1-resumed")
            .expect("session/close");

        let requests = written_messages(client.writer());
        assert_eq!(requests[1]["method"], "session/load");
        assert_eq!(requests[1]["params"]["sessionId"], "ses-1");
        assert_eq!(requests[2]["method"], "session/resume");
        assert_eq!(requests[2]["params"]["sessionId"], "ses-1");
        assert_eq!(requests[3]["method"], "session/close");
        assert_eq!(requests[3]["params"]["sessionId"], "ses-1-resumed");
    }

    #[test]
    fn a_closed_stream_is_reported_before_a_response_arrives() {
        let mut client = scripted(&[]);
        assert!(matches!(
            client.initialize(&ClientInfo::new("poracode", "0.1.0")),
            Err(AcpClientError::Closed)
        ));
    }
}
