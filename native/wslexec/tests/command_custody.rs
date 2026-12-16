//! Process-backed custody coverage for the private command protocol.
#![cfg(target_os = "linux")]

use std::{
    fs,
    io::{BufRead, BufReader, Write},
    process::{Child, ChildStdin, Command, Stdio},
    sync::mpsc::{self, Receiver},
    thread,
    time::{Duration, Instant},
};

use serde_json::{Value, json};

const TIMEOUT: Duration = Duration::from_secs(8);

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

struct CommandHelper {
    child: Child,
    stdin: Option<ChildStdin>,
    replies: Receiver<Value>,
}

impl CommandHelper {
    fn start() -> TestResult<Self> {
        let binary = std::env::var_os("PORACODE_WSLEXEC_TEST_BIN")
            .unwrap_or_else(|| env!("CARGO_BIN_EXE_poracode-wslexec").into());
        let mut child = Command::new(binary)
            .arg("--commands-v1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let stdin = child.stdin.take().ok_or("command helper stdin missing")?;
        let stdout = child.stdout.take().ok_or("command helper stdout missing")?;
        let (tx, replies) = mpsc::channel();
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                let Ok(value) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if tx.send(value).is_err() {
                    break;
                }
            }
        });
        let helper = Self {
            child,
            stdin: Some(stdin),
            replies,
        };
        let hello = helper.next_reply()?;
        assert_eq!(
            hello["helper"], "poracode-wslexec",
            "unexpected hello: {hello}"
        );
        assert_eq!(hello["protocolVersion"], 1, "unexpected hello: {hello}");
        assert_eq!(hello["mode"], "commands", "unexpected hello: {hello}");
        Ok(helper)
    }

    fn send(&mut self, request: &Value) -> TestResult {
        let stdin = self
            .stdin
            .as_mut()
            .ok_or("command helper stdin is closed")?;
        serde_json::to_writer(&mut *stdin, request)?;
        stdin.write_all(b"\n")?;
        stdin.flush()?;
        Ok(())
    }

    fn next_reply(&self) -> TestResult<Value> {
        self.replies
            .recv_timeout(TIMEOUT)
            .map_err(|error| format!("waiting for command helper response: {error}").into())
    }

    fn wait_for_exit(&mut self, timeout: Duration) -> TestResult<std::process::ExitStatus> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(status) = self.child.try_wait()? {
                return Ok(status);
            }
            if Instant::now() >= deadline {
                return Err("command helper did not exit after parent-pipe EOF".into());
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Drop for CommandHelper {
    fn drop(&mut self) {
        drop(self.stdin.take());
        if self.child.try_wait().ok().flatten().is_none() {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

#[test]
fn timeout_kills_detached_command_without_cancelling_siblings_and_eof_joins() -> TestResult {
    let root = std::env::temp_dir().join(format!("wslexec-command-custody-{}", std::process::id()));
    fs::create_dir(&root)?;
    let command =
        "setsid sh -c 'echo $$ > started; exec sleep 30' </dev/null >/dev/null 2>&1 & sleep 30";
    let cwd = root.to_string_lossy();
    let mut helper = CommandHelper::start()?;
    let request_a = json!({
        "id": "timeout-a",
        "op": "/v1/process/exec",
        "body": {
            "command": "sh",
            "cwd": cwd,
            "args": ["-c", command],
            "timeoutMs": 1_000,
            "loginEnv": false
        }
    });
    let request_b = json!({
        "id": "sibling-b",
        "op": "/v1/process/exec",
        "body": {
            "command": "sh",
            "cwd": std::env::current_dir()?.to_string_lossy(),
            "args": ["-c", "sleep 1.5; printf unaffected"],
            "timeoutMs": 4_000,
            "loginEnv": false
        }
    });
    helper.send(&request_a)?;
    helper.send(&request_b)?;

    let mut replies = Vec::new();
    for _ in 0..2 {
        replies.push(helper.next_reply()?);
    }
    let response_a = replies
        .iter()
        .find(|reply| reply["id"] == "timeout-a")
        .ok_or("timeout command response missing")?;
    assert_eq!(
        response_a["ok"], true,
        "timed command should report its result: {response_a}"
    );
    assert_eq!(
        response_a["data"]["timedOut"], true,
        "command A did not time out: {response_a}"
    );
    let response_b = replies
        .iter()
        .find(|reply| reply["id"] == "sibling-b")
        .ok_or("sibling command response missing")?;
    assert_eq!(
        response_b["ok"], true,
        "sibling command failed: {response_b}"
    );
    assert_eq!(response_b["data"]["stdout"], "unaffected");
    assert_eq!(
        helper.child.try_wait()?,
        None,
        "helper exited before stdin EOF"
    );

    let detached = fs::read_to_string(root.join("started"))?
        .trim()
        .parse::<u32>()?;
    assert!(
        !std::path::Path::new(&format!("/proc/{detached}")).exists(),
        "detached child was not reaped"
    );

    drop(helper.stdin.take());
    let status = helper.wait_for_exit(TIMEOUT)?;
    assert!(
        status.success(),
        "helper exited unsuccessfully after EOF: {status}"
    );
    fs::remove_dir_all(root)?;
    Ok(())
}
