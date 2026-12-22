use super::ProfileDriver;

/// `grokProfileDriver`: profiles saved as `cursor` remain valid.
pub(super) const DRIVER: ProfileDriver = ProfileDriver {
    legacy_drivers: &["cursor"],
    credential_env_var: Some("CURSOR_API_KEY"),
    credential_env_aliases: &["GROK_BUILD_API_KEY"],
    visibility_variants: &["acp", "sdk"],
    ..ProfileDriver::named("grok")
};
