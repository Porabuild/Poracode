//! On-demand Node sidecar contract (performance-plan Phase 6.6).
//!
//! Class 3 providers (`cursor` and `claude`) run in one Node sidecar that is
//! started only when a Class 3 thread launches and exits once it is idle, so a
//! host that serves no Class 3 thread keeps zero Node processes alive.
//!
//! This module is that contract's Rust half, and it uses only `serde`,
//! `serde_json`, and `std`:
//!
//! - [`SidecarPolicy`] bounds how long an idle sidecar may stay resident and
//!   how many sessions one process may serve.
//! - [`SidecarRequest`] and [`SidecarEvent`] are the newline-delimited JSON
//!   frames exchanged with the sidecar. Requests carry `hello`,
//!   `start_session`, `send_prompt`, `cancel`, and `shutdown`; events stream
//!   `hello`, `session_started`, `runtime_event`, `session_status`,
//!   `turn_completed`, and `error`.
//! - [`SidecarLifecycle`] is the state machine that enforces the ordering and
//!   decides when an idle process is reaped.
//!
//! The wire types are provider-neutral: the sidecar selects its SDK worker
//! from the opaque `provider_id` a request carries, and this module names no
//! provider.

use std::collections::BTreeMap;
use std::fmt;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Version of the request/event contract in this module; keep equal to the
/// TypeScript `SIDECAR_PROTOCOL_VERSION`. Version 6 adds the provider's saved
/// agent settings to `start_session`, `invoke_session_action`, the `thinking`
/// and `workflows` prompt settings, and `session_status.slashCommands`; a
/// version 5 sidecar would start the session with defaults and refuse or omit
/// the rest.
pub const SIDECAR_PROTOCOL_VERSION: u32 = 6;

/// A validated WSL location for a provider launched inside a distribution.
#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarWslLocation {
    pub distro: String,
    pub linux_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_path: Option<String>,
}

/// How long a running sidecar with no sessions may stay resident by default.
pub const DEFAULT_IDLE_TIMEOUT_MS: u64 = 60_000;

/// How many sessions one sidecar process serves by default. Every open chat
/// thread holds one, idle or not, so this only guards against a runaway and
/// sits far above realistic use.
pub const DEFAULT_MAX_CONCURRENT_SESSIONS: usize = 256;

/// Residency limits for the on-demand Node sidecar.
///
/// The idle timeout is what turns "started on demand" into "no Node process
/// at idle": once the last session ends, [`SidecarLifecycle::should_reap_idle`]
/// reports the process for shutdown after this long. The concurrency limit
/// bounds how many SDK workers one process may host before the supervisor
/// refuses another launch instead of growing without bound.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SidecarPolicy {
    /// Milliseconds a running sidecar may stay alive with zero sessions.
    pub idle_timeout_ms: u64,
    /// Maximum sessions one sidecar process may serve at once.
    pub max_concurrent_sessions: usize,
}

impl SidecarPolicy {
    /// Build a policy from explicit limits.
    ///
    /// A zero idle timeout reaps the sidecar as soon as its last session ends.
    /// A zero session limit makes the sidecar unable to accept a session.
    #[must_use]
    pub const fn new(idle_timeout_ms: u64, max_concurrent_sessions: usize) -> Self {
        Self {
            idle_timeout_ms,
            max_concurrent_sessions,
        }
    }
}

impl Default for SidecarPolicy {
    fn default() -> Self {
        Self::new(DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_MAX_CONCURRENT_SESSIONS)
    }
}

/// A request from the host to the sidecar, encoded as one NDJSON line.
///
/// The `type` tag is snake_case and payload fields are camelCase, matching the
/// host's other JSON wire contracts. Unknown fields are ignored so a newer
/// sidecar can add data without breaking an older host.
#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum SidecarRequest {
    /// First frame after the sidecar process starts.
    Hello {
        /// Contract version the host speaks; compared against
        /// [`SIDECAR_PROTOCOL_VERSION`].
        protocol_version: u32,
        /// Host application version, for diagnostics.
        client_version: String,
    },
    /// Start one provider session in the sidecar.
    StartSession {
        /// Host-assigned session id, unique within the sidecar.
        session_id: String,
        /// Thread the session serves.
        thread_id: String,
        /// Opaque provider id (`cursor`, `claude`, ...); the sidecar selects
        /// the SDK worker, this module never branches on it.
        provider_id: String,
        /// Absolute working directory for the agent.
        cwd: String,
        /// Explicit WSL identity when the agent runs inside a distribution.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        wsl_location: Option<SidecarWslLocation>,
        /// Model override, when the launch named one.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        /// Vendor session id to resume, when the thread resumes.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        resume_session_id: Option<String>,
        /// Validated user MCP configurations for this session.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        mcp_servers: Vec<Value>,
        /// Environment scoped to this provider session.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        profile_env: Option<BTreeMap<String, String>>,
        /// Provider context size override for this session.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        context_size: Option<String>,
        /// The provider's saved settings as they apply to this machine.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent_settings: Option<Value>,
    },
    /// Send a user prompt to an existing session.
    SendPrompt {
        /// Session that receives the prompt.
        session_id: String,
        /// Host-assigned turn id used by the streaming events.
        turn_id: String,
        /// Prompt text.
        prompt: String,
        /// The message's segments, for providers that send files natively.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        segments: Option<Value>,
        /// Replacement MCP configuration for this turn, including an empty set.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mcp_servers: Option<Vec<Value>>,
        /// Verified WSL relay path when a turn adds scoped MCP servers.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        relay_path: Option<String>,
        /// Replacement provider configuration for this turn.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        config: Option<Value>,
    },
    /// Cancel the active turn of a session.
    Cancel {
        /// Session whose turn is cancelled.
        session_id: String,
        /// Turn to cancel; `None` cancels whichever turn is active.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
    },
    /// Release the provider session and its resources in the sidecar.
    EndSession {
        /// Session to release.
        session_id: String,
    },
    /// Deliver an interactive user/tool/permission reply for a pending server request.
    ResolveServerRequest {
        /// Host-assigned RPC correlation id echoed in `rpc_result`.
        rpc_id: String,
        /// Session that owns the request.
        session_id: String,
        /// Request identifier opened via `request.opened`.
        request_id: String,
        /// Normalized reply payload accepted by the provider handle.
        response: Value,
    },
    /// Enqueue a native mid-turn steer onto a live session.
    SteerTurn {
        /// Host-assigned RPC correlation id echoed in `rpc_result`.
        rpc_id: String,
        /// Session to steer.
        session_id: String,
        /// Host-assigned user turn identifier.
        turn_id: String,
        /// Steer prompt text.
        prompt: String,
        /// The message's segments, for providers that send files natively.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        segments: Option<Value>,
        /// Replacement provider configuration for this turn.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        config: Option<Value>,
    },
    /// Roll back conversation history by `num_turns` turns.
    Rollback {
        /// Host-assigned RPC correlation id echoed in `rpc_result`.
        rpc_id: String,
        /// Session to roll back.
        session_id: String,
        /// Number of completed turns to roll back.
        num_turns: u64,
    },
    /// Capture an opaque provider-native revert anchor covering `num_turns` turns.
    CreateRevertAnchor {
        /// Host-assigned RPC correlation id echoed in `rpc_result`.
        rpc_id: String,
        /// Session to snapshot.
        session_id: String,
        /// Number of completed turns covered by the anchor.
        num_turns: u64,
    },
    /// Restore conversation state to a previously captured revert anchor.
    RestoreRevertAnchor {
        /// Host-assigned RPC correlation id echoed in `rpc_result`.
        rpc_id: String,
        /// Session to restore.
        session_id: String,
        /// Previously captured provider revert anchor.
        anchor: Value,
    },
    /// Run one of the provider's session actions.
    InvokeSessionAction {
        /// Host-assigned RPC correlation id echoed in `rpc_result`.
        rpc_id: String,
        /// Session that owns the action.
        session_id: String,
        /// Provider action id, as the provider advertised it.
        action_id: String,
        /// The advertised action's payload.
        payload: Value,
    },
    /// Ask the sidecar to exit after it settles its sessions.
    Shutdown,
}

impl fmt::Debug for SidecarRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let kind = match self {
            Self::Hello { .. } => "Hello",
            Self::StartSession { .. } => "StartSession",
            Self::SendPrompt { .. } => "SendPrompt",
            Self::Cancel { .. } => "Cancel",
            Self::EndSession { .. } => "EndSession",
            Self::ResolveServerRequest { .. } => "ResolveServerRequest",
            Self::SteerTurn { .. } => "SteerTurn",
            Self::Rollback { .. } => "Rollback",
            Self::CreateRevertAnchor { .. } => "CreateRevertAnchor",
            Self::RestoreRevertAnchor { .. } => "RestoreRevertAnchor",
            Self::InvokeSessionAction { .. } => "InvokeSessionAction",
            Self::Shutdown => "Shutdown",
        };
        formatter.debug_tuple(kind).field(&"[redacted]").finish()
    }
}

impl SidecarRequest {
    /// Parse one NDJSON line, ignoring surrounding whitespace.
    pub fn parse_line(line: &str) -> Result<Self, SidecarWireError> {
        parse_line(line)
    }

    /// Encode this request as one NDJSON line without the trailing newline.
    pub fn to_line(&self) -> Result<String, SidecarWireError> {
        encode_line(self)
    }
}

/// A streaming update from the sidecar to the host, encoded as one NDJSON
/// line.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum SidecarEvent {
    /// First frame after the sidecar is ready to serve sessions.
    Hello {
        /// Contract version the sidecar speaks.
        protocol_version: u32,
        /// Sidecar package version, for diagnostics.
        sidecar_version: String,
    },
    /// A `start_session` request completed successfully.
    SessionStarted {
        /// Session that is now live.
        session_id: String,
    },
    /// One canonical `RuntimeEvent` (`src/shared/contracts/runtimeEvent.ts`),
    /// inside a host turn or not.
    RuntimeEvent {
        /// Session that produced the event.
        session_id: String,
        /// The event as the provider reported it.
        event: Value,
    },
    /// A turn finished and the session is idle again.
    TurnCompleted {
        /// Session that finished the turn.
        session_id: String,
        /// Turn that completed.
        turn_id: String,
        /// Normalized stop reason, when the agent reports one.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        stop_reason: Option<String>,
    },
    /// Session-level status, attention, or resume-reference update.
    SessionStatus {
        /// Session whose status changed.
        session_id: String,
        /// Thread status (`idle`, `working`, `error`, ...).
        status: String,
        /// Attention indicator when reported by the provider.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attention: Option<String>,
        /// Vendor session id when discovered or refreshed.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider_session_id: Option<String>,
        /// The session's own command inventory, present when it changed.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        slash_commands: Option<Value>,
    },
    /// Correlated reply to an interactive or control RPC (`resolve_server_request`,
    /// `steer_turn`, `rollback`, `create_revert_anchor`, `restore_revert_anchor`).
    RpcResult {
        /// Correlation identifier from the request.
        rpc_id: String,
        /// Optional owning session identifier.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
        /// Whether the request succeeded.
        ok: bool,
        /// Optional JSON return value (`anchor`, ...).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<Value>,
        /// Failure detail when `ok == false`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// A session or sidecar-level failure.
    Error {
        /// Session the error belongs to; `None` for a sidecar-level failure.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
        /// Stable machine-readable code.
        code: String,
        /// Human-readable detail.
        message: String,
        /// Whether the sidecar is exiting because of this error.
        fatal: bool,
    },
}

/// Shape a forwarded `usage.spent` record must have.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarUsage {
    /// Counter semantics.
    pub counter_kind: String,
    /// Token count.
    pub counter: u64,
    /// Provider scope.
    pub scope_id: String,
    /// Counter epoch.
    pub epoch: u64,
    /// Whether this scope is newly created.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fresh: Option<bool>,
    /// Unique sample identifier.
    pub sample_id: String,
    /// Optional provider turn identifier.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    /// Optional timestamp.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub occurred_at: Option<u64>,
    /// Reported model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Consumption categories.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens: Option<SidecarTokenCategories>,
    /// Reported monetary cost.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<SidecarMoney>,
    /// Delegated provider attribution.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub helper: Option<SidecarUsageHelper>,
}

/// Disjoint token consumption categories.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarTokenCategories {
    /// Input tokens.
    pub input: u64,
    /// Output tokens.
    pub output: u64,
    /// Cache reads.
    pub cache_read: u64,
    /// Cache writes.
    pub cache_write: u64,
    /// One-hour cache writes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write_1h: Option<u64>,
}

/// Provider-reported monetary amount.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct SidecarMoney {
    /// Amount in the specified currency.
    pub amount: serde_json::Number,
    /// ISO currency code.
    pub currency: String,
}

/// Attribution for delegated usage.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarUsageHelper {
    /// Provider identifier.
    pub agent_kind: String,
    /// Optional crew role identifier.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crew_role_id: Option<String>,
}

/// Shape a forwarded `context.updated` record must have.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarContextUsage {
    /// Occupied tokens.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used_tokens: Option<u64>,
    /// Context window size.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u64>,
    /// Occupancy breakdown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub breakdown: Option<Vec<SidecarContextEntry>>,
}

/// One context occupancy category.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct SidecarContextEntry {
    /// Category identifier.
    pub id: String,
    /// Category label.
    pub label: String,
    /// Token count.
    pub tokens: u64,
}

impl SidecarEvent {
    /// Parse one NDJSON line, ignoring surrounding whitespace.
    pub fn parse_line(line: &str) -> Result<Self, SidecarWireError> {
        parse_line(line)
    }

    /// Encode this event as one NDJSON line without the trailing newline.
    pub fn to_line(&self) -> Result<String, SidecarWireError> {
        encode_line(self)
    }
}

/// A malformed line or an unencodable NDJSON frame.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SidecarWireError {
    /// A line was not valid JSON for the expected frame type.
    MalformedJson {
        /// Parser detail.
        message: String,
    },
    /// A frame could not be encoded as JSON.
    Encode(String),
}

impl fmt::Display for SidecarWireError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MalformedJson { message } => {
                write!(formatter, "invalid sidecar NDJSON line ({message})")
            }
            Self::Encode(message) => {
                write!(
                    formatter,
                    "could not encode sidecar NDJSON frame: {message}"
                )
            }
        }
    }
}

impl std::error::Error for SidecarWireError {}

/// The sidecar process lifecycle.
///
/// The only legal forward path is `Stopped -> Starting -> Running -> Draining
/// -> Stopped`. `Running` carries the number of live sessions; `Draining`
/// keeps that count while in-flight sessions finish, but refuses new ones. A
/// running sidecar with zero sessions holds an idle deadline; when it passes,
/// the host begins draining and asks the process to exit.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SidecarLifecycleState {
    /// No sidecar process exists.
    Stopped,
    /// The process is spawning and has not completed its handshake.
    Starting,
    /// The process is ready to serve sessions.
    Running {
        /// Sessions currently live in the process.
        active_sessions: usize,
    },
    /// The process is settling and will exit; no new sessions are accepted,
    /// but sessions already live may still finish.
    Draining {
        /// Sessions still finishing before the process can exit.
        active_sessions: usize,
    },
}

impl SidecarLifecycleState {
    /// Stable wire/log spelling.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Stopped => "stopped",
            Self::Starting => "starting",
            Self::Running { .. } => "running",
            Self::Draining { .. } => "draining",
        }
    }
}

/// A refused lifecycle transition.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SidecarLifecycleError {
    /// The action is not legal from the current state.
    InvalidTransition {
        /// State the lifecycle was in.
        from: &'static str,
        /// Action that was attempted.
        action: &'static str,
    },
    /// The policy's concurrent-session limit is already reached.
    SessionLimit {
        /// Configured limit.
        limit: usize,
    },
    /// No session is live to end.
    SessionUnderflow,
}

impl fmt::Display for SidecarLifecycleError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidTransition { from, action } => {
                write!(formatter, "cannot {action} while the sidecar is {from}")
            }
            Self::SessionLimit { limit } => {
                write!(
                    formatter,
                    "sidecar session limit of {limit} is already reached"
                )
            }
            Self::SessionUnderflow => {
                write!(formatter, "no active sidecar session to end")
            }
        }
    }
}

impl std::error::Error for SidecarLifecycleError {}

/// The sidecar state machine plus the timestamps idle reaping needs.
///
/// Timestamps are caller-supplied Unix milliseconds so the host can use one
/// clock and tests stay deterministic.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SidecarLifecycle {
    policy: SidecarPolicy,
    state: SidecarLifecycleState,
    idle_since_ms: Option<u64>,
}

impl SidecarLifecycle {
    /// Start a lifecycle in [`SidecarLifecycleState::Stopped`].
    #[must_use]
    pub const fn new(policy: SidecarPolicy) -> Self {
        Self {
            policy,
            state: SidecarLifecycleState::Stopped,
            idle_since_ms: None,
        }
    }

    /// The configured residency policy.
    #[must_use]
    pub const fn policy(&self) -> SidecarPolicy {
        self.policy
    }

    /// Current state.
    #[must_use]
    pub const fn state(&self) -> SidecarLifecycleState {
        self.state
    }

    /// Sessions currently live in the sidecar; zero unless the process is
    /// running or draining.
    #[must_use]
    pub const fn active_sessions(&self) -> usize {
        match self.state {
            SidecarLifecycleState::Running { active_sessions }
            | SidecarLifecycleState::Draining { active_sessions } => active_sessions,
            _ => 0,
        }
    }

    /// Whether the sidecar is running with no live sessions.
    #[must_use]
    pub const fn is_idle(&self) -> bool {
        matches!(
            self.state,
            SidecarLifecycleState::Running { active_sessions: 0 }
        )
    }

    /// Move `Stopped -> Starting` for a thread that needs the sidecar.
    pub fn begin_start(&mut self) -> Result<(), SidecarLifecycleError> {
        if self.state != SidecarLifecycleState::Stopped {
            return Err(self.invalid_transition("begin_start"));
        }
        self.state = SidecarLifecycleState::Starting;
        self.idle_since_ms = None;
        Ok(())
    }

    /// Move `Starting -> Running { active_sessions: 0 }` after the handshake
    /// and begin counting idle time from `now_ms`.
    pub fn mark_ready(&mut self, now_ms: u64) -> Result<(), SidecarLifecycleError> {
        if self.state != SidecarLifecycleState::Starting {
            return Err(self.invalid_transition("mark_ready"));
        }
        self.state = SidecarLifecycleState::Running { active_sessions: 0 };
        self.idle_since_ms = Some(now_ms);
        Ok(())
    }

    /// Register one session, turning an idle process busy.
    ///
    /// Refused outside `Running` and when the policy's limit is already
    /// reached; the state is unchanged on failure.
    pub fn begin_session(&mut self) -> Result<(), SidecarLifecycleError> {
        match self.state {
            SidecarLifecycleState::Running { active_sessions } => {
                let limit = self.policy.max_concurrent_sessions;
                if active_sessions >= limit {
                    return Err(SidecarLifecycleError::SessionLimit { limit });
                }
                self.state = SidecarLifecycleState::Running {
                    active_sessions: active_sessions.saturating_add(1),
                };
                self.idle_since_ms = None;
                Ok(())
            }
            _ => Err(self.invalid_transition("begin_session")),
        }
    }

    /// Remove one session, starting the idle deadline when it was the last
    /// running session.
    ///
    /// A draining process may still finish its live sessions: the count drops
    /// but the state stays `Draining` (and never becomes idle). Refused for a
    /// running or draining state with no session live.
    pub fn end_session(&mut self, now_ms: u64) -> Result<(), SidecarLifecycleError> {
        match self.state {
            SidecarLifecycleState::Running { active_sessions } if active_sessions > 0 => {
                let remaining = active_sessions.saturating_sub(1);
                self.state = SidecarLifecycleState::Running {
                    active_sessions: remaining,
                };
                self.idle_since_ms = (remaining == 0).then_some(now_ms);
                Ok(())
            }
            SidecarLifecycleState::Draining { active_sessions } if active_sessions > 0 => {
                self.state = SidecarLifecycleState::Draining {
                    active_sessions: active_sessions.saturating_sub(1),
                };
                Ok(())
            }
            SidecarLifecycleState::Running { .. } | SidecarLifecycleState::Draining { .. } => {
                Err(SidecarLifecycleError::SessionUnderflow)
            }
            _ => Err(self.invalid_transition("end_session")),
        }
    }

    /// Move `Starting` or `Running -> Draining` so the process can exit.
    ///
    /// Draining keeps the running session count so those sessions can finish
    /// with [`Self::end_session`] while [`Self::begin_session`] refuses new
    /// ones. Draining is not idle: the reaper no longer reports the process,
    /// and a fresh start is required for new sessions.
    pub fn begin_drain(&mut self) -> Result<(), SidecarLifecycleError> {
        match self.state {
            SidecarLifecycleState::Starting => {
                self.state = SidecarLifecycleState::Draining { active_sessions: 0 };
                self.idle_since_ms = None;
                Ok(())
            }
            SidecarLifecycleState::Running { active_sessions } => {
                self.state = SidecarLifecycleState::Draining { active_sessions };
                self.idle_since_ms = None;
                Ok(())
            }
            _ => Err(self.invalid_transition("begin_drain")),
        }
    }

    /// Move any live state `-> Stopped` after the process exits or crashes.
    ///
    /// This is the reset path: a crashed sidecar moves here and a later Class
    /// 3 launch may start a fresh process.
    pub fn mark_stopped(&mut self) -> Result<(), SidecarLifecycleError> {
        if self.state == SidecarLifecycleState::Stopped {
            return Err(self.invalid_transition("mark_stopped"));
        }
        self.state = SidecarLifecycleState::Stopped;
        self.idle_since_ms = None;
        Ok(())
    }

    /// Whether an idle running sidecar has outlived the policy's timeout.
    ///
    /// True only for `Running { active_sessions: 0 }` once at least
    /// `idle_timeout_ms` has elapsed since the last session ended (or since
    /// the handshake when no session ever started). A clock that moved
    /// backwards never reaps. The host calls
    /// [`Self::begin_drain`] and sends `shutdown` when this returns `true`.
    #[must_use]
    pub fn should_reap_idle(&self, now_ms: u64) -> bool {
        if !self.is_idle() {
            return false;
        }
        let Some(idle_since_ms) = self.idle_since_ms else {
            return false;
        };
        now_ms
            .checked_sub(idle_since_ms)
            .is_some_and(|elapsed| elapsed >= self.policy.idle_timeout_ms)
    }

    /// Time until the idle deadline, or None when no deadline is active.
    #[must_use]
    pub fn idle_remaining_ms(&self, now_ms: u64) -> Option<u64> {
        if !self.is_idle() {
            return None;
        }
        let since = self.idle_since_ms?;
        Some(if now_ms < since {
            since
                .saturating_sub(now_ms)
                .saturating_add(self.policy.idle_timeout_ms)
        } else {
            self.policy.idle_timeout_ms.saturating_sub(now_ms - since)
        })
    }

    fn invalid_transition(&self, action: &'static str) -> SidecarLifecycleError {
        SidecarLifecycleError::InvalidTransition {
            from: self.state.as_str(),
            action,
        }
    }
}

impl Default for SidecarLifecycle {
    fn default() -> Self {
        Self::new(SidecarPolicy::default())
    }
}

fn parse_line<T>(line: &str) -> Result<T, SidecarWireError>
where
    T: DeserializeOwned,
{
    let trimmed = line.trim();
    serde_json::from_str(trimmed).map_err(|error| SidecarWireError::MalformedJson {
        message: format!(
            "{:?} at {}:{}",
            error.classify(),
            error.line(),
            error.column()
        ),
    })
}

fn encode_line<T>(message: &T) -> Result<String, SidecarWireError>
where
    T: Serialize,
{
    serde_json::to_string(message).map_err(|error| SidecarWireError::Encode(error.to_string()))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;

    fn running_lifecycle(now_ms: u64) -> SidecarLifecycle {
        let mut lifecycle = SidecarLifecycle::new(SidecarPolicy::new(60_000, 4));
        lifecycle.begin_start().expect("start");
        lifecycle.mark_ready(now_ms).expect("ready");
        lifecycle
    }

    fn cursor_start() -> SidecarRequest {
        SidecarRequest::StartSession {
            session_id: "session-1".to_owned(),
            thread_id: "thread-1".to_owned(),
            provider_id: "cursor".to_owned(),
            cwd: "/tmp/work".to_owned(),
            wsl_location: None,
            model: Some("composer".to_owned()),
            resume_session_id: None,
            mcp_servers: Vec::new(),
            profile_env: None,
            context_size: None,
            agent_settings: None,
        }
    }

    #[test]
    fn the_default_policy_leaves_room_for_many_chat_threads() {
        let mut lifecycle = SidecarLifecycle::new(SidecarPolicy::default());
        lifecycle.begin_start().expect("start");
        lifecycle.mark_ready(0).expect("ready");
        for _ in 0..64 {
            lifecycle.begin_session().expect("session");
        }
    }

    #[test]
    fn policy_defaults_match_the_documented_limits() {
        let policy = SidecarPolicy::default();
        assert_eq!(policy.idle_timeout_ms, 60_000);
        assert_eq!(
            policy.max_concurrent_sessions,
            DEFAULT_MAX_CONCURRENT_SESSIONS
        );
        assert_eq!(
            SidecarPolicy::new(1_500, 2),
            SidecarPolicy {
                idle_timeout_ms: 1_500,
                max_concurrent_sessions: 2
            }
        );
    }

    #[test]
    fn lifecycle_starts_stopped_and_never_reaps() {
        let lifecycle = SidecarLifecycle::default();
        assert_eq!(lifecycle.state(), SidecarLifecycleState::Stopped);
        assert_eq!(lifecycle.active_sessions(), 0);
        assert!(!lifecycle.is_idle());
        assert!(!lifecycle.should_reap_idle(0));
        assert!(!lifecycle.should_reap_idle(u64::MAX));
    }

    #[test]
    fn happy_path_moves_through_every_state() {
        let policy = SidecarPolicy::new(60_000, 4);
        let mut lifecycle = SidecarLifecycle::new(policy);
        assert_eq!(lifecycle.policy(), policy);

        lifecycle.begin_start().expect("start");
        assert_eq!(lifecycle.state(), SidecarLifecycleState::Starting);

        lifecycle.mark_ready(1_000).expect("ready");
        assert_eq!(
            lifecycle.state(),
            SidecarLifecycleState::Running { active_sessions: 0 }
        );
        assert!(lifecycle.is_idle());

        lifecycle.begin_session().expect("session");
        assert_eq!(lifecycle.active_sessions(), 1);
        assert_eq!(
            lifecycle.state(),
            SidecarLifecycleState::Running { active_sessions: 1 }
        );
        assert!(!lifecycle.is_idle());

        lifecycle.end_session(3_000).expect("end");
        assert_eq!(
            lifecycle.state(),
            SidecarLifecycleState::Running { active_sessions: 0 }
        );

        lifecycle.begin_drain().expect("drain");
        assert_eq!(
            lifecycle.state(),
            SidecarLifecycleState::Draining { active_sessions: 0 }
        );
        lifecycle.mark_stopped().expect("stopped");
        assert_eq!(lifecycle.state(), SidecarLifecycleState::Stopped);
    }

    #[test]
    fn idle_timeout_is_measured_from_the_last_session_end() {
        let mut lifecycle = running_lifecycle(0);
        lifecycle.begin_session().expect("session");
        lifecycle.end_session(10_000).expect("end");

        assert!(!lifecycle.should_reap_idle(10_000));
        assert_eq!(lifecycle.idle_remaining_ms(10_000), Some(60_000));
        assert_eq!(lifecycle.idle_remaining_ms(69_999), Some(1));
        assert_eq!(lifecycle.idle_remaining_ms(70_000), Some(0));
        assert_eq!(lifecycle.idle_remaining_ms(9_000), Some(61_000));
        assert!(!lifecycle.should_reap_idle(69_999));
        assert!(lifecycle.should_reap_idle(70_000));
        assert!(lifecycle.should_reap_idle(100_000));
    }

    #[test]
    fn idle_timeout_covers_a_sidecar_that_never_started_a_session() {
        let mut lifecycle = SidecarLifecycle::new(SidecarPolicy::new(5_000, 1));
        lifecycle.begin_start().expect("start");
        lifecycle.mark_ready(1_000).expect("ready");

        assert!(!lifecycle.should_reap_idle(5_999));
        assert!(lifecycle.should_reap_idle(6_000));
    }

    #[test]
    fn a_new_session_resets_idle_time() {
        let mut lifecycle = running_lifecycle(0);
        lifecycle.begin_session().expect("first session");
        lifecycle.end_session(1_000).expect("first end");
        lifecycle.begin_session().expect("second session");
        assert!(!lifecycle.should_reap_idle(200_000));
        lifecycle.end_session(60_000).expect("second end");
        assert!(!lifecycle.should_reap_idle(119_999));
        assert!(lifecycle.should_reap_idle(120_000));
    }

    #[test]
    fn busy_sidecars_are_never_reaped() {
        let mut lifecycle = running_lifecycle(0);
        lifecycle.begin_session().expect("session");
        assert!(!lifecycle.is_idle());
        assert_eq!(lifecycle.idle_remaining_ms(1_000), None);
        assert!(!lifecycle.should_reap_idle(1_000));
        assert!(!lifecycle.should_reap_idle(u64::MAX));
    }

    #[test]
    fn a_backwards_clock_never_reaps() {
        let mut lifecycle = SidecarLifecycle::new(SidecarPolicy::new(0, 1));
        lifecycle.begin_start().expect("start");
        lifecycle.mark_ready(10_000).expect("ready");
        lifecycle.begin_session().expect("session");
        lifecycle.end_session(20_000).expect("end");

        assert!(!lifecycle.should_reap_idle(19_999));
        assert!(lifecycle.should_reap_idle(20_000));
        assert!(!lifecycle.should_reap_idle(0));
    }

    #[test]
    fn a_zero_timeout_reaps_at_the_session_end_timestamp() {
        let mut lifecycle = SidecarLifecycle::new(SidecarPolicy::new(0, 1));
        lifecycle.begin_start().expect("start");
        lifecycle.mark_ready(100).expect("ready");
        assert!(lifecycle.should_reap_idle(100));

        lifecycle.begin_session().expect("session");
        assert!(!lifecycle.should_reap_idle(100));
        lifecycle.end_session(250).expect("end");
        assert!(!lifecycle.should_reap_idle(249));
        assert!(lifecycle.should_reap_idle(250));
    }

    #[test]
    fn concurrent_sessions_are_capped_without_changing_state() {
        let mut lifecycle = SidecarLifecycle::new(SidecarPolicy::new(60_000, 2));
        lifecycle.begin_start().expect("start");
        lifecycle.mark_ready(0).expect("ready");
        lifecycle.begin_session().expect("first");
        lifecycle.begin_session().expect("second");

        assert_eq!(
            lifecycle.begin_session(),
            Err(SidecarLifecycleError::SessionLimit { limit: 2 })
        );
        assert_eq!(lifecycle.active_sessions(), 2);

        lifecycle.end_session(1).expect("end first");
        assert_eq!(lifecycle.active_sessions(), 1);
        assert_eq!(
            lifecycle.state(),
            SidecarLifecycleState::Running { active_sessions: 1 }
        );
        lifecycle.begin_session().expect("third");
        assert_eq!(lifecycle.active_sessions(), 2);
    }

    #[test]
    fn ending_a_session_without_one_is_refused() {
        let mut lifecycle = running_lifecycle(0);
        assert_eq!(
            lifecycle.end_session(1),
            Err(SidecarLifecycleError::SessionUnderflow)
        );
        assert_eq!(
            lifecycle.state(),
            SidecarLifecycleState::Running { active_sessions: 0 }
        );

        let mut stopped = SidecarLifecycle::default();
        assert!(matches!(
            stopped.end_session(1),
            Err(SidecarLifecycleError::InvalidTransition {
                from: "stopped",
                action: "end_session"
            })
        ));
    }

    #[test]
    fn illegal_transitions_are_refused_without_mutating_state() {
        let mut lifecycle = SidecarLifecycle::default();
        assert!(matches!(
            lifecycle.mark_ready(0),
            Err(SidecarLifecycleError::InvalidTransition {
                from: "stopped",
                ..
            })
        ));
        assert!(matches!(
            lifecycle.begin_session(),
            Err(SidecarLifecycleError::InvalidTransition { .. })
        ));
        assert!(matches!(
            lifecycle.begin_drain(),
            Err(SidecarLifecycleError::InvalidTransition { .. })
        ));
        assert!(matches!(
            lifecycle.mark_stopped(),
            Err(SidecarLifecycleError::InvalidTransition { .. })
        ));
        assert_eq!(lifecycle.state(), SidecarLifecycleState::Stopped);

        lifecycle.begin_start().expect("start");
        assert!(matches!(
            lifecycle.begin_start(),
            Err(SidecarLifecycleError::InvalidTransition {
                from: "starting",
                action: "begin_start"
            })
        ));
        assert_eq!(lifecycle.state(), SidecarLifecycleState::Starting);

        lifecycle.mark_ready(0).expect("ready");
        assert!(matches!(
            lifecycle.mark_ready(0),
            Err(SidecarLifecycleError::InvalidTransition {
                from: "running",
                ..
            })
        ));
        assert!(matches!(
            lifecycle.begin_start(),
            Err(SidecarLifecycleError::InvalidTransition {
                from: "running",
                ..
            })
        ));
    }

    #[test]
    fn draining_refuses_sessions_and_idle_reaping() {
        let mut lifecycle = running_lifecycle(0);
        lifecycle.begin_drain().expect("drain");
        assert_eq!(
            lifecycle.state(),
            SidecarLifecycleState::Draining { active_sessions: 0 }
        );
        assert_eq!(lifecycle.active_sessions(), 0);
        assert!(!lifecycle.is_idle());
        assert!(!lifecycle.should_reap_idle(1_000_000));
        assert!(matches!(
            lifecycle.begin_session(),
            Err(SidecarLifecycleError::InvalidTransition {
                from: "draining",
                ..
            })
        ));
        assert!(matches!(
            lifecycle.begin_drain(),
            Err(SidecarLifecycleError::InvalidTransition {
                from: "draining",
                ..
            })
        ));
        assert!(matches!(
            lifecycle.mark_ready(1),
            Err(SidecarLifecycleError::InvalidTransition {
                from: "draining",
                ..
            })
        ));
    }

    #[test]
    fn draining_allows_live_sessions_to_finish_but_refuses_new_ones() {
        let mut lifecycle = running_lifecycle(0);
        lifecycle.begin_session().expect("first");
        lifecycle.begin_session().expect("second");

        lifecycle.begin_drain().expect("drain");
        assert_eq!(
            lifecycle.state(),
            SidecarLifecycleState::Draining { active_sessions: 2 }
        );
        assert_eq!(lifecycle.active_sessions(), 2);
        assert!(!lifecycle.is_idle());
        assert!(!lifecycle.should_reap_idle(u64::MAX));
        assert!(matches!(
            lifecycle.begin_session(),
            Err(SidecarLifecycleError::InvalidTransition {
                from: "draining",
                ..
            })
        ));

        lifecycle.end_session(10_000).expect("finish first");
        assert_eq!(
            lifecycle.state(),
            SidecarLifecycleState::Draining { active_sessions: 1 }
        );
        lifecycle.end_session(20_000).expect("finish second");
        assert_eq!(
            lifecycle.state(),
            SidecarLifecycleState::Draining { active_sessions: 0 }
        );
        assert!(!lifecycle.is_idle());
        assert!(!lifecycle.should_reap_idle(u64::MAX));
        assert_eq!(
            lifecycle.end_session(30_000),
            Err(SidecarLifecycleError::SessionUnderflow)
        );
    }

    #[test]
    fn starting_can_drain_when_shutdown_arrives_before_the_handshake() {
        let mut lifecycle = SidecarLifecycle::default();
        lifecycle.begin_start().expect("start");
        lifecycle.begin_drain().expect("drain");
        assert_eq!(
            lifecycle.state(),
            SidecarLifecycleState::Draining { active_sessions: 0 }
        );
        lifecycle.mark_stopped().expect("stopped");
        assert_eq!(lifecycle.state(), SidecarLifecycleState::Stopped);
    }

    #[test]
    fn a_crashed_sidecar_resets_and_can_start_again() {
        let mut lifecycle = running_lifecycle(0);
        lifecycle.begin_session().expect("session");
        lifecycle.mark_stopped().expect("crash");
        assert_eq!(lifecycle.state(), SidecarLifecycleState::Stopped);
        assert_eq!(lifecycle.active_sessions(), 0);
        assert!(!lifecycle.should_reap_idle(u64::MAX));

        lifecycle.begin_start().expect("restart");
        assert_eq!(lifecycle.state(), SidecarLifecycleState::Starting);
    }

    #[test]
    fn lifecycle_state_spellings_are_stable() {
        assert_eq!(SidecarLifecycleState::Stopped.as_str(), "stopped");
        assert_eq!(SidecarLifecycleState::Starting.as_str(), "starting");
        assert_eq!(
            SidecarLifecycleState::Running { active_sessions: 3 }.as_str(),
            "running"
        );
        assert_eq!(
            SidecarLifecycleState::Draining { active_sessions: 3 }.as_str(),
            "draining"
        );
    }

    #[test]
    fn request_frames_round_trip_through_ndjson() {
        let requests = [
            SidecarRequest::Hello {
                protocol_version: SIDECAR_PROTOCOL_VERSION,
                client_version: "1.2.3".to_owned(),
            },
            cursor_start(),
            SidecarRequest::SendPrompt {
                session_id: "session-1".to_owned(),
                turn_id: "turn-1".to_owned(),
                prompt: "hello".to_owned(),
                segments: None,
                mcp_servers: None,
                relay_path: None,
                config: None,
            },
            SidecarRequest::Cancel {
                session_id: "session-1".to_owned(),
                turn_id: Some("turn-1".to_owned()),
            },
            SidecarRequest::Cancel {
                session_id: "session-1".to_owned(),
                turn_id: None,
            },
            SidecarRequest::EndSession {
                session_id: "session-1".to_owned(),
            },
            SidecarRequest::Shutdown,
        ];
        for request in requests {
            let line = request.to_line().expect("encode request");
            assert!(!line.contains('\n'));
            assert_eq!(
                SidecarRequest::parse_line(&line).expect("decode request"),
                request
            );
        }
    }

    #[test]
    fn prompt_mcp_replacement_distinguishes_absent_and_empty_and_redacts_debug() {
        for servers in [
            None,
            Some(vec![]),
            Some(vec![json!({"token": "fixture-secret"})]),
        ] {
            let request = SidecarRequest::SendPrompt {
                session_id: "session".to_owned(),
                turn_id: "turn".to_owned(),
                prompt: "fixture-prompt".to_owned(),
                segments: None,
                mcp_servers: servers.clone(),
                relay_path: None,
                config: Some(json!({"model": "fixture-model", "fast": true})),
            };
            let line = request.to_line().expect("encode prompt");
            let wire: Value = serde_json::from_str(&line).expect("decode JSON");
            assert_eq!(wire.get("mcpServers").is_some(), servers.is_some());
            assert_eq!(
                wire["config"],
                json!({"model": "fixture-model", "fast": true})
            );
            if let Some(servers) = servers {
                assert_eq!(wire["mcpServers"], Value::Array(servers));
            }
            assert_eq!(
                SidecarRequest::parse_line(&line).expect("decode request"),
                request
            );
            let debug = format!("{request:?}");
            assert!(!debug.contains("fixture-secret"));
            assert!(!debug.contains("fixture-prompt"));
        }
    }

    #[test]
    fn event_frames_round_trip_through_ndjson() {
        let events = [
            SidecarEvent::Hello {
                protocol_version: SIDECAR_PROTOCOL_VERSION,
                sidecar_version: "0.4.0".to_owned(),
            },
            SidecarEvent::SessionStarted {
                session_id: "session-1".to_owned(),
            },
            SidecarEvent::RuntimeEvent {
                session_id: "session-1".to_owned(),
                event: json!({"type":"content.delta","delta":"partial"}),
            },
            SidecarEvent::TurnCompleted {
                session_id: "session-1".to_owned(),
                turn_id: "turn-1".to_owned(),
                stop_reason: Some("end_turn".to_owned()),
            },
            SidecarEvent::TurnCompleted {
                session_id: "session-1".to_owned(),
                turn_id: "turn-1".to_owned(),
                stop_reason: None,
            },
            SidecarEvent::Error {
                session_id: Some("session-1".to_owned()),
                code: "provider_failed".to_owned(),
                message: "SDK worker exited".to_owned(),
                fatal: false,
            },
            SidecarEvent::Error {
                session_id: None,
                code: "sidecar_failed".to_owned(),
                message: "handshake failed".to_owned(),
                fatal: true,
            },
        ];
        for event in events {
            let line = event.to_line().expect("encode event");
            assert!(!line.contains('\n'));
            assert_eq!(
                SidecarEvent::parse_line(&line).expect("decode event"),
                event
            );
        }
    }

    #[test]
    fn runtime_events_pass_through_with_every_field() {
        let line = r#"{"type":"runtime_event","sessionId":"s","event":{"type":"item.started","threadId":"t","itemId":"child","itemType":"file_change","parentItemId":"agent","payload":{"changes":[1]}}}"#;
        let event = SidecarEvent::parse_line(line).expect("decode event");
        assert_eq!(
            serde_json::from_str::<Value>(&event.to_line().expect("encode")).expect("json"),
            serde_json::from_str::<Value>(line).expect("json")
        );
    }

    #[test]
    fn version_4_event_frames_are_refused() {
        for line in [
            r#"{"type":"text_delta","sessionId":"s","turnId":"t","delta":"x"}"#,
            r#"{"type":"tool_call","sessionId":"s","turnId":"t","toolCallId":"c","name":"n","status":"running"}"#,
            r#"{"type":"request_opened","sessionId":"s","requestId":"r","method":"m","params":{}}"#,
        ] {
            assert!(SidecarEvent::parse_line(line).is_err(), "{line}");
        }
    }

    #[test]
    fn wsl_location_round_trips_without_changing_local_frames() {
        let mut request = cursor_start();
        let local = request.to_line().expect("encode local");
        assert!(!local.contains("wslLocation"));
        if let SidecarRequest::StartSession {
            wsl_location, cwd, ..
        } = &mut request
        {
            *cwd = "/home/user/project".to_owned();
            *wsl_location = Some(SidecarWslLocation {
                relay_path: None,
                distro: "Ubuntu".to_owned(),
                linux_path: cwd.clone(),
            });
        }
        let line = request.to_line().expect("encode WSL");
        let frame: Value = serde_json::from_str(&line).expect("JSON frame");
        assert_eq!(
            frame["wslLocation"],
            json!({"distro":"Ubuntu", "linuxPath":"/home/user/project"})
        );
        assert_eq!(
            SidecarRequest::parse_line(&line).expect("decode WSL"),
            request
        );
    }

    #[test]
    fn profile_environment_is_optional_and_redacted_from_diagnostics() {
        let mut request = cursor_start();
        if let SidecarRequest::StartSession {
            profile_env,
            context_size,
            ..
        } = &mut request
        {
            *profile_env = Some(BTreeMap::from([(
                "PROFILE_KEY".to_owned(),
                "secret-value".to_owned(),
            )]));
            *context_size = Some("large".to_owned());
        }
        let line = request.to_line().expect("encode profile");
        assert!(line.contains("secret-value"));
        assert!(line.contains(r#""contextSize":"large""#));
        assert_eq!(
            SidecarRequest::parse_line(&line).expect("decode profile"),
            request
        );
        assert!(!format!("{request:?}").contains("secret-value"));
        let error = SidecarRequest::parse_line(
            r#"{"type":"secret-value","profileEnv":{"KEY":"secret-value"}}"#,
        )
        .expect_err("invalid request");
        assert!(!format!("{error:?} {error}").contains("secret-value"));
    }

    #[test]
    fn wire_frames_use_snake_case_tags_and_camel_case_fields() {
        let line = cursor_start().to_line().expect("encode");
        let encoded: Value = serde_json::from_str(&line).expect("json");
        assert_eq!(
            encoded,
            json!({
                "type": "start_session",
                "sessionId": "session-1",
                "threadId": "thread-1",
                "providerId": "cursor",
                "cwd": "/tmp/work",
                "model": "composer"
            })
        );

        let event = SidecarEvent::RuntimeEvent {
            session_id: "session-1".to_owned(),
            event: json!({"type":"turn.completed","turnId":"turn-1"}),
        };
        let encoded: Value = serde_json::from_str(&event.to_line().expect("encode")).expect("json");
        assert_eq!(
            encoded,
            json!({
                "type": "runtime_event",
                "sessionId": "session-1",
                "event": {"type":"turn.completed","turnId":"turn-1"}
            })
        );
    }

    #[test]
    fn shutdown_and_optional_fields_use_the_compact_form() {
        assert_eq!(
            SidecarRequest::Shutdown.to_line().expect("encode"),
            "{\"type\":\"shutdown\"}"
        );
        assert_eq!(
            SidecarRequest::Cancel {
                session_id: "session-1".to_owned(),
                turn_id: None,
            }
            .to_line()
            .expect("encode"),
            "{\"type\":\"cancel\",\"sessionId\":\"session-1\"}"
        );
        assert_eq!(
            SidecarEvent::TurnCompleted {
                session_id: "session-1".to_owned(),
                turn_id: "turn-1".to_owned(),
                stop_reason: None,
            }
            .to_line()
            .expect("encode"),
            "{\"type\":\"turn_completed\",\"sessionId\":\"session-1\",\"turnId\":\"turn-1\"}"
        );
    }

    #[test]
    fn parsing_trims_surrounding_whitespace_and_newlines() {
        let line = SidecarRequest::Shutdown.to_line().expect("encode");
        let framed = format!("  {line}\r\n");
        assert_eq!(
            SidecarRequest::parse_line(&framed).expect("decode"),
            SidecarRequest::Shutdown
        );
    }

    #[test]
    fn unknown_fields_are_ignored_for_forward_compatibility() {
        let request =
            SidecarRequest::parse_line(r#"{"type":"shutdown","futureField":{"nested":true}}"#)
                .expect("decode");
        assert_eq!(request, SidecarRequest::Shutdown);
    }

    #[test]
    fn malformed_and_unknown_frames_are_refused() {
        for line in ["", "not json", "{\"type\":", "{\"noType\":true}"] {
            assert!(matches!(
                SidecarRequest::parse_line(line),
                Err(SidecarWireError::MalformedJson { .. })
            ));
        }
        assert!(matches!(
            SidecarRequest::parse_line(r#"{"type":"unknown_request"}"#),
            Err(SidecarWireError::MalformedJson { .. })
        ));
        assert!(matches!(
            SidecarEvent::parse_line(r#"{"type":"runtime_event","sessionId":"s"}"#),
            Err(SidecarWireError::MalformedJson { .. })
        ));
    }

    #[test]
    fn wire_errors_describe_the_problem() {
        let error = SidecarRequest::parse_line("not json").expect_err("invalid");
        match &error {
            SidecarWireError::MalformedJson { message } => {
                assert!(!message.is_empty());
            }
            SidecarWireError::Encode(message) => panic!("unexpected encode error: {message}"),
        }
        assert!(!error.to_string().contains("not json"));

        let underflow = SidecarLifecycleError::SessionUnderflow;
        assert_eq!(underflow.to_string(), "no active sidecar session to end");
        assert!(
            SidecarLifecycleError::SessionLimit { limit: 3 }
                .to_string()
                .contains('3')
        );
        assert!(
            SidecarLifecycleError::InvalidTransition {
                from: "stopped",
                action: "begin_session"
            }
            .to_string()
            .contains("stopped")
        );
    }

    #[test]
    fn interactive_rpc_and_request_frames_round_trip() {
        let requests = [
            SidecarRequest::ResolveServerRequest {
                rpc_id: "rpc-1".into(),
                session_id: "s-1".into(),
                request_id: "req-1".into(),
                response: json!({ "answers": { "q": "yes" } }),
            },
            SidecarRequest::SteerTurn {
                rpc_id: "rpc-2".into(),
                session_id: "s-1".into(),
                turn_id: "t-2".into(),
                prompt: "focus on tests".into(),
                segments: None,
                config: Some(json!({"effort": "high"})),
            },
            SidecarRequest::Rollback {
                rpc_id: "rpc-3".into(),
                session_id: "s-1".into(),
                num_turns: 2,
            },
            SidecarRequest::CreateRevertAnchor {
                rpc_id: "rpc-4".into(),
                session_id: "s-1".into(),
                num_turns: 1,
            },
            SidecarRequest::RestoreRevertAnchor {
                rpc_id: "rpc-5".into(),
                session_id: "s-1".into(),
                anchor: json!({ "version": 1, "data": { "resumeSessionAt": "u1" } }),
            },
        ];
        for req in requests {
            let line = req.to_line().expect("encode");
            assert_eq!(SidecarRequest::parse_line(&line).expect("decode"), req);
        }

        let events = [
            SidecarEvent::SessionStatus {
                session_id: "s-1".into(),
                status: "working".into(),
                attention: Some("needs-input".into()),
                provider_session_id: Some("sdk-1".into()),
                slash_commands: Some(json!([{ "id": "ship", "label": "ship" }])),
            },
            SidecarEvent::RpcResult {
                rpc_id: "rpc-4".into(),
                session_id: Some("s-1".into()),
                ok: true,
                result: Some(json!({ "version": 1 })),
                error: None,
            },
        ];
        for ev in events {
            let line = ev.to_line().expect("encode");
            assert_eq!(SidecarEvent::parse_line(&line).expect("decode"), ev);
        }
    }
}
