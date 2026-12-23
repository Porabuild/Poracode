use super::{OneShotCall, OneShotCommand, OneShotProvider};

pub(super) const PROVIDER: OneShotProvider =
    OneShotProvider::command(Some("gemini-3.8-flash"), command);

fn command(call: &OneShotCall<'_>) -> Result<OneShotCommand, String> {
    Ok(OneShotCommand::new([
        "-p",
        call.prompt,
        "--model",
        call.model,
        "--skip-trust",
    ]))
}
