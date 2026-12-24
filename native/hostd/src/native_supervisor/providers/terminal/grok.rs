use super::super::grok_acp::{AUTOMATION_RULES, fast_model};
use super::session::{entries, is_uuid};
use super::{
    Composer, LaunchPrompt, NO_DISTRO_BROWSER, SessionIds, TerminalArgv, TerminalLaunchRequest,
    TerminalProvider, TerminalSession, TerminalStatus, WslMcp, status::progress_or_spinner,
};
use crate::native_supervisor::hook_plugins::{HookFile, UserHooks};
use regex::Regex;
use serde_json::json;
use std::sync::LazyLock;

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Assigned,
    invalid_resume: &[],
    attach: None,
    prepare: None,
    executable: None,
    wsl_env: None,
    wsl_defaults: NO_DISTRO_BROWSER,
    wsl_mcp: WslMcp::None,
    status: TerminalStatus {
        osc: Some(progress_or_spinner),
        // Grok draws its progress only in terminals it recognizes.
        announce_iterm2: true,
        ..TerminalStatus::NONE
    },
    takes_hooks: false,
    user_hooks: Some(&USER_HOOKS),
    launch_prompt: LaunchPrompt::Typed,
    composer: Composer {
        ready: Some(ready),
        pause_ms: 120,
        ..Composer::DEFAULT
    },
};

/// Grok loads every file under its global hooks folder.
pub(super) const USER_HOOKS: UserHooks = UserHooks {
    file: HookFile {
        path: |home, _| {
            home.join(".grok")
                .join("hooks")
                .join("poracode-status.json")
        },
        legacy_file: Some("lightcode-status.json"),
        required: &[],
        own_file: true,
        keep_empty_hooks: false,
    },
    events: &["SessionStart", "UserPromptSubmit", "Stop", "Notification"],
    entry: |lines, event| {
        let command = format!("{} {event}", lines.native);
        json!({ "hooks": [{ "type": "command", "command": command, "timeout": 5 }] })
    },
};

/// The product name is no sign of a composer: the folder trust dialog shows it
/// too, and there a typed `y` grants trust.
fn ready(output: &str) -> bool {
    static READY: LazyLock<Option<Regex>> =
        LazyLock::new(|| Regex::new(r"(?i)type @|mention files|/ commands|shift\+tab").ok());
    READY.as_ref().is_some_and(|re| re.is_match(output))
}

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    launch.push(&["--no-auto-update", "--rules", AUTOMATION_RULES]);
    match request.session {
        TerminalSession::Fresh => {}
        TerminalSession::Assigned(id) => launch.push(&["-s", id]),
        // An id whose launch never stored a session cannot be resumed, only
        // assigned again.
        TerminalSession::Resume(id) if never_stored(request, id) => launch.push(&["-s", id]),
        TerminalSession::Resume(id) => launch.push(&["-r", id]),
    }
    let fast = request.config["fast"].as_bool();
    let model = request.model().map(|model| fast_model(model, fast));
    launch.flag("-m", model.as_deref());
    launch.flag("--reasoning-effort", request.effort());
    // Plan mode has no launch flag; approval is the only posture Grok honours.
    if matches!(
        request.approval_policy(),
        Some("bypassPermissions" | "never" | "yolo")
    ) {
        launch.push(&["--always-approve"]);
    }
    // Keys inherited from other tools must not override the Grok sign-in.
    for key in ["CURSOR_API_KEY", "GROK_BUILD_API_KEY", "CURSOR_AUTH_TOKEN"] {
        launch.set_env(key, "");
    }
    launch
}

/// Only answers when the store is readable: assigning a stored id fails.
fn never_stored(request: &TerminalLaunchRequest<'_>, id: &str) -> bool {
    let scope = request.scope;
    // A distribution's store is only read where its files can be reached.
    if !is_uuid(id) || (scope.wsl && scope.distro.is_none()) {
        return false;
    }
    let Some(home) = scope.dir("GROK_HOME", ".grok") else {
        return false;
    };
    // A distribution that is not answering reads like an empty store.
    if scope.wsl && !home.is_dir() {
        return false;
    }
    // `sessions/<encoded cwd>/<id>`; a moved project keeps the old directory.
    entries(&home.join("sessions")).is_ok_and(|projects| {
        !projects
            .iter()
            .any(|project| project.path.join(id).exists())
    })
}
