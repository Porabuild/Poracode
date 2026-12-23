use poracode_supervisor::muse_client::MUSE_CONTRIBUTOR_MODE_ENV;

use super::{OneShotCall, OneShotCommand, OneShotProvider, TitleModel};

pub(super) const PROVIDER: OneShotProvider = OneShotProvider {
    title: Some(TitleModel {
        model: "muse-spark-1.3",
        effort: "high",
    }),
    effort: true,
    ..OneShotProvider::command(Some("muse-spark-1.3"), command)
};

fn command(call: &OneShotCall<'_>) -> Result<OneShotCommand, String> {
    // Utility prompts are never offered for model training.
    let model = call
        .model
        .strip_suffix("-contributor")
        .filter(|_| call.model.starts_with("muse-"))
        .unwrap_or(call.model);
    let mut command = OneShotCommand::new([
        "exec",
        "--no-session-log",
        "--trust-workspace",
        "--disable-write",
        "--disable-shell",
        "--user-input-auto-resolve",
        "--model",
        model,
    ]);
    command.flag("--reasoning-effort", call.effort);
    command.push([call.prompt]);
    command
        .env
        .insert(MUSE_CONTRIBUTOR_MODE_ENV.to_owned(), "0".to_owned());
    Ok(command)
}
