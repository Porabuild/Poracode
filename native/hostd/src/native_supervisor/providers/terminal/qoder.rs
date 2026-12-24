use super::{
    Composer, LaunchPrompt, NO_DISTRO_BROWSER, SessionIds, TerminalArgv, TerminalAttach,
    TerminalLaunchRequest, TerminalProvider, TerminalStatus, WslMcp, attach::TerminalAttachment,
};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Assigned,
    invalid_resume: &["invalidsessionidentifier", "errorresumingsession"],
    attach: Some(attach),
    prepare: None,
    executable: None,
    wsl_env: None,
    wsl_defaults: NO_DISTRO_BROWSER,
    wsl_mcp: WslMcp::Relayed,
    status: TerminalStatus::NONE,
    takes_hooks: true,
    user_hooks: None,
    launch_prompt: LaunchPrompt::Argument(&["--prompt-interactive"]),
    composer: Composer::DEFAULT,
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

const HOOK_EVENTS: [&str; 9] = [
    "SessionStart",
    "UserPromptSubmit",
    "PermissionRequest",
    "PostToolUse",
    "PostToolUseFailure",
    "ElicitationResult",
    "Notification",
    "Stop",
    "StopFailure",
];

fn attach(mut launch: TerminalAttach<'_>) -> Result<TerminalAttachment, String> {
    let mut args = Vec::new();
    if let Some(hooks) = launch.hooks {
        let events: serde_json::Map<_, _> = HOOK_EVENTS
            .iter()
            .map(|event| {
                let entry = serde_json::json!(
                    [{"hooks":[{"type":"command", "command":hooks.run(event)}]}]
                );
                ((*event).to_owned(), entry)
            })
            .collect();
        let path = launch.stage(&serde_json::json!({ "hooks": events }).to_string())?;
        args.extend(["--settings".to_owned(), path]);
    }
    let mut servers = serde_json::Map::new();
    for server in launch.servers()? {
        let mut entry = serde_json::to_value(&server.transport).map_err(|e| e.to_string())?;
        entry["timeout"] = server.timeout_ms.into();
        servers.insert(server.name, entry);
    }
    if !servers.is_empty() {
        let path = launch.stage(&serde_json::json!({ "mcpServers": servers }).to_string())?;
        args.extend(["--mcp-config".to_owned(), path]);
    }
    Ok((args, Default::default()))
}
