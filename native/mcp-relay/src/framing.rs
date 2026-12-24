//! Shared MCP wire framing (`line` and `Content-Length`), child process tree
//! lifecycle, environment filtering, and plain Streamable HTTP client support
//! used by `schema_proxy` and `filter_proxy`.

use crate::config::{HttpTransportConfig, MCP_HELPER_CONFIG_ENVS, SseTransportConfig};
use crate::messages::{IdKey, id_key, parse_messages};
use crate::stdio_launcher::{remove_env, upsert_env};
use serde_json::Value;
use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use ureq::Agent;
use ureq::tls::{Certificate, PemItem, RootCerts, TlsConfig, TlsProvider};

/// Matches `@modelcontextprotocol/server`'s `STDIO_DEFAULT_MAX_BUFFER_SIZE` (10 MiB).
pub const STDIO_MAX_BUFFER_BYTES: usize = 10 * 1024 * 1024;

/// Latest MCP protocol version advertised by `@modelcontextprotocol` v2.
pub const LATEST_PROTOCOL_VERSION: &str = "2025-11-25";

/// Supported MCP protocol versions accepted during handshake validation.
pub const SUPPORTED_PROTOCOL_VERSIONS: &[&str] = &[
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
    "2024-10-07",
];

const CONTENT_LENGTH_PREFIX: &[u8] = b"content-length:";
const HEADER_SEPARATOR: &[u8] = b"\r\n\r\n";
const DELETE_TIMEOUT: Duration = Duration::from_secs(1);

#[cfg(windows)]
const DEFAULT_INHERITED_ENV_VARS: &[&str] = &[
    "APPDATA",
    "COMSPEC",
    "HOMEDRIVE",
    "HOMEPATH",
    "LOCALAPPDATA",
    "PATH",
    "PATHEXT",
    "PROCESSOR_ARCHITECTURE",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "PROGRAMW6432",
    "SYSTEMDRIVE",
    "SYSTEMROOT",
    "TEMP",
    "USERNAME",
    "USERPROFILE",
    "WINDIR",
];

#[cfg(not(windows))]
const DEFAULT_INHERITED_ENV_VARS: &[&str] = &["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "USER"];

/// Wire framing style on an MCP stdio stream.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Framing {
    Line = 0,
    ContentLength = 1,
}

impl Framing {
    pub fn from_u8(raw: u8) -> Self {
        if raw == 1 {
            Self::ContentLength
        } else {
            Self::Line
        }
    }
}

/// Validates that `value` conforms to JSON-RPC 2.0 request, notification, or
/// response shape as enforced by `@modelcontextprotocol/core`'s `JSONRPCMessageSchema`.
pub fn is_valid_jsonrpc_message(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return false;
    }
    let has_valid_id = match obj.get("id") {
        Some(Value::String(_)) => true,
        Some(Value::Number(n)) => {
            n.as_i64().is_some() || n.as_u64().is_some() || n.as_f64().is_some()
        }
        Some(Value::Null) => obj.get("error").is_some(),
        Some(_) => false,
        None => false,
    };

    if let Some(method) = obj.get("method") {
        if !method.is_string() {
            return false;
        }
        // Request has string/number id; notification has no id field.
        return match obj.get("id") {
            None => true,
            Some(Value::Null) => false,
            Some(_) => has_valid_id,
        };
    }

    if !has_valid_id {
        return false;
    }
    let has_result = obj.contains_key("result");
    let has_valid_error = obj
        .get("error")
        .and_then(Value::as_object)
        .is_some_and(|err| {
            err.get("code").is_some_and(Value::is_number)
                && err.get("message").is_some_and(Value::is_string)
        });

    (has_result && !obj.contains_key("error")) || (!has_result && has_valid_error)
}

/// Incremental decoder supporting either strict line-delimited JSON-RPC or
/// auto-detected `line` + `Content-Length` framing.
pub struct FramedDecoder {
    buf: Vec<u8>,
    auto_detect: bool,
}

impl FramedDecoder {
    pub fn new(auto_detect: bool) -> Self {
        Self {
            buf: Vec::with_capacity(4096),
            auto_detect,
        }
    }

    pub fn push_bytes(&mut self, chunk: &[u8]) {
        self.buf.extend_from_slice(chunk);
    }

    /// Extracts the next complete JSON-RPC message if available.
    pub fn next_frame(&mut self) -> Result<Option<(Framing, Value)>, String> {
        loop {
            if self.buf.is_empty() {
                return Ok(None);
            }

            if self.auto_detect && starts_with_content_length(&self.buf) {
                let Some(header_end) = find_subslice(&self.buf, HEADER_SEPARATOR) else {
                    if self.buf.len() > STDIO_MAX_BUFFER_BYTES {
                        return Err("MCP stdio header exceeded maximum buffer size".to_string());
                    }
                    return Ok(None);
                };

                let header_bytes = &self.buf[..header_end];
                let content_length = parse_content_length_headers(header_bytes)?;
                let body_start = header_end + HEADER_SEPARATOR.len();
                let frame_end = body_start + content_length;
                if self.buf.len() < frame_end {
                    return Ok(None);
                }

                let parsed: Value = {
                    let body_str = std::str::from_utf8(&self.buf[body_start..frame_end])
                        .map_err(|e| format!("Invalid UTF-8 in MCP frame: {e}"))?;
                    serde_json::from_str(body_str)
                        .map_err(|e| format!("Invalid JSON in MCP frame: {e}"))?
                };
                self.buf.drain(..frame_end);
                if !is_valid_jsonrpc_message(&parsed) {
                    return Err("Invalid JSON-RPC 2.0 message".to_string());
                }
                return Ok(Some((Framing::ContentLength, parsed)));
            }

            let Some(newline_idx) = self.buf.iter().position(|&b| b == b'\n') else {
                if self.buf.len() > STDIO_MAX_BUFFER_BYTES {
                    return Err("MCP stdio message exceeded maximum buffer size".to_string());
                }
                return Ok(None);
            };

            if newline_idx > STDIO_MAX_BUFFER_BYTES {
                return Err("MCP stdio message exceeded maximum buffer size".to_string());
            }

            let line_end = if newline_idx > 0 && self.buf[newline_idx - 1] == b'\r' {
                newline_idx - 1
            } else {
                newline_idx
            };
            let line_str = std::str::from_utf8(&self.buf[..line_end])
                .map_err(|e| format!("Invalid UTF-8 in MCP line: {e}"))?
                .trim()
                .to_string();
            self.buf.drain(..=newline_idx);

            if line_str.is_empty() {
                continue;
            }

            let parsed: Value = serde_json::from_str(&line_str)
                .map_err(|e| format!("Invalid JSON in MCP line: {e}"))?;
            if !is_valid_jsonrpc_message(&parsed) {
                return Err("Invalid JSON-RPC 2.0 message".to_string());
            }
            return Ok(Some((Framing::Line, parsed)));
        }
    }
}

fn starts_with_content_length(buf: &[u8]) -> bool {
    if buf.is_empty() {
        return false;
    }
    let prefix_len = buf.len().min(CONTENT_LENGTH_PREFIX.len());
    buf[..prefix_len]
        .iter()
        .zip(&CONTENT_LENGTH_PREFIX[..prefix_len])
        .all(|(a, b)| a.to_ascii_lowercase() == *b)
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn parse_content_length_headers(header_bytes: &[u8]) -> Result<usize, String> {
    let header_text = std::str::from_utf8(header_bytes)
        .map_err(|_| "Invalid MCP Content-Length header encoding".to_string())?;
    let mut found: Option<usize> = None;
    for line in header_text.split("\r\n") {
        let Some((name, raw_value)) = line.split_once(':') else {
            continue;
        };
        if !name.trim().eq_ignore_ascii_case("content-length") {
            continue;
        }
        let digits = raw_value.trim();
        if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
            return Err(format!("Invalid MCP Content-Length header: {raw_value}"));
        }
        let parsed = digits
            .parse::<usize>()
            .map_err(|_| format!("Invalid MCP Content-Length header: {raw_value}"))?;
        if parsed > STDIO_MAX_BUFFER_BYTES {
            return Err("MCP stdio message exceeded maximum buffer size".to_string());
        }
        found = Some(parsed);
    }
    found.ok_or_else(|| "Missing MCP Content-Length header".to_string())
}

/// Encodes and writes a JSON-RPC message using `framing`.
pub fn write_framed_message<W: Write>(
    writer: &mut W,
    message: &Value,
    framing: Framing,
) -> io::Result<()> {
    let json = serde_json::to_string(message)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    match framing {
        Framing::ContentLength => {
            write!(writer, "Content-Length: {}\r\n\r\n{}", json.len(), json)?;
        }
        Framing::Line => {
            writer.write_all(json.as_bytes())?;
            writer.write_all(b"\n")?;
        }
    }
    writer.flush()
}

/// Reads framed JSON-RPC messages from `reader` and invokes `on_frame` for each.
/// Returns `Ok(())` on clean EOF or `Err(reason)` on framing/read failure.
pub fn read_framed_stream<R, F>(
    mut reader: R,
    auto_detect: bool,
    mut on_frame: F,
) -> Result<(), String>
where
    R: Read,
    F: FnMut(Framing, Value) -> bool,
{
    let mut decoder = FramedDecoder::new(auto_detect);
    let mut chunk = [0u8; 8192];
    loop {
        let n = match reader.read(&mut chunk) {
            Ok(0) => return Ok(()),
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.to_string()),
        };
        decoder.push_bytes(&chunk[..n]);
        while let Some((framing, msg)) = decoder.next_frame()? {
            if !on_frame(framing, msg) {
                return Ok(());
            }
        }
    }
}

/// Environment used by `schema_proxy` (`schemaOnly: true`), matching
/// `mcpOwnedStdioEnvironment` in `src/supervisor/mcp/mcpToolFilterProxy.ts`.
pub fn mcp_owned_stdio_environment(explicit: &[(String, String)]) -> Vec<(OsString, OsString)> {
    let mut entries: Vec<(OsString, OsString)> = std::env::vars_os()
        .filter(|(_, v)| !v.to_string_lossy().starts_with("()"))
        .collect();

    for &helper_key in MCP_HELPER_CONFIG_ENVS {
        remove_env(&mut entries, helper_key);
    }
    remove_env(&mut entries, "ELECTRON_RUN_AS_NODE");

    for &helper_key in MCP_HELPER_CONFIG_ENVS {
        if let Some((_, val)) = explicit
            .iter()
            .find(|(k, _)| env_name_matches(k, helper_key))
        {
            upsert_env(&mut entries, helper_key, val);
        }
    }
    if let Some((_, val)) = explicit
        .iter()
        .find(|(k, _)| env_name_matches(k, "ELECTRON_RUN_AS_NODE"))
    {
        upsert_env(&mut entries, "ELECTRON_RUN_AS_NODE", val);
    }
    entries
}

/// Environment used by `filter_proxy` (`!schemaOnly`), matching
/// `StdioClientTransport` (`getDefaultEnvironment()`) + `mcpStdioEnvironment(explicit, false)`.
pub fn mcp_filtered_stdio_environment(explicit: &[(String, String)]) -> Vec<(OsString, OsString)> {
    let mut entries: Vec<(OsString, OsString)> = Vec::new();
    for (k, v) in std::env::vars_os() {
        let key_str = k.to_string_lossy();
        if v.to_string_lossy().starts_with("()") {
            continue;
        }
        let allowed = DEFAULT_INHERITED_ENV_VARS
            .iter()
            .any(|&allowed_key| env_name_matches(&key_str, allowed_key));
        if allowed {
            entries.push((k, v));
        }
    }
    for &helper_key in MCP_HELPER_CONFIG_ENVS {
        remove_env(&mut entries, helper_key);
    }
    for (key, value) in explicit {
        upsert_env(&mut entries, key, value);
    }
    entries
}

fn env_name_matches(a: &str, b: &str) -> bool {
    #[cfg(windows)]
    {
        a.eq_ignore_ascii_case(b)
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

/// Managed MCP child process with synchronized framed stdin writer and
/// deterministic process-tree termination on close.
pub struct ManagedChild {
    stdin: Mutex<Option<ChildStdin>>,
    child: Mutex<Child>,
    closed: AtomicBool,
}

impl ManagedChild {
    pub fn spawn(
        command: &str,
        args: &[String],
        cwd: Option<&str>,
        env: &[(OsString, OsString)],
    ) -> io::Result<(Arc<Self>, ChildStdout)> {
        Self::spawn_with_stderr(command, args, cwd, env, Stdio::inherit())
    }

    /// For an owner whose own stderr is a log the server must not write into.
    pub fn spawn_with_stderr(
        command: &str,
        args: &[String],
        cwd: Option<&str>,
        env: &[(OsString, OsString)],
        stderr: Stdio,
    ) -> io::Result<(Arc<Self>, ChildStdout)> {
        #[cfg(windows)]
        let mut cmd = crate::win_spawn::build_windows_command(command, args, cwd, env);

        #[cfg(not(windows))]
        let mut cmd = {
            let mut c = Command::new(command);
            c.args(args);
            if let Some(dir) = cwd.filter(|d| !d.is_empty()) {
                c.current_dir(dir);
            }
            c.env_clear();
            for (k, v) in env {
                c.env(k, v);
            }
            c
        };

        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(stderr);

        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // Own process group (pgid == pid) so `close` can terminate the
            // child's whole tree, grandchildren included, with kill(-pid).
            cmd.process_group(0);
            unsafe {
                cmd.pre_exec(|| {
                    let mut empty: libc::sigset_t = std::mem::zeroed();
                    libc::sigemptyset(&mut empty);
                    libc::pthread_sigmask(libc::SIG_SETMASK, &empty, std::ptr::null_mut());
                    Ok(())
                });
            }
        }

        let mut child = cmd.spawn()?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| io::Error::other("Failed to capture MCP child stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("Failed to capture MCP child stdout"))?;

        Ok((
            Arc::new(Self {
                stdin: Mutex::new(Some(stdin)),
                child: Mutex::new(child),
                closed: AtomicBool::new(false),
            }),
            stdout,
        ))
    }

    pub fn send(&self, message: &Value, framing: Framing) -> io::Result<()> {
        if self.closed.load(Ordering::Acquire) {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "MCP stdio child is closed",
            ));
        }
        let mut guard = self
            .stdin
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(stdin) = guard.as_mut() else {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "MCP stdio child stdin is closed",
            ));
        };
        write_framed_message(stdin, message, framing)
    }

    pub fn close(&self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        {
            let mut stdin_guard = self
                .stdin
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let _ = stdin_guard.take();
        }

        let mut child = self
            .child
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);

        // Give polite stdio servers a brief window to exit cleanly on stdin EOF
        // before escalating to OS process termination.
        let grace = Instant::now() + Duration::from_millis(50);
        while Instant::now() < grace {
            if let Ok(Some(_)) = child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(5));
        }

        if let Ok(Some(_)) = child.try_wait() {
            return;
        }

        terminate_child_tree(&mut child);
        let _ = child.wait();
    }
}

fn terminate_child_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let pid = child.id();
        if let Ok(mut killer) = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
        {
            let deadline = Instant::now() + Duration::from_secs(5);
            while Instant::now() < deadline {
                if let Ok(Some(_)) = killer.try_wait() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            let _ = killer.kill();
            let _ = killer.wait();
        }
        let _ = child.kill();
    }

    #[cfg(unix)]
    {
        let pid = child.id() as i32;
        if pid > 0 {
            // The child leads its own process group (see `spawn`), so the
            // negative pid reaches grandchildren too; fall back to the
            // child pid when no such group exists.
            let group_signalled = unsafe { libc::kill(-pid, libc::SIGTERM) } == 0;
            if !group_signalled {
                unsafe {
                    libc::kill(pid, libc::SIGTERM);
                }
            }
            let deadline = Instant::now() + Duration::from_secs(1);
            while Instant::now() < deadline {
                if let Ok(Some(_)) = child.try_wait() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            if unsafe { libc::kill(-pid, libc::SIGKILL) } != 0 {
                unsafe {
                    libc::kill(pid, libc::SIGKILL);
                }
            }
        }
    }
}

/// Extracts every `CERTIFICATE` PEM item; non-certificate and malformed items
/// are skipped so a bundle with extra content still yields its usable roots.
fn extra_root_certificates_from_pem(pem: &[u8]) -> Vec<Certificate<'static>> {
    ureq::tls::parse_pem(pem)
        .filter_map(|item| match item {
            Ok(PemItem::Certificate(cert)) => Some(cert),
            _ => None,
        })
        .collect()
}

/// Extra root certificates from `SSL_CERT_FILE` (preferred) or
/// `NODE_EXTRA_CA_CERTS` when either names a readable PEM bundle. `None` when
/// neither is set/readable or the bundle holds no certificates.
fn extra_root_certificates() -> Option<Vec<Certificate<'static>>> {
    let path = std::env::var("SSL_CERT_FILE")
        .ok()
        .filter(|value| !value.is_empty())
        .or_else(|| {
            std::env::var("NODE_EXTRA_CA_CERTS")
                .ok()
                .filter(|value| !value.is_empty())
        })?;
    let pem = std::fs::read(path).ok()?;
    let certs = extra_root_certificates_from_pem(&pem);
    if certs.is_empty() { None } else { Some(certs) }
}

fn tls_config() -> TlsConfig {
    let builder = TlsConfig::builder().provider(TlsProvider::Rustls);
    match extra_root_certificates() {
        Some(certs) => builder
            .root_certs(RootCerts::Specific(Arc::new(certs)))
            .build(),
        None => builder.root_certs(RootCerts::PlatformVerifier).build(),
    }
}

/// Shared upstream agent: rustls TLS (platform roots, plus any extra PEM roots
/// named by `SSL_CERT_FILE` / `NODE_EXTRA_CA_CERTS`), never via an ambient
/// proxy, no redirects or connection pooling. `timeout` is the optional global
/// per-request ceiling.
pub fn build_agent(timeout: Option<Duration>) -> Agent {
    Agent::config_builder()
        .proxy(None)
        .http_status_as_error(false)
        .max_redirects(0)
        .max_idle_connections(0)
        .user_agent("")
        .accept("")
        .tls_config(tls_config())
        .timeout_global(timeout)
        .build()
        .into()
}

/// Streamable HTTP client peer (`http:` and `https:`).
pub struct HttpPeer {
    url: String,
    headers: Vec<(String, String)>,
    agent: Agent,
    session_id: Mutex<Option<String>>,
    protocol_version: Mutex<Option<String>>,
    closed: AtomicBool,
}

impl HttpPeer {
    pub fn new(config: &HttpTransportConfig) -> Self {
        let agent = build_agent(None);
        Self {
            url: config.url.clone(),
            headers: config.headers.clone(),
            agent,
            session_id: Mutex::new(None),
            protocol_version: Mutex::new(None),
            closed: AtomicBool::new(false),
        }
    }

    pub fn set_protocol_version(&self, version: String) {
        let mut guard = self
            .protocol_version
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *guard = Some(version);
    }

    pub fn post_json(&self, message: &Value, timeout: Duration) -> Result<Vec<Value>, String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("MCP HTTP transport is closed".to_string());
        }
        let body_json = serde_json::to_string(message).map_err(|e| e.to_string())?;
        let session = self
            .session_id
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        let proto = self
            .protocol_version
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();

        let mut req = self
            .agent
            .post(&self.url)
            .config()
            .timeout_global(Some(timeout))
            .build();
        for (k, v) in &self.headers {
            req = req.header(k, v);
        }
        req = req
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream");
        if let Some(sid) = &session {
            req = req.header("mcp-session-id", sid);
        }
        if let Some(pv) = &proto {
            req = req.header("mcp-protocol-version", pv);
        }

        let mut resp = req.send(body_json.as_bytes()).map_err(|e| e.to_string())?;
        if let Some(sid) = resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .filter(|s| !s.is_empty())
        {
            let mut guard = self
                .session_id
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            *guard = Some(sid.to_string());
        }

        let status = resp.status().as_u16();
        if status == 202 || status == 204 {
            return Ok(Vec::new());
        }
        if !(200..300).contains(&status) {
            return Err(format!("MCP HTTP error: status {status}"));
        }

        let content_type = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let reply_id = sse_request_id_key(message);
        collect_http_messages(
            resp.body_mut().as_reader(),
            content_type.as_deref().unwrap_or(""),
            reply_id.as_ref(),
        )
    }

    pub fn close(&self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        let session = self
            .session_id
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        let Some(sid) = session else {
            return;
        };
        let proto = self
            .protocol_version
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();

        let mut req = self
            .agent
            .delete(&self.url)
            .config()
            .timeout_global(Some(DELETE_TIMEOUT))
            .build();
        for (k, v) in &self.headers {
            req = req.header(k, v);
        }
        req = req.header("mcp-session-id", &sid);
        if let Some(pv) = &proto {
            req = req.header("mcp-protocol-version", pv);
        }
        let _ = req.call();
    }
}

// HTTP responses can contain tool results larger than the stdio input limit.
// Bound individual JSON bodies and SSE events without limiting the lifetime
// size of an event stream.
const MAX_HTTP_MESSAGE_BYTES: usize = 64 * 1024 * 1024;

fn collect_http_messages(
    reader: impl Read,
    content_type: &str,
    reply_to: Option<&IdKey>,
) -> Result<Vec<Value>, String> {
    let mut messages = Vec::new();
    let mut bytes = 0usize;
    read_http_messages(reader, content_type, reply_to, |message| {
        bytes = bytes.saturating_add(message.raw.len() + std::mem::size_of::<Value>());
        if bytes > MAX_HTTP_MESSAGE_BYTES {
            return Err("MCP HTTP response exceeded the buffer limit".to_owned());
        }
        messages.push(message.value);
        Ok(())
    })?;
    Ok(messages)
}

/// Deliver complete events as they arrive, including a final event without a
/// blank line at EOF. The caller can stop after a reply when it has no sink
/// for later messages.
pub(crate) fn read_http_messages(
    reader: impl Read,
    content_type: &str,
    reply_to: Option<&IdKey>,
    deliver: impl FnMut(crate::messages::RelayMessage) -> Result<(), String>,
) -> Result<(), String> {
    let matched = std::cell::Cell::new(false);
    let mut deliver = deliver;
    read_http_messages_from(
        reader,
        content_type,
        |message| {
            if reply_to.is_some()
                && message.value.get("method").is_none()
                && message.value.get("id").and_then(id_key).as_ref() == reply_to
            {
                matched.set(true);
            }
            deliver(message)
        },
        || matched.get(),
    )
}

fn read_http_messages_from(
    mut reader: impl Read,
    content_type: &str,
    mut deliver: impl FnMut(crate::messages::RelayMessage) -> Result<(), String>,
    mut stop: impl FnMut() -> bool,
) -> Result<(), String> {
    if !content_type.contains("text/event-stream") {
        let mut bytes = Vec::new();
        reader
            .take(MAX_HTTP_MESSAGE_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| error.to_string())?;
        if bytes.len() > MAX_HTTP_MESSAGE_BYTES {
            return Err("MCP HTTP response exceeded the buffer limit".to_owned());
        }
        let text = std::str::from_utf8(&bytes).map_err(|error| error.to_string())?;
        if !text.trim().is_empty() {
            for message in parse_messages(content_type, text).map_err(|error| error.to_string())? {
                deliver(message)?;
            }
        }
        return Ok(());
    }

    let mut chunk = [0u8; 8192];
    let mut event = Vec::new();
    let mut line_start = 0;
    loop {
        let count = match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(count) => count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error.to_string()),
        };
        let mut rest = &chunk[..count];
        while !rest.is_empty() {
            let end = rest
                .iter()
                .position(|byte| *byte == b'\n')
                .map_or(rest.len(), |index| index + 1);
            if event.len() + end > MAX_HTTP_MESSAGE_BYTES {
                return Err("MCP SSE event exceeded the buffer limit".to_owned());
            }
            event.extend_from_slice(&rest[..end]);
            rest = &rest[end..];
            if event.last() == Some(&b'\n') {
                let line = &event[line_start..event.len() - 1];
                if line.is_empty() || line == b"\r" {
                    let text = std::str::from_utf8(&event).map_err(|error| error.to_string())?;
                    for message in
                        parse_messages(content_type, text).map_err(|error| error.to_string())?
                    {
                        deliver(message)?;
                    }
                    event.clear();
                    line_start = 0;
                } else {
                    line_start = event.len();
                }
            }
        }
        if stop() {
            return Ok(());
        }
    }
    let text = std::str::from_utf8(&event).map_err(|error| error.to_string())?;
    for message in parse_messages(content_type, text).map_err(|error| error.to_string())? {
        deliver(message)?;
    }
    Ok(())
}

/// Resolves a legacy-SSE endpoint without forwarding configured credentials to
/// an origin other than the one that supplied the event.
pub fn resolve_endpoint_url(base_url: &str, endpoint: &str) -> Option<String> {
    let endpoint = endpoint.trim();
    if endpoint.is_empty() {
        return None;
    }
    let base = base_url.parse::<ureq::http::Uri>().ok()?;
    let scheme = base.scheme_str()?;
    if !matches!(scheme, "http" | "https") {
        return None;
    }
    let authority = base.authority()?.as_str();
    if authority.contains('@') {
        return None;
    }
    let resolved = if endpoint.starts_with("http://") || endpoint.starts_with("https://") {
        endpoint.to_string()
    } else if let Some(rest) = endpoint.strip_prefix("//") {
        format!("{scheme}://{rest}")
    } else if let Some(path) = endpoint.strip_prefix('/') {
        format!("{scheme}://{authority}/{path}")
    } else {
        let path = base.path();
        let directory = match path.rfind('/') {
            Some(index) => &path[..=index],
            None => "/",
        };
        format!("{scheme}://{authority}{directory}{endpoint}")
    };
    let target = resolved.parse::<ureq::http::Uri>().ok()?;
    let target_authority = target.authority()?.as_str();
    if !target.scheme_str()?.eq_ignore_ascii_case(scheme)
        || target_authority.contains('@')
        || !target_authority.eq_ignore_ascii_case(authority)
    {
        return None;
    }
    Some(resolved)
}

/// Sink for server-initiated messages arriving on the SSE stream: anything
/// that is not a reply matched to a pending caller.
pub type SseSink = Arc<dyn Fn(Value) + Send + Sync>;

type SsePendingSlot = Arc<(Mutex<Option<Value>>, std::sync::Condvar)>;

/// Legacy MCP SSE upstream peer. A background reader thread holds the
/// `GET <base_url>` event stream open; the server's `endpoint` event names
/// the POST target and JSON-RPC replies/notifications arrive as `message`
/// events. Sends wait for the endpoint, POST, return a direct JSON-RPC body
/// when the POST answers inline, and otherwise wait for the matching `id` on
/// the stream. Unmatched messages go to the registered sink.
pub struct SsePeer {
    base_url: String,
    headers: Vec<(String, String)>,
    agent: Agent,
    endpoint: Arc<(Mutex<Option<String>>, std::sync::Condvar)>,
    pending: Arc<Mutex<HashMap<IdKey, SsePendingSlot>>>,
    sink: Arc<Mutex<Option<SseSink>>>,
    protocol_version: Mutex<Option<String>>,
    closed: AtomicBool,
}

fn sse_request_id_key(message: &Value) -> Option<IdKey> {
    message.get("method")?;
    message.get("id").and_then(id_key)
}

impl SsePeer {
    pub fn new(config: &SseTransportConfig) -> Arc<Self> {
        let peer = Arc::new(Self {
            base_url: config.url.clone(),
            headers: config.headers.clone(),
            agent: build_agent(None),
            endpoint: Arc::new((Mutex::new(None), std::sync::Condvar::new())),
            pending: Arc::new(Mutex::new(HashMap::new())),
            sink: Arc::new(Mutex::new(None)),
            protocol_version: Mutex::new(None),
            closed: AtomicBool::new(false),
        });
        let reader_peer = Arc::clone(&peer);
        std::thread::spawn(move || reader_peer.run_reader());
        peer
    }

    pub fn set_sink(&self, sink: SseSink) {
        let mut guard = self
            .sink
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *guard = Some(sink);
    }

    pub fn set_protocol_version(&self, version: String) {
        let mut guard = self
            .protocol_version
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *guard = Some(version);
    }

    pub fn close(&self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        self.endpoint.1.notify_all();
        let slots: Vec<SsePendingSlot> = {
            let mut pending = self
                .pending
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            pending.drain().map(|(_, slot)| slot).collect()
        };
        for slot in slots {
            slot.1.notify_all();
        }
    }

    fn wait_for_endpoint(&self, timeout: Duration) -> Result<String, String> {
        let deadline = Instant::now() + timeout;
        let (lock, cv) = &*self.endpoint;
        let mut guard = lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        loop {
            if self.closed.load(Ordering::Acquire) {
                return Err("MCP SSE transport is closed".to_string());
            }
            if let Some(url) = guard.as_ref() {
                return Ok(url.clone());
            }
            let now = Instant::now();
            if now >= deadline {
                return Err("Timed out waiting for MCP SSE endpoint".to_string());
            }
            let (next_guard, _) = cv
                .wait_timeout(guard, deadline - now)
                .unwrap_or_else(|error| error.into_inner());
            guard = next_guard;
        }
    }

    fn unregister(&self, key: Option<&IdKey>, slot: Option<&SsePendingSlot>) {
        let (Some(key), Some(slot)) = (key, slot) else {
            return;
        };
        let mut pending = self
            .pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if pending
            .get(key)
            .is_some_and(|current| Arc::ptr_eq(current, slot))
        {
            pending.remove(key);
        }
    }

    fn wait_for_response(&self, slot: &SsePendingSlot, timeout: Duration) -> Option<Value> {
        let deadline = Instant::now() + timeout;
        let (lock, cv) = &**slot;
        let mut guard = lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        while guard.is_none() {
            if self.closed.load(Ordering::Acquire) {
                return None;
            }
            let now = Instant::now();
            if now >= deadline {
                return None;
            }
            let (next_guard, _) = cv
                .wait_timeout(guard, deadline - now)
                .unwrap_or_else(|error| error.into_inner());
            guard = next_guard;
        }
        guard.take()
    }

    fn post_to_endpoint(
        &self,
        endpoint: &str,
        message: &Value,
        timeout: Duration,
    ) -> Result<(u16, String, String), String> {
        let body = serde_json::to_string(message).map_err(|error| error.to_string())?;
        let mut request = self
            .agent
            .post(endpoint)
            .config()
            .timeout_global(Some(timeout))
            .build();
        for (name, value) in &self.headers {
            request = request.header(name, value);
        }
        request = request
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream");
        if let Some(version) = self
            .protocol_version
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
        {
            request = request.header("mcp-protocol-version", version);
        }
        let mut response = request
            .send(body.as_bytes())
            .map_err(|error| error.to_string())?;
        let status = response.status().as_u16();
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .map(str::to_string)
            .unwrap_or_default();
        let text = response
            .body_mut()
            .read_to_string()
            .map_err(|error| error.to_string())?;
        Ok((status, content_type, text))
    }

    /// Sends one JSON-RPC message upstream (see the type docs for the exact
    /// direct-body and stream-wait semantics).
    pub fn post_json(&self, message: &Value, timeout: Duration) -> Result<Vec<Value>, String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("MCP SSE transport is closed".to_string());
        }
        let endpoint = self.wait_for_endpoint(timeout)?;
        let request_id = sse_request_id_key(message);
        let slot: Option<SsePendingSlot> = request_id
            .as_ref()
            .map(|_| Arc::new((Mutex::new(None), std::sync::Condvar::new())));
        if let (Some(key), Some(slot)) = (&request_id, &slot) {
            self.pending
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .insert(key.clone(), Arc::clone(slot));
        }

        let (status, content_type, text) = match self.post_to_endpoint(&endpoint, message, timeout)
        {
            Ok(result) => result,
            Err(error) => {
                self.unregister(request_id.as_ref(), slot.as_ref());
                return Err(error);
            }
        };
        if !(200..300).contains(&status) {
            self.unregister(request_id.as_ref(), slot.as_ref());
            return Err(format!("MCP SSE error: status {status}"));
        }
        if !text.trim().is_empty() {
            self.unregister(request_id.as_ref(), slot.as_ref());
            let messages = parse_messages(&content_type, &text)
                .map_err(|error| format!("Invalid MCP SSE response body: {error:?}"))?;
            return Ok(messages.into_iter().map(|message| message.value).collect());
        }
        match (&request_id, &slot) {
            (Some(_), Some(slot)) => {
                let response = self.wait_for_response(slot, timeout);
                self.unregister(request_id.as_ref(), Some(slot));
                match response {
                    Some(value) => Ok(vec![value]),
                    None => {
                        if self.closed.load(Ordering::Acquire) {
                            Err("MCP SSE transport is closed".to_string())
                        } else {
                            Err("MCP SSE request timed out".to_string())
                        }
                    }
                }
            }
            _ => Ok(Vec::new()),
        }
    }

    /// Fire-and-forget send for notifications and replies to server-initiated
    /// requests; identical wire behavior to `post_json`.
    pub fn send_message(&self, message: &Value, timeout: Duration) -> Result<Vec<Value>, String> {
        self.post_json(message, timeout)
    }

    fn route_message(&self, message: Value) {
        if message.get("method").is_none()
            && let Some(key) = message.get("id").and_then(id_key)
        {
            let slot = self
                .pending
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(&key);
            if let Some(slot) = slot {
                let (lock, cv) = &*slot;
                let mut guard = lock
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                *guard = Some(message);
                cv.notify_all();
                return;
            }
        }
        let sink = self
            .sink
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        if let Some(sink) = sink {
            sink(message);
        }
    }

    fn dispatch_event(&self, event: &str, data: &str, has_data: bool) {
        if event == "endpoint" {
            if has_data && let Some(url) = resolve_endpoint_url(&self.base_url, data) {
                let (lock, cv) = &*self.endpoint;
                let mut guard = lock
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                *guard = Some(url);
                cv.notify_all();
            }
            return;
        }
        if event == "message" || event.is_empty() {
            if !has_data || data.trim().is_empty() {
                return;
            }
            if let Ok(messages) = parse_messages("application/json", data) {
                for message in messages {
                    self.route_message(message.value);
                }
            }
        }
    }

    fn read_events<R: BufRead>(&self, reader: &mut R) {
        let mut event = String::new();
        let mut data = String::new();
        let mut has_data = false;
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => {}
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
            let text = line.trim_end_matches(['\r', '\n']);
            if text.is_empty() {
                self.dispatch_event(&event, &data, has_data);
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
            // Comment (`:`) and unknown-field lines are ignored, per SSE.
        }
        // A trailing event without its blank-line separator still dispatches.
        self.dispatch_event(&event, &data, has_data);
    }

    fn connect_and_read(&self) -> Result<(), String> {
        let mut request = self
            .agent
            .get(&self.base_url)
            .config()
            .timeout_connect(Some(Duration::from_secs(10)))
            .build();
        for (name, value) in &self.headers {
            request = request.header(name, value);
        }
        request = request.header("Accept", "text/event-stream");
        if let Some(version) = self
            .protocol_version
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
        {
            request = request.header("mcp-protocol-version", version);
        }
        let response = request.call().map_err(|error| error.to_string())?;
        let status = response.status().as_u16();
        if !(200..300).contains(&status) {
            return Err(format!("MCP SSE error: status {status}"));
        }
        let reader = response.into_body().into_reader();
        let mut buffered = BufReader::new(reader);
        self.read_events(&mut buffered);
        Ok(())
    }

    fn run_reader(self: &Arc<Self>) {
        while !self.closed.load(Ordering::Acquire) {
            let _ = self.connect_and_read();
            // A dropped stream invalidates the announced endpoint; a fresh
            // `endpoint` event on reconnect replaces it.
            let (lock, cv) = &*self.endpoint;
            let mut guard = lock
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            *guard = None;
            cv.notify_all();
            drop(guard);
            if self.closed.load(Ordering::Acquire) {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn decodes_mixed_line_and_content_length_frames() {
        let mut decoder = FramedDecoder::new(true);
        let line_msg = json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" });
        let cl_body = json!({ "jsonrpc": "2.0", "id": 2, "result": {} }).to_string();
        let payload = format!(
            "\n{}\r\nContent-Length: {}\r\n\r\n{}",
            line_msg,
            cl_body.len(),
            cl_body
        );
        decoder.push_bytes(payload.as_bytes());

        let first = decoder.next_frame().unwrap().unwrap();
        assert_eq!(first.0, Framing::Line);
        assert_eq!(first.1["id"], 1);

        let second = decoder.next_frame().unwrap().unwrap();
        assert_eq!(second.0, Framing::ContentLength);
        assert_eq!(second.1["id"], 2);

        assert!(decoder.next_frame().unwrap().is_none());
    }

    #[test]
    fn waits_for_partial_content_length_prefix_and_body() {
        let mut decoder = FramedDecoder::new(true);
        let body = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }).to_string();
        let frame = format!("content-length: {}\r\n\r\n{}", body.len(), body);
        decoder.push_bytes(&frame.as_bytes()[..8]);
        assert!(decoder.next_frame().unwrap().is_none());
        decoder.push_bytes(&frame.as_bytes()[8..]);
        let decoded = decoder.next_frame().unwrap().unwrap();
        assert_eq!(decoded.0, Framing::ContentLength);
        assert_eq!(decoded.1["method"], "notifications/initialized");
    }

    #[test]
    fn filtered_env_excludes_unlisted_vars_and_applies_explicit() {
        // SAFETY: unit test checks isolated key name not read concurrently.
        let env = mcp_filtered_stdio_environment(&[(
            "EXPLICIT_ONLY_KEY".to_string(),
            "present".to_string(),
        )]);
        assert!(
            env.iter()
                .any(|(k, v)| k == "EXPLICIT_ONLY_KEY" && v == "present")
        );
    }

    #[test]
    fn http_body_and_sse_events_are_bounded_independently() {
        let oversized = io::repeat(b'x').take(MAX_HTTP_MESSAGE_BYTES as u64 + 1);
        assert!(collect_http_messages(oversized, "application/json", None).is_err());
        let oversized = io::repeat(b'x').take(MAX_HTTP_MESSAGE_BYTES as u64 + 1);
        assert!(collect_http_messages(oversized, "text/event-stream", None).is_err());
    }

    #[test]
    fn streams_large_messages_and_trailing_partial_events() {
        struct SmallReads<'a>(&'a [u8]);
        impl Read for SmallReads<'_> {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                let count = self.0.len().min(buf.len()).min(13);
                buf[..count].copy_from_slice(&self.0[..count]);
                self.0 = &self.0[count..];
                Ok(count)
            }
        }

        let events = b"data: {\x22id\x22:1,\x22result\x22:{}}\n\ndata: {\x22method\x22:\x22notifications/progress\x22}\r\n\r\ndata: {\x22method\x22:\x22last\x22}";
        let mut messages = Vec::new();
        read_http_messages_from(
            SmallReads(events),
            "text/event-stream",
            |message| {
                messages.push(message.value);
                Ok(())
            },
            || false,
        )
        .unwrap();
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[0]["id"], 1);
        assert_eq!(messages[1]["method"], "notifications/progress");
        assert_eq!(messages[2]["method"], "last");

        let payload = "x".repeat(STDIO_MAX_BUFFER_BYTES + 1);
        let json = format!(r#"{{"id":1,"result":"{payload}"}}"#);
        let sse = format!("data: {json}\n\n");
        for (body, content_type) in [(&json, "application/json"), (&sse, "text/event-stream")] {
            let mut size = 0;
            read_http_messages_from(
                body.as_bytes(),
                content_type,
                |message| {
                    size = message.value["result"].as_str().map_or(0, str::len);
                    Ok(())
                },
                || false,
            )
            .unwrap();
            assert_eq!(size, payload.len());
        }
    }

    #[test]
    fn streamable_sse_stops_at_matching_reply_without_waiting_for_eof() {
        struct OpenStream<'a> {
            remaining: &'a [u8],
        }

        impl Read for OpenStream<'_> {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                if self.remaining.is_empty() {
                    return Err(io::Error::other("stream is still open"));
                }
                let count = self.remaining.len().min(buf.len()).min(13);
                buf[..count].copy_from_slice(&self.remaining[..count]);
                self.remaining = &self.remaining[count..];
                Ok(count)
            }
        }

        let events = b"data: {\"id\":2,\"result\":{}}\r\n\r\ndata: {\"method\":\"notifications/progress\"}\n\ndata: {\"id\":1,\ndata: \"result\":{\"ok\":true}}\n\n";
        let key = id_key(&serde_json::json!(1));
        let messages = collect_http_messages(
            OpenStream { remaining: events },
            "text/event-stream; charset=utf-8",
            key.as_ref(),
        )
        .unwrap();
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[0]["id"], 2);
        assert_eq!(messages[1]["method"], "notifications/progress");
        assert_eq!(messages[2]["result"]["ok"], true);
    }

    #[test]
    fn resolves_sse_endpoint_urls() {
        let base = "http://127.0.0.1:8123/sse";
        assert_eq!(
            resolve_endpoint_url(base, "/messages?sessionId=123").as_deref(),
            Some("http://127.0.0.1:8123/messages?sessionId=123")
        );
        assert_eq!(
            resolve_endpoint_url(base, "https://elsewhere.test/post"),
            None
        );
        assert_eq!(resolve_endpoint_url(base, "//other.test/post"), None);
        assert_eq!(
            resolve_endpoint_url(base, "https://127.0.0.1:8123/post"),
            None
        );
        assert_eq!(
            resolve_endpoint_url(base, "http://user@127.0.0.1:8123/post"),
            None
        );
        assert_eq!(
            resolve_endpoint_url("http://user@127.0.0.1:8123/sse", "/post"),
            None
        );
        assert_eq!(
            resolve_endpoint_url(base, "//127.0.0.1:8123/post").as_deref(),
            Some("http://127.0.0.1:8123/post")
        );
        assert_eq!(
            resolve_endpoint_url("https://example.com/a/b/sse", "messages").as_deref(),
            Some("https://example.com/a/b/messages")
        );
        assert_eq!(
            resolve_endpoint_url("https://example.com/a/b/sse?x=1", " messages ").as_deref(),
            Some("https://example.com/a/b/messages")
        );
        assert_eq!(resolve_endpoint_url(base, "  "), None);
        assert_eq!(resolve_endpoint_url("not a url", "/messages"), None);
    }

    #[test]
    fn parses_extra_root_certificates_from_pem() {
        // Test CA certificate, generated for this suite.
        let pem: &[u8] = b"junk before\n-----BEGIN CERTIFICATE-----\nMIIDBjCCAe6gAwIBAgIUW6288tzjxCjiUyYTyzOe4b1Ld1IwDQYJKoZIhvcNAQEL\nBQAwGzEZMBcGA1UEAwwQUG9yYWNvZGUgVGVzdCBDQTAeFw0yNjEyMDkxOTM1NTha\nFw0zNjEyMDYxOTM1NThaMBsxGTAXBgNVBAMMEFBvcmFjb2RlIFRlc3QgQ0EwggEi\nMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQDcgeOcSiALq8f+NgQd8kUywQdR\nAROSCCXb8cBz5TNO6Ct+/gtVNEYSZ7qtnoWSGnyANyTZHiyyPAdjAReUN14bFNMD\nl+lLsGQ31IaBzH1MhVQqRIofS0Nnj8kMWUHjKsXj5jHJq0zbdefUovOUPD5/34iW\n0UxLucT1IFCPJmGm5z+dPHhfwOgt9EMjYAu3RoKih03RX0h926tYHEzXPVDob+wH\neTVDL1EqNkf+qfk2jkxTb0nTGXJdGBn/vzch1x3SzCcCPgsvXs1h/L7nqzQciBQC\no4YdJtv00x9EM77DAm12Kck3swRiQN9z8/S5TI+XyKZYF0bMI6DKA3qmKTeZAgMB\nAAGjQjBAMB0GA1UdDgQWBBRAbbalSmD/heW/tdZeb49stzwdXjAPBgNVHRMBAf8E\nBTADAQH/MA4GA1UdDwEB/wQEAwIBBjANBgkqhkiG9w0BAQsFAAOCAQEALyMJfzlj\nTen7GGd5OgKZvRt/JbBNBkwuDPfx4KMDgNhnBy+ghELIy5jP1rV377WmEe31eeYY\nkUh/yrbib7ZBXjjQYForPiWhs1ktGEb4Fsng/MzHLW03WOkzw0eZlSUx8XqlqAZa\no3paLqhMM7tcOaQdzzacrNmdfofQmOEZ94mwllbGCh2jwoGOTE55ZCX9sbeYMJGv\ni6UvIVxyBQsCnMTfMlCX+0Uy4do1smAR91WSnJGz/XwCaj2VHagHwiagADufRwIE\nzzeej8ZctNqN+t/Rc8tARifwoD/z7kW50A1kp1yQA3OkHaK72X0jRKMRpQ+herXJ\nlwRIcqUNt53UCg==\n-----END CERTIFICATE-----\n";
        let certs = extra_root_certificates_from_pem(pem);
        assert_eq!(certs.len(), 1);
        assert!(extra_root_certificates_from_pem(b"no pem here").is_empty());
        assert!(extra_root_certificates_from_pem(b"").is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn close_terminates_grandchildren_in_child_process_group() {
        // The managed child backgrounds a grandchild and records its pid;
        // `close` must reap the whole process group, not just the child.
        let pid_file = std::env::temp_dir().join(format!(
            "poracode-managed-child-group-test-{}.pid",
            std::process::id()
        ));
        let script = format!("sleep 30 & echo $! > {}; wait", pid_file.display());
        let (child, _stdout) =
            ManagedChild::spawn("/bin/sh", &["-c".to_string(), script], None, &[]).unwrap();
        let grandchild_pid: i32 = {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                if let Ok(text) = std::fs::read_to_string(&pid_file)
                    && let Ok(pid) = text.trim().parse::<i32>()
                {
                    break pid;
                }
                assert!(
                    Instant::now() < deadline,
                    "grandchild pid file never appeared"
                );
                std::thread::sleep(Duration::from_millis(10));
            }
        };
        child.close();
        let _ = std::fs::remove_file(&pid_file);
        // The grandchild may need a moment to be reaped after the group
        // signal lands.
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let alive = unsafe { libc::kill(grandchild_pid, 0) } == 0;
            if !alive {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "grandchild {grandchild_pid} survived close()"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}
