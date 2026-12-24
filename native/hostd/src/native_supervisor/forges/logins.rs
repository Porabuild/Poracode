//! The hosts the user configured for `glab`, `tea` and the `*_HOST` variables.
//! They say which forge a self-hosted remote belongs to.

use super::*;

const UNREADABLE: &str = "Source host login configuration could not be read.";

/// No `Debug`: a login can hold a token.
pub(super) struct HostLogin {
    pub(super) forge: ForgeKind,
    /// The HTTPS origin, with the deployment's base path.
    pub(super) host: String,
    /// The name SSH remotes use when it differs from the web host.
    pub(super) ssh_host: Option<String>,
    pub(super) user: Option<String>,
    pub(super) token: Option<String>,
    pub(super) default: bool,
}

impl HostLogin {
    pub(super) fn serves(&self, remote: &ForgeRemote) -> bool {
        remote.is_on(&self.host) || self.is_ssh_host_of(&remote.host)
    }

    pub(super) fn is_ssh_host_of(&self, host: &str) -> bool {
        self.ssh_host.as_deref().is_some_and(|alias| {
            Url::parse(host)
                .ok()
                .is_some_and(|url| url.host_str() == Some(alias))
        })
    }
}

fn set<'a>(env: &'a BTreeMap<String, String>, key: &str) -> Option<&'a str> {
    env.get(key)
        .map(String::as_str)
        .filter(|value| !value.is_empty())
}

fn parse_yaml(text: &str) -> Result<Value, String> {
    if text.trim().is_empty() {
        return Ok(Value::Null);
    }
    serde_saphyr::from_str(text).map_err(|_| UNREADABLE.to_owned())
}

/// The entries of the `logins` list in `tea`'s configuration.
pub(super) fn tea_logins(text: &str) -> Result<Vec<HostLogin>, String> {
    let config = parse_yaml(text)?;
    let logins = config["logins"].as_array().map(Vec::as_slice);
    Ok(logins
        .unwrap_or_default()
        .iter()
        .filter_map(|entry| {
            let field = |name: &str| {
                entry[name]
                    .as_str()
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned)
            };
            let host = normalize_forge_host(&field("url")?).ok()?;
            Some(HostLogin {
                forge: if known_forge(&host) == Some(ForgeKind::Forgejo) {
                    ForgeKind::Forgejo
                } else {
                    ForgeKind::Gitea
                },
                host,
                ssh_host: field("ssh_host"),
                user: field("user"),
                token: field("token"),
                default: entry["default"] == true || entry["default"] == "true",
            })
        })
        .collect())
}

fn glab_logins(text: &str) -> Result<Vec<HostLogin>, String> {
    let config = parse_yaml(text)?;
    let Some(hosts) = config["hosts"].as_object() else {
        return Ok(Vec::new());
    };
    Ok(hosts
        .iter()
        .filter_map(|(name, entry)| {
            let base = entry["subfolder"].as_str().unwrap_or("").trim_matches('/');
            let base = if base.is_empty() {
                String::new()
            } else {
                format!("/{base}")
            };
            Some(HostLogin {
                forge: ForgeKind::GitLab,
                host: normalize_forge_host(&format!("https://{name}{base}")).ok()?,
                ssh_host: entry["ssh_host"]
                    .as_str()
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned),
                user: None,
                token: None,
                default: false,
            })
        })
        .collect())
}

/// Hosts named by environment variables. A value that is no HTTPS host names none.
fn environment_logins(env: &BTreeMap<String, String>) -> Vec<HostLogin> {
    [
        (ForgeKind::GitLab, "GITLAB_HOST"),
        (ForgeKind::Forgejo, "FORGEJO_HOST"),
        (ForgeKind::Gitea, "GITEA_HOST"),
        (ForgeKind::GitCafe, "CAFE_HOST"),
    ]
    .into_iter()
    .filter_map(|(forge, key)| {
        let gitlab = forge == ForgeKind::GitLab;
        let configured = set(env, key).or_else(|| set(env, "GITLAB_URI").filter(|_| gitlab))?;
        let configured = configured.trim_end_matches('/');
        let mut host = configured
            .strip_suffix("/api")
            .unwrap_or(configured)
            .trim_end_matches('/')
            .to_owned();
        if let Some(folder) = set(env, "GITLAB_SUBFOLDER").filter(|_| gitlab) {
            host = format!("{host}/{}", folder.trim_matches('/'));
        }
        Some(HostLogin {
            forge,
            host: normalize_forge_host(&host).ok()?,
            ssh_host: None,
            user: None,
            token: None,
            default: false,
        })
    })
    .collect()
}

impl ForgeService {
    /// Every host with a configured login on the project's machine.
    pub(super) fn host_logins(&self, place: &Place) -> Result<Vec<HostLogin>, String> {
        let env = self.runtime.environment(place);
        let mut logins = environment_logins(&env);
        if let Some(path) = self.tea_config_path(place, &env)
            && let Some(text) = self.runtime.read_file(place, &path)?
        {
            logins.extend(tea_logins(&text)?);
        }
        if let Some(text) = self.glab_config(place, &env)? {
            logins.extend(glab_logins(&text)?);
        }
        Ok(logins)
    }

    /// Where the GitCafe CLI keeps its logins, on every platform.
    pub(super) fn cafe_auth_file(
        &self,
        place: &Place,
        env: &BTreeMap<String, String>,
    ) -> Option<String> {
        let config = set(env, "XDG_CONFIG_HOME")
            .map(str::to_owned)
            .or_else(|| Some(format!("{}/.config", home_directory(place, env)?)))?;
        Some(format!("{config}/gitcafe/cafe.json"))
    }

    pub(super) fn tea_config_path(
        &self,
        place: &Place,
        env: &BTreeMap<String, String>,
    ) -> Option<String> {
        if let Some(path) = set(env, "TEA_CONFIG") {
            return Some(path.to_owned());
        }
        let config = set(env, "XDG_CONFIG_HOME")
            .or_else(|| set(env, "APPDATA"))
            .map(str::to_owned)
            .or_else(|| Some(format!("{}/.config", home_directory(place, env)?)))?;
        Some(format!("{config}/tea/config.yml"))
    }

    fn glab_config(
        &self,
        place: &Place,
        env: &BTreeMap<String, String>,
    ) -> Result<Option<String>, String> {
        if let Some(directory) = set(env, "GLAB_CONFIG_DIR") {
            return self
                .runtime
                .read_file(place, &format!("{directory}/config.yml"));
        }
        // Outside the project, whose own `glab` config must not decide.
        let invocation = Invocation::new("glab", &["config", "path"]);
        let reported = match self.runtime.run(&place.home_of(), &invocation) {
            Ok(output) => output,
            // Without `glab` there is no login to find.
            Err(_) => return Ok(None),
        };
        let reported = Some(reported.stdout.trim().to_owned())
            .filter(|path| reported.success() && path.ends_with(".yml") && !path.contains('\n'));
        // Not every `glab` reports the path, so also look where it keeps it.
        let home = home_directory(place, env);
        let platform = match place {
            Place::Host(_) if cfg!(windows) => Some("AppData/Local"),
            Place::Host(_) if cfg!(target_os = "macos") => Some("Library/Application Support"),
            _ => None,
        };
        let directories = set(env, "XDG_CONFIG_HOME")
            .map(str::to_owned)
            .into_iter()
            .chain(home.iter().flat_map(|home| {
                [Some(".config"), platform]
                    .into_iter()
                    .flatten()
                    .map(move |directory| format!("{home}/{directory}"))
            }))
            .map(|directory| format!("{directory}/glab-cli/config.yml"));
        for path in reported.into_iter().chain(directories) {
            if let Some(text) = self.runtime.read_file(place, &path)? {
                return Ok(Some(text));
            }
        }
        Ok(None)
    }
}

fn home_directory(place: &Place, env: &BTreeMap<String, String>) -> Option<String> {
    set(env, "HOME").map(str::to_owned).or_else(|| match place {
        Place::Host(_) => Some(
            crate::native_supervisor::binary_exec::user_home_dir()?
                .to_string_lossy()
                .into_owned(),
        ),
        Place::Wsl { .. } => None,
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn reads_the_logins_tea_wrote() {
        let logins = tea_logins(
            "logins:\n\
             - name: work\n\
             \x20 url: https://gitea.corp.test\n\
             \x20 token: \"abc\"\n\
             \x20 default: true\n\
             \x20 user: me\n\
             - name: other\n\
             \x20 url: https://gitea.com\n\
             preferences:\n\
             \x20 editor: false\n",
        )
        .unwrap();
        assert_eq!(logins.len(), 2);
        assert_eq!(logins[0].token.as_deref(), Some("abc"));
        assert!(logins[0].default);
        assert_eq!(logins[1].host, "https://gitea.com");
        assert_eq!(logins[1].token, None);
    }

    #[test]
    fn an_unreadable_config_does_not_quote_its_contents() {
        let error = tea_logins("logins: [secret-token\n").err();
        assert_eq!(error.as_deref(), Some(UNREADABLE));
    }
}
