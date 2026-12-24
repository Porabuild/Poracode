//! Desktop IPC Protocol & Supervisor Bridge for `poracode-hostd` (Track 5b-A).
//!
//! Provides the versioned `BackendHostProtocol` framed transport over both a
//! loopback TCP listener and duplex FD/pipe streams, all 28 database RPC
//! dispatches, all 46 service/settings RPC dispatches via
//! [`DesktopHostContext`], managed desktop SSH tunnel/host provisioning via
//! [`ManagedSshService`], bidirectional `native-request` correlation,
//! `DesktopHostControlGrant` handshake verification, optional Class 3 sidecar
//! supervision via [`SupervisorLauncher`], and 50 ms coalesced
//! `native-thread-activity` projections.

pub mod db_rpc;
pub mod protocol;
pub mod service_rpc;
pub mod supervisor_launcher;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::Value;

use crate::computer_use::ComputerUseService;
use crate::db::EmbeddedDb;
use crate::desktop_ipc::db_rpc::{DbRpcOptions, MemoryCommandHook, dispatch_db_rpc};
use crate::desktop_ipc::protocol::{
    BackendBrowserEvent, BackendHostInitializePayload, BackendHostOutboundMessage,
    BackendHostRequest, BackendNativeEvent, DesktopHandshakeConfig, DesktopHostControlAck,
    DesktopIpcClient, DesktopIpcError, DesktopIpcListener, DesktopIpcRequestHandler,
    DesktopIpcSender, NativeRequestManager, verify_desktop_host_control_grant,
};
use crate::desktop_ipc::service_rpc::{DesktopHostContext, dispatch_service_rpc_with_services};
use crate::desktop_ipc::supervisor_launcher::{SupervisorLaunchConfig, SupervisorLauncher};
use crate::events::EventBus;
use crate::managed_ssh::ManagedSshService;

pub use db_rpc::{
    BACKEND_DATABASE_HOST_ONLY_PROCEDURE_NAMES, BACKEND_DATABASE_PROCEDURE_NAMES,
    BACKEND_DATABASE_WIRE_PROCEDURE_NAMES, DbRpcError, DbRpcOutcome,
};
pub use protocol::{
    BACKEND_HOST_PROTOCOL_VERSION, BACKEND_NATIVE_REQUEST_OPERATIONS,
    BackendHostOutboundMessage as DesktopOutboundMessage, BackendHostRequest as DesktopHostRequest,
    BackendNativeRequest, DESKTOP_HOST_CONTROL_VERSION, DesktopHostControlGrant, DesktopIpcChannel,
    FRAMED_IPC_MAX_FRAME_BYTES, FRAMED_IPC_PROTOCOL_VERSION,
};
pub use service_rpc::{
    BACKEND_SERVICE_PROCEDURE_NAMES, BACKEND_SETTINGS_PROCEDURE_NAMES, EmbeddedServiceSupport,
    ServiceRpcError,
};
pub use supervisor_launcher::{
    NATIVE_THREAD_ACTIVITY_FLUSH_INTERVAL_MS, NATIVE_THREAD_ACTIVITY_MAX_CHANGES_PER_MESSAGE,
    NativeThreadActivityProjection, SupervisorLauncherError,
};

/// Optional sink for `browser-event` notifications from Electron main.
pub trait BrowserEventSink: Send + Sync {
    fn on_browser_event(&self, event: &BackendBrowserEvent) -> Result<(), String>;
}

/// Callback invoked once during `initialize` to propagate host config.
pub type OnInitializeHook =
    Arc<dyn Fn(&BackendHostInitializePayload) -> Result<(), String> + Send + Sync>;

struct EventBridgeHandle {
    sub_id: String,
    events: Arc<EventBus>,
    stop: Arc<AtomicBool>,
    join: Option<std::thread::JoinHandle<()>>,
}

impl EventBridgeHandle {
    fn stop(&mut self) {
        self.stop.store(true, Ordering::Release);
        self.events.unsubscribe(&self.sub_id);
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}

impl Drop for EventBridgeHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Optional configuration for [`DesktopHostRouter`].
#[derive(Clone, Debug, Default)]
pub struct DesktopRouterOptions {
    /// Path to the Node / Electron executable used when `start-supervisor` spawns `supervisor.cjs`.
    pub supervisor_executable: Option<PathBuf>,
    /// Whether `ELECTRON_RUN_AS_NODE=1` should be injected when spawning `supervisor.cjs`.
    pub electron_run_as_node: bool,
    /// Optional expected parent PID when verifying `DesktopHostControlGrant`.
    pub expected_owner_pid: Option<u32>,
    /// Database RPC options (`allow_wholesale_runtime_replace` defaults to `false`).
    pub db_options: DbRpcOptions,
}

/// High-level desktop IPC request handler routing requests to [`EmbeddedDb`],
/// [`DesktopHostContext`], [`SupervisorLauncher`], and [`EventBus`].
pub struct DesktopHostRouter {
    db: Arc<EmbeddedDb>,
    events: Arc<EventBus>,
    service_ctx: Arc<dyn DesktopHostContext>,
    managed_ssh: Arc<ManagedSshService>,
    computer_use: Arc<ComputerUseService>,
    supervisor: Arc<SupervisorLauncher>,
    native_requests: Arc<NativeRequestManager>,
    options: DesktopRouterOptions,
    initialized: Mutex<Option<BackendHostInitializePayload>>,
    memory_hook: Option<Arc<dyn MemoryCommandHook>>,
    browser_sink: Option<Arc<dyn BrowserEventSink>>,
    on_initialize: Option<OnInitializeHook>,
    on_begin_dispose: Option<Arc<dyn Fn() + Send + Sync>>,
    on_drain: Option<Arc<dyn Fn() + Send + Sync>>,
    on_dispose: Option<Arc<dyn Fn() + Send + Sync>>,
    enable_event_bridge: bool,
    event_bridge: Mutex<Option<EventBridgeHandle>>,
    disposed: AtomicBool,
}

impl DesktopHostRouter {
    /// Create a router wired to `db`, `events`, `service_ctx`, `supervisor`, and `native_requests`.
    pub fn new(
        db: Arc<EmbeddedDb>,
        events: Arc<EventBus>,
        service_ctx: Arc<dyn DesktopHostContext>,
        supervisor: Arc<SupervisorLauncher>,
        native_requests: Arc<NativeRequestManager>,
        options: DesktopRouterOptions,
    ) -> Self {
        Self {
            db,
            events,
            service_ctx,
            managed_ssh: Arc::new(ManagedSshService::new()),
            computer_use: Arc::new(ComputerUseService::new()),
            supervisor,
            native_requests,
            options,
            initialized: Mutex::new(None),
            memory_hook: None,
            browser_sink: None,
            on_initialize: None,
            on_begin_dispose: None,
            on_drain: None,
            on_dispose: None,
            enable_event_bridge: false,
            event_bridge: Mutex::new(None),
            disposed: AtomicBool::new(false),
        }
    }

    /// Register a callback invoked once during `initialize`.
    pub fn with_on_initialize(mut self, callback: OnInitializeHook) -> Self {
        self.on_initialize = Some(callback);
        self
    }

    /// Forward `EventBus` native events and native thread-activity deltas over desktop IPC.
    pub fn with_event_bridge(mut self) -> Self {
        self.enable_event_bridge = true;
        self
    }

    /// Register a callback that ends slow work before shutdown waits for the
    /// requests still running. It can run more than once.
    pub fn with_on_begin_dispose(mut self, callback: Arc<dyn Fn() + Send + Sync>) -> Self {
        self.on_begin_dispose = Some(callback);
        self
    }

    /// Register a callback that saves buffered data once the sessions have
    /// ended. The app may kill this process as soon as `dispose` is answered,
    /// so nothing that must survive can wait until after the reply.
    pub fn with_on_drain(mut self, callback: Arc<dyn Fn() + Send + Sync>) -> Self {
        self.on_drain = Some(callback);
        self
    }

    /// Register a callback invoked when `dispose` completes.
    pub fn with_on_dispose(mut self, callback: Arc<dyn Fn() + Send + Sync>) -> Self {
        self.on_dispose = Some(callback);
        self
    }

    /// Attach an optional [`MemoryCommandHook`] for model-backed `memoryCommand` actions.
    pub fn with_memory_hook(mut self, hook: Arc<dyn MemoryCommandHook>) -> Self {
        self.memory_hook = Some(hook);
        self
    }

    /// Attach an optional [`BrowserEventSink`] for incoming `browser-event` frames.
    pub fn with_browser_sink(mut self, sink: Arc<dyn BrowserEventSink>) -> Self {
        self.browser_sink = Some(sink);
        self
    }

    /// Use the shared managed SSH service before serving.
    pub fn with_managed_ssh(mut self, managed_ssh: Arc<ManagedSshService>) -> Self {
        self.managed_ssh = managed_ssh;
        self
    }

    /// Replace the managed [`ComputerUseService`] instance before serving.
    pub fn with_computer_use(mut self, computer_use: Arc<ComputerUseService>) -> Self {
        self.computer_use = computer_use;
        self
    }

    /// Borrow the underlying [`SupervisorLauncher`].
    pub fn supervisor(&self) -> &Arc<SupervisorLauncher> {
        &self.supervisor
    }

    /// Borrow the underlying [`NativeRequestManager`].
    pub fn native_requests(&self) -> &Arc<NativeRequestManager> {
        &self.native_requests
    }

    /// Whether `dispose` has been requested on this router.
    pub fn is_disposed(&self) -> bool {
        self.disposed.load(Ordering::SeqCst)
    }

    /// Snapshot of the `initialize` payload, if already initialized.
    pub fn initialized_payload(&self) -> Option<BackendHostInitializePayload> {
        self.initialized
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    fn handle_initialize(
        &self,
        payload: BackendHostInitializePayload,
        sender: &DesktopIpcSender,
    ) -> Result<Value, String> {
        let mut guard = self
            .initialized
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.is_some() {
            return Err("Backend host is already initialized.".to_owned());
        }

        let ack: Option<DesktopHostControlAck> = if let Some(desktop) = &payload.desktop
            && let Some(grant) = &desktop.local_control
        {
            Some(verify_desktop_host_control_grant(
                grant,
                Path::new(&payload.base_dir),
                desktop.data_fence_path.as_deref().map(Path::new),
                self.options.expected_owner_pid,
            )?)
        } else {
            None
        };

        self.supervisor.set_outbound_sender(Some(sender.clone()));
        self.native_requests.set_sender(Some(sender.clone()));
        if !payload.supervisor.secret_storage_key.trim().is_empty() {
            crate::secret_keyring::SecretKeyring::for_root(Path::new(&payload.base_dir))
                .set_key_base64(&payload.supervisor.secret_storage_key)?;
        }
        if let Some(desktop) = &payload.desktop
            && let Some(assets) = &desktop.environment_assets
        {
            self.managed_ssh.configure_from_assets(
                Path::new(&payload.base_dir),
                Path::new(&payload.supervisor.supervisor_path),
                Path::new(&payload.supervisor.wsl_helpers_dir),
                payload
                    .supervisor
                    .bundled_skills_dir
                    .as_deref()
                    .map(Path::new),
                payload
                    .supervisor
                    .bundled_plugins_dir
                    .as_deref()
                    .map(Path::new),
                assets,
            )?;
        }
        if let Some(executable) = &self.options.supervisor_executable {
            self.supervisor.configure(SupervisorLaunchConfig::from_init(
                executable.clone(),
                self.options.electron_run_as_node,
                PathBuf::from(&payload.base_dir),
                &payload.supervisor,
            ));
        }
        if let Some(hook) = &self.on_initialize {
            hook(&payload)?;
        }
        self.ensure_event_bridge(sender);

        let activity_sender = sender.clone();
        self.computer_use
            .set_activity_sink(Some(Arc::new(move |activity| {
                if let Ok(event) = serde_json::to_value(activity) {
                    let _ = activity_sender.send(&BackendHostOutboundMessage::NativeEvent {
                        event: BackendNativeEvent::ComputerUseActivity { event },
                    });
                }
            })));
        let supervisor_for_identity = Arc::clone(&self.supervisor);
        self.computer_use
            .set_pooled_identity_resolver(Some(Arc::new(move |metadata, server_id| {
                let Some(native) = supervisor_for_identity.native_supervisor() else {
                    return Ok(None);
                };
                let req = serde_json::json!({
                    "metadata": metadata,
                    "serverId": server_id,
                });
                crate::computer_use::parse_pooled_identity_response(
                    native.try_dispatch("resolveMcpSessionIdentity", &req),
                )
            })));
        if let Some(desktop) = &payload.desktop
            && let Some(cu_cfg) = &desktop.computer_use
        {
            let (locked_enabled, dim_display) = match self.service_ctx.get_locked_use_flags() {
                Ok(Some(flags)) => flags,
                _ => crate::computer_use::read_initial_locked_use_flags(None, Some(&self.db)),
            };
            let cu_config = crate::computer_use::ComputerUseConfig {
                helper_root_dir: PathBuf::from(&cu_cfg.helper_root_dir),
                state_dir: PathBuf::from(&cu_cfg.state_dir),
                locked_use_resources_dir: cu_cfg
                    .locked_use_resources_dir
                    .as_deref()
                    .map(PathBuf::from),
                observation_settle_ms: None,
            };
            if let Err(err) =
                self.computer_use
                    .configure_and_start(cu_config, locked_enabled, dim_display)
            {
                eprintln!("[poracode] Computer Use ingress failed to start: {err}");
            }
        }

        *guard = Some(payload);
        match ack {
            Some(ack) => serde_json::to_value(ack).map_err(|e| e.to_string()),
            None => Ok(Value::Null),
        }
    }

    fn ensure_event_bridge(&self, sender: &DesktopIpcSender) {
        if !self.enable_event_bridge || self.disposed.load(Ordering::SeqCst) {
            return;
        }
        let mut guard = self
            .event_bridge
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.is_some() {
            return;
        }
        let (sub_id, receiver) = self.events.subscribe_v3(true);
        let events = Arc::clone(&self.events);
        let supervisor = Arc::clone(&self.supervisor);
        let service_ctx = Arc::clone(&self.service_ctx);
        let stop = Arc::new(AtomicBool::new(false));
        let stop_thread = Arc::clone(&stop);
        let sender_thread = sender.clone();
        let join = std::thread::Builder::new()
            .name("hostd-desktop-event-bridge".to_owned())
            .spawn(move || {
                let mut settings_sequence = 0;
                let mut pending_plugin_inventory_changed = false;
                while !stop_thread.load(Ordering::Acquire) {
                    let Ok(msg) = receiver.recv() else {
                        break;
                    };
                    if stop_thread.load(Ordering::Acquire) {
                        break;
                    }
                    let crate::events::BusMessage::Shared(_, event) = msg else {
                        continue;
                    };
                    if supervisor.native_supervisor().is_some() {
                        supervisor.activity_projection().observe_event(&event);
                    }
                    if let Some(native_event) = map_bus_event_to_native_event(
                        &event,
                        &mut settings_sequence,
                        &mut pending_plugin_inventory_changed,
                        || service_ctx.current_settings_sequence(),
                    ) {
                        let _ = sender_thread.send(&BackendHostOutboundMessage::NativeEvent {
                            event: native_event,
                        });
                    }
                }
            })
            .ok();
        *guard = Some(EventBridgeHandle {
            sub_id,
            events,
            stop,
            join,
        });
    }
}

fn map_bus_event_to_native_event(
    event: &Value,
    settings_sequence: &mut u64,
    pending_plugin_inventory_changed: &mut bool,
    latest_committed_sequence: impl FnOnce() -> Option<u64>,
) -> Option<BackendNativeEvent> {
    let event_type = event.get("type").and_then(Value::as_str)?;
    match event_type {
        "settings-changed" | "settings-updated" => {
            let settings = event.get("settings")?;
            let event_plugin_changed = event
                .get("pluginInventoryChanged")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            // Settings notifications can reach the bus out of commit order, and
            // a superseded snapshot may still sit queued after a newer commit.
            let revision = if event_type == "settings-changed" {
                "sequence"
            } else {
                "version"
            };
            if let Some(sequence) = event.get(revision).and_then(Value::as_u64) {
                if sequence < *settings_sequence {
                    return None;
                }
                if latest_committed_sequence().is_some_and(|latest| sequence < latest) {
                    if event_plugin_changed {
                        *pending_plugin_inventory_changed = true;
                    }
                    return None;
                }
                *settings_sequence = sequence;
            }
            let settings = settings.clone();
            let plugin_inventory_changed =
                (event_plugin_changed || *pending_plugin_inventory_changed).then_some(true);
            *pending_plugin_inventory_changed = false;
            Some(BackendNativeEvent::SharedSettingsChanged {
                settings,
                plugin_inventory_changed,
            })
        }
        // Writes by the host itself (agent status, other clients, schedules).
        // Main debounces the rebuild of what it shows from the database.
        "remote-threads-changed" | "remote-projects-changed" | "thread-state" => {
            Some(BackendNativeEvent::DatabaseProjectionChanged)
        }
        "remote-access-pairing-changed" => {
            let info = event.get("info")?.clone();
            Some(BackendNativeEvent::RemoteAccessPairingChanged { info })
        }
        "pr-watch-status" => {
            let payload = event.get("event").cloned().unwrap_or_else(|| event.clone());
            Some(BackendNativeEvent::PrWatchStatus { event: payload })
        }
        "pr-watch-merged" => {
            let payload = event.get("event").cloned().unwrap_or_else(|| event.clone());
            Some(BackendNativeEvent::PrWatchMerged { event: payload })
        }
        "git-state-changed" | "remote-git-state" => {
            let patch = event.get("patch").cloned().unwrap_or_else(|| event.clone());
            Some(BackendNativeEvent::GitStateChanged { patch })
        }
        "user-notification" | "remote-user-notification" => {
            let notification = event
                .get("notification")
                .cloned()
                .unwrap_or_else(|| event.clone());
            Some(BackendNativeEvent::UserNotification { notification })
        }
        _ => None,
    }
}

impl DesktopIpcRequestHandler for DesktopHostRouter {
    fn handle_request(
        &self,
        request: BackendHostRequest,
        sender: &DesktopIpcSender,
    ) -> Result<Value, String> {
        if self.disposed.load(Ordering::SeqCst) {
            return Err("Backend host is shutting down.".to_owned());
        }
        self.supervisor.set_outbound_sender(Some(sender.clone()));
        self.native_requests.set_sender(Some(sender.clone()));
        self.ensure_event_bridge(sender);

        match request {
            BackendHostRequest::Initialize { payload, .. } => {
                self.handle_initialize(payload, sender)
            }
            BackendHostRequest::StartSupervisor { extra_env, .. } => {
                self.supervisor
                    .start(extra_env)
                    .map_err(|e| e.to_string())?;
                Ok(Value::Null)
            }
            BackendHostRequest::RestartSupervisor { extra_env, .. } => {
                self.supervisor
                    .restart(extra_env)
                    .map_err(|e| e.to_string())?;
                Ok(Value::Null)
            }
            BackendHostRequest::CallSupervisor { payload, .. } => self
                .supervisor
                .call_supervisor(&payload)
                .map_err(|e| e.to_string()),
            BackendHostRequest::CallDatabase { call, .. } => {
                let outcome = dispatch_db_rpc(
                    &self.db,
                    &self.events,
                    &call.name,
                    &call.payload,
                    &self.options.db_options,
                    self.memory_hook.as_deref(),
                )
                .map_err(|e| e.to_string())?;
                if outcome.emit_projection_changed {
                    let _ = sender.send(&BackendHostOutboundMessage::NativeEvent {
                        event: BackendNativeEvent::DatabaseProjectionChanged,
                    });
                }
                Ok(outcome.result)
            }
            BackendHostRequest::RevertCheckpoint { payload, .. } => self
                .supervisor
                .revert_checkpoint(&self.db, &payload)
                .map_err(|e| e.to_string()),
            BackendHostRequest::CallService { call, .. } => dispatch_service_rpc_with_services(
                self.service_ctx.as_ref(),
                Some(self.managed_ssh.as_ref()),
                Some(self.computer_use.as_ref()),
                &call.name,
                &call.payload,
            )
            .map_err(|e| e.to_string()),
            BackendHostRequest::BrowserEvent { event, .. } => {
                self.handle_browser_event(event)?;
                Ok(Value::Null)
            }
            BackendHostRequest::ResolveNativeRequest { .. }
            | BackendHostRequest::Dispose { .. } => Ok(Value::Null),
        }
    }

    fn handle_browser_event(&self, event: BackendBrowserEvent) -> Result<(), String> {
        if let Some(sink) = &self.browser_sink {
            sink.on_browser_event(&event)?;
        }
        Ok(())
    }

    fn begin_dispose(&self) {
        self.managed_ssh.begin_shutdown();
        if let Some(hook) = &self.memory_hook {
            hook.cancel();
        }
        if let Some(callback) = &self.on_begin_dispose {
            callback();
        }
    }

    fn handle_dispose(&self) -> Result<(), String> {
        if self.disposed.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        self.native_requests.set_sender(None);
        self.managed_ssh.begin_shutdown();
        self.native_requests
            .cancel_all("Backend host is disposing.");
        let bridge = self
            .event_bridge
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(mut handle) = bridge {
            handle.stop();
        }
        self.supervisor.clean_shutdown();
        self.computer_use.dispose();
        self.managed_ssh.clean_shutdown();
        if let Some(callback) = &self.on_drain {
            callback();
        }
        self.db.clean_shutdown();
        if let Some(callback) = &self.on_dispose {
            callback();
        }
        Ok(())
    }
}

/// Bind a loopback TCP desktop IPC listener backed by `router`.
pub fn bind_desktop_tcp_listener(
    router: Arc<DesktopHostRouter>,
    token: impl Into<String>,
) -> std::io::Result<DesktopIpcListener> {
    let native_requests = Arc::clone(router.native_requests());
    DesktopIpcListener::bind(
        router,
        native_requests,
        DesktopHandshakeConfig::tcp_server(token),
    )
}

/// Serve a single duplex [`DesktopIpcChannel`] (such as an inherited pipe) backed by `router`.
pub fn serve_desktop_channel(
    channel: DesktopIpcChannel,
    router: Arc<DesktopHostRouter>,
    config: &DesktopHandshakeConfig,
    shutdown: Arc<AtomicBool>,
) -> Result<(), DesktopIpcError> {
    let native_requests = Arc::clone(router.native_requests());
    protocol::serve_connection(channel, config, router, native_requests, shutdown)
}

/// Connect a [`DesktopIpcClient`] to a loopback TCP desktop IPC listener.
pub fn connect_desktop_tcp_client(
    addr: std::net::SocketAddr,
    role: &str,
    expected_server_role: &str,
    token: Option<&str>,
) -> Result<DesktopIpcClient, DesktopIpcError> {
    DesktopIpcClient::connect_tcp(addr, role, expected_server_role, token)
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;
    use crate::auth::AuthStore;
    use crate::desktop_ipc::protocol::{
        BackendDatabaseCall, BackendHostInitializePayload, BackendServiceCall, DesktopInitConfig,
        SupervisorInitConfig, resolve_host_root_paths,
    };
    use serde_json::json;
    use std::time::Duration;
    use uuid::Uuid;

    #[test]
    fn catalog_changes_made_by_the_host_refresh_the_desktop_projection() {
        for event_type in [
            "remote-threads-changed",
            "remote-projects-changed",
            "thread-state",
        ] {
            let mapped = map_bus_event_to_native_event(
                &json!({ "type": event_type, "threadId": "t" }),
                &mut 0,
                &mut false,
                || None,
            );
            assert!(
                matches!(mapped, Some(BackendNativeEvent::DatabaseProjectionChanged)),
                "{event_type}: {mapped:?}"
            );
        }
    }

    #[test]
    fn desktop_permissions_ignore_older_settings_from_either_write_path() {
        let mut sequence = 0;
        let mut pending_plugin_changed = false;
        let mut deliver = |event| {
            map_bus_event_to_native_event(
                &event,
                &mut sequence,
                &mut pending_plugin_changed,
                || None,
            )
            .is_some()
        };
        assert!(deliver(
            json!({"type":"settings-updated","version":4,"settings":{"disabledBuiltInMcpServers":{"browser":true}}})
        ));
        assert!(!deliver(
            json!({"type":"settings-changed","sequence":3,"settings":{}})
        ));
        assert!(deliver(
            json!({"type":"settings-changed","sequence":5,"settings":{"disabledBuiltInMcpServers":{"chrome":true}}})
        ));
        assert!(!deliver(
            json!({"type":"settings-updated","version":4,"settings":{}})
        ));
        assert!(deliver(
            json!({"type":"settings-updated","version":6,"settings":{}})
        ));
        // A superseded event queued before a newer commit is dropped even when
        // its sequence exceeds the last event delivered on the bus.
        assert!(
            map_bus_event_to_native_event(
                &json!({"type":"settings-changed","sequence":7,"settings":{}}),
                &mut sequence,
                &mut pending_plugin_changed,
                || Some(9),
            )
            .is_none()
        );
        assert!(
            map_bus_event_to_native_event(
                &json!({"type":"settings-changed","sequence":9,"settings":{}}),
                &mut sequence,
                &mut pending_plugin_changed,
                || Some(9),
            )
            .is_some()
        );
    }

    #[test]
    fn superseded_settings_event_preserves_plugin_inventory_changed_flag() {
        let mut sequence = 0;
        let mut pending_plugin_changed = false;
        let mut seq_checked_for_non_settings = false;
        assert!(
            map_bus_event_to_native_event(
                &json!({"type":"git-state-changed","patch":{}}),
                &mut sequence,
                &mut pending_plugin_changed,
                || {
                    seq_checked_for_non_settings = true;
                    Some(99)
                },
            )
            .is_some()
        );
        assert!(!seq_checked_for_non_settings);

        assert!(
            map_bus_event_to_native_event(
                &json!({"type":"settings-changed","sequence":2,"pluginInventoryChanged":true,"settings":{}}),
                &mut sequence,
                &mut pending_plugin_changed,
                || Some(3),
            )
            .is_none()
        );
        assert!(pending_plugin_changed);

        match map_bus_event_to_native_event(
            &json!({"type":"settings-changed","sequence":3,"settings":{"themeMode":"dark"}}),
            &mut sequence,
            &mut pending_plugin_changed,
            || Some(3),
        ) {
            Some(BackendNativeEvent::SharedSettingsChanged {
                plugin_inventory_changed,
                ..
            }) => assert_eq!(plugin_inventory_changed, Some(true)),
            other => panic!("expected SharedSettingsChanged, got {other:?}"),
        }
        assert!(!pending_plugin_changed);

        match map_bus_event_to_native_event(
            &json!({"type":"settings-changed","sequence":4,"settings":{}}),
            &mut sequence,
            &mut pending_plugin_changed,
            || Some(4),
        ) {
            Some(BackendNativeEvent::SharedSettingsChanged {
                plugin_inventory_changed,
                ..
            }) => assert_eq!(plugin_inventory_changed, None),
            other => panic!("expected SharedSettingsChanged, got {other:?}"),
        }
    }

    struct TestServiceContext {
        support: EmbeddedServiceSupport,
    }

    impl DesktopHostContext for TestServiceContext {
        fn get_shared_settings(&self) -> Result<Value, ServiceRpcError> {
            self.support.get_shared_settings()
        }
        fn set_shared_settings(&self, payload: &Value) -> Result<Value, ServiceRpcError> {
            self.support.set_shared_settings(payload)
        }
        fn settings_transaction_mutate(&self, _payload: &Value) -> Result<Value, ServiceRpcError> {
            Ok(json!({ "status": "committed", "changes": [] }))
        }
        fn settings_transaction_snapshot(&self) -> Result<Value, ServiceRpcError> {
            Ok(json!({ "authorityId": "test", "revisions": {}, "settings": {} }))
        }
        fn set_agent_secret_setting(&self, _payload: &Value) -> Result<Value, ServiceRpcError> {
            Ok(json!({ "storedValue": Value::Null }))
        }
        fn remove_crossagent_routing_override(
            &self,
            _payload: &Value,
        ) -> Result<Value, ServiceRpcError> {
            Ok(json!([]))
        }
        fn remove_crossagent_memory_entry(
            &self,
            _payload: &Value,
        ) -> Result<Value, ServiceRpcError> {
            Ok(json!([]))
        }
        fn update_crossagent_memory_entry_tags(
            &self,
            _payload: &Value,
        ) -> Result<Value, ServiceRpcError> {
            Ok(json!([]))
        }
        fn set_profile_environment(&self, payload: &Value) -> Result<Value, ServiceRpcError> {
            Ok(payload.clone())
        }
        fn create_profile(&self, payload: &Value) -> Result<Value, ServiceRpcError> {
            Ok(payload.clone())
        }
        fn get_remote_access_pairing(&self) -> Result<Value, ServiceRpcError> {
            Ok(json!({ "status": "disabled" }))
        }
        fn get_managed_loopback_bootstrap(
            &self,
            _browser_extension: bool,
        ) -> Result<Value, ServiceRpcError> {
            Ok(Value::Null)
        }
        fn refresh_remote_access_pairing(
            &self,
            _preset: Option<&str>,
        ) -> Result<Value, ServiceRpcError> {
            Ok(json!({ "status": "disabled" }))
        }
        fn set_remote_access_enabled(&self, _enabled: bool) -> Result<Value, ServiceRpcError> {
            Ok(json!({ "status": "disabled" }))
        }
        fn set_remote_access_lan_enabled(&self, _enabled: bool) -> Result<Value, ServiceRpcError> {
            Ok(json!({ "status": "disabled" }))
        }
        fn get_remote_access_tailscale_status(&self) -> Result<Value, ServiceRpcError> {
            Ok(json!({ "state": "stopped" }))
        }
        fn set_remote_access_tailscale_https(
            &self,
            _enabled: bool,
        ) -> Result<Value, ServiceRpcError> {
            Ok(json!({ "status": "disabled" }))
        }
        fn start_tailscale(&self) -> Result<Value, ServiceRpcError> {
            Ok(json!({ "started": false }))
        }
        fn set_remote_access_advertised_url(&self, _url: &str) -> Result<Value, ServiceRpcError> {
            Ok(json!({ "status": "disabled" }))
        }
        fn revoke_remote_access_session(&self, session_id: &str) -> Result<Value, ServiceRpcError> {
            self.support.revoke_remote_access_session(session_id)
        }
        fn publish_remote_git_summaries(&self, summaries: &Value) -> Result<(), ServiceRpcError> {
            self.support.publish_remote_git_summaries(summaries)
        }
        fn get_automations_snapshot(&self, query: &Value) -> Result<Value, ServiceRpcError> {
            self.support.get_automations_snapshot(query)
        }
        fn get_schedule_run_inbox(&self, query: &Value) -> Result<Value, ServiceRpcError> {
            self.support.get_schedule_run_inbox(query)
        }
        fn update_schedule_run_state(&self, payload: &Value) -> Result<Value, ServiceRpcError> {
            self.support.update_schedule_run_state(payload)
        }
        fn cancel_schedule_run(&self, _id: &str) -> Result<Value, ServiceRpcError> {
            Ok(json!(false))
        }
        fn get_schedules(&self) -> Result<Value, ServiceRpcError> {
            self.support.get_schedules()
        }
        fn create_schedule(&self, input: &Value) -> Result<Value, ServiceRpcError> {
            Ok(input.clone())
        }
        fn update_schedule(&self, _id: &str, task: &Value) -> Result<Value, ServiceRpcError> {
            Ok(task.clone())
        }
        fn delete_schedule(&self, _id: &str) -> Result<(), ServiceRpcError> {
            Ok(())
        }
        fn run_schedule_now(&self, id: &str) -> Result<Value, ServiceRpcError> {
            Ok(json!({ "id": id }))
        }
        fn get_pr_watch(&self, project_id: &str, pr_number: i64) -> Result<Value, ServiceRpcError> {
            self.support.get_pr_watch(project_id, pr_number)
        }
        fn check_pr_watch(
            &self,
            _project_id: &str,
            _pr_number: i64,
        ) -> Result<(), ServiceRpcError> {
            Ok(())
        }
        fn upsert_pr_watch(&self, input: &Value) -> Result<Value, ServiceRpcError> {
            Ok(input.clone())
        }
        fn upsert_forge_pr_watch(&self, input: &Value) -> Result<Value, ServiceRpcError> {
            Ok(input.clone())
        }
        fn delete_pr_watch(&self, project_id: &str, pr_number: i64) -> Result<(), ServiceRpcError> {
            self.support.delete_pr_watch(project_id, pr_number)
        }
        fn sync_pr_watch_agent(&self, _payload: &Value) -> Result<(), ServiceRpcError> {
            Ok(())
        }
        fn get_profile_core_stats(&self, request: &Value) -> Result<Value, ServiceRpcError> {
            self.support.get_profile_core_stats(request)
        }
        fn get_profile_token_stats(&self, request: &Value) -> Result<Value, ServiceRpcError> {
            self.support.get_profile_token_stats(request)
        }
        fn get_profile_devices(&self) -> Result<Value, ServiceRpcError> {
            Ok(json!({ "devices": [], "currentDeviceId": "dev-1" }))
        }
        fn get_profile_identity(&self) -> Result<Value, ServiceRpcError> {
            self.support.get_profile_identity()
        }
        fn set_profile_identity(&self, identity: &Value) -> Result<Value, ServiceRpcError> {
            Ok(json!({ "identity": identity, "device": { "id": "dev-1" } }))
        }
        fn update_status_changed(&self, status: Option<&Value>) -> Result<(), ServiceRpcError> {
            self.support.update_status_changed(status)
        }
        fn set_renderer_window_present(&self, present: bool) -> Result<(), ServiceRpcError> {
            self.support.set_renderer_window_present(present)
        }
    }

    #[test]
    fn end_to_end_router_over_tcp_listener() {
        let dir = tempfile::tempdir().expect("tempdir");
        let ns = dir.path().join("desktop");
        let ns_str = ns.to_string_lossy().into_owned();
        let paths = resolve_host_root_paths(&ns_str);
        std::fs::create_dir_all(&paths.data_root).expect("create data root");
        let generation = Uuid::new_v4().to_string();
        std::fs::write(
            &paths.owner_json_path,
            json!({
                "generation": generation,
                "kind": "desktop",
                "phase": "ready",
                "pid": 1001,
            })
            .to_string(),
        )
        .expect("write owner json");

        let db_path = paths.data_root.join("state.sqlite");
        let db = Arc::new(EmbeddedDb::open(&db_path).expect("open db"));
        let auth = Arc::new(AuthStore::open(
            &paths.data_root.join("remote-access-auth.json"),
        ));
        let events = Arc::new(EventBus::new());
        let support = EmbeddedServiceSupport::new(
            paths.data_root.clone(),
            Arc::clone(&db),
            auth,
            Arc::clone(&events),
        );
        let service_ctx = Arc::new(TestServiceContext { support });
        let supervisor = Arc::new(SupervisorLauncher::new(Arc::clone(&events), None));
        let native_requests = Arc::new(NativeRequestManager::new());

        let drained = Arc::new(AtomicBool::new(false));
        let router = Arc::new(
            DesktopHostRouter::new(
                db,
                events,
                service_ctx,
                supervisor,
                native_requests,
                DesktopRouterOptions {
                    expected_owner_pid: Some(1001),
                    ..DesktopRouterOptions::default()
                },
            )
            .with_on_drain({
                let drained = Arc::clone(&drained);
                Arc::new(move || drained.store(true, Ordering::SeqCst))
            }),
        );

        let mut listener =
            bind_desktop_tcp_listener(router, "desktop-ipc-token").expect("bind listener");
        let mut client = connect_desktop_tcp_client(
            listener.local_addr(),
            "host",
            "supervisor",
            Some("desktop-ipc-token"),
        )
        .expect("connect");

        // 1. initialize with DesktopHostControlGrant
        client
            .send_request(&BackendHostRequest::Initialize {
                id: "init-1".into(),
                payload: BackendHostInitializePayload {
                    base_dir: paths.data_root.to_string_lossy().into_owned(),
                    db_path: db_path.to_string_lossy().into_owned(),
                    supervisor: SupervisorInitConfig {
                        app_version: "1.0.0".into(),
                        is_dev: false,
                        supervisor_path: "/tmp/supervisor.cjs".into(),
                        wsl_helpers_dir: "/tmp/wsl".into(),
                        bundled_skills_dir: None,
                        bundled_plugins_dir: None,
                        secret_storage_key: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=".into(),
                        prefer_ui_responsiveness: None,
                    },
                    desktop: Some(DesktopInitConfig {
                        channel: "stable".into(),
                        settings_path: paths
                            .data_root
                            .join("settings.json")
                            .to_string_lossy()
                            .into_owned(),
                        local_control: Some(DesktopHostControlGrant {
                            version: DESKTOP_HOST_CONTROL_VERSION,
                            profile_namespace: ns_str,
                            owner_generation: generation.clone(),
                        }),
                        dev_server_url: None,
                        data_fence_path: Some(paths.data_fence_path.to_string_lossy().into_owned()),
                        environment_assets: Some(json!({
                            "agentPluginsDir": dir.path().join("agent-plugins"),
                            "sshConfigFile": dir.path().join("ssh_config"),
                        })),
                        host_capabilities: None,
                        computer_use: None,
                    }),
                },
            })
            .expect("send init");
        match client
            .recv_timeout(Duration::from_secs(3))
            .expect("init reply")
        {
            BackendHostOutboundMessage::Reply { reply_to, outcome } => {
                assert_eq!(reply_to, "init-1");
                let ack = outcome.expect("init ok");
                assert_eq!(ack["localControl"]["ownerGeneration"], generation);
            }
            other => panic!("expected init reply, got {other:?}"),
        }

        // 2. call-database dbUpsertProject emits database-projection-changed + reply
        client
            .send_request(&BackendHostRequest::CallDatabase {
                id: "db-1".into(),
                call: BackendDatabaseCall {
                    name: "dbUpsertProject".into(),
                    payload: json!({
                        "id": "p1",
                        "name": "Proj",
                        "location": { "kind": "posix", "path": "/tmp/p1" },
                        "createdAt": "2026-01-01T00:00:00.000Z"
                    }),
                },
            })
            .expect("send dbUpsertProject");
        let mut got_proj_event = false;
        let mut got_db_reply = false;
        for _ in 0..2 {
            match client.recv_timeout(Duration::from_secs(3)).expect("recv") {
                BackendHostOutboundMessage::NativeEvent {
                    event: BackendNativeEvent::DatabaseProjectionChanged,
                } => got_proj_event = true,
                BackendHostOutboundMessage::Reply { reply_to, outcome } if reply_to == "db-1" => {
                    assert!(outcome.is_ok());
                    got_db_reply = true;
                }
                other => panic!("unexpected message: {other:?}"),
            }
        }
        assert!(got_proj_event && got_db_reply);

        // 3. call-service getSharedSettings
        client
            .send_request(&BackendHostRequest::CallService {
                id: "svc-1".into(),
                call: BackendServiceCall {
                    name: "setSharedSettings".into(),
                    payload: json!({ "themeMode": "light" }),
                },
            })
            .expect("send setSharedSettings");
        match client
            .recv_timeout(Duration::from_secs(3))
            .expect("svc reply")
        {
            BackendHostOutboundMessage::Reply { reply_to, outcome } => {
                assert_eq!(reply_to, "svc-1");
                assert_eq!(outcome.expect("svc ok")["themeMode"], "light");
            }
            other => panic!("expected svc reply, got {other:?}"),
        }

        // 3b. call-service SSH RPCs
        std::fs::write(
            dir.path().join("ssh_config"),
            "Host devbox\n  HostName 127.0.0.1\n",
        )
        .expect("write ssh_config");
        client
            .send_request(&BackendHostRequest::CallService {
                id: "svc-ssh-1".into(),
                call: BackendServiceCall {
                    name: "sshDiscoverHosts".into(),
                    payload: json!({}),
                },
            })
            .expect("send sshDiscoverHosts");
        match client
            .recv_timeout(Duration::from_secs(3))
            .expect("sshDiscoverHosts reply")
        {
            BackendHostOutboundMessage::Reply { reply_to, outcome } => {
                assert_eq!(reply_to, "svc-ssh-1");
                assert_eq!(
                    outcome.expect("sshDiscoverHosts ok"),
                    json!([{"alias": "devbox"}])
                );
            }
            other => panic!("expected sshDiscoverHosts reply, got {other:?}"),
        }
        client
            .send_request(&BackendHostRequest::CallService {
                id: "svc-ssh-2".into(),
                call: BackendServiceCall {
                    name: "sshDisconnect".into(),
                    payload: json!({ "connectionId": "1a2f655a-e274-4213-9a2b-029f29062fd7" }),
                },
            })
            .expect("send sshDisconnect");
        match client
            .recv_timeout(Duration::from_secs(3))
            .expect("sshDisconnect reply")
        {
            BackendHostOutboundMessage::Reply { reply_to, outcome } => {
                assert_eq!(reply_to, "svc-ssh-2");
                assert_eq!(outcome.expect("sshDisconnect ok"), Value::Null);
            }
            other => panic!("expected sshDisconnect reply, got {other:?}"),
        }

        client
            .send_request(&BackendHostRequest::CallService {
                id: "svc-ssh-connect-err".into(),
                call: BackendServiceCall {
                    name: "sshConnect".into(),
                    payload: json!({
                        "connection": {
                            "id": "1a2f655a-e274-4213-9a2b-029f29062fd7",
                            "label": "devbox",
                            "target": "dev@example.com",
                            "identityFile": dir.path().join("missing-key"),
                        }
                    }),
                },
            })
            .expect("send sshConnect missing identity");
        match client
            .recv_timeout(Duration::from_secs(3))
            .expect("sshConnect error reply")
        {
            BackendHostOutboundMessage::Reply { reply_to, outcome } => {
                assert_eq!(reply_to, "svc-ssh-connect-err");
                let err = outcome.expect_err("missing identityFile should fail");
                assert!(err.contains("identity file"), "unexpected err: {err}");
            }
            other => panic!("expected sshConnect error reply, got {other:?}"),
        }
        client
            .send_request(&BackendHostRequest::CallService {
                id: "svc-ssh-disconnect-bad".into(),
                call: BackendServiceCall {
                    name: "sshDisconnect".into(),
                    payload: json!({ "connectionId": "" }),
                },
            })
            .expect("send invalid sshDisconnect");
        match client
            .recv_timeout(Duration::from_secs(3))
            .expect("sshDisconnect invalid reply")
        {
            BackendHostOutboundMessage::Reply { reply_to, outcome } => {
                assert_eq!(reply_to, "svc-ssh-disconnect-bad");
                let err = outcome.expect_err("empty connectionId should fail validation");
                assert!(err.contains("connectionId"), "unexpected err: {err}");
            }
            other => panic!("expected invalid sshDisconnect reply, got {other:?}"),
        }

        // 3b. Computer Use service RPCs + dispose
        for (req_id, name, payload) in [
            ("svc-cu-status", "getLockedComputerUseStatus", json!({})),
            (
                "svc-cu-refresh",
                "refreshLockedComputerUseStatus",
                json!({}),
            ),
            (
                "svc-cu-uninstall",
                "prepareLockedComputerUseUninstall",
                json!({}),
            ),
            (
                "svc-cu-interrupt",
                "interruptComputerUse",
                json!({ "threadIds": ["t1"] }),
            ),
        ] {
            client
                .send_request(&BackendHostRequest::CallService {
                    id: req_id.into(),
                    call: BackendServiceCall {
                        name: name.into(),
                        payload,
                    },
                })
                .expect("send computer use service rpc");
            match client
                .recv_timeout(Duration::from_secs(3))
                .expect("computer use service rpc reply")
            {
                BackendHostOutboundMessage::Reply { reply_to, outcome } => {
                    assert_eq!(reply_to, req_id);
                    assert!(outcome.is_ok(), "{name} failed: {outcome:?}");
                }
                other => panic!("expected {name} reply, got {other:?}"),
            }
        }

        // 4. dispose
        client
            .send_request(&BackendHostRequest::Dispose {
                id: "disp-1".into(),
            })
            .expect("send dispose");
        match client
            .recv_timeout(Duration::from_secs(3))
            .expect("dispose reply")
        {
            BackendHostOutboundMessage::Reply { reply_to, outcome } => {
                assert_eq!(reply_to, "disp-1");
                assert_eq!(outcome.expect("dispose ok"), Value::Null);
                // The app may kill this process once it has the reply.
                assert!(drained.load(Ordering::SeqCst));
            }
            other => panic!("expected dispose reply, got {other:?}"),
        }

        client.close();
        listener.shutdown();
    }
}
