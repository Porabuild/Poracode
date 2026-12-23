use super::{
    Composer, LaunchPrompt, Paste, SessionIds, SessionScope, SessionStore, StoredSession,
    TerminalArgv, TerminalLaunchRequest, TerminalProvider, TerminalSession, TerminalStatus,
    status::program_status,
};
use crate::native_supervisor::{binary_exec::resolve_binary, detection::binary};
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
    status: TerminalStatus {
        osc: Some(program_status),
        working_silence: None,
        ..TerminalStatus::NONE
    },
    takes_hooks: false,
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
    let permission = match request.approval_policy() {
        None | Some("bypassPermissions" | "yolo" | "never" | "dontAsk" | "full-access") => {
            "full-access"
        }
        Some("ask") => "ask",
        Some(_) => "auto",
    };
    launch.set_env("FX_PERMISSION_MODE", permission);
    // fx reads `--resume` only as the last arguments.
    if let TerminalSession::Resume(id) = request.session {
        launch.trailing = vec!["--resume".to_owned(), id.to_owned()];
    }
    launch
}

/// fx lists the project's sessions itself.
fn list(scope: &SessionScope) -> Result<Vec<StoredSession>, String> {
    if scope.wsl {
        return Err("fx sessions inside WSL cannot be listed yet".to_owned());
    }
    let command = resolve_binary(&scope.command).unwrap_or_else(|| PathBuf::from(&scope.command));
    let output = binary::run_command_with_timeout(
        &command,
        &["sessions", "--json", "--limit", "100"],
        &scope.env,
        Some(Path::new(&scope.cwd)),
        Duration::from_secs(5),
    );
    let listing: Value = serde_json::from_str(&output.stdout).unwrap_or_default();
    let Some(sessions) = listing["sessions"]
        .as_array()
        .filter(|_| output.ok && listing["kind"] == "sessions")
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
