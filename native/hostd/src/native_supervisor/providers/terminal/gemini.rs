use super::{SessionIds, TerminalArgv, TerminalLaunchRequest, TerminalProvider};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Assigned,
    invalid_resume: &["errorresumingsession:invalidsessionidentifier"],
    mcp: None,
    executable: None,
};

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    launch.push(&["--skip-trust"]);
    launch.session(request.session, "--session-id", "--resume");
    launch.flag("--model", request.model());
    let mode = if request.plan_mode() {
        Some("--approval-mode=plan")
    } else {
        match request.approval_policy() {
            Some("never" | "yolo") => Some("--approval-mode=yolo"),
            Some("auto_edit") => Some("--approval-mode=auto_edit"),
            _ => None,
        }
    };
    if let Some(mode) = mode {
        launch.push(&[mode]);
    }
    launch
}
