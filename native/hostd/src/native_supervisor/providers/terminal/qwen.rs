use serde_json::json;

use super::{
    Composer, LaunchPrompt, SessionIds, TerminalArgv, TerminalAttach, TerminalLaunchRequest,
    TerminalProvider, TerminalStatus, attach::TerminalAttachment, attach::gemini_servers,
    status::iterm2_progress,
};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Assigned,
    invalid_resume: &["nosessionfoundwithid", "failedtoresumesession"],
    attach: Some(attach),
    prepare: None,
    executable: None,
    wsl_env: None,
    status: TerminalStatus {
        osc: Some(iterm2_progress),
        announce_iterm2: true,
        ..TerminalStatus::NONE
    },
    takes_hooks: false,
    launch_prompt: LaunchPrompt::Argument(&["--prompt-interactive"]),
    composer: Composer::DEFAULT,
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

/// Qwen reads the Gemini server shape.
fn attach(mut launch: TerminalAttach<'_>) -> Result<TerminalAttachment, String> {
    let servers = gemini_servers(launch.servers()?);
    if servers.is_empty() {
        return Ok(Default::default());
    }
    let path = launch.stage(&json!({ "mcpServers": servers }).to_string())?;
    Ok((vec!["--mcp-config".to_owned(), path], Default::default()))
}
