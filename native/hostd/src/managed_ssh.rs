//! Native SSH trust, runtime provisioning and bounded remote script execution.
//!
//! The SSH utility talks to this process over JSONL. All executable names and
//! arguments are passed as argv, never through a shell. SSH authentication and
//! remote execution remain OpenSSH's responsibility.

mod bundle;
pub(crate) mod custody;
mod environment;
mod remote_cli;

pub(crate) use environment::EnvironmentConnectError;
pub use environment::{ManagedSshService, serve_environment};
pub use remote_cli::{
    run_host_stop, run_host_stop_generation, run_ssh_owner_status, run_ssh_pair, run_ssh_pick_port,
    run_ssh_probe, run_upgrade_control,
};

use aws_lc_rs::digest::{SHA256, digest};
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use serde_json::{Value, json};
use std::{
    fs,
    io::{self, BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

pub(super) const MAX_REQUEST: usize = 1024 * 1024;
pub(super) const MAX_OUTPUT: usize = 256 * 1024;
#[cfg(unix)]
const PROCESS_TERMINATE_GRACE: Duration = Duration::from_millis(250);
#[cfg(windows)]
const PROCESS_TREE_KILL_TIMEOUT: Duration = Duration::from_secs(1);

static TERMINATION_REQUESTED: AtomicBool = AtomicBool::new(false);

pub(super) struct Cancellation<'a>(pub(super) &'a AtomicBool);

impl<'a> Cancellation<'a> {
    pub(super) fn live() -> Cancellation<'static> {
        Cancellation(&TERMINATION_REQUESTED)
    }

    pub(super) fn with_flag(flag: &'a AtomicBool) -> Self {
        Self(flag)
    }

    pub(super) fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::Relaxed) || TERMINATION_REQUESTED.load(Ordering::Relaxed)
    }

    pub(super) fn check(&self) -> Result<(), String> {
        if self.is_cancelled() {
            Err("SSH operation was cancelled.".into())
        } else {
            Ok(())
        }
    }
}

#[cfg(unix)]
extern "C" fn request_termination(_signal: libc::c_int) {
    TERMINATION_REQUESTED.store(true, Ordering::Relaxed);
}

pub(super) fn install_termination_handlers() {
    #[cfg(unix)]
    {
        TERMINATION_REQUESTED.store(false, Ordering::Relaxed);
        // Signal handlers only set an atomic flag. The command loop owns all
        // cleanup and reaping work outside the async-signal context.
        unsafe {
            libc::signal(
                libc::SIGTERM,
                request_termination as *const () as libc::sighandler_t,
            );
            libc::signal(
                libc::SIGINT,
                request_termination as *const () as libc::sighandler_t,
            );
        }
    }
}

fn field<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value[key].as_str().ok_or_else(|| format!("Missing {key}."))
}

fn command_result(
    command: &str,
    args: &[String],
    timeout_ms: u64,
    cancellation: &Cancellation<'_>,
) -> Result<String, String> {
    command_result_with_input(command, args, timeout_ms, None, cancellation)
}

fn command_result_with_input(
    command: &str,
    args: &[String],
    timeout_ms: u64,
    input: Option<String>,
    cancellation: &Cancellation<'_>,
) -> Result<String, String> {
    command_result_with_input_mode(command, args, timeout_ms, input, cancellation, false)
}

fn script_command_result(
    command: &str,
    args: &[String],
    timeout_ms: u64,
    input: String,
    cancellation: &Cancellation<'_>,
) -> Result<String, String> {
    command_result_with_input_mode(command, args, timeout_ms, Some(input), cancellation, true)
}

pub(super) struct SshWorker<T> {
    handle: std::thread::JoinHandle<T>,
    completed: std::sync::mpsc::Receiver<()>,
}

impl<T> SshWorker<T> {
    pub(super) fn is_finished(&self) -> bool {
        self.handle.is_finished()
    }
}

fn signal_completion<T>(
    work: impl FnOnce() -> T + Send + 'static,
) -> (impl FnOnce() -> T + Send, std::sync::mpsc::Receiver<()>) {
    let (sender, completed) = std::sync::mpsc::channel();
    let work = move || {
        // Dropping the sender also signals completion when work panics.
        let _completion = sender;
        work()
    };
    (work, completed)
}

pub(super) fn spawn_signaled<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> SshWorker<T> {
    let (work, completed) = signal_completion(work);
    SshWorker {
        handle: std::thread::spawn(work),
        completed,
    }
}

pub(super) fn spawn_signaled_with<T: Send + 'static>(
    builder: std::thread::Builder,
    work: impl FnOnce() -> T + Send + 'static,
) -> io::Result<SshWorker<T>> {
    let (work, completed) = signal_completion(work);
    Ok(SshWorker {
        handle: builder.spawn(work)?,
        completed,
    })
}

pub(super) fn join_timeout<T>(worker: SshWorker<T>, timeout: Duration) -> Result<T, String> {
    match worker.completed.recv_timeout(timeout) {
        Ok(()) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => worker
            .handle
            .join()
            .map_err(|_| "SSH worker failed.".to_owned()),
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
            Err("SSH worker did not finish during cleanup.".to_owned())
        }
    }
}

pub(super) fn join_bounded<T>(worker: SshWorker<T>) -> Result<T, String> {
    join_timeout(worker, Duration::from_secs(5))
}

fn command_result_with_input_mode(
    command: &str,
    args: &[String],
    timeout_ms: u64,
    input: Option<String>,
    cancellation: &Cancellation,
    keep_output_tail: bool,
) -> Result<String, String> {
    if cancellation.is_cancelled() {
        return Err("SSH operation was cancelled.".into());
    }
    let mut process = Command::new(command);
    process
        .args(args)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_process_tree(&mut process);
    let mut child = process
        .spawn()
        .map_err(|error| format!("Unable to start {command}: {error}"))?;
    let Some(stdout) = child.stdout.take() else {
        terminate_process_tree(&mut child);
        return Err("SSH stdout was not captured.".into());
    };
    let Some(stderr) = child.stderr.take() else {
        terminate_process_tree(&mut child);
        return Err("SSH stderr was not captured.".into());
    };
    let stdout_reader = spawn_signaled(move || {
        if keep_output_tail {
            drain_bounded_tail(stdout)
        } else {
            drain_bounded(stdout)
        }
    });
    let stderr_reader = spawn_signaled(move || {
        if keep_output_tail {
            drain_bounded_tail(stderr)
        } else {
            drain_bounded(stderr)
        }
    });
    let mut stdin_writer = input.map(|input| {
        let mut stdin = child.stdin.take();
        spawn_signaled(move || {
            let Some(mut stdin) = stdin.take() else {
                return Err("SSH stdin was not captured.".to_owned());
            };
            stdin
                .write_all(input.as_bytes())
                .map_err(|error| error.to_string())
        })
    });
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {}
            Err(error) => {
                terminate_process_tree(&mut child);
                let _ = join_bounded(stdout_reader);
                let _ = join_bounded(stderr_reader);
                if let Some(writer) = stdin_writer.take() {
                    let _ = join_bounded(writer);
                }
                return Err(error.to_string());
            }
        }
        if cancellation.is_cancelled() {
            terminate_process_tree(&mut child);
            let _ = join_bounded(stdout_reader);
            let _ = join_bounded(stderr_reader);
            if let Some(writer) = stdin_writer.take() {
                let _ = join_bounded(writer);
            }
            return Err("SSH operation was cancelled.".into());
        }
        if started.elapsed() >= Duration::from_millis(timeout_ms.clamp(1, 3_600_000)) {
            terminate_process_tree(&mut child);
            let _ = join_bounded(stdout_reader);
            let _ = join_bounded(stderr_reader);
            if let Some(writer) = stdin_writer.take() {
                let _ = join_bounded(writer);
            }
            return Err(format!(
                "{command} timed out after {}ms.",
                timeout_ms.clamp(1, 3_600_000)
            ));
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    // scp may have spawned an ssh child that outlived its parent. It shares
    // the operation's process group on Unix; remove any such remainder before
    // joining the pipe readers.
    terminate_exited_process_tree(child.id());
    let (stdout, stdout_overflow) = join_bounded(stdout_reader)??;
    let (stderr, stderr_overflow) = join_bounded(stderr_reader)??;
    let stdin_result = match stdin_writer.take() {
        Some(writer) => join_bounded(writer)?,
        None => Ok(()),
    };
    if !keep_output_tail && (stdout_overflow || stderr_overflow) {
        return Err("SSH command output exceeded its limit.".into());
    }
    if !status.success() {
        let stderr_detail = String::from_utf8_lossy(&stderr).trim().to_owned();
        let stdout_detail = String::from_utf8_lossy(&stdout).trim().to_owned();
        let detail = if keep_output_tail && stderr_detail.is_empty() {
            stdout_detail
        } else {
            stderr_detail
        };
        return Err(if detail.is_empty() {
            if keep_output_tail {
                format!(
                    "{command} exited with code {}.",
                    status
                        .code()
                        .map_or_else(|| "unknown".to_owned(), |code| code.to_string())
                )
            } else {
                format!("{command} exited with {status}.")
            }
        } else {
            detail
        });
    }
    stdin_result?;
    if keep_output_tail {
        Ok(String::from_utf8_lossy(&stdout).into_owned())
    } else {
        String::from_utf8(stdout).map_err(|_| "SSH output was not UTF-8.".into())
    }
}

pub(super) fn configure_process_tree(command: &mut Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
}

pub(super) fn terminate_process_tree(child: &mut std::process::Child) {
    let pid = child.id();
    #[cfg(unix)]
    {
        signal_process_group(pid, libc::SIGTERM);
        std::thread::sleep(PROCESS_TERMINATE_GRACE);
        signal_process_group(pid, libc::SIGKILL);
    }
    #[cfg(windows)]
    kill_windows_process_tree(pid);
    let _ = child.kill();
    let _ = child.wait();
}

fn terminate_exited_process_tree(pid: u32) {
    #[cfg(unix)]
    {
        if process_group_exists(pid) {
            signal_process_group(pid, libc::SIGTERM);
            std::thread::sleep(PROCESS_TERMINATE_GRACE);
            signal_process_group(pid, libc::SIGKILL);
        }
    }
    #[cfg(windows)]
    {
        // OpenSSH scp waits for its child ssh process. This also covers a
        // helper implementation that detached before exiting.
        kill_windows_process_tree(pid);
    }
}

#[cfg(unix)]
fn signal_process_group(pid: u32, signal: libc::c_int) {
    // The child runs in its own process group created by process_group(0).
    let _ = unsafe { libc::kill(-(pid as libc::pid_t), signal) };
}

#[cfg(unix)]
fn process_group_exists(pid: u32) -> bool {
    let status = unsafe { libc::kill(-(pid as libc::pid_t), 0) };
    status == 0 || io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(windows)]
fn kill_windows_process_tree(pid: u32) {
    let root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let mut taskkill = Command::new(root.join(r"System32\taskkill.exe"));
    taskkill
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    configure_process_tree(&mut taskkill);
    let Ok(mut killer) = taskkill.spawn() else {
        return;
    };
    let deadline = Instant::now() + PROCESS_TREE_KILL_TIMEOUT;
    loop {
        match killer.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            _ => {
                let _ = killer.kill();
                let _ = killer.wait();
                return;
            }
        }
    }
}

fn drain_bounded(mut reader: impl Read) -> Result<(Vec<u8>, bool), String> {
    let mut output = Vec::with_capacity(MAX_OUTPUT.min(8192));
    let mut exceeded = false;
    let mut buffer = [0u8; 8192];
    loop {
        let count = reader
            .read(&mut buffer)
            .map_err(|error| error.to_string())?;
        if count == 0 {
            break;
        }
        let remaining = MAX_OUTPUT.saturating_sub(output.len());
        output.extend_from_slice(&buffer[..count.min(remaining)]);
        exceeded |= count > remaining;
    }
    Ok((output, exceeded))
}

pub(super) fn drain_bounded_tail(mut reader: impl Read) -> Result<(Vec<u8>, bool), String> {
    let mut output = Vec::with_capacity(MAX_OUTPUT.min(8192));
    let mut exceeded = false;
    let mut buffer = [0u8; 8192];
    loop {
        let count = reader
            .read(&mut buffer)
            .map_err(|error| error.to_string())?;
        if count == 0 {
            break;
        }
        exceeded |= output.len().saturating_add(count) > MAX_OUTPUT;
        if count >= MAX_OUTPUT {
            output.clear();
            output.extend_from_slice(&buffer[count - MAX_OUTPUT..count]);
        } else {
            output.extend_from_slice(&buffer[..count]);
            let excess = output.len().saturating_sub(MAX_OUTPUT);
            if excess > 0 {
                output.drain(..excess);
            }
        }
    }
    let valid_start = output
        .iter()
        .position(|byte| byte & 0xc0 != 0x80)
        .unwrap_or(output.len());
    if valid_start > 0 {
        output.drain(..valid_start);
    }
    Ok((output, exceeded))
}

fn fingerprint(blob: &str) -> Option<String> {
    if blob.is_empty()
        || !blob
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'/' | b'='))
    {
        return None;
    }
    let key = STANDARD
        .decode(blob)
        .or_else(|_| STANDARD_NO_PAD.decode(blob))
        .ok()?;
    if key.is_empty() {
        return None;
    }
    Some(format!(
        "SHA256:{}",
        STANDARD
            .encode(digest(&SHA256, &key).as_ref())
            .trim_end_matches('=')
    ))
}

fn known_key_type(value: &str) -> bool {
    matches!(
        value,
        "ssh-ed25519"
            | "ecdsa-sha2-nistp256"
            | "ecdsa-sha2-nistp384"
            | "ecdsa-sha2-nistp521"
            | "rsa-sha2-512"
            | "rsa-sha2-256"
            | "ssh-rsa"
            | "ssh-dss"
    )
}

fn preference(value: &str) -> (u8, &str) {
    let order = match value {
        "ssh-ed25519" => 0,
        "ecdsa-sha2-nistp256" => 1,
        "rsa-sha2-512" => 2,
        "rsa-sha2-256" => 3,
        "ssh-rsa" => 4,
        _ => 5,
    };
    (order, value)
}

fn parse_keys(text: &str) -> Result<Vec<Value>, String> {
    if text.len() > MAX_OUTPUT {
        return Err("SSH key data exceeded its limit.".into());
    }
    let mut keys: Vec<Value> = Vec::new();
    for line in text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
    {
        let fields: Vec<_> = line.split_whitespace().collect();
        if fields.len() < 3 || fields[0].starts_with('@') || !known_key_type(fields[1]) {
            continue;
        }
        let Some(fp) = fingerprint(fields[2]) else {
            continue;
        };
        if keys
            .iter()
            .any(|key| key["keyType"] == fields[1] && key["fingerprint"] == fp)
        {
            continue;
        }
        if !fields[1]
            .bytes()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric())
            || !fields[1]
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"@._-".contains(&c))
        {
            continue;
        }
        keys.push(json!({"keyType": fields[1], "keyBlob": fields[2], "fingerprint": fp, "hostField": fields[0]}));
    }
    keys.sort_by(|a, b| {
        preference(a["keyType"].as_str().unwrap_or_default())
            .cmp(&preference(b["keyType"].as_str().unwrap_or_default()))
    });
    Ok(keys)
}

fn parse_target_config(text: &str) -> Option<Value> {
    let mut host = None;
    let mut port = None;
    let mut alias = None;
    for line in text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
    {
        let Some((key, value)) = line.split_once(char::is_whitespace) else {
            continue;
        };
        let value = value.trim().trim_matches('"');
        match key.to_ascii_lowercase().as_str() {
            "hostname" if !value.is_empty() => host = Some(value.to_owned()),
            "hostkeyalias" if !value.is_empty() => alias = Some(value.to_owned()),
            "port" => port = value.parse::<u16>().ok().filter(|port| *port > 0),
            _ => {}
        }
    }
    let (host, port) = (host?, port?);
    let lookup = alias.clone().unwrap_or_else(|| {
        if port == 22 {
            host.clone()
        } else {
            format!("[{host}]:{port}")
        }
    });
    let mut result = json!({"host": host, "port": port, "lookupName": lookup});
    if let Some(alias) = alias {
        result["hostKeyAlias"] = json!(alias);
    }
    Some(result)
}

pub(super) fn valid_ssh_target(value: &str) -> bool {
    if value.is_empty()
        || value.len() > 255
        || value.starts_with('-')
        || value.contains(['/', ':', '\\'])
        || value.chars().any(char::is_whitespace)
    {
        return false;
    }
    let mut parts = value.split('@');
    let first = parts.next().unwrap_or_default();
    let second = parts.next();
    if parts.next().is_some() {
        return false;
    }
    match second {
        Some(host) => !first.is_empty() && !host.is_empty(),
        None => !first.is_empty(),
    }
}

pub(super) fn ssh_base_args(params: &Value, scp: bool) -> Result<Vec<String>, String> {
    let target = field(params, "target")?;
    if !valid_ssh_target(target) {
        return Err("Invalid SSH target.".into());
    }
    let mut args = if scp {
        vec!["-q".to_owned()]
    } else {
        vec!["-T".to_owned()]
    };
    if let Some(config) = params["sshConfigFile"]
        .as_str()
        .filter(|value| !value.is_empty())
    {
        args.extend(["-F".into(), config.into()]);
    }
    args.extend([
        "-o".into(),
        "BatchMode=yes".into(),
        "-o".into(),
        "ConnectTimeout=10".into(),
        "-o".into(),
        "ForwardAgent=no".into(),
    ]);
    if let Some(known_hosts) = params.get("knownHosts").filter(|value| !value.is_null()) {
        if known_hosts["strict"] != true {
            return Err("SSH known-hosts policy must require strict checking.".into());
        }
        let path = known_hosts["userKnownHostsFile"]
            .as_str()
            .filter(|value| !value.is_empty())
            .ok_or("Invalid SSH known-hosts file.")?;
        args.extend([
            "-o".into(),
            "StrictHostKeyChecking=yes".into(),
            "-o".into(),
            format!("UserKnownHostsFile={path}"),
            "-o".into(),
            format!(
                "GlobalKnownHostsFile={}",
                if cfg!(windows) { "NUL" } else { "/dev/null" }
            ),
            "-o".into(),
            "KnownHostsCommand=none".into(),
            "-o".into(),
            "UpdateHostKeys=no".into(),
        ]);
    } else if params
        .get("hostKeyFingerprint")
        .is_some_and(|value| !value.is_null())
    {
        return Err("A pinned SSH host key requires a known-hosts trust policy.".into());
    }
    if let Some(port) = params["port"].as_u64() {
        if !(1..=65_535).contains(&port) {
            return Err("Invalid SSH port.".into());
        }
        args.extend([if scp { "-P" } else { "-p" }.into(), port.to_string()]);
    }
    if let Some(identity) = params["identityFile"]
        .as_str()
        .filter(|value| !value.is_empty())
    {
        args.extend(["-i".into(), identity.into()]);
    }
    Ok(args)
}

fn valid_upload_archive_path(value: &str, hash: &str) -> bool {
    let Some(name) = value.strip_prefix(".poracode/ssh/uploads/") else {
        return false;
    };
    let Some(stem) = name.strip_suffix(".tar.gz") else {
        return false;
    };
    let Some((path_hash, upload_id)) = stem.split_once('-') else {
        return false;
    };
    path_hash == hash
        && uuid::Uuid::parse_str(upload_id).is_ok_and(|parsed| parsed.to_string() == upload_id)
}

fn posix_quote_remote_argument(value: &str) -> Result<String, String> {
    if value.contains('\0') {
        return Err("SSH script arguments cannot contain NUL.".into());
    }
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('\'');
    for character in value.chars() {
        if character == '\'' {
            quoted.push_str("'\\''");
        } else {
            quoted.push(character);
        }
    }
    quoted.push('\'');
    Ok(quoted)
}

fn ssh_archive_upload(params: &Value, cancellation: &Cancellation) -> Result<Value, String> {
    let hash = field(params, "hash")?;
    if hash.len() != 64
        || !hash
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Err("Invalid SSH runtime hash.".into());
    }
    let archive_path = Path::new(field(params, "archivePath")?);
    let remote_path = field(params, "remotePath")?;
    if !valid_upload_archive_path(remote_path, hash) {
        return Err("Invalid SSH runtime upload path.".into());
    }
    let archive_sha256 = field(params, "archiveSha256")?;
    let verified_archive =
        bundle::verified_upload_copy(archive_path, archive_sha256, cancellation)?;

    let command = params["scpCommand"]
        .as_str()
        .filter(|value| !value.is_empty())
        .unwrap_or(if cfg!(windows) { "scp.exe" } else { "scp" });
    let mut args = ssh_base_args(params, true)?;
    args.push(verified_archive.path().to_string_lossy().into_owned());
    args.push(format!("{}:{remote_path}", field(params, "target")?));
    let timeout_ms = params["timeoutMs"]
        .as_u64()
        .unwrap_or(600_000)
        .clamp(1, 3_600_000);
    command_result(command, &args, timeout_ms, cancellation)?;
    Ok(json!({"uploaded": true}))
}

pub(super) fn ssh_runtime_install(
    params: &Value,
    cancellation: &Cancellation<'_>,
) -> Result<Value, String> {
    let hash = field(params, "hash")?;
    if hash.len() != 64
        || !hash
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Err("Invalid SSH runtime hash.".into());
    }
    let upload_id = field(params, "uploadId")?;
    if upload_id.is_empty()
        || upload_id.len() > 64
        || !upload_id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase() || byte == b'-')
    {
        return Err("Invalid SSH runtime upload id.".into());
    }
    let archive_path = Path::new(field(params, "archivePath")?);
    let cache_dir = Path::new(field(params, "cacheDir")?);
    let probe_script = field(params, "probeScript")?;
    let prepare_script = field(params, "prepareScript")?;
    let install_script = field(params, "installScript")?;
    if probe_script.len() > 256 * 1024
        || prepare_script.len() > 256 * 1024
        || install_script.len() > 512 * 1024
    {
        return Err("SSH runtime install script exceeds its byte limit.".into());
    }
    let ssh = params["sshCommand"]
        .as_str()
        .filter(|value| !value.is_empty())
        .unwrap_or(if cfg!(windows) { "ssh.exe" } else { "ssh" });
    let scp = params["scpCommand"]
        .as_str()
        .filter(|value| !value.is_empty())
        .unwrap_or(if cfg!(windows) { "scp.exe" } else { "scp" });
    let target = field(params, "target")?;
    let command_timeout = params["commandTimeoutMs"]
        .as_u64()
        .unwrap_or(60_000)
        .clamp(1, 60_000);
    let install_timeout = params["installTimeoutMs"]
        .as_u64()
        .unwrap_or(600_000)
        .clamp(1, 3_600_000);
    let lock_wait = params["lockWaitMs"]
        .as_u64()
        .unwrap_or(540_000)
        .clamp(1, 3_600_000);
    let archive_name = format!("{hash}-{upload_id}.tar.gz");
    let upload_path = format!(".poracode/ssh/uploads/{archive_name}");

    let run_script = |script: &str, arguments: &[String], timeout: u64| {
        let mut args = ssh_base_args(params, false)?;
        args.extend([target.into(), "sh".into(), "-s".into(), "--".into()]);
        args.extend(arguments.iter().cloned());
        command_result_with_input(ssh, &args, timeout, Some(script.to_owned()), cancellation)
    };
    let probe = run_script(probe_script, &[hash.to_owned()], command_timeout)?;
    if probe
        .trim()
        .lines()
        .next_back()
        .is_some_and(|line| line.trim() == "ready")
    {
        return Ok(json!({"installed": false}));
    }
    let metadata = fs::symlink_metadata(archive_path).map_err(|error| error.to_string())?;
    if metadata.file_type().is_symlink()
        || !metadata.is_file()
        || metadata.len() > 2 * 1024 * 1024 * 1024
    {
        return Err("SSH runtime archive is not a regular file within its size limit.".into());
    }
    let archive_sha256 = field(params, "archiveSha256")?;
    if archive_path == cache_dir.join(format!("{hash}.tar.gz")) {
        bundle::verify_cached_identity(cache_dir, hash, archive_path, archive_sha256)?;
    }
    // Stage once and pass the exact digest-verified bytes to scp. Otherwise a
    // cache/archive path could be replaced after validation but before scp
    // opens it (including while the remote prepare command is running).
    let verified_archive =
        bundle::verified_upload_copy(archive_path, archive_sha256, cancellation)?;
    run_script(prepare_script, &[], command_timeout)?;
    let mut scp_args = ssh_base_args(params, true)?;
    scp_args.push(verified_archive.path().to_string_lossy().into_owned());
    scp_args.push(format!("{target}:{upload_path}"));
    command_result(scp, &scp_args, install_timeout, cancellation)?;
    run_script(
        install_script,
        &[hash.to_owned(), archive_name, lock_wait.to_string()],
        install_timeout,
    )?;
    Ok(json!({"installed": true}))
}

pub(super) fn run(
    op: &str,
    params: &Value,
    cancellation: &Cancellation<'_>,
) -> Result<Value, String> {
    let timeout_ms = params["timeoutMs"]
        .as_u64()
        .unwrap_or(15_000)
        .clamp(1, 60_000);
    match op {
        "host.ssh.bundle.build" => bundle::build(params, cancellation),
        "host.ssh.archive.read" => bundle::read_archive(params, cancellation),
        "host.ssh.archive.upload" => ssh_archive_upload(params, cancellation),
        "host.ssh.runtime.install" => ssh_runtime_install(params, cancellation),
        "host.ssh.execScript" => {
            let script = field(params, "script")?;
            if script.len() > MAX_REQUEST {
                return Err("SSH script exceeded its input limit.".into());
            }
            let raw_args = params["args"]
                .as_array()
                .ok_or("Missing SSH script arguments.")?;
            if raw_args.len() > 256 {
                return Err("Too many SSH script arguments.".into());
            }
            let mut args = ssh_base_args(params, false)?;
            args.push(field(params, "target")?.to_owned());
            args.extend(["sh".into(), "-s".into(), "--".into()]);
            let mut argument_bytes = 0usize;
            for value in raw_args {
                let value = value.as_str().ok_or("Invalid SSH script argument.")?;
                argument_bytes = argument_bytes.saturating_add(value.len());
                if value.len() > 4096 || argument_bytes > MAX_REQUEST {
                    return Err("SSH script arguments exceeded their input limit.".into());
                }
                args.push(posix_quote_remote_argument(value)?);
            }
            let command = params["sshCommand"]
                .as_str()
                .filter(|command| !command.is_empty())
                .unwrap_or(if cfg!(windows) { "ssh.exe" } else { "ssh" });
            let script_timeout_ms = params["timeoutMs"]
                .as_u64()
                .unwrap_or(timeout_ms)
                .clamp(1, 3_600_000);
            let stdout = script_command_result(
                command,
                &args,
                script_timeout_ms,
                script.to_owned(),
                cancellation,
            )?;
            Ok(json!({"stdout": stdout}))
        }
        "host.ssh.resolveTarget" => {
            let command = params["sshCommand"].as_str().unwrap_or(if cfg!(windows) {
                "ssh.exe"
            } else {
                "ssh"
            });
            let mut args = vec!["-G".to_owned()];
            if let Some(file) = params["sshConfigFile"].as_str() {
                args.extend(["-F".into(), file.into()]);
            }
            if let Some(port) = params["port"].as_u64().filter(|p| (1..=65535).contains(p)) {
                args.extend(["-p".into(), port.to_string()]);
            }
            args.push(field(params, "target")?.to_owned());
            let output = command_result(command, &args, timeout_ms, cancellation)?;
            parse_target_config(&output)
                .ok_or_else(|| "The SSH target could not be resolved to a host and port.".into())
        }
        "host.ssh.probe" => {
            let command = params["keyscanCommand"]
                .as_str()
                .unwrap_or(if cfg!(windows) {
                    "ssh-keyscan.exe"
                } else {
                    "ssh-keyscan"
                });
            let port = params["port"]
                .as_u64()
                .filter(|port| *port > 0 && *port <= 65535)
                .ok_or("Invalid SSH port.")?;
            let seconds = timeout_ms.div_ceil(1000).clamp(1, 60);
            let args = vec![
                "-T".into(),
                seconds.to_string(),
                "-p".into(),
                port.to_string(),
                field(params, "host")?.into(),
            ];
            let output = command_result(command, &args, timeout_ms, cancellation)?;
            let keys = parse_keys(&output)?;
            if keys.is_empty() {
                return Err("The SSH host did not offer a usable host key.".into());
            }
            Ok(json!({"observations": keys, "preferred": keys[0]}))
        }
        "host.ssh.readSystemTrust" => {
            let command = params["keygenCommand"]
                .as_str()
                .unwrap_or(if cfg!(windows) {
                    "ssh-keygen.exe"
                } else {
                    "ssh-keygen"
                });
            let lookup = field(params, "lookupName")?;
            let mut observations = Vec::new();
            let home = if cfg!(windows) {
                std::env::var_os("USERPROFILE")
            } else {
                std::env::var_os("HOME")
            };
            if let Some(home) = home {
                let file = PathBuf::from(home).join(".ssh").join("known_hosts");
                let args = vec![
                    "-F".into(),
                    lookup.into(),
                    "-f".into(),
                    file.to_string_lossy().into_owned(),
                ];
                if let Ok(output) = command_result(command, &args, timeout_ms, cancellation) {
                    for key in parse_keys(&output)? {
                        if !observations.iter().any(|old: &Value| {
                            old["keyType"] == key["keyType"]
                                && old["fingerprint"] == key["fingerprint"]
                        }) {
                            observations.push(key);
                        }
                    }
                }
            }
            observations.sort_by(|a, b| {
                preference(a["keyType"].as_str().unwrap_or_default())
                    .cmp(&preference(b["keyType"].as_str().unwrap_or_default()))
            });
            Ok(json!({"lookupName": lookup, "observations": observations}))
        }
        "host.ssh.writeKnownHosts" => {
            let path = Path::new(field(params, "path")?);
            let lines = params["lines"].as_array().ok_or("Missing lines.")?;
            for line in lines {
                let line = line.as_str().ok_or("Invalid known-hosts line.")?;
                if line.contains(['\n', '\r'])
                    || line.len() > 32 * 1024
                    || parse_keys(line)?.len() != 1
                {
                    return Err("Invalid known-hosts line.".into());
                }
            }
            let parent = path.parent().ok_or("Known-hosts path has no parent.")?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                let mut builder = fs::DirBuilder::new();
                builder.recursive(true).mode(0o700);
                builder.create(parent).map_err(|e| e.to_string())?;
            }
            #[cfg(not(unix))]
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            if path
                .symlink_metadata()
                .is_ok_and(|metadata| metadata.file_type().is_symlink())
            {
                return Err("Known-hosts path cannot be a symlink.".into());
            }
            let mut body = String::from(
                "# Poracode environment host keys (accepted).\n# Regenerated by an explicit manage re-trust; edits are not preserved.\n",
            );
            for line in lines {
                body.push_str(line.as_str().ok_or("Invalid known-hosts line.")?);
                body.push('\n');
            }
            let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                temp.as_file()
                    .set_permissions(fs::Permissions::from_mode(0o600))
                    .map_err(|e| e.to_string())?;
            }
            temp.write_all(body.as_bytes()).map_err(|e| e.to_string())?;
            temp.persist(path).map_err(|e| e.error.to_string())?;
            Ok(json!({"written": true}))
        }
        _ => Err("Unknown native SSH trust operation.".into()),
    }
}

/// Serve one request and response per JSON line on stdin/stdout.
pub fn serve() -> io::Result<()> {
    serve_with_cancel_on_eof(false)
}

/// Serve one request and response per JSON line on stdin/stdout, optionally
/// marking requests cancelled when stdin reaches EOF (for non-signal shutdowns
/// on Windows).
pub fn serve_with_cancel_on_eof(cancel_on_eof: bool) -> io::Result<()> {
    install_termination_handlers();
    let eof_cancel = std::sync::Arc::new(AtomicBool::new(false));
    let mut reader = BufReader::new(io::stdin());
    let mut stdout = io::BufWriter::new(io::stdout().lock());
    loop {
        let mut line = Vec::new();
        let read = reader
            .by_ref()
            .take((MAX_REQUEST + 1) as u64)
            .read_until(b'\n', &mut line)?;
        if read == 0 {
            return Ok(());
        }
        let watcher = if cancel_on_eof {
            let flag = std::sync::Arc::clone(&eof_cancel);
            let mut bg_reader = std::mem::replace(&mut reader, BufReader::new(io::stdin()));
            Some(std::thread::spawn(move || {
                let mut buf = [0u8; 64];
                loop {
                    match bg_reader.read(&mut buf) {
                        Ok(0) | Err(_) => {
                            flag.store(true, Ordering::Release);
                            break;
                        }
                        Ok(_) => {}
                    }
                }
            }))
        } else {
            None
        };
        let cancellation = if cancel_on_eof {
            Cancellation::with_flag(&eof_cancel)
        } else {
            Cancellation::live()
        };
        let result = if line.len() > MAX_REQUEST {
            Err("SSH transport request exceeded its limit.".into())
        } else {
            match serde_json::from_slice::<Value>(&line) {
                Ok(request) => run(
                    request["op"].as_str().unwrap_or_default(),
                    &request["params"],
                    &cancellation,
                ),
                Err(_) => Err("Invalid SSH transport request.".into()),
            }
        };
        let reply = match result {
            Ok(value) => json!({"ok":true,"result":value}),
            Err(error) => json!({"ok":false,"error":error}),
        };
        serde_json::to_writer(&mut stdout, &reply)?;
        stdout.write_all(b"\n")?;
        stdout.flush()?;
        if cancellation.is_cancelled() || cancel_on_eof {
            drop(watcher);
            return Ok(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ssh_worker_completion_and_timeout_are_signaled() -> Result<(), String> {
        assert_eq!(join_bounded(spawn_signaled(|| 42))?, 42);
        let (release, wait) = std::sync::mpsc::channel();
        let (finished, completion) = std::sync::mpsc::channel();
        let worker = spawn_signaled(move || {
            let _ = wait.recv();
            let _ = finished.send(());
        });
        assert!(join_timeout(worker, Duration::from_millis(1)).is_err());
        release.send(()).map_err(|error| error.to_string())?;
        completion
            .recv_timeout(Duration::from_secs(3))
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    #[test]
    fn parses_host_keys_and_orders_preferred_algorithms() {
        let rsa = STANDARD.encode(b"fixture rsa key");
        let ed = STANDARD.encode(b"fixture ed key");
        let input =
            format!("host ssh-rsa {rsa}\nhost ssh-ed25519 {ed}\n@revoked host ssh-ed25519 {ed}\n");
        let parsed = parse_keys(&input).unwrap_or_default();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0]["keyType"], "ssh-ed25519");
        assert_eq!(
            parsed[0]["fingerprint"],
            format!(
                "SHA256:{}",
                STANDARD
                    .encode(digest(&SHA256, b"fixture ed key").as_ref())
                    .trim_end_matches('=')
            )
        );
    }

    #[test]
    fn resolves_alias_and_nonstandard_port() {
        let parsed = parse_target_config("hostname 10.0.0.7\nport 2222\nhostkeyalias build\n");
        assert_eq!(parsed.unwrap_or_default()["lookupName"], "build");
    }

    #[test]
    fn rejects_ssh_targets_that_could_become_options_or_command_syntax() {
        assert!(valid_ssh_target("builder"));
        assert!(valid_ssh_target("build-user@builder.internal"));
        assert!(!valid_ssh_target("-oProxyCommand=evil"));
        assert!(!valid_ssh_target("user@host/path"));
        assert!(!valid_ssh_target("user@host command"));
        assert!(!valid_ssh_target("user@@host"));
    }

    #[test]
    fn accepts_only_canonical_hash_scoped_archive_upload_paths() {
        let hash = "a".repeat(64);
        let path =
            format!(".poracode/ssh/uploads/{hash}-1a2f655a-e274-4213-9a2b-029f29062fd7.tar.gz");
        assert!(valid_upload_archive_path(&path, &hash));
        assert!(!valid_upload_archive_path(&path, &"b".repeat(64)));
        assert!(!valid_upload_archive_path(&format!("../{path}"), &hash));
        assert!(!valid_upload_archive_path(
            &format!(".poracode/ssh/uploads/{hash}-not-a-uuid.tar.gz"),
            &hash
        ));
    }

    #[cfg(unix)]
    #[test]
    fn executes_remote_scripts_with_separate_arguments_and_bounded_tail()
    -> Result<(), Box<dyn std::error::Error>> {
        use std::os::unix::fs::PermissionsExt;

        let directory = tempfile::tempdir()?;
        let fake_ssh = directory.path().join("ssh");
        fs::write(
            &fake_ssh,
            "#!/bin/sh\nwhile [ \"$#\" -gt 0 ]; do\n  if [ \"$1\" = sh ]; then exec /bin/sh -c \"$*\"; fi\n  shift\ndone\nexit 90\n",
        )?;
        fs::set_permissions(&fake_ssh, fs::Permissions::from_mode(0o700))?;
        let params = json!({
            "sshCommand": fake_ssh,
            "target": "builder@example.test",
            "port": 2222,
            "identityFile": "/keys/id_ed25519",
            "sshConfigFile": "/dev/null",
            "knownHosts": { "strict": true, "userKnownHostsFile": "/tmp/known_hosts" },
            "hostKeyFingerprint": "SHA256:fixture",
            "timeoutMs": 5000,
            "script": "printf '%s|%s|%s\\n' \"$1\" \"$2\" \"$3\"",
            "args": ["argument with spaces", "; not shell syntax", "single'quote"],
        });
        let result =
            run("host.ssh.execScript", &params, &Cancellation::live()).map_err(io::Error::other)?;
        assert_eq!(
            result["stdout"].as_str(),
            Some("argument with spaces|; not shell syntax|single'quote\n")
        );

        let mut large = params.clone();
        large["script"] = json!("yes x | head -c 300000; printf tail");
        large["args"] = json!([]);
        let result =
            run("host.ssh.execScript", &large, &Cancellation::live()).map_err(io::Error::other)?;
        let output = result["stdout"]
            .as_str()
            .ok_or_else(|| io::Error::other("script stdout missing"))?;
        assert_eq!(output.len(), MAX_OUTPUT);
        assert!(output.ends_with("tail"));

        let mut failed = params;
        failed["script"] = json!("printf 'remote diagnostic' >&2; exit 7");
        failed["args"] = json!([]);
        let error = run("host.ssh.execScript", &failed, &Cancellation::live())
            .err()
            .ok_or_else(|| io::Error::other("nonzero remote script did not fail"))?;
        assert_eq!(error, "remote diagnostic");
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn uploads_only_hash_verified_archives_with_matching_scp_argv()
    -> Result<(), Box<dyn std::error::Error>> {
        use std::os::unix::fs::PermissionsExt;

        let directory = tempfile::tempdir()?;
        let archive_path = directory.path().join("runtime bundle.tar.gz");
        let archive_bytes = b"verified fixture archive";
        fs::write(&archive_path, archive_bytes)?;
        let archive_digest = digest(&SHA256, archive_bytes);
        let archive_sha256 = archive_digest
            .as_ref()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        let log_path = directory.path().join("scp-args.txt");
        let uploaded_copy = directory.path().join("scp-uploaded-copy.tar.gz");
        let uploaded_copy_shell = format!(
            "'{}'",
            uploaded_copy.to_string_lossy().replace('\'', "'\\''")
        );
        let fake_scp = directory.path().join("scp");
        fs::write(
            &fake_scp,
            format!(
                "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"{}\"\nprevious=''\nfor arg do local_path=\"$previous\"; previous=\"$arg\"; done\ncp \"$local_path\" {uploaded_copy_shell}\n",
                log_path.display(),
            ),
        )?;
        fs::set_permissions(&fake_scp, fs::Permissions::from_mode(0o700))?;
        let hash = "a".repeat(64);
        let remote_path =
            format!(".poracode/ssh/uploads/{hash}-1a2f655a-e274-4213-9a2b-029f29062fd7.tar.gz");
        let mut params = json!({
            "scpCommand": fake_scp,
            "target": "builder@example.test",
            "port": 2222,
            "identityFile": "/keys/id ed25519",
            "sshConfigFile": "/dev/null",
            "knownHosts": { "strict": true, "userKnownHostsFile": "/tmp/known_hosts" },
            "hostKeyFingerprint": "SHA256:fixture",
            "archivePath": archive_path,
            "archiveSha256": archive_sha256.clone(),
            "cacheDir": directory.path().join("cache"),
            "hash": hash,
            "remotePath": remote_path,
            "timeoutMs": 5000,
        });
        params["archiveSha256"] = json!("b".repeat(64));
        assert!(run("host.ssh.archive.upload", &params, &Cancellation::live()).is_err());
        assert!(!log_path.exists());
        params["archiveSha256"] = json!(archive_sha256);

        let result = run("host.ssh.archive.upload", &params, &Cancellation::live())
            .map_err(io::Error::other)?;
        assert_eq!(result["uploaded"], true);
        let args = fs::read_to_string(log_path)?
            .lines()
            .map(str::to_owned)
            .collect::<Vec<_>>();
        let expected_prefix = vec![
            "-q".to_owned(),
            "-F".to_owned(),
            "/dev/null".to_owned(),
            "-o".to_owned(),
            "BatchMode=yes".to_owned(),
            "-o".to_owned(),
            "ConnectTimeout=10".to_owned(),
            "-o".to_owned(),
            "ForwardAgent=no".to_owned(),
            "-o".to_owned(),
            "StrictHostKeyChecking=yes".to_owned(),
            "-o".to_owned(),
            "UserKnownHostsFile=/tmp/known_hosts".to_owned(),
            "-o".to_owned(),
            "GlobalKnownHostsFile=/dev/null".to_owned(),
            "-o".to_owned(),
            "KnownHostsCommand=none".to_owned(),
            "-o".to_owned(),
            "UpdateHostKeys=no".to_owned(),
            "-P".to_owned(),
            "2222".to_owned(),
            "-i".to_owned(),
            "/keys/id ed25519".to_owned(),
        ];
        assert_eq!(&args[..expected_prefix.len()], expected_prefix);
        assert_eq!(args.len(), expected_prefix.len() + 2);
        assert_eq!(fs::read(uploaded_copy)?, archive_bytes);
        let expected_target = format!("builder@example.test:{remote_path}");
        assert_eq!(
            args.last().map(String::as_str),
            Some(expected_target.as_str())
        );
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn command_timeout_kills_the_owned_process_group() -> Result<(), Box<dyn std::error::Error>> {
        use std::time::Instant;

        let directory = tempfile::tempdir()?;
        let pid_file = directory.path().join("grandchild.pid");
        let args = vec![
            "-c".to_owned(),
            "sleep 30 & echo $! > \"$1\"; wait".to_owned(),
            "ssh-process-tree-test".to_owned(),
            pid_file.to_string_lossy().into_owned(),
        ];
        let error = command_result("/bin/sh", &args, 500, &Cancellation::live())
            .err()
            .ok_or_else(|| io::Error::other("the sleeping command did not time out"))?;
        if !error.contains("timed out") {
            return Err(io::Error::other(format!("unexpected command error: {error}")).into());
        }

        let child_pid: i32 = fs::read_to_string(pid_file)?.trim().parse()?;
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            let state = Command::new("ps")
                .args(["-o", "stat=", "-p", &child_pid.to_string()])
                .output()?;
            let state = String::from_utf8_lossy(&state.stdout);
            if state.trim().is_empty() || state.trim_start().starts_with('Z') {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = unsafe { libc::kill(child_pid, libc::SIGKILL) };
        Err(io::Error::other(format!(
            "SSH grandchild {child_pid} survived process-group termination"
        ))
        .into())
    }
}
