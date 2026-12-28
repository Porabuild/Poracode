use serde_json::{Map, Value, json};

use super::{
    Composer, LaunchPrompt, NO_DISTRO_BROWSER, SessionIds, TerminalArgv, TerminalAttach,
    TerminalLaunchRequest, TerminalProvider, TerminalStatus, WslMcp, attach::TerminalAttachment,
    status::progress_or_spinner,
};
use crate::native_supervisor::claude_mcp::ClaudeMcpConfig;
use crate::native_supervisor::detection::providers::claude::{
    ClaudeFamily, claude_context_managed_model_id, claude_setting_defs, parse_claude_model,
};
use crate::native_supervisor::hook_plugins::HookFile;
use crate::native_supervisor::providers::codex_context_tokens as context_tokens;

/// An earlier host merged status hooks into Claude's settings file. Nothing
/// installs them there now (hooks are attached per launch); the entry is here
/// so that retired or dead ones are cleared.
pub(super) const LEFTOVER_HOOKS: HookFile = HookFile {
    path: |home, variable| {
        variable("CLAUDE_CONFIG_DIR")
            .filter(|path| !path.trim().is_empty())
            .map_or_else(|| home.join(".claude"), std::path::PathBuf::from)
            .join("settings.json")
    },
    legacy_file: None,
    required: &[],
    own_file: false,
    keep_empty_hooks: false,
};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Assigned,
    invalid_resume: &["noconversationfoundwithsessionid"],
    attach: Some(attach),
    prepare: None,
    executable: None,
    wsl_env: None,
    wsl_defaults: NO_DISTRO_BROWSER,
    wsl_mcp: WslMcp::Relayed,
    status: TerminalStatus {
        osc: Some(progress_or_spinner),
        announce_iterm2: true,
        working_silence: None,
        ..TerminalStatus::NONE
    },
    takes_hooks: true,
    user_hooks: None,
    launch_prompt: LaunchPrompt::Typed,
    composer: Composer {
        ready: Some(ready),
        pause_ms: 60,
        attachment_pause_ms: 800,
        ..Composer::DEFAULT
    },
};

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    launch.session(request.session, "--session-id", "--resume");
    let context = request.text("contextSize").and_then(context_window);
    if let Some(model) = request.model() {
        launch.push(&["--model", &with_context_suffix(model, context)]);
    }
    // Older builds saved ultracode as an effort tier that runs at xhigh.
    let effort = request.effort().and_then(|effort| match effort {
        "xHigh" | "xhigh" | "ultracode" => Some("xhigh"),
        "low" | "medium" | "high" | "max" => Some(effort),
        _ => None,
    });
    if !request.model_pinned {
        launch.flag("--effort", effort);
    }
    launch.push(&["--allow-dangerously-skip-permissions"]);
    launch.push(&["--permission-mode", permission_mode(request)]);

    let mut flags = session_flags(request.config);
    // A local profile's endpoint takes neither effort nor fast mode.
    if request.model_pinned {
        flags.remove("fastMode");
    }
    if !flags.is_empty() && !request.hooked {
        launch.push(&["--settings", &Value::Object(flags).to_string()]);
    }
    // Native browser access, separate from the Chrome MCP server.
    let chrome = !request.scope.wsl && request.agent_settings["chromeIntegration"] != false;
    launch.push(&[if chrome { "--chrome" } else { "--no-chrome" }]);
    launch.setting_env(&claude_setting_defs(), request.agent_settings);
    if let Some(tokens) = context.filter(|_| !request.model_pinned) {
        launch.set_env("CLAUDE_CODE_AUTO_COMPACT_WINDOW", tokens.to_string());
    }
    launch
}

/// Settings the thread's config turns on.
fn session_flags(config: &Value) -> Map<String, Value> {
    let mut flags = Map::new();
    // Older builds saved ultracode as an effort tier.
    let legacy_ultracode =
        config["effort"] == "ultracode" || config["reasoningEffort"] == "ultracode";
    if config["workflows"].as_bool().unwrap_or(legacy_ultracode) {
        flags.insert("ultracode".to_owned(), json!(true));
    }
    if config["fast"] == true {
        flags.insert("fastMode".to_owned(), json!(true));
    }
    flags
}

fn context_window(size: &str) -> Option<u32> {
    context_tokens(size).filter(|tokens| (100_000..=1_000_000).contains(tokens))
}

/// The `[1m]` suffix selects Claude's long-context variant. A custom
/// provider's own suffix is part of its model id and stays.
fn with_context_suffix(model: &str, context: Option<u32>) -> String {
    let base = claude_context_managed_model_id(model).or_else(|| {
        let lower = model.to_ascii_lowercase();
        (!model.ends_with(']') && (lower == "sonnet" || lower.starts_with("claude-")))
            .then(|| model.to_owned())
    });
    match base {
        Some(base) if context.is_some_and(|tokens| tokens > 200_000) => format!("{base}[1m]"),
        Some(base) => base,
        None => model.to_owned(),
    }
}

/// Models without Auto approval reject `--permission-mode auto`.
fn permission_mode<'a>(request: &TerminalLaunchRequest<'a>) -> &'a str {
    if request.plan_mode() {
        return "plan";
    }
    let policy = request.approval_policy().unwrap_or("auto");
    if policy == "auto" && !supports_auto(request.text("model")) {
        return "bypassPermissions";
    }
    policy
}

fn supports_auto(model: Option<&str>) -> bool {
    let Some(model) = model else {
        return true;
    };
    let parsed = parse_claude_model(model);
    let minimum = match parsed.family {
        ClaudeFamily::Haiku => return false,
        ClaudeFamily::Fable => 5.0,
        _ => 4.6,
    };
    parsed.version == 0.0 || parsed.version >= minimum
}

/// Wait for the interactive composer footer, which is absent from the
/// workspace trust dialog. Output may be split across PTY chunks.
pub(super) fn ready(output: &str) -> bool {
    let Some((_, composer)) = output.rsplit_once('❯') else {
        return false;
    };
    // Cursor positioning sequences often replace spaces between words.
    composer.contains("shortcuts")
        || (composer.contains("shift+tab") && composer.contains("cycle"))
        || (output.contains("/effort") && composer.contains("───"))
}

/// Events the status hooks listen to, with the matcher tool events need.
const HOOK_EVENTS: [(&str, Option<&str>); 12] = [
    ("SessionStart", None),
    ("UserPromptSubmit", None),
    ("PermissionRequest", None),
    ("PermissionDenied", Some("*")),
    ("PostToolUse", Some("*")),
    ("PostToolUseFailure", Some("*")),
    ("ElicitationResult", Some("*")),
    ("Notification", None),
    ("TaskCreated", None),
    ("TaskCompleted", None),
    ("Stop", None),
    ("StopFailure", None),
];

fn attach(mut launch: TerminalAttach<'_>) -> Result<TerminalAttachment, String> {
    let mut args = Vec::new();
    if let Some(hooks) = launch.hooks {
        let events: Map<String, Value> = HOOK_EVENTS
            .iter()
            .map(|(event, matcher)| {
                let mut entry = json!({"hooks":[{"type":"command", "command":hooks.run(event)}]});
                if let Some(matcher) = matcher {
                    entry["matcher"] = json!(matcher);
                }
                ((*event).to_owned(), json!([entry]))
            })
            .collect();
        let mut settings = session_flags(launch.config);
        settings.insert("hooks".to_owned(), Value::Object(events));
        settings.insert("preferredNotifChannel".to_owned(), json!("iterm2"));
        let path = launch.stage(&Value::Object(settings).to_string())?;
        args.extend(["--settings".to_owned(), path]);
    }
    if let Some(config) = ClaudeMcpConfig::stage(launch.builtins, launch.users)? {
        args.extend([
            "--mcp-config".to_owned(),
            config.path().to_string_lossy().into_owned(),
        ]);
        launch.files.push(config);
    }
    Ok((args, Default::default()))
}
