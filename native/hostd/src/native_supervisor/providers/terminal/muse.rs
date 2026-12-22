use super::session::{entries_at_depth, is_uuid, name, read_text_prefix};
use super::{
    SessionIds, SessionScope, SessionStore, StoredSession, TerminalArgv, TerminalLaunchRequest,
    TerminalProvider, TerminalSession,
};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Stored(SessionStore { list, claim }),
    invalid_resume: &[],
};

/// Models with a verified contributor (training-data) variant. The TUI cannot
/// retry a rejected turn, so any other model stays Standard.
const CONTRIBUTOR_MODELS: [&str; 4] = [
    "muse-spark-1.3",
    "muse-spark-1.2",
    "muse-wonder-1.0",
    "muse-wonder-full-1.0",
];

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    let opted_in = request.agent_settings["allowModelTraining"] == true;
    let model = request.model().unwrap_or_default();
    let standard = model
        .strip_suffix("-contributor")
        .filter(|_| model.starts_with("muse-"))
        .unwrap_or(model);
    let contributor = opted_in && CONTRIBUTOR_MODELS.contains(&standard);
    // Without consent a saved contributor alias is downgraded.
    let model = if contributor { model } else { standard };
    if let TerminalSession::Resume(id) = request.session {
        launch.push(&["resume", id]);
    }
    launch.push(&["--trust-workspace"]);
    launch.flag("--model", Some(model).filter(|model| !model.is_empty()));
    launch.flag("--reasoning-effort", request.effort());
    match request.approval_policy() {
        Some("bypassPermissions" | "yolo") => launch.push(&["--yolo"]),
        Some("read-only") => launch.push(&["--permission-profile", ":read-only"]),
        Some(policy @ ("untrusted" | "on-request" | "never")) => {
            launch.push(&["--approval-mode", policy]);
        }
        _ => {}
    }
    // Always explicit, so an inherited value can never opt a thread in.
    launch.set_env("MUSE_CONTRIBUTOR_MODE", if contributor { "1" } else { "0" });
    launch
}

/// Sessions live in `sessions/YYYY/MM/DD/<id>/`; nested sub-agent sessions are
/// deeper and never listed.
fn list(scope: &SessionScope) -> Result<Vec<StoredSession>, String> {
    let Some(data) = scope.dir("XDG_DATA_HOME", ".local/share") else {
        return Ok(Vec::new());
    };
    let mut sessions = entries_at_depth(&data.join("muse/sessions"), 4)?;
    sessions.retain(|entry| entry.path.is_dir() && is_uuid(name(&entry.path)));
    Ok(sessions)
}

fn claim(scope: &SessionScope, session: &StoredSession) -> Option<String> {
    let log = read_text_prefix(&session.path.join("session.jsonl"), 512_000)?;
    log.lines()
        .filter(|line| line.contains("\"runtime.session.metadata\""))
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .find(|line| line["payload_type"] == "runtime.session.metadata")
        .filter(|line| {
            line["payload"]["record"]["workspace_root"]
                .as_str()
                .is_some_and(|root| scope.is_cwd(root))
        })
        .map(|_| name(&session.path).to_owned())
}
