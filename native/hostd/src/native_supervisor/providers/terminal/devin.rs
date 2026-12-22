use super::{
    SessionIds, SessionScope, SessionStore, StoredSession, TerminalArgv, TerminalLaunchRequest,
    TerminalProvider, TerminalSession,
};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Stored(SessionStore { list, claim }),
    invalid_resume: &["nosessionfoundmatching"],
    mcp: None,
    executable: None,
};

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    // `plan` is not a permission mode: `/plan` is typed after startup.
    let permission = if request.plan_mode() {
        "normal"
    } else {
        match request.approval_policy() {
            None | Some("bypassPermissions" | "bypass") => "bypass",
            Some(policy @ ("normal" | "accept-edits")) => policy,
            Some(_) => "smart",
        }
    };
    launch.push(&["--respect-workspace-trust", "false"]);
    launch.push(&["--permission-mode", permission]);
    // The cloud CLI picks its own default model.
    launch.flag(
        "--model",
        request
            .model()
            .filter(|model| *model != "devin-cloud-native-default"),
    );
    if let TerminalSession::Resume(id) = request.session {
        launch.trailing = vec!["--resume".to_owned(), id.to_owned()];
    }
    launch
}

fn list(scope: &SessionScope) -> Result<Vec<StoredSession>, String> {
    let data = if cfg!(windows) {
        scope.dir("APPDATA", "AppData/Roaming")
    } else {
        scope.dir("XDG_DATA_HOME", ".local/share")
    };
    let Some(path) = data.map(|data| data.join("devin/cli/sessions.db")) else {
        return Ok(Vec::new());
    };
    if !path.exists() {
        return Ok(Vec::new());
    }
    // Only identifiers are read, never the conversations.
    let query = || -> rusqlite::Result<Vec<String>> {
        rusqlite::Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?
            .prepare("SELECT id FROM sessions WHERE working_directory = ?1")?
            .query_map([&scope.cwd], |row| row.get(0))?
            .collect()
    };
    let ids = query().map_err(|error| format!("{}: {error}", path.display()))?;
    Ok(ids
        .into_iter()
        .map(|id| StoredSession {
            key: id,
            path: path.clone(),
            modified: std::time::SystemTime::now(),
        })
        .collect())
}

fn claim(_scope: &SessionScope, session: &StoredSession) -> Option<String> {
    Some(session.key.clone())
}
