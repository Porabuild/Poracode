//! Claude profile accounts.

use std::collections::BTreeMap;

use super::account_support::ProfileContext;
use super::skill_support::ProfileHome;
use crate::native_supervisor::sessions::managed_profile_home;

/// The profile's own `CLAUDE_CONFIG_DIR`, with its local route when it has one.
pub(super) fn skill_home(profile: &ProfileHome<'_>) -> Option<(&'static str, String)> {
    let home = if profile.config["local"].is_null() {
        profile.config["configDir"].as_str()?.to_owned()
    } else {
        managed_profile_home(profile.data_root, "claude", profile.id).ok()?
    };
    Some(("CLAUDE_CONFIG_DIR", home))
}

pub(super) fn profile_env(
    profile: &ProfileContext<'_>,
) -> Result<BTreeMap<String, String>, String> {
    Ok(
        crate::native_supervisor::claude_profile::claude_profile_launch(
            profile.data_root,
            &profile.instance.id,
            &profile.instance.claude_profile_config,
            &profile.instance.env,
            profile.wsl,
        )?
        .env,
    )
}
