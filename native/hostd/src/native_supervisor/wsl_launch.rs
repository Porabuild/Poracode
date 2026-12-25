//! Running an agent command inside a WSL distribution.
//!
//! Every pipe and PTY launch for a WSL thread goes through [`WslTarget`]: the
//! Windows process is always `wsl.exe` and the agent is a Linux process in the
//! thread's distribution.

use std::collections::BTreeMap;
use std::time::Duration;

use serde_json::Value;

use super::wsl::{
    WSL_LOGIN_SHELL, WSL_PROVIDER_PATH, parse_wsl_unc_path, to_wsl_unc_path, validate_distro_name,
    windows_path_to_wsl_mnt, wsl_drvf_to_windows_path,
};

/// Keeps the login shell's startup files away from the agent's stdin and
/// stdout: they are parked on 8 and 9 until the shell is done with them.
const OUTER_PREFIX: &str = "exec 8<&0 9>&1; ";
const OUTER_SUFFIX: &str = "; case \"$shell\" in *csh) shell=/bin/bash ;; esac; \
     exec \"$shell\" -l -i -c \"$1\" </dev/null >/dev/null";

/// Runs after the startup files. Exports the carried variables, then watches
/// the `wsl.exe` relay: stopping `wsl.exe` only hangs the agent up, and one
/// that ignores that would keep running.
const AGENT_SCRIPT: &str = r#"i=0
while eval "v=\${PORACODE_WSL_E$i-}"; [ -n "$v" ]; do export "$v"; unset "PORACODE_WSL_E$i"; i=$((i+1)); done
unset v i
case "$1" in /*) d=${1%/*}; PATH="${d:-/}:$PATH"; export PATH; unset d ;; esac
( trap '' HUP INT QUIT TERM
  ( while [ -d /proc/$PPID ] && kill -0 $$; do sleep 1; done
    [ -d /proc/$PPID ] && exit
    sleep 2; kill -TERM 0; sleep 2; kill -KILL 0 ) </dev/null >/dev/null 2>&1 & )
exec "$@""#;

/// Carried as `NAME=value`, so an empty value survives `WSLENV`.
const CARRIED_PREFIX: &str = "PORACODE_WSL_E";
const SCRIPT_NAME: &str = "poracode-wsl";
const RESOLVE_TIMEOUT: Duration = Duration::from_secs(20);
const FOUND: &str = "poracode-exe=";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WslTarget {
    pub(crate) distro: String,
    /// Absolute Linux working directory.
    pub(crate) cwd: String,
}

/// The `wsl.exe` process that stands in for an agent command.
pub(crate) struct WslProcess {
    pub(crate) program: String,
    pub(crate) args: Vec<String>,
    pub(crate) cwd: String,
    pub(crate) env: BTreeMap<String, String>,
}

impl WslTarget {
    /// The distribution a launch belongs to, from the project location, the
    /// thread's execution environment or a `\\wsl.localhost` working
    /// directory. `None` for a launch on the host side.
    pub(crate) fn select(
        location: &Value,
        config: &Value,
        cwd: &str,
    ) -> Result<Option<Self>, String> {
        let unc = parse_wsl_unc_path(cwd);
        let execution = &config["executionEnvironment"];
        let declared = [location, execution]
            .into_iter()
            .filter(|source| source["kind"] == "wsl")
            .map(|source| source["distro"].as_str().unwrap_or_default());
        let mut selected: Option<&str> = None;
        for distro in declared.chain(unc.iter().map(|(distro, _)| distro.as_str())) {
            let distro = validate_distro_name(distro)?;
            if selected.is_some_and(|prior| !prior.eq_ignore_ascii_case(distro)) {
                return Err(
                    "The project, thread and working directory name different WSL distributions."
                        .to_owned(),
                );
            }
            selected.get_or_insert(distro);
        }
        let Some(distro) = selected else {
            return Ok(None);
        };
        let mut target = Self {
            distro: distro.to_owned(),
            cwd: "/".to_owned(),
        };
        let cwd = target.linux_path(cwd)?;
        if !cwd.starts_with('/')
            || cwd.chars().any(char::is_control)
            || cwd.split('/').any(|part| part == "..")
        {
            return Err("WSL working directory must be an absolute Linux path.".to_owned());
        }
        target.cwd = cwd;
        Ok(Some(target))
    }

    /// `path` as the distribution names it. Linux and relative paths are
    /// returned unchanged.
    pub(crate) fn linux_path(&self, path: &str) -> Result<String, String> {
        if let Some((owner, linux)) = parse_wsl_unc_path(path) {
            if !owner.eq_ignore_ascii_case(&self.distro) {
                return Err(format!(
                    "{path} is in the WSL distribution {owner}, out of reach of {}.",
                    self.distro
                ));
            }
            return Ok(linux);
        }
        if path.starts_with("\\\\") {
            return Err(format!("{path} is a network path that WSL cannot open."));
        }
        Ok(windows_path_to_wsl_mnt(path).unwrap_or_else(|| path.to_owned()))
    }

    /// Where the host reads a file that the distribution calls `path`.
    pub(crate) fn host_path(&self, path: &str) -> Result<String, String> {
        if parse_wsl_unc_path(path).is_some() || windows_path_to_wsl_mnt(path).is_some() {
            return Ok(path.to_owned());
        }
        let absolute = if path.starts_with('/') {
            path.to_owned()
        } else {
            format!("{}/{path}", self.cwd.trim_end_matches('/'))
        };
        match wsl_drvf_to_windows_path(&absolute) {
            Some(host) => Ok(host),
            None => to_wsl_unc_path(&self.distro, &absolute),
        }
    }

    /// The `wsl.exe` process that runs `command` with `args` in the
    /// distribution. `env` holds only what this launch adds: the host's own
    /// environment does not cross.
    pub(crate) fn process(
        &self,
        command: &str,
        args: &[String],
        env: &BTreeMap<String, String>,
    ) -> Result<WslProcess, String> {
        let command = self.executable(command)?;
        let args = self.arguments(args)?;
        let system = super::binary_exec::wsl_system_directory()?;
        let root = system
            .parent()
            .ok_or("Missing Windows system root")?
            .to_string_lossy()
            .into_owned();
        let mut host_env = self.carried(env)?;
        host_env.insert("SystemRoot".into(), root.clone());
        host_env.insert("WINDIR".into(), root);
        let launch: Vec<&str> = std::iter::once(command.as_str())
            .chain(args.iter().map(String::as_str))
            .collect();
        Ok(WslProcess {
            program: system.join("wsl.exe").to_string_lossy().into_owned(),
            args: self.wsl_args(&command_string(AGENT_SCRIPT, &launch)),
            cwd: system.to_string_lossy().into_owned(),
            env: host_env,
        })
    }

    fn wsl_args(&self, command_string: &str) -> Vec<String> {
        let outer = format!("{OUTER_PREFIX}{WSL_LOGIN_SHELL}{OUTER_SUFFIX}");
        [
            "-d",
            &self.distro,
            "--cd",
            &self.cwd,
            "--exec",
            "/bin/sh",
            "-c",
            &outer,
            SCRIPT_NAME,
            command_string,
        ]
        .map(str::to_owned)
        .into()
    }

    /// The Linux executable for `command`: a path is checked, a name is looked
    /// up with the login shell's `PATH`.
    fn executable(&self, command: &str) -> Result<String, String> {
        let command = if parse_wsl_unc_path(command).is_some() {
            self.linux_path(command)?
        } else {
            command.to_owned()
        };
        let lower = command.to_ascii_lowercase();
        if command.is_empty()
            || command.starts_with('-')
            || command.chars().any(char::is_control)
            || command.contains(['\\', ':'])
            || command == "/mnt"
            || command.starts_with("/mnt/")
            // A Linux path says where the file is, whatever it is called.
            || (!command.starts_with('/')
                && [".exe", ".cmd", ".bat", ".ps1"]
                    .iter()
                    .any(|suffix| lower.ends_with(suffix)))
        {
            return Err(format!(
                "{command} is not a Linux command, so it cannot run in WSL distribution {}.",
                self.distro
            ));
        }
        if command.starts_with('/') {
            return Ok(command);
        }
        self.find_on_path(&command)
    }

    fn find_on_path(&self, name: &str) -> Result<String, String> {
        // Windows drive entries are skipped: they hold Windows shims.
        let script = format!(
            r#"login=$PATH
{WSL_PROVIDER_PATH}PATH="$login:$PATH"
IFS=:; keep=
for d in $PATH; do case "$d" in /mnt/*|'') ;; *) keep="${{keep:+$keep:}}$d" ;; esac; done
unset IFS; PATH=$keep
p=$(command -v -- "$1") || exit 127
printf '\n{FOUND}%s\n' "$p""#
        );
        let (success, found) = self.probe_executable(&script, &[name])?;
        found.filter(|_| success).ok_or_else(|| {
            format!(
                "{name} is not installed in WSL distribution {}.",
                self.distro
            )
        })
    }

    /// The first of `paths`, relative to the distribution's home, that is an
    /// executable there.
    pub(crate) fn home_executable(&self, paths: &[&str]) -> Result<Option<String>, String> {
        if paths.is_empty() {
            return Ok(None);
        }
        let script = format!(
            r#"for p; do if [ -x "$HOME/$p" ]; then printf '\n{FOUND}%s\n' "$HOME/$p"; break; fi; done"#
        );
        Ok(self.probe_executable(&script, paths)?.1)
    }

    /// Run a lookup `script` in the login shell: whether it succeeded, and the
    /// absolute path it reported.
    fn probe_executable(
        &self,
        script: &str,
        args: &[&str],
    ) -> Result<(bool, Option<String>), String> {
        let system = super::binary_exec::wsl_system_directory()?;
        let root = system.parent().ok_or("Missing Windows system root")?;
        let mut probe = super::binary_exec::hidden_command(system.join("wsl.exe"));
        probe
            .env_clear()
            .env("SystemRoot", root)
            .env("WINDIR", root)
            .current_dir(&system)
            .args(self.wsl_args(&command_string(script, args)));
        let output =
            super::binary_exec::run_command_with_output_limit(probe, RESOLVE_TIMEOUT, 64 * 1024)
                .map_err(|error| {
                    format!(
                        "Could not look for {} in WSL distribution {}: {error}",
                        args.join(", "),
                        self.distro
                    )
                })?;
        let found = String::from_utf8_lossy(&output.stdout)
            .lines()
            .find_map(|line| line.strip_prefix(FOUND))
            .filter(|found| found.starts_with('/'))
            .map(str::to_owned);
        Ok((output.status.success(), found))
    }

    /// Arguments that name a host file or directory, such as a staged
    /// configuration file, are given their path inside the distribution.
    fn arguments(&self, args: &[String]) -> Result<Vec<String>, String> {
        args.iter()
            .map(|arg| {
                if arg.contains('\0') {
                    return Err("Agent arguments must not contain NUL bytes.".to_owned());
                }
                self.translate_value(arg)
            })
            .collect()
    }

    fn translate_value(&self, value: &str) -> Result<String, String> {
        // `@file` asks a CLI to read the file.
        let (mark, path) = value
            .strip_prefix('@')
            .map_or(("", value), |path| ("@", path));
        let names_host_path = (parse_wsl_unc_path(path).is_some()
            || windows_path_to_wsl_mnt(path).is_some())
            && std::path::Path::new(path).exists();
        if names_host_path {
            Ok(format!("{mark}{}", self.linux_path(path)?))
        } else {
            Ok(value.to_owned())
        }
    }

    /// The host variables that carry `env` into the distribution. Values stay
    /// in the environment block, never on a command line.
    fn carried(&self, env: &BTreeMap<String, String>) -> Result<BTreeMap<String, String>, String> {
        let mut carried = BTreeMap::new();
        let mut names = Vec::new();
        for (name, value) in env.iter().filter(|(name, value)| crosses(name, value)) {
            if value.contains('\0') {
                return Err(format!("The value of {name} contains a NUL byte."));
            }
            let carrier = format!("{CARRIED_PREFIX}{}", names.len());
            let value = self.translate_value(value)?;
            carried.insert(carrier.clone(), format!("{name}={value}"));
            names.push(format!("{carrier}/u"));
        }
        if !names.is_empty() {
            carried.insert("WSLENV".to_owned(), names.join(":"));
        }
        Ok(carried)
    }
}

fn crosses(name: &str, value: &str) -> bool {
    let mut bytes = name.bytes();
    bytes
        .next()
        .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && name != "WSLENV"
        && !name.starts_with(CARRIED_PREFIX)
        && !super::host_only_env(name)
        // A Windows search path would replace the Linux one.
        && !(name.eq_ignore_ascii_case("PATH") && value.contains('\\'))
}

/// The line the login shell runs: `script` under `/bin/sh` with `args`, its
/// stdin and stdout taken back from where [`OUTER_PREFIX`] parked them.
fn command_string(script: &str, args: &[&str]) -> String {
    let words = std::iter::once(script)
        .chain(std::iter::once(SCRIPT_NAME))
        .chain(args.iter().copied())
        .map(quote)
        .collect::<Vec<_>>()
        .join(" ");
    format!("exec /bin/sh -c {words} 0<&8 1>&9 8<&- 9>&-")
}

/// One word, read the same by POSIX shells and by fish, which treats a
/// backslash inside single quotes as an escape.
fn quote(value: &str) -> String {
    let mut word = String::with_capacity(value.len() + 2);
    word.push('\'');
    for ch in value.chars() {
        match ch {
            '\'' => word.push_str("'\\''"),
            '\\' => word.push_str("'\\\\'"),
            other => word.push(other),
        }
    }
    word.push('\'');
    word
}

#[cfg(test)]
#[path = "wsl_launch_tests.rs"]
mod tests;
