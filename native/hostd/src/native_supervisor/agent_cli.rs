//! Runs an agent's own command line where that agent is installed: on this host
//! or inside a WSL distro.

use std::collections::BTreeMap;
use std::process::{Command, Stdio};
use std::time::Duration;

use serde_json::Value;

use super::binary_exec::{hidden_command, run_command_with_timeout};
use super::detection::binary::{build_probe_command, resolve_binary, user_home_dir};

/// The `env` of an account or package command (the `AgentEnv` contract).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum AgentTarget {
    Native,
    Wsl(String),
}

impl AgentTarget {
    pub(crate) fn from_env(env: &Value) -> Result<Self, String> {
        match env["kind"].as_str() {
            Some("native") => Ok(Self::Native),
            Some("wsl") => {
                let distro = env["distro"].as_str().unwrap_or_default();
                super::wsl::validate_distro_name(distro)
                    .map_err(|_| "A WSL distro is required.".to_owned())?;
                Ok(Self::Wsl(distro.to_owned()))
            }
            _ => Err("env is required".to_owned()),
        }
    }

    /// `env` reaches the process environment only, never a command line.
    pub(crate) fn command(
        &self,
        binary: &str,
        args: &[&str],
        env: &BTreeMap<String, String>,
    ) -> Result<Command, String> {
        match self {
            Self::Native => {
                let resolved =
                    resolve_binary(binary).ok_or_else(|| format!("{binary} is not installed."))?;
                Ok(build_probe_command(
                    &resolved,
                    args,
                    env,
                    user_home_dir().as_deref(),
                ))
            }
            Self::Wsl(distro) => {
                if !cfg!(windows) {
                    return Err("WSL is only available on Windows.".to_owned());
                }
                let args: Vec<_> = args.iter().map(|&arg| arg.to_owned()).collect();
                let mut command = wsl_command(distro, binary, &args, &[]);
                forward_env(&mut command, env);
                Ok(command)
            }
        }
    }

    /// Run to completion. The error is the first line the command printed.
    pub(crate) fn run(
        &self,
        binary: &str,
        args: &[&str],
        env: &BTreeMap<String, String>,
        timeout: Duration,
    ) -> Result<String, String> {
        let mut command = self.command(binary, args, env)?;
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let output = run_command_with_timeout(command, timeout)?;
        let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
        if output.status.success() {
            return Ok(stdout);
        }
        let stderr = String::from_utf8_lossy(&output.stderr);
        Err(first_line(&stderr)
            .or_else(|| first_line(&stdout))
            .unwrap_or_else(|| format!("{binary} exited with {}.", output.status)))
    }
}

/// WSL passes on only the variables named in `WSLENV`.
fn forward_env(command: &mut Command, env: &BTreeMap<String, String>) {
    if env.is_empty() {
        return;
    }
    let mut forwarded: Vec<String> = std::env::var("WSLENV")
        .ok()
        .into_iter()
        .filter(|value| !value.is_empty())
        .collect();
    forwarded.extend(env.keys().map(|key| format!("{key}/u")));
    command.envs(env).env("WSLENV", forwarded.join(":"));
}

fn first_line(text: &str) -> Option<String> {
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| line.chars().take(300).collect())
}

pub(super) fn wsl_command(
    distro: &str,
    binary: &str,
    args: &[String],
    env: &[(&str, &str)],
) -> Command {
    let mut command = hidden_command("wsl.exe");
    let shell = ["sh", "-lc", r#"exec env "$@""#, "sh"];
    command.args(super::wsl::exec_args(distro, None, shell));
    // Version managers such as nvm set PATH only in the user's own shell.
    #[cfg(windows)]
    command.args(
        super::git_workspace::wsl_login_env(distro)
            .iter()
            .map(|(key, value)| format!("{key}={value}")),
    );
    command.args(env.iter().map(|(key, value)| format!("{key}={value}")));
    command.arg(binary).args(args);
    command
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use serde_json::json;

    use super::*;

    #[test]
    fn reads_the_agent_env_of_a_request() {
        assert_eq!(
            AgentTarget::from_env(&json!({ "kind": "native" })),
            Ok(AgentTarget::Native)
        );
        assert_eq!(
            AgentTarget::from_env(&json!({ "kind": "wsl", "distro": "Ubuntu" })),
            Ok(AgentTarget::Wsl("Ubuntu".to_owned()))
        );
        for invalid in [
            json!(null),
            json!({ "kind": "wsl" }),
            json!({ "kind": "wsl", "distro": "-d x" }),
        ] {
            assert!(AgentTarget::from_env(&invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn wsl_variables_stay_off_the_command_line() {
        let mut command = Command::new("wsl.exe");
        forward_env(
            &mut command,
            &BTreeMap::from([("API_KEY".to_owned(), "secret".to_owned())]),
        );
        assert_eq!(command.get_args().count(), 0);
        let forwarded = command
            .get_envs()
            .find(|(key, _)| *key == "WSLENV")
            .and_then(|(_, value)| value?.to_str())
            .unwrap();
        assert!(forwarded.ends_with("API_KEY/u"), "{forwarded}");
    }
}
