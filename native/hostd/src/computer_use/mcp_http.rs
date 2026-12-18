//! Loopback-only Streamable HTTP `/mcp` server for Computer Use.

use std::collections::HashSet;
use std::fmt::Write as _;
use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use aws_lc_rs::constant_time::verify_slices_are_equal;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::dispatch::ComputerUseDispatcher;
use super::tools::{
    ComputerUseToolSpec, computer_use_mcp_instructions, format_tool_result, is_known_tool_name,
    normalize_tool_name, shared_tool_catalog,
};
use super::types::{
    ComputerUseMcpInfo, McpThreadIdentity, PooledIdentityResolver, spawn_computer_use_thread,
};

/// Supported MCP Streamable HTTP protocol version.
pub const MCP_PROTOCOL_VERSION: &str = "2025-03-26";
/// Maximum `/mcp` request body size (1 MiB).
pub const MAX_MCP_BODY_BYTES: usize = 1024 * 1024;
/// Maximum `/mcp` request head size (32 KiB).
const MAX_MCP_HEAD_BYTES: usize = 32 * 1024;

struct TrackedWorker {
    done: Arc<AtomicBool>,
    handle: JoinHandle<()>,
}

/// HTTP response produced by [`ComputerUseMcpServer::handle_http_request`].
#[derive(Clone, Debug)]
pub struct McpHttpResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl McpHttpResponse {
    fn json(status: u16, value: Value, extra_headers: Vec<(String, String)>) -> Self {
        Self {
            status,
            headers: extra_headers,
            body: value.to_string().into_bytes(),
        }
    }

    fn empty(status: u16, extra_headers: Vec<(String, String)>) -> Self {
        Self {
            status,
            headers: extra_headers,
            body: Vec::new(),
        }
    }
}

/// Loopback-bound Streamable HTTP `/mcp` server for Computer Use tools.
pub struct ComputerUseMcpServer {
    token: String,
    dispatcher: Arc<ComputerUseDispatcher>,
    pooled_resolver: Mutex<Option<PooledIdentityResolver>>,
    tools: &'static [ComputerUseToolSpec],
    stopping: Arc<AtomicBool>,
    listener_addr: Mutex<Option<SocketAddr>>,
    accept_thread: Mutex<Option<JoinHandle<()>>>,
    workers: Mutex<Vec<TrackedWorker>>,
}

impl ComputerUseMcpServer {
    /// Create a new Computer Use MCP HTTP server with a fresh random 32-byte Bearer token.
    pub fn new(dispatcher: Arc<ComputerUseDispatcher>) -> Result<Self, String> {
        let mut secret = [0u8; 32];
        getrandom::fill(&mut secret)
            .map_err(|e| format!("failed to generate computer-use MCP token: {e}"))?;
        let mut token = String::with_capacity(secret.len() * 2);
        for byte in secret {
            let _ = write!(&mut token, "{byte:02x}");
        }
        Ok(Self::with_token(token, dispatcher))
    }

    /// Create a server with an explicit Bearer token (used in tests).
    pub fn with_token(token: String, dispatcher: Arc<ComputerUseDispatcher>) -> Self {
        Self {
            token,
            dispatcher,
            pooled_resolver: Mutex::new(None),
            tools: shared_tool_catalog(),
            stopping: Arc::new(AtomicBool::new(false)),
            listener_addr: Mutex::new(None),
            accept_thread: Mutex::new(None),
            workers: Mutex::new(Vec::new()),
        }
    }

    /// Install or clear the `?pooled=1` identity resolver.
    pub fn set_pooled_identity_resolver(&self, resolver: Option<PooledIdentityResolver>) {
        *self
            .pooled_resolver
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = resolver;
    }

    /// Bound loopback socket address once started.
    pub fn listen_addr(&self) -> Option<SocketAddr> {
        *self.listener_addr.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Published MCP info once started and not stopping.
    pub fn info(&self) -> Option<ComputerUseMcpInfo> {
        if self.stopping.load(Ordering::SeqCst) {
            return None;
        }
        let addr = self.listen_addr()?;
        Some(ComputerUseMcpInfo {
            url: format!("http://127.0.0.1:{}", addr.port()),
            token: self.token.clone(),
            port: addr.port(),
        })
    }

    /// Bind strictly to `127.0.0.1:0` and start serving `/mcp`.
    pub fn start(self: &Arc<Self>) -> Result<ComputerUseMcpInfo, String> {
        if let Some(existing) = self.info() {
            return Ok(existing);
        }
        if self.stopping.load(Ordering::SeqCst) {
            return Err("Computer-use MCP ingress is stopping.".to_owned());
        }
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .map_err(|e| format!("computer-use mcp ingress bind: {e}"))?;
        let addr = listener
            .local_addr()
            .map_err(|e| format!("computer-use mcp ingress local_addr: {e}"))?;
        *self.listener_addr.lock().unwrap_or_else(|p| p.into_inner()) = Some(addr);

        let server = Arc::clone(self);
        let handle = spawn_computer_use_thread("hostd-computer-use-mcp", move || {
            while !server.stopping.load(Ordering::SeqCst) {
                let Ok((stream, _peer)) = listener.accept() else {
                    break;
                };
                if server.stopping.load(Ordering::SeqCst) {
                    break;
                }
                server.spawn_worker(stream);
            }
        })
        .map_err(|e| format!("computer-use mcp ingress spawn failed: {e}"))?;

        *self.accept_thread.lock().unwrap_or_else(|p| p.into_inner()) = Some(handle);
        Ok(ComputerUseMcpInfo {
            url: format!("http://127.0.0.1:{}", addr.port()),
            token: self.token.clone(),
            port: addr.port(),
        })
    }

    fn spawn_worker(self: &Arc<Self>, stream: TcpStream) {
        let done = Arc::new(AtomicBool::new(false));
        let done_flag = Arc::clone(&done);
        let conn_server = Arc::clone(self);
        let Ok(handle) = spawn_computer_use_thread("hostd-computer-use-conn", move || {
            serve_mcp_connection(&conn_server, stream);
            done_flag.store(true, Ordering::SeqCst);
        }) else {
            return;
        };

        let mut workers = self.workers.lock().unwrap_or_else(|p| p.into_inner());
        let mut idx = 0;
        while idx < workers.len() {
            if workers[idx].done.load(Ordering::SeqCst) {
                let finished = workers.swap_remove(idx);
                let _ = finished.handle.join();
            } else {
                idx += 1;
            }
        }
        workers.push(TrackedWorker { done, handle });
    }

    /// Close external admission (`stopping = true`) and wake the accept loop without joining yet.
    pub fn begin_shutdown(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        if let Some(addr) = self.listen_addr() {
            let _ = TcpStream::connect(("127.0.0.1", addr.port()));
        }
    }

    /// Join the accept loop and all in-flight connection worker threads.
    pub fn finish_shutdown(&self) {
        if let Some(handle) = self
            .accept_thread
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take()
        {
            let _ = handle.join();
        }
        let workers: Vec<TrackedWorker> = {
            let mut guard = self.workers.lock().unwrap_or_else(|p| p.into_inner());
            std::mem::take(&mut *guard)
        };
        for worker in workers {
            let _ = worker.handle.join();
        }
    }

    /// Stop the listener and wait for every in-flight handler to finish.
    pub fn stop(&self) {
        self.begin_shutdown();
        self.finish_shutdown();
    }

    /// Handle one Streamable HTTP `/mcp` request.
    pub fn handle_http_request(
        &self,
        method: &str,
        path: &str,
        raw_query: &str,
        headers: &[(String, String)],
        body: &[u8],
    ) -> McpHttpResponse {
        if self.stopping.load(Ordering::SeqCst) {
            return McpHttpResponse::json(
                503,
                json!({ "error": "MCP ingress is shutting down." }),
                Vec::new(),
            );
        }

        let host_header = header_value(headers, "host").unwrap_or("");
        let expected_port = self.listen_addr().map(|addr| addr.port());
        if !is_allowed_loopback_host(host_header, expected_port) {
            return McpHttpResponse::json(403, json!({ "error": "forbidden host" }), Vec::new());
        }

        let origin_header = header_value(headers, "origin");
        if method == "OPTIONS" {
            let mut resp_headers = vec![
                (
                    "Access-Control-Allow-Methods".to_owned(),
                    "POST, GET, OPTIONS".to_owned(),
                ),
                (
                    "Access-Control-Allow-Headers".to_owned(),
                    "Authorization, X-Poracode-Token, Content-Type, Mcp-Session-Id".to_owned(),
                ),
            ];
            if let Some(origin) = origin_header
                && is_allowed_loopback_origin(origin)
            {
                resp_headers.push(("Access-Control-Allow-Origin".to_owned(), origin.to_owned()));
            }
            return McpHttpResponse::empty(204, resp_headers);
        }

        if let Some(origin) = origin_header
            && !is_allowed_loopback_origin(origin)
        {
            return McpHttpResponse::json(403, json!({ "error": "forbidden origin" }), Vec::new());
        }

        if !self.is_authorized(headers) {
            return McpHttpResponse::json(401, json!({ "error": "unauthorized" }), Vec::new());
        }

        if path != "/mcp" {
            return McpHttpResponse::json(404, json!({ "error": "not found" }), Vec::new());
        }

        if method != "POST" {
            return McpHttpResponse::empty(405, vec![("Allow".to_owned(), "POST".to_owned())]);
        }

        let session_id = header_value(headers, "mcp-session-id")
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let resp_headers = vec![("Mcp-Session-Id".to_owned(), session_id)];

        let parsed: Value = if body.is_empty() {
            json!({})
        } else {
            match serde_json::from_slice(body) {
                Ok(v) => v,
                Err(_) => {
                    return McpHttpResponse::json(
                        400,
                        json!({
                            "jsonrpc": "2.0",
                            "id": Value::Null,
                            "error": { "code": -32700, "message": "Parse error" }
                        }),
                        resp_headers,
                    );
                }
            }
        };

        let identity = decode_thread_identity(raw_query);
        if let Some(batch) = parsed.as_array() {
            let mut replies = Vec::new();
            for item in batch {
                if let Some(reply) = self.handle_jsonrpc_message(item, &identity) {
                    replies.push(reply);
                }
            }
            return McpHttpResponse::json(200, Value::Array(replies), resp_headers);
        }

        match self.handle_jsonrpc_message(&parsed, &identity) {
            Some(reply) => McpHttpResponse::json(200, reply, resp_headers),
            None => McpHttpResponse::empty(202, resp_headers),
        }
    }

    fn is_authorized(&self, headers: &[(String, String)]) -> bool {
        let bearer = header_value(headers, "authorization").and_then(|v| {
            let trimmed = v.trim();
            let (scheme, rest) = trimmed.split_once(' ')?;
            if scheme.eq_ignore_ascii_case("bearer") {
                Some(rest.trim())
            } else {
                None
            }
        });
        let x_token = header_value(headers, "x-poracode-token").map(str::trim);
        let candidate = bearer.or(x_token).unwrap_or("");
        !candidate.is_empty() && constant_time_token_eq(candidate, &self.token)
    }

    /// Dispatch one JSON-RPC 2.0 request or notification.
    pub fn handle_jsonrpc_message(
        &self,
        message: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Value> {
        let obj = message.as_object()?;
        if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            return None;
        }
        let method = obj.get("method").and_then(Value::as_str)?;
        let id = obj.get("id").cloned().unwrap_or(Value::Null);
        let params = obj.get("params").cloned().unwrap_or_else(|| json!({}));

        match method {
            "initialize" => Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": MCP_PROTOCOL_VERSION,
                    "capabilities": { "tools": {} },
                    "serverInfo": {
                        "name": "computer_use",
                        "version": "0.2.0",
                    },
                    "instructions": computer_use_mcp_instructions(),
                }
            })),
            "notifications/initialized" | "initialized" => None,
            "ping" => Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {}
            })),
            "tools/list" => {
                let disabled: HashSet<&str> = identity
                    .disabled_tools
                    .iter()
                    .map(|d| normalize_tool_name(d))
                    .collect();
                let listed: Vec<Value> = self
                    .tools
                    .iter()
                    .filter(|spec| !disabled.contains(normalize_tool_name(spec.name)))
                    .map(serialize_tool_spec)
                    .collect();
                Some(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "tools": listed }
                }))
            }
            "tools/call" => Some(self.handle_tools_call(id, &params, identity)),
            _ => Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": {
                    "code": -32601,
                    "message": format!("Method not found: {method}"),
                }
            })),
        }
    }

    fn handle_tools_call(&self, id: Value, params: &Value, identity: &McpThreadIdentity) -> Value {
        if self.stopping.load(Ordering::SeqCst) {
            return json_rpc_error(id, -32000, "MCP ingress is shutting down.");
        }
        let raw_name = params.get("name").and_then(Value::as_str).unwrap_or("");
        let name = normalize_tool_name(raw_name);
        let args: Map<String, Value> = params
            .get("arguments")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();

        let effective_identity = if identity.pooled {
            let metadata = params
                .get("_meta")
                .filter(|v| v.is_object())
                .cloned()
                .unwrap_or_else(|| json!({}));
            let resolver = self
                .pooled_resolver
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .clone();
            let resolved = match resolver {
                Some(resolve) => match resolve(&metadata, "computer-use") {
                    Ok(opt) => opt,
                    Err(err) => return json_rpc_error(id, -32000, &err),
                },
                None => None,
            };
            let Some(resolved) =
                resolved.filter(|r| r.thread_id.as_deref().is_some_and(|t| !t.is_empty()))
            else {
                return tool_error_reply(id, "Pooled MCP session could not be resolved.");
            };
            let mut merged_disabled = identity.disabled_tools.clone();
            for tool in resolved.disabled_tools {
                if !merged_disabled.iter().any(|existing| existing == &tool) {
                    merged_disabled.push(tool);
                }
            }
            McpThreadIdentity {
                thread_id: resolved.thread_id,
                disabled_tools: merged_disabled,
                pooled: true,
            }
        } else {
            identity.clone()
        };

        if effective_identity
            .disabled_tools
            .iter()
            .any(|disabled| normalize_tool_name(disabled) == name)
        {
            return tool_error_reply(id, &format!("Tool disabled by Poracode: {name}"));
        }

        if !is_known_tool_name(name) {
            return tool_error_reply(id, &format!("Unknown tool: {name}"));
        }

        if self.stopping.load(Ordering::SeqCst) {
            return json_rpc_error(id, -32000, "MCP ingress is shutting down.");
        }

        match self
            .dispatcher
            .dispatch(name, &args, effective_identity.thread_id.as_deref())
        {
            Ok((result, notes)) => {
                let formatted = format_tool_result(name, &result, &notes);
                json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": formatted,
                })
            }
            Err(err) => tool_error_reply(id, &err),
        }
    }
}

impl Drop for ComputerUseMcpServer {
    fn drop(&mut self) {
        self.stop();
    }
}

fn serialize_tool_spec(spec: &ComputerUseToolSpec) -> Value {
    let mut obj = Map::new();
    obj.insert("name".to_owned(), json!(spec.name));
    obj.insert("description".to_owned(), json!(spec.description));
    obj.insert(
        "inputSchema".to_owned(),
        spec.published_input_schema.clone(),
    );
    if let Ok(ann) = serde_json::to_value(&spec.annotations)
        && !ann.is_null()
    {
        obj.insert("annotations".to_owned(), ann);
    }
    Value::Object(obj)
}

fn serve_mcp_connection(server: &ComputerUseMcpServer, mut stream: TcpStream) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() >= MAX_MCP_HEAD_BYTES {
            let _ = stream.write_all(
                b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
            return;
        }
        let Ok(n) = stream.read(&mut chunk) else {
            return;
        };
        if n == 0 {
            return;
        }
        buf.extend_from_slice(&chunk[..n]);
    };

    let (method, path, raw_query, headers, content_length) = {
        let head_str = String::from_utf8_lossy(&buf[..head_end]);
        let mut lines = head_str.lines();
        let Some(req_line) = lines.next() else {
            return;
        };
        let mut parts = req_line.split_whitespace();
        let (Some(method), Some(target)) = (parts.next(), parts.next()) else {
            return;
        };
        let (path, raw_query) = target.split_once('?').unwrap_or((target, ""));
        let mut headers = Vec::new();
        let mut content_length = 0usize;
        for line in lines {
            if line.is_empty() {
                continue;
            }
            if let Some((k, v)) = line.split_once(':') {
                let key = k.trim().to_ascii_lowercase();
                let val = v.trim().to_owned();
                if key == "content-length" {
                    content_length = val.parse().unwrap_or(usize::MAX);
                }
                headers.push((key, val));
            }
        }
        (
            method.to_owned(),
            path.to_owned(),
            raw_query.to_owned(),
            headers,
            content_length,
        )
    };

    if content_length > MAX_MCP_BODY_BYTES {
        let _ = stream.write_all(
            b"HTTP/1.1 413 Payload Too Large\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
        return;
    }

    let mut body = buf.split_off(head_end);
    while body.len() < content_length {
        let Ok(n) = stream.read(&mut chunk) else {
            return;
        };
        if n == 0 {
            return;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(content_length);

    let resp = server.handle_http_request(&method, &path, &raw_query, &headers, &body);
    let reason = match resp.status {
        200 => "OK",
        202 => "Accepted",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        503 => "Service Unavailable",
        _ => "Internal Server Error",
    };
    let mut out = format!(
        "HTTP/1.1 {} {reason}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nContent-Length: {}\r\nConnection: close\r\n",
        resp.status,
        resp.body.len()
    );
    for (k, v) in &resp.headers {
        let _ = write!(&mut out, "{k}: {v}\r\n");
    }
    out.push_str("\r\n");
    let _ = stream.write_all(out.as_bytes());
    if !resp.body.is_empty() {
        let _ = stream.write_all(&resp.body);
    }
    let _ = stream.flush();
}

/// Decode `?thread=&title=&pooled=1&disable=...` from the request query string.
pub fn decode_thread_identity(raw_query: &str) -> McpThreadIdentity {
    let mut identity = McpThreadIdentity::default();
    if raw_query.is_empty() {
        return identity;
    }
    for (key, value) in form_urlencoded::parse(raw_query.as_bytes()) {
        match key.as_ref() {
            "pooled" if value == "1" => {
                identity.pooled = true;
            }
            "thread" | "threadId" if !value.is_empty() => {
                identity.thread_id = Some(value.into_owned());
            }
            "disable" if !value.is_empty() => {
                identity.disabled_tools.push(value.into_owned());
            }
            "disabledTools" if !value.is_empty() => {
                for part in value.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                    identity.disabled_tools.push(part.to_owned());
                }
            }
            _ => {}
        }
    }
    identity
}

fn header_value<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

fn is_allowed_loopback_host(raw_host: &str, expected_port: Option<u16>) -> bool {
    let trimmed = raw_host.trim();
    if trimmed.is_empty() || trimmed.contains(['/', '@', '?', '#']) {
        return false;
    }
    let Some((name, port)) = crate::managed_routes::authority_host(trimmed) else {
        return false;
    };
    if !port.is_none_or(|p| expected_port.is_none_or(|bp| p == bp)) {
        return false;
    }
    is_loopback_host_name(name)
}

fn is_allowed_loopback_origin(raw_origin: &str) -> bool {
    let trimmed = raw_origin.trim().trim_end_matches('/');
    let Some((scheme, authority)) = trimmed.split_once("://") else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return false;
    }
    if authority.is_empty() || authority.contains(['/', '@', '?', '#']) {
        return false;
    }
    let Some((name, _port)) = crate::managed_routes::authority_host(authority) else {
        return false;
    };
    is_loopback_host_name(name)
}

fn is_loopback_host_name(name: &str) -> bool {
    if name.eq_ignore_ascii_case("localhost") {
        return true;
    }
    if let Some(prefix) = name
        .to_ascii_lowercase()
        .strip_suffix(".localhost")
        .filter(|p| !p.is_empty())
    {
        return prefix.split('.').all(|label| {
            !label.is_empty()
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        });
    }
    name.parse::<IpAddr>()
        .is_ok_and(|ip| ip.to_canonical().is_loopback())
}

fn constant_time_token_eq(a: &str, b: &str) -> bool {
    let da = Sha256::digest(a.as_bytes());
    let db = Sha256::digest(b.as_bytes());
    verify_slices_are_equal(da.as_slice(), db.as_slice()).is_ok()
}

fn tool_error_reply(id: Value, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": {
            "isError": true,
            "content": [{ "type": "text", "text": message }]
        }
    })
}

fn json_rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message }
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use std::io::{Read, Write};
    use std::net::TcpStream;

    use super::*;
    use crate::computer_use::dispatch::ComputerUseVisionStore;
    use crate::computer_use::dispatch::test_support::MockComputerUseDriver;
    use crate::computer_use::types::ComputerUseDriver;

    fn test_server() -> (Arc<MockComputerUseDriver>, Arc<ComputerUseMcpServer>) {
        let driver = Arc::new(MockComputerUseDriver::default());
        let vision = Arc::new(ComputerUseVisionStore::new());
        let dispatcher = Arc::new(ComputerUseDispatcher::new(
            Arc::clone(&driver) as Arc<dyn ComputerUseDriver>,
            None,
            vision,
            0,
        ));
        let server = Arc::new(ComputerUseMcpServer::with_token(
            "secret-cu-token".to_owned(),
            dispatcher,
        ));
        (driver, server)
    }

    #[test]
    fn enforces_host_origin_cors_auth_method_and_path() {
        let (_driver, server) = test_server();

        // Missing or non-loopback Host -> 403
        let bad_host = server.handle_http_request(
            "POST",
            "/mcp",
            "",
            &[
                ("host".to_owned(), "evil.com".to_owned()),
                (
                    "authorization".to_owned(),
                    "Bearer secret-cu-token".to_owned(),
                ),
            ],
            b"{}",
        );
        assert_eq!(bad_host.status, 403);

        // Non-loopback IP Host -> 403
        let lan_host = server.handle_http_request(
            "POST",
            "/mcp",
            "",
            &[
                ("host".to_owned(), "192.168.1.50:9000".to_owned()),
                (
                    "authorization".to_owned(),
                    "Bearer secret-cu-token".to_owned(),
                ),
            ],
            b"{}",
        );
        assert_eq!(lan_host.status, 403);

        // IPv6 loopback Host with non-loopback Origin -> 403
        let bad_origin = server.handle_http_request(
            "POST",
            "/mcp",
            "",
            &[
                ("host".to_owned(), "[::1]:1234".to_owned()),
                ("origin".to_owned(), "https://evil.example".to_owned()),
                (
                    "authorization".to_owned(),
                    "Bearer secret-cu-token".to_owned(),
                ),
            ],
            b"{}",
        );
        assert_eq!(bad_origin.status, 403);

        // OPTIONS echoes CORS Allow-Origin only for loopback origins
        let opt_loopback = server.handle_http_request(
            "OPTIONS",
            "/mcp",
            "",
            &[
                ("host".to_owned(), "127.0.0.1".to_owned()),
                ("origin".to_owned(), "http://localhost:3000".to_owned()),
            ],
            b"",
        );
        assert_eq!(opt_loopback.status, 204);
        assert!(
            opt_loopback
                .headers
                .iter()
                .any(|(k, v)| k == "Access-Control-Allow-Origin" && v == "http://localhost:3000")
        );

        let opt_evil = server.handle_http_request(
            "OPTIONS",
            "/mcp",
            "",
            &[
                ("host".to_owned(), "127.0.0.1".to_owned()),
                ("origin".to_owned(), "https://evil.example".to_owned()),
            ],
            b"",
        );
        assert_eq!(opt_evil.status, 204);
        assert!(
            !opt_evil
                .headers
                .iter()
                .any(|(k, _)| k == "Access-Control-Allow-Origin")
        );

        // Unauthorized -> 401
        let unauth = server.handle_http_request(
            "POST",
            "/mcp",
            "",
            &[("host".to_owned(), "localhost".to_owned())],
            b"{}",
        );
        assert_eq!(unauth.status, 401);

        // Wrong path -> 404
        let not_found = server.handle_http_request(
            "POST",
            "/other",
            "",
            &[
                ("host".to_owned(), "localhost".to_owned()),
                ("x-poracode-token".to_owned(), "secret-cu-token".to_owned()),
            ],
            b"{}",
        );
        assert_eq!(not_found.status, 404);

        // GET /mcp -> 405 Allow: POST
        let method_not_allowed = server.handle_http_request(
            "GET",
            "/mcp",
            "",
            &[
                ("host".to_owned(), "localhost".to_owned()),
                ("x-poracode-token".to_owned(), "secret-cu-token".to_owned()),
            ],
            b"",
        );
        assert_eq!(method_not_allowed.status, 405);
        assert!(
            method_not_allowed
                .headers
                .iter()
                .any(|(k, v)| k == "Allow" && v == "POST")
        );
    }

    #[test]
    fn initialize_tools_list_pooled_and_shutdown_503() {
        let (_driver, server) = test_server();
        server.set_pooled_identity_resolver(Some(Arc::new(|meta, server_id| {
            assert_eq!(server_id, "computer-use");
            if meta.get("sessionKey").and_then(Value::as_str) == Some("sk-1") {
                Ok(Some(McpThreadIdentity {
                    thread_id: Some("resolved-thread".to_owned()),
                    disabled_tools: vec!["drag".to_owned()],
                    pooled: true,
                }))
            } else {
                Ok(None)
            }
        })));

        let auth = vec![
            ("host".to_owned(), "127.0.0.1".to_owned()),
            (
                "authorization".to_owned(),
                "Bearer secret-cu-token".to_owned(),
            ),
        ];

        // Initialize
        let init = server.handle_http_request(
            "POST",
            "/mcp",
            "",
            &auth,
            br#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
        );
        assert_eq!(init.status, 200);
        let init_json: Value = serde_json::from_slice(&init.body).unwrap();
        assert_eq!(init_json["result"]["protocolVersion"], MCP_PROTOCOL_VERSION);
        assert_eq!(init_json["result"]["serverInfo"]["name"], "computer_use");
        assert_eq!(init_json["result"]["serverInfo"]["version"], "0.2.0");

        // tools/list filters disabled tools (via alias or canonical)
        let list = server.handle_http_request(
            "POST",
            "/mcp",
            "disable=key",
            &auth,
            br#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#,
        );
        assert_eq!(list.status, 200);
        let list_json: Value = serde_json::from_slice(&list.body).unwrap();
        let names: Vec<&str> = list_json["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert!(names.contains(&"click"));
        assert!(!names.contains(&"press_key"));

        // ?pooled=1 resolves thread and applies disabled_tools from resolver
        let pooled_ok = server.handle_http_request(
            "POST",
            "/mcp",
            "pooled=1",
            &auth,
            br#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"enable","arguments":{},"_meta":{"sessionKey":"sk-1"}}}"#,
        );
        assert_eq!(pooled_ok.status, 200);
        let pooled_json: Value = serde_json::from_slice(&pooled_ok.body).unwrap();
        assert_ne!(pooled_json["result"]["isError"], true);

        let pooled_disabled = server.handle_http_request(
            "POST",
            "/mcp",
            "pooled=1",
            &auth,
            br#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"drag","arguments":{},"_meta":{"sessionKey":"sk-1"}}}"#,
        );
        let disabled_json: Value = serde_json::from_slice(&pooled_disabled.body).unwrap();
        assert_eq!(disabled_json["result"]["isError"], true);
        assert!(
            disabled_json["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("Tool disabled by Poracode: drag")
        );

        let pooled_missing = server.handle_http_request(
            "POST",
            "/mcp",
            "pooled=1",
            &auth,
            br#"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"list_windows","arguments":{}}}"#,
        );
        let missing_json: Value = serde_json::from_slice(&pooled_missing.body).unwrap();
        assert_eq!(missing_json["result"]["isError"], true);

        // Stop -> returns 503
        server.stop();
        let after_stop = server.handle_http_request(
            "POST",
            "/mcp",
            "",
            &auth,
            br#"{"jsonrpc":"2.0","id":6,"method":"ping"}"#,
        );
        assert_eq!(after_stop.status, 503);
    }

    #[test]
    fn real_tcp_loopback_listener_serves_and_stops_cleanly() {
        let (_driver, server) = test_server();
        let info = server.start().expect("start server");
        assert!(info.url.starts_with("http://127.0.0.1:"));

        let mut stream = TcpStream::connect(("127.0.0.1", info.port)).expect("connect");
        let body = br#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        let req = format!(
            "POST /mcp?thread=t1 HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            info.port,
            info.token,
            body.len()
        );
        stream.write_all(req.as_bytes()).unwrap();
        stream.write_all(body).unwrap();
        stream.flush().unwrap();

        let mut resp_bytes = Vec::new();
        stream.read_to_end(&mut resp_bytes).unwrap();
        let resp_str = String::from_utf8_lossy(&resp_bytes);
        assert!(resp_str.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(resp_str.contains("\"result\":{}"));

        server.stop();
        assert!(server.info().is_none());
    }
}
