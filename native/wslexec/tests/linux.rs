//! Behavioral custody tests. These run inside a real Linux distro (the W2
//! harness copies the crate into WSL) and exercise the shipped binary over its
//! actual stdio protocol.

#![cfg(target_os = "linux")]

use std::collections::VecDeque;
use std::io::{BufRead as _, BufReader, Write as _};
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
    assert_eq!(value.get("arch").and_then(Value::as_str), Some("x64"));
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
        Some("EINVAL"),
        "{response}"
    );
    let status = daemon.wait_exit(Duration::from_secs(10))?;
    assert!(
        !status.success(),
        "version mismatch must fail closed, got {status}"
    );
    Ok(())
}
