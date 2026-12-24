use super::{OneShotCall, OneShotCommand, OneShotProvider, TitleModel};

pub(super) const PROVIDER: OneShotProvider = OneShotProvider {
    title: Some(TitleModel {
        model: "swe-1-6-fast",
        effort: "",
    }),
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
