//! Native Rust provider session executors and canonical `RuntimeEvent`
//! adapters for `poracode-hostd` (performance-plan Phases 6.4–6.6).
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

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, Weak, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use poracode_supervisor::acp_client::{
    AcpClient, AcpClientCapabilities, AcpClientError, AcpClientHandler, ClientInfo, ContentBlock,
    InitializeResponse, McpServer, PromptResponse, RpcError, SessionOpenOutcome, SessionUpdate,
    SessionUpdateKind,
};
use poracode_supervisor::acp_manifest::AcpProviderManifest;
use poracode_supervisor::antigravity_client::{
    ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV, AntigravityClient, AntigravityClientError,
    AntigravityLaunchConfig,
};
use poracode_supervisor::claude_stream_client::{
    CLAUDE_STREAM_PROTOCOL_ARGS, ClaudeContentBlock, ClaudeControlHandler,
    ClaudePermissionDecision, ClaudePermissionRequest, ClaudeStreamClient, ClaudeStreamFrame,
};
use poracode_supervisor::codex_client::{
    CodexClient, CodexClientCapabilities, CodexClientError, CodexClientInfo, CodexNotification,
    CodexServerRequestError, CodexServerRequestHandler, CodexThreadResumeParams,
    CodexThreadStartParams, CodexTurnStartParams,
};
use poracode_supervisor::devin_client::{
    DevinClient, DevinEvent, DevinStartSession, DevinToolCallPhase, DevinTurnStatus,
};
use poracode_supervisor::dispatcher::{ProviderRuntimeDispatcher, RuntimeLane, RuntimeLaunchPlan};
use poracode_supervisor::grok_client::{GrokClient, GrokClientError, GrokLaunchConfig};
use poracode_supervisor::muse_client::{
    MUSE_CONTRIBUTOR_MODE_ENV, MuseApprovalMode, MuseClient, MuseClientError, MuseDeltaStream,
    MuseEvent, MuseItemPhase, MuseMode, MuseResumeSession, MuseStartSession, MuseToolStatus,
    MuseTurnStatus,
};
use poracode_supervisor::opencode_client::{OpenCodeClient, OpenCodeCreateSession};
use poracode_supervisor::pi_client::{PiAssistantMessageEvent, PiClient, PiEvent};
use poracode_supervisor::sidecar::SidecarToolCallStatus;
use poracode_supervisor::{OobResponseWaiters, ThreadAttention, ThreadStatus};
use serde_json::{Value, json};
use url::Url;
use uuid::Uuid;

use super::execd_client::{
    ExecdClient, ExecdExecutionHandle, ExecdStartParams, ExecutionCallbacks, StartMode,
};
use super::sidecar_host::{SidecarManager, SidecarSessionSink};

const DEFAULT_PIPE_BUFFER_BYTES: usize = 16 * 1024 * 1024;
const PIPE_BACKPRESSURE_WAIT: Duration = Duration::from_millis(250);
const OPENCODE_READY_TIMEOUT: Duration = Duration::from_secs(15);
const OPENCODE_PASSWORD_GRACE: Duration = Duration::from_millis(60);
const OPENCODE_SSE_TIMEOUT: Duration = Duration::from_secs(86_400);
const DEFAULT_ACP_TERMINAL_OUTPUT_LIMIT: usize = 256 * 1024;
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
            hook_supported: false,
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
            supports_steering: false,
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
// ExecdPipeIo: synchronized Read + Write adapter over ExecdClient StartMode::Pipe
// ---------------------------------------------------------------------------

const PIPE_ACK_BATCH_BYTES: u64 = 64 * 1024;

struct PipeBufferState {
    buf: VecDeque<u8>,
    eof: bool,
    reader_dropped: bool,
    exit_code: Option<i32>,
    error: Option<String>,
    latest_to_byte: u64,
    acked_bytes: u64,
}

struct PipeStreamCore {
    state: Mutex<PipeBufferState>,
    data_cv: Condvar,
    space_cv: Condvar,
    eof_flag: AtomicBool,
    reader_count: AtomicUsize,
    max_buffer_bytes: usize,
}

fn mark_pipe_eof(core: &PipeStreamCore) {
    core.eof_flag.store(true, Ordering::Release);
    let mut guard = lock_unpoisoned(&core.state);
    guard.eof = true;
    core.data_cv.notify_all();
    core.space_cv.notify_all();
}

/// Adapts an [`ExecdClient`] `StartMode::Pipe` execution into synchronized
/// [`ExecdPipeReader`] (`std::io::Read`) and [`ExecdPipeWriter`] (`std::io::Write`)
/// halves.
pub struct ExecdPipeIo {
    core: Arc<PipeStreamCore>,
    handle: Arc<ExecdExecutionHandle>,
}

impl ExecdPipeIo {
    /// Open a pipe-mode execution under `execd` and return its [`ExecdPipeIo`]
    /// adapter. Forces `params.mode = StartMode::Pipe`.
    pub fn open(execd: &ExecdClient, mut params: ExecdStartParams) -> Result<Self, String> {
        params.mode = StartMode::Pipe;
        let core = Arc::new(PipeStreamCore {
            state: Mutex::new(PipeBufferState {
                buf: VecDeque::new(),
                eof: false,
                reader_dropped: false,
                exit_code: None,
                error: None,
                latest_to_byte: 0,
                acked_bytes: 0,
            }),
            data_cv: Condvar::new(),
            space_cv: Condvar::new(),
            eof_flag: AtomicBool::new(false),
            reader_count: AtomicUsize::new(0),
            max_buffer_bytes: DEFAULT_PIPE_BUFFER_BYTES,
        });

        let out_core = Arc::clone(&core);
        let exit_core = Arc::clone(&core);
        let err_core = Arc::clone(&core);

        let mut callbacks = ExecutionCallbacks::new(
            move |chunk| {
                if chunk.data.is_empty() {
                    return;
                }
                let mut guard = lock_unpoisoned(&out_core.state);
                if guard.reader_dropped || guard.eof {
                    return;
                }
                if guard.buf.len().saturating_add(chunk.data.len()) > out_core.max_buffer_bytes {
                    let (next, _) = out_core
                        .space_cv
                        .wait_timeout(guard, PIPE_BACKPRESSURE_WAIT)
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    guard = next;
                    if guard.reader_dropped || guard.eof {
                        return;
                    }
                }
                guard.buf.extend(chunk.data);
                guard.latest_to_byte = guard.latest_to_byte.max(chunk.to_byte);
                out_core.data_cv.notify_all();
            },
            move |code| {
                exit_core.eof_flag.store(true, Ordering::Release);
                let mut guard = lock_unpoisoned(&exit_core.state);
                guard.eof = true;
                guard.exit_code = code;
                exit_core.data_cv.notify_all();
                exit_core.space_cv.notify_all();
            },
        );
        callbacks.on_error = Some(Arc::new(move |msg| {
            let mut guard = lock_unpoisoned(&err_core.state);
            guard.error = Some(msg.to_owned());
            err_core.data_cv.notify_all();
        }));

        let handle = execd.open_execution(params, callbacks)?;
        Ok(Self { core, handle })
    }

    /// Split into synchronized [`ExecdPipeReader`] and [`ExecdPipeWriter`] halves.
    #[must_use]
    pub fn split(self) -> (ExecdPipeReader, ExecdPipeWriter) {
        (self.reader(), self.writer())
    }

    /// Create a synchronized [`ExecdPipeReader`] reading from this execution's stdout.
    #[must_use]
    pub fn reader(&self) -> ExecdPipeReader {
        self.core.reader_count.fetch_add(1, Ordering::AcqRel);
        let mut guard = lock_unpoisoned(&self.core.state);
        guard.reader_dropped = false;
        drop(guard);
        ExecdPipeReader {
            core: Arc::clone(&self.core),
            handle: Arc::clone(&self.handle),
        }
    }

    /// Create a cloneable [`ExecdPipeWriter`] writing to this execution's stdin.
    #[must_use]
    pub fn writer(&self) -> ExecdPipeWriter {
        ExecdPipeWriter {
            core: Arc::clone(&self.core),
            handle: Arc::clone(&self.handle),
        }
    }

    /// Write raw bytes to the child's stdin.
    pub fn write_input(&self, data: &[u8]) -> Result<(), String> {
        self.handle.write_input(data)
    }

    /// Send an OS signal (or close on execd) to the child process.
    pub fn signal(&self, sig: i32) -> Result<(), String> {
        self.handle.signal(sig)
    }

    /// Terminate and close the child execution.
    pub fn close(&self) -> Result<bool, String> {
        let res = self.handle.close();
        mark_pipe_eof(&self.core);
        res
    }

    /// Process id of the child, when known.
    #[must_use]
    pub fn pid(&self) -> Option<u32> {
        self.handle.pid()
    }

    /// Whether the execution has exited and reached EOF.
    #[must_use]
    pub fn is_eof(&self) -> bool {
        self.core.eof_flag.load(Ordering::Acquire)
    }

    /// Child exit code, once exited.
    #[must_use]
    pub fn exit_code(&self) -> Option<i32> {
        lock_unpoisoned(&self.core.state).exit_code
    }
}

/// Synchronized `std::io::Read` half of an [`ExecdPipeIo`].
pub struct ExecdPipeReader {
    core: Arc<PipeStreamCore>,
    handle: Arc<ExecdExecutionHandle>,
}

impl Read for ExecdPipeReader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        let mut guard = lock_unpoisoned(&self.core.state);
        while guard.buf.is_empty() && !guard.eof {
            guard = self
                .core
                .data_cv
                .wait(guard)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
        }
        if !guard.buf.is_empty() {
            let count = out.len().min(guard.buf.len());
            for (dst, src) in out[..count].iter_mut().zip(guard.buf.drain(..count)) {
                *dst = src;
            }
            self.core.space_cv.notify_all();
            let target_ack = guard.latest_to_byte.saturating_sub(guard.buf.len() as u64);
            let pending_ack = target_ack.saturating_sub(guard.acked_bytes);
            let should_ack =
                pending_ack > 0 && (guard.buf.is_empty() || pending_ack >= PIPE_ACK_BATCH_BYTES);
            if should_ack {
                guard.acked_bytes = target_ack;
            }
            drop(guard);
            if should_ack {
                let _ = self.handle.send_output_ack(target_ack);
            }
            return Ok(count);
        }
        if guard.exit_code.is_none()
            && let Some(err) = guard.error.as_ref()
        {
            return Err(io::Error::new(io::ErrorKind::BrokenPipe, err.clone()));
        }
        Ok(0)
    }
}

impl Drop for ExecdPipeReader {
    fn drop(&mut self) {
        if self.core.reader_count.fetch_sub(1, Ordering::AcqRel) == 1 {
            let mut guard = lock_unpoisoned(&self.core.state);
            guard.reader_dropped = true;
            let target = (guard.latest_to_byte > guard.acked_bytes).then(|| {
                guard.acked_bytes = guard.latest_to_byte;
                guard.latest_to_byte
            });
            self.core.space_cv.notify_all();
            drop(guard);
            if let Some(target) = target {
                let _ = self.handle.send_output_ack(target);
            }
        }
    }
}

/// Synchronized, cloneable `std::io::Write` half of an [`ExecdPipeIo`].
#[derive(Clone)]
pub struct ExecdPipeWriter {
    core: Arc<PipeStreamCore>,
    handle: Arc<ExecdExecutionHandle>,
}

impl ExecdPipeWriter {
    /// Write raw bytes to the child's stdin.
    pub fn write_input(&self, data: &[u8]) -> Result<(), String> {
        self.handle.write_input(data)
    }

    /// Atomically write one NDJSON line (appending `\n`).
    pub fn write_line(&self, line: &str) -> Result<(), String> {
        let mut bytes = Vec::with_capacity(line.len().saturating_add(1));
        bytes.extend_from_slice(line.as_bytes());
        bytes.push(b'\n');
        self.handle.write_input(&bytes)
    }

    /// Send an OS signal (or close on execd) to the child process.
    pub fn signal(&self, sig: i32) -> Result<(), String> {
        self.handle.signal(sig)
    }

    /// Terminate and close the child execution and wake any blocked readers.
    pub fn close(&self) -> Result<bool, String> {
        let res = self.handle.close();
        mark_pipe_eof(&self.core);
        res
    }

    /// Process id of the child, when known.
    #[must_use]
    pub fn pid(&self) -> Option<u32> {
        self.handle.pid()
    }

    /// Whether the execution has exited and reached EOF.
    #[must_use]
    pub fn is_eof(&self) -> bool {
        self.core.eof_flag.load(Ordering::Acquire)
    }

    /// Child exit code, once exited.
    #[must_use]
    pub fn exit_code(&self) -> Option<i32> {
        lock_unpoisoned(&self.core.state).exit_code
    }
}

impl Write for ExecdPipeWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.write_input(buf)
            .map(|()| buf.len())
            .map_err(|err| io::Error::new(io::ErrorKind::BrokenPipe, err))
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Public ProviderExecutor contract
// ---------------------------------------------------------------------------

/// Configuration for opening a structured provider session via [`ProviderExecutor`].
#[derive(Clone, Debug)]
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
    /// Optional approval policy (`never`, `on-request`, ...).
    pub approval_mode: Option<String>,
    /// Optional sandbox mode (`read-only`, `workspace-write`, ...).
    pub sandbox_mode: Option<String>,
    /// Optional reasoning effort override.
    pub reasoning_effort: Option<String>,
    /// MCP servers forwarded to ACP sessions when supported.
    pub mcp_servers: Vec<McpServer>,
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
            model: None,
            resume_session_id: None,
            command_override: None,
            args_override: None,
            env: BTreeMap::new(),
            approval_mode: None,
            sandbox_mode: None,
            reasoning_effort: None,
            mcp_servers: Vec::new(),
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

    /// Deliver a native mid-turn steer when the provider runtime supports it.
    fn steer_turn(&self, _turn_id: &str, _prompt: &str) -> Result<(), String> {
        Err("Native mid-turn steer is unsupported.".to_owned())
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

    /// Reload dynamic MCP servers configured for this session.
    fn reload_mcp(&self, _servers: &[Value]) -> Result<(), String> {
        Ok(())
    }

    /// Advertised session-level actions (`listThreadSessionActions`).
    fn session_actions(&self) -> Vec<Value> {
        Vec::new()
    }

    /// Invoke a provider session action (`invokeThreadSessionAction`).
    fn invoke_session_action(&self, action_id: &str, _payload: &Value) -> Result<Value, String> {
        Err(format!("Unknown session action: {action_id}"))
    }

    /// Close the session and terminate its underlying process/lease. Idempotent.
    fn close(&self) -> Result<(), String>;
}

/// Unified native executor bridging [`ProviderRuntimeDispatcher`],
/// [`ExecdClient`], and [`SidecarManager`] across all 10 [`RuntimeLane`]s.
pub struct ProviderExecutor {
    execd: Arc<ExecdClient>,
    sidecar: Arc<SidecarManager>,
    dispatcher: Arc<ProviderRuntimeDispatcher>,
    active_sessions: Mutex<Vec<Weak<dyn ProviderSessionHandle>>>,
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
        config: ProviderSessionConfig,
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
        sessions.retain(|weak| weak.strong_count() > 0);
        sessions.push(Arc::downgrade(&handle));
        Ok(handle)
    }

    /// Run a single prompt to completion, returning the assistant text output.
    pub fn run_one_shot(
        &self,
        provider_id: &str,
        cwd: &str,
        model: Option<&str>,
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
        if let Some(m) = model {
            config = config.with_model(m);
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

        let guard = lock_unpoisoned(&sink.state);
        if guard.completed_state.as_deref() == Some("failed")
            && let Some(err) = &guard.error
        {
            return Err(err.clone());
        }
        if guard.text.is_empty()
            && let Some(err) = &guard.error
        {
            return Err(err.clone());
        }
        Ok(guard.text.clone())
    }

    /// Close all active provider sessions and cleanly shut down the sidecar.
    /// Idempotent.
    pub fn clean_shutdown(&self) {
        if self.disposed.swap(true, Ordering::AcqRel) {
            return;
        }
        let handles: Vec<Arc<dyn ProviderSessionHandle>> = {
            let mut guard = lock_unpoisoned(&self.active_sessions);
            guard.drain(..).filter_map(|w| w.upgrade()).collect()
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
            guard.drain(..).filter_map(|w| w.upgrade()).collect()
        };
        for handle in handles {
            let _ = handle.close();
        }
    }
}

#[derive(Default)]
struct OneShotState {
    text: String,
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
}

impl ProviderEventSink for OneShotSink {
    fn on_runtime_event(&self, event: Value) {
        let Some(kind) = event.get("type").and_then(Value::as_str) else {
            return;
        };
        match kind {
            "content.delta" => {
                if event.get("stream").and_then(Value::as_str) == Some("assistant_text")
                    && let Some(delta) = event.get("delta").and_then(Value::as_str)
                {
                    let replace = event
                        .get("replace")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let mut guard = lock_unpoisoned(&self.state);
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

// ---------------------------------------------------------------------------
// Shared canonical event mapping & pending server request broker
// ---------------------------------------------------------------------------

struct CanonicalTurnMapper {
    thread_id: String,
    open_assistant_item_id: Option<String>,
    open_reasoning_item_id: Option<String>,
    open_plan_item_id: Option<String>,
    open_tools: HashMap<String, (String, String)>, // provider_tool_id -> (canonical_item_id, name)
}

impl CanonicalTurnMapper {
    fn new(thread_id: impl Into<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
            open_assistant_item_id: None,
            open_reasoning_item_id: None,
            open_plan_item_id: None,
            open_tools: HashMap::new(),
        }
    }

    fn emit_session_started(&self, sink: &dyn ProviderEventSink) {
        sink.on_runtime_event(json!({
            "type": "session.started",
            "threadId": self.thread_id,
        }));
    }

    fn emit_turn_started(&self, sink: &dyn ProviderEventSink, turn_id: &str) {
        sink.on_runtime_event(json!({
            "type": "turn.started",
            "threadId": self.thread_id,
            "turnId": turn_id,
        }));
    }

    fn emit_text_delta(&mut self, sink: &dyn ProviderEventSink, delta: &str) {
        if delta.is_empty() {
            return;
        }
        self.close_reasoning(sink);
        self.close_plan(sink);
        let item_id = match &self.open_assistant_item_id {
            Some(id) => id.clone(),
            None => {
                let id = format!("asst-{}", Uuid::new_v4());
                sink.on_runtime_event(json!({
                    "type": "item.started",
                    "threadId": self.thread_id,
                    "itemId": id,
                    "itemType": "assistant_message",
                    "payload": { "content": [] },
                }));
                self.open_assistant_item_id = Some(id.clone());
                id
            }
        };
        sink.on_runtime_event(json!({
            "type": "content.delta",
            "threadId": self.thread_id,
            "itemId": item_id,
            "stream": "assistant_text",
            "delta": delta,
        }));
    }

    fn emit_reasoning_delta(&mut self, sink: &dyn ProviderEventSink, delta: &str) {
        if delta.is_empty() {
            return;
        }
        self.close_assistant(sink);
        self.close_plan(sink);
        let item_id = match &self.open_reasoning_item_id {
            Some(id) => id.clone(),
            None => {
                let id = format!("reason-{}", Uuid::new_v4());
                sink.on_runtime_event(json!({
                    "type": "item.started",
                    "threadId": self.thread_id,
                    "itemId": id,
                    "itemType": "reasoning",
                    "payload": {},
                }));
                self.open_reasoning_item_id = Some(id.clone());
                id
            }
        };
        sink.on_runtime_event(json!({
            "type": "content.delta",
            "threadId": self.thread_id,
            "itemId": item_id,
            "stream": "reasoning_text",
            "delta": delta,
        }));
    }

    fn emit_plan_delta(&mut self, sink: &dyn ProviderEventSink, delta: &str) {
        if delta.is_empty() {
            return;
        }
        self.close_assistant(sink);
        self.close_reasoning(sink);
        let item_id = match &self.open_plan_item_id {
            Some(id) => id.clone(),
            None => {
                let id = format!("plan-{}", Uuid::new_v4());
                sink.on_runtime_event(json!({
                    "type": "item.started",
                    "threadId": self.thread_id,
                    "itemId": id,
                    "itemType": "plan",
                    "payload": { "steps": [] },
                }));
                self.open_plan_item_id = Some(id.clone());
                id
            }
        };
        sink.on_runtime_event(json!({
            "type": "content.delta",
            "threadId": self.thread_id,
            "itemId": item_id,
            "stream": "plan_text",
            "delta": delta,
        }));
    }

    fn emit_tool_call(
        &mut self,
        sink: &dyn ProviderEventSink,
        provider_tool_id: &str,
        name: &str,
        status: &str,
        args: Option<Value>,
        result: Option<Value>,
    ) {
        self.close_assistant(sink);
        self.close_reasoning(sink);
        self.close_plan(sink);

        let is_terminal = matches!(status, "success" | "error");
        if let Some((item_id, existing_name)) = self.open_tools.get(provider_tool_id).cloned() {
            let effective_name = if name.is_empty() {
                existing_name
            } else {
                name.to_owned()
            };
            let mut payload = json!({
                "name": effective_name,
                "status": status,
            });
            if let Some(a) = args {
                payload["args"] = a;
            }
            if let Some(r) = result {
                payload["result"] = r;
            }
            if is_terminal {
                sink.on_runtime_event(json!({
                    "type": "item.completed",
                    "threadId": self.thread_id,
                    "itemId": item_id,
                    "payload": payload,
                }));
                self.open_tools.remove(provider_tool_id);
            } else {
                sink.on_runtime_event(json!({
                    "type": "item.updated",
                    "threadId": self.thread_id,
                    "itemId": item_id,
                    "payload": payload,
                }));
            }
            return;
        }

        let item_id = format!("tool-{}", Uuid::new_v4());
        let effective_name = if name.is_empty() { "tool" } else { name };
        let mut start_payload = json!({
            "name": effective_name,
            "status": if is_terminal { "running" } else { status },
        });
        if let Some(a) = &args {
            start_payload["args"] = a.clone();
        }
        sink.on_runtime_event(json!({
            "type": "item.started",
            "threadId": self.thread_id,
            "itemId": item_id,
            "itemType": "tool_call",
            "payload": start_payload,
        }));

        if is_terminal {
            let mut complete_payload = json!({
                "name": effective_name,
                "status": status,
            });
            if let Some(a) = args {
                complete_payload["args"] = a;
            }
            if let Some(r) = result {
                complete_payload["result"] = r;
            }
            sink.on_runtime_event(json!({
                "type": "item.completed",
                "threadId": self.thread_id,
                "itemId": item_id,
                "payload": complete_payload,
            }));
        } else {
            self.open_tools.insert(
                provider_tool_id.to_owned(),
                (item_id, effective_name.to_owned()),
            );
        }
    }

    fn close_assistant(&mut self, sink: &dyn ProviderEventSink) {
        if let Some(item_id) = self.open_assistant_item_id.take() {
            sink.on_runtime_event(json!({
                "type": "item.completed",
                "threadId": self.thread_id,
                "itemId": item_id,
            }));
        }
    }

    fn close_reasoning(&mut self, sink: &dyn ProviderEventSink) {
        if let Some(item_id) = self.open_reasoning_item_id.take() {
            sink.on_runtime_event(json!({
                "type": "item.completed",
                "threadId": self.thread_id,
                "itemId": item_id,
            }));
        }
    }

    fn close_plan(&mut self, sink: &dyn ProviderEventSink) {
        if let Some(item_id) = self.open_plan_item_id.take() {
            sink.on_runtime_event(json!({
                "type": "item.completed",
                "threadId": self.thread_id,
                "itemId": item_id,
            }));
        }
    }

    fn close_open_items(&mut self, sink: &dyn ProviderEventSink, failed: bool) {
        self.close_assistant(sink);
        self.close_reasoning(sink);
        self.close_plan(sink);
        let status = if failed { "error" } else { "success" };
        for (_, (item_id, name)) in self.open_tools.drain() {
            sink.on_runtime_event(json!({
                "type": "item.completed",
                "threadId": self.thread_id,
                "itemId": item_id,
                "payload": { "name": name, "status": status },
            }));
        }
    }

    fn emit_turn_completed(&mut self, sink: &dyn ProviderEventSink, turn_id: &str, state: &str) {
        let failed = matches!(state, "failed" | "interrupted" | "cancelled");
        self.close_open_items(sink, failed);
        sink.on_runtime_event(json!({
            "type": "turn.completed",
            "threadId": self.thread_id,
            "turnId": turn_id,
            "state": state,
        }));
        sink.on_turn_completed(turn_id, Some(state));
    }

    fn emit_error(&self, sink: &dyn ProviderEventSink, message: &str) {
        sink.on_runtime_event(json!({
            "type": "error",
            "threadId": self.thread_id,
            "message": message,
        }));
    }
}

fn emit_session_exited_once(
    emitted: &AtomicBool,
    sink: &dyn ProviderEventSink,
    thread_id: &str,
    reason: Option<&str>,
) {
    if emitted.swap(true, Ordering::AcqRel) {
        return;
    }
    let mut ev = json!({
        "type": "session.exited",
        "threadId": thread_id,
    });
    if let Some(r) = reason {
        ev["reason"] = json!(r);
    }
    sink.on_runtime_event(ev);
    sink.on_exit(None, reason);
}

struct PendingRequestBroker {
    thread_id: String,
    sink: Arc<dyn ProviderEventSink>,
    waiters: Mutex<WaiterMap>,
}

impl PendingRequestBroker {
    fn new(thread_id: impl Into<String>, sink: Arc<dyn ProviderEventSink>) -> Arc<Self> {
        Arc::new(Self {
            thread_id: thread_id.into(),
            sink,
            waiters: Mutex::new(HashMap::new()),
        })
    }

    fn ask(
        &self,
        request_type: &str,
        summary: &str,
        details: Option<Value>,
        options: Option<Value>,
    ) -> Option<Value> {
        let request_id = format!("req-{}", Uuid::new_v4());
        let (tx, rx) = mpsc::channel::<Value>();
        lock_unpoisoned(&self.waiters).insert(request_id.clone(), tx);

        let mut payload = json!({ "summary": summary });
        if let Some(d) = details {
            payload["details"] = d;
        }
        if let Some(opts) = options {
            payload["options"] = opts;
        }
        self.sink.on_runtime_event(json!({
            "type": "request.opened",
            "threadId": self.thread_id,
            "requestId": request_id,
            "requestType": request_type,
            "payload": payload,
        }));

        match rx.recv() {
            Ok(val) => {
                if val.get("__cancelled").and_then(Value::as_bool) == Some(true) {
                    None
                } else {
                    Some(val)
                }
            }
            Err(_) => {
                lock_unpoisoned(&self.waiters).remove(&request_id);
                None
            }
        }
    }

    fn resolve(&self, request_id: &str, response: Value) -> Result<(), String> {
        let tx = lock_unpoisoned(&self.waiters)
            .remove(request_id)
            .ok_or_else(|| format!("unknown or already resolved server request: {request_id}"))?;
        let outcome = if response.get("cancelled").and_then(Value::as_bool) == Some(true) {
            "cancelled"
        } else if response
            .get("optionId")
            .and_then(Value::as_str)
            .is_some_and(|id| {
                let lower = id.to_ascii_lowercase();
                lower.contains("deny") || lower.contains("decline") || lower.contains("reject")
            })
        {
            "declined"
        } else if response.get("answers").is_some() {
            "answered"
        } else {
            "accepted"
        };
        self.sink.on_runtime_event(json!({
            "type": "request.resolved",
            "threadId": self.thread_id,
            "requestId": request_id,
            "outcome": outcome,
        }));
        let _ = tx.send(response);
        Ok(())
    }

    fn cancel_all(&self) {
        let drained: Vec<(String, mpsc::Sender<Value>)> =
            lock_unpoisoned(&self.waiters).drain().collect();
        for (request_id, tx) in drained {
            self.sink.on_runtime_event(json!({
                "type": "request.resolved",
                "threadId": self.thread_id,
                "requestId": request_id,
                "outcome": "cancelled",
            }));
            let _ = tx.send(json!({ "__cancelled": true }));
        }
    }
}

// ---------------------------------------------------------------------------
// ACP lanes (Class 1 ACP, AntigravityAcp, GrokAcp) + HostAcpHandler
// ---------------------------------------------------------------------------

struct AcpTerminalState {
    output: Vec<u8>,
    truncated: bool,
    exit_code: Option<i32>,
    exited: bool,
}

struct AcpManagedTerminal {
    state: Mutex<AcpTerminalState>,
    cv: Condvar,
    handle: Mutex<Option<Arc<ExecdExecutionHandle>>>,
    output_limit: usize,
}

struct AcpTerminalRegistry {
    execd: Arc<ExecdClient>,
    default_cwd: String,
    terminals: Mutex<HashMap<String, Arc<AcpManagedTerminal>>>,
}

impl AcpTerminalRegistry {
    fn new(execd: Arc<ExecdClient>, default_cwd: impl Into<String>) -> Arc<Self> {
        Arc::new(Self {
            execd,
            default_cwd: default_cwd.into(),
            terminals: Mutex::new(HashMap::new()),
        })
    }

    fn create(&self, params: &Value) -> Result<Value, RpcError> {
        let command = params
            .get("command")
            .and_then(Value::as_str)
            .filter(|c| !c.trim().is_empty())
            .ok_or_else(|| RpcError::new(-32602, "terminal/create requires non-empty command"))?;
        let args: Vec<String> = params
            .get("args")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let cwd = params
            .get("cwd")
            .and_then(Value::as_str)
            .filter(|c| !c.trim().is_empty())
            .unwrap_or(&self.default_cwd);
        let output_limit = params
            .get("outputByteLimit")
            .and_then(Value::as_u64)
            .and_then(|v| usize::try_from(v).ok())
            .filter(|&v| v > 0)
            .unwrap_or(DEFAULT_ACP_TERMINAL_OUTPUT_LIMIT);

        let mut env = super::binary_exec::collect_sanitized_env_with_merged_path();
        if let Some(arr) = params.get("env").and_then(Value::as_array) {
            for item in arr {
                if let (Some(k), Some(v)) = (
                    item.get("name").and_then(Value::as_str),
                    item.get("value").and_then(Value::as_str),
                ) {
                    env.insert(k.to_owned(), v.to_owned());
                }
            }
        }

        let terminal_id = format!("term-{}", Uuid::new_v4());
        let term = Arc::new(AcpManagedTerminal {
            state: Mutex::new(AcpTerminalState {
                output: Vec::new(),
                truncated: false,
                exit_code: None,
                exited: false,
            }),
            cv: Condvar::new(),
            handle: Mutex::new(None),
            output_limit,
        });

        let out_term = Arc::clone(&term);
        let exit_term = Arc::clone(&term);
        let callbacks = ExecutionCallbacks::new(
            move |chunk| {
                let mut guard = lock_unpoisoned(&out_term.state);
                let avail = out_term.output_limit.saturating_sub(guard.output.len());
                if avail > 0 {
                    let take = chunk.data.len().min(avail);
                    guard.output.extend_from_slice(&chunk.data[..take]);
                    if take < chunk.data.len() {
                        guard.truncated = true;
                    }
                } else if !chunk.data.is_empty() {
                    guard.truncated = true;
                }
            },
            move |code| {
                let mut guard = lock_unpoisoned(&exit_term.state);
                guard.exited = true;
                guard.exit_code = code;
                exit_term.cv.notify_all();
            },
        );

        let (resolved_cmd, resolved_args) =
            super::binary_exec::resolve_launch_command(command, &args);
        let mut start_params =
            ExecdStartParams::new(format!("acp:{terminal_id}"), resolved_cmd, cwd);
        start_params.mode = StartMode::Pipe;
        start_params.args = resolved_args;
        start_params.env = env;

        let exec_handle = self
            .execd
            .open_execution(start_params, callbacks)
            .map_err(|err| RpcError::new(-32000, err))?;
        *lock_unpoisoned(&term.handle) = Some(exec_handle);
        lock_unpoisoned(&self.terminals).insert(terminal_id.clone(), term);
        Ok(json!({ "terminalId": terminal_id }))
    }

    fn get(&self, params: &Value) -> Result<Arc<AcpManagedTerminal>, RpcError> {
        let id = params
            .get("terminalId")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::new(-32602, "missing terminalId"))?;
        lock_unpoisoned(&self.terminals)
            .get(id)
            .cloned()
            .ok_or_else(|| RpcError::new(-32000, format!("unknown terminalId: {id}")))
    }

    fn output(&self, params: &Value) -> Result<Value, RpcError> {
        let term = self.get(params)?;
        let guard = lock_unpoisoned(&term.state);
        let text = String::from_utf8_lossy(&guard.output).into_owned();
        let mut out = json!({
            "output": text,
            "truncated": guard.truncated,
        });
        if guard.exited {
            out["exitStatus"] = json!({
                "exitCode": guard.exit_code.unwrap_or(0),
                "signal": Value::Null,
            });
        }
        Ok(out)
    }

    fn wait_for_exit(&self, params: &Value) -> Result<Value, RpcError> {
        let term = self.get(params)?;
        let deadline = Instant::now() + ACP_TERMINAL_WAIT_TIMEOUT;
        let mut guard = lock_unpoisoned(&term.state);
        while !guard.exited {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(RpcError::new(-32000, "terminal/wait_for_exit timed out"));
            }
            let (next, _) = term
                .cv
                .wait_timeout(guard, remaining)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard = next;
        }
        Ok(json!({
            "exitCode": guard.exit_code.unwrap_or(0),
            "signal": Value::Null,
        }))
    }

    fn kill(&self, params: &Value) -> Result<Value, RpcError> {
        let term = self.get(params)?;
        if let Some(handle) = lock_unpoisoned(&term.handle).as_ref() {
            let _ = handle.close();
        }
        Ok(json!({}))
    }

    fn release(&self, params: &Value) -> Result<Value, RpcError> {
        let id = params
            .get("terminalId")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::new(-32602, "missing terminalId"))?;
        if let Some(term) = lock_unpoisoned(&self.terminals).remove(id)
            && let Some(handle) = lock_unpoisoned(&term.handle).take()
        {
            let _ = handle.close();
        }
        Ok(json!({}))
    }

    fn close_all(&self) {
        let drained: Vec<Arc<AcpManagedTerminal>> = lock_unpoisoned(&self.terminals)
            .drain()
            .map(|(_, t)| t)
            .collect();
        for term in drained {
            if let Some(handle) = lock_unpoisoned(&term.handle).take() {
                let _ = handle.close();
            }
        }
    }
}

struct HostAcpHandler {
    broker: Arc<PendingRequestBroker>,
    terminals: Arc<AcpTerminalRegistry>,
}

impl AcpClientHandler for HostAcpHandler {
    fn request_permission(&mut self, params: Value) -> Result<Value, RpcError> {
        let tool_call = params.get("toolCall").unwrap_or(&Value::Null);
        let title = tool_call
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let kind = tool_call
            .get("kind")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let raw_input = tool_call.get("rawInput").cloned();

        let request_type = classify_acp_request_type(kind, title, raw_input.as_ref());
        let summary = title.or(kind).unwrap_or("Approval requested");
        let details = json!({
            "toolName": title.or(kind).unwrap_or("tool"),
            "input": raw_input.unwrap_or(Value::Null),
        });
        let options = params
            .get("options")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|opt| {
                        let option_id = opt.get("optionId").and_then(Value::as_str)?;
                        let label = opt.get("name").and_then(Value::as_str).unwrap_or(option_id);
                        Some(json!({ "optionId": option_id, "label": label }))
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();

        let response = self.broker.ask(
            request_type,
            summary,
            Some(details),
            Some(Value::Array(options)),
        );
        let Some(resp) = response else {
            return Ok(json!({ "outcome": { "outcome": "cancelled" } }));
        };
        if resp.get("outcome").is_some() {
            return Ok(resp);
        }
        if let Some(option_id) = resp
            .get("optionId")
            .and_then(Value::as_str)
            .or_else(|| resp.as_str())
        {
            return Ok(json!({
                "outcome": {
                    "outcome": "selected",
                    "optionId": option_id,
                }
            }));
        }
        Ok(json!({ "outcome": { "outcome": "cancelled" } }))
    }

    fn fs_read_text_file(&mut self, params: Value) -> Result<Value, RpcError> {
        let path_str = params
            .get("path")
            .and_then(Value::as_str)
            .filter(|p| !p.trim().is_empty())
            .ok_or_else(|| RpcError::new(-32602, "fs/read_text_file requires path"))?;
        let text = std::fs::read_to_string(path_str)
            .map_err(|err| RpcError::new(-32000, format!("failed to read {path_str}: {err}")))?;
        let line_start = params
            .get("line")
            .and_then(Value::as_u64)
            .and_then(|v| usize::try_from(v).ok())
            .unwrap_or(1)
            .saturating_sub(1);
        let limit = params
            .get("limit")
            .and_then(Value::as_u64)
            .and_then(|v| usize::try_from(v).ok());
        let content = if line_start > 0 || limit.is_some() {
            let mut lines = text.lines().skip(line_start);
            let collected: Vec<&str> = match limit {
                Some(n) => lines.by_ref().take(n).collect(),
                None => lines.collect(),
            };
            collected.join("\n")
        } else {
            text
        };
        Ok(json!({ "content": content }))
    }

    fn fs_write_text_file(&mut self, params: Value) -> Result<Value, RpcError> {
        let path_str = params
            .get("path")
            .and_then(Value::as_str)
            .filter(|p| !p.trim().is_empty())
            .ok_or_else(|| RpcError::new(-32602, "fs/write_text_file requires path"))?;
        let content = params
            .get("content")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::new(-32602, "fs/write_text_file requires content"))?;
        let path = Path::new(path_str);
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            let _ = std::fs::create_dir_all(parent);
        }
        std::fs::write(path, content)
            .map_err(|err| RpcError::new(-32000, format!("failed to write {path_str}: {err}")))?;
        Ok(json!({}))
    }

    fn terminal_create(&mut self, params: Value) -> Result<Value, RpcError> {
        self.terminals.create(&params)
    }

    fn terminal_output(&mut self, params: Value) -> Result<Value, RpcError> {
        self.terminals.output(&params)
    }

    fn terminal_wait_for_exit(&mut self, params: Value) -> Result<Value, RpcError> {
        self.terminals.wait_for_exit(&params)
    }

    fn terminal_kill(&mut self, params: Value) -> Result<Value, RpcError> {
        self.terminals.kill(&params)
    }

    fn terminal_release(&mut self, params: Value) -> Result<Value, RpcError> {
        self.terminals.release(&params)
    }
}

fn classify_acp_request_type(
    kind: Option<&str>,
    title: Option<&str>,
    raw_input: Option<&Value>,
) -> &'static str {
    if raw_input
        .and_then(|v| v.get("command"))
        .and_then(Value::as_str)
        .is_some()
    {
        return "command_execution_approval";
    }
    let k = kind.unwrap_or("").to_ascii_lowercase();
    let t = title.unwrap_or("").to_ascii_lowercase();
    if k == "execute" || k == "shell" || t.starts_with("run") || t.starts_with("exec") {
        return "command_execution_approval";
    }
    if k == "edit" || t.contains("edit") || t.contains("patch") {
        return "apply_patch_approval";
    }
    if k == "write" || t.contains("write") {
        return "file_change_approval";
    }
    "tool_call_approval"
}

fn map_acp_session_update(
    update: &SessionUpdate,
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
) {
    match &update.kind {
        SessionUpdateKind::AgentMessageChunk(block) => {
            if let ContentBlock::Text { text } = block {
                mapper.emit_text_delta(sink, text);
            }
        }
        SessionUpdateKind::AgentThoughtChunk(block) => {
            if let ContentBlock::Text { text } = block {
                mapper.emit_reasoning_delta(sink, text);
            }
        }
        SessionUpdateKind::ToolCall { tool_call_id }
        | SessionUpdateKind::ToolCallUpdate { tool_call_id } => {
            let title = update
                .payload
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("");
            let kind = update
                .payload
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("");
            let name = if !title.is_empty() {
                title
            } else if !kind.is_empty() {
                kind
            } else {
                "tool"
            };
            let raw_status = update
                .payload
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("in_progress");
            let status = match raw_status {
                "completed" | "success" => "success",
                "failed" | "error" | "cancelled" => "error",
                _ => "running",
            };
            let args = update.payload.get("rawInput").cloned();
            let result = update
                .payload
                .get("rawOutput")
                .cloned()
                .or_else(|| update.payload.get("content").cloned());
            mapper.emit_tool_call(sink, tool_call_id, name, status, args, result);
        }
        SessionUpdateKind::Other(kind) => {
            if kind == "plan"
                && let Some(text) = update.payload.get("text").and_then(Value::as_str)
            {
                mapper.emit_plan_delta(sink, text);
            }
        }
    }
}

fn acp_stop_reason_to_turn_state(stop_reason: &str) -> &'static str {
    match stop_reason {
        "cancelled" => "cancelled",
        "interrupted" => "interrupted",
        "refusal" | "error" | "failed" => "failed",
        _ => "completed",
    }
}

enum AcpBackend<R, W> {
    Generic(AcpClient<R, W>),
    Antigravity(AntigravityClient<R, W>),
    Grok(GrokClient<R, W>),
}

impl<R: Read, W: Write> AcpBackend<R, W> {
    fn initialize_with_capabilities(
        &mut self,
        client_name: &str,
        client_version: &str,
        capabilities: AcpClientCapabilities,
    ) -> Result<InitializeResponse, String> {
        match self {
            Self::Generic(client) => client
                .initialize_with_capabilities(
                    &ClientInfo::new(client_name, client_version),
                    capabilities,
                )
                .map_err(|err| err.to_string()),
            Self::Antigravity(client) => client
                .initialize_with_capabilities(client_name, client_version, capabilities)
                .map_err(|err| err.to_string()),
            Self::Grok(client) => client
                .initialize_with_capabilities(client_name, client_version, capabilities)
                .map_err(|err| err.to_string()),
        }
    }

    fn open_or_resume_session(
        &mut self,
        init: &InitializeResponse,
        cwd: &str,
        mcp_servers: &[McpServer],
        resume_session_id: Option<&str>,
        handler: &mut dyn AcpClientHandler,
    ) -> Result<String, String> {
        if let Some(sid) = resume_session_id {
            let mut ignore = |_: &SessionUpdate| {};
            if init
                .agent_capabilities
                .session_capabilities
                .supports_resume()
            {
                let outcome = match self {
                    Self::Generic(c) => c
                        .session_resume_with_handler(sid, cwd, mcp_servers, &mut ignore, handler)
                        .map_err(|e| e.to_string()),
                    Self::Antigravity(c) => c
                        .resume_session_with_handler(sid, cwd, mcp_servers, &mut ignore, handler)
                        .map_err(|e| e.to_string()),
                    Self::Grok(c) => c
                        .resume_session_with_handler(sid, cwd, mcp_servers, &mut ignore, handler)
                        .map_err(|e| e.to_string()),
                };
                if let Ok(SessionOpenOutcome { session_id, .. }) = outcome {
                    return Ok(session_id);
                }
            }
            if init.agent_capabilities.load_session {
                let outcome = match self {
                    Self::Generic(c) => c
                        .session_load_with_handler(sid, cwd, mcp_servers, &mut ignore, handler)
                        .map_err(|e| e.to_string()),
                    Self::Antigravity(c) => c
                        .load_session_with_handler(sid, cwd, mcp_servers, &mut ignore, handler)
                        .map_err(|e| e.to_string()),
                    Self::Grok(c) => c
                        .load_session_with_handler(sid, cwd, mcp_servers, &mut ignore, handler)
                        .map_err(|e| e.to_string()),
                };
                if let Ok(SessionOpenOutcome { session_id, .. }) = outcome {
                    return Ok(session_id);
                }
            }
        }
        match self {
            Self::Generic(c) => c.session_new(cwd, mcp_servers).map_err(|e| e.to_string()),
            Self::Antigravity(c) => c.start_session(cwd, mcp_servers).map_err(|e| e.to_string()),
            Self::Grok(c) => c.start_session(cwd, mcp_servers).map_err(|e| e.to_string()),
        }
    }

    fn send_prompt_with_handler(
        &mut self,
        session_id: &str,
        prompt: &str,
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
    ) -> Result<(PromptResponse, bool), String> {
        match self {
            Self::Generic(c) => c
                .session_prompt_with_handler(
                    session_id,
                    &[ContentBlock::text(prompt)],
                    on_update,
                    handler,
                )
                .map(|r| (r, false))
                .map_err(|e| (matches!(e, AcpClientError::Closed), e.to_string())),
            Self::Antigravity(c) => c
                .send_prompt_with_handler(session_id, prompt, on_update, handler)
                .map(|r| (r, false))
                .map_err(|e| {
                    (
                        matches!(e, AntigravityClientError::Acp(AcpClientError::Closed)),
                        e.to_string(),
                    )
                }),
            Self::Grok(c) => c
                .send_prompt_with_handler(session_id, prompt, on_update, handler)
                .map(|r| (r, false))
                .map_err(|e| {
                    (
                        matches!(e, GrokClientError::Acp(AcpClientError::Closed)),
                        e.to_string(),
                    )
                }),
        }
        .map_err(|(_closed, msg)| msg)
    }

    fn oob_waiters(&self) -> Option<OobResponseWaiters> {
        match self {
            Self::Generic(c) => Some(c.oob_waiters()),
            Self::Antigravity(_) | Self::Grok(_) => None,
        }
    }

    fn close_session(&mut self, session_id: &str) {
        match self {
            Self::Generic(c) => {
                let _ = c.session_close(session_id);
            }
            Self::Antigravity(c) => {
                let _ = c.close_session(session_id);
            }
            Self::Grok(c) => {
                let _ = c.close_session(session_id);
            }
        }
    }
}

enum WorkerCommand {
    Prompt {
        turn_id: String,
        prompt: String,
    },
    Rollback {
        num_turns: u64,
        reply: mpsc::Sender<Result<(), String>>,
    },
    Close,
}

type CancelSessionFn =
    Box<dyn Fn(&ExecdPipeWriter, Option<&str>, Option<&str>) -> Result<(), String> + Send + Sync>;
type SteerSessionFn =
    Box<dyn Fn(&ExecdPipeWriter, Option<&str>, &str, &str) -> Result<(), String> + Send + Sync>;
type RollbackSessionFn = Box<dyn Fn(u64) -> Result<(), String> + Send + Sync>;
type CreateAnchorFn = Box<dyn Fn(u64) -> Result<Option<Value>, String> + Send + Sync>;
type RestoreAnchorFn = Box<dyn Fn(&Value) -> Result<(), String> + Send + Sync>;

fn send_oob_steer_line(
    writer: &ExecdPipeWriter,
    waiters: &OobResponseWaiters,
    steer_id: &str,
    line: &str,
) -> Result<(), String> {
    let (tx, rx) = mpsc::channel();
    lock_unpoisoned(waiters).insert(steer_id.to_owned(), tx);
    if let Err(err) = writer.write_line(line) {
        lock_unpoisoned(waiters).remove(steer_id);
        return Err(err);
    }
    match rx.recv_timeout(Duration::from_secs(15)) {
        Ok(res) => res.map(|_| ()),
        Err(mpsc::RecvTimeoutError::Timeout) => {
            lock_unpoisoned(waiters).remove(steer_id);
            Err(format!(
                "timed out waiting for steer acknowledgement ({steer_id})"
            ))
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            lock_unpoisoned(waiters).remove(steer_id);
            Err("provider session closed before acknowledging steer".to_owned())
        }
    }
}

struct StdioSessionHandle {
    provider_id: String,
    thread_id: String,
    session_id: Arc<Mutex<Option<String>>>,
    lane: RuntimeLane,
    tx: Mutex<Option<mpsc::Sender<WorkerCommand>>>,
    worker: Mutex<Option<JoinHandle<()>>>,
    broker: Arc<PendingRequestBroker>,
    pipe_writer: ExecdPipeWriter,
    cancel_fn: CancelSessionFn,
    steer_fn: Option<SteerSessionFn>,
    rollback_fn: Option<RollbackSessionFn>,
    create_anchor_fn: Option<CreateAnchorFn>,
    restore_anchor_fn: Option<RestoreAnchorFn>,
    active_turn_id: Mutex<Option<String>>,
    cancel_requested: Arc<AtomicBool>,
    closed: AtomicBool,
    exited_emitted: Arc<AtomicBool>,
    sink: Arc<dyn ProviderEventSink>,
    on_close_hook: Option<Box<dyn Fn() + Send + Sync>>,
}

impl ProviderSessionHandle for StdioSessionHandle {
    fn provider_id(&self) -> &str {
        &self.provider_id
    }

    fn thread_id(&self) -> &str {
        &self.thread_id
    }

    fn session_id(&self) -> Option<String> {
        lock_unpoisoned(&self.session_id).clone()
    }

    fn lane(&self) -> RuntimeLane {
        self.lane
    }

    fn send_prompt(&self, turn_id: &str, prompt: &str) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("provider session is closed".to_owned());
        }
        if turn_id.trim().is_empty() || prompt.trim().is_empty() {
            return Err("turn_id and prompt must not be empty".to_owned());
        }
        self.cancel_requested.store(false, Ordering::Release);
        *lock_unpoisoned(&self.active_turn_id) = Some(turn_id.to_owned());
        let tx = lock_unpoisoned(&self.tx)
            .as_ref()
            .cloned()
            .ok_or_else(|| "provider session worker is stopped".to_owned())?;
        tx.send(WorkerCommand::Prompt {
            turn_id: turn_id.to_owned(),
            prompt: prompt.to_owned(),
        })
        .map_err(|_| "provider session worker exited".to_owned())
    }

    fn steer_turn(&self, turn_id: &str, prompt: &str) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("provider session is closed".to_owned());
        }
        if turn_id.trim().is_empty() || prompt.trim().is_empty() {
            return Err("turn_id and prompt must not be empty".to_owned());
        }
        let Some(steer_fn) = &self.steer_fn else {
            return Err("Native mid-turn steer is unsupported.".to_owned());
        };
        let session_id = lock_unpoisoned(&self.session_id).clone();
        steer_fn(&self.pipe_writer, session_id.as_deref(), turn_id, prompt)
    }

    fn create_revert_anchor(&self, num_turns: u64) -> Result<Option<Value>, String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("provider session is closed".to_owned());
        }
        match &self.create_anchor_fn {
            Some(f) => f(num_turns),
            None => Ok(None),
        }
    }

    fn restore_revert_anchor(&self, anchor: &Value) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("provider session is closed".to_owned());
        }
        match &self.restore_anchor_fn {
            Some(f) => f(anchor),
            None => Err("This provider does not support revert anchors.".to_owned()),
        }
    }

    fn rollback(&self, num_turns: u64) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("provider session is closed".to_owned());
        }
        match &self.rollback_fn {
            Some(f) => f(num_turns),
            None => Err("This provider does not support conversation rollback.".to_owned()),
        }
    }

    fn cancel(&self) -> Result<(), String> {
        self.cancel_requested.store(true, Ordering::Release);
        self.broker.cancel_all();
        let session_id = lock_unpoisoned(&self.session_id).clone();
        let active_turn = lock_unpoisoned(&self.active_turn_id).clone();
        (self.cancel_fn)(
            &self.pipe_writer,
            session_id.as_deref(),
            active_turn.as_deref(),
        )
    }

    fn respond_server_request(&self, request_id: &str, response: Value) -> Result<(), String> {
        self.broker.resolve(request_id, response)
    }

    fn close(&self) -> Result<(), String> {
        if self.closed.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        self.broker.cancel_all();
        if let Some(tx) = lock_unpoisoned(&self.tx).take() {
            let _ = tx.send(WorkerCommand::Close);
        }
        if let Some(hook) = &self.on_close_hook {
            hook();
        }
        let _ = self.pipe_writer.close();
        if let Some(worker) = lock_unpoisoned(&self.worker).take() {
            let _ = worker.join();
        }
        emit_session_exited_once(
            &self.exited_emitted,
            self.sink.as_ref(),
            &self.thread_id,
            None,
        );
        Ok(())
    }
}

impl Drop for StdioSessionHandle {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

fn spawn_pipe_for_config(
    execd: &ExecdClient,
    scope_prefix: &str,
    command: &str,
    args: Vec<String>,
    config: &ProviderSessionConfig,
    extra_env: BTreeMap<String, String>,
) -> Result<ExecdPipeIo, String> {
    let (resolved_cmd, resolved_args) = super::binary_exec::resolve_launch_command(command, &args);
    let mut params = ExecdStartParams::new(
        format!("{scope_prefix}:{}", config.thread_id),
        resolved_cmd,
        &config.cwd,
    );
    params.mode = StartMode::Pipe;
    params.args = resolved_args;
    params.env = super::binary_exec::collect_sanitized_env_with_merged_path();
    for (k, v) in extra_env {
        params.env.insert(k, v);
    }
    for (k, v) in &config.env {
        params.env.insert(k.clone(), v.clone());
    }
    ExecdPipeIo::open(execd, params)
}

fn open_acp_session(
    execd: &Arc<ExecdClient>,
    lane: RuntimeLane,
    manifest: Option<&AcpProviderManifest>,
    config: &ProviderSessionConfig,
    sink: Arc<dyn ProviderEventSink>,
) -> Result<Arc<dyn ProviderSessionHandle>, String> {
    let mut extra_env = BTreeMap::new();
    let (command, args) = match lane {
        RuntimeLane::Acp => {
            let m = manifest.ok_or_else(|| "missing ACP manifest".to_owned())?;
            let bin = config
                .command_override
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(m.binary.as_str());
            if bin.is_empty() {
                return Err(format!(
                    "provider '{}' has no fixed binary and requires command_override",
                    m.id
                ));
            }
            let args = config
                .args_override
                .clone()
                .unwrap_or_else(|| m.acp_args.clone());
            (bin.to_owned(), args)
        }
        RuntimeLane::AntigravityAcp => {
            let mut launch = AntigravityLaunchConfig::new().with_cwd(&config.cwd);
            if let Some(cmd) = config
                .command_override
                .as_deref()
                .filter(|s| !s.trim().is_empty())
            {
                launch = launch.with_binary(cmd);
            }
            extra_env.insert(
                ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV.0.to_owned(),
                ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV.1.to_owned(),
            );
            let args = config
                .args_override
                .clone()
                .unwrap_or_else(|| launch.args());
            (launch.binary, args)
        }
        RuntimeLane::GrokAcp => {
            let mut launch = GrokLaunchConfig::new().with_cwd(&config.cwd);
            if let Some(cmd) = config
                .command_override
                .as_deref()
                .filter(|s| !s.trim().is_empty())
            {
                launch = launch.with_binary(cmd);
            }
            if let Some(model) = &config.model {
                launch = launch.with_model(model);
            }
            if let Some(effort) = &config.reasoning_effort {
                launch = launch.with_reasoning_effort(effort);
            }
            if config.approval_mode.as_deref() == Some("never") {
                launch = launch.with_always_approve(true);
            }
            let args = config
                .args_override
                .clone()
                .unwrap_or_else(|| launch.args());
            (launch.binary, args)
        }
        _ => return Err(format!("unsupported ACP lane: {lane:?}")),
    };

    let pipe = spawn_pipe_for_config(execd, "acp", &command, args, config, extra_env)?;
    let (reader, writer) = pipe.split();
    let writer_for_handle = writer.clone();

    let mut backend = match lane {
        RuntimeLane::Acp => AcpBackend::Generic(AcpClient::new(reader, writer)),
        RuntimeLane::AntigravityAcp => {
            AcpBackend::Antigravity(AntigravityClient::new(reader, writer))
        }
        RuntimeLane::GrokAcp => AcpBackend::Grok(GrokClient::new(reader, writer)),
        _ => return Err(format!("unsupported ACP lane: {lane:?}")),
    };

    let broker = PendingRequestBroker::new(&config.thread_id, Arc::clone(&sink));
    let terminals = AcpTerminalRegistry::new(Arc::clone(execd), &config.cwd);
    let mut handler = HostAcpHandler {
        broker: Arc::clone(&broker),
        terminals: Arc::clone(&terminals),
    };

    let init = backend
        .initialize_with_capabilities(
            &config.client_name,
            &config.client_version,
            AcpClientCapabilities::all(),
        )
        .inspect_err(|_| {
            let _ = writer_for_handle.close();
        })?;
    let acp_session_id = backend
        .open_or_resume_session(
            &init,
            &config.cwd,
            &config.mcp_servers,
            config.resume_session_id.as_deref(),
            &mut handler,
        )
        .inspect_err(|_| {
            let _ = writer_for_handle.close();
        })?;

    let acp_oob_waiters = backend.oob_waiters();
    let supports_steering = manifest.is_some_and(|m| m.supports_steering);
    let mut mapper = CanonicalTurnMapper::new(&config.thread_id);
    mapper.emit_session_started(sink.as_ref());

    let (tx, rx) = mpsc::channel::<WorkerCommand>();
    let exited_emitted = Arc::new(AtomicBool::new(false));
    let cancel_requested = Arc::new(AtomicBool::new(false));

    let worker_sink = Arc::clone(&sink);
    let worker_thread_id = config.thread_id.clone();
    let worker_sid = acp_session_id.clone();
    let worker_exited = Arc::clone(&exited_emitted);
    let worker_terminals = Arc::clone(&terminals);
    let worker = thread::Builder::new()
        .name(format!("provider-acp-{}", config.thread_id))
        .spawn(move || {
            while let Ok(cmd) = rx.recv() {
                match cmd {
                    WorkerCommand::Prompt { turn_id, prompt } => {
                        mapper.emit_turn_started(worker_sink.as_ref(), &turn_id);
                        let mut on_update = |update: &SessionUpdate| {
                            map_acp_session_update(update, &mut mapper, worker_sink.as_ref());
                        };
                        match backend.send_prompt_with_handler(
                            &worker_sid,
                            &prompt,
                            &mut on_update,
                            &mut handler,
                        ) {
                            Ok((resp, _)) => {
                                let state = acp_stop_reason_to_turn_state(&resp.stop_reason);
                                mapper.emit_turn_completed(worker_sink.as_ref(), &turn_id, state);
                            }
                            Err(err) => {
                                mapper.emit_error(worker_sink.as_ref(), &err);
                                mapper.emit_turn_completed(
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    "failed",
                                );
                                break;
                            }
                        }
                    }
                    WorkerCommand::Rollback { reply, .. } => {
                        let _ = reply.send(Err("ACP rollback is unsupported.".to_owned()));
                    }
                    WorkerCommand::Close => {
                        backend.close_session(&worker_sid);
                        break;
                    }
                }
            }
            worker_terminals.close_all();
            emit_session_exited_once(
                &worker_exited,
                worker_sink.as_ref(),
                &worker_thread_id,
                None,
            );
        })
        .map_err(|err| {
            let _ = writer_for_handle.close();
            format!("failed to spawn ACP worker thread: {err}")
        })?;

    let steer_fn: Option<SteerSessionFn> =
        if supports_steering && let Some(waiters) = acp_oob_waiters {
            Some(Box::new(move |writer, session_id, _, prompt| {
                let Some(sid) = session_id else {
                    return Err("no active ACP session id".to_owned());
                };
                let steer_id = format!("poracode-steer-{}", Uuid::new_v4());
                let line = json!({
                    "jsonrpc": "2.0",
                    "id": steer_id,
                    "method": "session/prompt",
                    "params": {
                        "sessionId": sid,
                        "prompt": [{ "type": "text", "text": prompt }]
                    }
                })
                .to_string();
                send_oob_steer_line(writer, &waiters, &steer_id, &line)
            }))
        } else {
            None
        };

    Ok(Arc::new(StdioSessionHandle {
        provider_id: config.provider_id.clone(),
        thread_id: config.thread_id.clone(),
        session_id: Arc::new(Mutex::new(Some(acp_session_id))),
        lane,
        tx: Mutex::new(Some(tx)),
        worker: Mutex::new(Some(worker)),
        broker,
        pipe_writer: writer_for_handle,
        cancel_fn: Box::new(|writer, session_id, _| {
            let Some(sid) = session_id else {
                return Err("no active ACP session id".to_owned());
            };
            let line = json!({
                "jsonrpc": "2.0",
                "method": "session/cancel",
                "params": { "sessionId": sid }
            })
            .to_string();
            writer.write_line(&line)
        }),
        steer_fn,
        rollback_fn: None,
        create_anchor_fn: None,
        restore_anchor_fn: None,
        active_turn_id: Mutex::new(None),
        cancel_requested,
        closed: AtomicBool::new(false),
        exited_emitted,
        sink,
        on_close_hook: Some(Box::new(move || terminals.close_all())),
    }))
}

// ---------------------------------------------------------------------------
// DevinAcp lane
// ---------------------------------------------------------------------------

fn open_devin_session(
    execd: &Arc<ExecdClient>,
    config: &ProviderSessionConfig,
    sink: Arc<dyn ProviderEventSink>,
) -> Result<Arc<dyn ProviderSessionHandle>, String> {
    let command = config
        .command_override
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("devin");
    let args = config
        .args_override
        .clone()
        .unwrap_or_else(|| vec!["acp".to_owned()]);
    let pipe = spawn_pipe_for_config(execd, "devin", command, args, config, BTreeMap::new())?;
    let (reader, writer) = pipe.split();
    let writer_for_handle = writer.clone();

    let mut client = DevinClient::new(reader, writer);
    let init = client
        .initialize(&config.client_name, &config.client_version)
        .map_err(|err| {
            let _ = writer_for_handle.close();
            err.to_string()
        })?;
    let start_req = DevinStartSession::new(&config.cwd);
    let session = match config.resume_session_id.as_deref() {
        Some(sid) if init.supports_resume => client.resume_session(sid, &start_req),
        Some(sid) if init.load_session => client.load_session(sid, &start_req),
        _ => client.start_session(&start_req),
    }
    .map_err(|err| {
        let _ = writer_for_handle.close();
        err.to_string()
    })?;

    let mut mapper = CanonicalTurnMapper::new(&config.thread_id);
    mapper.emit_session_started(sink.as_ref());

    let (tx, rx) = mpsc::channel::<WorkerCommand>();
    let exited_emitted = Arc::new(AtomicBool::new(false));
    let worker_sink = Arc::clone(&sink);
    let worker_thread_id = config.thread_id.clone();
    let worker_sid = session.session_id.clone();
    let worker_exited = Arc::clone(&exited_emitted);

    let worker = thread::Builder::new()
        .name(format!("provider-devin-{}", config.thread_id))
        .spawn(move || {
            while let Ok(cmd) = rx.recv() {
                match cmd {
                    WorkerCommand::Prompt { turn_id, prompt } => {
                        mapper.emit_turn_started(worker_sink.as_ref(), &turn_id);
                        let mut saw_error = false;
                        let mut on_event = |event: &DevinEvent| match event {
                            DevinEvent::TextDelta { text, .. } => {
                                mapper.emit_text_delta(worker_sink.as_ref(), text);
                            }
                            DevinEvent::ReasoningDelta { text, .. } => {
                                mapper.emit_reasoning_delta(worker_sink.as_ref(), text);
                            }
                            DevinEvent::ToolCall(tc) => {
                                let status = match (tc.phase, tc.status.as_deref()) {
                                    (_, Some("completed")) => "success",
                                    (_, Some("failed" | "cancelled")) => "error",
                                    (
                                        DevinToolCallPhase::Started | DevinToolCallPhase::Updated,
                                        _,
                                    ) => "running",
                                };
                                let name =
                                    tc.title.as_deref().or(tc.kind.as_deref()).unwrap_or("tool");
                                mapper.emit_tool_call(
                                    worker_sink.as_ref(),
                                    &tc.tool_call_id,
                                    name,
                                    status,
                                    tc.raw_input.clone(),
                                    tc.content_text.as_ref().map(|t| json!(t)),
                                );
                            }
                            DevinEvent::Error(err) => {
                                saw_error = true;
                                mapper.emit_error(worker_sink.as_ref(), &err.message);
                            }
                            DevinEvent::TurnCompleted(_)
                            | DevinEvent::ServerRequest { .. }
                            | DevinEvent::SessionUpdate { .. }
                            | DevinEvent::Notification { .. } => {}
                        };
                        match client.send_prompt(&worker_sid, &prompt, &mut on_event) {
                            Ok(completion) => {
                                let state = match completion.status {
                                    DevinTurnStatus::Completed => "completed",
                                    DevinTurnStatus::Cancelled => "cancelled",
                                    DevinTurnStatus::Refused | DevinTurnStatus::Other(_) => {
                                        if completion.stop_reason == "interrupted" {
                                            "interrupted"
                                        } else {
                                            "failed"
                                        }
                                    }
                                };
                                mapper.emit_turn_completed(worker_sink.as_ref(), &turn_id, state);
                            }
                            Err(err) => {
                                if !saw_error {
                                    mapper.emit_error(worker_sink.as_ref(), &err.to_string());
                                }
                                mapper.emit_turn_completed(
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    "failed",
                                );
                                break;
                            }
                        }
                    }
                    WorkerCommand::Rollback { reply, .. } => {
                        let _ = reply.send(Err("Devin rollback is unsupported.".to_owned()));
                    }
                    WorkerCommand::Close => {
                        let _ = client.close_session(&worker_sid);
                        break;
                    }
                }
            }
            emit_session_exited_once(
                &worker_exited,
                worker_sink.as_ref(),
                &worker_thread_id,
                None,
            );
        })
        .map_err(|err| {
            let _ = writer_for_handle.close();
            format!("failed to spawn Devin worker thread: {err}")
        })?;

    Ok(Arc::new(StdioSessionHandle {
        provider_id: config.provider_id.clone(),
        thread_id: config.thread_id.clone(),
        session_id: Arc::new(Mutex::new(Some(session.session_id))),
        lane: RuntimeLane::DevinAcp,
        tx: Mutex::new(Some(tx)),
        worker: Mutex::new(Some(worker)),
        broker: PendingRequestBroker::new(&config.thread_id, Arc::clone(&sink)),
        pipe_writer: writer_for_handle,
        cancel_fn: Box::new(|writer, session_id, _| {
            let Some(sid) = session_id else {
                return Err("no active Devin session id".to_owned());
            };
            let line = json!({
                "jsonrpc": "2.0",
                "method": "session/cancel",
                "params": { "sessionId": sid }
            })
            .to_string();
            writer.write_line(&line)
        }),
        steer_fn: None,
        rollback_fn: None,
        create_anchor_fn: None,
        restore_anchor_fn: None,
        active_turn_id: Mutex::new(None),
        cancel_requested: Arc::new(AtomicBool::new(false)),
        closed: AtomicBool::new(false),
        exited_emitted,
        sink,
        on_close_hook: None,
    }))
}

// ---------------------------------------------------------------------------
// CodexJsonRpc lane
// ---------------------------------------------------------------------------

struct HostCodexHandler {
    broker: Arc<PendingRequestBroker>,
}

impl CodexServerRequestHandler for HostCodexHandler {
    fn handle_request(
        &mut self,
        method: &str,
        params: Value,
    ) -> Result<Value, CodexServerRequestError> {
        if method == "item/tool/requestUserInput" || method == "mcpServer/elicitation/request" {
            let summary = params
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("Input requested");
            let details = if method == "item/tool/requestUserInput" {
                json!({ "codexUserInput": { "questions": params.get("questions").cloned().unwrap_or_else(|| json!([])) } })
            } else {
                json!({ "mcpElicitation": params })
            };
            let resp = self
                .broker
                .ask("tool_user_input", summary, Some(details), None);
            return Ok(resp.unwrap_or_else(|| json!({ "action": "cancel", "answers": {} })));
        }

        let request_type = match method {
            "item/fileRead/requestApproval" => "file_read_approval",
            "item/fileChange/requestApproval" | "applyPatchApproval" => "file_change_approval",
            "item/commandExecution/requestApproval"
            | "execCommandApproval"
            | "item/permissions/requestApproval"
            | "item/tool/requestApproval" => "command_execution_approval",
            _ => return Err(CodexServerRequestError::method_not_found(method)),
        };
        let summary = params
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or("Approval requested");
        let options = json!([
            { "optionId": "accept", "label": "Allow" },
            { "optionId": "acceptForSession", "label": "Allow always" },
            { "optionId": "decline", "label": "Deny" },
        ]);
        let resp = self
            .broker
            .ask(request_type, summary, Some(params.clone()), Some(options));
        let Some(resp) = resp else {
            return Ok(if method == "item/permissions/requestApproval" {
                json!({ "permissions": {}, "scope": "turn" })
            } else {
                json!({ "decision": "cancel" })
            });
        };
        if method == "item/permissions/requestApproval" {
            let opt = resp
                .get("optionId")
                .and_then(Value::as_str)
                .unwrap_or("deny");
            if opt == "deny" || opt == "decline" {
                return Ok(json!({ "permissions": {}, "scope": "turn" }));
            }
            return Ok(json!({
                "permissions": params.get("permissions").cloned().unwrap_or_else(|| json!({})),
                "scope": if opt == "session" || opt == "acceptForSession" { "session" } else { "turn" },
            }));
        }
        if resp.get("decision").is_some() {
            return Ok(resp);
        }
        let decision = resp
            .get("optionId")
            .and_then(Value::as_str)
            .unwrap_or("decline");
        Ok(json!({ "decision": decision }))
    }
}

fn map_codex_notification(
    notif: &CodexNotification,
    target_codex_thread_id: &str,
    host_turn_id: &str,
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
) {
    match notif {
        CodexNotification::AgentMessageDelta {
            thread_id, delta, ..
        } => {
            if thread_id == target_codex_thread_id {
                mapper.emit_text_delta(sink, delta);
            }
        }
        CodexNotification::ItemStarted {
            thread_id, item, ..
        } => {
            if thread_id != target_codex_thread_id {
                return;
            }
            match &item.kind {
                poracode_supervisor::codex_client::CodexItemKind::ToolCall { tool, status } => {
                    let norm_status = match status.as_deref() {
                        Some("completed") => "success",
                        Some("failed" | "declined" | "error") => "error",
                        _ => "running",
                    };
                    mapper.emit_tool_call(
                        sink,
                        &item.id,
                        tool,
                        norm_status,
                        item.raw.get("input").cloned(),
                        None,
                    );
                }
                poracode_supervisor::codex_client::CodexItemKind::AgentMessage { text }
                    if !text.is_empty() =>
                {
                    mapper.emit_text_delta(sink, text);
                }
                _ => {}
            }
        }
        CodexNotification::ItemCompleted {
            thread_id, item, ..
        } => {
            if thread_id != target_codex_thread_id {
                return;
            }
            if let poracode_supervisor::codex_client::CodexItemKind::ToolCall { tool, status } =
                &item.kind
            {
                let norm_status = match status.as_deref() {
                    Some("failed" | "declined" | "error") => "error",
                    _ => "success",
                };
                mapper.emit_tool_call(
                    sink,
                    &item.id,
                    tool,
                    norm_status,
                    None,
                    item.raw.get("output").cloned(),
                );
            }
        }
        CodexNotification::Error {
            thread_id, message, ..
        } => {
            if thread_id == target_codex_thread_id {
                mapper.emit_error(sink, message);
            }
        }
        CodexNotification::Other { method, params } => {
            if params
                .get("threadId")
                .and_then(Value::as_str)
                .is_some_and(|tid| tid != target_codex_thread_id)
            {
                return;
            }
            if matches!(
                method.as_str(),
                "item/reasoning/textDelta" | "item/reasoning/summaryTextDelta"
            ) && let Some(delta) = params.get("delta").and_then(Value::as_str)
            {
                mapper.emit_reasoning_delta(sink, delta);
            } else if method == "item/plan/delta"
                && let Some(delta) = params.get("delta").and_then(Value::as_str)
            {
                mapper.emit_plan_delta(sink, delta);
            }
        }
        CodexNotification::ThreadStarted { .. }
        | CodexNotification::TurnStarted { .. }
        | CodexNotification::TurnCompleted { .. } => {
            let _ = host_turn_id;
        }
    }
}

fn open_codex_session(
    execd: &Arc<ExecdClient>,
    config: &ProviderSessionConfig,
    sink: Arc<dyn ProviderEventSink>,
) -> Result<Arc<dyn ProviderSessionHandle>, String> {
    let command = config
        .command_override
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("codex");
    let args = config
        .args_override
        .clone()
        .unwrap_or_else(|| vec!["app-server".to_owned()]);
    let pipe = spawn_pipe_for_config(execd, "codex", command, args, config, BTreeMap::new())?;
    let (reader, writer) = pipe.split();
    let writer_for_handle = writer.clone();

    let mut client = CodexClient::new(reader, writer);
    client
        .initialize(
            &CodexClientInfo::new(&config.client_name, &config.client_version),
            CodexClientCapabilities {
                experimental_api: true,
                request_attestation: false,
            },
        )
        .map_err(|err| {
            let _ = writer_for_handle.close();
            err.to_string()
        })?;

    let outcome = if let Some(resume_id) = &config.resume_session_id {
        let mut resume = CodexThreadResumeParams::new(resume_id).with_cwd(&config.cwd);
        if let Some(model) = &config.model {
            resume = resume.with_model(model);
        }
        if let Some(approval) = &config.approval_mode {
            resume = resume.with_approval_policy(approval);
        }
        client.thread_resume(&resume)
    } else {
        let mut start = CodexThreadStartParams::new(&config.cwd);
        if let Some(model) = &config.model {
            start = start.with_model(model);
        }
        if let Some(approval) = &config.approval_mode {
            start = start.with_approval_policy(approval);
        }
        client.thread_start(&start)
    }
    .map_err(|err| {
        let _ = writer_for_handle.close();
        err.to_string()
    })?;

    let codex_thread_id = outcome.thread_id;
    let mut mapper = CanonicalTurnMapper::new(&config.thread_id);
    mapper.emit_session_started(sink.as_ref());

    let broker = PendingRequestBroker::new(&config.thread_id, Arc::clone(&sink));
    let mut handler = HostCodexHandler {
        broker: Arc::clone(&broker),
    };
    let codex_oob_waiters = client.oob_waiters();

    let (tx, rx) = mpsc::channel::<WorkerCommand>();
    let exited_emitted = Arc::new(AtomicBool::new(false));
    let cancel_requested = Arc::new(AtomicBool::new(false));
    let active_codex_turn_id: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

    let worker_sink = Arc::clone(&sink);
    let worker_thread_id = config.thread_id.clone();
    let worker_codex_tid = codex_thread_id.clone();
    let worker_exited = Arc::clone(&exited_emitted);
    let worker_cancel = Arc::clone(&cancel_requested);
    let worker_turn_slot = Arc::clone(&active_codex_turn_id);
    let model_for_turn = config.model.clone();

    let worker = thread::Builder::new()
        .name(format!("provider-codex-{}", config.thread_id))
        .spawn(move || {
            while let Ok(cmd) = rx.recv() {
                match cmd {
                    WorkerCommand::Prompt { turn_id, prompt } => {
                        mapper.emit_turn_started(worker_sink.as_ref(), &turn_id);
                        let mut params = CodexTurnStartParams::text(&worker_codex_tid, &prompt);
                        if let Some(m) = &model_for_turn {
                            params = params.with_model(m);
                        }
                        let mut on_notif = |notif: &CodexNotification| {
                            if let CodexNotification::TurnStarted {
                                thread_id,
                                turn_id: codex_tid,
                            } = notif
                                && thread_id == &worker_codex_tid
                            {
                                *lock_unpoisoned(&worker_turn_slot) = Some(codex_tid.clone());
                            }
                            map_codex_notification(
                                notif,
                                &worker_codex_tid,
                                &turn_id,
                                &mut mapper,
                                worker_sink.as_ref(),
                            );
                        };
                        match client.turn_start_with_handler(&params, &mut on_notif, &mut handler) {
                            Ok(outcome) => {
                                *lock_unpoisoned(&worker_turn_slot) = None;
                                if outcome.turn.status == "failed"
                                    && let Some(err) = &outcome.turn.error
                                {
                                    mapper.emit_error(worker_sink.as_ref(), err);
                                }
                                let state = match outcome.turn.status.as_str() {
                                    "interrupted" => "interrupted",
                                    "cancelled" => "cancelled",
                                    "failed" => "failed",
                                    _ => "completed",
                                };
                                mapper.emit_turn_completed(worker_sink.as_ref(), &turn_id, state);
                            }
                            Err(CodexClientError::InvalidMessage(_))
                                if worker_cancel.load(Ordering::Acquire) =>
                            {
                                // Mid-turn `turn/interrupt` response collided with `turn/start`
                                // response id check; drain notifications until `TurnCompleted`.
                                let mut settled_state = "interrupted";
                                while let Ok(Some(notif)) = client.next_notification() {
                                    map_codex_notification(
                                        &notif,
                                        &worker_codex_tid,
                                        &turn_id,
                                        &mut mapper,
                                        worker_sink.as_ref(),
                                    );
                                    if let CodexNotification::TurnCompleted { thread_id, turn } =
                                        &notif
                                        && thread_id == &worker_codex_tid
                                    {
                                        settled_state = match turn.status.as_str() {
                                            "cancelled" => "cancelled",
                                            "failed" => "failed",
                                            _ => "interrupted",
                                        };
                                        break;
                                    }
                                }
                                *lock_unpoisoned(&worker_turn_slot) = None;
                                mapper.emit_turn_completed(
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    settled_state,
                                );
                            }
                            Err(err) => {
                                *lock_unpoisoned(&worker_turn_slot) = None;
                                mapper.emit_error(worker_sink.as_ref(), &err.to_string());
                                mapper.emit_turn_completed(
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    "failed",
                                );
                                break;
                            }
                        }
                    }
                    WorkerCommand::Rollback { num_turns, reply } => {
                        let res = client
                            .thread_rollback(&worker_codex_tid, num_turns)
                            .map(|_| ())
                            .map_err(|err| err.to_string());
                        if res.is_ok() {
                            *lock_unpoisoned(&worker_turn_slot) = None;
                        }
                        let _ = reply.send(res);
                    }
                    WorkerCommand::Close => break,
                }
            }
            emit_session_exited_once(
                &worker_exited,
                worker_sink.as_ref(),
                &worker_thread_id,
                None,
            );
        })
        .map_err(|err| {
            let _ = writer_for_handle.close();
            format!("failed to spawn Codex worker thread: {err}")
        })?;

    let cancel_turn_slot = Arc::clone(&active_codex_turn_id);
    let steer_turn_slot = Arc::clone(&active_codex_turn_id);
    let cancel_seq = AtomicU64::new(900_000);
    let rollback_tx = tx.clone();
    let rollback_fn: RollbackSessionFn = Box::new(move |num_turns| {
        if num_turns == 0 {
            return Ok(());
        }
        let (reply_tx, reply_rx) = mpsc::channel();
        rollback_tx
            .send(WorkerCommand::Rollback {
                num_turns,
                reply: reply_tx,
            })
            .map_err(|_| "Codex session worker exited".to_owned())?;
        reply_rx
            .recv_timeout(Duration::from_secs(30))
            .map_err(|_| "Codex rollback timed out or worker disconnected".to_owned())?
    });

    let anchor_source_tid = codex_thread_id.clone();
    let create_anchor_fn: CreateAnchorFn = Box::new(move |num_turns| {
        if num_turns == 0 {
            return Err("numTurns must be >= 1".to_owned());
        }
        Ok(Some(json!({
            "version": 1,
            "data": {
                "variant": "rollback",
                "anchorId": Uuid::new_v4().to_string(),
                "sourceThreadId": anchor_source_tid,
                "numTurns": num_turns,
            }
        })))
    });

    let applied_anchors: Arc<Mutex<BTreeSet<String>>> = Arc::new(Mutex::new(BTreeSet::new()));
    let restore_tx = tx.clone();
    let restore_source_tid = codex_thread_id.clone();
    let restore_anchor_fn: RestoreAnchorFn = Box::new(move |anchor| {
        if anchor["version"].as_u64() != Some(1) {
            return Err("Unsupported Codex revert anchor version".to_owned());
        }
        let data = &anchor["data"];
        if let Some(tid) = data["sourceThreadId"].as_str()
            && tid != restore_source_tid
        {
            return Err("Revert anchor belongs to a different Codex thread".to_owned());
        }
        let num_turns = data["numTurns"]
            .as_u64()
            .filter(|n| *n >= 1)
            .ok_or_else(|| "Codex revert anchor missing valid numTurns".to_owned())?;
        let anchor_id = data["anchorId"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_default();
        if !anchor_id.is_empty() && lock_unpoisoned(&applied_anchors).contains(&anchor_id) {
            return Ok(());
        }
        let (reply_tx, reply_rx) = mpsc::channel();
        restore_tx
            .send(WorkerCommand::Rollback {
                num_turns,
                reply: reply_tx,
            })
            .map_err(|_| "Codex session worker exited".to_owned())?;
        reply_rx
            .recv_timeout(Duration::from_secs(30))
            .map_err(|_| "Codex restore timed out or worker disconnected".to_owned())??;
        if !anchor_id.is_empty() {
            lock_unpoisoned(&applied_anchors).insert(anchor_id);
        }
        Ok(())
    });

    let steer_fn: SteerSessionFn = Box::new(move |writer, session_id, _, prompt| {
        let Some(tid) = session_id else {
            return Err("no active Codex thread id".to_owned());
        };
        let expected_turn_id = lock_unpoisoned(&steer_turn_slot)
            .clone()
            .ok_or_else(|| "Codex has no active turn to steer".to_owned())?;
        let steer_id = format!("poracode-steer-{}", Uuid::new_v4());
        let line = json!({
            "jsonrpc": "2.0",
            "id": steer_id,
            "method": "turn/steer",
            "params": {
                "threadId": tid,
                "expectedTurnId": expected_turn_id,
                "input": [{ "type": "text", "text": prompt }],
            }
        })
        .to_string();
        send_oob_steer_line(writer, &codex_oob_waiters, &steer_id, &line)
    });

    Ok(Arc::new(StdioSessionHandle {
        provider_id: config.provider_id.clone(),
        thread_id: config.thread_id.clone(),
        session_id: Arc::new(Mutex::new(Some(codex_thread_id))),
        lane: RuntimeLane::CodexJsonRpc,
        tx: Mutex::new(Some(tx)),
        worker: Mutex::new(Some(worker)),
        broker,
        pipe_writer: writer_for_handle,
        cancel_fn: Box::new(move |writer, session_id, host_turn_id| {
            let Some(tid) = session_id else {
                return Err("no active Codex thread id".to_owned());
            };
            let turn_id = lock_unpoisoned(&cancel_turn_slot)
                .clone()
                .or_else(|| host_turn_id.map(str::to_owned))
                .unwrap_or_else(|| "active".to_owned());
            let id = cancel_seq.fetch_add(1, Ordering::AcqRel);
            let line = json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "turn/interrupt",
                "params": { "threadId": tid, "turnId": turn_id }
            })
            .to_string();
            writer.write_line(&line)
        }),
        steer_fn: Some(steer_fn),
        rollback_fn: Some(rollback_fn),
        create_anchor_fn: Some(create_anchor_fn),
        restore_anchor_fn: Some(restore_anchor_fn),
        active_turn_id: Mutex::new(None),
        cancel_requested,
        closed: AtomicBool::new(false),
        exited_emitted,
        sink,
        on_close_hook: None,
    }))
}

// ---------------------------------------------------------------------------
// MuseMsp lane
// ---------------------------------------------------------------------------

fn open_muse_session(
    execd: &Arc<ExecdClient>,
    config: &ProviderSessionConfig,
    sink: Arc<dyn ProviderEventSink>,
) -> Result<Arc<dyn ProviderSessionHandle>, String> {
    let command = config
        .command_override
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("muse");
    let args = config
        .args_override
        .clone()
        .unwrap_or_else(|| vec!["serve".to_owned()]);
    let mode = if config
        .env
        .get(MUSE_CONTRIBUTOR_MODE_ENV)
        .map(String::as_str)
        == Some("1")
    {
        MuseMode::Contributor
    } else {
        MuseMode::Standard
    };
    let mut extra_env = BTreeMap::new();
    extra_env.insert(
        MUSE_CONTRIBUTOR_MODE_ENV.to_owned(),
        mode.env_value().to_owned(),
    );

    let pipe = spawn_pipe_for_config(execd, "muse", command, args, config, extra_env)?;
    let (reader, writer) = pipe.split();
    let writer_for_handle = writer.clone();

    let mut client = MuseClient::new(reader, writer, mode);
    client
        .initialize(&config.client_name, &config.client_version)
        .map_err(|err| {
            let _ = writer_for_handle.close();
            err.to_string()
        })?;

    let approval = match config.approval_mode.as_deref() {
        Some("never" | "allowAll") => MuseApprovalMode::AllowAll,
        Some("promptUnmatched") => MuseApprovalMode::PromptUnmatched,
        _ => MuseApprovalMode::OnRequest,
    };

    let session = if let Some(resume_id) = &config.resume_session_id {
        let mut req = MuseResumeSession::new(resume_id);
        if let Some(m) = &config.model {
            req = req.with_model(m);
        }
        client.resume_session(&req)
    } else {
        let model = config.model.as_deref().unwrap_or("default");
        let req = MuseStartSession::new(&config.cwd, model).with_approval_mode(approval);
        client.start_session(&req)
    }
    .map_err(|err| {
        let _ = writer_for_handle.close();
        err.to_string()
    })?;

    let muse_session_id = session.session_id.clone();
    let muse_oob_waiters = client.oob_waiters();
    let active_muse_turn_id: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let mut mapper = CanonicalTurnMapper::new(&config.thread_id);
    mapper.emit_session_started(sink.as_ref());

    let (tx, rx) = mpsc::channel::<WorkerCommand>();
    let exited_emitted = Arc::new(AtomicBool::new(false));
    let cancel_requested = Arc::new(AtomicBool::new(false));
    let worker_sink = Arc::clone(&sink);
    let worker_thread_id = config.thread_id.clone();
    let worker_sid = muse_session_id.clone();
    let worker_exited = Arc::clone(&exited_emitted);
    let worker_cancel = Arc::clone(&cancel_requested);
    let worker_muse_turn = Arc::clone(&active_muse_turn_id);
    let effort = config.reasoning_effort.clone();

    let worker = thread::Builder::new()
        .name(format!("provider-muse-{}", config.thread_id))
        .spawn(move || {
            while let Ok(cmd) = rx.recv() {
                match cmd {
                    WorkerCommand::Prompt { turn_id, prompt } => {
                        mapper.emit_turn_started(worker_sink.as_ref(), &turn_id);
                        let mut on_event = |event: &MuseEvent| {
                            if let MuseEvent::TurnStarted { turn_id: m_tid, .. } = event {
                                *lock_unpoisoned(&worker_muse_turn) = Some(m_tid.clone());
                            }
                            map_muse_event(event, &mut mapper, worker_sink.as_ref());
                        };
                        match client.send_prompt_with_effort(
                            &worker_sid,
                            &prompt,
                            effort.as_deref(),
                            &mut on_event,
                        ) {
                            Ok(completion) => {
                                *lock_unpoisoned(&worker_muse_turn) = None;
                                if let Some(err) = &completion.error {
                                    mapper.emit_error(worker_sink.as_ref(), &err.message);
                                }
                                let state = match completion.status {
                                    MuseTurnStatus::Completed => "completed",
                                    MuseTurnStatus::Cancelled => "cancelled",
                                    MuseTurnStatus::Failed | MuseTurnStatus::Unknown(_) => "failed",
                                };
                                mapper.emit_turn_completed(worker_sink.as_ref(), &turn_id, state);
                            }
                            Err(MuseClientError::InvalidMessage(_))
                                if worker_cancel.load(Ordering::Acquire) =>
                            {
                                let mut settled = "cancelled";
                                while let Ok(Some(ev)) = client.next_event() {
                                    map_muse_event(&ev, &mut mapper, worker_sink.as_ref());
                                    if let MuseEvent::TurnCompleted(comp) = ev {
                                        settled = match comp.status {
                                            MuseTurnStatus::Completed => "completed",
                                            MuseTurnStatus::Cancelled => "cancelled",
                                            MuseTurnStatus::Failed | MuseTurnStatus::Unknown(_) => {
                                                "failed"
                                            }
                                        };
                                        break;
                                    }
                                }
                                *lock_unpoisoned(&worker_muse_turn) = None;
                                mapper.emit_turn_completed(worker_sink.as_ref(), &turn_id, settled);
                            }
                            Err(err) => {
                                *lock_unpoisoned(&worker_muse_turn) = None;
                                mapper.emit_error(worker_sink.as_ref(), &err.to_string());
                                mapper.emit_turn_completed(
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    "failed",
                                );
                                break;
                            }
                        }
                    }
                    WorkerCommand::Rollback { reply, .. } => {
                        let _ = reply.send(Err("Muse rollback is unsupported.".to_owned()));
                    }
                    WorkerCommand::Close => break,
                }
            }
            emit_session_exited_once(
                &worker_exited,
                worker_sink.as_ref(),
                &worker_thread_id,
                None,
            );
        })
        .map_err(|err| {
            let _ = writer_for_handle.close();
            format!("failed to spawn Muse worker thread: {err}")
        })?;

    let steer_muse_turn = Arc::clone(&active_muse_turn_id);
    let muse_steer_effort = config.reasoning_effort.clone();
    let steer_fn: SteerSessionFn = Box::new(move |writer, session_id, _, prompt| {
        let Some(sid) = session_id else {
            return Err("no active Muse session id".to_owned());
        };
        let expected_turn_id = lock_unpoisoned(&steer_muse_turn)
            .clone()
            .ok_or_else(|| "Muse has no active turn to steer".to_owned())?;
        let steer_id = format!("poracode-steer-{}", Uuid::new_v4());
        let mut params = json!({
            "commandId": format!("cmd-{}", Uuid::new_v4()),
            "sessionId": sid,
            "expectedTurnId": expected_turn_id,
            "input": [{ "type": "text", "text": prompt }],
        });
        if let Some(eff) = &muse_steer_effort {
            params["reasoningEffort"] = json!(eff);
        }
        let line = json!({
            "jsonrpc": "2.0",
            "id": steer_id,
            "method": "turn/steer",
            "params": params,
        })
        .to_string();
        send_oob_steer_line(writer, &muse_oob_waiters, &steer_id, &line)
    });

    let cancel_seq = AtomicU64::new(900_000);
    Ok(Arc::new(StdioSessionHandle {
        provider_id: config.provider_id.clone(),
        thread_id: config.thread_id.clone(),
        session_id: Arc::new(Mutex::new(Some(muse_session_id))),
        lane: RuntimeLane::MuseMsp,
        tx: Mutex::new(Some(tx)),
        worker: Mutex::new(Some(worker)),
        broker: PendingRequestBroker::new(&config.thread_id, Arc::clone(&sink)),
        pipe_writer: writer_for_handle,
        cancel_fn: Box::new(move |writer, session_id, _| {
            let Some(sid) = session_id else {
                return Err("no active Muse session id".to_owned());
            };
            let id = cancel_seq.fetch_add(1, Ordering::AcqRel);
            let line = json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "turn/interrupt",
                "params": {
                    "commandId": format!("cmd-{}", Uuid::new_v4()),
                    "sessionId": sid,
                    "retract": false
                }
            })
            .to_string();
            writer.write_line(&line)
        }),
        steer_fn: Some(steer_fn),
        rollback_fn: None,
        create_anchor_fn: None,
        restore_anchor_fn: None,
        active_turn_id: Mutex::new(None),
        cancel_requested,
        closed: AtomicBool::new(false),
        exited_emitted,
        sink,
        on_close_hook: None,
    }))
}

fn map_muse_event(
    event: &MuseEvent,
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
) {
    match event {
        MuseEvent::ContentDelta(delta) => match delta.stream {
            MuseDeltaStream::AssistantText => mapper.emit_text_delta(sink, &delta.delta),
            MuseDeltaStream::ReasoningText => mapper.emit_reasoning_delta(sink, &delta.delta),
            MuseDeltaStream::CommandOutput => {}
        },
        MuseEvent::ToolCall(tc) => {
            let status = match (tc.phase, tc.status) {
                (_, MuseToolStatus::Success) => "success",
                (_, MuseToolStatus::Error) => "error",
                (
                    MuseItemPhase::Started | MuseItemPhase::Updated | MuseItemPhase::Completed,
                    MuseToolStatus::Running,
                ) => "running",
            };
            let name = tc.title.as_deref().unwrap_or(&tc.name);
            mapper.emit_tool_call(
                sink,
                &tc.item_id,
                name,
                status,
                tc.args.clone(),
                tc.result.as_ref().map(|r| json!(r)),
            );
        }
        MuseEvent::Item(item) => {
            if item.kind == "agentMessage"
                && item.status.as_deref() == Some("completed")
                && let Some(text) = &item.text
                && mapper.open_assistant_item_id.is_none()
                && !text.is_empty()
            {
                mapper.emit_text_delta(sink, text);
            }
        }
        MuseEvent::TurnStarted { .. }
        | MuseEvent::TurnCompleted(_)
        | MuseEvent::Request(_)
        | MuseEvent::Notification { .. } => {}
    }
}

// ---------------------------------------------------------------------------
// PiJsonl lane
// ---------------------------------------------------------------------------

fn open_pi_session(
    execd: &Arc<ExecdClient>,
    config: &ProviderSessionConfig,
    sink: Arc<dyn ProviderEventSink>,
) -> Result<Arc<dyn ProviderSessionHandle>, String> {
    let command = config
        .command_override
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("pi");
    let args = config.args_override.clone().unwrap_or_else(|| {
        let mut a = vec![
            "--mode".to_owned(),
            "rpc".to_owned(),
            "--approve".to_owned(),
        ];
        if let Some(model) = &config.model
            && !model.trim().is_empty()
        {
            a.push("--model".to_owned());
            a.push(model.clone());
        }
        a
    });

    let pipe = spawn_pipe_for_config(execd, "pi", command, args, config, BTreeMap::new())?;
    let (reader, writer) = pipe.split();
    let writer_for_handle = writer.clone();

    let mut client = PiClient::new(reader, writer);
    let pi_oob_waiters = client.oob_waiters();
    if let Some(session_path) = &config.resume_session_id {
        client.switch_session(session_path).map_err(|err| {
            let _ = writer_for_handle.close();
            err.to_string()
        })?;
    }

    let mut mapper = CanonicalTurnMapper::new(&config.thread_id);
    mapper.emit_session_started(sink.as_ref());

    let (tx, rx) = mpsc::channel::<WorkerCommand>();
    let exited_emitted = Arc::new(AtomicBool::new(false));
    let cancel_requested = Arc::new(AtomicBool::new(false));
    let worker_sink = Arc::clone(&sink);
    let worker_thread_id = config.thread_id.clone();
    let worker_exited = Arc::clone(&exited_emitted);
    let worker_cancel = Arc::clone(&cancel_requested);

    let worker = thread::Builder::new()
        .name(format!("provider-pi-{}", config.thread_id))
        .spawn(move || {
            while let Ok(cmd) = rx.recv() {
                match cmd {
                    WorkerCommand::Prompt { turn_id, prompt } => {
                        mapper.emit_turn_started(worker_sink.as_ref(), &turn_id);
                        let mut saw_error = false;
                        let mut on_event = |event: &PiEvent| match event {
                            PiEvent::MessageUpdate(update) => {
                                match &update.assistant_message_event {
                                    PiAssistantMessageEvent::TextDelta { delta } => {
                                        mapper.emit_text_delta(worker_sink.as_ref(), delta);
                                    }
                                    PiAssistantMessageEvent::ThinkingDelta { delta } => {
                                        mapper.emit_reasoning_delta(worker_sink.as_ref(), delta);
                                    }
                                    PiAssistantMessageEvent::Error { message, .. } => {
                                        saw_error = true;
                                        mapper.emit_error(worker_sink.as_ref(), message);
                                    }
                                    PiAssistantMessageEvent::Other { .. } => {}
                                }
                            }
                            PiEvent::ToolExecutionStart(start) => {
                                mapper.emit_tool_call(
                                    worker_sink.as_ref(),
                                    &start.tool_call_id,
                                    &start.tool_name,
                                    "running",
                                    start.args.clone(),
                                    None,
                                );
                            }
                            PiEvent::ToolExecutionEnd(end) => {
                                let status = if end.is_error { "error" } else { "success" };
                                mapper.emit_tool_call(
                                    worker_sink.as_ref(),
                                    &end.tool_call_id,
                                    &end.tool_name,
                                    status,
                                    None,
                                    end.result.clone(),
                                );
                            }
                            PiEvent::AgentEnd(_) | PiEvent::Other { .. } => {}
                        };
                        match client.prompt(&prompt, &mut on_event) {
                            Ok(_end) => {
                                let state = if worker_cancel.load(Ordering::Acquire) {
                                    "cancelled"
                                } else if saw_error {
                                    "failed"
                                } else {
                                    "completed"
                                };
                                mapper.emit_turn_completed(worker_sink.as_ref(), &turn_id, state);
                            }
                            Err(err) => {
                                if !saw_error {
                                    mapper.emit_error(worker_sink.as_ref(), &err.to_string());
                                }
                                mapper.emit_turn_completed(
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    "failed",
                                );
                                break;
                            }
                        }
                    }
                    WorkerCommand::Rollback { reply, .. } => {
                        let _ = reply.send(Err("Pi rollback is unsupported.".to_owned()));
                    }
                    WorkerCommand::Close => break,
                }
            }
            emit_session_exited_once(
                &worker_exited,
                worker_sink.as_ref(),
                &worker_thread_id,
                None,
            );
        })
        .map_err(|err| {
            let _ = writer_for_handle.close();
            format!("failed to spawn Pi worker thread: {err}")
        })?;

    let steer_fn: SteerSessionFn = Box::new(move |writer, _, _, prompt| {
        let steer_id = format!("poracode-steer-{}", Uuid::new_v4());
        let line = json!({
            "id": steer_id,
            "type": "steer",
            "message": prompt,
        })
        .to_string();
        send_oob_steer_line(writer, &pi_oob_waiters, &steer_id, &line)
    });

    Ok(Arc::new(StdioSessionHandle {
        provider_id: config.provider_id.clone(),
        thread_id: config.thread_id.clone(),
        session_id: Arc::new(Mutex::new(config.resume_session_id.clone())),
        lane: RuntimeLane::PiJsonl,
        tx: Mutex::new(Some(tx)),
        worker: Mutex::new(Some(worker)),
        broker: PendingRequestBroker::new(&config.thread_id, Arc::clone(&sink)),
        pipe_writer: writer_for_handle,
        cancel_fn: Box::new(|writer, _, _| writer.write_line(r#"{"type":"abort"}"#)),
        steer_fn: Some(steer_fn),
        rollback_fn: None,
        create_anchor_fn: None,
        restore_anchor_fn: None,
        active_turn_id: Mutex::new(None),
        cancel_requested,
        closed: AtomicBool::new(false),
        exited_emitted,
        sink,
        on_close_hook: None,
    }))
}

// ---------------------------------------------------------------------------
// ClaudeStreamJson lane (Decision 9 spike)
// ---------------------------------------------------------------------------

struct HostClaudeHandler {
    broker: Arc<PendingRequestBroker>,
}

impl ClaudeControlHandler for HostClaudeHandler {
    fn can_use_tool(&mut self, request: &ClaudePermissionRequest) -> ClaudePermissionDecision {
        let details = json!({
            "toolName": request.tool_name,
            "input": request.input,
            "blockedPath": request.blocked_path,
        });
        let options = json!([
            { "optionId": "allow", "label": "Allow" },
            { "optionId": "deny", "label": "Deny" },
        ]);
        let summary = format!("Allow {}?", request.tool_name);
        let resp = self
            .broker
            .ask("tool_call_approval", &summary, Some(details), Some(options));
        let Some(resp) = resp else {
            return ClaudePermissionDecision::deny("cancelled");
        };
        let allowed = resp
            .get("optionId")
            .and_then(Value::as_str)
            .is_some_and(|id| id == "allow" || id == "accept")
            || resp.get("behavior").and_then(Value::as_str) == Some("allow");
        if allowed {
            match resp.get("updatedInput").cloned() {
                Some(updated) => ClaudePermissionDecision::allow_with_input(updated),
                None => ClaudePermissionDecision::allow(),
            }
        } else {
            ClaudePermissionDecision::deny("denied by user")
        }
    }
}

fn open_claude_stream_session(
    execd: &Arc<ExecdClient>,
    config: &ProviderSessionConfig,
    sink: Arc<dyn ProviderEventSink>,
) -> Result<Arc<dyn ProviderSessionHandle>, String> {
    let command = config
        .command_override
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("claude");
    let args = config.args_override.clone().unwrap_or_else(|| {
        let mut a: Vec<String> = CLAUDE_STREAM_PROTOCOL_ARGS
            .iter()
            .map(|s| (*s).to_owned())
            .collect();
        if let Some(model) = &config.model
            && !model.trim().is_empty()
        {
            a.push("--model".to_owned());
            a.push(model.clone());
        }
        if let Some(resume) = &config.resume_session_id
            && !resume.trim().is_empty()
        {
            a.push("--resume".to_owned());
            a.push(resume.clone());
        }
        a
    });

    let pipe = spawn_pipe_for_config(
        execd,
        "claude-stream",
        command,
        args,
        config,
        BTreeMap::new(),
    )?;
    let (reader, writer) = pipe.split();
    let writer_for_handle = writer.clone();

    let mut client = ClaudeStreamClient::new(reader, writer);
    let mut mapper = CanonicalTurnMapper::new(&config.thread_id);
    mapper.emit_session_started(sink.as_ref());

    let broker = PendingRequestBroker::new(&config.thread_id, Arc::clone(&sink));
    let mut handler = HostClaudeHandler {
        broker: Arc::clone(&broker),
    };

    let (tx, rx) = mpsc::channel::<WorkerCommand>();
    let exited_emitted = Arc::new(AtomicBool::new(false));
    let cancel_requested = Arc::new(AtomicBool::new(false));
    let session_id_slot: Arc<Mutex<Option<String>>> =
        Arc::new(Mutex::new(config.resume_session_id.clone()));

    let worker_sink = Arc::clone(&sink);
    let worker_thread_id = config.thread_id.clone();
    let worker_exited = Arc::clone(&exited_emitted);
    let worker_cancel = Arc::clone(&cancel_requested);
    let worker_sid_slot = Arc::clone(&session_id_slot);

    let worker = thread::Builder::new()
        .name(format!("provider-claude-{}", config.thread_id))
        .spawn(move || {
            while let Ok(cmd) = rx.recv() {
                match cmd {
                    WorkerCommand::Prompt { turn_id, prompt } => {
                        mapper.emit_turn_started(worker_sink.as_ref(), &turn_id);
                        let mut on_frame = |frame: &ClaudeStreamFrame| match frame {
                            ClaudeStreamFrame::System(sys) => {
                                if let Some(sid) = &sys.session_id {
                                    *lock_unpoisoned(&worker_sid_slot) = Some(sid.clone());
                                }
                            }
                            ClaudeStreamFrame::Assistant(asst) => {
                                if let Some(sid) = &asst.session_id {
                                    *lock_unpoisoned(&worker_sid_slot) = Some(sid.clone());
                                }
                                for block in &asst.blocks {
                                    match block {
                                        ClaudeContentBlock::Text { text } => {
                                            mapper.emit_text_delta(worker_sink.as_ref(), text);
                                        }
                                        ClaudeContentBlock::Thinking { thinking } => {
                                            mapper.emit_reasoning_delta(
                                                worker_sink.as_ref(),
                                                thinking,
                                            );
                                        }
                                        ClaudeContentBlock::ToolUse { id, name, input } => {
                                            mapper.emit_tool_call(
                                                worker_sink.as_ref(),
                                                id,
                                                name,
                                                "running",
                                                Some(input.clone()),
                                                None,
                                            );
                                        }
                                        ClaudeContentBlock::Other { .. } => {}
                                    }
                                }
                            }
                            ClaudeStreamFrame::Result(res) => {
                                if let Some(sid) = &res.session_id {
                                    *lock_unpoisoned(&worker_sid_slot) = Some(sid.clone());
                                }
                                if res.is_error
                                    && let Some(err_msg) = res.errors.first()
                                {
                                    mapper.emit_error(worker_sink.as_ref(), err_msg);
                                }
                            }
                            ClaudeStreamFrame::ControlRequest(_)
                            | ClaudeStreamFrame::ControlResponse(_)
                            | ClaudeStreamFrame::Other { .. } => {}
                        };
                        match client.run_turn(&prompt, &mut handler, &mut on_frame) {
                            Ok(res) => {
                                let state = if worker_cancel.load(Ordering::Acquire)
                                    || res.subtype == "interrupted"
                                {
                                    "interrupted"
                                } else if res.is_error {
                                    "failed"
                                } else {
                                    "completed"
                                };
                                mapper.emit_turn_completed(worker_sink.as_ref(), &turn_id, state);
                            }
                            Err(err) => {
                                mapper.emit_error(worker_sink.as_ref(), &err.to_string());
                                mapper.emit_turn_completed(
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    "failed",
                                );
                                break;
                            }
                        }
                    }
                    WorkerCommand::Rollback { reply, .. } => {
                        let _ = reply.send(Err(
                            "Claude stream rollback is unsupported; use the sidecar session."
                                .to_owned(),
                        ));
                    }
                    WorkerCommand::Close => break,
                }
            }
            emit_session_exited_once(
                &worker_exited,
                worker_sink.as_ref(),
                &worker_thread_id,
                None,
            );
        })
        .map_err(|err| {
            let _ = writer_for_handle.close();
            format!("failed to spawn Claude stream worker thread: {err}")
        })?;

    Ok(Arc::new(StdioSessionHandle {
        provider_id: config.provider_id.clone(),
        thread_id: config.thread_id.clone(),
        session_id: session_id_slot,
        lane: RuntimeLane::ClaudeStreamJson,
        tx: Mutex::new(Some(tx)),
        worker: Mutex::new(Some(worker)),
        broker,
        pipe_writer: writer_for_handle,
        cancel_fn: Box::new(|writer, _, _| {
            let line = json!({
                "type": "control_request",
                "request_id": format!("req-int-{}", Uuid::new_v4()),
                "request": { "subtype": "interrupt" }
            })
            .to_string();
            writer.write_line(&line)
        }),
        steer_fn: None,
        rollback_fn: None,
        create_anchor_fn: None,
        restore_anchor_fn: None,
        active_turn_id: Mutex::new(None),
        cancel_requested,
        closed: AtomicBool::new(false),
        exited_emitted,
        sink,
        on_close_hook: None,
    }))
}

// ---------------------------------------------------------------------------
// OpenCodeHttpSse lane
// ---------------------------------------------------------------------------

enum OpenCodeReadyLine {
    Url(String),
    Password(String),
    Eof(String),
}

#[derive(Clone, Debug)]
enum OpenCodePendingRequestKind {
    Permission,
    Question,
}

#[derive(Clone, Debug)]
struct OpenCodePendingRequest {
    kind: OpenCodePendingRequestKind,
    raw_id: String,
    session_id: String,
}

struct OpenCodeSessionHandle {
    provider_id: String,
    thread_id: String,
    opencode_session_id: String,
    client: Arc<OpenCodeClient>,
    pipe_writer: ExecdPipeWriter,
    active_turn_id: Arc<Mutex<Option<String>>>,
    pending_requests: Arc<Mutex<HashMap<String, OpenCodePendingRequest>>>,
    sse_thread: Mutex<Option<JoinHandle<()>>>,
    stdout_thread: Mutex<Option<JoinHandle<()>>>,
    closed: AtomicBool,
    exited_emitted: Arc<AtomicBool>,
    sink: Arc<dyn ProviderEventSink>,
}

impl ProviderSessionHandle for OpenCodeSessionHandle {
    fn provider_id(&self) -> &str {
        &self.provider_id
    }

    fn thread_id(&self) -> &str {
        &self.thread_id
    }

    fn session_id(&self) -> Option<String> {
        Some(self.opencode_session_id.clone())
    }

    fn lane(&self) -> RuntimeLane {
        RuntimeLane::OpenCodeHttpSse
    }

    fn send_prompt(&self, turn_id: &str, prompt: &str) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("OpenCode session is closed".to_owned());
        }
        *lock_unpoisoned(&self.active_turn_id) = Some(turn_id.to_owned());
        self.client
            .send_prompt(&self.opencode_session_id, prompt)
            .map_err(|err| err.to_string())
    }

    fn steer_turn(&self, _turn_id: &str, prompt: &str) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("OpenCode session is closed".to_owned());
        }
        if prompt.trim().is_empty() {
            return Err("prompt must not be empty".to_owned());
        }
        self.client
            .send_prompt_async(&self.opencode_session_id, prompt)
            .map_err(|err| err.to_string())
    }

    fn cancel(&self) -> Result<(), String> {
        self.client
            .interrupt_session(&self.opencode_session_id)
            .map_err(|err| err.to_string())
    }

    fn respond_server_request(&self, request_id: &str, response: Value) -> Result<(), String> {
        let entry = lock_unpoisoned(&self.pending_requests)
            .get(request_id)
            .cloned()
            .ok_or_else(|| format!("Unknown or already resolved OpenCode request: {request_id}"))?;
        let res = match entry.kind {
            OpenCodePendingRequestKind::Permission => {
                self.client
                    .reply_permission(&entry.session_id, &entry.raw_id, &response)
            }
            OpenCodePendingRequestKind::Question => {
                let reject = matches!(
                    response.get("action").and_then(Value::as_str),
                    Some("cancel" | "decline")
                );
                self.client.reply_question(&entry.raw_id, &response, reject)
            }
        };
        res.map_err(|err| err.to_string())
    }

    fn rollback(&self, num_turns: u64) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("OpenCode session is closed".to_owned());
        }
        if num_turns == 0 {
            return Ok(());
        }
        let messages = self
            .client
            .list_messages(&self.opencode_session_id)
            .map_err(|err| err.to_string())?;
        let prompts: Vec<&str> = messages
            .iter()
            .filter(|m| {
                m["info"]["role"].as_str() == Some("user")
                    || m["type"].as_str() == Some("user")
                    || m["role"].as_str() == Some("user")
            })
            .filter_map(|m| m["info"]["id"].as_str().or_else(|| m["id"].as_str()))
            .collect();
        let wanted = usize::try_from(num_turns).unwrap_or(usize::MAX);
        let boundary = prompts
            .len()
            .checked_sub(wanted)
            .and_then(|idx| prompts.get(idx).copied())
            .ok_or_else(|| "The rollback count exceeds the conversation history.".to_owned())?;
        self.client
            .revert_session(&self.opencode_session_id, boundary)
            .map_err(|err| err.to_string())
    }

    fn close(&self) -> Result<(), String> {
        if self.closed.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        let _ = self.pipe_writer.close();
        if let Some(handle) = lock_unpoisoned(&self.stdout_thread).take() {
            let _ = handle.join();
        }
        if let Some(handle) = lock_unpoisoned(&self.sse_thread).take() {
            let _ = handle.join();
        }
        emit_session_exited_once(
            &self.exited_emitted,
            self.sink.as_ref(),
            &self.thread_id,
            None,
        );
        Ok(())
    }
}

impl Drop for OpenCodeSessionHandle {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

fn parse_opencode_ready_url(line: &str) -> Option<String> {
    let trimmed = line.trim();
    if let Some(idx) = trimmed.find("http://") {
        let rest = &trimmed[idx..];
        let url_part = rest.split_whitespace().next()?;
        return Some(url_part.to_owned());
    }
    if let Some(idx) = trimmed.find("https://") {
        let rest = &trimmed[idx..];
        let url_part = rest.split_whitespace().next()?;
        return Some(url_part.to_owned());
    }
    None
}

fn url_to_socket_addr(raw_url: &str) -> Result<SocketAddr, String> {
    let parsed =
        Url::parse(raw_url).map_err(|err| format!("invalid OpenCode URL {raw_url}: {err}"))?;
    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| format!("OpenCode URL missing port: {raw_url}"))?;
    let ip: IpAddr = match parsed.host_str() {
        Some("localhost") | None => IpAddr::V4(Ipv4Addr::LOCALHOST),
        Some(host) => host
            .parse::<IpAddr>()
            .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST)),
    };
    Ok(SocketAddr::new(ip, port))
}

fn open_opencode_session(
    execd: &Arc<ExecdClient>,
    config: &ProviderSessionConfig,
    sink: Arc<dyn ProviderEventSink>,
) -> Result<Arc<dyn ProviderSessionHandle>, String> {
    let command = config
        .command_override
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("opencode");
    let args = config.args_override.clone().unwrap_or_else(|| {
        vec![
            "serve".to_owned(),
            "--hostname=127.0.0.1".to_owned(),
            "--port=0".to_owned(),
            "--print-logs".to_owned(),
        ]
    });

    let pipe = spawn_pipe_for_config(execd, "opencode", command, args, config, BTreeMap::new())?;
    let (reader, writer) = pipe.split();

    let (ready_tx, ready_rx) = mpsc::channel::<OpenCodeReadyLine>();
    let stdout_thread = thread::Builder::new()
        .name(format!("provider-opencode-stdout-{}", config.thread_id))
        .spawn(move || {
            let mut buf = BufReader::new(reader);
            let mut line = String::new();
            let mut sent_url = false;
            loop {
                line.clear();
                match buf.read_line(&mut line) {
                    Ok(0) => {
                        let _ = ready_tx.send(OpenCodeReadyLine::Eof(
                            "opencode serve exited before reporting ready URL".to_owned(),
                        ));
                        break;
                    }
                    Ok(_) => {
                        let trimmed = line.trim();
                        if !sent_url
                            && (trimmed.starts_with("server listening")
                                || trimmed.contains("http://127.0.0.1:"))
                            && let Some(url) = parse_opencode_ready_url(trimmed)
                        {
                            sent_url = true;
                            let _ = ready_tx.send(OpenCodeReadyLine::Url(url));
                        }
                        if let Some(pw) = trimmed.strip_prefix("server password ") {
                            let pw = pw.trim();
                            if !pw.is_empty() {
                                let _ = ready_tx.send(OpenCodeReadyLine::Password(pw.to_owned()));
                            }
                        }
                    }
                    Err(err) => {
                        let _ = ready_tx.send(OpenCodeReadyLine::Eof(format!(
                            "opencode stdout read error: {err}"
                        )));
                        break;
                    }
                }
            }
        })
        .map_err(|err| {
            let _ = writer.close();
            format!("failed to spawn OpenCode stdout reader: {err}")
        })?;

    let deadline = Instant::now() + OPENCODE_READY_TIMEOUT;
    let mut ready_url: Option<String> = None;
    let mut ready_password: Option<String> = config.env.get("OPENCODE_SERVER_PASSWORD").cloned();

    while ready_url.is_none() {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            let _ = writer.close();
            let _ = stdout_thread.join();
            return Err("timed out waiting for opencode serve ready URL".to_owned());
        }
        match ready_rx.recv_timeout(remaining) {
            Ok(OpenCodeReadyLine::Url(url)) => ready_url = Some(url),
            Ok(OpenCodeReadyLine::Password(pw)) => ready_password = Some(pw),
            Ok(OpenCodeReadyLine::Eof(msg)) => {
                let _ = writer.close();
                let _ = stdout_thread.join();
                return Err(msg);
            }
            Err(_) => {
                let _ = writer.close();
                let _ = stdout_thread.join();
                return Err("timed out waiting for opencode serve ready URL".to_owned());
            }
        }
    }

    if ready_password.is_none()
        && let Ok(OpenCodeReadyLine::Password(pw)) = ready_rx.recv_timeout(OPENCODE_PASSWORD_GRACE)
    {
        ready_password = Some(pw);
    }

    let Some(url_str) = ready_url else {
        let _ = writer.close();
        let _ = stdout_thread.join();
        return Err("opencode serve did not report a ready URL".to_owned());
    };
    let addr = url_to_socket_addr(&url_str).inspect_err(|_| {
        let _ = writer.close();
    })?;

    let mut client = OpenCodeClient::new(addr);
    let mut sse_client = OpenCodeClient::new(addr).with_timeout(OPENCODE_SSE_TIMEOUT);
    if let Some(pw) = ready_password {
        let encoded = STANDARD.encode(format!("opencode:{pw}"));
        let auth = format!("Basic {encoded}");
        client = client.with_authorization(auth.clone());
        sse_client = sse_client.with_authorization(auth);
    }

    let mut sse_stream = sse_client.subscribe_events().map_err(|err| {
        let _ = writer.close();
        format!("failed to subscribe to OpenCode SSE stream: {err}")
    })?;

    let session = match config.resume_session_id.as_deref() {
        Some(sid) => client.get_session(sid),
        None => client.create_session(&OpenCodeCreateSession::new().with_directory(&config.cwd)),
    }
    .map_err(|err| {
        let _ = writer.close();
        err.to_string()
    })?;

    let opencode_session_id = session.id;
    let active_turn_id: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let pending_requests: Arc<Mutex<HashMap<String, OpenCodePendingRequest>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let exited_emitted = Arc::new(AtomicBool::new(false));

    let mut mapper = CanonicalTurnMapper::new(&config.thread_id);
    mapper.emit_session_started(sink.as_ref());

    let sse_sink = Arc::clone(&sink);
    let sse_thread_id = config.thread_id.clone();
    let sse_sid = opencode_session_id.clone();
    let sse_turn_slot = Arc::clone(&active_turn_id);
    let sse_requests = Arc::clone(&pending_requests);
    let sse_exited = Arc::clone(&exited_emitted);

    let sse_thread = thread::Builder::new()
        .name(format!("provider-opencode-sse-{}", config.thread_id))
        .spawn(move || {
            let mut active_turn: Option<String> = None;
            while let Ok(Some(sse)) = sse_stream.next_event() {
                let data: Value = serde_json::from_str(&sse.data).unwrap_or_else(|_| json!({}));
                let event_type = sse
                    .event
                    .as_deref()
                    .or_else(|| data.get("type").and_then(Value::as_str))
                    .unwrap_or("");
                if let Some(ev_sid) = data
                    .get("sessionID")
                    .or_else(|| data.get("info").and_then(|i| i.get("sessionID")))
                    .and_then(Value::as_str)
                    && ev_sid != sse_sid
                {
                    continue;
                }

                match event_type {
                    "session.execution.started" => {
                        let tid = lock_unpoisoned(&sse_turn_slot)
                            .clone()
                            .unwrap_or_else(|| format!("opencode-{}", Uuid::new_v4()));
                        active_turn = Some(tid.clone());
                        mapper.emit_turn_started(sse_sink.as_ref(), &tid);
                    }
                    "session.text.delta" => {
                        if let Some(delta) = data.get("delta").and_then(Value::as_str) {
                            mapper.emit_text_delta(sse_sink.as_ref(), delta);
                        }
                    }
                    "session.reasoning.delta" => {
                        if let Some(delta) = data.get("delta").and_then(Value::as_str) {
                            mapper.emit_reasoning_delta(sse_sink.as_ref(), delta);
                        }
                    }
                    "session.tool.input.started" | "session.tool.called" => {
                        if let Some(id) = data.get("id").and_then(Value::as_str) {
                            let name = data.get("name").and_then(Value::as_str).unwrap_or("tool");
                            mapper.emit_tool_call(
                                sse_sink.as_ref(),
                                id,
                                name,
                                "running",
                                data.get("input").cloned(),
                                None,
                            );
                        }
                    }
                    "session.tool.success" => {
                        if let Some(id) = data.get("id").and_then(Value::as_str) {
                            let name = data.get("name").and_then(Value::as_str).unwrap_or("");
                            mapper.emit_tool_call(
                                sse_sink.as_ref(),
                                id,
                                name,
                                "success",
                                None,
                                data.get("content").cloned(),
                            );
                        }
                    }
                    "session.tool.failed" => {
                        if let Some(id) = data.get("id").and_then(Value::as_str) {
                            let name = data.get("name").and_then(Value::as_str).unwrap_or("");
                            mapper.emit_tool_call(
                                sse_sink.as_ref(),
                                id,
                                name,
                                "error",
                                None,
                                data.get("error").cloned(),
                            );
                        }
                    }
                    "session.execution.succeeded" | "session.idle" => {
                        let tid = active_turn
                            .take()
                            .or_else(|| lock_unpoisoned(&sse_turn_slot).take())
                            .unwrap_or_else(|| format!("opencode-{}", Uuid::new_v4()));
                        mapper.emit_turn_completed(sse_sink.as_ref(), &tid, "completed");
                    }
                    "session.execution.failed" => {
                        if let Some(msg) = data
                            .get("error")
                            .and_then(|e| e.get("message").or(Some(e)))
                            .and_then(Value::as_str)
                        {
                            mapper.emit_error(sse_sink.as_ref(), msg);
                        }
                        let tid = active_turn
                            .take()
                            .or_else(|| lock_unpoisoned(&sse_turn_slot).take())
                            .unwrap_or_else(|| format!("opencode-{}", Uuid::new_v4()));
                        mapper.emit_turn_completed(sse_sink.as_ref(), &tid, "failed");
                    }
                    "session.execution.interrupted" => {
                        let tid = active_turn
                            .take()
                            .or_else(|| lock_unpoisoned(&sse_turn_slot).take())
                            .unwrap_or_else(|| format!("opencode-{}", Uuid::new_v4()));
                        mapper.emit_turn_completed(sse_sink.as_ref(), &tid, "interrupted");
                    }
                    "permission.asked" => {
                        if let Some(raw_id) = data.get("id").and_then(Value::as_str) {
                            let req_id = format!("opencode-perm:{raw_id}");
                            let sid = data
                                .get("sessionID")
                                .and_then(Value::as_str)
                                .unwrap_or(&sse_sid)
                                .to_owned();
                            lock_unpoisoned(&sse_requests).insert(
                                req_id.clone(),
                                OpenCodePendingRequest {
                                    kind: OpenCodePendingRequestKind::Permission,
                                    raw_id: raw_id.to_owned(),
                                    session_id: sid,
                                },
                            );
                            sse_sink.on_runtime_event(json!({
                                "type": "request.opened",
                                "threadId": sse_thread_id,
                                "requestId": req_id,
                                "method": "opencode/permission",
                                "params": data,
                            }));
                        }
                    }
                    "permission.replied" => {
                        if let Some(raw_id) = data
                            .get("requestID")
                            .or_else(|| data.get("id"))
                            .and_then(Value::as_str)
                        {
                            let req_id = format!("opencode-perm:{raw_id}");
                            lock_unpoisoned(&sse_requests).remove(&req_id);
                            sse_sink.on_runtime_event(json!({
                                "type": "request.resolved",
                                "threadId": sse_thread_id,
                                "requestId": req_id,
                            }));
                        }
                    }
                    "question.asked" => {
                        if let Some(raw_id) = data.get("id").and_then(Value::as_str) {
                            let req_id = format!("opencode-question:{raw_id}");
                            let sid = data
                                .get("sessionID")
                                .and_then(Value::as_str)
                                .unwrap_or(&sse_sid)
                                .to_owned();
                            lock_unpoisoned(&sse_requests).insert(
                                req_id.clone(),
                                OpenCodePendingRequest {
                                    kind: OpenCodePendingRequestKind::Question,
                                    raw_id: raw_id.to_owned(),
                                    session_id: sid,
                                },
                            );
                            sse_sink.on_runtime_event(json!({
                                "type": "request.opened",
                                "threadId": sse_thread_id,
                                "requestId": req_id,
                                "method": "item/tool/requestUserInput",
                                "params": data,
                            }));
                        }
                    }
                    "question.replied" | "question.rejected" => {
                        if let Some(raw_id) = data
                            .get("requestID")
                            .or_else(|| data.get("id"))
                            .and_then(Value::as_str)
                        {
                            let req_id = format!("opencode-question:{raw_id}");
                            lock_unpoisoned(&sse_requests).remove(&req_id);
                            sse_sink.on_runtime_event(json!({
                                "type": "request.resolved",
                                "threadId": sse_thread_id,
                                "requestId": req_id,
                            }));
                        }
                    }
                    _ => {}
                }
            }
            emit_session_exited_once(&sse_exited, sse_sink.as_ref(), &sse_thread_id, None);
        })
        .map_err(|err| {
            let _ = writer.close();
            format!("failed to spawn OpenCode SSE reader thread: {err}")
        })?;

    Ok(Arc::new(OpenCodeSessionHandle {
        provider_id: config.provider_id.clone(),
        thread_id: config.thread_id.clone(),
        opencode_session_id,
        client: Arc::new(client),
        pipe_writer: writer,
        active_turn_id,
        pending_requests,
        sse_thread: Mutex::new(Some(sse_thread)),
        stdout_thread: Mutex::new(Some(stdout_thread)),
        closed: AtomicBool::new(false),
        exited_emitted,
        sink,
    }))
}

// ---------------------------------------------------------------------------
// NodeSidecar lane (Class 3: cursor, claude)
// ---------------------------------------------------------------------------

struct SidecarBridgeSink {
    thread_id: String,
    mapper: Mutex<CanonicalTurnMapper>,
    sink: Arc<dyn ProviderEventSink>,
}

impl SidecarBridgeSink {
    fn new(thread_id: &str, sink: Arc<dyn ProviderEventSink>) -> Arc<Self> {
        Arc::new(Self {
            thread_id: thread_id.to_owned(),
            mapper: Mutex::new(CanonicalTurnMapper::new(thread_id)),
            sink,
        })
    }
}

fn parse_sidecar_thread_status(raw: &str) -> ThreadStatus {
    match raw {
        "working" => ThreadStatus::Working,
        "launching" => ThreadStatus::Launching,
        "needs_approval" | "needs-approval" | "needsApproval" => ThreadStatus::NeedsApproval,
        "needs_reply" | "needs-reply" | "needsReply" | "needs-input" | "needsInput" => {
            ThreadStatus::NeedsReply
        }
        "finished" | "completed" => ThreadStatus::Finished,
        "error" => ThreadStatus::Error,
        "inactive" => ThreadStatus::Inactive,
        _ => ThreadStatus::Idle,
    }
}

fn parse_sidecar_thread_attention(raw: Option<&str>, status: ThreadStatus) -> ThreadAttention {
    match raw {
        Some("needs-approval" | "needs_approval" | "needsApproval") => {
            ThreadAttention::NeedsApproval
        }
        Some("needs-reply" | "needs_reply" | "needsReply" | "needs-input" | "needsInput") => {
            ThreadAttention::NeedsReply
        }
        Some("working") => ThreadAttention::Working,
        Some("error") => ThreadAttention::Error,
        Some("none" | "completed") => ThreadAttention::None,
        _ => match status {
            ThreadStatus::Working | ThreadStatus::Launching => ThreadAttention::Working,
            ThreadStatus::NeedsApproval => ThreadAttention::NeedsApproval,
            ThreadStatus::NeedsReply => ThreadAttention::NeedsReply,
            ThreadStatus::Error => ThreadAttention::Error,
            ThreadStatus::Inactive | ThreadStatus::Idle | ThreadStatus::Finished => {
                ThreadAttention::None
            }
        },
    }
}

impl SidecarSessionSink for SidecarBridgeSink {
    fn on_session_started(&self, _session_id: &str) {
        let mapper = lock_unpoisoned(&self.mapper);
        mapper.emit_session_started(self.sink.as_ref());
    }

    fn on_text_delta(&self, _session_id: &str, _turn_id: &str, delta: &str) {
        let mut mapper = lock_unpoisoned(&self.mapper);
        mapper.emit_text_delta(self.sink.as_ref(), delta);
    }

    fn on_tool_call(
        &self,
        _session_id: &str,
        _turn_id: &str,
        tool_call_id: &str,
        name: &str,
        status: SidecarToolCallStatus,
        input: Option<&Value>,
    ) {
        let status_str = match status {
            SidecarToolCallStatus::Running => "running",
            SidecarToolCallStatus::Completed => "success",
            SidecarToolCallStatus::Failed => "error",
        };
        let mut mapper = lock_unpoisoned(&self.mapper);
        mapper.emit_tool_call(
            self.sink.as_ref(),
            tool_call_id,
            name,
            status_str,
            input.cloned(),
            None,
        );
    }

    fn on_turn_completed(&self, _session_id: &str, turn_id: &str, stop_reason: Option<&str>) {
        let state = match stop_reason {
            Some("cancelled") => "cancelled",
            Some("interrupted") => "interrupted",
            Some("failed" | "error") => "failed",
            _ => "completed",
        };
        let mut mapper = lock_unpoisoned(&self.mapper);
        mapper.emit_turn_completed(self.sink.as_ref(), turn_id, state);
    }

    fn on_request_opened(&self, _session_id: &str, request_id: &str, method: &str, params: &Value) {
        self.sink.on_runtime_event(json!({
            "type": "request.opened",
            "threadId": self.thread_id,
            "requestId": request_id,
            "requestType": method,
            "payload": params,
        }));
    }

    fn on_request_resolved(&self, _session_id: &str, request_id: &str) {
        self.sink.on_runtime_event(json!({
            "type": "request.resolved",
            "threadId": self.thread_id,
            "requestId": request_id,
        }));
    }

    fn on_session_status(
        &self,
        _session_id: &str,
        status: &str,
        attention: Option<&str>,
        provider_session_id: Option<&str>,
    ) {
        if let Some(ref_id) = provider_session_id.filter(|s| !s.is_empty()) {
            self.sink.on_session_ref(ref_id);
        }
        let parsed_status = parse_sidecar_thread_status(status);
        let parsed_attention = parse_sidecar_thread_attention(attention, parsed_status);
        self.sink.on_status_change(parsed_status, parsed_attention);
    }

    fn on_error(&self, _session_id: Option<&str>, code: &str, message: &str, fatal: bool) {
        let mut mapper = lock_unpoisoned(&self.mapper);
        if fatal {
            mapper.close_open_items(self.sink.as_ref(), true);
        }
        let msg = if code.is_empty() {
            message.to_owned()
        } else {
            format!("{code}: {message}")
        };
        mapper.emit_error(self.sink.as_ref(), &msg);
    }
}

struct SidecarProviderSessionHandle {
    provider_id: String,
    thread_id: String,
    session_id: String,
    sidecar: Arc<SidecarManager>,
    bridge: Arc<SidecarBridgeSink>,
    active_turn_id: Mutex<Option<String>>,
    closed: AtomicBool,
    exited_emitted: AtomicBool,
}

impl ProviderSessionHandle for SidecarProviderSessionHandle {
    fn provider_id(&self) -> &str {
        &self.provider_id
    }

    fn thread_id(&self) -> &str {
        &self.thread_id
    }

    fn session_id(&self) -> Option<String> {
        Some(self.session_id.clone())
    }

    fn lane(&self) -> RuntimeLane {
        RuntimeLane::NodeSidecar
    }

    fn send_prompt(&self, turn_id: &str, prompt: &str) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("sidecar session is closed".to_owned());
        }
        *lock_unpoisoned(&self.active_turn_id) = Some(turn_id.to_owned());
        {
            let mapper = lock_unpoisoned(&self.bridge.mapper);
            mapper.emit_turn_started(self.bridge.sink.as_ref(), turn_id);
        }
        self.sidecar.send_prompt(&self.session_id, turn_id, prompt)
    }

    fn steer_turn(&self, turn_id: &str, prompt: &str) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("sidecar session is closed".to_owned());
        }
        self.sidecar.steer_turn(&self.session_id, turn_id, prompt)
    }

    fn cancel(&self) -> Result<(), String> {
        let active_turn = lock_unpoisoned(&self.active_turn_id).clone();
        self.sidecar
            .cancel(&self.session_id, active_turn.as_deref())
    }

    fn respond_server_request(&self, request_id: &str, response: Value) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("sidecar session is closed".to_owned());
        }
        self.sidecar
            .resolve_server_request(&self.session_id, request_id, response)
    }

    fn create_revert_anchor(&self, num_turns: u64) -> Result<Option<Value>, String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("sidecar session is closed".to_owned());
        }
        self.sidecar
            .create_revert_anchor(&self.session_id, num_turns)
    }

    fn restore_revert_anchor(&self, anchor: &Value) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("sidecar session is closed".to_owned());
        }
        self.sidecar
            .restore_revert_anchor(&self.session_id, anchor.clone())
            .map(|_| ())
    }

    fn rollback(&self, num_turns: u64) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("sidecar session is closed".to_owned());
        }
        self.sidecar
            .rollback(&self.session_id, num_turns)
            .map(|_| ())
    }

    fn close(&self) -> Result<(), String> {
        if self.closed.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        let res = self.sidecar.end_session(&self.session_id);
        emit_session_exited_once(
            &self.exited_emitted,
            self.bridge.sink.as_ref(),
            &self.thread_id,
            None,
        );
        res
    }
}

impl Drop for SidecarProviderSessionHandle {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

fn open_sidecar_session(
    sidecar: &Arc<SidecarManager>,
    config: &ProviderSessionConfig,
    sink: Arc<dyn ProviderEventSink>,
) -> Result<Arc<dyn ProviderSessionHandle>, String> {
    let session_id = format!("sidecar-{}", Uuid::new_v4());
    let bridge = SidecarBridgeSink::new(&config.thread_id, sink);
    sidecar.start_session(
        &session_id,
        &config.thread_id,
        &config.provider_id,
        &config.cwd,
        config.model.as_deref(),
        config.resume_session_id.as_deref(),
        bridge.clone(),
    )?;

    Ok(Arc::new(SidecarProviderSessionHandle {
        provider_id: config.provider_id.clone(),
        thread_id: config.thread_id.clone(),
        session_id,
        sidecar: Arc::clone(sidecar),
        bridge,
        active_turn_id: Mutex::new(None),
        closed: AtomicBool::new(false),
        exited_emitted: AtomicBool::new(false),
    }))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use crate::native_supervisor::execd_client::ExecdClientConfig;
    #[cfg(unix)]
    use crate::native_supervisor::sidecar_host::SidecarHostConfig;
    #[cfg(unix)]
    use poracode_supervisor::sidecar::SidecarPolicy;
    #[cfg(unix)]
    use std::fs;
    #[cfg(unix)]
    use tempfile::TempDir;

    #[cfg(unix)]
    struct CollectingSink {
        events: Mutex<Vec<Value>>,
        cv: Condvar,
    }

    #[cfg(unix)]
    impl CollectingSink {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                events: Mutex::new(Vec::new()),
                cv: Condvar::new(),
            })
        }

        fn wait_until<F>(&self, timeout: Duration, mut pred: F) -> bool
        where
            F: FnMut(&[Value]) -> bool,
        {
            let deadline = Instant::now() + timeout;
            let mut guard = lock_unpoisoned(&self.events);
            while !pred(&guard) {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return false;
                }
                let (next, _) = self
                    .cv
                    .wait_timeout(guard, remaining)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                guard = next;
            }
            true
        }

        fn snapshot(&self) -> Vec<Value> {
            lock_unpoisoned(&self.events).clone()
        }
    }

    #[cfg(unix)]
    impl ProviderEventSink for CollectingSink {
        fn on_runtime_event(&self, event: Value) {
            lock_unpoisoned(&self.events).push(event);
            self.cv.notify_all();
        }
    }

    #[cfg(unix)]
    fn write_exec_script(dir: &TempDir, name: &str, body: &str) -> String {
        let path = dir.path().join(name);
        fs::write(&path, body).expect("write test script");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&path).expect("metadata").permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&path, perms).expect("chmod");
        }
        path.to_string_lossy().into_owned()
    }

    #[cfg(unix)]
    fn make_executor(
        dir: &TempDir,
        sidecar_cfg: SidecarHostConfig,
        spike: bool,
    ) -> ProviderExecutor {
        let execd = Arc::new(
            ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
                .expect("direct execd"),
        );
        let sidecar = Arc::new(SidecarManager::new(sidecar_cfg));
        let dispatcher = Arc::new(
            ProviderRuntimeDispatcher::from_manifests(default_class1_acp_manifests())
                .expect("valid default manifests")
                .with_claude_rust_spike(spike),
        );
        ProviderExecutor::new(execd, sidecar, dispatcher)
    }

    #[test]
    fn default_class1_acp_manifests_contains_all_10_providers() {
        let manifests = default_class1_acp_manifests();
        assert_eq!(manifests.len(), 10);
        let ids: Vec<String> = manifests.iter().map(|m| m.id.clone()).collect();
        assert_eq!(
            ids,
            [
                "qwen",
                "qoder",
                "factory",
                "fx",
                "copilot",
                "deepseek",
                "commandcode",
                "gemini",
                "kimi",
                "acp-generic",
            ]
        );
        let dispatcher =
            ProviderRuntimeDispatcher::from_manifests(manifests).expect("dispatcher builds");
        for id in &ids {
            let plan = dispatcher.resolve(id).expect("resolve provider");
            assert_eq!(plan.lane, RuntimeLane::Acp);
        }
    }

    #[cfg(unix)]
    #[test]
    fn execd_pipe_io_reads_writes_and_reaches_eof() {
        let dir = TempDir::new().expect("tempdir");
        let execd =
            ExecdClient::new(ExecdClientConfig::direct_only(dir.path())).expect("direct execd");
        let mut params = ExecdStartParams::new(
            "test:pipe",
            "/bin/sh",
            dir.path().to_string_lossy().as_ref(),
        );
        params.args = vec!["-c".to_owned(), "cat".to_owned()];

        let pipe = ExecdPipeIo::open(&execd, params).expect("open pipe");
        let (mut reader, mut writer) = pipe.split();
        writer.write_all(b"ping\n").expect("write");
        writer.flush().expect("flush");

        let mut buf_reader = BufReader::new(&mut reader);
        let mut line = String::new();
        buf_reader.read_line(&mut line).expect("read line");
        assert_eq!(line, "ping\n");

        assert!(writer.close().expect("close"));
        let mut rest = String::new();
        buf_reader.read_to_string(&mut rest).expect("read eof");
        assert!(writer.is_eof());
    }

    #[cfg(unix)]
    #[test]
    fn execd_pipe_io_wakes_blocked_reader_on_close_and_tracks_acked_bytes() {
        let dir = TempDir::new().expect("tempdir");
        let execd =
            ExecdClient::new(ExecdClientConfig::direct_only(dir.path())).expect("direct execd");
        let mut params = ExecdStartParams::new(
            "test:pipe-close-wake",
            "/bin/sh",
            dir.path().to_string_lossy().as_ref(),
        );
        // Emit >64 KiB of stdout so batch ack accounting advances, then stay open until close().
        params.args = vec![
            "-c".to_owned(),
            "head -c 81920 /dev/zero | tr '\\0' 'x'; sleep 30".to_owned(),
        ];

        let pipe = ExecdPipeIo::open(&execd, params).expect("open pipe");
        let (mut reader, writer) = pipe.split();

        let mut total = 0usize;
        let mut chunk = [0u8; 8192];
        while total < 81_920 {
            let n = reader.read(&mut chunk).expect("read chunk");
            assert!(n > 0, "unexpected early eof at {total} bytes");
            total += n;
        }
        {
            let guard = lock_unpoisoned(&writer.core.state);
            assert!(
                guard.acked_bytes >= PIPE_ACK_BATCH_BYTES,
                "expected acked_bytes >= {}, got {}",
                PIPE_ACK_BATCH_BYTES,
                guard.acked_bytes
            );
        }

        let reader_thread = thread::spawn(move || {
            let mut buf = [0u8; 64];
            reader.read(&mut buf)
        });
        thread::sleep(Duration::from_millis(50));
        assert!(writer.close().expect("close"));
        let eof_read = reader_thread
            .join()
            .expect("reader thread join")
            .expect("reader eof");
        assert_eq!(eof_read, 0);
        assert!(writer.is_eof());
    }

    #[cfg(unix)]
    #[test]
    fn acp_lane_streams_canonical_events_and_resolves_permission_request() {
        let dir = TempDir::new().expect("tempdir");
        let script = write_exec_script(
            &dir,
            "fake-acp.sh",
            r#"#!/bin/sh
set -eu
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":false}}}'
      ;;
    *'"method":"session/new"'*)
      printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"acp-sess-1"}}'
      ;;
    *'"method":"session/prompt"'*)
      printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"acp-sess-1","update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"thinking..."}}}}'
      printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"acp-sess-1","update":{"sessionUpdate":"tool_call","toolCallId":"tc-1","title":"Run ls","kind":"execute","status":"in_progress","rawInput":{"command":"ls"}}}}'
      printf '%s\n' '{"jsonrpc":"2.0","id":99,"method":"session/request_permission","params":{"sessionId":"acp-sess-1","toolCall":{"toolCallId":"tc-1","title":"Run ls","kind":"execute","rawInput":{"command":"ls"}},"options":[{"optionId":"allow-once","name":"Allow"}]}}'
      IFS= read -r perm_reply
      printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"acp-sess-1","update":{"sessionUpdate":"tool_call_update","toolCallId":"tc-1","status":"completed"}}}'
      printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"acp-sess-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"done"}}}}'
      printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
      ;;
  esac
done
"#,
        );

        let executor = make_executor(&dir, SidecarHostConfig::new(), false);
        let sink = CollectingSink::new();
        let cfg = ProviderSessionConfig::new(
            "qwen",
            "thread-acp-1",
            dir.path().to_string_lossy().as_ref(),
        )
        .with_command_override(&script)
        .with_args_override(Vec::new());

        let session = executor
            .open_session(cfg, sink.clone())
            .expect("open_session");
        session
            .send_prompt("turn-1", "list files")
            .expect("send_prompt");

        assert!(sink.wait_until(Duration::from_secs(3), |evs| {
            evs.iter().any(|e| e["type"] == "request.opened")
        }));
        let req_id = sink
            .snapshot()
            .into_iter()
            .find(|e| e["type"] == "request.opened")
            .and_then(|e| e["requestId"].as_str().map(str::to_owned))
            .expect("requestId");

        session
            .respond_server_request(&req_id, json!({ "optionId": "allow-once" }))
            .expect("respond_server_request");

        assert!(sink.wait_until(Duration::from_secs(3), |evs| {
            evs.iter().any(|e| e["type"] == "turn.completed")
        }));

        let events = sink.snapshot();
        assert!(events.iter().any(|e| e["type"] == "session.started"));
        assert!(events.iter().any(|e| e["type"] == "turn.started"));
        assert!(events.iter().any(|e| {
            e["type"] == "content.delta"
                && e["stream"] == "reasoning_text"
                && e["delta"] == "thinking..."
        }));
        assert!(events.iter().any(|e| {
            e["type"] == "content.delta" && e["stream"] == "assistant_text" && e["delta"] == "done"
        }));
        assert!(events.iter().any(|e| {
            e["type"] == "request.resolved"
                && e["requestId"] == req_id
                && e["outcome"] == "accepted"
        }));
        assert!(
            events
                .iter()
                .any(|e| { e["type"] == "turn.completed" && e["state"] == "completed" })
        );

        session.close().expect("close");
        executor.clean_shutdown();
    }

    #[cfg(unix)]
    #[test]
    fn codex_lane_and_claude_spike_run_one_shot_work() {
        let dir = TempDir::new().expect("tempdir");
        let codex_script = write_exec_script(
            &dir,
            "fake-codex.sh",
            r#"#!/bin/sh
set -eu
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"userAgent":"codex-test","codexHome":"/tmp","platformFamily":"unix","platformOs":"macos"}}'
      ;;
    *'"method":"thread/start"'*)
      printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"thread":{"id":"codex-th-1"}}}'
      ;;
    *'"method":"turn/start"'*)
      printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"turn":{"id":"codex-turn-1","status":"inProgress"}}}'
      printf '%s\n' '{"jsonrpc":"2.0","method":"turn/started","params":{"threadId":"codex-th-1","turn":{"id":"codex-turn-1","status":"inProgress"}}}'
      printf '%s\n' '{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"threadId":"codex-th-1","turnId":"codex-turn-1","itemId":"msg-1","delta":"codex ok"}}'
      printf '%s\n' '{"jsonrpc":"2.0","method":"turn/completed","params":{"threadId":"codex-th-1","turn":{"id":"codex-turn-1","status":"completed"}}}'
      ;;
  esac
done
"#,
        );

        let executor = make_executor(&dir, SidecarHostConfig::new(), true);
        let sink = CollectingSink::new();
        let cfg = ProviderSessionConfig::new(
            "codex",
            "thread-codex-1",
            dir.path().to_string_lossy().as_ref(),
        )
        .with_command_override(&codex_script)
        .with_args_override(Vec::new());
        let session = executor
            .open_session(cfg, sink.clone())
            .expect("open codex");
        session.send_prompt("t1", "hi").expect("prompt codex");
        assert!(sink.wait_until(Duration::from_secs(3), |evs| {
            evs.iter().any(|e| e["type"] == "turn.completed")
        }));
        assert!(
            sink.snapshot()
                .iter()
                .any(|e| { e["type"] == "content.delta" && e["delta"] == "codex ok" })
        );
        session.close().expect("close codex");
        executor.clean_shutdown();
    }

    #[cfg(unix)]
    #[test]
    fn node_sidecar_lane_bridges_sidecar_events() {
        let dir = TempDir::new().expect("tempdir");
        let sidecar_script = write_exec_script(
            &dir,
            "fake-sidecar.sh",
            r#"#!/bin/sh
set -eu
while IFS= read -r line; do
  case "$line" in
    *'"type":"hello"'*)
      printf '%s\n' '{"type":"hello","protocolVersion":1,"sidecarVersion":"test"}'
      ;;
    *'"type":"start_session"'*)
      sid=$(printf '%s' "$line" | sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p')
      printf '{"type":"session_started","sessionId":"%s"}\n' "$sid"
      ;;
    *'"type":"send_prompt"'*)
      sid=$(printf '%s' "$line" | sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p')
      tid=$(printf '%s' "$line" | sed -n 's/.*"turnId":"\([^"]*\)".*/\1/p')
      printf '{"type":"text_delta","sessionId":"%s","turnId":"%s","delta":"sidecar ok"}\n' "$sid" "$tid"
      printf '{"type":"turn_completed","sessionId":"%s","turnId":"%s","stopReason":"end_turn"}\n' "$sid" "$tid"
      ;;
    *'"type":"shutdown"'*)
      exit 0
      ;;
  esac
done
"#,
        );

        let sidecar_cfg = SidecarHostConfig::new()
            .with_script_path(&sidecar_script)
            .with_node_executable("/bin/sh")
            .with_policy(SidecarPolicy::new(100, 4));
        let executor = make_executor(&dir, sidecar_cfg, false);
        let sink = CollectingSink::new();
        let cfg = ProviderSessionConfig::new(
            "cursor",
            "thread-cursor-1",
            dir.path().to_string_lossy().as_ref(),
        );
        let session = executor
            .open_session(cfg, sink.clone())
            .expect("open cursor");
        assert_eq!(session.lane(), RuntimeLane::NodeSidecar);
        session
            .send_prompt("turn-c1", "hello")
            .expect("send_prompt");
        assert!(sink.wait_until(Duration::from_secs(3), |evs| {
            evs.iter().any(|e| e["type"] == "turn.completed")
        }));
        assert!(
            sink.snapshot()
                .iter()
                .any(|e| { e["type"] == "content.delta" && e["delta"] == "sidecar ok" })
        );
        session.close().expect("close");
        executor.clean_shutdown();
    }

    #[test]
    fn sidecar_bridge_sink_forwards_requests_status_and_session_ref() {
        struct BridgeCaptureSink {
            events: Mutex<Vec<Value>>,
            session_refs: Mutex<Vec<String>>,
            statuses: Mutex<Vec<(ThreadStatus, ThreadAttention)>>,
        }
        impl ProviderEventSink for BridgeCaptureSink {
            fn on_runtime_event(&self, event: Value) {
                lock_unpoisoned(&self.events).push(event);
            }
            fn on_session_ref(&self, session_ref: &str) {
                lock_unpoisoned(&self.session_refs).push(session_ref.to_owned());
            }
            fn on_status_change(&self, status: ThreadStatus, attention: ThreadAttention) {
                lock_unpoisoned(&self.statuses).push((status, attention));
            }
        }

        let capture = Arc::new(BridgeCaptureSink {
            events: Mutex::new(Vec::new()),
            session_refs: Mutex::new(Vec::new()),
            statuses: Mutex::new(Vec::new()),
        });
        let bridge = SidecarBridgeSink::new("thread-sc", capture.clone());
        bridge.on_request_opened("s-1", "req-1", "tool_user_input", &json!({ "k": 1 }));
        bridge.on_request_resolved("s-1", "req-1");
        bridge.on_session_status("s-1", "working", Some("needs_approval"), Some("sdk-ref-1"));

        let events = lock_unpoisoned(&capture.events);
        assert_eq!(events[0]["type"], "request.opened");
        assert_eq!(events[0]["threadId"], "thread-sc");
        assert_eq!(events[0]["requestId"], "req-1");
        assert_eq!(events[0]["requestType"], "tool_user_input");
        assert_eq!(events[0]["payload"], json!({ "k": 1 }));
        assert_eq!(events[1]["type"], "request.resolved");
        assert_eq!(events[1]["requestId"], "req-1");
        assert_eq!(
            *lock_unpoisoned(&capture.session_refs),
            vec!["sdk-ref-1".to_owned()]
        );
        assert_eq!(
            *lock_unpoisoned(&capture.statuses),
            vec![(ThreadStatus::Working, ThreadAttention::NeedsApproval)]
        );
    }
}
