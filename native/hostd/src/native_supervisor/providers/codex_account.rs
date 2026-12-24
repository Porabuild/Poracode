//! Codex profile accounts.

use std::collections::BTreeMap;

use super::account_support::ProfileContext;
use super::skill_support::ProfileHome;
use crate::native_supervisor::sessions::{codex_profile_home, native_profile_home};

pub(super) fn skill_home(profile: &ProfileHome<'_>) -> Option<(&'static str, String)> {
    let home = codex_profile_home(
        profile.data_root,
        profile.id,
        !profile.config["local"].is_null(),
        profile.config["homeDir"].as_str(),
    )
    .ok()?;
    Some(("CODEX_HOME", home))
}

/// The profile's own `CODEX_HOME`. Inherited API keys are blanked so the CLI
/// acts on that home's sign-in.
pub(super) fn profile_env(
    profile: &ProfileContext<'_>,
) -> Result<BTreeMap<String, String>, String> {
    if profile.wsl {
        return Err("Sign this Codex profile in or out from a terminal in the distro.".to_owned());
    }
    let instance = profile.instance;
    let home = codex_profile_home(
        profile.data_root,
        &instance.id,
        instance.codex_local,
        instance.codex_home.as_deref(),
    )?;
    let mut env = instance.env.clone();
    env.insert(
        "CODEX_HOME".to_owned(),
        native_profile_home(&home)?.to_string_lossy().into_owned(),
    );
    for key in ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"] {
        env.insert(key.to_owned(), String::new());
    }
    Ok(env)
}
