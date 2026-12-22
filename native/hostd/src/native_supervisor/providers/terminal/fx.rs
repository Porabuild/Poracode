use super::{
    SessionIds, TerminalArgv, TerminalLaunchRequest, TerminalProvider, TerminalSession,
    TerminalStatus,
};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::External,
    invalid_resume: &["savedsessionnotfound"],
    attach: None,
    executable: None,
    status: TerminalStatus::NONE,
    takes_hooks: false,
};

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    launch.flag("--model", request.model());
    launch.flag("--effort", request.effort());
    match request.config["fast"].as_bool() {
        Some(true) => launch.push(&["--fast"]),
        Some(false) => launch.push(&["--no-fast"]),
        None => {}
    }
    // fx has no launch flag for the permission mode.
    let permission = match request.approval_policy() {
        None | Some("bypassPermissions" | "yolo" | "never" | "dontAsk" | "full-access") => {
            "full-access"
        }
        Some("ask") => "ask",
        Some(_) => "auto",
    };
    launch.set_env("FX_PERMISSION_MODE", permission);
    // fx reads `--resume` only as the last arguments.
    if let TerminalSession::Resume(id) = request.session {
        launch.trailing = vec!["--resume".to_owned(), id.to_owned()];
    }
    launch
}
