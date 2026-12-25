//! Which repository `gh` acts on. A `gh repo set-default` choice and a fork's
//! parent are `gh`'s to resolve, so it is asked once and every later call is
//! pinned to its answer.

use super::github::RESPONSE_INVALID;
use super::*;

/// How long the answer for a named account stays in use. The checkout's remotes
/// and default repository are part of the key, so only a change on the host
/// waits for it. Without a name it depends on who `gh` acts as, which can
/// change at any time, so that answer lives as briefly as the login does.
const REPOSITORY_TTL: Duration = Duration::from_secs(60);

fn repository_key_prefix(place: &Place) -> String {
    format!("gh-repository\0{place:?}\0")
}

/// The repository `gh` named.
struct GhRepository {
    /// HTTPS origin.
    host: String,
    /// `owner/name`.
    repository: String,
    /// Whether the asking account can push to it.
    writable: bool,
}

impl ForgeService {
    /// Replace the remote-derived repository with the one `gh` would use in the
    /// checkout, and say whether the account can write to it. A selected
    /// account's `gh_env` must already be bound.
    pub(super) fn pin_gh_repository(&self, repo: &mut ResolvedRepo) -> Result<bool, String> {
        let found = self.gh_repository(repo)?;
        // Automatic fixes push to `origin`, which proves nothing about another repository.
        if repo.host != found.host || !repo.repository.eq_ignore_ascii_case(&found.repository) {
            repo.capabilities["autoFix"] = json!(false);
        }
        repo.host = found.host;
        repo.repository = found.repository;
        if let Some(account) = &mut repo.account {
            account.host = repo.host.clone();
        }
        Ok(found.writable)
    }

    /// Choose the account and ask `gh` for the repository again on the next request.
    pub(super) fn forget_gh_choice(&self, place: &Place) {
        self.picker.forget(place);
        self.accounts.forget_prefix(&repository_key_prefix(place));
    }

    fn gh_repository(&self, repo: &ResolvedRepo) -> Result<GhRepository, String> {
        let login = repo.account.as_ref().map_or("", |a| a.login.as_str());
        // What `gh` chooses from: every remote, and the `gh repo set-default` mark.
        let remotes = self.git(&repo.place, &["config", "--get-regexp", r"^remote\."])?;
        let key = format!(
            "{}{login}\0{}\0{}\0{}",
            repository_key_prefix(&repo.place),
            repo.host,
            repo.repository,
            remotes.stdout
        );
        if let Some(known) = self.accounts.get(&key)
            && let [host, repository, writable] = known.split('\n').collect::<Vec<_>>()[..]
        {
            return Ok(GhRepository {
                host: host.to_owned(),
                repository: repository.to_owned(),
                writable: writable == "true",
            });
        }

        let mut invocation = Invocation::new(
            "gh",
            &[
                "repo",
                "view",
                "--json",
                "nameWithOwner,url,viewerPermission",
            ],
        );
        // An inherited `GH_REPO` would answer in place of the checkout.
        invocation.env = vec![("GH_REPO".to_owned(), String::new())];
        if let Some(account) = &repo.account {
            let selected = self.account_repository(repo, &gh_host(&account.host)?)?;
            // `GH_HOST` would hide a remote on another host, which is refused below.
            let hidden = selected.is_none().then_some("GH_HOST");
            invocation.env.extend(
                repo.gh_env
                    .iter()
                    .filter(|(key, _)| Some(key.as_str()) != hidden)
                    .cloned(),
            );
            if let Some(selected) = selected {
                invocation.env.push(("GH_REPO".to_owned(), selected));
            }
        }
        let output = self.run_tool(&repo.place, &invocation)?;
        let found = parse_repository(&output).ok_or_else(|| RESPONSE_INVALID.to_owned())?;
        if let Some(account) = &repo.account
            && gh_host(&found.host)? != gh_host(&account.host)?
        {
            return Err(HOST_MISMATCH.to_owned());
        }
        self.accounts.put_for(
            key,
            format!("{}\n{}\n{}", found.host, found.repository, found.writable),
            if login.is_empty() {
                ACCOUNT_TTL
            } else {
                REPOSITORY_TTL
            },
        );
        Ok(found)
    }

    /// `host/owner/name` the selected account should ask about: `gh`'s default
    /// repository, else the only remote on the account's host. `None` leaves
    /// the choice to `gh`.
    fn account_repository(
        &self,
        repo: &ResolvedRepo,
        account_host: &str,
    ) -> Result<Option<String>, String> {
        let default = self
            .run_tool(
                &repo.place,
                &Invocation::new("gh", &["repo", "set-default", "--view"]),
            )
            .unwrap_or_default();
        let parts: Vec<&str> = default.trim().split('/').collect();
        if let [.., owner, name] = parts.as_slice() {
            // `gh` leaves out the host of a github.com repository.
            let host = if parts.len() == 2 {
                "github.com"
            } else {
                parts[0]
            };
            return Ok(host
                .eq_ignore_ascii_case(account_host)
                .then(|| format!("{host}/{owner}/{name}")));
        }

        let listed = self.git(&repo.place, &["remote", "-v"])?;
        let repositories: BTreeSet<String> = listed
            .stdout
            .lines()
            .filter_map(parse_git_remote_fetch_line)
            .filter_map(|(name, url)| parse_forge_remote(&url, &name))
            .filter(|remote| {
                gh_host(&remote.host).is_ok_and(|host| host.eq_ignore_ascii_case(account_host))
            })
            .filter_map(|remote| {
                let mut path = remote.path.split('/');
                Some(format!("{account_host}/{}/{}", path.next()?, path.next()?))
            })
            .collect();
        // With several, `gh`'s own choice stays authoritative.
        Ok((repositories.len() == 1)
            .then(|| repositories.into_iter().next())
            .flatten())
    }

    /// `gh pr create` looks for a bare branch name in the repository it opens
    /// against, so a branch pushed to a fork is named `owner:branch`.
    pub(super) fn gh_head_ref(&self, repo: &ResolvedRepo, branch: &str) -> String {
        self.fork_owner(repo, branch)
            .map_or_else(|| branch.to_owned(), |owner| format!("{owner}:{branch}"))
    }

    /// The owner of the repository `branch` is pushed to, when that is not the
    /// pull request's repository.
    fn fork_owner(&self, repo: &ResolvedRepo, branch: &str) -> Option<String> {
        if branch.contains(':') {
            return None;
        }
        let configured = [
            format!("branch.{branch}.pushRemote"),
            "remote.pushDefault".to_owned(),
            format!("branch.{branch}.remote"),
        ]
        .iter()
        .find_map(|key| {
            let output = self.git(&repo.place, &["config", "--get", key]).ok()?;
            let value = output.stdout.trim();
            (output.success() && !value.is_empty()).then(|| value.to_owned())
        });
        let remote = configured.unwrap_or_else(|| repo.remote.clone());
        let url = self
            .git(&repo.place, &["remote", "get-url", "--push", &remote])
            .ok()
            .filter(ToolOutput::success)?;
        let pushed = parse_forge_remote(url.stdout.trim(), &remote)?;
        if pushed.path.eq_ignore_ascii_case(&repo.repository) {
            return None;
        }
        // Ask for the current name: a renamed repository is not a fork.
        let name = format!("{}/{}", repo.host_header(), pushed.path);
        let mut invocation = gh_invocation(repo, &["repo", "view", &name]);
        invocation
            .args
            .extend(["--json".to_owned(), "nameWithOwner,url".to_owned()]);
        let found = parse_repository(&self.run_tool(&repo.place, &invocation).ok()?)?;
        let (owner, _) = found.repository.split_once('/')?;
        let (base_owner, _) = repo.repository.split_once('/')?;
        (!owner.eq_ignore_ascii_case(base_owner)).then(|| owner.to_owned())
    }
}

/// The reply of `gh repo view --json nameWithOwner,url`, with the account's
/// role when that was asked for.
fn parse_repository(output: &str) -> Option<GhRepository> {
    let reply: Value = serde_json::from_str(output).ok()?;
    let url = Url::parse(reply["url"].as_str()?).ok()?;
    let repository = reply["nameWithOwner"].as_str()?;
    let mut parts = repository.split('/');
    let usable = |part: Option<&str>| {
        part.is_some_and(|part| {
            !matches!(part, "" | "." | "..") && !part.chars().any(char::is_whitespace)
        })
    };
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || !usable(parts.next())
        || !usable(parts.next())
        || parts.next().is_some()
    {
        return None;
    }
    Some(GhRepository {
        host: url.origin().ascii_serialization(),
        repository: repository.to_owned(),
        writable: matches!(
            reply["viewerPermission"].as_str(),
            Some("ADMIN" | "MAINTAIN" | "WRITE")
        ),
    })
}
