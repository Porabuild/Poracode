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

use super::hook_plugins::HookFile;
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
    DroppedSessionCheck, EnvVariable, Extension, HttpHeader, InitializeResponse, McpServer,
    PromptResponse, RpcError, SessionOpenOutcome, SessionUpdate, SessionUpdateKind,
    parse_session_update,
};
use poracode_supervisor::acp_manifest::AcpProviderManifest;
use poracode_supervisor::antigravity_client::{
    AntigravityClient, AntigravityClientError, AntigravityLaunchConfig,
};
use poracode_supervisor::claude_stream_client::{
    CLAUDE_STREAM_PROTOCOL_ARGS, ClaudeContentBlock, ClaudeControlHandler,
    ClaudePermissionDecision, ClaudePermissionRequest, ClaudeStreamClient, ClaudeStreamFrame,
};
use poracode_supervisor::codex_client::{
    CodexClient, CodexClientCapabilities, CodexClientInfo, CodexInput, CodexNotification,
    CodexServerRequestError, CodexServerRequestHandler, CodexThreadResumeParams,
    CodexThreadStartParams, CodexTurnStartParams, server_reply,
};
use poracode_supervisor::devin_client::{
    DevinClient, DevinClientError, DevinEvent, DevinRequestHandler, DevinStartSession,
    DevinToolCallPhase, DevinTurnStatus,
};
use poracode_supervisor::dispatcher::{ProviderRuntimeDispatcher, RuntimeLane, RuntimeLaunchPlan};
use poracode_supervisor::grok_client::{GrokClient, GrokClientError};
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

mod acp_local_images;
mod acp_modes;
mod acp_profiles;
mod acp_selection;
mod antigravity_acp;
mod antigravity_acp_shape;
mod antigravity_background;
mod antigravity_child_rows;
mod antigravity_dock;
mod antigravity_native_mcp;
mod antigravity_reader;
mod antigravity_reply_errors;
mod antigravity_subagents;
mod antigravity_task_reports;
mod antigravity_transcript;
mod antigravity_turn_hold;
#[path = "codex_bundled_sidecars.rs"]
mod codex_bundled_sidecars;
pub(crate) use codex_bundled_sidecars::{browser_skill_args, override_args, overrides_in};
mod codex_usage;
mod codex_voice_transcript;
mod commandcode_acp;
mod copilot_acp;
mod cursor_sdk;
mod factory_acp;
mod factory_transcripts;
mod fx_acp;
mod fx_acp_shape;
mod gemini_acp;
mod gemini_acp_shape;
mod kimi_acp;
mod kimi_background;
#[path = "opencode_mcp.rs"]
mod opencode_mcp;
mod qoder_acp;
mod qwen_acp;
mod workspace_attachments;
use codex_voice_transcript::CodexVoiceTranscript;

pub(crate) mod account_support;
mod acp;
mod acp_activity;
mod acp_config_options;
mod acp_config_sync;
mod acp_content;
mod acp_errors;
mod acp_meta_tools;
mod acp_paths;
mod acp_permissions;
mod acp_questions;
mod acp_recovery;
mod acp_steering;
mod acp_sub_agents;
mod acp_terminals;
mod acp_tool_calls;
mod acp_usage;
mod canonical_mapper;
pub(crate) mod child_access;
mod claude_account;
mod claude_import;
mod claude_sidecar;
mod claude_stream;
mod codex;
mod codex_account;
mod codex_import;
mod codex_items;
mod codex_launch;
mod codex_plugins;
mod codex_requests;
mod codex_revert;
mod codex_sub_agents;
mod codex_terminals;
mod codex_voice;
mod deepseek;
mod deepseek_acp_shape;
mod deepseek_model_providers;
mod devin;
mod devin_acp_shape;
mod devin_diagnostics;
mod devin_profile;
mod devin_steering;
mod devin_view;
mod fx_account;
mod fx_native_mcp;
mod gemini_account;
mod gemini_import;
mod gemini_profile;
pub(crate) mod grok_acp;
mod grok_acp_shape;
mod grok_native_mcp;
pub(crate) mod grok_profile;
mod grok_selection;
mod kimi_account;
mod kimi_native_mcp;
mod kimi_trust;
mod line_diff;
mod mcp_config;
mod mcp_delivery;
mod muse;
mod muse_child_rows;
mod muse_commands;
mod muse_items;
mod muse_native_mcp;
mod muse_requests;
mod muse_subagent_log;
mod muse_subagent_monitor;
mod muse_subagents;
pub(crate) mod native_mcp_support;
pub(crate) mod one_shot;
mod opencode;
mod opencode_account;
mod opencode_children;
pub(crate) mod opencode_commands;
mod opencode_context;
mod opencode_goals;
mod opencode_jobs;
mod opencode_native_plugins;
mod opencode_packages;
mod opencode_profile;
mod opencode_rows;
mod opencode_stream;
mod opencode_subagents;
mod opencode_tools;
mod opencode_usage;
mod pi;
mod pi_dialogs;
mod pi_extensions;
mod pi_tools;
mod pipe_io;
pub(crate) mod profile_launch;
mod qwen_acp_shape;
mod qwen_acp_tasks;
mod relaunch;
mod request_broker;
pub(crate) mod runtime_selection;
mod sdk_runtime;
mod session_follow;
pub(crate) mod session_import;
mod sidecar_bridge;
mod sidecar_events;
pub(crate) mod skill_support;
mod stdio_handle;
mod terminal;
mod usage;
mod worker;

use acp::*;
use acp_paths::*;
use acp_steering::*;
use acp_terminals::*;
use canonical_mapper::*;
use claude_stream::*;
pub(crate) use codex::*;
use codex_items::{
    CodexItemState, answer_reply_form, codex_advisory, codex_command_output, codex_compaction,
    codex_diff_summary, codex_image_preview, codex_reply_form, complete_codex_turn,
    finish_stopped_command, note_reply_form,
};
pub(crate) use codex_launch::*;
use codex_requests::CodexRequests;
use codex_revert::*;
use codex_sub_agents::CodexSubAgents;
use codex_terminals::terminate_codex_terminals;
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
use opencode_tools::*;
use pi::*;
pub use pipe_io::*;
use request_broker::*;
pub(crate) use sdk_runtime::{sidecar_provider_id, structured_session_plan};
pub(crate) use sidecar_bridge::*;
use stdio_handle::*;
pub(crate) use worker::launch_cli_version;
/// How a sidecar SDK signs in with an API key from its environment.
pub(super) struct SidecarAccount {
    pub(super) key_env: &'static str,
    pub(super) aliases: &'static [&'static str],
    /// Agent settings entries that can hold the key; the first filled one wins.
    pub(super) key_settings: &'static [&'static str],
}

impl SidecarAccount {
    /// The settings of a sidecar that takes no host environment, carrying the
    /// key that `env` holds. `None` when `env` holds anything else.
    pub(super) fn key_as_settings(
        &self,
        env: &BTreeMap<String, String>,
        settings: Option<&Value>,
    ) -> Option<Value> {
        let key = env.get(self.key_env).filter(|_| env.len() == 1)?;
        let mut settings = settings
            .filter(|value| value.is_object())
            .cloned()
            .unwrap_or_else(|| serde_json::json!({}));
        settings["sdkApiKey"] = Value::String(key.clone());
        Some(settings)
    }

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

/// What a provider's SDK sidecar can do beyond the shared lane. Each provider
/// declares its own, and one that declares nothing gets none of it.
pub(super) struct SidecarSupport {
    /// The SDK sends a PDF's content to the model as it does an image's, so the
    /// host reads one that the agent cannot open by its path.
    pub(super) documents: bool,
    /// The SDK can be given MCP servers when it runs inside a distribution.
    pub(super) wsl_mcp: bool,
    /// The SDK's running turn can be handed text without being steered.
    pub(super) context_steers: bool,
    /// Built-in slash commands this SDK handles directly (with or without
    /// trailing arguments), even before an advertised command list arrives.
    pub(super) slash_commands: &'static [&'static str],
    /// Built-in slash commands that this SDK intercepts only when sent bare
    /// (with no trailing arguments, e.g. Cursor's `/summarize`).
    pub(super) bare_slash_commands: &'static [&'static str],
}

pub(super) fn sidecar_support(provider: &str) -> &'static SidecarSupport {
    match provider {
        claude_sidecar::PROVIDER => &claude_sidecar::SUPPORT,
        cursor_sdk::DRIVER => &cursor_sdk::SUPPORT,
        _ => &SidecarSupport {
            documents: false,
            wsl_mcp: false,
            context_steers: false,
            slash_commands: &[],
            bare_slash_commands: &[],
        },
    }
}

/// The environment that detection reads a profile's own account with, for
/// agents that keep one per profile.
pub(super) type ProfileProbeEnv =
    fn(&std::path::Path, &str) -> Result<BTreeMap<String, String>, String>;

pub(super) fn profile_probe_env(driver: &str) -> Option<ProfileProbeEnv> {
    match driver {
        "grok" => Some(grok_profile::probe_env),
        _ => None,
    }
}

/// Keeps what the last discovery learned of an SDK installation.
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
/// Lines an edit tool's input adds and removes, for a transcript's tool row.
pub(super) fn edit_line_counts(input: &serde_json::Value) -> Option<(u64, u64)> {
    acp_tool_calls::diff_counts(input)
}
/// Every hooks file in the user's home that this app has written into, by
/// provider.
pub(super) fn hook_files() -> impl Iterator<Item = (&'static str, &'static HookFile)> {
    let cursor = (cursor_sdk::DRIVER, &cursor_sdk::LEFTOVER_HOOKS);
    terminal::HOOK_FILES.into_iter().chain([cursor])
}
pub(super) use terminal::{
    Composer, Distro, HookCommand, OscStatusFn, ScreenConfigFn, SessionIds, SessionScope,
    SessionStore, TerminalAttach, TerminalCompanion, TerminalLaunchRequest, TerminalPreparation,
    TerminalProvider, TerminalSession, TerminalState, TerminalStatus, WslMcp, is_project_directory,
    is_session_id, terminal_provider,
};
use worker::*;

const DEFAULT_PIPE_BUFFER_BYTES: usize = 16 * 1024 * 1024;
const PIPE_BACKPRESSURE_WAIT: Duration = Duration::from_millis(250);
const OPENCODE_READY_TIMEOUT: Duration = Duration::from_secs(15);
// The server sends a keepalive every 15 s; two missed ones mean a dead stream.
const OPENCODE_SSE_TIMEOUT: Duration = Duration::from_secs(45);
const DEFAULT_ACP_TERMINAL_OUTPUT_LIMIT: usize = 512 * 1024;
const MAX_ACP_TERMINALS_PER_SESSION: usize = 32;

type WaiterMap = HashMap<String, mpsc::Sender<Value>>;

/// Name the executable a structured session runs when neither the request nor
/// a profile chose one.
fn resolve_command(
    config: &mut ProviderSessionConfig,
    manifest_binary: Option<&str>,
) -> Result<(), String> {
    let chosen = config
        .command_override
        .as_deref()
        .or(manifest_binary)
        .filter(|command| !command.trim().is_empty())
        .or_else(|| {
            super::detection_usage::find_detection_spec(&config.provider_id)
                .and_then(|spec| spec.binaries.first().copied())
        });
    if let Some(command) = chosen {
        let command = super::detection::providers::launch_command(
            &config.provider_id,
            command,
            config.wsl.as_ref(),
        )?;
        config.command_override = Some(command);
    }
    Ok(())
}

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

/// `agentSettings.<provider>` as the host holds them now. A process that fixed
/// a choice at launch asks again before it takes another turn.
pub(crate) type LiveAgentSettings = Arc<dyn Fn() -> Value + Send + Sync>;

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
    /// Arguments that select the provider profile, ahead of the runtime's own.
    pub args_prefix: Vec<String>,
    /// Profile arguments that follow the runtime's own.
    pub args_suffix: Vec<String>,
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
    /// `None` without host settings: `extra["agentSettings"]` then stands.
    pub(crate) live_agent_settings: Option<LiveAgentSettings>,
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
            args_prefix: Vec::new(),
            args_suffix: Vec::new(),
            env: BTreeMap::new(),
            sidecar_profile_env: None,
            restricted_mcp: false,
            approval_mode: None,
            sandbox_mode: None,
            reasoning_effort: None,
            mcp_servers: Vec::new(),
            user_mcp_servers: Vec::new(),
            live_agent_settings: None,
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

    /// The session controls the live agent advertises.
    fn on_session_config_options(&self, _options: Value) {}

    /// The slash commands the live agent advertises.
    fn on_slash_commands(&self, _commands: Value) {}

    /// The agent changed its own settings; `change` edits the thread config.
    fn update_config(&self, _change: &mut dyn FnMut(&mut serde_json::Map<String, Value>)) {}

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

    /// Set when the host reads some of a turn's attachments itself and sends
    /// their content, even to an agent in a distribution: whether it reads this
    /// one. `None` when the agent opens every file.
    fn host_read_attachments(&self) -> Option<fn(&Value) -> bool> {
        None
    }

    /// Asked with the user's prompt before the host puts context (history,
    /// instructions, saved notes) in front of it for `turn_id`. `false` leaves
    /// the prompt as it is, for one the session runs as a command of its own. A
    /// session that records the prompt apart from what the model reads keeps
    /// `prompt` for that turn here.
    fn accepts_turn_context(&self, _turn_id: &str, _prompt: &str) -> bool {
        true
    }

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

    /// Whether these thread settings differ from ones fixed when the agent
    /// process was launched. A running turn cannot take them; the next turn
    /// starts the process again and resumes the conversation.
    fn needs_relaunch(&self, _config: &Value) -> bool {
        false
    }

    /// Whether [`Self::steer_turn`] can deliver into a running turn. Callers
    /// paint the message before steering, so this must not be optimistic.
    fn supports_native_steer(&self) -> bool {
        false
    }

    /// Whether the reply to a steer always opens a message of its own. The one
    /// being written then goes on above the steer instead of below it.
    fn steer_keeps_message(&self) -> bool {
        false
    }

    /// Whether the session reports when it has settled. A clean turn end can
    /// leave background work that the thread is still waiting for.
    fn reports_settled_status(&self) -> bool {
        false
    }

    /// Whether an explicit Stop ends the provider process, not only the turn.
    fn stop_retires_session(&self) -> bool {
        false
    }

    /// Close a session that an explicit Stop retires. `unconfirmed` is told
    /// about work that could not be confirmed stopped, possibly later.
    fn close_stopped(&self, _unconfirmed: Box<dyn FnOnce(String) + Send>) -> Result<(), String> {
        self.close()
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

    /// Whether a running turn can be handed text without being steered.
    fn takes_turn_context(&self) -> bool {
        false
    }

    /// Hand the running turn `text`. Blocks until the model has it.
    fn add_turn_context(&self, _text: &str) -> Result<(), String> {
        Err("Mid-turn context is unsupported.".to_owned())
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
    /// Directory and cancel flag of each utility run in flight.
    one_shots: Mutex<Vec<(String, Weak<AtomicBool>)>>,
    /// The editor's diagnostics, for the agents that ask the host for them.
    diagnostics: Option<super::lsp::diagnostics::Source>,
    launch_guard: super::launch_guard::LaunchGuard,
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
            one_shots: Mutex::new(Vec::new()),
            diagnostics: None,
            launch_guard: super::launch_guard::LaunchGuard::default(),
            disposed: AtomicBool::new(false),
        }
    }

    /// Refuse agent processes as `guard` says.
    #[must_use]
    pub(crate) fn with_launch_guard(mut self, guard: super::launch_guard::LaunchGuard) -> Self {
        self.launch_guard = guard;
        self
    }

    pub(crate) fn launch_guard(&self) -> super::launch_guard::LaunchGuard {
        self.launch_guard
    }

    /// Serve sessions' diagnostics requests from `source`.
    #[must_use]
    pub(crate) fn with_diagnostics(mut self, source: super::lsp::diagnostics::Source) -> Self {
        self.diagnostics = Some(source);
        self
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
        self.launch_guard.check("thread-structured")?;

        let plan = self
            .dispatcher
            .resolve(&config.provider_id)
            .map_err(|err| err.to_string())?;
        let plan = structured_session_plan(
            plan,
            config.extra["config"]["runtimeVariant"].as_str(),
            config.resume_session_id.as_deref(),
        );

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

        if plan.lane != RuntimeLane::NodeSidecar {
            resolve_command(
                &mut config,
                plan.manifest.as_ref().map(|m| m.binary.as_str()),
            )?;
            // A distribution has its own login shell.
            if config.wsl.is_none() {
                super::detection::binary::project_env::apply_under(&mut config.env, &config.cwd);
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
            RuntimeLane::DevinAcp => {
                open_devin_session(&self.execd, &config, self.diagnostics.clone(), sink)?
            }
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

    /// Run one utility prompt and return the agent's answer.
    pub(crate) fn run_one_shot(
        &self,
        request: &one_shot::OneShotRequest,
        cancel_flag: Arc<AtomicBool>,
        timeout: Duration,
    ) -> Result<String, String> {
        if self.disposed.load(Ordering::Acquire) {
            return Err("ProviderExecutor has been shut down".to_owned());
        }
        if cancel_flag.load(Ordering::Acquire) {
            return Err("one-shot prompt cancelled before start".to_owned());
        }
        self.launch_guard.check("one-shot")?;
        let plan = self
            .dispatcher
            .resolve(&request.kind)
            .map_err(|err| err.to_string())?;
        let binary = plan
            .manifest
            .map(|manifest| manifest.binary)
            .filter(|binary| !binary.is_empty())
            .or_else(|| {
                super::detection_usage::find_detection_spec(&request.kind)
                    .and_then(|spec| spec.binaries.first().copied())
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| request.kind.clone());
        {
            let mut runs = lock_unpoisoned(&self.one_shots);
            runs.retain(|(_, flag)| flag.strong_count() > 0);
            runs.push((request.cwd.clone(), Arc::downgrade(&cancel_flag)));
        }
        one_shot::run(&self.execd, request, &binary, &cancel_flag, timeout)
    }

    fn cancel_one_shots(&self, matches: impl Fn(&str) -> bool) {
        for (cwd, flag) in lock_unpoisoned(&self.one_shots).iter() {
            if matches(cwd)
                && let Some(flag) = flag.upgrade()
            {
                flag.store(true, Ordering::Release);
            }
        }
    }

    // One-shot requests and subagents can outlive their parent thread.
    pub(super) fn close_worktree_providers(&self, path: &str) -> Result<(), String> {
        self.cancel_one_shots(|cwd| super::git_workspace::worktree_contains(path, cwd));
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
        self.cancel_one_shots(|_| true);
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
