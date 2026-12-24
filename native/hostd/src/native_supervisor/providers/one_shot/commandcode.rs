use super::{OneShotCall, OneShotCommand, OneShotProvider};

pub(super) const PROVIDER: OneShotProvider = OneShotProvider {
    implicit_model: true,
    effort: true,
    ..OneShotProvider::command(None, command)
};

fn command(call: &OneShotCall<'_>) -> Result<OneShotCommand, String> {
    let mut command = OneShotCommand::new(["--trust", "--skip-onboarding", "--no-session"]);
    // `default` is the picker's name for leaving the choice to the CLI.
    command.flag(
        "--model",
        Some(call.model).filter(|model| *model != "default"),
    );
    command.flag("--effort", call.effort);
    command.push(["-p", call.prompt]);
    Ok(command)
}
