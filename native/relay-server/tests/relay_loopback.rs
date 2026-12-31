//! Loopback integration tests: a real TCP relay, a host control client that
//! speaks the framed protocol, and raw HTTP/WebSocket visitor clients.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::thread;
use std::time::Duration;

use poracode_relay::{Relay, RelayConfig, RelayHandle};
use serde_json::{Value, json};

const WAIT: Duration = Duration::from_secs(5);

fn start_relay(config: RelaxedConfig) -> RelayHandle {
    let mut relay_config = RelayConfig {
        host: "127.0.0.1".to_owned(),
        port: 0,
        ..RelayConfig::default()
    };
    if let Some(max_body) = config.max_body {
        relay_config.max_body_bytes = max_body;
    }
    if let Some(limit) = config.max_websocket_payload {
        relay_config.max_websocket_payload_bytes = Some(limit);
    }
    if let Some(limit) = config.max_websocket_outbound {
        relay_config.max_websocket_outbound_buffer_bytes = Some(limit);
    }
    if let Some(timeout) = config.request_timeout {
        relay_config.request_timeout = timeout;
    }
    if let Some(forward_base_url) = config.forward_base_url {
        relay_config.forward_base_url = Some(forward_base_url);
    }
    Relay::start(relay_config).unwrap()
}

#[derive(Default)]
struct RelaxedConfig {
    max_body: Option<usize>,
    max_websocket_payload: Option<usize>,
    max_websocket_outbound: Option<usize>,
    request_timeout: Option<Duration>,
    forward_base_url: Option<String>,
}

fn address(relay: &RelayHandle) -> SocketAddr {
    relay.local_addr()
}

// --- Minimal buffered socket -------------------------------------------------

struct Buffered {
    stream: TcpStream,
    buffer: Vec<u8>,
    position: usize,
}

impl Buffered {
    fn new(stream: TcpStream) -> Self {
        let _ = stream.set_read_timeout(Some(WAIT));
        let _ = stream.set_write_timeout(Some(WAIT));
        Self {
            stream,
            buffer: Vec::new(),
            position: 0,
        }
    }

    fn connect(address: SocketAddr) -> Self {
        Self::new(TcpStream::connect(address).unwrap())
    }

    fn write_all(&mut self, bytes: &[u8]) {
        self.stream.write_all(bytes).unwrap();
        self.stream.flush().unwrap();
    }

    fn fill(&mut self) -> bool {
        if self.position < self.buffer.len() {
            return true;
        }
        self.buffer.clear();
        self.position = 0;
        let mut chunk = [0u8; 8192];
        match self.stream.read(&mut chunk) {
            Ok(0) | Err(_) => false,
            Ok(read) => {
                self.buffer.extend_from_slice(&chunk[..read]);
                true
            }
        }
    }

    fn read_exact(&mut self, mut out: &mut [u8]) {
        while !out.is_empty() {
            assert!(self.fill(), "socket closed while reading");
            let take = (self.buffer.len() - self.position).min(out.len());
            out[..take].copy_from_slice(&self.buffer[self.position..self.position + take]);
            self.position += take;
            out = &mut out[take..];
        }
    }

    fn read_until(&mut self, needle: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        loop {
            assert!(self.fill(), "socket closed while reading to delimiter");
            while self.position < self.buffer.len() {
                let byte = self.buffer[self.position];
                self.position += 1;
                out.push(byte);
                if out.ends_with(needle) {
                    return out;
                }
            }
        }
    }

    fn read_to_end(&mut self) -> Vec<u8> {
        let mut out = if self.position < self.buffer.len() {
            self.buffer[self.position..].to_vec()
        } else {
            Vec::new()
        };
        self.buffer.clear();
        self.position = 0;
        self.stream.read_to_end(&mut out).unwrap();
        out
    }
}

// --- WebSocket test client ---------------------------------------------------

#[derive(Debug)]
enum TestMessage {
    Text(String),
    Binary(Vec<u8>),
    Close(Option<u16>),
    Ping,
}

struct WsClient {
    buffered: Buffered,
}

impl WsClient {
    fn connect(address: SocketAddr, path: &str, headers: &[(&str, &str)]) -> Self {
        Self::connect_authority(address, &address.to_string(), path, headers)
    }

    fn connect_authority(
        address: SocketAddr,
        authority: &str,
        path: &str,
        headers: &[(&str, &str)],
    ) -> Self {
        let mut buffered = Buffered::connect(address);
        let mut request = format!(
            "GET {path} HTTP/1.1\r\nHost: {authority}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n"
        );
        for (name, value) in headers {
            request.push_str(name);
            request.push_str(": ");
            request.push_str(value);
            request.push_str("\r\n");
        }
        request.push_str("\r\n");
        buffered.write_all(request.as_bytes());
        let head = buffered.read_until(b"\r\n\r\n");
        let text = String::from_utf8_lossy(&head);
        assert!(
            text.starts_with("HTTP/1.1 101"),
            "expected a 101 upgrade, got {text}"
        );
        Self { buffered }
    }

    fn send_frame(&mut self, opcode: u8, payload: &[u8]) {
        let mut frame = Vec::with_capacity(payload.len() + 14);
        frame.push(0x80 | opcode);
        if payload.len() < 126 {
            frame.push(0x80 | payload.len() as u8);
        } else if payload.len() <= u16::MAX as usize {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
        } else {
            frame.push(0x80 | 127);
            frame.extend_from_slice(&(payload.len() as u64).to_be_bytes());
        }
        let mask = [0x12u8, 0x34, 0x56, 0x78];
        frame.extend_from_slice(&mask);
        frame.extend(
            payload
                .iter()
                .enumerate()
                .map(|(index, byte)| byte ^ mask[index % 4]),
        );
        self.buffered.write_all(&frame);
    }

    fn send_text(&mut self, text: &str) {
        self.send_frame(0x1, text.as_bytes());
    }

    fn send_binary(&mut self, bytes: &[u8]) {
        self.send_frame(0x2, bytes);
    }

    fn send_close(&mut self, code: u16) {
        self.send_frame(0x8, &code.to_be_bytes());
    }

    fn read_message(&mut self) -> TestMessage {
        loop {
            let mut head = [0u8; 2];
            self.buffered.read_exact(&mut head);
            assert_eq!(head[0] & 0x70, 0, "server frame must not set RSV bits");
            let fin = head[0] & 0x80 != 0;
            assert!(
                fin,
                "test client expects unfragmented server frames (head={head:?})"
            );
            let opcode = head[0] & 0x0f;
            let masked = head[1] & 0x80 != 0;
            assert!(!masked, "server frames must be unmasked");
            let mut length = u64::from(head[1] & 0x7f);
            if length == 126 {
                let mut extended = [0u8; 2];
                self.buffered.read_exact(&mut extended);
                length = u64::from(u16::from_be_bytes(extended));
            } else if length == 127 {
                let mut extended = [0u8; 8];
                self.buffered.read_exact(&mut extended);
                length = u64::from_be_bytes(extended);
            }
            let mut payload = vec![0u8; usize::try_from(length).unwrap()];
            self.buffered.read_exact(&mut payload);
            match opcode {
                0x1 => return TestMessage::Text(String::from_utf8(payload).unwrap()),
                0x2 => return TestMessage::Binary(payload),
                0x8 => {
                    let code =
                        (payload.len() >= 2).then(|| u16::from_be_bytes([payload[0], payload[1]]));
                    return TestMessage::Close(code);
                }
                0x9 => {
                    // Echo pings so heartbeat liveness never expires.
                    self.send_frame(0xA, &payload);
                    return TestMessage::Ping;
                }
                0xA => continue,
                other => panic!("unexpected server opcode {other}"),
            }
        }
    }

    fn read_json(&mut self) -> Value {
        match self.read_message() {
            TestMessage::Text(text) => serde_json::from_str(&text).unwrap(),
            other => panic!("expected a text frame, got {other:?}"),
        }
    }
}

// --- HTTP helpers ------------------------------------------------------------

struct HttpResponse {
    status: u16,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

fn request_bytes(address: SocketAddr, raw: &[u8]) -> HttpResponse {
    let mut stream = Buffered::connect(address);
    stream.write_all(raw);
    let bytes = stream.read_to_end();
    parse_response(&bytes)
}

fn parse_response(bytes: &[u8]) -> HttpResponse {
    let header_end = bytes
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .expect("response has no header terminator");
    let head = String::from_utf8_lossy(&bytes[..header_end]);
    let mut lines = head.split("\r\n");
    let status_line = lines.next().unwrap();
    let status = status_line
        .split(' ')
        .nth(1)
        .and_then(|value| value.parse::<u16>().ok())
        .expect("response has no status code");
    let mut headers = BTreeMap::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            let name = name.trim().to_ascii_lowercase();
            let value = value.trim().to_owned();
            headers
                .entry(name)
                .and_modify(|existing: &mut String| {
                    existing.push_str(", ");
                    existing.push_str(&value);
                })
                .or_insert(value);
        }
    }
    let raw_body = &bytes[header_end + 4..];
    let body = if headers
        .get("transfer-encoding")
        .is_some_and(|value| value.eq_ignore_ascii_case("chunked"))
    {
        decode_chunked(raw_body)
    } else {
        raw_body.to_vec()
    };
    HttpResponse {
        status,
        headers,
        body,
    }
}

fn decode_chunked(mut bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    loop {
        let line_end = bytes
            .windows(2)
            .position(|window| window == b"\r\n")
            .expect("chunk size line");
        let line = String::from_utf8_lossy(&bytes[..line_end]);
        let size_text = line.split(';').next().unwrap().trim();
        let size = usize::from_str_radix(size_text, 16).expect("chunk size");
        bytes = &bytes[line_end + 2..];
        if size == 0 {
            return out;
        }
        out.extend_from_slice(&bytes[..size]);
        bytes = &bytes[size + 2..];
    }
}

fn register_host(address: SocketAddr, server_id: &str, secret: &str) -> (WsClient, Value) {
    register_host_with_origin(address, server_id, secret, None)
}

fn register_host_with_origin(
    address: SocketAddr,
    server_id: &str,
    secret: &str,
    origin_secret: Option<&str>,
) -> (WsClient, Value) {
    let mut host = WsClient::connect(address, "/host", &[]);
    let mut frame = json!({
        "t": "register",
        "protocolVersion": 3,
        "serverId": server_id,
        "secret": secret,
    });
    if let Some(origin_secret) = origin_secret {
        frame["originSecret"] = json!(origin_secret);
    }
    host.send_text(&frame.to_string());
    let registered = host.read_json();
    (host, registered)
}

fn ws_close_frame(id: &str, reason: Option<&str>) -> String {
    let mut frame = json!({"t": "ws-close", "id": id});
    if let Some(reason) = reason {
        frame["reason"] = json!(reason);
    }
    frame.to_string()
}

fn binary_envelope(id: &str, payload: &[u8]) -> Vec<u8> {
    let mut frame = Vec::new();
    frame.push(1);
    frame.extend_from_slice(&(id.len() as u16).to_be_bytes());
    frame.extend_from_slice(id.as_bytes());
    frame.extend_from_slice(payload);
    frame
}

fn decode_envelope(frame: &[u8]) -> (String, Vec<u8>) {
    assert_eq!(frame[0], 1);
    let length = usize::from(u16::from_be_bytes([frame[1], frame[2]]));
    let id = String::from_utf8(frame[3..3 + length].to_vec()).unwrap();
    (id, frame[3 + length..].to_vec())
}

// --- Tests -------------------------------------------------------------------

#[test]
fn healthz_and_unknown_paths() {
    let relay = start_relay(RelaxedConfig::default());
    let response = request_bytes(
        address(&relay),
        b"GET /healthz HTTP/1.1\r\nHost: relay\r\n\r\n",
    );
    assert_eq!(response.status, 200);
    assert_eq!(response.body, b"ok");
    let missing = request_bytes(
        address(&relay),
        b"GET /nope HTTP/1.1\r\nHost: relay\r\n\r\n",
    );
    assert_eq!(missing.status, 404);
    assert_eq!(missing.body, b"not found");
}

#[test]
fn host_registers_with_public_url_and_streaming_capability() {
    let relay = start_relay(RelaxedConfig::default());
    let (mut host, registered) = register_host(address(&relay), "srv", "secret");
    assert_eq!(registered["t"], "registered");
    assert_eq!(registered["serverId"], "srv");
    assert_eq!(registered["httpStreaming"], true);
    assert_eq!(
        registered["publicUrl"],
        format!("http://127.0.0.1:{}/s/srv/", relay.local_addr().port())
    );
    // A second live connection for a different secret is rejected.
    let mut intruder = WsClient::connect(address(&relay), "/host", &[]);
    intruder.send_text(
        &json!({
            "t": "register",
            "protocolVersion": 3,
            "serverId": "srv",
            "secret": "wrong",
        })
        .to_string(),
    );
    match intruder.read_message() {
        TestMessage::Close(Some(1008)) => {}
        other => panic!("expected an auth close, got {other:?}"),
    }
    // The original host is still registered and serving.
    host.send_text(&json!({"t": "req-error", "id": "unknown", "message": "x"}).to_string());
}

#[test]
fn http_requests_are_proxied_with_headers_cookies_and_body() {
    let relay = start_relay(RelaxedConfig::default());
    let (mut host, _) = register_host(address(&relay), "srv", "secret");
    let mut visitor = Buffered::connect(address(&relay));
    visitor.write_all(
        b"GET /s/srv/api/hello?x=1 HTTP/1.1\r\nHost: relay\r\nX-Test: abc\r\nCookie: lc_relay=routing; keep=1\r\n\r\n",
    );
    let request = host.read_json();
    assert_eq!(request["t"], "req");
    assert_eq!(request["method"], "GET");
    assert_eq!(request["path"], "/api/hello?x=1");
    assert_eq!(request["headers"]["x-test"], "abc");
    assert_eq!(request["headers"]["cookie"], "keep=1");
    assert!(request["clientId"].as_str().unwrap().len() >= 8);
    let id = request["id"].as_str().unwrap().to_owned();
    host.send_text(
        &json!({
            "t": "res",
            "id": id,
            "status": 201,
            "headers": {"content-type": "text/plain", "x-origin": "yes"},
            "setCookies": ["a=1", "b=2"],
            "body": base64(b"created"),
        })
        .to_string(),
    );
    let response = parse_response(&visitor.read_to_end());
    assert_eq!(response.status, 201);
    assert_eq!(response.body, b"created");
    assert_eq!(response.headers.get("x-origin").unwrap(), "yes");
    let set_cookie = response.headers.get("set-cookie").unwrap();
    assert!(set_cookie.contains("a=1") && set_cookie.contains("b=2"));
}

#[test]
fn streaming_responses_reach_the_visitor_chunked() {
    let relay = start_relay(RelaxedConfig::default());
    let (mut host, _) = register_host(address(&relay), "srv", "secret");
    let mut visitor = Buffered::connect(address(&relay));
    visitor.write_all(b"GET /s/srv/stream HTTP/1.1\r\nHost: relay\r\n\r\n");
    let request = host.read_json();
    let id = request["id"].as_str().unwrap().to_owned();
    host.send_text(
        &json!({
            "t": "res-open", "id": id, "status": 200,
            "headers": {"content-type": "text/plain"},
        })
        .to_string(),
    );
    host.send_text(&json!({"t": "res-chunk", "id": id, "body": base64(b"hello ")}).to_string());
    // The visitor must receive data while the host response is still open.
    let mut wire = visitor.read_until(b"\r\nhello \r\n");
    host.send_text(&json!({"t": "res-chunk", "id": id, "body": base64(b"world")}).to_string());
    host.send_text(&json!({"t": "res-end", "id": id}).to_string());
    wire.extend(visitor.read_to_end());
    let response = parse_response(&wire);
    assert_eq!(response.status, 200);
    assert_eq!(response.body, b"hello world");
    assert_eq!(
        response.headers.get("transfer-encoding").unwrap(),
        "chunked"
    );
}

#[test]
fn websocket_channels_forward_text_and_binary_both_ways() {
    let relay = start_relay(RelaxedConfig::default());
    let (mut host, _) = register_host(address(&relay), "srv", "secret");
    let mut visitor = WsClient::connect(
        address(&relay),
        "/s/srv/ws?ticket=t",
        &[("Cookie", "lc_relay=routing; keep=1")],
    );
    let open = host.read_json();
    assert_eq!(open["t"], "ws-open");
    assert_eq!(open["path"], "/ws?ticket=t");
    assert_eq!(open["cookie"], "keep=1");
    let id = open["id"].as_str().unwrap().to_owned();

    host.send_text(&json!({"t": "ws-data", "id": id, "data": "from-host"}).to_string());
    match visitor.read_message() {
        TestMessage::Text(text) => assert_eq!(text, "from-host"),
        other => panic!("expected host text, got {other:?}"),
    }

    let binary_payload = [0u8, 159, 146, 150, 255];
    host.send_frame(0x2, &binary_envelope(&id, &binary_payload));
    match visitor.read_message() {
        TestMessage::Binary(bytes) => assert_eq!(bytes, binary_payload),
        other => panic!("expected host binary, got {other:?}"),
    }

    visitor.send_text("from-visitor");
    let forwarded = host.read_json();
    assert_eq!(forwarded["t"], "ws-data");
    assert_eq!(forwarded["id"], id);
    assert_eq!(forwarded["data"], "from-visitor");

    visitor.send_binary(&binary_payload);
    let forwarded = host.read_message();
    let TestMessage::Binary(frame) = forwarded else {
        panic!("expected a binary control frame")
    };
    let (channel, payload) = decode_envelope(&frame);
    assert_eq!(channel, id);
    assert_eq!(payload, binary_payload);

    host.send_text(&ws_close_frame(&id, None));
    match visitor.read_message() {
        TestMessage::Close(_) => {}
        other => panic!("expected a close frame, got {other:?}"),
    }
}

#[test]
fn websocket_close_only_removes_the_sending_hosts_channel() {
    let relay = start_relay(RelaxedConfig::default());
    let addr = address(&relay);
    let (mut owner, _) = register_host(addr, "owner", "first");
    let (mut other, _) = register_host(addr, "other", "second");
    let mut visitor = WsClient::connect(addr, "/s/owner/ws", &[]);
    let mut other_visitor = WsClient::connect(addr, "/s/other/ws", &[]);
    let open = owner.read_json();
    let id = open["id"].as_str().unwrap();
    let other_open = other.read_json();
    let other_id = other_open["id"].as_str().unwrap();

    owner.send_text(&json!({"t":"ws-data", "id":id, "data":"before"}).to_string());
    assert!(matches!(visitor.read_message(), TestMessage::Text(text) if text == "before"));

    other.send_text(&ws_close_frame(id, None));
    // Both closes travel on the same control socket. Seeing the second close
    // proves the relay processed the first before we check the owner's route.
    other.send_text(&ws_close_frame(other_id, None));
    assert!(matches!(
        other_visitor.read_message(),
        TestMessage::Close(None)
    ));

    owner.send_text(&json!({"t":"ws-data", "id":id, "data":"after"}).to_string());
    assert!(matches!(visitor.read_message(), TestMessage::Text(text) if text == "after"));
    visitor.send_text("reply");
    assert_eq!(
        owner.read_json(),
        json!({"t":"ws-data", "id":id, "data":"reply"})
    );

    owner.send_text(&ws_close_frame(id, Some("payload too large")));
    assert!(matches!(
        visitor.read_message(),
        TestMessage::Close(Some(1009))
    ));
}

#[test]
fn visitor_websocket_close_notifies_the_host() {
    let relay = start_relay(RelaxedConfig::default());
    let (mut host, _) = register_host(address(&relay), "srv", "secret");
    let mut visitor = WsClient::connect(address(&relay), "/s/srv/ws", &[]);
    let open = host.read_json();
    let id = open["id"].as_str().unwrap().to_owned();
    visitor.send_close(1000);
    let closed = host.read_json();
    assert_eq!(closed["t"], "ws-close");
    assert_eq!(closed["id"], id);
}

#[test]
fn host_disconnect_fails_pending_requests() {
    let relay = start_relay(RelaxedConfig::default());
    let (mut host, _) = register_host(address(&relay), "srv", "secret");
    let mut visitor = Buffered::connect(address(&relay));
    visitor.write_all(b"GET /s/srv/slow HTTP/1.1\r\nHost: relay\r\n\r\n");
    let _request = host.read_json();
    drop(host);
    let response = parse_response(&visitor.read_to_end());
    assert_eq!(response.status, 502);
    assert_eq!(response.body, b"Host disconnected.");
}

#[test]
fn visitor_disconnect_cancels_the_host_request_before_the_deadline() {
    let relay = start_relay(RelaxedConfig {
        request_timeout: Some(Duration::from_secs(30)),
        ..RelaxedConfig::default()
    });
    let (mut host, _) = register_host(address(&relay), "srv", "secret");
    let mut visitor = Buffered::connect(address(&relay));
    visitor.write_all(b"GET /s/srv/slow HTTP/1.1\r\nHost: relay\r\n\r\n");
    let request = host.read_json();
    assert_eq!(request["t"], "req");
    let id = request["id"].as_str().unwrap().to_owned();
    let disconnected = std::time::Instant::now();
    drop(visitor);
    let cancel = host.read_json();
    let elapsed = disconnected.elapsed();
    assert_eq!(cancel["t"], "req-cancel");
    assert_eq!(cancel["id"], id);
    assert!(
        elapsed < Duration::from_millis(500),
        "req-cancel took {elapsed:?}, expected well under the 30s deadline"
    );
}

#[test]
fn forward_origin_registration_routes_child_hostname_http_requests() {
    let relay = start_relay(RelaxedConfig {
        forward_base_url: Some("https://forward.test".to_owned()),
        ..RelaxedConfig::default()
    });
    let origin_secret = base64url(&[7u8; 32]);
    let (mut host, registered) =
        register_host_with_origin(address(&relay), "srv", "secret", Some(&origin_secret));
    assert_eq!(
        registered["forwardOrigin"]["baseUrl"],
        "https://forward.test"
    );
    let owner = registered["forwardOrigin"]["ownerId"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(owner.len(), 24);
    assert!(
        owner
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    );
    let forward_id = "01234567-89ab-4cde-8f01-23456789abcd";
    let label = format!("f-{owner}-{}", forward_id.replace('-', ""));
    let authority = format!("{label}.forward.test");
    let origin = format!("https://{authority}");

    let mut visitor = Buffered::connect(address(&relay));
    let request = format!("GET /api/data?x=1 HTTP/1.1\r\nHost: {authority}\r\n\r\n");
    visitor.write_all(request.as_bytes());
    let forwarded = host.read_json();
    assert_eq!(forwarded["t"], "req");
    assert_eq!(forwarded["method"], "GET");
    assert_eq!(forwarded["path"], "/api/data?x=1");
    assert_eq!(forwarded["forward"]["forwardId"], forward_id);
    assert_eq!(forwarded["forward"]["origin"], origin);
    let id = forwarded["id"].as_str().unwrap().to_owned();
    host.send_text(
        &json!({
            "t": "res",
            "id": id,
            "status": 200,
            "headers": {"content-type": "text/plain"},
            "body": base64(b"forwarded"),
        })
        .to_string(),
    );
    let response = parse_response(&visitor.read_to_end());
    assert_eq!(response.status, 200);
    assert_eq!(response.body, b"forwarded");

    // Unknown child hostnames never reach a host; reserved origins stay 404.
    let unknown = request_bytes(
        address(&relay),
        b"GET /api/data HTTP/1.1\r\nHost: f-000000000000000000000000-00000000000000000000000000000000.forward.test\r\n\r\n",
    );
    assert_eq!(unknown.status, 404);

    // A host that registers without an origin secret gets no forward origin.
    let (_, plain) = register_host(address(&relay), "srv-plain", "secret-2");
    assert!(plain.get("forwardOrigin").is_none());
}

#[test]
fn forward_origin_ws_upgrades_require_the_exact_browser_origin() {
    let relay = start_relay(RelaxedConfig {
        forward_base_url: Some("https://forward.test".to_owned()),
        ..RelaxedConfig::default()
    });
    let origin_secret = base64url(&[7u8; 32]);
    let (mut host, registered) =
        register_host_with_origin(address(&relay), "srv", "secret", Some(&origin_secret));
    let owner = registered["forwardOrigin"]["ownerId"]
        .as_str()
        .unwrap()
        .to_owned();
    let forward_id = "01234567-89ab-4cde-8f01-23456789abcd";
    let label = format!("f-{owner}-{}", forward_id.replace('-', ""));
    let authority = format!("{label}.forward.test");
    let origin = format!("https://{authority}");

    // Exact child origin: the upgrade reaches the host as a forwarded channel.
    let mut visitor = WsClient::connect_authority(
        address(&relay),
        &authority,
        "/hmr",
        &[("Origin", origin.as_str())],
    );
    let open = host.read_json();
    assert_eq!(open["t"], "ws-open");
    assert_eq!(open["path"], "/hmr");
    assert_eq!(open["forward"]["forwardId"], forward_id);
    assert_eq!(open["forward"]["origin"], origin);
    visitor.send_close(1000);
    assert_eq!(host.read_json()["t"], "ws-close");

    // A foreign browser origin is rejected before the handshake.
    let request = format!(
        "GET /hmr HTTP/1.1\r\nHost: {authority}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nOrigin: https://other.example.test\r\n\r\n"
    );
    let foreign = request_bytes(address(&relay), request.as_bytes());
    assert_eq!(foreign.status, 403);
    assert_eq!(foreign.body, b"forbidden origin");

    // A missing Origin is not a mismatch (parity with relayServerListen.ts).
    let mut anonymous = WsClient::connect_authority(address(&relay), &authority, "/hmr", &[]);
    let open = host.read_json();
    assert_eq!(open["t"], "ws-open");
    assert_eq!(open["forward"]["origin"], origin);
    anonymous.send_close(1000);
    assert_eq!(host.read_json()["t"], "ws-close");
}

#[test]
fn oversized_requests_are_rejected_before_the_control_socket() {
    let relay = start_relay(RelaxedConfig {
        max_body: Some(1024 * 1024),
        max_websocket_payload: Some(1024),
        max_websocket_outbound: Some(1024),
        ..RelaxedConfig::default()
    });
    let (mut host, _) = register_host(address(&relay), "srv", "secret");
    let body = vec![b'x'; 4096];
    let mut request = format!(
        "POST /s/srv/upload HTTP/1.1\r\nHost: relay\r\nContent-Length: {}\r\n\r\n",
        body.len()
    )
    .into_bytes();
    request.extend_from_slice(&body);
    let response = request_bytes(address(&relay), &request);
    assert_eq!(response.status, 413);
    assert_eq!(response.body, b"request too large for the relay link");
    // The control socket is still alive.
    host.send_text(&json!({"t": "req-error", "id": "unknown", "message": "x"}).to_string());
}

#[test]
fn oversized_binary_channel_payloads_close_only_that_channel() {
    let relay = start_relay(RelaxedConfig {
        max_body: Some(1024 * 1024),
        max_websocket_payload: Some(2048),
        max_websocket_outbound: Some(2048),
        ..RelaxedConfig::default()
    });
    let (mut host, _) = register_host(address(&relay), "srv", "secret");
    let mut visitor = WsClient::connect(address(&relay), "/s/srv/ws", &[]);
    let open = host.read_json();
    let id = open["id"].as_str().unwrap().to_owned();
    // Binary budget = 2048 - 131 = 1917 bytes.
    visitor.send_binary(&vec![7u8; 2048]);
    let closed = host.read_json();
    assert_eq!(closed["t"], "ws-close");
    assert_eq!(closed["id"], id);
    assert_eq!(closed["reason"], "payload too large");
    match visitor.read_message() {
        TestMessage::Close(Some(1009)) => {}
        other => panic!("expected a 1009 close, got {other:?}"),
    }
}

#[test]
fn shutdown_stops_listening_and_closes_clients() {
    let relay = start_relay(RelaxedConfig::default());
    let address = address(&relay);
    let (mut host, _) = register_host(address, "srv", "secret");
    relay.shutdown();
    assert!(TcpStream::connect(address).is_err());
    // Reads on the closed control socket eventually return EOF or error.
    let deadline = std::time::Instant::now() + WAIT;
    let mut buffer = [0u8; 16];
    while std::time::Instant::now() < deadline {
        match host.buffered.stream.read(&mut buffer) {
            Ok(0) | Err(_) => return,
            Ok(_) => thread::sleep(Duration::from_millis(10)),
        }
    }
    panic!("control socket stayed open after shutdown");
}

fn base64url(data: &[u8]) -> String {
    base64(data)
        .trim_end_matches('=')
        .replace('+', "-")
        .replace('/', "_")
}

fn base64(data: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let combined = (b0 << 16) | (b1 << 8) | b2;
        for slot in 0..4 {
            let index = usize::try_from((combined >> (18 - slot * 6)) & 0x3f).unwrap();
            if (slot == 2 && chunk.len() < 2) || (slot == 3 && chunk.len() < 3) {
                out.push('=');
            } else {
                out.push(ALPHABET[index] as char);
            }
        }
    }
    out
}

#[test]
fn only_thread_removal_outlasts_the_request_deadline() {
    let relay = start_relay(RelaxedConfig {
        request_timeout: Some(Duration::from_millis(400)),
        ..RelaxedConfig::default()
    });
    let (mut host, _) = register_host(address(&relay), "srv", "secret");
    for (path, kind, status) in [
        ("/api/threads/t1/command", "delete", 200),
        (
            "/api/environments/e1/proxy/api/threads/t1/command",
            "archive",
            200,
        ),
        ("/api/threads/t1/command", "rename", 502),
        ("/api/projects/command", "delete", 502),
    ] {
        let body = json!({ "kind": kind }).to_string();
        let mut visitor = Buffered::connect(address(&relay));
        visitor.write_all(
            format!(
                "POST /s/srv{path} HTTP/1.1\r\nHost: relay\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .as_bytes(),
        );
        let request = host.read_json();
        thread::sleep(Duration::from_millis(900));
        if status == 200 {
            let id = request["id"].as_str().unwrap();
            host.send_text(
                &json!({"t": "res", "id": id, "status": 200, "headers": {}, "body": ""})
                    .to_string(),
            );
        } else {
            assert_eq!(host.read_json()["t"], "req-cancel", "{path} {kind}");
        }
        let response = parse_response(&visitor.read_to_end());
        assert_eq!(response.status, status, "{path} {kind}");
    }
}
