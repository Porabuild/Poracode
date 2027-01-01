//! Native Streamable HTTP `/mcp` ingress and `app-controls` tool router.
//!
//! Replaces the Node `AppControlsMcpIngress` + `StreamableHttpMcpIngress`
//! runtime for `hostd`, providing:
//! - [`SettingsAuthority`]: owner settings read/redaction and guarded patch
//!   updates with `allow_privacy_write = false` so agents can never grant or
//!   revoke `privacy` telemetry consent (or touch secrets / supervisor-managed
//!   keys).
//! - [`AppControlsMcpServer`]: Streamable HTTP `/mcp` JSON-RPC 2.0 handler
//!   (`initialize`, `ping`, `tools/list`, `tools/call`, batches,
//!   `Mcp-Session-Id`) dispatching against [`EmbeddedDb`], [`SettingsAuthority`],
//!   [`EventBus`], and [`SupervisorBridgeClient`].

use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use poracode_supervisor::acp_client::{HttpHeader, McpServer};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::db::{EmbeddedDb, find_forbidden_setting_key};
use crate::events::EventBus;
use crate::supervisor_bridge::SupervisorBridgeClient;

mod agents;
mod desktop;
mod devices;
mod git;
mod git_remote;
mod git_text;
mod handoff;
mod host;
mod mcp_servers;
mod memory;
mod notes;
mod plugins;
mod pr_watches;
mod project_actions;
mod projects;
mod provider_auth;
mod provider_hooks;
mod provider_installation;
mod provider_profiles;
mod provider_settings;
mod repositories;
mod reviews;
mod schedules;
mod search;
mod skills;
mod thread_launch;
mod thread_lifecycle;
mod thread_runtime;
mod threads;
mod transfer;
pub(crate) use thread_launch::{generate_worktree_branch, implicit_base};
pub(crate) use threads::WAIT_MAX_SECONDS as THREAD_WAIT_MAX_SECONDS;
mod workspaces;
mod worktrees;

mod access;
mod annotations;
mod arg_values;
mod args;
mod catalog;
mod catalog_order;
mod checkout;
mod dispatch;
mod experiments;
mod files;
mod hooks;
mod settings;
mod terminals;
mod transport;

pub use access::*;
use arg_values::req_str;
pub use catalog::*;
pub use settings::*;
pub use transport::*;

/// MCP Streamable HTTP protocol version supported by this ingress.
pub const MCP_PROTOCOL_VERSION: &str = "2025-03-26";
/// Redacted sentinel matching `REDACTED_SECRET_VALUE` in `src/shared/secretFormat.ts`.
pub const REDACTED_VALUE: &str = "«redacted»";
/// Maximum `/mcp` request body size (1 MiB).
const MAX_MCP_BODY_BYTES: usize = 1024 * 1024;
/// Maximum `/mcp` request head size (32 KiB).
const MAX_MCP_HEAD_BYTES: usize = 32 * 1024;

/// Where the host keeps its data, and who its clients are.
struct HostRoot {
    base_dir: std::path::PathBuf,
    auth: Arc<crate::auth::AuthStore>,
}

/// Native Streamable HTTP `/mcp` server & `app-controls` tool router.
pub struct AppControlsMcpServer {
    token: String,
    app_version: String,
    db: Arc<EmbeddedDb>,
    events: Arc<EventBus>,
    settings: SettingsAuthority,
    native_supervisor: Option<Weak<crate::native_supervisor::NativeSupervisor>>,
    supervisor_bridge: Option<Arc<SupervisorBridgeClient>>,
    durable: Option<Weak<crate::durable::DurableServices>>,
    oauth_waits: Arc<mcp_servers::OauthWaits>,
    project_actions: project_actions::ProjectActionRuns,
    desktop: Option<desktop::DesktopLink>,
    host: Option<HostRoot>,
    tools: Vec<ToolSpec>,
    tools_by_name: HashMap<&'static str, usize>,
    stop: Arc<AtomicBool>,
    listener_addr: Mutex<Option<SocketAddr>>,
    accept_thread: Mutex<Option<(Arc<crate::shutdown::ListenerStop>, JoinHandle<()>)>>,
    incoming: Mutex<crate::shutdown::IncomingSockets>,
    scopes: Arc<Mutex<AppControlsScopes>>,
    active_waits: AtomicUsize,
    waits: Mutex<HashMap<threads::WaitKey, Arc<AtomicBool>>>,
    session_start: Mutex<()>,
    hook_secret: std::sync::OnceLock<String>,
    hook_sink: std::sync::OnceLock<hooks::HookSink>,
    #[cfg(test)]
    fake_supervisor: Option<FakeSupervisor>,
}

/// Answers supervisor requests in tests.
#[cfg(test)]
type FakeSupervisor = Arc<dyn Fn(&str, Value) -> Result<Value, String> + Send + Sync>;

impl AppControlsMcpServer {
    /// Construct a new `app-controls` MCP router with `allow_privacy_write = false`.
    pub fn new(
        token: String,
        app_version: String,
        db: Arc<EmbeddedDb>,
        events: Arc<EventBus>,
        authority: Arc<crate::settings_authority::SettingsAuthority>,
        supervisor_bridge: Option<Arc<SupervisorBridgeClient>>,
    ) -> Self {
        let scopes = Arc::new(Mutex::new(AppControlsScopes::default()));
        let weak_scopes = Arc::downgrade(&scopes);
        authority.add_commit_listener(Arc::new(move |commit| {
            if let Some(scopes) = weak_scopes.upgrade() {
                apply_app_controls_policy(&scopes, commit.sequence, &commit.settings);
            }
        }));
        if let Ok(snapshot) = authority.read_full() {
            apply_app_controls_policy(
                &scopes,
                snapshot.sequence,
                &Value::Object(snapshot.settings),
            );
        }
        let settings = SettingsAuthority::new(authority, Arc::clone(&events));
        let tools = build_tool_catalog();
        let mut tools_by_name = HashMap::with_capacity(tools.len());
        for (idx, spec) in tools.iter().enumerate() {
            tools_by_name.insert(spec.name, idx);
        }
        Self {
            token,
            app_version,
            db,
            events,
            settings,
            native_supervisor: None,
            supervisor_bridge,
            durable: None,
            oauth_waits: Arc::default(),
            project_actions: Default::default(),
            desktop: None,
            host: None,
            tools,
            tools_by_name,
            stop: Arc::new(AtomicBool::new(false)),
            listener_addr: Mutex::new(None),
            accept_thread: Mutex::new(None),
            incoming: Mutex::new(crate::shutdown::IncomingSockets::default()),
            scopes,
            active_waits: AtomicUsize::new(0),
            waits: Mutex::default(),
            session_start: Mutex::new(()),
            hook_secret: Default::default(),
            hook_sink: Default::default(),
            #[cfg(test)]
            fake_supervisor: None,
        }
    }

    /// Attach the host schedule service the schedule tools command.
    pub fn with_durable(mut self, durable: &Arc<crate::durable::DurableServices>) -> Self {
        self.durable = Some(Arc::downgrade(durable));
        self
    }

    /// Attach the embedded native Rust supervisor (Phase 6a).
    pub fn with_native_supervisor(
        mut self,
        native: Arc<crate::native_supervisor::NativeSupervisor>,
    ) -> Self {
        self.native_supervisor = Some(Arc::downgrade(&native));
        self
    }

    /// Configured bearer token for this ingress instance.
    pub fn token(&self) -> &str {
        &self.token
    }

    /// Bound address if started as an independent HTTP listener.
    pub fn listen_addr(&self) -> Option<SocketAddr> {
        *self.listener_addr.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Bind and start serving `/mcp` on a dedicated loopback/WSL-accessible TCP socket.
    pub fn start(self: &Arc<Self>, bind_host: &str) -> Result<SocketAddr, String> {
        let mut accept_thread = self.accept_thread.lock().unwrap_or_else(|p| p.into_inner());
        if accept_thread.is_some() {
            return Err("mcp ingress is already started".to_owned());
        }
        let listener =
            TcpListener::bind((bind_host, 0)).map_err(|e| format!("mcp ingress bind: {e}"))?;
        let addr = listener
            .local_addr()
            .map_err(|e| format!("mcp ingress local_addr: {e}"))?;
        let listener_stop = crate::shutdown::ListenerStop::new(&listener)
            .map_err(|e| format!("mcp ingress wakeup: {e}"))?;
        let accept_stop = Arc::clone(&listener_stop);
        let incoming = crate::shutdown::IncomingSockets::default();
        let accept_incoming = incoming.clone();
        let was_stopped = self.stop.swap(false, Ordering::SeqCst);
        let server = Arc::clone(self);
        let handle = thread::Builder::new()
            .name("hostd-app-controls-mcp".to_owned())
            .spawn(move || {
                let mut backoff = crate::shutdown::AcceptBackoff::default();
                loop {
                    let stream = match accept_stop.accept(&listener) {
                        Ok(Some((stream, _))) => stream,
                        Ok(None) => break,
                        Err(error) => {
                            let delay = backoff.retry(&error, "app-controls MCP accept");
                            if accept_stop.wait_timeout(delay) {
                                break;
                            }
                            continue;
                        }
                    };
                    let slot = match accept_incoming.track(&stream) {
                        Ok(Some(slot)) => slot,
                        Ok(None) => continue,
                        Err(error) => {
                            if accept_stop
                                .wait_timeout(backoff.retry(&error, "app-controls MCP socket"))
                            {
                                break;
                            }
                            continue;
                        }
                    };
                    let conn_server = Arc::clone(&server);
                    match thread::Builder::new()
                        .name("hostd-mcp-conn".to_owned())
                        .spawn(move || {
                            serve_mcp_connection(&conn_server, stream, &slot);
                        }) {
                        Ok(_) => backoff.reset(),
                        Err(error) => {
                            let delay = backoff.retry(&error, "app-controls MCP worker");
                            if accept_stop.wait_timeout(delay) {
                                break;
                            }
                        }
                    }
                }
            })
            .map_err(|e| {
                self.stop.store(was_stopped, Ordering::SeqCst);
                format!("mcp ingress thread spawn failed: {e}")
            })?;
        *self.incoming.lock().unwrap_or_else(|p| p.into_inner()) = incoming;
        *self.listener_addr.lock().unwrap_or_else(|p| p.into_inner()) = Some(addr);
        *accept_thread = Some((listener_stop, handle));
        Ok(addr)
    }

    /// Stop the standalone listener if started.
    pub fn stop(&self) {
        let _start = self.session_start.lock().unwrap_or_else(|p| p.into_inner());
        let mut accept_thread = self.accept_thread.lock().unwrap_or_else(|p| p.into_inner());
        self.stop.store(true, Ordering::SeqCst);
        let mut scopes = self.scopes.lock().unwrap_or_else(|p| p.into_inner());
        let revoke: Vec<_> = scopes.scopes.values().cloned().collect();
        for scope in &revoke {
            scope.mark_revoked();
        }
        scopes.scopes.clear();
        drop(scopes);
        for scope in revoke {
            scope.revoke();
        }
        self.incoming
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .close_all();
        if let Some((listener_stop, handle)) = accept_thread.take() {
            listener_stop.trigger();
            let _ = handle.join();
        }
        *self.listener_addr.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }
}

impl Drop for AppControlsMcpServer {
    fn drop(&mut self) {
        self.stop();
    }
}

fn now_iso_utc() -> String {
    poracode_hostdb_writer::writer::now_iso()
}

#[cfg(test)]
mod tests;
