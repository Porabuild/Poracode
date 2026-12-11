//! Kernel handles, atomic job membership, ConPTY creation, and process identity.
use super::execution::LaunchGate;
use crate::protocol::Start;
use std::ffi::c_void;
use std::fs::File;
use std::mem::{ManuallyDrop, size_of};
use std::os::windows::io::FromRawHandle;
use windows::Wdk::System::SystemInformation::{NtQuerySystemInformation, SYSTEM_INFORMATION_CLASS};
use windows::Win32::Foundation::{
    CloseHandle, DUPLICATE_SAME_ACCESS, DuplicateHandle, ERROR_ALREADY_EXISTS,
    ERROR_INVALID_PARAMETER, ERROR_MORE_DATA, FILETIME, GetLastError, HANDLE, SetLastError,
    WAIT_OBJECT_0, WAIT_TIMEOUT, WIN32_ERROR,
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
    CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessW, DeleteProcThreadAttributeList,
    EXTENDED_STARTUPINFO_PRESENT, GetCurrentProcess, GetExitCodeProcess, GetProcessTimes,
    InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST, OpenProcess,
    PROC_THREAD_ATTRIBUTE_JOB_LIST, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, PROCESS_INFORMATION,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, ResumeThread, STARTF_USESTDHANDLES,
    STARTUPINFOEXW, UpdateProcThreadAttribute, WaitForSingleObject,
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
    fn new(job: HANDLE, pseudo: HPCON) -> Result<Self, ()> {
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
pub(crate) struct Running {
    pub(crate) job: Owned,
    pub(crate) pseudo: Pseudo,
    pub(crate) process: Owned,
    pub(crate) pid: u32,
    pub(crate) creation: Option<String>,
    pub(crate) input: Option<File>,
    pub(crate) output: Option<File>,
    pub(crate) cols: u16,
    pub(crate) rows: u16,
}
pub(crate) enum LaunchFailure {
    ConfirmedRetired,
    Unconfirmed,
}

/// A durable starting record may only be committed after this succeeds.
pub(crate) fn create_job(job_name: &str) -> Result<Owned, ()> {
    let name = wide(job_name);
    unsafe {
        SetLastError(WIN32_ERROR(0));
    }
    let job = Owned(unsafe { CreateJobObjectW(None, PCWSTR(name.as_ptr())).map_err(|_| ())? });
    if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        // This is a foreign object: never apply limits or terminate it.
        return Err(());
    }
    Ok(job)
}

pub(crate) fn launch(
    start: Start,
    job: Owned,
    gate: &LaunchGate,
) -> Result<Running, LaunchFailure> {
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
            let pseudo = Pseudo(Some(unsafe {
                CreatePseudoConsole(coord(start.cols, start.rows), pty_input.0, pty_output.0, 0)
                    .map_err(|_| ())?
            }));
            drop(pty_input);
            drop(pty_output);
            let hpc = pseudo.0.ok_or(())?;
            let attributes = Attributes::new(job.0, hpc)?;
            let mut startup = STARTUPINFOEXW::default();
            startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
            // Without this flag Windows silently duplicates the executor's redirected
            // stdio into console children even when bInheritHandles is false. Null
            // standard handles let ConPTY establish its own terminal streams.
            startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            startup.lpAttributeList = attributes.list;
            let mut process = PROCESS_INFORMATION::default();
            let mut command = command_line(&start.command, &start.args);
            let cwd = wide(&start.cwd);
            if !gate.can_create() {
                return Err(());
            }
            // bInheritHandles=false and atomic JOB_LIST prevent both handle leaks and
            // a child escaping custody, even if the executor dies during startup.
            unsafe {
                CreateProcessW(
                    PCWSTR::null(),
                    Some(PWSTR(command.as_mut_ptr())),
                    None,
                    None,
                    false,
                    EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED,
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
            if gate.is_stopped()
                || creation.is_none()
                || unsafe { ResumeThread(thread.0) } == u32::MAX
            {
                // ClosePseudoConsole can wait on a suspended child. Terminate
                // it while its identity-bound handle and the job are held.
                terminated = Some(terminate_job(job.0, Some((process.dwProcessId, child.0))));
                return Err(());
            }
            Ok((
                pseudo,
                child,
                process.dwProcessId,
                creation,
                our_input.into_file(),
                our_output.into_file(),
            ))
        })
        .unwrap_or(Err(()));
    match created {
        Ok((pseudo, process, pid, creation, input, output)) => Ok(Running {
            job,
            pseudo,
            process,
            pid,
            creation,
            input: Some(input),
            output: Some(output),
            cols: start.cols,
            rows: start.rows,
        }),
        Err(()) => {
            // Capture member handles before termination removes them from the job list.
            let termination = terminated
                .unwrap_or_else(|| terminate_job(job.0, None))
                .map_err(|()| LaunchFailure::Unconfirmed)?;
            let deadline = std::time::Instant::now() + super::DRAIN_LIMIT;
            loop {
                match termination.complete(job.0) {
                    Ok(true) => return Err(LaunchFailure::ConfirmedRetired),
                    Err(()) => return Err(LaunchFailure::Unconfirmed),
                    Ok(false) if std::time::Instant::now() < deadline => {
                        std::thread::sleep(super::POLL)
                    }
                    Ok(false) => return Err(LaunchFailure::Unconfirmed),
                }
            }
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
    // Neither a process nor a job can survive a reboot. Within the same boot,
    // a different local namespace or logon is not evidence that the job died.
    if different_boot(&record.session, session)? {
        return Ok(());
    }
    if record.session != session {
        return Err(());
    }
    let process = match record.pid {
        Some(pid) => match unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                false,
                pid,
            )
        } {
            Ok(handle) => Some(Owned(handle)),
            Err(error) if error.code() == ERROR_INVALID_PARAMETER.to_hresult() => None,
            Err(_) => return Err(()),
        },
        None => None,
    };
    let live = if let Some(process) = &process {
        let live = process_exit(process.0)?.is_none();
        if live {
            let expected = record.creation.as_ref().ok_or(())?;
            if creation_time(process.0).as_ref() != Some(expected) {
                return Err(());
            }
        }
        live
    } else {
        false
    };
    let name = wide(&record.job);
    // A job's name can disappear when its last handle closes while members are
    // still terminating, so an unavailable job never proves retirement.
    // JOB_OBJECT_QUERY | JOB_OBJECT_TERMINATE, limited to the persisted name.
    let job = Owned(
        unsafe { OpenJobObjectW(0x0004 | 0x0008, false, PCWSTR(name.as_ptr())) }.map_err(|_| ())?,
    );
    let mut known = None;
    if let Some(process) = &process
        && creation_time(process.0).as_ref() == record.creation.as_ref()
    {
        let mut member = windows::core::BOOL(0);
        unsafe {
            IsProcessInJob(process.0, Some(job.0), &mut member).map_err(|_| ())?;
        }
        if member.as_bool() {
            known = Some((record.pid.ok_or(())?, process.0));
        } else if live {
            return Err(());
        }
    }
    let termination = terminate_job(job.0, known)?;
    loop {
        if termination.complete(job.0)? {
            return Ok(());
        }
        if std::time::Instant::now() >= deadline {
            return Err(());
        }
        std::thread::sleep(super::POLL);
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
    let offset = std::mem::offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList);
    let mut capacity = 64usize;
    loop {
        let bytes = offset + capacity * size_of::<usize>();
        let mut buffer = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        let result = unsafe {
            QueryInformationJobObject(
                Some(job),
                JobObjectBasicProcessIdList,
                buffer.as_mut_ptr().cast(),
                bytes as u32,
                None,
            )
        };
        if let Err(error) = result {
            if error.code() != ERROR_MORE_DATA.to_hresult() || capacity >= 65_536 {
                return Err(());
            }
            capacity *= 2;
            continue;
        }
        // The aligned buffer contains the header followed by the returned PID array.
        let header = unsafe { &*buffer.as_ptr().cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>() };
        let count = header.NumberOfProcessIdsInList as usize;
        if count > capacity || header.NumberOfAssignedProcesses as usize != count {
            return Err(());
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
}
impl Termination {
    pub(crate) fn complete(&self, job: HANDLE) -> Result<bool, ()> {
        for process in &self.processes {
            match unsafe { WaitForSingleObject(process.0, 0) } {
                WAIT_OBJECT_0 => (),
                WAIT_TIMEOUT => return Ok(false),
                _ => return Err(()),
            }
        }
        let accounting = job_accounting(job)?;
        // A missing historic or newly created member cannot be reconstructed
        // after TerminateJobObject removes it from the job's PID list.
        if accounting.TotalProcesses as usize != self.processes.len() {
            return Err(());
        }
        if accounting.ActiveProcesses != 0 {
            return Ok(false);
        }
        Ok(true)
    }
}

pub(crate) fn terminate_job(job: HANDLE, known: Option<(u32, HANDLE)>) -> Result<Termination, ()> {
    let capture = (|| {
        let ids = job_process_ids(job)?;
        let mut processes = Vec::with_capacity(ids.len() + usize::from(known.is_some()));
        if let Some((_, process)) = known {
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
            processes.push(Owned(duplicate));
        }
        for pid in ids {
            if known.is_some_and(|(known_pid, _)| known_pid == pid) {
                continue;
            }
            let process = Owned(unsafe {
                OpenProcess(
                    PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                    false,
                    pid,
                )
                .map_err(|_| ())?
            });
            let mut member = windows::core::BOOL(0);
            unsafe { IsProcessInJob(process.0, Some(job), &mut member).map_err(|_| ())? };
            if !member.as_bool() {
                return Err(());
            }
            processes.push(process);
        }
        Ok(Termination { processes })
    })();
    // Even when capture fails, still request cleanup; never claim proof without it.
    unsafe { TerminateJobObject(job, 1).map_err(|_| ())? };
    capture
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
    use std::os::windows::io::AsRawHandle;
    use std::process::{Child, Command};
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
            Command::new("cmd.exe")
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
            Command::new("ping.exe")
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
        assert_eq!(
            error.code(),
            windows::Win32::Foundation::ERROR_FILE_NOT_FOUND.to_hresult()
        );
        assert!(child.0.try_wait().unwrap().is_none());

        // Reusing the name creates a different job, not a handle to the old one.
        let replacement = create_job(&name).unwrap();
        unsafe { IsProcessInJob(process, Some(replacement.0), &mut member).unwrap() };
        assert!(!member.as_bool());
    }

    #[test]
    fn missing_same_boot_job_never_proves_retirement() {
        let session = session_identity().unwrap();
        let id = Uuid::new_v4().to_string();
        let name = format!("Local\\poracode-execd-absent-{id}");
        let wide_name = wide(&name);
        let error =
            unsafe { OpenJobObjectW(0x0004, false, PCWSTR(wide_name.as_ptr())) }.unwrap_err();
        assert_eq!(
            error.code(),
            windows::Win32::Foundation::ERROR_FILE_NOT_FOUND.to_hresult()
        );
        let mut child = ChildGuard(
            Command::new("ping.exe")
                .args(["-n", "30", "127.0.0.1"])
                .spawn()
                .unwrap(),
        );
        let child_handle = HANDLE(child.0.as_raw_handle());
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
            creation: Some(creation_time(child_handle).unwrap()),
            job: name,
            session: session.clone(),
            proof: false,
            exit_code: None,
        };
        let deadline = Instant::now() + Duration::from_secs(5);
        assert!(reconcile(&record, &session, deadline).is_err());
        child.0.kill().unwrap();
        child.0.wait().unwrap();
        assert!(process_exit(child_handle).unwrap().is_some());
        assert_eq!(creation_time(child_handle), record.creation);
        let deadline = Instant::now() + Duration::from_secs(5);
        for state in ["running", "exited", "retiring", "unresolved"] {
            record.state = state.into();
            assert!(reconcile(&record, &session, deadline).is_err(), "{state}");
        }
        record.state = "starting".into();
        record.pid = None;
        record.creation = None;
        assert!(reconcile(&record, &session, deadline).is_err());
    }

    #[test]
    fn empty_job_does_not_replace_a_process_handle_wait() {
        let job = create_job(&format!("Local\\poracode-execd-test-{}", Uuid::new_v4())).unwrap();
        let mut child = ChildGuard(
            Command::new("ping.exe")
                .args(["-n", "30", "127.0.0.1"])
                .spawn()
                .unwrap(),
        );
        let process =
            Owned(unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, child.0.id()).unwrap() });
        let termination = Termination {
            processes: vec![process],
        };
        assert!(job_empty(job.0).unwrap());
        assert_eq!(termination.complete(job.0), Ok(false));
        child.0.kill().unwrap();
        child.0.wait().unwrap();
        // The extra handle was never a member, so it cannot produce proof.
        assert_eq!(termination.complete(job.0), Err(()));
    }

    #[test]
    fn missing_historic_member_cannot_produce_retirement_proof() {
        let job = create_job(&format!("Local\\poracode-execd-test-{}", Uuid::new_v4())).unwrap();
        let mut child = ChildGuard(
            Command::new("ping.exe")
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
            Command::new("ping.exe")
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
            Command::new("ping.exe")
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
}
