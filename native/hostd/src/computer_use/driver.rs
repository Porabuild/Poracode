//! Computer Use helper binary resolution, persistent NDJSON driver, and
//! graceful-degradation composite driver.

use std::borrow::Cow;
use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus, Stdio};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use super::types::{
    COMPUTER_USE_HELPER_PROTOCOL_VERSION, COMPUTER_USE_REFUSAL_CODES, ComputerUseDriver,
    ComputerUseDriverError, ComputerUseDriverStatus, ComputerUseHelperHello,
    ComputerUseInteractiveResult, ComputerUseLockedUseBeginInput, ComputerUseLockedUseBeginResult,
    ComputerUseLockedUseEndInput, ComputerUseLockedUseEndResult, ComputerUseLockedUseStatus,
    ComputerUseWindow, ComputerUseWindowState, LOCKED_USE_HELPER_UNAVAILABLE_STAGE,
    LOCKED_USE_RESOURCES_DIR_NAME,
};

/// Default per-action timeout for standard helper requests (25 s).
pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(25);

/// Extended timeout for `locked_use_begin` and `locked_use_end` (45 s).
///
/// Inside the helper, guard start / unlock wait and relock / guard stop can
/// each take up to 30 s; leave margin so a slow but healthy unlock is not
/// torn down as hung.
pub const LOCKED_USE_REQUEST_TIMEOUT: Duration = Duration::from_secs(45);

/// Maximum buffered stdout bytes before tearing down the helper (64 MiB).
pub const MAX_STDOUT_BUFFER_BYTES: usize = 64 * 1024 * 1024;

/// Heap-allocated read chunk size for helper stdout (keeps the 512 KiB reader stack free).
const STDOUT_READ_CHUNK_BYTES: usize = 64 * 1024;
const STDOUT_BUFFER_SHRINK_CAPACITY_BYTES: usize = 64 * 1024;
const STDOUT_BUFFER_SHRINK_TARGET_BYTES: usize = 16 * 1024;

/// Maximum stderr tail bytes retained for exit diagnostics (4 KiB).
const MAX_STDERR_TAIL_BYTES: usize = 4096;

const HELPER_BINARY_ENV_VAR: &str = "PORACODE_COMPUTER_USE_HELPER_PATH";
const HELPER_LABEL: &str = "computer-use helper";

const LOCKED_USE_BEGIN_OUTCOMES: &[&str] = &[
    "unlocked",
    "not_locked",
    "already_active",
    "paused",
    "unavailable",
    "failed",
];
const LOCKED_USE_END_OUTCOMES: &[&str] = &["relocked", "inactive"];

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn wait_unpoisoned<'a, T>(
    cvar: &Condvar,
    guard: std::sync::MutexGuard<'a, T>,
) -> std::sync::MutexGuard<'a, T> {
    cvar.wait(guard)
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn wait_timeout_unpoisoned<'a, T>(
    cvar: &Condvar,
    guard: std::sync::MutexGuard<'a, T>,
    timeout: Duration,
) -> (std::sync::MutexGuard<'a, T>, std::sync::WaitTimeoutResult) {
    cvar.wait_timeout(guard, timeout)
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn is_file(path: &Path) -> bool {
    fs::metadata(path).is_ok_and(|meta| meta.is_file())
}

fn platform_directory(os: &str, arch: &str) -> Option<&'static str> {
    match os {
        "macos" | "darwin" => Some("darwin-universal"),
        "windows" | "win32" => match arch {
            "x86_64" | "x64" => Some("win32-x64"),
            "aarch64" | "arm64" => Some("win32-arm64"),
            _ => None,
        },
        "linux" => match arch {
            "x86_64" | "x64" => Some("linux-x64"),
            "aarch64" | "arm64" => Some("linux-arm64"),
            _ => None,
        },
        _ => None,
    }
}

fn helper_binary_filename(os: &str) -> &'static str {
    if matches!(os, "windows" | "win32") {
        "poracode-computer-use.exe"
    } else {
        "poracode-computer-use"
    }
}

fn helper_binary_override() -> Option<String> {
    poracode_hello::launch::input(HELPER_BINARY_ENV_VAR)?
        .into_string()
        .ok()
}

pub(crate) fn resolve_computer_use_helper_binary_path_for(
    helper_root_dir: &Path,
    os: &str,
    arch: &str,
    override_env: Option<&str>,
) -> Option<PathBuf> {
    if let Some(raw_override) = override_env {
        let trimmed = raw_override.trim();
        if !trimmed.is_empty() {
            let path = PathBuf::from(trimmed);
            return (path.is_absolute() && is_file(&path)).then_some(path);
        }
    }

    let directory = platform_directory(os, arch)?;
    let manifest_path = helper_root_dir.join("manifest.json");
    let manifest_raw = fs::read_to_string(&manifest_path).ok()?;
    let manifest: Value = serde_json::from_str(&manifest_raw).ok()?;
    let targets = manifest.get("targets")?.as_array()?;
    if !targets
        .iter()
        .any(|entry| entry.as_str() == Some(directory))
    {
        return None;
    }

    let binary = helper_root_dir
        .join(directory)
        .join(helper_binary_filename(os));
    is_file(&binary).then_some(binary)
}

/// Resolve the bundled `poracode-computer-use` helper binary for the current
/// host platform, honoring `PORACODE_COMPUTER_USE_HELPER_PATH` when set.
pub fn resolve_computer_use_helper_binary_path(helper_root_dir: &Path) -> Option<PathBuf> {
    let override_env = helper_binary_override();
    resolve_computer_use_helper_binary_path_for(
        helper_root_dir,
        env::consts::OS,
        env::consts::ARCH,
        override_env.as_deref(),
    )
}

/// Return `true` when a usable Computer Use helper binary resolves for this host.
pub fn is_computer_use_backend_available(helper_root_dir: &Path) -> bool {
    resolve_computer_use_helper_binary_path(helper_root_dir).is_some()
}

/// Discover the default bundled Computer Use helper root directory for standalone
/// host mode (`PORACODE_COMPUTER_USE_HELPER_PATH` override parent,
/// `PORACODE_COMPUTER_USE_HELPER_ROOT`, or `<exe_dir>/.../resources/computer-use-helper`).
pub fn resolve_default_helper_root() -> Option<PathBuf> {
    if let Some(raw_override) = helper_binary_override() {
        let trimmed = raw_override.trim();
        if !trimmed.is_empty() {
            let candidate = PathBuf::from(trimmed);
            if candidate.is_absolute() && is_file(&candidate) {
                return candidate.parent().map(Path::to_path_buf);
            }
            return None;
        }
    }
    let mut candidate_roots: Vec<PathBuf> = Vec::new();
    if let Some(root_env) = poracode_hello::launch::input("PORACODE_COMPUTER_USE_HELPER_ROOT")
        .and_then(|value| value.into_string().ok())
    {
        let trimmed = root_env.trim();
        if !trimmed.is_empty() {
            candidate_roots.push(PathBuf::from(trimmed));
        }
    }
    if let Ok(exe) = env::current_exe()
        && let Some(exe_dir) = exe.parent()
    {
        candidate_roots.push(exe_dir.join("..").join("..").join("computer-use-helper"));
        candidate_roots.push(
            exe_dir
                .join("..")
                .join("..")
                .join("..")
                .join("resources")
                .join("computer-use-helper"),
        );
        candidate_roots.push(
            exe_dir
                .join("..")
                .join("resources")
                .join("computer-use-helper"),
        );
        candidate_roots.push(exe_dir.join("resources").join("computer-use-helper"));
        candidate_roots.push(
            exe_dir
                .join("..")
                .join("..")
                .join("resources")
                .join("computer-use-helper"),
        );
    }
    candidate_roots
        .into_iter()
        .find(|root| is_computer_use_backend_available(root))
}

/// Resolve the sibling `locked-computer-use` resources directory beside
/// `helper_root_dir`.
pub fn resolve_locked_computer_use_resources_dir(helper_root_dir: &Path) -> PathBuf {
    match helper_root_dir.parent() {
        Some(parent) => parent.join(LOCKED_USE_RESOURCES_DIR_NAME),
        None => helper_root_dir.join(LOCKED_USE_RESOURCES_DIR_NAME),
    }
}

#[derive(Clone, Debug)]
enum RequestError {
    HostUnavailable {
        code: &'static str,
        message: String,
    },
    Action {
        code: Option<String>,
        message: String,
    },
    Cancelled,
}

impl RequestError {
    fn into_action_error(self) -> ComputerUseDriverError {
        match self {
            Self::HostUnavailable { code, message } => ComputerUseDriverError::Action {
                code: Some(code.to_owned()),
                message,
            },
            Self::Action { code, message } => ComputerUseDriverError::Action { code, message },
            Self::Cancelled => ComputerUseDriverError::Cancelled,
        }
    }

    fn into_handshake_error(self) -> ComputerUseDriverError {
        match self {
            Self::HostUnavailable { message, .. } => ComputerUseDriverError::Unavailable {
                code: "handshake_failed".to_owned(),
                message,
            },
            Self::Action { code, message } => {
                let wire_code = if code.as_deref() == Some("protocol_mismatch") {
                    "protocol_mismatch"
                } else {
                    "handshake_failed"
                };
                ComputerUseDriverError::Unavailable {
                    code: wire_code.to_owned(),
                    message,
                }
            }
            Self::Cancelled => ComputerUseDriverError::Cancelled,
        }
    }
}

type SharedChildStdin = Arc<Mutex<Option<ChildStdin>>>;

enum HelloState {
    None,
    InFlight {
        child_id: u64,
        waiters: Vec<mpsc::Sender<Result<ComputerUseHelperHello, ComputerUseDriverError>>>,
    },
    Ready {
        hello: Box<ComputerUseHelperHello>,
    },
}

struct PendingRequest {
    child_id: u64,
    tx: mpsc::Sender<Result<Value, RequestError>>,
}

struct ActiveChild {
    id: u64,
    process: Option<Child>,
    stdin: SharedChildStdin,
}

struct HostState {
    closed: bool,
    closing: bool,
    close_completed: bool,
    generation: u64,
    active_actions: usize,
    next_child_id: u64,
    next_request_id: u64,
    active_child: Option<ActiveChild>,
    hello: HelloState,
    pending: HashMap<u64, PendingRequest>,
}

struct HostShared {
    binary_path: PathBuf,
    state_dir: PathBuf,
    request_timeout: Duration,
    locked_use_timeout: Duration,
    max_stdout_buffer_bytes: usize,
    state: Mutex<HostState>,
    drain_cvar: Condvar,
    close_cvar: Condvar,
    threads: Mutex<Vec<JoinHandle<()>>>,
}

impl HostShared {
    fn record_thread(&self, handle: JoinHandle<()>) {
        let mut threads = lock_unpoisoned(&self.threads);
        let mut remaining = Vec::with_capacity(threads.len().saturating_add(1));
        for existing in threads.drain(..) {
            if existing.is_finished() {
                let _ = existing.join();
            } else {
                remaining.push(existing);
            }
        }
        remaining.push(handle);
        *threads = remaining;
    }

    fn is_cancelled(&self, generation: u64) -> bool {
        lock_unpoisoned(&self.state).generation != generation
    }

    fn spawn_child_locked(
        self: &Arc<Self>,
        state: &mut HostState,
    ) -> Result<(u64, SharedChildStdin), RequestError> {
        if state.closed {
            return Err(RequestError::HostUnavailable {
                code: "exited",
                message: format!("{HELPER_LABEL} is closed"),
            });
        }
        if let Some(ref child) = state.active_child {
            return Ok((child.id, Arc::clone(&child.stdin)));
        }

        let mut command = Command::new(&self.binary_path);
        command
            .arg("--state-dir")
            .arg(&self.state_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = command
            .spawn()
            .map_err(|error| RequestError::HostUnavailable {
                code: "spawn_failed",
                message: format!("{HELPER_LABEL} failed to start: {error}"),
            })?;

        let Some(stdin) = child.stdin.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(RequestError::HostUnavailable {
                code: "spawn_failed",
                message: format!("{HELPER_LABEL} failed to attach stdin pipe"),
            });
        };
        let Some(stdout) = child.stdout.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(RequestError::HostUnavailable {
                code: "spawn_failed",
                message: format!("{HELPER_LABEL} failed to attach stdout pipe"),
            });
        };
        let Some(stderr) = child.stderr.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(RequestError::HostUnavailable {
                code: "spawn_failed",
                message: format!("{HELPER_LABEL} failed to attach stderr pipe"),
            });
        };

        state.next_child_id = state.next_child_id.wrapping_add(1);
        let child_id = state.next_child_id;
        let stdin_arc = Arc::new(Mutex::new(Some(stdin)));
        let stderr_tail = Arc::new(Mutex::new(Vec::new()));
        let stderr_done = Arc::new((Mutex::new(false), Condvar::new()));

        state.active_child = Some(ActiveChild {
            id: child_id,
            process: Some(child),
            stdin: Arc::clone(&stdin_arc),
        });
        state.hello = HelloState::None;

        let stderr_tail_clone = Arc::clone(&stderr_tail);
        let stderr_done_clone = Arc::clone(&stderr_done);
        let stderr_handle =
            crate::computer_use::types::spawn_computer_use_thread("hostd-cu-stderr", move || {
                read_stderr_tail(stderr, stderr_tail_clone, stderr_done_clone)
            })
            .map_err(|error| RequestError::HostUnavailable {
                code: "spawn_failed",
                message: format!("{HELPER_LABEL} failed to spawn stderr reader: {error}"),
            })?;
        self.record_thread(stderr_handle);

        let shared_clone = Arc::clone(self);
        let stdout_handle =
            crate::computer_use::types::spawn_computer_use_thread("hostd-cu-stdout", move || {
                shared_clone.read_stdout_loop(child_id, stdout, stderr_tail, stderr_done)
            })
            .map_err(|error| RequestError::HostUnavailable {
                code: "spawn_failed",
                message: format!("{HELPER_LABEL} failed to spawn stdout reader: {error}"),
            })?;
        self.record_thread(stdout_handle);

        Ok((child_id, stdin_arc))
    }

    fn teardown_child(&self, target_child_id: Option<u64>, error: RequestError, kill: bool) {
        let (removed_child, pending_txs, hello_waiters) = {
            let mut state = lock_unpoisoned(&self.state);
            let matches = match (&state.active_child, target_child_id) {
                (Some(active), Some(id)) => active.id == id,
                (Some(_), None) => true,
                (None, _) => false,
            };
            if !matches {
                return;
            }
            let active = state.active_child.take();
            let active_id = active.as_ref().map(|child| child.id);

            let waiters = match std::mem::replace(&mut state.hello, HelloState::None) {
                HelloState::InFlight { waiters, .. } => waiters,
                _ => Vec::new(),
            };

            let mut txs = Vec::new();
            let mut remaining = HashMap::new();
            for (req_id, pending) in state.pending.drain() {
                if active_id.is_none() || Some(pending.child_id) == active_id {
                    txs.push(pending.tx);
                } else {
                    remaining.insert(req_id, pending);
                }
            }
            state.pending = remaining;
            (active, txs, waiters)
        };

        for tx in pending_txs {
            let _ = tx.send(Err(error.clone()));
        }
        if !hello_waiters.is_empty() {
            let handshake_err = error.into_handshake_error();
            for waiter in hello_waiters {
                let _ = waiter.send(Err(handshake_err.clone()));
            }
        }

        if let Some(mut active) = removed_child {
            *lock_unpoisoned(&active.stdin) = None;
            if let Some(mut process) = active.process.take() {
                if kill && matches!(process.try_wait(), Ok(None)) {
                    let _ = process.kill();
                }
                if matches!(process.try_wait(), Ok(None) | Err(_))
                    && let Ok(reaper) = crate::computer_use::types::spawn_computer_use_thread(
                        "hostd-cu-reaper",
                        move || {
                            let _ = process.wait();
                        },
                    )
                {
                    self.record_thread(reaper);
                }
            }
        }
    }

    fn read_stdout_loop(
        &self,
        child_id: u64,
        mut stdout: ChildStdout,
        stderr_tail: Arc<Mutex<Vec<u8>>>,
        stderr_done: Arc<(Mutex<bool>, Condvar)>,
    ) {
        let outcome = read_stdout_lines(&mut stdout, self.max_stdout_buffer_bytes, |line| {
            self.dispatch_line(child_id, line)
        });
        if outcome == StdoutReadOutcome::BufferOverflow {
            self.teardown_child(
                Some(child_id),
                RequestError::HostUnavailable {
                    code: "buffer_overflow",
                    message: format!("{HELPER_LABEL} response exceeded the buffer limit"),
                },
                true,
            );
            return;
        }

        // If the child is still registered (not already torn down by dispose/close/timeout),
        // wait briefly so a normally exiting child reaches zombie status and flushes stderr.
        let mut exit_status: Option<ExitStatus> = None;
        let mut still_running = false;
        let deadline = Instant::now() + Duration::from_millis(50);

        loop {
            {
                let mut state = lock_unpoisoned(&self.state);
                let Some(active) = state.active_child.as_mut() else {
                    return;
                };
                if active.id != child_id {
                    return;
                }
                if let Some(process) = active.process.as_mut() {
                    match process.try_wait() {
                        Ok(Some(status)) => {
                            exit_status = Some(status);
                            break;
                        }
                        Ok(None) => {
                            still_running = true;
                        }
                        Err(_) => break,
                    }
                } else {
                    break;
                }
            }
            if Instant::now() >= deadline {
                break;
            }
            thread::sleep(Duration::from_millis(5));
        }

        if exit_status.is_some() {
            wait_stderr_done(&stderr_done, Duration::from_millis(50));
        }
        let detail = {
            let tail = lock_unpoisoned(&stderr_tail);
            String::from_utf8_lossy(&tail).trim().to_owned()
        };
        let message = format_exit_message(exit_status, &detail);
        self.teardown_child(
            Some(child_id),
            RequestError::HostUnavailable {
                code: "exited",
                message,
            },
            still_running && exit_status.is_none(),
        );
    }

    fn dispatch_line(&self, child_id: u64, line: &str) {
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            return;
        };
        let Some(id) = message.get("id").and_then(Value::as_u64) else {
            return;
        };

        let sender = {
            let mut state = lock_unpoisoned(&self.state);
            let pending = state.pending.remove(&id);
            match pending {
                Some(entry) if entry.child_id == child_id => Some(entry.tx),
                Some(entry) => {
                    state.pending.insert(id, entry);
                    None
                }
                None => None,
            }
        };

        let Some(tx) = sender else {
            return;
        };

        if message.get("ok").and_then(Value::as_bool) == Some(true) {
            let result = message.get("result").cloned().unwrap_or(Value::Null);
            let _ = tx.send(Ok(result));
            return;
        }

        let error_msg = message
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| format!("{HELPER_LABEL} action failed"));
        let code = message
            .get("code")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let _ = tx.send(Err(RequestError::Action {
            code,
            message: error_msg,
        }));
    }

    fn request_raw(
        self: &Arc<Self>,
        generation: u64,
        action: &str,
        input: &Value,
        timeout: Duration,
    ) -> Result<Value, RequestError> {
        let (child_id, req_id, stdin_arc, rx) = {
            let mut state = lock_unpoisoned(&self.state);
            if state.generation != generation {
                return Err(RequestError::Cancelled);
            }
            let (child_id, stdin_arc) = self.spawn_child_locked(&mut state)?;
            state.next_request_id = state.next_request_id.wrapping_add(1);
            let req_id = state.next_request_id;
            let (tx, rx) = mpsc::channel();
            state
                .pending
                .insert(req_id, PendingRequest { child_id, tx });
            (child_id, req_id, stdin_arc, rx)
        };

        let normalized_input: Cow<'_, Value> = if input.is_null() {
            Cow::Owned(json!({}))
        } else {
            Cow::Borrowed(input)
        };
        let payload = json!({
            "id": req_id,
            "action": action,
            "input": normalized_input.as_ref(),
        });
        let mut line = match serde_json::to_string(&payload) {
            Ok(serialized) => serialized,
            Err(error) => {
                let mut state = lock_unpoisoned(&self.state);
                state.pending.remove(&req_id);
                return Err(RequestError::Action {
                    code: None,
                    message: format!("failed to serialize {HELPER_LABEL} request: {error}"),
                });
            }
        };
        line.push('\n');

        let write_result = {
            let mut stdin_guard = lock_unpoisoned(&stdin_arc);
            match stdin_guard.as_mut() {
                Some(stdin) => stdin
                    .write_all(line.as_bytes())
                    .and_then(|()| stdin.flush()),
                None => Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "stdin pipe is closed",
                )),
            }
        };

        if let Err(error) = write_result {
            if self.is_cancelled(generation) {
                return Err(RequestError::Cancelled);
            }
            // If the helper exited before stdin write finished, let the stdout/stderr
            // reader finish reporting the real exit code and stderr instead of
            // racing teardown with a raw BrokenPipe write error.
            let exit_wait = timeout.min(Duration::from_millis(200));
            if let Ok(result) = rx.recv_timeout(exit_wait) {
                return if self.is_cancelled(generation) {
                    Err(RequestError::Cancelled)
                } else {
                    result
                };
            }
            if self.is_cancelled(generation) {
                return Err(RequestError::Cancelled);
            }
            let err = RequestError::HostUnavailable {
                code: "exited",
                message: format!("{HELPER_LABEL} write failed: {error}"),
            };
            self.teardown_child(Some(child_id), err.clone(), true);
            return Err(err);
        }

        match rx.recv_timeout(timeout) {
            Ok(result) => {
                if self.is_cancelled(generation) {
                    return Err(RequestError::Cancelled);
                }
                result
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                let removed = {
                    let mut state = lock_unpoisoned(&self.state);
                    state.pending.remove(&req_id).is_some()
                };
                if self.is_cancelled(generation) {
                    return Err(RequestError::Cancelled);
                }
                if !removed {
                    // Reply or teardown won the race right as the timeout elapsed.
                    return match rx.recv_timeout(Duration::from_millis(50)) {
                        Ok(result) => {
                            if self.is_cancelled(generation) {
                                Err(RequestError::Cancelled)
                            } else {
                                result
                            }
                        }
                        Err(_) => Err(RequestError::HostUnavailable {
                            code: "exited",
                            message: format!("{HELPER_LABEL} exited unexpectedly"),
                        }),
                    };
                }
                let err = RequestError::HostUnavailable {
                    code: "timeout",
                    message: format!(
                        "{HELPER_LABEL} action \"{action}\" timed out after {}ms",
                        timeout.as_millis()
                    ),
                };
                self.teardown_child(Some(child_id), err.clone(), true);
                Err(err)
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                if self.is_cancelled(generation) {
                    Err(RequestError::Cancelled)
                } else {
                    Err(RequestError::HostUnavailable {
                        code: "exited",
                        message: format!("{HELPER_LABEL} exited unexpectedly"),
                    })
                }
            }
        }
    }

    fn ensure_hello(
        self: &Arc<Self>,
        generation: u64,
    ) -> Result<ComputerUseHelperHello, ComputerUseDriverError> {
        let waiter_rx = {
            let mut state = lock_unpoisoned(&self.state);
            if state.generation != generation {
                return Err(ComputerUseDriverError::Cancelled);
            }
            if state.closed {
                return Err(ComputerUseDriverError::Action {
                    code: None,
                    message: "Computer-use driver is closed.".to_owned(),
                });
            }

            if let HelloState::Ready { ref hello, .. } = state.hello {
                return Ok((**hello).clone());
            }

            if let HelloState::InFlight {
                ref mut waiters, ..
            } = state.hello
            {
                let (tx, rx) = mpsc::channel();
                waiters.push(tx);
                Some(rx)
            } else {
                let (child_id, _) = self
                    .spawn_child_locked(&mut state)
                    .map_err(RequestError::into_handshake_error)?;
                state.hello = HelloState::InFlight {
                    child_id,
                    waiters: Vec::new(),
                };
                None
            }
        };

        if let Some(rx) = waiter_rx {
            let result = match rx.recv() {
                Ok(res) => res,
                Err(_) => Err(ComputerUseDriverError::Unavailable {
                    code: "handshake_failed".to_owned(),
                    message: format!("{HELPER_LABEL} handshake aborted"),
                }),
            };
            if self.is_cancelled(generation) {
                return Err(ComputerUseDriverError::Cancelled);
            }
            return result;
        }

        // We are the elected leader for this hello handshake.
        let hello_input = json!({
            "protocolVersion": COMPUTER_USE_HELPER_PROTOCOL_VERSION,
            "clientVersion": "poracode",
        });
        let raw_result = self.request_raw(generation, "hello", &hello_input, self.request_timeout);
        let parsed = match raw_result {
            Ok(value) => parse_hello_response(value),
            Err(req_err) => Err(req_err.into_handshake_error()),
        };

        let waiters = {
            let mut state = lock_unpoisoned(&self.state);
            let current_child_id = state.active_child.as_ref().map(|child| child.id);
            match std::mem::replace(&mut state.hello, HelloState::None) {
                HelloState::InFlight { child_id, waiters } => {
                    if let Ok(ref hello) = parsed
                        && current_child_id == Some(child_id)
                        && state.generation == generation
                        && !state.closed
                    {
                        state.hello = HelloState::Ready {
                            hello: Box::new(hello.clone()),
                        };
                    }
                    waiters
                }
                other => {
                    state.hello = match (&other, &parsed) {
                        (HelloState::None, Ok(hello))
                            if state.active_child.is_some()
                                && state.generation == generation
                                && !state.closed =>
                        {
                            HelloState::Ready {
                                hello: Box::new(hello.clone()),
                            }
                        }
                        _ => other,
                    };
                    Vec::new()
                }
            }
        };

        for waiter in waiters {
            let _ = waiter.send(parsed.clone());
        }

        if self.is_cancelled(generation) {
            return Err(ComputerUseDriverError::Cancelled);
        }
        parsed
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum StdoutReadOutcome {
    EofOrError,
    BufferOverflow,
}

fn read_stdout_lines<R, F>(
    reader: R,
    max_stdout_buffer_bytes: usize,
    on_line: F,
) -> StdoutReadOutcome
where
    R: Read,
    F: FnMut(&str),
{
    let mut buffer = Vec::new();
    read_stdout_lines_with_buffer(reader, max_stdout_buffer_bytes, &mut buffer, on_line)
}

fn read_stdout_lines_with_buffer<R, F>(
    reader: R,
    max_stdout_buffer_bytes: usize,
    buffer: &mut Vec<u8>,
    mut on_line: F,
) -> StdoutReadOutcome
where
    R: Read,
    F: FnMut(&str),
{
    debug_assert!(buffer.is_empty());
    let mut reader = BufReader::with_capacity(STDOUT_READ_CHUNK_BYTES, reader);

    loop {
        let available = match reader.fill_buf() {
            Ok([]) => return StdoutReadOutcome::EofOrError,
            Ok(bytes) => bytes,
            // BufReader::fill_buf does not retry EINTR internally.
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return StdoutReadOutcome::EofOrError,
        };
        let newline = available.iter().position(|&b| b == b'\n');
        let take = newline.map_or(available.len(), |pos| pos + 1);
        if buffer.len().saturating_add(take) > max_stdout_buffer_bytes {
            return StdoutReadOutcome::BufferOverflow;
        }

        if let Some(pos) = newline {
            let raw = if buffer.is_empty() {
                &available[..pos]
            } else {
                buffer.extend_from_slice(&available[..pos]);
                buffer.as_slice()
            };
            let line = String::from_utf8_lossy(raw);
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                on_line(trimmed);
            }
            if !buffer.is_empty() {
                buffer.clear();
                if buffer.capacity() > STDOUT_BUFFER_SHRINK_CAPACITY_BYTES {
                    buffer.shrink_to(STDOUT_BUFFER_SHRINK_TARGET_BYTES);
                }
            }
        } else {
            buffer.extend_from_slice(available);
        }

        reader.consume(take);
    }
}

fn read_stderr_tail(
    mut stderr: ChildStderr,
    stderr_tail: Arc<Mutex<Vec<u8>>>,
    stderr_done: Arc<(Mutex<bool>, Condvar)>,
) {
    let mut buf = [0u8; 4096];
    while let Ok(n) = stderr.read(&mut buf) {
        if n == 0 {
            break;
        }
        let mut tail = lock_unpoisoned(&stderr_tail);
        if n >= MAX_STDERR_TAIL_BYTES {
            tail.clear();
            tail.extend_from_slice(&buf[n - MAX_STDERR_TAIL_BYTES..n]);
        } else {
            let total = tail.len() + n;
            if total > MAX_STDERR_TAIL_BYTES {
                let overflow = total - MAX_STDERR_TAIL_BYTES;
                tail.drain(..overflow);
            }
            tail.extend_from_slice(&buf[..n]);
        }
    }

    let (done_lock, done_cvar) = &*stderr_done;
    let mut done = lock_unpoisoned(done_lock);
    *done = true;
    done_cvar.notify_all();
}

fn wait_stderr_done(stderr_done: &(Mutex<bool>, Condvar), timeout: Duration) {
    let (done_lock, done_cvar) = stderr_done;
    let deadline = Instant::now() + timeout;
    let mut done = lock_unpoisoned(done_lock);
    while !*done {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        let (next_guard, _) = wait_timeout_unpoisoned(done_cvar, done, deadline - now);
        done = next_guard;
    }
}

fn format_exit_message(status: Option<ExitStatus>, stderr_detail: &str) -> String {
    let code = status
        .and_then(|s| s.code())
        .map_or_else(|| "null".to_owned(), |c| c.to_string());
    #[cfg(unix)]
    let signal = {
        use std::os::unix::process::ExitStatusExt;
        status
            .and_then(|s| s.signal())
            .map_or_else(|| "null".to_owned(), |sig| sig.to_string())
    };
    #[cfg(not(unix))]
    let signal = "null".to_owned();

    if stderr_detail.is_empty() {
        format!("{HELPER_LABEL} exited unexpectedly (code={code}, signal={signal})")
    } else {
        format!(
            "{HELPER_LABEL} exited unexpectedly (code={code}, signal={signal}): {stderr_detail}"
        )
    }
}

fn parse_hello_response(value: Value) -> Result<ComputerUseHelperHello, ComputerUseDriverError> {
    let hello: ComputerUseHelperHello =
        serde_json::from_value(value).map_err(|error| ComputerUseDriverError::Unavailable {
            code: "handshake_failed".to_owned(),
            message: format!("{HELPER_LABEL} returned an invalid handshake: {error}"),
        })?;
    if hello.helper_version.is_empty() {
        return Err(ComputerUseDriverError::Unavailable {
            code: "handshake_failed".to_owned(),
            message: format!("{HELPER_LABEL} returned an empty helperVersion"),
        });
    }
    if hello.protocol_version != COMPUTER_USE_HELPER_PROTOCOL_VERSION {
        return Err(ComputerUseDriverError::Unavailable {
            code: "protocol_mismatch".to_owned(),
            message: format!(
                "{HELPER_LABEL} protocol {} does not match client protocol {}",
                hello.protocol_version, COMPUTER_USE_HELPER_PROTOCOL_VERSION
            ),
        });
    }
    Ok(hello)
}

fn parse_interactive_result(
    value: Value,
) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
    let result: ComputerUseInteractiveResult =
        serde_json::from_value(value).map_err(|error| ComputerUseDriverError::Action {
            code: None,
            message: format!("{HELPER_LABEL} returned an invalid interactive result: {error}"),
        })?;
    if result.mode.as_deref() != Some("interactive") {
        return Err(ComputerUseDriverError::Action {
            code: None,
            message: format!("{HELPER_LABEL} interactive result missing mode=\"interactive\""),
        });
    }
    if result.ok {
        let Some(ref delivery) = result.delivery else {
            return Err(ComputerUseDriverError::Action {
                code: None,
                message: format!("{HELPER_LABEL} ok=true interactive result missing delivery"),
            });
        };
        if !matches!(delivery.delivered.as_str(), "background" | "foreground")
            || !matches!(
                delivery.route.as_str(),
                "accessibility" | "message" | "event" | "input" | "launch"
            )
            || !matches!(
                delivery.verified.as_str(),
                "confirmed" | "unverified" | "unchanged"
            )
        {
            return Err(ComputerUseDriverError::Action {
                code: None,
                message: format!("{HELPER_LABEL} interactive result has invalid delivery fields"),
            });
        }
    } else {
        let Some(ref refused) = result.refused else {
            return Err(ComputerUseDriverError::Action {
                code: None,
                message: format!("{HELPER_LABEL} ok=false interactive result missing refused"),
            });
        };
        if !COMPUTER_USE_REFUSAL_CODES.contains(&refused.code.as_str()) {
            return Err(ComputerUseDriverError::Action {
                code: None,
                message: format!(
                    "{HELPER_LABEL} returned unknown refusal code \"{}\"",
                    refused.code
                ),
            });
        }
    }
    Ok(result)
}

struct ActionGuard {
    inner: Arc<HostShared>,
}

impl Drop for ActionGuard {
    fn drop(&mut self) {
        let mut state = lock_unpoisoned(&self.inner.state);
        state.active_actions = state.active_actions.saturating_sub(1);
        if state.active_actions == 0 {
            self.inner.drain_cvar.notify_all();
        }
    }
}

/// Persistent child-process Computer Use driver speaking NDJSON over stdio.
pub struct HelperComputerUseDriver {
    inner: Arc<HostShared>,
}

impl HelperComputerUseDriver {
    /// Create a helper driver using the default 25 s / 45 s timeouts and 64 MiB
    /// stdout buffer limit.
    pub fn new(binary_path: impl Into<PathBuf>, state_dir: impl Into<PathBuf>) -> Self {
        Self::with_timeouts(
            binary_path,
            state_dir,
            DEFAULT_REQUEST_TIMEOUT,
            LOCKED_USE_REQUEST_TIMEOUT,
        )
    }

    /// Create a helper driver with custom request and Locked Computer Use timeouts.
    pub fn with_timeouts(
        binary_path: impl Into<PathBuf>,
        state_dir: impl Into<PathBuf>,
        request_timeout: Duration,
        locked_use_timeout: Duration,
    ) -> Self {
        Self::build(
            binary_path.into(),
            state_dir.into(),
            request_timeout,
            locked_use_timeout,
            MAX_STDOUT_BUFFER_BYTES,
        )
    }

    fn build(
        binary_path: PathBuf,
        state_dir: PathBuf,
        request_timeout: Duration,
        locked_use_timeout: Duration,
        max_stdout_buffer_bytes: usize,
    ) -> Self {
        Self {
            inner: Arc::new(HostShared {
                binary_path,
                state_dir,
                request_timeout,
                locked_use_timeout,
                max_stdout_buffer_bytes,
                state: Mutex::new(HostState {
                    closed: false,
                    closing: false,
                    close_completed: false,
                    generation: 0,
                    active_actions: 0,
                    next_child_id: 0,
                    next_request_id: 0,
                    active_child: None,
                    hello: HelloState::None,
                    pending: HashMap::new(),
                }),
                drain_cvar: Condvar::new(),
                close_cvar: Condvar::new(),
                threads: Mutex::new(Vec::new()),
            }),
        }
    }

    fn run_action<T, F>(&self, action_fn: F) -> Result<T, ComputerUseDriverError>
    where
        F: FnOnce(u64) -> Result<T, ComputerUseDriverError>,
    {
        let generation = {
            let mut state = lock_unpoisoned(&self.inner.state);
            if state.closed {
                return Err(ComputerUseDriverError::Action {
                    code: None,
                    message: "Computer-use driver is closed.".to_owned(),
                });
            }
            state.active_actions += 1;
            state.generation
        };
        let _guard = ActionGuard {
            inner: Arc::clone(&self.inner),
        };
        if self.inner.is_cancelled(generation) {
            return Err(ComputerUseDriverError::Cancelled);
        }
        action_fn(generation)
    }

    fn call_json(
        &self,
        action: &str,
        input: &Value,
        timeout: Duration,
    ) -> Result<Value, ComputerUseDriverError> {
        self.run_action(|generation| {
            self.inner.ensure_hello(generation)?;
            if self.inner.is_cancelled(generation) {
                return Err(ComputerUseDriverError::Cancelled);
            }
            self.inner
                .request_raw(generation, action, input, timeout)
                .map_err(RequestError::into_action_error)
        })
    }

    fn call_typed<T: serde::de::DeserializeOwned>(
        &self,
        action: &str,
        input: &Value,
        timeout: Duration,
    ) -> Result<T, ComputerUseDriverError> {
        let value = self.call_json(action, input, timeout)?;
        serde_json::from_value(value).map_err(|error| ComputerUseDriverError::Action {
            code: None,
            message: format!("{HELPER_LABEL} returned invalid {action} payload: {error}"),
        })
    }

    fn call_interactive(
        &self,
        action: &str,
        input: &Value,
    ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
        let value = self.call_json(action, input, self.inner.request_timeout)?;
        parse_interactive_result(value)
    }
}

impl Drop for HelperComputerUseDriver {
    fn drop(&mut self) {
        self.close();
    }
}

impl ComputerUseDriver for HelperComputerUseDriver {
    fn describe_status(&self) -> Result<ComputerUseDriverStatus, ComputerUseDriverError> {
        self.run_action(|generation| {
            let helper = self.inner.ensure_hello(generation)?;
            if self.inner.is_cancelled(generation) {
                return Err(ComputerUseDriverError::Cancelled);
            }
            Ok(ComputerUseDriverStatus {
                backend: "helper".to_owned(),
                capabilities: helper.capabilities.clone(),
                permissions: helper.permissions.clone(),
                notes: helper.notes.clone(),
                helper: Some(helper),
            })
        })
    }

    fn list_apps(&self, input: &Value) -> Result<Value, ComputerUseDriverError> {
        self.call_json("list_apps", input, self.inner.request_timeout)
    }

    fn list_windows(&self) -> Result<Value, ComputerUseDriverError> {
        self.call_json("list_windows", &json!({}), self.inner.request_timeout)
    }

    fn get_window(&self, input: &Value) -> Result<ComputerUseWindow, ComputerUseDriverError> {
        self.call_typed("get_window", input, self.inner.request_timeout)
    }

    fn get_window_state(
        &self,
        input: &Value,
    ) -> Result<ComputerUseWindowState, ComputerUseDriverError> {
        self.call_typed("get_window_state", input, self.inner.request_timeout)
    }

    fn find_elements(&self, input: &Value) -> Result<Value, ComputerUseDriverError> {
        self.call_json("find_elements", input, self.inner.request_timeout)
    }

    fn invoke_element(
        &self,
        input: &Value,
    ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
        self.call_interactive("invoke_element", input)
    }

    fn set_element_value(
        &self,
        input: &Value,
    ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
        self.call_interactive("set_element_value", input)
    }

    fn activate_window(
        &self,
        input: &Value,
    ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
        self.call_interactive("activate_window", input)
    }

    fn launch_app(&self, input: &Value) -> Result<Value, ComputerUseDriverError> {
        self.call_json("launch_app", input, self.inner.request_timeout)
    }

    fn click(&self, input: &Value) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
        self.call_interactive("click", input)
    }

    fn press_key(
        &self,
        input: &Value,
    ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
        self.call_interactive("press_key", input)
    }

    fn type_text(
        &self,
        input: &Value,
    ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
        self.call_interactive("type_text", input)
    }

    fn scroll(
        &self,
        input: &Value,
    ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
        self.call_interactive("scroll", input)
    }

    fn drag(&self, input: &Value) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
        self.call_interactive("drag", input)
    }

    fn locked_use_begin(
        &self,
        input: &ComputerUseLockedUseBeginInput,
    ) -> Result<ComputerUseLockedUseBeginResult, ComputerUseDriverError> {
        let payload =
            serde_json::to_value(input).map_err(|error| ComputerUseDriverError::Action {
                code: None,
                message: format!("failed to serialize locked_use_begin input: {error}"),
            })?;
        let result: ComputerUseLockedUseBeginResult =
            self.call_typed("locked_use_begin", &payload, self.inner.locked_use_timeout)?;
        if !LOCKED_USE_BEGIN_OUTCOMES.contains(&result.outcome.as_str()) {
            return Err(ComputerUseDriverError::Action {
                code: None,
                message: format!(
                    "{HELPER_LABEL} returned unknown locked_use_begin outcome \"{}\"",
                    result.outcome
                ),
            });
        }
        Ok(result)
    }

    fn locked_use_end(
        &self,
        input: &ComputerUseLockedUseEndInput,
    ) -> Result<ComputerUseLockedUseEndResult, ComputerUseDriverError> {
        let payload =
            serde_json::to_value(input).map_err(|error| ComputerUseDriverError::Action {
                code: None,
                message: format!("failed to serialize locked_use_end input: {error}"),
            })?;
        let result: ComputerUseLockedUseEndResult =
            self.call_typed("locked_use_end", &payload, self.inner.locked_use_timeout)?;
        if !LOCKED_USE_END_OUTCOMES.contains(&result.outcome.as_str()) {
            return Err(ComputerUseDriverError::Action {
                code: None,
                message: format!(
                    "{HELPER_LABEL} returned unknown locked_use_end outcome \"{}\"",
                    result.outcome
                ),
            });
        }
        Ok(result)
    }

    fn locked_use_status(&self) -> Result<ComputerUseLockedUseStatus, ComputerUseDriverError> {
        self.call_typed("locked_use_status", &json!({}), self.inner.request_timeout)
    }

    fn dispose(&self) {
        {
            let mut state = lock_unpoisoned(&self.inner.state);
            state.generation = state.generation.wrapping_add(1);
        }
        self.inner
            .teardown_child(None, RequestError::Cancelled, true);
    }

    fn close(&self) {
        let is_leader = {
            let mut state = lock_unpoisoned(&self.inner.state);
            if state.close_completed {
                return;
            }
            state.closed = true;
            if state.closing {
                while !state.close_completed {
                    state = wait_unpoisoned(&self.inner.close_cvar, state);
                }
                return;
            }
            state.closing = true;
            state.generation = state.generation.wrapping_add(1);
            true
        };

        if !is_leader {
            return;
        }

        self.inner
            .teardown_child(None, RequestError::Cancelled, true);

        {
            let mut state = lock_unpoisoned(&self.inner.state);
            while state.active_actions > 0 {
                state = wait_unpoisoned(&self.inner.drain_cvar, state);
            }
        }

        loop {
            let handles = {
                let mut threads = lock_unpoisoned(&self.inner.threads);
                std::mem::take(&mut *threads)
            };
            if handles.is_empty() {
                break;
            }
            for handle in handles {
                let _ = handle.join();
            }
        }

        let mut state = lock_unpoisoned(&self.inner.state);
        state.close_completed = true;
        self.inner.close_cvar.notify_all();
    }
}

struct CompositeState {
    degraded_reason: Option<String>,
    warned: bool,
    closed: bool,
    generation: u64,
}

type WarnFn = Arc<dyn Fn(&str) + Send + Sync>;

/// Wrapper driver delegating to a primary [`ComputerUseDriver`] and latching
/// graceful degradation when the native helper is missing or unavailable.
pub struct CompositeComputerUseDriver {
    primary: Option<Arc<dyn ComputerUseDriver>>,
    state: Mutex<CompositeState>,
    warn: WarnFn,
}

impl CompositeComputerUseDriver {
    /// Construct a composite driver wrapping an optional primary driver.
    pub fn new(primary: Option<Arc<dyn ComputerUseDriver>>) -> Self {
        Self::with_warn(
            primary,
            Arc::new(|message| {
                eprintln!("{message}");
            }),
        )
    }

    /// Construct a composite driver with a custom warning sink.
    pub fn with_warn(primary: Option<Arc<dyn ComputerUseDriver>>, warn: WarnFn) -> Self {
        Self {
            primary,
            state: Mutex::new(CompositeState {
                degraded_reason: None,
                warned: false,
                closed: false,
                generation: 0,
            }),
            warn,
        }
    }

    /// Resolve the helper binary from `helper_root_dir` and construct the driver.
    pub fn new_from_config(helper_root_dir: &Path, state_dir: &Path) -> Self {
        let primary = resolve_computer_use_helper_binary_path(helper_root_dir).map(|binary_path| {
            Arc::new(HelperComputerUseDriver::new(binary_path, state_dir))
                as Arc<dyn ComputerUseDriver>
        });
        Self::new(primary)
    }

    fn degrade(&self, reason: &str) {
        let (first_failure, should_warn) = {
            let mut state = lock_unpoisoned(&self.state);
            let first = state.degraded_reason.is_none();
            state.degraded_reason = Some(reason.to_owned());
            let warn = !state.warned;
            state.warned = true;
            (first, warn)
        };
        if first_failure && let Some(ref primary) = self.primary {
            primary.dispose();
        }
        if should_warn {
            (self.warn)(&format!("Computer Use native helper unavailable. {reason}"));
        }
    }

    fn degraded_note(&self) -> String {
        let state = lock_unpoisoned(&self.state);
        match state.degraded_reason.as_deref() {
            Some(reason) if !reason.is_empty() => {
                format!("Computer Use native helper unavailable: {reason}")
            }
            _ => "Computer Use native helper unavailable.".to_owned(),
        }
    }

    fn try_primary<T, F>(&self, call: F) -> Result<Option<T>, ComputerUseDriverError>
    where
        F: FnOnce(&dyn ComputerUseDriver) -> Result<T, ComputerUseDriverError>,
    {
        let (generation, already_degraded) = {
            let state = lock_unpoisoned(&self.state);
            if state.closed {
                return Err(ComputerUseDriverError::Action {
                    code: None,
                    message: "Computer-use driver is closed.".to_owned(),
                });
            }
            (state.generation, state.degraded_reason.is_some())
        };

        if already_degraded {
            return Ok(None);
        }

        let Some(ref primary) = self.primary else {
            self.degrade("The bundled computer-use helper is missing.");
            return Ok(None);
        };

        let result = call(primary.as_ref());
        let cancelled = lock_unpoisoned(&self.state).generation != generation;
        match result {
            Ok(value) => {
                if cancelled {
                    Err(ComputerUseDriverError::Cancelled)
                } else {
                    Ok(Some(value))
                }
            }
            Err(ComputerUseDriverError::Cancelled) => Err(ComputerUseDriverError::Cancelled),
            Err(ComputerUseDriverError::Unavailable { message, .. }) => {
                if cancelled {
                    return Err(ComputerUseDriverError::Cancelled);
                }
                self.degrade(&message);
                Ok(None)
            }
            Err(other) => {
                if cancelled {
                    Err(ComputerUseDriverError::Cancelled)
                } else {
                    Err(other)
                }
            }
        }
    }

    fn passive<T, F>(&self, call: F) -> Result<T, ComputerUseDriverError>
    where
        F: FnOnce(&dyn ComputerUseDriver) -> Result<T, ComputerUseDriverError>,
    {
        if let Some(value) = self.try_primary(call)? {
            return Ok(value);
        }
        Err(ComputerUseDriverError::Action {
            code: None,
            message: self.degraded_note(),
        })
    }

    fn input<F>(
        &self,
        input: &Value,
        call: F,
    ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError>
    where
        F: FnOnce(
            &dyn ComputerUseDriver,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError>,
    {
        if let Some(value) = self.try_primary(call)? {
            return Ok(value);
        }
        let window = extract_window_from_input(input);
        let mode = input
            .get("mode")
            .and_then(Value::as_str)
            .unwrap_or("background");
        if mode != "foreground" {
            return Ok(ComputerUseInteractiveResult::refused(
                window,
                "background_unavailable",
                "Background input is unavailable because the bundled native helper could not start.",
            ));
        }
        Ok(ComputerUseInteractiveResult::refused(
            window,
            "capability_unavailable",
            self.degraded_note(),
        ))
    }

    fn element_unavailable(window: ComputerUseWindow) -> ComputerUseInteractiveResult {
        ComputerUseInteractiveResult::refused(
            window,
            "capability_unavailable",
            "Accessibility element actions require the bundled native helper.",
        )
    }

    fn element_interactive<F>(
        &self,
        input: &Value,
        call: F,
    ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError>
    where
        F: FnOnce(
            &dyn ComputerUseDriver,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError>,
    {
        if let Some(value) = self.try_primary(call)? {
            return Ok(value);
        }
        Ok(Self::element_unavailable(extract_window_from_input(input)))
    }
}

fn extract_window_from_input(input: &Value) -> ComputerUseWindow {
    input
        .get("window")
        .and_then(|w| serde_json::from_value::<ComputerUseWindow>(w.clone()).ok())
        .unwrap_or_else(|| ComputerUseWindow {
            app: String::new(),
            id: 0.0,
            title: None,
            x: None,
            y: None,
            width: None,
            height: None,
            minimized: None,
            extra: Map::new(),
        })
}

impl ComputerUseDriver for CompositeComputerUseDriver {
    fn describe_status(&self) -> Result<ComputerUseDriverStatus, ComputerUseDriverError> {
        if let Some(status) = self.try_primary(|d| d.describe_status())? {
            return Ok(status);
        }
        Ok(ComputerUseDriverStatus {
            backend: "unavailable".to_owned(),
            helper: None,
            capabilities: json!({
                "backgroundPointer": false,
                "backgroundKeyboard": false,
                "backgroundChords": false,
                "accessibilityTree": false,
                "elementActions": false,
                "occludedCapture": false,
                "foregroundInput": false,
                "launchApp": false,
                "stableWindowIds": false,
            }),
            permissions: json!({
                "accessibility": "unknown",
                "screenRecording": "unknown",
            }),
            notes: vec![self.degraded_note()],
        })
    }

    fn list_apps(&self, input: &Value) -> Result<Value, ComputerUseDriverError> {
        self.passive(|driver| driver.list_apps(input))
    }

    fn list_windows(&self) -> Result<Value, ComputerUseDriverError> {
        self.passive(|d| d.list_windows())
    }

    fn get_window(&self, input: &Value) -> Result<ComputerUseWindow, ComputerUseDriverError> {
        self.passive(|driver| driver.get_window(input))
    }

    fn get_window_state(
        &self,
        input: &Value,
    ) -> Result<ComputerUseWindowState, ComputerUseDriverError> {
        self.passive(|driver| driver.get_window_state(input))
    }

    fn find_elements(&self, input: &Value) -> Result<Value, ComputerUseDriverError> {
        if let Some(value) = self.try_primary(|driver| driver.find_elements(input))? {
            return Ok(value);
        }
        serde_json::to_value(Self::element_unavailable(extract_window_from_input(input))).map_err(
            |error| ComputerUseDriverError::Action {
                code: None,
                message: error.to_string(),
            },
        )
    }

    fn invoke_element(
        &self,
        input: &Value,
    ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
        self.element_interactive(input, |driver| driver.invoke_element(input))
    }

    fn set_element_value(
        &self,
        input: &Value,
    ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
        self.element_interactive(input, |driver| driver.set_element_value(input))
    }

    fn activate_window(
        &self,
        input: &Value,
    ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
        self.passive(|driver| driver.activate_window(input))
    }

    fn launch_app(&self, input: &Value) -> Result<Value, ComputerUseDriverError> {
        self.passive(|driver| driver.launch_app(input))
    }

    fn click(&self, input: &Value) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
        self.input(input, |driver| driver.click(input))
    }

    fn press_key(
        &self,
        input: &Value,
    ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
        self.input(input, |driver| driver.press_key(input))
    }

    fn type_text(
        &self,
        input: &Value,
    ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
        self.input(input, |driver| driver.type_text(input))
    }

    fn scroll(
        &self,
        input: &Value,
    ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
        self.input(input, |driver| driver.scroll(input))
    }

    fn drag(&self, input: &Value) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
        self.input(input, |driver| driver.drag(input))
    }

    fn locked_use_begin(
        &self,
        input: &ComputerUseLockedUseBeginInput,
    ) -> Result<ComputerUseLockedUseBeginResult, ComputerUseDriverError> {
        if let Some(value) = self.try_primary(|driver| driver.locked_use_begin(input))? {
            return Ok(value);
        }
        Ok(ComputerUseLockedUseBeginResult {
            outcome: "unavailable".to_owned(),
            stage: Some(LOCKED_USE_HELPER_UNAVAILABLE_STAGE.to_owned()),
        })
    }

    fn locked_use_end(
        &self,
        input: &ComputerUseLockedUseEndInput,
    ) -> Result<ComputerUseLockedUseEndResult, ComputerUseDriverError> {
        if let Some(value) = self.try_primary(|driver| driver.locked_use_end(input))? {
            return Ok(value);
        }
        Ok(ComputerUseLockedUseEndResult {
            outcome: "inactive".to_owned(),
        })
    }

    fn locked_use_status(&self) -> Result<ComputerUseLockedUseStatus, ComputerUseDriverError> {
        if let Some(value) = self.try_primary(|d| d.locked_use_status())? {
            return Ok(value);
        }
        Ok(ComputerUseLockedUseStatus::unavailable())
    }

    fn dispose(&self) {
        {
            let mut state = lock_unpoisoned(&self.state);
            state.generation = state.generation.wrapping_add(1);
        }
        if let Some(ref primary) = self.primary {
            primary.dispose();
        }
    }

    fn close(&self) {
        {
            let mut state = lock_unpoisoned(&self.state);
            state.closed = true;
            state.generation = state.generation.wrapping_add(1);
        }
        if let Some(ref primary) = self.primary {
            primary.close();
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    fn sample_window() -> ComputerUseWindow {
        ComputerUseWindow {
            app: "com.example.App".to_owned(),
            id: 42.0,
            title: Some("Main".to_owned()),
            x: Some(0.0),
            y: Some(0.0),
            width: Some(800.0),
            height: Some(600.0),
            minimized: Some(false),
            extra: Map::new(),
        }
    }

    fn sample_hello(protocol_version: u32) -> Value {
        json!({
            "protocolVersion": protocol_version,
            "minClientProtocolVersion": 1,
            "helperVersion": "0.1.0",
            "platform": "darwin",
            "arch": "arm64",
            "displayServer": null,
            "capabilities": {
                "backgroundPointer": true,
                "backgroundKeyboard": true,
                "backgroundChords": true,
                "accessibilityTree": true,
                "elementActions": true,
                "occludedCapture": true,
                "foregroundInput": true,
                "launchApp": true,
                "stableWindowIds": true
            },
            "permissions": {
                "accessibility": "granted",
                "screenRecording": "granted"
            },
            "notes": []
        })
    }

    struct MockDriver {
        calls: AtomicUsize,
        disposes: AtomicUsize,
        closes: AtomicUsize,
        fail_with: Mutex<Option<ComputerUseDriverError>>,
    }

    impl MockDriver {
        fn new() -> Self {
            Self {
                calls: AtomicUsize::new(0),
                disposes: AtomicUsize::new(0),
                closes: AtomicUsize::new(0),
                fail_with: Mutex::new(None),
            }
        }

        fn set_error(&self, error: Option<ComputerUseDriverError>) {
            *self.fail_with.lock().unwrap() = error;
        }

        fn check_err(&self) -> Result<(), ComputerUseDriverError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if let Some(err) = self.fail_with.lock().unwrap().clone() {
                return Err(err);
            }
            Ok(())
        }
    }

    impl ComputerUseDriver for MockDriver {
        fn describe_status(&self) -> Result<ComputerUseDriverStatus, ComputerUseDriverError> {
            self.check_err()?;
            Ok(ComputerUseDriverStatus {
                backend: "helper".to_owned(),
                helper: Some(serde_json::from_value(sample_hello(4)).unwrap()),
                capabilities: json!({"backgroundPointer": true}),
                permissions: json!({"accessibility": "granted"}),
                notes: vec![],
            })
        }

        fn list_apps(&self, _input: &Value) -> Result<Value, ComputerUseDriverError> {
            self.check_err()?;
            Ok(json!([]))
        }

        fn list_windows(&self) -> Result<Value, ComputerUseDriverError> {
            self.check_err()?;
            Ok(json!([]))
        }

        fn get_window(&self, _input: &Value) -> Result<ComputerUseWindow, ComputerUseDriverError> {
            self.check_err()?;
            Ok(sample_window())
        }

        fn get_window_state(
            &self,
            _input: &Value,
        ) -> Result<ComputerUseWindowState, ComputerUseDriverError> {
            self.check_err()?;
            Ok(ComputerUseWindowState {
                accessibility: Value::Null,
                mode: Some("passive".to_owned()),
                notes: None,
                screenshots: vec![],
                window: sample_window(),
                extra: Map::new(),
            })
        }

        fn find_elements(&self, _input: &Value) -> Result<Value, ComputerUseDriverError> {
            self.check_err()?;
            Ok(json!({"snapshotId": "s1", "truncated": false, "elements": []}))
        }

        fn invoke_element(
            &self,
            _input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            self.check_err()?;
            unreachable!("not used")
        }

        fn set_element_value(
            &self,
            _input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            self.check_err()?;
            unreachable!("not used")
        }

        fn activate_window(
            &self,
            _input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            self.check_err()?;
            unreachable!("not used")
        }

        fn launch_app(&self, _input: &Value) -> Result<Value, ComputerUseDriverError> {
            self.check_err()?;
            Ok(json!({"ok": true}))
        }

        fn click(
            &self,
            _input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            self.check_err()?;
            unreachable!("not used")
        }

        fn press_key(
            &self,
            _input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            self.check_err()?;
            unreachable!("not used")
        }

        fn type_text(
            &self,
            _input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            self.check_err()?;
            unreachable!("not used")
        }

        fn scroll(
            &self,
            _input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            self.check_err()?;
            unreachable!("not used")
        }

        fn drag(
            &self,
            _input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            self.check_err()?;
            unreachable!("not used")
        }

        fn locked_use_begin(
            &self,
            _input: &ComputerUseLockedUseBeginInput,
        ) -> Result<ComputerUseLockedUseBeginResult, ComputerUseDriverError> {
            self.check_err()?;
            Ok(ComputerUseLockedUseBeginResult {
                outcome: "unlocked".to_owned(),
                stage: None,
            })
        }

        fn locked_use_end(
            &self,
            _input: &ComputerUseLockedUseEndInput,
        ) -> Result<ComputerUseLockedUseEndResult, ComputerUseDriverError> {
            self.check_err()?;
            Ok(ComputerUseLockedUseEndResult {
                outcome: "relocked".to_owned(),
            })
        }

        fn locked_use_status(&self) -> Result<ComputerUseLockedUseStatus, ComputerUseDriverError> {
            self.check_err()?;
            Ok(ComputerUseLockedUseStatus::unavailable())
        }

        fn dispose(&self) {
            self.disposes.fetch_add(1, Ordering::SeqCst);
        }

        fn close(&self) {
            self.closes.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn resolves_helper_binary_paths_and_locked_use_resources() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("computer-use-helper");
        fs::create_dir_all(root.join("darwin-universal")).unwrap();
        fs::create_dir_all(root.join("win32-x64")).unwrap();
        fs::create_dir_all(root.join("linux-arm64")).unwrap();

        fs::write(
            root.join("manifest.json"),
            r#"{"targets":["darwin-universal","win32-x64","linux-arm64"]}"#,
        )
        .unwrap();

        let darwin_bin = root.join("darwin-universal").join("poracode-computer-use");
        let win_bin = root.join("win32-x64").join("poracode-computer-use.exe");
        let linux_bin = root.join("linux-arm64").join("poracode-computer-use");
        fs::write(&darwin_bin, "bin").unwrap();
        fs::write(&win_bin, "exe").unwrap();
        fs::write(&linux_bin, "bin").unwrap();

        assert_eq!(
            resolve_computer_use_helper_binary_path_for(&root, "macos", "aarch64", None),
            Some(darwin_bin.clone())
        );
        assert_eq!(
            resolve_computer_use_helper_binary_path_for(&root, "windows", "x86_64", None),
            Some(win_bin)
        );
        assert_eq!(
            resolve_computer_use_helper_binary_path_for(&root, "linux", "aarch64", None),
            Some(linux_bin)
        );
        // Target not in manifest.json -> None.
        assert_eq!(
            resolve_computer_use_helper_binary_path_for(&root, "linux", "x86_64", None),
            None
        );

        // Absolute file override wins; invalid override does not fall back.
        let override_bin = dir.path().join("custom-helper");
        fs::write(&override_bin, "custom").unwrap();
        assert_eq!(
            resolve_computer_use_helper_binary_path_for(
                &root,
                "macos",
                "aarch64",
                override_bin.to_str()
            ),
            Some(override_bin)
        );
        assert_eq!(
            resolve_computer_use_helper_binary_path_for(
                &root,
                "macos",
                "aarch64",
                Some("relative/path")
            ),
            None
        );
        assert_eq!(
            resolve_computer_use_helper_binary_path_for(&root, "macos", "aarch64", Some("   ")),
            Some(darwin_bin)
        );

        assert_eq!(
            resolve_locked_computer_use_resources_dir(&root),
            dir.path().join("locked-computer-use")
        );
    }

    #[test]
    fn composite_degrades_cleanly_when_primary_missing() {
        let warnings = Arc::new(Mutex::new(Vec::new()));
        let warnings_clone = Arc::clone(&warnings);
        let driver = CompositeComputerUseDriver::with_warn(
            None,
            Arc::new(move |msg| {
                warnings_clone.lock().unwrap().push(msg.to_owned());
            }),
        );

        let status = driver.describe_status().unwrap();
        assert_eq!(status.backend, "unavailable");
        assert!(status.helper.is_none());
        assert_eq!(status.capabilities["backgroundPointer"], false);
        assert_eq!(status.permissions["accessibility"], "unknown");
        assert_eq!(warnings.lock().unwrap().len(), 1);

        let win = sample_window();
        let bg_click = driver
            .click(&json!({ "window": win, "x": 10, "y": 20 }))
            .unwrap();
        assert!(!bg_click.ok);
        assert_eq!(
            bg_click.refused.as_ref().map(|r| r.code.as_str()),
            Some("background_unavailable")
        );

        let fg_click = driver
            .click(&json!({ "window": win, "mode": "foreground", "x": 10, "y": 20 }))
            .unwrap();
        assert!(!fg_click.ok);
        assert_eq!(
            fg_click.refused.as_ref().map(|r| r.code.as_str()),
            Some("capability_unavailable")
        );

        let find_res = driver.find_elements(&json!({ "window": win })).unwrap();
        assert_eq!(find_res["ok"], false);
        assert_eq!(find_res["refused"]["code"], "capability_unavailable");

        let invoke_res = driver
            .invoke_element(&json!({ "window": win, "action": "invoke", "element_id": "e1" }))
            .unwrap();
        assert_eq!(
            invoke_res.refused.as_ref().map(|r| r.code.as_str()),
            Some("capability_unavailable")
        );

        let set_val_res = driver
            .set_element_value(&json!({ "window": win, "element_id": "e1", "value": "hi" }))
            .unwrap();
        assert_eq!(
            set_val_res.refused.as_ref().map(|r| r.code.as_str()),
            Some("capability_unavailable")
        );

        let begin = driver
            .locked_use_begin(&ComputerUseLockedUseBeginInput {
                thread_id: "t1".to_owned(),
                overlay_title: "Title".to_owned(),
                overlay_subtitle: "Sub".to_owned(),
                dim_display: None,
            })
            .unwrap();
        assert_eq!(begin.outcome, "unavailable");
        assert_eq!(begin.stage.as_deref(), Some("helper_unavailable"));

        let end = driver
            .locked_use_end(&ComputerUseLockedUseEndInput {
                reason: "turn_end".to_owned(),
            })
            .unwrap();
        assert_eq!(end.outcome, "inactive");

        assert_eq!(
            driver.locked_use_status().unwrap(),
            ComputerUseLockedUseStatus::unavailable()
        );

        assert!(driver.list_apps(&json!({})).is_err());
        assert!(driver.list_windows().is_err());
        assert!(driver.get_window(&json!({ "id": 42 })).is_err());
        assert!(driver.get_window_state(&json!({ "window": win })).is_err());
        assert!(driver.launch_app(&json!({ "app": "Finder" })).is_err());
        assert!(driver.activate_window(&json!({ "window": win })).is_err());

        // Warning is emitted only once across all degraded calls.
        assert_eq!(warnings.lock().unwrap().len(), 1);
    }

    #[test]
    fn composite_latches_degradation_on_unavailable_but_not_action_error() {
        let mock = Arc::new(MockDriver::new());
        let warnings = Arc::new(Mutex::new(Vec::new()));
        let warnings_clone = Arc::clone(&warnings);
        let driver = CompositeComputerUseDriver::with_warn(
            Some(Arc::clone(&mock) as Arc<dyn ComputerUseDriver>),
            Arc::new(move |msg| {
                warnings_clone.lock().unwrap().push(msg.to_owned());
            }),
        );

        // Transient Action error does not latch degradation.
        mock.set_error(Some(ComputerUseDriverError::Action {
            code: Some("window_unavailable".to_owned()),
            message: "gone".to_owned(),
        }));
        let err = driver.list_windows().unwrap_err();
        assert_eq!(err.wire_code(), Some("window_unavailable"));
        assert_eq!(mock.disposes.load(Ordering::SeqCst), 0);

        // Unavailable latches degradation, disposes primary once, warns once, and short-circuits later calls.
        mock.set_error(Some(ComputerUseDriverError::Unavailable {
            code: "protocol_mismatch".to_owned(),
            message: "bad version".to_owned(),
        }));
        let status = driver.describe_status().unwrap();
        assert_eq!(status.backend, "unavailable");
        assert!(status.notes[0].contains("bad version"));
        assert_eq!(mock.disposes.load(Ordering::SeqCst), 1);
        assert_eq!(warnings.lock().unwrap().len(), 1);

        let calls_before = mock.calls.load(Ordering::SeqCst);
        let status2 = driver.describe_status().unwrap();
        assert_eq!(status2.backend, "unavailable");
        assert_eq!(mock.calls.load(Ordering::SeqCst), calls_before);

        driver.close();
        assert_eq!(mock.closes.load(Ordering::SeqCst), 1);
    }

    #[cfg(unix)]
    fn write_stub_script(dir: &Path, name: &str, body: &str) -> PathBuf {
        let path = dir.join(name);
        crate::test_script::write_executable(&path, body);
        path
    }

    #[cfg(unix)]
    #[test]
    fn helper_driver_coalesces_hello_and_runs_locked_use_concurrently() {
        let dir = tempfile::tempdir().unwrap();
        let state_dir = dir.path().join("state");
        fs::create_dir_all(&state_dir).unwrap();
        let args_log = dir.path().join("args.txt");
        let hello_count = dir.path().join("hello_count.txt");

        let hello_json = sample_hello(4).to_string();
        let script = format!(
            r#"#!/bin/sh
printf '%s\n' "$@" > "{args_log}"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  action=$(printf '%s' "$line" | sed -n 's/.*"action":"\([^"]*\)".*/\1/p')
  case "$action" in
    hello)
      echo 1 >> "{hello_count}"
      printf '{{"id":%s,"ok":true,"result":{hello_json}}}\n' "$id"
      ;;
    list_windows)
      printf '{{"id":%s,"ok":true,"result":[{{"app":"Notes","id":7}}]}}\n' "$id"
      ;;
    locked_use_begin)
      (sleep 0.25; printf '{{"id":%s,"ok":true,"result":{{"outcome":"unlocked"}}}}\n' "$id") &
      ;;
    locked_use_end)
      printf '{{"id":%s,"ok":true,"result":{{"outcome":"relocked"}}}}\n' "$id"
      ;;
    *)
      printf '{{"id":%s,"ok":false,"error":"unknown","code":"unknown_action"}}\n' "$id"
      ;;
  esac
done
"#,
            args_log = args_log.display(),
            hello_count = hello_count.display(),
            hello_json = hello_json,
        );
        let bin = write_stub_script(dir.path(), "helper.sh", &script);
        let driver = Arc::new(HelperComputerUseDriver::with_timeouts(
            &bin,
            &state_dir,
            Duration::from_secs(5),
            Duration::from_secs(5),
        ));

        // Concurrent initial requests coalesce onto a single hello handshake.
        let d1 = Arc::clone(&driver);
        let d2 = Arc::clone(&driver);
        let t1 = thread::spawn(move || d1.describe_status());
        let t2 = thread::spawn(move || d2.list_windows());
        assert_eq!(t1.join().unwrap().unwrap().backend, "helper");
        assert_eq!(t2.join().unwrap().unwrap()[0]["app"], "Notes");
        assert_eq!(fs::read_to_string(&hello_count).unwrap().lines().count(), 1);
        let recorded_args = fs::read_to_string(&args_log).unwrap();
        assert!(recorded_args.contains("--state-dir"));
        assert!(recorded_args.contains(&state_dir.display().to_string()));

        // `locked_use_end` completes immediately even while `locked_use_begin` is blocked.
        let d_begin = Arc::clone(&driver);
        let begin_handle = thread::spawn(move || {
            d_begin.locked_use_begin(&ComputerUseLockedUseBeginInput {
                thread_id: "thread-1".to_owned(),
                overlay_title: "Title".to_owned(),
                overlay_subtitle: "Subtitle".to_owned(),
                dim_display: Some(false),
            })
        });
        thread::sleep(Duration::from_millis(40));
        let end_start = Instant::now();
        let end_res = driver
            .locked_use_end(&ComputerUseLockedUseEndInput {
                reason: "host_request".to_owned(),
            })
            .unwrap();
        assert_eq!(end_res.outcome, "relocked");
        assert!(
            end_start.elapsed() < Duration::from_millis(200),
            "locked_use_end blocked behind locked_use_begin: {:?}",
            end_start.elapsed()
        );

        let begin_res = begin_handle.join().unwrap().unwrap();
        assert_eq!(begin_res.outcome, "unlocked");

        driver.close();
    }

    #[cfg(unix)]
    #[test]
    fn helper_driver_reports_protocol_mismatch_and_timeout_and_dispose() {
        let dir = tempfile::tempdir().unwrap();
        let state_dir = dir.path().join("state");
        fs::create_dir_all(&state_dir).unwrap();

        // 1. Protocol mismatch during hello -> Unavailable("protocol_mismatch")
        let bad_hello = sample_hello(3).to_string();
        let mismatch_script = format!(
            r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  printf '{{"id":%s,"ok":true,"result":{bad_hello}}}\n' "$id"
done
"#
        );
        let mismatch_bin = write_stub_script(dir.path(), "mismatch.sh", &mismatch_script);
        let mismatch_driver = HelperComputerUseDriver::with_timeouts(
            &mismatch_bin,
            &state_dir,
            Duration::from_secs(2),
            Duration::from_secs(2),
        );
        let err = mismatch_driver.describe_status().unwrap_err();
        assert!(matches!(
            err,
            ComputerUseDriverError::Unavailable { ref code, .. } if code == "protocol_mismatch"
        ));
        mismatch_driver.close();

        // 2. Timeout tears down child and wakes caller; dispose wakes blocked request with Cancelled.
        let good_hello = sample_hello(4).to_string();
        let hang_script = format!(
            r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"action":"hello"'*)
      printf '{{"id":1,"ok":true,"result":{good_hello}}}\n'
      ;;
    *)
      sleep 5
      ;;
  esac
done
"#
        );
        let hang_bin = write_stub_script(dir.path(), "hang.sh", &hang_script);
        let hang_driver = Arc::new(HelperComputerUseDriver::with_timeouts(
            &hang_bin,
            &state_dir,
            Duration::from_millis(400),
            Duration::from_millis(400),
        ));
        assert_eq!(hang_driver.describe_status().unwrap().backend, "helper");
        let timeout_err = hang_driver.list_windows().unwrap_err();
        assert_eq!(timeout_err.wire_code(), Some("timeout"));

        // Now test dispose() interrupting a longer wait immediately with Cancelled.
        let long_driver = Arc::new(HelperComputerUseDriver::with_timeouts(
            &hang_bin,
            &state_dir,
            Duration::from_secs(10),
            Duration::from_secs(10),
        ));
        assert_eq!(long_driver.describe_status().unwrap().backend, "helper");
        let d_clone = Arc::clone(&long_driver);
        let cancel_handle = thread::spawn(move || d_clone.list_windows());
        thread::sleep(Duration::from_millis(40));
        let dispose_start = Instant::now();
        long_driver.dispose();
        let cancel_res = cancel_handle.join().unwrap();
        assert_eq!(cancel_res, Err(ComputerUseDriverError::Cancelled));
        assert!(dispose_start.elapsed() < Duration::from_millis(500));
        long_driver.close();
    }

    #[cfg(unix)]
    #[test]
    fn helper_driver_enforces_stdout_buffer_cap_and_captures_stderr_on_exit() {
        let dir = tempfile::tempdir().unwrap();
        let state_dir = dir.path().join("state");
        fs::create_dir_all(&state_dir).unwrap();

        let overflow_script = r#"#!/bin/sh
printf '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
sleep 2
"#;
        let overflow_bin = write_stub_script(dir.path(), "overflow.sh", overflow_script);
        let overflow_driver = HelperComputerUseDriver::build(
            overflow_bin,
            state_dir.clone(),
            Duration::from_secs(2),
            Duration::from_secs(2),
            32,
        );
        let err = overflow_driver.describe_status().unwrap_err();
        assert!(
            matches!(
                err,
                ComputerUseDriverError::Unavailable { ref message, .. }
                    if message.contains("buffer limit")
            ),
            "unexpected overflow error: {err:?}"
        );
        overflow_driver.close();

        let crash_script = r#"#!/bin/sh
echo "fatal startup failure" >&2
exit 42
"#;
        let crash_bin = write_stub_script(dir.path(), "crash.sh", crash_script);
        let crash_driver = HelperComputerUseDriver::with_timeouts(
            &crash_bin,
            &state_dir,
            Duration::from_secs(2),
            Duration::from_secs(2),
        );
        let crash_err = crash_driver.describe_status().unwrap_err();
        let msg = crash_err.to_string();
        assert!(msg.contains("code=42"), "unexpected msg: {msg}");
        assert!(
            msg.contains("fatal startup failure"),
            "unexpected msg: {msg}"
        );
        crash_driver.close();
    }

    #[cfg(unix)]
    #[test]
    fn helper_driver_deserializes_locked_use_status_with_numeric_at_ms() {
        let dir = tempfile::tempdir().unwrap();
        let state_dir = dir.path().join("state");
        fs::create_dir_all(&state_dir).unwrap();
        let script = r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"action":"hello"'*)
      printf '{"id":%s,"ok":true,"result":{"protocolVersion":4,"helperVersion":"1.0.0","platform":"darwin","arch":"arm64","displayServer":null,"capabilities":{},"permissions":{},"notes":[],"lockedUse":{"supported":true,"signed":true,"paused":false,"active":false}}}\n' "$id"
      ;;
    *'"action":"locked_use_status"'*)
      printf '{"id":%s,"ok":true,"result":{"supported":true,"signed":true,"paused":false,"active":false,"screenLocked":true,"lastEnd":{"reason":"idle","atMs":1730721600000}}}\n' "$id"
      ;;
  esac
done
"#;
        let bin = write_stub_script(dir.path(), "locked-status.sh", script);
        let driver = HelperComputerUseDriver::with_timeouts(
            bin,
            state_dir,
            Duration::from_secs(2),
            Duration::from_secs(2),
        );
        let status = driver.locked_use_status().expect("locked_use_status");
        assert!(status.screen_locked);
        assert_eq!(
            status
                .last_end
                .as_ref()
                .map(|e| (e.reason.as_str(), e.at_ms)),
            Some(("idle", 1_730_721_600_000))
        );
        driver.close();
    }

    #[cfg(unix)]
    #[test]
    fn helper_driver_handles_back_to_back_near_limit_replies() {
        const LIMIT: usize = 20 * 1024;
        const REPLY1_WIRE_LEN: usize = LIMIT - 100;
        const REPLY1_OVERHEAD: usize = r#"{"id":2,"ok":true,"result":{"data":""}}"#.len() + 1;
        const REPLY1_PAD_LEN: usize = REPLY1_WIRE_LEN - REPLY1_OVERHEAD;
        // Larger trailing reply widens the chance both arrive together over a real pipe;
        // the ChunkedReader unit test guarantees the single-read condition deterministically.
        const REPLY2_PAD_LEN: usize = 2048;

        let dir = tempfile::tempdir().unwrap();
        let state_dir = dir.path().join("state");
        fs::create_dir_all(&state_dir).unwrap();
        let pad1 = dir.path().join("pad1.txt");
        let pad2 = dir.path().join("pad2.txt");
        let combined = dir.path().join("combined.ndjson");
        fs::write(&pad1, vec![b'a'; REPLY1_PAD_LEN]).unwrap();
        fs::write(&pad2, vec![b'b'; REPLY2_PAD_LEN]).unwrap();

        let hello_json = sample_hello(4).to_string();
        let script = format!(
            r#"#!/bin/sh
pending=""
while IFS= read -r line; do
  rest=${{line#*\"id\":}}
  id=${{rest%%[!0-9]*}}
  case "$line" in
    *'"action":"hello"'*)
      printf '{{"id":%s,"ok":true,"result":{hello_json}}}\n' "$id"
      ;;
    *)
      if [ -z "$pending" ]; then
        pending="$id"
      else
        printf '{{"id":%s,"ok":true,"result":{{"data":"' "$pending" > "{combined}"
        cat "{pad1}" >> "{combined}"
        printf '"}}}}\n{{"id":%s,"ok":true,"result":{{"data":"' "$id" >> "{combined}"
        cat "{pad2}" >> "{combined}"
        printf '"}}}}\n' >> "{combined}"
        cat "{combined}"
        pending=""
      fi
      ;;
  esac
done
"#,
            hello_json = hello_json,
            combined = combined.display(),
            pad1 = pad1.display(),
            pad2 = pad2.display(),
        );
        let bin = write_stub_script(dir.path(), "back-to-back.sh", &script);
        let driver = Arc::new(HelperComputerUseDriver::build(
            bin,
            state_dir,
            Duration::from_secs(5),
            Duration::from_secs(5),
            LIMIT,
        ));
        assert_eq!(driver.describe_status().unwrap().backend, "helper");

        let d1 = Arc::clone(&driver);
        let d2 = Arc::clone(&driver);
        let t1 = thread::spawn(move || d1.list_apps(&json!({})));
        let t2 = thread::spawn(move || d2.list_windows());
        let r1 = t1.join().unwrap().expect("first near-limit reply");
        let r2 = t2.join().unwrap().expect("second back-to-back reply");
        let mut lengths = [
            r1["data"].as_str().unwrap().len(),
            r2["data"].as_str().unwrap().len(),
        ];
        lengths.sort_unstable();
        assert_eq!(lengths, [REPLY2_PAD_LEN, REPLY1_PAD_LEN]);
        driver.close();
    }

    struct ChunkedReader {
        chunks: std::collections::VecDeque<Result<Vec<u8>, std::io::ErrorKind>>,
    }

    impl ChunkedReader {
        fn from_slices(slices: &[&[u8]]) -> Self {
            Self {
                chunks: slices.iter().map(|s| Ok(s.to_vec())).collect(),
            }
        }
    }

    impl Read for ChunkedReader {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let Some(next) = self.chunks.pop_front() else {
                return Ok(0);
            };
            match next {
                Err(kind) => Err(std::io::Error::from(kind)),
                Ok(bytes) => {
                    let count = bytes.len().min(buf.len());
                    buf[..count].copy_from_slice(&bytes[..count]);
                    if count < bytes.len() {
                        self.chunks.push_front(Ok(bytes[count..].to_vec()));
                    }
                    Ok(count)
                }
            }
        }
    }

    fn run_reader(reader: impl Read, limit: usize) -> (StdoutReadOutcome, Vec<String>) {
        let mut received = Vec::new();
        let outcome = read_stdout_lines(reader, limit, |line| received.push(line.to_owned()));
        (outcome, received)
    }

    #[cfg(unix)]
    fn write_payload_stub_script(
        dir: &Path,
        name: &str,
        payload_path: &Path,
        tail_command: &str,
    ) -> PathBuf {
        let hello_json = sample_hello(4).to_string();
        let script = format!(
            r#"#!/bin/sh
while IFS= read -r line; do
  rest=${{line#*\"id\":}}
  id=${{rest%%[!0-9]*}}
  case "$line" in
    *'"action":"hello"'*)
      printf '{{"id":%s,"ok":true,"result":{hello_json}}}\n' "$id"
      ;;
    *)
      printf '{{"id":%s,"ok":true,"result":{{"data":"' "$id"
      cat "{payload}"
      printf '"}}}}\n'
      {tail_command}
      ;;
  esac
done
"#,
            payload = payload_path.display(),
        );
        write_stub_script(dir, name, &script)
    }

    #[test]
    fn read_stdout_lines_handles_back_to_back_near_limit_replies_in_same_read() {
        const LIMIT: usize = 20 * 1024;
        // Reply 1 is within 8 KiB of the limit; reply 2 arrives in the same read so total > LIMIT.
        let line1 = "a".repeat(LIMIT - 100);
        let line2 = "b".repeat(400);
        let combined = format!("{line1}\n{line2}\n");
        assert!(combined.len() > LIMIT);

        let (outcome, received) =
            run_reader(ChunkedReader::from_slices(&[combined.as_bytes()]), LIMIT);
        assert_eq!(outcome, StdoutReadOutcome::EofOrError);
        assert_eq!(received, vec![line1, line2]);

        // Two exact-cap lines (including terminating '\n') arriving in a single chunk both succeed.
        const SMALL_LIMIT: usize = 16;
        let exact1 = "x".repeat(SMALL_LIMIT - 1);
        let exact2 = "y".repeat(SMALL_LIMIT - 1);
        let exact_combined = format!("{exact1}\n{exact2}\n");
        let (exact_outcome, exact_received) = run_reader(
            ChunkedReader::from_slices(&[exact_combined.as_bytes()]),
            SMALL_LIMIT,
        );
        assert_eq!(exact_outcome, StdoutReadOutcome::EofOrError);
        assert_eq!(exact_received, vec![exact1, exact2]);
    }

    #[test]
    fn read_stdout_lines_avoids_overshoot_allocation_at_power_of_two_limit() {
        const LIMIT: usize = 256 * 1024;
        let reply1_body = vec![b'a'; LIMIT - 1];
        let mut boundary_chunk = Vec::with_capacity(1 + 65_535);
        boundary_chunk.push(b'\n');
        boundary_chunk.extend(std::iter::repeat_n(b'b', 65_535));

        // Complete reply 2 fits in the same 64 KiB read: buffer shrinks after reply 1 and reply 2 stays zero-copy.
        let mut complete_boundary = Vec::with_capacity(STDOUT_READ_CHUNK_BYTES);
        complete_boundary.push(b'\n');
        complete_boundary.extend(std::iter::repeat_n(b'b', STDOUT_READ_CHUNK_BYTES - 2));
        complete_boundary.push(b'\n');
        let mut chunks: std::collections::VecDeque<_> = reply1_body
            .chunks(64 * 1024)
            .map(|c| Ok(c.to_vec()))
            .collect();
        chunks.push_back(Ok(complete_boundary));
        let mut received = Vec::new();
        let mut buffer = Vec::new();
        assert_eq!(
            read_stdout_lines_with_buffer(ChunkedReader { chunks }, LIMIT, &mut buffer, |line| {
                received.push(line.to_owned())
            }),
            StdoutReadOutcome::EofOrError
        );
        assert_eq!(received.len(), 2);
        assert_eq!(received[0].len(), LIMIT - 1);
        assert_eq!(received[1].len(), STDOUT_READ_CHUNK_BYTES - 2);
        assert!(buffer.capacity() <= STDOUT_BUFFER_SHRINK_TARGET_BYTES);

        // Incomplete reply 2 in the same chunk: buffer shrinks before trailing bytes and stays <= LIMIT.
        let mut trail_chunks: std::collections::VecDeque<_> = reply1_body
            .chunks(64 * 1024)
            .map(|c| Ok(c.to_vec()))
            .collect();
        trail_chunks.push_back(Ok(boundary_chunk));
        let mut trail_received = Vec::new();
        let mut trail_buffer = Vec::new();
        assert_eq!(
            read_stdout_lines_with_buffer(
                ChunkedReader {
                    chunks: trail_chunks
                },
                LIMIT,
                &mut trail_buffer,
                |line| trail_received.push(line.to_owned()),
            ),
            StdoutReadOutcome::EofOrError
        );
        assert_eq!(trail_received.len(), 1);
        assert_eq!(trail_received[0].len(), LIMIT - 1);
        assert!(trail_buffer.capacity() <= LIMIT);

        // Overflow by 1 byte past LIMIT returns BufferOverflow without doubling capacity past LIMIT.
        let mut over_chunks: std::collections::VecDeque<_> = vec![b'c'; LIMIT]
            .chunks(64 * 1024)
            .map(|c| Ok(c.to_vec()))
            .collect();
        over_chunks.push_back(Ok(vec![b'x']));
        let mut over_buffer = Vec::new();
        assert_eq!(
            read_stdout_lines_with_buffer(
                ChunkedReader {
                    chunks: over_chunks
                },
                LIMIT,
                &mut over_buffer,
                |_| {},
            ),
            StdoutReadOutcome::BufferOverflow
        );
        assert!(over_buffer.capacity() <= LIMIT);
    }

    #[test]
    fn read_stdout_lines_enforces_per_line_limit_for_terminated_and_unterminated_lines() {
        const LIMIT: usize = 16;
        let exact = "e".repeat(LIMIT - 1);
        let exact_wire = format!("{exact}\n");
        let over_wire = format!("{}\n", "o".repeat(LIMIT));
        let unterminated = "u".repeat(LIMIT + 1);
        let valid_then_over = format!("ok\n{}\nlater\n", "z".repeat(LIMIT));
        let valid_then_unterminated = format!("ok\n{}", "q".repeat(LIMIT + 1));

        struct LimitCase<'a> {
            label: &'a str,
            slices: &'a [&'a [u8]],
            outcome: StdoutReadOutcome,
            lines: &'a [&'a str],
        }
        let cases = [
            LimitCase {
                label: "exact single chunk",
                slices: &[exact_wire.as_bytes()],
                outcome: StdoutReadOutcome::EofOrError,
                lines: &[exact.as_str()],
            },
            LimitCase {
                label: "exact split across chunks",
                slices: &[
                    &exact_wire.as_bytes()[..LIMIT - 1],
                    &exact_wire.as_bytes()[LIMIT - 1..],
                ],
                outcome: StdoutReadOutcome::EofOrError,
                lines: &[exact.as_str()],
            },
            LimitCase {
                label: "over terminated single chunk",
                slices: &[over_wire.as_bytes()],
                outcome: StdoutReadOutcome::BufferOverflow,
                lines: &[],
            },
            LimitCase {
                label: "over terminated split across chunks",
                slices: &[
                    &over_wire.as_bytes()[..LIMIT],
                    &over_wire.as_bytes()[LIMIT..],
                ],
                outcome: StdoutReadOutcome::BufferOverflow,
                lines: &[],
            },
            LimitCase {
                label: "over unterminated",
                slices: &[unterminated.as_bytes()],
                outcome: StdoutReadOutcome::BufferOverflow,
                lines: &[],
            },
            LimitCase {
                label: "valid then over terminated",
                slices: &[valid_then_over.as_bytes()],
                outcome: StdoutReadOutcome::BufferOverflow,
                lines: &["ok"],
            },
            LimitCase {
                label: "valid then over unterminated",
                slices: &[valid_then_unterminated.as_bytes()],
                outcome: StdoutReadOutcome::BufferOverflow,
                lines: &["ok"],
            },
        ];

        for case in cases {
            let (outcome, received) = run_reader(ChunkedReader::from_slices(case.slices), LIMIT);
            assert_eq!(outcome, case.outcome, "case: {}", case.label);
            assert_eq!(received, case.lines, "case: {}", case.label);
        }
    }

    #[test]
    fn read_stdout_lines_handles_multi_chunk_large_reply_crlf_empty_lines_split_utf8_and_shrink() {
        let large = "L".repeat(256 * 1024);
        let mut chunks = std::collections::VecDeque::new();
        for piece in large.as_bytes().chunks(32 * 1024) {
            chunks.push_back(Ok(piece.to_vec()));
        }
        chunks.push_back(Err(std::io::ErrorKind::Interrupted));
        chunks.push_back(Ok(b"\r\n\n   \r\n".to_vec()));

        // Split multi-byte UTF-8 sequences ("🌊" = 4 bytes, "日本語" = 9 bytes) mid-codepoint.
        let utf8_line = "🌊日本語";
        let utf8_bytes = utf8_line.as_bytes();
        chunks.push_back(Ok(utf8_bytes[..2].to_vec()));
        chunks.push_back(Ok(utf8_bytes[2..7].to_vec()));
        chunks.push_back(Ok(utf8_bytes[7..].to_vec()));
        chunks.push_back(Ok(b"\n".to_vec()));

        let mut received = Vec::new();
        let mut buffer = Vec::new();
        let outcome = read_stdout_lines_with_buffer(
            ChunkedReader { chunks },
            MAX_STDOUT_BUFFER_BYTES,
            &mut buffer,
            |line| received.push(line.to_owned()),
        );
        assert_eq!(outcome, StdoutReadOutcome::EofOrError);
        assert_eq!(received.len(), 2);
        assert_eq!(received[0], large);
        assert_eq!(received[1], utf8_line);
        assert!(
            buffer.capacity() <= STDOUT_BUFFER_SHRINK_TARGET_BYTES,
            "expected post-drain shrink, got capacity={}",
            buffer.capacity()
        );
    }

    #[cfg(unix)]
    #[test]
    fn helper_driver_rejects_oversized_terminated_line_with_buffer_overflow() {
        const LIMIT: usize = 1024;
        let dir = tempfile::tempdir().unwrap();
        let state_dir = dir.path().join("state");
        fs::create_dir_all(&state_dir).unwrap();
        let pad = dir.path().join("over.txt");
        fs::write(&pad, vec![b'x'; LIMIT]).unwrap();
        assert!(sample_hello(4).to_string().len() + 64 < LIMIT);

        // `exec` replaces the shell so killing the direct child closes stderr immediately.
        let bin = write_payload_stub_script(dir.path(), "over-terminated.sh", &pad, "exec sleep 2");
        let driver = HelperComputerUseDriver::build(
            bin,
            state_dir,
            Duration::from_secs(5),
            Duration::from_secs(5),
            LIMIT,
        );
        assert_eq!(driver.describe_status().unwrap().backend, "helper");

        let err = driver.list_apps(&json!({})).unwrap_err();
        assert_eq!(err.wire_code(), Some("buffer_overflow"));
        assert!(
            err.to_string().contains("buffer limit"),
            "unexpected overflow error: {err:?}"
        );
        driver.close();
    }

    #[cfg(unix)]
    #[test]
    fn helper_driver_handles_multi_chunk_large_reply() {
        const PAYLOAD_LEN: usize = 256 * 1024;
        let dir = tempfile::tempdir().unwrap();
        let state_dir = dir.path().join("state");
        fs::create_dir_all(&state_dir).unwrap();
        let pad = dir.path().join("large.txt");
        fs::write(&pad, vec![b'x'; PAYLOAD_LEN]).unwrap();

        let bin = write_payload_stub_script(dir.path(), "large.sh", &pad, "");
        let driver = HelperComputerUseDriver::with_timeouts(
            bin,
            state_dir,
            Duration::from_secs(10),
            Duration::from_secs(10),
        );
        assert_eq!(driver.describe_status().unwrap().backend, "helper");

        let res = driver.list_apps(&json!({})).unwrap();
        let data = res["data"].as_str().unwrap();
        assert_eq!(data.len(), PAYLOAD_LEN);
        assert!(data.bytes().all(|b| b == b'x'));
        driver.close();
    }
}
