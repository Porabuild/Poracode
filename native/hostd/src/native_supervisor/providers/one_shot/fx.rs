use super::{OneShotCall, OneShotCommand, OneShotProvider};

pub(super) const PROVIDER: OneShotProvider = OneShotProvider {
    implicit_model: true,
    effort: true,
    fast: true,
    ..OneShotProvider::command(None, command)
};

fn command(call: &OneShotCall<'_>) -> Result<OneShotCommand, String> {
    let mut command = OneShotCommand::new(["ask", "--no-save"]);
    command.flag("--model", Some(call.model));
    command.flag("--effort", call.effort);
    match call.fast {
        Some(true) => command.push(["--fast"]),
        Some(false) => command.push(["--no-fast"]),
        None => {}
    }
    command.stdin = call.prompt.to_owned();
    command
        .env
        .insert("FX_PERMISSION_MODE".to_owned(), "ask".to_owned());
    Ok(command)
}
