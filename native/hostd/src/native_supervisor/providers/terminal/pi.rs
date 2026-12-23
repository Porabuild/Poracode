use super::session::{entries_at_depth, name, read_text_prefix};
use super::{
    Composer, LaunchPrompt, SessionIds, SessionScope, SessionStore, StoredSession, TerminalArgv,
    TerminalAttach, TerminalLaunchRequest, TerminalProvider, TerminalSession, TerminalStatus,
    WslMcp, attach::TerminalAttachment, status::StatusRule, status::idle, status::working,
};
use crate::native_supervisor::pi_mcp::pi_mcp_launch;

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Stored(SessionStore { list, claim }),
    invalid_resume: &[],
    attach: Some(attach),
    prepare: None,
    executable: None,
    wsl_env: None,
    wsl_defaults: &[],
    wsl_mcp: WslMcp::Relayed,
    status: TerminalStatus {
        rules: STATUS,
        ..TerminalStatus::NONE
    },
    takes_hooks: false,
    user_hooks: None,
    launch_prompt: LaunchPrompt::Argument(&[]),
    composer: Composer {
        pause_ms: 150,
        ..Composer::DEFAULT
    },
};

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    launch.push(&["--approve"]);
    if let TerminalSession::Resume(id) = request.session {
        launch.push(&["--session", id]);
    }
    launch.flag("--model", request.model());
    let thinking = request.effort().filter(|effort| {
        ["off", "minimal", "low", "medium", "high", "xhigh", "max"].contains(effort)
    });
    launch.flag("--thinking", thinking);
    launch
}

/// Transcripts live in `sessions/<cwd slug>/*.jsonl`.
fn list(scope: &SessionScope) -> Result<Vec<StoredSession>, String> {
    let root = match scope.path_var("PI_CODING_AGENT_SESSION_DIR") {
        Some(sessions) => Some(sessions),
        None => scope
            .dir("PI_CODING_AGENT_DIR", ".pi/agent")
            .map(|agent| agent.join("sessions")),
    };
    let Some(root) = root else {
        return Ok(Vec::new());
    };
    let mut transcripts = entries_at_depth(&root, 2)?;
    transcripts.retain(|entry| name(&entry.path).ends_with(".jsonl"));
    Ok(transcripts)
}

/// The first line carries the id and the project.
fn claim(scope: &SessionScope, session: &StoredSession) -> Option<String> {
    let head = read_text_prefix(&session.path, 16_384)?;
    let header: serde_json::Value = serde_json::from_str(head.lines().next()?).ok()?;
    let ours =
        header["type"] == "session" && header["cwd"].as_str().is_some_and(|cwd| scope.is_cwd(cwd));
    header["id"].as_str().filter(|_| ours).map(str::to_owned)
}

fn attach(launch: TerminalAttach<'_>) -> Result<TerminalAttachment, String> {
    pi_mcp_launch(launch.builtins, launch.users, launch.files)
}

const STATUS: &[StatusRule] = &[
    idle("pi-aborted", 40, r"(?i)\b(?:aborted|cancelled)\b"),
    idle("pi-error", 30, r"(?i)\b(?:error|failed)\b"),
    // Above `pi-error`: tool output says "failed" while the footer still
    // offers to abort.
    working(
        "pi-working",
        35,
        r"(?i)esc\s+to\s+(?:abort|cancel)|ctrl-c\s+to\s+(?:abort|cancel)",
    ),
    idle(
        "pi-idle-metrics",
        10,
        r"(?i)\b(?:tokens?|cost)\b[^\n]*(?:/|\||\$)",
    ),
];
