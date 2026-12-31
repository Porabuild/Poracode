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
mod acp_sign_in;
pub(crate) mod agent_cli;
pub mod binary_exec;
mod browser_mcp;
mod claude_mcp;
mod claude_profile;
mod context_windows;
pub(crate) mod crossagent_compact;
pub(crate) mod crossagent_continue;
pub(crate) mod crossagent_crew;
pub(crate) mod crossagent_instructions;
pub(crate) mod crossagent_mcp;
pub(crate) mod crossagent_preferences;
pub(crate) mod crossagent_ranking;
pub(crate) mod crossagent_report;
pub(crate) mod crossagent_spawn;
pub(crate) mod crossagent_workflow;
pub mod detection;
pub mod detection_usage;
pub mod execd_client;
pub mod forges;
mod forges_bitbucket_azure;
pub mod generation;
pub mod git_admission;
pub mod git_workspace;
mod hex_voice;
pub(crate) mod hook_plugins;
pub mod launch_guard;
mod link_metadata;
mod lsp;
pub mod mcp;
mod pi_mcp;
mod plugin_mcp;
mod private_mcp;
pub mod providers;
pub(crate) mod request_forms;
mod session_import;
pub mod sessions;
pub mod sidecar_host;
mod skill_entries;
pub mod skills_plugins;
pub(crate) mod subagent_runs;
mod subagent_tile;
pub mod terminal;
mod terminal_buffer;
mod terminal_mcp;
pub(crate) mod thread_folders;
mod thread_moves;
mod thread_repositories;
pub mod usage;
pub(crate) mod user_mcp;
pub mod wsl;
mod wsl_launch;
mod wsl_mcp;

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

const HOST_ONLY_ENV: &[&str] = &[
    "PORACODE_HOSTD_FRAMED_IPC_TOKEN",
    "PORACODE_HOSTD_SUPERVISOR_FRAMED_TOKEN",
    "PORACODE_HOSTD_HOOK_SECRET",
    "PORACODE_HOSTD_RELAY_SECRET",
    "PORACODE_HOSTD_RELAY_ORIGIN_SECRET",
    "PORACODE_SECRET_STORAGE_KEY",
    "PORACODE_COMPUTER_USE_MCP_TOKEN",
    "PORACODE_COMPUTER_USE_MCP_URL",
    "PORACODE_BROWSER_MCP_TOKEN",
    "PORACODE_BROWSER_MCP_URL",
    "PORACODE_CHROME_MCP_TOKEN",
    "PORACODE_CHROME_MCP_URL",
];

pub fn host_only_env(name: &str) -> bool {
    poracode_hello::launch::host_only(name)
        || HOST_ONLY_ENV
            .iter()
            .any(|key| name.eq_ignore_ascii_case(key))
}

fn remove_host_only_env(
    command: &mut std::process::Command,
    keys: impl IntoIterator<Item = std::ffi::OsString>,
) {
    for key in keys {
        if key.to_str().is_some_and(host_only_env) {
            command.env_remove(key);
        }
    }
}

/// Internal: some checkpoints were deleted, so their snapshot refs can go.
pub(crate) const CLEAN_UP_CHECKPOINTS: &str = "cleanUpCheckpoints";
/// Internal: the repositories of a checkout, with their uncommitted changes.
pub(crate) const DESCRIBE_REPOSITORIES: &str = "describeRepositories";
/// Internal: removes a thread folder that the host recorded. Answers `null` for
/// an ordinary worktree, else the removed checkouts with their branches.
pub(crate) const REMOVE_THREAD_FOLDER: &str = "removeThreadFolder";
/// Internal: refuses if removing that folder would lose work.
pub(crate) const CHECK_THREAD_FOLDER: &str = "checkThreadFolder";
/// Internal: a project was deleted, so the folder Poracode made for it can go.
pub(crate) const REMOVE_PROJECT_FOLDER: &str = "removeProjectFolder";

/// Embedded native Rust supervisor runtime hosted inside `poracode-hostd`.
pub struct NativeSupervisor {
    db: Arc<EmbeddedDb>,
    attachments_dir: PathBuf,
    execd: Arc<ExecdClient>,
    sidecar: Arc<SidecarManager>,
    executor: Arc<ProviderExecutor>,
    terminal: Arc<TerminalAndCoreService>,
    subagent_runs: Arc<subagent_runs::SubagentRuns>,
    workflows: Arc<crossagent_workflow::Workflows>,
    events: Arc<EventBus>,
    settings: Option<Arc<crate::settings_authority::SettingsAuthority>>,
    git_workspace: Arc<GitWorkspaceService>,
    repositories: Arc<crate::repositories::Repositories>,
    checkpoints: crate::repositories::checkpoint_set::CheckpointSet,
    worktree_set: Arc<crate::repositories::worktree_set::WorktreeSet>,
    forges: Arc<ForgeService>,
    mcp: Arc<McpService>,
    app_controls: Mutex<Option<Arc<crate::app_controls::AppControlsMcpServer>>>,
    skills_plugins: Arc<SkillsPluginsService>,
    detection_usage: DetectionUsageService,
    sessions_service: Arc<ThreadSessionService>,
    generation_service: Arc<GenerationService>,
    sessions: Arc<SupervisorSessionRegistry>,
    event_buffer: Mutex<RuntimeEventBuffer>,
    hook_coordinator: Arc<HookCoordinator>,
    dispatcher: Arc<ProviderRuntimeDispatcher>,
    disposed: AtomicBool,
}

impl NativeSupervisor {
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
            base_dir,
            db,
            events,
            scrollback,
            sessions,
            execd,
            None,
            None,
            None,
            launch_guard::LaunchGuard::default(),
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
            base_dir,
            db,
            events,
            scrollback,
            sessions,
            execd,
            dispatcher,
            None,
            None,
            launch_guard::LaunchGuard::default(),
        )
    }

    /// New worktrees go to the user's `~/.poracode/worktrees`. Only the host
    /// process asks for this; tests keep them in their own data root.
    pub fn use_user_worktree_folder(&self) {
        self.git_workspace.use_user_worktree_home();
    }

    /// No usage credential is read and no quota is asked for. Call before
    /// serving requests.
    pub fn disable_usage_collection(&self) {
        self.detection_usage.disable_usage_collection();
    }

    /// Clears status hooks whose forwarder is gone from the user's own hook
    /// files, in the background. Only a host serving one of the app's data
    /// roots in the user's home does.
    pub fn repair_user_hooks(&self, data_root: &std::path::Path) {
        hook_plugins::HookPlugins::new(data_root.to_path_buf(), None).repair_dead_in_background();
    }

    /// Keeps skill folders under `home`. Tests use it so that launching a
    /// thread never writes into the developer's own provider folders.
    #[doc(hidden)]
    pub fn set_skill_home(&self, home: PathBuf) {
        self.skills_plugins.set_user_home(home);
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
            launch_guard::LaunchGuard::default(),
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
        launch_guard: launch_guard::LaunchGuard,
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
            launch_guard,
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
        launch_guard: launch_guard::LaunchGuard,
    ) -> Self {
        let hook_coordinator = Arc::new(HookCoordinator::new());
        let host_events = Arc::clone(&events);
        let host_settings = settings.clone();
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
        let forges = Arc::new(ForgeService::new(base_dir.clone()));
        let mut mcp = McpService::new(base_dir.clone(), Arc::clone(&db), Arc::clone(&events));
        if let Some(auth) = &settings {
            mcp = mcp.with_settings(Arc::clone(auth));
        }
        let mcp = Arc::new(mcp);
        let mut detection_usage =
            DetectionUsageService::new(base_dir.clone(), Arc::clone(&db), Arc::clone(&events));
        if let Some(auth) = &settings {
            detection_usage = detection_usage.with_settings(Arc::clone(auth));
        }
        let skills_plugins = Arc::new(
            SkillsPluginsService::new(base_dir.clone(), Arc::clone(&events))
                .with_mcp(Arc::clone(&mcp))
                .with_agent_versions({
                    let statuses = detection_usage.routing_statuses();
                    move |agent_kind| detection_usage::accepted_version(&statuses, agent_kind)
                })
                .with_disabled_skill_names({
                    let statuses = detection_usage.routing_statuses();
                    move |agent_kind, distro| {
                        detection_usage::disabled_skill_names(&statuses, agent_kind, distro)
                    }
                })
                .with_installed_plugins(shared_setting(&settings, &db, "installedPlugins"))
                .with_agent_instances(shared_setting(&settings, &db, "agentInstances")),
        );
        let plugins = Arc::downgrade(&skills_plugins);
        mcp.set_plugin_sign_in(move |request| {
            plugins
                .upgrade()
                .ok_or_else(|| "Supervisor is shutting down.".to_owned())?
                .dispatch("pluginAccounts", request)
        });
        let terminal = Arc::new(terminal.with_routing_statuses(detection_usage.routing_statuses()));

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
        let mut sidecar_cfg = sidecar_config.unwrap_or_else(|| {
            let mut cfg = SidecarHostConfig::new();
            if let Some(script) = SidecarManager::resolve_sidecar_script(None) {
                cfg = cfg.with_script_path(script);
            }
            cfg
        });
        sidecar_cfg.data_dir = Some(base_dir.clone());
        detection_usage.sidecar_config = Some(sidecar_cfg.clone());
        let sidecar = Arc::new(SidecarManager::new(sidecar_cfg));
        let executor = Arc::new(
            ProviderExecutor::new(
                Arc::clone(&execd),
                Arc::clone(&sidecar),
                Arc::clone(&dispatcher),
            )
            .with_diagnostics(detection_usage.diagnostics_source())
            .with_launch_guard(launch_guard),
        );
        let subagent_runs = Arc::new(subagent_runs::SubagentRuns::new(
            Arc::clone(terminal.subagent_registry()),
            Arc::clone(&executor),
        ));
        let workflows = Arc::new(crossagent_workflow::Workflows::new(Arc::clone(
            &subagent_runs,
        )));
        let generation_db = Arc::clone(&db);
        let generation_settings = settings.clone();
        let generation_events = Arc::clone(&events);
        let repository_events = Arc::clone(&events);
        let attachments_dir = base_dir.join("attachments");
        let sessions_service = Arc::new(ThreadSessionService::with_settings(
            base_dir.clone(),
            db,
            settings,
            events,
            Arc::clone(&scrollback),
            Arc::clone(&sessions),
            Arc::clone(&hook_coordinator),
            Arc::clone(&executor),
        ));
        let git_workspace = Arc::new(GitWorkspaceService::new(
            base_dir,
            Arc::clone(&generation_events),
            {
                let sessions = Arc::clone(&sessions_service);
                let terminal = Arc::clone(&terminal);
                let executor = Arc::clone(&executor);
                move |path| {
                    let agents = sessions.close_worktree_sessions(path);
                    let shells = terminal.close_worktree_terminals(path);
                    let providers = executor.close_worktree_providers(path);
                    agents.and(shells).and(providers)
                }
            },
        ));
        git_workspace.enable_live_git(Arc::clone(&generation_db));
        {
            let sessions = Arc::clone(&sessions_service);
            detection_usage.close_sessions_with(move |kind| sessions.close_agent_sessions(kind));
        }
        sessions_service.set_mcp(Arc::clone(&mcp));
        sessions_service.set_delegated_runs(Arc::clone(&subagent_runs));
        sessions_service.set_plugins(Arc::clone(&skills_plugins));
        let generation_service = GenerationService::new(Arc::clone(&executor), scrollback)
            .with_db(Arc::clone(&generation_db))
            .with_profiles(Arc::clone(&sessions_service) as _)
            .with_settings(generation_settings)
            .with_settings_events(generation_events)
            .with_experiments(Arc::clone(&git_workspace));
        let generation_service = Arc::new(generation_service);
        forges.set_review_guide_writer(Arc::clone(&generation_service) as _);
        let repositories = Arc::new(crate::repositories::Repositories::new(
            Arc::clone(&generation_db),
            repository_events,
        ));
        git_workspace.use_repositories(Arc::clone(&repositories));
        let checkpoints = crate::repositories::checkpoint_set::CheckpointSet::new(
            Arc::clone(&generation_db),
            Arc::clone(&repositories),
            Arc::clone(&git_workspace),
        );
        checkpoints.recover();
        let worktree_set = crate::repositories::worktree_set::WorktreeSet::new(
            Arc::clone(&generation_db),
            Arc::clone(&repositories),
            Arc::clone(&git_workspace),
            host_settings.clone(),
            Arc::clone(&host_events),
        );
        worktree_set.recover();
        let worktree_set = Arc::new(worktree_set);
        sessions_service.set_repositories(Arc::clone(&worktree_set));

        Self {
            db: Arc::clone(&generation_db),
            attachments_dir,
            execd,
            sidecar,
            executor,
            subagent_runs,
            workflows,
            events: host_events,
            settings: host_settings,
            terminal,
            git_workspace,
            repositories,
            checkpoints,
            worktree_set,
            forges,
            mcp,
            app_controls: Mutex::new(None),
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

    /// Where this host keeps each chat's attachments.
    pub(crate) fn attachments_dir(&self) -> &std::path::Path {
        &self.attachments_dir
    }

    /// Register the loopback app-controls ingress for session-scoped grants.
    pub fn set_app_controls(&self, server: Arc<crate::app_controls::AppControlsMcpServer>) {
        self.sessions_service.set_app_controls(Arc::clone(&server));
        *self.app_controls.lock().unwrap_or_else(|p| p.into_inner()) = Some(server);
    }

    /// Whether any embedded Rust supervisor subsystem owns `method`.
    pub fn handles_method(&self, method: &str) -> bool {
        method == "cancelCrossagentRun"
            || method == "resolveLinkMetadata"
            || self.sessions_service.handles_method(method)
            || self.generation_service.handles_method(method)
            || self.terminal.handles_method(method)
            || self.git_workspace.handles_method(method)
            || self.repositories.handles_method(method)
            || crate::repositories::worktree_set::WorktreeSet::handles_method(method)
            || method == thread_moves::MOVE_THREAD
            || matches!(
                method,
                CLEAN_UP_CHECKPOINTS
                    | DESCRIBE_REPOSITORIES
                    | REMOVE_THREAD_FOLDER
                    | CHECK_THREAD_FOLDER
                    | REMOVE_PROJECT_FOLDER
            )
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
        if method == "cancelCrossagentRun" {
            let result = (|| {
                let parent = payload["threadId"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or("threadId is required")?;
                let run = payload["runId"]
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 128)
                    .ok_or("runId is required")?;
                self.subagent_runs.cancel(parent, run)?;
                Ok(Value::Null)
            })();
            return Some(result);
        }
        if let Some(thread_id) = payload.get("threadId").and_then(Value::as_str) {
            match method {
                "closeThread" | "closeThreadConfirmed" => {
                    match self.terminal.close_shell(thread_id) {
                        Ok(None) => {}
                        Ok(Some(confirmed)) if method == "closeThreadConfirmed" => {
                            return Some(Ok(json!({ "confirmed": confirmed })));
                        }
                        // Ordinary close requests retirement. Only the confirmed
                        // variant reports proof; an unresolved shell keeps its slot.
                        Ok(Some(_)) => return Some(Ok(Value::Null)),
                        Err(error) => return Some(Err(error)),
                    }
                }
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
        if method == "getResourceAdmissionStatus" {
            return Some(Ok(self.terminal.get_resource_admission_status(
                self.sessions_service.agent_usage(),
                self.generation_service.generation_usage(),
            )));
        }
        if self.terminal.handles_method(method) {
            return Some(self.terminal.dispatch(method, payload));
        }
        if method == "resolveLinkMetadata" {
            return Some(self.resolve_link_metadata(payload));
        }
        if method == "createExperimentWorktrees"
            && let Err(error) = self.refuse_experiment_of_several(payload)
        {
            return Some(Err(error.message));
        }
        // Held until the worktrees exist, so a project removal takes them too.
        let _preparing = if method == "createExperimentWorktrees" {
            match crate::experiment_guard::check_preparation(&self.db, payload) {
                Ok(claim) => Some(claim),
                Err(error) => return Some(Err(error.message)),
            }
        } else {
            None
        };
        if method == "cloneRepo" {
            return Some(self.git_workspace.clone_repo(payload, Some(&self.forges)));
        }
        if method == "gitProjectSnapshot" {
            let forges = Some(self.forges.as_ref());
            return Some(
                self.git_workspace
                    .handle_git_project_snapshot(payload, forges),
            );
        }
        if method == "gitReconcileTrackingRef" {
            let forges = Some(self.forges.as_ref());
            return Some(
                self.git_workspace
                    .handle_git_reconcile_tracking_ref(payload, forges),
            );
        }
        if method == REMOVE_PROJECT_FOLDER {
            self.worktree_set
                .remove_project_folder(&payload["location"]);
            return Some(Ok(Value::Null));
        }
        if method == CLEAN_UP_CHECKPOINTS {
            self.checkpoints.clean_up_soon();
            return Some(Ok(Value::Null));
        }
        if method == DESCRIBE_REPOSITORIES {
            let project = payload["projectId"].as_str().unwrap_or_default();
            let described = self.checkpoints.describe(
                project,
                &payload["projectLocation"],
                payload["changes"] == true,
            );
            return Some(described.map_err(|error| error.message));
        }
        if let Some(outcome) = self.run_repository_procedure(method, payload) {
            return Some(outcome.map_err(|error| error.message));
        }
        if self.git_workspace.handles_method(method) {
            return Some(self.git_workspace.dispatch(method, payload));
        }
        if method == "forgeGetPrForBranch"
            && let Some(limit) = payload["withinMs"].as_u64()
        {
            let limit = std::time::Duration::from_millis(limit);
            return Some(self.forges.get_pr_for_branch_within(payload, limit));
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

    /// Whether a chat thread of this agent could lead a crew in this project.
    /// An agent nothing is known about counts as able to.
    pub(crate) fn can_lead_crew(&self, agent_kind: &str, location: &Value) -> bool {
        self.sessions_service.can_lead_crew(agent_kind, location)
    }

    pub(crate) fn dispatch_thread_command(
        &self,
        method: &str,
        payload: &Value,
    ) -> Result<Value, sessions::ThreadCommandError> {
        if self.disposed.load(Ordering::Acquire) {
            return Err("Native supervisor has shut down.".to_owned().into());
        }
        self.sessions_service
            .dispatch_thread_command(method, payload)
    }

    /// Alias for [`Self::try_dispatch`].
    pub fn dispatch(&self, method: &str, payload: &Value) -> Option<Result<Value, String>> {
        self.try_dispatch(method, payload)
    }

    /// Stop the memory runs in progress, ahead of a host shutdown.
    pub(crate) fn cancel_memory_text(&self) {
        self.generation_service.cancel_memory_text();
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

    pub fn flush_runtime_events(&self, thread_id: &str) {
        self.sessions_service.flush_runtime_events(thread_id);
    }

    pub(crate) fn subagent_runs(&self) -> &Arc<subagent_runs::SubagentRuns> {
        &self.subagent_runs
    }

    pub(crate) fn workflows(&self) -> &Arc<crossagent_workflow::Workflows> {
        &self.workflows
    }

    /// Saved routes and remembered choices of delegation.
    pub(crate) fn crossagent_preferences(&self) -> crossagent_preferences::Preferences<'_> {
        crossagent_preferences::Preferences {
            settings: self.settings.as_deref(),
            events: &self.events,
        }
    }

    pub(crate) fn crossagent_parent(
        &self,
        thread_id: &str,
        grant_id: &str,
    ) -> Option<sessions::child_launch::ParentThread> {
        let parent = self
            .sessions_service
            .crossagent_parent(thread_id, grant_id)?;
        self.subagent_runs
            .declare_parent(thread_id, &parent.provider_id);
        Some(parent)
    }

    /// The `initialize` instructions for a delegation grant.
    pub(crate) fn crossagent_instructions(
        &self,
        thread_id: &str,
        grant_id: &str,
        crew_tool: bool,
    ) -> String {
        let (config, guide) = self
            .sessions_service
            .crossagent_briefing(thread_id, grant_id);
        crossagent_instructions::instructions(
            crossagent_crew::Crew::parse(&config).as_ref(),
            crew_tool,
            guide.as_deref(),
        )
    }

    /// Open a child of `parent` for each request. Every launch is prepared
    /// first, so one that cannot be starts none.
    pub(crate) fn delegate(
        &self,
        parent: &sessions::child_launch::ParentThread,
        grant_id: &str,
        requests: &[crossagent_spawn::Delegation],
    ) -> Result<Vec<String>, String> {
        let registry = self.crossagent_registry();
        let max = registry.limits().max_active_per_parent;
        if registry.active_count_for_parent(&parent.thread_id) + requests.len() > max {
            return Err(format!(
                "At most {max} delegated runs may be active at once."
            ));
        }
        let mut prepared = Vec::with_capacity(requests.len());
        for request in requests {
            let mut attempts = Vec::with_capacity(request.targets.len());
            for agent in &request.targets {
                let launch = self.sessions_service.child_launch(
                    parent,
                    &uuid::Uuid::new_v4().to_string(),
                    &sessions::child_launch::ChildRequest {
                        provider: &agent.provider,
                        model: &agent.model,
                        effort: agent.effort.as_deref(),
                        fast: agent.fast,
                        context_size: agent.context_size.as_deref(),
                        runtime_variant: agent.runtime_variant.as_deref(),
                        title: Some(&request.label),
                        resume: request.resume.as_deref(),
                    },
                )?;
                attempts.push(subagent_runs::Attempt {
                    launch,
                    prompt: request.prompt(&agent.model),
                    agent: agent.clone(),
                });
            }
            prepared.push(attempts);
        }
        let mut run_ids = Vec::with_capacity(requests.len());
        for (request, attempts) in requests.iter().zip(prepared) {
            let sessions = Arc::downgrade(&self.sessions_service);
            let thread_id = parent.thread_id.clone();
            let admission = Arc::downgrade(&self.sessions_service);
            let spawned = self.subagent_runs.spawn(
                &parent.thread_id,
                Arc::clone(&parent.revoked),
                subagent_runs::RunRequest {
                    label: request.label.clone(),
                    attempts,
                    retry_any: request.retry_any,
                    resumed: request.resume.is_some(),
                    spec: request.spec.clone(),
                    admit: Some(Box::new(move |child_id: &str| {
                        let sessions = admission
                            .upgrade()
                            .ok_or("Thread session service has shut down.")?;
                        Ok(Box::new(sessions.admit_delegated(child_id)?) as Box<dyn Send>)
                    })),
                    emit: Box::new(move |event| {
                        if let Some(sessions) = sessions.upgrade() {
                            sessions.emit_delegated(&thread_id, event);
                        }
                    }),
                },
            );
            match spawned {
                Ok(run_id) => run_ids.push(run_id),
                Err(message) => {
                    for run_id in &run_ids {
                        self.subagent_runs.cancel(&parent.thread_id, run_id)?;
                    }
                    return Err(message);
                }
            }
        }
        // The parent may have narrowed while the children were being prepared.
        match self.crossagent_parent(&parent.thread_id, grant_id) {
            Some(now) => self.subagent_runs.cap(&parent.thread_id, now.access()),
            None => {
                for run_id in &run_ids {
                    self.subagent_runs.cancel(&parent.thread_id, run_id)?;
                }
            }
        }
        Ok(run_ids)
    }

    /// Correct a working run, or continue a completed one in its session.
    /// Returns the run to wait for and, for a continuation, the run it
    /// follows.
    pub(crate) fn steer_delegated(
        &self,
        parent: &sessions::child_launch::ParentThread,
        grant_id: &str,
        run_id: &str,
        prompt: &str,
        name: Option<&str>,
    ) -> Result<(String, Option<String>), String> {
        if self.subagent_runs.is_working(&parent.thread_id, run_id) {
            self.subagent_runs
                .steer(&parent.thread_id, run_id, prompt)?;
            return Ok((run_id.to_owned(), None));
        }
        let finished = self
            .subagent_runs
            .take_finished(&parent.thread_id, run_id)
            .ok_or(
                "Only your working runs, or completed ones not yet continued, can be steered.",
            )?;
        let label = match (name, finished.label.split_once(" — ")) {
            (Some(name), Some((_, agent))) => format!("{name} — {agent}"),
            _ => finished.label.clone(),
        };
        let request = crossagent_spawn::Delegation::continuation(
            finished.agent.clone(),
            label,
            finished.session.clone(),
            prompt,
            finished.spec.clone(),
        );
        match self.delegate(parent, grant_id, std::slice::from_ref(&request)) {
            Ok(mut ids) => {
                let next = ids.pop().ok_or("The continuation did not start.")?;
                Ok((next, Some(run_id.to_owned())))
            }
            Err(message) => {
                self.subagent_runs.restore_finished(run_id, finished);
                Err(message)
            }
        }
    }

    pub(crate) fn crossagent_registry(&self) -> Arc<poracode_supervisor::SubagentRegistry> {
        Arc::clone(self.terminal.subagent_registry())
    }

    /// The ranked roster for a task with these tags.
    pub(crate) fn crossagent_catalog(&self, tags: &[String]) -> Value {
        self.terminal.crossagent_catalog(tags)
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

    pub(crate) fn repositories(&self) -> &crate::repositories::Repositories {
        &self.repositories
    }

    /// Procedures that concern the repositories of a project or thread, with
    /// their typed errors. `None` for any other, and for a checkpoint of a
    /// thread with one repository.
    pub(crate) fn run_repository_procedure(
        &self,
        method: &str,
        payload: &Value,
    ) -> Option<crate::command::Outcome<Value>> {
        if let Some(outcome) = self.checkpoints.run(method, payload) {
            return Some(outcome);
        }
        if method == thread_moves::MOVE_THREAD {
            return Some(self.move_thread_to_repository_worktree(payload, false));
        }
        if method == "addWorktreeRepositories" {
            return Some(self.add_worktree_repositories(payload, None));
        }
        if method == "relocateProject" {
            let outcome = self.worktree_set.relocate(payload)?;
            if outcome.is_ok() {
                // Watching fails for a plain folder; its repositories follow
                // with the next list.
                let _ = self.git_workspace.dispatch(
                    "gitWatchProject",
                    &json!({ "projectId": payload["projectId"],
                        "projectLocation": payload["newLocation"] }),
                );
            }
            return Some(outcome);
        }
        if method == "gitRemoveWorktree" {
            return self.worktree_set.remove_requested(payload);
        }
        if matches!(method, REMOVE_THREAD_FOLDER | CHECK_THREAD_FOLDER) {
            return Some(self.remove_thread_folder(method, payload));
        }
        let outcome = self
            .worktree_set
            .run(method, payload)
            .or_else(|| self.repositories.run(method, payload))?;
        if outcome.is_ok()
            && let Some(project) = payload["projectId"].as_str()
        {
            self.git_workspace.watch_repositories(project);
        }
        Some(outcome)
    }

    /// A candidate checkout holds the project's own repository only. Comparing
    /// candidates without the others would mislead, so it is refused.
    fn refuse_experiment_of_several(&self, payload: &Value) -> crate::command::Outcome<()> {
        let project = self
            .db
            .execute_op(
                "read_project_by_location",
                &json!({ "location": payload["projectLocation"] }),
            )
            .map_err(|error| {
                crate::command::CommandError::new(500, "database_error", error.message)
            })?;
        match project["id"].as_str() {
            Some(id) if self.worktree_set.has_several(id)? => {
                Err(crate::command::CommandError::new(
                    409,
                    "repository_experiment_unsupported",
                    "Experiments work only in projects with one repository.",
                ))
            }
            _ => Ok(()),
        }
    }

    fn remove_thread_folder(
        &self,
        method: &str,
        payload: &Value,
    ) -> crate::command::Outcome<Value> {
        let location = crate::repositories::parse_location(&payload["projectLocation"]);
        let (Some(location), Some(path)) = (location, payload["path"].as_str()) else {
            return Err(crate::command::CommandError::new(
                400,
                "invalid_request",
                "A project and a folder are required.",
            ));
        };
        let confirmed = crate::repositories::worktree_set::ConfirmedWork::read(payload)?;
        if method == CHECK_THREAD_FOLDER {
            let at_risk = self
                .worktree_set
                .check_removal(&location, path, &confirmed)?;
            return Ok(json!({ "workAtRisk": at_risk }));
        }
        let removed = self.worktree_set.remove(&location, path, &confirmed)?;
        Ok(json!(removed))
    }

    pub(crate) fn checkpoints(&self) -> &crate::repositories::checkpoint_set::CheckpointSet {
        &self.checkpoints
    }

    pub(crate) fn git_workspace(&self) -> &GitWorkspaceService {
        &self.git_workspace
    }

    /// Borrow the terminal & core service.
    pub fn terminal(&self) -> &TerminalAndCoreService {
        &self.terminal
    }

    /// The runtime events that replay one saved CLI conversation.
    pub(crate) fn session_import_events(
        &self,
        params: &Value,
    ) -> Result<(usize, Vec<Value>), String> {
        self.detection_usage.session_import_events(params)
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

    /// The host is exiting: stop looking for agents and end the ones being asked
    /// about themselves. `clean_shutdown` follows once running requests end.
    pub fn begin_shutdown(&self) {
        self.detection_usage.begin_shutdown();
        #[cfg(unix)]
        detection::live_probes::stop_live_probes();
    }

    /// Cleanly shut down all native supervisor subsystems, shells, sessions,
    /// generation requests, providers, sidecar, watchers, LSP servers, MCP OAuth
    /// listeners, and execd custody connections. Idempotent.
    pub fn clean_shutdown(&self) {
        if self.disposed.swap(true, Ordering::SeqCst) {
            return;
        }
        self.generation_service.clean_shutdown();
        self.workflows.dispose();
        // While parent threads can still record how their children ended.
        if !self.subagent_runs.shutdown() {
            eprintln!("Subagent providers are still retiring after shutdown timeout");
        }
        self.sessions_service.clean_shutdown();
        if let Some(server) = self
            .app_controls
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take()
        {
            server.stop();
        }
        self.executor.clean_shutdown();
        self.terminal.clean_shutdown();
        self.checkpoints.stop();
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
///
/// The host's own callers (app controls, schedules, housekeeping) send through
/// here, so a send or start of theirs waits out a checkpoint revert like a
/// client's does.
pub fn dispatch_native_or_bridge(
    native: Option<&NativeSupervisor>,
    bridge: Option<&crate::supervisor_bridge::SupervisorBridgeClient>,
    method: &str,
    payload: Value,
) -> Result<Value, crate::supervisor_bridge::SupervisorBridgeError> {
    let thread_lock =
        crate::desktop_ipc::supervisor_launcher::ThreadProcedureLock::new(method, &payload);
    let _thread_guard = thread_lock
        .as_ref()
        .map(crate::desktop_ipc::supervisor_launcher::ThreadProcedureLock::guard);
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

/// Reads one shared setting on demand; null when settings cannot be read.
fn shared_setting(
    settings: &Option<Arc<crate::settings_authority::SettingsAuthority>>,
    db: &Arc<crate::db::EmbeddedDb>,
    key: &'static str,
) -> impl Fn() -> serde_json::Value + Send + Sync + 'static {
    let (settings, db) = (settings.clone(), Arc::clone(db));
    move || {
        crate::settings_authority::read_compat_shared_object(settings.as_deref(), Some(&db))
            .map_or(serde_json::Value::Null, |(mut settings, _)| {
                settings[key].take()
            })
    }
}
