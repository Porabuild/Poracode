//! Embedded Rust Supervisor Runtime for `poracode-hostd` (Phase 6a).
//!
//! Composes the native non-provider supervisor subsystems directly inside
//! `poracode-hostd` so desktop and standalone hosts boot and operate with zero
//! idle Node processes (`supervisor.cjs` is not launched on start; only
//! unmigrated Phase 6b thread/provider RPCs fall back lazily when configured):
//! - [`execd_client::ExecdClient`] & [`terminal::TerminalAndCoreService`]
//! - [`git_workspace::GitWorkspaceService`]
//! - [`forges::ForgeService`]
//! - [`mcp::McpService`]
//! - [`skills_plugins::SkillsPluginsService`]
//! - [`detection_usage::DetectionUsageService`]
//! - `poracode_supervisor` shared core (`SupervisorSessionRegistry`,
//!   `RuntimeEventBuffer`, `HookCoordinator`, `ProviderRuntimeDispatcher`)

pub mod detection_usage;
pub mod execd_client;
pub mod forges;
pub mod git_workspace;
pub mod mcp;
pub mod skills_plugins;
pub mod terminal;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use poracode_supervisor::{
    HookCoordinator, ProviderRuntimeDispatcher, RuntimeEventBuffer, SupervisorSessionRegistry,
};
use serde_json::Value;

use crate::db::EmbeddedDb;
use crate::events::EventBus;
use crate::scrollback::TerminalScrollbackPersistence;

use detection_usage::DetectionUsageService;
use execd_client::{ExecdClient, ExecdClientConfig};
use forges::ForgeService;
use git_workspace::GitWorkspaceService;
use mcp::McpService;
use skills_plugins::SkillsPluginsService;
use terminal::TerminalAndCoreService;

/// Embedded native Rust supervisor runtime hosted inside `poracode-hostd`.
pub struct NativeSupervisor {
    execd: Arc<ExecdClient>,
    terminal: TerminalAndCoreService,
    git_workspace: GitWorkspaceService,
    forges: ForgeService,
    mcp: McpService,
    skills_plugins: SkillsPluginsService,
    detection_usage: DetectionUsageService,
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
        Self::build(base_dir, db, events, scrollback, sessions, execd, None)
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
        Self::build(base_dir, db, events, scrollback, sessions, execd, None)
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
            base_dir, db, events, scrollback, sessions, execd, dispatcher,
        )
    }

    fn build(
        base_dir: PathBuf,
        db: Arc<EmbeddedDb>,
        events: Arc<EventBus>,
        scrollback: Arc<TerminalScrollbackPersistence<EmbeddedDb>>,
        sessions: Arc<SupervisorSessionRegistry>,
        execd: Arc<ExecdClient>,
        dispatcher: Option<Arc<ProviderRuntimeDispatcher>>,
    ) -> Self {
        let hook_coordinator = Arc::new(HookCoordinator::new());
        let subagent_registry = Arc::new(poracode_supervisor::SubagentRegistry::default());
        let terminal = TerminalAndCoreService::with_shared_registries(
            Arc::clone(&execd),
            Arc::clone(&events),
            Some(Arc::clone(&db)),
            Some(scrollback),
            subagent_registry,
            Arc::clone(&hook_coordinator),
        );
        let git_workspace = GitWorkspaceService::new(base_dir.clone(), Arc::clone(&events));
        let forges = ForgeService::new(base_dir.clone(), Arc::clone(&events));
        let mcp = McpService::new(base_dir.clone(), Arc::clone(&db), Arc::clone(&events));
        let skills_plugins = SkillsPluginsService::new(base_dir.clone(), Arc::clone(&events));
        let detection_usage = DetectionUsageService::new(base_dir, db, events);
        let dispatcher = dispatcher.unwrap_or_else(|| {
            Arc::new(
                ProviderRuntimeDispatcher::from_manifests(Vec::new())
                    .unwrap_or_else(|_| unreachable_empty_dispatcher()),
            )
        });
        Self {
            execd,
            terminal,
            git_workspace,
            forges,
            mcp,
            skills_plugins,
            detection_usage,
            sessions,
            event_buffer: Mutex::new(RuntimeEventBuffer::default()),
            hook_coordinator,
            dispatcher,
            disposed: AtomicBool::new(false),
        }
    }

    /// Whether any embedded Rust supervisor subsystem owns `method`.
    pub fn handles_method(&self, method: &str) -> bool {
        self.terminal.handles_method(method)
            || self.git_workspace.handles_method(method)
            || self.forges.handles_method(method)
            || self.mcp.handles_method(method)
            || self.skills_plugins.handles_method(method)
            || self.detection_usage.handles_method(method)
    }

    /// Attempt to dispatch `method` natively.
    ///
    /// Returns `Some(result)` if `NativeSupervisor` owns `method`, or `None` if
    /// the method still belongs to the legacy Node supervisor (Phase 6b).
    pub fn try_dispatch(&self, method: &str, payload: &Value) -> Option<Result<Value, String>> {
        if self.disposed.load(Ordering::Acquire) {
            if self.handles_method(method) {
                return Some(Err("Native supervisor has shut down.".to_owned()));
            }
            return None;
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

    /// Borrow the underlying [`ExecdClient`].
    pub fn execd(&self) -> &Arc<ExecdClient> {
        &self.execd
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

    /// Cleanly shut down all native supervisor subsystems, shells, watchers,
    /// LSP servers, MCP OAuth listeners, and execd custody connections. Idempotent.
    pub fn clean_shutdown(&self) {
        if self.disposed.swap(true, Ordering::SeqCst) {
            return;
        }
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
