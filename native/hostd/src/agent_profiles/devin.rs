use super::{ProfileDriver, config::*};
use serde_json::{Map, Value};
use std::collections::HashSet;

pub(super) const DRIVER: ProfileDriver = ProfileDriver {
    validate_config: Some(validate),
    dependencies: Some(dependencies),
    accepts_dependents: Some(accepts_dependents),
    ..ProfileDriver::named("devin")
};

/// Format 2 is the default; an explicit format 1 keeps its legacy meaning.
/// Unknown keys are retained, like `devinProfileConfigSchema`.
fn validate(config: &Map<String, Value>) -> Result<(), String> {
    let format = match config.get("format") {
        None => 2,
        Some(value) => match value.as_i64() {
            Some(format @ (1 | 2)) => format,
            _ => return Err(format!("Unknown Devin profile config format {value}.")),
        },
    };
    if format == 1 && config.contains_key("cloudDefaults") {
        return Err("cloudDefaults requires Devin profile config format 2.".to_owned());
    }
    if let Some(auth) = config.get("auth") {
        let auth = object(auth, "auth")?;
        let kind = one_of(
            auth.get("kind").unwrap_or(&Value::Null),
            "auth.kind",
            &["native-default", "isolated-owner", "owner-reference"],
        )?;
        if kind == "owner-reference"
            && !auth
                .get("ownerId")
                .and_then(Value::as_str)
                .is_some_and(super::is_instance_id)
        {
            return Err(invalid("auth.ownerId"));
        }
    }
    optional_string(config, "configPath", 4096)?;
    optional_string(config, "orgId", 200)?;
    if let Some(target) = config.get("runtimeTarget") {
        one_of(target, "runtimeTarget", &["local", "cloud"])?;
    }
    if let Some(agent_type) = config.get("agentType") {
        one_of(agent_type, "agentType", &["summarizer", "review"])?;
    }
    if let Some(defaults) = config.get("cloudDefaults") {
        cloud_defaults(object(defaults, "cloudDefaults")?)?;
    }
    Ok(())
}

fn cloud_defaults(defaults: &Map<String, Value>) -> Result<(), String> {
    if let Some(repositories) = defaults.get("repositories") {
        let mut seen = HashSet::new();
        for repository in array(repositories, "cloudDefaults.repositories", 100)? {
            let valid = repository.as_str().is_some_and(|name| {
                !name.is_empty()
                    && name.len() <= 512
                    && !name.chars().any(|c| c == ',' || c.is_ascii_control())
                    && seen.insert(name)
            });
            if !valid {
                return Err(invalid("cloudDefaults.repositories"));
            }
        }
    }
    if defaults
        .get("persona")
        .is_some_and(|value| value.as_str().is_none_or(|persona| persona.len() > 512))
    {
        return Err(invalid("cloudDefaults.persona"));
    }
    if let Some(platform) = defaults.get("platform") {
        one_of(
            platform,
            "cloudDefaults.platform",
            &["linux", "macos", "windows"],
        )?;
    }
    Ok(())
}

fn auth_of(config: &Value) -> Option<(&str, Option<&str>)> {
    let empty = Map::new();
    let object = match config {
        Value::Null => &empty,
        value => value.as_object()?,
    };
    validate(object).ok()?;
    let auth = &config["auth"];
    Some((
        auth["kind"].as_str().unwrap_or("native-default"),
        auth["ownerId"].as_str(),
    ))
}

fn dependencies(config: &Value) -> Vec<String> {
    match auth_of(config) {
        Some(("owner-reference", Some(owner))) => vec![owner.to_owned()],
        _ => Vec::new(),
    }
}

fn accepts_dependents(config: &Value) -> bool {
    matches!(auth_of(config), Some(("isolated-owner", _)))
}
