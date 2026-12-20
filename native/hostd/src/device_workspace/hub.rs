use std::io::{Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::path::Path;
use std::process::Command;
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::time::Duration;

use windows::Win32::Foundation::{
    CloseHandle, HANDLE, HANDLE_FLAG_INHERIT, SetHandleInformation, WAIT_OBJECT_0,
};
use windows::Win32::System::JobObjects::{
    CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JobObjectExtendedLimitInformation, SetInformationJobObject, TerminateJobObject,
};
use windows::Win32::System::Pipes::CreatePipe;
use windows::Win32::System::Threading::{
    CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessW,
    DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT, GetExitCodeProcess,
    InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST,
    PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROC_THREAD_ATTRIBUTE_JOB_LIST, PROCESS_INFORMATION,
    ResumeThread, STARTF_USESTDHANDLES, STARTUPINFOEXW, UpdateProcThreadAttribute,
    WaitForSingleObject,
};
use windows::core::{PCWSTR, PWSTR};

#[path = "transport_watch.rs"]
mod transport_watch;

struct Job(HANDLE);

// The job handle is owned until Drop and can be used from any thread.
unsafe impl Send for Job {}
unsafe impl Sync for Job {}

impl Job {
    fn new() -> Result<Self, String> {
        let handle = unsafe { CreateJobObjectW(None, PCWSTR::null()) }
            .map_err(|_| "Cannot create device helper containment.")?;
        let job = Self(handle);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        unsafe {
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of_val(&limits) as u32,
            )
        }
        .map_err(|_| "Cannot configure device helper containment.")?;
        Ok(job)
    }

    fn terminate(&self) {
        let _ = unsafe { TerminateJobObject(self.0, 1) };
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

struct Owned(HANDLE);

// Each handle has one owner and Windows permits transferring it between threads.
unsafe impl Send for Owned {}

impl Drop for Owned {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

impl Owned {
    fn wait_success(self) -> bool {
        let mut code = u32::MAX;
        (unsafe { WaitForSingleObject(self.0, u32::MAX) }) == WAIT_OBJECT_0
            && unsafe { GetExitCodeProcess(self.0, &mut code) }.is_ok()
            && code == 0
    }

    fn into_file(self) -> std::fs::File {
        let handle = std::mem::ManuallyDrop::new(self);
        // Ownership transfers to File exactly once.
        unsafe { std::fs::File::from_raw_handle(handle.0.0) }
    }
}

struct Attributes {
    _buffer: Vec<usize>,
    list: LPPROC_THREAD_ATTRIBUTE_LIST,
}

impl Drop for Attributes {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.list) };
    }
}

fn pipe() -> Result<(Owned, Owned), String> {
    let (mut read, mut write) = (HANDLE::default(), HANDLE::default());
    unsafe { CreatePipe(&mut read, &mut write, None, 0) }
        .map_err(|_| "Cannot open device helper pipes.")?;
    Ok((Owned(read), Owned(write)))
}

fn quote_argument(value: &std::ffi::OsStr, line: &mut Vec<u16>) {
    const SLASH: u16 = b'\\' as u16;
    const QUOTE: u16 = b'"' as u16;
    line.push(QUOTE);
    let mut slashes = 0;
    for unit in value.encode_wide() {
        if unit == SLASH {
            slashes += 1;
            continue;
        }
        let count = if unit == QUOTE {
            slashes * 2 + 1
        } else {
            slashes
        };
        line.extend(std::iter::repeat_n(SLASH, count));
        slashes = 0;
        line.push(unit);
    }
    line.extend(std::iter::repeat_n(SLASH, slashes * 2));
    line.push(QUOTE);
}

fn spawn_in_job(
    job: &Job,
    command: &Command,
) -> Result<(Owned, std::fs::File, std::fs::File), String> {
    let (input_child, input) = pipe()?;
    let (output, output_child) = pipe()?;
    let error = std::fs::File::create("NUL").map_err(|_| "Cannot open device helper stderr.")?;
    let handles = [input_child.0, output_child.0, HANDLE(error.as_raw_handle())];
    let jobs = [job.0];
    let mut size = 0;
    // The first call queries the required allocation size.
    unsafe {
        let _ = InitializeProcThreadAttributeList(None, 2, None, &mut size);
    }
    if size == 0 {
        return Err("Cannot initialize device helper containment.".into());
    }
    let mut buffer = vec![0usize; size.div_ceil(std::mem::size_of::<usize>())];
    let list = LPPROC_THREAD_ATTRIBUTE_LIST(buffer.as_mut_ptr().cast());
    unsafe { InitializeProcThreadAttributeList(Some(list), 2, None, &mut size) }
        .map_err(|_| "Cannot initialize device helper containment.")?;
    let attributes = Attributes {
        _buffer: buffer,
        list,
    };
    for handle in handles {
        unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT.0, HANDLE_FLAG_INHERIT) }
            .map_err(|_| "Cannot inherit device helper pipes.")?;
    }
    unsafe {
        UpdateProcThreadAttribute(
            attributes.list,
            0,
            PROC_THREAD_ATTRIBUTE_JOB_LIST as usize,
            Some(jobs.as_ptr().cast()),
            std::mem::size_of_val(&jobs),
            None,
            None,
        )
        .map_err(|_| "Cannot bind device helper containment.")?;
        UpdateProcThreadAttribute(
            attributes.list,
            0,
            PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
            Some(handles.as_ptr().cast()),
            std::mem::size_of_val(&handles),
            None,
            None,
        )
        .map_err(|_| "Cannot bind device helper pipes.")?;
    }
    let executable: Vec<u16> = command.get_program().encode_wide().chain(Some(0)).collect();
    let mut line = Vec::new();
    quote_argument(command.get_program(), &mut line);
    for arg in command.get_args() {
        line.push(b' ' as u16);
        quote_argument(arg, &mut line);
    }
    line.push(0);
    let cwd: Vec<u16> = command
        .get_current_dir()
        .ok_or("Missing device helper directory.")?
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    let mut env: Vec<_> = command
        .get_envs()
        .filter_map(|(key, value)| value.map(|value| (key, value)))
        .collect();
    env.sort_by_key(|(key, _)| key.to_string_lossy().to_ascii_uppercase());
    let mut block = Vec::new();
    for (key, value) in env {
        block.extend(key.encode_wide());
        block.push(b'=' as u16);
        block.extend(value.encode_wide());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = handles[0];
    startup.StartupInfo.hStdOutput = handles[1];
    startup.StartupInfo.hStdError = handles[2];
    startup.lpAttributeList = attributes.list;
    let mut process = PROCESS_INFORMATION::default();
    // Job membership and the explicit inheritance list are established atomically.
    unsafe {
        CreateProcessW(
            PCWSTR(executable.as_ptr()),
            Some(PWSTR(line.as_mut_ptr())),
            None,
            None,
            true,
            EXTENDED_STARTUPINFO_PRESENT
                | CREATE_UNICODE_ENVIRONMENT
                | CREATE_SUSPENDED
                | CREATE_NO_WINDOW,
            Some(block.as_ptr().cast()),
            PCWSTR(cwd.as_ptr()),
            &startup.StartupInfo,
            &mut process,
        )
    }
    .map_err(|_| "Device helper could not start.")?;
    let child = Owned(process.hProcess);
    let thread = Owned(process.hThread);
    if unsafe { ResumeThread(thread.0) } == u32::MAX {
        job.terminate();
        return Err("Device helper could not resume.".into());
    }
    Ok((child, input.into_file(), output.into_file()))
}
struct Process {
    job: Job,
    stdin: Option<std::fs::File>,
    exited: Arc<(Mutex<Option<bool>>, Condvar)>,
    stopped: tokio::sync::watch::Sender<bool>,
}

impl Process {
    fn spawn(command: &Command) -> Result<(Self, std::fs::File), String> {
        let job = Job::new()?;
        let (child, stdin, stdout) = spawn_in_job(&job, command)?;
        let exited = Arc::new((Mutex::new(None), Condvar::new()));
        let (stopped, _) = tokio::sync::watch::channel(false);
        let notify = stopped.clone();
        let signal = Arc::clone(&exited);
        std::thread::spawn(move || {
            let success = child.wait_success();
            let (lock, wake) = &*signal;
            *lock.lock().unwrap_or_else(|e| e.into_inner()) = Some(success);
            notify.send_replace(true);
            wake.notify_all();
        });
        Ok((
            Self {
                job,
                stdin: Some(stdin),
                exited,
                stopped,
            },
            stdout,
        ))
    }
    fn alive(&self) -> bool {
        self.exited
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_none()
    }

    fn wait(&self, timeout: Duration) {
        let (lock, wake) = &*self.exited;
        let done = lock.lock().unwrap_or_else(|e| e.into_inner());
        let _ = wake.wait_timeout_while(done, timeout, |done| done.is_none());
    }

    fn stop(&mut self) {
        if self.alive() {
            if let Some(stdin) = self.stdin.as_mut() {
                let _ = stdin.write_all(b"{\"type\":\"device-hub-stop\",\"version\":1}\n");
                let _ = stdin.flush();
            }
            self.wait(Duration::from_secs(15));
        }
        // Also retire descendants after the main process exits.
        self.job.terminate();
        self.wait(Duration::from_secs(5));
        self.stdin.take();
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        self.job.terminate();
    }
}

pub(super) struct Hub {
    pub(super) origin: String,
    pub(super) token: String,
    process: Process,
    _transport: transport_watch::TransportWatch,
    _temp: tempfile::TempDir,
}

impl Hub {
    pub(super) fn alive(&self) -> bool {
        !*self.process.stopped.borrow() && self.process.alive()
    }

    pub(super) fn invalidate(&self) {
        self.process.stopped.send_replace(true);
    }

    pub(super) fn stopped(&self) -> tokio::sync::watch::Receiver<bool> {
        self.process.stopped.subscribe()
    }
}

impl Drop for Hub {
    fn drop(&mut self) {
        self.process.stop();
    }
}

fn command(executable: &Path, root: &Path, temp: &Path, adb: &Path) -> Result<Command, String> {
    let mut command = Command::new(executable);
    command.env_clear();
    for (key, value) in std::env::vars_os() {
        if matches!(
            key.to_string_lossy().to_ascii_uppercase().as_str(),
            "PATH"
                | "PATHEXT"
                | "SYSTEMROOT"
                | "WINDIR"
                | "COMSPEC"
                | "HOME"
                | "USERPROFILE"
                | "HOMEDRIVE"
                | "HOMEPATH"
                | "LOCALAPPDATA"
                | "APPDATA"
                | "PROGRAMFILES"
                | "PROGRAMFILES(X86)"
                | "LANG"
                | "LC_ALL"
                | "USER"
                | "LOGNAME"
                | "DISPLAY"
                | "XAUTHORITY"
                | "DEVELOPER_DIR"
                | "TOOLCHAINS"
                | "SDKROOT"
                | "ANDROID_HOME"
                | "ANDROID_SDK_ROOT"
                | "ANDROID_AVD_HOME"
                | "ANDROID_USER_HOME"
                | "ANDROID_ADB_SERVER_ADDRESS"
                | "ANDROID_ADB_SERVER_PORT"
                | "ADB_VENDOR_KEYS"
                | "ADB_SERVER_SOCKET"
        ) {
            command.env(key, value);
        }
    }
    let adb_dir = adb.parent().ok_or("Invalid Android tool path.")?;
    let mut paths = vec![adb_dir.to_path_buf()];
    if let Some(path) = std::env::var_os("PATH") {
        paths.extend(std::env::split_paths(&path));
    }
    let path = std::env::join_paths(paths).map_err(|_| "Invalid Android tool path.")?;
    command
        .env("PATH", path)
        .env("TMPDIR", temp)
        .env("TMP", temp)
        .env("TEMP", temp)
        .env("ELECTRON_RUN_AS_NODE", "1")
        .current_dir(root);
    Ok(command)
}

fn endpoint(output: &[u8]) -> Option<(String, String)> {
    let text = std::str::from_utf8(output).ok()?;
    let (_, rest) = text.split_once("Local:")?;
    let rest = rest.trim_start().strip_prefix("http://localhost:")?;
    let (port, rest) = rest.split_once("/?token=")?;
    if port.is_empty() || port.len() > 5 || !port.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let port: u16 = port.parse().ok().filter(|port| *port != 0)?;
    let token = rest.get(..43)?;
    if !token
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        || !rest.get(43..)?.chars().next()?.is_whitespace()
    {
        return None;
    }
    Some((format!("http://127.0.0.1:{port}"), token.to_owned()))
}

pub(super) fn launch(
    executable: &Path,
    root: &Path,
    abi: &str,
    adb: &Path,
    transport: &str,
    serial: &str,
) -> Result<Hub, String> {
    if !cfg!(target_arch = "x86_64")
        || !matches!(abi, "149" | "150")
        || !executable.is_absolute()
        || !root.is_absolute()
        || !adb.is_absolute()
    {
        return Err("Unsupported device helper runtime.".into());
    }
    let temp = tempfile::Builder::new()
        .prefix("poracode-device-hub-")
        .tempdir()
        .map_err(|_| "Cannot create device helper temporary directory.")?;
    let mut probe = command(executable, root, temp.path(), adb)?;
    probe.args([
        "-p",
        "JSON.stringify([process.platform,process.arch,process.versions.modules])",
    ]);
    let (probe, stdout) = Process::spawn(&probe)?;
    let (tx, rx) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut output = Vec::new();
        let result = stdout.take(1025).read_to_end(&mut output).map(|_| output);
        let _ = tx.send(result);
    });
    let output = rx
        .recv_timeout(Duration::from_secs(10))
        .map_err(|_| "Device runtime probe timed out.")?
        .map_err(|_| "Device runtime probe failed.")?;
    probe.wait(Duration::from_secs(1));
    if *probe.exited.0.lock().unwrap_or_else(|e| e.into_inner()) != Some(true)
        || output.len() > 1024
        || serde_json::from_slice::<Vec<String>>(&output)
            .ok()
            .as_deref()
            != Some(&["win32".into(), "x64".into(), abi.into()])
    {
        return Err("Unsupported device helper runtime.".into());
    }
    drop(probe);

    let mut cmd = command(executable, root, temp.path(), adb)?;
    cmd.env("PORACODE_HUB_ANDROID_TRANSPORT", transport)
        .env("PORACODE_HUB_ANDROID_SERIAL", serial);
    cmd.arg("--import")
        .arg(
            url::Url::from_file_path(root.join("bootstrap.mjs"))
                .map_err(|_| "Invalid device helper bootstrap path.")?
                .as_str(),
        )
        .arg(root.join("node_modules/expo-device-hub/dist/server/cli.mjs"))
        .args([
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--require-token",
            "--hide-sidebar",
            "--hide-boot-device",
            "--transport",
            "h264",
            "--max-dimension",
            "1280",
            "--video-fps",
            "30",
            "--video-bitrate",
            "4000000",
            "--platform",
            "android",
            "--single-device",
            serial,
            "--stream-source",
            "scrcpy",
        ]);
    let mut transport_watch = transport_watch::start(transport, serial)?;
    let (process, mut stdout) = Process::spawn(&cmd)?;
    transport_watch::watch(&process, &mut transport_watch)?;
    let (tx, rx) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut output = Vec::new();
        let mut chunk = [0u8; 1024];
        loop {
            let count = match stdout.read(&mut chunk) {
                Ok(0) | Err(_) => {
                    let _ = tx.send(None);
                    return;
                }
                Ok(count) => count,
            };
            if output.len() + count > 16_384 {
                let _ = tx.send(None);
                return;
            }
            output.extend_from_slice(&chunk[..count]);
            if let Some(endpoint) = endpoint(&output) {
                let _ = tx.send(Some(endpoint));
                drop(output);
                let _ = std::io::copy(&mut stdout, &mut std::io::sink());
                return;
            }
        }
    });
    let mut hub = Hub {
        origin: String::new(),
        token: String::new(),
        process,
        _transport: transport_watch,
        _temp: temp,
    };
    let (origin, token) = rx
        .recv_timeout(Duration::from_secs(30))
        .ok()
        .flatten()
        .ok_or("Device helper did not become ready.")?;
    if !hub.alive() {
        return Err("Device helper stopped.".into());
    }
    hub.origin = origin;
    hub.token = token;
    Ok(hub)
}

#[cfg(test)]
mod tests {
    use super::endpoint;

    #[test]
    fn readiness_requires_exact_loopback_and_complete_token() {
        let token = "a".repeat(43);
        assert!(
            endpoint(format!("Local: http://localhost:1234/?token={token}\n").as_bytes()).is_some()
        );
        assert!(endpoint(format!("Local: http://evil:1234/?token={token}\n").as_bytes()).is_none());
        assert!(
            endpoint(format!("Local: http://localhost:0/?token={token}\n").as_bytes()).is_none()
        );
        assert!(
            endpoint(format!("Local: http://localhost:1234/?token={token}").as_bytes()).is_none()
        );
    }
}
