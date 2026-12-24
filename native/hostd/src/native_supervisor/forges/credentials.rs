//! Logins for hosts other than GitHub. A token from the environment is sent only
//! to the host it was configured for.

use super::logins::tea_logins;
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
            ForgeKind::GitCafe => Ok(self
                .cafe_token(&repo.place, &env, &repo.host)?
                .map(|token| format!("Bearer {token}"))),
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

    /// The token `cafe auth login` stored for this host. The CLI's public
    /// login file must name this exact deployment before it is asked for one,
    /// because its keyring is indexed by host name alone.
    fn cafe_token(
        &self,
        place: &Place,
        env: &BTreeMap<String, String>,
        host: &str,
    ) -> Result<Option<String>, String> {
        let Some(url) = Url::parse(host).ok() else {
            return Ok(None);
        };
        let Some(name) = url.host_str() else {
            return Ok(None);
        };
        let name = url
            .port()
            .map_or_else(|| name.to_owned(), |port| format!("{name}:{port}"));
        let key = format!("cafe\0{place:?}\0{host}");
        if let Some(token) = self.accounts.get(&key) {
            return Ok(Some(token));
        }
        let Some(path) = env
            .get("CAFE_AUTH_FILE")
            .filter(|path| !path.is_empty())
            .cloned()
            .or_else(|| self.cafe_auth_file(place, env))
        else {
            return Ok(None);
        };
        let Some(text) = self.runtime.read_file(place, &path)? else {
            return Ok(None);
        };
        let Ok(stored) = serde_json::from_str::<Value>(&text) else {
            return Err(TEA_UNAVAILABLE.to_owned());
        };
        let login = &stored["hosts"][&name];
        let Some(api_url) = login["apiUrl"].as_str().filter(|_| stored["version"] == 1) else {
            return Ok(None);
        };
        let origin = api_url.trim_end_matches('/');
        let origin = origin.strip_suffix("/api").unwrap_or(origin);
        if normalize_forge_host(origin).ok().as_deref() != Some(host) {
            return Ok(None);
        }
        // Only what names the login: a token kept in the file is not handed on.
        let mut public = json!({ "apiUrl": api_url });
        if let Some(user) = login["username"].as_str().filter(|user| !user.is_empty()) {
            public["username"] = json!(user);
        }
        if let Some(expires) = login.get("expiresAt") {
            public["expiresAt"] = expires.clone();
        }
        let document = json!({ "version": 1, "hosts": { &name: public } }).to_string();
        let ask = |auth_file: String| {
            let mut invocation = Invocation::new(
                "cafe",
                &[
                    "auth",
                    "http",
                    "credential",
                    "get",
                    "--host",
                    &format!("{host}/api"),
                    "--no-input",
                    "--no-update-check",
                ],
            );
            invocation.env = vec![
                ("CAFE_AUTH_FILE".to_owned(), auth_file),
                ("CAFE_TOKEN".to_owned(), String::new()),
                ("CAFE_GIT_HOST".to_owned(), name.clone()),
            ];
            invocation.input = format!("protocol=https\nhost={name}\n\n").into_bytes();
            self.runtime.run(&place.home_of(), &invocation).ok()
        };
        let output = match place {
            Place::Host(_) => {
                let failed = |_| TEA_UNAVAILABLE.to_owned();
                let directory = tempfile::tempdir().map_err(failed)?;
                let file = directory.path().join("cafe.json");
                std::fs::write(&file, &document).map_err(failed)?;
                ask(file.to_string_lossy().into_owned())
            }
            Place::Wsl { .. } => {
                let script =
                    r#"umask 077; d=$(mktemp -d) && cat > "$d/cafe.json" && printf %s "$d""#;
                let mut write = Invocation::new("/bin/sh", &["-c", script]);
                write.input = document.into_bytes();
                let directory = self
                    .runtime
                    .run(&place.home_of(), &write)
                    .ok()
                    .filter(|output| output.success() && output.stdout.starts_with('/'))
                    .map(|output| output.stdout.trim_end().to_owned())
                    .ok_or_else(|| TEA_UNAVAILABLE.to_owned())?;
                let output = ask(format!("{directory}/cafe.json"));
                let remove =
                    Invocation::new("/bin/sh", &["-c", r#"rm -rf -- "$1""#, "sh", &directory]);
                if self.runtime.run(&place.home_of(), &remove).is_err() {
                    eprintln!("poracode-hostd: could not remove a temporary GitCafe login copy");
                }
                output
            }
        };
        let token = output.filter(ToolOutput::success).and_then(|output| {
            output
                .stdout
                .lines()
                .find_map(|line| line.strip_prefix("password="))
                .map(str::trim)
                .filter(|token| !token.is_empty())
                .map(str::to_owned)
        });
        if let Some(token) = &token {
            self.accounts.put(key, token.clone());
        }
        Ok(token)
    }

    /// The token `tea` stored for this host and login.
    fn tea_token(
        &self,
        place: &Place,
        env: &BTreeMap<String, String>,
        host: &str,
        login: Option<&str>,
    ) -> Result<Option<String>, String> {
        let Some(path) = self.tea_config_path(place, env) else {
            return Ok(None);
        };
        let Some(text) = self.runtime.read_file(place, &path)? else {
            return Ok(None);
        };
        let mut matching: Vec<_> = tea_logins(&text)?
            .into_iter()
            .filter(|entry| {
                entry.host == host
                    && entry.token.is_some()
                    && login.is_none_or(|login| entry.user.as_deref() == Some(login))
            })
            .collect();
        if matching.is_empty() {
            return Ok(None);
        }
        let default = matching.iter().position(|entry| entry.default);
        let chosen = match default {
            Some(index) => matching.swap_remove(index),
            None if matching.len() == 1 => matching.swap_remove(0),
            None => return Err(TEA_UNAVAILABLE.to_owned()),
        };
        Ok(chosen.token)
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
}

#[cfg(test)]
mod cafe_tests {
    #![allow(clippy::unwrap_used)]
    use std::sync::{Arc, Mutex};

    use super::*;

    /// A machine with one GitCafe CLI login file.
    struct Machine {
        login_file: String,
        calls: Mutex<Vec<Invocation>>,
    }

    impl ForgeRuntime for Machine {
        fn run(&self, _: &Place, invocation: &Invocation) -> Result<ToolOutput, RunError> {
            self.calls.lock().unwrap().push(invocation.clone());
            let stdout = match invocation.program.as_str() {
                "cafe" => {
                    let copy = invocation
                        .env
                        .iter()
                        .find(|(key, _)| key == "CAFE_AUTH_FILE")
                        .unwrap();
                    // On this machine the sanitized copy is a real file.
                    if let Ok(text) = std::fs::read_to_string(&copy.1) {
                        assert!(!text.contains("on-disk-token"), "{text}");
                    }
                    "username=me\npassword=from-keyring\n"
                }
                _ if invocation.input.is_empty() => "",
                _ => "/tmp/scratch",
            };
            Ok(ToolOutput {
                code: Some(0),
                stdout: stdout.to_owned(),
                stderr: String::new(),
            })
        }

        fn environment(&self, _: &Place) -> BTreeMap<String, String> {
            BTreeMap::from([("HOME".to_owned(), "/home/me".to_owned())])
        }

        fn read_file(&self, _: &Place, path: &str) -> Result<Option<String>, String> {
            Ok((path == "/home/me/.config/gitcafe/cafe.json").then(|| self.login_file.clone()))
        }
    }

    fn machine(api_url: &str) -> (ForgeService, Arc<Machine>) {
        let login_file = json!({ "version": 1, "hosts": { "git.cafe": {
            "apiUrl": api_url, "username": "me", "token": "on-disk-token" } } })
        .to_string();
        let runtime = Arc::new(Machine {
            login_file,
            calls: Mutex::default(),
        });
        let mut service = ForgeService::new(std::env::temp_dir());
        service.runtime = runtime.clone();
        (service, runtime)
    }

    #[test]
    fn a_gitcafe_cli_login_is_used_for_its_own_deployment() {
        for place in [
            Place::Host("/repo".into()),
            Place::Wsl {
                distro: "Ubuntu".into(),
                cwd: "/repo".into(),
            },
        ] {
            let (service, runtime) = machine("https://git.cafe/api");
            let env = service.runtime.environment(&place);

            let token = service
                .cafe_token(&place, &env, "https://git.cafe")
                .unwrap();

            assert_eq!(token.as_deref(), Some("from-keyring"));
            let calls = runtime.calls.lock().unwrap();
            let cafe = calls.iter().find(|call| call.program == "cafe").unwrap();
            assert_eq!(cafe.args[5], "https://git.cafe/api");
            assert!(cafe.env.contains(&("CAFE_TOKEN".into(), String::new())));
            assert_eq!(cafe.input, b"protocol=https\nhost=git.cafe\n\n");
            for call in calls.iter() {
                let visible = format!("{:?}{}", call.args, String::from_utf8_lossy(&call.input));
                assert!(!visible.contains("on-disk-token"), "{visible}");
            }
            if let Place::Wsl { .. } = place {
                assert_eq!(calls.last().unwrap().args[3], "/tmp/scratch");
            }
        }
    }

    #[test]
    fn a_login_for_another_deployment_is_not_asked_for() {
        let (service, runtime) = machine("https://elsewhere.test/api");
        let place = Place::Host("/repo".into());
        let env = service.runtime.environment(&place);

        let token = service
            .cafe_token(&place, &env, "https://git.cafe")
            .unwrap();

        assert_eq!(token, None);
        assert!(runtime.calls.lock().unwrap().is_empty());
    }
}
