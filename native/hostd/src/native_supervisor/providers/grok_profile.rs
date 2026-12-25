use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use super::super::binary_exec::user_home_dir;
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

/// The home of the profile a launch environment names. Only a folder of the
/// profile tree counts, so another `GROK_HOME` opens nothing to the agent.
pub(super) fn profile_home(env: &BTreeMap<String, String>) -> Option<String> {
    let home = env.get("GROK_HOME")?;
    let separator = separator(home);
    (home.contains(&format!("{separator}grok-profiles{separator}"))
        && !home.split(separator).any(|part| part == ".."))
    .then(|| home.clone())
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
    if context.distro.is_none()
        && let Some(installed) = default_status_hooks()
        && let Some(home) = env.get("GROK_HOME")
        && let Err(error) = mirror_status_hooks(&installed, Path::new(home))
    {
        eprintln!("[grok] the profile has no status hooks: {error}");
    }
    Ok(ProfileSettings {
        args: vec!["--leader-socket".to_owned(), socket],
        env,
        ..ProfileSettings::default()
    })
}

/// Where installing the status hooks puts them for the default account.
fn default_status_hooks() -> Option<PathBuf> {
    let hooks = super::terminal_provider("grok")?.user_hooks?;
    Some((hooks.file.path)(&user_home_dir()?, |_| None))
}

/// Grok reads hooks only from the home it runs with, so a profile carries a copy
/// of the installed status hooks, and loses it when they are removed.
fn mirror_status_hooks(installed: &Path, profile_home: &Path) -> io::Result<()> {
    let Some(name) = installed.file_name() else {
        return Ok(());
    };
    let folder = profile_home.join("hooks");
    let copy = folder.join(name);
    let hooks = match fs::read(installed) {
        Ok(hooks) => Some(hooks),
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(error),
    };
    // The agent can write here: a link must not take the copy elsewhere.
    if fs::symlink_metadata(&folder).is_ok_and(|entry| !entry.is_dir()) {
        return Err(io::Error::other("the hooks folder is a link or a file"));
    }
    match fs::remove_file(&copy) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    let Some(hooks) = hooks else {
        return Ok(());
    };
    fs::create_dir_all(&folder)?;
    io::Write::write_all(&mut fs::File::create_new(&copy)?, &hooks)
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

    #[test]
    fn a_profile_follows_the_installed_status_hooks() -> io::Result<()> {
        let default = tempfile::tempdir()?;
        let profile = tempfile::tempdir()?;
        let installed = default.path().join("poracode-status.json");
        let copy = profile.path().join("hooks/poracode-status.json");

        mirror_status_hooks(&installed, profile.path())?;
        assert!(!copy.exists());
        for hooks in ["one", "two"] {
            fs::write(&installed, hooks)?;
            mirror_status_hooks(&installed, profile.path())?;
            assert_eq!(fs::read_to_string(&copy)?, hooks);
        }
        fs::remove_file(&installed)?;
        mirror_status_hooks(&installed, profile.path())?;
        assert!(!copy.exists());
        Ok(())
    }
}
