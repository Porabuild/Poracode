use super::{OneShotCall, OneShotCommand, OneShotProvider, TitleModel};

pub(super) const PROVIDER: OneShotProvider = OneShotProvider {
    title: Some(TitleModel {
        model: "kimi-code/kimi-for-coding",
        effort: "",
    }),
    ..OneShotProvider::command(Some("kimi-code/kimi-for-coding"), command)
};

fn command(call: &OneShotCall<'_>) -> Result<OneShotCommand, String> {
    Ok(OneShotCommand::new([
        "-p",
        call.prompt,
        "-m",
        call.model,
        "--output-format",
        "text",
    ]))
}
