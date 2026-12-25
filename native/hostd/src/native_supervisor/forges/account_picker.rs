//! Which signed-in `gh` account acts on a repository when the request names
//! none. Pull requests and Actions share the answer:
//!
//! 1. A token in the checkout's environment (`GH_TOKEN`, often from direnv) is
//!    the user's own choice for that directory, so it is never replaced.
//!    `GH_CONFIG_DIR` only decides which accounts are signed in.
//! 2. An account that can write to the repository. Among several, the one the
//!    remote's SSH alias names, then the active one.
//! 3. An account that can see it, the active one first.
//!
//! The answer is remembered per checkout. Losing access fails the request and
//! drops the answer, so the next request chooses again and none changes
//! accounts midway.

use std::time::Instant;

use super::*;

const GITHUB_ORIGIN: &str = "https://github.com";
/// How long an answer, and the list of signed-in accounts, stay in use.
const SETTLED_TTL: Duration = Duration::from_secs(5 * 60);
/// The same when an account could not be checked, or none had access.
const UNSETTLED_TTL: Duration = Duration::from_secs(60);
/// An expired answer is kept this long for a write that follows its lookup.
const FORGET_AFTER: Duration = Duration::from_secs(60 * 60);

#[derive(Clone)]
enum Pick {
    Account { host: String, login: String },
    NoAccess(String),
}

struct Remembered {
    /// The remote the answer is for: a branch can track another one.
    remote: String,
    pick: Pick,
    at: Instant,
    ttl: Duration,
}

#[derive(Clone, Default)]
struct SignedIn {
    accounts: Vec<Value>,
    /// Hosts whose token comes from the environment.
    env_hosts: Vec<String>,
    /// Whether `gh` could check every account.
    complete: bool,
}

impl SignedIn {
    /// Whether some host leaves a choice between accounts.
    fn offers_choice(&self) -> bool {
        let mut hosts = BTreeSet::new();
        self.accounts
            .iter()
            .filter_map(|account| account["host"].as_str())
            .any(|host| !hosts.insert(host) && !self.env_hosts.iter().any(|env| env == host))
    }
}

/// Holds logins and never tokens.
#[derive(Default)]
pub(super) struct AccountPicker {
    picks: Mutex<HashMap<Place, Remembered>>,
    signed_in: Mutex<HashMap<Place, (Instant, SignedIn)>>,
}

impl AccountPicker {
    fn picks(&self) -> std::sync::MutexGuard<'_, HashMap<Place, Remembered>> {
        self.picks.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn remembered(&self, place: &Place, remote: &str) -> Option<Pick> {
        self.picks()
            .get(place)
            .filter(|known| known.remote == remote && known.at.elapsed() < known.ttl)
            .map(|known| known.pick.clone())
    }

    fn remember(&self, place: &Place, remote: String, pick: Pick, ttl: Duration) {
        let mut picks = self.picks();
        picks.retain(|_, known| known.at.elapsed() < FORGET_AFTER);
        let at = Instant::now();
        picks.insert(
            place.clone(),
            Remembered {
                remote,
                pick,
                at,
                ttl,
            },
        );
    }

    /// Choose again on the next request.
    pub(super) fn forget(&self, place: &Place) {
        self.picks().remove(place);
    }

    /// A write acts as the account its lookup used, even if that answer has
    /// expired since.
    pub(super) fn hold_for_write(&self, place: &Place) {
        let mut picks = self.picks();
        match picks.get_mut(place) {
            Some(known)
                if matches!(known.pick, Pick::Account { .. })
                    && known.at.elapsed() < FORGET_AFTER =>
            {
                known.at = Instant::now();
                known.ttl = SETTLED_TTL;
            }
            _ => drop(picks.remove(place)),
        }
    }

    #[cfg(test)]
    pub(super) fn expire(&self) {
        for known in self.picks().values_mut() {
            known.ttl = Duration::ZERO;
        }
    }
}

/// Every other method only reads.
pub(super) fn is_write(method: &str) -> bool {
    ![
        "ghGet",
        "ghList",
        "ghCheck",
        "ghPoll",
        "forgeGet",
        "forgeList",
    ]
    .iter()
    .any(|read| method.starts_with(read))
}

/// Whether the account itself was refused, as opposed to a request that failed.
fn is_refused(error: &str) -> bool {
    is_repository_not_found(error)
        || is_account_unavailable(error)
        || [GH_UNAUTHENTICATED, ACCOUNT_MISMATCH, HOST_MISMATCH].contains(&error)
}

/// Whether a failed command says its account no longer has the access it had.
pub(super) fn is_access_lost(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    error == GH_UNAUTHENTICATED
        || lower.contains("could not resolve to a repository")
        || lower.contains("correct permissions")
        || (lower.contains("http 403") && !lower.contains("rate limit"))
}

/// The signed-in login an SSH host alias such as `github.com-octocat` names.
/// The longest wins: `github.com-a-bob` names `a-bob` rather than `bob`.
pub(super) fn login_in_alias<'a>(
    alias: &str,
    host: &str,
    logins: impl Iterator<Item = &'a str>,
) -> Option<&'a str> {
    let alias = alias.to_ascii_lowercase();
    let separators = ['-', '_', '.'];
    let label = alias
        .strip_prefix(&host.to_ascii_lowercase())
        .or_else(|| alias.strip_suffix(&host.to_ascii_lowercase()))
        .unwrap_or(&alias)
        .trim_matches(separators);
    logins
        .filter(|login| {
            let login = login.to_ascii_lowercase();
            !login.is_empty()
                && (label == login
                    || label
                        .strip_suffix(&login)
                        .is_some_and(|rest| rest.ends_with(separators))
                    || label
                        .strip_prefix(&login)
                        .is_some_and(|rest| rest.starts_with(separators)))
        })
        .max_by_key(|login| login.len())
}

/// The hosts `gh auth status` reports an environment token for, valid or not.
fn env_token_hosts(status: &str) -> Vec<String> {
    status
        .lines()
        .map(str::trim)
        .filter(|line| {
            AMBIENT_TOKENS
                .iter()
                .any(|name| line.ends_with(&format!("({name})")))
        })
        .filter_map(|line| {
            let (_, rest) = line.split_once(" to ")?;
            // "Failed to log in to github.com using token (GH_TOKEN)"
            let rest = rest.strip_prefix("log in to ").unwrap_or(rest);
            rest.split_whitespace().next().map(str::to_owned)
        })
        .collect()
}

impl ForgeService {
    /// `located` as the account that should act on it.
    pub(super) fn pick_gh_account(&self, located: ResolvedRepo) -> Result<ResolvedRepo, String> {
        let alias = located.ssh_host.as_deref().unwrap_or_default();
        let remote = format!("{}\0{}\0{alias}", located.host, located.repository);
        match self.picker.remembered(&located.place, &remote) {
            Some(Pick::NoAccess(error)) => return Err(error),
            Some(Pick::Account { host, login }) => {
                return match self.act_as(&located, &host, &login) {
                    Ok((repo, _)) => Ok(repo),
                    Err(error) => {
                        if is_refused(&error) {
                            self.forget_gh_choice(&located.place);
                        }
                        Err(error)
                    }
                };
            }
            None => {}
        }

        // Another account may act only when `gh`'s own lacks access, not when
        // asking failed for another reason.
        let mut default = located.clone();
        // Each of these asks GitHub and none needs another's answer. The login
        // is only asked early, for the common case that names no other account.
        let (pinned, (mut signed_in, checked_now)) = std::thread::scope(|scope| {
            let signed_in = scope.spawn(|| self.gh_signed_in(&located.place, false));
            if located.host == GITHUB_ORIGIN {
                scope.spawn(|| self.gh_active_login(&located.place, &located.host));
            }
            let pinned = self.pin_gh_repository(&mut default);
            (pinned, signed_in.join().unwrap_or_default())
        });
        let (writes, unseen) = match pinned {
            Ok(writes) => (writes, None),
            Err(error) if is_repository_not_found(&error) => (false, Some(error)),
            Err(error) => {
                // The early login lookup likely failed alike; the next request asks again.
                self.forget_active_login(&located.place);
                return Err(error);
            }
        };
        if unseen.is_some() && !checked_now {
            (signed_in, _) = self.gh_signed_in(&located.place, true);
        }
        let host = if unseen.is_none() {
            default.host_header()
        } else {
            self.gh_host_of(&located, &signed_in)
        };
        let mut accounts: Vec<(&str, bool)> = Vec::new();
        for account in &signed_in.accounts {
            if let (Some(on), Some(login)) = (account["host"].as_str(), account["login"].as_str())
                && on.eq_ignore_ascii_case(&host)
                && !accounts
                    .iter()
                    .any(|(known, _)| known.eq_ignore_ascii_case(login))
            {
                accounts.push((login, account["active"] == true));
            }
        }
        // `gh` can fail to check the account it acts as; it still acts as it.
        let unlisted = unseen.is_none() && !accounts.iter().any(|(_, active)| *active);
        if accounts.len() < 2 || unlisted || signed_in.env_hosts.contains(&host) {
            if let Some(error) = unseen {
                return Err(error);
            }
            // A write must follow this answer, not one that expired before it.
            self.picker.forget(&located.place);
            self.bind_account(&mut default)?;
            return Ok(default);
        }

        let named = login_in_alias(alias, &host, accounts.iter().map(|(login, _)| *login));
        accounts.sort_by_key(|(login, active)| (named != Some(*login), !active));
        let origin = format!("https://{host}");
        let mut failure = None;
        let mut writer = None;
        let mut reader = None;
        for (login, active) in accounts {
            let (repo, can_write) = if active {
                if unseen.is_some() {
                    continue;
                }
                (default.clone(), writes)
            } else {
                match self.act_as(&located, &origin, login) {
                    Ok(found) => found,
                    Err(error) => {
                        if !is_refused(&error) {
                            failure = Some(error);
                        }
                        continue;
                    }
                }
            };
            if can_write {
                writer = Some((login, active, repo));
                break;
            }
            if active || reader.is_none() {
                reader = Some((login, active, repo));
            }
        }

        let settled = failure.is_none() && (writer.is_some() || signed_in.complete);
        let Some((login, active, mut repo)) = writer.or(reader) else {
            if let Some(error) = failure {
                return Err(error);
            }
            let error = format!(
                "None of the signed-in GitHub accounts can access {}. Run \"gh auth login\" with an account that can, or check the remote.",
                located.repository
            );
            let pick = Pick::NoAccess(error.clone());
            self.picker
                .remember(&located.place, remote, pick, UNSETTLED_TTL);
            return Err(error);
        };
        if active {
            // Named by its own token, so `gh auth switch` cannot change who acts.
            let Ok(env) = self.gh_account_env(&repo.place, &origin, login) else {
                self.picker.forget(&located.place);
                self.bind_account(&mut repo)?;
                return Ok(repo);
            };
            repo.gh_env = env;
            repo.account = Some(gh_account_ref(&repo.host, login));
        }
        let pick = Pick::Account {
            host: origin,
            login: login.to_owned(),
        };
        let ttl = if settled { SETTLED_TTL } else { UNSETTLED_TTL };
        self.picker.remember(&located.place, remote, pick, ttl);
        Ok(repo)
    }

    /// `located` as `login`, and whether that account can write to it.
    fn act_as(
        &self,
        located: &ResolvedRepo,
        host: &str,
        login: &str,
    ) -> Result<(ResolvedRepo, bool), String> {
        let mut repo = located.clone();
        repo.gh_env = self.gh_account_env(&repo.place, host, login)?;
        repo.host = host.to_owned();
        repo.account = Some(gh_account_ref(host, login));
        let writes = self.pin_gh_repository(&mut repo)?;
        if located.host != repo.host {
            repo.capabilities["autoFix"] = json!(false);
        }
        Ok((repo, writes))
    }

    /// The accounts `gh` is signed in to. Asking checks each one online, so
    /// the list is reused while it leaves no choice; a choice needs to know
    /// which account is active now. Also says whether this call asked.
    fn gh_signed_in(&self, place: &Place, fresh: bool) -> (SignedIn, bool) {
        let cache = || {
            self.picker
                .signed_in
                .lock()
                .unwrap_or_else(|p| p.into_inner())
        };
        let ttl = |known: &SignedIn| {
            if known.complete {
                SETTLED_TTL
            } else {
                UNSETTLED_TTL
            }
        };
        if !fresh
            && let Some((at, known)) = cache().get(place)
            && !known.offers_choice()
            && at.elapsed() < ttl(known)
        {
            return (known.clone(), false);
        }
        let Ok(status) = self
            .runtime
            .run(place, &Invocation::new("gh", &["auth", "status"]))
        else {
            return (SignedIn::default(), true);
        };
        let text = format!("{}\n{}", status.stdout, status.stderr);
        let found = SignedIn {
            accounts: parse_gh_auth_accounts(&text),
            env_hosts: env_token_hosts(&text),
            complete: status.success(),
        };
        let mut known = cache();
        known.retain(|_, (at, known)| at.elapsed() < ttl(known));
        known.insert(place.clone(), (Instant::now(), found.clone()));
        (found, true)
    }

    /// The host behind a remote `gh` could not open. An SSH alias is resolved
    /// the way `gh` does it.
    fn gh_host_of(&self, located: &ResolvedRepo, signed_in: &SignedIn) -> String {
        let named = located.host_header();
        let known = |host: &str| signed_in.accounts.iter().any(|a| a["host"] == host);
        let Some(alias) = located.ssh_host.as_deref().filter(|_| !known(&named)) else {
            return named;
        };
        let invocation = Invocation::new("ssh", &["-G", "--", alias]);
        let resolved = self.run_tool(&located.place, &invocation).ok();
        match resolved
            .as_deref()
            .and_then(|config| {
                config
                    .lines()
                    .find_map(|line| line.strip_prefix("hostname "))
            })
            .map(str::trim)
        {
            Some("ssh.github.com") => "github.com".to_owned(),
            Some(host) => host.to_ascii_lowercase(),
            None => named,
        }
    }
}

/// `params` for the later steps of a request that `repo` was resolved for, so
/// they act as the same account even if the answer is dropped meanwhile.
pub(super) fn as_same_account(params: &Value, repo: &ResolvedRepo) -> Value {
    let mut params = params.clone();
    // Without a token of its own, `gh` acts as itself and has nothing to name.
    if !repo.gh_env.is_empty()
        && let Some(account) = &repo.account
    {
        params["forgeAccount"] = json!(account);
    }
    params
}

fn gh_account_ref(host: &str, login: &str) -> ForgeAccountRef {
    ForgeAccountRef {
        forge: ForgeKind::GitHub.as_str().to_owned(),
        host: host.to_owned(),
        login: login.to_owned(),
    }
}
