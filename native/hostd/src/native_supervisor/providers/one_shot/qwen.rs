use super::{OneShotCall, OneShotCommand, OneShotProvider, TitleModel};

pub(super) const PROVIDER: OneShotProvider = OneShotProvider {
    title: Some(TitleModel {
        model: "qwen3.8-flash",
        effort: "",
    }),
    resume: Some(|session| vec!["--resume".to_owned(), session.to_owned()]),
    ..OneShotProvider::command(Some("qwen3.8-max"), command)
};

fn command(call: &OneShotCall<'_>) -> Result<OneShotCommand, String> {
    Ok(OneShotCommand::new([
        "-p",
        call.prompt,
        "--model",
        call.model,
        "--approval-mode",
        "plan",
    ]))
}
