//! The environment agents launch with: the user's login shell (PowerShell
//! profile on Windows), read in the project folder so that version managers
//! apply. A host started from the desktop or a service only has the launcher's
//! environment.
//!
//! Values can be credentials: never log them.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use crate::native_supervisor::{binary_exec, host_only_env};

type Env = BTreeMap<String, String>;

const CAPTURE_TIMEOUT: Duration = Duration::from_secs(15);
/// Project folders remembered at once; the oldest is read again when needed.
const MAX_PROJECTS: usize = 64;

/// Variables that describe the capturing shell itself.
const SHELL_STATE: &[&str] = &[
    "PWD", "OLDPWD", "SHLVL", "_", "OPTIND", "LINENO", "PS1", "PS2", "PROMPT",
];

type Capture = Arc<OnceLock<Option<Env>>>;

/// One capture per folder. Launches that arrive while it runs wait for it.
#[derive(Default)]
struct Projects(Mutex<Vec<(String, Capture)>>);

impl Projects {
    fn get_or_capture(&self, key: String, capture: impl FnOnce() -> Option<Env>) -> Option<Env> {
        let slot = {
            let mut projects = self.0.lock().unwrap_or_else(|p| p.into_inner());
            match projects.iter().find(|(known, _)| *known == key) {
                Some((_, slot)) => Arc::clone(slot),
                None => {
                    if projects.len() >= MAX_PROJECTS {
                        projects.remove(0);
                    }
                    let slot = Arc::new(OnceLock::new());
                    projects.push((key, Arc::clone(&slot)));
                    slot
                }
            }
        };
        slot.get_or_init(capture).clone()
    }

    fn clear(&self) {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).clear();
    }
}

static PROJECTS: OnceLock<Projects> = OnceLock::new();

/// Forget every capture, so the next launch reads the shell again.
pub(super) fn clear() {
    if let Some(projects) = PROJECTS.get() {
        projects.clear();
    }
}

/// Put the shell environment for `cwd` over `env`, the host's own environment.
/// Whatever the launch sets afterwards still wins.
pub(crate) fn apply(env: &mut Env, cwd: &str) {
    let Some(shell) = shell_env(cwd) else {
        return;
    };
    for (key, value) in shell {
        remove_key(env, &key);
        env.insert(key, value);
    }
}

/// Add to `launch`, the variables a launch sets on top of the host's, what the
/// shell for `cwd` adds or changes. Variables the launch already sets stay.
pub(crate) fn apply_under(launch: &mut Env, cwd: &str) {
    let Some(shell) = shell_env(cwd) else {
        return;
    };
    merge_under(
        launch,
        shell,
        &binary_exec::collect_sanitized_env_with_merged_path(),
    );
}

fn merge_under(launch: &mut Env, shell: Env, host: &Env) {
    for (key, value) in shell {
        let set_by_launch = launch.keys().any(|known| same_key(known, &key));
        let unchanged = host
            .iter()
            .any(|(known, current)| same_key(known, &key) && *current == value);
        if !set_by_launch && !unchanged {
            launch.insert(key, value);
        }
    }
}

/// Windows reads variable names without regard to case.
fn same_key(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

fn remove_key(env: &mut Env, key: &str) {
    if cfg!(windows) {
        env.retain(|known, _| !same_key(known, key));
    }
}

/// Drop what must not reach an agent.
fn scrub(mut env: Env) -> Env {
    env.retain(|key, value| {
        !key.is_empty()
            && !key.contains('=')
            && !key.contains('\0')
            && !value.contains('\0')
            && !host_only_env(key)
            && !SHELL_STATE.contains(&key.as_str())
    });
    env
}

#[cfg(not(test))]
fn shell_env(cwd: &str) -> Option<Env> {
    if !Path::new(cwd).is_dir() {
        return None;
    }
    let projects = PROJECTS.get_or_init(Projects::default);
    platform::project(projects, cwd)
}

// Tests never run the developer's own shell; they state what it would report.
#[cfg(test)]
thread_local! {
    static TEST_ENV: std::cell::RefCell<Option<Env>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn shell_env(_cwd: &str) -> Option<Env> {
    TEST_ENV.with(|env| env.borrow().clone())
}

/// Run `body` as if every project shell on this thread reported `env`.
#[cfg(test)]
pub(crate) fn with_test_shell_env<T>(env: &[(&str, &str)], body: impl FnOnce() -> T) -> T {
    let env = env
        .iter()
        .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
        .collect();
    TEST_ENV.with(|current| *current.borrow_mut() = Some(scrub(env)));
    let result = body();
    TEST_ENV.with(|current| *current.borrow_mut() = None);
    result
}

#[cfg(unix)]
pub(super) use platform::user_shell;

#[cfg(unix)]
mod platform {
    use std::ffi::CStr;

    use super::*;
    use crate::native_supervisor::detection::binary::{
        login_env_script, parse_login_env, posix_login_shell_env,
    };

    #[cfg_attr(test, allow(dead_code))]
    pub(super) fn project(projects: &Projects, cwd: &str) -> Option<Env> {
        let shell = user_shell();
        projects
            .get_or_capture(format!("{shell}\0{cwd}"), || {
                capture(Path::new(&shell), Path::new(cwd), CAPTURE_TIMEOUT)
            })
            // The home folder's environment stands in for a project that
            // could not be read.
            .or_else(|| posix_login_shell_env().map(scrub))
    }

    pub(in crate::native_supervisor::detection) fn user_shell() -> String {
        std::env::var("SHELL")
            .ok()
            .filter(|shell| !shell.is_empty())
            .or_else(account_shell)
            .unwrap_or_else(|| "/bin/bash".to_owned())
    }

    /// The shell of the account, for a service that runs without `SHELL`.
    fn account_shell() -> Option<String> {
        // SAFETY: `passwd` is plain data for which all zeroes is a valid value.
        let mut record: libc::passwd = unsafe { std::mem::zeroed() };
        let mut buffer = vec![0_u8; 16 * 1024];
        let mut found: *mut libc::passwd = std::ptr::null_mut();
        // SAFETY: every pointer is valid for the call, which gets the buffer's
        // real length.
        let status = unsafe {
            libc::getpwuid_r(
                libc::getuid(),
                &mut record,
                buffer.as_mut_ptr().cast(),
                buffer.len(),
                &mut found,
            )
        };
        if status != 0 || found.is_null() || record.pw_shell.is_null() {
            return None;
        }
        // SAFETY: on success `pw_shell` is a NUL-terminated string in `buffer`.
        let shell = unsafe { CStr::from_ptr(record.pw_shell) };
        let shell = shell.to_str().ok()?;
        (!shell.is_empty() && shell != "/bin/false").then(|| shell.to_owned())
    }

    pub(super) fn capture(shell: &Path, cwd: &Path, timeout: Duration) -> Option<Env> {
        let mut command = binary_exec::hidden_command(shell);
        // Only macOS terminals start login shells that are also interactive.
        command.arg("-l");
        if cfg!(target_os = "macos") {
            command.arg("-i");
        }
        command.arg("-c").arg(login_env_script()).current_dir(cwd);
        for (key, _) in std::env::vars_os() {
            if key.to_str().is_some_and(host_only_env) {
                command.env_remove(key);
            }
        }
        let output = binary_exec::run_command_with_timeout(command, timeout).ok()?;
        if !output.status.success() {
            return None;
        }
        let env = scrub(parse_login_env(&String::from_utf8_lossy(&output.stdout)));
        (!env.is_empty()).then_some(env)
    }
}

#[cfg(windows)]
mod platform {
    use std::path::PathBuf;
    use std::process::Stdio;

    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;

    use super::*;
    use crate::native_supervisor::detection::binary::resolve_binary;

    const MARKER: &str = "__PORACODE_ENV_BEGIN__";
    /// Carries the folder to the probe, so no path is ever part of the script.
    pub(super) const FOLDER: &str = "PORACODE_ENV_PROBE_FOLDER";
    /// Set by the probing PowerShell itself. Passed on, they would change how
    /// every PowerShell an agent starts loads modules and runs scripts.
    const PROBE_OWN: &[&str] = &[FOLDER, "PSModulePath", "PSExecutionPolicyPreference"];

    /// The profile runs before this, then the folder change lets version
    /// managers react to the project.
    const SCRIPT: &str = "$ErrorActionPreference = 'SilentlyContinue'; \
        Set-Location -LiteralPath $env:PORACODE_ENV_PROBE_FOLDER; \
        $map = [ordered]@{}; \
        [System.Environment]::GetEnvironmentVariables('Process').GetEnumerator() | \
        ForEach-Object { $map[[string]$_.Key] = [string]$_.Value }; \
        [Console]::Out.WriteLine('__PORACODE_ENV_BEGIN__'); \
        [Console]::Out.WriteLine([Convert]::ToBase64String(\
        [System.Text.Encoding]::UTF8.GetBytes(($map | ConvertTo-Json -Compress))))";

    #[cfg_attr(test, allow(dead_code))]
    pub(super) fn project(projects: &Projects, cwd: &str) -> Option<Env> {
        // Without an answer the launch keeps the registry `PATH` it has.
        projects.get_or_capture(cwd.to_owned(), || {
            capture(
                &profile_shell(),
                Path::new(cwd),
                &binary_exec::collect_sanitized_env_with_merged_path(),
                CAPTURE_TIMEOUT,
            )
        })
    }

    #[cfg_attr(test, allow(dead_code))]
    fn profile_shell() -> PathBuf {
        resolve_binary("pwsh").unwrap_or_else(|| {
            let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
            PathBuf::from(root).join("System32\\WindowsPowerShell\\v1.0\\powershell.exe")
        })
    }

    pub(super) fn capture(shell: &Path, cwd: &Path, host: &Env, timeout: Duration) -> Option<Env> {
        let script: Vec<u8> = SCRIPT.encode_utf16().flat_map(u16::to_le_bytes).collect();
        let mut command = binary_exec::hidden_command(shell);
        command
            .args([
                "-NoLogo",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-EncodedCommand",
                &STANDARD.encode(script),
            ])
            .env(FOLDER, cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some((key, path)) = host
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case("PATH"))
        {
            command.env(key, path);
        }
        for (key, _) in std::env::vars_os() {
            if key.to_str().is_some_and(host_only_env) {
                command.env_remove(key);
            }
        }
        let output = binary_exec::run_command_with_timeout(command, timeout).ok()?;
        parse(&String::from_utf8_lossy(&output.stdout))
    }

    pub(super) fn parse(stdout: &str) -> Option<Env> {
        let mut lines = stdout.lines();
        lines.find(|line| line.trim_end() == MARKER)?;
        let encoded = lines.next()?.trim();
        let mut env: Env = serde_json::from_slice(&STANDARD.decode(encoded).ok()?).ok()?;
        env.retain(|key, _| !PROBE_OWN.iter().any(|own| key.eq_ignore_ascii_case(own)));
        let env = scrub(env);
        (!env.is_empty()).then_some(env)
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::cell::Cell;

    use super::*;

    fn env(pairs: &[(&str, &str)]) -> Env {
        pairs
            .iter()
            .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
            .collect()
    }

    #[test]
    fn the_shell_lies_over_the_host_and_under_the_launch() {
        let shell = [
            ("PATH", "/shell/bin"),
            ("API_KEY", "shell"),
            ("SHELL_ONLY", "yes"),
            ("PWD", "/elsewhere"),
            ("PORACODE_SECRET_STORAGE_KEY", "host-secret"),
        ];
        with_test_shell_env(&shell, || {
            let mut terminal = env(&[("PATH", "/host/bin"), ("HOST_ONLY", "yes")]);
            apply(&mut terminal, "/project");
            assert_eq!(
                terminal,
                env(&[
                    ("PATH", "/shell/bin"),
                    ("API_KEY", "shell"),
                    ("SHELL_ONLY", "yes"),
                    ("HOST_ONLY", "yes"),
                ])
            );
        });

        // A profile that blanks an inherited key keeps it blank.
        let mut launch = env(&[("API_KEY", "")]);
        merge_under(
            &mut launch,
            env(&[("API_KEY", "shell"), ("SAME", "1"), ("ADDED", "2")]),
            &env(&[("SAME", "1")]),
        );
        assert_eq!(launch, env(&[("API_KEY", ""), ("ADDED", "2")]));
    }

    #[test]
    fn a_value_of_several_lines_is_read_whole() {
        let dump = "motd\n__PORACODE_ENV_START__\nKEY=first\nYWJj+ZA==\n\nlast\nBASH_FUNC_x%%=() {  :\n}\nNEXT=1\n\n__PORACODE_ENV_END__\n";
        assert_eq!(
            super::super::parse_login_env(dump),
            env(&[("KEY", "first\nYWJj+ZA==\n\nlast"), ("NEXT", "1")])
        );
    }

    #[test]
    fn a_folder_is_read_once_and_old_folders_are_forgotten() {
        let projects = Projects::default();
        let runs = Cell::new(0);
        let read = |key: &str| {
            projects.get_or_capture(key.to_owned(), || {
                runs.set(runs.get() + 1);
                None
            })
        };
        read("first");
        read("first");
        assert_eq!(runs.get(), 1, "a failed read is remembered too");
        for index in 0..MAX_PROJECTS {
            read(&index.to_string());
        }
        read("first");
        assert_eq!(runs.get(), MAX_PROJECTS + 2);
        projects.clear();
        read("first");
        assert_eq!(runs.get(), MAX_PROJECTS + 3);
    }

    #[cfg(unix)]
    #[test]
    fn a_login_shell_reports_the_project_environment() {
        let dir = tempfile::tempdir().unwrap();
        let shell = dir.path().join("login-shell");
        // Stands in for a profile that reacts to the folder, then runs the
        // script it was given.
        crate::test_script::write_executable(
            &shell,
            "#!/bin/sh\nwhile [ \"$1\" != \"-c\" ]; do shift; done\n\
             export PROJECT_DIR=\"$(pwd)\"\n\
             export MULTI=\"$(printf 'first\\nsecond+/=\\n\\nthird')\"\n\
             export PORACODE_SECRET_STORAGE_KEY=leaked\n\
             echo welcome\n\
             exec /bin/sh -c \"$2\"\n",
        );
        let cwd = dir.path().canonicalize().unwrap();
        let captured = platform::capture(&shell, &cwd, CAPTURE_TIMEOUT).unwrap();
        assert_eq!(captured["PROJECT_DIR"], cwd.to_str().unwrap());
        assert_eq!(captured["MULTI"], "first\nsecond+/=\n\nthird");
        assert!(!captured.contains_key("PORACODE_SECRET_STORAGE_KEY"));
        assert!(!captured.contains_key("PWD"));
        assert!(captured.values().all(|value| !value.ends_with('\n')));

        crate::test_script::write_executable(&shell, "#!/bin/sh\nexit 3\n");
        assert_eq!(platform::capture(&shell, &cwd, CAPTURE_TIMEOUT), None);
        crate::test_script::write_executable(&shell, "#!/bin/sh\nsleep 30\n");
        assert_eq!(
            platform::capture(&shell, &cwd, Duration::from_millis(200)),
            None
        );
    }

    #[cfg(windows)]
    #[test]
    fn a_profile_shell_reports_the_project_environment() {
        use base64::Engine as _;
        use base64::engine::general_purpose::STANDARD;

        let report = serde_json::json!({
            "Path": "C:\\tools;C:\\Пользователь",
            "MULTI": "first\nsecond",
            "PSModulePath": "C:\\pwsh\\Modules",
            "PSExecutionPolicyPreference": "Bypass",
            platform::FOLDER: "C:\\project",
            "PORACODE_SECRET_STORAGE_KEY": "leaked",
        });
        let dir = tempfile::tempdir().unwrap();
        let shell = dir.path().join("pwsh.cmd");
        std::fs::write(
            &shell,
            format!(
                "@echo off\r\necho profile noise\r\necho __PORACODE_ENV_BEGIN__\r\necho {}\r\n",
                STANDARD.encode(report.to_string())
            ),
        )
        .unwrap();
        let captured = platform::capture(&shell, dir.path(), &Env::new(), CAPTURE_TIMEOUT).unwrap();
        assert_eq!(
            captured,
            env(&[
                ("Path", "C:\\tools;C:\\Пользователь"),
                ("MULTI", "first\nsecond")
            ])
        );
        assert_eq!(platform::parse("no marker"), None);
        assert_eq!(platform::parse("__PORACODE_ENV_BEGIN__\nnot base64"), None);
    }
}
