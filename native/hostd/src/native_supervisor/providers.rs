//! Native Rust provider session executors and canonical `RuntimeEvent`
//! adapters for `poracode-hostd` (performance-plan Phases 6.4-6.6).
//!
//! Wires every [`RuntimeLane`] resolved by [`ProviderRuntimeDispatcher`]:
//! - `Acp` (all 10 Class 1 ACP manifests) -> [`AcpClient`] over [`ExecdPipeIo`]
//! - `CodexJsonRpc` -> [`CodexClient`] over [`ExecdPipeIo`]
//! - `OpenCodeHttpSse` -> `opencode serve` under `ExecdClient` pipe custody +
//!   [`OpenCodeClient`]
//! - `MuseMsp` -> [`MuseClient`] over [`ExecdPipeIo`]
//! - `PiJsonl` -> [`PiClient`] over [`ExecdPipeIo`]
//! - `DevinAcp` -> [`DevinClient`] over [`ExecdPipeIo`]
//! - `AntigravityAcp` -> [`AntigravityClient`] over [`ExecdPipeIo`]
//! - `GrokAcp` -> [`GrokClient`] over [`ExecdPipeIo`]
//! - `ClaudeStreamJson` -> [`ClaudeStreamClient`] over [`ExecdPipeIo`] (Decision 9 spike)
//! - `NodeSidecar` -> [`SidecarManager`]

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, Weak, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use poracode_supervisor::acp_client::{
    AcpClient, AcpClientCapabilities, AcpClientError, AcpClientHandler, ClientInfo, ContentBlock,
    EnvVariable, HttpHeader, InitializeResponse, McpServer, PromptResponse, RpcError,
    SessionOpenOutcome, SessionUpdate, SessionUpdateKind,
};
use poracode_supervisor::acp_manifest::AcpProviderManifest;
use poracode_supervisor::antigravity_client::{AntigravityClient, AntigravityLaunchConfig};
use poracode_supervisor::claude_stream_client::{
    CLAUDE_STREAM_PROTOCOL_ARGS, ClaudeContentBlock, ClaudeControlHandler,
    ClaudePermissionDecision, ClaudePermissionRequest, ClaudeStreamClient, ClaudeStreamFrame,
};
use poracode_supervisor::codex_client::{
    CodexClient, CodexClientCapabilities, CodexClientInfo, CodexInput, CodexNotification,
    CodexServerRequestError, CodexServerRequestHandler, CodexThreadResumeParams,
    CodexThreadStartParams, CodexTurnStartParams,
};
use poracode_supervisor::devin_client::{
    DevinClient, DevinClientError, DevinEvent, DevinStartSession, DevinToolCallPhase,
    DevinTurnStatus,
};
use poracode_supervisor::dispatcher::{ProviderRuntimeDispatcher, RuntimeLane, RuntimeLaunchPlan};
use poracode_supervisor::grok_client::{GrokClient, GrokLaunchConfig};
use poracode_supervisor::muse_client::{
    MUSE_CONTRIBUTOR_MODE_ENV, MuseApprovalMode, MuseClient, MuseClientError, MuseDeltaStream,
    MuseEvent, MuseItemPhase, MuseMode, MuseResumeSession, MuseStartSession, MuseToolStatus,
    MuseTurnStatus,
};
use poracode_supervisor::opencode_client::{OpenCodeClient, OpenCodeCreateSession};
use poracode_supervisor::pi_client::{PiAssistantMessageEvent, PiClient, PiClientError, PiEvent};
use poracode_supervisor::sidecar::SidecarWslLocation;
use poracode_supervisor::{OobResponseWaiters, ThreadAttention, ThreadStatus};

use serde_json::{Value, json};
use url::Url;
use uuid::Uuid;

use super::execd_client::{
    ExecdClient, ExecdExecutionHandle, ExecdStartParams, ExecutionCallbacks, StartMode,
};
use super::sidecar_host::{SidecarManager, SidecarSessionSink};
use super::user_mcp::{UserMcpServer, UserMcpTransport};

mod acp_modes;
mod acp_profiles;
mod acp_selection;
mod antigravity_acp;
#[path = "codex_bundled_sidecars.rs"]
mod codex_bundled_sidecars;
mod codex_usage;
mod codex_voice_transcript;
mod commandcode_acp;
mod cursor_sdk;
mod factory_acp;
mod fx_acp;
mod kimi_acp;
#[path = "opencode_mcp.rs"]
mod opencode_mcp;
mod qoder_acp;
use codex_voice_transcript::CodexVoiceTranscript;

pub(crate) mod account_support;
mod acp;
mod acp_content;
mod acp_steering;
mod acp_terminals;
mod acp_usage;
mod canonical_mapper;
mod claude_account;
mod claude_stream;
mod codex;
mod codex_account;
mod codex_voice;
mod deepseek;
mod deepseek_model_providers;
mod devin;
mod devin_steering;
mod fx_account;
mod gemini_account;
mod kimi_account;
mod mcp_config;
mod mcp_delivery;
mod muse;
mod opencode;
mod opencode_account;
mod opencode_children;
mod opencode_context;
mod opencode_goals;
mod opencode_packages;
mod opencode_rows;
mod opencode_subagents;
mod opencode_usage;
mod pi;
mod pi_extensions;
mod pipe_io;
mod request_broker;
mod sidecar_bridge;
mod sidecar_events;
pub(crate) mod skill_support;
mod stdio_handle;
mod terminal;
mod usage;
mod worker;

use acp::*;
use acp_steering::*;
use acp_terminals::*;
use canonical_mapper::*;
use claude_stream::*;
pub(crate) use codex::*;
use codex_voice::*;
use deepseek::*;
use devin::*;
use devin_steering::*;
pub(crate) use mcp_config::*;
pub(crate) use mcp_delivery::unreachable_in_wsl;
use muse::*;
use opencode::*;
use opencode_children::*;
use opencode_context::*;
use opencode_goals::*;
use opencode_rows::*;
use opencode_subagents::*;
use pi::*;
pub use pipe_io::*;
use request_broker::*;
pub(crate) use sidecar_bridge::*;
use stdio_handle::*;
/// How a sidecar SDK signs in with an API key from its environment. Such a
/// runtime also takes the environment of the selected agent instance.
pub(super) struct SidecarAccount {
    pub(super) key_env: &'static str,
    pub(super) aliases: &'static [&'static str],
    /// Agent settings entries that can hold the key; the first filled one wins.
    pub(super) key_settings: &'static [&'static str],
}

impl SidecarAccount {
    pub(super) fn saved_key<'a>(&self, settings: &'a Value) -> Option<&'a str> {
        self.key_settings
            .iter()
            .filter_map(|kind| settings["agentSettings"][kind]["sdkApiKey"].as_str())
            .find(|key| !key.trim().is_empty())
    }

    pub(super) fn profile_key<'a>(&self, env: &'a BTreeMap<String, String>) -> Option<&'a str> {
        std::iter::once(self.key_env)
            .chain(self.aliases.iter().copied())
            .filter_map(|name| env.get(name))
            .map(|value| value.trim())
            .find(|key| !key.is_empty())
    }
}

pub(super) use terminal::grok;

/// An isolated CLI account uses the same home in terminal, chat, and discovery.
pub(super) type CliProfileEnv =
    fn(&std::path::Path, &str, Option<&str>, bool) -> Result<BTreeMap<String, String>, String>;

pub(super) fn cli_profile_env(driver: &str) -> Option<CliProfileEnv> {
    match driver {
        cursor_sdk::PROVIDER => Some(grok::profile_env),
        _ => None,
    }
}

/// A combined provider can route a structured session to a separate SDK driver.
pub(super) fn structured_target(target: &str, config: &Value, resume: Option<&str>) -> String {
    let (driver, suffix) = target.split_at(target.find(':').unwrap_or(target.len()));
    match driver {
        cursor_sdk::PROVIDER if cursor_sdk::use_sdk(config, resume) => {
            format!("{}{suffix}", cursor_sdk::DRIVER)
        }
        _ => target.to_owned(),
    }
}

pub(super) fn restore_sdk_variant(driver: &str, status: &mut Value, previous: &[Value]) {
    if driver == cursor_sdk::PROVIDER {
        cursor_sdk::restore_variant(status, previous);
    }
}

/// Query independent SDK installations only during active native discovery.
pub(super) fn probe_sdk_variant(
    driver: &str,
    status: &mut Value,
    sidecar: &super::sidecar_host::SidecarHostConfig,
    root: &std::path::Path,
    settings: &Value,
    profile: Option<&BTreeMap<String, String>>,
) {
    if driver == cursor_sdk::PROVIDER {
        cursor_sdk::probe(status, sidecar, root, settings, profile);
    }
}

/// Providers whose SDK signs in some other way have no entry.
pub(super) fn sidecar_account(provider: &str) -> Option<&'static SidecarAccount> {
    Some(match provider {
        cursor_sdk::DRIVER => &cursor_sdk::ACCOUNT,
        _ => return None,
    })
}
pub(super) use terminal::{
    Composer, HookCommand, OscStatusFn, SessionIds, SessionScope, SessionStore, TerminalAttach,
    TerminalCompanion, TerminalLaunchRequest, TerminalPreparation, TerminalProvider,
    TerminalSession, TerminalState, is_session_id, terminal_provider,
};
use worker::*;

const DEFAULT_PIPE_BUFFER_BYTES: usize = 16 * 1024 * 1024;
const PIPE_BACKPRESSURE_WAIT: Duration = Duration::from_millis(250);
const OPENCODE_READY_TIMEOUT: Duration = Duration::from_secs(15);
const OPENCODE_PASSWORD_GRACE: Duration = Duration::from_millis(60);
const OPENCODE_SSE_TIMEOUT: Duration = Duration::from_secs(86_400);
const DEFAULT_ACP_TERMINAL_OUTPUT_LIMIT: usize = 512 * 1024;
const MAX_ACP_TERMINALS_PER_SESSION: usize = 32;
const ACP_TERMINAL_WAIT_TIMEOUT: Duration = Duration::from_secs(300);

type WaiterMap = HashMap<String, mpsc::Sender<Value>>;

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Return the 10 built-in Class 1 ACP provider manifests, matching
/// `src/supervisor/agents/acp/providerManifest.ts`.
#[must_use]
pub fn default_class1_acp_manifests() -> Vec<AcpProviderManifest> {
    vec![
        AcpProviderManifest {
            id: "qwen".to_owned(),
            display_name: "Qwen Code".to_owned(),
            binary: "qwen".to_owned(),
            acp_args: vec!["--acp".to_owned()],
            supports_mcp: true,
            supports_steering: false,
            supports_session_resume: true,
            hook_supported: true,
        },
        AcpProviderManifest {
            id: "qoder".to_owned(),
            display_name: "Qoder".to_owned(),
            binary: "qodercli".to_owned(),
            acp_args: vec!["--acp".to_owned()],
            supports_mcp: true,
            supports_steering: false,
            supports_session_resume: true,
            hook_supported: true,
        },
        AcpProviderManifest {
            id: "factory".to_owned(),
            display_name: "Factory Droid".to_owned(),
            binary: "droid".to_owned(),
            acp_args: vec![
                "exec".to_owned(),
                "--output-format".to_owned(),
                "acp".to_owned(),
            ],
            supports_mcp: true,
            supports_steering: true,
            supports_session_resume: true,
            hook_supported: false,
        },
        AcpProviderManifest {
            id: "fx".to_owned(),
            display_name: "fx".to_owned(),
            binary: "fx".to_owned(),
            acp_args: vec!["acp".to_owned()],
            supports_mcp: true,
            supports_steering: true,
            supports_session_resume: true,
            hook_supported: false,
        },
        AcpProviderManifest {
            id: "copilot".to_owned(),
            display_name: "GitHub Copilot".to_owned(),
            binary: "copilot".to_owned(),
            acp_args: vec!["--acp".to_owned(), "--stdio".to_owned()],
            supports_mcp: true,
            supports_steering: false,
            supports_session_resume: true,
            hook_supported: true,
        },
        AcpProviderManifest {
            id: "deepseek".to_owned(),
            display_name: "DeepSeek Harness".to_owned(),
            binary: "dsh".to_owned(),
            acp_args: vec!["acp".to_owned()],
            supports_mcp: true,
            supports_steering: false,
            supports_session_resume: true,
            hook_supported: false,
        },
        AcpProviderManifest {
            id: "commandcode".to_owned(),
            display_name: "Command Code".to_owned(),
            binary: "command-code".to_owned(),
            acp_args: vec!["acp".to_owned()],
            supports_mcp: true,
            supports_steering: false,
            supports_session_resume: true,
            hook_supported: true,
        },
        AcpProviderManifest {
            id: "gemini".to_owned(),
            display_name: "Gemini".to_owned(),
            binary: "gemini".to_owned(),
            acp_args: vec!["--acp".to_owned(), "--skip-trust".to_owned()],
            supports_mcp: true,
            supports_steering: false,
            supports_session_resume: true,
            hook_supported: true,
        },
        AcpProviderManifest {
            id: "kimi".to_owned(),
            display_name: "Kimi Code".to_owned(),
            binary: "kimi".to_owned(),
            acp_args: vec!["acp".to_owned()],
            supports_mcp: true,
            supports_steering: true,
            supports_session_resume: true,
            hook_supported: false,
        },
        AcpProviderManifest {
            id: "acp-generic".to_owned(),
            display_name: "Generic ACP".to_owned(),
            binary: String::new(),
            acp_args: Vec::new(),
            supports_mcp: true,
            supports_steering: false,
            supports_session_resume: false,
            hook_supported: false,
        },
    ]
}

// ---------------------------------------------------------------------------
// Public ProviderExecutor contract
// ---------------------------------------------------------------------------

/// Configuration for opening a structured provider session via [`ProviderExecutor`].
#[derive(Clone)]
pub struct ProviderSessionConfig {
    /// Provider identifier (`qwen`, `codex`, `claude`, `cursor`, `claude:work`, ...).
    pub provider_id: String,
    /// Host thread identifier carried on emitted canonical `RuntimeEvent` values.
    pub thread_id: String,
    /// Host-allocated logical session identifier.
    pub session_id: String,
    /// Pre-resolved dispatcher launch plan when already resolved by caller.
    pub launch_plan: Option<RuntimeLaunchPlan>,
    /// Working directory for the provider session.
    pub cwd: String,
    /// Set by [`ProviderExecutor::open_session`] when the agent process runs
    /// inside a WSL distribution; `cwd` is then its Linux path.
    pub(crate) wsl: Option<super::wsl_launch::WslTarget>,
    /// Optional model identifier.
    pub model: Option<String>,
    /// Optional vendor session/thread id to resume.
    pub resume_session_id: Option<String>,
    /// Optional executable override (required for `acp-generic`, useful for tests).
    pub command_override: Option<String>,
    /// Optional argument vector override replacing default lane/manifest args.
    pub args_override: Option<Vec<String>>,
    /// Extra environment variables merged into the spawned process environment.
    pub env: BTreeMap<String, String>,
    pub(crate) sidecar_profile_env: Option<BTreeMap<String, String>>,
    pub(crate) restricted_mcp: bool,
    /// Optional approval policy (`never`, `on-request`, ...).
    pub approval_mode: Option<String>,
    /// Optional sandbox mode (`read-only`, `workspace-write`, ...).
    pub sandbox_mode: Option<String>,
    /// Optional reasoning effort override.
    pub reasoning_effort: Option<String>,
    /// MCP servers forwarded to ACP sessions when supported.
    pub mcp_servers: Vec<McpServer>,
    pub(crate) user_mcp_servers: Vec<UserMcpServer>,
    /// Additional provider-neutral launch metadata forwarded from the session config.
    pub extra: Value,
    /// Client name advertised during protocol handshakes.
    pub client_name: String,
    /// Client version advertised during protocol handshakes.
    pub client_version: String,
}

impl ProviderSessionConfig {
    /// Create a session config with default client identity.
    #[must_use]
    pub fn new(
        provider_id: impl Into<String>,
        thread_id: impl Into<String>,
        cwd: impl Into<String>,
    ) -> Self {
        Self {
            provider_id: provider_id.into(),
            thread_id: thread_id.into(),
            session_id: Uuid::new_v4().to_string(),
            launch_plan: None,
            cwd: cwd.into(),
            wsl: None,
            model: None,
            resume_session_id: None,
            command_override: None,
            args_override: None,
            env: BTreeMap::new(),
            sidecar_profile_env: None,
            restricted_mcp: false,
            approval_mode: None,
            sandbox_mode: None,
            reasoning_effort: None,
            mcp_servers: Vec::new(),
            user_mcp_servers: Vec::new(),
            extra: Value::Null,
            client_name: "poracode".to_owned(),
            client_version: env!("CARGO_PKG_VERSION").to_owned(),
        }
    }

    /// Set the requested model.
    #[must_use]
    pub fn with_model(mut self, model: impl Into<String>) -> Self {
        self.model = Some(model.into());
        self
    }

    /// Set the vendor session id to resume.
    #[must_use]
    pub fn with_resume_session_id(mut self, session_id: impl Into<String>) -> Self {
        self.resume_session_id = Some(session_id.into());
        self
    }

    /// Override the spawned executable.
    #[must_use]
    pub fn with_command_override(mut self, command: impl Into<String>) -> Self {
        self.command_override = Some(command.into());
        self
    }

    /// Override the spawned CLI arguments.
    #[must_use]
    pub fn with_args_override(mut self, args: Vec<String>) -> Self {
        self.args_override = Some(args);
        self
    }

    /// Insert or replace an environment variable for the spawned process.
    #[must_use]
    pub fn with_env(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.env.insert(key.into(), value.into());
        self
    }

    /// Set the approval policy.
    #[must_use]
    pub fn with_approval_mode(mut self, mode: impl Into<String>) -> Self {
        self.approval_mode = Some(mode.into());
        self
    }

    /// Set the reasoning effort.
    #[must_use]
    pub fn with_reasoning_effort(mut self, effort: impl Into<String>) -> Self {
        self.reasoning_effort = Some(effort.into());
        self
    }

    /// Set MCP servers passed to ACP sessions.
    #[must_use]
    pub fn with_mcp_servers(mut self, servers: Vec<McpServer>) -> Self {
        self.mcp_servers = servers;
        self
    }
}

/// Sink receiving canonical Poracode `RuntimeEvent` JSON objects and
/// session lifecycle transitions from a live provider session.
pub trait ProviderEventSink: Send + Sync {
    /// Deliver one canonical `RuntimeEvent` JSON payload (matching
    /// `src/shared/contracts/runtimeEvent.ts`).
    fn on_runtime_event(&self, event: Value);

    fn on_voice_event(&self, _event: Value) {}

    /// Whether a user message was painted into the running turn since the last
    /// call, so the next text belongs in a new item below it.
    fn take_message_boundary(&self) -> bool {
        false
    }

    /// Notify host session registry when a resumable provider session id is observed.
    fn on_session_ref(&self, _session_ref: &str) {}

    /// Notify host session registry of an explicit status/attention change.
    fn on_status_change(&self, _status: ThreadStatus, _attention: ThreadAttention) {}

    /// Notify host session coordinator when a turn settles (used for follow-up drain).
    fn on_turn_completed(&self, _turn_id: &str, _stop_reason: Option<&str>) {}

    /// Notify host session coordinator when the structured session exits.
    fn on_exit(&self, _code: Option<i32>, _message: Option<&str>) {}
}

/// Control handle to one live provider session opened by [`ProviderExecutor`].
pub trait ProviderSessionHandle: Send + Sync {
    /// Base provider identifier (`qwen`, `codex`, `claude`, ...).
    fn provider_id(&self) -> &str;

    /// Host thread identifier.
    fn thread_id(&self) -> &str;

    /// Vendor session or thread identifier, when available.
    fn session_id(&self) -> Option<String>;

    /// Runtime lane serving this session.
    fn lane(&self) -> RuntimeLane;

    /// Finishes the rows that would otherwise stay open after the session is
    /// gone. Called while the host still accepts its events, before `close`.
    fn settle_open_rows(&self) {}

    /// Enqueue or send a user prompt for `turn_id`.
    fn send_prompt(&self, turn_id: &str, prompt: &str) -> Result<(), String>;

    /// Start a turn with optional per-turn config overrides.
    fn start_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        _config: Option<&Value>,
    ) -> Result<(), String> {
        self.send_prompt(turn_id, prompt)
    }

    fn start_segmented_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
        _segments: Option<&Value>,
    ) -> Result<(), String> {
        self.start_turn(turn_id, prompt, config)
    }

    /// Whether [`Self::steer_turn`] can deliver into a running turn. Callers
    /// paint the message before steering, so this must not be optimistic.
    fn supports_native_steer(&self) -> bool {
        false
    }

    /// Whether an explicit Stop ends the provider process, not only the turn.
    fn stop_retires_session(&self) -> bool {
        false
    }

    /// Deliver a native mid-turn steer when the provider runtime supports it.
    fn steer_turn(
        &self,
        _turn_id: &str,
        _prompt: &str,
        _config: Option<&Value>,
    ) -> Result<(), String> {
        Err("Native mid-turn steer is unsupported.".to_owned())
    }

    fn steer_segmented_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
        _segments: Option<&Value>,
    ) -> Result<(), String> {
        self.steer_turn(turn_id, prompt, config)
    }

    /// Cancel or interrupt the active turn on this session.
    fn cancel(&self) -> Result<(), String>;

    /// Interrupt a specific (or currently active) turn.
    fn interrupt(&self, _turn_id: Option<&str>) -> Result<(), String> {
        self.cancel()
    }

    /// Resolve a pending server-initiated request opened via `request.opened`.
    fn respond_server_request(&self, request_id: &str, response: Value) -> Result<(), String>;

    /// Capture a provider-native revert anchor covering `num_turns` turns.
    fn create_revert_anchor(&self, _num_turns: u64) -> Result<Option<Value>, String> {
        Ok(None)
    }

    /// Restore conversation state to a previously captured revert anchor.
    fn restore_revert_anchor(&self, _anchor: &Value) -> Result<(), String> {
        Err("This provider does not support revert anchors.".to_owned())
    }

    /// Roll back conversation history by `num_turns` turns.
    fn rollback(&self, _num_turns: u64) -> Result<(), String> {
        Err("This provider does not support conversation rollback.".to_owned())
    }

    /// Advertised session-level actions (`listThreadSessionActions`).
    fn session_actions(&self) -> Vec<Value> {
        Vec::new()
    }

    /// Apply the current MCP configuration before submitting this prompt.
    fn start_mcp_turn(
        &self,
        _turn_id: &str,
        _prompt: &str,
        _config: &Value,
        _servers: &[UserMcpServer],
        _builtins: &[McpServer],
        _segments: Option<&Value>,
    ) -> Result<(), String> {
        Err("This provider does not support live MCP updates.".to_owned())
    }

    /// Control a provider-native goal when this session supports it.
    fn control_goal(&self, _action: &str, _objective: Option<&str>) -> Option<Result<(), String>> {
        None
    }

    /// Invoke a provider session action (`invokeThreadSessionAction`).
    fn invoke_session_action(&self, action_id: &str, _payload: &Value) -> Result<Value, String> {
        Err(format!("Unknown session action: {action_id}"))
    }

    /// Close the session and terminate its underlying process/lease. Idempotent.
    fn close(&self) -> Result<(), String>;
}

type ActiveProviderSession = (String, Weak<dyn ProviderSessionHandle>);

/// Unified native executor bridging [`ProviderRuntimeDispatcher`],
/// [`ExecdClient`], and [`SidecarManager`] across all 10 [`RuntimeLane`]s.
pub struct ProviderExecutor {
    execd: Arc<ExecdClient>,
    sidecar: Arc<SidecarManager>,
    dispatcher: Arc<ProviderRuntimeDispatcher>,
    active_sessions: Mutex<Vec<ActiveProviderSession>>,
    disposed: AtomicBool,
}

impl ProviderExecutor {
    /// Construct a new [`ProviderExecutor`].
    pub fn new(
        execd: Arc<ExecdClient>,
        sidecar: Arc<SidecarManager>,
        dispatcher: Arc<ProviderRuntimeDispatcher>,
    ) -> Self {
        Self {
            execd,
            sidecar,
            dispatcher,
            active_sessions: Mutex::new(Vec::new()),
            disposed: AtomicBool::new(false),
        }
    }

    /// Borrow the underlying [`ExecdClient`].
    #[must_use]
    pub fn execd(&self) -> &Arc<ExecdClient> {
        &self.execd
    }

    /// Borrow the underlying [`SidecarManager`].
    #[must_use]
    pub fn sidecar(&self) -> &Arc<SidecarManager> {
        &self.sidecar
    }

    /// Borrow the underlying [`ProviderRuntimeDispatcher`].
    #[must_use]
    pub fn dispatcher(&self) -> &Arc<ProviderRuntimeDispatcher> {
        &self.dispatcher
    }

    /// Open a live structured provider session routed through the dispatcher.
    pub fn open_session(
        &self,
        mut config: ProviderSessionConfig,
        sink: Arc<dyn ProviderEventSink>,
    ) -> Result<Arc<dyn ProviderSessionHandle>, String> {
        if self.disposed.load(Ordering::Acquire) {
            return Err("ProviderExecutor has been shut down".to_owned());
        }
        if config.thread_id.trim().is_empty() {
            return Err("thread_id must not be empty".to_owned());
        }
        if config.cwd.trim().is_empty() {
            return Err("cwd must not be empty".to_owned());
        }

        let plan = self
            .dispatcher
            .resolve(&config.provider_id)
            .map_err(|err| err.to_string())?;

        let host_cwd = config.cwd.clone();
        // The sidecar places its own agent processes.
        if plan.lane != RuntimeLane::NodeSidecar {
            config.wsl = super::wsl_launch::WslTarget::select(
                &config.extra["projectLocation"],
                &config.extra["config"],
                &config.cwd,
            )?;
            if let Some(target) = &config.wsl {
                config.cwd.clone_from(&target.cwd);
            }
        }

        let handle: Arc<dyn ProviderSessionHandle> = match plan.lane {
            RuntimeLane::Acp => {
                let manifest = plan
                    .manifest
                    .ok_or_else(|| format!("missing ACP manifest for {}", plan.provider_id))?;
                open_acp_session(&self.execd, plan.lane, Some(&manifest), &config, sink)?
            }
            RuntimeLane::AntigravityAcp => {
                open_acp_session(&self.execd, plan.lane, None, &config, sink)?
            }
            RuntimeLane::GrokAcp => open_acp_session(&self.execd, plan.lane, None, &config, sink)?,
            RuntimeLane::DevinAcp => open_devin_session(&self.execd, &config, sink)?,
            RuntimeLane::CodexJsonRpc => open_codex_session(&self.execd, &config, sink)?,
            RuntimeLane::OpenCodeHttpSse => open_opencode_session(&self.execd, &config, sink)?,
            RuntimeLane::MuseMsp => open_muse_session(&self.execd, &config, sink)?,
            RuntimeLane::PiJsonl => open_pi_session(&self.execd, &config, sink)?,
            RuntimeLane::ClaudeStreamJson => {
                open_claude_stream_session(&self.execd, &config, sink)?
            }
            RuntimeLane::NodeSidecar => open_sidecar_session(&self.sidecar, &config, sink)?,
        };

        let mut sessions = lock_unpoisoned(&self.active_sessions);
        sessions.retain(|(_, weak)| weak.strong_count() > 0);
        sessions.push((host_cwd, Arc::downgrade(&handle)));
        Ok(handle)
    }

    /// Run a single prompt to completion, returning the assistant text output.
    pub fn run_one_shot(
        &self,
        provider_id: &str,
        cwd: &str,
        selection: (Option<&str>, Option<&str>),
        prompt: &str,
        cancel_flag: Arc<AtomicBool>,
        timeout: Duration,
    ) -> Result<String, String> {
        if self.disposed.load(Ordering::Acquire) {
            return Err("ProviderExecutor has been shut down".to_owned());
        }
        if cancel_flag.load(Ordering::Acquire) {
            return Err("one-shot prompt cancelled before start".to_owned());
        }

        let mut config =
            ProviderSessionConfig::new(provider_id, format!("oneshot-{}", Uuid::new_v4()), cwd);
        if let Some(m) = selection.0 {
            config = config.with_model(m);
        }
        if provider_id.split(':').next() == Some("codex")
            && let Some(effort) = selection.1
        {
            config = config.with_reasoning_effort(effort);
        }

        let sink = OneShotSink::new();
        let session = self.open_session(config, sink.clone())?;
        sink.attach_session(Arc::clone(&session));

        let turn_id = format!("turn-{}", Uuid::new_v4());
        if let Err(err) = session.send_prompt(&turn_id, prompt) {
            let _ = session.close();
            return Err(err);
        }

        let deadline = Instant::now() + timeout;
        let mut cancel_sent = false;
        let outcome = {
            let mut guard = lock_unpoisoned(&sink.state);
            loop {
                if guard.completed_state.is_some() || guard.exited {
                    break Ok(());
                }
                if cancel_flag.load(Ordering::Acquire) && !cancel_sent {
                    cancel_sent = true;
                    drop(guard);
                    let _ = session.cancel();
                    guard = lock_unpoisoned(&sink.state);
                    continue;
                }
                let now = Instant::now();
                if now >= deadline {
                    break Err(format!(
                        "one-shot prompt timed out after {}ms",
                        timeout.as_millis()
                    ));
                }
                let wait_dur = deadline
                    .saturating_duration_since(now)
                    .min(Duration::from_millis(50));
                let (next, _) = sink
                    .cv
                    .wait_timeout(guard, wait_dur)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                guard = next;
            }
        };

        let _ = session.close();
        outcome?;
        if cancel_flag.load(Ordering::Acquire) {
            return Err("one-shot prompt cancelled".to_owned());
        }

        sink.take_result()
    }

    // One-shot requests and subagents can outlive their parent thread.
    pub(super) fn close_worktree_providers(&self, path: &str) -> Result<(), String> {
        let handles: Vec<_> = lock_unpoisoned(&self.active_sessions)
            .iter()
            .filter(|(cwd, _)| super::git_workspace::worktree_contains(path, cwd))
            .filter_map(|(_, handle)| handle.upgrade())
            .collect();
        let mut result = Ok(());
        for handle in handles {
            result = result.and(handle.close());
        }
        result
    }

    /// Close all active provider sessions and cleanly shut down the sidecar.
    /// Idempotent.
    pub fn clean_shutdown(&self) {
        if self.disposed.swap(true, Ordering::AcqRel) {
            return;
        }
        let handles: Vec<Arc<dyn ProviderSessionHandle>> = {
            let mut guard = lock_unpoisoned(&self.active_sessions);
            guard.drain(..).filter_map(|(_, w)| w.upgrade()).collect()
        };
        for handle in handles {
            let _ = handle.close();
        }
        self.sidecar.clean_shutdown();
    }
}

impl Drop for ProviderExecutor {
    fn drop(&mut self) {
        let handles: Vec<Arc<dyn ProviderSessionHandle>> = {
            let mut guard = lock_unpoisoned(&self.active_sessions);
            guard.drain(..).filter_map(|(_, w)| w.upgrade()).collect()
        };
        for handle in handles {
            let _ = handle.close();
        }
    }
}

#[derive(Default)]
struct OneShotState {
    text: String,
    /// Sub-agent items; their text is not part of the answer.
    child_items: HashSet<String>,
    completed_state: Option<String>,
    error: Option<String>,
    exited: bool,
}

struct OneShotSink {
    state: Mutex<OneShotState>,
    cv: Condvar,
    session: Mutex<Option<Weak<dyn ProviderSessionHandle>>>,
}

impl OneShotSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(OneShotState::default()),
            cv: Condvar::new(),
            session: Mutex::new(None),
        })
    }

    fn attach_session(&self, session: Arc<dyn ProviderSessionHandle>) {
        *lock_unpoisoned(&self.session) = Some(Arc::downgrade(&session));
    }

    fn take_result(&self) -> Result<String, String> {
        let mut state = lock_unpoisoned(&self.state);
        if (state.completed_state.as_deref() == Some("failed") || state.text.is_empty())
            && let Some(error) = &state.error
        {
            return Err(error.clone());
        }
        Ok(std::mem::take(&mut state.text))
    }
}

impl ProviderEventSink for OneShotSink {
    fn on_runtime_event(&self, event: Value) {
        let Some(kind) = event.get("type").and_then(Value::as_str) else {
            return;
        };
        match kind {
            "item.started" if event.get("parentItemId").is_some() => {
                if let Some(id) = event.get("itemId").and_then(Value::as_str) {
                    lock_unpoisoned(&self.state)
                        .child_items
                        .insert(id.to_owned());
                }
            }
            "content.delta" => {
                if event.get("stream").and_then(Value::as_str) == Some("assistant_text")
                    && let Some(delta) = event.get("delta").and_then(Value::as_str)
                {
                    let replace = event
                        .get("replace")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let mut guard = lock_unpoisoned(&self.state);
                    if event["itemId"]
                        .as_str()
                        .is_some_and(|id| guard.child_items.contains(id))
                    {
                        return;
                    }
                    if replace {
                        guard.text.clear();
                    }
                    guard.text.push_str(delta);
                }
            }
            "turn.completed" => {
                let state_str = event
                    .get("state")
                    .and_then(Value::as_str)
                    .unwrap_or("completed")
                    .to_owned();
                let mut guard = lock_unpoisoned(&self.state);
                guard.completed_state = Some(state_str);
                self.cv.notify_all();
            }
            "error" => {
                if let Some(msg) = event.get("message").and_then(Value::as_str) {
                    let mut guard = lock_unpoisoned(&self.state);
                    guard.error = Some(msg.to_owned());
                    self.cv.notify_all();
                }
            }
            "session.exited" => {
                let mut guard = lock_unpoisoned(&self.state);
                guard.exited = true;
                self.cv.notify_all();
            }
            "request.opened" => {
                if let Some(req_id) = event.get("requestId").and_then(Value::as_str)
                    && let Some(session) = lock_unpoisoned(&self.session)
                        .as_ref()
                        .and_then(Weak::upgrade)
                {
                    let _ = session.respond_server_request(
                        req_id,
                        json!({ "optionId": "deny", "cancelled": true }),
                    );
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod codex_voice_tests {
    use super::codex_voice_start_params;
    use serde_json::json;

    #[test]
    fn start_uses_v3_webrtc_and_connection_identity() {
        assert_eq!(
            codex_voice_start_params("thread", "connection", "synthetic offer"),
            json!({
                "threadId":"thread", "realtimeSessionId":"connection", "version":"v3",
                "outputModality":"audio", "transport":{"type":"webrtc", "sdp":"synthetic offer"}
            })
        );
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests;
