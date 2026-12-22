//! Gemini profile accounts.

use std::collections::BTreeMap;

use super::account_support::ProfileContext;
use crate::native_supervisor::sessions::native_profile_home;

/// The profile's own `GEMINI_CLI_HOME`.
pub(super) fn profile_env(
    profile: &ProfileContext<'_>,
) -> Result<BTreeMap<String, String>, String> {
    if profile.wsl {
        return Err("Sign this Gemini profile in or out from a terminal in the distro.".to_owned());
    }
    let home = profile
        .instance
        .codex_home
        .as_deref()
        .ok_or_else(|| "Gemini profile home is required".to_owned())?;
    let mut env = profile.instance.env.clone();
    env.insert(
        "GEMINI_CLI_HOME".to_owned(),
        native_profile_home(home)?.to_string_lossy().into_owned(),
    );
    Ok(env)
}
