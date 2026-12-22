use super::{TerminalArgv, TerminalLaunchRequest, TerminalProvider};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider { argv };

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    launch.push(&["--trust", "--skip-onboarding"]);
    launch.flag("--model", request.model());
    launch.flag("--effort", request.effort());
    // `--yolo` only unlocks bypass in the TUI when a start mode is pinned, and
    // selects it as the start mode when none is.
    let mode = match request.approval_policy() {
        _ if request.plan_mode() => Some("plan"),
        Some("never" | "yolo" | "bypass") => None,
        Some("auto_edit" | "auto-accept") => Some("auto-accept"),
        Some("dont-ask") => Some("dont-ask"),
        _ => Some("default"),
    };
    launch.flag("--permission-mode", mode);
    launch.push(&["--yolo"]);
    launch
}
