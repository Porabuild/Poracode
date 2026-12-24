//! Which `gh` account a request acts as. A selected account is never silently
//! replaced by another one, and tokens reach `gh` only as variables.

use std::time::Instant;

use super::*;

const ACCOUNT_UNAVAILABLE: &str = "Couldn't access the GitHub account";

pub(super) fn is_account_unavailable(error: &str) -> bool {
    error.starts_with(ACCOUNT_UNAVAILABLE)
}

const ACCOUNT_TTL: Duration = Duration::from_secs(10);
pub(super) const ACCOUNT_MISMATCH: &str =
    "The source credential belongs to a different account. Select the correct account and retry.";
pub(super) const HOST_MISMATCH: &str =
    "The selected source account does not match the project's remote.";

/// Variables that would make `gh` answer for someone else.
const AMBIENT_TOKENS: [&str; 4] = [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
];

/// Verified tokens, logins and credentials, kept briefly.
#[derive(Default)]
pub(super) struct AccountCache {
    entries: Mutex<HashMap<String, (Instant, String)>>,
}

impl AccountCache {
    pub(super) fn get(&self, key: &str) -> Option<String> {
        let entries = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        entries
            .get(key)
            .filter(|(at, _)| at.elapsed() < ACCOUNT_TTL)
            .map(|(_, value)| value.clone())
    }

    pub(super) fn put(&self, key: String, value: String) {
        let mut entries = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        entries.retain(|_, (at, _)| at.elapsed() < ACCOUNT_TTL);
        entries.insert(key, (Instant::now(), value));
    }
}

/// The host name `gh` uses, from a name or an HTTPS origin.
pub(super) fn gh_host(host: &str) -> Result<String, String> {
    let normalized = normalize_forge_host(host)?;
    Url::parse(&normalized)
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned))
        .ok_or_else(|| "Source host must be an HTTPS URL without credentials.".to_owned())
}

/// The variables that make `gh` use `token` on `host`.
fn token_env(host: &str, token: &str) -> Vec<(String, String)> {
    let enterprise = host != "github.com" && !host.to_ascii_lowercase().ends_with(".ghe.com");
    let (public, server) = if enterprise { ("", token) } else { (token, "") };
    [
        ("GH_HOST", host),
        ("GH_TOKEN", public),
        ("GH_ENTERPRISE_TOKEN", server),
    ]
    .map(|(key, value)| (key.to_owned(), value.to_owned()))
    .to_vec()
}

impl ForgeService {
    /// Variables that make `gh` act as `login` on `host`.
    pub(in crate::native_supervisor) fn gh_account_env(
        &self,
        place: &Place,
        host: &str,
        login: &str,
    ) -> Result<Vec<(String, String)>, String> {
        let host = gh_host(host)?;
        let key = format!("gh-token\0{place:?}\0{host}\0{login}");
        if let Some(token) = self.accounts.get(&key) {
            return Ok(token_env(&host, &token));
        }
        let unavailable =
            || format!("{ACCOUNT_UNAVAILABLE} \"{login}\". Run \"gh auth login\" and try again.");
        // First the login `gh` stored, then one the environment provides.
        let token = [true, false]
            .into_iter()
            .find_map(|stored_only| {
                let mut invocation = Invocation::new(
                    "gh",
                    &["auth", "token", "--hostname", &host, "--user", login],
                );
                if stored_only {
                    invocation.env = AMBIENT_TOKENS
                        .map(|key| (key.to_owned(), String::new()))
                        .to_vec();
                }
                // Both streams can hold the token, so failures carry neither.
                let output = self.runtime.run(place, &invocation).ok()?;
                let token = output.stdout.trim();
                (output.success() && !token.is_empty()).then(|| token.to_owned())
            })
            .ok_or_else(unavailable)?;
        let actual = self.gh_viewer(place, &token_env(&host, &token))?;
        if !actual.eq_ignore_ascii_case(login) {
            return Err(ACCOUNT_MISMATCH.to_owned());
        }
        self.accounts.put(key, token.clone());
        Ok(token_env(&host, &token))
    }

    fn gh_viewer(&self, place: &Place, env: &[(String, String)]) -> Result<String, String> {
        let mut invocation = Invocation::new("gh", &["api", "user", "--jq", ".login"]);
        invocation.env = env.to_vec();
        let login = self.run_tool(place, &invocation)?.trim().to_owned();
        if login.is_empty() {
            return Err(GH_UNAUTHENTICATED.to_owned());
        }
        Ok(login)
    }

    /// The account `gh` would use on `host` when none was selected.
    pub(super) fn gh_active_login(&self, place: &Place, host: &str) -> Option<String> {
        let host = gh_host(host).ok()?;
        let key = format!("gh-active\0{place:?}\0{host}");
        if let Some(login) = self.accounts.get(&key) {
            return (!login.is_empty()).then_some(login);
        }
        let env = [("GH_HOST".to_owned(), host)];
        let login = self.gh_viewer(place, &env).unwrap_or_default();
        self.accounts.put(key, login.clone());
        (!login.is_empty()).then_some(login)
    }

    /// The repository for an Actions request. With no selected account and
    /// several signed in, use the first one that can see the repository.
    pub(super) fn actions_repo(&self, params: &Value) -> Result<ResolvedRepo, String> {
        let Some(mut repo) = self.locate_repo(params)? else {
            return self.require_repo(params);
        };
        if repo.forge != ForgeKind::GitHub || repo.account.is_some() {
            return self.require_repo(params);
        }
        // The active account may not see a repository another account can.
        let unseen = match self.pin_gh_repository(&mut repo) {
            Ok(()) => None,
            Err(error) if is_repository_not_found(&error) => Some(error),
            Err(error) => return Err(error),
        };
        let host = repo.host_header();
        let listed = self
            .runtime
            .run(&repo.place, &Invocation::new("gh", &["auth", "status"]));
        let mut accounts: Vec<_> = listed.map_or_else(
            |_| Vec::new(),
            |listed| parse_gh_auth_accounts(&format!("{}\n{}", listed.stdout, listed.stderr)),
        );
        accounts.retain(|account| account["host"] == host.as_str());
        if accounts.len() < 2 {
            if let Some(error) = unseen {
                return Err(error);
            }
            self.bind_account(&mut repo)?;
            check_expected_repository(params, &repo)?;
            return Ok(repo);
        }
        accounts.sort_by_key(|account| account["active"] != true);
        let key = format!("gh-actions\0{:?}\0{host}\0{}", repo.place, repo.repository);
        let known = self.accounts.get(&key);
        for account in &accounts {
            let Some(login) = account["login"].as_str() else {
                continue;
            };
            if known.as_deref().is_some_and(|known| known != login) {
                continue;
            }
            // Another account may act only when the active one cannot see the
            // repository, not when asking failed for another reason.
            let active = account["active"] == true;
            let Ok(env) = self.gh_account_env(&repo.place, &host, login) else {
                if active {
                    break;
                }
                continue;
            };
            let mut candidate = repo.clone();
            candidate.gh_env = env;
            candidate.account = Some(ForgeAccountRef {
                forge: ForgeKind::GitHub.as_str().to_owned(),
                host: repo.host.clone(),
                login: login.to_owned(),
            });
            let seen = if unseen.is_some() {
                self.pin_gh_repository(&mut candidate)
            } else {
                let mut probe =
                    gh_invocation(&candidate, &["repo", "view", "--json", "name,owner"]);
                probe.timeout = Duration::from_secs(15);
                self.run_tool(&repo.place, &probe).map(drop)
            };
            match seen {
                Ok(()) => {
                    self.accounts.put(key, login.to_owned());
                    check_expected_repository(params, &candidate)?;
                    return Ok(candidate);
                }
                Err(error) if active && !is_repository_not_found(&error) => break,
                Err(_) => {}
            }
        }
        if let Some(error) = unseen {
            return Err(error);
        }
        self.bind_account(&mut repo)?;
        check_expected_repository(params, &repo)?;
        Ok(repo)
    }
}
