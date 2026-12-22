use super::{SessionIds, TerminalArgv, TerminalLaunchRequest, TerminalProvider};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Assigned,
    invalid_resume: &["nosessionfoundwithid", "failedtoresumesession"],
};

const DEFAULT_MODEL: &str = "qwen3.8-max";

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    launch.session(request.session, "--session-id", "--resume");
    launch.push(&["--model", request.model().unwrap_or(DEFAULT_MODEL)]);
    let approval = if request.plan_mode() {
        "plan"
    } else {
        match request.approval_policy() {
            None | Some("never" | "yolo" | "bypassPermissions") => "yolo",
            Some("auto_edit" | "auto-edit") => "auto-edit",
            Some("default") => "default",
            Some(_) => "auto",
        }
    };
    launch.push(&["--approval-mode", approval]);
    launch
}
