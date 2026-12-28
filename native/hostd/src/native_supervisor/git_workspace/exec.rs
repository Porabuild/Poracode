//! Bounded git and helper processes.

use super::*;

pub(super) fn read_bounded_stream<R: Read>(
    mut reader: R,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut buf = [0u8; 16 * 1024];
    loop {
        let n = reader.read(&mut buf).map_err(|err| err.to_string())?;
        if n == 0 {
            break;
        }
        if out.len().saturating_add(n) > max_bytes {
            return Err(format!("Git output exceeded the {max_bytes}-byte limit"));
        }
        out.extend_from_slice(&buf[..n]);
    }
    Ok(out)
}

#[cfg(windows)]
pub(super) fn git_creation_flags(class: GitProcessClass) -> u32 {
    use super::super::binary_exec::CREATE_NO_WINDOW;
    use windows::Win32::System::Threading::NORMAL_PRIORITY_CLASS;

    // Desktop lowers hostd's priority. Inheriting it can starve a new thread's
    // checkout for minutes while other worktrees are building or testing.
    match class {
        GitProcessClass::Checkout => CREATE_NO_WINDOW | NORMAL_PRIORITY_CLASS.0,
        _ => CREATE_NO_WINDOW,
    }
}

/// When a command is ended early.
#[derive(Clone, Copy)]
pub(super) struct RunLimit<'a> {
    timeout: Duration,
    stop: Option<&'a AtomicBool>,
}

impl From<Duration> for RunLimit<'_> {
    fn from(timeout: Duration) -> Self {
        Self {
            timeout,
            stop: None,
        }
    }
}

impl RunLimit<'_> {
    fn wait(self, child: &mut Child) -> Result<ExitStatus, ChildWaitError> {
        let mut end = Instant::now() + self.timeout;
        if let Some(stop) = self.stop {
            let mut stopping = false;
            let mut pause = Duration::from_millis(10);
            // The wait below reports how the child ended.
            while matches!(child.try_wait(), Ok(None)) {
                if !stopping && stop.load(Ordering::Acquire) {
                    stopping = true;
                    end = end.min(Instant::now() + STOPPED_COMMAND_GRACE);
                }
                let left = end.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    break;
                }
                thread::sleep(pause.min(left));
                pause = (pause * 2).min(Duration::from_millis(100));
            }
        }
        let left = end.saturating_duration_since(Instant::now());
        wait_child_with_timeout(child, left, true)
    }
}

/// What clients read when Git itself is missing.
pub(crate) const GIT_MISSING: &str = "Git is not installed or not on PATH.";

/// Unix reports a missing working folder like a missing program, so Git is only
/// named as missing when the folder is there.
fn spawn_failure(program: &str, cwd: &Path, err: &std::io::Error) -> String {
    let is_git = Path::new(program)
        .file_stem()
        .is_some_and(|name| name == "git");
    if is_git && err.kind() == std::io::ErrorKind::NotFound && cwd.is_dir() {
        return GIT_MISSING.to_owned();
    }
    format!("Failed to run {program}: {err}")
}

pub(super) fn run_command_bounded<'a>(
    mut cmd: Command,
    args: &[String],
    cwd: &Path,
    extra_env: &[(&str, &str)],
    stdin_input: Option<&str>,
    limit: impl Into<RunLimit<'a>>,
    max_buffer: usize,
) -> Result<(ExitStatus, String, String), GitCommandError> {
    let limit = limit.into();
    cmd.args(args)
        .current_dir(cwd)
        .stdin(if stdin_input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    for (k, v) in extra_env {
        cmd.env(k, v);
    }

    let child = cmd.spawn();
    let program = cmd.get_program().to_string_lossy();
    let program = program.as_ref();
    let mut child = child.map_err(|err| GitCommandError {
        command: args.first().cloned().unwrap_or_else(|| program.to_owned()),
        code: None,
        stdout: String::new(),
        stderr: String::new(),
        message: spawn_failure(program, cwd, &err),
    })?;

    if let Some(input) = stdin_input
        && let Some(mut stdin) = child.stdin.take()
    {
        let input_bytes = input.as_bytes().to_vec();
        thread::spawn(move || {
            let _ = stdin.write_all(&input_bytes);
        });
    }

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let stdout_handle = thread::spawn(move || -> Result<Vec<u8>, String> {
        match stdout_pipe {
            Some(pipe) => read_bounded_stream(pipe, max_buffer),
            None => Ok(Vec::new()),
        }
    });
    let stderr_handle = thread::spawn(move || -> Result<Vec<u8>, String> {
        match stderr_pipe {
            Some(pipe) => read_bounded_stream(pipe, 1024 * 1024),
            None => Ok(Vec::new()),
        }
    });

    let status = match limit.wait(&mut child) {
        Ok(status) => status,
        Err(ChildWaitError::TimedOut) => {
            let _ = stdout_handle.join();
            let _ = stderr_handle.join();
            return Err(GitCommandError {
                command: args.first().cloned().unwrap_or_else(|| program.to_owned()),
                code: None,
                stdout: String::new(),
                stderr: String::new(),
                message: format!("{program} timed out after {}ms", limit.timeout.as_millis()),
            });
        }
        Err(ChildWaitError::Failed(err)) => {
            let _ = stdout_handle.join();
            let _ = stderr_handle.join();
            return Err(GitCommandError {
                command: args.first().cloned().unwrap_or_else(|| program.to_owned()),
                code: None,
                stdout: String::new(),
                stderr: String::new(),
                message: format!("Failed waiting on {program}: {err}"),
            });
        }
    };

    let stdout_res = stdout_handle
        .join()
        .unwrap_or_else(|_| Err("stdout reader panicked".to_owned()));
    let stderr_res = stderr_handle
        .join()
        .unwrap_or_else(|_| Err("stderr reader panicked".to_owned()));

    let stdout_bytes = stdout_res.map_err(|err| GitCommandError {
        command: args.first().cloned().unwrap_or_else(|| program.to_owned()),
        code: status.code(),
        stdout: String::new(),
        stderr: String::new(),
        message: err,
    })?;
    let stderr_bytes = stderr_res.unwrap_or_default();

    let stdout = String::from_utf8(stdout_bytes)
        .unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned());
    let stderr = String::from_utf8_lossy(&stderr_bytes).into_owned();
    Ok((status, stdout, stderr))
}

/// The message catalog's summary of a failed Git command.
pub(super) const GIT_COMMAND_FAILED: &str = "Git {command} failed: {detail}";

impl GitCommandError {
    fn summarized(mut self, command: &str) -> Self {
        self.message = GIT_COMMAND_FAILED
            .replace("{command}", command)
            .replace("{detail}", &self.message);
        self
    }
}

pub(super) fn git_argv(location: &ProjectLocation, args: &[&str]) -> Vec<String> {
    let windows = matches!(location, ProjectLocation::Windows { .. });
    let mut full_args: Vec<String> = Vec::with_capacity(args.len() + if windows { 4 } else { 2 });
    full_args.push("-c".to_owned());
    full_args.push("core.quotepath=false".to_owned());
    // Worktrees add a nested prefix (`~/.poracode/worktrees/<repo>-<hash>/<branch>`),
    // which pushes deep repositories past Windows' 260-char MAX_PATH unless long paths
    // are enabled for the Git process.
    if windows {
        full_args.push("-c".to_owned());
        full_args.push("core.longpaths=true".to_owned());
    }
    for arg in args {
        full_args.push((*arg).to_owned());
    }
    full_args
}

pub(super) fn exec_git_detailed(
    location: &ProjectLocation,
    args: &[&str],
    opts: &GitExecOptions<'_>,
) -> Result<String, GitCommandError> {
    let subcommand = args.first().copied().unwrap_or("git").to_owned();
    let full_args = git_argv(location, args);

    let shell_env = shell_env::for_command(location, args);
    let mut env_pairs: Vec<(&str, &str)> = shell_env
        .iter()
        .flat_map(|env| env.iter())
        .map(|(key, value)| (key.as_str(), value.as_str()))
        .collect();
    env_pairs.push(("GIT_OPTIONAL_LOCKS", "0"));
    env_pairs.extend_from_slice(opts.env);

    let class = classify_git_process(args);
    let _admission_guard = global_git_admission()
        .admit(
            class,
            1,
            GitProcessEnvironment::from_kind(location.kind_str()),
            first_git_subcommand_token(args),
        )
        .map_err(|message| GitCommandError {
            command: subcommand.clone(),
            code: None,
            stdout: String::new(),
            stderr: String::new(),
            message,
        })?;

    let limit = RunLimit {
        timeout: opts.timeout,
        stop: opts.stop,
    };
    let (status, stdout, stderr) = match location {
        ProjectLocation::Wsl {
            distro, linux_path, ..
        } => {
            #[cfg(windows)]
            {
                let connected = (class == GitProcessClass::Short)
                    .then(|| {
                        wsl_commands::run_git(distro, linux_path, &full_args, &env_pairs, opts)
                    })
                    .flatten();
                if let Some(done) = connected {
                    done.map_err(|error| error.summarized(&subcommand))?
                } else {
                    // Windows does not pass variables on to Linux processes.
                    let command = std::iter::once("env".to_owned())
                        .chain(
                            env_pairs
                                .iter()
                                .map(|(key, value)| format!("{key}={value}")),
                        )
                        .chain(["git".to_owned()])
                        .chain(full_args);
                    let wsl_args = super::super::wsl::exec_args(distro, Some(linux_path), command);
                    run_command_bounded(
                        super::super::binary_exec::hidden_command("wsl.exe"),
                        &wsl_args,
                        Path::new("."),
                        &[],
                        opts.stdin_input,
                        limit,
                        opts.max_buffer,
                    )
                    .map_err(|error| error.summarized(&subcommand))?
                }
            }
            #[cfg(not(windows))]
            {
                let _ = (distro, linux_path);
                return Err(GitCommandError {
                    command: subcommand,
                    code: None,
                    stdout: String::new(),
                    stderr: String::new(),
                    message: format!(
                        "WSL execution is only supported on Windows (distro: {distro})"
                    ),
                });
            }
        }
        ProjectLocation::Posix { path, .. } | ProjectLocation::Windows { path, .. } => {
            #[cfg(not(windows))]
            let git = Command::new("git");
            #[cfg(windows)]
            let git = {
                use std::os::windows::process::CommandExt;
                let mut git = Command::new("git");
                git.creation_flags(git_creation_flags(class));
                git
            };
            run_command_bounded(
                git,
                &full_args,
                Path::new(path),
                &env_pairs,
                opts.stdin_input,
                limit,
                opts.max_buffer,
            )
            .map_err(|error| error.summarized(&subcommand))?
        }
    };

    if status.success() {
        return Ok(stdout);
    }
    if let Some(code) = status.code()
        && opts.accepted_exit_codes.contains(&code)
    {
        return Ok(stdout);
    }
    if opts.allow_non_zero_with_stdout && !stdout.is_empty() {
        return Ok(stdout);
    }

    let detail = if !stderr.trim().is_empty() {
        stderr.trim().to_owned()
    } else if let Some(code) = status.code() {
        format!("git {subcommand} exited with code {code}")
    } else {
        format!("git {subcommand} terminated by signal")
    };
    Err(GitCommandError {
        command: subcommand.clone(),
        code: status.code(),
        stdout,
        stderr,
        message: detail,
    }
    .summarized(&subcommand))
}

/// Runs a POSIX shell script in the folder of `location`: inside the
/// distribution for a WSL project, where only Linux can judge links. The script
/// goes through standard input, which spares it a round of Windows quoting.
pub(crate) fn exec_shell_script(
    location: &ProjectLocation,
    script: &str,
    args: &[&str],
) -> Result<String, String> {
    let mut command = vec!["-s".to_owned(), "--".to_owned()];
    command.extend(args.iter().map(|arg| (*arg).to_owned()));
    let (program, args, cwd) = match location {
        #[cfg(windows)]
        ProjectLocation::Wsl {
            distro, linux_path, ..
        } => (
            super::super::binary_exec::hidden_command("wsl.exe"),
            super::super::wsl::exec_args(
                distro,
                Some(linux_path),
                std::iter::once("sh".to_owned()).chain(command),
            ),
            ".",
        ),
        #[cfg(not(windows))]
        ProjectLocation::Wsl { distro, .. } => {
            return Err(format!(
                "WSL execution is only supported on Windows (distro: {distro})"
            ));
        }
        ProjectLocation::Posix { path, .. } | ProjectLocation::Windows { path, .. } => {
            (Command::new("sh"), command, path.as_str())
        }
    };
    let (status, stdout, stderr) = run_command_bounded(
        program,
        &args,
        Path::new(cwd),
        &[],
        Some(script),
        GIT_DEFAULT_TIMEOUT,
        MAX_SHELL_SCRIPT_STDOUT_BYTES,
    )
    .map_err(|error| error.message)?;
    if status.success() {
        Ok(stdout)
    } else {
        Err(redact_git_error(stderr.trim()))
    }
}

const MAX_SHELL_SCRIPT_STDOUT_BYTES: usize = 4 * 1024 * 1024;
const UNTRUSTED_GIT_TIMEOUT: Duration = Duration::from_secs(120);
const UNTRUSTED_GIT_MAX_OUTPUT: usize = 1024 * 1024;

/// Run `git` on a repository somebody else controls, such as a plugin catalog:
/// no prompt, none of the user's or the system's configuration, no hooks, LFS
/// downloads or local and command transports, no console window and a deadline.
pub(in crate::native_supervisor) fn exec_git_untrusted(
    cwd: &Path,
    args: &[&str],
) -> Result<String, String> {
    let args: Vec<String> = [
        "core.hooksPath=/dev/null",
        "core.longpaths=true",
        "protocol.file.allow=never",
        "protocol.ext.allow=never",
    ]
    .into_iter()
    .flat_map(|setting| ["-c", setting])
    .chain(args.iter().copied())
    .map(str::to_owned)
    .collect();
    let env = [
        ("GIT_TERMINAL_PROMPT", "0"),
        ("GIT_CONFIG_NOSYSTEM", "1"),
        (
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        ),
        ("GIT_LFS_SKIP_SMUDGE", "1"),
    ];
    #[cfg(not(windows))]
    let git = Command::new("git");
    #[cfg(windows)]
    let git = {
        use std::os::windows::process::CommandExt;
        let mut git = Command::new("git");
        git.creation_flags(super::super::binary_exec::CREATE_NO_WINDOW);
        git
    };
    let (status, stdout, stderr) = run_command_bounded(
        git,
        &args,
        cwd,
        &env,
        None,
        UNTRUSTED_GIT_TIMEOUT,
        UNTRUSTED_GIT_MAX_OUTPUT,
    )
    .map_err(|error| error.message)?;
    if status.success() {
        Ok(stdout)
    } else {
        Err(redact_git_error(&stderr))
    }
}

pub(super) fn exec_git(location: &ProjectLocation, args: &[&str]) -> Result<String, String> {
    exec_git_detailed(location, args, &GitExecOptions::default()).map_err(|e| e.message)
}

pub(crate) fn exec_git_opts(
    location: &ProjectLocation,
    args: &[&str],
    opts: &GitExecOptions<'_>,
) -> Result<String, String> {
    exec_git_detailed(location, args, opts).map_err(|e| e.message)
}

pub(crate) fn exec_git_accepted(
    location: &ProjectLocation,
    args: &[&str],
    accepted: &[i32],
) -> Result<String, String> {
    let opts = GitExecOptions {
        accepted_exit_codes: accepted,
        ..GitExecOptions::default()
    };
    exec_git_detailed(location, args, &opts).map_err(|e| e.message)
}

// ---------------------------------------------------------------------------
// Optional poracode-git-helper Client (--serve-v3)
// ---------------------------------------------------------------------------

pub(super) fn git_helper_target_id() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", _) => Some("darwin-universal"),
        ("windows", "x86_64") => Some("win32-x64"),
        ("windows", "aarch64") => Some("win32-arm64"),
        ("linux", "x86_64") => Some("linux-x64"),
        ("linux", "aarch64") => Some("linux-arm64"),
        _ => None,
    }
}

pub(super) fn packaged_wsl_helpers(exe: &Path) -> Option<PathBuf> {
    if exe.parent()?.file_name()? != git_helper_target_id()? {
        return None;
    }
    crate::packaged_assets::helpers_dir(Some(exe), None)
}

pub(super) fn discover_git_helper_binary(base_dir: &Path) -> Option<PathBuf> {
    if let Some(path) = crate::helper_backend::selected_path("git-helper") {
        return path.is_file().then_some(path);
    }

    let exe_name = if cfg!(windows) {
        format!("{GIT_HELPER_BINARY_NAME}.exe")
    } else {
        GIT_HELPER_BINARY_NAME.to_owned()
    };

    let mut candidates = Vec::new();
    if !base_dir.as_os_str().is_empty() {
        candidates.push(base_dir.join("bin").join(&exe_name));
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(exe_dir) = exe.parent()
    {
        candidates.push(exe_dir.join(&exe_name));
        if let Some(target_id) = git_helper_target_id() {
            if let Some(helpers) = packaged_wsl_helpers(&exe) {
                candidates.push(helpers.join("git-helper").join(target_id).join(&exe_name));
            }
            candidates.push(
                exe_dir
                    .join("resources")
                    .join("wsl-helpers")
                    .join("git-helper")
                    .join(target_id)
                    .join(&exe_name),
            );
            candidates.push(
                exe_dir
                    .join("..")
                    .join("resources")
                    .join("wsl-helpers")
                    .join("git-helper")
                    .join(target_id)
                    .join(&exe_name),
            );
        }
    }
    if let Ok(helpers_dir) = std::env::var("PORACODE_WSL_HELPERS_DIR")
        && let Some(target_id) = git_helper_target_id()
    {
        candidates.push(
            PathBuf::from(helpers_dir)
                .join("git-helper")
                .join(target_id)
                .join(&exe_name),
        );
    }

    candidates
        .into_iter()
        .find(|p| p.is_file() && verify_git_helper_hello(p))
}

pub(super) fn verify_git_helper_hello(path: &Path) -> bool {
    let Ok(output) = poracode_hello::probe(path, 16 * 1024) else {
        return false;
    };
    if !output.status.success() {
        return false;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let line = text.lines().next().unwrap_or("").trim();
    let Ok(parsed) = serde_json::from_str::<Value>(line) else {
        return false;
    };
    parsed.get("helper").and_then(Value::as_str) == Some(GIT_HELPER_BINARY_NAME)
        && parsed.get("protocolVersion").and_then(Value::as_u64)
            == Some(u64::from(GIT_HELPER_PROTOCOL_VERSION))
}

pub(super) struct HelperDaemon {
    pub(super) child: Child,
    pub(super) stdin: ChildStdin,
    pub(super) stdout: BufReader<ChildStdout>,
    pub(super) next_id: u64,
    pub(super) last_used: Instant,
}

impl HelperDaemon {
    pub(super) fn spawn(path: &Path) -> Result<Self, String> {
        let mut child = super::super::binary_exec::hidden_command(path)
            .arg("--serve-v3")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|err| format!("Failed to start git-helper: {err}"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Missing git-helper stdin".to_owned())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Missing git-helper stdout".to_owned())?;
        Ok(Self {
            child,
            stdin,
            stdout: BufReader::new(stdout),
            next_id: 1,
            last_used: Instant::now(),
        })
    }

    pub(super) fn request_line(mut payload: Value, id: u64) -> Option<String> {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert(
                "protocolVersion".to_owned(),
                json!(GIT_HELPER_PROTOCOL_VERSION),
            );
            obj.insert("id".to_owned(), json!(id));
        }
        let line = format!("{payload}\n");
        (line.len() <= GIT_HELPER_MAX_LINE_BYTES).then_some(line)
    }

    pub(super) fn request(&mut self, payload: Value) -> Result<Option<Value>, String> {
        let id = self.next_id;
        let Some(line) = Self::request_line(payload, id) else {
            return Ok(None);
        };
        self.last_used = Instant::now();
        self.next_id = self.next_id.saturating_add(1);
        self.stdin
            .write_all(line.as_bytes())
            .map_err(|err| format!("git-helper write failed: {err}"))?;
        self.stdin
            .flush()
            .map_err(|err| format!("git-helper flush failed: {err}"))?;

        let mut resp_line = String::new();
        let bytes = self
            .stdout
            .read_line(&mut resp_line)
            .map_err(|err| format!("git-helper read failed: {err}"))?;
        if bytes == 0 {
            return Err("git-helper closed stdout".to_owned());
        }
        let parsed: Value = serde_json::from_str(resp_line.trim())
            .map_err(|err| format!("git-helper invalid JSON: {err}"))?;
        if parsed.get("protocolVersion").and_then(Value::as_u64)
            != Some(u64::from(GIT_HELPER_PROTOCOL_VERSION))
            || parsed.get("id").and_then(Value::as_u64) != Some(id)
        {
            return Err("git-helper response mismatch".to_owned());
        }
        if parsed.get("ok").and_then(Value::as_bool) != Some(true) {
            let msg = parsed
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("git-helper error");
            return Err(msg.to_owned());
        }
        self.last_used = Instant::now();
        Ok(Some(parsed))
    }

    pub(super) fn shutdown(mut self) {
        drop(self.stdin);
        drop(self.stdout);
        if !matches!(self.child.try_wait(), Ok(Some(_))) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

pub(super) struct HelperState {
    pub(super) probed: bool,
    pub(super) binary: Option<PathBuf>,
    pub(super) daemon: Option<HelperDaemon>,
    pub(super) stopped: bool,
    pub(super) reaper_active: bool,
}

impl HelperState {
    pub(super) fn new() -> Self {
        Self {
            probed: false,
            binary: None,
            daemon: None,
            stopped: false,
            reaper_active: false,
        }
    }

    pub(super) fn resolve_binary(&mut self, base_dir: &Path) -> Option<PathBuf> {
        if !self.probed {
            self.probed = true;
            self.binary = discover_git_helper_binary(base_dir);
        }
        self.binary.clone()
    }

    pub(super) fn take_idle_or_exited_daemon(
        &mut self,
        max_idle: Duration,
    ) -> Option<HelperDaemon> {
        let should_reap = match self.daemon.as_mut() {
            Some(daemon) => {
                daemon.last_used.elapsed() >= max_idle
                    || matches!(daemon.child.try_wait(), Ok(Some(_)))
            }
            None => false,
        };
        if should_reap {
            self.daemon.take()
        } else {
            None
        }
    }
}

pub(super) struct HelperManager {
    pub(super) state: Mutex<HelperState>,
    pub(super) wakeup: Condvar,
    pub(super) reaper_handle: Mutex<Option<JoinHandle<()>>>,
    pub(super) idle_timeout: Duration,
}

impl HelperManager {
    pub(super) fn new() -> Arc<Self> {
        Self::with_idle_timeout(HELPER_IDLE_TIMEOUT)
    }

    pub(super) fn with_idle_timeout(idle_timeout: Duration) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(HelperState::new()),
            wakeup: Condvar::new(),
            reaper_handle: Mutex::new(None),
            idle_timeout,
        })
    }

    pub(super) fn ensure_reaper_started(self: &Arc<Self>) {
        // Lock `reaper_handle` before `state` to match `shutdown()` and prevent ABBA deadlock.
        let mut handle_guard = self.reaper_handle.lock().unwrap_or_else(|p| p.into_inner());
        if handle_guard.as_ref().is_some_and(JoinHandle::is_finished)
            && let Some(finished) = handle_guard.take()
        {
            let _ = finished.join();
        }
        let mut st = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if st.stopped || st.reaper_active || st.daemon.is_none() {
            return;
        }
        if let Some(prev) = handle_guard.take() {
            drop(st);
            let _ = prev.join();
            st = self.state.lock().unwrap_or_else(|p| p.into_inner());
            if st.stopped || st.reaper_active || st.daemon.is_none() {
                return;
            }
        }
        st.reaper_active = true;
        let me = Arc::clone(self);
        match thread::Builder::new()
            .name("poracode-git-helper-reaper".to_owned())
            .stack_size(512 * 1024)
            .spawn(move || me.reaper_loop())
        {
            Ok(join) => {
                *handle_guard = Some(join);
            }
            Err(_) => {
                st.reaper_active = false;
            }
        }
    }

    pub(super) fn reaper_loop(self: Arc<Self>) {
        loop {
            let expired = {
                let mut st = self.state.lock().unwrap_or_else(|p| p.into_inner());
                loop {
                    if st.stopped {
                        st.reaper_active = false;
                        return;
                    }
                    if let Some(daemon) = st.take_idle_or_exited_daemon(self.idle_timeout) {
                        break Some(daemon);
                    }
                    let Some(daemon) = st.daemon.as_ref() else {
                        st.reaper_active = false;
                        return;
                    };
                    let remaining = self
                        .idle_timeout
                        .saturating_sub(daemon.last_used.elapsed())
                        .max(Duration::from_millis(1));
                    let (guard, _) = self
                        .wakeup
                        .wait_timeout(st, remaining)
                        .unwrap_or_else(|p| p.into_inner());
                    st = guard;
                }
            };
            if let Some(daemon) = expired {
                daemon.shutdown();
            }
        }
    }

    pub(super) fn query(self: &Arc<Self>, base_dir: &Path, payload: Value) -> Option<Value> {
        if std::env::var_os("GIT_CONFIG_COUNT").is_some()
            || std::env::var_os("GIT_CONFIG_PARAMETERS").is_some()
            || std::env::var_os("GIT_INDEX_FILE").is_some()
        {
            return None;
        }
        let (result, stale_daemon, failed_daemon, spawned_new) = {
            let mut st = self.state.lock().unwrap_or_else(|p| p.into_inner());
            if st.stopped {
                return None;
            }
            let stale_daemon = st.take_idle_or_exited_daemon(self.idle_timeout);
            let Some(bin) = st.resolve_binary(base_dir) else {
                drop(st);
                if let Some(old) = stale_daemon {
                    old.shutdown();
                }
                return None;
            };
            let spawned_new = if st.daemon.is_none() {
                st.daemon = HelperDaemon::spawn(&bin).ok();
                st.daemon.is_some()
            } else {
                false
            };
            let Some(daemon) = st.daemon.as_mut() else {
                drop(st);
                if let Some(old) = stale_daemon {
                    old.shutdown();
                }
                return None;
            };
            match daemon.request(payload) {
                Ok(resp) => (resp, stale_daemon, None, spawned_new),
                Err(_) => (None, stale_daemon, st.daemon.take(), spawned_new),
            }
        };
        if let Some(old) = stale_daemon {
            old.shutdown();
        }
        if let Some(old) = failed_daemon {
            old.shutdown();
        }
        if spawned_new {
            self.ensure_reaper_started();
        }
        result
    }

    pub(super) fn shutdown(&self) {
        let (daemon, join) = {
            let mut handle_guard = self.reaper_handle.lock().unwrap_or_else(|p| p.into_inner());
            let mut st = self.state.lock().unwrap_or_else(|p| p.into_inner());
            st.stopped = true;
            let daemon = st.daemon.take();
            self.wakeup.notify_all();
            drop(st);
            let join = handle_guard.take();
            (daemon, join)
        };
        if let Some(d) = daemon {
            d.shutdown();
        }
        if let Some(join) = join {
            let _ = join.join();
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_git_is_named_and_a_missing_folder_is_not_blamed_on_it() {
        let missing = std::io::Error::from(std::io::ErrorKind::NotFound);
        let project = tempfile::tempdir().expect("temp dir");
        for program in ["git", "git.exe"] {
            assert_eq!(
                spawn_failure(program, project.path(), &missing),
                GIT_MISSING
            );
        }
        for (program, cwd) in [
            ("git", project.path().join("gone")),
            ("wsl.exe", project.path().to_owned()),
        ] {
            assert!(spawn_failure(program, &cwd, &missing).starts_with("Failed to run "));
        }
    }

    #[test]
    fn windows_git_argv_enables_longpaths_while_posix_and_wsl_do_not() {
        let win = ProjectLocation::Windows {
            path: r"C:\work\repo".to_owned(),
            remote_server_id: None,
        };
        let posix = ProjectLocation::Posix {
            path: "/work/repo".to_owned(),
            remote_server_id: None,
        };
        let wsl = ProjectLocation::Wsl {
            distro: "Ubuntu".to_owned(),
            linux_path: "/home/dev/repo".to_owned(),
            unc_path: r"\\wsl.localhost\Ubuntu\home\dev\repo".to_owned(),
            remote_server_id: None,
        };
        assert_eq!(
            git_argv(&win, &["worktree", "add", "dest"]),
            vec![
                "-c",
                "core.quotepath=false",
                "-c",
                "core.longpaths=true",
                "worktree",
                "add",
                "dest",
            ]
        );
        assert_eq!(
            git_argv(&posix, &["worktree", "add", "dest"]),
            vec!["-c", "core.quotepath=false", "worktree", "add", "dest"]
        );
        assert_eq!(
            git_argv(&wsl, &["worktree", "add", "dest"]),
            vec!["-c", "core.quotepath=false", "worktree", "add", "dest"]
        );
    }
}
