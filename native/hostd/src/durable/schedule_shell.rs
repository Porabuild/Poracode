//! Runs a schedule's shell command in its prepared folder. The shell belongs to
//! the terminal service; its exit reaches the run as a thread event.

use crate::native_supervisor::detection::capabilities::strip_ansi;
use crate::native_supervisor::terminal::{ProjectScript, ShellExit, utf16_tail};

use super::schedule_launch::{LaunchError, thread_location};
use super::schedule_turn::Outcome;
use super::*;

const SHELL_ID_PREFIX: &str = "shell:automation-";
/// UTF-16 units of output kept with a run: the end, where failures are.
const MAX_OUTPUT_UNITS: usize = 8_000;
/// Wide enough that few programs wrap or shorten their output.
const COLUMNS: u16 = 200;

/// The shell of one run, in place of a conversation's thread id.
pub(super) fn shell_id(run_id: &str) -> String {
    format!("{SHELL_ID_PREFIX}{run_id}")
}

pub(super) fn is_shell_id(thread_id: &str) -> bool {
    thread_id.starts_with(SHELL_ID_PREFIX)
}

fn marker(shell_id: &str) -> String {
    shell_id.replace(':', "-")
}

impl DurableServices {
    pub(super) fn start_schedule_shell(
        &self,
        task: &Value,
        project: &Value,
        shell_id: &str,
        exit: &ShellExit,
        link: &Value,
    ) -> Result<(), LaunchError> {
        let native = self
            .native_supervisor
            .as_ref()
            .ok_or_else(|| LaunchError::configuration("This host cannot run shell automations."))?;
        let request = json!({
            "shellId": shell_id,
            "projectLocation": thread_location(project, link),
            "worktreePath": link["worktreePath"],
            "windowsShellRuntime": "powershell",
            "initialSize": { "cols": COLUMNS, "rows": 30 },
        });
        let script = ProjectScript::Automation {
            command: task["prompt"].as_str().unwrap_or_default(),
            marker: &marker(shell_id),
            exit,
        };
        native
            .terminal()
            .start_shell(&request, Some(script))
            .map_err(LaunchError::launch)
    }

    /// What the run's command printed, in the form of a run's result items.
    pub(super) fn schedule_shell_items(&self, shell_id: &str) -> Value {
        let Some(native) = &self.native_supervisor else {
            return Value::Null;
        };
        let snapshot = native.terminal().read_terminal_snapshot(shell_id);
        let output = command_output(
            snapshot["data"].as_str().unwrap_or_default(),
            &marker(shell_id),
            snapshot["fromCursor"].as_u64().is_some_and(|from| from > 0),
        );
        if output.is_empty() {
            Value::Null
        } else {
            json!({ "summary": output })
        }
    }

    /// Returns false when the command may still be running.
    pub(super) fn stop_schedule_shell(&self, shell_id: &str) -> bool {
        let Some(native) = &self.native_supervisor else {
            return true;
        };
        match native.terminal().close_shell(shell_id) {
            Ok(closed) => closed != Some(false),
            Err(error) => {
                eprintln!("poracode-hostd: could not stop a shell automation: {error}");
                false
            }
        }
    }
}

/// How a run whose shell is gone ended.
pub(super) fn shell_outcome(exit: &ShellExit) -> Outcome {
    match exit.get() {
        Some(Some(0)) => Outcome::new("succeeded", None, None),
        Some(Some(code)) => Outcome::new(
            "failed",
            Some(&format!("The command exited with code {code}.")),
            Some("command-failed"),
        ),
        _ => Outcome::new(
            "interrupted",
            Some("The command stopped before it finished."),
            Some("command-stopped"),
        ),
    }
}

/// The readable end of what followed the last `marker` line. The terminal keeps
/// a limited tail, so long output has pushed the marker out of a `cut` one.
fn command_output(raw: &str, marker: &str, cut: bool) -> String {
    let text = strip_ansi(raw).replace("\r\n", "\n");
    let output = match text.rsplit_once(marker) {
        Some((_, output)) => output,
        None if cut => &text,
        // Startup files can print anything; it is not the command's output.
        None => return String::new(),
    };
    let lines: Vec<&str> = output
        .lines()
        // A progress line rewrites itself; its last state is what a reader saw.
        .map(|line| line.trim_end_matches('\r'))
        .map(|line| line.rsplit_once('\r').map_or(line, |(_, last)| last))
        .map(str::trim_end)
        .collect();
    let output = lines.join("\n");
    let output = utf16_tail(output.trim_end_matches('\n'), MAX_OUTPUT_UNITS);
    // Trimmed last: the cut can fall just before a line break.
    output.trim_start_matches('\n').to_owned()
}

#[cfg(test)]
mod tests;
