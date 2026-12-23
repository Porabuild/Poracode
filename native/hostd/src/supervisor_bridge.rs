//! Client side of the versioned framed JSON IPC transport.
//!
//! `poracode-hostd` uses this bridge to dial a supervisor that listens on a
//! framed IPC socket and to command it over the same wire protocol the host
//! listener in [`crate::framed_ipc`] serves:
//! `[u32 BE payload_len][u8 frame_kind=0x01][UTF-8 JSON payload]`, capped at
//! 16 MiB per payload.
//!
//! The handshake mirrors the listener but with the roles swapped. The bridge
//! writes one
//! `{"kind":"hello","protocolVersion":1,"role":"host","token":"..."}` frame,
//! requires the peer's first frame to be a version-1
//! `{"kind":"hello","role":"supervisor"}` hello, and otherwise fails the
//! connection closed before any request is sent. The session token is
//! presented once and never retained.
//!
//! After the handshake, [`SupervisorBridgeClient::request`] writes
//! `{"id":"...","type":"<method>","payload":...}` and waits for the matching
//! `{"replyTo":"<id>","ok":true,"data":...}` or
//! `{"replyTo":"<id>","ok":false,"error":"..."}` frame. Replies may arrive out
//! of order; every request waits on its own channel. Frames without
//! `replyTo` (flow-control and thread events) are pushed to the event
//! receiver returned by [`SupervisorBridgeClient::take_event_receiver`].
//! Malformed frames, PTY frames on the JSON channel, a repeated hello, or a
//! dead peer fail the bridge closed and reject every pending request.

use crate::socket::PrivateClone as _;
use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
#[cfg(unix)]
use std::os::unix::net::UnixStream;
#[cfg(unix)]
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use poracode_framing::{Frame, FrameDecoder, FrameError, FrameLimit, encode_json_frame};
use serde_json::{Value, json};

use crate::framed_ipc::{
    FRAMED_IPC_MAX_FRAME_BYTES, FRAMED_IPC_PROTOCOL_VERSION, FRAMED_IPC_ROLE_HOST,
    FRAMED_IPC_ROLE_SUPERVISOR, FramedIpcError, FramedIpcHello,
};
use crate::native_supervisor::generation::model_run_timeout;

const FRAME_LIMIT: FrameLimit = FrameLimit::new(FRAMED_IPC_MAX_FRAME_BYTES);
/// Bound on the peer hello exchange.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
/// Match the relay HTTP deadline so stalled RPCs release their handler slots.
const RPC_TIMEOUT: Duration = Duration::from_secs(30);
/// Reader buffer per `read` call.
const READ_BUFFER_BYTES: usize = 64 * 1024;
const REQUEST_ID_PREFIX: &str = "hostd";

/// Where the supervisor's framed IPC listener is reachable.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SupervisorBridgeAddress {
    /// A TCP endpoint, normally a loopback address.
    Tcp(SocketAddr),
    /// A Unix domain socket path.
    #[cfg(unix)]
    Unix(PathBuf),
}

impl From<SocketAddr> for SupervisorBridgeAddress {
    fn from(address: SocketAddr) -> Self {
        Self::Tcp(address)
    }
}

#[cfg(unix)]
impl From<PathBuf> for SupervisorBridgeAddress {
    fn from(path: PathBuf) -> Self {
        Self::Unix(path)
    }
}

/// Why the bridge failed or a request was rejected.
#[derive(Debug)]
pub enum SupervisorBridgeError {
    /// Transport, framing, JSON, or handshake failure.
    Transport(FramedIpcError),
    /// The supervisor answered with `ok: false`.
    Reply(String),
    /// The bridge (or the supervisor connection) closed before completion.
    Closed(String),
}

impl std::fmt::Display for SupervisorBridgeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Transport(error) => error.fmt(f),
            Self::Reply(message) => write!(f, "supervisor rejected the request: {message}"),
            Self::Closed(detail) => write!(f, "supervisor bridge is closed: {detail}"),
        }
    }
}

impl std::error::Error for SupervisorBridgeError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Transport(error) => Some(error),
            Self::Reply(_) | Self::Closed(_) => None,
        }
    }
}

impl From<FramedIpcError> for SupervisorBridgeError {
    fn from(error: FramedIpcError) -> Self {
        Self::Transport(error)
    }
}

impl From<io::Error> for SupervisorBridgeError {
    fn from(error: io::Error) -> Self {
        Self::Transport(FramedIpcError::Io(error))
    }
}

impl From<FrameError> for SupervisorBridgeError {
    fn from(error: FrameError) -> Self {
        Self::Transport(FramedIpcError::Frame(error))
    }
}

impl From<serde_json::Error> for SupervisorBridgeError {
    fn from(error: serde_json::Error) -> Self {
        Self::Transport(FramedIpcError::Json(error))
    }
}

/// The connected transport, either TCP or (on Unix) a domain socket.
enum Stream {
    Tcp(TcpStream),
    #[cfg(unix)]
    Unix(UnixStream),
}

impl Stream {
    fn connect(address: &SupervisorBridgeAddress) -> io::Result<Self> {
        match address {
            SupervisorBridgeAddress::Tcp(address) => TcpStream::connect(address).map(Self::Tcp),
            #[cfg(unix)]
            SupervisorBridgeAddress::Unix(path) => UnixStream::connect(path).map(Self::Unix),
        }
    }

    fn prepare(&self) {
        match self {
            Self::Tcp(stream) => {
                let _ = stream.set_nodelay(true);
            }
            #[cfg(unix)]
            Self::Unix(_) => {}
        }
    }

    fn try_clone(&self) -> io::Result<Self> {
        match self {
            Self::Tcp(stream) => stream.try_clone_private().map(Self::Tcp),
            #[cfg(unix)]
            Self::Unix(stream) => stream.try_clone().map(Self::Unix),
        }
    }

    fn set_read_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        match self {
            Self::Tcp(stream) => stream.set_read_timeout(timeout),
            #[cfg(unix)]
            Self::Unix(stream) => stream.set_read_timeout(timeout),
        }
    }

    fn set_write_timeout(&self, timeout: Duration) -> io::Result<()> {
        match self {
            Self::Tcp(stream) => stream.set_write_timeout(Some(timeout)),
            #[cfg(unix)]
            Self::Unix(stream) => stream.set_write_timeout(Some(timeout)),
        }
    }

    fn shutdown(&self) -> io::Result<()> {
        let result = match self {
            Self::Tcp(stream) => stream.shutdown(Shutdown::Both),
            #[cfg(unix)]
            Self::Unix(stream) => stream.shutdown(Shutdown::Both),
        };
        // On macOS a Unix-domain peer that already closed the socket makes
        // `shutdown` fail with ENOTCONN. The connection is already torn down,
        // so the caller's postcondition holds; surfacing it would turn a
        // benign teardown race into a spurious `close` failure.
        match result {
            Err(error) if error.kind() == io::ErrorKind::NotConnected => Ok(()),
            other => other,
        }
    }
}

impl Read for Stream {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        match self {
            Self::Tcp(stream) => stream.read(buffer),
            #[cfg(unix)]
            Self::Unix(stream) => stream.read(buffer),
        }
    }
}

impl Write for Stream {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        match self {
            Self::Tcp(stream) => stream.write(buffer),
            #[cfg(unix)]
            Self::Unix(stream) => stream.write(buffer),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            Self::Tcp(stream) => stream.flush(),
            #[cfg(unix)]
            Self::Unix(stream) => stream.flush(),
        }
    }
}

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn write_json(stream: &mut Stream, value: &Value) -> Result<(), SupervisorBridgeError> {
    let payload = serde_json::to_vec(value)?;
    let frame = encode_json_frame(FRAME_LIMIT, &payload)?;
    stream.write_all(&frame)?;
    stream.flush()?;
    Ok(())
}

fn handshake_error(detail: impl Into<String>) -> SupervisorBridgeError {
    SupervisorBridgeError::Transport(FramedIpcError::Handshake(detail.into()))
}

fn validate_peer_hello(hello: &FramedIpcHello) -> Result<(), SupervisorBridgeError> {
    if hello.kind != "hello" {
        return Err(handshake_error("malformed supervisor hello"));
    }
    if hello.protocol_version != FRAMED_IPC_PROTOCOL_VERSION {
        return Err(handshake_error(format!(
            "protocol version mismatch: peer {}, local {FRAMED_IPC_PROTOCOL_VERSION}",
            hello.protocol_version
        )));
    }
    if hello.role != FRAMED_IPC_ROLE_SUPERVISOR {
        return Err(handshake_error(format!(
            "role mismatch: peer {}, expected {FRAMED_IPC_ROLE_SUPERVISOR}",
            hello.role
        )));
    }
    Ok(())
}

/// Read the peer's first frame, bounded by [`HANDSHAKE_TIMEOUT`].
fn read_handshake_frame(
    stream: &mut Stream,
    decoder: &mut FrameDecoder,
) -> Result<Value, SupervisorBridgeError> {
    let deadline = Instant::now() + HANDSHAKE_TIMEOUT;
    let mut buffer = [0u8; 4096];
    loop {
        if let Some(frame) = decoder.next()? {
            return match frame {
                Frame::Json(payload) => Ok(serde_json::from_slice(payload)?),
                Frame::PtyOutput(_) => Err(handshake_error(
                    "supervisor sent a PTY frame during the handshake",
                )),
            };
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(handshake_error(
                "timed out waiting for the supervisor hello",
            ));
        }
        stream.set_read_timeout(Some(remaining))?;
        match stream.read(&mut buffer) {
            Ok(0) => {
                return Err(handshake_error(
                    "supervisor closed the connection during the handshake",
                ));
            }
            Ok(count) => decoder.push(&buffer[..count]),
            Err(error)
                if error.kind() == io::ErrorKind::WouldBlock
                    || error.kind() == io::ErrorKind::TimedOut => {}
            Err(error) => return Err(error.into()),
        }
    }
}

/// Write the host hello and validate the supervisor hello.
fn perform_handshake(
    stream: &mut Stream,
    token: &str,
) -> Result<FrameDecoder, SupervisorBridgeError> {
    let hello = FramedIpcHello {
        kind: "hello".to_owned(),
        protocol_version: FRAMED_IPC_PROTOCOL_VERSION,
        role: FRAMED_IPC_ROLE_HOST.to_owned(),
        token: Some(token.to_owned()),
    };
    write_json(stream, &serde_json::to_value(hello)?)?;
    let mut decoder = FrameDecoder::new(FRAME_LIMIT);
    let value = read_handshake_frame(stream, &mut decoder)?;
    let peer: FramedIpcHello =
        serde_json::from_value(value).map_err(|_| handshake_error("malformed supervisor hello"))?;
    validate_peer_hello(&peer)?;
    Ok(decoder)
}

/// One settled request outcome, kept distinct so a connection failure is not
/// misreported as a supervisor refusal.
enum ReplyOutcome {
    Data(Value),
    Refused(String),
    Closed(String),
}

type ReplySender = Sender<ReplyOutcome>;

/// State shared between the client handle and the reader thread.
struct BridgeState {
    closed: AtomicBool,
    pending: Mutex<HashMap<String, ReplySender>>,
}

impl BridgeState {
    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// Mark the bridge closed; returns whether this call observed the edge.
    fn mark_closed(&self) -> bool {
        !self.closed.swap(true, Ordering::SeqCst)
    }

    fn fail_requests(&self, detail: &str) {
        let pending = std::mem::take(&mut *lock_unpoisoned(&self.pending));
        for (_, sender) in pending {
            let _ = sender.send(ReplyOutcome::Closed(detail.to_owned()));
        }
    }

    /// Route one post-handshake frame to its request or the event receiver.
    fn dispatch(&self, value: Value, events: &Sender<Value>) -> Result<(), String> {
        if value.get("kind").and_then(Value::as_str) == Some("hello") {
            return Err("supervisor repeated its handshake".to_owned());
        }
        if let Some(reply_to) = value.get("replyTo").and_then(Value::as_str) {
            let outcome = match value.get("ok").and_then(Value::as_bool) {
                Some(true) => ReplyOutcome::Data(value.get("data").cloned().unwrap_or(Value::Null)),
                Some(false) => ReplyOutcome::Refused(
                    value
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("supervisor request failed")
                        .to_owned(),
                ),
                None => {
                    return Err(format!("supervisor reply for {reply_to} has no boolean ok"));
                }
            };
            if let Some(sender) = lock_unpoisoned(&self.pending).remove(reply_to) {
                let _ = sender.send(outcome);
            }
            return Ok(());
        }
        let _ = events.send(value);
        Ok(())
    }
}

fn read_until_closed(
    reader: &mut Stream,
    decoder: &mut FrameDecoder,
    state: &BridgeState,
    events: &Sender<Value>,
) -> String {
    let mut buffer = [0u8; READ_BUFFER_BYTES];
    loop {
        if state.is_closed() {
            return "supervisor bridge closed".to_owned();
        }
        while let Some(frame) = match decoder.next() {
            Ok(frame) => frame,
            Err(error) => return format!("supervisor frame error: {error}"),
        } {
            match frame {
                Frame::Json(payload) => {
                    let value = match serde_json::from_slice(payload) {
                        Ok(value) => value,
                        Err(error) => {
                            return format!("supervisor sent invalid JSON: {error}");
                        }
                    };
                    if let Err(detail) = state.dispatch(value, events) {
                        return detail;
                    }
                }
                Frame::PtyOutput(_) => {
                    return "supervisor sent a PTY output frame on the JSON channel".to_owned();
                }
            }
        }
        match reader.read(&mut buffer) {
            Ok(0) => return "supervisor closed the connection".to_owned(),
            Ok(count) => decoder.push(&buffer[..count]),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return format!("supervisor connection failed: {error}"),
        }
    }
}

fn reader_loop(
    mut reader: Stream,
    mut decoder: FrameDecoder,
    state: Arc<BridgeState>,
    events: Sender<Value>,
) {
    // The reader owns the only sender. EOF and local shutdown therefore wake
    // blocked consumers after the last queued event has been delivered.
    let detail = read_until_closed(&mut reader, &mut decoder, &state, &events);
    let _ = reader.shutdown();
    state.mark_closed();
    state.fail_requests(&detail);
}

/// A connected host-side client for one supervisor well-known socket.
///
/// Construction performs the hello exchange; a peer that is not a version-1
/// supervisor fails [`SupervisorBridgeClient::connect`]. Dropping the client
/// closes the connection and joins the reader thread.
pub struct SupervisorBridgeClient {
    state: Arc<BridgeState>,
    writer: Mutex<Stream>,
    event_receiver: Mutex<Option<Receiver<Value>>>,
    reader: Mutex<Option<JoinHandle<()>>>,
    next_request_id: AtomicU64,
}

impl SupervisorBridgeClient {
    /// Connect, authenticate as the host role, and validate the supervisor
    /// hello. `token` is the listener's shared session token.
    pub fn connect(
        address: SupervisorBridgeAddress,
        token: impl Into<String>,
    ) -> Result<Self, SupervisorBridgeError> {
        let token = token.into();
        if token.is_empty() {
            return Err(handshake_error("session token must not be empty"));
        }
        let mut stream = Stream::connect(&address)?;
        stream.prepare();
        stream.set_write_timeout(RPC_TIMEOUT)?;
        let decoder = match perform_handshake(&mut stream, &token) {
            Ok(decoder) => decoder,
            Err(error) => {
                let _ = stream.shutdown();
                return Err(error);
            }
        };
        stream.set_read_timeout(None)?;
        let reader_stream = stream.try_clone()?;
        let (event_sender, event_receiver) = mpsc::channel();
        let state = Arc::new(BridgeState {
            closed: AtomicBool::new(false),
            pending: Mutex::new(HashMap::new()),
        });
        let reader_state = Arc::clone(&state);
        let reader = match thread::Builder::new()
            .name("hostd-supervisor-bridge".to_owned())
            .spawn(move || reader_loop(reader_stream, decoder, reader_state, event_sender))
        {
            Ok(handle) => handle,
            Err(error) => {
                let _ = stream.shutdown();
                return Err(error.into());
            }
        };
        Ok(Self {
            state,
            writer: Mutex::new(stream),
            event_receiver: Mutex::new(Some(event_receiver)),
            reader: Mutex::new(Some(reader)),
            next_request_id: AtomicU64::new(0),
        })
    }

    /// Whether the bridge has been closed or the supervisor connection died.
    pub fn is_closed(&self) -> bool {
        self.state.is_closed()
    }

    /// Take the receiver for supervisor push events (flow-control, thread
    /// events, and other frames without `replyTo`). Only the first call
    /// returns a receiver; the channel is unbounded, so the consumer must
    /// keep draining it.
    pub fn take_event_receiver(&self) -> Option<Receiver<Value>> {
        lock_unpoisoned(&self.event_receiver).take()
    }

    /// Send one correlated request and wait up to 30 seconds for its reply.
    ///
    /// Replies may arrive in any order; correlation keys on the generated
    /// request id. A supervisor `ok: false` reply becomes
    /// [`SupervisorBridgeError::Reply`], and a closed or broken connection
    /// becomes [`SupervisorBridgeError::Closed`] for every pending request.
    pub fn request(&self, method: &str, payload: Value) -> Result<Value, SupervisorBridgeError> {
        self.request_with_timeout(method, payload, reply_timeout(method))
    }

    fn request_with_timeout(
        &self,
        method: &str,
        payload: Value,
        timeout: Duration,
    ) -> Result<Value, SupervisorBridgeError> {
        if self.state.is_closed() {
            return Err(SupervisorBridgeError::Closed(
                "supervisor bridge is closed".to_owned(),
            ));
        }
        let id = format!(
            "{REQUEST_ID_PREFIX}-{}",
            self.next_request_id.fetch_add(1, Ordering::SeqCst)
        );
        let (sender, receiver) = mpsc::channel();
        lock_unpoisoned(&self.state.pending).insert(id.clone(), sender);
        if self.state.is_closed() {
            lock_unpoisoned(&self.state.pending).remove(&id);
            return Err(SupervisorBridgeError::Closed(
                "supervisor bridge is closed".to_owned(),
            ));
        }
        let request = json!({
            "id": id,
            "type": method,
            "payload": payload,
        });
        let mut writer = lock_unpoisoned(&self.writer);
        if let Err(error) = write_json(&mut writer, &request) {
            let _ = writer.shutdown();
            drop(writer);
            lock_unpoisoned(&self.state.pending).remove(&id);
            self.state.mark_closed();
            self.state.fail_requests("supervisor bridge write failed");
            return Err(error);
        }
        drop(writer);
        match receiver.recv_timeout(timeout) {
            Ok(ReplyOutcome::Data(value)) => Ok(value),
            Ok(ReplyOutcome::Refused(message)) => Err(SupervisorBridgeError::Reply(message)),
            Ok(ReplyOutcome::Closed(detail)) => Err(SupervisorBridgeError::Closed(detail)),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                lock_unpoisoned(&self.state.pending).remove(&id);
                Err(io::Error::new(io::ErrorKind::TimedOut, "supervisor reply timed out").into())
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(SupervisorBridgeError::Closed(
                "supervisor bridge closed before the reply arrived".to_owned(),
            )),
        }
    }

    /// Close the connection and join the reader. Idempotent; every pending
    /// request is rejected with [`SupervisorBridgeError::Closed`].
    pub fn close(&self) -> Result<(), SupervisorBridgeError> {
        let first_close = self.state.mark_closed();
        let shutdown = if first_close {
            lock_unpoisoned(&self.writer).shutdown()
        } else {
            Ok(())
        };
        self.state.fail_requests("supervisor bridge closed");
        if let Some(reader) = lock_unpoisoned(&self.reader).take() {
            let _ = reader.join();
        }
        shutdown.map_err(SupervisorBridgeError::from)
    }
}

impl Drop for SupervisorBridgeClient {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

/// How long to wait for the reply to `method`. A model run gets its own
/// deadline first, so the supervisor's answer is what ends it.
fn reply_timeout(method: &str) -> Duration {
    model_run_timeout(method).unwrap_or_default() + RPC_TIMEOUT
}

#[cfg(test)]
#[allow(clippy::expect_used)]
pub(crate) mod fake;

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::atomic::AtomicUsize;

    const TEST_TOKEN: &str = "hostd-framed-session-token";
    const TEST_LIMIT: FrameLimit = FrameLimit::new(FRAMED_IPC_MAX_FRAME_BYTES);
    const TEST_READ_TIMEOUT: Duration = Duration::from_secs(10);
    const TEST_POLL: Duration = Duration::from_millis(100);
    const TEST_WAIT: Duration = Duration::from_secs(5);

    type TestHandler = dyn Fn(&mut TestPeer, Value) + Send + Sync;

    struct TestPeer {
        stream: TcpStream,
        decoder: FrameDecoder,
        shutdown: Arc<AtomicBool>,
    }

    impl TestPeer {
        fn send_json(&mut self, value: &Value) {
            write_test_json(&mut self.stream, value);
        }

        fn read_json(&mut self) -> Option<Value> {
            read_test_json(&mut self.stream, &mut self.decoder, Some(&self.shutdown))
        }

        fn close(&mut self) {
            let _ = self.stream.shutdown(Shutdown::Both);
        }
    }

    fn write_test_json<W: Write>(writer: &mut W, value: &Value) {
        let payload = serde_json::to_vec(value).expect("test JSON");
        let frame = encode_json_frame(TEST_LIMIT, &payload).expect("test frame");
        writer.write_all(&frame).expect("write test frame");
        writer.flush().expect("flush test frame");
    }

    fn read_test_json<R: Read>(
        reader: &mut R,
        decoder: &mut FrameDecoder,
        shutdown: Option<&AtomicBool>,
    ) -> Option<Value> {
        let deadline = Instant::now() + TEST_READ_TIMEOUT;
        loop {
            if shutdown.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
                return None;
            }
            match decoder.next() {
                Ok(Some(Frame::Json(payload))) => {
                    return Some(serde_json::from_slice(payload).expect("test JSON payload"));
                }
                Ok(Some(Frame::PtyOutput(_))) => panic!("unexpected PTY frame"),
                Ok(None) => {}
                Err(error) => panic!("test frame decode failed: {error}"),
            }
            if Instant::now() >= deadline {
                return None;
            }
            let mut buffer = [0u8; 4096];
            match reader.read(&mut buffer) {
                Ok(0) => return None,
                Ok(count) => decoder.push(&buffer[..count]),
                Err(error)
                    if error.kind() == io::ErrorKind::WouldBlock
                        || error.kind() == io::ErrorKind::TimedOut => {}
                Err(_) => return None,
            }
        }
    }

    /// A loopback supervisor listener that performs the real hello exchange
    /// and hands each post-handshake request to the test handler.
    struct TestSupervisor {
        address: SocketAddr,
        shutdown: Arc<AtomicBool>,
        accept: Option<JoinHandle<()>>,
        hellos: Arc<Mutex<Vec<Value>>>,
    }

    impl TestSupervisor {
        fn start(role: &'static str, protocol_version: u32, on_request: Arc<TestHandler>) -> Self {
            let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind test supervisor");
            listener
                .set_nonblocking(true)
                .expect("nonblocking test listener");
            let address = listener.local_addr().expect("test listener address");
            let shutdown = Arc::new(AtomicBool::new(false));
            let hellos = Arc::new(Mutex::new(Vec::new()));
            let accept_shutdown = Arc::clone(&shutdown);
            let accept_hellos = Arc::clone(&hellos);
            let accept = thread::spawn(move || {
                while !accept_shutdown.load(Ordering::SeqCst) {
                    match listener.accept() {
                        Ok((stream, _)) => serve_test_connection(
                            stream,
                            role,
                            protocol_version,
                            &on_request,
                            &accept_hellos,
                            &accept_shutdown,
                        ),
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(5));
                        }
                        Err(_) => return,
                    }
                }
            });
            Self {
                address,
                shutdown,
                accept: Some(accept),
                hellos,
            }
        }

        fn hellos(&self) -> Vec<Value> {
            lock_unpoisoned(&self.hellos).clone()
        }
    }

    impl Drop for TestSupervisor {
        fn drop(&mut self) {
            self.shutdown.store(true, Ordering::SeqCst);
            if let Some(accept) = self.accept.take() {
                let _ = accept.join();
            }
        }
    }

    fn serve_test_connection(
        stream: TcpStream,
        role: &'static str,
        protocol_version: u32,
        on_request: &Arc<TestHandler>,
        hellos: &Mutex<Vec<Value>>,
        shutdown: &Arc<AtomicBool>,
    ) {
        let _ = stream.set_nodelay(true);
        let _ = stream.set_read_timeout(Some(TEST_POLL));
        let mut peer = TestPeer {
            stream,
            decoder: FrameDecoder::new(TEST_LIMIT),
            shutdown: Arc::clone(shutdown),
        };
        let Some(hello_value) = peer.read_json() else {
            return;
        };
        lock_unpoisoned(hellos).push(hello_value.clone());
        let Ok(hello) = serde_json::from_value::<FramedIpcHello>(hello_value) else {
            return;
        };
        let authenticated = hello.kind == "hello"
            && hello.protocol_version == FRAMED_IPC_PROTOCOL_VERSION
            && hello.role == FRAMED_IPC_ROLE_HOST
            && hello.token.as_deref() == Some(TEST_TOKEN);
        if !authenticated {
            // A real supervisor closes before sending its hello when the
            // presented token or role is wrong.
            peer.close();
            return;
        }
        peer.send_json(&json!({
            "kind": "hello",
            "protocolVersion": protocol_version,
            "role": role,
        }));
        loop {
            if peer.shutdown.load(Ordering::SeqCst) {
                return;
            }
            let Some(request) = peer.read_json() else {
                return;
            };
            on_request(&mut peer, request);
        }
    }

    fn connect(
        supervisor: &TestSupervisor,
        token: &str,
    ) -> Result<SupervisorBridgeClient, SupervisorBridgeError> {
        SupervisorBridgeClient::connect(SupervisorBridgeAddress::Tcp(supervisor.address), token)
    }

    fn reply(peer: &mut TestPeer, request: &Value, data: Value) {
        peer.send_json(&json!({
            "replyTo": request.get("id").cloned().unwrap_or(Value::Null),
            "ok": true,
            "data": data,
        }));
    }

    #[test]
    fn a_model_run_is_awaited_for_longer_than_it_may_take() {
        for (method, run) in [
            ("generateMemoryText", 120),
            ("judgeExperimentSnapshot", 300),
        ] {
            assert!(reply_timeout(method) > Duration::from_secs(run), "{method}");
        }
        assert_eq!(reply_timeout("ping"), RPC_TIMEOUT);
    }

    #[test]
    fn a_missing_reply_releases_the_request_and_late_replies_are_ignored() {
        let stalled = Mutex::new(None);
        let handler: Arc<TestHandler> = Arc::new(move |peer, request| {
            if request["type"] == "stall" {
                *lock_unpoisoned(&stalled) = Some(request);
            } else {
                let late = lock_unpoisoned(&stalled).take().expect("stalled request");
                reply(peer, &late, json!("late"));
                reply(peer, &request, json!("current"));
            }
        });
        let supervisor = TestSupervisor::start(
            FRAMED_IPC_ROLE_SUPERVISOR,
            FRAMED_IPC_PROTOCOL_VERSION,
            handler,
        );
        let client = connect(&supervisor, TEST_TOKEN).expect("connect");
        assert!(matches!(
            client.request_with_timeout("stall", Value::Null, Duration::from_millis(50)),
            Err(SupervisorBridgeError::Transport(FramedIpcError::Io(error)))
                if error.kind() == io::ErrorKind::TimedOut
        ));
        assert!(lock_unpoisoned(&client.state.pending).is_empty());
        assert_eq!(
            client.request("ping", Value::Null).expect("reply"),
            json!("current")
        );
    }

    #[test]
    fn connects_with_a_host_hello_and_round_trips_a_request() {
        let requests = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&requests);
        let handler: Arc<TestHandler> = Arc::new(move |peer, request| {
            lock_unpoisoned(&captured).push(request.clone());
            reply(peer, &request, json!({ "admission": "open" }));
        });
        let supervisor = TestSupervisor::start(
            FRAMED_IPC_ROLE_SUPERVISOR,
            FRAMED_IPC_PROTOCOL_VERSION,
            handler,
        );

        let client = connect(&supervisor, TEST_TOKEN).expect("connect");
        let result = client
            .request("getResourceAdmissionStatus", json!({ "threadId": "t1" }))
            .expect("request");
        assert_eq!(result, json!({ "admission": "open" }));

        let hellos = supervisor.hellos();
        assert_eq!(hellos.len(), 1, "{hellos:?}");
        assert_eq!(hellos[0]["kind"], json!("hello"), "{}", hellos[0]);
        assert_eq!(hellos[0]["role"], json!(FRAMED_IPC_ROLE_HOST));
        assert_eq!(
            hellos[0]["protocolVersion"],
            json!(FRAMED_IPC_PROTOCOL_VERSION)
        );
        assert_eq!(hellos[0]["token"], json!(TEST_TOKEN));

        let requests = requests.lock().expect("requests");
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0]["type"], json!("getResourceAdmissionStatus"));
        assert_eq!(requests[0]["payload"], json!({ "threadId": "t1" }));
        assert!(
            requests[0]["id"]
                .as_str()
                .is_some_and(|id| id.starts_with("hostd-")),
            "{}",
            requests[0]
        );
        drop(requests);
        client.close().expect("close");
    }

    #[test]
    fn wrong_supervisor_role_fails_closed_before_any_request() {
        let requests = Arc::new(AtomicUsize::new(0));
        let captured = Arc::clone(&requests);
        let handler: Arc<TestHandler> = Arc::new(move |peer, request| {
            captured.fetch_add(1, Ordering::SeqCst);
            reply(peer, &request, json!({}));
        });
        // The peer pretends to be a host: the bridge must reject the hello.
        let supervisor =
            TestSupervisor::start(FRAMED_IPC_ROLE_HOST, FRAMED_IPC_PROTOCOL_VERSION, handler);

        let error = match connect(&supervisor, TEST_TOKEN) {
            Ok(_) => panic!("a host-role supervisor hello must be refused"),
            Err(error) => error,
        };
        assert!(
            matches!(
                &error,
                SupervisorBridgeError::Transport(FramedIpcError::Handshake(detail))
                    if detail.contains("role mismatch")
            ),
            "{error}"
        );
        assert_eq!(requests.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn wrong_protocol_version_fails_closed_before_any_request() {
        let handler: Arc<TestHandler> = Arc::new(|peer, request| reply(peer, &request, json!({})));
        let supervisor = TestSupervisor::start(
            FRAMED_IPC_ROLE_SUPERVISOR,
            FRAMED_IPC_PROTOCOL_VERSION + 1,
            handler,
        );

        let error = match connect(&supervisor, TEST_TOKEN) {
            Ok(_) => panic!("a mismatched supervisor protocol version must be refused"),
            Err(error) => error,
        };
        assert!(
            matches!(
                &error,
                SupervisorBridgeError::Transport(FramedIpcError::Handshake(detail))
                    if detail.contains("protocol version mismatch")
            ),
            "{error}"
        );
    }

    #[test]
    fn wrong_session_token_is_refused_before_the_bridge_opens() {
        let requests = Arc::new(AtomicUsize::new(0));
        let captured = Arc::clone(&requests);
        let handler: Arc<TestHandler> = Arc::new(move |peer, request| {
            captured.fetch_add(1, Ordering::SeqCst);
            reply(peer, &request, json!({}));
        });
        let supervisor = TestSupervisor::start(
            FRAMED_IPC_ROLE_SUPERVISOR,
            FRAMED_IPC_PROTOCOL_VERSION,
            handler,
        );

        let error = match connect(&supervisor, "not-the-session-token") {
            Ok(_) => panic!("a supervisor that rejects the token must fail the connect"),
            Err(error) => error,
        };
        assert!(
            matches!(
                &error,
                SupervisorBridgeError::Transport(
                    FramedIpcError::Handshake(_) | FramedIpcError::Io(_)
                )
            ),
            "{error}"
        );
        let hellos = supervisor.hellos();
        assert_eq!(hellos.len(), 1, "{hellos:?}");
        assert_eq!(hellos[0]["token"], json!("not-the-session-token"));
        assert_eq!(requests.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn correlates_out_of_order_replies_and_dispatches_push_events() {
        let deferred: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&deferred);
        let handler: Arc<TestHandler> =
            Arc::new(
                move |peer, request| match request.get("type").and_then(Value::as_str) {
                    Some("slow") => {
                        peer.send_json(&json!({
                            "type": "thread-runtime-event",
                            "threadId": "t1",
                            "seq": 1,
                        }));
                        lock_unpoisoned(&captured).push(request);
                    }
                    Some("fast") => reply(peer, &request, json!({ "fast": true })),
                    Some("flush") => {
                        peer.send_json(&json!({
                            "type": "thread-runtime-event",
                            "threadId": "t1",
                            "seq": 2,
                        }));
                        let pending: Vec<Value> = std::mem::take(&mut *lock_unpoisoned(&captured));
                        for request in pending {
                            reply(peer, &request, json!({ "slow": true }));
                        }
                        reply(peer, &request, json!({ "flushed": true }));
                    }
                    other => peer.send_json(&json!({
                        "replyTo": request.get("id").cloned().unwrap_or(Value::Null),
                        "ok": false,
                        "error": format!("unexpected request {other:?}"),
                    })),
                },
            );
        let supervisor = TestSupervisor::start(
            FRAMED_IPC_ROLE_SUPERVISOR,
            FRAMED_IPC_PROTOCOL_VERSION,
            handler,
        );

        let client = Arc::new(connect(&supervisor, TEST_TOKEN).expect("connect"));
        let events = client.take_event_receiver().expect("event receiver");
        let slow_client = Arc::clone(&client);
        let slow = thread::spawn(move || slow_client.request("slow", json!({ "n": 1 })));

        // The slow request stays pending; its push event must still arrive.
        let first_event = events.recv_timeout(TEST_WAIT).expect("first push event");
        assert_eq!(first_event["type"], json!("thread-runtime-event"));
        assert_eq!(first_event["seq"], json!(1));

        let fast = client.request("fast", json!({})).expect("fast reply");
        assert_eq!(fast, json!({ "fast": true }));
        let flushed = client.request("flush", json!({})).expect("flush reply");
        assert_eq!(flushed, json!({ "flushed": true }));

        let slow = slow.join().expect("slow request thread");
        assert_eq!(slow.expect("slow reply"), json!({ "slow": true }));
        let second_event = events.recv_timeout(TEST_WAIT).expect("second push event");
        assert_eq!(second_event["seq"], json!(2));
        client.close().expect("close");
    }

    #[test]
    fn close_disconnects_cleanly_and_rejects_further_requests() {
        let handler: Arc<TestHandler> = Arc::new(|peer, request| {
            reply(peer, &request, json!({ "pong": true }));
        });
        let supervisor = TestSupervisor::start(
            FRAMED_IPC_ROLE_SUPERVISOR,
            FRAMED_IPC_PROTOCOL_VERSION,
            handler,
        );

        let client = connect(&supervisor, TEST_TOKEN).expect("connect");
        assert_eq!(
            client.request("ping", json!({})).expect("ping"),
            json!({ "pong": true })
        );
        let events = client.take_event_receiver().expect("events");
        client.close().expect("close");
        assert!(matches!(
            events.try_recv(),
            Err(mpsc::TryRecvError::Disconnected)
        ));
        assert!(client.is_closed());
        assert!(
            matches!(
                client.request("ping", json!({})),
                Err(SupervisorBridgeError::Closed(_))
            ),
            "a closed bridge must reject new requests"
        );
        client.close().expect("idempotent close");
    }

    #[test]
    fn pending_requests_fail_when_the_supervisor_drops_the_connection() {
        let handler: Arc<TestHandler> = Arc::new(|peer, _request| {
            let _ = peer.stream.shutdown(Shutdown::Both);
        });
        let supervisor = TestSupervisor::start(
            FRAMED_IPC_ROLE_SUPERVISOR,
            FRAMED_IPC_PROTOCOL_VERSION,
            handler,
        );

        let client = connect(&supervisor, TEST_TOKEN).expect("connect");
        let events = client.take_event_receiver().expect("events");
        let error = client
            .request("hang", json!({}))
            .expect_err("a dropped peer must fail the pending request");
        match error {
            SupervisorBridgeError::Closed(detail) => {
                assert!(detail.contains("closed"), "{detail}");
            }
            other => panic!("expected a closed-bridge failure, got {other:?}"),
        }
        assert!(matches!(
            events.recv_timeout(TEST_WAIT),
            Err(mpsc::RecvTimeoutError::Disconnected)
        ));
        assert!(client.is_closed());
        assert!(matches!(
            client.request("ping", json!({})),
            Err(SupervisorBridgeError::Closed(_))
        ));
    }

    #[test]
    fn an_oversized_supervisor_frame_fails_the_pending_request() {
        let handler: Arc<TestHandler> = Arc::new(|peer, _request| {
            let mut header = u32::try_from(FRAMED_IPC_MAX_FRAME_BYTES + 1)
                .expect("limit fits u32")
                .to_be_bytes()
                .to_vec();
            header.push(poracode_framing::FRAME_KIND_JSON);
            let _ = peer.stream.write_all(&header);
            let _ = peer.stream.flush();
        });
        let supervisor = TestSupervisor::start(
            FRAMED_IPC_ROLE_SUPERVISOR,
            FRAMED_IPC_PROTOCOL_VERSION,
            handler,
        );

        let client = connect(&supervisor, TEST_TOKEN).expect("connect");
        let events = client.take_event_receiver().expect("events");
        let error = client
            .request("oversize", json!({}))
            .expect_err("an oversized frame must fail the pending request");
        match error {
            SupervisorBridgeError::Closed(detail) => {
                assert!(detail.contains("exceeds"), "{detail}");
            }
            other => panic!("expected a closed-bridge failure, got {other:?}"),
        }
        assert!(matches!(
            events.recv_timeout(TEST_WAIT),
            Err(mpsc::RecvTimeoutError::Disconnected)
        ));
        assert!(client.is_closed());
    }

    #[cfg(unix)]
    #[test]
    fn connects_over_a_unix_domain_socket() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("supervisor.sock");
        let listener = std::os::unix::net::UnixListener::bind(&path).expect("bind unix socket");
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept unix client");
            stream
                .set_read_timeout(Some(TEST_READ_TIMEOUT))
                .expect("unix read timeout");
            let mut decoder = FrameDecoder::new(TEST_LIMIT);
            let hello = read_test_json(&mut stream, &mut decoder, None).expect("host hello");
            assert_eq!(hello["role"], json!(FRAMED_IPC_ROLE_HOST), "{hello}");
            assert_eq!(hello["token"], json!(TEST_TOKEN), "{hello}");
            write_test_json(
                &mut stream,
                &json!({
                    "kind": "hello",
                    "protocolVersion": FRAMED_IPC_PROTOCOL_VERSION,
                    "role": FRAMED_IPC_ROLE_SUPERVISOR,
                }),
            );
            let request = read_test_json(&mut stream, &mut decoder, None).expect("request");
            write_test_json(
                &mut stream,
                &json!({
                    "replyTo": request.get("id").cloned().unwrap_or(Value::Null),
                    "ok": true,
                    "data": { "unix": true },
                }),
            );
        });

        let client =
            SupervisorBridgeClient::connect(SupervisorBridgeAddress::Unix(path), TEST_TOKEN)
                .expect("connect unix");
        assert_eq!(
            client.request("ping", json!({})).expect("ping"),
            json!({ "unix": true })
        );
        client.close().expect("close");
        server.join().expect("unix test server");
    }
}
