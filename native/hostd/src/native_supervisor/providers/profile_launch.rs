//! What a `kind:profile` launch adds beyond the profile's own environment:
//! the account home, config files and arguments an agent's CLI reads to use
//! them. The same settings apply to chat, terminal and utility runs.
//!
//! Each agent describes its own in `<kind>_profile.rs`.

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::Value;

pub(crate) struct ProfileContext<'a> {
    pub(crate) data_root: &'a Path,
    pub(crate) id: &'a str,
    pub(crate) config: &'a Value,
    /// The profile's own environment, with its secrets opened.
    pub(crate) env: &'a BTreeMap<String, String>,
    /// Set when the launch runs in a WSL distribution.
    pub(crate) distro: Option<&'a str>,
    /// Every saved profile, for one that borrows another's account.
    pub(crate) instances: &'a Value,
    /// Expands `~` where the launch runs and creates the folder.
    pub(crate) resolve_home: &'a dyn Fn(&str) -> Result<String, String>,
}

#[derive(Debug, Default)]
pub(crate) struct ProfileSettings {
    /// Wins over inherited, saved and launch environment.
    pub(crate) env: BTreeMap<String, String>,
    /// Arguments ahead of the command's own.
    pub(crate) args: Vec<String>,
    /// Arguments after the chat runtime's own.
    pub(crate) runtime_args: Vec<String>,
    /// Why a terminal cannot run this profile: it has no way to apply it.
    pub(crate) terminal_refusal: Option<String>,
    /// The one model the profile serves, when it serves only one.
    pub(crate) model: Option<String>,
}

pub(crate) struct ProfileProvider {
    /// Driver names older profiles of this agent were saved under.
    pub(crate) legacy_drivers: &'static [&'static str],
    /// Fails rather than let a launch reach the default account.
    pub(crate) launch: fn(&ProfileContext<'_>) -> Result<ProfileSettings, String>,
}

pub(crate) fn profile_provider(driver: &str) -> Option<&'static ProfileProvider> {
    match driver {
        "devin" => Some(&super::devin_profile::PROFILE),
        "gemini" => Some(&super::gemini_profile::PROFILE),
        "grok" => Some(&super::grok_profile::PROFILE),
        "opencode" => Some(&super::opencode_profile::PROFILE),
        _ => None,
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests;
