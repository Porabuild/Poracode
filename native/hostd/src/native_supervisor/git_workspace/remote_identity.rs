//! The confirmed repository behind an SSH origin, as the owning machine's SSH
//! configuration routes it. The configured Git remote is never rewritten.

use super::super::forges::{ForgeRuntime, Invocation, Place, SystemRuntime, ToolOutput};
use super::*;

const SSH_TIMEOUT: Duration = Duration::from_secs(10);
/// Status is re-read on every file change; SSH configuration rarely changes.
const ROUTE_TTL: Duration = Duration::from_secs(60);
const MAX_ROUTES: usize = 64;

/// A distro (`None` for this machine) and the arguments `ssh` was given.
type Route = (Option<String>, Vec<String>);

pub(super) struct RemoteIdentity {
    runtime: Arc<dyn ForgeRuntime>,
    /// The host each route reaches, `None` when that cannot be confirmed.
    routes: Mutex<HashMap<Route, (Instant, Option<String>)>>,
}

impl Default for RemoteIdentity {
    fn default() -> Self {
        Self::new(Arc::new(SystemRuntime::default()))
    }
}

impl RemoteIdentity {
    pub(super) fn new(runtime: Arc<dyn ForgeRuntime>) -> Self {
        Self {
            runtime,
            routes: Mutex::default(),
        }
    }

    /// `info` under the canonical HTTPS URL when its SSH origin is a direct
    /// route, otherwise unchanged. `has_ssh_overrides` is what Git's
    /// configuration says, when the caller already read it.
    pub(super) fn resolve(
        &self,
        location: &ProjectLocation,
        info: GitRemoteInfo,
        has_ssh_overrides: Option<bool>,
    ) -> GitRemoteInfo {
        self.confirmed(location, &info.url, has_ssh_overrides)
            .unwrap_or(info)
    }

    fn confirmed(
        &self,
        location: &ProjectLocation,
        origin: &str,
        has_ssh_overrides: Option<bool>,
    ) -> Option<GitRemoteInfo> {
        if has_ssh_overrides == Some(true) {
            return None;
        }
        let url = ssh_url(origin)?;
        let user = percent_decode_segment(url.username());
        let host = url.host_str()?;
        // SSH configuration's `Match exec` expands both without shell escaping.
        if !(user.is_empty() || is_ssh_token(&user)) || !is_ssh_token(host) {
            return None;
        }
        let place = match location {
            ProjectLocation::Posix { path, .. } | ProjectLocation::Windows { path, .. } => {
                Place::Host(PathBuf::from(path))
            }
            ProjectLocation::Wsl {
                distro, linux_path, ..
            } => Place::Wsl {
                distro: distro.clone(),
                cwd: linux_path.clone(),
            },
        };
        let env = self.runtime.environment(&place);
        if ["GIT_SSH", "GIT_SSH_COMMAND", "GIT_SSH_VARIANT"]
            .iter()
            .any(|key| env.get(*key).is_some_and(|value| !value.is_empty()))
        {
            return None;
        }
        if has_ssh_overrides.is_none() {
            let configured = exec_git_accepted(
                location,
                &[
                    "config",
                    "--get-regexp",
                    r"^(core\.sshcommand|ssh\.variant)$",
                ],
                &[1],
            )
            .ok()?;
            if !configured.trim().is_empty() {
                return None;
            }
        }
        let mut args = vec!["-G".to_owned()];
        if !user.is_empty() {
            args.extend(["-l".to_owned(), user]);
        }
        if let Some(port) = url.port() {
            args.extend(["-p".to_owned(), port.to_string()]);
        }
        args.extend(["--".to_owned(), host.to_owned()]);
        let hostname = self.route(&place, args)?;
        parse_remote_url(&format!("https://{hostname}{}", url.path()))
    }

    /// `ssh -G` only prints the configuration it would use: it neither connects
    /// nor prompts.
    fn route(&self, place: &Place, args: Vec<String>) -> Option<String> {
        let distro = match place {
            Place::Host(_) => None,
            Place::Wsl { distro, .. } => Some(distro.clone()),
        };
        let key: Route = (distro, args);
        let routes = || self.routes.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((at, hostname)) = routes().get(&key)
            && at.elapsed() < ROUTE_TTL
        {
            return hostname.clone();
        }
        let mut invocation = Invocation::new("ssh", &[]);
        invocation.args.clone_from(&key.1);
        invocation.timeout = SSH_TIMEOUT;
        let hostname = self
            .runtime
            .run(place, &invocation)
            .ok()
            .filter(ToolOutput::success)
            .and_then(|output| direct_hostname(&output.stdout));
        let mut routes = routes();
        if routes.len() >= MAX_ROUTES {
            routes.clear();
        }
        routes.insert(key, (Instant::now(), hostname.clone()));
        hostname
    }
}

/// The URL form of an `ssh://` or SCP-style origin.
fn ssh_url(origin: &str) -> Option<Url> {
    let url = if origin.contains("://") {
        Url::parse(origin)
    } else {
        // Git ends the SCP host at the first colon.
        let (authority, path) = origin.split_once(':')?;
        Url::parse(&format!("ssh://{authority}/{path}"))
    };
    url.ok().filter(|url| url.scheme() == "ssh")
}

fn is_ssh_token(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

/// The host `ssh -G` output connects to. A port or proxy can route the same
/// hostname to different repositories, so neither is confirmed.
fn direct_hostname(config: &str) -> Option<String> {
    let mut hostname = None;
    for line in config.lines() {
        let Some((key, value)) = line.split_once(' ') else {
            continue;
        };
        let value = value.trim();
        match key.to_ascii_lowercase().as_str() {
            "hostname" => hostname = hostname.or(Some(value)),
            "port" if value != "22" => return None,
            "proxycommand" | "proxyjump" if !value.eq_ignore_ascii_case("none") => return None,
            _ => {}
        }
    }
    hostname
        .filter(|name| is_ssh_token(name))
        .map(str::to_owned)
}

#[cfg(test)]
mod tests;
