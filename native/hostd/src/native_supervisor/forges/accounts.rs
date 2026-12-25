//! Which `gh` account a request acts as. A selected account is never silently
//! replaced by another one, and tokens reach `gh` only as variables.

use std::time::Instant;

use super::*;

const ACCOUNT_UNAVAILABLE: &str = "Couldn't access the GitHub account";

pub(super) fn is_account_unavailable(error: &str) -> bool {
    error.starts_with(ACCOUNT_UNAVAILABLE)
}

pub(super) const ACCOUNT_TTL: Duration = Duration::from_secs(10);
pub(super) const ACCOUNT_MISMATCH: &str =
    "The source credential belongs to a different account. Select the correct account and retry.";
pub(super) const HOST_MISMATCH: &str =
    "The selected source account does not match the project's remote.";

/// Variables that would make `gh` answer for someone else.
pub(super) const AMBIENT_TOKENS: [&str; 4] = [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
];

/// Verified tokens, logins and credentials, kept briefly.
#[derive(Default)]
pub(super) struct AccountCache {
    /// Each value with the time it expires.
    entries: Mutex<HashMap<String, (Instant, String)>>,
}

impl AccountCache {
    pub(super) fn get(&self, key: &str) -> Option<String> {
        let entries = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        entries
            .get(key)
            .filter(|(expires, _)| Instant::now() < *expires)
            .map(|(_, value)| value.clone())
    }

    #[cfg(test)]
    pub(super) fn clear(&self) {
        let mut entries = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        entries.clear();
    }

    pub(super) fn put(&self, key: String, value: String) {
        self.put_for(key, value, ACCOUNT_TTL);
    }

    pub(super) fn put_for(&self, key: String, value: String, ttl: Duration) {
        let now = Instant::now();
        let mut entries = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        entries.retain(|_, (expires, _)| now < *expires);
        entries.insert(key, (now + ttl, value));
    }

    pub(super) fn forget_prefix(&self, prefix: &str) {
        let mut entries = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        entries.retain(|key, _| !key.starts_with(prefix));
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

fn active_login_key_prefix(place: &Place) -> String {
    format!("gh-active\0{place:?}\0")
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

    pub(super) fn forget_active_login(&self, place: &Place) {
        self.accounts.forget_prefix(&active_login_key_prefix(place));
    }

    /// The account `gh` would use on `host` when none was selected.
    pub(super) fn gh_active_login(&self, place: &Place, host: &str) -> Option<String> {
        let host = gh_host(host).ok()?;
        let key = format!("{}{host}", active_login_key_prefix(place));
        if let Some(login) = self.accounts.get(&key) {
            return (!login.is_empty()).then_some(login);
        }
        let env = [("GH_HOST".to_owned(), host)];
        let login = self.gh_viewer(place, &env).unwrap_or_default();
        self.accounts.put(key, login.clone());
        (!login.is_empty()).then_some(login)
    }
}
