//! Remote-host CLI primitives for SSH runtime bootstrap and owner control.
//!
//! Replaces the inline Node snippets that used to run on the remote host over
//! `ssh`: port selection, loopback helper descriptor probe, pairing minting,
//! and authenticated `HostControlServer` owner status inspection.

use aws_lc_rs::{constant_time::verify_slices_are_equal, hmac};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    net::{SocketAddr, TcpListener, TcpStream},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use url::Url;
use uuid::Uuid;

use crate::durable::{
    HOST_CONTROL_DISCOVERY_FILE, HOST_CONTROL_DISCOVERY_VERSION, HOST_CONTROL_PROTOCOL_VERSION,
};

const PROBE_TIMEOUT: Duration = Duration::from_millis(800);
const CONTROL_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_HTTP_HEAD_BYTES: usize = 16 * 1024;
const MAX_PROBE_RESPONSE_BYTES: usize = 256 * 1024;
const MAX_DISCOVERY_BYTES: u64 = 64 * 1024;
const MAX_CONTROL_RESPONSE_BYTES: usize = 16 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum ProbeError {
    Unreachable,
    InvalidResponse,
}

/// Bind `127.0.0.1:0` and print an ephemeral loopback port to stdout.
pub fn run_ssh_pick_port() -> Result<(), String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|error| format!("Unable to bind loopback port: {error}"))?;
    let port = listener
        .local_addr()
        .map_err(|error| format!("Unable to read bound loopback port: {error}"))?
        .port();
    drop(listener);
    if port == 0 {
        return Err("OS returned port 0 for loopback bind.".into());
    }
    println!("{port}");
    Ok(())
}

/// Probe a loopback Poracode Helper at `127.0.0.1:<port>`.
///
/// Exit codes match `poracode_probe_helper`:
/// - `0`: reachable HTTP 200 helper descriptor with matching `REMOTE_PROTOCOL_VERSION`
/// - `2`: reachable, but non-200, invalid JSON, wrong `hostMode`, or mismatched protocol version
/// - `1`: connection refused, timed out, or closed without a response
pub fn run_ssh_probe(port: u16) -> i32 {
    let (status, body) = match probe_environment_http(port, PROBE_TIMEOUT) {
        Ok(response) => response,
        Err(ProbeError::Unreachable) => return 1,
        Err(ProbeError::InvalidResponse) => return 2,
    };
    if status != 200 {
        return 2;
    }
    let Ok(descriptor) = serde_json::from_slice::<Value>(&body) else {
        return 2;
    };
    if descriptor.get("hostMode").and_then(Value::as_str) != Some("helper") {
        return 2;
    }
    let proto_str = format_protocol_version(descriptor.get("protocolVersion"));
    let app_version = sanitize_app_version(
        descriptor
            .get("appVersion")
            .and_then(Value::as_str)
            .unwrap_or(""),
    );
    println!("ownerProtocolVersion={proto_str}");
    println!("ownerAppVersion={app_version}");
    if descriptor.get("protocolVersion").and_then(Value::as_u64)
        == Some(crate::REMOTE_PROTOCOL_VERSION)
    {
        0
    } else {
        2
    }
}

/// Connect to the live `HostControlServer` under `root`, request a new
/// single-use pairing token, and print its full `{ pairingUrl, ... }` JSON object.
pub fn run_ssh_pair(root: &Path, scope: Option<&str>) -> Result<(), String> {
    let payload = match scope {
        Some(preset @ ("operator" | "viewer")) => json!({ "preset": preset }),
        Some(other) => {
            return Err(format!(
                "Invalid pairing scope {other:?}; expected operator or viewer."
            ));
        }
        None => json!({}),
    };
    let resp = call_host_control(root, "issue-pairing", payload)?;
    let result = resp
        .get("result")
        .filter(|value| value.is_object())
        .ok_or_else(|| "Host control issue-pairing response is missing result.".to_owned())?;
    let pairing_url = result
        .get("pairingUrl")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Host control issue-pairing response is missing pairingUrl.".to_owned())?;
    let _ = pairing_url;
    let line = serde_json::to_string(result)
        .map_err(|error| format!("Unable to serialize pairing response: {error}"))?;
    println!("{line}");
    Ok(())
}

/// Inspect the live `HostControlServer` under `root` and print owner status fields.
pub fn run_ssh_owner_status(root: &Path) -> Result<(), String> {
    let resp = call_host_control(root, "describe", json!({}))?;
    let fields = format_owner_status_fields(&resp)?;
    print!("{fields}");
    Ok(())
}

/// Request shutdown only if discovery still names the expected owner.
pub fn run_host_stop_generation(root: &Path, generation: &str) -> Result<(), String> {
    if Uuid::parse_str(generation).is_err() {
        return Err("Invalid host owner generation.".into());
    }
    call_host_control_for_generation(root, "shutdown", json!({}), Some(generation))?;
    println!("stopped");
    Ok(())
}

/// Query or admit the exact authenticated staged owner.
pub fn run_upgrade_control(
    root: &Path,
    generation: &str,
    identity: Option<(&str, &str)>,
) -> Result<(), String> {
    if Uuid::parse_str(generation).is_err() || root.as_os_str().is_empty() {
        return Err("Invalid host owner generation or root.".into());
    }
    let (operation, payload) = if let Some((version, sha)) = identity {
        if version.is_empty()
            || version.len() > 128
            || version.chars().any(char::is_control)
            || sha.len() != 64
            || !sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        {
            return Err("Invalid expected build identity.".into());
        }
        (
            "admit",
            json!({"expectedVersion":version,"expectedEntrypointSha256":sha}),
        )
    } else {
        ("upgrade-status", json!({}))
    };
    let reply = call_host_control_for_generation(root, operation, payload, Some(generation))?;
    let result = reply
        .get("result")
        .filter(|v| v.is_object())
        .ok_or("Missing host status result.")?;
    println!(
        "{}",
        serde_json::to_string(result).map_err(|e| e.to_string())?
    );
    Ok(())
}

/// Request graceful shutdown of the live `HostControlServer` under `root`.
pub fn run_host_stop(root: &Path) -> Result<(), String> {
    call_host_control(root, "shutdown", json!({}))?;
    println!("stopped");
    Ok(())
}

fn format_protocol_version(value: Option<&Value>) -> String {
    match value {
        Some(Value::Number(num)) => {
            if num.as_u64() == Some(0) {
                String::new()
            } else {
                num.to_string()
            }
        }
        Some(Value::String(text)) => text.clone(),
        _ => String::new(),
    }
}

fn sanitize_app_version(raw: &str) -> String {
    raw.chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '+' | '-'))
        .collect()
}

pub(super) fn probe_environment_http(
    port: u16,
    timeout: Duration,
) -> Result<(u16, Vec<u8>), ProbeError> {
    if port == 0 {
        return Err(ProbeError::Unreachable);
    }
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream =
        TcpStream::connect_timeout(&addr, timeout).map_err(|_| ProbeError::Unreachable)?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let request = "GET /.well-known/poracode/environment HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";
    stream
        .write_all(request.as_bytes())
        .map_err(|_| ProbeError::Unreachable)?;
    let _ = stream.flush();

    read_bounded_http_response(&mut stream, MAX_PROBE_RESPONSE_BYTES).map_err(|kind| match kind {
        HttpReadError::Unreachable => ProbeError::Unreachable,
        HttpReadError::Malformed => ProbeError::InvalidResponse,
    })
}

pub(super) fn probe_helper_is_compatible(port: u16, timeout: Duration) -> Result<(), String> {
    let (status, body) = probe_environment_http(port, timeout).map_err(|error| match error {
        ProbeError::Unreachable => "Poracode Helper endpoint is not reachable.".to_owned(),
        ProbeError::InvalidResponse => {
            "Poracode Helper returned an invalid environment response.".to_owned()
        }
    })?;
    if status != 200 {
        return Err(format!("Poracode Helper probe returned HTTP {status}."));
    }
    let descriptor = serde_json::from_slice::<Value>(&body)
        .map_err(|_| "Poracode Helper returned invalid environment JSON.".to_owned())?;
    if descriptor.get("hostMode").and_then(Value::as_str) != Some("helper") {
        return Err("Target loopback listener is not a Poracode Helper.".to_owned());
    }
    if descriptor.get("protocolVersion").and_then(Value::as_u64)
        != Some(crate::REMOTE_PROTOCOL_VERSION)
    {
        return Err("Poracode Helper protocol version does not match.".to_owned());
    }
    Ok(())
}

enum HttpReadError {
    Unreachable,
    Malformed,
}

fn read_bounded_http_response(
    stream: &mut TcpStream,
    max_body_bytes: usize,
) -> Result<(u16, Vec<u8>), HttpReadError> {
    let ParsedHttpResponse { status, body, .. } = read_http_response_inner(stream, max_body_bytes)?;
    Ok((status, body))
}

struct ParsedHttpResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

fn read_http_response_inner(
    stream: &mut TcpStream,
    max_body_bytes: usize,
) -> Result<ParsedHttpResponse, HttpReadError> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        if let Some(pos) = buf.windows(4).position(|window| window == b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() >= MAX_HTTP_HEAD_BYTES {
            return Err(HttpReadError::Malformed);
        }
        match stream.read(&mut chunk) {
            Ok(0) => {
                return Err(if buf.is_empty() {
                    HttpReadError::Unreachable
                } else {
                    HttpReadError::Malformed
                });
            }
            Ok(count) => buf.extend_from_slice(&chunk[..count]),
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::TimedOut
                        | io::ErrorKind::WouldBlock
                        | io::ErrorKind::ConnectionReset
                        | io::ErrorKind::ConnectionAborted
                ) =>
            {
                return Err(HttpReadError::Unreachable);
            }
            Err(_) => return Err(HttpReadError::Unreachable),
        }
    };

    let head = String::from_utf8_lossy(&buf[..head_end]);
    let mut lines = head.lines();
    let status_line = lines.next().ok_or(HttpReadError::Malformed)?;
    let mut status_parts = status_line.split_whitespace();
    let version = status_parts.next().ok_or(HttpReadError::Malformed)?;
    if !version.starts_with("HTTP/1.") {
        return Err(HttpReadError::Malformed);
    }
    let status: u16 = status_parts
        .next()
        .and_then(|code| code.parse().ok())
        .ok_or(HttpReadError::Malformed)?;

    let mut headers = Vec::new();
    let mut content_length: Option<usize> = None;
    let mut is_chunked = false;
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((name, value)) = line.split_once(':') else {
            return Err(HttpReadError::Malformed);
        };
        let key = name.trim().to_ascii_lowercase();
        let val = value.trim().to_owned();
        if key == "content-length" {
            let parsed_len: usize = val.parse().map_err(|_| HttpReadError::Malformed)?;
            if parsed_len > max_body_bytes {
                return Err(HttpReadError::Malformed);
            }
            content_length = Some(parsed_len);
        } else if key == "transfer-encoding" && val.to_ascii_lowercase().contains("chunked") {
            is_chunked = true;
        }
        headers.push((key, val));
    }

    let mut body = buf.split_off(head_end);
    if body.len() > max_body_bytes {
        return Err(HttpReadError::Malformed);
    }

    if let Some(expected_len) = content_length {
        while body.len() < expected_len {
            let remaining = expected_len - body.len();
            let to_read = remaining.min(chunk.len());
            match stream.read(&mut chunk[..to_read]) {
                Ok(0) => return Err(HttpReadError::Unreachable),
                Ok(count) => body.extend_from_slice(&chunk[..count]),
                Err(_) => return Err(HttpReadError::Unreachable),
            }
        }
        body.truncate(expected_len);
    } else if is_chunked {
        loop {
            if let Some(decoded) = try_decode_chunked(&body, max_body_bytes)? {
                body = decoded;
                break;
            }
            if body.len() >= max_body_bytes.saturating_add(8192) {
                return Err(HttpReadError::Malformed);
            }
            match stream.read(&mut chunk) {
                Ok(0) => return Err(HttpReadError::Malformed),
                Ok(count) => body.extend_from_slice(&chunk[..count]),
                Err(_) => return Err(HttpReadError::Unreachable),
            }
        }
    } else {
        loop {
            match stream.read(&mut chunk) {
                Ok(0) => break,
                Ok(count) => {
                    if body.len().saturating_add(count) > max_body_bytes {
                        return Err(HttpReadError::Malformed);
                    }
                    body.extend_from_slice(&chunk[..count]);
                }
                Err(_) => return Err(HttpReadError::Unreachable),
            }
        }
    }

    Ok(ParsedHttpResponse {
        status,
        headers,
        body,
    })
}

fn try_decode_chunked(raw: &[u8], max_body_bytes: usize) -> Result<Option<Vec<u8>>, HttpReadError> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    loop {
        let Some(rel_end) = raw[pos..].windows(2).position(|w| w == b"\r\n") else {
            return Ok(None);
        };
        let size_line =
            std::str::from_utf8(&raw[pos..pos + rel_end]).map_err(|_| HttpReadError::Malformed)?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let chunk_len =
            usize::from_str_radix(size_hex, 16).map_err(|_| HttpReadError::Malformed)?;
        pos += rel_end + 2;
        if chunk_len == 0 {
            if raw[pos..].starts_with(b"\r\n") {
                return Ok(Some(out));
            }
            // Also accept trailers ending in \r\n\r\n.
            if raw[pos..].windows(4).any(|w| w == b"\r\n\r\n") {
                return Ok(Some(out));
            }
            return Ok(None);
        }
        if out.len().saturating_add(chunk_len) > max_body_bytes {
            return Err(HttpReadError::Malformed);
        }
        let Some(next_pos) = pos
            .checked_add(chunk_len)
            .and_then(|end| end.checked_add(2))
        else {
            return Err(HttpReadError::Malformed);
        };
        if raw.len() < next_pos {
            return Ok(None);
        }
        out.extend_from_slice(&raw[pos..pos + chunk_len]);
        pos += chunk_len;
        if &raw[pos..pos + 2] != b"\r\n" {
            return Err(HttpReadError::Malformed);
        }
        pos = next_pos;
    }
}

struct HostControlDiscovery {
    port: u16,
    owner_generation: String,
    secret_bytes: Vec<u8>,
}

fn sibling_host_v1_root(root: &Path) -> Option<PathBuf> {
    let file_name = root.file_name()?.to_string_lossy();
    if file_name.ends_with(".host-v1") {
        return None;
    }
    let mut name = file_name.into_owned();
    name.push_str(".host-v1");
    Some(match root.parent() {
        Some(parent) => parent.join(name),
        None => PathBuf::from(name),
    })
}

fn resolve_discovery_path(root: &Path) -> PathBuf {
    let direct = root.join(HOST_CONTROL_DISCOVERY_FILE);
    if fs::symlink_metadata(&direct).is_ok() {
        return direct;
    }
    if let Some(sibling_root) = sibling_host_v1_root(root) {
        let sibling = sibling_root.join(HOST_CONTROL_DISCOVERY_FILE);
        if fs::symlink_metadata(&sibling).is_ok() {
            return sibling;
        }
    }
    direct
}

fn read_host_control_discovery(root: &Path) -> Result<HostControlDiscovery, String> {
    let path = resolve_discovery_path(root);
    let metadata = fs::symlink_metadata(&path)
        .map_err(|error| format!("Unable to read {}: {error}", path.display()))?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err("Host control discovery file is not a regular file.".into());
    }
    if metadata.len() > MAX_DISCOVERY_BYTES {
        return Err("Host control discovery file exceeds its size limit.".into());
    }
    let file =
        File::open(&path).map_err(|error| format!("Unable to open {}: {error}", path.display()))?;
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_DISCOVERY_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Unable to read {}: {error}", path.display()))?;
    if bytes.len() as u64 > MAX_DISCOVERY_BYTES {
        return Err("Host control discovery file exceeds its size limit.".into());
    }
    let doc: Value = serde_json::from_slice(&bytes)
        .map_err(|error| format!("Invalid host control discovery JSON: {error}"))?;
    if doc.get("formatVersion").and_then(Value::as_u64) != Some(HOST_CONTROL_DISCOVERY_VERSION) {
        return Err("Unsupported host control discovery version.".into());
    }
    if doc
        .get("transport")
        .and_then(|t| t.get("kind"))
        .and_then(Value::as_str)
        != Some("http-loopback")
    {
        return Err("Unsupported host control transport kind.".into());
    }
    let port_u64 = doc
        .get("transport")
        .and_then(|t| t.get("port"))
        .and_then(Value::as_u64)
        .ok_or("Missing host control port.")?;
    let port = u16::try_from(port_u64)
        .ok()
        .filter(|value| *value > 0)
        .ok_or("Invalid host control port.")?;
    let owner_generation = doc
        .get("ownerGeneration")
        .and_then(Value::as_str)
        .filter(|value| Uuid::parse_str(value).is_ok())
        .ok_or("Invalid host control ownerGeneration.")?
        .to_owned();
    let token = doc
        .get("token")
        .and_then(Value::as_str)
        .ok_or("Missing host control token.")?;
    let secret_bytes = URL_SAFE_NO_PAD
        .decode(token)
        .map_err(|_| "Invalid host control token encoding.".to_owned())?;
    if secret_bytes.len() != 32 {
        return Err("Invalid host control token length.".into());
    }
    Ok(HostControlDiscovery {
        port,
        owner_generation,
        secret_bytes,
    })
}

fn compute_control_mac(secret: &[u8], direction: &str, fields: &Value, body: &[u8]) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret);
    let mut ctx = hmac::Context::with_key(&key);
    ctx.update(
        format!("poracode-control-{direction}:{HOST_CONTROL_PROTOCOL_VERSION}\0").as_bytes(),
    );
    ctx.update(fields.to_string().as_bytes());
    ctx.update(b"\0");
    ctx.update(body);
    URL_SAFE_NO_PAD.encode(ctx.sign().as_ref())
}

fn now_ms() -> u64 {
    u64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_millis())
            .unwrap_or(0),
    )
    .unwrap_or(u64::MAX)
}

fn call_host_control(root: &Path, operation: &str, payload: Value) -> Result<Value, String> {
    call_host_control_for_generation(root, operation, payload, None)
}

fn call_host_control_for_generation(
    root: &Path,
    operation: &str,
    payload: Value,
    expected_generation: Option<&str>,
) -> Result<Value, String> {
    let discovery = read_host_control_discovery(root)?;
    if expected_generation.is_some_and(|expected| expected != discovery.owner_generation) {
        return Err("Host control owner generation changed.".into());
    }
    let request_id = Uuid::new_v4().to_string();
    let request_body = json!({
        "version": HOST_CONTROL_PROTOCOL_VERSION,
        "requestId": request_id,
        "ownerGeneration": discovery.owner_generation,
        "operation": operation,
        "payload": payload,
    });
    let body_bytes = serde_json::to_vec(&request_body)
        .map_err(|error| format!("Unable to encode host control request: {error}"))?;
    let authority = format!("127.0.0.1:{}", discovery.port);
    let issued_at = now_ms();
    let mut nonce_raw = [0u8; 32];
    getrandom::fill(&mut nonce_raw)
        .map_err(|error| format!("Unable to generate control nonce: {error}"))?;
    let nonce = URL_SAFE_NO_PAD.encode(nonce_raw);
    let request_proof = compute_control_mac(
        &discovery.secret_bytes,
        "request",
        &json!(["POST", "/control", authority, issued_at, nonce]),
        &body_bytes,
    );
    let auth_header = format!("Poracode-Control {issued_at}.{nonce}.{request_proof}");

    let addr = SocketAddr::from(([127, 0, 0, 1], discovery.port));
    let mut stream = TcpStream::connect_timeout(&addr, CONTROL_TIMEOUT)
        .map_err(|error| format!("Unable to reach host control server: {error}"))?;
    let read_timeout = if operation == "upgrade-status" {
        Duration::from_secs(15)
    } else {
        CONTROL_TIMEOUT
    };
    let _ = stream.set_read_timeout(Some(read_timeout));
    let _ = stream.set_write_timeout(Some(CONTROL_TIMEOUT));

    let head = format!(
        "POST /control HTTP/1.1\r\nHost: {authority}\r\nContent-Type: application/json\r\nAuthorization: {auth_header}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body_bytes.len()
    );
    stream
        .write_all(head.as_bytes())
        .and_then(|()| stream.write_all(&body_bytes))
        .and_then(|()| stream.flush())
        .map_err(|error| format!("Unable to send host control request: {error}"))?;

    let ParsedHttpResponse {
        status,
        headers,
        body: resp_bytes,
    } = read_http_response_inner(&mut stream, MAX_CONTROL_RESPONSE_BYTES).map_err(
        |kind| match kind {
            HttpReadError::Unreachable => "Host control server closed without replying.".into(),
            HttpReadError::Malformed => {
                "Host control server returned a malformed HTTP response.".to_owned()
            }
        },
    )?;

    let proof_header = headers
        .iter()
        .find(|(key, _)| key == "x-poracode-control-proof")
        .map(|(_, value)| value.as_str())
        .ok_or("Missing host control response proof.")?;
    let expected_proof = compute_control_mac(
        &discovery.secret_bytes,
        "response",
        &json!([auth_header, status]),
        &resp_bytes,
    );
    let expected_bytes = URL_SAFE_NO_PAD
        .decode(expected_proof)
        .map_err(|_| "Invalid expected proof.".to_owned())?;
    let received_bytes = URL_SAFE_NO_PAD
        .decode(proof_header)
        .map_err(|_| "Invalid host control peer proof.".to_owned())?;
    verify_slices_are_equal(&expected_bytes, &received_bytes)
        .map_err(|_| "Invalid host control peer proof.".to_owned())?;

    if status != 200 {
        return Err(format!("Host control returned HTTP {status}."));
    }
    let reply: Value = serde_json::from_slice(&resp_bytes)
        .map_err(|error| format!("Invalid host control response JSON: {error}"))?;
    if reply.get("version").and_then(Value::as_u64) != Some(HOST_CONTROL_PROTOCOL_VERSION)
        || reply.get("requestId").and_then(Value::as_str) != Some(request_id.as_str())
        || reply.get("ownerGeneration").and_then(Value::as_str)
            != Some(discovery.owner_generation.as_str())
    {
        return Err("Host control response did not match the requested owner.".into());
    }
    if reply.get("ok").and_then(Value::as_bool) != Some(true) {
        let code = reply
            .get("error")
            .and_then(|err| err.get("code"))
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        return Err(format!("Host control request refused: {code}."));
    }
    Ok(reply)
}

fn clean_status_field(value: Option<&Value>) -> Option<&str> {
    let candidate = value?.as_str()?;
    if candidate.is_empty() || candidate.len() >= 4096 || candidate.contains(['\r', '\n']) {
        return None;
    }
    Some(candidate)
}

fn format_owner_status_fields(resp: &Value) -> Result<String, String> {
    let description = resp
        .get("result")
        .or_else(|| resp.get("description"))
        .filter(|value| value.is_object())
        .ok_or("Host control describe response is missing result.")?;
    let generation = clean_status_field(resp.get("ownerGeneration"))
        .ok_or("Host control describe response is missing ownerGeneration.")?;
    let profile = clean_status_field(description.get("profileNamespace"))
        .ok_or("Host control describe response is missing profileNamespace.")?;
    let root = clean_status_field(description.get("dataRoot"))
        .ok_or("Host control describe response is missing dataRoot.")?;
    let port = description
        .get("endpoint")
        .and_then(Value::as_str)
        .and_then(|raw| Url::parse(raw).ok())
        .and_then(|parsed| parsed.port_or_known_default())
        .map(|value| value.to_string())
        .unwrap_or_default();
    Ok(format!(
        "ok=1\ngeneration={generation}\nprofile={profile}\nroot={root}\nport={port}\n"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    fn spawn_http_once(
        status: &str,
        body: &str,
    ) -> Result<(u16, thread::JoinHandle<()>), io::Error> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let port = listener.local_addr()?.port();
        let response = format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let handle = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut sink = [0u8; 1024];
                let _ = stream.read(&mut sink);
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            }
        });
        Ok((port, handle))
    }

    #[test]
    fn pick_port_binds_usable_loopback_port() -> Result<(), String> {
        let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        assert!(port > 0);
        drop(listener);
        run_ssh_pick_port()
    }

    #[test]
    fn probe_returns_expected_codes_for_matching_mismatched_and_closed()
    -> Result<(), Box<dyn std::error::Error>> {
        let matching_body = json!({
            "protocolVersion": crate::REMOTE_PROTOCOL_VERSION,
            "hostMode": "helper",
            "appVersion": "2.0.0-alpha+1!"
        })
        .to_string();
        let (matching_port, matching_handle) = spawn_http_once("200 OK", &matching_body)?;
        assert_eq!(run_ssh_probe(matching_port), 0);
        let _ = matching_handle.join();

        let wrong_proto_body = json!({
            "protocolVersion": crate::REMOTE_PROTOCOL_VERSION + 1,
            "hostMode": "helper",
            "appVersion": "2.0.0"
        })
        .to_string();
        let (wrong_proto_port, wrong_proto_handle) = spawn_http_once("200 OK", &wrong_proto_body)?;
        assert_eq!(run_ssh_probe(wrong_proto_port), 2);
        let _ = wrong_proto_handle.join();

        let desktop_body = json!({
            "protocolVersion": crate::REMOTE_PROTOCOL_VERSION,
            "hostMode": "desktop",
            "appVersion": "2.0.0"
        })
        .to_string();
        let (desktop_port, desktop_handle) = spawn_http_once("200 OK", &desktop_body)?;
        assert_eq!(run_ssh_probe(desktop_port), 2);
        let _ = desktop_handle.join();

        let (not_found_port, not_found_handle) = spawn_http_once("404 Not Found", "{}")?;
        assert_eq!(run_ssh_probe(not_found_port), 2);
        let _ = not_found_handle.join();

        let closed_listener = TcpListener::bind("127.0.0.1:0")?;
        let closed_port = closed_listener.local_addr()?.port();
        drop(closed_listener);
        assert_eq!(run_ssh_probe(closed_port), 1);
        Ok(())
    }

    #[test]
    fn formats_owner_status_fields_and_sanitizes_app_version() -> Result<(), String> {
        assert_eq!(
            sanitize_app_version("2.0.0-beta.1+sha_bad!"),
            "2.0.0-beta.1+shabad"
        );
        let resp = json!({
            "ownerGeneration": "6a2c0d5b-77aa-4a19-9f2e-1b3c4d5e6f70",
            "result": {
                "profileNamespace": "/home/user/.poracode",
                "dataRoot": "/home/user/.poracode.host-v1",
                "endpoint": "http://127.0.0.1:49200/"
            }
        });
        let mut ipv6 = resp.clone();
        ipv6["result"]["endpoint"] = json!("https://[::1]:443");
        assert!(format_owner_status_fields(&ipv6)?.contains("port=443\n"));
        let formatted = format_owner_status_fields(&resp)?;
        assert_eq!(
            formatted,
            "ok=1\ngeneration=6a2c0d5b-77aa-4a19-9f2e-1b3c4d5e6f70\nprofile=/home/user/.poracode\nroot=/home/user/.poracode.host-v1\nport=49200\n"
        );
        Ok(())
    }

    #[test]
    fn host_control_client_calls_live_server_for_describe_and_pair() -> Result<(), String> {
        use crate::auth::AuthStore;
        use crate::db::EmbeddedDb;
        use crate::durable::{DurableConfig, DurableServices, HostBuildIdentity};
        use crate::events::EventBus;
        use crate::ownership::OwnerLease;
        use crate::settings_authority::SettingsAuthority;
        use std::sync::Arc;

        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        let root = dir.path().join("profile.host-v1");
        let lease = OwnerLease::acquire(&root).map_err(|e| format!("{e:?}"))?;
        let custody = lease.custody();
        let db_path = root.join("state.sqlite");
        let db = Arc::new(EmbeddedDb::open(&db_path)?);
        let settings = Arc::new(SettingsAuthority::open(&root).map_err(|e| format!("{e:?}"))?);
        let auth = Arc::new(AuthStore::open(&root.join("remote-access-auth.json")));
        let events = Arc::new(EventBus::new());
        let svc = Arc::new(
            DurableServices::new(
                DurableConfig {
                    base_dir: root.clone(),
                    database_path: db_path,
                    host_id: "host-1".to_owned(),
                    owner_generation: lease.generation().to_owned(),
                    profile_namespace: dir.path().join("profile").to_string_lossy().into_owned(),
                    mode: "headless".to_owned(),
                    app_version: "2.0.0".to_owned(),
                    http_base_url: Some("http://127.0.0.1:49210".to_owned()),
                    ws_base_url: Some("ws://127.0.0.1:49210/ws".to_owned()),
                    build: HostBuildIdentity {
                        version: "2.0.0".to_owned(),
                        source_revision: Some("deadbeef".to_owned()),
                        entrypoint_sha256: Some("a".repeat(64)),
                        root: root.to_string_lossy().into_owned(),
                        layout_kind: "prefix".to_owned(),
                    },
                    staging: false,
                },
                custody,
                db,
                events,
            )
            .with_settings(settings)
            .with_auth(auth),
        );
        svc.start_host_control(None)?;

        // Query using both the `.host-v1` path and the profile namespace sibling.
        let profile_path = dir.path().join("profile");
        let wrong_generation = Uuid::new_v4().to_string();
        assert!(
            call_host_control_for_generation(&root, "shutdown", json!({}), Some(&wrong_generation))
                .is_err()
        );
        let describe = call_host_control_for_generation(
            &profile_path,
            "describe",
            json!({}),
            Some(lease.generation()),
        )?;
        let status_text = format_owner_status_fields(&describe)?;
        assert!(status_text.contains("ok=1\n"));
        assert!(status_text.contains("port=49210\n"));

        let pair_reply = call_host_control(&root, "issue-pairing", json!({}))?;
        let pairing_url = pair_reply["result"]["pairingUrl"]
            .as_str()
            .ok_or_else(|| "missing pairingUrl".to_owned())?;
        assert!(pairing_url.starts_with("http://127.0.0.1:49210/#token="));

        run_ssh_pair(&root, Some("viewer"))?;
        let Err(bad_scope) = run_ssh_pair(&root, Some("admin")) else {
            return Err("invalid pairing scope must be rejected".to_owned());
        };
        assert!(bad_scope.contains("Invalid pairing scope"), "{bad_scope}");

        svc.shutdown();
        let mut lease = lease;
        lease.release();
        Ok(())
    }
}
