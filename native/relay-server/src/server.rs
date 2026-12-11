//! Relay runtime: TCP accept loop, `/healthz`, host control sockets, and
//! visitor HTTP/WebSocket tunneling.

use std::collections::HashMap;
use std::io::{self, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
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
        listener.set_nonblocking(true)?;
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
        let shared = Arc::new(Shared::new(&config, public_base, forward_policy));
        let accept_shared = Arc::clone(&shared);
        let accept_thread = thread::Builder::new()
            .name("relay-accept".to_owned())
            .spawn(move || accept_loop(&accept_shared, listener))?;
        Ok(RelayHandle {
            address: local_addr,
            shared,
            accept_thread: Some(accept_thread),
        })
    }
}

pub struct RelayHandle {
    address: SocketAddr,
    shared: Arc<Shared>,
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

fn accept_loop(shared: &Arc<Shared>, listener: TcpListener) {
    let mut connections: Vec<JoinHandle<()>> = Vec::new();
    while !shared.is_shutdown() {
        match listener.accept() {
            Ok((stream, _peer)) => {
                if stream.set_nonblocking(false).is_err() {
                    continue;
                }
                let connection_shared = Arc::clone(shared);
                if let Ok(handle) = thread::Builder::new()
                    .name("relay-connection".to_owned())
                    .spawn(move || handle_connection(connection_shared, stream))
                {
                    connections.push(handle);
                }
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(5));
            }
            Err(_) => break,
        }
        let mut index = 0;
        while index < connections.len() {
            if connections[index].is_finished() {
                let handle = connections.swap_remove(index);
                let _ = handle.join();
            } else {
                index += 1;
            }
        }
    }
    shared.shutdown_connections();
    for handle in connections {
        let _ = handle.join();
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
    next_connection: AtomicU64,
    visitor_salt: [u8; 32],
}

struct State {
    hosts: HashMap<String, Arc<HostLink>>,
    forward_owners: HashMap<String, String>,
    secret_bindings: HashMap<String, SecretBinding>,
    pending: HashMap<String, Arc<PendingRequest>>,
    visitors: HashMap<String, Arc<VisitorLink>>,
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
                pending: HashMap::new(),
                visitors: HashMap::new(),
            }),
            shutdown: AtomicBool::new(false),
            connections: Mutex::new(HashMap::new()),
            next_connection: AtomicU64::new(1),
            visitor_salt: ids::random_bytes(),
        }
    }

    fn is_shutdown(&self) -> bool {
        self.shutdown.load(Ordering::SeqCst)
    }

    fn track_connection(self: &Arc<Self>, stream: &TcpStream) -> ConnectionGuard {
        let id = self.next_connection.fetch_add(1, Ordering::Relaxed);
        if let Ok(clone) = stream.try_clone() {
            lock(&self.connections).insert(id, clone);
        }
        ConnectionGuard {
            shared: Arc::clone(self),
            id,
        }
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
                let _ = pending
                    .sender
                    .send(PendingEvent::Error("Relay shutting down.".to_owned()));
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
        let (host, stale) = {
            let mut state = lock(&self.state);
            match state.hosts.get(server_id) {
                Some(host) if !host.outbound.is_closed() => (Some(Arc::clone(host)), false),
                Some(_) => {
                    remove_host_locked(&mut state, server_id);
                    (None, true)
                }
                None => (None, false),
            }
        };
        if stale {
            self.drop_host_traffic(server_id, "Host disconnected.");
        }
        host
    }

    fn is_current_host(&self, server_id: &str, outbound: &Arc<Outbound>) -> bool {
        lock(&self.state)
            .hosts
            .get(server_id)
            .is_some_and(|host| Arc::ptr_eq(&host.outbound, outbound))
    }

    fn remove_host_if_current(&self, server_id: &str, outbound: &Arc<Outbound>) -> bool {
        let mut state = lock(&self.state);
        let current = state
            .hosts
            .get(server_id)
            .is_some_and(|host| Arc::ptr_eq(&host.outbound, outbound));
        if current {
            remove_host_locked(&mut state, server_id);
        }
        current
    }

    fn is_forward_hostname(&self, authority: &str) -> bool {
        forward::is_forward_origin_authority(authority)
            || self
                .forward_policy
                .as_ref()
                .is_some_and(|policy| policy.contains_hostname(authority))
    }

    /// Validate `secret` against the durable binding and (re)claim the id.
    fn claim_secret_binding(&self, server_id: &str, secret: &str) -> bool {
        let mut state = lock(&self.state);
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
                last_seen: Instant::now(),
            },
        );
        true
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
        if !self.claim_secret_binding(&register.server_id, &register.secret) {
            return Err(CloseReason::new(1008, "serverId already registered"));
        }
        let server_id = register.server_id.clone();
        let (replaced, replaced_control) = {
            let mut state = lock(&self.state);
            if let Some(owner) = &forward_owner
                && let Some(owner_server) = state.forward_owners.get(owner)
                && owner_server != &server_id
            {
                return Err(CloseReason::new(1008, "forward origin already registered"));
            }
            let existing = state.hosts.get(&server_id).cloned();
            let different_control = existing
                .as_ref()
                .is_some_and(|host| !Arc::ptr_eq(&host.outbound, outbound));
            let drop_traffic = existing
                .as_ref()
                .is_some_and(|host| different_control || host.forward_owner_id != forward_owner);
            remove_host_locked(&mut state, &server_id);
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
            (
                drop_traffic,
                if different_control { existing } else { None },
            )
        };
        if replaced {
            self.drop_host_traffic(&server_id, "Host reconnected.");
        }
        if let Some(existing) = replaced_control {
            existing.outbound.close(Some(1001), "Host reconnected.");
        }
        let forward_origin = match (&forward_owner, self.forward_policy.as_ref()) {
            (Some(owner), Some(policy)) => Some((policy.base_url(), owner.as_str())),
            _ => None,
        };
        let frame =
            protocol::registered_frame(&server_id, &self.public_url(&server_id), forward_origin);
        match outbound.send_value(&frame, &self.config.limits, true) {
            FrameSend::Ok => Ok(server_id),
            _ => {
                if self.remove_host_if_current(&server_id, outbound) {
                    self.drop_host_traffic(&server_id, "Host disconnected.");
                }
                Err(CloseReason::new(1013, "relay link congestion"))
            }
        }
    }

    /// Reject every pending request and close every channel owned by a host
    /// that went away (or was replaced).
    fn drop_host_traffic(&self, server_id: &str, reason: &str) {
        let (pending, visitors) = {
            let mut state = lock(&self.state);
            let pending_ids: Vec<String> = state
                .pending
                .iter()
                .filter(|(_, pending)| pending.server_id == server_id)
                .map(|(id, _)| id.clone())
                .collect();
            let pending: Vec<Arc<PendingRequest>> = pending_ids
                .into_iter()
                .filter_map(|id| state.pending.remove(&id))
                .collect();
            let visitor_ids: Vec<String> = state
                .visitors
                .iter()
                .filter(|(_, visitor)| visitor.server_id == server_id)
                .map(|(id, _)| id.clone())
                .collect();
            let visitors: Vec<Arc<VisitorLink>> = visitor_ids
                .into_iter()
                .filter_map(|id| state.visitors.remove(&id))
                .collect();
            (pending, visitors)
        };
        for pending in pending {
            let _ = pending.sender.send(PendingEvent::Error(reason.to_owned()));
        }
        for visitor in visitors {
            visitor.outbound.close(Some(1012), reason);
        }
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
        lock(&self.shared.connections).remove(&self.id);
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

struct VisitorLink {
    server_id: String,
    client_id: String,
    outbound: Arc<Outbound>,
}

struct PendingRequest {
    server_id: String,
    client_id: String,
    opened: AtomicBool,
    stream_queued: AtomicUsize,
    sender: Sender<PendingEvent>,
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

fn handle_connection(shared: Arc<Shared>, stream: TcpStream) {
    let _guard = shared.track_connection(&stream);
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_read_timeout(Some(Duration::from_secs(60)));
    let mut stream = stream;
    let (request, leftover) = match http::read_request_head(&mut stream) {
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
        if shared.remove_host_if_current(&server_id, &outbound) {
            shared.drop_host_traffic(&server_id, "Host disconnected.");
        }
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
                    let _ = pending.sender.send(PendingEvent::Error(
                        "response too large for the relay link".to_owned(),
                    ));
                }
                return;
            }
            if let Some(pending) = shared.take_pending(server_id, &id) {
                let _ = pending.sender.send(PendingEvent::Buffered {
                    head,
                    body: decoded,
                });
            }
        }
        HostFrame::RequestError { id, message } => {
            if let Some(pending) = shared.take_pending(server_id, &id) {
                let _ = pending.sender.send(PendingEvent::Error(message));
            }
        }
        HostFrame::Open { id, head } => {
            if let Some(pending) = shared.pending_for(server_id, &id)
                && !pending.opened.swap(true, Ordering::SeqCst)
            {
                let _ = pending.sender.send(PendingEvent::Open { head });
            }
        }
        HostFrame::Chunk { id, body } => {
            let Some(pending) = shared.pending_for(server_id, &id) else {
                return;
            };
            if !pending.opened.load(Ordering::SeqCst) {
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
                let _ = pending
                    .sender
                    .send(PendingEvent::Error("relay error".to_owned()));
                return;
            }
            let _ = pending.sender.send(PendingEvent::Chunk(decoded));
        }
        HostFrame::End { id, error } => {
            if let Some(pending) = shared.take_pending(server_id, &id) {
                if pending.opened.load(Ordering::SeqCst) {
                    let _ = pending.sender.send(PendingEvent::End(error));
                } else {
                    let _ = pending
                        .sender
                        .send(PendingEvent::Error("relay error".to_owned()));
                }
            }
        }
        HostFrame::WsData { id, data } => {
            forward_host_ws_data(shared, server_id, outbound, &id, Some(&data), None);
        }
        HostFrame::WsClose { id, reason } => {
            let Some(visitor) = shared.remove_visitor(&id) else {
                return;
            };
            if visitor.server_id != server_id {
                return;
            }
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
) {
    let limits = shared.config.limits;
    let max_body = limits.max_body_bytes;
    if request.expect_continue {
        let _ = stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n");
    }
    let body = match BodyReader::new(&mut stream, leftover, max_body)
        .read_body(request.content_length, request.chunked)
    {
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
    let (sender, receiver) = mpsc::channel();
    let pending = Arc::new(PendingRequest {
        server_id: server_id.clone(),
        client_id,
        opened: AtomicBool::new(false),
        stream_queued: AtomicUsize::new(0),
        sender,
    });
    lock(&shared.state)
        .pending
        .insert(id.clone(), Arc::clone(&pending));
    match host.outbound.send_value(&frame, &limits, false) {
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
    );
    shared.remove_pending(&id);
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
) {
    let timeout = shared.config.timeouts.request;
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
                if http::write_stream_head(stream, status, &headers, &set_cookies).is_err() {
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
                if http::write_chunk(stream, &chunk).is_err() {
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
                    let _ = http::write_stream_end(stream);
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
    lock(&shared.state)
        .visitors
        .insert(id.clone(), Arc::clone(&visitor));
    let open = protocol::ws_open_frame(
        &id,
        &target,
        &visitor.client_id,
        forward.as_ref(),
        cookie.as_deref(),
    );
    if !matches!(
        host.outbound.send_value(&open, &limits, false),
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
