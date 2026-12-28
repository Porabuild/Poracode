//! The daemon: request loop, pty readers, SIGCHLD reaper, and retirement.
//!
//! Custody model (W2): the daemon is a `PR_SET_CHILD_SUBREAPER`, every
//! execution is a session leader on its own pty, and every orphaned descendant
//! reparents to the daemon instead of init. Forced retirement SIGKILLs the
//! whole attributable descendant set, reaps every reparented child, and only
//! reports `retired` after each tracked pid is verifiably gone. When custody
//! cannot be proven the daemon reports `retirement-unresolved` instead.
//!
//! Disconnect means retire: stdin EOF (or unframed garbage on stdin) is host
//! death, so every execution is retired and the daemon exits. There is no
//! durable executor-side state and no re-adoption in W2.
//!
//! Startup is deliberately two-process: `wsl.exe` associates the stdio relay
//! session with its direct child, so the process that reads stdin must not be
//! that direct child. `run` forks once before any stdio read or thread spawn;
//! the parent is a sacrificial anchor that only waits, and the child calls
//! `setsid()` (which can now succeed) and becomes the subreaper. If the anchor
//! dies with the relay session, the child survives in its own session and the
//! stdin pipe still delivers EOF when every relay write end closes.
//!
//! Subreaper attribution: any process reparented to the daemon is provably a
//! descendant of some execution, because no process outside the daemon's
//! subtree can choose it as a parent. Direct daemon children that no execution
//! claims are therefore escapees. They are attributed by the same strong
//! evidence as ordinary descendants (parent chain, session, process group,
//! pty fd) and otherwise by the boot start-time window. When more than one live
//! execution could own an escapee, custody is shared: it is not killed until
//! the last candidate retires, and never after daemon shutdown. The residual
//! scan race is documented at `scan_descendants`.
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::io::{self, BufRead as _, Write as _};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::process::ExitCode;
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde_json::{Value, json};

use crate::output::OutputWriter;
use crate::process::{self, TrackedProcess};
use crate::protocol::{
    CloseFields, ErrorCode, Event, InputFields, RequestBody, RequestEnvelope, ResizeFields,
    Response, RetirementProof, SpawnFields, WSLEXEC_PROTOCOL_VERSION,
};
use crate::pty;

const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;
const INPUT_QUEUE_LIMIT: usize = 4 * 1024 * 1024;
const RETIRE_TIMEOUT: Duration = Duration::from_secs(2);
const DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
const EMPTY_VERIFY_WINDOW: Duration = Duration::from_millis(50);
const RETIRE_POLL: Duration = Duration::from_millis(20);
const STATUS_LOG_LIMIT: usize = 8192;
const POLITE_TERM_DELAY: Duration = Duration::from_millis(150);

/// Write end of the SIGCHLD self-pipe, for the async-signal-safe handler.
static SIGCHLD_WRITE: AtomicI32 = AtomicI32::new(-1);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn log(message: &str) {
    let _ = writeln!(io::stderr(), "[poracode-wslexec] {message}");
}

/// Ignore session-hangup and broken-pipe signals before anything else runs.
/// wsl.exe can hand its payload a controlling pty even with piped stdio, so a
/// relay-side hangup must not take the custody daemon down before it can
/// observe stdin EOF and retire its children.
pub fn ignore_session_signals() {
    unsafe {
        libc::signal(libc::SIGHUP, libc::SIG_IGN);
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }
}

fn prepare_session() -> io::Result<()> {
    // The forked child is not a process-group leader, so setsid must succeed.
    // Serving with the relay's session or without subreaper custody would be
    // dishonest: either the session teardown can kill the watchdog process, or
    // orphaned descendants escape to init without a waitable parent.
    if unsafe { libc::setsid() } < 0 {
        return Err(io::Error::last_os_error());
    }
    if unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

enum Startup {
    /// The original process: it must never read or write stdio; it only anchors
    /// the relay's direct-child lifetime and mirrors the daemon child's exit.
    Anchor {
        child: libc::pid_t,
    },
    Daemon,
}

fn fork_anchor() -> io::Result<Startup> {
    // No threads, no stdio reads, and no Rust locks are held here yet, so the
    // child can safely continue in the same address space.
    let pid = unsafe { libc::fork() };
    if pid < 0 {
        return Err(io::Error::last_os_error());
    }
    if pid == 0 {
        Ok(Startup::Daemon)
    } else {
        Ok(Startup::Anchor { child: pid })
    }
}

fn wait_for_daemon(child: libc::pid_t) -> ExitCode {
    let mut status: libc::c_int = 0;
    loop {
        let result = unsafe { libc::waitpid(child, &mut status, 0) };
        if result == child {
            break;
        }
        if result < 0 && io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
            continue;
        }
        return ExitCode::from(1);
    }
    if libc::WIFEXITED(status) {
        ExitCode::from(libc::WEXITSTATUS(status) as u8)
    } else if libc::WIFSIGNALED(status) {
        ExitCode::from((128 + libc::WTERMSIG(status)).min(255) as u8)
    } else {
        ExitCode::from(1)
    }
}

fn fail_session_start(error: &io::Error) -> ! {
    let message = format!("[poracode-wslexec] cannot prepare custody session: {error}\n");
    let bytes = message.as_bytes();
    unsafe {
        libc::write(libc::STDERR_FILENO, bytes.as_ptr().cast(), bytes.len());
        libc::_exit(1);
    }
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
    Force(String),
}

struct Shared {
    writer: OutputWriter,
    registry: Mutex<Registry>,
    statuses: Mutex<StatusLog>,
    /// Reparented daemon children that no execution has claimed yet, or that
    /// are shared by more than one live execution. Keyed by pid.
    escaped: Mutex<BTreeMap<i32, EscapedProcess>>,
    reap_lock: Mutex<()>,
    retire_tx: Sender<RetireJob>,
    daemon_pid: i32,
    /// Kept alive so the SIGCHLD handler's raw fd stays valid.
    sigchld_write: OwnedFd,
}

/// A candidate owner of a shared escapee. The execution id alone is not
/// enough: a client may reuse an id after the previous execution retires, and
/// an old escapee must not silently transfer to a new execution with the same
/// id. The leader pid distinguishes concurrent instances; id remains for
/// diagnostics and removal bookkeeping.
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

/// A provable descendant of some execution that reparented to the daemon.
/// `candidates` is never empty when this is inserted; an empty set after a
/// candidate retires means the last owner is gone and the process must die.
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
    start_signal: Condvar,
    retirement: Mutex<()>,
    emit_order: Mutex<()>,
}

struct ExecState {
    started: bool,
    pty_open: bool,
    draining: bool,
    io_queue: VecDeque<IoCommand>,
    input_bytes: usize,
    descendants: BTreeMap<i32, TrackedProcess>,
    /// Every pid ever attributed to this execution (own descendants and shared
    /// escapees), so the retirement proof can count reaps across both sets.
    attributed: BTreeSet<i32>,
    exited: Option<ExitRecord>,
    exited_sent: bool,
    force_queued: bool,
    retired: bool,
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

/// Entry point for `--serve-v1`: print the hello line, then serve until stdin
/// EOF, unframed garbage, or an explicit shutdown.
pub fn run() -> ExitCode {
    // Fork before any stdio read or thread spawn. wsl.exe's relay session is
    // bound to this original process; it stays as a silent anchor while the
    // daemon child takes its own session.
    match fork_anchor() {
        Ok(Startup::Anchor { child }) => return wait_for_daemon(child),
        Ok(Startup::Daemon) => {}
        Err(error) => {
            log(&format!("cannot fork the custody anchor: {error}"));
            return ExitCode::from(1);
        }
    }
    if let Err(error) = prepare_session() {
        fail_session_start(&error);
    }

    let hello = crate::protocol::hello_line();
    {
        let mut stdout = io::stdout().lock();
        if stdout.write_all(hello.as_bytes()).is_err()
            || stdout.write_all(b"\n").is_err()
            || stdout.flush().is_err()
        {
            return ExitCode::from(1);
        }
    }

    let writer = match OutputWriter::spawn() {
        Ok(writer) => writer,
        Err(error) => {
            log(&format!("cannot start stdout writer: {error}"));
            return ExitCode::from(1);
        }
    };
    let (retire_tx, retire_rx) = mpsc::channel();
    let (sigchld_read, sigchld_write) = match make_pipe() {
        Ok(pipe) => pipe,
        Err(error) => {
            log(&format!("cannot create signal pipe: {error}"));
            return ExitCode::from(1);
        }
    };
    let shared = Arc::new(Shared {
        writer,
        registry: Mutex::new(Registry::default()),
        statuses: Mutex::new(StatusLog::default()),
        escaped: Mutex::new(BTreeMap::new()),
        reap_lock: Mutex::new(()),
        retire_tx,
        daemon_pid: std::process::id() as i32,
        sigchld_write,
    });
    SIGCHLD_WRITE.store(shared.sigchld_write.as_raw_fd(), Ordering::SeqCst);
    if let Err(error) = install_sigchld_handler() {
        log(&format!("cannot install SIGCHLD handler: {error}"));
        return ExitCode::from(1);
    }

    if let Err(error) = thread::Builder::new()
        .name("wslexec-reaper".to_string())
        .spawn({
            let shared = Arc::clone(&shared);
            move || reaper_loop(shared, sigchld_read)
        })
    {
        log(&format!("cannot start reaper: {error}"));
        return ExitCode::from(1);
    }
    if let Err(error) = thread::Builder::new()
        .name("wslexec-retire".to_string())
        .spawn({
            let shared = Arc::clone(&shared);
            move || retire_loop(shared, retire_rx)
        })
    {
        log(&format!("cannot start retirement worker: {error}"));
        return ExitCode::from(1);
    }

    run_loop(shared)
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
    // write(2) is async-signal-safe; the pipe is non-blocking.
    unsafe {
        libc::write(fd, (&byte as *const u8).cast(), 1);
    }
}

fn run_loop(shared: Arc<Shared>) -> ExitCode {
    let stdin = io::stdin();
    let mut reader = io::BufReader::new(stdin.lock());
    let mut line = Vec::new();
    loop {
        line.clear();
        match reader.read_until(b'\n', &mut line) {
            Ok(0) => {
                log("stdin closed; retiring every execution");
                return shutdown_all(&shared, 0);
            }
            Ok(_) => {}
            Err(error) => {
                log(&format!(
                    "stdin read failed: {error}; retiring every execution"
                ));
                return shutdown_all(&shared, 1);
            }
        }
        if line.len() > MAX_LINE_BYTES {
            log("request line exceeded the 16 MiB limit; retiring every execution");
            return shutdown_all(&shared, 1);
        }
        let trimmed = trim_ascii(&line);
        if trimmed.is_empty() {
            continue;
        }
        let value: Value = match serde_json::from_slice(trimmed) {
            Ok(value) => value,
            Err(error) => {
                log(&format!(
                    "unframed stdin data ({error}); retiring every execution"
                ));
                return shutdown_all(&shared, 1);
            }
        };
        let id = match value.get("id").and_then(Value::as_u64) {
            Some(id) => id,
            None => {
                log("request without a numeric id; retiring every execution");
                return shutdown_all(&shared, 1);
            }
        };
        if let Some(version) = value.get("protocolVersion")
            && version.as_u64() != Some(u64::from(WSLEXEC_PROTOCOL_VERSION))
        {
            let detail = format!(
                "incompatible protocolVersion {version} (expected {WSLEXEC_PROTOCOL_VERSION})"
            );
            // Cross-version mating is refused in both directions with
            // EPROTOCOL. The v1 path otherwise stays byte-frozen W2 behavior.
            send_response(&shared, &Response::err(id, ErrorCode::Protocol, detail));
            log("protocol version mismatch; failing closed");
            return shutdown_all(&shared, 1);
        }
        let envelope: RequestEnvelope = match serde_json::from_value(value) {
            Ok(envelope) => envelope,
            Err(error) => {
                let detail = format!("invalid request: {error}");
                send_response(&shared, &Response::err(id, ErrorCode::Invalid, detail));
                continue;
            }
        };
        match envelope.request {
            RequestBody::Spawn(fields) => {
                if let Err(failure) = handle_spawn(&shared, envelope.id, fields) {
                    send_failure(&shared, envelope.id, failure);
                }
            }
            RequestBody::Input(fields) => match handle_input(&shared, &fields) {
                Ok(()) => send_response(&shared, &Response::ack(envelope.id)),
                Err(failure) => send_failure(&shared, envelope.id, failure),
            },
            RequestBody::Resize(fields) => match handle_resize(&shared, &fields) {
                Ok(()) => send_response(&shared, &Response::ack(envelope.id)),
                Err(failure) => send_failure(&shared, envelope.id, failure),
            },
            RequestBody::Close(fields) => match handle_close(&shared, &fields) {
                Ok(()) => send_response(&shared, &Response::ack(envelope.id)),
                Err(failure) => send_failure(&shared, envelope.id, failure),
            },
            RequestBody::Shutdown => {
                send_response(&shared, &Response::ack(envelope.id));
                return shutdown_all(&shared, 0);
            }
        }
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

fn send_response(shared: &Shared, response: &Response) {
    if let Ok(line) = serde_json::to_string(response) {
        shared.writer.send_line(line, 0);
    }
}

fn send_failure(shared: &Shared, id: u64, failure: Failure) {
    send_response(shared, &Response::err(id, failure.code, failure.detail));
}

fn handle_spawn(shared: &Arc<Shared>, id: u64, fields: SpawnFields) -> Result<(), Failure> {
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
        None => mint_execution_id()
            .map_err(|error| Failure::internal(format!("cannot mint execution id: {error}")))?,
    };

    let pty = pty::open_pty()
        .map_err(|error| Failure::internal(format!("cannot open a pty: {error}")))?;
    let master = Arc::new(OwnedFd::from(pty.master));
    let (wake_read, wake_write) = make_pipe()
        .map_err(|error| Failure::internal(format!("cannot create pty wake pipe: {error}")))?;

    // Hold the registry across spawn + registration so the reaper cannot
    // consume the leader's exit status before it is attributed, and so no
    // output/exit event can be emitted before the spawn acknowledgement.
    let mut registry = lock(&shared.registry);
    if registry.by_id.contains_key(&execution_id) {
        return Err(Failure::invalid(format!(
            "execution \"{execution_id}\" already exists"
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
        }),
        start_signal: Condvar::new(),
        retirement: Mutex::new(()),
        emit_order: Mutex::new(()),
    });
    registry
        .by_id
        .insert(execution_id.clone(), Arc::clone(&execution));
    registry.by_pid.insert(pid, Arc::clone(&execution));

    let reader = thread::Builder::new()
        .name("wslexec-pty".to_string())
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

    let response = Response::ok(
        id,
        Some(json!({
            "executionId": execution_id,
            "pid": pid,
        })),
    );
    let Ok(line) = serde_json::to_string(&response) else {
        {
            let mut state = lock(&execution.state);
            state.retired = true;
        }
        execution.start_signal.notify_all();
        registry.by_id.remove(&execution_id);
        registry.by_pid.remove(&pid);
        drop(registry);
        abort_child(child);
        return Err(Failure::internal("cannot serialize the spawn response"));
    };
    shared.writer.send_line(line, 0);
    {
        let mut state = lock(&execution.state);
        state.started = true;
    }
    execution.start_signal.notify_all();
    drop(registry);
    drop(child);
    Ok(())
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

fn mint_execution_id() -> io::Result<String> {
    use std::fmt::Write as _;
    use std::io::Read as _;

    let mut bytes = [0u8; 16];
    let mut source = std::fs::File::open("/dev/urandom")?;
    source.read_exact(&mut bytes)?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let mut out = String::with_capacity(36);
    for (index, byte) in bytes.iter().enumerate() {
        if matches!(index, 4 | 6 | 8 | 10) {
            out.push('-');
        }
        let _ = write!(&mut out, "{byte:02x}");
    }
    Ok(out)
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
        "force" => RetireJob::Force(execution.id.clone()),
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
        let (stop, draining) = {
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
                if !data.is_empty() && !send_output(&shared, &execution, data, draining) {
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

fn send_output(shared: &Shared, execution: &Execution, data: &[u8], draining: bool) -> bool {
    if lock(&execution.state).retired {
        return false;
    }
    let encoded = base64::engine::general_purpose::STANDARD.encode(data);
    let event = Event::Output {
        execution_id: execution.id.clone(),
        data_base64: encoded,
    };
    let Ok(line) = serde_json::to_string(&event) else {
        return true;
    };
    let cost = if draining { 0 } else { data.len() };
    if !draining && !shared.writer.gate().acquire(data.len()) {
        return false;
    }
    let order = lock(&execution.emit_order);
    if lock(&execution.state).retired {
        drop(order);
        shared.writer.discard(cost);
        return false;
    }
    let sent = shared.writer.send_line(line, cost);
    drop(order);
    sent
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
    let registry = lock(&shared.registry);
    loop {
        let mut status: libc::c_int = 0;
        let pid = unsafe { libc::waitpid(-1, &mut status, libc::WNOHANG) };
        if pid <= 0 {
            break;
        }
        if let Some(record) = decode_wait_status(status) {
            record_exit_locked(shared, &registry, pid, record);
        }
    }
    drop(registry);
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

fn record_exit_locked(shared: &Shared, registry: &Registry, pid: i32, record: ExitRecord) {
    {
        let mut statuses = lock(&shared.statuses);
        statuses.insert(pid, record);
    }
    // A reaped child is no longer live custody. Dropping its pidfd/tracking now
    // is what keeps a long-lived daemon from accumulating descriptors, and it
    // also prevents a reused numeric pid from matching stale `known_parent`.
    lock(&shared.escaped).remove(&pid);
    for execution in registry.by_id.values() {
        lock(&execution.state).descendants.remove(&pid);
    }
    let Some(execution) = registry.by_pid.get(&pid).cloned() else {
        return;
    };
    let final_record = {
        let mut state = lock(&execution.state);
        if state.exited.is_none() {
            state.exited = Some(record);
        }
        if state.exited_sent {
            return;
        }
        state.exited_sent = true;
        match state.exited {
            Some(record) => record,
            None => return,
        }
    };
    emit_exited(shared, &execution, final_record);
    schedule_force(shared, &execution);
}

fn emit_exited(shared: &Shared, execution: &Execution, record: ExitRecord) {
    let event = Event::Exited {
        execution_id: execution.id.clone(),
        exit_code: record.exit_code,
        signal: record.signal,
    };
    if let Ok(line) = serde_json::to_string(&event) {
        shared.writer.send_line(line, 0);
    }
}

fn schedule_force(shared: &Shared, execution: &Execution) {
    {
        let mut state = lock(&execution.state);
        if state.retired || state.force_queued {
            return;
        }
        state.force_queued = true;
    }
    if shared
        .retire_tx
        .send(RetireJob::Force(execution.id.clone()))
        .is_err()
    {
        log("retirement worker is unavailable");
    }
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
                // Polite signals are only sent while the named leader still
                // exists with the expected start time. Once the leader is gone,
                // force retirement owns the descendants instead of signalling
                // a numeric process group that may have been reused.
                let _ = process::signal_group(execution.pgid, execution.spawn_start, libc::SIGHUP);
                thread::sleep(POLITE_TERM_DELAY);
                if lock(&execution.state).retired {
                    continue;
                }
                let _ = process::signal_group(execution.pgid, execution.spawn_start, libc::SIGTERM);
            }
            RetireJob::Force(execution_id) => {
                if let Some(execution) = lookup(&shared, &execution_id) {
                    force_retire(&shared, &execution);
                    remove_execution(&shared, &execution);
                }
            }
        }
    }
}

fn unregister_execution(shared: &Shared, execution: &Execution) {
    let mut registry = lock(&shared.registry);
    if registry
        .by_id
        .get(&execution.id)
        .is_some_and(|current| std::ptr::eq(current.as_ref(), execution))
    {
        registry.by_id.remove(&execution.id);
    }
    if registry
        .by_pid
        .get(&execution.pid)
        .is_some_and(|current| std::ptr::eq(current.as_ref(), execution))
    {
        registry.by_pid.remove(&execution.pid);
    }
}

fn remove_execution(shared: &Shared, execution: &Arc<Execution>) {
    {
        let mut state = lock(&execution.state);
        state.retired = true;
    }
    stop_io(execution);
    unregister_execution(shared, execution);
}

fn force_retire(shared: &Shared, execution: &Arc<Execution>) {
    let _retiring = lock(&execution.retirement);
    if lock(&execution.state).retired {
        return;
    }

    let deadline = Instant::now() + RETIRE_TIMEOUT;
    let mut empty_since: Option<Instant> = None;

    let (survivors, denied) = loop {
        // Scan on every reap/decision cycle, not only once at force time. A
        // closed-fd double-fork reparents to the daemon after its intermediate
        // exits; the reparent event is exactly when SIGCHLD wakes this loop.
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
            // The last candidate for an ambiguous escapee owns its fate. Drop
            // this execution from every shared candidate set; entries whose
            // last owner just left remain tracked (with an empty set) until
            // they are verifiably reaped.
            release_shared_candidates(shared, execution);
            reap_children(shared);
            scan_descendants(shared);
            let (alive, refused) = surviving(shared, execution);
            if alive.is_empty() && refused.is_empty() {
                begin_drain(execution);
                wait_for_drain(execution, DRAIN_TIMEOUT);
                finish_retired(shared, execution, since);
                stop_io(execution);
                return;
            }
            survivors = alive;
            denied = refused;
            empty_since = None;
        }

        if Instant::now() >= deadline {
            break (survivors, denied);
        }
        thread::sleep(RETIRE_POLL);
    };

    emit_unresolved(shared, execution, &survivors, &denied);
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

/// Attribute newly visible descendants to this execution using strong evidence
/// only: a live parent that is still the same task, this execution's session or
/// process group inside the daemon's subreaper family, or a daemon child that
/// holds this execution's pty. Pure reparented-daemon-child evidence is handled
/// by [`scan_descendants`], where ambiguity can be shared across executions.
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

/// Continuously reconcile the daemon's subreaper family. With
/// `PR_SET_CHILD_SUBREAPER`, no outside process can reparent into this daemon,
/// so an unclaimed direct child is provably an escaped descendant of some
/// execution. Strong evidence binds it to one execution; otherwise boot start
/// time yields the candidate executions. Multiple candidates share custody and
/// are killed only when the last candidate retires.
///
/// Residual race: a descendant chain that forks and exits faster than one
/// `/proc` scan can produce a leaf whose parent link is already gone. The leaf
/// is still reparented to the daemon and is caught by the next scan (every
/// SIGCHLD/reap and before every kill decision); only a leaf that also exits
/// before that scan is missed, and it is then already dead. No scan-based
/// design can prove a live process invisible to `/proc`, so we shrink the
/// window rather than claim it zero.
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
            // No live execution can own it; the last candidate already retired.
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

    // Record proof attribution only for the entries this scan actually
    // inserted, and only after dropping the escaped lock so no state lock is
    // taken while holding it.
    for (pid, attributed) in &inserted {
        for view in views
            .iter()
            .filter(|view| attributed.contains(&Candidate::of(view)))
        {
            lock(&view.execution.state).attributed.insert(*pid);
        }
    }
}

/// True when walking `ppid` reaches the daemon, i.e. the process belongs to
/// the executor's own subreaper family. No process outside that family is ever
/// attributed, and therefore none is ever signaled.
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
    // Deliberately no numeric `kill(-pgid)` here. Every attributable process is
    // pidfd-pinned before it is signalled; a stale process-group id after a
    // 2-second retirement window is not safe to signal by number.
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

fn begin_drain(execution: &Execution) {
    {
        let mut state = lock(&execution.state);
        state.draining = true;
    }
    wake(execution);
}

/// Give the pty reader a bounded chance to drain the kernel buffer and reach
/// EOF so buffered terminal output is queued before `retired`.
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

fn finish_retired(shared: &Shared, execution: &Execution, since: Instant) {
    let proof = RetirementProof {
        reaped_count: count_reaped(shared, execution),
        empty_since_ms: u64::try_from(since.elapsed().as_millis()).unwrap_or(u64::MAX),
    };
    let event = Event::Retired {
        execution_id: execution.id.clone(),
        proof,
    };
    let Ok(line) = serde_json::to_string(&event) else {
        return;
    };
    let order = lock(&execution.emit_order);
    {
        let mut state = lock(&execution.state);
        if state.retired {
            return;
        }
        state.retired = true;
    }
    unregister_execution(shared, execution);
    shared.writer.send_line(line, 0);
    drop(order);
}

fn emit_unresolved(shared: &Shared, execution: &Execution, survivors: &[i32], denied: &[i32]) {
    let mut detail = format!(
        "{} descendant(s) still alive after {}ms",
        survivors.len().saturating_add(denied.len()),
        RETIRE_TIMEOUT.as_millis()
    );
    if !survivors.is_empty() {
        detail.push_str(&format!(" (running: {})", join_pids(survivors)));
    }
    if !denied.is_empty() {
        detail.push_str(&format!(" (unpinnable: {})", join_pids(denied)));
    }
    let event = Event::RetirementUnresolved {
        execution_id: execution.id.clone(),
        detail,
    };
    let Ok(line) = serde_json::to_string(&event) else {
        return;
    };
    let order = lock(&execution.emit_order);
    if lock(&execution.state).retired {
        return;
    }
    shared.writer.send_line(line, 0);
    drop(order);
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
        // A process can disappear between the /proc scan and this pass; keep
        // every pinned escapee in the sweep until waitpid removes it.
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

fn shutdown_all(shared: &Arc<Shared>, exit_code: u8) -> ExitCode {
    let executions: Vec<Arc<Execution>> = {
        let registry = lock(&shared.registry);
        registry.by_id.values().cloned().collect()
    };
    for execution in executions {
        force_retire(shared, &execution);
        remove_execution(shared, &execution);
    }
    // Watchdog/shutdown is the final custody boundary: after every execution's
    // own retirement, no daemon-family process may outlive the daemon.
    sweep_subreaper_family(shared);
    let _ = shared.writer.flush(Duration::from_secs(1));
    ExitCode::from(exit_code)
}
