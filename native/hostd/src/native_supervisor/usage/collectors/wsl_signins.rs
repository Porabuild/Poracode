//! Sign-ins that exist only inside a WSL distribution.

use std::sync::{Arc, OnceLock};

/// The Windows Subsystem for Linux, as far as finding a sign-in needs it.
trait WslHost: Send + Sync {
    /// Distributions running now. Asking must not start one.
    fn running(&self) -> Vec<String>;
    /// What a POSIX script prints, run with the login shell's `PATH`.
    fn run(&self, distro: &str, script: &str) -> Option<String>;
    /// A variable of the distribution's login shell.
    fn variable(&self, distro: &str, name: &str) -> Option<String>;
}

/// Where to look when Windows itself holds no sign-in: distributions that have a
/// project and are already running, so a usage read never starts a VM.
pub struct WslSignIns {
    host: Arc<dyn WslHost>,
    projects: Vec<String>,
    live: OnceLock<Vec<String>>,
}

impl WslSignIns {
    pub fn system(projects: Vec<String>) -> Self {
        Self::new(Arc::new(SystemWsl), projects)
    }

    fn new(host: Arc<dyn WslHost>, projects: Vec<String>) -> Self {
        Self {
            host,
            projects,
            live: OnceLock::new(),
        }
    }

    fn distros(&self) -> &[String] {
        self.live.get_or_init(|| {
            if self.projects.is_empty() {
                return Vec::new();
            }
            let running = self.host.running();
            let mut live = self.projects.clone();
            live.retain(|distro| running.contains(distro));
            live.sort();
            live.dedup();
            live
        })
    }

    /// What `script` prints in each distribution that answers, in name order.
    pub(super) fn outputs<'a>(&'a self, script: &'a str) -> impl Iterator<Item = String> + 'a {
        self.distros().iter().filter_map(move |distro| {
            let printed = self.host.run(distro, script)?;
            let printed = printed.trim();
            (!printed.is_empty()).then(|| printed.to_owned())
        })
    }

    /// A runner per distribution, for a read that takes more than one command.
    pub(super) fn shells<'a>(
        &'a self,
    ) -> impl Iterator<Item = impl Fn(&str) -> Option<String> + 'a> + 'a {
        self.distros()
            .iter()
            .map(move |distro| move |script: &str| self.host.run(distro, script))
    }

    pub(super) fn variable(&self, name: &str) -> Option<String> {
        self.distros().iter().find_map(|distro| {
            let value = self.host.variable(distro, name)?;
            let value = value.trim();
            (!value.is_empty()).then(|| value.to_owned())
        })
    }
}

struct SystemWsl;

#[cfg(windows)]
impl WslHost for SystemWsl {
    fn running(&self) -> Vec<String> {
        use crate::native_supervisor::binary_exec;
        use std::os::windows::process::CommandExt;
        if !super::REAL_MACHINE {
            return Vec::new();
        }
        let Ok(system) = binary_exec::wsl_system_directory() else {
            return Vec::new();
        };
        let mut command = std::process::Command::new(system.join("wsl.exe"));
        command
            .args(["--list", "--running", "--quiet"])
            .env("WSL_UTF8", "1")
            .creation_flags(binary_exec::CREATE_NO_WINDOW);
        let Ok(output) =
            binary_exec::run_command_with_timeout(command, std::time::Duration::from_secs(5))
        else {
            return Vec::new();
        };
        if !output.status.success() {
            return Vec::new();
        }
        // Older releases ignore `WSL_UTF8` and print UTF-16.
        String::from_utf8_lossy(&output.stdout)
            .replace(['\0', '\u{feff}', '\u{fffd}'], "")
            .lines()
            .map(str::trim)
            .filter(|name| crate::native_supervisor::wsl::is_valid_distro_name(name))
            .map(str::to_owned)
            .collect()
    }

    fn run(&self, distro: &str, script: &str) -> Option<String> {
        use crate::native_supervisor::detection_usage::{login_path_prefix, run_wsl_script};
        let login =
            crate::native_supervisor::git_workspace::wsl_full_login_env(distro).unwrap_or_default();
        run_wsl_script(distro, &format!("{}{script}", login_path_prefix(&login)))
    }

    fn variable(&self, distro: &str, name: &str) -> Option<String> {
        crate::native_supervisor::git_workspace::wsl_full_login_env(distro)?.remove(name)
    }
}

#[cfg(not(windows))]
impl WslHost for SystemWsl {
    fn running(&self) -> Vec<String> {
        Vec::new()
    }

    fn run(&self, _: &str, _: &str) -> Option<String> {
        None
    }

    fn variable(&self, _: &str, _: &str) -> Option<String> {
        None
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::sync::Mutex;

    use serde_json::Value;

    use super::super::BUILTIN_COLLECTORS;
    use super::super::test_server::{context, server};
    use super::*;

    /// One signed-in distribution. Every answer is made up.
    #[derive(Default)]
    struct FakeWsl {
        asked: Mutex<Vec<String>>,
    }

    impl WslHost for FakeWsl {
        fn running(&self) -> Vec<String> {
            vec!["Ubuntu".into(), "NoProject".into()]
        }

        fn run(&self, distro: &str, script: &str) -> Option<String> {
            self.asked.lock().unwrap().push(distro.to_owned());
            let printed = if script.contains(".claude/.credentials.json") {
                r#"{"claudeAiOauth":{"accessToken":"wsl","expiresAt":9999999999999}}"#
            } else if script.contains(".codex/auth.json") {
                r#"{"tokens":{"access_token":"wsl"}}"#
            } else if script.contains(".grok/auth.json")
                || script.contains(r#""$HOME/.poracode/grok-profiles/ns/work/auth.json""#)
            {
                r#"{"key":"wsl"}"#
            } else if script.contains(".commandcode/auth.json") {
                r#"{"apiKey":"wsl"}"#
            } else if script.contains("gh auth token") {
                "wsl\n"
            } else if script.contains("muse usage") {
                r#"{"schemaVersion":1,"allowance":{"window":{"usedPercent":5}}}"#
            } else {
                return None;
            };
            Some(printed.to_owned())
        }

        fn variable(&self, distro: &str, _: &str) -> Option<String> {
            self.asked.lock().unwrap().push(distro.to_owned());
            None
        }
    }

    const PROVIDERS: [&str; 6] = ["claude", "codex", "grok", "copilot", "commandcode", "muse"];

    fn statuses(isolated_home: bool) -> (Vec<Value>, Vec<String>) {
        let home = tempfile::tempdir().expect("home");
        // Requests stop at this proxy; none leaves the machine.
        let (proxy, _) = server(|_| (500, "{}"));
        let host = Arc::new(FakeWsl::default());
        let mut ctx = context("", home.path());
        ctx.http = ureq::Agent::config_builder()
            .proxy(Some(ureq::Proxy::new(&proxy).expect("proxy")))
            .http_status_as_error(false)
            .build()
            .into();
        ctx.isolated_home = isolated_home;
        ctx.wsl = Some(Arc::new(WslSignIns::new(
            host.clone(),
            vec!["Ubuntu".into(), "Stopped".into()],
        )));
        let statuses = PROVIDERS
            .iter()
            .map(|id| {
                let spec = BUILTIN_COLLECTORS.iter().find(|spec| spec.id == *id);
                ctx.provider_id = (*id).to_owned();
                (spec.expect("collector").collect)(&ctx)["status"].clone()
            })
            .collect();
        let asked = host.asked.lock().unwrap().clone();
        (statuses, asked)
    }

    #[test]
    fn a_sign_in_inside_a_running_project_distro_is_used() {
        let (statuses, asked) = statuses(false);
        for (id, status) in PROVIDERS.iter().zip(&statuses) {
            assert_ne!(status, "auth-missing", "{id}");
        }
        assert_eq!(statuses[5], "ok");
        assert!(!asked.is_empty() && asked.iter().all(|distro| distro == "Ubuntu"));
    }

    #[test]
    fn a_grok_profile_reads_its_own_folder_in_the_distro() {
        let home = tempfile::tempdir().expect("home");
        let (proxy, _) = server(|_| (500, "{}"));
        let mut ctx = context("grok:work", home.path());
        ctx.http = ureq::Agent::config_builder()
            .proxy(Some(ureq::Proxy::new(&proxy).expect("proxy")))
            .http_status_as_error(false)
            .build()
            .into();
        ctx.isolated_home = true;
        ctx.env_overrides.insert(
            "GROK_HOME".into(),
            home.path()
                .join(".poracode/grok-profiles/ns/work")
                .to_string_lossy()
                .into_owned(),
        );
        let host = Arc::new(FakeWsl::default());
        ctx.wsl = Some(Arc::new(WslSignIns::new(
            host.clone(),
            vec!["Ubuntu".into()],
        )));
        let spec = BUILTIN_COLLECTORS.iter().find(|spec| spec.id == "grok");
        let status = (spec.expect("collector").collect)(&ctx)["status"].clone();
        assert_ne!(status, "auth-missing");
        assert!(!host.asked.lock().unwrap().is_empty());
    }

    /// A distribution whose `agy` is of `version`.
    struct Agy {
        version: &'static str,
        signed_in: bool,
        asked: Mutex<Vec<String>>,
    }

    impl WslHost for Agy {
        fn running(&self) -> Vec<String> {
            vec!["Ubuntu".into()]
        }

        fn run(&self, _: &str, script: &str) -> Option<String> {
            self.asked.lock().unwrap().push(script.to_owned());
            if script.contains("--version") {
                return Some(format!("{}\n", self.version));
            }
            if script.contains("login --status") || script.contains("auth.json") {
                return self.signed_in.then(|| "ok\n".to_owned());
            }
            Some(
                r#"{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[
                    {"displayName":"Gemini Models",
                     "buckets":[{"window":"5h","remainingFraction":0.25}]}]}}}"#
                    .to_owned(),
            )
        }

        fn variable(&self, _: &str, _: &str) -> Option<String> {
            None
        }
    }

    #[test]
    fn antigravity_quota_is_read_from_a_distro_automatically_with_login_guards() {
        let home = tempfile::tempdir().expect("home");
        let collector = BUILTIN_COLLECTORS
            .iter()
            .find(|spec| spec.id == "antigravity")
            .expect("collector");
        for (version, signed_in, status, runs, calls_usage) in [
            ("1.6.2", true, "ok", 3, true),
            ("1.6.2", false, "auth-missing", 2, false),
            ("1.5.4", true, "ok", 3, true),
            ("1.5.4", false, "auth-missing", 2, false),
            ("1.1.10", true, "auth-missing", 1, false),
        ] {
            let host = Arc::new(Agy {
                version,
                signed_in,
                asked: Mutex::default(),
            });
            let mut ctx = context("antigravity", home.path());
            ctx.wsl = Some(Arc::new(WslSignIns::new(
                host.clone(),
                vec!["Ubuntu".into()],
            )));

            assert_eq!(
                (collector.collect)(&ctx)["status"],
                status,
                "{version} signed_in={signed_in}"
            );
            let asked = host.asked.lock().unwrap().clone();
            assert_eq!(asked.len(), runs, "{version} {asked:?}");
            assert_eq!(
                asked.iter().any(|script| script.contains("/usage")),
                calls_usage,
                "{version} {asked:?}"
            );
            assert!(asked.iter().all(|script| script.contains("</dev/null")));
        }
    }

    #[test]
    fn a_profile_never_borrows_the_distro_account() {
        let (statuses, asked) = statuses(true);
        assert!(statuses.iter().all(|status| status == "auth-missing"));
        assert!(asked.is_empty());
    }
}
