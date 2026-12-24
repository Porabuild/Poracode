use std::sync::LazyLock;

use regex::{RegexSet, RegexSetBuilder};
use serde_json::{Value, json};

use super::session::{entries, name, read_prefix};
use super::{
    Composer, LaunchPrompt, NO_DISTRO_BROWSER, SessionIds, SessionScope, SessionStore,
    StoredSession, TerminalArgv, TerminalLaunchRequest, TerminalProvider, TerminalSession,
    TerminalStatus, WslMcp, status::StatusRule, status::approval, status::idle, status::reply,
    status::working,
};
use crate::native_supervisor::detection::providers::antigravity::orchestrator_planner;

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Stored(SessionStore { list, claim }),
    invalid_resume: &[
        "conversationnotfound",
        "invalidconversation",
        "nosuchconversation",
    ],
    attach: None,
    prepare: None,
    executable: None,
    wsl_env: None,
    wsl_defaults: NO_DISTRO_BROWSER,
    wsl_mcp: WslMcp::None,
    status: TerminalStatus {
        rules: STATUS,
        screen_config: Some(screen_config),
        ..TerminalStatus::NONE
    },
    takes_hooks: false,
    user_hooks: None,
    launch_prompt: LaunchPrompt::Argument(&["--prompt-interactive"]),
    composer: Composer::DEFAULT,
};

/// Display names saved by older builds, with the slug `--model` expects.
const KNOWN_MODELS: [(&str, &str); 6] = [
    ("Gemini 3.6 Flash", "gemini-3.6-flash"),
    ("Gemini 3.5 Flash", "gemini-3.5-flash"),
    ("Gemini 3.1 Pro", "gemini-3.1-pro"),
    ("Claude Sonnet 4.6", "claude-sonnet-4-6"),
    ("Claude Opus 4.6", "claude-opus-4-6-thinking"),
    ("GPT-OSS 120B", "gpt-oss-120b"),
];

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    if let TerminalSession::Resume(id) = request.session {
        launch.push(&["--conversation", id]);
    }
    launch.options.extend(antigravity_model_args(
        request.model().unwrap_or_default(),
        request.effort(),
    ));
    let mode = if request.plan_mode() {
        Some("plan")
    } else {
        request
            .approval_policy()
            .filter(|policy| matches!(*policy, "accept-edits" | "auto"))
    };
    launch.flag("--mode", mode);
    if matches!(request.approval_policy(), Some("never" | "yolo")) {
        launch.push(&["--dangerously-skip-permissions"]);
    }
    if request.config["sandboxMode"] == "sandbox" {
        launch.push(&["--sandbox"]);
    }
    launch
}

pub(in crate::native_supervisor::providers) fn antigravity_model_args(
    model: &str,
    effort: Option<&str>,
) -> Vec<String> {
    let mut launch = TerminalArgv::default();
    let saved = Some(model).filter(|model| !model.is_empty() && *model != "auto");
    // Older rows carry the effort inside the model as `Name (Effort)`.
    let (model, saved_effort) = match saved.and_then(split_effort) {
        Some((model, effort)) => (Some(model), Some(effort)),
        None => (saved, None),
    };
    let effort = effort.or(saved_effort);
    let slug = model.map(|model| {
        KNOWN_MODELS
            .iter()
            .find(|(name, _)| *name == model)
            .map_or_else(|| slugify(model), |(_, slug)| (*slug).to_owned())
    });
    launch.flag("--model", slug.as_deref());
    let planner = model.zip(effort).and_then(|(model, effort)| {
        let planner = orchestrator_planner(model)?;
        Some((planner, effort))
    });
    // An Orchestrator row has no `--effort`: it is set on its planner, for this
    // session only.
    if let Some((planner, effort)) = planner {
        let chosen = planner
            .efforts
            .iter()
            .find(|candidate| candidate.eq_ignore_ascii_case(effort));
        if let Some(chosen) = chosen {
            let settings = serde_json::json!({
                "orchestrator": {"planner": format!("{} ({chosen})", planner.label)}
            });
            launch.flag("--settings", Some(&settings.to_string()));
        }
        return launch.options;
    }
    // "Thinking" is a name suffix of the Claude models, not an `--effort` value.
    let effort = effort
        .filter(|effort| !effort.eq_ignore_ascii_case("thinking"))
        .map(slugify);
    launch.flag("--effort", effort.as_deref());
    launch.options
}

fn split_effort(model: &str) -> Option<(&str, &str)> {
    let (name, effort) = model.trim().strip_suffix(')')?.rsplit_once(" (")?;
    Some((name.trim(), effort.trim()))
}

fn slugify(value: &str) -> String {
    value
        .to_ascii_lowercase()
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '.' || c == '_'))
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-")
}

/// The status rules, to tell the CLI's own rows from a reply quoting them.
static STATUS_ROWS: LazyLock<Option<RegexSet>> = LazyLock::new(|| {
    RegexSetBuilder::new(STATUS.iter().map(|rule| rule.pattern))
        .multi_line(true)
        .build()
        .ok()
});

/// Permission modes the footer can show. Any other policy was set at launch.
const FOOTER_POLICIES: [&str; 3] = ["default", "accept-edits", "auto"];

/// Follow the footer's `mode · Model · effort` after a switch inside the CLI.
fn screen_config(screen: &str, capabilities: &Value, config: &Value) -> Option<Value> {
    if !STATUS_ROWS.as_ref()?.is_match(screen) {
        return None;
    }
    let models = capabilities["models"].as_array()?;
    let model_of = |segment: &str| {
        let segment = segment.to_lowercase();
        models.iter().find_map(|model| {
            let named = [&model["id"], &model["label"]]
                .into_iter()
                .filter_map(Value::as_str)
                .map(str::to_lowercase)
                .any(|name| {
                    segment
                        .strip_prefix(&name)
                        .is_some_and(|rest| rest.is_empty() || rest.starts_with(" ("))
                });
            model["id"].as_str().filter(|_| named)
        })
    };
    // The footer closes the screen; higher rows are conversation.
    let (segments, at, model) = screen
        .split(['\r', '\n'])
        .filter(|line| !line.is_empty())
        .rev()
        .take(6)
        .find_map(|line| {
            let segments: Vec<&str> = line
                .split(" · ")
                .map(str::trim)
                .filter(|segment| !segment.is_empty())
                .collect();
            let (at, model) = segments
                .iter()
                .enumerate()
                .find_map(|(at, segment)| Some((at, model_of(segment)?)))?;
            Some((segments, at, model))
        })?;
    let mut next = config.as_object()?.clone();
    let efforts = capabilities["modelEfforts"][model]
        .as_array()
        .map_or(&[][..], Vec::as_slice);
    if config["model"] != model {
        next.insert("model".to_owned(), json!(model));
        if efforts.is_empty() {
            next.remove("effort");
        }
    }
    let effort = segments[at + 1..].iter().find_map(|segment| {
        efforts
            .iter()
            .filter_map(Value::as_str)
            .find(|effort| effort.eq_ignore_ascii_case(segment))
    });
    if let Some(effort) = effort {
        next.insert("effort".to_owned(), json!(effort));
    }
    let shown = |mode: &str| {
        segments[..at]
            .iter()
            .any(|segment| segment.eq_ignore_ascii_case(mode))
    };
    let mode = ["plan", "accept-edits", "auto"]
        .into_iter()
        .find(|mode| shown(mode))
        .or((at == 0).then_some("default"));
    if let Some(mode) = mode {
        if mode == "plan" {
            next.insert("mode".to_owned(), json!("plan"));
        } else if config["mode"] == "plan" {
            next.remove("mode");
        }
        let policy = if mode == "plan" { "default" } else { mode };
        let current = config["approvalPolicy"].as_str().unwrap_or("default");
        if policy != current && FOOTER_POLICIES.contains(&current) {
            next.insert("approvalPolicy".to_owned(), json!(policy));
        }
    }
    let next = Value::Object(next);
    (next != *config).then_some(next)
}

/// One `.db` or `.pb` file per conversation.
fn list(scope: &SessionScope) -> Result<Vec<StoredSession>, String> {
    let Some(home) = scope.home() else {
        return Ok(Vec::new());
    };
    let mut conversations = entries(&home.join(".gemini/antigravity-cli/conversations"))?;
    conversations.retain(|entry| {
        let name = name(&entry.path);
        name.ends_with(".db") || name.ends_with(".pb")
    });
    Ok(conversations)
}

/// The conversation records its project as a `file://` URI. Fresh writes may
/// still be in the write-ahead log.
fn claim(scope: &SessionScope, session: &StoredSession) -> Option<String> {
    let mut wal = session.path.clone().into_os_string();
    wal.push("-wal");
    let workspace = [session.path.clone(), wal.into()]
        .iter()
        .find_map(|file| workspace_uri(&read_prefix(file, 8 << 20)?))?;
    // `file:///C:/x` leaves `/C:/x`.
    let path = workspace
        .strip_prefix('/')
        .filter(|path| path.as_bytes().get(1) == Some(&b':'))
        .unwrap_or(&workspace);
    let id = name(&session.path).rsplit_once('.')?.0;
    scope.is_cwd(path).then(|| id.to_owned())
}

/// The URI is a protobuf string, so its length precedes it. That tells the
/// workspace field apart from a URI quoted in the conversation.
fn workspace_uri(bytes: &[u8]) -> Option<String> {
    const SCHEME: &[u8] = b"file://";
    let mut unframed = None;
    for start in 0..bytes.len().saturating_sub(SCHEME.len()) {
        if !bytes[start..].starts_with(SCHEME) {
            continue;
        }
        let length = bytes[start..]
            .iter()
            .take_while(|byte| (0x20..=0x7e).contains(*byte))
            .count();
        let value = String::from_utf8_lossy(&bytes[start + SCHEME.len()..start + length]);
        let framed = if length < 0x80 {
            bytes[..start].ends_with(&[0x0a, length as u8])
        } else {
            let low = (length & 0x7f) as u8 | 0x80;
            bytes[..start].ends_with(&[0x0a, low, (length >> 7) as u8])
        };
        if framed {
            return Some(value.into_owned());
        }
        unframed.get_or_insert_with(|| value.into_owned());
    }
    unframed
}

const STATUS: &[StatusRule] = &[
    reply(
        "antigravity-action-required",
        40,
        r"(?i)✋\s+Action Required",
    ),
    reply("antigravity-needs-reply-select", 40, "(?i)Enter to select"),
    approval(
        "antigravity-needs-approval",
        40,
        r"(?i)\[y/n\]|\(y/N\)|Allow\s+.*\?|Do you want to proceed|Continue\?",
    ),
    working(
        "antigravity-working-spinner",
        30,
        r"^[^\S\r\n]*[⣷⣯⣟⡿⢿⣻⣽⣾](?:\s|$)",
    ),
    working(
        "antigravity-working-label",
        30,
        r"(?i)✦\s+Working|⚙\s+Working",
    ),
    working("antigravity-working-cancel", 30, r"(?i)\(esc to cancel"),
    idle("antigravity-idle-ready", 10, r"(?i)◇\s+Ready"),
    idle("antigravity-idle-prompt", 5, r"^\s*>\s*$"),
    idle("antigravity-idle-shortcuts", 5, r"(?i)\?\s+for shortcuts"),
];
