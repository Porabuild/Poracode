use crate::native_supervisor::detection::providers::devin_models;

use super::{
    Composer, LaunchPrompt, NO_DISTRO_BROWSER, Paste, SessionIds, SessionScope, SessionStore,
    StoredSession, TerminalArgv, TerminalLaunchRequest, TerminalProvider, TerminalSession,
    TerminalStatus, WslMcp, status::StatusRule, status::approval, status::idle, status::working,
};
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Stored(SessionStore { list, claim }),
    invalid_resume: &["nosessionfoundmatching"],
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
    launch_prompt: LaunchPrompt::Argument(&["--"]),
    composer: Composer {
        ready: Some(ready),
        paste: Paste::Always,
        pause_ms: 500,
        setup: Some(plan_command),
        ..Composer::DEFAULT
    },
};

fn ready(output: &str) -> bool {
    static READY: LazyLock<Option<Regex>> = LazyLock::new(|| {
        Regex::new(r"(?i)\?\s+for shortcuts|/\s+for commands|Ask Devin to build features, fix bugs, or work on your code|Alt\+Enter for multiline prompts|Use /help to see all available slash commands").ok()
    });
    READY.as_ref().is_some_and(|re| re.is_match(output))
}

/// `plan` has no launch flag.
fn plan_command(config: &Value) -> Option<&'static str> {
    (config["mode"] == "plan").then_some("/plan")
}

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    // `plan` is not a permission mode: `/plan` is typed after startup.
    let permission = if request.plan_mode() {
        "normal"
    } else {
        match request.approval_policy() {
            None | Some("bypassPermissions" | "bypass") => "bypass",
            Some(policy @ ("normal" | "accept-edits")) => policy,
            Some(_) => "smart",
        }
    };
    launch.push(&["--respect-workspace-trust", "false"]);
    launch.push(&["--permission-mode", permission]);
    // The cloud CLI picks its own default model.
    let model = request
        .model()
        .filter(|model| *model != "devin-cloud-native-default");
    // Effort, Fast, thinking and context are part of the model id. Without a
    // listed variant the picked model is launched as it is.
    let variant = model.and_then(|model| {
        let pick = devin_models::LaunchPick {
            effort: request.effort(),
            fast: request.config["fast"].as_bool(),
            thinking: request.config["thinking"].as_bool(),
            context: request.config["contextSize"].as_str(),
        };
        devin_models::launch_variant(model, pick).ok().flatten()
    });
    launch.flag("--model", variant.as_deref().or(model));
    if let TerminalSession::Resume(id) = request.session {
        launch.trailing = vec!["--resume".to_owned(), id.to_owned()];
    }
    launch
}

fn list(scope: &SessionScope) -> Result<Vec<StoredSession>, String> {
    let data = if cfg!(windows) && !scope.wsl {
        scope.dir("APPDATA", "AppData/Roaming")
    } else {
        scope.dir("XDG_DATA_HOME", ".local/share")
    };
    let Some(path) = data.map(|data| data.join("devin/cli/sessions.db")) else {
        return Ok(Vec::new());
    };
    if !path.exists() {
        return Ok(Vec::new());
    }
    // Only identifiers are read, never the conversations.
    let query = || -> rusqlite::Result<Vec<String>> {
        rusqlite::Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?
            .prepare("SELECT id FROM sessions WHERE working_directory = ?1")?
            .query_map([&scope.cwd], |row| row.get(0))?
            .collect()
    };
    let ids = query().map_err(|error| format!("{}: {error}", path.display()))?;
    Ok(ids
        .into_iter()
        .map(|id| StoredSession {
            key: id,
            path: path.clone(),
            modified: std::time::SystemTime::now(),
        })
        .collect())
}

fn claim(_scope: &SessionScope, session: &StoredSession) -> Option<String> {
    Some(session.key.clone())
}

const STATUS: &[StatusRule] = &[
    approval(
        "devin-needs-approval",
        40,
        r"(?i)\[y/n\]|\(y/N\)|Allow\s+.*\?|Approve\?",
    ),
    working(
        "devin-working",
        30,
        r"(?i)esc (?:again |twice )?to (?:interrupt|cancel)|(?:thinking|working)\.{3}",
    ),
    idle(
        "devin-idle-hints",
        10,
        r"(?i)\?\s+for shortcuts|/\s+for commands|Ask Devin to build features, fix bugs, or work on your code|Alt\+Enter for multiline prompts|Use /help to see all available slash commands",
    ),
];
