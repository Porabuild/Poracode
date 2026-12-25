use super::{OneShotCall, OneShotCommand, OneShotProvider};

pub(super) const PROVIDER: OneShotProvider = OneShotProvider {
    effort: true,
    text_only: true,
    ..OneShotProvider::command(None, command)
};

fn command(call: &OneShotCall<'_>) -> Result<OneShotCommand, String> {
    let mut command = OneShotCommand::new(["--model", call.model]);
    command.flag(
        "--thinking",
        call.effort.filter(|effort| {
            ["off", "minimal", "low", "medium", "high", "xhigh", "max"].contains(effort)
        }),
    );
    command.push([
        "--no-session",
        "--no-tools",
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "-p",
        call.prompt,
    ]);
    Ok(command)
}
