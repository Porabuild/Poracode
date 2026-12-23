use std::collections::BTreeMap;
use std::path::Path;

use sha2::{Digest, Sha256};

use super::super::sessions::{managed_profile_home, native_profile_home};
use super::profile_launch::{ProfileContext, ProfileProvider, ProfileSettings};
use super::skill_support::ProfileHome;

pub(super) const PROFILE: ProfileProvider = ProfileProvider {
    // Grok Build profiles were first saved as `cursor`.
    legacy_drivers: &["cursor"],
    launch,
};

/// Inherited credentials, config overlays and other tools' hooks a profile's
/// account must not pick up.
const BLANKED: [&str; 13] = [
    "CURSOR_API_KEY",
    "GROK_BUILD_API_KEY",
    "CURSOR_AUTH_TOKEN",
    "XAI_API_KEY",
    "GROK_API_KEY",
    "GROK_CODE_XAI_API_KEY",
    "GROK_AUTH",
    "GROK_AUTH_PROVIDER_COMMAND",
    "GROK_OIDC_ISSUER",
    "GROK_OIDC_CLIENT_ID",
    "GROK_CONFIG",
    "GROK_CONFIG_PATH",
    "GROK_LEADER_SOCKET",
];

const DISABLED: [&str; 6] = [
    "GROK_CLAUDE_HOOKS_ENABLED",
    "GROK_CLAUDE_MCPS_ENABLED",
    "GROK_CLAUDE_SKILLS_ENABLED",
    "GROK_CURSOR_HOOKS_ENABLED",
    "GROK_CURSOR_MCPS_ENABLED",
    "GROK_CURSOR_SKILLS_ENABLED",
];

pub(super) fn skill_home(profile: &ProfileHome<'_>) -> Option<(&'static str, String)> {
    let home = managed_profile_home(profile.data_root, "grok", profile.id).ok()?;
    Some(("GROK_HOME", home))
}

/// The account of the profile kept in `home`.
fn environment(home: String) -> BTreeMap<String, String> {
    let blank = BLANKED.map(|key| (key.to_owned(), String::new()));
    let disabled = DISABLED.map(|key| (key.to_owned(), "false".to_owned()));
    let mut env: BTreeMap<_, _> = blank.into_iter().chain(disabled).collect();
    env.insert(
        "GROK_AUTH_PATH".to_owned(),
        format!("{home}{}auth.json", separator(&home)),
    );
    env.insert("GROK_HOME".to_owned(), home);
    env
}

fn separator(home: &str) -> char {
    if home.starts_with('/') { '/' } else { '\\' }
}

/// A profile's own leader, so its sessions never join another account's.
/// `<root>/grok-profiles/<namespace>/<id>` is too long for a Unix socket, so it
/// sits beside the profile tree.
pub(crate) fn leader_socket(env: &BTreeMap<String, String>) -> Option<String> {
    let home = env.get("GROK_HOME")?;
    let separator = separator(home);
    let (root, _) = home.rsplit_once(&format!("{separator}grok-profiles{separator}"))?;
    let name: String = Sha256::digest(home.as_bytes())
        .iter()
        .take(10)
        .map(|byte| format!("{byte:02x}"))
        .collect();
    Some(format!("{root}{separator}grok-sockets{separator}{name}"))
}

/// A profile's environment for detection, which creates none of its folders.
pub(crate) fn probe_env(data_root: &Path, id: &str) -> Result<BTreeMap<String, String>, String> {
    if !crate::agent_profiles::is_instance_id(id) {
        return Err("Invalid Grok Build profile id".to_owned());
    }
    let home = native_profile_home(&managed_profile_home(data_root, "grok", id)?)?;
    Ok(environment(native_separators(
        home.to_string_lossy().into_owned(),
    )))
}

fn native_separators(home: String) -> String {
    if cfg!(windows) {
        home.replace('/', "\\")
    } else {
        home
    }
}

fn launch(context: &ProfileContext<'_>) -> Result<ProfileSettings, String> {
    let owned = managed_profile_home(context.data_root, "grok", context.id)?;
    let mut home = (context.resolve_home)(&owned)?;
    if context.distro.is_none() {
        home = native_separators(home);
    }
    let env = environment(home);
    let socket = leader_socket(&env).ok_or("Cannot resolve the Grok profile home.")?;
    let sockets = socket
        .rsplit_once(['/', '\\'])
        .map(|(folder, _)| folder)
        .ok_or("Cannot resolve the Grok profile home.")?;
    (context.resolve_home)(sockets)?;
    Ok(ProfileSettings {
        args: vec!["--leader-socket".to_owned(), socket],
        env,
        ..ProfileSettings::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detection_reads_the_account_a_launch_uses() -> Result<(), String> {
        let root = tempfile::tempdir().map_err(|error| error.to_string())?;
        let first = probe_env(root.path(), "account:one")?;
        let second = probe_env(root.path(), "other")?;
        assert!(first["GROK_HOME"].ends_with("account%3Aone"));
        assert_eq!(
            first["GROK_AUTH_PATH"],
            Path::new(&first["GROK_HOME"])
                .join("auth.json")
                .to_string_lossy()
        );
        assert_eq!(first["CURSOR_API_KEY"], "");
        assert_eq!(first["GROK_API_KEY"], "");
        assert!(leader_socket(&first).is_some_and(|path| path.contains("grok-sockets")));
        assert_ne!(leader_socket(&first), leader_socket(&second));
        assert!(!Path::new(&first["GROK_HOME"]).exists());
        assert!(probe_env(root.path(), "..").is_err());
        Ok(())
    }
}
