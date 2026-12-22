use super::{SessionIds, TerminalArgv, TerminalLaunchRequest, TerminalProvider};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Assigned,
    invalid_resume: &["invalidsessionidentifier", "errorresumingsession"],
};

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    launch.session(request.session, "--session-id", "--resume");
    launch.push(&["--model", request.model().unwrap_or("auto")]);
    // The aliases cover configs carried over from another provider's thread.
    let permission = if request.plan_mode() {
        "plan"
    } else {
        match request.approval_policy() {
            Some("acceptEdits" | "auto_edit" | "auto-edit") => "accept_edits",
            Some("bypassPermissions" | "never" | "yolo") => "bypass_permissions",
            Some("auto") => "auto",
            Some("dont_ask") => "dont_ask",
            _ => "default",
        }
    };
    launch.push(&["--permission-mode", permission]);
    launch.flag("--reasoning-effort", request.effort());
    launch
}
