//! How a terminal reports what its CLI is doing: screen patterns the PTY owner
//! evaluates, and the terminal notifications CLIs emit.

use std::time::Duration;

use serde_json::{Value, json};

use poracode_supervisor::{ThreadAttention, ThreadStatus};

/// A regex over one line of stripped output. The higher priority wins.
pub(crate) struct StatusRule {
    pub(crate) id: &'static str,
    pub(crate) status: &'static str,
    pub(crate) attention: &'static str,
    pub(crate) priority: i32,
    pub(crate) pattern: &'static str,
}

/// Text to type once per session when a prompt appears.
pub(crate) struct AutoResponse {
    pub(crate) id: &'static str,
    pub(crate) response: &'static str,
    pub(crate) pattern: &'static str,
}

pub(crate) type TerminalState = (ThreadStatus, ThreadAttention);

/// Reads one terminal notification or title event.
pub(crate) type OscStatusFn = fn(&Value) -> Option<TerminalState>;

/// Reads a chunk of stripped output for a setting the user changed inside the
/// CLI: the thread's next config, or `None` when it stands. `capabilities` are
/// the agent's detected ones.
pub(crate) type ScreenConfigFn =
    fn(screen: &str, capabilities: &Value, config: &Value) -> Option<Value>;

pub(crate) struct TerminalStatus {
    pub(crate) rules: &'static [StatusRule],
    pub(crate) auto_response: Option<AutoResponse>,
    pub(crate) osc: Option<OscStatusFn>,
    pub(crate) screen_config: Option<ScreenConfigFn>,
    /// The CLI only reports progress to a terminal it knows, so it is told it
    /// runs in iTerm2.
    pub(crate) announce_iterm2: bool,
    /// A `working` screen that then prints nothing for this long has ended its
    /// turn. `None` for CLIs that stay quiet while they work.
    pub(crate) working_silence: Option<Duration>,
    /// The readings that still count once the CLI reports through hooks. Hooks
    /// that tell the whole turn leave nothing to read, so most heed none.
    pub(crate) heeded_when_hooked: fn(ThreadStatus) -> bool,
}

impl TerminalStatus {
    /// For CLIs that report nothing the host can read.
    pub(crate) const NONE: Self = Self {
        rules: &[],
        auto_response: None,
        osc: None,
        screen_config: None,
        announce_iterm2: false,
        working_silence: Some(Duration::from_secs(2)),
        heeded_when_hooked: |_| false,
    };

    pub(crate) fn rule_specs(&self) -> Option<Vec<Value>> {
        let specs: Vec<_> = self
            .rules
            .iter()
            .map(|rule| {
                json!({"id":rule.id, "status":rule.status, "attention":rule.attention,
                    "priority":rule.priority, "condition":"always", "kind":"regex",
                    "pattern":rule.pattern})
            })
            .collect();
        (!specs.is_empty()).then_some(specs)
    }

    pub(crate) fn auto_response_specs(&self) -> Option<Vec<Value>> {
        self.auto_response.as_ref().map(|rule| {
            vec![json!({"id":rule.id, "response":rule.response, "priority":0,
                "condition":"always", "kind":"regex", "pattern":rule.pattern})]
        })
    }
}

pub(super) const fn working(id: &'static str, priority: i32, pattern: &'static str) -> StatusRule {
    rule(id, "working", "working", priority, pattern)
}

pub(super) const fn idle(id: &'static str, priority: i32, pattern: &'static str) -> StatusRule {
    rule(id, "idle", "none", priority, pattern)
}

pub(super) const fn approval(id: &'static str, priority: i32, pattern: &'static str) -> StatusRule {
    rule(id, "needs_approval", "needs_approval", priority, pattern)
}

pub(super) const fn reply(id: &'static str, priority: i32, pattern: &'static str) -> StatusRule {
    rule(id, "needs_reply", "needs_reply", priority, pattern)
}

pub(super) const fn rule(
    id: &'static str,
    status: &'static str,
    attention: &'static str,
    priority: i32,
    pattern: &'static str,
) -> StatusRule {
    StatusRule {
        id,
        status,
        attention,
        priority,
        pattern,
    }
}

pub(super) const WORKING: TerminalState = (ThreadStatus::Working, ThreadAttention::Working);
pub(super) const IDLE: TerminalState = (ThreadStatus::Idle, ThreadAttention::None);
pub(super) const NEEDS_REPLY: TerminalState =
    (ThreadStatus::NeedsReply, ThreadAttention::NeedsReply);
pub(super) const NEEDS_APPROVAL: TerminalState =
    (ThreadStatus::NeedsApproval, ThreadAttention::NeedsApproval);

/// iTerm2 progress, `OSC 9;4;<state>`.
pub(super) fn iterm2_progress(event: &Value) -> Option<TerminalState> {
    if event["kind"] != "notification" || event["code"] != 9 {
        return None;
    }
    let state = event["body"].as_str()?.strip_prefix("4;")?;
    match state.split(';').next()? {
        "0" => Some(IDLE),
        "1" | "3" => Some(WORKING),
        _ => None,
    }
}

/// Program status, `OSC 7501`: the CLI says what it is doing.
pub(super) fn program_status(event: &Value) -> Option<TerminalState> {
    if event["kind"] != "program-status" {
        return None;
    }
    match event["state"].as_str()? {
        "working" => Some(WORKING),
        "blocked" if event["reason"] == "permission" => Some(NEEDS_APPROVAL),
        "blocked" => Some(NEEDS_REPLY),
        // A failed turn leaves the CLI waiting for input.
        "idle" | "done" | "error" => Some(IDLE),
        // Sent on exit, which the process reports itself.
        _ => None,
    }
}

/// A title that starts with a braille spinner frame.
pub(super) fn spinner_title(event: &Value) -> Option<TerminalState> {
    let spinning = event["kind"] == "title"
        && event["text"]
            .as_str()?
            .starts_with(|c| ('\u{2800}'..='\u{28ff}').contains(&c));
    spinning.then_some(WORKING)
}

pub(super) fn progress_or_spinner(event: &Value) -> Option<TerminalState> {
    iterm2_progress(event).or_else(|| spinner_title(event))
}
