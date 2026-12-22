//! Which providers support saved profiles, and what each one accepts.
//!
//! Mirrors `src/shared/contracts/agentProfiles.ts`. Shared code asks this
//! registry instead of naming a provider; a provider's facts stay in its file.

mod claude;
mod codex;
pub(crate) mod commands;
mod config;
mod devin;
mod gemini;
mod grok;
mod opencode;
mod removal;
#[cfg(test)]
mod tests;

use crate::managed_secret::{is_redacted_secret, is_sealed_secret};
use serde_json::{Map, Value, json};
use std::collections::HashSet;

pub(crate) use removal::{remove_instance_settings, saved_instances};

type ConfigCheck = fn(&Map<String, Value>) -> Result<(), String>;

pub(crate) struct ProfileDriver {
    /// Canonical saved driver name and primary agent-kind prefix.
    pub driver: &'static str,
    /// Former saved names that remain valid agent-kind prefixes.
    pub legacy_drivers: &'static [&'static str],
    /// The one environment variable a single-secret profile may hold.
    pub credential_env_var: Option<&'static str>,
    pub credential_env_aliases: &'static [&'static str],
    /// Runtime variants whose model visibility is saved per profile.
    pub visibility_variants: &'static [&'static str],
    validate_config: Option<ConfigCheck>,
    /// Profile ids a saved config relies on.
    dependencies: Option<fn(&Value) -> Vec<String>>,
    accepts_dependents: Option<fn(&Value) -> bool>,
}

impl ProfileDriver {
    const fn named(driver: &'static str) -> Self {
        Self {
            driver,
            legacy_drivers: &[],
            credential_env_var: None,
            credential_env_aliases: &[],
            visibility_variants: &[],
            validate_config: None,
            dependencies: None,
            accepts_dependents: None,
        }
    }

    /// Check an explicitly authored config before it is saved.
    pub(crate) fn validate_config(&self, config: Option<&Value>) -> Result<(), String> {
        let Some(validate) = self.validate_config else {
            return Ok(());
        };
        match config {
            None | Some(Value::Null) => validate(&Map::new()),
            Some(value) => validate(config::object(value, "config")?),
        }
    }

    /// The canonical name of an accepted credential variable.
    pub(crate) fn credential_name(&self, name: &str) -> Option<&'static str> {
        self.credential_env_var
            .filter(|canonical| name == *canonical || self.credential_env_aliases.contains(&name))
    }

    /// Every agent kind a saved profile of this driver owns.
    pub(crate) fn owned_kinds(&self, instance_id: &str) -> Vec<String> {
        std::iter::once(self.driver)
            .chain(self.legacy_drivers.iter().copied())
            .map(|driver| format!("{driver}:{instance_id}"))
            .collect()
    }

    /// Saved model-visibility keys of one profile.
    pub(crate) fn visibility_keys(&self, instance_id: &str) -> Vec<String> {
        self.owned_kinds(instance_id)
            .into_iter()
            .flat_map(|kind| {
                let variants = self
                    .visibility_variants
                    .iter()
                    .map(|variant| format!("{kind}-{variant}"))
                    .collect::<Vec<_>>();
                std::iter::once(kind).chain(variants)
            })
            .collect()
    }
}

pub(crate) const PROFILE_DRIVERS: &[ProfileDriver] = &[
    claude::DRIVER,
    codex::DRIVER,
    opencode::DRIVER,
    grok::DRIVER,
    gemini::DRIVER,
    devin::DRIVER,
];

pub(crate) fn profile_driver(driver: &str) -> Option<&'static ProfileDriver> {
    PROFILE_DRIVERS
        .iter()
        .find(|entry| entry.driver == driver || entry.legacy_drivers.contains(&driver))
}

/// `agentInstanceIdSchema`.
pub(crate) fn is_instance_id(id: &str) -> bool {
    id.len() <= 120
        && id.bytes().next().is_some_and(|b| b.is_ascii_alphanumeric())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b':' | b'.'))
}

/// Collapse credential aliases to the canonical name, keeping the saved bytes.
pub(crate) fn normalize_environment(
    driver: &ProfileDriver,
    mut environment: Map<String, Value>,
) -> Map<String, Value> {
    let Some(name) = driver.credential_env_var else {
        return environment;
    };
    let alias = driver
        .credential_env_aliases
        .iter()
        .find(|alias| environment.contains_key(**alias));
    let credential = environment
        .get(name)
        .or_else(|| alias.and_then(|alias| environment.get(*alias)))
        .cloned();
    let Some(Value::Object(mut credential)) = credential else {
        return environment;
    };
    for alias in driver.credential_env_aliases {
        environment.remove(*alias);
    }
    credential.insert("sensitive".to_owned(), json!(true));
    environment.insert(name.to_owned(), Value::Object(credential));
    environment
}

#[derive(Debug, PartialEq)]
pub(crate) enum EnvironmentError {
    Malformed(String),
    Refused(String),
}

impl EnvironmentError {
    pub(crate) fn message(self) -> String {
        match self {
            Self::Malformed(message) | Self::Refused(message) => message,
        }
    }
}

/// The environment to save for a profile, given the full submitted set of
/// `{value, sensitive?}` entries. Secrets are sealed, redaction placeholders
/// keep the stored value and empty values remove a variable.
pub(crate) fn save_environment(
    driver: &ProfileDriver,
    submitted: &Map<String, Value>,
    stored: Option<&Map<String, Value>>,
    mut seal: impl FnMut(&str) -> Result<String, String>,
) -> Result<Map<String, Value>, EnvironmentError> {
    if let Some(credential) = driver.credential_env_var
        && submitted
            .keys()
            .any(|name| driver.credential_name(name.trim()).is_none())
    {
        return Err(EnvironmentError::Refused(format!(
            "{} profiles only support {credential}.",
            driver.driver
        )));
    }
    let trimmed = submitted
        .iter()
        .map(|(name, value)| (name.trim().to_owned(), value.clone()))
        .collect();
    let submitted = normalize_environment(driver, trimmed);
    let stored = normalize_environment(driver, stored.cloned().unwrap_or_default());
    let mut saved = Map::new();
    for (name, entry) in &submitted {
        let value = entry.get("value").and_then(Value::as_str).ok_or_else(|| {
            EnvironmentError::Malformed(format!("Invalid environment variable value for '{name}'"))
        })?;
        if name.is_empty() || value.is_empty() {
            continue;
        }
        if is_redacted_secret(value) {
            let kept = stored
                .get(name)
                .and_then(|entry| entry.get("value"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    EnvironmentError::Refused(format!(
                        "Cannot preserve secret \"{name}\" because no saved value exists."
                    ))
                })?;
            saved.insert(name.clone(), json!({ "value": kept, "sensitive": true }));
            continue;
        }
        let sensitive = entry.get("sensitive").and_then(Value::as_bool) == Some(true)
            || driver.credential_env_var == Some(name.as_str());
        let entry = if !sensitive {
            json!({ "value": value })
        } else if is_sealed_secret(value) {
            json!({ "value": value, "sensitive": true })
        } else {
            let sealed = seal(value).map_err(EnvironmentError::Refused)?;
            json!({ "value": sealed, "sensitive": true })
        };
        saved.insert(name.clone(), entry);
    }
    Ok(saved)
}

fn broken_dependencies(instances: &Map<String, Value>) -> Vec<(String, String)> {
    let mut broken = Vec::new();
    for (id, instance) in instances {
        let Some(driver) = instance["driver"].as_str().and_then(profile_driver) else {
            continue;
        };
        let Some(dependencies) = driver.dependencies else {
            continue;
        };
        for owner in dependencies(&instance["config"]) {
            let usable = instances.get(&owner).is_some_and(|target| {
                owner != *id
                    && target["driver"] == instance["driver"]
                    && target["enabled"] != false
                    && driver
                        .accepts_dependents
                        .is_some_and(|accepts| accepts(&target["config"]))
            });
            if !usable {
                broken.push((id.clone(), owner));
            }
        }
    }
    broken
}

/// Existing broken bindings stay repairable; a write must not add one.
pub(crate) fn assert_dependencies(
    previous: &Map<String, Value>,
    next: &Map<String, Value>,
) -> Result<(), String> {
    let existing: HashSet<_> = broken_dependencies(previous).into_iter().collect();
    let Some((profile, owner)) = broken_dependencies(next)
        .into_iter()
        .find(|binding| !existing.contains(binding))
    else {
        return Ok(());
    };
    let name = |instances: &Map<String, Value>, id: &str| {
        instances
            .get(id)
            .and_then(|instance| instance["displayName"].as_str())
            .unwrap_or(id)
            .to_owned()
    };
    Err(format!(
        "Profile \"{}\" needs account owner \"{}\". Reassign its account before changing or removing the owner.",
        name(next, &profile),
        name(previous, &owner)
    ))
}
