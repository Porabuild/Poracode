use sha2::{Digest, Sha256};

use super::super::sessions::managed_profile_home;
use super::profile_launch::{ProfileContext, ProfileProvider, ProfileSettings};
use super::skill_support::ProfileHome;

pub(super) const PROFILE: ProfileProvider = ProfileProvider {
    // Grok Build profiles were first saved as `cursor`.
    legacy_drivers: &["cursor"],
    launch,
};

/// Inherited credentials, config overlays and other tools' hooks a profile's
/// account must not pick up.
const BLANKED: [&str; 14] = [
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
    "GROK_HOME",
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

fn launch(context: &ProfileContext<'_>) -> Result<ProfileSettings, String> {
    let owned = managed_profile_home(context.data_root, "grok", context.id)?;
    let mut home = (context.resolve_home)(&owned)?;
    let separator = if context.distro.is_none() && cfg!(windows) {
        home = home.replace('/', "\\");
        '\\'
    } else {
        '/'
    };
    // `<root>/grok-profiles/<namespace>/<id>`. Unix sockets have a shorter path
    // limit than that, so the leader socket sits beside the profile tree.
    let root = home
        .rsplitn(4, separator)
        .nth(3)
        .ok_or("Cannot resolve the Grok profile home.")?;
    let sockets = format!("{root}{separator}grok-sockets");
    (context.resolve_home)(&sockets)?;
    let name: String = Sha256::digest(home.as_bytes())
        .iter()
        .take(10)
        .map(|byte| format!("{byte:02x}"))
        .collect();

    let mut settings = ProfileSettings {
        args: vec![
            "--leader-socket".to_owned(),
            format!("{sockets}{separator}{name}"),
        ],
        ..ProfileSettings::default()
    };
    for key in BLANKED {
        settings.env.insert(key.to_owned(), String::new());
    }
    for key in DISABLED {
        settings.env.insert(key.to_owned(), "false".to_owned());
    }
    settings.env.insert(
        "GROK_AUTH_PATH".to_owned(),
        format!("{home}{separator}auth.json"),
    );
    settings.env.insert("GROK_HOME".to_owned(), home);
    Ok(settings)
}
