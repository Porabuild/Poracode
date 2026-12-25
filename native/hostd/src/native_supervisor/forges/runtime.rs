//! Runs git and the source-host tools where a project lives: on this machine or
//! inside its WSL distro. Every process is bounded, and extra variables, which
//! can hold tokens, travel in the process environment and never in arguments.

use std::collections::BTreeMap;
#[cfg(not(windows))]
use std::path::Path;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::native_supervisor::{binary_exec, git_workspace, wsl};

pub(in crate::native_supervisor) const TOOL_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_OUTPUT_BYTES: usize = 50 * 1024 * 1024;
const MAX_CONFIG_BYTES: u64 = 2 * 1024 * 1024;

/// The variables git, the source-host tools and their logins read.
const ENV_KEYS: &[&str] = &[
    "PATH",
    "HOME",
    "APPDATA",
    "XDG_CONFIG_HOME",
    "SSH_AUTH_SOCK",
    "GNUPGHOME",
    "GIT_SSH",
    "GIT_SSH_COMMAND",
    "GIT_SSH_VARIANT",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "NODE_USE_ENV_PROXY",
    "NODE_OPTIONS",
    "NODE_EXTRA_CA_CERTS",
    "GH_CONFIG_DIR",
    "GH_HOST",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
    "GLAB_CONFIG_DIR",
    "GITLAB_HOST",
    "GITLAB_URI",
    "GITLAB_SUBFOLDER",
    "GITLAB_TOKEN",
    "GITLAB_ACCESS_TOKEN",
    "GLAB_TOKEN",
    "TEA_CONFIG",
    "GITEA_HOST",
    "GITEA_TOKEN",
    "FORGEJO_HOST",
    "FORGEJO_TOKEN",
    "BITBUCKET_ACCESS_TOKEN",
    "BITBUCKET_EMAIL",
    "BITBUCKET_API_TOKEN",
    "AZURE_DEVOPS_EXT_PAT",
    "AZURE_DEVOPS_ORG_SERVICE_URL",
    "CAFE_HOST",
    "CAFE_TOKEN",
    "CAFE_AUTH_FILE",
];

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub(in crate::native_supervisor) enum Place {
    Host(PathBuf),
    Wsl { distro: String, cwd: String },
}

impl Place {
    pub(in crate::native_supervisor) fn from_location(location: &Value) -> Result<Self, String> {
        let field = |name: &str| {
            location[name]
                .as_str()
                .filter(|value| !value.is_empty())
                .ok_or_else(|| format!("projectLocation.{name} is required"))
        };
        match location["kind"].as_str() {
            Some("posix" | "windows") => Ok(Self::Host(PathBuf::from(field("path")?))),
            Some("wsl") => Ok(Self::Wsl {
                distro: wsl::validate_distro_name(field("distro")?)?.to_owned(),
                cwd: field("linuxPath")?.to_owned(),
            }),
            _ => Err("Unsupported projectLocation.kind".to_owned()),
        }
    }

    /// The user's home on the same machine.
    pub(in crate::native_supervisor) fn home_of(&self) -> Self {
        match self {
            Self::Host(_) => Self::home(),
            Self::Wsl { distro, .. } => Self::Wsl {
                distro: distro.clone(),
                cwd: "~".to_owned(),
            },
        }
    }

    /// For calls that belong to no project.
    pub(in crate::native_supervisor) fn home() -> Self {
        Self::Host(binary_exec::user_home_dir().unwrap_or_else(|| PathBuf::from(".")))
    }

    /// The directory as this process can open it.
    pub(in crate::native_supervisor) fn fs_path(&self) -> PathBuf {
        match self {
            Self::Host(path) => path.clone(),
            Self::Wsl { distro, cwd } => PathBuf::from(format!(
                r"\\wsl.localhost\{distro}{}",
                cwd.replace('/', "\\")
            )),
        }
    }

    /// Which machine, for messages.
    pub(in crate::native_supervisor) fn label(&self) -> String {
        match self {
            Self::Host(_) => "localhost".to_owned(),
            Self::Wsl { distro, .. } => format!("localhost / WSL {distro}"),
        }
    }
}

#[derive(Clone, Debug)]
pub(in crate::native_supervisor) struct Invocation {
    pub program: String,
    pub args: Vec<String>,
    /// Extra variables. They override the user's own.
    pub env: Vec<(String, String)>,
    pub input: Vec<u8>,
    pub timeout: Duration,
}

impl Invocation {
    pub(in crate::native_supervisor) fn new(program: &str, args: &[&str]) -> Self {
        Self {
            program: program.to_owned(),
            args: args.iter().map(|arg| (*arg).to_owned()).collect(),
            env: Vec::new(),
            input: Vec::new(),
            timeout: TOOL_TIMEOUT,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub(in crate::native_supervisor) struct ToolOutput {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

impl ToolOutput {
    pub(in crate::native_supervisor) fn success(&self) -> bool {
        self.code == Some(0)
    }
}

#[derive(Debug)]
pub(in crate::native_supervisor) enum RunError {
    /// The program is not installed.
    Missing,
    Failed(String),
}

/// The message catalog's words for a source control tool that failed. It
/// carries none of the tool's output, which can hold credentials.
pub(in crate::native_supervisor) const COMMAND_FAILED: &str =
    "Source control command {command} failed. Check its installation and host login.";
pub(in crate::native_supervisor) const WSL_UNAVAILABLE: &str =
    "WSL bridge unavailable for source control.";

pub(in crate::native_supervisor) fn command_failed(program: &str) -> String {
    COMMAND_FAILED.replace("{command}", program)
}

pub(in crate::native_supervisor) trait ForgeRuntime:
    Send + Sync
{
    fn run(&self, place: &Place, invocation: &Invocation) -> Result<ToolOutput, RunError>;
    /// The `ENV_KEYS` variables as the project's tools see them.
    fn environment(&self, place: &Place) -> BTreeMap<String, String>;
    /// `None` when there is no such file.
    fn read_file(&self, place: &Place, path: &str) -> Result<Option<String>, String>;
}

/// The variables the distro's login shell set, briefly kept.
type DistroEnvs = BTreeMap<String, (Instant, Arc<BTreeMap<String, String>>)>;

#[cfg(not(windows))]
type DirenvVars = Vec<(String, String)>;

/// What `direnv` set for one directory. Commands that start together share it.
#[cfg(not(windows))]
#[derive(Default)]
struct DirenvLoad {
    /// Unset while `direnv` runs, then when it finished and what it set.
    done: std::sync::OnceLock<Option<(Instant, DirenvVars)>>,
}

#[cfg(not(windows))]
impl DirenvLoad {
    fn is_current(&self) -> bool {
        match self.done.get() {
            None => true,
            Some(answer) => answer
                .as_ref()
                .is_some_and(|(at, _)| at.elapsed() < DIRENV_TTL),
        }
    }
}

/// One request runs several `gh` commands, and each would load `direnv` again.
/// Kept as briefly as verified accounts are, so an edited `.envrc` applies soon.
#[cfg(not(windows))]
const DIRENV_TTL: Duration = Duration::from_secs(10);

#[derive(Default)]
pub(in crate::native_supervisor) struct SystemRuntime {
    distro_envs: Mutex<DistroEnvs>,
    #[cfg(not(windows))]
    direnv_loads: Mutex<BTreeMap<PathBuf, Arc<DirenvLoad>>>,
}

const DISTRO_ENV_TTL: Duration = Duration::from_secs(60);

impl SystemRuntime {
    fn distro_env(&self, distro: &str) -> Arc<BTreeMap<String, String>> {
        let cache = || self.distro_envs.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((at, env)) = cache().get(distro)
            && at.elapsed() < DISTRO_ENV_TTL
        {
            return Arc::clone(env);
        }
        // Starting a login shell can take seconds; other distros must not wait.
        let Some(mut captured) = git_workspace::wsl_full_login_env(distro) else {
            eprintln!("poracode-hostd: could not read the login environment of {distro}");
            return Arc::default();
        };
        captured.retain(|key, value| ENV_KEYS.contains(&key.as_str()) && !value.is_empty());
        let captured = Arc::new(captured);
        cache().insert(distro.to_owned(), (Instant::now(), Arc::clone(&captured)));
        captured
    }

    fn run_host(&self, cwd: &PathBuf, invocation: &Invocation) -> Result<ToolOutput, RunError> {
        let login = host_login_env();
        let dirs = login.get("PATH").map(|path| {
            let mut dirs: Vec<_> = std::env::split_paths(path).collect();
            dirs.extend(binary_exec::default_search_dirs());
            dirs
        });
        let bin = binary_exec::resolve_binary_with_search(&invocation.program, dirs.as_deref())
            .ok_or(RunError::Missing)?;
        let mut command = binary_exec::command_for_binary(&bin, &invocation.args);
        command.current_dir(cwd).envs(&login);
        if invocation.program == "gh" {
            // Only a repository Poracode selects may override the one at `cwd`.
            command.env_remove("GH_REPO");
            #[cfg(not(windows))]
            self.apply_direnv(&mut command, cwd, &login)?;
        }
        command.envs(invocation.env.iter().map(|(key, value)| (key, value)));
        finish(command, invocation)
    }
}

#[cfg(not(windows))]
impl SystemRuntime {
    /// Apply the project's `.envrc`, as `gh` run in its terminal would see it.
    fn apply_direnv(
        &self,
        command: &mut std::process::Command,
        cwd: &Path,
        login: &BTreeMap<String, String>,
    ) -> Result<(), RunError> {
        let disabled = std::env::var("DIRENV_DISABLE")
            .is_ok_and(|value| value == "1" || value.eq_ignore_ascii_case("true"));
        let Some(direnv) = binary_exec::resolve_binary("direnv").filter(|_| !disabled) else {
            return Ok(());
        };
        let env = self
            .direnv_env(cwd, || load_direnv(&direnv, cwd, login))
            .ok_or_else(|| {
                RunError::Failed(
                    "Could not load the project's direnv environment. Check direnv status in the project directory."
                        .to_owned(),
                )
            })?;
        command.env_clear().envs(env);
        Ok(())
    }

    /// `load`'s answer for `cwd`, reused briefly. A failure is never kept.
    fn direnv_env(
        &self,
        cwd: &Path,
        load: impl FnOnce() -> Option<DirenvVars>,
    ) -> Option<DirenvVars> {
        let loads = || self.direnv_loads.lock().unwrap_or_else(|p| p.into_inner());
        let shared = {
            let mut loads = loads();
            loads.retain(|_, known| known.is_current());
            Arc::clone(loads.entry(cwd.to_path_buf()).or_default())
        };
        // Outside the lock: other directories must not wait for this one.
        let done = shared
            .done
            .get_or_init(|| load().map(|env| (Instant::now(), env)));
        done.as_ref().map(|(_, env)| env.clone())
    }
}

fn finish(command: std::process::Command, invocation: &Invocation) -> Result<ToolOutput, RunError> {
    let output = binary_exec::run_command_with_io(
        command,
        invocation.timeout,
        &invocation.input,
        MAX_OUTPUT_BYTES,
    )
    .map_err(|error| {
        eprintln!(
            "poracode-hostd: {} did not run: {error}",
            invocation.program
        );
        RunError::Failed(command_failed(&invocation.program))
    })?;
    Ok(ToolOutput {
        code: output.status.code(),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    })
}

/// A host started from the desktop has a minimal PATH.
fn host_login_env() -> BTreeMap<String, String> {
    #[cfg(not(windows))]
    {
        crate::native_supervisor::detection::binary::posix_login_shell_env().unwrap_or_default()
    }
    #[cfg(windows)]
    {
        BTreeMap::new()
    }
}

/// The variables a command in `cwd` gets from `direnv`, or `None` when it fails.
#[cfg(not(windows))]
fn load_direnv(direnv: &Path, cwd: &Path, login: &BTreeMap<String, String>) -> Option<DirenvVars> {
    let args = ["exec", ".", "/usr/bin/env", "-0"].map(str::to_owned);
    let mut load = binary_exec::command_for_binary(direnv, &args);
    load.current_dir(cwd).envs(login);
    let output =
        binary_exec::run_command_with_io(load, Duration::from_secs(15), &[], 2 << 20).ok()?;
    output.status.success().then(|| {
        String::from_utf8_lossy(&output.stdout)
            .split('\0')
            .filter_map(|entry| entry.split_once('='))
            .filter(|(key, _)| !key.is_empty() && *key != "GH_REPO")
            .map(|(key, value)| (key.to_owned(), value.to_owned()))
            .collect()
    })
}

/// The `wsl.exe` arguments and environment for one run inside a distro.
/// Only the distro's PATH is an argument; everything else crosses in `WSLENV`.
fn wsl_launch(
    distro: &str,
    cwd: &str,
    invocation: &Invocation,
    login: &BTreeMap<String, String>,
    inherited_wslenv: &str,
) -> (Vec<String>, Vec<(String, String)>) {
    let mut command = Vec::new();
    if let Some(path) = login.get("PATH") {
        command.push("env".to_owned());
        command.push(format!("PATH={path}"));
    }
    command.push(invocation.program.clone());
    command.extend(invocation.args.iter().cloned());
    let args = wsl::exec_args(distro, Some(cwd), command);

    let mut vars = login.clone();
    vars.extend(invocation.env.iter().cloned());
    for local in ["PATH", "HOME", "APPDATA"] {
        vars.remove(local);
    }
    let mut wslenv: Vec<String> = inherited_wslenv
        .split(':')
        .filter(|entry| {
            let name = entry.split('/').next().unwrap_or_default();
            !name.is_empty() && !vars.contains_key(name)
        })
        .map(str::to_owned)
        .collect();
    wslenv.extend(vars.keys().map(|key| format!("{key}/u")));
    let mut env: Vec<(String, String)> = vars.into_iter().collect();
    env.push(("WSLENV".to_owned(), wslenv.join(":")));
    (args, env)
}

impl ForgeRuntime for SystemRuntime {
    fn run(&self, place: &Place, invocation: &Invocation) -> Result<ToolOutput, RunError> {
        match place {
            Place::Host(cwd) => self.run_host(cwd, invocation),
            Place::Wsl { distro, cwd } => {
                if !cfg!(windows) {
                    return Err(RunError::Failed(WSL_UNAVAILABLE.to_owned()));
                }
                let (args, env) = wsl_launch(
                    distro,
                    cwd,
                    invocation,
                    &self.distro_env(distro),
                    &std::env::var("WSLENV").unwrap_or_default(),
                );
                let mut command = binary_exec::hidden_command("wsl.exe");
                command.args(args).envs(env);
                let output = finish(command, invocation)?;
                // `env` could not find the program.
                if output.code == Some(127) {
                    return Err(RunError::Missing);
                }
                Ok(output)
            }
        }
    }

    fn environment(&self, place: &Place) -> BTreeMap<String, String> {
        match place {
            Place::Wsl { distro, .. } => self.distro_env(distro).as_ref().clone(),
            Place::Host(_) => {
                let mut env: BTreeMap<_, _> = ENV_KEYS
                    .iter()
                    .filter_map(|key| Some(((*key).to_owned(), std::env::var(key).ok()?)))
                    .collect();
                env.extend(
                    host_login_env()
                        .into_iter()
                        .filter(|(key, _)| ENV_KEYS.contains(&key.as_str())),
                );
                env.retain(|_, value| !value.is_empty());
                env
            }
        }
    }

    fn read_file(&self, place: &Place, path: &str) -> Result<Option<String>, String> {
        let unreadable = || "Source host login configuration could not be read.".to_owned();
        match place {
            Place::Host(_) => {
                use std::io::Read as _;
                let file = match std::fs::File::open(path) {
                    Ok(file) => file,
                    Err(error)
                        if matches!(
                            error.kind(),
                            std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                        ) =>
                    {
                        return Ok(None);
                    }
                    Err(_) => return Err(unreadable()),
                };
                let mut text = String::new();
                file.take(MAX_CONFIG_BYTES)
                    .read_to_string(&mut text)
                    .map_err(|_| unreadable())?;
                Ok(Some(text))
            }
            Place::Wsl { .. } => {
                let script = r#"[ -e "$1" ] || exit 44; exec head -c 2097152 -- "$1""#;
                let invocation = Invocation::new("/bin/sh", &["-c", script, "sh", path]);
                let output = self.run(place, &invocation).map_err(|_| unreadable())?;
                match output.code {
                    Some(0) => Ok(Some(output.stdout)),
                    Some(44) => Ok(None),
                    _ => Err(unreadable()),
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn a_wsl_run_keeps_tokens_and_proxies_off_the_command_line() {
        let login = BTreeMap::from(
            [
                ("PATH", "/usr/bin"),
                ("HTTPS_PROXY", "http://user:proxy-secret@proxy"),
                ("GH_TOKEN", "ambient-secret"),
                ("HOME", "/home/me"),
            ]
            .map(|(k, v)| (k.to_owned(), v.to_owned())),
        );
        let mut invocation = Invocation::new("gh", &["pr", "view", "1"]);
        invocation.env = vec![("GH_TOKEN".into(), "account-secret".into())];

        let (args, env) = wsl_launch("Ubuntu", "/repo", &invocation, &login, "WT_SESSION/u");

        assert_eq!(
            args,
            [
                "-d",
                "Ubuntu",
                "--cd",
                "/repo",
                "--exec",
                "env",
                "PATH=/usr/bin",
                "gh",
                "pr",
                "view",
                "1"
            ]
        );
        let env: BTreeMap<_, _> = env.into_iter().collect();
        assert_eq!(env["GH_TOKEN"], "account-secret");
        assert_eq!(env["HTTPS_PROXY"], "http://user:proxy-secret@proxy");
        assert_eq!(env["WSLENV"], "WT_SESSION/u:GH_TOKEN/u:HTTPS_PROXY/u");
        assert!(!env.contains_key("HOME") && !env.contains_key("PATH"));
    }

    #[test]
    fn a_wsl_location_uses_the_distro_path() {
        let place = Place::from_location(&serde_json::json!({
            "kind": "wsl",
            "distro": "Ubuntu",
            "linuxPath": "/home/me/repo",
            "uncPath": r"\\wsl.localhost\Ubuntu\home\me\repo",
        }))
        .unwrap();
        assert_eq!(
            place,
            Place::Wsl {
                distro: "Ubuntu".into(),
                cwd: "/home/me/repo".into()
            }
        );
        assert_eq!(
            place.fs_path(),
            PathBuf::from(r"\\wsl.localhost\Ubuntu\home\me\repo")
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn commands_that_start_together_load_direnv_once_and_a_failure_is_not_kept() {
        let runtime = SystemRuntime::default();
        let cwd = PathBuf::from("/repo");
        let loads = std::sync::atomic::AtomicUsize::new(0);
        let load = |answer: Option<&str>| {
            loads.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(20));
            answer.map(|value| vec![("GH_TOKEN".to_owned(), value.to_owned())])
        };
        assert!(runtime.direnv_env(&cwd, || load(None)).is_none());
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    let env = runtime.direnv_env(&cwd, || load(Some("token"))).unwrap();
                    assert_eq!(env[0].1, "token");
                });
            }
        });
        assert_eq!(loads.load(std::sync::atomic::Ordering::SeqCst), 2);
        // Another directory has its own environment.
        let other = PathBuf::from("/other");
        assert!(runtime.direnv_env(&other, || load(Some("other"))).is_some());
        assert_eq!(loads.load(std::sync::atomic::Ordering::SeqCst), 3);
    }
}
