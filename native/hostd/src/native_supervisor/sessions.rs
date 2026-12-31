//! Native thread session manager & provider execution coordinator for
//! `poracode-hostd` (Phase 6b).
//!
//! Owns the 35 thread-session supervisor IPC procedures, CLI hook ingress
//! state transitions, generation-fenced lifecycle management against
//! [`SupervisorSessionRegistry`], bounded [`poracode_supervisor::RuntimeEventBuffer`] admission,
//! terminal PTY custody via [`ExecdClient`] + [`TerminalScrollbackPersistence`],
//! structured GUI provider sessions via [`ProviderExecutor`], follow-up queue
//! FIFO coordination, replace-latest pending steer, revert anchors, live
//! server-request custody, controlled execution custody, voice signaling state,
//! MCP session identity resolution, and subagent overlay subscriptions.
//!
//! Strictly provider-agnostic: zero provider-name branches exist here.

mod runtime_events;

const RUNTIME_PERSISTENCE_ERROR: &str =
    "Thread history could not be saved. Reopen the thread after resolving the history gap.";

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;
use std::time::{SystemTime, UNIX_EPOCH};

use poracode_custody::ExecutionGeneration;
use poracode_supervisor::acp_client::{HttpHeader, McpServer};
use poracode_supervisor::{
    AgentEventDisposition, HookCoordinator, HookEventRejection, ProviderRuntimeDispatcher,
    RoutingKey, RuntimeLane, RuntimeLaunchPlan, SupervisorSessionRegistration,
    SupervisorSessionRegistry, ThreadAttention, ThreadStatus,
};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use super::execd_client::{
    ExecdClient, ExecdExecutionHandle, ExecdOutputChunk, ExecdStartParams, ExecutionCallbacks,
    StartMode,
};
use super::providers::{
    ProviderEventSink, ProviderExecutor, ProviderSessionConfig, ProviderSessionHandle,
    TerminalCompanion, codex_slash_command,
};
use super::terminal_buffer::{LiveScrollbackRing, Utf8StreamBuffer};
use crate::app_controls::{
    AppControlsMcpServer, AppControlsSessionAccess, CrossagentSessionAccess,
};
use crate::computer_use::{ComputerUseService, ComputerUseSessionAccess};
use crate::db::EmbeddedDb;
use crate::events::EventBus;
use crate::scrollback::{
    MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS, MAX_TERMINAL_COLS, MIN_TERMINAL_COLS, StreamCommitRef,
    TerminalColumnChange, TerminalScrollbackPersistence,
};

mod activity;
pub(crate) mod child_launch;
pub(crate) mod child_mcp;
mod controlled;
mod crew_edits;
mod crew_mcp;
mod delegated;
mod failed_start;
mod follow_ups;
mod hook_launch;
pub(super) mod host_requests;
mod inherited_history;
mod input;
mod instance_launch;
mod launch;
mod launch_instructions;
mod launch_mcp;
mod launch_profile;
pub(crate) use launch_profile::effective_agent_settings;
pub(crate) use launch_profile::managed_profile_home;
mod profile_resolve;
mod provider_sink;
mod recover;
mod repositories;
mod retire;
mod skill_prompts;
mod state_order;
mod stop;
mod subagent_routing;
mod terminal_io;
mod terminal_session_ref;
mod terminal_state;
mod terminal_status;
mod terminal_term;
mod thread_started;
mod turn_prep;
mod user_message;
mod voice;
mod wsl_input;

use follow_ups::*;
pub(crate) use input::*;
use launch_mcp::*;
pub(crate) use launch_profile::*;
use provider_sink::*;
use subagent_routing::*;
use terminal_session_ref::*;
use terminal_state::*;
use terminal_status::*;
use user_message::*;
use voice::*;

/// All 35 thread-session supervisor IPC procedure names handled by [`ThreadSessionService`].
pub const THREAD_SESSION_METHODS: [&str; 35] = [
    "getThreadSnapshots",
    "startThread",
    "controlThreadExecution",
    "reserveThreadExecution",
    "controlledThreadRequest",
    "appThreadRequests",
    "ensureThreadRunning",
    "sendThreadInput",
    "interruptThread",
    "controlThreadGoal",
    "listThreadSessionActions",
    "invokeThreadSessionAction",
    "connectThreadVoice",
    "disconnectThreadVoice",
    "rollbackThreadConversation",
    "createRevertAnchor",
    "restoreToRevertAnchor",
    "setPendingSteer",
    "clearPendingSteer",
    "queueThreadFollowUp",
    "removeQueuedThreadFollowUp",
    "reorderQueuedThreadFollowUp",
    "editQueuedThreadFollowUp",
    "steerQueuedThreadFollowUp",
    "pauseThreadFollowUps",
    "resumeThreadFollowUps",
    "getThreadFollowUpQueue",
    "stageThreadInput",
    "resolveThreadServerRequest",
    "reloadAgentMcpServers",
    "resolveMcpSessionIdentity",
    "closeThread",
    "closeThreadConfirmed",
    "subagentSubscribe",
    "subagentUnsubscribe",
];

const DEFAULT_TERMINAL_COLS: u16 = 120;
const DEFAULT_TERMINAL_ROWS: u16 = 30;
const MAX_TERMINAL_ROWS: u16 = 200;
const MAX_CONTROLLED_EXECUTIONS: usize = 128;
/// Finished executions still answer a repeated cancel, up to this many.
const MAX_RETIRED_EXECUTIONS: usize = 1024;
const MAX_GOAL_OBJECTIVE_LENGTH: usize = 4000;
const MAX_OFFER_SDP_BYTES: usize = 64_000;
const SUBAGENT_VIEWER_LEASE_MS: u64 = 90_000;
const MAX_LIVE_SUBAGENT_VIEWERS: usize = 512;
const MAX_BUFFERED_SUBAGENT_EVENTS_PER_PARENT: usize = 256;
const MAX_BUFFERED_SUBAGENT_BYTES_PER_PARENT: usize = 256 * 1024;
const MAX_BUFFERED_SUBAGENT_EVENTS_GLOBAL: usize = 2048;
const MAX_BUFFERED_SUBAGENT_BYTES_GLOBAL: usize = 2 * 1024 * 1024;
const MAX_CHILD_TO_PARENT_ENTRIES: usize = 10_000;
pub(crate) const THREAD_EXECUTION_CONTROL_VERSION: u64 = 2;
pub(crate) const THREAD_EXECUTION_RESERVATION_VERSION: u64 = 1;
pub(crate) const CONTROLLED_THREAD_REQUEST_VERSION: u64 = 2;
const APP_THREAD_REQUESTS_VERSION: u64 = 1;
const MAX_RETAINED_TERMINALS: usize = 16;

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn now_iso() -> String {
    poracode_hostdb_writer::writer::now_iso()
}

fn new_generation() -> ExecutionGeneration {
    ExecutionGeneration(*Uuid::new_v4().as_bytes())
}

// ---------------------------------------------------------------------------
// Backend abstraction (allows testing against mock ProviderExecutor)
// ---------------------------------------------------------------------------

trait ProviderBackend: Send + Sync {
    fn execd(&self) -> &Arc<ExecdClient>;
    fn dispatcher(&self) -> &Arc<ProviderRuntimeDispatcher>;
    fn open_session(
        &self,
        config: ProviderSessionConfig,
        sink: Arc<dyn ProviderEventSink>,
    ) -> Result<Arc<dyn ProviderSessionHandle>, String>;
    /// Asked before a terminal agent starts; [`Self::open_session`] asks itself.
    fn launch_guard(&self) -> super::launch_guard::LaunchGuard {
        super::launch_guard::LaunchGuard::default()
    }
}

impl ProviderBackend for ProviderExecutor {
    fn execd(&self) -> &Arc<ExecdClient> {
        ProviderExecutor::execd(self)
    }

    fn dispatcher(&self) -> &Arc<ProviderRuntimeDispatcher> {
        ProviderExecutor::dispatcher(self)
    }

    fn open_session(
        &self,
        config: ProviderSessionConfig,
        sink: Arc<dyn ProviderEventSink>,
    ) -> Result<Arc<dyn ProviderSessionHandle>, String> {
        ProviderExecutor::open_session(self, config, sink)
    }

    fn launch_guard(&self) -> super::launch_guard::LaunchGuard {
        ProviderExecutor::launch_guard(self)
    }
}

// ---------------------------------------------------------------------------
// Presentation mode & terminal scrollback helpers
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PresentationMode {
    Terminal,
    Gui,
}

impl PresentationMode {
    fn parse(value: Option<&Value>) -> Result<Self, String> {
        match value.and_then(Value::as_str) {
            None | Some("terminal") => Ok(Self::Terminal),
            Some("gui") => Ok(Self::Gui),
            Some(other) => Err(format!("Unsupported presentationMode: {other}")),
        }
    }

    const fn is_gui(self) -> bool {
        matches!(self, Self::Gui)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum McpScope {
    Local,
    WslRelay,
    WslUnsupported,
}

#[derive(Clone, Debug)]
struct PendingServerRequest {
    request_id: String,
    request_token: String,
    request_type: String,
    payload: Value,
    responding: bool,
}

#[derive(Clone, Debug)]
struct ControlledExecution {
    thread_id: String,
    dispatched: bool,
    started: bool,
    cancelled: bool,
    confirmed: bool,
}

#[derive(Clone, Debug)]
struct ExecutionReservation {
    thread_id: String,
    confirmed: bool,
}

// ---------------------------------------------------------------------------
// Live Session Record
// ---------------------------------------------------------------------------

struct LiveThreadSession {
    thread_id: String,
    session_id: String,
    agent_kind: String,
    provider_id: String,
    presentation_mode: PresentationMode,
    generation: ExecutionGeneration,
    status: ThreadStatus,
    attention: ThreadAttention,
    config: Value,
    launch_config: Option<Value>,
    session_ref: Option<Value>,
    can_resume_with_config: bool,
    error_message: Option<String>,
    persistence_failed: bool,
    thread_status_source: &'static str,
    has_cli_hook_plugin_activity: bool,
    terminal_interrupt: terminal_status::TerminalInterrupt,
    slash_commands: Option<Value>,
    session_config_options: Option<Value>,
    thread_mention_tools_available: bool,
    /// Told to the agent with the next prompt, never shown in the transcript.
    handoff_note: Option<String>,
    /// The same, for repositories the user added to the thread meanwhile.
    repository_note: Option<String>,
    mcp_title: Option<String>,
    launch_instructions: Option<launch_instructions::LaunchInstructions>,
    /// The latest turn that carried `launch_instructions`.
    launch_instructions_turn: Option<String>,
    computer_use_access: Option<ComputerUseSessionAccess>,
    app_controls_access: Option<AppControlsSessionAccess>,
    crossagent_access: Option<CrossagentSessionAccess>,
    browser_access: Vec<(&'static str, super::browser_mcp::BrowserAccess)>,
    /// Held so the saved servers' loopback routes last as long as the session.
    app_routes: Option<super::mcp::AppRouteLease>,
    disabled_built_in_mcp_servers: Vec<String>,
    /// Gets Crossagents whenever its settings name a crew.
    leads_crews: bool,
    disabled_built_in_mcp_tools: HashMap<String, Vec<String>>,
    wsl_launch: bool,
    wsl_distro: Option<String>,
    /// Set when the structured agent process runs in a distribution, so the
    /// files a turn refers to are named as it sees them.
    agent_wsl: Option<super::wsl_launch::WslTarget>,
    cwd: String,
    /// The project folder the agent runs in, for its skills.
    skill_location: Value,
    active_turn_id: Option<String>,
    last_completed_event_turn_id: Option<String>,
    /// Transcript rows the agent started and has not finished, by item id and
    /// type.
    open_items: BTreeMap<String, String>,
    pending_steer: Option<PendingSteerSlot>,
    interrupting: Option<stop::PendingInterrupt>,
    /// The turn the user stopped, until the provider reports that it ended.
    stopped_turn_id: Option<String>,
    structured_handle: Option<Arc<dyn ProviderSessionHandle>>,
    terminal: Option<TerminalRuntimeState>,
    pending_requests: BTreeMap<String, PendingServerRequest>,
    voice_connection: Option<VoiceConnection>,
    background_tasks: Vec<Value>,
    /// Held so the WSL MCP relay can read them while the session lives.
    _relay_files: Vec<super::private_mcp::PrivateMcpFile>,
    /// Saved MCP servers the chat already said it runs without.
    omitted_mcp: Vec<String>,
}

impl LiveThreadSession {
    /// The status that decides how a message is sent. A thread that only waits
    /// for background work has no turn to steer, so the message starts one.
    fn send_status(&self) -> ThreadStatus {
        let waits_for_background = self.status == ThreadStatus::Working
            && self.active_turn_id.is_none()
            && self
                .structured_handle
                .as_ref()
                .is_some_and(|handle| handle.reports_settled_status());
        if waits_for_background {
            ThreadStatus::Idle
        } else {
            self.status
        }
    }

    fn update_config(&mut self, config: &Value) {
        if config["computerUse"] != true || config["executionEnvironment"]["kind"] == "wsl" {
            self.computer_use_access = None;
        }
        let switched_to_wsl = !self.wsl_launch && config["executionEnvironment"]["kind"] == "wsl";
        let changed_distro = config["executionEnvironment"]["kind"] == "wsl"
            && self.wsl_distro.as_deref().is_none_or(|distro| {
                !config["executionEnvironment"]["distro"]
                    .as_str()
                    .is_some_and(|current| current.eq_ignore_ascii_case(distro))
            });
        let switched_from_wsl = self.config["executionEnvironment"]["kind"] == "wsl"
            && config["executionEnvironment"]["kind"] != "wsl";
        let environment_changed = switched_to_wsl || switched_from_wsl || changed_distro;
        if config["crossagentMcp"] != true || environment_changed {
            self.crossagent_access = None;
        }
        if environment_changed {
            self.app_controls_access = None;
        }
        self.browser_access
            .retain(|(flag, _)| config[*flag] == true && !environment_changed);
        self.config = config.clone();
        self.cap_children();
    }

    /// Children never keep more than the thread now has.
    fn cap_children(&self) {
        if let Some(grant) = &self.crossagent_access
            && self.presentation_mode == PresentationMode::Gui
        {
            grant.cap_children(
                &self.thread_id,
                super::providers::child_access::access(&self.provider_id, &self.config),
            );
        }
    }

    fn cross_host_thread_reads_available(&self) -> bool {
        offers_read_thread(
            self.app_controls_access.is_some(),
            &self.disabled_built_in_mcp_tools,
        )
    }

    fn snapshot_json(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("threadId".to_owned(), json!(self.thread_id));
        obj.insert("agentKind".to_owned(), json!(self.agent_kind));
        obj.insert("status".to_owned(), json!(self.status.as_str()));
        obj.insert("attention".to_owned(), json!(self.attention.as_str()));
        obj.insert("config".to_owned(), self.config.clone());
        if let Some(launch_config) = &self.launch_config {
            obj.insert("launchConfig".to_owned(), launch_config.clone());
        }
        obj.insert(
            "threadMentionToolsAvailable".to_owned(),
            json!(self.thread_mention_tools_available),
        );
        obj.insert(
            "crossHostThreadReadsAvailable".to_owned(),
            json!(self.cross_host_thread_reads_available()),
        );
        if let Some(session_ref) = &self.session_ref {
            obj.insert("sessionRef".to_owned(), session_ref.clone());
        }
        obj.insert(
            "canResumeWithConfig".to_owned(),
            json!(self.can_resume_with_config),
        );
        if self.status == ThreadStatus::Error
            && let Some(msg) = &self.error_message
        {
            obj.insert("errorMessage".to_owned(), json!(msg));
        }
        if let Some(cmds) = &self.slash_commands {
            obj.insert("slashCommands".to_owned(), cmds.clone());
        }
        if let Some(opts) = &self.session_config_options {
            obj.insert("sessionConfigOptions".to_owned(), opts.clone());
        }
        obj.insert(
            "threadStatusSource".to_owned(),
            json!(self.thread_status_source),
        );
        Value::Object(obj)
    }

    fn thread_state_event(&self, force_close_active_turn: bool) -> Value {
        let mut obj = Map::new();
        obj.insert("type".to_owned(), json!("thread-state"));
        obj.insert("threadId".to_owned(), json!(self.thread_id));
        obj.insert("agentKind".to_owned(), json!(self.agent_kind));
        obj.insert("status".to_owned(), json!(self.status.as_str()));
        obj.insert("attention".to_owned(), json!(self.attention.as_str()));
        obj.insert("config".to_owned(), self.config.clone());
        if let Some(launch_config) = &self.launch_config {
            obj.insert("launchConfig".to_owned(), launch_config.clone());
        }
        obj.insert(
            "threadMentionToolsAvailable".to_owned(),
            json!(self.thread_mention_tools_available),
        );
        obj.insert(
            "crossHostThreadReadsAvailable".to_owned(),
            json!(self.cross_host_thread_reads_available()),
        );
        if let Some(session_ref) = &self.session_ref {
            obj.insert("sessionRef".to_owned(), session_ref.clone());
        }
        obj.insert(
            "canResumeWithConfig".to_owned(),
            json!(self.can_resume_with_config),
        );
        if self.status == ThreadStatus::Error
            && let Some(msg) = &self.error_message
        {
            obj.insert("errorMessage".to_owned(), json!(msg));
        }
        if let Some(cmds) = &self.slash_commands {
            obj.insert("slashCommands".to_owned(), cmds.clone());
        }
        if let Some(opts) = &self.session_config_options {
            obj.insert("sessionConfigOptions".to_owned(), opts.clone());
        }
        if force_close_active_turn {
            obj.insert("forceCloseActiveTurn".to_owned(), json!(true));
        }
        obj.insert(
            "threadStatusSource".to_owned(),
            json!(self.thread_status_source),
        );
        obj.insert("updatedAt".to_owned(), json!(now_iso()));
        obj.insert(state_order::SEQUENCE.to_owned(), state_order::next());
        Value::Object(obj)
    }

    /// Whether closing the host now ends a turn that nobody asked to stop. Such
    /// a turn can be picked up again after the restart.
    fn turn_cut_off(&self) -> bool {
        self.interrupting.is_none()
            && (matches!(
                self.status,
                ThreadStatus::Working | ThreadStatus::NeedsApproval | ThreadStatus::NeedsReply
            ) || self.attention == ThreadAttention::Working)
    }

    fn provider_session_id(&self) -> Option<&str> {
        self.session_ref
            .as_ref()
            .and_then(|sr| sr.get("providerSessionId"))
            .and_then(Value::as_str)
    }
}

#[derive(Default)]
struct SessionsState {
    pending_starts: HashMap<String, String>,
    /// A rejected CLI has exited, but its replacement has not yet been admitted.
    rejected_resumes: HashMap<String, ExecutionGeneration>,
    #[cfg(test)]
    relaunch_waiter: Option<std::sync::mpsc::Sender<()>>,
    /// Delegated children holding a place under the session limit.
    delegated: HashSet<String>,
    sessions: BTreeMap<String, LiveThreadSession>,
    sessions_by_provider_session_id: HashMap<String, String>,
    follow_up_queues: HashMap<String, ThreadFollowUpQueue>,
    retained_terminals: RetainedTerminalCache,
    /// Services running beside terminal CLIs, stopped when the thread's
    /// runtime is retired.
    companions: HashMap<String, (ExecutionGeneration, Arc<TerminalCompanion>)>,
    controlled_executions: HashMap<String, ControlledExecution>,
    /// Finished operations, oldest first.
    retired_executions: VecDeque<String>,
    controlled_owners: HashMap<String, String>,
    reservations: HashMap<String, ExecutionReservation>,
    subagents: SubagentSubscriptionState,
    /// Threads whose running turn has a newly painted user message.
    message_boundaries: HashSet<String>,
    /// Threads stopped while their session was still opening.
    stopped_starts: HashSet<String>,
    /// The model that answered each thread's latest chat turn. It outlives the
    /// session, so a switch made while the thread was stopped is noticed too.
    last_turn_model: HashMap<String, String>,
    /// The id a client already gave the divider it painted for a model switch.
    model_switch_items: HashMap<String, String>,
    /// The newest message of each thread.
    user_messages: HashMap<String, UserMessageState>,
    /// Replaces the default wait for an interrupt to be confirmed.
    interrupt_deadline: Option<Duration>,
}

impl ThreadSessionInner {
    /// Ask the service beside this launch's CLI to stop. It stays listed so
    /// that retiring the thread waits for it.
    fn request_companion_stop(&self, thread_id: &str, generation: ExecutionGeneration) {
        let companion = lock_unpoisoned(&self.state)
            .companions
            .get(thread_id)
            .filter(|(launched, _)| *launched == generation)
            .map(|(_, companion)| Arc::clone(companion));
        if let Some(companion) = companion {
            companion.request_stop();
        }
    }
}

impl SessionsState {
    fn is_starting(&self, thread_id: &str) -> bool {
        self.pending_starts.contains_key(thread_id) || self.rejected_resumes.contains_key(thread_id)
    }

    fn index_session_ref(&mut self, thread_id: &str, prev_id: Option<&str>, next_id: Option<&str>) {
        if let Some(prev) = prev_id
            && self
                .sessions_by_provider_session_id
                .get(prev)
                .map(String::as_str)
                == Some(thread_id)
        {
            self.sessions_by_provider_session_id.remove(prev);
        }
        if let Some(next) = next_id
            && !next.is_empty()
        {
            self.sessions_by_provider_session_id
                .insert(next.to_owned(), thread_id.to_owned());
        }
    }
}

// ---------------------------------------------------------------------------
// ThreadSessionService
// ---------------------------------------------------------------------------

/// Native supervisor thread-session manager owning all 35 thread/provider RPCs.
pub struct ThreadSessionService {
    inner: Arc<ThreadSessionInner>,
    /// False for the handle an internal relaunch borrows.
    owns_sessions: bool,
}

/// Only the session owner can prove that a command did not deliver input.
pub(crate) enum ThreadCommandError {
    MissingSession(String),
    LaunchFailed(String),
    /// Previous execution for this thread could not be proven retired, so the
    /// replacement was refused before launch without losing thread history.
    RetirementUnconfirmed(String),
    /// A launch mentioning a thread its agent could not read; nothing ran.
    ReadUnavailable,
    Other(String),
}

impl ThreadCommandError {
    pub(crate) fn into_message(self) -> String {
        match self {
            Self::MissingSession(msg)
            | Self::LaunchFailed(msg)
            | Self::RetirementUnconfirmed(msg)
            | Self::Other(msg) => msg,
            Self::ReadUnavailable => turn_prep::MENTION_TOOLS_UNAVAILABLE.to_owned(),
        }
    }
}

impl From<String> for ThreadCommandError {
    fn from(message: String) -> Self {
        Self::Other(message)
    }
}

fn offers_read_thread(app_controls: bool, disabled: &HashMap<String, Vec<String>>) -> bool {
    app_controls
        && !disabled
            .get("app-controls")
            .is_some_and(|tools| tools.iter().any(|tool| tool == "read_thread"))
}

struct AgentStartGuard<'a>(&'a ThreadSessionInner, String);

impl Drop for AgentStartGuard<'_> {
    fn drop(&mut self) {
        {
            let mut state = lock_unpoisoned(&self.0.state);
            state.pending_starts.remove(&self.1);
            // The replacement worker must observe a close even when it wakes
            // after the original launch releases its admission.
            if !state.rejected_resumes.contains_key(&self.1) {
                state.stopped_starts.remove(&self.1);
            }
        }
        self.0.agent_started.notify_all();
    }
}

struct ThreadSessionInner {
    base_dir: PathBuf,
    secrets: Arc<crate::secret_keyring::SecretKeyring>,
    db: Arc<EmbeddedDb>,
    settings: Option<Arc<crate::settings_authority::SettingsAuthority>>,
    events: Arc<EventBus>,
    scrollback: Arc<TerminalScrollbackPersistence<EmbeddedDb>>,
    sessions_registry: Arc<SupervisorSessionRegistry>,
    hook_coordinator: Arc<HookCoordinator>,
    // Acquire before state when routing a provider event. Release state before DB I/O.
    runtime_routing: Mutex<()>,
    /// Threads already counted as new in this process.
    started_threads: Mutex<HashSet<String>>,
    /// The crew each thread's lead was last told of.
    crew_briefs: super::crossagent_crew::brief::CrewBriefs,
    /// Leads that edited project files and have not been reminded yet.
    crew_edits: crew_edits::CrewEdits,
    runtime: Arc<runtime_events::RuntimePublisher>,
    backend: Arc<dyn ProviderBackend>,
    mcp: Mutex<Option<Arc<super::mcp::McpService>>>,
    plugins: OnceLock<Arc<super::skills_plugins::SkillsPluginsService>>,
    repositories: OnceLock<Arc<crate::repositories::worktree_set::WorktreeSet>>,
    /// Questions of Poracode itself that wait for the user.
    host_requests: host_requests::WaitingRequests,
    app_controls: Mutex<Option<Arc<AppControlsMcpServer>>>,
    /// Where the packaged helpers, including the hook forwarder, are installed.
    helpers_dir: Mutex<Option<PathBuf>>,
    /// Stands in for the user's home when hook files are read.
    #[cfg(test)]
    hook_home: Mutex<Option<PathBuf>>,
    computer_use: Mutex<Option<Arc<ComputerUseService>>>,
    extra_env: Mutex<BTreeMap<String, String>>,
    state: Mutex<SessionsState>,
    published_states: Mutex<state_order::Published>,
    agent_started: std::sync::Condvar,
    disposed: AtomicBool,
}

/// Returns `true` if a thread reopen payload carries non-empty new input or a
/// provider switch (matching the remote-v3 `invalid_reopen` contract).
pub(crate) fn has_reopen_input_or_switch(payload: &Value) -> bool {
    let has_prompt = payload.get("prompt").is_some_and(|v| match v {
        Value::Null => false,
        Value::String(s) => !s.is_empty(),
        _ => true,
    });
    let has_segments = payload.get("segments").is_some_and(|v| match v {
        Value::Null => false,
        Value::Array(arr) => !arr.is_empty(),
        _ => true,
    });
    let has_switch = payload.get("providerSwitch").is_some_and(|v| !v.is_null());
    let has_user_item_id = payload.get("userMessageItemId").is_some_and(|v| match v {
        Value::Null => false,
        Value::String(s) => !s.is_empty(),
        _ => true,
    });
    has_prompt || has_segments || has_switch || has_user_item_id
}

pub(crate) fn apply_reopen_worktree_location(
    project_location: &Value,
    worktree_path: &str,
) -> Value {
    match project_location.get("kind").and_then(Value::as_str) {
        Some("wsl") => {
            let mut loc = project_location.clone();
            if let Some(obj) = loc.as_object_mut() {
                obj.insert("linuxPath".to_owned(), json!(worktree_path));
            }
            loc
        }
        Some("windows") => json!({ "kind": "windows", "path": worktree_path }),
        _ => json!({ "kind": "posix", "path": worktree_path }),
    }
}

impl ThreadSessionService {
    pub(super) fn agent_usage(&self) -> (usize, usize) {
        let state = lock_unpoisoned(&self.inner.state);
        let pending = state
            .pending_starts
            .keys()
            .filter(|id| !state.sessions.contains_key(*id))
            .count();
        (state.sessions.len() + state.delegated.len(), pending)
    }

    /// Construct a new [`ThreadSessionService`] backed by [`ProviderExecutor`].
    pub fn new(
        base_dir: PathBuf,
        db: Arc<EmbeddedDb>,
        events: Arc<EventBus>,
        scrollback: Arc<TerminalScrollbackPersistence<EmbeddedDb>>,
        sessions: Arc<SupervisorSessionRegistry>,
        hook_coordinator: Arc<HookCoordinator>,
        executor: Arc<ProviderExecutor>,
    ) -> Self {
        let backend: Arc<dyn ProviderBackend> = executor;
        Self::with_backend_and_settings(
            base_dir,
            db,
            None,
            events,
            scrollback,
            sessions,
            hook_coordinator,
            backend,
        )
    }

    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    fn with_backend(
        base_dir: PathBuf,
        db: Arc<EmbeddedDb>,
        events: Arc<EventBus>,
        scrollback: Arc<TerminalScrollbackPersistence<EmbeddedDb>>,
        sessions: Arc<SupervisorSessionRegistry>,
        hook_coordinator: Arc<HookCoordinator>,
        backend: Arc<dyn ProviderBackend>,
    ) -> Self {
        Self::with_backend_and_settings(
            base_dir,
            db,
            None,
            events,
            scrollback,
            sessions,
            hook_coordinator,
            backend,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn with_settings(
        base_dir: PathBuf,
        db: Arc<EmbeddedDb>,
        settings: Option<Arc<crate::settings_authority::SettingsAuthority>>,
        events: Arc<EventBus>,
        scrollback: Arc<TerminalScrollbackPersistence<EmbeddedDb>>,
        sessions: Arc<SupervisorSessionRegistry>,
        hook_coordinator: Arc<HookCoordinator>,
        executor: Arc<ProviderExecutor>,
    ) -> Self {
        let backend: Arc<dyn ProviderBackend> = executor;
        Self::with_backend_and_settings(
            base_dir,
            db,
            settings,
            events,
            scrollback,
            sessions,
            hook_coordinator,
            backend,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn with_backend_and_settings(
        base_dir: PathBuf,
        db: Arc<EmbeddedDb>,
        settings: Option<Arc<crate::settings_authority::SettingsAuthority>>,
        events: Arc<EventBus>,
        scrollback: Arc<TerminalScrollbackPersistence<EmbeddedDb>>,
        sessions: Arc<SupervisorSessionRegistry>,
        hook_coordinator: Arc<HookCoordinator>,
        backend: Arc<dyn ProviderBackend>,
    ) -> Self {
        let inner = Arc::new(ThreadSessionInner {
            crew_briefs: Default::default(),
            crew_edits: Default::default(),
            runtime_routing: Mutex::new(()),
            started_threads: Mutex::new(HashSet::new()),
            runtime: runtime_events::RuntimePublisher::new(db.clone(), events.clone()),
            secrets: crate::secret_keyring::SecretKeyring::for_root(&base_dir),
            base_dir,
            db,
            settings,
            events,
            scrollback,
            sessions_registry: sessions,
            hook_coordinator,
            backend,
            mcp: Mutex::new(None),
            plugins: OnceLock::new(),
            repositories: OnceLock::new(),
            host_requests: Mutex::default(),
            app_controls: Mutex::new(None),
            helpers_dir: Mutex::new(super::hook_plugins::installed_helpers_dir()),
            #[cfg(test)]
            hook_home: Mutex::default(),
            computer_use: Mutex::new(None),
            extra_env: Mutex::new(BTreeMap::new()),
            state: Mutex::new(SessionsState::default()),
            published_states: Mutex::default(),
            agent_started: std::sync::Condvar::new(),
            disposed: AtomicBool::new(false),
        });
        inner.runtime.set_owner(Arc::downgrade(&inner));
        Self {
            inner,
            owns_sessions: true,
        }
    }

    /// Attach or replace the host's [`ComputerUseService`].
    pub fn set_computer_use(&self, service: Option<Arc<ComputerUseService>>) {
        *lock_unpoisoned(&self.inner.computer_use) = service;
    }

    /// Count the runs a lead delegated, to tell their edits from its own.
    pub(super) fn set_delegated_runs(&self, runs: Arc<super::subagent_runs::SubagentRuns>) {
        self.inner
            .crew_edits
            .set_members(Box::new(move |thread_id| {
                let (active, started) = runs.activity(thread_id);
                crew_edits::Activity { active, started }
            }));
    }

    pub(super) fn set_app_controls(&self, server: Arc<AppControlsMcpServer>) {
        self.receive_hooks_from(&server);
        *lock_unpoisoned(&self.inner.app_controls) = Some(server);
    }

    pub(super) fn set_plugins(&self, service: Arc<super::skills_plugins::SkillsPluginsService>) {
        let _ = self.inner.plugins.set(service);
    }

    pub(super) fn set_mcp(&self, service: Arc<super::mcp::McpService>) {
        *lock_unpoisoned(&self.inner.mcp) = Some(service);
    }

    /// Borrow the attached [`ComputerUseService`], if configured.
    pub fn computer_use(&self) -> Option<Arc<ComputerUseService>> {
        lock_unpoisoned(&self.inner.computer_use).clone()
    }

    /// Merge host-provided supervisor environment variables (MCP URLs/tokens)
    /// into subsequent provider/terminal launches.
    pub fn set_extra_env(&self, extra: &BTreeMap<String, String>) {
        let mut guard = lock_unpoisoned(&self.inner.extra_env);
        guard.retain(|key, _| !super::host_only_env(key));
        for (k, v) in extra {
            guard.insert(k.clone(), v.clone());
        }
    }

    /// Notify Computer Use of a supervisor reset/restart.
    pub fn reset_computer_use_turns(&self) {
        if let Some(cu) = lock_unpoisoned(&self.inner.computer_use).clone() {
            cu.stop_all_vision();
            cu.reset_thread_turns();
        }
    }

    /// Whether `method` is one of the 35 procedures in [`THREAD_SESSION_METHODS`].
    pub fn handles_method(&self, method: &str) -> bool {
        THREAD_SESSION_METHODS.contains(&method)
    }

    /// Dispatch a thread-session supervisor procedure.
    pub fn dispatch(&self, method: &str, payload: &Value) -> Result<Value, String> {
        if self.inner.disposed.load(Ordering::Acquire) {
            return Err("Thread session service has shut down.".to_owned());
        }
        match method {
            "getThreadSnapshots" => Ok(self.get_thread_snapshots()),
            "startThread" | "sendThreadInput" | "ensureThreadRunning" => self
                .dispatch_thread_command(method, payload)
                .map_err(ThreadCommandError::into_message),
            "controlThreadExecution" => self.control_thread_execution(payload),
            "reserveThreadExecution" => self.reserve_thread_execution(payload),
            "controlledThreadRequest" => self.controlled_thread_request(payload),
            "appThreadRequests" => self.app_thread_requests(payload),
            "interruptThread" => self.interrupt_thread(payload).map(|()| Value::Null),
            "controlThreadGoal" => self.control_thread_goal(payload).map(|()| Value::Null),
            "listThreadSessionActions" => self.list_thread_session_actions(payload),
            "invokeThreadSessionAction" => self.invoke_thread_session_action(payload),
            "connectThreadVoice" => self.connect_thread_voice(payload),
            "disconnectThreadVoice" => self.disconnect_thread_voice(payload).map(|()| Value::Null),
            "rollbackThreadConversation" => self
                .rollback_thread_conversation(payload)
                .map(|()| Value::Null),
            "createRevertAnchor" => self.create_revert_anchor(payload),
            "restoreToRevertAnchor" => self.restore_to_revert_anchor(payload).map(|()| Value::Null),
            "setPendingSteer" => self
                .with_mention_grant(payload, || {
                    self.with_activity(payload, || self.set_pending_steer(payload))
                })
                .map(|()| Value::Null),
            "clearPendingSteer" => self.clear_pending_steer(payload).map(|()| Value::Null),
            "queueThreadFollowUp" => self
                .with_mention_grant(payload, || {
                    self.with_activity(payload, || self.queue_thread_follow_up(payload))
                })
                .map(|()| Value::Null),
            "removeQueuedThreadFollowUp" => self
                .remove_queued_thread_follow_up(payload)
                .map(|()| Value::Null),
            "reorderQueuedThreadFollowUp" => self
                .reorder_queued_thread_follow_up(payload)
                .map(|()| Value::Null),
            "editQueuedThreadFollowUp" => self
                .with_mention_grant(payload, || self.edit_queued_thread_follow_up(payload))
                .map(|()| Value::Null),
            "steerQueuedThreadFollowUp" => self
                .steer_queued_thread_follow_up(payload)
                .map(|()| Value::Null),
            "pauseThreadFollowUps" => self.pause_thread_follow_ups(payload).map(|()| Value::Null),
            "resumeThreadFollowUps" => self.resume_thread_follow_ups(payload).map(|()| Value::Null),
            "getThreadFollowUpQueue" => self.get_thread_follow_up_queue(payload),
            "stageThreadInput" => self.stage_thread_input(payload).map(|()| Value::Null),
            "resolveThreadServerRequest" => self
                .with_activity(payload, || self.resolve_thread_server_request(payload))
                .map(|()| Value::Null),
            "reloadAgentMcpServers" => {
                req_str(payload, "agentKind")?;
                // This notification only targets agentSettings providers. Native
                // providers use thread-scoped MCP configuration.
                Ok(Value::Null)
            }
            "resolveMcpSessionIdentity" => self.resolve_mcp_session_identity(payload),
            "closeThread" => self.close_thread(payload).map(|()| Value::Null),
            "closeThreadConfirmed" => self.close_thread_confirmed(payload),
            "subagentSubscribe" => self.subagent_subscribe(payload),
            "subagentUnsubscribe" => self.subagent_unsubscribe(payload).map(|()| Value::Null),
            _ => Err(format!("Unknown thread session method: {method}")),
        }
    }

    /// Validate and apply an inbound CLI hook envelope, updating
    /// [`SupervisorSessionRegistry`] and publishing `thread-state` on [`EventBus`].
    pub fn accept_hook_event(&self, body: &[u8]) -> Result<Value, (u16, Value)> {
        let acceptance = match self.inner.hook_coordinator.accept(body) {
            Ok(acceptance) => acceptance,
            Err(rejection) => {
                return Err((rejection.http_status(), hook_rejection_body(&rejection)));
            }
        };

        let mut agent_frame = Map::new();
        agent_frame.insert("type".to_owned(), json!("agent-event"));
        agent_frame.insert("kind".to_owned(), json!("agent-event"));
        agent_frame.insert("event".to_owned(), json!(acceptance.envelope));
        if let Some(transition) = acceptance.transition {
            agent_frame.insert("status".to_owned(), json!(transition.status.as_str()));
            agent_frame.insert("attention".to_owned(), json!(transition.attention.as_str()));
        }
        self.inner.events.publish(Value::Object(agent_frame));
        self.observe_hook_acceptance(&acceptance);

        let response = match acceptance.disposition {
            AgentEventDisposition::Accepted => json!({ "ok": true }),
            AgentEventDisposition::AcceptedDowngraded { supported_protocol } => json!({
                "ok": true,
                "downgraded": true,
                "supportedProtocol": supported_protocol,
            }),
        };
        Ok(response)
    }

    /// Apply a pre-validated CLI hook envelope (`agent-event` already published
    /// by HTTP ingress) onto active sessions and [`SupervisorSessionRegistry`].
    pub fn observe_hook_acceptance(&self, acceptance: &poracode_supervisor::AgentEventAcceptance) {
        let envelope = &acceptance.envelope;
        let routing_thread_id = match acceptance.routing_key() {
            Some(RoutingKey::Thread(tid)) => Some(("thread", tid)),
            Some(RoutingKey::Session(sid)) => Some(("session", sid)),
            None => None,
        };

        if let Some((kind, id)) = routing_thread_id {
            let mut state_event_to_emit: Option<Value> = None;
            let mut target_for_registry: Option<(String, ExecutionGeneration)> = None;

            {
                let mut guard = lock_unpoisoned(&self.inner.state);
                let resolved_tid = if kind == "thread" {
                    guard
                        .sessions
                        .contains_key(id)
                        .then(|| id.to_owned())
                        .or_else(|| {
                            envelope.session_id.as_deref().and_then(|sid| {
                                guard.sessions_by_provider_session_id.get(sid).cloned()
                            })
                        })
                } else {
                    guard
                        .sessions_by_provider_session_id
                        .get(id)
                        .cloned()
                        .or_else(|| {
                            guard
                                .sessions
                                .values()
                                .find(|s| s.provider_session_id() == Some(id) || s.session_id == id)
                                .map(|s| s.thread_id.clone())
                        })
                };

                if let Some(tid) = resolved_tid {
                    let mut newly_discovered_ref: Option<String> = None;
                    if let Some(session) = guard.sessions.get_mut(&tid) {
                        session.has_cli_hook_plugin_activity = true;
                        session.thread_status_source = "cli_hook";
                        if let Some(sid) = envelope.session_id.as_deref()
                            && session.session_ref.is_none()
                        {
                            session.session_ref = Some(json!({
                                "providerSessionId": sid,
                                "discoveredAt": now_iso(),
                            }));
                            session.can_resume_with_config = true;
                            newly_discovered_ref = Some(sid.to_owned());
                        }
                        if let Some(transition) = acceptance.transition {
                            session.terminal_interrupt.settled_by_hook();
                            session.status = transition.status;
                            session.attention = transition.attention;
                            if transition.status != ThreadStatus::Error {
                                session.error_message = None;
                            }
                            target_for_registry = Some((tid.clone(), session.generation));
                            state_event_to_emit = Some(session.thread_state_event(false));
                        } else if newly_discovered_ref.is_some() {
                            state_event_to_emit = Some(session.thread_state_event(false));
                        }
                    }
                    if let Some(sid) = newly_discovered_ref {
                        guard.index_session_ref(&tid, None, Some(&sid));
                    }
                } else if kind == "thread"
                    && let Some(reg_session) = self.inner.sessions_registry.get(id)
                    && let Some(transition) = acceptance.transition
                {
                    target_for_registry = Some((id.to_owned(), reg_session.generation()));
                    state_event_to_emit = Some(json!({
                        "type": "thread-state",
                        "threadId": id,
                        "agentKind": reg_session.provider_id(),
                        "status": transition.status.as_str(),
                        "attention": transition.attention.as_str(),
                        "canResumeWithConfig": false,
                        "threadStatusSource": "cli_hook",
                        "updatedAt": now_iso(),
                    }));
                }
            }

            if let Some((tid, generation)) = target_for_registry
                && let Some(transition) = acceptance.transition
            {
                let _ = self.inner.sessions_registry.update_state(
                    &tid,
                    generation,
                    transition.status,
                    transition.attention,
                    envelope.ts,
                );
            }
            if let Some(event) = state_event_to_emit {
                self.inner.publish_thread_state(&event);
            }
        }
    }

    /// Whether `thread_id` currently owns a live or retained terminal PTY session.
    pub fn has_terminal_or_retained(&self, thread_id: &str) -> bool {
        let guard = lock_unpoisoned(&self.inner.state);
        guard
            .sessions
            .get(thread_id)
            .is_some_and(|s| s.terminal.is_some())
            || guard.retained_terminals.contains_key(thread_id)
    }

    /// Whether `thread_id` has an active managed session (PTY or GUI).
    pub fn has_session(&self, thread_id: &str) -> bool {
        lock_unpoisoned(&self.inner.state)
            .sessions
            .contains_key(thread_id)
    }

    /// Cleanly retire every live session, PTY, and pending scrollback buffer.
    /// Idempotent.
    pub fn clean_shutdown(&self) {
        if self.inner.disposed.load(Ordering::SeqCst) {
            return;
        }
        // A disposed service accepts no more events.
        self.inner.settle_open_rows(|_, _| true);
        if self.inner.disposed.swap(true, Ordering::SeqCst) {
            return;
        }
        self.drain_sessions();
    }

    /// Retire all currently active sessions on supervisor restart without
    /// permanently disposing the session service.
    pub fn reset_sessions(&self) {
        if self.inner.disposed.load(Ordering::SeqCst) {
            return;
        }
        self.inner.settle_open_rows(|_, _| true);
        self.drain_sessions();
    }

    fn drain_sessions(&self) {
        struct DrainedSession {
            thread_id: String,
            generation: ExecutionGeneration,
            structured: Option<Arc<dyn ProviderSessionHandle>>,
            pty: Option<Arc<ExecdExecutionHandle>>,
            state_event: Value,
        }
        let routing = lock_unpoisoned(&self.inner.runtime_routing);
        let batches = lock_unpoisoned(&self.inner.state)
            .subagents
            .drain_buffers(None);
        for (thread_id, events) in batches {
            self.inner.emit_runtime_events_batch(&thread_id, events);
        }
        let companions;
        let drained: Vec<DrainedSession> = {
            // Wait for accepted events before detaching sessions. Never close a
            // provider handle under this lock, since close may invoke callbacks.
            let mut guard = lock_unpoisoned(&self.inner.state);
            let keys: Vec<String> = guard.sessions.keys().cloned().collect();
            let mut out = Vec::with_capacity(keys.len());
            for tid in keys {
                if let Some(mut session) = guard.sessions.remove(&tid) {
                    if let Some(prev_sid) = session.provider_session_id().map(str::to_owned) {
                        guard.index_session_ref(&tid, Some(&prev_sid), None);
                    }
                    let cut_off = session.turn_cut_off();
                    session.status = ThreadStatus::Inactive;
                    session.attention = ThreadAttention::None;
                    let mut event = session.thread_state_event(true);
                    if cut_off {
                        event["interruptedTurn"] = json!("restart");
                    }
                    let structured = session.structured_handle.take();
                    let pty = session.terminal.take().and_then(|mut t| t.handle.take());
                    out.push(DrainedSession {
                        thread_id: tid,
                        generation: session.generation,
                        structured,
                        pty,
                        state_event: event,
                    });
                }
            }
            guard.follow_up_queues.clear();
            guard.retained_terminals.clear();
            for id in std::mem::take(&mut guard.rejected_resumes).into_keys() {
                if guard.pending_starts.contains_key(&id) {
                    guard.stopped_starts.insert(id);
                } else {
                    guard.stopped_starts.remove(&id);
                }
            }
            self.inner.agent_started.notify_all();
            companions = std::mem::take(&mut guard.companions);
            guard.controlled_executions.clear();
            guard.retired_executions.clear();
            guard.controlled_owners.clear();
            guard.subagents.subscribed.clear();
            guard.subagents.viewers.clear();
            guard.subagents.child_to_parent.clear();
            guard.subagents.child_order.clear();
            out
        };
        drop(routing);

        let mut thread_ids = Vec::with_capacity(drained.len());
        let mut closers = VecDeque::with_capacity(drained.len());
        for DrainedSession {
            thread_id: tid,
            generation,
            structured,
            pty,
            state_event,
        } in drained
        {
            let _ = self.inner.sessions_registry.remove(&tid, generation);
            self.inner.publish_thread_state(&state_event);
            thread_ids.push(tid);
            if structured.is_some() || pty.is_some() {
                closers.push_back((structured, pty));
            }
        }
        // Close sessions concurrently so multi-worker shutdowns finish within
        // desktop quit budgets instead of paying each handle timeout serially.
        let worker_count = closers.len().min(16);
        if worker_count <= 1 {
            for (structured, pty) in closers {
                if let Some(handle) = structured {
                    let _ = handle.close();
                }
                if let Some(handle) = pty {
                    let _ = handle.close();
                }
            }
        } else {
            let queue = Mutex::new(closers);
            std::thread::scope(|scope| {
                for _ in 0..worker_count {
                    scope.spawn(|| {
                        loop {
                            let next = lock_unpoisoned(&queue).pop_front();
                            let Some((structured, pty)) = next else {
                                break;
                            };
                            if let Some(handle) = structured {
                                let _ = handle.close();
                            }
                            if let Some(handle) = pty {
                                let _ = handle.close();
                            }
                        }
                    });
                }
            });
        }
        for tid in &thread_ids {
            let _ = self.inner.scrollback.flush_thread(tid);
        }
        let companions: VecDeque<Arc<TerminalCompanion>> = companions
            .into_values()
            .map(|(_, companion)| companion)
            .collect();
        let companion_workers = companions.len().min(16);
        if companion_workers <= 1 {
            for companion in companions {
                companion.stop();
            }
        } else {
            let queue = Mutex::new(companions);
            std::thread::scope(|scope| {
                for _ in 0..companion_workers {
                    scope.spawn(|| {
                        loop {
                            let next = lock_unpoisoned(&queue).pop_front();
                            let Some(companion) = next else {
                                break;
                            };
                            companion.stop();
                        }
                    });
                }
            });
        }
        if let Some(cu) = lock_unpoisoned(&self.inner.computer_use).clone() {
            cu.stop_all_vision();
            cu.reset_thread_turns();
        }
        self.inner.runtime.flush_all();
        let _ = self.inner.scrollback.flush_all();
    }

    pub fn flush_runtime_events(&self, thread_id: &str) {
        self.inner.runtime.flush(thread_id);
    }

    /// Read live background tasks reported for a thread.
    pub fn read_thread_background_tasks(&self, thread_id: &str) -> Vec<Value> {
        lock_unpoisoned(&self.inner.state)
            .sessions
            .get(thread_id)
            .map(|s| s.background_tasks.clone())
            .unwrap_or_default()
    }

    // -----------------------------------------------------------------------
    // Core IPC Handlers
    // -----------------------------------------------------------------------

    pub(crate) fn thread_snapshot(&self, thread_id: &str) -> Option<Value> {
        lock_unpoisoned(&self.inner.state)
            .sessions
            .get(thread_id)
            .map(LiveThreadSession::snapshot_json)
    }

    /// The option pickers each live session offers. The database does not
    /// store them, so snapshot rows take them from here.
    pub(crate) fn session_config_entries(&self) -> Map<String, Value> {
        lock_unpoisoned(&self.inner.state)
            .sessions
            .values()
            .filter_map(|session| {
                let options = session.session_config_options.as_ref()?;
                Some((
                    session.thread_id.clone(),
                    json!({ "agentKind": session.agent_kind, "options": options }),
                ))
            })
            .collect()
    }

    fn get_thread_snapshots(&self) -> Value {
        let guard = lock_unpoisoned(&self.inner.state);
        let list: Vec<Value> = guard
            .sessions
            .values()
            .map(LiveThreadSession::snapshot_json)
            .collect();
        Value::Array(list)
    }

    // -----------------------------------------------------------------------
    // Session Actions, Voice, Rollback & Revert Anchors
    // -----------------------------------------------------------------------

    fn list_thread_session_actions(&self, payload: &Value) -> Result<Value, String> {
        let thread_id = req_str(payload, "threadId")?;
        let handle = {
            let guard = lock_unpoisoned(&self.inner.state);
            match guard.sessions.get(thread_id) {
                Some(session) if session.presentation_mode == PresentationMode::Gui => {
                    session.structured_handle.clone()
                }
                _ => None,
            }
        };
        let actions = handle.map_or_else(Vec::new, |h| h.session_actions());
        Ok(json!({ "actions": actions }))
    }

    fn invoke_thread_session_action(&self, payload: &Value) -> Result<Value, String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let action_id = req_str(payload, "actionId")?;
        if matches!(action_id, "connect_voice" | "disconnect_voice") {
            return Err("Use the dedicated thread voice operation.".to_owned());
        }
        let action_payload = payload
            .get("payload")
            .filter(|v| v.is_object())
            .ok_or_else(|| "payload must be an object".to_owned())?;

        let (generation, handle) = {
            let guard = lock_unpoisoned(&self.inner.state);
            let session = guard
                .sessions
                .get(thread_id)
                .ok_or_else(|| "Session actions are unavailable for this thread.".to_owned())?;
            if session.presentation_mode != PresentationMode::Gui {
                return Err("Session actions are unavailable for this thread.".to_owned());
            }
            let handle = session
                .structured_handle
                .clone()
                .ok_or_else(|| "Session actions are unavailable for this thread.".to_owned())?;
            (session.generation, handle)
        };

        let result = handle.invoke_session_action(action_id, action_payload)?;
        let still_current = {
            let guard = lock_unpoisoned(&self.inner.state);
            guard.sessions.get(thread_id).is_some_and(|s| {
                s.generation == generation
                    && s.presentation_mode == PresentationMode::Gui
                    && s.structured_handle
                        .as_ref()
                        .is_some_and(|h| Arc::ptr_eq(h, &handle))
            })
        };
        if !still_current {
            return Err("Session actions are unavailable for this thread.".to_owned());
        }
        if !result.is_object() {
            return Err("Session action result must be a JSON object.".to_owned());
        }
        Ok(result)
    }

    fn rollback_thread_conversation(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let num_turns = payload
            .get("numTurns")
            .and_then(Value::as_u64)
            .ok_or_else(|| "numTurns must be a non-negative integer".to_owned())?;
        if num_turns == 0 {
            return Ok(());
        }
        let handle = self.require_idle_structured_handle(thread_id)?;
        handle.rollback(num_turns)
    }

    fn create_revert_anchor(&self, payload: &Value) -> Result<Value, String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let num_turns = payload
            .get("numTurns")
            .and_then(Value::as_u64)
            .filter(|n| *n >= 1)
            .ok_or_else(|| "numTurns must be >= 1".to_owned())?;
        let handle = self.require_idle_structured_handle(thread_id)?;
        let raw = handle
            .create_revert_anchor(num_turns)?
            .ok_or_else(|| "Provider does not support revert anchors.".to_owned())?;
        let anchor = normalize_revert_anchor(raw);
        Ok(json!({ "anchor": anchor }))
    }

    fn restore_to_revert_anchor(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let anchor = payload
            .get("anchor")
            .filter(|v| v.is_object())
            .ok_or_else(|| "anchor must be an object".to_owned())?;
        let handle = self.require_idle_structured_handle(thread_id)?;
        handle.restore_revert_anchor(anchor)
    }

    fn require_idle_structured_handle(
        &self,
        thread_id: &str,
    ) -> Result<Arc<dyn ProviderSessionHandle>, String> {
        let guard = lock_unpoisoned(&self.inner.state);
        let session = guard
            .sessions
            .get(thread_id)
            .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?;
        if session.status == ThreadStatus::Working {
            return Err("Cannot roll back a thread while the agent is working.".to_owned());
        }
        session
            .structured_handle
            .clone()
            .ok_or_else(|| format!("Thread {thread_id} does not support structured rollback."))
    }

    // -----------------------------------------------------------------------
    // MCP Reload & Session Identity
    // -----------------------------------------------------------------------

    fn resolve_mcp_session_identity(&self, payload: &Value) -> Result<Value, String> {
        let metadata = payload
            .get("metadata")
            .and_then(Value::as_object)
            .ok_or_else(|| "metadata must be an object".to_owned())?;
        let server_id = payload.get("serverId").and_then(Value::as_str);

        let guard = lock_unpoisoned(&self.inner.state);
        let mut matched_thread_id: Option<String> = None;

        if let Some(tid) = metadata
            .get("threadId")
            .or_else(|| metadata.get("thread_id"))
            .and_then(Value::as_str)
            && guard.sessions.contains_key(tid)
        {
            matched_thread_id = Some(tid.to_owned());
        }

        if matched_thread_id.is_none() {
            let candidate_session_ids: Vec<&str> = [
                metadata.get("providerSessionId"),
                metadata.get("sessionId"),
                metadata.get("session_id"),
                metadata.get("conversationId"),
                metadata.get("conversation_id"),
            ]
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|s| !s.is_empty())
            .collect();

            for cand in candidate_session_ids {
                if let Some(tid) = guard.sessions_by_provider_session_id.get(cand) {
                    if matched_thread_id.as_deref().is_some_and(|prev| prev != tid) {
                        return Ok(Value::Null);
                    }
                    matched_thread_id = Some(tid.clone());
                    continue;
                }
                for session in guard.sessions.values() {
                    if session.provider_session_id() == Some(cand) || session.session_id == cand {
                        if matched_thread_id
                            .as_deref()
                            .is_some_and(|prev| prev != session.thread_id)
                        {
                            return Ok(Value::Null);
                        }
                        matched_thread_id = Some(session.thread_id.clone());
                    }
                }
            }
        }

        let Some(tid) = matched_thread_id else {
            return Ok(Value::Null);
        };
        let Some(session) = guard.sessions.get(&tid) else {
            return Ok(Value::Null);
        };

        let mut disabled_tools: Option<Vec<String>> = None;
        if let Some(sid) = server_id {
            if session
                .disabled_built_in_mcp_servers
                .iter()
                .any(|d| d == sid)
            {
                return Ok(Value::Null);
            }
            let enabled_flag = match sid {
                "browser" => {
                    session.config.get("browserMcp").and_then(Value::as_bool) == Some(true)
                }
                "chrome" => session.config.get("chromeMcp").and_then(Value::as_bool) == Some(true),
                "computer-use" => {
                    session.config.get("computerUse").and_then(Value::as_bool) == Some(true)
                }
                "app-controls" => true,
                _ => true,
            };
            if !enabled_flag {
                return Ok(Value::Null);
            }
            disabled_tools = session.disabled_built_in_mcp_tools.get(sid).cloned();
        }

        let mut out = Map::new();
        out.insert("threadId".to_owned(), json!(session.thread_id));
        if let Some(title) = &session.mcp_title {
            out.insert("title".to_owned(), json!(title));
        }
        if let Some(tools) = disabled_tools
            && !tools.is_empty()
        {
            out.insert("disabledTools".to_owned(), json!(tools));
        }
        Ok(Value::Object(out))
    }
}

impl Drop for ThreadSessionService {
    fn drop(&mut self) {
        if self.owns_sessions {
            self.clean_shutdown();
        }
    }
}

// ---------------------------------------------------------------------------
// ThreadSessionInner shared event/drain helpers & ProviderEventSink
// ---------------------------------------------------------------------------

impl ThreadSessionInner {
    fn runtime_persistence_failed(owner: Weak<Self>, thread_id: &str) {
        let Some(inner) = owner.upgrade() else {
            return;
        };
        let generation = {
            let mut state = lock_unpoisoned(&inner.state);
            let Some(session) = state.sessions.get_mut(thread_id) else {
                return;
            };
            if session.persistence_failed {
                return;
            }
            session.persistence_failed = true;
            session.status = ThreadStatus::Error;
            session.attention = ThreadAttention::Error;
            session.error_message = Some(RUNTIME_PERSISTENCE_ERROR.to_owned());
            session.generation
        };
        let thread_id = thread_id.to_owned();
        // Provider close can wait for its own event reader. Never run it on
        // the publishing thread or while holding the routing/state locks.
        let _ = std::thread::Builder::new()
            .name("runtime-persistence-stop".into())
            .spawn(move || {
                let (event, handle) = {
                    let _routing = lock_unpoisoned(&inner.runtime_routing);
                    let mut state = lock_unpoisoned(&inner.state);
                    if !state
                        .sessions
                        .get(&thread_id)
                        .is_some_and(|s| s.generation == generation)
                    {
                        return;
                    }
                    let Some(mut session) = state.sessions.remove(&thread_id) else {
                        return;
                    };
                    state.subagents.clear_thread(&thread_id);
                    if let Some(sid) = session.provider_session_id().map(str::to_owned) {
                        state.index_session_ref(&thread_id, Some(&sid), None);
                    }
                    session.active_turn_id = None;
                    let event = session.thread_state_event(true);
                    (event, session.structured_handle.take())
                };
                let _ = inner.sessions_registry.remove(&thread_id, generation);
                inner.publish_thread_state(&event);
                if let Some(handle) = handle {
                    let _ = handle.close();
                }
            });
    }

    fn publish_thread_state(&self, event: &Value) {
        if let Some(thread_id) = event.get("threadId").and_then(Value::as_str) {
            self.runtime.flush(thread_id);
        }
        // Held until the event is out: the saved and the announced order match.
        let mut published = lock_unpoisoned(&self.published_states);
        let Some(event) = published.admit(event) else {
            return;
        };
        if let Some(cu) = lock_unpoisoned(&self.computer_use).clone()
            && let Some(thread_id) = event
                .get("threadId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        {
            let status = event.get("status").and_then(Value::as_str).unwrap_or("");
            let active = matches!(status, "working" | "launching");
            if !active {
                cu.stop_vision(thread_id);
            }
            cu.set_thread_turn_active(thread_id, active);
        }
        if self.db.persist_thread_state_event(&event).is_err() {
            eprintln!("thread state persistence failed; durable state may be stale");
        }
        self.events.publish(event);
    }

    fn emit_runtime_event(&self, thread_id: &str, event: Value) {
        let defer = event["type"] == "content.delta" && !self.disposed.load(Ordering::Acquire);
        self.runtime.submit(thread_id, [event], defer);
    }

    fn emit_runtime_events_batch(&self, thread_id: &str, events: Vec<Value>) {
        self.runtime.submit(thread_id, events, false);
    }
}

impl ThreadSessionInner {
    fn refresh_request_state(&self, session: &mut LiveThreadSession) -> Option<Value> {
        if session.persistence_failed
            || !matches!(
                session.status,
                ThreadStatus::Working | ThreadStatus::NeedsReply | ThreadStatus::NeedsApproval
            )
        {
            return None;
        }
        let (status, attention) = if session
            .pending_requests
            .values()
            .any(|request| request.request_type != "tool_user_input")
        {
            (ThreadStatus::NeedsApproval, ThreadAttention::NeedsApproval)
        } else if !session.pending_requests.is_empty() {
            (ThreadStatus::NeedsReply, ThreadAttention::NeedsReply)
        } else {
            (ThreadStatus::Working, ThreadAttention::Working)
        };
        if (session.status, session.attention) == (status, attention) {
            return None;
        }
        self.sessions_registry
            .update_state(
                &session.thread_id,
                session.generation,
                status,
                attention,
                now_ms(),
            )
            .ok()?;
        session.status = status;
        session.attention = attention;
        Some(session.thread_state_event(false))
    }

    // The provider may emit request.resolved before or after the response returns.
    fn finish_request(&self, thread_id: &str, request_id: &str, token: &str, succeeded: bool) {
        let _routing = lock_unpoisoned(&self.runtime_routing);
        if self.disposed.load(Ordering::Acquire) {
            return;
        }
        let event = {
            let mut guard = lock_unpoisoned(&self.state);
            let Some(session) = guard.sessions.get_mut(thread_id) else {
                return;
            };
            let Some(pending) = session.pending_requests.get_mut(request_id) else {
                return;
            };
            if pending.request_token != token {
                return;
            }
            if !succeeded {
                pending.responding = false;
                return;
            }
            session.pending_requests.remove(request_id);
            self.refresh_request_state(session)
        };
        if let Some(event) = event {
            self.publish_thread_state(&event);
        }
    }
}

// ---------------------------------------------------------------------------
// Utility helpers
// ---------------------------------------------------------------------------

fn req_str<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| format!("{key} is required"))
}

fn req_u16_dim(value: &Value, key: &str, min: u32, max: u32) -> Result<u16, String> {
    let n = value
        .get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| format!("{key} must be an integer"))?;
    if n < u64::from(min) || n > u64::from(max) {
        return Err(format!("{key} must be between {min} and {max}"));
    }
    u16::try_from(n).map_err(|_| format!("{key} out of range"))
}

fn parse_initial_size(size: Option<&Value>) -> Result<(u16, u16), String> {
    let Some(obj) = size else {
        return Ok((DEFAULT_TERMINAL_COLS, DEFAULT_TERMINAL_ROWS));
    };
    let cols = if obj.get("cols").is_some() {
        req_u16_dim(obj, "cols", MIN_TERMINAL_COLS, MAX_TERMINAL_COLS)?
    } else {
        DEFAULT_TERMINAL_COLS
    };
    let rows = if obj.get("rows").is_some() {
        req_u16_dim(obj, "rows", 5, u32::from(MAX_TERMINAL_ROWS))?
    } else {
        DEFAULT_TERMINAL_ROWS
    };
    Ok((cols, rows))
}

fn resolve_project_cwd(payload: &Value) -> Result<String, String> {
    if let Some(wt) = payload
        .get("worktreePath")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        return Ok(wt.to_owned());
    }
    let loc = payload
        .get("projectLocation")
        .and_then(Value::as_object)
        .ok_or_else(|| "projectLocation is required".to_owned())?;
    let kind = loc
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| "projectLocation.kind is required".to_owned())?;
    match kind {
        "posix" | "windows" => loc
            .get("path")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .ok_or_else(|| "projectLocation.path is required".to_owned()),
        "wsl" => loc
            .get("linuxPath")
            .or_else(|| loc.get("uncPath"))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .ok_or_else(|| "projectLocation.linuxPath is required".to_owned()),
        other => Err(format!("Unsupported projectLocation.kind: {other}")),
    }
}

fn goal_control_prompt(provider: &str, action: &str) -> Option<&'static str> {
    match (provider, action) {
        ("devin" | "grok", "resume") => Some("/goal resume"),
        ("devin" | "grok", "clear") => Some("/goal clear"),
        ("grok", "pause") => Some("/goal pause"),
        _ => None,
    }
}

fn split_provider_instance_parts(agent_kind: &str) -> (&str, Option<&str>) {
    match agent_kind.split_once(':') {
        Some((base, inst)) if !base.is_empty() && !inst.is_empty() => (base, Some(inst)),
        _ => (agent_kind, None),
    }
}

fn profile_context_size(length: u64) -> String {
    if length >= 1_000_000 && length.is_multiple_of(10_000) {
        format!("{}m", length as f64 / 1_000_000.0)
    } else if length.is_multiple_of(1_000) {
        format!("{}k", length / 1_000)
    } else {
        length.to_string()
    }
}

fn parse_string_array(val: Option<&Value>) -> Vec<String> {
    val.and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn parse_env_map(val: Option<&Value>) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    if let Some(obj) = val.and_then(Value::as_object) {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                out.insert(k.clone(), s.to_owned());
            }
        }
    }
    out
}

fn extract_request_id(val: Option<&Value>) -> Result<String, String> {
    match val {
        Some(Value::String(s)) if !s.is_empty() => Ok(s.clone()),
        Some(Value::Number(n)) => Ok(n.to_string()),
        _ => Err("requestId is required".to_owned()),
    }
}

fn normalize_revert_anchor(raw: Value) -> Value {
    if let Some(obj) = raw.as_object()
        && obj.get("version").and_then(Value::as_u64) == Some(1)
        && obj.contains_key("data")
    {
        return raw;
    }
    json!({
        "version": 1,
        "data": raw,
    })
}

fn parse_thread_status(s: &str) -> Option<ThreadStatus> {
    match s {
        "inactive" => Some(ThreadStatus::Inactive),
        "launching" => Some(ThreadStatus::Launching),
        "working" => Some(ThreadStatus::Working),
        "idle" => Some(ThreadStatus::Idle),
        "finished" => Some(ThreadStatus::Finished),
        "needs_approval" => Some(ThreadStatus::NeedsApproval),
        "needs_reply" => Some(ThreadStatus::NeedsReply),
        "error" => Some(ThreadStatus::Error),
        _ => None,
    }
}

fn parse_thread_attention(s: &str) -> Option<ThreadAttention> {
    match s {
        "none" => Some(ThreadAttention::None),
        "working" => Some(ThreadAttention::Working),
        "needs_approval" => Some(ThreadAttention::NeedsApproval),
        "needs_reply" => Some(ThreadAttention::NeedsReply),
        "error" => Some(ThreadAttention::Error),
        _ => None,
    }
}

fn hook_rejection_body(rejection: &HookEventRejection) -> Value {
    let mut body = json!({ "error": rejection.error_code() });
    if let Some(object) = body.as_object_mut() {
        match rejection {
            HookEventRejection::UpgradeRequired {
                supported_protocol,
                min_protocol,
            } => {
                object.insert("supportedProtocol".to_owned(), json!(supported_protocol));
                object.insert("minProtocol".to_owned(), json!(min_protocol));
            }
            HookEventRejection::InvalidEnvelope { issues } => {
                object.insert("issues".to_owned(), json!(issues));
            }
            HookEventRejection::PayloadTooLarge { .. } | HookEventRejection::InvalidJson { .. } => {
            }
        }
    }
    body
}

// ---------------------------------------------------------------------------
// Comprehensive unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests;
