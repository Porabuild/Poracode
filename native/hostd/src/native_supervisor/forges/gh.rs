use super::*;

impl ForgeService {
    pub(super) fn gh_check_available(&self, params: &Value) -> Result<Value, String> {
        let repo = self.resolve_repo(params).ok().flatten();
        if let Some(r) = &repo
            && r.forge != ForgeKind::GitHub
        {
            return Ok(json!({ "available": true }));
        }
        let place = request_place(params)?;
        let available = self
            .runtime
            .run(&place, &Invocation::new("gh", &["auth", "status"]))
            .is_ok_and(|output| output.success());
        Ok(json!({ "available": available }))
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
        let mut invocation = Invocation::new(
            "gh",
            &[
                "repo",
                "list",
                "--limit",
                "100",
                "--json",
                "nameWithOwner,owner,name,description,isPrivate,isFork,sshUrl,url,pushedAt",
            ],
        );
        if let Some(host) = params["account"]["host"].as_str() {
            invocation.env.push(("GH_HOST".to_owned(), host.to_owned()));
        }
        let output = self.run_tool(&request_place(params)?, &invocation)?;
        let raw: Vec<Value> = serde_json::from_str(&output).unwrap_or_default();
        let repos: Vec<Value> = raw
            .into_iter()
            .map(|r| {
                let nwo = r["nameWithOwner"].as_str().unwrap_or_default().to_owned();
                let owner = r["owner"]["login"]
                    .as_str()
                    .or_else(|| nwo.split('/').next())
                    .unwrap_or_default()
                    .to_owned();
                let name = r["name"].as_str().unwrap_or_default().to_owned();
                json!({
                    "nameWithOwner": nwo,
                    "owner": owner,
                    "name": name,
                    "description": r["description"].as_str().unwrap_or_default(),
                    "isPrivate": r["isPrivate"].as_bool().unwrap_or(false),
                    "isFork": r["isFork"].as_bool().unwrap_or(false),
                    "sshUrl": r["sshUrl"].as_str().unwrap_or_default(),
                    "httpsUrl": r["url"].as_str().unwrap_or_default(),
                    "pushedAt": r["pushedAt"].as_str().unwrap_or_default(),
                })
            })
            .collect();
        Ok(json!({ "repos": repos }))
    }

    pub(super) fn run_gh(&self, repo: &ResolvedRepo, args: &[&str]) -> Result<String, String> {
        self.run_tool(&repo.place, &gh_invocation(repo, args))
    }

    pub(super) fn run_gh_with_input(
        &self,
        repo: &ResolvedRepo,
        args: &[&str],
        stdin_bytes: &[u8],
    ) -> Result<String, String> {
        let mut invocation = gh_invocation(repo, args);
        invocation.input = stdin_bytes.to_vec();
        self.run_tool(&repo.place, &invocation)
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
            format!("{program} failed")
        } else {
            stderr.to_owned()
        })
    }
}

const GH_MISSING: &str =
    "GitHub CLI (gh) is not installed or not on PATH. Install it from https://cli.github.com";
const GH_UNAUTHENTICATED: &str =
    "GitHub CLI is not authenticated. Run \"gh auth login\" in the terminal.";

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

fn gh_invocation(repo: &ResolvedRepo, args: &[&str]) -> Invocation {
    let mut invocation = Invocation::new("gh", args);
    if repo.forge == ForgeKind::GitHub {
        invocation.env = vec![
            ("GH_HOST".to_owned(), repo.host_header()),
            (
                "GH_REPO".to_owned(),
                format!("{}/{}", repo.host_header(), repo.repository),
            ),
        ];
    }
    invocation
}

/// Where a request that may name no project runs.
fn request_place(params: &Value) -> Result<Place, String> {
    match params.get("projectLocation") {
        Some(location) if !location.is_null() => Place::from_location(location),
        _ => Ok(Place::home()),
    }
}
