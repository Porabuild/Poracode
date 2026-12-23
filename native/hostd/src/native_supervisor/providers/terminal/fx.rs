use super::{
    Composer, LaunchPrompt, Paste, SessionIds, SessionScope, SessionStore, StoredSession,
    TerminalArgv, TerminalLaunchRequest, TerminalProvider, TerminalSession, TerminalStatus, WslMcp,
    status::program_status,
};
use crate::native_supervisor::{
    binary_exec::{hidden_command, resolve_binary, run_command_with_timeout},
    detection::binary,
    wsl_launch::{WslProcess, WslTarget},
};
use regex::Regex;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, SystemTime};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Stored(SessionStore { list, claim }),
    invalid_resume: &["savedsessionnotfound"],
    attach: None,
    prepare: None,
    executable: None,
    wsl_env: None,
    wsl_defaults: &[("FX_NO_OPEN_BROWSER", "1")],
    wsl_mcp: WslMcp::None,
    status: TerminalStatus {
        osc: Some(program_status),
        working_silence: None,
        ..TerminalStatus::NONE
    },
    takes_hooks: false,
    user_hooks: None,
    launch_prompt: LaunchPrompt::Typed,
    composer: Composer {
        ready: Some(ready),
        paste: Paste::Multiline,
        pause_ms: 60,
        ..Composer::DEFAULT
    },
};

fn ready(output: &str) -> bool {
    static READY: LazyLock<Option<Regex>> = LazyLock::new(|| {
        Regex::new(r"(?i)Run /help for commands|session resumed:|\b(?:ask|auto|full access) · \S")
            .ok()
    });
    READY.as_ref().is_some_and(|re| re.is_match(output))
}

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    launch.flag("--model", request.model());
    launch.flag("--effort", request.effort());
    match request.config["fast"].as_bool() {
        Some(true) => launch.push(&["--fast"]),
        Some(false) => launch.push(&["--no-fast"]),
        None => {}
    }
    // fx has no launch flag for the permission mode.
    let permission = super::super::fx_acp::permission(request.approval_policy());
    launch.set_env("FX_PERMISSION_MODE", permission);
    // fx reads `--resume` only as the last arguments.
    if let TerminalSession::Resume(id) = request.session {
        launch.trailing = vec!["--resume".to_owned(), id.to_owned()];
    }
    launch
}

const LISTING: [&str; 4] = ["sessions", "--json", "--limit", "100"];

/// `fx sessions` inside the thread's distribution, in its project directory.
fn distro_listing(scope: &SessionScope) -> Result<WslProcess, String> {
    let distro = scope
        .distro
        .as_ref()
        .ok_or("The thread's WSL distribution is unreachable.")?;
    let target = WslTarget {
        distro: distro.name.clone(),
        cwd: scope.cwd.clone(),
    };
    target.process(&scope.command, &LISTING.map(str::to_owned), &scope.env)
}

/// What the listing command printed, when it succeeded.
fn listing_output(scope: &SessionScope) -> Result<Option<String>, String> {
    if scope.wsl {
        let launch = distro_listing(scope)?;
        let mut command = hidden_command(launch.program);
        command
            .args(launch.args)
            .envs(launch.env)
            .current_dir(launch.cwd);
        // The distribution and its login shell may still have to start.
        let output = run_command_with_timeout(command, Duration::from_secs(10))?;
        let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
        return Ok(output.status.success().then_some(stdout));
    }
    let command = resolve_binary(&scope.command).unwrap_or_else(|| PathBuf::from(&scope.command));
    let output = binary::run_command_with_timeout(
        &command,
        &LISTING,
        &scope.env,
        Some(Path::new(&scope.cwd)),
        Duration::from_secs(5),
    );
    Ok(output.ok.then_some(output.stdout))
}

/// fx lists the project's sessions itself.
fn list(scope: &SessionScope) -> Result<Vec<StoredSession>, String> {
    let listing: Value = listing_output(scope)?
        .and_then(|stdout| serde_json::from_str(&stdout).ok())
        .unwrap_or_default();
    let Some(sessions) = listing["sessions"]
        .as_array()
        .filter(|_| listing["kind"] == "sessions")
    else {
        return Err("fx did not list its sessions".to_owned());
    };
    Ok(sessions
        .iter()
        .filter_map(|session| {
            let id = session["id"].as_str().filter(|id| !id.is_empty())?;
            let created = session["created_at_ms"].as_u64().unwrap_or(0);
            Some(StoredSession {
                key: id.to_owned(),
                path: PathBuf::new(),
                modified: SystemTime::UNIX_EPOCH + Duration::from_millis(created),
            })
        })
        .collect())
}

fn claim(_: &SessionScope, session: &StoredSession) -> Option<String> {
    Some(session.key.clone())
}

#[cfg(all(test, windows))]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use crate::native_supervisor::providers::terminal::Distro;

    #[test]
    fn a_distributions_sessions_are_listed_inside_it() {
        let scope = SessionScope {
            cwd: "/home/me/app".to_owned(),
            command: "/home/me/.local/bin/fx".to_owned(),
            env: Default::default(),
            wsl: true,
            distro: Some(Distro {
                name: "Ubuntu".to_owned(),
                root: PathBuf::new(),
                home: "/home/me".to_owned(),
            }),
        };
        let launch = distro_listing(&scope).unwrap();
        assert!(launch.program.ends_with("wsl.exe"), "{}", launch.program);
        let line = launch.args.join(" ");
        assert!(
            line.contains("Ubuntu") && line.contains("/home/me/app"),
            "{line}"
        );
        assert!(
            line.contains("'/home/me/.local/bin/fx' 'sessions' '--json' '--limit' '100'"),
            "{line}"
        );
    }
}
