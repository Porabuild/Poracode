use std::path::Path;

use super::session::{entries_at_depth, name, read_text_prefix};
use serde_json::Value;

use super::{
    Composer, LaunchPrompt, SessionIds, SessionScope, SessionStore, StoredSession, TerminalArgv,
    TerminalAttach, TerminalLaunchRequest, TerminalProvider, TerminalSession, TerminalState,
    TerminalStatus, attach::TerminalAttachment, status::AutoResponse, status::IDLE,
    status::NEEDS_APPROVAL, status::spinner_title,
};
use crate::native_supervisor::providers::{
    browser_skill_args, codex_agent_setting_args, codex_context_tokens, codex_supports_goals,
};
use crate::native_supervisor::terminal_mcp;

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Stored(SessionStore { list, claim }),
    invalid_resume: &[],
    attach: Some(attach),
    prepare: None,
    executable: None,
    wsl_env: Some(crate::native_supervisor::providers::codex_wsl_env),
    status: TerminalStatus {
        osc: Some(osc_status),
        auto_response: Some(AutoResponse {
            id: "codex-rate-limit-switch",
            response: "2",
            pattern: r"(?i)^\W*1\.\s+Switch\s+to\s+\S+",
        }),
        ..TerminalStatus::NONE
    },
    takes_hooks: false,
    launch_prompt: LaunchPrompt::Argument(&[]),
    composer: Composer {
        pause_ms: 160,
        ..Composer::DEFAULT
    },
};

const DEFAULT_CONTEXT_WINDOW: u32 = 400_000;

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    if codex_supports_goals((request.cli_version)().as_deref(), request.scope.wsl) {
        launch.push(&["--enable", "goals"]);
    }
    if let TerminalSession::Resume(id) = request.session {
        launch.push(&["resume"]);
        launch.trailing = vec![id.to_owned()];
    }
    // A local profile has exactly one model and sets its own window.
    if !request.model_pinned {
        launch.flag("-m", request.model());
        if let Some(effort) = request.effort() {
            launch.push(&["-c", &format!("model_reasoning_effort=\"{effort}\"")]);
        }
        if request.config["fast"] == true {
            launch.push(&["-c", "service_tier=\"fast\""]);
        }
        let window = request
            .text("contextSize")
            .and_then(codex_context_tokens)
            .unwrap_or(DEFAULT_CONTEXT_WINDOW);
        launch.push(&["-c", &format!("model_context_window={window}")]);
        let compact = u64::from(window) * 95 / 100;
        launch.push(&["-c", &format!("model_auto_compact_token_limit={compact}")]);
    }
    launch.flag("-a", request.approval_policy());
    let reviewer = if request.approval_policy() == Some("never") {
        Some("user")
    } else {
        request.text("approvalsReviewer")
    };
    if let Some(reviewer) = reviewer {
        launch.push(&["-c", &format!("approvals_reviewer=\"{reviewer}\"")]);
    }
    launch.flag("-s", request.text("sandboxMode"));
    // Turn-end and approval notifications are what report its status. By default
    // they are sent only while the terminal is unfocused.
    launch.push(&["-c", "tui.notifications=true"]);
    launch.push(&["-c", "tui.notification_condition=\"always\""]);
    launch.push(&["-c", "tui.notification_method=\"osc9\""]);
    launch.options.extend(codex_agent_setting_args(
        request.agent_settings,
        request.cli_version,
    ));
    if request.browser_tools && !request.scope.wsl {
        launch.options.extend(browser_skill_args(
            &request.scope.env,
            Path::new(&request.scope.cwd),
        ));
    }
    launch
}

/// Rollouts live in `sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`.
fn list(scope: &SessionScope) -> Result<Vec<StoredSession>, String> {
    let Some(home) = scope.dir("CODEX_HOME", ".codex") else {
        return Ok(Vec::new());
    };
    let mut rollouts = entries_at_depth(&home.join("sessions"), 4)?;
    rollouts.retain(|entry| {
        let name = name(&entry.path);
        name.starts_with("rollout-") && name.ends_with(".jsonl")
    });
    Ok(rollouts)
}

/// Sub-agents and headless runs write rollouts for the same project.
fn claim(scope: &SessionScope, session: &StoredSession) -> Option<String> {
    let head = read_text_prefix(&session.path, 1 << 20)?;
    let meta: serde_json::Value = serde_json::from_str(head.lines().next()?).ok()?;
    let payload = &meta["payload"];
    let interactive = meta["type"] == "session_meta"
        && payload["originator"] == "codex-tui"
        && payload["source"] == "cli"
        && payload["thread_source"] != "subagent"
        && payload["cwd"].as_str().is_none_or(|cwd| scope.is_cwd(cwd));
    payload["id"]
        .as_str()
        .filter(|_| interactive)
        .map(str::to_owned)
}

fn attach(launch: TerminalAttach<'_>) -> Result<TerminalAttachment, String> {
    terminal_mcp::prepare(launch.users, launch.builtins, launch.files)
}

/// Codex notifies when a turn ends or waits for approval; its title spins
/// while it works.
fn osc_status(event: &Value) -> Option<TerminalState> {
    if event["kind"] != "notification" {
        return spinner_title(event);
    }
    let text = format!(
        "{}\n{}\n{}",
        event["title"].as_str().unwrap_or_default(),
        event["body"].as_str().unwrap_or_default(),
        event["payload"].as_str().unwrap_or_default(),
    )
    .to_lowercase();
    let waits = [
        "approval",
        "permission-requested",
        "permission_requested",
        "needs_approval",
        "plan mode prompt",
    ];
    if waits.iter().any(|phrase| text.contains(phrase)) {
        Some(NEEDS_APPROVAL)
    } else if text.trim().is_empty() {
        None
    } else {
        Some(IDLE)
    }
}
