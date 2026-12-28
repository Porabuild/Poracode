use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::CommandSpec;
use super::env;

pub const MAX_INPUT_BYTES: usize = 1024 * 1024;
pub const MAX_FORGE_HTTP_INPUT_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_OUTPUT_BYTES: usize = 50 * 1024 * 1024;
pub const MAX_FORGE_HTTP_OUTPUT_BYTES: usize = 68 * 1024 * 1024;
pub const MAX_ENV_OUTPUT_BYTES: usize = 2 * 1024 * 1024;
const POLL_INTERVAL: Duration = Duration::from_millis(10);
const POST_EXIT_DRAIN: Duration = Duration::from_millis(100);

#[derive(Debug)]
pub struct ProcessResult {
    pub ok: bool,
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub signal: Option<&'static str>,
    pub error: Option<String>,
    pub timed_out: bool,
}

impl ProcessResult {
    pub fn to_json(&self) -> Value {
        let mut result = json!({
            "ok": self.ok,
            "stdout": self.stdout,
            "stderr": self.stderr,
            "exitCode": self.exit_code,
        });
        let Some(object) = result.as_object_mut() else {
            return result;
        };
        if let Some(signal) = self.signal {
            object.insert("signal".into(), Value::String(signal.into()));
        }
        if let Some(error) = &self.error {
            object.insert("error".into(), Value::String(error.clone()));
        }
        if self.timed_out {
            object.insert("timedOut".into(), Value::Bool(true));
        }
        result
    }
}

pub fn run(spec: CommandSpec, cancelled: &AtomicBool) -> ProcessResult {
    run_limited(spec, cancelled, None)
}

pub fn run_limited(
    spec: CommandSpec,
    cancelled: &AtomicBool,
    budget: Option<Arc<AtomicUsize>>,
) -> ProcessResult {
    let base = match env::for_command(&spec, cancelled) {
        Ok(base) => base,
        Err(error) => return failed(error),
    };
    let max_stdout_bytes = spec.max_output_bytes;
    run_with_env_limits(
        spec,
        cancelled,
        &base,
        max_stdout_bytes,
        MAX_OUTPUT_BYTES,
        budget,
    )
}

pub fn run_with_env(
    spec: CommandSpec,
    cancelled: &AtomicBool,
    base: &BTreeMap<String, String>,
    max_output_bytes: usize,
    budget: Option<Arc<AtomicUsize>>,
) -> ProcessResult {
    run_with_env_limits(
        spec,
        cancelled,
        base,
        max_output_bytes,
        max_output_bytes,
        budget,
    )
}

fn run_with_env_limits(
    spec: CommandSpec,
    cancelled: &AtomicBool,
    base: &BTreeMap<String, String>,
    max_stdout_bytes: usize,
    max_stderr_bytes: usize,
    budget: Option<Arc<AtomicUsize>>,
) -> ProcessResult {
    if cancelled.load(Ordering::Acquire) {
        return failed("WSL command cancelled".into());
    }

    let mut command = Command::new(&spec.binary);
    command
        .args(&spec.args)
        .current_dir(&spec.cwd)
        .env_clear()
        .envs(base)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (key, value) in &spec.env {
        if let Some(value) = value.as_str() {
            command.env(key, value);
        }
    }
    // A dedicated session gives this command a private process group. Every
    // timeout, cancellation, output overflow, and normal leader exit kills
    // remaining group members before the leader is reaped.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() == -1 {
                Err(io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }

    let (mut child, _leader) = match crate::command_server::custody::spawn(&mut command) {
        Ok(child) => child,
        Err(error) => return failed(error.to_string()),
    };
    let pid = child.id();
    let stdout = match child.stdout.take() {
        Some(stdout) => stdout,
        None => {
            kill_group(pid);
            let _ = child.wait();
            return failed("command stdout pipe unavailable".into());
        }
    };
    let stderr = match child.stderr.take() {
        Some(stderr) => stderr,
        None => {
            kill_group(pid);
            let _ = child.wait();
            return failed("command stderr pipe unavailable".into());
        }
    };
    let io_stop = Arc::new(AtomicBool::new(false));
    if set_nonblocking(stdout.as_raw_fd()).is_err() || set_nonblocking(stderr.as_raw_fd()).is_err()
    {
        kill_group(pid);
        let _ = child.wait();
        return failed("could not configure bounded command output pipes".into());
    }
    let stdin = child.stdin.take();
    let input = spec.input.unwrap_or_default().into_bytes();
    let input_stop = io_stop.clone();
    let input_writer = thread::spawn(move || {
        if let Some(mut pipe) = stdin
            && set_nonblocking(pipe.as_raw_fd()).is_ok()
        {
            write_input(&mut pipe, &input, &input_stop);
        }
    });

    let stdout_overflow = Arc::new(AtomicBool::new(false));
    let stderr_overflow = Arc::new(AtomicBool::new(false));
    let stdout_reader = spawn_reader(
        stdout,
        max_stdout_bytes,
        budget.clone(),
        stdout_overflow.clone(),
        io_stop.clone(),
    );
    let stderr_reader = spawn_reader(
        stderr,
        max_stderr_bytes,
        budget,
        stderr_overflow.clone(),
        io_stop.clone(),
    );

    let started = Instant::now();
    let timeout = Duration::from_millis(spec.timeout_ms);
    let mut timed_out = false;
    let mut cancelled_command = false;
    let mut overflowed = false;
    let status = loop {
        if cancelled.load(Ordering::Acquire) {
            cancelled_command = true;
            kill_group(pid);
            break wait_child(&mut child);
        }
        if stdout_overflow.load(Ordering::Acquire) || stderr_overflow.load(Ordering::Acquire) {
            overflowed = true;
            kill_group(pid);
            break wait_child(&mut child);
        }
        if started.elapsed() >= timeout {
            timed_out = true;
            kill_group(pid);
            break wait_child(&mut child);
        }
        match observe_exit(pid) {
            Ok(true) => {
                // Keep the leader as a zombie until after signalling its group,
                // preventing its numeric pid from being reused in this window.
                kill_group(pid);
                break wait_child(&mut child);
            }
            Ok(false) => thread::sleep(POLL_INTERVAL),
            Err(error) => {
                kill_group(pid);
                let _ = wait_child(&mut child);
                io_stop.store(true, Ordering::Release);
                let _ = input_writer.join();
                let _ = stdout_reader.join();
                let _ = stderr_reader.join();
                return failed(format!("failed to observe command exit: {error}"));
            }
        }
    };

    let drain_deadline = Instant::now() + POST_EXIT_DRAIN;
    while (!stdout_reader.is_finished() || !stderr_reader.is_finished())
        && Instant::now() < drain_deadline
    {
        thread::sleep(POLL_INTERVAL);
    }
    io_stop.store(true, Ordering::Release);
    let _ = input_writer.join();
    let stdout = join_reader(stdout_reader);
    let stderr = join_reader(stderr_reader);
    let exit_code = status.code().unwrap_or(1);
    let signal = exit_signal(status);
    let overflow = stdout.overflow || stderr.overflow || overflowed;
    let error = if cancelled_command {
        Some("WSL command cancelled".into())
    } else if timed_out {
        Some(format!("Command timed out after {} ms", spec.timeout_ms))
    } else if overflow {
        Some("maxBuffer exceeded".into())
    } else if exit_code != 0 {
        Some(format!("Command failed with exit code {exit_code}"))
    } else {
        None
    };
    ProcessResult {
        ok: error.is_none(),
        stdout: String::from_utf8_lossy(&stdout.bytes).into_owned(),
        stderr: String::from_utf8_lossy(&stderr.bytes).into_owned(),
        exit_code,
        signal,
        error,
        timed_out,
    }
}

struct Captured {
    bytes: Vec<u8>,
    overflow: bool,
}

fn spawn_reader<R: Read + Send + 'static>(
    mut reader: R,
    max_bytes: usize,
    budget: Option<Arc<AtomicUsize>>,
    overflow: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
) -> thread::JoinHandle<Captured> {
    thread::spawn(move || {
        let mut bytes = Vec::new();
        let mut buffer = [0_u8; 32 * 1024];
        let mut exceeded = false;
        loop {
            if stop.load(Ordering::Acquire) {
                break;
            }
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => {
                    let remaining = max_bytes.saturating_sub(bytes.len());
                    let mut retained = remaining.min(count);
                    if let Some(budget) = &budget {
                        let available = budget
                            .try_update(Ordering::Relaxed, Ordering::Relaxed, |n| {
                                Some(n.saturating_sub(retained))
                            })
                            .unwrap_or_default();
                        retained = retained.min(available);
                    }
                    bytes.extend_from_slice(&buffer[..retained]);
                    if retained < count {
                        exceeded = true;
                        overflow.store(true, Ordering::Release);
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    thread::sleep(POLL_INTERVAL);
                }
                Err(_) => break,
            }
        }
        Captured {
            bytes,
            overflow: exceeded,
        }
    })
}

fn join_reader(reader: thread::JoinHandle<Captured>) -> Captured {
    match reader.join() {
        Ok(captured) => captured,
        Err(_) => Captured {
            bytes: Vec::new(),
            overflow: true,
        },
    }
}

fn set_nonblocking(fd: i32) -> io::Result<()> {
    // SAFETY: fcntl only reads/modifies flags on the live pipe descriptor.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the descriptor remains owned by the calling pipe object.
    if unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn write_input(pipe: &mut impl Write, input: &[u8], stop: &AtomicBool) {
    let mut offset = 0;
    while offset < input.len() && !stop.load(Ordering::Acquire) {
        match pipe.write(&input[offset..]) {
            Ok(0) => break,
            Ok(written) => offset += written,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(POLL_INTERVAL);
            }
            Err(_) => break,
        }
    }
}

fn observe_exit(pid: u32) -> io::Result<bool> {
    observe_exit_with(|info| {
        // SAFETY: info is valid storage. WNOWAIT keeps the leader unreaped
        // while we kill its group, so pid cannot be reused.
        unsafe {
            libc::waitid(
                libc::P_PID,
                pid,
                info,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        }
    })
}

fn observe_exit_with(
    mut waitid: impl FnMut(&mut libc::siginfo_t) -> libc::c_int,
) -> io::Result<bool> {
    loop {
        // SAFETY: siginfo_t is plain C data. WSL 1 leaves it untouched while
        // the child still runs, so only a cleared one can tell the two apart.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        if waitid(&mut info) == 0 {
            // SAFETY: si_pid is valid for the SIGCHLD form and for zeroes.
            return Ok(unsafe { info.si_pid() } != 0);
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

fn wait_child(child: &mut std::process::Child) -> ExitStatus {
    loop {
        match child.wait() {
            Ok(status) => return status,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    // ExitStatus is otherwise unconstructible. Linux wait errors are rare and
    // this synthetic status keeps the failure path from panicking.
    ExitStatus::from_raw(1 << 8)
}

fn kill_group(pid: u32) {
    let Ok(pid) = i32::try_from(pid) else {
        return;
    };
    if pid <= 1 || pid == unsafe { libc::getpgrp() } {
        return;
    }
    // SAFETY: the command was started in a dedicated session, so -pid names
    // only its process group. The root remains unreaped until this returns.
    unsafe {
        libc::kill(-pid, libc::SIGKILL);
    }
}

fn exit_signal(status: ExitStatus) -> Option<&'static str> {
    use std::os::unix::process::ExitStatusExt as _;
    match status.signal()? {
        libc::SIGHUP => Some("SIGHUP"),
        libc::SIGINT => Some("SIGINT"),
        libc::SIGQUIT => Some("SIGQUIT"),
        libc::SIGKILL => Some("SIGKILL"),
        libc::SIGTERM => Some("SIGTERM"),
        libc::SIGPIPE => Some("SIGPIPE"),
        _ => Some("SIGUNKNOWN"),
    }
}

fn failed(error: String) -> ProcessResult {
    ProcessResult {
        ok: false,
        stdout: String::new(),
        stderr: String::new(),
        exit_code: 1,
        signal: None,
        error: Some(error),
        timed_out: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Map;
    use std::sync::atomic::AtomicBool;

    #[test]
    fn a_running_child_that_leaves_the_exit_record_untouched_has_not_exited() {
        assert!(matches!(observe_exit_with(|_| 0), Ok(false)));
    }

    fn spec(binary: &str, args: &[&str], timeout_ms: u64) -> CommandSpec {
        CommandSpec {
            binary: binary.into(),
            cwd: "/tmp".into(),
            args: args.iter().map(|arg| (*arg).into()).collect(),
            env: Map::new(),
            login_env: false,
            timeout_ms,
            input: None,
            max_output_bytes: MAX_OUTPUT_BYTES,
        }
    }

    #[test]
    fn executes_without_a_shell_and_closes_stdin() {
        let result = run(
            spec("/usr/bin/printf", &["%s", "$HOME"], 5_000),
            &AtomicBool::new(false),
        );
        assert!(result.ok);
        assert_eq!(result.stdout, "$HOME");
    }

    #[test]
    fn writes_optional_stdin_to_the_child() {
        let mut command = spec("/usr/bin/wc", &["-c"], 5_000);
        command.input = Some("hello\n".into());
        let result = run(command, &AtomicBool::new(false));
        assert!(result.ok);
        assert_eq!(result.stdout.trim(), "6");
    }

    #[test]
    fn uses_the_command_specific_output_limit() {
        let mut command = spec("/usr/bin/head", &["-c", "9", "/dev/zero"], 5_000);
        command.max_output_bytes = 8;
        let result = run(command, &AtomicBool::new(false));
        assert!(!result.ok);
        assert_eq!(result.stdout.len(), 8);
        assert_eq!(result.error.as_deref(), Some("maxBuffer exceeded"));
    }

    #[test]
    fn reports_deadline_and_terminates_the_process_group() {
        let result = run(spec("/bin/sleep", &["5"], 1_000), &AtomicBool::new(false));
        assert!(!result.ok);
        assert!(result.timed_out);
        assert_eq!(result.signal, Some("SIGKILL"));
    }

    #[test]
    fn reports_nonzero_exit_and_captured_output() {
        let result = run(
            spec(
                "/bin/sh",
                &["-c", "printf out; printf err >&2; exit 3"],
                5_000,
            ),
            &AtomicBool::new(false),
        );
        assert!(!result.ok);
        assert_eq!(result.exit_code, 3);
        assert_eq!(result.stdout, "out");
        assert_eq!(result.stderr, "err");
    }

    #[test]
    fn returns_a_spawn_error_as_a_process_result() {
        let result = run(
            spec("/missing/poracode-test-command", &[], 1_000),
            &AtomicBool::new(false),
        );
        assert!(!result.ok);
        assert!(result.error.is_some());
        assert_eq!(result.exit_code, 1);
    }
}
