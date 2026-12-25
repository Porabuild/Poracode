use super::super::grok_acp::fast_model;
use super::{OneShotCall, OneShotCommand, OneShotProvider, TitleModel};

pub(super) const PROVIDER: OneShotProvider = OneShotProvider {
    title: Some(TitleModel {
        model: "grok-4.5",
        effort: "",
    }),
    effort: true,
    fast: true,
    ..OneShotProvider::command(Some("grok-4.6"), command)
};

fn command(call: &OneShotCall<'_>) -> Result<OneShotCommand, String> {
    let model = fast_model(call.model, call.fast);
    let mut command = OneShotCommand::new(["--no-auto-update", "-p", call.prompt, "-m", &model]);
    command.flag("--reasoning-effort", call.effort);
    // Keys inherited from other tools must not override the Grok sign-in.
    for key in ["CURSOR_API_KEY", "GROK_BUILD_API_KEY", "CURSOR_AUTH_TOKEN"] {
        command.env.insert(key.to_owned(), String::new());
    }
    Ok(command)
}
