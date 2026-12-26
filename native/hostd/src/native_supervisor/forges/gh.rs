use super::*;

impl ForgeService {
    pub(super) fn gh_check_available(&self, params: &Value) -> Result<Value, String> {
        let location = &params["projectLocation"];
        Ok(json!({ "available": self.review_available(location) }))
    }

    /// Whether the project can show pull requests: it has a remote on a source
    /// host, and `gh` is installed when that host is GitHub.
    pub(in crate::native_supervisor) fn review_available(&self, location: &Value) -> bool {
        let Ok(Some(repo)) = self.locate_repo(&json!({ "projectLocation": location })) else {
            return false;
        };
        repo.forge != ForgeKind::GitHub
            || self
                .runtime
                .run(&repo.place, &Invocation::new("gh", &["--version"]))
                .is_ok_and(|output| output.success())
    }

    pub(super) fn gh_list_accounts(&self, params: &Value) -> Result<Value, String> {
        let place = request_place(params)?;
        let output = match self
            .runtime
            .run(&place, &Invocation::new("gh", &["auth", "status"]))
        {
            Ok(output) => output,
            Err(RunError::Missing) => return Ok(json!({ "accounts": [] })),
            Err(RunError::Failed(message)) => return Err(message),
        };
        let text = format!("{}\n{}", output.stdout, output.stderr);
        let accounts = parse_gh_auth_accounts(&text);
        Ok(json!({ "accounts": accounts }))
    }

    pub(super) fn gh_list_repos(&self, params: &Value) -> Result<Value, String> {
        const PAGE_SIZE: usize = 100;
        const MAX_PAGES: usize = 5;
        let account = |name: &str| {
            params["account"][name]
                .as_str()
                .ok_or_else(|| format!("account.{name} is required"))
        };
        let place = request_place(params)?;
        let env = self.gh_account_env(&place, account("host")?, account("login")?)?;
        let mut repos = Vec::new();
        let mut seen = BTreeSet::new();
        for page in 1..=MAX_PAGES {
            let path = format!(
                "user/repos?per_page={PAGE_SIZE}&affiliation=owner,collaborator,organization_member&sort=pushed&page={page}"
            );
            let mut invocation = Invocation::new("gh", &["api", &path]);
            invocation.env = env.clone();
            let output = self.run_tool(&place, &invocation)?;
            let rows: Vec<Value> = serde_json::from_str(&output)
                .map_err(|_| "GitHub returned an unreadable repository list.".to_owned())?;
            let count = rows.len();
            for row in rows {
                let text = |name: &str| row[name].as_str().unwrap_or_default().to_owned();
                let full_name = text("full_name");
                if full_name.is_empty() || !seen.insert(full_name.clone()) {
                    continue;
                }
                let owner = row["owner"]["login"]
                    .as_str()
                    .or_else(|| full_name.split('/').next())
                    .unwrap_or_default();
                repos.push(json!({
                    "nameWithOwner": full_name,
                    "owner": owner,
                    "name": text("name"),
                    "description": text("description"),
                    "isPrivate": row["private"] == true,
                    "isFork": row["fork"] == true,
                    "sshUrl": text("ssh_url"),
                    "httpsUrl": text("clone_url"),
                    "pushedAt": text("pushed_at"),
                }));
            }
            if count < PAGE_SIZE {
                break;
            }
        }
        Ok(json!({ "repos": repos }))
    }

    /// Clone as the account that listed the repository.
    pub(in crate::native_supervisor) fn clone_github(
        &self,
        parent: &Value,
        account: &Value,
        name_with_owner: &str,
        name: &str,
    ) -> Result<(), String> {
        let place = Place::from_location(parent)?;
        let (host, login) = clone_account(account)?;
        if matches!(place, Place::Wsl { .. }) {
            // gh can default to SSH, which uses a different identity and may
            // wait for a host-key prompt that the clone dialog cannot answer.
            let valid = |part: &str| {
                !matches!(part, "" | "." | "..")
                    && part
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
            };
            if !name_with_owner
                .split_once('/')
                .is_some_and(|(owner, repo)| valid(owner) && valid(repo))
            {
                return Err("The repository or folder name is not valid.".to_owned());
            }
            let url = format!("https://{}/{name_with_owner}.git", gh_host(host)?);
            return self.github_clone_git(&place, host, login, &["clone", "--", &url, name]);
        }
        let mut invocation = Invocation::new("gh", &["repo", "clone", name_with_owner, name]);
        invocation.env = self.gh_account_env(&place, host, login)?;
        invocation.timeout = Duration::from_secs(600);
        self.run_tool(&place, &invocation).map(drop)
    }

    /// Fill the submodules of a clone, with the account that made it.
    pub(in crate::native_supervisor) fn download_github_submodules(
        &self,
        checkout: &Value,
        account: &Value,
    ) -> Result<(), String> {
        let place = Place::from_location(checkout)?;
        let (host, login) = clone_account(account)?;
        self.github_clone_git(
            &place,
            host,
            login,
            &crate::native_supervisor::git_workspace::DOWNLOAD_SUBMODULES,
        )
    }

    fn github_clone_git(
        &self,
        place: &Place,
        host: &str,
        login: &str,
        command: &[&str],
    ) -> Result<(), String> {
        let env = self.gh_account_env(place, host, login)?;
        let host = gh_host(host)?;
        // As gh does for the clone: only this host gets the account's token.
        let key = format!("credential.https://{host}.helper=");
        let helper = format!("{key}!gh auth git-credential");
        let mut args = vec!["-c", &key, "-c", &helper];
        args.extend_from_slice(command);
        let mut invocation = Invocation::new("git", &args);
        invocation.env = env;
        invocation
            .env
            .push(("GIT_TERMINAL_PROMPT".to_owned(), "0".to_owned()));
        invocation.timeout = Duration::from_secs(600);
        self.run_tool(place, &invocation).map(drop)
    }

    pub(super) fn run_gh(&self, repo: &ResolvedRepo, args: &[&str]) -> Result<String, String> {
        self.run_gh_with_input(repo, args, &[])
    }

    pub(super) fn run_gh_with_input(
        &self,
        repo: &ResolvedRepo,
        args: &[&str],
        stdin_bytes: &[u8],
    ) -> Result<String, String> {
        let mut invocation = gh_invocation(repo, args);
        invocation.input = stdin_bytes.to_vec();
        self.run_gh_invocation(repo, &invocation)
    }

    /// Run a [`gh_invocation`]. An account that lost its access is not used again.
    pub(super) fn run_gh_invocation(
        &self,
        repo: &ResolvedRepo,
        invocation: &Invocation,
    ) -> Result<String, String> {
        let result = self.run_tool(&repo.place, invocation);
        if let Err(error) = &result
            && is_access_lost(error)
        {
            self.forget_gh_choice(&repo.place);
        }
        result
    }

    /// Run a source-host tool and return its output, or a message without it.
    pub(super) fn run_tool(
        &self,
        place: &Place,
        invocation: &Invocation,
    ) -> Result<String, String> {
        let program = invocation.program.as_str();
        let output = self
            .runtime
            .run(place, invocation)
            .map_err(|error| match error {
                RunError::Missing if program == "gh" => GH_MISSING.to_owned(),
                RunError::Missing => format!("{program} is not installed or not on PATH."),
                RunError::Failed(message) => message,
            })?;
        if output.success() {
            return Ok(output.stdout);
        }
        let stderr = output.stderr.trim();
        if program == "gh" && is_gh_auth_failure(stderr) {
            return Err(GH_UNAUTHENTICATED.to_owned());
        }
        Err(if stderr.is_empty() {
            command_failed(program)
        } else {
            stderr.to_owned()
        })
    }
}

const GH_MISSING: &str =
    "GitHub CLI (gh) is not installed or not on PATH. Install it from https://cli.github.com";
pub(super) fn is_gh_unavailable(error: &str) -> bool {
    error == GH_MISSING || error == GH_UNAUTHENTICATED
}

pub(super) fn merge_flag(method: &str) -> Result<&'static str, String> {
    match method {
        "merge" => Ok("--merge"),
        "squash" => Ok("--squash"),
        "rebase" => Ok("--rebase"),
        _ => Err("method is invalid".to_owned()),
    }
}

pub(super) const GH_UNAUTHENTICATED: &str =
    "GitHub CLI is not authenticated. Run \"gh auth login\" in the terminal.";

/// What `gh` says when the account cannot see the repository.
pub(super) fn is_repository_not_found(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    [
        "http 404",
        "could not resolve to a repository",
        "no such repository",
        "repository not found",
    ]
    .iter()
    .any(|text| lower.contains(text))
}

fn is_gh_auth_failure(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    [
        "authentication failed",
        "not logged in",
        "gh auth login",
        "no oauth token",
        "bad credentials",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

pub(super) fn gh_invocation(repo: &ResolvedRepo, args: &[&str]) -> Invocation {
    let mut invocation = Invocation::new("gh", args);
    if repo.forge == ForgeKind::GitHub {
        invocation.env = vec![
            ("GH_HOST".to_owned(), repo.host_header()),
            (
                "GH_REPO".to_owned(),
                format!("{}/{}", repo.host_header(), repo.repository),
            ),
        ];
        invocation.env.extend(repo.gh_env.iter().cloned());
    }
    invocation
}

/// Where a request that may name no project runs.
fn request_place(params: &Value) -> Result<Place, String> {
    let location = params
        .get("projectLocation")
        .or_else(|| params.get("runtime"));
    match location {
        Some(location) if !location.is_null() => Place::from_location(location),
        _ => Ok(Place::home()),
    }
}

fn clone_account(account: &Value) -> Result<(&str, &str), String> {
    let field = |name: &str| {
        account[name]
            .as_str()
            .ok_or_else(|| format!("source.account.{name} is required"))
    };
    Ok((field("host")?, field("login")?))
}
