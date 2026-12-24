use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::time::Duration;

use super::session::{entries_at_depth, name, read_text_prefix};
use serde_json::Value;

use super::{
    Composer, LaunchPrompt, NO_DISTRO_BROWSER, SessionIds, SessionScope, SessionStore,
    StoredSession, TerminalArgv, TerminalAttach, TerminalLaunchRequest, TerminalProvider,
    TerminalSession, TerminalState, TerminalStatus, WslMcp, attach::TerminalAttachment,
    distro_command, status::AutoResponse, status::IDLE, status::NEEDS_APPROVAL,
    status::program_status, status::spinner_title,
};
use crate::native_supervisor::binary_exec;
use crate::native_supervisor::hook_plugins::HookFile;
use crate::native_supervisor::providers::{
    UserMcpServer, browser_skill_args, codex_agent_setting_args, codex_context_tokens,
    codex_supports_goals, codex_wsl_env, override_args, overrides_in,
};
use crate::native_supervisor::terminal_mcp;
use crate::native_supervisor::wsl_launch::WslTarget;

/// An earlier host merged its hooks into the user's own file. Nothing installs
/// them now; the entry is here so that dead ones are cleared.
pub(super) const LEFTOVER_HOOKS: HookFile = HookFile {
    path: |home, _| home.join(".codex").join("hooks.json"),
    legacy_file: None,
    required: &[],
    own_file: false,
    keep_empty_hooks: true,
};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Stored(SessionStore { list, claim }),
    invalid_resume: &[],
    attach: Some(attach),
    prepare: None,
    executable: None,
    wsl_env: Some(crate::native_supervisor::providers::codex_wsl_env),
    wsl_defaults: NO_DISTRO_BROWSER,
    wsl_mcp: WslMcp::AllRelayed,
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
    user_hooks: None,
    launch_prompt: LaunchPrompt::Argument(&[]),
    composer: Composer {
        // 0.179 takes an Enter 160 ms after the text as part of a paste.
        pause_ms: 500,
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
    if let Some(overrides) = codex_sidecar_overrides(request.scope, request.user_servers) {
        launch.options.extend(override_args(&overrides));
    }
    if request.browser_tools && !request.scope.wsl {
        launch.options.extend(browser_skill_args(
            &request.scope.env,
            Path::new(&request.scope.cwd),
        ));
    }
    launch
}

/// Turns off the desktop-control plugins the Codex app adds to the CLI's own
/// configuration. A distribution that cannot be read is left as it is.
pub(crate) fn codex_sidecar_overrides(
    scope: &SessionScope,
    servers: &[UserMcpServer],
) -> Option<serde_json::Value> {
    if scope.wsl && scope.distro.is_none() {
        return None;
    }
    let home = scope.dir("CODEX_HOME", ".codex")?;
    overrides_in(&home, &scope.host_cwd(), servers)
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
    let own = (!launch.users.is_empty() || !launch.builtins.is_empty())
        .then(|| own_servers(launch.command, launch.cwd, launch.env, launch.wsl))
        .flatten();
    match launch.wsl {
        Some(_) => terminal_mcp::prepare_relayed(launch.users, own.as_ref()),
        None => terminal_mcp::prepare(launch.users, launch.builtins, launch.files, own.as_ref()),
    }
}

/// The servers Codex would start by itself, by its own account: it knows the
/// managed and project layers and which projects are trusted. The list can hold
/// credentials, so it is never logged.
fn own_servers(
    command: &str,
    cwd: &str,
    env: &BTreeMap<String, String>,
    wsl: Option<&WslTarget>,
) -> Option<BTreeSet<String>> {
    let args = ["mcp", "list", "--json"];
    let list = match wsl {
        // Host credentials stay out of the distribution here too.
        Some(wsl) => distro_command(wsl, command, &args, &codex_wsl_env(env).ok()?).ok()?,
        None => {
            let (program, args) =
                binary_exec::resolve_launch_command(command, &args.map(str::to_owned));
            let mut list = binary_exec::hidden_command(program);
            list.args(args).envs(env).current_dir(cwd);
            list
        }
    };
    let output = binary_exec::run_command_with_timeout(list, Duration::from_secs(10)).ok()?;
    let servers: Vec<Value> = output
        .status
        .success()
        .then(|| serde_json::from_slice(&output.stdout).ok())??;
    servers
        .iter()
        .map(|server| server["name"].as_str().map(str::to_owned))
        .collect()
}

/// Codex notifies when a turn ends or waits for approval; its title spins
/// while it works. From 0.179 it also reports its program status.
fn osc_status(event: &Value) -> Option<TerminalState> {
    if event["kind"] != "notification" {
        return program_status(event).or_else(|| spinner_title(event));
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
