use serde_json::json;

use super::super::sessions::managed_profile_home;
use super::profile_launch::{ProfileContext, ProfileProvider, ProfileSettings};

pub(super) const PROFILE: ProfileProvider = ProfileProvider {
    legacy_drivers: &[],
    launch,
};

/// The private provider a local profile registers, so upstream model ids that
/// contain slashes reach the endpoint unchanged.
const PROVIDER_ID: &str = "poracode-profile";

fn launch(context: &ProfileContext<'_>) -> Result<ProfileSettings, String> {
    // An agent connection is configured by OpenCode itself.
    if context.config["connection"] != "local" {
        return Ok(ProfileSettings::default());
    }
    let field = |name: &str| {
        context.config[name]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| format!("The OpenCode profile is missing its {name}."))
    };
    let (endpoint, model) = (field("endpoint")?, field("model")?);
    let name = context.instances[context.id]["displayName"]
        .as_str()
        .map_or_else(|| format!("OpenCode {}", context.id), str::to_owned);
    let mut entry = json!({"name": name});
    if let Some(context_length) = context.config["contextLength"].as_u64() {
        entry["limit"] = json!({"context": context_length});
    }
    let route = format!("{PROVIDER_ID}/{model}");
    let config = json!({
        "$schema": "https://opencode.ai/config.json",
        "model": route,
        "providers": {PROVIDER_ID: {
            "name": name,
            "package": "@opencode/ai/providers/openai-compatible",
            // A placeholder key keeps an inherited cloud credential out of the
            // request.
            "settings": {"baseURL": endpoint, "apiKey": PROVIDER_ID},
            "models": {model: entry},
        }},
    });
    let directory = managed_profile_home(context.data_root, "opencode", context.id)?;
    // `…/opencode-profiles/<namespace>/<encoded id>`; the database is named
    // after the same two parts.
    let mut parts = directory.rsplit('/');
    let (encoded, namespace) = parts
        .next()
        .zip(parts.next())
        .ok_or("Cannot resolve the OpenCode profile folder.")?;
    let database = format!("opencode-profile-{namespace}-{encoded}.db");
    let mut settings = ProfileSettings {
        model: Some(route),
        ..ProfileSettings::default()
    };
    settings.env.extend([
        ("OPENCODE_CONFIG_CONTENT".to_owned(), config.to_string()),
        (
            "OPENCODE_CONFIG_DIR".to_owned(),
            (context.resolve_home)(&directory)?,
        ),
        ("OPENCODE_DB".to_owned(), database),
    ]);
    Ok(settings)
}
