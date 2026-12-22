use super::{SessionIds, TerminalArgv, TerminalLaunchRequest, TerminalProvider, TerminalSession};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::External,
    invalid_resume: &[],
    mcp: None,
    executable: None,
};

/// The TUI takes no model, agent or permission flags.
fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    if let TerminalSession::Resume(id) = request.session {
        launch.push(&["--session", id]);
    }
    launch
}
