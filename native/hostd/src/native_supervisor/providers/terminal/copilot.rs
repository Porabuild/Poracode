use super::{SessionIds, TerminalArgv, TerminalLaunchRequest, TerminalProvider, TerminalSession};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Assigned,
    invalid_resume: &["failedtoresumesession:", "sessionnotfound:"],
};

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    launch.push(&["--allow-all-paths"]);
    // One flag both names a new session and resumes a stored one.
    if let TerminalSession::Assigned(id) | TerminalSession::Resume(id) = request.session {
        launch.push(&[&format!("--session-id={id}")]);
    }
    // Saved models scraped from the status line can carry overlay glyphs.
    launch.flag(
        "--model",
        request.model().filter(|model| is_model_name(model)),
    );
    launch.flag("--effort", request.effort());
    if request.plan_mode() {
        launch.push(&["--plan"]);
    }
    if request.approval_policy() == Some("never") {
        launch.push(&["--yolo"]);
    }
    launch
}

fn is_model_name(model: &str) -> bool {
    let model = model.trim();
    model.len() <= 80
        && model.chars().any(|c| c.is_ascii_alphanumeric())
        && !model.chars().any(|c| {
            // Box drawing, geometric shapes, symbols and dingbats.
            c.is_control()
                || ('\u{2500}'..='\u{25ff}').contains(&c)
                || ('\u{2600}'..='\u{27bf}').contains(&c)
        })
}
