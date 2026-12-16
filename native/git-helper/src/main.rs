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

use poracode_git_helper::protocol::{
    GIT_HELPER_PROTOCOL_VERSION, HELLO_HELPER, HelperRequest, HelperResponse,
};
use poracode_git_helper::search::SearchParams;
use poracode_git_helper::service::GitHelperService;
use std::collections::VecDeque;
use std::io::{self, BufRead, Write};
use std::process::ExitCode;
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread;
use std::time::Duration;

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

struct RequestQueue {
    state: Mutex<(VecDeque<HelperRequest>, bool)>,
    not_empty: Condvar,
    not_full: Condvar,
}

impl RequestQueue {
    fn new() -> Self {
        Self {
            state: Mutex::new((VecDeque::with_capacity(MAX_QUEUE_CAPACITY), false)),
            not_empty: Condvar::new(),
            not_full: Condvar::new(),
        }
    }

    fn send(&self, req: HelperRequest) -> bool {
        let mut guard = match self.state.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        while guard.0.len() >= MAX_QUEUE_CAPACITY && !guard.1 {
            guard = match self.not_full.wait(guard) {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
        }
        if guard.1 {
            return false;
        }
        guard.0.push_back(req);
        self.not_empty.notify_one();
        true
    }

    fn recv(&self) -> Option<HelperRequest> {
        let mut guard = match self.state.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        loop {
            if let Some(req) = guard.0.pop_front() {
                self.not_full.notify_one();
                return Some(req);
            }
            if guard.1 {
                return None;
            }
            guard = match self.not_empty.wait(guard) {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
        }
    }

    fn close(&self) {
        let mut guard = match self.state.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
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

fn write_response(writer: &Mutex<io::BufWriter<io::Stdout>>, response: &HelperResponse) {
    let Ok(serialized) = serde_json::to_string(response) else {
        return;
    };
    let mut guard = match writer.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    let _ = guard.write_all(serialized.as_bytes());
    let _ = guard.write_all(b"\n");
    let _ = guard.flush();
}

/// Return freed allocator pages to the OS after a burst (H1). glibc exposes
/// `malloc_trim`; Apple malloc and the Windows CRT release large freed regions
/// lazily through madvise/VirtualFree and expose no safe equivalent, so there
/// the dropped caches and shrunk reusable buffers are the whole trim.
fn trim_memory() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        unsafe extern "C" {
            fn malloc_trim(pad: usize) -> i32;
        }
        // SAFETY: malloc_trim only asks the process allocator to release free
        // heap pages; it touches no Rust state and is safe with live pointers.
        unsafe {
            malloc_trim(0);
        }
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
    let service = Arc::new(GitHelperService::new());
    let writer = Arc::new(Mutex::new(io::BufWriter::new(io::stdout())));
    let queue = Arc::new(RequestQueue::new());
    let idle_exit = idle_exit_timeout();

    let mut workers = Vec::with_capacity(MAX_REQUEST_WORKERS);
    for _ in 0..MAX_REQUEST_WORKERS {
        let q_clone = Arc::clone(&queue);
        let svc_clone = Arc::clone(&service);
        let writer_clone = Arc::clone(&writer);
        workers.push(thread::spawn(move || {
            let mut handled: u64 = 0;
            while let Some(req) = q_clone.recv() {
                let response = handle_request(&svc_clone, req);
                write_response(&writer_clone, &response);
                handled += 1;
                if handled.is_multiple_of(TRIM_EVERY_RESPONSES) {
                    trim_memory();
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

    let mut exit_code = ExitCode::SUCCESS;
    loop {
        let incoming = match idle_exit {
            Some(idle) => match receiver.recv_timeout(idle) {
                Ok(incoming) => incoming,
                Err(mpsc::RecvTimeoutError::Timeout | mpsc::RecvTimeoutError::Disconnected) => {
                    break;
                }
            },
            None => match receiver.recv() {
                Ok(incoming) => incoming,
                Err(_) => break,
            },
        };
        match incoming {
            Incoming::Request(req) => {
                if !queue.send(req) {
                    break;
                }
            }
            Incoming::InvalidJson(err) => {
                let resp = HelperResponse::err(0, format!("Invalid request JSON: {err}"));
                write_response(&writer, &resp);
            }
            Incoming::ProtocolMismatch(req) => {
                let resp = handle_request(&service, req);
                write_response(&writer, &resp);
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
        [flag] if flag == "--watch-v3" => poracode_git_helper::watch::run(),
        [flag] if flag == "--exec-v1" => exec_server::run(),
        _ => {
            let _ = writeln!(
                io::stderr(),
                "Usage: poracode-git-helper (--hello | --serve-v3 | --watch-v3 | --exec-v1)"
            );
            ExitCode::from(2)
        }
    }
}
