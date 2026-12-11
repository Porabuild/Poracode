//! Server side of the versioned framed JSON IPC transport.
//!
//! The wire format mirrors `src/shared/ipc/transport/framedIpcTransport.ts`
//! and the shared `poracode-framing` crate:
//! `[u32 BE payload_len][u8 frame_kind=0x01][UTF-8 JSON payload]`.
//!
//! Every connection starts with one hello frame from each side. The host side
//! writes its hello on accept and requires the peer's first frame to be a
//! `{"kind":"hello","protocolVersion":1,"role":"supervisor","token":"..."}`
//! hello carrying the listener's shared session token before it accepts any
//! request. The token is compared in constant time and a missing or wrong
//! token fails the connection closed. After the handshake each JSON request is
//! passed to the configured handler and its JSON response is written back as
//! one frame. Malformed, oversized, wrong-version, wrong-role, repeated-hello,
//! unauthenticated, or non-JSON frames fail the connection closed.

use std::hint::black_box;
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use poracode_framing::{
    FRAME_KIND_PTY_OUTPUT, Frame, FrameDecoder, FrameError, FrameLimit, encode_json_frame,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Version of the framed IPC protocol (mirrors the TypeScript constant).
pub const FRAMED_IPC_PROTOCOL_VERSION: u32 = 1;
/// Maximum JSON payload bytes accepted or produced (16 MiB).
pub const FRAMED_IPC_MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
/// Role this server declares in its hello frame.
pub const FRAMED_IPC_ROLE_HOST: &str = "host";
/// Role the peer must declare in its hello frame.
pub const FRAMED_IPC_ROLE_SUPERVISOR: &str = "supervisor";

const FRAME_LIMIT: FrameLimit = FrameLimit::new(FRAMED_IPC_MAX_FRAME_BYTES);
const READ_POLL: Duration = Duration::from_millis(100);
const ACCEPT_POLL: Duration = Duration::from_millis(10);

/// First frame on every framed channel.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FramedIpcHello {
    pub kind: String,
    pub protocol_version: u32,
    pub role: String,
    /// Shared session token presented by the supervisor. The host never
    /// sends its own token back, so host hellos omit the field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
}

impl FramedIpcHello {
    /// The host side's hello for this protocol version.
    pub fn host() -> Self {
        Self {
            kind: "hello".to_owned(),
            protocol_version: FRAMED_IPC_PROTOCOL_VERSION,
            role: FRAMED_IPC_ROLE_HOST.to_owned(),
            token: None,
        }
    }
}

/// Constant-time comparison of the configured and presented session tokens.
///
/// The length check is folded into the accumulated difference and every byte
/// of the longer input is visited, so a mismatch is not pointed at by timing.
/// `black_box` keeps the optimizer from turning the loop back into an early
/// exit.
fn session_tokens_match(expected: &str, presented: &str) -> bool {
    let expected = expected.as_bytes();
    let presented = presented.as_bytes();
    let mut difference = u8::from(expected.len() != presented.len());
    let length = expected.len().max(presented.len());
    for index in 0..length {
        let left = expected.get(index).copied().unwrap_or(0);
        let right = presented.get(index).copied().unwrap_or(0);
        difference |= left ^ right;
    }
    black_box(difference) == 0
}

/// A request handler: one owned JSON request in, one JSON response out.
pub type FramedIpcHandler = dyn Fn(Value) -> Result<Value, String> + Send + Sync + 'static;

/// Why a framed IPC connection or listener failed.
#[derive(Debug)]
pub enum FramedIpcError {
    Io(io::Error),
    Frame(FrameError),
    Json(serde_json::Error),
    /// The peer's hello did not match the versioned contract.
    Handshake(String),
    /// The peer sent a frame kind other than JSON.
    UnsupportedFrameKind(u8),
    /// The application handler refused the request.
    Handler(String),
}

impl std::fmt::Display for FramedIpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(error) => write!(f, "framed IPC I/O error: {error}"),
            Self::Frame(error) => write!(f, "framed IPC frame error: {error}"),
            Self::Json(error) => write!(f, "framed IPC JSON error: {error}"),
            Self::Handshake(detail) => write!(f, "framed IPC handshake refused: {detail}"),
            Self::UnsupportedFrameKind(kind) => {
                write!(f, "framed IPC frame kind {kind} is not supported")
            }
            Self::Handler(detail) => write!(f, "framed IPC handler failed: {detail}"),
        }
    }
}

impl std::error::Error for FramedIpcError {}

impl From<io::Error> for FramedIpcError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl From<FrameError> for FramedIpcError {
    fn from(error: FrameError) -> Self {
        Self::Frame(error)
    }
}

impl From<serde_json::Error> for FramedIpcError {
    fn from(error: serde_json::Error) -> Self {
        Self::Json(error)
    }
}

fn is_framed_ipc_hello(value: &Value) -> bool {
    let integer_version = value
        .get("protocolVersion")
        .is_some_and(|version| version.as_u64().is_some() || version.as_i64().is_some());
    value.get("kind").and_then(Value::as_str) == Some("hello")
        && integer_version
        && matches!(
            value.get("role").and_then(Value::as_str),
            Some(FRAMED_IPC_ROLE_HOST | FRAMED_IPC_ROLE_SUPERVISOR)
        )
}

fn parse_peer_hello(value: &Value, session_token: &str) -> Result<FramedIpcHello, FramedIpcError> {
    let hello: FramedIpcHello = serde_json::from_value(value.clone())
        .map_err(|_| FramedIpcError::Handshake("malformed hello".to_owned()))?;
    if hello.kind != "hello" {
        return Err(FramedIpcError::Handshake("malformed hello".to_owned()));
    }
    if hello.protocol_version != FRAMED_IPC_PROTOCOL_VERSION {
        return Err(FramedIpcError::Handshake(format!(
            "protocol version mismatch: peer {}, local {FRAMED_IPC_PROTOCOL_VERSION}",
            hello.protocol_version
        )));
    }
    if hello.role != FRAMED_IPC_ROLE_SUPERVISOR {
        return Err(FramedIpcError::Handshake(format!(
            "role mismatch: peer {}, expected {FRAMED_IPC_ROLE_SUPERVISOR}",
            hello.role
        )));
    }
    let presented = hello
        .token
        .as_deref()
        .ok_or_else(|| FramedIpcError::Handshake("missing session token".to_owned()))?;
    if !session_tokens_match(session_token, presented) {
        return Err(FramedIpcError::Handshake(
            "invalid session token".to_owned(),
        ));
    }
    Ok(hello)
}

fn write_json(stream: &mut TcpStream, value: &Value) -> Result<(), FramedIpcError> {
    let payload = serde_json::to_vec(value)?;
    let frame = encode_json_frame(FRAME_LIMIT, &payload)?;
    stream.write_all(&frame)?;
    stream.flush()?;
    Ok(())
}

/// Serve one accepted connection to completion.
///
/// The caller owns the stream; this function returns after EOF, a clean
/// shutdown, or the first protocol violation. The peer's hello, including
/// the session token, is verified before the first request reaches `handler`.
pub fn serve_connection(
    mut stream: TcpStream,
    handler: Arc<FramedIpcHandler>,
    session_token: Arc<str>,
    shutdown: Arc<AtomicBool>,
) -> Result<(), FramedIpcError> {
    let _ = stream.set_nodelay(true);
    stream.set_read_timeout(Some(READ_POLL))?;
    write_json(&mut stream, &serde_json::to_value(FramedIpcHello::host())?)?;

    let mut decoder = FrameDecoder::new(FRAME_LIMIT);
    let mut handshake_complete = false;
    let mut buffer = [0u8; 64 * 1024];
    loop {
        if shutdown.load(Ordering::SeqCst) {
            return Ok(());
        }
        while let Some(frame) = decoder.next()? {
            match frame {
                Frame::Json(payload) => {
                    let value: Value = serde_json::from_slice(payload)?;
                    if !handshake_complete {
                        parse_peer_hello(&value, &session_token)?;
                        handshake_complete = true;
                        continue;
                    }
                    if is_framed_ipc_hello(&value) {
                        return Err(FramedIpcError::Handshake(
                            "peer repeated its handshake".to_owned(),
                        ));
                    }
                    let response = handler(value).map_err(FramedIpcError::Handler)?;
                    write_json(&mut stream, &response)?;
                }
                Frame::PtyOutput(_) => {
                    return Err(FramedIpcError::UnsupportedFrameKind(FRAME_KIND_PTY_OUTPUT));
                }
            }
        }
        match stream.read(&mut buffer) {
            Ok(0) => return Ok(()),
            Ok(count) => decoder.push(&buffer[..count]),
            Err(error)
                if error.kind() == io::ErrorKind::WouldBlock
                    || error.kind() == io::ErrorKind::TimedOut => {}
            Err(error) => return Err(FramedIpcError::Io(error)),
        }
    }
}

/// A loopback listener that accepts supervisor connections until shutdown.
pub struct FramedIpcListener {
    addr: SocketAddr,
    shutdown: Arc<AtomicBool>,
    accept_thread: Option<JoinHandle<()>>,
}

impl FramedIpcListener {
    /// Bind an ephemeral loopback port and start accepting connections.
    ///
    /// `session_token` is the shared secret every supervisor connection must
    /// present in its hello frame; an empty token is refused.
    pub fn bind(
        handler: Arc<FramedIpcHandler>,
        session_token: impl Into<Arc<str>>,
    ) -> io::Result<Self> {
        let session_token = session_token.into();
        if session_token.is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "framed IPC session token must not be empty",
            ));
        }
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        let addr = listener.local_addr()?;
        listener.set_nonblocking(true)?;
        let shutdown = Arc::new(AtomicBool::new(false));
        let accept_shutdown = Arc::clone(&shutdown);
        let accept_thread = thread::spawn(move || {
            accept_loop(listener, handler, session_token, accept_shutdown);
        });
        Ok(Self {
            addr,
            shutdown,
            accept_thread: Some(accept_thread),
        })
    }

    /// The bound loopback address.
    pub fn local_addr(&self) -> SocketAddr {
        self.addr
    }

    /// Stop accepting and join the accept thread. Idempotent.
    pub fn shutdown(&mut self) {
        let Some(handle) = self.accept_thread.take() else {
            return;
        };
        self.shutdown.store(true, Ordering::SeqCst);
        let _ = handle.join();
    }
}

impl Drop for FramedIpcListener {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn accept_loop(
    listener: TcpListener,
    handler: Arc<FramedIpcHandler>,
    session_token: Arc<str>,
    shutdown: Arc<AtomicBool>,
) {
    loop {
        if shutdown.load(Ordering::SeqCst) {
            return;
        }
        match listener.accept() {
            Ok((stream, _peer)) => {
                let handler = Arc::clone(&handler);
                let token = Arc::clone(&session_token);
                let connection_shutdown = Arc::clone(&shutdown);
                thread::spawn(move || {
                    let _ = serve_connection(stream, handler, token, connection_shutdown);
                });
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(ACCEPT_POLL);
            }
            Err(_) => return,
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::net::Shutdown;

    const TEST_TOKEN: &str = "test-session-token";

    fn test_handler() -> Arc<FramedIpcHandler> {
        Arc::new(|request: Value| {
            Ok(json!({
                "type": "response",
                "requestType": request.get("type").cloned().unwrap_or(Value::Null),
                "id": request.get("id").cloned().unwrap_or(Value::Null),
            }))
        })
    }

    struct TestClient {
        stream: TcpStream,
        decoder: FrameDecoder,
    }

    impl TestClient {
        fn connect(listener: &FramedIpcListener) -> Self {
            let stream = TcpStream::connect(listener.local_addr()).expect("connect framed ipc");
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .expect("read timeout");
            Self {
                stream,
                decoder: FrameDecoder::new(FRAME_LIMIT),
            }
        }

        fn read_json(&mut self) -> Value {
            loop {
                if let Some(frame) = self.decoder.next().expect("decode frame") {
                    match frame {
                        Frame::Json(payload) => {
                            return serde_json::from_slice(payload).expect("frame JSON");
                        }
                        Frame::PtyOutput(_) => panic!("unexpected PTY frame"),
                    }
                }
                let mut buffer = [0u8; 4096];
                let count = self.stream.read(&mut buffer).expect("read frame");
                assert!(count > 0, "server closed before a frame arrived");
                self.decoder.push(&buffer[..count]);
            }
        }

        fn write_json(&mut self, value: &Value) {
            self.write_bytes(&serde_json::to_vec(value).expect("request JSON"));
        }

        fn write_bytes(&mut self, payload: &[u8]) {
            let frame = encode_json_frame(FRAME_LIMIT, payload).expect("encode frame");
            self.stream.write_all(&frame).expect("write frame");
            self.stream.flush().expect("flush frame");
        }

        fn send_hello(&mut self) {
            self.send_hello_with_token(Some(TEST_TOKEN));
        }

        fn send_hello_with_token(&mut self, token: Option<&str>) {
            let mut hello = json!({
                "kind": "hello",
                "protocolVersion": FRAMED_IPC_PROTOCOL_VERSION,
                "role": FRAMED_IPC_ROLE_SUPERVISOR,
            });
            if let Some(token) = token {
                hello["token"] = json!(token);
            }
            self.write_json(&hello);
        }

        fn expect_server_hello(&mut self) {
            let hello = self.read_json();
            assert_eq!(hello["kind"], json!("hello"), "{hello}");
            assert_eq!(
                hello["protocolVersion"],
                json!(FRAMED_IPC_PROTOCOL_VERSION),
                "{hello}"
            );
            assert_eq!(hello["role"], json!(FRAMED_IPC_ROLE_HOST), "{hello}");
            // The host never echoes the shared session token back.
            assert!(hello.get("token").is_none(), "{hello}");
        }

        fn expect_closed(&mut self) {
            let mut buffer = [0u8; 32];
            match self.stream.read(&mut buffer) {
                Ok(0) => {}
                Ok(count) => panic!("server sent {count} bytes before closing"),
                Err(error)
                    if error.kind() == io::ErrorKind::ConnectionReset
                        || error.kind() == io::ErrorKind::BrokenPipe => {}
                Err(error) => panic!("unexpected read error: {error}"),
            }
        }
    }

    fn spawn_server() -> (FramedIpcListener, TestClient) {
        let listener = FramedIpcListener::bind(test_handler(), TEST_TOKEN).expect("bind listener");
        let client = TestClient::connect(&listener);
        (listener, client)
    }

    #[test]
    fn handshake_then_request_response_round_trip() {
        let (mut listener, mut client) = spawn_server();
        client.expect_server_hello();
        client.send_hello();
        for id in [1u64, 2] {
            client.write_json(&json!({"type": "ping", "id": id}));
            let response = client.read_json();
            assert_eq!(response["type"], json!("response"), "{response}");
            assert_eq!(response["requestType"], json!("ping"), "{response}");
            assert_eq!(response["id"], json!(id), "{response}");
        }
        drop(client);
        listener.shutdown();
    }

    #[test]
    fn missing_session_token_fails_closed_before_any_request() {
        let (mut listener, mut client) = spawn_server();
        client.expect_server_hello();
        client.send_hello_with_token(None);
        client.expect_closed();
        listener.shutdown();
    }

    #[test]
    fn wrong_session_token_fails_closed_before_any_request() {
        let (mut listener, mut client) = spawn_server();
        client.expect_server_hello();
        client.send_hello_with_token(Some("not-the-session-token"));
        client.expect_closed();
        listener.shutdown();
    }

    #[test]
    fn token_comparison_matches_only_identical_tokens() {
        assert!(session_tokens_match(TEST_TOKEN, TEST_TOKEN));
        assert!(!session_tokens_match(TEST_TOKEN, "test-session-tokeN"));
        assert!(!session_tokens_match(
            TEST_TOKEN,
            "test-session-token-and-more"
        ));
        assert!(!session_tokens_match(TEST_TOKEN, ""));
        assert!(!session_tokens_match("", "anything"));
    }

    #[test]
    fn listener_refuses_an_empty_session_token() {
        let error = match FramedIpcListener::bind(test_handler(), "") {
            Ok(_) => panic!("an empty session token must be refused"),
            Err(error) => error,
        };
        assert_eq!(error.kind(), io::ErrorKind::InvalidInput, "{error}");
    }

    #[test]
    fn an_authenticated_connection_never_starts_without_a_hello() {
        let (mut listener, mut client) = spawn_server();
        client.expect_server_hello();
        // A request before the authenticated hello fails closed: no handler
        // invocation can be observed because the connection is dropped.
        client.write_json(&json!({"type": "ping", "id": 1}));
        client.expect_closed();
        listener.shutdown();
    }

    #[test]
    fn split_writes_are_reassembled_before_the_handshake_and_request() {
        let (mut listener, mut client) = spawn_server();
        client.expect_server_hello();
        let hello = serde_json::to_vec(&json!({
            "kind": "hello",
            "protocolVersion": FRAMED_IPC_PROTOCOL_VERSION,
            "role": FRAMED_IPC_ROLE_SUPERVISOR,
            "token": TEST_TOKEN,
        }))
        .expect("hello JSON");
        let request = serde_json::to_vec(&json!({"type": "ping", "id": 7})).expect("request JSON");
        let mut all = encode_json_frame(FRAME_LIMIT, &hello).expect("hello frame");
        all.extend_from_slice(&encode_json_frame(FRAME_LIMIT, &request).expect("request frame"));
        for byte in all {
            client.stream.write_all(&[byte]).expect("write byte");
            client.stream.flush().expect("flush byte");
        }
        let response = client.read_json();
        assert_eq!(response["id"], json!(7), "{response}");
        drop(client);
        listener.shutdown();
    }

    #[test]
    fn wrong_protocol_version_fails_closed() {
        let (mut listener, mut client) = spawn_server();
        client.expect_server_hello();
        client.write_json(&json!({
            "kind": "hello",
            "protocolVersion": FRAMED_IPC_PROTOCOL_VERSION + 1,
            "role": FRAMED_IPC_ROLE_SUPERVISOR,
        }));
        client.expect_closed();
        listener.shutdown();
    }

    #[test]
    fn wrong_role_fails_closed() {
        let (mut listener, mut client) = spawn_server();
        client.expect_server_hello();
        client.write_json(&json!({
            "kind": "hello",
            "protocolVersion": FRAMED_IPC_PROTOCOL_VERSION,
            "role": FRAMED_IPC_ROLE_HOST,
        }));
        client.expect_closed();
        listener.shutdown();
    }

    #[test]
    fn repeated_handshake_after_acceptance_fails_closed() {
        let (mut listener, mut client) = spawn_server();
        client.expect_server_hello();
        client.send_hello();
        client.write_json(&json!({
            "kind": "hello",
            "protocolVersion": FRAMED_IPC_PROTOCOL_VERSION,
            "role": FRAMED_IPC_ROLE_SUPERVISOR,
        }));
        client.expect_closed();
        listener.shutdown();
    }

    #[test]
    fn oversized_advertised_length_fails_before_the_body_arrives() {
        let (mut listener, mut client) = spawn_server();
        client.expect_server_hello();
        let mut header = u32::try_from(FRAMED_IPC_MAX_FRAME_BYTES + 1)
            .expect("limit fits u32")
            .to_be_bytes()
            .to_vec();
        header.push(poracode_framing::FRAME_KIND_JSON);
        client
            .stream
            .write_all(&header)
            .expect("write oversized header");
        client.stream.flush().expect("flush oversized header");
        client.expect_closed();
        listener.shutdown();
    }

    #[test]
    fn pty_frames_are_not_accepted_on_the_json_channel() {
        let (mut listener, mut client) = spawn_server();
        client.expect_server_hello();
        client.send_hello();
        let frame = poracode_framing::encode_pty_output_frame(FRAME_LIMIT, "gen-1", 0, 2, b"hi")
            .expect("pty frame");
        client.stream.write_all(&frame).expect("write pty frame");
        client.stream.flush().expect("flush pty frame");
        client.expect_closed();
        listener.shutdown();
    }

    #[test]
    fn invalid_json_payload_fails_closed() {
        let (mut listener, mut client) = spawn_server();
        client.expect_server_hello();
        client.write_bytes(b"{not json");
        client.expect_closed();
        listener.shutdown();
    }

    #[test]
    fn listener_serves_more_than_one_connection() {
        let mut listener =
            FramedIpcListener::bind(test_handler(), TEST_TOKEN).expect("bind listener");
        for id in [1u64, 2] {
            let mut client = TestClient::connect(&listener);
            client.expect_server_hello();
            client.send_hello();
            client.write_json(&json!({"type": "ping", "id": id}));
            assert_eq!(client.read_json()["id"], json!(id));
            let _ = client.stream.shutdown(Shutdown::Both);
        }
        listener.shutdown();
    }
}
