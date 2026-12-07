#![cfg(windows)]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
use windows::Win32::System::Threading::{
    CreateEventW, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, SetEvent,
    WaitForSingleObject,
};
use windows::core::PCWSTR;

const NONCE: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const LEASE: &str = "3b241101-e2bb-4255-8caf-4136c566a962";
const EPOCH: &str = "3b241101-e2bb-4255-8caf-4136c566a963";
fn envelope(kind: &str, body: Value) -> Value {
    let mut result = body;
    for (key, value) in [
        ("v", json!(1)),
        ("nonce", json!(NONCE)),
        ("leaseId", json!(LEASE)),
        ("controlEpoch", json!(EPOCH)),
        ("executionGeneration", json!(1)),
        ("streamGeneration", json!(1)),
        ("type", json!(kind)),
    ] {
        result[key] = value;
    }
    result
}
fn test_environment() -> std::collections::BTreeMap<String, String> {
    [
        "SystemRoot",
        "windir",
        "ComSpec",
        "PATH",
        "PATHEXT",
        "TEMP",
        "TMP",
    ]
    .into_iter()
    .filter_map(|key| std::env::var(key).ok().map(|value| (key.to_owned(), value)))
    .collect()
}
struct Executor {
    child: Child,
    frames: Receiver<Value>,
}
impl Executor {
    fn new() -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_poracode-execd"))
            .args(["--serve", NONCE, LEASE, EPOCH])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let out = child.stdout.take().unwrap();
        let (tx, frames) = mpsc::channel();
        thread::spawn(move || {
            for line in BufReader::new(out).lines() {
                let Ok(line) = line else {
                    break;
                };
                let Ok(value) = serde_json::from_str(&line) else {
                    break;
                };
                if tx.send(value).is_err() {
                    break;
                }
            }
        });
        let mut result = Self { child, frames };
        let ready = result.next();
        assert_eq!(ready["type"], "ready");
        assert_eq!(ready["executorVersion"], "0.1.0");
        assert_eq!(ready["protocolVersion"], 1);
        assert!(
            ready["capabilities"]
                .as_array()
                .unwrap()
                .iter()
                .any(|c| c == "windows-conpty-v1")
        );
        result
    }
    fn send(&mut self, kind: &str, body: Value) {
        let stdin = self.child.stdin.as_mut().unwrap();
        writeln!(stdin, "{}", envelope(kind, body)).unwrap();
        stdin.flush().unwrap();
    }
    fn start(&mut self, command: &str) {
        self.start_program(
            "cmd.exe",
            vec![
                "/d".into(),
                "/q".into(),
                "/v:on".into(),
                "/c".into(),
                command.into(),
            ],
        );
    }
    fn start_program(&mut self, command: &str, args: Vec<String>) {
        self.send("start", json!({"command":command, "args":args, "cwd":std::env::current_dir().unwrap().to_string_lossy(), "env":test_environment(), "cols":80, "rows":24}));
    }
    fn next(&mut self) -> Value {
        let frame = self
            .frames
            .recv_timeout(Duration::from_secs(12))
            .expect("executor frame deadline");
        assert_eq!(frame["nonce"], NONCE);
        assert_eq!(frame["leaseId"], LEASE);
        assert_ne!(
            frame["type"], "error",
            "executor returned sanitized error: {frame}"
        );
        frame
    }
    fn started(&mut self) -> Value {
        let frame = self.next();
        assert_eq!(frame["type"], "started");
        if let Some(ticks) = frame.get("creationTicks") {
            assert!(ticks.as_str().unwrap().parse::<u64>().unwrap() > 0);
        }
        frame
    }
    fn drain(&mut self, mut cursor: u64) -> (Vec<u8>, Vec<String>) {
        let mut bytes = Vec::new();
        let mut kinds = Vec::new();
        loop {
            let frame = self.next();
            let kind = frame["type"].as_str().unwrap().to_owned();
            if kind == "output" {
                assert!(!kinds.iter().any(|k| k == "exited"));
                let chunk = STANDARD.decode(frame["data"].as_str().unwrap()).unwrap();
                assert!(chunk.len() <= 64 * 1024);
                assert_eq!(frame["fromByte"].as_u64().unwrap(), cursor);
                cursor += chunk.len() as u64;
                assert_eq!(frame["toByte"].as_u64().unwrap(), cursor);
                bytes.extend(chunk);
            }
            kinds.push(kind.clone());
            if kind == "retired" {
                return (bytes, kinds);
            }
        }
    }
    fn wait(&mut self) -> std::process::ExitStatus {
        let limit = Instant::now() + Duration::from_secs(12);
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                let mut stderr = Vec::new();
                self.child
                    .stderr
                    .take()
                    .unwrap()
                    .read_to_end(&mut stderr)
                    .unwrap();
                assert!(stderr.is_empty(), "terminal bytes escaped to stderr");
                return status;
            }
            if Instant::now() >= limit {
                self.child.kill().ok();
                panic!("executor did not exit");
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}
impl Drop for Executor {
    fn drop(&mut self) {
        if self.child.try_wait().ok().flatten().is_none() {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

#[test]
fn failed_launch_reports_sanitized_error_and_confirmed_retirement() {
    let mut e = Executor::new();
    e.start_program(
        "Z:\\PRIVATE_COMMAND_DOES_NOT_EXIST.exe",
        vec!["PRIVATE_ARGUMENT".into()],
    );
    let error = e.frames.recv_timeout(Duration::from_secs(12)).unwrap();
    assert_eq!(error["type"], "error");
    assert_eq!(error["code"], "launch");
    let serialized = error.to_string();
    assert!(!serialized.contains("PRIVATE_COMMAND"));
    assert!(!serialized.contains("PRIVATE_ARGUMENT"));
    assert_eq!(e.next()["type"], "retired");
    assert!(!e.wait().success());
}
#[test]
fn real_conpty_input_resize_order_and_natural_exit() {
    let mut e = Executor::new();
    e.start("set /p answer=&echo REPLY_!answer!");
    e.started();
    e.send("resize", json!({"cols":100,"rows":40}));
    e.send(
        "input",
        json!({"inputSeq":1,"data":STANDARD.encode(b"hello\r\n")}),
    );
    let (bytes, kinds) = e.drain(0);
    assert!(
        String::from_utf8_lossy(&bytes).contains("REPLY_hello"),
        "{}",
        String::from_utf8_lossy(&bytes)
    );
    assert!(kinds.iter().any(|k| k == "exited"));
    assert!(e.wait().success());
}

#[test]
fn real_conpty_launch_collapses_environment_aliases_deterministically() {
    let mut e = Executor::new();
    let mut env = test_environment();
    env.insert("PATH".into(), "UPPER_PATH".into());
    env.insert("Path".into(), "MIXED_PATH".into());
    env.insert("path".into(), "LOWER_PATH".into());
    env.insert("PORACODE_ALIAS".into(), "UPPER_VALUE".into());
    env.insert("Poracode_Alias".into(), "MIXED_VALUE".into());
    e.send(
        "start",
        json!({
            "command":"cmd.exe",
            "args":["/d", "/q", "/v:on", "/c", "echo PATH_RESULT_!PATH!&echo ALIAS_RESULT_!PORACODE_ALIAS!&set PORACODE_ALIAS"],
            "cwd":std::env::current_dir().unwrap().to_string_lossy(),
            "env":env, "cols":80, "rows":24
        }),
    );
    e.started();
    let (bytes, kinds) = e.drain(0);
    let text = String::from_utf8_lossy(&bytes);
    assert!(text.contains("PATH_RESULT_UPPER_PATH"), "{text}");
    assert!(text.contains("ALIAS_RESULT_UPPER_VALUE"), "{text}");
    assert!(text.contains("PORACODE_ALIAS=UPPER_VALUE"), "{text}");
    assert!(!text.contains("MIXED_"), "{text}");
    assert!(!text.contains("LOWER_PATH"), "{text}");
    assert!(kinds.iter().any(|kind| kind == "exited"));
    assert!(e.wait().success());
}

fn send_busy_input_burst(e: &mut Executor) {
    const FRAME_BYTES: usize = 48 * 1024;
    const TOTAL_BYTES: usize = 4 * 1024 * 1024;
    let bytes = vec![b'x'; FRAME_BYTES];
    for (index, offset) in (0..TOTAL_BYTES).step_by(FRAME_BYTES).enumerate() {
        let length = FRAME_BYTES.min(TOTAL_BYTES - offset);
        e.send(
            "input",
            json!({"inputSeq":index + 1,"data":STANDARD.encode(&bytes[..length])}),
        );
    }
}

#[test]
fn four_mib_busy_pty_input_does_not_prevent_close_or_eof() {
    for eof in [false, true] {
        let mut e = Executor::new();
        e.start("ping -n 30 127.0.0.1 >nul");
        e.started();
        send_busy_input_burst(&mut e);
        if eof {
            drop(e.child.stdin.take());
        } else {
            e.send("close", json!({}));
        }
        e.drain(0);
        assert!(e.wait().success());
    }
}

#[test]
fn natural_exit_discards_busy_pty_input() {
    let name = format!("Local\\poracode-execd-test-{}", uuid::Uuid::new_v4());
    let wide_name: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    let signal = unsafe { CreateEventW(None, true, false, PCWSTR(wide_name.as_ptr())).unwrap() };
    let script = format!(
        "$event = [System.Threading.EventWaitHandle]::OpenExisting('{name}'); $null = $event.WaitOne(); [Console]::WriteLine('NATURAL_EXIT_WITH_INPUT')"
    );
    let encoded = STANDARD.encode(
        script
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>(),
    );
    let mut e = Executor::new();
    e.start_program(
        "powershell.exe",
        vec!["-NoProfile".into(), "-EncodedCommand".into(), encoded],
    );
    e.started();
    send_busy_input_burst(&mut e);
    unsafe { SetEvent(signal).unwrap() };
    let (bytes, kinds) = e.drain(0);
    assert!(String::from_utf8_lossy(&bytes).contains("NATURAL_EXIT_WITH_INPUT"));
    assert!(kinds.iter().any(|kind| kind == "exited"));
    assert!(e.wait().success());
    unsafe { CloseHandle(signal).unwrap() };
}

#[test]
fn pause_and_resume_preserve_input_and_output() {
    let mut e = Executor::new();
    e.start("set /p first=&set /p second=&echo RESUMED_!second!");
    e.started();
    e.send("pause", json!({}));
    e.send(
        "input",
        json!({"inputSeq":1,"data":STANDARD.encode(b"one\r\ntwo\r\n")}),
    );
    e.send("resume", json!({}));
    let (bytes, kinds) = e.drain(0);
    assert!(String::from_utf8_lossy(&bytes).contains("RESUMED_two"));
    assert!(kinds.iter().any(|kind| kind == "exited"));
    assert!(e.wait().success());
}
#[test]
fn pause_does_not_deadlock_natural_exit() {
    let mut e = Executor::new();
    e.start("ping -n 2 127.0.0.1 >nul & echo PAUSED_EXIT");
    e.started();
    e.send("pause", json!({}));
    let (bytes, kinds) = e.drain(0);
    assert!(String::from_utf8_lossy(&bytes).contains("PAUSED_EXIT"));
    assert!(kinds.iter().any(|k| k == "exited"));
    assert!(e.wait().success());
}
#[test]
fn close_during_startup_retires() {
    let mut e = Executor::new();
    e.start("ping -n 30 127.0.0.1 >nul");
    e.send("close", json!({}));
    let first = e.next();
    if first["type"] == "started" {
        e.drain(0);
    } else {
        assert_eq!(first["type"], "retired");
    }
    assert!(e.wait().success());
}
fn grandchild(e: &mut Executor) -> (u32, u64) {
    // The marker exposes only a test PID; retain its process handle across the
    // retirement acknowledgement so PID reuse cannot produce a false pass.
    let script = "$p=Start-Process -FilePath $env:ComSpec -ArgumentList '/d','/c','ping -n 30 127.0.0.1' -PassThru -NoNewWindow; [Console]::WriteLine('GRANDCHILD_' + $p.Id); $p.WaitForExit()";
    let encoded = STANDARD.encode(
        script
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>(),
    );
    e.start_program(
        "powershell.exe",
        vec!["-NoProfile".into(), "-EncodedCommand".into(), encoded],
    );
    e.started();
    let mut data = Vec::new();
    let mut cursor = 0;
    loop {
        let frame = e.next();
        assert_eq!(frame["type"], "output");
        let chunk = STANDARD.decode(frame["data"].as_str().unwrap()).unwrap();
        assert_eq!(frame["fromByte"].as_u64().unwrap(), cursor);
        cursor += chunk.len() as u64;
        data.extend(chunk);
        let text = String::from_utf8_lossy(&data);
        if let Some(tail) = text.split("GRANDCHILD_").nth(1) {
            let digits: String = tail.chars().take_while(char::is_ascii_digit).collect();
            if !digits.is_empty() && tail.len() > digits.len() {
                return (digits.parse().unwrap(), cursor);
            }
        }
    }
}
fn terminate_with_confirmation(eof: bool) {
    let mut e = Executor::new();
    let (pid, cursor) = grandchild(&mut e);
    let process = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            false,
            pid,
        )
        .unwrap()
    };
    if eof {
        drop(e.child.stdin.take());
    } else {
        e.send("close", json!({}));
    }
    e.drain(cursor);
    assert_eq!(
        unsafe { WaitForSingleObject(process, 0) },
        WAIT_OBJECT_0,
        "retired while grandchild remained alive"
    );
    unsafe {
        CloseHandle(process).unwrap();
    }
    assert!(e.wait().success());
}
#[test]
fn close_kills_grandchild_before_retirement() {
    terminate_with_confirmation(false);
}
#[test]
fn eof_kills_grandchild_before_retirement() {
    terminate_with_confirmation(true);
}

#[test]
fn full_stdout_pipe_cannot_prevent_shutdown_forever() {
    // Stop reading after the first two frames. Filling the pipe may prevent a
    // retired reply; the executor must still terminate within its deadline.
    let mut child = Command::new(env!("CARGO_BIN_EXE_poracode-execd"))
        .args(["--serve", NONCE, LEASE, EPOCH])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut line = String::new();
    stdout.read_line(&mut line).unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&line).unwrap()["type"],
        "ready"
    );
    let env = test_environment();
    let start = envelope(
        "start",
        json!({"command":"cmd.exe", "args":["/d","/q","/c","for /l %i in (1,1,100000) do @echo 123456789012345678901234567890"], "cwd":std::env::current_dir().unwrap().to_string_lossy(), "env":env, "cols":80, "rows":24}),
    );
    let stdin = child.stdin.as_mut().unwrap();
    writeln!(stdin, "{start}").unwrap();
    stdin.flush().unwrap();
    line.clear();
    stdout.read_line(&mut line).unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&line).unwrap()["type"],
        "started"
    );
    thread::sleep(Duration::from_millis(500));
    writeln!(stdin, "{}", envelope("pause", json!({}))).unwrap();
    writeln!(stdin, "{}", envelope("close", json!({}))).unwrap();
    stdin.flush().unwrap();
    let limit = Instant::now() + Duration::from_secs(9);
    loop {
        if child.try_wait().unwrap().is_some() {
            break;
        }
        if Instant::now() >= limit {
            child.kill().ok();
            panic!("blocked output prevented executor shutdown");
        }
        thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn disconnected_stdout_kills_the_child() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_poracode-execd"))
        .args(["--serve", NONCE, LEASE, EPOCH])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut line = String::new();
    stdout.read_line(&mut line).unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&line).unwrap()["type"],
        "ready"
    );
    let start = envelope(
        "start",
        json!({"command":"cmd.exe", "args":["/d","/q","/c","for /l %i in (1,1,100000) do @echo 123456789012345678901234567890"], "cwd":std::env::current_dir().unwrap().to_string_lossy(), "env":test_environment(), "cols":80, "rows":24}),
    );
    let stdin = child.stdin.as_mut().unwrap();
    writeln!(stdin, "{start}").unwrap();
    stdin.flush().unwrap();
    line.clear();
    stdout.read_line(&mut line).unwrap();
    let started: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(started["type"], "started");
    let pid = started["pid"].as_u64().unwrap() as u32;
    let process = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            false,
            pid,
        )
        .unwrap()
    };
    drop(stdout);
    let limit = Instant::now() + Duration::from_secs(9);
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        if Instant::now() >= limit {
            child.kill().ok();
            panic!("disconnected stdout prevented retirement");
        }
        thread::sleep(Duration::from_millis(10));
    };
    assert!(!status.success());
    assert_eq!(
        unsafe { WaitForSingleObject(process, 5_000) },
        WAIT_OBJECT_0
    );
    unsafe {
        CloseHandle(process).unwrap();
    }
    let mut stderr = Vec::new();
    child
        .stderr
        .take()
        .unwrap()
        .read_to_end(&mut stderr)
        .unwrap();
    assert!(stderr.is_empty(), "terminal bytes escaped to stderr");
}
