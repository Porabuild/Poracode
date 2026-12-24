//! Commands that only the server CLI (`lib/server.cjs`) implements.
//!
//! A standalone release ships the server CLI beside this binary but no Node.
//! Commands this binary does not implement, such as `run`, `tui` and
//! `sessions`, run there with the Node.js the user has installed. Commands
//! that change the installation or its service stay native: the two CLIs
//! register different programs.

use std::ffi::{OsStr, OsString};
use std::io::IsTerminal;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

use crate::resolve::{release_root, release_version_from_dir};

/// Commands that never run in the server CLI, even when their options are refused.
const NATIVE_ONLY: [&str; 13] = [
    "--hello",
    "--version",
    "--help",
    "-h",
    "help",
    "serve",
    "relay",
    "service",
    "stop",
    "up",
    "update",
    "uninstall",
    "upgrade",
];

/// The server CLI of this release, when it can take over `args`.
fn entry_for(args: &[String], release: &Path) -> Option<PathBuf> {
    if args
        .first()
        .is_some_and(|command| NATIVE_ONLY.contains(&command.as_str()))
    {
        return None;
    }
    let entry = release.join("lib").join("server.cjs");
    entry.is_file().then_some(entry)
}

type NodeVersion = (u32, u32, u32);

fn parse_version(text: &str) -> Option<NodeVersion> {
    let text = text.trim().trim_start_matches(">=").trim_start_matches('v');
    let mut parts = text.split('.').map(|part| part.parse::<u32>().ok());
    Some((parts.next()??, parts.next()??, parts.next()??))
}

/// The lowest Node.js version the release declares in `engines.node`.
fn required_node(release: &Path) -> Option<NodeVersion> {
    let bytes = std::fs::read(release.join("package.json")).ok()?;
    let manifest: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    parse_version(manifest.pointer("/engines/node")?.as_str()?)
}

fn installed_node(node: &OsString) -> Option<NodeVersion> {
    let mut probe = Command::new(node);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        probe.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    }
    let output = probe
        .arg("--version")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()
        .filter(|output| output.status.success())?;
    parse_version(std::str::from_utf8(&output.stdout).ok()?)
}

/// Check that `node` can run the server CLI of `release`.
fn check_node(node: &OsString, release: &Path) -> Result<(), String> {
    let required = required_node(release);
    let needs = match required {
        Some((major, minor, patch)) => format!("Node.js {major}.{minor}.{patch} or newer"),
        None => "Node.js".to_owned(),
    };
    let hint = "Install it, or set PORACODE_NODE_PATH to its executable.";
    match installed_node(node) {
        None => Err(format!("this command needs {needs}. {hint}")),
        Some(found) if required.is_some_and(|required| found < required) => Err(format!(
            "this command needs {needs}, but {} is {}.{}.{}. {hint}",
            node.to_string_lossy(),
            found.0,
            found.1,
            found.2
        )),
        Some(_) => Ok(()),
    }
}

/// Run `args` in the server CLI. `None` means this release cannot.
pub fn run(args: &[String]) -> Option<i32> {
    // A bare command opens the terminal UI, which needs a terminal.
    if args.is_empty() && !(std::io::stdin().is_terminal() && std::io::stdout().is_terminal()) {
        return None;
    }
    match command_for(args)? {
        Ok(command) => Some(crate::delegate::run_in_foreground(command)),
        Err(error) => {
            eprintln!("poracode-cli: {error}");
            Some(1)
        }
    }
}

/// Run a server CLI command this binary composes, keeping its output.
pub fn capture(args: &[&str], env: &[(&str, &OsStr)]) -> Result<Output, String> {
    let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
    let mut command =
        command_for(&args).ok_or("this release does not include the server CLI")??;
    command.envs(env.iter().copied()).stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    }
    command.output().map_err(|error| error.to_string())
}

/// The command that runs `args` in the server CLI. `None` means this release
/// cannot; an error means Node.js cannot.
pub fn command_for(args: &[String]) -> Option<Result<Command, String>> {
    let release = release_root()?;
    let entry = entry_for(args, &release)?;
    let node = std::env::var_os("PORACODE_NODE_PATH")
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "node".into());
    if let Err(error) = check_node(&node, &release) {
        return Some(Err(error));
    }
    let mut command = Command::new(&node);
    command.arg(&entry).args(args);
    if std::env::var_os("PORACODE_APP_VERSION").is_none_or(|value| value.is_empty())
        && let Some(version) = release_version_from_dir(&release)
    {
        command.env("PORACODE_APP_VERSION", version);
    }
    Some(Ok(command))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }

    #[test]
    fn install_and_service_commands_stay_native() {
        let release = tempfile::tempdir().unwrap();
        assert_eq!(entry_for(&args(&["run"]), release.path()), None);
        let entry = release.path().join("lib").join("server.cjs");
        std::fs::create_dir_all(entry.parent().unwrap()).unwrap();
        std::fs::write(&entry, "").unwrap();
        for command in [&["run", "hi"][..], &["-p", "hi"], &["backup", "--to"], &[]] {
            assert_eq!(
                entry_for(&args(command), release.path()),
                Some(entry.clone()),
                "{command:?}"
            );
        }
        for command in ["up", "service", "upgrade", "serve", "uninstall", "--help"] {
            assert_eq!(entry_for(&args(&[command]), release.path()), None);
        }
    }

    #[test]
    fn a_missing_or_old_node_names_the_needed_version() {
        let release = tempfile::tempdir().unwrap();
        let manifest = release.path().join("package.json");
        std::fs::write(&manifest, r#"{"engines":{"node":">=26.13.0"}}"#).unwrap();
        assert_eq!(required_node(release.path()), Some((26, 13, 0)));
        assert_eq!(parse_version("v26.14.1\n"), Some((26, 14, 1)));
        assert_eq!(parse_version("nightly"), None);
        let missing = release.path().join("no-node").into_os_string();
        let error = check_node(&missing, release.path()).unwrap_err();
        assert!(error.contains("needs Node.js 26.13.0 or newer"), "{error}");
        assert!(error.contains("PORACODE_NODE_PATH"), "{error}");
    }
}
