use super::{OneShotCall, OneShotCommand, OneShotProvider, TitleModel};

pub(super) const PROVIDER: OneShotProvider = OneShotProvider {
    title: Some(TitleModel {
        model: "gemini-3.1-flash-lite",
        effort: "",
    }),
    resume: Some(|session| vec!["--resume".to_owned(), session.to_owned()]),
    ..OneShotProvider::command(Some("gemini-3.8-flash"), command)
};

fn command(call: &OneShotCall<'_>) -> Result<OneShotCommand, String> {
    Ok(OneShotCommand::new([
        "-p",
        call.prompt,
        "--model",
        call.model,
        "--skip-trust",
    ]))
}
