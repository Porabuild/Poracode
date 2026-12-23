use super::{OneShotCall, OneShotCommand, OneShotProvider};

pub(super) const PROVIDER: OneShotProvider = OneShotProvider::command(Some("auto"), command);

fn command(call: &OneShotCall<'_>) -> Result<OneShotCommand, String> {
    Ok(OneShotCommand::new([
        "-p",
        call.prompt,
        "--model",
        call.model,
        "--permission-mode",
        "plan",
    ]))
}
