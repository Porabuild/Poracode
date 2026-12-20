//! Framed, native process transport used by the shared provider runtimes.
//!
//! Provider child ownership, stdio framing, and JSON validation live here.
//! Codex request correlation and deadlines also live here; the host retains
//! application-level multiplexing across Codex channels. One helper instance
//! owns one provider process and uses `poracode-framing` for host IPC.

use std::collections::{BTreeMap, HashMap};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine as _;
use poracode_framing::{FrameLimit, encode_json_frame};
use serde_json::{Value, json};

const PROTOCOL_VERSION: u64 = 1;
const DEFAULT_MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
const DEFAULT_MAX_TRANSPORT_FRAME_BYTES: usize = DEFAULT_MAX_FRAME_BYTES + 1024;
const CODEX_MAX_FRAME_BYTES: usize = MAX_PROVIDER_INPUT_BYTES + 1024;
const ACP_MAX_LINE_BYTES: usize = 64 * 1024 * 1024 + 64 * 1024;
const MAX_PROVIDER_INPUT_BYTES: usize = 64 * 1024 * 1024 + 64 * 1024;
// A single ACP message can hold a large diff. A slow consumer must
// backpressure the provider instead of retaining a queue of these messages.
const EVENT_QUEUE_CAPACITY: usize = 1;

// Provider-specific validation and correlation stay in their respective
// registries. The transport owns a single queue, deadline and cleanup loop.
enum ProviderRpc {
    Muse(crate::muse_rpc::MuseRpcRegistry),
    Pi(crate::pi_rpc::PiRpcRegistry),
}

impl ProviderRpc {
    fn for_command(provider: &str, command: &Value) -> Option<Self> {
        match provider {
            "muse" if command.get("msp").is_some() => Some(Self::Muse(Default::default())),
            "pi" if command.get("pi").is_some() => Some(Self::Pi(Default::default())),
            _ => None,
        }
    }
    fn next_deadline(&self) -> Option<Instant> {
        match self {
            Self::Muse(m) => m.next_deadline(),
            Self::Pi(p) => p.next_deadline(),
        }
    }
    fn timeouts(&mut self, now: Instant) -> Vec<Value> {
        match self {
            Self::Muse(m) => m.timeouts(now),
            Self::Pi(p) => p.timeouts(now),
        }
    }
    fn outbound(&mut self, command: &Value, now: Instant) -> Result<Option<Value>, String> {
        match self {
            Self::Muse(m) => m.outbound(command, now),
            Self::Pi(p) => p.outbound(command, now),
        }
    }
    fn translate(
        &mut self,
        classification: &str,
        raw: Value,
        now: Instant,
    ) -> Result<Option<Value>, String> {
        match self {
            Self::Muse(m) => m.translate(classification, raw, now),
            Self::Pi(p) => Ok(p.translate(classification, raw, now)),
        }
    }
}

enum Event {
    Host(Value),
    Written(u64),
    Message(&'static str, Vec<u8>),
    CodexResponse { id: Option<String>, raw: Vec<u8> },
    AcpResponse { id: String, raw: Vec<u8> },
    RpcFrame(&'static str, Value),
    ParseError,
    RawOutput(&'static str, Vec<u8>),
    Stderr(String),
    StdoutClosed,
    StderrClosed,
    ProcessExit(Option<i32>, Option<String>),
    ChildError(String),
    HostClosed,
}

enum StdinCommand {
    Write {
        write_id: u64,
        bytes: Vec<u8>,
    },
    ProtocolError(Vec<u8>),
    CodexRequest {
        bytes: Vec<u8>,
        cancelled: Arc<AtomicBool>,
        reservation: CodexInputReservation,
    },
    End,
}

struct PendingCodexRequest {
    call_id: String,
    channel_id: String,
    method: String,
    deadline: Instant,
    cancelled: Arc<AtomicBool>,
}

const MAX_PENDING_CODEX_REQUESTS: usize = 1024;
const MAX_PENDING_CODEX_INPUT_BYTES: usize = MAX_PROVIDER_INPUT_BYTES;
const MAX_CODEX_CHANNEL_ID_BYTES: usize = 256;
const MAX_CODEX_REQUEST_ID_BYTES: usize = 128;
const MAX_CODEX_REQUEST_TIMEOUT_MS: u64 = 24 * 60 * 60 * 1000;
const MAX_ONE_SHOT_TIMEOUT_MS: u64 = 24 * 60 * 60 * 1000;
const ONE_SHOT_TIMEOUT_KILL_GRACE: Duration = Duration::from_secs(2);

struct CodexInputBudget {
    reserved_bytes: AtomicUsize,
}

impl CodexInputBudget {
    fn new() -> Self {
        Self {
            reserved_bytes: AtomicUsize::new(0),
        }
    }

    fn reserve(self: &Arc<Self>, bytes: usize) -> Option<CodexInputReservation> {
        self.reserved_bytes
            .try_update(Ordering::AcqRel, Ordering::Acquire, |reserved| {
                reserved
                    .checked_add(bytes)
                    .filter(|total| *total <= MAX_PENDING_CODEX_INPUT_BYTES)
            })
            .ok()?;
        Some(CodexInputReservation {
            budget: Arc::clone(self),
            bytes,
        })
    }
}

struct CodexInputReservation {
    budget: Arc<CodexInputBudget>,
    bytes: usize,
}

impl Drop for CodexInputReservation {
    fn drop(&mut self) {
        let previous = self
            .budget
            .reserved_bytes
            .fetch_sub(self.bytes, Ordering::AcqRel);
        debug_assert!(previous >= self.bytes);
    }
}

#[derive(Clone)]
enum ProcessCustody {
    #[cfg(unix)]
    ProcessGroup(u32),
    #[cfg(windows)]
    WindowsJob(Arc<WindowsJob>),
    #[cfg(not(any(unix, windows)))]
    Process(u32),
}

impl ProcessCustody {
    fn terminate(&self, signal: Option<&str>) {
        match self {
            #[cfg(unix)]
            Self::ProcessGroup(pid) => terminate_process_tree(*pid, signal),
            #[cfg(windows)]
            Self::WindowsJob(job) => {
                let _ = signal;
                job.terminate();
            }
            #[cfg(not(any(unix, windows)))]
            Self::Process(pid) => terminate_process_tree(*pid, signal),
        }
    }
}

#[cfg(windows)]
pub struct WindowsJob(windows::Win32::Foundation::HANDLE);

// SAFETY: a job handle is valid in any thread of its process. Only Drop
// closes the handle, after the last shared owner and all borrows are gone.
#[cfg(windows)]
unsafe impl Send for WindowsJob {}
#[cfg(windows)]
unsafe impl Sync for WindowsJob {}

#[cfg(windows)]
impl WindowsJob {
    pub fn spawn(command: &mut Command) -> io::Result<(Child, Self)> {
        let job = Self::new()?;
        let mut child = command.spawn()?;
        if let Err(error) = job.assign(&child) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
        Ok((child, job))
    }

    fn new() -> io::Result<Self> {
        use std::mem::size_of;
        use windows::Win32::System::JobObjects::{
            CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
            SetInformationJobObject,
        };
        use windows::core::PCWSTR;

        let handle = unsafe { CreateJobObjectW(None, PCWSTR::null()) }
            .map_err(|error| io::Error::other(format!("create provider job: {error}")))?;
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if let Err(error) = unsafe {
            SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        } {
            unsafe {
                let _ = windows::Win32::Foundation::CloseHandle(handle);
            }
            return Err(io::Error::other(format!("configure provider job: {error}")));
        }
        Ok(Self(handle))
    }

    fn assign(&self, child: &Child) -> io::Result<()> {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::JobObjects::AssignProcessToJobObject;

        let process = HANDLE(child.as_raw_handle());
        unsafe { AssignProcessToJobObject(self.0, process) }
            .map_err(|error| io::Error::other(format!("assign provider to job: {error}")))
    }

    fn terminate(&self) {
        use windows::Win32::System::JobObjects::TerminateJobObject;
        let _ = unsafe { TerminateJobObject(self.0, 1) };
    }
}

#[cfg(windows)]
impl Drop for WindowsJob {
    fn drop(&mut self) {
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

struct RunningProvider {
    child: Arc<Mutex<Child>>,
    stdin: SyncSender<StdinCommand>,
    stdin_end_requested: Arc<AtomicBool>,
    pid: u32,
    custody: ProcessCustody,
    _private_dir: Option<tempfile::TempDir>,
}

impl RunningProvider {
    fn terminate(&self, signal: Option<&str>) {
        self.custody.terminate(signal);
    }

    fn close_stdin(&self) {
        self.stdin_end_requested.store(true, Ordering::Release);
        let _ = self.stdin.try_send(StdinCommand::End);
    }
}

impl Drop for RunningProvider {
    fn drop(&mut self) {
        self.close_stdin();
        self.custody.terminate(None);
        if let Ok(mut child) = self.child.lock()
            && child.try_wait().ok().flatten().is_none()
        {
            let _ = child.kill();
            let _ = child.wait();
        }
        // Sweep the process group/job unconditionally so descendants that
        // ignored SIGTERM or detached from the leader cannot outlive drop.
        self.custody.terminate(Some("SIGKILL"));
    }
}

/// Serve one hostd provider transport mode (`acp`, `codex`, `pi`, or `muse`).
///
/// The first frame must be a v1 host hello. Then one `start` request spawns
/// exactly one provider. Host stdout frames are emitted by this thread alone,
/// while bounded reader threads preserve backpressure from both pipes.
pub fn serve_provider_transport(expected_provider: &str) -> io::Result<()> {
    let limit = FrameLimit::new(if matches!(expected_provider, "acp" | "codex") {
        CODEX_MAX_FRAME_BYTES
    } else {
        DEFAULT_MAX_TRANSPORT_FRAME_BYTES
    });
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut output = stdout.lock();

    let (sender, receiver) = mpsc::sync_channel(EVENT_QUEUE_CAPACITY);
    let input_sender = sender.clone();
    thread::Builder::new()
        .name("provider-transport-input".to_owned())
        .spawn(move || read_host_frames(stdin.lock(), input_sender, limit))?;

    match receiver.recv() {
        Ok(Event::Host(hello)) if is_valid_hello(&hello) => {
            write_frame(
                &mut output,
                limit,
                &json!({
                    "kind": "hello",
                    "protocolVersion": PROTOCOL_VERSION,
                    "role": "supervisor"
                }),
            )?;
        }
        Ok(Event::Host(_message)) => {
            let _ = write_frame(&mut output, limit, &error_frame("invalid host hello"));
            return Err(invalid_input("framed provider host hello is invalid"));
        }
        Ok(Event::ChildError(error)) => return Err(io::Error::other(error)),
        Ok(Event::HostClosed) | Err(_) => return Ok(()),
        Ok(_) => return Err(invalid_input("provider host sent an invalid hello frame")),
    }

    let start = match receiver.recv() {
        Ok(Event::Host(message))
            if message.get("kind").and_then(Value::as_str) == Some("start") =>
        {
            message
        }
        Ok(Event::HostClosed) | Err(_) => return Ok(()),
        Ok(Event::ChildError(error)) => return Err(io::Error::other(error)),
        Ok(_) => {
            write_frame(&mut output, limit, &error_frame("expected provider start"))?;
            return Err(invalid_input("expected provider start frame"));
        }
    };
    let graceful_stdin_eof = graceful_stdin_eof(&start, expected_provider)?;
    let one_shot_timeout_ms = one_shot_timeout_ms(&start, expected_provider)?;
    // Start the runtime budget before spawning so launch overhead is included.
    let mut one_shot_deadline =
        one_shot_timeout_ms.map(|timeout_ms| Instant::now() + Duration::from_millis(timeout_ms));
    let mut one_shot_kill_deadline = None;
    let provider = match spawn_provider(expected_provider, &start, sender.clone()) {
        Ok(provider) => provider,
        Err(error) => {
            let mut failure = error_frame(&error.to_string());
            // Only distinguish an absent executable from a refused launch;
            // callers must never fall back to inherited credentials on denial.
            failure["code"] = match error.kind() {
                io::ErrorKind::NotFound => json!("ENOENT"),
                io::ErrorKind::PermissionDenied => json!("EACCES"),
                _ => json!("EIO"),
            };
            write_frame(&mut output, limit, &failure)?;
            return Err(error);
        }
    };
    write_frame(
        &mut output,
        limit,
        &json!({ "kind": "ready", "pid": provider.pid }),
    )?;

    let mut last_write_id = 0_u64;
    let mut pending_write_id = None;
    let mut explicit_stdin_end = false;
    let mut process_exit = None;
    let mut pending_codex = HashMap::<String, PendingCodexRequest>::new();
    let mut rpc = None::<ProviderRpc>;
    let mut acp_requests = crate::acp_rpc::RequestRegistry::default();
    let codex_input_budget = Arc::new(CodexInputBudget::new());
    let mut exit_sent = false;
    let mut exit_deadline = None;
    let mut stdout_closed = false;
    let mut stderr_closed = false;
    loop {
        let now = Instant::now();
        if one_shot_deadline.is_some_and(|deadline| deadline <= now) {
            one_shot_deadline = None;
            one_shot_kill_deadline = Some(now + ONE_SHOT_TIMEOUT_KILL_GRACE);
            write_frame(
                &mut output,
                limit,
                &json!({
                    "kind": "error",
                    "code": "ETIMEDOUT",
                    "message": "one-shot command exceeded its deadline"
                }),
            )?;
            provider.close_stdin();
            provider.terminate(None);
        }
        if one_shot_kill_deadline.is_some_and(|deadline| deadline <= now) {
            one_shot_kill_deadline = None;
            provider.terminate(Some("SIGKILL"));
        }
        let expired = pending_codex
            .iter()
            .filter(|(_, pending)| pending.deadline <= now)
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        for id in expired {
            if let Some(pending) = pending_codex.remove(&id) {
                pending.cancelled.store(true, Ordering::Release);
                write_codex_rpc_failure(
                    &mut output,
                    limit,
                    &pending.call_id,
                    &format!(
                        "Timed out waiting for Codex app-server response to {}.",
                        pending.method
                    ),
                )?;
            }
        }
        if let Some(registry) = &mut rpc {
            for timeout in registry.timeouts(Instant::now()) {
                write_message(&mut output, "response", &serde_json::to_vec(&timeout)?)?;
            }
        }
        let rpc_timeout = rpc
            .as_ref()
            .and_then(|registry| registry.next_deadline())
            .map(|deadline| deadline.saturating_duration_since(Instant::now()));
        let codex_timeout = pending_codex
            .values()
            .map(|pending| pending.deadline.saturating_duration_since(Instant::now()))
            .min();
        let next_deadline = codex_timeout
            .into_iter()
            .chain(rpc_timeout)
            .chain(
                one_shot_deadline
                    .map(|deadline| deadline.saturating_duration_since(Instant::now())),
            )
            .chain(
                one_shot_kill_deadline
                    .map(|deadline| deadline.saturating_duration_since(Instant::now())),
            )
            .min();
        let event = if expected_provider == "acp-terminal" && process_exit.is_some() && !exit_sent {
            let deadline =
                *exit_deadline.get_or_insert_with(|| Instant::now() + Duration::from_millis(100));
            receiver.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        } else if let Some(timeout) = next_deadline {
            receiver.recv_timeout(timeout)
        } else {
            receiver
                .recv()
                .map_err(|_| mpsc::RecvTimeoutError::Disconnected)
        };
        match event {
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                if graceful_stdin_eof {
                    return wait_after_host_closed(
                        &receiver,
                        &provider,
                        process_exit.is_some(),
                        stdout_closed,
                        stderr_closed,
                    );
                }
                provider.terminate(None);
                break;
            }
            Ok(Event::Host(message)) => {
                let Some(kind) = message.get("kind").and_then(Value::as_str) else {
                    write_frame(
                        &mut output,
                        limit,
                        &error_frame("provider message has no kind"),
                    )?;
                    continue;
                };
                match kind {
                    "write" => {
                        if expected_provider != "one-shot" {
                            write_frame(
                                &mut output,
                                limit,
                                &error_frame("raw stdin is available only for one-shot transports"),
                            )?;
                            continue;
                        }
                        let Some(write_id) = message.get("writeId").and_then(Value::as_u64) else {
                            write_frame(
                                &mut output,
                                limit,
                                &error_frame("writeId must be a positive integer"),
                            )?;
                            continue;
                        };
                        if write_id == 0 {
                            write_frame(
                                &mut output,
                                limit,
                                &error_frame("writeId must be a positive integer"),
                            )?;
                            continue;
                        }
                        let Some(data) = message.get("data").and_then(Value::as_str) else {
                            write_frame(
                                &mut output,
                                limit,
                                &error_frame("write data must be text"),
                            )?;
                            continue;
                        };
                        if write_id != last_write_id.saturating_add(1) || pending_write_id.is_some()
                        {
                            write_frame(
                                &mut output,
                                limit,
                                &error_frame(
                                    "provider writes must use the next id and wait for acknowledgement",
                                ),
                            )?;
                            break;
                        }
                        let bytes = data.as_bytes().to_vec();
                        match provider
                            .stdin
                            .try_send(StdinCommand::Write { write_id, bytes })
                        {
                            Ok(()) => {
                                last_write_id = write_id;
                                pending_write_id = Some(write_id);
                            }
                            Err(TrySendError::Full(_)) => {
                                write_frame(
                                    &mut output,
                                    limit,
                                    &error_frame("provider stdin queue is full"),
                                )?;
                                break;
                            }
                            Err(TrySendError::Disconnected(_)) => break,
                        }
                    }
                    "writeJson" => {
                        if !matches!(expected_provider, "acp" | "codex" | "pi" | "muse") {
                            write_frame(
                                &mut output,
                                limit,
                                &error_frame("structured input is unavailable for this provider"),
                            )?;
                            continue;
                        }
                        let Some(write_id) = message.get("writeId").and_then(Value::as_u64) else {
                            write_frame(
                                &mut output,
                                limit,
                                &error_frame("writeId must be a positive integer"),
                            )?;
                            break;
                        };
                        if write_id == 0
                            || write_id != last_write_id.saturating_add(1)
                            || pending_write_id.is_some()
                        {
                            write_frame(
                                &mut output,
                                limit,
                                &error_frame(
                                    "provider writes must use the next id and wait for acknowledgement",
                                ),
                            )?;
                            break;
                        }
                        let Some(value) = message.get("data") else {
                            write_frame(
                                &mut output,
                                limit,
                                &error_frame("structured JSON input is missing data"),
                            )?;
                            break;
                        };
                        if rpc.is_none() {
                            rpc = ProviderRpc::for_command(expected_provider, value);
                        }
                        let translated;
                        let value = if let Some(registry) = &mut rpc {
                            match registry.outbound(value, Instant::now()) {
                                Ok(Some(frame)) => {
                                    translated = frame;
                                    &translated
                                }
                                Ok(None) => {
                                    last_write_id = write_id;
                                    write_frame(
                                        &mut output,
                                        limit,
                                        &json!({
                                            "kind": "written", "writeId": write_id
                                        }),
                                    )?;
                                    continue;
                                }
                                Err(reason) => {
                                    write_frame(&mut output, limit, &error_frame(&reason))?;
                                    break;
                                }
                            }
                        } else {
                            value
                        };
                        let validation = match expected_provider {
                            "acp" => crate::acp_client::validate_transport_message(value),
                            "codex" => crate::codex_client::validate_transport_message(value),
                            "pi" => crate::pi_client::validate_transport_message(value),
                            "muse" => crate::muse_client::validate_transport_message(value),
                            _ => unreachable!("provider was checked above"),
                        };
                        if let Err(error) = validation {
                            write_frame(
                                &mut output,
                                limit,
                                &error_frame(&format!(
                                    "invalid {expected_provider} message: {error}"
                                )),
                            )?;
                            break;
                        }
                        let acp_request = if expected_provider == "acp" {
                            match crate::acp_rpc::outbound_request_id(value) {
                                Ok(request) => request,
                                Err(error) => {
                                    write_frame(&mut output, limit, &error_frame(error))?;
                                    break;
                                }
                            }
                        } else {
                            None
                        };
                        if let Some((id, raw_id)) = &acp_request {
                            match acp_requests.register(id.clone()) {
                                crate::acp_rpc::RegisterRequest::Registered => {}
                                crate::acp_rpc::RegisterRequest::Duplicate => {
                                    let response = crate::acp_rpc::error_response(
                                        raw_id,
                                        -32600,
                                        "duplicate outstanding ACP request id",
                                    );
                                    write_message(&mut output, "response", &response)?;
                                    last_write_id = write_id;
                                    write_frame(
                                        &mut output,
                                        limit,
                                        &json!({ "kind": "written", "writeId": write_id }),
                                    )?;
                                    continue;
                                }
                                crate::acp_rpc::RegisterRequest::AtCapacity => {
                                    let response = crate::acp_rpc::error_response(
                                        raw_id,
                                        -32000,
                                        "too many outstanding ACP requests",
                                    );
                                    write_message(&mut output, "response", &response)?;
                                    last_write_id = write_id;
                                    write_frame(
                                        &mut output,
                                        limit,
                                        &json!({ "kind": "written", "writeId": write_id }),
                                    )?;
                                    continue;
                                }
                            }
                        }
                        let mut bytes = serde_json::to_vec(value)?;
                        let max_input_bytes = if matches!(expected_provider, "acp" | "codex") {
                            MAX_PROVIDER_INPUT_BYTES
                        } else {
                            DEFAULT_MAX_FRAME_BYTES
                        };
                        if bytes.len().saturating_add(1) > max_input_bytes {
                            write_frame(
                                &mut output,
                                limit,
                                &error_frame(&format!(
                                    "{expected_provider} message exceeds the input limit"
                                )),
                            )?;
                            break;
                        }
                        bytes.push(b'\n');
                        match provider
                            .stdin
                            .try_send(StdinCommand::Write { write_id, bytes })
                        {
                            Ok(()) => {
                                last_write_id = write_id;
                                pending_write_id = Some(write_id);
                            }
                            Err(TrySendError::Full(_)) => {
                                if let Some((id, _)) = &acp_request {
                                    let _ = acp_requests.resolve(id);
                                }
                                write_frame(
                                    &mut output,
                                    limit,
                                    &error_frame("provider stdin queue is full"),
                                )?;
                                break;
                            }
                            Err(TrySendError::Disconnected(_)) => {
                                if let Some((id, _)) = &acp_request {
                                    let _ = acp_requests.resolve(id);
                                }
                                break;
                            }
                        }
                    }
                    "rpcCall" => {
                        if expected_provider != "codex" {
                            write_frame(&mut output, limit, &error_frame("rpcCall is Codex-only"))?;
                            break;
                        }
                        let Some(call_id) = message.get("callId").and_then(Value::as_str) else {
                            write_frame(
                                &mut output,
                                limit,
                                &error_frame("rpcCall callId must be a string"),
                            )?;
                            break;
                        };
                        let Some(channel_id) = message.get("channelId").and_then(Value::as_str)
                        else {
                            write_codex_rpc_failure(
                                &mut output,
                                limit,
                                call_id,
                                "Codex channel id is invalid",
                            )?;
                            continue;
                        };
                        if call_id.len() > MAX_CODEX_REQUEST_ID_BYTES
                            || channel_id.is_empty()
                            || channel_id.len() > MAX_CODEX_CHANNEL_ID_BYTES
                        {
                            write_codex_rpc_failure(
                                &mut output,
                                limit,
                                call_id,
                                "Codex request identity exceeds its limit",
                            )?;
                            continue;
                        }
                        let Some(timeout_ms) = message.get("timeoutMs").and_then(Value::as_u64)
                        else {
                            write_codex_rpc_failure(
                                &mut output,
                                limit,
                                call_id,
                                "Codex request timeout is invalid",
                            )?;
                            continue;
                        };
                        if timeout_ms == 0 || timeout_ms > MAX_CODEX_REQUEST_TIMEOUT_MS {
                            write_codex_rpc_failure(
                                &mut output,
                                limit,
                                call_id,
                                "Codex request timeout exceeds its limit",
                            )?;
                            continue;
                        }
                        let Some(data) = message.get("data") else {
                            write_codex_rpc_failure(
                                &mut output,
                                limit,
                                call_id,
                                "Codex request data is missing",
                            )?;
                            continue;
                        };
                        let Some(id) = data.get("id").and_then(Value::as_str) else {
                            write_codex_rpc_failure(
                                &mut output,
                                limit,
                                call_id,
                                "Codex request id must be a string",
                            )?;
                            continue;
                        };
                        let Some(method) = data.get("method").and_then(Value::as_str) else {
                            write_codex_rpc_failure(
                                &mut output,
                                limit,
                                call_id,
                                "Codex request method must be a string",
                            )?;
                            continue;
                        };
                        if id != call_id || method.is_empty() || method.len() > 1024 {
                            write_codex_rpc_failure(
                                &mut output,
                                limit,
                                call_id,
                                "Codex request identity is invalid",
                            )?;
                            continue;
                        }
                        if pending_codex.len() >= MAX_PENDING_CODEX_REQUESTS
                            || pending_codex.contains_key(id)
                        {
                            write_codex_rpc_failure(
                                &mut output,
                                limit,
                                call_id,
                                "Codex pending request limit reached",
                            )?;
                            continue;
                        }
                        if let Err(error) = crate::codex_client::validate_transport_message(data) {
                            write_codex_rpc_failure(
                                &mut output,
                                limit,
                                call_id,
                                &format!("invalid Codex JSON-RPC request: {error}"),
                            )?;
                            continue;
                        }
                        let mut bytes = match serde_json::to_vec(data) {
                            Ok(bytes)
                                if bytes.len().saturating_add(1) <= MAX_PROVIDER_INPUT_BYTES =>
                            {
                                bytes
                            }
                            Ok(_) => {
                                write_codex_rpc_failure(
                                    &mut output,
                                    limit,
                                    call_id,
                                    "Codex request exceeds the input limit",
                                )?;
                                continue;
                            }
                            Err(error) => {
                                write_codex_rpc_failure(
                                    &mut output,
                                    limit,
                                    call_id,
                                    &error.to_string(),
                                )?;
                                continue;
                            }
                        };
                        bytes.push(b'\n');
                        let Some(input_reservation) = codex_input_budget.reserve(bytes.len())
                        else {
                            write_codex_rpc_failure(
                                &mut output,
                                limit,
                                call_id,
                                "Codex pending input byte limit reached",
                            )?;
                            continue;
                        };
                        let cancelled = Arc::new(AtomicBool::new(false));
                        pending_codex.insert(
                            id.to_owned(),
                            PendingCodexRequest {
                                call_id: call_id.to_owned(),
                                channel_id: channel_id.to_owned(),
                                method: method.to_owned(),
                                deadline: Instant::now() + Duration::from_millis(timeout_ms),
                                cancelled: Arc::clone(&cancelled),
                            },
                        );
                        match provider.stdin.try_send(StdinCommand::CodexRequest {
                            bytes,
                            cancelled,
                            reservation: input_reservation,
                        }) {
                            Ok(()) => {
                                write_frame(
                                    &mut output,
                                    limit,
                                    &json!({ "kind": "rpcAccepted", "callId": call_id }),
                                )?;
                            }
                            Err(TrySendError::Full(_)) => {
                                if let Some(pending) = pending_codex.remove(id) {
                                    pending.cancelled.store(true, Ordering::Release);
                                }
                                write_codex_rpc_failure(
                                    &mut output,
                                    limit,
                                    call_id,
                                    "Codex app-server stdin queue is full",
                                )?;
                            }
                            Err(TrySendError::Disconnected(_)) => break,
                        }
                    }
                    "cancelRpcChannel" => {
                        if expected_provider != "codex" {
                            write_frame(
                                &mut output,
                                limit,
                                &error_frame("cancelRpcChannel is Codex-only"),
                            )?;
                            break;
                        }
                        let Some(channel_id) = message.get("channelId").and_then(Value::as_str)
                        else {
                            write_frame(
                                &mut output,
                                limit,
                                &error_frame("Codex channel id is invalid"),
                            )?;
                            break;
                        };
                        let ids = pending_codex
                            .iter()
                            .filter(|(_, pending)| pending.channel_id == channel_id)
                            .map(|(id, _)| id.clone())
                            .collect::<Vec<_>>();
                        for id in ids {
                            if let Some(pending) = pending_codex.remove(&id) {
                                pending.cancelled.store(true, Ordering::Release);
                                write_codex_rpc_failure(
                                    &mut output,
                                    limit,
                                    &pending.call_id,
                                    "Request cancelled because the Poracode thread closed.",
                                )?;
                            }
                        }
                        write_frame(
                            &mut output,
                            limit,
                            &json!({ "kind": "rpcChannelCancelled", "channelId": channel_id }),
                        )?;
                    }
                    "stdinEnd" => {
                        explicit_stdin_end = true;
                        provider.close_stdin();
                    }
                    "kill" => provider.terminate(message.get("signal").and_then(Value::as_str)),
                    other => {
                        write_frame(
                            &mut output,
                            limit,
                            &error_frame(&format!(
                                "unsupported provider transport command: {other}"
                            )),
                        )?;
                    }
                }
            }
            Ok(Event::Written(write_id)) => {
                if pending_write_id != Some(write_id) {
                    write_frame(
                        &mut output,
                        limit,
                        &error_frame("provider write acknowledgement is out of sequence"),
                    )?;
                    break;
                }
                pending_write_id = None;
                write_frame(
                    &mut output,
                    limit,
                    &json!({ "kind": "written", "writeId": write_id }),
                )?;
            }
            Ok(Event::Message(classification, raw)) => {
                write_message(&mut output, classification, &raw)?;
            }
            Ok(Event::RpcFrame(classification, message)) => {
                if let Some(registry) = &mut rpc {
                    match registry.translate(classification, message, Instant::now()) {
                        Ok(Some(frame)) => write_message(
                            &mut output,
                            classification,
                            &serde_json::to_vec(&frame)?,
                        )?,
                        Ok(None) => {}
                        Err(reason) => {
                            write_frame(&mut output, limit, &error_frame(&reason))?;
                            break;
                        }
                    }
                } else {
                    write_message(&mut output, classification, &serde_json::to_vec(&message)?)?;
                }
            }
            Ok(Event::CodexResponse { id, raw }) => {
                if let Some(pending) = id.and_then(|id| pending_codex.remove(&id)) {
                    write_codex_rpc_result(&mut output, limit, &pending.call_id, &raw)?;
                }
            }
            Ok(Event::AcpResponse { id, raw }) => {
                if acp_requests.resolve(&id) == crate::acp_rpc::ResolveResponse::Matched {
                    write_message(&mut output, "response", &raw)?;
                }
                // Late, duplicate and unsolicited responses are ignored, as
                // they are by the ACP SDK, without disturbing other requests.
            }
            Ok(Event::ParseError) => {
                send_acp_parse_error(&provider.stdin)?;
            }
            Ok(Event::RawOutput(stream, bytes)) => write_frame(
                &mut output,
                limit,
                &json!({
                    "kind": "terminalOutput",
                    "stream": stream,
                    "data": base64::engine::general_purpose::STANDARD.encode(bytes),
                }),
            )?,
            Ok(Event::Stderr(data)) => write_frame(
                &mut output,
                limit,
                &json!({ "kind": "stderr", "data": data }),
            )?,
            Ok(Event::StdoutClosed) => stdout_closed = true,
            Ok(Event::StderrClosed) => stderr_closed = true,
            Ok(Event::ProcessExit(code, signal)) => {
                one_shot_deadline = None;
                one_shot_kill_deadline = None;
                process_exit = Some((code, signal));
            }
            Ok(Event::ChildError(error)) => {
                write_frame(&mut output, limit, &error_frame(&error))?;
                break;
            }
            Ok(Event::HostClosed) => {
                if graceful_stdin_eof
                    && relay_one_shot_output_after_host_closed(
                        expected_provider,
                        one_shot_timeout_ms,
                        explicit_stdin_end,
                    )
                {
                    // The synchronous one-shot caller has sent all input and
                    // closed its transport. Keep this loop alive to relay the
                    // command result through its normal exit frame.
                    provider.close_stdin();
                } else if graceful_stdin_eof {
                    return wait_after_host_closed(
                        &receiver,
                        &provider,
                        process_exit.is_some(),
                        stdout_closed,
                        stderr_closed,
                    );
                } else {
                    provider.terminate(None);
                    break;
                }
            }
        }
        let streams_closed = stdout_closed && stderr_closed;
        let terminal_exit_ready = expected_provider == "acp-terminal"
            && process_exit.is_some()
            && (streams_closed || exit_deadline.is_some_and(|deadline| Instant::now() >= deadline));
        if !exit_sent
            && (terminal_exit_ready || (streams_closed && process_exit.is_some()))
            && let Some((code, signal)) = process_exit.clone()
        {
            write_frame(
                &mut output,
                limit,
                &json!({ "kind": "exit", "code": code, "signal": signal }),
            )?;
            exit_sent = true;
            if expected_provider != "acp-terminal" || streams_closed {
                break;
            }
        }
        if exit_sent && streams_closed {
            break;
        }
    }
    Ok(())
}

fn one_shot_timeout_ms(start: &Value, expected_provider: &str) -> io::Result<Option<u64>> {
    let Some(value) = start.get("timeoutMs") else {
        return Ok(None);
    };
    if expected_provider != "one-shot" {
        return Err(invalid_input(
            "timeoutMs is supported only by one-shot transports",
        ));
    }
    let timeout_ms = value
        .as_u64()
        .filter(|timeout_ms| (1..=MAX_ONE_SHOT_TIMEOUT_MS).contains(timeout_ms))
        .ok_or_else(|| invalid_input("one-shot timeoutMs must be a positive bounded integer"))?;
    Ok(Some(timeout_ms))
}

fn relay_one_shot_output_after_host_closed(
    expected_provider: &str,
    timeout_ms: Option<u64>,
    explicit_stdin_end: bool,
) -> bool {
    expected_provider == "one-shot" && timeout_ms.is_some() && explicit_stdin_end
}

fn graceful_stdin_eof(start: &Value, expected_provider: &str) -> io::Result<bool> {
    let Some(value) = start.get("gracefulStdinEof") else {
        return Ok(false);
    };
    let enabled = value
        .as_bool()
        .ok_or_else(|| invalid_input("gracefulStdinEof must be a boolean"))?;
    if enabled && expected_provider != "one-shot" {
        return Err(invalid_input(
            "gracefulStdinEof is supported only by one-shot transports",
        ));
    }
    Ok(enabled)
}

/// A device Hub owns a graceful stdin EOF handler. On transport loss, notify
/// that child before applying bounded process-tree termination. Continue
/// draining the bounded event queue so stdout/stderr cannot block its exit.
fn wait_after_host_closed(
    receiver: &Receiver<Event>,
    provider: &RunningProvider,
    mut process_exited: bool,
    mut stdout_closed: bool,
    mut stderr_closed: bool,
) -> io::Result<()> {
    provider.close_stdin();
    let graceful_deadline = Instant::now() + Duration::from_secs(15);
    let mut force_deadline = None;
    loop {
        if process_exited && stdout_closed && stderr_closed {
            return Ok(());
        }
        if Instant::now() >= force_deadline.unwrap_or(graceful_deadline) {
            if force_deadline.is_none() {
                provider.terminate(None);
                force_deadline = Some(Instant::now() + Duration::from_secs(3));
            } else {
                return Err(io::Error::other(
                    "device Hub process tree did not stop after transport EOF",
                ));
            }
        }
        let deadline = force_deadline.unwrap_or(graceful_deadline);
        let timeout = deadline.saturating_duration_since(Instant::now());
        match receiver.recv_timeout(timeout) {
            Ok(Event::ProcessExit(_, _)) => process_exited = true,
            Ok(Event::StdoutClosed) => stdout_closed = true,
            Ok(Event::StderrClosed) => stderr_closed = true,
            Ok(Event::ChildError(_)) => {}
            Ok(_) => {}
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                provider.terminate(None);
                return Ok(());
            }
        }
    }
}

fn is_valid_hello(value: &Value) -> bool {
    value.get("kind").and_then(Value::as_str) == Some("hello")
        && value.get("protocolVersion").and_then(Value::as_u64) == Some(PROTOCOL_VERSION)
        && value.get("role").and_then(Value::as_str) == Some("host")
}

fn read_host_frames<R: Read>(mut reader: R, sender: SyncSender<Event>, limit: FrameLimit) {
    loop {
        match read_frame(&mut reader, limit) {
            Ok(Some(value)) => {
                if sender.send(Event::Host(value)).is_err() {
                    return;
                }
            }
            Ok(None) => {
                let _ = sender.send(Event::HostClosed);
                return;
            }
            Err(error) => {
                let _ = sender.send(Event::ChildError(format!(
                    "invalid provider frame: {error}"
                )));
                return;
            }
        }
    }
}

fn read_frame<R: Read>(reader: &mut R, limit: FrameLimit) -> io::Result<Option<Value>> {
    let mut header = [0u8; 5];
    let count = reader.read(&mut header[..1])?;
    if count == 0 {
        return Ok(None);
    }
    reader.read_exact(&mut header[1..])?;
    let length = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
    limit
        .validate(length)
        .map_err(|error| invalid_input(&error.to_string()))?;
    if header[4] != 1 {
        return Err(invalid_input("unsupported provider frame kind"));
    }
    let mut payload = vec![0u8; length];
    reader.read_exact(&mut payload)?;
    serde_json::from_slice(&payload)
        .map(Some)
        .map_err(|error| invalid_input(&error.to_string()))
}

fn write_frame<W: Write>(writer: &mut W, limit: FrameLimit, value: &Value) -> io::Result<()> {
    let payload = serde_json::to_vec(value).map_err(|error| invalid_input(&error.to_string()))?;
    let frame =
        encode_json_frame(limit, &payload).map_err(|error| invalid_input(&error.to_string()))?;
    writer.write_all(&frame)?;
    writer.flush()
}

fn spawn_provider(
    expected_provider: &str,
    start: &Value,
    sender: SyncSender<Event>,
) -> io::Result<RunningProvider> {
    let provider = required_string(start, "provider")?;
    if provider != expected_provider {
        return Err(invalid_input(
            "provider mode does not match requested provider",
        ));
    }
    let executable = required_string(start, "command")?;
    if executable.is_empty() || executable.contains('\0') {
        return Err(invalid_input("provider command is invalid"));
    }
    let args = string_array(start, "args")?;
    let env = string_map(start, "env")?;
    let cwd = match start.get("cwd") {
        Some(Value::String(value)) if !value.is_empty() => Some(PathBuf::from(value)),
        Some(Value::Null) | None | Some(Value::String(_)) => None,
        _ => return Err(invalid_input("provider cwd must be a path string")),
    };
    let private_dir = if cwd.is_none() {
        Some(
            tempfile::Builder::new()
                .prefix("poracode-provider-")
                .tempdir()?,
        )
    } else {
        None
    };
    let mut command = Command::new(executable);
    command.args(args);
    if matches!(expected_provider, "acp-terminal" | "one-shot") {
        command.env_clear().envs(env);
    } else {
        command.envs(env).env("TERM", "xterm-256color");
    }
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(path) = cwd
        .as_deref()
        .or_else(|| private_dir.as_ref().map(tempfile::TempDir::path))
    {
        command.current_dir(path);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0000_0200 | 0x0800_0000);
    }
    #[cfg(windows)]
    let (child, windows_job) = WindowsJob::spawn(&mut command)?;
    #[cfg(not(windows))]
    let child = command.spawn()?;
    let pid = child.id();
    #[cfg(unix)]
    let custody = ProcessCustody::ProcessGroup(pid);
    #[cfg(windows)]
    let custody = ProcessCustody::WindowsJob(Arc::new(windows_job));
    #[cfg(not(any(unix, windows)))]
    let custody = ProcessCustody::Process(pid);
    let child = Arc::new(Mutex::new(child));
    let stdin_capacity = if provider == "codex" {
        MAX_PENDING_CODEX_REQUESTS
    } else {
        8
    };
    let (stdin_sender, stdin_receiver) = mpsc::sync_channel(stdin_capacity);
    let stdin_end_requested = Arc::new(AtomicBool::new(false));
    // Acquire custody before starting the readers. If the OS refuses any
    // worker thread, dropping this guard terminates and reaps the provider.
    let running = RunningProvider {
        child: Arc::clone(&child),
        stdin: stdin_sender,
        stdin_end_requested: Arc::clone(&stdin_end_requested),
        pid,
        custody,
        _private_dir: private_dir,
    };
    let (stdin, stdout, stderr) = {
        let mut child = child
            .lock()
            .map_err(|_| io::Error::other("provider process lock poisoned"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| invalid_input("provider has no stdin pipe"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| invalid_input("provider has no stdout pipe"))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| invalid_input("provider has no stderr pipe"))?;
        (stdin, stdout, stderr)
    };
    if expected_provider == "acp-terminal" {
        // ACP terminal requests have no stdin operation, matching the previous
        // ignored-stdin child contract (including immediate EOF).
        running.close_stdin();
    }
    spawn_stdin_writer(
        stdin,
        stdin_receiver,
        sender.clone(),
        stdin_end_requested,
        expected_provider == "one-shot",
    )?;
    if matches!(expected_provider, "acp-terminal" | "one-shot") {
        spawn_raw_reader(stdout, sender.clone(), "stdout")?;
        spawn_raw_reader(stderr, sender.clone(), "stderr")?;
    } else {
        spawn_stdout_reader(stdout, sender.clone(), provider.to_owned())?;
        spawn_stderr_reader(stderr, sender.clone())?;
    }
    // Process custody owns descendants too. Reap them when the provider leader
    // exits, even if they detached stdio and would otherwise keep pipes open.
    spawn_waiter(
        child,
        sender,
        running.custody.clone(),
        expected_provider != "acp-terminal",
    )?;
    Ok(running)
}

fn spawn_raw_reader(
    mut reader: impl Read + Send + 'static,
    sender: SyncSender<Event>,
    stream: &'static str,
) -> io::Result<()> {
    thread::Builder::new()
        .name(format!("acp-terminal-{stream}"))
        .spawn(move || {
            let mut buffer = [0u8; 48 * 1024];
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) => {
                        let closed = if stream == "stdout" {
                            Event::StdoutClosed
                        } else {
                            Event::StderrClosed
                        };
                        let _ = sender.send(closed);
                        return;
                    }
                    Ok(count) => {
                        if sender
                            .send(Event::RawOutput(stream, buffer[..count].to_vec()))
                            .is_err()
                        {
                            return;
                        }
                    }
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(error) => {
                        let _ =
                            sender.send(Event::ChildError(format!("terminal {stream}: {error}")));
                        return;
                    }
                }
            }
        })?;
    Ok(())
}

fn spawn_stdout_reader(
    stdout: impl Read + Send + 'static,
    sender: SyncSender<Event>,
    provider: String,
) -> io::Result<()> {
    thread::Builder::new()
        .name("provider-stdout".to_owned())
        .spawn(move || {
            let mut reader = BufReader::new(stdout);
            let line_limit = if provider == "acp" || provider == "codex" {
                ACP_MAX_LINE_BYTES
            } else {
                DEFAULT_MAX_FRAME_BYTES
            };
            loop {
                match read_bounded_line(&mut reader, line_limit) {
                    Ok(Some(line)) => {
                        let content = line.strip_suffix(b"\n").unwrap_or(&line);
                        let content = content.strip_suffix(b"\r").unwrap_or(content);
                        if content.is_empty() {
                            continue;
                        }
                        if provider == "acp"
                            && !content
                                .iter()
                                .copied()
                                .find(|byte| !byte.is_ascii_whitespace())
                                .is_some_and(|byte| byte == b'{')
                        {
                            continue;
                        }
                        let mut message = match serde_json::from_slice::<Value>(content) {
                            Ok(message) => message,
                            Err(error) => {
                                // ACP owes its peer a JSON-RPC parse error. Other
                                // providers can print boot diagnostics to stdout.
                                // Never echo potentially secret input in diagnostics.
                                let event = match provider.as_str() {
                                    "acp" => Event::ParseError,
                                    "pi" => continue,
                                    _ => Event::Stderr(format!(
                                        "Invalid {provider} stdout: {error}\n"
                                    )),
                                };
                                if sender.send(event).is_err() {
                                    return;
                                }
                                continue;
                            }
                        };
                        let normalized_line = if provider == "acp"
                            && crate::acp_client::normalize_legacy_client_request(&mut message)
                        {
                            match serde_json::to_vec(&message) {
                                Ok(line) => Some(line),
                                Err(error) => {
                                    if sender
                                        .send(Event::Stderr(format!(
                                            "Could not normalize ACP message: {error}\n"
                                        )))
                                        .is_err()
                                    {
                                        return;
                                    }
                                    continue;
                                }
                            }
                        } else {
                            None
                        };
                        let result = match provider.as_str() {
                            "pi" => crate::pi_client::classify_transport_message(&message),
                            "muse" => crate::muse_client::classify_transport_message(&message),
                            "codex" => crate::codex_client::classify_transport_message(&message),
                            "acp" => crate::acp_client::classify_transport_message(&message),
                            _ => Err("Unknown provider".into()),
                        };
                        let is_codex_response = provider == "codex"
                            && result.as_ref().is_ok_and(|kind| *kind == "response");
                        let codex_response_id = if is_codex_response {
                            message.get("id").and_then(Value::as_str).map(str::to_owned)
                        } else {
                            None
                        };
                        let codex_response_raw = is_codex_response.then(|| content.to_vec());
                        let acp_response_id = if provider == "acp"
                            && result.as_ref().is_ok_and(|kind| *kind == "response")
                        {
                            message.get("id").and_then(crate::acp_rpc::id_key)
                        } else {
                            None
                        };
                        let classification = match result {
                            Ok(kind) => kind,
                            Err(error) => {
                                if sender
                                    .send(Event::Stderr(format!(
                                        "Invalid {provider} message: {error}\n"
                                    )))
                                    .is_err()
                                {
                                    return;
                                }
                                continue;
                            }
                        };
                        // ACP's former TypeScript adapter dropped malformed
                        // envelopes and its synthetic skills-reload response.
                        // Keep that policy at the native parse boundary.
                        if provider == "acp" && classification == "noise" {
                            continue;
                        }
                        // Forward the already parsed request or response to the
                        // registry. Keep high-volume streaming notifications raw.
                        if (provider == "muse" && matches!(classification, "response" | "request"))
                            || (provider == "pi" && classification == "response")
                        {
                            if sender
                                .send(Event::RpcFrame(classification, message))
                                .is_err()
                            {
                                return;
                            }
                            continue;
                        }
                        drop(message);
                        let event = if provider == "codex" && classification == "response" {
                            Event::CodexResponse {
                                id: codex_response_id,
                                raw: codex_response_raw.unwrap_or_default(),
                            }
                        } else if provider == "acp" && classification == "response" {
                            match acp_response_id {
                                Some(id) => Event::AcpResponse {
                                    id,
                                    raw: content.to_vec(),
                                },
                                // Responses without a valid bounded id cannot match any
                                // registered outbound request; drop them at the reader boundary.
                                None => continue,
                            }
                        } else {
                            let raw = match normalized_line {
                                Some(normalized) => normalized,
                                None => line,
                            };
                            Event::Message(classification, raw)
                        };
                        if sender.send(event).is_err() {
                            return;
                        }
                    }
                    Ok(None) => {
                        let _ = sender.send(Event::StdoutClosed);
                        return;
                    }
                    Err(error) => {
                        let _ = sender.send(Event::ChildError(error.to_string()));
                        return;
                    }
                }
            }
        })?;
    Ok(())
}

fn spawn_stderr_reader(
    stderr: impl Read + Send + 'static,
    sender: SyncSender<Event>,
) -> io::Result<()> {
    thread::Builder::new()
        .name("provider-stderr".to_owned())
        .spawn(move || {
            let mut reader = stderr;
            let mut buffer = [0u8; 8 * 1024];
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) => {
                        let _ = sender.send(Event::StderrClosed);
                        return;
                    }
                    Ok(count) => {
                        let text = String::from_utf8_lossy(&buffer[..count]).into_owned();
                        if sender.send(Event::Stderr(text)).is_err() {
                            return;
                        }
                    }
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(error) => {
                        let _ = sender.send(Event::ChildError(format!("provider stderr: {error}")));
                        return;
                    }
                }
            }
        })?;
    Ok(())
}

fn spawn_waiter(
    child: Arc<Mutex<Child>>,
    sender: SyncSender<Event>,
    custody: ProcessCustody,
    kill_descendants_on_exit: bool,
) -> io::Result<()> {
    thread::Builder::new()
        .name("provider-wait".to_owned())
        .spawn(move || {
            loop {
                let status = match child.lock() {
                    Ok(mut child) => child.try_wait(),
                    Err(_) => {
                        let _ = sender.send(Event::ChildError(
                            "provider process lock poisoned".to_owned(),
                        ));
                        return;
                    }
                };
                match status {
                    Ok(Some(status)) => {
                        if kill_descendants_on_exit {
                            custody.terminate(Some("SIGKILL"));
                        }
                        let (code, signal) = exit_parts(status);
                        let _ = sender.send(Event::ProcessExit(code, signal));
                        return;
                    }
                    Ok(None) => thread::sleep(Duration::from_millis(20)),
                    Err(error) => {
                        let _ = sender
                            .send(Event::ChildError(format!("provider wait failed: {error}")));
                        return;
                    }
                }
            }
        })?;
    Ok(())
}

fn spawn_stdin_writer(
    mut stdin: ChildStdin,
    receiver: Receiver<StdinCommand>,
    sender: SyncSender<Event>,
    end_requested: Arc<AtomicBool>,
    one_shot: bool,
) -> io::Result<()> {
    thread::Builder::new()
        .name("provider-stdin".to_owned())
        .spawn(move || {
            loop {
                let command = if end_requested.load(Ordering::Acquire) {
                    receiver.try_recv().ok()
                } else {
                    receiver.recv().ok()
                };
                match command {
                    Some(StdinCommand::Write { write_id, bytes }) => {
                        if let Err(error) = stdin.write_all(&bytes).and_then(|()| stdin.flush()) {
                            // A one-shot command may reject the prompt before reading it.
                            // Preserve the command's diagnostic and exit status.
                            if one_shot && error.kind() == io::ErrorKind::BrokenPipe {
                                return;
                            }
                            let _ =
                                sender.send(Event::ChildError(format!("provider stdin: {error}")));
                            return;
                        }
                        if sender.send(Event::Written(write_id)).is_err() {
                            return;
                        }
                    }
                    Some(StdinCommand::ProtocolError(bytes)) => {
                        if let Err(error) = stdin.write_all(&bytes).and_then(|()| {
                            stdin.write_all(b"\n")?;
                            stdin.flush()
                        }) {
                            let _ = sender.send(Event::ChildError(format!(
                                "ACP parse-error response write failed: {error}"
                            )));
                            return;
                        }
                    }
                    Some(StdinCommand::CodexRequest {
                        bytes,
                        cancelled,
                        reservation: _reservation,
                    }) => {
                        if cancelled.load(Ordering::Acquire) {
                            continue;
                        }
                        if let Err(error) = stdin.write_all(&bytes).and_then(|()| stdin.flush()) {
                            let _ = sender.send(Event::ChildError(format!(
                                "Codex app-server stdin write failed: {error}"
                            )));
                            return;
                        }
                    }
                    Some(StdinCommand::End) | None => return,
                }
            }
        })?;
    Ok(())
}

fn read_bounded_line<R: BufRead>(reader: &mut R, maximum: usize) -> io::Result<Option<Vec<u8>>> {
    let mut line = Vec::new();
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return if line.is_empty() {
                Ok(None)
            } else {
                Err(invalid_input("provider closed with a partial JSONL frame"))
            };
        }
        let end = available.iter().position(|byte| *byte == b'\n');
        let count = end.map_or(available.len(), |index| index + 1);
        if line.len().saturating_add(count) > maximum {
            return Err(invalid_input("provider JSONL frame exceeds its size limit"));
        }
        line.extend_from_slice(&available[..count]);
        reader.consume(count);
        if end.is_some() {
            return Ok(Some(line));
        }
    }
}

// The JSON has already been validated by the provider parser. Append its
// original bytes verbatim, avoiding a second serialization and preserving
// unknown fields, number spelling and Unicode escape sequences.
fn write_message(writer: &mut impl Write, classification: &str, raw: &[u8]) -> io::Result<()> {
    let prefix = format!(
        r#"{{"kind":"message","classification":{},"raw":"#,
        serde_json::to_string(classification)?
    );
    let len = prefix.len() + raw.len() + 1;
    if len > ACP_MAX_LINE_BYTES + 1024 {
        return Err(invalid_input("Provider envelope too large"));
    }
    writer.write_all(&(len as u32).to_be_bytes())?;
    writer.write_all(&[poracode_framing::FRAME_KIND_JSON])?;
    writer.write_all(prefix.as_bytes())?;
    writer.write_all(raw)?;
    writer.write_all(b"}")?;
    writer.flush()
}

fn write_codex_rpc_result(
    writer: &mut impl Write,
    limit: FrameLimit,
    call_id: &str,
    raw: &[u8],
) -> io::Result<()> {
    let prefix = format!(
        r#"{{"kind":"rpcResult","callId":{},"raw":"#,
        serde_json::to_string(call_id)?
    );
    let length = prefix.len().saturating_add(raw.len()).saturating_add(1);
    limit
        .validate(length)
        .map_err(|error| invalid_input(&error.to_string()))?;
    writer.write_all(&(length as u32).to_be_bytes())?;
    writer.write_all(&[poracode_framing::FRAME_KIND_JSON])?;
    writer.write_all(prefix.as_bytes())?;
    writer.write_all(raw)?;
    writer.write_all(b"}")?;
    writer.flush()
}

fn write_codex_rpc_failure(
    writer: &mut impl Write,
    limit: FrameLimit,
    call_id: &str,
    message: &str,
) -> io::Result<()> {
    write_frame(
        writer,
        limit,
        &json!({"kind":"rpcFailure","callId":call_id,"message":message}),
    )
}

fn required_string<'a>(value: &'a Value, key: &str) -> io::Result<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_input(&format!("provider {key} must be a string")))
}

fn string_array(value: &Value, key: &str) -> io::Result<Vec<String>> {
    let values = value
        .get(key)
        .and_then(Value::as_array)
        .ok_or_else(|| invalid_input(&format!("provider {key} must be an array")))?;
    values
        .iter()
        .map(|value| {
            value
                .as_str()
                .map(str::to_owned)
                .filter(|value| !value.contains('\0'))
                .ok_or_else(|| invalid_input(&format!("provider {key} contains an invalid value")))
        })
        .collect()
}

fn string_map(value: &Value, key: &str) -> io::Result<BTreeMap<String, String>> {
    let Some(value) = value.get(key) else {
        return Ok(BTreeMap::new());
    };
    let map = value
        .as_object()
        .ok_or_else(|| invalid_input(&format!("provider {key} must be an object")))?;
    map.iter()
        .map(|(key, value)| {
            let value = value
                .as_str()
                .filter(|value| {
                    !key.is_empty()
                        && !key.contains('=')
                        && !key.contains('\0')
                        && !value.contains('\0')
                })
                .ok_or_else(|| {
                    invalid_input(&format!("provider {key} contains an invalid value"))
                })?;
            Ok((key.clone(), value.to_owned()))
        })
        .collect()
}

fn exit_parts(status: ExitStatus) -> (Option<i32>, Option<String>) {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        let signal = status.signal().map(signal_name);
        (status.code(), signal)
    }
    #[cfg(not(unix))]
    {
        (status.code(), None)
    }
}

#[cfg(unix)]
fn signal_name(signal: i32) -> String {
    match signal {
        1 => "SIGHUP",
        2 => "SIGINT",
        3 => "SIGQUIT",
        9 => "SIGKILL",
        15 => "SIGTERM",
        _ => "SIGUNKNOWN",
    }
    .to_owned()
}

#[cfg(unix)]
fn terminate_process_tree(pid: u32, requested: Option<&str>) {
    let signal = match requested {
        Some("SIGINT") => 2,
        Some("SIGQUIT") => 3,
        Some("SIGKILL") => 9,
        Some("SIGHUP") => 1,
        _ => 15,
    };
    unsafe extern "C" {
        fn kill(pid: i32, signal: i32) -> i32;
    }
    // Process groups are created by `CommandExt::process_group(0)` above.
    let _ = unsafe { kill(-(pid as i32), signal) };
}

#[cfg(not(any(unix, windows)))]
fn terminate_process_tree(pid: u32, _requested: Option<&str>) {
    let _ = Command::new("kill")
        .args(["-TERM", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn error_frame(message: &str) -> Value {
    json!({ "kind": "error", "message": message })
}

fn send_acp_parse_error(stdin: &SyncSender<StdinCommand>) -> io::Result<()> {
    stdin
        .send(StdinCommand::ProtocolError(
            crate::acp_client::TRANSPORT_PARSE_ERROR.to_vec(),
        ))
        .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "provider stdin closed"))
}

fn invalid_input(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.to_owned())
}

#[cfg(test)]
mod tests {
    use super::{
        CodexInputBudget, DEFAULT_MAX_FRAME_BYTES, Event, FrameLimit, MAX_ONE_SHOT_TIMEOUT_MS,
        MAX_PENDING_CODEX_INPUT_BYTES, StdinCommand, graceful_stdin_eof, is_valid_hello,
        one_shot_timeout_ms, relay_one_shot_output_after_host_closed, spawn_stdout_reader,
        write_codex_rpc_result, write_message,
    };
    #[cfg(unix)]
    use super::{ProcessCustody, RunningProvider, wait_after_host_closed};
    use serde_json::json;
    use std::sync::Arc;

    #[test]
    fn codex_input_budget_follows_queued_bytes_until_writer_drops_command()
    -> Result<(), Box<dyn std::error::Error>> {
        let budget = Arc::new(CodexInputBudget::new());
        let full_frame = budget
            .reserve(MAX_PENDING_CODEX_INPUT_BYTES)
            .ok_or_else(|| std::io::Error::other("maximum-sized Codex frame was not admitted"))?;
        assert!(budget.reserve(1).is_none());

        let queued_frame = StdinCommand::CodexRequest {
            bytes: Vec::new(),
            cancelled: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            reservation: full_frame,
        };
        assert!(budget.reserve(1).is_none());

        drop(queued_frame);
        assert!(budget.reserve(1).is_some());
        Ok(())
    }

    #[test]
    fn validates_only_the_versioned_host_hello() {
        assert!(is_valid_hello(&json!({
            "kind": "hello",
            "protocolVersion": 1,
            "role": "host"
        })));
        assert!(!is_valid_hello(&json!({
            "kind": "hello",
            "protocolVersion": 2,
            "role": "host"
        })));
        assert!(!is_valid_hello(&json!({
            "kind": "hello",
            "protocolVersion": 1,
            "role": "supervisor"
        })));
        assert_eq!(
            FrameLimit::new(DEFAULT_MAX_FRAME_BYTES),
            FrameLimit::new(16 * 1024 * 1024)
        );
    }

    #[test]
    fn typed_frames_preserve_original_json_and_multibyte_lengths() -> std::io::Result<()> {
        let raw = "{\"event\":\"🌊\",\"unknown\":1.00}\n";
        let mut frame = Vec::new();
        write_message(&mut frame, "notification", raw.as_bytes())?;
        assert!(
            frame
                .windows(raw.len())
                .any(|window| window == raw.as_bytes())
        );
        let value = super::read_frame(&mut &frame[..], FrameLimit::new(DEFAULT_MAX_FRAME_BYTES))?;
        assert_eq!(
            value,
            Some(
                json!({"kind":"message","classification":"notification","raw":{"event":"🌊","unknown":1.0}})
            )
        );
        Ok(())
    }

    #[test]
    fn codex_rpc_result_frames_keep_one_original_response_payload() -> std::io::Result<()> {
        let raw = r#"{"jsonrpc":"2.0","id":"poracode-4","result":{"n":1.00,"text":"🌊"}}"#;
        let mut frame = Vec::new();
        write_codex_rpc_result(
            &mut frame,
            FrameLimit::new(DEFAULT_MAX_FRAME_BYTES),
            "poracode-4",
            raw.as_bytes(),
        )?;
        assert!(
            frame
                .windows(raw.len())
                .any(|window| window == raw.as_bytes())
        );
        let value = super::read_frame(&mut &frame[..], FrameLimit::new(DEFAULT_MAX_FRAME_BYTES))?;
        assert_eq!(
            value,
            Some(json!({
                "kind": "rpcResult",
                "callId": "poracode-4",
                "raw": {"jsonrpc":"2.0","id":"poracode-4","result":{"n":1.0,"text":"🌊"}}
            }))
        );
        Ok(())
    }

    #[test]
    fn codex_stdout_routes_responses_to_correlation_without_duplicate_messages()
    -> std::io::Result<()> {
        use std::io::Cursor;
        use std::sync::mpsc;

        let raw = r#"{"jsonrpc":"2.0","id":"poracode-4","result":{"unknown":1.00}}"#;
        let mut input = raw.as_bytes().to_vec();
        input.push(b'\n');
        let (sender, receiver) = mpsc::sync_channel(super::EVENT_QUEUE_CAPACITY);
        spawn_stdout_reader(Cursor::new(input), sender, "codex".to_owned())?;

        let Event::CodexResponse { id, raw: response } =
            receiver.recv().map_err(std::io::Error::other)?
        else {
            return Err(std::io::Error::other("expected correlated Codex response"));
        };
        assert_eq!(id.as_deref(), Some("poracode-4"));
        assert_eq!(response.as_slice(), raw.as_bytes());
        assert!(matches!(
            receiver.recv().map_err(std::io::Error::other)?,
            Event::StdoutClosed
        ));
        Ok(())
    }

    #[test]
    fn acp_jsonl_transport_normalizes_requests_and_preserves_event_order() -> std::io::Result<()> {
        use std::io::Cursor;
        use std::sync::mpsc;

        let input = concat!(
            "{broken}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":\"skills-reload\",\"result\":{}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{},\"error\":{}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"fs/read_text_file\",\"params\":{\"path\":\"/x\",\"line\":\"bad\"}}\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"s\"}}\n"
        );
        let (sender, receiver) = mpsc::sync_channel(super::EVENT_QUEUE_CAPACITY);
        spawn_stdout_reader(
            Cursor::new(input.as_bytes().to_vec()),
            sender,
            "acp".to_owned(),
        )?;

        assert!(matches!(
            receiver.recv().map_err(std::io::Error::other)?,
            Event::ParseError
        ));
        let Event::Message(classification, request) =
            receiver.recv().map_err(std::io::Error::other)?
        else {
            return Err(std::io::Error::other("expected normalized ACP request"));
        };
        assert_eq!(classification, "request");
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&request).map_err(std::io::Error::other)?,
            json!({"jsonrpc":"2.0","id":2,"method":"fs/read_text_file","params":{"path":"/x"}})
        );
        let Event::Message(classification, notification) =
            receiver.recv().map_err(std::io::Error::other)?
        else {
            return Err(std::io::Error::other("expected ACP notification"));
        };
        assert_eq!(classification, "notification");
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&notification)
                .map_err(std::io::Error::other)?,
            json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s"}})
        );
        assert!(matches!(
            receiver.recv().map_err(std::io::Error::other)?,
            Event::StdoutClosed
        ));
        Ok(())
    }

    #[test]
    fn acp_stdout_drops_responses_with_uncorrelatable_or_oversized_ids() -> std::io::Result<()> {
        use std::io::Cursor;
        use std::sync::mpsc;

        let oversized_id = "r".repeat(crate::acp_rpc::MAX_REQUEST_ID_BYTES + 1);
        let input = format!(
            "{{\"jsonrpc\":\"2.0\",\"id\":\"{oversized_id}\",\"result\":{{}}}}\n\
             {{\"jsonrpc\":\"2.0\",\"id\":{{\"nested\":true}},\"result\":{{}}}}\n\
             {{\"jsonrpc\":\"2.0\",\"id\":\"ok-1\",\"result\":{{\"ok\":true}}}}\n"
        );
        let (sender, receiver) = mpsc::sync_channel(super::EVENT_QUEUE_CAPACITY);
        spawn_stdout_reader(Cursor::new(input.into_bytes()), sender, "acp".to_owned())?;

        let Event::AcpResponse { id, .. } = receiver.recv().map_err(std::io::Error::other)? else {
            return Err(std::io::Error::other("expected valid ACP response"));
        };
        assert_eq!(id, "\"ok-1\"");
        assert!(matches!(
            receiver.recv().map_err(std::io::Error::other)?,
            Event::StdoutClosed
        ));
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn acp_parse_error_round_trips_before_normalized_stdio_messages() -> std::io::Result<()> {
        use std::process::{Command, Stdio};
        use std::sync::atomic::AtomicBool;
        use std::sync::{Arc, mpsc};
        use tempfile::tempdir;

        let directory = tempdir()?;
        let received_path = directory.path().join("parse-error.json");
        let script = concat!(
            "printf '{broken}\\n'; ",
            "IFS= read -r line; printf '%s\\n' \"$line\" > \"$1\"; ",
            "printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"fs/read_text_file\",\"params\":{\"path\":\"/x\",\"line\":\"bad\"}}'"
        );
        let mut child = Command::new("sh")
            .args(["-c", script, "provider-test"])
            .arg(&received_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| std::io::Error::other("provider stdin unavailable"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| std::io::Error::other("provider stdout unavailable"))?;
        let (events_sender, events_receiver) = mpsc::sync_channel(super::EVENT_QUEUE_CAPACITY);
        let (stdin_sender, stdin_receiver) = mpsc::sync_channel(8);
        super::spawn_stdin_writer(
            stdin,
            stdin_receiver,
            events_sender.clone(),
            Arc::new(AtomicBool::new(false)),
            false,
        )?;
        spawn_stdout_reader(stdout, events_sender.clone(), "acp".to_owned())?;

        assert!(matches!(
            events_receiver.recv().map_err(std::io::Error::other)?,
            Event::ParseError
        ));
        super::send_acp_parse_error(&stdin_sender)?;
        let Event::Message(classification, normalized) =
            events_receiver.recv().map_err(std::io::Error::other)?
        else {
            return Err(std::io::Error::other("expected normalized ACP request"));
        };
        assert_eq!(classification, "request");
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&normalized)
                .map_err(std::io::Error::other)?,
            json!({"jsonrpc":"2.0","id":2,"method":"fs/read_text_file","params":{"path":"/x"}})
        );
        assert!(matches!(
            events_receiver.recv().map_err(std::io::Error::other)?,
            Event::StdoutClosed
        ));
        drop(stdin_sender);
        drop(events_sender);
        if !child.wait()?.success() {
            return Err(std::io::Error::other(
                "synthetic provider exited unsuccessfully",
            ));
        }
        assert_eq!(
            std::fs::read_to_string(received_path)?,
            "{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{\"code\":-32700,\"message\":\"Parse error\"}}\n"
        );
        Ok(())
    }

    #[test]
    fn one_shot_timeout_is_optional_bounded_and_scoped_to_one_shot() {
        assert!(matches!(
            one_shot_timeout_ms(&json!({"kind":"start"}), "one-shot"),
            Ok(None)
        ));
        assert!(matches!(
            one_shot_timeout_ms(&json!({"kind":"start","timeoutMs":1500}), "one-shot"),
            Ok(Some(1500))
        ));
        for value in [
            json!(0),
            json!(-1),
            json!(1.5),
            json!(MAX_ONE_SHOT_TIMEOUT_MS + 1),
            json!("1000"),
        ] {
            assert!(one_shot_timeout_ms(&json!({"timeoutMs":value}), "one-shot").is_err());
        }
        assert!(one_shot_timeout_ms(&json!({"timeoutMs":1000}), "pi").is_err());
        assert!(one_shot_timeout_ms(&json!({"timeoutMs":null}), "one-shot").is_err());
    }

    #[test]
    fn sync_one_shot_host_eof_keeps_output_relay_only_after_explicit_stdin_end() {
        assert!(relay_one_shot_output_after_host_closed(
            "one-shot",
            Some(5000),
            true
        ));
        assert!(!relay_one_shot_output_after_host_closed(
            "one-shot",
            Some(5000),
            false
        ));
        assert!(!relay_one_shot_output_after_host_closed(
            "one-shot", None, true
        ));
        assert!(!relay_one_shot_output_after_host_closed(
            "pi",
            Some(5000),
            true
        ));
    }

    #[test]
    fn graceful_stdin_eof_is_opt_in_and_scoped_to_one_shot() {
        assert!(!graceful_stdin_eof(&json!({"kind":"start"}), "one-shot").unwrap_or(true));
        assert!(
            graceful_stdin_eof(&json!({"kind":"start","gracefulStdinEof":true}), "one-shot")
                .unwrap_or(false)
        );
        assert!(
            graceful_stdin_eof(&json!({"kind":"start","gracefulStdinEof":true}), "acp").is_err()
        );
        assert!(
            graceful_stdin_eof(
                &json!({"kind":"start","gracefulStdinEof":"yes"}),
                "one-shot"
            )
            .is_err()
        );
    }

    #[cfg(unix)]
    #[test]
    fn opt_in_transport_eof_closes_stdin_before_killing_child() -> std::io::Result<()> {
        use std::os::unix::process::CommandExt;
        use std::process::{Command, Stdio};
        use std::sync::atomic::AtomicBool;
        use std::sync::mpsc;
        use std::sync::{Arc, Mutex};
        use std::thread;
        use std::time::Instant;
        use tempfile::tempdir;

        let directory = tempdir()?;
        let marker = directory.path().join("stdin-ended");
        let mut command = Command::new("sh");
        command
            .args([
                "-c",
                "cat >/dev/null; printf ok > \"$1\"",
                "device-hub-test",
            ])
            .arg(&marker)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0);
        let mut child = command.spawn()?;
        let pid = child.id();
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| std::io::Error::other("child stdin unavailable"))?;
        let child = Arc::new(Mutex::new(child));
        let (stdin_sender, stdin_receiver) = mpsc::sync_channel(8);
        thread::spawn(move || {
            let _stdin = stdin;
            while let Ok(command) = stdin_receiver.recv() {
                if matches!(command, StdinCommand::End) {
                    break;
                }
            }
        });
        let (events_sender, events_receiver) = mpsc::sync_channel(4);
        let waited_child = Arc::clone(&child);
        thread::spawn(move || {
            loop {
                let status = match waited_child.lock() {
                    Ok(mut child) => child.try_wait(),
                    Err(_) => return,
                };
                match status {
                    Ok(Some(status)) => {
                        let _ = events_sender.send(Event::ProcessExit(status.code(), None));
                        let _ = events_sender.send(Event::StdoutClosed);
                        let _ = events_sender.send(Event::StderrClosed);
                        return;
                    }
                    Ok(None) => thread::sleep(std::time::Duration::from_millis(10)),
                    Err(_) => return,
                }
            }
        });
        let provider = RunningProvider {
            child,
            stdin: stdin_sender,
            stdin_end_requested: Arc::new(AtomicBool::new(false)),
            pid,
            custody: ProcessCustody::ProcessGroup(pid),
            _private_dir: None,
        };
        let started = Instant::now();
        wait_after_host_closed(&events_receiver, &provider, false, false, false)?;
        if started.elapsed() > std::time::Duration::from_secs(3) {
            return Err(std::io::Error::other(
                "stdin EOF did not stop child promptly",
            ));
        }
        if std::fs::read_to_string(marker)? != "ok" {
            return Err(std::io::Error::other("child did not observe stdin EOF"));
        }
        Ok(())
    }
}
