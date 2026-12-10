//! HTTP surface for `poracode-hostd`, served directly on
//! `std::net::TcpListener` (no HTTP framework dependency).
//!
//! - `GET /healthz` is public and fixed: `200 {"ok":true}`, no disclosure.
//! - `GET /metrics` is loopback-only and reports uptime, the owner
//!   generation, the request count, the embedded DB schema version, the
//!   active WebSocket count, and the verified helper records.
//! - `POST /oauth/token` exchanges pairing credentials / rotates refresh
//!   tokens; `POST /api/auth/websocket-ticket` mints single-use WS tickets.
//! - `GET /api/*` reads (projects, threads, snapshot, history, settings,
//!   conversation search) and `POST /api/profile/*-stats` require a bearer
//!   access token with `session:read` and read the embedded `state.sqlite`.
//! - `GET /ws` upgrades (ticket-authed) to the RFC 6455 endpoint in `ws`.
//! - With `--web-root`, allowlisted static assets and the SPA fallback are
//!   served by `static_web`; everything else is
//!   `404 {"error":{"code":"not_found","message":...}}`.
//!
//! Connections run on a bounded thread per accepted socket (64 concurrent
//! handlers) so one slow or upgraded connection cannot starve the rest.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::auth::{AuthStore, parse_bearer};
use crate::db::EmbeddedDb;
use crate::static_web::{StaticOutcome, StaticWeb, is_reserved, normalized_path};

/// Max concurrent connection handlers (upgrade connections hold a slot).
const MAX_HANDLERS: usize = 64;
/// Max concurrent upgraded WebSocket connections; long-lived upgrades must
/// not be able to exhaust `MAX_HANDLERS` and starve the HTTP API.
pub(crate) const MAX_WS_HANDLERS: u64 = 8;
/// Max request-head bytes read before headers must terminate.
const MAX_HEAD_BYTES: usize = 128 * 1024;
/// Max request body bytes buffered (auth/profile JSON payloads are small).
const MAX_BODY_BYTES: usize = 1024 * 1024;
/// Total wall-clock budget for reading one request head plus body. Per-read
/// socket timeouts alone let a slow-drip peer keep a handler forever.
const REQUEST_READ_DEADLINE: Duration = Duration::from_secs(15);

/// State advertised by `/metrics` and shared by the HTTP handlers.
pub struct ServerState {
    owner_generation: String,
    started: Instant,
    requests_total: AtomicU64,
    helpers: Value,
    db: Option<Arc<EmbeddedDb>>,
    auth: Option<Arc<AuthStore>>,
    web: Option<Arc<StaticWeb>>,
    ws_active: Arc<AtomicU64>,
}

impl ServerState {
    /// Start accounting from `helpers` (already-rendered JSON) and capture
    /// the uptime origin now. No database/auth/web surface until the
    /// `with_*` builders attach one.
    pub fn new(owner_generation: String, helpers: Value) -> Self {
        ServerState {
            owner_generation,
            started: Instant::now(),
            requests_total: AtomicU64::new(0),
            helpers,
            db: None,
            auth: None,
            web: None,
            ws_active: Arc::new(AtomicU64::new(0)),
        }
    }

    /// Attach the embedded host database (`/api/*` reads).
    pub fn with_db(mut self, db: Arc<EmbeddedDb>) -> Self {
        self.db = Some(db);
        self
    }

    /// Attach the remote-access auth store (`/oauth/token`, bearers, tickets).
    pub fn with_auth(mut self, auth: Arc<AuthStore>) -> Self {
        self.auth = Some(auth);
        self
    }

    /// Attach the static web root (`--web-root`).
    pub fn with_web(mut self, web: Arc<StaticWeb>) -> Self {
        self.web = Some(web);
        self
    }

    /// Requests handled since startup, including the in-flight one.
    pub fn requests_total(&self) -> u64 {
        self.requests_total.load(Ordering::SeqCst)
    }

    /// Milliseconds since the state was created.
    pub fn uptime_ms(&self) -> u64 {
        u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    /// Active upgraded WebSocket connections.
    pub fn ws_active(&self) -> u64 {
        self.ws_active.load(Ordering::SeqCst)
    }

    /// Embedded DB schema version, when a database is attached.
    pub fn schema_version(&self) -> Option<i64> {
        self.db.as_ref().map(|db| db.schema_version())
    }
}

struct HandlerSlots {
    active: Mutex<usize>,
    freed: Condvar,
}

impl HandlerSlots {
    fn new() -> Self {
        HandlerSlots {
            active: Mutex::new(0),
            freed: Condvar::new(),
        }
    }

    fn acquire(&self, shutdown: &AtomicBool) -> bool {
        let mut active = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        loop {
            if shutdown.load(Ordering::SeqCst) {
                return false;
            }
            if *active < MAX_HANDLERS {
                *active += 1;
                return true;
            }
            let (guard, _) = self
                .freed
                .wait_timeout(active, Duration::from_millis(50))
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            active = guard;
        }
    }

    fn release(&self) {
        let mut active = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *active = active.saturating_sub(1);
        self.freed.notify_one();
    }
}

/// A bound, non-blocking HTTP listener. [`HttpServer::serve`] polls the
/// shutdown flag between accepts and spawns one bounded handler thread per
/// accepted connection.
pub struct HttpServer {
    listener: TcpListener,
    state: Arc<ServerState>,
    shutdown: Arc<AtomicBool>,
}

impl HttpServer {
    /// Bind `host:port` (port 0 picks a free port; read it back with
    /// [`HttpServer::local_addr`]).
    pub fn bind(host: &str, port: u16, state: ServerState) -> std::io::Result<Self> {
        let listener = TcpListener::bind((host, port))?;
        // Blocking listener: accept() returns immediately when a connection
        // arrives (no 10ms poll sleep); shutdown wakes it via a loopback
        // connect in `serve`'s watcher thread.
        Ok(HttpServer {
            listener,
            state: Arc::new(state),
            shutdown: Arc::new(AtomicBool::new(false)),
        })
    }

    /// The bound address, with the effective port when 0 was requested.
    pub fn local_addr(&self) -> std::io::Result<SocketAddr> {
        self.listener.local_addr()
    }

    /// Active upgraded WebSocket connections (drain check on shutdown).
    pub fn ws_active(&self) -> u64 {
        self.state.ws_active()
    }

    fn shutdown_flag(&self) -> &Arc<AtomicBool> {
        &self.shutdown
    }

    /// Accept and answer connections until `shutdown` is set. Mirrors the
    /// caller's flag into the server-local flag handed to WS handlers so
    /// upgraded connections observe shutdown without an `'static` handle.
    pub fn serve(&self, shutdown: &AtomicBool) {
        let slots = Arc::new(HandlerSlots::new());
        self.shutdown.store(false, Ordering::SeqCst);
        // Scoped watcher: poll the CALLER's shutdown flag (the one the
        // signal handler sets); on shutdown mirror it locally (for WS
        // handlers) and wake the blocking accept() with a loopback connect
        // so serve() returns promptly (semantics unchanged). The scope
        // keeps the caller's flag borrow valid for the watcher's lifetime.
        let wake_addr = self.listener.local_addr().ok();
        let wake_local = Arc::clone(self.shutdown_flag());
        std::thread::scope(|scope| {
            scope.spawn(|| {
                while !shutdown.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(5));
                }
                wake_local.store(true, Ordering::SeqCst);
                if let Some(addr) = wake_addr {
                    let _ = TcpStream::connect(addr);
                }
            });
            self.accept_loop(shutdown, &slots);
        });
    }

    fn accept_loop(&self, shutdown: &AtomicBool, slots: &Arc<HandlerSlots>) {
        loop {
            if shutdown.load(Ordering::SeqCst) {
                self.shutdown.store(true, Ordering::SeqCst);
                return;
            }
            match self.listener.accept() {
                Ok((stream, peer)) => {
                    if shutdown.load(Ordering::SeqCst) {
                        self.shutdown.store(true, Ordering::SeqCst);
                        return;
                    }
                    if !slots.acquire(shutdown) {
                        self.shutdown.store(true, Ordering::SeqCst);
                        return;
                    }
                    let state = Arc::clone(&self.state);
                    let slots = Arc::clone(slots);
                    let shutdown_flag = Arc::clone(self.shutdown_flag());
                    std::thread::spawn(move || {
                        handle_connection(stream, peer, state, &shutdown_flag);
                        slots.release();
                    });
                }
                Err(error) => {
                    if shutdown.load(Ordering::SeqCst) {
                        self.shutdown.store(true, Ordering::SeqCst);
                        return;
                    }
                    eprintln!("poracode-hostd: accept error: {error}");
                    std::thread::sleep(Duration::from_millis(1));
                }
            }
        }
    }
}

/// One parsed HTTP request.
struct Request {
    method: String,
    path: String,
    query: Vec<(String, String)>,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Request {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }

    fn query_param(&self, name: &str) -> Option<&str> {
        self.query
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }

    fn bearer_token(&self) -> Option<String> {
        parse_bearer(self.header("authorization"))
    }

    fn json_body(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }
}

/// What dispatch decided: a plain response, or a WebSocket upgrade whose
/// ticket was already consumed and whose capacity slot is already reserved.
enum Dispatch {
    Respond(Response),
    Upgrade {
        key: String,
        reservation: crate::ws::WsReservation,
    },
}

struct Response {
    status: u16,
    content_type: String,
    body: Vec<u8>,
    content_length: Option<usize>,
}

impl Response {
    fn json(status: u16, value: Value) -> Self {
        Response {
            status,
            content_type: "application/json".to_owned(),
            body: value.to_string().into_bytes(),
            content_length: None,
        }
    }

    fn error(status: u16, code: &str) -> Self {
        Self::error_with_message(status, code, default_error_message(code))
    }

    fn error_with_message(status: u16, code: &str, message: &str) -> Self {
        Self::json(
            status,
            json!({ "error": { "code": code, "message": message } }),
        )
    }

    fn from_auth(error: crate::auth::AuthError) -> Self {
        // Typed auth refusals carry client-safe text; storage failures keep a
        // generic message so host paths never reach the wire.
        if error.code == "internal_error" {
            Self::error(error.status, "internal_error")
        } else {
            Self::error_with_message(error.status, error.code, &error.message)
        }
    }
}

/// Human-readable default for wire error codes without a typed message.
fn default_error_message(code: &str) -> &'static str {
    match code {
        "not_found" => "Not found.",
        "forbidden" => "Forbidden.",
        "metrics_loopback_only" => "Metrics are available only to loopback clients.",
        "invalid_websocket_upgrade" => "Invalid WebSocket upgrade request.",
        "missing_websocket_key" => "Missing Sec-WebSocket-Key header.",
        "ws_capacity" => "Too many active WebSocket connections.",
        "invalid_websocket_ticket" => "Invalid WebSocket ticket.",
        "invalid_access_token" => "Invalid access token.",
        "auth_not_configured" => "Remote access auth is not configured.",
        "internal_error" => "Internal server error.",
        "database_not_configured" => "The host database is not configured.",
        "database_error" => "The host database read failed.",
        "thread_not_found" => "Thread not found.",
        "unsupported_grant_type" => "Unsupported grant type.",
        "invalid_search_query" => "Conversation search requires a non-empty q.",
        "request_head_too_large" => "Request head is too large.",
        "request_body_too_large" => "Request body is too large.",
        "request_timeout" => "The request was not received in time.",
        "malformed_request" => "The HTTP request is malformed.",
        _ => "Request failed.",
    }
}

fn handle_connection(
    mut stream: TcpStream,
    peer: SocketAddr,
    state: Arc<ServerState>,
    shutdown: &AtomicBool,
) {
    state.requests_total.fetch_add(1, Ordering::SeqCst);
    // Accepted sockets can inherit the listener's non-blocking mode
    // (macOS/BSD); handlers block, so clear it before any read.
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let (head, body, leftover) = match read_request_head(&mut stream, REQUEST_READ_DEADLINE) {
        HeadRead::Complete(head, body, leftover) => (head, body, leftover),
        HeadRead::Oversized => {
            let response = Response::error(431, "request_head_too_large");
            write_response(&mut stream, &response, "GET");
            return;
        }
        HeadRead::BodyTooLarge => {
            let response = Response::error(413, "request_body_too_large");
            write_response(&mut stream, &response, "GET");
            return;
        }
        HeadRead::Malformed => {
            let response = Response::error(400, "malformed_request");
            write_response(&mut stream, &response, "GET");
            return;
        }
        HeadRead::TimedOut => {
            let response = Response::error(408, "request_timeout");
            write_response(&mut stream, &response, "GET");
            return;
        }
        // A truncated head/body never becomes a request: close without a
        // response rather than dispatch bytes we did not fully receive.
        HeadRead::Incomplete => return,
    };
    let request = parse_request(&head, body);
    match dispatch(&request, peer, &state) {
        Dispatch::Respond(response) => {
            write_response(&mut stream, &response, &request.method);
        }
        Dispatch::Upgrade { key, reservation } => {
            crate::ws::serve_connection(stream, leftover, &key, reservation, shutdown);
        }
    }
}

fn write_response(stream: &mut TcpStream, response: &Response, method: &str) {
    let reason = reason_for(response.status);
    let content_length = response.content_length.unwrap_or(response.body.len());
    let mut head = format!(
        "HTTP/1.1 {} {reason}\r\nContent-Type: {}\r\n",
        response.status, response.content_type
    );
    // JSON/auth/API bodies are per-request state: never store them. Every
    // response forbids content sniffing (including static assets).
    if response.content_type.starts_with("application/json") {
        head.push_str("Cache-Control: no-store\r\n");
    }
    head.push_str(&format!(
        "X-Content-Type-Options: nosniff\r\nContent-Length: {content_length}\r\nConnection: close\r\n\r\n"
    ));
    if stream.write_all(head.as_bytes()).is_err() {
        return;
    }
    if method != "HEAD" && !response.body.is_empty() {
        let _ = stream.write_all(&response.body);
    }
    let _ = stream.flush();
}

fn reason_for(status: u16) -> &'static str {
    match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        413 => "Payload Too Large",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        _ => "OK",
    }
}

/// Outcome of reading a request head and body.
enum HeadRead {
    Complete(Vec<u8>, Vec<u8>, Vec<u8>),
    /// No `\r\n\r\n` terminator arrived within `MAX_HEAD_BYTES`; the caller
    /// answers 431 and closes without dispatching the truncated head.
    Oversized,
    /// `Content-Length` exceeded `MAX_BODY_BYTES`; answered with 413.
    BodyTooLarge,
    /// The terminated head was not a plausible HTTP/1.x request or carried an
    /// unparseable `Content-Length`; answered with 400.
    Malformed,
    /// The total head+body read budget elapsed; answered with 408.
    TimedOut,
    /// EOF or a transport error before the head/body was complete; the caller
    /// closes without dispatching a partial request.
    Incomplete,
}

/// One non-blocking step of the deadline-bounded request read.
enum ReadStep {
    Data(usize),
    Timeout,
    Error,
}

/// Read once, narrowing the socket timeout to the remaining total budget so a
/// slow-drip peer cannot hold the handler past `deadline`.
fn read_step(stream: &mut TcpStream, buffer: &mut [u8], deadline: Instant) -> ReadStep {
    let now = Instant::now();
    if now >= deadline {
        return ReadStep::Timeout;
    }
    let timeout = (deadline - now).min(Duration::from_secs(5));
    if stream
        .set_read_timeout(Some(timeout.max(Duration::from_millis(1))))
        .is_err()
    {
        return ReadStep::Error;
    }
    match stream.read(buffer) {
        Ok(count) => ReadStep::Data(count),
        Err(error)
            if error.kind() == std::io::ErrorKind::WouldBlock
                || error.kind() == std::io::ErrorKind::TimedOut =>
        {
            ReadStep::Timeout
        }
        Err(_) => ReadStep::Error,
    }
}

/// Read a request head (up to `\r\n\r\n`) plus exactly `Content-Length`
/// body bytes within a total wall-clock `deadline`. Extra bytes past the body
/// (pipelined WS frames) are returned as `leftover` for the upgrade handler.
fn read_request_head(stream: &mut TcpStream, deadline: Duration) -> HeadRead {
    let deadline = Instant::now() + deadline;
    let mut data: Vec<u8> = Vec::new();
    let mut buffer = [0u8; 8192];
    let head_end = loop {
        if let Some(pos) = data.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if data.len() >= MAX_HEAD_BYTES {
            return HeadRead::Oversized;
        }
        match read_step(stream, &mut buffer, deadline) {
            ReadStep::Data(0) => return HeadRead::Incomplete,
            ReadStep::Data(count) => data.extend_from_slice(&buffer[..count]),
            ReadStep::Timeout => return HeadRead::TimedOut,
            ReadStep::Error => return HeadRead::Incomplete,
        }
    };
    if head_end > MAX_HEAD_BYTES {
        return HeadRead::Oversized;
    }
    let head: Vec<u8> = data.drain(..head_end).collect();
    if !plausible_head(&head) {
        return HeadRead::Malformed;
    }
    let Some(content_length) = content_length_of(&head) else {
        return HeadRead::Malformed;
    };
    if content_length > MAX_BODY_BYTES {
        return HeadRead::BodyTooLarge;
    }
    while data.len() < content_length {
        match read_step(stream, &mut buffer, deadline) {
            ReadStep::Data(0) => return HeadRead::Incomplete,
            ReadStep::Data(count) => data.extend_from_slice(&buffer[..count]),
            ReadStep::Timeout => return HeadRead::TimedOut,
            ReadStep::Error => return HeadRead::Incomplete,
        }
    }
    let body_len = content_length.min(data.len());
    let leftover = data.split_off(body_len);
    let body = data;
    HeadRead::Complete(head, body, leftover)
}

/// A request line with exactly method, target, and an `HTTP/1.x` version.
fn plausible_head(head: &[u8]) -> bool {
    let text = String::from_utf8_lossy(head);
    let Some(request_line) = text.lines().next() else {
        return false;
    };
    let mut parts = request_line.split_whitespace();
    let (Some(method), Some(target), Some(version), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    !method.is_empty() && !target.is_empty() && version.starts_with("HTTP/1.")
}

/// Parse `Content-Length` (default 0); `None` when a value is not a number.
fn content_length_of(head: &[u8]) -> Option<usize> {
    let text = String::from_utf8_lossy(head);
    let mut content_length = 0usize;
    for line in text.lines().skip(1) {
        if let Some((name, value)) = line.split_once(':')
            && name.trim().eq_ignore_ascii_case("content-length")
        {
            content_length = value.trim().parse().ok()?;
        }
    }
    Some(content_length)
}

fn parse_request(head: &[u8], body: Vec<u8>) -> Request {
    let text = String::from_utf8_lossy(head);
    let mut lines = text.lines();
    let request_line = lines.next().unwrap_or("").to_owned();
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_owned();
    let target = parts.next().unwrap_or("").to_owned();
    let (raw_path, raw_query) = match target.split_once('?') {
        Some((path, query)) => (path.to_owned(), query.to_owned()),
        None => (target.clone(), String::new()),
    };
    let path = percent_decode(&raw_path, false).unwrap_or(raw_path);
    let mut query: Vec<(String, String)> = Vec::new();
    for pair in raw_query.split('&').filter(|pair| !pair.is_empty()) {
        let (key, value) = match pair.split_once('=') {
            Some((key, value)) => (key, value),
            None => (pair, ""),
        };
        let key = percent_decode(key, true).unwrap_or_else(|| key.to_owned());
        let value = percent_decode(value, true).unwrap_or_else(|| value.to_owned());
        query.push((key, value));
    }
    let mut headers: Vec<(String, String)> = Vec::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if let Some((name, value)) = line.split_once(':') {
            headers.push((name.trim().to_ascii_lowercase(), value.trim().to_owned()));
        }
    }
    Request {
        method,
        path,
        query,
        headers,
        body,
    }
}

/// Percent-decode one path/query component (`%XX` bytes; `+` is a space
/// only in query components). Returns `None` on malformed escapes or
/// non-UTF-8 output.
fn percent_decode(input: &str, plus_as_space: bool) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' => {
                if index + 2 >= bytes.len() {
                    return None;
                }
                let hi = hex_value(bytes[index + 1])?;
                let lo = hex_value(bytes[index + 2])?;
                out.push((hi << 4) | lo);
                index += 3;
            }
            b'+' if plus_as_space => {
                out.push(b' ');
                index += 1;
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn dispatch(request: &Request, peer: SocketAddr, state: &ServerState) -> Dispatch {
    let method = request.method.as_str();
    let path = request.path.as_str();
    // Reserved namespaces match with or without a trailing slash; the SPA
    // fallback must never answer `/ws/`, `/healthz/`, or `/metrics/`.
    let route_path = normalized_path(path);

    if method == "GET" && route_path == "/healthz" {
        return Dispatch::Respond(Response::json(200, json!({ "ok": true })));
    }
    if method == "GET" && route_path == "/metrics" {
        if !peer.ip().is_loopback() {
            return Dispatch::Respond(Response::error(403, "metrics_loopback_only"));
        }
        let schema_version = state.schema_version();
        let ws_active = state.ws_active();
        let body = json!({
            "ok": true,
            "uptimeMs": state.uptime_ms(),
            "ownerGeneration": state.owner_generation,
            "requestsTotal": state.requests_total(),
            "helpers": state.helpers.clone(),
            "schemaVersion": schema_version,
            "dbSchemaVersion": schema_version,
            "activeWebSocketConnections": ws_active,
            "websocketConnections": ws_active,
            "wsConnections": ws_active,
        });
        return Dispatch::Respond(Response::json(200, body));
    }
    if method == "GET" && route_path == "/ws" {
        return ws_dispatch(request, state);
    }
    if method == "POST" && route_path == "/oauth/token" {
        return Dispatch::Respond(oauth_token(request, state));
    }
    if route_path == "/api/auth/websocket-ticket" && method == "POST" {
        return Dispatch::Respond(websocket_ticket(request, state));
    }
    if route_path == "/api" || route_path.starts_with("/api/") {
        return Dispatch::Respond(api_dispatch(request, state));
    }
    if (method == "GET" || method == "HEAD")
        && let Some(web) = &state.web
        && !is_reserved(route_path)
    {
        return Dispatch::Respond(static_response(web, method, path));
    }
    Dispatch::Respond(Response::error(404, "not_found"))
}

fn ws_dispatch(request: &Request, state: &ServerState) -> Dispatch {
    let Some(auth) = &state.auth else {
        return Dispatch::Respond(Response::error(404, "not_found"));
    };
    // Validate the upgrade request shape BEFORE consuming the single-use
    // ticket, so a malformed request cannot burn a valid ticket.
    if request.method != "GET" {
        return Dispatch::Respond(Response::error(400, "invalid_websocket_upgrade"));
    }
    let upgrade_ok = request
        .headers
        .iter()
        .filter(|(name, _)| name == "upgrade")
        .any(|(_, value)| value.trim().eq_ignore_ascii_case("websocket"));
    if !upgrade_ok {
        return Dispatch::Respond(Response::error(400, "invalid_websocket_upgrade"));
    }
    // `Connection` may appear more than once (e.g. `close` plus `Upgrade`);
    // any value carrying the `upgrade` token satisfies the handshake.
    let connection_ok = request
        .headers
        .iter()
        .filter(|(name, _)| name == "connection")
        .flat_map(|(_, value)| value.split(','))
        .any(|token| token.trim().eq_ignore_ascii_case("upgrade"));
    if !connection_ok {
        return Dispatch::Respond(Response::error(400, "invalid_websocket_upgrade"));
    }
    let version = request.header("sec-websocket-version").unwrap_or("");
    if version.trim() != "13" {
        return Dispatch::Respond(Response::error(400, "invalid_websocket_upgrade"));
    }
    let Some(key) = request
        .header("sec-websocket-key")
        .filter(|k| !k.trim().is_empty())
    else {
        return Dispatch::Respond(Response::error(400, "missing_websocket_key"));
    };
    // Reserve the capacity slot BEFORE consuming the single-use ticket, so
    // concurrent upgrades cannot all pass a stale count; the guard releases
    // on every exit path (including a failed ticket check or handshake write).
    let Some(reservation) =
        crate::ws::WsReservation::try_acquire(&state.ws_active, MAX_WS_HANDLERS)
    else {
        return Dispatch::Respond(Response::error(503, "ws_capacity"));
    };
    let Some(ticket) = request.query_param("ticket") else {
        return Dispatch::Respond(Response::error(401, "invalid_websocket_ticket"));
    };
    if let Err(error) = auth.consume_ws_ticket(ticket) {
        return Dispatch::Respond(Response::from_auth(error));
    }
    Dispatch::Upgrade {
        key: key.to_owned(),
        reservation,
    }
}

fn oauth_token(request: &Request, state: &ServerState) -> Response {
    let Some(auth) = &state.auth else {
        return Response::error(404, "not_found");
    };
    let body = request.json_body();
    let text = |key: &str| body.get(key).and_then(Value::as_str).map(str::to_owned);
    match body.get("grantType").and_then(Value::as_str) {
        Some("pairing-token") => {
            let credential = text("credential")
                .or_else(|| text("pairingToken"))
                .or_else(|| text("token"))
                .unwrap_or_default();
            let scopes: Option<Vec<String>> =
                body.get("scopes").and_then(Value::as_array).map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                });
            // Pairing-exchange client metadata rides on the session; any
            // schema-valid fields (including ones this host does not model)
            // are preserved verbatim in the auth file.
            let client = body
                .get("client")
                .filter(|metadata| metadata.is_object())
                .cloned();
            match auth.exchange_pairing(&credential, scopes.as_deref(), client) {
                Ok(result) => Response::json(200, result),
                Err(error) => Response::from_auth(error),
            }
        }
        Some("refresh_token") => {
            let refresh = text("refreshToken")
                .or_else(|| text("refresh_token"))
                .unwrap_or_default();
            match auth.refresh(&refresh) {
                Ok(result) => Response::json(200, result),
                Err(error) => Response::from_auth(error),
            }
        }
        _ => Response::error(400, "unsupported_grant_type"),
    }
}

fn websocket_ticket(request: &Request, state: &ServerState) -> Response {
    let Some(auth) = &state.auth else {
        return Response::error(404, "not_found");
    };
    let Some(token) = request.bearer_token() else {
        return Response::error(401, "invalid_access_token");
    };
    match auth.issue_ws_ticket(&token) {
        Ok((ticket, expires_at)) => {
            Response::json(200, json!({ "ticket": ticket, "expiresAt": expires_at }))
        }
        Err(error) => Response::from_auth(error),
    }
}

/// Bearer gate for `/api/*`: `session:read` on every read route here.
fn require_read_auth(request: &Request, state: &ServerState) -> Result<(), Response> {
    let Some(auth) = &state.auth else {
        return Err(Response::error(503, "auth_not_configured"));
    };
    let Some(token) = request.bearer_token() else {
        return Err(Response::error(401, "invalid_access_token"));
    };
    auth.authenticate(&token, &["session:read"])
        .map(|_| ())
        .map_err(Response::from_auth)
}

fn api_dispatch(request: &Request, state: &ServerState) -> Response {
    if let Err(response) = require_read_auth(request, state) {
        return response;
    }
    let Some(db) = &state.db else {
        return Response::error(500, "database_not_configured");
    };
    let method = request.method.as_str();
    let path = request.path.as_str();
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    let result: Result<Value, String> = match (method, segments.as_slice()) {
        ("GET", ["api", "projects"]) => db.projects().map(|rows| json!({ "projects": rows })),
        ("GET", ["api", "threads"]) => db
            .threads(request.query_param("projectId").filter(|p| !p.is_empty()))
            .map(|rows| json!({ "threads": rows })),
        ("GET", ["api", "snapshot"]) => db.snapshot(),
        ("GET", ["api", "settings"]) => db.settings(),
        ("GET", ["api", "search", "conversations"]) => {
            let query = request.query_param("q").unwrap_or("").trim();
            if query.is_empty() {
                return Response::error(400, "invalid_search_query");
            }
            db.search_conversations(query)
        }
        ("GET", ["api", "threads", thread_id, "history"]) => match db.thread_history(thread_id) {
            Ok(Some(value)) => Ok(value),
            Ok(None) => return Response::error(404, "thread_not_found"),
            Err(error) => Err(error),
        },
        ("GET", ["api", "threads", thread_id, "items"]) => match db.thread_items(thread_id) {
            Ok(Some(value)) => Ok(value),
            Ok(None) => return Response::error(404, "thread_not_found"),
            Err(error) => Err(error),
        },
        ("GET", ["api", "threads", thread_id, "turns"]) => match db.thread_turns(thread_id) {
            Ok(Some(value)) => Ok(value),
            Ok(None) => return Response::error(404, "thread_not_found"),
            Err(error) => Err(error),
        },
        ("POST", ["api", "profile", "core-stats"]) => db.core_stats(),
        ("POST", ["api", "profile", "token-stats"]) => db.token_stats(),
        _ => return Response::error(404, "not_found"),
    };
    match result {
        Ok(value) => Response::json(200, value),
        Err(_) => Response::error(500, "database_error"),
    }
}

fn static_response(web: &StaticWeb, method: &str, path: &str) -> Response {
    match web.serve(method, path) {
        StaticOutcome::Found {
            content_type,
            body,
            content_length,
        } => Response {
            status: 200,
            content_type,
            body,
            content_length: Some(content_length),
        },
        StaticOutcome::Forbidden => Response::error(403, "forbidden"),
        StaticOutcome::NotFound => Response::error(404, "not_found"),
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic, clippy::assertions_on_constants)]
mod tests {
    use super::*;

    fn state() -> ServerState {
        ServerState::new("owner-gen".to_owned(), json!({}))
    }

    fn state_with_auth() -> (ServerState, Arc<AuthStore>, String) {
        let dir = tempfile::tempdir().expect("tempdir");
        let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
        let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
        let grant = auth
            .exchange_pairing(&pairing, None, None)
            .expect("exchange");
        let access = grant["accessToken"].as_str().expect("access").to_owned();
        let state =
            ServerState::new("owner-gen".to_owned(), json!({})).with_auth(Arc::clone(&auth));
        // Leak the tempdir so the auth file stays valid for the test.
        std::mem::forget(dir);
        (state, auth, access)
    }

    fn ws_request(ticket: &str, omit: &[&str]) -> Request {
        let headers = [
            ("upgrade", "websocket"),
            ("connection", "Upgrade"),
            ("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ=="),
            ("sec-websocket-version", "13"),
        ];
        let head_lines: Vec<String> = headers
            .iter()
            .filter(|(name, _)| !omit.contains(name))
            .map(|(name, value)| format!("{}: {value}", name.to_ascii_lowercase()))
            .collect::<Vec<_>>()
            .into_iter()
            .map(|line| {
                // Canonical capitalization for the handshake headers.
                line.replace("upgrade:", "Upgrade:")
                    .replace("connection:", "Connection:")
                    .replace("sec-websocket-key:", "Sec-WebSocket-Key:")
                    .replace("sec-websocket-version:", "Sec-WebSocket-Version:")
            })
            .collect();
        let head = format!(
            "GET /ws?ticket={ticket} HTTP/1.1\r\nHost: localhost\r\n{}\r\n\r\n",
            head_lines.join("\r\n")
        );
        parse_request(head.as_bytes(), Vec::new())
    }

    fn dispatch_ws(state: &ServerState, request: &Request) -> Dispatch {
        ws_dispatch(request, state)
    }

    fn dispatch_line(line: &str, peer: SocketAddr) -> Response {
        let head = format!("{line}\r\nHost: localhost\r\n\r\n");
        let request = parse_request(head.as_bytes(), Vec::new());
        match dispatch(&request, peer, &state()) {
            Dispatch::Respond(response) => response,
            Dispatch::Upgrade { .. } => Response::error(500, "unexpected_upgrade"),
        }
    }

    fn body_text(response: &Response) -> String {
        String::from_utf8_lossy(&response.body).into_owned()
    }

    fn error_code(response: &Response) -> String {
        let body: Value = serde_json::from_slice(&response.body).expect("error JSON");
        assert!(body["error"].is_object(), "{body}");
        body["error"]["code"]
            .as_str()
            .expect("error code")
            .to_owned()
    }

    #[test]
    fn metrics_is_loopback_only() {
        let remote = SocketAddr::from(([192, 0, 2, 1], 4242));
        let response = dispatch_line("GET /metrics HTTP/1.1", remote);
        assert_eq!(response.status, 403);
        assert_eq!(error_code(&response), "metrics_loopback_only");
        let body: Value = serde_json::from_slice(&response.body).expect("error JSON");
        assert!(
            body["error"]["message"]
                .as_str()
                .is_some_and(|message| !message.is_empty()),
            "{body}"
        );
    }

    #[test]
    fn metrics_serves_loopback_peers() {
        let loopback = SocketAddr::from(([127, 0, 0, 1], 4242));
        let response = dispatch_line("GET /metrics HTTP/1.1", loopback);
        assert_eq!(response.status, 200);
        let body = body_text(&response);
        assert!(body.contains("\"ok\":true"), "{body}");
        assert!(body.contains("\"ownerGeneration\":\"owner-gen\""), "{body}");
        assert!(body.contains("\"uptimeMs\":"), "{body}");
        assert!(body.contains("\"requestsTotal\":"), "{body}");
        assert!(body.contains("\"schemaVersion\":"), "{body}");
        assert!(body.contains("\"websocketConnections\":"), "{body}");
    }

    #[test]
    fn healthz_is_public_and_unknown_routes_are_404() {
        let remote = SocketAddr::from(([192, 0, 2, 1], 4242));
        let response = dispatch_line("GET /healthz HTTP/1.1", remote);
        assert_eq!(response.status, 200);
        assert_eq!(body_text(&response), json!({ "ok": true }).to_string());

        let response = dispatch_line("GET /nope HTTP/1.1", remote);
        assert_eq!(response.status, 404);
        assert_eq!(error_code(&response), "not_found");
        assert_eq!(
            body_text(&response),
            json!({ "error": { "code": "not_found", "message": "Not found." } }).to_string()
        );
    }

    #[test]
    fn unauthenticated_api_is_401() {
        // No auth store attached: the API surface refuses closed.
        let loopback = SocketAddr::from(([127, 0, 0, 1], 4242));
        let response = dispatch_line("GET /api/projects HTTP/1.1", loopback);
        assert_eq!(response.status, 503);
    }

    #[test]
    fn percent_decoding_handles_traversal_segments() {
        assert_eq!(
            percent_decode("/%2e%2e/secret", false),
            Some("/../secret".to_owned())
        );
        assert_eq!(percent_decode("/a+b", true), Some("/a b".to_owned()));
        assert_eq!(percent_decode("/a+b", false), Some("/a+b".to_owned()));
        assert_eq!(percent_decode("/%zz", false), None);
    }

    #[test]
    fn ws_validation_precedes_ticket_consumption() {
        let (state, auth, access) = state_with_auth();
        let (ticket, _) = auth.issue_ws_ticket(&access).expect("ticket");

        // Missing Sec-WebSocket-Key: 400, and the ticket must survive.
        let malformed = ws_request(&ticket, &["sec-websocket-key"]);
        match dispatch_ws(&state, &malformed) {
            Dispatch::Respond(response) => {
                assert_eq!(response.status, 400);
                assert_eq!(error_code(&response), "missing_websocket_key");
            }
            Dispatch::Upgrade { .. } => assert!(false, "malformed upgrade must not upgrade"),
        }
        // The same ticket still works with a well-formed request.
        let well_formed = ws_request(&ticket, &[]);
        match dispatch_ws(&state, &well_formed) {
            Dispatch::Upgrade { key, .. } => assert_eq!(key, "dGhlIHNhbXBsZSBub25jZQ=="),
            Dispatch::Respond(response) => {
                assert!(
                    false,
                    "expected upgrade, got {} {}",
                    response.status,
                    body_text(&response)
                );
            }
        }
        // And it is now consumed (single-use).
        let replay = ws_request(&ticket, &[]);
        match dispatch_ws(&state, &replay) {
            Dispatch::Respond(response) => assert_eq!(response.status, 401),
            Dispatch::Upgrade { .. } => assert!(false, "replayed ticket must not upgrade"),
        }
    }

    #[test]
    fn ws_missing_upgrade_headers_are_400() {
        let (state, _, access) = state_with_auth();
        let ticket = {
            let auth = state.auth.clone().expect("auth attached");
            auth.issue_ws_ticket(&access).expect("ticket").0
        };
        for omit in [
            &["upgrade"][..],
            &["connection"][..],
            &["sec-websocket-version"][..],
        ] {
            let request = ws_request(&ticket, omit);
            match dispatch_ws(&state, &request) {
                Dispatch::Respond(response) => assert_eq!(response.status, 400, "{omit:?}"),
                Dispatch::Upgrade { .. } => {
                    assert!(false, "missing {omit:?} header must not upgrade")
                }
            }
        }
    }

    #[test]
    fn ws_at_capacity_refuses_503_without_consuming_ticket() {
        let (state, auth, access) = state_with_auth();
        let (ticket, _) = auth.issue_ws_ticket(&access).expect("ticket");
        state.ws_active.store(MAX_WS_HANDLERS, Ordering::SeqCst);
        let full = ws_request(&ticket, &[]);
        match dispatch_ws(&state, &full) {
            Dispatch::Respond(response) => {
                assert_eq!(response.status, 503);
                assert_eq!(error_code(&response), "ws_capacity");
            }
            Dispatch::Upgrade { .. } => assert!(false, "at-capacity upgrade must be refused"),
        }
        // Ticket survived: dropping back under the cap lets it upgrade.
        state.ws_active.store(0, Ordering::SeqCst);
        match dispatch_ws(&state, &full) {
            Dispatch::Upgrade { .. } => {}
            Dispatch::Respond(response) => {
                assert!(
                    false,
                    "expected upgrade under cap, got {} {}",
                    response.status,
                    body_text(&response)
                );
            }
        }
    }

    #[test]
    fn ws_capacity_is_reserved_atomically_and_released_on_drop() {
        let (state, auth, access) = state_with_auth();
        let mut upgrades = Vec::new();
        for _ in 0..MAX_WS_HANDLERS {
            let (ticket, _) = auth.issue_ws_ticket(&access).expect("ticket");
            let request = ws_request(&ticket, &[]);
            match dispatch_ws(&state, &request) {
                Dispatch::Upgrade { reservation, .. } => upgrades.push(reservation),
                Dispatch::Respond(response) => {
                    assert!(
                        false,
                        "expected upgrade, got {} {}",
                        response.status,
                        body_text(&response)
                    );
                }
            }
        }
        assert_eq!(state.ws_active(), MAX_WS_HANDLERS);
        let (ticket, _) = auth.issue_ws_ticket(&access).expect("ticket");
        let extra = ws_request(&ticket, &[]);
        match dispatch_ws(&state, &extra) {
            Dispatch::Respond(response) => {
                assert_eq!(response.status, 503);
                assert_eq!(error_code(&response), "ws_capacity");
            }
            Dispatch::Upgrade { .. } => assert!(false, "over-cap upgrade must be refused"),
        }
        // The refused attempt did not consume its ticket: releasing one slot
        // lets the same request upgrade.
        drop(upgrades.pop());
        assert_eq!(state.ws_active(), MAX_WS_HANDLERS - 1);
        match dispatch_ws(&state, &extra) {
            Dispatch::Upgrade { .. } => {}
            Dispatch::Respond(response) => {
                assert!(
                    false,
                    "expected upgrade after release, got {} {}",
                    response.status,
                    body_text(&response)
                );
            }
        }
    }

    /// Read one request from a loopback peer that writes `data` and (optionally)
    /// half-closes so EOF is observable.
    fn read_from_peer(data: &[u8], deadline: Duration, shutdown_write: bool) -> HeadRead {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let mut client = std::net::TcpStream::connect(addr).expect("connect");
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            read_request_head(&mut stream, deadline)
        });
        client.write_all(data).expect("write request");
        if shutdown_write {
            client
                .shutdown(std::net::Shutdown::Write)
                .expect("shutdown write");
        }
        let result = server.join().expect("reader thread");
        drop(client);
        result
    }

    #[test]
    fn oversized_head_is_oversized_not_dispatched() {
        let oversized = "x".repeat(MAX_HEAD_BYTES + 16);
        match read_from_peer(oversized.as_bytes(), Duration::from_secs(5), false) {
            HeadRead::Oversized => {}
            _ => assert!(false, "oversized head must not be dispatched"),
        }
    }

    #[test]
    fn truncated_head_or_body_is_incomplete() {
        let partial_head = b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n";
        assert!(
            matches!(
                read_from_peer(partial_head, Duration::from_secs(2), true),
                HeadRead::Incomplete
            ),
            "partial head must not dispatch"
        );
        let truncated_body = b"POST /oauth/token HTTP/1.1\r\nContent-Length: 32\r\n\r\nshort";
        assert!(
            matches!(
                read_from_peer(truncated_body, Duration::from_secs(2), true),
                HeadRead::Incomplete
            ),
            "truncated body must not dispatch"
        );
    }

    #[test]
    fn malformed_head_is_rejected() {
        assert!(matches!(
            read_from_peer(b"garbage\r\n\r\n", Duration::from_secs(2), true),
            HeadRead::Malformed
        ));
        let bad_length = b"POST /oauth/token HTTP/1.1\r\nContent-Length: nope\r\n\r\n";
        assert!(matches!(
            read_from_peer(bad_length, Duration::from_secs(2), true),
            HeadRead::Malformed
        ));
    }

    #[test]
    fn oversized_body_is_rejected_before_reading_it() {
        let head = format!(
            "POST /oauth/token HTTP/1.1\r\nContent-Length: {}\r\n\r\n",
            MAX_BODY_BYTES + 1
        );
        assert!(matches!(
            read_from_peer(head.as_bytes(), Duration::from_secs(2), false),
            HeadRead::BodyTooLarge
        ));
    }

    #[test]
    fn slow_drip_head_hits_the_total_deadline() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let mut client = std::net::TcpStream::connect(addr).expect("connect");
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            read_request_head(&mut stream, Duration::from_millis(150))
        });
        let request = b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n";
        let writer = std::thread::spawn(move || {
            for byte in request {
                if client.write_all(&[*byte]).is_err() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        });
        match server.join().expect("reader thread") {
            HeadRead::TimedOut => {}
            _ => assert!(false, "slow-drip head must time out"),
        }
        let _ = writer.join();
    }
}
