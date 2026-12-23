use super::{OneShotCall, OneShotCommand, OneShotProvider};

pub(super) const PROVIDER: OneShotProvider = OneShotProvider {
    effort: true,
    resume: Some(|session| vec![format!("--resume={session}")]),
    ..OneShotProvider::command(Some(""), command)
};

fn command(call: &OneShotCall<'_>) -> Result<OneShotCommand, String> {
    // Print mode needs the blanket allow to run unattended; the denials win
    // over it.
    let mut command = OneShotCommand::new([
        "-p",
        call.prompt,
        "-s",
        "--allow-all-tools",
        "--deny-tool",
        "shell",
        "--deny-tool",
        "write",
    ]);
    command.flag("--model", Some(call.model));
    command.flag("--effort", call.effort);
    Ok(command)
}
