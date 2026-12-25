//! Saved project scripts run by a shell that the host starts for them.
//!
//! Only a saved host project script or a saved automation may supply these
//! arguments. Never derive them from a remote `startShell` payload or write them
//! into a later PTY.

use std::sync::{Arc, OnceLock};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;

use super::ProjectLocation;

/// The status a script's shell ended with, written once when it exits.
pub(crate) type ShellExit = Arc<OnceLock<Option<i32>>>;

/// A saved project script a shell is started to run.
#[derive(Clone, Copy)]
pub(crate) enum ProjectScript<'a> {
    /// A failure stays on screen for the user to act on.
    Setup(&'a str),
    /// Ends either way; the caller waits for it.
    Cleanup(&'a str),
    /// A saved project action. Ends with the script's own status, which is
    /// written to the given slot.
    Action(&'a str, &'a ShellExit),
    /// A saved automation's command, run as written with nobody at the terminal.
    /// Prints `marker` on its own line first, so that what the shell's startup
    /// files print can be told apart from the command's output.
    Automation {
        command: &'a str,
        marker: &'a str,
        exit: &'a ShellExit,
    },
}

impl<'a> ProjectScript<'a> {
    fn text(self) -> &'a str {
        match self {
            Self::Setup(text) | Self::Cleanup(text) | Self::Action(text, _) => text,
            Self::Automation { command, .. } => command,
        }
    }

    pub(super) fn exit_slot(self) -> Option<ShellExit> {
        match self {
            Self::Action(_, exit) | Self::Automation { exit, .. } => Some(Arc::clone(exit)),
            Self::Setup(_) | Self::Cleanup(_) => None,
        }
    }
}

/// The lines of a saved script that run something.
pub(crate) fn script_lines(script: &str) -> Vec<&str> {
    script
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .collect()
}

/// The last `max` UTF-16 units of `text`, never starting inside a character.
pub(crate) fn utf16_tail(text: &str, max: usize) -> &str {
    let mut units = 0;
    let start = text
        .char_indices()
        .rev()
        .take_while(|(_, character)| {
            units += character.len_utf16();
            units <= max
        })
        .last()
        .map_or(text.len(), |(index, _)| index);
    &text[start..]
}

/// Makes the shell started as `command` run `script`. Returns `false` when the
/// script has nothing to run.
pub(super) fn add_script_args(
    script: ProjectScript<'_>,
    location: &ProjectLocation,
    command: &str,
    args: &mut Vec<String>,
) -> Result<bool, String> {
    let lines = script_lines(script.text());
    if lines.is_empty() {
        return Ok(false);
    }
    let action = matches!(script, ProjectScript::Action(..));
    let stays = matches!(script, ProjectScript::Setup(_));
    // Version managers are set up by the interactive shell's startup files. A
    // setup that fails leaves that shell to the user.
    let run = |shell: &str| {
        if let ProjectScript::Automation {
            command, marker, ..
        } = script
        {
            return bash_automation(command, marker);
        }
        let chain = lines.join(" && ");
        if stays {
            format!("{chain} && exit; exec {shell} -i -l")
        } else if action {
            bash_command(&chain)
        } else {
            chain
        }
    };
    match location {
        ProjectLocation::Windows { .. } => {
            if command.to_ascii_lowercase().ends_with("cmd.exe") {
                return Err(if matches!(script, ProjectScript::Automation { .. }) {
                    "Shell automations require PowerShell.".to_owned()
                } else if action {
                    "Project actions require PowerShell.".to_owned()
                } else {
                    "Worktree setup requires PowerShell.".to_owned()
                });
            }
            if let ProjectScript::Automation {
                command, marker, ..
            } = script
            {
                args.extend([
                    "-NonInteractive".to_owned(),
                    "-Command".to_owned(),
                    powershell_automation(command, marker),
                ]);
                return Ok(true);
            }
            if action {
                args.extend(["-Command".to_owned(), powershell_action(&lines)]);
                return Ok(true);
            }
            let chain = powershell_chain(&lines, "exit 0");
            if stays {
                args.extend(["-NoExit".to_owned(), "-Command".to_owned(), chain]);
            } else {
                args.extend(["-Command".to_owned(), format!("{chain}; exit 1")]);
            }
        }
        ProjectLocation::Wsl { .. } => {
            // The distribution user's own shell, which `--exec` skips.
            args.extend([
                "--exec".into(),
                "/bin/sh".into(),
                "-c".into(),
                r#"SHELL="${SHELL:-/bin/bash}"; export SHELL; exec "$SHELL" -i -l -c "$1""#.into(),
                "sh".into(),
                run(r#""$SHELL""#),
            ]);
        }
        ProjectLocation::Posix { .. } => {
            let shell = single_quoted(command);
            *args = vec!["-i".into(), "-l".into(), "-c".into(), run(&shell)];
        }
    }
    Ok(true)
}

fn single_quoted(value: &str) -> String {
    format!("'{}'", value.replace('\'', r"'\''"))
}

/// The action's command chain under bash, whatever the user's own shell is.
fn bash_command(chain: &str) -> String {
    format!("exec bash -c {}", single_quoted(chain))
}

/// Runs the command as written, stopping at the first failing statement. It is
/// encoded because the shells that pass it on disagree about quoting, and reads
/// no input because nobody is there to answer. The assignment makes a failed
/// decode stop the run; inside `eval` it would pass as an empty command. BusyBox
/// has only the short option.
fn bash_automation(command: &str, marker: &str) -> String {
    let encoded = STANDARD.encode(command);
    format!(
        "exec bash -e -c 'echo {marker}; command=\"$(echo {encoded} | (base64 --decode 2>/dev/null || base64 -d))\"; eval -- \"$command\"' </dev/null"
    )
}

/// Like `bash_automation`. Windows PowerShell and `pwsh` before 7.4 have no
/// setting that stops at a failing program, so there only the last one counts.
fn powershell_automation(command: &str, marker: &str) -> String {
    let encoded = STANDARD.encode(command);
    [
        "$ErrorActionPreference = 'Stop'".to_owned(),
        "$PSNativeCommandUseErrorActionPreference = $true".to_owned(),
        "$global:LASTEXITCODE = 0".to_owned(),
        format!("Write-Host '{marker}'"),
        format!(
            "try {{ Invoke-Expression ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{encoded}'))) }} catch {{ $_ | Out-String | Write-Host -NoNewline; if ($LASTEXITCODE) {{ exit $LASTEXITCODE }}; exit 1 }}"
        ),
        "exit $LASTEXITCODE".to_owned(),
    ]
    .join("; ")
}

/// Runs each line only when the one before it succeeded, then `tail`.
fn powershell_chain(lines: &[&str], tail: &str) -> String {
    lines.iter().rev().fold(tail.to_owned(), |tail, line| {
        format!("{line}; if ($?) {{ {tail} }}")
    })
}

/// Ends PowerShell with the failing program's own status.
fn powershell_action(lines: &[&str]) -> String {
    let guarded = powershell_chain(lines, "$poracodeActionSucceeded = $true");
    [
        "$poracodeActionSucceeded = $false".to_owned(),
        "$global:LASTEXITCODE = 0".to_owned(),
        format!(
            "try {{ {guarded} }} catch {{ $_ | Out-String | Write-Host -NoNewline }} finally {{ if ($poracodeActionSucceeded) {{ exit 0 }}; if ($LASTEXITCODE) {{ exit $LASTEXITCODE }}; exit 1 }}"
        ),
    ]
    .join("; ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_action_runs_under_bash_and_keeps_quotes() {
        let location = ProjectLocation::Posix {
            path: "/repo".to_owned(),
            remote_server_id: None,
        };
        let exit = ShellExit::default();
        let mut args = vec!["-l".to_owned()];
        let script = "# build\n\necho 'a b'\n  make  \n";
        assert_eq!(
            add_script_args(
                ProjectScript::Action(script, &exit),
                &location,
                "/bin/zsh",
                &mut args,
            ),
            Ok(true)
        );
        assert_eq!(
            args,
            ["-i", "-l", "-c", r"exec bash -c 'echo '\''a b'\'' && make'"]
        );
    }

    #[test]
    fn a_windows_action_ends_with_the_failing_status() {
        let location = ProjectLocation::Windows {
            path: r"C:\repo".to_owned(),
            remote_server_id: None,
        };
        let exit = ShellExit::default();
        let script = ProjectScript::Action("one\ntwo", &exit);
        let mut args = Vec::new();
        assert_eq!(
            add_script_args(script, &location, "pwsh.exe", &mut args),
            Ok(true)
        );
        assert_eq!(args[0], "-Command");
        assert!(
            args[1].contains("one; if ($?) { two; if ($?) { $poracodeActionSucceeded = $true } }")
        );
        assert!(args[1].contains("exit $LASTEXITCODE"));
        assert_eq!(
            add_script_args(script, &location, "cmd.exe", &mut Vec::new()),
            Err("Project actions require PowerShell.".to_owned())
        );
    }

    #[test]
    fn an_automation_is_passed_on_encoded_and_stops_at_a_failure() {
        let exit = ShellExit::default();
        let script = ProjectScript::Automation {
            command: "if true; then\n  echo 'a \\\\ b'\nfi",
            marker: "mark-1",
            exit: &exit,
        };
        let posix = ProjectLocation::Posix {
            path: "/repo".to_owned(),
            remote_server_id: None,
        };
        let mut args = Vec::new();
        assert_eq!(
            add_script_args(script, &posix, "/usr/bin/fish", &mut args),
            Ok(true)
        );
        let command = args.last().cloned().unwrap_or_default();
        assert!(command.starts_with("exec bash -e -c 'echo mark-1; "));
        assert!(command.ends_with("</dev/null"));
        assert!(!command.contains("then"));

        let windows = ProjectLocation::Windows {
            path: r"C:\repo".to_owned(),
            remote_server_id: None,
        };
        let mut args = Vec::new();
        assert_eq!(
            add_script_args(script, &windows, "pwsh.exe", &mut args),
            Ok(true)
        );
        assert_eq!(args[..2], ["-NonInteractive", "-Command"]);
        assert!(args[2].contains("$PSNativeCommandUseErrorActionPreference = $true;"));
        assert!(args[2].ends_with("exit $LASTEXITCODE"));
        // Windows allows 32,767 characters, with the shell's own path.
        let marker = format!("shell-automation-{}", uuid::Uuid::nil());
        assert!(powershell_automation(&"\u{ac00}".repeat(8_000), &marker).len() < 32_500);
        assert!(add_script_args(script, &windows, "cmd.exe", &mut Vec::new()).is_err());
    }

    #[cfg(unix)]
    #[test]
    #[allow(clippy::expect_used)]
    fn an_automation_that_cannot_be_decoded_fails() {
        let status = |command: String| {
            std::process::Command::new("bash")
                .args(["-c", &command])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .expect("bash")
                .code()
        };
        let command = bash_automation("exit 7", "mark");
        assert_eq!(status(command.clone()), Some(7));
        // As on a system whose `base64` is missing or has other options.
        let broken = command.replace("base64", "false");
        assert_ne!(status(broken), Some(0));
    }
}
