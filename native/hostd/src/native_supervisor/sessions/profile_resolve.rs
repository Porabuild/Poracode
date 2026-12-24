//! The selected provider profile, resolved the same way for every launch.

use serde_json::json;

use super::super::providers::one_shot::{OneShotProfiles, ProviderProfile};
use super::ThreadSessionService;

impl OneShotProfiles for ThreadSessionService {
    fn one_shot_profile(
        &self,
        kind: &str,
        profile: &str,
        cwd: &str,
    ) -> Result<ProviderProfile, String> {
        let (settings, _) = crate::settings_authority::read_compat_shared_object(
            self.inner.settings.as_deref(),
            Some(&self.inner.db),
        )
        .map_err(|_| "Settings could not be read.".to_owned())?;
        let location = match super::super::wsl::parse_wsl_unc_path(cwd) {
            Some((distro, linux_path)) => {
                json!({"kind": "wsl", "distro": distro, "linuxPath": linux_path, "uncPath": cwd})
            }
            None => {
                let kind = if cfg!(windows) { "windows" } else { "posix" };
                json!({"kind": kind, "path": cwd})
            }
        };
        let instance = self
            .resolve_profile_launch(kind, profile, &settings, &location, &json!({}), false)?
            .ok_or_else(|| format!("The selected {kind} profile is unavailable."))?;
        Ok(instance.provider_profile())
    }
}
