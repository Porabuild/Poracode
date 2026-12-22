//! Runs an agent's updater: one package manager at a time, with a fallback for
//! self-updaters and a check that the updated CLI still starts.

use super::*;

const COMMAND_TIMEOUT: Duration = Duration::from_secs(300);
const HEALTH_TIMEOUT: Duration = Duration::from_secs(30);
const QUEUE_TIMEOUT: Duration = Duration::from_secs(20 * 60);
const MAX_OUTPUT_CHARS: usize = 4096;
/// Keeps each part of a health failure short enough that the reason survives.
const MAX_DETAIL_CHARS: usize = 1_200;

/// The environment an agent is installed in.
pub(super) struct UpdateTarget<'a> {
    pub(super) env_kind: &'a str,
    pub(super) wsl_distro: Option<&'a str>,
}

impl UpdateTarget<'_> {
    fn lock_key(&self, scope: &str, name: &str) -> String {
        let distro = match self.env_kind {
            "wsl" => self.wsl_distro.unwrap_or_default().to_lowercase(),
            _ => "native".to_owned(),
        };
        format!("{distro}\n{scope}\n{name}")
    }

    /// Run one updater command. `manager` is the package manager it writes
    /// through: two installs of the same manager can corrupt each other.
    pub(super) fn run(
        &self,
        plan: &UpdateCommandPlan,
        manager: Option<&str>,
        deadline: Instant,
    ) -> (bool, String) {
        let key = manager.map(|manager| self.lock_key("manager", manager));
        let _turn = match key.map(|key| UpdateLock::acquire(vec![key], deadline)) {
            Some(Err(message)) => return (false, message),
            Some(Ok(turn)) => Some(turn),
            None => None,
        };
        self.execute(&plan.binary, &plan.args, &[], COMMAND_TIMEOUT)
    }

    /// Ask the installed CLI for its version. `Err` is what it printed.
    pub(super) fn check_starts(
        &self,
        spec: &AgentDetectionSpec,
        executable: &str,
    ) -> Result<(), String> {
        let args: Vec<_> = spec
            .version_args
            .iter()
            .map(|&arg| arg.to_owned())
            .collect();
        let (ok, output) = self.execute(executable, &args, spec.base_spawn_env, HEALTH_TIMEOUT);
        if ok { Ok(()) } else { Err(output) }
    }

    /// Block other updates of the same installation until the guard drops.
    pub(super) fn lock_installation(
        &self,
        paths: &[&str],
        deadline: Instant,
    ) -> Result<UpdateLock, String> {
        let keys = paths.iter().map(|path| {
            let path = match self.env_kind {
                "windows" => path.replace('\\', "/").to_lowercase(),
                _ => (*path).to_owned(),
            };
            self.lock_key("executable", &path)
        });
        UpdateLock::acquire(keys.collect(), deadline)
    }

    fn execute(
        &self,
        binary: &str,
        args: &[String],
        env: &[(&str, &str)],
        timeout: Duration,
    ) -> (bool, String) {
        let command = if self.env_kind == "wsl" {
            let Some(distro) = self.wsl_distro else {
                return (false, "Missing WSL distro name for WSL update.".to_owned());
            };
            wsl_command(distro, binary, args, env)
        } else {
            let resolved = resolve_binary(binary).unwrap_or_else(|| PathBuf::from(binary));
            let mut command = command_for_binary(&resolved, args);
            command.envs(env.iter().copied());
            command
        };
        match run_command_with_timeout(command, timeout) {
            Ok(out) => {
                let combined = format!(
                    "{}\n{}",
                    String::from_utf8_lossy(&out.stdout),
                    String::from_utf8_lossy(&out.stderr)
                );
                (
                    out.status.success(),
                    trim_output(combined.trim(), MAX_OUTPUT_CHARS),
                )
            }
            Err(err) => (false, trim_output(&err, MAX_OUTPUT_CHARS)),
        }
    }
}

fn wsl_command(distro: &str, binary: &str, args: &[String], env: &[(&str, &str)]) -> Command {
    let mut command = super::super::binary_exec::hidden_command("wsl.exe");
    command.args([
        "-d",
        distro,
        "--exec",
        "sh",
        "-lc",
        r#"exec env "$@""#,
        "sh",
    ]);
    // Version managers such as nvm set PATH only in the user's own shell.
    #[cfg(windows)]
    command.args(
        super::super::git_workspace::wsl_login_env(distro)
            .iter()
            .map(|(key, value)| format!("{key}={value}")),
    );
    command.args(env.iter().map(|(key, value)| format!("{key}={value}")));
    command.arg(binary).args(args);
    command
}

/// Exclusive use of the named installs or package managers, in this process.
#[derive(Debug)]
pub(super) struct UpdateLock(Vec<String>);

static HELD: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());
static RELEASED: Condvar = Condvar::new();

impl UpdateLock {
    /// Takes all keys at once, so overlapping sets cannot deadlock.
    fn acquire(keys: Vec<String>, deadline: Instant) -> Result<Self, String> {
        let mut held = HELD.lock().unwrap_or_else(|p| p.into_inner());
        while keys.iter().any(|key| held.contains(key)) {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(
                    "The update waited too long for another installation. Try again.".to_owned(),
                );
            }
            held = RELEASED
                .wait_timeout(held, left)
                .unwrap_or_else(|p| p.into_inner())
                .0;
        }
        held.extend(keys.iter().cloned());
        Ok(Self(keys))
    }
}

impl Drop for UpdateLock {
    fn drop(&mut self) {
        let mut held = HELD.lock().unwrap_or_else(|p| p.into_inner());
        for key in &self.0 {
            held.remove(key);
        }
        RELEASED.notify_all();
    }
}

pub(super) fn queue_deadline() -> Instant {
    Instant::now() + QUEUE_TIMEOUT
}

/// Run `primary`, then `fallback` when a self-updater failed or changed nothing.
/// `check_starts` confirms an update that reported success; `None` skips it.
pub(super) fn run_update<F, P>(
    spec: &AgentDetectionSpec,
    primary: &UpdateCommandPlan,
    fallback: Option<&UpdateCommandPlan>,
    pre_version: Option<&str>,
    mut exec: F,
    mut probe_version: P,
    check_starts: Option<&mut dyn FnMut() -> Result<(), String>>,
) -> Value
where
    F: FnMut(&UpdateCommandPlan) -> (bool, String),
    P: FnMut() -> Option<String>,
{
    let (ok, output) = exec(primary);
    let unchanged = ok
        && primary.strategy == "built-in"
        && spec.verify_built_in_version_change
        && pre_version.is_some()
        && probe_version().is_none_or(|version| Some(version.as_str()) == pre_version);
    let (applied, ok, output) = if primary.strategy != "built-in" || (ok && !unchanged) {
        (primary, ok, output)
    } else if let Some(fallback) = fallback.filter(|plan| plan.strategy != "built-in") {
        let (fallback_ok, fallback_output) = exec(fallback);
        let output = if fallback_ok {
            fallback_output
        } else {
            let combined = format!(
                "Built-in updater failed ({}):\n{}\nFallback updater failed ({}):\n{}",
                primary.command_line(),
                or_no_output(&output),
                fallback.command_line(),
                or_no_output(&fallback_output)
            );
            trim_output(&combined, MAX_OUTPUT_CHARS)
        };
        (fallback, fallback_ok, output)
    } else {
        (primary, false, output)
    };
    let (ok, output) = match check_starts {
        Some(check) if ok => match verify_starts(applied, output, &mut exec, check) {
            Ok(output) => (true, output),
            Err(output) => (false, output),
        },
        _ => (ok, output),
    };
    let mut reply = json!({ "ok": ok, "strategy": applied.strategy });
    if !output.is_empty() {
        reply["output"] = json!(output);
    }
    reply
}

/// A package manager can exit 0 and leave a launcher without its native
/// package. Running the install again adds it. A self-updater owns its own
/// install, so that is only reported.
fn verify_starts<F>(
    applied: &UpdateCommandPlan,
    output: String,
    exec: &mut F,
    check: &mut dyn FnMut() -> Result<(), String>,
) -> Result<String, String>
where
    F: FnMut(&UpdateCommandPlan) -> (bool, String),
{
    let Err(mut diagnostics) = check() else {
        return Ok(output);
    };
    let mut repair_note = String::new();
    if applied.strategy != "built-in" {
        let rerun = format!("Re-running {}", applied.command_line());
        let (repaired, repair_output) = exec(applied);
        repair_note = if repaired {
            match check() {
                Ok(()) if repair_output.is_empty() => return Ok(output),
                Ok(()) => return Ok(repair_output),
                Err(latest) => diagnostics = latest,
            }
            format!("{rerun} did not repair it.\n")
        } else {
            let detail = trim_output(or_no_output(&repair_output), MAX_DETAIL_CHARS);
            format!("{rerun} failed:\n{detail}\n")
        };
    }
    // Clients show the start of the output, so the reason comes first.
    Err(format!(
        "The update finished but the installed CLI does not start: {}\n{repair_note}It printed:\n{}",
        failure_line(&diagnostics),
        trim_output(or_no_output(&diagnostics), MAX_DETAIL_CHARS),
    ))
}

/// The line naming the error, as launchers print source code before it.
fn failure_line(text: &str) -> String {
    let lines = || text.lines().map(str::trim).filter(|line| !line.is_empty());
    let names_error = |line: &&str| {
        let word: String = line.chars().take_while(char::is_ascii_alphabetic).collect();
        word.to_ascii_lowercase().ends_with("error")
    };
    let line = lines()
        .find(names_error)
        .or_else(|| lines().next())
        .unwrap_or("(no output)");
    if line.chars().count() > 160 {
        format!("{}...", line.chars().take(157).collect::<String>())
    } else {
        line.to_owned()
    }
}

fn or_no_output(output: &str) -> &str {
    match output.trim() {
        "" => "(no output)",
        text => text,
    }
}

/// The end of `output`, where commands report how they went.
fn trim_output(output: &str, max_chars: usize) -> String {
    let count = output.chars().count();
    if count <= max_chars {
        return output.to_owned();
    }
    let tail: String = output.chars().skip(count - max_chars).collect();
    format!("…\n{tail}")
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    fn plan(strategy: &'static str) -> UpdateCommandPlan {
        UpdateCommandPlan {
            binary: "updater".to_owned(),
            args: vec!["go".to_owned()],
            strategy,
        }
    }

    /// Runs an update whose CLI fails its first `broken` start checks.
    fn update(strategy: &'static str, broken: usize) -> (Value, usize) {
        let (mut runs, mut checks) = (0, 0);
        let reply = run_update(
            &AGENT_DETECTION_SPECS[0],
            &plan(strategy),
            None,
            None,
            |_| {
                runs += 1;
                (true, format!("run {runs}"))
            },
            || None,
            Some(&mut || {
                checks += 1;
                if checks > broken {
                    return Ok(());
                }
                Err("launcher.js:12\n  throw e;\nError: missing native package".to_owned())
            }),
        );
        (reply, runs)
    }

    #[test]
    fn an_install_that_does_not_start_is_repaired_once() {
        assert_eq!(
            update("npm-global", 0),
            (
                json!({ "ok": true, "strategy": "npm-global", "output": "run 1" }),
                1
            )
        );
        assert_eq!(
            update("npm-global", 1),
            (
                json!({ "ok": true, "strategy": "npm-global", "output": "run 2" }),
                2
            )
        );
        let (reply, runs) = update("npm-global", 9);
        assert_eq!((reply["ok"].as_bool(), runs), (Some(false), 2));
        let output = reply["output"].as_str().unwrap();
        assert!(
            output.starts_with(
                "The update finished but the installed CLI does not start: \
                 Error: missing native package\nRe-running updater go did not repair it."
            ),
            "{output}"
        );
        // A self-updater is not run a second time.
        let (reply, runs) = update("built-in", 9);
        assert_eq!((reply["ok"].as_bool(), runs), (Some(false), 1));
    }

    #[test]
    fn long_output_keeps_its_end() {
        assert_eq!(trim_output("abc", 3), "abc");
        assert_eq!(trim_output("abcdé", 2), "…\ndé");
    }

    #[test]
    fn updates_of_one_install_take_turns() {
        let target = UpdateTarget {
            env_kind: "windows",
            wsl_distro: None,
        };
        let expired = Instant::now();
        let first = target
            .lock_installation(&[r"C:\Turns\Tool.cmd", "c:/turns/real.exe"], expired)
            .unwrap();
        assert!(
            target
                .lock_installation(&["C:/turns/tool.cmd"], expired)
                .is_err()
        );
        let distro = UpdateTarget {
            env_kind: "wsl",
            wsl_distro: Some("D"),
        };
        assert!(
            distro
                .lock_installation(&["C:/turns/tool.cmd"], expired)
                .is_ok()
        );
        let waiter = thread::spawn(|| {
            UpdateTarget {
                env_kind: "windows",
                wsl_distro: None,
            }
            .lock_installation(&["c:/turns/real.exe"], queue_deadline())
            .is_ok()
        });
        drop(first);
        assert!(waiter.join().unwrap());
    }
}
