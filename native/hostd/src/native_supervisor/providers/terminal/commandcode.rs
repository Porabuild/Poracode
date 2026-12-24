use super::session::{entries, is_uuid, name};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};

use super::{
    Composer, LaunchPrompt, NO_DISTRO_BROWSER, SessionIds, SessionScope, SessionStore,
    StoredSession, TerminalArgv, TerminalAttach, TerminalLaunchRequest, TerminalProvider,
    TerminalSession, TerminalStatus, WslMcp, attach::TerminalAttachment, status::StatusRule,
    status::approval, status::idle, status::reply, status::working,
};
use crate::native_supervisor::hook_plugins::{HookFile, UserHooks};
use crate::native_supervisor::pi_mcp::helper_path;
use poracode_supervisor::ThreadStatus;

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Stored(SessionStore { list, claim }),
    invalid_resume: &[
        "nopreviousconversation",
        "noconversation",
        "nothingtocontinue",
        "nosessiontoresume",
        "nosessiontocontinue",
        "foundtoresume",
        "sessioncouldnotbeloaded",
        "linescouldnotbeparsed",
        "linecouldnotbeparsed",
    ],
    attach: Some(attach),
    prepare: None,
    executable: None,
    wsl_env: None,
    wsl_defaults: NO_DISTRO_BROWSER,
    wsl_mcp: WslMcp::Relayed,
    status: TerminalStatus {
        rules: STATUS,
        // Its hooks report tools and the end of a turn, not what it waits for.
        heeded_when_hooked: |status| status != ThreadStatus::Idle,
        ..TerminalStatus::NONE
    },
    takes_hooks: false,
    user_hooks: Some(&USER_HOOKS),
    launch_prompt: LaunchPrompt::Argument(&[]),
    composer: Composer::DEFAULT,
};

/// Command Code takes hooks only from its settings, which hold the user's
/// other choices too.
pub(super) const USER_HOOKS: UserHooks = UserHooks {
    file: HookFile {
        path: |home, _| home.join(".commandcode").join("settings.json"),
        legacy_file: None,
        required: &[],
        own_file: false,
        keep_empty_hooks: false,
    },
    events: &["PreToolUse", "PostToolUse", "Stop"],
    entry: |lines, event| {
        let command = format!("{} {event}", lines.native);
        serde_json::json!({ "hooks": [{ "type": "command", "command": command }] })
    },
};

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    launch.push(&["--trust", "--skip-onboarding"]);
    match request.session {
        TerminalSession::Resume(id) if is_uuid(id) => launch.push(&["--resume", id]),
        // A ref without a real id can only continue the latest conversation.
        TerminalSession::Resume(_) => launch.push(&["--continue"]),
        TerminalSession::Fresh | TerminalSession::Assigned(_) => {}
    }
    launch.flag("--model", request.model());
    launch.flag("--effort", request.effort());
    // `--yolo` only unlocks bypass in the TUI when a start mode is pinned, and
    // selects it as the start mode when none is.
    let mode = match request.approval_policy() {
        _ if request.plan_mode() => Some("plan"),
        Some("never" | "yolo" | "bypass") => None,
        Some("auto_edit" | "auto-accept") => Some("auto-accept"),
        Some("dont-ask") => Some("dont-ask"),
        _ => Some("default"),
    };
    launch.flag("--permission-mode", mode);
    launch.push(&["--yolo"]);
    launch
}

/// Whether `directory` under `.commandcode/projects` belongs to `cwd`. The
/// CLI's slug only rearranges separators, so compare without them.
pub(crate) fn is_project_directory(directory: &str, cwd: &str) -> bool {
    let letters = |text: &str| -> String {
        text.chars()
            .filter(char::is_ascii_alphanumeric)
            .map(|c| c.to_ascii_lowercase())
            .collect()
    };
    let wanted = letters(directory);
    // The CLI names the folder a symlinked project resolves to.
    wanted == letters(cwd)
        || std::fs::canonicalize(cwd)
            .is_ok_and(|real| real.to_str().is_some_and(|real| wanted == letters(real)))
}

/// Transcripts live in `projects/<slug of the cwd>/<id>.jsonl` beside sidecar
/// files whose names are not bare ids.
fn list(scope: &SessionScope) -> Result<Vec<StoredSession>, String> {
    let Some(home) = scope.home() else {
        return Ok(Vec::new());
    };
    let mut transcripts = Vec::new();
    for directory in entries(&home.join(".commandcode/projects"))? {
        if is_project_directory(name(&directory.path), &scope.cwd) {
            transcripts.extend(entries(&directory.path)?);
        }
    }
    transcripts.retain(|entry| transcript_id(entry).is_some());
    Ok(transcripts)
}

fn transcript_id(session: &StoredSession) -> Option<&str> {
    name(&session.path)
        .strip_suffix(".jsonl")
        .filter(|id| is_uuid(id))
}

fn claim(_scope: &SessionScope, session: &StoredSession) -> Option<String> {
    transcript_id(session).map(str::to_owned)
}

/// A packaged extension connects the servers listed in the environment.
fn attach(launch: TerminalAttach<'_>) -> Result<TerminalAttachment, String> {
    let servers: Vec<_> = launch
        .servers()?
        .iter()
        .map(|server| {
            serde_json::json!({
                "id": server.id,
                "name": server.name,
                "timeoutMs": server.timeout_ms,
                "disabledTools": server.disabled_tools,
                "transport": server.transport,
            })
        })
        .collect();
    if servers.is_empty() {
        return Ok(Default::default());
    }
    let payload = serde_json::json!({ "version": 1, "servers": servers });
    let encoded = URL_SAFE_NO_PAD.encode(payload.to_string());
    // Windows caps one environment variable at 32767 characters.
    if encoded.len() > 32_000 {
        return Err("Command Code MCP configuration is too large.".to_owned());
    }
    let helper = helper_path("commandcode-mcp-mod.mjs")?;
    Ok((
        vec!["--mod".to_owned(), helper],
        [("PORACODE_COMMANDCODE_MCP".to_owned(), encoded)].into(),
    ))
}

const STATUS: &[StatusRule] = &[
    reply(
        "commandcode-needs-reply",
        30,
        "(?i)Enter to select|Choose an option",
    ),
    approval(
        "commandcode-needs-approval",
        30,
        r"(?i)\[y/n\]|\(y/N\)|Allow\s+.*\?|Do you want to proceed|Continue\?|Approve\??|Trust this folder",
    ),
    working("commandcode-working", 20, r"(?i)\besc to interrupt\b"),
    idle("commandcode-idle-question", 10, "(?i)Ask your question"),
    idle(
        "commandcode-idle-hints",
        10,
        r"(?i)\?\s+for shortcuts|/\s+for commands",
    ),
];

#[cfg(test)]
mod project_directory_tests {
    use super::*;

    #[test]
    fn a_project_folder_matches_where_the_cwd_resolves_to() -> std::io::Result<()> {
        let root = tempfile::tempdir()?;
        let real = root.path().join("real");
        std::fs::create_dir_all(&real)?;
        std::fs::create_dir_all(root.path().join("alias"))?;
        let resolved = std::fs::canonicalize(&real)?;
        // Stands in for a link: the given path differs from the resolved one.
        let given = root.path().join("alias").join("..").join("real");
        let slug = resolved
            .to_string_lossy()
            .replace(['/', '\\', ':', '?'], "-");
        assert!(is_project_directory(&slug, &given.to_string_lossy()));
        assert!(!is_project_directory("elsewhere", &given.to_string_lossy()));
        Ok(())
    }
}
