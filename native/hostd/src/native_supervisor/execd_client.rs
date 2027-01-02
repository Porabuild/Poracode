//! `poracode-execd` protocol v5 client and portable direct-process / POSIX-PTY
//! fallback for `poracode-hostd`.
//!
//! When a staged `poracode-execd` binary is available (`PORACODE_EXECD_PATH`,
//! `PORACODE_EXECD_BIN`, `resources/execd/...`, or sibling to the current
//! executable), [`ExecdClient`] spawns or reconnects to `poracode-execd --serve
//! <state_dir>` with `PORACODE_EXECD_BINARY_FRAMING=1`, authenticates over its
//! private Unix domain socket / Windows named pipe via HMAC-SHA256
//! (`aws_lc_rs::hmac`), opens `"pty"` or `"pipe"` executions, decodes binary
//! frames with [`poracode_framing::FrameDecoder`] without intermediate copies,
//! renews leases, supports inventory readoption, and performs clean shutdown.
//!
//! When no `poracode-execd` binary is configured/present (or direct fallback is
//! explicitly selected), executions run behind the same handle via
//! [`DirectProcessExecution`], using a real POSIX PTY (`openpty`) for `"pty"`
//! mode and piped stdio for `"pipe"` mode.

use std::collections::BTreeMap;
use std::collections::{HashMap, HashSet};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use aws_lc_rs::hmac;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use poracode_framing::{Frame, FrameDecoder, FrameError, FrameLimit};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

mod lifecycle;
mod reconnect;
mod recovery;
mod stderr_tail;
mod survivors;
mod transport;
use reconnect::connection;
pub use survivors::Survivor;

use tokio::sync::Semaphore;
use transport::IoCommand;

pub trait ExecdRecovery: std::fmt::Debug + Send + Sync {
    fn migration_id(&self) -> &str;
    fn bind_store(&self, store_id: &str) -> Result<(), String>;
    fn commit(&self, action: &str, payload: Value) -> Result<Value, String>;
    fn read(&self, action: &str, payload: Value) -> Result<Value, String>;
}

/// `poracode-execd` wire protocol version.
pub const EXECD_PROTOCOL_VERSION: u64 = 5;
/// Maximum size of one control or binary frame payload (1 MiB).
pub const MAX_EXECD_FRAME_BYTES: usize = 1024 * 1024;
/// Maximum input bytes sent in one `input` frame (48 KiB, within the 64 KiB cap).
pub const MAX_EXECD_INPUT_CHUNK_BYTES: usize = 48 * 1024;

const MAX_EXECD_COMMANDS: usize = 4096;
const MAX_EXECD_QUEUED_BYTES: usize = 16 * 1024 * 1024;
/// Unread input one execution may hold. The executor enforces the same limit.
pub(super) const MAX_EXECD_EXECUTION_INPUT_BYTES: usize = 4 * 1024 * 1024;
const FRAME_LIMIT: FrameLimit = FrameLimit::new(MAX_EXECD_FRAME_BYTES);
const STARTUP_READY_TIMEOUT: Duration = Duration::from_secs(20);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const CONTROL_REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const SHUTDOWN_REQUEST_TIMEOUT: Duration = Duration::from_secs(2);
const LEASE_RENEWAL_INTERVAL: Duration = Duration::from_secs(5);
const SHUTDOWN_DRAIN_TIMEOUT: Duration = Duration::from_secs(6);
const DIRECT_CLOSE_GRACE: Duration = Duration::from_secs(2);

/// Execution I/O mode accepted by `execd` v5 and `DirectProcessExecution`.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum StartMode {
    #[default]
    Pty,
    Pipe,
}

impl StartMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pty => "pty",
            Self::Pipe => "pipe",
        }
    }
}

/// Authority tuple binding this host owner incarnation to `execd`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExecdAuthority {
    pub root_id: String,
    pub root_epoch: u64,
    pub authority_instance_id: String,
}

/// Expected executor identity when reconnecting directly to an existing socket.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExpectedExecdIdentity {
    pub executor_store_id: String,
    pub pid: u32,
    pub creation_ticks: String,
    pub boot_id: String,
}

/// Configuration for constructing an [`ExecdClient`].
#[derive(Clone)]
pub struct ExecdClientConfig {
    pub state_dir: PathBuf,
    pub root_id: String,
    pub authority_instance_id: String,
    pub root_epoch: u64,
    pub incarnation: u64,
    pub execd_binary: Option<PathBuf>,
    pub force_direct_fallback: bool,
    pub reconnect_endpoint: Option<String>,
    pub control_key: Option<[u8; 32]>,
    pub executor_instance_id: Option<String>,
    pub expected_identity: Option<ExpectedExecdIdentity>,
    pub recovery: Option<Arc<dyn ExecdRecovery>>,
}

impl std::fmt::Debug for ExecdClientConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ExecdClientConfig")
            .field("state_dir", &self.state_dir)
            .field("root_id", &self.root_id)
            .field("authority_instance_id", &self.authority_instance_id)
            .field("root_epoch", &self.root_epoch)
            .field("incarnation", &self.incarnation)
            .field("execd_binary", &self.execd_binary)
            .field("force_direct_fallback", &self.force_direct_fallback)
            .field("reconnect_endpoint", &self.reconnect_endpoint)
            .field("control_key", &self.control_key.map(|_| "[redacted]"))
            .field("executor_instance_id", &self.executor_instance_id)
            .field("expected_identity", &self.expected_identity)
            .field("recovery", &self.recovery)
            .finish()
    }
}

impl ExecdClientConfig {
    pub fn bind_reconnect(&mut self, binding: &Value, store_id: &str) -> Result<(), String> {
        const INVALID: &str = "Invalid managed executor binding.";
        let fields = [
            "executorInstanceId",
            "rootId",
            "pipeEndpoint",
            "controlKey",
            "highestMintedControllerIncarnation",
            "executorStoreId",
            "pid",
            "bootId",
            "creationTicks",
        ];
        if !binding
            .as_object()
            .is_some_and(|o| o.len() == fields.len() && fields.iter().all(|k| o.contains_key(*k)))
            || binding["rootId"].as_str() != Some(self.root_id.as_str())
            || binding["executorStoreId"].as_str() != Some(store_id)
            || binding["highestMintedControllerIncarnation"]
                .as_u64()
                .is_none_or(|n| !(1..=9_007_199_254_740_991).contains(&n))
        {
            return Err(INVALID.into());
        }
        let canonical_uuid = |field: &str| -> Result<String, String> {
            let text = binding[field].as_str().ok_or(INVALID)?;
            let id = Uuid::parse_str(text).map_err(|_| INVALID)?;
            if id.is_nil() || id.to_string() != text {
                return Err(INVALID.into());
            }
            Ok(text.to_owned())
        };
        let executor = canonical_uuid("executorInstanceId")?;
        let store = canonical_uuid("executorStoreId")?;
        let boot_id = canonical_uuid("bootId")?;
        if store != store_id || canonical_uuid("rootId")? != self.root_id {
            return Err(INVALID.into());
        }
        let endpoint = select_endpoint(&self.state_dir, &self.root_id, &executor);
        if endpoint.is_empty() || binding["pipeEndpoint"].as_str() != Some(endpoint.as_str()) {
            return Err(INVALID.into());
        }
        let key_text = binding["controlKey"].as_str().ok_or(INVALID)?;
        let key = decode_hex_32(key_text)
            .filter(|key| to_hex_lower(key) == key_text && key.iter().any(|b| *b != 0))
            .ok_or(INVALID)?;
        let pid = binding["pid"]
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .filter(|n| *n > 0)
            .ok_or(INVALID)?;
        let creation = binding["creationTicks"]
            .as_str()
            .filter(|s| {
                !s.starts_with('0')
                    && s.len() <= 20
                    && s.bytes().all(|b| b.is_ascii_digit())
                    && s.parse::<u64>().is_ok()
            })
            .ok_or(INVALID)?;
        let identity = ExpectedExecdIdentity {
            executor_store_id: store,
            pid,
            creation_ticks: creation.to_owned(),
            boot_id,
        };
        self.reconnect_endpoint = Some(endpoint);
        self.control_key = Some(key);
        self.executor_instance_id = Some(executor);
        self.expected_identity = Some(identity);
        Ok(())
    }

    fn protocol_version(&self) -> u64 {
        if self.recovery.is_some() {
            6
        } else {
            EXECD_PROTOCOL_VERSION
        }
    }

    /// Minimal configuration for local or test use; auto-discovers `poracode-execd`
    /// unless `force_direct_fallback` is set.
    pub fn new(state_dir: impl Into<PathBuf>) -> Self {
        Self {
            state_dir: state_dir.into(),
            root_id: Uuid::new_v4().to_string(),
            authority_instance_id: Uuid::new_v4().to_string(),
            root_epoch: 1,
            incarnation: 1,
            execd_binary: None,
            force_direct_fallback: false,
            reconnect_endpoint: None,
            control_key: None,
            executor_instance_id: None,
            expected_identity: None,
            recovery: None,
        }
    }

    /// Force direct-process / POSIX-PTY fallback without spawning `poracode-execd`.
    pub fn direct_only(state_dir: impl Into<PathBuf>) -> Self {
        let mut cfg = Self::new(state_dir);
        cfg.force_direct_fallback = true;
        cfg
    }
}

/// Launch parameters for starting a controlled `"pty"` or `"pipe"` execution.
#[derive(Clone, Debug)]
pub struct ExecdStartParams {
    pub scope_key: String,
    pub command: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub env: BTreeMap<String, String>,
    /// Supplied only by this host's hook ingress, never inherited.
    pub(super) hook_secret: Option<String>,
    pub cols: u16,
    pub rows: u16,
    pub mode: StartMode,
    /// Pipe mode only: join stderr to stdout. An executor that predates the
    /// capability keeps discarding stderr.
    pub merge_stderr: bool,
    /// Pipe mode only: keep the newest stderr for
    /// [`ExecdExecutionHandle::take_stderr_tail`]. An executor that predates the
    /// capability keeps discarding it, and `merge_stderr` wins over this.
    pub tail_stderr: bool,
    pub status_rules: Option<Vec<Value>>,
    pub auto_response_rules: Option<Vec<Value>>,
}

impl ExecdStartParams {
    pub fn new(
        scope_key: impl Into<String>,
        command: impl Into<String>,
        cwd: impl Into<String>,
    ) -> Self {
        Self {
            scope_key: scope_key.into(),
            command: command.into(),
            args: Vec::new(),
            cwd: cwd.into(),
            env: BTreeMap::new(),
            hook_secret: None,
            cols: 120,
            rows: 30,
            mode: StartMode::Pty,
            merge_stderr: false,
            tail_stderr: false,
            status_rules: None,
            auto_response_rules: None,
        }
    }
}

/// The wire name of a start mode. Executors reject a mode they do not know.
fn start_mode_name(
    params: &ExecdStartParams,
    merges_stderr: bool,
    tails_stderr: bool,
) -> &'static str {
    if params.mode != StartMode::Pipe {
        params.mode.as_str()
    } else if params.merge_stderr && merges_stderr {
        "pipe-merged"
    } else if params.tail_stderr && !params.merge_stderr && tails_stderr {
        "pipe-tail"
    } else {
        params.mode.as_str()
    }
}

/// Borrowed stream-authority commit coordinates for one output chunk.
#[derive(Clone, Copy, Debug)]
pub struct ExecdStreamCommit<'a> {
    pub execution_generation_id: &'a str,
    pub stream_generation_id: &'a str,
    pub scope_key: &'a str,
    pub root_id: &'a str,
    pub high_water_byte: u64,
}

/// One output chunk delivered with zero extra payload copy from the transport.
#[derive(Clone, Copy, Debug)]
pub struct ExecdOutputChunk<'a> {
    pub from_byte: u64,
    pub to_byte: u64,
    pub data: &'a [u8],
    pub stream_commit: Option<ExecdStreamCommit<'a>>,
}

pub type OutputCallback = Arc<dyn Fn(ExecdOutputChunk<'_>) + Send + Sync>;
pub type JsonEventCallback = Arc<dyn Fn(&Value) + Send + Sync>;
pub type ExitCallback = Arc<dyn Fn(Option<i32>) + Send + Sync>;
pub type ErrorCallback = Arc<dyn Fn(&str) + Send + Sync>;

/// Callbacks invoked as execution output, OSC, status, or exit events arrive.
#[derive(Clone)]
pub struct ExecutionCallbacks {
    pub on_output: OutputCallback,
    pub on_osc: Option<JsonEventCallback>,
    pub on_status: Option<JsonEventCallback>,
    pub on_auto_response: Option<JsonEventCallback>,
    pub on_exit: ExitCallback,
    pub on_start_unconfirmed: Option<Arc<dyn Fn() + Send + Sync>>,
    pub on_retired: Option<Arc<dyn Fn() + Send + Sync>>,
    pub on_error: Option<ErrorCallback>,
}

impl ExecutionCallbacks {
    pub fn new(
        on_output: impl Fn(ExecdOutputChunk<'_>) + Send + Sync + 'static,
        on_exit: impl Fn(Option<i32>) + Send + Sync + 'static,
    ) -> Self {
        Self {
            on_output: Arc::new(on_output),
            on_osc: None,
            on_status: None,
            on_auto_response: None,
            on_exit: Arc::new(on_exit),
            on_start_unconfirmed: None,
            on_retired: None,
            on_error: None,
        }
    }
}

/// One item reported in `execd` `barrier` or `inventory` replies.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct ExecdInventoryItem {
    pub operation_id: String,
    pub operation_seq: u64,
    pub execution_generation_id: String,
    pub lease_id: String,
    pub scope_key: String,
    pub state: String,
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub creation_ticks: Option<String>,
    #[serde(default)]
    pub job_name: Option<String>,
    #[serde(default)]
    pub remaining_lease_ms: Option<u64>,
    #[serde(default)]
    pub exit_code: Option<i64>,
    #[serde(default)]
    pub final_from_byte: Option<u64>,
    #[serde(default)]
    pub final_to_byte: Option<u64>,
    pub proof: Value,
}

/// Inventory reply returned by `ExecdClient::inventory`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExecdInventory {
    pub executor_store_id: String,
    pub highest_accepted_epoch: u64,
    pub highest_admitted_operation_seq: u64,
    pub items: Vec<ExecdInventoryItem>,
}

/// Readoption confirmation returned by `ExecdClient::readopt`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExecdReadopted {
    pub operation_id: String,
    pub operation_seq: u64,
    pub execution_generation_id: String,
    pub lease_id: String,
    pub stream_generation_id: String,
    pub retained_from_byte: u64,
    pub retained_to_byte: u64,
    pub disconnect_byte: u64,
    pub replay_from_byte: u64,
    pub continuity: String,
    pub highest_input_seq: u64,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Clone, Debug)]
struct ServiceIdentity {
    from_service_ready: bool,
    executor_instance_id: String,
    executor_store_id: String,
    pid: u32,
    creation_ticks: String,
    boot_id: String,
    highest_accepted_epoch: u64,
    highest_admitted_operation_seq: u64,
    endpoint: String,
    control_key: [u8; 32],
}

/// Streaming wire decoder supporting `poracode-execd` binary framing (`0x01`
/// JSON and `0x02` raw PTY output) with one-copy buffer retention, plus
/// newline-delimited JSON frames during or outside binary mode.
pub struct ExecdWireDecoder {
    binary: FrameDecoder,
}

impl Default for ExecdWireDecoder {
    fn default() -> Self {
        Self::new()
    }
}

/// One decoded wire frame borrowing its bytes from [`ExecdWireDecoder`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DecodedWireFrame<'a> {
    Json(&'a [u8]),
    PtyOutput {
        execution_generation_id: &'a str,
        from_byte: u64,
        to_byte: u64,
        data: &'a [u8],
    },
}

impl ExecdWireDecoder {
    pub const fn new() -> Self {
        Self {
            binary: FrameDecoder::new(FRAME_LIMIT),
        }
    }

    pub fn buffered_len(&self) -> usize {
        self.binary.buffered_len()
    }

    /// Append raw transport bytes to the decoder's retained buffer.
    pub fn push(&mut self, bytes: &[u8]) {
        self.binary.push(bytes);
    }

    /// Decode the next complete binary frame (`Frame::Json` or `Frame::PtyOutput`).
    pub fn next_binary(&mut self) -> Result<Option<DecodedWireFrame<'_>>, FrameError> {
        let Some(frame) = self.binary.next()? else {
            return Ok(None);
        };
        Ok(Some(match frame {
            Frame::Json(payload) => DecodedWireFrame::Json(payload),
            Frame::PtyOutput(output) => DecodedWireFrame::PtyOutput {
                execution_generation_id: output.exec_id,
                from_byte: output.from_byte,
                to_byte: output.to_byte,
                data: output.data,
            },
        }))
    }
}

/// Build the exact `execd-v3` authentication transcript shared by client & daemon.
#[allow(clippy::too_many_arguments)]
pub fn compute_connect_transcript(
    challenge_line: &[u8],
    endpoint: &str,
    root_id: &str,
    root_epoch: u64,
    authority_instance_id: &str,
    incarnation: u64,
    client_nonce: &str,
) -> Vec<u8> {
    let epoch_str = root_epoch.to_string();
    let inc_str = incarnation.to_string();
    let fields: [&[u8]; 8] = [
        b"execd-v3",
        challenge_line,
        endpoint.as_bytes(),
        root_id.as_bytes(),
        epoch_str.as_bytes(),
        authority_instance_id.as_bytes(),
        inc_str.as_bytes(),
        client_nonce.as_bytes(),
    ];
    let total: usize = fields.iter().map(|f| f.len() + 1).sum();
    let mut transcript = Vec::with_capacity(total);
    for field in fields {
        transcript.extend_from_slice(field);
        transcript.push(0);
    }
    transcript
}

fn compute_recovery_transcript(migration_id: &str, v5: &[u8]) -> Vec<u8> {
    let mut transcript = b"execd-v6\0".to_vec();
    transcript.extend_from_slice(migration_id.as_bytes());
    transcript.push(0);
    transcript.extend_from_slice(&v5[b"execd-v3\0".len()..]);
    transcript
}

/// Compute lowercase-hex HMAC-SHA256 using `aws_lc_rs::hmac`.
pub fn sign_hmac_sha256_hex(key_bytes: &[u8; 32], message: &[u8]) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA256, key_bytes);
    let tag = hmac::sign(&key, message);
    to_hex_lower(tag.as_ref())
}

/// Constant-time verification of a 64-char hex HMAC-SHA256 tag via `aws_lc_rs::hmac`.
pub fn verify_hmac_sha256_hex(key_bytes: &[u8; 32], message: &[u8], proof_hex: &str) -> bool {
    let Some(proof_bytes) = decode_hex_32(proof_hex) else {
        return false;
    };
    let key = hmac::Key::new(hmac::HMAC_SHA256, key_bytes);
    hmac::verify(&key, message, &proof_bytes).is_ok()
}

fn to_hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    out
}

fn decode_hex_32(value: &str) -> Option<[u8; 32]> {
    if value.len() != 64 || !value.is_ascii() {
        return None;
    }
    let mut out = [0u8; 32];
    for (idx, slot) in out.iter_mut().enumerate() {
        *slot = u8::from_str_radix(&value[idx * 2..idx * 2 + 2], 16).ok()?;
    }
    Some(out)
}

fn random_hex(bytes_len: usize) -> Result<String, String> {
    let mut buf = vec![0u8; bytes_len];
    getrandom::fill(&mut buf).map_err(|e| format!("random bytes failed: {e}"))?;
    Ok(to_hex_lower(&buf))
}

fn random_key_32() -> Result<[u8; 32], String> {
    let mut key = [0u8; 32];
    getrandom::fill(&mut key).map_err(|e| format!("random key failed: {e}"))?;
    Ok(key)
}

fn execd_binary_name() -> &'static str {
    if cfg!(windows) {
        "poracode-execd.exe"
    } else {
        "poracode-execd"
    }
}

fn execd_target_triple() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => Some("win32-x64"),
        ("windows", "aarch64") => Some("win32-arm64"),
        ("macos", "x86_64") => Some("darwin-x64"),
        ("macos", "aarch64") => Some("darwin-arm64"),
        ("linux", "x86_64") => Some("linux-x64"),
        ("linux", "aarch64") => Some("linux-arm64"),
        _ => None,
    }
}

fn is_executable_file(path: &Path) -> bool {
    path.is_file()
}

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[cfg(windows)]
fn terminate_windows_pid(pid: u32) {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_TERMINATE, TerminateProcess};
    if pid == 0 {
        return;
    }
    // SAFETY: `pid` belongs to the live direct child process spawned by this instance.
    unsafe {
        if let Ok(handle) = OpenProcess(PROCESS_TERMINATE, false, pid) {
            let _ = TerminateProcess(handle, 1);
            let _ = CloseHandle(handle);
        }
    }
}

// ---------------------------------------------------------------------------
// Portable DirectProcessExecution (POSIX openpty / piped child)
// ---------------------------------------------------------------------------

struct DirectInner {
    pid: Option<u32>,
    #[cfg(target_os = "linux")]
    pty_custody_confirmed: Option<bool>,
    #[cfg(unix)]
    master_fd: Option<i32>,
    #[cfg(unix)]
    writer: Option<std::fs::File>,
    #[cfg(not(unix))]
    writer: Option<std::process::ChildStdin>,
    exited: bool,
    exit_code: Option<i32>,
    closing: bool,
}

#[cfg(target_os = "linux")]
impl DirectInner {
    fn pty_retired(&self) -> bool {
        self.exited && self.exit_code.is_some() && self.pty_custody_confirmed == Some(true)
    }
}

/// Portable direct-child / POSIX-PTY execution used when no `poracode-execd`
/// binary is available.
pub struct DirectProcessExecution {
    execution_generation_id: String,
    stream_generation_id: String,
    scope_key: String,
    mode: StartMode,
    state: Arc<(Mutex<DirectInner>, Condvar)>,
    worker_handles: Mutex<Vec<JoinHandle<()>>>,
    stderr: Option<stderr_tail::StderrRing>,
}

impl DirectProcessExecution {
    pub fn spawn(
        params: &ExecdStartParams,
        execution_generation_id: String,
        callbacks: ExecutionCallbacks,
    ) -> Result<Arc<Self>, String> {
        let stream_generation_id = Uuid::new_v4().to_string();
        #[cfg(unix)]
        {
            Self::spawn_unix(
                params,
                execution_generation_id,
                stream_generation_id,
                callbacks,
            )
        }
        #[cfg(not(unix))]
        {
            Self::spawn_non_unix(
                params,
                execution_generation_id,
                stream_generation_id,
                callbacks,
            )
        }
    }

    pub fn execution_generation_id(&self) -> &str {
        &self.execution_generation_id
    }

    pub fn stream_generation_id(&self) -> &str {
        &self.stream_generation_id
    }

    pub fn scope_key(&self) -> &str {
        &self.scope_key
    }

    pub fn mode(&self) -> StartMode {
        self.mode
    }

    pub fn pid(&self) -> Option<u32> {
        lock_unpoisoned(&self.state.0).pid
    }

    pub fn write_input(&self, data: &[u8]) -> Result<(), String> {
        if data.is_empty() {
            return Ok(());
        }
        #[cfg(unix)]
        {
            let mut writer_clone = {
                let guard = lock_unpoisoned(&self.state.0);
                if guard.closing || guard.exited {
                    return Err("Terminal execution has already closed or exited.".to_owned());
                }
                guard
                    .writer
                    .as_ref()
                    .ok_or_else(|| "Execution input writer is unavailable.".to_owned())?
                    .try_clone()
                    .map_err(|e| format!("Failed to access execution writer: {e}"))?
            };
            writer_clone
                .write_all(data)
                .and_then(|()| writer_clone.flush())
                .map_err(|e| format!("Failed to write to execution input: {e}"))
        }
        #[cfg(not(unix))]
        {
            let mut guard = lock_unpoisoned(&self.state.0);
            if guard.closing || guard.exited {
                return Err("Terminal execution has already closed or exited.".to_owned());
            }
            let writer = guard
                .writer
                .as_mut()
                .ok_or_else(|| "Execution input writer is unavailable.".to_owned())?;
            writer
                .write_all(data)
                .and_then(|()| writer.flush())
                .map_err(|e| format!("Failed to write to execution input: {e}"))
        }
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
        if cols == 0 || rows == 0 || cols > 32_767 || rows > 32_767 {
            return Err("Invalid terminal dimensions.".to_owned());
        }
        if self.mode != StartMode::Pty {
            return Ok(());
        }
        #[cfg(unix)]
        {
            let guard = lock_unpoisoned(&self.state.0);
            if guard.exited || guard.closing {
                return Ok(());
            }
            let Some(fd) = guard.master_fd else {
                return Ok(());
            };
            let ws = libc::winsize {
                ws_row: rows,
                ws_col: cols,
                ws_xpixel: 0,
                ws_ypixel: 0,
            };
            // SAFETY: `fd` is an open PTY master owned by this live execution
            // until exit/close drops `writer` and clears `master_fd`.
            let rc = unsafe { libc::ioctl(fd, libc::TIOCSWINSZ as _, &ws) };
            if rc != 0 {
                return Err(format!(
                    "Failed to resize PTY: {}",
                    io::Error::last_os_error()
                ));
            }
            Ok(())
        }
        #[cfg(not(unix))]
        {
            let _ = (cols, rows);
            Ok(())
        }
    }

    pub fn signal(&self, sig: i32) -> Result<(), String> {
        #[cfg(target_os = "linux")]
        if self.mode == StartMode::Pty {
            let guard = lock_unpoisoned(&self.state.0);
            let Some(pid) = guard.pid else {
                return Ok(());
            };
            if poracode_terminal::linux_session::scan_session(pid, Some(sig)).is_err() {
                let _ = poracode_terminal::linux_session::signal_owned_group(pid, sig);
                return Err("Could not verify PTY session signaling.".to_owned());
            }
            return Ok(());
        }
        #[cfg(unix)]
        {
            let pid = lock_unpoisoned(&self.state.0).pid;
            let Some(pid) = pid else {
                return Ok(());
            };
            if pid > 1 {
                // SAFETY: `pid` is the live child/session leader owned by this
                // execution before `wait` clears it on exit.
                unsafe {
                    libc::kill(-(pid as libc::pid_t), sig as libc::c_int);
                    libc::kill(pid as libc::pid_t, sig as libc::c_int);
                }
            }
            Ok(())
        }
        #[cfg(not(unix))]
        {
            #[cfg(windows)]
            if sig != 0 {
                let pid = lock_unpoisoned(&self.state.0).pid;
                if let Some(pid) = pid {
                    terminate_windows_pid(pid);
                }
            }
            #[cfg(not(windows))]
            let _ = sig;
            Ok(())
        }
    }

    pub fn close(&self) -> Result<bool, String> {
        let already_exited = {
            let mut guard = lock_unpoisoned(&self.state.0);
            guard.closing = true;
            guard.writer.take();
            guard.exited
        };
        if !already_exited {
            #[cfg(unix)]
            let _ = self.signal(libc::SIGTERM);
            let deadline = Instant::now() + DIRECT_CLOSE_GRACE;
            let mut guard = lock_unpoisoned(&self.state.0);
            while !guard.exited {
                let now = Instant::now();
                if now >= deadline {
                    break;
                }
                let (next, _) = self
                    .state
                    .1
                    .wait_timeout(guard, deadline.saturating_duration_since(now))
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                guard = next;
            }
            if !guard.exited {
                drop(guard);
                #[cfg(unix)]
                let _ = self.signal(libc::SIGKILL);
                #[cfg(windows)]
                let _ = self.signal(1);
                let kill_deadline = Instant::now() + Duration::from_secs(2);
                let mut guard = lock_unpoisoned(&self.state.0);
                while !guard.exited {
                    let now = Instant::now();
                    if now >= kill_deadline {
                        break;
                    }
                    let (next, _) = self
                        .state
                        .1
                        .wait_timeout(guard, kill_deadline.saturating_duration_since(now))
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    guard = next;
                }
            }
        }
        #[cfg(target_os = "linux")]
        if self.mode == StartMode::Pty {
            let mut list = lock_unpoisoned(&self.worker_handles);
            let mut pending = Vec::new();
            for handle in list.drain(..) {
                if handle.is_finished() {
                    let _ = handle.join();
                } else {
                    pending.push(handle);
                }
            }
            *list = pending;
            let guard = lock_unpoisoned(&self.state.0);
            return Ok(guard.pty_retired());
        }
        let handles: Vec<JoinHandle<()>> = {
            let mut list = lock_unpoisoned(&self.worker_handles);
            std::mem::take(&mut *list)
        };
        for handle in handles {
            let _ = handle.join();
        }
        Ok(lock_unpoisoned(&self.state.0).exited)
    }

    #[cfg(unix)]
    fn spawn_unix(
        params: &ExecdStartParams,
        execution_generation_id: String,
        stream_generation_id: String,
        callbacks: ExecutionCallbacks,
    ) -> Result<Arc<Self>, String> {
        use std::os::unix::io::{FromRawFd, RawFd};
        use std::os::unix::process::CommandExt;

        let cwd = if params.cwd.is_empty() {
            std::env::current_dir()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|_| "/tmp".to_owned())
        } else {
            params.cwd.clone()
        };

        if params.mode == StartMode::Pty {
            let cols = params.cols.clamp(1, 32_767);
            let rows = params.rows.clamp(1, 32_767);
            let ws = libc::winsize {
                ws_row: rows,
                ws_col: cols,
                ws_xpixel: 0,
                ws_ypixel: 0,
            };
            let mut master_fd: RawFd = -1;
            let mut slave_fd: RawFd = -1;
            // SAFETY: `openpty` writes valid file descriptors on success (0).
            let rc = unsafe {
                #[cfg(target_os = "linux")]
                let ws_ptr: *const libc::winsize = &ws;
                #[cfg(not(target_os = "linux"))]
                let mut ws_mut = ws;
                #[cfg(not(target_os = "linux"))]
                let ws_ptr: *mut libc::winsize = &mut ws_mut;
                libc::openpty(
                    &mut master_fd,
                    &mut slave_fd,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    ws_ptr,
                )
            };
            if rc != 0 || master_fd < 0 || slave_fd < 0 {
                if master_fd >= 0 {
                    // SAFETY: closing invalidly paired fd returned by openpty.
                    unsafe { libc::close(master_fd) };
                }
                if slave_fd >= 0 {
                    // SAFETY: closing invalidly paired fd returned by openpty.
                    unsafe { libc::close(slave_fd) };
                }
                return Err(format!("openpty failed: {}", io::Error::last_os_error()));
            }
            // SAFETY: `master_fd` and `slave_fd` were just created by `openpty`.
            unsafe {
                let _ = libc::fcntl(master_fd, libc::F_SETFD, libc::FD_CLOEXEC);
                let _ = libc::fcntl(slave_fd, libc::F_SETFD, libc::FD_CLOEXEC);
                let _ = libc::ioctl(slave_fd, libc::TIOCSWINSZ as _, &ws);
            }
            // SAFETY: `master_fd` is exclusively owned here and closed via `File`.
            let master_file = unsafe { std::fs::File::from_raw_fd(master_fd) };
            let reader_file = match master_file.try_clone() {
                Ok(cloned) => cloned,
                Err(error) => {
                    // SAFETY: `slave_fd` is still open in the parent on error.
                    unsafe { libc::close(slave_fd) };
                    return Err(format!("Failed to clone PTY master: {error}"));
                }
            };

            let mut cmd = Command::new(&params.command);
            cmd.args(&params.args)
                .current_dir(&cwd)
                .env_clear()
                .envs(&params.env);
            // SAFETY: `pre_exec` runs between fork and exec in the child; it
            // calls only async-signal-safe POSIX functions (`setsid`, `ioctl`,
            // `dup2`, `close`, `signal`) on `slave_fd` / `master_fd`.
            unsafe {
                cmd.pre_exec(move || {
                    if libc::setsid() == -1 {
                        return Err(io::Error::last_os_error());
                    }
                    let _ = libc::ioctl(slave_fd, libc::TIOCSCTTY as _, 0);
                    if libc::dup2(slave_fd, 0) == -1
                        || libc::dup2(slave_fd, 1) == -1
                        || libc::dup2(slave_fd, 2) == -1
                    {
                        return Err(io::Error::last_os_error());
                    }
                    if slave_fd > 2 {
                        libc::close(slave_fd);
                    }
                    if master_fd > 2 {
                        libc::close(master_fd);
                    }
                    for sig in [
                        libc::SIGHUP,
                        libc::SIGINT,
                        libc::SIGQUIT,
                        libc::SIGPIPE,
                        libc::SIGTERM,
                    ] {
                        libc::signal(sig, libc::SIG_DFL);
                    }
                    Ok(())
                });
            }

            let spawn_res = cmd.spawn();
            // SAFETY: parent must close its copy of `slave_fd` immediately so
            // reading `master` sees EOF when the child exits.
            unsafe { libc::close(slave_fd) };
            let child = match spawn_res {
                Ok(child) => child,
                Err(error) => {
                    return Err(format!(
                        "Failed to spawn PTY command {}: {error}",
                        params.command
                    ));
                }
            };
            let pid = child.id();
            let state = Arc::new((
                Mutex::new(DirectInner {
                    pid: Some(pid),
                    #[cfg(target_os = "linux")]
                    pty_custody_confirmed: Some(false),
                    master_fd: Some(master_fd),
                    writer: Some(master_file),
                    exited: false,
                    exit_code: None,
                    closing: false,
                }),
                Condvar::new(),
            ));
            let exec = Arc::new(Self {
                execution_generation_id,
                stream_generation_id,
                scope_key: params.scope_key.clone(),
                mode: StartMode::Pty,
                state: Arc::clone(&state),
                worker_handles: Mutex::new(Vec::new()),
                stderr: None,
            });

            let child_exited = Arc::new(AtomicBool::new(false));
            let reader_exited = Arc::clone(&child_exited);
            let reader_callbacks = callbacks.clone();
            let reader_handle = thread::Builder::new()
                .name("direct-pty-read".to_owned())
                .spawn(move || {
                    use std::os::unix::io::AsRawFd;
                    let mut reader = reader_file;
                    let mut buf = [0u8; 16 * 1024];
                    let mut cursor: u64 = 0;
                    #[cfg(target_os = "linux")]
                    let mut drain_deadline = None;
                    loop {
                        #[cfg(target_os = "linux")]
                        if reader_exited.load(Ordering::Acquire) {
                            let deadline = *drain_deadline
                                .get_or_insert_with(|| Instant::now() + Duration::from_millis(250));
                            if Instant::now() >= deadline {
                                break;
                            }
                        }
                        let mut pfd = libc::pollfd {
                            fd: reader.as_raw_fd(),
                            events: libc::POLLIN | libc::POLLHUP,
                            revents: 0,
                        };
                        // SAFETY: `pfd` points to a valid stack `pollfd` for a single descriptor.
                        let ready = unsafe { libc::poll(&mut pfd, 1, 50) };
                        if ready < 0 {
                            let err = io::Error::last_os_error();
                            if err.kind() == io::ErrorKind::Interrupted {
                                continue;
                            }
                            break;
                        }
                        if ready == 0 {
                            if reader_exited.load(Ordering::Acquire) {
                                break;
                            }
                            continue;
                        }
                        if (pfd.revents & libc::POLLIN) != 0 {
                            match reader.read(&mut buf) {
                                Ok(0) => break,
                                Ok(n) => {
                                    let from = cursor;
                                    cursor = cursor.saturating_add(n as u64);
                                    (reader_callbacks.on_output)(ExecdOutputChunk {
                                        from_byte: from,
                                        to_byte: cursor,
                                        data: &buf[..n],
                                        stream_commit: None,
                                    });
                                }
                                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                                Err(_) => break,
                            }
                        } else if (pfd.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL))
                            != 0
                            || reader_exited.load(Ordering::Acquire)
                        {
                            break;
                        }
                    }
                })
                .map_err(|e| format!("Failed to spawn PTY reader thread: {e}"))?;

            let wait_state = Arc::clone(&state);
            let wait_callbacks = callbacks;
            let wait_handle = thread::Builder::new()
                .name("direct-pty-wait".to_owned())
                .spawn(move || {
                    let mut child = child;
                    #[cfg(target_os = "linux")]
                    let (code, confirmed) = {
                        let observed =
                            poracode_terminal::linux_session::wait_for_exit_unreaped(pid as i32);
                        let mut guard = lock_unpoisoned(&wait_state.0);
                        let mut confirmed = false;
                        if observed.is_ok() {
                            let deadline = Instant::now() + DIRECT_CLOSE_GRACE;
                            let mut empty = false;
                            while Instant::now() < deadline {
                                match poracode_terminal::linux_session::scan_session(
                                    pid,
                                    Some(libc::SIGKILL),
                                ) {
                                    Ok(false) if empty => {
                                        confirmed = true;
                                        break;
                                    }
                                    Ok(false) => empty = true,
                                    Ok(true) => empty = false,
                                    Err(_) => {
                                        let _ =
                                            poracode_terminal::linux_session::signal_owned_group(
                                                pid,
                                                libc::SIGKILL,
                                            );
                                        break;
                                    }
                                }
                                thread::sleep(Duration::from_millis(25));
                            }
                        }
                        guard.pid = None;
                        guard.pty_custody_confirmed = Some(confirmed);
                        drop(guard);
                        let code = wait_child_exit_code(&mut child);
                        (code, confirmed && code.is_some())
                    };
                    #[cfg(not(target_os = "linux"))]
                    let code = wait_child_exit_code(&mut child);
                    child_exited.store(true, Ordering::Release);
                    // Wait for the PTY reader to drain buffered output before
                    // publishing the terminal exit event.
                    let _ = reader_handle.join();
                    let mut guard = lock_unpoisoned(&wait_state.0);
                    guard.writer.take();
                    guard.master_fd = None;
                    guard.pid = None;
                    guard.exited = true;
                    guard.exit_code = code;
                    wait_state.1.notify_all();
                    drop(guard);
                    #[cfg(target_os = "linux")]
                    if !confirmed {
                        if let Some(on_error) = &wait_callbacks.on_error {
                            on_error("PTY session retirement could not be confirmed.");
                        }
                        return;
                    }
                    (wait_callbacks.on_exit)(code);
                })
                .map_err(|e| format!("Failed to spawn PTY waiter thread: {e}"))?;

            lock_unpoisoned(&exec.worker_handles).push(wait_handle);
            Ok(exec)
        } else {
            let mut cmd = Command::new(&params.command);
            cmd.args(&params.args)
                .current_dir(&cwd)
                .env_clear()
                .envs(&params.env)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(if params.merge_stderr || params.tail_stderr {
                    Stdio::piped()
                } else {
                    Stdio::null()
                });
            // SAFETY: `pre_exec` puts the child in its own session so group
            // signaling works cleanly.
            unsafe {
                cmd.pre_exec(|| {
                    let _ = libc::setsid();
                    Ok(())
                });
            }
            let mut child = cmd
                .spawn()
                .map_err(|e| format!("Failed to spawn pipe command {}: {e}", params.command))?;
            let pid = child.id();
            let stdin = child.stdin.take();
            let stdout = child.stdout.take();
            let mut stderr = child.stderr.take();
            let kept_stderr =
                (params.tail_stderr && !params.merge_stderr).then(stderr_tail::StderrRing::default);
            if let Some(ring) = &kept_stderr
                && let Some(errors) = stderr.take()
            {
                ring.drain(errors);
            }
            #[cfg(unix)]
            let writer_file = stdin.map(|s| {
                use std::os::unix::io::{FromRawFd, IntoRawFd};
                // SAFETY: transferring ownership of `ChildStdin`'s fd to `File`.
                unsafe { std::fs::File::from_raw_fd(s.into_raw_fd()) }
            });

            let state = Arc::new((
                Mutex::new(DirectInner {
                    pid: Some(pid),
                    #[cfg(target_os = "linux")]
                    pty_custody_confirmed: None,
                    master_fd: None,
                    writer: writer_file,
                    exited: false,
                    exit_code: None,
                    closing: false,
                }),
                Condvar::new(),
            ));
            let exec = Arc::new(Self {
                execution_generation_id,
                stream_generation_id,
                scope_key: params.scope_key.clone(),
                mode: StartMode::Pipe,
                state: Arc::clone(&state),
                worker_handles: Mutex::new(Vec::new()),
                stderr: kept_stderr,
            });

            let cursor = Arc::new(Mutex::new(0u64));
            let mut reader_handles = Vec::new();
            if let Some(out) = stdout {
                let cb = callbacks.clone();
                let c = Arc::clone(&cursor);
                if let Ok(h) = thread::Builder::new()
                    .name("direct-pipe-stdout".to_owned())
                    .spawn(move || pump_pipe_reader(out, cb, c))
                {
                    reader_handles.push(h);
                }
            }
            if let Some(err) = stderr {
                let cb = callbacks.clone();
                let c = Arc::clone(&cursor);
                if let Ok(h) = thread::Builder::new()
                    .name("direct-pipe-stderr".to_owned())
                    .spawn(move || pump_pipe_reader(err, cb, c))
                {
                    reader_handles.push(h);
                }
            }
            let wait_state = Arc::clone(&state);
            let wait_callbacks = callbacks;
            let wait_handle = thread::Builder::new()
                .name("direct-pipe-wait".to_owned())
                .spawn(move || {
                    let mut child = child;
                    let code = wait_child_exit_code(&mut child);
                    for h in reader_handles {
                        let _ = h.join();
                    }
                    let mut guard = lock_unpoisoned(&wait_state.0);
                    guard.writer.take();
                    guard.pid = None;
                    guard.exited = true;
                    guard.exit_code = code;
                    wait_state.1.notify_all();
                    drop(guard);
                    (wait_callbacks.on_exit)(code);
                })
                .map_err(|e| format!("Failed to spawn pipe waiter thread: {e}"))?;

            lock_unpoisoned(&exec.worker_handles).push(wait_handle);
            Ok(exec)
        }
    }

    #[cfg(not(unix))]
    fn spawn_non_unix(
        params: &ExecdStartParams,
        execution_generation_id: String,
        stream_generation_id: String,
        callbacks: ExecutionCallbacks,
    ) -> Result<Arc<Self>, String> {
        let keeps_stderr =
            params.mode == StartMode::Pipe && params.tail_stderr && !params.merge_stderr;
        let mut cmd = Command::new(&params.command);
        cmd.args(&params.args)
            .current_dir(&params.cwd)
            .env_clear()
            .envs(&params.env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(
                if params.mode == StartMode::Pipe && !params.merge_stderr && !keeps_stderr {
                    Stdio::null()
                } else {
                    Stdio::piped()
                },
            );
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(super::binary_exec::CREATE_NO_WINDOW);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn command {}: {e}", params.command))?;
        let pid = child.id();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let mut stderr = child.stderr.take();
        let kept_stderr = keeps_stderr.then(stderr_tail::StderrRing::default);
        if let Some(ring) = &kept_stderr
            && let Some(errors) = stderr.take()
        {
            ring.drain(errors);
        }
        let state = Arc::new((
            Mutex::new(DirectInner {
                pid: Some(pid),
                writer: stdin,
                exited: false,
                exit_code: None,
                closing: false,
            }),
            Condvar::new(),
        ));
        let exec = Arc::new(Self {
            execution_generation_id,
            stream_generation_id,
            scope_key: params.scope_key.clone(),
            mode: params.mode,
            state: Arc::clone(&state),
            worker_handles: Mutex::new(Vec::new()),
            stderr: kept_stderr,
        });
        let cursor = Arc::new(Mutex::new(0u64));
        let mut reader_handles = Vec::new();
        if let Some(out) = stdout {
            let cb = callbacks.clone();
            let c = Arc::clone(&cursor);
            if let Ok(h) = thread::Builder::new()
                .name("direct-stdout".to_owned())
                .spawn(move || pump_pipe_reader(out, cb, c))
            {
                reader_handles.push(h);
            }
        }
        if let Some(err) = stderr {
            let cb = callbacks.clone();
            let c = Arc::clone(&cursor);
            if let Ok(h) = thread::Builder::new()
                .name("direct-stderr".to_owned())
                .spawn(move || pump_pipe_reader(err, cb, c))
            {
                reader_handles.push(h);
            }
        }
        let wait_state = Arc::clone(&state);
        let wait_handle = thread::Builder::new()
            .name("direct-wait".to_owned())
            .spawn(move || {
                let mut child = child;
                let code = wait_child_exit_code(&mut child);
                for h in reader_handles {
                    let _ = h.join();
                }
                let mut guard = lock_unpoisoned(&wait_state.0);
                guard.writer.take();
                guard.pid = None;
                guard.exited = true;
                guard.exit_code = code;
                wait_state.1.notify_all();
                drop(guard);
                (callbacks.on_exit)(code);
            })
            .map_err(|e| format!("Failed to spawn waiter thread: {e}"))?;
        lock_unpoisoned(&exec.worker_handles).push(wait_handle);
        Ok(exec)
    }
}

fn pump_pipe_reader<R: Read>(
    mut reader: R,
    callbacks: ExecutionCallbacks,
    cursor: Arc<Mutex<u64>>,
) {
    let mut buf = [0u8; 16 * 1024];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                let mut c = lock_unpoisoned(&cursor);
                let from = *c;
                *c = c.saturating_add(n as u64);
                let to = *c;
                (callbacks.on_output)(ExecdOutputChunk {
                    from_byte: from,
                    to_byte: to,
                    data: &buf[..n],
                    stream_commit: None,
                });
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
}

fn wait_child_exit_code(child: &mut Child) -> Option<i32> {
    let status = child.wait().ok()?;
    if let Some(code) = status.code() {
        return Some(code);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(sig) = status.signal() {
            return Some(128 + sig);
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Unified Execution Handle (execd custody OR direct fallback)
// ---------------------------------------------------------------------------

enum ExecutionBackend {
    Execd(Arc<ExecdManagedExecution>),
    Direct(Arc<DirectProcessExecution>),
}

/// Handle to one live execution (either `poracode-execd` custody or
/// [`DirectProcessExecution`] fallback).
pub struct ExecdExecutionHandle {
    backend: ExecutionBackend,
}

impl ExecdExecutionHandle {
    pub fn execution_generation_id(&self) -> &str {
        match &self.backend {
            ExecutionBackend::Execd(e) => &e.execution_generation_id,
            ExecutionBackend::Direct(d) => d.execution_generation_id(),
        }
    }

    pub fn stream_generation_id(&self) -> &str {
        match &self.backend {
            ExecutionBackend::Execd(e) => e.stream_id(),
            ExecutionBackend::Direct(d) => d.stream_generation_id(),
        }
    }

    pub fn scope_key(&self) -> &str {
        match &self.backend {
            ExecutionBackend::Execd(e) => &e.scope_key,
            ExecutionBackend::Direct(d) => d.scope_key(),
        }
    }

    pub fn mode(&self) -> StartMode {
        match &self.backend {
            ExecutionBackend::Execd(e) => e.mode,
            ExecutionBackend::Direct(d) => d.mode(),
        }
    }

    pub fn pid(&self) -> Option<u32> {
        match &self.backend {
            ExecutionBackend::Execd(e) => {
                let p = e.pid.load(Ordering::Acquire);
                (p > 0).then(|| u32::try_from(p).ok()).flatten()
            }
            ExecutionBackend::Direct(d) => d.pid(),
        }
    }

    pub fn is_execd_backed(&self) -> bool {
        matches!(self.backend, ExecutionBackend::Execd(_))
    }

    pub fn write_input(&self, data: &[u8]) -> Result<(), String> {
        match &self.backend {
            ExecutionBackend::Execd(e) => e.write_input(data),
            ExecutionBackend::Direct(d) => d.write_input(data),
        }
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
        match &self.backend {
            ExecutionBackend::Execd(e) => e.resize(cols, rows),
            ExecutionBackend::Direct(d) => d.resize(cols, rows),
        }
    }

    pub fn pause(&self) -> Result<(), String> {
        match &self.backend {
            ExecutionBackend::Execd(e) => e.send_simple_action("pause"),
            ExecutionBackend::Direct(_) => Ok(()),
        }
    }

    pub fn resume(&self) -> Result<(), String> {
        match &self.backend {
            ExecutionBackend::Execd(e) => e.send_simple_action("resume"),
            ExecutionBackend::Direct(_) => Ok(()),
        }
    }

    pub fn clear(&self) -> Result<(), String> {
        match &self.backend {
            ExecutionBackend::Execd(e) => e.send_simple_action("clear"),
            ExecutionBackend::Direct(_) => Ok(()),
        }
    }

    pub fn send_output_ack(&self, committed_high_water_byte: u64) -> Result<(), String> {
        match &self.backend {
            ExecutionBackend::Execd(e) => e.send_output_ack(committed_high_water_byte),
            ExecutionBackend::Direct(_) => Ok(()),
        }
    }

    pub fn signal(&self, sig: i32) -> Result<(), String> {
        match &self.backend {
            ExecutionBackend::Execd(e) => {
                let _ = sig;
                e.close().map(|_| ())
            }
            ExecutionBackend::Direct(d) => d.signal(sig),
        }
    }

    pub fn request_close(&self) -> Result<(), String> {
        match &self.backend {
            ExecutionBackend::Execd(e) => e.request_close(),
            ExecutionBackend::Direct(d) => d.close().map(|_| ()),
        }
    }

    pub fn close(&self) -> Result<bool, String> {
        match &self.backend {
            ExecutionBackend::Execd(e) => e.close(),
            ExecutionBackend::Direct(d) => d.close(),
        }
    }
}

// ---------------------------------------------------------------------------
// ExecdManagedExecution & ExecdClient (protocol v5 over UDS / Named Pipe)
// ---------------------------------------------------------------------------

struct ExecdManagedExecution {
    client: Arc<ExecdConnection>,
    operation_id: String,
    operation_seq: u64,
    execution_generation_id: String,
    lease_id: String,
    stream_generation_id: String,
    preserved_stream: Option<String>,
    readopt_operation: Option<(String, u64)>,
    readopt_evidence: Option<Value>,
    readopted_stream: OnceLock<String>,
    scope_key: String,
    mode: StartMode,
    pid: AtomicU64,
    next_input_seq: Mutex<u64>,
    input_budget: Arc<Semaphore>,
    acknowledged: AtomicU64,
    exited: AtomicBool,
    retired: AtomicBool,
    close_requested: AtomicBool,
    retired_cv: (Mutex<Option<bool>>, Condvar),
    /// Set only for a launch that asked the executor to keep stderr.
    stderr: Option<stderr_tail::StderrReplies>,
}

impl ExecdManagedExecution {
    fn stream_id(&self) -> &str {
        self.readopted_stream
            .get()
            .map_or(&self.stream_generation_id, String::as_str)
    }

    fn select_readopted_stream(&self, value: &Value) -> Result<(), String> {
        let reply: ExecdReadopted = serde_json::from_value(value.clone())
            .map_err(|e| format!("Invalid execd readopted reply: {e}"))?;
        let valid_operation = self.readopt_operation.as_ref().is_some_and(|(id, seq)| {
            reply.operation_id.eq_ignore_ascii_case(id) && reply.operation_seq == *seq
        });
        let valid_stream = match reply.continuity.as_str() {
            "preserved" => self
                .preserved_stream
                .as_ref()
                .is_some_and(|id| reply.stream_generation_id.eq_ignore_ascii_case(id)),
            "replaced" => reply
                .stream_generation_id
                .eq_ignore_ascii_case(&self.stream_generation_id),
            _ => false,
        };
        if !valid_operation
            || !valid_stream
            || !reply
                .execution_generation_id
                .eq_ignore_ascii_case(&self.execution_generation_id)
            || !reply.lease_id.eq_ignore_ascii_case(&self.lease_id)
        {
            return Err("Executor readopted identity differs.".to_owned());
        }
        self.readopted_stream
            .set(reply.stream_generation_id)
            .map_err(|_| "Duplicate executor readoption.".to_owned())
    }

    fn execution_fields(&self) -> Value {
        json!({
            "v": self.client.protocol_version(),
            "rootId": self.client.root_id,
            "operationId": self.operation_id,
            "operationSeq": self.operation_seq,
            "executionGenerationId": self.execution_generation_id,
            "leaseId": self.lease_id,
            "streamGenerationId": self.stream_id(),
        })
    }

    fn write_input(&self, data: &[u8]) -> Result<(), String> {
        if data.is_empty() {
            return Ok(());
        }
        if self.exited.load(Ordering::Acquire) || self.retired.load(Ordering::Acquire) {
            return Err("Execution has already exited.".to_owned());
        }
        if data.len() > MAX_EXECD_EXECUTION_INPUT_BYTES {
            return Err("Executor input exceeds queue limit.".to_owned());
        }
        // Number and admit the complete write together, including all its chunks.
        let mut next = lock_unpoisoned(&self.next_input_seq);
        let mut sequence = *next;
        let mut batch = Vec::with_capacity(data.len().div_ceil(3) * 4 + 512);
        for chunk in data.chunks(MAX_EXECD_INPUT_CHUNK_BYTES) {
            let mut frame = self.execution_fields();
            frame["type"] = json!("input");
            frame["inputSeq"] = json!(sequence);
            frame["data"] = Value::String(STANDARD.encode(chunk));
            serde_json::to_writer(&mut batch, &frame)
                .map_err(|e| format!("Failed to serialize execd input: {e}"))?;
            batch.push(b'\n');
            sequence = sequence
                .checked_add(1)
                .ok_or("Executor input sequence exhausted.")?;
        }
        self.client
            .enqueue(batch, Some((&self.input_budget, data.len())))?;
        *next = sequence;
        Ok(())
    }

    fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
        if cols == 0 || rows == 0 || cols > 32_767 || rows > 32_767 {
            return Err("Invalid terminal dimensions.".to_owned());
        }
        if self.mode != StartMode::Pty || self.exited.load(Ordering::Acquire) {
            return Ok(());
        }
        let mut frame = self.execution_fields();
        if let Some(obj) = frame.as_object_mut() {
            obj.insert("type".to_owned(), json!("resize"));
            obj.insert("cols".to_owned(), json!(cols));
            obj.insert("rows".to_owned(), json!(rows));
        }
        self.client.send_json_line(&frame)
    }

    fn send_simple_action(&self, kind: &str) -> Result<(), String> {
        if self.exited.load(Ordering::Acquire) || self.retired.load(Ordering::Acquire) {
            return Ok(());
        }
        let mut frame = self.execution_fields();
        if let Some(obj) = frame.as_object_mut() {
            obj.insert("type".to_owned(), json!(kind));
        }
        self.client.send_json_line(&frame)
    }

    fn send_output_ack(&self, committed_high_water_byte: u64) -> Result<(), String> {
        let mut frame = self.execution_fields();
        if let Some(obj) = frame.as_object_mut() {
            obj.insert("type".to_owned(), json!("output-ack"));
            obj.insert(
                "committedHighWaterByte".to_owned(),
                json!(committed_high_water_byte),
            );
        }
        self.client.send_json_line(&frame)?;
        self.acknowledged
            .fetch_max(committed_high_water_byte, Ordering::AcqRel);
        // Provider readers can finish through their handle after the slot retired.
        let mut retired = lock_unpoisoned(&self.client.retired_acks);
        if !retired.is_empty() {
            let key = self.execution_generation_id.to_ascii_lowercase();
            if retired
                .get(&key)
                .is_some_and(|(_, end, _)| committed_high_water_byte >= *end)
            {
                retired.remove(&key);
            }
        }
        Ok(())
    }

    fn send_renew(&self) -> Result<(), String> {
        // Serialize the enqueue with close even for an earlier lease snapshot.
        let outcome = lock_unpoisoned(&self.retired_cv.0);
        if outcome.is_some() || self.close_requested.load(Ordering::Acquire) {
            return Ok(());
        }
        self.send_simple_action("renew")
    }

    fn mark_retired(&self) {
        if let Some(replies) = &self.stderr {
            replies.cancel();
        }
        self.retired.store(true, Ordering::Release);
        let mut guard = lock_unpoisoned(&self.retired_cv.0);
        *guard = Some(true);
        self.retired_cv.1.notify_all();
    }

    fn mark_retirement_unconfirmed(&self) {
        if let Some(replies) = &self.stderr {
            replies.cancel();
        }
        let mut guard = lock_unpoisoned(&self.retired_cv.0);
        self.close_requested.store(true, Ordering::Release);
        if guard.is_none() {
            *guard = Some(false);
            self.retired_cv.1.notify_all();
        }
    }

    fn close(&self) -> Result<bool, String> {
        self.request_close()?;
        Ok(self.wait_for_retirement(Instant::now() + SHUTDOWN_DRAIN_TIMEOUT))
    }

    fn request_close(&self) -> Result<(), String> {
        let guard = lock_unpoisoned(&self.retired_cv.0);
        if guard.is_none()
            && !self.retired.load(Ordering::Acquire)
            && !self.close_requested.swap(true, Ordering::AcqRel)
        {
            let mut frame = self.execution_fields();
            frame["type"] = json!("close");
            if let Err(error) = self.client.send_json_line(&frame) {
                self.close_requested.store(false, Ordering::Release);
                self.retired_cv.1.notify_all();
                return Err(error);
            }
        }
        Ok(())
    }

    fn wait_for_retirement(&self, deadline: Instant) -> bool {
        let mut guard = lock_unpoisoned(&self.retired_cv.0);
        while guard.is_none() {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let (next, _) = self
                .retired_cv
                .1
                .wait_timeout(guard, deadline.saturating_duration_since(now))
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard = next;
        }
        // A timeout does not transfer custody. Keep the slot for a late
        // retirement frame and allow concurrent closes to join this request.
        self.retired.load(Ordering::Acquire)
    }

    fn drain_all(active: &[Arc<Self>], timeout: Duration) {
        let deadline = Instant::now() + timeout;
        for exec in active {
            let _ = exec.request_close();
        }
        for exec in active {
            exec.wait_for_retirement(deadline);
        }
    }
}

struct PendingReply {
    expected_type: &'static str,
    tx: mpsc::Sender<Result<Value, String>>,
}

struct ExecutionSlot {
    admitted: bool,
    execution: Arc<ExecdManagedExecution>,
    callbacks: ExecutionCallbacks,
    start_waiter: Option<mpsc::Sender<Result<Value, String>>>,
    readopt_waiter: Option<mpsc::Sender<Result<Value, String>>>,
    output_cursor: u64,
}

/// How long, and for how many executions, frames are still expected after the
/// caller let go of them.
const LATE_FRAME_TTL: Duration = Duration::from_secs(300);
const MAX_LATE_EXECUTIONS: usize = 4096;

type ReconcileWaiter = (u64, mpsc::Sender<bool>);
type ReconcileWaiters = HashMap<String, Vec<ReconcileWaiter>>;

struct ExecdConnection {
    root_id: String,
    authority: ExecdAuthority,
    identity: ServiceIdentity,
    recovery: Option<Arc<dyn ExecdRecovery>>,
    recovery_receipt: Mutex<Option<recovery::FencedInventory>>,
    incarnation: u64,
    barrier_items: Mutex<Vec<ExecdInventoryItem>>,
    next_op_seq: AtomicU64,
    admission_order: Mutex<()>,
    pipe_custody: AtomicBool,
    merges_stderr: AtomicBool,
    tails_stderr: AtomicBool,
    orphan_reconcile: AtomicBool,
    cmd_tx: Mutex<Option<tokio::sync::mpsc::Sender<IoCommand>>>,
    queue_budget: Arc<Semaphore>,
    stop_writer: tokio::sync::Notify,
    pending_global: Mutex<Option<PendingReply>>,
    reconcile_waiters: Mutex<ReconcileWaiters>,
    next_reconcile_waiter: AtomicU64,
    executions: Mutex<HashMap<String, ExecutionSlot>>,
    retired_acks: Mutex<HashMap<String, (Value, u64, Instant)>>,
    /// Launches the executor refused, until it reports that nothing is left of
    /// them. That report can arrive after the caller has given up on the launch.
    failed_launches: Mutex<HashMap<String, (Arc<ExecdManagedExecution>, Instant)>>,
    /// Executions this connection ended without the executor's retirement proof.
    lost: Mutex<Vec<reconnect::LostExecution>>,
    child: Mutex<Option<Child>>,
    worker: Mutex<Option<JoinHandle<()>>>,
    stopping: AtomicBool,
    failed: AtomicBool,
}

impl ExecutionSlot {
    fn needs_renewal(&self) -> bool {
        self.admitted
            && !self.execution.close_requested.load(Ordering::Acquire)
            && !self.execution.exited.load(Ordering::Acquire)
    }
}

impl ExecdConnection {
    fn protocol_version(&self) -> u64 {
        if self.recovery.is_some() {
            6
        } else {
            EXECD_PROTOCOL_VERSION
        }
    }

    fn validate_execution_event(
        &self,
        value: &Value,
        execution: &ExecdManagedExecution,
    ) -> Result<(), String> {
        let fields = execution.execution_fields();
        if [
            "v",
            "rootId",
            "operationId",
            "operationSeq",
            "executionGenerationId",
            "leaseId",
            "streamGenerationId",
        ]
        .iter()
        .any(|key| value.get(*key) != fields.get(*key))
        {
            return Err("Executor event identity differs from the durable launch.".into());
        }
        Ok(())
    }

    fn renew_leases(&self) {
        let active: Vec<Arc<ExecdManagedExecution>> = {
            lock_unpoisoned(&self.executions)
                .values()
                .filter(|slot| slot.needs_renewal())
                .map(|s| Arc::clone(&s.execution))
                .collect()
        };
        for exec in active {
            let _ = exec.send_renew();
        }
    }

    fn cancel_pending_global(&self, reason: &str) {
        let pending = {
            let mut slot = lock_unpoisoned(&self.pending_global);
            self.failed.store(true, Ordering::Release);
            slot.take()
        };
        if let Some(pending) = pending {
            let _ = pending.tx.send(Err(reason.to_owned()));
        }
        self.cancel_reconcile_waiters();
    }

    fn wake_reconcile_waiters(&self, generation_id: &str, retired: bool) {
        let key = generation_id.to_ascii_lowercase();
        let waiters = lock_unpoisoned(&self.reconcile_waiters).remove(&key);
        if let Some(waiters) = waiters {
            for (_, tx) in waiters {
                let _ = tx.send(retired);
            }
        }
    }

    fn cancel_reconcile_waiters(&self) {
        let waiters: Vec<Vec<ReconcileWaiter>> = lock_unpoisoned(&self.reconcile_waiters)
            .drain()
            .map(|(_, list)| list)
            .collect();
        for list in waiters {
            for (_, tx) in list {
                let _ = tx.send(false);
            }
        }
    }

    fn request_global(&self, expected_type: &'static str, frame: &Value) -> Result<Value, String> {
        self.request_global_with_timeout(expected_type, frame, CONTROL_REQUEST_TIMEOUT)
    }

    fn request_global_with_timeout(
        &self,
        expected_type: &'static str,
        frame: &Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let (tx, rx) = mpsc::channel();
        {
            let mut pending = lock_unpoisoned(&self.pending_global);
            if self.failed.load(Ordering::Acquire) {
                return Err("Executor service connection is closed.".to_owned());
            }
            if pending.is_some() {
                return Err("Another execd control request is already in flight.".to_owned());
            }
            *pending = Some(PendingReply { expected_type, tx });
        }
        if let Err(err) = self.send_json_line(frame) {
            *lock_unpoisoned(&self.pending_global) = None;
            return Err(err);
        }
        match rx.recv_timeout(timeout) {
            Ok(res) => res,
            Err(_) => {
                *lock_unpoisoned(&self.pending_global) = None;
                Err(format!(
                    "Timed out waiting for execd {expected_type} reply."
                ))
            }
        }
    }

    fn forget_execution(&self, execution_generation_id: &str) {
        let key = execution_generation_id.to_ascii_lowercase();
        let mut executions = lock_unpoisoned(&self.executions);
        let Some(slot) = executions.remove(&key) else {
            return;
        };
        let now = Instant::now();
        let mut failed = lock_unpoisoned(&self.failed_launches);
        failed.retain(|_, (_, at)| now.duration_since(*at) < LATE_FRAME_TTL);
        if failed.len() >= MAX_LATE_EXECUTIONS
            && let Some(oldest) = failed
                .iter()
                .min_by_key(|(_, (_, at))| *at)
                .map(|(key, _)| key.clone())
        {
            failed.remove(&oldest);
        }
        failed.insert(key, (slot.execution, now));
    }

    /// The failed launch a late frame belongs to.
    fn failed_launch(&self, key: &str) -> Option<Arc<ExecdManagedExecution>> {
        lock_unpoisoned(&self.failed_launches)
            .get(key)
            .map(|(execution, _)| Arc::clone(execution))
    }

    fn fail_all(&self, reason: &str) {
        if self.failed.swap(true, Ordering::AcqRel) {
            self.cancel_pending_global(reason);
            return;
        }
        self.cancel_pending_global(reason);
        self.end_executions(reason);
    }

    /// Ends everything this connection was running. Safe to repeat.
    fn end_executions(&self, reason: &str) {
        let slots: Vec<ExecutionSlot> = {
            let mut map = lock_unpoisoned(&self.executions);
            lock_unpoisoned(&self.retired_acks).clear();
            map.drain().map(|(_, slot)| slot).collect()
        };
        // Record every loss before a callback can start a replacement.
        if self.recovery.is_some() && !self.stopping.load(Ordering::Acquire) {
            for slot in &slots {
                if let Err(error) = lifecycle::owner_lost(self, &slot.execution.operation_id) {
                    eprintln!("Failed to record a lost executor owner: {error}");
                }
            }
        }
        for mut slot in slots {
            if let Some(waiter) = slot.start_waiter.take() {
                let _ = waiter.send(Err(reason.to_owned()));
            }
            if let Some(waiter) = slot.readopt_waiter.take() {
                let _ = waiter.send(Err(reason.to_owned()));
            }
            slot.execution.mark_retirement_unconfirmed();
            lock_unpoisoned(&self.lost).push(reconnect::LostExecution {
                execution: Arc::clone(&slot.execution),
                on_retired: slot.callbacks.on_retired.clone(),
            });
            if let Some(cb) = &slot.callbacks.on_error {
                cb(reason);
            }
            if !slot.execution.exited.swap(true, Ordering::AcqRel) {
                (slot.callbacks.on_exit)(None);
            }
        }
    }

    /// Stops the I/O worker and waits for it.
    fn stop_io(&self) {
        self.stop_writer.notify_one();
        lock_unpoisoned(&self.cmd_tx).take();
        if let Some(handle) = lock_unpoisoned(&self.worker).take() {
            let _ = handle.join();
        }
    }

    fn handle_wire_frame(self: &Arc<Self>, frame: DecodedWireFrame<'_>) -> Result<(), String> {
        match frame {
            DecodedWireFrame::PtyOutput {
                execution_generation_id,
                from_byte,
                to_byte,
                data,
            } => {
                let key = execution_generation_id.to_ascii_lowercase();
                let (callbacks, stream_id, scope_key) = {
                    let mut map = lock_unpoisoned(&self.executions);
                    let Some(slot) = map.get_mut(&key) else {
                        return Ok(());
                    };
                    if from_byte != slot.output_cursor
                        || to_byte.saturating_sub(from_byte) != data.len() as u64
                    {
                        // Still advance cursor if replayed from an earlier offset.
                        if to_byte > slot.output_cursor {
                            slot.output_cursor = to_byte;
                        }
                    } else {
                        slot.output_cursor = to_byte;
                    }
                    (
                        slot.callbacks.clone(),
                        slot.execution.stream_id().to_owned(),
                        slot.execution.scope_key.clone(),
                    )
                };
                // One-copy retention: `data` is borrowed directly from the
                // `FrameDecoder` buffer without copying or base64 encoding.
                (callbacks.on_output)(ExecdOutputChunk {
                    from_byte,
                    to_byte,
                    data,
                    stream_commit: Some(ExecdStreamCommit {
                        execution_generation_id,
                        stream_generation_id: &stream_id,
                        scope_key: &scope_key,
                        root_id: &self.root_id,
                        high_water_byte: to_byte,
                    }),
                });
                Ok(())
            }
            DecodedWireFrame::Json(payload) => {
                let value: Value = if self.recovery.is_some() {
                    recovery::parse(payload)?
                } else {
                    serde_json::from_slice(payload)
                        .map_err(|e| format!("Invalid execd JSON reply: {e}"))?
                };
                self.handle_json_value(&value)
            }
        }
    }

    fn handle_json_value(self: &Arc<Self>, value: &Value) -> Result<(), String> {
        let Some(kind) = value.get("type").and_then(Value::as_str) else {
            return Err("Executor frame missing type field.".to_owned());
        };
        if let Some(root) = value.get("rootId").and_then(Value::as_str)
            && root != self.root_id
        {
            return Err("Executor frame rootId mismatch.".to_owned());
        }

        if let Some(exec_gen_id) = value.get("executionGenerationId").and_then(Value::as_str) {
            let key = exec_gen_id.to_ascii_lowercase();
            match kind {
                "readopted" => {
                    let waiter = {
                        let mut map = lock_unpoisoned(&self.executions);
                        if let Some(slot) = map.get_mut(&key)
                            && slot.readopt_waiter.is_some()
                        {
                            slot.execution.select_readopted_stream(value)?;
                            if let Some(evidence) = &slot.execution.readopt_evidence {
                                let (operation, _) = slot
                                    .execution
                                    .readopt_operation
                                    .as_ref()
                                    .ok_or("Missing readoption operation.")?;
                                lifecycle::complete_readopt(self, operation, evidence)?;
                            }
                            slot.admitted = true;
                            slot.readopt_waiter.take()
                        } else {
                            None
                        }
                    };
                    if let Some(tx) = waiter {
                        let _ = tx.send(Ok(value.clone()));
                    }
                    return Ok(());
                }
                "started" => {
                    if self.recovery.is_some() {
                        let execution = lock_unpoisoned(&self.executions)
                            .get(&key)
                            .map(|slot| Arc::clone(&slot.execution))
                            .ok_or("Unknown executor start.")?;
                        self.validate_execution_event(value, &execution)?;
                        let pid = value["pid"]
                            .as_u64()
                            .and_then(|n| u32::try_from(n).ok())
                            .filter(|n| *n > 0)
                            .ok_or("Invalid executor process ID.")?;
                        let creation = value["creationTicks"]
                            .as_str()
                            .filter(|s| {
                                !s.is_empty()
                                    && s.len() <= 20
                                    && !s.starts_with('0')
                                    && s.bytes().all(|b| b.is_ascii_digit())
                            })
                            .ok_or("Invalid executor process creation time.")?;
                        let job = if cfg!(windows) {
                            format!(
                                "Local\\poracode-execd-{}-{}",
                                self.root_id, execution.execution_generation_id
                            )
                        } else {
                            format!(
                                "pgid:{pid}:{}",
                                execution.execution_generation_id.to_ascii_lowercase()
                            )
                        };
                        lifecycle::started(
                            self,
                            &execution.operation_id,
                            &execution.lease_id,
                            pid,
                            creation,
                            &job,
                        )?;
                    }
                    let waiter = {
                        let mut map = lock_unpoisoned(&self.executions);
                        if let Some(slot) = map.get_mut(&key) {
                            if let Some(pid) = value.get("pid").and_then(Value::as_u64) {
                                slot.execution.pid.store(pid, Ordering::Release);
                            }
                            let waiter = slot.start_waiter.take();
                            if waiter.is_some() {
                                slot.admitted = true;
                            }
                            waiter
                        } else {
                            None
                        }
                    };
                    if let Some(tx) = waiter {
                        let _ = tx.send(Ok(value.clone()));
                    }
                    return Ok(());
                }
                "output" => {
                    let from_byte = value.get("fromByte").and_then(Value::as_u64).unwrap_or(0);
                    let to_byte = value.get("toByte").and_then(Value::as_u64).unwrap_or(0);
                    let data_b64 = value.get("data").and_then(Value::as_str).unwrap_or("");
                    let decoded = STANDARD
                        .decode(data_b64)
                        .map_err(|_| "Executor NDJSON output carries invalid base64.".to_owned())?;
                    let (callbacks, stream_id, scope_key) = {
                        let mut map = lock_unpoisoned(&self.executions);
                        let Some(slot) = map.get_mut(&key) else {
                            return Ok(());
                        };
                        if to_byte > slot.output_cursor {
                            slot.output_cursor = to_byte;
                        }
                        (
                            slot.callbacks.clone(),
                            slot.execution.stream_id().to_owned(),
                            slot.execution.scope_key.clone(),
                        )
                    };
                    (callbacks.on_output)(ExecdOutputChunk {
                        from_byte,
                        to_byte,
                        data: &decoded,
                        stream_commit: Some(ExecdStreamCommit {
                            execution_generation_id: exec_gen_id,
                            stream_generation_id: &stream_id,
                            scope_key: &scope_key,
                            root_id: &self.root_id,
                            high_water_byte: to_byte,
                        }),
                    });
                    return Ok(());
                }
                "terminal-osc" => {
                    let cb = {
                        let map = lock_unpoisoned(&self.executions);
                        map.get(&key).and_then(|s| s.callbacks.on_osc.clone())
                    };
                    if let Some(on_osc) = cb {
                        on_osc(value);
                    }
                    return Ok(());
                }
                "terminal-status" => {
                    let cb = {
                        let map = lock_unpoisoned(&self.executions);
                        map.get(&key).and_then(|s| s.callbacks.on_status.clone())
                    };
                    if let Some(on_status) = cb {
                        on_status(value);
                    }
                    return Ok(());
                }
                "terminal-auto-response" => {
                    let cb = {
                        let map = lock_unpoisoned(&self.executions);
                        map.get(&key)
                            .and_then(|s| s.callbacks.on_auto_response.clone())
                    };
                    if let Some(on_auto) = cb {
                        on_auto(value);
                    }
                    return Ok(());
                }
                "exited" => {
                    let code = value
                        .get("exitCode")
                        .and_then(Value::as_i64)
                        .and_then(|v| i32::try_from(v).ok());
                    let cb = {
                        let map = lock_unpoisoned(&self.executions);
                        map.get(&key).and_then(|slot| {
                            if !slot.execution.exited.swap(true, Ordering::AcqRel) {
                                Some(slot.callbacks.on_exit.clone())
                            } else {
                                None
                            }
                        })
                    };
                    if let Some(on_exit) = cb {
                        on_exit(code);
                    }
                    return Ok(());
                }
                "orphan-retired" if self.recovery.is_some() => {
                    let (generation, completed) = recovery::orphan_retired(self, value)?;
                    self.wake_reconcile_waiters(&generation, completed);
                    return Ok(());
                }
                "reconcile-unresolved" if self.recovery.is_some() => {
                    let generation = recovery::reconcile_unresolved(self, value)?;
                    self.wake_reconcile_waiters(&generation, false);
                    return Ok(());
                }
                "retired" => {
                    if self.recovery.is_some() {
                        let execution = lock_unpoisoned(&self.executions)
                            .get(&key)
                            .map(|slot| Arc::clone(&slot.execution));
                        let execution = execution
                            .or_else(|| self.failed_launch(&key))
                            .ok_or("Unknown executor retirement.")?;
                        self.validate_execution_event(value, &execution)?;
                        let mut proof = value
                            .get("proof")
                            .cloned()
                            .ok_or("Missing executor retirement proof.")?;
                        if !proof.is_object() {
                            return Err("Invalid executor retirement proof.".into());
                        }
                        proof["leaseId"] = json!(execution.lease_id);
                        proof["operationSeq"] = json!(execution.operation_seq);
                        lifecycle::retire(self, &execution.operation_id, &proof, None)?;
                        lock_unpoisoned(&self.failed_launches).remove(&key);
                    }
                    // Keep the handoff atomic with send_output_ack's active then retired lookup.
                    let mut executions = lock_unpoisoned(&self.executions);
                    if let Some(slot) = executions.remove(&key) {
                        let mut retired = lock_unpoisoned(&self.retired_acks);
                        if slot.execution.acknowledged.load(Ordering::Acquire) < slot.output_cursor
                        {
                            let now = Instant::now();
                            retired
                                .retain(|_, (_, _, at)| now.duration_since(*at) < LATE_FRAME_TTL);
                            if retired.len() >= MAX_LATE_EXECUTIONS
                                && let Some(oldest) = retired
                                    .iter()
                                    .min_by_key(|(_, (_, _, at))| *at)
                                    .map(|(key, _)| key.clone())
                            {
                                retired.remove(&oldest);
                            }
                            retired.insert(
                                key,
                                (slot.execution.execution_fields(), slot.output_cursor, now),
                            );
                        }
                        drop(retired);
                        drop(executions);
                        if !slot.execution.exited.swap(true, Ordering::AcqRel) {
                            (slot.callbacks.on_exit)(None);
                        }
                        if let Some(on_retired) = slot.callbacks.on_retired {
                            on_retired();
                        }
                        slot.execution.mark_retired();
                    }
                    return Ok(());
                }
                "renewed" => return Ok(()),
                "stderr" => {
                    let execution = lock_unpoisoned(&self.executions)
                        .get(&key)
                        .map(|slot| Arc::clone(&slot.execution));
                    if let Some(replies) = execution.as_ref().and_then(|e| e.stderr.as_ref()) {
                        replies.deliver(value);
                    }
                    return Ok(());
                }
                "error" => {
                    let code = value.get("code").and_then(Value::as_str).unwrap_or("");
                    let detail = value
                        .get("detail")
                        .and_then(Value::as_str)
                        .unwrap_or("executor execution error")
                        .to_owned();
                    if self.recovery.is_some() {
                        let execution = lock_unpoisoned(&self.executions)
                            .get(&key)
                            .map(|slot| Arc::clone(&slot.execution));
                        let Some(execution) = execution else {
                            if let Some(execution) = self.failed_launch(&key) {
                                return self.validate_execution_event(value, &execution);
                            }
                            let valid_identity = [
                                "operationId",
                                "executionGenerationId",
                                "leaseId",
                                "streamGenerationId",
                            ]
                            .iter()
                            .all(|field| {
                                value[*field].as_str().is_some_and(|text| {
                                    Uuid::parse_str(text)
                                        .is_ok_and(|id| !id.is_nil() && id.to_string() == text)
                                })
                            });
                            if code == "control"
                                && detail == "stale execution control"
                                && value["v"] == 6
                                && value["rootId"] == self.root_id
                                && value["operationSeq"]
                                    .as_u64()
                                    .is_some_and(|seq| (1..=9_007_199_254_740_991).contains(&seq))
                                && valid_identity
                            {
                                return Ok(());
                            }
                            return Err("Unknown executor error.".into());
                        };
                        self.validate_execution_event(value, &execution)?;
                        let pending_start = lock_unpoisoned(&self.executions)
                            .get(&key)
                            .is_some_and(|slot| slot.start_waiter.is_some());
                        if pending_start
                            && code == "launch"
                            && detail == "terminal launch not admitted"
                        {
                            lifecycle::not_admitted(
                                self,
                                &execution.operation_id,
                                &execution.lease_id,
                                execution.operation_seq,
                            )?;
                        } else if pending_start {
                            lifecycle::ambiguous(self, &execution.operation_id)?;
                        }
                    }
                    let (exec, start_w, readopt_w, on_err) = {
                        let mut map = lock_unpoisoned(&self.executions);
                        if let Some(slot) = map.get_mut(&key) {
                            (
                                Some(Arc::clone(&slot.execution)),
                                slot.start_waiter.take(),
                                slot.readopt_waiter.take(),
                                slot.callbacks.on_error.clone(),
                            )
                        } else {
                            (None, None, None, None)
                        }
                    };
                    if code == "retirement"
                        && let Some(exec) = exec
                    {
                        exec.mark_retirement_unconfirmed();
                    }
                    if let Some(tx) = start_w {
                        let _ = tx.send(Err(detail.clone()));
                    }
                    if let Some(tx) = readopt_w {
                        let _ = tx.send(Err(detail.clone()));
                    }
                    if let Some(cb) = on_err {
                        cb(&detail);
                    }
                    return Ok(());
                }
                _ => return Ok(()),
            }
        }

        if kind == "error" || kind == "connect-reject" {
            let detail = value
                .get("detail")
                .and_then(Value::as_str)
                .unwrap_or("executor request rejected")
                .to_owned();
            if let Some(pending) = lock_unpoisoned(&self.pending_global).take() {
                let _ = pending.tx.send(Err(detail));
            }
            return Ok(());
        }

        let pending = lock_unpoisoned(&self.pending_global).take();
        if let Some(pending) = pending {
            if pending.expected_type == kind {
                if kind == "opened"
                    && self.recovery.is_some()
                    && let Err(error) = recovery::opened(self, value)
                {
                    let _ = pending.tx.send(Err(error.clone()));
                    return Err(error);
                }
                let _ = pending.tx.send(Ok(value.clone()));
            } else {
                let _ = pending.tx.send(Err(format!(
                    "Unexpected execd reply {kind}, expected {}",
                    pending.expected_type
                )));
            }
        }
        Ok(())
    }
}

enum ClientBackend {
    Unavailable(String),
    /// The live connection, replaced in place after the executor is lost.
    Execd(Mutex<Arc<ExecdConnection>>),
    Direct {
        executions: Arc<Mutex<HashMap<String, Arc<DirectProcessExecution>>>>,
    },
}

/// Client for `poracode-execd` v5 custody daemon with automatic portable fallback.
pub struct ExecdClient {
    config: ExecdClientConfig,
    backend: ClientBackend,
    /// Absent when a lost connection stays lost.
    reconnect: Option<reconnect::Reconnect>,
    extra_env: Mutex<BTreeMap<String, String>>,
    closed: AtomicBool,
}

impl ExecdClient {
    pub fn unavailable(reason: String) -> Self {
        Self::with_backend(
            ExecdClientConfig::new("."),
            ClientBackend::Unavailable(reason),
        )
    }

    fn with_backend(config: ExecdClientConfig, backend: ClientBackend) -> Self {
        Self {
            config,
            backend,
            reconnect: None,
            extra_env: Mutex::default(),
            closed: AtomicBool::new(false),
        }
    }

    /// Resolve the `poracode-execd` binary path using:
    /// 1. explicit path if provided and exists,
    /// 2. `PORACODE_EXECD_PATH` / `PORACODE_EXECD_BIN` env vars,
    /// 3. sibling to `std::env::current_exe()`,
    /// 4. `resources/execd/<target>/poracode-execd` (or `execd-v1`) relative to
    ///    current exe ancestors.
    pub fn resolve_execd_binary(explicit: Option<&Path>) -> Option<PathBuf> {
        if let Some(path) = explicit
            && is_executable_file(path)
        {
            return Some(path.to_path_buf());
        }
        if let Some(path) = crate::helper_backend::selected_path("execd") {
            return is_executable_file(&path).then_some(path);
        }
        let bin_name = execd_binary_name();
        if let Ok(exe) = std::env::current_exe()
            && let Some(parent) = exe.parent()
        {
            let sibling = parent.join(bin_name);
            if is_executable_file(&sibling) {
                return Some(sibling);
            }
        }
        if let Some(target) = execd_target_triple() {
            let names: [&str; 2] = if cfg!(windows) {
                ["poracode-execd.exe", "execd-v1.exe"]
            } else {
                ["poracode-execd", "execd-v1"]
            };
            let mut roots = Vec::new();
            if let Ok(exe) = std::env::current_exe() {
                let mut cur = exe.parent();
                for _ in 0..4 {
                    if let Some(dir) = cur {
                        roots.push(dir.to_path_buf());
                        cur = dir.parent();
                    }
                }
            }
            for root in roots {
                for name in names {
                    let candidate = root.join("resources").join("execd").join(target).join(name);
                    if is_executable_file(&candidate) {
                        return Some(candidate);
                    }
                }
            }
        }
        None
    }

    /// Construct a new [`ExecdClient`], connecting to `poracode-execd` when
    /// available (unless `force_direct_fallback` is set), otherwise initializing
    /// portable direct-process fallback.
    pub fn new(config: ExecdClientConfig) -> Result<Self, String> {
        if config.recovery.is_some() && config.force_direct_fallback {
            return Err("Managed recovery cannot use direct execution.".into());
        }
        let conn = if config.force_direct_fallback {
            None
        } else {
            connect_execd(&config)?
        };
        let backend = match conn {
            Some(conn) => ClientBackend::Execd(Mutex::new(conn)),
            None if config.recovery.is_some() => {
                return Err("Managed executor is unavailable.".into());
            }
            None => ClientBackend::Direct {
                executions: Arc::new(Mutex::new(HashMap::new())),
            },
        };
        Ok(Self::with_backend(config, backend))
    }

    /// Merge supervisor environment overrides applied to spawned executions.
    pub fn merge_extra_env(&self, extra_env: &BTreeMap<String, String>) {
        let mut guard = lock_unpoisoned(&self.extra_env);
        for (key, value) in extra_env {
            if super::host_only_env(key) {
                continue;
            }
            guard.insert(key.clone(), value.clone());
        }
    }

    pub fn is_execd_connected(&self) -> bool {
        match &self.backend {
            ClientBackend::Unavailable(_) => false,
            ClientBackend::Execd(current) => !connection(current).failed.load(Ordering::Acquire),
            ClientBackend::Direct { .. } => false,
        }
    }

    /// Whether launches go to an executor, which confirms a retirement after
    /// the exit. This stays true while a lost connection is being replaced.
    pub fn uses_executor(&self) -> bool {
        matches!(self.backend, ClientBackend::Execd(_))
    }

    const THREAD_SCOPE_PREFIXES: [&'static str; 9] = [
        "",
        "acp:",
        "codex:",
        "devin:",
        "muse:",
        "muse-view:",
        "pi:",
        "claude-stream:",
        "opencode:",
    ];

    fn thread_ids_for_scope(key: &str) -> impl Iterator<Item = &str> {
        Self::THREAD_SCOPE_PREFIXES
            .into_iter()
            .filter_map(move |prefix| key.strip_prefix(prefix))
    }

    fn thread_scopes(thread_id: &str) -> Vec<String> {
        Self::THREAD_SCOPE_PREFIXES
            .iter()
            .map(|prefix| format!("{prefix}{thread_id}"))
            .collect()
    }

    /// Hold the inventory lock through the initial projection and listener
    /// registration so a retirement cannot arrive between the two.
    pub fn reconcile_startup(
        &self,
        apply: impl FnOnce(&HashSet<String>, bool) -> Result<(), String>,
        on_release: impl Fn(&[&str]) -> Result<(), String> + Send + Sync + 'static,
    ) -> Result<(), String> {
        let conn = match &self.backend {
            ClientBackend::Execd(current) => Some(connection(current)),
            _ => None,
        };
        let mut inventory = conn
            .as_ref()
            .map(|conn| lock_unpoisoned(&conn.recovery_receipt));
        if let Some(blocked) = self.startup_blocked_threads() {
            apply(&blocked, self.is_execd_connected())?;
            if !blocked.is_empty()
                && let Some(state) = inventory.as_mut().and_then(|guard| guard.as_mut())
                && !state.orphans.is_empty()
            {
                state.on_release = Some(Arc::new(on_release));
            }
        }
        Ok(())
    }

    /// Only valid before the new supervisor can admit executions. An unavailable
    /// inventory must not be interpreted as an empty one.
    fn startup_blocked_threads(&self) -> Option<HashSet<String>> {
        if self.closed.load(Ordering::Acquire) {
            return None;
        }
        match &self.backend {
            ClientBackend::Unavailable(_) => None,
            ClientBackend::Direct { executions } => {
                lock_unpoisoned(executions).is_empty().then(HashSet::new)
            }
            ClientBackend::Execd(current) => {
                let conn = connection(current);
                let _admission = lock_unpoisoned(&conn.admission_order);
                if conn.failed.load(Ordering::Acquire) {
                    return None;
                }
                let scopes = conn
                    .recovery
                    .as_ref()?
                    .read(
                        "startupBlockedScopes",
                        json!({"authority":recovery::authority(&conn)}),
                    )
                    .ok()?;
                let mut blocked = HashSet::new();
                for scope in scopes.as_array()? {
                    let key = scope.as_str()?;
                    blocked.extend(Self::thread_ids_for_scope(key).map(str::to_owned));
                }
                Some(blocked)
            }
        }
    }

    /// Immediately retire non-terminal orphan executions (structured GUI / ACP
    /// providers that cannot be reattached) when `execd` supports
    /// `orphan-reconcile-v1`.
    pub fn retire_non_terminal_orphans(&self) {
        let Some(conn) = self.managed_connection() else {
            return;
        };
        if self.closed.load(Ordering::Acquire) {
            return;
        }
        recovery::retire_non_terminal_orphans(&conn);
    }

    /// Ask `execd` to retire or re-verify any remaining orphan/unresolved
    /// executions blocking `thread_id`, then recheck custody clearance.
    pub fn reconcile_thread_scopes(&self, thread_id: &str, timeout: Duration) -> bool {
        if self.closed.load(Ordering::Acquire) {
            return false;
        }
        let scopes = Self::thread_scopes(thread_id);
        if let Some(conn) = self.managed_connection()
            && !conn.failed.load(Ordering::Acquire)
        {
            recovery::reconcile_scopes(&conn, &scopes, timeout);
        }
        self.thread_scopes_clear(thread_id)
    }

    pub fn thread_scopes_clear(&self, thread_id: &str) -> bool {
        // Shells and terminal threads use the raw ID. Structured providers
        // retain their launch prefix even when the host session is gone.
        let scopes = Self::thread_scopes(thread_id);
        match &self.backend {
            ClientBackend::Unavailable(_) => false,
            ClientBackend::Direct { executions } => {
                !lock_unpoisoned(executions).values().any(|execution| {
                    if !scopes.contains(&execution.scope_key) {
                        return false;
                    }
                    // A Linux PTY close wakes after reaping and draining output,
                    // just before on_exit removes this generation from the map.
                    #[cfg(target_os = "linux")]
                    if execution.mode == StartMode::Pty {
                        return !execution
                            .state
                            .0
                            .try_lock()
                            .is_ok_and(|state| state.pty_retired());
                    }
                    true
                })
            }
            ClientBackend::Execd(current) => {
                let conn = connection(current);
                let _admission = lock_unpoisoned(&conn.admission_order);
                if conn.failed.load(Ordering::Acquire) || self.closed.load(Ordering::Acquire) {
                    return false;
                }
                if conn.recovery.is_some() {
                    return recovery::scopes_clear(&conn, scopes, "executionScopesClear")
                        .unwrap_or(false);
                }
                !lock_unpoisoned(&conn.executions)
                    .values()
                    .any(|slot| scopes.contains(&slot.execution.scope_key))
                    && !lock_unpoisoned(&conn.barrier_items).iter().any(|item| {
                        scopes.contains(&item.scope_key)
                            && !matches!(item.state.as_str(), "retired" | "not-admitted")
                    })
            }
        }
    }

    pub fn barrier_items(&self) -> Vec<ExecdInventoryItem> {
        match &self.backend {
            ClientBackend::Unavailable(_) => Vec::new(),
            ClientBackend::Execd(current) => {
                lock_unpoisoned(&connection(current).barrier_items).clone()
            }
            ClientBackend::Direct { .. } => Vec::new(),
        }
    }

    pub fn inventory(&self) -> Result<ExecdInventory, String> {
        match &self.backend {
            ClientBackend::Unavailable(reason) => Err(reason.clone()),
            ClientBackend::Execd(current) => {
                let conn = connection(current);
                if conn.recovery.is_some() {
                    return Err("Managed inventory requires a paged recovery snapshot.".into());
                }
                let req = json!({
                    "v": conn.protocol_version(),
                    "rootId": conn.root_id,
                    "rootEpoch": conn.authority.root_epoch,
                    "authorityInstanceId": conn.authority.authority_instance_id,
                    "type": "inventory",
                });
                let reply = conn.request_global("inventory", &req)?;
                decode_inventory(&conn, reply)
            }
            ClientBackend::Direct { .. } => Ok(ExecdInventory {
                executor_store_id: self.config.root_id.clone(),
                highest_accepted_epoch: self.config.root_epoch,
                highest_admitted_operation_seq: 0,
                items: Vec::new(),
            }),
        }
    }

    pub fn open_execution(
        &self,
        mut params: ExecdStartParams,
        callbacks: ExecutionCallbacks,
    ) -> Result<Arc<ExecdExecutionHandle>, String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("ExecdClient is shut down.".to_owned());
        }
        self.recover_lost_connection()?;
        // WSL launches explicitly select the environment allowed across the distro boundary.
        if !(cfg!(windows)
            && std::path::Path::new(&params.command)
                .file_name()
                .is_some_and(|name| name.eq_ignore_ascii_case("wsl.exe")))
        {
            let env_guard = lock_unpoisoned(&self.extra_env);
            for (k, v) in env_guard.iter() {
                params.env.entry(k.clone()).or_insert_with(|| v.clone());
            }
        }
        params.env.retain(|name, _| !super::host_only_env(name));
        if let Some(secret) = params.hook_secret.take() {
            params.env.insert("PORACODE_HOOK_SECRET".into(), secret);
        }
        let execution_generation_id = Uuid::new_v4().to_string();
        match &self.backend {
            ClientBackend::Unavailable(reason) => Err(reason.clone()),
            ClientBackend::Direct { executions } => {
                let mut active = lock_unpoisoned(executions);
                if self.closed.load(Ordering::Acquire) {
                    return Err("ExecdClient is shut down.".to_owned());
                }
                let mut callbacks = callbacks;
                let on_exit = callbacks.on_exit.clone();
                let active_weak = Arc::downgrade(executions);
                let key = execution_generation_id.clone();
                callbacks.on_exit = Arc::new(move |code| {
                    if let Some(active) = active_weak.upgrade() {
                        lock_unpoisoned(&active).remove(&key);
                    }
                    on_exit(code);
                });
                let direct = DirectProcessExecution::spawn(
                    &params,
                    execution_generation_id.clone(),
                    callbacks,
                )?;
                active.insert(execution_generation_id, Arc::clone(&direct));
                Ok(Arc::new(ExecdExecutionHandle {
                    backend: ExecutionBackend::Direct(direct),
                }))
            }
            ClientBackend::Execd(current) => {
                let conn = &connection(current);
                #[cfg(windows)]
                if params.mode == StartMode::Pipe && !conn.pipe_custody.load(Ordering::Acquire) {
                    return Err("Connected executor does not support pipe custody; update the executor helper.".to_owned());
                }
                let mut admission = Some(lock_unpoisoned(&conn.admission_order));
                if self.closed.load(Ordering::Acquire) {
                    return Err("ExecdClient is shut down.".to_owned());
                }
                // Admit nothing under a connection that is about to be replaced.
                if conn.failed.load(Ordering::Acquire) {
                    return Err("Executor service connection is closed.".to_owned());
                }
                let on_start_unconfirmed = callbacks.on_start_unconfirmed.clone();
                let (op_seq, lease_id) = if conn.recovery.is_some() {
                    let (seq, lease) = lifecycle::admit(conn, &execution_generation_id, &params)?;
                    conn.next_op_seq
                        .fetch_max(seq.saturating_add(1), Ordering::AcqRel);
                    (seq, lease)
                } else {
                    (
                        conn.next_op_seq.fetch_add(1, Ordering::AcqRel),
                        Uuid::new_v4().to_string(),
                    )
                };
                let stream_generation_id = Uuid::new_v4().to_string();
                let mode_name = start_mode_name(
                    &params,
                    conn.merges_stderr.load(Ordering::Acquire),
                    conn.tails_stderr.load(Ordering::Acquire),
                );
                let managed = Arc::new(ExecdManagedExecution {
                    client: Arc::clone(conn),
                    operation_id: execution_generation_id.clone(),
                    operation_seq: op_seq,
                    execution_generation_id: execution_generation_id.clone(),
                    lease_id,
                    stream_generation_id,
                    preserved_stream: None,
                    readopt_operation: None,
                    readopt_evidence: None,
                    readopted_stream: OnceLock::new(),
                    scope_key: params.scope_key.clone(),
                    mode: params.mode,
                    pid: AtomicU64::new(0),
                    next_input_seq: Mutex::new(1),
                    input_budget: Arc::new(Semaphore::new(MAX_EXECD_EXECUTION_INPUT_BYTES)),
                    acknowledged: AtomicU64::new(0),
                    exited: AtomicBool::new(false),
                    retired: AtomicBool::new(false),
                    close_requested: AtomicBool::new(false),
                    retired_cv: (Mutex::new(None), Condvar::new()),
                    stderr: (mode_name == "pipe-tail").then(Default::default),
                });

                let (start_tx, start_rx) = mpsc::channel();
                {
                    let mut map = lock_unpoisoned(&conn.executions);
                    map.insert(
                        execution_generation_id.to_ascii_lowercase(),
                        ExecutionSlot {
                            admitted: false,
                            execution: Arc::clone(&managed),
                            callbacks,
                            start_waiter: Some(start_tx),
                            readopt_waiter: None,
                            output_cursor: 0,
                        },
                    );
                }

                let sanitized_env = sanitize_env(&params.env);
                let mut frame = json!({
                    "v": conn.protocol_version(),
                    "rootId": conn.root_id,
                    "rootEpoch": conn.authority.root_epoch,
                    "authorityInstanceId": conn.authority.authority_instance_id,
                    "operationId": managed.operation_id,
                    "operationSeq": managed.operation_seq,
                    "executionGenerationId": managed.execution_generation_id,
                    "leaseId": managed.lease_id,
                    "streamGenerationId": managed.stream_generation_id,
                    "type": "start",
                    "scopeKey": params.scope_key,
                    "command": params.command,
                    "args": params.args,
                    "cwd": params.cwd,
                    "env": sanitized_env,
                    "cols": params.cols.clamp(1, 32_767),
                    "rows": params.rows.clamp(1, 32_767),
                    "mode": mode_name,
                });
                if let Some(obj) = frame.as_object_mut() {
                    if let Some(status_rules) = params.status_rules {
                        obj.insert("statusRules".to_owned(), Value::Array(status_rules));
                    }
                    if let Some(auto_rules) = params.auto_response_rules {
                        obj.insert("autoResponseRules".to_owned(), Value::Array(auto_rules));
                    }
                }
                if let Err(err) = conn.send_json_line(&frame) {
                    if conn.recovery.is_some() {
                        lifecycle::not_attempted(
                            conn,
                            &execution_generation_id,
                            &managed.lease_id,
                            op_seq,
                        )?;
                    }
                    conn.forget_execution(&execution_generation_id);
                    return Err(err);
                }
                if conn.recovery.is_none() {
                    admission.take();
                }
                match start_rx.recv_timeout(CONTROL_REQUEST_TIMEOUT) {
                    Ok(Ok(_started)) => Ok(Arc::new(ExecdExecutionHandle {
                        backend: ExecutionBackend::Execd(managed),
                    })),
                    Ok(Err(err)) => {
                        if conn.failed.load(Ordering::Acquire) {
                            if conn.recovery.is_some() {
                                lifecycle::ambiguous(conn, &execution_generation_id)?;
                            }
                            if let Some(unconfirmed) = on_start_unconfirmed {
                                unconfirmed();
                            }
                        }
                        conn.forget_execution(&execution_generation_id);
                        Err(err)
                    }
                    Err(_) => {
                        // The executor may already have admitted this generation.
                        // Queue the close behind start and keep late replies routed.
                        if conn.recovery.is_some() {
                            lifecycle::ambiguous(conn, &execution_generation_id)?;
                        }
                        if let Some(unconfirmed) = on_start_unconfirmed {
                            unconfirmed();
                        }
                        let _ = managed.close();
                        Err("Timed out waiting for execd started reply.".to_owned())
                    }
                }
            }
        }
    }

    pub fn readopt(
        &self,
        item: &ExecdInventoryItem,
        committed_high_water_byte: u64,
        preserved_stream_generation_id: Option<&str>,
        callbacks: ExecutionCallbacks,
    ) -> Result<(ExecdReadopted, Arc<ExecdExecutionHandle>), String> {
        let ClientBackend::Execd(current) = &self.backend else {
            return Err("Readoption requires an active poracode-execd custody session.".to_owned());
        };
        let conn = &connection(current);
        let admission = lock_unpoisoned(&conn.admission_order);
        if self.closed.load(Ordering::Acquire) {
            return Err("ExecdClient is shut down.".to_owned());
        }
        let pid = item
            .pid
            .ok_or_else(|| "Orphaned inventory item is missing pid.".to_owned())?;
        let creation_ticks = item
            .creation_ticks
            .clone()
            .ok_or_else(|| "Orphaned inventory item is missing creationTicks.".to_owned())?;
        let new_lease_id = Uuid::new_v4().to_string();
        let new_stream_id = Uuid::new_v4().to_string();
        let readopt_operation_id = Uuid::new_v4().to_string();
        let preserved = preserved_stream_generation_id
            .map(str::to_owned)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let (readopt_operation_seq, readopt_evidence) = if conn.recovery.is_some() {
            let (seq, evidence) = lifecycle::prepare_readopt(
                conn,
                &readopt_operation_id,
                item,
                &new_lease_id,
                &new_stream_id,
                &preserved,
                committed_high_water_byte,
            )?;
            conn.next_op_seq
                .fetch_max(seq.saturating_add(1), Ordering::AcqRel);
            (seq, Some(evidence))
        } else {
            (conn.next_op_seq.fetch_add(1, Ordering::AcqRel), None)
        };

        let managed = Arc::new(ExecdManagedExecution {
            client: Arc::clone(conn),
            operation_id: item.operation_id.clone(),
            operation_seq: item.operation_seq,
            execution_generation_id: item.execution_generation_id.clone(),
            lease_id: new_lease_id.clone(),
            stream_generation_id: new_stream_id.clone(),
            preserved_stream: preserved_stream_generation_id.map(str::to_owned),
            readopt_operation: Some((readopt_operation_id.clone(), readopt_operation_seq)),
            readopt_evidence,
            readopted_stream: OnceLock::new(),
            scope_key: item.scope_key.clone(),
            mode: StartMode::Pty,
            pid: AtomicU64::new(u64::from(pid)),
            next_input_seq: Mutex::new(1),
            input_budget: Arc::new(Semaphore::new(MAX_EXECD_EXECUTION_INPUT_BYTES)),
            acknowledged: AtomicU64::new(0),
            exited: AtomicBool::new(false),
            retired: AtomicBool::new(false),
            close_requested: AtomicBool::new(false),
            retired_cv: (Mutex::new(None), Condvar::new()),
            stderr: None,
        });

        let (tx, rx) = mpsc::channel();
        {
            let mut map = lock_unpoisoned(&conn.executions);
            let key = item.execution_generation_id.to_ascii_lowercase();
            if map.contains_key(&key) {
                return Err("Execution generation is already tracked.".to_owned());
            }
            map.insert(
                key,
                ExecutionSlot {
                    admitted: false,
                    execution: Arc::clone(&managed),
                    callbacks,
                    start_waiter: None,
                    readopt_waiter: Some(tx),
                    output_cursor: committed_high_water_byte,
                },
            );
        }

        let req = json!({
            "v": conn.protocol_version(),
            "rootId": conn.root_id,
            "rootEpoch": conn.authority.root_epoch,
            "authorityInstanceId": conn.authority.authority_instance_id,
            "operationId": readopt_operation_id,
            "operationSeq": readopt_operation_seq,
            "executionGenerationId": item.execution_generation_id,
            "leaseId": item.lease_id,
            "streamGenerationId": new_stream_id,
            "type": "readopt",
            "executorInstanceId": conn.identity.executor_instance_id,
            "executorStoreId": conn.identity.executor_store_id,
            "pid": pid,
            "creationTicks": creation_ticks,
            "incarnation": conn.incarnation,
            "newLeaseId": new_lease_id,
            "committedHighWaterByte": committed_high_water_byte,
            "preservedStreamGenerationId": preserved,
        });
        if let Err(err) = conn.send_json_line(&req) {
            if conn.recovery.is_some() {
                lifecycle::ambiguous_readopt(conn, &readopt_operation_id)?;
            }
            conn.forget_execution(&item.execution_generation_id);
            return Err(err);
        }
        if conn.recovery.is_none() {
            drop(admission);
        }
        let reply = match rx.recv_timeout(CONTROL_REQUEST_TIMEOUT) {
            Ok(Ok(val)) => val,
            Ok(Err(err)) => {
                if conn.recovery.is_some() {
                    lifecycle::ambiguous_readopt(conn, &readopt_operation_id)?;
                }
                conn.forget_execution(&item.execution_generation_id);
                return Err(err);
            }
            Err(_) => {
                if conn.recovery.is_some() {
                    lifecycle::ambiguous_readopt(conn, &readopt_operation_id)?;
                }
                conn.forget_execution(&item.execution_generation_id);
                return Err("Timed out waiting for execd readopted reply.".to_owned());
            }
        };
        let parsed: ExecdReadopted = serde_json::from_value(reply)
            .map_err(|e| format!("Invalid execd readopted reply: {e}"))?;
        if self.closed.load(Ordering::Acquire) {
            return Err("ExecdClient is shut down.".to_owned());
        }
        if parsed.continuity == "preserved" {
            if committed_high_water_byte < parsed.retained_from_byte
                || committed_high_water_byte > parsed.retained_to_byte
                || parsed.replay_from_byte != committed_high_water_byte
            {
                let _ = managed.close();
                return Err("Executor readoption cursor differs.".to_owned());
            }
            let outcome = lock_unpoisoned(&managed.retired_cv.0);
            if outcome.is_some()
                || managed.close_requested.load(Ordering::Acquire)
                || self.closed.load(Ordering::Acquire)
            {
                return Err("ExecdClient is shut down.".to_owned());
            }
            if committed_high_water_byte > 0 {
                managed.send_output_ack(committed_high_water_byte)?;
            }
            drop(outcome);
        }
        *lock_unpoisoned(&managed.next_input_seq) = parsed.highest_input_seq.saturating_add(1);
        Ok((
            parsed,
            Arc::new(ExecdExecutionHandle {
                backend: ExecutionBackend::Execd(managed),
            }),
        ))
    }

    pub fn send_output_ack(
        &self,
        execution_generation_id: &str,
        committed_high_water_byte: u64,
    ) -> Result<(), String> {
        let ClientBackend::Execd(current) = &self.backend else {
            return Ok(());
        };
        let conn = connection(current);
        let key = execution_generation_id.to_ascii_lowercase();
        let map = lock_unpoisoned(&conn.executions);
        if let Some(slot) = map.get(&key) {
            return slot.execution.send_output_ack(committed_high_water_byte);
        }
        let mut retired = lock_unpoisoned(&conn.retired_acks);
        if let Some((fields, high_water, _)) = retired.get(&key) {
            let mut frame = fields.clone();
            if let Some(obj) = frame.as_object_mut() {
                obj.insert("type".to_owned(), json!("output-ack"));
                obj.insert(
                    "committedHighWaterByte".to_owned(),
                    json!(committed_high_water_byte),
                );
            }
            conn.send_json_line(&frame)?;
            if committed_high_water_byte >= *high_water {
                retired.remove(&key);
            }
        }
        Ok(())
    }

    pub fn clean_shutdown(&self) -> Result<(), String> {
        if self.closed.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        match &self.backend {
            ClientBackend::Unavailable(_) => Ok(()),
            ClientBackend::Direct { executions } => {
                let active: Vec<Arc<DirectProcessExecution>> = {
                    let mut map = lock_unpoisoned(executions);
                    map.drain().map(|(_, e)| e).collect()
                };
                for exec in active {
                    let _ = exec.close();
                }
                Ok(())
            }
            ClientBackend::Execd(current) => {
                // An attempt in flight finishes first, so that its executor is
                // the one shut down here.
                if let Some(reconnect) = &self.reconnect {
                    reconnect.settle();
                }
                let conn = connection(current);
                let active: Vec<Arc<ExecdManagedExecution>> = {
                    let _admission = lock_unpoisoned(&conn.admission_order);
                    let map = lock_unpoisoned(&conn.executions);
                    map.values()
                        // The daemon's global shutdown drains pending readoptions.
                        // A per-execution close needs the stream chosen by its reply.
                        .filter(|slot| slot.admitted || slot.execution.readopt_operation.is_none())
                        .map(|slot| Arc::clone(&slot.execution))
                        .collect()
                };
                ExecdManagedExecution::drain_all(&active, SHUTDOWN_DRAIN_TIMEOUT);
                let mut failure = if conn.recovery.is_some()
                    && active
                        .iter()
                        .any(|execution| !execution.retired.load(Ordering::Acquire))
                {
                    Some("Managed executor retirement was not confirmed.".to_owned())
                } else {
                    None
                };
                conn.stopping.store(true, Ordering::Release);
                if !conn.failed.load(Ordering::Acquire) {
                    let req = json!({
                        "v": conn.protocol_version(),
                        "rootId": conn.root_id,
                        "rootEpoch": conn.authority.root_epoch,
                        "authorityInstanceId": conn.authority.authority_instance_id,
                        "type": "shutdown",
                    });
                    let reply = conn.request_global_with_timeout(
                        "shutdown-complete",
                        &req,
                        SHUTDOWN_REQUEST_TIMEOUT,
                    );
                    if conn.recovery.is_some() {
                        match reply {
                            Ok(value) if value["v"] == 6 && value["rootId"] == conn.root_id => {}
                            Ok(value) => {
                                failure.get_or_insert_with(|| format!(
                                    "Managed executor shutdown reply identity differs (version={}, root={}).",
                                    value["v"] == 6, value["rootId"] == conn.root_id
                                ));
                            }
                            Err(error) => {
                                let reason = match error.as_str() {
                                    "Timed out waiting for execd shutdown-complete reply." => {
                                        "timeout"
                                    }
                                    "Executor service connection is closed."
                                    | "Executor service pipe disconnected." => "connection closed",
                                    _ => "request failed",
                                };
                                failure.get_or_insert_with(|| {
                                    format!(
                                        "Managed executor shutdown was not confirmed ({reason})."
                                    )
                                });
                            }
                        }
                    }
                } else if conn.recovery.is_some() {
                    failure.get_or_insert_with(|| {
                        "Managed executor connection failed before shutdown.".to_owned()
                    });
                }
                conn.stop_io();
                if let Some(mut child) = lock_unpoisoned(&conn.child).take() {
                    let deadline = Instant::now() + SHUTDOWN_DRAIN_TIMEOUT;
                    loop {
                        match child.try_wait() {
                            Ok(Some(status)) => {
                                if conn.recovery.is_some() && !status.success() {
                                    failure.get_or_insert_with(|| {
                                        "Managed executor exited unsuccessfully.".to_owned()
                                    });
                                }
                                break;
                            }
                            Ok(None) if Instant::now() < deadline => {
                                thread::sleep(Duration::from_millis(20));
                            }
                            Ok(None) | Err(_) => {
                                if conn.recovery.is_some() {
                                    failure.get_or_insert_with(|| {
                                        "Managed executor did not exit cleanly.".to_owned()
                                    });
                                }
                                let _ = child.kill();
                                let _ = child.wait();
                                break;
                            }
                        }
                    }
                }
                failure.map_or(Ok(()), Err)
            }
        }
    }
}

impl Drop for ExecdClient {
    fn drop(&mut self) {
        let _ = self.clean_shutdown();
    }
}

fn sanitize_env(env: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for (k, v) in env {
        if k.is_empty()
            || k.contains('=')
            || k.contains('\0')
            || v.contains('\0')
            || k.encode_utf16().count() > 32_767
            || v.encode_utf16().count() > 32_767
        {
            continue;
        }
        out.insert(k.clone(), v.clone());
    }
    out
}

fn select_endpoint(state_dir: &Path, root_id: &str, executor_instance_id: &str) -> String {
    #[cfg(windows)]
    {
        let _ = state_dir;
        format!(r"\\.\pipe\poracode-execd-{root_id}-{executor_instance_id}")
    }
    #[cfg(unix)]
    {
        let _ = (root_id, executor_instance_id);
        let short = &executor_instance_id[..8.min(executor_instance_id.len())];
        let candidate = state_dir.join(format!("execd-{short}.sock"));
        let candidate_str = candidate.to_string_lossy().into_owned();
        if candidate_str.len() <= 100 && candidate_str.starts_with('/') {
            return candidate_str;
        }
        let tmp_candidate = std::env::temp_dir().join(format!("pc-ex-{short}.sock"));
        let tmp_str = tmp_candidate.to_string_lossy().into_owned();
        if tmp_str.len() <= 100 && tmp_str.starts_with('/') {
            return tmp_str;
        }
        format!("/tmp/pc-ex-{short}.sock")
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = (state_dir, root_id, executor_instance_id);
        String::new()
    }
}

/// Connects to the configured executor or starts one. `None` means there is no
/// executor binary to start.
fn connect_execd(config: &ExecdClientConfig) -> Result<Option<Arc<ExecdConnection>>, String> {
    if let (Some(endpoint), Some(control_key), Some(executor_instance_id)) = (
        config.reconnect_endpoint.as_ref(),
        config.control_key,
        config.executor_instance_id.as_ref(),
    ) {
        return connect_existing_execd(config, endpoint, executor_instance_id, control_key)
            .map(Some);
    }
    let Some(binary) = ExecdClient::resolve_execd_binary(config.execd_binary.as_deref()) else {
        return Ok(None);
    };
    spawn_and_connect_execd(config, &binary).map(Some)
}

fn spawn_and_connect_execd(
    config: &ExecdClientConfig,
    binary: &Path,
) -> Result<Arc<ExecdConnection>, String> {
    std::fs::create_dir_all(&config.state_dir)
        .map_err(|e| format!("Failed to create execd state dir: {e}"))?;
    let custody_exists = config.state_dir.join("custody.sqlite3").exists();
    let initial_mode = if custody_exists { "open" } else { "create" };
    let executor_instance_id = config
        .executor_instance_id
        .clone()
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let control_key = match config.control_key {
        Some(k) => k,
        None => random_key_32()?,
    };
    let endpoint = select_endpoint(&config.state_dir, &config.root_id, &executor_instance_id);
    let mut active_config = config.clone();
    active_config.incarnation = recovery::provision(
        config,
        &endpoint,
        &executor_instance_id,
        &to_hex_lower(&control_key),
    )?;

    let mut attempt = 0;
    let mut store_mode = initial_mode;
    let (child, ready_identity) = loop {
        attempt += 1;
        let mut provisioning = json!({
            "rootId": config.root_id,
            "executorInstanceId": executor_instance_id,
            "pipeEndpoint": endpoint,
            "controlKey": to_hex_lower(&control_key),
            "protocolVersion": config.protocol_version(),
            "storeMode": store_mode,
        });
        if let Some(recovery) = &config.recovery {
            provisioning["migrationId"] = json!(recovery.migration_id());
        }
        let mut cmd = Command::new(binary);
        super::remove_host_only_env(&mut cmd, std::env::vars_os().map(|(key, _)| key));
        cmd.args(["--serve"])
            .arg(&config.state_dir)
            .env("PORACODE_EXECD_BINARY_FRAMING", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn poracode-execd: {e}"))?;
        // Never start a Rust replacement with a failed launcher still owned.
        // This guard only covers a new child, never a recovered executor.
        let mut child = std::mem::DropGuard::new(child, |mut child| {
            let _ = child.kill();
            let _ = child.wait();
        });

        if let Some(mut stdin) = child.stdin.take() {
            let line = format!("{provisioning}\n");
            stdin
                .write_all(line.as_bytes())
                .and_then(|()| stdin.flush())
                .map_err(|e| format!("Failed to write execd provisioning: {e}"))?;
        }

        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "execd stdout pipe unavailable".to_owned())?;
        let ready_res =
            read_service_ready_line(stdout, &config.root_id, &executor_instance_id, config);
        match ready_res {
            Ok(identity) => {
                break (
                    Some(std::mem::DropGuard::dismiss(child)),
                    ServiceIdentity {
                        from_service_ready: true,
                        executor_instance_id: executor_instance_id.clone(),
                        executor_store_id: identity.executor_store_id,
                        pid: identity.pid,
                        creation_ticks: identity.creation_ticks,
                        boot_id: identity.boot_id,
                        highest_accepted_epoch: identity.highest_accepted_epoch,
                        highest_admitted_operation_seq: identity.highest_admitted_operation_seq,
                        endpoint: endpoint.clone(),
                        control_key,
                    },
                );
            }
            Err(ReadyError::StoreBusy) if attempt == 1 && custody_exists => {
                store_mode = "open";
                continue;
            }
            Err(ReadyError::Fatal(msg)) => return Err(msg),
            Err(ReadyError::StoreBusy) => return Err("Executor store remained busy.".to_owned()),
        }
    };

    establish_pipe_connection(&active_config, ready_identity, child)
}

fn connect_existing_execd(
    config: &ExecdClientConfig,
    endpoint: &str,
    executor_instance_id: &str,
    control_key: [u8; 32],
) -> Result<Arc<ExecdConnection>, String> {
    let mut active_config = config.clone();
    active_config.incarnation = recovery::provision(
        config,
        endpoint,
        executor_instance_id,
        &to_hex_lower(&control_key),
    )?;
    let identity = if let Some(exp) = &config.expected_identity {
        ServiceIdentity {
            from_service_ready: false,
            executor_instance_id: executor_instance_id.to_owned(),
            executor_store_id: exp.executor_store_id.clone(),
            pid: exp.pid,
            creation_ticks: exp.creation_ticks.clone(),
            boot_id: exp.boot_id.clone(),
            highest_accepted_epoch: 0,
            highest_admitted_operation_seq: 0,
            endpoint: endpoint.to_owned(),
            control_key,
        }
    } else {
        ServiceIdentity {
            from_service_ready: false,
            executor_instance_id: executor_instance_id.to_owned(),
            executor_store_id: String::new(),
            pid: 0,
            creation_ticks: String::new(),
            boot_id: String::new(),
            highest_accepted_epoch: 0,
            highest_admitted_operation_seq: 0,
            endpoint: endpoint.to_owned(),
            control_key,
        }
    };
    establish_pipe_connection(&active_config, identity, None)
}

enum ReadyError {
    StoreBusy,
    Fatal(String),
}

struct ReadyFields {
    executor_store_id: String,
    pid: u32,
    creation_ticks: String,
    boot_id: String,
    highest_accepted_epoch: u64,
    highest_admitted_operation_seq: u64,
}

fn read_service_ready_line(
    stdout: std::process::ChildStdout,
    root_id: &str,
    executor_instance_id: &str,
    config: &ExecdClientConfig,
) -> Result<ReadyFields, ReadyError> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        const READY_LIMIT: u64 = 64 * 1024;
        let mut reader = BufReader::new(stdout).take(READY_LIMIT + 1);
        let mut line = String::new();
        let res = reader.read_line(&mut line).and_then(|bytes| {
            if bytes as u64 > READY_LIMIT {
                Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Oversized executor ready frame",
                ))
            } else {
                Ok(line)
            }
        });
        let _ = tx.send(res);
    });
    let line = match rx.recv_timeout(STARTUP_READY_TIMEOUT) {
        Ok(Ok(line)) => line,
        Ok(Err(err)) => return Err(ReadyError::Fatal(format!("execd ready read failed: {err}"))),
        Err(_) => {
            return Err(ReadyError::Fatal(
                "Executor service ready timed out.".to_owned(),
            ));
        }
    };
    let trimmed = line.trim_end_matches(['\r', '\n']);
    let value: Value = serde_json::from_str(trimmed)
        .map_err(|e| ReadyError::Fatal(format!("Invalid execd ready JSON: {e}")))?;
    if value.get("type").and_then(Value::as_str) == Some("error")
        && value.get("code").and_then(Value::as_str) == Some("control")
        && value.get("detail").and_then(Value::as_str) == Some("executor store busy")
    {
        return Err(ReadyError::StoreBusy);
    }
    if value.get("type").and_then(Value::as_str) != Some("service-ready")
        || value.get("rootId").and_then(Value::as_str) != Some(root_id)
        || value.get("executorInstanceId").and_then(Value::as_str) != Some(executor_instance_id)
        || value.get("protocolVersion").and_then(Value::as_u64) != Some(config.protocol_version())
        || config.recovery.as_ref().is_some_and(|recovery| {
            value.get("migrationId").and_then(Value::as_str) != Some(recovery.migration_id())
        })
    {
        return Err(ReadyError::Fatal(
            "Executor service-ready identity or protocol differs.".to_owned(),
        ));
    }
    let executor_store_id = value
        .get("executorStoreId")
        .and_then(Value::as_str)
        .ok_or_else(|| ReadyError::Fatal("Missing executorStoreId.".to_owned()))?
        .to_owned();
    let pid = value
        .get("pid")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .ok_or_else(|| ReadyError::Fatal("Missing pid.".to_owned()))?;
    let creation_ticks = value
        .get("creationTicks")
        .and_then(Value::as_str)
        .unwrap_or("1")
        .to_owned();
    let boot_id = value
        .get("bootId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let highest_accepted_epoch = value
        .get("highestAcceptedEpoch")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let highest_admitted_operation_seq = value
        .get("highestAdmittedOperationSeq")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    Ok(ReadyFields {
        executor_store_id,
        pid,
        creation_ticks,
        boot_id,
        highest_accepted_epoch,
        highest_admitted_operation_seq,
    })
}

fn establish_pipe_connection(
    config: &ExecdClientConfig,
    identity: ServiceIdentity,
    child: Option<Child>,
) -> Result<Arc<ExecdConnection>, String> {
    let authority = ExecdAuthority {
        root_id: config.root_id.clone(),
        root_epoch: config.root_epoch,
        authority_instance_id: config.authority_instance_id.clone(),
    };
    let (cmd_tx, cmd_rx) = tokio::sync::mpsc::channel(MAX_EXECD_COMMANDS);
    let conn = Arc::new(ExecdConnection {
        recovery: config.recovery.clone(),
        recovery_receipt: Mutex::new(None),
        incarnation: config.incarnation,
        root_id: config.root_id.clone(),
        authority: authority.clone(),
        identity: identity.clone(),
        barrier_items: Mutex::new(Vec::new()),
        next_op_seq: AtomicU64::new(identity.highest_admitted_operation_seq.saturating_add(1)),
        admission_order: Mutex::new(()),
        pipe_custody: AtomicBool::new(false),
        merges_stderr: AtomicBool::new(false),
        tails_stderr: AtomicBool::new(false),
        orphan_reconcile: AtomicBool::new(false),
        queue_budget: Arc::new(Semaphore::new(MAX_EXECD_QUEUED_BYTES)),
        stop_writer: tokio::sync::Notify::new(),
        cmd_tx: Mutex::new(Some(cmd_tx)),
        pending_global: Mutex::new(None),
        reconcile_waiters: Mutex::new(HashMap::new()),
        next_reconcile_waiter: AtomicU64::new(1),
        executions: Mutex::new(HashMap::new()),
        retired_acks: Mutex::new(HashMap::new()),
        failed_launches: Mutex::new(HashMap::new()),
        lost: Mutex::new(Vec::new()),
        child: Mutex::new(child),
        worker: Mutex::new(None),
        stopping: AtomicBool::new(false),
        failed: AtomicBool::new(false),
    });

    let cancel_setup = Arc::new(tokio::sync::Notify::new());
    let result = (|| {
        let cancelled = Arc::clone(&cancel_setup);
        let (init_tx, init_rx) = mpsc::channel::<Result<(), String>>();
        let conn_worker = Arc::clone(&conn);
        let incarnation = config.incarnation;
        let expected = config.expected_identity.clone();
        let handle = thread::Builder::new()
            .name(reconnect::IO_THREAD_NAME.to_owned())
            .spawn(move || {
                let rt = match tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    Ok(rt) => rt,
                    Err(e) => {
                        let _ =
                            init_tx.send(Err(format!("Failed to build execd tokio runtime: {e}")));
                        return;
                    }
                };
                rt.block_on(async {
                    tokio::select! {
                        _ = cancelled.notified() => {}
                        _ = run_execd_io_loop(conn_worker, incarnation, expected, cmd_rx, init_tx) => {}
                    }
                });
            })
            .map_err(|e| format!("Failed to spawn execd I/O worker: {e}"))?;

        *lock_unpoisoned(&conn.worker) = Some(handle);
        let timeout = if conn.recovery.is_some() {
            Duration::from_secs(120)
        } else {
            HANDSHAKE_TIMEOUT + Duration::from_secs(5)
        };
        match init_rx.recv_timeout(timeout) {
            Ok(Ok(())) => {
                if conn.recovery.is_some() {
                    recovery::open(&conn)?;
                    return Ok(Arc::clone(&conn));
                }
                // Send `open` to activate authority after `barrier`.
                let open_req = json!({
                    "v": conn.protocol_version(),
                    "rootId": conn.root_id,
                    "rootEpoch": conn.authority.root_epoch,
                    "authorityInstanceId": conn.authority.authority_instance_id,
                    "type": "open",
                });
                conn.request_global("opened", &open_req)?;
                Ok(Arc::clone(&conn))
            }
            Ok(Err(err)) => {
                conn.fail_all(&err);
                Err(err)
            }
            Err(_) => {
                let err = "Timed out during execd pipe handshake.".to_owned();
                conn.fail_all(&err);
                Err(err)
            }
        }
    })();
    if result.is_err() {
        // Only a newly spawned service is ours to terminate. An existing
        // service may still own executions awaiting readoption.
        if let Some(mut child) = lock_unpoisoned(&conn.child).take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        cancel_setup.notify_one();
        if let Some(worker) = lock_unpoisoned(&conn.worker).take() {
            let _ = worker.join();
        }
    }
    result
}

async fn run_execd_io_loop(
    conn: Arc<ExecdConnection>,
    incarnation: u64,
    expected: Option<ExpectedExecdIdentity>,
    cmd_rx: tokio::sync::mpsc::Receiver<IoCommand>,
    init_tx: mpsc::Sender<Result<(), String>>,
) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct CancelPendingOnDrop(Arc<ExecdConnection>);
    impl Drop for CancelPendingOnDrop {
        fn drop(&mut self) {
            self.0
                .cancel_pending_global("Executor service I/O loop exited.");
        }
    }
    let _cancel_pending_guard = CancelPendingOnDrop(Arc::clone(&conn));

    #[cfg(unix)]
    let stream_res = tokio::time::timeout(
        HANDSHAKE_TIMEOUT,
        tokio::net::UnixStream::connect(&conn.identity.endpoint),
    )
    .await
    .map_err(|_| "Timed out connecting to execd socket.".to_owned())
    .and_then(|r| r.map_err(|e| format!("Failed to connect to execd socket: {e}")));

    #[cfg(windows)]
    let stream_res = {
        use tokio::net::windows::named_pipe::ClientOptions;
        let endpoint = conn.identity.endpoint.clone();
        let deadline = tokio::time::Instant::now() + HANDSHAKE_TIMEOUT;
        loop {
            match ClientOptions::new().open(&endpoint) {
                Ok(client) => break Ok(client),
                Err(_) if tokio::time::Instant::now() < deadline => {
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
                Err(e) => break Err(format!("Failed to open execd named pipe: {e}")),
            }
        }
    };

    #[cfg(not(any(unix, windows)))]
    let stream_res: Result<tokio::net::TcpStream, String> =
        Err("Unsupported platform for execd IPC.".to_owned());

    let stream = match stream_res {
        Ok(s) => s,
        Err(err) => {
            let _ = init_tx.send(Err(err));
            return;
        }
    };

    let (mut reader, mut writer) = tokio::io::split(stream);
    let mut wire_buf = Vec::<u8>::with_capacity(64 * 1024);

    // 1. Read newline-delimited `server-challenge`.
    let challenge_bytes =
        match read_ndjson_line(&mut reader, &mut wire_buf, HANDSHAKE_TIMEOUT).await {
            Ok(line) => line,
            Err(err) => {
                let _ = init_tx.send(Err(err));
                return;
            }
        };
    let challenge_val: Value = match serde_json::from_slice(&challenge_bytes) {
        Ok(v) => v,
        Err(e) => {
            let _ = init_tx.send(Err(format!("Invalid execd challenge JSON: {e}")));
            return;
        }
    };
    if challenge_val.get("type").and_then(Value::as_str) != Some("server-challenge")
        || challenge_val
            .get("executorInstanceId")
            .and_then(Value::as_str)
            != Some(conn.identity.executor_instance_id.as_str())
        || challenge_val.get("pipeEndpoint").and_then(Value::as_str)
            != Some(conn.identity.endpoint.as_str())
        || challenge_val.get("protocolVersion").and_then(Value::as_u64)
            != Some(conn.protocol_version())
        || conn.recovery.as_ref().is_some_and(|recovery| {
            challenge_val.get("migrationId").and_then(Value::as_str)
                != Some(recovery.migration_id())
        })
    {
        let _ = init_tx.send(Err(
            "Executor server-challenge identity mismatch.".to_owned()
        ));
        return;
    }
    if conn.identity.from_service_ready
        && (challenge_val.get("executorStoreId").and_then(Value::as_str)
            != Some(conn.identity.executor_store_id.as_str())
            || challenge_val.get("pid").and_then(Value::as_u64)
                != Some(u64::from(conn.identity.pid))
            || challenge_val.get("creationTicks").and_then(Value::as_str)
                != Some(conn.identity.creation_ticks.as_str())
            || challenge_val.get("bootId").and_then(Value::as_str)
                != Some(conn.identity.boot_id.as_str())
            || challenge_val
                .get("highestAcceptedEpoch")
                .and_then(Value::as_u64)
                != Some(conn.identity.highest_accepted_epoch))
    {
        let _ = init_tx.send(Err(
            "Executor challenge differs from bootstrap identity.".to_owned()
        ));
        return;
    }
    if let Some(exp) = &expected
        && (challenge_val.get("executorStoreId").and_then(Value::as_str)
            != Some(exp.executor_store_id.as_str())
            || challenge_val.get("pid").and_then(Value::as_u64) != Some(u64::from(exp.pid))
            || challenge_val.get("creationTicks").and_then(Value::as_str)
                != Some(exp.creation_ticks.as_str())
            || challenge_val.get("bootId").and_then(Value::as_str) != Some(exp.boot_id.as_str()))
    {
        let _ = init_tx.send(Err("Reconnected executor identity differs.".to_owned()));
        return;
    }

    let supports = |name: &str| {
        challenge_val
            .get("capabilities")
            .and_then(Value::as_array)
            .is_some_and(|caps| caps.iter().any(|cap| cap.as_str() == Some(name)))
    };
    conn.pipe_custody
        .store(supports("pipe-custody-v1"), Ordering::Release);
    conn.merges_stderr
        .store(supports("pipe-stderr-merge-v1"), Ordering::Release);
    conn.tails_stderr
        .store(supports("pipe-stderr-tail-v1"), Ordering::Release);
    conn.orphan_reconcile
        .store(supports("orphan-reconcile-v1"), Ordering::Release);

    // 2. Compute clientProof and send `connect`.
    let client_nonce = match random_hex(24) {
        Ok(n) => n,
        Err(err) => {
            let _ = init_tx.send(Err(err));
            return;
        }
    };
    let mut transcript = compute_connect_transcript(
        &challenge_bytes,
        &conn.identity.endpoint,
        &conn.root_id,
        conn.authority.root_epoch,
        &conn.authority.authority_instance_id,
        incarnation,
        &client_nonce,
    );
    if let Some(recovery) = &conn.recovery {
        transcript = compute_recovery_transcript(recovery.migration_id(), &transcript);
    }
    let client_proof = sign_hmac_sha256_hex(&conn.identity.control_key, &transcript);
    let mut server_transcript = transcript;
    server_transcript.push(1);

    let mut connect_frame = json!({
        "type": "connect",
        "rootId": conn.root_id,
        "executorInstanceId": conn.identity.executor_instance_id,
        "protocolVersion": conn.protocol_version(),
        "clientNonce": client_nonce,
        "rootEpoch": conn.authority.root_epoch,
        "authorityInstanceId": conn.authority.authority_instance_id,
        "incarnation": incarnation,
        "clientProof": client_proof,
    });
    if let Some(recovery) = &conn.recovery {
        connect_frame["migrationId"] = json!(recovery.migration_id());
    }
    let connect_line = format!("{connect_frame}\n");
    if let Err(e) = writer.write_all(connect_line.as_bytes()).await {
        let _ = init_tx.send(Err(format!("Failed to write execd connect frame: {e}")));
        return;
    }
    let _ = writer.flush().await;

    // 3. Read `connect-accept` (still NDJSON before binary framing starts).
    let accept_bytes = match read_ndjson_line(&mut reader, &mut wire_buf, HANDSHAKE_TIMEOUT).await {
        Ok(line) => line,
        Err(err) => {
            let _ = init_tx.send(Err(err));
            return;
        }
    };
    let accept_val: Value = match serde_json::from_slice(&accept_bytes) {
        Ok(v) => v,
        Err(e) => {
            let _ = init_tx.send(Err(format!("Invalid execd connect-accept JSON: {e}")));
            return;
        }
    };
    if accept_val.get("type").and_then(Value::as_str) != Some("connect-accept") {
        let detail = accept_val
            .get("detail")
            .and_then(Value::as_str)
            .unwrap_or("Executor authentication rejected.");
        let _ = init_tx.send(Err(detail.to_owned()));
        return;
    }
    let server_proof = accept_val
        .get("serverProof")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !verify_hmac_sha256_hex(&conn.identity.control_key, &server_transcript, server_proof) {
        let _ = init_tx.send(Err("Executor serverProof verification failed.".to_owned()));
        return;
    }
    if let Err(err) = recovery::record(&conn, &challenge_val) {
        let _ = init_tx.send(Err(err));
        return;
    }

    // 4. After `connect-accept`, binary framing is active. Decode `barrier`
    //    (supporting both Frame::Json binary frames and NDJSON fallback).
    let mut decoder = ExecdWireDecoder::new();
    let mut seen_barrier = false;
    let mut transfer = recovery::Transfer::new(Arc::clone(&conn));
    if !wire_buf.is_empty() {
        let tail = std::mem::take(&mut wire_buf);
        if tail.first() == Some(&b'{') {
            wire_buf = tail;
        } else {
            decoder.push(&tail);
        }
    }

    struct AbortOnDrop(tokio::task::JoinHandle<()>);
    impl Drop for AbortOnDrop {
        fn drop(&mut self) {
            self.0.abort();
        }
    }

    let (writer_done_tx, mut writer_done_rx) = tokio::sync::oneshot::channel::<Option<String>>();
    let writer_conn = Arc::clone(&conn);
    let writer_task = tokio::spawn(async move {
        let result = writer_conn.write_commands(cmd_rx, writer).await;
        let _ = writer_done_tx.send(result.err());
    });
    let _writer_guard = AbortOnDrop(writer_task);

    let mut read_chunk = vec![0u8; 64 * 1024];
    let mut renewal_tick: Option<tokio::time::Interval> = None;

    loop {
        // Drain any complete frames already buffered before reading more.
        if !wire_buf.is_empty() && wire_buf.first() == Some(&b'{') {
            while let Some(pos) = wire_buf.iter().position(|b| *b == b'\n') {
                let line = wire_buf[..pos].to_vec();
                wire_buf.drain(..=pos);
                let val: Value = match if conn.recovery.is_some() {
                    recovery::parse(&line)
                } else {
                    serde_json::from_slice(&line).map_err(|e| e.to_string())
                } {
                    Ok(v) => v,
                    Err(e) => {
                        let msg = format!("Malformed execd NDJSON frame: {e}");
                        if !seen_barrier {
                            let _ = init_tx.send(Err(msg.clone()));
                        }
                        conn.fail_all(&msg);
                        return;
                    }
                };
                if !seen_barrier && conn.recovery.is_some() {
                    match transfer.receive(&conn, val, line.len()) {
                        Ok(true) => {
                            seen_barrier = true;
                            let _ = init_tx.send(Ok(()));
                        }
                        Ok(false) => {}
                        Err(msg) => {
                            let _ = init_tx.send(Err(msg.clone()));
                            conn.fail_all(&msg);
                            return;
                        }
                    }
                    continue;
                }
                if !seen_barrier {
                    if val.get("type").and_then(Value::as_str) == Some("barrier") {
                        if let Err(msg) = record_barrier(&conn, val) {
                            let _ = init_tx.send(Err(msg.clone()));
                            conn.fail_all(&msg);
                            return;
                        }
                        seen_barrier = true;
                        let _ = init_tx.send(Ok(()));
                    } else {
                        let _ = conn.handle_json_value(&val);
                    }
                } else if let Err(msg) = conn.handle_json_value(&val) {
                    conn.fail_all(&msg);
                    return;
                }
                if !wire_buf.is_empty() && wire_buf.first() != Some(&b'{') {
                    let rest = std::mem::take(&mut wire_buf);
                    decoder.push(&rest);
                    break;
                }
            }
        }

        loop {
            match decoder.next_binary() {
                Ok(Some(frame)) => {
                    if !seen_barrier && conn.recovery.is_some() {
                        let DecodedWireFrame::Json(payload) = frame else {
                            let msg = "Unexpected executor recovery frame.".to_owned();
                            let _ = init_tx.send(Err(msg.clone()));
                            conn.fail_all(&msg);
                            return;
                        };
                        let result = recovery::parse(payload)
                            .and_then(|val| transfer.receive(&conn, val, payload.len()));
                        match result {
                            Ok(true) => {
                                seen_barrier = true;
                                let _ = init_tx.send(Ok(()));
                            }
                            Ok(false) => {}
                            Err(msg) => {
                                let _ = init_tx.send(Err(msg.clone()));
                                conn.fail_all(&msg);
                                return;
                            }
                        }
                        continue;
                    }
                    if !seen_barrier
                        && let DecodedWireFrame::Json(payload) = frame
                        && let Ok(val) = serde_json::from_slice::<Value>(payload)
                        && val.get("type").and_then(Value::as_str) == Some("barrier")
                    {
                        if let Err(msg) = record_barrier(&conn, val) {
                            let _ = init_tx.send(Err(msg.clone()));
                            conn.fail_all(&msg);
                            return;
                        }
                        seen_barrier = true;
                        let _ = init_tx.send(Ok(()));
                        continue;
                    }
                    if let Err(msg) = conn.handle_wire_frame(frame) {
                        if !seen_barrier {
                            let _ = init_tx.send(Err(msg.clone()));
                        }
                        conn.fail_all(&msg);
                        return;
                    }
                }
                Ok(None) => break,
                Err(err) => {
                    let msg = format!("Executor binary framing error: {err}");
                    if !seen_barrier {
                        let _ = init_tx.send(Err(msg.clone()));
                    }
                    conn.fail_all(&msg);
                    return;
                }
            }
        }

        let renew_needed = seen_barrier
            && !conn.stopping.load(Ordering::Acquire)
            && lock_unpoisoned(&conn.executions)
                .values()
                .any(ExecutionSlot::needs_renewal);
        if renew_needed && renewal_tick.is_none() {
            let mut tick = tokio::time::interval_at(
                tokio::time::Instant::now() + LEASE_RENEWAL_INTERVAL,
                LEASE_RENEWAL_INTERVAL,
            );
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            renewal_tick = Some(tick);
        } else if !renew_needed {
            renewal_tick = None;
        }
        tokio::select! {
            biased;
            writer_res = &mut writer_done_rx => {
                if let Ok(Some(msg)) = writer_res {
                    if !seen_barrier {
                        let _ = init_tx.send(Err(msg.clone()));
                    }
                    conn.fail_all(&msg);
                }
                return;
            }
            // Only this reader admits leases, on started/readopted. An overdue
            // tick must never overtake a pending start or readoption.
            _ = async { if let Some(tick) = &mut renewal_tick { tick.tick().await; } }, if renew_needed => {
                conn.renew_leases();
            }
            read_res = reader.read(&mut read_chunk) => {
                match read_res {
                    Ok(0) => {
                        if !conn.stopping.load(Ordering::Acquire) {
                            let msg = "Executor service pipe disconnected.".to_owned();
                            if !seen_barrier {
                                let _ = init_tx.send(Err(msg.clone()));
                            }
                            conn.fail_all(&msg);
                        }
                        return;
                    }
                    Ok(n) => {
                        let slice = &read_chunk[..n];
                        if (decoder.buffered_len() == 0
                            && wire_buf.is_empty()
                            && slice.first() == Some(&b'{'))
                            || !wire_buf.is_empty()
                        {
                            wire_buf.extend_from_slice(slice);
                        } else {
                            decoder.push(slice);
                        }
                    }
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(e) => {
                        if !conn.stopping.load(Ordering::Acquire) {
                            let msg = format!("Executor socket read error: {e}");
                            if !seen_barrier {
                                let _ = init_tx.send(Err(msg.clone()));
                            }
                            conn.fail_all(&msg);
                        }
                        return;
                    }
                }
            }
        }
    }
}

fn decode_inventory(conn: &ExecdConnection, frame: Value) -> Result<ExecdInventory, String> {
    const FRAME_FIELDS: &[&str] = &[
        "v",
        "rootId",
        "type",
        "rootEpoch",
        "authorityInstanceId",
        "executorStoreId",
        "highestAcceptedEpoch",
        "highestAdmittedOperationSeq",
        "items",
    ];
    const ITEM_FIELDS: &[&str] = &[
        "operationId",
        "operationSeq",
        "executionGenerationId",
        "leaseId",
        "scopeKey",
        "state",
        "pid",
        "creationTicks",
        "jobName",
        "remainingLeaseMs",
        "exitCode",
        "finalFromByte",
        "finalToByte",
        "proof",
    ];
    let exact_fields = |value: &Value, fields: &[&str]| {
        value.as_object().is_some_and(|object| {
            object.len() == fields.len() && fields.iter().all(|field| object.contains_key(*field))
        })
    };
    if !exact_fields(&frame, FRAME_FIELDS)
        || frame["v"].as_u64() != Some(EXECD_PROTOCOL_VERSION)
        || !matches!(frame["type"].as_str(), Some("barrier" | "inventory"))
        || frame["rootId"].as_str() != Some(conn.root_id.as_str())
        || frame["rootId"].as_str() != Some(conn.authority.root_id.as_str())
        || frame["rootEpoch"].as_u64() != Some(conn.authority.root_epoch)
        || frame["authorityInstanceId"].as_str()
            != Some(conn.authority.authority_instance_id.as_str())
        || !frame["items"].as_array().is_some_and(|items| {
            items.len() <= 4096 && items.iter().all(|item| exact_fields(item, ITEM_FIELDS))
        })
    {
        return Err("Invalid executor inventory envelope or authority.".into());
    }
    let inventory: ExecdInventory =
        serde_json::from_value(frame).map_err(|e| format!("Invalid execd inventory reply: {e}"))?;
    let valid_uuid = |value: &str| {
        Uuid::parse_str(value).is_ok_and(|id| {
            let bytes = id.as_bytes();
            id.hyphenated().to_string().eq_ignore_ascii_case(value)
                && (bytes.iter().all(|byte| *byte == 0)
                    || bytes.iter().all(|byte| *byte == 0xff)
                    || ((1..=8).contains(&(bytes[6] >> 4)) && bytes[8] & 0xc0 == 0x80))
        })
    };
    const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
    if !valid_uuid(&inventory.executor_store_id)
        || !valid_uuid(&conn.root_id)
        || !valid_uuid(&conn.authority.authority_instance_id)
        || conn.authority.root_epoch == 0
        || conn.authority.root_epoch > MAX_SAFE_INTEGER
        || inventory.highest_accepted_epoch > conn.authority.root_epoch
        || inventory.highest_admitted_operation_seq > MAX_SAFE_INTEGER
        || (!conn.identity.executor_store_id.is_empty()
            && inventory.executor_store_id != conn.identity.executor_store_id)
        || inventory.highest_admitted_operation_seq < conn.identity.highest_admitted_operation_seq
        || inventory.highest_accepted_epoch < conn.identity.highest_accepted_epoch
    {
        return Err("Executor inventory identity or high-water mark changed.".into());
    }
    let retired_proof = json!({
        "executorConfirmed": true, "kernelEmpty": true,
        "resourcesJoined": true, "launchEffectsFenced": true
    });
    let mut previous_seq = 0;
    let mut operations = HashSet::new();
    let mut generations = HashSet::new();
    let mut leases = HashSet::new();
    let mut jobs = HashSet::new();
    let mut processes = HashSet::new();
    for item in &inventory.items {
        let valid_ticks = item.creation_ticks.as_deref().is_none_or(|ticks| {
            !ticks.is_empty()
                && !ticks.starts_with('0')
                && ticks.len() <= 20
                && ticks.bytes().all(|byte| byte.is_ascii_digit())
        });
        let valid_text = |text: &str, max: usize| {
            !text.is_empty() && text.encode_utf16().count() <= max && !text.contains('\0')
        };
        let valid_range = match (item.final_from_byte, item.final_to_byte) {
            (None, None) => true,
            (Some(from), Some(to)) => {
                from <= to
                    && to <= MAX_SAFE_INTEGER
                    && matches!(item.state.as_str(), "retired" | "unresolved")
            }
            _ => false,
        };
        if item.operation_seq == 0
            || item.operation_seq > inventory.highest_admitted_operation_seq
            || item.operation_seq <= previous_seq
            || !valid_uuid(&item.operation_id)
            || !valid_uuid(&item.execution_generation_id)
            || !valid_uuid(&item.lease_id)
            || !item
                .operation_id
                .eq_ignore_ascii_case(&item.execution_generation_id)
            || !operations.insert(item.operation_id.to_ascii_lowercase())
            || !generations.insert(item.execution_generation_id.to_ascii_lowercase())
            || !leases.insert(item.lease_id.to_ascii_lowercase())
            || item
                .job_name
                .as_ref()
                .is_some_and(|job| !valid_text(job, 512) || !jobs.insert(job.to_ascii_lowercase()))
            || !valid_text(&item.scope_key, 200)
            || !valid_ticks
            || item.pid == Some(0)
            || item.pid.is_some() != item.creation_ticks.is_some()
            || (!matches!(item.state.as_str(), "retired" | "not-admitted")
                && item
                    .pid
                    .zip(item.creation_ticks.as_ref())
                    .is_some_and(|(pid, ticks)| !processes.insert((pid, ticks.clone()))))
            || item
                .remaining_lease_ms
                .is_some_and(|ms| ms > MAX_SAFE_INTEGER)
            || item
                .exit_code
                .is_some_and(|code| code.unsigned_abs() > MAX_SAFE_INTEGER)
            || !matches!(
                item.state.as_str(),
                "starting"
                    | "running"
                    | "orphaned"
                    | "exited"
                    | "retiring"
                    | "retired"
                    | "unresolved"
                    | "not-admitted"
            )
            || (item.state == "orphaned"
                && (item.pid.is_none() || item.remaining_lease_ms.is_none()))
            || (matches!(item.state.as_str(), "running" | "exited") && item.pid.is_none())
            || (item.state == "not-admitted" && item.pid.is_some())
            || (item.exit_code.is_some()
                && !matches!(
                    item.state.as_str(),
                    "exited" | "retiring" | "retired" | "unresolved"
                ))
            || !valid_range
            || (item.state == "retired" && item.proof != retired_proof)
            || (item.state != "retired" && !item.proof.is_null())
        {
            return Err("Invalid executor inventory sequence or retirement proof.".into());
        }
        previous_seq = item.operation_seq;
    }
    Ok(inventory)
}

fn record_barrier(conn: &ExecdConnection, barrier: Value) -> Result<(), String> {
    let inventory = decode_inventory(conn, barrier)?;
    let next = inventory.highest_admitted_operation_seq.saturating_add(1);
    conn.next_op_seq.fetch_max(next, Ordering::AcqRel);
    *lock_unpoisoned(&conn.barrier_items) = inventory.items;
    Ok(())
}

async fn read_ndjson_line<R: tokio::io::AsyncRead + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    timeout: Duration,
) -> Result<Vec<u8>, String> {
    use tokio::io::AsyncReadExt;

    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if let Some(pos) = buf.iter().position(|b| *b == b'\n') {
            let mut line = buf[..pos].to_vec();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            buf.drain(..=pos);
            return Ok(line);
        }
        if buf.len() > MAX_EXECD_FRAME_BYTES {
            return Err("Executor handshake frame exceeds limit.".to_owned());
        }
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return Err("Timed out reading execd handshake frame.".to_owned());
        }
        let mut chunk = [0u8; 4096];
        let read_res = tokio::time::timeout(deadline - now, reader.read(&mut chunk))
            .await
            .map_err(|_| "Timed out reading execd handshake frame.".to_owned())?;
        match read_res {
            Ok(0) => return Err("Executor closed pipe during handshake.".to_owned()),
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("Executor handshake read failed: {e}")),
        }
    }
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests;
