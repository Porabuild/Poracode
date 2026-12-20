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
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::sync::Arc;

use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use poracode_framing::{
    FRAME_KIND_PTY_OUTPUT, Frame, FrameDecoder, FrameError, FrameLimit, encode_json_frame,
};
use poracode_supervisor::{
    DispatcherError, ProviderRuntimeDispatcher, SessionRegistryError,
    SupervisorSessionRegistration, SupervisorSessionRegistry, ThreadAttention, ThreadStatus,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// Version of the framed IPC protocol (mirrors the TypeScript constant).
pub const FRAMED_IPC_PROTOCOL_VERSION: u32 = 1;
/// Maximum JSON payload bytes accepted or produced (16 MiB).
pub const FRAMED_IPC_MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
/// Role this server declares in its hello frame.
pub const FRAMED_IPC_ROLE_HOST: &str = "host";
/// Role the peer must declare in its hello frame.
pub const FRAMED_IPC_ROLE_SUPERVISOR: &str = "supervisor";

const FRAME_LIMIT: FrameLimit = FrameLimit::new(FRAMED_IPC_MAX_FRAME_BYTES);
const IO_THREAD_STACK_BYTES: usize = 512 * 1024;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_HELLO_BYTES: usize = 16 * 1024;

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
fn serve_connection(
    mut stream: TcpStream,
    handler: Arc<FramedIpcHandler>,
    session_token: Arc<str>,
    shutdown: Arc<crate::shutdown::ListenerStop>,
) -> Result<(), FramedIpcError> {
    let _ = stream.set_nodelay(true);
    stream.set_write_timeout(Some(HANDSHAKE_TIMEOUT))?;
    let handshake_deadline = Instant::now() + HANDSHAKE_TIMEOUT;
    let mut hello_bytes = 0usize;
    write_json(&mut stream, &serde_json::to_value(FramedIpcHello::host())?)?;

    let mut decoder = FrameDecoder::new(FRAME_LIMIT);
    let mut handshake_complete = false;
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        if shutdown.is_triggered() {
            return Ok(());
        }
        if !handshake_complete && Instant::now() >= handshake_deadline {
            let _ = stream.shutdown(Shutdown::Both);
            return Err(FramedIpcError::Handshake("hello timed out".to_owned()));
        }
        while let Some(frame) = decoder.next()? {
            if shutdown.is_triggered() {
                return Ok(());
            }
            match frame {
                Frame::Json(payload) => {
                    let value: Value = serde_json::from_slice(payload)?;
                    if !handshake_complete {
                        parse_peer_hello(&value, &session_token)?;
                        handshake_complete = true;
                        stream.set_write_timeout(None)?;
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
        let deadline = (!handshake_complete).then_some(handshake_deadline);
        if !handshake_complete && hello_bytes >= MAX_HELLO_BYTES {
            return Err(FramedIpcError::Handshake(
                "hello exceeded the size limit".to_owned(),
            ));
        }
        if !shutdown.wait_readable(&stream, deadline) {
            // The admission registry holds a duplicate socket until the worker
            // releases its slot. Signal EOF without waiting for that handle.
            let _ = stream.shutdown(Shutdown::Both);
            return Ok(());
        }
        let read_limit = if handshake_complete {
            buffer.len()
        } else {
            (MAX_HELLO_BYTES - hello_bytes).min(4096)
        };
        match stream.read(&mut buffer[..read_limit]) {
            Ok(0) => return Ok(()),
            Ok(count) => {
                if !handshake_complete {
                    hello_bytes += count;
                }
                decoder.push(&buffer[..count]);
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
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
    shutdown: Arc<crate::shutdown::ListenerStop>,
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
        let shutdown = crate::shutdown::ListenerStop::new(&listener)?;
        let accept_shutdown = Arc::clone(&shutdown);
        let accept_thread = thread::Builder::new()
            .name("hostd-framed-ipc-accept".to_owned())
            .stack_size(IO_THREAD_STACK_BYTES)
            .spawn(move || {
                accept_loop(listener, handler, session_token, accept_shutdown);
            })?;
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
        self.shutdown.trigger();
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
    shutdown: Arc<crate::shutdown::ListenerStop>,
) {
    let incoming = crate::shutdown::IncomingSockets::default();
    let mut connections: Vec<JoinHandle<()>> = Vec::new();
    let mut backoff = crate::shutdown::AcceptBackoff::default();
    loop {
        let stream = match shutdown.accept(&listener) {
            Ok(Some((stream, _))) => stream,
            Ok(None) => break,
            Err(error) => {
                let delay = backoff.retry(&error, "framed IPC accept");
                if shutdown.wait_timeout(delay) {
                    break;
                }
                continue;
            }
        };
        connections.retain(|handle| !handle.is_finished());
        let connection = (|| -> io::Result<Option<JoinHandle<()>>> {
            let Some(slot) = incoming.track(&stream)? else {
                return Ok(None);
            };
            let handler = Arc::clone(&handler);
            let token = Arc::clone(&session_token);
            let connection_shutdown = Arc::clone(&shutdown);
            thread::Builder::new()
                .name("hostd-framed-ipc-conn".to_owned())
                .spawn(move || {
                    let _slot = slot;
                    let _ = serve_connection(stream, handler, token, connection_shutdown);
                })
                .map(Some)
        })();
        match connection {
            Ok(Some(connection)) => {
                backoff.reset();
                connections.push(connection);
            }
            Ok(None) => continue,
            Err(error) => {
                let delay = backoff.retry(&error, "framed IPC connection");
                if shutdown.wait_timeout(delay) {
                    break;
                }
            }
        }
    }
    incoming.close_all();
    for handle in connections {
        let _ = handle.join();
    }
}

/// A refused supervisor session/dispatcher operation on the framed channel.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FramedSupervisorError {
    /// Wire error code.
    pub code: &'static str,
    /// Client-safe message.
    pub message: String,
}

/// Dispatch one supervisor session/provider operation on the framed channel.
///
/// Returns `None` when `operation` is not a supervisor operation so the
/// caller can fall through to the database aliases. A registration resolves
/// its runtime lane through the dispatcher, so the host never trusts a lane
/// claimed by the client. State updates and removals are fenced by the
/// execution generation exactly as the registry enforces them.
pub fn dispatch_supervisor_operation(
    operation: &str,
    payload: &Value,
    sessions: &SupervisorSessionRegistry,
    dispatcher: &ProviderRuntimeDispatcher,
) -> Option<Result<Value, FramedSupervisorError>> {
    match operation {
        "supervisor.listSessions" => Some(Ok(json!({
            "sessions": sessions
                .list()
                .iter()
                .map(crate::http::supervisor_session_json)
                .collect::<Vec<_>>(),
        }))),
        "supervisor.resolveProvider" => Some(resolve_provider(payload, dispatcher)),
        "supervisor.registerSession" => Some(register_session(payload, sessions, dispatcher)),
        "supervisor.updateSessionState" => Some(update_session_state(payload, sessions)),
        "supervisor.removeSession" => Some(remove_session(payload, sessions)),
        _ => None,
    }
}

fn resolve_provider(
    payload: &Value,
    dispatcher: &ProviderRuntimeDispatcher,
) -> Result<Value, FramedSupervisorError> {
    let provider_id = provider_id_from_payload(payload)?;
    let plan = dispatcher.resolve(provider_id).map_err(dispatcher_error)?;
    Ok(json!({ "plan": crate::http::launch_plan_json(&plan) }))
}

fn register_session(
    payload: &Value,
    sessions: &SupervisorSessionRegistry,
    dispatcher: &ProviderRuntimeDispatcher,
) -> Result<Value, FramedSupervisorError> {
    let thread_id = required_str(payload, "threadId")?;
    let provider_id = provider_id_from_payload(payload)?;
    let plan = dispatcher.resolve(provider_id).map_err(dispatcher_error)?;
    let instance_id = match (optional_str(payload, "instanceId")?, plan.instance_id) {
        (Some(payload_instance), Some(plan_instance))
            if payload_instance != plan_instance.as_str() =>
        {
            return Err(invalid_request(
                "payload.instanceId conflicts with the provider id instance",
            ));
        }
        (Some(payload_instance), _) => Some(payload_instance.to_owned()),
        (None, plan_instance) => plan_instance,
    };
    let generation = required_generation(payload)?;
    let started_at_ms = optional_u64(payload, "startedAtMs")?.unwrap_or_else(now_ms);
    let session = sessions
        .register(SupervisorSessionRegistration {
            thread_id: thread_id.to_owned(),
            provider_id: plan.provider_id,
            instance_id,
            runtime_lane: plan.lane,
            generation,
            started_at_ms,
        })
        .map_err(session_registry_error)?;
    Ok(json!({
        "session": crate::http::supervisor_session_json(&session),
    }))
}

fn update_session_state(
    payload: &Value,
    sessions: &SupervisorSessionRegistry,
) -> Result<Value, FramedSupervisorError> {
    let thread_id = required_str(payload, "threadId")?;
    let generation = required_generation(payload)?;
    let status = required_status(payload)?;
    let attention = required_attention(payload)?;
    let updated_at_ms = optional_u64(payload, "updatedAtMs")?.unwrap_or_else(now_ms);
    let session = sessions
        .update_state(thread_id, generation, status, attention, updated_at_ms)
        .map_err(session_registry_error)?;
    Ok(json!({
        "session": crate::http::supervisor_session_json(&session),
    }))
}

fn remove_session(
    payload: &Value,
    sessions: &SupervisorSessionRegistry,
) -> Result<Value, FramedSupervisorError> {
    let thread_id = required_str(payload, "threadId")?;
    let generation = required_generation(payload)?;
    let removed = sessions
        .remove(thread_id, generation)
        .map_err(session_registry_error)?;
    Ok(json!({
        "session": crate::http::supervisor_session_json(&removed),
    }))
}

fn provider_id_from_payload(payload: &Value) -> Result<&str, FramedSupervisorError> {
    let provider_id = payload
        .as_str()
        .or_else(|| payload.get("providerId").and_then(Value::as_str))
        .ok_or_else(|| invalid_request("payload.providerId must be a string"))?;
    if provider_id.trim().is_empty() {
        return Err(operation_error(
            "invalid_provider_id",
            "payload.providerId must not be empty",
        ));
    }
    Ok(provider_id)
}

fn required_str<'a>(payload: &'a Value, field: &str) -> Result<&'a str, FramedSupervisorError> {
    payload
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_request(format!("payload.{field} must be a string")))
}

fn optional_str<'a>(
    payload: &'a Value,
    field: &str,
) -> Result<Option<&'a str>, FramedSupervisorError> {
    match payload.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.as_str())),
        Some(_) => Err(invalid_request(format!(
            "payload.{field} must be a string when present"
        ))),
    }
}

fn optional_u64(payload: &Value, field: &str) -> Result<Option<u64>, FramedSupervisorError> {
    match payload.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_u64()
            .map(Some)
            .ok_or_else(|| invalid_request(format!("payload.{field} must be a u64 when present"))),
    }
}

fn required_generation(
    payload: &Value,
) -> Result<poracode_custody::ExecutionGeneration, FramedSupervisorError> {
    let raw = required_str(payload, "generation")?;
    parse_generation_hex(raw).ok_or_else(|| {
        operation_error(
            "invalid_generation",
            "payload.generation must be 32 hex characters",
        )
    })
}

/// Parse a 32-character hex execution generation.
pub fn parse_generation_hex(value: &str) -> Option<poracode_custody::ExecutionGeneration> {
    let bytes = value.as_bytes();
    if bytes.len() != 32 {
        return None;
    }
    let mut generation = [0u8; 16];
    let (pairs, remainder) = bytes.as_chunks::<2>();
    if !remainder.is_empty() {
        return None;
    }
    for (index, pair) in pairs.iter().enumerate() {
        generation[index] = (hex_digit(pair[0])? << 4) | hex_digit(pair[1])?;
    }
    Some(poracode_custody::ExecutionGeneration(generation))
}

fn hex_digit(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

const THREAD_STATUS_WIRE: [ThreadStatus; 8] = [
    ThreadStatus::Inactive,
    ThreadStatus::Launching,
    ThreadStatus::Working,
    ThreadStatus::Idle,
    ThreadStatus::Finished,
    ThreadStatus::NeedsApproval,
    ThreadStatus::NeedsReply,
    ThreadStatus::Error,
];

const THREAD_ATTENTION_WIRE: [ThreadAttention; 5] = [
    ThreadAttention::None,
    ThreadAttention::Working,
    ThreadAttention::NeedsApproval,
    ThreadAttention::NeedsReply,
    ThreadAttention::Error,
];

fn required_status(payload: &Value) -> Result<ThreadStatus, FramedSupervisorError> {
    let status = required_str(payload, "status")?;
    THREAD_STATUS_WIRE
        .into_iter()
        .find(|candidate| candidate.as_str() == status)
        .ok_or_else(|| operation_error("invalid_status", format!("unknown status {status:?}")))
}

fn required_attention(payload: &Value) -> Result<ThreadAttention, FramedSupervisorError> {
    let attention = required_str(payload, "attention")?;
    THREAD_ATTENTION_WIRE
        .into_iter()
        .find(|candidate| candidate.as_str() == attention)
        .ok_or_else(|| {
            operation_error(
                "invalid_attention",
                format!("unknown attention state {attention:?}"),
            )
        })
}

fn dispatcher_error(error: DispatcherError) -> FramedSupervisorError {
    let code = match &error {
        DispatcherError::UnknownProvider(_) => "provider_not_found",
        DispatcherError::Manifest(_)
        | DispatcherError::PaddedProviderId(_)
        | DispatcherError::SeparatorInProviderId(_)
        | DispatcherError::ReservedProviderId(_) => "invalid_provider_id",
    };
    operation_error(code, error.to_string())
}

fn session_registry_error(error: SessionRegistryError) -> FramedSupervisorError {
    let code = match &error {
        SessionRegistryError::EmptyId { .. } | SessionRegistryError::PaddedId { .. } => {
            "invalid_session_id"
        }
        SessionRegistryError::DuplicateThread(_) => "duplicate_session",
        SessionRegistryError::UnknownThread(_) => "unknown_session",
        SessionRegistryError::GenerationMismatch { .. } => "generation_mismatch",
    };
    operation_error(code, error.to_string())
}

fn invalid_request(message: impl Into<String>) -> FramedSupervisorError {
    operation_error("invalid_request", message)
}

fn operation_error(code: &'static str, message: impl Into<String>) -> FramedSupervisorError {
    FramedSupervisorError {
        code,
        message: message.into(),
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| u64::try_from(duration.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::{Duration, Instant};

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

    #[test]
    fn supervisor_session_operations_resolve_lanes_and_fence_generations() {
        let sessions = SupervisorSessionRegistry::new();
        let dispatcher =
            ProviderRuntimeDispatcher::from_manifests(Vec::new()).expect("empty dispatcher");
        let dispatch = |operation: &str, payload: Value| {
            dispatch_supervisor_operation(operation, &payload, &sessions, &dispatcher)
                .expect("supervisor operation")
        };

        let generation = "07".repeat(16);
        let replacement = "09".repeat(16);
        let register = dispatch(
            "supervisor.registerSession",
            json!({
                "threadId": "t1",
                "providerId": "claude:work",
                "generation": generation,
                "startedAtMs": 1_000,
            }),
        )
        .expect("register");
        assert_eq!(register["session"]["providerId"], json!("claude"));
        assert_eq!(register["session"]["instanceId"], json!("work"));
        assert_eq!(register["session"]["runtimeLane"], json!("node_sidecar"));
        assert_eq!(register["session"]["status"], json!("launching"));

        let mismatch = dispatch(
            "supervisor.updateSessionState",
            json!({
                "threadId": "t1",
                "generation": replacement,
                "status": "working",
                "attention": "working",
                "updatedAtMs": 2_000,
            }),
        )
        .expect_err("stale generation is refused");
        assert_eq!(mismatch.code, "generation_mismatch");

        let updated = dispatch(
            "supervisor.updateSessionState",
            json!({
                "threadId": "t1",
                "generation": generation,
                "status": "needs_approval",
                "attention": "needs_approval",
                "updatedAtMs": 2_000,
            }),
        )
        .expect("current generation update");
        assert_eq!(updated["session"]["status"], json!("needs_approval"));

        let stale_remove = dispatch(
            "supervisor.removeSession",
            json!({"threadId": "t1", "generation": replacement}),
        )
        .expect_err("stale generation removal is refused");
        assert_eq!(stale_remove.code, "generation_mismatch");

        let removed = dispatch(
            "supervisor.removeSession",
            json!({"threadId": "t1", "generation": generation}),
        )
        .expect("current generation removal");
        assert_eq!(removed["session"]["threadId"], json!("t1"));
        let listed = dispatch("supervisor.listSessions", json!({})).expect("list");
        assert_eq!(listed["sessions"], json!([]));

        let unknown = dispatch(
            "supervisor.resolveProvider",
            json!({"providerId": "not-a-provider"}),
        )
        .expect_err("unknown provider is refused");
        assert_eq!(unknown.code, "provider_not_found");
        let plan = dispatch("supervisor.resolveProvider", json!({"providerId": "codex"}))
            .expect("resolve codex");
        assert_eq!(plan["plan"]["lane"], json!("codex_json_rpc"));
        assert!(
            dispatch_supervisor_operation("db.op", &json!({}), &sessions, &dispatcher).is_none()
        );
    }

    #[test]
    fn handshake_timeout_closes_peer_before_tracking_socket_is_dropped() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let mut client = TestClient {
            stream: TcpStream::connect(listener.local_addr().unwrap()).expect("connect"),
            decoder: FrameDecoder::new(FRAME_LIMIT),
        };
        let (stream, _) = listener.accept().expect("accept");
        let incoming = crate::shutdown::IncomingSockets::default();
        let slot = incoming.track(&stream).unwrap().unwrap();
        let stop = crate::shutdown::ListenerStop::new(&listener).unwrap();
        client
            .stream
            .set_read_timeout(Some(HANDSHAKE_TIMEOUT + Duration::from_secs(3)))
            .unwrap();
        let server = thread::spawn(move || {
            let _ = serve_connection(stream, test_handler(), Arc::from(TEST_TOKEN), stop);
        });
        client.expect_server_hello();
        client.expect_closed();
        drop(slot);
        server.join().unwrap();
    }

    #[test]
    fn handshake_timeout_does_not_expire_authenticated_idle_connections() {
        let (mut listener, mut pending) = spawn_server();
        pending.expect_server_hello();
        pending
            .stream
            .set_read_timeout(Some(HANDSHAKE_TIMEOUT + Duration::from_secs(3)))
            .expect("handshake timeout");
        let mut authenticated = TestClient::connect(&listener);
        authenticated.expect_server_hello();
        authenticated.send_hello();
        authenticated.write_json(&json!({"type": "ping", "id": 1}));
        assert_eq!(authenticated.read_json()["id"], json!(1));

        pending.expect_closed();
        authenticated.write_json(&json!({"type": "ping", "id": 2}));
        assert_eq!(authenticated.read_json()["id"], json!(2));
        listener.shutdown();
    }

    #[test]
    fn listener_refuses_connections_at_the_admission_limit() {
        let mut listener =
            FramedIpcListener::bind(test_handler(), TEST_TOKEN).expect("bind listener");
        let mut clients = Vec::new();
        for _ in 0..crate::shutdown::MAX_INCOMING_SOCKETS {
            let mut client = TestClient::connect(&listener);
            client.expect_server_hello();
            client.send_hello();
            client.write_json(&json!({"type": "ping"}));
            client.read_json();
            clients.push(client);
        }
        let mut refused = TestClient::connect(&listener);
        refused.expect_closed();
        listener.shutdown();
    }
    #[test]
    fn shutdown_unblocks_a_peer_that_does_not_read_the_response() {
        let (entered, received) = std::sync::mpsc::channel();
        let handler: Arc<FramedIpcHandler> = Arc::new(move |_| {
            let _ = entered.send(());
            Ok(json!({"body": "x".repeat(8 * 1024 * 1024)}))
        });
        let mut listener = FramedIpcListener::bind(handler, TEST_TOKEN).expect("bind listener");
        let mut client = TestClient::connect(&listener);
        client.expect_server_hello();
        client.send_hello();
        client.write_json(&json!({"type": "ping"}));
        received
            .recv_timeout(Duration::from_secs(5))
            .expect("handler entered");
        let (done, finished) = std::sync::mpsc::channel();
        let worker = thread::spawn(move || {
            listener.shutdown();
            let _ = done.send(());
        });
        let stopped = finished.recv_timeout(Duration::from_secs(5));
        let _ = client.stream.shutdown(Shutdown::Both);
        worker.join().expect("shutdown worker");
        assert!(stopped.is_ok(), "shutdown did not interrupt the connection");
    }

    #[test]
    fn shutdown_unblocks_idle_listener_and_reader_promptly() {
        let mut idle_listener =
            FramedIpcListener::bind(test_handler(), TEST_TOKEN).expect("bind idle listener");
        let idle_started = Instant::now();
        idle_listener.shutdown();
        assert!(idle_started.elapsed() < Duration::from_secs(2));

        let (mut listener, mut client) = spawn_server();
        client.expect_server_hello();
        client.send_hello();
        client.write_json(&json!({"type": "ping", "id": 1}));
        assert_eq!(client.read_json()["id"], json!(1));

        // Keep `client` connected and idle across `listener.shutdown()`.
        let started = Instant::now();
        listener.shutdown();
        assert!(started.elapsed() < Duration::from_secs(2));
        client.expect_closed();
    }
}
