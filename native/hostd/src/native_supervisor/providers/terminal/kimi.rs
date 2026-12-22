use super::session::{entries_at_depth, name, read_text_prefix};
use super::{
    SessionIds, SessionScope, SessionStore, StoredSession, TerminalArgv, TerminalLaunchRequest,
    TerminalProvider, TerminalSession,
};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Stored(SessionStore { list, claim }),
    invalid_resume: &[],
    mcp: None,
    executable: None,
};

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    if let TerminalSession::Resume(id) = request.session {
        launch.push(&["--session", id]);
    }
    launch.flag("-m", request.model());
    // `--plan` and the auto-approve flags are mutually exclusive.
    if request.plan_mode() {
        launch.push(&["--plan"]);
    } else {
        match request.approval_policy() {
            Some("never" | "yolo") => launch.push(&["--yolo"]),
            Some("bypassPermissions" | "auto") => launch.push(&["--auto"]),
            _ => {}
        }
    }
    launch
}

/// Sessions live in `sessions/<opaque project key>/<id>/`.
fn list(scope: &SessionScope) -> Result<Vec<StoredSession>, String> {
    let Some(home) = scope.dir("KIMI_CODE_HOME", ".kimi-code") else {
        return Ok(Vec::new());
    };
    let mut sessions = entries_at_depth(&home.join("sessions"), 2)?;
    sessions.retain(|entry| entry.path.is_dir());
    Ok(sessions)
}

/// `state.json` names the project under one of several keys, when at all.
fn claim(scope: &SessionScope, session: &StoredSession) -> Option<String> {
    let state: Option<serde_json::Value> =
        read_text_prefix(&session.path.join("state.json"), 256_000)
            .and_then(|state| serde_json::from_str(&state).ok());
    let cwd = state.as_ref().and_then(|state| {
        [
            "cwd",
            "workDir",
            "workingDir",
            "workingDirectory",
            "directory",
            "projectRoot",
            "root",
            "path",
        ]
        .iter()
        .find_map(|key| state[*key].as_str().filter(|cwd| !cwd.trim().is_empty()))
    });
    cwd.is_none_or(|cwd| scope.is_cwd(cwd))
        .then(|| name(&session.path).to_owned())
}
