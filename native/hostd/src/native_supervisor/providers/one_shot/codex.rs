use super::{OneShotCall, OneShotCommand, OneShotProvider, TitleModel};

pub(super) const PROVIDER: OneShotProvider = OneShotProvider {
    title: Some(TitleModel {
        model: "gpt-5.6-luna",
        effort: "low",
    }),
    effort: true,
    fast: true,
    ..OneShotProvider::command(Some("gpt-5.5"), command)
};

fn command(call: &OneShotCall<'_>) -> Result<OneShotCommand, String> {
    let mut command = OneShotCommand::new([
        "exec",
        "--skip-git-repo-check",
        "--sandbox",
        "read-only",
        "-m",
        call.model,
    ]);
    if let Some(effort) = call.effort {
        command.push(["-c", &format!("model_reasoning_effort=\"{effort}\"")]);
    }
    if call.fast == Some(true) {
        command.push(["-c", "service_tier=\"fast\""]);
    }
    command.push(["-"]);
    command.stdin = call.prompt.to_owned();
    Ok(command)
}
