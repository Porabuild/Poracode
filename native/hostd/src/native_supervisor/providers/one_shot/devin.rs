use super::{OneShotCall, OneShotCommand, OneShotProvider};

pub(super) const PROVIDER: OneShotProvider = OneShotProvider {
    detached: true,
    ..OneShotProvider::command(Some("swe-1-6-fast"), command)
};

fn command(call: &OneShotCall<'_>) -> Result<OneShotCommand, String> {
    Ok(OneShotCommand::new([
        "--respect-workspace-trust",
        "false",
        "--model",
        call.model,
        "-p",
        call.prompt,
    ]))
}
