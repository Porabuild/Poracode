//! `--probe` mode: one-shot MCP server probe replacing `probeMcpWorker.ts`.
//!
//! Reads a bounded `{ server, environment }` JSON payload from stdin, runs a
//! read-only initialize + `tools/list` handshake over the server's transport
//! (stdio, streamable HTTP, or legacy SSE), and writes exactly one
//! `McpProbeResult` JSON value to stdout. The result never carries commands,
//! URLs, headers, or raw transport errors, matching `probeMcpServer.ts`;
//! HTTP 401/403 auth challenges are classified from `WWW-Authenticate`.

use crate::framing::{
    Framing, ManagedChild, STDIO_MAX_BUFFER_BYTES, SUPPORTED_PROTOCOL_VERSIONS, build_agent,
    mcp_filtered_stdio_environment, read_framed_stream, resolve_endpoint_url,
};
use crate::messages::parse_messages;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::process::ExitCode;
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};
use ureq::Agent;

const MAX_INPUT_BYTES: usize = 2 * 1024 * 1024;
const MAX_TOOL_PAGES: usize = 100;
const MAX_TOOL_COUNT: usize = 10_000;
const DEFAULT_TIMEOUT_MS: u64 = 30_000;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const DELETE_TIMEOUT: Duration = Duration::from_millis(250);
const RESERVED_SERVER_NAMES: &[&str] = &[
    "browser",
    "crossagents",
    "chrome",
    "computer_use",
    "poracode",
];

// ---------------------------------------------------------------------------
// Configuration parsing (mirrors `mcpServerSchema`/`mcpProbeEnvironmentSchema`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeEnvironment {
    pub runtime: String,
    pub project_scoped: bool,
}

impl ProbeEnvironment {
    fn fallback() -> Self {
        Self {
            runtime: "wsl".to_string(),
            project_scoped: true,
        }
    }

    fn to_value(&self) -> Value {
        json!({ "runtime": self.runtime, "projectScoped": self.project_scoped })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ProbeTransport {
    Stdio {
        command: String,
        args: Vec<String>,
        env: Vec<(String, String)>,
        cwd: Option<String>,
    },
    Http {
        url: String,
        headers: Vec<(String, String)>,
    },
    Sse {
        url: String,
        headers: Vec<(String, String)>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeConfig {
    timeout: Duration,
    transport: ProbeTransport,
    environment: ProbeEnvironment,
}

fn parse_environment(value: Option<&Value>) -> Option<ProbeEnvironment> {
    let object = value?.as_object()?;
    let runtime = object.get("runtime")?.as_str()?;
    if runtime != "host" && runtime != "wsl" {
        return None;
    }
    let project_scoped = object.get("projectScoped")?.as_bool()?;
    Some(ProbeEnvironment {
        runtime: runtime.to_string(),
        project_scoped,
    })
}

fn is_valid_server_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    if RESERVED_SERVER_NAMES
        .iter()
        .any(|reserved| name.to_lowercase() == *reserved)
    {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

fn parse_timeout_ms(value: Option<&Value>) -> Option<Duration> {
    match value {
        None => Some(Duration::from_millis(DEFAULT_TIMEOUT_MS)),
        Some(other) => {
            let ms = other
                .as_f64()
                .filter(|ms| ms.fract() == 0.0 && *ms >= 1.0 && *ms <= MAX_SAFE_INTEGER)?;
            Some(Duration::from_millis(ms as u64))
        }
    }
}

fn parse_string_map(value: Option<&Value>) -> Option<Vec<(String, String)>> {
    match value {
        None => Some(Vec::new()),
        Some(other) => {
            let object = other.as_object()?;
            let mut entries = Vec::with_capacity(object.len());
            for (name, entry_value) in object {
                entries.push((name.clone(), entry_value.as_str()?.to_string()));
            }
            Some(entries)
        }
    }
}

fn parse_string_vec(value: Option<&Value>) -> Option<Vec<String>> {
    match value {
        None => Some(Vec::new()),
        Some(other) => {
            let list = other.as_array()?;
            let mut items = Vec::with_capacity(list.len());
            for item in list {
                items.push(item.as_str()?.to_string());
            }
            Some(items)
        }
    }
}

/// Mirrors `isValidMcpServerUrl`: http(s) only, no userinfo, no fragment.
fn parse_probe_url(value: Option<&Value>) -> Option<String> {
    let url = value?.as_str()?.trim();
    if url.is_empty() || url.contains('#') || url.chars().any(|c| c.is_control() || c == ' ') {
        return None;
    }
    let uri = url.parse::<ureq::http::Uri>().ok()?;
    if !matches!(uri.scheme_str(), Some("http" | "https")) {
        return None;
    }
    let authority = uri.authority()?;
    if authority.as_str().is_empty() || authority.as_str().contains('@') {
        return None;
    }
    Some(url.to_string())
}

fn parse_transport(value: Option<&Value>) -> Option<ProbeTransport> {
    let object = value?.as_object()?;
    match object.get("type")?.as_str()? {
        "stdio" => {
            let command = object
                .get("command")?
                .as_str()
                .filter(|command| !command.is_empty())?
                .to_string();
            let args = parse_string_vec(object.get("args"))?;
            let env = parse_string_map(object.get("env"))?;
            let cwd = match object.get("cwd") {
                None => None,
                Some(Value::String(dir)) if !dir.is_empty() => Some(dir.clone()),
                Some(_) => return None,
            };
            Some(ProbeTransport::Stdio {
                command,
                args,
                env,
                cwd,
            })
        }
        "http" => Some(ProbeTransport::Http {
            url: parse_probe_url(object.get("url"))?,
            headers: parse_string_map(object.get("headers"))?,
        }),
        "sse" => Some(ProbeTransport::Sse {
            url: parse_probe_url(object.get("url"))?,
            headers: parse_string_map(object.get("headers"))?,
        }),
        _ => None,
    }
}

/// Parses and validates the probe payload. On failure returns the environment
/// to report (the parsed one when valid, otherwise the worker's fallback).
pub fn parse_probe_input(bytes: &[u8]) -> Result<ProbeConfig, ProbeEnvironment> {
    let value: Value = match serde_json::from_slice(bytes) {
        Ok(value) => value,
        Err(_) => return Err(ProbeEnvironment::fallback()),
    };
    let environment = parse_environment(value.get("environment"));
    let fallback = environment
        .clone()
        .unwrap_or_else(ProbeEnvironment::fallback);
    let Some(environment) = environment else {
        return Err(fallback);
    };
    let Some(server) = value.get("server").and_then(Value::as_object) else {
        return Err(fallback);
    };
    let valid = server
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(|id| !id.is_empty())
        && server
            .get("name")
            .and_then(Value::as_str)
            .is_some_and(is_valid_server_name)
        && server.get("description").is_none_or(Value::is_string)
        && server.get("enabled").is_none_or(Value::is_boolean)
        && server.get("disabledTools").is_none_or(|tools| {
            tools.as_array().is_some_and(|list| {
                list.iter()
                    .all(|tool| tool.as_str().is_some_and(|name| !name.is_empty()))
            })
        });
    let timeout = parse_timeout_ms(server.get("timeoutMs"));
    let transport = parse_transport(server.get("transport"));
    match (valid, timeout, transport) {
        (true, Some(timeout), Some(transport)) => Ok(ProbeConfig {
            timeout,
            transport,
            environment,
        }),
        _ => Err(fallback),
    }
}

// ---------------------------------------------------------------------------
// Result / failure classification (mirrors `probeMcpServer.ts`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
enum ProbeFailure {
    Auth { scheme: String },
    Timeout,
    CommandNotFound,
    ProtocolError,
    ConnectionFailed,
}

impl ProbeFailure {
    fn code(&self) -> &'static str {
        match self {
            ProbeFailure::Auth { .. } => "auth-required",
            ProbeFailure::Timeout => "timeout",
            ProbeFailure::CommandNotFound => "command-not-found",
            ProbeFailure::ProtocolError => "protocol-error",
            ProbeFailure::ConnectionFailed => "connection-failed",
        }
    }

    fn message(&self) -> &'static str {
        match self {
            ProbeFailure::Auth { .. } => "Authentication is required.",
            ProbeFailure::Timeout => "Connection timed out.",
            ProbeFailure::CommandNotFound => "The server command could not be started.",
            ProbeFailure::ProtocolError => "The server returned an invalid MCP response.",
            ProbeFailure::ConnectionFailed => "Could not connect to the MCP server.",
        }
    }
}

#[derive(Default, Clone)]
struct AuthObservation {
    status: Option<u16>,
    scheme: Option<String>,
}

struct ProbeCtx {
    started: Instant,
    deadline: Instant,
    environment: ProbeEnvironment,
    observation: Mutex<AuthObservation>,
}

impl ProbeCtx {
    fn new(timeout: Duration, environment: ProbeEnvironment) -> Self {
        let started = Instant::now();
        Self {
            started,
            deadline: started + timeout,
            environment,
            observation: Mutex::new(AuthObservation::default()),
        }
    }

    fn latency_ms(&self) -> u64 {
        let elapsed = self.started.elapsed().as_millis();
        u64::try_from(elapsed).unwrap_or(u64::MAX)
    }

    fn remaining(&self) -> Option<Duration> {
        let remaining = self.deadline.checked_duration_since(Instant::now())?;
        if remaining.is_zero() {
            None
        } else {
            Some(remaining)
        }
    }

    fn timed_out(&self) -> bool {
        self.remaining().is_none()
    }

    fn observe(&self, status: u16, www_authenticate: Option<&str>) {
        if status == 401 || (status == 403 && www_authenticate.is_some()) {
            let mut guard = self
                .observation
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.status = Some(status);
            guard.scheme = Some(auth_scheme_from_challenge(www_authenticate));
        }
    }

    fn auth_failure(&self) -> ProbeFailure {
        let guard = self
            .observation
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        ProbeFailure::Auth {
            scheme: guard
                .scheme
                .clone()
                .unwrap_or_else(|| "unknown".to_string()),
        }
    }

    fn is_auth_status(status: u16, www_authenticate: Option<&str>) -> bool {
        status == 401 || (status == 403 && www_authenticate.is_some())
    }
}

fn auth_scheme_from_challenge(value: Option<&str>) -> String {
    let Some(value) = value else {
        return "unknown".to_string();
    };
    let normalized = value.to_lowercase();
    if normalized.contains("resource_metadata=") || normalized.contains("resource-metadata=") {
        return "oauth".to_string();
    }
    if normalized.starts_with("bearer") || normalized.contains(", bearer") {
        return "bearer".to_string();
    }
    "other".to_string()
}

fn is_auth_message(message: &str) -> bool {
    let normalized = message.to_lowercase();
    normalized.contains("unauthorized")
        || normalized.contains("unauthorised")
        || normalized.contains("authentication required")
}

fn safe_metadata(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?;
    let sanitized: String = text
        .chars()
        .map(|character| {
            let code_point = character as u32;
            if code_point <= 31 || code_point == 127 {
                ' '
            } else {
                character
            }
        })
        .collect();
    let trimmed = sanitized.trim();
    let sliced: String = trimmed.chars().take(200).collect();
    if sliced.is_empty() {
        None
    } else {
        Some(sliced)
    }
}

fn unavailable_result(ctx: &ProbeCtx, failure: &ProbeFailure) -> Value {
    let latency = ctx.latency_ms();
    match failure {
        ProbeFailure::Auth { scheme } => json!({
            "status": "auth-required",
            "toolCount": 0,
            "latencyMs": latency,
            "environment": ctx.environment.to_value(),
            "error": {
                "code": failure.code(),
                "message": failure.message(),
                "authScheme": scheme,
            },
        }),
        other => json!({
            "status": "unavailable",
            "toolCount": 0,
            "latencyMs": latency,
            "environment": ctx.environment.to_value(),
            "error": { "code": other.code(), "message": other.message() },
        }),
    }
}

fn unavailable_with(
    code: &str,
    message: &str,
    environment: &ProbeEnvironment,
    latency_ms: u64,
) -> Value {
    json!({
        "status": "unavailable",
        "toolCount": 0,
        "latencyMs": latency_ms,
        "environment": environment.to_value(),
        "error": { "code": code, "message": message },
    })
}

struct InitOutcome {
    has_tools: bool,
    protocol_version: String,
    server_info: Option<Value>,
}

fn parse_initialize_result(result: &Value) -> Result<InitOutcome, ProbeFailure> {
    let protocol_version = result
        .get("protocolVersion")
        .and_then(Value::as_str)
        .filter(|version| SUPPORTED_PROTOCOL_VERSIONS.contains(version))
        .ok_or(ProbeFailure::ProtocolError)?
        .to_string();
    let has_tools = result
        .pointer("/capabilities/tools")
        .is_some_and(|tools| !tools.is_null());
    let name = safe_metadata(result.pointer("/serverInfo/name"));
    let version = safe_metadata(result.pointer("/serverInfo/version"));
    let server_info = match (name, version) {
        (None, None) => None,
        (name, version) => {
            let mut info = serde_json::Map::new();
            if let Some(name) = name {
                info.insert("name".to_string(), Value::String(name));
            }
            if let Some(version) = version {
                info.insert("version".to_string(), Value::String(version));
            }
            Some(Value::Object(info))
        }
    };
    Ok(InitOutcome {
        has_tools,
        protocol_version,
        server_info,
    })
}

fn extract_reply(messages: &[Value], id: u64) -> Result<Value, ProbeFailure> {
    for message in messages {
        if message.get("method").is_some() {
            continue;
        }
        if message.get("id").and_then(Value::as_u64) != Some(id) {
            continue;
        }
        if let Some(error) = message.get("error") {
            let text = error
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if is_auth_message(text) {
                return Err(ProbeFailure::Auth {
                    scheme: "unknown".to_string(),
                });
            }
            return Err(ProbeFailure::ProtocolError);
        }
        return message
            .get("result")
            .cloned()
            .ok_or(ProbeFailure::ProtocolError);
    }
    Err(ProbeFailure::ProtocolError)
}

fn collect_tools<F>(has_tools: bool, mut call: F) -> Result<Vec<String>, ProbeFailure>
where
    F: FnMut(&Value) -> Result<Value, ProbeFailure>,
{
    if !has_tools {
        return Ok(Vec::new());
    }
    let mut tools: Vec<String> = Vec::new();
    let mut seen_cursors: HashSet<String> = HashSet::new();
    let mut cursor: Option<String> = None;
    for _page in 0..MAX_TOOL_PAGES {
        let params = match &cursor {
            Some(cursor) => json!({ "cursor": cursor }),
            None => json!({}),
        };
        let result = call(&params)?;
        let Some(items) = result.get("tools").and_then(Value::as_array) else {
            return Err(ProbeFailure::ProtocolError);
        };
        for tool in items {
            let Some(name) = safe_metadata(tool.get("name")) else {
                return Err(ProbeFailure::ProtocolError);
            };
            tools.push(name);
        }
        if tools.len() > MAX_TOOL_COUNT {
            return Err(ProbeFailure::ProtocolError);
        }
        let next_cursor = match result.get("nextCursor") {
            None | Some(Value::Null) => None,
            Some(Value::String(text)) if text.is_empty() => None,
            Some(Value::String(text)) => Some(text.clone()),
            Some(_) => return Err(ProbeFailure::ProtocolError),
        };
        let Some(next_cursor) = next_cursor else {
            return Ok(tools);
        };
        if !seen_cursors.insert(next_cursor.clone()) {
            return Err(ProbeFailure::ProtocolError);
        }
        cursor = Some(next_cursor);
    }
    Err(ProbeFailure::ProtocolError)
}

fn initialize_params() -> Value {
    json!({
        "protocolVersion": crate::framing::LATEST_PROTOCOL_VERSION,
        "capabilities": {},
        "clientInfo": { "name": "poracode-mcp-probe", "version": "1.0.0" },
    })
}

fn is_timeout_error(ctx: &ProbeCtx, error: &ureq::Error) -> bool {
    if ctx.timed_out() {
        return true;
    }
    let text = error.to_string().to_lowercase();
    text.contains("timed out") || text.contains("timeout")
}

// ---------------------------------------------------------------------------
// stdio transport
// ---------------------------------------------------------------------------

enum StdioEvent {
    Message(Value),
    StreamError,
    Eof,
}

struct StdioProbe<'a> {
    child: Arc<ManagedChild>,
    events: mpsc::Receiver<StdioEvent>,
    ctx: &'a ProbeCtx,
    next_id: u64,
}

impl StdioProbe<'_> {
    fn send(&self, message: &Value) -> Result<(), ProbeFailure> {
        self.child
            .send(message, Framing::Line)
            .map_err(|_| ProbeFailure::ConnectionFailed)
    }

    fn request(&mut self, method: &str, params: Value) -> Result<Value, ProbeFailure> {
        let id = self.next_id;
        self.next_id += 1;
        self.send(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }))?;
        loop {
            let Some(remaining) = self.ctx.remaining() else {
                return Err(ProbeFailure::Timeout);
            };
            match self.events.recv_timeout(remaining) {
                Ok(StdioEvent::Message(message)) => {
                    if message.get("method").is_some() {
                        continue;
                    }
                    if message.get("id").and_then(Value::as_u64) != Some(id) {
                        continue;
                    }
                    return extract_reply(&[message], id);
                }
                Ok(StdioEvent::StreamError) => return Err(ProbeFailure::ProtocolError),
                Ok(StdioEvent::Eof) => return Err(ProbeFailure::ConnectionFailed),
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    return Err(ProbeFailure::Timeout);
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(ProbeFailure::ConnectionFailed);
                }
            }
        }
    }

    fn notify(&self, method: &str) -> Result<(), ProbeFailure> {
        self.send(&json!({ "jsonrpc": "2.0", "method": method }))
    }
}

fn probe_stdio(
    ctx: &ProbeCtx,
    command: &str,
    args: &[String],
    env: &[(String, String)],
    cwd: Option<&str>,
) -> Result<(Vec<String>, InitOutcome), ProbeFailure> {
    let environment = mcp_filtered_stdio_environment(env);
    let (child, stdout) =
        ManagedChild::spawn(command, args, cwd, &environment).map_err(|error| {
            match error.kind() {
                io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied => {
                    ProbeFailure::CommandNotFound
                }
                _ => ProbeFailure::ConnectionFailed,
            }
        })?;
    let (sender, events) = mpsc::channel::<StdioEvent>();
    std::thread::spawn(move || {
        let result = read_framed_stream(stdout, false, |_framing, message| {
            let _ = sender.send(StdioEvent::Message(message));
            true
        });
        match result {
            Ok(()) => {
                let _ = sender.send(StdioEvent::Eof);
            }
            Err(_) => {
                let _ = sender.send(StdioEvent::StreamError);
            }
        }
    });

    let mut probe = StdioProbe {
        child: Arc::clone(&child),
        events,
        ctx,
        next_id: 1,
    };
    let outcome = (|| -> Result<(Vec<String>, InitOutcome), ProbeFailure> {
        let init_result = probe.request("initialize", initialize_params())?;
        let init = parse_initialize_result(&init_result)?;
        probe.notify("notifications/initialized")?;
        let tools = collect_tools(init.has_tools, |params| {
            probe.request("tools/list", params.clone())
        })?;
        Ok((tools, init))
    })();
    child.close();
    outcome
}

// ---------------------------------------------------------------------------
// Streamable HTTP transport
// ---------------------------------------------------------------------------

fn header_value(response: &ureq::http::Response<ureq::Body>, name: &str) -> Option<String> {
    response
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
}

fn read_body_bounded(
    response: &mut ureq::http::Response<ureq::Body>,
) -> Result<String, ProbeFailure> {
    let mut bytes = Vec::new();
    response
        .body_mut()
        .as_reader()
        .take((STDIO_MAX_BUFFER_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| ProbeFailure::ConnectionFailed)?;
    if bytes.len() > STDIO_MAX_BUFFER_BYTES {
        return Err(ProbeFailure::ProtocolError);
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

struct HttpProbe<'a> {
    agent: Agent,
    url: String,
    headers: Vec<(String, String)>,
    ctx: &'a ProbeCtx,
    session_id: Option<String>,
    protocol_version: Option<String>,
}

impl HttpProbe<'_> {
    fn post(&mut self, message: &Value) -> Result<Vec<Value>, ProbeFailure> {
        let Some(remaining) = self.ctx.remaining() else {
            return Err(ProbeFailure::Timeout);
        };
        let body = serde_json::to_string(message).map_err(|_| ProbeFailure::ProtocolError)?;
        let mut request = self
            .agent
            .post(self.url.as_str())
            .config()
            .timeout_global(Some(remaining))
            .build();
        for (name, value) in &self.headers {
            request = request.header(name.as_str(), value.as_str());
        }
        request = request
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream");
        if let Some(session_id) = self.session_id.clone() {
            request = request.header("mcp-session-id", session_id.as_str());
        }
        if let Some(version) = self.protocol_version.clone() {
            request = request.header("mcp-protocol-version", version.as_str());
        }
        let mut response = request.send(body.as_bytes()).map_err(|error| {
            if is_timeout_error(self.ctx, &error) {
                ProbeFailure::Timeout
            } else {
                ProbeFailure::ConnectionFailed
            }
        })?;
        if let Some(session_id) =
            header_value(&response, "mcp-session-id").filter(|value| !value.is_empty())
        {
            self.session_id = Some(session_id);
        }
        let status = response.status().as_u16();
        let challenge = header_value(&response, "www-authenticate");
        self.ctx.observe(status, challenge.as_deref());
        if ProbeCtx::is_auth_status(status, challenge.as_deref()) {
            return Err(self.ctx.auth_failure());
        }
        if status == 202 || status == 204 {
            return Ok(Vec::new());
        }
        if !(200..300).contains(&status) {
            return Err(ProbeFailure::ConnectionFailed);
        }
        let content_type = header_value(&response, "content-type").unwrap_or_default();
        let text = read_body_bounded(&mut response)?;
        if text.trim().is_empty() {
            return Ok(Vec::new());
        }
        let messages =
            parse_messages(&content_type, &text).map_err(|_| ProbeFailure::ProtocolError)?;
        Ok(messages.into_iter().map(|message| message.value).collect())
    }

    fn request(&mut self, id: u64, method: &str, params: Value) -> Result<Value, ProbeFailure> {
        let replies = self.post(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }))?;
        extract_reply(&replies, id)
    }

    fn terminate_session(&mut self) {
        let Some(session_id) = self.session_id.clone() else {
            return;
        };
        let mut request = self
            .agent
            .delete(self.url.as_str())
            .config()
            .timeout_global(Some(DELETE_TIMEOUT))
            .build();
        for (name, value) in &self.headers {
            request = request.header(name.as_str(), value.as_str());
        }
        request = request.header("mcp-session-id", session_id.as_str());
        if let Some(version) = self.protocol_version.clone() {
            request = request.header("mcp-protocol-version", version.as_str());
        }
        let _ = request.call();
    }
}

fn probe_http(
    ctx: &ProbeCtx,
    url: &str,
    headers: &[(String, String)],
) -> Result<(Vec<String>, InitOutcome), ProbeFailure> {
    let mut probe = HttpProbe {
        agent: build_agent(None),
        url: url.to_string(),
        headers: headers.to_vec(),
        ctx,
        session_id: None,
        protocol_version: None,
    };
    let outcome = (|| -> Result<(Vec<String>, InitOutcome), ProbeFailure> {
        let init_result = probe.request(1, "initialize", initialize_params())?;
        let init = parse_initialize_result(&init_result)?;
        probe.protocol_version = Some(init.protocol_version.clone());
        // The initialized notification's own status is not fatal except for
        // an auth challenge, which the following request would surface too.
        match probe.post(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })) {
            Ok(_) => {}
            Err(ProbeFailure::Auth { scheme }) => {
                return Err(ProbeFailure::Auth { scheme });
            }
            Err(_) => {}
        }
        let mut next_id = 2u64;
        let tools = collect_tools(init.has_tools, |params| {
            let id = next_id;
            next_id += 1;
            probe.request(id, "tools/list", params.clone())
        })?;
        Ok((tools, init))
    })();
    if !matches!(outcome, Err(ProbeFailure::Timeout)) && probe.session_id.is_some() {
        probe.terminate_session();
    }
    outcome
}

// ---------------------------------------------------------------------------
// Legacy SSE transport
// ---------------------------------------------------------------------------

enum SseEvent {
    Endpoint(String),
    Message(Value),
    Ended,
}

struct SseProbe<'a> {
    agent: Agent,
    headers: Vec<(String, String)>,
    endpoint: String,
    events: mpsc::Receiver<SseEvent>,
    ctx: &'a ProbeCtx,
    protocol_version: Option<String>,
}

impl SseProbe<'_> {
    fn post(&mut self, message: &Value) -> Result<Vec<Value>, ProbeFailure> {
        let Some(remaining) = self.ctx.remaining() else {
            return Err(ProbeFailure::Timeout);
        };
        let body = serde_json::to_string(message).map_err(|_| ProbeFailure::ProtocolError)?;
        let mut request = self
            .agent
            .post(self.endpoint.as_str())
            .config()
            .timeout_global(Some(remaining))
            .build();
        for (name, value) in &self.headers {
            request = request.header(name.as_str(), value.as_str());
        }
        request = request
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream");
        if let Some(version) = self.protocol_version.clone() {
            request = request.header("mcp-protocol-version", version.as_str());
        }
        let mut response = request.send(body.as_bytes()).map_err(|error| {
            if is_timeout_error(self.ctx, &error) {
                ProbeFailure::Timeout
            } else {
                ProbeFailure::ConnectionFailed
            }
        })?;
        let status = response.status().as_u16();
        let challenge = header_value(&response, "www-authenticate");
        self.ctx.observe(status, challenge.as_deref());
        if ProbeCtx::is_auth_status(status, challenge.as_deref()) {
            return Err(self.ctx.auth_failure());
        }
        if !(200..300).contains(&status) {
            return Err(ProbeFailure::ConnectionFailed);
        }
        let content_type = header_value(&response, "content-type").unwrap_or_default();
        let text = read_body_bounded(&mut response)?;
        if text.trim().is_empty() {
            return Ok(Vec::new());
        }
        let messages =
            parse_messages(&content_type, &text).map_err(|_| ProbeFailure::ProtocolError)?;
        Ok(messages.into_iter().map(|message| message.value).collect())
    }

    fn request(&mut self, id: u64, method: &str, params: Value) -> Result<Value, ProbeFailure> {
        let direct = self.post(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }))?;
        if direct.iter().any(|message| {
            message.get("method").is_none() && message.get("id").and_then(Value::as_u64) == Some(id)
        }) {
            return extract_reply(&direct, id);
        }
        loop {
            let Some(remaining) = self.ctx.remaining() else {
                return Err(ProbeFailure::Timeout);
            };
            match self.events.recv_timeout(remaining) {
                Ok(SseEvent::Message(message)) => {
                    if message.get("method").is_some() {
                        continue;
                    }
                    if message.get("id").and_then(Value::as_u64) != Some(id) {
                        continue;
                    }
                    return extract_reply(&[message], id);
                }
                Ok(SseEvent::Endpoint(_)) => continue,
                Ok(SseEvent::Ended) => return Err(ProbeFailure::ConnectionFailed),
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    return Err(ProbeFailure::Timeout);
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(ProbeFailure::ConnectionFailed);
                }
            }
        }
    }
}

fn probe_sse(
    ctx: &ProbeCtx,
    url: &str,
    headers: &[(String, String)],
) -> Result<(Vec<String>, InitOutcome), ProbeFailure> {
    let agent = build_agent(None);
    let Some(remaining) = ctx.remaining() else {
        return Err(ProbeFailure::Timeout);
    };
    let mut request = agent
        .get(url)
        .config()
        .timeout_connect(Some(remaining))
        .build();
    for (name, value) in headers {
        request = request.header(name.as_str(), value.as_str());
    }
    request = request.header("accept", "text/event-stream");
    let response = request.call().map_err(|error| {
        if is_timeout_error(ctx, &error) {
            ProbeFailure::Timeout
        } else {
            ProbeFailure::ConnectionFailed
        }
    })?;
    let status = response.status().as_u16();
    let challenge = header_value(&response, "www-authenticate");
    ctx.observe(status, challenge.as_deref());
    if ProbeCtx::is_auth_status(status, challenge.as_deref()) {
        return Err(ctx.auth_failure());
    }
    if !(200..300).contains(&status) {
        return Err(ProbeFailure::ConnectionFailed);
    }
    let reader = response.into_body().into_reader();
    let mut buffered = BufReader::new(reader);
    let (sender, events) = mpsc::channel::<SseEvent>();
    let base_url = url.to_string();
    std::thread::spawn(move || {
        let mut event = String::new();
        let mut data = String::new();
        let mut has_data = false;
        let mut line = String::new();
        loop {
            line.clear();
            match buffered.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => {}
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
            let text = line.trim_end_matches(['\r', '\n']);
            if text.is_empty() {
                dispatch_sse_event(&sender, &base_url, &event, &data, has_data);
                event.clear();
                data.clear();
                has_data = false;
            } else if let Some(value) = text.strip_prefix("event:") {
                event = value.strip_prefix(' ').unwrap_or(value).trim().to_string();
            } else if let Some(value) = text.strip_prefix("data:") {
                if has_data {
                    data.push('\n');
                }
                data.push_str(value.strip_prefix(' ').unwrap_or(value));
                has_data = true;
            }
        }
        dispatch_sse_event(&sender, &base_url, &event, &data, has_data);
        let _ = sender.send(SseEvent::Ended);
    });

    // Wait for the endpoint announcement before any POST.
    let endpoint = loop {
        let Some(remaining) = ctx.remaining() else {
            return Err(ProbeFailure::Timeout);
        };
        match events.recv_timeout(remaining) {
            Ok(SseEvent::Endpoint(endpoint)) => break endpoint,
            Ok(SseEvent::Message(_)) => continue,
            Ok(SseEvent::Ended) => return Err(ProbeFailure::ConnectionFailed),
            Err(mpsc::RecvTimeoutError::Timeout) => return Err(ProbeFailure::Timeout),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                return Err(ProbeFailure::ConnectionFailed);
            }
        }
    };

    let mut probe = SseProbe {
        agent,
        headers: headers.to_vec(),
        endpoint,
        events,
        ctx,
        protocol_version: None,
    };
    let init_result = probe.request(1, "initialize", initialize_params())?;
    let init = parse_initialize_result(&init_result)?;
    probe.protocol_version = Some(init.protocol_version.clone());
    match probe.post(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })) {
        Ok(_) => {}
        Err(ProbeFailure::Auth { scheme }) => return Err(ProbeFailure::Auth { scheme }),
        Err(_) => {}
    }
    let mut next_id = 2u64;
    let tools = collect_tools(init.has_tools, |params| {
        let id = next_id;
        next_id += 1;
        probe.request(id, "tools/list", params.clone())
    })?;
    Ok((tools, init))
}

fn dispatch_sse_event(
    sender: &mpsc::Sender<SseEvent>,
    base_url: &str,
    event: &str,
    data: &str,
    has_data: bool,
) {
    if event == "endpoint" {
        if has_data && let Some(url) = resolve_endpoint_url(base_url, data) {
            let _ = sender.send(SseEvent::Endpoint(url));
        }
        return;
    }
    if (event == "message" || event.is_empty())
        && has_data
        && !data.trim().is_empty()
        && let Ok(messages) = parse_messages("application/json", data)
    {
        for message in messages {
            let _ = sender.send(SseEvent::Message(message.value));
        }
    }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

fn probe(config: ProbeConfig) -> Value {
    let ctx = ProbeCtx::new(config.timeout, config.environment.clone());
    let outcome = match &config.transport {
        ProbeTransport::Stdio {
            command,
            args,
            env,
            cwd,
        } => probe_stdio(&ctx, command, args, env, cwd.as_deref()),
        ProbeTransport::Http { url, headers } => probe_http(&ctx, url, headers),
        ProbeTransport::Sse { url, headers } => probe_sse(&ctx, url, headers),
    };
    match outcome {
        Ok((tools, init)) => {
            let mut result = json!({
                "status": "available",
                "toolCount": tools.len(),
                "tools": tools,
                "latencyMs": ctx.latency_ms(),
                "environment": ctx.environment.to_value(),
            });
            if let Some(server_info) = init.server_info
                && let Some(object) = result.as_object_mut()
            {
                object.insert("serverInfo".to_string(), server_info);
            }
            result
        }
        Err(failure) => {
            // An auth-shaped reply without an observed HTTP challenge still
            // reports the unknown scheme (the observation is empty there).
            let failure = match failure {
                ProbeFailure::Auth { scheme } if scheme == "unknown" => ctx.auth_failure(),
                other => other,
            };
            unavailable_result(&ctx, &failure)
        }
    }
}

fn write_result(result: &Value) {
    let text = serde_json::to_string(result).unwrap_or_else(|_| {
        r#"{"status":"unavailable","toolCount":0,"latencyMs":0,"environment":{"runtime":"wsl","projectScoped":true},"error":{"code":"probe-unavailable","message":"The MCP server probe is unavailable."}}"#
            .to_string()
    });
    let mut stdout = io::stdout().lock();
    let _ = stdout.write_all(text.as_bytes());
    let _ = stdout.flush();
}

/// `--probe` entry point: bounded stdin payload in, one result JSON out.
pub fn run_probe() -> ExitCode {
    let mut input: Vec<u8> = Vec::new();
    let read_ok = io::stdin()
        .lock()
        .take((MAX_INPUT_BYTES + 1) as u64)
        .read_to_end(&mut input)
        .is_ok();
    if !read_ok {
        write_result(&unavailable_with(
            "probe-unavailable",
            "The MCP server probe is unavailable.",
            &ProbeEnvironment::fallback(),
            0,
        ));
        return ExitCode::SUCCESS;
    }
    if input.len() > MAX_INPUT_BYTES {
        write_result(&unavailable_with(
            "invalid-config",
            "The MCP server configuration is invalid.",
            &ProbeEnvironment::fallback(),
            0,
        ));
        return ExitCode::SUCCESS;
    }
    match parse_probe_input(&input) {
        Ok(config) => write_result(&probe(config)),
        Err(environment) => {
            write_result(&unavailable_with(
                "invalid-config",
                "The MCP server configuration is invalid.",
                &environment,
                0,
            ));
        }
    }
    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, Ordering};

    fn environment() -> ProbeEnvironment {
        ProbeEnvironment {
            runtime: "host".to_string(),
            project_scoped: false,
        }
    }

    fn valid_payload(transport: &str) -> String {
        format!(
            r#"{{"server":{{"id":"t","name":"t","timeoutMs":2000,"transport":{transport}}},"environment":{{"runtime":"host","projectScoped":false}}}}"#
        )
    }

    #[test]
    fn parses_valid_stdio_http_and_sse_configs() {
        let stdio = parse_probe_input(
            valid_payload(
                r#"{"type":"stdio","command":"node","args":["s.js"],"env":{"A":"1"},"cwd":"/tmp"}"#,
            )
            .as_bytes(),
        )
        .unwrap();
        assert_eq!(stdio.timeout, Duration::from_millis(2_000));
        assert!(matches!(stdio.transport, ProbeTransport::Stdio { .. }));

        for (transport, url) in [
            (
                r#"{"type":"http","url":"http://127.0.0.1:9/mcp","headers":{"x":"y"}}"#,
                "http://127.0.0.1:9/mcp",
            ),
            (
                r#"{"type":"sse","url":"https://example.com/sse","headers":{}}"#,
                "https://example.com/sse",
            ),
        ] {
            let parsed = parse_probe_input(valid_payload(transport).as_bytes()).unwrap();
            let parsed_url = match &parsed.transport {
                ProbeTransport::Http { url, .. } | ProbeTransport::Sse { url, .. } => url,
                ProbeTransport::Stdio { command, .. } => command,
            };
            assert_eq!(parsed_url, url);
        }
    }

    #[test]
    fn rejects_invalid_configs_with_fallback_environment() {
        // (payload, expected runtime, expected projectScoped): a valid
        // environment is preserved for the invalid-config result; only an
        // unparseable payload falls back to the worker's wsl fallback.
        let cases: Vec<(String, &str, bool)> = vec![
            ("not json".to_string(), "wsl", true),
            (valid_payload(r#"{"type":"stdio","command":""}"#), "host", false),
            (
                valid_payload(r#"{"type":"http","url":"ftp://example.com/mcp"}"#),
                "host",
                false,
            ),
            (
                valid_payload(r#"{"type":"http","url":"http://user:pass@example.com/mcp"}"#),
                "host",
                false,
            ),
            (
                valid_payload(r#"{"type":"http","url":"http://example.com/mcp#frag"}"#),
                "host",
                false,
            ),
            (
                valid_payload(r#"{"type":"websocket","url":"http://example.com/mcp"}"#),
                "host",
                false,
            ),
            (
                r#"{"server":{"id":"t","name":"browser","transport":{"type":"stdio","command":"node"}},"environment":{"runtime":"host","projectScoped":false}}"#.to_string(),
                "host",
                false,
            ),
            (
                r#"{"server":{"id":"t","name":"bad name","transport":{"type":"stdio","command":"node"}},"environment":{"runtime":"host","projectScoped":false}}"#.to_string(),
                "host",
                false,
            ),
            (
                r#"{"server":{"id":"t","name":"t","timeoutMs":0,"transport":{"type":"stdio","command":"node"}},"environment":{"runtime":"host","projectScoped":false}}"#.to_string(),
                "host",
                false,
            ),
            (
                r#"{"server":{"id":"t","name":"t","transport":{"type":"stdio","command":"node"}},"environment":{"runtime":"sideways","projectScoped":false}}"#.to_string(),
                "wsl",
                true,
            ),
        ];
        for (payload, runtime, project_scoped) in &cases {
            let error = parse_probe_input(payload.as_bytes()).unwrap_err();
            assert_eq!(error.runtime, *runtime, "payload: {payload}");
            assert_eq!(error.project_scoped, *project_scoped, "payload: {payload}");
        }
    }

    #[test]
    fn classifies_auth_schemes_like_the_ts_probe() {
        assert_eq!(auth_scheme_from_challenge(None), "unknown");
        assert_eq!(
            auth_scheme_from_challenge(Some(
                "Bearer resource_metadata=\"https://login.example.test/.well-known\""
            )),
            "oauth"
        );
        assert_eq!(
            auth_scheme_from_challenge(Some("Bearer realm=\"x\"")),
            "bearer"
        );
        assert_eq!(
            auth_scheme_from_challenge(Some("Basic realm=\"x\"")),
            "other"
        );
        assert!(is_auth_message("401 Unauthorized"));
        assert!(is_auth_message("Authentication required"));
        assert!(!is_auth_message("Method not found"));
    }

    #[test]
    fn sanitizes_server_metadata_like_the_ts_probe() {
        let value = twisted_value("fixture\u{0} server");
        assert_eq!(
            safe_metadata(Some(&value)).as_deref(),
            Some("fixture  server")
        );
        assert_eq!(safe_metadata(Some(&json!(42usize))), None);
        assert_eq!(safe_metadata(Some(&json!("  \u{1f} "))), None);
    }

    fn twisted_value(text: &str) -> Value {
        Value::String(text.to_string())
    }

    #[test]
    fn extracts_replies_and_classifies_rpc_errors() {
        let ok = vec![json!({"jsonrpc":"2.0","id":1,"result":{"x":1}})];
        assert_eq!(extract_reply(&ok, 1).unwrap()["x"], 1);
        let unauthorized = vec![json!({
            "jsonrpc":"2.0","id":1,"error":{"code":-32001,"message":"Unauthorized"}
        })];
        assert!(matches!(
            extract_reply(&unauthorized, 1),
            Err(ProbeFailure::Auth { .. })
        ));
        let other = vec![json!({
            "jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"Method not found"}
        })];
        assert!(matches!(
            extract_reply(&other, 1),
            Err(ProbeFailure::ProtocolError)
        ));
        assert!(matches!(
            extract_reply(&[], 1),
            Err(ProbeFailure::ProtocolError)
        ));
    }

    #[test]
    fn rejects_unsupported_protocol_versions() {
        let result = json!({
            "protocolVersion": "1999-01-01",
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "x", "version": "1" },
        });
        assert!(matches!(
            parse_initialize_result(&result),
            Err(ProbeFailure::ProtocolError)
        ));
    }

    #[test]
    fn missing_command_is_command_not_found() {
        let config = parse_probe_input(
            valid_payload(
                r#"{"type":"stdio","command":"poracode-definitely-missing-command","args":[],"env":{}}"#,
            )
            .as_bytes(),
        )
        .unwrap();
        let result = probe(config);
        assert_eq!(result["status"], "unavailable");
        assert_eq!(result["error"]["code"], "command-not-found");
    }

    const STDIO_FIXTURE_SCRIPT: &str = r#"
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buffer += chunk;
  for (;;) {
    const index = buffer.indexOf("\n");
    if (index < 0) break;
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.method === "initialize") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "fixture\u0000 server", version: "1.2.3" }
        }
      }) + "\n");
    } else if (message.method === "tools/list") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          tools: [
            { name: "one", description: "", inputSchema: { type: "object" } },
            { name: "two", description: "", inputSchema: { type: "object" } }
          ]
        }
      }) + "\n");
    }
  }
});
"#;

    fn fixture_transport(hang: bool) -> ProbeTransport {
        ProbeTransport::Stdio {
            command: "node".to_string(),
            args: vec![
                "-e".to_string(),
                if hang {
                    "process.stdin.resume();".to_string()
                } else {
                    STDIO_FIXTURE_SCRIPT.to_string()
                },
            ],
            env: Vec::new(),
            cwd: None,
        }
    }

    #[test]
    fn stdio_probe_round_trips() {
        let config = ProbeConfig {
            timeout: Duration::from_secs(20),
            transport: fixture_transport(false),
            environment: environment(),
        };
        let result = probe(config);
        assert_eq!(result["status"], "available", "{result}");
        assert_eq!(result["toolCount"], 2);
        assert_eq!(result["tools"], json!(["one", "two"]));
        assert_eq!(result["serverInfo"]["name"], "fixture  server");
        assert_eq!(result["serverInfo"]["version"], "1.2.3");
    }

    #[test]
    fn stdio_probe_times_out_on_unresponsive_server() {
        let config = ProbeConfig {
            timeout: Duration::from_millis(150),
            transport: fixture_transport(true),
            environment: environment(),
        };
        let result = probe(config);
        assert_eq!(result["status"], "unavailable", "{result}");
        assert_eq!(result["error"]["code"], "timeout");
    }

    type TestHttpHandlerResult = (u16, Vec<(String, String)>, String);
    type TestHttpHandler = fn(&str, &Value) -> TestHttpHandlerResult;

    struct TestHttpServer {
        url: String,
        methods: Arc<Mutex<Vec<String>>>,
        terminated: Arc<AtomicBool>,
        stop: Arc<AtomicBool>,
        join: Option<std::thread::JoinHandle<()>>,
    }

    impl TestHttpServer {
        fn start(handler: TestHttpHandler) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let port = listener.local_addr().unwrap().port();
            let methods = Arc::new(Mutex::new(Vec::<String>::new()));
            let terminated = Arc::new(AtomicBool::new(false));
            let stop = Arc::new(AtomicBool::new(false));
            let seen_methods = Arc::clone(&methods);
            let seen_terminated = Arc::clone(&terminated);
            let seen_stop = Arc::clone(&stop);
            let join = std::thread::spawn(move || {
                while !seen_stop.load(Ordering::SeqCst) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            // On macOS the accepted socket inherits nonblocking mode.
                            // The fixture reads complete HTTP lines and bodies.
                            stream.set_nonblocking(false).unwrap();
                            stream
                                .set_read_timeout(Some(Duration::from_secs(5)))
                                .unwrap();
                            handle_connection(
                                &mut stream,
                                handler,
                                &seen_methods,
                                &seen_terminated,
                            );
                        }
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        Err(_) => break,
                    }
                }
            });
            Self {
                url: format!("http://127.0.0.1:{port}/mcp"),
                methods,
                terminated,
                stop,
                join: Some(join),
            }
        }

        fn stop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            if let Some(join) = self.join.take() {
                let _ = join.join();
            }
        }
    }

    impl Drop for TestHttpServer {
        fn drop(&mut self) {
            self.stop();
        }
    }

    fn handle_connection(
        stream: &mut std::net::TcpStream,
        handler: TestHttpHandler,
        methods: &Arc<Mutex<Vec<String>>>,
        terminated: &Arc<AtomicBool>,
    ) {
        use std::io::BufRead;
        let mut reader = BufReader::new(match stream.try_clone() {
            Ok(clone) => clone,
            Err(_) => return,
        });
        let mut request_line = String::new();
        if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
            return;
        }
        let method = request_line
            .split_whitespace()
            .next()
            .unwrap_or_default()
            .to_string();
        let mut length = 0usize;
        loop {
            let mut line = String::new();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => return,
                Ok(_) => {}
            }
            let trimmed = line.trim_end_matches(['\r', '\n']);
            if trimmed.is_empty() {
                break;
            }
            if let Some(value) = trimmed
                .to_lowercase()
                .strip_prefix("content-length:")
                .map(str::to_string)
            {
                length = value.trim().parse().unwrap_or(0);
            }
        }
        let mut body = vec![0u8; length];
        let _ = reader.read_exact(&mut body);
        let value: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        let rpc_method = value
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if method == "DELETE" {
            terminated.store(true, Ordering::SeqCst);
        }
        methods
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push(if rpc_method.is_empty() {
                method.clone()
            } else {
                rpc_method
            });
        let (status, headers, response_body) = handler(&method, &value);
        let mut head = format!(
            "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n",
            response_body.len()
        );
        for (name, header_value) in headers {
            head.push_str(&format!("{name}: {header_value}\r\n"));
        }
        head.push_str("\r\n");
        let _ = stream.write_all(head.as_bytes());
        let _ = stream.write_all(response_body.as_bytes());
        let _ = stream.flush();
    }

    fn http_success_handler(method: &str, message: &Value) -> TestHttpHandlerResult {
        if method == "DELETE" {
            return (200, Vec::new(), String::new());
        }
        if method == "GET" {
            return (405, Vec::new(), String::new());
        }
        let id = message.get("id").cloned().unwrap_or(Value::Null);
        match message.get("method").and_then(Value::as_str) {
            Some("initialize") => (
                200,
                vec![("mcp-session-id".to_string(), "probe-session".to_string())],
                json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "protocolVersion": "2025-06-18",
                        "capabilities": { "tools": {} },
                        "serverInfo": { "name": "http-fixture", "version": "1" },
                    },
                })
                .to_string(),
            ),
            Some("notifications/initialized") => (202, Vec::new(), String::new()),
            Some("tools/list") => {
                let second =
                    message.pointer("/params/cursor").and_then(Value::as_str) == Some("next");
                let mut result = json!({
                    "tools": [{
                        "name": if second { "second" } else { "first" },
                        "description": "",
                        "inputSchema": { "type": "object" },
                    }],
                });
                if !second {
                    result
                        .as_object_mut()
                        .unwrap()
                        .insert("nextCursor".to_string(), json!("next"));
                }
                (
                    200,
                    Vec::new(),
                    json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string(),
                )
            }
            _ => (404, Vec::new(), String::new()),
        }
    }

    #[test]
    fn http_fixture_accepts_a_split_request() {
        let server = TestHttpServer::start(http_success_handler);
        let address = server
            .url
            .strip_prefix("http://")
            .unwrap()
            .strip_suffix("/mcp")
            .unwrap();
        let mut stream = std::net::TcpStream::connect(address).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        stream.write_all(b"GET /mcp HTTP/1.1\r\n").unwrap();
        // Allow the server to accept before the headers have all arrived.
        std::thread::sleep(Duration::from_millis(50));
        stream.write_all(b"Host: localhost\r\n\r\n").unwrap();
        // A complete empty response ends at the header boundary. Waiting
        // for EOF also tests platform-specific socket teardown on Windows.
        let expected = b"HTTP/1.1 405 X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        let mut response = vec![0; expected.len()];
        stream.read_exact(&mut response).unwrap();
        assert_eq!(&response, expected);
    }

    #[test]
    fn http_probe_paginates_and_terminates_session() {
        let mut server = TestHttpServer::start(http_success_handler);
        let config = ProbeConfig {
            timeout: Duration::from_secs(5),
            transport: ProbeTransport::Http {
                url: server.url.clone(),
                headers: vec![("x-test".to_string(), "ok".to_string())],
            },
            environment: environment(),
        };
        let result = probe(config);
        assert_eq!(result["status"], "available", "{result}");
        assert_eq!(result["toolCount"], 2);
        assert_eq!(result["tools"], json!(["first", "second"]));
        assert_eq!(result["serverInfo"]["name"], "http-fixture");
        assert!(server.terminated.load(Ordering::SeqCst));
        let seen = server
            .methods
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        assert_eq!(
            seen,
            vec![
                "initialize",
                "notifications/initialized",
                "tools/list",
                "tools/list",
                "DELETE",
            ]
        );
        server.stop();
    }

    fn http_auth_handler(method: &str, _message: &Value) -> TestHttpHandlerResult {
        let _ = method;
        (
            401,
            vec![(
                "www-authenticate".to_string(),
                "Bearer resource_metadata=\"https://login.example.test/.well-known/oauth-protected-resource\"".to_string(),
            )],
            String::new(),
        )
    }

    #[test]
    fn http_probe_classifies_oauth_challenge() {
        let mut server = TestHttpServer::start(http_auth_handler);
        let config = ProbeConfig {
            timeout: Duration::from_secs(5),
            transport: ProbeTransport::Http {
                url: server.url.clone(),
                headers: Vec::new(),
            },
            environment: environment(),
        };
        let result = probe(config);
        assert_eq!(result["status"], "auth-required", "{result}");
        assert_eq!(result["error"]["code"], "auth-required");
        assert_eq!(result["error"]["authScheme"], "oauth");
        server.stop();
    }

    fn http_forbidden_handler(_method: &str, _message: &Value) -> TestHttpHandlerResult {
        (403, Vec::new(), "origin forbidden".to_string())
    }

    #[test]
    fn http_probe_does_not_mislabel_unchallenged_403() {
        let mut server = TestHttpServer::start(http_forbidden_handler);
        let config = ProbeConfig {
            timeout: Duration::from_secs(5),
            transport: ProbeTransport::Http {
                url: server.url.clone(),
                headers: Vec::new(),
            },
            environment: environment(),
        };
        let result = probe(config);
        assert_eq!(result["status"], "unavailable", "{result}");
        assert_eq!(result["error"]["code"], "connection-failed");
        server.stop();
    }
}
