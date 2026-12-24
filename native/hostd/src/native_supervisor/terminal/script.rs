//! Saved project scripts run by a shell that the host starts for them.
//!
//! Only a saved host project script may supply these arguments. Never derive
//! them from a remote `startShell` payload or write them into a later PTY.

use std::sync::{Arc, OnceLock};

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
}

impl<'a> ProjectScript<'a> {
    fn text(self) -> &'a str {
        match self {
            Self::Setup(text) | Self::Cleanup(text) | Self::Action(text, _) => text,
        }
    }

    pub(super) fn exit_slot(self) -> Option<ShellExit> {
        match self {
            Self::Action(_, exit) => Some(Arc::clone(exit)),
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
                return Err(if action {
                    "Project actions require PowerShell.".to_owned()
                } else {
                    "Worktree setup requires PowerShell.".to_owned()
                });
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
}
