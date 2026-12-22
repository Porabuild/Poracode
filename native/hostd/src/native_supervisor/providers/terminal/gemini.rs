use serde_json::Value;

use super::{
    SessionIds, TerminalArgv, TerminalLaunchRequest, TerminalProvider, TerminalState,
    TerminalStatus, status::IDLE, status::NEEDS_REPLY, status::WORKING, status::iterm2_progress,
};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Assigned,
    invalid_resume: &["errorresumingsession:invalidsessionidentifier"],
    mcp: None,
    executable: None,
    status: TerminalStatus {
        osc: Some(osc_status),
        announce_iterm2: true,
        ..TerminalStatus::NONE
    },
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
