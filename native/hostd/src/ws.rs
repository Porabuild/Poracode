//! Minimal RFC 6455 WebSocket endpoint for `poracode-hostd` (`GET /ws`).
//!
//! The upgrade is validated and the single-use ticket consumed by the HTTP
//! layer before this module runs; here we answer `101 Switching Protocols`
//! `Sec-WebSocket-Accept` computed with SHA-1 + Base64, subscribe to the
//! [`EventBus`], and send
//! `{"type":"ready","seq":N,"epoch":E}`. A reconnect declaring
//! `afterSeq`/`epoch` then receives replayed `{"type":"event",...}` frames
//! or one `resync-required`; live bus events are flushed between client
//! frames. Text `{"type":"ping"}` gets `{"type":"pong","receivedAt":<ms>}`
//! (echoing `id`/`sentAt` when present), interest frames
//! (`thread-item-interests` / `git-state-interests`) are recorded on the bus,
//! WS Ping gets a Pong echo, and Close ends cleanly. Frames with RSV bits or
//! unknown opcodes close with 1002.

use std::cell::OnceCell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{Cursor, ErrorKind, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use aws_lc_rs::digest::{SHA1_FOR_LEGACY_USE_ONLY, digest};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64_STANDARD};
use flate2::{Compression, read::DeflateDecoder, write::DeflateEncoder};
use serde_json::{Map, Value, json};

use crate::events::{BusMessage, EventBus, ReplayPlan, V3LiveSink};
use crate::supervisor_bridge::{SupervisorBridgeClient, SupervisorBridgeError};

mod views;
pub(crate) use views::{BrowserWatches, NativeRequest};

const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const OP_CONTINUATION: u8 = 0x0;
const OP_TEXT: u8 = 0x1;
const OP_BINARY: u8 = 0x2;
const OP_CLOSE: u8 = 0x8;
const OP_PING: u8 = 0x9;
const OP_PONG: u8 = 0xA;

/// Close code for protocol violations (RFC 6455 §7.1).
const CLOSE_PROTOCOL_ERROR: u16 = 1002;
/// Close code for a message that violates its data type (invalid UTF-8).
const CLOSE_INVALID_PAYLOAD: u16 = 1007;
/// Close code for a message too large to process.
const CLOSE_MESSAGE_TOO_BIG: u16 = 1009;
/// Close code for endpoint shutdown (going away).
const CLOSE_GOING_AWAY: u16 = 1001;
/// Close code for a revoked remote-access session (policy violation).
const CLOSE_POLICY_VIOLATION: u16 = 1008;
/// Cumulative cap on one (possibly fragmented) client message.
const MAX_MESSAGE_BYTES: usize = 16 * 1024 * 1024;
/// Poll sleep when non-Unix or unattached test socket is idle vs flushing buffered outbound bytes.
const IDLE_POLL_MS: u64 = 10;
/// How often each connection proves that its session and its peer still exist.
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);
const FLUSH_POLL_MS: u64 = 1;
const CLOSE_DRAIN_MS: u64 = 50;
const MAX_RETAINED_OUTBOUND_CAPACITY: usize = 256 * 1024;
const MIN_DEFLATE_BYTES: usize = 128;
const DEFAULT_V2_MAX_CHUNK_BYTES: u64 = 8 * 1024;
const MIN_V2_MAX_CHUNK_BYTES: u64 = 1024;
const MAX_V2_MAX_CHUNK_BYTES: u64 = 64 * 1024;
/// RSV1..RSV3 bits in the first frame byte, and RSV1 (permessage-deflate).
const RSV_MASK: u8 = 0x70;
const RSV1_BIT: u8 = 0x40;

static WS_DRAIN: (Mutex<()>, Condvar) = (Mutex::new(()), Condvar::new());

fn require_delivery_worker<T>(
    worker: std::io::Result<T>,
    outbound: &Mutex<WsOutbound>,
    bus: &EventBus,
    connection_id: &str,
) -> Option<T> {
    match worker {
        Ok(handle) => Some(handle),
        Err(_) => {
            lock_outbound(outbound).close_abort();
            bus.unsubscribe(connection_id);
            None
        }
    }
}

pub(crate) fn wait_for_ws_drain(active: &AtomicU64, timeout: Duration) {
    let guard = WS_DRAIN.0.lock().unwrap_or_else(|e| e.into_inner());
    drop(
        WS_DRAIN
            .1
            .wait_timeout_while(guard, timeout, |_| active.load(Ordering::SeqCst) != 0)
            .unwrap_or_else(|e| e.into_inner()),
    );
}

/// One reserved slot in the server-wide upgraded-connection count. The HTTP
/// dispatcher acquires it before consuming a ticket, so concurrent upgrades
/// cannot over-admit; dropping the guard (every exit path) releases it.
pub(crate) struct WsReservation {
    active: Arc<AtomicU64>,
}

impl WsReservation {
    /// Atomically reserve a slot when the active count is below `max`.
    pub(crate) fn try_acquire(active: &Arc<AtomicU64>, max: u64) -> Option<Self> {
        loop {
            let current = active.load(Ordering::SeqCst);
            if current >= max {
                return None;
            }
            if active
                .compare_exchange(current, current + 1, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                return Some(WsReservation {
                    active: Arc::clone(active),
                });
            }
        }
    }
}

impl Drop for WsReservation {
    fn drop(&mut self) {
        if self.active.fetch_sub(1, Ordering::SeqCst) == 1 {
            let _guard = WS_DRAIN.0.lock().unwrap_or_else(|e| e.into_inner());
            WS_DRAIN.1.notify_all();
        }
    }
}

/// Session id → live connection revocation latches. The upgrade path registers
/// one latch per upgraded connection; revoking the session sets every latch so
/// its WS loops close with 1008 and stop delivering events.
pub(crate) struct WsRevocationEntry {
    flag: Arc<AtomicBool>,
    wake: Mutex<Option<WsWakeSender>>,
}

pub(crate) type WsRevocationRegistry = Arc<Mutex<HashMap<String, Vec<Arc<WsRevocationEntry>>>>>;

pub(crate) type WsShutdownWakers = Arc<Mutex<Vec<(u64, WsWakeSender)>>>;

static NEXT_WS_WAKER_ID: AtomicU64 = AtomicU64::new(1);

static WS_DELIVERY_BYTES: AtomicUsize = AtomicUsize::new(0);
const MAX_TOTAL_DELIVERY_BYTES: usize = 32 * 1024 * 1024;

struct DeliveryMessage {
    message: Option<BusMessage>,
    bytes: usize,
    queued: Arc<AtomicUsize>,
}

impl Drop for DeliveryMessage {
    fn drop(&mut self) {
        self.queued.fetch_sub(self.bytes, Ordering::AcqRel);
        WS_DELIVERY_BYTES.fetch_sub(self.bytes, Ordering::AcqRel);
    }
}

fn reserve_delivery_bytes(counter: &AtomicUsize, bytes: usize, limit: usize) -> bool {
    counter
        .try_update(Ordering::AcqRel, Ordering::Acquire, |current| {
            current.checked_add(bytes).filter(|next| *next <= limit)
        })
        .is_ok()
}

fn delivery_message_bytes(message: &BusMessage, measured: &OnceCell<usize>) -> usize {
    measured
        .get_or_init(|| {
            let (BusMessage::Shared(_, value)
            | BusMessage::Desktop(_, value)
            | BusMessage::TerminalOutput(value)) = message;
            crate::events::serialized_json_len(value.as_ref())
        })
        .saturating_add(64)
}

#[derive(Clone)]
pub(crate) enum WsWakeSender {
    #[cfg(unix)]
    Pipe(Arc<std::os::fd::OwnedFd>),
    #[cfg(windows)]
    Datagram(Arc<std::net::UdpSocket>),
    #[cfg(not(any(windows, unix)))]
    Unsupported,
    Disconnect(Arc<TcpStream>),
}

impl WsWakeSender {
    pub(crate) fn notify(&self) {
        match self {
            Self::Disconnect(socket) => {
                let _ = socket.shutdown(Shutdown::Both);
            }
            #[cfg(windows)]
            Self::Datagram(socket) => {
                let _ = socket.send(&[1]);
            }
            #[cfg(unix)]
            Self::Pipe(fd) => {
                use std::os::fd::AsRawFd;
                let byte: [u8; 1] = [1];
                // SAFETY: fd is an owned nonblocking pipe. A full pipe already wakes poll.
                #[allow(unsafe_code)]
                unsafe {
                    let _ = libc::write(fd.as_raw_fd(), byte.as_ptr().cast(), 1);
                }
            }
            #[cfg(not(any(windows, unix)))]
            Self::Unsupported => {}
        }
    }
}

pub(crate) struct WsWake {
    #[cfg(unix)]
    read_fd: std::os::fd::OwnedFd,
    #[cfg(windows)]
    read_socket: std::net::UdpSocket,
    sender: WsWakeSender,
}

impl WsWake {
    pub(crate) fn new() -> Option<Self> {
        #[cfg(unix)]
        {
            let (read_fd, write_fd) = crate::shutdown::cloexec_pipe(true, true).ok()?;
            Some(Self {
                read_fd,
                sender: WsWakeSender::Pipe(Arc::new(write_fd)),
            })
        }
        #[cfg(windows)]
        {
            let read_socket = std::net::UdpSocket::bind(("127.0.0.1", 0)).ok()?;
            let write_socket = std::net::UdpSocket::bind(("127.0.0.1", 0)).ok()?;
            write_socket.connect(read_socket.local_addr().ok()?).ok()?;
            read_socket.connect(write_socket.local_addr().ok()?).ok()?;
            read_socket.set_nonblocking(true).ok()?;
            write_socket.set_nonblocking(true).ok()?;
            Some(Self {
                read_socket,
                sender: WsWakeSender::Datagram(Arc::new(write_socket)),
            })
        }
        #[cfg(not(any(unix, windows)))]
        {
            Some(Self {
                sender: WsWakeSender::Unsupported,
            })
        }
    }

    pub(crate) fn sender(&self) -> WsWakeSender {
        self.sender.clone()
    }

    fn drain(&self) {
        #[cfg(windows)]
        {
            let mut buf = [0u8; 256];
            while self.read_socket.recv(&mut buf).is_ok() {}
        }
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            let raw = self.read_fd.as_raw_fd();
            let mut buf = [0u8; 64];
            loop {
                // SAFETY: `raw` is a valid non-blocking pipe read descriptor.
                #[allow(unsafe_code)]
                let n = unsafe { libc::read(raw, buf.as_mut_ptr().cast(), buf.len()) };
                if n <= 0 {
                    break;
                }
            }
        }
    }

    pub(crate) fn wait_ready(&self, stream: &TcpStream, want_write: bool, timeout_ms: i32) -> bool {
        self.wait_interest(stream, true, want_write, timeout_ms)
    }

    pub(crate) fn wait_writable(&self, stream: &TcpStream, timeout_ms: i32) -> bool {
        self.wait_interest(stream, false, true, timeout_ms)
    }

    #[cfg(any(windows, unix))]
    pub(crate) fn wait_listener(&self, listener: &std::net::TcpListener) -> bool {
        self.wait_interest(listener, true, false, -1)
    }

    #[cfg(windows)]
    fn wait_interest(
        &self,
        stream: &impl std::os::windows::io::AsRawSocket,
        read: bool,
        write: bool,
        timeout_ms: i32,
    ) -> bool {
        use std::os::windows::io::AsRawSocket;
        use windows_sys::Win32::Networking::WinSock::{
            POLLRDNORM, POLLWRNORM, WSAEINTR, WSAGetLastError, WSAPOLLFD, WSAPoll,
        };
        let deadline =
            (timeout_ms >= 0).then(|| Instant::now() + Duration::from_millis(timeout_ms as u64));
        loop {
            let timeout = deadline.map_or(-1, |at| {
                at.saturating_duration_since(Instant::now())
                    .as_nanos()
                    .div_ceil(1_000_000)
                    .min(i32::MAX as u128) as i32
            });
            let mut fds = [
                WSAPOLLFD {
                    fd: stream.as_raw_socket() as usize,
                    events: if read { POLLRDNORM } else { 0 } | if write { POLLWRNORM } else { 0 },
                    revents: 0,
                },
                WSAPOLLFD {
                    fd: self.read_socket.as_raw_socket() as usize,
                    events: POLLRDNORM,
                    revents: 0,
                },
            ];
            // SAFETY: fds contains two initialized socket descriptors whose owners remain alive.
            #[allow(unsafe_code)]
            let result = unsafe { WSAPoll(fds.as_mut_ptr(), 2, timeout) };
            // A timer tick can expire before the monotonic deadline. A false
            // return before that deadline signals a wake or failure to the relay.
            if result == 0 && deadline.is_some_and(|at| Instant::now() < at) {
                continue;
            }
            if result >= 0 {
                return result > 0 && fds[0].revents != 0;
            }
            // SAFETY: WSAGetLastError has no preconditions.
            #[allow(unsafe_code)]
            let error = unsafe { WSAGetLastError() };
            if error != WSAEINTR || deadline.is_some_and(|at| Instant::now() >= at) {
                return false;
            }
        }
    }

    #[cfg(unix)]
    fn wait_interest(
        &self,
        stream: &impl std::os::fd::AsRawFd,
        read: bool,
        write: bool,
        timeout_ms: i32,
    ) -> bool {
        use std::os::fd::AsRawFd;
        let deadline =
            (timeout_ms >= 0).then(|| Instant::now() + Duration::from_millis(timeout_ms as u64));
        loop {
            let timeout = deadline.map_or(-1, |at| {
                at.saturating_duration_since(Instant::now())
                    .as_nanos()
                    .div_ceil(1_000_000)
                    .min(i32::MAX as u128) as i32
            });
            let events =
                if read { libc::POLLIN } else { 0 } | if write { libc::POLLOUT } else { 0 };
            let mut fds = [
                libc::pollfd {
                    fd: stream.as_raw_fd(),
                    events,
                    revents: 0,
                },
                libc::pollfd {
                    fd: self.read_fd.as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                },
            ];
            // SAFETY: `fds` points to 2 initialized `pollfd` structs with valid fds.
            #[allow(unsafe_code)]
            let result =
                unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout) };
            if result >= 0 {
                return result > 0 && fds[0].revents != 0;
            }
            if std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted
                || deadline.is_some_and(|at| Instant::now() >= at)
            {
                return false;
            }
        }
    }
}

pub(crate) struct WsShutdownGuard {
    registry: Option<WsShutdownWakers>,
    id: u64,
}

impl WsShutdownGuard {
    pub(crate) fn register(registry: Option<&WsShutdownWakers>, sender: WsWakeSender) -> Self {
        let id = NEXT_WS_WAKER_ID.fetch_add(1, Ordering::Relaxed);
        if let Some(reg) = registry {
            reg.lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .push((id, sender));
        }
        Self {
            registry: registry.cloned(),
            id,
        }
    }
}

impl Drop for WsShutdownGuard {
    fn drop(&mut self) {
        if let Some(reg) = &self.registry {
            let mut guard = reg
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.retain(|(entry_id, _)| *entry_id != self.id);
        }
    }
}

pub(crate) fn wake_all_ws(wakers: &WsShutdownWakers) {
    let guard = wakers
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    for (_, sender) in guard.iter() {
        sender.notify();
    }
}

/// One upgraded connection's revocation latch. Dropping it deregisters the
/// latch on every handler exit path, so a session's entry never outlives its
/// last connection.
pub(crate) struct WsRevocation {
    registry: WsRevocationRegistry,
    session_id: String,
    entry: Arc<WsRevocationEntry>,
}

impl WsRevocation {
    /// Register a fresh latch for `session_id`.
    pub(crate) fn register(registry: &WsRevocationRegistry, session_id: String) -> Self {
        let entry = Arc::new(WsRevocationEntry {
            flag: Arc::new(AtomicBool::new(false)),
            wake: Mutex::new(None),
        });
        registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .entry(session_id.clone())
            .or_default()
            .push(Arc::clone(&entry));
        Self {
            registry: Arc::clone(registry),
            session_id,
            entry,
        }
    }

    pub(crate) fn set_wake(&self, sender: WsWakeSender) {
        *self
            .entry
            .wake
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(sender.clone());
        if self.is_revoked() {
            sender.notify();
        }
    }

    pub(crate) fn is_revoked(&self) -> bool {
        self.entry.flag.load(Ordering::SeqCst)
    }
}

impl Drop for WsRevocation {
    fn drop(&mut self) {
        let mut sessions = self
            .registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(entries) = sessions.get_mut(&self.session_id) {
            entries.retain(|item| !Arc::ptr_eq(item, &self.entry));
            if entries.is_empty() {
                sessions.remove(&self.session_id);
            }
        }
    }
}

/// Mark every active connection of `session_id` revoked. Returns how many
/// latches were set; the WS loops answer with a 1008 Close and stop delivering
/// `EventBus` frames.
pub(crate) fn revoke_ws_session(registry: &WsRevocationRegistry, session_id: &str) -> usize {
    let sessions = registry
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some(entries) = sessions.get(session_id) else {
        return 0;
    };
    for entry in entries {
        entry.flag.store(true, Ordering::SeqCst);
        if let Some(wake) = entry
            .wake
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
        {
            wake.notify();
        }
    }
    entries.len()
}

/// Session ids with at least one live upgraded connection. The session-list
/// route snapshots this to report `connected` without holding the auth lock
/// while reading the latch registry.
pub(crate) fn connected_session_ids(registry: &WsRevocationRegistry) -> HashSet<String> {
    let sessions = registry
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    sessions
        .iter()
        .filter(|(_, entries)| !entries.is_empty())
        .map(|(session_id, _)| session_id.clone())
        .collect()
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| u64::try_from(duration.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// `Sec-WebSocket-Accept` for a client `Sec-WebSocket-Key` (RFC 6455 §4.2.2).
pub fn compute_accept(key: &str) -> String {
    let mut input = String::with_capacity(key.len() + WS_GUID.len());
    input.push_str(key);
    input.push_str(WS_GUID);
    let hash = digest(&SHA1_FOR_LEGACY_USE_ONLY, input.as_bytes());
    BASE64_STANDARD.encode(hash.as_ref())
}

/// Run the upgraded connection to completion. `_reservation` already holds one
/// active-connection slot (acquired by the HTTP dispatcher); it is released on
/// every exit path, including a failed handshake write, Close, EOF, error, or
/// `shutdown` (answered with a 1001 Close so the handler thread exits).
/// Replay cursor declared by a reconnecting client (`afterSeq` + `epoch`
/// query parameters; both-wire-optional for legacy clients).
#[derive(Debug, Default)]
pub(crate) struct ReplayCursor {
    pub after_seq: Option<u64>,
    pub declared_epoch: Option<String>,
    pub last_desktop_seq: Option<u64>,
}

/// Per-connection Remote-v3 capability & runtime options negotiated at WS upgrade.
#[derive(Clone, Default)]
pub(crate) struct WsConnectionOptions {
    pub local_admin: bool,
    pub native_request: Option<NativeRequest>,
    pub computer_use: Option<Arc<crate::computer_use::ComputerUseService>>,
    pub relay_nonce: Option<String>,
    pub session_live: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
    pub heartbeat_interval: Option<Duration>,
    pub desktop_internal: bool,
    pub notices_capable: bool,
    pub notice_db: Option<Arc<crate::db::EmbeddedDb>>,
    pub catalog_changes_bounded: bool,
    pub initial_thread_interests: Option<Vec<String>>,
    pub scopes: HashSet<String>,
    pub native_supervisor: Option<Arc<crate::native_supervisor::NativeSupervisor>>,
    pub supervisor_bridge: Option<Arc<SupervisorBridgeClient>>,
    pub max_outbound_bytes: Option<usize>,
    pub permessage_deflate_header: Option<String>,
    pub shutdown_wakers: Option<WsShutdownWakers>,
}

fn lock_outbound(outbound: &Mutex<WsOutbound>) -> MutexGuard<'_, WsOutbound> {
    outbound
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[derive(Clone, Debug)]
enum TerminalWatchMode {
    Legacy,
    Reliable {
        watch_id: String,
        generation: Option<String>,
        sent_through_cursor: u64,
    },
}

#[derive(Clone, Debug)]
struct BaselineChunkSpec {
    chunk_index: usize,
    from_cursor: u64,
    to_cursor: u64,
    data: String,
    utf8_bytes: usize,
}

struct PendingV2Baseline {
    terminal_id: String,
    watch_id: String,
    generation: Option<String>,
    process_state: String,
    terminal_size: Value,
    resume_served: bool,
    chunks: Vec<BaselineChunkSpec>,
    max_window_bytes: usize,
    next_chunk_index: usize,
    acked_cursor: u64,
    buffered_live: Vec<Value>,
    buffered_live_bytes: usize,
}

#[cfg(all(test, unix))]
#[allow(clippy::too_many_arguments)]
pub(crate) fn serve_connection(
    stream: TcpStream,
    leftover: Vec<u8>,
    key: &str,
    reservation: WsReservation,
    shutdown: &AtomicBool,
    bus: &Arc<EventBus>,
    cursor: ReplayCursor,
    revocation: WsRevocation,
) {
    let default_scopes: HashSet<String> = crate::auth::OPERATOR_SCOPES
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
    serve_connection_v3(
        crate::http::Connection::from(stream),
        leftover,
        key,
        reservation,
        shutdown,
        bus,
        cursor,
        revocation,
        WsConnectionOptions {
            scopes: default_scopes,
            ..Default::default()
        },
    );
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn serve_connection_v3(
    stream: impl Into<crate::http::Connection>,
    leftover: Vec<u8>,
    key: &str,
    _reservation: WsReservation,
    shutdown: &AtomicBool,
    bus: &Arc<EventBus>,
    cursor: ReplayCursor,
    revocation: WsRevocation,
    options: WsConnectionOptions,
) {
    let mut stream = stream.into();
    let _ = stream.set_nodelay(true);
    let accept = compute_accept(key);
    let permessage_deflate = options.permessage_deflate_header.is_some();
    let ext_line = options
        .permessage_deflate_header
        .as_deref()
        .map(|val| format!("Sec-WebSocket-Extensions: {val}\r\n"))
        .unwrap_or_default();
    let handshake = format!(
        "HTTP/1.1 101 Switching Protocols\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Accept: {accept}\r\n\
         {ext_line}\r\n"
    );
    let Ok(outbound_stream) = stream.try_clone() else {
        return;
    };
    let max_outbound_bytes = options
        .max_outbound_bytes
        .unwrap_or(crate::ws_scoping::DEFAULT_MAX_WEBSOCKET_OUTBOUND_BUFFER_BYTES);
    let initial_thread_set = options
        .initial_thread_interests
        .as_ref()
        .map(|items| items.iter().cloned().collect::<HashSet<String>>());
    let wake = WsWake::new();
    let wake_sender = wake.as_ref().map(WsWake::sender);
    if let Some(sender) = &wake_sender {
        revocation.set_wake(sender.clone());
    }
    let _shutdown_guard = wake_sender
        .as_ref()
        .map(|sender| WsShutdownGuard::register(options.shutdown_wakers.as_ref(), sender.clone()));
    let has_shutdown_wake = options.shutdown_wakers.is_some() && wake.is_some();

    let closed_flag = Arc::new(AtomicBool::new(false));
    let watched_threads = Arc::new(Mutex::new(HashSet::new()));
    let outbound = Arc::new(Mutex::new(WsOutbound {
        vision: Default::default(),
        stream: outbound_stream,
        outbound: Vec::new(),
        outbound_pos: 0,
        flushed_bytes: 0,
        max_outbound_bytes,
        permessage_deflate,
        closed: false,
        closed_flag: Arc::clone(&closed_flag),
        revoked: Arc::clone(&revocation.entry.flag),
        wake: wake_sender,
        deflate_encoder: None,
        desktop_internal: options.desktop_internal,
        notice_gate: NoticeGate::new(
            options.desktop_internal || options.notices_capable,
            options.notice_db.clone(),
        ),
        catalog_changes_bounded: options.catalog_changes_bounded,
        events_sent_seq: 0,
        desktop_sent_seq: 0,
        pending_shared: BTreeMap::new(),
        pending_desktop: BTreeMap::new(),
        thread_interests: initial_thread_set,
        git_interests: None,
        terminal_watches: HashMap::new(),
        pending_v2_baselines: HashMap::new(),
        watched_threads: Arc::clone(&watched_threads),
    }));
    let Ok(outbound_stream_for_sink) = stream.try_clone() else {
        return;
    };
    let (delivery_tx, delivery_rx) = std::sync::mpsc::channel::<Option<DeliveryMessage>>();
    let delivery_stop = delivery_tx.clone();
    let delivery_bytes = Arc::new(AtomicUsize::new(0));

    let connection_id = {
        // Hold `outbound` across sink registration + `ready` + replay so any
        // concurrent `EventBus::publish` delivers strictly after `ready` and
        // missed replay frames in sequential order.
        let mut out = lock_outbound(&outbound);
        let closed_for_sink = Arc::clone(&closed_flag);
        let watched_for_sink = Arc::clone(&watched_threads);
        let queued_for_sink = Arc::clone(&delivery_bytes);
        let stream_for_sink = outbound_stream_for_sink;
        let sink: V3LiveSink = Arc::new(move |msg: &BusMessage, measured| {
            if closed_for_sink.load(Ordering::Acquire) {
                return;
            }
            if let BusMessage::TerminalOutput(ev) = msg {
                let Some(tid) = ev.get("threadId").and_then(Value::as_str) else {
                    return;
                };
                if !lock_watched(&watched_for_sink).contains(tid) {
                    return;
                }
            }
            let bytes = delivery_message_bytes(msg, measured);
            let local = reserve_delivery_bytes(&queued_for_sink, bytes, max_outbound_bytes);
            let global = local
                && reserve_delivery_bytes(&WS_DELIVERY_BYTES, bytes, MAX_TOTAL_DELIVERY_BYTES);
            if !global {
                if local {
                    queued_for_sink.fetch_sub(bytes, Ordering::AcqRel);
                }
                closed_for_sink.store(true, Ordering::Release);
                let _ = stream_for_sink.shutdown(Shutdown::Both);
                return;
            }
            let delivery = DeliveryMessage {
                message: Some(msg.clone()),
                bytes,
                queued: Arc::clone(&queued_for_sink),
            };
            let _ = delivery_tx.send(Some(delivery));
        });
        let sub = bus.subscribe_sink_and_plan(
            options.desktop_internal,
            !options.local_admin,
            cursor.after_seq,
            cursor.declared_epoch.as_deref(),
            cursor.last_desktop_seq,
            sink,
        );
        let connection_id = sub.connection_id;
        if let Some(nonce) = options.relay_nonce.as_deref()
            && options.scopes.contains("session:operate")
            && !bus.relay.connect(
                &connection_id,
                &revocation.session_id,
                nonce,
                views::sender(&outbound, &options),
            )
        {
            drop(out);
            bus.unsubscribe(&connection_id);
            return;
        }
        // A live-only client may publish as soon as it sees 101. Subscribe
        // first so those events queue behind ready and any replay.
        if stream.write_all(handshake.as_bytes()).is_err()
            || stream.flush().is_err()
            || stream.set_nonblocking(true).is_err()
        {
            drop(out);
            bus.unsubscribe(&connection_id);
            return;
        }
        let _ = stream.set_read_timeout(None);
        let _ = stream.set_write_timeout(None);
        out.events_sent_seq = sub.current_seq;
        out.desktop_sent_seq = sub.current_desktop_seq;

        let mut ready = json!({
            "type": "ready",
            "seq": sub.current_seq,
            "epoch": sub.epoch,
        });
        if options.desktop_internal
            && let Some(obj) = ready.as_object_mut()
        {
            obj.insert("desktopSeq".to_owned(), json!(sub.current_desktop_seq));
        }
        if !out.enqueue_text(&ready.to_string()) {
            out.close_abort();
            drop(out);
            bus.unsubscribe(&connection_id);
            return;
        }
        match sub.replay_plan {
            ReplayPlan::Replay(missed) => {
                for (seq, event) in &missed {
                    if let Some((filtered, omitted)) = out.filter_outbound_event(event)
                        && !out.enqueue_shared_event(*seq, filtered, omitted)
                    {
                        out.close_abort();
                        drop(out);
                        bus.unsubscribe(&connection_id);
                        return;
                    }
                }
            }
            ReplayPlan::ResyncRequired { reason } => {
                let frame = json!({
                    "type": "resync-required",
                    "seq": sub.current_seq,
                    "epoch": sub.epoch,
                    "reason": reason,
                });
                if !out.enqueue_text(&frame.to_string()) {
                    out.close_abort();
                    drop(out);
                    bus.unsubscribe(&connection_id);
                    return;
                }
            }
        }
        if options.desktop_internal {
            match sub.desktop_replay_plan {
                ReplayPlan::Replay(missed) => {
                    for (dseq, event) in &missed {
                        let frame = json!({
                            "type": "desktop-event",
                            "seq": dseq,
                            "space": "ipc",
                            "event": event.as_ref(),
                        });
                        if !out.enqueue_text(&frame.to_string()) {
                            out.close_abort();
                            drop(out);
                            bus.unsubscribe(&connection_id);
                            return;
                        }
                    }
                }
                ReplayPlan::ResyncRequired { reason } => {
                    let frame = json!({
                        "type": "resync-required",
                        "seq": sub.current_desktop_seq,
                        "epoch": sub.epoch,
                        "reason": reason,
                    });
                    if !out.enqueue_text(&frame.to_string()) {
                        out.close_abort();
                        drop(out);
                        bus.unsubscribe(&connection_id);
                        return;
                    }
                }
            }
        }
        connection_id
    };
    if let Some(initial) = &options.initial_thread_interests {
        bus.record_thread_interests(&connection_id, initial.clone());
    }

    let outbound_for_delivery = Arc::clone(&outbound);
    let closed_for_delivery = Arc::clone(&closed_flag);
    let delivery_handle = std::thread::Builder::new()
        .name("poracode-ws-out".to_owned())
        .stack_size(512 * 1024)
        .spawn(move || {
            'delivery: while let Ok(Some(first)) = delivery_rx.recv() {
                if closed_for_delivery.load(Ordering::Acquire) {
                    break;
                }
                let mut batch = vec![first];
                while batch.len() < MAX_DELIVERY_DRAIN_BATCH {
                    match delivery_rx.try_recv() {
                        Ok(Some(next)) => batch.push(next),
                        Ok(None) => break 'delivery,
                        Err(_) => break,
                    }
                }
                // Keep the reservation with each sequenced event until gaps close.
                let (mut terminals, controls): (Vec<_>, Vec<_>) = batch
                    .into_iter()
                    .partition(|msg| matches!(msg.message, Some(BusMessage::TerminalOutput(_))));
                let merged = coalesce_terminal_deliveries(&mut terminals);
                let mut guard = lock_outbound(&outbound_for_delivery);
                for delivery in controls {
                    if closed_for_delivery.load(Ordering::Acquire) || !guard.deliver(delivery) {
                        guard.close_abort();
                        break 'delivery;
                    }
                }
                for msg in merged {
                    if let BusMessage::TerminalOutput(event) = msg
                        && (closed_for_delivery.load(Ordering::Acquire)
                            || (!guard.revoked.load(Ordering::SeqCst)
                                && !guard.send_terminal_output_event(&event)))
                    {
                        guard.close_abort();
                        break 'delivery;
                    }
                }
            }
        });
    // A connection without a delivery worker cannot make progress.
    let Some(delivery_handle) =
        require_delivery_worker(delivery_handle, &outbound, bus, &connection_id)
    else {
        return;
    };

    let mut reader = FrameReader {
        stream,
        buffer: leftover,
        pos: 0,
        revoked: Arc::clone(&revocation.entry.flag),
        closed_flag: Arc::clone(&closed_flag),
        outbound: Arc::clone(&outbound),
        wake,
        has_shutdown_wake,
        heartbeat: Heartbeat::new(options.heartbeat_interval.unwrap_or(HEARTBEAT_INTERVAL)),
        session_live: options.session_live.clone(),
    };
    let mut fragment_opcode: Option<u8> = None;
    let mut fragment_compressed = false;
    let mut fragment_data: Vec<u8> = Vec::new();
    'outer: loop {
        if shutdown.load(Ordering::SeqCst) {
            lock_outbound(&outbound).send_close_and_drain(CLOSE_GOING_AWAY);
            break;
        }
        if revocation.is_revoked() {
            lock_outbound(&outbound).send_close_and_drain(CLOSE_POLICY_VIOLATION);
            break;
        }
        {
            let mut out = lock_outbound(&outbound);
            if out.closed || !out.flush_outbound() {
                out.close_abort();
                break;
            }
        }
        let frame = match read_frame(&mut reader, shutdown, permessage_deflate) {
            FrameRead::Frame(frame) => frame,
            FrameRead::Shutdown => {
                lock_outbound(&outbound).send_close_and_drain(CLOSE_GOING_AWAY);
                break;
            }
            FrameRead::Revoked => {
                lock_outbound(&outbound).send_close_and_drain(CLOSE_POLICY_VIOLATION);
                break;
            }
            FrameRead::ProtocolError(code) => {
                lock_outbound(&outbound).send_close_and_drain(code);
                break;
            }
            FrameRead::Closed => break,
        };
        // An expired session must not act, even between two heartbeats.
        if !matches!(frame.opcode, OP_CLOSE | OP_PING | OP_PONG) && !reader.session_is_live() {
            lock_outbound(&outbound).send_close_and_drain(CLOSE_POLICY_VIOLATION);
            break;
        }
        match frame.opcode {
            OP_CLOSE => {
                lock_outbound(&outbound).send_raw_close_and_drain(&frame.payload);
                break;
            }
            OP_PING => {
                if !lock_outbound(&outbound).enqueue_frame(OP_PONG, &frame.payload) {
                    break;
                }
            }
            OP_PONG => {}
            OP_TEXT | OP_BINARY => {
                if fragment_opcode.is_some() {
                    lock_outbound(&outbound).send_close_and_drain(CLOSE_PROTOCOL_ERROR);
                    break 'outer;
                }
                if frame.fin {
                    let payload = if frame.compressed {
                        match inflate_message(frame.payload, MAX_MESSAGE_BYTES) {
                            Ok(inflated) => inflated,
                            Err(err) if err.kind() == ErrorKind::FileTooLarge => {
                                lock_outbound(&outbound)
                                    .send_close_and_drain(CLOSE_MESSAGE_TOO_BIG);
                                break 'outer;
                            }
                            Err(_) => {
                                lock_outbound(&outbound)
                                    .send_close_and_drain(CLOSE_INVALID_PAYLOAD);
                                break 'outer;
                            }
                        }
                    } else {
                        frame.payload
                    };
                    if frame.opcode == OP_TEXT && !is_valid_utf8(&payload) {
                        lock_outbound(&outbound).send_close_and_drain(CLOSE_INVALID_PAYLOAD);
                        break 'outer;
                    }
                    if frame.opcode == OP_TEXT
                        && !handle_text(&outbound, &payload, bus, &connection_id, &options)
                    {
                        break 'outer;
                    }
                } else {
                    fragment_opcode = Some(frame.opcode);
                    fragment_compressed = frame.compressed;
                    fragment_data = frame.payload;
                    if fragment_data.len() > MAX_MESSAGE_BYTES {
                        lock_outbound(&outbound).send_close_and_drain(CLOSE_MESSAGE_TOO_BIG);
                        break 'outer;
                    }
                }
            }
            OP_CONTINUATION => {
                let Some(opcode) = fragment_opcode else {
                    lock_outbound(&outbound).send_close_and_drain(CLOSE_PROTOCOL_ERROR);
                    break 'outer;
                };
                if fragment_data.len() + frame.payload.len() > MAX_MESSAGE_BYTES {
                    lock_outbound(&outbound).send_close_and_drain(CLOSE_MESSAGE_TOO_BIG);
                    break 'outer;
                }
                fragment_data.extend_from_slice(&frame.payload);
                if frame.fin {
                    let raw = std::mem::take(&mut fragment_data);
                    let compressed = fragment_compressed;
                    fragment_opcode = None;
                    fragment_compressed = false;
                    let payload = if compressed {
                        match inflate_message(raw, MAX_MESSAGE_BYTES) {
                            Ok(inflated) => inflated,
                            Err(err) if err.kind() == ErrorKind::FileTooLarge => {
                                lock_outbound(&outbound)
                                    .send_close_and_drain(CLOSE_MESSAGE_TOO_BIG);
                                break 'outer;
                            }
                            Err(_) => {
                                lock_outbound(&outbound)
                                    .send_close_and_drain(CLOSE_INVALID_PAYLOAD);
                                break 'outer;
                            }
                        }
                    } else {
                        raw
                    };
                    if opcode == OP_TEXT && !is_valid_utf8(&payload) {
                        lock_outbound(&outbound).send_close_and_drain(CLOSE_INVALID_PAYLOAD);
                        break 'outer;
                    }
                    if opcode == OP_TEXT
                        && !handle_text(&outbound, &payload, bus, &connection_id, &options)
                    {
                        break 'outer;
                    }
                }
            }
            _ => break 'outer,
        }
    }
    closed_flag.store(true, Ordering::Release);
    let _ = delivery_stop.send(None);
    lock_outbound(&outbound).closed = true;
    bus.unsubscribe(&connection_id);
    bus.browser.unwatch(&connection_id, &options);
    let _ = delivery_handle.join();
}

fn is_valid_utf8(payload: &[u8]) -> bool {
    std::str::from_utf8(payload).is_ok()
}

fn is_empty_runtime_event_envelope(event: &Value) -> bool {
    match event.get("type").and_then(Value::as_str) {
        Some("thread-runtime-events") => event
            .get("events")
            .and_then(Value::as_array)
            .is_some_and(Vec::is_empty),
        Some("thread-runtime-events-multi") => event
            .get("batches")
            .and_then(Value::as_array)
            .is_some_and(|batches| {
                batches.iter().all(|b| {
                    b.get("events")
                        .and_then(Value::as_array)
                        .is_some_and(Vec::is_empty)
                })
            }),
        _ => false,
    }
}

// Cache only within a database generation. Failed lookups are never cached.
struct NoticeGate {
    capable: bool,
    db: Option<Arc<crate::db::EmbeddedDb>>,
    generation: u64,
    cache: HashMap<String, bool>,
}

impl NoticeGate {
    fn new(capable: bool, db: Option<Arc<crate::db::EmbeddedDb>>) -> Self {
        Self {
            capable,
            db,
            generation: 0,
            cache: HashMap::new(),
        }
    }

    fn gated(&mut self, thread_id: &str) -> bool {
        if self.capable {
            return false;
        }
        let Some(db) = &self.db else {
            return true;
        };
        let generation = db.notice_generation();
        if self.generation != generation {
            self.cache.clear();
            self.generation = generation;
        }
        if let Some(value) = self.cache.get(thread_id) {
            return *value;
        }
        let (generation, result) = db.lookup_notice(thread_id);
        if generation != self.generation {
            self.cache.clear();
            self.generation = generation;
        }
        match result {
            Ok(value) => {
                if self.cache.len() >= 4096 {
                    self.cache.clear();
                }
                self.cache.insert(thread_id.to_owned(), value);
                value
            }
            Err(_) => true,
        }
    }

    fn filter(&mut self, mut event: Value) -> Value {
        if self.capable {
            return event;
        }
        match event.get("type").and_then(Value::as_str) {
            Some("thread-runtime-event") => {
                if let Some(id) = event.get("threadId").and_then(Value::as_str)
                    && self.gated(id)
                {
                    return json!({"type":"thread-runtime-events", "threadId":id, "events":[]});
                }
            }
            Some("thread-runtime-events") => {
                if let Some(id) = event.get("threadId").and_then(Value::as_str)
                    && self.gated(id)
                {
                    event["events"] = json!([]);
                }
            }
            Some("thread-runtime-events-multi") => {
                if let Some(batches) = event.get_mut("batches").and_then(Value::as_array_mut) {
                    for batch in batches {
                        if let Some(id) = batch.get("threadId").and_then(Value::as_str)
                            && self.gated(id)
                        {
                            batch["events"] = json!([]);
                        }
                    }
                }
            }
            _ => {}
        }
        event
    }
}

struct WsOutbound {
    vision: views::VisionWatches,
    stream: crate::http::Connection,
    outbound: Vec<u8>,
    outbound_pos: usize,
    flushed_bytes: u64,
    max_outbound_bytes: usize,
    permessage_deflate: bool,
    closed: bool,
    closed_flag: Arc<AtomicBool>,
    revoked: Arc<AtomicBool>,
    wake: Option<WsWakeSender>,
    deflate_encoder: Option<DeflateEncoder<Vec<u8>>>,
    desktop_internal: bool,
    notice_gate: NoticeGate,
    catalog_changes_bounded: bool,
    events_sent_seq: u64,
    desktop_sent_seq: u64,
    pending_shared: BTreeMap<u64, DeliveryMessage>,
    pending_desktop: BTreeMap<u64, DeliveryMessage>,
    thread_interests: Option<HashSet<String>>,
    git_interests: Option<Vec<crate::ws_scoping::GitStateInterest>>,
    terminal_watches: HashMap<String, TerminalWatchMode>,
    pending_v2_baselines: HashMap<String, PendingV2Baseline>,
    watched_threads: Arc<Mutex<HashSet<String>>>,
}

impl WsOutbound {
    fn sync_watched_threads(&self) {
        let mut watched = lock_watched(&self.watched_threads);
        watched.clear();
        watched.extend(self.terminal_watches.keys().cloned());
        watched.extend(self.pending_v2_baselines.keys().cloned());
    }

    fn pending_outbound_bytes(&self) -> usize {
        self.outbound.len().saturating_sub(self.outbound_pos)
            + usize::from(self.stream.wants_write())
    }

    fn close_abort(&mut self) {
        self.closed = true;
        self.closed_flag.store(true, Ordering::Release);
        let _ = self.stream.shutdown(Shutdown::Both);
        if let Some(wake) = &self.wake {
            wake.notify();
        }
    }

    fn flush_outbound(&mut self) -> bool {
        while self.outbound_pos < self.outbound.len() {
            match self.stream.write(&self.outbound[self.outbound_pos..]) {
                Ok(0) => return false,
                Ok(n) => {
                    self.outbound_pos += n;
                    self.flushed_bytes += n as u64;
                }
                Err(err) if err.kind() == ErrorKind::Interrupted => continue,
                Err(err) if err.kind() == ErrorKind::WouldBlock => break,
                Err(_) => return false,
            }
        }
        match self.stream.flush() {
            Ok(()) => {}
            Err(err) if err.kind() == ErrorKind::WouldBlock => {}
            Err(_) => return false,
        }
        if self.outbound_pos >= self.outbound.len() {
            self.outbound.clear();
            self.outbound_pos = 0;
            if self.outbound.capacity() > MAX_RETAINED_OUTBOUND_CAPACITY {
                self.outbound = Vec::new();
                crate::allocator::trim_memory();
            }
        } else if self.outbound_pos >= 64 * 1024 {
            self.outbound.drain(..self.outbound_pos);
            self.outbound_pos = 0;
        }
        true
    }

    fn enqueue_frame(&mut self, opcode: u8, payload: &[u8]) -> bool {
        if self.closed {
            return false;
        }
        if !self.flush_outbound() {
            self.close_abort();
            return false;
        }
        let deflated = if self.permessage_deflate
            && opcode == OP_TEXT
            && payload.len() >= MIN_DEFLATE_BYTES
            && payload.len() < crate::ws_scoping::MAX_COMPRESSED_FRAME_BYTES
        {
            deflate_with_encoder(&mut self.deflate_encoder, payload)
                .ok()
                .filter(|comp| comp.len() < payload.len())
        } else {
            None
        };
        let frame = match deflated.as_deref() {
            Some(comp) => encode_ws_frame(opcode, comp, true),
            None => encode_ws_frame(opcode, payload, false),
        };
        if self.pending_outbound_bytes().saturating_add(frame.len()) > self.max_outbound_bytes {
            self.close_abort();
            return false;
        }
        self.outbound.extend_from_slice(&frame);
        if !self.flush_outbound() {
            self.close_abort();
            return false;
        }
        if self.pending_outbound_bytes() > 0
            && let Some(wake) = &self.wake
        {
            wake.notify();
        }
        true
    }

    fn enqueue_text(&mut self, text: &str) -> bool {
        self.enqueue_frame(OP_TEXT, text.as_bytes())
    }

    fn enqueue_shared_event(&mut self, seq: u64, event: Value, omitted: Vec<String>) -> bool {
        let mut frame = json!({"type":"event", "seq":seq, "space":"loopback"});
        frame["event"] = event;
        if !omitted.is_empty() {
            frame["omittedRuntimeThreadIds"] =
                Value::Array(omitted.into_iter().map(Value::String).collect());
        }
        self.enqueue_text(&frame.to_string())
    }

    fn send_close_and_drain(&mut self, code: u16) {
        self.send_raw_close_and_drain(&code.to_be_bytes());
    }

    fn send_raw_close_and_drain(&mut self, payload: &[u8]) {
        if self.closed {
            return;
        }
        let frame = encode_ws_frame(OP_CLOSE, payload, false);
        self.outbound.extend_from_slice(&frame);
        let deadline = Instant::now() + Duration::from_millis(CLOSE_DRAIN_MS);
        while self.pending_outbound_bytes() > 0 && Instant::now() < deadline {
            if !self.flush_outbound() {
                break;
            }
            if self.pending_outbound_bytes() > 0
                && crate::http::wait_socket(self.stream.socket(), true, Some(deadline)).is_err()
            {
                break;
            }
        }
        self.closed = true;
        self.closed_flag.store(true, Ordering::Release);
    }

    fn filter_outbound_event(&mut self, event: &Value) -> Option<(Value, Vec<String>)> {
        let event_type = event.get("type").and_then(Value::as_str);
        if event_type.is_some_and(crate::ws_scoping::is_desktop_internal_event_type) {
            return None;
        }
        if matches!(event_type, Some("settings-changed" | "settings-updated")) {
            let mut projected = event.clone();
            if let Some(settings) = projected.get_mut("settings") {
                *settings = crate::app_controls::redact_shared_settings(settings);
            }
            return Some((projected, Vec::new()));
        }
        if event_type == Some("settings-subject-changed") {
            let mut projected = event.clone();
            if let Some(fields) = projected.as_object_mut() {
                fields.remove("value");
            }
            return Some((projected, Vec::new()));
        }
        if self.catalog_changes_bounded && event_type == Some("remote-projects-changed") {
            return Some((
                json!({ "type": "remote-projects-changed", "mode": "signal" }),
                Vec::new(),
            ));
        }
        if event_type == Some("remote-git-state") && !self.desktop_internal {
            let interests = self.git_interests.as_deref().unwrap_or_default();
            // Keep the shared sequence contiguous even when this checkout is
            // outside the client's interests. Never send its file list.
            let wanted = |reference: &Value| {
                interests.iter().any(|interest| {
                matches!(interest, crate::ws_scoping::GitStateInterest::Target {project_id,worktree_path,..}
                    if reference["projectId"] == *project_id && reference["worktreePath"].as_str() == worktree_path.as_deref())
            })
            };
            let mut projected =
                crate::ws_scoping::project_git_event_for_interests(event, interests);
            if let Some(patch) = projected.get_mut("patch").and_then(Value::as_object_mut) {
                if let Some(targets) = patch.get_mut("targets").and_then(Value::as_object_mut) {
                    targets.retain(|_, row| wanted(&row["ref"]));
                }
                if patch.get("treeChanged").is_some_and(|r| !wanted(r)) {
                    patch.remove("treeChanged");
                }
            }
            return Some((projected, Vec::new()));
        }
        if let Some(interested) = &self.thread_interests
            && matches!(
                event_type,
                Some(
                    "thread-runtime-event"
                        | "thread-runtime-events"
                        | "thread-runtime-events-multi"
                )
            )
        {
            let scoped =
                crate::ws_scoping::filter_event_for_item_interests(event, Some(interested));
            if self.desktop_internal && is_empty_runtime_event_envelope(&scoped.event) {
                return None;
            }
            return Some((
                self.notice_gate.filter(scoped.event),
                scoped.omitted_runtime_thread_ids,
            ));
        }
        Some((self.notice_gate.filter(event.clone()), Vec::new()))
    }

    fn deliver(&mut self, delivery: DeliveryMessage) -> bool {
        if self.closed {
            return false;
        }
        if self.revoked.load(Ordering::SeqCst) {
            return true;
        }
        let Some(message) = &delivery.message else {
            return false;
        };
        match message {
            BusMessage::Shared(seq, _) => {
                if *seq <= self.events_sent_seq {
                    return true;
                }
                self.pending_shared.insert(*seq, delivery);
                while let Some(next) = self.pending_shared.remove(&(self.events_sent_seq + 1)) {
                    let Some(BusMessage::Shared(_, next_event)) = &next.message else {
                        return false;
                    };
                    let next_seq = self.events_sent_seq + 1;
                    self.events_sent_seq = next_seq;
                    let Some((filtered, omitted)) = self.filter_outbound_event(next_event) else {
                        continue;
                    };
                    if !self.enqueue_shared_event(next_seq, filtered, omitted) {
                        return false;
                    }
                }
                true
            }
            BusMessage::Desktop(dseq, _) => {
                if !self.desktop_internal || *dseq <= self.desktop_sent_seq {
                    return true;
                }
                self.pending_desktop.insert(*dseq, delivery);
                while let Some(next) = self.pending_desktop.remove(&(self.desktop_sent_seq + 1)) {
                    let Some(BusMessage::Desktop(_, next_event)) = &next.message else {
                        return false;
                    };
                    let next_dseq = self.desktop_sent_seq + 1;
                    self.desktop_sent_seq = next_dseq;
                    let frame = json!({
                        "type": "desktop-event",
                        "seq": next_dseq,
                        "space": "ipc",
                        "event": next_event.as_ref(),
                    })
                    .to_string();
                    if !self.enqueue_text(&frame) {
                        return false;
                    }
                }
                true
            }
            BusMessage::TerminalOutput(event) => self.send_terminal_output_event(event),
        }
    }

    fn handle_v2_baseline_ack(
        &mut self,
        terminal_id: &str,
        watch_id: &str,
        through_cursor: u64,
    ) -> bool {
        let Some(pending) = self.pending_v2_baselines.get_mut(terminal_id) else {
            return true;
        };
        if pending.watch_id != watch_id {
            return true;
        }
        pending.acked_cursor = pending.acked_cursor.max(through_cursor);
        self.flush_v2_baseline(terminal_id)
    }

    fn flush_v2_baseline(&mut self, terminal_id: &str) -> bool {
        let (frames, completed_live) = {
            let Some(pending) = self.pending_v2_baselines.get_mut(terminal_id) else {
                return true;
            };
            let mut in_flight_bytes: usize = pending.chunks[..pending.next_chunk_index]
                .iter()
                .filter(|c| c.to_cursor > pending.acked_cursor)
                .map(|c| c.utf8_bytes)
                .sum();
            let chunk_count = pending.chunks.len();
            let mut frames = Vec::new();
            while pending.next_chunk_index < chunk_count {
                let chunk = &mut pending.chunks[pending.next_chunk_index];
                if in_flight_bytes > 0
                    && in_flight_bytes.saturating_add(chunk.utf8_bytes) > pending.max_window_bytes
                {
                    break;
                }
                let msg = json!({
                    "type": "terminal-watch-baseline-chunk",
                    "id": pending.terminal_id,
                    "cursorSync": {
                        "version": 2,
                        "watchId": pending.watch_id,
                        "generation": pending.generation,
                        "chunkIndex": chunk.chunk_index,
                        "chunkCount": chunk_count,
                        "fromCursor": chunk.from_cursor,
                        "toCursor": chunk.to_cursor,
                        "data": chunk.data,
                        "processState": pending.process_state,
                        "terminalSize": pending.terminal_size,
                        "resumeServed": pending.resume_served,
                    }
                });
                frames.push(msg.to_string());
                in_flight_bytes = in_flight_bytes.saturating_add(chunk.utf8_bytes);
                // Sent data is never retransmitted. Keep cursor and byte metadata
                // for acknowledgements without retaining the baseline text.
                chunk.data = String::new();
                pending.next_chunk_index += 1;
            }
            let finished = pending.next_chunk_index >= chunk_count;
            let live = if finished {
                let removed = self.pending_v2_baselines.remove(terminal_id);
                removed.map(|p| p.buffered_live)
            } else {
                None
            };
            (frames, live)
        };
        if completed_live.is_some() {
            self.sync_watched_threads();
        }
        for frame in frames {
            if !self.enqueue_text(&frame) {
                return false;
            }
        }
        if let Some(live_events) = completed_live {
            for ev in live_events {
                if !self.send_terminal_output_event(&ev) {
                    return false;
                }
            }
        }
        true
    }

    fn send_terminal_output_event(&mut self, event: &Value) -> bool {
        let Some(thread_id) = event.get("threadId").and_then(Value::as_str) else {
            return true;
        };
        if let Some(pending) = self.pending_v2_baselines.get_mut(thread_id) {
            let next_bytes = event
                .get("data")
                .and_then(Value::as_str)
                .map_or(0, str::len);
            // Bound metadata and allocation overhead even for empty output events.
            if pending.buffered_live.len() >= 4096
                || pending.buffered_live_bytes.saturating_add(next_bytes) > self.max_outbound_bytes
            {
                self.close_abort();
                return false;
            }
            pending.buffered_live_bytes += next_bytes;
            pending.buffered_live.push(event.clone());
            return true;
        }
        let Some(mode) = self.terminal_watches.get_mut(thread_id) else {
            return true;
        };
        let raw_data = event.get("data").and_then(Value::as_str).unwrap_or("");
        let out = match mode {
            TerminalWatchMode::Legacy => json!({
                "type": "terminal-output",
                "id": thread_id,
                "data": raw_data,
            }),
            TerminalWatchMode::Reliable {
                watch_id,
                generation,
                sent_through_cursor,
            } => {
                if let Some(ev_gen) = event.get("terminalInstanceId").and_then(Value::as_str)
                    && generation.as_deref() != Some(ev_gen)
                {
                    *generation = Some(ev_gen.to_owned());
                    *sent_through_cursor = 0;
                }
                let to_cursor = event
                    .get("outputLength")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                if to_cursor <= *sent_through_cursor {
                    return true;
                }
                let utf16_len = u64::try_from(raw_data.encode_utf16().count()).unwrap_or(0);
                let raw_from = event
                    .get("fromCursor")
                    .and_then(Value::as_u64)
                    .unwrap_or_else(|| to_cursor.saturating_sub(utf16_len));
                let (from_cursor, slice_data): (u64, String) = if raw_from < *sent_through_cursor {
                    let skip_units = usize::try_from(*sent_through_cursor - raw_from).unwrap_or(0);
                    let utf16: Vec<u16> = raw_data.encode_utf16().collect();
                    let trimmed = String::from_utf16_lossy(utf16.get(skip_units..).unwrap_or(&[]));
                    (*sent_through_cursor, trimmed)
                } else {
                    (raw_from, raw_data.to_owned())
                };
                *sent_through_cursor = to_cursor;
                let gen_str = event
                    .get("terminalInstanceId")
                    .and_then(Value::as_str)
                    .or(generation.as_deref())
                    .unwrap_or("");
                let mut cs = Map::new();
                cs.insert("version".to_owned(), json!(1));
                cs.insert("watchId".to_owned(), json!(watch_id));
                cs.insert("generation".to_owned(), json!(gen_str));
                cs.insert("fromCursor".to_owned(), json!(from_cursor));
                cs.insert("toCursor".to_owned(), json!(to_cursor));
                if let Some(cols) = event.get("terminalColumns")
                    && !cols.is_null()
                {
                    cs.insert("terminalColumns".to_owned(), cols.clone());
                }
                json!({
                    "type": "terminal-output",
                    "id": thread_id,
                    "data": slice_data,
                    "cursorSync": Value::Object(cs),
                })
            }
        };
        self.enqueue_text(&out.to_string())
    }
}

fn send_watch_error(
    outbound: &Mutex<WsOutbound>,
    terminal_id: &str,
    watch_id: &str,
    code: &str,
    retryable: bool,
    reason: Option<&str>,
) -> bool {
    let mut res = Map::new();
    res.insert("status".to_owned(), json!("error"));
    res.insert("code".to_owned(), json!(code));
    res.insert("retryable".to_owned(), json!(retryable));
    if let Some(r) = reason {
        res.insert("reason".to_owned(), json!(r));
    }
    let msg = json!({
        "type": "terminal-watch-result",
        "id": terminal_id,
        "cursorSync": {
            "version": 1,
            "watchId": watch_id,
            "result": Value::Object(res),
        },
    });
    lock_outbound(outbound).enqueue_text(&msg.to_string())
}

fn split_utf8_chunks_with_utf16_offsets(
    slice_from: u64,
    data: &str,
    max_chunk_bytes: usize,
) -> Vec<BaselineChunkSpec> {
    if data.is_empty() {
        return vec![BaselineChunkSpec {
            chunk_index: 0,
            from_cursor: slice_from,
            to_cursor: slice_from,
            data: String::new(),
            utf8_bytes: 0,
        }];
    }
    let limit = max_chunk_bytes.max(4);
    let mut chunks = Vec::new();
    let mut start = 0usize;
    let mut cursor = slice_from;
    while start < data.len() {
        let mut end = start;
        for (idx, ch) in data[start..].char_indices() {
            let next_end = start + idx + ch.len_utf8();
            if next_end - start > limit && end > start {
                break;
            }
            end = next_end;
        }
        if end == start {
            if let Some(ch) = data[start..].chars().next() {
                end = start + ch.len_utf8();
            } else {
                break;
            }
        }
        let part = &data[start..end];
        let units = u64::try_from(part.encode_utf16().count()).unwrap_or(0);
        chunks.push(BaselineChunkSpec {
            chunk_index: chunks.len(),
            from_cursor: cursor,
            to_cursor: cursor.saturating_add(units),
            data: part.to_owned(),
            utf8_bytes: part.len(),
        });
        cursor = cursor.saturating_add(units);
        start = end;
    }
    chunks
}

fn handle_terminal_watch_msg(
    outbound: &Mutex<WsOutbound>,
    terminal_id: &str,
    cursor_sync: Option<crate::ws_scoping::TerminalCursorSyncRequest>,
    options: &WsConnectionOptions,
) -> bool {
    {
        let mut out = lock_outbound(outbound);
        if let Some(sync) = cursor_sync.as_ref()
            && sync.version != 1
            && sync.version != 2
        {
            out.pending_v2_baselines.remove(terminal_id);
            out.terminal_watches.remove(terminal_id);
            out.sync_watched_threads();
            drop(out);
            return send_watch_error(
                outbound,
                terminal_id,
                &sync.watch_id,
                "unavailable",
                false,
                Some("unsupported-version"),
            );
        }
        if !out.terminal_watches.contains_key(terminal_id)
            && out.terminal_watches.len() >= crate::ws_scoping::MAX_TERMINAL_WATCHES_PER_CLIENT
        {
            drop(out);
            return match cursor_sync {
                Some(sync) => send_watch_error(
                    outbound,
                    terminal_id,
                    &sync.watch_id,
                    "unavailable",
                    true,
                    Some("client-watch-capacity"),
                ),
                None => true,
            };
        }
        out.pending_v2_baselines.remove(terminal_id);
        let Some(sync) = cursor_sync else {
            out.terminal_watches
                .insert(terminal_id.to_owned(), TerminalWatchMode::Legacy);
            out.sync_watched_threads();
            return true;
        };
        if options.native_supervisor.is_none() && options.supervisor_bridge.is_none() {
            out.terminal_watches.remove(terminal_id);
            out.sync_watched_threads();
            drop(out);
            return send_watch_error(
                outbound,
                terminal_id,
                &sync.watch_id,
                "unavailable",
                true,
                None,
            );
        }
        drop(out);
        finish_reliable_terminal_watch(outbound, terminal_id, sync, options)
    }
}

fn finish_reliable_terminal_watch(
    outbound: &Mutex<WsOutbound>,
    terminal_id: &str,
    sync: crate::ws_scoping::TerminalCursorSyncRequest,
    options: &WsConnectionOptions,
) -> bool {
    let snap = match crate::native_supervisor::dispatch_native_or_bridge(
        options.native_supervisor.as_deref(),
        options.supervisor_bridge.as_deref(),
        "readTerminalSnapshot",
        json!({ "threadId": terminal_id }),
    ) {
        Ok(val) => val,
        Err(SupervisorBridgeError::Reply(msg))
            if msg.to_ascii_lowercase().contains("not-found")
                || msg.to_ascii_lowercase().contains("not found") =>
        {
            let mut out = lock_outbound(outbound);
            out.terminal_watches.remove(terminal_id);
            out.sync_watched_threads();
            drop(out);
            return send_watch_error(
                outbound,
                terminal_id,
                &sync.watch_id,
                "not-found",
                false,
                None,
            );
        }
        Err(_) => {
            let mut out = lock_outbound(outbound);
            out.terminal_watches.remove(terminal_id);
            out.sync_watched_threads();
            drop(out);
            return send_watch_error(
                outbound,
                terminal_id,
                &sync.watch_id,
                "unavailable",
                true,
                None,
            );
        }
    };
    let generation = snap
        .get("generation")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let from_cursor = snap.get("fromCursor").and_then(Value::as_u64).unwrap_or(0);
    let to_cursor = snap.get("toCursor").and_then(Value::as_u64).unwrap_or(0);
    let data = snap.get("data").and_then(Value::as_str).unwrap_or("");
    let process_state = snap
        .get("processState")
        .and_then(Value::as_str)
        .unwrap_or("exited");
    let terminal_size = snap
        .get("terminalSize")
        .cloned()
        .unwrap_or_else(|| json!({ "cols": 80, "rows": 24 }));

    let mut out = lock_outbound(outbound);
    out.terminal_watches.insert(
        terminal_id.to_owned(),
        TerminalWatchMode::Reliable {
            watch_id: sync.watch_id.clone(),
            generation: generation.clone(),
            sent_through_cursor: to_cursor,
        },
    );
    out.sync_watched_threads();

    if sync.version == 2 {
        let resume_served = sync.resume.as_ref().is_some_and(|resume| {
            generation.as_deref() == Some(resume.generation.as_str())
                && resume.cursor >= from_cursor
                && resume.cursor <= to_cursor
        });
        let (slice_from, slice_data): (u64, String) =
            if resume_served && let Some(resume) = &sync.resume {
                let skip_units = usize::try_from(resume.cursor - from_cursor).unwrap_or(0);
                let utf16: Vec<u16> = data.encode_utf16().collect();
                let tail = String::from_utf16_lossy(utf16.get(skip_units..).unwrap_or(&[]));
                (resume.cursor, tail)
            } else {
                (from_cursor, data.to_owned())
            };
        let max_chunk_bytes = usize::try_from(
            sync.max_chunk_bytes
                .unwrap_or(DEFAULT_V2_MAX_CHUNK_BYTES)
                .clamp(MIN_V2_MAX_CHUNK_BYTES, MAX_V2_MAX_CHUNK_BYTES),
        )
        .unwrap_or(DEFAULT_V2_MAX_CHUNK_BYTES as usize);
        let max_window_bytes = usize::try_from(
            sync.max_window_bytes
                .unwrap_or(DEFAULT_V2_MAX_CHUNK_BYTES)
                .clamp(MIN_V2_MAX_CHUNK_BYTES, 1024 * 1024),
        )
        .unwrap_or(max_chunk_bytes);
        let chunks = split_utf8_chunks_with_utf16_offsets(slice_from, &slice_data, max_chunk_bytes);
        out.pending_v2_baselines.insert(
            terminal_id.to_owned(),
            PendingV2Baseline {
                terminal_id: terminal_id.to_owned(),
                watch_id: sync.watch_id,
                generation,
                process_state: process_state.to_owned(),
                terminal_size,
                resume_served,
                chunks,
                max_window_bytes,
                next_chunk_index: 0,
                acked_cursor: slice_from,
                buffered_live: Vec::new(),
                buffered_live_bytes: 0,
            },
        );
        out.sync_watched_threads();
        return out.flush_v2_baseline(terminal_id);
    }

    let result_msg = json!({
        "type": "terminal-watch-result",
        "id": terminal_id,
        "cursorSync": {
            "version": 1,
            "watchId": sync.watch_id,
            "result": {
                "status": "ready",
                "generation": generation,
                "fromCursor": from_cursor,
                "toCursor": to_cursor,
                "data": data,
                "processState": process_state,
                "terminalSize": terminal_size,
            }
        }
    });
    out.enqueue_text(&result_msg.to_string())
}

fn handle_text(
    outbound: &Arc<Mutex<WsOutbound>>,
    payload: &[u8],
    bus: &EventBus,
    connection_id: &str,
    options: &WsConnectionOptions,
) -> bool {
    let Ok(validated) = crate::ws_scoping::validate_inbound_ws_message(payload, &options.scopes)
    else {
        return true;
    };
    match validated {
        crate::ws_scoping::InboundWsMessage::BrowserWatch => {
            bus.browser
                .watch(connection_id, views::sender(outbound, options), options);
            true
        }
        crate::ws_scoping::InboundWsMessage::BrowserUnwatch => {
            bus.browser.unwatch(connection_id, options);
            true
        }
        crate::ws_scoping::InboundWsMessage::BrowserInput(input) => {
            if let Some(native) = &options.native_request
                && views::live(options)
            {
                let _ = native("browser-input", input);
            }
            true
        }
        crate::ws_scoping::InboundWsMessage::VisionWatch {
            thread_id,
            watch_id,
        } => {
            views::watch_vision(outbound, options, thread_id, watch_id);
            true
        }
        crate::ws_scoping::InboundWsMessage::VisionUnwatch { watch_id } => {
            lock_outbound(outbound).vision.remove(&watch_id);
            true
        }
        crate::ws_scoping::InboundWsMessage::CrossHostReadResult(message) => {
            if views::live(options) {
                bus.relay.respond(connection_id, &message);
            }
            true
        }
        crate::ws_scoping::InboundWsMessage::Ping { id, sent_at } => {
            let mut pong = serde_json::Map::new();
            pong.insert("type".to_owned(), json!("pong"));
            pong.insert("receivedAt".to_owned(), json!(now_ms()));
            if let Some(id) = id {
                pong.insert("id".to_owned(), Value::String(id));
            }
            if let Some(sent_at) = sent_at {
                pong.insert("sentAt".to_owned(), sent_at);
            }
            lock_outbound(outbound).enqueue_text(&serde_json::Value::Object(pong).to_string())
        }
        crate::ws_scoping::InboundWsMessage::ThreadItemInterests { thread_ids } => {
            lock_outbound(outbound).thread_interests = Some(thread_ids.iter().cloned().collect());
            bus.record_thread_interests(connection_id, thread_ids);
            true
        }
        crate::ws_scoping::InboundWsMessage::GitStateInterests { interests } => {
            lock_outbound(outbound).git_interests = Some(interests.clone());
            let raw = interests
                .into_iter()
                .filter_map(|item| serde_json::to_value(item).ok())
                .collect();
            bus.record_git_interests(connection_id, raw);
            true
        }
        crate::ws_scoping::InboundWsMessage::TerminalWatch { id, cursor_sync } => {
            handle_terminal_watch_msg(outbound, &id, cursor_sync, options)
        }
        crate::ws_scoping::InboundWsMessage::TerminalUnwatch { id } => {
            let mut out = lock_outbound(outbound);
            out.pending_v2_baselines.remove(&id);
            out.terminal_watches.remove(&id);
            out.sync_watched_threads();
            true
        }
        crate::ws_scoping::InboundWsMessage::TerminalWatchBaselineAck {
            id,
            watch_id,
            through_cursor,
        } => lock_outbound(outbound).handle_v2_baseline_ack(&id, &watch_id, through_cursor),
        crate::ws_scoping::InboundWsMessage::TerminalInput { id, data } => {
            if options.native_supervisor.is_some() || options.supervisor_bridge.is_some() {
                let _ = crate::native_supervisor::dispatch_native_or_bridge(
                    options.native_supervisor.as_deref(),
                    options.supervisor_bridge.as_deref(),
                    "writeTerminal",
                    json!({ "threadId": id, "data": data }),
                );
            }
            true
        }
    }
}

struct Frame {
    fin: bool,
    opcode: u8,
    compressed: bool,
    payload: Vec<u8>,
}

struct FrameReader {
    stream: crate::http::Connection,
    buffer: Vec<u8>,
    pos: usize,
    revoked: Arc<AtomicBool>,
    closed_flag: Arc<AtomicBool>,
    outbound: Arc<Mutex<WsOutbound>>,
    wake: Option<WsWake>,
    has_shutdown_wake: bool,
    heartbeat: Heartbeat,
    session_live: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
}

/// Finds peers that vanished without closing. Each one would otherwise keep
/// its connection slot, watches and event delivery for as long as the host runs.
struct Heartbeat {
    interval: Duration,
    due: Instant,
    /// Bytes arrived from the peer since the last ping.
    heard: bool,
    /// Bytes sent when the last ping was queued, and once it is on the wire. A
    /// slow client still draining what is ahead of the ping cannot answer yet.
    flushed: u64,
    ping_sent_at: u64,
}

impl Heartbeat {
    fn new(interval: Duration) -> Self {
        Self {
            interval,
            due: Instant::now() + interval,
            heard: true,
            flushed: 0,
            ping_sent_at: 0,
        }
    }

    fn wait_ms(&self) -> i32 {
        let left = self.due.saturating_duration_since(Instant::now());
        i32::try_from(left.as_nanos().div_ceil(1_000_000)).unwrap_or(i32::MAX)
    }

    fn peer_is_alive(&self, flushed: u64) -> bool {
        self.heard || (self.flushed < self.ping_sent_at && flushed > self.flushed)
    }

    fn pinged(&mut self, flushed: u64, pending: usize) {
        self.heard = false;
        self.flushed = flushed;
        self.ping_sent_at = flushed + pending as u64;
        self.due = Instant::now() + self.interval;
    }
}

const MAX_COALESCED_OUTPUT_DATA_BYTES: usize = 64 * 1024;
const MAX_DELIVERY_DRAIN_BATCH: usize = 64;

fn lock_watched(watched: &Mutex<HashSet<String>>) -> MutexGuard<'_, HashSet<String>> {
    watched
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn coalesce_terminal_deliveries(deliveries: &mut [DeliveryMessage]) -> Vec<BusMessage> {
    // Keep the delivery reservations alive until the merged output is sent.
    coalesce_bus_batch(
        deliveries
            .iter_mut()
            .filter_map(|delivery| delivery.message.take()),
    )
}

fn coalesce_bus_batch(msgs: impl IntoIterator<Item = BusMessage>) -> Vec<BusMessage> {
    let mut control = Vec::new();
    let mut terminals: Vec<Arc<Value>> = Vec::new();
    let mut tail_by_thread: HashMap<String, usize> = HashMap::new();

    for msg in msgs {
        match msg {
            BusMessage::Shared(_, _) | BusMessage::Desktop(_, _) => control.push(msg),
            BusMessage::TerminalOutput(ev) => {
                let Some(tid) = ev
                    .get("threadId")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                else {
                    continue;
                };
                let next_from = ev.get("fromCursor").and_then(Value::as_u64);
                let next_to = ev.get("outputLength").and_then(Value::as_u64);
                let next_gen = ev.get("terminalInstanceId").and_then(Value::as_str);
                let next_cols = ev.get("terminalColumns").and_then(Value::as_u64);
                let next_data = ev.get("data").and_then(Value::as_str);

                let mut merged = false;
                if let (Some(idx), Some(n_from), Some(n_to), Some(n_data)) = (
                    tail_by_thread.get(&tid).copied(),
                    next_from,
                    next_to,
                    next_data,
                ) {
                    let prev = &mut terminals[idx];
                    let prev_to = prev.get("outputLength").and_then(Value::as_u64);
                    let prev_gen = prev.get("terminalInstanceId").and_then(Value::as_str);
                    let prev_cols = prev.get("terminalColumns").and_then(Value::as_u64);
                    let prev_len = prev.get("data").and_then(Value::as_str).map_or(0, str::len);
                    if prev_to == Some(n_from)
                        && n_to >= n_from
                        && prev_gen == next_gen
                        && prev_cols == next_cols
                        && prev_len.saturating_add(n_data.len()) <= MAX_COALESCED_OUTPUT_DATA_BYTES
                        && let Some(prev_obj) = Arc::make_mut(prev).as_object_mut()
                    {
                        if let Some(Value::String(buf)) = prev_obj.get_mut("data") {
                            buf.push_str(n_data);
                        }
                        prev_obj.insert("outputLength".to_owned(), json!(n_to));
                        if let Some(commit) = ev.get("streamCommit") {
                            prev_obj.insert("streamCommit".to_owned(), commit.clone());
                        }
                        merged = true;
                    }
                }
                if !merged {
                    let idx = terminals.len();
                    terminals.push(ev);
                    tail_by_thread.insert(tid, idx);
                }
            }
        }
    }

    control.extend(terminals.into_iter().map(BusMessage::TerminalOutput));
    control
}

enum ReadOutcome {
    Ok,
    Closed,
    Shutdown,
    /// The session was revoked while waiting; the caller answers Close (1008).
    Revoked,
}

impl FrameReader {
    fn session_is_live(&self) -> bool {
        self.session_live.as_ref().is_none_or(|live| live())
    }

    /// Ends the connection when its session has expired or its peer is gone.
    fn check_heartbeat(&mut self) -> Option<ReadOutcome> {
        if Instant::now() < self.heartbeat.due {
            return None;
        }
        if !self.session_is_live() {
            return Some(ReadOutcome::Revoked);
        }
        let mut out = lock_outbound(&self.outbound);
        if !self.heartbeat.peer_is_alive(out.flushed_bytes) {
            out.close_abort();
            return Some(ReadOutcome::Closed);
        }
        if !out.enqueue_frame(OP_PING, &[]) {
            return Some(ReadOutcome::Closed);
        }
        self.heartbeat
            .pinged(out.flushed_bytes, out.pending_outbound_bytes());
        None
    }

    /// Fill `out` fully, polling non-blocking I/O so the shutdown, revocation,
    /// and outbound flush paths stay responsive.
    fn read_exact(&mut self, out: &mut [u8], shutdown: &AtomicBool) -> ReadOutcome {
        let mut filled = 0usize;
        while filled < out.len() {
            if shutdown.load(Ordering::SeqCst) {
                return ReadOutcome::Shutdown;
            }
            if self.revoked.load(Ordering::SeqCst) {
                return ReadOutcome::Revoked;
            }
            if self.closed_flag.load(Ordering::Acquire) {
                return ReadOutcome::Closed;
            }
            if let Some(ended) = self.check_heartbeat() {
                return ended;
            }
            if self.pos < self.buffer.len() {
                let take = (self.buffer.len() - self.pos).min(out.len() - filled);
                out[filled..filled + take].copy_from_slice(&self.buffer[self.pos..self.pos + take]);
                self.pos += take;
                filled += take;
                if self.pos >= self.buffer.len() {
                    self.buffer = Vec::new();
                    self.pos = 0;
                }
            } else {
                match self.stream.read(&mut out[filled..]) {
                    Ok(0) => return ReadOutcome::Closed,
                    Ok(count) => {
                        filled += count;
                        self.heartbeat.heard = true;
                    }
                    Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                    Err(error)
                        if error.kind() == ErrorKind::WouldBlock
                            || error.kind() == ErrorKind::TimedOut =>
                    {
                        if let Some(wake) = &self.wake {
                            wake.drain();
                        }
                        if shutdown.load(Ordering::SeqCst) {
                            return ReadOutcome::Shutdown;
                        }
                        if self.revoked.load(Ordering::SeqCst) {
                            return ReadOutcome::Revoked;
                        }
                        if self.closed_flag.load(Ordering::Acquire) {
                            return ReadOutcome::Closed;
                        }
                        let (closed, pending_bytes) = {
                            let mut out_guard = lock_outbound(&self.outbound);
                            if out_guard.closed || !out_guard.flush_outbound() {
                                out_guard.close_abort();
                                (true, 0)
                            } else {
                                (false, out_guard.pending_outbound_bytes())
                            }
                        };
                        if closed {
                            return if self.revoked.load(Ordering::SeqCst) {
                                ReadOutcome::Revoked
                            } else {
                                ReadOutcome::Closed
                            };
                        }
                        #[cfg(any(unix, windows))]
                        if let Some(wake) = &self.wake {
                            let timeout_ms = if self.has_shutdown_wake {
                                self.heartbeat.wait_ms()
                            } else if pending_bytes > 0 {
                                FLUSH_POLL_MS as i32
                            } else {
                                IDLE_POLL_MS as i32
                            };
                            wake.wait_ready(self.stream.socket(), pending_bytes > 0, timeout_ms);
                            continue;
                        }
                        let _ = self.has_shutdown_wake;
                        let wait_ms = if pending_bytes > 0 {
                            FLUSH_POLL_MS
                        } else {
                            IDLE_POLL_MS
                        };
                        std::thread::sleep(Duration::from_millis(wait_ms));
                        continue;
                    }
                    Err(_) => return ReadOutcome::Closed,
                }
            }
        }
        ReadOutcome::Ok
    }
}

/// Outcome of reading one client frame.
enum FrameRead {
    Frame(Frame),
    /// Server shutdown; the caller answers Close (1001).
    Shutdown,
    /// The session was revoked; the caller answers Close (1008).
    Revoked,
    /// RFC 6455 violation; the caller answers Close with this status.
    ProtocolError(u16),
    /// EOF or transport error; the connection ends without a Close.
    Closed,
}

fn read_frame(
    reader: &mut FrameReader,
    shutdown: &AtomicBool,
    permessage_deflate: bool,
) -> FrameRead {
    let mut head = [0u8; 2];
    match reader.read_exact(&mut head, shutdown) {
        ReadOutcome::Ok => {}
        ReadOutcome::Shutdown => return FrameRead::Shutdown,
        ReadOutcome::Revoked => return FrameRead::Revoked,
        ReadOutcome::Closed => return FrameRead::Closed,
    }
    let fin = head[0] & 0x80 != 0;
    let rsv = head[0] & RSV_MASK;
    let opcode = head[0] & 0x0f;
    // RFC 6455 §5.2 & RFC 7692: unknown/reserved opcodes or unnegotiated RSV bits
    // are protocol errors. RSV1 is permitted only on the initial data frame when
    // `permessage-deflate` was negotiated.
    if !matches!(
        opcode,
        OP_CONTINUATION | OP_TEXT | OP_BINARY | OP_CLOSE | OP_PING | OP_PONG
    ) {
        return FrameRead::ProtocolError(CLOSE_PROTOCOL_ERROR);
    }
    let compressed = if opcode == OP_TEXT || opcode == OP_BINARY {
        if rsv == RSV1_BIT && permessage_deflate {
            true
        } else if rsv != 0 {
            return FrameRead::ProtocolError(CLOSE_PROTOCOL_ERROR);
        } else {
            false
        }
    } else {
        if rsv != 0 {
            return FrameRead::ProtocolError(CLOSE_PROTOCOL_ERROR);
        }
        false
    };
    let masked = head[1] & 0x80 != 0;
    let mut len = u64::from(head[1] & 0x7f);
    if len == 126 {
        let mut ext = [0u8; 2];
        match reader.read_exact(&mut ext, shutdown) {
            ReadOutcome::Ok => {}
            ReadOutcome::Shutdown => return FrameRead::Shutdown,
            ReadOutcome::Revoked => return FrameRead::Revoked,
            ReadOutcome::Closed => return FrameRead::Closed,
        }
        len = u64::from(u16::from_be_bytes(ext));
    } else if len == 127 {
        let mut ext = [0u8; 8];
        match reader.read_exact(&mut ext, shutdown) {
            ReadOutcome::Ok => {}
            ReadOutcome::Shutdown => return FrameRead::Shutdown,
            ReadOutcome::Revoked => return FrameRead::Revoked,
            ReadOutcome::Closed => return FrameRead::Closed,
        }
        len = u64::from_be_bytes(ext);
    }
    // RFC 6455 §5.5: control frames are single, unfragmented, <= 125 bytes.
    if opcode >= 0x8 && (!fin || len > 125) {
        return FrameRead::ProtocolError(CLOSE_PROTOCOL_ERROR);
    }
    // RFC 6455 §5.1: the server MUST close on an unmasked client frame.
    if !masked {
        return FrameRead::ProtocolError(CLOSE_PROTOCOL_ERROR);
    }
    if len > MAX_MESSAGE_BYTES as u64 {
        return FrameRead::ProtocolError(CLOSE_MESSAGE_TOO_BIG);
    }
    let mut mask_key = [0u8; 4];
    match reader.read_exact(&mut mask_key, shutdown) {
        ReadOutcome::Ok => {}
        ReadOutcome::Shutdown => return FrameRead::Shutdown,
        ReadOutcome::Revoked => return FrameRead::Revoked,
        ReadOutcome::Closed => return FrameRead::Closed,
    }
    let mut payload = vec![0u8; len as usize];
    if len > 0 {
        match reader.read_exact(&mut payload, shutdown) {
            ReadOutcome::Ok => {}
            ReadOutcome::Shutdown => return FrameRead::Shutdown,
            ReadOutcome::Revoked => return FrameRead::Revoked,
            ReadOutcome::Closed => return FrameRead::Closed,
        }
    }
    let (chunks, remainder) = payload.as_chunks_mut::<4>();
    for chunk in chunks {
        chunk[0] ^= mask_key[0];
        chunk[1] ^= mask_key[1];
        chunk[2] ^= mask_key[2];
        chunk[3] ^= mask_key[3];
    }
    for (index, byte) in remainder.iter_mut().enumerate() {
        *byte ^= mask_key[index];
    }
    FrameRead::Frame(Frame {
        fin,
        opcode,
        compressed,
        payload,
    })
}

fn inflate_message(mut framed: Vec<u8>, max_payload: usize) -> std::io::Result<Vec<u8>> {
    // permessage-deflate strips the sync-flush tail; restore it with an empty
    // final stored block for flate2's raw DeflateDecoder.
    framed.extend_from_slice(&[0, 0, 0xff, 0xff, 1, 0, 0, 0xff, 0xff]);
    let decoder = DeflateDecoder::new(Cursor::new(framed));
    let mut output = Vec::new();
    decoder
        .take(max_payload.saturating_add(1) as u64)
        .read_to_end(&mut output)?;
    if output.len() > max_payload {
        return Err(std::io::Error::new(
            ErrorKind::FileTooLarge,
            "inflated websocket message too large",
        ));
    }
    Ok(output)
}

fn deflate_with_encoder(
    slot: &mut Option<DeflateEncoder<Vec<u8>>>,
    payload: &[u8],
) -> std::io::Result<Vec<u8>> {
    let encoder = match slot {
        Some(encoder) => {
            let _ = encoder.reset(Vec::with_capacity(payload.len().min(64 * 1024)))?;
            encoder
        }
        None => slot.insert(DeflateEncoder::new(
            Vec::with_capacity(payload.len().min(64 * 1024)),
            Compression::fast(),
        )),
    };
    encoder.write_all(payload)?;
    encoder.flush()?;
    let output = encoder.get_mut();
    if !output.ends_with(&[0, 0, 0xff, 0xff]) {
        return Err(std::io::Error::new(
            ErrorKind::InvalidData,
            "deflate sync flush marker missing",
        ));
    }
    output.truncate(output.len() - 4);
    Ok(std::mem::take(output))
}

#[cfg_attr(not(test), allow(dead_code))]
fn deflate_message(payload: &[u8]) -> std::io::Result<Vec<u8>> {
    let mut encoder = DeflateEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(payload)?;
    encoder.flush()?;
    let output = encoder.get_mut();
    if !output.ends_with(&[0, 0, 0xff, 0xff]) {
        return Err(std::io::Error::new(
            ErrorKind::InvalidData,
            "deflate sync flush marker missing",
        ));
    }
    output.truncate(output.len() - 4);
    Ok(std::mem::take(output))
}

/// Encode one unmasked server frame (FIN set; optional RSV1 when deflated).
fn encode_ws_frame(opcode: u8, payload: &[u8], compressed: bool) -> Vec<u8> {
    let mut frame = Vec::with_capacity(payload.len() + 10);
    frame.push(0x80 | if compressed { RSV1_BIT } else { 0 } | opcode);
    if payload.len() < 126 {
        #[allow(clippy::cast_possible_truncation)]
        frame.push(payload.len() as u8);
    } else if payload.len() <= u16::MAX as usize {
        frame.push(126);
        #[allow(clippy::cast_possible_truncation)]
        frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    } else {
        frame.push(127);
        #[allow(clippy::cast_possible_truncation)]
        frame.extend_from_slice(&(payload.len() as u64).to_be_bytes());
    }
    frame.extend_from_slice(payload);
    frame
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn failed_delivery_worker_closes_socket_and_unsubscribes() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let mut client = TcpStream::connect(listener.local_addr().expect("addr")).expect("connect");
        client
            .set_read_timeout(Some(Duration::from_secs(2)))
            .expect("timeout");
        let (server, _) = listener.accept().expect("accept");
        let closed = Arc::new(AtomicBool::new(false));
        let outbound = Mutex::new(WsOutbound {
            vision: Default::default(),
            stream: server.into(),
            outbound: Vec::new(),
            outbound_pos: 0,
            flushed_bytes: 0,
            max_outbound_bytes: MAX_RETAINED_OUTBOUND_CAPACITY * 4,
            permessage_deflate: false,
            closed: false,
            closed_flag: Arc::clone(&closed),
            revoked: Arc::new(AtomicBool::new(false)),
            wake: None,
            deflate_encoder: None,
            desktop_internal: false,
            notice_gate: NoticeGate::new(true, None),
            catalog_changes_bounded: false,
            events_sent_seq: 0,
            desktop_sent_seq: 0,
            pending_shared: BTreeMap::new(),
            pending_desktop: BTreeMap::new(),
            thread_interests: None,
            git_interests: None,
            terminal_watches: HashMap::new(),
            pending_v2_baselines: HashMap::new(),
            watched_threads: Arc::new(Mutex::new(HashSet::new())),
        });
        let bus = EventBus::new();
        let sub = bus.subscribe_v3_sink_and_plan(false, None, None, None, Arc::new(|_, _| {}));
        assert_eq!(bus.subscriber_count(), 1);
        let failure = Err::<(), _>(std::io::Error::other("worker unavailable"));
        assert!(require_delivery_worker(failure, &outbound, &bus, &sub.connection_id).is_none());
        assert!(closed.load(Ordering::Acquire));
        assert_eq!(bus.subscriber_count(), 0);
        assert_eq!(client.read(&mut [0u8; 1]).expect("closed socket"), 0);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn listener_wakes_for_connections_and_shutdown_without_a_loopback_dial() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        listener.set_nonblocking(true).expect("nonblocking");
        let wake = WsWake::new().expect("wake");
        let _peer = TcpStream::connect(listener.local_addr().expect("addr")).expect("connect");
        assert!(wake.wait_listener(&listener));
        let _accepted = listener.accept().expect("accept");
        wake.sender().notify();
        assert!(!wake.wait_listener(&listener));
        assert_eq!(
            listener.accept().expect_err("no shutdown dial").kind(),
            std::io::ErrorKind::WouldBlock
        );
    }

    fn loopback_outbound() -> (TcpStream, WsOutbound) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let client = TcpStream::connect(listener.local_addr().expect("addr")).expect("connect");
        let (server, _) = listener.accept().expect("accept");
        let out = WsOutbound {
            vision: Default::default(),
            stream: server.into(),
            outbound: Vec::new(),
            outbound_pos: 0,
            flushed_bytes: 0,
            max_outbound_bytes: MAX_RETAINED_OUTBOUND_CAPACITY * 4,
            permessage_deflate: false,
            closed: false,
            closed_flag: Arc::new(AtomicBool::new(false)),
            revoked: Arc::new(AtomicBool::new(false)),
            wake: None,
            deflate_encoder: None,
            desktop_internal: false,
            notice_gate: NoticeGate::new(true, None),
            catalog_changes_bounded: false,
            events_sent_seq: 0,
            desktop_sent_seq: 0,
            pending_shared: BTreeMap::new(),
            pending_desktop: BTreeMap::new(),
            thread_interests: None,
            git_interests: None,
            terminal_watches: HashMap::new(),
            pending_v2_baselines: HashMap::new(),
            watched_threads: Arc::new(Mutex::new(HashSet::new())),
        };
        (client, out)
    }

    #[test]
    fn terminal_watch_capacity_allows_replacement_and_release() {
        let (mut client, out) = loopback_outbound();
        client
            .set_read_timeout(Some(Duration::from_secs(3)))
            .expect("timeout");
        let outbound = Arc::new(Mutex::new(out));
        let options = WsConnectionOptions {
            scopes: HashSet::from(["terminal:read".to_owned()]),
            ..Default::default()
        };
        let limit = crate::ws_scoping::MAX_TERMINAL_WATCHES_PER_CLIENT;
        for index in 0..limit {
            assert!(handle_terminal_watch_msg(
                &outbound,
                &format!("t{index}"),
                None,
                &options
            ));
        }
        assert!(handle_terminal_watch_msg(
            &outbound, "overflow", None, &options
        ));
        assert_eq!(lock_outbound(&outbound).terminal_watches.len(), limit);
        let sync = crate::ws_scoping::TerminalCursorSyncRequest {
            version: 2,
            watch_id: "watch".to_owned(),
            max_chunk_bytes: None,
            max_window_bytes: None,
            resume: None,
        };
        assert!(handle_terminal_watch_msg(
            &outbound,
            "overflow",
            Some(sync.clone()),
            &options
        ));
        let expected = json!({
            "type": "terminal-watch-result", "id": "overflow",
            "cursorSync": {
                "version": 1, "watchId": "watch",
                "result": {
                    "status": "error", "code": "unavailable",
                    "retryable": true, "reason": "client-watch-capacity"
                }
            }
        });
        let frame = encode_ws_frame(OP_TEXT, expected.to_string().as_bytes(), false);
        let mut received = vec![0; frame.len()];
        client.read_exact(&mut received).expect("capacity response");
        assert_eq!(received, frame);
        // An existing ID is admitted even at capacity. Without a supervisor,
        // the reliable replacement fails as unavailable and releases the ID.
        assert!(handle_terminal_watch_msg(
            &outbound,
            "t0",
            Some(sync),
            &options
        ));
        assert!(!lock_outbound(&outbound).terminal_watches.contains_key("t0"));
        let bus = EventBus::new();
        assert!(handle_text(
            &outbound,
            br#"{"type":"terminal-unwatch","id":"t1"}"#,
            &bus,
            "connection",
            &options
        ));
        assert!(handle_terminal_watch_msg(
            &outbound, "overflow", None, &options
        ));
        let out = lock_outbound(&outbound);
        assert!(out.terminal_watches.contains_key("overflow"));
        assert!(!out.terminal_watches.contains_key("t1"));
        assert!(
            out.watched_threads
                .lock()
                .expect("watched")
                .contains("overflow")
        );
    }

    #[test]
    fn terminal_baseline_releases_sent_chunk_text_before_ack() {
        let (_client, mut out) = loopback_outbound();
        out.pending_v2_baselines.insert(
            "terminal".to_owned(),
            PendingV2Baseline {
                terminal_id: "terminal".to_owned(),
                watch_id: "watch".to_owned(),
                generation: None,
                process_state: "running".to_owned(),
                terminal_size: Value::Null,
                resume_served: false,
                chunks: split_utf8_chunks_with_utf16_offsets(0, "abcdefghijkl", 4),
                max_window_bytes: 4,
                next_chunk_index: 0,
                acked_cursor: 0,
                buffered_live: Vec::new(),
                buffered_live_bytes: 0,
            },
        );
        assert!(out.flush_v2_baseline("terminal"));
        let pending = &out.pending_v2_baselines["terminal"];
        assert_eq!(pending.next_chunk_index, 1);
        assert_eq!(pending.chunks[0].data.capacity(), 0);
        assert_eq!(pending.chunks[0].utf8_bytes, 4);
        assert_eq!(pending.chunks[1].data, "efgh");
        assert!(out.handle_v2_baseline_ack("terminal", "watch", 4));
        let pending = &out.pending_v2_baselines["terminal"];
        assert_eq!(pending.next_chunk_index, 2);
        assert_eq!(pending.chunks[1].data.capacity(), 0);
        assert_eq!(pending.chunks[2].data, "ijkl");
    }

    #[test]
    fn stalled_terminal_baseline_bounds_live_event_count_and_bytes() {
        for (data, accepted) in [("", 4096), ("é", 2)] {
            let (_client, mut out) = loopback_outbound();
            out.max_outbound_bytes = 4;
            out.pending_v2_baselines.insert(
                "terminal".to_owned(),
                PendingV2Baseline {
                    terminal_id: "terminal".to_owned(),
                    watch_id: "watch".to_owned(),
                    generation: None,
                    process_state: "running".to_owned(),
                    terminal_size: Value::Null,
                    resume_served: false,
                    chunks: Vec::new(),
                    max_window_bytes: 4096,
                    next_chunk_index: 0,
                    acked_cursor: 0,
                    buffered_live: Vec::new(),
                    buffered_live_bytes: 0,
                },
            );
            let event = json!({"threadId": "terminal", "data": data});
            for _ in 0..accepted {
                assert!(out.send_terminal_output_event(&event));
            }
            assert!(!out.send_terminal_output_event(&event));
            assert!(out.closed);
        }
    }

    #[test]
    fn git_patches_preserve_sequence_without_sending_unrequested_files() {
        let (_client, mut out) = loopback_outbound();
        out.desktop_internal = false;
        let event = json!({"type":"remote-git-state","patch":{"revision":7,"treeChanged":{"projectId":"p"},"targets":{"k":{"ref":{"projectId":"p"},"status":{"unstaged":["private"]}}}}});
        let (filtered, _) = out
            .filter_outbound_event(&event)
            .expect("unsubscribed sequence frame");
        assert_eq!(filtered["patch"], json!({"revision":7,"targets":{}}));
        out.git_interests = Some(
            serde_json::from_value(json!([{"kind":"target","projectId":"p"}]))
                .expect("valid checkout interest"),
        );
        assert_eq!(
            out.filter_outbound_event(&event)
                .expect("subscribed frame")
                .0,
            event
        );
    }

    #[test]
    fn settings_events_are_redacted_for_websocket_delivery() {
        let (_client, mut out) = loopback_outbound();
        for event_type in ["settings-changed", "settings-updated"] {
            let event = json!({
                "type": event_type,
                "settings": {"agentSettings": {"grok": {"sdkApiKey": "secret"}}, "themeMode": "dark"}
            });
            let (projected, _) = out.filter_outbound_event(&event).expect("event");
            assert_eq!(
                projected["settings"]["agentSettings"]["grok"]["sdkApiKey"],
                crate::app_controls::REDACTED_VALUE
            );
            assert_eq!(projected["settings"]["themeMode"], "dark");
        }
        let event = json!({"type":"settings-subject-changed", "subject":{"field":"sdkApiKey"}, "value":"secret"});
        let (projected, _) = out.filter_outbound_event(&event).expect("event");
        assert!(projected.get("value").is_none());
        assert_eq!(projected["subject"], event["subject"]);
    }

    #[test]
    fn notice_gate_rechecks_a_cached_clean_thread_after_acknowledgement() {
        let dir = tempfile::tempdir().expect("fixture");
        let path = dir.path().join("host.sqlite");
        let db = Arc::new(crate::db::EmbeddedDb::open(&path).expect("fixture"));
        let epoch = db.arm_runtime_persistence_epoch().expect("arm");
        let mut gate = NoticeGate::new(false, Some(Arc::clone(&db)));
        rusqlite::Connection::open(path).expect("fixture").execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
            INSERT INTO thread_runtime_gaps(thread_id,episode_id,refused_events,refused_bytes,reason,epoch,created_at)
              VALUES('t','aaaabbbb-1111-4444-8888-111111111111',2,10,'age',1,70);
        ").expect("seed gap");
        assert!(!gate.gated("t"));
        let ack = db
            .execute_op(
                "acknowledge_runtime_gap",
                &json!({
                    "threadId":"t","episodeId":"aaaabbbb-1111-4444-8888-111111111111",
                    "currentEpoch":epoch,"reason":"age","refusedEvents":2,"refusedBytes":10,
                    "extraEvents":0,"extraBytes":0,"now":77
                }),
            )
            .expect("acknowledge");
        assert!(!ack.is_null());
        assert!(gate.gated("t"));
        assert!(!gate.gated("other"));
        db.delete_thread("t", &crate::events::EventBus::new())
            .expect("delete");
        assert!(!gate.gated("t"));
        db.clean_shutdown();
    }

    #[test]
    fn notice_gate_preserves_envelopes_for_legacy_clients() {
        let single =
            json!({"type":"thread-runtime-event","threadId":"t","event":{"type":"content.delta"}});
        let multi = json!({"type":"thread-runtime-events-multi","batches":[
            {"threadId":"t","events":[{"type":"content.delta"}]}
        ]});
        let mut legacy = NoticeGate::new(false, None);
        assert_eq!(
            legacy.filter(single.clone()),
            json!({"type":"thread-runtime-events","threadId":"t","events":[]})
        );
        assert_eq!(
            legacy.filter(multi.clone())["batches"][0]["events"],
            json!([])
        );
        assert_eq!(
            legacy.filter(json!({"type":"unrelated"})),
            json!({"type":"unrelated"})
        );
        let mut capable = NoticeGate::new(true, None);
        assert_eq!(capable.filter(single.clone()), single);
        assert_eq!(capable.filter(multi.clone()), multi);
    }

    #[cfg(windows)]
    #[test]
    fn windows_wake_waits_for_socket_or_notification() {
        use std::net::TcpListener;
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("Windows readiness test");
        let mut client = TcpStream::connect(listener.local_addr().expect("Windows readiness test"))
            .expect("Windows readiness test");
        let (server, _) = listener.accept().expect("Windows readiness test");
        let wake = WsWake::new().expect("Windows readiness test");
        let sender = wake.sender();
        let (tx, rx) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            wake.wait_ready(&server, false, -1);
            wake.drain();
            tx.send(()).expect("Windows readiness test");
            wake.wait_ready(&server, false, -1);
            tx.send(()).expect("Windows readiness test");
        });
        sender.notify();
        rx.recv_timeout(Duration::from_secs(5))
            .expect("Windows readiness test");
        client.write_all(b"x").expect("Windows readiness test");
        rx.recv_timeout(Duration::from_secs(5))
            .expect("Windows readiness test");
        worker.join().expect("Windows readiness test");
    }

    #[cfg(windows)]
    #[test]
    fn windows_wake_waits_until_the_idle_deadline() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let _client = TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
        let (server, _) = listener.accept().expect("accept");
        let wake = WsWake::new().expect("wake");
        for _ in 0..8 {
            let start = Instant::now();
            assert!(!wake.wait_ready(&server, false, 16));
            assert!(start.elapsed() >= Duration::from_millis(16));
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_wake_reports_peer_disconnect() {
        use std::io::Read;
        use std::net::TcpListener;
        for shutdown in 0..4 {
            for _ in 0..20 {
                let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
                let client =
                    TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
                let (mut server, _) = listener.accept().expect("accept");
                server.set_nonblocking(true).expect("nonblocking");
                let wake = WsWake::new().expect("wake");
                let (started_tx, started_rx) = std::sync::mpsc::channel();
                let worker = std::thread::spawn(move || {
                    started_tx.send(()).expect("started");
                    assert!(
                        wake.wait_ready(&server, false, 3000),
                        "peer disconnect did not wake poll"
                    );
                    let mut byte = [0];
                    let disconnected = match server.read(&mut byte) {
                        Ok(0) => true,
                        Err(error) => matches!(
                            error.kind(),
                            ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted
                        ),
                        _ => false,
                    };
                    assert!(disconnected, "read did not report disconnect");
                });
                started_rx
                    .recv_timeout(Duration::from_secs(5))
                    .expect("worker started");
                let clone = client.try_clone().expect("clone");
                match shutdown {
                    0 => {
                        drop(clone);
                        drop(client);
                    }
                    1 => {
                        client.shutdown(Shutdown::Both).expect("shutdown");
                        drop(clone);
                        drop(client);
                    }
                    2 => {
                        clone.shutdown(Shutdown::Both).expect("shutdown clone");
                        drop(client);
                        drop(clone);
                    }
                    _ => {
                        clone.shutdown(Shutdown::Both).expect("shutdown clone");
                        worker.join().expect("worker");
                        continue;
                    }
                }
                worker.join().expect("worker");
            }
        }
    }

    #[test]
    fn delivery_budget_rejects_overflow_and_releases_on_drop() {
        let queued = Arc::new(AtomicUsize::new(0));
        let message = BusMessage::Shared(1, Arc::new(json!({"type": "test"})));
        let bytes = delivery_message_bytes(&message, &OnceCell::new());
        assert!(reserve_delivery_bytes(&queued, bytes, bytes));
        assert!(!reserve_delivery_bytes(&queued, 1, bytes));
        assert!(reserve_delivery_bytes(
            &WS_DELIVERY_BYTES,
            bytes,
            usize::MAX
        ));
        let delivery = DeliveryMessage {
            message: Some(message),
            bytes,
            queued: Arc::clone(&queued),
        };
        drop(delivery);
        assert_eq!(queued.load(Ordering::Acquire), 0);
    }

    struct TestPair {
        client: TcpStream,
        // A protocol error can leave unread bytes on the server. On Windows,
        // closing the last handle then resets the connection before the client
        // can read the Close frame. Keep it alive through the frame assertion.
        _server_guard: TcpStream,
        handle: Option<std::thread::JoinHandle<()>>,
        active: Arc<AtomicU64>,
        shutdown: Arc<AtomicBool>,
        bus: Arc<EventBus>,
        revocations: WsRevocationRegistry,
        read_buf: Vec<u8>,
        read_pos: usize,
    }

    const TEST_SESSION_ID: &str = "test-session";

    fn masked_frame(fin: bool, opcode: u8, payload: &[u8], mask: bool) -> Vec<u8> {
        masked_frame_bytes((if fin { 0x80 } else { 0x00 }) | opcode, payload, mask)
    }

    /// One masked frame with an explicitly chosen first byte (RSV/opcode).
    fn masked_frame_bytes(first_byte: u8, payload: &[u8], mask: bool) -> Vec<u8> {
        let mask_key = [0x01u8, 0x02, 0x03, 0x04];
        let mut frame = vec![first_byte];
        let mask_bit: u8 = if mask { 0x80 } else { 0x00 };
        #[allow(clippy::cast_possible_truncation)]
        if payload.len() < 126 {
            frame.push(mask_bit | payload.len() as u8);
        } else if payload.len() <= u16::MAX as usize {
            #[allow(clippy::cast_possible_truncation)]
            let len16 = payload.len() as u16;
            frame.push(mask_bit | 126);
            frame.extend_from_slice(&len16.to_be_bytes());
        } else {
            frame.push(mask_bit | 127);
            #[allow(clippy::cast_possible_truncation)]
            frame.extend_from_slice(&(payload.len() as u64).to_be_bytes());
        }
        if mask {
            frame.extend_from_slice(&mask_key);
        }
        for (index, byte) in payload.iter().enumerate() {
            frame.push(if mask {
                byte ^ mask_key[index % 4]
            } else {
                *byte
            });
        }
        frame
    }

    fn spawn_pair() -> TestPair {
        spawn_pair_with(Arc::new(EventBus::new()), None, None)
    }

    fn spawn_pair_with(
        bus: Arc<EventBus>,
        after_seq: Option<u64>,
        declared_epoch: Option<String>,
    ) -> TestPair {
        spawn_pair_options(
            bus,
            after_seq,
            declared_epoch,
            WsConnectionOptions {
                scopes: crate::auth::OPERATOR_SCOPES
                    .iter()
                    .map(|s| s.to_string())
                    .collect(),
                ..Default::default()
            },
        )
    }

    mod paired;

    fn spawn_pair_options(
        bus: Arc<EventBus>,
        after_seq: Option<u64>,
        declared_epoch: Option<String>,
        options: WsConnectionOptions,
    ) -> TestPair {
        let subscribers = bus.subscriber_count();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let client = TcpStream::connect(addr).expect("connect pair");
        let (server, _) = listener.accept().expect("accept pair");
        let _ = client.set_nonblocking(false);
        let _ = client.set_read_timeout(Some(std::time::Duration::from_secs(10)));
        let shutdown = Arc::new(AtomicBool::new(false));
        let shutdown_thread = Arc::clone(&shutdown);
        let active = Arc::new(AtomicU64::new(0));
        let active_thread = Arc::clone(&active);
        let _ = server.set_nodelay(true);
        let server_guard = server.try_clone().expect("retain test server socket");
        let bus_thread = Arc::clone(&bus);
        let revocations: WsRevocationRegistry = Arc::new(Mutex::new(HashMap::new()));
        let revocations_thread = Arc::clone(&revocations);
        let handle = std::thread::spawn(move || {
            let reservation =
                WsReservation::try_acquire(&active_thread, crate::http::MAX_WS_HANDLERS)
                    .expect("reserve ws slot");
            let revocation =
                WsRevocation::register(&revocations_thread, TEST_SESSION_ID.to_owned());
            serve_connection_v3(
                server,
                Vec::new(),
                "dGhlIHNhbXBsZSBub25jZQ==",
                reservation,
                &shutdown_thread,
                &bus_thread,
                ReplayCursor {
                    after_seq,
                    declared_epoch,
                    last_desktop_seq: None,
                },
                revocation,
                options,
            );
        });
        let mut pair = TestPair {
            client,
            _server_guard: server_guard,
            handle: Some(handle),
            active,
            shutdown,
            bus,
            revocations,
            read_buf: Vec::new(),
            read_pos: 0,
        };
        // Drain the 101 handshake head, then the ready frame.
        {
            let mut head: Vec<u8> = Vec::new();
            let mut byte = [0u8; 1];
            loop {
                pair.client.read_exact(&mut byte).expect("handshake read");
                head.push(byte[0]);
                if head.ends_with(b"\r\n\r\n") {
                    break;
                }
            }
            assert!(
                head.starts_with(b"HTTP/1.1 101"),
                "unexpected handshake: {}",
                String::from_utf8_lossy(&head)
            );
        }
        // Desktop clients can publish immediately in the socket open callback.
        assert_eq!(
            pair.bus.subscriber_count(),
            subscribers + 1,
            "101 before subscription"
        );
        let _ = pair.read_server_frame();
        pair
    }

    impl TestPair {
        fn send(&mut self, bytes: &[u8]) {
            self.client.write_all(bytes).expect("client write");
            let _ = self.client.flush();
        }

        fn read_exact(&mut self, out: &mut [u8]) {
            let mut filled = 0usize;
            while filled < out.len() {
                if self.read_pos < self.read_buf.len() {
                    let take = (self.read_buf.len() - self.read_pos).min(out.len() - filled);
                    out[filled..filled + take]
                        .copy_from_slice(&self.read_buf[self.read_pos..self.read_pos + take]);
                    self.read_pos += take;
                    filled += take;
                } else {
                    self.read_buf.clear();
                    self.read_pos = 0;
                    let mut buf = [0u8; 8192];
                    let count = self.client.read(&mut buf).expect("client read");
                    assert!(count > 0, "server closed unexpectedly");
                    self.read_buf.extend_from_slice(&buf[..count]);
                }
            }
        }

        fn read_server_frame(&mut self) -> (u8, Vec<u8>) {
            let mut head = [0u8; 2];
            self.read_exact(&mut head);
            let opcode = head[0] & 0x0f;
            let mut len = u64::from(head[1] & 0x7f);
            if len == 126 {
                let mut ext = [0u8; 2];
                self.read_exact(&mut ext);
                len = u64::from(u16::from_be_bytes(ext));
            } else if len == 127 {
                let mut ext = [0u8; 8];
                self.read_exact(&mut ext);
                len = u64::from_be_bytes(ext);
            }
            let mut payload = vec![0u8; len as usize];
            if len > 0 {
                self.read_exact(&mut payload);
            }
            (opcode, payload)
        }

        fn expect_close(&mut self, code: u16) {
            let (opcode, payload) = self.read_server_frame();
            assert_eq!(opcode, OP_CLOSE);
            assert_eq!(payload.len(), 2);
            assert_eq!(u16::from_be_bytes([payload[0], payload[1]]), code);
        }

        fn join(&mut self) {
            if let Some(handle) = self.handle.take() {
                handle.join().expect("server thread panicked");
            }
            assert_eq!(self.active.load(Ordering::SeqCst), 0);
        }
    }

    #[test]
    fn accept_matches_rfc6455_example() {
        // RFC 6455 §1.3 worked example.
        assert_eq!(
            compute_accept("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
    }

    #[test]
    fn fragmented_message_under_cap_is_reassembled() {
        let mut pair = spawn_pair();
        pair.send(&masked_frame(false, OP_TEXT, br#"{"type":"pi"#, true));
        pair.send(&masked_frame(true, OP_CONTINUATION, br#"ng"}"#, true));
        let (opcode, payload) = pair.read_server_frame();
        assert_eq!(opcode, OP_TEXT);
        let pong: serde_json::Value = serde_json::from_slice(&payload).expect("pong JSON");
        assert_eq!(pong["type"], json!("pong"));
        assert!(pong["receivedAt"].is_u64(), "{pong}");
        pair.send(&masked_frame(true, OP_CLOSE, b"", true));
        let _ = pair.read_server_frame();
        pair.join();
    }

    #[test]
    fn text_ping_pong_carries_received_at_and_echoes_correlation_fields() {
        let mut pair = spawn_pair();
        pair.send(&masked_frame(
            true,
            OP_TEXT,
            br#"{"type":"ping","id":"app-1","sentAt":7}"#,
            true,
        ));
        let (opcode, payload) = pair.read_server_frame();
        assert_eq!(opcode, OP_TEXT);
        let pong: serde_json::Value = serde_json::from_slice(&payload).expect("pong JSON");
        assert_eq!(pong["type"], json!("pong"));
        assert_eq!(pong["id"], json!("app-1"));
        assert_eq!(pong["sentAt"], json!(7));
        assert!(
            pong["receivedAt"].as_u64().is_some_and(|ms| ms > 0),
            "{pong}"
        );
        // A bare ping gets only the contract fields.
        pair.send(&masked_frame(true, OP_TEXT, br#"{"type":"ping"}"#, true));
        let (opcode, payload) = pair.read_server_frame();
        assert_eq!(opcode, OP_TEXT);
        let pong: serde_json::Value = serde_json::from_slice(&payload).expect("pong JSON");
        assert_eq!(pong["type"], json!("pong"));
        assert!(pong["receivedAt"].is_u64(), "{pong}");
        assert!(pong.get("id").is_none(), "{pong}");
        assert!(pong.get("sentAt").is_none(), "{pong}");
        pair.send(&masked_frame(true, OP_CLOSE, b"", true));
        let _ = pair.read_server_frame();
        pair.join();
    }

    #[test]
    fn fragmented_message_over_cap_closes_1009() {
        let mut pair = spawn_pair();
        let chunk = vec![b'a'; MAX_MESSAGE_BYTES / 2 + 1];
        pair.send(&masked_frame(false, OP_BINARY, &chunk, true));
        pair.send(&masked_frame(true, OP_CONTINUATION, &chunk, true));
        pair.expect_close(CLOSE_MESSAGE_TOO_BIG);
        pair.join();
    }

    #[test]
    fn unmasked_client_frame_closes_1002() {
        let mut pair = spawn_pair();
        pair.send(&masked_frame(true, OP_TEXT, br#"{"type":"ping"}"#, false));
        pair.expect_close(CLOSE_PROTOCOL_ERROR);
        pair.join();
    }

    #[test]
    fn fragmented_control_frame_closes_1002() {
        let mut pair = spawn_pair();
        pair.send(&masked_frame(false, OP_PING, b"hi", true));
        pair.expect_close(CLOSE_PROTOCOL_ERROR);
        pair.join();
    }

    #[test]
    fn oversized_control_frame_closes_1002() {
        let mut pair = spawn_pair();
        pair.send(&masked_frame(true, OP_PING, &[b'x'; 126], true));
        pair.expect_close(CLOSE_PROTOCOL_ERROR);
        pair.join();
    }

    #[test]
    fn new_data_frame_during_fragment_closes_1002() {
        let mut pair = spawn_pair();
        pair.send(&masked_frame(false, OP_TEXT, br#"{"type":"pi"#, true));
        pair.send(&masked_frame(true, OP_TEXT, br#"ng"}"#, true));
        pair.expect_close(CLOSE_PROTOCOL_ERROR);
        pair.join();
    }

    #[test]
    fn continuation_without_fragment_closes_1002() {
        let mut pair = spawn_pair();
        pair.send(&masked_frame(true, OP_CONTINUATION, b"orphan", true));
        pair.expect_close(CLOSE_PROTOCOL_ERROR);
        pair.join();
    }

    #[test]
    fn invalid_utf8_text_closes_1007() {
        let mut pair = spawn_pair();
        pair.send(&masked_frame(true, OP_TEXT, &[0xff, 0xfe], true));
        pair.expect_close(CLOSE_INVALID_PAYLOAD);
        pair.join();
    }

    #[test]
    fn rsv_bits_close_1002() {
        for rsv in [0x40u8, 0x20, 0x10] {
            let mut pair = spawn_pair();
            pair.send(&masked_frame_bytes(
                0x80 | rsv | OP_TEXT,
                br#"{"type":"ping"}"#,
                true,
            ));
            pair.expect_close(CLOSE_PROTOCOL_ERROR);
            pair.join();
        }
    }

    #[test]
    fn unknown_opcodes_close_1002() {
        for opcode in [0x03u8, 0x07, 0x0B, 0x0F] {
            let mut pair = spawn_pair();
            pair.send(&masked_frame_bytes(0x80 | opcode, b"", true));
            pair.expect_close(CLOSE_PROTOCOL_ERROR);
            pair.join();
        }
    }

    #[test]
    fn drain_wait_wakes_when_last_reservation_drops() {
        let active = Arc::new(AtomicU64::new(0));
        let reservation = WsReservation::try_acquire(&active, 1).expect("reserve slot");
        let waiting = active.clone();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            wait_for_ws_drain(&waiting, Duration::from_secs(5));
            done_tx.send(()).expect("signal drain");
        });
        assert_eq!(
            done_rx.recv_timeout(Duration::from_millis(50)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        );
        drop(reservation);
        done_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("drain wakes before its deadline");
        worker.join().expect("drain worker");
        assert_eq!(active.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn reservation_guard_is_exclusive_and_released_on_drop() {
        let active = Arc::new(AtomicU64::new(0));
        let reservation = WsReservation::try_acquire(&active, 1).expect("first reservation");
        assert_eq!(active.load(Ordering::SeqCst), 1);
        assert!(
            WsReservation::try_acquire(&active, 1).is_none(),
            "capacity must be exclusive"
        );
        drop(reservation);
        assert_eq!(active.load(Ordering::SeqCst), 0);
    }

    #[cfg(unix)]
    #[test]
    fn handshake_write_failure_releases_the_reservation() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let client = TcpStream::connect(addr).expect("connect pair");
        let (server, _) = listener.accept().expect("accept pair");
        // A shut-down write side makes the 101 handshake write fail.
        server
            .shutdown(std::net::Shutdown::Write)
            .expect("shutdown write");
        let active = Arc::new(AtomicU64::new(0));
        let reservation = WsReservation::try_acquire(&active, crate::http::MAX_WS_HANDLERS)
            .expect("reserve slot");
        assert_eq!(active.load(Ordering::SeqCst), 1);
        let shutdown = AtomicBool::new(false);
        let revocations: WsRevocationRegistry = Arc::new(Mutex::new(HashMap::new()));
        let bus = Arc::new(EventBus::new());
        serve_connection(
            server,
            Vec::new(),
            "dGhlIHNhbXBsZSBub25jZQ==",
            reservation,
            &shutdown,
            &bus,
            ReplayCursor::default(),
            WsRevocation::register(&revocations, TEST_SESSION_ID.to_owned()),
        );
        assert_eq!(active.load(Ordering::SeqCst), 0);
        assert_eq!(bus.subscriber_count(), 0);
        drop(client);
    }

    #[test]
    fn delivery_stops_while_publisher_retains_sink() {
        let mut pair = spawn_pair();
        let retained_sink = pair.bus.retain_v3_sink_for_test().expect("live sink");
        pair.bus.publish(json!({"type": "remote-threads-changed"}));
        let (opcode, payload) = pair.read_server_frame();
        assert_eq!(opcode, OP_TEXT);
        assert!(String::from_utf8_lossy(&payload).contains("remote-threads-changed"));
        pair.client.shutdown(Shutdown::Both).expect("close client");
        let handle = pair.handle.take().expect("server thread");
        let (finished_tx, finished_rx) = std::sync::mpsc::channel();
        let joiner = std::thread::spawn(move || {
            let _ = finished_tx.send(handle.join());
        });
        let result = finished_rx.recv_timeout(Duration::from_secs(5));
        drop(retained_sink);
        result
            .expect("handler stopped with sink retained")
            .expect("server thread");
        joiner.join().expect("joiner");
        assert_eq!(pair.active.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn shutdown_sends_close_1001_and_exits() {
        let mut pair = spawn_pair();
        pair.shutdown.store(true, Ordering::SeqCst);
        pair.expect_close(CLOSE_GOING_AWAY);
        pair.join();
    }

    fn heartbeat_options(live: Option<Arc<AtomicBool>>) -> WsConnectionOptions {
        WsConnectionOptions {
            scopes: ["session:read".to_owned()].into(),
            heartbeat_interval: Some(Duration::from_millis(200)),
            session_live: live.map(|live| {
                Arc::new(move || live.load(Ordering::SeqCst)) as Arc<dyn Fn() -> bool + Send + Sync>
            }),
            ..Default::default()
        }
    }

    #[test]
    fn a_silent_peer_is_dropped_and_an_answering_peer_is_kept() {
        let mut pair = spawn_pair_options(
            Arc::new(EventBus::new()),
            None,
            None,
            heartbeat_options(None),
        );
        for _ in 0..3 {
            assert_eq!(pair.read_server_frame().0, OP_PING);
            pair.send(&masked_frame(true, OP_PONG, b"", true));
        }
        // No more answers: one last ping, then the connection ends.
        assert_eq!(pair.read_server_frame().0, OP_PING);
        pair.join();
        assert_eq!(pair.active.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_heartbeat_waits_for_a_client_that_is_still_draining_a_backlog() {
        let mut heartbeat = Heartbeat::new(Duration::from_secs(30));
        assert!(heartbeat.peer_is_alive(0));
        heartbeat.pinged(100, 50);
        assert!(heartbeat.peer_is_alive(120), "draining towards the ping");
        assert!(!heartbeat.peer_is_alive(100), "stalled before the ping");
        // The ping left at once, so later events do not prove anything.
        heartbeat.pinged(150, 0);
        assert!(!heartbeat.peer_is_alive(9_000));
        heartbeat.heard = true;
        assert!(heartbeat.peer_is_alive(150));
    }

    #[test]
    fn an_expired_session_is_closed_without_waiting_for_a_message() {
        let live = Arc::new(AtomicBool::new(true));
        let mut pair = spawn_pair_options(
            Arc::new(EventBus::new()),
            None,
            None,
            heartbeat_options(Some(Arc::clone(&live))),
        );
        live.store(false, Ordering::SeqCst);
        pair.expect_close(CLOSE_POLICY_VIOLATION);
        pair.join();
    }

    #[test]
    fn an_expired_session_cannot_act_between_heartbeats() {
        let live = Arc::new(AtomicBool::new(true));
        let mut options = heartbeat_options(Some(Arc::clone(&live)));
        options.heartbeat_interval = None;
        let mut pair = spawn_pair_options(Arc::new(EventBus::new()), None, None, options);
        live.store(false, Ordering::SeqCst);
        pair.send(&masked_frame(
            true,
            OP_TEXT,
            br#"{"type":"ping","id":"late"}"#,
            true,
        ));
        pair.expect_close(CLOSE_POLICY_VIOLATION);
        pair.join();
    }

    #[test]
    fn session_revocation_closes_1008_without_delivering_queued_events() {
        let mut pair = spawn_pair();
        assert_eq!(revoke_ws_session(&pair.revocations, TEST_SESSION_ID), 1);
        // A broadcast published after the revocation is queued on the bus
        // channel but must never reach this socket.
        pair.bus
            .publish(json!({ "type": "auth-session-revoked", "sessionId": "s1" }));
        pair.expect_close(CLOSE_POLICY_VIOLATION);
        pair.join();
        // The latch deregistered with the connection.
        assert_eq!(revoke_ws_session(&pair.revocations, TEST_SESSION_ID), 0);
    }

    #[test]
    fn live_bus_events_are_broadcast_to_connected_clients() {
        let mut pair = spawn_pair();
        pair.bus
            .publish(json!({ "type": "remote-threads-changed", "version": 3 }));
        let (opcode, payload) = pair.read_server_frame();
        assert_eq!(opcode, OP_TEXT);
        let frame: serde_json::Value = serde_json::from_slice(&payload).expect("event frame");
        assert_eq!(frame["type"], json!("event"));
        assert_eq!(frame["seq"], json!(1));
        assert_eq!(frame["event"]["type"], json!("remote-threads-changed"));
        assert_eq!(frame["event"]["version"], json!(3));
        pair.send(&masked_frame(true, OP_CLOSE, b"", true));
        let _ = pair.read_server_frame();
        pair.join();
    }

    #[test]
    fn reconnect_replays_missed_events_after_ready() {
        let bus = Arc::new(EventBus::new());
        bus.publish(json!({ "type":"thread-state","n": 1 }));
        bus.publish(json!({ "type":"thread-state","n": 2 }));
        bus.publish(json!({ "type":"thread-state","n": 3 }));
        let epoch = bus.remote_epoch();
        let mut pair = spawn_pair_with(bus, Some(1), Some(epoch.clone()));
        // spawn_pair drained the ready frame; replay frames follow in order.
        for expected_seq in [2u64, 3] {
            let (opcode, payload) = pair.read_server_frame();
            assert_eq!(opcode, OP_TEXT);
            let frame: serde_json::Value = serde_json::from_slice(&payload).expect("replay frame");
            assert_eq!(frame["type"], json!("event"));
            assert_eq!(frame["seq"].as_u64(), Some(expected_seq));
            assert_eq!(frame["event"]["n"].as_u64(), Some(expected_seq));
        }
        pair.send(&masked_frame(true, OP_CLOSE, b"", true));
        let _ = pair.read_server_frame();
        pair.join();
    }

    #[test]
    fn reconnect_with_stale_epoch_gets_resync_required() {
        let bus = Arc::new(EventBus::new());
        bus.publish(json!({ "type":"thread-state","n": 1 }));
        let mut pair = spawn_pair_with(bus, Some(0), Some("stale-epoch".to_owned()));
        let (opcode, payload) = pair.read_server_frame();
        assert_eq!(opcode, OP_TEXT);
        let frame: serde_json::Value = serde_json::from_slice(&payload).expect("resync frame");
        assert_eq!(frame["type"], json!("resync-required"));
        assert_eq!(frame["reason"], json!("epoch_mismatch"));
        assert_eq!(frame["seq"], json!(1));
        assert!(
            frame["epoch"]
                .as_str()
                .is_some_and(|epoch| !epoch.is_empty())
        );
        pair.send(&masked_frame(true, OP_CLOSE, b"", true));
        let _ = pair.read_server_frame();
        pair.join();
    }

    #[test]
    fn git_interest_streams_checkout_changes_without_client_polling() {
        let dir = tempfile::tempdir().expect("temporary host directory");
        let repo = dir.path().join("repo");
        std::fs::create_dir(&repo).expect("create repository");
        assert!(
            std::process::Command::new("git")
                .args(["init", "-q"])
                .current_dir(&repo)
                .status()
                .expect("run git init")
                .success()
        );
        let db = Arc::new(
            crate::db::EmbeddedDb::open(&dir.path().join("state.sqlite"))
                .expect("open host database"),
        );
        let bus = Arc::new(EventBus::new());
        db.upsert_project(&json!({
            "id":"repo","name":"Project","location":{"kind":if cfg!(windows) {"windows"} else {"posix"},"path":repo},
            "createdAt":"2026-01-01T00:00:00.000Z"
        }),0,&bus).expect("register checkout");
        let service = Arc::new(
            crate::native_supervisor::git_workspace::GitWorkspaceService::new(
                dir.path().into(),
                bus.clone(),
                |_| Ok(()),
            ),
        );
        service.enable_live_git(db);
        let mut pair = spawn_pair_with(bus, None, None);
        pair.send(&masked_frame(
            true,
            OP_TEXT,
            br#"{"type":"git-state-interests","interests":[{"kind":"target","projectId":"repo"}]}"#,
            true,
        ));
        let read = |pair: &mut TestPair| {
            let (opcode, bytes) = pair.read_server_frame();
            assert_eq!(opcode, OP_TEXT);
            let frame: Value = serde_json::from_slice(&bytes).expect("decode WebSocket frame");
            assert_eq!(frame["event"]["type"], "remote-git-state");
            let patch = &frame["event"]["patch"];
            let target = patch["targets"]
                .as_object()
                .expect("target map")
                .values()
                .next()
                .expect("initial or changed checkout");
            assert_eq!(target["ref"]["projectId"], "repo");
            target["status"]["unstaged"].clone()
        };
        assert_eq!(read(&mut pair), json!([]));
        std::fs::write(repo.join("hello.txt"), "hello").expect("edit fixture");
        assert_eq!(read(&mut pair)[0]["path"], "hello.txt");
        pair.send(&masked_frame(true, OP_CLOSE, b"", true));
        let _ = pair.read_server_frame();
        pair.join();
        service.clean_shutdown();
    }

    #[test]
    fn interest_frames_are_recorded_without_closing_the_socket() {
        let mut pair = spawn_pair();
        pair.send(&masked_frame(
            true,
            OP_TEXT,
            br#"{"type":"thread-item-interests","threadIds":["t1","t2"]}"#,
            true,
        ));
        pair.send(&masked_frame(
            true,
            OP_TEXT,
            br#"{"type":"git-state-interests","interests":[{"threadId":"t1"}]}"#,
            true,
        ));
        // The socket stays live: a ping still earns its pong.
        pair.send(&masked_frame(true, OP_TEXT, br#"{"type":"ping"}"#, true));
        let (opcode, payload) = pair.read_server_frame();
        assert_eq!(opcode, OP_TEXT);
        let pong: serde_json::Value = serde_json::from_slice(&payload).expect("pong JSON");
        assert_eq!(pong["type"], json!("pong"));
        pair.send(&masked_frame(true, OP_CLOSE, b"", true));
        let _ = pair.read_server_frame();
        pair.join();
    }

    #[test]
    fn cursor_sync_v2_chunks_respect_window_and_respond_to_ping_mid_baseline() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let client = TcpStream::connect(addr).expect("connect");
        let (server, _) = listener.accept().expect("accept");
        let _ = client.set_nonblocking(false);
        let _ = client.set_read_timeout(Some(Duration::from_secs(5)));
        let server_guard = server.try_clone().expect("guard");

        let dir = tempfile::tempdir().expect("tempdir");
        let db =
            Arc::new(crate::db::EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
        let bus = Arc::new(EventBus::new());
        let scrollback = Arc::new(
            crate::scrollback::TerminalScrollbackPersistence::with_defaults(Arc::clone(&db)),
        );
        let sessions = Arc::new(poracode_supervisor::SupervisorSessionRegistry::new());
        let supervisor = Arc::new(crate::native_supervisor::NativeSupervisor::new_direct(
            dir.path().to_path_buf(),
            Arc::clone(&db),
            Arc::clone(&bus),
            Arc::clone(&scrollback),
            sessions,
        ));
        db.execute_op(
            "upsert_project",
            &json!({
                "project": {
                    "id": "p-v2",
                    "name": "P",
                    "location": { "kind": "posix", "path": "/tmp/p-v2" },
                    "createdAt": "2026-01-01T00:00:00.000Z"
                },
                "sortOrder": 0
            }),
        )
        .expect("project");
        db.execute_op(
            "upsert_thread",
            &json!({
                "thread": {
                    "id": "sh-v2",
                    "projectId": "p-v2",
                    "title": "Shell",
                    "agentKind": "claude",
                    "config": {},
                    "status": "idle",
                    "attention": "none",
                    "presentationMode": "terminal",
                    "createdAt": "2026-01-01T00:00:00.000Z",
                    "updatedAt": "2026-01-01T00:00:00.000Z"
                },
                "sortOrder": 0
            }),
        )
        .expect("thread");
        // Seed terminal scrollback > 2 * 1024 bytes directly via scrollback persistence
        // so `readTerminalSnapshot` returns a multi-chunk payload for `sh-v2`.
        let payload_str = "A".repeat(3_500);
        scrollback.enqueue_output("sh-v2", payload_str.clone(), 3_500, "gen-1", Some(80), None);
        let _ = scrollback.flush_thread("sh-v2");

        let shutdown = Arc::new(AtomicBool::new(false));
        let shutdown_t = Arc::clone(&shutdown);
        let bus_t = Arc::clone(&bus);
        let active = Arc::new(AtomicU64::new(0));
        let active_t = Arc::clone(&active);
        let revocations: WsRevocationRegistry = Arc::new(Mutex::new(HashMap::new()));
        let revocations_t = Arc::clone(&revocations);
        let default_scopes: HashSet<String> = crate::auth::OPERATOR_SCOPES
            .iter()
            .map(|s| (*s).to_owned())
            .collect();
        let handle = std::thread::spawn(move || {
            let res = WsReservation::try_acquire(&active_t, 16).expect("res");
            let rev = WsRevocation::register(&revocations_t, TEST_SESSION_ID.to_owned());
            serve_connection_v3(
                server,
                Vec::new(),
                "dGhlIHNhbXBsZSBub25jZQ==",
                res,
                &shutdown_t,
                &bus_t,
                ReplayCursor::default(),
                rev,
                WsConnectionOptions {
                    scopes: default_scopes,
                    native_supervisor: Some(supervisor),
                    ..Default::default()
                },
            );
        });

        let mut pair = TestPair {
            client,
            _server_guard: server_guard,
            handle: Some(handle),
            active,
            shutdown,
            bus,
            revocations,
            read_buf: Vec::new(),
            read_pos: 0,
        };
        let mut head = Vec::new();
        let mut b = [0u8; 1];
        loop {
            pair.client.read_exact(&mut b).expect("hs");
            head.push(b[0]);
            if head.ends_with(b"\r\n\r\n") {
                break;
            }
        }
        let _ready = pair.read_server_frame();

        let watch = json!({
            "type": "terminal-watch",
            "id": "sh-v2",
            "cursorSync": {
                "version": 2,
                "watchId": "w-v2",
                "maxChunkBytes": 1024,
                "maxWindowBytes": 1024,
            }
        })
        .to_string();
        pair.send(&masked_frame(true, OP_TEXT, watch.as_bytes(), true));

        // First chunk arrives immediately; next chunk waits for ACK while ping gets pong.
        let (op0, p0) = pair.read_server_frame();
        assert_eq!(op0, OP_TEXT);
        let c0: Value = serde_json::from_slice(&p0).expect("chunk 0");
        assert_eq!(c0["type"], json!("terminal-watch-baseline-chunk"));
        assert_eq!(c0["cursorSync"]["chunkIndex"], json!(0));
        assert_eq!(c0["cursorSync"]["chunkCount"], json!(4));
        assert!(c0["cursorSync"].get("isFinal").is_none());

        pair.send(&masked_frame(
            true,
            OP_TEXT,
            br#"{"type":"ping","id":"mid"}"#,
            true,
        ));
        let (op_pong, p_pong) = pair.read_server_frame();
        assert_eq!(op_pong, OP_TEXT);
        let pong: Value = serde_json::from_slice(&p_pong).expect("pong");
        assert_eq!(pong["type"], json!("pong"));
        assert_eq!(pong["id"], json!("mid"));

        let mut prev_to = c0["cursorSync"]["toCursor"].as_u64().expect("toCursor");
        let mut assembled = c0["cursorSync"]["data"].as_str().expect("data0").to_owned();
        for expected_idx in 1..4 {
            let ack = json!({
                "type": "terminal-watch-baseline-ack",
                "id": "sh-v2",
                "cursorSync": {
                    "version": 2,
                    "watchId": "w-v2",
                    "throughCursor": prev_to,
                }
            })
            .to_string();
            pair.send(&masked_frame(true, OP_TEXT, ack.as_bytes(), true));
            let (op, p) = pair.read_server_frame();
            assert_eq!(op, OP_TEXT);
            let chunk: Value = serde_json::from_slice(&p).expect("chunk");
            assert_eq!(chunk["cursorSync"]["chunkIndex"], json!(expected_idx));
            assert_eq!(chunk["cursorSync"]["fromCursor"], json!(prev_to));
            prev_to = chunk["cursorSync"]["toCursor"].as_u64().expect("toCursor");
            assembled.push_str(chunk["cursorSync"]["data"].as_str().expect("data"));
        }
        assert_eq!(prev_to, 3500);
        assert_eq!(assembled, payload_str);

        pair.send(&masked_frame(true, OP_CLOSE, b"", true));
        let _ = pair.read_server_frame();
        pair.join();
    }

    #[test]
    fn slow_receiver_exceeding_outbound_budget_is_evicted_promptly() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let client = TcpStream::connect(addr).expect("connect");
        let (server, _) = listener.accept().expect("accept");
        let _ = server.set_nodelay(true);

        let bus = Arc::new(EventBus::new());
        let bus_t = Arc::clone(&bus);
        let shutdown = Arc::new(AtomicBool::new(false));
        let shutdown_t = Arc::clone(&shutdown);
        let active = Arc::new(AtomicU64::new(0));
        let active_t = Arc::clone(&active);
        let revocations: WsRevocationRegistry = Arc::new(Mutex::new(HashMap::new()));
        let revocations_t = Arc::clone(&revocations);
        let default_scopes: HashSet<String> = crate::auth::OPERATOR_SCOPES
            .iter()
            .map(|s| (*s).to_owned())
            .collect();
        let handle = std::thread::spawn(move || {
            let res = WsReservation::try_acquire(&active_t, 16).expect("res");
            let rev = WsRevocation::register(&revocations_t, TEST_SESSION_ID.to_owned());
            serve_connection_v3(
                server,
                Vec::new(),
                "dGhlIHNhbXBsZSBub25jZQ==",
                res,
                &shutdown_t,
                &bus_t,
                ReplayCursor::default(),
                rev,
                WsConnectionOptions {
                    scopes: default_scopes,
                    // Tight cap smaller than OS socket buffer forces queued eviction.
                    max_outbound_bytes: Some(8 * 1024),
                    ..Default::default()
                },
            );
        });

        // Publish while the server thread starts and fills past both the OS
        // socket buffer and the 8 KiB outbound cap, then verify prompt eviction.
        let big = "Z".repeat(256 * 1024);
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        for i in 0..512 {
            if handle.is_finished() {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "slow receiver was not evicted within 10s"
            );
            bus.publish(json!({ "type": "remote-threads-changed", "idx": i, "pad": big }));
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(
            handle.is_finished(),
            "server should exit promptly once outbound budget is exceeded"
        );
        handle.join().expect("server exits cleanly on eviction");
        drop(client);
    }

    #[test]
    fn permessage_deflate_negotiates_compresses_outbound_and_inflates_inbound() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let mut client = TcpStream::connect(addr).expect("connect");
        let (server, _) = listener.accept().expect("accept");
        let _ = client.set_nonblocking(false);
        let _ = client.set_read_timeout(Some(Duration::from_secs(5)));

        let bus = Arc::new(EventBus::new());
        let bus_t = Arc::clone(&bus);
        let shutdown = Arc::new(AtomicBool::new(false));
        let shutdown_t = Arc::clone(&shutdown);
        let active = Arc::new(AtomicU64::new(0));
        let active_t = Arc::clone(&active);
        let revocations: WsRevocationRegistry = Arc::new(Mutex::new(HashMap::new()));
        let revocations_t = Arc::clone(&revocations);
        let default_scopes: HashSet<String> = crate::auth::OPERATOR_SCOPES
            .iter()
            .map(|s| (*s).to_owned())
            .collect();
        let handle = std::thread::spawn(move || {
            let res = WsReservation::try_acquire(&active_t, 16).expect("res");
            let rev = WsRevocation::register(&revocations_t, TEST_SESSION_ID.to_owned());
            serve_connection_v3(
                server,
                Vec::new(),
                "dGhlIHNhbXBsZSBub25jZQ==",
                res,
                &shutdown_t,
                &bus_t,
                ReplayCursor::default(),
                rev,
                WsConnectionOptions {
                    scopes: default_scopes,
                    permessage_deflate_header: Some(
                        "permessage-deflate; server_no_context_takeover; client_no_context_takeover"
                            .to_owned(),
                    ),
                    ..Default::default()
                },
            );
        });

        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        loop {
            client.read_exact(&mut byte).expect("handshake");
            head.push(byte[0]);
            if head.ends_with(b"\r\n\r\n") {
                break;
            }
        }
        let head_str = String::from_utf8_lossy(&head);
        assert!(head_str.contains("Sec-WebSocket-Extensions: permessage-deflate"));

        // Helper to read raw frame + RSV1 flag.
        let read_raw = |stream: &mut TcpStream| -> (u8, bool, Vec<u8>) {
            let mut hdr = [0u8; 2];
            stream.read_exact(&mut hdr).expect("hdr");
            let compressed = hdr[0] & RSV1_BIT != 0;
            let opcode = hdr[0] & 0x0f;
            let mut len = u64::from(hdr[1] & 0x7f);
            if len == 126 {
                let mut ext = [0u8; 2];
                stream.read_exact(&mut ext).expect("len16");
                len = u64::from(u16::from_be_bytes(ext));
            } else if len == 127 {
                let mut ext = [0u8; 8];
                stream.read_exact(&mut ext).expect("len64");
                len = u64::from_be_bytes(ext);
            }
            let mut payload = vec![0u8; len as usize];
            if !payload.is_empty() {
                stream.read_exact(&mut payload).expect("payload");
            }
            (opcode, compressed, payload)
        };

        // Drain initial `ready`.
        let (op_ready, comp_ready, p_ready) = read_raw(&mut client);
        assert_eq!(op_ready, OP_TEXT);
        assert!(!comp_ready);
        let ready_json: Value = serde_json::from_slice(&p_ready).expect("ready");
        assert_eq!(ready_json["type"], json!("ready"));

        // Large repetitive outbound event must arrive compressed with RSV1.
        let repeated = "repetitive-content-".repeat(40);
        bus.publish(json!({ "type": "remote-threads-changed", "note": repeated }));
        let (op_ev, comp_ev, p_ev) = read_raw(&mut client);
        assert_eq!(op_ev, OP_TEXT);
        assert!(comp_ev, "outbound compressible frame must set RSV1");
        let inflated_ev = inflate_message(p_ev, MAX_MESSAGE_BYTES).expect("inflate");
        let ev_json: Value = serde_json::from_slice(&inflated_ev).expect("ev json");
        assert_eq!(ev_json["event"]["note"], json!(repeated));

        // Send compressed client ping with RSV1 set; server inflates and replies pong.
        let ping_bytes = br#"{"type":"ping","id":"comp-ping"}"#;
        let comp_ping = deflate_message(ping_bytes).expect("deflate ping");
        let mut frame = Vec::with_capacity(comp_ping.len() + 6);
        frame.push(0x80 | RSV1_BIT | OP_TEXT);
        frame.push(0x80 | u8::try_from(comp_ping.len()).expect("len"));
        let mask_key = [1u8, 2, 3, 4];
        frame.extend_from_slice(&mask_key);
        for (idx, b) in comp_ping.iter().enumerate() {
            frame.push(b ^ mask_key[idx % 4]);
        }
        client.write_all(&frame).expect("send comp ping");

        let (op_pong, comp_pong, p_pong) = read_raw(&mut client);
        assert_eq!(op_pong, OP_TEXT);
        let raw_pong = if comp_pong {
            inflate_message(p_pong, MAX_MESSAGE_BYTES).expect("inflate pong")
        } else {
            p_pong
        };
        let pong_json: Value = serde_json::from_slice(&raw_pong).expect("pong");
        assert_eq!(pong_json["type"], json!("pong"));
        assert_eq!(pong_json["id"], json!("comp-ping"));

        client
            .write_all(&masked_frame(true, OP_CLOSE, b"", true))
            .expect("close");
        let _ = read_raw(&mut client);
        handle.join().expect("clean join");
    }

    #[test]
    fn coalesce_terminal_deliveries_moves_payload_and_retains_reservations() {
        let payload = json!({"threadId": "t", "data": "x".repeat(32_000)});
        let data_ptr = payload["data"].as_str().expect("data").as_ptr();
        let queued = Arc::new(AtomicUsize::new(0));
        let message = BusMessage::TerminalOutput(Arc::new(payload));
        let bytes = delivery_message_bytes(&message, &OnceCell::new());
        assert!(reserve_delivery_bytes(&queued, bytes, usize::MAX));
        assert!(reserve_delivery_bytes(
            &WS_DELIVERY_BYTES,
            bytes,
            usize::MAX
        ));
        let mut deliveries = vec![DeliveryMessage {
            message: Some(message),
            bytes,
            queued: Arc::clone(&queued),
        }];
        let merged = coalesce_terminal_deliveries(&mut deliveries);
        assert!(
            matches!(merged.as_slice(), [BusMessage::TerminalOutput(value)]
            if value["data"].as_str().expect("data").as_ptr() == data_ptr)
        );
        assert_eq!(queued.load(Ordering::Acquire), bytes);
        drop(deliveries);
        assert_eq!(queued.load(Ordering::Acquire), 0);
    }

    #[test]
    fn coalesce_bus_batch_merges_contiguous_terminal_output_and_prioritizes_control() {
        let mk_out = |tid: &str, gen_id: &str, from: u64, to: u64, data: &str, cols: u64| {
            BusMessage::TerminalOutput(Arc::new(json!({
                "type": "thread-output",
                "threadId": tid,
                "terminalInstanceId": gen_id,
                "fromCursor": from,
                "outputLength": to,
                "terminalColumns": cols,
                "data": data,
            })))
        };
        let batch = vec![
            mk_out("t1", "g1", 0, 5, "hello", 80),
            mk_out("t2", "g2", 0, 3, "foo", 80),
            BusMessage::Shared(10, Arc::new(json!({ "type": "runtime.truncated" }))),
            mk_out("t1", "g1", 5, 11, " world", 80),
            // Gap -> must not merge.
            mk_out("t1", "g1", 12, 14, "!!", 80),
            // Generation change -> must not merge.
            mk_out("t2", "g2b", 3, 6, "bar", 80),
            // Oversize -> must not exceed MAX_COALESCED_OUTPUT_DATA_BYTES.
            mk_out("t3", "g3", 0, 40_000, &"a".repeat(40_000), 80),
            mk_out("t3", "g3", 40_000, 80_000, &"b".repeat(40_000), 80),
        ];

        let coalesced = coalesce_bus_batch(batch);
        assert_eq!(coalesced.len(), 7);
        assert!(matches!(coalesced[0], BusMessage::Shared(10, _)));

        let extract = |idx: usize| -> &Value {
            match &coalesced[idx] {
                BusMessage::TerminalOutput(v) => Some(v.as_ref()),
                _ => None,
            }
            .expect("expected TerminalOutput")
        };
        let t1_first = extract(1);
        assert_eq!(t1_first["threadId"], "t1");
        assert_eq!(t1_first["fromCursor"], 0);
        assert_eq!(t1_first["outputLength"], 11);
        assert_eq!(t1_first["data"], "hello world");

        let t2_first = extract(2);
        assert_eq!(t2_first["data"], "foo");

        let t1_gap = extract(3);
        assert_eq!(t1_gap["fromCursor"], 12);
        assert_eq!(t1_gap["data"], "!!");

        let t2_gen = extract(4);
        assert_eq!(t2_gen["terminalInstanceId"], "g2b");

        let t3_a = extract(5);
        let t3_b = extract(6);
        assert_eq!(t3_a["data"].as_str().expect("t3_a data").len(), 40_000);
        assert_eq!(t3_b["data"].as_str().expect("t3_b data").len(), 40_000);
    }

    #[test]
    fn outbound_buffer_reclaims_capacity_after_large_burst() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let mut client = TcpStream::connect(addr).expect("connect");
        let (server, _) = listener.accept().expect("accept");
        let drain = std::thread::spawn(move || {
            let mut buf = [0u8; 65_536];
            while let Ok(n) = client.read(&mut buf) {
                if n == 0 {
                    break;
                }
            }
        });
        let mut out = WsOutbound {
            vision: Default::default(),
            stream: server.into(),
            outbound: vec![b'x'; MAX_RETAINED_OUTBOUND_CAPACITY + 32_768],
            outbound_pos: 0,
            flushed_bytes: 0,
            max_outbound_bytes: MAX_RETAINED_OUTBOUND_CAPACITY * 4,
            permessage_deflate: false,
            closed: false,
            closed_flag: Arc::new(AtomicBool::new(false)),
            revoked: Arc::new(AtomicBool::new(false)),
            wake: None,
            deflate_encoder: None,
            desktop_internal: false,
            notice_gate: NoticeGate::new(true, None),
            catalog_changes_bounded: false,
            events_sent_seq: 0,
            desktop_sent_seq: 0,
            pending_shared: BTreeMap::new(),
            pending_desktop: BTreeMap::new(),
            thread_interests: None,
            git_interests: None,
            terminal_watches: HashMap::new(),
            pending_v2_baselines: HashMap::new(),
            watched_threads: Arc::new(Mutex::new(HashSet::new())),
        };
        assert!(out.outbound.capacity() > MAX_RETAINED_OUTBOUND_CAPACITY);
        assert!(out.flush_outbound());
        assert_eq!(out.outbound.len(), 0);
        assert_eq!(out.outbound.capacity(), 0);
        let queued = Arc::new(AtomicUsize::new(0));
        let send = |out: &mut WsOutbound, seq| {
            let message = BusMessage::Shared(
                seq,
                Arc::new(json!({"type":"thread-state","threadId":"t","status":"working"})),
            );
            let bytes = delivery_message_bytes(&message, &OnceCell::new());
            assert!(reserve_delivery_bytes(&queued, bytes, usize::MAX));
            assert!(reserve_delivery_bytes(
                &WS_DELIVERY_BYTES,
                bytes,
                usize::MAX
            ));
            assert!(out.deliver(DeliveryMessage {
                message: Some(message),
                bytes,
                queued: Arc::clone(&queued)
            }));
        };
        send(&mut out, 2);
        assert!(queued.load(Ordering::Acquire) > 0);
        send(&mut out, 1);
        assert_eq!(queued.load(Ordering::Acquire), 0);
        drop(out);
        let _ = drain.join();
    }

    #[test]
    fn shutdown_wakers_unblock_idle_connection_immediately() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let mut client = TcpStream::connect(addr).expect("connect");
        let (server, _) = listener.accept().expect("accept");
        let _ = client.set_nonblocking(false);
        let _ = client.set_read_timeout(Some(Duration::from_secs(5)));

        let bus = Arc::new(EventBus::new());
        let bus_t = Arc::clone(&bus);
        let shutdown = Arc::new(AtomicBool::new(false));
        let shutdown_t = Arc::clone(&shutdown);
        let active = Arc::new(AtomicU64::new(0));
        let active_t = Arc::clone(&active);
        let revocations: WsRevocationRegistry = Arc::new(Mutex::new(HashMap::new()));
        let revocations_t = Arc::clone(&revocations);
        let wakers: WsShutdownWakers = Arc::new(Mutex::new(Vec::new()));
        let wakers_t = Arc::clone(&wakers);
        let handle = std::thread::spawn(move || {
            let res = WsReservation::try_acquire(&active_t, 16).expect("res");
            let rev = WsRevocation::register(&revocations_t, TEST_SESSION_ID.to_owned());
            serve_connection_v3(
                server,
                Vec::new(),
                "dGhlIHNhbXBsZSBub25jZQ==",
                res,
                &shutdown_t,
                &bus_t,
                ReplayCursor::default(),
                rev,
                WsConnectionOptions {
                    shutdown_wakers: Some(wakers_t),
                    ..Default::default()
                },
            );
        });

        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        loop {
            client.read_exact(&mut byte).expect("handshake");
            head.push(byte[0]);
            if head.ends_with(b"\r\n\r\n") {
                break;
            }
        }
        // Drain initial `ready` frame.
        let mut hdr = [0u8; 2];
        client.read_exact(&mut hdr).expect("ready hdr");
        let mut len = u64::from(hdr[1] & 0x7f);
        if len == 126 {
            let mut ext = [0u8; 2];
            client.read_exact(&mut ext).expect("ready len16");
            len = u64::from(u16::from_be_bytes(ext));
        }
        let mut payload = vec![0u8; len as usize];
        client.read_exact(&mut payload).expect("ready payload");

        let started = Instant::now();
        shutdown.store(true, Ordering::SeqCst);
        wake_all_ws(&wakers);
        let mut close_hdr = [0u8; 2];
        client.read_exact(&mut close_hdr).expect("close hdr");
        assert_eq!(close_hdr[0] & 0x0f, OP_CLOSE);
        handle.join().expect("join");
        assert!(started.elapsed() < Duration::from_secs(3));
        assert!(wakers.lock().expect("lock").is_empty());
    }

    #[test]
    fn read_only_scope_ignores_terminal_input_without_bypassing_validation() {
        let bus = Arc::new(EventBus::new());
        let dir = tempfile::tempdir().expect("tempdir");
        let db =
            Arc::new(crate::db::EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
        let scrollback = Arc::new(
            crate::scrollback::TerminalScrollbackPersistence::with_defaults(Arc::clone(&db)),
        );
        let sessions = Arc::new(poracode_supervisor::SupervisorSessionRegistry::new());
        let supervisor = Arc::new(crate::native_supervisor::NativeSupervisor::new_direct(
            dir.path().to_path_buf(),
            db,
            Arc::clone(&bus),
            scrollback,
            sessions,
        ));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let mut client = TcpStream::connect(addr).expect("connect");
        let _ = client.set_read_timeout(Some(Duration::from_secs(2)));
        let (server, _) = listener.accept().expect("accept");
        let mut scopes = HashSet::new();
        scopes.insert("session:read".to_owned());
        let options = WsConnectionOptions {
            scopes,
            native_supervisor: Some(supervisor),
            ..Default::default()
        };
        let outbound = Arc::new(Mutex::new(WsOutbound {
            vision: Default::default(),
            stream: server.into(),
            outbound: Vec::new(),
            outbound_pos: 0,
            flushed_bytes: 0,
            max_outbound_bytes: MAX_RETAINED_OUTBOUND_CAPACITY * 4,
            permessage_deflate: false,
            closed: false,
            closed_flag: Arc::new(AtomicBool::new(false)),
            revoked: Arc::new(AtomicBool::new(false)),
            wake: None,
            deflate_encoder: None,
            desktop_internal: false,
            notice_gate: NoticeGate::new(true, None),
            catalog_changes_bounded: false,
            events_sent_seq: 0,
            desktop_sent_seq: 0,
            pending_shared: BTreeMap::new(),
            pending_desktop: BTreeMap::new(),
            thread_interests: None,
            git_interests: None,
            terminal_watches: HashMap::new(),
            pending_v2_baselines: HashMap::new(),
            watched_threads: Arc::new(Mutex::new(HashSet::new())),
        }));
        // `session:read` lacks `terminal:operate` / `session:operate`, so
        // `terminal-input` must be rejected by validation and must not touch
        // the supervisor or crash, and legacy unvalidated `set-interests`
        // cannot populate interests. A valid ping still succeeds.
        assert!(handle_text(
            &outbound,
            br#"{"type":"terminal-input","id":"t1","data":"rm -rf /\r"}"#,
            &bus,
            "conn-1",
            &options,
        ));
        assert!(outbound.lock().expect("lock").outbound.is_empty());
        assert!(handle_text(
            &outbound,
            br#"{"type":"set-interests","threadItemInterests":["t1"]}"#,
            &bus,
            "conn-1",
            &options,
        ));
        assert!(outbound.lock().expect("lock").thread_interests.is_none());
        assert!(handle_text(
            &outbound,
            br#"{"type":"ping","id":"p1"}"#,
            &bus,
            "conn-1",
            &options,
        ));
        let mut frame = [0u8; 256];
        let n = client.read(&mut frame).expect("pong bytes");
        let text = String::from_utf8_lossy(&frame[2..n]);
        assert!(
            text.contains("\"type\":\"pong\""),
            "unexpected frame: {text}"
        );
    }
}
