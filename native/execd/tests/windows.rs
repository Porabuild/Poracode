#![cfg(windows)]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::windows::io::AsRawHandle;
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};
use uuid::Uuid;
use windows::Win32::Foundation::{
    CloseHandle, ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND, FILETIME, GetLastError, HANDLE,
    SetLastError, WAIT_OBJECT_0, WAIT_TIMEOUT, WIN32_ERROR,
};
use windows::Win32::Security::Cryptography::{
    BCRYPT_ALG_HANDLE, BCRYPT_ALG_HANDLE_HMAC_FLAG, BCRYPT_HASH_HANDLE, BCRYPT_SHA256_ALGORITHM,
    BCryptCloseAlgorithmProvider, BCryptCreateHash, BCryptDestroyHash, BCryptFinishHash,
    BCryptHashData, BCryptOpenAlgorithmProvider,
};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOBOBJECT_ASSOCIATE_COMPLETION_PORT,
    JobObjectAssociateCompletionPortInformation, JobObjectBasicProcessIdList, OpenJobObjectW,
    QueryInformationJobObject, SetInformationJobObject,
};
use windows::Win32::System::Pipes::{GetNamedPipeInfo, PeekNamedPipe};
use windows::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    WaitForSingleObject,
};
use windows::core::PCWSTR;

const KEY: [u8; 32] = [0xab; 32];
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
        rusqlite::params![e["executionGenerationId"].as_str().unwrap(),e["operationId"].as_str().unwrap(),e["operationSeq"].as_i64().unwrap(),e["leaseId"].as_str().unwrap(),job]).unwrap();
    tx.execute(
        "UPDATE state SET highest_seq=?1,admitted_count=admitted_count+1 WHERE id=1",
        rusqlite::params![e["operationSeq"].as_i64().unwrap()],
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
        "leaseId":Uuid::new_v4().to_string(),"streamGenerationId":Uuid::new_v4().to_string()})
}
fn merge(mut a: Value, b: Value) -> Value {
    a.as_object_mut()
        .unwrap()
        .extend(b.as_object().unwrap().clone());
    a
}
fn envelope(kind: &str, body: Value) -> Value {
    merge(json!({"v":5,"rootId":ROOT,"type":kind}), body)
}
/// Final-record byte ranges are volatile runtime state: they appear when an
/// execution retires with unacknowledged output (the harness never acks) and
/// release as collection completes, so custody-fencing comparisons exclude
/// them exactly like timing-volatile lease evidence.
fn without_final_ranges(items: &Value) -> Value {
    let mut items = items.clone();
    if let Some(array) = items.as_array_mut() {
        for item in array {
            if let Some(object) = item.as_object_mut() {
                object.insert("finalFromByte".into(), Value::Null);
                object.insert("finalToByte".into(), Value::Null);
            }
        }
    }
    items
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
fn hmac_key(key: &[u8; 32], data: &[u8]) -> [u8; 32] {
    let mut alg = BCRYPT_ALG_HANDLE::default();
    unsafe {
        BCryptOpenAlgorithmProvider(
            &mut alg,
            BCRYPT_SHA256_ALGORITHM,
            PCWSTR::null(),
            BCRYPT_ALG_HANDLE_HMAC_FLAG,
        )
        .ok()
        .unwrap();
    }
    let mut hash = BCRYPT_HASH_HANDLE::default();
    let mut output = [0; 32];
    unsafe {
        BCryptCreateHash(alg, &mut hash, None, Some(key), 0)
            .ok()
            .unwrap();
        BCryptHashData(hash, data, 0).ok().unwrap();
        BCryptFinishHash(hash, &mut output, 0).ok().unwrap();
        BCryptDestroyHash(hash).ok().unwrap();
        BCryptCloseAlgorithmProvider(alg, 0).ok().unwrap();
    }
    output
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn creation_ticks(process: HANDLE) -> String {
    let (mut created, mut exit, mut kernel, mut user) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    unsafe {
        GetProcessTimes(process, &mut created, &mut exit, &mut kernel, &mut user).unwrap();
    }
    ((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime)).to_string()
}

fn execd_executable() -> PathBuf {
    std::env::var_os("PORACODE_EXECD_TEST_EXECUTABLE")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_BIN_EXE_poracode-execd")))
}

fn spawn_provisioned(dir: &Dir, mode: &str) -> (Child, Value, String, String) {
    let instance = Uuid::new_v4().to_string();
    let endpoint = format!(r"\\.\pipe\poracode-execd-{ROOT}-{instance}");
    let mut child = Command::new(execd_executable())
        .arg("--serve")
        .arg(&dir.0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut bootstrap = child.stdin.take().unwrap();
    writeln!(
        bootstrap,
        "{}",
        json!({"rootId":ROOT,"executorInstanceId":instance,
        "pipeEndpoint":endpoint,"controlKey":hex(&KEY),"protocolVersion":5,"storeMode":mode})
    )
    .unwrap();
    bootstrap.flush().unwrap();
    drop(bootstrap);
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut line = String::new();
    stdout.read_line(&mut line).unwrap();
    let ready: Value = serde_json::from_str(&line).unwrap();
    if ready["type"] == "service-ready" {
        assert_eq!(ready["pid"], child.id());
        assert_eq!(
            ready["creationTicks"],
            creation_ticks(HANDLE(child.as_raw_handle()))
        );
    }
    (child, ready, endpoint, instance)
}

fn connect(
    endpoint: &str,
    instance: &str,
    epoch: u64,
    authority_id: &str,
    incarnation: u64,
) -> (File, BufReader<File>, Value) {
    let nonce = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())[..48].to_owned();
    connect_custom(
        endpoint,
        instance,
        epoch,
        authority_id,
        incarnation,
        &nonce,
        &KEY,
    )
}
fn connect_custom(
    endpoint: &str,
    instance: &str,
    epoch: u64,
    authority_id: &str,
    incarnation: u64,
    nonce: &str,
    key: &[u8; 32],
) -> (File, BufReader<File>, Value) {
    let mut pipe = OpenOptions::new()
        .read(true)
        .write(true)
        .open(endpoint)
        .unwrap();
    let mut reader = BufReader::new(pipe.try_clone().unwrap());
    let mut challenge = Vec::new();
    reader.read_until(b'\n', &mut challenge).unwrap();
    assert_eq!(challenge.pop(), Some(b'\n'));
    let frame: Value = serde_json::from_slice(&challenge).unwrap();
    assert_eq!(frame["type"], "server-challenge");
    assert_eq!(frame["executorInstanceId"], instance);
    let process = JobGuard(unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION,
            false,
            frame["pid"].as_u64().unwrap() as u32,
        )
        .unwrap()
    });
    assert_eq!(frame["creationTicks"], creation_ticks(process.0));
    let mut transcript = Vec::new();
    for field in [
        b"execd-v3".as_slice(),
        challenge.as_slice(),
        endpoint.as_bytes(),
        ROOT.as_bytes(),
        epoch.to_string().as_bytes(),
        authority_id.as_bytes(),
        incarnation.to_string().as_bytes(),
        nonce.as_bytes(),
    ] {
        transcript.extend_from_slice(field);
        transcript.push(0);
    }
    writeln!(pipe, "{}", json!({"type":"connect","rootId":ROOT,"executorInstanceId":instance,
        "protocolVersion":5,"clientNonce":nonce,"rootEpoch":epoch,"authorityInstanceId":authority_id,
        "incarnation":incarnation,"clientProof":hex(&hmac_key(key, &transcript))})).unwrap();
    pipe.flush().unwrap();
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    let reply: Value = serde_json::from_str(&line).unwrap();
    if reply["type"] == "connect-accept" {
        transcript.push(1);
        assert_eq!(reply["serverProof"], hex(&hmac_key(key, &transcript)));
    }
    (pipe, reader, reply)
}

fn raw_service_with_identity(dir: &Dir) -> (ChildGuard, File, BufReader<File>, String, String) {
    let (child, ready, endpoint, instance) = spawn_provisioned(dir, "create");
    let child = ChildGuard(child);
    assert_eq!(ready["type"], "service-ready");
    let (mut pipe, mut reader, accepted) = connect(&endpoint, &instance, 1, AUTHORITY, 1);
    assert_eq!(accepted["type"], "connect-accept");
    let handle = HANDLE(reader.get_ref().as_raw_handle());
    let deadline = Instant::now() + Duration::from_secs(12);
    assert_eq!(
        read_before(&mut reader, handle, deadline, "barrier deadline")["type"],
        "barrier"
    );
    send_frame(&mut pipe, "open", authority(1, AUTHORITY));
    assert_eq!(
        read_before(&mut reader, handle, deadline, "open deadline")["type"],
        "opened"
    );
    (child, pipe, reader, endpoint, instance)
}
fn raw_service(dir: &Dir) -> (ChildGuard, File, BufReader<File>) {
    let (child, pipe, reader, _, _) = raw_service_with_identity(dir);
    (child, pipe, reader)
}
fn fill_stdout<R: Read + AsRawHandle>(stdout: &BufReader<R>) -> (HANDLE, u32) {
    let pipe = HANDLE(stdout.get_ref().as_raw_handle());
    let mut capacity = 0;
    unsafe { GetNamedPipeInfo(pipe, None, Some(&mut capacity), None, None).unwrap() };
    assert!(capacity > 0);
    let deadline = Instant::now() + Duration::from_secs(8);
    let mut previous = 0;
    let mut stable_since = None;
    loop {
        let mut available = 0;
        unsafe { PeekNamedPipe(pipe, None, 0, None, Some(&mut available), None).unwrap() };
        if pipe_near_capacity(available, capacity) {
            if available != previous {
                stable_since = Some(Instant::now());
            } else if stable_since
                .is_some_and(|since| since.elapsed() >= Duration::from_millis(500))
            {
                return (pipe, capacity);
            }
        } else {
            stable_since = None;
        }
        previous = available;
        assert!(
            Instant::now() < deadline,
            "stdout pipe did not fill: {available}/{capacity}"
        );
        thread::sleep(Duration::from_millis(5));
    }
}
fn pipe_near_capacity(available: u32, capacity: u32) -> bool {
    available >= capacity - capacity / 4
}
// These ConPTY fixtures have no status rules. An OSC control frame must be
// immediately followed by the output that produced it, even under pressure.
// Validate both on the same deadline and let callers check the raw bytes.
fn read_before<R: Read + AsRawHandle>(
    stdout: &mut BufReader<R>,
    pipe: HANDLE,
    deadline: Instant,
    detail: &str,
) -> Value {
    let frame = read_frame_before(stdout, pipe, deadline, detail);
    if frame["type"] != "terminal-osc" {
        return frame;
    }
    let events = frame["events"].as_array().expect("OSC events");
    assert!(!events.is_empty());
    let output = read_frame_before(stdout, pipe, deadline, detail);
    assert_eq!(output["type"], "output", "unpaired OSC control frame");
    for field in [
        "v",
        "rootId",
        "operationId",
        "operationSeq",
        "executionGenerationId",
        "leaseId",
        "streamGenerationId",
    ] {
        assert!(!frame[field].is_null(), "missing OSC {field}");
        assert_eq!(frame[field], output[field], "OSC/output {field} mismatch");
    }
    output
}

fn read_frame_before<R: Read + AsRawHandle>(
    stdout: &mut BufReader<R>,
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
// Cloned synchronous pipe handles share an I/O lock. A blocking read on
// an empty pipe can prevent the next write, including shutdown, forever.
fn spawn_frame_reader(
    mut reader: BufReader<File>,
    stop: Arc<AtomicBool>,
    tx: mpsc::Sender<Value>,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let pipe = HANDLE(reader.get_ref().as_raw_handle());
        let mut line = Vec::new();
        while !stop.load(Ordering::Acquire) {
            if reader.buffer().is_empty() {
                let mut available = 0;
                if unsafe { PeekNamedPipe(pipe, None, 0, None, Some(&mut available), None) }
                    .is_err()
                {
                    break;
                }
                if available == 0 {
                    thread::sleep(Duration::from_millis(5));
                    continue;
                }
                if reader.fill_buf().map_or(true, |buffer| buffer.is_empty()) {
                    break;
                }
            }
            let buffered = reader.buffer();
            let newline = buffered.iter().position(|byte| *byte == b'\n');
            let length = newline.map_or(buffered.len(), |index| index + 1);
            line.extend_from_slice(&buffered[..length]);
            reader.consume(length);
            if newline.is_some() {
                let Ok(frame) = serde_json::from_slice(&line) else {
                    break;
                };
                if tx.send(frame).is_err() {
                    break;
                }
                line.clear();
            }
        }
    })
}

struct Service {
    child: Child,
    frames: Receiver<Value>,
    pipe: Option<File>,
    endpoint: String,
    instance: String,
    store_id: String,
    incarnation: u64,
    reader: Option<thread::JoinHandle<()>>,
    reader_stop: Option<Arc<AtomicBool>>,
}
impl Service {
    fn new(dir: &Dir, mode: &str) -> Self {
        let (child, ready, endpoint, instance) = spawn_provisioned(dir, mode);
        assert_eq!(ready["type"], "service-ready");
        assert_eq!(ready["protocolVersion"], 5);
        assert_eq!(ready["executorVersion"], "0.5.0");
        assert_eq!(
            ready["capabilities"],
            json!([
                "windows-conpty-v2",
                "executor-inventory-v2",
                "epoch-barrier-v1",
                "named-job-custody-v1",
                "named-pipe-custody-v1",
                "mutual-hmac-v1",
                "lease-renewal-v1",
                "execution-readoption-v1",
                "stream-writeback-v1",
                "pipe-custody-v1",
                "pipe-stderr-merge-v1",
                "pipe-stderr-tail-v1"
            ])
        );
        let (_, frames) = mpsc::channel();
        Self {
            child,
            frames,
            pipe: None,
            endpoint,
            instance,
            store_id: ready["executorStoreId"].as_str().unwrap().to_owned(),
            incarnation: 0,
            reader: None,
            reader_stop: None,
        }
    }
    fn connect(&mut self, epoch: u64, authority_id: &str) {
        self.disconnect();
        self.incarnation += 1;
        let (pipe, reader, accepted) = connect(
            &self.endpoint,
            &self.instance,
            epoch,
            authority_id,
            self.incarnation,
        );
        let (tx, frames) = mpsc::channel();
        if accepted["type"] != "connect-accept" {
            tx.send(accepted).unwrap();
        } else {
            let stop = Arc::new(AtomicBool::new(false));
            self.reader_stop = Some(stop.clone());
            self.reader = Some(spawn_frame_reader(reader, stop, tx));
        }
        self.pipe = Some(pipe);
        self.frames = frames;
    }
    fn disconnect(&mut self) {
        if let Some(stop) = self.reader_stop.take() {
            stop.store(true, Ordering::Release);
        }
        drop(self.pipe.take());
        if let Some(reader) = self.reader.take() {
            reader.join().unwrap();
        }
    }
    fn send(&mut self, kind: &str, body: Value) {
        if kind == "epoch-offer" {
            self.connect(
                body["rootEpoch"].as_u64().unwrap(),
                body["authorityInstanceId"].as_str().unwrap(),
            );
            return;
        }
        let kind = if kind == "epoch-open" { "open" } else { kind };
        let pipe = self.pipe.as_mut().unwrap();
        writeln!(pipe, "{}", envelope(kind, body)).unwrap();
        pipe.flush().unwrap();
    }
    #[track_caller]
    fn next(&mut self) -> Value {
        let frame = self
            .frames
            .recv_timeout(Duration::from_secs(30))
            .expect("frame deadline");
        if frame["type"] != "connect-reject" {
            assert_eq!(frame["v"], 5);
            assert_eq!(frame["rootId"], ROOT);
        }
        frame
    }
    fn open(&mut self, epoch: u64) -> Value {
        self.send("epoch-offer", authority(epoch, AUTHORITY));
        let barrier = self.next();
        assert_eq!(barrier["type"], "barrier");
        self.send("open", authority(epoch, AUTHORITY));
        assert_eq!(self.next()["type"], "opened");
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
        self.start_program_with_env(e, scope, command, args, environment());
    }
    fn start_program_with_env(
        &mut self,
        e: &Value,
        scope: &str,
        command: &str,
        args: Vec<String>,
        env: std::collections::BTreeMap<String, String>,
    ) {
        self.send("start", merge(merge(authority(1, AUTHORITY), e.clone()), json!({"scopeKey":scope,
            "command":command,"args":args,
            "cwd":std::env::current_dir().unwrap().to_string_lossy(),"env":env,"cols":80,"rows":24})));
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
        self.disconnect();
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
    let (mut child, frame, _, _) = spawn_provisioned(&dir, "open");
    assert!(!child.wait().unwrap().success());
    assert_eq!(
        frame,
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
    for seq in 1..=1000 {
        let e = execution(seq);
        let name = format!(
            "Local\\poracode-execd-{ROOT}-{}",
            e["executionGenerationId"].as_str().unwrap()
        );
        tx.execute("INSERT INTO executions(generation_id,operation_id,operation_seq,lease_id,scope_key,claim_epoch,state,job_name,session_id,cols,rows,proof,created_at,updated_at) VALUES(?1,?1,?2,?3,?4,1,'retired',?5,(SELECT session_id FROM instances LIMIT 1),80,24,1,unixepoch(),unixepoch())", rusqlite::params![e["executionGenerationId"].as_str().unwrap(),seq as i64,e["leaseId"].as_str().unwrap(),"s".repeat(200),name]).unwrap();
    }
    tx.execute(
        "UPDATE state SET highest_seq=1000,admitted_count=1000 WHERE id=1",
        [],
    )
    .unwrap();
    tx.commit().unwrap();
    drop(db);
    let mut service = Service::new(&dir, "open");
    service.open(1);
    let running = execution(1001);
    let mut running_env = environment();
    running_env.insert("PORACODE_EXECD_CHILD_MODE".into(), "wake_and_sleep".into());
    let helper = std::env::current_exe().unwrap();
    service.start_program_with_env(
        &running,
        "active",
        &helper.to_string_lossy(),
        vec![
            "--exact".into(),
            "child_process_fixture_helper".into(),
            "--nocapture".into(),
        ],
        running_env,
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
    let first = execution(1002);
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
    for seq in 1003..1600 {
        if seq % 25 == 0 {
            // Keep the active execution's 30s lease alive while hundreds of
            // durable refusal commits run sequentially on slow CI disks.
            service.send("renew", running.clone());
            loop {
                let frame = service.next();
                assert_ne!(frame["type"], "error", "{frame}");
                if frame["type"] == "renewed" {
                    break;
                }
            }
        }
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

const PIPE_ECHO_PAYLOAD: &[u8] = b"{\"json\":1}\n{\"json\":2}\n\x00\xff\x01\r\n";

#[test]
fn child_process_fixture_helper() {
    let Ok(mode) = std::env::var("PORACODE_EXECD_CHILD_MODE") else {
        return;
    };
    let comspec = std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".to_owned());
    match mode.as_str() {
        "wait_for_ctrl_c" => {
            println!("CTRL_READY");
            std::io::stdout().flush().unwrap();
            thread::sleep(Duration::from_secs(5));
        }
        "pipe_echo" => {
            // A detached provider also has no window, but its console children
            // would create one. Require a console they can inherit.
            // SAFETY: both calls query only the current process's console.
            unsafe {
                use windows::Win32::System::Console::{GetConsoleCP, GetConsoleWindow};
                assert_ne!(GetConsoleCP(), 0, "pipe process is detached");
                assert!(GetConsoleWindow().0.is_null(), "pipe process has a window");
            }
            let mut input = vec![0; PIPE_ECHO_PAYLOAD.len()];
            std::io::stdin().read_exact(&mut input).unwrap();
            assert_eq!(input, PIPE_ECHO_PAYLOAD);
            std::io::stdout().write_all(&input).unwrap();
            std::io::stdout().flush().unwrap();
            std::io::stderr()
                .write_all(b"STDERR_MUST_NOT_ENTER_STDOUT")
                .unwrap();
        }
        "keep_alive" => {
            let mut child = Command::new(&comspec)
                .args(["/d", "/c", "ping -n 30 127.0.0.1 >nul"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            println!("CHILD_{}_END", child.id());
            let _ = std::io::stdout().flush();
            let _ = child.wait();
        }
        "exit_and_sleep" => {
            println!("READY_TO_SPAWN");
            let _ = std::io::stdout().flush();
            let mut release = String::new();
            std::io::stdin().read_line(&mut release).unwrap();
            assert_eq!(release.trim(), "spawn");
            let mut child = Command::new(&comspec)
                .args(["/d", "/c", "exit 0"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let id = child.id();
            let _ = child.wait();
            drop(child);
            println!("CHILD_DONE_{id}_END");
            let _ = std::io::stdout().flush();
            thread::sleep(Duration::from_secs(120));
        }
        "wake_and_sleep" => {
            let mut line = String::new();
            let _ = std::io::stdin().read_line(&mut line);
            if line.trim() == "wake" {
                println!("AFTER_CAPACITY_OK");
                let _ = std::io::stdout().flush();
            }
            thread::sleep(Duration::from_secs(120));
        }
        "wait_and_mark" => {
            let mut line = String::new();
            let _ = std::io::stdin().read_line(&mut line);
            let marker = std::env::var("EXECD_ORDER_MARKER").unwrap();
            std::fs::write(marker, "ok").unwrap();
            thread::sleep(Duration::from_secs(120));
        }
        "pressure_echo" => {
            let ready = std::env::var("EXECD_READY_MARKER").unwrap();
            let emitted = std::env::var("EXECD_EMIT_MARKER").unwrap();
            let order = std::env::var("EXECD_ORDER_MARKER").unwrap();
            std::fs::write(ready, "ready").unwrap();
            let mut emit = String::new();
            let _ = std::io::stdin().read_line(&mut emit);
            let emit = emit.trim().to_owned();
            println!("ACTIVE_OUTPUT_{emit}");
            let _ = std::io::stdout().flush();
            std::fs::write(emitted, &emit).unwrap();
            let mut input = String::new();
            let _ = std::io::stdin().read_line(&mut input);
            std::fs::write(order, input.trim()).unwrap();
            thread::sleep(Duration::from_secs(120));
        }
        "sleep_30" => {
            thread::sleep(Duration::from_secs(30));
        }
        other => panic!("unexpected child mode: {other}"),
    }
}

#[test]
fn shutdown_retires_descendants_and_eof_preserves_them_until_reconnect() {
    for eof in [false, true] {
        let dir = Dir::new();
        let mut s = Service::new(&dir, "create");
        s.open(1);
        let e = execution(1);
        let mut env = environment();
        env.insert("PORACODE_EXECD_CHILD_MODE".into(), "keep_alive".into());
        let helper = std::env::current_exe().unwrap();
        s.start_program_with_env(
            &e,
            "scope",
            &helper.to_string_lossy(),
            vec![
                "--exact".into(),
                "child_process_fixture_helper".into(),
                "--nocapture".into(),
            ],
            env,
        );
        let mut output = Vec::new();
        let child_pid = loop {
            let frame = s.next();
            assert_ne!(frame["type"], "error", "{frame}");
            assert_ne!(
                frame["type"],
                "retired",
                "root exited before reporting child pid; output: {}",
                String::from_utf8_lossy(&output)
            );
            if frame["type"] != "output" {
                continue;
            }
            output.extend(STANDARD.decode(frame["data"].as_str().unwrap()).unwrap());
            let text = String::from_utf8_lossy(&output);
            if let Some((digits, _)) = text
                .split("CHILD_")
                .nth(1)
                .and_then(|tail| tail.split_once("_END"))
                && !digits.is_empty()
                && digits.chars().all(|ch| ch.is_ascii_digit())
            {
                break digits.parse::<u32>().unwrap();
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
            s.disconnect();
            assert_eq!(unsafe { WaitForSingleObject(child, 0) }, WAIT_TIMEOUT);
            let barrier = s.open(1);
            assert_eq!(barrier["items"][0]["state"], "orphaned");
        }
        s.shutdown();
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
fn short_executor_reconnect_and_retirement() {
    for _ in 0..3 {
        shutdown_retires_descendants_and_eof_preserves_them_until_reconnect();
    }
}

#[test]
#[ignore = "extended executor lifecycle stress"]
fn repeated_executor_reconnect_and_retirement() {
    for _ in 0..100 {
        shutdown_retires_descendants_and_eof_preserves_them_until_reconnect();
    }
}

#[test]
fn frame_deadline_applies_to_a_partial_frame() {
    let mut child = ChildGuard(
        Command::new("cmd.exe")
            .args([
                "/d",
                "/q",
                "/c",
                "<nul set /p ={& ping -n 30 127.0.0.1 >nul",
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
    assert!(
        pipe_near_capacity(available, capacity),
        "writer was no longer backpressured"
    );
    // This exceeds the former seven-second deadline after the controller has
    // retired and its completion is waiting behind stdout traffic.
    thread::sleep(Duration::from_secs(9));
    assert!(
        child.0.try_wait().unwrap().is_none(),
        "executor exited while stdout was paused"
    );
    unsafe { PeekNamedPipe(pipe, None, 0, None, Some(&mut available), None).unwrap() };
    assert!(
        pipe_near_capacity(available, capacity),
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
fn close_remains_bounded_when_supervisor_stops_reading_stdout() {
    // Fill the supervisor pipe with inventory replies while the target waits
    // for input, so close cannot race a noisy producer finishing on its own.
    forced_completion_is_bounded_when_stdout_is_stalled(ForcedCompletion::CloseWithLiveController);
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
    CloseWithLiveController,
    CloseAfterRetirement,
    CloseThenResume,
    EpochWithLiveController,
    EpochAfterRetirement,
}

fn forced_completion_is_bounded_when_stdout_is_stalled(trigger: ForcedCompletion) {
    let dir = Dir::new();
    let (mut child, mut stdin, mut stdout, endpoint, instance) = raw_service_with_identity(&dir);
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
    let already_retired = !matches!(
        trigger,
        ForcedCompletion::CloseWithLiveController | ForcedCompletion::EpochWithLiveController
    );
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
    assert!(
        pipe_near_capacity(available, capacity),
        "writer was no longer backpressured"
    );
    let forced_at = Instant::now();
    let deadline = forced_at
        + match trigger {
            ForcedCompletion::CloseWithLiveController => Duration::from_secs(10),
            _ => Duration::from_secs(12),
        };
    match trigger {
        ForcedCompletion::CloseWithLiveController => {
            send_frame(&mut stdin, "close", target.clone())
        }
        ForcedCompletion::CloseAfterRetirement | ForcedCompletion::CloseThenResume => {
            let mut close = target.clone();
            for field in ["operationId", "executionGenerationId", "leaseId"] {
                let value = close[field].as_str().unwrap().to_ascii_uppercase();
                close[field] = json!(value);
            }
            send_frame(&mut stdin, "close", close);
        }
        ForcedCompletion::EpochWithLiveController | ForcedCompletion::EpochAfterRetirement => {
            let (mut next_pipe, mut next_reader, accepted) =
                connect(&endpoint, &instance, 2, AUTHORITY, 2);
            assert_eq!(accepted["type"], "connect-accept");
            let handle = HANDLE(next_reader.get_ref().as_raw_handle());
            let barrier = read_before(
                &mut next_reader,
                handle,
                deadline,
                "replacement barrier deadline",
            );
            assert_eq!(barrier["type"], "barrier");
            assert_eq!(
                barrier["items"][0]["state"],
                if already_retired {
                    "retired"
                } else {
                    "orphaned"
                }
            );
            if !already_retired {
                assert_eq!(unsafe { WaitForSingleObject(process.0, 0) }, WAIT_TIMEOUT);
            }
            send_frame(&mut next_pipe, "open", authority(2, AUTHORITY));
            assert_eq!(
                read_before(
                    &mut next_reader,
                    handle,
                    deadline,
                    "replacement open deadline"
                )["type"],
                "opened"
            );
            send_frame(&mut next_pipe, "shutdown", authority(2, AUTHORITY));
            while read_before(
                &mut next_reader,
                handle,
                deadline,
                "replacement shutdown deadline",
            )["type"]
                != "shutdown-complete"
            {}
            assert!(wait_before(&mut child.0, deadline, "replacement exit deadline").success());
            return;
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
    let closed: bool = db
        .query_row("SELECT closed FROM instances", [], |row| row.get(0))
        .unwrap();
    assert!(closed);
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
        pipe_near_capacity(available, capacity),
        "stdout resumed before the retained output was read"
    );
    // Mere output backpressure must not consume the natural drain bound: a
    // reader that stays paused beyond DRAIN_LIMIT still gets every frame,
    // then exited and retired, after it resumes.
    thread::sleep(Duration::from_secs(6));
    unsafe { PeekNamedPipe(pipe, None, 0, None, Some(&mut available), None).unwrap() };
    assert!(
        pipe_near_capacity(available, capacity),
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
        env.insert("PORACODE_EXECD_CHILD_MODE".into(), "wait_and_mark".into());
        env.insert("EXECD_ORDER_MARKER".into(), marker.to_string_lossy().into());
        let helper = std::env::current_exe().unwrap();
        start(
            e,
            scope,
            &helper.to_string_lossy(),
            vec![
                "--exact".into(),
                "child_process_fixture_helper".into(),
                "--nocapture".into(),
            ],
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
        env.insert("PORACODE_EXECD_CHILD_MODE".into(), "pressure_echo".into());
        env.insert("EXECD_READY_MARKER".into(), ready.to_string_lossy().into());
        env.insert("EXECD_EMIT_MARKER".into(), emitted.to_string_lossy().into());
        env.insert("EXECD_ORDER_MARKER".into(), marker.to_string_lossy().into());
        let helper = std::env::current_exe().unwrap();
        start(
            e,
            scope,
            &helper.to_string_lossy(),
            vec![
                "--exact".into(),
                "child_process_fixture_helper".into(),
                "--nocapture".into(),
            ],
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
    let ready_deadline = Instant::now() + Duration::from_secs(30);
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
    assert!(
        pipe_near_capacity(available, capacity),
        "stdout was no longer stalled"
    );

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
        pipe_near_capacity(available, capacity),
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
    let reader = spawn_frame_reader(stdout, Arc::new(AtomicBool::new(false)), tx);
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
                if frame["type"] == "output" {
                    append_output(&frame, &mut active_cursor, &mut active_output);
                    active_output_seen =
                        String::from_utf8_lossy(&active_output).contains(&expected_output);
                } else {
                    assert_eq!(frame["type"], "terminal-osc");
                }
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
    let mut output = [Vec::new(), Vec::new()];
    let mut cursors = [0u64; 2];
    let mut started = 0;
    let mut retired = 0;
    while started < 2 {
        let f = s.next();
        assert_ne!(f["type"], "error");
        let index = if f["executionGenerationId"] == a["executionGenerationId"] {
            0
        } else {
            1
        };
        if f["type"] == "started" {
            started += 1;
        } else if f["type"] == "output" {
            assert_eq!(f["fromByte"], cursors[index]);
            let bytes = STANDARD.decode(f["data"].as_str().unwrap()).unwrap();
            cursors[index] += bytes.len() as u64;
            assert_eq!(f["toByte"], cursors[index]);
            output[index].extend(bytes);
        } else if f["type"] == "retired" {
            retired += 1;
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
        if field == "leaseId" {
            assert_eq!(error["code"], "control");
            service.shutdown();
        } else {
            assert_eq!(error["code"], "protocol");
            assert!(!service.wait().success());
        }
    }
}

#[test]
fn wrong_live_lease_controls_are_scoped_and_do_not_retire_the_execution() {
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

        let other = execution(2);
        service.start(&other, "other", "ping -n 30 127.0.0.1 >nul");
        let other_started = loop {
            let frame = service.next();
            assert_ne!(frame["type"], "error");
            if frame["type"] == "started"
                && frame["executionGenerationId"] == other["executionGenerationId"]
            {
                break frame;
            }
        };
        let other_process = JobGuard(unsafe {
            OpenProcess(
                PROCESS_SYNCHRONIZE,
                false,
                other_started["pid"].as_u64().unwrap() as u32,
            )
            .unwrap()
        });

        let mut wrong = e.clone();
        wrong["leaseId"] = json!(Uuid::new_v4().to_string());
        service.send(kind, merge(wrong, fields));
        let error = loop {
            let frame = service.next();
            if frame["type"] == "error" {
                break frame;
            }
        };
        assert_eq!(error["code"], "control", "{kind}");
        assert_eq!(unsafe { WaitForSingleObject(process.0, 0) }, WAIT_TIMEOUT);
        assert_eq!(
            unsafe { WaitForSingleObject(other_process.0, 0) },
            WAIT_TIMEOUT
        );
        assert!(!marker.exists(), "{kind}");
        service.send("close", e.clone());
        loop {
            let frame = service.next();
            if frame["type"] == "retired" {
                break;
            }
        }
        service.shutdown();
        assert_eq!(unsafe { WaitForSingleObject(process.0, 0) }, WAIT_OBJECT_0);
    }
}

#[test]
fn readoption_rotates_the_lease_and_replays_only_retained_bytes() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    let execution = execution(1);
    service.start(
        &execution,
        "readopt",
        "echo BEFORE& ping -n 3 127.0.0.1 >nul& echo AFTER& set /p x=& ping -n 30 127.0.0.1 >nul",
    );
    let mut started = None;
    let mut before = Vec::new();
    while started.is_none() || !String::from_utf8_lossy(&before).contains("BEFORE") {
        let frame = service.next();
        assert_ne!(frame["type"], "error");
        if frame["type"] == "started" {
            started = Some(frame);
        } else if frame["type"] == "output" {
            before.extend(STANDARD.decode(frame["data"].as_str().unwrap()).unwrap());
        }
    }
    let started = started.unwrap();
    service.send(
        "input",
        merge(execution.clone(), json!({"inputSeq":1,"data":""})),
    );
    service.send("inventory", authority(1, AUTHORITY));
    while service.next()["type"] != "inventory" {}
    service.disconnect();
    thread::sleep(Duration::from_secs(3));
    let barrier = service.open(1);
    assert_eq!(barrier["items"][0]["state"], "orphaned");
    assert!(barrier["items"][0]["remainingLeaseMs"].as_u64().unwrap() > 0);

    let new_lease = Uuid::new_v4().to_string();
    let new_stream = Uuid::new_v4().to_string();
    let operation = Uuid::new_v4().to_string();
    let request = merge(
        authority(1, AUTHORITY),
        json!({
            "operationId":operation,"operationSeq":2,"executionGenerationId":execution["executionGenerationId"],
            "leaseId":execution["leaseId"],"streamGenerationId":new_stream,
            "executorInstanceId":service.instance,"executorStoreId":service.store_id,
            "pid":started["pid"],"creationTicks":started["creationTicks"],
            "incarnation":service.incarnation,"newLeaseId":new_lease,
            "committedHighWaterByte":0,"preservedStreamGenerationId":Uuid::new_v4().to_string()
        }),
    );
    service.send("readopt", request);
    service.send("renew", execution.clone());
    let mut current = execution.clone();
    current["leaseId"] = json!(new_lease);
    current["streamGenerationId"] = json!(new_stream);
    service.send("renew", current.clone());
    let mut reply = None;
    let mut stale_rejected = false;
    let mut renewed = false;
    let mut replay = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(12);
    while reply.is_none()
        || !stale_rejected
        || !renewed
        || !String::from_utf8_lossy(&replay).contains("AFTER")
    {
        assert!(Instant::now() < deadline);
        let frame = service.next();
        match frame["type"].as_str().unwrap() {
            "readopted" => reply = Some(frame),
            "error" => {
                assert_eq!(frame["code"], "control");
                stale_rejected = true;
            }
            "renewed" => {
                assert_eq!(frame["leaseId"], new_lease);
                renewed = true;
            }
            "output" => {
                assert_eq!(frame["leaseId"], new_lease);
                assert_eq!(frame["streamGenerationId"], new_stream);
                replay.extend(STANDARD.decode(frame["data"].as_str().unwrap()).unwrap());
            }
            kind => panic!("unexpected frame {kind}"),
        }
    }
    let reply = reply.unwrap();
    assert_eq!(reply["operationId"], operation);
    assert_eq!(reply["operationSeq"], 2);
    assert_eq!(reply["leaseId"], new_lease);
    assert_eq!(reply["highestInputSeq"], 1);
    assert_eq!(
        (
            reply["cols"].as_u64().unwrap(),
            reply["rows"].as_u64().unwrap()
        ),
        (80, 24)
    );
    let from = reply["retainedFromByte"].as_u64().unwrap();
    let to = reply["retainedToByte"].as_u64().unwrap();
    // v4: retention is continuous from byte zero, so the floor precedes the
    // disconnect byte and a zero high-water replays the entire stream —
    // including output the previous connection consumed live but never
    // acknowledged. A random preservation candidate forces replacement.
    assert_eq!(reply["continuity"], "replaced");
    assert_eq!(reply["replayFromByte"], 0);
    assert!(from <= reply["disconnectByte"].as_u64().unwrap() && from <= to);
    assert_eq!(to - from, replay.len() as u64);
    let replayed = String::from_utf8_lossy(&replay);
    assert!(replayed.contains("BEFORE") && replayed.contains("AFTER"));
    service.shutdown();
}

#[test]
fn readoption_preserves_continuity_when_retention_covers_the_high_water() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    let execution = execution(1);
    service.start(
        &execution,
        "preserve",
        "echo BEFORE& ping -n 3 127.0.0.1 >nul& echo AFTER& set /p x=& ping -n 30 127.0.0.1 >nul",
    );
    let mut started = None;
    let mut before = Vec::new();
    while started.is_none() || !String::from_utf8_lossy(&before).contains("BEFORE") {
        let frame = service.next();
        assert_ne!(frame["type"], "error");
        if frame["type"] == "started" {
            started = Some(frame);
        } else if frame["type"] == "output" {
            before.extend(STANDARD.decode(frame["data"].as_str().unwrap()).unwrap());
        }
    }
    let started = started.unwrap();
    service.send(
        "input",
        merge(execution.clone(), json!({"inputSeq":1,"data":""})),
    );
    service.send("inventory", authority(1, AUTHORITY));
    while service.next()["type"] != "inventory" {}
    service.disconnect();
    thread::sleep(Duration::from_secs(3));
    let barrier = service.open(1);
    assert_eq!(barrier["items"][0]["state"], "orphaned");

    // The host commits a prefix of the stream and the generation matches:
    // continuity is preserved, the replay starts exactly at the high-water,
    // and the stream generation survives untouched.
    let high_water = 2u64;
    let preserved_stream = execution["streamGenerationId"]
        .as_str()
        .unwrap()
        .to_string();
    let new_lease = Uuid::new_v4().to_string();
    let new_stream = Uuid::new_v4().to_string();
    let operation = Uuid::new_v4().to_string();
    let request = merge(
        authority(1, AUTHORITY),
        json!({
            "operationId":operation,"operationSeq":2,"executionGenerationId":execution["executionGenerationId"],
            "leaseId":execution["leaseId"],"streamGenerationId":new_stream,
            "executorInstanceId":service.instance,"executorStoreId":service.store_id,
            "pid":started["pid"],"creationTicks":started["creationTicks"],
            "incarnation":service.incarnation,"newLeaseId":new_lease,
            "committedHighWaterByte":high_water,"preservedStreamGenerationId":preserved_stream
        }),
    );
    service.send("readopt", request);
    let mut reply = None;
    let mut replay = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(12);
    while reply.is_none() || !String::from_utf8_lossy(&replay).contains("AFTER") {
        assert!(Instant::now() < deadline);
        let frame = service.next();
        match frame["type"].as_str().unwrap() {
            "readopted" => reply = Some(frame),
            "output" => {
                assert_eq!(frame["leaseId"], new_lease);
                assert_eq!(frame["streamGenerationId"], preserved_stream);
                replay.extend(STANDARD.decode(frame["data"].as_str().unwrap()).unwrap());
            }
            kind => panic!("unexpected frame {kind}"),
        }
    }
    let reply = reply.unwrap();
    assert_eq!(reply["continuity"], "preserved");
    assert_eq!(reply["replayFromByte"], high_water);
    assert_eq!(reply["streamGenerationId"], preserved_stream);
    let to = reply["retainedToByte"].as_u64().unwrap();
    // Exactly [H, T) is replayed: nothing twice, nothing missing. The length
    // identity is the proof — leading shell noise makes content positions
    // unpredictable, but the byte range is exact either way.
    assert_eq!(to - high_water, replay.len() as u64);
    let replayed = String::from_utf8_lossy(&replay);
    assert!(replayed.contains("AFTER"));
    service.shutdown();
}

#[test]
fn final_records_replay_through_collection_and_release_on_acknowledgement() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    let execution = execution(1);
    service.start(&execution, "finals", "echo FINALBYTES& exit /b 7");
    // The harness never acknowledges output: the whole stream becomes a final
    // record when the process exits. Poll inventory until the store records
    // the retirement — intervening output/started frames are drained inline.
    let (mut from, mut to, mut exit_code) = (None, None, None);
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline && to.is_none() {
        service.send("inventory", authority(1, AUTHORITY));
        loop {
            let frame = service.next();
            if frame["type"] == "inventory" {
                let item = &frame["items"][0];
                if item["state"] == "retired" {
                    from = item["finalFromByte"].as_u64();
                    to = item["finalToByte"].as_u64();
                    exit_code = item["exitCode"].as_i64();
                }
                break;
            }
        }
        if to.is_none() {
            thread::sleep(Duration::from_millis(200));
        }
    }
    let from = from.expect("final record start present");
    let to = to.expect("final record end present");
    assert!(to > from, "final record covers the unacknowledged stream");
    assert_eq!(exit_code, Some(7));

    // collect-final replays exactly the retained final bytes.
    service.send(
        "collect-final",
        merge(execution.clone(), json!({"committedHighWaterByte":from})),
    );
    let mut replay = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(10);
    while (replay.len() as u64) < to - from {
        assert!(Instant::now() < deadline, "collection replay completes");
        let frame = service.next();
        if frame["type"] == "output"
            && frame["executionGenerationId"] == execution["executionGenerationId"]
        {
            replay.extend(STANDARD.decode(frame["data"].as_str().unwrap()).unwrap());
        }
    }
    assert!(String::from_utf8_lossy(&replay).contains("FINALBYTES"));

    // Acknowledging the final range releases the record entirely.
    service.send(
        "output-ack",
        merge(execution.clone(), json!({"committedHighWaterByte":to})),
    );
    service.send("inventory", authority(1, AUTHORITY));
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut cleared = false;
    while Instant::now() < deadline && !cleared {
        let frame = service.next();
        if frame["type"] == "inventory" {
            let item = &frame["items"][0];
            cleared = item["finalFromByte"].is_null() && item["finalToByte"].is_null();
        }
        if !cleared {
            service.send("inventory", authority(1, AUTHORITY));
        }
    }
    assert!(cleared, "final record releases once acknowledged");
    service.shutdown();
}

#[test]
fn stalled_handshakes_are_bounded_and_do_not_displace_the_active_connection() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    let mut stalled = Vec::new();
    for _ in 1..16 {
        let pipe = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&service.endpoint)
            .unwrap();
        let mut reader = BufReader::new(pipe);
        let mut challenge = String::new();
        reader.read_line(&mut challenge).unwrap();
        assert!(challenge.contains("server-challenge"));
        stalled.push(reader);
    }
    let extra = OpenOptions::new()
        .read(true)
        .write(true)
        .open(&service.endpoint)
        .unwrap();
    let mut challenge = String::new();
    assert!(!matches!(
        BufReader::new(extra).read_line(&mut challenge),
        Ok(1..)
    ));
    service.send("inventory", authority(1, AUTHORITY));
    assert_eq!(service.next()["type"], "inventory");
    service.shutdown();
}

#[test]
fn named_pipe_handshake_fences_incarnations_and_rejects_replayed_nonces() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    let (_, _, bad_key) = connect_custom(
        &service.endpoint,
        &service.instance,
        1,
        AUTHORITY,
        2,
        &"01".repeat(24),
        &[0xcd; 32],
    );
    assert_eq!(bad_key["type"], "connect-reject");
    assert_eq!(bad_key["reason"], "authentication");
    service.send("inventory", authority(1, AUTHORITY));
    assert_eq!(service.next()["type"], "inventory");

    let (mut second, mut second_reader, accepted) = connect_custom(
        &service.endpoint,
        &service.instance,
        1,
        AUTHORITY,
        2,
        &"02".repeat(24),
        &KEY,
    );
    assert_eq!(accepted["type"], "connect-accept");
    let second_handle = HANDLE(second_reader.get_ref().as_raw_handle());
    let deadline = Instant::now() + Duration::from_secs(12);
    assert_eq!(
        read_before(
            &mut second_reader,
            second_handle,
            deadline,
            "second barrier"
        )["type"],
        "barrier"
    );
    let (_, _, stale) = connect_custom(
        &service.endpoint,
        &service.instance,
        1,
        AUTHORITY,
        1,
        &"03".repeat(24),
        &KEY,
    );
    assert_eq!(stale["reason"], "stale-incarnation");
    let (_, _, replay) = connect_custom(
        &service.endpoint,
        &service.instance,
        1,
        AUTHORITY,
        3,
        &"02".repeat(24),
        &KEY,
    );
    assert_eq!(replay["reason"], "authentication");
    send_frame(&mut second, "open", authority(1, AUTHORITY));
    assert_eq!(
        read_before(&mut second_reader, second_handle, deadline, "second open")["type"],
        "opened"
    );
    send_frame(&mut second, "shutdown", authority(1, AUTHORITY));
    assert_eq!(
        read_before(
            &mut second_reader,
            second_handle,
            deadline,
            "second shutdown"
        )["type"],
        "shutdown-complete"
    );
    assert!(service.wait().success());
}

#[test]
fn authenticated_v2_control_frame_is_rejected_before_effects() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    let mut frame = envelope("inventory", authority(1, AUTHORITY));
    frame["v"] = json!(2);
    frame["serviceNonce"] = json!("a".repeat(48));
    let pipe = service.pipe.as_mut().unwrap();
    writeln!(pipe, "{frame}").unwrap();
    pipe.flush().unwrap();
    let error = service.next();
    assert_eq!(error["type"], "error");
    assert_eq!(error["code"], "protocol");
    assert!(!service.wait().success());
}

#[test]
fn executor_creation_time_matches_bootstrap_and_challenge() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    service.shutdown();
}

#[test]
fn disconnected_empty_executor_releases_its_store_after_the_reconnect_window() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    service.disconnect();
    service.open(1);
    service.disconnect();
    let process = HANDLE(service.child.as_raw_handle());
    assert_eq!(
        unsafe { WaitForSingleObject(process, 40_000) },
        WAIT_OBJECT_0
    );
    assert!(service.wait().success());
    let mut next = Service::new(&dir, "open");
    next.open(1);
    next.shutdown();
}

#[test]
fn expired_orphan_is_retired_with_kernel_proof() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    let execution = execution(1);
    service.start(&execution, "expiry", "ping -n 120 127.0.0.1 >nul");
    let started = loop {
        let frame = service.next();
        assert_ne!(frame["type"], "error");
        if frame["type"] == "started" {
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
    service.disconnect();
    assert_eq!(
        unsafe { WaitForSingleObject(process.0, 40_000) },
        WAIT_OBJECT_0
    );
    wait_for_retirement(
        &dir,
        &mut service.child,
        &execution,
        Instant::now() + Duration::from_secs(8),
    );
    let barrier = service.open(1);
    assert_eq!(barrier["items"][0]["state"], "retired");
    assert_eq!(barrier["items"][0]["proof"]["kernelEmpty"], true);
    service.shutdown();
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
fn invalid_input_sequence_is_scoped_to_the_frame() {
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
        merge(
            first.clone(),
            json!({"inputSeq":2,"data":STANDARD.encode(b"x")}),
        ),
    );
    loop {
        let frame = service.next();
        if frame["type"] == "error" {
            assert_eq!(frame["code"], "control");
            assert_eq!(
                frame["executionGenerationId"],
                first["executionGenerationId"]
            );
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
    assert_eq!(
        inventory["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|item| item["state"] == "running")
            .count(),
        2
    );
    service.shutdown();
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
fn epoch_barrier_preserves_an_admitted_orphan() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    let e = execution(1);
    service.start(&e, "scope", "ping -n 30 127.0.0.1 >nul");
    loop {
        let frame = service.next();
        assert_ne!(frame["type"], "error");
        if frame["type"] == "started" {
            break;
        }
    }
    service.send("epoch-offer", authority(2, AUTHORITY));
    let barrier = loop {
        let frame = service.next();
        assert_ne!(frame["type"], "error");
        if frame["type"] == "barrier" {
            break frame;
        }
    };
    assert_eq!(barrier["items"][0]["state"], "orphaned");
    assert!(barrier["items"][0]["proof"].is_null());
    service.send("epoch-open", authority(2, AUTHORITY));
    assert_eq!(service.next()["type"], "opened");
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
    let (mut child, frame, _, _) = spawn_provisioned(&dir, "open");
    assert!(!child.wait().unwrap().success());
    assert_eq!(frame["type"], "error");
    assert!(foreign.try_wait().unwrap().is_none());
    foreign.kill().unwrap();
    foreign.wait().unwrap();
}

#[test]
fn crash_with_absent_job_and_exited_root_frees_the_scope() {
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
        assert_eq!(barrier["items"][0]["state"], "retired");
        assert_eq!(barrier["items"][0]["proof"]["kernelEmpty"], true);
    }
    replacement.shutdown();
    drop(replacement);
    let mut reopened = Service::new(&dir, "open");
    let barrier = reopened.open(1);
    assert_eq!(barrier["items"][0]["state"], "retired");
    reopened.start(&execution(2), "scope", "exit 0");
    loop {
        let frame = reopened.next();
        assert_ne!(frame["type"], "error", "{frame}");
        if frame["type"] == "retired" {
            break;
        }
    }
    reopened.shutdown();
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
fn earlier_exited_child_without_a_retained_handle_stays_unresolved_until_its_executor_ends() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    let e = execution(1);
    let mut env = environment();
    env.insert("PORACODE_EXECD_CHILD_MODE".into(), "exit_and_sleep".into());
    let helper = std::env::current_exe().unwrap();
    service.start_program_with_env(
        &e,
        "scope",
        &helper.to_string_lossy(),
        vec![
            "--exact".into(),
            "child_process_fixture_helper".into(),
            "--nocapture".into(),
        ],
        env,
    );
    let mut output = Vec::new();
    loop {
        let frame = service.next();
        assert_ne!(frame["type"], "error", "{frame}");
        assert_ne!(frame["type"], "retired");
        if frame["type"] == "output" {
            output.extend(STANDARD.decode(frame["data"].as_str().unwrap()).unwrap());
            if String::from_utf8_lossy(&output).contains("READY_TO_SPAWN") {
                break;
            }
        }
    }
    let name = format!(
        "Local\\poracode-execd-{ROOT}-{}",
        e["executionGenerationId"].as_str().unwrap()
    );
    let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    let job = JobGuard(unsafe { OpenJobObjectW(0x0006, false, PCWSTR(wide.as_ptr())).unwrap() });
    let association = JOBOBJECT_ASSOCIATE_COMPLETION_PORT::default();
    unsafe {
        SetInformationJobObject(
            job.0,
            JobObjectAssociateCompletionPortInformation,
            (&association as *const JOBOBJECT_ASSOCIATE_COMPLETION_PORT).cast(),
            std::mem::size_of::<JOBOBJECT_ASSOCIATE_COMPLETION_PORT>() as u32,
        )
        .unwrap();
    }
    service.send(
        "input",
        merge(
            e.clone(),
            json!({"inputSeq":1,"data":STANDARD.encode(b"spawn\r\n")}),
        ),
    );
    let child_pid = loop {
        let frame = service.next();
        assert_ne!(frame["type"], "error", "{frame}");
        assert_ne!(
            frame["type"],
            "retired",
            "root exited before reporting child pid; output: {}",
            String::from_utf8_lossy(&output)
        );
        if frame["type"] == "output" {
            output.extend(STANDARD.decode(frame["data"].as_str().unwrap()).unwrap());
            let text = String::from_utf8_lossy(&output);
            if let Some((digits, _)) = text
                .split("CHILD_DONE_")
                .nth(1)
                .and_then(|tail| tail.split_once("_END"))
                && !digits.is_empty()
                && digits.chars().all(|ch| ch.is_ascii_digit())
            {
                break digits.parse::<usize>().unwrap();
            }
        }
    };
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
    // While anyone holds the job, it still cannot account for every member.
    let mut replacement = Service::new(&dir, "open");
    let barrier = replacement.open(1);
    assert_eq!(barrier["items"][0]["state"], "unresolved");
    assert!(barrier["items"][0]["proof"].is_null());
    replacement.shutdown();
    drop(replacement);
    // Closing it for good ended every member, known or not.
    drop(job);
    let mut replacement = Service::new(&dir, "open");
    let barrier = replacement.open(1);
    assert_eq!(barrier["items"][0]["state"], "retired");
    assert_eq!(barrier["items"][0]["proof"]["kernelEmpty"], true);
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
    let helper = std::env::current_exe().unwrap();
    let mut process = ChildGuard(
        Command::new(&helper)
            .args(["--exact", "child_process_fixture_helper", "--nocapture"])
            .env("PORACODE_EXECD_CHILD_MODE", "sleep_30")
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
    assert_eq!(barrier["type"], "barrier");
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
    assert_eq!(replacement.next()["type"], "opened");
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
    let rejection = s.next();
    assert_eq!(rejection["type"], "connect-reject");
    assert_eq!(rejection["reason"], "stale-epoch");
    assert!(s.child.try_wait().unwrap().is_none());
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
    assert_eq!(error["type"], "connect-reject");
    assert_eq!(error["reason"], "stale-epoch");
    assert!(service.child.try_wait().unwrap().is_none());

    let after_offer = service.open(2);
    for field in [
        "executorStoreId",
        "highestAcceptedEpoch",
        "highestAdmittedOperationSeq",
    ] {
        assert_eq!(after_offer[field], before[field], "{field}");
    }
    assert_eq!(
        without_final_ranges(&after_offer["items"]),
        without_final_ranges(&before["items"]),
        "items"
    );
    let marker = dir.0.join("stale-epoch-launched");
    let stale = execution(2);
    // Service::start sends epoch 1 while the reopened authority is at epoch 2.
    service.start(
        &stale,
        "stale",
        &format!("echo spawned > \"{}\"", marker.display()),
    );
    let error = service.next();
    assert_eq!(error["type"], "error");
    assert_eq!(error["code"], "protocol");
    assert!(!service.wait().success());
    assert!(!marker.exists());

    let mut final_service = Service::new(&dir, "open");
    let after_start = final_service.open(2);
    for field in [
        "executorStoreId",
        "highestAcceptedEpoch",
        "highestAdmittedOperationSeq",
    ] {
        assert_eq!(after_start[field], before[field], "{field}");
    }
    assert_eq!(
        without_final_ranges(&after_start["items"]),
        without_final_ranges(&before["items"]),
        "items"
    );
    final_service.send("shutdown", authority(2, AUTHORITY));
    assert_eq!(final_service.next()["type"], "shutdown-complete");
    assert!(final_service.wait().success());
}

/// Runs one `--pty` bridge session to its exit frame. The bridge must report
/// the exit after the shell leaves, even while a descendant still holds the
/// pseudoconsole, and then end on its own.
fn pty_bridge_exit(script: &str) -> (String, Value) {
    let mut child = ChildGuard(
        Command::new(execd_executable())
            .arg("--pty")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let mut stdin = child.0.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.0.stdout.take().unwrap());
    let pipe = HANDLE(stdout.get_ref().as_raw_handle());
    let comspec = std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".into());
    writeln!(
        stdin,
        "{}",
        json!({"command": comspec, "args": ["/d", "/c", script],
            "cwd": std::env::temp_dir(), "env": environment(), "cols": 80, "rows": 24})
    )
    .unwrap();
    stdin.flush().unwrap();
    let deadline = Instant::now() + Duration::from_secs(20);
    let started = read_before(&mut stdout, pipe, deadline, "no started frame");
    assert_eq!(started["type"], "started", "{started}");
    let mut output = Vec::new();
    let exit = loop {
        let frame = read_before(
            &mut stdout,
            pipe,
            deadline,
            &format!(
                "no exit frame; output: {}",
                String::from_utf8_lossy(&output)
            ),
        );
        match frame["type"].as_str() {
            Some("data") => {
                output.extend(STANDARD.decode(frame["data"].as_str().unwrap()).unwrap())
            }
            Some("exit") => break frame,
            _ => panic!("unexpected bridge frame {frame}"),
        }
    };
    // Stdin stays open: the bridge must end after the exit frame without a
    // close from the supervisor.
    let status = wait_before(&mut child.0, deadline, "bridge after exit frame");
    assert!(status.success(), "bridge exited {status}");
    (String::from_utf8_lossy(&output).into_owned(), exit)
}

#[test]
fn pty_child_accepts_ctrl_c_when_executor_inherits_ignore() {
    use std::os::windows::process::CommandExt;
    use windows::Win32::Foundation::STATUS_CONTROL_C_EXIT;
    use windows::Win32::System::Threading::CREATE_NEW_PROCESS_GROUP;

    let mut child = ChildGuard(
        Command::new(execd_executable())
            .arg("--pty")
            .creation_flags(CREATE_NEW_PROCESS_GROUP.0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let mut stdin = child.0.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.0.stdout.take().unwrap());
    let pipe = HANDLE(stdout.get_ref().as_raw_handle());
    let mut env = environment();
    env.insert("PORACODE_EXECD_CHILD_MODE".into(), "wait_for_ctrl_c".into());
    let launch = json!({"command":std::env::current_exe().unwrap(),
        "args":["--exact","child_process_fixture_helper","--nocapture"],
        "cwd":std::env::temp_dir(),"env":env,"cols":100,"rows":24});
    writeln!(stdin, "{launch}").unwrap();
    stdin.flush().unwrap();
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut output = Vec::new();
    let mut sent = false;
    loop {
        let frame = read_before(&mut stdout, pipe, deadline, "waiting for Ctrl+C exit");
        match frame["type"].as_str() {
            Some("started") => {}
            Some("data") => {
                output.extend(STANDARD.decode(frame["data"].as_str().unwrap()).unwrap());
                if !sent && String::from_utf8_lossy(&output).contains("CTRL_READY") {
                    let input = json!({"type":"input","data":STANDARD.encode([3])});
                    writeln!(stdin, "{input}").unwrap();
                    stdin.flush().unwrap();
                    sent = true;
                }
            }
            Some("exit") => {
                assert!(sent);
                assert_eq!(frame["exitCode"], STATUS_CONTROL_C_EXIT.0 as u32, "{frame}");
                break;
            }
            _ => panic!("unexpected bridge frame {frame}"),
        }
    }
    assert!(wait_before(&mut child.0, deadline, "bridge after Ctrl+C").success());
}

#[test]
fn pty_bridge_reports_exit_when_the_shell_exits() {
    let (output, exit) = pty_bridge_exit("echo bridge-out");
    assert!(output.contains("bridge-out"), "bridge output: {output}");
    assert_eq!(exit["exitCode"], 0, "{exit}");

    let (_, exit) = pty_bridge_exit("exit 7");
    assert_eq!(exit["exitCode"], 7, "{exit}");
}

#[test]
fn pty_bridge_reports_exit_while_a_descendant_holds_the_console() {
    let (output, exit) = pty_bridge_exit("start /b ping -n 60 127.0.0.1 >nul & echo bridge-out");
    assert!(output.contains("bridge-out"), "bridge output: {output}");
    assert_eq!(exit["exitCode"], 0, "{exit}");
}

#[test]
fn background_shell_child_stays_hidden_and_retires() {
    let mut env = environment();
    env.insert("PORACODE_EXECD_CHILD_MODE".into(), "pipe_echo".into());
    assert_pipe_echo_retires(
        PathBuf::from(std::env::var_os("ComSpec").unwrap()),
        vec![
            "/d".into(),
            "/c".into(),
            "call".into(),
            std::env::current_exe()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
            "--exact".into(),
            "child_process_fixture_helper".into(),
            "--nocapture".into(),
        ],
        env,
    );
}

#[test]
fn pipe_mode_preserves_binary_and_jsonl_without_stderr_and_retires() {
    let mut env = environment();
    env.insert("PORACODE_EXECD_CHILD_MODE".into(), "pipe_echo".into());
    assert_pipe_echo_retires(
        std::env::current_exe().unwrap(),
        vec![
            "--exact".into(),
            "child_process_fixture_helper".into(),
            "--nocapture".into(),
        ],
        env,
    );
}

#[test]
#[ignore = "requires PORACODE_TEST_WSL_DISTRO with /usr/bin/head"]
fn wsl_pipe_forwards_stdin_and_retires_the_job() {
    let distro = std::env::var("PORACODE_TEST_WSL_DISTRO").unwrap();
    let wsl = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32/wsl.exe");
    assert_pipe_echo_retires(
        wsl,
        vec![
            "-d".into(),
            distro,
            "--exec".into(),
            "/usr/bin/head".into(),
            "-c".into(),
            PIPE_ECHO_PAYLOAD.len().to_string(),
        ],
        environment(),
    );
}

/// A command an agent runs returns its errors with its output, in order.
#[test]
fn merged_pipe_start_returns_stderr_with_stdout() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    service.send(
        "start",
        merge(
            merge(authority(1, AUTHORITY), execution(1)),
            json!({
                "scopeKey": "pipe-merged", "mode": "pipe-merged", "command": "cmd.exe",
                "args": ["/d", "/c", "echo first& echo second>&2& echo third"],
                "cwd": std::env::current_dir().unwrap(), "env": environment(),
                "cols": 80, "rows": 24
            }),
        ),
    );
    let mut output = Vec::new();
    let mut cursor = 0;
    loop {
        let frame = service.next();
        assert_ne!(frame["type"], "error", "{frame}");
        match frame["type"].as_str().unwrap() {
            "output" => append_output(&frame, &mut cursor, &mut output),
            "retired" => break,
            _ => {}
        }
    }
    let text = String::from_utf8(output).unwrap();
    assert_eq!(
        text.split_whitespace().collect::<Vec<_>>(),
        ["first", "second", "third"]
    );
    service.shutdown();
}

/// Stderr stays out of the protocol stream, a flood of it does not block the
/// child, and only its end is handed over, once.
#[test]
fn pipe_tail_start_keeps_the_end_of_stderr_until_taken() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    let e = execution(1);
    service.send(
        "start",
        merge(
            merge(authority(1, AUTHORITY), e.clone()),
            json!({
                "scopeKey": "pipe-tail", "mode": "pipe-tail", "command": "cmd.exe",
                // Far more than a pipe holds, then the reply, then wait.
                "args": ["/d", "/c",
                    "(for /l %i in (1,1,3000) do @echo 0123456789012345678901234567890123456789>&2)\
                     & echo last-words>&2& echo done& set /p held="],
                "cwd": std::env::current_dir().unwrap(), "env": environment(),
                "cols": 80, "rows": 24
            }),
        ),
    );
    let mut output = Vec::new();
    let mut cursor = 0;
    while !output.windows(4).any(|word| word == b"done") {
        let frame = service.next();
        assert_ne!(frame["type"], "error", "{frame}");
        if frame["type"] == "output" {
            append_output(&frame, &mut cursor, &mut output);
        }
    }
    assert_eq!(String::from_utf8(output).unwrap().trim(), "done");
    let take = |service: &mut Service, id: u64| {
        service.send("stderr-take", merge(e.clone(), json!({"takeId": id})));
        loop {
            let frame = service.next();
            assert_ne!(frame["type"], "error", "{frame}");
            if frame["type"] == "stderr" {
                assert_eq!(frame["takeId"], id);
                break STANDARD.decode(frame["data"].as_str().unwrap()).unwrap();
            }
        }
    };
    // The last line may still be on its way through the pipe.
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut kept = Vec::new();
    let mut id = 1;
    while !String::from_utf8_lossy(&kept).contains("last-words") {
        assert!(Instant::now() < deadline, "the tail never arrived");
        let bytes = take(&mut service, id);
        assert!(bytes.len() <= 4096);
        kept.extend(bytes);
        id += 1;
    }
    assert!(take(&mut service, id).is_empty());
    service.send("close", e.clone());
    while service.next()["type"] != "retired" {}
    service.shutdown();
}

/// A descendant that keeps stderr open delays neither the exit nor retirement.
#[test]
fn pipe_tail_retires_while_a_descendant_holds_stderr() {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    service.send(
        "start",
        merge(
            merge(authority(1, AUTHORITY), execution(1)),
            json!({
                "scopeKey": "pipe-tail-held", "mode": "pipe-tail", "command": "cmd.exe",
                "args": ["/d", "/c", "start /b ping -n 60 127.0.0.1 >nul & echo done"],
                "cwd": std::env::current_dir().unwrap(), "env": environment(),
                "cols": 80, "rows": 24
            }),
        ),
    );
    let started = Instant::now();
    let mut exited = false;
    loop {
        let frame = service.next();
        assert_ne!(frame["type"], "error", "{frame}");
        exited |= frame["type"] == "exited";
        if frame["type"] == "retired" {
            break;
        }
    }
    assert!(exited);
    assert!(started.elapsed() < Duration::from_secs(20));
    service.shutdown();
}

fn assert_pipe_echo_retires(
    helper: PathBuf,
    args: Vec<String>,
    env: std::collections::BTreeMap<String, String>,
) {
    let dir = Dir::new();
    let mut service = Service::new(&dir, "create");
    service.open(1);
    let e = execution(1);
    service.send(
        "start",
        merge(
            merge(authority(1, AUTHORITY), e.clone()),
            json!({
                "scopeKey": "pipe-echo", "mode": "pipe", "command": helper,
                "args": args,
                "cwd": std::env::current_dir().unwrap(), "env": env, "cols": 80, "rows": 24
            }),
        ),
    );
    loop {
        let frame = service.next();
        assert_ne!(frame["type"], "error", "{frame}");
        if frame["type"] == "started" {
            break;
        }
    }
    service.send(
        "input",
        merge(
            e.clone(),
            json!({"inputSeq": 1, "data": STANDARD.encode(PIPE_ECHO_PAYLOAD)}),
        ),
    );
    let mut output = Vec::new();
    let mut cursor = 0;
    let mut exited = false;
    loop {
        let frame = service.next();
        assert_ne!(frame["type"], "error", "{frame}");
        match frame["type"].as_str().unwrap() {
            "output" => {
                assert!(!exited);
                append_output(&frame, &mut cursor, &mut output);
            }
            "exited" => {
                assert_eq!(frame["exitCode"], 0);
                exited = true;
            }
            "retired" => {
                assert!(exited);
                break;
            }
            _ => {}
        }
    }
    assert!(
        output
            .windows(PIPE_ECHO_PAYLOAD.len())
            .any(|part| part == PIPE_ECHO_PAYLOAD)
    );
    assert!(
        !output
            .windows(b"STDERR_MUST_NOT_ENTER_STDOUT".len())
            .any(|part| part == b"STDERR_MUST_NOT_ENTER_STDOUT")
    );
    service.send("inventory", authority(1, AUTHORITY));
    let inventory = loop {
        let frame = service.next();
        if frame["type"] == "inventory" {
            break frame;
        }
        assert_ne!(frame["type"], "error", "{frame}");
    };
    assert_eq!(inventory["highestAdmittedOperationSeq"], 1);
    assert_eq!(inventory["items"][0]["state"], "retired");
    service.shutdown();
}
