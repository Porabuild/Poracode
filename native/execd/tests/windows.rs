#![cfg(windows)]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::os::windows::io::AsRawHandle;
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};
use uuid::Uuid;
use windows::Win32::Foundation::{
    CloseHandle, ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND, FILETIME, GetLastError, HANDLE,
    SetLastError, WAIT_OBJECT_0, WAIT_TIMEOUT, WIN32_ERROR,
};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicProcessIdList, OpenJobObjectW,
    QueryInformationJobObject,
};
use windows::Win32::System::Pipes::{GetNamedPipeInfo, PeekNamedPipe};
use windows::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    WaitForSingleObject,
};
use windows::core::PCWSTR;

const NONCE: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ROOT: &str = "3b241101-e2bb-4255-8caf-4136c566a962";
const AUTHORITY: &str = "3b241101-e2bb-4255-8caf-4136c566a963";

struct Dir(PathBuf);
impl Dir {
    fn new() -> Self {
        Self(std::env::temp_dir().join(format!("execd-integration-{}", Uuid::new_v4())))
    }
}
impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct JobGuard(HANDLE);
impl Drop for JobGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}
struct ChildGuard(Child);
impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let deadline = Instant::now() + Duration::from_secs(2);
        while self.0.try_wait().is_ok_and(|status| status.is_none()) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
    }
}

fn record_starting(dir: &Dir, e: &Value, job: &str) {
    let mut db = rusqlite::Connection::open(dir.0.join("custody.sqlite3")).unwrap();
    let tx = db.transaction().unwrap();
    tx.execute("INSERT INTO executions(generation_id,operation_id,operation_seq,lease_id,scope_key,claim_epoch,state,job_name,session_id,cols,rows,created_at,updated_at) VALUES(?1,?2,?3,?4,'scope',1,'starting',?5,(SELECT session_id FROM instances LIMIT 1),80,24,unixepoch(),unixepoch())",
        rusqlite::params![e["executionGenerationId"].as_str().unwrap(),e["operationId"].as_str().unwrap(),e["operationSeq"].as_u64().unwrap(),e["leaseId"].as_str().unwrap(),job]).unwrap();
    tx.execute(
        "UPDATE state SET highest_seq=?1,admitted_count=admitted_count+1 WHERE id=1",
        rusqlite::params![e["operationSeq"].as_u64().unwrap()],
    )
    .unwrap();
    tx.commit().unwrap();
}

fn authority(epoch: u64, authority: &str) -> Value {
    json!({"rootEpoch":epoch,"authorityInstanceId":authority})
}
fn execution(seq: u64) -> Value {
    let id = Uuid::new_v4().to_string();
    json!({"operationId":id,"executionGenerationId":id,"operationSeq":seq,
        "leaseId":Uuid::new_v4().to_string(),"streamGenerationId":1})
}
fn merge(mut a: Value, b: Value) -> Value {
    a.as_object_mut()
        .unwrap()
        .extend(b.as_object().unwrap().clone());
    a
}
fn envelope(kind: &str, body: Value) -> Value {
    merge(
        json!({"v":2,"serviceNonce":NONCE,"rootId":ROOT,"type":kind}),
        body,
    )
}
fn environment() -> std::collections::BTreeMap<String, String> {
    let mut env: std::collections::BTreeMap<_, _> = [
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
    .collect();
    env.insert(
        "EXECD_TEST_SECRET".into(),
        "PRIVATE_EXECD_ENV_MARKER".into(),
    );
    env
}
fn append_output(frame: &Value, cursor: &mut u64, output: &mut Vec<u8>) {
    assert_eq!(frame["type"], "output");
    assert_eq!(frame["fromByte"], *cursor);
    let bytes = STANDARD.decode(frame["data"].as_str().unwrap()).unwrap();
    *cursor += bytes.len() as u64;
    assert_eq!(frame["toByte"], *cursor);
    output.extend(bytes);
}
fn send_frame(stdin: &mut impl Write, kind: &str, body: Value) {
    writeln!(stdin, "{}", envelope(kind, body)).unwrap();
    stdin.flush().unwrap();
}
fn raw_service(dir: &Dir) -> (ChildGuard, ChildStdin, BufReader<ChildStdout>) {
    let mut child = ChildGuard(
        Command::new(env!("CARGO_BIN_EXE_poracode-execd"))
            .args(["--serve", NONCE, ROOT, "create"])
            .arg(&dir.0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let mut stdin = child.0.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.0.stdout.take().unwrap());
    let pipe = HANDLE(stdout.get_ref().as_raw_handle());
    let deadline = Instant::now() + Duration::from_secs(12);
    assert_eq!(
        read_before(&mut stdout, pipe, deadline, "service ready deadline")["type"],
        "service-ready"
    );
    send_frame(&mut stdin, "epoch-offer", authority(1, AUTHORITY));
    assert_eq!(
        read_before(&mut stdout, pipe, deadline, "epoch barrier deadline")["type"],
        "epoch-barrier"
    );
    send_frame(&mut stdin, "epoch-open", authority(1, AUTHORITY));
    assert_eq!(
        read_before(&mut stdout, pipe, deadline, "epoch open deadline")["type"],
        "epoch-opened"
    );
    (child, stdin, stdout)
}
fn fill_stdout(stdout: &BufReader<ChildStdout>) -> (HANDLE, u32) {
    let pipe = HANDLE(stdout.get_ref().as_raw_handle());
    let mut capacity = 0;
    unsafe { GetNamedPipeInfo(pipe, None, Some(&mut capacity), None, None).unwrap() };
    assert!(capacity > 0);
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        let mut available = 0;
        unsafe { PeekNamedPipe(pipe, None, 0, None, Some(&mut available), None).unwrap() };
        if available > capacity {
            return (pipe, capacity);
        }
        assert!(Instant::now() < deadline, "stdout pipe did not fill");
        thread::sleep(Duration::from_millis(5));
    }
}
fn read_before(
    stdout: &mut BufReader<ChildStdout>,
    pipe: HANDLE,
    deadline: Instant,
    detail: &str,
) -> Value {
    let mut line = Vec::new();
    loop {
        // Check the bound before returning a frame too: a continuous stream of
        // unrelated output must not hide a missing target frame.
        assert!(Instant::now() < deadline, "{detail}");
        let buffered = stdout.buffer();
        if !buffered.is_empty() {
            let newline = buffered.iter().position(|byte| *byte == b'\n');
            let length = newline.map_or(buffered.len(), |index| index + 1);
            line.extend_from_slice(&buffered[..length]);
            assert!(line.len() <= 1024 * 1024, "oversized stdout frame");
            stdout.consume(length);
            if newline.is_some() {
                return serde_json::from_slice(&line).unwrap();
            }
            continue;
        }
        let mut available = 0;
        unsafe { PeekNamedPipe(pipe, None, 0, None, Some(&mut available), None).unwrap() };
        if available > 0 {
            assert!(
                !stdout.fill_buf().unwrap().is_empty(),
                "unexpected stdout EOF"
            );
        } else {
            thread::sleep(Duration::from_millis(5));
        }
    }
}
fn wait_before(child: &mut Child, deadline: Instant, detail: &str) -> ExitStatus {
    loop {
        if let Some(status) = child.try_wait().unwrap() {
            return status;
        }
        assert!(Instant::now() < deadline, "{detail}");
        thread::sleep(Duration::from_millis(10));
    }
}
fn wait_for_retirement(dir: &Dir, child: &mut Child, target: &Value, deadline: Instant) {
    // The owner holds an exclusive SQLite lock. An immutable read observes the
    // durable file without taking that lock; retry during an in-flight commit.
    let path = dir
        .0
        .join("custody.sqlite3")
        .to_string_lossy()
        .replace('\\', "/");
    let path = path
        .trim_start_matches("//?/")
        .replace('%', "%25")
        .replace('?', "%3f")
        .replace('#', "%23");
    let uri = format!("file:/{path}?immutable=1");
    loop {
        let state = rusqlite::Connection::open_with_flags(
            &uri,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_URI,
        )
        .and_then(|db| {
            db.query_row(
                "SELECT state,proof FROM executions WHERE generation_id=?1",
                [target["executionGenerationId"].as_str().unwrap()],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?)),
            )
        });
        if state
            .as_ref()
            .is_ok_and(|(state, proof)| state == "retired" && *proof)
        {
            break;
        }
        assert!(child.try_wait().unwrap().is_none(), "executor exited early");
        assert!(
            Instant::now() < deadline,
            "retirement not recorded: {state:?}"
        );
        thread::sleep(Duration::from_millis(10));
    }
}
struct Service {
    child: Child,
    frames: Receiver<Value>,
}
impl Service {
    fn new(dir: &Dir, mode: &str) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_poracode-execd"))
            .args(["--serve", NONCE, ROOT, mode])
            .arg(&dir.0)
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
                let Ok(frame) = serde_json::from_str(&line) else {
                    break;
                };
                if tx.send(frame).is_err() {
                    break;
                }
            }
        });
        let mut service = Self { child, frames };
        let ready = service.next();
        assert_eq!(ready["type"], "service-ready");
        assert_eq!(ready["protocolVersion"], 2);
        assert_eq!(ready["executorVersion"], "0.2.0");
        assert_eq!(
            ready["capabilities"],
            json!([
                "windows-conpty-v2",
                "executor-inventory-v2",
                "epoch-barrier-v1",
                "named-job-custody-v1"
            ])
        );
        service
    }
    fn send(&mut self, kind: &str, body: Value) {
        let stdin = self.child.stdin.as_mut().unwrap();
        writeln!(stdin, "{}", envelope(kind, body)).unwrap();
        stdin.flush().unwrap();
    }
    fn next(&mut self) -> Value {
        let frame = self
            .frames
            .recv_timeout(Duration::from_secs(12))
            .expect("frame deadline");
        assert_eq!(frame["v"], 2);
        assert_eq!(frame["serviceNonce"], NONCE);
        assert_eq!(frame["rootId"], ROOT);
        frame
    }
    fn open(&mut self, epoch: u64) -> Value {
        self.send("epoch-offer", authority(epoch, AUTHORITY));
        let barrier = self.next();
        assert_eq!(barrier["type"], "epoch-barrier");
        self.send("epoch-open", authority(epoch, AUTHORITY));
        assert_eq!(self.next()["type"], "epoch-opened");
        barrier
    }
    fn start(&mut self, e: &Value, scope: &str, command: &str) {
        self.start_program(
            e,
            scope,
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
    fn start_program(&mut self, e: &Value, scope: &str, command: &str, args: Vec<String>) {
        self.send("start", merge(merge(authority(1, AUTHORITY), e.clone()), json!({"scopeKey":scope,
            "command":command,"args":args,
            "cwd":std::env::current_dir().unwrap().to_string_lossy(),"env":environment(),"cols":80,"rows":24})));
    }
    fn shutdown(&mut self) {
        self.send("shutdown", authority(1, AUTHORITY));
        loop {
            if self.next()["type"] == "shutdown-complete" {
                break;
            }
        }
        assert!(self.wait().success());
    }
    fn wait(&mut self) -> std::process::ExitStatus {
        let deadline = Instant::now() + Duration::from_secs(12);
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                return status;
            }
            if Instant::now() >= deadline {
                let _ = self.child.kill();
                panic!("executor did not exit");
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}
impl Drop for Service {
    fn drop(&mut self) {
        if self.child.try_wait().ok().flatten().is_none() {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

#[test]
fn busy_store_reports_a_distinct_pre_ready_error() {
    let dir = Dir::new();
    let mut owner = Service::new(&dir, "create");
    owner.open(1);
    let output = Command::new(env!("CARGO_BIN_EXE_poracode-execd"))
        .args(["--serve", NONCE, ROOT, "open"])
        .arg(&dir.0)
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout).unwrap(),
        envelope(
            "error",
            json!({"code":"control","detail":"executor store busy"})
        )
    );
    owner.shutdown();
}

#[test]
fn named_job_collision_reports_no_admission_without_touching_foreign_job() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    let refused = execution(1);
    let name = format!(
        "Local\\poracode-execd-{ROOT}-{}",
        refused["executionGenerationId"].as_str().unwrap()
    );
    let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    unsafe { SetLastError(WIN32_ERROR(0)) };
    let job = JobGuard(unsafe { CreateJobObjectW(None, PCWSTR(wide.as_ptr())).unwrap() });
    assert_ne!(unsafe { GetLastError() }, ERROR_ALREADY_EXISTS);
    let mut foreign = ChildGuard(
        Command::new("ping.exe")
            .args(["-n", "30", "127.0.0.1"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    unsafe { AssignProcessToJobObject(job.0, HANDLE(foreign.0.as_raw_handle())).unwrap() };
    let marker = dir.0.join("collision-launched");
    service.start(
        &refused,
        "scope",
        &format!("echo spawned > \"{}\"", marker.display()),
    );
    assert_eq!(
        service.next(),
        envelope(
            "error",
            merge(
                refused.clone(),
                json!({"code":"launch","detail":"terminal launch not admitted"})
            )
        )
    );
    service.send("close", refused.clone());
    service.send("inventory", authority(1, AUTHORITY));
    let inventory = service.next();
    assert_eq!(inventory["type"], "inventory");
    assert_eq!(inventory["highestAdmittedOperationSeq"], 1);
    assert_eq!(inventory["items"][0]["state"], "not-admitted");
    assert!(inventory["items"][0]["pid"].is_null());
    assert!(!marker.exists());
    assert!(foreign.0.try_wait().unwrap().is_none());

    let other = execution(2);
    service.start(&other, "scope", "ping -n 30 127.0.0.1 >nul");
    assert_eq!(service.next()["type"], "started");
    service.send("close", other);
    while service.next()["type"] != "retired" {}
    assert!(foreign.0.try_wait().unwrap().is_none());
    service.shutdown();
    assert!(!marker.exists());
    assert!(foreign.0.try_wait().unwrap().is_none());
}

#[test]
fn durable_refusal_replays_after_restart_and_rejects_partial_overlaps() {
    for variant in ["same", "alias", "generation", "lease", "sequence", "scope"] {
        let dir = Dir::new();
        let mut service = Service::new(&dir, "create");
        service.open(1);
        let refused = execution(1);
        let name = format!(
            "Local\\poracode-execd-{ROOT}-{}",
            refused["executionGenerationId"].as_str().unwrap()
        );
        let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
        let job = JobGuard(unsafe { CreateJobObjectW(None, PCWSTR(wide.as_ptr())).unwrap() });
        service.start(&refused, "scope", "echo refused");
        assert_eq!(service.next()["detail"], "terminal launch not admitted");
        service.shutdown();
        drop(service);
        drop(job);

        let mut restarted = Service::new(&dir, "open");
        let barrier = restarted.open(1);
        assert_eq!(barrier["highestAdmittedOperationSeq"], 1);
        assert_eq!(barrier["items"][0]["state"], "not-admitted");
        assert!(barrier["items"][0]["pid"].is_null());
        let mut replay = match variant {
            "same" | "alias" | "scope" => refused.clone(),
            "generation" => {
                let mut e = refused.clone();
                e["operationSeq"] = json!(2);
                e["leaseId"] = json!(Uuid::new_v4().to_string());
                e
            }
            "lease" => {
                let mut e = execution(2);
                e["leaseId"] = refused["leaseId"].clone();
                e
            }
            "sequence" => execution(1),
            _ => unreachable!(),
        };
        if variant == "generation" || variant == "alias" {
            replay["operationId"] = json!(replay["operationId"].as_str().unwrap().to_uppercase());
            replay["executionGenerationId"] = replay["operationId"].clone();
        }
        let marker = dir.0.join("must-not-start");
        restarted.start(
            &replay,
            if variant == "scope" {
                "different"
            } else {
                "scope"
            },
            &format!("echo spawned > \"{}\"", marker.display()),
        );
        let error = restarted.next();
        assert_eq!(error["type"], "error");
        if variant == "same" || variant == "alias" {
            assert_eq!(error["detail"], "terminal launch not admitted");
            assert!(!marker.exists());
            assert_eq!(
                unsafe { OpenJobObjectW(0x0004, false, PCWSTR(wide.as_ptr())) }
                    .unwrap_err()
                    .code(),
                ERROR_FILE_NOT_FOUND.to_hresult()
            );
            restarted.shutdown();
        } else {
            assert_eq!(error["code"], "protocol");
            assert!(!restarted.wait().success());
        }
    }
}

#[test]
fn durable_capacity_preserves_active_execution_and_remains_closed_after_restart() {
    let dir = Dir::new();
    let mut initial = Service::new(&dir, "create");
    initial.open(1);
    initial.shutdown();
    drop(initial);
    let mut db = rusqlite::Connection::open(dir.0.join("custody.sqlite3")).unwrap();
    let tx = db.transaction().unwrap();
    for seq in 1..=1200 {
        let e = execution(seq);
        let name = format!(
            "Local\\poracode-execd-{ROOT}-{}",
            e["executionGenerationId"].as_str().unwrap()
        );
        tx.execute("INSERT INTO executions(generation_id,operation_id,operation_seq,lease_id,scope_key,claim_epoch,state,job_name,session_id,cols,rows,proof,created_at,updated_at) VALUES(?1,?1,?2,?3,?4,1,'retired',?5,(SELECT session_id FROM instances LIMIT 1),80,24,1,unixepoch(),unixepoch())", rusqlite::params![e["executionGenerationId"].as_str().unwrap(),seq,e["leaseId"].as_str().unwrap(),"s".repeat(200),name]).unwrap();
    }
    tx.execute(
        "UPDATE state SET highest_seq=1200,admitted_count=1200 WHERE id=1",
        [],
    )
    .unwrap();
    tx.commit().unwrap();
    drop(db);
    let mut service = Service::new(&dir, "open");
    service.open(1);
    let running = execution(1201);
    service.start_program(&running, "active", "powershell.exe", vec!["-NoLogo".into(), "-NoProfile".into(), "-Command".into(), "if ([Console]::ReadLine() -eq 'wake') { [Console]::WriteLine('AFTER_CAPACITY_OK') }; Start-Sleep -Seconds 120".into()]);
    let started = loop {
        let frame = service.next();
        assert_ne!(frame["type"], "error");
        if frame["type"] == "started" {
            break frame;
        }
    };
    let process = unsafe {
        OpenProcess(
            PROCESS_SYNCHRONIZE,
            false,
            started["pid"].as_u64().unwrap() as u32,
        )
        .unwrap()
    };
    let first = execution(1202);
    let name = format!(
        "Local\\poracode-execd-{ROOT}-{}",
        first["executionGenerationId"].as_str().unwrap()
    );
    let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    let job = JobGuard(unsafe { CreateJobObjectW(None, PCWSTR(wide.as_ptr())).unwrap() });
    service.start(&first, "refused", "echo must-not-start");
    loop {
        let frame = service.next();
        if frame["type"] == "error" {
            assert_eq!(frame["detail"], "terminal launch not admitted");
            break;
        }
    }
    drop(job);
    let mut saturated = None;
    for seq in 1203..1600 {
        let candidate = execution(seq);
        let name = format!(
            "Local\\poracode-execd-{ROOT}-{}",
            candidate["executionGenerationId"].as_str().unwrap()
        );
        let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
        let job = JobGuard(unsafe { CreateJobObjectW(None, PCWSTR(wide.as_ptr())).unwrap() });
        service.start(&candidate, &"\u{1}".repeat(200), "echo must-not-start");
        let error = loop {
            let frame = service.next();
            if frame["type"] == "error" {
                break frame;
            }
        };
        drop(job);
        if error["detail"] == "terminal launch failed" {
            saturated = Some(candidate);
            break;
        }
        assert_eq!(error["detail"], "terminal launch not admitted");
    }
    let refused = saturated.expect("inventory capacity was not reached");
    assert_eq!(unsafe { WaitForSingleObject(process, 0) }, WAIT_TIMEOUT);
    let same_scope = execution(refused["operationSeq"].as_u64().unwrap() + 1);
    service.start(&same_scope, "active", "echo must-not-start");
    loop {
        let frame = service.next();
        if frame["type"] == "error" {
            assert_eq!(frame["detail"], "terminal launch failed");
            break;
        }
    }
    for (kind, fields) in [
        ("close", json!({})),
        (
            "input",
            json!({"inputSeq":1,"data":STANDARD.encode(b"late")}),
        ),
        ("resize", json!({"cols":80,"rows":24})),
    ] {
        service.send(kind, merge(refused.clone(), fields));
    }
    service.send(
        "input",
        merge(
            running.clone(),
            json!({"inputSeq":1,"data":STANDARD.encode(b"wake\r\n")}),
        ),
    );
    let mut output = Vec::new();
    loop {
        let frame = service.next();
        assert_ne!(frame["type"], "error");
        if frame["type"] == "output" {
            output.extend(STANDARD.decode(frame["data"].as_str().unwrap()).unwrap());
            if String::from_utf8_lossy(&output).contains("AFTER_CAPACITY_OK") {
                break;
            }
        }
    }
    assert_eq!(unsafe { WaitForSingleObject(process, 0) }, WAIT_TIMEOUT);
    service.start(&first, "refused", "echo must-not-start");
    loop {
        let frame = service.next();
        if frame["type"] == "error" {
            assert_eq!(frame["detail"], "terminal launch not admitted");
            break;
        }
    }
    service.send("inventory", authority(1, AUTHORITY));
    let inventory = loop {
        let frame = service.next();
        if frame["type"] == "inventory" {
            break frame;
        }
    };
    assert!(inventory["items"].as_array().unwrap().iter().any(
        |item| item["executionGenerationId"] == first["executionGenerationId"]
            && item["state"] == "not-admitted"
    ));
    assert!(
        !inventory["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["executionGenerationId"] == refused["executionGenerationId"])
    );
    // A replay of durable live evidence remains fatal even when saturated.
    service.start(&running, "active", "echo must-not-start");
    loop {
        let frame = service.next();
        if frame["type"] == "error" {
            assert_eq!(frame["code"], "protocol");
            break;
        }
    }
    assert!(!service.wait().success());
    assert_eq!(unsafe { WaitForSingleObject(process, 0) }, WAIT_OBJECT_0);
    unsafe { CloseHandle(process).unwrap() };
    drop(service);
    let mut restarted = Service::new(&dir, "open");
    restarted.open(1);
    let fresh = execution(refused["operationSeq"].as_u64().unwrap() + 2);
    let marker = dir.0.join("saturated-must-not-start");
    restarted.start(
        &fresh,
        "fresh",
        &format!("echo spawned > \"{}\"", marker.display()),
    );
    assert_eq!(restarted.next()["detail"], "terminal launch failed");
    assert!(!marker.exists());
    let name = format!(
        "Local\\poracode-execd-{ROOT}-{}",
        fresh["executionGenerationId"].as_str().unwrap()
    );
    let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    assert_eq!(
        unsafe { OpenJobObjectW(0x0004, false, PCWSTR(wide.as_ptr())) }
            .unwrap_err()
            .code(),
        ERROR_FILE_NOT_FOUND.to_hresult()
    );
    restarted.start(&first, "refused", "echo must-not-start");
    assert_eq!(restarted.next()["detail"], "terminal launch not admitted");
    restarted.shutdown();
}

#[test]
fn shutdown_and_eof_kill_descendants_before_service_exit() {
    for eof in [false, true] {
        let dir = Dir::new();
        let mut s = Service::new(&dir, "create");
        s.open(1);
        let e = execution(1);
        let script = "$p=Start-Process -FilePath $env:ComSpec -ArgumentList '/d','/c','ping -n 30 127.0.0.1' -PassThru -NoNewWindow; [Console]::WriteLine('CHILD_' + $p.Id); $p.WaitForExit()";
        let encoded = STANDARD.encode(
            script
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<_>>(),
        );
        s.start_program(
            &e,
            "scope",
            "powershell.exe",
            vec!["-NoProfile".into(), "-EncodedCommand".into(), encoded],
        );
        let mut output = Vec::new();
        let child_pid = loop {
            let frame = s.next();
            assert_ne!(frame["type"], "error");
            if frame["type"] != "output" {
                continue;
            }
            output.extend(STANDARD.decode(frame["data"].as_str().unwrap()).unwrap());
            let text = String::from_utf8_lossy(&output);
            if let Some(tail) = text.split("CHILD_").nth(1) {
                let digits: String = tail.chars().take_while(char::is_ascii_digit).collect();
                if !digits.is_empty() && tail.len() > digits.len() {
                    break digits.parse::<u32>().unwrap();
                }
            }
        };
        let child = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                false,
                child_pid,
            )
            .unwrap()
        };
        if eof {
            drop(s.child.stdin.take());
            assert!(s.wait().success());
        } else {
            s.shutdown();
        }
        assert_eq!(unsafe { WaitForSingleObject(child, 5000) }, WAIT_OBJECT_0);
        unsafe {
            CloseHandle(child).unwrap();
        }
        drop(s);
        let mut replacement = Service::new(&dir, "open");
        assert_eq!(replacement.open(1)["items"][0]["state"], "retired");
        replacement.shutdown();
    }
}

#[test]
fn close_remains_bounded_when_supervisor_stops_reading_stdout() {
    let dir = Dir::new();
    let mut child = ChildGuard(
        Command::new(env!("CARGO_BIN_EXE_poracode-execd"))
            .args(["--serve", NONCE, ROOT, "create"])
            .arg(&dir.0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let mut stdout = BufReader::new(child.0.stdout.take().unwrap());
    let mut line = String::new();
    stdout.read_line(&mut line).unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&line).unwrap()["type"],
        "service-ready"
    );
    let stdin = child.0.stdin.as_mut().unwrap();
    writeln!(
        stdin,
        "{}",
        envelope("epoch-offer", authority(1, AUTHORITY))
    )
    .unwrap();
    stdin.flush().unwrap();
    line.clear();
    stdout.read_line(&mut line).unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&line).unwrap()["type"],
        "epoch-barrier"
    );
    writeln!(stdin, "{}", envelope("epoch-open", authority(1, AUTHORITY))).unwrap();
    stdin.flush().unwrap();
    line.clear();
    stdout.read_line(&mut line).unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&line).unwrap()["type"],
        "epoch-opened"
    );
    let execution = execution(1);
    let start = merge(
        merge(authority(1, AUTHORITY), execution.clone()),
        json!({"scopeKey":"scope", "command":"cmd.exe",
        "args":["/d","/q","/c","for /l %i in (1,1,100000) do @echo 123456789012345678901234567890"],
        "cwd":std::env::current_dir().unwrap().to_string_lossy(), "env":environment(), "cols":80, "rows":24}),
    );
    writeln!(stdin, "{}", envelope("start", start)).unwrap();
    stdin.flush().unwrap();
    line.clear();
    stdout.read_line(&mut line).unwrap();
    let started: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(started["type"], "started");
    let process = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            false,
            started["pid"].as_u64().unwrap() as u32,
        )
        .unwrap()
    };
    let pipe = HANDLE(stdout.get_ref().as_raw_handle());
    let mut capacity = 0;
    unsafe { GetNamedPipeInfo(pipe, None, Some(&mut capacity), None, None).unwrap() };
    assert!(capacity > 0);
    let fill_deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let mut available = 0;
        unsafe { PeekNamedPipe(pipe, None, 0, None, Some(&mut available), None).unwrap() };
        if available > capacity {
            break;
        }
        assert!(Instant::now() < fill_deadline, "stdout pipe did not fill");
        thread::sleep(Duration::from_millis(5));
    }
    thread::sleep(Duration::from_millis(300));
    writeln!(stdin, "{}", envelope("close", execution)).unwrap();
    stdin.flush().unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    let status = loop {
        if let Some(status) = child.0.try_wait().unwrap() {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.0.kill();
            let _ = child.0.wait();
            panic!("blocked output prevented close");
        }
        thread::sleep(Duration::from_millis(10));
    };
    assert!(!status.success());
    assert_eq!(unsafe { WaitForSingleObject(process, 5000) }, WAIT_OBJECT_0);
    unsafe {
        CloseHandle(process).unwrap();
    }
    let db = rusqlite::Connection::open(dir.0.join("custody.sqlite3")).unwrap();
    let execution: (String, bool) = db
        .query_row("SELECT state,proof FROM executions", [], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .unwrap();
    assert_eq!(execution, ("retired".into(), true));
    let closed: bool = db
        .query_row("SELECT closed FROM instances", [], |row| row.get(0))
        .unwrap();
    assert!(closed);
}

#[test]
fn frame_deadline_applies_to_a_partial_frame() {
    let mut child = ChildGuard(
        Command::new("powershell.exe")
            .args([
                "-NoLogo",
                "-NoProfile",
                "-Command",
                "[Console]::Write('{'); [Console]::Out.Flush(); Start-Sleep -Seconds 30",
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let mut stdout = BufReader::new(child.0.stdout.take().unwrap());
    let pipe = HANDLE(stdout.get_ref().as_raw_handle());
    let startup_deadline = Instant::now() + Duration::from_secs(12);
    loop {
        let mut available = 0;
        unsafe { PeekNamedPipe(pipe, None, 0, None, Some(&mut available), None).unwrap() };
        if available > 0 {
            break;
        }
        assert!(
            Instant::now() < startup_deadline,
            "partial frame not written"
        );
        thread::sleep(Duration::from_millis(5));
    }
    let started = Instant::now();
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        read_before(
            &mut stdout,
            pipe,
            started + Duration::from_millis(250),
            "partial frame deadline",
        )
    }));
    let panic = result.unwrap_err();
    let detail = panic
        .downcast_ref::<String>()
        .map(String::as_str)
        .or_else(|| panic.downcast_ref::<&str>().copied())
        .unwrap();
    assert!(detail.contains("partial frame deadline"), "{detail}");
    assert!(started.elapsed() < Duration::from_secs(3));
}

#[test]
fn natural_completion_in_writer_queue_survives_slow_reader() {
    let dir = Dir::new();
    let (mut child, mut stdin, mut stdout) = raw_service(&dir);
    let pipe = HANDLE(stdout.get_ref().as_raw_handle());
    let target = execution(1);
    send_frame(
        &mut stdin,
        "start",
        merge(
            merge(authority(1, AUTHORITY), target.clone()),
            json!({"scopeKey":"natural-writer", "command":"cmd.exe",
                "args":["/d","/q","/v:on","/c",
                    "set /p x=& echo NATURAL_FIRST_!x!& echo NATURAL_TAIL_!x!& exit /b 0"],
                "cwd":std::env::current_dir().unwrap().to_string_lossy(),
                "env":environment(),"cols":80,"rows":24}),
        ),
    );
    let start_deadline = Instant::now() + Duration::from_secs(12);
    let started = read_before(&mut stdout, pipe, start_deadline, "target start deadline");
    assert_eq!(started["type"], "started");
    assert_eq!(
        started["executionGenerationId"],
        target["executionGenerationId"]
    );
    let process = JobGuard(unsafe {
        OpenProcess(
            PROCESS_SYNCHRONIZE,
            false,
            started["pid"].as_u64().unwrap() as u32,
        )
        .unwrap()
    });
    let mut cursor = 0u64;
    let mut output = Vec::new();
    send_frame(&mut stdin, "inventory", authority(1, AUTHORITY));
    let sample = loop {
        let frame = read_before(&mut stdout, pipe, start_deadline, "inventory deadline");
        if frame["type"] == "inventory" {
            break frame;
        }
        assert_eq!(
            frame["executionGenerationId"],
            target["executionGenerationId"]
        );
        append_output(&frame, &mut cursor, &mut output);
    };
    let mut capacity = 0;
    unsafe { GetNamedPipeInfo(pipe, None, Some(&mut capacity), None, None).unwrap() };
    assert!(capacity > 0);
    let count = capacity as usize / (sample.to_string().len() + 1) + 2;
    for _ in 0..count {
        send_frame(&mut stdin, "inventory", authority(1, AUTHORITY));
        thread::sleep(Duration::from_millis(5));
    }
    let (_, capacity) = fill_stdout(&stdout);
    let token = format!("tok-{}", Uuid::new_v4());
    send_frame(
        &mut stdin,
        "input",
        merge(
            target.clone(),
            json!({"inputSeq":1,"data":STANDARD.encode(format!("{token}\r\n"))}),
        ),
    );
    assert_eq!(
        unsafe { WaitForSingleObject(process.0, 5000) },
        WAIT_OBJECT_0,
        "target did not exit under backpressure"
    );

    wait_for_retirement(
        &dir,
        &mut child.0,
        &target,
        Instant::now() + Duration::from_secs(8),
    );
    send_frame(&mut stdin, "pause", target.clone());
    let mut available = 0;
    unsafe { PeekNamedPipe(pipe, None, 0, None, Some(&mut available), None).unwrap() };
    assert!(available > capacity, "writer was no longer backpressured");
    // This exceeds the former seven-second deadline after the controller has
    // retired and its completion is waiting behind stdout traffic.
    thread::sleep(Duration::from_secs(9));
    assert!(
        child.0.try_wait().unwrap().is_none(),
        "executor exited while stdout was paused"
    );
    unsafe { PeekNamedPipe(pipe, None, 0, None, Some(&mut available), None).unwrap() };
    assert!(
        available > capacity,
        "stdout resumed while the reader was paused"
    );

    let mut exited = false;
    let deadline = Instant::now() + Duration::from_secs(12);
    loop {
        let frame = read_before(&mut stdout, pipe, deadline, "completion delivery deadline");
        if frame["executionGenerationId"] != target["executionGenerationId"] {
            assert_eq!(frame["type"], "inventory");
            continue;
        }
        match frame["type"].as_str().unwrap() {
            "output" => {
                assert!(!exited, "output after exited");
                append_output(&frame, &mut cursor, &mut output);
            }
            "exited" => {
                assert!(!exited);
                assert_eq!(frame["exitCode"], 0);
                let text = String::from_utf8_lossy(&output);
                let first = text.find(&format!("NATURAL_FIRST_{token}")).unwrap();
                let tail = text.find(&format!("NATURAL_TAIL_{token}")).unwrap();
                assert!(first < tail, "tail output was out of order");
                exited = true;
            }
            "retired" => {
                assert!(exited, "retired before exited");
                break;
            }
            other => panic!("unexpected target frame {other}"),
        }
    }
    send_frame(&mut stdin, "shutdown", authority(1, AUTHORITY));
    let deadline = Instant::now() + Duration::from_secs(12);
    while read_before(&mut stdout, pipe, deadline, "shutdown deadline")["type"]
        != "shutdown-complete"
    {}
    assert!(wait_before(&mut child.0, deadline, "executor exit deadline").success());
}

#[test]
fn close_after_natural_retirement_remains_bounded_when_stdout_is_stalled() {
    forced_completion_is_bounded_when_stdout_is_stalled(ForcedCompletion::CloseAfterRetirement);
}

#[test]
fn matching_close_after_retirement_allows_delivery_and_shutdown() {
    forced_completion_is_bounded_when_stdout_is_stalled(ForcedCompletion::CloseThenResume);
}

#[test]
fn epoch_forced_retirement_remains_bounded_when_stdout_is_stalled() {
    forced_completion_is_bounded_when_stdout_is_stalled(ForcedCompletion::EpochWithLiveController);
}

#[test]
fn epoch_after_natural_retirement_remains_bounded_when_stdout_is_stalled() {
    forced_completion_is_bounded_when_stdout_is_stalled(ForcedCompletion::EpochAfterRetirement);
}

#[derive(Clone, Copy)]
enum ForcedCompletion {
    CloseAfterRetirement,
    CloseThenResume,
    EpochWithLiveController,
    EpochAfterRetirement,
}

fn forced_completion_is_bounded_when_stdout_is_stalled(trigger: ForcedCompletion) {
    let dir = Dir::new();
    let (mut child, mut stdin, mut stdout) = raw_service(&dir);
    let pipe = HANDLE(stdout.get_ref().as_raw_handle());
    let target = execution(1);
    send_frame(
        &mut stdin,
        "start",
        merge(
            merge(authority(1, AUTHORITY), target.clone()),
            json!({"scopeKey":"forced-writer", "command":"cmd.exe",
                "args":["/d","/q","/c","set /p x=& echo TAIL& exit /b 0"],
                "cwd":std::env::current_dir().unwrap().to_string_lossy(),
                "env":environment(),"cols":80,"rows":24}),
        ),
    );
    let startup_deadline = Instant::now() + Duration::from_secs(12);
    let started = read_before(&mut stdout, pipe, startup_deadline, "target start deadline");
    assert_eq!(started["type"], "started");
    assert_eq!(
        started["executionGenerationId"],
        target["executionGenerationId"]
    );
    let process = JobGuard(unsafe {
        OpenProcess(
            PROCESS_SYNCHRONIZE,
            false,
            started["pid"].as_u64().unwrap() as u32,
        )
        .unwrap()
    });
    let mut cursor = 0;
    let mut output = Vec::new();
    send_frame(&mut stdin, "inventory", authority(1, AUTHORITY));
    let sample = loop {
        let frame = read_before(&mut stdout, pipe, startup_deadline, "inventory deadline");
        if frame["type"] == "inventory" {
            break frame;
        }
        assert_eq!(frame["type"], "output");
        assert_eq!(
            frame["executionGenerationId"],
            target["executionGenerationId"]
        );
        append_output(&frame, &mut cursor, &mut output);
    };
    let mut capacity = 0;
    unsafe { GetNamedPipeInfo(pipe, None, Some(&mut capacity), None, None).unwrap() };
    assert!(capacity > 0);
    let count = capacity as usize / (sample.to_string().len() + 1) + 2;
    for _ in 0..count {
        send_frame(&mut stdin, "inventory", authority(1, AUTHORITY));
        thread::sleep(Duration::from_millis(5));
    }
    fill_stdout(&stdout);
    assert_eq!(unsafe { WaitForSingleObject(process.0, 0) }, WAIT_TIMEOUT);
    let already_retired = !matches!(trigger, ForcedCompletion::EpochWithLiveController);
    if already_retired {
        send_frame(
            &mut stdin,
            "input",
            merge(
                target.clone(),
                json!({"inputSeq":1,"data":STANDARD.encode(b"go\r\n")}),
            ),
        );
        assert_eq!(
            unsafe { WaitForSingleObject(process.0, 5000) },
            WAIT_OBJECT_0,
            "target did not exit under backpressure"
        );
        wait_for_retirement(
            &dir,
            &mut child.0,
            &target,
            Instant::now() + Duration::from_secs(8),
        );
    }
    assert!(
        child.0.try_wait().unwrap().is_none(),
        "executor exited before the deadline"
    );
    let mut available = 0;
    unsafe { PeekNamedPipe(pipe, None, 0, None, Some(&mut available), None).unwrap() };
    assert!(available > capacity, "writer was no longer backpressured");
    let forced_at = Instant::now();
    let deadline = forced_at + Duration::from_secs(12);
    match trigger {
        ForcedCompletion::CloseAfterRetirement | ForcedCompletion::CloseThenResume => {
            let mut close = target.clone();
            for field in ["operationId", "executionGenerationId", "leaseId"] {
                let value = close[field].as_str().unwrap().to_ascii_uppercase();
                close[field] = json!(value);
            }
            send_frame(&mut stdin, "close", close);
        }
        ForcedCompletion::EpochWithLiveController | ForcedCompletion::EpochAfterRetirement => {
            send_frame(&mut stdin, "epoch-offer", authority(2, AUTHORITY));
        }
    }
    if matches!(trigger, ForcedCompletion::CloseThenResume) {
        thread::sleep(Duration::from_millis(200));
        let resume_deadline = forced_at + Duration::from_secs(5);
        let mut exited = false;
        loop {
            let frame = read_before(
                &mut stdout,
                pipe,
                resume_deadline,
                "retirement delivery deadline",
            );
            assert_ne!(frame["type"], "error", "unexpected error: {frame}");
            if frame["executionGenerationId"] != target["executionGenerationId"] {
                assert_eq!(frame["type"], "inventory");
                continue;
            }
            match frame["type"].as_str().unwrap() {
                "output" => {
                    assert!(!exited, "output after exited");
                    append_output(&frame, &mut cursor, &mut output);
                }
                "exited" => {
                    assert!(!exited);
                    assert_eq!(frame["exitCode"], 0);
                    assert!(String::from_utf8_lossy(&output).contains("TAIL"));
                    exited = true;
                }
                "retired" => {
                    assert!(exited, "retired before exited");
                    break;
                }
                other => panic!("unexpected target frame {other}"),
            }
        }
        send_frame(&mut stdin, "inventory", authority(1, AUTHORITY));
        let inventory = read_before(&mut stdout, pipe, resume_deadline, "inventory deadline");
        assert_eq!(
            inventory["type"], "inventory",
            "unexpected frame: {inventory}"
        );
        send_frame(&mut stdin, "shutdown", authority(1, AUTHORITY));
        let shutdown = read_before(&mut stdout, pipe, resume_deadline, "shutdown deadline");
        assert_eq!(
            shutdown["type"], "shutdown-complete",
            "unexpected frame: {shutdown}"
        );
        assert!(wait_before(&mut child.0, resume_deadline, "executor exit deadline").success());
        return;
    }
    if !already_retired {
        assert_eq!(
            unsafe { WaitForSingleObject(process.0, 5000) },
            WAIT_OBJECT_0,
            "target did not exit under backpressure"
        );
        wait_for_retirement(&dir, &mut child.0, &target, deadline);
    }
    assert!(!wait_before(&mut child.0, deadline, "forced completion was not bounded").success());
    assert!(
        forced_at.elapsed() >= Duration::from_secs(5),
        "executor exited before the forced deadline"
    );
    let db = rusqlite::Connection::open(dir.0.join("custody.sqlite3")).unwrap();
    let state: (String, bool) = db
        .query_row("SELECT state,proof FROM executions", [], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .unwrap();
    assert_eq!(state, ("retired".into(), true));
}

#[test]
fn failed_launch_remains_bounded_when_stdout_is_stalled() {
    let dir = Dir::new();
    let (mut child, mut stdin, mut stdout) = raw_service(&dir);
    let pipe = HANDLE(stdout.get_ref().as_raw_handle());
    send_frame(&mut stdin, "inventory", authority(1, AUTHORITY));
    let sample = read_before(
        &mut stdout,
        pipe,
        Instant::now() + Duration::from_secs(12),
        "inventory deadline",
    );
    assert_eq!(sample["type"], "inventory");
    let mut capacity = 0;
    unsafe { GetNamedPipeInfo(pipe, None, Some(&mut capacity), None, None).unwrap() };
    assert!(capacity > 0);
    let count = capacity as usize / (sample.to_string().len() + 1) + 2;
    for _ in 0..count {
        send_frame(&mut stdin, "inventory", authority(1, AUTHORITY));
        thread::sleep(Duration::from_millis(5));
    }
    fill_stdout(&stdout);
    let target = execution(1);
    send_frame(
        &mut stdin,
        "start",
        merge(
            merge(authority(1, AUTHORITY), target.clone()),
            json!({"scopeKey":"failed-launch", "command":format!("execd-missing-{}.exe", Uuid::new_v4()),
                "args":[], "cwd":std::env::current_dir().unwrap().to_string_lossy(),
                "env":environment(),"cols":80,"rows":24}),
        ),
    );
    wait_for_retirement(
        &dir,
        &mut child.0,
        &target,
        Instant::now() + Duration::from_secs(8),
    );
    assert!(
        !wait_before(
            &mut child.0,
            Instant::now() + Duration::from_secs(10),
            "failed launch completion was not bounded"
        )
        .success()
    );
    let db = rusqlite::Connection::open(dir.0.join("custody.sqlite3")).unwrap();
    let state: (String, bool, Option<u32>, Option<u32>) = db
        .query_row(
            "SELECT state,proof,pid,exit_code FROM executions",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(state, ("retired".into(), true, None, None));
}

#[test]
fn shutdown_remains_bounded_when_supervisor_stops_reading_stdout() {
    let dir = Dir::new();
    let (mut child, mut stdin, mut stdout) = raw_service(&dir);
    let pipe = HANDLE(stdout.get_ref().as_raw_handle());
    send_frame(&mut stdin, "inventory", authority(1, AUTHORITY));
    let sample = read_before(
        &mut stdout,
        pipe,
        Instant::now() + Duration::from_secs(12),
        "inventory deadline",
    );
    assert_eq!(sample["type"], "inventory");
    let mut capacity = 0;
    unsafe { GetNamedPipeInfo(pipe, None, Some(&mut capacity), None, None).unwrap() };
    assert!(capacity > 0);
    let count = capacity as usize / (sample.to_string().len() + 1) + 2;
    for _ in 0..count {
        send_frame(&mut stdin, "inventory", authority(1, AUTHORITY));
        thread::sleep(Duration::from_millis(5));
    }
    fill_stdout(&stdout);
    send_frame(&mut stdin, "shutdown", authority(1, AUTHORITY));
    assert!(
        !wait_before(
            &mut child.0,
            Instant::now() + Duration::from_secs(10),
            "blocked output prevented shutdown"
        )
        .success()
    );
}

#[test]
fn natural_exit_after_backpressure_delivers_output_before_retirement() {
    fn start(e: &Value, scope: &str, command: &str, args: Vec<String>) -> Value {
        merge(
            merge(authority(1, AUTHORITY), e.clone()),
            json!({"scopeKey":scope,"command":command,"args":args,
                "cwd":std::env::current_dir().unwrap().to_string_lossy(),
                "env":environment(),"cols":80,"rows":24}),
        )
    }

    let dir = Dir::new();
    let (mut child, mut stdin, mut stdout) = raw_service(&dir);
    let pipe = HANDLE(stdout.get_ref().as_raw_handle());
    let start_deadline = Instant::now() + Duration::from_secs(12);

    let target = execution(1);
    send_frame(
        &mut stdin,
        "start",
        start(
            &target,
            "natural",
            "cmd.exe",
            vec![
                "/d".into(),
                "/q".into(),
                "/v:on".into(),
                "/c".into(),
                "set /p x=& echo NATURAL_!x!& exit /b 0".into(),
            ],
        ),
    );
    let target_started = read_before(&mut stdout, pipe, start_deadline, "target start deadline");
    assert_eq!(target_started["type"], "started");
    assert_eq!(
        target_started["executionGenerationId"],
        target["executionGenerationId"]
    );
    let process = JobGuard(unsafe {
        OpenProcess(
            PROCESS_SYNCHRONIZE,
            false,
            target_started["pid"].as_u64().unwrap() as u32,
        )
        .unwrap()
    });

    let mut cursor = 0u64;
    let mut output = Vec::new();
    let noisy = execution(2);
    send_frame(
        &mut stdin,
        "start",
        start(
            &noisy,
            "noisy",
            "cmd.exe",
            vec![
                "/d".into(),
                "/q".into(),
                "/c".into(),
                "for /l %i in (1,1,1000000) do @echo 123456789012345678901234567890".into(),
            ],
        ),
    );
    loop {
        let frame = read_before(&mut stdout, pipe, start_deadline, "noisy start deadline");
        if frame["type"] == "started"
            && frame["executionGenerationId"] == noisy["executionGenerationId"]
        {
            break;
        }
        assert_eq!(
            frame["executionGenerationId"],
            target["executionGenerationId"]
        );
        append_output(&frame, &mut cursor, &mut output);
    }

    let (pipe, capacity) = fill_stdout(&stdout);
    thread::sleep(Duration::from_millis(400));

    let token = format!("tok-{}", Uuid::new_v4());
    send_frame(
        &mut stdin,
        "input",
        merge(
            target.clone(),
            json!({"inputSeq":1,"data":STANDARD.encode(format!("{token}\r\n"))}),
        ),
    );
    assert_eq!(
        unsafe { WaitForSingleObject(process.0, 5000) },
        WAIT_OBJECT_0,
        "natural target did not exit under backpressure"
    );
    let mut available = 0;
    unsafe { PeekNamedPipe(pipe, None, 0, None, Some(&mut available), None).unwrap() };
    assert!(
        available > capacity,
        "stdout resumed before the retained output was read"
    );
    // Mere output backpressure must not consume the natural drain bound: a
    // reader that stays paused beyond DRAIN_LIMIT still gets every frame,
    // then exited and retired, after it resumes.
    thread::sleep(Duration::from_secs(6));
    unsafe { PeekNamedPipe(pipe, None, 0, None, Some(&mut available), None).unwrap() };
    assert!(
        available > capacity,
        "stdout resumed while the reader was still paused"
    );

    let mut exited = false;
    let mut retired = false;
    let deadline = Instant::now() + Duration::from_secs(12);
    while !retired {
        let frame = read_before(
            &mut stdout,
            pipe,
            deadline,
            "natural exit did not retire under backpressure",
        );
        if frame["executionGenerationId"] != target["executionGenerationId"] {
            continue;
        }
        match frame["type"].as_str().unwrap() {
            "output" => {
                assert!(!exited, "output after exited");
                append_output(&frame, &mut cursor, &mut output);
            }
            "exited" => {
                assert_eq!(frame["exitCode"], 0);
                assert!(!exited);
                assert!(
                    String::from_utf8_lossy(&output).contains(&format!("NATURAL_{token}")),
                    "output token missing before exited"
                );
                exited = true;
            }
            "retired" => {
                assert!(exited, "retired before exited");
                retired = true;
            }
            other => panic!("unexpected target frame {other}"),
        }
    }

    send_frame(&mut stdin, "shutdown", authority(1, AUTHORITY));
    let shutdown_deadline = Instant::now() + Duration::from_secs(12);
    loop {
        if read_before(&mut stdout, pipe, shutdown_deadline, "shutdown deadline")["type"]
            == "shutdown-complete"
        {
            break;
        }
    }
    assert!(wait_before(&mut child.0, shutdown_deadline, "executor exit deadline").success());
}

#[test]
fn deferred_start_close_is_durable_and_does_not_block_other_executions() {
    fn wait_marker(path: &std::path::Path, expected: &str, deadline: Instant, detail: &str) {
        loop {
            if std::fs::read_to_string(path).is_ok_and(|contents| contents == expected) {
                return;
            }
            assert!(Instant::now() < deadline, "{detail}");
            thread::sleep(Duration::from_millis(10));
        }
    }
    fn start(e: &Value, scope: &str, command: &str, args: Vec<String>, env: Value) -> Value {
        merge(
            merge(authority(1, AUTHORITY), e.clone()),
            json!({"scopeKey":scope,"command":command,"args":args,
                "cwd":std::env::current_dir().unwrap().to_string_lossy(),
                "env":env,"cols":80,"rows":24}),
        )
    }
    fn waiting_start(e: &Value, scope: &str, marker: &std::path::Path) -> Value {
        let mut env = environment();
        env.insert("EXECD_ORDER_MARKER".into(), marker.to_string_lossy().into());
        start(
            e,
            scope,
            "powershell.exe",
            vec!["-NoLogo".into(), "-NoProfile".into(), "-Command".into(),
                "[Console]::ReadLine() | Out-Null; [IO.File]::WriteAllText($env:EXECD_ORDER_MARKER, 'ok'); Start-Sleep -Seconds 120".into()],
            json!(env),
        )
    }
    fn pressure_start(
        e: &Value,
        scope: &str,
        ready: &std::path::Path,
        emitted: &std::path::Path,
        marker: &std::path::Path,
    ) -> Value {
        let mut env = environment();
        env.insert("EXECD_READY_MARKER".into(), ready.to_string_lossy().into());
        env.insert("EXECD_EMIT_MARKER".into(), emitted.to_string_lossy().into());
        env.insert("EXECD_ORDER_MARKER".into(), marker.to_string_lossy().into());
        start(
            e,
            scope,
            "powershell.exe",
            vec!["-NoLogo".into(), "-NoProfile".into(), "-Command".into(),
                "[IO.File]::WriteAllText($env:EXECD_READY_MARKER, 'ready'); $emit = [Console]::ReadLine(); [Console]::WriteLine('ACTIVE_OUTPUT_' + $emit); [IO.File]::WriteAllText($env:EXECD_EMIT_MARKER, $emit); $input = [Console]::ReadLine(); [IO.File]::WriteAllText($env:EXECD_ORDER_MARKER, $input); Start-Sleep -Seconds 120".into()],
            json!(env),
        )
    }

    let dir = Dir::new();
    let (mut child, mut stdin, mut stdout) = raw_service(&dir);
    let pipe = HANDLE(stdout.get_ref().as_raw_handle());
    let start_deadline = Instant::now() + Duration::from_secs(12);

    let active = execution(1);
    let active_ready = dir.0.join("active-ready");
    let active_emitted = dir.0.join("active-emitted");
    let active_marker = dir.0.join("active-input");
    send_frame(
        &mut stdin,
        "start",
        pressure_start(
            &active,
            "active",
            &active_ready,
            &active_emitted,
            &active_marker,
        ),
    );
    let active_started = read_before(&mut stdout, pipe, start_deadline, "active start deadline");
    assert_eq!(active_started["type"], "started");
    assert_eq!(
        active_started["executionGenerationId"],
        active["executionGenerationId"]
    );
    let ready_deadline = Instant::now() + Duration::from_secs(8);
    wait_marker(
        &active_ready,
        "ready",
        ready_deadline,
        "active PowerShell was not ready before pressure",
    );
    let mut active_cursor = 0u64;
    let mut active_output = Vec::new();
    let active_process = JobGuard(unsafe {
        OpenProcess(
            PROCESS_SYNCHRONIZE,
            false,
            active_started["pid"].as_u64().unwrap() as u32,
        )
        .unwrap()
    });
    let noisy = execution(2);
    send_frame(
        &mut stdin,
        "start",
        start(
            &noisy,
            "noisy",
            "cmd.exe",
            vec![
                "/d".into(),
                "/q".into(),
                "/c".into(),
                "for /l %i in (1,1,1000000) do @echo 123456789012345678901234567890".into(),
            ],
            json!(environment()),
        ),
    );
    // Multiplexed output from the active execution may interleave while this start is pending.
    let noisy_start_deadline = Instant::now() + Duration::from_secs(12);
    let mut first = read_before(
        &mut stdout,
        pipe,
        noisy_start_deadline,
        "noisy start deadline",
    );
    while first["type"] == "output"
        && first["executionGenerationId"] == active["executionGenerationId"]
    {
        append_output(&first, &mut active_cursor, &mut active_output);
        first = read_before(
            &mut stdout,
            pipe,
            noisy_start_deadline,
            "noisy start deadline",
        );
    }
    assert_eq!(first["type"], "started");
    assert_eq!(
        first["executionGenerationId"],
        noisy["executionGenerationId"]
    );
    let (pipe, capacity) = fill_stdout(&stdout);
    // Let the writer channel and dispatcher output queue fill as well.
    thread::sleep(Duration::from_millis(400));
    // Fill the control-response reserve as well. A cancellation must still
    // leave unrelated input able to reach its running execution.
    for _ in 0..8 {
        send_frame(&mut stdin, "inventory", authority(1, AUTHORITY));
    }

    let earlier = execution(3);
    let earlier_marker = dir.0.join("earlier-input");
    send_frame(
        &mut stdin,
        "start",
        waiting_start(&earlier, "earlier", &earlier_marker),
    );
    let canceled = execution(4);
    let canceled_marker = dir.0.join("canceled-process");
    let canceled_command = format!("echo spawned > \"{}\"", canceled_marker.display());
    send_frame(
        &mut stdin,
        "start",
        start(
            &canceled,
            "canceled",
            "cmd.exe",
            vec!["/d".into(), "/c".into(), canceled_command.clone()],
            json!(environment()),
        ),
    );
    send_frame(
        &mut stdin,
        "input",
        merge(
            canceled.clone(),
            json!({"inputSeq":1,"data":STANDARD.encode(b"before-close\r\n")}),
        ),
    );
    send_frame(&mut stdin, "close", canceled.clone());
    let emit_input = format!("emit-{}", Uuid::new_v4());
    send_frame(
        &mut stdin,
        "input",
        merge(
            active.clone(),
            json!({"inputSeq":1,"data":STANDARD.encode(format!("{emit_input}\r\n"))}),
        ),
    );
    let emit_deadline = Instant::now() + Duration::from_secs(8);
    wait_marker(
        &active_emitted,
        &emit_input,
        emit_deadline,
        "active execution did not emit its triggered output",
    );
    // The triggered frame is now queued behind the full dispatcher. Give its
    // controller time to consume it and block on the shared event channel.
    thread::sleep(Duration::from_millis(300));
    let mut available = 0;
    unsafe { PeekNamedPipe(pipe, None, 0, None, Some(&mut available), None).unwrap() };
    assert!(available > capacity, "stdout was no longer stalled");

    let wake_input = format!("wake-{}", Uuid::new_v4());
    send_frame(
        &mut stdin,
        "input",
        merge(
            active.clone(),
            json!({"inputSeq":2,"data":STANDARD.encode(format!("{wake_input}\r\n"))}),
        ),
    );
    let input_deadline = Instant::now() + Duration::from_secs(8);
    wait_marker(
        &active_marker,
        &wake_input,
        input_deadline,
        "unrelated input did not complete under backpressure",
    );
    let mut available = 0;
    unsafe { PeekNamedPipe(pipe, None, 0, None, Some(&mut available), None).unwrap() };
    assert!(
        available > capacity,
        "stdout resumed before the input marker arrived"
    );
    assert_eq!(
        unsafe { WaitForSingleObject(active_process.0, 0) },
        WAIT_TIMEOUT
    );
    let job_name = format!(
        "Local\\poracode-execd-{ROOT}-{}",
        canceled["executionGenerationId"].as_str().unwrap()
    );
    let wide: Vec<u16> = job_name.encode_utf16().chain(Some(0)).collect();
    assert_eq!(
        unsafe { OpenJobObjectW(0x0004, false, PCWSTR(wide.as_ptr())) }
            .unwrap_err()
            .code(),
        ERROR_FILE_NOT_FOUND.to_hresult()
    );
    assert!(!canceled_marker.exists());

    send_frame(
        &mut stdin,
        "input",
        merge(
            earlier.clone(),
            json!({"inputSeq":1,"data":STANDARD.encode(b"wake\r\n")}),
        ),
    );
    let following = execution(5);
    let following_marker = dir.0.join("following-input");
    send_frame(
        &mut stdin,
        "start",
        waiting_start(&following, "following", &following_marker),
    );
    send_frame(
        &mut stdin,
        "input",
        merge(
            following.clone(),
            json!({"inputSeq":1,"data":STANDARD.encode(b"wake\r\n")}),
        ),
    );
    send_frame(&mut stdin, "close", noisy);
    let (tx, frames) = mpsc::channel();
    let reader = thread::spawn(move || {
        for line in stdout.lines() {
            let Ok(line) = line else { break };
            let Ok(frame) = serde_json::from_str::<Value>(&line) else {
                break;
            };
            if tx.send(frame).is_err() {
                break;
            }
        }
    });
    let expected_output = format!("ACTIVE_OUTPUT_{emit_input}");
    let deadline = Instant::now() + Duration::from_secs(12);
    let mut refusal = false;
    let mut following_started = false;
    let mut active_output_seen = false;
    while !refusal
        || !following_started
        || !active_output_seen
        || !earlier_marker.exists()
        || !following_marker.exists()
    {
        assert!(
            Instant::now() < deadline,
            "ordered actions did not complete"
        );
        let frame = frames.recv_timeout(Duration::from_millis(100));
        if let Ok(frame) = frame {
            if frame["executionGenerationId"] == canceled["executionGenerationId"] {
                assert_ne!(frame["type"], "started");
                assert_eq!(frame["type"], "error");
                assert_eq!(frame["code"], "launch");
                assert_eq!(frame["detail"], "terminal launch not admitted");
                refusal = true;
            } else if frame["executionGenerationId"] == active["executionGenerationId"] {
                // The triggered frame was retained while stdout was stalled; it
                // must arrive after resume without gaps or reordering.
                append_output(&frame, &mut active_cursor, &mut active_output);
                active_output_seen =
                    String::from_utf8_lossy(&active_output).contains(&expected_output);
            } else {
                assert_ne!(frame["type"], "error");
                following_started |= frame["type"] == "started"
                    && frame["executionGenerationId"] == following["executionGenerationId"];
            }
        }
    }
    assert!(active_output_seen);
    assert!(!canceled_marker.exists());
    assert_eq!(
        unsafe { WaitForSingleObject(active_process.0, 0) },
        WAIT_TIMEOUT
    );
    send_frame(&mut stdin, "shutdown", authority(1, AUTHORITY));
    let shutdown_deadline = Instant::now() + Duration::from_secs(12);
    loop {
        assert!(Instant::now() < shutdown_deadline, "shutdown deadline");
        let frame = frames
            .recv_timeout(shutdown_deadline.saturating_duration_since(Instant::now()))
            .expect("shutdown deadline");
        if frame["type"] == "shutdown-complete" {
            break;
        }
        assert_ne!(frame["type"], "error");
        assert_ne!(
            frame["executionGenerationId"],
            canceled["executionGenerationId"]
        );
    }
    assert!(wait_before(&mut child.0, shutdown_deadline, "executor exit deadline").success());
    drop(stdin);
    while !reader.is_finished() {
        assert!(Instant::now() < shutdown_deadline, "reader exit deadline");
        thread::sleep(Duration::from_millis(5));
    }
    reader.join().unwrap();
    let mut restarted = Service::new(&dir, "open");
    let barrier = restarted.open(1);
    let row = barrier["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["executionGenerationId"] == canceled["executionGenerationId"])
        .unwrap();
    assert_eq!(row["state"], "not-admitted");
    assert_eq!(row["operationId"], canceled["operationId"]);
    assert_eq!(row["operationSeq"], canceled["operationSeq"]);
    assert_eq!(row["leaseId"], canceled["leaseId"]);
    assert_eq!(row["scopeKey"], "canceled");
    assert!(row["pid"].is_null());
    assert!(row["creationTicks"].is_null());
    restarted.start(&canceled, "canceled", &canceled_command);
    assert_eq!(restarted.next()["detail"], "terminal launch not admitted");
    assert!(!canceled_marker.exists());
    assert_eq!(
        unsafe { OpenJobObjectW(0x0004, false, PCWSTR(wide.as_ptr())) }
            .unwrap_err()
            .code(),
        ERROR_FILE_NOT_FOUND.to_hresult()
    );
    restarted.shutdown();
}

#[test]
fn multiplexed_terminals_keep_streams_and_inventory_separate() {
    let dir = Dir::new();
    let mut s = Service::new(&dir, "create");
    let barrier = s.open(1);
    assert_eq!(barrier["highestAdmittedOperationSeq"], 0);
    let a = execution(1);
    let b = execution(2);
    s.start(&a, "scope-a", "set /p x=&echo FIRST_!x!");
    s.start(&b, "scope-b", "set /p x=&echo SECOND_!x!");
    let mut started = 0;
    while started < 2 {
        let f = s.next();
        assert_ne!(f["type"], "error");
        if f["type"] == "started" {
            started += 1;
        }
    }
    s.send(
        "input",
        merge(
            a.clone(),
            json!({"inputSeq":1,"data":STANDARD.encode(b"one\r\n")}),
        ),
    );
    s.send(
        "input",
        merge(
            b.clone(),
            json!({"inputSeq":1,"data":STANDARD.encode(b"two\r\n")}),
        ),
    );
    let mut output = [Vec::new(), Vec::new()];
    let mut cursors = [0u64; 2];
    let mut retired = 0;
    while retired < 2 {
        let f = s.next();
        assert_ne!(f["type"], "error");
        let index = if f["executionGenerationId"] == a["executionGenerationId"] {
            0
        } else {
            1
        };
        if f["type"] == "output" {
            assert_eq!(f["fromByte"], cursors[index]);
            let bytes = STANDARD.decode(f["data"].as_str().unwrap()).unwrap();
            cursors[index] += bytes.len() as u64;
            assert_eq!(f["toByte"], cursors[index]);
            output[index].extend(bytes);
        }
        if f["type"] == "retired" {
            retired += 1;
        }
    }
    assert!(String::from_utf8_lossy(&output[0]).contains("FIRST_one"));
    assert!(String::from_utf8_lossy(&output[1]).contains("SECOND_two"));
    s.send("inventory", authority(1, AUTHORITY));
    let inventory = s.next();
    assert_eq!(inventory["highestAdmittedOperationSeq"], 2);
    assert_eq!(inventory["items"].as_array().unwrap().len(), 2);
    assert!(!inventory.to_string().contains("FIRST_"));
    assert!(
        inventory["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|i| i["state"] == "retired" && i["proof"]["kernelEmpty"] == true)
    );
    s.shutdown();
    let database = std::fs::read(dir.0.join("custody.sqlite3")).unwrap();
    for secret in ["FIRST_!x!", "FIRST_one", "PRIVATE_EXECD_ENV_MARKER"] {
        assert!(
            !database
                .windows(secret.len())
                .any(|part| part == secret.as_bytes())
        );
    }
}

#[test]
fn late_controls_for_retired_execution_are_ignored_but_identity_mismatches_fail() {
    let dir = Dir::new();
    let e = execution(1);
    let mut service = Service::new(&dir, "create");
    service.open(1);
    service.start(&e, "scope", "echo done");
    loop {
        let frame = service.next();
        assert_ne!(frame["type"], "error");
        if frame["type"] == "retired" {
            break;
        }
    }
    service.send("inventory", authority(1, AUTHORITY));
    assert_eq!(service.next()["type"], "inventory");
    for (kind, fields) in [
        ("close", json!({})),
        (
            "input",
            json!({"inputSeq":1,"data":STANDARD.encode(b"late")}),
        ),
        ("resize", json!({"cols":80,"rows":24})),
        ("pause", json!({})),
        ("resume", json!({})),
        ("clear", json!({})),
    ] {
        service.send(kind, merge(e.clone(), fields));
    }
    service.send("inventory", authority(1, AUTHORITY));
    assert_eq!(service.next()["type"], "inventory");
    thread::sleep(Duration::from_secs(8));
    assert!(
        service.child.try_wait().unwrap().is_none(),
        "acknowledged close armed a deadline"
    );
    service.shutdown();
    drop(service);
    for field in [
        "executionGenerationId",
        "operationId",
        "operationSeq",
        "leaseId",
    ] {
        let mut service = Service::new(&dir, "open");
        service.open(1);
        let mut wrong = e.clone();
        wrong[field] = if field == "operationSeq" {
            json!(2)
        } else {
            json!(Uuid::new_v4().to_string())
        };
        service.send("close", wrong);
        let error = service.next();
        assert_eq!(error["type"], "error");
        assert_eq!(error["code"], "protocol");
        assert!(!service.wait().success());
    }
}

#[test]
fn wrong_live_lease_controls_fail_closed_and_retire_the_execution() {
    for (kind, fields) in [
        (
            "input",
            json!({"inputSeq":2,"data":STANDARD.encode(b"forbidden\r\n")}),
        ),
        ("resize", json!({"cols":120,"rows":40})),
        ("close", json!({})),
    ] {
        let dir = Dir::new();
        let marker = dir.0.join("unauthorized-input");
        let e = execution(1);
        let mut service = Service::new(&dir, "create");
        service.open(1);
        service.start(
            &e,
            "scope",
            &format!(
                "set /p x=&echo AUTHORIZED_!x!&set /p y=&echo !y! > \"{}\"&ping -n 30 127.0.0.1 >nul",
                marker.display()
            ),
        );
        let mut cursor = 0;
        let mut output = Vec::new();
        let started = loop {
            let frame = service.next();
            assert_ne!(frame["type"], "error");
            if frame["type"] == "output" {
                append_output(&frame, &mut cursor, &mut output);
            } else if frame["type"] == "started" {
                break frame;
            }
        };
        let process = JobGuard(unsafe {
            OpenProcess(
                PROCESS_SYNCHRONIZE,
                false,
                started["pid"].as_u64().unwrap() as u32,
            )
            .unwrap()
        });
        service.send(
            "input",
            merge(
                e.clone(),
                json!({"inputSeq":1,"data":STANDARD.encode(b"allowed\r\n")}),
            ),
        );
        while !String::from_utf8_lossy(&output).contains("AUTHORIZED_allowed") {
            let frame = service.next();
            assert_ne!(frame["type"], "error");
            if frame["type"] == "output" {
                append_output(&frame, &mut cursor, &mut output);
            }
        }
        assert_eq!(unsafe { WaitForSingleObject(process.0, 0) }, WAIT_TIMEOUT);
        assert!(!marker.exists());

        let mut wrong = e.clone();
        wrong["leaseId"] = json!(Uuid::new_v4().to_string());
        service.send(kind, merge(wrong, fields));
        let error = loop {
            let frame = service.next();
            if frame["type"] == "error" {
                break frame;
            }
        };
        assert_eq!(error["code"], "protocol", "{kind}");
        assert!(!service.wait().success(), "{kind}");
        assert_eq!(unsafe { WaitForSingleObject(process.0, 0) }, WAIT_OBJECT_0);
        assert!(!marker.exists(), "{kind}");

        let mut reopened = Service::new(&dir, "open");
        let inventory = reopened.open(1);
        assert_eq!(inventory["items"][0]["leaseId"], e["leaseId"]);
        assert_eq!(inventory["items"][0]["state"], "retired");
        assert_eq!(inventory["items"][0]["proof"]["kernelEmpty"], true);
        reopened.shutdown();
    }
}

#[test]
fn other_sessions_never_authorize_job_absence_or_termination() {
    let dir = Dir::new();
    let mut initial = Service::new(&dir, "create");
    initial.open(1);
    initial.shutdown();
    drop(initial);
    let present = execution(1);
    let absent = execution(2);
    let name = format!(
        "Local\\poracode-execd-{ROOT}-{}",
        present["executionGenerationId"].as_str().unwrap()
    );
    let missing_name = format!(
        "Local\\poracode-execd-{ROOT}-{}",
        absent["executionGenerationId"].as_str().unwrap()
    );
    record_starting(&dir, &present, &name);
    record_starting(&dir, &absent, &missing_name);
    let db = rusqlite::Connection::open(dir.0.join("custody.sqlite3")).unwrap();
    db.execute("UPDATE executions SET session_id='different-session'", [])
        .unwrap();
    drop(db);
    let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    let job = JobGuard(unsafe { CreateJobObjectW(None, PCWSTR(wide.as_ptr())).unwrap() });
    let mut foreign = ChildGuard(
        Command::new("cmd.exe")
            .args(["/d", "/c", "ping -n 30 127.0.0.1 >nul"])
            .spawn()
            .unwrap(),
    );
    unsafe {
        AssignProcessToJobObject(job.0, HANDLE(foreign.0.as_raw_handle())).unwrap();
    }
    let mut service = Service::new(&dir, "open");
    let barrier = service.open(1);
    assert_eq!(barrier["items"].as_array().unwrap().len(), 2);
    assert!(
        barrier["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["state"] == "unresolved" && item["proof"].is_null())
    );
    assert!(foreign.0.try_wait().unwrap().is_none());
    service.shutdown();
    assert!(foreign.0.try_wait().unwrap().is_none());
}

#[test]
fn input_pressure_is_budgeted_per_terminal() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    let first = execution(1);
    let second = execution(2);
    service.start(&first, "first", "ping -n 30 127.0.0.1 >nul");
    service.start(&second, "second", "ping -n 30 127.0.0.1 >nul");
    let mut started = 0;
    while started < 2 {
        let frame = service.next();
        assert_ne!(frame["type"], "error");
        if frame["type"] == "started" {
            started += 1;
        }
    }
    let data = STANDARD.encode(vec![b'x'; 64 * 1024]);
    for seq in 1..=48 {
        for execution in [&first, &second] {
            service.send(
                "input",
                merge(execution.clone(), json!({"inputSeq":seq,"data":data})),
            );
        }
    }
    service.send("inventory", authority(1, AUTHORITY));
    loop {
        let frame = service.next();
        assert_ne!(frame["type"], "error");
        if frame["type"] == "inventory" {
            break;
        }
    }
    service.send("close", first);
    service.send("close", second);
    let mut retired = 0;
    while retired < 2 {
        let frame = service.next();
        assert_ne!(frame["type"], "error");
        if frame["type"] == "retired" {
            retired += 1;
        }
    }
    service.shutdown();
}

#[test]
fn input_budget_exhaustion_retires_only_the_affected_terminal() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    let first = execution(1);
    let second = execution(2);
    service.start(&first, "first", "ping -n 30 127.0.0.1 >nul");
    service.start(&second, "second", "ping -n 30 127.0.0.1 >nul");
    let mut started = 0;
    while started < 2 {
        let frame = service.next();
        assert_ne!(frame["type"], "error");
        if frame["type"] == "started" {
            started += 1;
        }
    }
    let data = STANDARD.encode(vec![b'x'; 64 * 1024]);
    let mut pressure = None;
    for seq in 1..=512 {
        service.send(
            "input",
            merge(first.clone(), json!({"inputSeq":seq,"data":data})),
        );
        while let Ok(frame) = service.frames.try_recv() {
            if frame["type"] == "error" {
                pressure = Some(frame);
                break;
            }
        }
        if pressure.is_some() {
            break;
        }
    }
    let pressure = pressure.expect("input budget did not fill");
    assert_eq!(pressure["code"], "control");
    assert_eq!(pressure["detail"], "terminal input budget exhausted");
    assert_eq!(
        pressure["executionGenerationId"],
        first["executionGenerationId"]
    );
    loop {
        let frame = service.next();
        assert_ne!(frame["type"], "error");
        if frame["type"] == "retired" {
            assert_eq!(
                frame["executionGenerationId"],
                first["executionGenerationId"]
            );
            break;
        }
    }
    assert!(service.child.try_wait().unwrap().is_none());
    service.send("inventory", authority(1, AUTHORITY));
    loop {
        let frame = service.next();
        assert_ne!(frame["type"], "error");
        if frame["type"] == "inventory" {
            assert!(frame["items"].as_array().unwrap().iter().any(
                |item| item["executionGenerationId"] == second["executionGenerationId"]
                    && item["state"] == "running"
            ));
            break;
        }
    }
    service.send("close", second.clone());
    loop {
        let frame = service.next();
        assert_ne!(frame["type"], "error");
        if frame["type"] == "retired" {
            assert_eq!(
                frame["executionGenerationId"],
                second["executionGenerationId"]
            );
            break;
        }
    }
    service.shutdown();
}

#[test]
fn invalid_input_sequence_is_service_fatal() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    let first = execution(1);
    let second = execution(2);
    service.start(&first, "first", "ping -n 30 127.0.0.1 >nul");
    service.start(&second, "second", "ping -n 30 127.0.0.1 >nul");
    let mut started = 0;
    while started < 2 {
        let frame = service.next();
        assert_ne!(frame["type"], "error");
        if frame["type"] == "started" {
            started += 1;
        }
    }
    service.send(
        "input",
        merge(first, json!({"inputSeq":2,"data":STANDARD.encode(b"x")})),
    );
    loop {
        let frame = service.next();
        if frame["type"] == "error" {
            assert_eq!(frame["code"], "protocol");
            assert!(frame.get("executionGenerationId").is_none());
            break;
        }
    }
    assert!(!service.wait().success());
    let db = rusqlite::Connection::open(dir.0.join("custody.sqlite3")).unwrap();
    let retired: u32 = db
        .query_row(
            "SELECT count(*) FROM executions WHERE state='retired' AND proof=1",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(retired, 2);
}

#[test]
fn shutdown_does_not_acknowledge_failed_instance_close() {
    let dir = Dir::new();
    let mut first = Service::new(&dir, "create");
    first.open(1);
    first.shutdown();
    drop(first);
    let db = rusqlite::Connection::open(dir.0.join("custody.sqlite3")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_instance_close BEFORE UPDATE OF closed ON instances
        WHEN OLD.closed=0 BEGIN SELECT RAISE(FAIL, 'test close failure'); END;",
    )
    .unwrap();
    drop(db);

    let mut service = Service::new(&dir, "open");
    service.open(1);
    service.send("shutdown", authority(1, AUTHORITY));
    assert!(!service.wait().success());
    loop {
        match service.frames.recv_timeout(Duration::from_secs(2)) {
            Ok(frame) => assert_ne!(frame["type"], "shutdown-complete"),
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => panic!("executor output reader did not finish"),
        }
    }
    let db = rusqlite::Connection::open(dir.0.join("custody.sqlite3")).unwrap();
    let unclosed: u32 = db
        .query_row("SELECT count(*) FROM instances WHERE closed=0", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(unclosed, 1);
}

#[test]
fn immediate_epoch_offer_retires_an_admitted_launch_before_the_barrier() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    let e = execution(1);
    service.start(&e, "scope", "ping -n 30 127.0.0.1 >nul");
    service.send("epoch-offer", authority(2, AUTHORITY));
    let barrier = loop {
        let frame = service.next();
        assert_ne!(frame["type"], "error");
        if frame["type"] == "epoch-barrier" {
            break frame;
        }
    };
    assert_eq!(barrier["items"][0]["state"], "retired");
    assert_eq!(barrier["items"][0]["proof"]["kernelEmpty"], true);
    service.send("epoch-open", authority(2, AUTHORITY));
    assert_eq!(service.next()["type"], "epoch-opened");
    service.send("shutdown", authority(2, AUTHORITY));
    assert_eq!(service.next()["type"], "shutdown-complete");
    assert!(service.wait().success());
    let db = rusqlite::Connection::open(dir.0.join("custody.sqlite3")).unwrap();
    let unclosed: u32 = db
        .query_row("SELECT count(*) FROM instances WHERE closed=0", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(unclosed, 0);
}

#[test]
fn contradictory_live_root_membership_never_terminates_foreign_job() {
    let dir = Dir::new();
    let mut s = Service::new(&dir, "create");
    s.open(1);
    let e = execution(1);
    s.start(&e, "scope", "ping -n 30 127.0.0.1 >nul");
    let started = loop {
        let f = s.next();
        if f["type"] == "started" {
            break f;
        }
        assert_ne!(f["type"], "error");
    };
    let old_process = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            false,
            started["pid"].as_u64().unwrap() as u32,
        )
        .unwrap()
    };
    s.child.kill().unwrap();
    s.child.wait().unwrap();
    assert_eq!(
        unsafe { WaitForSingleObject(old_process, 5000) },
        WAIT_OBJECT_0
    );
    unsafe {
        CloseHandle(old_process).unwrap();
    }
    drop(s);
    let name = format!(
        "Local\\poracode-execd-{ROOT}-{}",
        e["executionGenerationId"].as_str().unwrap()
    );
    let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    let job = unsafe { CreateJobObjectW(None, PCWSTR(wide.as_ptr())).unwrap() };
    let mut foreign_member = Command::new("cmd.exe")
        .args(["/d", "/c", "ping -n 30 127.0.0.1 >nul"])
        .spawn()
        .unwrap();
    let mut foreign_root = Command::new("cmd.exe")
        .args(["/d", "/c", "ping -n 30 127.0.0.1 >nul"])
        .spawn()
        .unwrap();
    unsafe {
        AssignProcessToJobObject(job, HANDLE(foreign_member.as_raw_handle())).unwrap();
    }
    let (mut created, mut exit, mut kernel, mut user) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    unsafe {
        GetProcessTimes(
            HANDLE(foreign_root.as_raw_handle()),
            &mut created,
            &mut exit,
            &mut kernel,
            &mut user,
        )
        .unwrap();
    }
    let ticks =
        ((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime)).to_string();
    let db = rusqlite::Connection::open(dir.0.join("custody.sqlite3")).unwrap();
    db.execute(
        "UPDATE executions SET pid=?1,creation_ticks=?2",
        rusqlite::params![foreign_root.id(), ticks],
    )
    .unwrap();
    drop(db);
    let mut replacement = Service::new(&dir, "open");
    let barrier = replacement.open(1);
    assert_eq!(barrier["items"][0]["state"], "unresolved");
    assert!(barrier["items"][0]["proof"].is_null());
    assert!(foreign_member.try_wait().unwrap().is_none());
    assert!(foreign_root.try_wait().unwrap().is_none());
    replacement.shutdown();
    foreign_member.kill().unwrap();
    foreign_member.wait().unwrap();
    foreign_root.kill().unwrap();
    foreign_root.wait().unwrap();
    unsafe {
        CloseHandle(job).unwrap();
    }
}

#[test]
fn live_prior_service_identity_blocks_inventory_without_signalling_it() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    service.shutdown();
    drop(service);
    let mut foreign = Command::new("cmd.exe")
        .args(["/d", "/c", "ping -n 30 127.0.0.1 >nul"])
        .spawn()
        .unwrap();
    let (mut created, mut exit, mut kernel, mut user) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    unsafe {
        GetProcessTimes(
            HANDLE(foreign.as_raw_handle()),
            &mut created,
            &mut exit,
            &mut kernel,
            &mut user,
        )
        .unwrap();
    }
    let ticks =
        ((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime)).to_string();
    let db = rusqlite::Connection::open(dir.0.join("custody.sqlite3")).unwrap();
    db.execute(
        "INSERT INTO instances VALUES(?1,?2,?3,?4,(SELECT session_id FROM instances LIMIT 1),0,unixepoch())",
        rusqlite::params![
            Uuid::new_v4().to_string(),
            Uuid::new_v4().to_string(),
            foreign.id(),
            ticks
        ],
    )
    .unwrap();
    drop(db);
    let output = Command::new(env!("CARGO_BIN_EXE_poracode-execd"))
        .args(["--serve", NONCE, ROOT, "open"])
        .arg(&dir.0)
        .output()
        .unwrap();
    assert!(!output.status.success());
    let frame: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(frame["type"], "error");
    assert!(foreign.try_wait().unwrap().is_none());
    foreign.kill().unwrap();
    foreign.wait().unwrap();
}

#[test]
fn crash_with_absent_job_and_exited_root_stays_unresolved() {
    let dir = Dir::new();
    let mut s = Service::new(&dir, "create");
    s.open(1);
    let e = execution(1);
    s.start_program(
        &e,
        "scope",
        "ping.exe",
        vec!["-n".into(), "30".into(), "127.0.0.1".into()],
    );
    let started = loop {
        let f = s.next();
        if f["type"] == "started" {
            break f;
        }
        assert_ne!(f["type"], "error");
    };
    let process = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            false,
            started["pid"].as_u64().unwrap() as u32,
        )
        .unwrap()
    };
    s.child.kill().unwrap();
    s.child.wait().unwrap();
    assert_eq!(unsafe { WaitForSingleObject(process, 5000) }, WAIT_OBJECT_0);
    drop(s);
    let name = format!(
        "Local\\poracode-execd-{ROOT}-{}",
        e["executionGenerationId"].as_str().unwrap()
    );
    let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    let error = unsafe { OpenJobObjectW(0x0004, false, PCWSTR(wide.as_ptr())) }.unwrap_err();
    assert_eq!(error.code(), ERROR_FILE_NOT_FOUND.to_hresult());
    let db = rusqlite::Connection::open(dir.0.join("custody.sqlite3")).unwrap();
    let (state, pid, creation): (String, u32, String) = db
        .query_row(
            "SELECT state,pid,creation_ticks FROM executions WHERE generation_id=?1",
            [e["executionGenerationId"].as_str().unwrap()],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(state, "running");
    assert_eq!(pid as u64, started["pid"].as_u64().unwrap());
    assert_eq!(creation, started["creationTicks"].as_str().unwrap());
    drop(db);
    let mut replacement = Service::new(&dir, "open");
    for _ in 0..2 {
        let barrier = replacement.open(1);
        assert_eq!(barrier["highestAdmittedOperationSeq"], 1);
        assert_eq!(barrier["items"][0]["pid"], started["pid"]);
        assert_eq!(
            barrier["items"][0]["creationTicks"],
            started["creationTicks"]
        );
        assert_eq!(barrier["items"][0]["state"], "unresolved");
        assert!(barrier["items"][0]["proof"].is_null());
    }
    replacement.shutdown();
    drop(replacement);
    let mut reopened = Service::new(&dir, "open");
    let barrier = reopened.open(1);
    assert_eq!(barrier["items"][0]["state"], "unresolved");
    assert!(barrier["items"][0]["proof"].is_null());
    reopened.start(&execution(2), "scope", "exit 0");
    let error = reopened.next();
    assert_eq!(error["type"], "error");
    assert_eq!(error["code"], "protocol");
    assert!(!reopened.wait().success());
    unsafe {
        CloseHandle(process).unwrap();
    }
}

#[test]
fn close_reports_retirement_only_after_root_process_is_signaled() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    let e = execution(1);
    service.start_program(
        &e,
        "scope",
        "ping.exe",
        vec!["-n".into(), "30".into(), "127.0.0.1".into()],
    );
    let started = loop {
        let frame = service.next();
        assert_ne!(frame["type"], "error");
        if frame["type"] == "started" {
            break frame;
        }
    };
    let process = unsafe {
        OpenProcess(
            PROCESS_SYNCHRONIZE,
            false,
            started["pid"].as_u64().unwrap() as u32,
        )
        .unwrap()
    };
    service.send("close", e);
    loop {
        let frame = service.next();
        assert_ne!(frame["type"], "error");
        if frame["type"] == "retired" {
            break;
        }
    }
    assert_eq!(unsafe { WaitForSingleObject(process, 0) }, WAIT_OBJECT_0);
    unsafe { CloseHandle(process).unwrap() };
    service.shutdown();
}

#[test]
fn earlier_exited_child_without_a_retained_handle_remains_unresolved() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    let e = execution(1);
    let script = "$p=Start-Process -FilePath $env:ComSpec -ArgumentList '/d','/c','exit 0' -PassThru -NoNewWindow; $p.WaitForExit(); $id=$p.Id; $p.Dispose(); [Console]::WriteLine('CHILD_DONE_'+$id); Start-Sleep -Seconds 120";
    let encoded = STANDARD.encode(
        script
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>(),
    );
    service.start_program(
        &e,
        "scope",
        "powershell.exe",
        vec!["-NoProfile".into(), "-EncodedCommand".into(), encoded],
    );
    let mut output = Vec::new();
    let child_pid = loop {
        let frame = service.next();
        assert_ne!(frame["type"], "error");
        if frame["type"] == "output" {
            output.extend(STANDARD.decode(frame["data"].as_str().unwrap()).unwrap());
            let text = String::from_utf8_lossy(&output);
            if let Some(tail) = text.split("CHILD_DONE_").nth(1) {
                let digits: String = tail.chars().take_while(char::is_ascii_digit).collect();
                if !digits.is_empty() && tail.len() > digits.len() {
                    break digits.parse::<usize>().unwrap();
                }
            }
        }
    };
    let name = format!(
        "Local\\poracode-execd-{ROOT}-{}",
        e["executionGenerationId"].as_str().unwrap()
    );
    let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    let job = JobGuard(unsafe { OpenJobObjectW(0x0004, false, PCWSTR(wide.as_ptr())).unwrap() });
    #[repr(C)]
    struct ProcessList {
        assigned: u32,
        listed: u32,
        ids: [usize; 16],
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let mut list = ProcessList {
            assigned: 0,
            listed: 0,
            ids: [0; 16],
        };
        unsafe {
            QueryInformationJobObject(
                Some(job.0),
                JobObjectBasicProcessIdList,
                (&mut list as *mut ProcessList).cast(),
                std::mem::size_of::<ProcessList>() as u32,
                None,
            )
            .unwrap()
        };
        if !list.ids[..list.listed as usize].contains(&child_pid) {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "exited child remained in the job list"
        );
        thread::yield_now();
    }
    service.send("close", e.clone());
    loop {
        let frame = service.next();
        assert_ne!(frame["type"], "retired");
        if frame["type"] == "error" {
            assert_eq!(frame["code"], "retirement");
            assert_eq!(frame["executionGenerationId"], e["executionGenerationId"]);
            break;
        }
    }
    service.send("inventory", authority(1, AUTHORITY));
    let inventory = loop {
        let frame = service.next();
        if frame["type"] == "inventory" {
            break frame;
        }
    };
    assert_eq!(inventory["items"][0]["state"], "unresolved");
    assert!(inventory["items"][0]["proof"].is_null());
    service.shutdown();
    drop(service);
    drop(job);
    let mut replacement = Service::new(&dir, "open");
    let barrier = replacement.open(1);
    assert_eq!(barrier["items"][0]["state"], "unresolved");
    assert!(barrier["items"][0]["proof"].is_null());
    replacement.shutdown();
}

#[test]
fn absent_job_without_started_identity_remains_unresolved() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    service.shutdown();
    drop(service);
    let e = execution(1);
    let name = format!(
        "Local\\poracode-execd-{ROOT}-{}",
        e["executionGenerationId"].as_str().unwrap()
    );
    let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    unsafe {
        SetLastError(WIN32_ERROR(0));
    }
    let job = JobGuard(unsafe { CreateJobObjectW(None, PCWSTR(wide.as_ptr())).unwrap() });
    assert_ne!(unsafe { GetLastError() }, ERROR_ALREADY_EXISTS);
    record_starting(&dir, &e, &name);
    drop(job); // Simulate executor death before CreateProcess.
    let error = unsafe { OpenJobObjectW(0x0004, false, PCWSTR(wide.as_ptr())) }.unwrap_err();
    assert_eq!(error.code(), ERROR_FILE_NOT_FOUND.to_hresult());
    let mut replacement = Service::new(&dir, "open");
    let barrier = replacement.open(1);
    assert_eq!(barrier["highestAdmittedOperationSeq"], 1);
    assert!(barrier["items"][0]["pid"].is_null());
    assert_eq!(barrier["items"][0]["state"], "unresolved");
    assert!(barrier["items"][0]["proof"].is_null());
    replacement.shutdown();
}

#[test]
fn created_process_before_started_commit_is_terminated_via_named_job() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    service.shutdown();
    drop(service);
    let e = execution(1);
    let name = format!(
        "Local\\poracode-execd-{ROOT}-{}",
        e["executionGenerationId"].as_str().unwrap()
    );
    let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    unsafe {
        SetLastError(WIN32_ERROR(0));
    }
    let job = JobGuard(unsafe { CreateJobObjectW(None, PCWSTR(wide.as_ptr())).unwrap() });
    assert_ne!(unsafe { GetLastError() }, ERROR_ALREADY_EXISTS);
    record_starting(&dir, &e, &name);
    let mut process = ChildGuard(
        Command::new("powershell.exe")
            .args(["-NoProfile", "-Command", "Start-Sleep -Seconds 30"])
            .spawn()
            .unwrap(),
    );
    let mut second = ChildGuard(
        Command::new("ping.exe")
            .args(["-n", "30", "127.0.0.1"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    unsafe {
        AssignProcessToJobObject(job.0, HANDLE(process.0.as_raw_handle())).unwrap();
        AssignProcessToJobObject(job.0, HANDLE(second.0.as_raw_handle())).unwrap();
    }
    assert!(process.0.try_wait().unwrap().is_none());
    assert!(second.0.try_wait().unwrap().is_none());
    let mut replacement = Service::new(&dir, "open");
    replacement.send("epoch-offer", authority(1, AUTHORITY));
    let barrier = replacement.next();
    assert_eq!(barrier["type"], "epoch-barrier");
    assert_eq!(barrier["highestAdmittedOperationSeq"], 1);
    assert!(barrier["items"][0]["pid"].is_null());
    assert_eq!(barrier["items"][0]["state"], "retired");
    assert_eq!(barrier["items"][0]["proof"]["kernelEmpty"], true);
    assert_eq!(
        unsafe { WaitForSingleObject(HANDLE(process.0.as_raw_handle()), 0) },
        WAIT_OBJECT_0
    );
    assert_eq!(
        unsafe { WaitForSingleObject(HANDLE(second.0.as_raw_handle()), 0) },
        WAIT_OBJECT_0
    );
    replacement.send("epoch-open", authority(1, AUTHORITY));
    assert_eq!(replacement.next()["type"], "epoch-opened");
    replacement.shutdown();
}

#[test]
fn existing_generation_named_job_is_not_terminated() {
    let dir = Dir::new();
    let mut s = Service::new(&dir, "create");
    s.open(1);
    let e = execution(1);
    let name = format!(
        "Local\\poracode-execd-{ROOT}-{}",
        e["executionGenerationId"].as_str().unwrap()
    );
    let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    let job = unsafe { CreateJobObjectW(None, PCWSTR(wide.as_ptr())).unwrap() };
    let mut foreign = Command::new("cmd.exe")
        .args(["/d", "/c", "ping -n 30 127.0.0.1 >nul"])
        .spawn()
        .unwrap();
    unsafe {
        AssignProcessToJobObject(job, HANDLE(foreign.as_raw_handle())).unwrap();
    }
    s.start(&e, "scope", "echo NEVER_RUN");
    let failure = loop {
        let f = s.next();
        if f["type"] == "error" {
            break f;
        }
    };
    assert_eq!(failure["code"], "launch");
    thread::sleep(Duration::from_millis(100));
    assert!(
        foreign.try_wait().unwrap().is_none(),
        "foreign job was terminated"
    );
    s.send("inventory", authority(1, AUTHORITY));
    let inventory = loop {
        let f = s.next();
        if f["type"] == "inventory" {
            break f;
        }
    };
    assert_eq!(inventory["items"][0]["state"], "not-admitted");
    assert_eq!(inventory["highestAdmittedOperationSeq"], 1);
    s.child.kill().unwrap();
    s.child.wait().unwrap();
    drop(s);
    let mut replacement = Service::new(&dir, "open");
    let barrier = replacement.open(1);
    assert_eq!(barrier["items"][0]["state"], "not-admitted");
    assert_eq!(barrier["highestAdmittedOperationSeq"], 1);
    replacement.shutdown();
    assert!(foreign.try_wait().unwrap().is_none());
    foreign.kill().unwrap();
    foreign.wait().unwrap();
    unsafe {
        CloseHandle(job).unwrap();
    }
}

#[test]
fn stale_epoch_and_lower_operation_sequence_fail_closed() {
    let dir = Dir::new();
    let mut s = Service::new(&dir, "create");
    s.open(1);
    s.send("epoch-offer", authority(1, &Uuid::new_v4().to_string()));
    assert_eq!(s.next()["type"], "error");
    assert!(!s.wait().success());
    let mut s = Service::new(&dir, "open");
    s.open(1);
    let a = execution(2);
    s.start(&a, "first", "ping -n 30 127.0.0.1 >nul");
    loop {
        let f = s.next();
        if f["type"] == "started" {
            break;
        }
        assert_ne!(f["type"], "error");
    }
    let b = execution(1);
    s.start(&b, "second", "echo NEVER_RUN");
    loop {
        let f = s.next();
        if f["type"] == "error" {
            break;
        }
    }
    assert!(!s.wait().success());
}

#[test]
fn lower_epoch_offer_and_start_are_rejected_without_changing_custody() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    let original = execution(1);
    service.start(&original, "original", "echo done");
    loop {
        let frame = service.next();
        assert_ne!(frame["type"], "error");
        if frame["type"] == "retired" {
            break;
        }
    }
    service.open(2);
    service.send("inventory", authority(2, AUTHORITY));
    let before = service.next();
    assert_eq!(before["highestAcceptedEpoch"], 2);
    assert_eq!(before["highestAdmittedOperationSeq"], 1);
    assert_eq!(before["items"][0]["state"], "retired");

    service.send("epoch-offer", authority(1, AUTHORITY));
    let error = service.next();
    assert_eq!(error["type"], "error");
    assert_eq!(error["code"], "protocol");
    assert!(!service.wait().success());

    let mut reopened = Service::new(&dir, "open");
    let after_offer = reopened.open(2);
    for field in [
        "executorStoreId",
        "highestAcceptedEpoch",
        "highestAdmittedOperationSeq",
        "items",
    ] {
        assert_eq!(after_offer[field], before[field], "{field}");
    }
    let marker = dir.0.join("stale-epoch-launched");
    let stale = execution(2);
    // Service::start sends epoch 1 while the reopened authority is at epoch 2.
    reopened.start(
        &stale,
        "stale",
        &format!("echo spawned > \"{}\"", marker.display()),
    );
    let error = reopened.next();
    assert_eq!(error["type"], "error");
    assert_eq!(error["code"], "protocol");
    assert!(!reopened.wait().success());
    assert!(!marker.exists());

    let mut final_service = Service::new(&dir, "open");
    let after_start = final_service.open(2);
    for field in [
        "executorStoreId",
        "highestAcceptedEpoch",
        "highestAdmittedOperationSeq",
        "items",
    ] {
        assert_eq!(after_start[field], before[field], "{field}");
    }
    final_service.send("shutdown", authority(2, AUTHORITY));
    assert_eq!(final_service.next()["type"], "shutdown-complete");
    assert!(final_service.wait().success());
}
