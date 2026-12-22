//! The user's login-shell environment for Git.
//!
//! A host started from the desktop has a minimal PATH, and `wsl.exe --exec`
//! starts no shell at all. Hooks, credential helpers and SSH agents then fail
//! although they work in the user's terminal.

use std::collections::BTreeMap;

use super::*;

type ShellEnv = BTreeMap<String, String>;

/// Variables handed to Git in WSL. They travel as process arguments, which
/// other programs can read, so the rest of the environment stays out.
#[cfg(any(windows, test))]
const WSL_VARIABLES: [&str; 3] = ["PATH", "SSH_AUTH_SOCK", "GNUPGHOME"];

/// Commands that can run hooks or reach the network wait for the first
/// capture. Frequent reads such as `status` only use one that exists.
fn needs_shell_env(args: &[&str]) -> bool {
    classify_git_process(args) != GitProcessClass::Short
        || matches!(
            first_git_subcommand_token(args),
            Some("checkout" | "switch")
        )
}

pub(super) fn for_command(location: &ProjectLocation, args: &[&str]) -> Option<ShellEnv> {
    match location {
        ProjectLocation::Windows { .. } => None,
        #[cfg(windows)]
        ProjectLocation::Wsl { distro, .. } => wsl::for_distro(distro, needs_shell_env(args)),
        #[cfg(not(windows))]
        ProjectLocation::Wsl { .. } => None,
        #[cfg(windows)]
        ProjectLocation::Posix { .. } => None,
        #[cfg(not(windows))]
        ProjectLocation::Posix { .. } => {
            use crate::native_supervisor::detection::binary;
            if needs_shell_env(args) {
                binary::posix_login_shell_env()
            } else {
                binary::cached_login_shell_env()
            }
        }
    }
}

/// The same variables, for other programs started in a distro.
#[cfg(windows)]
pub(crate) fn wsl_login_env(distro: &str) -> ShellEnv {
    wsl::for_distro(distro, true).unwrap_or_default()
}

/// The distro's whole login environment, read now. It can hold credentials, so
/// callers must keep it off command lines.
pub(crate) fn wsl_full_login_env(distro: &str) -> Option<ShellEnv> {
    #[cfg(windows)]
    {
        wsl::capture(distro)
    }
    #[cfg(not(windows))]
    {
        let _ = distro;
        None
    }
}

#[cfg(any(windows, test))]
fn wsl_variables(mut captured: ShellEnv) -> Option<ShellEnv> {
    captured.retain(|key, value| WSL_VARIABLES.contains(&key.as_str()) && !value.is_empty());
    captured.contains_key("PATH").then_some(captured)
}

#[cfg(windows)]
mod wsl {
    use super::*;
    use crate::native_supervisor::detection::binary::{login_env_script, parse_login_env};

    const CAPTURE_TIMEOUT: Duration = Duration::from_secs(10);
    /// A distro that is still starting can miss the timeout.
    const RETRY_AFTER: Duration = Duration::from_secs(60);

    struct Capture {
        env: Option<ShellEnv>,
        at: Instant,
    }

    static CAPTURES: Mutex<BTreeMap<String, Capture>> = Mutex::new(BTreeMap::new());

    fn cached(distro: &str) -> Option<Option<ShellEnv>> {
        let captures = CAPTURES.lock().unwrap_or_else(|p| p.into_inner());
        captures
            .get(distro)
            .filter(|capture| capture.env.is_some() || capture.at.elapsed() < RETRY_AFTER)
            .map(|capture| capture.env.clone())
    }

    pub(super) fn for_distro(distro: &str, wait: bool) -> Option<ShellEnv> {
        if let Some(env) = cached(distro) {
            return env;
        }
        if !wait {
            return None;
        }
        let env = capture(distro).and_then(wsl_variables);
        CAPTURES.lock().unwrap_or_else(|p| p.into_inner()).insert(
            distro.to_owned(),
            Capture {
                env: env.clone(),
                at: Instant::now(),
            },
        );
        env
    }

    pub(super) fn capture(distro: &str) -> Option<ShellEnv> {
        let run_login_shell = format!(
            "{}; exec \"$shell\" -l -i -c \"$1\"",
            crate::native_supervisor::wsl::WSL_LOGIN_SHELL
        );
        let args = [
            "-d",
            distro,
            "--exec",
            "/bin/sh",
            "-c",
            &run_login_shell,
            "sh",
            &login_env_script(),
        ]
        .map(str::to_owned);
        let (status, stdout, _) = run_command_bounded(
            crate::native_supervisor::binary_exec::hidden_command("wsl.exe"),
            &args,
            Path::new("."),
            &[],
            None,
            CAPTURE_TIMEOUT,
            1024 * 1024,
        )
        .ok()?;
        status.success().then(|| parse_login_env(&stdout))
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn only_hook_and_network_commands_wait_for_the_capture() {
        for args in [&["commit", "-m", "x"][..], &["push"], &["checkout", "main"]] {
            assert!(needs_shell_env(args), "{args:?}");
        }
        for args in [&["status"][..], &["diff"], &["rev-parse", "HEAD"]] {
            assert!(!needs_shell_env(args), "{args:?}");
        }
    }

    #[test]
    fn wsl_git_receives_no_other_variables_from_the_login_shell() {
        let captured = [
            ("PATH", "/a:/b"),
            ("API_KEY", "secret"),
            ("SSH_AUTH_SOCK", ""),
        ]
        .map(|(key, value)| (key.to_owned(), value.to_owned()));
        let env = wsl_variables(ShellEnv::from(captured)).unwrap();
        assert_eq!(env.into_keys().collect::<Vec<_>>(), ["PATH"]);
        assert_eq!(wsl_variables(ShellEnv::new()), None);
    }
}
