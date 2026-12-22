//! Logins for hosts other than GitHub. A token from the environment is sent only
//! to the host it was configured for.

use super::*;

const TEA_UNAVAILABLE: &str =
    "Configure credentials scoped to this exact source host in the project's runtime.";

impl ForgeService {
    /// The `Authorization` header for `repo`, if the user has a login for it.
    pub(in crate::native_supervisor) fn api_auth_header(
        &self,
        repo: &ResolvedRepo,
    ) -> Result<Option<String>, String> {
        #[cfg(test)]
        if let Some(override_auth) = &self.api_auth_override {
            return Ok(Some(override_auth.clone()));
        }
        let env = self.runtime.environment(&repo.place);
        if let Some(header) = environment_credential(repo.forge, &repo.host, &env) {
            return Ok(Some(header));
        }
        let login = repo.account.as_ref().map(|account| account.login.as_str());
        match repo.forge {
            ForgeKind::GitLab => Ok(self
                .glab_token(&repo.place, &repo.host)
                .map(|token| format!("Bearer {token}"))),
            ForgeKind::Gitea | ForgeKind::Forgejo => Ok(self
                .tea_token(&repo.place, &env, &repo.host, login)?
                .map(|token| format!("token {token}"))),
            ForgeKind::AzureDevOps if known_forge(&repo.host) == Some(ForgeKind::AzureDevOps) => {
                crate::native_supervisor::forges_bitbucket_azure::azure_cli_access_token(
                    self,
                    &repo.place,
                )
                .map(Some)
            }
            _ => Ok(None),
        }
    }

    /// The token `glab` stored for this host, in its config file or a keyring.
    fn glab_token(&self, place: &Place, host: &str) -> Option<String> {
        let url = Url::parse(host).ok()?;
        let name = url.host_str()?;
        let name = url
            .port()
            .map_or_else(|| name.to_owned(), |port| format!("{name}:{port}"));
        let key = format!("glab\0{place:?}\0{host}");
        if let Some(token) = self.accounts.get(&key) {
            return Some(token);
        }
        let mut invocation = Invocation::new("glab", &["config", "get", "token", "--host", &name]);
        // Only what `glab` stored for the host: no token or repository override.
        invocation.env = [
            "GITLAB_TOKEN",
            "GITLAB_ACCESS_TOKEN",
            "GLAB_TOKEN",
            "OAUTH_TOKEN",
            "CI_JOB_TOKEN",
            "GLAB_REPO",
        ]
        .map(|key| (key.to_owned(), String::new()))
        .to_vec();
        // Outside the project, whose own `glab` config must not decide.
        let output = self.runtime.run(&place.home_of(), &invocation).ok()?;
        let token = output.stdout.trim();
        if !output.success() || token.is_empty() {
            return None;
        }
        self.accounts.put(key, token.to_owned());
        Some(token.to_owned())
    }

    /// The token `tea` stored for this host and login.
    fn tea_token(
        &self,
        place: &Place,
        env: &BTreeMap<String, String>,
        host: &str,
        login: Option<&str>,
    ) -> Result<Option<String>, String> {
        let set = |key: &str| env.get(key).filter(|value| !value.is_empty()).cloned();
        let path = set("TEA_CONFIG").or_else(|| {
            let config = set("XDG_CONFIG_HOME")
                .or_else(|| set("APPDATA"))
                .or_else(|| set("HOME").map(|home| format!("{home}/.config")))
                .or_else(|| match place {
                    Place::Host(_) => Some(format!(
                        "{}/.config",
                        crate::native_supervisor::binary_exec::user_home_dir()?.display()
                    )),
                    Place::Wsl { .. } => None,
                })?;
            Some(format!("{config}/tea/config.yml"))
        });
        let Some(path) = path else {
            return Ok(None);
        };
        let Some(text) = self.runtime.read_file(place, &path)? else {
            return Ok(None);
        };
        let mut matching: Vec<_> = tea_logins(&text)
            .into_iter()
            .filter(|entry| {
                entry
                    .get("url")
                    .and_then(|url| normalize_forge_host(url).ok())
                    .as_deref()
                    == Some(host)
                    && entry.get("token").is_some_and(|token| !token.is_empty())
                    && login
                        .is_none_or(|login| entry.get("user").map(String::as_str) == Some(login))
            })
            .collect();
        if matching.is_empty() {
            return Ok(None);
        }
        let default = matching
            .iter()
            .position(|entry| entry.get("default").map(String::as_str) == Some("true"));
        let chosen = match default {
            Some(index) => matching.swap_remove(index),
            None if matching.len() == 1 => matching.swap_remove(0),
            None => return Err(TEA_UNAVAILABLE.to_owned()),
        };
        Ok(chosen.get("token").cloned())
    }

    /// Who the host says the credential belongs to.
    pub(super) fn principal(&self, repo: &ResolvedRepo) -> Result<String, String> {
        let auth = self.api_auth_header(repo)?.ok_or(TEA_UNAVAILABLE)?;
        let root = self.api_root(repo);
        let key = format!(
            "principal\0{:?}\0{root}\0{}",
            repo.place,
            sha256_hex(auth.as_bytes())
        );
        if let Some(login) = self.accounts.get(&key) {
            return Ok(login);
        }
        let viewer = match repo.forge {
            ForgeKind::GitCafe => {
                self.http_json(repo, "GET", &format!("{root}/auth/principal"), None)?
            }
            ForgeKind::AzureDevOps => self.http_json(
                repo,
                "GET",
                &format!("{root}/_apis/connectionData?api-version=7.1-preview.1"),
                None,
            )?["authenticatedUser"]
                .take(),
            _ => self.http_json(repo, "GET", &format!("{root}/user"), None)?,
        };
        let azure_id = (repo.forge == ForgeKind::AzureDevOps).then_some("id");
        let login = azure_id
            .into_iter()
            .chain(["username", "login", "handle", "uniqueName", "uuid", "id"])
            .find_map(|field| match &viewer[field] {
                Value::String(text) if !text.is_empty() => Some(text.clone()),
                Value::Number(number) => Some(number.to_string()),
                _ => None,
            })
            .ok_or_else(|| ACCOUNT_MISMATCH.to_owned())?;
        self.accounts.put(key, login.clone());
        Ok(login)
    }
}

/// The header from environment variables, if they are meant for `host`.
fn environment_credential(
    forge: ForgeKind,
    host: &str,
    env: &BTreeMap<String, String>,
) -> Option<String> {
    let var = |key: &str| env.get(key).filter(|value| !value.is_empty()).cloned();
    let is_host = |configured: String| normalize_forge_host(&configured).is_ok_and(|c| c == host);
    let scoped = |token: Option<String>, configured: Option<String>, fallback: &str| {
        token.filter(|_| is_host(configured.unwrap_or_else(|| fallback.to_owned())))
    };
    let trimmed = |value: String| {
        let value = value.trim_end_matches('/');
        value.strip_suffix("/api").unwrap_or(value).to_owned()
    };
    match forge {
        ForgeKind::GitHub => None,
        ForgeKind::GitLab => {
            let token = var("GITLAB_TOKEN")
                .or_else(|| var("GITLAB_ACCESS_TOKEN"))
                .or_else(|| var("GLAB_TOKEN"));
            let configured = var("GITLAB_HOST")
                .or_else(|| var("GITLAB_URI"))
                .unwrap_or_else(|| "https://gitlab.com".to_owned());
            let subfolder = var("GITLAB_SUBFOLDER")
                .map(|folder| format!("/{}", folder.trim_matches('/')))
                .unwrap_or_default();
            let configured = format!("{}{subfolder}", configured.trim_end_matches('/'));
            scoped(token, Some(configured), "").map(|token| format!("Bearer {token}"))
        }
        ForgeKind::Forgejo => scoped(
            var("FORGEJO_TOKEN"),
            var("FORGEJO_HOST"),
            "https://codeberg.org",
        )
        .map(|token| format!("token {token}")),
        ForgeKind::Gitea => scoped(var("GITEA_TOKEN"), var("GITEA_HOST"), "https://gitea.com")
            .map(|token| format!("token {token}")),
        ForgeKind::GitCafe => scoped(
            var("CAFE_TOKEN"),
            var("CAFE_HOST").map(trimmed),
            "https://git.cafe",
        )
        .map(|token| format!("Bearer {token}")),
        ForgeKind::Bitbucket => {
            if host != "https://bitbucket.org" {
                return None;
            }
            if let Some(token) = var("BITBUCKET_ACCESS_TOKEN") {
                return Some(format!("Bearer {token}"));
            }
            let (email, token) = (var("BITBUCKET_EMAIL")?, var("BITBUCKET_API_TOKEN")?);
            Some(basic(&format!("{email}:{token}")))
        }
        ForgeKind::AzureDevOps => {
            let token = var("AZURE_DEVOPS_EXT_PAT")?;
            let meant_for_host = match var("AZURE_DEVOPS_ORG_SERVICE_URL") {
                Some(organization) => is_host(organization),
                None => known_forge(host) == Some(ForgeKind::AzureDevOps),
            };
            meant_for_host.then(|| basic(&format!(":{token}")))
        }
    }
}

fn basic(credentials: &str) -> String {
    format!(
        "Basic {}",
        base64::engine::general_purpose::STANDARD.encode(credentials)
    )
}

/// The entries of the `logins` list in `tea`'s YAML, which holds flat values.
fn tea_logins(text: &str) -> Vec<BTreeMap<String, String>> {
    let mut logins: Vec<BTreeMap<String, String>> = Vec::new();
    let mut in_logins = false;
    let mut item_indent = None;
    for line in text.lines() {
        let content = line.trim_start();
        if content.is_empty() || content.starts_with('#') {
            continue;
        }
        let indent = line.len() - content.len();
        if indent == 0 && !content.starts_with('-') {
            in_logins = content.trim_end() == "logins:";
            continue;
        }
        if !in_logins {
            continue;
        }
        let (field, indent) = match content.strip_prefix("- ") {
            Some(rest) if item_indent.is_none_or(|item| item == indent) => {
                item_indent = Some(indent);
                logins.push(BTreeMap::new());
                (rest, indent + 2)
            }
            _ => (content, indent),
        };
        // Deeper values belong to nested maps.
        if item_indent.is_some_and(|item| indent != item + 2) {
            continue;
        }
        if let Some((key, value)) = field.split_once(':')
            && let Some(login) = logins.last_mut()
        {
            let value = value.trim().trim_matches(['"', '\'']);
            login.insert(key.trim().to_owned(), value.to_owned());
        }
    }
    logins
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
            .collect()
    }

    #[test]
    fn environment_tokens_go_only_to_their_own_host() {
        let vars = env(&[
            ("GITLAB_TOKEN", "gl"),
            ("GITEA_TOKEN", "gt"),
            ("BITBUCKET_ACCESS_TOKEN", "bb"),
            ("AZURE_DEVOPS_EXT_PAT", "az"),
        ]);
        let header = |forge, host| environment_credential(forge, host, &vars);
        assert_eq!(
            header(ForgeKind::GitLab, "https://gitlab.com").as_deref(),
            Some("Bearer gl")
        );
        assert_eq!(header(ForgeKind::GitLab, "https://gitlab.evil.test"), None);
        assert_eq!(header(ForgeKind::Gitea, "https://gitea.evil.test"), None);
        assert_eq!(header(ForgeKind::Bitbucket, "https://bb.evil.test"), None);
        assert_eq!(header(ForgeKind::AzureDevOps, "https://evil.test"), None);

        let vars = env(&[("GITLAB_TOKEN", "gl"), ("GITLAB_HOST", "git.corp.test")]);
        assert_eq!(
            environment_credential(ForgeKind::GitLab, "https://git.corp.test", &vars).as_deref(),
            Some("Bearer gl")
        );
        assert_eq!(
            environment_credential(ForgeKind::GitLab, "https://gitlab.com", &vars),
            None
        );
    }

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
        );
        assert_eq!(logins.len(), 2);
        assert_eq!(logins[0]["token"], "abc");
        assert_eq!(logins[0]["default"], "true");
        assert_eq!(logins[1]["url"], "https://gitea.com");
        assert!(!logins[1].contains_key("editor"));
    }
}
