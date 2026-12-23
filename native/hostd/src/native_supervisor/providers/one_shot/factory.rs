use super::{OneShotCall, OneShotCommand, OneShotProvider, TitleModel};

pub(super) const PROVIDER: OneShotProvider = OneShotProvider {
    title: Some(TitleModel {
        model: "auto",
        effort: "",
    }),
    effort: true,
    ..OneShotProvider::command(Some("auto"), command)
};

fn command(call: &OneShotCall<'_>) -> Result<OneShotCommand, String> {
    let mut command = OneShotCommand::new(["exec", "--output-format", "text"]);
    command.flag("--model", Some(call.model));
    command.flag("--reasoning-effort", call.effort);
    command.stdin = call.prompt.to_owned();
    Ok(command)
}
