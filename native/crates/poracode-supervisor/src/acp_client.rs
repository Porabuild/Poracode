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
//! until the turn response arrives. Agent-initiated client requests (for
//! example `session/request_permission`) are answered with JSON-RPC
//! `method not found`; the filesystem, terminal, and permission client
//! methods land with the structured runtime that needs them.
//!
//! Vendor payloads are normalized at this boundary: an unknown
//! `session/update` kind still reaches the callback as
//! [`SessionUpdateKind::Other`], and an unknown content-block type becomes
//! [`ContentBlock::Unknown`], so a newer agent payload cannot abort a turn.

use std::fmt;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, ExitStatus, Stdio};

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
}

/// A validated `session/prompt` response.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PromptResponse {
    /// Why the turn stopped (`end_turn`, `max_tokens`, `cancelled`, ...).
    pub stop_reason: String,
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

/// An MCP server passed to `session/new`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum McpServer {
    /// A stdio MCP server.
    Stdio {
        /// Server name.
        name: String,
        /// Executable to run.
        command: String,
        /// Static arguments.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        args: Vec<String>,
        /// Environment overrides.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        env: Vec<EnvVariable>,
    },
    /// A streamable HTTP MCP server.
    Http {
        /// Server name.
        name: String,
        /// Server URL.
        url: String,
        /// Extra headers.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        headers: Vec<HttpHeader>,
    },
    /// An SSE MCP server.
    Sse {
        /// Server name.
        name: String,
        /// Server URL.
        url: String,
        /// Extra headers.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        headers: Vec<HttpHeader>,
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

/// A blocking ACP client over a [`Read`]/[`Write`] pair.
///
/// Reads are line-framed. The client serializes its own request ids and
/// returns the first JSON-RPC response whose id matches the request it sent;
/// unrelated notifications (`session/update`) are dispatched to the prompt
/// callback and agent-initiated requests are answered `method not found`.
pub struct AcpClient<R, W> {
    reader: BufReader<R>,
    writer: W,
    next_id: u64,
}

impl<R: Read, W: Write> AcpClient<R, W> {
    /// Build a client over an agent's stdout/stdin (or any test pipe).
    pub fn new(reader: R, writer: W) -> Self {
        Self {
            reader: BufReader::new(reader),
            writer,
            next_id: 1,
        }
    }

    /// The writer side, for tests and diagnostics.
    pub fn writer(&self) -> &W {
        &self.writer
    }

    /// Run the ACP handshake and validate the agent's protocol version and
    /// capability shapes.
    pub fn initialize(
        &mut self,
        client_info: &ClientInfo,
    ) -> Result<InitializeResponse, AcpClientError> {
        let params = json!({
            "protocolVersion": PROTOCOL_VERSION,
            "clientCapabilities": {
                "fs": {
                    "readTextFile": false,
                    "writeTextFile": false
                },
                "terminal": false
            },
            "clientInfo": client_info
        });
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
        if cwd.is_empty() {
            return Err(AcpClientError::InvalidMessage(
                "session cwd must not be empty".to_owned(),
            ));
        }
        let params = json!({
            "cwd": cwd,
            "mcpServers": mcp_servers
        });
        let result = self.request("session/new", params)?;
        let response: NewSessionResponse = serde_json::from_value(result).map_err(|error| {
            AcpClientError::InvalidMessage(format!("invalid ACP session/new response: {error}"))
        })?;
        if response.session_id.is_empty() {
            return Err(AcpClientError::EmptySessionId);
        }
        Ok(response.session_id)
    }

    /// Send one prompt turn, dispatching `session/update` notifications to
    /// `on_update` until the agent returns the turn response.
    pub fn session_prompt(
        &mut self,
        session_id: &str,
        content: &[ContentBlock],
        on_update: &mut dyn FnMut(&SessionUpdate),
    ) -> Result<PromptResponse, AcpClientError> {
        ensure_session_id(session_id)?;
        let params = json!({
            "sessionId": session_id,
            "prompt": content
        });
        let result = self.request_streaming("session/prompt", params, on_update)?;
        serde_json::from_value(result).map_err(|error| {
            AcpClientError::InvalidMessage(format!("invalid ACP session/prompt response: {error}"))
        })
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
        let mut ignore = |_: &SessionUpdate| {};
        self.request_streaming(method, params, &mut ignore)
    }

    fn request_streaming(
        &mut self,
        method: &str,
        params: Value,
        on_update: &mut dyn FnMut(&SessionUpdate),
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

        loop {
            let message = self.read_message()?;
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
                    // Agent-initiated request. This client implements no
                    // client-side methods yet, so answer per JSON-RPC.
                    self.send_method_not_found(request_id.clone(), method_name)?;
                    continue;
                }
                if method_name == "session/update" {
                    let params = object.get("params").ok_or_else(|| {
                        AcpClientError::InvalidMessage(
                            "session/update notification is missing params".to_owned(),
                        )
                    })?;
                    let update = parse_session_update(params)?;
                    on_update(&update);
                }
                continue;
            }

            let response_id = object.get("id").ok_or_else(|| {
                AcpClientError::InvalidMessage("JSON-RPC response is missing an id".to_owned())
            })?;
            if response_id.as_u64() != Some(id) {
                return Err(AcpClientError::InvalidMessage(format!(
                    "unexpected JSON-RPC response id {response_id}, expected {id}"
                )));
            }
            if let Some(error) = object.get("error") {
                return Err(parse_rpc_error(error));
            }
            let result = object.get("result").ok_or_else(|| {
                AcpClientError::InvalidMessage(
                    "JSON-RPC response carries neither result nor error".to_owned(),
                )
            })?;
            return Ok(result.clone());
        }
    }

    fn read_message(&mut self) -> Result<Value, AcpClientError> {
        loop {
            let mut line = String::new();
            let read = self.reader.read_line(&mut line)?;
            if read == 0 {
                return Err(AcpClientError::Closed);
            }
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            return serde_json::from_str(trimmed).map_err(|error| AcpClientError::MalformedJson {
                line: trimmed.to_owned(),
                message: error.to_string(),
            });
        }
    }

    fn send_message(&mut self, message: &Value) -> Result<(), AcpClientError> {
        serde_json::to_writer(&mut self.writer, message).map_err(|error| {
            AcpClientError::InvalidMessage(format!("could not encode JSON-RPC message: {error}"))
        })?;
        self.writer.write_all(b"\n")?;
        self.writer.flush()?;
        Ok(())
    }

    fn send_notification(&mut self, method: &str, params: Value) -> Result<(), AcpClientError> {
        self.send_message(&json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        }))
    }

    fn send_method_not_found(&mut self, id: Value, method: &str) -> Result<(), AcpClientError> {
        self.send_message(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": -32601,
                "message": format!("method not found: {method}")
            }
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewSessionResponse {
    session_id: String,
}

fn ensure_session_id(session_id: &str) -> Result<(), AcpClientError> {
    if session_id.is_empty() {
        return Err(AcpClientError::EmptySessionId);
    }
    Ok(())
}

fn parse_session_update(params: &Value) -> Result<SessionUpdate, AcpClientError> {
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

    fn written_messages(writer: &[u8]) -> Vec<Value> {
        writer
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| serde_json::from_slice(line).expect("written JSON"))
            .collect()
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
        ];

        let session_id = client
            .session_new("/work/project", &servers)
            .expect("session/new");

        assert_eq!(session_id, "session-1");
        let requests = written_messages(client.writer());
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0]["method"], "session/new");
        assert_eq!(requests[0]["params"]["cwd"], "/work/project");
        assert_eq!(requests[0]["params"]["mcpServers"][0]["type"], "stdio");
        assert_eq!(requests[0]["params"]["mcpServers"][0]["name"], "poracode");
        assert_eq!(requests[0]["params"]["mcpServers"][0]["args"][0], "--stdio");
        assert_eq!(requests[0]["params"]["mcpServers"][1]["type"], "http");
        assert_eq!(
            requests[0]["params"]["mcpServers"][1]["url"],
            "https://example.test/mcp"
        );
        assert_eq!(
            requests[0]["params"]["mcpServers"][1]["headers"][0]["value"],
            "Bearer token"
        );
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
            "result": { "stopReason": "end_turn" }
        }));
        let mut client = scripted(&lines);
        let mut seen = Vec::new();

        let response = client
            .session_prompt("session-1", &[ContentBlock::text("Ping")], &mut |update| {
                seen.push(update.clone())
            })
            .expect("session/prompt");

        assert_eq!(response.stop_reason, "end_turn");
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
    fn malformed_json_lines_are_reported_with_the_offending_line() {
        let mut client = client_with_raw_input("not json\n");
        match client.initialize(&ClientInfo::new("poracode", "0.1.0")) {
            Err(AcpClientError::MalformedJson { line, .. }) => assert_eq!(line, "not json"),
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
    fn a_closed_stream_is_reported_before_a_response_arrives() {
        let mut client = scripted(&[]);
        assert!(matches!(
            client.initialize(&ClientInfo::new("poracode", "0.1.0")),
            Err(AcpClientError::Closed)
        ));
    }
}
