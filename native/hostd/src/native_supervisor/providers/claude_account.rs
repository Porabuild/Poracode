//! Claude profile accounts.

use std::collections::BTreeMap;

use super::account_support::ProfileContext;

/// The profile's own `CLAUDE_CONFIG_DIR`, with its local route when it has one.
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
