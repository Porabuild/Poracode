use poracode_supervisor::opencode_client::{OpenCodeClient, OpenCodeCreateSession};
use serde_json::Value;

use super::{
    Composer, LaunchPrompt, NO_DISTRO_BROWSER, Paste, PreparedTerminal, SessionIds, TerminalArgv,
    TerminalCompanion, TerminalLaunchRequest, TerminalPreparation, TerminalProvider,
    TerminalSession, TerminalState, TerminalStatus, WslMcp, status::NEEDS_APPROVAL,
    status::StatusRule, status::approval, status::idle, status::iterm2_progress,
    status::spinner_title, status::working,
};
use crate::native_supervisor::detection::providers::opencode::OpenCodeApi;
use crate::native_supervisor::providers::{
    ProviderSessionConfig, opencode::opencode_agent, opencode::opencode_client,
    opencode::opencode_serve_args, opencode::spawn_opencode_server, opencode_mcp::OpenCodeMcp,
};
use regex::Regex;
use std::collections::BTreeMap;
use std::sync::LazyLock;

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::External,
    invalid_resume: &[],
    attach: None,
    prepare: Some(prepare),
    executable: None,
    wsl_env: None,
    wsl_defaults: NO_DISTRO_BROWSER,
    wsl_mcp: WslMcp::Relayed,
    status: TerminalStatus {
        rules: STATUS,
        osc: Some(osc_status),
        working_silence: None,
        ..TerminalStatus::NONE
    },
    takes_hooks: false,
    user_hooks: None,
    launch_prompt: LaunchPrompt::Typed,
    composer: Composer {
        ready: Some(ready),
        paste: Paste::Multiline,
        pause_ms: 60,
        ..Composer::DEFAULT
    },
};

fn ready(output: &str) -> bool {
    static READY: LazyLock<Option<Regex>> =
        LazyLock::new(|| Regex::new(r"(?i)\btab\s*agents|\bctrl\+p\s*commands").ok());
    READY.as_ref().is_some_and(|re| re.is_match(output))
}

/// The TUI takes no model, agent or permission flags: they are set on the
/// session it opens.
fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    if let TerminalSession::Assigned(id) | TerminalSession::Resume(id) = request.session {
        launch.push(&["--session", id]);
    }
    launch
}

/// Start a server for this terminal, put the saved choices on its session, and
/// point the TUI at it.
fn prepare(launch: TerminalPreparation<'_>) -> Result<PreparedTerminal, String> {
    let cwd = launch
        .wsl
        .as_ref()
        .map_or_else(|| launch.cwd.to_owned(), |wsl| wsl.cwd.clone());
    let mut config = ProviderSessionConfig::new("opencode", launch.thread_id, launch.cwd);
    config.env = launch.env;
    config.wsl = launch.wsl;
    let server =
        spawn_opencode_server(launch.execd, &config, launch.command, opencode_serve_args())?;
    // From here on every early return stops the server.
    let companion = TerminalCompanion::new(server.writer);
    let password = server.password.unwrap_or_default();
    OpenCodeApi::new(&server.url, &password)
        .ok_or("The OpenCode server is not on this machine.")?
        .await_activation();
    let secret = Some(password.as_str()).filter(|p| !p.is_empty());
    let client = opencode_client(server.address, secret);
    let session_id = open_session(
        &client,
        launch.session_id,
        launch.thread_id,
        &cwd,
        launch.config,
    )?;
    // The TUI has no MCP flags: its server holds them, with the session's
    // permissions, which also hide the tools switched off.
    OpenCodeMcp::new(server.address, secret, &cwd, &session_id)?
        .sync(
            launch.mcp_users,
            launch.mcp_builtins,
            launch.config["approvalPolicy"].as_str(),
        )
        .map_err(|error| {
            format!("Could not set the saved permission mode and MCP servers in OpenCode: {error}")
        })?;
    Ok(PreparedTerminal {
        session_id,
        args: vec!["--server".to_owned(), server.url],
        env: BTreeMap::from([("OPENCODE_PASSWORD".to_owned(), password)]),
        companion,
    })
}

/// Create or find the session, then set its model and agent.
fn open_session(
    client: &OpenCodeClient,
    saved: Option<&str>,
    thread_id: &str,
    cwd: &str,
    config: &Value,
) -> Result<String, String> {
    let session = match saved {
        Some(id) => client.get_session(id).map_err(|error| {
            format!(
                "OpenCode session {id} was not found. Resume cannot start a replacement conversation: {error}"
            )
        })?,
        None => client
            .create_session(
                &OpenCodeCreateSession::new()
                    .with_title(format!(
                        "poracode/{}",
                        thread_id.get(..8).unwrap_or(thread_id)
                    ))
                    .with_directory(cwd),
            )
            .map_err(|error| format!("Could not create the OpenCode session: {error}"))?,
    };
    let refused =
        |what: &str, error| format!("Could not set the saved {what} in OpenCode: {error}");
    if let Some((provider, model)) = config["model"].as_str().and_then(|m| m.split_once('/'))
        && !provider.is_empty()
        && !model.is_empty()
    {
        let effort = config["effort"].as_str().filter(|e| !e.is_empty());
        client
            .switch_model(&session.id, provider, model, effort)
            .map_err(|error| refused("model", error))?;
    }
    // A resumed session keeps the plan agent after the thread left plan mode.
    let agent = opencode_agent(config, session.raw["agent"].as_str());
    client
        .switch_agent(&session.id, agent)
        .map_err(|error| refused("agent mode", error))?;
    Ok(session.id)
}

const STATUS: &[StatusRule] = &[
    approval(
        "opencode-needs-approval",
        40,
        r"(?i)\[y/n\]|\(y/N\)|\(Y/n\)|Allow\s+.*\?|Approve\s+.*\?",
    ),
    working(
        "opencode-working",
        30,
        r"(?i)esc\s*(?:to\s+)?(?:interrupt|cancel|stop)",
    ),
    idle(
        "opencode-idle-completion",
        20,
        r"·\s*\d+(?:\.\d+)?(?:ms|s|m)\s*·\s*\d+(?:\.\d+)?\s*tok/s",
    ),
    idle(
        "opencode-idle-keybinds",
        10,
        r"(?i)\btab\s*agents|\bctrl\+p\s*commands",
    ),
    idle(
        "opencode-idle-placeholder",
        5,
        "(?i)Type a message|Type your message|Send a message",
    ),
];

fn osc_status(event: &Value) -> Option<TerminalState> {
    if event["kind"] != "notification" {
        return spinner_title(event);
    }
    iterm2_progress(event).or_else(|| {
        let text = format!("{} {}", event["title"], event["body"]).to_lowercase();
        (text.contains("approval") || text.contains("permission")).then_some(NEEDS_APPROVAL)
    })
}
