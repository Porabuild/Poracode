use poracode_supervisor::opencode_client::{OpenCodeClient, OpenCodeCreateSession};
use serde_json::{Value, json};

use super::{
    Composer, LaunchPrompt, NO_DISTRO_BROWSER, Paste, PreparedTerminal, SessionIds, TerminalArgv,
    TerminalCompanion, TerminalLaunchRequest, TerminalPreparation, TerminalProvider,
    TerminalReport, TerminalSession, TerminalState, TerminalStatus, TerminalWatchFn, WslMcp,
    status::IDLE, status::NEEDS_APPROVAL, status::NEEDS_REPLY, status::StatusRule, status::WORKING,
    status::approval, status::idle, status::iterm2_progress, status::spinner_title,
    status::working,
};
use crate::native_supervisor::detection::providers::opencode::{OpenCodeApi, legacy};
use crate::native_supervisor::providers::{
    OPENCODE_SSE_TIMEOUT, ProviderSessionConfig, opencode::OpenCodeServerProcess,
    opencode::opencode_agent, opencode::opencode_client, opencode::opencode_serve_args,
    opencode::spawn_opencode_server, opencode_mcp::OpenCodeMcp, opencode_stream::Delivered,
    opencode_stream::OpenCodeEventFeed, opencode_stream::Repair, opencode_stream::read_snapshot,
};
use regex::Regex;
use std::collections::{BTreeMap, HashSet, VecDeque};
use std::path::Path;
use std::sync::{Arc, LazyLock};
use std::thread;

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
    // The database the server opened; the TUI is told the same one.
    let (server, companion, session_id, database) =
        legacy::attach_where_saved(&config.env, |env| {
            let mut attempt = config.clone();
            attempt.env.clone_from(env);
            let server = spawn_opencode_server(
                launch.execd,
                &attempt,
                launch.command,
                opencode_serve_args(),
            )?;
            // From here on every early return stops the server.
            let companion = TerminalCompanion::new(server.writer.clone());
            let password = server.password.clone().unwrap_or_default();
            let api = OpenCodeApi::new(&server.url, &password)
                .ok_or_else(|| "The OpenCode server is not on this machine.".to_owned())?;
            api.await_activation();
            if *env != config.env && config.wsl.is_none() {
                legacy::finish_sign_outs(Path::new(launch.command), env, &api)?;
            }
            let secret = Some(password.as_str()).filter(|p| !p.is_empty());
            let client = opencode_client(server.address, secret);
            let session_id = open_session(
                &client,
                launch.session_id,
                launch.thread_id,
                &cwd,
                launch.config,
            )?;
            let database = (env != &config.env)
                .then(|| env.get("OPENCODE_DB").cloned())
                .flatten();
            Ok((server, companion, session_id, database))
        })?;
    // Subscribed before the TUI opens, so none of its states is missed.
    let watch = watch(&server, &session_id);
    let password = server.password.unwrap_or_default();
    let secret = Some(password.as_str()).filter(|p| !p.is_empty());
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
    let mut env = BTreeMap::from([("OPENCODE_PASSWORD".to_owned(), password)]);
    env.extend(database.map(|database| ("OPENCODE_DB".to_owned(), database)));
    Ok(PreparedTerminal {
        session_id,
        args: vec!["--server".to_owned(), server.url],
        env,
        companion,
        watch,
    })
}

/// Follow what the server announces about `session` until the server stops.
/// `None` when its events cannot be read; the screen then tells the state.
fn watch(server: &OpenCodeServerProcess, session: &str) -> Option<TerminalWatchFn> {
    let password = server.password.as_deref().unwrap_or_default();
    let secret = Some(password).filter(|p| !p.is_empty());
    let client = opencode_client(server.address, secret).with_timeout(OPENCODE_SSE_TIMEOUT);
    let stream = client
        .subscribe_events()
        .map_err(|error| eprintln!("[opencode] terminal states are not followed: {error}"))
        .ok()?;
    let session = session.to_owned();
    let mut feed = OpenCodeEventFeed {
        client,
        stream,
        session: session.clone(),
        delivered: Delivered::default(),
        queued: VecDeque::new(),
        repair: reconcile(OpenCodeApi::new(&server.url, password)?, session.clone()),
        stopped: Arc::default(),
        server_exited: Arc::clone(&server.exited),
    };
    Some(Box::new(move |report: TerminalReport| {
        let follower = thread::Builder::new()
            .name("opencode-terminal-status".to_owned())
            .spawn(move || {
                let mut requests = Requests::default();
                while let Some((name, envelope)) = feed.next() {
                    let kind = envelope["type"]
                        .as_str()
                        .or(name.as_deref())
                        .unwrap_or_default();
                    let data = envelope.get("data").unwrap_or(&envelope);
                    if let Some(state) = requests.read(&session, kind, data) {
                        report(state);
                    }
                }
            });
        if let Err(error) = follower {
            eprintln!("[opencode] terminal states are not followed: {error}");
        }
    }))
}

/// Not the server's: the requests noted before a gap are about to be listed anew.
const RECONNECTED: &str = "poracode.reconnected";

/// What the server holds for `session` after a gap in its events.
fn reconcile(api: OpenCodeApi, session: String) -> Repair {
    Box::new(move |_| {
        let snapshot = match read_snapshot(&api, &session, &[]) {
            Ok(snapshot) => snapshot,
            Err(error) => {
                eprintln!("[opencode] the terminal state was not reconciled: {error}");
                return Default::default();
            }
        };
        let event = |kind: &str, data: Value| json!({"type": kind, "data": data});
        let mut events = vec![event(RECONNECTED, json!({"sessionID": session}))];
        let status = if snapshot.active { "busy" } else { "idle" };
        events.push(event(
            "session.status",
            json!({"sessionID": session, "status": {"type": status}}),
        ));
        let permissions = snapshot.permissions.into_iter();
        events.extend(permissions.map(|permission| event("permission.asked", permission)));
        let forms = snapshot.forms.into_iter();
        events.extend(forms.map(|form| event("form.created", json!({"form": form}))));
        (events, Vec::new())
    })
}

/// The requests the session is waiting on.
#[derive(Default)]
struct Requests {
    permissions: HashSet<String>,
    forms: HashSet<String>,
}

impl Requests {
    fn waiting(&self) -> Option<TerminalState> {
        if !self.permissions.is_empty() {
            return Some(NEEDS_APPROVAL);
        }
        (!self.forms.is_empty()).then_some(NEEDS_REPLY)
    }

    /// The state an event of `session` leaves the thread in, if it says.
    fn read(&mut self, session: &str, kind: &str, data: &Value) -> Option<TerminalState> {
        let of = data["sessionID"]
            .as_str()
            .or_else(|| data["form"]["sessionID"].as_str());
        if of != Some(session) {
            return None;
        }
        match kind {
            "permission.asked" => {
                self.permissions.insert(data["id"].as_str()?.to_owned());
                self.waiting()
            }
            "form.created" => {
                self.forms.insert(data["form"]["id"].as_str()?.to_owned());
                self.waiting()
            }
            "permission.replied" => self
                .permissions
                .remove(data["requestID"].as_str()?)
                .then(|| self.waiting().unwrap_or(WORKING)),
            "form.replied" | "form.cancelled" => self
                .forms
                .remove(data["id"].as_str()?)
                .then(|| self.waiting().unwrap_or(WORKING)),
            "session.execution.started" => Some(WORKING),
            // A turn that broke off takes its requests with it.
            "session.execution.failed" | "session.execution.interrupted" => {
                *self = Self::default();
                Some(IDLE)
            }
            "session.execution.succeeded" | "session.idle" => Some(self.waiting().unwrap_or(IDLE)),
            "session.status" => Some(self.waiting().unwrap_or(
                if data["status"]["type"] == "idle" {
                    IDLE
                } else {
                    WORKING
                },
            )),
            RECONNECTED => {
                *self = Self::default();
                None
            }
            _ => None,
        }
    }
}

/// Create or find the session, then set its model and agent.
fn open_session(
    client: &OpenCodeClient,
    saved: Option<&str>,
    thread_id: &str,
    cwd: &str,
    config: &Value,
) -> Result<String, legacy::AttachError> {
    let session = match saved {
        Some(id) => client.get_session(id).map_err(|error| legacy::AttachError {
            missing_session: legacy::is_missing_session(&error, id),
            message: format!(
                "OpenCode session {id} was not found. Resume cannot start a replacement conversation: {error}"
            ),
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

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn server_events_of_the_session_tell_the_thread_state() {
        let mut requests = Requests::default();
        let mut read = |kind: &str, mut data: Value| {
            if data["sessionID"].is_null() && data["form"].is_null() {
                data["sessionID"] = json!("s");
            }
            requests.read("s", kind, &data)
        };
        let form = json!({"form": {"id": "frm", "sessionID": "s"}});
        assert_eq!(read("session.execution.started", json!({})), Some(WORKING));
        assert_eq!(read("form.created", form.clone()), Some(NEEDS_REPLY));
        // A permission is what the thread waits on first.
        assert_eq!(
            read("permission.asked", json!({"id": "per"})),
            Some(NEEDS_APPROVAL)
        );
        assert_eq!(read("form.created", form.clone()), Some(NEEDS_APPROVAL));
        assert_eq!(read("session.idle", json!({})), Some(NEEDS_APPROVAL));
        assert_eq!(
            read("permission.replied", json!({"requestID": "per"})),
            Some(NEEDS_REPLY)
        );
        assert_eq!(
            read("permission.replied", json!({"requestID": "per"})),
            None
        );
        assert_eq!(read("form.replied", json!({"id": "frm"})), Some(WORKING));
        assert_eq!(read("session.execution.succeeded", json!({})), Some(IDLE));
        assert_eq!(read("form.created", form), Some(NEEDS_REPLY));
        assert_eq!(read("session.execution.interrupted", json!({})), Some(IDLE));
        assert_eq!(
            read("session.status", json!({"status": {"type": "busy"}})),
            Some(WORKING)
        );
        assert_eq!(
            read("permission.asked", json!({"id": "x", "sessionID": "other"})),
            None
        );
        assert_eq!(read("session.text.delta", json!({"delta": "hi"})), None);
    }
}
