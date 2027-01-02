//! Kernel handles, atomic job membership, ConPTY creation, and process identity.
use super::execution::LaunchGate;
use super::job_capture::Capture;
use crate::protocol::{Start, StartMode};
use crate::reconcile_decision::{
    AbsentJobDecision, JobCompletion, RootPidState, classify_absent_job, classify_job_completion,
    classify_root_pid_creation,
};
use std::ffi::c_void;
use std::fs::File;
use std::mem::{ManuallyDrop, size_of};
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use windows::Wdk::System::SystemInformation::{
    NtQuerySystemInformation, SYSTEM_INFORMATION_CLASS, SystemProcessInformation,
};
use windows::Win32::Foundation::{
    CloseHandle, DUPLICATE_SAME_ACCESS, DuplicateHandle, ERROR_ACCESS_DENIED, ERROR_ALREADY_EXISTS,
    ERROR_FILE_NOT_FOUND, ERROR_INVALID_PARAMETER, ERROR_MORE_DATA, FILETIME, GetLastError, HANDLE,
    HANDLE_FLAG_INHERIT, STATUS_INFO_LENGTH_MISMATCH, SetHandleInformation, SetLastError,
    UNICODE_STRING, WAIT_OBJECT_0, WAIT_TIMEOUT, WIN32_ERROR,
};
use windows::Win32::Globalization::{
    CSTR_EQUAL, CSTR_GREATER_THAN, CSTR_LESS_THAN, CompareStringOrdinal,
};
use windows::Win32::System::Console::{COORD, ClosePseudoConsole, CreatePseudoConsole, HPCON};
use windows::Win32::System::JobObjects::{
    CreateJobObjectW, IsProcessInJob, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_BASIC_PROCESS_ID_LIST,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectBasicAccountingInformation,
    JobObjectBasicProcessIdList, JobObjectExtendedLimitInformation, OpenJobObjectW,
    QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
};
use windows::Win32::System::Pipes::CreatePipe;
use windows::Win32::System::RemoteDesktop::{
    ProcessIdToSessionId, WTSFreeMemory, WTSINFOW, WTSQuerySessionInformationW, WTSSessionInfo,
};
use windows::Win32::System::Threading::{
    CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessW,
    DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT, GetCurrentProcess,
    GetExitCodeProcess, GetProcessTimes, InitializeProcThreadAttributeList,
    LPPROC_THREAD_ATTRIBUTE_LIST, OpenProcess, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    PROC_THREAD_ATTRIBUTE_JOB_LIST, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, PROCESS_INFORMATION,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, ResumeThread, STARTF_USESHOWWINDOW,
    STARTF_USESTDHANDLES, STARTUPINFOEXW, UpdateProcThreadAttribute, WaitForSingleObject,
};
use windows::core::{PCWSTR, PWSTR};

pub(crate) struct Owned(pub(crate) HANDLE);
// Kernel handles can be moved to another thread; each Owned has one owner.
unsafe impl Send for Owned {}
impl Drop for Owned {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}
impl Owned {
    pub(crate) fn into_file(self) -> File {
        let this = ManuallyDrop::new(self);
        // The non-inheritable pipe handle is transferred exactly once to File.
        unsafe { File::from_raw_handle(this.0.0) }
    }
}
pub(crate) struct Pseudo(pub(crate) Option<HPCON>);
impl Drop for Pseudo {
    fn drop(&mut self) {
        if let Some(h) = self.0.take() {
            unsafe {
                ClosePseudoConsole(h);
            }
        }
    }
}
struct Attributes {
    _buffer: Vec<usize>,
    job_handles: Box<[HANDLE; 1]>,
    stdio: Option<Box<[HANDLE; 3]>>,
    list: LPPROC_THREAD_ATTRIBUTE_LIST,
}
impl Drop for Attributes {
    fn drop(&mut self) {
        unsafe {
            DeleteProcThreadAttributeList(self.list);
        }
    }
}
impl Attributes {
    fn new(job: HANDLE, pseudo: Option<HPCON>, stdio: Option<[HANDLE; 3]>) -> Result<Self, ()> {
        let mut size = 0;
        // The first call intentionally queries the size and returns an error.
        unsafe {
            let _ = InitializeProcThreadAttributeList(None, 2, None, &mut size);
        }
        if size == 0 {
            return Err(());
        }
        let mut buffer = vec![0usize; size.div_ceil(size_of::<usize>())];
        let list = LPPROC_THREAD_ATTRIBUTE_LIST(buffer.as_mut_ptr().cast());
        unsafe {
            InitializeProcThreadAttributeList(Some(list), 2, None, &mut size).map_err(|_| ())?;
        }
        let job_handles = Box::new([job]);
        let attributes = Self {
            _buffer: buffer,
            job_handles,
            stdio: stdio.map(Box::new),
            list,
        };
        // JOB_LIST points to an array of HANDLEs. PSEUDOCONSOLE takes the
        // HPCON value itself, as required by the process attribute API.
        unsafe {
            UpdateProcThreadAttribute(
                list,
                0,
                PROC_THREAD_ATTRIBUTE_JOB_LIST as usize,
                Some(attributes.job_handles.as_ptr().cast()),
                size_of::<HANDLE>(),
                None,
                None,
            )
            .map_err(|_| ())?;
            if let Some(pseudo) = pseudo {
                UpdateProcThreadAttribute(
                    list,
                    0,
                    PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
                    Some(pseudo.0 as *const c_void),
                    size_of::<HPCON>(),
                    None,
                    None,
                )
                .map_err(|_| ())?;
            } else {
                let handles = attributes.stdio.as_ref().ok_or(())?;
                // CreateProcess refuses a list that names a handle twice, and
                // merged stderr is the stdout handle.
                let distinct = if handles[1] == handles[2] { 2 } else { 3 };
                for handle in handles.iter() {
                    SetHandleInformation(*handle, HANDLE_FLAG_INHERIT.0, HANDLE_FLAG_INHERIT)
                        .map_err(|_| ())?;
                }
                UpdateProcThreadAttribute(
                    list,
                    0,
                    PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                    Some(handles.as_ptr().cast()),
                    size_of::<HANDLE>() * distinct,
                    None,
                    None,
                )
                .map_err(|_| ())?;
            }
        }
        Ok(attributes)
    }
}

fn pipe() -> Result<(Owned, Owned), ()> {
    let (mut read, mut write) = (HANDLE::default(), HANDLE::default());
    unsafe {
        CreatePipe(&mut read, &mut write, None, 0).map_err(|_| ())?;
    }
    Ok((Owned(read), Owned(write)))
}
fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(Some(0)).collect()
}

fn command_line(command: &str, args: &[String]) -> Vec<u16> {
    fn quote(value: &str, out: &mut String) {
        if !value.is_empty() && !value.chars().any(|c| c == ' ' || c == '\t' || c == '"') {
            out.push_str(value);
            return;
        }
        out.push('"');
        let mut slashes = 0;
        for c in value.chars() {
            if c == '\\' {
                slashes += 1;
                continue;
            }
            if c == '"' {
                out.extend(std::iter::repeat_n('\\', slashes * 2 + 1));
            } else {
                out.extend(std::iter::repeat_n('\\', slashes));
            }
            slashes = 0;
            out.push(c);
        }
        out.extend(std::iter::repeat_n('\\', slashes * 2));
        out.push('"');
    }
    let mut line = String::new();
    quote(command, &mut line);
    for arg in args {
        line.push(' ');
        quote(arg, &mut line);
    }
    wide(&line)
}
fn environment(start: &Start) -> Vec<u16> {
    let mut entries: Vec<_> = start
        .env
        .iter()
        .map(|(name, value)| (name.encode_utf16().collect::<Vec<_>>(), value))
        .collect();
    // Windows names compare case-insensitively. For aliases, use Node's
    // child-process tie precedence: the first UTF-16-lexicographic spelling
    // wins (for example, PATH before Path). The supervisor can emit both.
    entries.sort_by(
        |(a, _), (b, _)| match unsafe { CompareStringOrdinal(a, b, true) } {
            CSTR_LESS_THAN => std::cmp::Ordering::Less,
            CSTR_GREATER_THAN => std::cmp::Ordering::Greater,
            _ => a.cmp(b),
        },
    );
    entries.dedup_by(|(a, _), (b, _)| unsafe { CompareStringOrdinal(a, b, true) == CSTR_EQUAL });
    let mut block = Vec::new();
    for (name, value) in entries {
        block.extend(name);
        block.push(u16::from(b'='));
        block.extend(value.encode_utf16());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    block
}

pub(crate) fn coord(cols: u16, rows: u16) -> COORD {
    COORD {
        X: cols as i16,
        Y: rows as i16,
    }
}
fn creation_time(process: HANDLE) -> Option<String> {
    let (mut creation, mut exit, mut kernel, mut user) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    unsafe {
        GetProcessTimes(process, &mut creation, &mut exit, &mut kernel, &mut user).ok()?;
    }
    Some(
        ((u64::from(creation.dwHighDateTime) << 32) | u64::from(creation.dwLowDateTime))
            .to_string(),
    )
}
pub(super) fn service_creation_time() -> Result<String, ()> {
    creation_time(unsafe { GetCurrentProcess() }).ok_or(())
}
pub(super) fn session_identity() -> Result<String, ()> {
    #[repr(C)]
    #[derive(Default)]
    struct BootEnvironment {
        identifier: [u8; 16],
        firmware: u32,
        flags: u64,
    }
    let mut boot = BootEnvironment::default();
    let mut returned = 0;
    let status = unsafe {
        NtQuerySystemInformation(
            SYSTEM_INFORMATION_CLASS(90),
            (&mut boot as *mut BootEnvironment).cast(),
            size_of::<BootEnvironment>() as u32,
            &mut returned,
        )
    };
    if status.0 < 0 || boot.identifier == [0; 16] {
        return Err(());
    }
    let mut id = 0;
    unsafe {
        ProcessIdToSessionId(std::process::id(), &mut id).map_err(|_| ())?;
    }
    let logon = if id == 0 {
        0
    } else {
        let mut buffer = PWSTR::null();
        let mut len = 0;
        unsafe {
            WTSQuerySessionInformationW(None, id, WTSSessionInfo, &mut buffer, &mut len)
                .map_err(|_| ())?;
        }
        let result = if !buffer.is_null() && len as usize >= size_of::<WTSINFOW>() {
            let info = unsafe { &*buffer.0.cast::<WTSINFOW>() };
            if info.SessionId == id && info.LogonTime > 0 {
                Some(info.LogonTime)
            } else {
                None
            }
        } else {
            None
        };
        unsafe {
            WTSFreeMemory(buffer.0.cast());
        }
        result.ok_or(())?
    };
    let boot_id: String = boot.identifier.iter().map(|b| format!("{b:02x}")).collect();
    Ok(format!("{boot_id}:{id}:{logon}"))
}
fn session_boot(session: &str) -> Option<&str> {
    let mut parts = session.split(':');
    let boot = parts.next()?;
    let id = parts.next()?;
    let logon = parts.next()?;
    if parts.next().is_some()
        || boot.len() != 32
        || boot
            .bytes()
            .any(|b| !b.is_ascii_digit() && !(b'a'..=b'f').contains(&b))
        || boot.bytes().all(|b| b == b'0')
    {
        return None;
    }
    let session_id = id.parse::<u32>().ok()?;
    let logon_time = logon.parse::<i64>().ok()?;
    if session_id.to_string() != id
        || logon_time.to_string() != logon
        || (session_id == 0 && logon_time != 0)
        || (session_id != 0 && logon_time <= 0)
    {
        return None;
    }
    Some(boot)
}
fn different_boot(previous: &str, current: &str) -> Result<bool, ()> {
    Ok(session_boot(previous).ok_or(())? != session_boot(current).ok_or(())?)
}
pub(super) fn service_identity_live(
    pid: u32,
    creation: &str,
    previous_session: &str,
    session: &str,
) -> Result<bool, ()> {
    if different_boot(previous_session, session) == Ok(true) {
        return Ok(false);
    }
    process_identity_live(pid, creation)
}
pub(super) fn process_identity_live(pid: u32, creation: &str) -> Result<bool, ()> {
    let process = match unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            false,
            pid,
        )
    } {
        Ok(handle) => Owned(handle),
        Err(error) if error.code() == ERROR_INVALID_PARAMETER.to_hresult() => return Ok(false),
        Err(_) => return Err(()),
    };
    let actual = creation_time(process.0).ok_or(())?;
    if actual != creation {
        return Ok(false);
    }
    Ok(process_exit(process.0)?.is_none())
}
pub(crate) struct Job {
    handle: Owned,
    name: String,
    capture: Option<Capture>,
}

impl std::ops::Deref for Job {
    type Target = Owned;
    fn deref(&self) -> &Owned {
        &self.handle
    }
}

impl Job {
    pub(crate) fn terminate(&self, known: Option<(u32, HANDLE)>) -> Result<Termination, ()> {
        terminate_job_with_capture(self.handle.0, known, self.capture.as_ref())
    }

    /// Drop this executor's `KILL_ON_JOB_CLOSE` handle and prove kernel
    /// absence (`ERROR_FILE_NOT_FOUND`) plus root exit. Any external handle
    /// holding the job open causes `OpenJobObjectW` to succeed and fails closed.
    pub(crate) fn close_and_verify_absent(
        self,
        root: Option<HANDLE>,
        deadline: std::time::Instant,
    ) -> bool {
        let name = self.name.clone();
        drop(self);
        verify_job_absent_and_root_exited(&name, root, deadline)
    }
}

pub(crate) struct Running {
    pub(crate) job: Job,
    pub(crate) pseudo: Pseudo,
    pub(crate) process: Owned,
    pub(crate) pid: u32,
    pub(crate) creation: Option<String>,
    pub(crate) input: Option<File>,
    pub(crate) output: Option<File>,
    /// The child's stderr, when the caller keeps its tail.
    pub(crate) errors: Option<File>,
    pub(crate) cols: u16,
    pub(crate) rows: u16,
}
pub(crate) enum LaunchFailure {
    ConfirmedRetired,
    Unconfirmed,
}

/// A durable starting record may only be committed after this succeeds.
pub(crate) fn create_job(job_name: &str) -> Result<Job, ()> {
    let name = wide(job_name);
    unsafe {
        SetLastError(WIN32_ERROR(0));
    }
    let job = Owned(unsafe { CreateJobObjectW(None, PCWSTR(name.as_ptr())).map_err(|_| ())? });
    if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        // This is a foreign object: never apply limits or terminate it.
        return Err(());
    }
    let capture = Capture::attach(job.0).ok();
    Ok(Job {
        handle: job,
        name: job_name.to_owned(),
        capture,
    })
}

pub(crate) fn launch(start: Start, job: Job, gate: &LaunchGate) -> Result<Running, LaunchFailure> {
    let env = environment(&start);
    let mut terminated = None;
    let created = gate
        .create(|| -> Result<_, ()> {
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            unsafe {
                SetInformationJobObject(
                    job.0,
                    JobObjectExtendedLimitInformation,
                    (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
                .map_err(|_| ())?;
            }
            let (pty_input, our_input) = pipe()?;
            let (our_output, pty_output) = pipe()?;
            let mut startup = STARTUPINFOEXW::default();
            startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
            startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            let mut flags =
                EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED;
            let mut pseudo = Pseudo(None);
            let stderr;
            let mut kept_stderr = None;
            let stdio = match start.mode {
                StartMode::Pty => {
                    // Null standard handles let ConPTY establish its own streams.
                    pseudo.0 = Some(unsafe {
                        CreatePseudoConsole(
                            coord(start.cols, start.rows),
                            pty_input.0,
                            pty_output.0,
                            0,
                        )
                        .map_err(|_| ())?
                    });
                    drop(pty_input);
                    drop(pty_output);
                    None
                }
                StartMode::Pipe | StartMode::PipeMerged | StartMode::PipeTail => {
                    // Structured protocols require raw bytes. Do not mix provider
                    // diagnostics into stdout unless the caller asked for both, or inherit the executor control pipe.
                    // Native agents and shims alike need a hidden console for
                    // descendants to inherit. Detaching also breaks WSL stdin.
                    flags |= CREATE_NO_WINDOW;
                    startup.StartupInfo.dwFlags |= STARTF_USESHOWWINDOW;
                    startup.StartupInfo.wShowWindow = 0; // SW_HIDE
                    stderr = File::create("NUL").map_err(|_| ())?;
                    let error = match start.mode {
                        StartMode::PipeMerged => pty_output.0,
                        StartMode::PipeTail => {
                            let (read, write) = pipe()?;
                            let handle = write.0;
                            // The write end lives until the child holds it.
                            kept_stderr = Some((read, write));
                            handle
                        }
                        _ => HANDLE(stderr.as_raw_handle()),
                    };
                    startup.StartupInfo.hStdInput = pty_input.0;
                    startup.StartupInfo.hStdOutput = pty_output.0;
                    startup.StartupInfo.hStdError = error;
                    Some([pty_input.0, pty_output.0, error])
                }
            };
            let attributes = Attributes::new(job.0, pseudo.0, stdio)?;
            startup.lpAttributeList = attributes.list;
            let mut process = PROCESS_INFORMATION::default();
            let mut command = command_line(&start.command, &start.args);
            let cwd = wide(&start.cwd);
            if !gate.can_create() {
                return Err(());
            }
            // Pipe children inherit only the three explicit handles. Both modes
            // join the job atomically, even if the executor dies during startup.
            unsafe {
                CreateProcessW(
                    PCWSTR::null(),
                    Some(PWSTR(command.as_mut_ptr())),
                    None,
                    None,
                    stdio.is_some(),
                    flags,
                    Some(env.as_ptr().cast()),
                    PCWSTR(cwd.as_ptr()),
                    &startup.StartupInfo,
                    &mut process,
                )
                .map_err(|_| ())?;
            }
            let child = Owned(process.hProcess);
            let thread = Owned(process.hThread);
            let creation = creation_time(child.0);
            if let Some(capture) = &job.capture {
                capture.set_root(process.dwProcessId);
            }
            if gate.is_stopped()
                || creation.is_none()
                || unsafe { ResumeThread(thread.0) } == u32::MAX
            {
                // ClosePseudoConsole can wait on a suspended child. Terminate
                // it while its identity-bound handle and the job are held.
                terminated = Some(job.terminate(Some((process.dwProcessId, child.0))));
                return Err(());
            }
            Ok((
                pseudo,
                child,
                process.dwProcessId,
                creation,
                our_input.into_file(),
                our_output.into_file(),
                kept_stderr.map(|(read, _write)| read.into_file()),
            ))
        })
        .unwrap_or(Err(()));
    match created {
        Ok((pseudo, process, pid, creation, input, output, errors)) => Ok(Running {
            job,
            pseudo,
            process,
            pid,
            creation,
            input: Some(input),
            output: Some(output),
            errors,
            cols: start.cols,
            rows: start.rows,
        }),
        Err(()) => {
            // Capture member handles before termination removes them from the job list.
            let termination = terminated
                .unwrap_or_else(|| job.terminate(None))
                .map_err(|()| LaunchFailure::Unconfirmed)?;
            let deadline = std::time::Instant::now() + super::DRAIN_LIMIT;
            loop {
                match termination.complete_status(job.0) {
                    JobCompletion::Proven => return Err(LaunchFailure::ConfirmedRetired),
                    JobCompletion::CaptureMismatchActiveZero => {
                        return if job.close_and_verify_absent(None, deadline) {
                            Err(LaunchFailure::ConfirmedRetired)
                        } else {
                            Err(LaunchFailure::Unconfirmed)
                        };
                    }
                    JobCompletion::Failed => return Err(LaunchFailure::Unconfirmed),
                    JobCompletion::Pending if std::time::Instant::now() < deadline => {
                        std::thread::sleep(super::POLL)
                    }
                    JobCompletion::Pending => return Err(LaunchFailure::Unconfirmed),
                }
            }
        }
    }
}

/// Read one PID's creation timestamp from the kernel process snapshot without
/// requiring `OpenProcess` rights (used only when `OpenProcess` returns
/// `ERROR_ACCESS_DENIED`, e.g. PID reuse by an elevated/SYSTEM/PPL process).
fn system_process_creation_time(pid: u32) -> Result<Option<String>, ()> {
    #[repr(C)]
    struct SystemProcessHeader {
        next_entry_offset: u32,
        number_of_threads: u32,
        working_set_private_size: i64,
        hard_fault_count: u32,
        number_of_threads_high_watermark: u32,
        cycle_time: u64,
        create_time: i64,
        user_time: i64,
        kernel_time: i64,
        image_name: UNICODE_STRING,
        base_priority: i32,
        unique_process_id: HANDLE,
    }
    const MAX_BYTES: usize = 64 * 1024 * 1024;
    let mut words = (64 * 1024) / size_of::<u64>();
    let mut buffer;
    let written: usize;
    loop {
        let byte_len = words.saturating_mul(size_of::<u64>());
        if byte_len > MAX_BYTES {
            return Err(());
        }
        buffer = vec![0u64; words];
        let mut returned: u32 = 0;
        let status = unsafe {
            NtQuerySystemInformation(
                SystemProcessInformation,
                buffer.as_mut_ptr().cast(),
                u32::try_from(byte_len).map_err(|_| ())?,
                &mut returned,
            )
        };
        if status == STATUS_INFO_LENGTH_MISMATCH {
            let needed = (returned as usize).div_ceil(size_of::<u64>());
            words = needed.max(words.saturating_mul(2));
            continue;
        }
        if status.0 < 0 {
            return Err(());
        }
        written = (returned as usize).min(byte_len);
        break;
    }
    let bytes = unsafe { std::slice::from_raw_parts(buffer.as_ptr().cast::<u8>(), written) };
    let mut offset = 0usize;
    let header_size = size_of::<SystemProcessHeader>();
    let align = std::mem::align_of::<SystemProcessHeader>();
    while offset
        .checked_add(header_size)
        .is_some_and(|end| end <= bytes.len())
    {
        if !offset.is_multiple_of(align) {
            return Err(());
        }
        let header = unsafe { &*bytes.as_ptr().add(offset).cast::<SystemProcessHeader>() };
        if header.unique_process_id.0 as usize == pid as usize {
            let ticks = u64::try_from(header.create_time).map_err(|_| ())?;
            return Ok(Some(ticks.to_string()));
        }
        if header.next_entry_offset == 0 {
            break;
        }
        let next = offset
            .checked_add(header.next_entry_offset as usize)
            .ok_or(())?;
        if next <= offset || next > bytes.len() {
            return Err(());
        }
        offset = next;
    }
    Ok(None)
}

/// Inspect the recorded root PID using minimal rights first so PID reuse by an
/// elevated or protected process never fails closed on `PROCESS_SYNCHRONIZE`.
fn inspect_root_pid(
    record: &crate::store::Record,
) -> Result<(Option<Owned>, Option<Owned>, RootPidState), ()> {
    let (Some(pid), Some(expected)) = (record.pid, record.creation.as_deref()) else {
        return Ok((None, None, RootPidState::Gone));
    };
    match unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) } {
        Ok(handle) => {
            let query_handle = Owned(handle);
            let actual = creation_time(query_handle.0).ok_or(())?;
            if actual != expected {
                return Ok((None, Some(query_handle), RootPidState::Reused));
            }
            match unsafe {
                OpenProcess(
                    PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                    false,
                    pid,
                )
            } {
                Ok(sync_handle) => {
                    let sync_handle = Owned(sync_handle);
                    if creation_time(sync_handle.0).as_deref() != Some(expected) {
                        return Ok((None, Some(sync_handle), RootPidState::Reused));
                    }
                    let live = process_exit(sync_handle.0)?.is_none();
                    let state = classify_root_pid_creation(expected, Some(expected), live);
                    Ok((Some(sync_handle), None, state))
                }
                Err(error) if error.code() == ERROR_INVALID_PARAMETER.to_hresult() => {
                    Ok((None, None, RootPidState::Gone))
                }
                Err(_) => Ok((None, None, RootPidState::Unverifiable)),
            }
        }
        Err(error) if error.code() == ERROR_INVALID_PARAMETER.to_hresult() => {
            Ok((None, None, RootPidState::Gone))
        }
        Err(error) if error.code() == ERROR_ACCESS_DENIED.to_hresult() => {
            match system_process_creation_time(pid) {
                Ok(None) => Ok((None, None, RootPidState::Gone)),
                Ok(Some(actual)) => {
                    let state = classify_root_pid_creation(expected, Some(&actual), true);
                    if state == RootPidState::Reused {
                        Ok((None, None, RootPidState::Reused))
                    } else {
                        // Creation time matched an access-denied live process;
                        // fail closed because we cannot wait on it safely.
                        Ok((None, None, RootPidState::Unverifiable))
                    }
                }
                Err(()) => Ok((None, None, RootPidState::Unverifiable)),
            }
        }
        Err(_) => Err(()),
    }
}

fn verify_job_absent_and_root_exited(
    job_name: &str,
    root: Option<HANDLE>,
    deadline: std::time::Instant,
) -> bool {
    let name = wide(job_name);
    loop {
        match unsafe { OpenJobObjectW(0x0004, false, PCWSTR(name.as_ptr())) } {
            Err(error) if error.code() == ERROR_FILE_NOT_FOUND.to_hresult() => {
                return match root {
                    Some(handle) => wait_exit(handle, deadline).is_ok(),
                    None => true,
                };
            }
            Ok(handle) => {
                let _ = Owned(handle);
                if std::time::Instant::now() >= deadline {
                    return false;
                }
                std::thread::sleep(super::POLL);
            }
            Err(_) => return false,
        }
    }
}

/// A name collision or contradictory PID/job membership is never signalled.
pub(super) fn reconcile(
    record: &crate::store::Record,
    session: &str,
    deadline: std::time::Instant,
) -> Result<(), ()> {
    if std::time::Instant::now() >= deadline {
        return Err(());
    }
    reconcile_inner(record, session, Some(deadline))
}

/// Like [`reconcile`], but when `wait_deadline` is `None` (because an earlier
/// record exhausted `classify`'s shared wait budget), still evaluates fast
/// non-blocking proofs (different boot, or absent job with dead/reused root)
/// instead of starving remaining records into `unresolved`.
pub(super) fn reconcile_for_classify(
    record: &crate::store::Record,
    session: &str,
    wait_deadline: Option<std::time::Instant>,
) -> Result<(), ()> {
    reconcile_inner(record, session, wait_deadline)
}

fn reconcile_inner(
    record: &crate::store::Record,
    session: &str,
    wait_deadline: Option<std::time::Instant>,
) -> Result<(), ()> {
    // Neither a process nor a job can survive a reboot. Within the same boot,
    // a different local namespace or logon is not evidence that the job died.
    if different_boot(&record.session, session)? {
        return Ok(());
    }
    if record.session != session {
        return Err(());
    }
    let (process, reused_handle, root_state) = inspect_root_pid(record)?;
    let name = wide(&record.job);
    // JOB_OBJECT_QUERY | JOB_OBJECT_TERMINATE, limited to the persisted name.
    let job = match unsafe { OpenJobObjectW(0x0004 | 0x0008, false, PCWSTR(name.as_ptr())) } {
        Ok(job) => Owned(job),
        // The name goes away only when the last handle closes. Every launch sets
        // kill-on-close before its process joins the job, so that close ended the
        // whole tree. It ends asynchronously: also wait for the recorded root.
        Err(error) if error.code() == ERROR_FILE_NOT_FOUND.to_hresult() => {
            let has_identity = record.pid.is_some() && record.creation.is_some();
            return match classify_absent_job(has_identity, root_state) {
                AbsentJobDecision::Retired => Ok(()),
                AbsentJobDecision::WaitRoot => match (process, wait_deadline) {
                    (Some(process), Some(deadline)) => wait_exit(
                        process.0,
                        deadline.min(std::time::Instant::now() + ROOT_EXIT_LIMIT),
                    ),
                    (Some(process), None) => {
                        if process_exit(process.0)?.is_some() {
                            Ok(())
                        } else {
                            Err(())
                        }
                    }
                    (None, _) => Err(()),
                },
                AbsentJobDecision::Unresolved => Err(()),
            };
        }
        Err(_) => return Err(()),
    };
    let Some(deadline) = wait_deadline else {
        return Err(());
    };
    if std::time::Instant::now() >= deadline {
        return Err(());
    }
    if root_state == RootPidState::Unverifiable {
        return Err(());
    }
    // If a live process with a mismatched creation time is actually inside
    // this named job, treat it as a contradictory claim and never signal it.
    // Otherwise it is genuine PID reuse outside our job; proceed with known=None.
    if root_state == RootPidState::Reused {
        if let Some(foreign) = &reused_handle {
            let mut member = windows::core::BOOL(0);
            unsafe {
                IsProcessInJob(foreign.0, Some(job.0), &mut member).map_err(|_| ())?;
            }
            if member.as_bool() {
                return Err(());
            }
        } else if let Some(pid) = record.pid
            && job_process_ids(job.0)?.contains(&pid)
        {
            return Err(());
        }
    }
    let mut known = None;
    if root_state == RootPidState::LiveMatch
        && let Some(process) = &process
    {
        let mut member = windows::core::BOOL(0);
        unsafe {
            IsProcessInJob(process.0, Some(job.0), &mut member).map_err(|_| ())?;
        }
        if member.as_bool() {
            known = Some((record.pid.ok_or(())?, process.0));
        } else {
            return Err(());
        }
    }
    let termination = terminate_job(job.0, known)?;
    loop {
        match termination.complete_status(job.0) {
            JobCompletion::Proven => return Ok(()),
            JobCompletion::CaptureMismatchActiveZero => {
                // Historic children ran before the prior executor died so
                // `capture` was unavailable, while ActiveProcesses is now 0
                // and every live member signaled. Close our job handle and
                // prove the named job vanished from the kernel.
                drop(job);
                return if verify_job_absent_and_root_exited(
                    &record.job,
                    process.as_ref().map(|p| p.0),
                    deadline,
                ) {
                    Ok(())
                } else {
                    Err(())
                };
            }
            JobCompletion::Failed => return Err(()),
            JobCompletion::Pending => {
                if std::time::Instant::now() >= deadline {
                    return Err(());
                }
                std::thread::sleep(super::POLL);
            }
        }
    }
}
fn job_accounting(job: HANDLE) -> Result<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, ()> {
    let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
    unsafe {
        QueryInformationJobObject(
            Some(job),
            JobObjectBasicAccountingInformation,
            (&mut info as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
            size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
            None,
        )
        .map_err(|_| ())?;
    }
    Ok(info)
}
#[cfg(test)]
fn job_empty(job: HANDLE) -> Result<bool, ()> {
    Ok(job_accounting(job)?.ActiveProcesses == 0)
}

fn job_process_ids(job: HANDLE) -> Result<Vec<u32>, ()> {
    query_process_ids(|buffer| unsafe {
        QueryInformationJobObject(
            Some(job),
            JobObjectBasicProcessIdList,
            buffer.as_mut_ptr().cast(),
            std::mem::size_of_val(buffer) as u32,
            None,
        )
    })
}

fn query_process_ids(
    mut query: impl FnMut(&mut [usize]) -> windows::core::Result<()>,
) -> Result<Vec<u32>, ()> {
    let mut retries = 3;
    let offset = std::mem::offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList);
    let mut capacity = 64usize;
    loop {
        let bytes = offset + capacity * size_of::<usize>();
        let mut buffer = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        if let Err(error) = query(&mut buffer) {
            if error.code() != ERROR_MORE_DATA.to_hresult() || capacity >= 65_536 {
                return Err(());
            }
            capacity *= 2;
            continue;
        }
        // The aligned buffer contains the header followed by the returned PID array.
        let header = unsafe { &*buffer.as_ptr().cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>() };
        let count = header.NumberOfProcessIdsInList as usize;
        let assigned = header.NumberOfAssignedProcesses as usize;
        if count > assigned || assigned > capacity {
            return Err(());
        }
        // During exit Windows can still count a process whose PID has just
        // disappeared. Never use a partial snapshot as retirement evidence.
        if count < assigned {
            if retries == 0 {
                return Err(());
            }
            retries -= 1;
            std::thread::sleep(super::POLL);
            continue;
        }
        let ids = unsafe {
            std::slice::from_raw_parts(
                buffer.as_ptr().cast::<u8>().add(offset).cast::<usize>(),
                count,
            )
        };
        return ids
            .iter()
            .map(|id| u32::try_from(*id).map_err(|_| ()))
            .collect();
    }
}

pub(crate) struct Termination {
    processes: Vec<Owned>,
    /// Members already proven ended through their own handles.
    ended: usize,
    /// True when at least one member handle could not be captured (e.g., a
    /// short-lived child exited between `job_process_ids` and `OpenProcess`).
    /// Forces the caller to drop its `KILL_ON_JOB_CLOSE` handle and prove
    /// kernel absence instead of trusting `TotalProcesses == accounted`.
    capture_incomplete: bool,
}
impl Termination {
    pub(crate) fn complete_status(&self, job: HANDLE) -> JobCompletion {
        for process in &self.processes {
            match unsafe { WaitForSingleObject(process.0, 0) } {
                WAIT_OBJECT_0 => (),
                WAIT_TIMEOUT => return JobCompletion::Pending,
                _ => return JobCompletion::Failed,
            }
        }
        let Ok(accounting) = job_accounting(job) else {
            return JobCompletion::Failed;
        };
        classify_job_completion(
            true,
            accounting.ActiveProcesses,
            accounting.TotalProcesses,
            self.processes.len(),
            self.ended,
            self.capture_incomplete,
        )
    }

    #[cfg(test)]
    pub(crate) fn complete(&self, job: HANDLE) -> Result<bool, ()> {
        match self.complete_status(job) {
            JobCompletion::Pending => Ok(false),
            JobCompletion::Proven => Ok(true),
            JobCompletion::CaptureMismatchActiveZero | JobCompletion::Failed => Err(()),
        }
    }
}

pub(crate) fn terminate_job(job: HANDLE, known: Option<(u32, HANDLE)>) -> Result<Termination, ()> {
    terminate_job_with_capture(job, known, None)
}

fn terminate_job_with_capture(
    job: HANDLE,
    known: Option<(u32, HANDLE)>,
    capture: Option<&Capture>,
) -> Result<Termination, ()> {
    let capture = (|| {
        // Before the PID list: a member settled in between would count twice.
        let mut capture_incomplete = false;
        let (mut processes, ended) = match capture {
            Some(capture) => match capture.members() {
                Ok(members) => (members.live, members.ended),
                Err(()) => {
                    capture_incomplete = true;
                    (std::collections::HashMap::new(), 0)
                }
            },
            None => (std::collections::HashMap::new(), 0),
        };
        if let Some((pid, process)) = known
            && !processes.contains_key(&pid)
        {
            let current = unsafe { GetCurrentProcess() };
            let mut duplicate = HANDLE::default();
            unsafe {
                DuplicateHandle(
                    current,
                    process,
                    current,
                    &mut duplicate,
                    0,
                    false,
                    DUPLICATE_SAME_ACCESS,
                )
                .map_err(|_| ())?;
            }
            processes.insert(pid, Owned(duplicate));
        }
        match job_process_ids(job) {
            Ok(ids) => {
                for pid in ids {
                    if processes.contains_key(&pid) {
                        continue;
                    }
                    let Ok(handle) = (unsafe {
                        OpenProcess(
                            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                            false,
                            pid,
                        )
                    }) else {
                        // A short-lived child can exit (or be reused by a protected
                        // process) between `job_process_ids` and `OpenProcess`.
                        // Keep terminating and require kernel-absence proof instead.
                        capture_incomplete = true;
                        continue;
                    };
                    let process = Owned(handle);
                    let mut member = windows::core::BOOL(0);
                    if unsafe { IsProcessInJob(process.0, Some(job), &mut member) }.is_err()
                        || !member.as_bool()
                    {
                        capture_incomplete = true;
                        continue;
                    }
                    processes.insert(pid, process);
                }
            }
            Err(()) => {
                capture_incomplete = true;
            }
        }
        Ok(Termination {
            processes: processes.into_values().collect(),
            ended,
            capture_incomplete,
        })
    })();
    // Even when capture fails, still request cleanup; never claim proof without it.
    unsafe { TerminateJobObject(job, 1).map_err(|_| ())? };
    capture
}
/// How long a root may still take to end after its job closed.
const ROOT_EXIT_LIMIT: std::time::Duration = std::time::Duration::from_secs(1);

fn wait_exit(process: HANDLE, deadline: std::time::Instant) -> Result<(), ()> {
    while process_exit(process)?.is_none() {
        if std::time::Instant::now() >= deadline {
            return Err(());
        }
        std::thread::sleep(super::POLL);
    }
    Ok(())
}

pub(crate) fn process_exit(process: HANDLE) -> Result<Option<u32>, ()> {
    let status = unsafe { WaitForSingleObject(process, 0) };
    if status != WAIT_OBJECT_0 {
        return if status.0 == 258 { Ok(None) } else { Err(()) };
    }
    let mut code = 0;
    unsafe {
        GetExitCodeProcess(process, &mut code).map_err(|_| ())?;
    }
    Ok(Some(code))
}

#[cfg(test)]
mod environment_tests {
    use super::*;

    #[test]
    fn windows_ordinal_aliases_choose_the_first_utf16_spelling() {
        let start = Start {
            command: String::new(),
            args: Vec::new(),
            cwd: String::new(),
            env: [
                ("Path".into(), "mixed".into()),
                ("PATH".into(), "upper".into()),
                ("path".into(), "lower".into()),
                ("älias".into(), "lower-unicode".into()),
                ("ÄLIAS".into(), "upper-unicode".into()),
            ]
            .into_iter()
            .collect(),
            cols: 80,
            rows: 24,
            mode: crate::protocol::StartMode::Pty,
        };
        let block = environment(&start);
        let entries: Vec<_> = block
            .split(|unit| *unit == 0)
            .filter(|entry| !entry.is_empty())
            .map(String::from_utf16_lossy)
            .collect();
        assert_eq!(entries, ["PATH=upper", "ÄLIAS=upper-unicode"]);
        assert!(block.ends_with(&[0, 0]));
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod reconciliation_tests {
    use super::*;
    use crate::protocol::Execution;
    use crate::store::Record;
    use crate::windows_runtime::hidden_command;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;
    use std::time::{Duration, Instant};
    use uuid::Uuid;
    use windows::Win32::System::JobObjects::AssignProcessToJobObject;

    struct ChildGuard(Child);
    impl Drop for ChildGuard {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    #[test]
    fn session_evidence_requires_the_exact_generated_shape() {
        let boot = "1234567890abcdef1234567890abcdef";
        assert_eq!(session_boot(&format!("{boot}:0:0")), Some(boot));
        assert_eq!(session_boot(&format!("{boot}:3:100")), Some(boot));
        assert!(session_boot(&session_identity().unwrap()).is_some());
        for session in [
            "different-session",
            "00000000000000000000000000000000:3:100",
            "1234567890ABCDEF1234567890ABCDEF:3:100",
            "1234567890abcdef1234567890abcdeg:3:100",
            "1234567890abcdef1234567890abcdef:03:100",
            "1234567890abcdef1234567890abcdef:3:0100",
            "1234567890abcdef1234567890abcdef:0:100",
            "1234567890abcdef1234567890abcdef:3:0",
            "1234567890abcdef1234567890abcdef:3:-1",
            "1234567890abcdef1234567890abcdef:4294967296:100",
            "1234567890abcdef1234567890abcdef:3:9223372036854775808",
            "1234567890abcdef1234567890abcdef:3:100:extra",
        ] {
            assert!(session_boot(session).is_none(), "{session}");
        }
    }

    #[test]
    fn reboot_retires_without_touching_reused_objects_but_session_changes_do_not() {
        let current = "11111111111111111111111111111111:3:100";
        let id = Uuid::new_v4().to_string();
        let name = format!("Local\\poracode-execd-test-{id}");
        let job = create_job(&name).unwrap();
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        unsafe {
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
            .unwrap();
        }
        let mut child = ChildGuard(
            hidden_command("cmd.exe")
                .args(["/d", "/c", "ping -n 30 127.0.0.1 >nul"])
                .spawn()
                .unwrap(),
        );
        let child_handle = HANDLE(child.0.as_raw_handle());
        unsafe {
            AssignProcessToJobObject(job.0, child_handle).unwrap();
        }
        let mut record = Record {
            execution: Execution {
                operation_id: id.clone(),
                operation_seq: 1,
                generation_id: id,
                lease_id: Uuid::new_v4().to_string(),
                stream_id: Uuid::new_v4().to_string(),
            },
            scope: "scope".into(),
            state: "running".into(),
            pid: Some(child.0.id()),
            creation: creation_time(child_handle),
            job: name,
            session: "22222222222222222222222222222222:3:100".into(),
            proof: false,
            exit_code: None,
        };
        let deadline = Instant::now() + Duration::from_secs(5);
        assert!(reconcile(&record, current, deadline).is_ok());
        assert!(child.0.try_wait().unwrap().is_none());
        assert!(!job_empty(job.0).unwrap());
        for session in [
            "11111111111111111111111111111111:4:100",
            "11111111111111111111111111111111:3:101",
            "22222222222222222222222222222222:3:0",
        ] {
            record.session = session.into();
            assert!(reconcile(&record, current, deadline).is_err());
            assert!(child.0.try_wait().unwrap().is_none());
            assert!(!job_empty(job.0).unwrap());
        }
        record.pid = None;
        record.creation = None;
        record.job = format!("Local\\poracode-execd-absent-{}", Uuid::new_v4());
        record.session = "11111111111111111111111111111111:4:100".into();
        assert!(reconcile(&record, current, deadline).is_err());
        record.session = "11111111111111111111111111111111:3:101".into();
        assert!(reconcile(&record, current, deadline).is_err());
        record.session = current.into();
        assert!(reconcile(&record, current, deadline).is_err());
        record.session = "22222222222222222222222222222222:3:100".into();
        assert!(reconcile(&record, "invalid", deadline).is_err());
        assert!(reconcile(&record, current, Instant::now()).is_err());
    }

    #[test]
    fn last_job_handle_removes_name_even_while_a_member_is_running() {
        let name = format!("Local\\poracode-execd-test-{}", Uuid::new_v4());
        let wide_name = wide(&name);
        // Leave kill-on-close disabled to observe namespace lifetime separately
        // from the asynchronous termination of a job's processes.
        let job = create_job(&name).unwrap();
        let mut child = ChildGuard(
            hidden_command("ping.exe")
                .args(["-n", "30", "127.0.0.1"])
                .spawn()
                .unwrap(),
        );
        let process = HANDLE(child.0.as_raw_handle());
        unsafe { AssignProcessToJobObject(job.0, process).unwrap() };
        let mut member = windows::core::BOOL(0);
        unsafe { IsProcessInJob(process, Some(job.0), &mut member).unwrap() };
        assert!(member.as_bool());

        drop(job);
        let error =
            unsafe { OpenJobObjectW(0x0004, false, PCWSTR(wide_name.as_ptr())) }.unwrap_err();
        assert_eq!(error.code(), ERROR_FILE_NOT_FOUND.to_hresult());
        assert!(child.0.try_wait().unwrap().is_none());

        // Reusing the name creates a different job, not a handle to the old one.
        let replacement = create_job(&name).unwrap();
        unsafe { IsProcessInJob(process, Some(replacement.0), &mut member).unwrap() };
        assert!(!member.as_bool());
    }

    fn record_for(job: &str, pid: Option<u32>, creation: Option<String>) -> Record {
        let id = Uuid::new_v4().to_string();
        Record {
            execution: Execution {
                operation_id: id.clone(),
                operation_seq: 1,
                generation_id: id,
                lease_id: Uuid::new_v4().to_string(),
                stream_id: Uuid::new_v4().to_string(),
            },
            scope: "scope".into(),
            state: "running".into(),
            pid,
            creation,
            job: job.into(),
            session: session_identity().unwrap(),
            proof: false,
            exit_code: None,
        }
    }

    #[test]
    fn missing_same_boot_job_proves_retirement_only_after_the_recorded_root_ends() {
        let name = format!("Local\\poracode-execd-absent-{}", Uuid::new_v4());
        let wide_name = wide(&name);
        let error =
            unsafe { OpenJobObjectW(0x0004, false, PCWSTR(wide_name.as_ptr())) }.unwrap_err();
        assert_eq!(error.code(), ERROR_FILE_NOT_FOUND.to_hresult());
        let mut child = ChildGuard(
            hidden_command("ping.exe")
                .args(["-n", "30", "127.0.0.1"])
                .spawn()
                .unwrap(),
        );
        let child_handle = HANDLE(child.0.as_raw_handle());
        let creation = creation_time(child_handle).unwrap();
        let mut record = record_for(&name, Some(child.0.id()), Some(creation.clone()));
        let session = record.session.clone();
        let soon = || Instant::now() + Duration::from_millis(200);

        // The recorded root still runs, so its tree is not gone.
        assert!(reconcile(&record, &session, soon()).is_err());
        assert!(child.0.try_wait().unwrap().is_none());
        // Another process that got the root's PID is neither waited for nor touched.
        record.creation = Some("1".into());
        assert!(reconcile(&record, &session, soon()).is_ok());
        assert!(child.0.try_wait().unwrap().is_none());

        record.creation = Some(creation);
        child.0.kill().unwrap();
        child.0.wait().unwrap();
        for state in ["running", "exited", "retiring", "unresolved"] {
            record.state = state.into();
            assert!(reconcile(&record, &session, soon()).is_ok(), "{state}");
        }
        // Another logon has another namespace, where the job may still exist.
        record.session = format!("{session}1");
        assert!(reconcile(&record, &session, soon()).is_err());
        record.session = session.clone();
        // Without a recorded root nothing shows that a created process ended.
        record.state = "starting".into();
        record.pid = None;
        record.creation = None;
        assert!(reconcile(&record, &session, soon()).is_err());
    }

    /// The evidence `reconcile` relies on: once a kill-on-close job's name is
    /// gone, closing it ended every member, not only the root.
    #[test]
    fn closing_the_last_kill_on_close_handle_ends_the_whole_tree() {
        for _ in 0..10 {
            let name = format!("Local\\poracode-execd-test-{}", Uuid::new_v4());
            let job = create_job(&name).unwrap();
            let running = launch(
                Start {
                    command: "cmd.exe".into(),
                    args: [
                        "/d",
                        "/c",
                        "start /b ping -n 60 127.0.0.1 & start /b ping -n 60 127.0.0.1 & ping -n 60 127.0.0.1",
                    ]
                    .map(str::to_owned)
                    .into(),
                    cwd: std::env::temp_dir().to_str().unwrap().into(),
                    env: std::env::vars().collect(),
                    cols: 80,
                    rows: 24,
                    mode: StartMode::Pipe,
                },
                job,
                &LaunchGate::default(),
            )
            .map_err(|_| "launch")
            .unwrap();
            let deadline = Instant::now() + Duration::from_secs(10);
            let members = loop {
                let ids = job_process_ids(running.job.0).unwrap();
                if ids.len() >= 4 {
                    break ids
                        .into_iter()
                        .map(|pid| unsafe {
                            Owned(
                                OpenProcess(
                                    PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                                    false,
                                    pid,
                                )
                                .unwrap(),
                            )
                        })
                        .collect::<Vec<_>>();
                }
                assert!(Instant::now() < deadline, "the tree never started");
                std::thread::sleep(Duration::from_millis(5));
            };
            let record = record_for(&name, Some(running.pid), running.creation.clone());
            let session = record.session.clone();
            drop(running);
            // Not the path that opens the job and terminates it.
            let wide_name = wide(&name);
            let error =
                unsafe { OpenJobObjectW(0x0004, false, PCWSTR(wide_name.as_ptr())) }.unwrap_err();
            assert_eq!(error.code(), ERROR_FILE_NOT_FOUND.to_hresult());
            reconcile(&record, &session, Instant::now() + Duration::from_secs(5)).unwrap();
            for member in &members {
                assert_eq!(
                    unsafe { WaitForSingleObject(member.0, 1000) },
                    WAIT_OBJECT_0
                );
            }
        }
    }

    #[test]
    fn empty_job_does_not_replace_a_process_handle_wait() {
        let job = create_job(&format!("Local\\poracode-execd-test-{}", Uuid::new_v4())).unwrap();
        let mut child = ChildGuard(
            hidden_command("ping.exe")
                .args(["-n", "30", "127.0.0.1"])
                .spawn()
                .unwrap(),
        );
        let process =
            Owned(unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, child.0.id()).unwrap() });
        let termination = Termination {
            processes: vec![process],
            ended: 0,
        };
        assert!(job_empty(job.0).unwrap());
        assert_eq!(termination.complete(job.0), Ok(false));
        child.0.kill().unwrap();
        child.0.wait().unwrap();
        // The extra handle was never a member, so it cannot produce proof.
        assert_eq!(termination.complete(job.0), Err(()));
    }

    #[test]
    fn inconsistent_job_snapshot_requires_a_complete_requery() {
        for (incomplete, expected) in [(1, Ok(vec![42])), (4, Err(()))] {
            let mut calls = 0;
            let ids = query_process_ids(|buffer| {
                calls += 1;
                let header = unsafe {
                    &mut *buffer
                        .as_mut_ptr()
                        .cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>()
                };
                header.NumberOfAssignedProcesses = 1;
                header.NumberOfProcessIdsInList = u32::from(calls > incomplete);
                header.ProcessIdList[0] = 42;
                Ok(())
            });
            assert_eq!(ids, expected);
            assert_eq!(calls, (incomplete + 1).min(4));
        }
    }

    #[test]
    fn job_capture_child_fixture() {
        if std::env::var_os("PORACODE_JOB_CAPTURE_CHILD").is_some() {
            let _ = std::io::Read::read(&mut std::io::stdin(), &mut [0u8]);
        }
    }

    #[test]
    fn job_limit_child_fixture() {
        if std::env::var_os("PORACODE_JOB_LIMIT_CHILD").is_none() {
            return;
        }
        std::io::Read::read_exact(&mut std::io::stdin(), &mut [0u8]).unwrap();
        let mut child = hidden_command(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "windows_runtime::pty::reconciliation_tests::job_capture_child_fixture",
            ])
            .env_remove("PORACODE_JOB_CAPTURE_CHILD")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
        if let Ok(child) = &mut child {
            let _ = child.wait();
        }
        assert!(
            child.is_err(),
            "the job's active process limit did not reject the child"
        );
    }

    #[test]
    fn job_capture_retains_exited_member_for_retirement_proof() {
        let job = create_job(&format!("Local\\poracode-execd-test-{}", Uuid::new_v4())).unwrap();
        let mut child = ChildGuard(
            hidden_command(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "windows_runtime::pty::reconciliation_tests::job_capture_child_fixture",
                ])
                .env("PORACODE_JOB_CAPTURE_CHILD", "1")
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap(),
        );
        unsafe { AssignProcessToJobObject(job.0, HANDLE(child.0.as_raw_handle())).unwrap() };
        assert!(job.capture.as_ref().unwrap().wait_for_process(child.0.id()));
        drop(child.0.stdin.take());
        child.0.wait().unwrap();
        drop(child);
        let deadline = Instant::now() + Duration::from_secs(5);
        while !job_process_ids(job.0).unwrap().is_empty() {
            assert!(Instant::now() < deadline);
            std::thread::yield_now();
        }
        let termination = job.terminate(None).unwrap();
        assert_eq!(termination.complete(job.0), Ok(true));
    }

    #[test]
    fn job_churn_child_fixture() {
        let Ok(count) = std::env::var("PORACODE_JOB_CHURN") else {
            return;
        };
        std::io::Read::read_exact(&mut std::io::stdin(), &mut [0u8]).unwrap();
        for _ in 0..count.parse::<usize>().unwrap() {
            let status = hidden_command("cmd.exe")
                .args(["/d", "/c", "exit 0"])
                .status();
            assert!(status.unwrap().success());
        }
    }

    #[test]
    fn a_job_that_ran_many_short_commands_still_proves_retirement() {
        const COMMANDS: usize = 300;
        let job = create_job(&format!("Local\\poracode-execd-test-{}", Uuid::new_v4())).unwrap();
        let mut child = ChildGuard(
            hidden_command(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "windows_runtime::pty::reconciliation_tests::job_churn_child_fixture",
                ])
                .env("PORACODE_JOB_CHURN", COMMANDS.to_string())
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap(),
        );
        let root = HANDLE(child.0.as_raw_handle());
        unsafe { AssignProcessToJobObject(job.0, root).unwrap() };
        job.capture.as_ref().unwrap().set_root(child.0.id());
        std::io::Write::write_all(child.0.stdin.as_mut().unwrap(), &[1]).unwrap();
        assert!(child.0.wait().unwrap().success());
        let total = job_accounting(job.0).unwrap().TotalProcesses as usize;
        assert!(total > COMMANDS);
        let termination = job.terminate(Some((child.0.id(), root))).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while termination.complete(job.0) == Ok(false) && Instant::now() < deadline {
            std::thread::sleep(super::super::POLL);
        }
        assert_eq!(
            termination.complete(job.0),
            Ok(true),
            "{} of {total} processes were captured",
            termination.processes.len() + termination.ended
        );
    }

    #[test]
    fn lost_job_notifications_cannot_produce_retirement_proof() {
        use windows::Win32::System::JobObjects::{
            JOBOBJECT_ASSOCIATE_COMPLETION_PORT, JobObjectAssociateCompletionPortInformation,
        };

        let job = create_job(&format!("Local\\poracode-execd-test-{}", Uuid::new_v4())).unwrap();
        let association = JOBOBJECT_ASSOCIATE_COMPLETION_PORT::default();
        // Remove the association before assigning the child to simulate a lost
        // notification without changing the production capture path.
        unsafe {
            SetInformationJobObject(
                job.0,
                JobObjectAssociateCompletionPortInformation,
                (&association as *const JOBOBJECT_ASSOCIATE_COMPLETION_PORT).cast(),
                size_of::<JOBOBJECT_ASSOCIATE_COMPLETION_PORT>() as u32,
            )
            .unwrap();
        }
        let mut child = ChildGuard(
            hidden_command(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "windows_runtime::pty::reconciliation_tests::job_capture_child_fixture",
                ])
                .env("PORACODE_JOB_CAPTURE_CHILD", "1")
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap(),
        );
        unsafe { AssignProcessToJobObject(job.0, HANDLE(child.0.as_raw_handle())).unwrap() };
        let pid = child.0.id();
        drop(child.0.stdin.take());
        child.0.wait().unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !job_process_ids(job.0).unwrap().is_empty() {
            assert!(Instant::now() < deadline);
            std::thread::yield_now();
        }
        assert!(
            !job.capture
                .as_ref()
                .unwrap()
                .members()
                .unwrap()
                .live
                .contains_key(&pid)
        );
        let termination = job.terminate(None).unwrap();
        assert_eq!(termination.complete(job.0), Err(()));
    }

    #[test]
    fn rejected_job_child_cannot_replace_a_missing_retirement_handle() {
        let job = create_job(&format!("Local\\poracode-execd-test-{}", Uuid::new_v4())).unwrap();
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            | windows::Win32::System::JobObjects::JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
        limits.BasicLimitInformation.ActiveProcessLimit = 1;
        unsafe {
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
            .unwrap();
        }
        let mut child = ChildGuard(
            hidden_command(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "windows_runtime::pty::reconciliation_tests::job_limit_child_fixture",
                ])
                .env("PORACODE_JOB_LIMIT_CHILD", "1")
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap(),
        );
        unsafe { AssignProcessToJobObject(job.0, HANDLE(child.0.as_raw_handle())).unwrap() };
        assert!(job.capture.as_ref().unwrap().wait_for_process(child.0.id()));
        std::io::Write::write_all(child.0.stdin.as_mut().unwrap(), &[1]).unwrap();
        assert!(child.0.wait().unwrap().success());
        let deadline = Instant::now() + Duration::from_secs(5);
        while !job_process_ids(job.0).unwrap().is_empty() {
            assert!(Instant::now() < deadline);
            std::thread::yield_now();
        }
        let accounting = job_accounting(job.0).unwrap();
        let termination = job
            .terminate(Some((child.0.id(), HANDLE(child.0.as_raw_handle()))))
            .unwrap();
        if accounting.TotalProcesses as usize != termination.processes.len() {
            assert_eq!(termination.complete(job.0), Err(()));
        } else {
            assert_eq!(termination.complete(job.0), Ok(true));
        }
    }

    #[test]
    fn missing_historic_member_cannot_produce_retirement_proof() {
        let job = create_job(&format!("Local\\poracode-execd-test-{}", Uuid::new_v4())).unwrap();
        let mut child = ChildGuard(
            hidden_command("ping.exe")
                .args(["-n", "30", "127.0.0.1"])
                .spawn()
                .unwrap(),
        );
        unsafe { AssignProcessToJobObject(job.0, HANDLE(child.0.as_raw_handle())).unwrap() };
        child.0.kill().unwrap();
        child.0.wait().unwrap();
        drop(child);
        let deadline = Instant::now() + Duration::from_secs(5);
        while !job_process_ids(job.0).unwrap().is_empty() {
            assert!(
                Instant::now() < deadline,
                "exited member remained in the job list"
            );
            std::thread::yield_now();
        }
        let termination = terminate_job(job.0, None).unwrap();
        assert_eq!(termination.complete(job.0), Err(()));
    }

    #[test]
    fn prior_service_pid_reuse_is_only_ignored_after_a_proven_reboot() {
        let current = "11111111111111111111111111111111:3:100";
        let creation = service_creation_time().unwrap();
        let pid = std::process::id();
        assert!(
            !service_identity_live(
                pid,
                &creation,
                "22222222222222222222222222222222:3:100",
                current,
            )
            .unwrap()
        );
        for previous in [
            current,
            "11111111111111111111111111111111:4:100",
            "11111111111111111111111111111111:3:101",
            "invalid",
        ] {
            assert!(service_identity_live(pid, &creation, previous, current).unwrap());
        }
    }

    #[test]
    fn exited_process_identity_is_not_live_for_readoption() {
        let mut child = ChildGuard(
            hidden_command("ping.exe")
                .args(["-n", "30", "127.0.0.1"])
                .spawn()
                .unwrap(),
        );
        let pid = child.0.id();
        let creation = creation_time(HANDLE(child.0.as_raw_handle())).unwrap();
        assert!(process_identity_live(pid, &creation).unwrap());
        child.0.kill().unwrap();
        child.0.wait().unwrap();
        assert!(!process_identity_live(pid, &creation).unwrap());
    }

    #[test]
    fn mismatched_creation_time_neither_claims_nor_terminates_a_live_process() {
        let session = session_identity().unwrap();
        let id = Uuid::new_v4().to_string();
        let name = format!("Local\\poracode-execd-test-{id}");
        let job = create_job(&name).unwrap();
        let mut child = ChildGuard(
            hidden_command("ping.exe")
                .args(["-n", "30", "127.0.0.1"])
                .spawn()
                .unwrap(),
        );
        let process = HANDLE(child.0.as_raw_handle());
        unsafe { AssignProcessToJobObject(job.0, process).unwrap() };
        let actual_creation = creation_time(process).unwrap();
        let wrong_creation = (actual_creation.parse::<u64>().unwrap() + 1).to_string();
        let record = Record {
            execution: Execution {
                operation_id: id.clone(),
                operation_seq: 1,
                generation_id: id,
                lease_id: Uuid::new_v4().to_string(),
                stream_id: Uuid::new_v4().to_string(),
            },
            scope: "scope".into(),
            state: "running".into(),
            pid: Some(child.0.id()),
            creation: Some(wrong_creation.clone()),
            job: name,
            session: session.clone(),
            proof: false,
            exit_code: None,
        };
        assert!(service_identity_live(child.0.id(), &actual_creation, &session, &session).unwrap());
        assert!(!service_identity_live(child.0.id(), &wrong_creation, &session, &session).unwrap());
        assert!(reconcile(&record, &session, Instant::now() + Duration::from_secs(5)).is_err());
        assert!(child.0.try_wait().unwrap().is_none());
        let mut member = windows::core::BOOL(0);
        unsafe { IsProcessInJob(process, Some(job.0), &mut member).unwrap() };
        assert!(member.as_bool());
        assert!(!job_empty(job.0).unwrap());
    }

    #[test]
    fn close_and_verify_absent_proves_retirement_when_job_capture_missed_child() {
        use windows::Win32::System::JobObjects::{
            JOBOBJECT_ASSOCIATE_COMPLETION_PORT, JobObjectAssociateCompletionPortInformation,
        };

        let name = format!("Local\\poracode-execd-test-{}", Uuid::new_v4());
        let job = create_job(&name).unwrap();
        let association = JOBOBJECT_ASSOCIATE_COMPLETION_PORT::default();
        unsafe {
            SetInformationJobObject(
                job.0,
                JobObjectAssociateCompletionPortInformation,
                (&association as *const JOBOBJECT_ASSOCIATE_COMPLETION_PORT).cast(),
                size_of::<JOBOBJECT_ASSOCIATE_COMPLETION_PORT>() as u32,
            )
            .unwrap();
        }
        let mut child = ChildGuard(
            hidden_command(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "windows_runtime::pty::reconciliation_tests::job_capture_child_fixture",
                ])
                .env("PORACODE_JOB_CAPTURE_CHILD", "1")
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap(),
        );
        let root = HANDLE(child.0.as_raw_handle());
        unsafe { AssignProcessToJobObject(job.0, root).unwrap() };
        drop(child.0.stdin.take());
        child.0.wait().unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !job_process_ids(job.0).unwrap().is_empty() {
            assert!(Instant::now() < deadline);
            std::thread::yield_now();
        }
        let termination = job.terminate(None).unwrap();
        assert_eq!(
            termination.complete_status(job.0),
            JobCompletion::CaptureMismatchActiveZero
        );
        // While our handle still holds the job open, the job is not yet absent.
        assert!(!verify_job_absent_and_root_exited(
            &name,
            Some(root),
            Instant::now() + Duration::from_millis(40),
        ));
        // Closing the sole KILL_ON_JOB_CLOSE handle makes OpenJobObjectW return
        // ERROR_FILE_NOT_FOUND and proves retirement safely.
        assert!(job.close_and_verify_absent(Some(root), Instant::now() + Duration::from_secs(5)));
    }

    #[test]
    fn system_process_creation_time_matches_current_process() {
        let expected = service_creation_time().unwrap();
        let observed = system_process_creation_time(std::process::id()).unwrap();
        assert_eq!(observed.as_deref(), Some(expected.as_str()));
    }

    #[test]
    fn reconcile_terminates_open_job_with_reused_root_pid_outside_job() {
        use std::os::windows::process::CommandExt;
        use windows::Win32::System::Threading::DETACHED_PROCESS;

        // Keep the job open throughout reconciliation. Its name cannot disappear,
        // so proof requires capturing every member. Creating suspended processes
        // without a console prevents startup from changing the job after the snapshot.
        let suspended = || {
            ChildGuard(
                std::process::Command::new(std::env::current_exe().unwrap())
                    .args([
                        "--exact",
                        "windows_runtime::pty::reconciliation_tests::job_capture_child_fixture",
                    ])
                    .creation_flags(DETACHED_PROCESS.0 | CREATE_SUSPENDED.0)
                    .spawn()
                    .unwrap(),
            )
        };
        let name = format!("Local\\poracode-execd-test-{}", Uuid::new_v4());
        let job = create_job(&name).unwrap();
        let mut job_member = suspended();
        unsafe { AssignProcessToJobObject(job.0, HANDLE(job_member.0.as_raw_handle())).unwrap() };
        // Unrelated live process outside the job simulates PID reuse of the dead root.
        let mut unrelated = suspended();
        let unrelated_creation = creation_time(HANDLE(unrelated.0.as_raw_handle())).unwrap();
        let prior_creation = (unrelated_creation.parse::<u64>().unwrap() - 1).to_string();
        let record = record_for(&name, Some(unrelated.0.id()), Some(prior_creation));
        assert_eq!(inspect_root_pid(&record).unwrap().2, RootPidState::Reused);
        assert_eq!(job_process_ids(job.0).unwrap(), [job_member.0.id()]);
        assert_eq!(job_accounting(job.0).unwrap().TotalProcesses, 1);

        let deadline = Instant::now() + Duration::from_secs(5);
        assert!(reconcile(&record, &record.session, deadline).is_ok());
        let exit = job_member.0.try_wait().unwrap();
        assert_eq!(exit.and_then(|status| status.code()), Some(1));
        assert!(job_empty(job.0).unwrap());
        assert!(unrelated.0.try_wait().unwrap().is_none());
    }

    #[test]
    fn reconcile_for_classify_proves_absent_dead_records_without_wait_budget() {
        let session = session_identity().unwrap();
        let mut child = ChildGuard(
            hidden_command(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "windows_runtime::pty::reconciliation_tests::job_capture_child_fixture",
                ])
                .env("PORACODE_JOB_CAPTURE_CHILD", "1")
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap(),
        );
        let pid = child.0.id();
        let created = creation_time(HANDLE(child.0.as_raw_handle())).unwrap();
        drop(child.0.stdin.take());
        child.0.wait().unwrap();
        let absent_name = format!("Local\\poracode-execd-absent-{}", Uuid::new_v4());
        let mut record = record_for(&absent_name, Some(pid), Some(created));
        record.session = session.clone();
        // Even with wait_deadline == None (shared wait budget exhausted by an
        // earlier slow record), an absent job with an already-exited root proves
        // retirement immediately without blocking.
        assert!(reconcile_for_classify(&record, &session, None).is_ok());
        // A different-boot record also proves retirement immediately with None.
        let mut rebooted = record_for(&absent_name, None, None);
        rebooted.session = "22222222222222222222222222222222:3:100".into();
        assert!(
            reconcile_for_classify(&rebooted, "11111111111111111111111111111111:3:100", None)
                .is_ok()
        );
        // An open job that requires termination/waiting still fails closed with None.
        let open_name = format!("Local\\poracode-execd-open-{}", Uuid::new_v4());
        let _open_job = create_job(&open_name).unwrap();
        let mut open_record = record_for(&open_name, Some(pid), record.creation.clone());
        open_record.session = session.clone();
        assert!(reconcile_for_classify(&open_record, &session, None).is_err());
    }
}
