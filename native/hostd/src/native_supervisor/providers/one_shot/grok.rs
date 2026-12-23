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

/// Grok has no fast switch: the fast tier is a sibling model.
const FAST_SUFFIX: &str = "-build-fast";

fn command(call: &OneShotCall<'_>) -> Result<OneShotCommand, String> {
    let standard = call.model.strip_suffix(FAST_SUFFIX).unwrap_or(call.model);
    let model = match call.fast {
        Some(true) => format!("{standard}{FAST_SUFFIX}"),
        Some(false) => standard.to_owned(),
        None => call.model.to_owned(),
    };
    let mut command = OneShotCommand::new(["--no-auto-update", "-p", call.prompt, "-m", &model]);
    command.flag("--reasoning-effort", call.effort);
    // Keys inherited from other tools must not override the Grok sign-in.
    for key in ["CURSOR_API_KEY", "GROK_BUILD_API_KEY", "CURSOR_AUTH_TOKEN"] {
        command.env.insert(key.to_owned(), String::new());
    }
    Ok(command)
}
