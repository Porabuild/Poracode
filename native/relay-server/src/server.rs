//! Relay runtime: TCP accept loop, `/healthz`, host control sockets, and
//! visitor HTTP/WebSocket tunneling.

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
#[cfg(unix)]
use std::os::fd::AsRawFd as PollSocket;
#[cfg(windows)]
use std::os::windows::io::AsRawSocket as PollSocket;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::forward::{self, ForwardContext, ForwardOriginPolicy};
use crate::http::{self, BodyReader, ReadError, RequestHead};
use crate::ids;
use crate::limits::{
    DEFAULT_MAX_BODY_BYTES, Limits, RELAY_MAX_CHANNELS_PER_CLIENT, RELAY_MAX_PENDING_PER_CLIENT,
    RELAY_MAX_PENDING_TOTAL, RELAY_STREAM_MAX_BUFFERED_BYTES, Timeouts,
};
use crate::protocol::{
    self, HostFrame, RELAY_WS_PAYLOAD_TOO_LARGE_REASON, RegisterFrame, ResponseHead,
};
use crate::ws::{self, Message, ReadOutcome, WsReader, WsWriter};

const RELAY_ROUTING_COOKIE_NAME: &str = "lc_relay";
const SAFE_502_TEXTS: [&str; 6] = [
    "Host disconnected.",
    "server offline",
    "Relay request timed out.",
    "Visitor disconnected.",
    "request too large for the relay link",
    "response too large for the relay link",
];

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Configuration for one relay instance. Durations of zero disable the
/// corresponding deadline (tests use this to exercise registration paths).
#[derive(Clone, Debug)]
pub struct RelayConfig {
    pub host: String,
    pub port: u16,
    pub public_base_url: Option<String>,
    /// External HTTPS origin whose child hostnames serve forwards.
    pub forward_base_url: Option<String>,
    pub request_timeout: Duration,
    pub websocket_heartbeat_interval: Duration,
    pub host_registration_timeout: Duration,
    /// `Duration::ZERO` keeps secret bindings until shutdown.
    pub secret_binding_ttl: Duration,
    pub max_body_bytes: usize,
    pub max_websocket_payload_bytes: Option<usize>,
    pub max_websocket_outbound_buffer_bytes: Option<usize>,
    pub max_pending_per_client: usize,
    pub max_pending_total: usize,
    pub max_channels_per_client: usize,
}

impl Default for RelayConfig {
    fn default() -> Self {
        let timeouts = Timeouts::default();
        Self {
            host: "0.0.0.0".to_owned(),
            port: 38990,
            public_base_url: None,
            forward_base_url: None,
            request_timeout: timeouts.request,
            websocket_heartbeat_interval: timeouts.heartbeat,
            host_registration_timeout: timeouts.host_registration,
            secret_binding_ttl: timeouts.secret_binding_ttl,
            max_body_bytes: DEFAULT_MAX_BODY_BYTES,
            max_websocket_payload_bytes: None,
            max_websocket_outbound_buffer_bytes: None,
            max_pending_per_client: RELAY_MAX_PENDING_PER_CLIENT,
            max_pending_total: RELAY_MAX_PENDING_TOTAL,
            max_channels_per_client: RELAY_MAX_CHANNELS_PER_CLIENT,
        }
    }
}

pub struct Relay;

impl Relay {
    pub fn start(config: RelayConfig) -> io::Result<RelayHandle> {
        let listener = TcpListener::bind((config.host.as_str(), config.port))?;
        let local_addr = listener.local_addr()?;
        let public_base = match config.public_base_url.as_deref() {
            Some(raw) => normalize_public_base_url(raw).ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "PORACODE_RELAY_PUBLIC_BASE_URL must be an absolute http(s) URL.",
                )
            })?,
            None => format!("http://127.0.0.1:{}", local_addr.port()),
        };
        let forward_policy = match config.forward_base_url.as_deref() {
            Some(raw) => Some(ForwardOriginPolicy::parse(raw).ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Forward base URL must be an HTTPS DNS origin without a path or credentials.",
                )
            })?),
            None => None,
        };
        if let Some(policy) = &forward_policy
            && let Some(authority) = url_authority(&public_base)
            && (forward::is_forward_origin_authority(&authority)
                || policy.contains_hostname(&authority))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Relay API origin must be outside the forward hostname namespace.",
            ));
        }
        listener.set_nonblocking(true)?;
        let (wake_reader, wake_writer) = wake_pair()?;
        let shared = Arc::new(Shared::new(&config, public_base, forward_policy));
        let accept_shared = Arc::clone(&shared);
        let accept_thread = thread::Builder::new()
            .name("relay-accept".to_owned())
            .spawn(move || accept_loop(&accept_shared, listener, Arc::new(wake_reader)))?;
        Ok(RelayHandle {
            address: local_addr,
            shared,
            wake: Some(wake_writer),
            accept_thread: Some(accept_thread),
        })
    }
}

pub struct RelayHandle {
    address: SocketAddr,
    shared: Arc<Shared>,
    wake: Option<TcpStream>,
    accept_thread: Option<JoinHandle<()>>,
}

impl RelayHandle {
    pub fn local_addr(&self) -> SocketAddr {
        self.address
    }

    /// Base URL advertised in `registered` frames (`http://host:port`).
    pub fn url(&self) -> String {
        self.shared.public_base.clone()
    }

    pub fn shutdown(mut self) {
        self.stop();
    }

    fn stop(&mut self) {
        self.shared.shutdown.store(true, Ordering::SeqCst);
        self.shared.shutdown_connections();
        self.shared.finish_all();
        drop(self.wake.take());
        if let Some(handle) = self.accept_thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for RelayHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

fn wake_pair() -> io::Result<(TcpStream, TcpStream)> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    let writer = TcpStream::connect_timeout(&listener.local_addr()?, Duration::from_secs(2))?;
    let writer_addr = writer.local_addr()?;
    loop {
        let (reader, peer) = listener.accept()?;
        if peer == writer_addr {
            return Ok((reader, writer));
        }
    }
}

#[cfg(not(any(windows, unix)))]
trait PollSocket {}
#[cfg(not(any(windows, unix)))]
impl<T> PollSocket for T {}

fn wait_readable(socket: &impl PollSocket, wake: &TcpStream, timeout: i32) -> io::Result<()> {
    #[cfg(windows)]
    let result = {
        use windows_sys::Win32::Networking::WinSock::{POLLRDNORM, WSAPOLLFD, WSAPoll};
        let mut fds = [socket.as_raw_socket(), wake.as_raw_socket()].map(|fd| WSAPOLLFD {
            fd: fd as usize,
            events: POLLRDNORM,
            revents: 0,
        });
        // SAFETY: both socket descriptors remain live throughout the wait.
        #[allow(unsafe_code)]
        unsafe {
            WSAPoll(fds.as_mut_ptr(), fds.len() as u32, timeout)
        }
    };
    #[cfg(unix)]
    let result = {
        let mut fds = [socket.as_raw_fd(), wake.as_raw_fd()].map(|fd| libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        });
        // SAFETY: both socket descriptors remain live throughout the wait.
        #[allow(unsafe_code)]
        unsafe {
            libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout)
        }
    };
    #[cfg(not(any(windows, unix)))]
    let result = {
        let _ = (socket, wake, timeout);
        return Err(io::ErrorKind::Unsupported.into());
    };
    if result < 0 {
        return Err(io::Error::last_os_error());
    }
    if result == 0 {
        return Err(io::ErrorKind::TimedOut.into());
    }
    Ok(())
}

struct InterruptibleReader<'a> {
    stream: &'a mut TcpStream,
    wake: &'a TcpStream,
    shutdown: &'a AtomicBool,
}

impl<'a> InterruptibleReader<'a> {
    fn new(
        stream: &'a mut TcpStream,
        wake: &'a TcpStream,
        shutdown: &'a AtomicBool,
    ) -> io::Result<Self> {
        stream.set_nonblocking(true)?;
        Ok(Self {
            stream,
            wake,
            shutdown,
        })
    }
}

impl Read for InterruptibleReader<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        loop {
            if self.shutdown.load(Ordering::SeqCst) {
                return Err(io::ErrorKind::ConnectionAborted.into());
            }
            match self.stream.read(buffer) {
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    match wait_readable(self.stream, self.wake, 60_000) {
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                        result => result?,
                    }
                }
                result => return result,
            }
        }
    }
}

impl Drop for InterruptibleReader<'_> {
    fn drop(&mut self) {
        let _ = self.stream.set_nonblocking(false);
    }
}

fn accept_loop(shared: &Arc<Shared>, listener: TcpListener, wake: Arc<TcpStream>) {
    while !shared.is_shutdown() {
        match wait_readable(&listener, &wake, -1) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
        if shared.is_shutdown() {
            break;
        }
        match listener.accept() {
            Ok((stream, _peer)) => {
                if stream.set_nonblocking(false).is_err() {
                    continue;
                }
                if shared.is_shutdown() {
                    break;
                }
                let Some(guard) = shared.track_connection(&stream) else {
                    continue;
                };
                if shared.is_shutdown() {
                    break;
                }
                let connection_shared = Arc::clone(shared);
                let connection_wake = Arc::clone(&wake);
                let _ = thread::Builder::new()
                    .name("relay-connection".to_owned())
                    .spawn(move || {
                        let _guard = guard;
                        handle_connection(connection_shared, stream, &connection_wake);
                    });
            }
            Err(error)
                if error.kind() == io::ErrorKind::Interrupted
                    || error.kind() == io::ErrorKind::WouldBlock =>
            {
                continue;
            }
            Err(_) => break,
        }
    }
    shared.shutdown_connections();
    let mut connections = lock(&shared.connections);
    while !connections.is_empty() {
        connections = shared
            .connections_drained
            .wait(connections)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
    }
}

struct ResolvedConfig {
    limits: Limits,
    timeouts: Timeouts,
    max_pending_per_client: usize,
    max_pending_total: usize,
    max_channels_per_client: usize,
}

struct Shared {
    config: ResolvedConfig,
    public_base: String,
    forward_policy: Option<ForwardOriginPolicy>,
    state: Mutex<State>,
    shutdown: AtomicBool,
    connections: Mutex<HashMap<u64, TcpStream>>,
    connections_drained: Condvar,
    next_connection: AtomicU64,
    visitor_salt: [u8; 32],
}

struct State {
    hosts: HashMap<String, Arc<HostLink>>,
    forward_owners: HashMap<String, String>,
    secret_bindings: HashMap<String, SecretBinding>,
    last_binding_sweep: Instant,
    pending: HashMap<String, Arc<PendingRequest>>,
    visitors: HashMap<String, Arc<VisitorLink>>,
}

impl State {
    fn is_current_host(&self, server_id: &str, outbound: &Arc<Outbound>) -> bool {
        self.hosts
            .get(server_id)
            .is_some_and(|host| Arc::ptr_eq(&host.outbound, outbound))
    }
}

struct SecretBinding {
    secret: String,
    last_seen: Instant,
}

impl Shared {
    fn new(
        config: &RelayConfig,
        public_base: String,
        forward_policy: Option<ForwardOriginPolicy>,
    ) -> Self {
        Self {
            config: ResolvedConfig {
                limits: Limits::new(
                    config.max_body_bytes,
                    config.max_websocket_payload_bytes,
                    config.max_websocket_outbound_buffer_bytes,
                ),
                timeouts: Timeouts {
                    request: config.request_timeout,
                    heartbeat: config.websocket_heartbeat_interval,
                    host_registration: config.host_registration_timeout,
                    secret_binding_ttl: config.secret_binding_ttl,
                },
                max_pending_per_client: config.max_pending_per_client,
                max_pending_total: config.max_pending_total,
                max_channels_per_client: config.max_channels_per_client,
            },
            public_base,
            forward_policy,
            state: Mutex::new(State {
                hosts: HashMap::new(),
                forward_owners: HashMap::new(),
                secret_bindings: HashMap::new(),
                last_binding_sweep: Instant::now(),
                pending: HashMap::new(),
                visitors: HashMap::new(),
            }),
            shutdown: AtomicBool::new(false),
            connections: Mutex::new(HashMap::new()),
            connections_drained: Condvar::new(),
            next_connection: AtomicU64::new(1),
            visitor_salt: ids::random_bytes(),
        }
    }

    fn is_shutdown(&self) -> bool {
        self.shutdown.load(Ordering::SeqCst)
    }

    fn track_connection(self: &Arc<Self>, stream: &TcpStream) -> Option<ConnectionGuard> {
        let clone = stream.try_clone().ok()?;
        let id = self.next_connection.fetch_add(1, Ordering::Relaxed);
        lock(&self.connections).insert(id, clone);
        Some(ConnectionGuard {
            shared: Arc::clone(self),
            id,
        })
    }

    fn shutdown_connections(&self) {
        for stream in lock(&self.connections).values() {
            let _ = stream.shutdown(std::net::Shutdown::Both);
        }
    }

    fn finish_all(&self) {
        let hosts = {
            let state = lock(&self.state);
            state.hosts.values().cloned().collect::<Vec<_>>()
        };
        for host in hosts {
            host.outbound.close(Some(1001), "Relay shutting down.");
        }
        let visitors = {
            let mut state = lock(&self.state);
            let visitors = state
                .visitors
                .drain()
                .map(|(_, visitor)| visitor)
                .collect::<Vec<_>>();
            for (_, pending) in state.pending.drain() {
                pending.abort("Relay shutting down.");
            }
            visitors
        };
        for visitor in visitors {
            visitor.outbound.close(Some(1001), "Relay shutting down.");
        }
    }

    /// Stable opaque identity for the visitor behind this socket.
    fn visitor_client_id(&self, stream: &TcpStream) -> String {
        let address = stream.peer_addr().ok().map(|peer| peer.ip().to_string());
        ids::relay_visitor_client_id(&self.visitor_salt, address.as_deref())
    }

    fn public_url(&self, server_id: &str) -> String {
        format!(
            "{}/s/{}/",
            self.public_base,
            http::percent_encode_segment(server_id)
        )
    }

    fn live_host(&self, server_id: &str) -> Option<Arc<HostLink>> {
        let retired = {
            let mut state = lock(&self.state);
            match state.hosts.get(server_id) {
                Some(host) if !host.outbound.is_closed() => return Some(Arc::clone(host)),
                Some(_) => {
                    remove_host_locked(&mut state, server_id);
                    take_host_traffic_locked(&mut state, server_id)
                }
                None => return None,
            }
        };
        finish_host_traffic(retired, "Host disconnected.");
        None
    }

    fn is_current_host(&self, server_id: &str, outbound: &Arc<Outbound>) -> bool {
        lock(&self.state).is_current_host(server_id, outbound)
    }

    fn retire_host_if_current(&self, server_id: &str, outbound: &Arc<Outbound>) {
        let retired = {
            let mut state = lock(&self.state);
            if !state.is_current_host(server_id, outbound) {
                return;
            }
            remove_host_locked(&mut state, server_id);
            take_host_traffic_locked(&mut state, server_id)
        };
        finish_host_traffic(retired, "Host disconnected.");
    }

    fn is_forward_hostname(&self, authority: &str) -> bool {
        forward::is_forward_origin_authority(authority)
            || self
                .forward_policy
                .as_ref()
                .is_some_and(|policy| policy.contains_hostname(authority))
    }

    /// Validate `secret` against the durable binding and (re)claim the id.
    #[cfg(test)]
    fn claim_secret_binding(&self, server_id: &str, secret: &str) -> bool {
        self.claim_secret_binding_locked(&mut lock(&self.state), server_id, secret)
    }

    fn claim_secret_binding_locked(
        &self,
        state: &mut State,
        server_id: &str,
        secret: &str,
    ) -> bool {
        let now = Instant::now();
        self.sweep_secret_bindings_locked(state, now);
        let live = state
            .hosts
            .get(server_id)
            .is_some_and(|host| !host.outbound.is_closed());
        if let Some(existing) = state.secret_bindings.get(server_id)
            && !secrets_match(&existing.secret, secret)
        {
            let ttl = self.config.timeouts.secret_binding_ttl;
            let expired = !ttl.is_zero() && existing.last_seen.elapsed() >= ttl;
            if live || !expired {
                return false;
            }
        }
        state.secret_bindings.insert(
            server_id.to_owned(),
            SecretBinding {
                secret: secret.to_owned(),
                last_seen: now,
            },
        );
        true
    }

    fn sweep_secret_bindings_locked(&self, state: &mut State, now: Instant) {
        const SWEEP_INTERVAL: Duration = Duration::from_secs(60);
        let ttl = self.config.timeouts.secret_binding_ttl;
        if ttl.is_zero() || now.saturating_duration_since(state.last_binding_sweep) < SWEEP_INTERVAL
        {
            return;
        }
        state.last_binding_sweep = now;
        let hosts = &state.hosts;
        state.secret_bindings.retain(|id, binding| {
            let live = hosts.get(id).is_some_and(|host| !host.outbound.is_closed());
            live || now.saturating_duration_since(binding.last_seen) < ttl
        });
    }

    fn touch_secret_binding(&self, server_id: &str) {
        let mut state = lock(&self.state);
        if let Some(binding) = state.secret_bindings.get_mut(server_id) {
            binding.last_seen = Instant::now();
        }
    }

    fn register_host(
        &self,
        outbound: &Arc<Outbound>,
        register: &RegisterFrame,
    ) -> Result<String, CloseReason> {
        // `label` is accepted for wire compatibility.
        let _ = &register.label;
        let forward_owner = match (&self.forward_policy, &register.origin_secret) {
            (Some(_), Some(secret)) => Some(
                forward::derive_forward_owner(secret, &register.server_id)
                    .ok_or_else(|| CloseReason::new(1008, "invalid origin secret"))?,
            ),
            _ => None,
        };
        let server_id = register.server_id.clone();
        let forward_origin = match (&forward_owner, self.forward_policy.as_ref()) {
            (Some(owner), Some(policy)) => Some((policy.base_url(), owner.as_str())),
            _ => None,
        };
        let frame =
            protocol::registered_frame(&server_id, &self.public_url(&server_id), forward_origin);
        let (retired, replaced_control) = {
            let mut state = lock(&self.state);
            if let Some(owner) = &forward_owner
                && let Some(owner_server) = state.forward_owners.get(owner)
                && owner_server != &server_id
            {
                return Err(CloseReason::new(1008, "forward origin already registered"));
            }
            if !self.claim_secret_binding_locked(&mut state, &server_id, &register.secret) {
                return Err(CloseReason::new(1008, "serverId already registered"));
            }
            // Queue the acknowledgement before publishing this control. A
            // failed acknowledgement leaves the previous host and its traffic intact.
            if !matches!(
                outbound.send_value(&frame, &self.config.limits, true),
                FrameSend::Ok
            ) {
                return Err(CloseReason::new(1013, "relay link congestion"));
            }
            let existing = remove_host_locked(&mut state, &server_id);
            let different_control = existing
                .as_ref()
                .is_some_and(|host| !Arc::ptr_eq(&host.outbound, outbound));
            let changed_owner = existing
                .as_ref()
                .is_some_and(|host| host.forward_owner_id != forward_owner);
            let retired = if different_control || changed_owner {
                take_host_traffic_locked(&mut state, &server_id)
            } else {
                (Vec::new(), Vec::new())
            };
            state.hosts.insert(
                server_id.clone(),
                Arc::new(HostLink {
                    server_id: server_id.clone(),
                    outbound: Arc::clone(outbound),
                    forward_owner_id: forward_owner.clone(),
                    channel_bytes: Mutex::new(HashMap::new()),
                }),
            );
            if let Some(owner) = &forward_owner {
                state
                    .forward_owners
                    .insert(owner.clone(), server_id.clone());
            }
            (retired, if different_control { existing } else { None })
        };
        finish_host_traffic(retired, "Host reconnected.");
        if let Some(existing) = replaced_control {
            existing.outbound.close(Some(1001), "Host reconnected.");
        }
        Ok(server_id)
    }

    fn enqueue_pending(
        &self,
        host: &HostLink,
        id: &str,
        pending: &Arc<PendingRequest>,
        frame: &Value,
    ) -> FrameSend {
        let mut state = lock(&self.state);
        if !state.is_current_host(&host.server_id, &host.outbound) {
            return FrameSend::Closed;
        }
        state.pending.insert(id.to_owned(), Arc::clone(pending));
        let result = host.outbound.send_value(frame, &self.config.limits, false);
        if !matches!(result, FrameSend::Ok) {
            state.pending.remove(id);
        }
        result
    }

    fn enqueue_visitor(
        &self,
        host: &HostLink,
        id: &str,
        visitor: &Arc<VisitorLink>,
        frame: &Value,
    ) -> FrameSend {
        let mut state = lock(&self.state);
        if !state.is_current_host(&host.server_id, &host.outbound) {
            return FrameSend::Closed;
        }
        state.visitors.insert(id.to_owned(), Arc::clone(visitor));
        let result = host.outbound.send_value(frame, &self.config.limits, false);
        if !matches!(result, FrameSend::Ok) {
            state.visitors.remove(id);
        }
        result
    }

    fn take_pending(&self, server_id: &str, id: &str) -> Option<Arc<PendingRequest>> {
        let mut state = lock(&self.state);
        let matches = state
            .pending
            .get(id)
            .is_some_and(|pending| pending.server_id == server_id);
        if matches {
            state.pending.remove(id)
        } else {
            None
        }
    }

    fn pending_for(&self, server_id: &str, id: &str) -> Option<Arc<PendingRequest>> {
        lock(&self.state)
            .pending
            .get(id)
            .filter(|pending| pending.server_id == server_id)
            .cloned()
    }

    fn remove_pending(&self, id: &str) -> Option<Arc<PendingRequest>> {
        lock(&self.state).pending.remove(id)
    }

    fn visitor_for(&self, server_id: &str, id: &str) -> Option<Arc<VisitorLink>> {
        lock(&self.state)
            .visitors
            .get(id)
            .filter(|visitor| visitor.server_id == server_id)
            .cloned()
    }

    fn take_visitor_for_host(
        &self,
        server_id: &str,
        outbound: &Arc<Outbound>,
        id: &str,
    ) -> Option<Arc<VisitorLink>> {
        let mut state = lock(&self.state);
        // A reconnect can replace the control socket after the dispatch check.
        if !state.is_current_host(server_id, outbound)
            || state.visitors.get(id)?.server_id != server_id
        {
            return None;
        }
        state.visitors.remove(id)
    }

    fn remove_visitor_if_current(&self, id: &str, visitor: &Arc<VisitorLink>) -> bool {
        let mut state = lock(&self.state);
        let current = state
            .visitors
            .get(id)
            .is_some_and(|current| Arc::ptr_eq(current, visitor));
        if current {
            state.visitors.remove(id);
        }
        current
    }

    fn remove_visitor(&self, id: &str) -> Option<Arc<VisitorLink>> {
        lock(&self.state).visitors.remove(id)
    }

    fn pending_count_for_client(&self, client_id: &str) -> usize {
        lock(&self.state)
            .pending
            .values()
            .filter(|pending| pending.client_id == client_id)
            .count()
    }

    fn pending_total(&self) -> usize {
        lock(&self.state).pending.len()
    }

    fn channel_count_for_client(&self, client_id: &str) -> usize {
        lock(&self.state)
            .visitors
            .values()
            .filter(|visitor| visitor.client_id == client_id)
            .count()
    }
}

struct ConnectionGuard {
    shared: Arc<Shared>,
    id: u64,
}

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        let mut connections = lock(&self.shared.connections);
        connections.remove(&self.id);
        if connections.is_empty() {
            self.shared.connections_drained.notify_all();
        }
    }
}

fn url_authority(value: &str) -> Option<String> {
    let rest = value.split_once("://")?.1;
    let authority = rest.split('/').next()?;
    (!authority.is_empty()).then(|| authority.to_owned())
}

fn normalize_public_base_url(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return None;
    }
    let without_fragment = trimmed.split('#').next().unwrap_or(trimmed);
    let without_query = without_fragment
        .split('?')
        .next()
        .unwrap_or(without_fragment);
    let base = without_query.trim_end_matches('/');
    if base.is_empty() {
        None
    } else {
        Some(base.to_owned())
    }
}

fn secrets_match(left: &str, right: &str) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut difference = 0u8;
    for (left, right) in left.bytes().zip(right.bytes()) {
        difference |= left ^ right;
    }
    difference == 0
}

struct CloseReason {
    code: u16,
    reason: &'static str,
}

impl CloseReason {
    fn new(code: u16, reason: &'static str) -> Self {
        Self { code, reason }
    }
}

struct HostLink {
    server_id: String,
    outbound: Arc<Outbound>,
    forward_owner_id: Option<String>,
    channel_bytes: Mutex<HashMap<String, usize>>,
}

/// Remove a host and its forward-owner claim atomically.
fn remove_host_locked(state: &mut State, server_id: &str) -> Option<Arc<HostLink>> {
    let host = state.hosts.remove(server_id);
    if let Some(host) = &host
        && let Some(owner) = &host.forward_owner_id
        && state
            .forward_owners
            .get(owner)
            .is_some_and(|owner_server| owner_server == server_id)
    {
        state.forward_owners.remove(owner);
    }
    host
}

type HostTraffic = (Vec<Arc<PendingRequest>>, Vec<Arc<VisitorLink>>);

fn take_host_traffic_locked(state: &mut State, server_id: &str) -> HostTraffic {
    let pending_ids: Vec<String> = state
        .pending
        .iter()
        .filter(|(_, pending)| pending.server_id == server_id)
        .map(|(id, _)| id.clone())
        .collect();
    let pending = pending_ids
        .into_iter()
        .filter_map(|id| state.pending.remove(&id))
        .collect();
    let visitor_ids: Vec<String> = state
        .visitors
        .iter()
        .filter(|(_, visitor)| visitor.server_id == server_id)
        .map(|(id, _)| id.clone())
        .collect();
    let visitors = visitor_ids
        .into_iter()
        .filter_map(|id| state.visitors.remove(&id))
        .collect();
    (pending, visitors)
}

fn finish_host_traffic((pending, visitors): HostTraffic, reason: &str) {
    for pending in pending {
        pending.abort(reason);
    }
    for visitor in visitors {
        visitor.outbound.close(Some(1012), reason);
    }
}
struct VisitorLink {
    server_id: String,
    client_id: String,
    outbound: Arc<Outbound>,
}

struct PendingRequest {
    server_id: String,
    client_id: String,
    opened: AtomicBool,
    ended: AtomicBool,
    aborted: AtomicBool,
    stream_queued: AtomicUsize,
    visitor_socket: TcpStream,
    sender: Sender<PendingEvent>,
}

impl PendingRequest {
    fn abort(&self, reason: &str) {
        // A writer may be blocked on a slow visitor. Wake it immediately
        // after headers have been accepted; no second response is possible.
        self.aborted.store(true, Ordering::SeqCst);
        self.ended.store(true, Ordering::SeqCst);
        if self.opened.load(Ordering::SeqCst) {
            let _ = self.visitor_socket.shutdown(std::net::Shutdown::Both);
        }
        let _ = self.sender.send(PendingEvent::Error(reason.to_owned()));
    }
}

enum PendingEvent {
    Buffered { head: ResponseHead, body: Vec<u8> },
    Open { head: ResponseHead },
    Chunk(Vec<u8>),
    End(Option<String>),
    Error(String),
}

enum FrameSend {
    Ok,
    TooLarge,
    Congested,
    Closed,
}

struct OutboundState {
    queued: usize,
    forced: usize,
    sender: Option<Sender<Vec<u8>>>,
}

struct Outbound {
    stream: TcpStream,
    max_queued: usize,
    forced_reserve: usize,
    state: Mutex<OutboundState>,
    closed: AtomicBool,
    closing: AtomicBool,
}

impl Outbound {
    fn new(stream: TcpStream, limits: &Limits) -> (Arc<Self>, Receiver<Vec<u8>>) {
        let (sender, receiver) = mpsc::channel();
        (
            Arc::new(Self {
                stream,
                max_queued: limits.outbound_buffer_limit,
                forced_reserve: limits.forced_control_reserve_bytes,
                state: Mutex::new(OutboundState {
                    queued: 0,
                    forced: 0,
                    sender: Some(sender),
                }),
                closed: AtomicBool::new(false),
                closing: AtomicBool::new(false),
            }),
            receiver,
        )
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    fn queued(&self) -> usize {
        lock(&self.state).queued
    }

    fn start_writer(
        self: &Arc<Self>,
        receiver: Receiver<Vec<u8>>,
        writer: WsWriter,
        ping: Option<Duration>,
    ) -> Option<JoinHandle<()>> {
        let outbound = Arc::clone(self);
        let result = thread::Builder::new()
            .name("relay-writer".to_owned())
            .spawn(move || {
                let tick = ping.filter(|interval| !interval.is_zero());
                let mut writer = writer;
                loop {
                    match receiver.recv_timeout(tick.unwrap_or(Duration::from_secs(3600))) {
                        Ok(bytes) => {
                            let length = bytes.len();
                            if writer.write_raw(&bytes).is_err() {
                                outbound.mark_closed();
                                break;
                            }
                            outbound.on_written(length);
                            if outbound.is_closed() && outbound.queued() == 0 {
                                break;
                            }
                        }
                        Err(RecvTimeoutError::Timeout) => {
                            if outbound.is_closed() {
                                break;
                            }
                            if tick.is_some() && writer.ping(&[]).is_err() {
                                outbound.mark_closed();
                                break;
                            }
                        }
                        Err(RecvTimeoutError::Disconnected) => break,
                    }
                }
                writer.shutdown();
            });
        if result.is_err() {
            self.mark_closed();
        }
        result.ok()
    }

    fn send_raw(&self, bytes: Vec<u8>, forced: bool) -> FrameSend {
        self.enqueue(bytes, forced, false)
    }

    fn enqueue(&self, bytes: Vec<u8>, forced: bool, allow_closing: bool) -> FrameSend {
        if self.is_closed() || (!allow_closing && self.closing.load(Ordering::SeqCst)) {
            return FrameSend::Closed;
        }
        let length = bytes.len();
        let send_failed = {
            let mut state = lock(&self.state);
            if state.sender.is_none() {
                return FrameSend::Closed;
            }
            if forced {
                if state.forced.saturating_add(length) > self.forced_reserve
                    || state.queued.saturating_add(length)
                        > self.max_queued.saturating_add(self.forced_reserve)
                {
                    return FrameSend::Congested;
                }
                state.forced += length;
            } else if state.queued.saturating_add(length) > self.max_queued {
                return FrameSend::Congested;
            }
            state.queued += length;
            // Send under the lock so a concurrent close/finish cannot drop the
            // sender between the admission check and the enqueue, which could
            // deliver data after the Close frame.
            match state.sender.as_ref() {
                Some(sender) => sender.send(bytes).is_err(),
                None => true,
            }
        };
        if send_failed {
            self.mark_closed();
            return FrameSend::Closed;
        }
        FrameSend::Ok
    }

    fn send_value(&self, value: &Value, limits: &Limits, forced: bool) -> FrameSend {
        let Ok(text) = serde_json::to_string(value) else {
            return FrameSend::Closed;
        };
        if text.len() > limits.control_frame_limit {
            return FrameSend::TooLarge;
        }
        self.send_raw(ws::encode_frame(ws::OP_TEXT, text.as_bytes()), forced)
    }

    fn send_control(&self, opcode: u8, payload: &[u8], forced: bool) -> FrameSend {
        self.send_raw(ws::encode_frame(opcode, payload), forced)
    }

    fn send_binary(&self, payload: &[u8], forced: bool) -> FrameSend {
        self.send_raw(ws::encode_frame(ws::OP_BINARY, payload), forced)
    }

    fn close(&self, code: Option<u16>, reason: &str) {
        if self.closing.swap(true, Ordering::SeqCst) {
            return;
        }
        let _ = self.enqueue(ws::encode_close(code, reason), true, true);
        self.closed.store(true, Ordering::SeqCst);
        // Drop the sender so the writer drains the queued Close and then
        // shuts the write side; do not cut the stream before it is written.
        self.finish();
    }

    fn finish(&self) {
        let sender = lock(&self.state).sender.take();
        drop(sender);
    }

    fn mark_closed(&self) {
        self.closing.store(true, Ordering::SeqCst);
        self.closed.store(true, Ordering::SeqCst);
        let sender = lock(&self.state).sender.take();
        drop(sender);
        let _ = self.stream.shutdown(std::net::Shutdown::Both);
    }

    fn on_written(&self, length: usize) {
        let mut state = lock(&self.state);
        state.queued = state.queued.saturating_sub(length);
        if state.queued == 0 {
            state.forced = 0;
        }
    }
}

fn handle_connection(shared: Arc<Shared>, stream: TcpStream, wake: &TcpStream) {
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_read_timeout(Some(Duration::from_secs(60)));
    let mut stream = stream;
    let head = {
        let Ok(mut reader) = InterruptibleReader::new(&mut stream, wake, &shared.shutdown) else {
            return;
        };
        http::read_request_head(&mut reader)
    };
    let (request, leftover) = match head {
        Ok(Some(parsed)) => parsed,
        Ok(None) => return,
        Err(ReadError::HeadTooLarge) => {
            let _ = http::write_simple(&mut stream, 431, "request head too large");
            return;
        }
        Err(_) => {
            let _ = http::write_simple(&mut stream, 400, "bad request");
            return;
        }
    };
    let is_upgrade = ws::is_websocket_upgrade(&request.headers);
    if is_upgrade {
        if request.version != "HTTP/1.1" {
            let _ = http::write_simple(&mut stream, 400, "websocket requires HTTP/1.1");
            return;
        }
        let upgrade_key = request.headers.get("sec-websocket-key").cloned();
        let Some(key) = upgrade_key.filter(|key| ws::valid_key(key)) else {
            let _ = http::write_simple(&mut stream, 400, "bad websocket handshake");
            return;
        };
        if request
            .headers
            .get("sec-websocket-version")
            .map(String::as_str)
            != Some("13")
        {
            let _ = http::write_simple(&mut stream, 426, "upgrade required");
            return;
        }
        let path = request.target.split('?').next().unwrap_or("/").to_owned();
        let forward_hostname = request
            .headers
            .get("host")
            .is_some_and(|authority| shared.is_forward_hostname(authority));
        if path == "/host" && !forward_hostname {
            handle_host_control(shared, stream, leftover, &key);
            return;
        }
        let Some(dispatch) = resolve_dispatch(&shared, &request) else {
            let _ = http::write_simple(&mut stream, 404, "not found");
            return;
        };
        let Some(host) = shared.live_host(&dispatch.server_id) else {
            let _ = http::write_simple(&mut stream, 502, "server offline");
            return;
        };
        // A browser always sends Origin on an upgrade, and on a forward child
        // origin it must be that exact origin. Non-browser clients that omit
        // Origin stay allowed, matching relayServerListen.ts.
        if let Some(forward) = &dispatch.forward
            && request
                .headers
                .get("origin")
                .is_some_and(|origin| origin != &forward.origin)
        {
            let _ = http::write_simple(&mut stream, 403, "forbidden origin");
            return;
        }
        let target = visitor_target(&request.target, &dispatch.path);
        handle_visitor_ws(
            shared,
            stream,
            leftover,
            &key,
            &request,
            host,
            dispatch.server_id,
            target,
            dispatch.forward,
        );
        return;
    }

    let path = request.target.split('?').next().unwrap_or("/");
    let forward_hostname = request
        .headers
        .get("host")
        .is_some_and(|authority| shared.is_forward_hostname(authority));
    if path == "/healthz" && !forward_hostname {
        let _ = http::write_simple(&mut stream, 200, "ok");
        return;
    }
    let Some(dispatch) = resolve_dispatch(&shared, &request) else {
        let _ = http::write_simple(&mut stream, 404, "not found");
        return;
    };
    let Some(host) = shared.live_host(&dispatch.server_id) else {
        let _ = http::write_simple(&mut stream, 502, "server offline");
        return;
    };
    handle_visitor_http(
        shared,
        stream,
        request,
        leftover,
        host,
        dispatch.server_id,
        dispatch.path,
        dispatch.forward,
        wake,
    );
}

struct Dispatch {
    server_id: String,
    path: String,
    forward: Option<ForwardContext>,
}

/// Child hostnames select an authenticated owner and forward. All other
/// requests require the explicit API prefix; cookies never select a host.
fn resolve_dispatch(shared: &Shared, request: &RequestHead) -> Option<Dispatch> {
    let authority = request
        .headers
        .get("host")
        .map(String::as_str)
        .unwrap_or_default();
    if shared.is_forward_hostname(authority) {
        let policy = shared.forward_policy.as_ref()?;
        let identity = policy.resolve_authority(authority)?;
        let server_id = lock(&shared.state)
            .forward_owners
            .get(&identity.owner_id)
            .cloned()?;
        shared.live_host(&server_id)?;
        let origin = policy.origin_for(&identity.owner_id, &identity.forward_id)?;
        return Some(Dispatch {
            server_id,
            path: request.target.split('?').next().unwrap_or("/").to_owned(),
            forward: Some(ForwardContext {
                forward_id: identity.forward_id,
                origin,
            }),
        });
    }
    let (server_id, dispatch_path) = http::parse_visitor_path(&request.target)?;
    Some(Dispatch {
        server_id,
        path: dispatch_path,
        forward: None,
    })
}

fn deadline_after(timeout: Duration) -> Instant {
    if timeout.is_zero() {
        Instant::now() + Duration::from_secs(365 * 24 * 60 * 60)
    } else {
        Instant::now() + timeout
    }
}

fn visitor_target(target: &str, dispatch_path: &str) -> String {
    match target.split_once('?') {
        Some((_, query)) => format!("{dispatch_path}?{query}"),
        None => dispatch_path.to_owned(),
    }
}

fn handle_host_control(shared: Arc<Shared>, mut stream: TcpStream, leftover: Vec<u8>, key: &str) {
    if stream
        .write_all(ws::handshake_response(key).as_bytes())
        .is_err()
    {
        return;
    }
    let _ = stream.flush();
    let (Ok(outbound_stream), Ok(writer_stream)) = (stream.try_clone(), stream.try_clone()) else {
        return;
    };
    let limits = shared.config.limits;
    let (outbound, receiver) = Outbound::new(outbound_stream, &limits);
    let heartbeat =
        (!shared.config.timeouts.heartbeat.is_zero()).then_some(shared.config.timeouts.heartbeat);
    let writer_handle = outbound.start_writer(receiver, WsWriter::new(writer_stream), heartbeat);
    let mut reader = WsReader::new(stream, leftover);
    let mut registered: Option<String> = None;
    let registration_deadline = Instant::now() + shared.config.timeouts.host_registration;
    let mut last_pong = Instant::now();
    loop {
        if shared.is_shutdown() || outbound.is_closed() {
            break;
        }
        match reader.read_message(
            Duration::from_millis(250),
            shared.config.limits.control_frame_limit,
            &shared.shutdown,
        ) {
            ReadOutcome::Timeout => {
                let now = Instant::now();
                if registered.is_none()
                    && !shared.config.timeouts.host_registration.is_zero()
                    && now >= registration_deadline
                {
                    outbound.close(Some(1008), "host must register first");
                    break;
                }
                if registered.is_some()
                    && !shared.config.timeouts.heartbeat.is_zero()
                    && now.duration_since(last_pong) > shared.config.timeouts.heartbeat * 2
                {
                    outbound.close(Some(1001), "heartbeat timeout");
                    break;
                }
            }
            ReadOutcome::Closed => break,
            ReadOutcome::ProtocolError(code) => {
                outbound.close(Some(code), "");
                break;
            }
            ReadOutcome::Message(Message::Close(code, reason)) => {
                outbound.close(code, &reason);
                break;
            }
            ReadOutcome::Message(Message::Ping(payload)) => {
                let _ = outbound.send_control(ws::OP_PONG, &payload, true);
            }
            ReadOutcome::Message(Message::Pong) => {
                last_pong = Instant::now();
            }
            ReadOutcome::Message(Message::Text(text)) => {
                if let Some(server_id) = registered.as_deref() {
                    if !shared.is_current_host(server_id, &outbound) {
                        break;
                    }
                    dispatch_host_text(&shared, server_id, &outbound, &text);
                    continue;
                }
                let Ok(value) = serde_json::from_str::<Value>(&text) else {
                    continue;
                };
                let Some(register) = protocol::parse_register(&value) else {
                    // Invalid/unknown first frames are ignored, like safeParse;
                    // the registration deadline still governs the connection.
                    continue;
                };
                match shared.register_host(&outbound, &register) {
                    Ok(server_id) => {
                        registered = Some(server_id);
                        last_pong = Instant::now();
                    }
                    Err(reason) => {
                        outbound.close(Some(reason.code), reason.reason);
                        break;
                    }
                }
            }
            ReadOutcome::Message(Message::Binary(bytes)) => {
                let Some(server_id) = registered.as_deref() else {
                    outbound.close(Some(1008), "host must register first");
                    break;
                };
                if !shared.is_current_host(server_id, &outbound) {
                    break;
                }
                let Some((id, payload)) = protocol::decode_binary_envelope(&bytes) else {
                    continue;
                };
                forward_host_ws_data(&shared, server_id, &outbound, &id, None, Some(&payload));
            }
        }
    }
    if let Some(server_id) = registered {
        shared.retire_host_if_current(&server_id, &outbound);
        shared.touch_secret_binding(&server_id);
    }
    outbound.finish();
    if let Some(handle) = writer_handle {
        let _ = handle.join();
    }
}

fn dispatch_host_text(shared: &Arc<Shared>, server_id: &str, outbound: &Arc<Outbound>, text: &str) {
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return;
    };
    let Some(frame) = protocol::parse_host_frame(&value) else {
        return;
    };
    match frame {
        HostFrame::Response { id, head, body } => {
            let Some(decoded) = crate::base64::decode(&body) else {
                return;
            };
            if decoded.len() > shared.config.limits.max_body_bytes {
                if let Some(pending) = shared.take_pending(server_id, &id) {
                    pending.abort("response too large for the relay link");
                }
                return;
            }
            if let Some(pending) = shared.take_pending(server_id, &id) {
                if pending.opened.load(Ordering::SeqCst) {
                    pending.abort("relay error");
                } else {
                    let _ = pending.sender.send(PendingEvent::Buffered {
                        head,
                        body: decoded,
                    });
                }
            }
        }
        HostFrame::RequestError { id, message } => {
            if let Some(pending) = shared.take_pending(server_id, &id) {
                pending.abort(&message);
            }
        }
        HostFrame::Open { id, head } => {
            if let Some(pending) = shared.pending_for(server_id, &id)
                && !pending.opened.swap(true, Ordering::SeqCst)
            {
                if pending.ended.load(Ordering::SeqCst) {
                    let _ = pending.visitor_socket.shutdown(std::net::Shutdown::Both);
                } else {
                    let _ = pending.sender.send(PendingEvent::Open { head });
                }
            }
        }
        HostFrame::Chunk { id, body } => {
            let Some(pending) = shared.pending_for(server_id, &id) else {
                return;
            };
            if !pending.opened.load(Ordering::SeqCst) || pending.ended.load(Ordering::SeqCst) {
                return;
            }
            let Some(decoded) = crate::base64::decode(&body) else {
                return;
            };
            let queued = pending
                .stream_queued
                .fetch_add(decoded.len(), Ordering::SeqCst)
                .saturating_add(decoded.len());
            if queued > RELAY_STREAM_MAX_BUFFERED_BYTES {
                if shared.remove_pending(&id).is_some() {
                    let _ =
                        shared.send_forced(server_id, outbound, protocol::req_cancel_frame(&id));
                }
                pending.abort("relay error");
                return;
            }
            let _ = pending.sender.send(PendingEvent::Chunk(decoded));
        }
        HostFrame::End { id, error } => {
            if let Some(pending) = shared.pending_for(server_id, &id)
                && !pending.ended.swap(true, Ordering::SeqCst)
            {
                // Keep the request admitted until the visitor writer drains.
                // A disconnect must still be able to interrupt a blocked write.
                if !pending.opened.load(Ordering::SeqCst) || error.is_some() {
                    pending.abort("relay error");
                } else {
                    let _ = pending.sender.send(PendingEvent::End(None));
                }
            }
        }
        HostFrame::WsData { id, data } => {
            forward_host_ws_data(shared, server_id, outbound, &id, Some(&data), None);
        }
        HostFrame::WsClose { id, reason } => {
            let Some(visitor) = shared.take_visitor_for_host(server_id, outbound, &id) else {
                return;
            };
            if reason.as_deref() == Some(RELAY_WS_PAYLOAD_TOO_LARGE_REASON) {
                visitor
                    .outbound
                    .close(Some(1009), RELAY_WS_PAYLOAD_TOO_LARGE_REASON);
            } else {
                visitor.outbound.close(None, "");
            }
        }
    }
}

impl Shared {
    fn send_forced(&self, server_id: &str, outbound: &Arc<Outbound>, frame: Value) -> FrameSend {
        if !self.is_current_host(server_id, outbound) {
            return FrameSend::Closed;
        }
        outbound.send_value(&frame, &self.config.limits, true)
    }
}

fn forward_host_ws_data(
    shared: &Arc<Shared>,
    server_id: &str,
    outbound: &Arc<Outbound>,
    id: &str,
    text: Option<&str>,
    binary: Option<&[u8]>,
) {
    let Some(visitor) = shared.visitor_for(server_id, id) else {
        return;
    };
    let result = match (text, binary) {
        (Some(text), _) => visitor
            .outbound
            .send_raw(ws::encode_frame(ws::OP_TEXT, text.as_bytes()), false),
        (None, Some(bytes)) => visitor.outbound.send_binary(bytes, false),
        (None, None) => return,
    };
    if matches!(result, FrameSend::Closed | FrameSend::Congested)
        && shared.remove_visitor(id).is_some()
    {
        let _ = shared.send_forced(server_id, outbound, protocol::ws_close_frame(id, None));
        visitor.outbound.close(Some(1013), "relay link congestion");
    }
}

/// Removing threads stops their providers and can delete worktrees, far past
/// the ordinary request deadline. Mirrored by the host's relay adapter.
const THREAD_REMOVAL_TIMEOUT: Duration = Duration::from_secs(5 * 60);

fn is_thread_removal(method: &str, path: &str, body: &[u8]) -> bool {
    if method != "POST" || body.len() > 1024 * 1024 {
        return false;
    }
    let mut path = path.split_once('?').map_or(path, |(path, _)| path);
    if let Some(rest) = path.strip_prefix("/api/environments/") {
        match rest.split_once("/proxy") {
            Some((id, child)) if !id.contains('/') => path = child,
            _ => return false,
        }
    }
    path.strip_prefix("/api/threads/")
        .and_then(|rest| rest.strip_suffix("/command"))
        .is_some_and(|thread| !thread.is_empty() && !thread.contains('/'))
        && serde_json::from_slice::<serde_json::Value>(body).is_ok_and(|command| {
            matches!(
                command["kind"].as_str(),
                Some("archive" | "delete" | "delete-worktree-group" | "remove-threads")
            )
        })
}

#[allow(clippy::too_many_arguments)]
fn handle_visitor_http(
    shared: Arc<Shared>,
    mut stream: TcpStream,
    request: RequestHead,
    leftover: Vec<u8>,
    host: Arc<HostLink>,
    server_id: String,
    dispatch_path: String,
    forward: Option<ForwardContext>,
    wake: &TcpStream,
) {
    let limits = shared.config.limits;
    let max_body = limits.max_body_bytes;
    if request.expect_continue {
        let _ = stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n");
    }
    let body = {
        let Ok(mut reader) = InterruptibleReader::new(&mut stream, wake, &shared.shutdown) else {
            return;
        };
        BodyReader::new(&mut reader, leftover, max_body)
            .read_body(request.content_length, request.chunked)
    };
    let body = match body {
        Ok(body) => body,
        Err(ReadError::BodyTooLarge) => {
            let _ = http::write_simple(&mut stream, 413, "request too large");
            return;
        }
        Err(_) => {
            let _ = http::write_simple(&mut stream, 400, "bad request");
            return;
        }
    };
    let client_id = shared.visitor_client_id(&stream);
    if shared.pending_count_for_client(&client_id) >= shared.config.max_pending_per_client
        || shared.pending_total() >= shared.config.max_pending_total
    {
        let _ = http::write_simple(&mut stream, 429, "relay admission limit");
        return;
    }
    let mut headers = request.headers.clone();
    if let Some(cookie) = headers.get("cookie") {
        match http::strip_cookie_crumb(cookie, RELAY_ROUTING_COOKIE_NAME) {
            Some(stripped) => {
                headers.insert("cookie".to_owned(), stripped);
            }
            None => {
                headers.remove("cookie");
            }
        }
    }
    let path = visitor_target(&request.target, &dispatch_path);
    let mut timeout = shared.config.timeouts.request;
    // Zero means no deadline at all.
    if forward.is_none() && !timeout.is_zero() && is_thread_removal(&request.method, &path, &body) {
        timeout = timeout.max(THREAD_REMOVAL_TIMEOUT);
    }
    let id = ids::uuid_v4();
    let frame = protocol::request_frame(
        &id,
        &request.method,
        &path,
        &headers,
        &client_id,
        &body,
        forward.as_ref(),
    );
    if serde_json::to_string(&frame)
        .map(|text| text.len() > limits.control_frame_limit)
        .unwrap_or(true)
    {
        let _ = http::write_simple(&mut stream, 413, "request too large for the relay link");
        return;
    }
    let Ok(visitor_socket) = stream.try_clone() else {
        let _ = http::write_simple(&mut stream, 502, "relay error");
        return;
    };
    let (sender, receiver) = mpsc::channel();
    let pending = Arc::new(PendingRequest {
        server_id: server_id.clone(),
        client_id,
        opened: AtomicBool::new(false),
        ended: AtomicBool::new(false),
        aborted: AtomicBool::new(false),
        stream_queued: AtomicUsize::new(0),
        visitor_socket,
        sender,
    });
    match shared.enqueue_pending(&host, &id, &pending, &frame) {
        FrameSend::Ok => {}
        FrameSend::TooLarge => {
            shared.remove_pending(&id);
            let _ = http::write_simple(&mut stream, 413, "request too large for the relay link");
            return;
        }
        FrameSend::Congested | FrameSend::Closed => {
            shared.remove_pending(&id);
            let _ = http::write_simple(&mut stream, 502, "server offline");
            return;
        }
    }
    pump_pending_response(
        &shared,
        &mut stream,
        &host,
        &server_id,
        &id,
        &pending,
        receiver,
        timeout,
    );
    shared.remove_pending(&id);
}

struct PendingWriter<'a> {
    stream: &'a mut TcpStream,
    pending: &'a PendingRequest,
    deadline: Instant,
}

impl<'a> PendingWriter<'a> {
    fn new(
        stream: &'a mut TcpStream,
        pending: &'a PendingRequest,
        deadline: Instant,
    ) -> io::Result<Self> {
        stream.set_nonblocking(true)?;
        Ok(Self {
            stream,
            pending,
            deadline,
        })
    }
}

impl Drop for PendingWriter<'_> {
    fn drop(&mut self) {
        let _ = self.stream.set_nonblocking(false);
    }
}

fn wait_writable(stream: &TcpStream, timeout: Duration) -> io::Result<()> {
    let millis = timeout.as_millis().clamp(1, i32::MAX as u128) as i32;
    #[cfg(windows)]
    let result = {
        use std::os::windows::io::AsRawSocket;
        use windows_sys::Win32::Networking::WinSock::{POLLWRNORM, WSAPOLLFD, WSAPoll};
        let mut fd = WSAPOLLFD {
            fd: stream.as_raw_socket() as usize,
            events: POLLWRNORM,
            revents: 0,
        };
        // SAFETY: fd points to one live socket descriptor for this call.
        #[allow(unsafe_code)]
        unsafe {
            WSAPoll(&mut fd, 1, millis)
        }
    };
    #[cfg(unix)]
    let result = {
        use std::os::fd::AsRawFd;
        let mut fd = libc::pollfd {
            fd: stream.as_raw_fd(),
            events: libc::POLLOUT,
            revents: 0,
        };
        // SAFETY: fd points to one live socket descriptor for this call.
        #[allow(unsafe_code)]
        unsafe {
            libc::poll(&mut fd, 1, millis)
        }
    };
    #[cfg(not(any(windows, unix)))]
    let result = {
        let _ = (stream, millis);
        return Err(io::ErrorKind::Unsupported.into());
    };
    if result < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

impl Write for PendingWriter<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        loop {
            if self.pending.aborted.load(Ordering::SeqCst) {
                return Err(io::ErrorKind::ConnectionAborted.into());
            }
            let remaining = self
                .deadline
                .checked_duration_since(Instant::now())
                .ok_or(io::ErrorKind::TimedOut)?;
            match self.stream.write(bytes) {
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    // Socket readiness handles normal progress. The bounded
                    // wait also observes cancellation on Windows, where
                    // shutdown need not wake a blocked send immediately.
                    wait_writable(self.stream, remaining.min(Duration::from_millis(100)))?;
                }
                result => return result,
            }
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        self.stream.flush()
    }
}

#[allow(clippy::too_many_arguments)]
fn pump_pending_response(
    shared: &Arc<Shared>,
    stream: &mut TcpStream,
    host: &Arc<HostLink>,
    server_id: &str,
    id: &str,
    pending: &Arc<PendingRequest>,
    receiver: Receiver<PendingEvent>,
    timeout: Duration,
) {
    let mut deadline = deadline_after(timeout);
    let mut opened = false;
    loop {
        if shared.is_shutdown() {
            if opened {
                let _ = stream.shutdown(std::net::Shutdown::Both);
            }
            return;
        }
        // A vanished visitor must cancel the host's local work immediately
        // instead of leaving it running until the request deadline.
        if visitor_disconnected(stream) {
            if shared.remove_pending(id).is_some() {
                let _ =
                    shared.send_forced(server_id, &host.outbound, protocol::req_cancel_frame(id));
            }
            return;
        }
        let now = Instant::now();
        if now >= deadline {
            shared.remove_pending(id);
            let _ = shared.send_forced(server_id, &host.outbound, protocol::req_cancel_frame(id));
            if opened {
                let _ = stream.shutdown(std::net::Shutdown::Both);
            } else {
                let _ = http::write_simple(stream, 502, "Relay request timed out.");
            }
            return;
        }
        let wait = (deadline - now).min(Duration::from_millis(100));
        match receiver.recv_timeout(wait) {
            Ok(PendingEvent::Buffered { head, body }) => {
                if opened {
                    let _ = stream.shutdown(std::net::Shutdown::Both);
                    return;
                }
                let ResponseHead {
                    status,
                    headers,
                    set_cookies,
                } = head;
                let _ = http::write_response(stream, status, &headers, &set_cookies, &body);
                return;
            }
            Ok(PendingEvent::Open { head }) => {
                opened = true;
                let ResponseHead {
                    status,
                    headers,
                    set_cookies,
                } = head;
                if PendingWriter::new(stream, pending, deadline)
                    .and_then(|mut writer| {
                        http::write_stream_head(&mut writer, status, &headers, &set_cookies)
                    })
                    .is_err()
                {
                    if shared.remove_pending(id).is_some() {
                        let _ = shared.send_forced(
                            server_id,
                            &host.outbound,
                            protocol::req_cancel_frame(id),
                        );
                    }
                    return;
                }
                deadline = deadline_after(timeout);
            }
            Ok(PendingEvent::Chunk(chunk)) => {
                pending
                    .stream_queued
                    .fetch_sub(chunk.len(), Ordering::SeqCst);
                if !opened {
                    continue;
                }
                if PendingWriter::new(stream, pending, deadline)
                    .and_then(|mut writer| http::write_chunk(&mut writer, &chunk))
                    .is_err()
                {
                    shared.remove_pending(id);
                    let _ = shared.send_forced(
                        server_id,
                        &host.outbound,
                        protocol::req_cancel_frame(id),
                    );
                    return;
                }
                deadline = deadline_after(timeout);
            }
            Ok(PendingEvent::End(error)) => {
                if !opened {
                    let _ = http::write_simple(stream, 502, "relay error");
                } else if error.is_some() {
                    let _ = stream.shutdown(std::net::Shutdown::Both);
                } else {
                    let _ = PendingWriter::new(stream, pending, deadline)
                        .and_then(|mut writer| http::write_stream_end(&mut writer));
                }
                return;
            }
            Ok(PendingEvent::Error(message)) => {
                if opened {
                    let _ = stream.shutdown(std::net::Shutdown::Both);
                } else {
                    let text = if SAFE_502_TEXTS.contains(&message.as_str()) {
                        message.as_str()
                    } else {
                        "relay error"
                    };
                    let _ = http::write_simple(stream, 502, text);
                }
                return;
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => {
                if opened {
                    let _ = stream.shutdown(std::net::Shutdown::Both);
                } else {
                    let _ = http::write_simple(stream, 502, "relay error");
                }
                return;
            }
        }
    }
}

/// True once the visitor's TCP connection is gone. A non-blocking `peek`
/// observes EOF/reset without consuming pipelined bytes; blocking mode is
/// restored before any response write or timed wait.
fn visitor_disconnected(stream: &mut TcpStream) -> bool {
    if stream.set_nonblocking(true).is_err() {
        return false;
    }
    let mut byte = [0u8; 1];
    let result = stream.peek(&mut byte);
    let _ = stream.set_nonblocking(false);
    match result {
        Ok(0) => true,
        Ok(_) => false,
        Err(error) => !matches!(
            error.kind(),
            io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted | io::ErrorKind::TimedOut
        ),
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_visitor_ws(
    shared: Arc<Shared>,
    mut stream: TcpStream,
    leftover: Vec<u8>,
    key: &str,
    request: &RequestHead,
    host: Arc<HostLink>,
    server_id: String,
    target: String,
    forward: Option<ForwardContext>,
) {
    if stream
        .write_all(ws::handshake_response(key).as_bytes())
        .is_err()
    {
        return;
    }
    let _ = stream.flush();
    let (Ok(outbound_stream), Ok(writer_stream)) = (stream.try_clone(), stream.try_clone()) else {
        return;
    };
    let limits = shared.config.limits;
    let (outbound, receiver) = Outbound::new(outbound_stream, &limits);
    let heartbeat =
        (!shared.config.timeouts.heartbeat.is_zero()).then_some(shared.config.timeouts.heartbeat);
    let writer_handle = outbound.start_writer(receiver, WsWriter::new(writer_stream), heartbeat);
    let client_id = shared.visitor_client_id(&stream);
    if shared.channel_count_for_client(&client_id) >= shared.config.max_channels_per_client {
        outbound.close(Some(1013), "relay admission limit");
        outbound.finish();
        if let Some(handle) = writer_handle {
            let _ = handle.join();
        }
        return;
    }
    let id = ids::uuid_v4();
    let cookie = request
        .headers
        .get("cookie")
        .and_then(|cookie| http::strip_cookie_crumb(cookie, RELAY_ROUTING_COOKIE_NAME));
    let visitor = Arc::new(VisitorLink {
        server_id: server_id.clone(),
        client_id,
        outbound: Arc::clone(&outbound),
    });

    let open = protocol::ws_open_frame(
        &id,
        &target,
        &visitor.client_id,
        forward.as_ref(),
        cookie.as_deref(),
    );
    if !matches!(
        shared.enqueue_visitor(&host, &id, &visitor, &open),
        FrameSend::Ok
    ) {
        shared.remove_visitor(&id);
        outbound.close(Some(1012), "server offline");
        outbound.finish();
        if let Some(handle) = writer_handle {
            let _ = handle.join();
        }
        return;
    }
    let mut reader = WsReader::new(stream, leftover);
    let mut last_pong = Instant::now();
    loop {
        if shared.is_shutdown() || outbound.is_closed() {
            break;
        }
        match reader.read_message(
            Duration::from_millis(250),
            shared.config.limits.control_frame_limit,
            &shared.shutdown,
        ) {
            ReadOutcome::Timeout => {
                if !shared.config.timeouts.heartbeat.is_zero()
                    && last_pong.elapsed() > shared.config.timeouts.heartbeat * 2
                {
                    outbound.close(Some(1001), "heartbeat timeout");
                    break;
                }
            }
            ReadOutcome::Closed => break,
            ReadOutcome::ProtocolError(code) => {
                outbound.close(Some(code), "");
                break;
            }
            ReadOutcome::Message(Message::Close(code, reason)) => {
                outbound.close(code, &reason);
                break;
            }
            ReadOutcome::Message(Message::Ping(payload)) => {
                let _ = outbound.send_control(ws::OP_PONG, &payload, true);
            }
            ReadOutcome::Message(Message::Pong) => {
                last_pong = Instant::now();
            }
            ReadOutcome::Message(Message::Text(text)) => {
                let frame = json!({"t": "ws-data", "id": id, "data": text});
                let too_large = serde_json::to_string(&frame)
                    .map(|framed| framed.len() > limits.control_frame_limit)
                    .unwrap_or(true);
                if too_large {
                    reject_oversize_visitor(&shared, &host, &server_id, &id, &outbound);
                    break;
                }
                if !forward_channel_frame(&shared, &host, &id, &frame) {
                    outbound.close(Some(1013), "relay link congestion");
                    break;
                }
            }
            ReadOutcome::Message(Message::Binary(bytes)) => {
                if bytes.len() > limits.binary_message_limit {
                    reject_oversize_visitor(&shared, &host, &server_id, &id, &outbound);
                    break;
                }
                let Some(envelope) = protocol::encode_binary_envelope(&id, &bytes) else {
                    outbound.close(Some(1013), "relay link congestion");
                    break;
                };
                // The envelope is the payload of a binary control-socket
                // message, not the WebSocket framing itself.
                if !forward_channel_bytes(
                    &shared,
                    &host,
                    &id,
                    ws::encode_frame(ws::OP_BINARY, &envelope),
                ) {
                    outbound.close(Some(1013), "relay link congestion");
                    break;
                }
            }
        }
    }
    if shared.remove_visitor_if_current(&id, &visitor) {
        let _ = shared.send_forced(
            &server_id,
            &host.outbound,
            protocol::ws_close_frame(&id, None),
        );
    }
    outbound.finish();
    if let Some(handle) = writer_handle {
        let _ = handle.join();
    }
}

fn reject_oversize_visitor(
    shared: &Arc<Shared>,
    host: &Arc<HostLink>,
    server_id: &str,
    id: &str,
    outbound: &Arc<Outbound>,
) {
    if shared.remove_visitor(id).is_some() {
        let _ = shared.send_forced(
            server_id,
            &host.outbound,
            protocol::ws_close_frame(id, Some(RELAY_WS_PAYLOAD_TOO_LARGE_REASON)),
        );
    }
    outbound.close(Some(1009), RELAY_WS_PAYLOAD_TOO_LARGE_REASON);
}

/// Forward one visitor channel frame onto the shared host control socket with
/// per-channel accounting. Congestion evicts the worst contributing channel
/// instead of killing the control socket.
fn forward_channel_frame(
    shared: &Arc<Shared>,
    host: &Arc<HostLink>,
    id: &str,
    frame: &Value,
) -> bool {
    let Ok(text) = serde_json::to_string(frame) else {
        return false;
    };
    forward_channel_bytes(
        shared,
        host,
        id,
        ws::encode_frame(ws::OP_TEXT, text.as_bytes()),
    )
}

fn forward_channel_bytes(
    shared: &Arc<Shared>,
    host: &Arc<HostLink>,
    id: &str,
    bytes: Vec<u8>,
) -> bool {
    let length = bytes.len();
    match host.outbound.send_raw(bytes, false) {
        FrameSend::Ok => {
            let mut channel_bytes = lock(&host.channel_bytes);
            if host.outbound.queued() == 0 {
                channel_bytes.clear();
            }
            let entry = channel_bytes.entry(id.to_owned()).or_insert(0);
            *entry = entry.saturating_add(length);
            true
        }
        FrameSend::Congested => {
            let worst = {
                let channel_bytes = lock(&host.channel_bytes);
                channel_bytes
                    .iter()
                    .max_by_key(|(_, bytes)| **bytes)
                    .map(|(channel, _)| channel.clone())
                    .unwrap_or_else(|| id.to_owned())
            };
            evict_channel(shared, host, &worst);
            if worst != id {
                evict_channel(shared, host, id);
            }
            false
        }
        FrameSend::TooLarge | FrameSend::Closed => false,
    }
}

fn evict_channel(shared: &Arc<Shared>, host: &Arc<HostLink>, id: &str) {
    let visitor = shared.remove_visitor(id);
    lock(&host.channel_bytes).remove(id);
    if let Some(visitor) = visitor {
        let _ = shared.send_forced(
            &host.server_id,
            &host.outbound,
            protocol::ws_close_frame(id, Some("relay link congestion")),
        );
        visitor.outbound.close(Some(1013), "relay link congestion");
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use std::net::{IpAddr, Ipv6Addr};

    #[test]
    fn idle_listener_and_unfinished_request_shutdown_promptly() {
        for host in ["127.0.0.1", "0.0.0.0", "::1", "::"] {
            for connect in [false, true] {
                if host.contains(':') && TcpListener::bind((host, 0)).is_err() {
                    continue;
                }
                let config = RelayConfig {
                    host: host.to_owned(),
                    port: 0,
                    ..RelayConfig::default()
                };
                let relay = Relay::start(config).expect("bind relay");
                let address = relay.local_addr();
                let address = if address.ip().is_unspecified() {
                    let ip = match address {
                        SocketAddr::V4(_) => IpAddr::V4(Ipv4Addr::LOCALHOST),
                        SocketAddr::V6(_) => IpAddr::V6(Ipv6Addr::LOCALHOST),
                    };
                    SocketAddr::new(ip, address.port())
                } else {
                    address
                };
                let _client = connect.then(|| TcpStream::connect(address).expect("connect"));
                let (done, completion) = mpsc::channel();
                thread::spawn(move || {
                    relay.shutdown();
                    let _ = done.send(());
                });
                completion
                    .recv_timeout(Duration::from_secs(3))
                    .expect("relay shutdown must wake the listener and close incomplete requests");
            }
        }
    }

    #[test]
    fn shutdown_interrupts_a_partial_websocket_frame() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let client = TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
        let (stream, _) = listener.accept().expect("accept");
        let shutdown = Arc::new(AtomicBool::new(false));
        let worker_shutdown = Arc::clone(&shutdown);
        let (started, ready) = mpsc::channel();
        let (done, completion) = mpsc::channel();
        let worker = thread::spawn(move || {
            let mut reader = WsReader::new(stream, vec![0x81, 0x80]);
            let _ = started.send(());
            let closed = matches!(
                reader.read_message(Duration::from_millis(250), 1024, &worker_shutdown),
                ReadOutcome::Closed
            );
            let _ = done.send(closed);
        });
        ready
            .recv_timeout(Duration::from_secs(3))
            .expect("reader started");
        thread::sleep(Duration::from_millis(100));
        shutdown.store(true, Ordering::SeqCst);
        let closed = completion.recv_timeout(Duration::from_secs(3));
        let _ = client.shutdown(std::net::Shutdown::Both);
        worker.join().expect("reader thread");
        assert!(closed.expect("reader must stop promptly"));
    }

    #[test]
    fn shutdown_interrupts_a_blocked_request_reader() {
        use std::io::Read;

        let shared = Arc::new(Shared::new(
            &RelayConfig::default(),
            "http://127.0.0.1".into(),
            None,
        ));
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let mut client =
            TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
        let (stream, _) = listener.accept().expect("accept");
        stream.set_nonblocking(false).expect("blocking stream");
        let guard = shared.track_connection(&stream).expect("track stream");
        client
            .write_all(b"GET /healthz HTTP/1.1\r\nHost:")
            .expect("partial request");
        client
            .set_read_timeout(Some(Duration::from_millis(100)))
            .expect("read timeout");
        let (started, ready) = mpsc::channel();
        let (done, completion) = mpsc::channel();
        let (wake_reader, wake_writer) = wake_pair().expect("wake pair");
        let worker_shared = Arc::clone(&shared);
        let worker = thread::spawn(move || {
            let _guard = guard;
            let _ = started.send(());
            handle_connection(worker_shared, stream, &wake_reader);
            let _ = done.send(());
        });
        ready
            .recv_timeout(Duration::from_secs(3))
            .expect("reader started");
        let error = client
            .read(&mut [0u8; 1])
            .expect_err("partial request must remain blocked");
        assert!(matches!(
            error.kind(),
            io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
        ));
        shared.shutdown.store(true, Ordering::SeqCst);
        shared.shutdown_connections();
        drop(wake_writer);
        let stopped = completion.recv_timeout(Duration::from_secs(3));
        let _ = client.shutdown(std::net::Shutdown::Both);
        worker.join().expect("reader thread");
        assert!(
            stopped.is_ok(),
            "shutdown must interrupt a blocked request read"
        );
    }

    #[test]
    fn accepted_socket_waits_for_delayed_request_data() {
        use std::io::Read;

        let relay = Relay::start(RelayConfig {
            host: "127.0.0.1".to_owned(),
            port: 0,
            ..RelayConfig::default()
        })
        .expect("bind relay");
        let mut client = TcpStream::connect(relay.local_addr()).expect("connect");
        client
            .set_read_timeout(Some(Duration::from_secs(3)))
            .expect("read timeout");
        thread::sleep(Duration::from_millis(100));
        client
            .write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            .expect("send request");
        let mut response = Vec::new();
        client.read_to_end(&mut response).expect("read response");
        assert!(response.starts_with(b"HTTP/1.1 200"));
        relay.shutdown();
    }

    #[test]
    fn public_base_url_normalization() {
        assert_eq!(
            normalize_public_base_url("https://relay.example/").as_deref(),
            Some("https://relay.example")
        );
        assert_eq!(
            normalize_public_base_url("https://relay.example/base///").as_deref(),
            Some("https://relay.example/base")
        );
        assert_eq!(
            normalize_public_base_url("http://relay.example?x=1#f").as_deref(),
            Some("http://relay.example")
        );
        assert!(normalize_public_base_url("ws://relay.example").is_none());
        assert!(normalize_public_base_url("relay.example").is_none());
    }

    #[test]
    fn invalid_public_base_url_fails_startup() {
        let config = RelayConfig {
            host: "127.0.0.1".to_owned(),
            port: 0,
            public_base_url: Some("ws://relay.example".to_owned()),
            ..RelayConfig::default()
        };
        assert!(matches!(
            Relay::start(config),
            Err(error) if error.kind() == io::ErrorKind::InvalidInput
        ));
    }

    #[test]
    fn secrets_compare_without_early_exit() {
        assert!(secrets_match("correct horse", "correct horse"));
        assert!(!secrets_match("correct horse", "correct horsE"));
        assert!(!secrets_match("short", "longer secret"));
    }

    #[test]
    fn failed_stream_head_cancels_the_host_request() {
        let shared = Arc::new(Shared::new(
            &RelayConfig::default(),
            "http://127.0.0.1".into(),
            None,
        ));
        let listener = TcpListener::bind("127.0.0.1:0").expect("host listener");
        let _host_peer =
            TcpStream::connect(listener.local_addr().expect("host address")).expect("host peer");
        let (host_socket, _) = listener.accept().expect("host socket");
        let (outbound, frames) = Outbound::new(host_socket, &shared.config.limits);
        let register = RegisterFrame {
            server_id: "srv".into(),
            secret: "secret".into(),
            label: None,
            origin_secret: None,
        };
        assert!(shared.register_host(&outbound, &register).is_ok());
        let host = shared.live_host("srv").expect("host");
        let listener = TcpListener::bind("127.0.0.1:0").expect("visitor listener");
        let _visitor =
            TcpStream::connect(listener.local_addr().expect("visitor address")).expect("visitor");
        let (mut stream, _) = listener.accept().expect("visitor socket");
        let (sender, receiver) = mpsc::channel();
        let pending = Arc::new(PendingRequest {
            server_id: "srv".into(),
            client_id: "visitor".into(),
            opened: AtomicBool::new(true),
            ended: AtomicBool::new(false),
            aborted: AtomicBool::new(true),
            stream_queued: AtomicUsize::new(0),
            visitor_socket: stream.try_clone().expect("visitor clone"),
            sender,
        });
        assert!(matches!(
            shared.enqueue_pending(&host, "req", &pending, &json!({"t":"req"})),
            FrameSend::Ok
        ));
        assert!(
            pending
                .sender
                .send(PendingEvent::Open {
                    head: ResponseHead {
                        status: 200,
                        headers: Default::default(),
                        set_cookies: Vec::new()
                    },
                })
                .is_ok()
        );
        pump_pending_response(
            &shared,
            &mut stream,
            &host,
            "srv",
            "req",
            &pending,
            receiver,
            shared.config.timeouts.request,
        );
        assert!(shared.pending_for("srv", "req").is_none());
        let frames: Vec<_> = frames.try_iter().collect();
        assert_eq!(frames.len(), 3);
        assert!(
            frames[2]
                .windows(b"\"t\":\"req-cancel\"".len())
                .any(|part| part == b"\"t\":\"req-cancel\"")
        );
    }

    #[test]
    fn stream_write_respects_the_original_idle_deadline() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("visitor listener");
        let _visitor =
            TcpStream::connect(listener.local_addr().expect("visitor address")).expect("visitor");
        let (mut stream, _) = listener.accept().expect("visitor socket");
        let (sender, _receiver) = mpsc::channel();
        let pending = PendingRequest {
            server_id: "srv".into(),
            client_id: "visitor".into(),
            opened: AtomicBool::new(true),
            ended: AtomicBool::new(false),
            aborted: AtomicBool::new(false),
            stream_queued: AtomicUsize::new(0),
            visitor_socket: stream.try_clone().expect("visitor clone"),
            sender,
        };
        let deadline = Instant::now() - Duration::from_millis(1);
        let mut writer = PendingWriter::new(&mut stream, &pending, deadline).expect("writer");
        // Even a writable socket must not restart an expired response deadline.
        let error = writer.write_all(b"late").expect_err("expired write");
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
    }

    #[test]
    fn host_loss_interrupts_a_stalled_stream_after_end() {
        let shared = Arc::new(Shared::new(
            &RelayConfig::default(),
            "http://127.0.0.1".into(),
            None,
        ));
        let listener = TcpListener::bind("127.0.0.1:0").expect("host listener");
        let _host_peer =
            TcpStream::connect(listener.local_addr().expect("host address")).expect("host peer");
        let (host_socket, _) = listener.accept().expect("host socket");
        let (outbound, _frames) = Outbound::new(host_socket, &shared.config.limits);
        let register = RegisterFrame {
            server_id: "srv".into(),
            secret: "secret".into(),
            label: None,
            origin_secret: None,
        };
        assert!(shared.register_host(&outbound, &register).is_ok());
        let host = shared.live_host("srv").expect("host");
        let listener = TcpListener::bind("127.0.0.1:0").expect("visitor listener");
        let mut visitor =
            TcpStream::connect(listener.local_addr().expect("visitor address")).expect("visitor");
        visitor
            .set_read_timeout(Some(Duration::from_secs(3)))
            .expect("read timeout");
        let (stream, _) = listener.accept().expect("visitor socket");
        stream
            .set_write_timeout(Some(Duration::from_secs(10)))
            .expect("write timeout");
        let (sender, receiver) = mpsc::channel();
        let size = 32 * 1024 * 1024;
        let pending = Arc::new(PendingRequest {
            server_id: "srv".into(),
            client_id: "visitor".into(),
            opened: AtomicBool::new(true),
            ended: AtomicBool::new(false),
            aborted: AtomicBool::new(false),
            stream_queued: AtomicUsize::new(size),
            visitor_socket: stream.try_clone().expect("visitor clone"),
            sender,
        });
        assert!(matches!(
            shared.enqueue_pending(&host, "req", &pending, &json!({"t":"req"})),
            FrameSend::Ok
        ));
        assert!(
            pending
                .sender
                .send(PendingEvent::Open {
                    head: ResponseHead {
                        status: 200,
                        headers: Default::default(),
                        set_cookies: Vec::new(),
                    },
                })
                .is_ok()
        );
        assert!(
            pending
                .sender
                .send(PendingEvent::Chunk(vec![b'x'; size]))
                .is_ok()
        );
        dispatch_host_text(&shared, "srv", &outbound, r#"{"t":"res-end","id":"req"}"#);
        assert!(shared.pending_for("srv", "req").is_some());
        let (done_tx, done_rx) = mpsc::channel();
        let worker = {
            let shared = Arc::clone(&shared);
            let host = Arc::clone(&host);
            let pending = Arc::clone(&pending);
            thread::spawn(move || {
                let mut stream = stream;
                pump_pending_response(
                    &shared,
                    &mut stream,
                    &host,
                    "srv",
                    "req",
                    &pending,
                    receiver,
                    shared.config.timeouts.request,
                );
                let _ = done_tx.send(());
            })
        };
        use std::io::Read;
        let mut head = [0; 15];
        visitor.read_exact(&mut head).expect("response started");
        assert_eq!(&head, b"HTTP/1.1 200 OK");
        assert!(matches!(
            done_rx.recv_timeout(Duration::from_millis(100)),
            Err(RecvTimeoutError::Timeout)
        ));
        shared.retire_host_if_current("srv", &outbound);
        done_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("blocked writer stopped");
        worker.join().expect("writer");
        assert!(shared.pending_for("srv", "req").is_none());
    }

    #[test]
    fn reconnect_orders_ack_and_preserves_successor_traffic() {
        let shared = Arc::new(Shared::new(
            &RelayConfig::default(),
            "http://127.0.0.1".into(),
            None,
        ));
        let limits = shared.config.limits;
        let outbound = || {
            let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
            let client =
                TcpStream::connect(listener.local_addr().expect("address")).expect("client");
            let (server, _) = listener.accept().expect("accept");
            let (outbound, frames) = Outbound::new(server, &limits);
            (outbound, frames, client)
        };
        let register = RegisterFrame {
            server_id: "srv".into(),
            secret: "secret".into(),
            label: None,
            origin_secret: None,
        };
        let (old, old_frames, _old_peer) = outbound();
        let pending = || {
            let (sender, receiver) = mpsc::channel();
            (
                Arc::new(PendingRequest {
                    server_id: "srv".into(),
                    client_id: "visitor".into(),
                    opened: AtomicBool::new(false),
                    ended: AtomicBool::new(false),
                    aborted: AtomicBool::new(false),
                    stream_queued: AtomicUsize::new(0),
                    visitor_socket: _old_peer.try_clone().expect("visitor socket"),
                    sender,
                }),
                receiver,
            )
        };
        let contains =
            |frame: &[u8], text: &[u8]| frame.windows(text.len()).any(|part| part == text);

        assert!(shared.register_host(&old, &register).is_ok());
        assert!(contains(
            &old_frames.try_recv().expect("old ack"),
            b"\"t\":\"registered\""
        ));
        let old_host = shared.live_host("srv").expect("old host");
        let (old_pending, old_result) = pending();
        assert!(matches!(
            shared.enqueue_pending(&old_host, "old", &old_pending, &json!({"t":"req"})),
            FrameSend::Ok
        ));

        let (new, new_frames, _new_peer) = outbound();
        assert!(shared.register_host(&new, &register).is_ok());
        assert!(matches!(old_result.try_recv(), Ok(PendingEvent::Error(_))));
        let new_host = shared.live_host("srv").expect("new host");
        let (new_pending, _new_result) = pending();
        assert!(matches!(
            shared.enqueue_pending(&new_host, "new", &new_pending, &json!({"t":"req"})),
            FrameSend::Ok
        ));
        assert!(contains(
            &new_frames.try_recv().expect("new ack"),
            b"\"t\":\"registered\""
        ));
        assert!(contains(
            &new_frames.try_recv().expect("new request"),
            b"\"t\":\"req\""
        ));

        // An old connection can finish or admit a request after replacement.
        shared.retire_host_if_current("srv", &old);
        assert!(matches!(
            shared.enqueue_pending(&old_host, "late", &old_pending, &json!({"t":"req"})),
            FrameSend::Closed
        ));
        assert!(shared.is_current_host("srv", &new));
        assert!(shared.pending_for("srv", "new").is_some());
        assert!(shared.pending_for("srv", "late").is_none());

        // A close already in flight on the old control must not take a
        // visitor admitted by its replacement under the same server ID.
        let (socket, _frames, _peer) = outbound();
        let visitor = Arc::new(VisitorLink {
            server_id: "srv".into(),
            client_id: "visitor".into(),
            outbound: socket,
        });
        assert!(matches!(
            shared.enqueue_visitor(&new_host, "channel", &visitor, &json!({"t":"ws-open"})),
            FrameSend::Ok
        ));
        let close = r#"{"t":"ws-close","id":"channel"}"#;
        dispatch_host_text(&shared, "srv", &old, close);
        assert!(shared.visitor_for("srv", "channel").is_some());
        assert!(!visitor.outbound.is_closed());
        dispatch_host_text(&shared, "srv", &new, close);
        assert!(shared.visitor_for("srv", "channel").is_none());
        assert!(visitor.outbound.is_closed());

        // An unacknowledgeable replacement must leave the live host intact.
        let (failed, _failed_frames, _failed_peer) = outbound();
        failed.mark_closed();
        assert!(shared.register_host(&failed, &register).is_err());
        assert!(shared.is_current_host("srv", &new));
        assert!(shared.pending_for("srv", "new").is_some());
    }

    #[test]
    fn sweep_removes_only_expired_abandoned_bindings() {
        let config = RelayConfig {
            secret_binding_ttl: Duration::from_secs(30),
            ..RelayConfig::default()
        };
        let shared = Shared::new(&config, "http://127.0.0.1".into(), None);
        let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
        let _client = TcpStream::connect(listener.local_addr().expect("address")).expect("client");
        let (server, _) = listener.accept().expect("accept");
        let (outbound, _frames) = Outbound::new(server, &shared.config.limits);
        let register = RegisterFrame {
            server_id: "live".into(),
            secret: "secret".into(),
            label: None,
            origin_secret: None,
        };
        assert!(shared.register_host(&outbound, &register).is_ok());
        assert!(shared.claim_secret_binding("expired", "old"));
        assert!(shared.claim_secret_binding("fresh", "new"));
        let now = Instant::now() + Duration::from_secs(61);
        let mut state = lock(&shared.state);
        state
            .secret_bindings
            .get_mut("fresh")
            .expect("binding")
            .last_seen = now;
        shared.sweep_secret_bindings_locked(&mut state, now);
        assert!(state.secret_bindings.contains_key("live"));
        assert!(state.secret_bindings.contains_key("fresh"));
        assert!(!state.secret_bindings.contains_key("expired"));
        assert_eq!(state.last_binding_sweep, now);
    }

    #[test]
    fn sweep_preserves_bindings_when_ttl_disabled() {
        let config = RelayConfig {
            secret_binding_ttl: Duration::ZERO,
            ..RelayConfig::default()
        };
        let shared = Shared::new(&config, "http://127.0.0.1".into(), None);
        assert!(shared.claim_secret_binding("srv", "secret"));
        let now = Instant::now() + Duration::from_secs(120);
        let mut state = lock(&shared.state);
        shared.sweep_secret_bindings_locked(&mut state, now);
        assert!(state.secret_bindings.contains_key("srv"));
    }

    #[test]
    fn host_registration_rejects_a_different_secret() {
        let shared = Shared::new(&RelayConfig::default(), "http://127.0.0.1".to_owned(), None);
        assert!(shared.claim_secret_binding("srv", "first"));
        assert!(!shared.claim_secret_binding("srv", "second"));
        assert!(shared.claim_secret_binding("srv", "first"));
        assert!(shared.claim_secret_binding("other", "second"));
    }

    #[test]
    fn expiry_reclaims_an_abandoned_binding() {
        let config = RelayConfig {
            secret_binding_ttl: Duration::from_millis(1),
            ..RelayConfig::default()
        };
        let shared = Shared::new(&config, "http://127.0.0.1".to_owned(), None);
        assert!(shared.claim_secret_binding("srv", "first"));
        thread::sleep(Duration::from_millis(5));
        assert!(shared.claim_secret_binding("srv", "second"));
        // A zero TTL keeps the binding forever.
        let config = RelayConfig {
            secret_binding_ttl: Duration::ZERO,
            ..RelayConfig::default()
        };
        let shared = Shared::new(&config, "http://127.0.0.1".to_owned(), None);
        assert!(shared.claim_secret_binding("srv", "first"));
        assert!(!shared.claim_secret_binding("srv", "second"));
    }

    #[test]
    fn public_url_percent_encodes_the_server_id() {
        let shared = Shared::new(
            &RelayConfig::default(),
            "https://relay.example".to_owned(),
            None,
        );
        assert_eq!(shared.public_url("srv"), "https://relay.example/s/srv/");
        assert_eq!(
            shared.public_url("space id"),
            "https://relay.example/s/space%20id/"
        );
    }

    #[test]
    fn visitor_target_keeps_the_query() {
        assert_eq!(visitor_target("/s/srv/a?b=1", "/a"), "/a?b=1");
        assert_eq!(visitor_target("/s/srv", "/"), "/");
    }
}
