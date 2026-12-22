use super::{TerminalArgv, TerminalLaunchRequest, TerminalProvider};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider { argv };

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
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
