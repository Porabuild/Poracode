//! Embedded Rust Supervisor Runtime for `poracode-hostd` (Phase 6a & 6b).
//!
//! Composes every supervisor subsystem directly inside `poracode-hostd` so
//! desktop and standalone hosts boot and operate with zero idle Node
//! processes (`sidecarEntry.cjs` spawns strictly on demand for Class 3
//! sessions and reaps back to zero processes when idle):
//! - [`execd_client::ExecdClient`] & [`terminal::TerminalAndCoreService`]
//! - [`git_workspace::GitWorkspaceService`]
//! - [`forges::ForgeService`]
//! - [`mcp::McpService`]
//! - [`skills_plugins::SkillsPluginsService`]
//! - [`detection_usage::DetectionUsageService`]
//! - [`sidecar_host::SidecarManager`] & [`providers::ProviderExecutor`]
//! - [`sessions::ThreadSessionService`] & [`generation::GenerationService`]
//! - `poracode_supervisor` shared core (`SupervisorSessionRegistry`,
//!   `RuntimeEventBuffer`, `HookCoordinator`, `ProviderRuntimeDispatcher`)

pub mod acp_registry;
pub mod binary_exec;
pub mod detection;
pub mod detection_usage;
pub mod execd_client;
pub mod forges;
mod forges_bitbucket_azure;
pub mod generation;
pub mod git_admission;
pub mod git_workspace;
mod hex_voice;
pub mod mcp;
pub mod providers;
pub mod sessions;
pub mod sidecar_host;
pub mod skills_plugins;
pub mod terminal;
pub mod usage;
pub mod wsl;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use poracode_supervisor::{
    AgentEventAcceptance, HookCoordinator, ProviderRuntimeDispatcher, RuntimeEventBuffer,
    SupervisorSessionRegistry,
};
use serde_json::{Value, json};

use crate::db::EmbeddedDb;
use crate::events::EventBus;
use crate::scrollback::TerminalScrollbackPersistence;

use detection_usage::DetectionUsageService;
use execd_client::{ExecdClient, ExecdClientConfig};
use forges::ForgeService;
use generation::GenerationService;
use git_workspace::GitWorkspaceService;
use mcp::McpService;
use providers::{ProviderExecutor, default_class1_acp_manifests};
use sessions::ThreadSessionService;
use sidecar_host::{SidecarHostConfig, SidecarManager};
use skills_plugins::SkillsPluginsService;
use terminal::TerminalAndCoreService;

/// Embedded native Rust supervisor runtime hosted inside `poracode-hostd`.
pub struct NativeSupervisor {
    execd: Arc<ExecdClient>,
    sidecar: Arc<SidecarManager>,
    executor: Arc<ProviderExecutor>,
    terminal: TerminalAndCoreService,
    git_workspace: GitWorkspaceService,
    forges: ForgeService,
    mcp: McpService,
    skills_plugins: SkillsPluginsService,
    detection_usage: DetectionUsageService,
    sessions_service: ThreadSessionService,
    generation_service: GenerationService,
    sessions: Arc<SupervisorSessionRegistry>,
    event_buffer: Mutex<RuntimeEventBuffer>,
    hook_coordinator: Arc<HookCoordinator>,
    dispatcher: Arc<ProviderRuntimeDispatcher>,
    disposed: AtomicBool,
}

impl NativeSupervisor {
    /// Construct the native supervisor using `poracode-execd` custody when a
    /// verified `poracode-execd` binary is staged/discoverable, cleanly falling
    /// back to portable direct process custody when unavailable.
    pub fn new(
        base_dir: PathBuf,
        db: Arc<EmbeddedDb>,
        events: Arc<EventBus>,
        scrollback: Arc<TerminalScrollbackPersistence<EmbeddedDb>>,
        sessions: Arc<SupervisorSessionRegistry>,
    ) -> Self {
        let mut config = ExecdClientConfig::new(base_dir.join("execd-state"));
        if let Some(exe) = ExecdClient::resolve_execd_binary(None) {
            config.execd_binary = Some(exe);
        }
        let execd = match ExecdClient::new(config.clone()) {
            Ok(client) => Arc::new(client),
            Err(_) => {
                let mut fallback = config;
                fallback.force_direct_fallback = true;
                Arc::new(ExecdClient::new(fallback).unwrap_or_else(|_| {
                    let mut last_resort = ExecdClientConfig::new(base_dir.join("execd-state"));
                    last_resort.force_direct_fallback = true;
                    #[allow(clippy::expect_used)]
                    ExecdClient::new(last_resort).expect("direct fallback cannot fail")
                }))
            }
        };
        Self::build(
            base_dir, db, events, scrollback, sessions, execd, None, None, None,
        )
    }

    /// Construct with portable direct-process execution fallback (fast path
    /// for unit/integration tests that do not need external `poracode-execd`).
    pub fn new_direct(
        base_dir: PathBuf,
        db: Arc<EmbeddedDb>,
        events: Arc<EventBus>,
        scrollback: Arc<TerminalScrollbackPersistence<EmbeddedDb>>,
        sessions: Arc<SupervisorSessionRegistry>,
    ) -> Self {
        let mut config = ExecdClientConfig::new(base_dir.join("execd-state"));
        config.force_direct_fallback = true;
        #[allow(clippy::expect_used)]
        let execd = Arc::new(ExecdClient::new(config).expect("direct fallback cannot fail"));
        Self::build(
            base_dir, db, events, scrollback, sessions, execd, None, None, None,
        )
    }

    /// Construct with an explicit [`ExecdClient`] and optional [`ProviderRuntimeDispatcher`].
    pub fn with_components(
        base_dir: PathBuf,
        db: Arc<EmbeddedDb>,
        events: Arc<EventBus>,
        scrollback: Arc<TerminalScrollbackPersistence<EmbeddedDb>>,
        sessions: Arc<SupervisorSessionRegistry>,
        execd: Arc<ExecdClient>,
        dispatcher: Option<Arc<ProviderRuntimeDispatcher>>,
    ) -> Self {
        Self::build(
            base_dir, db, events, scrollback, sessions, execd, dispatcher, None, None,
        )
    }

    /// Construct with explicit [`ExecdClient`], optional [`ProviderRuntimeDispatcher`],
    /// and optional [`SidecarHostConfig`].
    #[allow(clippy::too_many_arguments)]
    pub fn with_components_and_sidecar(
        base_dir: PathBuf,
        db: Arc<EmbeddedDb>,
        events: Arc<EventBus>,
        scrollback: Arc<TerminalScrollbackPersistence<EmbeddedDb>>,
        sessions: Arc<SupervisorSessionRegistry>,
        execd: Arc<ExecdClient>,
        dispatcher: Option<Arc<ProviderRuntimeDispatcher>>,
        sidecar_config: Option<SidecarHostConfig>,
    ) -> Self {
        Self::build(
            base_dir,
            db,
            events,
            scrollback,
            sessions,
            execd,
            dispatcher,
            sidecar_config,
            None,
        )
    }

    /// Construct with explicit [`ExecdClient`], optional [`ProviderRuntimeDispatcher`],
    /// optional [`SidecarHostConfig`], and shared [`crate::settings_authority::SettingsAuthority`].
    #[allow(clippy::too_many_arguments)]
    pub fn with_components_full(
        base_dir: PathBuf,
        db: Arc<EmbeddedDb>,
        events: Arc<EventBus>,
        scrollback: Arc<TerminalScrollbackPersistence<EmbeddedDb>>,
        sessions: Arc<SupervisorSessionRegistry>,
        execd: Arc<ExecdClient>,
        dispatcher: Option<Arc<ProviderRuntimeDispatcher>>,
        sidecar_config: Option<SidecarHostConfig>,
        settings: Option<Arc<crate::settings_authority::SettingsAuthority>>,
    ) -> Self {
        Self::build(
            base_dir,
            db,
            events,
            scrollback,
            sessions,
            execd,
            dispatcher,
            sidecar_config,
            settings,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn build(
        base_dir: PathBuf,
        db: Arc<EmbeddedDb>,
        events: Arc<EventBus>,
        scrollback: Arc<TerminalScrollbackPersistence<EmbeddedDb>>,
        sessions: Arc<SupervisorSessionRegistry>,
        execd: Arc<ExecdClient>,
        dispatcher: Option<Arc<ProviderRuntimeDispatcher>>,
        sidecar_config: Option<SidecarHostConfig>,
        settings: Option<Arc<crate::settings_authority::SettingsAuthority>>,
    ) -> Self {
        let hook_coordinator = Arc::new(HookCoordinator::new());
        let subagent_registry = Arc::new(poracode_supervisor::SubagentRegistry::default());
        let mut terminal = TerminalAndCoreService::with_shared_registries(
            Arc::clone(&execd),
            Arc::clone(&events),
            Some(Arc::clone(&db)),
            Some(Arc::clone(&scrollback)),
            subagent_registry,
            Arc::clone(&hook_coordinator),
        );
        if let Some(auth) = &settings {
            terminal = terminal.with_settings(Arc::clone(auth));
        }
        let git_workspace = GitWorkspaceService::new(base_dir.clone(), Arc::clone(&events));
        let forges = ForgeService::new(base_dir.clone(), Arc::clone(&events));
        let mut mcp = McpService::new(base_dir.clone(), Arc::clone(&db), Arc::clone(&events));
        if let Some(auth) = &settings {
            mcp = mcp.with_settings(Arc::clone(auth));
        }
        let skills_plugins = SkillsPluginsService::new(base_dir.clone(), Arc::clone(&events));
        let mut detection_usage =
            DetectionUsageService::new(base_dir.clone(), Arc::clone(&db), Arc::clone(&events));
        if let Some(auth) = &settings {
            detection_usage = detection_usage.with_settings(Arc::clone(auth));
        }

        let claude_spike = matches!(
            std::env::var("PORACODE_CLAUDE_RUST_SPIKE").as_deref(),
            Ok("1") | Ok("true")
        );
        let dispatcher = dispatcher.unwrap_or_else(|| {
            let built = ProviderRuntimeDispatcher::from_manifests(default_class1_acp_manifests())
                .unwrap_or_else(|_| unreachable_empty_dispatcher())
                .with_claude_rust_spike(claude_spike);
            Arc::new(built)
        });
        let sidecar_cfg = sidecar_config.unwrap_or_else(|| {
            let mut cfg = SidecarHostConfig::new();
            if let Some(script) = SidecarManager::resolve_sidecar_script(None) {
                cfg = cfg.with_script_path(script);
            }
            cfg
        });
        let sidecar = Arc::new(SidecarManager::new(sidecar_cfg));
        let executor = Arc::new(ProviderExecutor::new(
            Arc::clone(&execd),
            Arc::clone(&sidecar),
            Arc::clone(&dispatcher),
        ));
        let sessions_service = ThreadSessionService::with_settings(
            base_dir,
            db,
            settings,
            events,
            Arc::clone(&scrollback),
            Arc::clone(&sessions),
            Arc::clone(&hook_coordinator),
            Arc::clone(&executor),
        );
        let generation_service = GenerationService::new(Arc::clone(&executor), scrollback);

        Self {
            execd,
            sidecar,
            executor,
            terminal,
            git_workspace,
            forges,
            mcp,
            skills_plugins,
            detection_usage,
            sessions_service,
            generation_service,
            sessions,
            event_buffer: Mutex::new(RuntimeEventBuffer::default()),
            hook_coordinator,
            dispatcher,
            disposed: AtomicBool::new(false),
        }
    }

    /// Forward the Electron `safeStorage`-derived secret-sealing key to
    /// runtime subsystems that decrypt stored provider secrets.
    pub fn set_secret_storage_key(&self, key_b64: &str) {
        self.detection_usage.set_secret_storage_key(key_b64);
    }

    /// Whether any embedded Rust supervisor subsystem owns `method`.
    pub fn handles_method(&self, method: &str) -> bool {
        self.sessions_service.handles_method(method)
            || self.generation_service.handles_method(method)
            || self.terminal.handles_method(method)
            || self.git_workspace.handles_method(method)
            || self.forges.handles_method(method)
            || self.mcp.handles_method(method)
            || self.skills_plugins.handles_method(method)
            || self.detection_usage.handles_method(method)
    }

    /// Attempt to dispatch `method` natively.
    ///
    /// Returns `Some(result)` if `NativeSupervisor` owns `method`, or `None` if
    /// the method still belongs to the legacy bridge.
    pub fn try_dispatch(&self, method: &str, payload: &Value) -> Option<Result<Value, String>> {
        if self.disposed.load(Ordering::Acquire) {
            if self.handles_method(method) {
                return Some(Err("Native supervisor has shut down.".to_owned()));
            }
            return None;
        }
        if let Some(thread_id) = payload.get("threadId").and_then(Value::as_str) {
            match method {
                "writeTerminal" if self.sessions_service.has_terminal_or_retained(thread_id) => {
                    return Some(
                        self.sessions_service
                            .write_terminal(payload)
                            .map(|()| json!({})),
                    );
                }
                "resizeTerminal" if self.sessions_service.has_terminal_or_retained(thread_id) => {
                    return Some(
                        self.sessions_service
                            .resize_terminal(payload)
                            .map(|()| json!({})),
                    );
                }
                "readTerminalScrollback"
                    if self.sessions_service.has_terminal_or_retained(thread_id) =>
                {
                    return Some(Ok(json!(
                        self.sessions_service
                            .read_terminal_scrollback(thread_id)
                            .unwrap_or_default()
                    )));
                }
                "readTerminalSize" if self.sessions_service.has_terminal_or_retained(thread_id) => {
                    let val = self
                        .sessions_service
                        .read_terminal_size(thread_id)
                        .map(|(cols, rows)| json!({ "cols": cols, "rows": rows }))
                        .unwrap_or(Value::Null);
                    return Some(Ok(val));
                }
                "readTerminalSnapshot"
                    if self.sessions_service.has_terminal_or_retained(thread_id) =>
                {
                    return Some(Ok(self
                        .sessions_service
                        .read_terminal_snapshot(thread_id)
                        .unwrap_or(Value::Null)));
                }
                "readThreadBackgroundTasks" if self.sessions_service.has_session(thread_id) => {
                    return Some(Ok(json!(
                        self.sessions_service
                            .read_thread_background_tasks(thread_id)
                    )));
                }
                _ => {}
            }
        }
        if self.sessions_service.handles_method(method) {
            return Some(self.sessions_service.dispatch(method, payload));
        }
        if self.generation_service.handles_method(method) {
            return Some(self.generation_service.dispatch(method, payload));
        }
        if self.terminal.handles_method(method) {
            return Some(self.terminal.dispatch(method, payload));
        }
        if self.git_workspace.handles_method(method) {
            return Some(self.git_workspace.dispatch(method, payload));
        }
        if self.forges.handles_method(method) {
            return Some(self.forges.dispatch(method, payload));
        }
        if self.mcp.handles_method(method) {
            return Some(self.mcp.dispatch(method, payload));
        }
        if self.skills_plugins.handles_method(method) {
            return Some(self.skills_plugins.dispatch(method, payload));
        }
        if self.detection_usage.handles_method(method) {
            return Some(self.detection_usage.dispatch(method, payload));
        }
        None
    }

    /// Alias for [`Self::try_dispatch`].
    pub fn dispatch(&self, method: &str, payload: &Value) -> Option<Result<Value, String>> {
        self.try_dispatch(method, payload)
    }

    /// Forward a pre-validated CLI hook envelope to the live thread session
    /// coordinator (updates [`SupervisorSessionRegistry`] + emits `thread-state`).
    pub fn observe_hook_acceptance(&self, acceptance: &AgentEventAcceptance) {
        if !self.disposed.load(Ordering::Acquire) {
            self.sessions_service.observe_hook_acceptance(acceptance);
        }
    }

    /// Borrow the underlying [`ExecdClient`].
    pub fn execd(&self) -> &Arc<ExecdClient> {
        &self.execd
    }

    /// Borrow the on-demand Class 3 [`SidecarManager`].
    pub fn sidecar(&self) -> &Arc<SidecarManager> {
        &self.sidecar
    }

    /// Borrow the unified [`ProviderExecutor`].
    pub fn provider_executor(&self) -> &Arc<ProviderExecutor> {
        &self.executor
    }

    /// Borrow the thread session coordinator.
    pub fn thread_sessions(&self) -> &ThreadSessionService {
        &self.sessions_service
    }

    /// Attach or replace the host [`crate::computer_use::ComputerUseService`].
    pub fn set_computer_use(&self, service: Option<Arc<crate::computer_use::ComputerUseService>>) {
        self.sessions_service.set_computer_use(service);
    }

    /// Borrow the attached [`crate::computer_use::ComputerUseService`].
    pub fn computer_use(&self) -> Option<Arc<crate::computer_use::ComputerUseService>> {
        self.sessions_service.computer_use()
    }

    /// Merge host-level extra environment variables (e.g. MCP URLs/tokens) for
    /// spawned provider/terminal sessions.
    pub fn set_extra_env(&self, extra_env: &std::collections::BTreeMap<String, String>) {
        self.sessions_service.set_extra_env(extra_env);
    }

    /// Reset Computer Use turn/vision tracking across all threads.
    pub fn reset_computer_use_turns(&self) {
        self.sessions_service.reset_computer_use_turns();
    }

    /// Borrow the terminal & core service.
    pub fn terminal(&self) -> &TerminalAndCoreService {
        &self.terminal
    }

    /// Borrow the shared session registry.
    pub fn sessions(&self) -> &Arc<SupervisorSessionRegistry> {
        &self.sessions
    }

    /// Borrow the bounded runtime event buffer.
    pub fn event_buffer(&self) -> &Mutex<RuntimeEventBuffer> {
        &self.event_buffer
    }

    /// Borrow the shared hook coordinator.
    pub fn hook_coordinator(&self) -> &Arc<HookCoordinator> {
        &self.hook_coordinator
    }

    /// Borrow the provider runtime dispatcher.
    pub fn dispatcher(&self) -> &Arc<ProviderRuntimeDispatcher> {
        &self.dispatcher
    }

    /// Merge updated environment overrides (forwarded on `start-supervisor` /
    /// `restart-supervisor`) into the native execution launcher.
    pub fn merge_extra_env(&self, extra_env: &std::collections::BTreeMap<String, String>) {
        self.execd.merge_extra_env(extra_env);
    }

    /// Drain and close active sessions on `restart-supervisor` without
    /// permanently shutting down the native supervisor.
    pub fn reset_sessions(&self) {
        self.sessions_service.reset_sessions();
    }

    /// Cleanly shut down all native supervisor subsystems, shells, sessions,
    /// generation requests, providers, sidecar, watchers, LSP servers, MCP OAuth
    /// listeners, and execd custody connections. Idempotent.
    pub fn clean_shutdown(&self) {
        if self.disposed.swap(true, Ordering::SeqCst) {
            return;
        }
        self.generation_service.clean_shutdown();
        self.sessions_service.clean_shutdown();
        self.executor.clean_shutdown();
        self.terminal.clean_shutdown();
        self.git_workspace.clean_shutdown();
        self.forges.clean_shutdown();
        self.mcp.clean_shutdown();
        self.skills_plugins.clean_shutdown();
        self.detection_usage.clean_shutdown();
        let _ = self.execd.clean_shutdown();
    }
}

impl Drop for NativeSupervisor {
    fn drop(&mut self) {
        self.clean_shutdown();
    }
}

fn unreachable_empty_dispatcher() -> ProviderRuntimeDispatcher {
    #[allow(clippy::expect_used)]
    ProviderRuntimeDispatcher::from_manifests(Vec::new())
        .expect("empty ACP manifest list is always valid")
}

/// Dispatch `method` against `native` first when supported; fall back to
/// `bridge` for unmigrated Phase 6b procedures.
pub fn dispatch_native_or_bridge(
    native: Option<&NativeSupervisor>,
    bridge: Option<&crate::supervisor_bridge::SupervisorBridgeClient>,
    method: &str,
    payload: Value,
) -> Result<Value, crate::supervisor_bridge::SupervisorBridgeError> {
    if let Some(sup) = native
        && let Some(outcome) = sup.try_dispatch(method, &payload)
    {
        return outcome.map_err(crate::supervisor_bridge::SupervisorBridgeError::Reply);
    }
    match bridge {
        Some(client) => client.request(method, payload),
        None => Err(crate::supervisor_bridge::SupervisorBridgeError::Closed(
            "supervisor bridge is not configured".to_owned(),
        )),
    }
}
