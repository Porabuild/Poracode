//! Bounded HTTP transport for the local device-hub's serve-sim controls.
//!
//! Requests are restricted to the literal loopback listener and two fixed
//! API shapes. The bearer token is never put in a URL, and redirects are not
//! followed.

use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream};
use std::time::{Duration, Instant};

use base64::Engine;
use serde::{Deserialize, Serialize};
use url::Url;

const MAX_REQUEST_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 4 * 1024;
const MAX_RESPONSE_BYTES: usize = 128 * 1024;
const MAX_REPLY_BYTES: usize = 180 * 1024;
const MAX_TIMEOUT_MS: u64 = 30_000;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HttpRequest {
    url: String,
    method: String,
    token: String,
    #[serde(default)]
    body: Option<String>,
    timeout_ms: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HingeRequest {
    operation: String,
    url: String,
    token: String,
    angle: u16,
    timeout_ms: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
enum Request {
    Hinge(HingeRequest),
    Http(HttpRequest),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Reply {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'static str>,
}

/// Serve one local device-hub request from stdin.
pub fn serve() -> Result<(), String> {
    let mut input = Vec::with_capacity(4096);
    io::stdin()
        .take((MAX_REQUEST_BYTES + 1) as u64)
        .read_to_end(&mut input)
        .map_err(|_| "unable to read device-hub request".to_owned())?;
    let reply = if input.len() > MAX_REQUEST_BYTES {
        error("invalid-request")
    } else {
        match serde_json::from_slice::<Request>(&input) {
            Ok(Request::Http(request)) => perform_http(&request),
            Ok(Request::Hinge(request)) => perform_hinge(&request),
            Err(_) => error("invalid-request"),
        }
    };
    let mut output =
        serde_json::to_vec(&reply).map_err(|_| "unable to encode device-hub response")?;
    if output.len() > MAX_REPLY_BYTES {
        output = serde_json::to_vec(&error("response-too-large"))
            .map_err(|_| "unable to encode device-hub response")?;
    }
    output.push(b'\n');
    io::stdout()
        .write_all(&output)
        .and_then(|()| io::stdout().flush())
        .map_err(|_| "unable to write device-hub response".to_owned())
}

fn error(code: &'static str) -> Reply {
    Reply {
        ok: false,
        status: None,
        body_base64: None,
        message_base64: None,
        error: Some(code),
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Operation {
    Config,
    Start,
}

fn validate_request(request: &HttpRequest) -> Result<(Url, Duration, Operation), &'static str> {
    if request.url.len() > 4096
        || request.token.is_empty()
        || request.token.len() > 256
        || !request
            .token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
        || request.timeout_ms == 0
        || request.timeout_ms > MAX_TIMEOUT_MS
    {
        return Err("invalid-request");
    }
    let url = Url::parse(&request.url).map_err(|_| "invalid-request")?;
    if url.scheme() != "http"
        || !url.host().is_some_and(is_loopback_host)
        || url.username() != ""
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("invalid-request");
    }

    let operation = if url.path() == "/vendor/serve-sim/grid/api/start"
        && request.method == "POST"
        && request
            .body
            .as_deref()
            .is_some_and(|body| body.len() <= MAX_BODY_BYTES)
    {
        Operation::Start
    } else if request.method == "GET" && request.body.is_none() && valid_config_path(url.path()) {
        Operation::Config
    } else {
        return Err("invalid-request");
    };
    Ok((url, Duration::from_millis(request.timeout_ms), operation))
}

fn is_loopback_host(host: url::Host<&str>) -> bool {
    match host {
        url::Host::Ipv4(address) => address.is_loopback(),
        url::Host::Ipv6(address) => address.is_loopback(),
        url::Host::Domain(_) => false,
    }
}

fn valid_config_path(path: &str) -> bool {
    let mut segments = path.trim_start_matches('/').split('/');
    matches!(
        (segments.next(), segments.next(), segments.next(), segments.next(), segments.next(), segments.next()),
        (Some("vendor"), Some("serve-sim"), Some("helper"), Some(udid), Some("config"), None)
            if !udid.is_empty()
                && udid.len() <= 128
                && udid != "."
                && udid != ".."
                && udid.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    )
}

fn perform_http(request: &HttpRequest) -> Reply {
    let Ok((url, timeout, operation)) = validate_request(request) else {
        return error("invalid-request");
    };
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .proxy(None)
        .http_status_as_error(false)
        .max_redirects(0)
        .max_idle_connections(0)
        .user_agent("")
        .accept("*/*")
        .timeout_global(Some(timeout))
        .build()
        .into();

    let mut builder = ureq::http::Request::builder()
        .method(request.method.as_str())
        .uri(url.as_str())
        .header("authorization", format!("Bearer {}", request.token));
    if operation == Operation::Start {
        builder = builder.header("content-type", "application/json");
    }
    let response = match request.body.as_deref() {
        Some(body) => {
            let Ok(message) = builder.body(body.as_bytes().to_vec()) else {
                return error("invalid-request");
            };
            agent.run(message)
        }
        None => {
            let Ok(message) = builder.body(()) else {
                return error("invalid-request");
            };
            agent.run(message)
        }
    };
    let Ok(response) = response else {
        return error("request-failed");
    };
    let status = response.status().as_u16();
    if operation == Operation::Start || !(200..300).contains(&status) {
        if operation == Operation::Start {
            let mut body = Vec::with_capacity(1024);
            let mut response_body = response.into_body();
            if response_body
                .as_reader()
                .take((MAX_RESPONSE_BYTES + 1) as u64)
                .read_to_end(&mut body)
                .is_err()
                || body.len() > MAX_RESPONSE_BYTES
            {
                return error("response-too-large");
            }
        }
        return Reply {
            ok: true,
            status: Some(status),
            body_base64: None,
            message_base64: None,
            error: None,
        };
    }

    let mut body = Vec::with_capacity(1024);
    let mut response_body = response.into_body();
    if response_body
        .as_reader()
        .take((MAX_RESPONSE_BYTES + 1) as u64)
        .read_to_end(&mut body)
        .is_err()
    {
        return error("request-failed");
    }
    if body.len() > MAX_RESPONSE_BYTES {
        return error("response-too-large");
    }
    Reply {
        ok: true,
        status: Some(status),
        body_base64: Some(base64::engine::general_purpose::STANDARD.encode(body)),
        message_base64: None,
        error: None,
    }
}

/// Sets a simulator's hinge through the hub at `origin` and returns the
/// helper's answer.
#[cfg(target_os = "macos")]
pub(crate) fn set_hinge(
    origin: &str,
    token: &str,
    device: &str,
    angle: u16,
    timeout: Duration,
) -> Result<Vec<u8>, &'static str> {
    let request = HingeRequest {
        operation: "hinge".to_owned(),
        url: format!(
            "{}/vendor/serve-sim/helper/ws?device={device}",
            origin.replacen("http:", "ws:", 1)
        ),
        token: token.to_owned(),
        angle,
        timeout_ms: u64::try_from(timeout.as_millis()).map_err(|_| "invalid-request")?,
    };
    let (url, address, timeout, device) = validate_hinge_request(&request)?;
    websocket_hinge(&url, address, &request.token, &device, angle, timeout)
}

fn perform_hinge(request: &HingeRequest) -> Reply {
    let Ok((url, address, timeout, device)) = validate_hinge_request(request) else {
        return error("invalid-request");
    };
    match websocket_hinge(
        &url,
        address,
        &request.token,
        &device,
        request.angle,
        timeout,
    ) {
        Ok(message) => Reply {
            ok: true,
            status: None,
            body_base64: None,
            message_base64: Some(base64::engine::general_purpose::STANDARD.encode(message)),
            error: None,
        },
        Err(code) => error(code),
    }
}

fn validate_hinge_request(
    request: &HingeRequest,
) -> Result<(Url, SocketAddr, Duration, String), &'static str> {
    if request.operation != "hinge"
        || request.url.len() > 4096
        || request.token.is_empty()
        || request.token.len() > 256
        || !request
            .token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        || request.angle > 180
        || request.timeout_ms == 0
        || request.timeout_ms > MAX_TIMEOUT_MS
    {
        return Err("invalid-request");
    }
    let url = Url::parse(&request.url).map_err(|_| "invalid-request")?;
    if url.scheme() != "ws"
        || !url.host().is_some_and(is_loopback_host)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/vendor/serve-sim/helper/ws"
        || url.fragment().is_some()
    {
        return Err("invalid-request");
    }
    let mut pairs = url.query_pairs();
    let Some((name, device)) = pairs.next() else {
        return Err("invalid-request");
    };
    if name != "device"
        || pairs.next().is_some()
        || device.is_empty()
        || device.len() > 128
        || device == "."
        || device == ".."
        || !device
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
        || url.query() != Some(format!("device={device}").as_str())
    {
        return Err("invalid-request");
    }
    let device = device.into_owned();
    let address = match url.host().ok_or("invalid-request")? {
        url::Host::Ipv4(ip) if ip.is_loopback() => IpAddr::V4(ip),
        url::Host::Ipv6(ip) if ip.is_loopback() => IpAddr::V6(ip),
        _ => return Err("invalid-request"),
    };
    let port = url.port_or_known_default().ok_or("invalid-request")?;
    Ok((
        url,
        SocketAddr::new(address, port),
        Duration::from_millis(request.timeout_ms),
        device,
    ))
}

fn websocket_hinge(
    url: &Url,
    address: SocketAddr,
    token: &str,
    device: &str,
    angle: u16,
    timeout: Duration,
) -> Result<Vec<u8>, &'static str> {
    const MAX_WS_MESSAGE_BYTES: usize = 64 * 1024;
    const MAX_WS_HANDSHAKE_BYTES: usize = 16 * 1024;
    const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

    let deadline = Instant::now()
        .checked_add(timeout)
        .ok_or("invalid-request")?;
    let remaining = || {
        deadline
            .checked_duration_since(Instant::now())
            .filter(|duration| !duration.is_zero())
            .ok_or("timeout")
    };
    let mut stream = TcpStream::connect_timeout(&address, remaining()?)
        .map_err(|error| classify_io_error(&error, "connect-failed"))?;
    stream
        .set_read_timeout(Some(remaining()?))
        .map_err(|_| "connect-failed")?;
    stream
        .set_write_timeout(Some(remaining()?))
        .map_err(|_| "connect-failed")?;

    let mut nonce = [0u8; 16];
    getrandom::fill(&mut nonce).map_err(|_| "handshake-failed")?;
    let key = base64::engine::general_purpose::STANDARD.encode(nonce);
    let expected_accept = base64::engine::general_purpose::STANDARD.encode(
        aws_lc_rs::digest::digest(
            &aws_lc_rs::digest::SHA1_FOR_LEGACY_USE_ONLY,
            format!("{key}{WS_GUID}").as_bytes(),
        )
        .as_ref(),
    );
    let authority = format!(
        "{}:{}",
        url.host_str().ok_or("invalid-request")?,
        address.port()
    );
    let target = format!("{}?device={device}", url.path());
    write!(
        stream,
        "GET {target} HTTP/1.1\r\nHost: {authority}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer {token}\r\n\r\n"
    )
    .map_err(|error| classify_io_error(&error, "handshake-failed"))?;

    let mut reader = BufReader::with_capacity(2048, stream);
    let headers = read_handshake_headers(&mut reader, deadline, MAX_WS_HANDSHAKE_BYTES)?;
    validate_websocket_handshake(&headers, &expected_accept)?;

    let request_body = serde_json::to_vec(&HingeCommand { angle }).map_err(|_| "send-failed")?;
    let mut message = Vec::with_capacity(request_body.len() + 1);
    message.push(0x0f);
    message.extend_from_slice(&request_body);
    if message.len() > MAX_WS_MESSAGE_BYTES {
        return Err("send-failed");
    }
    write_client_frame(reader.get_mut(), 0x2, &message, deadline)?;

    let mut fragment_kind = None;
    let mut fragment_bytes = 0usize;
    let mut fragments = Vec::new();
    loop {
        let (fin, opcode, payload) =
            read_server_frame(&mut reader, deadline, MAX_WS_MESSAGE_BYTES)?;
        match opcode {
            0x8 => {
                let close_payload = &payload[..payload.len().min(125)];
                let _ = write_client_frame(reader.get_mut(), 0x8, close_payload, deadline);
                return Err("closed");
            }
            0x9 => {
                write_client_frame(reader.get_mut(), 0xA, &payload, deadline)?;
            }
            0xA => {}
            0x1 | 0x2 => {
                if fragment_kind.is_some() {
                    return Err("invalid-response");
                }
                fragment_kind = Some(opcode);
                fragment_bytes = payload.len();
                if fragment_bytes > MAX_WS_MESSAGE_BYTES {
                    return Err("invalid-response");
                }
                if opcode == 0x2 {
                    fragments.extend_from_slice(&payload);
                }
                if fin {
                    if opcode == 0x2 && fragments.first() == Some(&0x8f) {
                        return Ok(fragments);
                    }
                    fragment_kind = None;
                    fragment_bytes = 0;
                    fragments.clear();
                }
            }
            0x0 => {
                let Some(kind) = fragment_kind else {
                    return Err("invalid-response");
                };
                fragment_bytes = fragment_bytes
                    .checked_add(payload.len())
                    .filter(|length| *length <= MAX_WS_MESSAGE_BYTES)
                    .ok_or("invalid-response")?;
                if kind == 0x2 {
                    fragments.extend_from_slice(&payload);
                }
                if fin {
                    if kind == 0x2 && fragments.first() == Some(&0x8f) {
                        return Ok(fragments);
                    }
                    fragment_kind = None;
                    fragment_bytes = 0;
                    fragments.clear();
                }
            }
            _ => return Err("invalid-response"),
        }
    }
}

#[derive(Serialize)]
struct HingeCommand {
    angle: u16,
}

pub(crate) fn classify_io_error(error: &io::Error, fallback: &'static str) -> &'static str {
    if matches!(
        error.kind(),
        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
    ) {
        "timeout"
    } else {
        fallback
    }
}

pub(crate) fn read_handshake_headers(
    reader: &mut BufReader<TcpStream>,
    deadline: Instant,
    max_bytes: usize,
) -> Result<Vec<u8>, &'static str> {
    let mut headers = Vec::with_capacity(1024);
    loop {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .filter(|duration| !duration.is_zero())
            .ok_or("timeout")?;
        reader
            .get_ref()
            .set_read_timeout(Some(remaining))
            .map_err(|_| "handshake-failed")?;
        let available = reader
            .fill_buf()
            .map_err(|error| classify_io_error(&error, "handshake-failed"))?;
        if available.is_empty() {
            return Err("handshake-failed");
        }
        let room = max_bytes.saturating_sub(headers.len());
        if room == 0 {
            return Err("handshake-failed");
        }
        let inspect = &available[..available.len().min(room)];
        let overlap = headers.len().min(3);
        let mut scan = Vec::with_capacity(overlap + inspect.len());
        scan.extend_from_slice(&headers[headers.len() - overlap..]);
        scan.extend_from_slice(inspect);
        if let Some(position) = scan.windows(4).position(|window| window == b"\r\n\r\n") {
            let consumed = position + 4 - overlap;
            headers.extend_from_slice(&available[..consumed]);
            reader.consume(consumed);
            return Ok(headers);
        }
        let consumed = inspect.len();
        headers.extend_from_slice(inspect);
        reader.consume(consumed);
    }
}

pub(crate) fn validate_websocket_handshake(
    headers: &[u8],
    expected_accept: &str,
) -> Result<(), &'static str> {
    let mut parsed_headers = [httparse::EMPTY_HEADER; 64];
    let mut response = httparse::Response::new(&mut parsed_headers);
    match response.parse(headers) {
        Ok(httparse::Status::Complete(parsed)) if parsed == headers.len() => {}
        _ => return Err("handshake-failed"),
    }
    if response.code != Some(101) || response.version != Some(1) {
        return Err("handshake-failed");
    }
    let mut upgrade = false;
    let mut connection = false;
    let mut accept = None;
    let mut saw_accept = false;
    for header in response.headers {
        if header.name.eq_ignore_ascii_case("upgrade") {
            upgrade = header
                .value
                .split(|byte| *byte == b',')
                .any(|value| value.trim_ascii().eq_ignore_ascii_case(b"websocket"));
        } else if header.name.eq_ignore_ascii_case("connection") {
            connection = header
                .value
                .split(|byte| *byte == b',')
                .any(|value| value.trim_ascii().eq_ignore_ascii_case(b"upgrade"));
        } else if header.name.eq_ignore_ascii_case("sec-websocket-accept") {
            if saw_accept {
                return Err("handshake-failed");
            }
            saw_accept = true;
            accept = Some(header.value);
        } else if header.name.eq_ignore_ascii_case("sec-websocket-extensions")
            || header.name.eq_ignore_ascii_case("sec-websocket-protocol")
        {
            return Err("handshake-failed");
        }
    }
    if !upgrade || !connection || accept != Some(expected_accept.as_bytes()) {
        return Err("handshake-failed");
    }
    Ok(())
}

pub(crate) fn write_client_frame(
    stream: &mut TcpStream,
    opcode: u8,
    payload: &[u8],
    deadline: Instant,
) -> Result<(), &'static str> {
    if payload.len() > 125 && opcode >= 0x8 {
        return Err("send-failed");
    }
    let remaining = deadline
        .checked_duration_since(Instant::now())
        .filter(|duration| !duration.is_zero())
        .ok_or("timeout")?;
    stream
        .set_write_timeout(Some(remaining))
        .map_err(|_| "send-failed")?;
    let mut mask = [0u8; 4];
    getrandom::fill(&mut mask).map_err(|_| "send-failed")?;
    let mut header = Vec::with_capacity(14);
    header.push(0x80 | (opcode & 0x0f));
    match payload.len() {
        length @ 0..=125 => header.push(0x80 | length as u8),
        length @ 126..=65535 => {
            header.push(0x80 | 126);
            header.extend_from_slice(&(length as u16).to_be_bytes());
        }
        length => {
            header.push(0x80 | 127);
            header.extend_from_slice(&(length as u64).to_be_bytes());
        }
    }
    header.extend_from_slice(&mask);
    stream
        .write_all(&header)
        .map_err(|error| classify_io_error(&error, "send-failed"))?;
    let mut masked = Vec::with_capacity(payload.len());
    masked.extend(
        payload
            .iter()
            .enumerate()
            .map(|(index, byte)| *byte ^ mask[index & 3]),
    );
    stream
        .write_all(&masked)
        .map_err(|error| classify_io_error(&error, "send-failed"))
}

pub(crate) fn read_server_frame(
    reader: &mut BufReader<TcpStream>,
    deadline: Instant,
    max_payload: usize,
) -> Result<(bool, u8, Vec<u8>), &'static str> {
    let first = read_frame_byte(reader, deadline)?;
    let second = read_frame_byte(reader, deadline)?;
    let fin = first & 0x80 != 0;
    let opcode = first & 0x0f;
    if first & 0x70 != 0 || second & 0x80 != 0 {
        return Err("invalid-response");
    }
    let mut payload_length = u64::from(second & 0x7f);
    match payload_length {
        126 => {
            let mut length = [0; 2];
            read_exact_with_deadline(reader, &mut length, deadline)?;
            payload_length = u64::from(u16::from_be_bytes(length));
        }
        127 => {
            let mut length = [0; 8];
            read_exact_with_deadline(reader, &mut length, deadline)?;
            let value = u64::from_be_bytes(length);
            if value & (1 << 63) != 0 {
                return Err("invalid-response");
            }
            payload_length = value;
        }
        _ => {}
    }
    if payload_length > max_payload as u64 || (opcode >= 0x8 && (!fin || payload_length > 125)) {
        return Err("invalid-response");
    }
    let mut payload = vec![0; payload_length as usize];
    read_exact_with_deadline(reader, &mut payload, deadline)?;
    Ok((fin, opcode, payload))
}

fn read_frame_byte(
    reader: &mut BufReader<TcpStream>,
    deadline: Instant,
) -> Result<u8, &'static str> {
    let mut byte = [0; 1];
    read_exact_with_deadline(reader, &mut byte, deadline)?;
    Ok(byte[0])
}

fn read_exact_with_deadline(
    reader: &mut BufReader<TcpStream>,
    target: &mut [u8],
    deadline: Instant,
) -> Result<(), &'static str> {
    let remaining = deadline
        .checked_duration_since(Instant::now())
        .filter(|duration| !duration.is_zero())
        .ok_or("timeout")?;
    reader
        .get_ref()
        .set_read_timeout(Some(remaining))
        .map_err(|_| "invalid-response")?;
    reader
        .read_exact(target)
        .map_err(|error| classify_io_error(&error, "closed"))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;
    use crate::http_fixture::fixture;

    #[test]
    fn limits_requests_to_the_local_serve_sim_apis() {
        let base = "http://127.0.0.1:8123";
        let request = |url: String, method: &str, body: Option<&str>| HttpRequest {
            url,
            method: method.into(),
            token: "fixture-token".into(),
            body: body.map(str::to_owned),
            timeout_ms: 1_000,
        };
        assert!(
            validate_request(&request(
                format!("{base}/vendor/serve-sim/grid/api/start"),
                "POST",
                Some("{\"udid\":\"UDID-1\"}"),
            ))
            .is_ok()
        );
        assert!(
            validate_request(&request(
                format!("{base}/vendor/serve-sim/helper/UDID-1/config"),
                "GET",
                None,
            ))
            .is_ok()
        );
        for (url, method, body) in [
            (
                "http://192.0.2.1/vendor/serve-sim/grid/api/start",
                "POST",
                Some("{}"),
            ),
            (
                "http://localhost/vendor/serve-sim/grid/api/start",
                "POST",
                Some("{}"),
            ),
            (
                "http://127.0.0.1/vendor/serve-sim/grid/api/stop",
                "POST",
                Some("{}"),
            ),
            (
                "http://127.0.0.1/vendor/serve-sim/helper/../config",
                "GET",
                None,
            ),
            (
                "http://127.0.0.1/vendor/serve-sim/helper/UDID-1/config?token=x",
                "GET",
                None,
            ),
        ] {
            assert!(validate_request(&request(url.into(), method, body)).is_err());
        }

        let hinge = HingeRequest {
            operation: "hinge".into(),
            url: "ws://127.0.0.1:8123/vendor/serve-sim/helper/ws?device=UDID-1".into(),
            token: "fixture-token".into(),
            angle: 90,
            timeout_ms: 15_000,
        };
        assert!(validate_hinge_request(&hinge).is_ok());
        for url in [
            "ws://remote.example/vendor/serve-sim/helper/ws?device=UDID-1",
            "ws://127.0.0.1/vendor/other/ws?device=UDID-1",
            "wss://127.0.0.1/vendor/serve-sim/helper/ws?device=UDID-1",
            "ws://127.0.0.1/vendor/serve-sim/helper/ws?device=UDID-1&token=leak",
        ] {
            let request = HingeRequest {
                url: url.into(),
                ..hinge.clone()
            };
            assert!(validate_hinge_request(&request).is_err());
        }
    }

    #[test]
    fn synthetic_config_fixture_returns_bounded_json() {
        let url = format!(
            "{}/vendor/serve-sim/helper/UDID-1/config",
            fixture(200, "", br#"{"width":0}"#)
        );
        let reply = perform_http(&HttpRequest {
            url,
            method: "GET".into(),
            token: "fixture-token".into(),
            body: None,
            timeout_ms: 1_000,
        });
        assert!(reply.ok);
        assert_eq!(reply.status, Some(200));
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(reply.body_base64.unwrap())
                .unwrap(),
            br#"{"width":0}"#
        );
    }

    #[test]
    fn synthetic_start_fixture_returns_status_only_and_does_not_follow_redirects() {
        let url = format!(
            "{}/vendor/serve-sim/grid/api/start",
            fixture(302, "Location: http://127.0.0.1:9/steal\r\n", b"detail")
        );
        let reply = perform_http(&HttpRequest {
            url,
            method: "POST".into(),
            token: "fixture-token".into(),
            body: Some("{\"udid\":\"UDID-1\"}".into()),
            timeout_ms: 1_000,
        });
        assert!(reply.ok);
        assert_eq!(reply.status, Some(302));
        assert!(reply.body_base64.is_none());
    }
}
