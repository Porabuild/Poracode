//! Native terminal session manager and core supervisor RPC service for
//! `poracode-hostd`.
//!
//! Owns:
//! - Live interactive shells (`startShell`, `writeTerminal`, `resizeTerminal`,
//!   `readTerminalScrollback`, `readTerminalSize`, `readTerminalSnapshot`,
//!   `getTerminalShellSnapshots`, `controlWorkspaceTerminal`, `listTerminals`,
//!   `readThreadBackgroundTasks`) backed by [`ExecdClient`] /
//!   `DirectProcessExecution` with 200,000-UTF-16-char bounded in-memory
//!   scrollback, [`TerminalScrollbackPersistence<EmbeddedDb>`] write-back, and
//!   [`EventBus`] live publication (`terminal-data`, `terminal-status`,
//!   `terminal-osc`, `terminal-exited`, plus `thread-output` / `thread-exited`
//!   / `thread-reset`).
//! - Host utility procedures (`getResourceAdmissionStatus`, `listWslDistros`,
//!   `getAvailableWindowsShells`, `resolveLinkMetadata`).
//! - Workflow transcript and agent chat readers (`workflowGetRun`,
//!   `workflowAgentChat`).
//! - Cross-agent coordination (`getCrossagentRouting`,
//!   `confirmCrossagentRoutingOverride`, `confirmSupervisorSettingsEdits`,
//!   `cancelCrossagentRun`) backed by [`SubagentRegistry`] and
//!   [`HookCoordinator`].

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use poracode_supervisor::HookCoordinator;
use poracode_supervisor::subagents::SubagentRegistry;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use super::execd_client::{
    ExecdClient, ExecdExecutionHandle, ExecdOutputChunk, ExecdStartParams, ExecutionCallbacks,
    StartMode,
};
use super::terminal_buffer::{LiveScrollbackRing, Utf8StreamBuffer};
use crate::db::EmbeddedDb;
use crate::events::EventBus;
use crate::scrollback::{
    MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS, MAX_TERMINAL_COLS, MIN_TERMINAL_COLS, StreamCommitRef,
    TerminalColumnChange, TerminalScrollbackPersistence, utf16_len,
};

/// Maximum in-memory live scrollback retained per terminal (UTF-16 code units).
pub const MAX_TERMINAL_SCROLLBACK_CHARS: usize = MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS;
/// Maximum UTF-16 code units returned by `controlWorkspaceTerminal` `"read"`.
pub const WORKSPACE_TERMINAL_READ_LIMIT: usize = 50_000;
/// Default PTY width when the client has not measured yet.
pub const DEFAULT_TERMINAL_COLS: u16 = 120;
/// Default PTY height when the client has not measured yet.
pub const DEFAULT_TERMINAL_ROWS: u16 = 30;
const MAX_RETAINED_SHELL_SNAPSHOTS: usize = 64;
const RETAINED_SHELL_TTL: Duration = Duration::from_secs(5 * 60);
const OVERLOAD_RETRY_AFTER_MS: u64 = 1_000;

/// All supervisor IPC procedure names handled by [`TerminalAndCoreService`].
pub const TERMINAL_AND_CORE_METHODS: [&str; 19] = [
    "startShell",
    "writeTerminal",
    "resizeTerminal",
    "readTerminalScrollback",
    "readTerminalSize",
    "readTerminalSnapshot",
    "getTerminalShellSnapshots",
    "controlWorkspaceTerminal",
    "listTerminals",
    "readThreadBackgroundTasks",
    "getResourceAdmissionStatus",
    "listWslDistros",
    "getAvailableWindowsShells",
    "resolveLinkMetadata",
    "workflowGetRun",
    "workflowAgentChat",
    "getCrossagentRouting",
    "confirmCrossagentRoutingOverride",
    "confirmSupervisorSettingsEdits",
];

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

// ---------------------------------------------------------------------------
// Streaming UTF-8 decoder & bounded UTF-16 scrollback ring
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Session and snapshot types
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ProjectLocation {
    Windows {
        path: String,
        #[serde(rename = "remoteServerId", skip_serializing_if = "Option::is_none")]
        remote_server_id: Option<String>,
    },
    Wsl {
        distro: String,
        #[serde(rename = "linuxPath")]
        linux_path: String,
        #[serde(rename = "uncPath")]
        unc_path: String,
        #[serde(rename = "remoteServerId", skip_serializing_if = "Option::is_none")]
        remote_server_id: Option<String>,
    },
    Posix {
        path: String,
        #[serde(rename = "remoteServerId", skip_serializing_if = "Option::is_none")]
        remote_server_id: Option<String>,
    },
}

const TERMINAL_ACK_BATCH_BYTES: u64 = 64 * 1024;

struct LiveTerminalSession {
    id: String,
    instance_id: String,
    is_shell: bool,
    project_location: Option<ProjectLocation>,
    worktree_path: Option<String>,
    start_in_home: bool,
    cols: u16,
    rows: u16,
    scrollback: LiveScrollbackRing,
    utf8: Utf8StreamBuffer,
    exited: bool,
    exit_code: Option<i32>,
    latest_title: Option<String>,
    latest_cwd: Option<String>,
    report_workspace_close: bool,
    handle: Option<Arc<ExecdExecutionHandle>>,
    last_acked_gen_id: Option<String>,
    last_acked_byte: u64,
    latest_unacked_commit: Option<(String, u64)>,
}

impl LiveTerminalSession {
    fn pending_output_ack(&mut self, generation: &str, high_water: u64) -> Option<(String, u64)> {
        self.latest_unacked_commit = Some((generation.to_owned(), high_water));
        if self.last_acked_gen_id.as_deref() != Some(generation)
            || high_water.saturating_sub(self.last_acked_byte) >= TERMINAL_ACK_BATCH_BYTES
        {
            Some((generation.to_owned(), high_water))
        } else {
            None
        }
    }

    fn output_ack_sent(&mut self, generation: &str, high_water: u64) {
        if self
            .latest_unacked_commit
            .as_ref()
            .is_some_and(|(current, byte)| current == generation && *byte >= high_water)
            && (self.last_acked_gen_id.as_deref() != Some(generation)
                || high_water > self.last_acked_byte)
        {
            self.last_acked_gen_id = Some(generation.to_owned());
            self.last_acked_byte = high_water;
        }
    }
}

#[derive(Clone)]
struct RetainedTerminalSnapshot {
    generation: String,
    from_cursor: usize,
    to_cursor: usize,
    data: String,
    cols: u16,
    rows: u16,
    column_changes: Vec<TerminalColumnChange>,
    retained_at: Instant,
    workspace_close: Option<(ProjectLocation, Option<String>)>,
}

#[derive(Clone, Debug)]
struct ConfirmationRecord {
    ok: bool,
    error: Option<String>,
}

struct ServiceState {
    sessions: HashMap<String, Arc<Mutex<LiveTerminalSession>>>,
    retiring_shells: HashMap<String, Arc<Mutex<LiveTerminalSession>>>,
    retained_order: VecDeque<String>,
    retained: HashMap<String, Arc<RetainedTerminalSnapshot>>,
    background_tasks: HashMap<String, Vec<Value>>,
    routing_confirmations: HashMap<String, ConfirmationRecord>,
    settings_confirmations: HashMap<String, ConfirmationRecord>,
    admission_refusals: u64,
    pending_shells: HashMap<String, String>,
}

impl ServiceState {
    fn new() -> Self {
        Self {
            sessions: HashMap::new(),
            retiring_shells: HashMap::new(),
            retained_order: VecDeque::new(),
            retained: HashMap::new(),
            background_tasks: HashMap::new(),
            routing_confirmations: HashMap::new(),
            settings_confirmations: HashMap::new(),
            admission_refusals: 0,
            pending_shells: Default::default(),
        }
    }

    fn put_retained(&mut self, id: String, snapshot: RetainedTerminalSnapshot) {
        self.prune_retained();
        self.retained_order.retain(|existing| existing != &id);
        self.retained_order.push_back(id.clone());
        self.retained.insert(id, Arc::new(snapshot));
        while self.retained_order.len() > MAX_RETAINED_SHELL_SNAPSHOTS {
            if let Some(oldest) = self.retained_order.pop_front() {
                self.retained.remove(&oldest);
            }
        }
    }

    fn get_retained(&mut self, id: &str) -> Option<Arc<RetainedTerminalSnapshot>> {
        self.prune_retained();
        self.retained.get(id).cloned()
    }

    fn remove_retained(&mut self, id: &str) {
        self.retained_order.retain(|existing| existing != id);
        self.retained.remove(id);
    }

    fn prune_retained(&mut self) {
        let now = Instant::now();
        self.retained
            .retain(|_, entry| now.duration_since(entry.retained_at) <= RETAINED_SHELL_TTL);
        self.retained_order
            .retain(|key| self.retained.contains_key(key));
    }
}

struct ShellStartGuard<'a>(&'a Mutex<ServiceState>, String, &'a Condvar);

impl Drop for ShellStartGuard<'_> {
    fn drop(&mut self) {
        lock_unpoisoned(self.0).pending_shells.remove(&self.1);
        self.2.notify_all();
    }
}

/// Native host terminal & core supervisor service implementing all 20
/// terminal, shell, workflow, host utility, and cross-agent RPC procedures.
pub struct TerminalAndCoreService {
    execd: Arc<ExecdClient>,
    events: Arc<EventBus>,
    db: Option<Arc<EmbeddedDb>>,
    settings: Option<Arc<crate::settings_authority::SettingsAuthority>>,
    routing_statuses: Option<super::detection_usage::AcceptedStatuses>,
    scrollback_persistence: Option<Arc<TerminalScrollbackPersistence<EmbeddedDb>>>,
    subagent_registry: Arc<SubagentRegistry>,
    hook_coordinator: Arc<HookCoordinator>,
    state: Arc<Mutex<ServiceState>>,
    shell_started: Condvar,
    shutdown: AtomicBool,
}

impl TerminalAndCoreService {
    pub fn new(
        execd: Arc<ExecdClient>,
        events: Arc<EventBus>,
        db: Option<Arc<EmbeddedDb>>,
        scrollback_persistence: Option<Arc<TerminalScrollbackPersistence<EmbeddedDb>>>,
    ) -> Self {
        Self {
            execd,
            events,
            db,
            settings: None,
            routing_statuses: None,
            scrollback_persistence,
            subagent_registry: Arc::new(SubagentRegistry::default()),
            hook_coordinator: Arc::new(HookCoordinator::new()),
            state: Arc::new(Mutex::new(ServiceState::new())),
            shell_started: Condvar::new(),
            shutdown: AtomicBool::new(false),
        }
    }

    pub fn with_shared_registries(
        execd: Arc<ExecdClient>,
        events: Arc<EventBus>,
        db: Option<Arc<EmbeddedDb>>,
        scrollback_persistence: Option<Arc<TerminalScrollbackPersistence<EmbeddedDb>>>,
        subagent_registry: Arc<SubagentRegistry>,
        hook_coordinator: Arc<HookCoordinator>,
    ) -> Self {
        Self {
            execd,
            events,
            db,
            settings: None,
            routing_statuses: None,
            scrollback_persistence,
            subagent_registry,
            hook_coordinator,
            state: Arc::new(Mutex::new(ServiceState::new())),
            shell_started: Condvar::new(),
            shutdown: AtomicBool::new(false),
        }
    }

    pub fn execd(&self) -> &Arc<ExecdClient> {
        &self.execd
    }

    pub fn subagent_registry(&self) -> &Arc<SubagentRegistry> {
        &self.subagent_registry
    }

    pub fn hook_coordinator(&self) -> &Arc<HookCoordinator> {
        &self.hook_coordinator
    }

    pub fn with_settings(
        mut self,
        settings: Arc<crate::settings_authority::SettingsAuthority>,
    ) -> Self {
        self.settings = Some(settings);
        self
    }

    pub(super) fn with_routing_statuses(
        mut self,
        statuses: super::detection_usage::AcceptedStatuses,
    ) -> Self {
        self.routing_statuses = Some(statuses);
        self
    }

    /// Consume and inspect a confirmed crossagent routing override decision.
    pub fn take_routing_confirmation(&self, request_id: &str) -> Option<(bool, Option<String>)> {
        lock_unpoisoned(&self.state)
            .routing_confirmations
            .remove(request_id)
            .map(|r| (r.ok, r.error))
    }

    /// Consume and inspect a confirmed supervisor settings edit decision.
    pub fn take_settings_confirmation(&self, request_id: &str) -> Option<(bool, Option<String>)> {
        lock_unpoisoned(&self.state)
            .settings_confirmations
            .remove(request_id)
            .map(|r| (r.ok, r.error))
    }

    /// Register or replace background task snapshots for a thread.
    pub fn set_thread_background_tasks(&self, thread_id: &str, tasks: Vec<Value>) {
        let mut guard = lock_unpoisoned(&self.state);
        if tasks.is_empty() {
            guard.background_tasks.remove(thread_id);
        } else {
            guard.background_tasks.insert(thread_id.to_owned(), tasks);
        }
    }

    /// Open a terminal-mode session for an agent thread (used by thread launcher).
    pub fn start_thread_terminal(
        &self,
        thread_id: &str,
        params: ExecdStartParams,
        project_location: Option<ProjectLocation>,
        worktree_path: Option<String>,
    ) -> Result<Arc<ExecdExecutionHandle>, String> {
        self.spawn_terminal_session(
            thread_id,
            false,
            project_location,
            worktree_path,
            false,
            params,
        )
    }

    /// Returns `true` when `method` is served by [`TerminalAndCoreService`].
    pub fn handles_method(&self, method: &str) -> bool {
        TERMINAL_AND_CORE_METHODS.contains(&method)
    }

    /// Dispatch one supervisor IPC procedure and return its JSON result.
    pub fn dispatch(&self, method: &str, payload: &Value) -> Result<Value, String> {
        match method {
            "startShell" => {
                self.start_shell(payload, None)?;
                Ok(Value::Null)
            }
            "writeTerminal" => {
                self.write_terminal(payload)?;
                Ok(Value::Null)
            }
            "resizeTerminal" => {
                self.resize_terminal(payload)?;
                Ok(Value::Null)
            }
            "readTerminalScrollback" => {
                let thread_id = req_str(payload, "threadId")?;
                Ok(Value::String(self.read_terminal_scrollback(thread_id)))
            }
            "readTerminalSize" => {
                let thread_id = req_str(payload, "threadId")?;
                Ok(self.read_terminal_size(thread_id))
            }
            "readTerminalSnapshot" => {
                let thread_id = req_str(payload, "threadId")?;
                Ok(self.read_terminal_snapshot(thread_id))
            }
            "getTerminalShellSnapshots" => Ok(self.get_terminal_shell_snapshots()),
            "controlWorkspaceTerminal" => self.control_workspace_terminal(payload),
            "listTerminals" => Ok(self.list_terminals()),
            "readThreadBackgroundTasks" => {
                let thread_id = req_str(payload, "threadId")?;
                Ok(self.read_thread_background_tasks(thread_id))
            }
            "getResourceAdmissionStatus" => Ok(self.get_resource_admission_status((0, 0), (0, 0))),
            "listWslDistros" => Ok(crate::managed_supervisor::wsl::list_distros()),
            "getAvailableWindowsShells" => Ok(crate::managed_supervisor::shells::list_available()),
            "resolveLinkMetadata" => self.resolve_link_metadata(payload),
            "workflowGetRun" => self.workflow_get_run(payload),
            "workflowAgentChat" => self.workflow_agent_chat(payload),
            "getCrossagentRouting" => Ok(self.get_crossagent_routing()),
            "confirmCrossagentRoutingOverride" => {
                self.confirm_crossagent_routing_override(payload)?;
                Ok(Value::Null)
            }
            "confirmSupervisorSettingsEdits" => {
                self.confirm_supervisor_settings_edits(payload)?;
                Ok(Value::Null)
            }
            _ => Err(format!(
                "Unsupported TerminalAndCoreService method: {method}"
            )),
        }
    }

    /// Retire every active shell/terminal execution and cleanly shut down `execd`.
    pub fn clean_shutdown(&self) {
        if self.shutdown.swap(true, Ordering::AcqRel) {
            return;
        }
        let sessions: Vec<Arc<Mutex<LiveTerminalSession>>> = {
            let mut guard = lock_unpoisoned(&self.state);
            let mut all: Vec<Arc<Mutex<LiveTerminalSession>>> =
                guard.sessions.drain().map(|(_, s)| s).collect();
            all.extend(guard.retiring_shells.drain().map(|(_, s)| s));
            all
        };
        for session in sessions {
            let handle = lock_unpoisoned(&session).handle.take();
            if let Some(h) = handle {
                let _ = h.close();
            }
        }
        let _ = self.execd.clean_shutdown();
        if let Some(sb) = &self.scrollback_persistence {
            let _ = sb.drain(None);
        }
    }

    // -----------------------------------------------------------------------
    // Terminal / shell lifecycle
    // -----------------------------------------------------------------------

    pub(super) fn close_worktree_terminals(&self, path: &str) -> Result<(), String> {
        let terminals: Vec<_> = {
            let (state, wait) = self
                .shell_started
                .wait_timeout_while(lock_unpoisoned(&self.state), Duration::from_secs(10), |s| {
                    s.pending_shells
                        .values()
                        .any(|cwd| super::git_workspace::worktree_contains(path, cwd))
                })
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if wait.timed_out() {
                return Err(format!("Terminal still starting in {path}."));
            }
            state
                .sessions
                .iter()
                .chain(&state.retiring_shells)
                .filter_map(|(id, session)| {
                    let shell = lock_unpoisoned(session);
                    let cwd = match &shell.project_location {
                        Some(
                            ProjectLocation::Windows { path, .. }
                            | ProjectLocation::Posix { path, .. },
                        ) => path,
                        _ => return None,
                    };
                    let workspace = shell.worktree_path.as_deref().unwrap_or(cwd);
                    (!shell.start_in_home
                        && super::git_workspace::worktree_contains(path, workspace))
                    .then(|| (id.clone(), Arc::clone(session)))
                })
                .collect()
        };
        let mut result = Ok(());
        for (id, session) in terminals {
            if !matches!(self.retire_shell(&id, &session, true), Ok(true)) {
                result = Err(format!(
                    "Could not confirm terminal {id} stopped in {path}."
                ));
            }
        }
        result
    }

    pub(super) fn close_shell(&self, id: &str) -> Result<Option<bool>, String> {
        let session = {
            let state = lock_unpoisoned(&self.state);
            let (state, _) = self
                .shell_started
                .wait_timeout_while(state, Duration::from_secs(10), |s| {
                    s.pending_shells.contains_key(id)
                })
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if state.pending_shells.contains_key(id) {
                None
            } else {
                let Some(session) = state
                    .sessions
                    .get(id)
                    .or_else(|| state.retiring_shells.get(id))
                else {
                    return Ok(None);
                };
                if !lock_unpoisoned(session).is_shell {
                    return Ok(None);
                }
                Some(Arc::clone(session))
            }
        };
        self.events.publish(json!({
            "type": "cross-host-thread-grants-retired",
            "threadId": id,
        }));
        let Some(session) = session else {
            return Ok(Some(false));
        };
        self.retire_shell(id, &session, false).map(Some)
    }

    fn retire_shell(
        &self,
        id: &str,
        session: &Arc<Mutex<LiveTerminalSession>>,
        workspace: bool,
    ) -> Result<bool, String> {
        let handle = {
            let mut state = lock_unpoisoned(&self.state);
            let mut shell = lock_unpoisoned(session);
            if state
                .sessions
                .get(id)
                .is_some_and(|s| Arc::ptr_eq(s, session))
            {
                state.sessions.remove(id);
                state
                    .retiring_shells
                    .insert(id.to_owned(), Arc::clone(session));
            } else if !state
                .retiring_shells
                .get(id)
                .is_some_and(|s| Arc::ptr_eq(s, session))
            {
                return Ok(shell.exited);
            }
            shell.report_workspace_close |= workspace;
            let Some(handle) = shell.handle.clone() else {
                // Transport loss during startup can report exit before a handle
                // is available. Only a retirement event releases this entry.
                return Ok(false);
            };
            handle
        };
        // Exit callbacks also take the state lock. Keep the handle available
        // for retries until the process has confirmed retirement.
        let confirmed = handle.close()?;
        if confirmed {
            let mut state = lock_unpoisoned(&self.state);
            if state
                .retiring_shells
                .get(id)
                .is_some_and(|s| Arc::ptr_eq(s, session))
            {
                state.retiring_shells.remove(id);
            }
        }
        Ok(confirmed)
    }

    pub(crate) fn start_shell(
        &self,
        payload: &Value,
        setup_script: Option<&str>,
    ) -> Result<(), String> {
        if self.shutdown.load(Ordering::Acquire) {
            return Err("Terminal service is shutting down.".to_owned());
        }
        let shell_id = req_str(payload, "shellId")?.to_owned();
        let location: ProjectLocation = payload
            .get("projectLocation")
            .ok_or_else(|| "projectLocation is required".to_owned())
            .and_then(|v| {
                serde_json::from_value(v.clone())
                    .map_err(|e| format!("Invalid projectLocation: {e}"))
            })?;
        let worktree_path = payload
            .get("worktreePath")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let start_in_home = payload
            .get("startInHome")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let windows_runtime = payload
            .get("windowsShellRuntime")
            .and_then(Value::as_str)
            .unwrap_or("preferred");

        let (cols, rows) = parse_initial_size(payload.get("initialSize"))?;

        // Check admission policy before touching an existing shell.
        let workspace = match &location {
            ProjectLocation::Windows { path, .. } | ProjectLocation::Posix { path, .. }
                if !start_in_home =>
            {
                worktree_path.as_deref().unwrap_or(path)
            }
            _ => "",
        };
        let _admission = self.check_shell_admission(&shell_id, workspace)?;

        // Retire any pre-existing shell with the same id before replacing it.
        let existing = {
            let mut guard = lock_unpoisoned(&self.state);
            guard.remove_retained(&shell_id);
            guard
                .sessions
                .get(&shell_id)
                .or_else(|| guard.retiring_shells.get(&shell_id))
                .cloned()
        };
        if let Some(old_session) = existing
            && !self.retire_shell(&shell_id, &old_session, false)?
        {
            return Err(format!(
                "Shell {shell_id} did not confirm exit; refusing to start a replacement."
            ));
        }
        let settings_doc = crate::settings_authority::read_compat_shared_object(
            self.settings.as_deref(),
            self.db.as_deref(),
        )
        .ok();
        let (command, mut args, cwd) = build_shell_command(
            &location,
            start_in_home,
            windows_runtime,
            settings_doc.as_ref().and_then(|(v, _)| v.as_object()),
        );
        // Only a saved host project script may supply this argument. Never
        // derive it from a remote startShell payload or write into a later PTY.
        if let Some(script) = setup_script {
            let lines: Vec<_> = script
                .lines()
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.starts_with('#'))
                .collect();
            if lines.is_empty() {
                return Ok(());
            }
            match &location {
                ProjectLocation::Windows { .. } => {
                    if command.to_ascii_lowercase().ends_with("cmd.exe") {
                        return Err("Worktree setup requires PowerShell.".to_owned());
                    }
                    let chain = lines.iter().rev().fold("exit 0".to_owned(), |tail, line| {
                        format!("{line}; if ($?) {{ {tail} }}")
                    });
                    args.extend(["-Command".to_owned(), format!("{chain}; exit 1")]);
                }
                ProjectLocation::Wsl { .. } => {
                    args.extend([
                        "--exec".into(),
                        "/bin/bash".into(),
                        "-lc".into(),
                        lines.join(" && "),
                    ]);
                }
                ProjectLocation::Posix { .. } => {
                    args.extend(["-c".into(), lines.join(" && ")]);
                }
            }
        }
        let mut env = collect_sanitized_env();
        env.entry("TERM".to_owned())
            .or_insert_with(|| "xterm-256color".to_owned());
        env.entry("COLORTERM".to_owned())
            .or_insert_with(|| "truecolor".to_owned());
        if let ProjectLocation::Wsl { .. } = &location {
            let existing = env.get("WSLENV").cloned().unwrap_or_default();
            let mut parts: Vec<String> = if existing.is_empty() {
                Vec::new()
            } else {
                vec![existing]
            };
            for key in ["TERM", "COLORTERM"] {
                if !parts
                    .iter()
                    .any(|p| p.split(':').any(|seg| seg.split('/').next() == Some(key)))
                {
                    parts.push(key.to_owned());
                }
            }
            if !parts.is_empty() {
                env.insert("WSLENV".to_owned(), parts.join(":"));
            }
        }

        let mut params = ExecdStartParams::new(shell_id.clone(), command, cwd);
        params.args = args;
        params.env = env;
        params.cols = cols;
        params.rows = rows;
        params.mode = StartMode::Pty;

        self.events
            .publish(json!({ "type": "thread-reset", "threadId": shell_id }));
        if let Some(sb) = &self.scrollback_persistence
            && !shell_id.starts_with("shell:")
        {
            let _ = sb.clear_thread(&shell_id);
        }

        self.spawn_terminal_session(
            &shell_id,
            true,
            Some(location),
            worktree_path,
            start_in_home,
            params,
        )?;
        Ok(())
    }

    fn spawn_terminal_session(
        &self,
        id: &str,
        is_shell: bool,
        project_location: Option<ProjectLocation>,
        worktree_path: Option<String>,
        start_in_home: bool,
        params: ExecdStartParams,
    ) -> Result<Arc<ExecdExecutionHandle>, String> {
        let instance_id = Uuid::new_v4().to_string();
        let cols = params.cols.clamp(1, 32_767);
        let rows = params.rows.clamp(1, 32_767);
        let session = Arc::new(Mutex::new(LiveTerminalSession {
            id: id.to_owned(),
            instance_id: instance_id.clone(),
            is_shell,
            project_location,
            worktree_path,
            start_in_home,
            cols,
            rows,
            scrollback: LiveScrollbackRing::new(MAX_TERMINAL_SCROLLBACK_CHARS),
            utf8: Utf8StreamBuffer::default(),
            exited: false,
            exit_code: None,
            latest_title: None,
            latest_cwd: None,
            report_workspace_close: false,
            handle: None,
            last_acked_gen_id: None,
            last_acked_byte: 0,
            latest_unacked_commit: None,
        }));

        {
            let mut guard = lock_unpoisoned(&self.state);
            if self.shutdown.load(Ordering::Acquire) {
                return Err("Terminal service is shutting down.".to_owned());
            }
            guard.sessions.insert(id.to_owned(), Arc::clone(&session));
        }

        let callbacks =
            self.build_callbacks(id.to_owned(), instance_id, is_shell, Arc::clone(&session));
        let handle = match self.execd.open_execution(params, callbacks) {
            Ok(h) => h,
            Err(err) => {
                let mut guard = lock_unpoisoned(&self.state);
                if guard
                    .sessions
                    .get(id)
                    .is_some_and(|s| Arc::ptr_eq(s, &session))
                {
                    guard.sessions.remove(id);
                }
                return Err(err);
            }
        };

        lock_unpoisoned(&session).handle = Some(Arc::clone(&handle));
        Ok(handle)
    }

    fn build_callbacks(
        &self,
        thread_id: String,
        instance_id: String,
        is_shell: bool,
        session: Arc<Mutex<LiveTerminalSession>>,
    ) -> ExecutionCallbacks {
        let state_out = Arc::clone(&self.state);
        let events_out = Arc::clone(&self.events);
        let sb_out = self.scrollback_persistence.clone();
        let execd_out = Arc::clone(&self.execd);
        let session_out = Arc::clone(&session);
        let id_out = thread_id.clone();
        let inst_out = instance_id.clone();

        let on_output = Arc::new(move |chunk: ExecdOutputChunk<'_>| {
            let current = lock_unpoisoned(&state_out)
                .sessions
                .get(&id_out)
                .is_some_and(|entry| Arc::ptr_eq(entry, &session_out));
            if !current {
                return;
            }
            let ack_immediately = is_shell || sb_out.is_none() || id_out.starts_with("shell:");
            let (decoded, output_length, from_cursor, cols, ack_target) = {
                let mut s = lock_unpoisoned(&session_out);
                if s.instance_id != inst_out {
                    return;
                }
                let text = s.utf8.push(chunk.data);
                if text.is_empty() {
                    return;
                }
                let cols_val = u32::from(s.cols);
                let col_opt = (MIN_TERMINAL_COLS..=MAX_TERMINAL_COLS)
                    .contains(&cols_val)
                    .then_some(cols_val);
                let (from, to) = s.scrollback.append(&text, col_opt);
                let ack = if ack_immediately && let Some(c) = chunk.stream_commit {
                    s.pending_output_ack(c.execution_generation_id, c.high_water_byte)
                } else {
                    None
                };
                (text, to, from, col_opt, ack)
            };
            publish_terminal_output_chunk(
                &events_out,
                sb_out.as_deref(),
                TerminalOutputChunkPayload {
                    thread_id: &id_out,
                    instance_id: &inst_out,
                    is_shell,
                    text: &decoded,
                    from_cursor,
                    output_length,
                    cols,
                    stream_commit: chunk.stream_commit,
                },
            );
            if let Some((exec_gen_id, high_water_byte)) = ack_target
                && execd_out
                    .send_output_ack(&exec_gen_id, high_water_byte)
                    .is_ok()
            {
                lock_unpoisoned(&session_out).output_ack_sent(&exec_gen_id, high_water_byte);
            }
        });

        let events_osc = Arc::clone(&self.events);
        let session_osc = Arc::clone(&session);
        let id_osc = thread_id.clone();
        let on_osc = Arc::new(move |frame: &Value| {
            {
                let mut s = lock_unpoisoned(&session_osc);
                if let Some(title) = frame.get("latestTitle").and_then(Value::as_str) {
                    s.latest_title = Some(title.to_owned());
                }
                if let Some(cwd) = frame.get("latestCwd").and_then(Value::as_str) {
                    s.latest_cwd = Some(cwd.to_owned());
                }
            }
            let mut event = Map::new();
            event.insert("type".to_owned(), json!("terminal-osc"));
            event.insert("threadId".to_owned(), json!(id_osc));
            if let Some(events) = frame.get("events") {
                event.insert("events".to_owned(), events.clone());
            }
            if let Some(title) = frame.get("latestTitle") {
                event.insert("latestTitle".to_owned(), title.clone());
            }
            if let Some(cwd) = frame.get("latestCwd") {
                event.insert("latestCwd".to_owned(), cwd.clone());
            }
            events_osc.publish(Value::Object(event));
        });

        let events_status = Arc::clone(&self.events);
        let id_status = thread_id.clone();
        let on_status = Arc::new(move |frame: &Value| {
            let mut event = Map::new();
            event.insert("type".to_owned(), json!("terminal-status"));
            event.insert("threadId".to_owned(), json!(id_status));
            for key in [
                "ruleId",
                "status",
                "attention",
                "line",
                "planMode",
                "approvalPolicy",
                "model",
                "effort",
                "corroborated",
            ] {
                if let Some(v) = frame.get(key) {
                    event.insert(key.to_owned(), v.clone());
                }
            }
            events_status.publish(Value::Object(event));
        });

        let state_exit = Arc::clone(&self.state);
        let events_exit = Arc::clone(&self.events);
        let sb_exit = self.scrollback_persistence.clone();
        let execd_exit = Arc::clone(&self.execd);
        // A fast process can exit before open_execution returns its handle.
        let managed = self.execd.is_execd_connected();
        let uncertain_state = Arc::clone(&self.state);
        let uncertain_id = thread_id.clone();
        let uncertain_session = Arc::clone(&session);
        let retiring_session = Arc::clone(&session);
        let retiring_state = Arc::clone(&self.state);
        let retiring_id = thread_id.clone();
        let session_exit = session;
        let id_exit = thread_id;
        let inst_exit = instance_id;
        let on_exit = Arc::new(move |exit_code: Option<i32>| {
            let (tail, tail_from, tail_to, tail_cols, snap, report_close, final_ack) = {
                let mut s = lock_unpoisoned(&session_exit);
                let tail = s.utf8.finish();
                let col_opt = (MIN_TERMINAL_COLS..=MAX_TERMINAL_COLS)
                    .contains(&u32::from(s.cols))
                    .then_some(u32::from(s.cols));
                let (from, to) = if tail.is_empty() {
                    (s.scrollback.output_length, s.scrollback.output_length)
                } else {
                    s.scrollback.append(&tail, col_opt)
                };
                s.exited = true;
                s.exit_code = exit_code;
                if !managed {
                    s.handle = None;
                }

                let final_ack = s.latest_unacked_commit.take().filter(|(gen_id, byte)| {
                    s.last_acked_gen_id.as_deref() != Some(gen_id.as_str())
                        || *byte > s.last_acked_byte
                });
                let (r_from, r_to, r_data, r_changes) =
                    s.scrollback.read_tail(MAX_TERMINAL_SCROLLBACK_CHARS);
                let workspace_close = if s.report_workspace_close {
                    s.project_location
                        .clone()
                        .map(|loc| (loc, s.worktree_path.clone()))
                } else {
                    None
                };
                let snap = RetainedTerminalSnapshot {
                    generation: s.instance_id.clone(),
                    from_cursor: r_from,
                    to_cursor: r_to,
                    data: r_data,
                    cols: s.cols,
                    rows: s.rows,
                    column_changes: r_changes,
                    retained_at: Instant::now(),
                    workspace_close,
                };
                (
                    tail,
                    from,
                    to,
                    col_opt,
                    snap,
                    s.report_workspace_close,
                    final_ack,
                )
            };
            if let Some((exec_gen_id, high_water_byte)) = final_ack {
                let _ = execd_exit.send_output_ack(&exec_gen_id, high_water_byte);
            }
            let should_emit = {
                let mut guard = lock_unpoisoned(&state_exit);
                if !managed {
                    guard
                        .retiring_shells
                        .retain(|_, entry| !Arc::ptr_eq(entry, &session_exit));
                }
                let was_active = guard
                    .sessions
                    .get(&id_exit)
                    .is_some_and(|entry| Arc::ptr_eq(entry, &session_exit));
                if was_active {
                    guard.sessions.remove(&id_exit);
                    if managed && is_shell {
                        guard
                            .retiring_shells
                            .insert(id_exit.clone(), Arc::clone(&session_exit));
                    }
                }
                let emit = was_active
                    || (report_close
                        && !guard.sessions.contains_key(&id_exit)
                        && guard
                            .retiring_shells
                            .get(&id_exit)
                            .is_none_or(|s| Arc::ptr_eq(s, &session_exit)));
                if emit {
                    guard.put_retained(id_exit.clone(), snap);
                }
                emit
            };
            if !tail.is_empty() && should_emit {
                publish_terminal_output_chunk(
                    &events_exit,
                    sb_exit.as_deref(),
                    TerminalOutputChunkPayload {
                        thread_id: &id_exit,
                        instance_id: &inst_exit,
                        is_shell,
                        text: &tail,
                        from_cursor: tail_from,
                        output_length: tail_to,
                        cols: tail_cols,
                        stream_commit: None,
                    },
                );
            }
            if let Some(sb) = &sb_exit
                && !is_shell
                && !id_exit.starts_with("shell:")
            {
                let _ = sb.flush_thread(&id_exit);
            }
            if should_emit {
                events_exit.publish(json!({
                    "type": "terminal-exited",
                    "threadId": id_exit,
                    "exitCode": exit_code,
                }));
                events_exit.publish(json!({
                    "type": "thread-exited",
                    "threadId": id_exit,
                    "exitCode": exit_code,
                }));
            }
        });

        ExecutionCallbacks {
            on_output,
            on_osc: Some(on_osc),
            on_status: Some(on_status),
            on_auto_response: None,
            on_exit,
            on_start_unconfirmed: Some(Arc::new(move || {
                let mut state = lock_unpoisoned(&uncertain_state);
                if is_shell
                    && state
                        .sessions
                        .get(&uncertain_id)
                        .is_some_and(|s| Arc::ptr_eq(s, &uncertain_session))
                {
                    state.sessions.remove(&uncertain_id);
                    state
                        .retiring_shells
                        .insert(uncertain_id.clone(), Arc::clone(&uncertain_session));
                }
            })),
            on_retired: Some(Arc::new(move || {
                let mut state = lock_unpoisoned(&retiring_state);
                if state
                    .retiring_shells
                    .get(&retiring_id)
                    .is_some_and(|s| Arc::ptr_eq(s, &retiring_session))
                {
                    state.retiring_shells.remove(&retiring_id);
                }
            })),
            on_error: None,
        }
    }

    fn write_terminal(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        let data = payload
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| "data must be a string".to_owned())?;
        if data.is_empty() {
            return Err("data must not be empty".to_owned());
        }
        let session = {
            let guard = lock_unpoisoned(&self.state);
            guard
                .sessions
                .get(thread_id)
                .cloned()
                .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?
        };
        let handle = {
            let s = lock_unpoisoned(&session);
            s.handle
                .clone()
                .ok_or_else(|| format!("Terminal {thread_id} has no live process."))?
        };
        handle.write_input(data.as_bytes())
    }

    fn resize_terminal(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        let cols = req_u16_dim(payload, "cols")?;
        let rows = req_u16_dim(payload, "rows")?;
        let Some(session) = lock_unpoisoned(&self.state)
            .sessions
            .get(thread_id)
            .cloned()
        else {
            return Ok(());
        };
        let handle = {
            let mut s = lock_unpoisoned(&session);
            s.cols = cols;
            s.rows = rows;
            s.handle.clone()
        };
        if let Some(h) = handle {
            h.resize(cols, rows)?;
        }
        Ok(())
    }

    fn read_terminal_scrollback(&self, thread_id: &str) -> String {
        enum Lookup {
            Live(Arc<Mutex<LiveTerminalSession>>),
            Retained(Arc<RetainedTerminalSnapshot>),
            Missing,
        }
        let found = {
            let mut guard = lock_unpoisoned(&self.state);
            if let Some(session) = guard.sessions.get(thread_id) {
                Lookup::Live(Arc::clone(session))
            } else if let Some(retained) = guard.get_retained(thread_id) {
                Lookup::Retained(retained)
            } else {
                Lookup::Missing
            }
        };
        match found {
            Lookup::Live(session) => return lock_unpoisoned(&session).scrollback.materialize(),
            Lookup::Retained(snapshot) => return snapshot.data.clone(),
            Lookup::Missing => {}
        }
        if let Some(sb) = &self.scrollback_persistence
            && let Some(pending) = sb.materialize_pending(thread_id)
            && !pending.is_empty()
        {
            return pending;
        }
        if let Some(db) = &self.db
            && let Ok(baseline) =
                db.execute_op("read_terminal_baseline", &json!({ "threadId": thread_id }))
            && let Some(utf16_b64) = baseline.get("utf16le").and_then(Value::as_str)
            && let Some(text) = decode_utf16le_base64(utf16_b64)
        {
            return text;
        }
        String::new()
    }

    fn read_terminal_size(&self, thread_id: &str) -> Value {
        let (live, retained_size) = {
            let mut guard = lock_unpoisoned(&self.state);
            if let Some(session) = guard.sessions.get(thread_id) {
                (Some(Arc::clone(session)), None)
            } else if let Some(retained) = guard.get_retained(thread_id) {
                (
                    None,
                    Some(json!({ "cols": retained.cols, "rows": retained.rows })),
                )
            } else {
                (None, None)
            }
        };
        if let Some(session) = live {
            let s = lock_unpoisoned(&session);
            return json!({ "cols": s.cols, "rows": s.rows });
        }
        retained_size.unwrap_or(Value::Null)
    }

    fn read_terminal_snapshot(&self, thread_id: &str) -> Value {
        enum Lookup {
            Live(Arc<Mutex<LiveTerminalSession>>),
            Retained(Arc<RetainedTerminalSnapshot>),
            Missing,
        }
        let lookup = {
            let mut guard = lock_unpoisoned(&self.state);
            if let Some(session) = guard.sessions.get(thread_id) {
                Lookup::Live(Arc::clone(session))
            } else if let Some(retained) = guard.get_retained(thread_id) {
                Lookup::Retained(retained)
            } else {
                Lookup::Missing
            }
        };
        match lookup {
            Lookup::Live(session) => {
                let s = lock_unpoisoned(&session);
                let (from_cursor, to_cursor, data, column_changes) =
                    s.scrollback.read_tail(MAX_TERMINAL_SCROLLBACK_CHARS);
                let mut obj = json!({
                    "generation": s.instance_id,
                    "fromCursor": from_cursor,
                    "toCursor": to_cursor,
                    "data": data,
                    "processState": if s.exited { "exited" } else { "running" },
                    "terminalSize": { "cols": s.cols, "rows": s.rows },
                });
                if !column_changes.is_empty()
                    && let Some(map) = obj.as_object_mut()
                {
                    map.insert(
                        "columnChanges".to_owned(),
                        serde_json::to_value(column_changes).unwrap_or(Value::Null),
                    );
                }
                return obj;
            }
            Lookup::Retained(retained) => {
                let mut obj = json!({
                    "generation": retained.generation,
                    "fromCursor": retained.from_cursor,
                    "toCursor": retained.to_cursor,
                    "data": retained.data,
                    "processState": "exited",
                    "terminalSize": { "cols": retained.cols, "rows": retained.rows },
                });
                if !retained.column_changes.is_empty()
                    && let Some(map) = obj.as_object_mut()
                {
                    map.insert(
                        "columnChanges".to_owned(),
                        serde_json::to_value(&retained.column_changes).unwrap_or(Value::Null),
                    );
                }
                return obj;
            }
            Lookup::Missing => {}
        }
        if let Some(db) = &self.db
            && let Ok(baseline) =
                db.execute_op("read_terminal_baseline", &json!({ "threadId": thread_id }))
            && let Some(utf16_b64) = baseline.get("utf16le").and_then(Value::as_str)
            && let Some(data) = decode_utf16le_base64(utf16_b64)
        {
            let from_cursor = baseline
                .get("fromCursor")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let to_cursor = baseline
                .get("toCursor")
                .and_then(Value::as_u64)
                .unwrap_or(utf16_len(&data) as u64);
            return json!({
                "generation": Value::Null,
                "fromCursor": from_cursor,
                "toCursor": to_cursor,
                "data": data,
                "processState": "exited",
                "terminalSize": Value::Null,
            });
        }
        Value::Null
    }

    fn get_terminal_shell_snapshots(&self) -> Value {
        let sessions: Vec<Arc<Mutex<LiveTerminalSession>>> = lock_unpoisoned(&self.state)
            .sessions
            .values()
            .cloned()
            .collect();
        let mut out = Vec::new();
        for session in sessions {
            let s = lock_unpoisoned(&session);
            if !s.is_shell || s.start_in_home {
                continue;
            }
            let Some(loc) = &s.project_location else {
                continue;
            };
            let mut item = json!({
                "terminalId": s.id,
                "projectLocation": loc,
                "outputLength": s.scrollback.output_length,
            });
            if let Some(wt) = &s.worktree_path
                && let Some(map) = item.as_object_mut()
            {
                map.insert("worktreePath".to_owned(), json!(wt));
            }
            out.push(item);
        }
        Value::Array(out)
    }

    fn control_workspace_terminal(&self, payload: &Value) -> Result<Value, String> {
        let version = payload.get("version").and_then(Value::as_u64);
        if version != Some(1) {
            return Err("Invalid workspace terminal control version.".to_owned());
        }
        let terminal_id = req_str(payload, "terminalId")?.to_owned();
        let location: ProjectLocation = payload
            .get("projectLocation")
            .ok_or_else(|| "projectLocation is required".to_owned())
            .and_then(|v| {
                serde_json::from_value(v.clone())
                    .map_err(|e| format!("Invalid projectLocation: {e}"))
            })?;
        let worktree_path = payload
            .get("worktreePath")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let command = payload
            .get("command")
            .and_then(Value::as_object)
            .ok_or_else(|| "command is required".to_owned())?;
        let action = command
            .get("action")
            .and_then(Value::as_str)
            .ok_or_else(|| "command.action is required".to_owned())?;

        // If closing a shell that already exited and recorded a workspace close receipt,
        // confirm idempotently if the projectLocation/worktreePath matches.
        if action == "close" {
            let mut guard = lock_unpoisoned(&self.state);
            if !guard.sessions.contains_key(&terminal_id)
                && !guard.retiring_shells.contains_key(&terminal_id)
                && let Some(retained) = guard.get_retained(&terminal_id)
                && let Some((loc, wt)) = &retained.workspace_close
                && loc == &location
                && wt == &worktree_path
            {
                return Ok(json!({ "action": "close", "confirmed": true }));
            }
        }

        let session = {
            let guard = lock_unpoisoned(&self.state);
            guard
                .sessions
                .get(&terminal_id)
                .cloned()
                .or_else(|| {
                    if action == "close" {
                        guard.retiring_shells.get(&terminal_id).cloned()
                    } else {
                        None
                    }
                })
                .ok_or_else(|| {
                    format!("Terminal {terminal_id} is not attached to the selected checkout.")
                })?
        };

        {
            let s = lock_unpoisoned(&session);
            if !s.is_shell
                || s.start_in_home
                || s.project_location.as_ref() != Some(&location)
                || s.worktree_path != worktree_path
            {
                return Err(format!(
                    "Terminal {terminal_id} is not attached to the selected checkout."
                ));
            }
        }

        match action {
            "read" => {
                let s = lock_unpoisoned(&session);
                let (from_cursor, to_cursor, data, _) =
                    s.scrollback.read_tail(WORKSPACE_TERMINAL_READ_LIMIT);
                Ok(json!({
                    "action": "read",
                    "generation": s.instance_id,
                    "fromCursor": from_cursor,
                    "toCursor": to_cursor,
                    "data": data,
                    "processState": if s.exited { "exited" } else { "running" },
                    "terminalSize": { "cols": s.cols, "rows": s.rows },
                    "truncated": from_cursor > 0,
                }))
            }
            "write" => {
                let data = command
                    .get("data")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "write command requires data".to_owned())?;
                self.write_terminal(&json!({ "threadId": terminal_id, "data": data }))?;
                Ok(json!({ "action": "write" }))
            }
            "resize" => {
                let cols = req_u16_dim(&Value::Object(command.clone()), "cols")?;
                let rows = req_u16_dim(&Value::Object(command.clone()), "rows")?;
                self.resize_terminal(
                    &json!({ "threadId": terminal_id, "cols": cols, "rows": rows }),
                )?;
                Ok(json!({ "action": "resize" }))
            }
            "close" => {
                let confirmed = self.retire_shell(&terminal_id, &session, true)?;
                Ok(json!({ "action": "close", "confirmed": confirmed }))
            }
            other => Err(format!("Unsupported workspace terminal action: {other}")),
        }
    }

    fn list_terminals(&self) -> Value {
        let sessions: Vec<Arc<Mutex<LiveTerminalSession>>> = lock_unpoisoned(&self.state)
            .sessions
            .values()
            .cloned()
            .collect();
        let mut items = Vec::with_capacity(sessions.len());
        for session in sessions {
            let s = lock_unpoisoned(&session);
            let pid = s.handle.as_ref().and_then(|h| h.pid());
            let mut obj = json!({
                "terminalId": s.id,
                "threadId": s.id,
                "kind": if s.is_shell { "shell" } else { "thread" },
                "cols": s.cols,
                "rows": s.rows,
                "outputLength": s.scrollback.output_length,
                "processState": if s.exited { "exited" } else { "running" },
            });
            if let Some(map) = obj.as_object_mut() {
                if let Some(loc) = &s.project_location {
                    map.insert("projectLocation".to_owned(), json!(loc));
                }
                if let Some(wt) = &s.worktree_path {
                    map.insert("worktreePath".to_owned(), json!(wt));
                }
                if let Some(p) = pid {
                    map.insert("pid".to_owned(), json!(p));
                }
                if let Some(title) = &s.latest_title {
                    map.insert("title".to_owned(), json!(title));
                }
                if let Some(cwd) = &s.latest_cwd {
                    map.insert("cwd".to_owned(), json!(cwd));
                }
            }
            items.push(obj);
        }
        Value::Array(items)
    }

    fn read_thread_background_tasks(&self, thread_id: &str) -> Value {
        let guard = lock_unpoisoned(&self.state);
        Value::Array(
            guard
                .background_tasks
                .get(thread_id)
                .cloned()
                .unwrap_or_default(),
        )
    }

    // -----------------------------------------------------------------------
    // Resource admission & host utilities
    // -----------------------------------------------------------------------

    fn read_admission_policy(&self) -> (Value, Value, Option<usize>) {
        let Some(db) = &self.db else {
            return (
                json!({ "kind": "missing" }),
                json!({
                    "maxActiveAgentSessions": 0,
                    "maxActiveTerminalShells": 0,
                    "maxActiveGenerationHelpers": 0,
                    "overloadRetryAfterMs": OVERLOAD_RETRY_AFTER_MS,
                }),
                None,
            );
        };
        let Ok((doc_val, _)) = crate::settings_authority::read_compat_shared_object(
            self.settings.as_deref(),
            Some(db),
        ) else {
            return (
                json!({ "kind": "unavailable", "problem": "settings-document-unreadable" }),
                json!({
                    "maxActiveAgentSessions": 0,
                    "maxActiveTerminalShells": 0,
                    "maxActiveGenerationHelpers": 0,
                    "overloadRetryAfterMs": OVERLOAD_RETRY_AFTER_MS,
                    "refuseNewStarts": "host_resource_policy_unavailable",
                }),
                None,
            );
        };
        let doc = &doc_val;
        let Some(obj) = doc.as_object() else {
            return (
                json!({ "kind": "absent" }),
                json!({
                    "maxActiveAgentSessions": 0,
                    "maxActiveTerminalShells": 0,
                    "maxActiveGenerationHelpers": 0,
                    "overloadRetryAfterMs": OVERLOAD_RETRY_AFTER_MS,
                }),
                None,
            );
        };
        let Some(admission) = obj.get("hostResourceAdmission") else {
            return (
                json!({ "kind": "absent" }),
                json!({
                    "maxActiveAgentSessions": 0,
                    "maxActiveTerminalShells": 0,
                    "maxActiveGenerationHelpers": 0,
                    "overloadRetryAfterMs": OVERLOAD_RETRY_AFTER_MS,
                }),
                None,
            );
        };
        let Some(adm) = admission.as_object() else {
            return (
                json!({ "kind": "invalid", "problem": "host-resource-admission-invalid" }),
                json!({
                    "maxActiveAgentSessions": 0,
                    "maxActiveTerminalShells": 0,
                    "maxActiveGenerationHelpers": 0,
                    "overloadRetryAfterMs": OVERLOAD_RETRY_AFTER_MS,
                    "refuseNewStarts": "host_resource_policy_unavailable",
                }),
                None,
            );
        };
        let parse_limit = |key: &str| -> Result<u64, ()> {
            match adm.get(key) {
                None => Ok(0),
                Some(v) => v.as_u64().ok_or(()),
            }
        };
        let (Ok(max_agents), Ok(max_shells), Ok(max_gen)) = (
            parse_limit("maxActiveAgentSessions"),
            parse_limit("maxActiveTerminalShells"),
            parse_limit("maxActiveGenerationHelpers"),
        ) else {
            return (
                json!({ "kind": "invalid", "problem": "host-resource-admission-invalid" }),
                json!({
                    "maxActiveAgentSessions": 0,
                    "maxActiveTerminalShells": 0,
                    "maxActiveGenerationHelpers": 0,
                    "overloadRetryAfterMs": OVERLOAD_RETRY_AFTER_MS,
                    "refuseNewStarts": "host_resource_policy_unavailable",
                }),
                None,
            );
        };
        let shell_cap = if max_shells > 0 {
            usize::try_from(max_shells).ok()
        } else {
            None
        };
        (
            json!({ "kind": "configured" }),
            json!({
                "maxActiveAgentSessions": max_agents,
                "maxActiveTerminalShells": max_shells,
                "maxActiveGenerationHelpers": max_gen,
                "overloadRetryAfterMs": OVERLOAD_RETRY_AFTER_MS,
            }),
            shell_cap,
        )
    }

    fn check_shell_admission(
        &self,
        shell_id: &str,
        workspace: &str,
    ) -> Result<ShellStartGuard<'_>, String> {
        let (_, policy, shell_cap) = self.read_admission_policy();
        let mut guard = lock_unpoisoned(&self.state);
        if let Some(refuse) = policy.get("refuseNewStarts").and_then(Value::as_str) {
            guard.admission_refusals += 1;
            return Err(format!(
                "{refuse}: Host resource admission policy is unavailable."
            ));
        }
        if guard.pending_shells.contains_key(shell_id) {
            return Err("Terminal shell is already starting.".to_owned());
        }
        let pending = guard
            .pending_shells
            .keys()
            .filter(|id| !guard.sessions.contains_key(*id))
            .count();
        let active_shells = guard
            .sessions
            .iter()
            .filter(|(k, s)| k.as_str() != shell_id && lock_unpoisoned(s).is_shell)
            .count()
            + guard.retiring_shells.len()
            + pending;
        if let Some(limit) = shell_cap
            && active_shells >= limit
        {
            guard.admission_refusals += 1;
            return Err(format!(
                "host_resource_busy: Active terminal shell limit ({limit}) reached."
            ));
        }
        guard
            .pending_shells
            .insert(shell_id.to_owned(), workspace.to_owned());
        Ok(ShellStartGuard(
            &self.state,
            shell_id.to_owned(),
            &self.shell_started,
        ))
    }

    pub(super) fn get_resource_admission_status(
        &self,
        (active_threads, pending_agents): (usize, usize),
        (active_generations, pending_generations): (usize, usize),
    ) -> Value {
        let (resolution, policy, _) = self.read_admission_policy();
        let guard = lock_unpoisoned(&self.state);
        let active_shells = guard
            .sessions
            .values()
            .filter(|s| lock_unpoisoned(s).is_shell)
            .count();
        let retiring_shells = guard.retiring_shells.len();
        let pending_shells = guard
            .pending_shells
            .keys()
            .filter(|id| !guard.sessions.contains_key(*id))
            .count();
        let refusals = guard.admission_refusals;
        drop(guard);

        let total = active_shells
            + retiring_shells
            + pending_shells
            + active_threads
            + pending_agents
            + active_generations
            + pending_generations;
        json!({
            "resolution": resolution,
            "policy": policy,
            "usage": {
                "agentSessions": { "active": active_threads, "pending": pending_agents, "retiring": 0 },
                "terminalShells": { "active": active_shells, "pending": pending_shells, "retiring": retiring_shells },
                "generationHelpers": { "active": active_generations, "pending": pending_generations, "retiring": 0 },
                "total": total,
                "refusals": refusals,
            },
            "gitProcesses": super::git_admission::global_git_admission().usage_json(),
        })
    }

    fn resolve_link_metadata(&self, payload: &Value) -> Result<Value, String> {
        let url = req_str(payload, "url")?;
        if !url.starts_with("https://") && !url.starts_with("http://") {
            return Ok(json!({ "title": Value::Null, "description": Value::Null }));
        }
        let html_result = fetch_link_preview_html(url);
        let Ok(fetched) = html_result else {
            return Ok(json!({ "title": Value::Null, "description": Value::Null }));
        };
        let html = fetched.get("html").and_then(Value::as_str).unwrap_or("");
        let (title, description) = parse_link_metadata(html);
        Ok(json!({ "title": title, "description": description }))
    }

    // -----------------------------------------------------------------------
    // Workflows (`workflowGetRun`, `workflowAgentChat`)
    // -----------------------------------------------------------------------

    fn workflow_get_run(&self, payload: &Value) -> Result<Value, String> {
        let manifest_path = req_str(payload, "manifestPath")?;
        let transcript_dir = payload
            .get("transcriptDir")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let include_chats = payload
            .get("includeAgentChats")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let location: ProjectLocation = payload
            .get("location")
            .ok_or_else(|| "location is required".to_owned())
            .and_then(|v| {
                serde_json::from_value(v.clone()).map_err(|e| format!("Invalid location: {e}"))
            })?;

        let resolved_manifest = resolve_location_path(&location, manifest_path)?;
        match fs::read_to_string(&resolved_manifest) {
            Ok(raw) => {
                let parsed: Value = serde_json::from_str(&raw)
                    .map_err(|e| format!("Invalid workflow manifest JSON: {e}"))?;
                let mut run = parse_workflow_manifest(&parsed, manifest_path)?;
                if include_chats && let Some(dir) = transcript_dir {
                    let resolved_dir = resolve_location_path(&location, dir)?;
                    let transcript_agents = read_transcript_agents(&resolved_dir);
                    merge_transcript_agents(&mut run, &transcript_agents);
                }
                let mtime_ms = fs::metadata(&resolved_manifest)
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64);
                let mut out = json!({ "run": run });
                if let Some(ms) = mtime_ms
                    && let Some(map) = out.as_object_mut()
                {
                    map.insert("mtimeMs".to_owned(), json!(ms));
                }
                Ok(out)
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                let Some(dir) = transcript_dir else {
                    return Ok(json!({ "run": Value::Null }));
                };
                let resolved_dir = resolve_location_path(&location, dir)?;
                let journal_agents = read_journal_agents(&resolved_dir);
                if include_chats {
                    let transcript_agents = read_transcript_agents(&resolved_dir);
                    if !journal_agents.is_empty() || !transcript_agents.is_empty() {
                        let merged =
                            merge_journal_and_transcript(&journal_agents, &transcript_agents);
                        let run = synthesize_inflight_run(manifest_path, merged);
                        return Ok(json!({ "run": run }));
                    }
                }
                if !journal_agents.is_empty() {
                    let agents: Vec<Value> = journal_agents
                        .into_values()
                        .map(|j| {
                            let mut a = json!({
                                "agentId": j.agent_id,
                                "label": j.agent_id,
                                "state": j.state,
                            });
                            if let Some(prev) = j.result_preview
                                && let Some(m) = a.as_object_mut()
                            {
                                m.insert("resultPreview".to_owned(), json!(prev));
                            }
                            a
                        })
                        .collect();
                    return Ok(json!({ "run": synthesize_inflight_run(manifest_path, agents) }));
                }
                let meta_ids = list_started_agent_ids(&resolved_dir);
                if !meta_ids.is_empty() {
                    let agents: Vec<Value> = meta_ids
                        .into_iter()
                        .map(|id| json!({ "agentId": id, "label": id, "state": "running" }))
                        .collect();
                    return Ok(json!({ "run": synthesize_inflight_run(manifest_path, agents) }));
                }
                Ok(json!({ "run": Value::Null }))
            }
            Err(err) => Err(format!("Failed to read workflow manifest: {err}")),
        }
    }

    fn workflow_agent_chat(&self, payload: &Value) -> Result<Value, String> {
        let thread_id = req_str(payload, "threadId")?;
        let transcript_dir = req_str(payload, "transcriptDir")?;
        let agent_id = req_str(payload, "agentId")?;
        let agent_finished = payload
            .get("agentFinished")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let location: ProjectLocation = payload
            .get("location")
            .ok_or_else(|| "location is required".to_owned())
            .and_then(|v| {
                serde_json::from_value(v.clone()).map_err(|e| format!("Invalid location: {e}"))
            })?;

        let resolved_dir = resolve_location_path(&location, transcript_dir)?;
        let jsonl_path = resolved_dir.join(format!("agent-{agent_id}.jsonl"));
        let raw = match fs::read_to_string(&jsonl_path) {
            Ok(s) => s,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return Ok(json!({ "events": [] }));
            }
            Err(err) => return Err(format!("Failed to read agent transcript: {err}")),
        };

        let events = parse_agent_chat_events(thread_id, agent_id, &raw, agent_finished);
        Ok(json!({ "events": events }))
    }

    // -----------------------------------------------------------------------
    // Cross-agent routing & confirmation
    // -----------------------------------------------------------------------

    pub(super) fn get_crossagent_routing(&self) -> Value {
        let settings = crate::settings_authority::read_compat_shared_object(
            self.settings.as_deref(),
            self.db.as_deref(),
        )
        .map(|(obj, _)| obj)
        .unwrap_or_else(|_| json!({}));

        let statuses = self
            .routing_statuses
            .as_ref()
            .map(|statuses| lock_unpoisoned(statuses));
        crossagent_routing_snapshot(statuses.as_ref().map_or(&[], |s| s.0.as_slice()), &settings)
    }

    fn confirm_crossagent_routing_override(&self, payload: &Value) -> Result<(), String> {
        let request_id = req_str(payload, "requestId")?;
        if Uuid::parse_str(request_id).is_err() {
            return Err("requestId must be a valid UUID".to_owned());
        }
        let ok = payload
            .get("ok")
            .and_then(Value::as_bool)
            .ok_or_else(|| "ok must be a boolean".to_owned())?;
        let error = payload
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_owned);
        lock_unpoisoned(&self.state)
            .routing_confirmations
            .insert(request_id.to_owned(), ConfirmationRecord { ok, error });
        Ok(())
    }

    fn confirm_supervisor_settings_edits(&self, payload: &Value) -> Result<(), String> {
        let request_id = req_str(payload, "requestId")?;
        if Uuid::parse_str(request_id).is_err() {
            return Err("requestId must be a valid UUID".to_owned());
        }
        let ok = payload
            .get("ok")
            .and_then(Value::as_bool)
            .ok_or_else(|| "ok must be a boolean".to_owned())?;
        let error = payload
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_owned);
        lock_unpoisoned(&self.state)
            .settings_confirmations
            .insert(request_id.to_owned(), ConfirmationRecord { ok, error });
        Ok(())
    }
}

impl Drop for TerminalAndCoreService {
    fn drop(&mut self) {
        self.clean_shutdown();
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

struct TerminalOutputChunkPayload<'a> {
    thread_id: &'a str,
    instance_id: &'a str,
    is_shell: bool,
    text: &'a str,
    from_cursor: usize,
    output_length: usize,
    cols: Option<u32>,
    stream_commit: Option<super::execd_client::ExecdStreamCommit<'a>>,
}

fn publish_terminal_output_chunk(
    events: &EventBus,
    scrollback_persistence: Option<&TerminalScrollbackPersistence<EmbeddedDb>>,
    chunk: TerminalOutputChunkPayload<'_>,
) {
    if let Some(sb) = scrollback_persistence
        && !chunk.is_shell
        && !chunk.thread_id.starts_with("shell:")
    {
        let commit_ref = chunk.stream_commit.map(|c| StreamCommitRef {
            execution_generation_id: c.execution_generation_id.to_owned(),
            stream_generation_id: c.stream_generation_id.to_owned(),
            scope_key: c.scope_key.to_owned(),
            root_id: c.root_id.to_owned(),
            high_water_byte: c.high_water_byte,
            committed_at: None,
            cursor: Some(chunk.output_length),
            seq: None,
        });
        sb.enqueue_output(
            chunk.thread_id,
            chunk.text.to_owned(),
            chunk.output_length,
            chunk.instance_id,
            chunk.cols,
            commit_ref,
        );
    }

    let mut thread_out = Map::new();
    thread_out.insert("type".to_owned(), json!("thread-output"));
    thread_out.insert("threadId".to_owned(), json!(chunk.thread_id));
    thread_out.insert("data".to_owned(), json!(chunk.text));
    thread_out.insert("fromCursor".to_owned(), json!(chunk.from_cursor));
    thread_out.insert("outputLength".to_owned(), json!(chunk.output_length));
    thread_out.insert("terminalInstanceId".to_owned(), json!(chunk.instance_id));
    if let Some(c) = chunk.cols {
        thread_out.insert("terminalColumns".to_owned(), json!(c));
    }
    if let Some(c) = chunk.stream_commit {
        thread_out.insert(
            "streamCommit".to_owned(),
            json!({
                "executionGenerationId": c.execution_generation_id,
                "streamGenerationId": c.stream_generation_id,
                "scopeKey": c.scope_key,
                "rootId": c.root_id,
                "highWaterByte": c.high_water_byte,
            }),
        );
    }
    events.publish(Value::Object(thread_out));
}

fn req_str<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("{key} is required"))
}

fn req_u16_dim(value: &Value, key: &str) -> Result<u16, String> {
    let n = value
        .get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| format!("{key} must be a positive integer"))?;
    if n == 0 || n > 32_767 {
        return Err(format!("{key} out of range"));
    }
    u16::try_from(n).map_err(|_| format!("{key} out of range"))
}

fn parse_initial_size(size: Option<&Value>) -> Result<(u16, u16), String> {
    let Some(size) = size else {
        return Ok((DEFAULT_TERMINAL_COLS, DEFAULT_TERMINAL_ROWS));
    };
    if size.is_null() {
        return Ok((DEFAULT_TERMINAL_COLS, DEFAULT_TERMINAL_ROWS));
    }
    let cols = req_u16_dim(size, "cols")?;
    let rows = req_u16_dim(size, "rows")?;
    Ok((cols, rows))
}

fn collect_sanitized_env() -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    for (k, v) in std::env::vars() {
        if k.is_empty() || k.contains('=') || k.contains('\0') || v.contains('\0') {
            continue;
        }
        env.insert(k, v);
    }
    env
}

fn parse_windows_shell_arguments(value: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut token_started = false;
    let mut chars = value.chars().peekable();

    let push = |args: &mut Vec<String>, current: &mut String, token_started: &mut bool| {
        if *token_started || !current.is_empty() {
            args.push(std::mem::take(current));
            *token_started = false;
        }
    };

    while let Some(ch) = chars.next() {
        if quote == Some('"') && ch == '\\' {
            if matches!(chars.peek(), Some('"' | '\\')) {
                if let Some(escaped) = chars.next() {
                    current.push(escaped);
                }
            } else {
                current.push('\\');
            }
            token_started = true;
            continue;
        }
        if let Some(active_quote) = quote {
            if ch == active_quote {
                quote = None;
            } else {
                current.push(ch);
            }
            token_started = true;
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            token_started = true;
            continue;
        }
        if ch.is_whitespace() {
            push(&mut args, &mut current, &mut token_started);
            continue;
        }
        current.push(ch);
        token_started = true;
    }
    push(&mut args, &mut current, &mut token_started);
    args
}

fn select_windows_shell_from_available(
    available: Option<&Vec<Value>>,
    windows_runtime: &str,
    settings: Option<&Map<String, Value>>,
) -> (String, Vec<String>) {
    if windows_runtime == "powershell" {
        let internal_override = settings
            .and_then(|m| m.get("windowsInternalShellPath"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("auto"));
        let selected_internal = internal_override.and_then(|target| {
            available.and_then(|list| {
                list.iter().find(|item| {
                    item.get("path")
                        .and_then(Value::as_str)
                        .is_some_and(|p| p.eq_ignore_ascii_case(target))
                })
            })
        });
        let found = selected_internal.or_else(|| {
            available.and_then(|list| {
                list.iter()
                    .find(|item| item.get("kind").and_then(Value::as_str) == Some("pwsh"))
                    .or_else(|| {
                        list.iter().find(|item| {
                            item.get("kind").and_then(Value::as_str) == Some("powershell")
                        })
                    })
                    .or_else(|| list.first())
            })
        });
        let resolved = found.and_then(|item| {
            let p = item.get("path").and_then(Value::as_str)?;
            let k = item.get("kind").and_then(Value::as_str).unwrap_or("cmd");
            Some((p.to_owned(), k.to_owned()))
        });
        return match resolved {
            Some((shell_path, kind)) => {
                let args = if kind == "cmd" {
                    Vec::new()
                } else {
                    vec!["-NoLogo".to_owned()]
                };
                (shell_path, args)
            }
            None => ("cmd.exe".to_owned(), Vec::new()),
        };
    }

    let override_path = settings
        .and_then(|m| m.get("windowsShellPath"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("auto"));
    let raw_args = settings
        .and_then(|m| m.get("windowsShellArguments"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let selected = override_path.and_then(|target| {
        available.and_then(|list| {
            list.iter().find(|item| {
                item.get("path")
                    .and_then(Value::as_str)
                    .is_some_and(|p| p.eq_ignore_ascii_case(target))
            })
        })
    });
    let stale_override = override_path.is_some() && selected.is_none();
    let chosen = selected.or_else(|| available.and_then(|list| list.first()));
    let (shell_path, kind) = match chosen.and_then(|item| {
        let p = item.get("path").and_then(Value::as_str)?;
        let k = item.get("kind").and_then(Value::as_str).unwrap_or("cmd");
        Some((p.to_owned(), k.to_owned()))
    }) {
        Some(pair) => pair,
        None => ("cmd.exe".to_owned(), "cmd".to_owned()),
    };
    let mut args = if kind == "pwsh" || kind == "powershell" {
        vec!["-NoLogo".to_owned()]
    } else {
        Vec::new()
    };
    if !stale_override {
        args.extend(parse_windows_shell_arguments(raw_args));
    }
    (shell_path, args)
}

fn build_shell_command(
    location: &ProjectLocation,
    start_in_home: bool,
    windows_runtime: &str,
    settings: Option<&Map<String, Value>>,
) -> (String, Vec<String>, String) {
    match location {
        ProjectLocation::Wsl {
            distro, linux_path, ..
        } => {
            let system_root = std::env::var("SystemRoot")
                .or_else(|_| std::env::var("windir"))
                .unwrap_or_else(|_| r"C:\Windows".to_owned());
            let wsl = PathBuf::from(system_root)
                .join("System32")
                .join("wsl.exe")
                .to_string_lossy()
                .into_owned();
            let cd = if start_in_home {
                "~"
            } else {
                linux_path.as_str()
            };
            (
                wsl,
                vec![
                    "-d".to_owned(),
                    distro.clone(),
                    "--cd".to_owned(),
                    cd.to_owned(),
                ],
                std::env::current_dir()
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_else(|_| ".".to_owned()),
            )
        }
        ProjectLocation::Windows { path, .. } => {
            let cwd = if start_in_home {
                std::env::var("USERPROFILE").unwrap_or_else(|_| path.clone())
            } else {
                path.clone()
            };
            let shells_val = crate::managed_supervisor::shells::list_available();
            let (shell_path, args) = select_windows_shell_from_available(
                shells_val.as_array(),
                windows_runtime,
                settings,
            );
            (shell_path, args, cwd)
        }
        ProjectLocation::Posix { path, .. } => {
            let cwd = if start_in_home {
                std::env::var("HOME").unwrap_or_else(|_| path.clone())
            } else {
                path.clone()
            };
            let shell = std::env::var("SHELL")
                .ok()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "/bin/sh".to_owned());
            let args = if shell.ends_with("/sh") {
                Vec::new()
            } else {
                vec!["-l".to_owned()]
            };
            (shell, args, cwd)
        }
    }
}

fn decode_utf16le_base64(b64: &str) -> Option<String> {
    let bytes = STANDARD.decode(b64).ok()?;
    if bytes.len() % 2 != 0 {
        return None;
    }
    let units: Vec<u16> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| u16::from_le_bytes(*pair))
        .collect();
    Some(String::from_utf16_lossy(&units))
}

fn fetch_link_preview_html(url: &str) -> Result<Value, String> {
    let (_tx, rx) = tokio::sync::watch::channel(());
    if tokio::runtime::Handle::try_current().is_ok() {
        let url_owned = url.to_owned();
        let join = std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|e| format!("Failed to build link preview runtime: {e}"))?;
            let _guard = rt.enter();
            crate::managed_supervisor::link_preview::fetch(&url_owned, rx)
        });
        join.join()
            .map_err(|_| "Link preview worker thread failed".to_owned())?
    } else {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| format!("Failed to build link preview runtime: {e}"))?;
        let _guard = rt.enter();
        crate::managed_supervisor::link_preview::fetch(url, rx)
    }
}

/// Extract `og:title` / `<title>` and `og:description` / `description` from HTML.
pub fn parse_link_metadata(html: &str) -> (Option<String>, Option<String>) {
    let meta = read_meta_tags(html);
    let raw_title = meta
        .get("og:title")
        .map(String::as_str)
        .or_else(|| extract_title_tag(html));
    let raw_desc = meta
        .get("og:description")
        .or_else(|| meta.get("description"))
        .map(String::as_str);
    (
        raw_title.and_then(|s| clean_metadata_text(s, 240)),
        raw_desc.and_then(|s| clean_metadata_text(s, 600)),
    )
}

fn extract_title_tag(html: &str) -> Option<&str> {
    let lower = html.to_ascii_lowercase();
    let start = lower.find("<title")?;
    let after_open = html[start..].find('>')? + start + 1;
    let close_rel = lower[after_open..].find("</title>")?;
    Some(&html[after_open..after_open + close_rel])
}

fn read_meta_tags(html: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let lower = html.to_ascii_lowercase();
    let mut cursor = 0usize;
    while let Some(rel) = lower[cursor..].find("<meta") {
        let start = cursor + rel;
        let Some(end_rel) = html[start..].find('>') else {
            break;
        };
        let tag = &html[start..=start + end_rel];
        cursor = start + end_rel + 1;
        let attrs = parse_html_attributes(tag);
        let key = attrs
            .get("property")
            .or_else(|| attrs.get("name"))
            .map(|k| k.to_ascii_lowercase());
        if let (Some(k), Some(content)) = (key, attrs.get("content"))
            && !k.is_empty()
            && !content.is_empty()
        {
            out.entry(k).or_insert_with(|| content.clone());
        }
    }
    out
}

fn parse_html_attributes(tag: &str) -> HashMap<String, String> {
    let mut attrs = HashMap::new();
    let bytes = tag.as_bytes();
    let mut i = 5usize.min(bytes.len()); // skip "<meta"
    while i < bytes.len() {
        while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
            i += 1;
        }
        let name_start = i;
        while i < bytes.len()
            && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-' || bytes[i] == b':')
        {
            i += 1;
        }
        if i == name_start {
            i += 1;
            continue;
        }
        let name = tag[name_start..i].to_ascii_lowercase();
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let val = if bytes[i] == b'"' || bytes[i] == b'\'' {
            let quote = bytes[i];
            i += 1;
            let start = i;
            while i < bytes.len() && bytes[i] != quote {
                i += 1;
            }
            let s = &tag[start..i];
            if i < bytes.len() {
                i += 1;
            }
            s
        } else {
            let start = i;
            while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
                i += 1;
            }
            &tag[start..i]
        };
        attrs.insert(name, val.to_owned());
    }
    attrs
}

fn clean_metadata_text(raw: &str, max_len: usize) -> Option<String> {
    let decoded = decode_html_entities(raw);
    let collapsed: String = decoded.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.chars().count() <= max_len {
        return Some(trimmed.to_owned());
    }
    let truncated: String = trimmed.chars().take(max_len.saturating_sub(1)).collect();
    Some(format!("{}…", truncated.trim_end()))
}

fn decode_html_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        if let Some(semi) = after.find(';')
            && semi > 0
            && semi <= 12
        {
            let entity = &after[..semi];
            let replacement = match entity.to_ascii_lowercase().as_str() {
                "amp" => Some("&".to_owned()),
                "apos" | "#39" => Some("'".to_owned()),
                "gt" => Some(">".to_owned()),
                "lt" => Some("<".to_owned()),
                "quot" => Some("\"".to_owned()),
                "nbsp" => Some(" ".to_owned()),
                "hellip" => Some("…".to_owned()),
                "mdash" => Some("—".to_owned()),
                "ndash" => Some("–".to_owned()),
                code if code.starts_with("#x") => u32::from_str_radix(&code[2..], 16)
                    .ok()
                    .and_then(char::from_u32)
                    .map(|c| c.to_string()),
                code if code.starts_with('#') => code[1..]
                    .parse::<u32>()
                    .ok()
                    .and_then(char::from_u32)
                    .map(|c| c.to_string()),
                _ => None,
            };
            if let Some(rep) = replacement {
                out.push_str(&rep);
                rest = &after[semi + 1..];
                continue;
            }
        }
        out.push('&');
        rest = after;
    }
    out.push_str(rest);
    out
}

// ---------------------------------------------------------------------------
// Workflow manifest & agent chat transcript helpers
// ---------------------------------------------------------------------------

fn resolve_location_path(location: &ProjectLocation, target: &str) -> Result<PathBuf, String> {
    match location {
        ProjectLocation::Wsl {
            unc_path,
            linux_path,
            ..
        } => {
            if !target.starts_with('/') {
                return Err(format!(
                    "workflows: expected absolute linux path, got '{target}'"
                ));
            }
            let linux_win = linux_path.replace('/', "\\");
            if !unc_path.ends_with(&linux_win) {
                return Err(format!(
                    "workflows: uncPath '{unc_path}' does not end with translated linuxPath '{linux_win}'"
                ));
            }
            let wsl_root = &unc_path[..unc_path.len() - linux_win.len()];
            let converted = target.replace('/', "\\");
            Ok(PathBuf::from(format!("{wsl_root}{converted}")))
        }
        ProjectLocation::Windows { .. } | ProjectLocation::Posix { .. } => {
            Ok(PathBuf::from(target))
        }
    }
}

fn parse_workflow_manifest(raw: &Value, source_path: &str) -> Result<Value, String> {
    let Some(obj) = raw.as_object() else {
        return Err(format!(
            "workflows: manifest is not an object ({source_path})"
        ));
    };

    let mut phases: Vec<Value> = Vec::new();
    let mut phase_by_title: HashMap<String, usize> = HashMap::new();
    let mut phase_by_index: HashMap<usize, usize> = HashMap::new();

    if let Some(declared) = obj.get("phases").and_then(Value::as_array) {
        for entry in declared {
            let Some(p) = entry.as_object() else {
                continue;
            };
            let Some(title) = p
                .get("title")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let mut phase = json!({ "title": title, "agents": [] });
            if let Some(detail) = p
                .get("detail")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                && let Some(m) = phase.as_object_mut()
            {
                m.insert("detail".to_owned(), json!(detail));
            }
            let idx = phases.len();
            phase_by_title.insert(title.to_owned(), idx);
            phases.push(phase);
        }
    }

    let mut current_phase: Option<usize> = None;
    let mut unphased_agents: Vec<Value> = Vec::new();

    if let Some(progress) = obj.get("workflowProgress").and_then(Value::as_array) {
        for entry in progress {
            let Some(ev) = entry.as_object() else {
                continue;
            };
            let kind = ev.get("type").and_then(Value::as_str).unwrap_or("");
            if kind == "workflow_phase" {
                let Some(title) = ev
                    .get("title")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let idx = if let Some(&existing) = phase_by_title.get(title) {
                    existing
                } else {
                    let mut phase = json!({ "title": title, "agents": [] });
                    if let Some(detail) = ev
                        .get("detail")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        && let Some(m) = phase.as_object_mut()
                    {
                        m.insert("detail".to_owned(), json!(detail));
                    }
                    let new_idx = phases.len();
                    phase_by_title.insert(title.to_owned(), new_idx);
                    phases.push(phase);
                    new_idx
                };
                if let Some(p_idx) = ev
                    .get("index")
                    .and_then(Value::as_u64)
                    .and_then(|v| usize::try_from(v).ok())
                {
                    phase_by_index.insert(p_idx, idx);
                }
                current_phase = Some(idx);
                continue;
            }
            if kind == "workflow_agent"
                && let Some(agent) = parse_workflow_agent(ev)
            {
                let target_idx = agent
                    .get("phaseIndex")
                    .and_then(Value::as_u64)
                    .and_then(|v| usize::try_from(v).ok())
                    .and_then(|pi| phase_by_index.get(&pi).copied())
                    .or_else(|| {
                        agent
                            .get("phaseTitle")
                            .and_then(Value::as_str)
                            .and_then(|pt| phase_by_title.get(pt).copied())
                    })
                    .or(current_phase);
                if let Some(idx) = target_idx
                    && let Some(arr) = phases
                        .get_mut(idx)
                        .and_then(|p| p.get_mut("agents"))
                        .and_then(Value::as_array_mut)
                {
                    arr.push(agent);
                } else {
                    unphased_agents.push(agent);
                }
            }
        }
    }

    let counted: u64 = unphased_agents.len() as u64
        + phases
            .iter()
            .filter_map(|p| p.get("agents").and_then(Value::as_array))
            .map(|a| a.len() as u64)
            .sum::<u64>();
    let agent_count = obj
        .get("agentCount")
        .and_then(Value::as_u64)
        .unwrap_or(counted);
    let status = normalize_run_status(obj.get("status").and_then(Value::as_str));
    let run_id = obj
        .get("runId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(source_path);

    if status == "cancelled" {
        for phase in &mut phases {
            if let Some(agents) = phase.get_mut("agents").and_then(Value::as_array_mut) {
                for agent in agents {
                    mark_non_terminal_cancelled(agent);
                }
            }
        }
        for agent in &mut unphased_agents {
            mark_non_terminal_cancelled(agent);
        }
    }

    let mut run = json!({
        "runId": run_id,
        "status": status,
        "agentCount": agent_count,
        "phases": phases,
        "unphasedAgents": unphased_agents,
    });
    if let Some(map) = run.as_object_mut() {
        for key in [
            "taskId",
            "workflowName",
            "summary",
            "defaultModel",
            "scriptPath",
        ] {
            if let Some(v) = obj
                .get(key)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                map.insert(key.to_owned(), json!(v));
            }
        }
        for key in ["startTime", "durationMs", "totalTokens", "totalToolCalls"] {
            if let Some(v) = obj.get(key).filter(|val| val.is_number()) {
                map.insert(key.to_owned(), v.clone());
            }
        }
    }
    Ok(run)
}

fn parse_workflow_agent(ev: &Map<String, Value>) -> Option<Value> {
    let agent_id = ev
        .get("agentId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;
    let label = ev
        .get("label")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;
    let mut agent = json!({ "agentId": agent_id, "label": label });
    if let Some(map) = agent.as_object_mut() {
        for key in [
            "model",
            "phaseTitle",
            "lastToolName",
            "promptPreview",
            "resultPreview",
        ] {
            if let Some(v) = ev
                .get(key)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                map.insert(key.to_owned(), json!(v));
            }
        }
        for key in [
            "phaseIndex",
            "startedAt",
            "queuedAt",
            "lastProgressAt",
            "durationMs",
            "tokens",
            "toolCalls",
            "attempt",
        ] {
            if let Some(v) = ev.get(key).filter(|val| val.is_number()) {
                map.insert(key.to_owned(), v.clone());
            }
        }
        if let Some(state) = ev.get("state").and_then(Value::as_str) {
            let normalized = match state {
                "queued" | "running" | "done" | "failed" | "cancelled" => Some(state),
                "progress" => Some("running"),
                _ => None,
            };
            if let Some(st) = normalized {
                map.insert("state".to_owned(), json!(st));
            }
        }
    }
    Some(agent)
}

fn normalize_run_status(raw: Option<&str>) -> &'static str {
    match raw {
        Some("running") => "running",
        Some("completed") => "completed",
        Some("failed") => "failed",
        Some("cancelled") | Some("killed") => "cancelled",
        _ => "unknown",
    }
}

fn mark_non_terminal_cancelled(agent: &mut Value) {
    let state = agent.get("state").and_then(Value::as_str);
    if !matches!(state, Some("done" | "failed" | "cancelled"))
        && let Some(map) = agent.as_object_mut()
    {
        map.insert("state".to_owned(), json!("cancelled"));
    }
}

struct JournalAgent {
    agent_id: String,
    state: &'static str,
    result_preview: Option<String>,
}

fn read_journal_agents(dir: &Path) -> HashMap<String, JournalAgent> {
    let mut by_id = HashMap::new();
    let Ok(raw) = fs::read_to_string(dir.join("journal.jsonl")) else {
        return by_id;
    };
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let Some(agent_id) = record.get("agentId").and_then(Value::as_str) else {
            continue;
        };
        let Some(kind) = record.get("type").and_then(Value::as_str) else {
            continue;
        };
        match kind {
            "started" => {
                by_id.entry(agent_id.to_owned()).or_insert(JournalAgent {
                    agent_id: agent_id.to_owned(),
                    state: "running",
                    result_preview: None,
                });
            }
            "result" => {
                let preview = record.get("result").and_then(|v| {
                    if v.is_null() {
                        None
                    } else if let Some(s) = v.as_str() {
                        Some(s.to_owned())
                    } else {
                        serde_json::to_string(v).ok()
                    }
                });
                by_id.insert(
                    agent_id.to_owned(),
                    JournalAgent {
                        agent_id: agent_id.to_owned(),
                        state: "done",
                        result_preview: preview,
                    },
                );
            }
            "error" | "failed" => {
                by_id.insert(
                    agent_id.to_owned(),
                    JournalAgent {
                        agent_id: agent_id.to_owned(),
                        state: "failed",
                        result_preview: None,
                    },
                );
            }
            _ => {}
        }
    }
    by_id
}

fn read_transcript_agents(dir: &Path) -> HashMap<String, Value> {
    let mut agents = HashMap::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return agents;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if let Some(agent_id) = name
            .strip_prefix("agent-")
            .and_then(|rest| rest.strip_suffix(".jsonl"))
            && !agent_id.is_empty()
            && !agent_id.contains('.')
            && let Ok(raw) = fs::read_to_string(entry.path())
        {
            agents.insert(
                agent_id.to_owned(),
                parse_agent_jsonl_summary(agent_id, &raw),
            );
        }
    }
    agents
}

fn list_started_agent_ids(dir: &Path) -> Vec<String> {
    let mut ids = Vec::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return ids;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if let Some(id) = name
            .strip_prefix("agent-")
            .and_then(|rest| rest.strip_suffix(".meta.json"))
            && !id.is_empty()
            && !id.contains('.')
        {
            ids.push(id.to_owned());
        }
    }
    ids.sort();
    ids
}

fn parse_agent_jsonl_summary(agent_id: &str, raw: &str) -> Value {
    let mut chat = Vec::<Value>::new();
    let mut model: Option<String> = None;
    let mut prompt_text: Option<String> = None;
    let mut result_text: Option<String> = None;
    let mut last_tool_name: Option<String> = None;
    let mut tokens: u64 = 0;
    let mut tool_calls: u64 = 0;

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let kind = record.get("type").and_then(Value::as_str);
        if !matches!(kind, Some("user" | "assistant")) {
            continue;
        }
        let Some(message) = record.get("message").and_then(Value::as_object) else {
            continue;
        };
        let ts = record.get("timestamp").and_then(Value::as_str);
        if kind == Some("assistant") {
            if let Some(m) = message.get("model").and_then(Value::as_str) {
                model = Some(m.to_owned());
            }
            if let Some(usage) = message.get("usage").and_then(Value::as_object) {
                for key in [
                    "input_tokens",
                    "output_tokens",
                    "cache_creation_input_tokens",
                    "cache_read_input_tokens",
                ] {
                    tokens += usage.get(key).and_then(Value::as_u64).unwrap_or(0);
                }
            }
        }
        if let Some(content) = message.get("content") {
            if let Some(text) = content.as_str() {
                if kind == Some("user") && prompt_text.is_none() {
                    prompt_text = Some(text.to_owned());
                } else if kind == Some("assistant") {
                    result_text = Some(text.to_owned());
                }
                let mut entry = json!({ "role": kind.unwrap_or("assistant"), "text": text });
                if let Some(t) = ts
                    && let Some(m) = entry.as_object_mut()
                {
                    m.insert("timestamp".to_owned(), json!(t));
                }
                chat.push(entry);
            } else if let Some(parts) = content.as_array() {
                for part in parts {
                    let Some(pobj) = part.as_object() else {
                        continue;
                    };
                    match pobj.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            if let Some(text) = pobj.get("text").and_then(Value::as_str) {
                                if kind == Some("user") && prompt_text.is_none() {
                                    prompt_text = Some(text.to_owned());
                                } else if kind == Some("assistant") {
                                    result_text = Some(text.to_owned());
                                }
                                let mut entry = json!({
                                    "role": kind.unwrap_or("assistant"),
                                    "text": text,
                                });
                                if let Some(t) = ts
                                    && let Some(m) = entry.as_object_mut()
                                {
                                    m.insert("timestamp".to_owned(), json!(t));
                                }
                                chat.push(entry);
                            }
                        }
                        Some("tool_use") => {
                            tool_calls += 1;
                            let name = pobj.get("name").and_then(Value::as_str);
                            if let Some(n) = name {
                                last_tool_name = Some(n.to_owned());
                            }
                            let mut entry = json!({ "role": "tool" });
                            if let Some(m) = entry.as_object_mut() {
                                if let Some(n) = name {
                                    m.insert("title".to_owned(), json!(n));
                                }
                                if let Some(input) = pobj.get("input")
                                    && let Ok(s) = serde_json::to_string(input)
                                {
                                    m.insert("text".to_owned(), json!(s));
                                }
                                if let Some(t) = ts {
                                    m.insert("timestamp".to_owned(), json!(t));
                                }
                            }
                            chat.push(entry);
                        }
                        Some("tool_result") => {
                            let mut entry = json!({ "role": "tool", "title": "Tool result" });
                            if let Some(m) = entry.as_object_mut() {
                                if let Some(c) = pobj.get("content") {
                                    let text = c
                                        .as_str()
                                        .map(str::to_owned)
                                        .or_else(|| serde_json::to_string(c).ok());
                                    if let Some(txt) = text {
                                        m.insert("text".to_owned(), json!(txt));
                                    }
                                }
                                if let Some(t) = ts {
                                    m.insert("timestamp".to_owned(), json!(t));
                                }
                            }
                            chat.push(entry);
                        }
                        _ => {}
                    }
                }
            }
        }
    }

    let mut agent = json!({
        "agentId": agent_id,
        "label": agent_id,
        "state": "running",
    });
    if let Some(map) = agent.as_object_mut() {
        if let Some(m) = model {
            map.insert("model".to_owned(), json!(m));
        }
        if tokens > 0 {
            map.insert("tokens".to_owned(), json!(tokens));
        }
        if tool_calls > 0 {
            map.insert("toolCalls".to_owned(), json!(tool_calls));
        }
        if let Some(tool) = last_tool_name {
            map.insert("lastToolName".to_owned(), json!(tool));
        }
        if let Some(p) = prompt_text {
            map.insert("promptPreview".to_owned(), json!(preview_text(&p)));
        }
        if let Some(r) = result_text {
            map.insert("resultPreview".to_owned(), json!(preview_text(&r)));
        }
        if !chat.is_empty() {
            map.insert("chat".to_owned(), Value::Array(chat));
        }
    }
    agent
}

fn preview_text(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= 1000 {
        trimmed.to_owned()
    } else {
        let prefix: String = trimmed.chars().take(1000).collect();
        format!("{prefix}...")
    }
}

fn merge_transcript_agents(run: &mut Value, transcript_agents: &HashMap<String, Value>) {
    if transcript_agents.is_empty() {
        return;
    }
    if let Some(phases) = run.get_mut("phases").and_then(Value::as_array_mut) {
        for phase in phases {
            if let Some(agents) = phase.get_mut("agents").and_then(Value::as_array_mut) {
                for agent in agents {
                    merge_single_agent(agent, transcript_agents);
                }
            }
        }
    }
    if let Some(unphased) = run.get_mut("unphasedAgents").and_then(Value::as_array_mut) {
        for agent in unphased {
            merge_single_agent(agent, transcript_agents);
        }
    }
}

fn merge_single_agent(agent: &mut Value, transcript_agents: &HashMap<String, Value>) {
    let Some(id) = agent
        .get("agentId")
        .and_then(Value::as_str)
        .map(str::to_owned)
    else {
        return;
    };
    let Some(fallback) = transcript_agents.get(&id).and_then(Value::as_object) else {
        return;
    };
    if let Some(map) = agent.as_object_mut() {
        for (k, v) in fallback {
            if k == "chat" || !map.contains_key(k) {
                map.insert(k.clone(), v.clone());
            }
        }
    }
}

fn merge_journal_and_transcript(
    journal: &HashMap<String, JournalAgent>,
    transcript: &HashMap<String, Value>,
) -> Vec<Value> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for (id, j) in journal {
        seen.insert(id.clone());
        let mut base = json!({
            "agentId": j.agent_id,
            "label": j.agent_id,
            "state": j.state,
        });
        if let Some(prev) = &j.result_preview
            && let Some(m) = base.as_object_mut()
        {
            m.insert("resultPreview".to_owned(), json!(prev));
        }
        merge_single_agent(&mut base, transcript);
        out.push(base);
    }
    for (id, t) in transcript {
        if !seen.contains(id) {
            out.push(t.clone());
        }
    }
    out
}

fn synthesize_inflight_run(manifest_path: &str, records: Vec<Value>) -> Value {
    let run_id = Path::new(manifest_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_owned();
    let agent_count = records.len();
    json!({
        "runId": run_id,
        "status": "running",
        "agentCount": agent_count,
        "phases": [],
        "unphasedAgents": records,
    })
}

fn parse_agent_chat_events(
    thread_id: &str,
    agent_id: &str,
    raw: &str,
    agent_finished: bool,
) -> Vec<Value> {
    let mut events = Vec::new();
    let mut seq: usize = 0;
    let mut next_id = || -> String {
        seq += 1;
        format!("wfa-{agent_id}-{seq}")
    };
    let mut open_tool_ids: Vec<String> = Vec::new();

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let kind = record.get("type").and_then(Value::as_str);
        let Some(message) = record.get("message").and_then(Value::as_object) else {
            continue;
        };
        match kind {
            Some("user") => {
                if let Some(text) = extract_plain_user_text(message) {
                    let item_id = next_id();
                    events.push(json!({
                        "type": "item.started",
                        "threadId": thread_id,
                        "itemId": item_id,
                        "itemType": "user_message",
                        "payload": { "content": [{ "kind": "text", "text": text }] },
                    }));
                    events.push(json!({
                        "type": "item.completed",
                        "threadId": thread_id,
                        "itemId": item_id,
                    }));
                }
                if let Some(parts) = message.get("content").and_then(Value::as_array) {
                    for part in parts {
                        if part.get("type").and_then(Value::as_str) == Some("tool_result")
                            && let Some(open_id) = open_tool_ids.pop()
                        {
                            events.push(json!({
                                "type": "item.completed",
                                "threadId": thread_id,
                                "itemId": open_id,
                            }));
                        }
                    }
                }
            }
            Some("assistant") => {
                if let Some(text) = message.get("content").and_then(Value::as_str) {
                    if !text.is_empty() {
                        let item_id = next_id();
                        events.push(json!({
                            "type": "item.started",
                            "threadId": thread_id,
                            "itemId": item_id,
                            "itemType": "assistant_message",
                            "payload": { "text": text },
                        }));
                        events.push(json!({
                            "type": "item.completed",
                            "threadId": thread_id,
                            "itemId": item_id,
                        }));
                    }
                } else if let Some(parts) = message.get("content").and_then(Value::as_array) {
                    for part in parts {
                        let Some(pobj) = part.as_object() else {
                            continue;
                        };
                        match pobj.get("type").and_then(Value::as_str) {
                            Some("text") => {
                                if let Some(text) = pobj.get("text").and_then(Value::as_str)
                                    && !text.is_empty()
                                {
                                    let item_id = next_id();
                                    events.push(json!({
                                        "type": "item.started",
                                        "threadId": thread_id,
                                        "itemId": item_id,
                                        "itemType": "assistant_message",
                                        "payload": { "text": text },
                                    }));
                                    events.push(json!({
                                        "type": "item.completed",
                                        "threadId": thread_id,
                                        "itemId": item_id,
                                    }));
                                }
                            }
                            Some("thinking") => {
                                if let Some(text) = pobj.get("thinking").and_then(Value::as_str)
                                    && !text.is_empty()
                                {
                                    let item_id = next_id();
                                    events.push(json!({
                                        "type": "item.started",
                                        "threadId": thread_id,
                                        "itemId": item_id,
                                        "itemType": "reasoning",
                                        "payload": { "text": text },
                                    }));
                                    events.push(json!({
                                        "type": "item.completed",
                                        "threadId": thread_id,
                                        "itemId": item_id,
                                    }));
                                }
                            }
                            Some("tool_use") => {
                                let item_id = next_id();
                                let name =
                                    pobj.get("name").and_then(Value::as_str).unwrap_or("tool");
                                let input = pobj.get("input").cloned().unwrap_or(Value::Null);
                                events.push(json!({
                                    "type": "item.started",
                                    "threadId": thread_id,
                                    "itemId": item_id,
                                    "itemType": "tool_call",
                                    "payload": { "name": name, "input": input },
                                }));
                                open_tool_ids.push(item_id);
                            }
                            _ => {}
                        }
                    }
                }
            }
            _ => {}
        }
    }

    if agent_finished {
        for item_id in open_tool_ids {
            events.push(json!({
                "type": "item.completed",
                "threadId": thread_id,
                "itemId": item_id,
            }));
        }
    }

    events
}

fn extract_plain_user_text(message: &Map<String, Value>) -> Option<String> {
    let content = message.get("content")?;
    if let Some(s) = content.as_str() {
        let trimmed = s.trim();
        return (!trimmed.is_empty()).then(|| trimmed.to_owned());
    }
    let parts = content.as_array()?;
    let mut texts = Vec::new();
    for part in parts {
        if part.get("type").and_then(Value::as_str) == Some("text")
            && let Some(t) = part.get("text").and_then(Value::as_str)
            && !t.is_empty()
        {
            texts.push(t);
        }
    }
    let joined = texts.join("\n");
    let trimmed = joined.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

fn crossagent_routing_snapshot(statuses: &[Value], settings: &Value) -> Value {
    let list = |key: &str| {
        settings
            .get(key)
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    };
    let disabled = list("disabledAgents");
    let paused = list("crossagentPausedProviders");
    let favorites = list("favoriteModels");
    let agent_usage = list("agentSelectionUsage");
    let cross_usage = list("crossagentSelectionUsage");
    let mut providers = Vec::new();
    let mut scored = Vec::new();
    let profiles = super::detection::providers::parse_configured_agent_instances(settings);
    for (provider_index, status) in statuses.iter().enumerate() {
        let Some(kind) = status["kind"].as_str() else {
            continue;
        };
        let driver = profiles
            .iter()
            .find(|instance| instance.kind == kind)
            .map_or(kind, |instance| instance.driver.as_str());
        if (super::detection_usage::find_detection_spec(driver).is_none()
            && !(driver == "acp-generic" && kind != driver))
            || status["installed"] != true
            || disabled.iter().any(|v| v.as_str() == Some(kind))
        {
            continue;
        }
        let label = status["label"].as_str().unwrap_or(kind);
        let variants = status["runtimeVariants"].as_object();
        let gui_variant = variants.and_then(|variants| {
            variants.values().find(|v| {
                v["presentationMode"] == "gui"
                    && v["installed"] == true
                    && v["authState"] == "authenticated"
            })
        });
        let (caps, execution) = if let Some(variant) = gui_variant {
            (&variant["capabilities"], "structured")
        } else {
            if status["authState"] != "authenticated"
                || (variants.is_some() && driver != "antigravity")
            {
                continue;
            }
            if variants.is_some() {
                (&status["capabilities"], "one-shot")
            } else {
                (
                    status["capabilities"]
                        .get("presentationCapabilities")
                        .and_then(|v| v.get("gui"))
                        .unwrap_or(&status["capabilities"]),
                    "structured",
                )
            }
        };
        providers.push(json!({"kind":kind,"label":label,"execution":execution}));
        if paused.iter().any(|v| v.as_str() == Some(kind)) {
            continue;
        }
        let hidden = |key: &str, model: &str| {
            settings
                .get(key)
                .and_then(|v| v.get(kind))
                .and_then(Value::as_array)
                .is_some_and(|ids| ids.iter().any(|id| id.as_str() == Some(model)))
        };
        let models: Vec<&Value> = caps["models"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|m| {
                m["id"].as_str().is_some_and(|id| {
                    !hidden("hiddenModels", id) && !hidden("crossagentHiddenModels", id)
                })
            })
            .collect();
        if models.is_empty() {
            continue;
        }
        let model_for = |id: &str| {
            models
                .iter()
                .copied()
                .find(|m| m["id"].as_str() == Some(id))
        };
        let valid_usage = |entry: &&Value| {
            let Some(id) = entry["modelId"].as_str() else {
                return false;
            };
            let Some(_) = model_for(id) else { return false };
            let efforts = caps["modelEfforts"]
                .get(id)
                .and_then(Value::as_array)
                .or_else(|| caps["efforts"].as_array());
            let effort_ok = entry["effort"].as_str().is_none_or(|effort| {
                efforts.is_some_and(|values| values.iter().any(|v| v.as_str() == Some(effort)))
            });
            let fast_ok = entry["fast"] != true
                || caps["fastModels"]
                    .as_array()
                    .is_some_and(|ids| ids.iter().any(|v| v.as_str() == Some(id)));
            effort_ok && fast_ok
        };
        let explicit = |entry: &Value, field: &str| {
            entry["explicitFields"]
                .get(field)
                .and_then(Value::as_bool)
                .unwrap_or(true)
        };
        let mut agent: Vec<&Value> = agent_usage
            .iter()
            .filter(|v| v["agentKind"] == kind)
            .filter(valid_usage)
            .collect();
        let mut cross: Vec<&Value> = cross_usage
            .iter()
            .filter(|v| v["agentKind"] == kind)
            .collect();
        let usage_order = |a: &&Value, b: &&Value| {
            (
                b["count"].as_u64().unwrap_or(0),
                b["lastUsedAt"].as_u64().unwrap_or(0),
            )
                .cmp(&(
                    a["count"].as_u64().unwrap_or(0),
                    a["lastUsedAt"].as_u64().unwrap_or(0),
                ))
        };
        agent.sort_by(usage_order);
        cross.sort_by(usage_order);
        let favorite = |id: &str| {
            favorites
                .iter()
                .any(|v| v["agentKind"] == kind && v["modelId"] == id)
        };
        let favorite_ids: Vec<&str> = favorites
            .iter()
            .filter(|v| v["agentKind"] == kind)
            .filter_map(|v| v["modelId"].as_str())
            .filter(|id| model_for(id).is_some())
            .collect();
        let favorite_usage: Vec<&Value> = agent
            .iter()
            .copied()
            .filter(|v| v["modelId"].as_str().is_some_and(favorite))
            .collect();
        let fallback = if !favorite_ids.is_empty() {
            favorite_usage
                .first()
                .and_then(|v| v["modelId"].as_str())
                .unwrap_or(favorite_ids[0])
        } else {
            agent
                .first()
                .and_then(|v| v["modelId"].as_str())
                .unwrap_or_else(|| models[0]["id"].as_str().unwrap_or(""))
        };
        let preferred = cross
            .iter()
            .find(|v| {
                explicit(v, "model")
                    && v["modelId"]
                        .as_str()
                        .is_some_and(|id| model_for(id).is_some())
            })
            .and_then(|v| v["modelId"].as_str())
            .unwrap_or(fallback);
        let provider_votes: Vec<&Value> = cross
            .iter()
            .copied()
            .filter(|v| explicit(v, "provider"))
            .collect();
        let score = |votes: Vec<&Value>, source: &'static str| {
            let count = votes
                .iter()
                .map(|v| v["count"].as_u64().unwrap_or(0))
                .sum::<u64>();
            let recent = votes
                .iter()
                .map(|v| v["lastUsedAt"].as_u64().unwrap_or(0))
                .max()
                .unwrap_or(0);
            (source, count, recent)
        };
        let primary_score = if !provider_votes.is_empty() {
            score(provider_votes, "crossagent-usage")
        } else if !favorite_ids.is_empty() {
            score(favorite_usage, "favorite")
        } else if !agent.is_empty() {
            score(agent.clone(), "agent-usage")
        } else {
            ("built-in", 0, 0)
        };
        let mut position = 0usize;
        for model in models
            .iter()
            .copied()
            .filter(|m| m["id"] != preferred)
            .chain(std::iter::once(model_for(preferred).unwrap_or(models[0])))
        {
            let id = model["id"].as_str().unwrap_or("");
            let primary = id == preferred;
            let (source, count, recent) = if primary {
                primary_score
            } else {
                let votes: Vec<&Value> = cross
                    .iter()
                    .copied()
                    .filter(|v| v["modelId"] == id && explicit(v, "model"))
                    .collect();
                let usage: Vec<&Value> = agent
                    .iter()
                    .copied()
                    .filter(|v| v["modelId"] == id)
                    .collect();
                if !votes.is_empty() {
                    score(votes, "crossagent-usage")
                } else if favorite(id) {
                    score(usage, "favorite")
                } else if !usage.is_empty() {
                    score(usage, "agent-usage")
                } else {
                    ("built-in", 0, 0)
                }
            };
            let bucket = match source {
                "crossagent-usage" => 0,
                "favorite" | "agent-usage" => 2,
                _ => 3,
            };
            let learned = cross
                .iter()
                .filter(|v| v["modelId"] == id)
                .flat_map(|v| {
                    v["tags"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(move |tag| (tag, v["count"].as_u64().unwrap_or(0)))
                })
                .fold(BTreeMap::<&str, u64>::new(), |mut tags, (tag, count)| {
                    *tags.entry(tag).or_default() += count;
                    tags
                });
            let mut tags: Vec<_> = learned.into_iter().collect();
            tags.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(b.0)));
            let efforts = caps["modelEfforts"]
                .get(id)
                .and_then(Value::as_array)
                .or_else(|| caps["efforts"].as_array());
            let supports_effort = |effort: &str| {
                efforts.is_some_and(|values| values.iter().any(|v| v.as_str() == Some(effort)))
            };
            let default_effort = caps["modelDefaultEfforts"]
                .get(id)
                .and_then(Value::as_str)
                .or_else(|| caps["defaultEffort"].as_str())
                .filter(|e| supports_effort(e));
            let model_votes: Vec<&Value> = cross
                .iter()
                .copied()
                .filter(|v| v["modelId"] == id)
                .collect();
            let agent_vote = agent.iter().copied().find(|v| v["modelId"] == id);
            let effort = model_votes
                .iter()
                .find_map(|v| {
                    (explicit(v, "effort"))
                        .then(|| v["effort"].as_str())
                        .flatten()
                        .filter(|e| supports_effort(e))
                })
                .or_else(|| agent_vote.and_then(|v| v["effort"].as_str()))
                .or(default_effort);
            let fast_available = caps["fastModels"]
                .as_array()
                .is_some_and(|ids| ids.iter().any(|v| v.as_str() == Some(id)));
            let fast = model_votes
                .iter()
                .find_map(|v| {
                    (explicit(v, "fast"))
                        .then(|| v["fast"].as_bool())
                        .flatten()
                        .filter(|fast| !*fast || fast_available)
                })
                .or_else(|| agent_vote.and_then(|v| v["fast"].as_bool()))
                .unwrap_or(false);
            let mut entry = json!({"provider":kind,"label":label,"execution":execution,
                "source":source,"usageCount":count,"model":{"id":id,"label":model["label"].as_str().unwrap_or(id)},
                "fast":fast,"learnedTags":tags.into_iter().take(8).map(|(tag,count)| json!({"tag":tag,"count":count})).collect::<Vec<_>>()});
            if let Some(effort) = effort {
                entry["reasoning"] = json!(effort);
            }
            scored.push((
                bucket,
                std::cmp::Reverse(count),
                std::cmp::Reverse(recent),
                if primary { 0 } else { position + 1 },
                provider_index,
                primary,
                kind.to_owned(),
                entry,
            ));
            if !primary {
                position += 1;
            }
        }
    }
    scored.sort_by_key(|s| (s.0, s.1, s.2, s.3, s.4));
    let mut emitted = HashSet::new();
    let mut deferred: HashMap<String, Vec<Value>> = HashMap::new();
    let mut ranked = Vec::new();
    for (_, _, _, _, _, primary, kind, entry) in scored {
        if primary {
            emitted.insert(kind.clone());
            ranked.push(entry);
            if let Some(waiting) = deferred.remove(&kind) {
                ranked.extend(waiting);
            }
        } else if emitted.contains(&kind) {
            ranked.push(entry);
        } else {
            deferred.entry(kind).or_default().push(entry);
        }
    }
    for (index, entry) in ranked.iter_mut().enumerate() {
        entry["rank"] = json!(index + 1);
    }
    json!({"ranked":ranked,"providers":providers})
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::super::execd_client::ExecdClientConfig;
    use super::*;

    #[test]
    fn failed_output_ack_remains_due_until_sent() {
        let mut session = LiveTerminalSession {
            id: "shell:test".to_owned(),
            instance_id: "instance".to_owned(),
            is_shell: true,
            project_location: None,
            worktree_path: None,
            start_in_home: false,
            cols: 80,
            rows: 24,
            scrollback: LiveScrollbackRing::new(MAX_TERMINAL_SCROLLBACK_CHARS),
            utf8: Utf8StreamBuffer::default(),
            exited: false,
            exit_code: None,
            latest_title: None,
            latest_cwd: None,
            report_workspace_close: false,
            handle: None,
            last_acked_gen_id: None,
            last_acked_byte: 0,
            latest_unacked_commit: None,
        };
        assert_eq!(
            session.pending_output_ack("gen", 10),
            Some(("gen".to_owned(), 10))
        );
        // A failed send does not advance the acknowledged watermark.
        assert_eq!(
            session.pending_output_ack("gen", 20),
            Some(("gen".to_owned(), 20))
        );
        session.output_ack_sent("gen", 20);
        assert_eq!(session.pending_output_ack("gen", 21), None);
        assert_eq!(
            session.pending_output_ack("gen", 20 + TERMINAL_ACK_BATCH_BYTES),
            Some(("gen".to_owned(), 20 + TERMINAL_ACK_BATCH_BYTES))
        );
        session.output_ack_sent("gen", 10);
        assert_eq!(session.last_acked_byte, 20);
    }

    #[test]
    fn retained_reads_share_scrollback_until_expiry() {
        let mut state = ServiceState::new();
        state.put_retained(
            "shell".into(),
            RetainedTerminalSnapshot {
                generation: "generation".into(),
                from_cursor: 0,
                to_cursor: 100_000,
                data: "x".repeat(100_000),
                cols: 80,
                rows: 24,
                column_changes: Vec::new(),
                retained_at: Instant::now(),
                workspace_close: None,
            },
        );
        let first = state.get_retained("shell").unwrap();
        let second = state.get_retained("shell").unwrap();
        assert!(Arc::ptr_eq(&first, &second));
        state.remove_retained("shell");
        assert!(state.get_retained("shell").is_none());
        assert_eq!(first.data.len(), 100_000);
    }

    #[test]
    fn crossagent_routing_uses_visible_authenticated_models() {
        let statuses = vec![
            json!({"kind":"codex","label":"Codex","installed":true,"authState":"authenticated",
                "capabilities":{"models":[{"id":"large","label":"Large"},{"id":"small","label":"Small"},{"id":"hidden","label":"Hidden"}]}}),
            json!({"kind":"claude","label":"Claude","installed":true,"authState":"unknown",
                "capabilities":{"models":[{"id":"other","label":"Other"}]}}),
            json!({"kind":"gemini","label":"Gemini","installed":true,"authState":"authenticated",
                "capabilities":{"models":[{"id":"gemini","label":"Gemini"}]}}),
        ];
        let result = crossagent_routing_snapshot(
            &statuses,
            &json!({
                "hiddenModels":{"codex":["hidden"]},
                "favoriteModels":[{"agentKind":"codex","modelId":"small"}],
                "crossagentPausedProviders":["gemini"],
                "crossagentRoutingOverrides":[{"agentKind":"codex","modelId":"hidden","tags":["review"],"updatedAt":1}]
            }),
        );
        assert_eq!(result["providers"].as_array().unwrap().len(), 2);
        assert_eq!(result["ranked"].as_array().unwrap().len(), 2);
        assert_eq!(result["ranked"][0]["model"]["id"], "small");
        assert_eq!(result["ranked"][0]["source"], "favorite");
        assert_eq!(result["ranked"][1]["model"]["id"], "large");
    }

    #[test]
    fn crossagent_routing_only_includes_current_enabled_profiles() {
        let statuses = [
            "codex:work",
            "codex:paused",
            "codex:deleted",
            "acp-generic:fixture-x",
        ]
        .map(|kind| {
            json!({
                "kind":kind,"installed":true,"authState":"authenticated",
                "capabilities":{"models":[{"id":"small","label":"Small"}]}
            })
        });
        let snapshot = crossagent_routing_snapshot(
            &statuses,
            &json!({
                "agentInstances":{
                    "work":{"driver":"codex"},
                    "paused":{"driver":"codex","enabled":false},
                    "fixture-x":{"driver":"acp-generic","config":{"binary":"fixture"}}
                }
            }),
        );
        assert_eq!(snapshot["providers"].as_array().unwrap().len(), 2);
        assert_eq!(snapshot["providers"][0]["kind"], "codex:work");
        assert_eq!(snapshot["providers"][1]["kind"], "acp-generic:fixture-x");
        assert_eq!(snapshot["ranked"].as_array().unwrap().len(), 2);
    }

    fn make_service(dir: &Path) -> (TerminalAndCoreService, Arc<EventBus>) {
        let execd = Arc::new(
            ExecdClient::new(ExecdClientConfig::direct_only(dir)).expect("execd direct client"),
        );
        let bus = Arc::new(EventBus::new());
        let service = TerminalAndCoreService::new(execd, Arc::clone(&bus), None, None);
        (service, bus)
    }

    #[test]
    fn concurrent_shell_admission_respects_limit_and_releases() {
        let temp = tempfile::tempdir().expect("tempdir");
        let db = Arc::new(EmbeddedDb::open(&temp.path().join("state.sqlite")).expect("db"));
        let bus = Arc::new(EventBus::new());
        db.update_shared_settings(
            &json!({"hostResourceAdmission": {"maxActiveTerminalShells": 1}}),
            None,
            &bus,
        )
        .expect("settings");
        let execd =
            Arc::new(ExecdClient::new(ExecdClientConfig::direct_only(temp.path())).expect("execd"));
        let service = TerminalAndCoreService::new(execd, bus, Some(db), None);
        let first = service.check_shell_admission("first", "").expect("first");
        std::thread::scope(|scope| {
            let service = &service;
            scope.spawn(move || {
                assert!(service.check_shell_admission("second", "").is_err());
                assert!(service.check_shell_admission("first", "").is_err());
                assert_eq!(service.get_resource_admission_status((0, 0), (0, 0))["usage"]["terminalShells"]["pending"], 1);
            }).join().expect("join");
        });
        drop(first);
        assert!(service.check_shell_admission("second", "").is_ok());
    }

    #[test]
    fn handles_all_twenty_terminal_and_core_methods() {
        let temp = tempfile::tempdir().expect("tempdir");
        let (service, _) = make_service(temp.path());
        for method in TERMINAL_AND_CORE_METHODS {
            assert!(
                service.handles_method(method),
                "missing handler for {method}"
            );
        }
        assert!(!service.handles_method("unknownMethod"));
    }

    #[test]
    fn live_scrollback_ring_bounds_at_200k_utf16_without_splitting_surrogates() {
        let mut ring = LiveScrollbackRing::new(MAX_TERMINAL_SCROLLBACK_CHARS);
        let emoji_block = "😀".repeat(50_000); // 100,000 UTF-16 units
        ring.append(&emoji_block, Some(120));
        ring.append(&emoji_block, Some(120));
        ring.append("z", Some(120)); // total = 200,001 -> trims 1 leading 2-unit emoji => 199,999

        let text = ring.materialize();
        assert_eq!(utf16_len(&text), MAX_TERMINAL_SCROLLBACK_CHARS - 1);
        assert!(text.starts_with('😀'));
        assert!(text.ends_with('z'));
        assert_eq!(ring.output_length, 200_001);
        assert_eq!(ring.from_cursor, 2);
    }

    #[cfg(unix)]
    #[test]
    fn start_write_resize_snapshot_control_and_close_shell_lifecycle() {
        let temp = tempfile::tempdir().expect("tempdir");
        let (service, bus) = make_service(temp.path());
        let (_sub_id, rx) = bus.subscribe();
        let (_v3_sub_id, v3_rx) = bus.subscribe_v3(true);

        let location = json!({
            "kind": "posix",
            "path": temp.path().to_string_lossy(),
        });
        let start_res = service
            .dispatch(
                "startShell",
                &json!({
                    "shellId": "shell:ws-1",
                    "projectLocation": location,
                    "initialSize": { "cols": 80, "rows": 24 },
                }),
            )
            .expect("startShell");
        assert_eq!(start_res, Value::Null);

        let snapshots = service
            .dispatch("getTerminalShellSnapshots", &json!({}))
            .expect("getTerminalShellSnapshots");
        assert_eq!(snapshots.as_array().unwrap().len(), 1);
        assert_eq!(snapshots[0]["terminalId"], "shell:ws-1");

        let list = service
            .dispatch("listTerminals", &json!({}))
            .expect("listTerminals");
        assert_eq!(list.as_array().unwrap().len(), 1);
        assert_eq!(list[0]["kind"], "shell");

        service
            .dispatch(
                "resizeTerminal",
                &json!({ "threadId": "shell:ws-1", "cols": 100, "rows": 35 }),
            )
            .expect("resizeTerminal");
        let size = service
            .dispatch("readTerminalSize", &json!({ "threadId": "shell:ws-1" }))
            .expect("readTerminalSize");
        assert_eq!(size, json!({ "cols": 100, "rows": 35 }));

        service
            .dispatch(
                "writeTerminal",
                &json!({ "threadId": "shell:ws-1", "data": "echo TERMINAL_SVC_OK\n" }),
            )
            .expect("writeTerminal");

        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let sb = service
                .dispatch(
                    "readTerminalScrollback",
                    &json!({ "threadId": "shell:ws-1" }),
                )
                .expect("readTerminalScrollback");
            if sb.as_str().unwrap_or("").contains("TERMINAL_SVC_OK") {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for shell output"
            );
            std::thread::sleep(Duration::from_millis(20));
        }

        let snap = service
            .dispatch("readTerminalSnapshot", &json!({ "threadId": "shell:ws-1" }))
            .expect("readTerminalSnapshot");
        assert_eq!(snap["processState"], "running");
        assert!(snap["data"].as_str().unwrap().contains("TERMINAL_SVC_OK"));

        let ctrl_read = service
            .dispatch(
                "controlWorkspaceTerminal",
                &json!({
                    "version": 1,
                    "terminalId": "shell:ws-1",
                    "projectLocation": location,
                    "command": { "action": "read" }
                }),
            )
            .expect("controlWorkspaceTerminal read");
        assert_eq!(ctrl_read["action"], "read");
        assert!(
            ctrl_read["data"]
                .as_str()
                .unwrap()
                .contains("TERMINAL_SVC_OK")
        );

        let ctrl_close = service
            .dispatch(
                "controlWorkspaceTerminal",
                &json!({
                    "version": 1,
                    "terminalId": "shell:ws-1",
                    "projectLocation": location,
                    "command": { "action": "close" }
                }),
            )
            .expect("controlWorkspaceTerminal close");
        assert_eq!(ctrl_close, json!({ "action": "close", "confirmed": true }));

        // Verify EventBus published thread-output (with fromCursor) and terminal-exited events.
        let mut saw_output = false;
        let mut saw_exited = false;
        let drain_until = Instant::now() + Duration::from_secs(1);
        while Instant::now() < drain_until && (!saw_output || !saw_exited) {
            if let Ok(crate::events::BusMessage::TerminalOutput(ev)) =
                v3_rx.recv_timeout(Duration::from_millis(25))
                && ev.get("type").and_then(Value::as_str) == Some("thread-output")
                && ev.get("fromCursor").and_then(Value::as_u64).is_some()
            {
                saw_output = true;
            }
            if let Ok((_seq, frame_str)) = rx.recv_timeout(Duration::from_millis(25))
                && let Ok(frame) = serde_json::from_str::<Value>(&frame_str)
                && frame["event"]["type"].as_str() == Some("terminal-exited")
            {
                saw_exited = true;
            }
        }
        assert!(saw_output, "expected thread-output event on EventBus");
        assert!(saw_exited, "expected terminal-exited event on EventBus");
    }

    #[test]
    fn windows_shell_selection_honors_path_override_and_arguments() {
        let available = vec![
            json!({ "path": r"C:\Program Files\PowerShell\7\pwsh.exe", "kind": "pwsh" }),
            json!({ "path": r"C:\Windows\System32\cmd.exe", "kind": "cmd" }),
        ];
        let mut settings = Map::new();
        settings.insert("windowsShellPath".into(), json!("auto"));
        settings.insert(
            "windowsShellArguments".into(),
            json!("-NoProfile -Command \"Write-Host 'hi'\""),
        );
        let (shell, args) =
            select_windows_shell_from_available(Some(&available), "preferred", Some(&settings));
        assert_eq!(shell, r"C:\Program Files\PowerShell\7\pwsh.exe");
        assert_eq!(
            args,
            vec!["-NoLogo", "-NoProfile", "-Command", "Write-Host 'hi'"]
        );

        let (ps_shell, ps_args) =
            select_windows_shell_from_available(Some(&available), "powershell", Some(&settings));
        assert_eq!(ps_shell, r"C:\Program Files\PowerShell\7\pwsh.exe");
        assert_eq!(ps_args, vec!["-NoLogo"]);

        settings.insert(
            "windowsShellPath".into(),
            json!(r"c:\windows\system32\cmd.exe"),
        );
        let (cmd_shell, cmd_args) =
            select_windows_shell_from_available(Some(&available), "preferred", Some(&settings));
        assert_eq!(cmd_shell, r"C:\Windows\System32\cmd.exe");
        assert_eq!(cmd_args, vec!["-NoProfile", "-Command", "Write-Host 'hi'"]);
    }

    #[test]
    fn workflow_get_run_and_agent_chat_parse_manifest_and_jsonl() {
        let temp = tempfile::tempdir().expect("tempdir");
        let manifest_path = temp.path().join("wf_1.json");
        let transcript_dir = temp.path().join("transcripts");
        fs::create_dir_all(&transcript_dir).expect("mkdir");

        fs::write(
            &manifest_path,
            json!({
                "runId": "wf_1",
                "status": "running",
                "phases": [{ "title": "Review" }],
                "workflowProgress": [
                    { "type": "workflow_agent", "agentId": "a1", "label": "review:1", "phaseTitle": "Review", "state": "progress" }
                ]
            })
            .to_string(),
        )
        .expect("write manifest");

        fs::write(
            transcript_dir.join("agent-a1.jsonl"),
            [
                json!({ "type": "user", "message": { "content": "Inspect diff" } }).to_string(),
                json!({ "type": "assistant", "message": { "model": "claude-sonnet", "content": [{ "type": "text", "text": "Looks good." }] } }).to_string(),
            ]
            .join("\n"),
        )
        .expect("write jsonl");

        let (service, _) = make_service(temp.path());
        let location = json!({ "kind": "posix", "path": temp.path().to_string_lossy() });

        let run_res = service
            .dispatch(
                "workflowGetRun",
                &json!({
                    "manifestPath": manifest_path.to_string_lossy(),
                    "transcriptDir": transcript_dir.to_string_lossy(),
                    "includeAgentChats": true,
                    "location": location,
                }),
            )
            .expect("workflowGetRun");
        assert_eq!(run_res["run"]["runId"], "wf_1");
        assert_eq!(run_res["run"]["phases"][0]["agents"][0]["state"], "running");
        assert_eq!(
            run_res["run"]["phases"][0]["agents"][0]["model"],
            "claude-sonnet"
        );

        let chat_res = service
            .dispatch(
                "workflowAgentChat",
                &json!({
                    "threadId": "wf-thread-1",
                    "transcriptDir": transcript_dir.to_string_lossy(),
                    "agentId": "a1",
                    "agentFinished": true,
                    "location": location,
                }),
            )
            .expect("workflowAgentChat");
        let events = chat_res["events"].as_array().unwrap();
        assert_eq!(events.len(), 4);
        assert_eq!(events[0]["itemType"], "user_message");
        assert_eq!(events[2]["itemType"], "assistant_message");
    }

    #[test]
    fn crossagent_routing_confirmations_work() {
        let temp = tempfile::tempdir().expect("tempdir");
        let (service, _) = make_service(temp.path());

        let routing = service
            .dispatch("getCrossagentRouting", &json!({}))
            .expect("getCrossagentRouting");
        assert!(routing["ranked"].as_array().unwrap().is_empty());
        assert!(routing["providers"].as_array().unwrap().is_empty());

        let r_id = Uuid::new_v4().to_string();
        let s_id = Uuid::new_v4().to_string();
        service
            .dispatch(
                "confirmCrossagentRoutingOverride",
                &json!({ "requestId": r_id, "ok": true }),
            )
            .expect("confirmCrossagentRoutingOverride");
        assert_eq!(service.take_routing_confirmation(&r_id), Some((true, None)));
        service
            .dispatch(
                "confirmSupervisorSettingsEdits",
                &json!({ "requestId": s_id, "ok": false, "error": "denied" }),
            )
            .expect("confirmSupervisorSettingsEdits");
        assert_eq!(
            service.take_settings_confirmation(&s_id),
            Some((false, Some("denied".to_owned())))
        );

        let admission = service
            .dispatch("getResourceAdmissionStatus", &json!({}))
            .expect("getResourceAdmissionStatus");
        assert_eq!(admission["resolution"]["kind"], "missing");
        assert_eq!(admission["usage"]["total"], 0);
    }

    #[test]
    fn link_metadata_parser_extracts_og_and_title_tags() {
        let html = r#"<html><head><title>Fallback &amp; Title</title><meta property="og:title" content="OG &mdash; Title"><meta name="description" content="Desc &#39;here&#39;"></head></html>"#;
        let (title, desc) = parse_link_metadata(html);
        assert_eq!(title.as_deref(), Some("OG — Title"));
        assert_eq!(desc.as_deref(), Some("Desc 'here'"));
    }

    #[cfg(unix)]
    #[test]
    fn thread_terminal_scrollback_persists_into_embedded_db_and_reads_baseline() {
        let temp = tempfile::tempdir().expect("tempdir");
        let db = Arc::new(EmbeddedDb::open(&temp.path().join("state.sqlite")).expect("open db"));
        let bus = Arc::new(EventBus::new());
        db.upsert_project(
            &json!({
                "id": "p1",
                "name": "Proj",
                "location": { "kind": "posix", "path": temp.path().to_string_lossy() },
                "createdAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &bus,
        )
        .expect("project");
        db.upsert_thread(
            &json!({
                "id": "t-persist",
                "projectId": "p1",
                "name": "Thread",
                "agentKind": "claude",
                "presentationMode": "terminal",
                "createdAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &bus,
        )
        .expect("thread");

        let sb = Arc::new(TerminalScrollbackPersistence::with_defaults(Arc::clone(
            &db,
        )));
        let execd = Arc::new(
            ExecdClient::new(ExecdClientConfig::direct_only(temp.path())).expect("execd direct"),
        );
        let service = TerminalAndCoreService::new(
            execd,
            Arc::clone(&bus),
            Some(Arc::clone(&db)),
            Some(Arc::clone(&sb)),
        );

        let mut params =
            ExecdStartParams::new("t-persist", "/bin/sh", temp.path().to_string_lossy());
        params.args = vec!["-c".to_owned(), "printf 'PERSIST_OK\\n'".to_owned()];
        service
            .start_thread_terminal("t-persist", params, None, None)
            .expect("start_thread_terminal");

        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let live = service
                .dispatch(
                    "readTerminalScrollback",
                    &json!({ "threadId": "t-persist" }),
                )
                .expect("readTerminalScrollback");
            if live.as_str().unwrap_or("").contains("PERSIST_OK") {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for thread output"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
        service.clean_shutdown();
        let baseline = service
            .dispatch(
                "readTerminalScrollback",
                &json!({ "threadId": "t-persist" }),
            )
            .expect("baseline read");
        assert!(baseline.as_str().unwrap_or("").contains("PERSIST_OK"));

        let tasks = service
            .dispatch(
                "readThreadBackgroundTasks",
                &json!({ "threadId": "t-persist" }),
            )
            .expect("readThreadBackgroundTasks");
        assert_eq!(tasks, json!([]));
        service.set_thread_background_tasks("t-persist", vec![json!({ "taskId": "bg-1" })]);
        let tasks = service
            .dispatch(
                "readThreadBackgroundTasks",
                &json!({ "threadId": "t-persist" }),
            )
            .expect("readThreadBackgroundTasks");
        assert_eq!(tasks.as_array().unwrap().len(), 1);

        assert!(service.dispatch("listWslDistros", &json!({})).is_ok());
        assert!(
            service
                .dispatch("getAvailableWindowsShells", &json!({}))
                .is_ok()
        );
    }

    #[test]
    fn windows_shell_args_and_configured_paths_are_parsed_cleanly() {
        assert_eq!(
            parse_windows_shell_arguments(r#"-NoProfile -File "C:\profile scripts\init.ps1""#),
            vec!["-NoProfile", "-File", r"C:\profile scripts\init.ps1"]
        );
        let available = vec![
            json!({ "path": r"C:\Program Files\PowerShell\7\pwsh.exe", "kind": "pwsh" }),
            json!({ "path": r"C:\Windows\System32\cmd.exe", "kind": "cmd" }),
        ];
        let settings = json!({
            "windowsShellPath": r"C:\Program Files\PowerShell\7\pwsh.exe",
            "windowsInternalShellPath": r"C:\Windows\System32\cmd.exe",
            "windowsShellArguments": "-NoProfile",
        });
        let settings_map = settings.as_object();
        let (cmd, args) =
            select_windows_shell_from_available(Some(&available), "preferred", settings_map);
        assert_eq!(cmd, r"C:\Program Files\PowerShell\7\pwsh.exe");
        assert_eq!(args, vec!["-NoLogo", "-NoProfile"]);

        let (internal_cmd, internal_args) =
            select_windows_shell_from_available(Some(&available), "powershell", settings_map);
        assert_eq!(internal_cmd, r"C:\Windows\System32\cmd.exe");
        assert!(internal_args.is_empty());
    }
}
