use std::collections::BTreeMap;

use serde_json::{Value, json};

use super::attach::env_references;
use super::{
    Composer, LaunchPrompt, NO_DISTRO_BROWSER, SessionIds, TerminalArgv, TerminalAttach,
    TerminalLaunchRequest, TerminalProvider, TerminalSession, TerminalState, TerminalStatus,
    WslMcp, attach::TerminalAttachment, status::IDLE, status::StatusRule, status::WORKING,
    status::approval, status::idle, status::iterm2_progress, status::reply, status::working,
};
use crate::native_supervisor::hook_plugins::{HookFile, UserHooks};
use crate::native_supervisor::user_mcp::UserMcpTransport;

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Assigned,
    invalid_resume: &["failedtoresumesession:", "sessionnotfound:"],
    attach: Some(attach),
    prepare: None,
    executable: None,
    wsl_env: None,
    wsl_defaults: NO_DISTRO_BROWSER,
    wsl_mcp: WslMcp::Relayed,
    status: TerminalStatus {
        rules: STATUS,
        osc: Some(osc_status),
        announce_iterm2: true,
        // No Copilot hook ends a turn, so the terminal has to.
        heeded_when_hooked: |_| true,
        ..TerminalStatus::NONE
    },
    takes_hooks: false,
    user_hooks: Some(&USER_HOOKS),
    launch_prompt: LaunchPrompt::Argument(&["-i"]),
    composer: Composer::DEFAULT,
};

/// Copilot loads every file under the hooks folder of its config directory.
pub(super) const USER_HOOKS: UserHooks = UserHooks {
    file: HookFile {
        path: |home, variable| {
            variable("COPILOT_HOME")
                .filter(|path| !path.trim().is_empty())
                .map_or_else(|| home.join(".copilot"), std::path::PathBuf::from)
                .join("hooks")
                .join("poracode-status.json")
        },
        legacy_file: Some("lightcode-status.json"),
        required: &[("version", 1)],
        own_file: true,
        keep_empty_hooks: false,
    },
    events: &[
        "sessionStart",
        "sessionEnd",
        "userPromptSubmitted",
        "preToolUse",
        "postToolUse",
        "errorOccurred",
    ],
    entry: |lines, event| {
        let mut entry = json!({
            "type": "command",
            "timeoutSec": 5,
            "bash": format!("{} {event}", lines.bash),
        });
        if let Some(powershell) = &lines.powershell {
            entry["powershell"] = json!(format!("{powershell} {event}"));
        }
        entry
    },
};

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    launch.push(&["--allow-all-paths"]);
    // One flag both names a new session and resumes a stored one.
    if let TerminalSession::Assigned(id) | TerminalSession::Resume(id) = request.session {
        launch.push(&[&format!("--session-id={id}")]);
    }
    // Saved models scraped from the status line can carry overlay glyphs.
    launch.flag(
        "--model",
        request.model().filter(|model| is_model_name(model)),
    );
    launch.flag("--effort", request.effort());
    if request.plan_mode() {
        launch.push(&["--plan"]);
    }
    if request.approval_policy() == Some("never") {
        launch.push(&["--yolo"]);
    }
    launch
}

fn is_model_name(model: &str) -> bool {
    let model = model.trim();
    model.len() <= 80
        && model.chars().any(|c| c.is_ascii_alphanumeric())
        && !model.chars().any(|c| {
            // Box drawing, geometric shapes, symbols and dingbats.
            c.is_control()
                || ('\u{2500}'..='\u{25ff}').contains(&c)
                || ('\u{2600}'..='\u{27bf}').contains(&c)
        })
}

/// Secrets stay in the environment; the file only names them.
fn attach(mut launch: TerminalAttach<'_>) -> Result<TerminalAttachment, String> {
    let mut env = BTreeMap::new();
    let mut servers = serde_json::Map::new();
    for server in launch.servers()? {
        let mut entry = match &server.transport {
            UserMcpTransport::Stdio {
                command,
                args,
                env: values,
                cwd,
            } => {
                let mut entry = json!({ "type": "stdio", "command": command, "args": args });
                if !values.is_empty() {
                    entry["env"] = json!(env_references(&mut env, values));
                }
                if let Some(cwd) = cwd {
                    entry["cwd"] = json!(cwd);
                }
                entry
            }
            UserMcpTransport::Http { url, headers } | UserMcpTransport::Sse { url, headers } => {
                let kind = if matches!(server.transport, UserMcpTransport::Http { .. }) {
                    "http"
                } else {
                    "sse"
                };
                let mut entry = json!({ "type": kind, "url": url });
                if !headers.is_empty() {
                    entry["headers"] = json!(env_references(&mut env, headers));
                }
                entry
            }
        };
        entry["tools"] = json!(["*"]);
        entry["timeout"] = server.timeout_ms.into();
        servers.insert(server.name, entry);
    }
    if servers.is_empty() {
        return Ok(Default::default());
    }
    let path = launch.stage(&json!({ "mcpServers": servers }).to_string())?;
    let args = vec!["--additional-mcp-config".to_owned(), format!("@{path}")];
    Ok((args, env))
}

const STATUS: &[StatusRule] = &[
    approval(
        "copilot-needs-approval",
        40,
        r"(?i)Permission request\s*\(|Path confirmation\s*\(|URL confirmation\s*\(",
    ),
    reply(
        "copilot-needs-reply-request",
        40,
        r"(?i)Copilot is requesting information|Enter accept\s*[·•]\s*Tab next\s*[·•]\s*ctrl\+d decline",
    ),
    reply(
        "copilot-needs-reply-plan",
        40,
        r"(?i)Plan Ready for Review|ctrl\+e to show full plan",
    ),
    reply(
        "copilot-needs-reply-asking",
        40,
        r"(?i)[○◎◉●]\s*Asking user\b",
    ),
    reply(
        "copilot-needs-reply-question",
        40,
        r"(?i)Question\s*\(|Enter to select|This folder is not trusted\. Please confirm folder trust to continue\.",
    ),
    working(
        "copilot-working",
        30,
        r"(?i)\b(?:thinking|executing|cancelling)\b|\(Esc to cancel\)",
    ),
    idle("copilot-idle-autopilot", 10, r"(?i)\bautopilot\b"),
    idle("copilot-idle-plan-mode", 10, r"(?i)\bplan mode\b"),
    idle(
        "copilot-idle-ready",
        10,
        r"(?i)Type @ to mention files, # for issues/PRs, / for commands, or \? for shortcuts",
    ),
];

fn osc_status(event: &Value) -> Option<TerminalState> {
    match event["event"]["kind"].as_str() {
        Some("command-pre-exec") => Some(WORKING),
        Some("command-finished") => Some(IDLE),
        _ => iterm2_progress(event),
    }
}
