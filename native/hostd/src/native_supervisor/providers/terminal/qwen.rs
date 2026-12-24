use super::{
    Composer, LaunchPrompt, NO_DISTRO_BROWSER, SessionIds, TerminalArgv, TerminalLaunchRequest,
    TerminalProvider, TerminalStatus, WslMcp, status::iterm2_progress,
};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Assigned,
    invalid_resume: &[
        "nosessionfoundwithid",
        "failedtoresumesession",
        "invalidsessionidentifier",
        "errorresumingsession",
    ],
    attach: super::qoder::TERMINAL.attach,
    prepare: None,
    executable: None,
    wsl_env: None,
    wsl_defaults: NO_DISTRO_BROWSER,
    wsl_mcp: WslMcp::Relayed,
    status: TerminalStatus {
        osc: Some(iterm2_progress),
        announce_iterm2: true,
        ..TerminalStatus::NONE
    },
    takes_hooks: true,
    user_hooks: None,
    launch_prompt: LaunchPrompt::Argument(&["--prompt-interactive"]),
    composer: Composer::DEFAULT,
};

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    launch.session(request.session, "--session-id", "--resume");
    let model = match request.model() {
        None | Some("qwen3.8-flash") => "Qwen3.8-Flash",
        Some("qwen3.8-max") => "Qwen3.8-Max",
        Some("qwen4-max") => "Qwen4-Max",
        Some(model) => model,
    };
    launch.push(&["--model", model]);
    let permission = if request.plan_mode() {
        "plan"
    } else {
        match request.approval_policy() {
            Some("acceptEdits" | "auto_edit" | "auto-edit") => "accept_edits",
            Some("never" | "yolo" | "bypassPermissions") => "bypass_permissions",
            Some("auto") => "auto",
            Some("dontAsk" | "dont_ask") => "dont_ask",
            _ => "default",
        }
    };
    launch.push(&["--permission-mode", permission]);
    if matches!(request.effort(), Some("none" | "off")) {
        launch.push(&["--thinking", "disabled"]);
    } else {
        launch.flag("--reasoning-effort", request.effort());
    }
    launch
}
