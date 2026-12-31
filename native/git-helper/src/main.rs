//! `poracode-git-helper` — standalone stdio NDJSON daemon.
//!
//! - `--hello` prints the staging handshake (`helper`, `helperVersion`,
//!   `protocolVersion`, `platform`, `arch`) and exits 0.
//! - `--serve-v3` runs the bounded worker-pool request loop until stdin EOF.
//! - `--watch-v3` owns filesystem callbacks, filtering and scoped debounce.
//! - `--exec-v1` runs arbitrary commands over NDJSON with cancel/timeout/maxBuffer.
//! - Any unknown argument or mismatched `protocolVersion` fails closed.
//!
//! `PORACODE_GIT_HELPER_IDLE_EXIT_MS` optionally retires an idle `--serve-v3`
//! daemon (the client respawns it on demand); unset keeps it resident.

#![cfg_attr(windows, windows_subsystem = "windows")]

use poracode_git_helper::allocator::{
    configure_process_allocator, configure_process_libgit2, trim_memory,
};
use poracode_git_helper::protocol::{
    GIT_HELPER_PROTOCOL_VERSION, HELLO_HELPER, HelperRequest, HelperResponse,
};
use poracode_git_helper::search::{CACHE_SWEEP_INTERVAL, SearchParams};
use poracode_git_helper::service::GitHelperService;
use std::collections::VecDeque;
use std::io::{self, BufRead, Write};
use std::process::ExitCode;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError, mpsc};
use std::thread;
use std::time::{Duration, Instant};

#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

mod exec_server;

const MAX_REQUEST_WORKERS: usize = 4;
const MAX_QUEUE_CAPACITY: usize = 64;
const MAX_LINE_BYTES: usize = 2 * 1024 * 1024;
/// Responses handled by one worker between allocator trims (H1 post-burst).
const TRIM_EVERY_RESPONSES: u64 = 32;
/// Line buffers above this shrink back to a small capacity after a burst.
const LINE_BUFFER_RETAIN_BYTES: usize = 64 * 1024;

/// Parsed stdin line handed from the reader thread to the request loop.
enum Incoming {
    Request(HelperRequest),
    InvalidJson(String),
    ProtocolMismatch(HelperRequest),
    LineTooLong,
}

enum WorkerAction {
    Request(Box<HelperRequest>),
    Trim,
    Closed,
}

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn touch_activity(last_activity: &Mutex<Instant>) {
    *lock_unpoisoned(last_activity) = Instant::now();
}

struct RequestQueue {
    state: Mutex<(VecDeque<HelperRequest>, bool, u64)>,
    not_empty: Condvar,
    not_full: Condvar,
}

impl RequestQueue {
    fn new() -> Self {
        Self {
            state: Mutex::new((VecDeque::with_capacity(MAX_QUEUE_CAPACITY), false, 0)),
            not_empty: Condvar::new(),
            not_full: Condvar::new(),
        }
    }

    fn send(&self, req: HelperRequest) -> bool {
        let mut guard = lock_unpoisoned(&self.state);
        while guard.0.len() >= MAX_QUEUE_CAPACITY && !guard.1 {
            guard = self
                .not_full
                .wait(guard)
                .unwrap_or_else(PoisonError::into_inner);
        }
        if guard.1 {
            return false;
        }
        guard.0.push_back(req);
        self.not_empty.notify_one();
        true
    }

    fn request_worker_trim(&self) -> u64 {
        let mut guard = lock_unpoisoned(&self.state);
        guard.2 = guard.2.wrapping_add(1);
        let epoch = guard.2;
        self.not_empty.notify_all();
        epoch
    }

    fn recv(&self, seen_trim_epoch: &mut u64) -> WorkerAction {
        let mut guard = lock_unpoisoned(&self.state);
        loop {
            if let Some(req) = guard.0.pop_front() {
                self.not_full.notify_one();
                return WorkerAction::Request(Box::new(req));
            }
            if guard.2 != *seen_trim_epoch {
                *seen_trim_epoch = guard.2;
                return WorkerAction::Trim;
            }
            if guard.1 {
                return WorkerAction::Closed;
            }
            guard = self
                .not_empty
                .wait(guard)
                .unwrap_or_else(PoisonError::into_inner);
        }
    }

    fn close(&self) {
        let mut guard = lock_unpoisoned(&self.state);
        guard.1 = true;
        self.not_empty.notify_all();
        self.not_full.notify_all();
    }
}

fn platform_name() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

fn arch_name() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}

fn hello_line() -> String {
    serde_json::json!({
        "helper": HELLO_HELPER,
        "helperVersion": env!("CARGO_PKG_VERSION"),
        "protocolVersion": GIT_HELPER_PROTOCOL_VERSION,
        "platform": platform_name(),
        "arch": arch_name(),
    })
    .to_string()
}

fn run_daemon_loop<W: Write>(
    service: &GitHelperService,
    queue: &RequestQueue,
    writer: &Mutex<io::BufWriter<W>>,
    receiver: &mpsc::Receiver<Incoming>,
    idle_exit: Option<Duration>,
    in_flight: &AtomicUsize,
    last_activity: &Mutex<Instant>,
) -> ExitCode {
    let mut exit_code = ExitCode::SUCCESS;
    loop {
        let sweep_due = service.has_cached_search().then_some(CACHE_SWEEP_INTERVAL);
        let idle_due = idle_exit.map(|idle| {
            if in_flight.load(Ordering::Acquire) > 0 {
                idle.min(CACHE_SWEEP_INTERVAL)
            } else {
                idle.saturating_sub(lock_unpoisoned(last_activity).elapsed())
            }
        });
        let wait_timeout = [idle_due, sweep_due].into_iter().flatten().min();
        let incoming = match wait_timeout {
            Some(timeout) => match receiver.recv_timeout(timeout) {
                Ok(incoming) => incoming,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if service.sweep_expired_search() {
                        trim_memory();
                        queue.request_worker_trim();
                    }
                    if let Some(idle) = idle_exit
                        && in_flight.load(Ordering::Acquire) == 0
                        && lock_unpoisoned(last_activity).elapsed() >= idle
                    {
                        match receiver.try_recv() {
                            Ok(incoming) => incoming,
                            Err(mpsc::TryRecvError::Empty | mpsc::TryRecvError::Disconnected) => {
                                break;
                            }
                        }
                    } else {
                        continue;
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            },
            None => match receiver.recv() {
                Ok(incoming) => incoming,
                Err(_) => break,
            },
        };
        match incoming {
            Incoming::Request(req) => {
                touch_activity(last_activity);
                in_flight.fetch_add(1, Ordering::AcqRel);
                if !queue.send(req) {
                    in_flight.fetch_sub(1, Ordering::AcqRel);
                    break;
                }
            }
            Incoming::InvalidJson(err) => {
                touch_activity(last_activity);
                let resp = HelperResponse::err(0, format!("Invalid request JSON: {err}"));
                write_response(writer, &resp);
            }
            Incoming::ProtocolMismatch(req) => {
                let resp = handle_request(service, req);
                write_response(writer, &resp);
                exit_code = ExitCode::from(2);
                break;
            }
            Incoming::LineTooLong => {
                let _ = writeln!(
                    io::stderr(),
                    "[poracode-git-helper] request line exceeded {MAX_LINE_BYTES} bytes; closing"
                );
                exit_code = ExitCode::from(1);
                break;
            }
        }
    }
    exit_code
}

fn write_response<W: Write>(writer: &Mutex<io::BufWriter<W>>, response: &HelperResponse) {
    let Ok(serialized) = serde_json::to_string(response) else {
        return;
    };
    let mut guard = lock_unpoisoned(writer);
    let _ = guard.write_all(serialized.as_bytes());
    let _ = guard.write_all(b"\n");
    let _ = guard.flush();
}

struct InFlightGuard {
    in_flight: Arc<AtomicUsize>,
    last_activity: Arc<Mutex<Instant>>,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        touch_activity(&self.last_activity);
        self.in_flight.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Optional idle retirement for `--serve-v3`, in milliseconds.
fn idle_exit_timeout() -> Option<Duration> {
    let raw = std::env::var("PORACODE_GIT_HELPER_IDLE_EXIT_MS").ok()?;
    raw.trim()
        .parse::<u64>()
        .ok()
        .filter(|millis| *millis > 0)
        .map(Duration::from_millis)
}

fn handle_request(service: &GitHelperService, req: HelperRequest) -> HelperResponse {
    if req.protocol_version != GIT_HELPER_PROTOCOL_VERSION {
        return HelperResponse::err(
            req.id,
            format!(
                "Incompatible protocolVersion {} (expected {GIT_HELPER_PROTOCOL_VERSION})",
                req.protocol_version
            ),
        );
    }
    match req.kind.as_str() {
        "ping" => HelperResponse::ok_empty(req.id),
        "listTree" => {
            let Some(ref root_path) = req.root_path else {
                return HelperResponse::err(req.id, "listTree requires rootPath");
            };
            match service.list_tree(root_path, &req.directory_path, req.timeout_ms) {
                Ok(entries) => HelperResponse::ok_tree_search(req.id, entries),
                Err(error) => HelperResponse::err(req.id, error),
            }
        }
        "browseHostDirectory" => {
            let Some(ref root_path) = req.root_path else {
                return HelperResponse::err(req.id, "browseHostDirectory requires rootPath");
            };
            match service.browse_host_directory(root_path, req.timeout_ms) {
                Ok((entries, truncated)) => {
                    HelperResponse::ok_host_directory(req.id, entries, truncated)
                }
                Err(error) => HelperResponse::err(req.id, error),
            }
        }
        "statusBatch" => {
            match service.status_batch(&req.paths, req.detail, req.timeout_ms, req.max_concurrency)
            {
                Ok(statuses) => HelperResponse::ok_statuses(req.id, statuses),
                Err(error) => HelperResponse::err(req.id, error),
            }
        }
        "searchTree" => {
            let Some(ref root_path) = req.root_path else {
                return HelperResponse::err(req.id, "searchTree requires rootPath");
            };
            let params = SearchParams {
                root_path,
                query: &req.query,
                limit: req.limit,
                entry_type: req.entry_type.as_deref(),
                use_ignore_files: req.use_ignore_files,
                exclude_patterns: &req.exclude_patterns,
                timeout: Duration::from_millis(req.timeout_ms.max(250)),
            };
            HelperResponse::ok_tree_search(req.id, service.search_tree(&params))
        }
        "searchFiles" => {
            let Some(ref root_path) = req.root_path else {
                return HelperResponse::err(req.id, "searchFiles requires rootPath");
            };
            let params = SearchParams {
                root_path,
                query: &req.query,
                limit: req.limit,
                entry_type: None,
                use_ignore_files: req.use_ignore_files,
                exclude_patterns: &req.exclude_patterns,
                timeout: Duration::from_millis(req.timeout_ms.max(250)),
            };
            let (entries, total) = service.search_files(&params);
            HelperResponse::ok_files_search(req.id, entries, total)
        }
        "invalidateSearch" => {
            service.invalidate_search(req.root_path.as_deref());
            HelperResponse::ok_empty(req.id)
        }
        "checkpoint" => {
            let Some(ref root_path) = req.root_path else {
                return HelperResponse::err(req.id, "checkpoint requires rootPath");
            };
            if req.ref_name.is_empty() {
                return HelperResponse::err(req.id, "checkpoint requires refName");
            }
            if req.message.is_empty() {
                return HelperResponse::err(req.id, "checkpoint requires message");
            }
            match service.checkpoint(root_path, &req.ref_name, &req.message, req.timeout_ms) {
                Ok(outcome) => HelperResponse::ok_checkpoint(req.id, outcome.commit, outcome.tree),
                Err(error) => HelperResponse::err(req.id, error),
            }
        }
        other => HelperResponse::err(req.id, format!("Unknown request kind: {other}")),
    }
}

fn run_daemon() -> ExitCode {
    configure_process_libgit2();
    let service = Arc::new(GitHelperService::new());
    let writer = Arc::new(Mutex::new(io::BufWriter::new(io::stdout())));
    let queue = Arc::new(RequestQueue::new());
    let idle_exit = idle_exit_timeout();
    let in_flight = Arc::new(AtomicUsize::new(0));
    let last_activity = Arc::new(Mutex::new(Instant::now()));

    let mut workers = Vec::with_capacity(MAX_REQUEST_WORKERS);
    for _ in 0..MAX_REQUEST_WORKERS {
        let q_clone = Arc::clone(&queue);
        let svc_clone = Arc::clone(&service);
        let writer_clone = Arc::clone(&writer);
        let in_flight_clone = Arc::clone(&in_flight);
        let last_activity_clone = Arc::clone(&last_activity);
        workers.push(thread::spawn(move || {
            let mut handled: u64 = 0;
            let mut seen_trim_epoch: u64 = 0;
            loop {
                let req = match q_clone.recv(&mut seen_trim_epoch) {
                    WorkerAction::Request(req) => *req,
                    WorkerAction::Trim => {
                        trim_memory();
                        continue;
                    }
                    WorkerAction::Closed => break,
                };
                let _guard = InFlightGuard {
                    in_flight: Arc::clone(&in_flight_clone),
                    last_activity: Arc::clone(&last_activity_clone),
                };
                let heavy = matches!(
                    req.kind.as_str(),
                    "statusBatch"
                        | "checkpoint"
                        | "invalidateSearch"
                        | "searchTree"
                        | "searchFiles"
                );
                let sweep_search = req.kind == "statusBatch";
                let broadcast_trim = req.kind == "invalidateSearch";
                let response = handle_request(&svc_clone, req);
                write_response(&writer_clone, &response);
                drop(response);
                let swept_expired = sweep_search && svc_clone.sweep_expired_search();
                handled += 1;
                if heavy || swept_expired || handled.is_multiple_of(TRIM_EVERY_RESPONSES) {
                    trim_memory();
                }
                if broadcast_trim || swept_expired {
                    seen_trim_epoch = q_clone.request_worker_trim();
                }
            }
        }));
    }

    // The reader lives on its own thread so an idle daemon can retire while
    // stdin stays open: the loop below owns the idle deadline, and returning
    // from `main` ends the blocked reader with the process.
    let (sender, receiver) = mpsc::sync_channel::<Incoming>(MAX_QUEUE_CAPACITY);
    thread::spawn(move || {
        let stdin = io::stdin();
        let mut reader = io::BufReader::new(stdin.lock());
        let mut line_buf = Vec::with_capacity(4096);
        loop {
            line_buf.clear();
            let Ok(n) = reader.read_until(b'\n', &mut line_buf) else {
                return;
            };
            if n == 0 {
                return;
            }
            if line_buf.len() > MAX_LINE_BYTES {
                let _ = sender.send(Incoming::LineTooLong);
                return;
            }
            let Ok(line_str) = std::str::from_utf8(&line_buf) else {
                continue;
            };
            let trimmed = line_str.trim();
            if trimmed.is_empty() {
                continue;
            }
            match serde_json::from_str::<HelperRequest>(trimmed) {
                Ok(req) if req.protocol_version != GIT_HELPER_PROTOCOL_VERSION => {
                    let _ = sender.send(Incoming::ProtocolMismatch(req));
                    return;
                }
                Ok(req) => {
                    if sender.send(Incoming::Request(req)).is_err() {
                        return;
                    }
                }
                Err(err) => {
                    if sender.send(Incoming::InvalidJson(err.to_string())).is_err() {
                        return;
                    }
                }
            }
            // A single burst request can grow the read buffer; keep the
            // resident daemon from holding that capacity for its lifetime (H1).
            if line_buf.capacity() > LINE_BUFFER_RETAIN_BYTES {
                line_buf.shrink_to(LINE_BUFFER_RETAIN_BYTES);
            }
        }
    });

    let exit_code = run_daemon_loop(
        &service,
        &queue,
        &writer,
        &receiver,
        idle_exit,
        &in_flight,
        &last_activity,
    );

    queue.close();
    for w in workers {
        let _ = w.join();
    }
    exit_code
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.as_slice() {
        [flag] if flag == "--hello" => {
            println!("{}", hello_line());
            ExitCode::SUCCESS
        }
        [flag] if flag == "--serve-v3" => run_daemon(),
        [flag] if flag == "--watch-v3" => {
            configure_process_libgit2();
            poracode_git_helper::watch::run()
        }
        [flag] if flag == "--exec-v1" => {
            configure_process_allocator();
            exec_server::run()
        }
        _ => {
            let _ = writeln!(
                io::stderr(),
                "Usage: poracode-git-helper (--hello | --serve-v3 | --watch-v3 | --exec-v1)"
            );
            ExitCode::from(2)
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    fn ping_request(id: u64) -> HelperRequest {
        HelperRequest {
            protocol_version: GIT_HELPER_PROTOCOL_VERSION,
            id,
            kind: "ping".to_owned(),
            paths: Vec::new(),
            detail: poracode_git_helper::protocol::StatusDetail::Full,
            timeout_ms: 1_000,
            max_concurrency: 1,
            root_path: None,
            directory_path: String::new(),
            query: String::new(),
            limit: 1,
            entry_type: None,
            use_ignore_files: true,
            exclude_patterns: Vec::new(),
            ref_name: String::new(),
            message: String::new(),
        }
    }

    #[test]
    fn request_worker_trim_wakes_worker_once_per_epoch_without_blocking_requests_or_close() {
        let queue = Arc::new(RequestQueue::new());
        let q_worker = Arc::clone(&queue);
        let (tx, rx) = mpsc::channel();
        let worker = thread::spawn(move || {
            let mut seen = 0;
            loop {
                match q_worker.recv(&mut seen) {
                    WorkerAction::Trim => {
                        let _ = tx.send("trim");
                    }
                    WorkerAction::Request(_) => {
                        let _ = tx.send("req");
                    }
                    WorkerAction::Closed => {
                        let _ = tx.send("closed");
                        break;
                    }
                }
            }
        });

        // Give the worker thread a moment to block on the empty queue.
        thread::sleep(Duration::from_millis(20));
        queue.request_worker_trim();
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(2)).expect("trim"),
            "trim"
        );

        // Requests still take priority and only one Trim fires for the epoch.
        assert!(queue.send(ping_request(1)));
        assert_eq!(rx.recv_timeout(Duration::from_secs(2)).expect("req"), "req");
        assert!(rx.recv_timeout(Duration::from_millis(40)).is_err());

        queue.close();
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(2)).expect("closed"),
            "closed"
        );
        worker.join().expect("worker join");
    }

    #[test]
    fn daemon_loop_holds_idle_exit_while_in_flight_until_guard_drops() {
        let service = Arc::new(GitHelperService::new());
        let queue = Arc::new(RequestQueue::new());
        let writer = Arc::new(Mutex::new(io::BufWriter::new(Vec::<u8>::new())));
        let (sender, receiver) = mpsc::sync_channel::<Incoming>(8);
        let in_flight = Arc::new(AtomicUsize::new(1));
        let last_activity = Arc::new(Mutex::new(Instant::now()));

        let svc = Arc::clone(&service);
        let q = Arc::clone(&queue);
        let w = Arc::clone(&writer);
        let inf = Arc::clone(&in_flight);
        let act = Arc::clone(&last_activity);
        let (done_tx, done_rx) = mpsc::channel();
        let loop_thread = thread::spawn(move || {
            let code = run_daemon_loop(
                &svc,
                &q,
                &w,
                &receiver,
                Some(Duration::from_millis(20)),
                &inf,
                &act,
            );
            let _ = done_tx.send(code == ExitCode::SUCCESS);
        });

        // Hold an active in-flight guard well past the 20ms idle window: the loop must stay alive.
        let guard = InFlightGuard {
            in_flight: Arc::clone(&in_flight),
            last_activity: Arc::clone(&last_activity),
        };
        assert!(done_rx.recv_timeout(Duration::from_millis(80)).is_err());

        // Sending another request while the previous work completes must be processed, then expire.
        sender
            .send(Incoming::Request(ping_request(7)))
            .expect("send");
        let mut seen = 0;
        let WorkerAction::Request(queued) = queue.recv(&mut seen) else {
            unreachable!("expected queued request");
        };
        let ping_guard = InFlightGuard {
            in_flight: Arc::clone(&in_flight),
            last_activity: Arc::clone(&last_activity),
        };
        assert_eq!(queued.id, 7);

        drop(ping_guard);
        drop(guard);
        assert!(
            done_rx
                .recv_timeout(Duration::from_secs(2))
                .expect("idle exit after guard drop")
        );
        loop_thread.join().expect("loop join");
    }
}
