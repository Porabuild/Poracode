use poracode_supervisor::ThreadStatus;
use serde_json::{Value, json};

use super::{
    Composer, LaunchPrompt, NO_DISTRO_BROWSER, SessionIds, TerminalArgv, TerminalAttach,
    TerminalLaunchRequest, TerminalProvider, TerminalState, TerminalStatus, WslMcp,
    attach::TerminalAttachment, attach::gemini_servers, status::IDLE, status::NEEDS_REPLY,
    status::WORKING, status::iterm2_progress,
};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Assigned,
    invalid_resume: &["errorresumingsession:invalidsessionidentifier"],
    attach: Some(attach),
    prepare: None,
    executable: None,
    wsl_env: None,
    wsl_defaults: NO_DISTRO_BROWSER,
    wsl_mcp: WslMcp::Relayed,
    status: TerminalStatus {
        osc: Some(osc_status),
        announce_iterm2: true,
        // Its hooks do not say that an approval or a question is waiting.
        heeded_when_hooked: |status| {
            matches!(
                status,
                ThreadStatus::NeedsReply | ThreadStatus::NeedsApproval
            )
        },
        ..TerminalStatus::NONE
    },
    takes_hooks: true,
    user_hooks: None,
    launch_prompt: LaunchPrompt::Argument(&["--prompt-interactive"]),
    composer: Composer::DEFAULT,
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

/// Gemini's title names its state; its spinner is not the only busy marker.
fn osc_status(event: &Value) -> Option<TerminalState> {
    if event["kind"] != "title" {
        return iterm2_progress(event);
    }
    let title = event["text"].as_str()?.to_ascii_lowercase();
    if title.contains('✋') && title.contains("action required") {
        Some(NEEDS_REPLY)
    } else if (title.contains('✦') || title.contains('⚙')) && title.contains("working") {
        Some(WORKING)
    } else if title.contains('◇') && title.contains("ready") {
        Some(IDLE)
    } else {
        None
    }
}

const HOOK_EVENTS: [&str; 4] = ["SessionStart", "BeforeAgent", "AfterAgent", "Notification"];

/// Gemini takes hooks and servers only from a settings file, so both go into
/// a private system-settings file named by the environment.
fn attach(mut launch: TerminalAttach<'_>) -> Result<TerminalAttachment, String> {
    let mut settings = serde_json::Map::new();
    if let Some(hooks) = launch.hooks {
        let events: serde_json::Map<_, _> = HOOK_EVENTS
            .iter()
            .map(|event| {
                let hook = json!({"name":format!("poracode-status-{event}"), "type":"command",
                    "command":hooks.run(event), "timeout":5000});
                ((*event).to_owned(), json!([{ "hooks": [hook] }]))
            })
            .collect();
        settings.insert("hooksConfig".to_owned(), json!({ "notifications": false }));
        settings.insert("hooks".to_owned(), Value::Object(events));
    }
    let servers = gemini_servers(launch.servers()?);
    if !servers.is_empty() {
        settings.insert("mcpServers".to_owned(), Value::Object(servers));
    }
    if settings.is_empty() {
        return Ok(Default::default());
    }
    let path = launch.stage(&Value::Object(settings).to_string())?;
    let env = [("GEMINI_CLI_SYSTEM_SETTINGS_PATH".to_owned(), path)].into();
    Ok((Vec::new(), env))
}
