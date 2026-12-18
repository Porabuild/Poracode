//! HTTP surface for `poracode-hostd`, served directly on
//! `std::net::TcpListener` (no HTTP framework dependency).
//!
//! - `GET /healthz` is public and fixed: `200 {"ok":true}`, no disclosure.
//! - `GET /metrics` is loopback-only and reports uptime, the owner
//!   generation, the request count, the embedded DB schema version, the
//!   active WebSocket count, and the verified helper records.
//! - `POST /oauth/token` exchanges pairing credentials / rotates refresh
//!   tokens; `POST /api/auth/websocket-ticket` mints single-use WS tickets.
//! - `GET /.well-known/poracode/environment` is public (no auth) and returns
//!   the Remote-v3 environment descriptor (`protocolVersion` 17 plus the
//!   hostd capabilities).
//! - `GET /api/*` reads (projects, threads, snapshot, paged history, notes,
//!   schedules, PR watches, settings, conversation search, memory entries,
//!   usage summary) require a bearer with `session:read`; `PUT /api/settings`
//!   and `PUT /api/projects/{id}/notes` require `session:operate` and publish
//!   to the WS event bus. Reads and writes go through the embedded
//!   `state.sqlite`.
//! - `/api/v1/*` stateful mutations (`PUT projects/{id}/notes`,
//!   `POST`/`PATCH`/`DELETE` projects and threads,
//!   `POST threads/{id}/runtime-events`, `POST`/`DELETE` schedules
//!   and PR watches, `POST`/`DELETE` memory entries, `POST` usage events)
//!   require `session:operate`, dispatch the matching writer op, and publish
//!   the live event under the writer lock.
//! - `GET /api/v1/auth/sessions` (`session:read`) lists sanitized paired
//!   sessions and `DELETE /api/v1/auth/sessions/{id}` (`session:operate`)
//!   revokes one, publishing `auth-session-revoked`.
//! - `GET /api/v1/supervisor/sessions`, `.../providers/{id}/plan`, and
//!   `.../skills` (`session:read`) project the live session registry, typed
//!   provider launch plans, and bounded `SKILL.md` scans; `.../skills` takes
//!   an optional `?root=<dir>` and refuses a root outside the host skills
//!   tree and registered projects. The default `<base_dir>/skills` root is
//!   refused when it is itself a symlink.
//! - `POST /api/v1/attachments` (`session:operate`) stores a strict,
//!   content-addressed upload; `GET /api/v1/attachments/{id}` (`session:read`)
//!   serves the raw bytes with a one-year immutable cache policy.
//! - `POST /v1/agent-event` is the loopback-only hook ingress. It requires
//!   the bearer hook secret, caps the body at 64 KiB, validates the universal
//!   agent-event envelope through `HookCoordinator` (426 for an older
//!   protocol, 200 `downgraded` for a newer one, 400 for a shape violation),
//!   and publishes accepted events with their normalized status/attention
//!   transition onto the bus. It is disabled (404) unless
//!   `--hook-ingress`/a hook secret configures it.
//! - `GET /ws` upgrades (ticket-authed) to the RFC 6455 endpoint in `ws`,
//!   with `afterSeq`/`epoch` replay against the in-memory event log.
//! - With `--web-root`, allowlisted static assets and the SPA fallback are
//!   served by `static_web`; everything else is
//!   `404 {"error":{"code":"not_found","message":...}}`.
//!
//! Connections run on a bounded thread per accepted socket (64 concurrent
//! handlers) so one slow or upgraded connection cannot starve the rest.

use std::collections::HashSet;
use std::io::{self, ErrorKind, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use poracode_supervisor::hook_coordinator::{
    AgentEventDisposition, HookCoordinator, HookEventRejection,
};
use poracode_supervisor::{
    AcpProviderManifest, DispatcherError, ProviderClass, ProviderRuntimeDispatcher, RuntimeLane,
    RuntimeLaunchPlan, SupervisorSession, SupervisorSessionRegistry,
};

use crate::attachments::{AttachmentError, AttachmentStore};
use crate::auth::{AuthStore, parse_bearer};
use crate::db::{EmbeddedDb, ProjectNotesSave, SingleHistoryItem};
use crate::events::EventBus;
use crate::static_web::{StaticOutcome, StaticWeb, is_reserved, normalized_path};
use crate::supervisor_bridge::SupervisorBridgeClient;

/// Max concurrent connection handlers (upgrade connections hold a slot).
const MAX_HANDLERS: usize = 128;
/// Max concurrent upgraded WebSocket connections; long-lived upgrades must
/// not be able to exhaust `MAX_HANDLERS` and starve the HTTP API.
pub(crate) const MAX_WS_HANDLERS: u64 = 64;
/// Max request-head bytes read before headers must terminate.
const MAX_HEAD_BYTES: usize = 128 * 1024;
/// Max request body bytes buffered for ordinary JSON payloads. Attachment
/// uploads get [`crate::attachments::MAX_UPLOAD_BODY_BYTES`] instead; see
/// [`head_allows_large_body`].
const MAX_BODY_BYTES: usize = 1024 * 1024;
/// Total wall-clock budget for reading one request head plus body. Per-read
/// socket timeouts alone let a slow-drip peer keep a handler forever.
const REQUEST_READ_DEADLINE: Duration = Duration::from_secs(15);

/// Standalone control servers may run without writable profile storage.
fn read_or_create_identity(base_dir: &Path, default_label: &str) -> (String, String) {
    match crate::remote_profile::identity(base_dir, default_label) {
        Ok(v) => (
            v["desktopId"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            v["label"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(default_label)
                .to_owned(),
        ),
        Err(_) => (uuid::Uuid::new_v4().to_string(), default_label.to_owned()),
    }
}

#[cfg(test)]
fn read_or_create_desktop_id(base_dir: &Path) -> String {
    read_or_create_identity(base_dir, "Poracode hostd").0
}

/// Transport stream for HTTP and upgraded WebSocket connections: either raw
/// loopback/LAN TCP or a `rustls::ServerConnection` over TCP.
pub(crate) struct TlsStreamState {
    conn: rustls::ServerConnection,
    tcp: TcpStream,
}

pub(crate) enum HttpStream {
    Plain(TcpStream),
    Tls(Arc<Mutex<TlsStreamState>>),
}

impl From<TcpStream> for HttpStream {
    fn from(stream: TcpStream) -> Self {
        Self::Plain(stream)
    }
}

impl HttpStream {
    pub(crate) fn from_tls(conn: rustls::ServerConnection, tcp: TcpStream) -> Self {
        Self::Tls(Arc::new(Mutex::new(TlsStreamState { conn, tcp })))
    }

    pub(crate) fn try_clone(&self) -> io::Result<Self> {
        match self {
            Self::Plain(tcp) => tcp.try_clone().map(Self::Plain),
            Self::Tls(state) => Ok(Self::Tls(Arc::clone(state))),
        }
    }

    pub(crate) fn set_nodelay(&self, nodelay: bool) -> io::Result<()> {
        match self {
            Self::Plain(tcp) => tcp.set_nodelay(nodelay),
            Self::Tls(state) => state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .tcp
                .set_nodelay(nodelay),
        }
    }

    pub(crate) fn set_nonblocking(&self, nonblocking: bool) -> io::Result<()> {
        match self {
            Self::Plain(tcp) => tcp.set_nonblocking(nonblocking),
            Self::Tls(state) => state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .tcp
                .set_nonblocking(nonblocking),
        }
    }

    pub(crate) fn set_read_timeout(&self, dur: Option<Duration>) -> io::Result<()> {
        match self {
            Self::Plain(tcp) => tcp.set_read_timeout(dur),
            Self::Tls(state) => state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .tcp
                .set_read_timeout(dur),
        }
    }

    pub(crate) fn set_write_timeout(&self, dur: Option<Duration>) -> io::Result<()> {
        match self {
            Self::Plain(tcp) => tcp.set_write_timeout(dur),
            Self::Tls(state) => state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .tcp
                .set_write_timeout(dur),
        }
    }

    pub(crate) fn shutdown(&self, how: Shutdown) -> io::Result<()> {
        match self {
            Self::Plain(tcp) => tcp.shutdown(how),
            Self::Tls(state) => state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .tcp
                .shutdown(how),
        }
    }
}

#[cfg(unix)]
impl std::os::fd::AsRawFd for HttpStream {
    fn as_raw_fd(&self) -> std::os::fd::RawFd {
        match self {
            Self::Plain(tcp) => tcp.as_raw_fd(),
            Self::Tls(state) => state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .tcp
                .as_raw_fd(),
        }
    }
}

impl Read for HttpStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            Self::Plain(tcp) => tcp.read(buf),
            Self::Tls(state) => {
                let mut guard = state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let inner = &mut *guard;
                while inner.conn.wants_write() {
                    match inner.conn.write_tls(&mut inner.tcp) {
                        Ok(0) => break,
                        Ok(_) => {}
                        Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                        Err(e) if e.kind() == ErrorKind::WouldBlock => break,
                        Err(e) => return Err(e),
                    }
                }
                loop {
                    match inner.conn.reader().read(buf) {
                        Ok(n) => return Ok(n),
                        Err(e) if e.kind() == ErrorKind::WouldBlock => {
                            let read_n = loop {
                                match inner.conn.read_tls(&mut inner.tcp) {
                                    Ok(n) => break n,
                                    Err(err) if err.kind() == ErrorKind::Interrupted => continue,
                                    Err(err) => return Err(err),
                                }
                            };
                            if read_n == 0 {
                                return Ok(0);
                            }
                            inner
                                .conn
                                .process_new_packets()
                                .map_err(|err| io::Error::new(ErrorKind::InvalidData, err))?;
                        }
                        Err(e) => return Err(e),
                    }
                }
            }
        }
    }
}

impl Write for HttpStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            Self::Plain(tcp) => tcp.write(buf),
            Self::Tls(state) => {
                let mut guard = state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let inner = &mut *guard;
                while inner.conn.wants_write() {
                    match inner.conn.write_tls(&mut inner.tcp) {
                        Ok(0) => {
                            return Err(io::Error::new(ErrorKind::WriteZero, "TLS write zero"));
                        }
                        Ok(_) => {}
                        Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                        Err(e) => return Err(e),
                    }
                }
                let n = inner.conn.writer().write(buf)?;
                while inner.conn.wants_write() {
                    match inner.conn.write_tls(&mut inner.tcp) {
                        Ok(0) => break,
                        Ok(_) => {}
                        Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                        Err(e) if e.kind() == ErrorKind::WouldBlock => break,
                        Err(e) => return Err(e),
                    }
                }
                Ok(n)
            }
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            Self::Plain(tcp) => tcp.flush(),
            Self::Tls(state) => {
                let mut guard = state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let inner = &mut *guard;
                inner.conn.writer().flush()?;
                while inner.conn.wants_write() {
                    match inner.conn.write_tls(&mut inner.tcp) {
                        Ok(0) => {
                            return Err(io::Error::new(ErrorKind::WriteZero, "TLS write zero"));
                        }
                        Ok(_) => {}
                        Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                        Err(e) => return Err(e),
                    }
                }
                inner.tcp.flush()
            }
        }
    }
}

/// State advertised by `/metrics` and shared by the HTTP handlers.
pub struct ServerState {
    owner_generation: String,
    started: Instant,
    requests_total: AtomicU64,
    helpers: Value,
    db: Option<Arc<EmbeddedDb>>,
    auth: Option<Arc<AuthStore>>,
    web: Option<Arc<StaticWeb>>,
    native_supervisor: Option<Arc<crate::native_supervisor::NativeSupervisor>>,
    supervisor_bridge: Option<Arc<SupervisorBridgeClient>>,
    supervisor_sessions: Option<Arc<SupervisorSessionRegistry>>,
    provider_dispatcher: Option<Arc<ProviderRuntimeDispatcher>>,
    settings: Option<Arc<crate::settings_authority::SettingsAuthority>>,
    durable: Option<Arc<crate::durable::DurableServices>>,
    uploads: Option<Arc<Mutex<crate::managed_upload::Uploads>>>,
    local_images: Option<Arc<Mutex<crate::local_image::LocalImages>>>,
    image_store: Option<Arc<Mutex<crate::image_store::ImageStore>>>,
    child_media: Option<Arc<Mutex<crate::child_media::ChildMedia>>>,
    app_controls: Option<Arc<crate::app_controls::AppControlsMcpServer>>,
    computer_use: Option<Arc<crate::computer_use::ComputerUseService>>,
    hook_secret: Option<String>,
    ws_active: Arc<AtomicU64>,
    ws_revocations: crate::ws::WsRevocationRegistry,
    ws_wakers: crate::ws::WsShutdownWakers,
    events: Arc<EventBus>,
    listen: Option<SocketAddr>,
    base_dir: Option<PathBuf>,
    identity: Mutex<Option<(String, String)>>,
    exchange_limits: Mutex<crate::managed_auth::ExchangeLimits>,
    host_mode: String,
    app_version: String,
    tls_enabled: bool,
    advertised_http_base_url: Mutex<Option<String>>,
    service_support: Option<Arc<crate::desktop_ipc::service_rpc::EmbeddedServiceSupport>>,
    native_requests: Option<Arc<crate::desktop_ipc::protocol::NativeRequestManager>>,
    host_capabilities: Arc<Mutex<Option<Value>>>,
}

impl ServerState {
    /// Start accounting from `helpers` (already-rendered JSON) and capture
    /// the uptime origin now. No database/auth/web surface until the
    /// `with_*` builders attach one.
    pub fn new(owner_generation: String, helpers: Value) -> Self {
        ServerState {
            owner_generation,
            started: Instant::now(),
            requests_total: AtomicU64::new(0),
            helpers,
            db: None,
            auth: None,
            web: None,
            native_supervisor: None,
            supervisor_bridge: None,
            supervisor_sessions: None,
            provider_dispatcher: None,
            settings: None,
            durable: None,
            uploads: None,
            local_images: None,
            image_store: None,
            child_media: None,
            app_controls: None,
            computer_use: None,
            hook_secret: None,
            ws_active: Arc::new(AtomicU64::new(0)),
            ws_revocations: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            ws_wakers: Arc::new(std::sync::Mutex::new(Vec::new())),
            events: Arc::new(EventBus::new()),
            listen: None,
            base_dir: None,
            identity: Mutex::new(None),
            exchange_limits: Mutex::new(crate::managed_auth::ExchangeLimits::default()),
            host_mode: "helper".to_owned(),
            app_version: crate::HELPER_VERSION.to_owned(),
            tls_enabled: false,
            advertised_http_base_url: Mutex::new(None),
            service_support: None,
            native_requests: None,
            host_capabilities: Arc::new(Mutex::new(None)),
        }
    }

    /// Set the advertised host mode (`desktop`, `helper`, or `cli`).
    pub fn with_host_mode(mut self, host_mode: impl Into<String>) -> Self {
        self.host_mode = host_mode.into();
        self
    }

    /// Set the advertised application version (`package.json` / desktop app version).
    pub fn with_app_version(mut self, app_version: impl Into<String>) -> Self {
        let trimmed = app_version.into().trim().to_owned();
        if !trimmed.is_empty() {
            self.app_version = trimmed;
        }
        self
    }

    /// Mark whether the listener terminates TLS (`https://` / `wss://` descriptors).
    pub fn with_tls_enabled(mut self, tls_enabled: bool) -> Self {
        self.tls_enabled = tls_enabled;
        self
    }

    /// Override the advertised HTTP base URL returned by `descriptor_urls()`.
    pub fn with_advertised_http_base_url(self, url: Option<String>) -> Self {
        self.set_advertised_http_base_url(url);
        self
    }

    /// Update the advertised HTTP base URL returned by `descriptor_urls()`.
    pub fn set_advertised_http_base_url(&self, url: Option<String>) {
        let normalized = url.and_then(|u| {
            let trimmed = u.trim().trim_end_matches('/').to_owned();
            (!trimmed.is_empty()).then_some(trimmed)
        });
        *self
            .advertised_http_base_url
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = normalized;
    }

    /// Attach desktop service support (update status cache, window presence).
    pub fn with_service_support(
        mut self,
        support: Arc<crate::desktop_ipc::service_rpc::EmbeddedServiceSupport>,
    ) -> Self {
        self.service_support = Some(support);
        self
    }

    /// Attach desktop native request manager for main-process callbacks.
    pub fn with_native_requests(
        mut self,
        native_requests: Arc<crate::desktop_ipc::protocol::NativeRequestManager>,
    ) -> Self {
        self.native_requests = Some(native_requests);
        self
    }

    /// Attach shared host capabilities snapshot for `/api/host/describe`.
    pub fn with_host_capabilities(mut self, caps: Arc<Mutex<Option<Value>>>) -> Self {
        self.host_capabilities = caps;
        self
    }

    /// Attach the host data root: the descriptor's `desktopId` is persisted
    /// in `<base_dir>/remote-access-identity.json` (see
    /// `read_or_create_desktop_id`) so it survives restarts.
    pub fn with_base_dir(mut self, base_dir: PathBuf) -> Self {
        self.base_dir = Some(base_dir);
        self
    }

    /// Host-and-port HTTP and WS base URLs for descriptor / v3 handlers.
    fn descriptor_urls(&self) -> (String, String) {
        if let Some(base) = self
            .advertised_http_base_url
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
        {
            let ws_base = if let Some(rest) = base.strip_prefix("https://") {
                format!("wss://{rest}")
            } else if let Some(rest) = base.strip_prefix("http://") {
                format!("ws://{rest}")
            } else {
                base.clone()
            };
            return (base, ws_base);
        }
        let (host, port) = match self.listen {
            Some(addr) if !addr.ip().is_unspecified() => (addr.ip().to_string(), addr.port()),
            Some(addr) => ("127.0.0.1".to_owned(), addr.port()),
            None => ("127.0.0.1".to_owned(), 0),
        };
        let host_header = if host.contains(':') {
            format!("[{host}]")
        } else {
            host
        };
        let http_scheme = if self.tls_enabled { "https" } else { "http" };
        let ws_scheme = if self.tls_enabled { "wss" } else { "ws" };
        (
            format!("{http_scheme}://{host_header}:{port}"),
            format!("{ws_scheme}://{host_header}:{port}"),
        )
    }

    /// Borrowed Remote-v3 dispatch context referencing host subsystems.
    fn v3_context<'a>(
        &'a self,
        desktop_id: &'a str,
        host_label: &'a str,
        http_base_url: &'a str,
        ws_base_url: &'a str,
        direct_loopback_peer: bool,
    ) -> crate::http_v3::V3DispatchContext<'a> {
        crate::http_v3::V3DispatchContext {
            owner_generation: &self.owner_generation,
            desktop_id,
            host_label,
            host_mode: &self.host_mode,
            app_version: &self.app_version,
            http_base_url,
            ws_base_url,
            direct_loopback_peer,
            db: self.db.as_deref(),
            auth: self.auth.as_deref(),
            settings: self.settings.as_deref(),
            events: &self.events,
            native_supervisor: self.native_supervisor.as_deref(),
            supervisor_bridge: self.supervisor_bridge.as_deref(),
            supervisor_sessions: self.supervisor_sessions.as_deref(),
            provider_dispatcher: self.provider_dispatcher.as_deref(),
            base_dir: self.base_dir.as_deref(),
            durable: self.durable.as_deref(),
            uploads: self.uploads.as_deref(),
            local_images: self.local_images.as_deref(),
            image_store: self.image_store.as_deref(),
            child_media: self.child_media.as_deref(),
            uptime_ms: self.uptime_ms(),
            requests_total: self.requests_total(),
            ws_active: self.ws_active(),
            helpers: Some(&self.helpers),
            service_support: self.service_support.as_deref(),
            native_requests: self.native_requests.as_deref(),
            host_capabilities: Some(&self.host_capabilities),
            computer_use: self.computer_use.as_deref(),
        }
    }

    /// Session ids currently holding at least one live WebSocket connection.
    pub fn connected_session_ids(&self) -> HashSet<String> {
        crate::ws::connected_session_ids(&self.ws_revocations)
    }

    /// Access the live WebSocket revocation registry for session teardowns.
    pub(crate) fn ws_revocations(&self) -> &crate::ws::WsRevocationRegistry {
        &self.ws_revocations
    }

    /// The persisted descriptor `(desktopId, label)`, resolved once per process.
    /// Without a base dir this falls back to the owner generation and default label.
    fn resolve_identity(&self) -> (String, String) {
        let mut slot = self
            .identity
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(identity) = slot.as_ref() {
            return identity.clone();
        }
        let default_label = if self.host_mode == "desktop" {
            "Poracode Desktop"
        } else {
            "Poracode hostd"
        };
        let identity = match &self.base_dir {
            Some(dir) => read_or_create_identity(dir, default_label),
            None if self.owner_generation.is_empty() => {
                (crate::HELPER_NAME.to_owned(), default_label.to_owned())
            }
            None => (self.owner_generation.clone(), default_label.to_owned()),
        };
        *slot = Some(identity.clone());
        identity
    }

    /// Attach a specific event bus (tests); otherwise `new` creates one.
    pub fn with_events(mut self, events: Arc<EventBus>) -> Self {
        self.events = events;
        self
    }

    /// The WebSocket event bus shared by HTTP publishers and WS subscribers.
    pub fn events(&self) -> &Arc<EventBus> {
        &self.events
    }

    /// The public Remote-v3 environment descriptor (no auth): protocol 17,
    /// kind/runtime metadata, endpoint URLs for the bound listener, and the
    /// advertised hostd capabilities.
    pub fn environment_descriptor(&self) -> Value {
        let (http_base_url, ws_base_url) = self.descriptor_urls();
        let (desktop_id, host_label) = self.resolve_identity();
        let ctx = self.v3_context(
            &desktop_id,
            &host_label,
            &http_base_url,
            &ws_base_url,
            false,
        );
        crate::http_v3::session::build_environment_descriptor(&ctx)
    }

    /// Attach the embedded host database (`/api/*` reads).
    pub fn with_db(mut self, db: Arc<EmbeddedDb>) -> Self {
        self.db = Some(db);
        self
    }

    /// Attach the remote-access auth store (`/oauth/token`, bearers, tickets).
    pub fn with_auth(mut self, auth: Arc<AuthStore>) -> Self {
        self.auth = Some(auth);
        self
    }

    /// Attach the static web root (`--web-root`).
    pub fn with_web(mut self, web: Arc<StaticWeb>) -> Self {
        self.web = Some(web);
        self
    }

    /// Attach the embedded native Rust supervisor (Phase 6a).
    pub fn with_native_supervisor(
        mut self,
        native: Arc<crate::native_supervisor::NativeSupervisor>,
    ) -> Self {
        self.native_supervisor = Some(native);
        self
    }

    /// Attach the supervisor framed IPC bridge
    /// (`--supervisor-framed-addr`); without one the RPC route is 503.
    pub fn with_supervisor_bridge(mut self, bridge: Arc<SupervisorBridgeClient>) -> Self {
        self.supervisor_bridge = Some(bridge);
        self
    }

    /// Attach the live supervisor session registry
    /// (`GET /api/v1/supervisor/sessions`); without one the route is 503.
    pub fn with_supervisor_sessions(mut self, sessions: Arc<SupervisorSessionRegistry>) -> Self {
        self.supervisor_sessions = Some(sessions);
        self
    }

    /// Attach the provider runtime dispatcher
    /// (`GET /api/v1/supervisor/providers/{id}/plan`); without one the route
    /// is 503.
    pub fn with_provider_dispatcher(mut self, dispatcher: Arc<ProviderRuntimeDispatcher>) -> Self {
        self.provider_dispatcher = Some(dispatcher);
        self
    }

    /// Attach the loopback hook-ingress bearer secret; without one
    /// `POST /v1/agent-event` is disabled and answers 404.
    pub fn with_hook_secret(mut self, secret: String) -> Self {
        self.hook_secret = Some(secret);
        self
    }

    /// Attach the host settings authority.
    pub fn with_settings(
        mut self,
        settings: Arc<crate::settings_authority::SettingsAuthority>,
    ) -> Self {
        self.settings = Some(settings);
        self
    }

    /// Attach the durable background services coordinator.
    pub fn with_durable(mut self, durable: Arc<crate::durable::DurableServices>) -> Self {
        self.durable = Some(durable);
        self
    }

    /// Attach media/upload state managers used by Remote-v3 file endpoints.
    pub fn with_media_stores(
        mut self,
        uploads: Arc<Mutex<crate::managed_upload::Uploads>>,
        local_images: Arc<Mutex<crate::local_image::LocalImages>>,
        image_store: Arc<Mutex<crate::image_store::ImageStore>>,
        child_media: Arc<Mutex<crate::child_media::ChildMedia>>,
    ) -> Self {
        self.uploads = Some(uploads);
        self.local_images = Some(local_images);
        self.image_store = Some(image_store);
        self.child_media = Some(child_media);
        self
    }

    /// Attach the native `/mcp` app-controls server.
    pub fn with_app_controls(
        mut self,
        app_controls: Arc<crate::app_controls::AppControlsMcpServer>,
    ) -> Self {
        self.app_controls = Some(app_controls);
        self
    }

    /// Attach the host-owned [`crate::computer_use::ComputerUseService`].
    pub fn with_computer_use(
        mut self,
        computer_use: Arc<crate::computer_use::ComputerUseService>,
    ) -> Self {
        self.computer_use = Some(computer_use);
        self
    }

    /// Requests handled since startup, including the in-flight one.
    pub fn requests_total(&self) -> u64 {
        self.requests_total.load(Ordering::SeqCst)
    }

    /// Milliseconds since the state was created.
    pub fn uptime_ms(&self) -> u64 {
        u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    /// Active upgraded WebSocket connections.
    pub fn ws_active(&self) -> u64 {
        self.ws_active.load(Ordering::SeqCst)
    }

    /// Embedded DB schema version, when a database is attached.
    pub fn schema_version(&self) -> Option<i64> {
        self.db.as_ref().map(|db| db.schema_version())
    }
}

struct HandlerSlots {
    active: Mutex<usize>,
    freed: Condvar,
}

impl HandlerSlots {
    fn new() -> Self {
        HandlerSlots {
            active: Mutex::new(0),
            freed: Condvar::new(),
        }
    }

    fn acquire(&self, shutdown: &AtomicBool) -> bool {
        let mut active = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        loop {
            if shutdown.load(Ordering::SeqCst) {
                return false;
            }
            if *active < MAX_HANDLERS {
                *active += 1;
                return true;
            }
            let (guard, _) = self
                .freed
                .wait_timeout(active, Duration::from_millis(50))
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            active = guard;
        }
    }

    fn release(&self) {
        let mut active = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *active = active.saturating_sub(1);
        self.freed.notify_one();
    }
}

/// A bound, non-blocking HTTP listener. [`HttpServer::serve_with_signal`] polls
/// the shutdown flag between accepts and spawns one bounded handler thread per
/// accepted connection.
pub struct HttpServer {
    listener: TcpListener,
    state: Arc<ServerState>,
    shutdown: Arc<AtomicBool>,
    tls: Option<Arc<rustls::ServerConfig>>,
}

impl HttpServer {
    /// Bind `host:port` (port 0 picks a free port; read it back with
    /// [`HttpServer::local_addr`]).
    pub fn bind(host: &str, port: u16, state: ServerState) -> std::io::Result<Self> {
        Self::bind_with_tls(host, port, state, None)
    }

    /// Bind `host:port` with optional rustls TLS termination.
    pub fn bind_with_tls(
        host: &str,
        port: u16,
        mut state: ServerState,
        tls: Option<Arc<rustls::ServerConfig>>,
    ) -> std::io::Result<Self> {
        let listener = TcpListener::bind((host, port))?;
        state.listen = listener.local_addr().ok();
        if tls.is_some() {
            state.tls_enabled = true;
        }
        // Blocking listener: accept() returns immediately when a connection
        // arrives (no 10ms poll sleep); shutdown wakes it via a loopback
        // connect in `serve`'s watcher thread.
        Ok(HttpServer {
            listener,
            state: Arc::new(state),
            shutdown: Arc::new(AtomicBool::new(false)),
            tls,
        })
    }

    /// Borrow the server's shared [`ServerState`].
    pub fn state(&self) -> &Arc<ServerState> {
        &self.state
    }

    /// The bound address, with the effective port when 0 was requested.
    pub fn local_addr(&self) -> std::io::Result<SocketAddr> {
        self.listener.local_addr()
    }

    /// Active upgraded WebSocket connections (drain check on shutdown).
    pub fn ws_active(&self) -> u64 {
        self.state.ws_active()
    }

    fn shutdown_flag(&self) -> &Arc<AtomicBool> {
        &self.shutdown
    }

    /// Zero-wakeup evented HTTP server loop driven by
    /// [`crate::shutdown::ShutdownSignal`].
    pub fn serve_with_signal(
        &self,
        shutdown: &AtomicBool,
        signal: &crate::shutdown::ShutdownSignal,
    ) {
        let slots = Arc::new(HandlerSlots::new());
        self.shutdown.store(false, Ordering::SeqCst);
        let wake_addr = self
            .listener
            .local_addr()
            .ok()
            .map(crate::shutdown::wake_addr_for);
        let wake_local = Arc::clone(self.shutdown_flag());
        let ws_wakers = Arc::clone(&self.state.ws_wakers);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                signal.wait();
                wake_local.store(true, Ordering::SeqCst);
                crate::ws::wake_all_ws(&ws_wakers);
                if let Some(addr) = wake_addr {
                    let _ = TcpStream::connect(addr);
                }
            });
            self.accept_loop(shutdown, &slots);
            // If `accept_loop` returns early on a fatal socket error, ensure the
            // scoped watcher unblocks instead of hanging `thread::scope`.
            signal.trigger();
        });
    }

    fn accept_loop(&self, shutdown: &AtomicBool, slots: &Arc<HandlerSlots>) {
        loop {
            if shutdown.load(Ordering::SeqCst) {
                self.shutdown.store(true, Ordering::SeqCst);
                return;
            }
            match self.listener.accept() {
                Ok((stream, peer)) => {
                    let _ = stream.set_nodelay(true);
                    if shutdown.load(Ordering::SeqCst) {
                        self.shutdown.store(true, Ordering::SeqCst);
                        return;
                    }
                    if !slots.acquire(shutdown) {
                        self.shutdown.store(true, Ordering::SeqCst);
                        return;
                    }
                    let state = Arc::clone(&self.state);
                    let slots = Arc::clone(slots);
                    let shutdown_flag = Arc::clone(self.shutdown_flag());
                    let tls = self.tls.clone();
                    std::thread::spawn(move || {
                        handle_connection(stream, peer, state, &shutdown_flag, tls);
                        slots.release();
                    });
                }
                Err(error) => {
                    if shutdown.load(Ordering::SeqCst) {
                        self.shutdown.store(true, Ordering::SeqCst);
                        return;
                    }
                    eprintln!("poracode-hostd: accept error: {error}");
                    std::thread::sleep(Duration::from_millis(1));
                }
            }
        }
    }
}

/// One parsed HTTP request.
struct Request {
    method: String,
    raw_target: String,
    path: String,
    query: Vec<(String, String)>,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Request {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }

    fn query_param(&self, name: &str) -> Option<&str> {
        self.query
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }

    fn query_i64(&self, name: &str) -> Option<i64> {
        self.query_param(name)
            .and_then(|raw| raw.trim().parse::<i64>().ok())
    }

    fn query_usize(&self, name: &str) -> Option<usize> {
        self.query_param(name)
            .and_then(|raw| raw.trim().parse::<usize>().ok())
    }

    fn bearer_token(&self) -> Option<String> {
        parse_bearer(self.header("authorization"))
    }

    fn json_body(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }
}

/// What dispatch decided: a plain response, or a WebSocket upgrade whose
/// ticket was already consumed and whose capacity slot is already reserved.
enum Dispatch {
    Respond(Response),
    Upgrade {
        key: String,
        reservation: crate::ws::WsReservation,
        bus: Arc<EventBus>,
        after_seq: Option<u64>,
        declared_epoch: Option<String>,
        last_desktop_seq: Option<u64>,
        revocation: crate::ws::WsRevocation,
        options: crate::ws::WsConnectionOptions,
    },
    EnvProxyUpgrade {
        target: crate::environment_proxy::ProxyTarget,
        base_dir: PathBuf,
        headers: Vec<(String, String)>,
        key: String,
        reservation: crate::ws::WsReservation,
    },
    DevicePreviewWsUpgrade {
        binding: crate::device_workspace::PreviewTicketBinding,
        headers: Vec<(String, String)>,
        key: String,
        reservation: crate::ws::WsReservation,
    },
}

struct Response {
    status: u16,
    content_type: String,
    body: Vec<u8>,
    content_length: Option<usize>,
    cache_control: Option<String>,
    headers: Vec<(String, String)>,
}

impl From<crate::http_v3::V3Response> for Response {
    fn from(resp: crate::http_v3::V3Response) -> Self {
        Response {
            status: resp.status,
            content_type: resp.content_type,
            body: resp.body,
            content_length: resp.content_length,
            cache_control: resp.cache_control,
            headers: resp.headers,
        }
    }
}

impl Response {
    fn json(status: u16, value: Value) -> Self {
        Response {
            status,
            content_type: "application/json".to_owned(),
            body: value.to_string().into_bytes(),
            content_length: None,
            cache_control: None,
            headers: Vec::new(),
        }
    }

    /// A raw immutable attachment body: one-year private caching, with the
    /// content length pinned so HEAD can report it without a body.
    fn attachment(content_type: &str, body: Vec<u8>) -> Self {
        Response {
            status: 200,
            content_type: content_type.to_owned(),
            content_length: Some(body.len()),
            body,
            cache_control: Some("private, max-age=31536000, immutable".to_owned()),
            headers: Vec::new(),
        }
    }

    fn error(status: u16, code: &str) -> Self {
        Self::error_with_message(status, code, default_error_message(code))
    }

    fn error_with_message(status: u16, code: &str, message: &str) -> Self {
        Self::json(
            status,
            json!({ "error": { "code": code, "message": message } }),
        )
    }

    fn from_auth(error: crate::auth::AuthError) -> Self {
        // Typed auth refusals carry client-safe text; storage failures keep a
        // generic message so host paths never reach the wire.
        if error.code == "internal_error" {
            Self::error(error.status, "internal_error")
        } else {
            Self::error_with_message(error.status, error.code, &error.message)
        }
    }
}

/// Human-readable default for wire error codes without a typed message.
fn default_error_message(code: &str) -> &'static str {
    match code {
        "not_found" => "Not found.",
        "forbidden" => "Forbidden.",
        "metrics_loopback_only" => "Metrics are available only to loopback clients.",
        "invalid_websocket_upgrade" => "Invalid WebSocket upgrade request.",
        "missing_websocket_key" => "Missing Sec-WebSocket-Key header.",
        "ws_capacity" => "Too many active WebSocket connections.",
        "invalid_websocket_ticket" => "Invalid WebSocket ticket.",
        "invalid_access_token" => "Invalid access token.",
        "auth_not_configured" => "Remote access auth is not configured.",
        "internal_error" => "Internal server error.",
        "database_not_configured" => "The host database is not configured.",
        "database_error" => "The host database read failed.",
        "thread_not_found" => "Thread not found.",
        "project_not_found" => "Project not found.",
        "item_not_found" => "History item not found.",
        "settings_conflict" => "Settings were changed since the expected version.",
        "forbidden_setting_key" => "Settings contain a forbidden secret key.",
        "invalid_settings" => "Settings must be a JSON object.",
        "invalid_notes" => "Project notes must be a JSON object.",
        "project_notes_conflict" => "Project notes changed since they were read.",
        "invalid_schedule" => "The request body is not a valid schedule write.",
        "invalid_pr_watch" => "The request body is not a valid PR watch write.",
        "invalid_project" => "The request body is not a valid project write.",
        "invalid_thread" => "The request body is not a valid thread write.",
        "invalid_request" => "The request body is not a recognized notes write.",
        "unsupported_grant_type" => "Unsupported grant type.",
        "invalid_search_query" => "Conversation search requires a non-empty q.",
        "request_head_too_large" => "Request head is too large.",
        "request_body_too_large" => "Request body is too large.",
        "request_timeout" => "The request was not received in time.",
        "malformed_request" => "The HTTP request is malformed.",
        "supervisor_bridge_not_configured" => "The supervisor bridge is not configured.",
        "supervisor_bridge_error" => "The supervisor request failed.",
        "supervisor_sessions_not_configured" => {
            "The supervisor session registry is not configured."
        }
        "provider_dispatcher_not_configured" => {
            "The provider runtime dispatcher is not configured."
        }
        "provider_not_found" => "Provider not found.",
        "invalid_provider_id" => "Invalid provider id.",
        "forbidden_skill_root" => "The skill root is outside the allowed host directories.",
        "attachments_not_configured" => "Attachment storage is not configured.",
        "invalid_attachment" => "The request is not a valid attachment upload.",
        "attachment_too_large" => "The attachment exceeds the 16 MiB limit.",
        "attachment_not_found" => "Attachment not found.",
        "attachment_store_error" => "The attachment could not be stored or read.",
        _ => "Request failed.",
    }
}

fn handle_connection(
    tcp: TcpStream,
    peer: SocketAddr,
    state: Arc<ServerState>,
    shutdown: &AtomicBool,
    tls: Option<Arc<rustls::ServerConfig>>,
) {
    state.requests_total.fetch_add(1, Ordering::SeqCst);
    // Accepted sockets can inherit the listener's non-blocking mode
    // (macOS/BSD); handlers block, so clear it before any read.
    let _ = tcp.set_nonblocking(false);
    let _ = tcp.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = tcp.set_write_timeout(Some(Duration::from_secs(10)));
    let mut stream = if let Some(cfg) = tls {
        let Ok(mut conn) = rustls::ServerConnection::new(cfg) else {
            return;
        };
        let mut tcp = tcp;
        while conn.is_handshaking() {
            if conn.complete_io(&mut tcp).is_err() {
                return;
            }
        }
        HttpStream::from_tls(conn, tcp)
    } else {
        HttpStream::Plain(tcp)
    };
    let (head, body, leftover) = match read_request_head(&mut stream, REQUEST_READ_DEADLINE) {
        HeadRead::Complete(head, body, leftover) => (head, body, leftover),
        HeadRead::Oversized => {
            let response = Response::error(431, "request_head_too_large");
            write_response(&mut stream, &response, "GET");
            return;
        }
        HeadRead::BodyTooLarge => {
            let response = Response::error(413, "request_body_too_large");
            write_response(&mut stream, &response, "GET");
            return;
        }
        HeadRead::Malformed => {
            let response = Response::error(400, "malformed_request");
            write_response(&mut stream, &response, "GET");
            return;
        }
        HeadRead::TimedOut => {
            let response = Response::error(408, "request_timeout");
            write_response(&mut stream, &response, "GET");
            return;
        }
        // A truncated head/body never becomes a request: close without a
        // response rather than dispatch bytes we did not fully receive.
        HeadRead::Incomplete => return,
    };
    let request = parse_request(&head, body);
    match dispatch(&request, peer, &state) {
        Dispatch::Respond(mut response) => {
            finalize_http_response(&request, &mut response);
            write_response(&mut stream, &response, &request.method);
        }
        Dispatch::Upgrade {
            key,
            reservation,
            bus,
            after_seq,
            declared_epoch,
            last_desktop_seq,
            revocation,
            options,
        } => {
            crate::ws::serve_connection_v3(
                stream,
                leftover,
                &key,
                reservation,
                shutdown,
                &bus,
                crate::ws::ReplayCursor {
                    after_seq,
                    declared_epoch,
                    last_desktop_seq,
                },
                revocation,
                options,
            );
        }
        Dispatch::EnvProxyUpgrade {
            target,
            base_dir,
            headers,
            key,
            reservation,
        } => {
            crate::environment_proxy::serve_env_ws_proxy(
                &base_dir,
                &target,
                stream,
                leftover,
                &headers,
                &key,
                reservation,
                shutdown,
            );
        }
        Dispatch::DevicePreviewWsUpgrade {
            binding,
            headers,
            key,
            reservation,
        } => {
            crate::device_workspace::serve_preview_ws_proxy(
                &binding,
                stream,
                leftover,
                &headers,
                &key,
                reservation,
                shutdown,
            );
        }
    }
}

fn is_compressible_content_type(content_type: &str) -> bool {
    let media_type = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    media_type == "application/json"
        || media_type.starts_with("text/")
        || media_type == "application/javascript"
        || media_type == "image/svg+xml"
}

fn accepts_gzip(header: Option<&str>) -> bool {
    let Some(header) = header else {
        return false;
    };
    for part in header.split(',') {
        let mut segments = part.split(';');
        let encoding = segments.next().unwrap_or("").trim().to_ascii_lowercase();
        if encoding != "gzip" && encoding != "x-gzip" {
            continue;
        }
        let mut q_value = 1.0_f32;
        for param in segments {
            let Some((key, raw_val)) = param.split_once('=') else {
                continue;
            };
            if key.trim().eq_ignore_ascii_case("q")
                && let Ok(parsed) = raw_val.trim().parse::<f32>()
            {
                q_value = parsed;
            }
        }
        if q_value > 0.0 {
            return true;
        }
    }
    false
}

fn normalize_etag_token(raw: &str) -> &str {
    let trimmed = raw.trim();
    let without_weak = trimmed
        .strip_prefix("W/")
        .or_else(|| trimmed.strip_prefix("w/"))
        .unwrap_or(trimmed);
    without_weak.trim().trim_matches('"')
}

fn if_none_match_matches(header: Option<&str>, etag: &str) -> bool {
    let Some(header) = header else {
        return false;
    };
    let target = normalize_etag_token(etag);
    header.split(',').any(|candidate| {
        let token = candidate.trim();
        token == "*" || (!target.is_empty() && normalize_etag_token(token) == target)
    })
}

fn sha256_hex_digest(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn finalize_http_response(request: &Request, response: &mut Response) {
    if response.status != 200 || response.content_length.is_some() {
        return;
    }

    if (request.method == "GET" || request.method == "HEAD")
        && response.content_type.starts_with("application/json")
        && !response.body.is_empty()
    {
        let existing_etag = response
            .headers
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case("etag"))
            .map(|(_, value)| value.clone());
        let etag = match existing_etag {
            Some(tag) => tag,
            None => {
                let tag = format!("\"{}\"", sha256_hex_digest(&response.body));
                response.headers.push(("ETag".to_owned(), tag.clone()));
                tag
            }
        };
        if if_none_match_matches(request.header("if-none-match"), &etag) {
            response.status = 304;
            response.body.clear();
            response
                .headers
                .retain(|(name, _)| !name.eq_ignore_ascii_case("content-encoding"));
            return;
        }
    }

    let has_content_encoding = response
        .headers
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case("content-encoding"));
    if request.method != "HEAD"
        && response.body.len() >= 1024
        && is_compressible_content_type(&response.content_type)
        && !has_content_encoding
        && accepts_gzip(request.header("accept-encoding"))
    {
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        if encoder.write_all(&response.body).is_ok()
            && let Ok(compressed) = encoder.finish()
        {
            response.body = compressed;
            response
                .headers
                .push(("Content-Encoding".to_owned(), "gzip".to_owned()));
            let has_vary_accept_encoding = response.headers.iter().any(|(name, value)| {
                name.eq_ignore_ascii_case("vary")
                    && value
                        .split(',')
                        .any(|part| part.trim().eq_ignore_ascii_case("accept-encoding"))
            });
            if !has_vary_accept_encoding {
                response
                    .headers
                    .push(("Vary".to_owned(), "Accept-Encoding".to_owned()));
            }
        }
    }
}

fn write_response(stream: &mut HttpStream, response: &Response, method: &str) {
    let reason = reason_for(response.status);
    let content_length = response.content_length.unwrap_or(response.body.len());
    let mut head = format!(
        "HTTP/1.1 {} {reason}\r\nContent-Type: {}\r\n",
        response.status, response.content_type
    );
    // JSON/auth/API bodies are per-request state: never store them. Every
    // response forbids content sniffing (including static assets).
    if let Some(cache_control) = &response.cache_control {
        head.push_str(&format!("Cache-Control: {cache_control}\r\n"));
    } else if response.content_type.starts_with("application/json") {
        head.push_str("Cache-Control: no-store\r\n");
    }
    for (name, value) in &response.headers {
        let safe_name = name.replace(['\r', '\n', ':'], "");
        let safe_val = value.replace(['\r', '\n'], "");
        if !safe_name.is_empty() {
            head.push_str(&format!("{safe_name}: {safe_val}\r\n"));
        }
    }
    let has_nosniff = response
        .headers
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case("x-content-type-options"));
    if has_nosniff {
        head.push_str(&format!(
            "Content-Length: {content_length}\r\nConnection: close\r\n\r\n"
        ));
    } else {
        head.push_str(&format!(
            "X-Content-Type-Options: nosniff\r\nContent-Length: {content_length}\r\nConnection: close\r\n\r\n"
        ));
    }
    if stream.write_all(head.as_bytes()).is_err() {
        return;
    }
    if method != "HEAD" && !response.body.is_empty() {
        let _ = stream.write_all(&response.body);
    }
    let _ = stream.flush();
}

fn reason_for(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        204 => "No Content",
        206 => "Partial Content",
        304 => "Not Modified",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        408 => "Request Timeout",
        413 => "Payload Too Large",
        416 => "Range Not Satisfiable",
        426 => "Upgrade Required",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "OK",
    }
}

/// Outcome of reading a request head and body.
enum HeadRead {
    Complete(Vec<u8>, Vec<u8>, Vec<u8>),
    /// No `\r\n\r\n` terminator arrived within `MAX_HEAD_BYTES`; the caller
    /// answers 431 and closes without dispatching the truncated head.
    Oversized,
    /// `Content-Length` exceeded `MAX_BODY_BYTES`; answered with 413.
    BodyTooLarge,
    /// The terminated head was not a plausible HTTP/1.x request or carried an
    /// unparseable `Content-Length`; answered with 400.
    Malformed,
    /// The total head+body read budget elapsed; answered with 408.
    TimedOut,
    /// EOF or a transport error before the head/body was complete; the caller
    /// closes without dispatching a partial request.
    Incomplete,
}

/// One non-blocking step of the deadline-bounded request read.
enum ReadStep {
    Data(usize),
    Timeout,
    Error,
}

/// Read once, narrowing the socket timeout to the remaining total budget so a
/// slow-drip peer cannot hold the handler past `deadline`.
fn read_step(stream: &mut HttpStream, buffer: &mut [u8], deadline: Instant) -> ReadStep {
    let now = Instant::now();
    if now >= deadline {
        return ReadStep::Timeout;
    }
    let timeout = (deadline - now).min(Duration::from_secs(5));
    if stream
        .set_read_timeout(Some(timeout.max(Duration::from_millis(1))))
        .is_err()
    {
        return ReadStep::Error;
    }
    match stream.read(buffer) {
        Ok(count) => ReadStep::Data(count),
        Err(error)
            if error.kind() == std::io::ErrorKind::WouldBlock
                || error.kind() == std::io::ErrorKind::TimedOut =>
        {
            ReadStep::Timeout
        }
        Err(_) => ReadStep::Error,
    }
}

/// Read a request head (up to `\r\n\r\n`) plus exactly `Content-Length`
/// body bytes within a total wall-clock `deadline`. Extra bytes past the body
/// (pipelined WS frames) are returned as `leftover` for the upgrade handler.
fn read_request_head(stream: &mut HttpStream, deadline: Duration) -> HeadRead {
    let deadline = Instant::now() + deadline;
    let mut data: Vec<u8> = Vec::new();
    let mut buffer = [0u8; 8192];
    let head_end = loop {
        if let Some(pos) = data.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if data.len() >= MAX_HEAD_BYTES {
            return HeadRead::Oversized;
        }
        match read_step(stream, &mut buffer, deadline) {
            ReadStep::Data(0) => return HeadRead::Incomplete,
            ReadStep::Data(count) => data.extend_from_slice(&buffer[..count]),
            ReadStep::Timeout => return HeadRead::TimedOut,
            ReadStep::Error => return HeadRead::Incomplete,
        }
    };
    if head_end > MAX_HEAD_BYTES {
        return HeadRead::Oversized;
    }
    let head: Vec<u8> = data.drain(..head_end).collect();
    if !plausible_head(&head) {
        return HeadRead::Malformed;
    }
    let Some(content_length) = content_length_of(&head) else {
        return HeadRead::Malformed;
    };
    let body_limit = if head_allows_large_body(&head) {
        crate::attachments::MAX_UPLOAD_BODY_BYTES
    } else {
        MAX_BODY_BYTES
    };
    if content_length > body_limit {
        return HeadRead::BodyTooLarge;
    }
    while data.len() < content_length {
        match read_step(stream, &mut buffer, deadline) {
            ReadStep::Data(0) => return HeadRead::Incomplete,
            ReadStep::Data(count) => data.extend_from_slice(&buffer[..count]),
            ReadStep::Timeout => return HeadRead::TimedOut,
            ReadStep::Error => return HeadRead::Incomplete,
        }
    }
    let body_len = content_length.min(data.len());
    let leftover = data.split_off(body_len);
    let body = data;
    HeadRead::Complete(head, body, leftover)
}

/// Attachment uploads are the one route allowed a body larger than
/// [`MAX_BODY_BYTES`]: only an exact `POST /api/v1/attachments` request line
/// gets the base64-expanded cap, so every other route keeps the small limit.
fn head_allows_large_body(head: &[u8]) -> bool {
    let text = String::from_utf8_lossy(head);
    let Some(request_line) = text.lines().next() else {
        return false;
    };
    let mut parts = request_line.split_whitespace();
    let (Some(method), Some(target)) = (parts.next(), parts.next()) else {
        return false;
    };
    if method != "POST" {
        return false;
    }
    let path = normalized_path(target.split_once('?').map_or(target, |(path, _)| path));
    path == "/api/v1/attachments"
        || path == "/api/files/attachment"
        || (path.starts_with("/api/files/attachment-uploads/") && path.ends_with("/chunk"))
        || (path.starts_with("/api/thread-transfers/") && path.ends_with("/package"))
}

/// A request line with exactly method, target, and an `HTTP/1.x` version.
fn plausible_head(head: &[u8]) -> bool {
    let text = String::from_utf8_lossy(head);
    let Some(request_line) = text.lines().next() else {
        return false;
    };
    let mut parts = request_line.split_whitespace();
    let (Some(method), Some(target), Some(version), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    !method.is_empty() && !target.is_empty() && version.starts_with("HTTP/1.")
}

/// Parse `Content-Length` (default 0); `None` when a value is not a number.
fn content_length_of(head: &[u8]) -> Option<usize> {
    let text = String::from_utf8_lossy(head);
    let mut content_length = 0usize;
    for line in text.lines().skip(1) {
        if let Some((name, value)) = line.split_once(':')
            && name.trim().eq_ignore_ascii_case("content-length")
        {
            content_length = value.trim().parse().ok()?;
        }
    }
    Some(content_length)
}

fn parse_request(head: &[u8], body: Vec<u8>) -> Request {
    let text = String::from_utf8_lossy(head);
    let mut lines = text.lines();
    let request_line = lines.next().unwrap_or("").to_owned();
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_owned();
    let target = parts.next().unwrap_or("").to_owned();
    let (raw_path, raw_query) = match target.split_once('?') {
        Some((path, query)) => (path.to_owned(), query.to_owned()),
        None => (target.clone(), String::new()),
    };
    let path = percent_decode(&raw_path, false).unwrap_or(raw_path);
    let mut query: Vec<(String, String)> = Vec::new();
    for pair in raw_query.split('&').filter(|pair| !pair.is_empty()) {
        let (key, value) = match pair.split_once('=') {
            Some((key, value)) => (key, value),
            None => (pair, ""),
        };
        let key = percent_decode(key, true).unwrap_or_else(|| key.to_owned());
        let value = percent_decode(value, true).unwrap_or_else(|| value.to_owned());
        query.push((key, value));
    }
    let mut headers: Vec<(String, String)> = Vec::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if let Some((name, value)) = line.split_once(':') {
            headers.push((name.trim().to_ascii_lowercase(), value.trim().to_owned()));
        }
    }
    Request {
        method,
        raw_target: target,
        path,
        query,
        headers,
        body,
    }
}

/// Percent-decode one path/query component (`%XX` bytes; `+` is a space
/// only in query components). Returns `None` on malformed escapes or
/// non-UTF-8 output.
fn percent_decode(input: &str, plus_as_space: bool) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' => {
                if index + 2 >= bytes.len() {
                    return None;
                }
                let hi = hex_value(bytes[index + 1])?;
                let lo = hex_value(bytes[index + 2])?;
                out.push((hi << 4) | lo);
                index += 3;
            }
            b'+' if plus_as_space => {
                out.push(b' ');
                index += 1;
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

const CORS_ALLOW_HEADERS: &str = "authorization, content-type, x-poracode-command-id, x-poracode-environment-authorization, x-poracode-project-command-result, x-poracode-protocol-version";
const CORS_ALLOW_METHODS: &str = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
const CORS_EXPOSE_HEADERS: &str = "x-poracode-environment-auth-authority";

fn push_header_if_absent(headers: &mut Vec<(String, String)>, name: &str, value: &str) {
    if !headers
        .iter()
        .any(|(existing, _)| existing.eq_ignore_ascii_case(name))
    {
        headers.push((name.to_owned(), value.to_owned()));
    }
}

fn evaluate_cors_origin(request: &Request, peer: SocketAddr) -> (bool, Option<String>) {
    let raw_origin = request.header("origin").unwrap_or("").trim();
    if raw_origin.is_empty() {
        return (true, None);
    }
    if peer.ip().is_loopback() && raw_origin.eq_ignore_ascii_case("file://") {
        // Packaged Electron renders from file:// against the local loopback listener only.
        return (true, Some("file://".to_owned()));
    }
    let Some(origin) = crate::managed_routes::normalize_origin(raw_origin) else {
        return (false, None);
    };
    let chrome_extension = peer.ip().is_loopback() && origin.starts_with("chrome-extension://");
    let is_http = origin.starts_with("http://") || origin.starts_with("https://");
    let loopback = is_http
        && crate::managed_routes::origin_host(&origin)
            .is_some_and(crate::managed_routes::is_loopback_origin_host);
    let native_webview = matches!(
        origin.as_str(),
        "capacitor://localhost" | "ionic://localhost" | "http://localhost" | "https://localhost"
    );
    let same_host = is_http
        && request.header("host").is_some_and(|host| {
            let host_norm = host.trim().to_ascii_lowercase();
            !host_norm.is_empty()
                && (origin == format!("http://{host_norm}")
                    || origin == format!("https://{host_norm}"))
        });
    if chrome_extension || loopback || native_webview || same_host {
        (true, Some(origin))
    } else {
        (false, None)
    }
}

fn apply_cors_headers(
    response: &mut Response,
    cors_origin: Option<&str>,
    is_options_preflight: bool,
) {
    push_header_if_absent(&mut response.headers, "Vary", "Origin");
    push_header_if_absent(
        &mut response.headers,
        "Access-Control-Allow-Headers",
        CORS_ALLOW_HEADERS,
    );
    push_header_if_absent(
        &mut response.headers,
        "Access-Control-Allow-Methods",
        CORS_ALLOW_METHODS,
    );
    push_header_if_absent(
        &mut response.headers,
        "Access-Control-Expose-Headers",
        CORS_EXPOSE_HEADERS,
    );
    if let Some(origin) = cors_origin {
        push_header_if_absent(&mut response.headers, "Access-Control-Allow-Origin", origin);
        if is_options_preflight {
            push_header_if_absent(&mut response.headers, "Access-Control-Max-Age", "600");
        }
    }
}

fn dispatch(request: &Request, peer: SocketAddr, state: &ServerState) -> Dispatch {
    let method = request.method.as_str();
    let route_path = normalized_path(request.path.as_str());
    if method == "GET" && route_path == "/ws" {
        return ws_dispatch(request, peer, state);
    }

    let (origin_allowed, cors_origin) = evaluate_cors_origin(request, peer);
    if !origin_allowed {
        let mut response =
            Response::error_with_message(403, "origin_not_allowed", "Origin is not allowed.");
        apply_cors_headers(&mut response, None, false);
        return Dispatch::Respond(response);
    }
    if method == "OPTIONS" {
        let mut response = Response {
            status: 204,
            content_type: "text/plain; charset=utf-8".to_owned(),
            body: Vec::new(),
            content_length: Some(0),
            cache_control: Some("no-store".to_owned()),
            headers: Vec::new(),
        };
        apply_cors_headers(&mut response, cors_origin.as_deref(), true);
        return Dispatch::Respond(response);
    }

    match dispatch_inner(request, peer, state) {
        Dispatch::Respond(mut response) => {
            apply_cors_headers(&mut response, cors_origin.as_deref(), false);
            Dispatch::Respond(response)
        }
        upgrade @ (Dispatch::Upgrade { .. }
        | Dispatch::EnvProxyUpgrade { .. }
        | Dispatch::DevicePreviewWsUpgrade { .. }) => upgrade,
    }
}

fn dispatch_inner(request: &Request, peer: SocketAddr, state: &ServerState) -> Dispatch {
    let method = request.method.as_str();
    let path = request.path.as_str();
    // Reserved namespaces match with or without a trailing slash; the SPA
    // fallback must never answer `/ws/`, `/healthz/`, or `/metrics/`.
    let route_path = normalized_path(path);

    if method == "GET" && route_path == "/healthz" {
        return Dispatch::Respond(Response::json(200, json!({ "ok": true })));
    }
    // Public environment descriptor: matched before auth and before the SPA
    // fallback so a web-root deployment never answers it with the shell.
    if method == "GET" && route_path == "/.well-known/poracode/environment" {
        return Dispatch::Respond(Response::json(200, state.environment_descriptor()));
    }
    if method == "GET" && route_path == "/metrics" {
        if !peer.ip().is_loopback() {
            return Dispatch::Respond(Response::error(403, "metrics_loopback_only"));
        }
        let schema_version = state.schema_version();
        let ws_active = state.ws_active();
        let admission = state
            .native_supervisor
            .as_ref()
            .and_then(|native| native.try_dispatch("getResourceAdmissionStatus", &json!({})))
            .and_then(Result::ok);
        let body = crate::http_v3::session::build_metrics_payload(
            state.uptime_ms(),
            &state.owner_generation,
            state.requests_total(),
            &state.helpers,
            schema_version,
            ws_active,
            &state.events,
            admission,
        );
        return Dispatch::Respond(Response::json(200, body));
    }
    if method == "GET" && route_path == "/ws" {
        return ws_dispatch(request, peer, state);
    }
    if method == "POST" && route_path == "/oauth/token" {
        return Dispatch::Respond(oauth_token(request, peer, state));
    }
    if route_path == "/api/auth/websocket-ticket" && method == "POST" {
        return Dispatch::Respond(websocket_ticket(request, state));
    }
    if route_path == "/mcp"
        && let Some(app_controls) = &state.app_controls
    {
        let raw_query = request
            .query
            .iter()
            .map(|(k, v)| {
                if v.is_empty() {
                    k.clone()
                } else {
                    format!("{k}={v}")
                }
            })
            .collect::<Vec<_>>()
            .join("&");
        let resp = app_controls.handle_http_request(
            method,
            route_path,
            &raw_query,
            &request.headers,
            &request.body,
        );
        return Dispatch::Respond(Response {
            status: resp.status,
            content_type: resp.content_type.to_owned(),
            body: resp.body,
            content_length: None,
            cache_control: Some("no-store".to_owned()),
            headers: resp.headers,
        });
    }
    if method == "GET" && route_path == "/.well-known/lightcode/environment" {
        return Dispatch::Respond(Response::json(200, state.environment_descriptor()));
    }
    if method == "GET" && route_path.starts_with("/forward/") {
        let (desktop_id, host_label) = state.resolve_identity();
        let (http_base_url, ws_base_url) = state.descriptor_urls();
        let ctx = state.v3_context(
            &desktop_id,
            &host_label,
            &http_base_url,
            &ws_base_url,
            peer.ip().is_loopback(),
        );
        let v3_req = crate::http_v3::V3Request {
            method,
            path: route_path,
            query: &request.query,
            headers: &request.headers,
            body: &request.body,
        };
        if let Some(resp) = crate::http_v3::dispatch_v3_api(&v3_req, &ctx) {
            return Dispatch::Respond(resp.into());
        }
    }
    if route_path == "/v1/agent-event" {
        return Dispatch::Respond(agent_event_ingress(request, peer, state));
    }
    if method == "GET"
        && request
            .header("upgrade")
            .is_some_and(|v| v.trim().eq_ignore_ascii_case("websocket"))
        && let Some(upgraded) = proxy_ws_dispatch(request, state)
    {
        return upgraded;
    }
    if route_path == "/api" || route_path.starts_with("/api/") {
        return Dispatch::Respond(api_dispatch_with_peer(request, peer, state));
    }
    if (method == "GET" || method == "HEAD")
        && let Some(web) = &state.web
        && !is_reserved(route_path)
    {
        return Dispatch::Respond(static_response(web, method, path));
    }
    Dispatch::Respond(Response::error(404, "not_found"))
}

fn parse_thread_item_interests_param(raw: &str) -> Option<Vec<String>> {
    if let Ok(arr) = serde_json::from_str::<Vec<String>>(raw) {
        return Some(arr);
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Some(Vec::new());
    }
    Some(
        trimmed
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect(),
    )
}

fn validate_ws_upgrade_headers(request: &Request) -> Result<String, Response> {
    let connection_ok = request
        .headers
        .iter()
        .filter(|(name, _)| name == "connection")
        .flat_map(|(_, value)| value.split(','))
        .any(|token| token.trim().eq_ignore_ascii_case("upgrade"));
    if !connection_ok {
        return Err(Response::error(400, "invalid_websocket_upgrade"));
    }
    let version = request.header("sec-websocket-version").unwrap_or("");
    if version.trim() != "13" {
        return Err(Response::error(400, "invalid_websocket_upgrade"));
    }
    let Some(key) = request
        .header("sec-websocket-key")
        .map(str::trim)
        .filter(|k| !k.is_empty())
    else {
        return Err(Response::error(400, "missing_websocket_key"));
    };
    Ok(key.to_owned())
}

fn proxy_ws_dispatch(request: &Request, state: &ServerState) -> Option<Dispatch> {
    match crate::environment_proxy::parse_proxy_target(&request.raw_target) {
        Err((code, msg)) => {
            return Some(Dispatch::Respond(Response::error_with_message(
                400, code, msg,
            )));
        }
        Ok(Some(target)) => {
            let key = match validate_ws_upgrade_headers(request) {
                Ok(k) => k,
                Err(resp) => return Some(Dispatch::Respond(resp)),
            };
            let Some(base_dir) = state.base_dir.clone() else {
                return Some(Dispatch::Respond(Response::error_with_message(
                    503,
                    "environment_management_unavailable",
                    "Server-owned environments are not available on this host.",
                )));
            };
            let Some(reservation) =
                crate::ws::WsReservation::try_acquire(&state.ws_active, MAX_WS_HANDLERS)
            else {
                return Some(Dispatch::Respond(Response::error(503, "ws_capacity")));
            };
            let bearer = request.bearer_token();
            if let Err((status, code, msg)) = crate::environment_proxy::authenticate_env_ws_upgrade(
                state.auth.as_deref(),
                &target.environment_id,
                request.query_param("ticket"),
                bearer.as_deref(),
            ) {
                return Some(Dispatch::Respond(Response::error_with_message(
                    status, code, msg,
                )));
            }
            return Some(Dispatch::EnvProxyUpgrade {
                target,
                base_dir,
                headers: request.headers.clone(),
                key,
                reservation,
            });
        }
        Ok(None) => {}
    }

    let route_path = normalized_path(request.path.as_str());
    if let Some((thread_id, session_id, _channel)) =
        crate::device_workspace::parse_preview_ws_route(route_path)
    {
        let key = match validate_ws_upgrade_headers(request) {
            Ok(k) => k,
            Err(resp) => return Some(Dispatch::Respond(resp)),
        };
        let Some(ticket) = request.query_param("ticket").filter(|s| !s.is_empty()) else {
            return Some(Dispatch::Respond(Response::error_with_message(
                401,
                "invalid_device_preview_ticket",
                "Device-preview WebSocket requires a valid ticket.",
            )));
        };
        let Some(reservation) =
            crate::ws::WsReservation::try_acquire(&state.ws_active, MAX_WS_HANDLERS)
        else {
            return Some(Dispatch::Respond(Response::error(503, "ws_capacity")));
        };
        let binding = match crate::device_workspace::consume_preview_ws_ticket(
            state.base_dir.as_deref(),
            ticket,
            &thread_id,
            &session_id,
        ) {
            Ok(b) => b,
            Err((code, msg)) => {
                return Some(Dispatch::Respond(Response::error_with_message(
                    401, code, msg,
                )));
            }
        };
        return Some(Dispatch::DevicePreviewWsUpgrade {
            binding,
            headers: request.headers.clone(),
            key,
            reservation,
        });
    }

    None
}

fn ws_dispatch(request: &Request, peer: SocketAddr, state: &ServerState) -> Dispatch {
    let Some(auth) = &state.auth else {
        return Dispatch::Respond(Response::error(404, "not_found"));
    };
    // Validate the upgrade request shape BEFORE consuming the single-use
    // ticket, so a malformed request cannot burn a valid ticket.
    if request.method != "GET" {
        return Dispatch::Respond(Response::error(400, "invalid_websocket_upgrade"));
    }
    let upgrade_ok = request
        .headers
        .iter()
        .filter(|(name, _)| name == "upgrade")
        .any(|(_, value)| value.trim().eq_ignore_ascii_case("websocket"));
    if !upgrade_ok {
        return Dispatch::Respond(Response::error(400, "invalid_websocket_upgrade"));
    }
    // `Connection` may appear more than once (e.g. `close` plus `Upgrade`);
    // any value carrying the `upgrade` token satisfies the handshake.
    let connection_ok = request
        .headers
        .iter()
        .filter(|(name, _)| name == "connection")
        .flat_map(|(_, value)| value.split(','))
        .any(|token| token.trim().eq_ignore_ascii_case("upgrade"));
    if !connection_ok {
        return Dispatch::Respond(Response::error(400, "invalid_websocket_upgrade"));
    }
    let version = request.header("sec-websocket-version").unwrap_or("");
    if version.trim() != "13" {
        return Dispatch::Respond(Response::error(400, "invalid_websocket_upgrade"));
    }
    let Some(key) = request
        .header("sec-websocket-key")
        .filter(|k| !k.trim().is_empty())
    else {
        return Dispatch::Respond(Response::error(400, "missing_websocket_key"));
    };
    // Reserve the capacity slot BEFORE consuming the single-use ticket, so
    // concurrent upgrades cannot all pass a stale count; the guard releases
    // on every exit path (including a failed ticket check or handshake write).
    let Some(reservation) =
        crate::ws::WsReservation::try_acquire(&state.ws_active, MAX_WS_HANDLERS)
    else {
        return Dispatch::Respond(Response::error(503, "ws_capacity"));
    };
    let Some(ticket) = request.query_param("ticket") else {
        return Dispatch::Respond(Response::error(401, "invalid_websocket_ticket"));
    };
    let session_id = match auth.consume_ws_ticket(ticket) {
        Ok(session_id) => session_id,
        Err(error) => return Dispatch::Respond(Response::from_auth(error)),
    };
    // The upgrade is authorized: record the connection for the session list.
    // A persistence failure keeps the in-memory timestamp and never refuses
    // the socket (the TS host logs the same caught error).
    if let Err(error) = auth.mark_session_connected(&session_id) {
        eprintln!("poracode-hostd: failed to persist remote connection time: {error}");
    }
    // Optional replay cursor: `afterSeq` (aliases `lastSeenSeq`/`lastSeq`/
    // `seq`) plus the `epoch` the client last saw (alias `lastSeenEpoch`).
    // Parsed leniently: a malformed cursor is treated as absent rather than
    // refusing the upgrade. A positive seq with no epoch resyncs (see
    // `EventBus::replay_plan`).
    let parse_cursor = |name: &str| {
        request
            .query_param(name)
            .and_then(|raw| raw.trim().parse::<u64>().ok())
    };
    let after_seq = parse_cursor("afterSeq")
        .or_else(|| parse_cursor("lastSeenSeq"))
        .or_else(|| parse_cursor("lastSeq"))
        .or_else(|| parse_cursor("seq"));
    let raw_declared_epoch = request
        .query_param("epoch")
        .or_else(|| request.query_param("lastSeenEpoch"))
        .map(str::to_owned)
        .filter(|epoch| !epoch.is_empty());
    let strict_epoch = request.query_param("eventEpoch") == Some("v1");
    let declared_epoch = if strict_epoch {
        raw_declared_epoch
    } else {
        state
            .events
            .claim_ws_session_epoch(&session_id, raw_declared_epoch)
    };
    let revocation = crate::ws::WsRevocation::register(&state.ws_revocations, session_id.clone());
    // A revocation racing the handshake may have flipped latches before this
    // one existed; re-checking the store after registration closes that window.
    if !auth.session_exists(&session_id) {
        crate::ws::revoke_ws_session(&state.ws_revocations, &session_id);
    }
    let desktop_internal =
        request.query_param("desktopInternal") == Some("1") && peer.ip().is_loopback();
    let last_desktop_seq = if desktop_internal {
        parse_cursor("lastDesktopSeq").or_else(|| parse_cursor("desktopSeq"))
    } else {
        None
    };
    let catalog_changes_bounded = request.query_param("catalogChanges") == Some("bounded-v1");
    let initial_thread_interests = request
        .query_param("threadItemInterests")
        .and_then(parse_thread_item_interests_param);
    let scopes: std::collections::HashSet<String> =
        auth.session_scopes(&session_id).into_iter().collect();
    let permessage_deflate_header =
        negotiate_permessage_deflate(request.header("sec-websocket-extensions"));
    Dispatch::Upgrade {
        key: key.to_owned(),
        reservation,
        bus: Arc::clone(&state.events),
        after_seq,
        declared_epoch,
        last_desktop_seq,
        revocation,
        options: crate::ws::WsConnectionOptions {
            desktop_internal,
            catalog_changes_bounded,
            initial_thread_interests,
            scopes,
            native_supervisor: state.native_supervisor.clone(),
            supervisor_bridge: state.supervisor_bridge.clone(),
            max_outbound_bytes: None,
            permessage_deflate_header,
            shutdown_wakers: Some(Arc::clone(&state.ws_wakers)),
        },
    }
}

fn negotiate_permessage_deflate(header: Option<&str>) -> Option<String> {
    let raw = header?;
    for offer in raw.split(',').map(str::trim) {
        let mut parts = offer.split(';').map(str::trim);
        if !parts.next()?.eq_ignore_ascii_case("permessage-deflate") {
            continue;
        }
        let mut server_bits = false;
        let mut client_bits = false;
        let mut supported = true;
        for parameter in parts {
            let (name, value) = parameter
                .split_once('=')
                .map_or((parameter, None), |(name, value)| {
                    (name.trim(), Some(value.trim()))
                });
            match name.to_ascii_lowercase().as_str() {
                "server_no_context_takeover" | "client_no_context_takeover" if value.is_none() => {}
                "server_max_window_bits" => {
                    if value
                        .and_then(|v| v.parse::<u8>().ok())
                        .is_none_or(|bits| bits != 15)
                    {
                        supported = false;
                    }
                    server_bits = true;
                }
                "client_max_window_bits" => {
                    if value.is_some_and(|v| {
                        v.parse::<u8>()
                            .ok()
                            .is_none_or(|bits| !(8..=15).contains(&bits) || bits < 15)
                    }) {
                        supported = false;
                    }
                    client_bits = true;
                }
                _ => supported = false,
            }
        }
        if !supported {
            continue;
        }
        let mut response = String::from(
            "permessage-deflate; server_no_context_takeover; client_no_context_takeover",
        );
        if server_bits {
            response.push_str("; server_max_window_bits=15");
        }
        if client_bits {
            response.push_str("; client_max_window_bits=15");
        }
        return Some(response);
    }
    None
}

fn oauth_token(request: &Request, peer: SocketAddr, state: &ServerState) -> Response {
    let Some(auth) = &state.auth else {
        return Response::error(404, "not_found");
    };
    let client_key = if peer.ip().is_loopback() {
        request
            .header("x-forwarded-for")
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .unwrap_or("direct:loopback")
            .to_owned()
    } else {
        peer.ip().to_string()
    };
    let admitted = {
        let mut limits = state
            .exchange_limits
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        limits
            .admit(
                &json!({ "client": client_key, "maxAttempts": 20, "windowMs": 300_000 }),
                Instant::now(),
            )
            .unwrap_or(false)
    };
    if !admitted {
        return Response::error(429, "rate_limited");
    }
    let body = request.json_body();
    let text = |key: &str| body.get(key).and_then(Value::as_str).map(str::to_owned);
    match body.get("grantType").and_then(Value::as_str) {
        Some("pairing-token") => {
            let credential = text("credential")
                .or_else(|| text("pairingToken"))
                .or_else(|| text("token"))
                .unwrap_or_default();
            let scopes: Option<Vec<String>> =
                body.get("scopes").and_then(Value::as_array).map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                });
            // Pairing-exchange client metadata is validated at this boundary
            // and persisted on the session, so `GET /api/v1/auth/sessions`
            // can never echo a row `remoteAccessSessionSchema` rejects.
            let client = match validated_client_metadata(&body) {
                Ok(client) => client,
                Err(response) => return response,
            };
            match auth.exchange_pairing(&credential, scopes.as_deref(), client) {
                Ok(result) => Response::json(200, result),
                Err(error) => Response::from_auth(error),
            }
        }
        Some("refresh_token") => {
            let refresh = text("refreshToken")
                .or_else(|| text("refresh_token"))
                .unwrap_or_default();
            match auth.refresh(&refresh) {
                Ok(result) => Response::json(200, result),
                Err(error) => Response::from_auth(error),
            }
        }
        _ => Response::error(400, "unsupported_grant_type"),
    }
}

/// Validate the optional pairing-exchange `client` field against the
/// TypeScript `remoteClientMetadataSchema` (`src/shared/remote/protocol/core.ts`):
/// an object whose present `label` and `os` are non-empty strings and whose
/// present `deviceType` is one of the five known values. Unknown keys are
/// stripped, like the schema's object parse. A present but non-conforming
/// value is the same typed 400 the TS host answers for a Zod failure.
fn validated_client_metadata(body: &Value) -> Result<Option<Value>, Response> {
    let Some(raw) = body.get("client") else {
        return Ok(None);
    };
    let Some(object) = raw.as_object() else {
        return Err(invalid_client_metadata());
    };
    let mut client = serde_json::Map::new();
    if let Some(label) = object.get("label") {
        let Some(label) = label.as_str().filter(|label| !label.is_empty()) else {
            return Err(invalid_client_metadata());
        };
        client.insert("label".to_owned(), json!(label));
    }
    if let Some(device_type) = object.get("deviceType") {
        let Some(device_type) = device_type.as_str().filter(|value| {
            matches!(
                *value,
                "desktop" | "mobile" | "tablet" | "browser" | "unknown"
            )
        }) else {
            return Err(invalid_client_metadata());
        };
        client.insert("deviceType".to_owned(), json!(device_type));
    }
    if let Some(os) = object.get("os") {
        let Some(os) = os.as_str().filter(|os| !os.is_empty()) else {
            return Err(invalid_client_metadata());
        };
        client.insert("os".to_owned(), json!(os));
    }
    Ok(Some(Value::Object(client)))
}

fn invalid_client_metadata() -> Response {
    Response::error_with_message(400, "invalid_request", "Request payload is invalid.")
}

fn websocket_ticket(request: &Request, state: &ServerState) -> Response {
    let Some(auth) = &state.auth else {
        return Response::error(404, "not_found");
    };
    let Some(token) = request.bearer_token() else {
        return Response::error(401, "invalid_access_token");
    };
    match auth.issue_ws_ticket(&token) {
        Ok((ticket, expires_at)) => {
            Response::json(200, json!({ "ticket": ticket, "expiresAt": expires_at }))
        }
        Err(error) => Response::from_auth(error),
    }
}

/// `POST /v1/agent-event`: the loopback hook ingress.
///
/// Rust counterpart of `src/supervisor/runtime/hookIngress.ts`: loopback
/// peers only, a bearer hook secret, a 64 KiB body cap, JSON plus envelope
/// validation through `poracode_supervisor::hook_coordinator::HookCoordinator`
/// (a 426 for an envelope older than the supported window, a 200
/// `downgraded` for a newer protocol, a 400 for malformed JSON or an invalid
/// envelope, and a 202 for every accepted in-window envelope). Accepted
/// envelopes are published onto the event bus as `agent-event` for connected
/// WebSocket clients, carrying the coordinator's normalized `status` and
/// `attention` transition; bookkeeping intents (`session.started`) publish
/// without those fields because they apply no transition. Error bodies use
/// the ingress's flat `{ "error": "<code>" }` shape rather than the nested
/// hostd API error object, matching the TypeScript receiver.
fn agent_event_ingress(request: &Request, peer: SocketAddr, state: &ServerState) -> Response {
    let Some(secret) = &state.hook_secret else {
        return Response::error(404, "not_found");
    };
    if !peer.ip().is_loopback() {
        return Response::error(403, "forbidden");
    }
    if request.method != "POST" {
        return Response::json(405, json!({ "error": "method_not_allowed" }));
    }
    let authorized = request
        .bearer_token()
        .is_some_and(|token| secret_matches(&token, secret));
    if !authorized {
        return Response::json(401, json!({ "error": "unauthorized" }));
    }
    let acceptance = match HookCoordinator::new().accept(&request.body) {
        Ok(acceptance) => acceptance,
        Err(rejection) => return hook_rejection_response(&rejection),
    };
    let mut frame = serde_json::Map::new();
    frame.insert("type".to_owned(), json!("agent-event"));
    frame.insert("kind".to_owned(), json!("agent-event"));
    frame.insert("event".to_owned(), json!(acceptance.envelope));
    if let Some(transition) = acceptance.transition {
        frame.insert("status".to_owned(), json!(transition.status.as_str()));
        frame.insert("attention".to_owned(), json!(transition.attention.as_str()));
    }
    state.events.publish(Value::Object(frame));
    if let Some(native) = &state.native_supervisor {
        native.observe_hook_acceptance(&acceptance);
    }
    match acceptance.disposition {
        AgentEventDisposition::Accepted => Response::json(202, json!({ "ok": true })),
        AgentEventDisposition::AcceptedDowngraded { supported_protocol } => Response::json(
            200,
            json!({
                "ok": true,
                "downgraded": true,
                "supportedProtocol": supported_protocol,
            }),
        ),
    }
}

/// The flat ingress error body for one coordinator rejection: the error code,
/// plus the protocol window for 426 and the concrete issues for 400.
fn hook_rejection_response(rejection: &HookEventRejection) -> Response {
    let mut body = json!({ "error": rejection.error_code() });
    if let Some(object) = body.as_object_mut() {
        if let HookEventRejection::UpgradeRequired {
            supported_protocol,
            min_protocol,
        } = rejection
        {
            object.insert("supportedProtocol".to_owned(), json!(supported_protocol));
            object.insert("minProtocol".to_owned(), json!(min_protocol));
        }
        if let HookEventRejection::InvalidEnvelope { issues } = rejection {
            object.insert("issues".to_owned(), json!(issues));
        }
    }
    Response::json(rejection.http_status(), body)
}

/// Compare fixed-size SHA-256 digests so the bearer comparison does not leak
/// the secret through length or prefix timing.
fn secret_matches(candidate: &str, expected: &str) -> bool {
    let candidate = Sha256::digest(candidate.as_bytes());
    let expected = Sha256::digest(expected.as_bytes());
    candidate.as_slice() == expected.as_slice()
}

/// Bearer gate for `/api/*`: reads need `session:read`, writes
/// (`PUT /api/settings`, `PUT /api/projects/{id}/notes`) need
/// `session:operate`. The v1 POST/DELETE mutation routes gate themselves
/// explicitly with `session:operate`.
fn require_api_auth(request: &Request, state: &ServerState) -> Result<(), Response> {
    let required: &[&str] = if request.method == "PUT" {
        &["session:operate"]
    } else {
        &["session:read"]
    };
    require_api_scopes(request, state, required)
}

/// Bearer gate for one `/api/*` route with an explicit scope requirement.
fn require_api_scopes(
    request: &Request,
    state: &ServerState,
    required: &[&str],
) -> Result<(), Response> {
    let Some(auth) = &state.auth else {
        return Err(Response::error(503, "auth_not_configured"));
    };
    let Some(token) = request.bearer_token() else {
        return Err(Response::error(401, "invalid_access_token"));
    };
    auth.authenticate(&token, required)
        .map(|_| ())
        .map_err(Response::from_auth)
}

#[cfg_attr(not(test), allow(dead_code))]
fn api_dispatch(request: &Request, state: &ServerState) -> Response {
    api_dispatch_with_peer(
        request,
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
        state,
    )
}

fn is_legacy_non_v1_api_route(method: &str, route_path: &str) -> bool {
    let segments: Vec<&str> = route_path.split('/').filter(|s| !s.is_empty()).collect();
    matches!(
        (method, segments.as_slice()),
        ("PUT", ["api", "settings"])
            | ("PUT", ["api", "projects", _, "notes"])
            | ("GET", ["api", "projects"])
            | ("GET", ["api", "threads"])
            | ("GET", ["api", "snapshot"])
            | ("GET", ["api", "settings"])
            | ("GET", ["api", "schedules"])
            | ("GET", ["api", "pr-watches"])
            | ("GET", ["api", "search", "conversations"])
            | ("GET", ["api", "threads", _, "items"])
            | ("GET", ["api", "threads", _, "turns"])
            | ("GET", ["api", "threads", _, "history", "items"])
            | ("GET", ["api", "threads", _, "history", "item", _])
            | ("GET", ["api", "threads", _, "history", "items", _])
            | ("GET", ["api", "threads", _, "history", "prompts"])
            | ("GET", ["api", "threads", _, "history", "turns"])
            | ("GET", ["api", "projects", _, "notes"])
            | ("POST", ["api", "profile", "core-stats"])
            | ("POST", ["api", "profile", "token-stats"])
    )
}

fn api_dispatch_with_peer(request: &Request, peer: SocketAddr, state: &ServerState) -> Response {
    let method = request.method.as_str();
    let path = request.path.as_str();
    let route_path = normalized_path(path);
    match crate::environment_proxy::parse_proxy_target(&request.raw_target) {
        Err((code, msg)) => return Response::error_with_message(400, code, msg),
        Ok(Some(target)) => {
            let scopes: &[&str] = if matches!(method, "GET" | "HEAD" | "OPTIONS") {
                &["session:read"]
            } else {
                &["session:read", "session:operate"]
            };
            if let Err(response) = require_api_scopes(request, state, scopes) {
                return response;
            }
            let Some(base_dir) = state.base_dir.as_deref() else {
                return Response::error_with_message(
                    503,
                    "environment_management_unavailable",
                    "Server-owned environments are not available on this host.",
                );
            };
            return crate::environment_proxy::proxy_http_request(
                base_dir,
                &target,
                method,
                &request.headers,
                &request.body,
            )
            .into();
        }
        Ok(None) => {}
    }
    // Remote-v3 bounded clients send `x-poracode-protocol-version` or
    // `reads=bounded-v1` on shared paths such as `/api/snapshot` and
    // `/api/settings`, and all non-legacy v3 API routes (such as writer
    // commands) always enter the v3 contract table so omitted protocol headers
    // still enforce 409 `protocol_version_mismatch` rather than falling through.
    if !route_path.starts_with("/api/v1/")
        && method != "PUT"
        && (request.header("x-poracode-protocol-version").is_some()
            || request.query_param("reads") == Some("bounded-v1")
            || !is_legacy_non_v1_api_route(method, route_path))
    {
        let (desktop_id, host_label) = state.resolve_identity();
        let (http_base_url, ws_base_url) = state.descriptor_urls();
        let ctx = state.v3_context(
            &desktop_id,
            &host_label,
            &http_base_url,
            &ws_base_url,
            peer.ip().is_loopback(),
        );
        let v3_req = crate::http_v3::V3Request {
            method,
            path: route_path,
            query: &request.query,
            headers: &request.headers,
            body: &request.body,
        };
        if let Some(resp) = crate::http_v3::dispatch_v3_api(&v3_req, &ctx) {
            return resp.into();
        }
    }
    // Authenticated supervisor RPC: a POST command, so it needs
    // `session:operate` like the other command routes. It is served without
    // an embedded database (the host may route everything to a supervisor).
    if method == "POST" && normalized_path(path) == "/api/v1/supervisor/rpc" {
        if let Err(response) = require_api_scopes(request, state, &["session:operate"]) {
            return response;
        }
        return supervisor_rpc(request, state);
    }
    if let Err(response) = require_api_auth(request, state) {
        return response;
    }
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    // Paired-session management is auth-store backed and needs no embedded
    // database, so it is served before the `db` requirement. `GET` already
    // passed the `session:read` gate above; `DELETE` needs `session:operate`.
    // The supervisor session/dispatcher reads are in-memory host state and
    // likewise need no embedded database.
    match (method, segments.as_slice()) {
        ("GET", ["api", "v1", "auth", "sessions"]) => return list_v1_auth_sessions(state),
        ("DELETE", ["api", "v1", "auth", "sessions", session_id]) => {
            return match require_api_scopes(request, state, &["session:operate"]) {
                Ok(()) => delete_v1_auth_session(state, session_id),
                Err(response) => response,
            };
        }
        ("GET", ["api", "v1", "supervisor", "sessions"]) => {
            return list_supervisor_sessions(state);
        }
        ("GET", ["api", "v1", "supervisor", "providers", provider_id, "plan"]) => {
            return supervisor_provider_plan(state, provider_id);
        }
        ("GET", ["api", "v1", "supervisor", "skills"]) => {
            return list_supervisor_skills(request, state);
        }
        // Attachments are host-root files, not database rows, so they are
        // served before the embedded-db requirement. A GET id keeps every
        // segment so malformed traversal attempts reach the id validator
        // (400) instead of falling through to a generic 404.
        ("POST", ["api", "v1", "attachments"]) => {
            return match require_api_scopes(request, state, &["session:operate"]) {
                Ok(()) => post_v1_attachment(request, state),
                Err(response) => response,
            };
        }
        ("GET", ["api", "v1", "attachments", rest @ ..]) => {
            return get_v1_attachment(state, rest);
        }
        _ => {}
    }
    let Some(db) = &state.db else {
        return Response::error(500, "database_not_configured");
    };
    // Stateful v1 mutation routes are backed by the writer ops and publish
    // their live events under the writer lock. Every one requires
    // `session:operate`, including POST and DELETE.
    match (method, segments.as_slice()) {
        ("PUT", ["api", "v1", "projects", project_id, "notes"]) => {
            return match require_api_scopes(request, state, &["session:operate"]) {
                Ok(()) => put_v1_project_notes(request, state, db, project_id),
                Err(response) => response,
            };
        }
        ("POST", ["api", "v1", "projects"]) => {
            return match require_api_scopes(request, state, &["session:operate"]) {
                Ok(()) => post_v1_project(request, state, db),
                Err(response) => response,
            };
        }
        ("DELETE", ["api", "v1", "projects", project_id]) => {
            return match require_api_scopes(request, state, &["session:operate"]) {
                Ok(()) => delete_v1_project(state, db, project_id),
                Err(response) => response,
            };
        }
        ("POST", ["api", "v1", "threads"]) => {
            return match require_api_scopes(request, state, &["session:operate"]) {
                Ok(()) => post_v1_thread(request, state, db),
                Err(response) => response,
            };
        }
        ("PATCH", ["api", "v1", "threads", thread_id]) => {
            return match require_api_scopes(request, state, &["session:operate"]) {
                Ok(()) => patch_v1_thread(request, state, db, thread_id),
                Err(response) => response,
            };
        }
        ("POST", ["api", "v1", "threads", thread_id, "runtime-events"]) => {
            return match require_api_scopes(request, state, &["session:operate"]) {
                Ok(()) => post_v1_thread_runtime_events(request, state, db, thread_id),
                Err(response) => response,
            };
        }
        ("DELETE", ["api", "v1", "threads", thread_id]) => {
            return match require_api_scopes(request, state, &["session:operate"]) {
                Ok(()) => delete_v1_thread(state, db, thread_id),
                Err(response) => response,
            };
        }
        ("POST", ["api", "v1", "schedules"]) => {
            return match require_api_scopes(request, state, &["session:operate"]) {
                Ok(()) => post_v1_schedule(request, state, db),
                Err(response) => response,
            };
        }
        ("DELETE", ["api", "v1", "schedules", schedule_id]) => {
            return match require_api_scopes(request, state, &["session:operate"]) {
                Ok(()) => delete_v1_schedule(state, db, schedule_id),
                Err(response) => response,
            };
        }
        ("POST", ["api", "v1", "pr-watches"]) => {
            return match require_api_scopes(request, state, &["session:operate"]) {
                Ok(()) => post_v1_pr_watch(request, state, db),
                Err(response) => response,
            };
        }
        ("DELETE", ["api", "v1", "pr-watches", watch_id]) => {
            return match require_api_scopes(request, state, &["session:operate"]) {
                Ok(()) => delete_v1_pr_watch(state, db, watch_id),
                Err(response) => response,
            };
        }
        ("POST", ["api", "v1", "memory", "entries"]) => {
            return match require_api_scopes(request, state, &["session:operate"]) {
                Ok(()) => post_v1_memory_entry(request, state, db),
                Err(response) => response,
            };
        }
        ("DELETE", ["api", "v1", "memory", "entries", entry_id]) => {
            return match require_api_scopes(request, state, &["session:operate"]) {
                Ok(()) => delete_v1_memory_entry(state, db, entry_id),
                Err(response) => response,
            };
        }
        ("POST", ["api", "v1", "usage", "events"]) => {
            return match require_api_scopes(request, state, &["session:operate"]) {
                Ok(()) => post_v1_usage_events(request, state, db),
                Err(response) => response,
            };
        }
        _ => {}
    }
    // Write routes return their own responses (they publish bus events).
    match (method, segments.as_slice()) {
        ("PUT", ["api", "settings"]) => return put_settings(request, state, db),
        ("PUT", ["api", "projects", project_id, "notes"]) => {
            return put_project_notes(request, state, db, project_id);
        }
        _ => {}
    }
    let result: Result<Value, String> = match (method, segments.as_slice()) {
        ("GET", ["api", "projects"]) => db.projects().map(|rows| json!({ "projects": rows })),
        ("GET", ["api", "threads"]) => {
            let (http_base_url, ws_base_url) = state.descriptor_urls();
            let (desktop_id, host_label) = state.resolve_identity();
            let ctx = state.v3_context(
                &desktop_id,
                &host_label,
                &http_base_url,
                &ws_base_url,
                false,
            );
            let req = crate::http_v3::V3Request {
                method,
                path: route_path,
                query: &request.query,
                headers: &request.headers,
                body: &request.body,
            };
            return crate::http_v3::threads::handle_thread_list_response(&req, &ctx).into();
        }
        ("GET", ["api", "snapshot"]) => {
            let (http_base_url, ws_base_url) = state.descriptor_urls();
            let (desktop_id, host_label) = state.resolve_identity();
            let direct_loopback_peer = false;
            let ctx = state.v3_context(
                &desktop_id,
                &host_label,
                &http_base_url,
                &ws_base_url,
                direct_loopback_peer,
            );
            let req = crate::http_v3::V3Request {
                method,
                path: route_path,
                query: &request.query,
                headers: &request.headers,
                body: &request.body,
            };
            return crate::http_v3::session::handle_shell_snapshot_response(&req, &ctx).into();
        }
        ("GET", ["api", "settings"]) => {
            crate::settings_authority::read_compat_settings_doc(state.settings.as_deref(), Some(db))
                .map(|mut doc| {
                    if let Some(root_settings) = doc.get_mut("settings").filter(|v| v.is_object()) {
                        *root_settings = crate::app_controls::redact_shared_settings(root_settings);
                    }
                    if let Some(shared) = doc
                        .pointer_mut("/settings/shared-settings")
                        .filter(|v| v.is_object())
                    {
                        *shared = crate::app_controls::redact_shared_settings(shared);
                    }
                    if let Some(app_shared) = doc
                        .pointer_mut("/appState/shared-settings")
                        .filter(|v| v.is_object())
                    {
                        *app_shared = crate::app_controls::redact_shared_settings(app_shared);
                    }
                    doc
                })
        }
        ("GET", ["api", "schedules"]) => db.schedules(),
        ("GET", ["api", "pr-watches"]) => db.pr_watches(),
        ("GET", ["api", "v1", "memory", "entries"]) => db.memory_entries(),
        ("GET", ["api", "v1", "usage", "summary"]) => {
            let offset = request.query_i64("offset").unwrap_or(0);
            let today_index = request
                .query_i64("todayIndex")
                .unwrap_or_else(|| current_day_index(offset));
            db.usage_summary(offset, today_index)
        }
        ("GET", ["api", "search", "conversations"]) => {
            let query = request.query_param("q").unwrap_or("").trim();
            if query.is_empty() {
                return Response::error(400, "invalid_search_query");
            }
            db.search_conversations(query)
        }
        ("GET", ["api", "threads", thread_id, "history"]) => match db.thread_history(thread_id) {
            Ok(Some(value)) => Ok(value),
            Ok(None) => return Response::error(404, "thread_not_found"),
            Err(error) => Err(error),
        },
        ("GET", ["api", "threads", thread_id, "items"]) => match db.thread_items(thread_id) {
            Ok(Some(value)) => Ok(value),
            Ok(None) => return Response::error(404, "thread_not_found"),
            Err(error) => Err(error),
        },
        ("GET", ["api", "threads", thread_id, "turns"]) => match db.thread_turns(thread_id) {
            Ok(Some(value)) => Ok(value),
            Ok(None) => return Response::error(404, "thread_not_found"),
            Err(error) => Err(error),
        },
        ("GET", ["api", "threads", thread_id, "history", "items"]) => {
            let limit = request.query_usize("limit").unwrap_or(50);
            let before = request
                .query_i64("beforeSeq")
                .or_else(|| request.query_i64("beforePosition"));
            match db.thread_history_items_page(thread_id, limit, before) {
                Ok(Some(value)) => Ok(value),
                Ok(None) => return Response::error(404, "thread_not_found"),
                Err(error) => Err(error),
            }
        }
        ("GET", ["api", "threads", thread_id, "history", "item", item_id])
        | ("GET", ["api", "threads", thread_id, "history", "items", item_id]) => {
            match db.thread_history_item(thread_id, item_id) {
                Ok(SingleHistoryItem::Found(item)) => Ok(json!({
                    "threadId": thread_id,
                    "itemId": item_id,
                    "position": item.get("position").cloned().unwrap_or(Value::Null),
                    "item": item,
                })),
                Ok(SingleHistoryItem::ThreadMissing) => {
                    return Response::error(404, "thread_not_found");
                }
                Ok(SingleHistoryItem::ItemMissing) => {
                    return Response::error(404, "item_not_found");
                }
                Err(error) => Err(error),
            }
        }
        ("GET", ["api", "threads", thread_id, "history", "prompts"]) => {
            match db.thread_prompt_index(thread_id) {
                Ok(Some(value)) => Ok(value),
                Ok(None) => return Response::error(404, "thread_not_found"),
                Err(error) => Err(error),
            }
        }
        ("GET", ["api", "threads", thread_id, "history", "turns"]) => {
            let limit = request.query_usize("limit").unwrap_or(50);
            let before = request
                .query_param("beforeTurnId")
                .filter(|p| !p.is_empty());
            match db.thread_history_turns_page(thread_id, limit, before) {
                Ok(Some(value)) => Ok(value),
                Ok(None) => return Response::error(404, "thread_not_found"),
                Err(error) => Err(error),
            }
        }
        ("GET", ["api", "projects", project_id, "notes"]) => match db.project_notes(project_id) {
            Ok(Some(notes)) => Ok(json!({ "notes": notes })),
            Ok(None) => return Response::error(404, "project_not_found"),
            Err(error) => Err(error),
        },
        ("POST", ["api", "profile", "core-stats"]) => {
            let body: Value = serde_json::from_slice(&request.body).unwrap_or_else(|_| json!({}));
            crate::profile_service::get_profile_core_stats(db, &body)
        }
        ("POST", ["api", "profile", "token-stats"]) => {
            let body: Value = serde_json::from_slice(&request.body).unwrap_or_else(|_| json!({}));
            crate::profile_service::get_profile_token_stats(db, &body)
        }
        _ => {
            let (desktop_id, host_label) = state.resolve_identity();
            let (http_base_url, ws_base_url) = state.descriptor_urls();
            let ctx = state.v3_context(
                &desktop_id,
                &host_label,
                &http_base_url,
                &ws_base_url,
                peer.ip().is_loopback(),
            );
            let v3_req = crate::http_v3::V3Request {
                method,
                path: route_path,
                query: &request.query,
                headers: &request.headers,
                body: &request.body,
            };
            if let Some(resp) = crate::http_v3::dispatch_v3_api(&v3_req, &ctx) {
                return resp.into();
            }
            return Response::error(404, "not_found");
        }
    };
    match result {
        Ok(value) => Response::json(200, value),
        Err(_) => Response::error(500, "database_error"),
    }
}

/// `GET /api/v1/supervisor/sessions`: the live supervisor sessions, ordered
/// by thread id.
fn list_supervisor_sessions(state: &ServerState) -> Response {
    let Some(sessions) = &state.supervisor_sessions else {
        return Response::error(503, "supervisor_sessions_not_configured");
    };
    let sessions: Vec<Value> = sessions
        .list()
        .iter()
        .map(supervisor_session_json)
        .collect();
    Response::json(200, json!({ "sessions": sessions }))
}

/// `GET /api/v1/supervisor/providers/{id}/plan`: resolve one provider id
/// (`provider` or `provider:instance`) to its typed launch plan.
fn supervisor_provider_plan(state: &ServerState, provider_id: &str) -> Response {
    let Some(dispatcher) = &state.provider_dispatcher else {
        return Response::error(503, "provider_dispatcher_not_configured");
    };
    if provider_id.trim().is_empty() {
        return Response::error(400, "invalid_provider_id");
    }
    match dispatcher.resolve(provider_id) {
        Ok(plan) => Response::json(200, json!({ "plan": launch_plan_json(&plan) })),
        Err(DispatcherError::UnknownProvider(_)) => Response::error(404, "provider_not_found"),
        Err(_) => Response::error(400, "invalid_provider_id"),
    }
}

/// `GET /api/v1/supervisor/skills`: the `SKILL.md` definitions under one
/// skill root (`?root=<dir>`) or the host's own `<base_dir>/skills`
/// directory when no root is given.
///
/// An explicit root is authorized before it is read: a symlinked request path
/// is refused, and the canonicalized target must be contained in the host's
/// `<base_dir>/skills` tree or a registered project's canonical path. Every
/// refusal is the same `403 forbidden_skill_root`, so an unregistered path
/// cannot be probed for existence. The scan itself is bounded (depth and file
/// size) and skips hidden, `node_modules`, and symlinked entries. A missing
/// default root yields an empty list.
fn list_supervisor_skills(request: &Request, state: &ServerState) -> Response {
    let root = match request.query_param("root").filter(|root| !root.is_empty()) {
        Some(root) => match authorized_skill_root(Path::new(root), state) {
            Some(root) => root,
            None => return Response::error(403, "forbidden_skill_root"),
        },
        None => match &state.base_dir {
            Some(base_dir) => {
                let root = base_dir.join("skills");
                // The default host skills root is as security-sensitive as an
                // explicit one (Wave 22): a symlink there could point the
                // scan outside the host-owned tree, so refuse it even though
                // no request path named it.
                if std::fs::symlink_metadata(&root)
                    .is_ok_and(|metadata| metadata.file_type().is_symlink())
                {
                    return Response::error(403, "forbidden_skill_root");
                }
                root
            }
            None => return Response::json(200, json!({ "skills": [] })),
        },
    };
    let skills: Vec<Value> = if root.is_dir() {
        poracode_supervisor::skills_scanner::scan_skills(&[&root])
            .into_iter()
            .map(|skill| {
                json!({
                    "name": skill.name,
                    "description": skill.description,
                    "path": skill.path.to_string_lossy(),
                })
            })
            .collect()
    } else {
        Vec::new()
    };
    Response::json(200, json!({ "skills": skills }))
}

/// `POST /api/v1/attachments`: strict content-addressed upload. Returns the
/// stored record (201) with the SHA-256 id clients use for downloads.
fn post_v1_attachment(request: &Request, state: &ServerState) -> Response {
    let Some(base_dir) = &state.base_dir else {
        return Response::error(503, "attachments_not_configured");
    };
    match AttachmentStore::new(base_dir).put_json(&request.json_body()) {
        Ok(record) => Response::json(201, json!(record)),
        Err(error) => attachment_error_response(error),
    }
}

/// `GET /api/v1/attachments/{id}`: raw bytes for one stored attachment. The
/// id is validated here (400), never joined before validation, so a path
/// traversal cannot address any file outside the attachments directory.
fn get_v1_attachment(state: &ServerState, segments: &[&str]) -> Response {
    let Some(base_dir) = &state.base_dir else {
        return Response::error(503, "attachments_not_configured");
    };
    let id = segments.join("/");
    match AttachmentStore::new(base_dir).get(&id) {
        Ok(stored) => Response::attachment(&stored.record.mime_type, stored.bytes),
        Err(error) => attachment_error_response(error),
    }
}

/// Wire projection of one attachment failure.
fn attachment_error_response(error: AttachmentError) -> Response {
    match error {
        AttachmentError::InvalidRequest | AttachmentError::UnsupportedMimeType => {
            Response::error(400, "invalid_attachment")
        }
        AttachmentError::TooLarge => Response::error(413, "attachment_too_large"),
        AttachmentError::NotFound => Response::error(404, "attachment_not_found"),
        AttachmentError::Storage => Response::error(500, "attachment_store_error"),
    }
}

/// Resolve one explicit skill root to the canonical directory it may scan.
///
/// Returns `None` for a symlinked, missing, non-directory, or unregistered
/// request path. Containment is checked after canonicalization so a symlink
/// anywhere in the path cannot escape the host skills tree or a registered
/// project.
fn authorized_skill_root(root: &Path, state: &ServerState) -> Option<PathBuf> {
    let metadata = std::fs::symlink_metadata(root).ok()?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return None;
    }
    let canonical = std::fs::canonicalize(root).ok()?;
    if let Some(base_dir) = &state.base_dir {
        let host_skills = base_dir.join("skills");
        // A symlinked `<root>/skills` must not register the link target as an
        // allowed tree: canonicalizing it would authorize any external
        // directory the link points at.
        let host_skills_is_real_tree = std::fs::symlink_metadata(&host_skills)
            .is_ok_and(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink());
        if host_skills_is_real_tree
            && let Ok(canonical_host_skills) = std::fs::canonicalize(&host_skills)
            && canonical.starts_with(&canonical_host_skills)
        {
            return Some(canonical);
        }
    }
    let project_paths = state.db.as_ref()?.canonical_project_paths().ok()?;
    project_paths
        .iter()
        .any(|project| canonical.starts_with(project))
        .then_some(canonical)
}

/// Wire projection of one live supervisor session.
pub fn supervisor_session_json(session: &SupervisorSession) -> Value {
    json!({
        "threadId": session.thread_id(),
        "providerId": session.provider_id(),
        "instanceId": session.instance_id(),
        "runtimeLane": runtime_lane_name(session.runtime_lane()),
        "generation": generation_hex(session.generation()),
        "status": session.status().as_str(),
        "attention": session.attention().as_str(),
        "startedAtMs": session.started_at_ms(),
        "updatedAtMs": session.updated_at_ms(),
    })
}

/// Wire projection of one resolved provider launch plan.
pub fn launch_plan_json(plan: &RuntimeLaunchPlan) -> Value {
    json!({
        "providerId": plan.provider_id,
        "instanceId": plan.instance_id,
        "class": provider_class_name(plan.class),
        "lane": runtime_lane_name(plan.lane),
        "manifest": plan.manifest.as_ref().map(manifest_json),
    })
}

fn manifest_json(manifest: &AcpProviderManifest) -> Value {
    json!({
        "id": manifest.id,
        "displayName": manifest.display_name,
        "binary": manifest.binary,
        "acpArgs": manifest.acp_args,
        "supportsMcp": manifest.supports_mcp,
        "supportsSteering": manifest.supports_steering,
        "supportsSessionResume": manifest.supports_session_resume,
        "hookSupported": manifest.hook_supported,
    })
}

fn provider_class_name(class: ProviderClass) -> &'static str {
    match class {
        ProviderClass::Class1Acp => "class1_acp",
        ProviderClass::Class2Native => "class2_native",
        ProviderClass::Class3NodeSidecar => "class3_node_sidecar",
    }
}

fn runtime_lane_name(lane: RuntimeLane) -> &'static str {
    match lane {
        RuntimeLane::Acp => "acp",
        RuntimeLane::CodexJsonRpc => "codex_json_rpc",
        RuntimeLane::OpenCodeHttpSse => "opencode_http_sse",
        RuntimeLane::MuseMsp => "muse_msp",
        RuntimeLane::PiJsonl => "pi_jsonl",
        RuntimeLane::DevinAcp => "devin_acp",
        RuntimeLane::AntigravityAcp => "antigravity_acp",
        RuntimeLane::GrokAcp => "grok_acp",
        RuntimeLane::ClaudeStreamJson => "claude_stream_json",
        RuntimeLane::NodeSidecar => "node_sidecar",
    }
}

fn generation_hex(generation: poracode_custody::ExecutionGeneration) -> String {
    use std::fmt::Write as _;
    let mut hex = String::with_capacity(32);
    for byte in generation.0 {
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

/// `POST /api/v1/supervisor/rpc`: forward one authenticated supervisor RPC.
///
/// The body is `{ "method": string, "payload"?: unknown }`; the correlated
/// supervisor reply becomes `200 {"ok":true,"result":...}`. Without a
/// configured bridge the route is `503 supervisor_bridge_not_configured`;
/// transport, handshake, or supervisor refusal errors are `502
/// supervisor_bridge_error`.
fn supervisor_rpc(request: &Request, state: &ServerState) -> Response {
    let body = request.json_body();
    let Some(method) = body
        .get("method")
        .and_then(Value::as_str)
        .filter(|method| !method.is_empty())
    else {
        return Response::error_with_message(
            400,
            "invalid_request",
            "method must be a non-empty string.",
        );
    };
    if state.native_supervisor.is_none() && state.supervisor_bridge.is_none() {
        return Response::error(503, "supervisor_bridge_not_configured");
    }
    let payload = body.get("payload").cloned().unwrap_or(Value::Null);
    match crate::native_supervisor::dispatch_native_or_bridge(
        state.native_supervisor.as_deref(),
        state.supervisor_bridge.as_deref(),
        method,
        payload,
    ) {
        Ok(result) => Response::json(200, json!({ "ok": true, "result": result })),
        Err(crate::supervisor_bridge::SupervisorBridgeError::Closed(_))
            if state.supervisor_bridge.is_none() =>
        {
            Response::error(503, "supervisor_bridge_not_configured")
        }
        Err(error) => Response::error_with_message(
            502,
            "supervisor_bridge_error",
            &format!("Supervisor request failed: {error}"),
        ),
    }
}

/// Validate one settings version-expectation field. `Ok(None)` means the
/// field is absent (or JSON null, treated as absent); `Ok(Some(n))` is a
/// well-formed non-negative integer expectation; `Err(())` is malformed
/// (boolean, float, array/object, negative, or non-numeric string) and the
/// caller must refuse with 400 rather than silently disabling the CAS.
fn parse_version_field(value: Option<&Value>) -> Result<Option<i64>, ()> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => match number.as_i64() {
            Some(version) if version >= 0 => Ok(Some(version)),
            _ => Err(()),
        },
        Some(Value::String(text)) => match text.trim().parse::<i64>() {
            Ok(version) if version >= 0 => Ok(Some(version)),
            _ => Err(()),
        },
        Some(_) => Err(()),
    }
}

/// The `expectedVersion` expectation (falling back to `version`), or `Err`
/// when a present field is malformed.
fn expected_version(body_map: &serde_json::Map<String, Value>) -> Result<Option<i64>, ()> {
    if body_map.contains_key("expectedVersion") {
        parse_version_field(body_map.get("expectedVersion"))
    } else {
        parse_version_field(body_map.get("version"))
    }
}

/// `PUT /api/settings`: merge a JSON-object patch into `shared-settings`.
/// Forbidden secret keys are refused (400); an optional
/// `expectedVersion`/`version` CAS mismatch is a 409. Success persists via
/// the writer's `set_state` op and publishes `settings-updated`.
fn put_settings(request: &Request, state: &ServerState, db: &EmbeddedDb) -> Response {
    let body = request.json_body();
    let Some(body_map) = body.as_object() else {
        return Response::error(400, "invalid_settings");
    };
    let expected = match expected_version(body_map) {
        Ok(expected) => expected,
        Err(()) => {
            return Response::error_with_message(
                400,
                "invalid_settings",
                "expectedVersion must be a non-negative integer.",
            );
        }
    };
    let patch: Value = if let Some(wrapped) = body_map.get("settings").filter(|v| v.is_object()) {
        wrapped.clone()
    } else if let Some(wrapped) = body_map.get("patch").filter(|v| v.is_object()) {
        wrapped.clone()
    } else {
        let mut map = body_map.clone();
        map.remove("expectedVersion");
        map.remove("version");
        Value::Object(map)
    };
    match crate::settings_authority::write_compat_settings_patch(
        state.settings.as_deref(),
        Some(db),
        &state.events,
        &patch,
        expected,
        true,
        true,
    ) {
        Ok((merged, version)) => Response::json(
            200,
            json!({
                "settings": merged.clone(),
                "sharedSettings": merged,
                "version": version,
                "settingsVersion": version,
            }),
        ),
        Err(crate::settings_authority::CompatSettingsWriteError::Conflict { current_version }) => {
            Response::error_with_message(
                409,
                "settings_conflict",
                &format!("Settings version conflict; current version is {current_version}."),
            )
        }
        Err(crate::settings_authority::CompatSettingsWriteError::ForbiddenSettingKey(key)) => {
            Response::error_with_message(
                400,
                "forbidden_setting_key",
                &format!("Settings key '{key}' is forbidden."),
            )
        }
        Err(crate::settings_authority::CompatSettingsWriteError::Forbidden {
            code,
            message,
            ..
        }) => Response::error_with_message(403, code, &message),
        Err(
            crate::settings_authority::CompatSettingsWriteError::Invalid(message)
            | crate::settings_authority::CompatSettingsWriteError::Database(message),
        ) => Response::error_with_message(400, "invalid_settings", &message),
    }
}

/// `PUT /api/projects/{id}/notes`: save notes through the writer's
/// compare-and-set op and publish `project-notes-updated` under the same
/// DB lock (see `EmbeddedDb::compare_and_set_project_notes`).
///
/// Accepted shapes (canonical guarded write first):
/// - `{ baseRevision, replacement: { doc, todos } }` — a stale
///   `baseRevision` is a 409 `project_notes_conflict`;
/// - `{ notes: { doc, todos } }` and legacy `{ doc, todos }` — last writer
///   wins unless a `baseRevision`/`expectedRevision`/`revision` is carried.
///
/// A body with none of `replacement`/`notes`/`doc`/`todos` is refused with
/// 400 `invalid_request` instead of silently erasing the notes.
fn put_project_notes(
    request: &Request,
    state: &ServerState,
    db: &EmbeddedDb,
    project_id: &str,
) -> Response {
    let body = request.json_body();
    let Some(body_map) = body.as_object() else {
        return Response::error(400, "invalid_request");
    };
    let replacement_map: Option<&serde_json::Map<String, Value>> =
        if let Some(replacement) = body_map.get("replacement").filter(|v| v.is_object()) {
            replacement.as_object()
        } else if body_map.contains_key("replacement") {
            return Response::error(400, "invalid_request");
        } else if let Some(notes) = body_map.get("notes").filter(|v| v.is_object()) {
            notes.as_object()
        } else if body_map.contains_key("doc") || body_map.contains_key("todos") {
            Some(body_map)
        } else {
            None
        };
    let Some(notes_map) = replacement_map else {
        return Response::error(400, "invalid_request");
    };
    // Caller-supplied base revision: top-level `baseRevision` (guarded
    // shape), then the legacy notes-object spellings.
    let caller_base = body_map
        .get("baseRevision")
        .or_else(|| notes_map.get("baseRevision"))
        .or_else(|| notes_map.get("expectedRevision"))
        .or_else(|| notes_map.get("revision"))
        .cloned();
    let replacement = json!({
        "doc": notes_map.get("doc").cloned().unwrap_or(Value::Null),
        "todos": notes_map.get("todos").cloned().unwrap_or_else(|| json!([])),
    });
    let updated_at = body_map
        .get("updatedAt")
        .and_then(Value::as_str)
        .or_else(|| notes_map.get("updatedAt").and_then(Value::as_str))
        .map(str::to_owned)
        .unwrap_or_else(now_iso);
    match db.compare_and_set_project_notes(
        project_id,
        caller_base,
        &replacement,
        &updated_at,
        &state.events,
    ) {
        Ok(ProjectNotesSave::Saved(notes)) => {
            Response::json(200, json!({ "projectId": project_id, "notes": notes }))
        }
        Ok(ProjectNotesSave::ProjectMissing) => Response::error(404, "project_not_found"),
        Ok(ProjectNotesSave::Conflict) => Response::error(409, "project_notes_conflict"),
        Err(message) => Response::error_with_message(400, "invalid_notes", &message),
    }
}

/// `PUT /api/v1/projects/{id}/notes`: the stateful notes mutation route.
///
/// A canonical guarded write (`{ baseRevision, replacement: { doc, todos } }`)
/// dispatches the writer's `compare_and_set_project_notes` op; a legacy
/// one-shot write (`{ notes: ... }` or `{ doc, todos }`) dispatches
/// `set_project_notes`. Both paths publish `project-notes-updated` from
/// `EmbeddedDb`.
fn put_v1_project_notes(
    request: &Request,
    state: &ServerState,
    db: &EmbeddedDb,
    project_id: &str,
) -> Response {
    let body = request.json_body();
    let Some(body_map) = body.as_object() else {
        return Response::error(400, "invalid_request");
    };
    if body_map.contains_key("replacement") {
        let Some(replacement_map) = body_map.get("replacement").and_then(Value::as_object) else {
            return Response::error(400, "invalid_request");
        };
        let caller_base = body_map
            .get("baseRevision")
            .or_else(|| body_map.get("expectedRevision"))
            .or_else(|| body_map.get("revision"))
            .cloned();
        let replacement = json!({
            "doc": replacement_map.get("doc").cloned().unwrap_or(Value::Null),
            "todos": replacement_map.get("todos").cloned().unwrap_or_else(|| json!([])),
        });
        let updated_at = body_map
            .get("updatedAt")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(now_iso);
        return match db.compare_and_set_project_notes(
            project_id,
            caller_base,
            &replacement,
            &updated_at,
            &state.events,
        ) {
            Ok(ProjectNotesSave::Saved(notes)) => {
                Response::json(200, json!({ "projectId": project_id, "notes": notes }))
            }
            Ok(ProjectNotesSave::ProjectMissing) => Response::error(404, "project_not_found"),
            Ok(ProjectNotesSave::Conflict) => Response::error(409, "project_notes_conflict"),
            Err(message) => Response::error_with_message(400, "invalid_notes", &message),
        };
    }
    let notes_map = if let Some(notes) = body_map.get("notes").filter(|v| v.is_object()) {
        notes.as_object()
    } else if body_map.contains_key("doc") || body_map.contains_key("todos") {
        Some(body_map)
    } else {
        None
    };
    let Some(notes_map) = notes_map else {
        return Response::error(400, "invalid_request");
    };
    let replacement = json!({
        "doc": notes_map.get("doc").cloned().unwrap_or(Value::Null),
        "todos": notes_map.get("todos").cloned().unwrap_or_else(|| json!([])),
    });
    let updated_at = body_map
        .get("updatedAt")
        .and_then(Value::as_str)
        .or_else(|| notes_map.get("updatedAt").and_then(Value::as_str))
        .map(str::to_owned)
        .unwrap_or_else(now_iso);
    match db.set_project_notes(project_id, &replacement, &updated_at, &state.events) {
        Ok(ProjectNotesSave::Saved(notes)) => {
            Response::json(200, json!({ "projectId": project_id, "notes": notes }))
        }
        Ok(ProjectNotesSave::ProjectMissing) => Response::error(404, "project_not_found"),
        Ok(ProjectNotesSave::Conflict) => Response::error(409, "project_notes_conflict"),
        Err(message) => Response::error_with_message(400, "invalid_notes", &message),
    }
}

/// The schedule (or nested `task`) object from a v1 schedule write body.
fn schedule_task_from_body(body: &Value) -> Option<Value> {
    let map = body.as_object()?;
    match map.get("task") {
        Some(task) if task.is_object() => Some(task.clone()),
        Some(_) => None,
        None => Some(body.clone()),
    }
}

/// The PR watch (or nested `watch`) object from a v1 PR-watch write body.
fn pr_watch_from_body(body: &Value) -> Option<Value> {
    let map = body.as_object()?;
    match map.get("watch") {
        Some(watch) if watch.is_object() => Some(watch.clone()),
        Some(_) => None,
        None => Some(body.clone()),
    }
}

/// `POST /api/v1/schedules`: upsert one task (`{ task }` or a flat task).
fn post_v1_schedule(request: &Request, state: &ServerState, db: &EmbeddedDb) -> Response {
    let body = request.json_body();
    let Some(task) = schedule_task_from_body(&body) else {
        return Response::error(400, "invalid_schedule");
    };
    match db.upsert_schedule(&task, &state.events) {
        Ok(schedule) => Response::json(200, json!({ "ok": true, "schedule": schedule })),
        Err(message) => Response::error_with_message(400, "invalid_schedule", &message),
    }
}

/// `DELETE /api/v1/schedules/{id}`: idempotent task delete.
fn delete_v1_schedule(state: &ServerState, db: &EmbeddedDb, schedule_id: &str) -> Response {
    if schedule_id.trim().is_empty() {
        return Response::error(400, "invalid_schedule");
    }
    match db.delete_schedule(schedule_id, &state.events) {
        Ok(deleted) => Response::json(
            200,
            json!({ "ok": true, "deleted": deleted, "scheduleId": schedule_id }),
        ),
        Err(_) => Response::error(500, "database_error"),
    }
}

/// `POST /api/v1/pr-watches`: upsert one watch (`{ watch }` or a flat watch).
fn post_v1_pr_watch(request: &Request, state: &ServerState, db: &EmbeddedDb) -> Response {
    let body = request.json_body();
    let Some(watch) = pr_watch_from_body(&body) else {
        return Response::error(400, "invalid_pr_watch");
    };
    match db.upsert_pr_watch(&watch, &state.events) {
        Ok(stored) => Response::json(200, json!({ "ok": true, "watch": stored })),
        Err(message) => Response::error_with_message(400, "invalid_pr_watch", &message),
    }
}

/// Parse `DELETE /api/v1/pr-watches/{projectId}:{prNumber}`.
fn parse_pr_watch_id(raw: &str) -> Option<(String, i64)> {
    let (project_id, pr_number) = raw.rsplit_once(':')?;
    let project_id = project_id.trim();
    let pr_number: i64 = pr_number.trim().parse().ok()?;
    if project_id.is_empty() || pr_number <= 0 {
        return None;
    }
    Some((project_id.to_owned(), pr_number))
}

/// `DELETE /api/v1/pr-watches/{projectId}:{prNumber}`: idempotent delete.
fn delete_v1_pr_watch(state: &ServerState, db: &EmbeddedDb, watch_id: &str) -> Response {
    let Some((project_id, pr_number)) = parse_pr_watch_id(watch_id) else {
        return Response::error_with_message(
            400,
            "invalid_pr_watch",
            "PR watch id must be <projectId>:<prNumber>.",
        );
    };
    match db.delete_pr_watch(&project_id, pr_number, &state.events) {
        Ok(deleted) => Response::json(
            200,
            json!({
                "ok": true,
                "deleted": deleted,
                "projectId": project_id,
                "prNumber": pr_number,
            }),
        ),
        Err(_) => Response::error(500, "database_error"),
    }
}

/// The memory entry (or nested `entry`) object from a v1 memory write body.
fn memory_entry_from_body(body: &Value) -> Option<Value> {
    let map = body.as_object()?;
    match map.get("entry") {
        Some(entry) if entry.is_object() => Some(entry.clone()),
        Some(_) => None,
        None => Some(body.clone()),
    }
}

/// `POST /api/v1/memory/entries`: upsert one entry (`{ entry }` or flat),
/// dispatch `upsert_memory_entry`, and publish `memory-entry-upserted`.
fn post_v1_memory_entry(request: &Request, state: &ServerState, db: &EmbeddedDb) -> Response {
    let body = request.json_body();
    let Some(entry) = memory_entry_from_body(&body) else {
        return Response::error(400, "invalid_memory_entry");
    };
    match db.upsert_memory_entry(&entry, &state.events) {
        Ok(stored) => Response::json(200, json!({ "ok": true, "entry": stored })),
        Err(message) => Response::error_with_message(400, "invalid_memory_entry", &message),
    }
}

/// `DELETE /api/v1/memory/entries/{id}`: idempotent entry delete that
/// publishes `memory-entry-deleted` only when a row was removed.
fn delete_v1_memory_entry(state: &ServerState, db: &EmbeddedDb, entry_id: &str) -> Response {
    if entry_id.trim().is_empty() {
        return Response::error(400, "invalid_memory_entry");
    }
    match db.delete_memory_entry(entry_id, &state.events) {
        Ok(deleted) => Response::json(
            200,
            json!({ "ok": true, "deleted": deleted, "entryId": entry_id }),
        ),
        Err(_) => Response::error(500, "database_error"),
    }
}

/// `POST /api/v1/usage/events`: append durable usage events
/// (`{ events: [...] }`) and publish `usage-events-appended` with the count.
fn post_v1_usage_events(request: &Request, state: &ServerState, db: &EmbeddedDb) -> Response {
    let body = request.json_body();
    match db.append_usage_events(&body, &state.events) {
        Ok(count) => Response::json(200, json!({ "ok": true, "count": count })),
        Err(message) => Response::error_with_message(400, "invalid_usage_events", &message),
    }
}

/// The current local day index for a usage timezone offset, matching the
/// writer reader's `local_day_index` (`(ts + offsetMinutes * 60_000) / day`).
fn current_day_index(offset_minutes: i64) -> i64 {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0);
    (ms + offset_minutes.saturating_mul(60_000)).div_euclid(86_400_000)
}

/// The project (or nested `project`) object from a v1 project write body.
fn project_from_body(body: &Value) -> Option<Value> {
    let map = body.as_object()?;
    match map.get("project") {
        Some(project) if project.is_object() => Some(project.clone()),
        Some(_) => None,
        None => Some(body.clone()),
    }
}

/// The thread (or nested `thread`) object from a v1 thread write body.
fn thread_from_body(body: &Value) -> Option<Value> {
    let map = body.as_object()?;
    match map.get("thread") {
        Some(thread) if thread.is_object() => Some(thread.clone()),
        Some(_) => None,
        None => Some(body.clone()),
    }
}

/// `POST /api/v1/projects`: upsert one project (`{ project }` or flat).
fn post_v1_project(request: &Request, state: &ServerState, db: &EmbeddedDb) -> Response {
    let body = request.json_body();
    let Some(project) = project_from_body(&body) else {
        return Response::error(400, "invalid_project");
    };
    let sort_order = body.get("sortOrder").and_then(Value::as_i64).unwrap_or(0);
    match db.upsert_project(&project, sort_order, &state.events) {
        Ok(project) => Response::json(200, json!({ "ok": true, "project": project })),
        Err(message) => Response::error_with_message(400, "invalid_project", &message),
    }
}

/// `DELETE /api/v1/projects/{id}`: idempotent project delete.
fn delete_v1_project(state: &ServerState, db: &EmbeddedDb, project_id: &str) -> Response {
    if project_id.trim().is_empty() {
        return Response::error(400, "invalid_project");
    }
    match db.delete_project(project_id, &state.events) {
        Ok(deleted) => Response::json(
            200,
            json!({ "ok": true, "deleted": deleted, "projectId": project_id }),
        ),
        Err(_) => Response::error(500, "database_error"),
    }
}

/// `POST /api/v1/threads`: upsert one thread (`{ thread }` or flat).
fn post_v1_thread(request: &Request, state: &ServerState, db: &EmbeddedDb) -> Response {
    let body = request.json_body();
    let Some(thread) = thread_from_body(&body) else {
        return Response::error(400, "invalid_thread");
    };
    let sort_order = body.get("sortOrder").and_then(Value::as_i64).unwrap_or(0);
    match db.upsert_thread(&thread, sort_order, &state.events) {
        Ok(thread) => Response::json(200, json!({ "ok": true, "thread": thread })),
        Err(message) => Response::error_with_message(400, "invalid_thread", &message),
    }
}

/// `PATCH /api/v1/threads/{id}`: update one thread's metadata
/// (`{ update: { ... } }` or the flat metadata fields).
fn patch_v1_thread(
    request: &Request,
    state: &ServerState,
    db: &EmbeddedDb,
    thread_id: &str,
) -> Response {
    const THREAD_METADATA_FIELDS: [&str; 7] = [
        "title",
        "done",
        "doneAt",
        "starred",
        "archived",
        "archivedAt",
        "updatedAt",
    ];
    let body = request.json_body();
    let Some(body_map) = body.as_object() else {
        return Response::error(400, "invalid_thread");
    };
    let update = match body_map.get("update") {
        Some(update) if update.is_object() => update.clone(),
        Some(_) => return Response::error(400, "invalid_thread"),
        None => body.clone(),
    };
    let Some(update_map) = update.as_object() else {
        return Response::error(400, "invalid_thread");
    };
    if !THREAD_METADATA_FIELDS
        .iter()
        .any(|field| update_map.contains_key(*field))
    {
        return Response::error_with_message(
            400,
            "invalid_thread",
            "update must contain at least one thread metadata field.",
        );
    }
    match db.update_thread_metadata(thread_id, &update, &state.events) {
        Ok(Some(thread)) => Response::json(
            200,
            json!({ "ok": true, "threadId": thread_id, "thread": thread }),
        ),
        Ok(None) => Response::error(404, "thread_not_found"),
        Err(message) => Response::error_with_message(400, "invalid_thread", &message),
    }
}

/// `POST /api/v1/threads/{id}/runtime-events`: apply one batch
/// (`{ events: [...] }`) through the writer's `apply_thread_runtime_events`
/// op and publish `thread-runtime-events` under the writer lock. An empty
/// batch commits idempotently without a broadcast.
fn post_v1_thread_runtime_events(
    request: &Request,
    state: &ServerState,
    db: &EmbeddedDb,
    thread_id: &str,
) -> Response {
    if thread_id.trim().is_empty() {
        return Response::error(400, "invalid_thread");
    }
    let body = request.json_body();
    let Some(events) = body.get("events").and_then(Value::as_array) else {
        return Response::error_with_message(
            400,
            "invalid_runtime_events",
            "events must be an array.",
        );
    };
    if events.iter().any(|event| !event.is_object()) {
        return Response::error_with_message(
            400,
            "invalid_runtime_events",
            "Every runtime event must be an object.",
        );
    }
    match db.apply_thread_runtime_events(thread_id, events, &state.events) {
        Ok(Some(count)) => Response::json(
            200,
            json!({ "ok": true, "threadId": thread_id, "count": count }),
        ),
        Ok(None) => Response::error(404, "thread_not_found"),
        Err(message) => Response::error_with_message(400, "invalid_runtime_events", &message),
    }
}

/// `DELETE /api/v1/threads/{id}`: idempotent thread delete.
fn delete_v1_thread(state: &ServerState, db: &EmbeddedDb, thread_id: &str) -> Response {
    if thread_id.trim().is_empty() {
        return Response::error(400, "invalid_thread");
    }
    match db.delete_thread(thread_id, &state.events) {
        Ok(deleted) => Response::json(
            200,
            json!({ "ok": true, "deleted": deleted, "threadId": thread_id }),
        ),
        Err(_) => Response::error(500, "database_error"),
    }
}

/// `GET /api/v1/auth/sessions`: paired-session summaries in the
/// `remoteAccessSessionSchema` wire shape (never token hashes), with live
/// `connected` state from the WebSocket latch registry.
fn list_v1_auth_sessions(state: &ServerState) -> Response {
    let Some(auth) = &state.auth else {
        return Response::error(503, "auth_not_configured");
    };
    let connected = crate::ws::connected_session_ids(&state.ws_revocations);
    Response::json(
        200,
        json!({ "sessions": auth.list_sessions(|id| connected.contains(id)) }),
    )
}

/// `DELETE /api/v1/auth/sessions/{id}`: revoke one paired session, close its
/// live WebSockets with 1008, and publish `auth-session-revoked` to the
/// remaining connections (mirrors `RemoteAccessServer.releaseLiveSession`).
fn delete_v1_auth_session(state: &ServerState, session_id: &str) -> Response {
    let Some(auth) = &state.auth else {
        return Response::error(503, "auth_not_configured");
    };
    let revoked = match auth.revoke_session(session_id) {
        Ok(revoked) => revoked,
        Err(error) => return Response::from_auth(error),
    };
    if revoked {
        crate::ws::revoke_ws_session(&state.ws_revocations, session_id);
        state.events.publish(json!({
            "type": "auth-session-revoked",
            "kind": "auth-session-revoked",
            "sessionId": session_id,
        }));
    }
    Response::json(
        200,
        json!({ "ok": true, "deleted": revoked, "sessionId": session_id }),
    )
}

fn now_iso() -> String {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| u64::try_from(duration.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0);
    poracode_hostdb_writer::writer::format_iso8601(i64::try_from(ms).unwrap_or(i64::MAX))
}

fn static_response(web: &StaticWeb, method: &str, path: &str) -> Response {
    match web.serve(method, path) {
        StaticOutcome::Found {
            content_type,
            body,
            content_length,
        } => Response {
            status: 200,
            content_type,
            body,
            content_length: Some(content_length),
            cache_control: None,
            headers: Vec::new(),
        },
        StaticOutcome::Forbidden => Response::error(403, "forbidden"),
        StaticOutcome::NotFound => Response::error(404, "not_found"),
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic, clippy::assertions_on_constants)]
mod tests {
    use super::*;

    fn state() -> ServerState {
        ServerState::new("owner-gen".to_owned(), json!({}))
    }

    fn state_with_auth() -> (ServerState, Arc<AuthStore>, String) {
        let dir = tempfile::tempdir().expect("tempdir");
        let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
        let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
        let grant = auth
            .exchange_pairing(&pairing, None, None)
            .expect("exchange");
        let access = grant["accessToken"].as_str().expect("access").to_owned();
        let state =
            ServerState::new("owner-gen".to_owned(), json!({})).with_auth(Arc::clone(&auth));
        // Leak the tempdir so the auth file stays valid for the test.
        std::mem::forget(dir);
        (state, auth, access)
    }

    fn v1_request(method: &str, path: &str, access: &str) -> Request {
        Request {
            method: method.to_owned(),
            raw_target: path.to_owned(),
            path: path.to_owned(),
            query: Vec::new(),
            headers: vec![("authorization".to_owned(), format!("Bearer {access}"))],
            body: b"{}".to_vec(),
        }
    }

    fn request_with_body(method: &str, path: &str, access: &str, body: Value) -> Request {
        Request {
            method: method.to_owned(),
            raw_target: path.to_owned(),
            path: path.to_owned(),
            query: Vec::new(),
            headers: vec![("authorization".to_owned(), format!("Bearer {access}"))],
            body: body.to_string().into_bytes(),
        }
    }

    fn request_with_query(
        method: &str,
        path: &str,
        access: &str,
        query: &[(&str, &str)],
    ) -> Request {
        let query_str = query
            .iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join("&");
        let raw_target = if query_str.is_empty() {
            path.to_owned()
        } else {
            format!("{path}?{query_str}")
        };
        Request {
            method: method.to_owned(),
            raw_target,
            path: path.to_owned(),
            query: query
                .iter()
                .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
                .collect(),
            headers: vec![("authorization".to_owned(), format!("Bearer {access}"))],
            body: b"{}".to_vec(),
        }
    }

    fn ingress_request(secret: Option<&str>, method: &str, body: Vec<u8>) -> Request {
        Request {
            method: method.to_owned(),
            raw_target: "/v1/agent-event".to_owned(),
            path: "/v1/agent-event".to_owned(),
            query: Vec::new(),
            headers: secret
                .map(|secret| ("authorization".to_owned(), format!("Bearer {secret}")))
                .into_iter()
                .collect(),
            body,
        }
    }

    fn loopback_peer() -> SocketAddr {
        "127.0.0.1:50123".parse().expect("loopback peer")
    }

    fn next_event(receiver: &std::sync::mpsc::Receiver<(u64, String)>) -> Value {
        let frame = receiver.recv().expect("event frame");
        serde_json::from_str(&frame.1).expect("event frame JSON")
    }

    #[test]
    fn v1_mutations_require_operate_scope_even_for_post_and_delete() {
        let dir = tempfile::tempdir().expect("tempdir");
        let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
        let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
        let grant = auth
            .exchange_pairing(&pairing, Some(&["session:read".to_owned()]), None)
            .expect("read-only exchange");
        let read_access = grant["accessToken"].as_str().expect("access").to_owned();
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
        let state = ServerState::new("owner-gen".to_owned(), json!({}))
            .with_db(db)
            .with_auth(auth);
        for (method, path) in [
            ("PUT", "/api/v1/projects/p1/notes"),
            ("POST", "/api/v1/projects"),
            ("DELETE", "/api/v1/projects/p1"),
            ("POST", "/api/v1/threads"),
            ("PATCH", "/api/v1/threads/t1"),
            ("DELETE", "/api/v1/threads/t1"),
            ("POST", "/api/v1/threads/t1/runtime-events"),
            ("DELETE", "/api/v1/auth/sessions/session-1"),
            ("POST", "/api/v1/schedules"),
            ("DELETE", "/api/v1/schedules/s1"),
            ("POST", "/api/v1/pr-watches"),
            ("DELETE", "/api/v1/pr-watches/p1:1"),
            ("POST", "/api/v1/memory/entries"),
            ("DELETE", "/api/v1/memory/entries/m1"),
            ("POST", "/api/v1/usage/events"),
        ] {
            let response = api_dispatch(&v1_request(method, path, &read_access), &state);
            assert_eq!(response.status, 403, "{method} {path}");
            let body: Value = serde_json::from_slice(&response.body).expect("error body");
            assert_eq!(body["error"]["code"], json!("missing_scope"), "{body}");
        }
    }

    #[test]
    fn v1_project_and_thread_mutations_round_trip_and_publish_events() {
        let dir = tempfile::tempdir().expect("tempdir");
        let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
        let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
        let grant = auth
            .exchange_pairing(&pairing, None, None)
            .expect("exchange");
        let access = grant["accessToken"].as_str().expect("access").to_owned();
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
        let state = ServerState::new("owner-gen".to_owned(), json!({}))
            .with_db(db)
            .with_auth(auth);
        let (_id, events) = state.events().subscribe();

        let project = json!({
            "id": "p1",
            "name": "Project One",
            "location": {"kind": "posix", "path": "/tmp/p1"},
            "createdAt": "2026-01-01T00:00:00.000Z"
        });
        let response = api_dispatch(
            &request_with_body(
                "POST",
                "/api/v1/projects",
                &access,
                json!({ "project": project }),
            ),
            &state,
        );
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_slice(&response.body).expect("project body");
        assert_eq!(body["project"]["id"], json!("p1"), "{body}");
        assert_eq!(body["project"]["name"], json!("Project One"), "{body}");
        let frame = next_event(&events);
        assert_eq!(frame["event"]["type"], json!("project-upserted"), "{frame}");
        assert_eq!(frame["event"]["kind"], json!("project-upserted"), "{frame}");
        assert_eq!(frame["event"]["project"]["id"], json!("p1"), "{frame}");

        let thread = json!({
            "id": "t1",
            "projectId": "p1",
            "title": "Thread One",
            "agentKind": "claude",
            "config": {"model": "m"},
            "status": "inactive",
            "attention": "none",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "updatedAt": "2026-01-01T00:00:00.000Z"
        });
        let response = api_dispatch(
            &request_with_body(
                "POST",
                "/api/v1/threads",
                &access,
                json!({ "thread": thread }),
            ),
            &state,
        );
        assert_eq!(response.status, 200);
        let frame = next_event(&events);
        assert_eq!(frame["event"]["type"], json!("thread-upserted"), "{frame}");
        assert_eq!(
            frame["event"]["thread"]["title"],
            json!("Thread One"),
            "{frame}"
        );

        let response = api_dispatch(
            &request_with_body(
                "PATCH",
                "/api/v1/threads/t1",
                &access,
                json!({
                    "title": "Renamed",
                    "done": false,
                    "starred": true,
                    "updatedAt": "2026-01-02T00:00:00.000Z"
                }),
            ),
            &state,
        );
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_slice(&response.body).expect("thread body");
        assert_eq!(body["thread"]["title"], json!("Renamed"), "{body}");
        assert_eq!(body["thread"]["starred"], json!(1), "{body}");
        let frame = next_event(&events);
        assert_eq!(
            frame["event"]["type"],
            json!("thread-metadata-updated"),
            "{frame}"
        );
        assert_eq!(
            frame["event"]["thread"]["title"],
            json!("Renamed"),
            "{frame}"
        );

        // Reject a mixed invalid patch atomically, without publishing.
        let invalid = api_dispatch(
            &request_with_body(
                "PATCH",
                "/api/v1/threads/t1",
                &access,
                json!({"title":"Rejected","starred":"false"}),
            ),
            &state,
        );
        assert_eq!(invalid.status, 400);
        let rename = api_dispatch(
            &request_with_body(
                "PATCH",
                "/api/v1/threads/t1",
                &access,
                json!({"update":{"title":"Only the title"}}),
            ),
            &state,
        );
        assert_eq!(rename.status, 200);
        let frame = next_event(&events);
        let saved = &frame["event"]["thread"];
        assert_eq!(saved["title"], "Only the title");
        assert_eq!(saved["starred"], 1);
        assert_eq!(saved["updatedAt"], "2026-01-02T00:00:00.000Z");

        let response = api_dispatch(
            &request_with_body("DELETE", "/api/v1/threads/t1", &access, json!({})),
            &state,
        );
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_slice(&response.body).expect("thread delete body");
        assert_eq!(body["deleted"], json!(true), "{body}");
        let frame = next_event(&events);
        assert_eq!(frame["event"]["type"], json!("thread-deleted"), "{frame}");
        assert_eq!(frame["event"]["threadId"], json!("t1"), "{frame}");

        // A second delete is a no-op: no row, no event, still 200.
        let seq = state.events().current_seq();
        let response = api_dispatch(
            &request_with_body("DELETE", "/api/v1/threads/t1", &access, json!({})),
            &state,
        );
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_slice(&response.body).expect("thread delete body");
        assert_eq!(body["deleted"], json!(false), "{body}");
        assert_eq!(state.events().current_seq(), seq);

        let response = api_dispatch(
            &request_with_body("DELETE", "/api/v1/projects/p1", &access, json!({})),
            &state,
        );
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_slice(&response.body).expect("project delete body");
        assert_eq!(body["deleted"], json!(true), "{body}");
        let frame = next_event(&events);
        assert_eq!(frame["event"]["type"], json!("project-deleted"), "{frame}");
        assert_eq!(frame["event"]["projectId"], json!("p1"), "{frame}");

        // Missing ids are refused before any writer dispatch.
        let response = api_dispatch(
            &request_with_body("POST", "/api/v1/projects", &access, json!({"project": {}})),
            &state,
        );
        assert_eq!(response.status, 400);
        let response = api_dispatch(
            &request_with_body(
                "PATCH",
                "/api/v1/threads/t1",
                &access,
                json!({"update": {}}),
            ),
            &state,
        );
        assert_eq!(response.status, 400);
        let response = api_dispatch(
            &request_with_body(
                "PATCH",
                "/api/v1/threads/missing",
                &access,
                json!({"title": "x", "updatedAt": "2026-01-02T00:00:00.000Z"}),
            ),
            &state,
        );
        assert_eq!(response.status, 404);
    }

    #[test]
    fn v1_memory_and_usage_routes_round_trip_and_publish_events() {
        let dir = tempfile::tempdir().expect("tempdir");
        let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
        let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
        let grant = auth
            .exchange_pairing(&pairing, None, None)
            .expect("exchange");
        let access = grant["accessToken"].as_str().expect("access").to_owned();
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
        let state = ServerState::new("owner-gen".to_owned(), json!({}))
            .with_db(db)
            .with_auth(auth);
        let (_id, events) = state.events().subscribe();

        let unauthenticated = Request {
            method: "GET".to_owned(),
            raw_target: "/api/v1/memory/entries".to_owned(),
            path: "/api/v1/memory/entries".to_owned(),
            query: Vec::new(),
            headers: Vec::new(),
            body: Vec::new(),
        };
        assert_eq!(api_dispatch(&unauthenticated, &state).status, 401);

        let entry = json!({
            "id": "m-old",
            "scope": "global",
            "projectId": null,
            "repoKey": null,
            "category": "fact",
            "summary": "Older entry",
            "body": "old body",
            "confidence": 0.5,
            "polarity": "positive",
            "quote": null,
            "lockedByUser": false,
            "pinned": false,
            "archived": false,
            "usageCount": 0,
            "lastUsedAt": null,
            "createdAt": "2026-01-01T00:00:00.000Z",
            "updatedAt": "2026-01-01T00:00:00.000Z",
            "source": "manual"
        });
        let response = api_dispatch(
            &request_with_body(
                "POST",
                "/api/v1/memory/entries",
                &access,
                json!({ "entry": entry }),
            ),
            &state,
        );
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_slice(&response.body).expect("entry body");
        assert_eq!(body["entry"]["id"], json!("m-old"), "{body}");
        assert_eq!(body["entry"]["summary"], json!("Older entry"), "{body}");
        let frame = next_event(&events);
        assert_eq!(
            frame["event"]["type"],
            json!("memory-entry-upserted"),
            "{frame}"
        );
        assert_eq!(frame["event"]["entry"]["id"], json!("m-old"), "{frame}");

        // The flat body shape is accepted, and the newer entry sorts first.
        let response = api_dispatch(
            &request_with_body(
                "POST",
                "/api/v1/memory/entries",
                &access,
                json!({
                    "id": "m-new",
                    "scope": "global",
                    "category": "fact",
                    "summary": "Newer entry",
                    "body": "new body",
                    "confidence": 0.9,
                    "polarity": "positive",
                    "updatedAt": "2026-02-01T00:00:00.000Z",
                    "createdAt": "2026-02-01T00:00:00.000Z",
                    "source": "manual"
                }),
            ),
            &state,
        );
        assert_eq!(response.status, 200);
        let _ = next_event(&events);
        let response = api_dispatch(
            &v1_request("GET", "/api/v1/memory/entries", &access),
            &state,
        );
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_slice(&response.body).expect("entries body");
        assert_eq!(body["count"], json!(2), "{body}");
        assert_eq!(body["entries"][0]["id"], json!("m-new"), "{body}");
        assert_eq!(body["entries"][1]["id"], json!("m-old"), "{body}");

        let response = api_dispatch(
            &request_with_body("DELETE", "/api/v1/memory/entries/m-new", &access, json!({})),
            &state,
        );
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_slice(&response.body).expect("delete body");
        assert_eq!(body["deleted"], json!(true), "{body}");
        let frame = next_event(&events);
        assert_eq!(
            frame["event"]["type"],
            json!("memory-entry-deleted"),
            "{frame}"
        );
        assert_eq!(frame["event"]["entryId"], json!("m-new"), "{frame}");

        // Idempotent delete: no row, no event, still 200.
        let seq = state.events().current_seq();
        let response = api_dispatch(
            &request_with_body("DELETE", "/api/v1/memory/entries/m-new", &access, json!({})),
            &state,
        );
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_slice(&response.body).expect("delete body");
        assert_eq!(body["deleted"], json!(false), "{body}");
        assert_eq!(state.events().current_seq(), seq);

        let response = api_dispatch(
            &request_with_body(
                "POST",
                "/api/v1/usage/events",
                &access,
                json!({
                    "events": [
                        {"ts": 1_700_000_000_000i64, "kind": "turn", "provider": "claude", "value": 1},
                        {"ts": 1_700_000_100_000i64, "kind": "tokens_v2", "provider": "claude", "model": "m", "value": 120}
                    ]
                }),
            ),
            &state,
        );
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_slice(&response.body).expect("usage body");
        assert_eq!(body["count"], json!(2), "{body}");
        let frame = next_event(&events);
        assert_eq!(
            frame["event"]["type"],
            json!("usage-events-appended"),
            "{frame}"
        );
        assert_eq!(frame["event"]["count"], json!(2), "{frame}");

        let response = api_dispatch(
            &request_with_query(
                "GET",
                "/api/v1/usage/summary",
                &access,
                &[("offset", "0"), ("todayIndex", "20000")],
            ),
            &state,
        );
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_slice(&response.body).expect("summary body");
        assert_eq!(body["offset"], json!(0), "{body}");
        assert_eq!(body["todayIndex"], json!(20000), "{body}");
        assert_eq!(body["coreRollup"]["offset"], json!(0), "{body}");
        assert_eq!(body["coreRollup"]["lastRowId"], json!(2), "{body}");
        assert_eq!(
            body["tokenRollup"]["scanTodayIndex"],
            json!(20000),
            "{body}"
        );

        // Without query params the route derives the current local day.
        let response = api_dispatch(&v1_request("GET", "/api/v1/usage/summary", &access), &state);
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_slice(&response.body).expect("summary body");
        assert!(
            body["todayIndex"]
                .as_i64()
                .is_some_and(|index| index > 20_000),
            "{body}"
        );

        // Malformed write bodies are refused before the writer dispatch.
        let response = api_dispatch(
            &request_with_body(
                "POST",
                "/api/v1/memory/entries",
                &access,
                json!({"entry": {}}),
            ),
            &state,
        );
        assert_eq!(response.status, 400);
        let body: Value = serde_json::from_slice(&response.body).expect("error body");
        assert_eq!(
            body["error"]["code"],
            json!("invalid_memory_entry"),
            "{body}"
        );
        let response = api_dispatch(
            &request_with_body(
                "POST",
                "/api/v1/usage/events",
                &access,
                json!({"events": "nope"}),
            ),
            &state,
        );
        assert_eq!(response.status, 400);
        let body: Value = serde_json::from_slice(&response.body).expect("error body");
        assert_eq!(
            body["error"]["code"],
            json!("invalid_usage_events"),
            "{body}"
        );
    }

    #[test]
    fn agent_event_ingress_validates_auth_size_schema_and_protocol_then_publishes() {
        let state = ServerState::new("owner-gen".to_owned(), json!({}))
            .with_hook_secret("hook-secret".to_owned());
        let (_id, events) = state.events().subscribe();
        let peer = loopback_peer();
        let valid = json!({
            "protocolVersion": 1,
            "agentKind": "claude",
            "pluginVersion": "1.0.0",
            "threadId": "t1",
            "ts": 1_700_000_000_000u64,
            "intent": "session.turn_started"
        });

        // Disabled ingress answers like an unknown route.
        let disabled = ServerState::new("owner-gen".to_owned(), json!({}));
        let response = agent_event_ingress(
            &ingress_request(Some("hook-secret"), "POST", valid.to_string().into_bytes()),
            peer,
            &disabled,
        );
        assert_eq!(response.status, 404);

        // Loopback only, POST only, and a valid bearer secret.
        let remote_peer: SocketAddr = "192.0.2.10:50123".parse().expect("remote peer");
        let response = agent_event_ingress(
            &ingress_request(Some("hook-secret"), "POST", valid.to_string().into_bytes()),
            remote_peer,
            &state,
        );
        assert_eq!(response.status, 403);
        let response = agent_event_ingress(
            &ingress_request(Some("hook-secret"), "GET", Vec::new()),
            peer,
            &state,
        );
        assert_eq!(response.status, 405);
        for secret in [None, Some("wrong-secret")] {
            let response = agent_event_ingress(
                &ingress_request(secret, "POST", valid.to_string().into_bytes()),
                peer,
                &state,
            );
            assert_eq!(response.status, 401, "secret {secret:?}");
            let body: Value = serde_json::from_slice(&response.body).expect("auth body");
            assert_eq!(body["error"], json!("unauthorized"));
        }

        // Malformed JSON, schema failures, an older protocol, and oversized
        // bodies never reach the bus.
        let response = agent_event_ingress(
            &ingress_request(Some("hook-secret"), "POST", b"{oops".to_vec()),
            peer,
            &state,
        );
        assert_eq!(response.status, 400);
        let body: Value = serde_json::from_slice(&response.body).expect("json body");
        assert_eq!(body["error"], json!("invalid_json"));

        let unroutable = json!({
            "protocolVersion": 1,
            "agentKind": "claude",
            "pluginVersion": "1.0.0",
            "ts": 1,
            "intent": "session.turn_started"
        });
        let response = agent_event_ingress(
            &ingress_request(
                Some("hook-secret"),
                "POST",
                unroutable.to_string().into_bytes(),
            ),
            peer,
            &state,
        );
        assert_eq!(response.status, 400);
        let body: Value = serde_json::from_slice(&response.body).expect("schema body");
        assert_eq!(body["error"], json!("invalid_envelope"));
        assert!(
            body["issues"]
                .as_array()
                .expect("issues")
                .iter()
                .any(|issue| issue
                    .as_str()
                    .is_some_and(|text| text.contains("threadId or sessionId"))),
            "{body}"
        );

        let mut legacy = valid.clone();
        legacy["protocolVersion"] = json!(0);
        let response = agent_event_ingress(
            &ingress_request(Some("hook-secret"), "POST", legacy.to_string().into_bytes()),
            peer,
            &state,
        );
        assert_eq!(response.status, 426);
        let body: Value = serde_json::from_slice(&response.body).expect("protocol body");
        assert_eq!(body["error"], json!("upgrade_required"));
        assert_eq!(body["supportedProtocol"], json!(1));
        assert_eq!(body["minProtocol"], json!(1));

        let oversized = vec![b'x'; poracode_supervisor::hook_coordinator::MAX_BODY_BYTES + 1];
        let response = agent_event_ingress(
            &ingress_request(Some("hook-secret"), "POST", oversized),
            peer,
            &state,
        );
        assert_eq!(response.status, 413);
        let body: Value = serde_json::from_slice(&response.body).expect("size body");
        assert_eq!(body["error"], json!("payload_too_large"));
        assert_eq!(state.events().current_seq(), 0);

        // A valid in-window envelope is accepted and published exactly once,
        // carrying the coordinator's normalized transition.
        let response = agent_event_ingress(
            &ingress_request(Some("hook-secret"), "POST", valid.to_string().into_bytes()),
            peer,
            &state,
        );
        assert_eq!(response.status, 202);
        let body: Value = serde_json::from_slice(&response.body).expect("accept body");
        assert_eq!(body["ok"], json!(true));
        assert_eq!(state.events().current_seq(), 1);
        let frame = next_event(&events);
        assert_eq!(frame["event"]["type"], json!("agent-event"), "{frame}");
        assert_eq!(frame["event"]["event"]["threadId"], json!("t1"), "{frame}");
        assert_eq!(
            frame["event"]["event"]["intent"],
            json!("session.turn_started"),
            "{frame}"
        );
        assert_eq!(frame["event"]["status"], json!("working"), "{frame}");
        assert_eq!(frame["event"]["attention"], json!("working"), "{frame}");

        // `sessionId` alone satisfies routing, and the normalized transition
        // follows the intent table (`turn_finished` -> idle/none).
        let session_only = json!({
            "protocolVersion": 1,
            "agentKind": "codex",
            "pluginVersion": "1.0.0",
            "sessionId": "s1",
            "ts": 2,
            "intent": "session.turn_finished"
        });
        let response = agent_event_ingress(
            &ingress_request(
                Some("hook-secret"),
                "POST",
                session_only.to_string().into_bytes(),
            ),
            peer,
            &state,
        );
        assert_eq!(response.status, 202);
        assert_eq!(state.events().current_seq(), 2);
        let frame = next_event(&events);
        assert_eq!(frame["event"]["status"], json!("idle"), "{frame}");
        assert_eq!(frame["event"]["attention"], json!("none"), "{frame}");

        // A newer protocol is accepted with a downgraded 200 acknowledgement
        // and still applies its transition.
        let mut future = session_only.clone();
        future["protocolVersion"] = json!(2);
        future["intent"] = json!("session.needs_approval");
        let response = agent_event_ingress(
            &ingress_request(Some("hook-secret"), "POST", future.to_string().into_bytes()),
            peer,
            &state,
        );
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_slice(&response.body).expect("downgraded body");
        assert_eq!(body["ok"], json!(true));
        assert_eq!(body["downgraded"], json!(true));
        assert_eq!(body["supportedProtocol"], json!(1));
        assert_eq!(state.events().current_seq(), 3);
        let frame = next_event(&events);
        assert_eq!(frame["event"]["status"], json!("needs_approval"), "{frame}");
        assert_eq!(
            frame["event"]["attention"],
            json!("needs_approval"),
            "{frame}"
        );

        // `session.started` is bookkeeping: it is acknowledged and published
        // without a status/attention transition.
        let mut started = valid.clone();
        started["intent"] = json!("session.started");
        let response = agent_event_ingress(
            &ingress_request(
                Some("hook-secret"),
                "POST",
                started.to_string().into_bytes(),
            ),
            peer,
            &state,
        );
        assert_eq!(response.status, 202);
        assert_eq!(state.events().current_seq(), 4);
        let frame = next_event(&events);
        assert_eq!(
            frame["event"]["event"]["intent"],
            json!("session.started"),
            "{frame}"
        );
        assert!(frame["event"].get("status").is_none(), "{frame}");
        assert!(frame["event"].get("attention").is_none(), "{frame}");
    }

    fn ws_request(ticket: &str, omit: &[&str]) -> Request {
        let headers = [
            ("upgrade", "websocket"),
            ("connection", "Upgrade"),
            ("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ=="),
            ("sec-websocket-version", "13"),
        ];
        let head_lines: Vec<String> = headers
            .iter()
            .filter(|(name, _)| !omit.contains(name))
            .map(|(name, value)| format!("{}: {value}", name.to_ascii_lowercase()))
            .collect::<Vec<_>>()
            .into_iter()
            .map(|line| {
                // Canonical capitalization for the handshake headers.
                line.replace("upgrade:", "Upgrade:")
                    .replace("connection:", "Connection:")
                    .replace("sec-websocket-key:", "Sec-WebSocket-Key:")
                    .replace("sec-websocket-version:", "Sec-WebSocket-Version:")
            })
            .collect();
        let head = format!(
            "GET /ws?ticket={ticket} HTTP/1.1\r\nHost: localhost\r\n{}\r\n\r\n",
            head_lines.join("\r\n")
        );
        parse_request(head.as_bytes(), Vec::new())
    }

    fn dispatch_ws(state: &ServerState, request: &Request) -> Dispatch {
        ws_dispatch(request, loopback_peer(), state)
    }

    fn dispatch_line(line: &str, peer: SocketAddr) -> Response {
        let head = format!("{line}\r\nHost: localhost\r\n\r\n");
        let request = parse_request(head.as_bytes(), Vec::new());
        match dispatch(&request, peer, &state()) {
            Dispatch::Respond(response) => response,
            _ => Response::error(500, "unexpected_upgrade"),
        }
    }

    fn body_text(response: &Response) -> String {
        String::from_utf8_lossy(&response.body).into_owned()
    }

    fn error_code(response: &Response) -> String {
        let body: Value = serde_json::from_slice(&response.body).expect("error JSON");
        assert!(body["error"].is_object(), "{body}");
        body["error"]["code"]
            .as_str()
            .expect("error code")
            .to_owned()
    }

    #[test]
    fn metrics_is_loopback_only() {
        let remote = SocketAddr::from(([192, 0, 2, 1], 4242));
        let response = dispatch_line("GET /metrics HTTP/1.1", remote);
        assert_eq!(response.status, 403);
        assert_eq!(error_code(&response), "metrics_loopback_only");
        let body: Value = serde_json::from_slice(&response.body).expect("error JSON");
        assert!(
            body["error"]["message"]
                .as_str()
                .is_some_and(|message| !message.is_empty()),
            "{body}"
        );
    }

    #[test]
    fn metrics_serves_loopback_peers() {
        let loopback = SocketAddr::from(([127, 0, 0, 1], 4242));
        let response = dispatch_line("GET /metrics HTTP/1.1", loopback);
        assert_eq!(response.status, 200);
        let body = body_text(&response);
        assert!(body.contains("\"ok\":true"), "{body}");
        assert!(body.contains("\"ownerGeneration\":\"owner-gen\""), "{body}");
        assert!(body.contains("\"uptimeMs\":"), "{body}");
        assert!(body.contains("\"requestsTotal\":"), "{body}");
        assert!(body.contains("\"schemaVersion\":"), "{body}");
        assert!(body.contains("\"websocketConnections\":"), "{body}");
    }

    #[test]
    fn healthz_is_public_and_unknown_routes_are_404() {
        let remote = SocketAddr::from(([192, 0, 2, 1], 4242));
        let response = dispatch_line("GET /healthz HTTP/1.1", remote);
        assert_eq!(response.status, 200);
        assert_eq!(body_text(&response), json!({ "ok": true }).to_string());

        let response = dispatch_line("GET /nope HTTP/1.1", remote);
        assert_eq!(response.status, 404);
        assert_eq!(error_code(&response), "not_found");
        assert_eq!(
            body_text(&response),
            json!({ "error": { "code": "not_found", "message": "Not found." } }).to_string()
        );
    }

    #[test]
    fn unauthenticated_api_is_401() {
        // No auth store attached: the API surface refuses closed.
        let loopback = SocketAddr::from(([127, 0, 0, 1], 4242));
        let response = dispatch_line("GET /api/projects HTTP/1.1", loopback);
        assert_eq!(response.status, 503);
    }

    #[test]
    fn supervisor_rpc_requires_operate_auth_and_a_configured_bridge() {
        let (state, _auth, access) = state_with_auth();
        let authorized = |body: &str| {
            let head = format!(
                "POST /api/v1/supervisor/rpc HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {access}\r\nContent-Length: {}\r\n\r\n",
                body.len()
            );
            parse_request(head.as_bytes(), body.as_bytes().to_vec())
        };

        // Without a configured bridge the authenticated route is 503.
        let request = authorized(r#"{"method":"getResourceAdmissionStatus"}"#);
        let response = api_dispatch(&request, &state);
        assert_eq!(response.status, 503);
        assert_eq!(error_code(&response), "supervisor_bridge_not_configured");

        // A malformed method is refused before the bridge lookup.
        let request = authorized(r#"{"method":""}"#);
        let response = api_dispatch(&request, &state);
        assert_eq!(response.status, 400);
        assert_eq!(error_code(&response), "invalid_request");

        // No bearer: the same 401 as every other /api/* route.
        let request = parse_request(
            b"POST /api/v1/supervisor/rpc HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2\r\n\r\n{}",
            b"{}".to_vec(),
        );
        let response = api_dispatch(&request, &state);
        assert_eq!(response.status, 401);
        assert_eq!(error_code(&response), "invalid_access_token");
    }

    #[test]
    fn percent_decoding_handles_traversal_segments() {
        assert_eq!(
            percent_decode("/%2e%2e/secret", false),
            Some("/../secret".to_owned())
        );
        assert_eq!(percent_decode("/a+b", true), Some("/a b".to_owned()));
        assert_eq!(percent_decode("/a+b", false), Some("/a+b".to_owned()));
        assert_eq!(percent_decode("/%zz", false), None);
    }

    #[test]
    fn ws_validation_precedes_ticket_consumption() {
        let (state, auth, access) = state_with_auth();
        let (ticket, _) = auth.issue_ws_ticket(&access).expect("ticket");

        // Missing Sec-WebSocket-Key: 400, and the ticket must survive.
        let malformed = ws_request(&ticket, &["sec-websocket-key"]);
        match dispatch_ws(&state, &malformed) {
            Dispatch::Respond(response) => {
                assert_eq!(response.status, 400);
                assert_eq!(error_code(&response), "missing_websocket_key");
            }
            _ => panic!("malformed upgrade must not upgrade"),
        }
        // The same ticket still works with a well-formed request.
        let well_formed = ws_request(&ticket, &[]);
        match dispatch_ws(&state, &well_formed) {
            Dispatch::Upgrade { key, .. } => assert_eq!(key, "dGhlIHNhbXBsZSBub25jZQ=="),
            Dispatch::Respond(response) => {
                panic!(
                    "expected upgrade, got {} {}",
                    response.status,
                    body_text(&response)
                );
            }
            _ => panic!("expected /ws upgrade variant"),
        }
        // And it is now consumed (single-use).
        let replay = ws_request(&ticket, &[]);
        match dispatch_ws(&state, &replay) {
            Dispatch::Respond(response) => assert_eq!(response.status, 401),
            _ => panic!("replayed ticket must not upgrade"),
        }
    }

    #[test]
    fn ws_missing_upgrade_headers_are_400() {
        let (state, _, access) = state_with_auth();
        let ticket = {
            let auth = state.auth.clone().expect("auth attached");
            auth.issue_ws_ticket(&access).expect("ticket").0
        };
        for omit in [
            &["upgrade"][..],
            &["connection"][..],
            &["sec-websocket-version"][..],
        ] {
            let request = ws_request(&ticket, omit);
            match dispatch_ws(&state, &request) {
                Dispatch::Respond(response) => assert_eq!(response.status, 400, "{omit:?}"),
                _ => panic!("missing {omit:?} header must not upgrade"),
            }
        }
    }

    #[test]
    fn ws_at_capacity_refuses_503_without_consuming_ticket() {
        let (state, auth, access) = state_with_auth();
        let (ticket, _) = auth.issue_ws_ticket(&access).expect("ticket");
        state.ws_active.store(MAX_WS_HANDLERS, Ordering::SeqCst);
        let full = ws_request(&ticket, &[]);
        match dispatch_ws(&state, &full) {
            Dispatch::Respond(response) => {
                assert_eq!(response.status, 503);
                assert_eq!(error_code(&response), "ws_capacity");
            }
            _ => panic!("at-capacity upgrade must be refused"),
        }
        // Ticket survived: dropping back under the cap lets it upgrade.
        state.ws_active.store(0, Ordering::SeqCst);
        match dispatch_ws(&state, &full) {
            Dispatch::Upgrade { .. } => {}
            Dispatch::Respond(response) => {
                panic!(
                    "expected upgrade under cap, got {} {}",
                    response.status,
                    body_text(&response)
                );
            }
            _ => panic!("expected /ws upgrade variant"),
        }
    }

    #[test]
    fn ws_capacity_is_reserved_atomically_and_released_on_drop() {
        let (state, auth, access) = state_with_auth();
        let mut upgrades = Vec::new();
        for _ in 0..MAX_WS_HANDLERS {
            let (ticket, _) = auth.issue_ws_ticket(&access).expect("ticket");
            let request = ws_request(&ticket, &[]);
            match dispatch_ws(&state, &request) {
                Dispatch::Upgrade { reservation, .. } => upgrades.push(reservation),
                Dispatch::Respond(response) => {
                    panic!(
                        "expected upgrade, got {} {}",
                        response.status,
                        body_text(&response)
                    );
                }
                _ => panic!("expected /ws upgrade variant"),
            }
        }
        assert_eq!(state.ws_active(), MAX_WS_HANDLERS);
        let (ticket, _) = auth.issue_ws_ticket(&access).expect("ticket");
        let extra = ws_request(&ticket, &[]);
        match dispatch_ws(&state, &extra) {
            Dispatch::Respond(response) => {
                assert_eq!(response.status, 503);
                assert_eq!(error_code(&response), "ws_capacity");
            }
            _ => panic!("over-cap upgrade must be refused"),
        }
        // The refused attempt did not consume its ticket: releasing one slot
        // lets the same request upgrade.
        drop(upgrades.pop());
        assert_eq!(state.ws_active(), MAX_WS_HANDLERS - 1);
        match dispatch_ws(&state, &extra) {
            Dispatch::Upgrade { .. } => {}
            Dispatch::Respond(response) => {
                panic!(
                    "expected upgrade after release, got {} {}",
                    response.status,
                    body_text(&response)
                );
            }
            _ => panic!("expected /ws upgrade variant"),
        }
    }

    #[test]
    fn ws_bearer_without_ticket_is_rejected() {
        let (state, _, access) = state_with_auth();
        let head = format!(
            "GET /ws HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {access}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
        );
        let request = parse_request(head.as_bytes(), Vec::new());
        match dispatch_ws(&state, &request) {
            Dispatch::Respond(response) => {
                assert_eq!(response.status, 401);
                assert_eq!(error_code(&response), "invalid_websocket_ticket");
            }
            _ => panic!("bearer token alone must not authorize /ws upgrade"),
        }
    }

    #[test]
    fn ws_revoked_session_invalidates_ticket_and_sets_ws_revocation_latch() {
        let (state, auth, access) = state_with_auth();
        let session_id = auth
            .authenticate(&access, &["session:read"])
            .expect("session")
            .session_id;
        let (live_ticket, _) = auth.issue_ws_ticket(&access).expect("live ticket");
        let (pending_ticket, _) = auth.issue_ws_ticket(&access).expect("pending ticket");

        let revocation = match dispatch_ws(&state, &ws_request(&live_ticket, &[])) {
            Dispatch::Upgrade { revocation, .. } => revocation,
            Dispatch::Respond(response) => {
                panic!(
                    "expected upgrade, got {} {}",
                    response.status,
                    body_text(&response)
                );
            }
            _ => panic!("expected /ws upgrade variant"),
        };
        assert!(!revocation.is_revoked());

        let revoke_req = v1_request(
            "DELETE",
            &format!("/api/v1/auth/sessions/{session_id}"),
            &access,
        );
        let revoke_res = api_dispatch(&revoke_req, &state);
        assert_eq!(revoke_res.status, 200);
        assert!(revocation.is_revoked());

        match dispatch_ws(&state, &ws_request(&pending_ticket, &[])) {
            Dispatch::Respond(response) => {
                assert_eq!(response.status, 401);
                assert_eq!(error_code(&response), "invalid_websocket_ticket");
            }
            _ => panic!("revoked session ticket must not upgrade"),
        }
    }

    /// Read one request from a loopback peer that writes `data` and (optionally)
    /// half-closes so EOF is observable.
    fn read_from_peer(data: &[u8], deadline: Duration, shutdown_write: bool) -> HeadRead {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let mut client = std::net::TcpStream::connect(addr).expect("connect");
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().expect("accept");
            let mut http_stream = HttpStream::from(stream);
            read_request_head(&mut http_stream, deadline)
        });
        client.write_all(data).expect("write request");
        if shutdown_write {
            client
                .shutdown(std::net::Shutdown::Write)
                .expect("shutdown write");
        }
        let result = server.join().expect("reader thread");
        drop(client);
        result
    }

    #[test]
    fn oversized_head_is_oversized_not_dispatched() {
        let oversized = "x".repeat(MAX_HEAD_BYTES + 16);
        match read_from_peer(oversized.as_bytes(), Duration::from_secs(5), false) {
            HeadRead::Oversized => {}
            _ => assert!(false, "oversized head must not be dispatched"),
        }
    }

    #[test]
    fn truncated_head_or_body_is_incomplete() {
        let partial_head = b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n";
        assert!(
            matches!(
                read_from_peer(partial_head, Duration::from_secs(2), true),
                HeadRead::Incomplete
            ),
            "partial head must not dispatch"
        );
        let truncated_body = b"POST /oauth/token HTTP/1.1\r\nContent-Length: 32\r\n\r\nshort";
        assert!(
            matches!(
                read_from_peer(truncated_body, Duration::from_secs(2), true),
                HeadRead::Incomplete
            ),
            "truncated body must not dispatch"
        );
    }

    #[test]
    fn malformed_head_is_rejected() {
        assert!(matches!(
            read_from_peer(b"garbage\r\n\r\n", Duration::from_secs(2), true),
            HeadRead::Malformed
        ));
        let bad_length = b"POST /oauth/token HTTP/1.1\r\nContent-Length: nope\r\n\r\n";
        assert!(matches!(
            read_from_peer(bad_length, Duration::from_secs(2), true),
            HeadRead::Malformed
        ));
    }

    #[test]
    fn oversized_body_is_rejected_before_reading_it() {
        let head = format!(
            "POST /oauth/token HTTP/1.1\r\nContent-Length: {}\r\n\r\n",
            MAX_BODY_BYTES + 1
        );
        assert!(matches!(
            read_from_peer(head.as_bytes(), Duration::from_secs(2), false),
            HeadRead::BodyTooLarge
        ));
    }

    #[test]
    fn slow_drip_head_hits_the_total_deadline() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let mut client = std::net::TcpStream::connect(addr).expect("connect");
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().expect("accept");
            let mut http_stream = HttpStream::from(stream);
            read_request_head(&mut http_stream, Duration::from_millis(150))
        });
        let request = b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n";
        let writer = std::thread::spawn(move || {
            for byte in request {
                if client.write_all(&[*byte]).is_err() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        });
        match server.join().expect("reader thread") {
            HeadRead::TimedOut => {}
            _ => assert!(false, "slow-drip head must time out"),
        }
        let _ = writer.join();
    }

    #[test]
    fn desktop_id_identity_file_is_created_reused_and_repaired() {
        let dir = tempfile::tempdir().expect("tempdir");
        let base = dir.path().join("host-root");
        let first = read_or_create_desktop_id(&base);
        assert!(!first.is_empty());
        let path = base.join("remote-access-identity.json");
        let persisted: Value =
            serde_json::from_str(&std::fs::read_to_string(&path).expect("identity file"))
                .expect("identity JSON");
        assert_eq!(persisted["desktopId"], json!(first));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path)
                .expect("identity metadata")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        // Reuse: a second read returns the same id untouched.
        assert_eq!(read_or_create_desktop_id(&base), first);
        // Corrupt content is replaced with a fresh identity.
        std::fs::write(&path, "not json").expect("corrupt identity");
        let repaired = read_or_create_desktop_id(&base);
        assert_ne!(repaired, first);
        assert_eq!(read_or_create_desktop_id(&base), repaired);
    }

    #[test]
    fn malformed_expected_version_is_rejected_not_ignored() {
        let wrap = |value: Value| {
            let mut map = serde_json::Map::new();
            map.insert("expectedVersion".to_owned(), value);
            expected_version(&map)
        };
        assert_eq!(wrap(json!(2)), Ok(Some(2)));
        assert_eq!(wrap(json!("3")), Ok(Some(3)));
        assert_eq!(wrap(Value::Null), Ok(None));
        assert_eq!(expected_version(&serde_json::Map::new()), Ok(None));
        for malformed in [
            json!(true),
            json!(1.5),
            json!(-1),
            json!([1]),
            json!({"v": 1}),
            json!("soon"),
            json!("-2"),
        ] {
            assert_eq!(wrap(malformed), Err(()));
        }
    }

    #[test]
    fn oauth_token_validates_pairing_client_metadata_before_burning_the_credential() {
        let dir = tempfile::tempdir().expect("tempdir");
        let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
        let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
        let state = ServerState::new("owner-gen".to_owned(), json!({})).with_auth(auth);
        let exchange = |client: Value| {
            let request = request_with_body(
                "POST",
                "/oauth/token",
                "",
                json!({
                    "grantType": "pairing-token",
                    "credential": pairing,
                    "client": client,
                }),
            );
            match dispatch(&request, loopback_peer(), &state) {
                Dispatch::Respond(response) => response,
                _ => Response::error(500, "unexpected_upgrade"),
            }
        };

        // Every non-conforming shape is refused before the single-use
        // credential is consumed.
        for client in [
            json!("Mac"),
            Value::Null,
            json!([1]),
            json!({"label": ""}),
            json!({"label": 7}),
            json!({"deviceType": "toaster"}),
            json!({"deviceType": null}),
            json!({"os": ""}),
            json!({"os": true}),
        ] {
            let response = exchange(client.clone());
            assert_eq!(response.status, 400, "{client}");
            assert_eq!(error_code(&response), "invalid_request", "{client}");
        }

        // The credential survived those refusals; a conforming value is
        // accepted and unknown keys are stripped like the schema's parse.
        let response = exchange(json!({
            "label": "Studio Mac",
            "deviceType": "desktop",
            "os": "macOS",
            "trackpad": true,
        }));
        assert_eq!(response.status, 200, "{}", body_text(&response));
        let grant: Value = serde_json::from_slice(&response.body).expect("grant JSON");
        assert!(grant["sessionId"].is_string(), "{grant}");

        let response = list_v1_auth_sessions(&state);
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_slice(&response.body).expect("sessions JSON");
        assert_eq!(
            body["sessions"][0]["client"],
            json!({"label": "Studio Mac", "deviceType": "desktop", "os": "macOS"}),
            "{body}"
        );
        // An absent `client` stays optional.
        let (second_pairing, _, _) = {
            let auth = state.auth.clone().expect("auth attached");
            auth.mint_pairing().expect("mint second pairing")
        };
        let request = request_with_body(
            "POST",
            "/oauth/token",
            "",
            json!({ "grantType": "pairing-token", "credential": second_pairing }),
        );
        let response = match dispatch(&request, loopback_peer(), &state) {
            Dispatch::Respond(response) => response,
            _ => Response::error(500, "unexpected_upgrade"),
        };
        assert_eq!(response.status, 200, "{}", body_text(&response));
    }

    #[test]
    fn supervisor_sessions_route_lists_live_sessions_and_requires_auth() {
        let (state, _auth, access) = state_with_auth();
        let sessions = Arc::new(SupervisorSessionRegistry::new());
        sessions
            .register(poracode_supervisor::SupervisorSessionRegistration {
                thread_id: "thread-1".to_owned(),
                provider_id: "claude".to_owned(),
                instance_id: Some("work".to_owned()),
                runtime_lane: RuntimeLane::NodeSidecar,
                generation: poracode_custody::ExecutionGeneration([7; 16]),
                started_at_ms: 1_000,
            })
            .expect("register session");
        let state = state.with_supervisor_sessions(sessions);

        let unauthenticated = Request {
            method: "GET".to_owned(),
            raw_target: "/api/v1/supervisor/sessions".to_owned(),
            path: "/api/v1/supervisor/sessions".to_owned(),
            query: Vec::new(),
            headers: Vec::new(),
            body: Vec::new(),
        };
        assert_eq!(api_dispatch(&unauthenticated, &state).status, 401);

        let response = api_dispatch(
            &v1_request("GET", "/api/v1/supervisor/sessions", &access),
            &state,
        );
        assert_eq!(response.status, 200, "{}", body_text(&response));
        let body: Value = serde_json::from_slice(&response.body).expect("sessions JSON");
        assert_eq!(body["sessions"].as_array().map(Vec::len), Some(1), "{body}");
        assert_eq!(body["sessions"][0]["threadId"], json!("thread-1"), "{body}");
        assert_eq!(body["sessions"][0]["providerId"], json!("claude"), "{body}");
        assert_eq!(body["sessions"][0]["instanceId"], json!("work"), "{body}");
        assert_eq!(
            body["sessions"][0]["runtimeLane"],
            json!("node_sidecar"),
            "{body}"
        );
        assert_eq!(
            body["sessions"][0]["generation"],
            json!("07070707070707070707070707070707"),
            "{body}"
        );
        assert_eq!(body["sessions"][0]["status"], json!("launching"), "{body}");
        assert_eq!(body["sessions"][0]["attention"], json!("none"), "{body}");
        assert_eq!(body["sessions"][0]["startedAtMs"], json!(1_000), "{body}");

        // Without an attached registry the route is unavailable, not empty.
        let (bare, _bare_auth, bare_access) = state_with_auth();
        let response = api_dispatch(
            &v1_request("GET", "/api/v1/supervisor/sessions", &bare_access),
            &bare,
        );
        assert_eq!(response.status, 503);
        assert_eq!(error_code(&response), "supervisor_sessions_not_configured");
    }

    #[test]
    fn supervisor_plan_route_resolves_class1_class2_and_class3_providers() {
        let manifests = json!([{
            "id": "qwen",
            "displayName": "Qwen Code",
            "binary": "qwen",
            "acpArgs": ["--acp"],
            "supportsMcp": true,
            "supportsSteering": false,
            "supportsSessionResume": true,
            "hookSupported": false
        }]);
        let dispatcher = ProviderRuntimeDispatcher::from_manifests_json(&manifests.to_string())
            .expect("dispatch");
        let (state, _auth, access) = state_with_auth();
        let state = state.with_provider_dispatcher(Arc::new(dispatcher));
        let plan_for = |provider_id: &str| {
            api_dispatch(
                &v1_request(
                    "GET",
                    &format!("/api/v1/supervisor/providers/{provider_id}/plan"),
                    &access,
                ),
                &state,
            )
        };

        let response = plan_for("codex");
        assert_eq!(response.status, 200, "{}", body_text(&response));
        let body: Value = serde_json::from_slice(&response.body).expect("plan JSON");
        assert_eq!(body["plan"]["providerId"], json!("codex"), "{body}");
        assert_eq!(body["plan"]["class"], json!("class2_native"), "{body}");
        assert_eq!(body["plan"]["lane"], json!("codex_json_rpc"), "{body}");
        assert_eq!(body["plan"]["manifest"], Value::Null, "{body}");

        let response = plan_for("claude:work");
        assert_eq!(response.status, 200, "{}", body_text(&response));
        let body: Value = serde_json::from_slice(&response.body).expect("plan JSON");
        assert_eq!(
            body["plan"]["class"],
            json!("class3_node_sidecar"),
            "{body}"
        );
        assert_eq!(body["plan"]["lane"], json!("node_sidecar"), "{body}");
        assert_eq!(body["plan"]["instanceId"], json!("work"), "{body}");

        let response = plan_for("qwen");
        assert_eq!(response.status, 200, "{}", body_text(&response));
        let body: Value = serde_json::from_slice(&response.body).expect("plan JSON");
        assert_eq!(body["plan"]["class"], json!("class1_acp"), "{body}");
        assert_eq!(body["plan"]["lane"], json!("acp"), "{body}");
        assert_eq!(body["plan"]["manifest"]["id"], json!("qwen"), "{body}");
        assert_eq!(
            body["plan"]["manifest"]["supportsSteering"],
            json!(false),
            "{body}"
        );

        let response = plan_for("not-a-provider");
        assert_eq!(response.status, 404);
        assert_eq!(error_code(&response), "provider_not_found");

        let response = plan_for(" ");
        assert_eq!(response.status, 400);
        assert_eq!(error_code(&response), "invalid_provider_id");
    }

    #[test]
    fn wake_addr_translates_unspecified_bind_addresses_to_loopback() {
        let v4_any: SocketAddr = "0.0.0.0:4321".parse().expect("v4 any");
        assert_eq!(
            crate::shutdown::wake_addr_for(v4_any),
            "127.0.0.1:4321".parse().expect("v4 loopback")
        );
        let v6_any: SocketAddr = "[::]:4321".parse().expect("v6 any");
        assert_eq!(
            crate::shutdown::wake_addr_for(v6_any),
            "[::1]:4321".parse().expect("v6 loopback")
        );
        let explicit: SocketAddr = "127.0.0.1:4321".parse().expect("v4 explicit");
        assert_eq!(crate::shutdown::wake_addr_for(explicit), explicit);
    }

    #[test]
    fn identity_label_missing_protocol_version_and_oauth_rate_limit_parity() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(
            dir.path().join("remote-access-identity.json"),
            r#"{"desktopId":"srv-custom","label":"Relay Test Server"}"#,
        )
        .expect("write identity");
        let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
        let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
        let exchanged = auth
            .exchange_pairing(&pairing, Some(&["projects:manage".to_owned()]), None)
            .expect("exchange");
        let access_token = exchanged["accessToken"]
            .as_str()
            .expect("access token")
            .to_owned();
        let state = ServerState::new("owner-gen".to_owned(), json!({}))
            .with_base_dir(dir.path().to_path_buf())
            .with_auth(auth);

        let desc = state.environment_descriptor();
        assert_eq!(desc["desktopId"], json!("srv-custom"));
        assert_eq!(desc["label"], json!("Relay Test Server"));

        let missing_header_req = Request {
            method: "POST".to_owned(),
            raw_target: "/api/projects/command".to_owned(),
            path: "/api/projects/command".to_owned(),
            query: Vec::new(),
            headers: vec![
                ("authorization".to_owned(), format!("Bearer {access_token}")),
                ("content-type".to_owned(), "application/json".to_owned()),
            ],
            body: br#"{"command":{"action":"upsert","project":{"id":"p1","name":"P1","location":{"kind":"posix","path":"/tmp/p1"}}}}"#.to_vec(),
        };
        let missing_resp = match dispatch(&missing_header_req, loopback_peer(), &state) {
            Dispatch::Respond(r) => r,
            _ => Response::error(500, "unexpected_upgrade"),
        };
        assert_eq!(missing_resp.status, 409, "{}", body_text(&missing_resp));
        assert_eq!(error_code(&missing_resp), "protocol_version_mismatch");

        for attempt in 0..20 {
            let mut req = request_with_body(
                "POST",
                "/oauth/token",
                "",
                json!({ "grantType": "pairing-token", "credential": format!("bad-{attempt}") }),
            );
            req.headers
                .push(("x-forwarded-for".to_owned(), "relay:visitor-1".to_owned()));
            let resp = match dispatch(&req, loopback_peer(), &state) {
                Dispatch::Respond(r) => r,
                _ => Response::error(500, "unexpected_upgrade"),
            };
            assert_eq!(resp.status, 401, "attempt {attempt}: {}", body_text(&resp));
        }
        let mut blocked_req = request_with_body(
            "POST",
            "/oauth/token",
            "",
            json!({ "grantType": "pairing-token", "credential": "bad-20" }),
        );
        blocked_req
            .headers
            .push(("x-forwarded-for".to_owned(), "relay:visitor-1".to_owned()));
        let blocked_resp = match dispatch(&blocked_req, loopback_peer(), &state) {
            Dispatch::Respond(r) => r,
            _ => Response::error(500, "unexpected_upgrade"),
        };
        assert_eq!(blocked_resp.status, 429, "{}", body_text(&blocked_resp));
        assert_eq!(error_code(&blocked_resp), "rate_limited");
    }

    #[test]
    fn cors_preflight_and_origin_policy() {
        let state = ServerState::new("owner-gen".to_owned(), json!({}));
        let header_value = |resp: &Response, name: &str| -> Option<String> {
            resp.headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v.clone())
        };

        let preflight = Request {
            method: "OPTIONS".to_owned(),
            raw_target: "/oauth/token".to_owned(),
            path: "/oauth/token".to_owned(),
            query: Vec::new(),
            headers: vec![
                ("origin".to_owned(), "http://127.0.0.1:64145".to_owned()),
                ("host".to_owned(), "127.0.0.1:49200".to_owned()),
            ],
            body: Vec::new(),
        };
        let Dispatch::Respond(preflight_resp) = dispatch(&preflight, loopback_peer(), &state)
        else {
            panic!("unexpected upgrade");
        };
        assert_eq!(preflight_resp.status, 204);
        assert_eq!(
            header_value(&preflight_resp, "access-control-allow-origin").as_deref(),
            Some("http://127.0.0.1:64145")
        );
        assert_eq!(
            header_value(&preflight_resp, "access-control-max-age").as_deref(),
            Some("600")
        );
        let allow_headers =
            header_value(&preflight_resp, "access-control-allow-headers").expect("allow-headers");
        assert!(allow_headers.contains("authorization"));
        assert!(allow_headers.contains("x-poracode-protocol-version"));
        assert!(allow_headers.contains("x-poracode-command-id"));

        let get_req = Request {
            method: "GET".to_owned(),
            raw_target: "/healthz".to_owned(),
            path: "/healthz".to_owned(),
            query: Vec::new(),
            headers: vec![("origin".to_owned(), "http://127.0.0.1:64145".to_owned())],
            body: Vec::new(),
        };
        let Dispatch::Respond(get_resp) = dispatch(&get_req, loopback_peer(), &state) else {
            panic!("unexpected upgrade");
        };
        assert_eq!(get_resp.status, 200);
        assert_eq!(
            header_value(&get_resp, "access-control-allow-origin").as_deref(),
            Some("http://127.0.0.1:64145")
        );
        assert_eq!(header_value(&get_resp, "vary").as_deref(), Some("Origin"));

        let evil_req = Request {
            method: "GET".to_owned(),
            raw_target: "/healthz".to_owned(),
            path: "/healthz".to_owned(),
            query: Vec::new(),
            headers: vec![("origin".to_owned(), "https://evil.example".to_owned())],
            body: Vec::new(),
        };
        let Dispatch::Respond(evil_resp) = dispatch(&evil_req, loopback_peer(), &state) else {
            panic!("unexpected upgrade");
        };
        assert_eq!(evil_resp.status, 403);
        assert_eq!(error_code(&evil_resp), "origin_not_allowed");
        assert_eq!(
            header_value(&evil_resp, "access-control-allow-origin"),
            None
        );

        let packaged_req = Request {
            method: "GET".to_owned(),
            raw_target: "/healthz".to_owned(),
            path: "/healthz".to_owned(),
            query: Vec::new(),
            headers: vec![("origin".to_owned(), "file://".to_owned())],
            body: Vec::new(),
        };
        let Dispatch::Respond(packaged_loopback) = dispatch(&packaged_req, loopback_peer(), &state)
        else {
            panic!("unexpected upgrade");
        };
        assert_eq!(packaged_loopback.status, 200);
        assert_eq!(
            header_value(&packaged_loopback, "access-control-allow-origin").as_deref(),
            Some("file://")
        );

        let remote_peer: SocketAddr = "198.51.100.12:44321".parse().expect("remote peer");
        let Dispatch::Respond(packaged_remote) = dispatch(&packaged_req, remote_peer, &state)
        else {
            panic!("unexpected upgrade");
        };
        assert_eq!(packaged_remote.status, 403);
        assert_eq!(error_code(&packaged_remote), "origin_not_allowed");
        assert_eq!(
            header_value(&packaged_remote, "access-control-allow-origin"),
            None
        );

        let null_req = Request {
            method: "GET".to_owned(),
            raw_target: "/healthz".to_owned(),
            path: "/healthz".to_owned(),
            query: Vec::new(),
            headers: vec![("origin".to_owned(), "null".to_owned())],
            body: Vec::new(),
        };
        let Dispatch::Respond(null_resp) = dispatch(&null_req, loopback_peer(), &state) else {
            panic!("unexpected upgrade");
        };
        assert_eq!(null_resp.status, 403);
        assert_eq!(error_code(&null_resp), "origin_not_allowed");
    }

    #[test]
    fn http_compression_and_etag_conditional_304() {
        let header_val = |resp: &Response, name: &str| -> Option<String> {
            resp.headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v.clone())
        };
        let payload = json!({ "items": vec!["hello world ".repeat(16); 32] });
        let body_bytes = serde_json::to_vec(&payload).expect("serialize payload");

        let plain_req = Request {
            method: "GET".to_owned(),
            raw_target: "/api/threads/t1/history/items".to_owned(),
            path: "/api/threads/t1/history/items".to_owned(),
            query: Vec::new(),
            headers: vec![("accept-encoding".to_owned(), "identity".to_owned())],
            body: Vec::new(),
        };
        let mut plain_resp = Response::json(200, payload.clone());
        finalize_http_response(&plain_req, &mut plain_resp);
        assert_eq!(plain_resp.status, 200);
        assert_eq!(header_val(&plain_resp, "content-encoding"), None);
        assert_eq!(plain_resp.body, body_bytes);
        let etag = header_val(&plain_resp, "etag").expect("etag header");

        let gzip_req = Request {
            method: "GET".to_owned(),
            raw_target: "/api/threads/t1/history/items".to_owned(),
            path: "/api/threads/t1/history/items".to_owned(),
            query: Vec::new(),
            headers: vec![("accept-encoding".to_owned(), "deflate, gzip".to_owned())],
            body: Vec::new(),
        };
        let mut gzip_resp = Response::json(200, payload.clone());
        finalize_http_response(&gzip_req, &mut gzip_resp);
        assert_eq!(gzip_resp.status, 200);
        assert_eq!(
            header_val(&gzip_resp, "content-encoding").as_deref(),
            Some("gzip")
        );
        assert_eq!(
            header_val(&gzip_resp, "etag").as_deref(),
            Some(etag.as_str())
        );
        assert!(gzip_resp.body.len() < body_bytes.len());
        let mut decoder = flate2::read::GzDecoder::new(&gzip_resp.body[..]);
        let mut decoded = Vec::new();
        std::io::Read::read_to_end(&mut decoder, &mut decoded).expect("gunzip");
        assert_eq!(decoded, body_bytes);

        let cached_req = Request {
            method: "GET".to_owned(),
            raw_target: "/api/threads/t1/history/items".to_owned(),
            path: "/api/threads/t1/history/items".to_owned(),
            query: Vec::new(),
            headers: vec![
                ("accept-encoding".to_owned(), "gzip".to_owned()),
                ("if-none-match".to_owned(), etag.clone()),
            ],
            body: Vec::new(),
        };
        let mut cached_resp = Response::json(200, payload);
        finalize_http_response(&cached_req, &mut cached_resp);
        assert_eq!(cached_resp.status, 304);
        assert!(cached_resp.body.is_empty());
        assert_eq!(header_val(&cached_resp, "content-encoding"), None);
        assert_eq!(
            header_val(&cached_resp, "etag").as_deref(),
            Some(etag.as_str())
        );
    }

    #[test]
    fn metrics_includes_host_resource_admission_only_when_supervisor_is_attached() {
        let req = Request {
            method: "GET".to_owned(),
            raw_target: "/metrics".to_owned(),
            path: "/metrics".to_owned(),
            query: Vec::new(),
            headers: Vec::new(),
            body: Vec::new(),
        };
        let without_sup = state();
        let Dispatch::Respond(resp_without) = dispatch(&req, loopback_peer(), &without_sup) else {
            panic!("expected direct /metrics response");
        };
        assert_eq!(resp_without.status, 200);
        let body_without: Value = serde_json::from_slice(&resp_without.body).expect("json without");
        assert!(body_without.get("hostResourceAdmission").is_none());

        let dir = tempfile::tempdir().expect("tempdir");
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
        let events = Arc::new(EventBus::new());
        let scrollback = Arc::new(
            crate::scrollback::TerminalScrollbackPersistence::with_defaults(Arc::clone(&db)),
        );
        let sessions = Arc::new(SupervisorSessionRegistry::new());
        let native = Arc::new(crate::native_supervisor::NativeSupervisor::new_direct(
            dir.path().join("home"),
            Arc::clone(&db),
            Arc::clone(&events),
            scrollback,
            sessions,
        ));
        let with_sup = state().with_native_supervisor(native);
        let Dispatch::Respond(resp_with) = dispatch(&req, loopback_peer(), &with_sup) else {
            panic!("expected direct /metrics response");
        };
        assert_eq!(resp_with.status, 200);
        let body_with: Value = serde_json::from_slice(&resp_with.body).expect("json with");
        assert!(body_with["hostResourceAdmission"]["gitProcesses"]["short"]["limit"].is_u64());
        assert!(body_with["hostResourceAdmission"]["gitProcesses"]["environments"].is_object());
    }

    #[test]
    fn metrics_includes_process_and_remote_sections_and_legacy_settings_redacts_secrets() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
        let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
        let events = Arc::new(EventBus::new());
        let settings = Arc::new(
            crate::settings_authority::SettingsAuthority::open_with_legacy_db(
                dir.path(),
                Some(&db),
            )
            .expect("settings"),
        );
        let (pairing, _, _) = auth.mint_pairing().expect("pairing");
        let token = auth
            .exchange_pairing(&pairing, None, None)
            .expect("exchange")["accessToken"]
            .as_str()
            .expect("token")
            .to_owned();

        let state = ServerState::new("gen-metrics".to_owned(), json!({ "ok": true }))
            .with_db(Arc::clone(&db))
            .with_auth(Arc::clone(&auth))
            .with_events(Arc::clone(&events))
            .with_settings(Arc::clone(&settings));

        let req = Request {
            method: "GET".to_owned(),
            raw_target: "/metrics".to_owned(),
            path: "/metrics".to_owned(),
            query: Vec::new(),
            headers: Vec::new(),
            body: Vec::new(),
        };
        let Dispatch::Respond(metrics_resp) = dispatch(&req, loopback_peer(), &state) else {
            panic!("expected direct /metrics response");
        };
        assert_eq!(metrics_resp.status, 200);
        let metrics: Value = serde_json::from_slice(&metrics_resp.body).expect("metrics JSON");
        assert!(metrics["process"]["uptimeSeconds"].is_u64());
        assert!(metrics["process"]["rssBytes"].is_u64());
        assert_eq!(metrics["process"]["heapUsedBytes"], json!(0));
        assert!(metrics["remote"]["activeWebSocketClients"].is_u64());
        assert!(metrics["remote"]["eventBufferEntries"].is_u64());
        assert!(metrics["remote"]["lastEventSeq"].is_u64());

        // Seed an MCP server secret in shared settings and verify legacy GET /api/settings redacts it.
        db.update_shared_settings(
            &json!({
                "mcpServers": [{
                    "id": "srv1",
                    "name": "srv1",
                    "transport": {
                        "type": "http",
                        "url": "https://example.com/mcp",
                        "headers": { "Authorization": "Bearer super-secret-token" }
                    }
                }]
            }),
            None,
            &events,
        )
        .expect("seed settings");

        let legacy_req = Request {
            method: "GET".to_owned(),
            raw_target: "/api/settings".to_owned(),
            path: "/api/settings".to_owned(),
            query: Vec::new(),
            headers: vec![("authorization".to_owned(), format!("Bearer {token}"))],
            body: Vec::new(),
        };
        let Dispatch::Respond(legacy_resp) = dispatch(&legacy_req, loopback_peer(), &state) else {
            panic!("expected legacy settings response");
        };
        assert_eq!(legacy_resp.status, 200);
        let raw = String::from_utf8_lossy(&legacy_resp.body);
        assert!(!raw.contains("super-secret-token"), "leaked secret: {raw}");
    }

    #[test]
    fn environment_proxy_http_traversal_and_ws_e2e() {
        use base64::Engine as _;
        use std::io::{Read as _, Write as _};
        use std::net::{Shutdown, TcpListener, TcpStream};
        use std::sync::atomic::{AtomicBool, Ordering};

        struct UpstreamEcho {
            addr: SocketAddr,
            stop: Arc<AtomicBool>,
            handle: Option<std::thread::JoinHandle<()>>,
        }

        impl Drop for UpstreamEcho {
            fn drop(&mut self) {
                self.stop.store(true, Ordering::Release);
                let _ = TcpStream::connect(self.addr);
                if let Some(h) = self.handle.take() {
                    let _ = h.join();
                }
            }
        }

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind upstream");
        let up_addr = listener.local_addr().expect("addr");
        let stop = Arc::new(AtomicBool::new(false));
        let stop_bg = Arc::clone(&stop);
        let handle = std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                if stop_bg.load(Ordering::Acquire) {
                    break;
                }
                std::thread::spawn(move || {
                    let mut s = stream;
                    let _ = s.set_read_timeout(Some(Duration::from_secs(2)));
                    let mut buf = [0u8; 4096];
                    let Ok(n) = s.read(&mut buf) else { return };
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if req.to_ascii_lowercase().contains("upgrade: websocket") {
                        let key = req
                            .lines()
                            .find_map(|l| {
                                let (k, v) = l.split_once(':')?;
                                k.trim()
                                    .eq_ignore_ascii_case("sec-websocket-key")
                                    .then(|| v.trim().to_owned())
                            })
                            .unwrap_or_default();
                        let combined = format!("{key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
                        let digest = aws_lc_rs::digest::digest(
                            &aws_lc_rs::digest::SHA1_FOR_LEGACY_USE_ONLY,
                            combined.as_bytes(),
                        );
                        let accept =
                            base64::engine::general_purpose::STANDARD.encode(digest.as_ref());
                        let _ = s.write_all(
                            format!(
                                "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
                            )
                            .as_bytes(),
                        );
                        let _ = s.flush();
                        let mut echo = [0u8; 1024];
                        if let Ok(m) = s.read(&mut echo)
                            && m > 0
                        {
                            let _ = s.write_all(&echo[..m]);
                            let _ = s.flush();
                        }
                    } else {
                        let line = req.lines().next().unwrap_or("");
                        let body = json!({ "proxiedLine": line }).to_string();
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = s.write_all(resp.as_bytes());
                        let _ = s.flush();
                    }
                    let _ = s.shutdown(Shutdown::Both);
                });
            }
        });
        let _upstream = UpstreamEcho {
            addr: up_addr,
            stop,
            handle: Some(handle),
        };

        let dir = tempfile::tempdir().expect("tempdir");
        let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
        let (pairing, _, _) = auth.mint_pairing().expect("mint");
        let access = auth.exchange_pairing(&pairing, None, None).expect("ex")["accessToken"]
            .as_str()
            .expect("tok")
            .to_owned();
        let state = ServerState::new("gen-proxy-e2e".to_owned(), json!({ "ok": true }))
            .with_auth(Arc::clone(&auth))
            .with_base_dir(dir.path().to_path_buf());

        let create_body = serde_json::to_vec(&json!({
            "id": "env-e2e",
            "label": "E2E",
            "baseUrl": format!("http://{up_addr}"),
            "childToken": "child-tok",
        }))
        .expect("json");
        let create_head = format!(
            "POST /api/environments HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {access}\r\nContent-Type: application/json\r\nx-poracode-protocol-version: {}\r\nContent-Length: {}\r\n\r\n",
            crate::REMOTE_PROTOCOL_VERSION,
            create_body.len()
        );
        let create_req = parse_request(create_head.as_bytes(), create_body);
        let Dispatch::Respond(create_resp) = dispatch(&create_req, loopback_peer(), &state) else {
            panic!("expected create response");
        };
        assert_eq!(create_resp.status, 200, "{}", body_text(&create_resp));

        // Traversal attempt using encoded dot segments returns 400 before auth/proxying.
        let trav_req = parse_request(
            format!(
                "PUT /api/environments/env-e2e/proxy/%2e%2e/secret HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {access}\r\n\r\n"
            )
            .as_bytes(),
            Vec::new(),
        );
        let Dispatch::Respond(trav_resp) = dispatch(&trav_req, loopback_peer(), &state) else {
            panic!("expected 400 traversal response");
        };
        assert_eq!(trav_resp.status, 400);
        assert_eq!(error_code(&trav_resp), "invalid_environment_proxy_path");

        // HTTP PUT through proxy (tests raw_target + PUT bypass bug fix).
        let put_req = parse_request(
            format!(
                "PUT /api/environments/env-e2e/proxy/v1/echo?x=1 HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {access}\r\n\r\n"
            )
            .as_bytes(),
            Vec::new(),
        );
        let Dispatch::Respond(put_resp) = dispatch(&put_req, loopback_peer(), &state) else {
            panic!("expected proxy response");
        };
        assert_eq!(put_resp.status, 200, "{}", body_text(&put_resp));
        let put_json: Value = serde_json::from_slice(&put_resp.body).expect("proxy json");
        assert_eq!(put_json["proxiedLine"], json!("PUT /v1/echo?x=1 HTTP/1.1"));

        // Live server WebSocket proxy upgrade over HttpServer::bind + serve_with_signal.
        let server = Arc::new(HttpServer::bind("127.0.0.1", 0, state).expect("bind http server"));
        let addr = server.local_addr().expect("addr");
        let srv_shutdown = Arc::new(AtomicBool::new(false));
        let srv_signal = Arc::new(crate::shutdown::ShutdownSignal::new());
        let srv_bg = Arc::clone(&server);
        let sh_bg = Arc::clone(&srv_shutdown);
        let sig_bg = Arc::clone(&srv_signal);
        let srv_thread = std::thread::spawn(move || srv_bg.serve_with_signal(&sh_bg, &sig_bg));

        let mut cli = TcpStream::connect(addr).expect("connect server");
        cli.set_read_timeout(Some(Duration::from_secs(3)))
            .expect("timeout");
        let upgrade_req = format!(
            "GET /api/environments/env-e2e/proxy/ws?stream=1 HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {access}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
        );
        cli.write_all(upgrade_req.as_bytes())
            .expect("send ws upgrade");
        cli.flush().expect("flush");
        let mut head_buf = Vec::new();
        let mut b = [0u8; 1];
        while !head_buf.ends_with(b"\r\n\r\n") {
            cli.read_exact(&mut b).expect("read head byte");
            head_buf.push(b[0]);
        }
        let head_str = String::from_utf8_lossy(&head_buf);
        assert!(head_str.contains("101 Switching Protocols"), "{head_str}");
        cli.write_all(b"E2E-WS").expect("send payload");
        cli.flush().expect("flush payload");
        let mut echoed = [0u8; 6];
        cli.read_exact(&mut echoed).expect("read echoed payload");
        assert_eq!(&echoed, b"E2E-WS");
        let _ = cli.shutdown(Shutdown::Both);
        srv_shutdown.store(true, Ordering::Release);
        srv_signal.trigger();
        let _ = srv_thread.join();
    }
}
