//! Protocol v2 daemon: detached custody, attachment fencing, retention,
//! readoption, and final-record collection.
//!
//! This is the W2 custody core (subreaper attribution, pidfd pinning,
//! retirement proof) extended with the R4/R5 continuity surface:
//!
//! - The daemon is long-lived and detached from any `wsl.exe` session. Client
//!   disconnect detaches an attachment; it never retires executions.
//! - The listener is a distro-local unix socket under
//!   `~/.poracode/wslexec/daemon.sock`. Every accepted connection is checked
//!   with `SO_PEERCRED` against the daemon's uid before any frame is read, and
//!   no HMAC layer exists because the kernel credential is the authentication
//!   (documented divergence from the Windows named-pipe executor).
//! - The newest `attach` (higher epoch, or same epoch and newer incarnation)
//!   fences older connections: stale writes answer `EFENCED` and events only
//!   route to the newest attachment.
//! - Output is retained from execution birth in bounded rings (4 MiB per
//!   execution, 64 MiB per daemon) with absolute byte positions. Full rings
//!   suspend pty reads; nothing is ever dropped or overwritten. Only an
//!   `output-ack` high-water releases a retained prefix.
//! - `readopt` replays exactly `[max(H, F), T)` before live output, with
//!   verdict `preserved` iff `F <= H` and the stream generation matches.
//!   The readopt response is the ordering marker: replay frames for that
//!   execution follow the response in order, ending at `retainedTo`, and the
//!   next output event for that execution starts exactly at `retainedTo`.
//! - Exited-while-orphaned executions keep their final unacknowledged output
//!   as a final record (`collect-final`), released only when an
//!   acknowledgement covers the stream end (R5 decision 7).
//! - Lease expiry retires orphaned executions through the normal custody
//!   path, mirroring R4: 30 s nominal validity with host renewals every 5 s.
//!   Expiry is a retirement decision, never silent orphaning; the daemon
//!   itself stays alive and a later re-attach finds the final record (when
//!   unacknowledged output remains) or its absence.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{self, BufRead as _, BufReader, Write as _};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::PermissionsExt as _;
use std::os::unix::net::{UnixListener, UnixStream};
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::mpsc::{self, Receiver, Sender, SyncSender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde_json::{Value, json};

use crate::process::{self, TrackedProcess};
use crate::protocol::{
    CloseFields, CollectFinalFields, ErrorCode, Event, InputFields, OutputAckFields, ReadoptFields,
    ResizeFields, Response, RetirementProof, SpawnFields, V2RequestBody,
    WSLEXEC_PROTOCOL_VERSION_V2,
};
use crate::pty;
use crate::retention::{RetainedOutput, RetentionGate};

const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;
const INPUT_QUEUE_LIMIT: usize = 4 * 1024 * 1024;
const RETIRE_TIMEOUT: Duration = Duration::from_secs(2);
const DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
const EMPTY_VERIFY_WINDOW: Duration = Duration::from_millis(50);
const RETIRE_POLL: Duration = Duration::from_millis(20);
const STATUS_LOG_LIMIT: usize = 8192;
const POLITE_TERM_DELAY: Duration = Duration::from_millis(150);
const ACCEPT_POLL: Duration = Duration::from_millis(20);
const CONNECTION_FLUSH_TIMEOUT: Duration = Duration::from_secs(1);
/// R4 lease parity: nominal validity 30s, host renewals every 5s. At expiry an
/// orphaned execution retires through the normal custody path. The internal
/// `PORACODE_WSLEXEC_LEASE_MS` override exists only so the in-distro test suite
/// can prove expiry without a 30-second wall-clock wait; it never changes the
/// shipped default.
const DEFAULT_LEASE_VALIDITY: Duration = Duration::from_secs(30);
const LEASE_CHECK_INTERVAL: Duration = Duration::from_millis(200);

/// Write end of the SIGCHLD self-pipe, for the async-signal-safe handler.
static SIGCHLD_WRITE: AtomicI32 = AtomicI32::new(-1);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn log(message: &str) {
    // The detached daemon writes stderr to /dev/null; this only surfaces when
    // the internal mode is started directly under a terminal.
    let _ = writeln!(io::stderr(), "[poracode-wslexec] {message}");
}

fn prepare_daemon_session() -> io::Result<()> {
    if unsafe { libc::setsid() } < 0 {
        // Already a session leader is acceptable: the launcher normally makes
        // the daemon a non-leader grandchild, but direct invocation must not
        // die merely because it cannot create a second session.
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(libc::EPERM) {
            return Err(error);
        }
    }
    if unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn make_pipe() -> io::Result<(OwnedFd, OwnedFd)> {
    let mut fds = [0i32; 2];
    if unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC | libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error());
    }
    let read = unsafe { OwnedFd::from_raw_fd(fds[0]) };
    let write = unsafe { OwnedFd::from_raw_fd(fds[1]) };
    Ok((read, write))
}

fn install_sigchld_handler() -> io::Result<()> {
    let previous = unsafe {
        libc::signal(
            libc::SIGCHLD,
            sigchld_handler as *const () as libc::sighandler_t,
        )
    };
    if previous == libc::SIG_ERR {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

extern "C" fn sigchld_handler(_signal: libc::c_int) {
    let fd = SIGCHLD_WRITE.load(Ordering::Relaxed);
    if fd < 0 {
        return;
    }
    let byte = 1u8;
    unsafe {
        libc::write(fd, (&byte as *const u8).cast(), 1);
    }
}

// ---------------------------------------------------------------------------
// Connection writing and routing
// ---------------------------------------------------------------------------

pub enum WriterMessage {
    Line(String),
    Flush(SyncSender<()>),
}

fn spawn_writer(stream: UnixStream) -> io::Result<(Sender<WriterMessage>, thread::JoinHandle<()>)> {
    let kill = stream.try_clone()?;
    let (tx, rx) = mpsc::channel();
    let handle = thread::Builder::new()
        .name("wslexec-v2-writer".to_string())
        .spawn(move || {
            let mut output = io::BufWriter::new(stream);
            while let Ok(message) = rx.recv() {
                match message {
                    WriterMessage::Line(text) => {
                        let result = output
                            .write_all(text.as_bytes())
                            .and_then(|()| output.write_all(b"\n"))
                            .and_then(|()| output.flush());
                        if result.is_err() {
                            let _ = kill.shutdown(std::net::Shutdown::Both);
                            return;
                        }
                    }
                    WriterMessage::Flush(ack) => {
                        let _ = output.flush();
                        let _ = ack.send(());
                    }
                }
            }
            let _ = output.flush();
        })?;
    Ok((tx, handle))
}

fn send_response(tx: &Sender<WriterMessage>, response: &Response) {
    if let Ok(line) = serde_json::to_string(response) {
        let _ = tx.send(WriterMessage::Line(line));
    }
}

fn send_failure(tx: &Sender<WriterMessage>, id: u64, failure: Failure) {
    send_response(tx, &Response::err(id, failure.code, failure.detail));
}

fn send_fenced(tx: &Sender<WriterMessage>, id: u64, router: &Router) {
    let detail = match &router.current {
        Some(current) => format!(
            "connection was fenced by attachment epoch {} incarnation {}",
            current.epoch, current.incarnation
        ),
        None => "connection is not attached".to_string(),
    };
    send_failure(
        tx,
        id,
        Failure {
            code: ErrorCode::Fenced,
            detail,
        },
    );
}

fn send_protocol(tx: &Sender<WriterMessage>, id: u64, detail: &str) {
    send_failure(
        tx,
        id,
        Failure {
            code: ErrorCode::Protocol,
            detail: detail.to_string(),
        },
    );
}

struct Attachment {
    connection: u64,
    epoch: u64,
    /// Diagnostics only: the fence rule is (epoch, then newest attach wins).
    incarnation: String,
    tx: Sender<WriterMessage>,
}

struct Router {
    current: Option<Attachment>,
    next_connection: u64,
    /// Executions whose live output/terminal events may route to the current
    /// attachment. A fresh attach starts empty: the inventory barrier plus a
    /// readopt (or a spawn on this connection) adopts an execution before any
    /// live event for it is delivered, so replay can never be duplicated.
    adopted: HashSet<String>,
    /// Last absolute position emitted to the current attachment, per
    /// execution. Used by collect-final to replay only the uncollected tail.
    cursors: HashMap<String, u64>,
}

impl Router {
    fn new() -> Self {
        Self {
            current: None,
            next_connection: 1,
            adopted: HashSet::new(),
            cursors: HashMap::new(),
        }
    }

    fn is_current(&self, connection: u64) -> bool {
        self.current
            .as_ref()
            .is_some_and(|current| current.connection == connection)
    }

    fn current_tx(&self) -> Option<Sender<WriterMessage>> {
        self.current.as_ref().map(|current| current.tx.clone())
    }
}

// ---------------------------------------------------------------------------
// Custody state
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
struct ExitRecord {
    exit_code: Option<i32>,
    signal: Option<i32>,
}

#[derive(Default)]
struct Registry {
    by_id: HashMap<String, Arc<Execution>>,
    by_pid: HashMap<i32, Arc<Execution>>,
}

#[derive(Default)]
struct StatusLog {
    map: HashMap<i32, ExitRecord>,
    order: VecDeque<i32>,
}

impl StatusLog {
    fn insert(&mut self, pid: i32, record: ExitRecord) {
        if self.map.insert(pid, record).is_none() {
            self.order.push_back(pid);
        }
        while self.map.len() > STATUS_LOG_LIMIT {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            self.map.remove(&oldest);
        }
    }
}

enum RetireJob {
    Polite(String),
    /// `lease_fenced` marks a job whose only justification was an observed
    /// lease expiry. The retirement worker re-validates that decision against
    /// the live lease before killing anything, because a readopt claim may have
    /// landed after expiry was observed. Exit- and close-driven jobs pass
    /// `false`: they retire regardless of a live lease.
    Force {
        execution_id: String,
        lease_fenced: bool,
    },
}

/// Result of one forced-retirement attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ForceOutcome {
    /// Custody was proven and committed. The caller removes the registry entry.
    Retired,
    /// A lease-sourced decision was superseded by a re-adoption claim; the
    /// execution survives and a later expiry may retire it.
    Reclaimed,
    /// Another path already committed retirement.
    AlreadyRetired,
}

/// Terminal events produced under the retirement lock but emitted after
/// releasing it: emission takes the router lock, while readoption claims take
/// the router lock before the retirement lock. Emitting inside the decision
/// critical section would invert that order.
enum RetirementEmission {
    Retired {
        exit: Option<ExitRecord>,
        proof: RetirementProof,
    },
    Unresolved {
        exit: Option<ExitRecord>,
        detail: String,
    },
}

/// A finished execution whose final unacknowledged output is still
/// collectable. Released when an acknowledgement covers `retained.to`.
struct FinalRecord {
    execution_id: String,
    pid: i32,
    stream_generation_id: Mutex<String>,
    retained: Mutex<RetainedOutput>,
    exit: Option<ExitRecord>,
    proof: Option<RetirementProof>,
    unresolved: Option<String>,
}

struct Shared {
    router: Mutex<Router>,
    registry: Mutex<Registry>,
    statuses: Mutex<StatusLog>,
    finals: Mutex<HashMap<String, Arc<FinalRecord>>>,
    escaped: Mutex<BTreeMap<i32, EscapedProcess>>,
    reap_lock: Mutex<()>,
    retire_tx: Sender<RetireJob>,
    retention: Arc<RetentionGate>,
    daemon_pid: i32,
    sigchld_write: OwnedFd,
    executor_instance_id: String,
    lease_validity: Duration,
    exit_requested: AtomicBool,
}

/// A candidate owner of a shared escapee. Mirrors W2: the leader pid
/// distinguishes concurrent executions that reuse an id.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Candidate {
    execution_id: String,
    leader_pid: i32,
}

impl Candidate {
    fn of(view: &ExecutionView) -> Self {
        Self {
            execution_id: view.id.clone(),
            leader_pid: view.pid,
        }
    }
}

struct EscapedProcess {
    tracked: TrackedProcess,
    candidates: BTreeSet<Candidate>,
}

#[derive(Debug)]
enum IoCommand {
    Input(Vec<u8>),
    Stop,
}

struct Execution {
    id: String,
    pid: i32,
    pgid: i32,
    pty_number: u32,
    daemon_pid: i32,
    spawn_start: u64,
    master: Arc<OwnedFd>,
    wake_write: Arc<OwnedFd>,
    state: Mutex<ExecState>,
    retention: Mutex<RetainedOutput>,
    /// The attachment claiming this execution and the R4 lease deadline.
    /// Ownership is cleared when that attachment is fenced or disconnects;
    /// the deadline keeps running so orphaned work is bounded.
    lease: Mutex<Lease>,
    start_signal: Condvar,
    retirement: Mutex<()>,
}

struct Lease {
    owner: Option<u64>,
    deadline: Instant,
}

struct ExecState {
    stream_generation_id: String,
    started: bool,
    pty_open: bool,
    draining: bool,
    io_queue: VecDeque<IoCommand>,
    input_bytes: usize,
    descendants: BTreeMap<i32, TrackedProcess>,
    attributed: BTreeSet<i32>,
    exited: Option<ExitRecord>,
    exited_sent: bool,
    force_queued: bool,
    retired: bool,
    proof: Option<RetirementProof>,
    unresolved: Option<String>,
}

struct Failure {
    code: ErrorCode,
    detail: String,
}

impl Failure {
    fn invalid(detail: impl Into<String>) -> Self {
        Self {
            code: ErrorCode::Invalid,
            detail: detail.into(),
        }
    }

    fn internal(detail: impl Into<String>) -> Self {
        Self {
            code: ErrorCode::Internal,
            detail: detail.into(),
        }
    }

    fn no_execution(id: &str) -> Self {
        Self {
            code: ErrorCode::NoExecution,
            detail: format!("unknown execution \"{id}\""),
        }
    }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

pub fn run() -> ExitCode {
    if let Err(error) = prepare_daemon_session() {
        log(&format!("cannot prepare detached custody session: {error}"));
        return ExitCode::from(1);
    }
    let (socket_path, listener) = match bind_listener() {
        Ok(value) => value,
        Err(error) => {
            log(&format!("cannot bind the daemon socket: {error}"));
            return ExitCode::from(1);
        }
    };
    write_pidfile();

    let executor_instance_id = match crate::protocol::mint_uuid() {
        Ok(id) => id,
        Err(error) => {
            log(&format!("cannot mint the executor instance id: {error}"));
            let _ = fs::remove_file(&socket_path);
            return ExitCode::from(1);
        }
    };
    let (retire_tx, retire_rx) = mpsc::channel();
    let (sigchld_read, sigchld_write) = match make_pipe() {
        Ok(pipe) => pipe,
        Err(error) => {
            log(&format!("cannot create the signal pipe: {error}"));
            let _ = fs::remove_file(&socket_path);
            return ExitCode::from(1);
        }
    };
    let shared = Arc::new(Shared {
        router: Mutex::new(Router::new()),
        registry: Mutex::new(Registry::default()),
        statuses: Mutex::new(StatusLog::default()),
        finals: Mutex::new(HashMap::new()),
        escaped: Mutex::new(BTreeMap::new()),
        reap_lock: Mutex::new(()),
        retire_tx,
        retention: Arc::new(RetentionGate::new()),
        daemon_pid: std::process::id() as i32,
        sigchld_write,
        executor_instance_id,
        lease_validity: lease_validity(),
        exit_requested: AtomicBool::new(false),
    });
    SIGCHLD_WRITE.store(shared.sigchld_write.as_raw_fd(), Ordering::SeqCst);
    if let Err(error) = install_sigchld_handler() {
        log(&format!("cannot install the SIGCHLD handler: {error}"));
        let _ = fs::remove_file(&socket_path);
        return ExitCode::from(1);
    }
    if let Err(error) = thread::Builder::new()
        .name("wslexec-v2-reaper".to_string())
        .spawn({
            let shared = Arc::clone(&shared);
            move || reaper_loop(shared, sigchld_read)
        })
    {
        log(&format!("cannot start the reaper: {error}"));
        let _ = fs::remove_file(&socket_path);
        return ExitCode::from(1);
    }
    if let Err(error) = thread::Builder::new()
        .name("wslexec-v2-retire".to_string())
        .spawn({
            let shared = Arc::clone(&shared);
            move || retire_loop(shared, retire_rx)
        })
    {
        log(&format!("cannot start the retirement worker: {error}"));
        let _ = fs::remove_file(&socket_path);
        return ExitCode::from(1);
    }
    if let Err(error) = thread::Builder::new()
        .name("wslexec-v2-lease".to_string())
        .spawn({
            let shared = Arc::clone(&shared);
            move || lease_loop(shared)
        })
    {
        log(&format!("cannot start the lease worker: {error}"));
        let _ = fs::remove_file(&socket_path);
        return ExitCode::from(1);
    }

    accept_loop(&shared, listener);
    let code = shutdown_all(&shared);
    let _ = fs::remove_file(&socket_path);
    if let Ok(pidfile) = crate::launcher::pidfile_path() {
        let _ = fs::remove_file(pidfile);
    }
    code
}

fn bind_listener() -> io::Result<(std::path::PathBuf, UnixListener)> {
    let path = crate::launcher::socket_path()?;
    let _ = fs::remove_file(&path);
    let listener = UnixListener::bind(&path)?;
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
    listener.set_nonblocking(true)?;
    Ok((path, listener))
}

fn write_pidfile() {
    let Ok(path) = crate::launcher::pidfile_path() else {
        return;
    };
    let _ = fs::write(path, format!("{}\n", std::process::id()));
}

fn lease_validity() -> Duration {
    std::env::var("PORACODE_WSLEXEC_LEASE_MS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|milliseconds| *milliseconds >= 100)
        .map(Duration::from_millis)
        .unwrap_or(DEFAULT_LEASE_VALIDITY)
}

/// Claim an execution for one attachment. Serialized with the retirement
/// decision by `execution.retirement`: a claim that wins extends the lease and
/// makes the lease-sourced retirement re-validation back off, while a claim
/// that loses sees `retired` and is refused instead of attaching a dead pty.
fn claim_execution(shared: &Shared, execution: &Execution, connection: u64) -> bool {
    let _retiring = lock(&execution.retirement);
    {
        let state = lock(&execution.state);
        if state.retired {
            return false;
        }
    }
    let mut lease = lock(&execution.lease);
    lease.owner = Some(connection);
    lease.deadline = Instant::now() + shared.lease_validity;
    true
}

/// A fenced/detached attachment no longer owns its claims, but their deadlines
/// keep running: re-adoption must arrive before the R4 lease expires.
fn orphan_connection(shared: &Shared, connection: u64) {
    let executions: Vec<Arc<Execution>> = {
        let registry = lock(&shared.registry);
        registry.by_id.values().cloned().collect()
    };
    for execution in executions {
        let mut lease = lock(&execution.lease);
        if lease.owner == Some(connection) {
            lease.owner = None;
        }
    }
}

fn renew_leases(shared: &Shared, connection: u64) {
    let executions: Vec<Arc<Execution>> = {
        let registry = lock(&shared.registry);
        registry.by_id.values().cloned().collect()
    };
    for execution in executions {
        let mut lease = lock(&execution.lease);
        if lease.owner == Some(connection) {
            lease.deadline = Instant::now() + shared.lease_validity;
        }
    }
}

/// R4 lease expiry: an execution whose deadline passed retires through the
/// normal forced custody path. Expiry is a retirement decision, never proof;
/// the daemon itself stays alive and later re-attaches find the final record
/// (when there is unacknowledged output) or its absence.
fn lease_loop(shared: Arc<Shared>) {
    loop {
        if shared.exit_requested.load(Ordering::Acquire) {
            return;
        }
        thread::sleep(LEASE_CHECK_INTERVAL);
        let executions: Vec<Arc<Execution>> = {
            let registry = lock(&shared.registry);
            registry.by_id.values().cloned().collect()
        };
        let now = Instant::now();
        for execution in executions {
            let expired = lock(&execution.lease).deadline <= now;
            if !expired {
                continue;
            }
            let terminal = {
                let state = lock(&execution.state);
                state.exited.is_some() || state.retired
            };
            if !terminal {
                schedule_force(&shared, &execution, true);
            }
        }
    }
}

fn peer_uid(stream: &UnixStream) -> io::Result<libc::uid_t> {
    let mut credential: libc::ucred = unsafe { std::mem::zeroed() };
    let mut length = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let result = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut credential as *mut libc::ucred).cast(),
            &mut length,
        )
    };
    if result < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(credential.uid)
}

fn accept_loop(shared: &Arc<Shared>, listener: UnixListener) {
    loop {
        if shared.exit_requested.load(Ordering::Acquire) {
            return;
        }
        match listener.accept() {
            Ok((stream, _)) => {
                let euid = unsafe { libc::geteuid() };
                match peer_uid(&stream) {
                    Ok(uid) if uid == euid => {}
                    _ => {
                        // Wrong kernel credential: refuse before reading any
                        // frame. No error line is written to an untrusted peer.
                        drop(stream);
                        continue;
                    }
                }
                let connection = {
                    let mut router = lock(&shared.router);
                    let connection = router.next_connection;
                    router.next_connection = router.next_connection.saturating_add(1);
                    connection
                };
                let shared = Arc::clone(shared);
                if let Err(error) = thread::Builder::new()
                    .name("wslexec-v2-connection".to_string())
                    .spawn(move || serve_connection(shared, stream, connection))
                {
                    log(&format!("cannot start a connection thread: {error}"));
                }
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(ACCEPT_POLL);
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => {
                log(&format!("listener accept failed: {error}"));
                return;
            }
        }
    }
}

fn serve_connection(shared: Arc<Shared>, stream: UnixStream, connection: u64) {
    let hello = crate::protocol::hello_line_v2(&shared.executor_instance_id);
    let mut hello_stream = match stream.try_clone() {
        Ok(stream) => stream,
        Err(_) => return,
    };
    if hello_stream
        .write_all(hello.as_bytes())
        .and_then(|()| hello_stream.write_all(b"\n"))
        .and_then(|()| hello_stream.flush())
        .is_err()
    {
        return;
    }
    drop(hello_stream);
    let (tx, writer) = match spawn_writer(match stream.try_clone() {
        Ok(stream) => stream,
        Err(_) => return,
    }) {
        Ok(writer) => writer,
        Err(_) => return,
    };

    let mut reader = BufReader::new(stream);
    let mut line = Vec::new();
    let mut attached = false;
    loop {
        line.clear();
        match reader.read_until(b'\n', &mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
        if line.len() > MAX_LINE_BYTES {
            log("v2 request line exceeded the 16 MiB limit; closing the connection");
            break;
        }
        let trimmed = trim_ascii(&line);
        if trimmed.is_empty() {
            continue;
        }
        let value: Value = match serde_json::from_slice(trimmed) {
            Ok(value) => value,
            Err(error) => {
                send_failure(
                    &tx,
                    0,
                    Failure::invalid(format!("invalid v2 request frame: {error}")),
                );
                continue;
            }
        };
        let Some(id) = value.get("id").and_then(Value::as_u64) else {
            log("v2 request without a numeric id; closing the connection");
            break;
        };
        if let Some(version) = value.get("protocolVersion")
            && version.as_u64() != Some(u64::from(WSLEXEC_PROTOCOL_VERSION_V2))
        {
            send_protocol(
                &tx,
                id,
                &format!(
                    "protocolVersion {} is not v2 (expected {WSLEXEC_PROTOCOL_VERSION_V2})",
                    version
                ),
            );
            break;
        }
        let envelope: crate::protocol::V2RequestEnvelope = match serde_json::from_value(value) {
            Ok(envelope) => envelope,
            Err(error) => {
                send_failure(
                    &tx,
                    id,
                    Failure::invalid(format!("invalid v2 request: {error}")),
                );
                continue;
            }
        };
        if !handle_request(
            &shared,
            connection,
            &tx,
            id,
            envelope.request,
            &mut attached,
        ) {
            break;
        }
    }
    detach_connection(&shared, connection);
    drop(tx);
    let _ = writer.join();
}

fn detach_connection(shared: &Shared, connection: u64) {
    let mut router = lock(&shared.router);
    if router
        .current
        .as_ref()
        .is_some_and(|current| current.connection == connection)
    {
        // Fence first, then leave the claims orphaned with their deadlines
        // running: re-adoption inside the R4 lease window is still allowed.
        orphan_connection(shared, connection);
        router.current = None;
        router.cursors.clear();
        router.adopted.clear();
    }
}

fn trim_ascii(mut bytes: &[u8]) -> &[u8] {
    while let Some((first, rest)) = bytes.split_first() {
        if first.is_ascii_whitespace() {
            bytes = rest;
        } else {
            break;
        }
    }
    while let Some((last, rest)) = bytes.split_last() {
        if last.is_ascii_whitespace() {
            bytes = rest;
        } else {
            break;
        }
    }
    bytes
}

/// Returns false when the connection must close (protocol violation).
fn handle_request(
    shared: &Arc<Shared>,
    connection: u64,
    tx: &Sender<WriterMessage>,
    id: u64,
    request: V2RequestBody,
    attached: &mut bool,
) -> bool {
    if !*attached && !matches!(request, V2RequestBody::Attach(_)) {
        // A v1 client speaks the v1 request vocabulary without an attach; the
        // v2 daemon refuses the mating explicitly instead of fencing it.
        send_protocol(
            tx,
            id,
            "attach is required before v2 control frames; v1 clients must use --serve-v1",
        );
        return false;
    }
    match request {
        V2RequestBody::Attach(fields) => {
            if fields.protocol_version != WSLEXEC_PROTOCOL_VERSION_V2 {
                send_protocol(
                    tx,
                    id,
                    &format!(
                        "attach protocolVersion {} refused; this daemon speaks v2 only",
                        fields.protocol_version
                    ),
                );
                return false;
            }
            let mut router = lock(&shared.router);
            if let Some(current) = &router.current
                && fields.epoch < current.epoch
            {
                send_fenced(tx, id, &router);
                drop(router);
                return true;
            }
            if let Some(previous) = &router.current {
                orphan_connection(shared, previous.connection);
            }
            router.current = Some(Attachment {
                connection,
                epoch: fields.epoch,
                incarnation: fields.incarnation,
                tx: tx.clone(),
            });
            router.cursors.clear();
            router.adopted.clear();
            let inventory = build_inventory(shared);
            let response = Response::ok(
                id,
                Some(json!({
                    "executorInstanceId": shared.executor_instance_id,
                    "inventory": inventory,
                })),
            );
            send_response(tx, &response);
            *attached = true;
            drop(router);
            true
        }
        V2RequestBody::Spawn(fields) => {
            let mut router = lock(&shared.router);
            if !router.is_current(connection) {
                send_fenced(tx, id, &router);
                drop(router);
                return true;
            }
            let Some(current) = router.current_tx() else {
                send_fenced(tx, id, &router);
                drop(router);
                return true;
            };
            match handle_spawn(shared, connection, id, fields, &current) {
                Ok(execution_id) => {
                    router.adopted.insert(execution_id);
                }
                Err(failure) => send_failure(tx, id, failure),
            }
            drop(router);
            true
        }
        V2RequestBody::Input(fields) => {
            let router = lock(&shared.router);
            if !router.is_current(connection) {
                send_fenced(tx, id, &router);
                drop(router);
                return true;
            }
            match handle_input(shared, &fields) {
                Ok(()) => send_response(tx, &Response::ack(id)),
                Err(failure) => send_failure(tx, id, failure),
            }
            drop(router);
            true
        }
        V2RequestBody::Resize(fields) => {
            let router = lock(&shared.router);
            if !router.is_current(connection) {
                send_fenced(tx, id, &router);
                drop(router);
                return true;
            }
            match handle_resize(shared, &fields) {
                Ok(()) => send_response(tx, &Response::ack(id)),
                Err(failure) => send_failure(tx, id, failure),
            }
            drop(router);
            true
        }
        V2RequestBody::Close(fields) => {
            let router = lock(&shared.router);
            if !router.is_current(connection) {
                send_fenced(tx, id, &router);
                drop(router);
                return true;
            }
            match handle_close(shared, &fields) {
                Ok(()) => send_response(tx, &Response::ack(id)),
                Err(failure) => send_failure(tx, id, failure),
            }
            drop(router);
            true
        }
        V2RequestBody::OutputAck(fields) => {
            handle_output_ack(shared, connection, tx, id, &fields);
            true
        }
        V2RequestBody::Readopt(fields) => {
            handle_readopt(shared, connection, tx, id, &fields);
            true
        }
        V2RequestBody::CollectFinal(fields) => {
            handle_collect_final(shared, connection, tx, id, &fields);
            true
        }
        V2RequestBody::Renew => {
            let router = lock(&shared.router);
            if !router.is_current(connection) {
                send_fenced(tx, id, &router);
                drop(router);
                return true;
            }
            // R4 lease parity: renewal extends every live execution claimed by
            // this attachment. Expiry retires orphans through the normal
            // custody path; renew only helps while the attachment is live.
            renew_leases(shared, connection);
            send_response(tx, &Response::ack(id));
            drop(router);
            true
        }
        V2RequestBody::Shutdown => {
            if !require_current(shared, connection, tx, id) {
                return true;
            }
            send_response(tx, &Response::ack(id));
            shared.exit_requested.store(true, Ordering::Release);
            false
        }
    }
}

fn require_current(shared: &Shared, connection: u64, tx: &Sender<WriterMessage>, id: u64) -> bool {
    let router = lock(&shared.router);
    if router.is_current(connection) {
        true
    } else {
        send_fenced(tx, id, &router);
        drop(router);
        false
    }
}

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

fn build_inventory(shared: &Shared) -> Value {
    let mut items = Vec::new();
    let executions: Vec<Arc<Execution>> = {
        let registry = lock(&shared.registry);
        registry.by_id.values().cloned().collect()
    };
    for execution in &executions {
        let (state, from, to) = {
            let state = lock(&execution.state);
            let (from, to) = lock(&execution.retention).range();
            (state_of(&state), from, to)
        };
        let mut item = json!({
            "executionId": execution.id,
            "state": state,
            "pid": execution.pid,
            "streamGenerationId": lock(&execution.state).stream_generation_id.clone(),
            "retainedFrom": from,
            "retainedTo": to,
        });
        append_terminal_fields(&mut item, &lock(&execution.state));
        items.push(item);
    }
    let finals: Vec<Arc<FinalRecord>> = {
        let finals = lock(&shared.finals);
        finals.values().cloned().collect()
    };
    for record in &finals {
        let (from, to) = lock(&record.retained).range();
        let state = if record.unresolved.is_some() {
            "unresolved"
        } else {
            "retired"
        };
        let mut item = json!({
            "executionId": record.execution_id,
            "state": state,
            "pid": record.pid,
            "streamGenerationId": lock(&record.stream_generation_id).clone(),
            "retainedFrom": from,
            "retainedTo": to,
        });
        if let Some(exit) = record.exit {
            if let Some(code) = exit.exit_code {
                item["exitCode"] = json!(code);
            }
            if let Some(signal) = exit.signal {
                item["signal"] = json!(signal);
            }
        }
        if record.proof.is_some() {
            item["retired"] = json!(true);
        }
        items.push(item);
    }
    items.sort_by(|left, right| {
        let left = left
            .get("executionId")
            .and_then(Value::as_str)
            .unwrap_or("");
        let right = right
            .get("executionId")
            .and_then(Value::as_str)
            .unwrap_or("");
        left.cmp(right)
    });
    Value::Array(items)
}

fn state_of(state: &ExecState) -> &'static str {
    if state.proof.is_some() {
        "retired"
    } else if state.unresolved.is_some() {
        "unresolved"
    } else if state.exited.is_some() {
        "exited"
    } else {
        "running"
    }
}

fn append_terminal_fields(item: &mut Value, state: &ExecState) {
    if let Some(exit) = state.exited {
        if let Some(code) = exit.exit_code {
            item["exitCode"] = json!(code);
        }
        if let Some(signal) = exit.signal {
            item["signal"] = json!(signal);
        }
    }
    if state.proof.is_some() {
        item["retired"] = json!(true);
    }
}

// ---------------------------------------------------------------------------
// Request handlers (spawn/input/resize/close mirror W2)
// ---------------------------------------------------------------------------

fn handle_spawn(
    shared: &Arc<Shared>,
    connection: u64,
    id: u64,
    fields: SpawnFields,
    responder: &Sender<WriterMessage>,
) -> Result<String, Failure> {
    if fields.command.is_empty() {
        return Err(Failure::invalid("command must not be empty"));
    }
    if fields.cwd.is_empty() {
        return Err(Failure::invalid("cwd must not be empty"));
    }
    let cols = u16::try_from(fields.cols)
        .map_err(|_| Failure::invalid("cols must fit in an unsigned 16-bit terminal dimension"))?;
    let rows = u16::try_from(fields.rows)
        .map_err(|_| Failure::invalid("rows must fit in an unsigned 16-bit terminal dimension"))?;
    let execution_id = match fields.execution_id {
        Some(existing) => {
            if existing.is_empty() {
                return Err(Failure::invalid("executionId must not be empty"));
            }
            if existing.len() > 256 {
                return Err(Failure::invalid(
                    "executionId must be at most 256 characters",
                ));
            }
            existing
        }
        None => crate::protocol::mint_uuid()
            .map_err(|error| Failure::internal(format!("cannot mint execution id: {error}")))?,
    };

    let pty = pty::open_pty()
        .map_err(|error| Failure::internal(format!("cannot open a pty: {error}")))?;
    let master = Arc::new(OwnedFd::from(pty.master));
    let (wake_read, wake_write) = make_pipe()
        .map_err(|error| Failure::internal(format!("cannot create pty wake pipe: {error}")))?;
    let stream_generation_id = crate::protocol::mint_uuid()
        .map_err(|error| Failure::internal(format!("cannot mint stream generation: {error}")))?;

    let mut registry = lock(&shared.registry);
    if registry.by_id.contains_key(&execution_id) {
        return Err(Failure::invalid(format!(
            "execution \"{execution_id}\" already exists"
        )));
    }
    if lock(&shared.finals).contains_key(&execution_id) {
        return Err(Failure::invalid(format!(
            "execution \"{execution_id}\" is still awaiting final collection"
        )));
    }
    let params = pty::SpawnParams {
        command: &fields.command,
        argv: &fields.argv,
        cwd: &fields.cwd,
        env: &fields.env,
        cols,
        rows,
    };
    let child = pty::spawn_child(master.as_raw_fd(), pty.number, &params)
        .map_err(|error| spawn_failure(&error))?;
    let pid = match i32::try_from(child.id()) {
        Ok(pid) => pid,
        Err(_) => {
            abort_child(child);
            return Err(Failure::internal("spawned pid does not fit in i32"));
        }
    };
    let Some(stat) = process::read_stat(pid) else {
        abort_child(child);
        return Err(Failure::internal(
            "spawned child vanished before attribution",
        ));
    };
    let Some(tracked) = TrackedProcess::open(pid, stat.start_time) else {
        abort_child(child);
        return Err(Failure::internal("cannot pin the spawned child process"));
    };

    let execution = Arc::new(Execution {
        id: execution_id.clone(),
        pid,
        pgid: pid,
        pty_number: pty.number,
        daemon_pid: shared.daemon_pid,
        spawn_start: stat.start_time,
        master,
        wake_write: Arc::new(wake_write),
        state: Mutex::new(ExecState {
            stream_generation_id,
            started: false,
            pty_open: true,
            draining: false,
            io_queue: VecDeque::new(),
            input_bytes: 0,
            descendants: BTreeMap::from([(pid, tracked)]),
            attributed: BTreeSet::from([pid]),
            exited: None,
            exited_sent: false,
            force_queued: false,
            retired: false,
            proof: None,
            unresolved: None,
        }),
        retention: Mutex::new(RetainedOutput::new()),
        lease: Mutex::new(Lease {
            owner: Some(connection),
            deadline: Instant::now() + shared.lease_validity,
        }),
        start_signal: Condvar::new(),
        retirement: Mutex::new(()),
    });
    registry
        .by_id
        .insert(execution_id.clone(), Arc::clone(&execution));
    registry.by_pid.insert(pid, Arc::clone(&execution));

    let reader = thread::Builder::new()
        .name("wslexec-v2-pty".to_string())
        .spawn({
            let shared = Arc::clone(shared);
            let execution = Arc::clone(&execution);
            move || io_loop(shared, execution, wake_read)
        });
    if let Err(error) = reader {
        registry.by_id.remove(&execution_id);
        registry.by_pid.remove(&pid);
        drop(registry);
        abort_child(child);
        return Err(Failure::internal(format!(
            "cannot start the pty reader: {error}"
        )));
    }

    let stream_generation_id = lock(&execution.state).stream_generation_id.clone();
    let response = Response::ok(
        id,
        Some(json!({
            "executionId": execution_id,
            "pid": pid,
            // Additive over the v1 spawn result: the v2 client seeds its
            // continuity identity here so a later readopt compares the real
            // generation instead of a placeholder.
            "streamGenerationId": stream_generation_id,
        })),
    );
    // The caller holds the routing lock, so the spawn acknowledgement is
    // ordered before any output event of this execution.
    send_response(responder, &response);
    {
        let mut state = lock(&execution.state);
        state.started = true;
    }
    execution.start_signal.notify_all();
    drop(registry);
    drop(child);
    Ok(execution_id)
}

fn spawn_failure(error: &io::Error) -> Failure {
    match error.kind() {
        io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied | io::ErrorKind::InvalidInput => {
            Failure::invalid(format!("cannot spawn: {error}"))
        }
        _ => Failure::internal(format!("cannot spawn: {error}")),
    }
}

fn abort_child(mut child: std::process::Child) {
    let _ = child.kill();
    let _ = child.wait();
}

fn lookup(shared: &Shared, execution_id: &str) -> Option<Arc<Execution>> {
    lock(&shared.registry).by_id.get(execution_id).cloned()
}

fn handle_input(shared: &Shared, fields: &InputFields) -> Result<(), Failure> {
    let execution = lookup(shared, &fields.execution_id)
        .ok_or_else(|| Failure::no_execution(&fields.execution_id))?;
    let data = base64::engine::general_purpose::STANDARD
        .decode(&fields.data_base64)
        .map_err(|error| Failure::invalid(format!("invalid base64: {error}")))?;
    if data.is_empty() {
        return Ok(());
    }
    {
        let mut state = lock(&execution.state);
        if !state.pty_open || state.retired {
            return Ok(());
        }
        if state.input_bytes.saturating_add(data.len()) > INPUT_QUEUE_LIMIT {
            return Err(Failure::internal("terminal input queue is full"));
        }
        state.input_bytes = state.input_bytes.saturating_add(data.len());
        state.io_queue.push_back(IoCommand::Input(data));
    }
    wake(&execution);
    Ok(())
}

fn handle_resize(shared: &Shared, fields: &ResizeFields) -> Result<(), Failure> {
    let execution = lookup(shared, &fields.execution_id)
        .ok_or_else(|| Failure::no_execution(&fields.execution_id))?;
    let cols = u16::try_from(fields.cols)
        .map_err(|_| Failure::invalid("cols must fit in an unsigned 16-bit terminal dimension"))?;
    let rows = u16::try_from(fields.rows)
        .map_err(|_| Failure::invalid("rows must fit in an unsigned 16-bit terminal dimension"))?;
    {
        let state = lock(&execution.state);
        if !state.pty_open || state.retired {
            return Ok(());
        }
    }
    match pty::set_winsize(execution.master.as_raw_fd(), cols, rows) {
        Ok(()) => Ok(()),
        Err(error) => {
            let state = lock(&execution.state);
            if !state.pty_open || state.retired {
                Ok(())
            } else {
                Err(Failure::internal(format!("cannot resize the pty: {error}")))
            }
        }
    }
}

fn handle_close(shared: &Shared, fields: &CloseFields) -> Result<(), Failure> {
    let execution = lookup(shared, &fields.execution_id)
        .ok_or_else(|| Failure::no_execution(&fields.execution_id))?;
    let job = match fields.mode.as_str() {
        "polite" => RetireJob::Polite(execution.id.clone()),
        "force" => RetireJob::Force {
            execution_id: execution.id.clone(),
            lease_fenced: false,
        },
        other => {
            return Err(Failure::invalid(format!(
                "close mode must be \"polite\" or \"force\", got \"{other}\""
            )));
        }
    };
    shared
        .retire_tx
        .send(job)
        .map_err(|_| Failure::internal("retirement worker is unavailable"))
}

fn wake(execution: &Execution) {
    let byte = 1u8;
    let fd = execution.wake_write.as_raw_fd();
    unsafe {
        libc::write(fd, (&byte as *const u8).cast(), 1);
    }
}

fn mark_pty_closed(execution: &Execution) {
    let mut state = lock(&execution.state);
    state.pty_open = false;
    state.io_queue.clear();
    state.input_bytes = 0;
}

fn stop_io(execution: &Execution) {
    let mut state = lock(&execution.state);
    state.pty_open = false;
    state.io_queue.clear();
    state.input_bytes = 0;
    state.io_queue.push_back(IoCommand::Stop);
    drop(state);
    wake(execution);
}

// ---------------------------------------------------------------------------
// Acknowledgement, readoption, final collection
// ---------------------------------------------------------------------------

fn handle_output_ack(
    shared: &Shared,
    connection: u64,
    tx: &Sender<WriterMessage>,
    id: u64,
    fields: &OutputAckFields,
) {
    let router = lock(&shared.router);
    if !router.is_current(connection) {
        send_fenced(tx, id, &router);
        drop(router);
        return;
    }
    // Acknowledgements are loss-tolerant control flow: stale executions and
    // duplicate/lower high-waters are expected noise and never errors.
    if let Some(execution) = lookup(shared, &fields.execution_id) {
        let released = lock(&execution.retention).acknowledge(fields.high_water);
        drop(router);
        shared.retention.release(&fields.execution_id, released);
    } else if let Some(record) = {
        let finals = lock(&shared.finals);
        finals.get(&fields.execution_id).cloned()
    } {
        let released = lock(&record.retained).acknowledge(fields.high_water);
        shared.retention.release(&fields.execution_id, released);
        let complete = lock(&record.retained).is_empty();
        drop(router);
        if complete {
            release_final(shared, &fields.execution_id, &record);
        }
    } else {
        drop(router);
    }
    send_response(tx, &Response::ack(id));
}

fn handle_readopt(
    shared: &Shared,
    connection: u64,
    tx: &Sender<WriterMessage>,
    id: u64,
    fields: &ReadoptFields,
) {
    let mut router = lock(&shared.router);
    if !router.is_current(connection) {
        send_fenced(tx, id, &router);
        drop(router);
        return;
    }
    let Some(execution) = lookup(shared, &fields.execution_id) else {
        if let Some(record) = {
            let finals = lock(&shared.finals);
            finals.get(&fields.execution_id).cloned()
        } {
            readopt_final(shared, &mut router, tx, id, fields, &record);
        } else {
            drop(router);
            send_failure(tx, id, Failure::no_execution(&fields.execution_id));
        }
        return;
    };

    let (from, to, generation) = {
        let state = lock(&execution.state);
        let (from, to) = lock(&execution.retention).range();
        (from, to, state.stream_generation_id.clone())
    };
    // Claim before minting/replaying: a readopt that starts inside the lease
    // window must extend the deadline before a large replay could cross it, and
    // a claim that races a committed retirement is refused rather than
    // attaching a dead pty.
    if !claim_execution(shared, &execution, connection) {
        drop(router);
        send_failure(tx, id, Failure::no_execution(&fields.execution_id));
        return;
    }
    let preserved = from <= fields.high_water && generation == fields.stream_generation_id;
    let response_generation = if preserved {
        generation
    } else {
        let fresh = match crate::protocol::mint_uuid() {
            Ok(id) => id,
            Err(error) => {
                drop(router);
                send_failure(
                    tx,
                    id,
                    Failure::internal(format!("cannot mint a stream generation: {error}")),
                );
                return;
            }
        };
        lock(&execution.state).stream_generation_id = fresh.clone();
        fresh
    };
    let replay_from = fields.high_water.max(from);
    let response = Response::ok(
        id,
        Some(json!({
            "executionId": execution.id,
            "verdict": if preserved { "preserved" } else { "replaced" },
            "streamGenerationId": response_generation,
            "retainedFrom": from,
            "retainedTo": to,
        })),
    );
    send_response(tx, &response);
    replay_retained(
        shared,
        &mut router,
        tx,
        &execution.id,
        &execution.retention,
        replay_from,
        to,
    );
    router.adopted.insert(execution.id.clone());
    router.cursors.insert(execution.id.clone(), to);
    drop(router);
}

fn readopt_final(
    shared: &Shared,
    router: &mut Router,
    tx: &Sender<WriterMessage>,
    id: u64,
    fields: &ReadoptFields,
    record: &Arc<FinalRecord>,
) {
    let (from, to, generation) = {
        let (from, to) = lock(&record.retained).range();
        (from, to, lock(&record.stream_generation_id).clone())
    };
    let preserved = from <= fields.high_water && generation == fields.stream_generation_id;
    let response_generation = if preserved {
        generation
    } else {
        let fresh = match crate::protocol::mint_uuid() {
            Ok(id) => id,
            Err(error) => {
                send_failure(
                    tx,
                    id,
                    Failure::internal(format!("cannot mint a stream generation: {error}")),
                );
                return;
            }
        };
        *lock(&record.stream_generation_id) = fresh.clone();
        fresh
    };
    let replay_from = fields.high_water.max(from);
    let response = Response::ok(
        id,
        Some(json!({
            "executionId": record.execution_id,
            "verdict": if preserved { "preserved" } else { "replaced" },
            "streamGenerationId": response_generation,
            "retainedFrom": from,
            "retainedTo": to,
        })),
    );
    send_response(tx, &response);
    replay_retained(
        shared,
        router,
        tx,
        &record.execution_id,
        &record.retained,
        replay_from,
        to,
    );
    router.cursors.insert(record.execution_id.clone(), to);
}

fn replay_retained(
    _shared: &Shared,
    _router: &mut Router,
    tx: &Sender<WriterMessage>,
    execution_id: &str,
    retained: &Mutex<RetainedOutput>,
    replay_from: u64,
    to: u64,
) {
    // The caller holds the routing lock, so no live output event for this
    // execution can interleave between the response and the replay tail.
    if replay_from >= to {
        return;
    }
    let chunks = lock(retained).chunks_from(replay_from);
    for (from, chunk_to, bytes) in chunks {
        let event = Event::OutputV2 {
            execution_id: execution_id.to_string(),
            data_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
            from,
            to: chunk_to,
        };
        if let Ok(line) = serde_json::to_string(&event) {
            let _ = tx.send(WriterMessage::Line(line));
        }
    }
}

fn handle_collect_final(
    shared: &Shared,
    connection: u64,
    tx: &Sender<WriterMessage>,
    id: u64,
    fields: &CollectFinalFields,
) {
    let mut router = lock(&shared.router);
    if !router.is_current(connection) {
        send_fenced(tx, id, &router);
        drop(router);
        return;
    }
    let Some(record) = ({
        let finals = lock(&shared.finals);
        finals.get(&fields.execution_id).cloned()
    }) else {
        drop(router);
        send_failure(
            tx,
            id,
            Failure::invalid(format!(
                "execution \"{}\" has no collectable final record",
                fields.execution_id
            )),
        );
        return;
    };
    let (from, to) = lock(&record.retained).range();
    let cursor = router
        .cursors
        .get(&record.execution_id)
        .copied()
        .unwrap_or(from);
    let replay_from = cursor.clamp(from, to);
    if replay_from < to {
        replay_retained(
            shared,
            &mut router,
            tx,
            &record.execution_id,
            &record.retained,
            replay_from,
            to,
        );
    }
    router.cursors.insert(record.execution_id.clone(), to);
    // Emit the terminal state after the collectable tail. These notifications
    // are idempotent state echoes of the inventory; duplicate output bytes are
    // never emitted because replay starts at the connection cursor.
    if let Some(exit) = record.exit {
        send_event(
            tx,
            &Event::Exited {
                execution_id: record.execution_id.clone(),
                exit_code: exit.exit_code,
                signal: exit.signal,
            },
        );
    }
    if let Some(proof) = record.proof {
        send_event(
            tx,
            &Event::Retired {
                execution_id: record.execution_id.clone(),
                proof,
            },
        );
    } else if let Some(detail) = &record.unresolved {
        send_event(
            tx,
            &Event::RetirementUnresolved {
                execution_id: record.execution_id.clone(),
                detail: detail.clone(),
            },
        );
    }
    send_response(tx, &Response::ack(id));
    drop(router);
}

fn send_event(tx: &Sender<WriterMessage>, event: &Event) {
    if let Ok(line) = serde_json::to_string(event) {
        let _ = tx.send(WriterMessage::Line(line));
    }
}

fn release_final(shared: &Shared, execution_id: &str, record: &Arc<FinalRecord>) {
    let mut finals = lock(&shared.finals);
    if finals
        .get(execution_id)
        .is_some_and(|current| Arc::ptr_eq(current, record))
    {
        finals.remove(execution_id);
    }
    drop(finals);
    shared.retention.forget(execution_id);
}

// ---------------------------------------------------------------------------
// IO, reaping, attribution, retirement
// ---------------------------------------------------------------------------

fn io_loop(shared: Arc<Shared>, execution: Arc<Execution>, wake_read: OwnedFd) {
    {
        let mut state = lock(&execution.state);
        while !state.started && !state.retired {
            state = match execution.start_signal.wait(state) {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
        }
    }

    let master_fd = execution.master.as_raw_fd();
    let wake_fd = wake_read.as_raw_fd();
    let mut buffer = [0u8; 8192];
    let mut pending_input: VecDeque<u8> = VecDeque::new();
    let mut read_closed = false;
    let mut write_closed = false;

    loop {
        let (stop, _draining) = {
            let mut state = lock(&execution.state);
            let mut stop = false;
            while let Some(command) = state.io_queue.pop_front() {
                match command {
                    IoCommand::Input(bytes) => {
                        state.input_bytes = state.input_bytes.saturating_sub(bytes.len());
                        pending_input.extend(bytes);
                    }
                    IoCommand::Stop => stop = true,
                }
            }
            if !state.pty_open {
                stop = true;
            }
            (stop, state.draining)
        };
        if stop {
            break;
        }

        while !pending_input.is_empty() && !write_closed {
            let (slice, _) = pending_input.as_slices();
            if slice.is_empty() {
                break;
            }
            let written = unsafe { libc::write(master_fd, slice.as_ptr().cast(), slice.len()) };
            if written > 0 {
                pending_input.drain(..written as usize);
                continue;
            }
            if written == 0 {
                write_closed = true;
                break;
            }
            match io::Error::last_os_error().raw_os_error() {
                Some(libc::EINTR) => continue,
                Some(libc::EAGAIN) => break,
                _ => {
                    pending_input.clear();
                    write_closed = true;
                }
            }
        }
        if read_closed {
            break;
        }

        let mut poll_fds = [
            libc::pollfd {
                fd: master_fd,
                events: libc::POLLIN
                    | if pending_input.is_empty() || write_closed {
                        0
                    } else {
                        libc::POLLOUT
                    },
                revents: 0,
            },
            libc::pollfd {
                fd: wake_fd,
                events: libc::POLLIN,
                revents: 0,
            },
        ];
        let ready = unsafe { libc::poll(poll_fds.as_mut_ptr(), 2, -1) };
        if ready < 0 {
            if io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            break;
        }
        if poll_fds[1].revents & libc::POLLIN != 0 {
            let mut drain = [0u8; 64];
            loop {
                let read = unsafe { libc::read(wake_fd, drain.as_mut_ptr().cast(), drain.len()) };
                if read <= 0 {
                    break;
                }
            }
        }
        let master_events = poll_fds[0].revents;
        if master_events & libc::POLLNVAL != 0 {
            break;
        }
        if master_events & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0 {
            let read = unsafe { libc::read(master_fd, buffer.as_mut_ptr().cast(), buffer.len()) };
            if read > 0 {
                let data = buffer.get(..read as usize).unwrap_or(&[]);
                if !data.is_empty() && !send_output(&shared, &execution, data) {
                    break;
                }
            } else if read == 0 {
                read_closed = true;
            } else {
                match io::Error::last_os_error().raw_os_error() {
                    Some(libc::EINTR) | Some(libc::EAGAIN) => {}
                    _ => read_closed = true,
                }
            }
        }
    }
    mark_pty_closed(&execution);
}

fn send_output(shared: &Arc<Shared>, execution: &Arc<Execution>, data: &[u8]) -> bool {
    if data.is_empty() {
        return true;
    }
    if lock(&execution.state).retired {
        return false;
    }
    if !shared.retention.reserve(&execution.id, data.len()) {
        return false;
    }
    let mut router = lock(&shared.router);
    if lock(&execution.state).retired {
        drop(router);
        shared.retention.release(&execution.id, data.len());
        return false;
    }
    let (from, to) = lock(&execution.retention).append(data);
    let event = Event::OutputV2 {
        execution_id: execution.id.clone(),
        data_base64: base64::engine::general_purpose::STANDARD.encode(data),
        from,
        to,
    };
    if router.adopted.contains(&execution.id) {
        if let Some(current) = &router.current
            && let Ok(line) = serde_json::to_string(&event)
        {
            let _ = current.tx.send(WriterMessage::Line(line));
        }
        router.cursors.insert(execution.id.clone(), to);
    }
    drop(router);
    true
}

fn reaper_loop(shared: Arc<Shared>, wake: OwnedFd) {
    let fd = wake.as_raw_fd();
    loop {
        let mut poll_fd = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        let ready = unsafe { libc::poll(&mut poll_fd, 1, 1000) };
        if ready < 0 {
            if io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            return;
        }
        if ready > 0 {
            let mut drain = [0u8; 64];
            loop {
                let read = unsafe { libc::read(fd, drain.as_mut_ptr().cast(), drain.len()) };
                if read <= 0 {
                    break;
                }
            }
        }
        reap_children(&shared);
        scan_descendants(&shared);
    }
}

fn reap_children(shared: &Shared) {
    let _reap = lock(&shared.reap_lock);
    {
        let registry = lock(&shared.registry);
        loop {
            let mut status: libc::c_int = 0;
            let pid = unsafe { libc::waitpid(-1, &mut status, libc::WNOHANG) };
            if pid <= 0 {
                break;
            }
            let Some(record) = decode_wait_status(status) else {
                continue;
            };
            lock(&shared.statuses).insert(pid, record);
            lock(&shared.escaped).remove(&pid);
            for execution in registry.by_id.values() {
                lock(&execution.state).descendants.remove(&pid);
            }
            let Some(execution) = registry.by_pid.get(&pid).cloned() else {
                continue;
            };
            let newly_exited = {
                let mut state = lock(&execution.state);
                if state.exited.is_none() {
                    state.exited = Some(record);
                    true
                } else {
                    false
                }
            };
            if newly_exited {
                // The exit event is not emitted here: the pty may still hold
                // unread kernel-buffer output, and the host refuses output
                // after `exited`. The forced-retirement worker drains the pty
                // first and then emits exit/retirement in that order.
                schedule_force(shared, &execution, false);
            }
        }
    }
}

fn decode_wait_status(status: libc::c_int) -> Option<ExitRecord> {
    if libc::WIFEXITED(status) {
        Some(ExitRecord {
            exit_code: Some(libc::WEXITSTATUS(status)),
            signal: None,
        })
    } else if libc::WIFSIGNALED(status) {
        Some(ExitRecord {
            exit_code: None,
            signal: Some(libc::WTERMSIG(status)),
        })
    } else {
        None
    }
}

fn emit_exited(shared: &Shared, execution: &Execution, record: ExitRecord) {
    let event = Event::Exited {
        execution_id: execution.id.clone(),
        exit_code: record.exit_code,
        signal: record.signal,
    };
    route_event(shared, &execution.id, &event);
}

fn route_event(shared: &Shared, execution_id: &str, event: &Event) {
    let router = lock(&shared.router);
    if !router.adopted.contains(execution_id) {
        return;
    }
    let Some(current) = &router.current else {
        return;
    };
    if let Ok(line) = serde_json::to_string(event) {
        let _ = current.tx.send(WriterMessage::Line(line));
    }
}

fn schedule_force(shared: &Shared, execution: &Execution, lease_fenced: bool) {
    {
        let mut state = lock(&execution.state);
        if state.retired || state.force_queued {
            return;
        }
        state.force_queued = true;
    }
    if shared
        .retire_tx
        .send(RetireJob::Force {
            execution_id: execution.id.clone(),
            lease_fenced,
        })
        .is_err()
    {
        log("retirement worker is unavailable");
    }
}

/// A retirement decision that lost its race against a re-adoption claim stays
/// queued until the next genuinely expired observation.
fn clear_force_queued(execution: &Execution) {
    let mut state = lock(&execution.state);
    if !state.retired {
        state.force_queued = false;
    }
}

/// The in-distro test suite needs a deterministic window between a lease
/// expiry observation and the forced retirement that follows it, so it can
/// prove a re-adoption claim wins. Production never sets this.
fn force_retire_delay() -> Option<Duration> {
    std::env::var("PORACODE_WSLEXEC_FORCE_DELAY_MS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .map(Duration::from_millis)
}

fn retire_loop(shared: Arc<Shared>, jobs: Receiver<RetireJob>) {
    while let Ok(job) = jobs.recv() {
        match job {
            RetireJob::Polite(execution_id) => {
                let Some(execution) = lookup(&shared, &execution_id) else {
                    continue;
                };
                if lock(&execution.state).retired {
                    continue;
                }
                let _ = process::signal_group(execution.pgid, execution.spawn_start, libc::SIGHUP);
                thread::sleep(POLITE_TERM_DELAY);
                if lock(&execution.state).retired {
                    continue;
                }
                let _ = process::signal_group(execution.pgid, execution.spawn_start, libc::SIGTERM);
            }
            RetireJob::Force {
                execution_id,
                lease_fenced,
            } => {
                let Some(execution) = lookup(&shared, &execution_id) else {
                    continue;
                };
                if lease_fenced && let Some(delay) = force_retire_delay() {
                    thread::sleep(delay);
                }
                match force_retire(&shared, &execution, lease_fenced) {
                    ForceOutcome::Retired => finish_execution(&shared, &execution),
                    ForceOutcome::Reclaimed => clear_force_queued(&execution),
                    ForceOutcome::AlreadyRetired => {}
                }
            }
        }
    }
}

/// Move a finished execution out of the live registry. When it still holds
/// unacknowledged output, keep a final record so the host can collect the tail
/// and release it with an acknowledgement (R5 decision 7). Fully acknowledged
/// output has nothing left to preserve.
fn finish_execution(shared: &Arc<Shared>, execution: &Arc<Execution>) {
    let router = lock(&shared.router);
    let (retained, exit, proof, unresolved) = {
        let mut state = lock(&execution.state);
        // Terminal for pty readers even when retirement could not be proven:
        // an unresolved execution is removed from custody exactly like W2, so
        // no late output may append into a detached retention window.
        state.retired = true;
        let retained = std::mem::take(&mut *lock(&execution.retention));
        (
            retained,
            state.exited,
            state.proof,
            state.unresolved.clone(),
        )
    };
    shared.retention.close_execution(&execution.id);
    stop_io(execution);
    let mut registry = lock(&shared.registry);
    if registry
        .by_id
        .get(&execution.id)
        .is_some_and(|current| Arc::ptr_eq(current, execution))
    {
        registry.by_id.remove(&execution.id);
    }
    if registry
        .by_pid
        .get(&execution.pid)
        .is_some_and(|current| Arc::ptr_eq(current, execution))
    {
        registry.by_pid.remove(&execution.pid);
    }
    drop(registry);
    let (from, to) = retained.range();
    if to > from && !shared.exit_requested.load(Ordering::Acquire) {
        lock(&shared.finals).insert(
            execution.id.clone(),
            Arc::new(FinalRecord {
                execution_id: execution.id.clone(),
                pid: execution.pid,
                stream_generation_id: Mutex::new(
                    lock(&execution.state).stream_generation_id.clone(),
                ),
                retained: Mutex::new(retained),
                exit,
                proof,
                unresolved,
            }),
        );
    } else {
        let held = retained.len();
        shared.retention.forget(&execution.id);
        shared.retention.release(&execution.id, held);
    }
    drop(router);
}

fn force_retire(shared: &Shared, execution: &Arc<Execution>, lease_fenced: bool) -> ForceOutcome {
    let emission = {
        let retiring = lock(&execution.retirement);
        {
            let state = lock(&execution.state);
            if state.retired {
                return ForceOutcome::AlreadyRetired;
            }
        }
        if lease_fenced {
            // Re-validate the decision at the moment of retirement: a readopt
            // claim may have landed after the lease loop observed expiry. A
            // natural exit (`exited` set) is always terminal regardless of a
            // renewed lease.
            let lease = lock(&execution.lease);
            let exited = lock(&execution.state).exited.is_some();
            if !exited && lease.owner.is_some() && lease.deadline > Instant::now() {
                return ForceOutcome::Reclaimed;
            }
        }

        let deadline = Instant::now() + RETIRE_TIMEOUT;
        let mut empty_since: Option<Instant> = None;

        let emission = loop {
            reap_children(shared);
            scan_descendants(shared);
            kill_execution_descendants(execution);
            kill_shared_owned(shared, execution);
            reap_children(shared);
            scan_descendants(shared);

            let (mut survivors, mut denied) = surviving(shared, execution);
            if survivors.is_empty() && denied.is_empty() {
                if empty_since.is_none() {
                    empty_since = Some(Instant::now());
                }
            } else {
                empty_since = None;
            }

            if let Some(since) = empty_since
                && since.elapsed() >= EMPTY_VERIFY_WINDOW
            {
                reap_children(shared);
                scan_descendants(shared);
                release_shared_candidates(shared, execution);
                reap_children(shared);
                scan_descendants(shared);
                let (alive, refused) = surviving(shared, execution);
                if alive.is_empty() && refused.is_empty() {
                    // Final kernel-buffer drain before the exit event: the
                    // host refuses output that arrives after `exited`, so all
                    // remaining pty bytes must be delivered first.
                    begin_drain(shared, execution);
                    wait_for_drain(execution, DRAIN_TIMEOUT);
                    stop_io(execution);
                    let proof = RetirementProof {
                        reaped_count: count_reaped(shared, execution),
                        empty_since_ms: u64::try_from(since.elapsed().as_millis())
                            .unwrap_or(u64::MAX),
                    };
                    let exit = {
                        let mut state = lock(&execution.state);
                        if state.retired {
                            return ForceOutcome::AlreadyRetired;
                        }
                        state.retired = true;
                        state.proof = Some(proof);
                        if state.exited_sent {
                            None
                        } else {
                            state.exited_sent = true;
                            state.exited
                        }
                    };
                    break RetirementEmission::Retired { exit, proof };
                }
                survivors = alive;
                denied = refused;
                empty_since = None;
            }

            if Instant::now() >= deadline {
                let mut detail = format!(
                    "{} descendant(s) still alive after {}ms",
                    survivors.len().saturating_add(denied.len()),
                    RETIRE_TIMEOUT.as_millis()
                );
                if !survivors.is_empty() {
                    detail.push_str(&format!(" (running: {})", join_pids(&survivors)));
                }
                if !denied.is_empty() {
                    detail.push_str(&format!(" (unpinnable: {})", join_pids(&denied)));
                }
                // Bound the lagging pty tail before declaring the execution
                // terminal; once committed, `send_output` drops further bytes.
                begin_drain(shared, execution);
                wait_for_drain(execution, DRAIN_TIMEOUT);
                stop_io(execution);
                let exit = {
                    let mut state = lock(&execution.state);
                    if state.retired {
                        return ForceOutcome::AlreadyRetired;
                    }
                    state.retired = true;
                    state.unresolved = Some(detail.clone());
                    if state.exited_sent {
                        None
                    } else {
                        state.exited_sent = true;
                        state.exited
                    }
                };
                break RetirementEmission::Unresolved { exit, detail };
            }
            thread::sleep(RETIRE_POLL);
        };
        // Emission takes the router lock; readoption claims take the router
        // lock before the retirement lock, so release the decision lock first.
        drop(retiring);
        emission
    };

    match emission {
        RetirementEmission::Retired { exit, proof } => {
            if let Some(record) = exit {
                emit_exited(shared, execution, record);
            }
            let event = Event::Retired {
                execution_id: execution.id.clone(),
                proof,
            };
            route_event(shared, &execution.id, &event);
        }
        RetirementEmission::Unresolved { exit, detail } => {
            if let Some(record) = exit {
                emit_exited(shared, execution, record);
            }
            let event = Event::RetirementUnresolved {
                execution_id: execution.id.clone(),
                detail,
            };
            route_event(shared, &execution.id, &event);
        }
    }
    ForceOutcome::Retired
}

struct ExecutionView {
    execution: Arc<Execution>,
    id: String,
    pid: i32,
    pgid: i32,
    pty_number: u32,
    spawn_start: u64,
    retired: bool,
}

fn execution_views(shared: &Shared) -> Vec<ExecutionView> {
    let executions: Vec<Arc<Execution>> = {
        let registry = lock(&shared.registry);
        registry.by_id.values().cloned().collect()
    };
    executions
        .into_iter()
        .map(|execution| {
            let state = lock(&execution.state);
            ExecutionView {
                id: execution.id.clone(),
                pid: execution.pid,
                pgid: execution.pgid,
                pty_number: execution.pty_number,
                spawn_start: execution.spawn_start,
                retired: state.retired,
                execution: Arc::clone(&execution),
            }
        })
        .collect()
}

fn refresh_execution_descendants(
    view: &ExecutionView,
    table: &[process::ProcStat],
    by_pid: &HashMap<i32, process::ProcStat>,
) {
    let mut state = lock(&view.execution.state);
    if state.retired {
        return;
    }
    for _ in 0..16 {
        let mut added = false;
        for stat in table {
            if stat.pid == view.execution.daemon_pid
                || stat.pid == view.pid
                || state.descendants.contains_key(&stat.pid)
            {
                continue;
            }
            let known_parent = state.descendants.get(&stat.ppid).is_some_and(|tracked| {
                by_pid
                    .get(&stat.ppid)
                    .is_some_and(|parent| parent.start_time == tracked.start_time())
            });
            let family = in_family(by_pid, stat.pid, view.execution.daemon_pid);
            let member = known_parent
                || (family && stat.pgrp == view.pgid)
                || (family && stat.session == view.pid)
                || (stat.ppid == view.execution.daemon_pid
                    && stat.start_time >= view.spawn_start
                    && process::fd_matches_pty(stat.pid, view.pty_number));
            if !member {
                continue;
            }
            if let Some(tracked) = TrackedProcess::open(stat.pid, stat.start_time) {
                state.descendants.insert(stat.pid, tracked);
                state.attributed.insert(stat.pid);
                added = true;
            }
        }
        if !added {
            break;
        }
    }
}

fn scan_descendants(shared: &Shared) {
    // Read the processes first. A spawn holds the registry from the fork until
    // the registration, so every leader in the table is in these views. In the
    // other order a leader that starts in between looks like an orphan.
    let table = process::proc_table();
    let views = execution_views(shared);
    let by_pid: HashMap<i32, process::ProcStat> =
        table.iter().map(|stat| (stat.pid, *stat)).collect();

    for view in &views {
        refresh_execution_descendants(view, &table, &by_pid);
    }

    let mut owned: HashSet<i32> = HashSet::new();
    for view in &views {
        let state = lock(&view.execution.state);
        owned.extend(state.descendants.keys().copied());
    }
    {
        let escaped = lock(&shared.escaped);
        owned.extend(escaped.keys().copied());
    }
    let live: BTreeSet<Candidate> = views
        .iter()
        .filter(|view| !view.retired)
        .map(Candidate::of)
        .collect();

    let mut additions: Vec<(i32, EscapedProcess, BTreeSet<Candidate>)> = Vec::new();
    for stat in &table {
        if stat.pid == shared.daemon_pid
            || stat.ppid != shared.daemon_pid
            || owned.contains(&stat.pid)
        {
            continue;
        }
        let exact: BTreeSet<Candidate> = views
            .iter()
            .filter(|view| {
                !view.retired
                    && (stat.session == view.pid
                        || stat.pgrp == view.pgid
                        || process::fd_matches_pty(stat.pid, view.pty_number))
            })
            .map(Candidate::of)
            .collect();
        let candidates: BTreeSet<Candidate> = if exact.is_empty() {
            views
                .iter()
                .filter(|view| !view.retired && stat.start_time >= view.spawn_start)
                .map(Candidate::of)
                .collect()
        } else {
            exact
        };
        let Some(tracked) = TrackedProcess::open(stat.pid, stat.start_time) else {
            continue;
        };
        if candidates.is_empty() {
            let _ = tracked.signal(libc::SIGKILL);
            continue;
        }
        let attributed = candidates.clone();
        additions.push((
            stat.pid,
            EscapedProcess {
                tracked,
                candidates,
            },
            attributed,
        ));
    }

    let mut inserted: Vec<(i32, BTreeSet<Candidate>)> = Vec::new();
    {
        let mut escaped = lock(&shared.escaped);
        let mut abandoned = Vec::new();
        for (pid, entry) in escaped.iter_mut() {
            entry.candidates.retain(|id| live.contains(id));
            if entry.candidates.is_empty() {
                abandoned.push(*pid);
            }
        }
        for pid in abandoned {
            if let Some(entry) = escaped.remove(&pid) {
                let _ = entry.tracked.signal(libc::SIGKILL);
            }
        }
        for (pid, entry, attributed) in additions {
            if let std::collections::btree_map::Entry::Vacant(slot) = escaped.entry(pid) {
                slot.insert(entry);
                inserted.push((pid, attributed));
            }
        }
    }

    for (pid, attributed) in &inserted {
        for view in views
            .iter()
            .filter(|view| attributed.contains(&Candidate::of(view)))
        {
            lock(&view.execution.state).attributed.insert(*pid);
        }
    }
}

fn in_family(table: &HashMap<i32, process::ProcStat>, pid: i32, daemon_pid: i32) -> bool {
    let mut current = pid;
    for _ in 0..128 {
        if current == daemon_pid {
            return true;
        }
        let Some(stat) = table.get(&current) else {
            return false;
        };
        if stat.ppid == daemon_pid {
            return true;
        }
        if stat.ppid <= 1 || stat.ppid == current {
            return false;
        }
        current = stat.ppid;
    }
    false
}

fn kill_execution_descendants(execution: &Execution) {
    let state = lock(&execution.state);
    for tracked in state.descendants.values() {
        if tracked.pid == execution.daemon_pid {
            continue;
        }
        let _ = tracked.signal(libc::SIGKILL);
    }
}

fn shared_responsibility(entry: &EscapedProcess, execution: &Execution) -> bool {
    entry.candidates.is_empty()
        || (entry.candidates.len() == 1
            && entry.candidates.iter().next().is_some_and(|candidate| {
                candidate.execution_id == execution.id && candidate.leader_pid == execution.pid
            }))
}

fn kill_shared_owned(shared: &Shared, execution: &Execution) {
    let escaped = lock(&shared.escaped);
    for entry in escaped.values() {
        if shared_responsibility(entry, execution) {
            let _ = entry.tracked.signal(libc::SIGKILL);
        }
    }
}

fn release_shared_candidates(shared: &Shared, execution: &Execution) {
    let candidate = Candidate {
        execution_id: execution.id.clone(),
        leader_pid: execution.pid,
    };
    let mut escaped = lock(&shared.escaped);
    for entry in escaped.values_mut() {
        entry.candidates.remove(&candidate);
    }
}

fn surviving(shared: &Shared, execution: &Execution) -> (Vec<i32>, Vec<i32>) {
    let mut alive = Vec::new();
    let mut denied = Vec::new();
    {
        let state = lock(&execution.state);
        for tracked in state.descendants.values() {
            record_survivor(tracked, &mut alive, &mut denied);
        }
    }
    {
        let escaped = lock(&shared.escaped);
        for entry in escaped.values() {
            if shared_responsibility(entry, execution) {
                record_survivor(&entry.tracked, &mut alive, &mut denied);
            }
        }
    }
    (alive, denied)
}

fn record_survivor(tracked: &TrackedProcess, alive: &mut Vec<i32>, denied: &mut Vec<i32>) {
    match tracked.signal(0) {
        process::SignalResult::Gone => {}
        process::SignalResult::Denied => denied.push(tracked.pid),
        process::SignalResult::Delivered | process::SignalResult::Failed => alive.push(tracked.pid),
    }
}

fn begin_drain(shared: &Shared, execution: &Execution) {
    {
        let mut state = lock(&execution.state);
        state.draining = true;
    }
    // The final kernel-buffer drain must not deadlock on a full ring: the gate
    // admits output for a draining execution without the cap (bounded by the
    // pty buffer tail) so custody proof never depends on a host acknowledgement.
    shared.retention.begin_draining(&execution.id);
    wake(execution);
}

fn wait_for_drain(execution: &Execution, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    loop {
        if !lock(&execution.state).pty_open {
            return;
        }
        if Instant::now() >= deadline {
            return;
        }
        thread::sleep(Duration::from_millis(10));
    }
}

fn count_reaped(shared: &Shared, execution: &Execution) -> u64 {
    let pids: Vec<i32> = {
        let state = lock(&execution.state);
        state.attributed.iter().copied().collect()
    };
    let statuses = lock(&shared.statuses);
    let mut count = 0u64;
    for pid in pids {
        if statuses.map.contains_key(&pid) {
            count = count.saturating_add(1);
        }
    }
    count
}

fn join_pids(pids: &[i32]) -> String {
    let mut joined = pids
        .iter()
        .take(8)
        .map(i32::to_string)
        .collect::<Vec<_>>()
        .join(",");
    if pids.len() > 8 {
        joined.push_str(",...");
    }
    joined
}

fn sweep_subreaper_family(shared: &Shared) {
    let deadline = Instant::now() + RETIRE_TIMEOUT;
    loop {
        reap_children(shared);
        let table = process::proc_table();
        let by_pid: HashMap<i32, process::ProcStat> =
            table.iter().map(|stat| (stat.pid, *stat)).collect();
        let mut remaining = 0usize;
        for stat in &table {
            if stat.pid == shared.daemon_pid || stat.pid <= 1 {
                continue;
            }
            if !in_family(&by_pid, stat.pid, shared.daemon_pid) {
                continue;
            }
            remaining = remaining.saturating_add(1);
            if let Some(tracked) = TrackedProcess::open(stat.pid, stat.start_time) {
                let _ = tracked.signal(libc::SIGKILL);
            }
        }
        {
            let escaped = lock(&shared.escaped);
            for entry in escaped.values() {
                let _ = entry.tracked.signal(libc::SIGKILL);
            }
        }
        reap_children(shared);
        if remaining == 0 || Instant::now() >= deadline {
            if remaining != 0 {
                log(&format!(
                    "shutdown sweep left {remaining} subreaper-family process(es)"
                ));
            }
            break;
        }
        thread::sleep(RETIRE_POLL);
    }
    reap_children(shared);
}

fn shutdown_all(shared: &Arc<Shared>) -> ExitCode {
    shared.retention.close();
    let executions: Vec<Arc<Execution>> = {
        let registry = lock(&shared.registry);
        registry.by_id.values().cloned().collect()
    };
    for execution in executions {
        let _ = force_retire(shared, &execution, false);
        finish_execution(shared, &execution);
    }
    let finals: Vec<Arc<FinalRecord>> = {
        let finals = lock(&shared.finals);
        finals.values().cloned().collect()
    };
    for record in finals {
        release_final(shared, &record.execution_id, &record);
    }
    sweep_subreaper_family(shared);
    if let Some(tx) = lock(&shared.router).current_tx() {
        let (ack, wait) = mpsc::sync_channel(1);
        if tx.send(WriterMessage::Flush(ack)).is_ok() {
            let _ = wait.recv_timeout(CONNECTION_FLUSH_TIMEOUT);
        }
    }
    ExitCode::from(0)
}
