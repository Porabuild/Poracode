//! Native Rust provider session executors and canonical `RuntimeEvent`
//! adapters for `poracode-hostd` (performance-plan Phases 6.4вЂ“6.6).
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
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, Weak, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use poracode_supervisor::acp_client::{
    AcpClient, AcpClientCapabilities, AcpClientHandler, ClientInfo, ContentBlock, EnvVariable,
    HttpHeader, InitializeResponse, McpServer, PromptResponse, RpcError, SessionOpenOutcome,
    SessionUpdate, SessionUpdateKind,
};
use poracode_supervisor::acp_manifest::AcpProviderManifest;
use poracode_supervisor::antigravity_client::{
    ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV, AntigravityClient, AntigravityLaunchConfig,
};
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
    DevinClient, DevinEvent, DevinStartSession, DevinToolCallPhase, DevinTurnStatus,
};
use poracode_supervisor::dispatcher::{ProviderRuntimeDispatcher, RuntimeLane, RuntimeLaunchPlan};
use poracode_supervisor::grok_client::{GrokClient, GrokLaunchConfig};
use poracode_supervisor::muse_client::{
    MUSE_CONTRIBUTOR_MODE_ENV, MuseApprovalMode, MuseClient, MuseClientError, MuseDeltaStream,
    MuseEvent, MuseItemPhase, MuseMode, MuseResumeSession, MuseStartSession, MuseToolStatus,
    MuseTurnStatus,
};
use poracode_supervisor::opencode_client::{OpenCodeClient, OpenCodeCreateSession};
use poracode_supervisor::pi_client::{PiAssistantMessageEvent, PiClient, PiEvent};
use poracode_supervisor::sidecar::{
    SidecarRuntimeEvent, SidecarToolCallStatus, SidecarWslLocation,
};
use poracode_supervisor::{OobResponseWaiters, ThreadAttention, ThreadStatus};

use serde_json::{Value, json};
use url::Url;
use uuid::Uuid;

use super::execd_client::{
    ExecdClient, ExecdExecutionHandle, ExecdStartParams, ExecutionCallbacks, StartMode,
};
use super::sidecar_host::{SidecarManager, SidecarSessionSink};
use super::user_mcp::{UserMcpServer, UserMcpTransport};

mod acp_selection;
mod claude_terminal;
#[path = "codex_bundled_sidecars.rs"]
mod codex_bundled_sidecars;
mod codex_usage;
mod codex_voice_transcript;
#[path = "opencode_mcp.rs"]
mod opencode_mcp;
use codex_voice_transcript::CodexVoiceTranscript;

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
    newlines: usize,
    eof: bool,
    reader_dropped: bool,
    exit_code: Option<i32>,
    error: Option<String>,
    latest_to_byte: u64,
    acked_bytes: u64,
}

struct PipeStreamCore {
    input_lock: Mutex<()>,
    state: Mutex<PipeBufferState>,
    data_cv: Condvar,
    space_cv: Condvar,
    eof_flag: AtomicBool,
    reader_count: AtomicUsize,
    max_buffer_bytes: usize,
    wake: OnceLock<Box<dyn Fn() + Send + Sync>>,
    handle: OnceLock<Weak<ExecdExecutionHandle>>,
}

fn mark_pipe_eof(core: &PipeStreamCore) {
    core.eof_flag.store(true, Ordering::Release);
    let mut guard = lock_unpoisoned(&core.state);
    guard.eof = true;
    core.data_cv.notify_all();
    core.space_cv.notify_all();
    drop(guard);
    if let Some(wake) = core.wake.get() {
        wake();
    }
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
            input_lock: Mutex::new(()),
            state: Mutex::new(PipeBufferState {
                buf: VecDeque::new(),
                newlines: 0,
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
            wake: OnceLock::new(),
            handle: OnceLock::new(),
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
                let incomplete_frame = out_core.wake.get().is_some() && guard.newlines == 0;
                if incomplete_frame
                    && guard.buf.len().saturating_add(
                        chunk
                            .data
                            .iter()
                            .position(|byte| *byte == b'\n')
                            .map_or(chunk.data.len(), |index| index + 1),
                    ) > poracode_supervisor::codex_client::MAX_IDLE_JSON_LINE_BYTES
                {
                    guard.buf.clear();
                    guard.error = Some("JSONL line exceeds size limit".to_owned());
                    guard.eof = true;
                    out_core.data_cv.notify_all();
                    drop(guard);
                    if let Some(wake) = out_core.wake.get() {
                        wake();
                    }
                    return;
                }
                if !incomplete_frame
                    && guard.buf.len().saturating_add(chunk.data.len()) > out_core.max_buffer_bytes
                {
                    let (next, _) = out_core
                        .space_cv
                        .wait_timeout(guard, PIPE_BACKPRESSURE_WAIT)
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    guard = next;
                    if guard.reader_dropped || guard.eof {
                        return;
                    }
                }
                let newlines = chunk.data.iter().filter(|byte| **byte == b'\n').count();
                guard.newlines += newlines;
                guard.buf.extend(chunk.data);
                guard.latest_to_byte = guard.latest_to_byte.max(chunk.to_byte);
                // An idle JSONL reader waits for a complete line. Acknowledge
                // bytes retained in its bounded buffer so the executor can
                // produce frames larger than its unacknowledged output window.
                let ack = (out_core.wake.get().is_some()
                    && guard.newlines == 0
                    && guard.latest_to_byte.saturating_sub(guard.acked_bytes)
                        >= PIPE_ACK_BATCH_BYTES)
                    .then_some(guard.latest_to_byte);
                if let Some(target) = ack {
                    guard.acked_bytes = target;
                }
                out_core.data_cv.notify_all();
                drop(guard);
                if let Some(target) = ack
                    && let Some(handle) = out_core.handle.get().and_then(Weak::upgrade)
                {
                    let _ = handle.send_output_ack(target);
                }
                if newlines > 0
                    && let Some(wake) = out_core.wake.get()
                {
                    wake();
                }
            },
            move |code| {
                exit_core.eof_flag.store(true, Ordering::Release);
                let mut guard = lock_unpoisoned(&exit_core.state);
                guard.eof = true;
                guard.exit_code = code;
                exit_core.data_cv.notify_all();
                exit_core.space_cv.notify_all();
                drop(guard);
                if let Some(wake) = exit_core.wake.get() {
                    wake();
                }
            },
        );
        callbacks.on_error = Some(Arc::new(move |msg| {
            let mut guard = lock_unpoisoned(&err_core.state);
            guard.error = Some(msg.to_owned());
            err_core.data_cv.notify_all();
            drop(guard);
            if let Some(wake) = err_core.wake.get() {
                wake();
            }
        }));

        let handle = execd.open_execution(params, callbacks)?;
        let _ = core.handle.set(Arc::downgrade(&handle));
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
            deadline: None,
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
        let _input = lock_unpoisoned(&self.core.input_lock);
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
    deadline: Option<Instant>,
    core: Arc<PipeStreamCore>,
    handle: Arc<ExecdExecutionHandle>,
}

impl Read for ExecdPipeReader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        let mut guard = lock_unpoisoned(&self.core.state);
        if self
            .deadline
            .is_some_and(|deadline| Instant::now() >= deadline)
        {
            return Err(io::ErrorKind::TimedOut.into());
        }
        while guard.buf.is_empty() && !guard.eof && guard.error.is_none() {
            guard = if let Some(deadline) = self.deadline {
                let remaining = deadline
                    .checked_duration_since(Instant::now())
                    .ok_or_else(|| io::Error::from(io::ErrorKind::TimedOut))?;
                self.core
                    .data_cv
                    .wait_timeout(guard, remaining)
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .0
            } else {
                self.core
                    .data_cv
                    .wait(guard)
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
            };
        }
        if !guard.buf.is_empty() {
            let count = out.len().min(guard.buf.len());
            let mut newlines = 0;
            for (dst, src) in out[..count].iter_mut().zip(guard.buf.drain(..count)) {
                *dst = src;
                newlines += usize::from(src == b'\n');
            }
            guard.newlines -= newlines;
            if guard.buf.is_empty() && guard.buf.capacity() > 1024 * 1024 {
                guard.buf.shrink_to(PIPE_ACK_BATCH_BYTES as usize);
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
        if let Some(err) = guard.error.as_ref() {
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
        let _input = lock_unpoisoned(&self.core.input_lock);
        self.handle.write_input(data)
    }

    /// Atomically write one NDJSON line (appending `\n`).
    pub fn write_line(&self, line: &str) -> Result<(), String> {
        let mut bytes = Vec::with_capacity(line.len().saturating_add(1));
        bytes.extend_from_slice(line.as_bytes());
        bytes.push(b'\n');
        self.write_input(&bytes)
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

    fn start_segmented_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
        _segments: Option<&Value>,
    ) -> Result<(), String> {
        self.start_turn(turn_id, prompt, config)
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
        sessions.retain(|(_, weak)| weak.strong_count() > 0);
        sessions.push((config.cwd, Arc::downgrade(&handle)));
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

struct CodexGoalIdentity {
    item_id: String,
    created_at: Option<f64>,
    objective: Option<String>,
}

struct CanonicalTurnMapper {
    thread_id: String,
    codex_usage: Option<codex_usage::CodexUsage>,
    open_assistant_item_id: Option<String>,
    open_reasoning_item_id: Option<String>,
    open_plan_item_id: Option<String>,
    codex_step_item_id: Option<String>,
    goal: Option<CodexGoalIdentity>,
    goal_seen: bool,
    open_tools: HashMap<String, (String, String)>, // provider_tool_id -> (canonical_item_id, name)
    acp_tool_terminals: HashMap<String, String>,
    codex_typed_items: HashMap<String, (String, &'static str, bool)>,
}

impl CanonicalTurnMapper {
    fn new(thread_id: impl Into<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
            codex_usage: None,
            open_assistant_item_id: None,
            open_reasoning_item_id: None,
            open_plan_item_id: None,
            codex_step_item_id: None,
            goal: None,
            goal_seen: false,
            open_tools: HashMap::new(),
            acp_tool_terminals: HashMap::new(),
            codex_typed_items: HashMap::new(),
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
        self.emit_reasoning_update(sink, delta, false);
    }

    fn emit_reasoning_update(&mut self, sink: &dyn ProviderEventSink, delta: &str, replace: bool) {
        if delta.is_empty() && !replace {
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
        let mut event = json!({
            "type": "content.delta",
            "threadId": self.thread_id,
            "itemId": item_id,
            "stream": "reasoning_text",
            "delta": delta,
        });
        if replace {
            event["replace"] = json!(true);
        }
        sink.on_runtime_event(event);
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
        self.acp_tool_terminals.clear();
        self.close_assistant(sink);
        self.close_reasoning(sink);
        self.close_plan(sink);
        let status = if failed { "error" } else { "success" };
        if let Some(item_id) = self.codex_step_item_id.take() {
            sink.on_runtime_event(
                json!({"type":"item.completed","threadId":self.thread_id,"itemId":item_id}),
            );
        }
        for (_, (item_id, _, _)) in self.codex_typed_items.drain() {
            sink.on_runtime_event(json!({
                "type": "item.completed", "threadId": self.thread_id,
                "itemId": item_id, "payload": { "status": status },
            }));
        }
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
        self.emit_turn_result(sink, turn_id, state);
        sink.on_turn_completed(turn_id, Some(state));
    }

    fn emit_turn_result(&mut self, sink: &dyn ProviderEventSink, turn_id: &str, state: &str) {
        let failed = matches!(state, "failed" | "interrupted" | "cancelled");
        self.close_open_items(sink, failed);
        sink.on_runtime_event(json!({
            "type": "turn.completed",
            "threadId": self.thread_id,
            "turnId": turn_id,
            "state": state,
        }));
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
    state: Mutex<PendingRequestState>,
}

struct PendingRequestState {
    waiters: WaiterMap,
    accepting: bool,
    closed: bool,
}

impl PendingRequestBroker {
    fn new(thread_id: impl Into<String>, sink: Arc<dyn ProviderEventSink>) -> Arc<Self> {
        Arc::new(Self {
            thread_id: thread_id.into(),
            sink,
            state: Mutex::new(PendingRequestState {
                waiters: HashMap::new(),
                accepting: true,
                closed: false,
            }),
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
        {
            let mut state = lock_unpoisoned(&self.state);
            if !state.accepting {
                return None;
            }
            state.waiters.insert(request_id.clone(), tx);
        }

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
            Ok(response) => Some(response),
            Err(_) => {
                // A concurrent cancellation can drop the sender before the
                // opening event reaches the sink. Publish both in order here.
                self.sink.on_runtime_event(json!({
                    "type": "request.resolved",
                    "threadId": self.thread_id,
                    "requestId": request_id,
                    "outcome": "cancelled",
                }));
                None
            }
        }
    }

    fn resolve(&self, request_id: &str, response: Value) -> Result<(), String> {
        let tx = lock_unpoisoned(&self.state)
            .waiters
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
        lock_unpoisoned(&self.state).waiters.clear();
    }

    fn pause(&self, close: bool) {
        let mut state = lock_unpoisoned(&self.state);
        state.accepting = false;
        state.closed |= close;
        state.waiters.clear();
    }

    fn resume(&self) -> bool {
        let mut state = lock_unpoisoned(&self.state);
        if state.closed {
            return false;
        }
        state.accepting = true;
        true
    }
}

// ---------------------------------------------------------------------------
// ACP lanes (Class 1 ACP, AntigravityAcp, GrokAcp) + HostAcpHandler
// ---------------------------------------------------------------------------

struct AcpTerminalState {
    output: VecDeque<u8>,
    released: bool,
    truncated: bool,
    exit_code: Option<i32>,
    exited: bool,
}

impl AcpTerminalState {
    fn release(&mut self, limit: usize) {
        self.released = true;
        self.append_output(&[], limit);
        if self.output.capacity() > DEFAULT_ACP_TERMINAL_OUTPUT_LIMIT {
            self.output.shrink_to_fit();
        }
    }

    fn append_output(&mut self, data: &[u8], limit: usize) {
        let limit = if self.released {
            limit.min(DEFAULT_ACP_TERMINAL_OUTPUT_LIMIT)
        } else {
            limit
        };
        let tail = &data[data.len().saturating_sub(limit)..];
        let discard = self.output.len().saturating_sub(limit - tail.len());
        self.truncated |= discard > 0 || tail.len() != data.len();
        self.output.drain(..discard);
        self.output.extend(tail);
        if self.truncated {
            while self.output.front().is_some_and(|byte| byte & 0xc0 == 0x80) {
                self.output.pop_front();
            }
        }
    }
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
    state: Mutex<AcpTerminalRegistryState>,
}

#[derive(Default)]
struct AcpTerminalRegistryState {
    terminals: HashMap<String, Arc<AcpManagedTerminal>>,
    released: VecDeque<(String, Arc<AcpManagedTerminal>)>,
    generation: u64,
    creating: usize,
    interrupted: bool,
    closed: bool,
}

impl AcpTerminalRegistryState {
    fn reserve(&mut self) -> Result<u64, RpcError> {
        if self.interrupted || self.closed {
            return Err(RpcError::new(
                -32602,
                "ACP terminal session is interrupted.",
            ));
        }
        if self.terminals.len() + self.creating >= MAX_ACP_TERMINALS_PER_SESSION {
            return Err(RpcError::new(
                -32602,
                "ACP terminal limit reached; release existing terminals before creating more.",
            ));
        }
        self.creating += 1;
        Ok(self.generation)
    }

    fn accepts(&self, generation: u64) -> bool {
        !self.closed && !self.interrupted && self.generation == generation
    }

    fn interrupt(&mut self) {
        self.interrupted = true;
        self.generation = self.generation.wrapping_add(1);
    }
}

struct AcpTerminalCreation<'a> {
    registry: &'a AcpTerminalRegistry,
    generation: u64,
}

impl Drop for AcpTerminalCreation<'_> {
    fn drop(&mut self) {
        lock_unpoisoned(&self.registry.state).creating -= 1;
    }
}

impl AcpTerminalRegistry {
    fn new(execd: Arc<ExecdClient>, default_cwd: impl Into<String>) -> Arc<Self> {
        Arc::new(Self {
            execd,
            default_cwd: default_cwd.into(),
            state: Mutex::new(AcpTerminalRegistryState::default()),
        })
    }

    fn begin_create(&self) -> Result<AcpTerminalCreation<'_>, RpcError> {
        let mut state = lock_unpoisoned(&self.state);
        Ok(AcpTerminalCreation {
            registry: self,
            generation: state.reserve()?,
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
                output: VecDeque::new(),
                released: false,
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
                guard.append_output(chunk.data, out_term.output_limit);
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

        let creation = self.begin_create()?;
        let exec_handle = self
            .execd
            .open_execution(start_params, callbacks)
            .map_err(|err| RpcError::new(-32000, err))?;
        {
            let mut state = lock_unpoisoned(&self.state);
            if !state.accepts(creation.generation) {
                drop(state);
                let _ = exec_handle.close();
                return Err(RpcError::new(
                    -32602,
                    "ACP terminal request was interrupted.",
                ));
            }
            *lock_unpoisoned(&term.handle) = Some(exec_handle);
            state.terminals.insert(terminal_id.clone(), term);
        }
        Ok(json!({ "terminalId": terminal_id }))
    }

    fn get(&self, params: &Value) -> Result<Arc<AcpManagedTerminal>, RpcError> {
        let id = params
            .get("terminalId")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::new(-32602, "missing terminalId"))?;
        lock_unpoisoned(&self.state)
            .terminals
            .get(id)
            .cloned()
            .ok_or_else(|| RpcError::new(-32000, format!("unknown terminalId: {id}")))
    }

    fn output(&self, params: &Value) -> Result<Value, RpcError> {
        let term = self.get(params)?;
        let mut guard = lock_unpoisoned(&term.state);
        let mut out = json!({
            "output": String::from_utf8_lossy(guard.output.make_contiguous()),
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
        let handle = lock_unpoisoned(&term.handle).clone();
        if let Some(handle) = handle {
            let _ = handle.close();
        }
        Ok(json!({}))
    }

    fn release(&self, params: &Value) -> Result<Value, RpcError> {
        let id = params
            .get("terminalId")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::new(-32602, "missing terminalId"))?;
        let term = {
            let mut state = lock_unpoisoned(&self.state);
            let term = state.terminals.remove(id);
            if let Some(term) = &term {
                let mut terminal = lock_unpoisoned(&term.state);
                terminal.release(term.output_limit);
                drop(terminal);
                if state.released.len() >= MAX_ACP_TERMINALS_PER_SESSION {
                    state.released.pop_front();
                }
                state.released.push_back((id.to_owned(), Arc::clone(term)));
            }
            term
        };
        if let Some(term) = term {
            let handle = lock_unpoisoned(&term.handle).take();
            if let Some(handle) = handle {
                let _ = handle.close();
            }
        }
        Ok(json!({}))
    }

    fn terminal_text(&self, id: &str) -> Option<String> {
        let term = {
            let state = lock_unpoisoned(&self.state);
            state.terminals.get(id).cloned().or_else(|| {
                state
                    .released
                    .iter()
                    .rev()
                    .find(|(key, _)| key == id)
                    .map(|(_, term)| Arc::clone(term))
            })?
        };
        let mut state = lock_unpoisoned(&term.state);
        if state.output.is_empty() {
            return None;
        }
        Some(String::from_utf8_lossy(state.output.make_contiguous()).into_owned())
    }

    fn clear_released(&self) {
        lock_unpoisoned(&self.state).released.clear();
    }

    fn close_all(&self) {
        let drained: Vec<_> = {
            let mut state = lock_unpoisoned(&self.state);
            state.closed = true;
            state.generation = state.generation.wrapping_add(1);
            state.released.clear();
            state.terminals.drain().map(|(_, term)| term).collect()
        };
        Self::stop_terminals(drained);
    }

    fn interrupt(&self) -> Vec<Arc<AcpManagedTerminal>> {
        let mut state = lock_unpoisoned(&self.state);
        state.interrupt();
        state.terminals.values().cloned().collect()
    }

    fn resume(&self) {
        let mut state = lock_unpoisoned(&self.state);
        if !state.closed {
            state.interrupted = false;
        }
    }

    fn stop_terminals(terminals: Vec<Arc<AcpManagedTerminal>>) {
        for term in terminals {
            let handle = lock_unpoisoned(&term.handle).take();
            if let Some(handle) = handle {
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

fn acp_terminal_result(
    content: Option<&Value>,
    hint: Option<&str>,
    resolve: impl Fn(&str) -> Option<String>,
) -> Option<String> {
    let mut parts = Vec::new();
    let mut seen = BTreeSet::new();
    let mut resolved = false;
    if let Some(entries) = content.and_then(Value::as_array) {
        for entry in entries {
            if entry["type"] == "terminal"
                && let Some(id) = entry["terminalId"].as_str()
            {
                if !seen.insert(id) {
                    continue;
                }
                if let Some(output) = resolve(id)
                    && !output.is_empty()
                {
                    parts.push(output);
                    resolved = true;
                }
            } else if entry["type"] == "content"
                && entry["content"]["type"] == "text"
                && let Some(text) = entry["content"]["text"].as_str()
                && !text.is_empty()
            {
                parts.push(text.to_owned());
            }
        }
    }
    if let Some(id) = hint
        && seen.insert(id)
        && let Some(output) = resolve(id)
        && !output.is_empty()
    {
        parts.push(output);
        resolved = true;
    }
    resolved.then(|| parts.join("\n"))
}

fn map_acp_session_update(
    update: &SessionUpdate,
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    terminals: &AcpTerminalRegistry,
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
            if let Some(id) = update
                .payload
                .get("content")
                .and_then(Value::as_array)
                .and_then(|entries| {
                    entries.iter().find_map(|entry| {
                        (entry["type"] == "terminal")
                            .then(|| entry["terminalId"].as_str())
                            .flatten()
                            .filter(|id| !id.is_empty())
                    })
                })
            {
                mapper
                    .acp_tool_terminals
                    .insert(tool_call_id.clone(), id.to_owned());
            }
            let result = update
                .payload
                .get("rawOutput")
                .filter(|value| !value.is_null())
                .cloned()
                .or_else(|| {
                    acp_terminal_result(
                        update.payload.get("content"),
                        mapper
                            .acp_tool_terminals
                            .get(tool_call_id)
                            .map(String::as_str),
                        |id| terminals.terminal_text(id),
                    )
                    .map(Value::String)
                })
                .or_else(|| update.payload.get("content").cloned());
            mapper.emit_tool_call(sink, tool_call_id, name, status, args, result);
            if matches!(status, "success" | "error") {
                mapper.acp_tool_terminals.remove(tool_call_id);
            }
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

fn antigravity_variant(options: Option<&Value>, model: &str, effort: &str) -> Option<String> {
    use super::detection::providers::antigravity::normalize_acp_model_selection;
    for entry in options?.as_array()? {
        if let Some(value) = entry["value"].as_str() {
            let pair = normalize_acp_model_selection(value).or_else(|| value.rsplit_once('-'));
            if pair.is_some_and(|(id, level)| id == model && level.eq_ignore_ascii_case(effort)) {
                return Some(value.to_owned());
            }
        } else if let Some(value) = antigravity_variant(entry.get("options"), model, effort) {
            return Some(value);
        }
    }
    None
}

fn acp_select_value(options: Option<&Value>, desired: &str) -> Option<String> {
    for option in options?.as_array()? {
        if let Some(value) = option.get("value").and_then(Value::as_str) {
            let base = value.split('[').next().unwrap_or(value);
            let base = if base.ends_with(')') {
                base.rsplit_once('(').map_or(base, |(prefix, _)| prefix)
            } else {
                base
            };
            let name = option.get("name").and_then(Value::as_str);
            if value.eq_ignore_ascii_case(desired)
                || base.eq_ignore_ascii_case(desired)
                || name.is_some_and(|name| name.eq_ignore_ascii_case(desired))
                || (base == "default" && desired.eq_ignore_ascii_case("auto"))
                || (value == "extra-high" && desired == "xhigh")
                || (value == "xhigh" && desired == "extra-high")
            {
                return Some(value.to_owned());
            }
        } else if let Some(value) = acp_select_value(option.get("options"), desired) {
            return Some(value);
        }
    }
    None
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
    ) -> Result<SessionOpenOutcome, String> {
        if let Some(sid) = resume_session_id {
            let mut ignore = |_: &SessionUpdate| {};
            return if init
                .agent_capabilities
                .session_capabilities
                .supports_resume()
            {
                match self {
                    Self::Generic(c) => c
                        .session_resume_with_handler(sid, cwd, mcp_servers, &mut ignore, handler)
                        .map_err(|e| e.to_string()),
                    Self::Antigravity(c) => c
                        .resume_session_with_handler(sid, cwd, mcp_servers, &mut ignore, handler)
                        .map_err(|e| e.to_string()),
                    Self::Grok(c) => c
                        .resume_session_with_handler(sid, cwd, mcp_servers, &mut ignore, handler)
                        .map_err(|e| e.to_string()),
                }
            } else {
                match self {
                    Self::Generic(c) => c
                        .session_load_with_handler(sid, cwd, mcp_servers, &mut ignore, handler)
                        .map_err(|e| e.to_string()),
                    Self::Antigravity(c) => c
                        .load_session_with_handler(sid, cwd, mcp_servers, &mut ignore, handler)
                        .map_err(|e| e.to_string()),
                    Self::Grok(c) => c
                        .load_session_with_handler(sid, cwd, mcp_servers, &mut ignore, handler)
                        .map_err(|e| e.to_string()),
                }
            };
        }
        let client = match self {
            Self::Generic(c) => c,
            Self::Antigravity(c) => c.acp_mut(),
            Self::Grok(c) => c.acp_mut(),
        };
        client
            .session_new_outcome(cwd, mcp_servers)
            .map_err(|e| e.to_string())
    }

    fn sync_selection(
        &mut self,
        session_id: &str,
        options: &mut Option<Value>,
        model: Option<&str>,
        effort: Option<&str>,
    ) -> Result<(), String> {
        let antigravity = matches!(self, Self::Antigravity(_));
        let client = match self {
            Self::Generic(c) => c,
            Self::Antigravity(c) => c.acp_mut(),
            Self::Grok(c) => c.acp_mut(),
        };
        for (is_model, desired) in [(true, model), (false, effort)] {
            let Some(desired) =
                desired.filter(|value| !value.is_empty() && (is_model || *value != "default"))
            else {
                continue;
            };
            let option = options
                .as_ref()
                .and_then(Value::as_array)
                .and_then(|items| {
                    items.iter().find(|item| {
                        let category = item.get("category").and_then(Value::as_str);
                        let id = item.get("id").and_then(Value::as_str);
                        item.get("type").and_then(Value::as_str) == Some("select")
                            && if is_model {
                                category == Some("model")
                                    && id != Some("reasoning_effort")
                                    && id != Some("thought_level")
                            } else {
                                category == Some("thought_level")
                                    || matches!(id, Some("thought_level" | "reasoning_effort"))
                            }
                    })
                });
            let Some(option) = option else {
                if is_model {
                    match client.session_set_model(session_id, desired) {
                        Ok(()) => {}
                        Err(poracode_supervisor::acp_client::AcpClientError::Rpc {
                            code: -32601,
                            ..
                        }) if matches!(desired, "auto" | "default") => {}
                        Err(error) => return Err(error.to_string()),
                    }
                }
                continue;
            };
            let Some(id) = option.get("id").and_then(Value::as_str) else {
                continue;
            };
            // Qoder exposes a current model but no selectable models on some accounts.
            if is_model
                && desired == "auto"
                && option["options"].as_array().is_some_and(Vec::is_empty)
                && option["currentValue"]
                    .as_str()
                    .is_some_and(|id| !id.is_empty())
            {
                continue;
            }
            let value = acp_select_value(option.get("options"), desired)
                .or_else(|| {
                    if is_model && antigravity {
                        antigravity_variant(option.get("options"), desired, effort?)
                    } else {
                        None
                    }
                })
                .ok_or_else(|| {
                    format!(
                        "ACP did not advertise the requested {}: {desired}",
                        if is_model { "model" } else { "effort" }
                    )
                })?;
            if option.get("currentValue").and_then(Value::as_str) == Some(value.as_str()) {
                continue;
            }
            let response = client
                .session_set_config_option(session_id, id, &value)
                .map_err(|e| e.to_string())?;
            if let Some(updated) = response.get("configOptions").filter(|v| v.is_array()) {
                *options = Some(updated.clone());
            }
        }
        Ok(())
    }

    fn send_prompt_with_handler(
        &mut self,
        session_id: &str,
        prompt: &str,
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
        on_sent: &mut dyn FnMut(),
    ) -> Result<PromptResponse, String> {
        let client = match self {
            Self::Generic(client) => client,
            Self::Antigravity(client) => client.acp_mut(),
            Self::Grok(client) => client.acp_mut(),
        };
        client
            .session_prompt_with_handler_on_sent(
                session_id,
                &[ContentBlock::text(prompt)],
                on_update,
                handler,
                on_sent,
            )
            .map_err(|error| error.to_string())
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
        segments: Option<Value>,
        settings: Option<Box<CodexPromptSettings>>,
        turn_config: Option<Box<Value>>,
        claude_mcp: Option<Value>,
    },
    Rollback {
        num_turns: u64,
        reply: mpsc::Sender<Result<(), String>>,
    },
    HydrateGoal {
        goal: Value,
    },
    PipeReady,
    Close,
}

fn wake_pipe_worker(tx: &mpsc::Sender<WorkerCommand>, pending: &AtomicBool) {
    if !pending.swap(true, Ordering::AcqRel) {
        let _ = tx.send(WorkerCommand::PipeReady);
    }
}

fn install_pipe_wake(core: &PipeStreamCore, tx: mpsc::Sender<WorkerCommand>) -> Arc<AtomicBool> {
    let pending = Arc::new(AtomicBool::new(false));
    let signal = Arc::clone(&pending);
    let _ = core
        .wake
        .set(Box::new(move || wake_pipe_worker(&tx, &signal)));
    pending
}

fn pipe_has_data(core: &PipeStreamCore) -> bool {
    let state = lock_unpoisoned(&core.state);
    state.newlines > 0 || state.eof || state.error.is_some()
}

type CancelSessionFn =
    Box<dyn Fn(&ExecdPipeWriter, Option<&str>, Option<&str>) -> Result<(), String> + Send + Sync>;
type SteerSessionFn = Box<
    dyn Fn(
            &ExecdPipeWriter,
            Option<&str>,
            &str,
            &str,
            Option<&Value>,
            Option<&Value>,
        ) -> Result<(), String>
        + Send
        + Sync,
>;
type RollbackSessionFn = Box<dyn Fn(u64) -> Result<(), String> + Send + Sync>;
type CreateAnchorFn = Box<dyn Fn(u64) -> Result<Option<Value>, String> + Send + Sync>;
type RestoreAnchorFn = Box<dyn Fn(&Value) -> Result<(), String> + Send + Sync>;
type GoalSessionFn = Box<dyn Fn(&str, Option<&str>) -> Result<(), String> + Send + Sync>;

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

fn interrupt_codex_turn(
    writer: &ExecdPipeWriter,
    thread_id: &str,
    turn_id: &str,
    sent: &Mutex<Option<String>>,
) -> Result<(), String> {
    let mut sent = lock_unpoisoned(sent);
    if sent.as_deref() == Some(turn_id) {
        return Ok(());
    }
    let id = format!("poracode-interrupt-{turn_id}");
    let line = json!({
        "jsonrpc": "2.0", "id": id, "method": "turn/interrupt",
        "params": { "threadId": thread_id, "turnId": turn_id }
    })
    .to_string();
    writer.write_line(&line)?;
    *sent = Some(turn_id.to_owned());
    Ok(())
}

pub(super) fn codex_slash_command(prompt: &str) -> Option<(&'static str, Option<&str>)> {
    let prompt = prompt.trim();
    if prompt == "/compact" {
        return Some(("compact", None));
    }
    let args = prompt.strip_prefix("/goal")?;
    if !args.is_empty() && !args.starts_with(char::is_whitespace) {
        return None;
    }
    let args = args.trim();
    let action = if args.is_empty() {
        "view"
    } else if ["clear", "reset", "off", "none"]
        .iter()
        .any(|alias| args.eq_ignore_ascii_case(alias))
    {
        "clear"
    } else if args.eq_ignore_ascii_case("pause") {
        "pause"
    } else if args.eq_ignore_ascii_case("resume") {
        "resume"
    } else {
        return Some(("replace", Some(args)));
    };
    Some((action, None))
}

fn codex_goal_request(
    thread_id: &str,
    action: &str,
    objective: Option<&str>,
) -> Result<(&'static str, Value), String> {
    match action {
        "edit" | "replace" => Ok((
            "thread/goal/set",
            json!({
                "threadId": thread_id,
                "objective": objective.filter(|text| !text.trim().is_empty())
                    .ok_or_else(|| "objective is required for edit action".to_owned())?,
                "status": "active"
            }),
        )),
        "pause" | "resume" => Ok((
            "thread/goal/set",
            json!({"threadId": thread_id, "status": if action == "pause" { "paused" } else { "active" }}),
        )),
        "clear" => Ok(("thread/goal/clear", json!({"threadId": thread_id}))),
        "compact" => Ok(("thread/compact/start", json!({"threadId": thread_id}))),
        _ => Err(format!("Unknown goal control action: {action}")),
    }
}

struct CodexVoiceConnection {
    id: String,
    started: bool,
    requested: bool,
    closing: bool,
    stop_confirmed: bool,
    answer: Option<String>,
    failed: bool,
    transcript: CodexVoiceTranscript,
}

#[derive(Default)]
struct CodexVoiceState {
    connection: Option<CodexVoiceConnection>,
    blocked: bool,
    stopped: bool,
}

struct CodexVoice {
    local_id: String,
    remote_id: String,
    waiters: OobResponseWaiters,
    sink: Arc<dyn ProviderEventSink>,
    state: Mutex<CodexVoiceState>,
    changed: Condvar,
}

fn codex_context_tokens(raw: &str) -> Option<u32> {
    let input = raw.trim().replace(',', "");
    let (number, scale) = match input.as_bytes().last() {
        Some(b'k' | b'K') => (input[..input.len() - 1].trim_end(), 1_000.0),
        Some(b'm' | b'M') => (input[..input.len() - 1].trim_end(), 1_000_000.0),
        _ => (input.as_str(), 1.0),
    };
    if number.starts_with('.')
        || number.ends_with('.')
        || !number.bytes().all(|c| c.is_ascii_digit() || c == b'.')
    {
        return None;
    }
    let tokens = (number.parse::<f64>().ok()? * scale).round();
    (1_000.0..=10_000_000.0)
        .contains(&tokens)
        .then_some(tokens as u32)
}

struct CodexPromptSettings {
    turn: Value,
    window: u32,
    sandbox: Option<String>,
}

pub(super) fn builtin_mcp_http(server: &McpServer) -> Result<(&str, &str, &str), String> {
    let McpServer::Http { name, url, headers } = server else {
        return Err("Unsupported built-in MCP server.".to_owned());
    };
    if !matches!(
        name.as_str(),
        "computer_use" | "browser" | "chrome" | "poracode" | "crossagents"
    ) || headers.len() != 1
        || !headers[0].name.eq_ignore_ascii_case("authorization")
    {
        return Err("Invalid built-in MCP server.".to_owned());
    }
    let token = headers[0]
        .value
        .strip_prefix("Bearer ")
        .filter(|token| !token.is_empty() && !token.chars().any(char::is_control))
        .ok_or_else(|| "Invalid built-in MCP authorization.".to_owned())?;
    let parsed = Url::parse(url).map_err(|_| "Invalid built-in MCP endpoint.".to_owned())?;
    let port = parsed
        .port()
        .ok_or_else(|| "Invalid built-in MCP endpoint.".to_owned())?;
    if url != &format!("http://127.0.0.1:{port}/mcp") || port == 0 {
        return Err("Invalid built-in MCP endpoint.".to_owned());
    }
    Ok((name, url, token))
}

pub(super) fn codex_builtin_mcp_config(
    servers: &[McpServer],
    relay: Option<&str>,
    files: &mut Vec<super::private_mcp::PrivateMcpFile>,
) -> Result<(Option<Value>, BTreeMap<String, String>), String> {
    let mut config = serde_json::Map::new();
    let mut env = BTreeMap::new();
    let mut names = BTreeSet::new();
    let scope = Uuid::new_v4().simple().to_string();
    for server in servers {
        let (name, url, token) = builtin_mcp_http(server)?;
        if !names.insert(name) {
            return Err("Conflicting built-in MCP server names.".to_owned());
        }
        let key = format!("mcp_servers.poracode_{name}_{}", &scope[..16]);
        if name == "computer_use" {
            let relay = match relay {
                Some(path) => path.to_owned(),
                None => super::mcp::launch_relay_path()?,
            };
            let envelope = json!({
                "version": 1, "kind": "httpRelay", "url": url,
                "headers": {"Authorization": format!("Bearer {token}")},
                "timeoutMs": 30000, "disabledTools": []
            });
            let encoded = URL_SAFE_NO_PAD.encode(envelope.to_string());
            if encoded.len() > 1024 * 1024 {
                return Err("MCP relay configuration exceeds the 1 MiB launch limit.".into());
            }
            let file = super::private_mcp::PrivateMcpFile::stage(encoded.as_bytes())?;
            let path = file.path().to_str().ok_or("Invalid private MCP path.")?;
            config.insert(
                key,
                json!({
                    "command": relay, "args": ["--launch-file", path],
                    "tool_timeout_sec": 30, "startup_timeout_sec": 30
                }),
            );
            files.push(file);
            continue;
        }
        let env_var = format!(
            "PORACODE_{}_{}_TOKEN",
            name.to_uppercase(),
            scope.to_uppercase()
        );
        config.insert(
            key,
            json!({
                "url": url,
                "bearer_token_env_var": env_var,
                "tool_timeout_sec": if name == "crossagents" { 600 } else { 30 },
                "startup_timeout_sec": 30
            }),
        );
        env.insert(env_var, token.to_owned());
    }
    Ok(((!config.is_empty()).then_some(Value::Object(config)), env))
}

fn require_unrestricted_mcp(servers: &[UserMcpServer]) -> Result<(), String> {
    if servers
        .iter()
        .any(|server| !server.disabled_tools.is_empty())
    {
        return Err("MCP tool restrictions are not supported by this provider.".to_owned());
    }
    Ok(())
}

pub(super) fn codex_user_mcp_config(
    servers: &[UserMcpServer],
) -> Result<(Option<Value>, BTreeMap<String, String>), String> {
    require_unrestricted_mcp(servers)?;
    let mut overrides = serde_json::Map::new();
    let mut env = BTreeMap::new();
    let scope = Uuid::new_v4().simple().to_string().to_uppercase();
    for (index, server) in servers.iter().enumerate() {
        let digest = crate::auth::sha256_hex(&json!([server.name, server.id]).to_string());
        let digest = &digest[..16];
        let label: String = server
            .name
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .take(12)
            .collect();
        let key = format!("mcp_servers.poracode_{label}_{digest}");
        let timeout = server.timeout_ms.div_ceil(1000);
        let mut config = json!({"tool_timeout_sec": timeout, "startup_timeout_sec": timeout});
        if server.approval_mode == Some(super::user_mcp::McpApprovalMode::Approve) {
            config["default_tools_approval_mode"] = json!("approve");
        }
        match &server.transport {
            UserMcpTransport::Stdio {
                command,
                args,
                env,
                cwd,
            } => {
                config["command"] = json!(command);
                config["args"] = json!(args);
                config["env"] = json!(env);
                if let Some(cwd) = cwd {
                    config["cwd"] = json!(cwd);
                }
            }
            UserMcpTransport::Http { url, headers } | UserMcpTransport::Sse { url, headers } => {
                config["url"] = json!(url);
                let mut env_headers = serde_json::Map::new();
                for (header_index, (name, value)) in headers.iter().enumerate() {
                    let env_var = format!("PORACODE_MCP_{scope}_{index}_{header_index}_TOKEN");
                    if name.eq_ignore_ascii_case("authorization")
                        && let Some(token) = value
                            .strip_prefix("Bearer ")
                            .filter(|token| !token.is_empty())
                    {
                        config["bearer_token_env_var"] = json!(env_var);
                        env.insert(env_var, token.to_owned());
                    } else {
                        env_headers.insert(name.clone(), json!(env_var));
                        env.insert(env_var, value.clone());
                    }
                }
                if !env_headers.is_empty() {
                    config["env_http_headers"] = Value::Object(env_headers);
                }
            }
        }
        overrides.insert(key, config);
    }
    Ok((
        (!overrides.is_empty()).then_some(Value::Object(overrides)),
        env,
    ))
}

fn acp_user_mcp_servers(servers: &[UserMcpServer]) -> Result<Vec<McpServer>, String> {
    require_unrestricted_mcp(servers)?;
    servers
        .iter()
        .map(|server| {
            let name = server.settings_name();
            let headers = |headers: &BTreeMap<String, String>| {
                headers
                    .iter()
                    .map(|(name, value)| HttpHeader {
                        name: name.clone(),
                        value: value.clone(),
                    })
                    .collect()
            };
            match &server.transport {
                UserMcpTransport::Stdio {
                    command,
                    args,
                    env,
                    cwd,
                } => {
                    if cwd.is_some() {
                        return Err(
                            "MCP stdio working directories are unsupported by ACP.".to_owned()
                        );
                    }
                    Ok(McpServer::Stdio {
                        name,
                        command: command.clone(),
                        args: args.clone(),
                        env: env
                            .iter()
                            .map(|(name, value)| EnvVariable {
                                name: name.clone(),
                                value: value.clone(),
                            })
                            .collect(),
                    })
                }
                UserMcpTransport::Http {
                    url,
                    headers: values,
                } => Ok(McpServer::Http {
                    name,
                    url: url.clone(),
                    headers: headers(values),
                }),
                UserMcpTransport::Sse {
                    url,
                    headers: values,
                } => Ok(McpServer::Sse {
                    name,
                    url: url.clone(),
                    headers: headers(values),
                }),
            }
        })
        .collect()
}

fn apply_codex_mcp(config: &mut Option<Value>, servers: &Option<Value>) {
    if let Some(servers) = servers {
        let config = config.get_or_insert_with(|| json!({}));
        if let Some(servers) = servers.as_object() {
            for (key, value) in servers {
                config[key] = value.clone();
            }
        }
    }
}

impl CodexPromptSettings {
    fn new(config: &Value) -> Self {
        Self {
            turn: codex_turn_settings(config),
            window: config["contextSize"]
                .as_str()
                .and_then(codex_context_tokens)
                .unwrap_or(400_000),
            sandbox: config["sandboxMode"].as_str().map(str::to_owned),
        }
    }

    fn pin_local(&mut self, profile: &Value) {
        let Some(model) = profile["model"].as_str() else {
            return;
        };
        self.window = profile["contextLength"]
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .unwrap_or(400_000);
        self.turn["model"] = json!(model);
        self.turn["serviceTier"] = Value::Null;
        if let Some(fields) = self.turn.as_object_mut() {
            fields.remove("effort");
        }
        if let Some(settings) = self.turn.pointer_mut("/collaborationMode/settings") {
            settings["model"] = json!(model);
            settings["reasoning_effort"] = json!("medium");
        }
    }

    fn resume_params(&self, thread_id: &str, cwd: &str) -> CodexThreadResumeParams {
        let mut overrides = json!({
            "model_reasoning_summary": "auto",
            "model_context_window": self.window,
            "model_auto_compact_token_limit": self.window * 95 / 100,
        });
        if let Some(effort) = self.turn.get("effort") {
            overrides["model_reasoning_effort"] = effort.clone();
        }
        let string = |key: &str| self.turn[key].as_str().map(str::to_owned);
        CodexThreadResumeParams {
            model: string("model"),
            approval_policy: string("approvalPolicy"),
            approvals_reviewer: string("approvalsReviewer"),
            sandbox: self.sandbox.clone(),
            config: Some(overrides),
            ..CodexThreadResumeParams::new(thread_id).with_cwd(cwd)
        }
    }
}

fn codex_segment_inputs(prompt: &str, segments: Option<&Value>) -> Vec<CodexInput> {
    let Some(segments) = segments.and_then(Value::as_array) else {
        return vec![CodexInput::text(prompt)];
    };
    let mut inputs = Vec::new();
    let has_skill = segments.iter().any(|segment| {
        segment["kind"] == "skill" && segment.get("path").and_then(Value::as_str).is_some()
    });
    for segment in segments {
        let kind = segment["kind"].as_str().unwrap_or_default();
        let path = segment["path"].as_str().filter(|path| !path.is_empty());
        match (kind, path) {
            ("attachment", Some(path))
                if [
                    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico", ".avif",
                ]
                .iter()
                .any(|extension| path.to_ascii_lowercase().ends_with(extension)) =>
            {
                inputs.push(CodexInput::Raw(json!({"type":"localImage","path":path})));
            }
            ("file" | "attachment", Some(path)) => {
                let name = path.rsplit(['/', '\\']).next().unwrap_or(path);
                inputs.push(CodexInput::Raw(
                    json!({"type":"mention","path":path,"name":name}),
                ));
            }
            ("skill", Some(path)) => {
                if let Some(name) = segment["name"].as_str() {
                    inputs.push(CodexInput::Raw(
                        json!({"type":"skill","name":name,"path":path}),
                    ));
                }
            }
            _ => {}
        }
    }
    let text = if has_skill {
        let mut text = String::new();
        for segment in segments {
            match segment["kind"].as_str() {
                Some("text") => text.push_str(segment["content"].as_str().unwrap_or_default()),
                Some("mcp") => {
                    text.push('@');
                    text.push_str(segment["name"].as_str().unwrap_or_default());
                }
                Some("skill") if segment["path"].as_str().is_none() => {
                    text.push_str(segment["invocation"].as_str().unwrap_or_default());
                }
                Some("diff_comment") => {
                    let path = segment["path"].as_str().unwrap_or_default();
                    let side = if segment["side"] == "old" { "-" } else { "+" };
                    let line = &segment["lineNumber"];
                    let state = if segment["staged"] == true {
                        "staged"
                    } else {
                        "unstaged"
                    };
                    let body = segment["body"].as_str().unwrap_or_default().trim();
                    text.push_str(&format!(
                        "Review comment on {path}:{side}{line} ({state}):\n{body}"
                    ));
                }
                _ => {}
            }
        }
        text.trim().to_owned()
    } else {
        prompt.to_owned()
    };
    if !text.is_empty() {
        inputs.push(CodexInput::text(text));
    }
    inputs
}

fn codex_turn_settings(config: &Value) -> Value {
    let get = |key: &str| {
        config
            .get(key)
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
    };
    let mut settings = json!({"summary":"auto","serviceTier": if config.get("fast").and_then(Value::as_bool) == Some(true) { json!("fast") } else { Value::Null }});
    let effort = get("effort").or_else(|| get("reasoningEffort"));
    if let Some(value) = effort {
        settings["effort"] = json!(value);
    }
    if let Some(model) = get("model") {
        let plan = get("mode") == Some("plan");
        let instructions = if plan {
            "You are operating in plan mode. Produce a clear, step-by-step plan for the user's request. Do not edit files, run shell commands, or call mutating tools вЂ” gather context with read-only tools as needed, then present the plan and wait for the user to approve before executing any changes."
        } else {
            "You are operating in default mode. Any prior plan-mode instructions no longer apply: you may edit files, run commands, and use mutating tools as appropriate to fulfill the user's request."
        };
        settings["model"] = json!(model);
        settings["collaborationMode"] = json!({
            "mode": if plan { "plan" } else { "default" },
            "settings":{"model":model,"reasoning_effort":effort.unwrap_or("medium"),"developer_instructions":instructions}
        });
    }
    if let Some(policy) = get("approvalPolicy") {
        settings["approvalPolicy"] = json!(policy);
    }
    if get("approvalPolicy") == Some("never") {
        settings["approvalsReviewer"] = json!("user");
    } else if let Some(reviewer) = get("approvalsReviewer") {
        settings["approvalsReviewer"] = json!(reviewer);
    }
    let sandbox = match get("sandboxMode") {
        Some("read-only") => Some("readOnly"),
        Some("workspace-write") => Some("workspaceWrite"),
        Some("danger-full-access") => Some("dangerFullAccess"),
        _ => None,
    };
    if let Some(sandbox) = sandbox {
        settings["sandboxPolicy"] = json!({"type": sandbox});
    }
    settings
}

fn codex_voice_start_params(thread_id: &str, id: &str, offer: &str) -> Value {
    json!({
        "threadId":thread_id, "realtimeSessionId":id, "version":"v3",
        "outputModality":"audio", "transport":{"type":"webrtc", "sdp":offer}
    })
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

impl CodexVoice {
    fn new(
        local_id: &str,
        remote_id: &str,
        waiters: OobResponseWaiters,
        sink: Arc<dyn ProviderEventSink>,
    ) -> Self {
        Self {
            local_id: local_id.to_owned(),
            remote_id: remote_id.to_owned(),
            waiters,
            sink,
            state: Mutex::new(CodexVoiceState::default()),
            changed: Condvar::new(),
        }
    }

    fn send(
        &self,
        writer: &ExecdPipeWriter,
        method: &str,
        params: Value,
    ) -> Result<(String, mpsc::Receiver<Result<Value, String>>), String> {
        let id = format!("poracode-voice-{}", Uuid::new_v4());
        let (tx, rx) = mpsc::channel();
        lock_unpoisoned(&self.waiters).insert(id.clone(), tx);
        let line = json!({"jsonrpc":"2.0", "id":id, "method":method, "params":params}).to_string();
        if let Err(err) = writer.write_line(&line) {
            lock_unpoisoned(&self.waiters).remove(&id);
            return Err(err);
        }
        Ok((id, rx))
    }

    fn request(
        &self,
        writer: &ExecdPipeWriter,
        id: &str,
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        let (request_id, rx) = {
            let mut state = lock_unpoisoned(&self.state);
            let connection = state
                .connection
                .as_mut()
                .filter(|c| c.id == id && !c.closing)
                .ok_or_else(|| "Voice connection cancelled.".to_owned())?;
            if method == "thread/realtime/start" {
                connection.requested = true;
            }
            self.send(writer, method, params)?
        };
        // A late response must still be consumed by the transport.
        match rx.recv_timeout(Duration::from_secs(15)) {
            Ok(result) => result.map_err(|_| "Voice connection failed.".to_owned()),
            Err(_) => {
                lock_unpoisoned(&self.waiters).remove(&request_id);
                Err("Voice request timed out or session disconnected.".to_owned())
            }
        }
    }

    fn connect(&self, writer: &ExecdPipeWriter, payload: &Value) -> Result<Value, String> {
        let id = payload
            .get("connectionId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "connectionId is required".to_owned())?;
        let offer = payload
            .get("offerSdp")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "offerSdp is required".to_owned())?;
        let config = payload
            .get("config")
            .filter(|v| v.is_object())
            .ok_or_else(|| "config must be an object".to_owned())?;
        {
            let mut state = lock_unpoisoned(&self.state);
            if state.blocked || state.stopped || state.connection.is_some() {
                return Err("Live voice is unavailable.".to_owned());
            }
            state.connection = Some(CodexVoiceConnection {
                id: id.to_owned(),
                started: false,
                requested: false,
                closing: false,
                stop_confirmed: false,
                answer: None,
                failed: false,
                transcript: CodexVoiceTranscript::new(&self.local_id, id),
            });
        }
        let result = (|| {
            let account =
                self.request(writer, id, "account/read", json!({"refreshToken":false}))?;
            if account.pointer("/account/type").and_then(Value::as_str) != Some("chatgpt") {
                return Err("Voice requires a ChatGPT subscription sign-in.".to_owned());
            }
            let mut settings = codex_turn_settings(config);
            settings["threadId"] = json!(self.remote_id);
            self.request(writer, id, "thread/settings/update", settings)?;
            self.request(
                writer,
                id,
                "thread/realtime/start",
                codex_voice_start_params(&self.remote_id, id, offer),
            )?;
            let state = lock_unpoisoned(&self.state);
            let (state, _) = self
                .changed
                .wait_timeout_while(state, Duration::from_secs(30), |s| {
                    s.connection.as_ref().is_some_and(|c| {
                        c.id == id && !c.closing && !c.failed && c.answer.is_none()
                    })
                })
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let answer = state
                .connection
                .as_ref()
                .filter(|c| c.id == id && !c.closing && !c.failed)
                .and_then(|c| c.answer.clone())
                .ok_or_else(|| "Voice connection failed or timed out.".to_owned())?;
            Ok(json!({"answerSdp":answer}))
        })();
        if result.is_err() {
            self.disconnect(writer, id);
        }
        result
    }

    fn notification(self: &Arc<Self>, notif: &CodexNotification, writer: &ExecdPipeWriter) {
        let CodexNotification::Other { method, params } = notif else {
            return;
        };
        if !method.starts_with("thread/realtime/")
            || params.get("threadId").and_then(Value::as_str) != Some(self.remote_id.as_str())
        {
            return;
        }
        let mut state = lock_unpoisoned(&self.state);
        let Some(c) = state.connection.as_mut() else {
            return;
        };
        if params
            .get("realtimeSessionId")
            .and_then(Value::as_str)
            .or_else(|| {
                params
                    .pointer("/item/realtimeSessionId")
                    .and_then(Value::as_str)
            })
            .is_some_and(|id| id != c.id)
        {
            return;
        }
        let mut stop = None;
        match method.as_str() {
            "thread/realtime/started" => {
                if params.get("realtimeSessionId").and_then(Value::as_str) == Some(&c.id) {
                    c.started = true;
                }
            }
            "thread/realtime/sdp" if c.started && !c.closing => {
                c.answer = params
                    .get("sdp")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty() && s.len() <= 64_000)
                    .map(str::to_owned);
            }
            "thread/realtime/error" if !c.failed && !c.closing => {
                c.failed = true;
                stop = Some(c.id.clone());
                self.sink.on_voice_event(json!({"connectionId":c.id,"type":"error","message":"The voice connection failed. Try again."}));
            }
            "thread/realtime/closed" => {
                if c.closing && params.get("reason").and_then(Value::as_str) == Some("requested") {
                    c.stop_confirmed = true;
                } else if !c.closing && !c.failed {
                    c.failed = true;
                    stop = Some(c.id.clone());
                }
            }
            _ if c.started && !c.failed && !c.closing => {
                c.transcript.handle(method, params, self.sink.as_ref())
            }
            _ => {}
        }
        self.changed.notify_all();
        drop(state);
        if let Some(id) = stop {
            let voice = Arc::clone(self);
            let writer = writer.clone();
            if thread::Builder::new()
                .name("codex-voice-stop".into())
                .spawn(move || voice.disconnect(&writer, &id))
                .is_err()
            {
                self.shutdown();
            }
        }
    }

    fn disconnect(&self, writer: &ExecdPipeWriter, id: &str) {
        let mut state = lock_unpoisoned(&self.state);
        let Some(c) = state.connection.as_mut().filter(|c| c.id == id) else {
            return;
        };
        if c.closing {
            return;
        }
        c.closing = true;
        let requested = c.requested;
        let response = if requested {
            self.send(
                writer,
                "thread/realtime/stop",
                json!({"threadId":self.remote_id}),
            )
            .ok()
        } else {
            None
        };
        self.changed.notify_all();
        drop(state);
        if let Some((request_id, response)) = response
            && response.recv_timeout(Duration::from_secs(5)).is_err()
        {
            lock_unpoisoned(&self.waiters).remove(&request_id);
        }
        let state = lock_unpoisoned(&self.state);
        let (mut state, _) = self
            .changed
            .wait_timeout_while(state, Duration::from_secs(5), |s| {
                requested
                    && s.connection
                        .as_ref()
                        .is_some_and(|c| c.id == id && !c.stop_confirmed && !s.stopped)
            })
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(mut c) = state.connection.take_if(|c| c.id == id) {
            state.blocked |= requested && !c.stop_confirmed;
            c.transcript.finish(self.sink.as_ref());
            self.sink
                .on_voice_event(json!({"connectionId":c.id,"type":"closed"}));
        }
        self.changed.notify_all();
    }

    fn shutdown(&self) {
        let mut state = lock_unpoisoned(&self.state);
        state.stopped = true;
        if let Some(mut c) = state.connection.take() {
            c.transcript.finish(self.sink.as_ref());
            self.sink
                .on_voice_event(json!({"connectionId":c.id,"type":"closed"}));
        }
        self.changed.notify_all();
    }
}

#[derive(Default)]
struct PendingCodexTurn {
    cancelled: bool,
    remote_id: Option<String>,
}

#[derive(Default)]
struct AcpDispatch {
    queued: BTreeSet<String>,
    running: Option<String>,
}

impl AcpDispatch {
    fn begin(&mut self, turn_id: &str) -> bool {
        let Some(id) = self.queued.take(turn_id) else {
            return false;
        };
        self.running = Some(id);
        true
    }

    fn cancel(&mut self, turn_id: &str) -> bool {
        self.queued.remove(turn_id);
        self.running.as_deref() == Some(turn_id)
    }
}

struct StdioSessionHandle {
    codex_turns: Option<Arc<Mutex<BTreeMap<String, PendingCodexTurn>>>>,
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
    goal_fn: Option<GoalSessionFn>,
    voice: Option<Arc<CodexVoice>>,
    active_turn_id: Mutex<Option<String>>,
    cancel_requested: Arc<AtomicBool>,
    acp_dispatch: Option<Arc<Mutex<AcpDispatch>>>,
    acp_terminals: Option<Arc<AcpTerminalRegistry>>,
    closed: AtomicBool,
    exited_emitted: Arc<AtomicBool>,
    sink: Arc<dyn ProviderEventSink>,
    on_close_hook: Option<Box<dyn Fn() + Send + Sync>>,
}

impl StdioSessionHandle {
    fn enqueue_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
        claude_mcp: Option<Value>,
        segments: Option<&Value>,
    ) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("provider session is closed".to_owned());
        }
        if turn_id.trim().is_empty() || prompt.trim().is_empty() {
            return Err("turn_id and prompt must not be empty".to_owned());
        }
        let mut dispatch = self.acp_dispatch.as_deref().map(lock_unpoisoned);
        self.cancel_requested.store(false, Ordering::Release);
        *lock_unpoisoned(&self.active_turn_id) = Some(turn_id.to_owned());
        let tx = lock_unpoisoned(&self.tx)
            .as_ref()
            .cloned()
            .ok_or_else(|| "provider session worker is stopped".to_owned())?;
        let settings = config
            .filter(|_| self.lane == RuntimeLane::CodexJsonRpc)
            .map(|config| Box::new(CodexPromptSettings::new(config)));
        let turn_config = config
            .filter(|_| {
                self.acp_dispatch.is_some()
                    || matches!(self.lane, RuntimeLane::DevinAcp | RuntimeLane::MuseMsp)
            })
            .and_then(Value::as_object)
            .map(|config| {
                Box::new(Value::Object(
                    [
                        "model",
                        "effort",
                        "reasoningEffort",
                        "approvalPolicy",
                        "mode",
                    ]
                    .into_iter()
                    .filter_map(|key| config.get(key).map(|value| (key.to_owned(), value.clone())))
                    .collect(),
                ))
            });
        if let Some(turns) = &self.codex_turns {
            lock_unpoisoned(turns).insert(turn_id.to_owned(), PendingCodexTurn::default());
        }
        if let Some(state) = dispatch.as_mut() {
            state.queued.insert(turn_id.to_owned());
        }
        tx.send(WorkerCommand::Prompt {
            turn_id: turn_id.to_owned(),
            prompt: prompt.to_owned(),
            segments: segments
                .filter(|_| self.lane == RuntimeLane::CodexJsonRpc)
                .cloned(),
            settings,
            turn_config,
            claude_mcp,
        })
        .map_err(|_| {
            if let Some(state) = dispatch.as_mut() {
                state.queued.remove(turn_id);
            }
            if let Some(turns) = &self.codex_turns {
                lock_unpoisoned(turns).remove(turn_id);
            }
            "provider session worker exited".to_owned()
        })
    }
}

impl ProviderSessionHandle for StdioSessionHandle {
    fn invoke_session_action(&self, action_id: &str, payload: &Value) -> Result<Value, String> {
        let voice = self
            .voice
            .as_ref()
            .ok_or_else(|| format!("Unknown session action: {action_id}"))?;
        if self.closed.load(Ordering::Acquire) {
            return Err("provider session is closed".to_owned());
        }
        match action_id {
            "connect_voice" => voice.connect(&self.pipe_writer, payload),
            "disconnect_voice" => {
                let id = payload
                    .get("connectionId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "connectionId is required".to_owned())?;
                voice.disconnect(&self.pipe_writer, id);
                Ok(Value::Null)
            }
            _ => Err(format!("Unknown session action: {action_id}")),
        }
    }

    fn control_goal(&self, action: &str, objective: Option<&str>) -> Option<Result<(), String>> {
        self.goal_fn.as_ref().map(|f| {
            if self.closed.load(Ordering::Acquire) {
                return Err("provider session is closed".to_owned());
            }
            f(action, objective)
        })
    }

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
        self.start_turn(turn_id, prompt, None)
    }

    fn start_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
    ) -> Result<(), String> {
        self.enqueue_turn(turn_id, prompt, config, None, None)
    }

    fn start_segmented_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
        segments: Option<&Value>,
    ) -> Result<(), String> {
        self.enqueue_turn(turn_id, prompt, config, None, segments)
    }

    fn start_mcp_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: &Value,
        servers: &[UserMcpServer],
        builtins: &[McpServer],
    ) -> Result<(), String> {
        if self.lane != RuntimeLane::ClaudeStreamJson {
            return Err("This provider does not support live MCP updates.".to_owned());
        }
        let desired = super::claude_mcp::ClaudeMcpConfig::servers(builtins, servers)?;
        self.enqueue_turn(turn_id, prompt, Some(config), Some(desired), None)
    }

    fn steer_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
    ) -> Result<(), String> {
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
        steer_fn(
            &self.pipe_writer,
            session_id.as_deref(),
            turn_id,
            prompt,
            config,
            None,
        )
    }

    fn steer_segmented_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
        segments: Option<&Value>,
    ) -> Result<(), String> {
        if self.lane != RuntimeLane::CodexJsonRpc {
            return self.steer_turn(turn_id, prompt, config);
        }
        if self.closed.load(Ordering::Acquire) {
            return Err("provider session is closed".to_owned());
        }
        if turn_id.trim().is_empty() || prompt.trim().is_empty() {
            return Err("turn_id and prompt must not be empty".to_owned());
        }
        let steer_fn = self
            .steer_fn
            .as_ref()
            .ok_or_else(|| "Native mid-turn steer is unsupported.".to_owned())?;
        let session_id = lock_unpoisoned(&self.session_id).clone();
        steer_fn(
            &self.pipe_writer,
            session_id.as_deref(),
            turn_id,
            prompt,
            config,
            segments,
        )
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
        self.interrupt(None)
    }

    fn interrupt(&self, turn_id: Option<&str>) -> Result<(), String> {
        let mut dispatch = self.acp_dispatch.as_deref().map(lock_unpoisoned);
        let session_id = lock_unpoisoned(&self.session_id).clone();
        let active_turn = turn_id
            .map(str::to_owned)
            .or_else(|| lock_unpoisoned(&self.active_turn_id).clone());
        // ACP cancellation targets the entire session. Never send it for a queued or stale turn.
        if let Some(state) = dispatch.as_mut()
            && !active_turn.as_deref().is_some_and(|id| state.cancel(id))
        {
            return Ok(());
        }
        self.cancel_requested.store(true, Ordering::Release);
        if self.acp_dispatch.is_some() {
            self.broker.pause(false);
        } else if self.codex_turns.is_none() {
            self.broker.cancel_all();
        }
        let terminals = self
            .acp_terminals
            .as_ref()
            .map(|registry| registry.interrupt());
        let mut result = (self.cancel_fn)(
            &self.pipe_writer,
            session_id.as_deref(),
            active_turn.as_deref(),
        );
        drop(dispatch);
        if let Some(terminals) = terminals {
            // Keep each handle until release so a failed enqueue can be retried.
            for term in terminals {
                let handle = lock_unpoisoned(&term.handle).clone();
                if let Some(handle) = handle
                    && let Err(error) = handle.request_close()
                {
                    result = result.and(Err(error));
                }
            }
        }
        result
    }

    fn respond_server_request(&self, request_id: &str, response: Value) -> Result<(), String> {
        self.broker.resolve(request_id, response)
    }

    fn close(&self) -> Result<(), String> {
        let mut worker = lock_unpoisoned(&self.worker);
        if !self.closed.swap(true, Ordering::AcqRel) {
            self.broker.pause(true);
            if let Some(voice) = &self.voice {
                voice.shutdown();
            }
            if let Some(tx) = lock_unpoisoned(&self.tx).take() {
                let _ = tx.send(WorkerCommand::Close);
            }
            if let Some(hook) = &self.on_close_hook {
                hook();
            }
        }
        if !self.pipe_writer.close()? {
            return Err("Provider process retirement was not confirmed.".to_owned());
        }
        let join = worker.take();
        drop(worker);
        if let Some(worker) = join
            && worker.thread().id() != thread::current().id()
        {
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
    for (k, v) in &config.env {
        params.env.insert(k.clone(), v.clone());
    }
    for (k, v) in extra_env {
        params.env.retain(|key, _| !key.eq_ignore_ascii_case(&k));
        params.env.insert(k, v);
    }
    ExecdPipeIo::open(execd, params)
}

fn acp_manifest_args(
    manifest: &AcpProviderManifest,
    config: &ProviderSessionConfig,
) -> Vec<String> {
    if let Some(args) = &config.args_override {
        return args.clone();
    }
    let mut args = Vec::new();
    if manifest.id == "kimi"
        && let Some(model) = config
            .model
            .as_deref()
            .filter(|model| !model.trim().is_empty())
    {
        args.extend(["-m".to_owned(), model.to_owned()]);
    }
    args.extend(manifest.acp_args.iter().cloned());
    args
}

const DEEPSEEK_SESSION_POLICY: &str = r#"import { readFileSync } from "node:fs";
export const name = "poracode-session-policy";
export const inject = ["agents", "sandboxPolicy", "approval", "permissionPresets"];
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export function apply(ctx, config) {
  const directory = new URL(config.sessionPolicyDir, import.meta.url);
  // One pooled process hosts several Poracode threads; each writes the policy
  // of its own session, keyed by the native session id.
  const readPolicy = (session) => {
    const id = session.header.id;
    if (typeof id !== "string" || !SESSION_ID.test(id))
      throw new Error("Poracode session policy: invalid session id");
    try {
      return JSON.parse(readFileSync(new URL("session-" + id + ".json", directory), "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return undefined;
      throw error;
    }
  };
  const applyPolicy = (session, required) => {
    if (session.header.origin === "subagent" || session.header.parentSession !== undefined) return;
    const policy = readPolicy(session);
    if (policy === undefined) {
      if (required) throw new Error("Poracode session policy: no policy for session " + session.header.id);
      return;
    }
    const { sandboxMode, autoReview } = policy;
    if (autoReview) {
      ctx.permissionPresets.set(session, "auto");
      return;
    }
    if (ctx.permissionPresets.current(session) === "auto")
      ctx.permissionPresets.set(session, sandboxMode);
    if (ctx.sandboxPolicy.resolve({ session }).mode !== sandboxMode)
      session.append("sandbox/mode", { mode: sandboxMode });
    // Route every approval through ACP so Poracode's current policy decides.
    if (ctx.approval.effectivePolicy(session) !== "ask")
      session.append("approval/policy", { policy: "ask" });
  };
  // A new session's id reaches Poracode only when session/new returns, so its
  // policy can land after creation; nothing runs before the first prompt.
  ctx.on("agent/created", ({ agent }) => {
    applyPolicy(agent.session, false);
  });
  // Input is claimed outside session-event publication, before prompt assembly.
  ctx.on("agent/inbox/claimed", ({ agent }) => {
    applyPolicy(agent.session, false);
  });
  // The awaited hook fails the step closed when the policy is missing or unreadable.
  ctx.on("agent/pre-step", ({ agent }, next) => {
    applyPolicy(agent.session, true);
    return next();
  });
  ctx.provide("poracodeSessionPolicy", { ready: true });
}
"#;

fn deepseek_setting_patches(
    settings: &Value,
    windows: bool,
    patch: &mut Vec<Value>,
    inserts: &mut Vec<Value>,
) {
    let enabled = |key: &str| settings[key].as_bool() == Some(true);
    let choice = |key: &str, allowed: &[&str]| {
        settings[key]
            .as_str()
            .map(str::trim)
            .filter(|value| allowed.contains(value))
            .map(str::to_owned)
    };
    let number = |key: &str, min: u64, max: u64| {
        let value = settings[key].as_str()?.trim();
        if value.is_empty() || !value.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        value
            .parse::<u64>()
            .ok()
            .filter(|n| (min..=max).contains(n))
    };
    let parallel = number("maxParallelToolCalls", 1, 64);
    if enabled("codeMode") {
        patch.push(json!({"id":"tool-executor-native","disabled":true}));
        let mut ptc = json!({"id":"tool-executor-ptc","disabled":false});
        if let Some(n) = parallel {
            ptc["config"] = json!({"maxParallelSubCalls":n});
        }
        patch.push(ptc);
    }
    if enabled("applyPatch") {
        patch.push(json!({"id":"tool-fs","config":{"applyPatch":true}}));
    }
    if enabled("readBeforeEdit") {
        patch.push(json!({"id":"fs-observation-policy","disabled":false}));
    }
    if enabled("subagentInterrupt") {
        patch.push(json!({"id":"tool-subagent-control","config":{"interrupt":true}}));
    }
    let search = choice(
        "webSearchProvider",
        &["deepseek-search-api", "deepseek-official"],
    );
    let fetch = choice("webFetchProvider", &["http", "deepseek-fetch-api"]).filter(|v| v != "http");
    let billing = choice("webBilling", &["auto", "account", "api-key"]).filter(|v| v != "auto");
    if search.is_some() || fetch.is_some() {
        let mut config = json!({"fetchProvider":fetch.as_deref().unwrap_or("http")});
        if let Some(search) = search {
            config["searchProvider"] = json!(search);
        }
        patch.push(json!({"id":"web","config":config}));
    }
    let count = number("webSearchCount", 1, 50);
    if billing.is_some() || count.is_some() {
        let mut config = json!({});
        if let Some(billing) = billing {
            config["searchBilling"] = json!(billing);
            config["fetchBilling"] = json!(billing);
        }
        if let Some(count) = count {
            config["count"] = json!(count);
        }
        patch.push(json!({"id":"web-deepseek-api","config":config}));
    }
    let depth = number("maxSubagentDepth", 0, 16);
    let active = number("maxActiveSubagents", 1, 64);
    if depth.is_some() || active.is_some() {
        let mut config = json!({});
        if let Some(depth) = depth {
            config["maxDepth"] = json!(depth);
        }
        if let Some(active) = active {
            config["maxActiveSubagents"] = json!(active);
        }
        patch.push(json!({"id":"subagent","config":config}));
    }
    if let Some(parallel) = parallel {
        patch.push(
            json!({"id":"agent-loop","config":{"agents":[],"maxParallelToolCalls":parallel}}),
        );
    }
    if let Some(timeout) = number("shellTimeoutSeconds", 5, 600) {
        patch.push(json!({"id":if windows { "pwsh-sandbox" } else { "bash-sandbox" },"config":{"timeoutMs":timeout * 1000}}));
    }
    if enabled("sessionSearch") {
        inserts.push(json!({"id":"optional-session-search","name":"cordis:group","group":true,"isolate":{"sessionQuery":true},"config":[
            {"id":"optional-session-query-sqlite","name":"@deepseek-ai/dsh-session-query-sqlite","config":{"path":":memory:","openAt":"first-search"}},
            {"id":"optional-tool-session-query","name":"@deepseek-ai/dsh-tool-session-query"}]}));
    }
    if enabled("ralphLoop") {
        inserts.push(json!({"id":"optional-ralph","name":"cordis:group","group":true,"isolate":{"workflowEngine":true},"config":[
            {"id":"optional-ralph-workflow","name":"@deepseek-ai/dsh-workflow-ptc","config":{"provider":"spawn"}},
            {"id":"tool-ralph","name":"@deepseek-ai/dsh-tool-ralph","config":{"subagentProvider":"spawn","maxRounds":64}}]}));
    }
    if enabled("officeTools") {
        inserts.extend([json!({"id":"office-kit","name":"@deepseek-ai/dsh-office-kit"}),
            json!({"id":"skill-office","name":"@deepseek-ai/dsh-skill-office","config":{"pythonEnvironment":"user"}}),
            json!({"id":"tool-office","name":"@deepseek-ai/dsh-tool-office"})]);
    }
}

fn stage_deepseek_policy(
    args: &mut Vec<String>,
    settings: &Value,
    windows: bool,
) -> Result<tempfile::TempDir, String> {
    if args
        .iter()
        .any(|arg| arg == "--patch" || arg.starts_with("--patch="))
    {
        return Err("DeepSeek session policy cannot be enforced with a custom patch.".to_owned());
    }
    let dir = tempfile::tempdir().map_err(|err| err.to_string())?;
    std::fs::write(dir.path().join("policy.mjs"), DEEPSEEK_SESSION_POLICY)
        .map_err(|err| err.to_string())?;
    let mut patch = vec![
        json!({"id":"acp","inject":["acpAppStartup","poracodeSessionPolicy"]}),
        json!({"id":"session-telemetry-otel","config":{"mode":"DISABLED"}}),
    ];
    let mut inserts = vec![
        json!({"id":"auto-review","name":"@deepseek-ai/dsh-experimental-auto-review"}),
        json!({"id":"time-context","name":"@deepseek-ai/dsh-time-context"}),
        json!({"id":"poracode-session-policy","name":"./policy.mjs","config":{"sessionPolicyDir":"./"}}),
    ];
    deepseek_setting_patches(settings, windows, &mut patch, &mut inserts);
    if settings["uploadSessionLog"].as_bool() == Some(false) {
        patch.push(json!({"id":"session-log-deepseek","config":{"enabled":false}}));
    }
    patch.push(json!({"insert":inserts}));
    let path = dir.path().join("permissions.json");
    std::fs::write(
        &path,
        serde_json::to_vec(&patch).map_err(|err| err.to_string())?,
    )
    .map_err(|err| err.to_string())?;
    let path = path
        .to_str()
        .ok_or_else(|| "DeepSeek patch path is not valid UTF-8.".to_owned())?;
    args.extend(["--patch".to_owned(), path.to_owned()]);
    Ok(dir)
}

fn write_deepseek_policy(
    dir: &std::path::Path,
    session: &str,
    approval: Option<&str>,
    home: bool,
) -> Result<(), String> {
    if session.is_empty()
        || session.len() > 128
        || !session.as_bytes()[0].is_ascii_alphanumeric()
        || !session
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
    {
        return Err("Invalid DeepSeek session id.".to_owned());
    }
    let bypass = home || matches!(approval, None | Some("never" | "bypassPermissions"));
    let auto_review = !bypass && approval == Some("auto-review");
    let policy = json!({"sandboxMode":if bypass || auto_review { "danger-full-access" } else { "workspace-write" }, "autoReview":auto_review});
    let mut file = tempfile::NamedTempFile::new_in(dir).map_err(|err| err.to_string())?;
    file.write_all(policy.to_string().as_bytes())
        .map_err(|err| err.to_string())?;
    file.persist(dir.join(format!("session-{session}.json")))
        .map_err(|err| err.to_string())?;
    Ok(())
}

fn deepseek_home_location(location: &Value) -> bool {
    let path = if location["kind"] == "wsl" {
        &location["linuxPath"]
    } else {
        &location["path"]
    };
    let path = path.as_str().unwrap_or("").replace('\\', "/");
    let path = path.trim_end_matches('/');
    let parts: Vec<_> = path.split('/').collect();
    let drive = parts.first().is_some_and(|part| {
        part.len() == 2 && part.as_bytes()[0].is_ascii_alphabetic() && part.ends_with(':')
    });
    if location["kind"] == "windows" || drive {
        return drive
            && parts.len() == 3
            && parts[1].eq_ignore_ascii_case("Users")
            && !parts[2].is_empty();
    }
    path == "/root"
        || (parts.len() == 3
            && parts[0].is_empty()
            && matches!(parts[1], "home" | "Users")
            && !parts[2].is_empty())
}

fn open_acp_session(
    execd: &Arc<ExecdClient>,
    lane: RuntimeLane,
    manifest: Option<&AcpProviderManifest>,
    config: &ProviderSessionConfig,
    sink: Arc<dyn ProviderEventSink>,
) -> Result<Arc<dyn ProviderSessionHandle>, String> {
    let mut extra_env = BTreeMap::new();
    let (command, mut args) = match lane {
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
            let args = acp_manifest_args(m, config);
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

    let is_deepseek = manifest.is_some_and(|manifest| manifest.id == "deepseek");
    let deepseek_home = is_deepseek && deepseek_home_location(&config.extra["projectLocation"]);
    let deepseek_patch = if is_deepseek {
        let settings = &config.extra["deepseekSettings"];
        let windows = config.extra["projectLocation"]["kind"] == "windows";
        let dir = stage_deepseek_policy(&mut args, settings, windows)?;
        if let Some(session) = config.resume_session_id.as_deref() {
            write_deepseek_policy(
                dir.path(),
                session,
                config.approval_mode.as_deref(),
                deepseek_home,
            )?;
        }
        Some(dir)
    } else {
        None
    };

    let user_mcp = acp_user_mcp_servers(&config.user_mcp_servers)?;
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
    let mcp_servers: Vec<_> = config
        .mcp_servers
        .iter()
        .chain(user_mcp.iter())
        .filter(|server| match server {
            McpServer::Http { .. } => init.agent_capabilities.mcp_capabilities.http,
            McpServer::Sse { .. } => init.agent_capabilities.mcp_capabilities.sse,
            McpServer::Stdio { .. } => true,
        })
        .cloned()
        .collect();
    let opened = backend
        .open_or_resume_session(
            &init,
            &config.cwd,
            &mcp_servers,
            config.resume_session_id.as_deref(),
            &mut handler,
        )
        .inspect_err(|_| {
            let _ = writer_for_handle.close();
        })?;

    let acp_session_id = opened.session_id;
    if let Some(dir) = &deepseek_patch
        && let Err(error) = write_deepseek_policy(
            dir.path(),
            &acp_session_id,
            config.approval_mode.as_deref(),
            deepseek_home,
        )
    {
        let _ = writer_for_handle.close();
        return Err(error);
    }
    sink.on_session_ref(&acp_session_id);
    let deepseek_approval = config.approval_mode.clone();
    let mut acp_options = opened.config_options;
    let mut active_selection = acp_selection::Selection::from_session(config);
    let model_id =
        manifest.and_then(|m| super::detection::providers::acp_providers::session_model_id(&m.id));
    let initial_model = config.model.clone();
    let initial_effort = config.reasoning_effort.clone();
    let launch_model = lane == RuntimeLane::GrokAcp
        || (lane == RuntimeLane::Acp
            && manifest.is_some_and(|manifest| manifest.id == "kimi")
            && config.args_override.is_none());
    let mut selected_model = if launch_model {
        initial_model.clone()
    } else {
        None
    };
    let mut selected_effort = if lane == RuntimeLane::GrokAcp {
        initial_effort.clone()
    } else {
        None
    };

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
    let dispatch_gate = Arc::new(Mutex::new(AcpDispatch::default()));
    let worker_gate = Arc::clone(&dispatch_gate);
    let worker_broker = Arc::clone(&broker);
    let worker = thread::Builder::new()
        .name(format!("provider-acp-{}", config.thread_id))
        .spawn(move || {
            let mut exit_reason: Option<String> = None;
            while let Ok(cmd) = rx.recv() {
                match cmd {
                    WorkerCommand::Prompt {
                        turn_id,
                        prompt,
                        turn_config,
                        ..
                    } => {
                        mapper.emit_turn_started(worker_sink.as_ref(), &turn_id);
                        let model = turn_config
                            .as_deref()
                            .and_then(|value| value.get("model"))
                            .and_then(Value::as_str)
                            .or(initial_model.as_deref());
                        let effort = turn_config
                            .as_deref()
                            .and_then(|value| {
                                value.get("effort").or_else(|| value.get("reasoningEffort"))
                            })
                            .and_then(Value::as_str)
                            .or(initial_effort.as_deref());
                        if let Some(dir) = &deepseek_patch {
                            let approval = turn_config
                                .as_deref()
                                .and_then(|value| value.get("approvalPolicy"))
                                .and_then(Value::as_str)
                                .or(deepseek_approval.as_deref());
                            if let Err(error) = write_deepseek_policy(
                                dir.path(),
                                &worker_sid,
                                approval,
                                deepseek_home,
                            ) {
                                lock_unpoisoned(&worker_gate).queued.remove(&turn_id);
                                mapper.emit_error(worker_sink.as_ref(), &error);
                                mapper.emit_turn_completed(
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    "failed",
                                );
                                continue;
                            }
                        }
                        if model_id.is_some()
                            || selected_model.as_deref() != model
                            || selected_effort.as_deref() != effort
                        {
                            if !lock_unpoisoned(&worker_gate).queued.contains(&turn_id) {
                                mapper.emit_turn_completed(
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    "cancelled",
                                );
                                continue;
                            }
                            let selection_result =
                                if let (Some(normalize), AcpBackend::Generic(client)) =
                                    (model_id, &mut backend)
                                {
                                    let selection = turn_config
                                        .as_deref()
                                        .map(acp_selection::Selection::from_config);
                                    acp_selection::apply(
                                        &mut acp_options,
                                        normalize,
                                        &mut active_selection,
                                        selection.as_ref(),
                                        |id, value| {
                                            let mut result = client
                                                .session_set_config_option_with_handler(
                                                    &worker_sid,
                                                    id,
                                                    value,
                                                    &mut handler,
                                                )
                                                .map_err(|e| e.to_string())?;
                                            if !result["configOptions"].is_array() {
                                                return Err("Missing ACP configOptions".into());
                                            }
                                            Ok(result["configOptions"].take())
                                        },
                                    )
                                } else {
                                    backend.sync_selection(
                                        &worker_sid,
                                        &mut acp_options,
                                        model.filter(|_| {
                                            selected_model.as_deref() != model
                                                || lane == RuntimeLane::AntigravityAcp
                                        }),
                                        effort.filter(|_| {
                                            selected_effort.as_deref() != effort
                                                || selected_model.as_deref() != model
                                        }),
                                    )
                                };
                            if let Err(error) = selection_result {
                                // The model may already have changed before the effort failed.
                                selected_model = None;
                                selected_effort = None;
                                if !lock_unpoisoned(&worker_gate).queued.remove(&turn_id) {
                                    mapper.emit_turn_completed(
                                        worker_sink.as_ref(),
                                        &turn_id,
                                        "cancelled",
                                    );
                                    continue;
                                }
                                mapper.emit_error(worker_sink.as_ref(), &error);
                                mapper.emit_turn_completed(
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    "failed",
                                );
                                continue;
                            }
                            selected_model = model.map(str::to_owned);
                            selected_effort = effort.map(str::to_owned);
                        }
                        let mut gate = lock_unpoisoned(&worker_gate);
                        if !gate.begin(&turn_id) {
                            drop(gate);
                            mapper.emit_turn_completed(worker_sink.as_ref(), &turn_id, "cancelled");
                            continue;
                        }
                        if !worker_broker.resume() {
                            gate.running = None;
                            drop(gate);
                            mapper.emit_turn_completed(worker_sink.as_ref(), &turn_id, "cancelled");
                            continue;
                        }
                        worker_terminals.resume();
                        let mut dispatch = Some(gate);
                        let mut on_sent = || drop(dispatch.take());
                        let mut on_update = |update: &SessionUpdate| {
                            map_acp_session_update(
                                update,
                                &mut mapper,
                                worker_sink.as_ref(),
                                &worker_terminals,
                            );
                        };
                        let result = backend.send_prompt_with_handler(
                            &worker_sid,
                            &prompt,
                            &mut on_update,
                            &mut handler,
                            &mut on_sent,
                        );
                        drop(dispatch);
                        lock_unpoisoned(&worker_gate).running = None;
                        match result {
                            Ok(resp) => {
                                let state = acp_stop_reason_to_turn_state(&resp.stop_reason);
                                mapper.emit_turn_completed(worker_sink.as_ref(), &turn_id, state);
                            }
                            Err(err) => {
                                exit_reason = Some(err.clone());
                                mapper.emit_error(worker_sink.as_ref(), &err);
                                mapper.emit_turn_completed(
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    "failed",
                                );
                                break;
                            }
                        }
                        worker_terminals.clear_released();
                    }
                    WorkerCommand::Rollback { reply, .. } => {
                        let _ = reply.send(Err("ACP rollback is unsupported.".to_owned()));
                    }
                    WorkerCommand::PipeReady => {}
                    WorkerCommand::HydrateGoal { .. } | WorkerCommand::Close => {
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
                exit_reason.as_deref(),
            );
        })
        .map_err(|err| {
            let _ = writer_for_handle.close();
            format!("failed to spawn ACP worker thread: {err}")
        })?;

    let steer_fn: Option<SteerSessionFn> =
        if supports_steering && let Some(waiters) = acp_oob_waiters {
            Some(Box::new(move |writer, session_id, _, prompt, _, _| {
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
        codex_turns: None,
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
        goal_fn: None,
        voice: None,
        active_turn_id: Mutex::new(None),
        cancel_requested,
        acp_dispatch: Some(dispatch_gate),
        acp_terminals: Some(Arc::clone(&terminals)),
        closed: AtomicBool::new(false),
        exited_emitted,
        sink,
        on_close_hook: Some(Box::new(move || terminals.close_all())),
    }))
}

// ---------------------------------------------------------------------------
// DevinAcp lane
// ---------------------------------------------------------------------------

fn devin_option_has_value(options: &Value, value: &str) -> bool {
    options.as_array().is_some_and(|options| {
        options.iter().any(|option| {
            option["value"].as_str() == Some(value)
                || devin_option_has_value(&option["options"], value)
        })
    })
}

fn devin_config_selection<'a>(
    options: &'a Value,
    value: &str,
    effort: bool,
) -> Result<&'a str, String> {
    let option = options.as_array().and_then(|options| {
        options.iter().find(|option| {
            let id = option["id"].as_str().unwrap_or("");
            let category = option["category"].as_str().unwrap_or("");
            let is_effort =
                category == "thought_level" || matches!(id, "thought_level" | "reasoning_effort");
            option["type"] == "select"
                && if effort {
                    is_effort && devin_option_has_value(&option["options"], value)
                } else {
                    !is_effort
                        && (category == "model" || matches!(id, "model" | "devin_version"))
                        && devin_option_has_value(&option["options"], value)
                }
        })
    });
    option
        .and_then(|option| option["id"].as_str())
        .filter(|id| !id.is_empty())
        .ok_or_else(|| {
            format!(
                "Devin session does not advertise the requested {}: {value}",
                if effort { "effort" } else { "model" }
            )
        })
}

fn configure_devin_session<R: Read, W: Write>(
    client: &mut DevinClient<R, W>,
    session_id: &str,
    options: &mut Value,
    model: Option<&str>,
    effort: Option<&str>,
) -> Result<(), String> {
    for (value, effort) in [
        (model.filter(|v| !v.is_empty()), false),
        (effort.filter(|v| !v.is_empty() && *v != "default"), true),
    ] {
        let Some(value) = value else { continue };
        let id = devin_config_selection(options, value, effort)?.to_owned();
        let already_set = options.as_array().is_some_and(|entries| {
            entries
                .iter()
                .any(|entry| entry["id"] == id && entry["currentValue"] == value)
        });
        if already_set {
            continue;
        }
        let response = client
            .set_config_option(session_id, &id, value)
            .map_err(|err| err.to_string())?;
        *options = response["configOptions"].clone();
        let confirmed = options.as_array().is_some_and(|entries| {
            entries
                .iter()
                .any(|entry| entry["id"] == id && entry["currentValue"] == value)
        });
        if !confirmed {
            return Err(format!("Devin did not confirm configuration {id}"));
        }
    }
    Ok(())
}

fn open_devin_session(
    execd: &Arc<ExecdClient>,
    config: &ProviderSessionConfig,
    sink: Arc<dyn ProviderEventSink>,
) -> Result<Arc<dyn ProviderSessionHandle>, String> {
    let user_mcp = acp_user_mcp_servers(&config.user_mcp_servers)?;
    let servers: Vec<_> = config.mcp_servers.iter().chain(user_mcp.iter()).collect();
    let mut extra_env = BTreeMap::new();
    if servers.iter().any(|server| match server {
        McpServer::Http { url, .. } | McpServer::Sse { url, .. } => Url::parse(url)
            .ok()
            .and_then(|url| url.host_str().map(str::to_owned))
            .is_some_and(|host| {
                matches!(host.as_str(), "localhost" | "127.0.0.1" | "[::1]" | "::1")
            }),
        McpServer::Stdio { .. } => false,
    }) {
        let current = config
            .env
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case("no_proxy"))
            .map(|(_, value)| value.clone())
            .or_else(|| std::env::var("NO_PROXY").ok())
            .or_else(|| std::env::var("no_proxy").ok())
            .unwrap_or_default();
        let no_proxy = [current.as_str(), "127.0.0.1,localhost,::1"]
            .into_iter()
            .filter(|value| !value.is_empty())
            .collect::<Vec<_>>()
            .join(",");
        extra_env.insert("NO_PROXY".to_owned(), no_proxy);
    }
    let command = config
        .command_override
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("devin");
    let args = config
        .args_override
        .clone()
        .unwrap_or_else(|| vec!["acp".to_owned()]);
    let pipe = spawn_pipe_for_config(execd, "devin", command, args, config, extra_env)?;
    let (reader, writer) = pipe.split();
    let writer_for_handle = writer.clone();

    let mut client = DevinClient::new(reader, writer);
    let init = client
        .initialize(&config.client_name, &config.client_version)
        .map_err(|err| {
            let _ = writer_for_handle.close();
            err.to_string()
        })?;
    let mut start_req = DevinStartSession::new(&config.cwd);
    start_req.mcp_servers = servers
        .into_iter()
        .filter_map(|server| match server {
            McpServer::Stdio {
                name,
                command,
                args,
                env,
            } => Some(json!({"name":name, "command":command, "args":args, "env":env})),
            McpServer::Http { .. }
                if init
                    .raw
                    .pointer("/agentCapabilities/mcpCapabilities/http")
                    .and_then(Value::as_bool)
                    == Some(true) =>
            {
                Some(json!(server))
            }
            McpServer::Sse { .. }
                if init
                    .raw
                    .pointer("/agentCapabilities/mcpCapabilities/sse")
                    .and_then(Value::as_bool)
                    == Some(true) =>
            {
                Some(json!(server))
            }
            _ => None,
        })
        .collect();
    let session = match config.resume_session_id.as_deref() {
        Some(sid) if init.supports_resume => client.resume_session(sid, &start_req),
        Some(sid) => client.load_session(sid, &start_req),
        None => client.start_session(&start_req),
    }
    .map_err(|err| {
        let _ = writer_for_handle.close();
        err.to_string()
    })?;

    let mut devin_options = session.raw["configOptions"].clone();
    let configure = configure_devin_session(
        &mut client,
        &session.session_id,
        &mut devin_options,
        config.model.as_deref(),
        config.reasoning_effort.as_deref(),
    );
    if let Err(err) = configure {
        let _ = writer_for_handle.close();
        return Err(err);
    }

    sink.on_session_ref(&session.session_id);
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
            let mut exit_reason: Option<String> = None;
            while let Ok(cmd) = rx.recv() {
                match cmd {
                    WorkerCommand::Prompt {
                        turn_id,
                        prompt,
                        turn_config,
                        ..
                    } => {
                        mapper.emit_turn_started(worker_sink.as_ref(), &turn_id);
                        if let Some(turn_config) = turn_config
                            && let Err(err) = configure_devin_session(
                                &mut client,
                                &worker_sid,
                                &mut devin_options,
                                turn_config["model"].as_str(),
                                turn_config["effort"].as_str(),
                            )
                        {
                            mapper.emit_error(worker_sink.as_ref(), &err);
                            mapper.emit_turn_completed(worker_sink.as_ref(), &turn_id, "failed");
                            continue;
                        }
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
                                exit_reason = Some(err.to_string());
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
                    WorkerCommand::PipeReady => {}
                    WorkerCommand::HydrateGoal { .. } | WorkerCommand::Close => {
                        let _ = client.close_session(&worker_sid);
                        break;
                    }
                }
            }
            emit_session_exited_once(
                &worker_exited,
                worker_sink.as_ref(),
                &worker_thread_id,
                exit_reason.as_deref(),
            );
        })
        .map_err(|err| {
            let _ = writer_for_handle.close();
            format!("failed to spawn Devin worker thread: {err}")
        })?;

    Ok(Arc::new(StdioSessionHandle {
        codex_turns: None,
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
        goal_fn: None,
        voice: None,
        active_turn_id: Mutex::new(None),
        cancel_requested: Arc::new(AtomicBool::new(false)),
        acp_dispatch: None,
        acp_terminals: None,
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

fn codex_item_payload(kind: &str, source: &Value, completed: bool) -> Value {
    let status = if matches!(
        source["status"].as_str(),
        Some("failed" | "declined" | "error" | "interrupted" | "incomplete")
    ) {
        "error"
    } else if completed {
        "success"
    } else {
        "running"
    };
    match kind {
        "assistant_message" => json!({"content": []}),
        "mcp_tool_call" => {
            let server = source["server"]
                .as_str()
                .or_else(|| source["serverId"].as_str());
            let tool = source["tool"].as_str();
            let (server, tool) = match (server, tool) {
                (Some("codex_apps"), Some(tool)) => tool
                    .split_once('.')
                    .map_or((server, Some(tool)), |(app, name)| (Some(app), Some(name))),
                _ => (server, tool),
            };
            let name = match (server, tool) {
                (Some(server), Some(tool)) => format!("mcp__{server}__{tool}"),
                (_, Some(tool)) => tool.to_owned(),
                _ => "tool".to_owned(),
            };
            let mut payload = json!({"name":name, "status":status});
            if let Some(server) = server {
                payload["serverId"] = json!(server);
            }
            if let Some(args) = source
                .get("args")
                .or_else(|| source.get("input"))
                .or_else(|| source.get("arguments"))
            {
                payload["args"] = args.clone();
            }
            if completed {
                if let Some(result) = source
                    .get("result")
                    .filter(|v| !v.is_null())
                    .or_else(|| source.get("output"))
                {
                    payload["result"] = result.clone();
                } else if let Some(message) = source["error"]["message"].as_str() {
                    payload["result"] =
                        json!({"content":[{"type":"text","text":message}],"isError":true});
                }
            }
            payload
        }
        "web_search" => {
            let action = &source["action"];
            let query = action["queries"]
                .as_array()
                .filter(|v| !v.is_empty())
                .map(|queries| {
                    queries
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(" В· ")
                })
                .or_else(|| match action["type"].as_str() {
                    Some("search") => action["query"].as_str().map(str::to_owned),
                    Some("openPage" | "open_page") => action["url"].as_str().map(str::to_owned),
                    Some("findInPage" | "find_in_page") => {
                        match (action["pattern"].as_str(), action["url"].as_str()) {
                            (Some(pattern), Some(url)) => Some(format!("{pattern} in {url}")),
                            (Some(value), None) | (None, Some(value)) => Some(value.to_owned()),
                            _ => None,
                        }
                    }
                    _ => None,
                })
                .or_else(|| source["query"].as_str().map(str::to_owned));
            let mut payload = json!({"status":status});
            if let Some(query) = query {
                payload["query"] = json!(query);
            }
            if action.is_object() {
                payload["args"] = action.clone();
                for key in ["action", "queries", "url", "pattern"] {
                    let value = if key == "action" {
                        action.get("type").or_else(|| action.get("action"))
                    } else {
                        action.get(key)
                    };
                    if let Some(value) = value.filter(|v| !v.is_null()) {
                        payload[key] = if key == "action" && value == "openPage" {
                            json!("open_page")
                        } else if key == "action" && value == "findInPage" {
                            json!("find_in_page")
                        } else {
                            value.clone()
                        };
                    }
                }
            }
            if completed && let Some(result) = source.get("result").or_else(|| source.get("output"))
            {
                payload["result"] = result.clone();
            }
            payload
        }
        "command_execution" => {
            let mut payload =
                json!({"command":source["command"].as_str().unwrap_or_default(), "status":status});
            for key in ["cwd", "exitCode", "durationMs"] {
                if !source[key].is_null() {
                    payload[key] = source[key].clone();
                }
            }
            if let Some(actions) = source["commandActions"].as_array() {
                let mut mapped = Vec::new();
                for action in actions {
                    let kind = match action["type"].as_str() {
                        Some("read") if action["path"].is_string() => "read",
                        Some("listFiles") => "list",
                        Some("search") => "search",
                        _ => {
                            mapped.clear();
                            break;
                        }
                    };
                    let mut entry = json!({"kind":kind});
                    for key in ["path", "name", "query"] {
                        if let Some(value) = action.get(key).filter(|v| v.is_string()) {
                            entry[key] = value.clone();
                        }
                    }
                    mapped.push(entry);
                }
                if !mapped.is_empty() {
                    payload["actions"] = json!(mapped);
                }
            }
            payload
        }
        "file_change" => {
            let changes = source["changes"].as_array();
            let path = source["path"].as_str().or_else(|| {
                changes.and_then(|c| {
                    c.iter().find_map(|v| {
                        v["kind"]["move_path"]
                            .as_str()
                            .or_else(|| v["path"].as_str())
                    })
                })
            });
            let mut kinds = changes
                .into_iter()
                .flatten()
                .filter_map(|v| v["kind"].as_str().or_else(|| v["kind"]["type"].as_str()))
                .map(|kind| match kind {
                    "add" | "create" => "create",
                    "delete" => "delete",
                    _ => "edit",
                });
            let first = kinds.next().unwrap_or("edit");
            let kind = if kinds.any(|kind| kind != first) {
                "edit"
            } else {
                first
            };
            let mut payload =
                json!({"path":path.unwrap_or_default(), "changeKind":kind, "status":status});
            if let Some(changes) = source.get("changes").filter(|v| v.is_array()) {
                payload[if completed { "result" } else { "args" }] = changes.clone();
            }
            payload
        }
        _ => Value::Null,
    }
}

fn codex_typed_item(
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    provider_id: &str,
    kind: &'static str,
    source: &Value,
) -> String {
    if let Some((id, _, _)) = mapper.codex_typed_items.get(provider_id) {
        return id.clone();
    }
    let id = format!("codex-item-{}", Uuid::new_v4());
    sink.on_runtime_event(json!({
        "type":"item.started", "threadId":mapper.thread_id, "itemId":id,
        "itemType":kind, "payload":codex_item_payload(kind, source, false),
    }));
    mapper
        .codex_typed_items
        .insert(provider_id.to_owned(), (id.clone(), kind, false));
    id
}

fn codex_typed_delta(
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    provider_id: &str,
    kind: &'static str,
    stream: &str,
    delta: &str,
) {
    if delta.is_empty() {
        return;
    }
    let id = codex_typed_item(mapper, sink, provider_id, kind, &Value::Null);
    if let Some((_, _, seen)) = mapper.codex_typed_items.get_mut(provider_id) {
        *seen = true;
    }
    sink.on_runtime_event(json!({
        "type":"content.delta", "threadId":mapper.thread_id, "itemId":id,
        "stream":stream, "delta":delta,
    }));
}

fn codex_typed_complete(
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    provider_id: &str,
    kind: &'static str,
    source: &Value,
) {
    codex_typed_item(mapper, sink, provider_id, kind, source);
    if let Some((id, _, seen)) = mapper.codex_typed_items.remove(provider_id) {
        let fallback = match kind {
            "assistant_message" => source["text"].as_str().map(|text| ("assistant_text", text)),
            "command_execution" => source["aggregatedOutput"]
                .as_str()
                .or_else(|| source["formattedOutput"].as_str())
                .map(|text| ("command_output", text)),
            _ => None,
        };
        if !seen
            && let Some((stream, delta)) = fallback
            && !delta.is_empty()
        {
            sink.on_runtime_event(json!({"type":"content.delta", "threadId":mapper.thread_id,
                "itemId":id, "stream":stream, "delta":delta}));
        }
        let payload = if kind == "assistant_message" {
            Value::Null
        } else {
            codex_item_payload(kind, source, true)
        };
        let mut event = json!({"type":"item.completed", "threadId":mapper.thread_id, "itemId":id});
        if !payload.is_null() {
            event["payload"] = payload;
        }
        sink.on_runtime_event(event);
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
            thread_id,
            item_id,
            delta,
            ..
        } => {
            if thread_id == target_codex_thread_id {
                codex_typed_delta(
                    mapper,
                    sink,
                    item_id,
                    "assistant_message",
                    "assistant_text",
                    delta,
                );
            }
        }
        CodexNotification::ItemStarted {
            thread_id, item, ..
        } => {
            if thread_id != target_codex_thread_id {
                return;
            }
            if let Some(kind) = match item.raw["type"].as_str() {
                Some("agentMessage") => Some("assistant_message"),
                Some("commandExecution") => Some("command_execution"),
                Some("fileChange") => Some("file_change"),
                Some("mcpToolCall") => Some("mcp_tool_call"),
                Some("webSearch") => Some("web_search"),
                _ => None,
            } {
                let already_started = mapper.codex_typed_items.contains_key(&item.id);
                codex_typed_item(mapper, sink, &item.id, kind, &item.raw);
                if kind == "assistant_message"
                    && !already_started
                    && let Some(text) = item.raw["text"].as_str()
                {
                    codex_typed_delta(mapper, sink, &item.id, kind, "assistant_text", text);
                }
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
            if let Some(kind) = match item.raw["type"].as_str() {
                Some("agentMessage") => Some("assistant_message"),
                Some("commandExecution") => Some("command_execution"),
                Some("fileChange") => Some("file_change"),
                Some("mcpToolCall") => Some("mcp_tool_call"),
                Some("webSearch") => Some("web_search"),
                _ => None,
            } {
                codex_typed_complete(mapper, sink, &item.id, kind, &item.raw);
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
            thread_id,
            message,
            will_retry,
            ..
        } => {
            if thread_id == target_codex_thread_id {
                if *will_retry {
                    sink.on_runtime_event(
                        json!({"type":"warning", "threadId":mapper.thread_id, "message":message}),
                    );
                } else {
                    mapper.emit_error(sink, message);
                }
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
            if let Some(usage) = &mut mapper.codex_usage {
                if method == "model/rerouted" {
                    usage.clear_model();
                } else if method == "thread/settings/updated" {
                    usage.update_model(params);
                    return;
                } else if method == "thread/tokenUsage/updated" {
                    for event in usage.events(&mapper.thread_id, params) {
                        sink.on_runtime_event(event);
                    }
                    return;
                }
            }
            if matches!(
                method.as_str(),
                "item/commandExecution/outputDelta" | "item/fileChange/outputDelta"
            ) && let (Some(id), Some(delta)) =
                (params["itemId"].as_str(), params["delta"].as_str())
            {
                let (kind, stream) = if method == "item/commandExecution/outputDelta" {
                    ("command_execution", "command_output")
                } else {
                    ("file_change", "file_change_output")
                };
                codex_typed_delta(mapper, sink, id, kind, stream, delta);
                return;
            }
            if method == "turn/plan/updated" {
                let Some(plan) = params["plan"].as_array() else {
                    return;
                };
                let steps = plan
                    .iter()
                    .filter_map(|entry| {
                        let step = entry["step"].as_str().filter(|s| !s.is_empty())?;
                        let status = match entry["status"].as_str() {
                            Some("inProgress" | "in_progress") => "in_progress",
                            Some("completed") => "completed",
                            _ => "pending",
                        };
                        Some(json!({"step":step,"status":status}))
                    })
                    .collect::<Vec<_>>();
                if steps.is_empty() {
                    return;
                }
                if let Some(id) = &mapper.codex_step_item_id {
                    sink.on_runtime_event(
                        json!({"type":"item.updated","threadId":mapper.thread_id,
                        "itemId":id,"payload":{"steps":steps}}),
                    );
                } else {
                    let id = format!("plan-{}", Uuid::new_v4());
                    sink.on_runtime_event(
                        json!({"type":"item.started","threadId":mapper.thread_id,
                        "itemId":id,"itemType":"plan","payload":{"steps":steps}}),
                    );
                    mapper.codex_step_item_id = Some(id);
                }
                return;
            }
            if matches!(
                method.as_str(),
                "thread/goal/updated" | "thread/goal/cleared"
            ) {
                let goal = &params["goal"];
                let outer_id = params.get("threadId").and_then(Value::as_str);
                let goal_id = goal.get("threadId").and_then(Value::as_str);
                if goal_id.is_some_and(|id| id != target_codex_thread_id)
                    || (outer_id.is_none() && goal_id.is_none())
                {
                    return;
                }
                mapper.goal_seen = true;
                let (item_id, started, payload) = if method == "thread/goal/cleared" {
                    let existing = mapper.goal.take();
                    let item_id = existing
                        .as_ref()
                        .map(|g| g.item_id.clone())
                        .unwrap_or_else(|| format!("goal-{}", Uuid::new_v4()));
                    let mut payload = json!({"action": "cleared"});
                    if let Some(id) = outer_id {
                        payload["providerThreadId"] = json!(id);
                    }
                    (item_id, existing.is_none(), payload)
                } else {
                    if !goal.is_object() {
                        return;
                    }
                    let objective = goal
                        .get("objective")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    if objective.is_some_and(|s| s.chars().count() > 4000) {
                        return;
                    }
                    let created_at = goal.get("createdAt").and_then(Value::as_f64);
                    let is_new =
                        mapper
                            .goal
                            .as_ref()
                            .is_none_or(|old| match (created_at, old.created_at) {
                                (Some(new), Some(old)) => new != old,
                                _ => objective
                                    .zip(old.objective.as_deref())
                                    .is_some_and(|(new, old)| new != old),
                            });
                    if is_new {
                        mapper.goal = Some(CodexGoalIdentity {
                            item_id: format!("goal-{}", Uuid::new_v4()),
                            created_at,
                            objective: objective.map(str::to_owned),
                        });
                    } else if let Some(old) = &mut mapper.goal {
                        if created_at.is_some() {
                            old.created_at = created_at;
                        }
                        if let Some(objective) = objective {
                            old.objective = Some(objective.to_owned());
                        }
                    }
                    let Some(identity) = &mapper.goal else { return };
                    let status = goal.get("status").and_then(Value::as_str);
                    let mut payload = json!({"action": if is_new && status == Some("active") { "set" } else { "updated" }});
                    if let Some(objective) = objective {
                        payload["objective"] = json!(objective);
                    }
                    let metadata = match status {
                        Some("active") => Some(("active", json!(["edit", "pause", "clear"]))),
                        Some("paused" | "blocked") => {
                            Some(("paused", json!(["edit", "resume", "clear"])))
                        }
                        Some("usageLimited") => {
                            Some(("budget_limited", json!(["edit", "resume", "clear"])))
                        }
                        Some("budgetLimited") => Some(("budget_limited", json!(["edit", "clear"]))),
                        Some("complete") => Some(("complete", json!(["edit", "clear"]))),
                        _ => None,
                    };
                    if let Some((status, actions)) = metadata {
                        payload["status"] = json!(status);
                        payload["availableActions"] = actions;
                    }
                    if let Some(id) = goal_id {
                        payload["providerThreadId"] = json!(id);
                    }
                    if let Some(budget) = goal
                        .get("tokenBudget")
                        .filter(|v| v.is_number() || v.is_null())
                    {
                        payload["tokenBudget"] = budget.clone();
                    }
                    for key in ["tokensUsed", "timeUsedSeconds", "updatedAt"] {
                        if let Some(value) = goal.get(key).filter(|v| v.is_number()) {
                            payload[key] = value.clone();
                        }
                    }
                    if status == Some("active") && payload.get("updatedAt").is_none() {
                        let now = std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .map_or(0.0, |time| time.as_secs_f64());
                        payload["updatedAt"] = json!(now);
                        if is_new && payload.get("timeUsedSeconds").is_none() {
                            payload["timeUsedSeconds"] = json!(0);
                        }
                    } else if status == Some("active")
                        && is_new
                        && payload.get("timeUsedSeconds").is_none()
                    {
                        payload["timeUsedSeconds"] = json!(0);
                    }
                    (identity.item_id.clone(), is_new, payload)
                };
                if started {
                    sink.on_runtime_event(
                        json!({"type":"item.started", "threadId":mapper.thread_id,
                        "itemId":item_id, "itemType":"goal", "payload":payload}),
                    );
                } else {
                    sink.on_runtime_event(
                        json!({"type":"item.updated", "threadId":mapper.thread_id,
                        "itemId":item_id, "payload":payload}),
                    );
                }
                sink.on_runtime_event(
                    json!({"type":"item.completed", "threadId":mapper.thread_id, "itemId":item_id}),
                );
            } else if matches!(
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

pub(super) struct CodexWslCommand {
    pub(super) distro: String,
    pub(super) program: String,
    pub(super) args: Vec<String>,
    pub(super) host_cwd: String,
    pub(super) host_env: BTreeMap<String, String>,
    pub(super) linux_cwd: String,
}

pub(super) fn codex_wsl_command(
    location: &Value,
    config: &Value,
    cwd: &str,
    command: &str,
    args: &[String],
    env: &BTreeMap<String, String>,
) -> Result<Option<CodexWslCommand>, String> {
    let execution = &config["executionEnvironment"];
    let mut selected: Option<&str> = None;
    for source in [location, execution] {
        if source["kind"] == "wsl" {
            let distro =
                super::wsl::validate_distro_name(source["distro"].as_str().unwrap_or_default())?;
            if selected.is_some_and(|prior| !prior.eq_ignore_ascii_case(distro)) {
                return Err("Codex project and execution distributions disagree".into());
            }
            selected = Some(distro);
        }
    }
    let Some(distro) = selected else {
        return Ok(None);
    };
    let linux_cwd = if let Some((owner, path)) = super::wsl::parse_wsl_unc_path(cwd) {
        if !owner.eq_ignore_ascii_case(distro) {
            return Err("Codex working directory belongs to another distribution".into());
        }
        path
    } else {
        super::wsl::windows_path_to_wsl_mnt(cwd).unwrap_or_else(|| cwd.to_owned())
    };
    let spec = super::wsl::build_codex_wsl_launch(distro, &linux_cwd, command, args, env)?;
    let system = super::binary_exec::wsl_system_directory()?;
    let root = system
        .parent()
        .ok_or("Missing Windows system root")?
        .to_string_lossy()
        .into_owned();
    Ok(Some(CodexWslCommand {
        distro: distro.to_owned(),
        program: system.join("wsl.exe").to_string_lossy().into_owned(),
        args: spec.args,
        host_cwd: system.to_string_lossy().into_owned(),
        host_env: BTreeMap::from([("SystemRoot".into(), root.clone()), ("WINDIR".into(), root)]),
        linux_cwd,
    }))
}

fn is_missing_codex_thread(
    error: &poracode_supervisor::codex_client::CodexClientError,
    thread_id: &str,
) -> bool {
    use poracode_supervisor::codex_client::CodexClientError;

    let CodexClientError::Rpc { code, message, .. } = error else {
        return false;
    };
    if !matches!(*code, -32000 | -32600 | -32602) || thread_id.trim().is_empty() {
        return false;
    }
    let message = message.trim().to_ascii_lowercase();
    let id = thread_id.to_ascii_lowercase();
    [
        "thread not found".to_owned(),
        format!("thread not found: {id}"),
        format!("thread {id} not found"),
        format!("thread {id} does not exist"),
        format!("unknown thread: {id}"),
        format!("missing thread: {id}"),
        format!("no rollout found for thread id {id}"),
    ]
    .contains(&message)
}

fn restricted_codex_overrides(response: &Value) -> Result<Value, String> {
    let invalid = || "Cannot verify restricted Codex MCP configuration.".to_owned();
    let config = response
        .get("config")
        .and_then(Value::as_object)
        .ok_or_else(invalid)?;
    let servers = config
        .get("mcp_servers")
        .or_else(|| config.get("mcpServers"))
        .and_then(Value::as_object)
        .ok_or_else(invalid)?;
    let mut overrides = serde_json::Map::new();
    for (name, server) in servers {
        if !server.is_object()
            || name.is_empty()
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        {
            return Err(invalid());
        }
        overrides.insert(format!("mcp_servers.{name}"), json!({"enabled": false}));
    }
    if let Some(plugins) = config.get("plugins").filter(|value| !value.is_null()) {
        for (name, plugin) in plugins.as_object().ok_or_else(invalid)? {
            if !plugin.is_object()
                || name.is_empty()
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'@'))
            {
                return Err(invalid());
            }
            overrides.insert(format!("plugins.{name}"), json!({"enabled": false}));
        }
    }
    overrides.insert("features.apps".into(), json!(false));
    overrides.insert("features.plugins".into(), json!(false));
    Ok(Value::Object(overrides))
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
    let args = config.args_override.clone().unwrap_or_else(|| {
        vec![
            "-c".to_owned(),
            "features.realtime_conversation=true".to_owned(),
            "-c".to_owned(),
            "features.goals=true".to_owned(),
            "app-server".to_owned(),
        ]
    });
    let restricted = config.restricted_mcp;
    if restricted && (!config.mcp_servers.is_empty() || !config.user_mcp_servers.is_empty()) {
        return Err("Restricted Codex sessions cannot use MCP servers.".into());
    }
    let sidecar_config = if restricted
        || config.extra["projectLocation"]["kind"] == "wsl"
        || config.extra["config"]["executionEnvironment"]["kind"] == "wsl"
    {
        None
    } else {
        codex_bundled_sidecars::overrides(
            &config.env,
            Path::new(&config.cwd),
            &config.user_mcp_servers,
        )
    };
    let mut launch_files = Vec::new();
    let (pipe, cwd, mcp_servers) = if let Some(launch) = codex_wsl_command(
        &config.extra["projectLocation"],
        &config.extra["config"],
        &config.cwd,
        command,
        &args,
        &config.env,
    )? {
        let mut users = config.user_mcp_servers.clone();
        let (mut staged, staged_env) = super::wsl_mcp::prepare(
            &launch.distro,
            &config.mcp_servers,
            &mut users,
            &mut launch_files,
            false,
            &launch.linux_cwd,
        )?;
        let (user_mcp, user_env) = codex_user_mcp_config(&users)?;
        apply_codex_mcp(&mut staged, &user_mcp);
        if !staged_env.is_empty() || !user_env.is_empty() {
            return Err("Codex WSL cannot use desktop MCP environment grants.".into());
        }
        let mut params = ExecdStartParams::new(
            format!("codex:{}", config.thread_id),
            launch.program,
            launch.host_cwd,
        );
        params.mode = StartMode::Pipe;
        params.args = launch.args;
        params.env = launch.host_env;
        (ExecdPipeIo::open(execd, params)?, launch.linux_cwd, staged)
    } else {
        let (mut mcp_servers, mut mcp_env) =
            codex_builtin_mcp_config(&config.mcp_servers, None, &mut launch_files)?;
        let (user_mcp, user_env) = codex_user_mcp_config(&config.user_mcp_servers)?;
        apply_codex_mcp(&mut mcp_servers, &user_mcp);
        mcp_env.extend(user_env);
        (
            spawn_pipe_for_config(execd, "codex", command, args, config, mcp_env)?,
            config.cwd.clone(),
            mcp_servers,
        )
    };
    let (mut reader, writer) = pipe.split();
    let writer_for_handle = writer.clone();
    if restricted {
        reader.deadline = Some(Instant::now() + Duration::from_secs(30));
    }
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
            if restricted {
                "Cannot initialize restricted Codex session.".to_owned()
            } else {
                err.to_string()
            }
        })?;
    let restricted_config = if restricted {
        let overrides = client
            .read_config(&cwd)
            .map_err(|_| "Cannot verify restricted Codex MCP configuration.".to_owned())
            .and_then(|response| restricted_codex_overrides(&response));
        client.reader_mut().deadline = None;
        match overrides {
            Ok(overrides) => Some(overrides),
            Err(error) => {
                let _ = writer_for_handle.close();
                return Err(error);
            }
        }
    } else {
        None
    };

    let local_profile = config.extra["codexLocalProfile"].clone();
    let worker_profile = local_profile.clone();
    let mut initial_settings = CodexPromptSettings::new(&json!({
        "model":config.model, "effort":config.reasoning_effort,
        "approvalPolicy":config.approval_mode, "sandboxMode":config.sandbox_mode,
        "approvalsReviewer":config.extra["config"]["approvalsReviewer"],
        "contextSize":config.extra["config"]["contextSize"],
        "mode":config.extra["config"]["mode"], "fast":config.extra["config"]["fast"]
    }));
    initial_settings.pin_local(&local_profile);
    let mut applied = initial_settings.resume_params(
        config.resume_session_id.as_deref().unwrap_or_default(),
        &cwd,
    );
    apply_codex_mcp(&mut applied.config, &sidecar_config);
    apply_codex_mcp(&mut applied.config, &mcp_servers);
    apply_codex_mcp(&mut applied.config, &restricted_config);
    let start_params = CodexThreadStartParams {
        model: applied.model.clone(),
        approval_policy: applied.approval_policy.clone(),
        approvals_reviewer: applied.approvals_reviewer.clone(),
        sandbox: applied.sandbox.clone(),
        config: applied.config.clone(),
        ..CodexThreadStartParams::new(&cwd)
    };
    let mut fresh_thread = config.resume_session_id.is_none();
    let outcome = if config.resume_session_id.is_some() {
        match client.thread_resume(&applied) {
            Err(error) if is_missing_codex_thread(&error, &applied.thread_id) => {
                fresh_thread = true;
                client.thread_start(&start_params)
            }
            result => result,
        }
    } else {
        client.thread_start(&start_params)
    }
    .map_err(|err| {
        let _ = writer_for_handle.close();
        err.to_string()
    })?;

    let codex_thread_id = outcome.thread_id;
    if config.resume_session_id.as_deref() != Some(&codex_thread_id) {
        sink.on_session_ref(&codex_thread_id);
    }
    let mut mapper = CanonicalTurnMapper::new(&config.thread_id);
    mapper.codex_usage = Some(codex_usage::CodexUsage::new(&codex_thread_id, fresh_thread));
    mapper.emit_session_started(sink.as_ref());

    let broker = PendingRequestBroker::new(&config.thread_id, Arc::clone(&sink));
    let mut handler = HostCodexHandler {
        broker: Arc::clone(&broker),
    };
    let codex_oob_waiters = client.oob_waiters();
    let voice = Arc::new(CodexVoice::new(
        &config.thread_id,
        &codex_thread_id,
        Arc::clone(&codex_oob_waiters),
        Arc::clone(&sink),
    ));
    let worker_voice = Arc::clone(&voice);
    let voice_writer = writer_for_handle.clone();

    let (tx, rx) = mpsc::channel::<WorkerCommand>();
    let pipe_core = Arc::clone(&writer_for_handle.core);
    let pipe_pending = install_pipe_wake(&pipe_core, tx.clone());
    wake_pipe_worker(&tx, &pipe_pending);
    let pipe_tx = tx.clone();
    let exited_emitted = Arc::new(AtomicBool::new(false));
    let cancel_requested = Arc::new(AtomicBool::new(false));
    let active_codex_turn_id: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

    let worker_sink = Arc::clone(&sink);
    let worker_thread_id = config.thread_id.clone();
    let worker_codex_tid = codex_thread_id.clone();
    let worker_exited = Arc::clone(&exited_emitted);
    let codex_turns = Arc::new(Mutex::new(BTreeMap::<String, PendingCodexTurn>::new()));
    let worker_turns = Arc::clone(&codex_turns);
    let cancel_turns = Arc::clone(&codex_turns);
    let cancel_broker = Arc::clone(&broker);
    let worker_turn_slot = Arc::clone(&active_codex_turn_id);
    let interrupt_sent = Arc::new(Mutex::new(None));
    let worker_interrupt_sent = Arc::clone(&interrupt_sent);
    applied.thread_id = worker_codex_tid.clone();
    let mut applied_window = initial_settings.window;
    let goal_epoch = Arc::new(Mutex::new(false));
    let worker_goal_epoch = Arc::clone(&goal_epoch);

    let worker = thread::Builder::new()
        .name(format!("provider-codex-{}", config.thread_id))
        .spawn(move || {
            let mut autonomous_turn: Option<String> = None;
            while let Ok(cmd) = rx.recv() {
                match cmd {
                    WorkerCommand::Prompt {
                        turn_id,
                        prompt,
                        segments,
                        settings,
                        ..
                    } => {
                        mapper.emit_turn_started(worker_sink.as_ref(), &turn_id);
                        if lock_unpoisoned(&worker_turns)
                            .get(&turn_id)
                            .is_some_and(|turn| turn.cancelled)
                        {
                            lock_unpoisoned(&worker_turns).remove(&turn_id);
                            mapper.emit_turn_completed(
                                worker_sink.as_ref(),
                                &turn_id,
                                "interrupted",
                            );
                            continue;
                        }
                        let mut params = CodexTurnStartParams::text(&worker_codex_tid, &prompt);
                        params.input = codex_segment_inputs(&prompt, segments.as_ref());
                        let mut settings = settings;
                        if let Some(current) = &mut settings {
                            current.pin_local(&worker_profile);
                        }
                        let requested = settings.as_deref().unwrap_or(&initial_settings);
                        if requested.window != applied_window
                            && lock_unpoisoned(&worker_turn_slot).is_none()
                        {
                            let mut next = requested.resume_params(
                                &worker_codex_tid,
                                applied.cwd.as_deref().unwrap_or_default(),
                            );
                            apply_codex_mcp(&mut next.config, &sidecar_config);
                            apply_codex_mcp(&mut next.config, &mcp_servers);
                            apply_codex_mcp(&mut next.config, &restricted_config);
                            match client.reload_context_window(&next, &applied) {
                                Ok(true) => {
                                    applied = next;
                                    applied_window = requested.window;
                                }
                                Ok(false) => {}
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
                        params.settings = settings
                            .map(|s| s.turn)
                            .unwrap_or_else(|| initial_settings.turn.clone());
                        let mut on_started = |codex_tid: &str| {
                            *lock_unpoisoned(&worker_turn_slot) = Some(codex_tid.to_owned());
                            let cancelled = lock_unpoisoned(&worker_turns)
                                .get_mut(&turn_id)
                                .is_some_and(|turn| {
                                    turn.remote_id = Some(codex_tid.to_owned());
                                    turn.cancelled
                                });
                            if cancelled {
                                let _ = interrupt_codex_turn(
                                    &voice_writer,
                                    &worker_codex_tid,
                                    codex_tid,
                                    &worker_interrupt_sent,
                                );
                            }
                        };
                        let mut on_notif = |notif: &CodexNotification| {
                            worker_voice.notification(notif, &voice_writer);
                            map_codex_notification(
                                notif,
                                &worker_codex_tid,
                                &turn_id,
                                &mut mapper,
                                worker_sink.as_ref(),
                            );
                        };
                        let mut can_retarget = |old: &str, next: &str| {
                            let mut turns = lock_unpoisoned(&worker_turns);
                            let mut active = lock_unpoisoned(&worker_turn_slot);
                            if active.as_deref() != Some(old)
                                || turns
                                    .values()
                                    .any(|turn| turn.remote_id.as_deref() == Some(next))
                            {
                                return false;
                            }
                            let Some(owner) = turns.get_mut(&turn_id) else {
                                return false;
                            };
                            if !owner.cancelled || owner.remote_id.as_deref() != Some(old) {
                                return false;
                            }
                            owner.remote_id = Some(next.to_owned());
                            *active = Some(next.to_owned());
                            *lock_unpoisoned(&worker_interrupt_sent) = Some(next.to_owned());
                            true
                        };
                        let outcome = client.turn_start_with_interrupt_retry(
                            &params,
                            &mut on_notif,
                            &mut handler,
                            &mut on_started,
                            &mut can_retarget,
                        );
                        lock_unpoisoned(&worker_turns).remove(&turn_id);
                        match outcome {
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
                    WorkerCommand::HydrateGoal { goal } => {
                        let edited = lock_unpoisoned(&worker_goal_epoch);
                        if !mapper.goal_seen && !*edited {
                            map_codex_notification(
                                &CodexNotification::Other {
                                    method: "thread/goal/updated".to_owned(),
                                    params: json!({"threadId": worker_codex_tid, "goal": goal}),
                                },
                                &worker_codex_tid,
                                "",
                                &mut mapper,
                                worker_sink.as_ref(),
                            );
                        }
                    }
                    WorkerCommand::PipeReady => {
                        pipe_pending.store(false, Ordering::Release);
                        if !client.has_buffered_input() && !pipe_has_data(&pipe_core) {
                            continue;
                        }
                        let mut on_notif = |notif: &CodexNotification| {
                            worker_voice.notification(notif, &voice_writer);
                            match notif {
                                CodexNotification::TurnStarted { thread_id, turn_id }
                                    if thread_id == &worker_codex_tid
                                        && lock_unpoisoned(&worker_turn_slot).is_none() =>
                                {
                                    *lock_unpoisoned(&worker_turn_slot) = Some(turn_id.clone());
                                    autonomous_turn = Some(turn_id.clone());
                                    mapper.emit_turn_started(worker_sink.as_ref(), turn_id);
                                }
                                CodexNotification::TurnCompleted { thread_id, turn }
                                    if thread_id == &worker_codex_tid
                                        && lock_unpoisoned(&worker_turn_slot).as_deref()
                                            == Some(turn.id.as_str()) =>
                                {
                                    *lock_unpoisoned(&worker_turn_slot) = None;
                                    autonomous_turn = None;
                                    let state = match turn.status.as_str() {
                                        "interrupted" => "interrupted",
                                        "cancelled" => "cancelled",
                                        "failed" => "failed",
                                        _ => "completed",
                                    };
                                    mapper.emit_turn_completed(
                                        worker_sink.as_ref(),
                                        &turn.id,
                                        state,
                                    );
                                }
                                CodexNotification::Other { method, params }
                                    if method == "thread/status/changed"
                                        && params["threadId"] == worker_codex_tid
                                        && matches!(
                                            params["status"]["type"].as_str(),
                                            Some("idle" | "systemError")
                                        ) =>
                                {
                                    let failed = params["status"]["type"] == "systemError";
                                    if let Some(turn) = autonomous_turn.take() {
                                        *lock_unpoisoned(&worker_turn_slot) = None;
                                        mapper.emit_turn_completed(
                                            worker_sink.as_ref(),
                                            &turn,
                                            if failed { "failed" } else { "completed" },
                                        );
                                    }
                                }
                                _ => {}
                            }
                            map_codex_notification(
                                notif,
                                &worker_codex_tid,
                                "",
                                &mut mapper,
                                worker_sink.as_ref(),
                            );
                        };
                        match client.pump_idle_message(&mut on_notif, &mut handler) {
                            Ok(true) => {}
                            Ok(false) => break,
                            Err(err) => {
                                mapper.emit_error(worker_sink.as_ref(), &err.to_string());
                                break;
                            }
                        }
                    }
                    WorkerCommand::Close => break,
                }
                if client.has_buffered_input() || pipe_has_data(&pipe_core) {
                    wake_pipe_worker(&pipe_tx, &pipe_pending);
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

    if config.resume_session_id.is_some() {
        let request_id = format!("poracode-goal-hydrate-{}", Uuid::new_v4());
        let (reply_tx, reply_rx) = mpsc::channel();
        lock_unpoisoned(&codex_oob_waiters).insert(request_id.clone(), reply_tx);
        let line = json!({
            "jsonrpc": "2.0", "id": request_id, "method": "thread/goal/get",
            "params": {"threadId": codex_thread_id}
        })
        .to_string();
        if writer_for_handle.write_line(&line).is_ok() {
            let hydrate_tx = tx.clone();
            // The transport owner continues processing messages while this waits.
            // A late response remains registered until delivered so it cannot disrupt the session.
            let _ = thread::Builder::new()
                .name("codex-goal-hydration".into())
                .spawn(move || {
                    if let Ok(Ok(response)) = reply_rx.recv_timeout(Duration::from_secs(15))
                        && let Some(goal) = response.get("goal").filter(|goal| goal.is_object())
                    {
                        let _ = hydrate_tx.send(WorkerCommand::HydrateGoal { goal: goal.clone() });
                    }
                });
        } else {
            lock_unpoisoned(&codex_oob_waiters).remove(&request_id);
        }
    }

    let goal_writer = writer_for_handle.clone();
    let goal_thread_id = codex_thread_id.clone();
    let goal_waiters = Arc::clone(&codex_oob_waiters);
    let goal_fn: GoalSessionFn = Box::new(move |action, objective| {
        if action != "compact" {
            *lock_unpoisoned(&goal_epoch) = true;
        }
        let request = |method: &str, params: Value| -> Result<Value, String> {
            let request_id = format!("poracode-goal-{}", Uuid::new_v4());
            let (reply_tx, reply_rx) = mpsc::channel();
            lock_unpoisoned(&goal_waiters).insert(request_id.clone(), reply_tx);
            let line = json!({"jsonrpc":"2.0", "id":request_id, "method":method, "params":params})
                .to_string();
            if let Err(err) = goal_writer.write_line(&line) {
                lock_unpoisoned(&goal_waiters).remove(&request_id);
                return Err(err);
            }
            match reply_rx.recv_timeout(Duration::from_secs(15)) {
                Ok(result) => result,
                Err(_) => {
                    lock_unpoisoned(&goal_waiters).remove(&request_id);
                    let _ = goal_writer.close();
                    Err("Codex goal request timed out or session disconnected".to_owned())
                }
            }
        };
        let (method, params) = codex_goal_request(&goal_thread_id, action, objective)?;
        if action == "replace" {
            let current = request("thread/goal/get", json!({"threadId":goal_thread_id}))?;
            if current.get("goal").is_some_and(|goal| !goal.is_null()) {
                request("thread/goal/clear", json!({"threadId":goal_thread_id}))?;
            }
        }
        request(method, params).map(|_| ())
    });

    let steer_fn: SteerSessionFn =
        Box::new(move |writer, session_id, _, prompt, config, segments| {
            let Some(tid) = session_id else {
                return Err("no active Codex thread id".to_owned());
            };
            let expected_turn_id = lock_unpoisoned(&steer_turn_slot)
                .clone()
                .ok_or_else(|| "Codex has no active turn to steer".to_owned())?;
            if let Some(config) = config {
                let mut current = CodexPromptSettings::new(config);
                current.pin_local(&local_profile);
                let mut settings = current.turn;
                settings["threadId"] = json!(tid);
                let settings_id = format!("poracode-steer-{}", Uuid::new_v4());
                let line = json!({
                    "jsonrpc": "2.0",
                    "id": settings_id,
                    "method": "thread/settings/update",
                    "params": settings,
                })
                .to_string();
                send_oob_steer_line(writer, &codex_oob_waiters, &settings_id, &line)?;
            }
            let steer_id = format!("poracode-steer-{}", Uuid::new_v4());
            let line = json!({
            "jsonrpc": "2.0",
            "id": steer_id,
            "method": "turn/steer",
            "params": {
                "threadId": tid,
                "expectedTurnId": expected_turn_id,
                "input": codex_segment_inputs(prompt, segments).iter().map(|input| match input {
                    CodexInput::Text(text) => json!({"type":"text","text":text,"text_elements":[]}),
                    CodexInput::Raw(value) => value.clone(),
                }).collect::<Vec<_>>(),
            }
        })
        .to_string();
            send_oob_steer_line(writer, &codex_oob_waiters, &steer_id, &line)
        });

    let on_close_hook: Option<Box<dyn Fn() + Send + Sync>> = if launch_files.is_empty() {
        None
    } else {
        let files = Mutex::new(launch_files);
        Some(Box::new(move || lock_unpoisoned(&files).clear()))
    };

    Ok(Arc::new(StdioSessionHandle {
        codex_turns: Some(codex_turns),
        provider_id: config.provider_id.clone(),
        thread_id: config.thread_id.clone(),
        session_id: Arc::new(Mutex::new(Some(codex_thread_id))),
        lane: RuntimeLane::CodexJsonRpc,
        tx: Mutex::new(Some(tx)),
        worker: Mutex::new(Some(worker)),
        broker,
        pipe_writer: writer_for_handle,
        cancel_fn: Box::new(move |writer, session_id, local_id| {
            let Some(tid) = session_id else {
                return Err("no active Codex thread id".to_owned());
            };
            let remote = {
                let mut pending = lock_unpoisoned(&cancel_turns);
                if let Some(turn) = local_id.and_then(|id| pending.get_mut(id)) {
                    turn.cancelled = true;
                    turn.remote_id.clone()
                } else {
                    lock_unpoisoned(&cancel_turn_slot)
                        .clone()
                        .filter(|id| local_id.is_none_or(|target| target == id))
                }
            };
            if let Some(turn_id) = remote {
                cancel_broker.cancel_all();
                interrupt_codex_turn(writer, tid, &turn_id, &interrupt_sent)?;
            }
            Ok(())
        }),
        steer_fn: Some(steer_fn),
        rollback_fn: Some(rollback_fn),
        create_anchor_fn: Some(create_anchor_fn),
        restore_anchor_fn: Some(restore_anchor_fn),
        goal_fn: Some(goal_fn),
        voice: config.extra["codexLocalProfile"].is_null().then_some(voice),
        active_turn_id: Mutex::new(None),
        cancel_requested,
        acp_dispatch: None,
        acp_terminals: None,
        closed: AtomicBool::new(false),
        exited_emitted,
        sink,
        on_close_hook,
    }))
}

// ---------------------------------------------------------------------------
// MuseMsp lane
// ---------------------------------------------------------------------------

fn remember_muse_completion(completed: &mut VecDeque<String>, turn_id: &str) {
    if completed.len() == 256 {
        completed.pop_front();
    }
    if !completed.iter().any(|id| id == turn_id) {
        completed.push_back(turn_id.to_owned());
    }
}

fn muse_goal_request(
    session_id: &str,
    action: &str,
    objective: Option<&str>,
) -> Result<(&'static str, Value), String> {
    let method = match action {
        "edit" if objective.is_some_and(|s| !s.trim().is_empty()) => "goal/edit",
        "pause" => "goal/pause",
        "resume" => "goal/resume",
        "clear" => "goal/clear",
        _ => return Err("Unsupported Muse goal control.".to_owned()),
    };
    let mut params = json!({
        "commandId": poracode_supervisor::muse_client::mint_command_id(),
        "sessionId": session_id,
    });
    if action == "edit" {
        params["objective"] = json!(objective);
    }
    Ok((method, params))
}

fn muse_user_mcp_config(
    servers: &[UserMcpServer],
    builtins: &[McpServer],
) -> Result<Option<Value>, String> {
    let mut result = serde_json::Map::new();
    for server in builtins {
        let (name, url, token) = builtin_mcp_http(server)?;
        if result
            .insert(
                name.to_owned(),
                json!({
                    "transport":"streamableHttp", "url":url, "mode":"optional",
                    "headers": { "Authorization": format!("Bearer {token}") }
                }),
            )
            .is_some()
        {
            return Err("Conflicting Muse MCP server names.".to_owned());
        }
    }
    for server in servers {
        if matches!(&server.transport, UserMcpTransport::Sse { .. }) {
            continue;
        }
        if !server.disabled_tools.is_empty() {
            return Err(
                "Muse cannot enforce MCP tool restrictions without a filtering proxy.".to_owned(),
            );
        }
        let name = server.settings_name();
        let config = match &server.transport {
            UserMcpTransport::Stdio {
                command,
                args,
                env,
                cwd,
            } => {
                if cwd.is_some() {
                    return Err(
                        "Muse cannot apply an MCP stdio working directory without a proxy."
                            .to_owned(),
                    );
                }
                let mut value = json!({"transport":"stdio","command":command,"mode":"optional"});
                if !args.is_empty() {
                    value["args"] = json!(args);
                }
                if !env.is_empty() {
                    value["env"] = json!(env);
                }
                value
            }
            UserMcpTransport::Http { url, headers } => {
                let mut value = json!({"transport":"streamableHttp","url":url,"mode":"optional"});
                if !headers.is_empty() {
                    value["headers"] = json!(headers);
                }
                value
            }
            UserMcpTransport::Sse { .. } => continue,
        };
        if result.insert(name, config).is_some() {
            return Err("Conflicting Muse MCP server names.".to_owned());
        }
    }
    Ok((!result.is_empty()).then_some(Value::Object(result)))
}
fn muse_session_env(mode: MuseMode) -> BTreeMap<String, String> {
    BTreeMap::from([
        (
            MUSE_CONTRIBUTOR_MODE_ENV.to_owned(),
            mode.env_value().to_owned(),
        ),
        ("MUSE_NO_AUTO_UPDATE".to_owned(), "1".to_owned()),
    ])
}

fn muse_interrupt_frame(session_id: &str, turn_id: Option<&str>) -> Value {
    let mut params = json!({
        "commandId": poracode_supervisor::muse_client::mint_command_id(),
        "sessionId": session_id,
        "retract": false
    });
    if let Some(turn_id) = turn_id {
        params["turnId"] = json!(turn_id);
    }
    json!({
        "jsonrpc": "2.0",
        "id": format!("poracode-interrupt-{}", Uuid::new_v4()),
        "method": "turn/interrupt",
        "params": params
    })
}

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
    let extra_env = muse_session_env(mode);

    let pipe = spawn_pipe_for_config(execd, "muse", command, args, config, extra_env)?;
    let (reader, writer) = pipe.split();
    let writer_for_handle = writer.clone();

    let mut client = MuseClient::new(reader, writer, mode);
    let request_timeout = Duration::from_secs(30);
    client.reader_mut().deadline = Some(Instant::now() + request_timeout);
    let request_mcp = !config.mcp_servers.is_empty()
        || config
            .user_mcp_servers
            .iter()
            .any(|server| !matches!(&server.transport, UserMcpTransport::Sse { .. }));
    let requested = if request_mcp {
        &["sessionMcp"][..]
    } else {
        &[][..]
    };
    let initialized = client
        .initialize_with_capabilities(&config.client_name, &config.client_version, requested)
        .map_err(|err| {
            let _ = writer_for_handle.close();
            err.to_string()
        })?;
    let mcp_servers = if initialized
        .granted_capabilities
        .iter()
        .any(|cap| cap == "sessionMcp")
    {
        muse_user_mcp_config(&config.user_mcp_servers, &config.mcp_servers).inspect_err(|_| {
            let _ = writer_for_handle.close();
        })?
    } else {
        None
    };

    let approval = match config.approval_mode.as_deref() {
        Some("never" | "allowAll") => MuseApprovalMode::AllowAll,
        Some("promptUnmatched") => MuseApprovalMode::PromptUnmatched,
        _ => MuseApprovalMode::OnRequest,
    };

    let session = if let Some(resume_id) = &config.resume_session_id {
        let mut req = MuseResumeSession::new(resume_id);
        client.reader_mut().deadline = Some(Instant::now() + request_timeout);
        req.mcp_servers = mcp_servers;
        if let Some(m) = &config.model {
            req = req.with_model(m);
        }
        client.resume_session(&req)
    } else {
        let model = config.model.as_deref().unwrap_or("default");
        let mut req = MuseStartSession::new(&config.cwd, model).with_approval_mode(approval);
        client.reader_mut().deadline = Some(Instant::now() + Duration::from_secs(10));
        req.provider_id = client.resolve_provider_id(model);
        client.reader_mut().deadline = Some(Instant::now() + request_timeout);
        req.mcp_servers = mcp_servers;
        client.start_session(&req)
    }
    .map_err(|err| {
        let _ = writer_for_handle.close();
        err.to_string()
    })?;

    client.reader_mut().deadline = None;
    let muse_session_id = session.session_id.clone();
    sink.on_session_ref(&muse_session_id);
    let muse_oob_waiters = client.oob_waiters();
    let active_muse_turn_id: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let mut mapper = CanonicalTurnMapper::new(&config.thread_id);
    mapper.emit_session_started(sink.as_ref());
    if let Some(goal) = &session.goal {
        map_muse_goal(&json!({"goal": goal}), &mut mapper, sink.as_ref());
    }

    let (tx, rx) = mpsc::channel::<WorkerCommand>();
    let exited_emitted = Arc::new(AtomicBool::new(false));
    let cancel_requested = Arc::new(AtomicBool::new(false));
    let worker_sink = Arc::clone(&sink);
    let worker_thread_id = config.thread_id.clone();
    let worker_sid = muse_session_id.clone();
    let worker_exited = Arc::clone(&exited_emitted);
    let worker_cancel = Arc::clone(&cancel_requested);
    let worker_muse_turn = Arc::clone(&active_muse_turn_id);
    let effort = Arc::new(Mutex::new(config.reasoning_effort.clone()));
    let worker_effort = Arc::clone(&effort);
    let goal_tracking = Arc::new(AtomicBool::new(false));
    let worker_goal_tracking = Arc::clone(&goal_tracking);
    let pipe_core = Arc::clone(&writer_for_handle.core);
    let pipe_tx = tx.clone();
    let pipe_pending = install_pipe_wake(&pipe_core, tx.clone());
    if pipe_has_data(&pipe_core) || client.has_buffered_input() {
        wake_pipe_worker(&tx, &pipe_pending);
    }

    let worker = thread::Builder::new()
        .name(format!("provider-muse-{}", config.thread_id))
        .spawn(move || {
            let mut completed_turns = VecDeque::new();
            while let Ok(cmd) = rx.recv() {
                match cmd {
                    WorkerCommand::Prompt {
                        turn_id,
                        prompt,
                        turn_config,
                        ..
                    } => {
                        mapper.emit_turn_started(worker_sink.as_ref(), &turn_id);
                        if let Some(turn_config) = turn_config {
                            if let Some(model) =
                                turn_config["model"].as_str().filter(|v| !v.is_empty())
                                && let Err(err) = client.set_model(&worker_sid, model)
                            {
                                mapper.emit_error(worker_sink.as_ref(), &err.to_string());
                                mapper.emit_turn_completed(
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    "failed",
                                );
                                continue;
                            }
                            *lock_unpoisoned(&worker_effort) =
                                turn_config["effort"].as_str().map(str::to_owned);
                        }
                        let mut on_event = |event: &MuseEvent| {
                            if let MuseEvent::TurnStarted { turn_id: m_tid, .. } = event {
                                *lock_unpoisoned(&worker_muse_turn) = Some(m_tid.clone());
                            }
                            map_muse_event(event, &mut mapper, worker_sink.as_ref());
                        };
                        let turn_effort = lock_unpoisoned(&worker_effort).clone();
                        match client.send_prompt_with_effort(
                            &worker_sid,
                            &prompt,
                            turn_effort.as_deref(),
                            &mut on_event,
                        ) {
                            Ok(completion) => {
                                if worker_goal_tracking.load(Ordering::Acquire) {
                                    remember_muse_completion(
                                        &mut completed_turns,
                                        &completion.turn_id,
                                    );
                                }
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
                                        if worker_goal_tracking.load(Ordering::Acquire) {
                                            remember_muse_completion(
                                                &mut completed_turns,
                                                &comp.turn_id,
                                            );
                                        }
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
                    WorkerCommand::HydrateGoal { .. } => {}
                    WorkerCommand::PipeReady => {
                        pipe_pending.store(false, Ordering::Release);
                        if !client.has_buffered_input() && !pipe_has_data(&pipe_core) {
                            continue;
                        }
                        let mut started = None;
                        let mut completed = None;
                        let mut on_event = |event: &MuseEvent| match event {
                            MuseEvent::TurnStarted { turn_id, .. } => {
                                mapper.emit_turn_started(worker_sink.as_ref(), turn_id);
                                *lock_unpoisoned(&worker_muse_turn) = Some(turn_id.clone());
                                started = Some(turn_id.clone());
                            }
                            MuseEvent::TurnCompleted(turn) => {
                                let status = match turn.status {
                                    MuseTurnStatus::Completed => "completed",
                                    MuseTurnStatus::Cancelled => "cancelled",
                                    MuseTurnStatus::Failed | MuseTurnStatus::Unknown(_) => "failed",
                                };
                                mapper.emit_turn_completed(
                                    worker_sink.as_ref(),
                                    &turn.turn_id,
                                    status,
                                );
                                completed = Some(turn.turn_id.clone());
                                if worker_goal_tracking.load(Ordering::Acquire) {
                                    remember_muse_completion(&mut completed_turns, &turn.turn_id);
                                }
                                *lock_unpoisoned(&worker_muse_turn) = None;
                            }
                            _ => map_muse_event(event, &mut mapper, worker_sink.as_ref()),
                        };
                        let result = client.pump_event_batch(&worker_sid, &mut on_event);
                        let value = match result {
                            Ok(value) => value,
                            Err(err) => {
                                mapper.emit_error(worker_sink.as_ref(), &err.to_string());
                                break;
                            }
                        };
                        if let Some(turn_id) = value
                            .as_ref()
                            .and_then(|v| v.get("turnId"))
                            .and_then(Value::as_str)
                            && !turn_id.is_empty()
                            && !completed_turns.iter().any(|id| id == turn_id)
                            && completed.as_deref() != Some(turn_id)
                        {
                            if started.as_deref() != Some(turn_id)
                                && lock_unpoisoned(&worker_muse_turn).as_deref() != Some(turn_id)
                            {
                                mapper.emit_turn_started(worker_sink.as_ref(), turn_id);
                            }
                            *lock_unpoisoned(&worker_muse_turn) = Some(turn_id.to_owned());
                            loop {
                                match client.next_event() {
                                    Ok(Some(MuseEvent::TurnCompleted(turn)))
                                        if turn.turn_id == turn_id =>
                                    {
                                        let status = match turn.status {
                                            MuseTurnStatus::Completed => "completed",
                                            MuseTurnStatus::Cancelled => "cancelled",
                                            MuseTurnStatus::Failed | MuseTurnStatus::Unknown(_) => {
                                                "failed"
                                            }
                                        };
                                        mapper.emit_turn_completed(
                                            worker_sink.as_ref(),
                                            turn_id,
                                            status,
                                        );
                                        remember_muse_completion(&mut completed_turns, turn_id);
                                        break;
                                    }
                                    Ok(Some(event)) => {
                                        map_muse_event(&event, &mut mapper, worker_sink.as_ref())
                                    }
                                    Ok(None) => {
                                        mapper.emit_turn_completed(
                                            worker_sink.as_ref(),
                                            turn_id,
                                            "failed",
                                        );
                                        break;
                                    }
                                    Err(err) => {
                                        mapper.emit_error(worker_sink.as_ref(), &err.to_string());
                                        mapper.emit_turn_completed(
                                            worker_sink.as_ref(),
                                            turn_id,
                                            "failed",
                                        );
                                        break;
                                    }
                                }
                            }
                            *lock_unpoisoned(&worker_muse_turn) = None;
                        }
                        if client.has_buffered_input() || pipe_has_data(&pipe_core) {
                            wake_pipe_worker(&pipe_tx, &pipe_pending);
                        }
                    }
                    WorkerCommand::Close => break,
                }
                if client.has_buffered_input() || pipe_has_data(&pipe_core) {
                    wake_pipe_worker(&pipe_tx, &pipe_pending);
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

    let goal_writer = writer_for_handle.clone();
    let goal_session_id = muse_session_id.clone();
    let goal_waiters = Arc::clone(&muse_oob_waiters);
    let goal_fn: GoalSessionFn = Box::new(move |action, objective| {
        let (method, params) = muse_goal_request(&goal_session_id, action, objective)?;
        goal_tracking.store(true, Ordering::Release);
        let request_id = format!("poracode-goal-{}", Uuid::new_v4());
        let (reply_tx, reply_rx) = mpsc::channel();
        lock_unpoisoned(&goal_waiters).insert(request_id.clone(), reply_tx);
        let line =
            json!({ "jsonrpc": "2.0", "id": request_id, "method": method, "params": params })
                .to_string();
        if let Err(err) = goal_writer.write_line(&line) {
            lock_unpoisoned(&goal_waiters).remove(&request_id);
            return Err(err);
        }
        match reply_rx.recv_timeout(Duration::from_secs(15)) {
            Ok(result) => result.map(|_| ()),
            Err(_) => {
                lock_unpoisoned(&goal_waiters).remove(&request_id);
                let _ = goal_writer.close();
                Err("Muse goal request timed out or session disconnected".to_owned())
            }
        }
    });

    let steer_muse_turn = Arc::clone(&active_muse_turn_id);
    let muse_steer_effort = effort;
    let steer_fn: SteerSessionFn = Box::new(move |writer, session_id, _, prompt, _, _| {
        let Some(sid) = session_id else {
            return Err("no active Muse session id".to_owned());
        };
        let expected_turn_id = lock_unpoisoned(&steer_muse_turn)
            .clone()
            .ok_or_else(|| "Muse has no active turn to steer".to_owned())?;
        let steer_id = format!("poracode-steer-{}", Uuid::new_v4());
        let mut params = json!({
            "commandId": poracode_supervisor::muse_client::mint_command_id(),
            "sessionId": sid,
            "expectedTurnId": expected_turn_id,
            "input": [{ "type": "text", "text": prompt }],
        });
        if let Some(eff) = &*lock_unpoisoned(&muse_steer_effort) {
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

    let interrupt_muse_turn = Arc::clone(&active_muse_turn_id);
    Ok(Arc::new(StdioSessionHandle {
        codex_turns: None,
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
            let turn = lock_unpoisoned(&interrupt_muse_turn).clone();
            let line = muse_interrupt_frame(sid, turn.as_deref()).to_string();
            writer.write_line(&line)
        }),
        steer_fn: Some(steer_fn),
        rollback_fn: None,
        create_anchor_fn: None,
        restore_anchor_fn: None,
        goal_fn: Some(goal_fn),
        voice: None,
        active_turn_id: Mutex::new(None),
        cancel_requested,
        acp_dispatch: None,
        acp_terminals: None,
        closed: AtomicBool::new(false),
        exited_emitted,
        sink,
        on_close_hook: None,
    }))
}

fn map_muse_goal(params: &Value, mapper: &mut CanonicalTurnMapper, sink: &dyn ProviderEventSink) {
    let Some(goal) = params.get("goal") else {
        return;
    };
    let (item_id, started, payload) = if goal.is_null() {
        let Some(old) = mapper.goal.take() else {
            return;
        };
        (
            old.item_id,
            false,
            json!({"action":"cleared", "objective":old.objective.unwrap_or_default(), "status":"cancelled", "availableActions":[]}),
        )
    } else {
        if !goal.is_object() {
            return;
        }
        let objective = goal
            .get("objective")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        if objective.is_some_and(|s| s.chars().count() > 4000) {
            return;
        }
        let created_at = goal.get("createdAt").and_then(Value::as_f64);
        let started = mapper.goal.as_ref().is_none_or(|old| {
            created_at
                .zip(old.created_at)
                .is_some_and(|(new, old)| new != old)
        });
        if started {
            mapper.goal = Some(CodexGoalIdentity {
                item_id: format!("goal-{}", Uuid::new_v4()),
                created_at,
                objective: objective.map(str::to_owned),
            });
        } else if let Some(old) = &mut mapper.goal {
            if created_at.is_some() {
                old.created_at = created_at;
            }
            if let Some(objective) = objective {
                old.objective = Some(objective.to_owned());
            }
        }
        let Some(identity) = &mapper.goal else { return };
        let status = goal
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("active")
            .to_ascii_lowercase();
        let (status, actions) = match status.as_str() {
            "paused" | "parked" | "blocked" | "waiting" => {
                ("paused", json!(["edit", "resume", "clear"]))
            }
            "budget_limited" | "budgetlimited" | "usagelimited" | "usage_limited" => {
                ("budget_limited", json!(["edit", "resume", "clear"]))
            }
            "completed" | "complete" | "done" | "finished" | "success" => ("complete", json!([])),
            "failed" | "error" => ("failed", json!([])),
            "cancelled" | "canceled" | "cleared" => ("cancelled", json!([])),
            _ => ("active", json!(["edit", "pause", "clear"])),
        };
        let mut payload = json!({"action":if started { "set" } else { "updated" }, "status":status, "availableActions":actions});
        if let Some(objective) = &identity.objective {
            payload["objective"] = json!(objective);
        }
        for (source, dest) in [("iteration", "iterations"), ("updatedAt", "updatedAt")] {
            if let Some(value) = goal.get(source).filter(|v| v.is_number()) {
                payload[dest] = value.clone();
            }
        }
        if let Some(work) = goal.get("currentWork").and_then(Value::as_str) {
            payload["lastReason"] = json!(work);
        }
        if status == "active" && payload.get("updatedAt").is_none() {
            payload["updatedAt"] = json!(
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_or(0.0, |time| time.as_secs_f64())
            );
        }
        if started && status == "active" {
            payload["timeUsedSeconds"] = json!(0);
        }
        (identity.item_id.clone(), started, payload)
    };
    if started {
        sink.on_runtime_event(json!({"type":"item.started", "threadId":mapper.thread_id, "itemId":item_id, "itemType":"goal", "payload":payload}));
    } else {
        sink.on_runtime_event(json!({"type":"item.updated", "threadId":mapper.thread_id, "itemId":item_id, "payload":payload}));
    }
    sink.on_runtime_event(
        json!({"type":"item.completed", "threadId":mapper.thread_id, "itemId":item_id}),
    );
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
        MuseEvent::Notification { method, params } if method == "session/goalChanged" => {
            map_muse_goal(params, mapper, sink);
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
    let mut args = config.args_override.clone().unwrap_or_else(|| {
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
    let mut mcp_files = Vec::new();
    let (mcp_args, mcp_env) = super::pi_mcp::pi_mcp_launch(
        &config.mcp_servers,
        &config.user_mcp_servers,
        &mut mcp_files,
    )?;
    args.extend(mcp_args);

    let pipe = spawn_pipe_for_config(execd, "pi", command, args, config, mcp_env)?;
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
            let _mcp_files = mcp_files;
            let mut exit_reason: Option<String> = None;
            while let Ok(cmd) = rx.recv() {
                match cmd {
                    WorkerCommand::Prompt {
                        turn_id, prompt, ..
                    } => {
                        mapper.emit_turn_started(worker_sink.as_ref(), &turn_id);
                        let mut streamed_error = None;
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
                                        streamed_error = Some(message.clone());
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
                            Ok(end) => {
                                let state = if worker_cancel.load(Ordering::Acquire) {
                                    "cancelled"
                                } else if let Some(reason) =
                                    end.final_error().or(streamed_error.as_deref())
                                {
                                    if streamed_error.is_none() {
                                        mapper.emit_error(worker_sink.as_ref(), reason);
                                    }
                                    exit_reason = Some(reason.to_owned());
                                    "failed"
                                } else {
                                    "completed"
                                };
                                mapper.emit_turn_completed(worker_sink.as_ref(), &turn_id, state);
                                if exit_reason.is_some() {
                                    break;
                                }
                            }
                            Err(err) => {
                                exit_reason = Some(err.to_string());
                                if streamed_error.is_none() {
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
                    WorkerCommand::PipeReady => {}
                    WorkerCommand::HydrateGoal { .. } | WorkerCommand::Close => break,
                }
            }
            emit_session_exited_once(
                &worker_exited,
                worker_sink.as_ref(),
                &worker_thread_id,
                exit_reason.as_deref(),
            );
        })
        .map_err(|err| {
            let _ = writer_for_handle.close();
            format!("failed to spawn Pi worker thread: {err}")
        })?;

    let steer_fn: SteerSessionFn = Box::new(move |writer, _, _, prompt, _, _| {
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
        codex_turns: None,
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
        goal_fn: None,
        voice: None,
        active_turn_id: Mutex::new(None),
        cancel_requested,
        acp_dispatch: None,
        acp_terminals: None,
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

    let initial_mcp =
        super::claude_mcp::ClaudeMcpConfig::servers(&config.mcp_servers, &config.user_mcp_servers)?;
    if initial_mcp
        .as_object()
        .is_some_and(|servers| !servers.is_empty())
        && args
            .iter()
            .any(|arg| arg == "--mcp-config" || arg.starts_with("--mcp-config="))
    {
        return Err("Claude MCP configuration was already supplied.".to_owned());
    }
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
            // Manage the whole set dynamically so removal never replays launch credentials.
            let mut exit_reason = None;
            let mut initial_mcp = Some(initial_mcp);
            let mut applied_mcp = json!({});
            while let Ok(cmd) = rx.recv() {
                match cmd {
                    WorkerCommand::Prompt {
                        turn_id,
                        prompt,
                        claude_mcp,
                        ..
                    } => {
                        mapper.emit_turn_started(worker_sink.as_ref(), &turn_id);
                        if let Some(desired) = claude_mcp.or(initial_mcp.take()) {
                            if desired != applied_mcp {
                                let deadline = Instant::now() + Duration::from_secs(30);
                                client.reader_mut().deadline = Some(deadline);
                                struct DenyTools;
                                impl ClaudeControlHandler for DenyTools {}
                                let result = client.set_mcp_servers(
                                    &desired,
                                    deadline,
                                    &mut DenyTools,
                                    &mut |_| {},
                                );
                                client.reader_mut().deadline = None;
                                if !matches!(result, Ok(reply) if reply.failed.is_empty()) {
                                    let reason =
                                        "Claude MCP synchronization failed. Restart the session.";
                                    exit_reason = Some(reason);
                                    mapper.emit_error(worker_sink.as_ref(), reason);
                                    mapper.emit_turn_result(
                                        worker_sink.as_ref(),
                                        &turn_id,
                                        "failed",
                                    );
                                    break;
                                }
                                applied_mcp = desired;
                            }
                            if worker_cancel.load(Ordering::Acquire) {
                                mapper.emit_turn_completed(
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    "interrupted",
                                );
                                continue;
                            }
                        }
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
                                exit_reason = Some("Claude stream terminated during the turn.");
                                mapper.emit_error(worker_sink.as_ref(), &err.to_string());
                                mapper.emit_turn_result(worker_sink.as_ref(), &turn_id, "failed");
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
                    WorkerCommand::PipeReady => {}
                    WorkerCommand::HydrateGoal { .. } | WorkerCommand::Close => break,
                }
            }
            emit_session_exited_once(
                &worker_exited,
                worker_sink.as_ref(),
                &worker_thread_id,
                exit_reason,
            );
        })
        .map_err(|err| {
            let _ = writer_for_handle.close();
            format!("failed to spawn Claude stream worker thread: {err}")
        })?;

    Ok(Arc::new(StdioSessionHandle {
        codex_turns: None,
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
        goal_fn: None,
        voice: None,
        active_turn_id: Mutex::new(None),
        cancel_requested,
        acp_dispatch: None,
        acp_terminals: None,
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

#[derive(Clone, Copy, Debug)]
enum OpenCodePendingRequestKind {
    Permission,
    Form,
}

#[derive(Clone, Debug)]
struct OpenCodePendingRequest {
    kind: OpenCodePendingRequestKind,
    raw_id: String,
    session_id: String,
}

fn cancel_opencode_pending_requests(
    requests: &Mutex<HashMap<String, OpenCodePendingRequest>>,
    sink: &dyn ProviderEventSink,
    thread_id: &str,
    ids: Vec<String>,
) {
    for id in ids {
        if lock_unpoisoned(requests).remove(&id).is_some() {
            sink.on_runtime_event(json!({
                "type": "request.resolved",
                "threadId": thread_id,
                "requestId": id,
                "outcome": "cancelled",
            }));
        }
    }
}

fn resolve_opencode_request(
    requests: &Mutex<HashMap<String, OpenCodePendingRequest>>,
    sink: &dyn ProviderEventSink,
    thread_id: &str,
    id: &str,
    outcome: &str,
) {
    if lock_unpoisoned(requests).remove(id).is_some() {
        sink.on_runtime_event(json!({
            "type": "request.resolved",
            "threadId": thread_id,
            "requestId": id,
            "outcome": outcome,
        }));
    }
}

fn opencode_permission_payload(data: &Value) -> (&'static str, Value) {
    let action = data["action"].as_str().unwrap_or("");
    let (kind, reason) = match action {
        "bash" | "shell" => (
            "command_execution_approval",
            "OpenCode wants to run a command.".to_owned(),
        ),
        "read" => (
            "file_read_approval",
            "OpenCode wants to read a file.".to_owned(),
        ),
        "edit" => (
            "file_change_approval",
            "OpenCode wants to edit files.".to_owned(),
        ),
        "task" | "subagent" => (
            "tool_call_approval",
            "OpenCode wants to start a subagent.".to_owned(),
        ),
        _ => (
            "tool_call_approval",
            format!("OpenCode wants to use {action}."),
        ),
    };
    let resources = data["resources"].as_array().cloned().unwrap_or_default();
    let target = resources
        .iter()
        .find_map(|value| value.as_str().filter(|s| !s.is_empty()))
        .or_else(|| data["metadata"]["target"].as_str());
    let mut details = json!({"toolName":action,
        "displayName":if matches!(action, "bash" | "shell") { "command" } else { action },
        "decisionReason":reason});
    if let Some(target) = target {
        let path = matches!(action, "read" | "edit");
        let mut input = json!({});
        input[if path { "path" } else { "command" }] = json!(target);
        if resources.len() > 1 {
            input[if path { "paths" } else { "commands" }] = json!(resources);
        }
        details["input"] = input;
    }
    let mut options = vec![
        json!({"optionId":"reject","label":"Deny"}),
        json!({"optionId":"once","label":"Allow"}),
    ];
    if data["save"].as_array().is_some_and(|save| !save.is_empty()) {
        options.push(json!({"optionId":"always","label":"Allow always"}));
    }
    (
        kind,
        json!({"summary":"Permission required","details":details,"options":options}),
    )
}

fn opencode_form_payload(form: &Value) -> Value {
    let mut properties = serde_json::Map::new();
    let mut required = Vec::new();
    let mut links = Vec::new();
    for field in form["fields"].as_array().into_iter().flatten() {
        let Some(key) = field["key"].as_str() else {
            continue;
        };
        let kind = field["type"].as_str().unwrap_or("");
        if kind == "external" {
            if let Some(url) = field["url"].as_str() {
                let mut link = json!({"url":url,"title":field["title"].as_str().unwrap_or(url)});
                if let Some(description) = field.get("description") {
                    link["description"] = description.clone();
                }
                links.push(link);
            }
            continue;
        }
        let mut property = json!({"type":if kind == "multiselect" { "array" } else { kind }});
        for name in ["title", "description", "default"] {
            if let Some(value) = field.get(name) {
                property[name] = value.clone();
            }
        }
        if field["required"].as_bool() != Some(false) {
            required.push(key);
        }
        if let Some(conditions) = field["when"].as_array() {
            let conditions: Vec<_> = conditions
                .iter()
                .filter_map(|condition| {
                    let key = condition["key"].as_str()?;
                    match condition["op"].as_str()? {
                        "eq" => Some(json!({"field":key,"equals":condition["value"]})),
                        "neq" => Some(json!({"field":key,"notEquals":condition["value"]})),
                        _ => None,
                    }
                })
                .collect();
            property["visibleWhen"] = json!(conditions);
        }
        let names: &[&str] = match kind {
            "number" | "integer" => &["minimum", "maximum"],
            "string" => &["minLength", "maxLength", "pattern", "format", "placeholder"],
            "multiselect" => &["minItems", "maxItems"],
            _ => &[],
        };
        for &name in names {
            if let Some(value) = field.get(name) {
                property[name] = value.clone();
            }
        }
        if matches!(kind, "string" | "multiselect") {
            property["allowCustom"] = json!(field["custom"].as_bool().unwrap_or(false));
            if let Some(options) = field["options"].as_array() {
                let choices: Vec<_> = options
                    .iter()
                    .map(|option| json!({"const":option["value"],"title":option["label"]}))
                    .collect();
                if kind == "multiselect" {
                    property["items"] = json!({"oneOf":choices});
                } else {
                    property["oneOf"] = json!(choices);
                }
            }
        }
        properties.insert(key.to_owned(), property);
    }
    let title = form["title"].as_str().unwrap_or("Input requested");
    json!({"summary":title,"details":{"structuredElicitation":{"mode":"form","message":title,
        "sourceText":"OpenCode","links":links,"requestedSchema":{"type":"object","properties":properties,"required":required}}}})
}

fn finish_opencode_turn(
    active: &mut Option<String>,
    slot: &Mutex<Option<String>>,
    expected: Option<&str>,
) -> Option<String> {
    let mut slot = lock_unpoisoned(slot);
    let turn = active.as_deref().or(expected)?;
    if expected.is_some_and(|id| id != turn) || slot.as_deref() != Some(turn) {
        return None;
    }
    let finished = slot.take();
    *active = None;
    finished
}

fn observe_opencode_output(
    active: &mut Option<String>,
    slot: &Mutex<Option<String>>,
) -> Option<String> {
    let turn = lock_unpoisoned(slot).clone()?;
    if active.as_ref() == Some(&turn) {
        return None;
    }
    *active = Some(turn.clone());
    Some(turn)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum OpenCodeGoalSource {
    Plugin,
    Native,
}

#[derive(Default)]
struct OpenCodeGoals {
    source: Option<OpenCodeGoalSource>,
    item_id: Option<String>,
    fingerprint: Option<Value>,
    updated_at: Option<f64>,
    revision: u64,
    command: Option<String>,
    native_command: bool,
    pause_command: bool,
}

impl OpenCodeGoals {
    fn discover(&mut self, commands: &Value, config: &Value) {
        self.command = None;
        self.native_command = false;
        self.pause_command = false;
        let Some(commands) = commands.get("data").and_then(Value::as_array) else {
            return;
        };
        let has = |name: &str| {
            commands
                .iter()
                .any(|entry| entry["name"].as_str() == Some(name))
        };
        self.native_command = has("goal");
        self.pause_command = has("pause_goal");
        let Some(documents) = config.as_array() else {
            return;
        };
        let mut name = "goal".to_owned();
        for document in documents {
            if document["type"] != "document" {
                continue;
            }
            if let Some(plugins) = document["info"]["plugins"].as_array() {
                for plugin in plugins {
                    if !plugin["package"].as_str().is_some_and(|package| {
                        package
                            .to_ascii_lowercase()
                            .contains("prevalentware/opencode-goal-plugin")
                    }) {
                        continue;
                    }
                    if plugin["options"]["register_command"] == false {
                        return;
                    }
                    if let Some(candidate) =
                        plugin["options"]["command_name"].as_str().map(str::trim)
                        && candidate
                            .as_bytes()
                            .first()
                            .is_some_and(u8::is_ascii_alphanumeric)
                        && candidate
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
                        && !candidate.eq_ignore_ascii_case("pause_goal")
                        && !candidate.eq_ignore_ascii_case("resume_goal")
                    {
                        name = candidate.to_owned();
                    }
                }
            }
        }
        self.command = has(&name).then_some(name);
    }

    fn project(
        &mut self,
        source: OpenCodeGoalSource,
        goal: &Value,
        session_id: &str,
        thread_id: &str,
        sink: &dyn ProviderEventSink,
    ) {
        if goal.is_null() {
            if self.source.is_some_and(|owner| owner != source)
                || self.fingerprint.as_ref() == Some(&json!({"action":"cleared"}))
            {
                return;
            }
            let starts = self.item_id.is_none();
            let item_id = self
                .item_id
                .take()
                .unwrap_or_else(|| format!("opencode-goal-{}", Uuid::new_v4()));
            let payload = json!({"action":"cleared"});
            sink.on_runtime_event(
                json!({"type": if starts { "item.started" } else { "item.updated" },
                "threadId":thread_id, "itemId":item_id, "itemType":"goal", "payload":payload}),
            );
            sink.on_runtime_event(json!({"type":"item.completed", "threadId":thread_id, "itemId":item_id, "payload":payload}));
            self.source = Some(source);
            self.fingerprint = Some(payload);
            self.updated_at = None;
            self.revision += 1;
            return;
        }
        if goal
            .get("sessionID")
            .and_then(Value::as_str)
            .is_some_and(|id| id != session_id)
        {
            return;
        }
        let Some(objective) = goal["objective"].as_str().filter(|s| !s.trim().is_empty()) else {
            return;
        };
        let status = match goal["status"].as_str() {
            Some("active") => "active",
            Some("paused") => "paused",
            Some("budgetLimited" | "usageLimited") => "budget_limited",
            Some("complete") => "complete",
            Some("unmet") => "failed",
            Some("cancelled") => "cancelled",
            _ => return,
        };
        let id = match goal["id"].as_str().filter(|s| !s.is_empty()) {
            Some(id) => id.to_owned(),
            None if source == OpenCodeGoalSource::Plugin => {
                let Some(created) = goal["createdAt"].as_f64() else {
                    return;
                };
                format!("legacy:{session_id}:{created}")
            }
            None => return,
        };
        let updated_at = goal["updatedAt"].as_f64();
        if self.source == Some(source)
            && updated_at.zip(self.updated_at).is_some_and(|(a, b)| a < b)
        {
            return;
        }
        let id = if source == OpenCodeGoalSource::Native {
            format!("opencode-goal-{thread_id}-native:{id}")
        } else {
            format!("opencode-goal-{thread_id}-{id}")
        };
        let actions = if matches!(status, "complete" | "failed" | "cancelled") {
            if self.source == Some(source) && self.command.is_none() && !self.native_command {
                vec![]
            } else {
                vec!["clear"]
            }
        } else {
            let mut actions = Vec::new();
            if source == OpenCodeGoalSource::Plugin && self.command.is_some() {
                actions.push("edit");
            }
            if (source == OpenCodeGoalSource::Plugin && self.command.is_some())
                || (source == OpenCodeGoalSource::Native && self.native_command)
            {
                actions.push(if status == "active" {
                    "pause"
                } else {
                    "resume"
                });
                actions.push("clear");
            }
            actions
        };
        let mut payload = json!({"objective":objective, "status":status, "providerThreadId":session_id,
            "availableActions":actions});
        for (from, to) in [
            ("tokenBudget", "tokenBudget"),
            ("tokensUsed", "tokensUsed"),
            ("timeUsedSeconds", "timeUsedSeconds"),
            ("autoTurns", "iterations"),
            ("rounds", "iterations"),
            ("stopReason", "lastReason"),
            ("reason", "lastReason"),
        ] {
            if let Some(value) = goal.get(from) {
                payload[to] = value.clone();
            }
        }
        if self.item_id.as_ref() == Some(&id) && self.fingerprint.as_ref() == Some(&payload) {
            return;
        }
        let starts = self.item_id.as_ref() != Some(&id);
        self.source = Some(source);
        self.revision += 1;
        self.item_id = Some(id.clone());
        self.fingerprint = Some(payload.clone());
        self.updated_at = updated_at;
        payload["action"] = json!(if starts { "set" } else { "updated" });
        sink.on_runtime_event(
            json!({"type": if starts { "item.started" } else { "item.updated" },
            "threadId":thread_id, "itemId":id, "itemType":"goal", "payload":payload}),
        );
        sink.on_runtime_event(
            json!({"type":"item.completed", "threadId":thread_id, "itemId":id, "payload":payload}),
        );
    }

    fn reflected(
        &self,
        source: OpenCodeGoalSource,
        revision: u64,
        action: &str,
        objective: Option<&str>,
    ) -> bool {
        if self.source != Some(source) || self.revision <= revision {
            return false;
        }
        let Some(payload) = self.fingerprint.as_ref() else {
            return false;
        };
        match action {
            "edit" => objective.is_some_and(|text| payload["objective"].as_str() == Some(text)),
            "clear" => payload["action"] == "cleared",
            "resume" => payload["status"] == "active",
            "pause" => matches!(
                payload["status"].as_str(),
                Some("paused" | "budget_limited")
            ),
            _ => false,
        }
    }

    fn command(&self, action: &str, objective: Option<&str>) -> Result<(String, String), String> {
        if self.item_id.is_none() {
            return Err("No OpenCode goal is available.".to_owned());
        }
        let source = self.source.ok_or("No OpenCode goal is available.")?;
        let command = match source {
            OpenCodeGoalSource::Native if self.native_command => "goal",
            OpenCodeGoalSource::Plugin => self
                .command
                .as_deref()
                .ok_or("The goal plugin command is unavailable in this session.")?,
            _ => return Err("The goal command is unavailable in this session.".to_owned()),
        };
        let text = match action {
            "pause" if source == OpenCodeGoalSource::Plugin && self.pause_command => {
                return Ok(("pause_goal".to_owned(), String::new()));
            }
            "pause" | "resume" | "clear" => action.to_owned(),
            "edit" if source == OpenCodeGoalSource::Plugin => format!(
                "edit {}",
                objective
                    .filter(|s| !s.trim().is_empty())
                    .ok_or("A goal objective is required.")?
            ),
            _ => return Err("This OpenCode goal does not support this control.".to_owned()),
        };
        Ok((command.to_owned(), text))
    }
}

fn opencode_plugin_goal_path(config: &ProviderSessionConfig) -> Option<std::path::PathBuf> {
    let env = |name: &str| {
        config
            .env
            .get(name)
            .cloned()
            .or_else(|| std::env::var(name).ok())
            .filter(|s| !s.is_empty())
    };
    let path = if let Some(path) = env("OPENCODE_GOAL_STATE_PATH") {
        std::path::PathBuf::from(path)
    } else {
        let data = env("XDG_DATA_HOME")
            .or_else(|| if cfg!(windows) { env("APPDATA") } else { None })
            .map(std::path::PathBuf::from)
            .or_else(|| {
                env("HOME")
                    .or_else(|| env("USERPROFILE"))
                    .map(|home| std::path::PathBuf::from(home).join(".local/share"))
            })?;
        data.join("opencode-goal-plugin").join("goals.json")
    };
    Some(if path.is_absolute() {
        path
    } else {
        Path::new(&config.cwd).join(path)
    })
}

fn opencode_plugin_goals(path: &Path) -> Option<Value> {
    if !path.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(16 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > 16 * 1024 * 1024 {
        return None;
    }
    let mut state: Value = serde_json::from_slice(&bytes).ok()?;
    if !matches!(state["version"].as_u64(), Some(1..=3)) {
        return None;
    }
    state
        .as_object_mut()?
        .remove("goals")
        .filter(Value::is_object)
}

struct OpenCodeGoalFileState {
    goals: Option<Arc<Value>>,
    listeners: HashMap<Uuid, mpsc::SyncSender<()>>,
}

struct OpenCodeGoalFile {
    state: Mutex<OpenCodeGoalFileState>,
    wake: mpsc::SyncSender<()>,
}

impl Drop for OpenCodeGoalFile {
    fn drop(&mut self) {
        let _ = self.wake.try_send(());
    }
}

struct OpenCodeGoalSubscription {
    file: Arc<OpenCodeGoalFile>,
    id: Uuid,
}

impl OpenCodeGoalSubscription {
    fn goal(&self, session_id: &str) -> Option<Value> {
        let state = lock_unpoisoned(&self.file.state);
        let goals = state.goals.as_ref()?;
        Some(goals.get(session_id).cloned().unwrap_or(Value::Null))
    }
}

impl Drop for OpenCodeGoalSubscription {
    fn drop(&mut self) {
        lock_unpoisoned(&self.file.state).listeners.remove(&self.id);
    }
}

fn opencode_goal_files() -> &'static Mutex<HashMap<std::path::PathBuf, Weak<OpenCodeGoalFile>>> {
    static FILES: OnceLock<Mutex<HashMap<std::path::PathBuf, Weak<OpenCodeGoalFile>>>> =
        OnceLock::new();
    FILES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn opencode_watch_goal_parent(
    watcher: &mut notify::RecommendedWatcher,
    path: &Path,
    watched: &mut Vec<std::path::PathBuf>,
) {
    use notify::Watcher as _;

    for previous in watched.drain(..) {
        let _ = watcher.unwatch(&previous);
    }
    let Some(parent) = path
        .parent()
        .and_then(|p| p.ancestors().find(|p| p.is_dir()))
    else {
        return;
    };
    for directory in [parent, parent.parent().unwrap_or(parent)] {
        if !watched.iter().any(|entry| entry == directory)
            && watcher
                .watch(directory, notify::RecursiveMode::NonRecursive)
                .is_ok()
        {
            watched.push(directory.to_path_buf());
        }
    }
}

fn opencode_goal_subscribe(
    path: &Path,
    listener: mpsc::SyncSender<()>,
) -> Option<OpenCodeGoalSubscription> {
    let mut files = lock_unpoisoned(opencode_goal_files());
    files.retain(|_, file| file.strong_count() > 0);
    let file = if let Some(file) = files.get(path).and_then(Weak::upgrade) {
        file
    } else {
        let (wake, changes) = mpsc::sync_channel(1);
        let target = path.to_path_buf();
        let event_wake = wake.clone();
        // Keep ordinary file writes on the existing watch. A directory can be
        // replaced at the same path, so preserve rearm requests across coalesced wakes.
        let rearm = Arc::new(AtomicBool::new(false));
        let event_rearm = Arc::clone(&rearm);
        let mut watcher =
            notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
                match event {
                    Ok(event) if !event.need_rescan() => {
                        if matches!(event.kind, notify::EventKind::Access(_)) {
                            return;
                        }
                        if event
                            .paths
                            .iter()
                            .any(|p| p != &target && target.starts_with(p))
                        {
                            event_rearm.store(true, Ordering::Release);
                        } else if !event.paths.contains(&target) {
                            return;
                        }
                    }
                    _ => event_rearm.store(true, Ordering::Release),
                }
                let _ = event_wake.try_send(());
            })
            .ok()?;
        let mut watched = Vec::new();
        opencode_watch_goal_parent(&mut watcher, path, &mut watched);
        let file = Arc::new(OpenCodeGoalFile {
            state: Mutex::new(OpenCodeGoalFileState {
                goals: opencode_plugin_goals(path).map(Arc::new),
                listeners: HashMap::new(),
            }),
            wake,
        });
        let weak = Arc::downgrade(&file);
        let watched_path = path.to_path_buf();
        thread::Builder::new()
            .name("opencode-goal-file".to_owned())
            .spawn(move || {
                let path = watched_path;
                while changes.recv().is_ok() {
                    let Some(file) = weak.upgrade() else { break };
                    if rearm.swap(false, Ordering::AcqRel) {
                        opencode_watch_goal_parent(&mut watcher, &path, &mut watched);
                    }
                    let mut goals = None;
                    let mut missing = 0;
                    for attempt in 0..4 {
                        goals = opencode_plugin_goals(&path);
                        if goals.is_some() {
                            break;
                        }
                        if std::fs::metadata(&path)
                            .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
                        {
                            missing += 1;
                        } else {
                            missing = 0;
                        }
                        if attempt < 3 {
                            thread::sleep(Duration::from_millis(100));
                        }
                    }
                    if missing == 4 {
                        goals = Some(json!({}));
                    }
                    if let Some(goals) = goals {
                        let mut state = lock_unpoisoned(&file.state);
                        if state.goals.as_deref() != Some(&goals) {
                            state.goals = Some(Arc::new(goals));
                            for listener in state.listeners.values() {
                                let _ = listener.try_send(());
                            }
                        }
                    }
                }
            })
            .ok()?;
        files.insert(path.to_path_buf(), Arc::downgrade(&file));
        file
    };
    let id = Uuid::new_v4();
    lock_unpoisoned(&file.state).listeners.insert(id, listener);
    Some(OpenCodeGoalSubscription { file, id })
}

fn opencode_goal_monitor(
    client: Arc<OpenCodeClient>,
    config: ProviderSessionConfig,
    session_id: String,
    goals: Arc<Mutex<OpenCodeGoals>>,
    signal: Arc<Condvar>,
    sink: Arc<dyn ProviderEventSink>,
    lifecycle: (Arc<AtomicBool>, mpsc::SyncSender<()>, mpsc::Receiver<()>),
) {
    let (stopped, wake, changes) = lifecycle;
    if stopped.load(Ordering::Acquire) {
        return;
    }
    let revision = lock_unpoisoned(&goals).revision;
    let discovery = client.as_ref().clone().with_timeout(Duration::from_secs(3));
    let mut plugin_configured = false;
    if let Ok(commands) = discovery.list_commands(&config.cwd) {
        if stopped.load(Ordering::Acquire) {
            return;
        }
        let settings = discovery.goal_config(&config.cwd).unwrap_or(Value::Null);
        if stopped.load(Ordering::Acquire) {
            return;
        }
        plugin_configured = settings.as_array().is_some_and(|documents| {
            documents.iter().any(|document| {
                document["type"] == "document"
                    && document["info"]["plugins"]
                        .as_array()
                        .is_some_and(|plugins| {
                            plugins.iter().any(|plugin| {
                                plugin["package"].as_str().is_some_and(|package| {
                                    package
                                        .to_ascii_lowercase()
                                        .contains("prevalentware/opencode-goal-plugin")
                                })
                            })
                        })
            })
        });
        lock_unpoisoned(&goals).discover(&commands, &settings);
    }
    if stopped.load(Ordering::Acquire) {
        return;
    }
    let path =
        opencode_plugin_goal_path(&config).filter(|path| plugin_configured || path.is_file());
    let subscription = path
        .as_deref()
        .and_then(|path| opencode_goal_subscribe(path, wake));
    let native = discovery
        .native_goal(&config.cwd, &session_id)
        .ok()
        .flatten();
    if stopped.load(Ordering::Acquire) {
        return;
    }
    let mut last_plugin = subscription.as_ref().and_then(|sub| sub.goal(&session_id));
    let mut goals_guard = lock_unpoisoned(&goals);
    if !stopped.load(Ordering::Acquire) && goals_guard.revision == revision {
        if let Some(goal) = &last_plugin {
            goals_guard.project(
                OpenCodeGoalSource::Plugin,
                goal,
                &session_id,
                &config.thread_id,
                sink.as_ref(),
            );
        }
        if let Some(goal) = native {
            goals_guard.project(
                OpenCodeGoalSource::Native,
                &goal,
                &session_id,
                &config.thread_id,
                sink.as_ref(),
            );
        }
        signal.notify_all();
    }
    drop(goals_guard);
    let Some(subscription) = subscription else {
        return;
    };
    while changes.recv().is_ok() && !stopped.load(Ordering::Acquire) {
        let current = subscription.goal(&session_id);
        if current == last_plugin {
            continue;
        }
        last_plugin = current.clone();
        if let Some(goal) = current {
            let mut goals = lock_unpoisoned(&goals);
            if !stopped.load(Ordering::Acquire) {
                goals.project(
                    OpenCodeGoalSource::Plugin,
                    &goal,
                    &session_id,
                    &config.thread_id,
                    sink.as_ref(),
                );
                signal.notify_all();
            }
        }
    }
}

struct OpenCodeGoalAdmission<'a>(&'a AtomicBool);

impl Drop for OpenCodeGoalAdmission<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

struct OpenCodeGoalWorker(Arc<AtomicUsize>);

impl Drop for OpenCodeGoalWorker {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

struct OpenCodeSessionHandle {
    provider_id: String,
    thread_id: String,
    opencode_session_id: String,
    goals: Arc<Mutex<OpenCodeGoals>>,
    goal_signal: Arc<Condvar>,
    goal_stopped: Arc<AtomicBool>,
    goal_admitting: AtomicBool,
    goal_workers: Arc<AtomicUsize>,
    client: Arc<OpenCodeClient>,
    initial_model: Option<String>,
    initial_effort: Option<String>,
    applied_model: Mutex<Option<(String, String, Option<String>)>>,
    mcp: Mutex<opencode_mcp::OpenCodeMcp>,
    pipe_writer: ExecdPipeWriter,
    command_gate: Mutex<()>,
    active_turn_id: Arc<Mutex<Option<String>>>,
    interrupted_turns: Arc<Mutex<VecDeque<String>>>,
    pending_requests: Arc<Mutex<HashMap<String, OpenCodePendingRequest>>>,
    sse_thread: Mutex<Option<JoinHandle<()>>>,
    stdout_thread: Mutex<Option<JoinHandle<()>>>,
    closed: AtomicBool,
    exited_emitted: Arc<AtomicBool>,
    sink: Arc<dyn ProviderEventSink>,
}

impl OpenCodeSessionHandle {
    fn sync_model(&self, config: Option<&Value>) -> Result<(), String> {
        let model = config
            .and_then(|value| value.get("model"))
            .and_then(Value::as_str)
            .or(self.initial_model.as_deref());
        let effort = match config {
            Some(value) => value.get("effort").and_then(Value::as_str),
            None => self.initial_effort.as_deref(),
        };
        let Some((provider, id)) = model.and_then(|model| model.split_once('/')) else {
            return Ok(());
        };
        if provider.is_empty() || id.is_empty() {
            return Ok(());
        }
        let variant = effort.filter(|value| !value.is_empty());
        let key = (
            provider.to_owned(),
            id.to_owned(),
            variant.map(str::to_owned),
        );
        let mut applied = lock_unpoisoned(&self.applied_model);
        if applied.as_ref() != Some(&key) {
            self.client
                .switch_model(&self.opencode_session_id, provider, id, variant)
                .map_err(|err| err.to_string())?;
            *applied = Some(key);
        }
        Ok(())
    }
}

impl ProviderSessionHandle for OpenCodeSessionHandle {
    fn start_mcp_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: &Value,
        servers: &[UserMcpServer],
        builtins: &[McpServer],
    ) -> Result<(), String> {
        {
            let mut mcp = lock_unpoisoned(&self.mcp);
            if self.closed.load(Ordering::Acquire) {
                return Err("OpenCode session is closed".to_owned());
            }
            mcp.sync(
                servers,
                builtins,
                config.get("approvalPolicy").and_then(Value::as_str),
            )?;
        }
        self.start_turn(turn_id, prompt, Some(config))
    }

    fn start_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
    ) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("OpenCode session is closed".to_owned());
        }
        self.sync_model(config)?;
        let _command = lock_unpoisoned(&self.command_gate);
        *lock_unpoisoned(&self.active_turn_id) = Some(turn_id.to_owned());
        if let Err(err) = self.client.send_prompt(&self.opencode_session_id, prompt) {
            let mut turn = lock_unpoisoned(&self.active_turn_id);
            if turn.as_deref() == Some(turn_id) {
                *turn = None;
            }
            return Err(err.to_string());
        }
        Ok(())
    }

    fn control_goal(&self, action: &str, objective: Option<&str>) -> Option<Result<(), String>> {
        Some((|| {
            if self.closed.load(Ordering::Acquire) || self.goal_stopped.load(Ordering::Acquire) {
                return Err("OpenCode session is closed".to_owned());
            }
            self.goal_admitting
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .map_err(|_| "An OpenCode goal command is awaiting admission.".to_owned())?;
            let _admission = OpenCodeGoalAdmission(&self.goal_admitting);
            let (source, revision, command, text) = {
                let goals = lock_unpoisoned(&self.goals);
                let (command, text) = goals.command(action, objective)?;
                (
                    goals.source.ok_or("No OpenCode goal is available.")?,
                    goals.revision,
                    command,
                    text,
                )
            };
            self.goal_workers
                .try_update(Ordering::AcqRel, Ordering::Acquire, |count| {
                    (count < 8).then_some(count + 1)
                })
                .map_err(|_| "Too many pending OpenCode goal commands.".to_owned())?;
            let worker = OpenCodeGoalWorker(Arc::clone(&self.goal_workers));
            let client = Arc::clone(&self.client);
            let session_id = self.opencode_session_id.clone();
            let goals = Arc::clone(&self.goals);
            let signal = Arc::clone(&self.goal_signal);
            let sink = Arc::clone(&self.sink);
            let stopped = Arc::clone(&self.goal_stopped);
            let thread_id = self.thread_id.clone();
            let (tx, rx) = mpsc::sync_channel(1);
            thread::Builder::new().name("opencode-goal-command".to_owned()).spawn(move || {
                let _worker = worker;
                let result = if stopped.load(Ordering::Acquire) {
                    None
                } else {
                    Some(client.session_command(&session_id, &command, &text))
                };
                let _guard = lock_unpoisoned(&goals);
                let Some(result) = result else {
                    signal.notify_all();
                    return;
                };
                let sent = tx.send(result);
                signal.notify_all();
                if !stopped.load(Ordering::Acquire)
                    && let Err(mpsc::SendError(Err(error))) = sent
                {
                    let timed_out = matches!(&error, poracode_supervisor::opencode_client::OpenCodeClientError::Io(err)
                        if matches!(err.kind(), io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock));
                    if !timed_out {
                        sink.on_runtime_event(json!({"type":"error","threadId":thread_id,
                            "message":format!("OpenCode goal command: {error}")}));
                    }
                }
            }).map_err(|err| err.to_string())?;
            let deadline = Instant::now() + Duration::from_secs(31);
            let mut goals = lock_unpoisoned(&self.goals);
            loop {
                if self.goal_stopped.load(Ordering::Acquire) {
                    return Err("OpenCode session is closed".to_owned());
                }
                match rx.try_recv() {
                    Ok(result) => return result.map_err(|err| err.to_string()),
                    Err(mpsc::TryRecvError::Disconnected) => {
                        return Err("OpenCode goal command worker exited.".to_owned());
                    }
                    Err(mpsc::TryRecvError::Empty) => {}
                }
                if goals.reflected(source, revision, action, objective) {
                    return Ok(());
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err("OpenCode goal command timed out.".to_owned());
                }
                goals = self
                    .goal_signal
                    .wait_timeout(goals, remaining)
                    .unwrap_or_else(|err| err.into_inner())
                    .0;
            }
        })())
    }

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
        self.start_turn(turn_id, prompt, None)
    }

    fn steer_turn(
        &self,
        _turn_id: &str,
        prompt: &str,
        _config: Option<&Value>,
    ) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("OpenCode session is closed".to_owned());
        }
        if prompt.trim().is_empty() {
            return Err("prompt must not be empty".to_owned());
        }
        self.client
            .steer_prompt(&self.opencode_session_id, prompt)
            .map_err(|err| err.to_string())
    }

    fn cancel(&self) -> Result<(), String> {
        let _command = lock_unpoisoned(&self.command_gate);
        let turn = lock_unpoisoned(&self.active_turn_id).clone();
        let Some(turn_id) = turn.as_deref() else {
            return Ok(());
        };
        let ids = lock_unpoisoned(&self.pending_requests)
            .keys()
            .cloned()
            .collect();
        {
            let mut interrupted = lock_unpoisoned(&self.interrupted_turns);
            if !interrupted.iter().any(|id| id == turn_id) {
                interrupted.push_back(turn_id.to_owned());
                if interrupted.len() > 16 {
                    interrupted.pop_front();
                }
            }
        }
        let interrupted = self.client.interrupt_session(&self.opencode_session_id);
        if !matches!(interrupted, Ok(true)) {
            lock_unpoisoned(&self.interrupted_turns).retain(|id| id != turn_id);
        }
        if !interrupted.map_err(|err| err.to_string())? {
            return Ok(());
        }
        cancel_opencode_pending_requests(
            &self.pending_requests,
            self.sink.as_ref(),
            &self.thread_id,
            ids,
        );
        Ok(())
    }

    fn respond_server_request(&self, request_id: &str, response: Value) -> Result<(), String> {
        let entry = lock_unpoisoned(&self.pending_requests)
            .get(request_id)
            .cloned()
            .ok_or_else(|| format!("Unknown or already resolved OpenCode request: {request_id}"))?;
        let outcome = match entry.kind {
            OpenCodePendingRequestKind::Permission => {
                if matches!(
                    response
                        .get("decision")
                        .or_else(|| response.get("optionId"))
                        .and_then(Value::as_str),
                    Some("accept" | "approve" | "allow" | "once" | "acceptForSession" | "always")
                ) {
                    "accepted"
                } else {
                    "declined"
                }
            }
            OpenCodePendingRequestKind::Form => {
                if matches!(
                    response.get("action").and_then(Value::as_str),
                    Some("cancel" | "decline")
                ) {
                    "cancelled"
                } else {
                    "answered"
                }
            }
        };
        let res = match entry.kind {
            OpenCodePendingRequestKind::Permission => {
                self.client
                    .reply_permission(&entry.session_id, &entry.raw_id, &response)
            }
            OpenCodePendingRequestKind::Form => {
                let reject = matches!(
                    response.get("action").and_then(Value::as_str),
                    Some("cancel" | "decline")
                );
                self.client
                    .reply_form(&entry.session_id, &entry.raw_id, &response, reject)
            }
        };
        res.map_err(|err| err.to_string())?;
        resolve_opencode_request(
            &self.pending_requests,
            self.sink.as_ref(),
            &self.thread_id,
            request_id,
            outcome,
        );
        Ok(())
    }

    fn rollback(&self, num_turns: u64) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("OpenCode session is closed".to_owned());
        }
        if num_turns == 0 {
            return Ok(());
        }
        let boundary = self
            .client
            .rollback_boundary(&self.opencode_session_id, num_turns)
            .map_err(|err| err.to_string())?
            .ok_or_else(|| "The rollback count exceeds the conversation history.".to_owned())?;
        self.client
            .revert_session(&self.opencode_session_id, &boundary)
            .map_err(|err| err.to_string())
    }

    fn close(&self) -> Result<(), String> {
        if !self.closed.swap(true, Ordering::AcqRel) {
            let _goals = lock_unpoisoned(&self.goals);
            self.goal_stopped.store(true, Ordering::Release);
            self.goal_signal.notify_all();
        }
        if !self.pipe_writer.close()? {
            return Err("Provider process retirement was not confirmed.".to_owned());
        }
        if let Some(handle) = lock_unpoisoned(&self.stdout_thread).take()
            && handle.thread().id() != thread::current().id()
        {
            let _ = handle.join();
        }
        if let Some(handle) = lock_unpoisoned(&self.sse_thread).take()
            && handle.thread().id() != thread::current().id()
        {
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
    if let Some(pw) = ready_password.as_ref() {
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
    let mcp = (|| {
        let mut mcp = opencode_mcp::OpenCodeMcp::new(
            addr,
            ready_password.as_deref(),
            &config.cwd,
            &opencode_session_id,
            config.approval_mode.as_deref(),
        )?;
        mcp.sync(
            &config.user_mcp_servers,
            &config.mcp_servers,
            config.approval_mode.as_deref(),
        )?;
        Ok::<_, String>(mcp)
    })()
    .inspect_err(|_| {
        let _ = writer.close();
    })?;
    sink.on_session_ref(&opencode_session_id);
    let client = Arc::new(client);
    let goals = Arc::new(Mutex::new(OpenCodeGoals::default()));
    let sse_goals = Arc::clone(&goals);
    let goal_signal = Arc::new(Condvar::new());
    let sse_goal_signal = Arc::clone(&goal_signal);
    let goal_stopped = Arc::new(AtomicBool::new(false));
    let sse_goal_stopped = Arc::clone(&goal_stopped);
    let goal_client = Arc::clone(&client);
    let mut goal_config =
        ProviderSessionConfig::new(&config.provider_id, &config.thread_id, &config.cwd);
    for key in [
        "OPENCODE_GOAL_STATE_PATH",
        "XDG_DATA_HOME",
        "APPDATA",
        "HOME",
        "USERPROFILE",
    ] {
        if let Some(value) = config.env.get(key) {
            goal_config.env.insert(key.to_owned(), value.clone());
        }
    }
    let active_turn_id: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let interrupted_turns = Arc::new(Mutex::new(VecDeque::<String>::new()));
    let pending_requests: Arc<Mutex<HashMap<String, OpenCodePendingRequest>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let exited_emitted = Arc::new(AtomicBool::new(false));

    let mut mapper = CanonicalTurnMapper::new(&config.thread_id);
    mapper.emit_session_started(sink.as_ref());

    let sse_sink = Arc::clone(&sink);
    let sse_thread_id = config.thread_id.clone();
    let sse_sid = opencode_session_id.clone();
    let sse_turn_slot = Arc::clone(&active_turn_id);
    let sse_interrupted_turns = Arc::clone(&interrupted_turns);
    let sse_requests = Arc::clone(&pending_requests);
    let sse_exited = Arc::clone(&exited_emitted);

    let sse_thread = thread::Builder::new()
        .name(format!("provider-opencode-sse-{}", config.thread_id))
        .spawn(move || {
            let (goal_wake, goal_changes) = mpsc::sync_channel(1);
            let goal_stopped = sse_goal_stopped;
            let monitor_stopped = Arc::clone(&goal_stopped);
            let monitor_wake = goal_wake.clone();
            let monitor_goals = Arc::clone(&sse_goals);
            let monitor_signal = Arc::clone(&sse_goal_signal);
            let monitor_sink = Arc::clone(&sse_sink);
            let monitor_sid = sse_sid.clone();
            let monitor = thread::Builder::new()
                .name("opencode-goal-monitor".to_owned())
                .spawn(move || {
                    opencode_goal_monitor(
                        goal_client,
                        goal_config,
                        monitor_sid,
                        monitor_goals,
                        monitor_signal,
                        monitor_sink,
                        (monitor_stopped, monitor_wake, goal_changes),
                    )
                });
            let mut active_turn: Option<String> = None;
            let mut goal_tools: BTreeSet<String> = BTreeSet::new();
            while let Ok(Some(sse)) = sse_stream.next_event() {
                let envelope: Value = serde_json::from_str(&sse.data).unwrap_or_else(|_| json!({}));
                let event_type = envelope
                    .get("type")
                    .and_then(Value::as_str)
                    .or(sse.event.as_deref())
                    .unwrap_or("");
                let data = envelope.get("data").unwrap_or(&envelope);
                if let Some(ev_sid) = data
                    .get("sessionID")
                    .or_else(|| data.get("info").and_then(|i| i.get("sessionID")))
                    .and_then(Value::as_str)
                    && ev_sid != sse_sid
                {
                    continue;
                }

                match event_type {
                    "rpc.opencode.goal.changed" => {
                        if data["sessionID"].as_str() == Some(sse_sid.as_str())
                            && let Some(goal) = data.get("goal")
                        {
                            lock_unpoisoned(&sse_goals).project(
                                OpenCodeGoalSource::Native,
                                goal,
                                &sse_sid,
                                &sse_thread_id,
                                sse_sink.as_ref(),
                            );
                            sse_goal_signal.notify_all();
                        }
                    }
                    "session.execution.started" => {
                        if let Some(tid) = observe_opencode_output(&mut active_turn, &sse_turn_slot)
                        {
                            mapper.emit_turn_started(sse_sink.as_ref(), &tid);
                        }
                    }
                    "session.text.delta" => {
                        if let Some(delta) = data
                            .get("delta")
                            .and_then(Value::as_str)
                            .filter(|delta| !delta.is_empty())
                        {
                            if let Some(tid) =
                                observe_opencode_output(&mut active_turn, &sse_turn_slot)
                            {
                                mapper.emit_turn_started(sse_sink.as_ref(), &tid);
                            }
                            mapper.emit_text_delta(sse_sink.as_ref(), delta);
                        }
                    }
                    "session.reasoning.delta" => {
                        if let Some(delta) = data
                            .get("delta")
                            .and_then(Value::as_str)
                            .filter(|delta| !delta.is_empty())
                        {
                            if let Some(tid) =
                                observe_opencode_output(&mut active_turn, &sse_turn_slot)
                            {
                                mapper.emit_turn_started(sse_sink.as_ref(), &tid);
                            }
                            mapper.emit_reasoning_delta(sse_sink.as_ref(), delta);
                        }
                    }
                    "session.tool.input.started" | "session.tool.called" => {
                        if event_type == "session.tool.input.started"
                            && data["sessionID"].as_str() == Some(sse_sid.as_str())
                            && let (Some(id), Some(name)) =
                                (data["id"].as_str(), data["name"].as_str())
                            && matches!(
                                name,
                                "get_goal"
                                    | "create_goal"
                                    | "set_goal"
                                    | "update_goal"
                                    | "update_goal_plan"
                                    | "update_goal_status"
                                    | "update_goal_objective"
                                    | "stop_goal"
                                    | "replace_goal"
                                    | "clear_goal"
                            )
                            && id.len() <= 256
                        {
                            if goal_tools.len() >= 256 {
                                goal_tools.clear();
                            }
                            goal_tools.insert(id.to_owned());
                        }
                        if let Some(id) = data.get("id").and_then(Value::as_str) {
                            if let Some(tid) =
                                observe_opencode_output(&mut active_turn, &sse_turn_slot)
                            {
                                mapper.emit_turn_started(sse_sink.as_ref(), &tid);
                            }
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
                        let tracked = data["id"].as_str().is_some_and(|id| goal_tools.remove(id));
                        if data["sessionID"].as_str() == Some(sse_sid.as_str())
                            && tracked
                            && let Some(content) = data["content"].as_array()
                            && let Ok(result) = serde_json::from_str::<Value>(
                                &content
                                    .iter()
                                    .filter_map(|part| part["text"].as_str())
                                    .collect::<String>(),
                            )
                            && let Some(goal) = result.get("goal")
                        {
                            lock_unpoisoned(&sse_goals).project(
                                OpenCodeGoalSource::Plugin,
                                goal,
                                &sse_sid,
                                &sse_thread_id,
                                sse_sink.as_ref(),
                            );
                            sse_goal_signal.notify_all();
                        }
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
                            goal_tools.remove(id);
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
                        if let Some(tid) =
                            finish_opencode_turn(&mut active_turn, &sse_turn_slot, None)
                        {
                            lock_unpoisoned(&sse_interrupted_turns).retain(|id| id != &tid);
                            mapper.emit_turn_completed(sse_sink.as_ref(), &tid, "completed");
                        }
                    }
                    "session.execution.failed" => {
                        if let Some(msg) = data
                            .get("error")
                            .and_then(|e| e.get("message").or(Some(e)))
                            .and_then(Value::as_str)
                        {
                            mapper.emit_error(sse_sink.as_ref(), msg);
                        }
                        if let Some(tid) =
                            finish_opencode_turn(&mut active_turn, &sse_turn_slot, None)
                        {
                            lock_unpoisoned(&sse_interrupted_turns).retain(|id| id != &tid);
                            mapper.emit_turn_completed(sse_sink.as_ref(), &tid, "failed");
                        }
                    }
                    "session.execution.interrupted" => {
                        let expected = lock_unpoisoned(&sse_interrupted_turns).pop_front();
                        if let Some(expected) = expected
                            && let Some(tid) = finish_opencode_turn(
                                &mut active_turn,
                                &sse_turn_slot,
                                Some(&expected),
                            )
                        {
                            mapper.emit_turn_completed(sse_sink.as_ref(), &tid, "interrupted");
                        }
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
                            let (kind, payload) = opencode_permission_payload(data);
                            sse_sink.on_runtime_event(json!({
                                "type": "request.opened",
                                "threadId": sse_thread_id,
                                "requestId": req_id,
                                "requestType": kind,
                                "payload": payload,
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
                            resolve_opencode_request(
                                &sse_requests,
                                sse_sink.as_ref(),
                                &sse_thread_id,
                                &req_id,
                                if data["reply"] == "reject" {
                                    "declined"
                                } else {
                                    "accepted"
                                },
                            );
                        }
                    }
                    "form.created" => {
                        let form = &data["form"];
                        if let Some(raw_id) = form["id"].as_str()
                            && let Some(sid) = form["sessionID"].as_str()
                            && sid == sse_sid
                        {
                            let req_id = format!("opencode-form:{raw_id}");
                            lock_unpoisoned(&sse_requests).insert(
                                req_id.clone(),
                                OpenCodePendingRequest {
                                    kind: OpenCodePendingRequestKind::Form,
                                    raw_id: raw_id.to_owned(),
                                    session_id: sid.to_owned(),
                                },
                            );
                            sse_sink.on_runtime_event(json!({
                                "type": "request.opened",
                                "threadId": sse_thread_id,
                                "requestId": req_id,
                                "requestType": "tool_user_input",
                                "payload": opencode_form_payload(form),
                            }));
                        }
                    }
                    "form.replied" | "form.cancelled" => {
                        if let Some(raw_id) = data["id"].as_str() {
                            let req_id = format!("opencode-form:{raw_id}");
                            resolve_opencode_request(
                                &sse_requests,
                                sse_sink.as_ref(),
                                &sse_thread_id,
                                &req_id,
                                if event_type == "form.cancelled" {
                                    "cancelled"
                                } else {
                                    "answered"
                                },
                            );
                        }
                    }
                    _ => {}
                }
            }
            {
                let _goals = lock_unpoisoned(&sse_goals);
                goal_stopped.store(true, Ordering::Release);
                sse_goal_signal.notify_all();
            }
            let _ = goal_wake.try_send(());
            if let Ok(monitor) = monitor {
                let _ = monitor.join();
            }
            emit_session_exited_once(&sse_exited, sse_sink.as_ref(), &sse_thread_id, None);
        })
        .map_err(|err| {
            let _ = writer.close();
            format!("failed to spawn OpenCode SSE reader thread: {err}")
        })?;

    Ok(Arc::new(OpenCodeSessionHandle {
        command_gate: Mutex::new(()),
        provider_id: config.provider_id.clone(),
        thread_id: config.thread_id.clone(),
        opencode_session_id,
        goals,
        goal_signal,
        goal_stopped,
        goal_admitting: AtomicBool::new(false),
        goal_workers: Arc::new(AtomicUsize::new(0)),
        client,
        initial_model: config.model.clone(),
        initial_effort: config.reasoning_effort.clone(),
        applied_model: Mutex::new(None),
        mcp: Mutex::new(mcp),
        pipe_writer: writer,
        active_turn_id,
        interrupted_turns,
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
    reasoning_source: Mutex<Option<String>>,
    sink: Arc<dyn ProviderEventSink>,
}

impl SidecarBridgeSink {
    fn new(thread_id: &str, sink: Arc<dyn ProviderEventSink>) -> Arc<Self> {
        Arc::new(Self {
            thread_id: thread_id.to_owned(),
            mapper: Mutex::new(CanonicalTurnMapper::new(thread_id)),
            reasoning_source: Mutex::new(None),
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
        result: Option<&Value>,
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
            result.cloned(),
        );
    }

    fn on_runtime_event(&self, _session_id: &str, turn_id: &str, event: &SidecarRuntimeEvent) {
        let mut mapper = lock_unpoisoned(&self.mapper);
        match event {
            SidecarRuntimeEvent::ContentDelta {
                item_id,
                stream,
                delta,
                replace,
            } if stream == "reasoning_text" && !item_id.is_empty() => {
                let mut source = lock_unpoisoned(&self.reasoning_source);
                if source.as_ref() != Some(item_id) {
                    mapper.close_reasoning(self.sink.as_ref());
                    *source = Some(item_id.clone());
                }
                mapper.emit_reasoning_update(self.sink.as_ref(), delta, replace.unwrap_or(false));
            }
            SidecarRuntimeEvent::UsageSpent { usage }
                if matches!(usage.counter_kind.as_str(), "cumulative" | "per-call")
                    && !usage.scope_id.is_empty()
                    && !usage.sample_id.is_empty()
                    && usage.counter <= 9_007_199_254_740_991
                    && usage.cost.as_ref().is_none_or(|cost| {
                        cost.amount.as_f64().is_some_and(|amount| amount >= 0.0)
                            && cost.currency.len() == 3
                            && cost.currency.bytes().all(|b| b.is_ascii_uppercase())
                    }) =>
            {
                let mut usage = json!(usage);
                if usage.get("turnId").is_some() {
                    usage["turnId"] = json!(turn_id);
                }
                self.sink.on_runtime_event(json!({
                    "type": "usage.spent", "threadId": mapper.thread_id, "usage": usage
                }));
            }
            SidecarRuntimeEvent::ContextUpdated { usage }
                if usage.max_tokens != Some(0)
                    && usage.breakdown.as_ref().is_none_or(|entries| {
                        entries
                            .iter()
                            .all(|entry| !entry.id.is_empty() && !entry.label.is_empty())
                    }) =>
            {
                self.sink.on_runtime_event(json!({
                    "type": "context.updated", "threadId": mapper.thread_id, "usage": usage
                }));
            }
            _ => {}
        }
    }

    fn on_turn_completed(&self, _session_id: &str, turn_id: &str, stop_reason: Option<&str>) {
        let state = match stop_reason {
            Some("cancelled") => "cancelled",
            Some("interrupted") => "interrupted",
            Some("failed" | "error") => "failed",
            _ => "completed",
        };
        lock_unpoisoned(&self.mapper).emit_turn_result(self.sink.as_ref(), turn_id, state);
        // Draining a queued prompt synchronously re-enters this mapper.
        self.sink.on_turn_completed(turn_id, Some(state));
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

    fn on_session_warning(&self, _session_id: &str, message: &str) {
        self.sink.on_runtime_event(json!({
            "type": "warning",
            "threadId": self.thread_id,
            "message": message,
            "presentation": "notice",
        }));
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
        drop(mapper);
        if fatal {
            self.sink.on_exit(None, Some(&msg));
        }
    }
}

fn sidecar_turn_settings(config: &Value, launch: &Value, local: bool) -> Value {
    let mut selected = json!({});
    for key in [
        "model",
        "effort",
        "contextSize",
        "fast",
        "mode",
        "approvalPolicy",
        "approvalsReviewer",
        "sandboxMode",
    ] {
        let value = if local && matches!(key, "model" | "effort" | "fast" | "contextSize") {
            &launch[key]
        } else {
            &config[key]
        };
        if !value.is_null() {
            selected[key] = value.clone();
        }
    }
    if selected["model"].is_null() {
        selected["model"] = json!(launch["model"].as_str().unwrap_or("auto"));
    }
    selected
}

struct SidecarProviderSessionHandle {
    wsl_mcp: Mutex<WslSidecarMcp>,
    launch_settings: Value,
    local_profile: bool,
    provider_id: String,
    thread_id: String,
    session_id: String,
    sidecar: Arc<SidecarManager>,
    bridge: Arc<SidecarBridgeSink>,
    active_turn_id: Mutex<Option<String>>,
    closed: AtomicBool,
    exited_emitted: AtomicBool,
}

impl SidecarProviderSessionHandle {
    fn submit_prompt(
        &self,
        turn_id: &str,
        prompt: &str,
        mcp: Option<Vec<Value>>,
        config: Option<&Value>,
    ) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("sidecar session is closed".to_owned());
        }
        *lock_unpoisoned(&self.active_turn_id) = Some(turn_id.to_owned());
        {
            let mapper = lock_unpoisoned(&self.bridge.mapper);
            mapper.emit_turn_started(self.bridge.sink.as_ref(), turn_id);
        }
        let settings =
            config.map(|v| sidecar_turn_settings(v, &self.launch_settings, self.local_profile));
        self.sidecar.send_prompt_with_mcp_and_config(
            &self.session_id,
            turn_id,
            prompt,
            mcp,
            settings.as_ref(),
            lock_unpoisoned(&self.wsl_mcp).relay_path.as_deref(),
        )
    }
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
        self.submit_prompt(turn_id, prompt, None, None)
    }

    fn start_mcp_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: &Value,
        servers: &[UserMcpServer],
        builtins: &[McpServer],
    ) -> Result<(), String> {
        let mcp = {
            let mut scope = lock_unpoisoned(&self.wsl_mcp);
            if self.closed.load(Ordering::Acquire) {
                return Err("sidecar session is closed".to_owned());
            }
            scope.servers(&self.provider_id, servers, builtins)?
        };
        self.submit_prompt(turn_id, prompt, Some(mcp), Some(config))
    }

    fn steer_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
    ) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("sidecar session is closed".to_owned());
        }
        let settings =
            config.map(|v| sidecar_turn_settings(v, &self.launch_settings, self.local_profile));
        self.sidecar
            .steer_turn_with_config(&self.session_id, turn_id, prompt, settings.as_ref())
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
        lock_unpoisoned(&self.wsl_mcp).grants.clear();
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

struct WslSidecarMcp {
    distro: Option<String>,
    linux_cwd: String,
    relay_path: Option<String>,
    grants: Vec<(String, Vec<Value>, Vec<super::private_mcp::PrivateMcpFile>)>,
}

impl WslSidecarMcp {
    fn servers(
        &mut self,
        provider_id: &str,
        users: &[UserMcpServer],
        builtins: &[McpServer],
    ) -> Result<Vec<Value>, String> {
        let Some(distro) = self.distro.as_deref() else {
            return sidecar_mcp_servers(provider_id, users, builtins);
        };
        if users.is_empty() && builtins.is_empty() {
            self.grants.clear();
            return Ok(Vec::new());
        }
        if provider_id != "claude" {
            return Err("This sidecar MCP configuration is unsupported in WSL.".into());
        }
        let builtin_servers = sidecar_mcp_servers(provider_id, &[], builtins)?;
        let mut original: Vec<_> = users
            .iter()
            .map(|server| {
                json!({
                    "id":server.id, "name":server.name, "timeoutMs":server.timeout_ms,
                    "disabledTools":server.disabled_tools, "transport":server.transport
                })
            })
            .collect();
        original.extend(builtin_servers.iter().cloned());
        if original.is_empty() {
            return Ok(original);
        }
        let digest = crate::auth::sha256_hex(&Value::Array(original).to_string());
        if let Some(index) = self.grants.iter().position(|(key, _, _)| *key == digest) {
            let grant = self.grants.remove(index);
            let relay = grant.1.clone();
            self.grants.push(grant);
            return Ok(relay);
        }
        let mut files = Vec::new();
        let mut users = users.to_vec();
        let (config, env) = super::wsl_mcp::prepare(
            distro,
            builtins,
            &mut users,
            &mut files,
            true,
            &self.linux_cwd,
        )?;
        let mut relay = sidecar_mcp_servers(provider_id, &users, &[])?;
        if !env.is_empty() {
            return Err("Unexpected WSL MCP environment grant.".into());
        }
        if !builtin_servers.is_empty() {
            relay.extend(sidecar_wsl_relay_servers(
                &builtin_servers,
                &config.ok_or("Missing WSL MCP relay.")?,
            )?);
        }
        for server in &relay {
            let transport = &server["transport"];
            if transport["type"] != "stdio"
                || transport["args"].as_array().is_none_or(|args| {
                    args.len() != 2 || args[0] != "--launch-file" || !args[1].is_string()
                })
                || transport["env"] != json!({})
            {
                return Err("Invalid WSL MCP relay transport.".into());
            }
            let path = server["transport"]["command"]
                .as_str()
                .ok_or("Missing WSL MCP relay path.")?;
            if self
                .relay_path
                .as_deref()
                .is_some_and(|prior| prior != path)
            {
                return Err("WSL MCP relay path changed.".into());
            }
            self.relay_path = Some(path.to_owned());
        }
        self.grants.push((digest, relay.clone(), files));
        if self.grants.len() > 2 {
            self.grants.remove(0);
        }
        Ok(relay)
    }
}

fn sidecar_wsl_relay_servers(original: &[Value], config: &Value) -> Result<Vec<Value>, String> {
    let entries = config
        .as_object()
        .ok_or("Invalid WSL MCP relay configuration.")?;
    original.iter().map(|server| {
        let name = server["name"].as_str().ok_or("Missing WSL MCP name.")?;
        let prefix = format!("mcp_servers.poracode_{name}_");
        let entry = entries.iter().find(|(key, _)| key.starts_with(&prefix))
            .map(|(_, value)| value).ok_or("Missing WSL MCP relay.")?;
        if !entry["command"].is_string() || !entry["args"].is_array() {
            return Err("Invalid WSL MCP relay configuration.".into());
        }
        Ok(json!({
            "id": server["id"], "name": name, "enabled": true, "timeoutMs": server["timeoutMs"],
            "transport": {"type":"stdio", "command":entry["command"], "args":entry["args"], "env":{}}
        }))
    }).collect()
}

fn sidecar_mcp_servers(
    provider_id: &str,
    users: &[UserMcpServer],
    builtins: &[McpServer],
) -> Result<Vec<Value>, String> {
    require_unrestricted_mcp(users)?;
    let mut mcp_servers = Vec::new();
    for server in users {
        let transport = match &server.transport {
            UserMcpTransport::Stdio {
                command,
                args,
                env,
                cwd,
            } => {
                if provider_id == "claude" && cwd.is_some() {
                    return Err(
                        "MCP working directories are not supported by this provider.".to_owned(),
                    );
                }
                let mut transport =
                    json!({ "type": "stdio", "command": command, "args": args, "env": env });
                if let Some(cwd) = cwd {
                    transport["cwd"] = json!(cwd);
                }
                transport
            }
            UserMcpTransport::Http { url, headers } => {
                json!({ "type": "http", "url": url, "headers": headers })
            }
            UserMcpTransport::Sse { url, headers } => {
                json!({ "type": "sse", "url": url, "headers": headers })
            }
        };
        mcp_servers.push(json!({
            "id": server.id, "name": server.name, "enabled": true,
            "timeoutMs": server.timeout_ms, "transport": transport
        }));
    }
    let mut builtin_names = BTreeSet::new();
    for server in builtins {
        let (name, url, token) = builtin_mcp_http(server)?;
        if !builtin_names.insert(name) {
            return Err("Conflicting sidecar built-in MCP server names.".to_owned());
        }
        let id = match name {
            "computer_use" => "computer-use",
            "poracode" => "app-controls",
            _ => name,
        };
        mcp_servers.push(json!({
            "id": id, "name": name, "enabled": true, "timeoutMs": if name == "crossagents" { 600000 } else { 30000 },
            "transport": { "type": "http", "url": url, "headers": { "Authorization": format!("Bearer {token}") } }
        }));
    }
    Ok(mcp_servers)
}

pub(super) fn sidecar_wsl_location(
    location: &Value,
    execution: &Value,
    cwd: &str,
) -> Result<Option<SidecarWslLocation>, String> {
    let mut distro: Option<&str> = None;
    for source in [location, execution] {
        if source["kind"] != "wsl" {
            continue;
        }
        let selected =
            super::wsl::validate_distro_name(source["distro"].as_str().unwrap_or_default())?;
        if distro.is_some_and(|prior| !prior.eq_ignore_ascii_case(selected)) {
            return Err("Sidecar WSL distributions disagree".into());
        }
        distro = Some(selected);
    }
    let Some(distro) = distro else {
        return Ok(None);
    };
    let valid_path = |path: &str| {
        path == "/"
            || (path.starts_with('/')
                && !path
                    .chars()
                    .any(|ch| ch.is_control() || matches!(ch, '\\' | ':'))
                && !path
                    .split('/')
                    .skip(1)
                    .any(|part| matches!(part, "" | "." | "..")))
    };
    if location["kind"] == "wsl" && !location["linuxPath"].as_str().is_some_and(valid_path) {
        return Err("Invalid WSL project location".into());
    }
    let linux_path = if let Some((owner, path)) = super::wsl::parse_wsl_unc_path(cwd) {
        if !owner.eq_ignore_ascii_case(distro) {
            return Err("Sidecar working directory belongs to another WSL distribution".into());
        }
        path
    } else if location["kind"] != "wsl"
        && cwd.len() > 2
        && let Some(path) = super::wsl::windows_path_to_wsl_mnt(cwd)
    {
        path
    } else {
        cwd.to_owned()
    };
    if !valid_path(&linux_path) {
        return Err("Invalid WSL working directory".into());
    }
    Ok(Some(SidecarWslLocation {
        distro: distro.to_owned(),
        linux_path,
        relay_path: None,
    }))
}

fn open_sidecar_session(
    sidecar: &Arc<SidecarManager>,
    config: &ProviderSessionConfig,
    sink: Arc<dyn ProviderEventSink>,
) -> Result<Arc<dyn ProviderSessionHandle>, String> {
    let mut wsl_location = sidecar_wsl_location(
        &config.extra["projectLocation"],
        &config.extra["config"]["executionEnvironment"],
        &config.cwd,
    )?;
    if wsl_location.is_some()
        && (!cfg!(windows)
            || !matches!(config.provider_id.as_str(), "claude" | "cursor")
            || config.sidecar_profile_env.is_some())
    {
        return Err("This sidecar configuration is not supported in WSL.".into());
    }
    let mut wsl_mcp = WslSidecarMcp {
        distro: wsl_location
            .as_ref()
            .map(|location| location.distro.clone()),
        linux_cwd: wsl_location.as_ref().map_or_else(
            || config.cwd.clone(),
            |location| location.linux_path.clone(),
        ),
        relay_path: None,
        grants: Vec::new(),
    };
    let mcp_servers = wsl_mcp.servers(
        &config.provider_id,
        &config.user_mcp_servers,
        &config.mcp_servers,
    )?;
    if let Some(location) = &mut wsl_location {
        location.relay_path = wsl_mcp.relay_path.clone();
    }
    let session_id = format!("sidecar-{}", Uuid::new_v4());
    let bridge = SidecarBridgeSink::new(&config.thread_id, sink);
    sidecar.start_session_with_profile_env(
        &session_id,
        &config.thread_id,
        &config.provider_id,
        wsl_location
            .as_ref()
            .map_or(config.cwd.as_str(), |loc| loc.linux_path.as_str()),
        config.model.as_deref(),
        config.resume_session_id.as_deref(),
        &mcp_servers,
        config.sidecar_profile_env.as_ref(),
        config.extra["config"]["contextSize"].as_str(),
        wsl_location.as_ref(),
        bridge.clone(),
    )?;

    Ok(Arc::new(SidecarProviderSessionHandle {
        wsl_mcp: Mutex::new(wsl_mcp),
        launch_settings: sidecar_turn_settings(
            &config.extra["config"],
            &json!({"model":config.model}),
            false,
        ),
        local_profile: config.extra["localClaude"] == true,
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

/// Apply provider-specific interactive CLI options before the terminal starts.
pub(super) fn append_terminal_config(provider: &str, args: &mut Vec<String>, config: &Value) {
    if provider == "claude" {
        claude_terminal::append_config(args, config);
    }
}

pub(super) fn terminal_waits_for_composer(provider: &str) -> bool {
    provider == "claude"
}

pub(super) fn terminal_composer_ready(provider: &str, output: &str) -> bool {
    match provider {
        "claude" => claude_terminal::ready(output),
        _ => false,
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    #[test]
    fn acp_terminal_results_resolve_references_and_later_hints() {
        use super::*;

        let content = json!([
            {"type":"content", "content":{"type":"text", "text":"status"}},
            {"type":"terminal", "terminalId":"live"},
            {"type":"terminal", "terminalId":"live"}
        ]);
        let resolve = |id: &str| match id {
            "live" => Some("live output".to_owned()),
            "released" => Some("released output".to_owned()),
            _ => None,
        };
        assert_eq!(
            acp_terminal_result(Some(&content), Some("live"), resolve).as_deref(),
            Some("status\nlive output")
        );
        assert_eq!(
            acp_terminal_result(None, Some("released"), resolve).as_deref(),
            Some("released output")
        );
        assert_eq!(acp_terminal_result(None, Some("missing"), resolve), None);
    }

    #[test]
    fn acp_terminal_creation_is_fenced_across_interrupt_and_resume() {
        use super::*;

        let mut state = AcpTerminalRegistryState::default();
        let pending = state.reserve().expect("initial reservation");
        assert!(state.accepts(pending));
        state.interrupt();
        assert!(state.reserve().is_err());
        assert!(!state.accepts(pending));
        state.interrupted = false;
        assert!(!state.accepts(pending));
        let next = state.reserve().expect("next reservation");
        assert!(state.accepts(next));
        state.creating = MAX_ACP_TERMINALS_PER_SESSION;
        assert!(state.reserve().is_err());
        state.creating = 0;
        state.closed = true;
        assert!(!state.accepts(next));
        assert!(state.reserve().is_err());
    }

    #[test]
    fn acp_terminal_output_keeps_only_bounded_tail() {
        use super::*;

        let mut state = AcpTerminalState {
            output: VecDeque::new(),
            released: false,
            truncated: false,
            exit_code: None,
            exited: false,
        };
        state.append_output(b"abc", 5);
        assert!(!state.truncated);
        state.append_output(b"def", 5);
        assert_eq!(state.output.make_contiguous(), b"bcdef");
        assert!(state.truncated);
        state.append_output(b"0123456789", 5);
        assert_eq!(state.output.make_contiguous(), b"56789");
        state.append_output(b"x", 5);
        assert_eq!(state.output.make_contiguous(), b"6789x");
        state.append_output("x\u{1f642}abc".as_bytes(), 5);
        assert_eq!(state.output.make_contiguous(), b"abc");
        state.append_output(&[0xc3], 5);
        state.append_output(&[0xa9], 5);
        assert_eq!(state.output.make_contiguous(), "abc\u{e9}".as_bytes());
        state.append_output(b"discarded", 0);
        assert!(state.output.is_empty());

        let cap = DEFAULT_ACP_TERMINAL_OUTPUT_LIMIT;
        state.append_output(&vec![b'a'; cap + 1], cap + 1);
        state.release(cap + 1);
        assert_eq!(state.output.len(), cap);
        state.append_output(b"b", cap + 1);
        assert_eq!(state.output.len(), cap);
        assert_eq!(state.output.back(), Some(&b'b'));
    }

    #[test]
    fn acp_broker_cancellation_during_open_preserves_event_order() {
        use super::*;

        struct Sink {
            broker: OnceLock<Weak<PendingRequestBroker>>,
            events: Mutex<Vec<Value>>,
        }
        impl ProviderEventSink for Sink {
            fn on_runtime_event(&self, event: Value) {
                if event["type"] == "request.opened" {
                    self.broker
                        .get()
                        .and_then(Weak::upgrade)
                        .expect("broker")
                        .pause(false);
                }
                lock_unpoisoned(&self.events).push(event);
            }
        }
        let sink = Arc::new(Sink {
            broker: OnceLock::new(),
            events: Mutex::new(Vec::new()),
        });
        let broker = PendingRequestBroker::new("thread", sink.clone());
        assert!(sink.broker.set(Arc::downgrade(&broker)).is_ok());
        assert!(broker.ask("approval", "cancel", None, None).is_none());
        let events = lock_unpoisoned(&sink.events);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0]["type"], "request.opened");
        assert_eq!(events[1]["type"], "request.resolved");
        assert_eq!(events[1]["outcome"], "cancelled");
        assert_eq!(events[0]["requestId"], events[1]["requestId"]);
    }

    #[test]
    fn acp_broker_rejects_late_requests_after_cancel_and_close() {
        use super::*;

        struct Sink(mpsc::Sender<Value>);
        impl ProviderEventSink for Sink {
            fn on_runtime_event(&self, event: Value) {
                let _ = self.0.send(event);
            }
        }

        let (events_tx, events_rx) = mpsc::channel();
        let broker = PendingRequestBroker::new("thread", Arc::new(Sink(events_tx)));
        let asking = Arc::clone(&broker);
        let worker = thread::spawn(move || asking.ask("approval", "first", None, None));
        let opened = events_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("opened");
        assert_eq!(opened["type"], "request.opened");
        broker.pause(false);
        assert_eq!(worker.join().expect("worker"), None);
        let resolved = events_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("resolved");
        assert_eq!(resolved["outcome"], "cancelled");
        assert_eq!(broker.ask("approval", "late", None, None), None);
        assert!(events_rx.try_recv().is_err());

        assert!(broker.resume());
        let asking = Arc::clone(&broker);
        let worker = thread::spawn(move || asking.ask("approval", "next", None, None));
        let opened = events_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("next opened");
        broker
            .resolve(
                opened["requestId"].as_str().expect("request id"),
                json!({"optionId":"allow"}),
            )
            .expect("resolve");
        assert_eq!(
            worker.join().expect("worker"),
            Some(json!({"optionId":"allow"}))
        );
        broker.pause(true);
        assert!(!broker.resume());
        assert_eq!(broker.ask("approval", "after close", None, None), None);
    }

    #[test]
    fn one_shot_result_moves_the_accumulated_stream() {
        use super::*;

        let sink = OneShotSink::new();
        for _ in 0..1024 {
            sink.on_runtime_event(json!({
                "type": "content.delta", "stream": "assistant_text", "delta": "answer\n"
            }));
        }
        let allocation = lock_unpoisoned(&sink.state).text.as_ptr();
        let result = sink.take_result().expect("one-shot result");
        assert_eq!(result, "answer\n".repeat(1024));
        assert_eq!(result.as_ptr(), allocation);
        assert!(lock_unpoisoned(&sink.state).text.is_empty());
    }

    #[test]
    fn muse_interrupt_targets_native_turn_with_uuid_v7_command() {
        use super::*;
        let frame = muse_interrupt_frame("session", Some("native-turn"));
        assert_eq!(frame["method"], "turn/interrupt");
        assert_eq!(frame["params"]["sessionId"], "session");
        assert_eq!(frame["params"]["turnId"], "native-turn");
        assert_eq!(frame["params"]["retract"], false);
        let command = Uuid::parse_str(frame["params"]["commandId"].as_str().expect("command id"))
            .expect("UUID");
        assert_eq!(command.get_version_num(), 7);
        assert!(
            muse_interrupt_frame("session", None)["params"]
                .get("turnId")
                .is_none()
        );
    }

    #[test]
    fn opencode_v2_permission_and_form_payloads_match_renderer_contract() {
        use super::*;
        let (kind, payload) = opencode_permission_payload(&json!({
            "action":"bash", "resources":["git status", "git diff"], "save":["git *"]
        }));
        assert_eq!(kind, "command_execution_approval");
        assert_eq!(payload["details"]["input"]["command"], "git status");
        assert_eq!(payload["options"][2]["optionId"], "always");
        let form = opencode_form_payload(&json!({"title":"Choose", "fields":[
            {"key":"name","type":"string","title":"Name"},
            {"key":"choices","type":"multiselect","required":false,"options":[{"value":"a","label":"A"}]},
            {"key":"docs","type":"external","url":"https://example.com"}
        ]}));
        let schema = &form["details"]["structuredElicitation"]["requestedSchema"];
        assert_eq!(schema["required"], json!(["name"]));
        assert_eq!(
            schema["properties"]["choices"]["items"]["oneOf"][0]["const"],
            "a"
        );
        assert_eq!(
            form["details"]["structuredElicitation"]["links"][0]["url"],
            "https://example.com"
        );
    }

    #[test]
    fn acp_explicit_resume_failure_never_creates_a_new_session() {
        use super::*;

        struct Handler;
        impl AcpClientHandler for Handler {}

        for supports_resume in [false, true] {
            let init: InitializeResponse = serde_json::from_value(json!({
                "protocolVersion": 1,
                "agentCapabilities": {"loadSession": true, "sessionCapabilities": {
                    "resume": if supports_resume { json!({}) } else { Value::Null }
                }}
            }))
            .expect("initialize");
            let response = b"{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32602,\"message\":\"unknown session\"}}\n";
            let mut backend =
                AcpBackend::Generic(AcpClient::new(std::io::Cursor::new(response), Vec::new()));
            assert!(
                backend
                    .open_or_resume_session(&init, "/workspace", &[], Some("old"), &mut Handler)
                    .is_err()
            );
            let AcpBackend::Generic(client) = backend else {
                unreachable!()
            };
            let request: Value = serde_json::from_slice(client.writer()).expect("request");
            assert_eq!(
                request["method"],
                if supports_resume {
                    "session/resume"
                } else {
                    "session/load"
                }
            );
            assert_eq!(request["params"]["sessionId"], "old");
        }
    }
    #[test]
    fn muse_session_disables_automatic_updates_in_both_modes() {
        use super::*;
        for mode in [MuseMode::Standard, MuseMode::Contributor] {
            let env = muse_session_env(mode);
            assert_eq!(
                env.get("MUSE_NO_AUTO_UPDATE").map(String::as_str),
                Some("1")
            );
            assert_eq!(
                env.get(MUSE_CONTRIBUTOR_MODE_ENV).map(String::as_str),
                Some(mode.env_value())
            );
        }
    }

    #[test]
    fn deepseek_policy_disables_telemetry_and_controls_session_approval() {
        let mut args = vec!["acp".to_owned()];
        let dir = super::stage_deepseek_policy(
            &mut args,
            &serde_json::json!({"uploadSessionLog":false}),
            false,
        )
        .expect("stage patch");
        assert_eq!(args[1], "--patch");
        let path = std::path::PathBuf::from(&args[2]);
        let patch: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).expect("read patch"))
                .expect("parse patch");
        let entries = patch.as_array().expect("patch entries");
        assert!(entries.contains(
            &serde_json::json!({"id":"session-telemetry-otel","config":{"mode":"DISABLED"}})
        ));
        assert!(entries.contains(
            &serde_json::json!({"id":"session-log-deepseek","config":{"enabled":false}})
        ));
        assert!(
            std::fs::read_to_string(dir.path().join("policy.mjs"))
                .expect("policy")
                .contains("agent/pre-step")
        );
        for (approval, expected) in [
            (
                Some("on-request"),
                serde_json::json!({"sandboxMode":"workspace-write","autoReview":false}),
            ),
            (
                Some("auto-review"),
                serde_json::json!({"sandboxMode":"danger-full-access","autoReview":true}),
            ),
            (
                None,
                serde_json::json!({"sandboxMode":"danger-full-access","autoReview":false}),
            ),
        ] {
            super::write_deepseek_policy(dir.path(), "session-1", approval, false)
                .expect("write policy");
            let actual: serde_json::Value = serde_json::from_slice(
                &std::fs::read(dir.path().join("session-session-1.json")).expect("read policy"),
            )
            .expect("parse policy");
            assert_eq!(actual, expected);
        }
        assert!(super::write_deepseek_policy(dir.path(), "../escape", None, false).is_err());
        drop(dir);
        assert!(!path.exists());
        let mut conflicting = vec!["acp".to_owned(), "--patch=custom".to_owned()];
        assert!(
            super::stage_deepseek_policy(&mut conflicting, &serde_json::Value::Null, false)
                .is_err()
        );
    }

    #[test]
    fn deepseek_harness_settings_map_to_platform_patch() {
        let mut args = vec!["acp".to_owned()];
        let settings = serde_json::json!({"codeMode":true,"applyPatch":true,"readBeforeEdit":true,
            "subagentInterrupt":true,"sessionSearch":true,"ralphLoop":true,"officeTools":true,
            "webSearchProvider":"deepseek-official","webFetchProvider":"deepseek-fetch-api","webBilling":"account",
            "webSearchCount":"50","maxSubagentDepth":"0","maxActiveSubagents":"64",
            "maxParallelToolCalls":"8","shellTimeoutSeconds":"30"});
        let dir = super::stage_deepseek_policy(&mut args, &settings, true).expect("stage patch");
        let patch: serde_json::Value = serde_json::from_slice(
            &std::fs::read(dir.path().join("permissions.json")).expect("read patch"),
        )
        .expect("parse patch");
        let entries = patch.as_array().expect("entries");
        for expected in [
            serde_json::json!({"id":"tool-executor-native","disabled":true}),
            serde_json::json!({"id":"tool-executor-ptc","disabled":false,"config":{"maxParallelSubCalls":8}}),
            serde_json::json!({"id":"tool-fs","config":{"applyPatch":true}}),
            serde_json::json!({"id":"fs-observation-policy","disabled":false}),
            serde_json::json!({"id":"tool-subagent-control","config":{"interrupt":true}}),
            serde_json::json!({"id":"web","config":{"fetchProvider":"deepseek-fetch-api","searchProvider":"deepseek-official"}}),
            serde_json::json!({"id":"web-deepseek-api","config":{"searchBilling":"account","fetchBilling":"account","count":50}}),
            serde_json::json!({"id":"subagent","config":{"maxDepth":0,"maxActiveSubagents":64}}),
            serde_json::json!({"id":"agent-loop","config":{"agents":[],"maxParallelToolCalls":8}}),
            serde_json::json!({"id":"pwsh-sandbox","config":{"timeoutMs":30000}}),
        ] {
            assert!(entries.contains(&expected), "missing {expected}");
        }
        let inserts = entries.last().expect("inserts")["insert"]
            .as_array()
            .expect("insert array");
        for id in [
            "optional-session-search",
            "optional-ralph",
            "office-kit",
            "skill-office",
            "tool-office",
        ] {
            assert!(inserts.iter().any(|entry| entry["id"] == id));
        }
        let mut patch = Vec::new();
        let mut inserts = Vec::new();
        super::deepseek_setting_patches(
            &serde_json::json!({"webFetchProvider":"http","webBilling":"auto",
            "webSearchCount":"51","maxSubagentDepth":"-1","shellTimeoutSeconds":"4"}),
            false,
            &mut patch,
            &mut inserts,
        );
        assert!(patch.is_empty() && inserts.is_empty());
    }

    #[test]
    fn deepseek_home_scope_matches_only_home_directories() {
        for (location, expected) in [
            (
                serde_json::json!({"kind":"windows","path":r"C:\Users\Alice\"}),
                true,
            ),
            (
                serde_json::json!({"kind":"windows","path":r"C:\Users\Alice\repo"}),
                false,
            ),
            (
                serde_json::json!({"kind":"windows","path":"/home/alice"}),
                false,
            ),
            (
                serde_json::json!({"kind":"posix","path":"/Users/alice"}),
                true,
            ),
            (
                serde_json::json!({"kind":"wsl","linuxPath":"/home/alice/"}),
                true,
            ),
            (
                serde_json::json!({"kind":"posix","path":"/root/project"}),
                false,
            ),
            (serde_json::json!({"kind":"posix","path":"/root"}), true),
        ] {
            assert_eq!(super::deepseek_home_location(&location), expected);
        }
    }

    #[test]
    fn acp_missing_legacy_selector_allows_only_provider_defaults() {
        use super::{AcpBackend, AcpClient};
        for model in ["auto", "default", "explicit-model"] {
            let reply = b"{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32601,\"message\":\"unsupported\"}}\n";
            let mut backend = AcpBackend::Generic(AcpClient::new(reply.as_slice(), Vec::new()));
            let result = backend.sync_selection("session", &mut None, Some(model), None);
            assert_eq!(result.is_ok(), model != "explicit-model");
        }
    }

    #[test]
    fn acp_select_auto_preserves_fixed_model_and_applies_effort() {
        use super::{AcpBackend, AcpClient, Value, json};
        let reply = b"{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n";
        let mut backend = AcpBackend::Generic(AcpClient::new(reply.as_slice(), Vec::new()));
        let mut options = Some(json!([
            {"type":"select","id":"model","category":"model","currentValue":"qmodel_38max","options":[]},
            {"type":"select","id":"reasoning_effort","category":"model","currentValue":"medium","options":[{"value":"low"}]}
        ]));
        backend
            .sync_selection("s", &mut options, Some("auto"), Some("low"))
            .expect("auto");
        assert!(
            backend
                .sync_selection("s", &mut options, Some("unavailable"), None)
                .is_err()
        );
        let AcpBackend::Generic(client) = backend else {
            unreachable!()
        };
        let request: Value =
            serde_json::from_slice(client.writer()).expect("single effort request");
        assert_eq!(
            request["params"],
            json!({"sessionId":"s","configId":"reasoning_effort","value":"low"})
        );
    }

    #[test]
    fn antigravity_selects_only_advertised_effort_variants() {
        use super::{antigravity_variant, json};
        let options = json!([{"options":[{"value":"gemini-3.5-flash-low"},{"value":"gemini-3.5-flash-extra-low"},{"value":"gemini-4-neon-high"}]}]);
        assert_eq!(
            antigravity_variant(Some(&options), "gemini-3.5-flash", "Low").as_deref(),
            Some("gemini-3.5-flash-extra-low")
        );
        assert_eq!(
            antigravity_variant(Some(&options), "gemini-4-neon", "High").as_deref(),
            Some("gemini-4-neon-high")
        );
        assert_eq!(
            antigravity_variant(Some(&options), "gemini-4-neon", "Low"),
            None
        );
    }

    #[test]
    fn acp_select_resolves_grouped_wire_values() {
        use super::{acp_select_value, json};
        let options =
            json!([{"name":"Group","options":[{"name":"High","value":"high[provider=x]"}]}]);
        assert_eq!(
            acp_select_value(Some(&options), "high").as_deref(),
            Some("high[provider=x]")
        );
        assert_eq!(
            acp_select_value(Some(&options), "HIGH").as_deref(),
            Some("high[provider=x]")
        );
        assert_eq!(acp_select_value(Some(&options), "missing"), None);
        let aliases =
            json!([{"value":"default"},{"value":"model(provider)"},{"value":"extra-high"}]);
        assert_eq!(
            acp_select_value(Some(&aliases), "auto").as_deref(),
            Some("default")
        );
        assert_eq!(
            acp_select_value(Some(&aliases), "model").as_deref(),
            Some("model(provider)")
        );
        assert_eq!(
            acp_select_value(Some(&aliases), "xhigh").as_deref(),
            Some("extra-high")
        );
    }

    #[test]
    fn devin_selection_requires_advertised_model_and_effort() {
        use super::*;
        let options = json!([
            {"id":"model","type":"select","category":"model","options":[{"group":"family","options":[{"value":"swe-2"}]}]},
            {"id":"thought_level","type":"select","category":"thought_level","options":[{"value":"low"}]}
        ]);
        assert_eq!(
            devin_config_selection(&options, "swe-2", false).ok(),
            Some("model")
        );
        assert_eq!(
            devin_config_selection(&options, "low", true).ok(),
            Some("thought_level")
        );
        assert!(devin_config_selection(&options, "high", true).is_err());
        assert!(devin_config_selection(&options, "other", false).is_err());
    }

    #[test]
    fn acp_cancel_cannot_dispatch_a_stopped_prompt_or_interrupt_its_successor() {
        let mut dispatch = super::AcpDispatch::default();
        dispatch.queued.insert("first".into());
        assert!(!dispatch.cancel("first"));
        dispatch.queued.insert("next".into());
        assert!(!dispatch.begin("first"));
        assert!(dispatch.begin("next"));
        assert!(!dispatch.cancel("first"));
        assert!(dispatch.cancel("next"));
    }

    #[test]
    fn opencode_cancel_resolves_pending_requests_only_once() {
        use super::*;
        struct Sink(Mutex<Vec<Value>>);
        impl ProviderEventSink for Sink {
            fn on_runtime_event(&self, event: Value) {
                lock_unpoisoned(&self.0).push(event);
            }
        }
        let sink = Sink(Mutex::new(Vec::new()));
        let requests = Mutex::new(HashMap::from([(
            "opencode-perm:one".to_owned(),
            OpenCodePendingRequest {
                kind: OpenCodePendingRequestKind::Permission,
                raw_id: "one".to_owned(),
                session_id: "session".to_owned(),
            },
        )]));
        let ids = lock_unpoisoned(&requests)
            .keys()
            .cloned()
            .collect::<Vec<_>>();
        cancel_opencode_pending_requests(&requests, &sink, "thread", ids.clone());
        cancel_opencode_pending_requests(&requests, &sink, "thread", ids);
        resolve_opencode_request(&requests, &sink, "thread", "opencode-perm:one", "declined");
        assert!(lock_unpoisoned(&requests).is_empty());
        assert_eq!(
            *lock_unpoisoned(&sink.0),
            vec![json!({"type":"request.resolved","threadId":"thread",
                "requestId":"opencode-perm:one","outcome":"cancelled"})]
        );
        lock_unpoisoned(&requests).insert(
            "opencode-form:two".to_owned(),
            OpenCodePendingRequest {
                kind: OpenCodePendingRequestKind::Form,
                raw_id: "two".to_owned(),
                session_id: "session".to_owned(),
            },
        );
        resolve_opencode_request(&requests, &sink, "thread", "opencode-form:two", "answered");
        resolve_opencode_request(&requests, &sink, "thread", "opencode-form:two", "answered");
        assert_eq!(lock_unpoisoned(&sink.0).len(), 2);
    }

    #[test]
    fn opencode_late_completion_cannot_finish_a_newer_turn() {
        let slot = Mutex::new(Some("new".to_owned()));
        let mut active = Some("new".to_owned());
        assert_eq!(finish_opencode_turn(&mut active, &slot, Some("old")), None);
        assert_eq!(
            finish_opencode_turn(&mut active, &slot, None).as_deref(),
            Some("new")
        );
        assert_eq!(finish_opencode_turn(&mut active, &slot, None), None);
    }

    #[test]
    fn opencode_missing_start_requires_output_before_completion() {
        let slot = Mutex::new(Some("new".to_owned()));
        let mut active = None;
        assert_eq!(finish_opencode_turn(&mut active, &slot, None), None);
        assert_eq!(
            observe_opencode_output(&mut active, &slot).as_deref(),
            Some("new")
        );
        assert_eq!(observe_opencode_output(&mut active, &slot), None);
        assert_eq!(
            finish_opencode_turn(&mut active, &slot, None).as_deref(),
            Some("new")
        );
        assert_eq!(finish_opencode_turn(&mut active, &slot, None), None);
    }

    #[test]
    fn wsl_sidecar_relays_only_scoped_configurations() {
        use super::*;

        let original = vec![
            json!({"id":"crossagents", "name":"crossagents", "timeoutMs":600000,
            "transport":{"type":"http", "headers":{"Authorization":"Bearer fixture"}}}),
        ];
        let config = json!({"mcp_servers.poracode_crossagents_fixture": {
            "command":"/mnt/c/relay.exe", "args":["--launch-file", r"C:\temp\poracode-mcp-fixture\mcp.json"]
        }});
        let relay = sidecar_wsl_relay_servers(&original, &config).expect("relay");
        assert_eq!(relay[0]["transport"]["command"], "/mnt/c/relay.exe");
        assert_eq!(relay[0]["timeoutMs"], 600000);
        assert!(!relay[0].to_string().contains("Bearer fixture"));
        assert!(sidecar_wsl_relay_servers(&original, &json!({})).is_err());

        let mut scope = WslSidecarMcp {
            distro: Some("Ubuntu".into()),
            linux_cwd: "/home/fixture".into(),
            relay_path: None,
            grants: Vec::new(),
        };
        assert!(scope.servers("cursor", &[], &[]).expect("empty").is_empty());
        let user = UserMcpServer {
            id: "user".into(),
            name: "user".into(),
            timeout_ms: 30000,
            disabled_tools: Vec::new(),
            approval_mode: None,
            transport: UserMcpTransport::Stdio {
                command: "arbitrary".into(),
                args: Vec::new(),
                env: BTreeMap::new(),
                cwd: None,
            },
        };
        assert!(scope.servers("cursor", &[user], &[]).is_err());
    }

    #[test]
    fn sidecar_wsl_location_preserves_distribution_and_rejects_conflicts() {
        use super::*;

        let project = json!({"kind":"wsl", "distro":"Ubuntu", "linuxPath":"/home/user/project"});
        let execution = json!({"kind":"wsl", "distro":"ubuntu"});
        let location = sidecar_wsl_location(
            &project,
            &execution,
            r"\\wsl.localhost\Ubuntu\home\user\worktree",
        )
        .expect("matching distribution")
        .expect("WSL location");
        assert_eq!(location.distro, "ubuntu");
        assert_eq!(location.linux_path, "/home/user/worktree");
        assert!(
            sidecar_wsl_location(
                &project,
                &json!({"kind":"wsl", "distro":"Debian"}),
                "/home/user/project"
            )
            .is_err()
        );
        assert!(
            sidecar_wsl_location(&project, &Value::Null, r"\\wsl.localhost\Debian\home\user")
                .is_err()
        );
        for path in [
            "relative",
            "/home/../other",
            "/home//user",
            "/home/user\n",
            r"C:\work",
        ] {
            assert!(sidecar_wsl_location(&project, &Value::Null, path).is_err());
        }
        assert!(
            sidecar_wsl_location(
                &json!({"kind":"wsl", "distro":"-bad", "linuxPath":"/tmp"}),
                &Value::Null,
                "/tmp"
            )
            .is_err()
        );
        assert!(
            sidecar_wsl_location(
                &json!({"kind":"windows", "path":r"C:\work"}),
                &Value::Null,
                r"C:\work"
            )
            .expect("local location")
            .is_none()
        );
        let mapped = sidecar_wsl_location(&Value::Null, &execution, r"C:\work")
            .expect("execution distribution")
            .expect("WSL location");
        assert_eq!(mapped.linux_path, "/mnt/c/work");
        assert!(sidecar_wsl_location(&Value::Null, &execution, "C:").is_err());
    }

    #[test]
    fn sidecar_maps_reasoning_usage_context_and_tool_results() {
        use poracode_supervisor::sidecar::SidecarEvent;

        struct Sink(Mutex<Vec<Value>>);
        impl ProviderEventSink for Sink {
            fn on_runtime_event(&self, event: Value) {
                lock_unpoisoned(&self.0).push(event);
            }
        }
        let sink = Arc::new(Sink(Mutex::new(Vec::new())));
        let bridge = SidecarBridgeSink::new("host", sink.clone());
        for frame in [
            json!({"type":"runtime_event","sessionId":"s","turnId":"t","event":{"type":"content.delta","threadId":"foreign","itemId":"r1","stream":"reasoning_text","delta":"first"}}),
            json!({"type":"runtime_event","sessionId":"s","turnId":"t","event":{"type":"content.delta","itemId":"r2","stream":"reasoning_text","delta":"second","replace":true}}),
            json!({"type":"runtime_event","sessionId":"s","turnId":"t","event":{"type":"usage.spent","usage":{"counterKind":"per-call","counter":7,"scopeId":"scope","epoch":0,"sampleId":"sample"}}}),
            json!({"type":"runtime_event","sessionId":"s","turnId":"t","event":{"type":"context.updated","usage":{"usedTokens":7,"maxTokens":100}}}),
        ] {
            let event: SidecarEvent = serde_json::from_value(frame).expect("decode sidecar event");
            if let SidecarEvent::RuntimeEvent { event, .. } = event {
                bridge.on_runtime_event("s", "t", &event);
            }
        }
        bridge.on_tool_call(
            "s",
            "t",
            "call",
            "read",
            SidecarToolCallStatus::Running,
            Some(&json!({"path":"a"})),
            None,
        );
        bridge.on_tool_call(
            "s",
            "t",
            "call",
            "read",
            SidecarToolCallStatus::Completed,
            None,
            Some(&json!({"text":"ok"})),
        );
        let events = lock_unpoisoned(&sink.0);
        assert!(events.iter().all(|event| event["threadId"] == "host"));
        assert_eq!(
            events
                .iter()
                .filter(|event| event["type"] == "item.started" && event["itemType"] == "reasoning")
                .count(),
            2
        );
        assert!(events.iter().any(|event| event["type"] == "item.completed"));
        assert!(
            events
                .iter()
                .any(|event| event["replace"] == true && event["delta"] == "second")
        );
        assert!(
            events
                .iter()
                .any(|event| event["type"] == "usage.spent" && event["usage"]["counter"] == 7)
        );
        assert!(
            events.iter().any(
                |event| event["type"] == "context.updated" && event["usage"]["usedTokens"] == 7
            )
        );
        assert!(
            events.iter().any(|event| event["type"] == "item.completed"
                && event["payload"]["result"]["text"] == "ok")
        );
    }

    #[test]
    fn restricted_codex_disables_inherited_servers_and_plugins() {
        let config = restricted_codex_overrides(&json!({"config": {
            "mcp_servers": {"local": {"command": "fixture"}, "remote": {"url": "https://example.test"}},
            "plugins": {"example@local": {"enabled": true}}
        }})).expect("overrides");
        assert_eq!(config["mcp_servers.local"]["enabled"], false);
        assert_eq!(config["mcp_servers.remote"]["enabled"], false);
        assert_eq!(config["plugins.example@local"]["enabled"], false);
        assert_eq!(config["features.apps"], false);
        assert_eq!(config["features.plugins"], false);
        assert!(
            restricted_codex_overrides(&json!({"config": {"mcp_servers": {}, "plugins": {}}}))
                .is_ok()
        );
    }

    #[test]
    fn restricted_codex_rejects_unverifiable_config() {
        for response in [
            json!({}),
            json!({"config": {}}),
            json!({"config": {"mcp_servers": []}}),
            json!({"config": {"mcp_servers": {"name.with.dot": {}}}}),
            json!({"config": {"mcp_servers": {"name": null}}}),
            json!({"config": {"mcp_servers": {}, "plugins": ["invalid"]}}),
            json!({"config": {"mcp_servers": {}, "plugins": {"bad.name": {}}}}),
        ] {
            assert!(restricted_codex_overrides(&response).is_err());
        }
    }

    use super::*;

    #[test]
    fn codex_initial_text_and_mcp_search_payloads_are_preserved() {
        use poracode_supervisor::codex_client::{CodexItem, CodexItemKind};
        struct Sink(Mutex<Vec<Value>>);
        impl ProviderEventSink for Sink {
            fn on_runtime_event(&self, event: Value) {
                lock_unpoisoned(&self.0).push(event);
            }
        }
        let sink = Sink(Mutex::new(Vec::new()));
        let mut mapper = CanonicalTurnMapper::new("host");
        let item = |id: &str, raw: Value| CodexItem {
            id: id.into(),
            kind: CodexItemKind::Other {
                item_type: raw["type"].as_str().unwrap_or_default().into(),
            },
            raw,
        };
        let mut notify = |notification| {
            map_codex_notification(&notification, "remote", "turn", &mut mapper, &sink)
        };
        notify(CodexNotification::ItemStarted {
            thread_id: "remote".into(),
            turn_id: "turn".into(),
            item: item("a", json!({"type":"agentMessage","text":"Hello"})),
        });
        notify(CodexNotification::AgentMessageDelta {
            thread_id: "remote".into(),
            turn_id: "turn".into(),
            item_id: "a".into(),
            delta: " world".into(),
        });
        notify(CodexNotification::ItemCompleted {
            thread_id: "remote".into(),
            turn_id: "turn".into(),
            item: item("a", json!({"type":"agentMessage","text":"Hello world"})),
        });
        notify(CodexNotification::ItemStarted {
            thread_id: "remote".into(),
            turn_id: "turn".into(),
            item: item(
                "m",
                json!({"type":"mcpToolCall","server":"codex_apps","tool":"app.lookup","arguments":{"id":1}}),
            ),
        });
        notify(CodexNotification::ItemCompleted {
            thread_id: "remote".into(),
            turn_id: "turn".into(),
            item: item(
                "m",
                json!({"type":"mcpToolCall","server":"codex_apps","tool":"app.lookup","result":{"ok":true},"status":"completed"}),
            ),
        });
        notify(CodexNotification::ItemCompleted {
            thread_id: "remote".into(),
            turn_id: "turn".into(),
            item: item(
                "w",
                json!({"type":"webSearch","query":"fallback","action":{"type":"search","queries":["one","two"]},"status":"completed"}),
            ),
        });
        let events = lock_unpoisoned(&sink.0);
        let text: String = events
            .iter()
            .filter(|e| e["type"] == "content.delta")
            .filter_map(|e| e["delta"].as_str())
            .collect();
        assert_eq!(text, "Hello world");
        let mcp = events
            .iter()
            .find(|e| e["itemType"] == "mcp_tool_call")
            .expect("MCP start");
        assert_eq!(mcp["payload"]["name"], "mcp__app__lookup");
        assert_eq!(mcp["payload"]["serverId"], "app");
        assert_eq!(mcp["payload"]["args"]["id"], 1);
        assert!(events.iter().any(|e| e["payload"]["result"]["ok"] == true));
        let web = events
            .iter()
            .find(|e| e["itemType"] == "web_search")
            .expect("web start");
        assert_eq!(web["payload"]["query"], "one В· two");
        assert_eq!(web["payload"]["action"], "search");
    }

    #[test]
    fn codex_typed_items_keep_streams_and_completion_fallbacks_separate() {
        use poracode_supervisor::codex_client::{CodexItem, CodexItemKind};
        struct Sink(Mutex<Vec<Value>>);
        impl ProviderEventSink for Sink {
            fn on_runtime_event(&self, event: Value) {
                lock_unpoisoned(&self.0).push(event);
            }
        }
        let sink = Sink(Mutex::new(Vec::new()));
        let mut mapper = CanonicalTurnMapper::new("host");
        let item = |id: &str, raw: Value| CodexItem {
            id: id.into(),
            kind: CodexItemKind::Other {
                item_type: raw["type"].as_str().unwrap_or_default().into(),
            },
            raw,
        };
        let mut notify = |notification| {
            map_codex_notification(&notification, "remote", "turn", &mut mapper, &sink)
        };
        notify(CodexNotification::ItemStarted {
            thread_id: "remote".into(),
            turn_id: "turn".into(),
            item: item(
                "cmd",
                json!({"type":"commandExecution","command":"pwd","cwd":"/tmp"}),
            ),
        });
        notify(CodexNotification::Other {
            method: "item/commandExecution/outputDelta".into(),
            params: json!({"threadId":"remote","itemId":"cmd","delta":"/tmp"}),
        });
        notify(CodexNotification::ItemCompleted {
            thread_id: "remote".into(),
            turn_id: "turn".into(),
            item: item(
                "cmd",
                json!({"type":"commandExecution","command":"pwd","aggregatedOutput":"/tmp","status":"completed"}),
            ),
        });
        notify(CodexNotification::AgentMessageDelta {
            thread_id: "remote".into(),
            turn_id: "turn".into(),
            item_id: "a".into(),
            delta: "first".into(),
        });
        notify(CodexNotification::ItemCompleted {
            thread_id: "remote".into(),
            turn_id: "turn".into(),
            item: item("a", json!({"type":"agentMessage","text":"first"})),
        });
        notify(CodexNotification::ItemCompleted {
            thread_id: "remote".into(),
            turn_id: "turn".into(),
            item: item("b", json!({"type":"agentMessage","text":"second"})),
        });
        notify(CodexNotification::ItemCompleted {
            thread_id: "remote".into(),
            turn_id: "turn".into(),
            item: item(
                "file",
                json!({"type":"fileChange","changes":[{"path":"a.rs","kind":"add"}],"status":"completed"}),
            ),
        });
        notify(CodexNotification::Error {
            thread_id: "remote".into(),
            turn_id: "turn".into(),
            message: "retry".into(),
            will_retry: true,
        });
        let events = lock_unpoisoned(&sink.0);
        let starts: Vec<_> = events
            .iter()
            .filter(|e| e["type"] == "item.started")
            .collect();
        assert_eq!(starts.len(), 4);
        assert_eq!(starts[0]["itemType"], "command_execution");
        assert_eq!(starts[0]["payload"]["command"], "pwd");
        assert_eq!(starts[3]["itemType"], "file_change");
        assert_eq!(starts[3]["payload"]["path"], "a.rs");
        assert_eq!(starts[3]["payload"]["changeKind"], "create");
        let deltas: Vec<_> = events
            .iter()
            .filter(|e| e["type"] == "content.delta")
            .collect();
        assert_eq!(deltas.len(), 3);
        assert_eq!(deltas[0]["stream"], "command_output");
        assert_eq!(deltas[1]["delta"], "first");
        assert_eq!(deltas[2]["delta"], "second");
        assert!(events.iter().any(|e| e["type"] == "warning"));
    }

    #[test]
    fn codex_segments_preserve_structured_inputs_and_plain_text() {
        let segments = json!([
            {"kind":"text","content":"Review "},
            {"kind":"attachment","path":"C:\\shots\\image.PNG"},
            {"kind":"file","path":"/src/main.rs"},
            {"kind":"skill","name":"review","path":"/skills/review/SKILL.md"},
            {"kind":"mcp","name":"Browser"}
        ]);
        assert_eq!(
            codex_segment_inputs("flattened", Some(&segments)),
            vec![
                CodexInput::Raw(json!({"type":"localImage","path":"C:\\shots\\image.PNG"})),
                CodexInput::Raw(json!({"type":"mention","path":"/src/main.rs","name":"main.rs"})),
                CodexInput::Raw(
                    json!({"type":"skill","name":"review","path":"/skills/review/SKILL.md"})
                ),
                CodexInput::text("Review @Browser"),
            ]
        );
        assert_eq!(
            codex_segment_inputs("hello", None),
            vec![CodexInput::text("hello")]
        );
        assert_eq!(
            codex_segment_inputs("@file", Some(&json!([{"kind":"file","path":"/file"}]))),
            vec![
                CodexInput::Raw(json!({"type":"mention","path":"/file","name":"file"})),
                CodexInput::text("@file")
            ]
        );
        assert_eq!(
            codex_segment_inputs(
                "  original @file  ",
                Some(
                    &json!([{"kind":"file","path":"/file"},{"kind":"text","content":"different"}])
                )
            ),
            vec![
                CodexInput::Raw(json!({"type":"mention","path":"/file","name":"file"})),
                CodexInput::text("  original @file  ")
            ]
        );
        assert_eq!(
            codex_segment_inputs(
                "flattened",
                Some(&json!([
                    {"kind":"skill","name":"review","path":"/skill"},
                    {"kind":"file","path":"/file"},
                    {"kind":"text","content":"  See "},
                    {"kind":"diff_comment","path":"src/a.rs","side":"old","lineNumber":3,"staged":true,"body":"  fix this  "},
                    {"kind":"skill","name":"other","invocation":"$other"},
                    {"kind":"mcp","name":"Browser"}
                ]))
            ),
            vec![
                CodexInput::Raw(json!({"type":"skill","name":"review","path":"/skill"})),
                CodexInput::Raw(json!({"type":"mention","path":"/file","name":"file"})),
                CodexInput::text(
                    "See Review comment on src/a.rs:-3 (staged):\nfix this$other@Browser"
                )
            ]
        );
    }

    #[test]
    fn codex_resume_falls_back_only_for_a_missing_thread() {
        use poracode_supervisor::codex_client::CodexClientError;

        let rpc = |code, message: &str| CodexClientError::Rpc {
            code,
            message: message.to_owned(),
            data: None,
        };
        for message in [
            "thread not found",
            "thread not found: abc",
            "thread abc not found",
            "thread abc does not exist",
            "unknown thread: abc",
            "missing thread: abc",
            "no rollout found for thread id abc",
        ] {
            assert!(is_missing_codex_thread(&rpc(-32600, message), "abc"));
        }
        for message in [
            "failed to acquire thread writer lock: thread abc already has an active writer",
            "permission denied: thread not found",
            "file not found",
            "thread not found: other",
            "connection closed: thread not found",
        ] {
            assert!(!is_missing_codex_thread(&rpc(-32600, message), "abc"));
        }
        assert!(!is_missing_codex_thread(
            &rpc(-32603, "thread not found"),
            "abc"
        ));
        assert!(!is_missing_codex_thread(&CodexClientError::Closed, "abc"));
    }

    #[test]
    #[allow(clippy::expect_used, clippy::unwrap_used)]
    fn codex_wsl_command_checks_distribution_before_launch() {
        let wsl = json!({"kind":"wsl","distro":"Ubuntu"});
        let env = BTreeMap::from([
            ("WSLENV".into(), "TOKEN".into()),
            ("TOKEN".into(), "private".into()),
        ]);
        let launch = |location: &Value, config: &Value, cwd: &str| {
            codex_wsl_command(location, config, cwd, "codex", &[], &env)
        };
        assert!(
            launch(&Value::Null, &Value::Null, "/tmp")
                .unwrap()
                .is_none()
        );
        assert!(
            launch(
                &wsl,
                &json!({"executionEnvironment":{"kind":"wsl","distro":"Debian"}}),
                "/tmp"
            )
            .is_err()
        );
        assert!(launch(&wsl, &Value::Null, r"\\wsl.localhost\Debian\work").is_err());
        let result = launch(
            &Value::Null,
            &json!({"executionEnvironment":wsl}),
            r"C:\my project",
        );
        #[cfg(not(windows))]
        assert!(result.is_err());
        #[cfg(windows)]
        if super::super::binary_exec::wsl_system_directory().is_ok() {
            let cmd = result.unwrap().unwrap();
            assert_eq!(cmd.distro, "Ubuntu");
            assert_eq!(cmd.linux_cwd, "/mnt/c/my project");
            assert!(cmd.args.contains(&cmd.linux_cwd));
            assert_eq!(cmd.host_env.len(), 2);
            assert!(!cmd.args.iter().any(|arg| arg.contains("private")));
        } else {
            assert!(result.is_err());
        }
    }

    #[test]
    #[allow(clippy::expect_used, clippy::unwrap_used)]
    fn codex_context_matches_composer_presets_and_custom_sizes() {
        for (raw, expected) in [
            ("272k", 272_000),
            ("1M", 1_000_000),
            ("1.25 m", 1_250_000),
            ("32,768", 32_768),
            ("1k", 1_000),
            ("10m", 10_000_000),
        ] {
            assert_eq!(codex_context_tokens(raw), Some(expected));
        }
        for invalid in ["", "0", "999", "11m", "1e6", ".4m", "1.k"] {
            assert_eq!(codex_context_tokens(invalid), None);
        }
        let settings = CodexPromptSettings::new(
            &json!({"approvalPolicy":"never","approvalsReviewer":"guardian_subagent","effort":"low"}),
        );
        let params = settings.resume_params("id", "/work");
        assert_eq!(params.approvals_reviewer.as_deref(), Some("user"));
        let overrides = params.config.expect("context and reasoning");
        assert_eq!(overrides["model_context_window"], 400_000);
        assert_eq!(overrides["model_auto_compact_token_limit"], 380_000);
        assert_eq!(overrides["model_reasoning_effort"], "low");
    }

    #[test]
    fn sidecar_turns_apply_current_policy_without_forwarding_private_fields() {
        let launch = json!({"model":"alias","contextSize":"128k"});
        let latest = json!({"model":"new","fast":true,"mode":"plan","approvalPolicy":"never","env":{"SECRET":"private"}});
        assert_eq!(
            sidecar_turn_settings(&latest, &launch, true),
            json!({"model":"alias","contextSize":"128k","mode":"plan","approvalPolicy":"never"})
        );
        assert_eq!(
            sidecar_turn_settings(&latest, &launch, false),
            json!({"model":"new","fast":true,"mode":"plan","approvalPolicy":"never"})
        );
    }

    #[test]
    fn codex_local_profile_pins_settings_across_context_changes() {
        let mut settings = CodexPromptSettings::new(&json!({
            "model":"cloud", "effort":"high", "fast":true, "contextSize":"1m",
            "approvalPolicy":"never","mode":"plan"
        }));
        settings.pin_local(&json!({"model":"alias","contextLength":32768}));
        assert_eq!(settings.turn["model"], "alias");
        assert_eq!(
            settings.turn["collaborationMode"]["settings"]["model"],
            "alias"
        );
        assert_eq!(settings.turn["collaborationMode"]["mode"], "plan");
        assert_eq!(
            settings.turn["collaborationMode"]["settings"]["reasoning_effort"],
            "medium"
        );
        assert_eq!(settings.turn["approvalPolicy"], "never");
        assert!(settings.turn.get("effort").is_none());
        assert!(settings.turn["serviceTier"].is_null());
        assert_eq!(settings.window, 32768);
    }

    #[test]
    fn codex_turn_settings_follow_current_permissions_mode_and_tier() {
        let plan = codex_turn_settings(
            &json!({"model":"gpt-6.1-terra","mode":"plan","effort":"low",
            "approvalPolicy":"never","approvalsReviewer":"guardian_subagent","sandboxMode":"read-only","fast":false}),
        );
        assert_eq!(plan["collaborationMode"]["mode"], "plan");
        assert_eq!(
            plan["collaborationMode"]["settings"]["reasoning_effort"],
            "low"
        );
        assert_eq!(plan["sandboxPolicy"]["type"], "readOnly");
        assert_eq!(plan["approvalsReviewer"], "user");
        assert_eq!(plan.get("serviceTier"), Some(&Value::Null));
        let next = codex_turn_settings(
            &json!({"model":"other","sandboxMode":"workspace-write","fast":true,
            "approvalPolicy":"on-request","approvalsReviewer":"guardian_subagent"}),
        );
        assert_eq!(next["collaborationMode"]["mode"], "default");
        assert_eq!(
            next["collaborationMode"]["settings"]["reasoning_effort"],
            "medium"
        );
        assert!(next.get("effort").is_none());
        assert_eq!(next["approvalsReviewer"], "guardian_subagent");
        assert_eq!(next["sandboxPolicy"]["type"], "workspaceWrite");
        assert_eq!(next["serviceTier"], "fast");
    }

    #[test]
    #[allow(clippy::expect_used, clippy::unwrap_used)]
    fn opencode_goal_file_is_shared_and_released_after_last_subscription() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let path = dir.path().join("goals.json");
        let replacement = dir.path().join("replacement.json");
        std::fs::write(
            &path,
            br#"{"version":3,"goals":{"one":{"objective":"First"},"two":{"objective":"Second"}}}"#,
        )
        .expect("initial state");
        let (wake_one, changes_one) = mpsc::sync_channel(1);
        let (wake_two, changes_two) = mpsc::sync_channel(1);
        let one = opencode_goal_subscribe(&path, wake_one).expect("first subscription");
        let two = opencode_goal_subscribe(&path, wake_two).expect("second subscription");
        assert!(Arc::ptr_eq(&one.file, &two.file));
        let weak = Arc::downgrade(&one.file);
        assert_eq!(one.goal("one").expect("first")["objective"], "First");
        assert_eq!(two.goal("two").expect("second")["objective"], "Second");
        std::fs::write(&replacement, br#"{"version":3,"goals":{"one":{"objective":"Updated"},"two":{"objective":"Second"}}}"#)
            .expect("replacement");
        std::fs::rename(&replacement, &path).expect("replace");
        let deadline = Instant::now() + Duration::from_secs(5);
        for (changes, subscription) in [(&changes_one, &one), (&changes_two, &two)] {
            loop {
                changes
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .expect("change");
                if subscription
                    .goal("one")
                    .is_some_and(|goal| goal["objective"] == "Updated")
                {
                    break;
                }
            }
        }
        assert_eq!(two.goal("two").expect("second")["objective"], "Second");
        std::fs::write(&replacement, b"{").expect("invalid replacement");
        std::fs::rename(&replacement, &path).expect("replace with invalid JSON");
        let _ = changes_one.recv_timeout(Duration::from_millis(500));
        assert_eq!(one.goal("one").expect("retained")["objective"], "Updated");
        std::fs::remove_file(&path).expect("delete");
        let deadline = Instant::now() + Duration::from_secs(5);
        for (changes, subscription) in [(&changes_one, &one), (&changes_two, &two)] {
            loop {
                changes
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .expect("deletion");
                if subscription.goal("one").is_some_and(|goal| goal.is_null()) {
                    break;
                }
            }
        }
        assert!(two.goal("two").expect("cleared").is_null());
        drop(one);
        assert_eq!(lock_unpoisoned(&two.file.state).listeners.len(), 1);
        drop(two);
        let deadline = Instant::now() + Duration::from_secs(5);
        while weak.strong_count() != 0 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
        assert!(weak.upgrade().is_none());
    }

    #[test]
    #[allow(clippy::expect_used, clippy::unwrap_used)]
    fn opencode_goal_file_follows_replaced_parent() {
        let root = tempfile::tempdir().unwrap();
        let parent = root.path().join("current");
        let path = parent.join("goals.json");
        std::fs::create_dir(&parent).unwrap();
        std::fs::write(&path, br#"{"version":3,"goals":{}}"#).unwrap();
        let (wake, changes) = mpsc::sync_channel(1);
        let subscription = opencode_goal_subscribe(&path, wake).unwrap();
        std::fs::rename(&parent, root.path().join("previous")).unwrap();
        std::fs::create_dir(&parent).unwrap();
        for objective in ["first", "second"] {
            let data = json!({"version":3,"goals":{"one":{"objective":objective}}});
            std::fs::write(&path, data.to_string()).unwrap();
            let deadline = Instant::now() + Duration::from_secs(5);
            while !subscription
                .goal("one")
                .is_some_and(|goal| goal["objective"] == objective)
            {
                changes
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .unwrap();
            }
        }
    }

    #[test]
    #[allow(clippy::expect_used, clippy::unwrap_used)]
    fn opencode_goal_monitor_watches_atomic_replacements_and_stops() {
        use std::fs;

        struct Sink(mpsc::Sender<Value>);
        impl ProviderEventSink for Sink {
            fn on_runtime_event(&self, event: Value) {
                let _ = self.0.send(event);
            }
        }

        let dir = tempfile::TempDir::new().expect("tempdir");
        let path = dir.path().join("goals.json");
        let replacement = dir.path().join("goals.tmp");
        let write_state = |objective: &str, updated: u64| {
            let state = json!({"version":3,"goals":{
                "session":{"id":"g","sessionID":"session","objective":objective,"status":"active","updatedAt":updated},
                "other":{"id":"other","sessionID":"other","objective":"Other","status":"active","updatedAt":updated}
            }});
            fs::write(&replacement, serde_json::to_vec(&state).expect("encode")).expect("write");
            fs::rename(&replacement, &path).expect("replace");
        };
        write_state("Initial", 1);
        let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("listen");
        let address = listener.local_addr().expect("address");
        let server = thread::spawn(move || {
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().expect("accept");
                stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .expect("timeout");
                let mut reader = BufReader::new(stream.try_clone().expect("clone"));
                let mut line = String::new();
                reader.read_line(&mut line).expect("request");
                let body = if line.starts_with("GET /api/command?") {
                    r#"{"data":[{"name":"goal"},{"name":"pause_goal"}]}"#
                } else if line.starts_with("GET /api/config?") {
                    r#"[{"type":"document","info":{"plugins":[{"package":"@prevalentware/opencode-goal-plugin"}]}}]"#
                } else {
                    assert!(line.starts_with("POST /api/rpc/opencode.goal/get?"));
                    r#"{"output":null}"#
                };
                let mut length = 0;
                loop {
                    line.clear();
                    assert_ne!(reader.read_line(&mut line).expect("header"), 0);
                    if line == "\r\n" {
                        break;
                    }
                    if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = value.trim().parse::<usize>().expect("length");
                    }
                }
                reader.read_exact(&mut vec![0; length]).expect("body");
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .expect("response");
            }
        });
        let config = ProviderSessionConfig::new("opencode", "thread", dir.path().to_string_lossy())
            .with_env("OPENCODE_GOAL_STATE_PATH", path.to_string_lossy());
        let (events_tx, events_rx) = mpsc::channel();
        let (wake, changes) = mpsc::sync_channel(1);
        let stopped = Arc::new(AtomicBool::new(false));
        let goals = Arc::new(Mutex::new(OpenCodeGoals::default()));
        let signal = Arc::new(Condvar::new());
        let monitor_stopped = Arc::clone(&stopped);
        let monitor_wake = wake.clone();
        let monitor = thread::spawn(move || {
            opencode_goal_monitor(
                Arc::new(OpenCodeClient::new(address)),
                config,
                "session".into(),
                goals,
                signal,
                Arc::new(Sink(events_tx)),
                (monitor_stopped, monitor_wake, changes),
            )
        });
        let wait_for = |objective: &str| {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let event = events_rx
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .expect("goal event");
                assert_eq!(event["threadId"], "thread");
                assert_ne!(event["payload"]["providerThreadId"], "other");
                if event["payload"]["objective"] == objective {
                    break;
                }
            }
        };
        wait_for("Initial");
        write_state("Updated", 2);
        wait_for("Updated");
        fs::write(&replacement, br#"{"version":3,"goals":{}}"#).expect("write clear");
        fs::rename(&replacement, &path).expect("replace clear");
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let event = events_rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .expect("clear event");
            assert_eq!(event["threadId"], "thread");
            if event["payload"]["action"] == "cleared" {
                break;
            }
        }
        stopped.store(true, Ordering::Release);
        let _ = wake.try_send(());
        monitor.join().expect("monitor");
        server.join().expect("server");
    }

    #[test]
    fn opencode_goal_controls_use_discovered_source_and_commands() {
        let mut goals = OpenCodeGoals::default();
        let commands =
            json!({"data":[{"name":"goal"},{"name":"custom-goal"},{"name":"pause_goal"}]});
        let config = json!([{"type":"document","info":{"plugins":[{
            "package":"@prevalentware/opencode-goal-plugin","options":{"command_name":"custom-goal"}
        }]}}]);
        goals.discover(&commands, &config);
        assert!(goals.command("pause", None).is_err());
        goals.source = Some(OpenCodeGoalSource::Plugin);
        goals.item_id = Some("goal".into());
        assert_eq!(
            goals.command("pause", None),
            Ok(("pause_goal".into(), "".into()))
        );
        assert_eq!(
            goals.command("edit", Some("new")),
            Ok(("custom-goal".into(), "edit new".into()))
        );
        assert_eq!(
            goals.command("resume", None),
            Ok(("custom-goal".into(), "resume".into()))
        );
        goals.source = Some(OpenCodeGoalSource::Native);
        assert_eq!(
            goals.command("pause", None),
            Ok(("goal".into(), "pause".into()))
        );
        assert!(goals.command("edit", Some("new")).is_err());
        goals.source = Some(OpenCodeGoalSource::Plugin);
        goals.discover(
            &commands,
            &json!([{"type":"document","info":{"plugins":[{
                "package":"@prevalentware/opencode-goal-plugin","options":{"register_command":false}
            }]}}]),
        );
        assert!(goals.command("clear", None).is_err());
    }

    #[test]
    fn opencode_goal_projection_keeps_owner_and_session_separate() {
        #[derive(Default)]
        struct Sink(Mutex<Vec<Value>>);
        impl ProviderEventSink for Sink {
            fn on_runtime_event(&self, event: Value) {
                lock_unpoisoned(&self.0).push(event);
            }
        }
        let sink = Sink::default();
        let mut goals = OpenCodeGoals {
            native_command: true,
            ..Default::default()
        };
        let goal =
            json!({"id":"g","sessionID":"s","objective":"Ship","status":"active","updatedAt":10});
        goals.project(OpenCodeGoalSource::Native, &goal, "other", "thread", &sink);
        assert!(lock_unpoisoned(&sink.0).is_empty());
        goals.project(OpenCodeGoalSource::Native, &goal, "s", "thread", &sink);
        let count = lock_unpoisoned(&sink.0).len();
        assert_eq!(count, 2);
        goals.project(
            OpenCodeGoalSource::Plugin,
            &Value::Null,
            "s",
            "thread",
            &sink,
        );
        assert_eq!(lock_unpoisoned(&sink.0).len(), count);
        goals.project(
            OpenCodeGoalSource::Native,
            &Value::Null,
            "s",
            "thread",
            &sink,
        );
        assert!(goals.source == Some(OpenCodeGoalSource::Native));
        assert!(goals.command("clear", None).is_err());
        assert_eq!(
            lock_unpoisoned(&sink.0)[count]["payload"]["action"],
            "cleared"
        );
    }

    #[test]
    fn opencode_goal_reflection_requires_a_new_matching_owner_update() {
        let mut goals = OpenCodeGoals {
            source: Some(OpenCodeGoalSource::Native),
            fingerprint: Some(json!({"status":"active","objective":"Ship"})),
            revision: 2,
            ..Default::default()
        };
        assert!(!goals.reflected(OpenCodeGoalSource::Native, 2, "resume", None));
        assert!(!goals.reflected(OpenCodeGoalSource::Plugin, 1, "resume", None));
        assert!(goals.reflected(OpenCodeGoalSource::Native, 1, "resume", None));
        assert!(!goals.reflected(OpenCodeGoalSource::Native, 1, "edit", Some("Other")));
        goals.fingerprint = Some(json!({"status":"budget_limited"}));
        assert!(goals.reflected(OpenCodeGoalSource::Native, 1, "pause", None));
        goals.fingerprint = Some(json!({"action":"cleared"}));
        assert!(goals.reflected(OpenCodeGoalSource::Native, 1, "clear", None));
    }

    #[test]
    fn muse_goal_controls_use_session_commands() {
        for action in ["edit", "pause", "resume", "clear"] {
            let objective = (action == "edit").then_some("Ship");
            let (method, params) =
                muse_goal_request("session", action, objective).expect("goal request");
            assert_eq!(method, format!("goal/{action}"));
            assert_eq!(params["sessionId"], "session");
            assert!(
                params["commandId"]
                    .as_str()
                    .is_some_and(|id| !id.is_empty())
            );
            assert_eq!(params.get("objective").and_then(Value::as_str), objective);
        }
        assert!(muse_goal_request("session", "edit", None).is_err());
        assert!(muse_goal_request("session", "unknown", None).is_err());
    }

    #[test]
    fn muse_goal_notifications_preserve_identity_and_clear() {
        #[derive(Default)]
        struct Sink(Mutex<Vec<Value>>);
        impl ProviderEventSink for Sink {
            fn on_runtime_event(&self, event: Value) {
                lock_unpoisoned(&self.0).push(event);
            }
        }
        let sink = Sink::default();
        let mut mapper = CanonicalTurnMapper::new("thread");
        map_muse_goal(
            &json!({"goal":{"objective":"Ship","status":"active","createdAt":1}}),
            &mut mapper,
            &sink,
        );
        map_muse_goal(
            &json!({"goal":{"objective":"Ship more","status":"paused","createdAt":1}}),
            &mut mapper,
            &sink,
        );
        map_muse_goal(&json!({"goal":null}), &mut mapper, &sink);
        let events = lock_unpoisoned(&sink.0);
        assert_eq!(events.len(), 6);
        assert_eq!(events[0]["type"], "item.started");
        assert_eq!(events[2]["itemId"], events[0]["itemId"]);
        assert_eq!(events[2]["payload"]["status"], "paused");
        assert_eq!(events[4]["payload"]["action"], "cleared");
    }

    #[test]
    fn custom_mcp_translation_scopes_headers_and_preserves_stdio() {
        let http = UserMcpServer {
            id: "http-id".to_owned(),
            name: "example.tools".to_owned(),
            timeout_ms: 1501,
            disabled_tools: Vec::new(),
            approval_mode: Some(super::super::user_mcp::McpApprovalMode::Approve),
            transport: UserMcpTransport::Http {
                url: "https://example.test/mcp".to_owned(),
                headers: BTreeMap::from([
                    (
                        "Authorization".to_owned(),
                        "Bearer fixture-secret".to_owned(),
                    ),
                    ("X-Api-Key".to_owned(), "fixture-key".to_owned()),
                ]),
            },
        };
        let stdio = UserMcpServer {
            id: "stdio-id".to_owned(),
            name: "local".to_owned(),
            timeout_ms: 30_000,
            disabled_tools: Vec::new(),
            approval_mode: None,
            transport: UserMcpTransport::Stdio {
                command: "fixture".to_owned(),
                args: vec!["literal;argument".to_owned()],
                env: BTreeMap::from([("KEY".to_owned(), "value".to_owned())]),
                cwd: Some("/work".to_owned()),
            },
        };
        let (config, env) =
            codex_user_mcp_config(&[http.clone(), stdio.clone()]).expect("Codex config");
        let config = config.expect("overrides");
        let entries = config.as_object().expect("entries");
        assert_eq!(entries.len(), 2);
        assert!(
            entries
                .keys()
                .all(|key| key.starts_with("mcp_servers.poracode_"))
        );
        let http_config = entries
            .values()
            .find(|entry| entry.get("url").is_some())
            .expect("HTTP");
        assert_eq!(http_config["tool_timeout_sec"], 2);
        assert_eq!(http_config["default_tools_approval_mode"], "approve");
        assert!(env.keys().all(|key| key.ends_with("_TOKEN")));
        assert_eq!(
            env.get(
                http_config["bearer_token_env_var"]
                    .as_str()
                    .expect("bearer")
            )
            .map(String::as_str),
            Some("fixture-secret")
        );
        assert!(!config.to_string().contains("fixture-secret"));
        assert!(!config.to_string().contains("fixture-key"));
        let stdio_config = entries
            .values()
            .find(|entry| entry.get("command").is_some())
            .expect("stdio");
        assert_eq!(stdio_config["cwd"], "/work");
        assert!(stdio_config.get("default_tools_approval_mode").is_none());
        assert_eq!(stdio_config["args"][0], "literal;argument");
        assert!(acp_user_mcp_servers(&[stdio]).is_err());
        assert!(
            matches!(acp_user_mcp_servers(&[http]).expect("ACP").as_slice(), [McpServer::Http { name, .. }] if name == "example_tools_ee27e082")
        );
    }

    #[test]
    fn custom_mcp_rejects_unsupported_restrictions() {
        let server = UserMcpServer {
            id: "id".to_owned(),
            name: "test".to_owned(),
            timeout_ms: 30_000,
            disabled_tools: vec!["danger".to_owned()],
            approval_mode: None,
            transport: UserMcpTransport::Http {
                url: "https://example.test/mcp".to_owned(),
                headers: BTreeMap::new(),
            },
        };
        assert!(codex_user_mcp_config(std::slice::from_ref(&server)).is_err());
        assert!(acp_user_mcp_servers(std::slice::from_ref(&server)).is_err());
    }

    #[test]
    fn codex_builtin_mcp_config_keeps_credentials_out_of_overrides() {
        let server = McpServer::Http {
            name: "computer_use".to_owned(),
            url: "http://127.0.0.1:1234/mcp".to_owned(),
            headers: vec![poracode_supervisor::acp_client::HttpHeader {
                name: "Authorization".to_owned(),
                value: "Bearer fixture-token".to_owned(),
            }],
        };
        let mut files = Vec::new();
        let (servers, env) = codex_builtin_mcp_config(
            std::slice::from_ref(&server),
            Some("/trusted/relay"),
            &mut files,
        )
        .expect("config");
        let (other, _) = codex_builtin_mcp_config(&[server], Some("/trusted/relay"), &mut files)
            .expect("second config");
        assert_ne!(servers, other);
        let servers = servers.expect("servers");
        let (key, entry) = servers
            .as_object()
            .expect("server object")
            .iter()
            .next()
            .expect("server");
        assert!(key.starts_with("mcp_servers.poracode_computer_use_"));
        assert!(env.is_empty());
        assert_eq!(entry["command"], "/trusted/relay");
        assert_eq!(entry["args"][0], "--launch-file");
        let path = Path::new(entry["args"][1].as_str().expect("private file"));
        assert_eq!(path, files[0].path());
        let bytes = URL_SAFE_NO_PAD
            .decode(std::fs::read(path).expect("read"))
            .expect("decode");
        let envelope: Value = serde_json::from_slice(&bytes).expect("envelope");
        assert_eq!(envelope["headers"]["Authorization"], "Bearer fixture-token");
        assert_eq!(envelope["kind"], "httpRelay");
        drop(files);
        assert!(!path.exists());
        assert!(!servers.to_string().contains("fixture-token"));
        assert_eq!(entry["tool_timeout_sec"], 30);
        assert_eq!(entry["startup_timeout_sec"], 30);
        let mut overrides = Some(
            json!({"mcp_servers.other": {"enabled": true}, "model_reasoning_summary": "auto"}),
        );
        apply_codex_mcp(&mut overrides, &Some(servers.clone()));
        assert_eq!(
            overrides.as_ref().expect("overrides")["mcp_servers.other"]["enabled"],
            true
        );
        assert_eq!(overrides.as_ref().expect("overrides")[key], *entry);
    }

    #[test]
    fn builtin_mcp_rejects_invalid_servers() {
        let server = |name: &str| McpServer::Http {
            name: name.to_owned(),
            url: "http://127.0.0.1:1234/mcp".to_owned(),
            headers: Vec::new(),
        };
        assert!(
            codex_builtin_mcp_config(&[server("computer_use")], None, &mut Vec::new()).is_err()
        );
        assert!(codex_builtin_mcp_config(&[server("other")], None, &mut Vec::new()).is_err());
    }

    #[test]
    fn builtins_preserve_distinct_servers_and_reject_unsafe_endpoints() {
        let server = |name: &str, url: &str| McpServer::Http {
            name: name.to_owned(),
            url: url.to_owned(),
            headers: vec![HttpHeader {
                name: "Authorization".to_owned(),
                value: format!("Bearer {name}-token"),
            }],
        };
        let servers = [
            server("computer_use", "http://127.0.0.1:1234/mcp"),
            server("browser", "http://127.0.0.1:1235/mcp"),
            server("chrome", "http://127.0.0.1:1236/mcp"),
            server("crossagents", "http://127.0.0.1:1237/mcp"),
            server("poracode", "http://127.0.0.1:1238/mcp"),
        ];
        let (config, env) =
            codex_builtin_mcp_config(&servers, Some("/trusted/relay"), &mut Vec::new())
                .expect("config");
        let config = config.expect("servers");
        assert_eq!(config.as_object().expect("object").len(), 5);
        assert_eq!(env.len(), 4);
        assert!(!config.to_string().contains("computer_use-token"));
        for name in ["browser", "chrome", "crossagents", "poracode"] {
            let (key, entry) = config
                .as_object()
                .expect("object")
                .iter()
                .find(|(key, _)| key.starts_with(&format!("mcp_servers.poracode_{name}_")))
                .expect("builtin");
            assert!(key.contains(name));
            let var = entry["bearer_token_env_var"].as_str().expect("env var");
            assert_eq!(env.get(var), Some(&format!("{name}-token")));
            assert!(!config.to_string().contains(&format!("{name}-token")));
        }
        let muse = muse_user_mcp_config(&[], &servers)
            .expect("muse")
            .expect("builtins");
        for name in [
            "computer_use",
            "browser",
            "chrome",
            "crossagents",
            "poracode",
        ] {
            assert_eq!(
                muse[name]["headers"]["Authorization"],
                format!("Bearer {name}-token")
            );
        }
        let sidecar = sidecar_mcp_servers("claude", &[], &servers).expect("sidecar");
        let crossagents = sidecar
            .iter()
            .find(|server| server["id"] == "crossagents")
            .expect("crossagents");
        assert_eq!(crossagents["name"], "crossagents");
        assert_eq!(crossagents["timeoutMs"], 600_000);
        let codex = codex_builtin_mcp_config(
            &[server("crossagents", "http://127.0.0.1:1237/mcp")],
            None,
            &mut Vec::new(),
        )
        .expect("codex crossagents")
        .0
        .expect("codex config");
        assert!(
            codex
                .as_object()
                .expect("servers")
                .values()
                .any(|entry| entry["tool_timeout_sec"] == 600)
        );
        for url in [
            "http://example.com:1235/mcp",
            "http://127.0.0.1:1235/mcp?token=other",
            "http://127.0.0.1:1235/other",
        ] {
            assert!(
                codex_builtin_mcp_config(&[server("browser", url)], None, &mut Vec::new()).is_err()
            );
            assert!(
                codex_builtin_mcp_config(&[server("crossagents", url)], None, &mut Vec::new())
                    .is_err()
            );
            assert!(muse_user_mcp_config(&[], &[server("browser", url)]).is_err());
        }
        assert!(
            codex_builtin_mcp_config(
                &[
                    server("browser", "http://127.0.0.1:1235/mcp"),
                    server("browser", "http://127.0.0.1:1236/mcp"),
                ],
                None,
                &mut Vec::new()
            )
            .is_err()
        );
        assert!(
            muse_user_mcp_config(
                &[],
                &[
                    server("browser", "http://127.0.0.1:1235/mcp"),
                    server("browser", "http://127.0.0.1:1236/mcp"),
                ]
            )
            .is_err()
        );
    }

    #[test]
    fn muse_mcp_maps_supported_transports_and_rejects_unenforceable_restrictions() {
        let server = |name: &str, transport| UserMcpServer {
            id: name.to_owned(),
            name: name.to_owned(),
            timeout_ms: 30_000,
            disabled_tools: Vec::new(),
            approval_mode: None,
            transport,
        };
        let stdio = server(
            "local",
            UserMcpTransport::Stdio {
                command: "example".to_owned(),
                args: vec!["arg".to_owned()],
                env: BTreeMap::new(),
                cwd: None,
            },
        );
        let http = server(
            "remote",
            UserMcpTransport::Http {
                url: "https://example.test/mcp".to_owned(),
                headers: BTreeMap::new(),
            },
        );
        let sse = server(
            "sse",
            UserMcpTransport::Sse {
                url: "https://example.test/sse".to_owned(),
                headers: BTreeMap::new(),
            },
        );
        let config = muse_user_mcp_config(&[stdio.clone(), http, sse], &[])
            .expect("MCP config")
            .expect("supported servers");
        assert_eq!(config["local"]["transport"], "stdio");
        assert_eq!(config["local"]["mode"], "optional");
        assert_eq!(config["remote"]["transport"], "streamableHttp");
        assert!(config.get("sse").is_none());
        let builtin = McpServer::Http {
            name: "computer_use".to_owned(),
            url: "http://127.0.0.1:1234/mcp".to_owned(),
            headers: vec![HttpHeader {
                name: "Authorization".to_owned(),
                value: "Bearer test-token".to_owned(),
            }],
        };
        let builtin_config = muse_user_mcp_config(&[], &[builtin])
            .expect("built-in config")
            .expect("built-in server");
        assert_eq!(
            builtin_config["computer_use"]["headers"]["Authorization"],
            "Bearer test-token"
        );
        assert_eq!(
            builtin_config["computer_use"]["transport"],
            "streamableHttp"
        );
        let mut restricted = stdio;
        restricted.disabled_tools.push("write".to_owned());
        assert!(muse_user_mcp_config(&[restricted], &[]).is_err());
    }
    #[test]
    fn codex_slash_commands_match_native_grammar() {
        assert_eq!(codex_slash_command(" /goal "), Some(("view", None)));
        for alias in ["clear", "RESET", "off", "None"] {
            assert_eq!(
                codex_slash_command(&format!("/goal {alias}")),
                Some(("clear", None))
            );
        }
        assert_eq!(codex_slash_command("/goal PAUSE"), Some(("pause", None)));
        assert_eq!(codex_slash_command("/goal resume"), Some(("resume", None)));
        assert_eq!(
            codex_slash_command("/goal finish\nthis"),
            Some(("replace", Some("finish\nthis")))
        );
        assert_eq!(codex_slash_command(" /compact "), Some(("compact", None)));
        assert_eq!(codex_slash_command("/compact text"), None);
        assert_eq!(codex_slash_command("/goals"), None);
    }

    #[test]
    fn codex_goal_controls_use_native_methods() {
        assert_eq!(
            codex_goal_request("remote", "edit", Some("new goal")),
            Ok((
                "thread/goal/set",
                json!({"threadId":"remote", "objective":"new goal", "status":"active"})
            ))
        );
        for (action, status) in [("pause", "paused"), ("resume", "active")] {
            assert_eq!(
                codex_goal_request("remote", action, None),
                Ok((
                    "thread/goal/set",
                    json!({"threadId":"remote", "status":status})
                ))
            );
        }
        assert_eq!(
            codex_goal_request("remote", "clear", None),
            Ok(("thread/goal/clear", json!({"threadId":"remote"})))
        );
        assert!(codex_goal_request("remote", "edit", None).is_err());
        assert!(codex_goal_request("remote", "unknown", None).is_err());
    }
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

    #[test]
    fn codex_plan_updates_one_item_until_turn_settlement() {
        #[derive(Default)]
        struct Sink(Mutex<Vec<Value>>);
        impl ProviderEventSink for Sink {
            fn on_runtime_event(&self, event: Value) {
                lock_unpoisoned(&self.0).push(event);
            }
        }
        let sink = Sink::default();
        let mut mapper = CanonicalTurnMapper::new("host");
        for (thread, status) in [
            ("other", "pending"),
            ("provider", "inProgress"),
            ("provider", "completed"),
        ] {
            map_codex_notification(
                &CodexNotification::Other {
                    method: "turn/plan/updated".into(),
                    params: json!({"threadId":thread,"plan":[{},{"step":"Build","status":status}]}),
                },
                "provider",
                "turn",
                &mut mapper,
                &sink,
            );
        }
        mapper.emit_turn_result(&sink, "turn", "completed");
        let events = lock_unpoisoned(&sink.0);
        assert_eq!(events[0]["itemType"], "plan");
        assert_eq!(
            events[0]["payload"]["steps"],
            json!([{"step":"Build","status":"in_progress"}])
        );
        assert_eq!(events[1]["type"], "item.updated");
        assert_eq!(events[1]["payload"]["steps"][0]["status"], "completed");
        assert_eq!(events[2]["type"], "item.completed");
        assert_eq!(events[0]["itemId"], events[1]["itemId"]);
        assert_eq!(events[0]["itemId"], events[2]["itemId"]);
        assert!(mapper.codex_step_item_id.is_none());
    }

    #[test]
    fn codex_goal_notifications_preserve_identity_and_filter_threads() {
        #[derive(Default)]
        struct Sink(Mutex<Vec<Value>>);
        impl ProviderEventSink for Sink {
            fn on_runtime_event(&self, event: Value) {
                lock_unpoisoned(&self.0).push(event);
            }
        }
        let sink = Sink::default();
        let mut mapper = CanonicalTurnMapper::new("host");
        let notify = |mapper: &mut CanonicalTurnMapper, method: &str, params: Value| {
            map_codex_notification(
                &CodexNotification::Other {
                    method: method.into(),
                    params,
                },
                "provider",
                "",
                mapper,
                &sink,
            );
        };
        notify(
            &mut mapper,
            "thread/goal/updated",
            json!({"threadId":"other","goal":{"status":"active"}}),
        );
        assert!(lock_unpoisoned(&sink.0).is_empty());
        notify(
            &mut mapper,
            "thread/goal/updated",
            json!({"threadId":"provider","goal":{
                "threadId":"provider","objective":" First ","status":"active","createdAt":1,"updatedAt":2
            }}),
        );
        notify(
            &mut mapper,
            "thread/goal/updated",
            json!({"threadId":"provider","goal":{
                "threadId":"provider","objective":"First","status":"blocked","createdAt":1
            }}),
        );
        notify(
            &mut mapper,
            "thread/goal/updated",
            json!({"threadId":"provider","goal":{
                "threadId":"provider","objective":"Second","status":"usageLimited","createdAt":3
            }}),
        );
        notify(
            &mut mapper,
            "thread/goal/cleared",
            json!({"threadId":"provider"}),
        );
        let events = lock_unpoisoned(&sink.0);
        assert_eq!(events.len(), 8);
        assert_eq!(events[0]["type"], "item.started");
        assert_eq!(events[0]["payload"]["action"], "set");
        assert_eq!(events[2]["type"], "item.updated");
        assert_eq!(events[2]["itemId"], events[0]["itemId"]);
        assert_eq!(events[2]["payload"]["status"], "paused");
        assert_ne!(events[4]["itemId"], events[0]["itemId"]);
        assert_eq!(events[4]["payload"]["status"], "budget_limited");
        assert_eq!(events[6]["itemId"], events[4]["itemId"]);
        assert_eq!(events[6]["payload"]["action"], "cleared");
        assert!(mapper.goal_seen);
    }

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

    #[cfg(unix)]
    #[test]
    fn provider_exit_can_release_last_handle_on_its_worker() {
        struct ExitSink {
            owner: Mutex<mpsc::Receiver<Arc<dyn ProviderSessionHandle>>>,
            done: mpsc::Sender<()>,
        }
        impl ProviderEventSink for ExitSink {
            fn on_runtime_event(&self, _: Value) {}
            fn on_exit(&self, _: Option<i32>, _: Option<&str>) {
                let handle = lock_unpoisoned(&self.owner)
                    .recv_timeout(Duration::from_secs(5))
                    .expect("handle");
                drop(handle);
                self.done.send(()).expect("exit completed");
            }
        }
        let dir = TempDir::new().expect("tempdir");
        let script = write_exec_script(&dir, "exit.sh", "#!/bin/sh\nread -r line\nexit 1\n");
        let executor = make_executor(&dir, SidecarHostConfig::new(), true);
        let (owner_tx, owner) = mpsc::channel();
        let (done, done_rx) = mpsc::channel();
        let config = ProviderSessionConfig::new(
            "claude",
            "exit-worker",
            dir.path().to_string_lossy().as_ref(),
        )
        .with_command_override(script)
        .with_args_override(Vec::new());
        let session = executor
            .open_session(
                config,
                Arc::new(ExitSink {
                    owner: Mutex::new(owner),
                    done,
                }),
            )
            .expect("session");
        session.send_prompt("turn", "fixture").expect("enqueue");
        assert!(owner_tx.send(session).is_ok());
        done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("worker released its last handle");
    }

    #[cfg(unix)]
    #[test]
    fn claude_mcp_updates_precede_prompts_and_rejection_stops_the_session() {
        let dir = TempDir::new().expect("temporary directory");
        let trace = dir.path().join("trace");
        let script = write_exec_script(
            &dir,
            "fake-claude.sh",
            r#"#!/bin/sh
set -eu
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$PORACODE_FIXTURE_TRACE"
  case "$line" in
    *'"subtype":"mcp_set_servers"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
      if [ -z "$id" ]; then exit 1; fi
      case "$line" in
        *'"rejected"'*)
          printf '{"type":"control_response","response":{"subtype":"error","request_id":"%s","error":"private-fixture-error"}}\n' "$id"
          ;;
        *)
          printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s","response":{"added":[],"removed":[],"errors":{}}}}\n' "$id"
          ;;
      esac
      ;;
    *'"type":"user"'*)
      printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"result":"ok"}'
      ;;
  esac
done
"#,
        );
        let server = |name: &str, port: u16| UserMcpServer {
            id: name.to_owned(),
            name: name.to_owned(),
            timeout_ms: 1000,
            disabled_tools: Vec::new(),
            approval_mode: None,
            transport: UserMcpTransport::Http {
                url: format!("http://127.0.0.1:{port}/mcp"),
                headers: BTreeMap::new(),
            },
        };
        let initial = vec![server("docs", 1234)];
        let mut config = ProviderSessionConfig::new(
            "claude",
            "claude-mcp-fixture",
            dir.path().to_string_lossy().as_ref(),
        )
        .with_command_override(script)
        .with_args_override(Vec::new());
        config.env.insert(
            "PORACODE_FIXTURE_TRACE".to_owned(),
            trace.to_string_lossy().into_owned(),
        );
        config.user_mcp_servers = initial.clone();
        let executor = make_executor(&dir, SidecarHostConfig::new(), true);
        let sink = CollectingSink::new();
        let session = executor
            .open_session(config, sink.clone())
            .expect("open fixture session");
        for (index, servers) in [
            initial.clone(),
            initial.clone(),
            vec![server("docs", 1235)],
            vec![],
        ]
        .iter()
        .enumerate()
        {
            session
                .start_mcp_turn("turn", "fixture prompt", &json!({}), servers, &[])
                .expect("enqueue turn");
            assert!(sink.wait_until(Duration::from_secs(5), |events| {
                events
                    .iter()
                    .filter(|event| event["type"] == "turn.completed")
                    .count()
                    > index
            }));
        }
        session
            .start_mcp_turn(
                "rejected-turn",
                "must not be sent",
                &json!({}),
                &[server("rejected", 1236)],
                &[],
            )
            .expect("enqueue rejected turn");
        assert!(sink.wait_until(Duration::from_secs(5), |events| {
            events.iter().any(|event| event["type"] == "session.exited")
                && events.iter().any(|event| {
                    event["type"] == "turn.completed"
                        && event["turnId"] == "rejected-turn"
                        && event["state"] == "failed"
                })
        }));
        session.close().expect("close session");
        assert!(
            session
                .start_mcp_turn("after-close", "must not be sent", &json!({}), &initial, &[])
                .is_err()
        );
        let trace = fs::read_to_string(trace).expect("read fixture trace");
        let frames: Vec<Value> = trace
            .lines()
            .map(|line| serde_json::from_str(line).expect("frame"))
            .collect();
        assert_eq!(frames.len(), 8);
        assert_eq!(
            frames[0]["request"]["servers"]["docs"]["url"],
            "http://127.0.0.1:1234/mcp"
        );
        assert_eq!(frames[1]["type"], "user");
        assert_eq!(frames[2]["type"], "user");
        assert_eq!(frames[3]["request"]["subtype"], "mcp_set_servers");
        assert_eq!(
            frames[3]["request"]["servers"]["docs"]["url"],
            "http://127.0.0.1:1235/mcp"
        );
        assert_eq!(frames[4]["type"], "user");
        assert_eq!(frames[5]["request"]["servers"], json!({}));
        assert_eq!(frames[6]["type"], "user");
        assert_eq!(frames[7]["request"]["subtype"], "mcp_set_servers");
        assert!(frames[7]["request"]["servers"].get("rejected").is_some());
        assert!(!trace.contains("must not be sent"));
        assert!(
            sink.snapshot()
                .iter()
                .all(|event| !event.to_string().contains("private-fixture-error"))
        );
    }

    #[test]
    fn kimi_acp_launch_passes_selected_model_before_subcommand() {
        use super::{ProviderSessionConfig, acp_manifest_args, default_class1_acp_manifests};
        let manifests = default_class1_acp_manifests();
        let kimi = manifests.iter().find(|m| m.id == "kimi").expect("kimi");
        let config = ProviderSessionConfig::new("kimi", "thread", ".")
            .with_model("kimi-code/kimi-for-coding")
            .with_reasoning_effort("low");
        assert_eq!(
            acp_manifest_args(kimi, &config),
            ["-m", "kimi-code/kimi-for-coding", "acp"]
        );
        let overridden = config.with_args_override(vec!["custom".to_owned()]);
        assert_eq!(acp_manifest_args(kimi, &overridden), ["custom"]);
        let default = ProviderSessionConfig::new("kimi", "thread", ".");
        assert_eq!(acp_manifest_args(kimi, &default), ["acp"]);
        let qwen = manifests.iter().find(|m| m.id == "qwen").expect("qwen");
        assert_eq!(
            acp_manifest_args(qwen, &default.with_model("other")),
            ["--acp"]
        );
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
        reader.deadline = Some(Instant::now() + Duration::from_millis(50));
        assert_eq!(
            reader.read(&mut [0]).expect_err("deadline").kind(),
            io::ErrorKind::TimedOut
        );
        reader.deadline = None;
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
    fn idle_json_pipe_acknowledges_partial_frames_and_releases_capacity() {
        let dir = TempDir::new().expect("tempdir");
        let execd =
            ExecdClient::new(ExecdClientConfig::direct_only(dir.path())).expect("direct execd");
        let mut params = ExecdStartParams::new(
            "test:idle-json",
            "/bin/sh",
            dir.path().to_string_lossy().as_ref(),
        );
        params.args = vec![
            "-c".into(),
            "read start; head -c 5000000 /dev/zero | tr '\\0' x; read finish; printf '\\n'".into(),
        ];
        let (mut reader, mut writer) = ExecdPipeIo::open(&execd, params)
            .expect("open pipe")
            .split();
        let (tx, _rx) = mpsc::channel();
        let _pending = install_pipe_wake(&writer.core, tx);
        writer.write_all(b"start\n").expect("start output");
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut state = lock_unpoisoned(&writer.core.state);
        while state.buf.len() < 5_000_000 {
            let remaining = deadline.saturating_duration_since(Instant::now());
            assert!(!remaining.is_zero(), "partial frame stalled");
            state = writer
                .core
                .data_cv
                .wait_timeout(state, remaining)
                .expect("wait")
                .0;
        }
        assert!(state.acked_bytes >= 4 * 1024 * 1024);
        assert_eq!(state.newlines, 0);
        drop(state);
        writer.write_all(b"finish\n").expect("finish frame");
        let mut bytes = vec![0; 5_000_001];
        reader.read_exact(&mut bytes).expect("read frame");
        assert_eq!(bytes.last(), Some(&b'\n'));
        assert!(lock_unpoisoned(&writer.core.state).buf.capacity() <= 1024 * 1024);
        let _ = writer.close();
    }

    #[cfg(unix)]
    #[test]
    fn acp_prompt_failure_preserves_exit_reason() {
        struct ExitReasonSink(mpsc::Sender<Option<String>>);
        impl ProviderEventSink for ExitReasonSink {
            fn on_runtime_event(&self, _: Value) {}
            fn on_exit(&self, _: Option<i32>, reason: Option<&str>) {
                let _ = self.0.send(reason.map(str::to_owned));
            }
        }

        let dir = TempDir::new().expect("tempdir");
        let script = write_exec_script(
            &dir,
            "failed-acp.sh",
            r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":false}}}' ;;
    *'"method":"session/new"'*)
      printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"acp-sess-1"}}' ;;
    *'"method":"session/prompt"'*) exit 1 ;;
  esac
done
"#,
        );
        let executor = make_executor(&dir, SidecarHostConfig::new(), false);
        let (tx, rx) = mpsc::channel();
        let config =
            ProviderSessionConfig::new("qwen", "failed-acp", dir.path().to_string_lossy().as_ref())
                .with_command_override(&script)
                .with_args_override(Vec::new());
        let session = executor
            .open_session(config, Arc::new(ExitReasonSink(tx)))
            .expect("open");
        session.send_prompt("turn-1", "hello").expect("enqueue");
        let reason = rx.recv_timeout(Duration::from_secs(5)).expect("exit");
        assert!(reason.is_some_and(|message| !message.is_empty()));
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
    *'"method":"turn/interrupt"'*)
      case "$line" in
        *'"turnId":"stale"'*)
          printf '%s\n' '{"jsonrpc":"2.0","id":"poracode-interrupt-stale","error":{"code":-32602,"message":"expected active turn id live but found stale"}}'
          ;;
        *'"turnId":"live"'*)
          printf '%s\n' '{"jsonrpc":"2.0","method":"turn/completed","params":{"threadId":"codex-th-1","turn":{"id":"live","status":"interrupted"}}}'
          printf '%s\n' '{"jsonrpc":"2.0","id":"poracode-interrupt-retry-live","result":{}}'
          ;;
        *) exit 1 ;;
      esac
      ;;
    *'"method":"turn/start"'*)
      case "$line" in
        *'"id":4,'*)
          printf '%s\n' '{"jsonrpc":"2.0","id":4,"result":{"turn":{"id":"stale","status":"inProgress"}}}'
          printf '%s\n' '{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"threadId":"codex-th-1","turnId":"stale","itemId":"msg-2","delta":"interrupt me"}}'
          continue
          ;;
      esac
      case "$line" in *'"model":"gpt-5.6-terra"'*) ;; *) exit 1 ;; esac
      case "$line" in *'"effort":"low"'*) ;; *) exit 1 ;; esac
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
        .with_model("initial-model")
        .with_reasoning_effort("high")
        .with_command_override(&codex_script)
        .with_args_override(Vec::new());
        let session = executor
            .open_session(cfg, sink.clone())
            .expect("open codex");
        session
            .start_turn(
                "t1",
                "hi",
                Some(&json!({"model":"gpt-5.6-terra","effort":"low"})),
            )
            .expect("prompt codex");
        assert!(sink.wait_until(Duration::from_secs(3), |evs| {
            evs.iter().any(|e| e["type"] == "turn.completed")
        }));
        assert!(
            sink.snapshot()
                .iter()
                .any(|e| { e["type"] == "content.delta" && e["delta"] == "codex ok" })
        );
        session
            .start_turn("t2", "cancel", None)
            .expect("start second turn");
        assert!(sink.wait_until(Duration::from_secs(5), |events| {
            events
                .iter()
                .any(|e| e["type"] == "content.delta" && e["delta"] == "interrupt me")
        }));
        session.interrupt(Some("t2")).expect("interrupt");
        assert!(sink.wait_until(Duration::from_secs(5), |events| {
            events
                .iter()
                .any(|e| e["type"] == "turn.completed" && e["state"] == "interrupted")
        }));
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
      printf '%s\n' '{"type":"hello","protocolVersion":4,"sidecarVersion":"test"}'
      ;;
    *'"type":"start_session"'*)
      sid=$(printf '%s' "$line" | sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p')
      printf '{"type":"session_started","sessionId":"%s"}\n' "$sid"
      ;;
    *'"type":"send_prompt"'*)
      sid=$(printf '%s' "$line" | sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p')
      tid=$(printf '%s' "$line" | sed -n 's/.*"turnId":"\([^"]*\)".*/\1/p')
      case "$line" in
        *'"mcpServers":[]'*) ;;
        *) exit 1 ;;
      esac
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
            .start_mcp_turn("turn-c1", "hello", &json!({}), &[], &[])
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
    fn sidecar_completion_releases_mapper_before_draining_followups() {
        struct FollowUp {
            bridge: OnceLock<Weak<SidecarBridgeSink>>,
            drained: AtomicBool,
        }
        impl ProviderEventSink for FollowUp {
            fn on_runtime_event(&self, _: Value) {}
            fn on_turn_completed(&self, _: &str, reason: Option<&str>) {
                assert_eq!(reason, Some("failed"));
                let bridge = self
                    .bridge
                    .get()
                    .and_then(Weak::upgrade)
                    .expect("live bridge");
                let mapper = bridge
                    .mapper
                    .try_lock()
                    .expect("mapper available for next turn");
                mapper.emit_turn_started(self, "queued");
                self.drained.store(true, Ordering::Release);
            }
        }
        let sink = Arc::new(FollowUp {
            bridge: OnceLock::new(),
            drained: AtomicBool::new(false),
        });
        let bridge = SidecarBridgeSink::new("thread", sink.clone());
        assert!(sink.bridge.set(Arc::downgrade(&bridge)).is_ok());
        bridge.on_turn_completed("session", "turn", Some("failed"));
        assert!(sink.drained.load(Ordering::Acquire));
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
        bridge.on_session_warning("s-1", "Free space before resuming.");

        let events = lock_unpoisoned(&capture.events);
        assert_eq!(events[0]["type"], "request.opened");
        assert_eq!(events[0]["threadId"], "thread-sc");
        assert_eq!(events[0]["requestId"], "req-1");
        assert_eq!(events[0]["requestType"], "tool_user_input");
        assert_eq!(events[0]["payload"], json!({ "k": 1 }));
        assert_eq!(events[1]["type"], "request.resolved");
        assert_eq!(events[1]["requestId"], "req-1");
        assert_eq!(
            events[2],
            json!({
                "type":"warning", "threadId":"thread-sc", "message":"Free space before resuming.",
                "presentation":"notice"
            })
        );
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
