use super::profile_launch::{ProfileContext, ProfileProvider, ProfileSettings};

pub(super) const PROFILE: ProfileProvider = ProfileProvider {
    legacy_drivers: &[],
    launch,
};

/// Host credentials and keychain backends a profile must not share: Gemini CLI
/// signs in from these in preference to its home, and its keychain ignores the
/// home unless file storage is forced.
const ISOLATION: [(&str, &str); 6] = [
    ("GEMINI_API_KEY", ""),
    ("GOOGLE_API_KEY", ""),
    ("GOOGLE_APPLICATION_CREDENTIALS", ""),
    ("GOOGLE_GEMINI_BASE_URL", ""),
    ("GEMINI_HOME", ""),
    ("GEMINI_FORCE_FILE_STORAGE", "true"),
];

fn launch(context: &ProfileContext<'_>) -> Result<ProfileSettings, String> {
    let home = context.config["homeDir"]
        .as_str()
        .filter(|home| !home.trim().is_empty())
        .ok_or("The Gemini profile has no home folder.")?;
    let mut settings = ProfileSettings::default();
    for (key, value) in ISOLATION {
        // A key the profile itself sets is its account.
        if context.env.get(key).is_none_or(String::is_empty) {
            settings.env.insert(key.to_owned(), value.to_owned());
        }
    }
    settings
        .env
        .insert("GEMINI_CLI_HOME".to_owned(), (context.resolve_home)(home)?);
    Ok(settings)
}
