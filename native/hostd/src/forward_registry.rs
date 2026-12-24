//! Host-owned port forwards and their revocable browser lifetimes.

use crate::socket::PrivateClone as _;
use std::collections::HashMap;
use std::io;
use std::net::{IpAddr, Shutdown, SocketAddr, TcpStream};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Value, json};
use tokio::sync::watch;
use url::{Host, Url};
use uuid::Uuid;

use crate::auth::{AuthStore, AuthenticatedSession};
use crate::forward_auth::ForwardAuth;
use crate::forward_gateway::tcp::{self, Authorization, TcpForward};
use crate::http_v3::V3Response;
use crate::relay_client::RelayForwardOrigin;

const FORWARDABLE_PORTS: &[u16] = &[
    5173, 5174, 3000, 3001, 8081, 4200, 8000, 8080, 4321, 1420, 6006, 5000, 5001, 9000, 8888,
];
const MAX_FORWARDS: usize = 10;
const MAX_TICKETS: usize = 4096;
const TICKET_TTL: Duration = Duration::from_secs(600);

#[derive(Clone)]
pub struct ForwardLifetime(Arc<LifetimeState>);

struct LifetimeState {
    target_port: u16,
    shadowed_loopback: Option<IpAddr>,
    revoked: watch::Sender<bool>,
    sockets: Mutex<HashMap<Uuid, TcpStream>>,
}

pub struct ForwardSocketGuard {
    lifetime: ForwardLifetime,
    id: Uuid,
}

impl Drop for ForwardSocketGuard {
    fn drop(&mut self) {
        self.lifetime
            .0
            .sockets
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&self.id);
    }
}

impl ForwardLifetime {
    #[cfg(test)]
    pub(crate) fn for_test(target_port: u16) -> Self {
        Self::new(target_port, None)
    }

    #[cfg(test)]
    pub(crate) fn revoke_for_test(&self) {
        self.revoke();
    }

    pub(crate) fn new(target_port: u16, shadowed_loopback: Option<IpAddr>) -> Self {
        let (revoked, _) = watch::channel(false);
        Self(Arc::new(LifetimeState {
            target_port,
            shadowed_loopback,
            revoked,
            sockets: Mutex::new(HashMap::new()),
        }))
    }

    pub(crate) fn same_instance(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }

    pub fn target_port(&self) -> u16 {
        self.0.target_port
    }

    pub fn shadowed_loopback(&self) -> Option<IpAddr> {
        self.0.shadowed_loopback
    }

    pub fn is_revoked(&self) -> bool {
        *self.0.revoked.borrow()
    }

    pub async fn revoked(&self) {
        let mut rx = self.0.revoked.subscribe();
        while !*rx.borrow_and_update() {
            if rx.changed().await.is_err() {
                return;
            }
        }
    }

    pub fn register_socket(&self, socket: &TcpStream) -> io::Result<ForwardSocketGuard> {
        let mut sockets = self.0.sockets.lock().unwrap_or_else(|p| p.into_inner());
        if self.is_revoked() {
            return Err(io::Error::new(
                io::ErrorKind::NotConnected,
                "forward stopped",
            ));
        }
        let id = Uuid::new_v4();
        sockets.insert(id, socket.try_clone_private()?);
        Ok(ForwardSocketGuard {
            lifetime: self.clone(),
            id,
        })
    }

    pub(crate) fn revoke(&self) {
        let mut sockets = self.0.sockets.lock().unwrap_or_else(|p| p.into_inner());
        self.0.revoked.send_replace(true);
        for (_, socket) in sockets.drain() {
            let _ = socket.shutdown(Shutdown::Both);
        }
    }
}

struct Forward {
    id: String,
    target_port: u16,
    listen_port: u16,
    created_at: u64,
    lifetime: ForwardLifetime,
    tcp: TcpForward,
}

impl Forward {
    fn public(&self) -> Value {
        json!({
            "id": self.id, "targetPort": self.target_port,
            "listenPort": self.listen_port, "createdAt": self.created_at,
        })
    }
}

struct Ticket {
    forward_id: String,
    session_id: String,
    expires: Instant,
}

#[derive(Default)]
struct RegistryState {
    closed: bool,
    forwards: HashMap<String, Forward>,
    tickets: HashMap<String, Ticket>,
    origin: Option<RelayForwardOrigin>,
    direct_origin: Option<RelayForwardOrigin>,
}

#[derive(Default)]
struct Discovery {
    running: bool,
    generation: u64,
    result: Option<Result<Value, String>>,
}

pub struct ForwardRegistry {
    pub auth: ForwardAuth,
    sessions: Arc<AuthStore>,
    bind_addr: SocketAddr,
    state: Arc<Mutex<RegistryState>>,
    operations: Mutex<()>,
    discovery: Mutex<Discovery>,
    discovery_done: Condvar,
    runtime: Mutex<Option<tokio::runtime::Runtime>>,
}

fn valid_origin(origin: &RelayForwardOrigin) -> bool {
    if origin.owner_id.len() != 24
        || !origin
            .owner_id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return false;
    }
    let Ok(url) = Url::parse(&origin.base_url) else {
        return false;
    };
    let Some(Host::Domain(host)) = url.host() else {
        return false;
    };
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none()
        && host.len() <= 193
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
        && url.origin().ascii_serialization() == origin.base_url
}

fn origin_for(origin: &RelayForwardOrigin, id: &str) -> Option<String> {
    let uuid = Uuid::parse_str(id).ok()?;
    if uuid.to_string() != id || !valid_origin(origin) {
        return None;
    }
    let base = Url::parse(&origin.base_url).ok()?;
    let host = base.host_str()?;
    let port = base.port().map_or_else(String::new, |p| format!(":{p}"));
    Some(format!(
        "https://f-{}-{}.{}{}",
        origin.owner_id,
        uuid.simple(),
        host,
        port
    ))
}

impl ForwardRegistry {
    pub fn new(sessions: Arc<AuthStore>, bind_addr: SocketAddr) -> Result<Self, String> {
        Ok(Self {
            auth: ForwardAuth::default(),
            sessions,
            bind_addr,
            state: Arc::new(Mutex::new(RegistryState::default())),
            operations: Mutex::new(()),
            discovery: Mutex::new(Discovery::default()),
            discovery_done: Condvar::new(),
            runtime: Mutex::new(None),
        })
    }

    pub fn set_origin(&self, origin: Option<RelayForwardOrigin>) -> Result<(), String> {
        if origin.as_ref().is_some_and(|origin| !valid_origin(origin)) {
            return Err("Invalid forward origin identity.".to_owned());
        }
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if state.closed && origin.is_some() {
            return Err("Port forwarding has stopped.".to_owned());
        }
        state.origin = origin;
        Ok(())
    }

    pub fn set_direct_origin(&self, origin: Option<RelayForwardOrigin>) -> Result<(), String> {
        if origin.as_ref().is_some_and(|origin| !valid_origin(origin)) {
            return Err("Invalid forward origin identity.".to_owned());
        }
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if state.closed && origin.is_some() {
            return Err("Port forwarding has stopped.".to_owned());
        }
        state.direct_origin = origin;
        Ok(())
    }

    pub fn has_origin(&self, relay: bool) -> bool {
        let state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if relay {
            state.origin.is_some()
        } else {
            state.direct_origin.is_some()
        }
    }

    pub fn direct_origin(&self, id: &str) -> Option<String> {
        let state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        state.forwards.get(id)?;
        origin_for(state.direct_origin.as_ref()?, id)
    }

    pub fn is_reserved_host(&self, hostname: &str) -> bool {
        let state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        [&state.direct_origin, &state.origin]
            .into_iter()
            .flatten()
            .filter_map(|origin| origin.base_url.strip_prefix("https://"))
            .filter_map(|authority| authority.split(':').next())
            .any(|base| {
                hostname == base
                    || hostname
                        .strip_suffix(base)
                        .is_some_and(|prefix| prefix.ends_with('.'))
            })
    }

    pub fn direct_base(&self) -> Option<String> {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .direct_origin
            .as_ref()
            .map(|origin| origin.base_url.clone())
    }

    pub fn origin(&self, id: &str) -> Option<String> {
        let state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        state.forwards.get(id)?;
        origin_for(state.origin.as_ref()?, id)
    }

    pub fn is_live(&self, id: &str) -> bool {
        self.lifetime(id).is_some()
    }

    pub fn lifetime(&self, id: &str) -> Option<ForwardLifetime> {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .forwards
            .get(id)
            .map(|forward| forward.lifetime.clone())
    }

    fn runtime_handle(&self) -> Result<tokio::runtime::Handle, String> {
        let mut runtime = self.runtime.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(runtime) = runtime.as_ref() {
            return Ok(runtime.handle().clone());
        }
        let created = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .map_err(|_| "Unable to start the port forward gateway.".to_owned())?;
        let handle = created.handle().clone();
        *runtime = Some(created);
        Ok(handle)
    }

    fn start(&self, target_port: u16) -> Result<String, V3Response> {
        if target_port == self.bind_addr.port() || !FORWARDABLE_PORTS.contains(&target_port) {
            return Err(V3Response::error(
                403,
                "port_not_forwardable",
                "This port cannot be forwarded.",
            ));
        }
        let _operation = self.operations.lock().unwrap_or_else(|p| p.into_inner());
        {
            let state = self.state.lock().unwrap_or_else(|p| p.into_inner());
            if state.closed {
                return Err(V3Response::error(
                    503,
                    "forward_unavailable",
                    "Port forwarding has stopped.",
                ));
            }
            if let Some(forward) = state
                .forwards
                .values()
                .find(|f| f.target_port == target_port)
            {
                return Ok(forward.id.clone());
            }
            if state.forwards.len() >= MAX_FORWARDS {
                return Err(V3Response::error(
                    429,
                    "forward_limit_reached",
                    "Too many open forwards.",
                ));
            }
        }
        let handle = self
            .runtime_handle()
            .map_err(|e| V3Response::error(503, "forward_unavailable", &e))?;
        let id = Uuid::new_v4().to_string();
        let callback_id = id.clone();
        let shared = Arc::clone(&self.state);
        let sessions = Arc::clone(&self.sessions);
        let authorize: Authorization = Arc::new(move |_, credential| {
            let shared = Arc::clone(&shared);
            let sessions = Arc::clone(&sessions);
            let id = callback_id.clone();
            Box::pin(async move {
                let ticket = {
                    let mut state = shared.lock().unwrap_or_else(|p| p.into_inner());
                    if !state.forwards.contains_key(&id) {
                        return false;
                    }
                    let now = Instant::now();
                    state.tickets.retain(|_, ticket| ticket.expires > now);
                    if state
                        .tickets
                        .get(&credential)
                        .is_some_and(|ticket| ticket.forward_id == id)
                    {
                        state.tickets.remove(&credential)
                    } else {
                        None
                    }
                };
                if let Some(ticket) = ticket {
                    sessions
                        .authenticate_session(&ticket.session_id, &["ports:forward"])
                        .is_ok()
                } else {
                    sessions
                        .authenticate(&credential, &["ports:forward"])
                        .is_ok()
                }
            })
        });
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let bind_host = self.bind_addr.ip().to_string();
        handle.spawn(async move {
            let result = tcp::start_forward(
                &bind_host,
                target_port,
                64,
                Duration::from_secs(10),
                authorize,
            )
            .await;
            let _ = tx.send(result);
        });
        let tcp = rx
            .recv_timeout(Duration::from_secs(10))
            .ok()
            .and_then(Result::ok)
            .ok_or_else(|| {
                V3Response::error(503, "forward_unavailable", "Unable to open port forward.")
            })?;
        let shadowed = tcp.shadowed_loopback.and_then(|ip| ip.parse().ok());
        let lifetime = ForwardLifetime::new(target_port, shadowed);
        let created_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
            .min(u128::from(u64::MAX)) as u64;
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        state.forwards.insert(
            id.clone(),
            Forward {
                id: id.clone(),
                target_port,
                listen_port: tcp.listen_port,
                created_at,
                lifetime,
                tcp,
            },
        );
        Ok(id)
    }

    fn stop(&self, id: &str) -> Result<(), String> {
        let operation = self.operations.lock().unwrap_or_else(|p| p.into_inner());
        let forward = {
            let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
            state.tickets.retain(|_, ticket| ticket.forward_id != id);
            state.forwards.remove(id)
        };
        self.auth.revoke(id);
        let Some(forward) = forward else {
            return Ok(());
        };
        forward.lifetime.revoke();
        let handle = self
            .runtime
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .map(|runtime| runtime.handle().clone());
        let closed = if let Some(handle) = handle {
            let (tx, rx) = std::sync::mpsc::sync_channel(1);
            handle.spawn(async move {
                forward.tcp.stop().await;
                let _ = tx.send(());
            });
            rx.recv_timeout(Duration::from_secs(10)).is_ok()
        } else {
            false
        };
        if closed {
            return Ok(());
        }
        self.state.lock().unwrap_or_else(|p| p.into_inner()).closed = true;
        drop(operation);
        self.shutdown();
        Err("Unable to confirm port forward shutdown.".to_owned())
    }

    pub(crate) fn shutdown(&self) {
        let _operation = self.operations.lock().unwrap_or_else(|p| p.into_inner());
        let forwards = {
            let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
            state.closed = true;
            state.tickets.clear();
            state.origin = None;
            state.direct_origin = None;
            state
                .forwards
                .drain()
                .map(|(_, forward)| forward)
                .collect::<Vec<_>>()
        };
        let mut listeners = Vec::with_capacity(forwards.len());
        for forward in forwards {
            forward.lifetime.revoke();
            self.auth.revoke(&forward.id);
            listeners.push(forward.tcp);
        }
        if listeners.is_empty() {
            return;
        }
        let handle = self
            .runtime
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .map(|runtime| runtime.handle().clone());
        if let Some(handle) = handle {
            let (tx, rx) = std::sync::mpsc::sync_channel(1);
            handle.spawn(async move {
                for listener in listeners {
                    listener.stop().await;
                }
                let _ = tx.send(());
            });
            let _ = rx.recv_timeout(Duration::from_secs(10));
        }
    }

    fn detected_ports(&self) -> Result<Value, String> {
        let mut discovery = self.discovery.lock().unwrap_or_else(|p| p.into_inner());
        if discovery.running {
            let generation = discovery.generation;
            let (discovery, _) = self
                .discovery_done
                .wait_timeout_while(discovery, Duration::from_secs(3), |state| {
                    state.running && state.generation == generation
                })
                .unwrap_or_else(|p| p.into_inner());
            if discovery.generation == generation {
                return Err("Port discovery timed out.".to_owned());
            }
            return discovery
                .result
                .clone()
                .unwrap_or_else(|| Err("Port discovery timed out.".to_owned()));
        }
        discovery.running = true;
        drop(discovery);
        let result = self.probe_ports();
        let mut discovery = self.discovery.lock().unwrap_or_else(|p| p.into_inner());
        discovery.running = false;
        discovery.generation = discovery.generation.wrapping_add(1);
        discovery.result = Some(result.clone());
        self.discovery_done.notify_all();
        result
    }

    async fn probe_port(port: u16, excluded: &[(u16, IpAddr)]) -> Option<Value> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        for ip in [
            IpAddr::from([127, 0, 0, 1]),
            IpAddr::from(std::net::Ipv6Addr::LOCALHOST),
        ] {
            if excluded.contains(&(port, ip)) {
                continue;
            }
            let address = SocketAddr::new(ip, port);
            let Ok(Ok(mut stream)) = tokio::time::timeout(
                Duration::from_millis(250),
                tokio::net::TcpStream::connect(address),
            )
            .await
            else {
                continue;
            };
            let is_http = tokio::time::timeout(Duration::from_millis(250), async {
                stream
                    .write_all(b"HEAD / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
                    .await?;
                let mut prefix = [0u8; 5];
                stream.read_exact(&mut prefix).await?;
                Ok::<_, io::Error>(&prefix == b"HTTP/")
            })
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or(false);
            let label = match port {
                5173 | 5174 => Some("Vite"),
                3000 | 3001 => Some("Next.js / Node"),
                8081 => Some("Expo / Metro"),
                4200 => Some("Angular"),
                8000 => Some("Python"),
                8080 => Some("HTTP"),
                4321 => Some("Astro"),
                1420 => Some("Tauri"),
                6006 => Some("Storybook"),
                _ => None,
            };
            let mut result =
                json!({"port": port, "protocol": if is_http { "http" } else { "unknown" }});
            if let Some(label) = label {
                result["label"] = json!(label);
            }
            return Some(result);
        }
        None
    }

    fn probe_ports(&self) -> Result<Value, String> {
        let handle = self.runtime_handle()?;
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let excluded = {
            let state = self.state.lock().unwrap_or_else(|p| p.into_inner());
            state
                .forwards
                .values()
                .filter_map(|f| f.lifetime.shadowed_loopback().map(|ip| (f.target_port, ip)))
                .collect::<Vec<_>>()
        };
        let server_port = self.bind_addr.port();
        handle.spawn(async move {
            let probes = FORWARDABLE_PORTS
                .iter()
                .copied()
                .filter(|port| *port != server_port)
                .map(|port| Self::probe_port(port, &excluded));
            let results = futures_util::future::join_all(probes)
                .await
                .into_iter()
                .flatten()
                .collect();
            let _ = tx.send(results);
        });
        let detected: Vec<Value> = rx
            .recv_timeout(Duration::from_secs(2))
            .map_err(|_| "Port discovery timed out.".to_owned())?;
        Ok(json!(detected))
    }

    pub fn handle(&self, method: &str, body: &Value, session: &AuthenticatedSession) -> V3Response {
        if self
            .sessions
            .authenticate_session(&session.session_id, &["ports:forward"])
            .is_err()
        {
            return V3Response::error(403, "forbidden", "Port forwarding is not authorized.");
        }
        match method {
            "listPorts" => {
                let detected = match self.detected_ports() {
                    Ok(detected) => detected,
                    Err(error) => {
                        return V3Response::error(503, "port_discovery_unavailable", &error);
                    }
                };
                let state = self.state.lock().unwrap_or_else(|p| p.into_inner());
                let forwards: Vec<_> = state.forwards.values().map(Forward::public).collect();
                V3Response::json(200, json!({"detected": detected, "forwards": forwards}))
            }
            "forwardPort" => {
                let Some(port) = body
                    .get("targetPort")
                    .and_then(Value::as_u64)
                    .and_then(|p| u16::try_from(p).ok())
                    .filter(|p| *p > 0)
                else {
                    return V3Response::error(
                        400,
                        "invalid_port",
                        "A valid target port is required.",
                    );
                };
                let id = match self.start(port) {
                    Ok(id) => id,
                    Err(response) => return response,
                };
                let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
                let now = Instant::now();
                state.tickets.retain(|_, ticket| ticket.expires > now);
                if state.tickets.len() >= MAX_TICKETS {
                    return V3Response::error(
                        429,
                        "forward_ticket_limit",
                        "Too many forward tickets.",
                    );
                }
                let mut bytes = [0u8; 32];
                if getrandom::fill(&mut bytes).is_err() {
                    return V3Response::error(
                        503,
                        "forward_unavailable",
                        "Unable to issue forward ticket.",
                    );
                }
                let token = URL_SAFE_NO_PAD.encode(bytes);
                let Some(forward) = state.forwards.get(&id).map(Forward::public) else {
                    return V3Response::error(404, "forward_not_found", "Port forward not found.");
                };
                state.tickets.insert(
                    token.clone(),
                    Ticket {
                        forward_id: id,
                        session_id: session.session_id.clone(),
                        expires: now + TICKET_TTL,
                    },
                );
                V3Response::json(200, json!({"forward": forward, "connectTicket": token}))
            }
            "enterPortForward" | "unforwardPort" => {
                let Some(id) = body
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|id| !id.is_empty())
                else {
                    return V3Response::error(400, "invalid_request", "A forward id is required.");
                };
                if method == "unforwardPort" {
                    if let Err(error) = self.stop(id) {
                        return V3Response::error(503, "forward_shutdown_failed", &error);
                    }
                } else if !self.is_live(id) {
                    return V3Response::error(404, "forward_not_found", "Port forward not found.");
                }
                V3Response::json(200, json!({"ok": true}))
            }
            _ => V3Response::error(400, "invalid_request", "Unsupported port operation."),
        }
    }
}

impl Drop for ForwardRegistry {
    fn drop(&mut self) {
        self.shutdown();
        if let Some(runtime) = self
            .runtime
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take()
        {
            runtime.shutdown_background();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_is_bound_to_valid_https_identity_and_uuid() {
        let origin = RelayForwardOrigin {
            base_url: "https://apps.example.test:8443".into(),
            owner_id: "a".repeat(24),
        };
        let id = "01234567-89ab-4cde-8f01-23456789abcd";
        assert_eq!(
            origin_for(&origin, id).as_deref(),
            Some(
                "https://f-aaaaaaaaaaaaaaaaaaaaaaaa-0123456789ab4cde8f0123456789abcd.apps.example.test:8443"
            )
        );
        assert!(origin_for(&origin, "fwd-3000").is_none());
        for base in [
            "http://apps.example.test",
            "https://127.0.0.1",
            "https://apps.example.test/path",
            "https://user@apps.example.test",
            "https://apps.example.test?x=1",
        ] {
            assert!(!valid_origin(&RelayForwardOrigin {
                base_url: base.into(),
                ..origin.clone()
            }));
        }
    }

    #[test]
    fn stop_closes_forward_before_reopening() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let sessions = Arc::new(AuthStore::open(dir.path()));
        let registry = ForwardRegistry::new(sessions, SocketAddr::from(([127, 0, 0, 1], 0)))
            .map_err(io::Error::other)?;
        let id = registry
            .start(3000)
            .map_err(|_| io::Error::other("forward failed"))?;
        let lifetime = registry
            .lifetime(&id)
            .ok_or_else(|| io::Error::other("forward missing"))?;
        registry.stop(&id).map_err(io::Error::other)?;
        assert!(lifetime.is_revoked());
        assert!(!registry.is_live(&id));
        let next = registry
            .start(3000)
            .map_err(|_| io::Error::other("reopen failed"))?;
        assert_ne!(id, next);
        registry.shutdown();
        Ok(())
    }

    #[test]
    fn shutdown_drains_forwards_and_rejects_new_starts() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let sessions = Arc::new(AuthStore::open(dir.path()));
        let registry = ForwardRegistry::new(sessions, SocketAddr::from(([127, 0, 0, 1], 0)))
            .map_err(io::Error::other)?;
        let id = registry
            .start(3000)
            .map_err(|_| io::Error::other("forward failed"))?;
        let lifetime = registry
            .lifetime(&id)
            .ok_or_else(|| io::Error::other("forward missing"))?;
        registry.shutdown();
        assert!(lifetime.is_revoked());
        assert!(!registry.is_live(&id));
        assert!(registry.start(3000).is_err());
        registry.shutdown();
        Ok(())
    }

    #[test]
    fn revocation_closes_registered_sockets_and_rejects_late_registration() -> io::Result<()> {
        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        let client = TcpStream::connect(listener.local_addr()?)?;
        let (_peer, _) = listener.accept()?;
        let lifetime = ForwardLifetime::new(3000, None);
        let _guard = lifetime.register_socket(&client)?;
        lifetime.revoke();
        assert!(lifetime.is_revoked());
        assert!(lifetime.register_socket(&client).is_err());
        Ok(())
    }
}
