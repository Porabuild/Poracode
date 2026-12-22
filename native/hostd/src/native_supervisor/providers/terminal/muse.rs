use super::{TerminalArgv, TerminalLaunchRequest, TerminalProvider};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider { argv };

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
