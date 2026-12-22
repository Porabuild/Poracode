use serde_json::Value;

use super::{
    SessionIds, TerminalArgv, TerminalLaunchRequest, TerminalProvider, TerminalSession,
    TerminalState, TerminalStatus, status::NEEDS_APPROVAL, status::StatusRule, status::approval,
    status::idle, status::iterm2_progress, status::spinner_title, status::working,
};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::External,
    invalid_resume: &[],
    attach: None,
    executable: None,
    status: TerminalStatus {
        rules: STATUS,
        osc: Some(osc_status),
        ..TerminalStatus::NONE
    },
    takes_hooks: false,
};

/// The TUI takes no model, agent or permission flags.
fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    if let TerminalSession::Resume(id) = request.session {
        launch.push(&["--session", id]);
    }
    launch
}

const STATUS: &[StatusRule] = &[
    approval(
        "opencode-needs-approval",
        40,
        r"(?i)\[y/n\]|\(y/N\)|\(Y/n\)|Allow\s+.*\?|Approve\s+.*\?",
    ),
    working(
        "opencode-working",
        30,
        r"(?i)esc\s*(?:to\s+)?(?:interrupt|cancel|stop)",
    ),
    idle(
        "opencode-idle-completion",
        20,
        r"·\s*\d+(?:\.\d+)?(?:ms|s|m)\s*·\s*\d+(?:\.\d+)?\s*tok/s",
    ),
    idle(
        "opencode-idle-keybinds",
        10,
        r"(?i)\btab\s*agents|\bctrl\+p\s*commands",
    ),
    idle(
        "opencode-idle-placeholder",
        5,
        "(?i)Type a message|Type your message|Send a message",
    ),
];

fn osc_status(event: &Value) -> Option<TerminalState> {
    if event["kind"] != "notification" {
        return spinner_title(event);
    }
    iterm2_progress(event).or_else(|| {
        let text = format!("{} {}", event["title"], event["body"]).to_lowercase();
        (text.contains("approval") || text.contains("permission")).then_some(NEEDS_APPROVAL)
    })
}
