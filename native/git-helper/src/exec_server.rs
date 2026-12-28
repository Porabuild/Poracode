//! Native `--exec-v1` NDJSON command runner.
//!
//! Each inbound `exec` request runs on its own worker thread so concurrent
//! commands and in-flight `cancel` messages by `id` are supported. On Unix
//! children start in their own process group so timeout, `maxBuffer`, and
//! cancel kills reach the whole process tree (`SIGTERM`, then `SIGKILL`).

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::process::{Command, ExitCode, ExitStatus, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(unix)]
use std::os::unix::process::CommandExt;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;
/// Bounded stderr preview echoed into failure messages. The full `stderr`
/// field stays bounded by the request's `maxBuffer`; only the duplicated copy
/// inside `message` is truncated. Must match `STDERR_MESSAGE_PREVIEW_BYTES`
/// in `src/supervisor/git/gitExecWorkerClient.ts`.
const STDERR_MESSAGE_PREVIEW_BYTES: usize = 4096;
const STDERR_TRUNCATED_MARKER: &str = "... (truncated)";
/// Prefix scanned for a leading `id` when a request line is truncated or
/// otherwise invalid JSON. The client serializes `id` first.
const ID_PREFIX_SCAN_BYTES: usize = 256;
const POLL_INTERVAL: Duration = Duration::from_millis(5);
const KILL_GRACE: Duration = Duration::from_millis(250);

#[derive(Debug, Deserialize)]
struct InboundRequest {
    id: u64,
    kind: String,
    #[serde(default)]
    command: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    cwd: String,
    #[serde(default)]
    env: BTreeMap<String, Option<String>>,
    #[serde(default)]
    timeout: u64,
    #[serde(default, rename = "maxBuffer")]
    max_buffer: u64,
    #[serde(default)]
    input: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExecResponse {
    id: u64,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    signal: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    killed: Option<bool>,
    stdout: String,
    stderr: String,
}

impl ExecResponse {
    fn success(id: u64, stdout: String, stderr: String) -> Self {
        Self {
            id,
            ok: true,
            message: None,
            name: None,
            code: None,
            signal: None,
            killed: None,
            stdout,
            stderr,
        }
    }

    fn failure(id: u64, message: String, stdout: String, stderr: String) -> Self {
        Self {
            id,
            ok: false,
            message: Some(message),
            name: Some("Error".to_string()),
            code: None,
            signal: None,
            killed: None,
            stdout,
            stderr,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum KillReason {
    Timeout,
    MaxBuffer,
    Cancelled,
}

struct ExecShared {
    pid: Mutex<Option<u32>>,
    reason: Mutex<Option<KillReason>>,
    overflow_stream: Mutex<Option<&'static str>>,
}

impl ExecShared {
    fn new() -> Self {
        Self {
            pid: Mutex::new(None),
            reason: Mutex::new(None),
            overflow_stream: Mutex::new(None),
        }
    }

    fn set_pid(&self, pid: u32) {
        let mut guard = match self.pid.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        *guard = Some(pid);
    }

    fn pid(&self) -> Option<u32> {
        match self.pid.lock() {
            Ok(g) => *g,
            Err(p) => *p.into_inner(),
        }
    }

    fn reason(&self) -> Option<KillReason> {
        match self.reason.lock() {
            Ok(g) => *g,
            Err(p) => *p.into_inner(),
        }
    }

    /// Record the first kill reason. Returns `true` when newly recorded.
    fn request_kill(&self, reason: KillReason) -> bool {
        let mut guard = match self.reason.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        if guard.is_none() {
            *guard = Some(reason);
            true
        } else {
            false
        }
    }

    fn note_overflow(&self, stream: &'static str) {
        let mut guard = match self.overflow_stream.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        if guard.is_none() {
            *guard = Some(stream);
        }
    }

    fn overflow_stream(&self) -> Option<&'static str> {
        match self.overflow_stream.lock() {
            Ok(g) => *g,
            Err(p) => *p.into_inner(),
        }
    }
}

fn request_cancel(shared: &ExecShared) {
    if shared.request_kill(KillReason::Cancelled)
        && let Some(pid) = shared.pid()
    {
        kill_process_group(pid, false);
    }
}

#[cfg(unix)]
fn kill_process_group(pid: u32, force: bool) {
    const SIGTERM: i32 = 15;
    const SIGKILL: i32 = 9;
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    let signal = if force { SIGKILL } else { SIGTERM };
    let result = unsafe { kill(-(pid as i32), signal) };
    if result != 0 {
        let _ = unsafe { kill(pid as i32, signal) };
    }
}

#[cfg(windows)]
fn kill_process_group(pid: u32, _force: bool) {
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags(0x0800_0000)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(not(any(unix, windows)))]
fn kill_process_group(pid: u32, force: bool) {
    let signal = if force { "-KILL" } else { "-TERM" };
    let _ = Command::new("kill")
        .args([signal, &format!("-{pid}")])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let _ = Command::new("kill")
        .args([signal, &pid.to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(unix)]
fn signal_name(signal: i32) -> String {
    match signal {
        1 => "SIGHUP".to_string(),
        2 => "SIGINT".to_string(),
        3 => "SIGQUIT".to_string(),
        6 => "SIGABRT".to_string(),
        9 => "SIGKILL".to_string(),
        15 => "SIGTERM".to_string(),
        other => format!("SIG{other}"),
    }
}

#[cfg(unix)]
fn status_signal(status: &ExitStatus) -> Option<String> {
    use std::os::unix::process::ExitStatusExt;
    status.signal().map(signal_name)
}

#[cfg(not(unix))]
fn status_signal(_status: &ExitStatus) -> Option<String> {
    None
}

struct ExecParams {
    id: u64,
    command: String,
    args: Vec<String>,
    cwd: Option<String>,
    env: BTreeMap<String, Option<String>>,
    timeout_ms: u64,
    max_buffer: usize,
    input: Option<String>,
}

fn display_command(params: &ExecParams) -> String {
    if params.args.is_empty() {
        params.command.clone()
    } else {
        format!("{} {}", params.command, params.args.join(" "))
    }
}

/// Stderr echoed into a failure message: at most
/// [`STDERR_MESSAGE_PREVIEW_BYTES`] bytes (cut on a UTF-8 char boundary) plus a
/// `... (truncated)` marker when the full stderr did not fit.
fn stderr_preview(stderr: &str) -> String {
    if stderr.len() <= STDERR_MESSAGE_PREVIEW_BYTES {
        return stderr.to_string();
    }
    let mut end = STDERR_MESSAGE_PREVIEW_BYTES;
    while !stderr.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}{}", &stderr[..end], STDERR_TRUNCATED_MARKER)
}

fn invalid_argument_response(params: &ExecParams, detail: &str) -> ExecResponse {
    let mut response = ExecResponse::failure(
        params.id,
        format!("The argument '{detail}' is invalid: {}", params.command),
        String::new(),
        String::new(),
    );
    response.name = Some("TypeError".to_string());
    response.code = Some(serde_json::Value::String(
        "ERR_INVALID_ARG_VALUE".to_string(),
    ));
    response
}

fn contains_nul(params: &ExecParams) -> Option<&'static str> {
    if params.command.contains('\0') {
        return Some("command");
    }
    if params.args.iter().any(|arg| arg.contains('\0')) {
        return Some("args");
    }
    if params.cwd.as_deref().is_some_and(|cwd| cwd.contains('\0')) {
        return Some("cwd");
    }
    if params.env.iter().any(|(key, value)| {
        key.contains('\0') || value.as_deref().is_some_and(|v| v.contains('\0'))
    }) {
        return Some("env");
    }
    None
}

fn spawn_error_response(params: &ExecParams, error: &io::Error) -> ExecResponse {
    let mut response =
        ExecResponse::failure(params.id, error.to_string(), String::new(), String::new());
    response.killed = Some(false);
    match error.kind() {
        io::ErrorKind::NotFound => {
            response.code = Some(serde_json::Value::String("ENOENT".to_string()));
        }
        io::ErrorKind::PermissionDenied => {
            response.code = Some(serde_json::Value::String("EACCES".to_string()));
        }
        io::ErrorKind::InvalidInput => {
            response.name = Some("TypeError".to_string());
            response.code = Some(serde_json::Value::String(
                "ERR_INVALID_ARG_VALUE".to_string(),
            ));
        }
        _ => {
            if let Some(raw) = error.raw_os_error() {
                response.code = Some(serde_json::Value::from(raw));
            }
        }
    }
    response
}

fn spawn_reader<R>(
    mut reader: R,
    shared: Arc<ExecShared>,
    pid: u32,
    max_buffer: usize,
    stream_name: &'static str,
) -> (Arc<Mutex<Vec<u8>>>, thread::JoinHandle<()>)
where
    R: Read + Send + 'static,
{
    let buffer = Arc::new(Mutex::new(Vec::new()));
    let buffer_clone = Arc::clone(&buffer);
    let handle = thread::spawn(move || {
        let mut chunk = [0_u8; 8192];
        let mut total_seen: usize = 0;
        loop {
            match reader.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    total_seen = total_seen.saturating_add(n);
                    {
                        let mut guard = match buffer_clone.lock() {
                            Ok(g) => g,
                            Err(p) => p.into_inner(),
                        };
                        if guard.len() < max_buffer {
                            let room = max_buffer - guard.len();
                            let take = room.min(n);
                            guard.extend_from_slice(&chunk[..take]);
                        }
                    }
                    if total_seen > max_buffer && shared.request_kill(KillReason::MaxBuffer) {
                        shared.note_overflow(stream_name);
                        kill_process_group(pid, false);
                    }
                }
                Err(_) => break,
            }
        }
    });
    (buffer, handle)
}

fn dummy_reader() -> (Arc<Mutex<Vec<u8>>>, thread::JoinHandle<()>) {
    (Arc::new(Mutex::new(Vec::new())), thread::spawn(|| {}))
}

fn buffer_string(buffer: &Arc<Mutex<Vec<u8>>>) -> String {
    let guard = match buffer.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    String::from_utf8_lossy(&guard).into_owned()
}

fn execute(params: ExecParams, shared: Arc<ExecShared>) -> ExecResponse {
    if let Some(detail) = contains_nul(&params) {
        return invalid_argument_response(&params, detail);
    }

    let mut command = Command::new(&params.command);
    command
        .args(&params.args)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (key, value) in &params.env {
        if let Some(value) = value {
            command.env(key, value);
        }
    }
    if let Some(cwd) = &params.cwd
        && !cwd.is_empty()
    {
        command.current_dir(cwd);
    }
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return spawn_error_response(&params, &error),
    };
    let pid = child.id();
    shared.set_pid(pid);

    let (stdout_buffer, stdout_handle) = match child.stdout.take() {
        Some(stdout) => spawn_reader(
            stdout,
            Arc::clone(&shared),
            pid,
            params.max_buffer,
            "stdout",
        ),
        None => dummy_reader(),
    };
    let (stderr_buffer, stderr_handle) = match child.stderr.take() {
        Some(stderr) => spawn_reader(
            stderr,
            Arc::clone(&shared),
            pid,
            params.max_buffer,
            "stderr",
        ),
        None => dummy_reader(),
    };

    let stdin_handle = match (params.input.clone(), child.stdin.take()) {
        (Some(input), Some(mut stdin)) => Some(thread::spawn(move || {
            let _ = stdin.write_all(input.as_bytes());
            let _ = stdin.flush();
        })),
        (_, stdin) => {
            drop(stdin);
            None
        }
    };

    let timeout_at = if params.timeout_ms > 0 {
        Some(Instant::now() + Duration::from_millis(params.timeout_ms))
    } else {
        None
    };
    let mut term_sent_for: Option<KillReason> = None;
    let mut kill_deadline: Option<Instant> = None;

    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {}
            Err(error) => {
                let _ = child.kill();
                let _ = stdout_handle.join();
                let _ = stderr_handle.join();
                if let Some(handle) = stdin_handle {
                    let _ = handle.join();
                }
                let mut response = spawn_error_response(&params, &error);
                response.stdout = buffer_string(&stdout_buffer);
                response.stderr = buffer_string(&stderr_buffer);
                response.message = Some(format!("Failed to wait for command: {error}"));
                return response;
            }
        }

        let now = Instant::now();
        if term_sent_for.is_none() {
            let reason =
                shared
                    .reason()
                    .or(if timeout_at.is_some_and(|deadline| now >= deadline) {
                        let _ = shared.request_kill(KillReason::Timeout);
                        shared.reason()
                    } else {
                        None
                    });
            if let Some(reason) = reason {
                kill_process_group(pid, false);
                term_sent_for = Some(reason);
                kill_deadline = Some(now + KILL_GRACE);
            }
        }
        if let Some(deadline) = kill_deadline
            && now >= deadline
        {
            kill_process_group(pid, true);
            kill_deadline = None;
        }
        thread::sleep(POLL_INTERVAL);
    };

    let _ = stdout_handle.join();
    let _ = stderr_handle.join();
    if let Some(handle) = stdin_handle {
        let _ = handle.join();
    }

    let stdout = buffer_string(&stdout_buffer);
    let stderr = buffer_string(&stderr_buffer);
    let id = params.id;

    match shared.reason() {
        Some(KillReason::MaxBuffer) => {
            let stream = shared.overflow_stream().unwrap_or("stdout");
            let mut response = ExecResponse::failure(
                id,
                format!("{stream} maxBuffer length exceeded"),
                stdout,
                stderr,
            );
            response.code = Some(serde_json::Value::String(
                "ERR_CHILD_PROCESS_STDIO_MAXBUFFER".to_string(),
            ));
            response.signal = Some("SIGTERM".to_string());
            response.killed = Some(true);
            response
        }
        Some(KillReason::Timeout) => {
            let mut response = ExecResponse::failure(
                id,
                format!(
                    "Command timed out after {} ms: {}",
                    params.timeout_ms,
                    display_command(&params)
                ),
                stdout,
                stderr,
            );
            response.signal = Some("SIGTERM".to_string());
            response.killed = Some(true);
            response
        }
        Some(KillReason::Cancelled) => {
            let mut response = ExecResponse::failure(
                id,
                "Command was killed by SIGTERM".to_string(),
                stdout,
                stderr,
            );
            response.signal = Some("SIGTERM".to_string());
            response.killed = Some(true);
            response
        }
        None => {
            if status.success() {
                ExecResponse::success(id, stdout, stderr)
            } else if let Some(code) = status.code() {
                let mut message = format!("Command failed: {}", display_command(&params));
                if !stderr.is_empty() {
                    message.push('\n');
                    message.push_str(&stderr_preview(&stderr));
                }
                let mut response = ExecResponse::failure(id, message, stdout, stderr);
                response.code = Some(serde_json::Value::from(code));
                response
            } else if let Some(signal) = status_signal(&status) {
                let mut response = ExecResponse::failure(
                    id,
                    format!("Command was killed by {signal}"),
                    stdout,
                    stderr,
                );
                response.signal = Some(signal);
                response.killed = Some(true);
                response
            } else {
                ExecResponse::failure(
                    id,
                    format!("Command failed: {}", display_command(&params)),
                    stdout,
                    stderr,
                )
            }
        }
    }
}

fn write_response<W: Write>(writer: &Arc<Mutex<BufWriter<W>>>, response: &ExecResponse) {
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

/// Best-effort id for a request line. A line truncated at `MAX_LINE_BYTES` is
/// not valid JSON, so fall back to scanning the leading bytes the client
/// writes first; replying id 0 would leave the caller waiting on a response it
/// cannot match.
fn extract_id(line: &[u8]) -> u64 {
    if let Ok(value) = serde_json::from_slice::<serde_json::Value>(line)
        && let Some(id) = value.get("id").and_then(serde_json::Value::as_u64)
    {
        return id;
    }
    extract_id_prefix(line).unwrap_or(0)
}

/// Scan a bounded prefix for `"id":<digits>`; undecipherable lines yield
/// `None` so the caller can still reject them safely as id 0.
fn extract_id_prefix(line: &[u8]) -> Option<u64> {
    let head = &line[..line.len().min(ID_PREFIX_SCAN_BYTES)];
    let mut cursor = 0;
    while cursor + 4 <= head.len() {
        let offset = head[cursor..]
            .windows(4)
            .position(|window| window == b"\"id\"")?;
        let token = cursor + offset;
        let mut index = token + 4;
        cursor = token + 1;
        while index < head.len() && head[index].is_ascii_whitespace() {
            index += 1;
        }
        if head.get(index) != Some(&b':') {
            continue;
        }
        index += 1;
        while index < head.len() && head[index].is_ascii_whitespace() {
            index += 1;
        }
        let start = index;
        while index < head.len() && head[index].is_ascii_digit() {
            index += 1;
        }
        let digits = &head[start..index];
        if digits.is_empty() {
            continue;
        }
        let mut value: u64 = 0;
        for digit in digits {
            value = value
                .checked_mul(10)?
                .checked_add(u64::from(*digit - b'0'))?;
        }
        return Some(value);
    }
    None
}

/// Bounded line reader for the `--exec-v1` loop. `BufReader::read_until`
/// would buffer an arbitrarily long line before the cap check, so lines are
/// assembled here from `fill_buf` chunks: once a line passes
/// `MAX_LINE_BYTES` the rest is drained to its newline (retaining only the
/// bytes seen, for `extract_id`) and the caller fails just that request and
/// keeps serving. Bytes past the newline stay buffered for the next line.
struct LineReader<R: BufRead> {
    inner: R,
    /// Leftover bytes past the last newline, seeded into the next line.
    pending: Vec<u8>,
}

impl<R: BufRead> LineReader<R> {
    fn new(inner: R) -> Self {
        LineReader {
            inner,
            pending: Vec::new(),
        }
    }

    /// Next line as `(bytes, oversized)`; `None` at EOF with nothing read.
    fn next_line(&mut self) -> Option<(Vec<u8>, bool)> {
        let mut line = std::mem::take(&mut self.pending);
        let mut oversized = line.len() > MAX_LINE_BYTES;
        // A pending tail with no newline yet still needs more input; a
        // pending tail that is itself a complete line returns immediately.
        if let Some(newline) = line.iter().position(|b| *b == b'\n') {
            let tail = line.split_off(newline + 1);
            if !oversized {
                oversized = line.len() > MAX_LINE_BYTES;
            }
            self.pending = tail;
            return Some((line, oversized));
        }
        loop {
            let available = match self.inner.fill_buf() {
                Ok(bytes) => bytes,
                Err(_) => {
                    return if line.is_empty() && !oversized {
                        None
                    } else {
                        Some((line, oversized))
                    };
                }
            };
            if available.is_empty() {
                return if line.is_empty() && !oversized {
                    None
                } else {
                    Some((line, oversized))
                };
            }
            if let Some(newline) = available.iter().position(|b| *b == b'\n') {
                if !oversized {
                    line.extend_from_slice(&available[..=newline]);
                    if line.len() > MAX_LINE_BYTES {
                        oversized = true;
                    }
                }
                // Consume only through the newline; bytes past it stay in
                // the inner buffer for the next line (no stash needed).
                self.inner.consume(newline + 1);
                return Some((line, oversized));
            }
            let chunk = available.to_vec();
            let consumed = chunk.len();
            self.inner.consume(consumed);
            if !oversized {
                line.extend_from_slice(&chunk);
                if line.len() > MAX_LINE_BYTES {
                    oversized = true;
                }
            }
        }
    }
}

/// The error response for one oversized request line.
fn oversized_line_response(seen: &[u8]) -> ExecResponse {
    ExecResponse::failure(
        extract_id(seen),
        format!("Request line exceeded {MAX_LINE_BYTES} bytes."),
        String::new(),
        String::new(),
    )
}

/// Drop completed exec threads from the bookkeeping vector. Their responses
/// are already written and flushed, so the handle is only retained for the
/// final EOF drain; without pruning the vector grows by one entry per exec for
/// the lifetime of the helper.
fn prune_finished(handles: &mut Vec<thread::JoinHandle<()>>) {
    handles.retain(|handle| !handle.is_finished());
}

/// Run the `--exec-v1` NDJSON loop until stdin EOF.
pub fn run() -> ExitCode {
    let stdin = io::stdin();
    run_streams(BufReader::new(stdin.lock()), io::stdout())
}

/// Stream-generic loop body shared by [`run`] and the pipe regression test.
fn run_streams<R, W>(input: R, output: W) -> ExitCode
where
    R: BufRead,
    W: Write + Send + 'static,
{
    let writer = Arc::new(Mutex::new(BufWriter::new(output)));
    let registry: Arc<Mutex<HashMap<u64, Arc<ExecShared>>>> = Arc::new(Mutex::new(HashMap::new()));

    let mut reader = LineReader::new(input);
    let mut handles: Vec<thread::JoinHandle<()>> = Vec::new();

    while let Some((line_buf, oversized)) = reader.next_line() {
        prune_finished(&mut handles);
        if oversized {
            // One oversized line must not kill the helper for every other
            // client: fail just this request and keep serving.
            let _ = writeln!(
                io::stderr(),
                "[poracode-git-helper] request line exceeded {MAX_LINE_BYTES} bytes; drained"
            );
            let response = oversized_line_response(&line_buf);
            write_response(&writer, &response);
            continue;
        }
        let trimmed: &[u8] = {
            let mut start = 0;
            while start < line_buf.len() && line_buf[start].is_ascii_whitespace() {
                start += 1;
            }
            let mut end = line_buf.len();
            while end > start && line_buf[end - 1].is_ascii_whitespace() {
                end -= 1;
            }
            &line_buf[start..end]
        };
        if trimmed.is_empty() {
            continue;
        }
        let request: InboundRequest = match serde_json::from_slice(trimmed) {
            Ok(request) => request,
            Err(error) => {
                let response = ExecResponse::failure(
                    extract_id(trimmed),
                    format!("Invalid request JSON: {error}"),
                    String::new(),
                    String::new(),
                );
                write_response(&writer, &response);
                continue;
            }
        };

        match request.kind.as_str() {
            "exec" => {
                let shared = Arc::new(ExecShared::new());
                {
                    let mut guard = match registry.lock() {
                        Ok(g) => g,
                        Err(p) => p.into_inner(),
                    };
                    guard.insert(request.id, Arc::clone(&shared));
                }
                let max_buffer = match usize::try_from(request.max_buffer) {
                    Ok(value) => value,
                    Err(_) => usize::MAX,
                };
                let params = ExecParams {
                    id: request.id,
                    command: request.command,
                    args: request.args,
                    cwd: if request.cwd.is_empty() {
                        None
                    } else {
                        Some(request.cwd)
                    },
                    env: request.env,
                    timeout_ms: request.timeout,
                    max_buffer,
                    input: request.input,
                };
                let writer_clone = Arc::clone(&writer);
                let registry_clone = Arc::clone(&registry);
                let shared_clone = Arc::clone(&shared);
                handles.push(thread::spawn(move || {
                    let response = execute(params, Arc::clone(&shared_clone));
                    {
                        let mut guard = match registry_clone.lock() {
                            Ok(g) => g,
                            Err(p) => p.into_inner(),
                        };
                        guard.remove(&response.id);
                    }
                    write_response(&writer_clone, &response);
                }));
            }
            "cancel" => {
                let shared = {
                    let guard = match registry.lock() {
                        Ok(g) => g,
                        Err(p) => p.into_inner(),
                    };
                    guard.get(&request.id).cloned()
                };
                if let Some(shared) = shared {
                    request_cancel(&shared);
                }
            }
            other => {
                let response = ExecResponse::failure(
                    request.id,
                    format!("Unknown request kind: {other}"),
                    String::new(),
                    String::new(),
                );
                write_response(&writer, &response);
            }
        }
    }

    // Drain in-flight exec threads so responses queued just before stdin EOF
    // are written before the process exits.
    for handle in handles {
        let _ = handle.join();
    }
    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base_env() -> BTreeMap<String, Option<String>> {
        let mut env = BTreeMap::new();
        if let Ok(path) = std::env::var("PATH") {
            env.insert("PATH".to_string(), Some(path));
        }
        env
    }

    fn current_cwd() -> Option<String> {
        match std::env::current_dir() {
            Ok(path) => Some(path.to_string_lossy().into_owned()),
            Err(_) => None,
        }
    }

    fn params(command: &str, args: &[&str]) -> ExecParams {
        ExecParams {
            id: 1,
            command: command.to_string(),
            args: args.iter().map(|arg| (*arg).to_string()).collect(),
            cwd: current_cwd(),
            env: base_env(),
            timeout_ms: 5_000,
            max_buffer: 1024 * 1024,
            input: None,
        }
    }

    fn run_params(request: ExecParams) -> ExecResponse {
        execute(request, Arc::new(ExecShared::new()))
    }

    #[test]
    fn git_version_succeeds() {
        let response = run_params(params("git", &["--version"]));
        assert!(response.ok, "expected success, got: {response:?}");
        assert!(
            response.stdout.contains("git version"),
            "unexpected stdout: {}",
            response.stdout
        );
    }

    #[test]
    fn git_stdin_is_plumbed_to_hash_object() {
        let mut request = params("git", &["hash-object", "--stdin"]);
        request.input = Some("poracode-worker-git-check\n".to_string());
        let response = run_params(request);
        assert!(response.ok, "expected success, got: {response:?}");
        let hash = response.stdout.trim();
        assert_eq!(hash.len(), 40);
        assert!(hash.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn nonzero_exit_captures_code_and_stderr() {
        let response = run_params(params("git", &["poracode-invalid-subcommand"]));
        assert!(!response.ok);
        assert!(response.code.is_some());
        assert!(
            response.stderr.contains("not a git command"),
            "unexpected stderr: {}",
            response.stderr
        );
    }

    #[cfg(unix)]
    #[test]
    fn stdin_echo_round_trips_through_cat() {
        let mut request = params("cat", &[]);
        request.input = Some("hello-stdin\n".to_string());
        let response = run_params(request);
        assert!(response.ok, "expected success, got: {response:?}");
        assert_eq!(response.stdout, "hello-stdin\n");
    }

    #[cfg(unix)]
    #[test]
    fn nonzero_sh_exit_captures_stderr() {
        let response = run_params(params("sh", &["-c", "printf oops >&2; exit 3"]));
        assert!(!response.ok);
        assert_eq!(response.code, Some(serde_json::Value::from(3)));
        assert_eq!(response.stderr, "oops");
    }

    #[test]
    fn stderr_preview_passes_short_stderr_through() {
        assert_eq!(stderr_preview("oops"), "oops");
        assert_eq!(
            stderr_preview(&"a".repeat(STDERR_MESSAGE_PREVIEW_BYTES)),
            "a".repeat(STDERR_MESSAGE_PREVIEW_BYTES)
        );
    }

    #[test]
    fn stderr_preview_truncates_on_a_char_boundary() {
        let truncated = stderr_preview(&"a".repeat(STDERR_MESSAGE_PREVIEW_BYTES + 1));
        assert_eq!(
            truncated.len(),
            STDERR_MESSAGE_PREVIEW_BYTES + STDERR_TRUNCATED_MARKER.len()
        );
        assert!(truncated.ends_with(STDERR_TRUNCATED_MARKER));

        // '€' is 3 bytes; a 4096-byte cut must back off to 4095.
        let preview = stderr_preview(&"€".repeat(2000));
        assert_eq!(
            preview.len(),
            STDERR_MESSAGE_PREVIEW_BYTES - 1 + STDERR_TRUNCATED_MARKER.len()
        );
        assert!(preview.ends_with(STDERR_TRUNCATED_MARKER));
    }

    #[cfg(unix)]
    #[test]
    fn large_stderr_is_truncated_in_message_but_kept_in_field() {
        let script = format!("printf %s \"{}\" >&2; exit 7", "a".repeat(5000));
        let response = run_params(params("sh", &["-c", &script]));
        assert!(!response.ok);
        assert_eq!(response.code, Some(serde_json::Value::from(7)));
        // The stderr field keeps the full output bounded by maxBuffer...
        assert_eq!(response.stderr.len(), 5000);
        // ...while the message copy is preview-bounded.
        let message = response.message.as_deref().unwrap_or_default();
        let echoed = message.rsplit('\n').next().unwrap_or_default();
        assert_eq!(
            echoed,
            format!(
                "{}{}",
                "a".repeat(STDERR_MESSAGE_PREVIEW_BYTES),
                STDERR_TRUNCATED_MARKER
            )
        );
    }

    #[cfg(unix)]
    #[test]
    fn env_values_are_applied_after_clearing() {
        let mut request = params("sh", &["-c", "printf %s \"$PORACODE_TEST_VALUE\""]);
        request.env.insert(
            "PORACODE_TEST_VALUE".to_string(),
            Some("present".to_string()),
        );
        request
            .env
            .insert("PORACODE_TEST_REMOVED".to_string(), None);
        let response = run_params(request);
        assert!(response.ok, "expected success, got: {response:?}");
        assert_eq!(response.stdout, "present");
    }

    #[cfg(unix)]
    #[test]
    fn timeout_kills_sleeping_child() {
        let mut request = params("sleep", &["5"]);
        request.timeout_ms = 200;
        let started = Instant::now();
        let response = run_params(request);
        assert!(started.elapsed() < Duration::from_secs(3));
        assert!(!response.ok);
        assert_eq!(response.killed, Some(true));
        assert_eq!(response.signal.as_deref(), Some("SIGTERM"));
    }

    #[cfg(unix)]
    #[test]
    fn max_buffer_kills_chatty_child() {
        let mut request = params("sh", &["-c", "while true; do printf xxxxxxxx; done"]);
        request.max_buffer = 1024;
        let started = Instant::now();
        let response = run_params(request);
        assert!(started.elapsed() < Duration::from_secs(3));
        assert!(!response.ok);
        assert_eq!(
            response.code,
            Some(serde_json::Value::String(
                "ERR_CHILD_PROCESS_STDIO_MAXBUFFER".to_string()
            ))
        );
        assert_eq!(response.killed, Some(true));
        assert!(response.stdout.len() <= 1024);
    }

    #[cfg(unix)]
    #[test]
    fn cancel_kills_in_flight_child() -> Result<(), Box<dyn std::error::Error>> {
        let mut request = params("sleep", &["5"]);
        request.timeout_ms = 10_000;
        let shared = Arc::new(ExecShared::new());
        let shared_clone = Arc::clone(&shared);
        let handle = thread::spawn(move || execute(request, shared_clone));
        thread::sleep(Duration::from_millis(150));
        request_cancel(&shared);
        let response = match handle.join() {
            Ok(response) => response,
            Err(_) => return Err("exec thread panicked".into()),
        };
        assert!(!response.ok);
        assert_eq!(response.killed, Some(true));
        assert_eq!(response.signal.as_deref(), Some("SIGTERM"));
        Ok(())
    }

    #[test]
    fn nul_argument_is_rejected_like_node() {
        let response = run_params(params("git", &["bad\0argument"]));
        assert!(!response.ok);
        assert_eq!(response.name.as_deref(), Some("TypeError"));
        assert_eq!(
            response.code,
            Some(serde_json::Value::String(
                "ERR_INVALID_ARG_VALUE".to_string()
            ))
        );
        assert_eq!(response.stdout, "");
        assert_eq!(response.stderr, "");
    }

    #[test]
    fn streamed_oversized_request_keeps_its_id_and_serves_the_next_line()
    -> Result<(), Box<dyn std::error::Error>> {
        use std::sync::Mutex as StdMutex;

        #[derive(Clone)]
        struct SharedWriter(Arc<StdMutex<Vec<u8>>>);

        impl Write for SharedWriter {
            fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
                match self.0.lock() {
                    Ok(mut guard) => guard.extend_from_slice(bytes),
                    Err(poisoned) => poisoned.into_inner().extend_from_slice(bytes),
                }
                Ok(bytes.len())
            }

            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        let captured = Arc::new(StdMutex::new(Vec::new()));
        let (reader, mut request_pipe) = io::pipe()?;
        let server = thread::spawn({
            let captured = Arc::clone(&captured);
            move || run_streams(BufReader::new(reader), SharedWriter(captured))
        });

        // A real pipe delivers the line in smaller chunks than a Cursor, so the
        // reader truncates it and only a prefix reaches `extract_id`.
        let oversized = format!(
            "{{\"id\":4242,\"kind\":\"exec\",\"command\":\"{}\"}}\n",
            "x".repeat(MAX_LINE_BYTES + 64)
        );
        for chunk in oversized.as_bytes().chunks(32 * 1024) {
            request_pipe.write_all(chunk)?;
        }
        let follow_up = serde_json::json!({
            "id": 7,
            "kind": "exec",
            "command": "git",
            "args": ["--version"],
            "env": base_env(),
            "maxBuffer": 1024 * 1024,
        })
        .to_string();
        request_pipe.write_all(follow_up.as_bytes())?;
        request_pipe.write_all(b"\n")?;
        drop(request_pipe);

        let exit = server.join().map_err(|_| "exec server panicked")?;
        assert!(matches!(exit, ExitCode::SUCCESS));

        let output = match captured.lock() {
            Ok(guard) => guard.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        };
        let responses: Vec<serde_json::Value> = String::from_utf8_lossy(&output)
            .lines()
            .filter(|line| !line.is_empty())
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect();
        assert_eq!(responses.len(), 2, "expected two responses: {responses:?}");

        let oversized_response = &responses[0];
        assert_eq!(
            oversized_response
                .get("id")
                .and_then(serde_json::Value::as_u64),
            Some(4242),
            "oversized response must carry the request's real id"
        );
        assert_eq!(
            oversized_response
                .get("ok")
                .and_then(serde_json::Value::as_bool),
            Some(false)
        );
        assert!(
            oversized_response
                .get("message")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .contains("exceeded")
        );

        let follow_up_response = &responses[1];
        assert_eq!(
            follow_up_response
                .get("id")
                .and_then(serde_json::Value::as_u64),
            Some(7)
        );
        assert_eq!(
            follow_up_response
                .get("ok")
                .and_then(serde_json::Value::as_bool),
            Some(true)
        );
        assert!(
            follow_up_response
                .get("stdout")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .contains("git version")
        );
        Ok(())
    }

    #[test]
    fn oversized_line_is_drained_and_reported_by_id() {
        use std::io::Cursor;
        let long_line = format!(
            "{{\"id\":42,\"kind\":\"exec\",\"command\":\"{}\"}}",
            "x".repeat(MAX_LINE_BYTES + 64)
        );
        let payload = format!("{long_line}\nNEXT\n");
        let mut reader = LineReader::new(BufReader::new(Cursor::new(payload.into_bytes())));
        let (line, oversized) = reader.next_line().unwrap_or_default();
        assert!(oversized);
        let response = oversized_line_response(&line);
        assert_eq!(response.id, 42);
        assert!(!response.ok);
        assert!(
            response
                .message
                .as_deref()
                .unwrap_or_default()
                .contains("exceeded")
        );
        // The next line survived the drain untouched.
        let (next, next_oversized) = reader.next_line().unwrap_or_default();
        assert!(!next_oversized);
        assert_eq!(next, b"NEXT\n");
    }

    #[test]
    fn finished_exec_handles_are_pruned_while_live_ones_remain() {
        use std::sync::mpsc;

        let mut handles = Vec::new();
        for _ in 0..3 {
            handles.push(thread::spawn(|| {}));
        }
        while handles.iter().any(|handle| !handle.is_finished()) {
            thread::yield_now();
        }
        prune_finished(&mut handles);
        assert!(handles.is_empty(), "finished handles must not accumulate");

        let (release, wait) = mpsc::channel::<()>();
        handles.push(thread::spawn(move || {
            let _ = wait.recv();
        }));
        prune_finished(&mut handles);
        assert_eq!(handles.len(), 1, "in-flight handles survive the prune");
        let _ = release.send(());
        for handle in handles {
            let _ = handle.join();
        }
    }
}
