use super::{
    Composer, LaunchPrompt, Paste, SessionIds, TerminalArgv, TerminalLaunchRequest,
    TerminalProvider, TerminalSession, TerminalStatus,
};
use regex::Regex;
use std::sync::LazyLock;

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::External,
    invalid_resume: &["savedsessionnotfound"],
    attach: None,
    prepare: None,
    executable: None,
    wsl_env: None,
    status: TerminalStatus {
        working_silence: None,
        ..TerminalStatus::NONE
    },
    takes_hooks: false,
    launch_prompt: LaunchPrompt::Typed,
    composer: Composer {
        ready: Some(ready),
        paste: Paste::Multiline,
        pause_ms: 60,
        ..Composer::DEFAULT
    },
};

fn ready(output: &str) -> bool {
    static READY: LazyLock<Option<Regex>> = LazyLock::new(|| {
        Regex::new(r"(?i)Run /help for commands|session resumed:|\b(?:ask|auto|full access) · \S")
            .ok()
    });
    READY.as_ref().is_some_and(|re| re.is_match(output))
}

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
