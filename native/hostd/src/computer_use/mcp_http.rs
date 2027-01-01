//! Loopback-only Streamable HTTP `/mcp` server for Computer Use.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use aws_lc_rs::constant_time::verify_slices_are_equal;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::shutdown::{AcceptBackoff, IncomingSockets, ListenerStop};
use crate::ws::WsWake;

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
const MCP_READ_TIMEOUT: Duration = Duration::from_secs(10);
const MCP_WRITE_TIMEOUT: Duration = Duration::from_secs(10);

struct TrackedWorker {
    done: Arc<AtomicBool>,
    handle: JoinHandle<()>,
}

struct Listener {
    addr: SocketAddr,
    stop: Arc<ListenerStop>,
    handle: JoinHandle<()>,
}

#[derive(Default)]
pub(super) struct SessionPolicy {
    pub(super) sequence: Option<u64>,
    pub(super) disabled: bool,
    pub(super) tools: Vec<String>,
}

struct SessionScope {
    identity: McpThreadIdentity,
    revoked: Arc<AtomicBool>,
}

type SessionScopes = Arc<Mutex<HashMap<[u8; 32], Arc<SessionScope>>>>;

struct SessionGuard {
    scopes: SessionScopes,
    key: [u8; 32],
    scope: Arc<SessionScope>,
    interrupt_signal: Arc<(Mutex<()>, Condvar)>,
}

impl Drop for SessionGuard {
    fn drop(&mut self) {
        {
            let (lock, signal) = &*self.interrupt_signal;
            let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
            self.scope.revoked.store(true, Ordering::SeqCst);
            signal.notify_all();
        }
        self.scopes
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&self.key);
    }
}

pub(crate) struct ComputerUseSessionAccess {
    pub(crate) url: String,
    pub(crate) token: String,
    _guard: SessionGuard,
}

impl ComputerUseSessionAccess {
    pub(crate) fn is_revoked(&self) -> bool {
        self._guard.scope.revoked.load(Ordering::SeqCst)
    }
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
    session_scopes: SessionScopes,
    pub(super) session_policy: Arc<Mutex<SessionPolicy>>,
    dispatcher: Arc<ComputerUseDispatcher>,
    pooled_resolver: Mutex<Option<PooledIdentityResolver>>,
    tools: &'static [ComputerUseToolSpec],
    stopping: Arc<AtomicBool>,
    listener: Mutex<Option<Listener>>,
    finish_lock: Mutex<()>,
    workers: Mutex<Vec<TrackedWorker>>,
    incoming: IncomingSockets,
    wake: Option<WsWake>,
}

impl ComputerUseMcpServer {
    /// Create a new Computer Use MCP HTTP server with a fresh random 32-byte Bearer token.
    pub fn new(dispatcher: Arc<ComputerUseDispatcher>) -> Result<Self, String> {
        let token = new_token()?;
        Ok(Self::with_token(token, dispatcher))
    }

    pub(super) fn session_access(
        &self,
        thread_id: &str,
        disabled_tools: &[String],
    ) -> Result<Option<ComputerUseSessionAccess>, String> {
        if thread_id.trim().is_empty() {
            return Err("Computer Use session requires a thread ID.".to_owned());
        }
        let Some(info) = self.info() else {
            return Ok(None);
        };
        let policy = self
            .session_policy
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if policy.disabled {
            return Ok(None);
        }
        let mut tools = disabled_tools.to_vec();
        for tool in &policy.tools {
            if !tools.contains(tool) {
                tools.push(tool.clone());
            }
        }
        let token = new_token()?;
        let key = token_key(&token);
        let scope = Arc::new(SessionScope {
            identity: McpThreadIdentity {
                thread_id: Some(thread_id.to_owned()),
                disabled_tools: tools,
                pooled: false,
            },
            revoked: Arc::new(AtomicBool::new(false)),
        });
        let mut scopes = self
            .session_scopes
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if self.stopping.load(Ordering::SeqCst) || scopes.contains_key(&key) {
            return Err("Computer Use session access is unavailable.".to_owned());
        }
        scopes.insert(key, Arc::clone(&scope));
        Ok(Some(ComputerUseSessionAccess {
            url: format!("{}/mcp", info.url),
            token,
            _guard: SessionGuard {
                scopes: Arc::clone(&self.session_scopes),
                key,
                scope,
                interrupt_signal: Arc::clone(&self.dispatcher.interrupt_signal),
            },
        }))
    }

    pub(super) fn revoke_session_access(&self) {
        let scopes = self
            .session_scopes
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .drain()
            .map(|(_, scope)| scope)
            .collect::<Vec<_>>();
        let (lock, signal) = &*self.dispatcher.interrupt_signal;
        let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        for scope in scopes {
            scope.revoked.store(true, Ordering::SeqCst);
        }
        signal.notify_all();
    }

    /// Create a server with an explicit Bearer token (used in tests).
    pub fn with_token(token: String, dispatcher: Arc<ComputerUseDispatcher>) -> Self {
        Self {
            token,
            session_scopes: Arc::new(Mutex::new(HashMap::new())),
            session_policy: Arc::new(Mutex::new(SessionPolicy::default())),
            dispatcher,
            pooled_resolver: Mutex::new(None),
            tools: shared_tool_catalog(),
            stopping: Arc::new(AtomicBool::new(false)),
            listener: Mutex::new(None),
            finish_lock: Mutex::new(()),
            workers: Mutex::new(Vec::new()),
            incoming: IncomingSockets::default(),
            wake: WsWake::new(),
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
        self.listener
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .map(|listener| listener.addr)
    }

    /// Published MCP info once started and not stopping.
    pub fn info(&self) -> Option<ComputerUseMcpInfo> {
        let listener = self.listener.lock().unwrap_or_else(|p| p.into_inner());
        if self.stopping.load(Ordering::SeqCst) {
            return None;
        }
        let addr = listener.as_ref()?.addr;
        Some(ComputerUseMcpInfo {
            url: format!("http://127.0.0.1:{}", addr.port()),
            token: self.token.clone(),
            port: addr.port(),
        })
    }

    /// Bind strictly to `127.0.0.1:0` and start serving `/mcp`.
    pub fn start(self: &Arc<Self>) -> Result<ComputerUseMcpInfo, String> {
        if self.wake.is_none() {
            return Err("Computer-use MCP shutdown wake is unavailable.".to_owned());
        }
        let mut active = self.listener.lock().unwrap_or_else(|p| p.into_inner());
        if self.stopping.load(Ordering::SeqCst) {
            return Err("Computer-use MCP ingress is stopping.".to_owned());
        }
        if let Some(listener) = active.as_ref() {
            return Ok(ComputerUseMcpInfo {
                url: format!("http://127.0.0.1:{}", listener.addr.port()),
                token: self.token.clone(),
                port: listener.addr.port(),
            });
        }
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .map_err(|e| format!("computer-use mcp ingress bind: {e}"))?;
        let addr = listener
            .local_addr()
            .map_err(|e| format!("computer-use mcp ingress local_addr: {e}"))?;
        let stop = ListenerStop::new(&listener)
            .map_err(|e| format!("computer-use mcp ingress wake setup: {e}"))?;
        let accept_stop = Arc::clone(&stop);

        let server = Arc::clone(self);
        let handle = spawn_computer_use_thread("hostd-computer-use-mcp", move || {
            let mut backoff = AcceptBackoff::default();
            while !server.stopping.load(Ordering::SeqCst) {
                let stream = match accept_stop.accept(&listener) {
                    Ok(Some((stream, _))) => stream,
                    Ok(None) => break,
                    Err(error) => {
                        if accept_stop
                            .wait_timeout(backoff.retry(&error, "computer-use MCP accept"))
                        {
                            break;
                        }
                        continue;
                    }
                };
                if server.stopping.load(Ordering::SeqCst) {
                    break;
                }
                match server.spawn_worker(stream) {
                    Ok(()) => backoff.reset(),
                    Err(error) => {
                        if accept_stop
                            .wait_timeout(backoff.retry(&error, "computer-use MCP worker"))
                        {
                            break;
                        }
                    }
                }
            }
        })
        .map_err(|e| format!("computer-use mcp ingress spawn failed: {e}"))?;

        *active = Some(Listener { addr, stop, handle });
        Ok(ComputerUseMcpInfo {
            url: format!("http://127.0.0.1:{}", addr.port()),
            token: self.token.clone(),
            port: addr.port(),
        })
    }

    fn spawn_worker(self: &Arc<Self>, stream: TcpStream) -> std::io::Result<()> {
        if self.wake.is_none() {
            return Err(std::io::Error::other(
                "computer-use MCP shutdown wake is unavailable",
            ));
        }
        let Some(incoming) = self.incoming.track(&stream)? else {
            return Ok(());
        };
        let done = Arc::new(AtomicBool::new(false));
        let done_flag = Arc::clone(&done);
        let conn_server = Arc::clone(self);
        let handle = spawn_computer_use_thread("hostd-computer-use-conn", move || {
            let _incoming = incoming;
            serve_mcp_connection(&conn_server, stream);
            done_flag.store(true, Ordering::SeqCst);
        })?;

        let mut workers = self.workers.lock().unwrap_or_else(|p| p.into_inner());
        let mut idx = 0;
        while idx < workers.len() {
            if workers[idx].done.load(Ordering::SeqCst) || workers[idx].handle.is_finished() {
                let finished = workers.swap_remove(idx);
                let _ = finished.handle.join();
            } else {
                idx += 1;
            }
        }
        workers.push(TrackedWorker { done, handle });
        Ok(())
    }

    /// Close external admission (`stopping = true`) and wake the accept loop without joining yet.
    pub fn begin_shutdown(&self) {
        let listener = self.listener.lock().unwrap_or_else(|p| p.into_inner());
        if !self.stopping.swap(true, Ordering::SeqCst)
            && let Some(wake) = &self.wake
        {
            wake.sender().notify();
        }
        self.incoming.close_all();
        if let Some(listener) = listener.as_ref() {
            listener.stop.trigger();
        }
    }

    /// Join the accept loop and all in-flight connection worker threads.
    pub fn finish_shutdown(&self) {
        let _finish = self.finish_lock.lock().unwrap_or_else(|p| p.into_inner());
        self.begin_shutdown();
        let listener = self
            .listener
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take();
        if let Some(listener) = listener {
            let _ = listener.handle.join();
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

        let Some(scope) = self.authorized_scope(headers) else {
            return McpHttpResponse::json(401, json!({ "error": "unauthorized" }), Vec::new());
        };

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

        let identity = scope.as_ref().map_or_else(
            || decode_thread_identity(raw_query),
            |scope| scope.identity.clone(),
        );
        if let Some(batch) = parsed.as_array() {
            let mut replies = Vec::new();
            for item in batch {
                if let Some(reply) = self.handle_scoped_message(item, &identity, scope.as_deref()) {
                    replies.push(reply);
                }
            }
            if replies.is_empty() {
                return McpHttpResponse::empty(202, resp_headers);
            }
            return McpHttpResponse::json(200, Value::Array(replies), resp_headers);
        }

        match self.handle_scoped_message(&parsed, &identity, scope.as_deref()) {
            Some(reply) => McpHttpResponse::json(200, reply, resp_headers),
            None => McpHttpResponse::empty(202, resp_headers),
        }
    }

    fn authorized_scope(&self, headers: &[(String, String)]) -> Option<Option<Arc<SessionScope>>> {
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
        if candidate.is_empty() {
            return None;
        }
        if constant_time_token_eq(candidate, &self.token) {
            return Some(None);
        }
        let scopes = self
            .session_scopes
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        scopes.get(&token_key(candidate)).cloned().map(Some)
    }

    /// Dispatch one JSON-RPC 2.0 request or notification.
    pub fn handle_jsonrpc_message(
        &self,
        message: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Value> {
        self.handle_scoped_message(message, identity, None)
    }

    fn handle_scoped_message(
        &self,
        message: &Value,
        identity: &McpThreadIdentity,
        scope: Option<&SessionScope>,
    ) -> Option<Value> {
        let obj = message.as_object()?;
        if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            return None;
        }
        let method = obj.get("method").and_then(Value::as_str)?;
        let id = obj.get("id")?.clone();
        if scope.is_some_and(|scope| scope.revoked.load(Ordering::SeqCst)) {
            return Some(json_rpc_error(
                id,
                -32000,
                "Computer Use session was revoked.",
            ));
        }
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
            "tools/call" => Some(self.handle_tools_call(id, &params, identity, scope)),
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

    fn handle_tools_call(
        &self,
        id: Value,
        params: &Value,
        identity: &McpThreadIdentity,
        scope: Option<&SessionScope>,
    ) -> Value {
        if self.stopping.load(Ordering::SeqCst) {
            return json_rpc_error(id, -32000, "MCP ingress is shutting down.");
        }
        if scope.is_some_and(|scope| scope.revoked.load(Ordering::SeqCst)) {
            return json_rpc_error(id, -32000, "Computer Use session was revoked.");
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

        if name == "perform"
            && let Some(steps) = args.get("steps").and_then(Value::as_array)
            && let Some(disabled) = steps
                .iter()
                .filter_map(|step| step.get("action").and_then(Value::as_str))
                .find(|action| {
                    effective_identity.disabled_tools.iter().any(|disabled| {
                        normalize_tool_name(disabled) == normalize_tool_name(action)
                    })
                })
        {
            return tool_error_reply(id, &format!("Tool disabled by Poracode: {disabled}"));
        }

        if !is_known_tool_name(name) {
            return tool_error_reply(id, &format!("Unknown tool: {name}"));
        }

        if self.stopping.load(Ordering::SeqCst) {
            return json_rpc_error(id, -32000, "MCP ingress is shutting down.");
        }
        if scope.is_some_and(|scope| scope.revoked.load(Ordering::SeqCst)) {
            return json_rpc_error(id, -32000, "Computer Use session was revoked.");
        }

        match self.dispatcher.dispatch_scoped(
            name,
            &args,
            effective_identity.thread_id.as_deref(),
            scope.map(|scope| Arc::clone(&scope.revoked)),
        ) {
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

fn read_mcp_chunk(
    server: &ComputerUseMcpServer,
    stream: &mut TcpStream,
    chunk: &mut [u8],
    deadline: Instant,
) -> std::io::Result<usize> {
    let remaining = deadline
        .checked_duration_since(Instant::now())
        .filter(|duration| !duration.is_zero())
        .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::TimedOut))?;
    let wake = server
        .wake
        .as_ref()
        .ok_or_else(|| std::io::Error::other("computer-use MCP shutdown wake is unavailable"))?;
    let timeout = remaining.as_millis().min(i32::MAX as u128) as i32;
    if server.stopping.load(Ordering::SeqCst)
        || !wake.wait_ready(stream, false, timeout.max(1))
        || server.stopping.load(Ordering::SeqCst)
    {
        return Err(std::io::ErrorKind::Interrupted.into());
    }
    stream.set_read_timeout(Some(remaining))?;
    stream.read(chunk)
}

fn write_mcp_chunk(
    server: &ComputerUseMcpServer,
    stream: &mut TcpStream,
    mut bytes: &[u8],
    deadline: Instant,
) -> std::io::Result<()> {
    let wake = server
        .wake
        .as_ref()
        .ok_or_else(|| std::io::Error::other("computer-use MCP shutdown wake is unavailable"))?;
    stream.set_nonblocking(true)?;
    while !bytes.is_empty() {
        if server.stopping.load(Ordering::SeqCst) {
            return Err(std::io::ErrorKind::Interrupted.into());
        }
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .filter(|duration| !duration.is_zero())
            .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::TimedOut))?;
        match stream.write(bytes) {
            Ok(0) => return Err(std::io::ErrorKind::WriteZero.into()),
            Ok(count) => bytes = &bytes[count..],
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                let timeout = remaining.as_millis().min(i32::MAX as u128) as i32;
                if !wake.wait_writable(stream, timeout.max(1)) {
                    return Err(if server.stopping.load(Ordering::SeqCst) {
                        std::io::ErrorKind::Interrupted
                    } else {
                        std::io::ErrorKind::TimedOut
                    }
                    .into());
                }
            }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

fn serve_mcp_connection(server: &ComputerUseMcpServer, mut stream: TcpStream) {
    let deadline = Instant::now() + MCP_READ_TIMEOUT;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() >= MAX_MCP_HEAD_BYTES {
            let _ = write_mcp_chunk(
                server,
                &mut stream,
                b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                Instant::now() + MCP_WRITE_TIMEOUT,
            );
            return;
        }
        let Ok(n) = read_mcp_chunk(server, &mut stream, &mut chunk, deadline) else {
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
        let _ = write_mcp_chunk(
            server,
            &mut stream,
            b"HTTP/1.1 413 Payload Too Large\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            Instant::now() + MCP_WRITE_TIMEOUT,
        );
        return;
    }

    let mut body = buf.split_off(head_end);
    while body.len() < content_length {
        let Ok(n) = read_mcp_chunk(server, &mut stream, &mut chunk, deadline) else {
            return;
        };
        if n == 0 {
            return;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(content_length);

    if server.stopping.load(Ordering::SeqCst) || Instant::now() >= deadline {
        return;
    }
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
    let deadline = Instant::now() + MCP_WRITE_TIMEOUT;
    if write_mcp_chunk(server, &mut stream, out.as_bytes(), deadline).is_ok() {
        let _ = write_mcp_chunk(server, &mut stream, &resp.body, deadline);
    }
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

fn new_token() -> Result<String, String> {
    let mut secret = [0u8; 32];
    getrandom::fill(&mut secret)
        .map_err(|e| format!("failed to generate computer-use MCP token: {e}"))?;
    let mut token = String::with_capacity(secret.len() * 2);
    for byte in secret {
        let _ = write!(&mut token, "{byte:02x}");
    }
    Ok(token)
}

fn token_key(token: &str) -> [u8; 32] {
    Sha256::digest(token.as_bytes()).into()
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
    fn session_access_reports_server_revocation() {
        let (_, server) = test_server();
        server.start().expect("start fake ingress");
        let access = server
            .session_access("thread", &[])
            .expect("access")
            .expect("grant");
        assert!(!access.is_revoked());
        server.revoke_session_access();
        assert!(access.is_revoked());
        let next = server
            .session_access("thread", &[])
            .expect("access")
            .expect("grant");
        assert!(!next.is_revoked());
        drop(access);
        assert!(!next.is_revoked());
        server.stop();
    }

    #[test]
    fn session_access_binds_identity_restrictions_and_revokes_on_drop() {
        use crate::computer_use::ComputerUseActivityEvent;

        let (_, server) = test_server();
        server.start().expect("start fake ingress");
        let events = Arc::new(Mutex::new(Vec::new()));
        let recorded = Arc::clone(&events);
        server
            .dispatcher
            .set_activity_sink(Some(Arc::new(move |event| {
                recorded.lock().expect("events").push(event);
            })));
        let access = server
            .session_access("thread-a", &["press_key".to_owned()])
            .expect("issue access")
            .expect("running ingress");
        let token = access.token.clone();
        let headers = |token: &str| {
            vec![
                ("host".to_owned(), "127.0.0.1".to_owned()),
                ("authorization".to_owned(), format!("Bearer {token}")),
            ]
        };
        let request = |token: &str, body: &[u8]| {
            server.handle_http_request(
                "POST",
                "/mcp",
                "thread=thread-b&pooled=1&disable=enable",
                &headers(token),
                body,
            )
        };
        let list = request(&token, br#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#);
        let list: Value = serde_json::from_slice(&list.body).expect("list response");
        assert!(
            list["result"]["tools"]
                .as_array()
                .expect("tools")
                .iter()
                .all(|tool| { tool["name"] != "press_key" })
        );
        let disabled = request(
            &token,
            br#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"press_key","arguments":{}}}"#,
        );
        let disabled: Value = serde_json::from_slice(&disabled.body).expect("disabled response");
        assert_eq!(disabled["result"]["isError"], true);
        let nested = request(
            &token,
            br#"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"perform","arguments":{"steps":[{"action":"press_key","key":"Enter"}]}}}"#,
        );
        let nested: Value = serde_json::from_slice(&nested.body).expect("nested response");
        assert_eq!(nested["result"]["isError"], true);
        assert!(
            nested["result"]["content"][0]["text"]
                .as_str()
                .expect("error text")
                .contains("Tool disabled by Poracode: press_key")
        );
        let enabled = request(
            &token,
            br#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"enable","arguments":{},"_meta":{"threadId":"thread-b"}}}"#,
        );
        let enabled: Value = serde_json::from_slice(&enabled.body).expect("enable response");
        assert_ne!(enabled["result"]["isError"], true);
        assert!(events.lock().expect("events").iter().any(|event| matches!(
            event,
            ComputerUseActivityEvent::Session { thread_id, active: true } if thread_id == "thread-a"
        )));
        drop(access);
        assert_eq!(request(&token, b"{}").status, 401);
        assert_eq!(
            request(
                "secret-cu-token",
                br#"{"jsonrpc":"2.0","id":4,"method":"ping"}"#
            )
            .status,
            200
        );
        server.stop();
    }

    #[test]
    fn revocation_during_action_stops_driver_dispatch() {
        use crate::computer_use::ComputerUseActivityEvent;

        let (driver, server) = test_server();
        server.start().expect("start fake ingress");
        let access = server
            .session_access("thread-a", &[])
            .expect("issue access")
            .expect("running ingress");
        let token = access.token.clone();
        let access = Mutex::new(Some(access));
        server
            .dispatcher
            .set_activity_sink(Some(Arc::new(move |event| {
                if matches!(event, ComputerUseActivityEvent::Action { active: true, .. }) {
                    drop(access.lock().expect("access").take());
                }
            })));
        let response = server.handle_http_request(
            "POST",
            "/mcp",
            "",
            &[
                ("host".to_owned(), "127.0.0.1".to_owned()),
                ("authorization".to_owned(), format!("Bearer {token}")),
            ],
            br#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"press_key","arguments":{"window":{"app":"calc","id":1},"key":"Enter"}}}"#,
        );
        let response: Value = serde_json::from_slice(&response.body).expect("response");
        assert_eq!(response["result"]["isError"], true);
        assert!(driver.press_key_calls.lock().expect("calls").is_empty());
        server.stop();
    }

    #[test]
    fn enforces_host_origin_cors_auth_method_and_path() {
        let (_driver, server) = test_server();

        let quiet = server.handle_http_request("POST", "/mcp", "", &[
            ("host".to_owned(), "localhost".to_owned()),
            ("authorization".to_owned(), "Bearer secret-cu-token".to_owned()),
        ], br#"[{"jsonrpc":"2.0","method":"notifications/cancelled"},{"jsonrpc":"2.0","method":"tools/call"}]"#);
        assert_eq!(quiet.status, 202);
        assert!(quiet.body.is_empty());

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

    #[test]
    fn shutdown_wakes_partial_request_and_closes_admission() {
        let (_driver, server) = test_server();
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let mut client =
            TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
        let (stream, _) = listener.accept().expect("accept");
        server.spawn_worker(stream).expect("spawn worker");
        client
            .write_all(b"POST /mcp HTTP/1.1\r\nContent-Length: 100\r\n\r\n{")
            .expect("partial request");
        let started = Instant::now();
        server.stop();
        assert!(started.elapsed() < Duration::from_secs(3));
        assert_eq!(server.incoming.len(), 0);
        let (stream, _) = {
            let _client =
                TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
            listener.accept().expect("accept")
        };
        server.spawn_worker(stream).expect("closed admission");
        assert_eq!(server.incoming.len(), 0);
    }

    #[test]
    fn shutdown_wakes_a_blocked_response_writer() {
        let (_driver, server) = test_server();
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let client = TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
        client
            .set_read_timeout(Some(Duration::from_secs(3)))
            .expect("read timeout");
        let (mut stream, _) = listener.accept().expect("accept");
        let writer_server = Arc::clone(&server);
        let (done, finished) = std::sync::mpsc::channel();
        let writer = std::thread::spawn(move || {
            let bytes = [120u8; 64 * 1024];
            let deadline = Instant::now() + MCP_WRITE_TIMEOUT;
            let result = (0..1024)
                .try_for_each(|_| write_mcp_chunk(&writer_server, &mut stream, &bytes, deadline));
            let _ = done.send(result.map_err(|error| error.kind()));
        });
        let mut byte = [0];
        assert_eq!(client.peek(&mut byte).expect("response started"), 1);
        assert!(matches!(
            finished.recv_timeout(Duration::from_millis(100)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ));
        let started = Instant::now();
        server.stop();
        let result = finished.recv_timeout(Duration::from_secs(3));
        let _ = client.shutdown(std::net::Shutdown::Both);
        writer.join().expect("writer");
        assert_eq!(
            result.expect("shutdown wakes writer"),
            Err(std::io::ErrorKind::Interrupted)
        );
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn read_deadline_applies_even_when_more_bytes_are_ready() {
        let (_driver, server) = test_server();
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let mut client =
            TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
        let (mut stream, _) = listener.accept().expect("accept");
        client.write_all(b"x").expect("write");
        let mut byte = [0];
        assert_eq!(
            read_mcp_chunk(
                &server,
                &mut stream,
                &mut byte,
                Instant::now() - Duration::from_secs(1)
            )
            .expect_err("expired deadline")
            .kind(),
            std::io::ErrorKind::TimedOut
        );
        assert_eq!(stream.read(&mut byte).expect("unconsumed byte"), 1);
    }

    #[test]
    fn concurrent_start_publishes_one_listener_and_shutdown_retires_it() {
        let (_driver, server) = test_server();
        let barrier = Arc::new(std::sync::Barrier::new(8));
        let mut threads = Vec::new();
        for _ in 0..8 {
            let server = Arc::clone(&server);
            let barrier = Arc::clone(&barrier);
            threads.push(std::thread::spawn(move || {
                barrier.wait();
                server.start().expect("start").port
            }));
        }
        let ports: Vec<u16> = threads
            .into_iter()
            .map(|thread| thread.join().expect("join start"))
            .collect();
        assert!(ports.iter().all(|port| *port == ports[0]));
        server.stop();
        assert!(server.listen_addr().is_none());
        assert!(server.start().is_err());
    }
}
