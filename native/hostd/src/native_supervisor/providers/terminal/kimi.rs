use super::super::kimi_trust::{trust_distro_folder, trust_folder};
use super::session::{entries_at_depth, name, read_text_prefix};
use super::{
    Composer, LaunchPrompt, NO_DISTRO_BROWSER, SessionIds, SessionScope, SessionStore,
    StoredSession, TerminalArgv, TerminalLaunchRequest, TerminalProvider, TerminalSession,
    TerminalStatus, WslMcp, status::StatusRule, status::approval, status::idle, status::reply,
    status::rule, status::working,
};
use regex::Regex;
use std::sync::LazyLock;

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Stored(SessionStore { list, claim }),
    invalid_resume: &[],
    attach: None,
    prepare: None,
    executable: None,
    wsl_env: None,
    wsl_defaults: NO_DISTRO_BROWSER,
    wsl_mcp: WslMcp::None,
    status: TerminalStatus {
        rules: STATUS,
        ..TerminalStatus::NONE
    },
    takes_hooks: false,
    user_hooks: None,
    launch_prompt: LaunchPrompt::Typed,
    composer: Composer {
        ready: Some(ready),
        dialog: Some(dialog),
        pause_ms: 200,
        ..Composer::DEFAULT
    },
};

fn ready(output: &str) -> bool {
    static READY: LazyLock<Option<Regex>> =
        LazyLock::new(|| Regex::new(r"(?i)kimi|\?\s+for shortcuts|/\s+for commands").ok());
    READY.as_ref().is_some_and(|re| re.is_match(output))
}

/// The folder-trust and expired-cache dialogs.
fn dialog(output: &str) -> bool {
    static DIALOG: LazyLock<Option<Regex>> = LazyLock::new(|| {
        Regex::new(
            r"(?i)Trust this (?:folder|project)\?|Cache expired|This session has been idle for",
        )
        .ok()
    });
    DIALOG.as_ref().is_some_and(|re| re.is_match(output))
}

/// Written while the launch is built, before the CLI can ask.
fn trust_project(request: &TerminalLaunchRequest<'_>) {
    if request.scope.wsl {
        if let Some(distro) = &request.scope.distro {
            let home = request.scope.var("KIMI_CODE_HOME");
            trust_distro_folder(&distro.name, &request.scope.cwd, home);
        }
    } else if let Some(home) = request.scope.dir("KIMI_CODE_HOME", ".kimi-code") {
        trust_folder(&home, &request.scope.cwd);
    }
}

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    trust_project(request);
    let mut launch = TerminalArgv::default();
    if let TerminalSession::Resume(id) = request.session {
        launch.push(&["--session", id]);
    }
    launch.flag("-m", request.model());
    // `--plan` and the auto-approve flags are mutually exclusive.
    if request.plan_mode() {
        launch.push(&["--plan"]);
    } else {
        match request.approval_policy() {
            Some("never" | "yolo") => launch.push(&["--yolo"]),
            Some("bypassPermissions" | "auto") => launch.push(&["--auto"]),
            _ => {}
        }
    }
    launch
}

/// Sessions live in `sessions/<opaque project key>/<id>/`.
fn list(scope: &SessionScope) -> Result<Vec<StoredSession>, String> {
    let Some(home) = scope.dir("KIMI_CODE_HOME", ".kimi-code") else {
        return Ok(Vec::new());
    };
    let mut sessions = entries_at_depth(&home.join("sessions"), 2)?;
    sessions.retain(|entry| entry.path.is_dir());
    Ok(sessions)
}

/// `state.json` names the project under one of several keys, when at all.
fn claim(scope: &SessionScope, session: &StoredSession) -> Option<String> {
    let state: Option<serde_json::Value> =
        read_text_prefix(&session.path.join("state.json"), 256_000)
            .and_then(|state| serde_json::from_str(&state).ok());
    let cwd = state.as_ref().and_then(|state| {
        [
            "cwd",
            "workDir",
            "workingDir",
            "workingDirectory",
            "directory",
            "projectRoot",
            "root",
            "path",
        ]
        .iter()
        .find_map(|key| state[*key].as_str().filter(|cwd| !cwd.trim().is_empty()))
    });
    cwd.is_none_or(|cwd| scope.is_cwd(cwd))
        .then(|| name(&session.path).to_owned())
}

const STATUS: &[StatusRule] = &[
    reply(
        "kimi-needs-reply-select",
        40,
        "(?i)Enter to select|Choose an option",
    ),
    rule(
        "kimi-needs-reply-trust",
        "needs_reply",
        "needs_approval",
        40,
        r"(?i)Trust this folder\?",
    ),
    reply(
        "kimi-needs-reply-cache",
        40,
        "(?i)Cache expired|This session has been idle for",
    ),
    approval(
        "kimi-needs-approval",
        40,
        r"(?i)\[y/n\]|\(y/N\)|Allow\s+.*\?|Do you want to proceed|Continue\?|Approve\??",
    ),
    working(
        "kimi-working-interrupt",
        30,
        r"(?i)\besc to interrupt\b|\besc to cancel\b",
    ),
    working(
        "kimi-working-ellipsis",
        30,
        r"(?i)\b(?:thinking|working)\.{3}",
    ),
    idle(
        "kimi-idle-shortcuts",
        10,
        r"(?i)\?\s+for shortcuts|/\s+for commands",
    ),
    idle(
        "kimi-idle-context",
        10,
        r"(?i)\bcontext:\s*\d+(?:\.\d+)?%\s*\(",
    ),
];
