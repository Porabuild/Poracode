use super::{OneShotCall, OneShotCommand, OneShotProvider};

pub(super) const PROVIDER: OneShotProvider = OneShotProvider {
    implicit_model: true,
    effort: true,
    detached: true,
    resume: Some(|session| vec!["--conversation".to_owned(), session.to_owned()]),
    ..OneShotProvider::command(None, command)
};

fn command(call: &OneShotCall<'_>) -> Result<OneShotCommand, String> {
    let mut command = OneShotCommand {
        args: super::super::terminal::antigravity_model_args(call.model, call.effort),
        ..OneShotCommand::default()
    };
    command.push(["-p", call.prompt]);
    Ok(command)
}
