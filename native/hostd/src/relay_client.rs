//! Rust host-side client for the v3 Poracode relay protocol.
//!
//! The host dials the relay's `GET /host` WebSocket endpoint, registers its
//! `serverId` with the shared `secret` (plus the optional `originSecret`), and
//! then serves relay-dispatched HTTP requests on the same control socket. Each
//! `req` frame is handed to a pluggable callback and answered with a `res`
//! frame; WebSocket pings are answered with pongs so the relay's heartbeat
//! keeps the link alive.
//!
//! The wire contract mirrors `native/relay-server/src/protocol.rs` and
//! `src/shared/remote/relayProtocol.ts`: protocol version 3 is exact, client
//! frames are masked, server frames must be unmasked, and unknown or malformed
//! frames are dropped without disturbing the control link. Registration
//! rejection (Close 1008) and protocol violations fail closed before
//! [`RelayHostClient::connect`] returns, so callers never see a half-open
//! relay link. This module is self-contained apart from the workspace crates
//! already used by `hostd`; the small base64/SHA-1 helpers are local because
//! `ws.rs` keeps its copies private.

use std::collections::BTreeMap;
use std::fmt;
use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};
use uuid::Uuid;

mod events;
mod forward_ws;
mod http_stream;
pub use events::EventTarget;
use events::Events;
pub use http_stream::RelayStream;

/// A TLS session is shared by the reader and writer. Plain sockets retain
/// independent handles so reads never delay writes.
enum RelayTransport {
    Woken(Box<RelayTransport>, Arc<crate::ws::WsWake>),
    Plain(TcpStream),
    Tls(
        Arc<Mutex<rustls::StreamOwned<rustls::ClientConnection, TcpStream>>>,
        TcpStream,
    ),
}

impl RelayTransport {
    fn tls(session: rustls::ClientConnection, socket: TcpStream) -> io::Result<Self> {
        let readiness = socket.try_clone()?;
        Ok(Self::Tls(
            Arc::new(Mutex::new(rustls::StreamOwned::new(session, socket))),
            readiness,
        ))
    }

    fn socket(&self) -> &TcpStream {
        match self {
            Self::Plain(socket) | Self::Tls(_, socket) => socket,
            Self::Woken(inner, _) => inner.socket(),
        }
    }

    // Wait outside the TLS lock so a quiet reader never stalls a heartbeat or shutdown.
    fn wait_tls_read(&self, deadline: Option<Instant>) -> io::Result<()> {
        match self {
            Self::Plain(_) => Ok(()),
            Self::Tls(_, socket) => crate::http::wait_socket(socket, false, deadline),
            Self::Woken(inner, _) => inner.wait_tls_read(deadline),
        }
    }

    fn duplicate(&self) -> io::Result<Self> {
        match self {
            Self::Woken(inner, wake) => {
                Ok(Self::Woken(Box::new(inner.duplicate()?), Arc::clone(wake)))
            }
            Self::Plain(socket) => Ok(Self::Plain(socket.try_clone()?)),
            Self::Tls(session, socket) => Ok(Self::Tls(Arc::clone(session), socket.try_clone()?)),
        }
    }

    fn shutdown(&self, how: Shutdown) -> io::Result<()> {
        self.socket().shutdown(how)
    }
}

impl Read for RelayTransport {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            Self::Plain(socket) => socket.read(buf),
            Self::Tls(session, _) => lock(session).read(buf),
            Self::Woken(inner, _) => inner.read(buf),
        }
    }
}

impl Write for RelayTransport {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            Self::Woken(inner, wake) => {
                let deadline = Instant::now() + WRITE_TIMEOUT;
                loop {
                    let result = match inner.as_mut() {
                        Self::Plain(socket) => socket.write(buf),
                        Self::Tls(session, _) => lock(session).write(buf),
                        Self::Woken(_, _) => return Err(io::ErrorKind::InvalidInput.into()),
                    };
                    match result {
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                            let remaining = deadline.saturating_duration_since(Instant::now());
                            if remaining.is_zero() {
                                return Err(io::ErrorKind::TimedOut.into());
                            }
                            let ms = remaining
                                .as_nanos()
                                .div_ceil(1_000_000)
                                .min(i32::MAX as u128) as i32;
                            if !wake.wait_writable(inner.socket(), ms) {
                                return Err(io::ErrorKind::BrokenPipe.into());
                            }
                        }
                        result => return result,
                    }
                }
            }
            Self::Plain(socket) => {
                let deadline = Instant::now() + WRITE_TIMEOUT;
                loop {
                    match socket.write(buf) {
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                            if Instant::now() >= deadline {
                                return Err(io::ErrorKind::TimedOut.into());
                            }
                            crate::http::wait_socket(socket, true, Some(deadline))?;
                        }
                        result => return result,
                    }
                }
            }
            Self::Tls(session, socket) => {
                let deadline = Instant::now() + WRITE_TIMEOUT;
                loop {
                    match lock(session).write(buf) {
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                            if Instant::now() >= deadline {
                                return Err(io::Error::new(
                                    io::ErrorKind::TimedOut,
                                    "relay TLS write timed out",
                                ));
                            }
                        }
                        result => return result,
                    }
                    crate::http::wait_socket(socket, true, Some(deadline))?;
                }
            }
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            Self::Woken(inner, wake) => {
                let deadline = Instant::now() + WRITE_TIMEOUT;
                loop {
                    let result = match inner.as_mut() {
                        Self::Plain(socket) => socket.flush(),
                        Self::Tls(session, _) => lock(session).flush(),
                        Self::Woken(_, _) => return Err(io::ErrorKind::InvalidInput.into()),
                    };
                    match result {
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                            let remaining = deadline.saturating_duration_since(Instant::now());
                            if remaining.is_zero() {
                                return Err(io::ErrorKind::TimedOut.into());
                            }
                            let ms = remaining
                                .as_nanos()
                                .div_ceil(1_000_000)
                                .min(i32::MAX as u128) as i32;
                            if !wake.wait_writable(inner.socket(), ms) {
                                return Err(io::ErrorKind::BrokenPipe.into());
                            }
                        }
                        result => return result,
                    }
                }
            }
            Self::Plain(socket) => socket.flush(),
            Self::Tls(session, socket) => {
                let deadline = Instant::now() + WRITE_TIMEOUT;
                loop {
                    match lock(session).flush() {
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                            if Instant::now() >= deadline {
                                return Err(io::Error::new(
                                    io::ErrorKind::TimedOut,
                                    "relay TLS flush timed out",
                                ));
                            }
                        }
                        result => return result,
                    }
                    crate::http::wait_socket(socket, true, Some(deadline))?;
                }
            }
        }
    }
}

/// Exact relay control-protocol version (v3, binary `ws-data` fidelity).
pub const RELAY_PROTOCOL_VERSION: u32 = 3;

const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const OP_CONTINUATION: u8 = 0x0;
const OP_TEXT: u8 = 0x1;
const OP_BINARY: u8 = 0x2;
const OP_CLOSE: u8 = 0x8;
const OP_PING: u8 = 0x9;
const OP_PONG: u8 = 0xA;

const CLOSE_PROTOCOL_ERROR: u16 = 1002;
const CLOSE_INVALID_PAYLOAD: u16 = 1007;
const CLOSE_MESSAGE_TOO_BIG: u16 = 1009;
const CLOSE_NORMAL: u16 = 1000;

const RSV_MASK: u8 = 0x70;
/// Per-frame budget once the first byte of a frame has arrived.
const FRAME_READ_TIMEOUT: Duration = Duration::from_secs(30);
/// The relay accepts `register` within its 10 s registration window.
const REGISTRATION_TIMEOUT: Duration = Duration::from_secs(10);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const WRITE_TIMEOUT: Duration = Duration::from_secs(30);
const CONTROL_HEARTBEAT: Duration = Duration::from_secs(30);
const MAX_HANDSHAKE_HEAD_BYTES: usize = 16 * 1024;
/// Cumulative cap for one (possibly fragmented) control message. Matches the
/// relay's default 64 MiB body budget after base64 expansion and JSON framing.
const MAX_MESSAGE_BYTES: usize = 128 * 1024 * 1024;

/// Configuration for one relay host link.
#[derive(Clone)]
pub struct RelayClientConfig {
    /// Relay control address: `host:port`, optionally prefixed with
    /// `ws://`/`http://`. TLS is not implemented here, so `wss://`/`https://`
    /// are rejected.
    pub relay_addr: String,
    /// Server id claimed on the relay (`serverId`).
    pub server_id: String,
    /// Shared secret proving ownership of `server_id`.
    pub secret: String,
    /// Optional dedicated forward-origin namespace secret.
    pub origin_secret: Option<String>,
}

/// A tunneled HTTP request delivered by the relay (`req` frame).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelayRequest {
    pub id: String,
    pub method: String,
    pub path: String,
    pub headers: BTreeMap<String, String>,
    pub client_id: Option<String>,
    pub forward: Option<RelayForwardContext>,
    /// Decoded request body (empty when the frame omitted it).
    pub body: Vec<u8>,
}

/// Relay-derived forwarding context; never supplied by visitor headers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelayForwardContext {
    pub forward_id: String,
    pub origin: String,
}

/// The HTTP response a [`RelayRequest`] handler produces (`res` frame).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelayResponse {
    /// Honest HTTP status in `100..=599`; invalid values become `req-error`.
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    /// Raw `Set-Cookie` values, forwarded one entry each.
    pub set_cookies: Vec<String>,
    pub body: Vec<u8>,
}

impl Default for RelayResponse {
    fn default() -> Self {
        Self {
            status: 200,
            headers: BTreeMap::new(),
            set_cookies: Vec::new(),
            body: Vec::new(),
        }
    }
}

/// The accepted `registered` frame projected for callers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelayRegistration {
    pub server_id: String,
    pub public_url: String,
    pub forward_origin: Option<RelayForwardOrigin>,
    pub http_streaming: bool,
}

/// Relay-advertised forward origin (`registered.forwardOrigin`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelayForwardOrigin {
    pub base_url: String,
    pub owner_id: String,
}

/// Fail-closed connection/registration errors. Messages never include the
/// registration secret or credentials from tunneled requests.
#[derive(Debug)]
pub enum RelayClientError {
    InvalidConfig(&'static str),
    Io(io::Error),
    /// The HTTP upgrade did not produce a valid RFC 6455 handshake.
    Handshake(String),
    /// The relay closed the control socket during registration (auth or
    /// policy rejection, e.g. Close 1008).
    Rejected {
        code: Option<u16>,
        reason: String,
    },
    /// The relay violated the control protocol or sent an unusable
    /// `registered` frame.
    Protocol(&'static str),
}

impl fmt::Display for RelayClientError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidConfig(message) => write!(formatter, "invalid relay config: {message}"),
            Self::Io(error) => write!(formatter, "relay connection failed: {error}"),
            Self::Handshake(message) => write!(formatter, "relay handshake failed: {message}"),
            Self::Rejected { code, reason } => match code {
                Some(code) => write!(formatter, "relay rejected registration ({code}): {reason}"),
                None => write!(formatter, "relay rejected registration: {reason}"),
            },
            Self::Protocol(message) => write!(formatter, "relay protocol error: {message}"),
        }
    }
}

impl std::error::Error for RelayClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(error) => Some(error),
            _ => None,
        }
    }
}

impl From<io::Error> for RelayClientError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

type RequestHandler = dyn Fn(RelayRequest, &mut dyn RelayStream) -> RelayResponse + Send + Sync;
type StreamHandler = dyn Fn(RelayRequest, &mut dyn RelayStream) -> io::Result<()> + Send + Sync;

struct RequestDispatch {
    handler: Arc<RequestHandler>,
    stream_handler: Option<Arc<StreamHandler>>,
    streaming: bool,
    requests: http_stream::Requests,
}

type ResolveResult = io::Result<Vec<std::net::SocketAddr>>;

#[derive(Default)]
struct LinkState {
    stopped: bool,
    disconnected: bool,
    socket: Option<TcpStream>,
    resolver: Option<std::sync::mpsc::Receiver<ResolveResult>>,
    wake: Option<crate::ws::WsWakeSender>,
}

/// Signals link loss and interrupts a pending reconnect during shutdown.
#[derive(Default)]
pub struct RelayLinkSignal {
    state: Mutex<LinkState>,
    changed: Condvar,
}

impl RelayLinkSignal {
    pub fn stop(&self) {
        let mut state = lock(&self.state);
        state.stopped = true;
        if let Some(socket) = &state.socket {
            let _ = socket.shutdown(Shutdown::Both);
        }
        state.resolver = None;
        if let Some(wake) = &state.wake {
            wake.notify();
        }
        self.changed.notify_all();
    }

    pub fn wait_disconnected(&self) -> bool {
        let mut state = lock(&self.state);
        while !state.stopped && !state.disconnected {
            state = self.changed.wait(state).unwrap_or_else(|e| e.into_inner());
        }
        !state.stopped
    }

    pub fn wait_retry(&self, delay: Duration) -> bool {
        let state = lock(&self.state);
        let (state, _) = self
            .changed
            .wait_timeout_while(state, delay, |s| !s.stopped)
            .unwrap_or_else(|e| e.into_inner());
        !state.stopped
    }

    pub fn begin_attempt(&self) -> bool {
        let mut state = lock(&self.state);
        if state.stopped {
            return false;
        }
        state.disconnected = false;
        state.socket = None;
        state.wake = None;
        true
    }

    pub fn clear_socket(&self) {
        lock(&self.state).socket = None;
    }

    fn track(&self, socket: &TcpStream) -> io::Result<()> {
        let mut state = lock(&self.state);
        if state.stopped {
            return Err(io::ErrorKind::Interrupted.into());
        }
        state.socket = Some(socket.try_clone()?);
        Ok(())
    }

    fn resolve(
        self: &Arc<Self>,
        host: &str,
        port: u16,
        timeout: Duration,
    ) -> io::Result<Vec<std::net::SocketAddr>> {
        let deadline = Instant::now() + timeout;
        let mut state = lock(&self.state);
        if state.stopped {
            return Err(io::ErrorKind::Interrupted.into());
        }
        if state.resolver.is_none() {
            let host = host.to_owned();
            let signal = Arc::downgrade(self);
            let (tx, rx) = std::sync::mpsc::sync_channel(1);
            thread::Builder::new()
                .name("relay-resolve".into())
                .spawn(move || {
                    let result = (host.as_str(), port).to_socket_addrs().map(|a| a.collect());
                    if let Some(signal) = signal.upgrade() {
                        let _state = lock(&signal.state);
                        let _ = tx.send(result);
                        signal.changed.notify_all();
                    }
                })?;
            state.resolver = Some(rx);
        }
        loop {
            if state.stopped {
                return Err(io::ErrorKind::Interrupted.into());
            }
            if let Some(receiver) = &state.resolver {
                match receiver.try_recv() {
                    Ok(result) => {
                        state.resolver = None;
                        return result;
                    }
                    Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                        state.resolver = None;
                        return Err(io::ErrorKind::NotFound.into());
                    }
                    Err(std::sync::mpsc::TryRecvError::Empty) => {}
                }
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                // Keep the receiver so the next attempt joins this lookup instead
                // of starting another potentially blocked system resolver.
                return Err(io::ErrorKind::TimedOut.into());
            }
            let (next, _) = self
                .changed
                .wait_timeout(state, remaining)
                .unwrap_or_else(|e| e.into_inner());
            state = next;
        }
    }

    fn track_wake(&self, wake: crate::ws::WsWakeSender) -> io::Result<()> {
        let mut state = lock(&self.state);
        if state.stopped {
            wake.notify();
            return Err(io::ErrorKind::Interrupted.into());
        }
        state.wake = Some(wake);
        Ok(())
    }

    fn disconnected(&self) {
        let mut state = lock(&self.state);
        state.disconnected = true;
        self.changed.notify_all();
    }
}

/// A connected, registered relay host link.
///
/// The background pump owns the read side and runs until the relay closes the
/// socket, a protocol violation occurs, or [`Self::close`] is called. Dropping
/// the client closes the link.
pub struct RelayHostClient {
    registration: RelayRegistration,
    writer: Arc<Mutex<RelayTransport>>,
    shutdown: Arc<AtomicBool>,
    running: Arc<AtomicBool>,
    pump: Option<JoinHandle<()>>,
    wake: crate::ws::WsWakeSender,
    socket: TcpStream,
}

impl fmt::Debug for RelayHostClient {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RelayHostClient")
            .field("registration", &self.registration)
            .field("running", &self.is_running())
            .finish_non_exhaustive()
    }
}

impl RelayHostClient {
    /// Dial the relay, register this host, validate `registered`, and start
    /// the background pump. `handler` runs on that pump thread for each
    /// incoming `req` frame; it should return promptly so heartbeats and later
    /// requests are not delayed.
    pub fn connect<H>(config: RelayClientConfig, handler: H) -> Result<Self, RelayClientError>
    where
        H: Fn(RelayRequest) -> RelayResponse + Send + Sync + 'static,
    {
        Self::connect_inner(config, None, move |request, _| handler(request), None, None)
    }

    pub fn connect_with_events<H, S>(
        config: RelayClientConfig,
        target: EventTarget,
        handler: H,
        stream_handler: S,
        signal: Arc<RelayLinkSignal>,
        reconnecting: bool,
    ) -> Result<Self, RelayClientError>
    where
        H: Fn(RelayRequest, &mut dyn RelayStream) -> RelayResponse + Send + Sync + 'static,
        S: Fn(RelayRequest, &mut dyn RelayStream) -> io::Result<()> + Send + Sync + 'static,
    {
        if target.hop.is_empty() || !target.hop.bytes().all(|byte| (0x21..=0x7e).contains(&byte)) {
            return Err(RelayClientError::InvalidConfig("invalid relay hop"));
        }
        Self::connect_inner(
            config,
            Some(target),
            handler,
            Some(Arc::new(stream_handler)),
            Some((signal, reconnecting)),
        )
    }

    fn connect_inner<H>(
        config: RelayClientConfig,
        event_target: Option<EventTarget>,
        handler: H,
        stream_handler: Option<Arc<StreamHandler>>,
        signal: Option<(Arc<RelayLinkSignal>, bool)>,
    ) -> Result<Self, RelayClientError>
    where
        H: Fn(RelayRequest, &mut dyn RelayStream) -> RelayResponse + Send + Sync + 'static,
    {
        if config.server_id.is_empty() {
            return Err(RelayClientError::InvalidConfig(
                "server_id must not be empty",
            ));
        }
        if config.secret.is_empty() {
            return Err(RelayClientError::InvalidConfig("secret must not be empty"));
        }
        if matches!(config.origin_secret.as_deref(), Some("")) {
            return Err(RelayClientError::InvalidConfig(
                "origin_secret must not be empty when set",
            ));
        }
        let endpoint = relay_endpoint(&config.relay_addr)?;
        let authority = &endpoint.authority;

        let addresses: Vec<_> = if let Some((signal, true)) = &signal {
            signal.resolve(&endpoint.host, endpoint.port, HANDSHAKE_TIMEOUT)?
        } else {
            (endpoint.host.as_str(), endpoint.port)
                .to_socket_addrs()?
                .collect()
        };
        let mut last_error = None;
        let mut connected = None;
        for address in addresses {
            let reconnecting = matches!(&signal, Some((_, true)));
            if let Some((signal, true)) = &signal
                && lock(&signal.state).stopped
            {
                return Err(io::Error::from(io::ErrorKind::Interrupted).into());
            }
            let timeout = if reconnecting {
                Duration::from_secs(1)
            } else {
                Duration::from_secs(10)
            };
            match TcpStream::connect_timeout(&address, timeout) {
                Ok(socket) => {
                    connected = Some(socket);
                    break;
                }
                Err(error) => last_error = Some(error),
            }
        }
        let socket = connected.ok_or_else(|| {
            last_error.unwrap_or_else(|| {
                io::Error::new(
                    io::ErrorKind::AddrNotAvailable,
                    "relay address did not resolve",
                )
            })
        })?;
        if let Some((signal, _)) = &signal {
            signal.track(&socket)?;
        }
        socket.set_nodelay(true)?;
        socket.set_read_timeout(Some(HANDSHAKE_TIMEOUT))?;
        socket.set_write_timeout(Some(WRITE_TIMEOUT))?;
        let mut stream = if endpoint.tls {
            let config = crate::remote_http_bridge::build_unpinned_tls_config(Arc::new(
                rustls::crypto::aws_lc_rs::default_provider(),
            ))
            .map_err(io::Error::other)?;
            let name = rustls::pki_types::ServerName::try_from(endpoint.host.clone())
                .map_err(|_| RelayClientError::InvalidConfig("invalid relay TLS server name"))?;
            let mut session =
                rustls::ClientConnection::new(config, name).map_err(io::Error::other)?;
            let mut socket = socket;
            let deadline = Instant::now() + HANDSHAKE_TIMEOUT;
            while session.is_handshaking() {
                if Instant::now() >= deadline {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "relay TLS handshake timed out",
                    )
                    .into());
                }
                socket
                    .set_read_timeout(Some(deadline.saturating_duration_since(Instant::now())))?;
                match session.complete_io(&mut socket) {
                    Ok(_) => {}
                    Err(error)
                        if matches!(
                            error.kind(),
                            io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                        ) => {}
                    Err(error) => return Err(error.into()),
                }
            }
            socket.set_nonblocking(true)?;
            RelayTransport::tls(session, socket)?
        } else {
            RelayTransport::Plain(socket)
        };
        let write_stream = stream.duplicate()?;
        let writer = Arc::new(Mutex::new(write_stream));

        perform_handshake(&mut stream, authority, &endpoint.path)?;

        let register = register_frame(&config);
        write_text(&writer, &register)?;

        let mut reader = FrameReader::new(stream);
        let shutdown = Arc::new(AtomicBool::new(false));
        let registration = await_registration(&mut reader, &writer, &config.server_id, &shutdown)?;
        let wake = Arc::new(
            crate::ws::WsWake::new()
                .ok_or_else(|| io::Error::other("relay read wake unavailable"))?,
        );
        reader.stream.socket().set_nonblocking(true)?;
        {
            let mut stream = lock(&writer);
            let transport = stream.duplicate()?;
            *stream = RelayTransport::Woken(Box::new(transport), Arc::clone(&wake));
        }
        let reader_socket = reader.stream.socket().try_clone()?;
        let wake_sender = wake.sender();
        if let Some((signal, _)) = &signal {
            signal.track_wake(wake_sender.clone())?;
        }
        reader.wake = Some(wake);

        let running = Arc::new(AtomicBool::new(true));
        let handler: Arc<RequestHandler> = Arc::new(handler);
        let forward_registry = event_target
            .as_ref()
            .and_then(|target| target.forward_registry.clone());
        let events = event_target
            .map(|target| Events::new(target, Arc::clone(&writer)))
            .transpose()?;
        let publication = signal.as_ref().map(|(signal, _)| lock(&signal.state));
        if publication.as_ref().is_some_and(|state| state.stopped) {
            return Err(io::Error::from(io::ErrorKind::Interrupted).into());
        }
        if let Some(registry) = &forward_registry {
            let origin = verified_forward_origin(&config, &registration)?;
            registry
                .set_origin(origin)
                .map_err(|_| RelayClientError::Protocol("invalid forward origin"))?;
        }
        let pump_signal = signal.as_ref().map(|(signal, _)| Arc::clone(signal));
        let pump_registry = forward_registry.clone();
        let pump_writer = Arc::clone(&writer);
        let pump_shutdown = Arc::clone(&shutdown);
        let pump_running = Arc::clone(&running);
        let registration_streaming = registration.http_streaming;
        let pump = thread::Builder::new()
            .name("relay-client-pump".to_owned())
            .spawn(move || {
                pump_control_link(
                    &mut reader,
                    &pump_writer,
                    &RequestDispatch {
                        handler,
                        stream_handler,
                        streaming: registration_streaming,
                        requests: http_stream::Requests::default(),
                    },
                    &pump_shutdown,
                    &pump_running,
                    events.as_ref(),
                    CONTROL_HEARTBEAT,
                );
                if let Some(registry) = pump_registry {
                    let _ = registry.set_origin(None);
                }
                if let Some(signal) = pump_signal {
                    signal.disconnected();
                }
            })
            .map_err(|error| {
                if let Some(registry) = &forward_registry {
                    let _ = registry.set_origin(None);
                }
                RelayClientError::Io(error)
            })?;

        drop(publication);
        Ok(Self {
            registration,
            writer,
            shutdown,
            running,
            pump: Some(pump),
            wake: wake_sender,
            socket: reader_socket,
        })
    }

    /// The validated `registered` payload (`public_url` and optional forward
    /// origin).
    pub fn registration(&self) -> &RelayRegistration {
        &self.registration
    }

    /// Visitor base URL advertised by the relay.
    pub fn public_url(&self) -> &str {
        &self.registration.public_url
    }

    /// Whether the background pump is still serving the control socket.
    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::SeqCst)
    }

    /// Close the control socket (Close 1000), stop the pump, and wait for it
    /// to exit. Idempotent.
    pub fn close(&mut self) {
        if self.pump.is_none() {
            return;
        }
        // A peer can receive the final response before its writer releases the lock.
        // Keep the pump alive until Close is sent, but interrupt a stuck write.
        if let Ok(mut stream) = self.writer.try_lock() {
            self.shutdown.store(true, Ordering::SeqCst);
            self.wake.notify();
            let _ = write_masked_frame(
                &mut *stream,
                OP_CLOSE,
                &close_payload(CLOSE_NORMAL, "client closed"),
            );
        } else {
            thread::scope(|scope| {
                let (done, finished) = std::sync::mpsc::channel();
                let writer = &self.writer;
                scope.spawn(move || {
                    send_close(writer, CLOSE_NORMAL, "client closed");
                    let _ = done.send(());
                });
                let _ = finished.recv_timeout(Duration::from_millis(100));
                self.shutdown.store(true, Ordering::SeqCst);
                self.wake.notify();
            });
        }
        let _ = self.socket.shutdown(Shutdown::Both);
        if let Some(pump) = self.pump.take() {
            let _ = pump.join();
        }
        self.running.store(false, Ordering::SeqCst);
    }
}

impl Drop for RelayHostClient {
    fn drop(&mut self) {
        self.close();
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Normalize `relay_addr` to an `authority` suitable for `TcpStream::connect`
/// and the HTTP `Host` header.
struct RelayEndpoint {
    host: String,
    port: u16,
    authority: String,
    path: String,
    tls: bool,
}

fn relay_endpoint(raw: &str) -> Result<RelayEndpoint, RelayClientError> {
    let raw = raw.trim();
    let input = if raw.contains("://") {
        raw.to_owned()
    } else {
        format!("ws://{raw}")
    };
    let url = url::Url::parse(&input)
        .map_err(|_| RelayClientError::InvalidConfig("invalid relay URL"))?;
    let tls = match url.scheme() {
        "wss" | "https" => true,
        "ws" | "http" => false,
        _ => {
            return Err(RelayClientError::InvalidConfig(
                "unsupported relay URL scheme",
            ));
        }
    };
    if !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.query().is_some()
    {
        return Err(RelayClientError::InvalidConfig(
            "relay URL must not contain credentials, query, or fragment",
        ));
    }
    let host = url
        .host_str()
        .ok_or(RelayClientError::InvalidConfig("missing relay host"))?
        .trim_matches(['[', ']'])
        .to_owned();
    let port = url.port().unwrap_or(if tls { 443 } else { 80 });
    let authority = match url.port() {
        Some(port) => format!("{}:{port}", url.host_str().unwrap_or_default()),
        None => url.host_str().unwrap_or_default().to_owned(),
    };
    let path = if url.path() == "/" {
        "/host".to_owned()
    } else {
        url.path().to_owned()
    };
    Ok(RelayEndpoint {
        host,
        port,
        authority,
        path,
        tls,
    })
}

fn register_frame(config: &RelayClientConfig) -> Value {
    let mut frame = Map::new();
    frame.insert("t".to_owned(), json!("register"));
    frame.insert("protocolVersion".to_owned(), json!(RELAY_PROTOCOL_VERSION));
    frame.insert("serverId".to_owned(), json!(config.server_id));
    frame.insert("secret".to_owned(), json!(config.secret));
    if let Some(origin_secret) = &config.origin_secret {
        frame.insert("originSecret".to_owned(), json!(origin_secret));
    }
    Value::Object(frame)
}

fn perform_handshake(
    stream: &mut RelayTransport,
    authority: &str,
    path: &str,
) -> Result<(), RelayClientError> {
    let key = base64_encode(&Uuid::new_v4().into_bytes());
    let request = format!(
        "GET {path} HTTP/1.1\r\n\
         Host: {authority}\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Key: {key}\r\n\
         Sec-WebSocket-Version: 13\r\n\
         \r\n"
    );
    stream.write_all(request.as_bytes())?;
    stream.flush()?;

    let head = read_handshake_head(stream)?;
    validate_handshake(&head, &key)
}

fn read_handshake_head(stream: &mut RelayTransport) -> Result<Vec<u8>, RelayClientError> {
    let deadline = Instant::now() + HANDSHAKE_TIMEOUT;
    let mut head = Vec::with_capacity(512);
    let mut byte = [0u8; 1];
    loop {
        if Instant::now() >= deadline {
            return Err(RelayClientError::Handshake(
                "timed out reading the upgrade response".to_owned(),
            ));
        }
        if let RelayTransport::Plain(socket) = stream {
            socket.set_read_timeout(Some(deadline.saturating_duration_since(Instant::now())))?;
        }
        match stream.read(&mut byte) {
            Ok(0) => {
                return Err(RelayClientError::Handshake(
                    "relay closed during the upgrade".to_owned(),
                ));
            }
            Ok(_) => {
                head.push(byte[0]);
                if head.ends_with(b"\r\n\r\n") {
                    return Ok(head);
                }
                if head.len() > MAX_HANDSHAKE_HEAD_BYTES {
                    return Err(RelayClientError::Handshake(
                        "upgrade response head too large".to_owned(),
                    ));
                }
            }
            Err(error)
                if error.kind() == io::ErrorKind::WouldBlock
                    || error.kind() == io::ErrorKind::TimedOut =>
            {
                stream.wait_tls_read(Some(deadline))?;
                continue;
            }
            Err(error) => return Err(RelayClientError::Io(error)),
        }
    }
}

fn validate_handshake(head: &[u8], key: &str) -> Result<(), RelayClientError> {
    let text = String::from_utf8_lossy(head);
    let mut lines = text.split("\r\n");
    let status = lines.next().unwrap_or_default();
    if !status.starts_with("HTTP/1.1 101") {
        return Err(RelayClientError::Handshake(format!(
            "unexpected upgrade response: {status}"
        )));
    }
    let mut headers: BTreeMap<String, String> = BTreeMap::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        let Some((name, value)) = line.split_once(':') else {
            return Err(RelayClientError::Handshake(
                "malformed upgrade header".to_owned(),
            ));
        };
        headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_owned());
    }
    if !header_has_token(&headers, "upgrade", "websocket")
        || !header_has_token(&headers, "connection", "upgrade")
    {
        return Err(RelayClientError::Handshake(
            "upgrade headers missing".to_owned(),
        ));
    }
    let expected = compute_accept(key);
    if headers.get("sec-websocket-accept").map(String::as_str) != Some(expected.as_str()) {
        return Err(RelayClientError::Handshake(
            "invalid Sec-WebSocket-Accept".to_owned(),
        ));
    }
    Ok(())
}

fn header_has_token(headers: &BTreeMap<String, String>, name: &str, token: &str) -> bool {
    headers.get(name).is_some_and(|value| {
        value
            .split(',')
            .any(|part| part.trim().eq_ignore_ascii_case(token))
    })
}

fn await_registration(
    reader: &mut FrameReader,
    writer: &Arc<Mutex<RelayTransport>>,
    expected_server_id: &str,
    shutdown: &AtomicBool,
) -> Result<RelayRegistration, RelayClientError> {
    let deadline = Instant::now() + REGISTRATION_TIMEOUT;
    loop {
        if Instant::now() >= deadline {
            return Err(RelayClientError::Protocol(
                "timed out waiting for registered",
            ));
        }
        match reader.read_frame(Some(deadline), Some(deadline), shutdown) {
            ReadOutcome::Timeout => continue,
            ReadOutcome::Closed => {
                return Err(RelayClientError::Handshake(
                    "relay closed before registration".to_owned(),
                ));
            }
            ReadOutcome::Shutdown => {
                return Err(RelayClientError::Protocol("registration interrupted"));
            }
            ReadOutcome::ProtocolError(code) => {
                send_close(writer, code, "protocol error");
                return Err(RelayClientError::Protocol(
                    "relay violated RFC 6455 during registration",
                ));
            }
            ReadOutcome::Frame(frame) => match frame.opcode {
                OP_CLOSE => {
                    let (code, reason) = parse_close(&frame.payload);
                    return Err(RelayClientError::Rejected { code, reason });
                }
                OP_PING => {
                    send_pong(writer, &frame.payload);
                }
                OP_TEXT => {
                    let Ok(value) = serde_json::from_slice::<Value>(&frame.payload) else {
                        continue;
                    };
                    if value.get("t").and_then(Value::as_str) == Some("ping") {
                        send_text_pong(writer, &value);
                        continue;
                    }
                    return parse_registered(&value, expected_server_id);
                }
                _ => {}
            },
        }
    }
}

fn parse_registered(
    value: &Value,
    expected_server_id: &str,
) -> Result<RelayRegistration, RelayClientError> {
    let object = value
        .as_object()
        .ok_or(RelayClientError::Protocol("registered must be an object"))?;
    if object.get("t").and_then(Value::as_str) != Some("registered") {
        return Err(RelayClientError::Protocol("expected registered"));
    }
    let server_id = non_empty_string(object.get("serverId"))
        .ok_or(RelayClientError::Protocol("registered.serverId missing"))?;
    if server_id != expected_server_id {
        return Err(RelayClientError::Protocol(
            "relay registered a different host",
        ));
    }
    let public_url = non_empty_string(object.get("publicUrl"))
        .filter(|url| valid_public_url(url))
        .ok_or(RelayClientError::Protocol(
            "registered.publicUrl is not an http(s) URL",
        ))?;
    let forward_origin = match object.get("forwardOrigin") {
        None => None,
        Some(raw) => Some(parse_forward_origin(raw)?),
    };
    Ok(RelayRegistration {
        server_id,
        public_url,
        forward_origin,
        http_streaming: object.get("httpStreaming").and_then(Value::as_bool) == Some(true),
    })
}

fn verified_forward_origin(
    config: &RelayClientConfig,
    registration: &RelayRegistration,
) -> Result<Option<RelayForwardOrigin>, RelayClientError> {
    let Some(origin) = &registration.forward_origin else {
        return Ok(None);
    };
    let secret = config
        .origin_secret
        .as_deref()
        .ok_or(RelayClientError::Protocol("invalid forward owner"))?;
    let owner = crate::forward_auth::derive_forward_owner(secret, &config.server_id)
        .map_err(|_| RelayClientError::Protocol("invalid forward owner"))?;
    if owner != origin.owner_id {
        return Err(RelayClientError::Protocol("invalid forward owner"));
    }
    Ok(Some(origin.clone()))
}
fn parse_forward_origin(value: &Value) -> Result<RelayForwardOrigin, RelayClientError> {
    let object = value.as_object().ok_or(RelayClientError::Protocol(
        "forwardOrigin must be an object",
    ))?;
    Ok(RelayForwardOrigin {
        base_url: non_empty_string(object.get("baseUrl"))
            .ok_or(RelayClientError::Protocol("forwardOrigin.baseUrl missing"))?,
        owner_id: non_empty_string(object.get("ownerId"))
            .ok_or(RelayClientError::Protocol("forwardOrigin.ownerId missing"))?,
    })
}

fn non_empty_string(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

fn valid_public_url(value: &str) -> bool {
    value
        .strip_prefix("http://")
        .or_else(|| value.strip_prefix("https://"))
        .is_some_and(|rest| !rest.is_empty() && !rest.starts_with('/'))
}

struct ControlHeartbeat {
    interval: Duration,
    next_tick: Instant,
    awaiting_pong: bool,
}

impl ControlHeartbeat {
    fn new(interval: Duration) -> Self {
        Self {
            interval,
            next_tick: Instant::now() + interval,
            awaiting_pong: false,
        }
    }

    fn tick_due(&self) -> bool {
        Instant::now() >= self.next_tick
    }

    fn sent_ping(&mut self) {
        self.awaiting_pong = true;
        self.next_tick = Instant::now() + self.interval;
    }

    fn received_pong(&mut self) {
        self.awaiting_pong = false;
    }
}

fn pump_control_link(
    reader: &mut FrameReader,
    writer: &Arc<Mutex<RelayTransport>>,
    dispatch: &RequestDispatch,
    shutdown: &AtomicBool,
    running: &AtomicBool,
    events: Option<&Events>,
    heartbeat_interval: Duration,
) {
    let mut fragment_opcode: Option<u8> = None;
    let mut fragment_data: Vec<u8> = Vec::new();
    let mut heartbeat = ControlHeartbeat::new(heartbeat_interval);
    loop {
        if shutdown.load(Ordering::SeqCst) {
            break;
        }
        if heartbeat.tick_due() {
            if heartbeat.awaiting_pong || write_control_frame(writer, OP_PING, &[]).is_err() {
                break;
            }
            heartbeat.sent_ping();
        }
        match reader.read_frame(
            Some(heartbeat.next_tick),
            heartbeat.awaiting_pong.then_some(heartbeat.next_tick),
            shutdown,
        ) {
            ReadOutcome::Timeout => continue,
            ReadOutcome::Closed | ReadOutcome::Shutdown => break,
            ReadOutcome::ProtocolError(code) => {
                send_close(writer, code, "protocol error");
                break;
            }
            ReadOutcome::Frame(frame) => match frame.opcode {
                OP_CLOSE => {
                    {
                        let mut stream = lock(writer);
                        let _ = write_masked_frame(&mut *stream, OP_CLOSE, &frame.payload);
                        let _ = stream.shutdown(Shutdown::Both);
                    }
                    break;
                }
                OP_PING => {
                    send_pong(writer, &frame.payload);
                }
                OP_PONG => heartbeat.received_pong(),
                OP_TEXT | OP_BINARY => {
                    if fragment_opcode.is_some() {
                        send_close(writer, CLOSE_PROTOCOL_ERROR, "protocol error");
                        break;
                    }
                    if frame.fin {
                        if !handle_data_frame(
                            writer,
                            dispatch,
                            events,
                            frame.opcode,
                            &frame.payload,
                        ) {
                            break;
                        }
                    } else {
                        fragment_opcode = Some(frame.opcode);
                        fragment_data = frame.payload;
                    }
                }
                OP_CONTINUATION => {
                    let Some(opcode) = fragment_opcode else {
                        send_close(writer, CLOSE_PROTOCOL_ERROR, "protocol error");
                        break;
                    };
                    if fragment_data.len() + frame.payload.len() > MAX_MESSAGE_BYTES {
                        send_close(writer, CLOSE_MESSAGE_TOO_BIG, "message too big");
                        break;
                    }
                    fragment_data.extend_from_slice(&frame.payload);
                    if frame.fin {
                        let complete = std::mem::take(&mut fragment_data);
                        fragment_opcode = None;
                        if !handle_data_frame(writer, dispatch, events, opcode, &complete) {
                            break;
                        }
                    }
                }
                _ => break,
            },
        }
    }
    dispatch.requests.cancel_all();
    if let Some(events) = events {
        events.close();
    }
    running.store(false, Ordering::SeqCst);
    let _ = lock(writer).shutdown(Shutdown::Both);
}

fn handle_data_frame(
    writer: &Arc<Mutex<RelayTransport>>,
    dispatch: &RequestDispatch,
    events: Option<&Events>,
    opcode: u8,
    payload: &[u8],
) -> bool {
    if opcode == OP_BINARY {
        if let Some(events) = events {
            events.binary(payload);
        }
        return true;
    }
    if opcode != OP_TEXT {
        // Protocol v3 binary control messages carry ws-channel payloads; the
        // HTTP relay path implemented here drops them rather than corrupting
        // them through text coercion.
        return true;
    }
    let Ok(text) = std::str::from_utf8(payload) else {
        send_close(writer, CLOSE_INVALID_PAYLOAD, "invalid utf-8");
        return false;
    };
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return true;
    };
    match value.get("t").and_then(Value::as_str) {
        Some("ws-open" | "ws-data" | "ws-close") => {
            if let Some(events) = events {
                events.frame(&value);
            }
        }
        Some("ping") => send_text_pong(writer, &value),
        Some("req-cancel") => {
            if let Some(id) = value.get("id").and_then(Value::as_str) {
                dispatch.requests.cancel(id);
            }
        }
        Some("req") => {
            if let Some(request) = parse_request(&value) {
                dispatch.requests.start(
                    writer,
                    &dispatch.handler,
                    dispatch.stream_handler.as_ref(),
                    dispatch.streaming,
                    request,
                );
            }
        }
        _ => {}
    }
    true
}

fn parse_request(value: &Value) -> Option<RelayRequest> {
    let object = value.as_object()?;
    if object.get("t").and_then(Value::as_str) != Some("req") {
        return None;
    }
    let id = non_empty_string(object.get("id"))?;
    let method = non_empty_string(object.get("method"))?;
    let path = object.get("path")?.as_str()?;
    if !path.starts_with('/') {
        return None;
    }
    let headers = parse_headers(object.get("headers"))?;
    let client_id = match object.get("clientId") {
        None => None,
        Some(raw) => Some(raw.as_str()?.to_owned()),
    };
    let forward = match object.get("forward") {
        None => None,
        Some(raw) => Some(parse_forward_context(raw)?),
    };
    let body = match object.get("body") {
        None => Vec::new(),
        Some(raw) => base64_decode(raw.as_str()?)?,
    };
    Some(RelayRequest {
        id,
        method,
        path: path.to_owned(),
        headers,
        client_id,
        forward,
        body,
    })
}

fn parse_headers(value: Option<&Value>) -> Option<BTreeMap<String, String>> {
    let object = value?.as_object()?;
    let mut headers = BTreeMap::new();
    for (name, value) in object {
        headers.insert(name.clone(), value.as_str()?.to_owned());
    }
    Some(headers)
}

fn parse_forward_context(value: &Value) -> Option<RelayForwardContext> {
    let object = value.as_object()?;
    Some(RelayForwardContext {
        forward_id: non_empty_string(object.get("forwardId"))?,
        origin: non_empty_string(object.get("origin"))?,
    })
}

fn response_frame(id: &str, response: &RelayResponse) -> Value {
    let headers: Map<String, Value> = response
        .headers
        .iter()
        .map(|(name, value)| (name.clone(), Value::String(value.clone())))
        .collect();
    let mut frame = Map::new();
    frame.insert("t".to_owned(), json!("res"));
    frame.insert("id".to_owned(), json!(id));
    frame.insert("status".to_owned(), json!(response.status));
    frame.insert("headers".to_owned(), Value::Object(headers));
    if !response.set_cookies.is_empty() {
        frame.insert("setCookies".to_owned(), json!(response.set_cookies));
    }
    frame.insert("body".to_owned(), json!(base64_encode(&response.body)));
    Value::Object(frame)
}

fn request_error_frame(id: &str, message: &str) -> Value {
    json!({"t": "req-error", "id": id, "message": message})
}

fn send_text_pong(writer: &Arc<Mutex<RelayTransport>>, ping: &Value) {
    let mut pong = Map::new();
    pong.insert("t".to_owned(), json!("pong"));
    if let Some(id) = ping.get("id") {
        pong.insert("id".to_owned(), id.clone());
    }
    let _ = write_text(writer, &Value::Object(pong));
}

fn send_pong(writer: &Arc<Mutex<RelayTransport>>, payload: &[u8]) {
    let _ = write_control_frame(writer, OP_PONG, payload);
}

fn send_close(writer: &Arc<Mutex<RelayTransport>>, code: u16, reason: &str) {
    let _ = write_control_frame(writer, OP_CLOSE, &close_payload(code, reason));
}

fn write_control_frame(
    writer: &Arc<Mutex<RelayTransport>>,
    opcode: u8,
    payload: &[u8],
) -> io::Result<()> {
    let mut stream = lock(writer);
    let result = write_masked_frame(&mut *stream, opcode, payload);
    if result.is_err() {
        // A partial frame makes the shared link unusable for every channel.
        let _ = stream.shutdown(Shutdown::Both);
    }
    result
}

fn write_text(writer: &Arc<Mutex<RelayTransport>>, value: &Value) -> io::Result<()> {
    let text = serde_json::to_string(value)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    write_control_frame(writer, OP_TEXT, text.as_bytes())
}

/// Write one FIN, masked client frame. RFC 6455 requires client frames to be
/// masked, and the relay closes the link with 1002 otherwise.
fn write_masked_frame(stream: &mut impl Write, opcode: u8, payload: &[u8]) -> io::Result<()> {
    let mask = random_mask();
    let mut frame = Vec::with_capacity(payload.len() + 14);
    frame.push(0x80 | opcode);
    if payload.len() < 126 {
        #[allow(clippy::cast_possible_truncation)]
        frame.push(0x80 | payload.len() as u8);
    } else if payload.len() <= u16::MAX as usize {
        #[allow(clippy::cast_possible_truncation)]
        frame.extend_from_slice(&[0x80 | 126, (payload.len() as u16 >> 8) as u8]);
        #[allow(clippy::cast_possible_truncation)]
        frame.push((payload.len() as u16 & 0xff) as u8);
    } else {
        frame.push(0x80 | 127);
        #[allow(clippy::cast_possible_truncation)]
        frame.extend_from_slice(&(payload.len() as u64).to_be_bytes());
    }
    frame.extend_from_slice(&mask);
    for (index, byte) in payload.iter().enumerate() {
        frame.push(byte ^ mask[index % 4]);
    }
    stream.write_all(&frame)?;
    stream.flush()
}

fn random_mask() -> [u8; 4] {
    let bytes = Uuid::new_v4().into_bytes();
    [bytes[0], bytes[1], bytes[2], bytes[3]]
}

fn close_payload(code: u16, reason: &str) -> Vec<u8> {
    let mut payload = code.to_be_bytes().to_vec();
    let mut end = reason.len().min(123);
    while end > 0 && !reason.is_char_boundary(end) {
        end -= 1;
    }
    payload.extend_from_slice(&reason.as_bytes()[..end]);
    payload
}

fn parse_close(payload: &[u8]) -> (Option<u16>, String) {
    if payload.len() >= 2 {
        (
            Some(u16::from_be_bytes([payload[0], payload[1]])),
            String::from_utf8_lossy(&payload[2..]).into_owned(),
        )
    } else {
        (None, String::new())
    }
}

struct Frame {
    fin: bool,
    opcode: u8,
    payload: Vec<u8>,
}

enum ReadOutcome {
    Frame(Frame),
    Timeout,
    Closed,
    Shutdown,
    ProtocolError(u16),
}

/// Masked-client / unmasked-server RFC 6455 reader with fragmentation
/// reassembly and a per-frame deadline once the first byte arrives.
struct FrameReader {
    stream: RelayTransport,
    buffer: Vec<u8>,
    position: usize,
    max_message: usize,
    wake: Option<Arc<crate::ws::WsWake>>,
}

impl FrameReader {
    fn new(stream: RelayTransport) -> Self {
        Self {
            stream,
            buffer: Vec::new(),
            position: 0,
            max_message: MAX_MESSAGE_BYTES,
            wake: None,
        }
    }

    fn read_frame(
        &mut self,
        deadline: Option<Instant>,
        frame_limit: Option<Instant>,
        shutdown: &AtomicBool,
    ) -> ReadOutcome {
        let mut first = [0u8; 1];
        match self.read_exact(&mut first, deadline, shutdown) {
            ReadStatus::Ok => {}
            ReadStatus::Timeout => return ReadOutcome::Timeout,
            ReadStatus::Shutdown => return ReadOutcome::Shutdown,
            ReadStatus::Closed => return ReadOutcome::Closed,
        }
        let frame_deadline = Some(
            frame_limit.map_or(Instant::now() + FRAME_READ_TIMEOUT, |limit| {
                limit.min(Instant::now() + FRAME_READ_TIMEOUT)
            }),
        );
        let mut head = [first[0], 0u8];
        match self.read_exact(&mut head[1..], frame_deadline, shutdown) {
            ReadStatus::Ok => {}
            ReadStatus::Timeout => return ReadOutcome::Closed,
            ReadStatus::Shutdown => return ReadOutcome::Shutdown,
            ReadStatus::Closed => return ReadOutcome::Closed,
        }
        let fin = head[0] & 0x80 != 0;
        let opcode = head[0] & 0x0f;
        if head[0] & RSV_MASK != 0
            || !matches!(
                opcode,
                OP_CONTINUATION | OP_TEXT | OP_BINARY | OP_CLOSE | OP_PING | OP_PONG
            )
        {
            return ReadOutcome::ProtocolError(CLOSE_PROTOCOL_ERROR);
        }
        if head[1] & 0x80 != 0 {
            // The relay is a server; masked server frames are a protocol error.
            return ReadOutcome::ProtocolError(CLOSE_PROTOCOL_ERROR);
        }
        let mut length = u64::from(head[1] & 0x7f);
        if length == 126 {
            let mut extended = [0u8; 2];
            match self.read_exact(&mut extended, frame_deadline, shutdown) {
                ReadStatus::Ok => {}
                ReadStatus::Timeout => return ReadOutcome::Closed,
                ReadStatus::Shutdown => return ReadOutcome::Shutdown,
                ReadStatus::Closed => return ReadOutcome::Closed,
            }
            length = u64::from(u16::from_be_bytes(extended));
        } else if length == 127 {
            let mut extended = [0u8; 8];
            match self.read_exact(&mut extended, frame_deadline, shutdown) {
                ReadStatus::Ok => {}
                ReadStatus::Timeout => return ReadOutcome::Closed,
                ReadStatus::Shutdown => return ReadOutcome::Shutdown,
                ReadStatus::Closed => return ReadOutcome::Closed,
            }
            length = u64::from_be_bytes(extended);
        }
        if opcode >= OP_CLOSE && (!fin || length > 125) {
            return ReadOutcome::ProtocolError(CLOSE_PROTOCOL_ERROR);
        }
        if opcode == OP_CLOSE && length == 1 {
            return ReadOutcome::ProtocolError(CLOSE_PROTOCOL_ERROR);
        }
        if length > self.max_message as u64 {
            return ReadOutcome::ProtocolError(CLOSE_MESSAGE_TOO_BIG);
        }
        let Ok(length) = usize::try_from(length) else {
            return ReadOutcome::ProtocolError(CLOSE_MESSAGE_TOO_BIG);
        };
        let mut payload = vec![0u8; length];
        if length > 0 {
            match self.read_exact(&mut payload, frame_deadline, shutdown) {
                ReadStatus::Ok => {}
                ReadStatus::Timeout => return ReadOutcome::Closed,
                ReadStatus::Shutdown => return ReadOutcome::Shutdown,
                ReadStatus::Closed => return ReadOutcome::Closed,
            }
        }
        ReadOutcome::Frame(Frame {
            fin,
            opcode,
            payload,
        })
    }

    fn read_exact(
        &mut self,
        out: &mut [u8],
        deadline: Option<Instant>,
        shutdown: &AtomicBool,
    ) -> ReadStatus {
        let mut filled = 0usize;
        while filled < out.len() {
            if self.position < self.buffer.len() {
                let take = (self.buffer.len() - self.position).min(out.len() - filled);
                out[filled..filled + take]
                    .copy_from_slice(&self.buffer[self.position..self.position + take]);
                self.position += take;
                filled += take;
                if self.position >= self.buffer.len() {
                    self.buffer.clear();
                    self.position = 0;
                }
                continue;
            }
            if shutdown.load(Ordering::SeqCst) {
                return ReadStatus::Shutdown;
            }
            let remaining = deadline.map(|limit| limit.saturating_duration_since(Instant::now()));
            if remaining == Some(Duration::ZERO) {
                return ReadStatus::Timeout;
            }
            if self.wake.is_none()
                && let RelayTransport::Plain(socket) = &self.stream
                && socket.set_read_timeout(remaining).is_err()
            {
                return ReadStatus::Closed;
            }
            let mut chunk = [0u8; 8192];
            match self.stream.read(&mut chunk) {
                Ok(0) => return ReadStatus::Closed,
                Ok(count) => {
                    self.buffer.extend_from_slice(&chunk[..count]);
                    self.position = 0;
                }
                Err(error)
                    if error.kind() == io::ErrorKind::WouldBlock
                        || error.kind() == io::ErrorKind::TimedOut =>
                {
                    if let Some(wake) = &self.wake {
                        let socket = self.stream.socket();
                        let timeout = deadline.map_or(-1, |limit| {
                            limit
                                .saturating_duration_since(Instant::now())
                                .as_nanos()
                                .div_ceil(1_000_000)
                                .clamp(1, i32::MAX as u128) as i32
                        });
                        if !wake.wait_ready(socket, false, timeout) {
                            return if deadline.is_some_and(|limit| Instant::now() >= limit) {
                                ReadStatus::Timeout
                            } else {
                                ReadStatus::Closed
                            };
                        }
                    } else if self.stream.wait_tls_read(deadline).is_err() {
                        return ReadStatus::Closed;
                    }
                }
                Err(_) => return ReadStatus::Closed,
            }
        }
        ReadStatus::Ok
    }
}

enum ReadStatus {
    Ok,
    Timeout,
    Closed,
    Shutdown,
}

/// `Sec-WebSocket-Accept` for a client key (RFC 6455 §4.2.2).
fn compute_accept(key: &str) -> String {
    let mut input = String::with_capacity(key.len() + WS_GUID.len());
    input.push_str(key);
    input.push_str(WS_GUID);
    base64_encode(&sha1(input.as_bytes()))
}

const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Standard padded base64 encoding (relay body transport, the WS key, and
/// attachment uploads).
pub(crate) fn base64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let combined = (b0 << 16) | (b1 << 8) | b2;
        for slot in 0..4 {
            let shift = 18 - slot * 6;
            let index = usize::try_from((combined >> shift) & 0x3f).unwrap_or(0);
            let padding = (slot == 2 && chunk.len() < 2) || (slot == 3 && chunk.len() < 3);
            if padding {
                out.push('=');
            } else {
                out.push(BASE64_ALPHABET[index] as char);
            }
        }
    }
    out
}

/// Strict padded base64 decoding: rejects whitespace, padding errors, and
/// non-zero trailing bits. `None` for anything malformed.
pub(crate) fn base64_decode(text: &str) -> Option<Vec<u8>> {
    let bytes = text.as_bytes();
    if !bytes.len().is_multiple_of(4) {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    for (group_index, group) in bytes.chunks(4).enumerate() {
        let last_group = group_index == bytes.len() / 4 - 1;
        let mut values = [0u32; 4];
        let mut padding = 0usize;
        for (index, byte) in group.iter().enumerate() {
            if *byte == b'=' {
                if index < 2 || !last_group {
                    return None;
                }
                padding += 1;
                values[index] = 0;
                continue;
            }
            if padding > 0 {
                return None;
            }
            values[index] = u32::from(base64_value(*byte)?);
        }
        if padding > 2 {
            return None;
        }
        let combined = (values[0] << 18) | (values[1] << 12) | (values[2] << 6) | values[3];
        if padding == 2 && (combined & 0xffff) != 0 {
            return None;
        }
        if padding == 1 && (combined & 0xff) != 0 {
            return None;
        }
        let emitted = 3 - padding;
        for slot in 0..emitted {
            let shift = 16 - slot * 8;
            out.push(u8::try_from((combined >> shift) & 0xff).ok()?);
        }
    }
    Some(out)
}

fn base64_value(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// Pure-Rust SHA-1 (FIPS 180-1) for the RFC 6455 accept value.
fn sha1(input: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [
        0x6745_2301,
        0xEFCD_AB89,
        0x98BA_DCFE,
        0x1032_5476,
        0xC3D2_E1F0,
    ];
    let bit_len = (input.len() as u64).wrapping_mul(8);
    let mut message = input.to_vec();
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in message.as_chunks::<64>().0 {
        let mut words = [0u32; 80];
        for (index, word) in words.iter_mut().take(16).enumerate() {
            let offset = index * 4;
            *word = u32::from_be_bytes([
                chunk[offset],
                chunk[offset + 1],
                chunk[offset + 2],
                chunk[offset + 3],
            ]);
        }
        for index in 16..80 {
            words[index] =
                (words[index - 3] ^ words[index - 8] ^ words[index - 14] ^ words[index - 16])
                    .rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for (index, word) in words.iter().enumerate() {
            let (f, k) = if index < 20 {
                ((b & c) | ((!b) & d), 0x5A82_7999)
            } else if index < 40 {
                (b ^ c ^ d, 0x6ED9_EBA1)
            } else if index < 60 {
                ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC)
            } else {
                (b ^ c ^ d, 0xCA62_C1D6)
            };
            let tmp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(*word);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = tmp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }
    let mut out = [0u8; 20];
    for (index, word) in h.iter().enumerate() {
        out[index * 4..index * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use std::net::{SocketAddr, TcpListener};
    use std::sync::mpsc;

    use super::*;

    #[test]
    fn reconnect_signal_wakes_waiters_and_closes_tracked_socket() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("listen");
        let socket = TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
        let (mut peer, _) = listener.accept().expect("accept");
        peer.set_read_timeout(Some(Duration::from_secs(2)))
            .expect("timeout");
        let signal = Arc::new(RelayLinkSignal::default());
        signal.track(&socket).expect("track");
        let waiter = Arc::clone(&signal);
        let thread = thread::spawn(move || waiter.wait_disconnected());
        signal.disconnected();
        assert!(thread.join().expect("waiter"));
        signal.stop();
        assert_eq!(peer.read(&mut [0]).expect("read closed socket"), 0);
        assert!(!signal.begin_attempt());
        assert!(!signal.wait_retry(Duration::from_secs(30)));
        assert!(signal.track(&socket).is_err());
    }

    #[test]
    fn reconnect_signal_stop_interrupts_backoff() {
        let signal = Arc::new(RelayLinkSignal::default());
        let waiter = Arc::clone(&signal);
        let thread = thread::spawn(move || waiter.wait_retry(Duration::from_secs(30)));
        signal.stop();
        assert!(!thread.join().expect("waiter"));
        assert!(!signal.wait_disconnected());
    }

    #[test]
    fn reconnect_resolver_wakes_on_completion_and_shutdown() {
        let signal = Arc::new(RelayLinkSignal::default());
        let addr: SocketAddr = "127.0.0.1:80".parse().unwrap();
        assert_eq!(
            signal
                .resolve("127.0.0.1", 80, Duration::from_secs(2))
                .unwrap(),
            vec![addr]
        );
        let (_tx, rx) = mpsc::sync_channel(1);
        lock(&signal.state).resolver = Some(rx);
        let waiter = Arc::clone(&signal);
        let worker =
            thread::spawn(move || waiter.resolve("unused.invalid", 80, Duration::from_secs(5)));
        signal.stop();
        assert_eq!(
            worker.join().unwrap().unwrap_err().kind(),
            io::ErrorKind::Interrupted
        );
    }

    #[test]
    fn reconnect_reuses_pending_resolver_after_timeout() {
        let signal = Arc::new(RelayLinkSignal::default());
        let (tx, rx) = mpsc::sync_channel(1);
        lock(&signal.state).resolver = Some(rx);
        for _ in 0..2 {
            assert_eq!(
                signal
                    .resolve("unused.invalid", 80, Duration::from_millis(5))
                    .unwrap_err()
                    .kind(),
                io::ErrorKind::TimedOut
            );
        }
        let address: SocketAddr = "127.0.0.1:80".parse().unwrap();
        tx.send(Ok(vec![address])).unwrap();
        assert_eq!(
            signal
                .resolve("unused.invalid", 80, Duration::from_secs(1))
                .unwrap(),
            vec![address]
        );
        assert!(lock(&signal.state).resolver.is_none());
        signal.stop();
        assert_eq!(
            signal
                .resolve("unused.invalid", 80, Duration::from_secs(1))
                .unwrap_err()
                .kind(),
            io::ErrorKind::Interrupted
        );
    }

    #[test]
    fn partial_frame_cannot_extend_registration_deadline() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("listen");
        let socket = TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
        let (mut peer, _) = listener.accept().expect("accept");
        socket.set_nonblocking(true).expect("nonblocking");
        peer.write_all(&[0x80 | OP_TEXT]).expect("partial frame");
        let mut reader = FrameReader::new(RelayTransport::Plain(socket));
        reader.wake = Some(Arc::new(crate::ws::WsWake::new().expect("wake")));
        let deadline = Instant::now() + Duration::from_millis(100);
        assert!(matches!(
            reader.read_frame(Some(deadline), Some(deadline), &AtomicBool::new(false)),
            ReadOutcome::Closed
        ));
        assert!(Instant::now() < deadline + Duration::from_secs(2));
    }

    #[test]
    fn close_interrupts_a_saturated_writer() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("listen");
        let socket = TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
        let (_peer, _) = listener.accept().expect("accept");
        socket.set_nonblocking(true).expect("nonblocking");
        let mut fill = socket.try_clone().expect("clone");
        let data = [0u8; 65536];
        loop {
            match fill.write(&data) {
                Ok(0) => panic!("socket closed"),
                Ok(_) => {}
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error) => panic!("fill socket: {error}"),
            }
        }
        let wake = Arc::new(crate::ws::WsWake::new().expect("wake"));
        let writer = Arc::new(Mutex::new(RelayTransport::Woken(
            Box::new(RelayTransport::Plain(socket.try_clone().expect("clone"))),
            Arc::clone(&wake),
        )));
        let worker_writer = Arc::clone(&writer);
        let (started_tx, started_rx) = mpsc::channel();
        let (result_tx, result_rx) = mpsc::channel();
        let worker = thread::spawn(move || {
            let mut writer = lock(&worker_writer);
            started_tx.send(()).expect("started");
            let result = loop {
                if let Err(error) = writer.write_all(&[1u8; 65536]) {
                    break Err::<(), _>(error);
                }
            };
            result_tx.send(result.is_err()).expect("result");
        });
        started_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("writer started");
        let mut client = RelayHostClient {
            registration: RelayRegistration {
                server_id: String::new(),
                public_url: String::new(),
                forward_origin: None,
                http_streaming: false,
            },
            writer,
            shutdown: Arc::new(AtomicBool::new(false)),
            running: Arc::new(AtomicBool::new(true)),
            pump: Some(worker),
            wake: wake.sender(),
            socket,
        };
        let start = Instant::now();
        client.close();
        assert!(start.elapsed() < Duration::from_secs(2));
        assert!(
            result_rx
                .recv_timeout(Duration::from_secs(1))
                .expect("writer stopped")
        );
    }

    #[test]
    fn control_heartbeat_closes_a_half_open_link_after_a_missing_pong() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("listen");
        let socket = TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
        let (mut peer, _) = listener.accept().expect("accept");
        peer.set_read_timeout(Some(Duration::from_secs(3)))
            .expect("timeout");
        socket.set_nonblocking(true).expect("nonblocking");
        let writer = Arc::new(Mutex::new(RelayTransport::Plain(
            socket.try_clone().expect("clone"),
        )));
        let wake = Arc::new(crate::ws::WsWake::new().expect("wake"));
        let mut reader = FrameReader::new(RelayTransport::Plain(socket));
        reader.wake = Some(wake);
        let worker = thread::spawn(move || {
            let dispatch = RequestDispatch {
                handler: Arc::new(|_, _| RelayResponse::default()),
                stream_handler: None,
                streaming: false,
                requests: http_stream::Requests::default(),
            };
            pump_control_link(
                &mut reader,
                &writer,
                &dispatch,
                &AtomicBool::new(false),
                &AtomicBool::new(true),
                None,
                Duration::from_millis(100),
            );
        });
        let mut ping = [0u8; 6];
        peer.read_exact(&mut ping).expect("first ping");
        assert_eq!(ping[0], 0x80 | OP_PING);
        peer.write_all(&[0x80 | OP_PONG, 0]).expect("pong");
        peer.read_exact(&mut ping).expect("second ping");
        assert_eq!(ping[0], 0x80 | OP_PING);
        assert_eq!(peer.read(&mut [0]).expect("closed"), 0);
        worker.join().expect("pump");
    }

    #[test]
    fn quiet_relay_waits_for_readiness_or_deadline() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("listen");
        let socket = TcpStream::connect(listener.local_addr().unwrap()).expect("connect");
        let (_peer, _) = listener.accept().expect("accept");
        let start = Instant::now();
        crate::http::wait_socket(&socket, false, Some(start + Duration::from_millis(50)))
            .expect("idle wait");
        assert!(start.elapsed() >= Duration::from_millis(25));
    }

    #[test]
    fn tls_transport_writes_while_reader_is_idle() {
        use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName};
        let cert = CertificateDer::from(base64_decode("MIICwjCCAaqgAwIBAgIIXUExsXYEh1IwDQYJKoZIhvcNAQELBQAwFDESMBAGA1UEAxMJbG9jYWxob3N0MB4XDTI2MTIxNzA4MzYxMloXDTM2MTIxODA4MzYxMlowFDESMBAGA1UEAxMJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA9hE0H31mNedVoQzGFIUdxOmC42WerKd1k2wHKiTlkJHC8WlHmRhc3Ojbi/r0rYBoavVWgOTTb9NbgUOvJNOcJolKN3/Wd5mexMu8XCJsJ9/0RAm+fQunGJc5C9exujkv9yA826EkxJOOlPUEBgXTnqV0Sc+BeTp1U1wqp4BpNLXcLcLxFTGprtdzvbY8JjpxguscLWMitfaX1+wx1jnXjbqlg0iYUXXePs/vbeNoKoeB1k+mwwPAJ60d5xyeX8sNcbpKB99DwjhLFIX8fJHbmy+DGJJ2YGlgCvwMC/gxnfewtJeQIyLq+gYRsYHwNSSkSmvvosLakS+O2tZELZJ9QQIDAQABoxgwFjAUBgNVHREEDTALgglsb2NhbGhvc3QwDQYJKoZIhvcNAQELBQADggEBAL5qrXmLJyhHxQrjVeHaPfJr5wwlO4/05Fn+VRUTFVJER/gQLCoLR2mfjTAy9AKhgC6/u4nIVPIkbVnKolaxpZdetItiz9Ele0EM1ICxe1kxsAJeIc5JPojtawBwWWSd566hB0PdUmaLvud4u7wtkW7CslKjDPYX8igk42ep6gRCmt5yirciwWaqqo3rqvyDiQrFqJ0O4Ol7ZBnQnzhPxt4ALA/JQOpW31SwBKcolXvRn3BGDQ4q9rzOlYETxyj2pyz/+zGKv/bc9In4/MZ12nvcW+lSSwJRO921MTy/35zchpLNjBMM9dOLKjWsuImQpjs3VkhdPGjm6A/CxAg0pYc=").expect("certificate"));
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(base64_decode("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQD2ETQffWY151WhDMYUhR3E6YLjZZ6sp3WTbAcqJOWQkcLxaUeZGFzc6NuL+vStgGhq9VaA5NNv01uBQ68k05wmiUo3f9Z3mZ7Ey7xcImwn3/RECb59C6cYlzkL17G6OS/3IDzboSTEk46U9QQGBdOepXRJz4F5OnVTXCqngGk0tdwtwvEVMamu13O9tjwmOnGC6xwtYyK19pfX7DHWOdeNuqWDSJhRdd4+z+9t42gqh4HWT6bDA8AnrR3nHJ5fyw1xukoH30PCOEsUhfx8kdubL4MYknZgaWAK/AwL+DGd97C0l5AjIur6BhGxgfA1JKRKa++iwtqRL47a1kQtkn1BAgMBAAECggEALHKDFcUS912oDAVAqmg5Ll53tBehB9Lf3BdBXA16IhkSO4Um17Kc45J0Rd6437Y4JknWrEWpI6Pr/Xd6ZY6LwDJAY7IFzWjEUwvyJDpbiwBbIQcZj4DRWBHIzijSA69cyKjcFVgQSinVMXbomSXoSdndHZAL9RfoJXyaf9MkLc7pHpRceykaJpWA+uD687/8/Ofd7JyZTuyTAOmgfXw+D3wuvGh4w53qPA1DN2G8BeGnJCTHXdBPJh0z7JLumqYP12OTv2Eun4Oztq0Y/lhBrDF7jeXjPes1iaYwNX5cnKuB9+9gPJ3cByNn60vQlsb5l32IRyqS/mkN1/8aSOEjeQKBgQD+OsOiBDv7E0jBBJofjJ2ydCXNgbpKyCmlZLLRFRQ/8/cX+NxY0YUTuhjR+pTAA+CD37wLn4wNFQH/8c/Aw5vsfTfwUNX2ROVNZJIFoNx4fayi29OxeSq2tV+KUNcycf43Iq/LQow4gWZmxmq0nV30YIT/w69q7hvi5rwin+WgxwKBgQD3x+NCcoq9BFFVxPYZH8xkeMJkPgISMp1ffu5wCob1gOO5/VA9VdfWtz4ouZGfHrODOPfI7ZWbqkwYQQNxqnE/i418CQTvMDOQg8bRXz/rFdS2H+i9pDJYyIizedn6IeUA6bfX/oQV4fN232s6U2gMBvxDuBa4O8AQGV0Tq535twKBgA6vwmF3sSdeA9PyuhycePe4Mf7fQa3URmOhn5rohtTy+RFPdRtEb1WmaIyo1zMIhk3X/PsG6oZO8mCgzYmrQzS0PykI4nNpo32HE9BzbIkhaXm3DVGxWEBZ1f0dknD9mNwCivlJDOSuxQWm7L8mYCkf8k78NQQOYVoITlIJvrA9AoGBAKepkDPUQeDo3QiGgGg7xhhuRkuCUfByY17NCxaxaOUS1AV0TSlTvvtBf0QbXVgodBvlHnXNniB5OYhn5aaySHNRQOmfSMF5AktVf+EI7L1sRkT+joRUaOT+vNGFMGQ7LzRQ8d+sD0CnZhEX2Pzcl1kcGPLRzD3Z4HqETyESTZE9AoGAT9ovpWXhP2XufpuGbky5g6HSDDHIyVG4KHOUmzIktbC5sWmKWaRKKo+CqCvnJ5Ar3diJsIxzNjM4KPz9Z3vJZkmdOnkjWuB+SLMsW4EnfKqTR5BODXuoElFjhMsYZkq8F22AdMr6dEXNxt71mwBQaJdmC3vjMAL5xL1iyB56xbw=").expect("key")));
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let server_config = rustls::ServerConfig::builder_with_provider(Arc::clone(&provider))
            .with_safe_default_protocol_versions()
            .expect("versions")
            .with_no_client_auth()
            .with_single_cert(vec![cert.clone()], key)
            .expect("server config");
        let mut roots = rustls::RootCertStore::empty();
        roots.add(cert).expect("root");
        let client_config = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .expect("versions")
            .with_root_certificates(roots)
            .with_no_client_auth();
        let listener = TcpListener::bind("127.0.0.1:0").expect("listen");
        let addr = listener.local_addr().expect("address");
        let server = thread::spawn(move || {
            let (socket, _) = listener.accept().expect("accept");
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .expect("timeout");
            let session = rustls::ServerConnection::new(Arc::new(server_config)).expect("server");
            let mut stream = rustls::StreamOwned::new(session, socket);
            let mut data = [0; 4];
            stream.read_exact(&mut data).expect("read");
            assert_eq!(&data, b"ping");
            stream.write_all(b"pong").expect("write");
            stream.flush().expect("flush");
        });
        let mut socket = TcpStream::connect(addr).expect("connect");
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .expect("timeout");
        let mut session = rustls::ClientConnection::new(
            Arc::new(client_config),
            ServerName::try_from("localhost").expect("name"),
        )
        .expect("client");
        while session.is_handshaking() {
            session.complete_io(&mut socket).expect("handshake");
        }
        socket.set_nonblocking(true).expect("nonblocking");
        let mut reader = RelayTransport::tls(session, socket).expect("TLS transport");
        let mut writer = reader.duplicate().expect("duplicate");
        let start = Instant::now();
        writer.write_all(b"ping").expect("write");
        writer.flush().expect("flush");
        assert!(start.elapsed() < Duration::from_secs(2));
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut reply = [0; 4];
        let mut filled = 0;
        while filled < reply.len() {
            assert!(Instant::now() < deadline);
            match reader.read(&mut reply[filled..]) {
                Ok(0) => panic!("closed"),
                Ok(count) => filled += count,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    reader
                        .wait_tls_read(Some(deadline))
                        .expect("wait for TLS data");
                }
                Err(error) => panic!("{error}"),
            }
        }
        assert_eq!(&reply, b"pong");
        server.join().expect("server thread");
    }
    #[test]
    fn verified_registration_requires_the_local_origin_owner() {
        let config = RelayClientConfig {
            relay_addr: "localhost:1234".into(),
            server_id: "srv-1".into(),
            secret: "test".into(),
            origin_secret: Some("AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE".into()),
        };
        let mut registration = RelayRegistration {
            server_id: "srv-1".into(),
            public_url: "https://relay.example/s/srv-1/".into(),
            http_streaming: false,
            forward_origin: Some(RelayForwardOrigin {
                base_url: "https://apps.example".into(),
                owner_id: "4f1b56c1b0009ce9f47ea9ab".into(),
            }),
        };
        assert!(verified_forward_origin(&config, &registration).is_ok());
        if let Some(origin) = registration.forward_origin.as_mut() {
            origin.owner_id = "000000000000000000000000".into();
        }
        assert!(verified_forward_origin(&config, &registration).is_err());
    }

    #[test]
    fn relay_endpoint_preserves_secure_paths_and_rejects_credentials() {
        let endpoint =
            relay_endpoint("wss://relay.example.test/base/host").expect("secure endpoint");
        assert!(endpoint.tls);
        assert_eq!(endpoint.host, "relay.example.test");
        assert_eq!(endpoint.port, 443);
        assert_eq!(endpoint.path, "/base/host");
        assert!(relay_endpoint("wss://user:password@relay.example.test/host").is_err());
        assert!(relay_endpoint("https://relay.example.test/host?token=x").is_err());
        let local = relay_endpoint("127.0.0.1:1234").expect("local endpoint");
        assert!(!local.tls);
        assert_eq!(local.port, 1234);
        assert_eq!(local.path, "/host");
    }

    fn config(addr: SocketAddr, server_id: &str) -> RelayClientConfig {
        RelayClientConfig {
            relay_addr: format!("ws://{addr}"),
            server_id: server_id.to_owned(),
            secret: "top-secret".to_owned(),
            origin_secret: Some("origin-secret".to_owned()),
        }
    }

    fn empty_response() -> RelayResponse {
        RelayResponse {
            status: 200,
            headers: BTreeMap::new(),
            set_cookies: Vec::new(),
            body: Vec::new(),
        }
    }

    fn expect_rejection(error: RelayClientError) -> (Option<u16>, String) {
        match error {
            RelayClientError::Rejected { code, reason } => (code, reason),
            other => panic!("expected registration rejection, got {other:?}"),
        }
    }

    fn registration_error(registered: Value) -> RelayClientError {
        let relay = MockRelay::spawn(move |mut connection| {
            let key = connection.handshake();
            connection.accept(&key);
            let register = connection.expect_json();
            assert_eq!(register["t"], json!("register"));
            connection.send_json(&registered);
            let _ = connection.read_frame();
        });
        let result =
            RelayHostClient::connect(config(relay.addr(), "srv-1"), |_request| empty_response());
        relay.join();
        result.expect_err("connect must reject the registered frame")
    }

    struct MockRelay {
        addr: SocketAddr,
        handle: Option<JoinHandle<()>>,
    }

    impl MockRelay {
        fn spawn<F>(script: F) -> Self
        where
            F: FnOnce(MockConnection) + Send + 'static,
        {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock relay");
            let addr = listener.local_addr().expect("mock relay addr");
            let handle = thread::spawn(move || {
                let (stream, _) = listener.accept().expect("accept mock relay");
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .expect("mock read timeout");
                stream
                    .set_write_timeout(Some(Duration::from_secs(5)))
                    .expect("mock write timeout");
                script(MockConnection {
                    stream,
                    buffer: Vec::new(),
                    position: 0,
                });
            });
            Self {
                addr,
                handle: Some(handle),
            }
        }

        fn addr(&self) -> SocketAddr {
            self.addr
        }

        fn join(mut self) {
            self.handle
                .take()
                .expect("mock handle")
                .join()
                .expect("mock relay");
        }
    }

    struct MockConnection {
        stream: TcpStream,
        buffer: Vec<u8>,
        position: usize,
    }

    impl MockConnection {
        fn handshake(&mut self) -> String {
            let mut head = Vec::new();
            let mut byte = [0u8; 1];
            loop {
                self.read_exact(&mut byte);
                head.push(byte[0]);
                if head.ends_with(b"\r\n\r\n") {
                    break;
                }
            }
            let text = String::from_utf8(head).expect("handshake utf-8");
            let mut lines = text.split("\r\n");
            assert_eq!(
                lines.next().expect("request line"),
                "GET /host HTTP/1.1",
                "relay host client must dial GET /host"
            );
            let mut headers = BTreeMap::new();
            for line in lines {
                if line.is_empty() {
                    break;
                }
                if let Some((name, value)) = line.split_once(':') {
                    headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_owned());
                }
            }
            assert_eq!(
                headers.get("upgrade").map(String::as_str),
                Some("websocket")
            );
            assert!(
                headers
                    .get("connection")
                    .is_some_and(|value| value.eq_ignore_ascii_case("Upgrade")),
                "{headers:?}"
            );
            assert_eq!(
                headers.get("sec-websocket-version").map(String::as_str),
                Some("13")
            );
            headers
                .remove("sec-websocket-key")
                .expect("Sec-WebSocket-Key")
        }

        fn accept(&mut self, key: &str) {
            let response = format!(
                "HTTP/1.1 101 Switching Protocols\r\n\
                 Upgrade: websocket\r\n\
                 Connection: Upgrade\r\n\
                 Sec-WebSocket-Accept: {}\r\n\
                 \r\n",
                compute_accept(key)
            );
            self.send_raw(response.as_bytes());
        }

        fn send_raw(&mut self, bytes: &[u8]) {
            self.stream.write_all(bytes).expect("mock write");
            self.stream.flush().expect("mock flush");
        }

        fn send_json(&mut self, value: &Value) {
            self.send_raw(&test_frame(OP_TEXT, value.to_string().as_bytes(), false));
        }

        fn send_close(&mut self, code: u16, reason: &str) {
            self.send_raw(&test_frame(OP_CLOSE, &close_payload(code, reason), false));
        }

        fn send_masked_text(&mut self, value: &Value) {
            self.send_raw(&test_frame(OP_TEXT, value.to_string().as_bytes(), true));
        }

        fn send_control(&mut self, opcode: u8, payload: &[u8]) {
            self.send_raw(&test_frame(opcode, payload, false));
        }

        fn expect_json(&mut self) -> Value {
            let (opcode, payload) = self.read_frame().expect("client frame");
            assert_eq!(opcode, OP_TEXT, "expected a text control frame");
            serde_json::from_slice(&payload).expect("control frame JSON")
        }

        fn read_frame(&mut self) -> Option<(u8, Vec<u8>)> {
            let mut head = [0u8; 2];
            if !self.read_exact_or_eof(&mut head) {
                return None;
            }
            assert_eq!(head[0] & RSV_MASK, 0, "client must not set RSV bits");
            let fin = head[0] & 0x80 != 0;
            assert!(fin, "test client sends unfragmented frames");
            let opcode = head[0] & 0x0f;
            assert_ne!(head[1] & 0x80, 0, "client frames must be masked");
            let mut length = u64::from(head[1] & 0x7f);
            if length == 126 {
                let mut extended = [0u8; 2];
                self.read_exact(&mut extended);
                length = u64::from(u16::from_be_bytes(extended));
            } else if length == 127 {
                let mut extended = [0u8; 8];
                self.read_exact(&mut extended);
                length = u64::from_be_bytes(extended);
            }
            let mut mask = [0u8; 4];
            self.read_exact(&mut mask);
            let mut payload = vec![0u8; usize::try_from(length).expect("payload length")];
            if !payload.is_empty() {
                self.read_exact(&mut payload);
            }
            for (index, byte) in payload.iter_mut().enumerate() {
                *byte ^= mask[index % 4];
            }
            Some((opcode, payload))
        }

        fn read_exact_or_eof(&mut self, out: &mut [u8]) -> bool {
            let mut filled = 0usize;
            while filled < out.len() {
                if self.position < self.buffer.len() {
                    let take = (self.buffer.len() - self.position).min(out.len() - filled);
                    out[filled..filled + take]
                        .copy_from_slice(&self.buffer[self.position..self.position + take]);
                    self.position += take;
                    filled += take;
                    if self.position >= self.buffer.len() {
                        self.buffer.clear();
                        self.position = 0;
                    }
                    continue;
                }
                let mut chunk = [0u8; 8192];
                match self.stream.read(&mut chunk) {
                    Ok(0) => {
                        assert_eq!(filled, 0, "mock connection closed mid-frame");
                        return false;
                    }
                    Err(error)
                        if matches!(
                            error.kind(),
                            io::ErrorKind::ConnectionReset | io::ErrorKind::ConnectionAborted
                        ) =>
                    {
                        assert_eq!(filled, 0, "mock connection reset mid-frame");
                        return false;
                    }
                    Ok(count) => {
                        self.buffer.extend_from_slice(&chunk[..count]);
                        self.position = 0;
                    }
                    Err(error)
                        if filled == 0
                            && matches!(
                                error.kind(),
                                io::ErrorKind::ConnectionReset
                                    | io::ErrorKind::ConnectionAborted
                                    | io::ErrorKind::UnexpectedEof
                            ) =>
                    {
                        return false;
                    }
                    Err(error)
                        if error.kind() == io::ErrorKind::WouldBlock
                            || error.kind() == io::ErrorKind::TimedOut =>
                    {
                        panic!("mock relay read timed out");
                    }
                    Err(error) => panic!("mock relay read failed: {error}"),
                }
            }
            true
        }

        fn read_exact(&mut self, out: &mut [u8]) {
            assert!(self.read_exact_or_eof(out), "mock connection closed");
        }
    }

    fn test_frame(opcode: u8, payload: &[u8], masked: bool) -> Vec<u8> {
        let mask = [0x11u8, 0x22, 0x33, 0x44];
        let mut frame = Vec::with_capacity(payload.len() + 14);
        frame.push(0x80 | opcode);
        let mask_bit: u8 = if masked { 0x80 } else { 0 };
        if payload.len() < 126 {
            #[allow(clippy::cast_possible_truncation)]
            frame.push(mask_bit | payload.len() as u8);
        } else if payload.len() <= u16::MAX as usize {
            frame.push(mask_bit | 126);
            #[allow(clippy::cast_possible_truncation)]
            frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
        } else {
            frame.push(mask_bit | 127);
            #[allow(clippy::cast_possible_truncation)]
            frame.extend_from_slice(&(payload.len() as u64).to_be_bytes());
        }
        if masked {
            frame.extend_from_slice(&mask);
        }
        for (index, byte) in payload.iter().enumerate() {
            frame.push(if masked {
                byte ^ mask[index % 4]
            } else {
                *byte
            });
        }
        frame
    }

    fn close_code(payload: &[u8]) -> Option<u16> {
        (payload.len() >= 2).then(|| u16::from_be_bytes([payload[0], payload[1]]))
    }

    #[test]
    fn base64_and_sha1_match_known_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"hello world"), "aGVsbG8gd29ybGQ=");
        assert_eq!(
            base64_decode("aGVsbG8gd29ybGQ=").as_deref(),
            Some(b"hello world".as_ref())
        );
        for input in [
            "a", "ab", "abc", "====", "Zg===", "Zg =", "Zg==Zg==", "Zh==",
        ] {
            assert!(base64_decode(input).is_none(), "accepted {input:?}");
        }
        assert_eq!(
            compute_accept("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
        let hex = |bytes: &[u8]| bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
        assert_eq!(hex(&sha1(b"")), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        assert_eq!(
            hex(&sha1(b"abc")),
            "a9993e364706816aba3e25717850c26c9cd0d89d"
        );
    }

    #[test]
    fn connects_registers_and_proxies_http_requests() {
        let (signal, received) = mpsc::channel();
        let relay = MockRelay::spawn(move |mut connection| {
            let key = connection.handshake();
            connection.accept(&key);
            let register = connection.expect_json();
            connection.send_json(&json!({
                "t": "registered",
                "serverId": "srv-1",
                "publicUrl": "https://relay.example/s/srv-1/",
                "forwardOrigin": {
                    "baseUrl": "https://fwd.example",
                    "ownerId": "0123456789abcdef01234567",
                },
                "httpStreaming": true,
            }));
            assert_eq!(register["t"], json!("register"));
            assert_eq!(register["protocolVersion"], json!(RELAY_PROTOCOL_VERSION));
            assert_eq!(register["serverId"], json!("srv-1"));
            assert_eq!(register["secret"], json!("top-secret"));
            assert_eq!(register["originSecret"], json!("origin-secret"));
            assert!(register.get("label").is_none(), "{register}");

            // Unknown additive frames are dropped without disturbing the link.
            connection.send_json(&json!({"t": "future-frame", "value": 1}));

            let request = json!({
                "t": "req",
                "id": "req-1",
                "method": "POST",
                "path": "/api/echo?x=1",
                "headers": {"content-type": "text/plain"},
                "clientId": "client-1",
                "body": base64_encode(b"hello relay"),
            });
            connection.send_json(&request);
            let response = connection.expect_json();
            assert_eq!(response["t"], json!("res"));
            assert_eq!(response["id"], request["id"]);
            assert_eq!(response["status"], json!(201));
            assert_eq!(
                response["headers"]["content-type"],
                json!("application/json")
            );
            assert_eq!(response["headers"]["x-test"], json!("1"));
            assert_eq!(response["setCookies"], json!(["session=abc; Path=/"]));
            assert_eq!(
                base64_decode(response["body"].as_str().expect("response body"))
                    .expect("response body base64"),
                br#"{"ok":true}"#.to_vec()
            );

            connection.send_json(&json!({
                "t": "req",
                "id": "req-2",
                "method": "GET",
                "path": "/empty",
                "headers": {},
                "forward": {
                    "forwardId": "01234567-89ab-4cde-8f01-23456789abcd",
                    "origin": "https://f-0123456789abcdef01234567-0123456789ab4cde8f0123456789abcd.apps.example",
                },
            }));
            let empty_response = connection.expect_json();
            assert_eq!(empty_response["t"], json!("res"));
            assert_eq!(empty_response["status"], json!(204));
            assert_eq!(empty_response["body"], json!(""));
            assert!(
                empty_response.get("setCookies").is_none(),
                "{empty_response}"
            );

            signal.send(()).expect("signal requests served");
            let (opcode, payload) = connection.read_frame().expect("client close");
            assert_eq!(opcode, OP_CLOSE);
            assert_eq!(close_code(&payload), Some(CLOSE_NORMAL));
        });

        let captured = Arc::new(Mutex::new(Vec::<RelayRequest>::new()));
        let handler_requests = Arc::clone(&captured);
        let mut client = RelayHostClient::connect(
            config(relay.addr(), "srv-1"),
            move |request: RelayRequest| {
                handler_requests
                    .lock()
                    .expect("captured")
                    .push(request.clone());
                if request.path == "/empty" {
                    RelayResponse {
                        status: 204,
                        ..RelayResponse::default()
                    }
                } else {
                    RelayResponse {
                        status: 201,
                        headers: BTreeMap::from([
                            ("content-type".to_owned(), "application/json".to_owned()),
                            ("x-test".to_owned(), "1".to_owned()),
                        ]),
                        set_cookies: vec!["session=abc; Path=/".to_owned()],
                        body: br#"{"ok":true}"#.to_vec(),
                    }
                }
            },
        )
        .expect("connect and register");

        assert_eq!(client.registration().server_id, "srv-1");
        assert_eq!(client.public_url(), "https://relay.example/s/srv-1/");
        let origin = client
            .registration()
            .forward_origin
            .as_ref()
            .expect("forward origin");
        assert_eq!(origin.base_url, "https://fwd.example");
        assert_eq!(origin.owner_id, "0123456789abcdef01234567");
        assert!(client.is_running());

        received
            .recv_timeout(Duration::from_secs(5))
            .expect("requests served");
        let requests = captured.lock().expect("captured requests");
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0].method, "POST");
        assert_eq!(requests[0].path, "/api/echo?x=1");
        assert_eq!(requests[0].client_id.as_deref(), Some("client-1"));
        assert_eq!(requests[0].body, b"hello relay");
        assert_eq!(requests[1].path, "/empty");
        assert!(requests[1].client_id.is_none());
        let forward = requests[1].forward.as_ref().expect("forward context");
        assert_eq!(forward.forward_id, "01234567-89ab-4cde-8f01-23456789abcd");
        assert_eq!(
            forward.origin,
            "https://f-0123456789abcdef01234567-0123456789ab4cde8f0123456789abcd.apps.example"
        );
        drop(requests);

        // Model the response writer still owning its lock when the peer signals.
        let writer = Arc::clone(&client.writer);
        let (held, acquired) = mpsc::channel();
        let response = thread::spawn(move || {
            let _guard = lock(&writer);
            held.send(()).expect("writer held");
            thread::sleep(Duration::from_millis(10));
        });
        acquired.recv().expect("writer acquired");
        client.close();
        response.join().expect("writer released");
        assert!(!client.is_running());
        relay.join();
    }

    #[test]
    fn answers_websocket_and_text_pings_then_closes_cleanly() {
        let (signal, received) = mpsc::channel();
        let relay = MockRelay::spawn(move |mut connection| {
            let key = connection.handshake();
            connection.accept(&key);
            let _register = connection.expect_json();
            connection.send_json(&json!({
                "t": "registered",
                "serverId": "srv-1",
                "publicUrl": "https://relay.example/s/srv-1/",
            }));

            connection.send_control(OP_PING, b"heartbeat-1");
            let (opcode, payload) = connection.read_frame().expect("pong");
            assert_eq!(opcode, OP_PONG);
            assert_eq!(payload, b"heartbeat-1");

            connection.send_json(&json!({"t": "ping", "id": "text-1"}));
            let pong = connection.expect_json();
            assert_eq!(pong["t"], json!("pong"));
            assert_eq!(pong["id"], json!("text-1"));

            signal.send(()).expect("signal pongs");
            let (opcode, payload) = connection.read_frame().expect("client close");
            assert_eq!(opcode, OP_CLOSE);
            assert_eq!(close_code(&payload), Some(CLOSE_NORMAL));
        });

        let mut client =
            RelayHostClient::connect(config(relay.addr(), "srv-1"), |_request| empty_response())
                .expect("connect and register");
        received
            .recv_timeout(Duration::from_secs(5))
            .expect("pongs delivered");
        client.close();
        // Closing twice is safe and does not block.
        client.close();
        assert!(!client.is_running());
        relay.join();
    }

    #[test]
    fn registration_close_rejection_fails_closed() {
        let relay = MockRelay::spawn(move |mut connection| {
            let key = connection.handshake();
            connection.accept(&key);
            let _register = connection.expect_json();
            connection.send_close(1008, "serverId already registered");
            let _ = connection.read_frame();
        });
        let result =
            RelayHostClient::connect(config(relay.addr(), "srv-1"), |_request| empty_response());
        relay.join();
        let error = result.expect_err("connect must fail");
        let (code, reason) = expect_rejection(error);
        assert_eq!(code, Some(1008));
        assert_eq!(reason, "serverId already registered");
    }

    #[test]
    fn invalid_registered_frames_fail_closed() {
        let cases = [
            json!({
                "t": "registered",
                "serverId": "other-host",
                "publicUrl": "https://relay.example/s/other/",
            }),
            json!({
                "t": "registered",
                "serverId": "srv-1",
            }),
            json!({
                "t": "registered",
                "serverId": "srv-1",
                "publicUrl": "not-a-url",
            }),
            json!({
                "t": "registered",
                "serverId": "srv-1",
                "publicUrl": "https://relay.example/s/srv-1/",
                "forwardOrigin": {"baseUrl": "https://fwd.example"},
            }),
        ];
        for registered in cases {
            let error = registration_error(registered.clone());
            assert!(
                matches!(error, RelayClientError::Protocol(_)),
                "registered {registered} produced {error:?}"
            );
        }
    }

    #[test]
    fn masked_server_frames_are_a_protocol_error() {
        let relay = MockRelay::spawn(move |mut connection| {
            let key = connection.handshake();
            connection.accept(&key);
            let _register = connection.expect_json();
            connection.send_masked_text(&json!({
                "t": "registered",
                "serverId": "srv-1",
                "publicUrl": "https://relay.example/s/srv-1/",
            }));
            let _ = connection.read_frame();
        });
        let result =
            RelayHostClient::connect(config(relay.addr(), "srv-1"), |_request| empty_response());
        relay.join();
        assert!(
            matches!(result.err(), Some(RelayClientError::Protocol(_))),
            "masked server frame must fail registration"
        );
    }

    #[test]
    fn bad_handshakes_fail_closed() {
        let wrong_accept = MockRelay::spawn(move |mut connection| {
            let _key = connection.handshake();
            connection.send_raw(
                b"HTTP/1.1 101 Switching Protocols\r\n\
                  Upgrade: websocket\r\n\
                  Connection: Upgrade\r\n\
                  Sec-WebSocket-Accept: bogus\r\n\r\n",
            );
        });
        let result = RelayHostClient::connect(config(wrong_accept.addr(), "srv-1"), |_request| {
            empty_response()
        });
        wrong_accept.join();
        assert!(
            matches!(result.err(), Some(RelayClientError::Handshake(_))),
            "accept mismatch must fail"
        );

        let not_upgraded = MockRelay::spawn(move |mut connection| {
            let _key = connection.handshake();
            connection.send_raw(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
        });
        let result = RelayHostClient::connect(config(not_upgraded.addr(), "srv-1"), |_request| {
            empty_response()
        });
        not_upgraded.join();
        assert!(
            matches!(result.err(), Some(RelayClientError::Handshake(_))),
            "non-101 response must fail"
        );
    }

    #[test]
    fn invalid_config_is_rejected_before_dialing() {
        let result = RelayHostClient::connect(
            RelayClientConfig {
                relay_addr: "127.0.0.1:1".to_owned(),
                server_id: String::new(),
                secret: "s".to_owned(),
                origin_secret: None,
            },
            |_request| empty_response(),
        );
        assert!(matches!(
            result.err(),
            Some(RelayClientError::InvalidConfig(_))
        ));
    }
}
