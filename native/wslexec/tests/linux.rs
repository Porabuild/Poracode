//! Behavioral custody tests. These run inside a real Linux distro (the W2
//! harness copies the crate into WSL) and exercise the shipped binary over its
//! actual stdio protocol.

#![cfg(target_os = "linux")]

use std::collections::VecDeque;
use std::io::{BufRead as _, BufReader, Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde_json::{Value, json};

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

const TIMEOUT: Duration = Duration::from_secs(10);

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(tag: &str) -> TestResult<Self> {
        let id = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("wslexec-{}-{tag}-{id}", std::process::id()));
        std::fs::create_dir_all(&path)?;
        Ok(Self { path })
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

struct Daemon {
    child: Child,
    stdin: Option<ChildStdin>,
    lines: Receiver<Value>,
    events: VecDeque<Value>,
    next_id: u64,
}

impl Daemon {
    fn start() -> TestResult<Self> {
        let mut child = Command::new(env!("CARGO_BIN_EXE_poracode-wslexec"))
            .arg("--serve-v1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let stdin = child.stdin.take().ok_or("daemon stdin missing")?;
        let stdout = child.stdout.take().ok_or("daemon stdout missing")?;
        let mut reader = BufReader::new(stdout);
        let mut hello = String::new();
        reader.read_line(&mut hello)?;
        let hello: Value = serde_json::from_str(hello.trim())?;
        assert_eq!(
            hello.get("helper").and_then(Value::as_str),
            Some("poracode-wslexec"),
            "unexpected hello: {hello}"
        );
        assert_eq!(
            hello.get("protocolVersion").and_then(Value::as_u64),
            Some(1),
            "unexpected hello: {hello}"
        );
        let (tx, lines) = mpsc::channel();
        thread::spawn(move || {
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if let Ok(value) = serde_json::from_str::<Value>(line.trim())
                            && tx.send(value).is_err()
                        {
                            break;
                        }
                    }
                }
            }
        });
        Ok(Self {
            child,
            stdin: Some(stdin),
            lines,
            events: VecDeque::new(),
            next_id: 1,
        })
    }

    fn write_value(&mut self, value: &Value) -> TestResult {
        let stdin = self.stdin.as_mut().ok_or("daemon stdin is closed")?;
        writeln!(stdin, "{value}")?;
        stdin.flush()?;
        Ok(())
    }

    fn write_raw(&mut self, text: &str) -> TestResult {
        let stdin = self.stdin.as_mut().ok_or("daemon stdin is closed")?;
        stdin.write_all(text.as_bytes())?;
        stdin.flush()?;
        Ok(())
    }

    fn next_line(&self, timeout: Duration) -> TestResult<Value> {
        match self.lines.recv_timeout(timeout) {
            Ok(value) => Ok(value),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                Err("timed out waiting for daemon output".into())
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => Err("daemon stdout closed".into()),
        }
    }

    fn request(&mut self, request: Value) -> TestResult<Value> {
        let id = self.next_id;
        self.next_id = self.next_id.saturating_add(1);
        self.write_value(&json!({ "id": id, "request": request }))?;
        self.wait_response(id)
    }

    fn request_envelope(&mut self, envelope: Value, id: u64) -> TestResult<Value> {
        self.write_value(&envelope)?;
        self.wait_response(id)
    }

    fn wait_response(&mut self, id: u64) -> TestResult<Value> {
        loop {
            let value = self.next_line(TIMEOUT)?;
            if value.get("id").and_then(Value::as_u64) == Some(id) {
                return Ok(value);
            }
            self.events.push_back(value);
        }
    }

    fn spawn_exec(
        &mut self,
        command: &str,
        argv: &[&str],
        cwd: &str,
        env: Value,
        cols: u16,
        rows: u16,
    ) -> TestResult<(String, i32)> {
        let response = self.request(json!({
            "op": "spawn",
            "command": command,
            "argv": argv,
            "cwd": cwd,
            "env": env,
            "cols": cols,
            "rows": rows,
        }))?;
        let result = spawn_result(&response)?;
        Ok(result)
    }

    fn input(&mut self, execution_id: &str, bytes: &[u8]) -> TestResult<Value> {
        self.request(json!({
            "op": "input",
            "executionId": execution_id,
            "dataBase64": base64::engine::general_purpose::STANDARD.encode(bytes),
        }))
    }

    fn resize(&mut self, execution_id: &str, cols: u16, rows: u16) -> TestResult<Value> {
        self.request(json!({
            "op": "resize",
            "executionId": execution_id,
            "cols": cols,
            "rows": rows,
        }))
    }

    fn close(&mut self, execution_id: &str, mode: &str) -> TestResult<Value> {
        self.request(json!({
            "op": "close",
            "executionId": execution_id,
            "mode": mode,
        }))
    }

    fn wait_event(&mut self, execution_id: &str, kind: &str) -> TestResult<Value> {
        let deadline = Instant::now() + TIMEOUT;
        loop {
            let index = self.events.iter().position(|value| {
                value.get("event").and_then(Value::as_str) == Some(kind)
                    && value.get("executionId").and_then(Value::as_str) == Some(execution_id)
            });
            if let Some(index) = index
                && let Some(value) = self.events.remove(index)
            {
                return Ok(value);
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(format!("timed out waiting for {kind} on {execution_id}").into());
            }
            let value = self.next_line(remaining)?;
            self.events.push_back(value);
        }
    }

    fn collect_output_until(&mut self, execution_id: &str, needle: &str) -> TestResult<String> {
        let deadline = Instant::now() + TIMEOUT;
        let mut collected = String::new();
        loop {
            let mut index = 0;
            while index < self.events.len() {
                let matches = self
                    .events
                    .get(index)
                    .is_some_and(|value| is_output_for(value, execution_id));
                if matches {
                    if let Some(value) = self.events.remove(index) {
                        append_output(&value, &mut collected);
                    }
                } else {
                    index += 1;
                }
            }
            if collected.contains(needle) {
                return Ok(collected);
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(format!(
                    "timed out waiting for output {needle:?}; collected {collected:?}"
                )
                .into());
            }
            let value = self.next_line(remaining)?;
            self.events.push_back(value);
        }
    }

    fn close_stdin(&mut self) {
        if let Some(mut stdin) = self.stdin.take() {
            let _ = stdin.flush();
        }
    }

    fn wait_exit(&mut self, timeout: Duration) -> TestResult<ExitStatus> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(status) = self.child.try_wait()? {
                return Ok(status);
            }
            if Instant::now() >= deadline {
                return Err("daemon did not exit in time".into());
            }
            thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        self.close_stdin();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match self.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => {}
                Err(_) => break,
            }
            if Instant::now() >= deadline {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn spawn_result(response: &Value) -> TestResult<(String, i32)> {
    assert_eq!(
        response.get("ok").and_then(Value::as_bool),
        Some(true),
        "spawn was refused: {response}"
    );
    let result = response
        .get("result")
        .ok_or("spawn response has no result")?;
    let execution_id = result
        .get("executionId")
        .and_then(Value::as_str)
        .ok_or("spawn response has no executionId")?
        .to_string();
    let pid = result
        .get("pid")
        .and_then(Value::as_i64)
        .ok_or("spawn response has no pid")?;
    Ok((execution_id, pid as i32))
}

fn assert_ok(response: &Value) {
    assert_eq!(
        response.get("ok").and_then(Value::as_bool),
        Some(true),
        "request was refused: {response}"
    );
}

fn is_output_for(value: &Value, execution_id: &str) -> bool {
    value.get("event").and_then(Value::as_str) == Some("output")
        && value.get("executionId").and_then(Value::as_str) == Some(execution_id)
}

fn append_output(value: &Value, out: &mut String) {
    if let Some(encoded) = value.get("dataBase64").and_then(Value::as_str)
        && let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(encoded)
    {
        out.push_str(&String::from_utf8_lossy(&bytes));
    }
}

fn process_gone(pid: i32) -> bool {
    let result = unsafe { libc::kill(pid, 0) };
    if result == 0 {
        return false;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

struct ProcStat {
    ppid: i32,
    pgrp: i32,
    session: i32,
}

fn read_proc_stat(pid: i32) -> Option<ProcStat> {
    let data = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let close = data.rfind(')')?;
    let rest = data.get(close + 1..)?.trim_start();
    let mut fields = rest.split_ascii_whitespace();
    fields.next()?; // state
    let ppid = fields.next()?.parse().ok()?;
    let pgrp = fields.next()?.parse().ok()?;
    let session = fields.next()?.parse().ok()?;
    Some(ProcStat {
        ppid,
        pgrp,
        session,
    })
}

fn children_of(parent: i32) -> Vec<i32> {
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    let mut children = Vec::new();
    for entry in entries.flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|value| value.parse().ok())
        else {
            continue;
        };
        if read_proc_stat(pid).is_some_and(|stat| stat.ppid == parent) {
            children.push(pid);
        }
    }
    children
}

fn wait_for_child(parent: i32, timeout: Duration) -> TestResult<i32> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(pid) = children_of(parent).into_iter().next() {
            return Ok(pid);
        }
        if Instant::now() >= deadline {
            return Err(format!("timed out waiting for a child of {parent}").into());
        }
        thread::sleep(Duration::from_millis(20));
    }
}

fn wait_pid_gone(pid: i32, timeout: Duration) -> TestResult {
    let deadline = Instant::now() + timeout;
    while !process_gone(pid) {
        if Instant::now() >= deadline {
            return Err(format!("pid {pid} did not exit").into());
        }
        thread::sleep(Duration::from_millis(20));
    }
    Ok(())
}

fn open_fd_count(pid: i32) -> usize {
    std::fs::read_dir(format!("/proc/{pid}/fd"))
        .map(|entries| entries.flatten().count())
        .unwrap_or(0)
}

fn has_pty_fd(pid: i32) -> bool {
    let Ok(entries) = std::fs::read_dir(format!("/proc/{pid}/fd")) else {
        return false;
    };
    for entry in entries.flatten() {
        if let Ok(link) = std::fs::read_link(entry.path())
            && link.to_string_lossy().contains("/dev/pts/")
        {
            return true;
        }
    }
    false
}

fn pids_with_cmdline(needle: &str) -> Vec<i32> {
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    let mut pids = Vec::new();
    for entry in entries.flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|value| value.parse().ok())
        else {
            continue;
        };
        let Ok(raw) = std::fs::read(format!("/proc/{pid}/cmdline")) else {
            continue;
        };
        let text = String::from_utf8_lossy(&raw);
        if text.split('\0').any(|part| part.contains(needle)) {
            pids.push(pid);
        }
    }
    pids
}

fn assert_enoexecution(response: &Value) {
    assert_eq!(
        response.get("ok").and_then(Value::as_bool),
        Some(false),
        "{response}"
    );
    assert_eq!(
        response
            .get("error")
            .and_then(|error| error.get("code"))
            .and_then(Value::as_str),
        Some("ENOEXECUTION"),
        "{response}"
    );
}

fn wait_for_file(path: &Path, timeout: Duration) -> TestResult<String> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Ok(contents) = std::fs::read_to_string(path) {
            let trimmed = contents.trim();
            if !trimmed.is_empty() {
                return Ok(trimmed.to_string());
            }
        }
        if Instant::now() >= deadline {
            return Err(format!("timed out waiting for {}", path.display()).into());
        }
        thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn hello_line_matches_client_contract() -> TestResult {
    let output = Command::new(env!("CARGO_BIN_EXE_poracode-wslexec"))
        .arg("--hello")
        .output()?;
    assert!(output.status.success(), "--hello failed");
    let value: Value = serde_json::from_slice(&output.stdout)?;
    assert_eq!(
        value.get("helper").and_then(Value::as_str),
        Some("poracode-wslexec")
    );
    assert_eq!(
        value.get("helperVersion").and_then(Value::as_str),
        Some(env!("CARGO_PKG_VERSION"))
    );
    assert_eq!(
        value.get("protocolVersion").and_then(Value::as_u64),
        Some(1)
    );
    assert_eq!(value.get("platform").and_then(Value::as_str), Some("linux"));
    assert_eq!(
        value.get("arch").and_then(Value::as_str),
        Some(match std::env::consts::ARCH {
            "x86_64" => "x64",
            "aarch64" => "arm64",
            value => value,
        })
    );
    Ok(())
}

#[test]
fn pty_echo_round_trip() -> TestResult {
    let mut daemon = Daemon::start()?;
    let (execution_id, pid) = daemon.spawn_exec(
        "/bin/sh",
        &["-c", "stty -echo; exec tr a-z A-Z"],
        "/",
        json!({}),
        80,
        24,
    )?;
    assert_ok(&daemon.input(&execution_id, b"hello round trip\n")?);
    let output = daemon.collect_output_until(&execution_id, "HELLO ROUND TRIP")?;
    assert!(output.contains("HELLO ROUND TRIP"), "output: {output:?}");
    assert_ok(&daemon.close(&execution_id, "force")?);
    daemon.wait_event(&execution_id, "exited")?;
    daemon.wait_event(&execution_id, "retired")?;
    assert!(process_gone(pid), "leader {pid} survived retirement");
    Ok(())
}

#[test]
fn resize_propagates_through_tiocgwinsz() -> TestResult {
    let mut daemon = Daemon::start()?;
    let (execution_id, _pid) = daemon.spawn_exec(
        "/bin/sh",
        &["-c", "read line; stty size; exec sleep 30"],
        "/",
        json!({}),
        80,
        24,
    )?;
    assert_ok(&daemon.resize(&execution_id, 100, 40)?);
    assert_ok(&daemon.input(&execution_id, b"go\n")?);
    let output = daemon.collect_output_until(&execution_id, "40 100")?;
    assert!(output.contains("40 100"), "output: {output:?}");
    assert_ok(&daemon.close(&execution_id, "force")?);
    daemon.wait_event(&execution_id, "retired")?;
    Ok(())
}

#[test]
fn exit_code_zero_is_reported() -> TestResult {
    let mut daemon = Daemon::start()?;
    let (execution_id, pid) =
        daemon.spawn_exec("/bin/sh", &["-c", "exit 0"], "/", json!({}), 80, 24)?;
    let exited = daemon.wait_event(&execution_id, "exited")?;
    assert_eq!(
        exited.get("exitCode").and_then(Value::as_i64),
        Some(0),
        "{exited}"
    );
    assert!(exited.get("signal").is_none(), "{exited}");
    let retired = daemon.wait_event(&execution_id, "retired")?;
    let proof = retired.get("proof").ok_or("retired event has no proof")?;
    assert!(
        proof.get("reapedCount").and_then(Value::as_u64).is_some(),
        "{retired}"
    );
    assert!(process_gone(pid), "leader {pid} survived retirement");
    Ok(())
}

#[test]
fn exit_code_forty_two_is_reported() -> TestResult {
    let mut daemon = Daemon::start()?;
    let (execution_id, _pid) =
        daemon.spawn_exec("/bin/sh", &["-c", "exit 42"], "/", json!({}), 80, 24)?;
    let exited = daemon.wait_event(&execution_id, "exited")?;
    assert_eq!(
        exited.get("exitCode").and_then(Value::as_i64),
        Some(42),
        "{exited}"
    );
    daemon.wait_event(&execution_id, "retired")?;
    Ok(())
}

#[test]
fn signal_death_is_reported() -> TestResult {
    let mut daemon = Daemon::start()?;
    let (execution_id, _pid) =
        daemon.spawn_exec("/bin/sh", &["-c", "kill -TERM $$"], "/", json!({}), 80, 24)?;
    let exited = daemon.wait_event(&execution_id, "exited")?;
    assert_eq!(
        exited.get("signal").and_then(Value::as_i64),
        Some(15),
        "{exited}"
    );
    assert!(exited.get("exitCode").is_none(), "{exited}");
    daemon.wait_event(&execution_id, "retired")?;
    Ok(())
}

#[test]
fn polite_close_exits_a_cooperative_shell() -> TestResult {
    let mut daemon = Daemon::start()?;
    let (execution_id, pid) = daemon.spawn_exec(
        "/bin/sh",
        &[
            "-c",
            "trap 'exit 0' HUP; echo ready; while true; do sleep 0.05; done",
        ],
        "/",
        json!({}),
        80,
        24,
    )?;
    daemon.collect_output_until(&execution_id, "ready")?;
    assert_ok(&daemon.close(&execution_id, "polite")?);
    let exited = daemon.wait_event(&execution_id, "exited")?;
    assert_eq!(
        exited.get("exitCode").and_then(Value::as_i64),
        Some(0),
        "polite close should let the shell trap and exit cleanly: {exited}"
    );
    daemon.wait_event(&execution_id, "retired")?;
    assert!(process_gone(pid), "leader {pid} survived retirement");
    Ok(())
}

#[test]
fn force_close_kills_a_stubborn_sleep() -> TestResult {
    let mut daemon = Daemon::start()?;
    let (execution_id, pid) = daemon.spawn_exec(
        "/bin/sh",
        &["-c", "trap '' HUP TERM; exec sleep 30"],
        "/",
        json!({}),
        80,
        24,
    )?;
    assert_ok(&daemon.close(&execution_id, "force")?);
    let exited = daemon.wait_event(&execution_id, "exited")?;
    assert_eq!(
        exited.get("signal").and_then(Value::as_i64),
        Some(9),
        "{exited}"
    );
    daemon.wait_event(&execution_id, "retired")?;
    assert!(process_gone(pid), "leader {pid} survived forced retirement");
    Ok(())
}

#[test]
fn double_fork_setsid_descendant_is_killed_and_reaped() -> TestResult {
    let temp = TempDir::new("escape")?;
    let pid_file = temp.path().join("escape.pid");
    let script = format!(
        "setsid sh -c 'echo $$ > {}; exec sleep 30' & sleep 30",
        pid_file.display()
    );
    let cwd = temp.path().to_string_lossy().to_string();

    let mut daemon = Daemon::start()?;
    let (execution_id, leader_pid) =
        daemon.spawn_exec("/bin/sh", &["-c", &script], &cwd, json!({}), 80, 24)?;
    let escaped = wait_for_file(&pid_file, TIMEOUT)?;
    let escaped_pid: i32 = escaped.parse()?;
    assert!(
        !process_gone(escaped_pid),
        "escaped descendant never started"
    );

    assert_ok(&daemon.close(&execution_id, "force")?);
    let exited = daemon.wait_event(&execution_id, "exited")?;
    assert_eq!(
        exited.get("signal").and_then(Value::as_i64),
        Some(9),
        "{exited}"
    );
    let retired = daemon.wait_event(&execution_id, "retired")?;

    // The proof is only emitted after every tracked pid is verifiably gone.
    assert!(
        process_gone(escaped_pid),
        "escaped setsid descendant {escaped_pid} survived forced retirement: {retired}"
    );
    assert!(process_gone(leader_pid), "leader {leader_pid} survived");
    let reaped = retired
        .get("proof")
        .and_then(|proof| proof.get("reapedCount"))
        .and_then(Value::as_u64)
        .ok_or("retired proof has no reapedCount")?;
    assert!(
        reaped >= 2,
        "expected leader + escapee reaped, got {reaped}"
    );
    let empty_since = retired
        .get("proof")
        .and_then(|proof| proof.get("emptySinceMs"))
        .and_then(Value::as_u64)
        .ok_or("retired proof has no emptySinceMs")?;
    assert!(
        empty_since >= 20,
        "empty verification window too short: {empty_since}"
    );
    Ok(())
}

#[test]
fn redirected_double_fork_setsid_descendant_is_killed_and_reaped() -> TestResult {
    // The adversarial shape: the intermediate exits immediately, the leaf
    // setsids itself, and every stdio fd is redirected to /dev/null, so the
    // only surviving evidence is the leaf's start-time window as a reparented
    // daemon child. It must still be killed and reaped.
    let temp = TempDir::new("redirected-escape")?;
    let pid_file = temp.path().join("redirected.pid");
    let leaf = temp.path().join("leaf.sh");
    let escape = temp.path().join("escape.sh");
    std::fs::write(
        &leaf,
        format!(
            "#!/bin/sh\necho $$ > '{}'\nexec sleep 30\n",
            pid_file.display()
        ),
    )?;
    std::fs::write(
        &escape,
        format!(
            "#!/bin/sh\n( setsid /bin/sh '{}' </dev/null >/dev/null 2>&1 & ) &\nexec sleep 30\n",
            leaf.display()
        ),
    )?;
    let script = escape.to_string_lossy().to_string();
    let cwd = temp.path().to_string_lossy().to_string();

    let mut daemon = Daemon::start()?;
    let anchor = daemon.child.id();
    let daemon_pid = wait_for_child(anchor as i32, TIMEOUT)?;
    let (execution_id, leader_pid) =
        daemon.spawn_exec("/bin/sh", &[&script], &cwd, json!({}), 80, 24)?;
    let escaped_pid: i32 = wait_for_file(&pid_file, TIMEOUT)?.parse()?;
    assert!(
        !process_gone(escaped_pid),
        "redirected descendant never started"
    );
    assert!(
        !has_pty_fd(escaped_pid),
        "redirected descendant still holds a pty fd; fixture is not adversarial"
    );
    // Wait until the intermediate is gone and the leaf is a direct daemon child.
    let deadline = Instant::now() + TIMEOUT;
    loop {
        let stat = read_proc_stat(escaped_pid).ok_or("redirected descendant vanished")?;
        if stat.ppid == daemon_pid {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "redirected descendant was never reparented to the daemon (ppid {})",
            stat.ppid
        );
        thread::sleep(Duration::from_millis(20));
    }

    assert_ok(&daemon.close(&execution_id, "force")?);
    daemon.wait_event(&execution_id, "exited")?;
    let retired = daemon.wait_event(&execution_id, "retired")?;
    assert!(
        process_gone(escaped_pid),
        "redirected setsid descendant {escaped_pid} survived forced retirement: {retired}"
    );
    assert!(process_gone(leader_pid), "leader {leader_pid} survived");
    let reaped = retired
        .get("proof")
        .and_then(|proof| proof.get("reapedCount"))
        .and_then(Value::as_u64)
        .ok_or("retired proof has no reapedCount")?;
    assert!(
        reaped >= 2,
        "expected leader + redirected escapee reaped, got {reaped}"
    );
    Ok(())
}

#[test]
fn rapid_twenty_generation_fork_chain_leaves_nothing() -> TestResult {
    let temp = TempDir::new("rapid-chain")?;
    let pid_file = temp.path().join("leaf.pid");
    let chain = temp.path().join("chain.sh");
    std::fs::write(
        &chain,
        "#!/bin/sh\nif [ \"$1\" -le 0 ]; then\n  echo $$ > \"$2\"\n  exec sleep 30\nfi\n/bin/sh \"$0\" $(( $1 - 1 )) \"$2\" </dev/null >/dev/null 2>&1 &\nexit 0\n",
    )?;
    let tag = chain.to_string_lossy().to_string();
    let script = format!(
        "/bin/sh '{}' 20 '{}' </dev/null >/dev/null 2>&1 & exec sleep 30",
        chain.display(),
        pid_file.display()
    );
    let cwd = temp.path().to_string_lossy().to_string();

    let mut daemon = Daemon::start()?;
    let (execution_id, leader_pid) =
        daemon.spawn_exec("/bin/sh", &["-c", &script], &cwd, json!({}), 80, 24)?;
    let leaf: i32 = wait_for_file(&pid_file, TIMEOUT)?.parse()?;
    assert!(!process_gone(leaf), "generation leaf never started");
    // Let the remaining intermediate generations exit and reparent.
    thread::sleep(Duration::from_millis(250));

    assert_ok(&daemon.close(&execution_id, "force")?);
    daemon.wait_event(&execution_id, "exited")?;
    let retired = daemon.wait_event(&execution_id, "retired")?;
    assert!(
        process_gone(leaf),
        "twenty-generation leaf {leaf} survived forced retirement: {retired}"
    );
    assert!(process_gone(leader_pid), "leader {leader_pid} survived");
    // No generation may remain, including a shell that outlived the proof.
    let deadline = Instant::now() + TIMEOUT;
    loop {
        let survivors = pids_with_cmdline(&tag);
        if survivors.is_empty() {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "fork-chain process(es) survived: {survivors:?}"
        );
        thread::sleep(Duration::from_millis(20));
    }
    Ok(())
}

#[test]
fn retiring_another_execution_does_not_kill_an_escapee() -> TestResult {
    // Confinement: forcing one execution must never kill another execution's
    // escaped descendant, even when both fall inside each other's start-time
    // window.
    let temp = TempDir::new("scoped-escape")?;
    let pid_file = temp.path().join("scoped.pid");
    let leaf = temp.path().join("scoped-leaf.sh");
    let escape = temp.path().join("scoped-escape.sh");
    std::fs::write(
        &leaf,
        format!(
            "#!/bin/sh\necho $$ > '{}'\nexec sleep 30\n",
            pid_file.display()
        ),
    )?;
    std::fs::write(
        &escape,
        format!(
            "#!/bin/sh\n( setsid /bin/sh '{}' </dev/null >/dev/null 2>&1 & ) &\nexec sleep 30\n",
            leaf.display()
        ),
    )?;
    let script = escape.to_string_lossy().to_string();
    let cwd = temp.path().to_string_lossy().to_string();

    let mut daemon = Daemon::start()?;
    let (first_id, first_pid) =
        daemon.spawn_exec("/bin/sh", &["-c", "exec sleep 30"], &cwd, json!({}), 80, 24)?;
    let (second_id, _second_pid) =
        daemon.spawn_exec("/bin/sh", &[&script], &cwd, json!({}), 80, 24)?;
    let escaped_pid: i32 = wait_for_file(&pid_file, TIMEOUT)?.parse()?;

    assert_ok(&daemon.close(&first_id, "force")?);
    daemon.wait_event(&first_id, "exited")?;
    daemon.wait_event(&first_id, "retired")?;
    assert!(process_gone(first_pid), "first leader survived");
    assert!(
        !process_gone(escaped_pid),
        "second execution's escapee was killed by the first execution's retirement"
    );

    assert_ok(&daemon.close(&second_id, "force")?);
    daemon.wait_event(&second_id, "exited")?;
    daemon.wait_event(&second_id, "retired")?;
    assert!(
        process_gone(escaped_pid),
        "second execution's escapee survived its own retirement"
    );
    Ok(())
}

/// Every exit starts a scan for orphans. One that overlaps the next start must
/// not take the new leader for an orphan and kill it. Two commands that exit at
/// once provoke the scans, and a third outlives them. A wrong scan was hit in
/// about one of 30 rounds, so the services share enough rounds to notice it.
fn commands_killed_while_starting(
    start: impl Fn(usize) -> TestResult<Box<dyn StartsCommands>> + Sync,
) -> TestResult<Vec<Value>> {
    thread::scope(|scope| {
        let services: Vec<_> = (0..8)
            .map(|index| {
                let start = &start;
                scope.spawn(move || {
                    let rounds = || -> TestResult<Vec<Value>> {
                        let mut service = start(index)?;
                        let mut killed = Vec::new();
                        for round in 0..40u64 {
                            for (step, script) in
                                ["exit 0", "exit 0", "sleep 0.15"].iter().enumerate()
                            {
                                service.start_command(&json!({
                                    "id": 1000 + round * 3 + step as u64,
                                    "request": {
                                        "op": "spawn",
                                        "executionId": format!("{round}-{step}"),
                                        "command": "/bin/sh",
                                        "argv": ["-c", script],
                                        "cwd": "/",
                                        "env": {},
                                        "cols": 80,
                                        "rows": 24,
                                    },
                                }))?;
                            }
                            let exited = service.exited(&format!("{round}-2"))?;
                            if exited.get("exitCode").and_then(Value::as_i64) != Some(0) {
                                killed.push(exited);
                            }
                        }
                        Ok(killed)
                    };
                    rounds().map_err(|error| error.to_string())
                })
            })
            .collect();
        let mut killed = Vec::new();
        for service in services {
            killed.extend(service.join().map_err(|_| "a service thread panicked")??);
        }
        Ok(killed)
    })
}

trait StartsCommands {
    fn start_command(&mut self, envelope: &Value) -> TestResult;
    fn exited(&mut self, execution_id: &str) -> TestResult<Value>;
}

impl StartsCommands for Daemon {
    fn start_command(&mut self, envelope: &Value) -> TestResult {
        self.write_value(envelope)
    }

    fn exited(&mut self, execution_id: &str) -> TestResult<Value> {
        self.wait_event(execution_id, "exited")
    }
}

impl StartsCommands for V2Client {
    fn start_command(&mut self, envelope: &Value) -> TestResult {
        self.write_value(envelope)
    }

    fn exited(&mut self, execution_id: &str) -> TestResult<Value> {
        self.wait_event(execution_id, "exited")
    }
}

#[test]
fn a_starting_command_is_never_taken_for_an_orphan() -> TestResult {
    let killed = commands_killed_while_starting(|_| Ok(Box::new(Daemon::start()?)))?;
    assert!(killed.is_empty(), "killed while starting: {killed:?}");
    Ok(())
}

#[test]
fn v2_a_starting_command_is_never_taken_for_an_orphan() -> TestResult {
    let homes = (0..8)
        .map(|_| V2Home::new("v2-starting"))
        .collect::<TestResult<Vec<_>>>()?;
    let killed = commands_killed_while_starting(|index| {
        let home = homes.get(index).ok_or("no home for this service")?;
        let mut client = V2Client::start(home.path())?;
        client.attach(1, "host")?;
        Ok(Box::new(client))
    })?;
    assert!(killed.is_empty(), "killed while starting: {killed:?}");
    Ok(())
}

#[test]
fn retired_execution_is_dropped_and_answers_enoexecution() -> TestResult {
    // fd/registry hygiene: a retired execution must not stay registered, and
    // its pty master/pidfds must not accumulate across many short executions.
    let mut daemon = Daemon::start()?;
    let anchor = daemon.child.id();
    let daemon_pid = wait_for_child(anchor as i32, TIMEOUT)?;
    let baseline = open_fd_count(daemon_pid);

    for _ in 0..20 {
        let (execution_id, _pid) =
            daemon.spawn_exec("/bin/sh", &["-c", "exit 0"], "/", json!({}), 80, 24)?;
        daemon.wait_event(&execution_id, "exited")?;
        daemon.wait_event(&execution_id, "retired")?;
        let response = daemon.input(&execution_id, b"late")?;
        assert_enoexecution(&response);
        let response = daemon.close(&execution_id, "force")?;
        assert_enoexecution(&response);
    }
    // Let each stopped pty reader finish dropping its Arc<Execution>.
    thread::sleep(Duration::from_millis(300));
    let after = open_fd_count(daemon_pid);
    println!("daemon fd count: before={baseline} after={after}");
    assert!(
        after <= baseline.saturating_add(4),
        "retired executions leaked descriptors: before={baseline} after={after}"
    );
    Ok(())
}

#[test]
fn anchor_death_leaves_the_session_leader_serving() -> TestResult {
    // The anchor is the relay's direct child. Killing it must not take the
    // daemon down; stdin EOF must still retire the execution and exit.
    let mut daemon = Daemon::start()?;
    let anchor = daemon.child.id();
    let daemon_pid = wait_for_child(anchor as i32, TIMEOUT)?;
    let stat = read_proc_stat(daemon_pid).ok_or("daemon stat missing")?;
    assert_eq!(stat.ppid, anchor as i32);
    assert_eq!(
        stat.session, daemon_pid,
        "daemon must be a session leader in its own session"
    );
    assert_eq!(stat.pgrp, daemon_pid);

    let (execution_id, child_pid) =
        daemon.spawn_exec("/bin/sh", &["-c", "exec sleep 30"], "/", json!({}), 80, 24)?;
    unsafe {
        libc::kill(anchor as i32, libc::SIGKILL);
    }
    let _ = daemon.wait_exit(Duration::from_secs(3))?;
    assert!(
        !process_gone(daemon_pid),
        "daemon died with the relay anchor"
    );
    assert_ok(&daemon.close(&execution_id, "force")?);
    daemon.wait_event(&execution_id, "retired")?;
    assert!(process_gone(child_pid), "execution child survived");
    daemon.close_stdin();
    wait_pid_gone(daemon_pid, Duration::from_secs(5))?;
    Ok(())
}

#[test]
fn stdin_eof_retires_everything_and_exits_zero() -> TestResult {
    let mut daemon = Daemon::start()?;
    let (first_id, first_pid) =
        daemon.spawn_exec("/bin/sh", &["-c", "exec sleep 30"], "/", json!({}), 80, 24)?;
    let (second_id, second_pid) =
        daemon.spawn_exec("/bin/sh", &["-c", "exec sleep 30"], "/", json!({}), 80, 24)?;
    daemon.close_stdin();
    let status = daemon.wait_exit(Duration::from_secs(10))?;
    assert!(status.success(), "daemon exit status: {status}");
    assert!(
        process_gone(first_pid),
        "first leader survived ({first_id})"
    );
    assert!(
        process_gone(second_pid),
        "second leader survived ({second_id})"
    );
    Ok(())
}

#[test]
fn shutdown_retires_everything_and_exits_zero() -> TestResult {
    let mut daemon = Daemon::start()?;
    let (execution_id, pid) =
        daemon.spawn_exec("/bin/sh", &["-c", "exec sleep 30"], "/", json!({}), 80, 24)?;
    let response = daemon.request(json!({ "op": "shutdown" }))?;
    assert_ok(&response);
    daemon.wait_event(&execution_id, "exited")?;
    daemon.wait_event(&execution_id, "retired")?;
    let status = daemon.wait_exit(Duration::from_secs(10))?;
    assert!(status.success(), "daemon exit status: {status}");
    assert!(process_gone(pid), "leader {pid} survived shutdown");
    Ok(())
}

#[test]
fn unframed_stdin_garbage_is_host_death() -> TestResult {
    let mut daemon = Daemon::start()?;
    let (execution_id, pid) =
        daemon.spawn_exec("/bin/sh", &["-c", "exec sleep 30"], "/", json!({}), 80, 24)?;
    daemon.write_raw("this is not an ndjson frame\n")?;
    let status = daemon.wait_exit(Duration::from_secs(10))?;
    assert!(!status.success(), "garbage must fail closed, got {status}");
    assert!(
        process_gone(pid),
        "leader {pid} survived host death ({execution_id})"
    );
    Ok(())
}

#[test]
fn unknown_execution_ids_are_enoexecution() -> TestResult {
    let mut daemon = Daemon::start()?;
    for request in [
        json!({"op": "input", "executionId": "missing", "dataBase64": "aGk="}),
        json!({"op": "resize", "executionId": "missing", "cols": 80, "rows": 24}),
        json!({"op": "close", "executionId": "missing", "mode": "force"}),
    ] {
        let response = daemon.request(request)?;
        assert_eq!(
            response.get("ok").and_then(Value::as_bool),
            Some(false),
            "{response}"
        );
        assert_eq!(
            response
                .get("error")
                .and_then(|error| error.get("code"))
                .and_then(Value::as_str),
            Some("ENOEXECUTION"),
            "{response}"
        );
    }
    Ok(())
}

#[test]
fn spawn_failure_is_reported_without_an_execution() -> TestResult {
    let mut daemon = Daemon::start()?;
    let response = daemon.request(json!({
        "op": "spawn",
        "command": "/definitely/not/a/real/binary",
        "argv": [],
        "cwd": "/",
        "env": {},
        "cols": 80,
        "rows": 24,
    }))?;
    assert_eq!(
        response.get("ok").and_then(Value::as_bool),
        Some(false),
        "{response}"
    );
    assert_eq!(
        response
            .get("error")
            .and_then(|error| error.get("code"))
            .and_then(Value::as_str),
        Some("EINVAL"),
        "{response}"
    );
    Ok(())
}

#[test]
fn protocol_version_mismatch_fails_closed() -> TestResult {
    let mut daemon = Daemon::start()?;
    let response = daemon.request_envelope(
        json!({
            "id": 7,
            "protocolVersion": 2,
            "request": { "op": "shutdown" },
        }),
        7,
    )?;
    assert_eq!(
        response.get("ok").and_then(Value::as_bool),
        Some(false),
        "{response}"
    );
    assert_eq!(
        response
            .get("error")
            .and_then(|error| error.get("code"))
            .and_then(Value::as_str),
        Some("EPROTOCOL"),
        "{response}"
    );
    let status = daemon.wait_exit(Duration::from_secs(10))?;
    assert!(
        !status.success(),
        "version mismatch must fail closed, got {status}"
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// W3 protocol v2 continuity harness
// ---------------------------------------------------------------------------

/// One launcher connection. The detached daemon outlives it; a fresh client
/// started against the same home re-attaches to the same daemon.
struct V2Client {
    home: PathBuf,
    child: Child,
    stdin: Option<ChildStdin>,
    lines: Receiver<Value>,
    events: VecDeque<Value>,
    next_id: u64,
}

impl V2Client {
    fn start(home: &Path) -> TestResult<Self> {
        // The shipped lease is 30s; the suite uses a generous seam so slow
        // hosts do not retire a healthy execution mid-test. Lease-specific
        // tests pass their own short value to the first launcher.
        Self::start_with_env(home, Some(120_000), &[])
    }

    fn start_with_lease(home: &Path, lease_ms: Option<u64>) -> TestResult<Self> {
        Self::start_with_env(home, lease_ms, &[])
    }

    fn start_with_env(
        home: &Path,
        lease_ms: Option<u64>,
        extra_env: &[(&str, &str)],
    ) -> TestResult<Self> {
        let mut command = Command::new(env!("CARGO_BIN_EXE_poracode-wslexec"));
        command
            .arg("--serve-v2")
            .env("HOME", home)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(lease_ms) = lease_ms {
            command.env("PORACODE_WSLEXEC_LEASE_MS", lease_ms.to_string());
        }
        for (key, value) in extra_env {
            command.env(key, value);
        }
        let mut child = command.spawn()?;
        let stdin = child.stdin.take().ok_or("v2 launcher stdin missing")?;
        let stdout = child.stdout.take().ok_or("v2 launcher stdout missing")?;
        if let Some(stderr) = child.stderr.take() {
            thread::spawn(move || {
                let mut reader = BufReader::new(stderr);
                let mut sink = [0u8; 4096];
                while reader.read(&mut sink).map(|read| read > 0).unwrap_or(false) {}
            });
        }
        // Read lines on a worker so a launcher blocked on the spawn lock (a
        // regression this suite guards) fails fast instead of hanging the test.
        let (tx, lines) = mpsc::channel();
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if let Ok(value) = serde_json::from_str::<Value>(line.trim())
                            && tx.send(value).is_err()
                        {
                            break;
                        }
                    }
                }
            }
        });
        let hello = match lines.recv_timeout(TIMEOUT) {
            Ok(value) => value,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("v2 hello was not bridged within {TIMEOUT:?}: {error}").into());
            }
        };
        assert_eq!(
            hello.get("helper").and_then(Value::as_str),
            Some("poracode-wslexec"),
            "unexpected v2 hello: {hello}"
        );
        assert_eq!(
            hello.get("protocolVersion").and_then(Value::as_u64),
            Some(2),
            "unexpected v2 hello: {hello}"
        );
        assert!(
            hello
                .get("executorInstanceId")
                .and_then(Value::as_str)
                .is_some_and(|id| id.len() == 36),
            "hello must carry the executor instance id: {hello}"
        );
        Ok(Self {
            home: home.to_path_buf(),
            child,
            stdin: Some(stdin),
            lines,
            events: VecDeque::new(),
            next_id: 1,
        })
    }

    fn write_value(&mut self, value: &Value) -> TestResult {
        let stdin = self.stdin.as_mut().ok_or("v2 stdin is closed")?;
        writeln!(stdin, "{value}")?;
        stdin.flush()?;
        Ok(())
    }

    fn next_line(&self, timeout: Duration) -> TestResult<Value> {
        match self.lines.recv_timeout(timeout) {
            Ok(value) => Ok(value),
            Err(mpsc::RecvTimeoutError::Timeout) => Err("timed out waiting for v2 output".into()),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err("v2 stdout closed".into()),
        }
    }

    fn request(&mut self, request: Value) -> TestResult<Value> {
        let id = self.next_id;
        self.next_id = self.next_id.saturating_add(1);
        self.write_value(&json!({ "id": id, "request": request }))?;
        self.wait_response(id)
    }

    fn request_envelope(&mut self, envelope: Value, id: u64) -> TestResult<Value> {
        self.write_value(&envelope)?;
        self.wait_response(id)
    }

    fn wait_response(&mut self, id: u64) -> TestResult<Value> {
        loop {
            if let Some(index) = self
                .events
                .iter()
                .position(|value| value.get("id").and_then(Value::as_u64) == Some(id))
            {
                return self
                    .events
                    .remove(index)
                    .ok_or("buffered response vanished".into());
            }
            let value = self.next_line(TIMEOUT)?;
            self.events.push_back(value);
        }
    }

    fn attach(&mut self, epoch: u64, incarnation: &str) -> TestResult<Value> {
        let response = self.request(json!({
            "op": "attach",
            "protocolVersion": 2,
            "epoch": epoch,
            "incarnation": incarnation,
        }))?;
        assert_ok(&response);
        response
            .get("result")
            .cloned()
            .ok_or_else(|| "attach response has no result".into())
    }

    fn wait_event(&mut self, execution_id: &str, kind: &str) -> TestResult<Value> {
        let deadline = Instant::now() + TIMEOUT;
        loop {
            let index = self.events.iter().position(|value| {
                value.get("event").and_then(Value::as_str) == Some(kind)
                    && value.get("executionId").and_then(Value::as_str) == Some(execution_id)
            });
            if let Some(index) = index
                && let Some(value) = self.events.remove(index)
            {
                return Ok(value);
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(format!("timed out waiting for {kind} on {execution_id}").into());
            }
            let value = self.next_line(remaining)?;
            self.events.push_back(value);
        }
    }

    /// Kill the launcher only. The detached daemon and executions survive.
    fn kill_launcher(&mut self) {
        self.stdin.take();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }

    fn daemon_pid(&self) -> TestResult<i32> {
        let path = self
            .home
            .join(".poracode")
            .join("wslexec")
            .join("daemon.pid");
        let text = std::fs::read_to_string(path)?;
        Ok(text.trim().parse::<i32>()?)
    }
}

impl Drop for V2Client {
    fn drop(&mut self) {
        self.stdin.take();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// A temp HOME whose detached daemon is killed when the test scope ends.
struct V2Home {
    temp: TempDir,
}

impl V2Home {
    fn new(tag: &str) -> TestResult<Self> {
        Ok(Self {
            temp: TempDir::new(tag)?,
        })
    }

    fn path(&self) -> &Path {
        self.temp.path()
    }
}

impl Drop for V2Home {
    fn drop(&mut self) {
        stop_daemon(self.temp.path());
    }
}

fn stop_daemon(home: &Path) {
    let pidfile = home.join(".poracode").join("wslexec").join("daemon.pid");
    let Ok(text) = std::fs::read_to_string(pidfile) else {
        return;
    };
    let Ok(pid) = text.trim().parse::<i32>() else {
        return;
    };
    let cmdline = std::fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
    if !String::from_utf8_lossy(&cmdline).contains("--daemon-v2") {
        return;
    }
    unsafe {
        libc::kill(pid, libc::SIGKILL);
    }
    thread::sleep(Duration::from_millis(100));
}

fn v2_spawn(
    client: &mut V2Client,
    execution_id: &str,
    command: &str,
    argv: &[&str],
) -> TestResult<(String, i32)> {
    let response = client.request(json!({
        "op": "spawn",
        "executionId": execution_id,
        "command": command,
        "argv": argv,
        "cwd": "/",
        "env": {},
        "cols": 80,
        "rows": 24,
    }))?;
    assert!(
        response
            .pointer("/result/streamGenerationId")
            .and_then(Value::as_str)
            .is_some_and(|generation| generation.len() == 36),
        "v2 spawn must report its stream generation: {response}"
    );
    spawn_result(&response)
}

fn spawn_sleep(client: &mut V2Client, execution_id: &str) -> TestResult<(String, i32)> {
    v2_spawn(client, execution_id, "/bin/sh", &["-c", "exec sleep 30"])
}

fn spawn_constant(
    client: &mut V2Client,
    execution_id: &str,
    bytes: &[u8],
    linger: bool,
) -> TestResult<(String, i32)> {
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    let script = if linger {
        format!("stty -opost -echo; printf '%s' '{encoded}' | base64 -d; exec sleep 30")
    } else {
        format!("stty -opost -echo; printf '%s' '{encoded}' | base64 -d")
    };
    v2_spawn(client, execution_id, "/bin/sh", &["-c", &script])
}

fn spawn_continuous(client: &mut V2Client, execution_id: &str) -> TestResult<(String, i32)> {
    v2_spawn(
        client,
        execution_id,
        "/bin/sh",
        &["-c", "stty -opost -echo; exec yes ABCDEFGH"],
    )
}

const CONTINUOUS_PATTERN: &[u8] = b"ABCDEFGH\n";

fn inventory_items(attach: &Value) -> &[Value] {
    attach
        .get("inventory")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn inventory_item<'a>(attach: &'a Value, execution_id: &str) -> Option<&'a Value> {
    inventory_items(attach)
        .iter()
        .find(|item| item.get("executionId").and_then(Value::as_str) == Some(execution_id))
}

fn v2_output_for(value: &Value, execution_id: &str) -> bool {
    is_output_for(value, execution_id) && value.get("from").is_some() && value.get("to").is_some()
}

/// Collect positional output events for one execution in ascending order,
/// asserting the byte positions are contiguous, until `end` is covered.
fn collect_output_to(client: &mut V2Client, execution_id: &str, end: u64) -> TestResult<Vec<u8>> {
    let mut bytes = Vec::new();
    let mut expected: Option<u64> = None;
    loop {
        if let Some(index) = client
            .events
            .iter()
            .position(|value| v2_output_for(value, execution_id))
        {
            let value = client.events.remove(index).ok_or("output event vanished")?;
            let from = value
                .get("from")
                .and_then(Value::as_u64)
                .ok_or("v2 output missing from")?;
            let to = value
                .get("to")
                .and_then(Value::as_u64)
                .ok_or("v2 output missing to")?;
            if let Some(previous) = expected {
                assert_eq!(from, previous, "output gap or overlap at byte {from}");
            }
            let encoded = value
                .get("dataBase64")
                .and_then(Value::as_str)
                .ok_or("v2 output missing dataBase64")?;
            let chunk = base64::engine::general_purpose::STANDARD.decode(encoded)?;
            assert_eq!(
                chunk.len() as u64,
                to.saturating_sub(from),
                "position range does not match the payload"
            );
            bytes.extend_from_slice(&chunk);
            expected = Some(to);
            if to >= end {
                return Ok(bytes);
            }
            continue;
        }
        let value = client.next_line(TIMEOUT)?;
        client.events.push_back(value);
    }
}

fn assert_pattern(bytes: &[u8], start: u64) {
    for (offset, byte) in bytes.iter().enumerate() {
        let position = start.saturating_add(offset as u64);
        let expected = CONTINUOUS_PATTERN[position as usize % CONTINUOUS_PATTERN.len()];
        assert_eq!(
            *byte, expected,
            "byte mismatch at absolute position {position}"
        );
    }
}

fn readopt(
    client: &mut V2Client,
    execution_id: &str,
    high_water: u64,
    generation: &str,
) -> TestResult<Value> {
    let response = client.request(json!({
        "op": "readopt",
        "executionId": execution_id,
        "highWater": high_water,
        "streamGenerationId": generation,
    }))?;
    assert_ok(&response);
    response
        .get("result")
        .cloned()
        .ok_or_else(|| "readopt response has no result".into())
}

fn ack(client: &mut V2Client, execution_id: &str, high_water: u64) -> TestResult<Value> {
    let response = client.request(json!({
        "op": "output-ack",
        "executionId": execution_id,
        "highWater": high_water,
    }))?;
    assert_ok(&response);
    Ok(response)
}

fn daemon_fd_count(pid: i32) -> usize {
    open_fd_count(pid)
}

fn daemon_rss_kb(pid: i32) -> Option<u64> {
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            return rest
                .trim()
                .trim_end_matches("kB")
                .trim()
                .parse::<u64>()
                .ok();
        }
    }
    None
}

#[test]
fn v2_attach_fences_stale_connections_and_inventory_tracks_running() -> TestResult {
    let home = V2Home::new("v2-fence")?;
    let mut first = V2Client::start(home.path())?;
    let attach = first.attach(1, "inc-1")?;
    assert!(
        attach
            .get("executorInstanceId")
            .and_then(Value::as_str)
            .is_some()
    );
    assert!(inventory_items(&attach).is_empty());

    let (execution_id, _pid) = spawn_sleep(&mut first, "fence-exec")?;
    let mut second = V2Client::start(home.path())?;
    let attach2 = second.attach(2, "inc-2")?;
    let item = inventory_item(&attach2, &execution_id).ok_or("execution missing from inventory")?;
    assert_eq!(item.get("state").and_then(Value::as_str), Some("running"));
    assert!(item.get("pid").and_then(Value::as_i64).is_some());
    let generation = item
        .get("streamGenerationId")
        .and_then(Value::as_str)
        .ok_or("inventory missing streamGenerationId")?
        .to_string();
    assert_eq!(item.get("retainedFrom").and_then(Value::as_u64), Some(0));

    let fenced = first.request(json!({
        "op": "input",
        "executionId": execution_id,
        "dataBase64": base64::engine::general_purpose::STANDARD.encode(b"hi"),
    }))?;
    assert_eq!(
        fenced.pointer("/error/code").and_then(Value::as_str),
        Some("EFENCED"),
        "{fenced}"
    );
    let stale = first.request(json!({
        "op": "attach",
        "protocolVersion": 2,
        "epoch": 1,
        "incarnation": "stale",
    }))?;
    assert_eq!(
        stale.pointer("/error/code").and_then(Value::as_str),
        Some("EFENCED"),
        "{stale}"
    );

    let readopted = readopt(&mut second, &execution_id, 0, &generation)?;
    assert_eq!(
        readopted.get("verdict").and_then(Value::as_str),
        Some("preserved")
    );
    assert_ok(&second.request(json!({
        "op": "close",
        "executionId": execution_id,
        "mode": "force",
    }))?);
    second.wait_event(&execution_id, "exited")?;
    second.wait_event(&execution_id, "retired")?;
    Ok(())
}

#[test]
fn v2_output_positions_and_acknowledgement_release() -> TestResult {
    let home = V2Home::new("v2-ack")?;
    let mut client = V2Client::start(home.path())?;
    client.attach(1, "ack-inc")?;
    let fixture = "prefix héllo €uro 終わり\n".as_bytes().to_vec();
    let (execution_id, _pid) = spawn_constant(&mut client, "ack-exec", &fixture, true)?;
    let bytes = collect_output_to(&mut client, &execution_id, fixture.len() as u64)?;
    assert_eq!(bytes, fixture, "positional output is not byte-exact");

    let attach = client.attach(1, "ack-inventory")?;
    let item = inventory_item(&attach, &execution_id).ok_or("execution missing from inventory")?;
    assert_eq!(item.get("retainedFrom").and_then(Value::as_u64), Some(0));
    assert_eq!(
        item.get("retainedTo").and_then(Value::as_u64),
        Some(fixture.len() as u64)
    );

    // "prefix héllo" is a complete UTF-8 boundary (13 bytes).
    let boundary = "prefix héllo".len() as u64;
    ack(&mut client, &execution_id, boundary)?;
    let attach = client.attach(1, "ack-inventory-2")?;
    let item = inventory_item(&attach, &execution_id).ok_or("execution missing after ack")?;
    assert_eq!(
        item.get("retainedFrom").and_then(Value::as_u64),
        Some(boundary)
    );
    assert_eq!(
        item.get("retainedTo").and_then(Value::as_u64),
        Some(fixture.len() as u64)
    );

    ack(&mut client, &execution_id, fixture.len() as u64)?;
    let attach = client.attach(1, "ack-inventory-3")?;
    let item = inventory_item(&attach, &execution_id).ok_or("execution missing after full ack")?;
    assert_eq!(
        item.get("retainedFrom").and_then(Value::as_u64),
        Some(fixture.len() as u64)
    );
    assert_eq!(
        item.get("retainedTo").and_then(Value::as_u64),
        Some(fixture.len() as u64)
    );
    assert_ok(&client.request(json!({
        "op": "close",
        "executionId": execution_id,
        "mode": "force",
    }))?);
    Ok(())
}

#[test]
fn v2_readopt_replays_partial_utf8_sequence_exactly() -> TestResult {
    let home = V2Home::new("v2-readopt-utf8")?;
    let mut first = V2Client::start(home.path())?;
    first.attach(1, "utf8-a")?;
    let fixture = b"head-\xe2\x82\xac-mid-\xf0\x9f\x98\x80-tail\n".to_vec();
    let euro_start = fixture
        .iter()
        .position(|byte| *byte == 0xE2)
        .ok_or("fixture has no euro lead byte")?;
    let split = (euro_start + 1) as u64; // inside the 3-byte UTF-8 sequence
    let (execution_id, _pid) = spawn_constant(&mut first, "utf8-exec", &fixture, true)?;
    let bytes = collect_output_to(&mut first, &execution_id, fixture.len() as u64)?;
    assert_eq!(bytes, fixture);
    first.kill_launcher();

    let mut second = V2Client::start(home.path())?;
    let attach = second.attach(2, "utf8-b")?;
    let item = inventory_item(&attach, &execution_id).ok_or("execution missing after detach")?;
    let generation = item
        .get("streamGenerationId")
        .and_then(Value::as_str)
        .ok_or("missing generation")?
        .to_string();
    assert_eq!(
        item.get("retainedTo").and_then(Value::as_u64),
        Some(fixture.len() as u64)
    );
    let response = readopt(&mut second, &execution_id, split, &generation)?;
    assert_eq!(
        response.get("verdict").and_then(Value::as_str),
        Some("preserved")
    );
    assert_eq!(
        response.get("retainedFrom").and_then(Value::as_u64),
        Some(0)
    );
    assert_eq!(
        response.get("retainedTo").and_then(Value::as_u64),
        Some(fixture.len() as u64)
    );
    let replay = collect_output_to(&mut second, &execution_id, fixture.len() as u64)?;
    assert_eq!(
        replay,
        fixture.get(split as usize..).ok_or("split out of range")?,
        "readopt replay is not byte-exact at the mid-sequence seam"
    );
    ack(&mut second, &execution_id, fixture.len() as u64)?;
    Ok(())
}

#[test]
fn v2_readopt_replaces_on_generation_mismatch_and_host_rollback() -> TestResult {
    let home = V2Home::new("v2-readopt-replace")?;
    let mut first = V2Client::start(home.path())?;
    first.attach(1, "replace-a")?;
    let fixture = b"0123456789-abcdefghij\n".to_vec();
    let (execution_id, _pid) = spawn_constant(&mut first, "replace-exec", &fixture, true)?;
    collect_output_to(&mut first, &execution_id, fixture.len() as u64)?;
    first.kill_launcher();

    let mut second = V2Client::start(home.path())?;
    let attach = second.attach(2, "replace-b")?;
    let item = inventory_item(&attach, &execution_id).ok_or("execution missing")?;
    let generation = item
        .get("streamGenerationId")
        .and_then(Value::as_str)
        .ok_or("missing generation")?
        .to_string();

    // Generation mismatch: replacement, replay from max(H, F).
    let split = 7u64;
    let replaced = readopt(
        &mut second,
        &execution_id,
        split,
        "00000000-0000-4000-8000-000000000000",
    )?;
    assert_eq!(
        replaced.get("verdict").and_then(Value::as_str),
        Some("replaced")
    );
    let fresh_generation = replaced
        .get("streamGenerationId")
        .and_then(Value::as_str)
        .ok_or("replacement missing generation")?
        .to_string();
    assert_ne!(fresh_generation, generation);
    let replay = collect_output_to(&mut second, &execution_id, fixture.len() as u64)?;
    assert_eq!(
        replay,
        fixture.get(split as usize..).ok_or("split out of range")?
    );

    // Host rollback behind the retained floor: F > H forces replacement and
    // the replay starts at F (the executor cannot fabricate bytes it lost).
    let floor = 5u64;
    ack(&mut second, &execution_id, floor)?;
    let rollback = readopt(&mut second, &execution_id, 2, &fresh_generation)?;
    assert_eq!(
        rollback.get("verdict").and_then(Value::as_str),
        Some("replaced")
    );
    assert_eq!(
        rollback.get("retainedFrom").and_then(Value::as_u64),
        Some(floor)
    );
    let replay = collect_output_to(&mut second, &execution_id, fixture.len() as u64)?;
    assert_eq!(
        replay,
        fixture.get(floor as usize..).ok_or("floor out of range")?
    );

    // A preserved readopt at the retained floor replays the same exact tail.
    let preserved = readopt(
        &mut second,
        &execution_id,
        floor,
        rollback
            .get("streamGenerationId")
            .and_then(Value::as_str)
            .ok_or("rollback missing generation")?,
    )?;
    assert_eq!(
        preserved.get("verdict").and_then(Value::as_str),
        Some("preserved")
    );
    let replay = collect_output_to(&mut second, &execution_id, fixture.len() as u64)?;
    assert_eq!(
        replay,
        fixture.get(floor as usize..).ok_or("floor out of range")?
    );
    Ok(())
}

#[test]
fn v2_retention_suspends_reads_until_acknowledged() -> TestResult {
    let home = V2Home::new("v2-retention")?;
    let mut client = V2Client::start(home.path())?;
    client.attach(1, "ret-a")?;
    let (execution_id, _pid) = spawn_continuous(&mut client, "ret-exec")?;
    let cap = 4 * 1024 * 1024;

    let deadline = Instant::now() + Duration::from_secs(15);
    let mut last = 0u64;
    let mut stable = 0u32;
    let retained_from = loop {
        let attach = client.attach(1, "ret-poll")?;
        let item = inventory_item(&attach, &execution_id).ok_or("execution missing")?;
        let from = item
            .get("retainedFrom")
            .and_then(Value::as_u64)
            .ok_or("missing retainedFrom")?;
        let to = item
            .get("retainedTo")
            .and_then(Value::as_u64)
            .ok_or("missing retainedTo")?;
        assert!(
            to.saturating_sub(from) <= (cap + 8192) as u64,
            "retention exceeded the per-execution cap: {from}..{to}"
        );
        if to == last {
            stable = stable.saturating_add(1);
        } else {
            stable = 0;
        }
        last = to;
        if stable >= 3 && to > 3 * 1024 * 1024 {
            break from;
        }
        assert!(
            Instant::now() < deadline,
            "retention never filled and suspended: {from}..{to}"
        );
        thread::sleep(Duration::from_millis(100));
    };
    // Suspended: the retained end stays put while unacknowledged.
    thread::sleep(Duration::from_millis(400));
    let attach = client.attach(1, "ret-suspended")?;
    let item = inventory_item(&attach, &execution_id).ok_or("execution missing")?;
    assert_eq!(
        item.get("retainedTo").and_then(Value::as_u64),
        Some(last),
        "suspended pty reads kept appending"
    );

    // Acknowledge a prefix; the reader resumes and retention grows again.
    ack(&mut client, &execution_id, retained_from + 1024 * 1024)?;
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let attach = client.attach(1, "ret-resume")?;
        let item = inventory_item(&attach, &execution_id).ok_or("execution missing")?;
        let to = item
            .get("retainedTo")
            .and_then(Value::as_u64)
            .ok_or("missing retainedTo")?;
        if to > last {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "retention did not resume after acknowledgement"
        );
        thread::sleep(Duration::from_millis(100));
    }
    assert_ok(&client.request(json!({
        "op": "close",
        "executionId": execution_id,
        "mode": "force",
    }))?);
    Ok(())
}

#[test]
fn v2_final_record_collects_and_releases_after_ack() -> TestResult {
    let home = V2Home::new("v2-final")?;
    let mut first = V2Client::start(home.path())?;
    first.attach(1, "final-a")?;
    let fixture = b"final-tail-\xe2\x82\xac\n".to_vec();
    let encoded = base64::engine::general_purpose::STANDARD.encode(&fixture);
    let script = format!("stty -opost -echo; sleep 0.4; printf '%s' '{encoded}' | base64 -d");
    let (execution_id, _pid) = v2_spawn(&mut first, "final-exec", "/bin/sh", &["-c", &script])?;
    first.kill_launcher();
    thread::sleep(Duration::from_millis(1200));

    let mut second = V2Client::start(home.path())?;
    let attach = second.attach(2, "final-b")?;
    let item = inventory_item(&attach, &execution_id).ok_or("final record missing")?;
    assert_eq!(item.get("state").and_then(Value::as_str), Some("retired"));
    assert_eq!(item.get("retired").and_then(Value::as_bool), Some(true));
    assert_eq!(item.get("exitCode").and_then(Value::as_i64), Some(0));
    let to = item
        .get("retainedTo")
        .and_then(Value::as_u64)
        .ok_or("final record missing retainedTo")?;
    assert_eq!(
        item.get("retainedFrom").and_then(Value::as_u64),
        Some(0),
        "unacknowledged final output must start at zero"
    );

    let response = second.request(json!({
        "op": "collect-final",
        "executionId": execution_id,
    }))?;
    assert_ok(&response);
    let final_bytes = collect_output_to(&mut second, &execution_id, to)?;
    assert_eq!(final_bytes, fixture);
    let exited = second.wait_event(&execution_id, "exited")?;
    assert_eq!(exited.get("exitCode").and_then(Value::as_i64), Some(0));
    second.wait_event(&execution_id, "retired")?;

    ack(&mut second, &execution_id, to)?;
    thread::sleep(Duration::from_millis(150));
    let attach = second.attach(2, "final-c")?;
    assert!(
        inventory_item(&attach, &execution_id).is_none(),
        "released final record still appears in the inventory"
    );
    Ok(())
}

#[test]
fn v2_launcher_death_keeps_output_and_reattach_is_byte_exact() -> TestResult {
    let home = V2Home::new("v2-launcher-death")?;
    let mut first = V2Client::start(home.path())?;
    first.attach(1, "death-a")?;
    let (execution_id, _pid) = spawn_continuous(&mut first, "death-exec")?;
    let collected = collect_output_to(&mut first, &execution_id, 100_000)?;
    let end = collected.len() as u64;
    assert!(end >= 100_000);
    assert_pattern(&collected, 0);
    first.kill_launcher();
    thread::sleep(Duration::from_millis(300));

    let mut second = V2Client::start(home.path())?;
    let attach = second.attach(2, "death-b")?;
    let item = inventory_item(&attach, &execution_id).ok_or("execution lost with the launcher")?;
    assert_eq!(item.get("state").and_then(Value::as_str), Some("running"));
    let to = item
        .get("retainedTo")
        .and_then(Value::as_u64)
        .ok_or("missing retainedTo")?;
    assert!(to > end, "output did not continue while detached: {to}");
    let generation = item
        .get("streamGenerationId")
        .and_then(Value::as_str)
        .ok_or("missing generation")?;
    let response = readopt(&mut second, &execution_id, end, generation)?;
    assert_eq!(
        response.get("verdict").and_then(Value::as_str),
        Some("preserved")
    );
    let replay_end = response
        .get("retainedTo")
        .and_then(Value::as_u64)
        .ok_or("readopt missing retainedTo")?;
    let replay = collect_output_to(&mut second, &execution_id, replay_end)?;
    assert_eq!(replay.len() as u64, replay_end - end);
    assert_pattern(&replay, end);
    ack(&mut second, &execution_id, replay_end)?;
    assert_ok(&second.request(json!({
        "op": "close",
        "executionId": execution_id,
        "mode": "force",
    }))?);
    Ok(())
}

#[test]
fn v2_attach_detach_soak_keeps_daemon_fds_and_memory_flat() -> TestResult {
    let home = V2Home::new("v2-soak")?;
    let mut client = V2Client::start(home.path())?;
    client.attach(1, "soak-a")?;
    let (execution_id, _pid) = spawn_continuous(&mut client, "soak-exec")?;
    let daemon_pid = client.daemon_pid()?;
    thread::sleep(Duration::from_millis(200));
    let baseline_fds = daemon_fd_count(daemon_pid);
    let baseline_rss = daemon_rss_kb(daemon_pid).unwrap_or(0);
    let mut cursor = collect_output_to(&mut client, &execution_id, 64 * 1024)?.len() as u64;

    let mut epoch = 2u64;
    for cycle in 0..5 {
        let target = cursor + 64 * 1024;
        let bytes = collect_output_to(&mut client, &execution_id, target)?;
        assert_pattern(&bytes, cursor);
        cursor = cursor.saturating_add(bytes.len() as u64);
        client.kill_launcher();
        thread::sleep(Duration::from_millis(100));
        let mut next = V2Client::start(home.path())?;
        let attach = next.attach(epoch, &format!("soak-{cycle}"))?;
        let item = inventory_item(&attach, &execution_id).ok_or("execution lost during soak")?;
        let to = item
            .get("retainedTo")
            .and_then(Value::as_u64)
            .ok_or("missing retainedTo")?;
        assert!(to >= cursor, "retention moved backwards: {to} < {cursor}");
        let generation = item
            .get("streamGenerationId")
            .and_then(Value::as_str)
            .ok_or("missing generation")?
            .to_string();
        let response = readopt(&mut next, &execution_id, cursor, &generation)?;
        assert_eq!(
            response.get("verdict").and_then(Value::as_str),
            Some("preserved")
        );
        let replay_end = response
            .get("retainedTo")
            .and_then(Value::as_u64)
            .ok_or("readopt missing retainedTo")?;
        let replay = collect_output_to(&mut next, &execution_id, replay_end)?;
        assert_eq!(replay.len() as u64, replay_end - cursor);
        assert_pattern(&replay, cursor);
        ack(&mut next, &execution_id, replay_end)?;
        cursor = replay_end;
        thread::sleep(Duration::from_millis(150));
        let fds = daemon_fd_count(daemon_pid);
        let rss = daemon_rss_kb(daemon_pid).unwrap_or(0);
        assert!(
            fds <= baseline_fds.saturating_add(8),
            "daemon fd count grew during attach/detach soak: {baseline_fds} -> {fds}"
        );
        assert!(
            rss <= baseline_rss.saturating_add(16 * 1024),
            "daemon RSS grew during attach/detach soak: {baseline_rss} -> {rss} kB"
        );
        client = next;
        epoch = epoch.saturating_add(1);
    }
    assert_ok(&client.request(json!({
        "op": "close",
        "executionId": execution_id,
        "mode": "force",
    }))?);
    Ok(())
}

#[test]
fn v2_cross_version_mating_is_refused_with_eprotocol() -> TestResult {
    let home = V2Home::new("v2-cross-version")?;
    let mut client = V2Client::start(home.path())?;
    let response = client.request_envelope(
        json!({
            "id": 1,
            "protocolVersion": 1,
            "request": { "op": "shutdown" },
        }),
        1,
    )?;
    assert_eq!(
        response.pointer("/error/code").and_then(Value::as_str),
        Some("EPROTOCOL"),
        "{response}"
    );

    // A v1 client sends the v1 vocabulary without an attach; the v2 daemon
    // refuses the mating explicitly rather than fencing it.
    let mut unattached = V2Client::start(home.path())?;
    let response = unattached.request(json!({
        "op": "spawn",
        "executionId": "v1-shape",
        "command": "/bin/true",
        "argv": [],
        "cwd": "/",
        "env": {},
        "cols": 80,
        "rows": 24,
    }))?;
    assert_eq!(
        response.pointer("/error/code").and_then(Value::as_str),
        Some("EPROTOCOL"),
        "{response}"
    );

    let mut second = V2Client::start(home.path())?;
    let response = second.request(json!({
        "op": "attach",
        "protocolVersion": 1,
        "epoch": 1,
        "incarnation": "v1",
    }))?;
    assert_eq!(
        response.pointer("/error/code").and_then(Value::as_str),
        Some("EPROTOCOL"),
        "{response}"
    );
    Ok(())
}

#[test]
fn v2_renew_acknowledges_live_leases() -> TestResult {
    let home = V2Home::new("v2-renew")?;
    let mut client = V2Client::start(home.path())?;
    client.attach(1, "renew-a")?;
    let (execution_id, _pid) = spawn_sleep(&mut client, "renew-exec")?;
    let response = client.request(json!({ "op": "renew" }))?;
    assert_ok(&response);
    thread::sleep(Duration::from_millis(250));
    let attach = client.attach(1, "renew-inventory")?;
    let item =
        inventory_item(&attach, &execution_id).ok_or("execution retired on lease silence")?;
    assert_eq!(item.get("state").and_then(Value::as_str), Some("running"));
    assert_ok(&client.request(json!({
        "op": "close",
        "executionId": execution_id,
        "mode": "force",
    }))?);
    Ok(())
}

#[test]
fn v2_orphan_retires_at_lease_expiry_with_final_record() -> TestResult {
    let home = V2Home::new("v2-lease-expiry")?;
    // Test seam: the shipped validity is 30s; 1s proves the same expiry path
    // without a 30-second wall-clock wait.
    let mut first = V2Client::start_with_lease(home.path(), Some(1000))?;
    first.attach(1, "expiry-a")?;
    let fixture = b"expired-tail\n".to_vec();
    let (execution_id, pid) = spawn_constant(&mut first, "expiry-exec", &fixture, true)?;
    collect_output_to(&mut first, &execution_id, fixture.len() as u64)?;
    first.kill_launcher();

    thread::sleep(Duration::from_millis(1200));
    let mut second = V2Client::start(home.path())?;
    let deadline = Instant::now() + Duration::from_secs(10);
    let (item, to) = loop {
        let attach = second.attach(2, "expiry-poll")?;
        if let Some(item) = inventory_item(&attach, &execution_id)
            && item.get("state").and_then(Value::as_str) == Some("retired")
        {
            let to = item
                .get("retainedTo")
                .and_then(Value::as_u64)
                .ok_or("expired final record missing retainedTo")?;
            break (item.clone(), to);
        }
        if Instant::now() >= deadline {
            return Err("lease expiry did not retire the orphaned execution".into());
        }
        thread::sleep(Duration::from_millis(200));
    };
    assert_eq!(item.get("retired").and_then(Value::as_bool), Some(true));
    assert_eq!(item.get("signal").and_then(Value::as_i64), Some(9));
    assert!(item.get("exitCode").is_none());
    assert!(
        process_gone(pid),
        "expired execution leader survived retirement"
    );
    assert_eq!(item.get("retainedFrom").and_then(Value::as_u64), Some(0));

    assert_ok(&second.request(json!({
        "op": "collect-final",
        "executionId": execution_id,
    }))?);
    let final_bytes = collect_output_to(&mut second, &execution_id, to)?;
    assert_eq!(final_bytes, fixture);
    second.wait_event(&execution_id, "retired")?;
    ack(&mut second, &execution_id, to)?;
    Ok(())
}

#[test]
fn v2_reattach_and_renew_within_lease_preserves_the_execution() -> TestResult {
    let home = V2Home::new("v2-lease-preserve")?;
    let mut first = V2Client::start_with_lease(home.path(), Some(3000))?;
    first.attach(1, "preserve-a")?;
    let (execution_id, pid) = spawn_sleep(&mut first, "preserve-exec")?;
    first.kill_launcher();
    thread::sleep(Duration::from_millis(200));

    let mut second = V2Client::start(home.path())?;
    let attach = second.attach(2, "preserve-b")?;
    let item = inventory_item(&attach, &execution_id)
        .ok_or("re-attach inside the lease window lost the execution")?;
    assert_eq!(item.get("state").and_then(Value::as_str), Some("running"));
    let generation = item
        .get("streamGenerationId")
        .and_then(Value::as_str)
        .ok_or("missing generation")?
        .to_string();
    let response = readopt(&mut second, &execution_id, 0, &generation)?;
    assert_eq!(
        response.get("verdict").and_then(Value::as_str),
        Some("preserved")
    );

    // The claim from readopt expires around t+3s. A live renew extends it,
    // so the execution must still be running after that original deadline.
    thread::sleep(Duration::from_millis(1500));
    assert_ok(&second.request(json!({ "op": "renew" }))?);
    thread::sleep(Duration::from_millis(2000));
    let attach = second.attach(2, "preserve-check")?;
    let item = inventory_item(&attach, &execution_id)
        .ok_or("execution retired despite a live renewed lease")?;
    assert_eq!(item.get("state").and_then(Value::as_str), Some("running"));
    assert!(!process_gone(pid), "preserved execution was retired");
    assert_ok(&second.request(json!({
        "op": "close",
        "executionId": execution_id,
        "mode": "force",
    }))?);
    Ok(())
}

#[test]
fn v2_live_exit_delivers_all_output_before_exited() -> TestResult {
    let home = V2Home::new("v2-exit-order")?;
    let mut client = V2Client::start(home.path())?;
    client.attach(1, "exit-order")?;
    // Larger than one pty buffer, so the leader is reaped while the reader is
    // still draining the kernel tail: exactly the window that used to emit
    // `exited` before the last output frames. Kept below MAX_ARG_STRLEN once
    // base64-expanded because the payload travels in the shell script argv.
    let payload = vec![b'Z'; 64 * 1024];
    let (execution_id, _pid) = spawn_constant(&mut client, "exit-order-exec", &payload, false)?;

    let mut received = Vec::new();
    let mut expected_from = 0u64;
    let exited = loop {
        let value = client.next_line(TIMEOUT)?;
        let event = value.get("event").and_then(Value::as_str);
        let same_execution =
            value.get("executionId").and_then(Value::as_str) == Some(execution_id.as_str());
        if same_execution && v2_output_for(&value, &execution_id) {
            let from = value
                .get("from")
                .and_then(Value::as_u64)
                .ok_or("v2 output missing from")?;
            let to = value
                .get("to")
                .and_then(Value::as_u64)
                .ok_or("v2 output missing to")?;
            assert_eq!(
                from, expected_from,
                "output gap or overlap while awaiting exit"
            );
            let encoded = value
                .get("dataBase64")
                .and_then(Value::as_str)
                .ok_or("v2 output missing dataBase64")?;
            let chunk = base64::engine::general_purpose::STANDARD.decode(encoded)?;
            assert_eq!(chunk.len() as u64, to.saturating_sub(from));
            received.extend_from_slice(&chunk);
            expected_from = to;
        } else if same_execution && event == Some("retired") {
            return Err("retired arrived before the exited event".into());
        } else if same_execution && event == Some("exited") {
            break value;
        }
    };
    assert_eq!(
        exited.get("exitCode").and_then(Value::as_i64),
        Some(0),
        "unexpected exit event: {exited}"
    );
    assert_eq!(
        received.len(),
        payload.len(),
        "not all output was delivered before the exited event"
    );
    assert_eq!(received, payload);

    // Nothing may follow `exited` on the live attachment.
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut retired = false;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        match client.next_line(remaining) {
            Ok(value)
                if value.get("executionId").and_then(Value::as_str)
                    == Some(execution_id.as_str())
                    && v2_output_for(&value, &execution_id) =>
            {
                return Err(format!("output arrived after exited: {value}").into());
            }
            Ok(value)
                if value.get("executionId").and_then(Value::as_str)
                    == Some(execution_id.as_str())
                    && value.get("event").and_then(Value::as_str) == Some("retired") =>
            {
                retired = true;
                break;
            }
            Ok(_) => {}
            Err(_) => break,
        }
    }
    assert!(retired, "retirement was not reported after the exit");
    Ok(())
}

#[test]
fn v2_lease_race_reattach_claim_survives_a_stale_expiry_decision() -> TestResult {
    let home = V2Home::new("v2-lease-race")?;
    // The daemon's lease validity is fixed by the spawning launcher. The force
    // delay widens the window between the sweep's expiry observation and the
    // worker's retirement decision so the re-claim below deterministically
    // lands inside it.
    let mut first = V2Client::start_with_env(
        home.path(),
        Some(1000),
        &[("PORACODE_WSLEXEC_FORCE_DELAY_MS", "1200")],
    )?;
    first.attach(1, "race-a")?;
    let (execution_id, pid) = spawn_sleep(&mut first, "race-exec")?;
    first.kill_launcher();
    // The lease expires ~1s after the claim; the 200ms sweep queues the stale
    // force well before this wake-up.
    thread::sleep(Duration::from_millis(1400));

    let mut second = V2Client::start(home.path())?;
    let attach = second.attach(2, "race-b")?;
    let item = inventory_item(&attach, &execution_id)
        .ok_or("stale expiry retired the execution before the re-claim")?;
    assert_eq!(item.get("state").and_then(Value::as_str), Some("running"));
    let generation = item
        .get("streamGenerationId")
        .and_then(Value::as_str)
        .ok_or("missing generation")?
        .to_string();
    let retained_to = item
        .get("retainedTo")
        .and_then(Value::as_u64)
        .ok_or("missing retainedTo")?;
    let response = readopt(&mut second, &execution_id, retained_to, &generation)?;
    assert_eq!(
        response.get("verdict").and_then(Value::as_str),
        Some("preserved")
    );

    // Keep the re-claimed lease alive across the stale job's re-validation
    // point (expiry observation + 1200ms delay), then prove survival.
    for _ in 0..12 {
        thread::sleep(Duration::from_millis(150));
        assert_ok(&second.request(json!({ "op": "renew" }))?);
    }
    assert!(
        !process_gone(pid),
        "a re-claimed execution was force-retired by a stale lease decision"
    );
    let check = second.attach(3, "race-check")?;
    let item = inventory_item(&check, &execution_id).ok_or("re-claimed execution vanished")?;
    assert_eq!(item.get("state").and_then(Value::as_str), Some("running"));
    // A fresh attachment starts unadopted; readopt again so the close's
    // exit/retirement events are routed on this connection.
    let generation = item
        .get("streamGenerationId")
        .and_then(Value::as_str)
        .ok_or("missing generation")?
        .to_string();
    let retained_to = item
        .get("retainedTo")
        .and_then(Value::as_u64)
        .ok_or("missing retainedTo")?;
    readopt(&mut second, &execution_id, retained_to, &generation)?;

    assert_ok(&second.request(json!({
        "op": "close",
        "executionId": execution_id,
        "mode": "force",
    }))?);
    second.wait_event(&execution_id, "retired")?;
    Ok(())
}

#[test]
fn v2_cold_start_launcher_lock_does_not_outlive_the_spawn_decision() -> TestResult {
    let home = V2Home::new("v2-launcher-lock")?;
    let path = home.path().to_path_buf();
    let first_path = path.clone();
    let first =
        thread::spawn(move || V2Client::start(&first_path).map_err(|error| error.to_string()));
    let second = thread::spawn(move || V2Client::start(&path).map_err(|error| error.to_string()));

    let mut first = first
        .join()
        .map_err(|_| "first launcher thread panicked")?
        .map_err(|error| -> Box<dyn std::error::Error> { error.into() })?;
    let mut second = second
        .join()
        .map_err(|_| "second launcher thread panicked")?
        .map_err(|error| -> Box<dyn std::error::Error> { error.into() })?;
    assert!(
        first.child.try_wait()?.is_none(),
        "the first launcher exited instead of staying bridged"
    );
    assert!(
        second.child.try_wait()?.is_none(),
        "the second launcher exited instead of bridging alongside the first"
    );

    // Both connections are usable while the other stays connected. The second
    // attach fences the first attachment without either bridge blocking.
    first.attach(1, "lock-a")?;
    let attach = second.attach(2, "lock-b")?;
    assert!(inventory_items(&attach).is_empty());
    Ok(())
}
