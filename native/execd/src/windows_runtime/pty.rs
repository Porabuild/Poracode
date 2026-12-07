//! Kernel handles, atomic job membership, ConPTY creation, and process identity.
use crate::protocol::Start;
use std::ffi::c_void;
use std::fs::File;
use std::mem::{ManuallyDrop, size_of};
use std::os::windows::io::FromRawHandle;
use windows::Win32::Foundation::{CloseHandle, FILETIME, HANDLE, WAIT_OBJECT_0};
use windows::Win32::Globalization::{
    CSTR_EQUAL, CSTR_GREATER_THAN, CSTR_LESS_THAN, CompareStringOrdinal,
};
use windows::Win32::System::Console::{COORD, ClosePseudoConsole, CreatePseudoConsole, HPCON};
use windows::Win32::System::JobObjects::{
    CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectBasicAccountingInformation,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
    TerminateJobObject,
};
use windows::Win32::System::Pipes::CreatePipe;
use windows::Win32::System::Threading::{
    CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessW, DeleteProcThreadAttributeList,
    EXTENDED_STARTUPINFO_PRESENT, GetExitCodeProcess, GetProcessTimes,
    InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST,
    PROC_THREAD_ATTRIBUTE_JOB_LIST, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, PROCESS_INFORMATION,
    ResumeThread, STARTF_USESTDHANDLES, STARTUPINFOEXW, UpdateProcThreadAttribute,
    WaitForSingleObject,
};
use windows::core::{PCWSTR, PWSTR};

pub(super) struct Owned(pub(super) HANDLE);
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
    fn into_file(self) -> File {
        let this = ManuallyDrop::new(self);
        // The non-inheritable pipe handle is transferred exactly once to File.
        unsafe { File::from_raw_handle(this.0.0) }
    }
}
pub(super) struct Pseudo(pub(super) Option<HPCON>);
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

pub(super) fn coord(cols: u16, rows: u16) -> COORD {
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
pub(super) struct Running {
    pub(super) job: Owned,
    pub(super) pseudo: Pseudo,
    pub(super) process: Owned,
    pub(super) pid: u32,
    pub(super) creation: Option<String>,
    pub(super) input: Option<File>,
    pub(super) output: Option<File>,
    pub(super) cols: u16,
    pub(super) rows: u16,
}
pub(super) enum LaunchFailure {
    ConfirmedRetired,
    Unconfirmed,
}

pub(super) fn launch(start: Start) -> Result<Running, LaunchFailure> {
    let env = environment(&start);
    let job = Owned(unsafe {
        CreateJobObjectW(None, PCWSTR::null()).map_err(|_| LaunchFailure::ConfirmedRetired)?
    });
    let created = (|| -> Result<_, ()> {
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
        if unsafe { ResumeThread(thread.0) } == u32::MAX {
            unsafe {
                let _ = TerminateJobObject(job.0, 1);
            }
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
    })();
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
            // All closure-owned pipes and the pseudoconsole have closed. Keep
            // the job alive until the kernel confirms it has no members.
            if unsafe { TerminateJobObject(job.0, 1) }.is_err() {
                return Err(LaunchFailure::Unconfirmed);
            }
            let deadline = std::time::Instant::now() + super::DRAIN_LIMIT;
            loop {
                match job_empty(job.0) {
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
pub(super) fn job_empty(job: HANDLE) -> Result<bool, ()> {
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
    Ok(info.ActiveProcesses == 0)
}
pub(super) fn process_exit(process: HANDLE) -> Result<Option<u32>, ()> {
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
