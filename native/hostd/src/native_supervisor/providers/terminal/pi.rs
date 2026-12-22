use super::{TerminalArgv, TerminalLaunchRequest, TerminalProvider};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider { argv };

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    launch.push(&["--approve"]);
    launch.flag("--model", request.model());
    let thinking = request.effort().filter(|effort| {
        ["off", "minimal", "low", "medium", "high", "xhigh", "max"].contains(effort)
    });
    launch.flag("--thinking", thinking);
    launch
}
