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
//! Connections run on a bounded thread per accepted socket. Idle HTTP and
//! upgraded connections have separate limits to leave room for new requests.

#[path = "environment_media_grants.rs"]
pub(crate) mod environment_media_grants;
mod forward;
mod transport;
pub(crate) use transport::{Connection, wait_socket};

use std::collections::HashSet;
use std::io::{Read, Write};
#[cfg(test)]
use std::net::TcpStream;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener};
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
const MAX_IDLE_HTTP: usize = 16;
const MAX_REQUESTS_PER_CONNECTION: usize = 100;
const HTTP_IDLE_MS: i32 = 5_000;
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

/// State advertised by `/metrics` and shared by the HTTP handlers.
pub struct ServerState {
    owner_generation: String,
    started: Instant,
    requests_total: AtomicU64,
    helpers: Value,
    db: Option<Arc<EmbeddedDb>>,
    auth: Option<Arc<AuthStore>>,
    forwards: Option<Arc<crate::forward_registry::ForwardRegistry>>,
    environments: crate::environment_proxy::EnvironmentRuntime,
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
    relay_hop: String,
    relay_binding: Option<crate::relay_binding::RelayBinding>,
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
    /// Start reconnects once the listener's SSH assets are available.
    pub fn start_environment_reconnects(&self) {
        if let Some(root) = self.base_dir.as_deref() {
            self.environments.start(root);
        }
    }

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
            forwards: None,
            environments: Default::default(),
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
            relay_binding: None,
            relay_hop: uuid::Uuid::new_v4().simple().to_string(),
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
        self.events.relay.attach_desktop(&native_requests);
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
            forwards: self.forwards.as_deref(),
            environments: Some(&self.environments),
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
        self.ws_revocations = Arc::clone(auth.connections());
        self.auth = Some(auth);
        self
    }

    pub fn with_relay_binding(
        mut self,
        binding: Option<crate::relay_binding::RelayBinding>,
    ) -> Self {
        self.relay_binding = binding;
        self
    }

    pub fn with_environment_write_permit(
        mut self,
        permit: crate::ownership::EnvironmentWritePermit,
    ) -> Self {
        self.environments.permit = Some(permit);
        self
    }

    pub fn with_managed_ssh(mut self, service: Arc<crate::managed_ssh::ManagedSshService>) -> Self {
        self.environments.ssh = Some(service);
        self
    }

    /// Share explicit disconnect decisions across desktop listener rebinds.
    pub fn with_environment_reconnect_suppression(
        mut self,
        suppression: crate::environment_proxy::EnvironmentReconnectSuppression,
    ) -> Self {
        self.environments.suppression = suppression;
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
    idle: tokio::sync::Semaphore,
    stop: Arc<crate::shutdown::ListenerStop>,
    active: Mutex<usize>,
    freed: Condvar,
}

struct HandlerPermit(Arc<HandlerSlots>);

impl Drop for HandlerPermit {
    fn drop(&mut self) {
        self.0.release();
    }
}

impl HandlerSlots {
    fn new(listener: &TcpListener) -> std::io::Result<Self> {
        Ok(HandlerSlots {
            idle: tokio::sync::Semaphore::new(MAX_IDLE_HTTP),
            stop: crate::shutdown::ListenerStop::new(listener)?,
            active: Mutex::new(0),
            freed: Condvar::new(),
        })
    }

    fn acquire(self: &Arc<Self>, shutdown: &AtomicBool) -> Option<HandlerPermit> {
        let mut active = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        loop {
            if shutdown.load(Ordering::SeqCst) {
                return None;
            }
            if *active < MAX_HANDLERS {
                *active += 1;
                return Some(HandlerPermit(Arc::clone(self)));
            }
            active = self
                .freed
                .wait(active)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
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

/// A bound HTTP listener with a bounded number of connection handlers.
pub struct HttpServer {
    listener: TcpListener,
    slots: Arc<HandlerSlots>,
    state: Arc<ServerState>,
    shutdown: Arc<AtomicBool>,
    tls: Option<Arc<rustls::ServerConfig>>,
}

// Apply the standalone Node exposure policy to listeners without TLS.
fn plaintext_bind_host(host: &str, lan_acknowledged: bool) -> std::io::Result<&str> {
    let host = host.trim();
    if host.eq_ignore_ascii_case("localhost") {
        return Ok("127.0.0.1");
    }
    let host = if host == "[::1]" { "::1" } else { host };
    let allowed = host.parse::<IpAddr>().is_ok_and(|ip| {
        ip.is_loopback()
            || matches!(ip, IpAddr::V4(v4) if matches!(v4.octets(), [100, 64..=127, _, _]))
    });
    if allowed || lan_acknowledged {
        return Ok(host);
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::PermissionDenied,
        "Refusing plaintext LAN access without PORACODE_ALLOW_PLAINTEXT_LAN=1",
    ))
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
        state: ServerState,
        tls: Option<Arc<rustls::ServerConfig>>,
    ) -> std::io::Result<Self> {
        let acknowledged = std::env::var("PORACODE_ALLOW_PLAINTEXT_LAN").as_deref() == Ok("1");
        Self::bind_listener(host, port, state, tls, acknowledged)
    }

    /// The desktop's Remote Access and LAN switches are its explicit opt-in.
    /// Standalone and helper listeners must always use bind_with_tls.
    pub(crate) fn bind_desktop_remote_access(
        host: &str,
        port: u16,
        state: ServerState,
        tls: Option<Arc<rustls::ServerConfig>>,
    ) -> std::io::Result<Self> {
        if state.host_mode != "desktop" || state.auth.is_none() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "Desktop remote access requires an authenticated desktop server",
            ));
        }
        Self::bind_listener(host, port, state, tls, true)
    }

    fn bind_listener(
        host: &str,
        port: u16,
        mut state: ServerState,
        tls: Option<Arc<rustls::ServerConfig>>,
        lan_acknowledged: bool,
    ) -> std::io::Result<Self> {
        let host = if tls.is_none() {
            plaintext_bind_host(host, lan_acknowledged)?
        } else {
            host
        };
        let listener = TcpListener::bind((host, port))?;
        let address = listener.local_addr()?;
        state.listen = Some(address);
        if let Some(auth) = &state.auth {
            let registry = crate::forward_registry::ForwardRegistry::new(Arc::clone(auth), address)
                .map_err(std::io::Error::other)?;
            if let Some(base_dir) = &state.base_dir
                && let Ok(url) = std::env::var("PORACODE_REMOTE_FORWARD_BASE_URL")
                && !url.trim().is_empty()
            {
                let origin =
                    crate::forward_auth::direct_origin(base_dir, &state.resolve_identity().0, &url)
                        .map_err(std::io::Error::other)?;
                registry
                    .set_direct_origin(Some(origin))
                    .map_err(std::io::Error::other)?;
            }
            state.forwards = Some(Arc::new(registry));
        }
        if tls.is_some() {
            state.tls_enabled = true;
        }
        Ok(HttpServer {
            slots: Arc::new(HandlerSlots::new(&listener)?),
            listener,
            state: Arc::new(state),
            shutdown: Arc::new(AtomicBool::new(false)),
            tls,
        })
    }

    pub fn forwards(&self) -> Option<Arc<crate::forward_registry::ForwardRegistry>> {
        self.state.forwards.clone()
    }

    /// Private marker for the in-process relay adapter.
    pub fn relay_hop(&self) -> &str {
        &self.state.relay_hop
    }

    /// Borrow the server's shared [`ServerState`].
    pub fn state(&self) -> &Arc<ServerState> {
        &self.state
    }

    /// The bound address, with the effective port when 0 was requested.
    pub fn local_addr(&self) -> std::io::Result<SocketAddr> {
        self.listener.local_addr()
    }

    pub fn wait_for_ws_drain(&self, timeout: Duration) {
        crate::ws::wait_for_ws_drain(&self.state.ws_active, timeout);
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
        let slots = &self.slots;
        self.shutdown.store(false, Ordering::SeqCst);
        if !shutdown.load(Ordering::SeqCst) {
            self.state.start_environment_reconnects();
        }
        let wake_local = Arc::clone(self.shutdown_flag());
        let ws_wakers = Arc::clone(&self.state.ws_wakers);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                signal.wait();
                {
                    let _active = slots.active.lock().unwrap_or_else(|e| e.into_inner());
                    wake_local.store(true, Ordering::SeqCst);
                    slots.freed.notify_all();
                }
                slots.stop.trigger();
                crate::ws::wake_all_ws(&ws_wakers);
                if let Some(registry) = &self.state.forwards {
                    registry.shutdown();
                }
            });
            self.accept_loop(shutdown, signal);
            // If `accept_loop` returns early on a fatal socket error, ensure the
            // scoped watcher unblocks instead of hanging `thread::scope`.
            signal.trigger();
        });
        self.state.environments.shutdown();
    }

    fn accept_loop(&self, shutdown: &AtomicBool, signal: &crate::shutdown::ShutdownSignal) {
        let slots = &self.slots;
        let mut backoff = crate::shutdown::AcceptBackoff::default();
        loop {
            if shutdown.load(Ordering::SeqCst) || signal.is_triggered() {
                self.shutdown.store(true, Ordering::SeqCst);
                return;
            }
            let error = match slots.stop.accept(&self.listener) {
                Ok(None) => return,
                Ok(Some((stream, peer))) => {
                    let _ = stream.set_nodelay(true);
                    if shutdown.load(Ordering::SeqCst) {
                        self.shutdown.store(true, Ordering::SeqCst);
                        return;
                    }
                    let Some(permit) = slots.acquire(&self.shutdown) else {
                        return;
                    };
                    let state = Arc::clone(&self.state);
                    let shutdown_flag = Arc::clone(self.shutdown_flag());
                    let tls = self.tls.clone();
                    match std::thread::Builder::new().spawn(move || {
                        let stream = match tls {
                            Some(config) => Connection::accept(stream, config, &shutdown_flag),
                            None => Ok(Connection::from(stream)),
                        };
                        if let Ok(stream) = stream {
                            handle_connection(stream, peer, state, &shutdown_flag, &permit.0);
                        }
                    }) {
                        Ok(_) => {
                            backoff.reset();
                            continue;
                        }
                        Err(error) => error,
                    }
                }
                Err(error) => error,
            };
            if signal.is_triggered() || shutdown.load(Ordering::SeqCst) {
                return;
            }
            signal.wait_timeout(backoff.retry(&error, "accept error"));
        }
    }
}

/// One parsed HTTP request.
#[derive(Clone)]
struct Request {
    method: String,
    raw_target: String,
    path: String,
    query: Vec<(String, String)>,
    headers: Vec<(String, String)>,
    body: hyper::body::Bytes,
}

impl Request {
    fn into_upgrade_parts(self) -> (String, Vec<(String, String)>) {
        (self.raw_target, self.headers)
    }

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
    ForwardHttp(crate::forward_registry::ForwardLifetime),
    EnvMediaHttp {
        base_dir: PathBuf,
        target: crate::environment_proxy::ProxyTarget,
        identity: (String, String),
        lifetime: crate::forward_registry::ForwardLifetime,
        deadline_ms: u64,
        hold: Option<environment_media_grants::MediaHold>,
    },
    ForwardUpgrade {
        lifetime: crate::forward_registry::ForwardLifetime,
        key: String,
        reservation: crate::ws::WsReservation,
    },
    EnvProxyUpgrade {
        session_id: String,
        target: crate::environment_proxy::ProxyTarget,
        base_dir: PathBuf,
        key: String,
        reservation: crate::ws::WsReservation,
    },
    DevicePreviewWsUpgrade {
        binding: crate::device_workspace::PreviewTicketBinding,
        key: String,
        reservation: crate::ws::WsReservation,
    },
}

struct Response {
    status: u16,
    content_type: String,
    body: Vec<u8>,
    file: Option<std::sync::Arc<std::fs::File>>,
    content_length: Option<usize>,
    cache_control: Option<Box<str>>,
    headers: Vec<(String, String)>,
}

impl From<crate::http_v3::V3Response> for Response {
    fn from(resp: crate::http_v3::V3Response) -> Self {
        Response {
            status: resp.status,
            content_type: resp.content_type,
            body: resp.body,
            file: resp.file,
            content_length: resp.content_length,
            cache_control: resp.cache_control,
            headers: resp.headers,
        }
    }
}

impl Response {
    fn reusable_body(&self) -> bool {
        // Bounded catalog reads pin the encoded length to preserve their wire budget.
        self.file.is_none()
            && self.content_length.is_none_or(|length| {
                self.content_type == "application/json" && length == self.body.len()
            })
    }

    fn json(status: u16, value: Value) -> Self {
        Response {
            status,
            content_type: "application/json".to_owned(),
            body: value.to_string().into_bytes(),
            file: None,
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
            file: None,
            cache_control: Some("private, max-age=31536000, immutable".into()),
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
    mut stream: Connection,
    peer: SocketAddr,
    state: Arc<ServerState>,
    shutdown: &AtomicBool,
    slots: &HandlerSlots,
) {
    for number in 1..=MAX_REQUESTS_PER_CONNECTION {
        if shutdown.load(Ordering::Acquire) {
            return;
        }
        let (head, body, leftover, reusable) =
            match read_request_head(&mut stream, REQUEST_READ_DEADLINE, Some(&slots.stop.wake)) {
                HeadRead::Complete(head, body, leftover, reusable) => {
                    (head, body, leftover, reusable)
                }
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
                HeadRead::TimedOut if shutdown.load(Ordering::Acquire) => return,
                HeadRead::TimedOut => {
                    let response = Response::error(408, "request_timeout");
                    write_response(&mut stream, &response, "GET");
                    return;
                }
                // A truncated head/body never becomes a request: close without a
                // response rather than dispatch bytes we did not fully receive.
                HeadRead::Incomplete => return,
            };
        if shutdown.load(Ordering::Acquire) {
            return;
        }
        state.requests_total.fetch_add(1, Ordering::SeqCst);
        let request = parse_request(&head, body);
        drop(head);
        match dispatch(&request, peer, &state) {
            Dispatch::Respond(mut response) => {
                finalize_http_response(&request, &mut response);
                // Do not discard over-read bytes and then resume at an unknown boundary.
                // Upgrades and streaming responses below retain sole ownership of the socket.
                let keep = number < MAX_REQUESTS_PER_CONNECTION
                    && leftover.is_empty()
                    && response.reusable_body()
                    && matches!(response.status, 200..=299 | 304)
                    && !response.headers.iter().any(|(name, _)| {
                        [
                            "connection",
                            "content-length",
                            "transfer-encoding",
                            "upgrade",
                        ]
                        .iter()
                        .any(|h| name.eq_ignore_ascii_case(h))
                    })
                    && reusable
                    && !stream.has_buffered_plaintext()
                    && !shutdown.load(Ordering::Acquire);
                if keep && let Ok(_idle) = slots.idle.try_acquire() {
                    if send_response(&mut stream, &response, &request.method, true).is_err() {
                        return;
                    }
                    drop((request, response));
                    if !shutdown.load(Ordering::Acquire)
                        && slots
                            .stop
                            .wake
                            .wait_ready(stream.socket(), false, HTTP_IDLE_MS)
                    {
                        continue;
                    }
                    let _ = stream.close_http();
                    return;
                }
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
                drop(request);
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
            Dispatch::EnvMediaHttp {
                base_dir,
                target,
                identity,
                lifetime,
                deadline_ms,
                hold: _hold,
            } => {
                let Ok(_client_guard) = lifetime.register_socket(stream.socket()) else {
                    return;
                };
                let mut cors = Response::json(200, Value::Null);
                let (_, origin) = evaluate_cors_origin(&request, peer);
                apply_cors_headers(&mut cors, origin.as_deref(), false);
                drop((request.raw_target, request.path, request.query));
                if let Err(response) = crate::environment_proxy::stream_media_request(
                    &base_dir,
                    Some(&state.environments),
                    target,
                    &request.method,
                    request.headers,
                    request.body,
                    &identity,
                    &lifetime,
                    deadline_ms,
                    &cors.headers,
                    &mut stream,
                ) {
                    let mut response: Response = response.into();
                    apply_cors_headers(&mut response, origin.as_deref(), false);
                    write_response(&mut stream, &response, &request.method);
                }
            }
            Dispatch::ForwardHttp(lifetime) => {
                drop((request.path, request.query));
                if let Err(response) = crate::forward_http::stream_http(
                    &lifetime,
                    &request.method,
                    request.raw_target,
                    request.headers,
                    request.body,
                    &mut stream,
                ) {
                    write_response(&mut stream, &response.into(), &request.method);
                }
            }
            Dispatch::ForwardUpgrade {
                lifetime,
                key,
                reservation: _reservation,
            } => {
                let (raw_target, headers) = request.into_upgrade_parts();
                crate::environment_proxy::serve_forward_ws(
                    &lifetime, raw_target, headers, stream, leftover, &key, shutdown,
                );
            }
            Dispatch::EnvProxyUpgrade {
                session_id,
                target,
                base_dir,
                key,
                reservation,
            } => {
                let Some(_guards) = register_proxy(&state, &session_id, &stream, shutdown) else {
                    return;
                };
                let (_, headers) = request.into_upgrade_parts();
                crate::environment_proxy::serve_env_ws_proxy(
                    &base_dir,
                    Some(&state.environments),
                    target,
                    stream,
                    leftover,
                    headers,
                    &key,
                    reservation,
                    shutdown,
                );
            }
            Dispatch::DevicePreviewWsUpgrade {
                binding,
                key,
                reservation,
            } => {
                let Some(_guards) = register_proxy(&state, &binding.principal, &stream, shutdown)
                else {
                    return;
                };
                let (_, headers) = request.into_upgrade_parts();
                crate::device_workspace::serve_preview_ws_proxy(
                    state.base_dir.as_deref(),
                    &binding,
                    stream,
                    leftover,
                    headers,
                    &key,
                    reservation,
                    shutdown,
                );
            }
        }
        return;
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
    if response.status != 200 || !response.reusable_body() {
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
            response.content_length = None;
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
            && compressed.len() < response.body.len()
        {
            // Bounded JSON was budgeted before encoding. Only shrink it, and
            // advertise the actual wire length on persistent connections.
            response.content_length = None;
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

fn write_response(stream: &mut Connection, response: &Response, method: &str) {
    let _ = send_response(stream, response, method, false);
}

fn send_response(
    stream: &mut Connection,
    response: &Response,
    method: &str,
    keep_alive: bool,
) -> std::io::Result<()> {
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
    if !has_nosniff {
        head.push_str("X-Content-Type-Options: nosniff\r\n");
    }
    let connection = if keep_alive { "keep-alive" } else { "close" };
    let no_content = matches!(response.status, 204 | 304);
    if !no_content {
        head.push_str(&format!("Content-Length: {content_length}\r\n"));
    }
    head.push_str(&format!("Connection: {connection}\r\n\r\n"));
    stream.set_write_timeout(Some(REQUEST_READ_DEADLINE))?;
    stream.write_all(head.as_bytes())?;
    if !no_content
        && method != "HEAD"
        && let Some(file) = &response.file
    {
        let mut reader = file.as_ref().take(content_length as u64);
        std::io::copy(&mut reader, stream)?;
    } else if !no_content && method != "HEAD" && !response.body.is_empty() {
        stream.write_all(&response.body)?;
    }
    if keep_alive {
        stream.flush()
    } else {
        stream.close_http()
    }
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
        422 => "Unprocessable Entity",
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
    Complete(Vec<u8>, Vec<u8>, Vec<u8>, bool),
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
fn read_step(
    stream: &mut Connection,
    buffer: &mut [u8],
    deadline: Instant,
    wake: Option<&crate::ws::WsWake>,
) -> ReadStep {
    match stream.read_http(buffer, deadline, wake) {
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
fn read_request_head(
    stream: &mut Connection,
    deadline: Duration,
    wake: Option<&crate::ws::WsWake>,
) -> HeadRead {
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
        match read_step(stream, &mut buffer, deadline, wake) {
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
    let Some((content_length, reusable)) = request_framing(&head) else {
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
        match read_step(stream, &mut buffer, deadline, wake) {
            ReadStep::Data(0) => return HeadRead::Incomplete,
            ReadStep::Data(count) => data.extend_from_slice(&buffer[..count]),
            ReadStep::Timeout => return HeadRead::TimedOut,
            ReadStep::Error => return HeadRead::Incomplete,
        }
    }
    let body_len = content_length.min(data.len());
    let leftover = data.split_off(body_len);
    let body = data;
    HeadRead::Complete(head, body, leftover, reusable)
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

fn http_token(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^`_|~".contains(&byte)
}

/// Parse a single unambiguous length and determine if the socket can be reused.
fn request_framing(head: &[u8]) -> Option<(usize, bool)> {
    let text = std::str::from_utf8(head).ok()?.strip_suffix("\r\n\r\n")?;
    let mut lines = text.split("\r\n");
    let mut parts = lines.next()?.split(' ');
    let (Some(method), Some(target), Some(version), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return None;
    };
    if method.is_empty()
        || !method.bytes().all(http_token)
        || target.is_empty()
        || !target.bytes().all(|byte| byte > b' ' && byte != 127)
        || !matches!(version, "HTTP/1.0" | "HTTP/1.1")
    {
        return None;
    }
    let mut reusable = version == "HTTP/1.1"
        && target.starts_with('/')
        && !target.starts_with("//")
        && target
            .bytes()
            .all(|byte| byte.is_ascii() && !matches!(byte, b'#' | b'\\'));
    let mut length = None;
    let mut host = None;

    for line in lines {
        let (name, value) = line.split_once(':')?;
        if name.is_empty()
            || !name.bytes().all(http_token)
            || value
                .bytes()
                .any(|byte| (byte < b' ' && byte != b'\t') || byte == 127)
        {
            return None;
        }
        let value = value.trim_matches([' ', '\t']);
        if name.eq_ignore_ascii_case("transfer-encoding") {
            return None;
        }
        if name.eq_ignore_ascii_case("host") {
            if host.replace(value).is_some() || value.is_empty() {
                return None;
            }
        } else if name.eq_ignore_ascii_case("upgrade")
            || name.eq_ignore_ascii_case("proxy-connection")
            || (name.eq_ignore_ascii_case("connection")
                && value
                    .split(',')
                    .any(|token| !token.trim().eq_ignore_ascii_case("keep-alive")))
        {
            reusable = false;
        }
        if name.eq_ignore_ascii_case("content-length") {
            if length.is_some()
                || value.is_empty()
                || !value.bytes().all(|byte| byte.is_ascii_digit())
            {
                return None;
            }
            length = Some(value.parse::<usize>().ok()?);
        }
    }
    Some((
        length.unwrap_or(0),
        reusable && host.is_some_and(valid_reuse_host),
    ))
}

fn valid_reuse_host(host: &str) -> bool {
    let (name, port) = if let Some(ipv6) = host.strip_prefix('[') {
        let Some((address, rest)) = ipv6.split_once(']') else {
            return false;
        };
        if address.parse::<std::net::Ipv6Addr>().is_err() {
            return false;
        }
        (
            None,
            if rest.is_empty() {
                None
            } else if let Some(port) = rest.strip_prefix(':') {
                Some(port)
            } else {
                return false;
            },
        )
    } else {
        let (name, port) = host
            .split_once(':')
            .map_or((host, None), |(name, port)| (name, Some(port)));
        (Some(name), port)
    };
    if name.is_some_and(|name| {
        name.is_empty()
            || !name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_'))
    }) {
        return false;
    }
    port.is_none_or(|port| {
        !port.is_empty()
            && port.bytes().all(|byte| byte.is_ascii_digit())
            && port.parse::<u16>().is_ok()
    })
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
        body: body.into(),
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
    if is_direct_loopback(request, peer) && raw_origin.eq_ignore_ascii_case("file://") {
        // Packaged Electron renders from file:// against the local loopback listener only.
        return (true, Some("file://".to_owned()));
    }
    let Some(origin) = crate::managed_routes::normalize_origin(raw_origin) else {
        return (false, None);
    };
    let chrome_extension =
        is_direct_loopback(request, peer) && origin.starts_with("chrome-extension://");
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
    if request
        .headers
        .iter()
        .any(|(name, _)| name.starts_with("x-poracode-environment-"))
        && (!matches!(
            crate::environment_proxy::parse_proxy_target(&request.raw_target),
            Ok(Some(_))
        ) || request.headers.iter().any(|(name, _)| {
            name.starts_with("x-poracode-environment-")
                && name != "x-poracode-environment-authorization"
        }))
    {
        return Dispatch::Respond(Response::error(403, "environment_header_rejected"));
    }
    if let Some(result) = forward::dispatch(request, peer, state) {
        return result;
    }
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
            file: None,
            content_length: Some(0),
            cache_control: Some("no-store".into()),
            headers: Vec::new(),
        };
        apply_cors_headers(&mut response, cors_origin.as_deref(), true);
        return Dispatch::Respond(response);
    }

    // Forward dispatch already verified the loopback hop and excluded forwarded
    // applications. A child environment must never receive the parent's bearer.
    let mut request = std::borrow::Cow::Borrowed(request);
    if let Some(binding) = &state.relay_binding
        && is_relay_hop(&request, peer, state)
    {
        let header = if matches!(
            crate::environment_proxy::parse_proxy_target(&request.raw_target),
            Ok(Some(_))
        ) {
            "x-poracode-environment-authorization"
        } else {
            "authorization"
        };
        if let Some(index) = request.headers.iter().position(|(name, _)| name == header)
            && let Some(token) = environment_bearer(&request.headers[index].1)
            && let Some(raw) = binding.unbind(token)
        {
            request.to_mut().headers[index].1 = format!("Bearer {raw}");
        }
    }
    match dispatch_inner(&request, peer, state) {
        Dispatch::Respond(mut response) => {
            apply_cors_headers(&mut response, cors_origin.as_deref(), false);
            Dispatch::Respond(response)
        }
        upgrade @ (Dispatch::Upgrade { .. }
        | Dispatch::ForwardHttp(_)
        | Dispatch::EnvMediaHttp { .. }
        | Dispatch::ForwardUpgrade { .. }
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
        if !is_direct_loopback(request, peer) {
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
            .raw_target
            .split_once('?')
            .map_or("", |(_, query)| query);
        let resp = app_controls.handle_http_request(
            method,
            route_path,
            raw_query,
            &request.headers,
            &request.body,
        );
        return Dispatch::Respond(Response {
            status: resp.status,
            content_type: resp.content_type.to_owned(),
            body: resp.body,
            file: None,
            content_length: None,
            cache_control: Some("no-store".into()),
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
            is_direct_loopback(request, peer),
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
    if let Some(dispatch) = environment_media_dispatch(request, state) {
        return dispatch;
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

fn is_relay_hop(request: &Request, peer: SocketAddr, state: &ServerState) -> bool {
    peer.ip().is_loopback()
        && request
            .header("x-poracode-relay-request")
            .is_some_and(|marker| secret_matches(marker, &state.relay_hop))
}

fn is_direct_loopback(request: &Request, peer: SocketAddr) -> bool {
    peer.ip().is_loopback() && request.header("x-poracode-relay-request").is_none()
}

fn register_proxy(
    state: &ServerState,
    principal: &str,
    stream: &Connection,
    shutdown: &AtomicBool,
) -> Option<(crate::ws::WsRevocation, crate::ws::WsShutdownGuard)> {
    let wake = crate::ws::WsWakeSender::Disconnect(Arc::new(stream.socket().try_clone().ok()?));
    let revocation = crate::ws::WsRevocation::register(&state.ws_revocations, principal.to_owned());
    revocation.set_wake(wake.clone());
    let guard = crate::ws::WsShutdownGuard::register(Some(&state.ws_wakers), wake);
    // Close the race between ticket consumption and installing the wake handles.
    if shutdown.load(Ordering::SeqCst)
        || revocation.is_revoked()
        || !state.auth.as_ref()?.session_exists(principal)
    {
        return None;
    }
    Some((revocation, guard))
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
    if request.headers.iter().any(|(name, value)| {
        name == "x-poracode-relay-request" && !secret_matches(value, &state.relay_hop)
    }) {
        return Some(Dispatch::Respond(Response::error(403, "forbidden")));
    }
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
            if request
                .query
                .iter()
                .filter(|(k, _)| k == "parentTicket")
                .count()
                != 1
            {
                return Some(Dispatch::Respond(Response::error(
                    401,
                    "invalid_websocket_ticket",
                )));
            }
            let session = match crate::environment_proxy::authenticate_env_ws_upgrade(
                state.auth.as_deref(),
                &target.environment_id,
                request.query_param("parentTicket"),
            ) {
                Ok(session) => session,
                Err((status, code, msg)) => {
                    return Some(Dispatch::Respond(Response::error_with_message(
                        status, code, msg,
                    )));
                }
            };
            return Some(Dispatch::EnvProxyUpgrade {
                session_id: session.session_id,

                target,
                base_dir,
                key,
                reservation,
            });
        }
        Ok(None) => {}
    }

    let route_path = normalized_path(request.path.as_str());
    if let Some((thread_id, session_id, channel)) =
        crate::device_workspace::parse_preview_ws_route(route_path)
    {
        let key = match validate_ws_upgrade_headers(request) {
            Ok(k) => k,
            Err(resp) => return Some(Dispatch::Respond(resp)),
        };
        let Some(device) = request
            .query_param("device")
            .filter(|id| !id.is_empty() && request.query.len() == 2)
        else {
            return Some(Dispatch::Respond(Response::error(
                401,
                "invalid_device_preview_ticket",
            )));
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
            channel,
            device,
            state.auth.as_deref(),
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
            key,
            reservation,
        });
    }

    None
}

fn ws_dispatch(request: &Request, peer: SocketAddr, state: &ServerState) -> Dispatch {
    if request
        .header("x-poracode-relay-request")
        .is_some_and(|marker| !secret_matches(marker, &state.relay_hop))
    {
        return Dispatch::Respond(Response::error(403, "forbidden"));
    }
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
    let revocation = crate::ws::WsRevocation::register(&state.ws_revocations, session_id.clone());
    // A revocation racing the handshake may have flipped latches before this
    // one existed; re-checking the store after registration closes that window.
    if !auth.session_exists(&session_id) {
        crate::ws::revoke_ws_session(&state.ws_revocations, &session_id);
    }
    let desktop_internal =
        request.query_param("desktopInternal") == Some("1") && is_direct_loopback(request, peer);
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
    // A bare ticket always resumes the public snapshot sequence, even on
    // loopback. Only a local operator can explicitly request raw mutations.
    let local_admin = request.header("x-poracode-local-events") == Some("v1")
        && is_direct_loopback(request, peer)
        && request.header("origin").is_none()
        && crate::auth::OPERATOR_SCOPES
            .iter()
            .all(|scope| scopes.contains(*scope))
        && [
            "desktopInternal",
            "eventEpoch",
            "catalogChanges",
            "threadItemInterests",
            "notices",
            "crossHostReadRelay",
        ]
        .iter()
        .all(|key| request.query_param(key).is_none());
    let declared_epoch = if strict_epoch {
        raw_declared_epoch
    } else {
        state
            .events
            .claim_stream_epoch(&session_id, raw_declared_epoch, !local_admin)
    };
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
            local_admin,
            relay_nonce: request
                .query_param("crossHostReadRelay")
                .and_then(|v| v.strip_prefix("v1."))
                .filter(|s| crate::cross_host::valid_nonce(s))
                .map(str::to_owned),
            session_live: Some(Arc::new({
                let auth = Arc::clone(auth);
                move || auth.session_exists(&session_id)
            })),
            heartbeat_interval: None,
            native_request: state.native_requests.clone().map(|mgr| {
                Arc::new(move |op: &str, body| {
                    mgr.request_operation(op, body).map_err(|e| e.to_string())
                }) as crate::ws::NativeRequest
            }),
            computer_use: state.computer_use.clone(),
            desktop_internal,
            notices_capable: request.query_param("notices") == Some("v1"),
            notice_db: state.db.clone(),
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
    // The presence of a hop marker only restricts privileges. Only a
    // matching per-listener secret authorizes a forwarded rate-limit key.
    let relayed = is_relay_hop(request, peer, state);
    let binding = state.relay_binding.as_ref().filter(|_| relayed);
    let client_key = if relayed {
        request
            .header("x-forwarded-for")
            .unwrap_or("relay:legacy")
            .to_owned()
    } else if peer.ip().is_loopback() {
        "direct:loopback".to_owned()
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
    let grant = match body.get("grantType").and_then(Value::as_str) {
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
            auth.exchange_pairing(&credential, scopes.as_deref(), client)
        }
        Some("refresh_token") => {
            let refresh = text("refreshToken")
                .or_else(|| text("refresh_token"))
                .unwrap_or_default();
            let raw = binding.and_then(|binding| binding.unbind(&refresh));
            auth.refresh(raw.as_deref().unwrap_or(&refresh))
        }
        _ => return Response::error(400, "unsupported_grant_type"),
    };
    let mut result = match grant {
        Ok(result) => result,
        Err(error) => return Response::from_auth(error),
    };
    // Bind before serialization so buffered and streaming responses agree.
    if let Some(binding) = binding {
        for key in ["accessToken", "refreshToken"] {
            let Some(bound) = result[key]
                .as_str()
                .and_then(|token| binding.bind(token).ok())
            else {
                return Response::error(500, "relay_binding_failed");
            };
            result[key] = Value::String(bound);
        }
    }
    Response::json(200, result)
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
    if !is_direct_loopback(request, peer) {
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
fn environment_bearer(header: &str) -> Option<&str> {
    let (scheme, token) = header.trim().split_once(char::is_whitespace)?;
    let token = token.trim();
    (scheme.eq_ignore_ascii_case("bearer")
        && !token.is_empty()
        && !token.chars().any(char::is_whitespace))
    .then_some(token)
}

fn environment_media_dispatch(request: &Request, state: &ServerState) -> Option<Dispatch> {
    let target = crate::environment_proxy::parse_proxy_target(&request.raw_target).ok()??;
    if !url::form_urlencoded::parse(target.raw_query.as_bytes())
        .any(|(key, _)| key == "parentMediaTicket")
    {
        return None;
    }
    let Some(base_dir) = state.base_dir.as_deref() else {
        return Some(Dispatch::Respond(Response::error(
            503,
            "environment_management_unavailable",
        )));
    };
    let Some(auth) = state.auth.as_ref() else {
        return Some(Dispatch::Respond(Response::error(
            503,
            "auth_not_configured",
        )));
    };
    let Some(identity) = crate::environment_proxy::target_identity(
        base_dir,
        &state.environments,
        &target.environment_id,
    ) else {
        return Some(Dispatch::Respond(Response::error(
            503,
            "environment_disconnected",
        )));
    };
    let grant = match environment_media_grants::authorize_query(
        &state.environments.media,
        &target.raw_query,
        &request.method,
        &target.raw_child_path,
        &target.environment_id,
        &identity,
        auth,
        environment_media_grants::now_ms(),
    ) {
        Some(Ok(grant)) => grant,
        Some(Err(error)) => {
            return Some(Dispatch::Respond(environment_parent_error(
                Response::from_auth(error),
            )));
        }
        None => {
            return Some(Dispatch::Respond(Response::error(
                401,
                "invalid_media_ticket",
            )));
        }
    };
    let hold = grant.hold();
    let deadline_ms = if grant.attachment {
        grant.hard_expires_ms
    } else {
        grant.expires_ms
    };
    Some(Dispatch::EnvMediaHttp {
        base_dir: base_dir.to_path_buf(),
        target,
        identity,
        lifetime: grant.lifetime,
        deadline_ms,
        hold,
    })
}

fn environment_parent_error(mut response: Response) -> Response {
    if matches!(response.status, 401 | 403) {
        response.headers.push((
            "x-poracode-environment-auth-authority".to_owned(),
            "parent".to_owned(),
        ));
    }
    response
}

fn require_environment_parent<'a>(
    request: &'a Request,
    state: &ServerState,
) -> Result<Option<&'a str>, Response> {
    let parent_headers: Vec<_> = request
        .headers
        .iter()
        .filter(|(name, _)| name == "x-poracode-environment-authorization")
        .map(|(_, value)| value.as_str())
        .collect();
    let child_headers: Vec<_> = request
        .headers
        .iter()
        .filter(|(name, _)| name == "authorization")
        .map(|(_, value)| value.as_str())
        .collect();
    if parent_headers.len() > 1 || child_headers.len() > 1 {
        return Err(Response::error(401, "invalid_environment_authorization"));
    }
    let parent = parent_headers
        .first()
        .and_then(|header| environment_bearer(header))
        .ok_or_else(|| Response::error(401, "missing_environment_authorization"))?;
    let Some(auth) = state.auth.as_ref() else {
        return Err(Response::error(503, "auth_not_configured"));
    };
    auth.authenticate(parent, crate::http_v3::ENV_USE)
        .map_err(Response::from_auth)?;
    let child = child_headers.first().copied();
    if child.is_some_and(|header| header.contains(parent)) {
        return Err(Response::error(401, "invalid_environment_authorization"));
    }
    Ok(child)
}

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
            | ("GET", ["api", "threads", _, "history", "item", _])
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
            let Some(base_dir) = state.base_dir.as_deref() else {
                return Response::error_with_message(
                    503,
                    "environment_management_unavailable",
                    "Server-owned environments are not available on this host.",
                );
            };
            let media_query = url::form_urlencoded::parse(target.raw_query.as_bytes())
                .any(|(key, _)| key == "parentMediaTicket");
            let (child_authorization, media_identity) = if media_query {
                let Some(auth) = state.auth.as_ref() else {
                    return Response::error(503, "auth_not_configured");
                };
                let Some(identity) = crate::environment_proxy::target_identity(
                    base_dir,
                    &state.environments,
                    &target.environment_id,
                ) else {
                    return Response::error(503, "environment_disconnected");
                };
                match environment_media_grants::authorize_query(
                    &state.environments.media,
                    &target.raw_query,
                    method,
                    &target.raw_child_path,
                    &target.environment_id,
                    &identity,
                    auth,
                    environment_media_grants::now_ms(),
                ) {
                    Some(Ok(_)) => (None, Some(identity)),
                    Some(Err(error)) => {
                        return environment_parent_error(Response::from_auth(error));
                    }
                    None => return Response::error(401, "invalid_media_ticket"),
                }
            } else {
                match require_environment_parent(request, state) {
                    Ok(child) => (child, None),
                    Err(response) => return environment_parent_error(response),
                }
            };
            return crate::environment_proxy::proxy_http_request(
                base_dir,
                Some(&state.environments),
                &target,
                method,
                &request.headers,
                request.body.clone(),
                child_authorization,
                media_identity.as_ref(),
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
            is_direct_loopback(request, peer),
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
    // their live events under the writer lock. Project rows require
    // `projects:manage`; every other one requires `session:operate`.
    match (method, segments.as_slice()) {
        ("PUT", ["api", "v1", "projects", project_id, "notes"]) => {
            return match require_api_scopes(request, state, &["session:operate"]) {
                Ok(()) => put_v1_project_notes(request, state, db, project_id),
                Err(response) => response,
            };
        }
        ("POST", ["api", "v1", "projects"]) => {
            return match require_api_scopes(request, state, &["projects:manage"]) {
                Ok(()) => post_v1_project(request, state, db),
                Err(response) => response,
            };
        }
        ("DELETE", ["api", "v1", "projects", project_id]) => {
            return match require_api_scopes(request, state, &["projects:manage"]) {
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
    // Native-only aliases have no notice field. Never return an apparently
    // complete page when the canonical routes require gap recovery.
    if let (
        "GET",
        ["api", "threads", id, "items"]
        | ["api", "threads", id, "history", "turns"]
        | ["api", "threads", id, "history", "item", _],
    ) = (method, segments.as_slice())
    {
        if let Some(native) = &state.native_supervisor {
            native.flush_runtime_events(id);
        }
        if let Err(resp) = crate::http_v3::threads::check_runtime_notice_gate(db, id, false) {
            return resp.into();
        }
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

        ("GET", ["api", "threads", thread_id, "items"]) => match db.thread_items(thread_id) {
            Ok(Some(value)) => Ok(value),
            Ok(None) => return Response::error(404, "thread_not_found"),
            Err(error) => Err(error),
        },
        ("GET", ["api", "threads", thread_id, "history", "item", item_id]) => {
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
                is_direct_loopback(request, peer),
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
    if crate::http_v3::has_untrusted_launch_overrides(method, &payload) {
        return Response::error_with_message(
            400,
            "invalid_request",
            "Process launch overrides are not allowed.",
        );
    }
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
        &crate::settings_authority::remote_settings_patch(&patch),
        expected,
        true,
        true,
    ) {
        Ok((merged, version)) => {
            let redacted = crate::app_controls::redact_shared_settings(&merged);
            Response::json(
                200,
                json!({
                    "settings": redacted,
                    "sharedSettings": redacted,
                    "version": version,
                    "settingsVersion": version,
                }),
            )
        }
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
        Err(crate::settings_authority::CompatSettingsWriteError::Invalid(message)) => {
            Response::error_with_message(400, "invalid_settings", &message)
        }
        Err(crate::settings_authority::CompatSettingsWriteError::Failure {
            status,
            code,
            message,
        }) => Response::error_with_message(status, code, message),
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
        Err(_) => {
            Response::error_with_message(500, "database_error", "The host database write failed.")
        }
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
            Err(_) => Response::error_with_message(
                500,
                "database_error",
                "The host database write failed.",
            ),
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
        Err(_) => {
            Response::error_with_message(500, "database_error", "The host database write failed.")
        }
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
            file: None,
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

    #[test]
    fn relay_requests_never_receive_direct_loopback_privileges() {
        let peer: SocketAddr = "127.0.0.1:12345".parse().expect("peer");
        let mut request = v1_request("GET", "/ws", "token");
        assert!(is_direct_loopback(&request, peer));
        request
            .headers
            .push(("x-poracode-relay-request".into(), "1".into()));
        assert!(!is_direct_loopback(&request, peer));
        assert!(
            matches!(ws_dispatch(&request, peer, &state()), Dispatch::Respond(response) if response.status == 403)
        );
        request.headers.pop();
        let remote: SocketAddr = "192.0.2.1:12345".parse().expect("peer");
        assert!(!is_direct_loopback(&request, remote));
    }
    fn state() -> ServerState {
        ServerState::new("owner-gen".to_owned(), json!({}))
    }

    #[test]
    fn project_notes_storage_failures_are_sanitized() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("state.sqlite");
        let db = EmbeddedDb::open(&path).expect("open db");
        db.execute_op(
            "upsert_project",
            &json!({"project":{"id":"p1","name":"P","location":{"kind":"posix","path":"/tmp/p1"},"createdAt":"2026-01-01T00:00:00.000Z"},"sortOrder":0}),
        ).expect("project");
        let external = rusqlite::Connection::open(path).expect("external db");
        external.execute_batch(
            "CREATE TRIGGER deny_notes BEFORE INSERT ON project_notes BEGIN SELECT RAISE(ABORT, 'private storage detail'); END;"
        ).expect("deny notes");
        let state = state();
        for (path, body, guarded) in [
            (
                "/api/projects/p1/notes",
                json!({"replacement":{"doc":"text","todos":[]}}),
                true,
            ),
            (
                "/api/v1/projects/p1/notes",
                json!({"replacement":{"doc":"text","todos":[]}}),
                true,
            ),
            (
                "/api/v1/projects/p1/notes",
                json!({"doc":"text","todos":[]}),
                false,
            ),
        ] {
            let request = request_with_body("PUT", path, "", body);
            let response = if path.starts_with("/api/v1/") {
                put_v1_project_notes(&request, &state, &db, "p1")
            } else {
                put_project_notes(&request, &state, &db, "p1")
            };
            assert_eq!(response.status, 500);
            let body: Value = serde_json::from_slice(&response.body).expect("response");
            assert_eq!(body["error"]["code"], "database_error");
            assert!(!body.to_string().contains("private storage detail"));
            let missing = if guarded {
                put_project_notes(&request, &state, &db, "missing")
            } else {
                put_v1_project_notes(&request, &state, &db, "missing")
            };
            assert_eq!(missing.status, 404);
        }
        let invalid = request_with_body("PUT", "/api/projects/p1/notes", "", json!({}));
        assert_eq!(put_project_notes(&invalid, &state, &db, "p1").status, 400);
        assert_eq!(
            put_v1_project_notes(&invalid, &state, &db, "p1").status,
            400
        );
        assert_eq!(state.events.current_seq(), 0);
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
            body: hyper::body::Bytes::from_static(b"{}"),
        }
    }

    fn request_with_body(method: &str, path: &str, access: &str, body: Value) -> Request {
        Request {
            method: method.to_owned(),
            raw_target: path.to_owned(),
            path: path.to_owned(),
            query: Vec::new(),
            headers: vec![("authorization".to_owned(), format!("Bearer {access}"))],
            body: body.to_string().into_bytes().into(),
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
            body: hyper::body::Bytes::from_static(b"{}"),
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
            body: body.into(),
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
    fn v1_project_writes_require_the_project_scope() {
        let dir = tempfile::tempdir().expect("tempdir");
        let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
        let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
        let scopes = ["session:read".to_owned(), "session:operate".to_owned()];
        let grant = auth
            .exchange_pairing(&pairing, Some(&scopes), None)
            .expect("exchange");
        let access = grant["accessToken"].as_str().expect("access").to_owned();
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
        let state = ServerState::new("owner-gen".to_owned(), json!({}))
            .with_db(db)
            .with_auth(auth);
        for (method, path) in [
            ("POST", "/api/v1/projects"),
            ("DELETE", "/api/v1/projects/p1"),
        ] {
            let response = api_dispatch(&v1_request(method, path, &access), &state);
            assert_eq!(response.status, 403, "{method} {path}");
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
            body: hyper::body::Bytes::new(),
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
    fn plain_loopback_sockets_use_the_public_snapshot_stream_even_for_operators() {
        let (state, auth, access) = state_with_auth();
        for (local, origin, expected) in [
            (false, false, false),
            (true, false, true),
            (true, true, false),
        ] {
            let (ticket, _) = auth
                .issue_ws_ticket(&access)
                .expect("issue WebSocket ticket");
            let mut request = ws_request(&ticket, &[]);
            if local {
                request
                    .headers
                    .push(("x-poracode-local-events".into(), "v1".into()));
            }
            if origin {
                request
                    .headers
                    .push(("origin".into(), "http://localhost".into()));
            }
            let Dispatch::Upgrade { options, .. } = dispatch_ws(&state, &request) else {
                panic!("upgrade");
            };
            assert_eq!(options.local_admin, expected);
        }
    }

    #[test]
    fn relay_upgrade_accepts_only_the_declared_version_and_uuid_v4() {
        let (state, auth, access) = state_with_auth();
        let nonce = "00000000-0000-4000-8000-000000000001";
        for (param, expected) in [
            (format!("v1.{nonce}"), Some(nonce)),
            (format!("v2.{nonce}"), None),
            ("v1.invalid".into(), None),
            ("v1.00000000-0000-1000-8000-000000000001".into(), None),
        ] {
            let (ticket, _) = auth
                .issue_ws_ticket(&access)
                .expect("issue WebSocket ticket");
            let mut request = ws_request(&ticket, &[]);
            request.query.push(("crossHostReadRelay".into(), param));
            let Dispatch::Upgrade { options, .. } = dispatch_ws(&state, &request) else {
                panic!("upgrade")
            };
            assert_eq!(options.relay_nonce.as_deref(), expected);
            assert!(!options.local_admin);
        }
    }

    #[test]
    fn relayed_upgrade_requires_the_host_hop_and_a_single_use_remote_ticket() {
        let (state, auth, access) = state_with_auth();
        let (ticket, _) = auth.issue_ws_ticket(&access).expect("ticket");
        let mut request = ws_request(&ticket, &[]);
        request.query.push(("desktopInternal".into(), "1".into()));
        request.query.push(("lastDesktopSeq".into(), "30".into()));
        request
            .headers
            .push(("x-poracode-relay-request".into(), "forged".into()));
        assert!(
            matches!(dispatch_ws(&state, &request), Dispatch::Respond(response) if response.status == 403)
        );
        request.headers.pop();
        request
            .headers
            .push(("x-poracode-relay-request".into(), state.relay_hop.clone()));
        assert!(
            matches!(dispatch_ws(&state, &request), Dispatch::Upgrade { options, last_desktop_seq: None, .. } if !options.desktop_internal)
        );
        assert!(
            matches!(dispatch_ws(&state, &request), Dispatch::Respond(response) if response.status == 401)
        );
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
            read_request_head(&mut Connection::from(stream), deadline, None)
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
    fn dropping_an_unstarted_http_worker_releases_its_permit() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let slots = Arc::new(HandlerSlots::new(&listener).expect("slots"));
        let shutdown = AtomicBool::new(false);
        let permit = slots.acquire(&shutdown).expect("available capacity");
        let worker = move || drop(permit);
        assert_eq!(*slots.active.lock().expect("active"), 1);
        drop(worker);
        assert_eq!(*slots.active.lock().expect("active"), 0);
        shutdown.store(true, Ordering::Release);
        assert!(slots.acquire(&shutdown).is_none());
    }

    #[test]
    fn bounded_catalog_responses_reuse_only_fully_buffered_json() {
        use crate::http_v3::session::map_catalog_read_result;

        let shell = json!({"jsonPrefix": "{\"projects\":[]", "contentHash": "abc"});
        for result in [
            map_catalog_read_result(shell.clone(), true, None),
            map_catalog_read_result(shell, true, Some("\"abc\"")),
            map_catalog_read_result(json!("{\"projects\":[]}"), false, None),
        ] {
            let mut response = Response::from(result);
            assert_eq!(response.content_length, Some(response.body.len()));
            assert!(response.reusable_body());
            response.content_length = Some(response.body.len() + 1);
            assert!(!response.reusable_body());
        }
        assert!(!Response::attachment("image/png", vec![0]).reusable_body());
    }

    #[test]
    fn shutdown_closes_partial_requests_and_idle_keepalive() {
        let state = ServerState::new("shutdown-test".to_owned(), json!({"ok": true}));
        let server = HttpServer::bind("127.0.0.1", 0, state).expect("bind");
        let addr = server.local_addr().expect("address");
        let shutdown = Arc::new(AtomicBool::new(false));
        let signal = Arc::new(crate::shutdown::ShutdownSignal::new());
        let server_shutdown = Arc::clone(&shutdown);
        let server_signal = Arc::clone(&signal);
        let worker = std::thread::spawn(move || {
            server.serve_with_signal(&server_shutdown, &server_signal);
        });

        let mut partial = TcpStream::connect(addr).expect("connect partial");
        partial
            .write_all(b"POST /api HTTP/1.1\r\nHost: localhost\r\nContent-Length: 32\r\n\r\nshort")
            .expect("send partial body");
        let mut idle = TcpStream::connect(addr).expect("connect idle");
        idle.set_read_timeout(Some(Duration::from_secs(3)))
            .expect("timeout");
        idle.write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .expect("send health request");
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            let mut byte = [0];
            idle.read_exact(&mut byte).expect("response head");
            head.push(byte[0]);
        }
        let head = String::from_utf8(head).expect("response UTF-8");
        assert!(head.starts_with("HTTP/1.1 200"));
        assert!(
            head.to_ascii_lowercase()
                .contains("connection: keep-alive\r\n")
        );
        let mut body = [0; 11];
        idle.read_exact(&mut body).expect("health body");
        assert_eq!(&body, b"{\"ok\":true}");

        shutdown.store(true, Ordering::Release);
        signal.trigger();
        for stream in [&mut partial, &mut idle] {
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .expect("timeout");
            let mut byte = [0];
            match stream.read(&mut byte) {
                Ok(0) => {}
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionAborted
                    ) => {}
                result => panic!("connection must close promptly on shutdown: {result:?}"),
            }
        }
        worker.join().expect("server shutdown");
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
    fn ambiguous_request_framing_is_rejected_before_dispatch() {
        for head in [
            "POST / HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n",
            "POST / HTTP/1.1\r\nContent-Length: 1\r\nContent-Length: 1\r\n\r\n",
            "POST / HTTP/1.1\r\nContent-Length: 1, 2\r\n\r\n",
            "POST / HTTP/1.1\r\nContent-Length: +1\r\n\r\n",
            "GET / HTTP/1.1\r\nHost: one\r\nHost: two\r\n\r\n",
            "GET / HTTP/1.1\r\nHost : localhost\r\n\r\n",
            "GET / HTTP/1.1\r\nHost: localhost\r\n folded\r\n\r\n",
            "GET / HTTP/1.1\r\nHost: localhost\nInjected: value\r\n\r\n",
        ] {
            assert!(
                matches!(
                    read_from_peer(head.as_bytes(), Duration::from_secs(2), false),
                    HeadRead::Malformed
                ),
                "{head:?}"
            );
        }
    }

    #[test]
    fn reuse_requires_http11_origin_form_and_safe_connection_headers() {
        for head in [
            "GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n",
            "POST /api HTTP/1.1\r\nHost: [::1]:8080\r\nConnection: keep-alive\r\nContent-Length: 2\r\n\r\n",
        ] {
            assert!(
                matches!(request_framing(head.as_bytes()), Some((_, true))),
                "{head:?}"
            );
        }
        for head in [
            "GET / HTTP/1.0\r\nHost: localhost\r\n\r\n",
            "GET / HTTP/1.1\r\n\r\n",
            "GET http://localhost/ HTTP/1.1\r\nHost: localhost\r\n\r\n",
            "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive, close\r\n\r\n",
            "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
            "GET / HTTP/1.1\r\nHost: localhost:bad\r\n\r\n",
            "GET / HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n",
        ] {
            assert!(
                !matches!(request_framing(head.as_bytes()), Some((_, true))),
                "{head:?}"
            );
        }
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
            read_request_head(
                &mut Connection::from(stream),
                Duration::from_millis(150),
                None,
            )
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
    fn relay_binding_protects_pairing_refresh_and_ticket_exchange() {
        let dir = tempfile::tempdir().expect("temporary auth directory");
        let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
        let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
        let state = state().with_auth(auth).with_relay_binding(Some(
            crate::relay_binding::RelayBinding::new("server", "fixture").expect("create binding"),
        ));
        let send = |path: &str, body: Value, token: &str, hop: Option<&str>| {
            let mut request = request_with_body("POST", path, token, body);
            if let Some(marker) = hop {
                request
                    .headers
                    .push(("x-poracode-relay-request".into(), marker.into()));
            }
            let Dispatch::Respond(response) = dispatch(&request, loopback_peer(), &state) else {
                panic!("expected response");
            };
            response
        };
        let hop = Some(state.relay_hop.as_str());
        let response = send(
            "/oauth/token/",
            json!({"grantType":"pairing-token","credential":pairing}),
            "",
            hop,
        );
        assert_eq!(response.status, 200);
        let grant: Value = serde_json::from_slice(&response.body).expect("pairing grant");
        let access = grant["accessToken"].as_str().expect("access token");
        let refresh = grant["refreshToken"].as_str().expect("refresh token");
        assert!(access.starts_with("lcb1_") && refresh.starts_with("lcb1_"));
        let ticket = "/api/auth/websocket-ticket";
        assert_eq!(send(ticket, json!({}), access, None).status, 401);
        assert_eq!(send(ticket, json!({}), access, Some("forged")).status, 403);
        assert_eq!(send(ticket, json!({}), access, hop).status, 200);
        let rotate = json!({"grantType":"refresh_token","refresh_token":refresh});
        assert_eq!(send("/oauth/token", rotate.clone(), "", None).status, 401);
        let response = send("/oauth/token", rotate, "", hop);
        assert_eq!(response.status, 200);
        let rotated: Value = serde_json::from_slice(&response.body).expect("rotation grant");
        for key in ["accessToken", "refreshToken"] {
            assert!(
                rotated[key]
                    .as_str()
                    .expect("rotated token")
                    .starts_with("lcb1_")
            );
        }
        assert_eq!(
            send(
                ticket,
                json!({}),
                rotated["accessToken"]
                    .as_str()
                    .expect("rotated access token"),
                hop
            )
            .status,
            200
        );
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
            body: hyper::body::Bytes::new(),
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
            body: hyper::body::Bytes::from_static(br#"{"command":{"action":"upsert","project":{"id":"p1","name":"P1","location":{"kind":"posix","path":"/tmp/p1"}}}}"#),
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
                .push(("x-poracode-relay-request".into(), state.relay_hop.clone()));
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
            .push(("x-poracode-relay-request".into(), state.relay_hop.clone()));
        blocked_req
            .headers
            .push(("x-forwarded-for".to_owned(), "relay:visitor-1".to_owned()));
        let blocked_resp = match dispatch(&blocked_req, loopback_peer(), &state) {
            Dispatch::Respond(r) => r,
            _ => Response::error(500, "unexpected_upgrade"),
        };
        assert_eq!(blocked_resp.status, 429, "{}", body_text(&blocked_resp));
        assert_eq!(error_code(&blocked_resp), "rate_limited");
        for (marker, identity) in [
            (state.relay_hop.as_str(), "relay:visitor-2"),
            ("forged", "relay:visitor-1"),
        ] {
            let mut other = request_with_body(
                "POST",
                "/oauth/token",
                "",
                json!({
                    "grantType": "pairing-token", "credential": "invalid",
                }),
            );
            other
                .headers
                .push(("x-poracode-relay-request".into(), marker.into()));
            other
                .headers
                .push(("x-forwarded-for".into(), identity.into()));
            assert_eq!(oauth_token(&other, loopback_peer(), &state).status, 401);
        }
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
            body: hyper::body::Bytes::new(),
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
            body: hyper::body::Bytes::new(),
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
            body: hyper::body::Bytes::new(),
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
            body: hyper::body::Bytes::new(),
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
            body: hyper::body::Bytes::new(),
        };
        let Dispatch::Respond(null_resp) = dispatch(&null_req, loopback_peer(), &state) else {
            panic!("unexpected upgrade");
        };
        assert_eq!(null_resp.status, 403);
        assert_eq!(error_code(&null_resp), "origin_not_allowed");
    }

    #[test]
    fn desktop_lan_requires_authentication() {
        let state = ServerState::new("test".to_owned(), json!({})).with_host_mode("desktop");
        let result = HttpServer::bind_desktop_remote_access("127.0.0.1", 0, state, None);
        assert_eq!(
            result
                .err()
                .expect("must reject missing desktop auth")
                .kind(),
            std::io::ErrorKind::PermissionDenied
        );
    }

    #[test]
    fn plaintext_bind_requires_lan_acknowledgement() {
        for host in [
            "localhost",
            "127.0.0.2",
            "::1",
            "[::1]",
            "100.64.0.1",
            "100.127.255.254",
        ] {
            assert!(plaintext_bind_host(host, false).is_ok(), "{host}");
        }
        for host in [
            "0.0.0.0",
            "::",
            "192.168.1.1",
            "100.63.255.255",
            "100.128.0.1",
            "127.example.org",
            "example.org",
        ] {
            assert!(plaintext_bind_host(host, false).is_err(), "{host}");
            assert!(plaintext_bind_host(host, true).is_ok(), "{host}");
        }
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
            body: hyper::body::Bytes::new(),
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
            body: hyper::body::Bytes::new(),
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
            body: hyper::body::Bytes::new(),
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
            body: hyper::body::Bytes::new(),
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
            body: hyper::body::Bytes::new(),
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

        // Seed an MCP server secret and verify both legacy settings responses redact it.
        crate::settings_authority::write_compat_settings_patch(
            Some(&settings),
            Some(&db),
            &events,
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
            true,
            false,
        )
        .expect("seed settings");

        let legacy_req = Request {
            method: "GET".to_owned(),
            raw_target: "/api/settings".to_owned(),
            path: "/api/settings".to_owned(),
            query: Vec::new(),
            headers: vec![("authorization".to_owned(), format!("Bearer {token}"))],
            body: hyper::body::Bytes::new(),
        };
        let Dispatch::Respond(legacy_resp) = dispatch(&legacy_req, loopback_peer(), &state) else {
            panic!("expected legacy settings response");
        };
        assert_eq!(legacy_resp.status, 200);
        let raw = String::from_utf8_lossy(&legacy_resp.body);
        assert!(!raw.contains("super-secret-token"));
        let put = Request {
            method: "PUT".to_owned(),
            body: hyper::body::Bytes::from_static(br#"{"themeMode":"dark"}"#),
            ..legacy_req
        };
        let response = put_settings(&put, &state, &db);
        assert_eq!(response.status, 200);
        assert!(!String::from_utf8_lossy(&response.body).contains("super-secret-token"));
        assert!(settings.read_full().expect("settings").settings["mcpServers"][0]["transport"]["headers"]["Authorization"].is_string());
    }

    #[test]
    fn environment_parent_authorization_is_separate_and_never_forwarded() {
        let dir = tempfile::tempdir().expect("tempdir");
        let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
        let (pairing, _, _) = auth.mint_pairing().expect("mint");
        let access = auth
            .exchange_pairing(&pairing, None, None)
            .expect("exchange")["accessToken"]
            .as_str()
            .expect("access token")
            .to_owned();
        let state = ServerState::new("gen-env-auth".to_owned(), json!({}))
            .with_auth(auth)
            .with_base_dir(dir.path().to_path_buf());
        let request = |headers: &str| {
            parse_request(
                format!("GET /api/environments/env-1/proxy/api/snapshot HTTP/1.1\r\nHost: localhost\r\n{headers}\r\n").as_bytes(),
                Vec::new(),
            )
        };
        let explicit = request(&format!(
            "X-Poracode-Environment-Authorization: bEaReR {access}\r\nAuthorization: Bearer child-token\r\n"
        ));
        assert_eq!(
            require_environment_parent(&explicit, &state).ok().flatten(),
            Some("Bearer child-token")
        );
        let parent_only = request(&format!(
            "X-Poracode-Environment-Authorization: Bearer {access}\r\n"
        ));
        assert!(matches!(
            require_environment_parent(&parent_only, &state),
            Ok(None)
        ));
        let legacy = request(&format!("Authorization: Bearer {access}\r\n"));
        let Dispatch::Respond(denied) = dispatch(&legacy, loopback_peer(), &state) else {
            panic!("expected missing parent credential");
        };
        assert_eq!(denied.status, 401);
        assert_eq!(error_code(&denied), "missing_environment_authorization");
        for headers in [
            format!("X-Poracode-Environment-Authorization: Bearer {access}\r\nAuthorization: Bearer {access}\r\n"),
            format!("X-Poracode-Environment-Authorization: Bearer {access}\r\nX-Poracode-Environment-Authorization: Bearer {access}\r\n"),
            format!("X-Poracode-Environment-Authorization: Bearer {access}\r\nAuthorization: Bearer a\r\nAuthorization: Bearer b\r\n"),
            "X-Poracode-Environment-Authorization: Bearer invalid\r\nAuthorization: Bearer child-token\r\n".to_owned(),
            "Authorization: Bearer invalid\r\n".to_owned(),
        ] {
            assert!(require_environment_parent(&request(&headers), &state).is_err());
        }
        let outside = parse_request(
            b"GET /api/snapshot HTTP/1.1\r\nHost: localhost\r\nX-Poracode-Environment-Authorization: Bearer invalid\r\n\r\n",
            Vec::new(),
        );
        assert!(
            matches!(dispatch(&outside, loopback_peer(), &state), Dispatch::Respond(response) if response.status == 403)
        );
    }

    #[test]
    fn legacy_environment_proxy_rejects_http_and_ws_without_dialing() {
        use std::io::{Read as _, Write as _};
        use std::net::{Shutdown, TcpListener, TcpStream};
        use std::sync::atomic::{AtomicBool, Ordering};

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind upstream");
        let up_addr = listener.local_addr().expect("addr");
        listener
            .set_nonblocking(true)
            .expect("nonblocking upstream");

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
        assert_eq!(create_resp.status, 400, "{}", body_text(&create_resp));
        std::fs::write(
            dir.path().join("remote-environments.json"),
            serde_json::to_vec(&json!({
                "formatVersion": 1,
                "environments": {"env-e2e": {
                    "id": "env-e2e", "baseUrl": format!("http://{up_addr}"), "childToken": "child-tok",
                }}
            })).expect("encode host endpoint"),
        ).expect("stage host endpoint");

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

        // A stored endpoint is not proof of a live verified SSH connection.
        let put_req = parse_request(
            format!(
                "PUT /api/environments/env-e2e/proxy/v1/echo?x=1 HTTP/1.1\r\nHost: localhost\r\nX-Poracode-Environment-Authorization: Bearer {access}\r\n\r\n"
            )
            .as_bytes(),
            Vec::new(),
        );
        let Dispatch::Respond(put_resp) = dispatch(&put_req, loopback_peer(), &state) else {
            panic!("expected proxy response");
        };
        assert_eq!(put_resp.status, 503, "{}", body_text(&put_resp));
        assert_eq!(error_code(&put_resp), "environment_disconnected");
        assert!(!body_text(&put_resp).contains("child-tok"));
        assert_eq!(
            listener.accept().expect_err("no HTTP dial").kind(),
            std::io::ErrorKind::WouldBlock
        );

        // The live WebSocket endpoint must also refuse the stored endpoint.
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
        let session = auth
            .authenticate(&access, crate::http_v3::ENV_USE)
            .expect("environment session");
        let scopes = crate::http_v3::ENV_USE
            .iter()
            .map(|s| s.to_string())
            .collect::<Vec<_>>();
        let (ticket, _) = auth
            .issue_environment_ws_ticket(&access, "env-e2e", &scopes, crate::auth::WS_TICKET_TTL_MS)
            .expect("environment ticket");
        let upgrade_req = format!(
            "GET /api/environments/env-e2e/proxy/ws?ticket=child&parentTicket={ticket}&stream=1 HTTP/1.1\r\nHost: {addr}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
        );
        for malformed in [
            upgrade_req.replace("parentTicket=", "unexpected="),
            upgrade_req.replace("parentTicket=", "parentTicket=bad&parentTicket="),
            upgrade_req.replace(
                "Upgrade: websocket",
                "X-Poracode-Relay-Request: forged\r\nUpgrade: websocket",
            ),
        ] {
            let Dispatch::Respond(response) = dispatch(
                &parse_request(malformed.as_bytes(), Vec::new()),
                loopback_peer(),
                server.state(),
            ) else {
                panic!("invalid upgrade accepted")
            };
            assert!(matches!(response.status, 401 | 403));
        }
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
        assert!(head_str.starts_with("HTTP/1.1 503"), "{head_str}");
        assert!(!head_str.contains("child-tok"));
        assert_eq!(
            listener.accept().expect_err("no WebSocket dial").kind(),
            std::io::ErrorKind::WouldBlock
        );
        assert!(auth.revoke_session(&session.session_id).expect("revoke"));
        let _ = cli.shutdown(Shutdown::Both);
        srv_shutdown.store(true, Ordering::Release);
        srv_signal.trigger();
        let _ = srv_thread.join();
    }
}
