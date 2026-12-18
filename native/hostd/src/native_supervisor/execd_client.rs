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
use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use aws_lc_rs::hmac;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use poracode_framing::{Frame, FrameDecoder, FrameError, FrameLimit};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

/// `poracode-execd` wire protocol version.
pub const EXECD_PROTOCOL_VERSION: u64 = 5;
/// Maximum size of one control or binary frame payload (1 MiB).
pub const MAX_EXECD_FRAME_BYTES: usize = 1024 * 1024;
/// Maximum input bytes sent in one `input` frame (48 KiB, within the 64 KiB cap).
pub const MAX_EXECD_INPUT_CHUNK_BYTES: usize = 48 * 1024;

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
#[derive(Clone, Debug)]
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
}

impl ExecdClientConfig {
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
    pub cols: u16,
    pub rows: u16,
    pub mode: StartMode,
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
            cols: 120,
            rows: 30,
            mode: StartMode::Pty,
            status_rules: None,
            auto_response_rules: None,
        }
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
            on_error: None,
        }
    }
}

/// One item reported in `execd` `barrier` or `inventory` replies.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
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

/// Portable direct-child / POSIX-PTY execution used when no `poracode-execd`
/// binary is available.
pub struct DirectProcessExecution {
    execution_generation_id: String,
    stream_generation_id: String,
    scope_key: String,
    mode: StartMode,
    state: Arc<(Mutex<DirectInner>, Condvar)>,
    worker_handles: Mutex<Vec<JoinHandle<()>>>,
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
                    loop {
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
                .stderr(Stdio::piped());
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
            let stderr = child.stderr.take();
            #[cfg(unix)]
            let writer_file = stdin.map(|s| {
                use std::os::unix::io::{FromRawFd, IntoRawFd};
                // SAFETY: transferring ownership of `ChildStdin`'s fd to `File`.
                unsafe { std::fs::File::from_raw_fd(s.into_raw_fd()) }
            });

            let state = Arc::new((
                Mutex::new(DirectInner {
                    pid: Some(pid),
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
        let mut cmd = Command::new(&params.command);
        cmd.args(&params.args)
            .current_dir(&params.cwd)
            .env_clear()
            .envs(&params.env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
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
        let stderr = child.stderr.take();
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
            ExecutionBackend::Execd(e) => &e.stream_generation_id,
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
    scope_key: String,
    mode: StartMode,
    pid: AtomicU64,
    next_input_seq: AtomicU64,
    exited: AtomicBool,
    retired: AtomicBool,
    retired_cv: (Mutex<Option<bool>>, Condvar),
}

impl ExecdManagedExecution {
    fn execution_fields(&self) -> Value {
        json!({
            "v": EXECD_PROTOCOL_VERSION,
            "rootId": self.client.root_id,
            "operationId": self.operation_id,
            "operationSeq": self.operation_seq,
            "executionGenerationId": self.execution_generation_id,
            "leaseId": self.lease_id,
            "streamGenerationId": self.stream_generation_id,
        })
    }

    fn write_input(&self, data: &[u8]) -> Result<(), String> {
        if data.is_empty() {
            return Ok(());
        }
        if self.exited.load(Ordering::Acquire) || self.retired.load(Ordering::Acquire) {
            return Err("Execution has already exited.".to_owned());
        }
        for chunk in data.chunks(MAX_EXECD_INPUT_CHUNK_BYTES) {
            let seq = self.next_input_seq.fetch_add(1, Ordering::AcqRel);
            let mut frame = self.execution_fields();
            if let Some(obj) = frame.as_object_mut() {
                obj.insert("type".to_owned(), json!("input"));
                obj.insert("inputSeq".to_owned(), json!(seq));
                obj.insert("data".to_owned(), json!(STANDARD.encode(chunk)));
            }
            self.client.send_json_line(&frame)?;
        }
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
        self.client.send_json_line(&frame)
    }

    fn send_renew(&self) -> Result<(), String> {
        if self.exited.load(Ordering::Acquire) || self.retired.load(Ordering::Acquire) {
            return Ok(());
        }
        self.send_simple_action("renew")
    }

    fn mark_retired(&self) {
        self.retired.store(true, Ordering::Release);
        let mut guard = lock_unpoisoned(&self.retired_cv.0);
        *guard = Some(true);
        self.retired_cv.1.notify_all();
    }

    fn mark_retirement_unconfirmed(&self) {
        let mut guard = lock_unpoisoned(&self.retired_cv.0);
        if guard.is_none() {
            *guard = Some(false);
            self.retired_cv.1.notify_all();
        }
    }

    fn close(&self) -> Result<bool, String> {
        let outcome_known = lock_unpoisoned(&self.retired_cv.0).is_some();
        if !outcome_known && !self.retired.load(Ordering::Acquire) {
            let mut frame = self.execution_fields();
            if let Some(obj) = frame.as_object_mut() {
                obj.insert("type".to_owned(), json!("close"));
            }
            let _ = self.client.send_json_line(&frame);
            let deadline = Instant::now() + SHUTDOWN_DRAIN_TIMEOUT;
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
        }
        let retired = self.retired.load(Ordering::Acquire);
        self.client.forget_execution(&self.execution_generation_id);
        Ok(retired)
    }
}

enum IoCommand {
    SendFrame(String),
    Shutdown,
}

struct PendingReply {
    expected_type: &'static str,
    tx: mpsc::Sender<Result<Value, String>>,
}

struct ExecutionSlot {
    execution: Arc<ExecdManagedExecution>,
    callbacks: ExecutionCallbacks,
    start_waiter: Option<mpsc::Sender<Result<Value, String>>>,
    readopt_waiter: Option<mpsc::Sender<Result<Value, String>>>,
    output_cursor: u64,
}

struct ExecdConnection {
    root_id: String,
    authority: ExecdAuthority,
    identity: ServiceIdentity,
    barrier_items: Mutex<Vec<ExecdInventoryItem>>,
    next_op_seq: AtomicU64,
    cmd_tx: Mutex<Option<tokio::sync::mpsc::UnboundedSender<IoCommand>>>,
    pending_global: Mutex<Option<PendingReply>>,
    executions: Mutex<HashMap<String, ExecutionSlot>>,
    child: Mutex<Option<Child>>,
    worker: Mutex<Option<JoinHandle<()>>>,
    stopping: AtomicBool,
    failed: AtomicBool,
}

impl ExecdConnection {
    fn send_json_line(&self, value: &Value) -> Result<(), String> {
        if self.failed.load(Ordering::Acquire) {
            return Err("Executor service connection is closed.".to_owned());
        }
        let mut line = serde_json::to_string(value)
            .map_err(|e| format!("Failed to serialize execd request: {e}"))?;
        line.push('\n');
        if line.len() > MAX_EXECD_FRAME_BYTES {
            return Err("Executor control frame exceeds maximum size.".to_owned());
        }
        let guard = lock_unpoisoned(&self.cmd_tx);
        let Some(tx) = guard.as_ref() else {
            return Err("Executor service transport is not connected.".to_owned());
        };
        tx.send(IoCommand::SendFrame(line))
            .map_err(|_| "Executor service transport closed.".to_owned())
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
        lock_unpoisoned(&self.executions).remove(&key);
    }

    fn fail_all(&self, reason: &str) {
        if self.failed.swap(true, Ordering::AcqRel) {
            self.cancel_pending_global(reason);
            return;
        }
        self.cancel_pending_global(reason);
        let slots: Vec<ExecutionSlot> = {
            let mut map = lock_unpoisoned(&self.executions);
            map.drain().map(|(_, slot)| slot).collect()
        };
        for mut slot in slots {
            if let Some(waiter) = slot.start_waiter.take() {
                let _ = waiter.send(Err(reason.to_owned()));
            }
            if let Some(waiter) = slot.readopt_waiter.take() {
                let _ = waiter.send(Err(reason.to_owned()));
            }
            slot.execution.mark_retired();
            if let Some(cb) = &slot.callbacks.on_error {
                cb(reason);
            }
            if !slot.execution.exited.swap(true, Ordering::AcqRel) {
                (slot.callbacks.on_exit)(None);
            }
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
                        slot.execution.stream_generation_id.clone(),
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
                let value: Value = serde_json::from_slice(payload)
                    .map_err(|e| format!("Invalid execd JSON reply: {e}"))?;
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
                        map.get_mut(&key)
                            .and_then(|slot| slot.readopt_waiter.take())
                    };
                    if let Some(tx) = waiter {
                        let _ = tx.send(Ok(value.clone()));
                    }
                    return Ok(());
                }
                "started" => {
                    let waiter = {
                        let mut map = lock_unpoisoned(&self.executions);
                        if let Some(slot) = map.get_mut(&key) {
                            if let Some(pid) = value.get("pid").and_then(Value::as_u64) {
                                slot.execution.pid.store(pid, Ordering::Release);
                            }
                            slot.start_waiter.take()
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
                            slot.execution.stream_generation_id.clone(),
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
                "retired" => {
                    let exec = {
                        let map = lock_unpoisoned(&self.executions);
                        map.get(&key).map(|slot| Arc::clone(&slot.execution))
                    };
                    if let Some(exec) = exec {
                        exec.mark_retired();
                    }
                    return Ok(());
                }
                "renewed" => return Ok(()),
                "error" => {
                    let code = value.get("code").and_then(Value::as_str).unwrap_or("");
                    let detail = value
                        .get("detail")
                        .and_then(Value::as_str)
                        .unwrap_or("executor execution error")
                        .to_owned();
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

        if let Some(pending) = lock_unpoisoned(&self.pending_global).take() {
            if pending.expected_type == kind {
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
    Execd(Arc<ExecdConnection>),
    Direct {
        executions: Mutex<HashMap<String, Arc<DirectProcessExecution>>>,
    },
}

/// Client for `poracode-execd` v5 custody daemon with automatic portable fallback.
pub struct ExecdClient {
    config: ExecdClientConfig,
    backend: ClientBackend,
    extra_env: Mutex<BTreeMap<String, String>>,
    closed: AtomicBool,
}

impl ExecdClient {
    /// Resolve the `poracode-execd` binary path using:
    /// 1. explicit path if provided and exists,
    /// 2. `PORACODE_EXECD_PATH` / `PORACODE_EXECD_BIN` env vars,
    /// 3. sibling to `std::env::current_exe()`,
    /// 4. `resources/execd/<target>/poracode-execd` (or `execd-v1`) relative to
    ///    current exe ancestors or cwd.
    pub fn resolve_execd_binary(explicit: Option<&Path>) -> Option<PathBuf> {
        if let Some(path) = explicit
            && is_executable_file(path)
        {
            return Some(path.to_path_buf());
        }
        for env_key in ["PORACODE_EXECD_PATH", "PORACODE_EXECD_BIN"] {
            if let Some(val) = std::env::var_os(env_key) {
                let candidate = PathBuf::from(val);
                if is_executable_file(&candidate) {
                    return Some(candidate);
                }
            }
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
            if let Ok(cwd) = std::env::current_dir() {
                roots.push(cwd);
            }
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
        if config.force_direct_fallback {
            return Ok(Self {
                config,
                backend: ClientBackend::Direct {
                    executions: Mutex::new(HashMap::new()),
                },
                extra_env: Mutex::new(BTreeMap::new()),
                closed: AtomicBool::new(false),
            });
        }

        if let (Some(endpoint), Some(control_key), Some(exec_inst)) = (
            config.reconnect_endpoint.as_ref(),
            config.control_key,
            config.executor_instance_id.as_ref(),
        ) {
            let conn = connect_existing_execd(&config, endpoint, exec_inst, control_key)?;
            return Ok(Self {
                config,
                backend: ClientBackend::Execd(conn),
                extra_env: Mutex::new(BTreeMap::new()),
                closed: AtomicBool::new(false),
            });
        }

        let Some(binary) = Self::resolve_execd_binary(config.execd_binary.as_deref()) else {
            return Ok(Self {
                config,
                backend: ClientBackend::Direct {
                    executions: Mutex::new(HashMap::new()),
                },
                extra_env: Mutex::new(BTreeMap::new()),
                closed: AtomicBool::new(false),
            });
        };

        let conn = spawn_and_connect_execd(&config, &binary)?;
        Ok(Self {
            config,
            backend: ClientBackend::Execd(conn),
            extra_env: Mutex::new(BTreeMap::new()),
            closed: AtomicBool::new(false),
        })
    }

    /// Merge supervisor environment overrides applied to spawned executions.
    pub fn merge_extra_env(&self, extra_env: &BTreeMap<String, String>) {
        let mut guard = lock_unpoisoned(&self.extra_env);
        for (key, value) in extra_env {
            guard.insert(key.clone(), value.clone());
        }
    }

    pub fn is_execd_connected(&self) -> bool {
        match &self.backend {
            ClientBackend::Execd(conn) => !conn.failed.load(Ordering::Acquire),
            ClientBackend::Direct { .. } => false,
        }
    }

    pub fn barrier_items(&self) -> Vec<ExecdInventoryItem> {
        match &self.backend {
            ClientBackend::Execd(conn) => lock_unpoisoned(&conn.barrier_items).clone(),
            ClientBackend::Direct { .. } => Vec::new(),
        }
    }

    pub fn inventory(&self) -> Result<ExecdInventory, String> {
        match &self.backend {
            ClientBackend::Execd(conn) => {
                let req = json!({
                    "v": EXECD_PROTOCOL_VERSION,
                    "rootId": conn.root_id,
                    "rootEpoch": conn.authority.root_epoch,
                    "authorityInstanceId": conn.authority.authority_instance_id,
                    "type": "inventory",
                });
                let reply = conn.request_global("inventory", &req)?;
                serde_json::from_value(reply)
                    .map_err(|e| format!("Invalid execd inventory reply: {e}"))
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
        {
            let env_guard = lock_unpoisoned(&self.extra_env);
            for (k, v) in env_guard.iter() {
                params.env.entry(k.clone()).or_insert_with(|| v.clone());
            }
        }
        let execution_generation_id = Uuid::new_v4().to_string();
        match &self.backend {
            ClientBackend::Direct { executions } => {
                let direct = DirectProcessExecution::spawn(
                    &params,
                    execution_generation_id.clone(),
                    callbacks,
                )?;
                lock_unpoisoned(executions).insert(execution_generation_id, Arc::clone(&direct));
                Ok(Arc::new(ExecdExecutionHandle {
                    backend: ExecutionBackend::Direct(direct),
                }))
            }
            ClientBackend::Execd(conn) => {
                let op_seq = conn.next_op_seq.fetch_add(1, Ordering::AcqRel);
                let lease_id = Uuid::new_v4().to_string();
                let stream_generation_id = Uuid::new_v4().to_string();
                let managed = Arc::new(ExecdManagedExecution {
                    client: Arc::clone(conn),
                    operation_id: execution_generation_id.clone(),
                    operation_seq: op_seq,
                    execution_generation_id: execution_generation_id.clone(),
                    lease_id,
                    stream_generation_id,
                    scope_key: params.scope_key.clone(),
                    mode: params.mode,
                    pid: AtomicU64::new(0),
                    next_input_seq: AtomicU64::new(1),
                    exited: AtomicBool::new(false),
                    retired: AtomicBool::new(false),
                    retired_cv: (Mutex::new(None), Condvar::new()),
                });

                let (start_tx, start_rx) = mpsc::channel();
                {
                    let mut map = lock_unpoisoned(&conn.executions);
                    map.insert(
                        execution_generation_id.to_ascii_lowercase(),
                        ExecutionSlot {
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
                    "v": EXECD_PROTOCOL_VERSION,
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
                    "mode": params.mode.as_str(),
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
                    conn.forget_execution(&execution_generation_id);
                    return Err(err);
                }
                match start_rx.recv_timeout(CONTROL_REQUEST_TIMEOUT) {
                    Ok(Ok(_started)) => Ok(Arc::new(ExecdExecutionHandle {
                        backend: ExecutionBackend::Execd(managed),
                    })),
                    Ok(Err(err)) => {
                        conn.forget_execution(&execution_generation_id);
                        Err(err)
                    }
                    Err(_) => {
                        conn.forget_execution(&execution_generation_id);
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
        let ClientBackend::Execd(conn) = &self.backend else {
            return Err("Readoption requires an active poracode-execd custody session.".to_owned());
        };
        let pid = item
            .pid
            .ok_or_else(|| "Orphaned inventory item is missing pid.".to_owned())?;
        let creation_ticks = item
            .creation_ticks
            .clone()
            .ok_or_else(|| "Orphaned inventory item is missing creationTicks.".to_owned())?;
        let new_lease_id = Uuid::new_v4().to_string();
        let new_stream_id = Uuid::new_v4().to_string();
        let preserved = preserved_stream_generation_id
            .map(str::to_owned)
            .unwrap_or_else(|| Uuid::new_v4().to_string());

        let managed = Arc::new(ExecdManagedExecution {
            client: Arc::clone(conn),
            operation_id: item.operation_id.clone(),
            operation_seq: item.operation_seq,
            execution_generation_id: item.execution_generation_id.clone(),
            lease_id: new_lease_id.clone(),
            stream_generation_id: new_stream_id.clone(),
            scope_key: item.scope_key.clone(),
            mode: StartMode::Pty,
            pid: AtomicU64::new(u64::from(pid)),
            next_input_seq: AtomicU64::new(1),
            exited: AtomicBool::new(false),
            retired: AtomicBool::new(false),
            retired_cv: (Mutex::new(None), Condvar::new()),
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
                    execution: Arc::clone(&managed),
                    callbacks,
                    start_waiter: None,
                    readopt_waiter: Some(tx),
                    output_cursor: committed_high_water_byte,
                },
            );
        }

        let req = json!({
            "v": EXECD_PROTOCOL_VERSION,
            "rootId": conn.root_id,
            "rootEpoch": conn.authority.root_epoch,
            "authorityInstanceId": conn.authority.authority_instance_id,
            "operationId": item.operation_id,
            "operationSeq": item.operation_seq,
            "executionGenerationId": item.execution_generation_id,
            "leaseId": item.lease_id,
            "streamGenerationId": new_stream_id,
            "type": "readopt",
            "executorInstanceId": conn.identity.executor_instance_id,
            "executorStoreId": conn.identity.executor_store_id,
            "pid": pid,
            "creationTicks": creation_ticks,
            "incarnation": self.config.incarnation,
            "newLeaseId": new_lease_id,
            "committedHighWaterByte": committed_high_water_byte,
            "preservedStreamGenerationId": preserved,
        });
        if let Err(err) = conn.send_json_line(&req) {
            conn.forget_execution(&item.execution_generation_id);
            return Err(err);
        }
        let reply = match rx.recv_timeout(CONTROL_REQUEST_TIMEOUT) {
            Ok(Ok(val)) => val,
            Ok(Err(err)) => {
                conn.forget_execution(&item.execution_generation_id);
                return Err(err);
            }
            Err(_) => {
                conn.forget_execution(&item.execution_generation_id);
                return Err("Timed out waiting for execd readopted reply.".to_owned());
            }
        };
        let parsed: ExecdReadopted = serde_json::from_value(reply)
            .map_err(|e| format!("Invalid execd readopted reply: {e}"))?;
        managed.next_input_seq.store(
            parsed.highest_input_seq.saturating_add(1),
            Ordering::Release,
        );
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
        let ClientBackend::Execd(conn) = &self.backend else {
            return Ok(());
        };
        let key = execution_generation_id.to_ascii_lowercase();
        let exec = lock_unpoisoned(&conn.executions)
            .get(&key)
            .map(|slot| Arc::clone(&slot.execution));
        if let Some(exec) = exec {
            exec.send_output_ack(committed_high_water_byte)?;
        }
        Ok(())
    }

    pub fn clean_shutdown(&self) -> Result<(), String> {
        if self.closed.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        match &self.backend {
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
            ClientBackend::Execd(conn) => {
                let active: Vec<Arc<ExecdManagedExecution>> = {
                    let map = lock_unpoisoned(&conn.executions);
                    map.values()
                        .map(|slot| Arc::clone(&slot.execution))
                        .collect()
                };
                for exec in active {
                    let _ = exec.close();
                }
                conn.stopping.store(true, Ordering::Release);
                if !conn.failed.load(Ordering::Acquire) {
                    let req = json!({
                        "v": EXECD_PROTOCOL_VERSION,
                        "rootId": conn.root_id,
                        "rootEpoch": conn.authority.root_epoch,
                        "authorityInstanceId": conn.authority.authority_instance_id,
                        "type": "shutdown",
                    });
                    let _ = conn.request_global_with_timeout(
                        "shutdown-complete",
                        &req,
                        SHUTDOWN_REQUEST_TIMEOUT,
                    );
                }
                if let Some(tx) = lock_unpoisoned(&conn.cmd_tx).take() {
                    let _ = tx.send(IoCommand::Shutdown);
                }
                if let Some(handle) = lock_unpoisoned(&conn.worker).take() {
                    let _ = handle.join();
                }
                if let Some(mut child) = lock_unpoisoned(&conn.child).take() {
                    let deadline = Instant::now() + SHUTDOWN_DRAIN_TIMEOUT;
                    loop {
                        match child.try_wait() {
                            Ok(Some(_)) => break,
                            Ok(None) if Instant::now() < deadline => {
                                thread::sleep(Duration::from_millis(20));
                            }
                            Ok(None) | Err(_) => {
                                let _ = child.kill();
                                let _ = child.wait();
                                break;
                            }
                        }
                    }
                }
                Ok(())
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

    let mut attempt = 0;
    let mut store_mode = initial_mode;
    let (child, ready_identity) = loop {
        attempt += 1;
        let provisioning = json!({
            "rootId": config.root_id,
            "executorInstanceId": executor_instance_id,
            "pipeEndpoint": endpoint,
            "controlKey": to_hex_lower(&control_key),
            "protocolVersion": EXECD_PROTOCOL_VERSION,
            "storeMode": store_mode,
        });
        let mut cmd = Command::new(binary);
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
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn poracode-execd: {e}"))?;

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
        let ready_res = read_service_ready_line(stdout, &config.root_id, &executor_instance_id);
        match ready_res {
            Ok(identity) => {
                break (
                    Some(child),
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
                let _ = child.wait();
                store_mode = "open";
                continue;
            }
            Err(ReadyError::Fatal(msg)) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(msg);
            }
            Err(ReadyError::StoreBusy) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Executor store remained busy.".to_owned());
            }
        }
    };

    establish_pipe_connection(config, ready_identity, child)
}

fn connect_existing_execd(
    config: &ExecdClientConfig,
    endpoint: &str,
    executor_instance_id: &str,
    control_key: [u8; 32],
) -> Result<Arc<ExecdConnection>, String> {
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
    establish_pipe_connection(config, identity, None)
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
) -> Result<ReadyFields, ReadyError> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        let res = reader.read_line(&mut line).map(|_| line);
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
        || value.get("protocolVersion").and_then(Value::as_u64) != Some(EXECD_PROTOCOL_VERSION)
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
    let (cmd_tx, cmd_rx) = tokio::sync::mpsc::unbounded_channel();
    let conn = Arc::new(ExecdConnection {
        root_id: config.root_id.clone(),
        authority: authority.clone(),
        identity: identity.clone(),
        barrier_items: Mutex::new(Vec::new()),
        next_op_seq: AtomicU64::new(identity.highest_admitted_operation_seq.saturating_add(1)),
        cmd_tx: Mutex::new(Some(cmd_tx)),
        pending_global: Mutex::new(None),
        executions: Mutex::new(HashMap::new()),
        child: Mutex::new(child),
        worker: Mutex::new(None),
        stopping: AtomicBool::new(false),
        failed: AtomicBool::new(false),
    });

    let (init_tx, init_rx) = mpsc::channel::<Result<(), String>>();
    let conn_worker = Arc::clone(&conn);
    let incarnation = config.incarnation;
    let expected = config.expected_identity.clone();
    let handle = thread::Builder::new()
        .name("execd-io".to_owned())
        .spawn(move || {
            let rt = match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(rt) => rt,
                Err(e) => {
                    let _ = init_tx.send(Err(format!("Failed to build execd tokio runtime: {e}")));
                    return;
                }
            };
            rt.block_on(run_execd_io_loop(
                conn_worker,
                incarnation,
                expected,
                cmd_rx,
                init_tx,
            ));
        })
        .map_err(|e| format!("Failed to spawn execd I/O worker: {e}"))?;

    *lock_unpoisoned(&conn.worker) = Some(handle);
    match init_rx.recv_timeout(HANDSHAKE_TIMEOUT + Duration::from_secs(5)) {
        Ok(Ok(())) => {
            // Send `open` to activate authority after `barrier`.
            let open_req = json!({
                "v": EXECD_PROTOCOL_VERSION,
                "rootId": conn.root_id,
                "rootEpoch": conn.authority.root_epoch,
                "authorityInstanceId": conn.authority.authority_instance_id,
                "type": "open",
            });
            conn.request_global("opened", &open_req)?;
            Ok(conn)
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
}

async fn run_execd_io_loop(
    conn: Arc<ExecdConnection>,
    incarnation: u64,
    expected: Option<ExpectedExecdIdentity>,
    mut cmd_rx: tokio::sync::mpsc::UnboundedReceiver<IoCommand>,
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
            != Some(EXECD_PROTOCOL_VERSION)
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

    // 2. Compute clientProof and send `connect`.
    let client_nonce = match random_hex(24) {
        Ok(n) => n,
        Err(err) => {
            let _ = init_tx.send(Err(err));
            return;
        }
    };
    let transcript = compute_connect_transcript(
        &challenge_bytes,
        &conn.identity.endpoint,
        &conn.root_id,
        conn.authority.root_epoch,
        &conn.authority.authority_instance_id,
        incarnation,
        &client_nonce,
    );
    let client_proof = sign_hmac_sha256_hex(&conn.identity.control_key, &transcript);
    let mut server_transcript = transcript;
    server_transcript.push(1);

    let connect_frame = json!({
        "type": "connect",
        "rootId": conn.root_id,
        "executorInstanceId": conn.identity.executor_instance_id,
        "protocolVersion": EXECD_PROTOCOL_VERSION,
        "clientNonce": client_nonce,
        "rootEpoch": conn.authority.root_epoch,
        "authorityInstanceId": conn.authority.authority_instance_id,
        "incarnation": incarnation,
        "clientProof": client_proof,
    });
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

    // 4. After `connect-accept`, binary framing is active. Decode `barrier`
    //    (supporting both Frame::Json binary frames and NDJSON fallback).
    let mut decoder = ExecdWireDecoder::new();
    let mut seen_barrier = false;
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
    let writer_task = tokio::spawn(async move {
        while let Some(cmd) = cmd_rx.recv().await {
            match cmd {
                IoCommand::SendFrame(line) => {
                    if let Err(e) = writer.write_all(line.as_bytes()).await {
                        let _ =
                            writer_done_tx.send(Some(format!("Executor socket write failed: {e}")));
                        return;
                    }
                    while let Ok(next_cmd) = cmd_rx.try_recv() {
                        match next_cmd {
                            IoCommand::SendFrame(next_line) => {
                                if let Err(e) = writer.write_all(next_line.as_bytes()).await {
                                    let _ = writer_done_tx
                                        .send(Some(format!("Executor socket write failed: {e}")));
                                    return;
                                }
                            }
                            IoCommand::Shutdown => {
                                let _ = writer.flush().await;
                                let _ = writer.shutdown().await;
                                let _ = writer_done_tx.send(None);
                                return;
                            }
                        }
                    }
                    if let Err(e) = writer.flush().await {
                        let _ =
                            writer_done_tx.send(Some(format!("Executor socket flush failed: {e}")));
                        return;
                    }
                }
                IoCommand::Shutdown => {
                    let _ = writer.shutdown().await;
                    let _ = writer_done_tx.send(None);
                    return;
                }
            }
        }
        let _ = writer.shutdown().await;
        let _ = writer_done_tx.send(None);
    });
    let _writer_guard = AbortOnDrop(writer_task);

    let mut read_chunk = vec![0u8; 64 * 1024];
    let mut renewal_tick = tokio::time::interval(LEASE_RENEWAL_INTERVAL);
    renewal_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        // Drain any complete frames already buffered before reading more.
        if !wire_buf.is_empty() && wire_buf.first() == Some(&b'{') {
            while let Some(pos) = wire_buf.iter().position(|b| *b == b'\n') {
                let line = wire_buf[..pos].to_vec();
                wire_buf.drain(..=pos);
                let val: Value = match serde_json::from_slice(&line) {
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
                if !seen_barrier {
                    if val.get("type").and_then(Value::as_str) == Some("barrier") {
                        record_barrier(&conn, &val);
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
                    if !seen_barrier
                        && let DecodedWireFrame::Json(payload) = frame
                        && let Ok(val) = serde_json::from_slice::<Value>(payload)
                        && val.get("type").and_then(Value::as_str) == Some("barrier")
                    {
                        record_barrier(&conn, &val);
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
            _ = renewal_tick.tick() => {
                if seen_barrier && !conn.stopping.load(Ordering::Acquire) {
                    let active: Vec<Arc<ExecdManagedExecution>> = {
                        lock_unpoisoned(&conn.executions)
                            .values()
                            .map(|s| Arc::clone(&s.execution))
                            .collect()
                    };
                    for exec in active {
                        let _ = exec.send_renew();
                    }
                }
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

fn record_barrier(conn: &ExecdConnection, barrier: &Value) {
    if let Some(seq) = barrier
        .get("highestAdmittedOperationSeq")
        .and_then(Value::as_u64)
    {
        let next = seq.saturating_add(1);
        let _ = conn.next_op_seq.fetch_max(next, Ordering::AcqRel);
    }
    if let Some(items_val) = barrier.get("items")
        && let Ok(items) = serde_json::from_value::<Vec<ExecdInventoryItem>>(items_val.clone())
    {
        *lock_unpoisoned(&conn.barrier_items) = items;
    }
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
mod tests {
    use super::*;
    use poracode_framing::{encode_json_frame, encode_pty_output_frame};

    #[test]
    fn binary_pty_frame_decoding_retains_one_copy_slices_across_split_reads() {
        let exec_id = "3b241101-e2bb-4255-8caf-4136c566a963";
        let pty_payload = b"\x1b[32mhello\x1b[0m \xf0\x9f\x9a\x80\n";
        let pty_frame = encode_pty_output_frame(
            FRAME_LIMIT,
            exec_id,
            0,
            pty_payload.len() as u64,
            pty_payload,
        )
        .expect("encode pty frame");
        let ctrl_json = br#"{"v":5,"type":"terminal-osc","events":[]}"#;
        let json_frame = encode_json_frame(FRAME_LIMIT, ctrl_json).expect("encode json frame");

        let mut stream = Vec::new();
        stream.extend_from_slice(&json_frame);
        stream.extend_from_slice(&pty_frame);

        let mut decoder = ExecdWireDecoder::new();
        // Feed in tiny odd chunks to verify partial frame buffering & one-copy retention.
        let mut decoded_ctrl = Vec::new();
        let mut decoded_pty = Vec::new();
        let mut decoded_range = None;

        for chunk in stream.chunks(5) {
            decoder.push(chunk);
            while let Some(frame) = decoder.next_binary().expect("decode binary") {
                match frame {
                    DecodedWireFrame::Json(bytes) => decoded_ctrl.push(bytes.to_vec()),
                    DecodedWireFrame::PtyOutput {
                        execution_generation_id,
                        from_byte,
                        to_byte,
                        data,
                    } => {
                        assert_eq!(execution_generation_id, exec_id);
                        decoded_range = Some((from_byte, to_byte));
                        // Verify `data` points directly into the decoded frame slice.
                        assert_eq!(data, pty_payload);
                        decoded_pty.extend_from_slice(data);
                    }
                }
            }
        }

        assert_eq!(decoder.buffered_len(), 0);
        assert_eq!(decoded_ctrl, vec![ctrl_json.to_vec()]);
        assert_eq!(decoded_pty, pty_payload);
        assert_eq!(decoded_range, Some((0, pty_payload.len() as u64)));
    }

    #[test]
    fn hmac_challenge_response_transcript_and_mutual_proofs_verify() {
        let control_key = [0x42u8; 32];
        let challenge_raw =
            br#"{"type":"server-challenge","executorInstanceId":"inst-1","serverNonce":"aa"}"#;
        let endpoint = "/tmp/poracode-execd-test.sock";
        let root_id = "3b241101-e2bb-4255-8caf-4136c566a962";
        let auth_id = "3b241101-e2bb-4255-8caf-4136c566a964";
        let client_nonce = "cd".repeat(24);

        let transcript = compute_connect_transcript(
            challenge_raw,
            endpoint,
            root_id,
            7,
            auth_id,
            3,
            &client_nonce,
        );
        let expected_prefix = format!(
            "execd-v3\0{}\0{}\0{}\07\0{}\03\0{}\0",
            std::str::from_utf8(challenge_raw).unwrap(),
            endpoint,
            root_id,
            auth_id,
            client_nonce
        );
        assert_eq!(transcript, expected_prefix.as_bytes());

        let client_proof = sign_hmac_sha256_hex(&control_key, &transcript);
        assert_eq!(client_proof.len(), 64);
        assert!(verify_hmac_sha256_hex(
            &control_key,
            &transcript,
            &client_proof
        ));

        let mut server_transcript = transcript.clone();
        server_transcript.push(1);
        let server_proof = sign_hmac_sha256_hex(&control_key, &server_transcript);
        assert!(verify_hmac_sha256_hex(
            &control_key,
            &server_transcript,
            &server_proof
        ));
        assert!(!verify_hmac_sha256_hex(
            &control_key,
            &server_transcript,
            &client_proof
        ));

        let wrong_key = [0x99u8; 32];
        assert!(!verify_hmac_sha256_hex(
            &wrong_key,
            &transcript,
            &client_proof
        ));
    }

    #[cfg(unix)]
    #[test]
    fn direct_pty_fallback_spawn_write_read_resize_and_exit_lifecycle() {
        let temp = tempfile::tempdir().expect("tempdir");
        let client = ExecdClient::new(ExecdClientConfig::direct_only(temp.path()))
            .expect("create direct client");
        assert!(!client.is_execd_connected());

        let output = Arc::new(Mutex::new(Vec::<u8>::new()));
        let exited = Arc::new((Mutex::new(Option::<Option<i32>>::None), Condvar::new()));
        let out_clone = Arc::clone(&output);
        let exited_clone = Arc::clone(&exited);

        let callbacks = ExecutionCallbacks::new(
            move |chunk| {
                lock_unpoisoned(&out_clone).extend_from_slice(chunk.data);
            },
            move |code| {
                let mut guard = lock_unpoisoned(&exited_clone.0);
                *guard = Some(code);
                exited_clone.1.notify_all();
            },
        );

        let mut params =
            ExecdStartParams::new("shell:test-pty", "/bin/sh", temp.path().to_string_lossy());
        params.mode = StartMode::Pty;
        params.cols = 80;
        params.rows = 24;
        params
            .env
            .insert("TERM".to_owned(), "xterm-256color".to_owned());
        if let Ok(path) = std::env::var("PATH") {
            params.env.insert("PATH".to_owned(), path);
        }

        let handle = client
            .open_execution(params, callbacks)
            .expect("open direct pty execution");
        assert!(!handle.is_execd_backed());
        assert!(handle.pid().is_some());

        handle.resize(100, 32).expect("resize pty");
        handle
            .write_input(b"stty size; echo DIRECT_PTY_OK; exit 0\n")
            .expect("write input");

        let deadline = Instant::now() + Duration::from_secs(5);
        let mut guard = lock_unpoisoned(&exited.0);
        while guard.is_none() {
            let now = Instant::now();
            assert!(now < deadline, "timed out waiting for PTY exit");
            let (next, _) = exited
                .1
                .wait_timeout(guard, deadline.saturating_duration_since(now))
                .unwrap();
            guard = next;
        }
        assert_eq!(*guard, Some(Some(0)));

        let collected = String::from_utf8_lossy(&lock_unpoisoned(&output)).into_owned();
        assert!(
            collected.contains("DIRECT_PTY_OK"),
            "missing PTY echo in output: {collected:?}"
        );
        assert!(
            collected.contains("32 100"),
            "expected stty size '32 100' after resize in output: {collected:?}"
        );

        client.clean_shutdown().expect("clean shutdown");
    }

    #[cfg(unix)]
    #[test]
    fn direct_pipe_fallback_spawn_write_read_and_close_lifecycle() {
        let temp = tempfile::tempdir().expect("tempdir");
        let client = ExecdClient::new(ExecdClientConfig::direct_only(temp.path()))
            .expect("create direct client");

        let output = Arc::new(Mutex::new(Vec::<u8>::new()));
        let exited = Arc::new((Mutex::new(Option::<Option<i32>>::None), Condvar::new()));
        let out_clone = Arc::clone(&output);
        let exited_clone = Arc::clone(&exited);

        let callbacks = ExecutionCallbacks::new(
            move |chunk| {
                lock_unpoisoned(&out_clone).extend_from_slice(chunk.data);
            },
            move |code| {
                let mut guard = lock_unpoisoned(&exited_clone.0);
                *guard = Some(code);
                exited_clone.1.notify_all();
            },
        );

        let mut params =
            ExecdStartParams::new("thread:test-pipe", "/bin/sh", temp.path().to_string_lossy());
        params.mode = StartMode::Pipe;
        params.args = vec!["-c".to_owned(), "cat".to_owned()];

        let handle = client
            .open_execution(params, callbacks)
            .expect("open direct pipe execution");
        assert_eq!(handle.mode(), StartMode::Pipe);
        handle.write_input(b"hello_pipe\n").expect("write pipe");

        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let text = String::from_utf8_lossy(&lock_unpoisoned(&output)).into_owned();
            if text.contains("hello_pipe") {
                break;
            }
            assert!(Instant::now() < deadline, "timed out waiting for pipe echo");
            thread::sleep(Duration::from_millis(20));
        }

        assert!(handle.close().expect("close pipe execution"));
        assert!(lock_unpoisoned(&exited.0).is_some());
    }

    #[cfg(unix)]
    #[test]
    fn execd_v5_uds_handshake_binary_pty_osc_status_inventory_readopt_and_shutdown() {
        use poracode_framing::{encode_json_frame, encode_pty_output_frame};
        use std::os::unix::net::UnixListener;

        let temp = tempfile::tempdir().expect("tempdir");
        let sock_path = PathBuf::from(format!(
            "/tmp/pc-test-{}.sock",
            &Uuid::new_v4().to_string()[..8]
        ));
        let _ = std::fs::remove_file(&sock_path);
        let listener = UnixListener::bind(&sock_path).expect("bind mock execd uds");

        let root_id = Uuid::new_v4().to_string();
        let exec_inst_id = Uuid::new_v4().to_string();
        let store_id = Uuid::new_v4().to_string();
        let boot_id = Uuid::new_v4().to_string();
        let orphan_gen_id = Uuid::new_v4().to_string();
        let orphan_op_id = orphan_gen_id.clone();
        let orphan_lease_id = Uuid::new_v4().to_string();
        let control_key = [0x5au8; 32];

        let root_srv = root_id.clone();
        let inst_srv = exec_inst_id.clone();
        let store_srv = store_id.clone();
        let boot_srv = boot_id.clone();
        let sock_srv = sock_path.to_string_lossy().into_owned();
        let orphan_gen_srv = orphan_gen_id.clone();
        let orphan_op_srv = orphan_op_id.clone();
        let orphan_lease_srv = orphan_lease_id.clone();

        let server_thread = thread::spawn(move || {
            let (stream, _) = listener.accept().expect("accept");
            let mut writer = stream.try_clone().expect("clone");
            let mut reader = BufReader::new(stream);

            let challenge_val = json!({
                "type": "server-challenge",
                "executorInstanceId": inst_srv,
                "executorStoreId": store_srv,
                "executorVersion": "0.5.0",
                "pipeEndpoint": sock_srv,
                "protocolVersion": 5,
                "serverNonce": "11".repeat(24),
                "pid": 4242,
                "creationTicks": "999",
                "bootId": boot_srv,
                "highestAcceptedEpoch": 1,
                "highestAdmittedOperationSeq": 5,
                "capabilities": ["posix-pty-v1", "pipe-custody-v1"],
            });
            let challenge_line = challenge_val.to_string();
            writeln!(writer, "{challenge_line}").unwrap();
            writer.flush().unwrap();

            let mut connect_line = String::new();
            reader.read_line(&mut connect_line).unwrap();
            let connect: Value = serde_json::from_str(connect_line.trim()).unwrap();
            assert_eq!(connect["type"], "connect");
            let transcript = compute_connect_transcript(
                challenge_line.as_bytes(),
                &sock_srv,
                &root_srv,
                connect["rootEpoch"].as_u64().unwrap(),
                connect["authorityInstanceId"].as_str().unwrap(),
                connect["incarnation"].as_u64().unwrap(),
                connect["clientNonce"].as_str().unwrap(),
            );
            assert!(verify_hmac_sha256_hex(
                &control_key,
                &transcript,
                connect["clientProof"].as_str().unwrap()
            ));
            let mut server_t = transcript;
            server_t.push(1);
            let server_proof = sign_hmac_sha256_hex(&control_key, &server_t);
            writeln!(
                writer,
                "{}",
                json!({ "type": "connect-accept", "serverProof": server_proof })
            )
            .unwrap();
            writer.flush().unwrap();

            // Binary frames start after connect-accept.
            let barrier = json!({
                "v": 5,
                "rootId": root_srv,
                "type": "barrier",
                "rootEpoch": 2,
                "authorityInstanceId": connect["authorityInstanceId"],
                "executorStoreId": store_srv,
                "highestAcceptedEpoch": 2,
                "highestAdmittedOperationSeq": 5,
                "items": [{
                    "operationId": orphan_op_srv,
                    "operationSeq": 4,
                    "executionGenerationId": orphan_gen_srv,
                    "leaseId": orphan_lease_srv,
                    "scopeKey": "thread:orphan",
                    "state": "orphaned",
                    "pid": 9001,
                    "creationTicks": "555",
                    "remainingLeaseMs": 15000,
                }],
            });
            writer
                .write_all(&encode_json_frame(FRAME_LIMIT, barrier.to_string().as_bytes()).unwrap())
                .unwrap();
            writer.flush().unwrap();

            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    break;
                }
                let req: Value = serde_json::from_str(line.trim()).unwrap();
                match req["type"].as_str().unwrap() {
                    "open" => {
                        let rep = json!({
                            "v": 5,
                            "rootId": root_srv,
                            "type": "opened",
                            "rootEpoch": req["rootEpoch"],
                            "authorityInstanceId": req["authorityInstanceId"],
                        });
                        writer
                            .write_all(
                                &encode_json_frame(FRAME_LIMIT, rep.to_string().as_bytes())
                                    .unwrap(),
                            )
                            .unwrap();
                    }
                    "inventory" => {
                        let rep = json!({
                            "v": 5,
                            "rootId": root_srv,
                            "type": "inventory",
                            "rootEpoch": req["rootEpoch"],
                            "authorityInstanceId": req["authorityInstanceId"],
                            "executorStoreId": store_srv,
                            "highestAcceptedEpoch": 2,
                            "highestAdmittedOperationSeq": 5,
                            "items": [],
                        });
                        writer
                            .write_all(
                                &encode_json_frame(FRAME_LIMIT, rep.to_string().as_bytes())
                                    .unwrap(),
                            )
                            .unwrap();
                    }
                    "start" => {
                        let gen_id = req["executionGenerationId"].as_str().unwrap().to_owned();
                        let rep = json!({
                            "v": 5,
                            "rootId": root_srv,
                            "operationId": req["operationId"],
                            "operationSeq": req["operationSeq"],
                            "executionGenerationId": gen_id,
                            "leaseId": req["leaseId"],
                            "streamGenerationId": req["streamGenerationId"],
                            "type": "started",
                            "pid": 7777,
                            "creationTicks": "888",
                            "cols": req["cols"],
                            "rows": req["rows"],
                            "outputByteCursor": 0,
                        });
                        writer
                            .write_all(
                                &encode_json_frame(FRAME_LIMIT, rep.to_string().as_bytes())
                                    .unwrap(),
                            )
                            .unwrap();

                        let osc = json!({
                            "v": 5,
                            "rootId": root_srv,
                            "operationId": req["operationId"],
                            "operationSeq": req["operationSeq"],
                            "executionGenerationId": gen_id,
                            "leaseId": req["leaseId"],
                            "streamGenerationId": req["streamGenerationId"],
                            "type": "terminal-osc",
                            "events": [{ "kind": "title", "code": 0, "text": "MockTitle" }],
                            "latestTitle": "MockTitle",
                            "latestCwd": "/tmp",
                        });
                        writer
                            .write_all(
                                &encode_json_frame(FRAME_LIMIT, osc.to_string().as_bytes())
                                    .unwrap(),
                            )
                            .unwrap();

                        let pty_bytes = b"EXECD_V5_OK";
                        writer
                            .write_all(
                                &encode_pty_output_frame(
                                    FRAME_LIMIT,
                                    &gen_id,
                                    0,
                                    pty_bytes.len() as u64,
                                    pty_bytes,
                                )
                                .unwrap(),
                            )
                            .unwrap();
                    }
                    "readopt" => {
                        let rep = json!({
                            "v": 5,
                            "rootId": root_srv,
                            "operationId": req["operationId"],
                            "operationSeq": req["operationSeq"],
                            "executionGenerationId": req["executionGenerationId"],
                            "leaseId": req["newLeaseId"],
                            "streamGenerationId": req["preservedStreamGenerationId"],
                            "type": "readopted",
                            "retainedFromByte": 0,
                            "retainedToByte": 0,
                            "disconnectByte": 0,
                            "replayFromByte": 0,
                            "continuity": "preserved",
                            "highestInputSeq": 2,
                            "cols": 80,
                            "rows": 24,
                        });
                        writer
                            .write_all(
                                &encode_json_frame(FRAME_LIMIT, rep.to_string().as_bytes())
                                    .unwrap(),
                            )
                            .unwrap();
                    }
                    "close" => {
                        let exited = json!({
                            "v": 5,
                            "rootId": root_srv,
                            "operationId": req["operationId"],
                            "operationSeq": req["operationSeq"],
                            "executionGenerationId": req["executionGenerationId"],
                            "leaseId": req["leaseId"],
                            "streamGenerationId": req["streamGenerationId"],
                            "type": "exited",
                            "exitCode": 0,
                        });
                        let retired = json!({
                            "v": 5,
                            "rootId": root_srv,
                            "operationId": req["operationId"],
                            "operationSeq": req["operationSeq"],
                            "executionGenerationId": req["executionGenerationId"],
                            "leaseId": req["leaseId"],
                            "streamGenerationId": req["streamGenerationId"],
                            "type": "retired",
                        });
                        writer
                            .write_all(
                                &encode_json_frame(FRAME_LIMIT, exited.to_string().as_bytes())
                                    .unwrap(),
                            )
                            .unwrap();
                        writer
                            .write_all(
                                &encode_json_frame(FRAME_LIMIT, retired.to_string().as_bytes())
                                    .unwrap(),
                            )
                            .unwrap();
                    }
                    "shutdown" => {
                        let rep = json!({
                            "v": 5,
                            "rootId": root_srv,
                            "type": "shutdown-complete",
                        });
                        writer
                            .write_all(
                                &encode_json_frame(FRAME_LIMIT, rep.to_string().as_bytes())
                                    .unwrap(),
                            )
                            .unwrap();
                        writer.flush().unwrap();
                        break;
                    }
                    _ => {}
                }
                writer.flush().unwrap();
            }
        });

        let mut cfg = ExecdClientConfig::new(temp.path());
        cfg.root_id = root_id;
        cfg.root_epoch = 2;
        cfg.incarnation = 1;
        cfg.reconnect_endpoint = Some(sock_path.to_string_lossy().into_owned());
        cfg.control_key = Some(control_key);
        cfg.executor_instance_id = Some(exec_inst_id);
        cfg.expected_identity = Some(ExpectedExecdIdentity {
            executor_store_id: store_id,
            pid: 4242,
            creation_ticks: "999".to_owned(),
            boot_id,
        });

        let client = ExecdClient::new(cfg).expect("connect to mock execd");
        assert!(client.is_execd_connected());
        let barrier = client.barrier_items();
        assert_eq!(barrier.len(), 1);
        assert_eq!(barrier[0].state, "orphaned");

        // Readopt orphaned item.
        let preserved = Uuid::new_v4().to_string();
        let (readopted, orphan_handle) = client
            .readopt(
                &barrier[0],
                0,
                Some(&preserved),
                ExecutionCallbacks::new(|_| {}, |_| {}),
            )
            .expect("readopt");
        assert_eq!(readopted.continuity, "preserved");
        assert!(orphan_handle.close().expect("close orphan"));

        // Start a pipe execution and verify binary PTY output + OSC callback.
        let received = Arc::new(Mutex::new(Vec::<u8>::new()));
        let osc_titles = Arc::new(Mutex::new(Vec::<String>::new()));
        let recv_clone = Arc::clone(&received);
        let osc_clone = Arc::clone(&osc_titles);
        let mut callbacks = ExecutionCallbacks::new(
            move |chunk| {
                lock_unpoisoned(&recv_clone).extend_from_slice(chunk.data);
                assert!(chunk.stream_commit.is_some());
            },
            |_| {},
        );
        callbacks.on_osc = Some(Arc::new(move |val| {
            if let Some(title) = val.get("latestTitle").and_then(Value::as_str) {
                lock_unpoisoned(&osc_clone).push(title.to_owned());
            }
        }));

        let mut start_params = ExecdStartParams::new("thread:mock-pipe", "/bin/sh", "/tmp");
        start_params.mode = StartMode::Pipe;
        let handle = client
            .open_execution(start_params, callbacks)
            .expect("start pipe execution");
        assert!(handle.is_execd_backed());
        assert_eq!(handle.pid(), Some(7777));

        let deadline = Instant::now() + Duration::from_secs(3);
        while lock_unpoisoned(&received).is_empty() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(&*lock_unpoisoned(&received), b"EXECD_V5_OK");
        assert_eq!(&*lock_unpoisoned(&osc_titles), &["MockTitle".to_owned()]);

        let inv = client.inventory().expect("inventory");
        assert_eq!(inv.highest_accepted_epoch, 2);

        handle.write_input(b"hi").expect("input");
        handle.send_output_ack(11).expect("output-ack");
        assert!(handle.close().expect("close"));

        client.clean_shutdown().expect("clean_shutdown");
        let _ = server_thread.join();
        let _ = std::fs::remove_file(&sock_path);
    }

    #[test]
    fn clean_shutdown_unblocks_promptly_when_io_loop_exits_while_stopping() {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = Arc::new(ExecdConnection {
            root_id: "root-1".to_owned(),
            authority: ExecdAuthority {
                root_id: "root-1".to_owned(),
                root_epoch: 1,
                authority_instance_id: "auth-1".to_owned(),
            },
            identity: ServiceIdentity {
                from_service_ready: true,
                endpoint: dir.path().join("sock").display().to_string(),
                control_key: [7u8; 32],
                executor_store_id: "store-1".to_owned(),
                pid: 1,
                creation_ticks: "1".to_owned(),
                boot_id: "boot-1".to_owned(),
                executor_instance_id: "inst-1".to_owned(),
                highest_accepted_epoch: 0,
                highest_admitted_operation_seq: 0,
            },
            barrier_items: Mutex::new(Vec::new()),
            next_op_seq: AtomicU64::new(1),
            cmd_tx: Mutex::new(None),
            pending_global: Mutex::new(None),
            executions: Mutex::new(HashMap::new()),
            child: Mutex::new(None),
            worker: Mutex::new(None),
            stopping: AtomicBool::new(true),
            failed: AtomicBool::new(false),
        });
        let (cmd_tx, mut cmd_rx) = tokio::sync::mpsc::unbounded_channel();
        *lock_unpoisoned(&conn.cmd_tx) = Some(cmd_tx);
        let waiter = Arc::clone(&conn);
        let started = Instant::now();
        let handle = thread::spawn(move || {
            let req = json!({"type": "shutdown"});
            waiter.request_global_with_timeout("shutdown-complete", &req, CONTROL_REQUEST_TIMEOUT)
        });
        // Wait until request_global_with_timeout has registered pending_global and queued the frame.
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("tokio rt");
        let _ = rt.block_on(async { cmd_rx.recv().await });
        conn.cancel_pending_global("Executor service I/O loop exited.");
        let result = handle.join().expect("request thread");
        assert!(result.is_err());
        assert!(started.elapsed() < Duration::from_secs(1));
        assert!(
            conn.request_global_with_timeout(
                "shutdown-complete",
                &json!({"type": "shutdown"}),
                CONTROL_REQUEST_TIMEOUT,
            )
            .is_err()
        );
    }

    #[test]
    fn execd_retirement_error_unblocks_close_immediately_as_unconfirmed() {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = Arc::new(ExecdConnection {
            root_id: "root-ret".to_owned(),
            authority: ExecdAuthority {
                root_id: "root-ret".to_owned(),
                root_epoch: 1,
                authority_instance_id: "auth-ret".to_owned(),
            },
            identity: ServiceIdentity {
                from_service_ready: true,
                endpoint: dir.path().join("sock").display().to_string(),
                control_key: [9u8; 32],
                executor_store_id: "store-ret".to_owned(),
                pid: 1,
                creation_ticks: "1".to_owned(),
                boot_id: "boot-ret".to_owned(),
                executor_instance_id: "inst-ret".to_owned(),
                highest_accepted_epoch: 0,
                highest_admitted_operation_seq: 0,
            },
            barrier_items: Mutex::new(Vec::new()),
            next_op_seq: AtomicU64::new(1),
            cmd_tx: Mutex::new(None),
            pending_global: Mutex::new(None),
            executions: Mutex::new(HashMap::new()),
            child: Mutex::new(None),
            worker: Mutex::new(None),
            stopping: AtomicBool::new(false),
            failed: AtomicBool::new(false),
        });
        let (cmd_tx, mut cmd_rx) = tokio::sync::mpsc::unbounded_channel();
        *lock_unpoisoned(&conn.cmd_tx) = Some(cmd_tx);
        let gen_id = "00000000-0000-4000-8000-000000000001".to_owned();
        let exec = Arc::new(ExecdManagedExecution {
            client: Arc::clone(&conn),
            operation_id: gen_id.clone(),
            operation_seq: 1,
            execution_generation_id: gen_id.clone(),
            lease_id: "00000000-0000-4000-8000-000000000002".to_owned(),
            stream_generation_id: "00000000-0000-4000-8000-000000000003".to_owned(),
            scope_key: "scope".to_owned(),
            mode: StartMode::Pty,
            pid: AtomicU64::new(42),
            next_input_seq: AtomicU64::new(1),
            exited: AtomicBool::new(false),
            retired: AtomicBool::new(false),
            retired_cv: (Mutex::new(None), Condvar::new()),
        });
        lock_unpoisoned(&conn.executions).insert(
            gen_id.to_ascii_lowercase(),
            ExecutionSlot {
                execution: Arc::clone(&exec),
                callbacks: ExecutionCallbacks::new(|_| {}, |_| {}),
                start_waiter: None,
                readopt_waiter: None,
                output_cursor: 0,
            },
        );
        let exec_close = Arc::clone(&exec);
        let started = Instant::now();
        let handle = thread::spawn(move || exec_close.close());
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("tokio rt");
        let _ = rt.block_on(async { cmd_rx.recv().await });
        conn.handle_json_value(&json!({
            "type": "error",
            "rootId": "root-ret",
            "executionGenerationId": gen_id,
            "code": "retirement",
            "detail": "retirement unconfirmed",
        }))
        .expect("handle retirement error");
        let confirmed = handle.join().expect("close thread").expect("close ok");
        assert!(!confirmed);
        assert!(started.elapsed() < Duration::from_secs(1));
    }
}
