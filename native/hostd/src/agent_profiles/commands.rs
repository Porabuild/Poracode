//! The profile write path shared by the desktop, remote clients and agent
//! tools. Commands follow `remoteAgentProfilesCommandSchema`.

use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::{ProfileDriver, assert_dependencies, is_instance_id, normalize_environment};
use super::{profile_driver, removal, save_environment};
use crate::managed_secret::{REDACTED_SECRET_VALUE, is_redacted_secret, is_sealed_secret};
use crate::settings_authority::{SettingsAuthority, SettingsWriteOptions};

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub(crate) enum ProfileCommand {
    Create {
        payload: CreateProfile,
    },
    Update {
        #[serde(rename = "instanceId")]
        instance_id: String,
        #[serde(rename = "displayName")]
        display_name: Option<String>,
        config: Option<Value>,
        enabled: Option<bool>,
    },
    SetEnvironment {
        #[serde(rename = "instanceId")]
        instance_id: String,
        environment: Map<String, Value>,
    },
    Remove {
        #[serde(rename = "instanceId")]
        instance_id: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateProfile {
    pub driver: String,
    pub id: String,
    pub display_name: String,
    pub environment: Option<Map<String, Value>>,
    pub config: Option<Value>,
}

/// A refusal with the remote API's status and code.
#[derive(Debug)]
pub(crate) struct ProfileError {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
}

impl ProfileError {
    fn invalid(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status: 400,
            code,
            message: message.into(),
        }
    }

    fn not_found(instance_id: &str) -> Self {
        Self {
            status: 404,
            code: "profile_not_found",
            message: format!("Agent profile not found: {instance_id}"),
        }
    }
}

/// How one caller may submit and store secrets.
pub(crate) struct Secrets<'a> {
    /// The desktop returns the sealed value of an unchanged secret; remote and
    /// agent callers never saw one, so they may not submit one.
    pub accepts_sealed: bool,
    pub seal: &'a dyn Fn(&str) -> Result<String, String>,
}

/// The settings fields a command changes, and the profile it wrote.
pub(crate) fn plan(
    settings: &Map<String, Value>,
    command: &ProfileCommand,
    secrets: &Secrets<'_>,
) -> Result<(Map<String, Value>, Option<Value>), ProfileError> {
    let instances = removal::saved_instances(settings);
    let mut next = instances.clone();
    let written = match command {
        ProfileCommand::Create { payload } => {
            let instance = create(&instances, payload, secrets)?;
            next.insert(payload.id.clone(), instance.clone());
            Some(instance)
        }
        ProfileCommand::Update {
            instance_id,
            display_name,
            config,
            enabled,
        } => {
            let name = display_name.as_deref().map(str::trim);
            if name.is_some_and(str::is_empty) {
                return Err(invalid_name());
            }
            let (existing, driver) = saved_profile(&instances, instance_id)?;
            let mut instance = existing.clone();
            if let Some(name) = name {
                instance.insert("displayName".to_owned(), json!(name));
            }
            if let Some(enabled) = enabled {
                instance.insert("enabled".to_owned(), json!(enabled));
            }
            if let Some(config) = config {
                check_config(driver, Some(config))?;
                instance.insert("config".to_owned(), config.clone());
            }
            let instance = Value::Object(instance);
            next.insert(instance_id.clone(), instance.clone());
            Some(instance)
        }
        ProfileCommand::SetEnvironment {
            instance_id,
            environment,
        } => {
            let (existing, driver) = saved_profile(&instances, instance_id)?;
            let stored = existing.get("environment").and_then(Value::as_object);
            let environment = seal_environment(driver, environment, stored, secrets)?;
            let mut instance = existing.clone();
            instance.insert("driver".to_owned(), json!(driver.driver));
            if environment.is_empty() {
                instance.remove("environment");
            } else {
                instance.insert("environment".to_owned(), Value::Object(environment));
            }
            let instance = Value::Object(instance);
            next.insert(instance_id.clone(), instance.clone());
            Some(instance)
        }
        ProfileCommand::Remove { instance_id } => {
            let (_, driver) = saved_profile(&instances, instance_id)?;
            let patch = removal::remove_instance_settings(
                settings,
                instance_id,
                &driver.owned_kinds(instance_id).into_iter().collect(),
                driver.visibility_keys(instance_id).into_iter().collect(),
            );
            check_dependencies(&instances, &removal::saved_instances(&patch))?;
            return Ok((patch, None));
        }
    };
    check_dependencies(&instances, &next)?;
    let mut patch = Map::new();
    patch.insert("agentInstances".to_owned(), Value::Object(next));
    Ok((patch, written))
}

/// Plan and commit a command against the settings it read.
pub(crate) fn run(
    authority: &SettingsAuthority,
    events: &crate::events::EventBus,
    command: &ProfileCommand,
    secrets: &Secrets<'_>,
) -> Result<Option<Value>, ProfileError> {
    run_checked(authority, events, command, secrets, |_| Ok(()))
}

/// [`run`] with a precondition on the settings the command is applied to.
pub(crate) fn run_checked(
    authority: &SettingsAuthority,
    events: &crate::events::EventBus,
    command: &ProfileCommand,
    secrets: &Secrets<'_>,
    check: impl FnOnce(&Map<String, Value>) -> Result<(), ProfileError>,
) -> Result<Option<Value>, ProfileError> {
    let storage = |message: String| ProfileError {
        status: 500,
        code: "settings_io_error",
        message,
    };
    let snapshot = authority
        .read_full()
        .map_err(|error| storage(error.to_string()))?;
    check(&snapshot.settings)?;
    let (patch, written) = plan(&snapshot.settings, command, secrets)?;
    authority
        .patch(
            patch,
            Some(snapshot.sequence),
            SettingsWriteOptions {
                allow_privacy_write: false,
                allow_owner_managed_write: true,
            },
        )
        .map_err(|error| match error.http_status() {
            409 => ProfileError {
                status: 409,
                code: "settings_conflict",
                message: "Settings changed concurrently; retry.".to_owned(),
            },
            _ => storage(format!("Settings were not saved: {error}")),
        })?
        .publish_to(events);
    Ok(written)
}

/// A profile as remote clients and agents may see it: secrets masked.
pub(crate) fn redacted(instance: &Value) -> Value {
    let mut instance = instance.as_object().cloned().unwrap_or_default();
    let Some(driver) = instance
        .get("driver")
        .and_then(Value::as_str)
        .and_then(profile_driver)
    else {
        return Value::Object(instance);
    };
    instance.insert("driver".to_owned(), json!(driver.driver));
    if let Some(Value::Object(environment)) = instance.get("environment") {
        let masked: Map<String, Value> = normalize_environment(driver, environment.clone())
            .into_iter()
            .map(|(name, entry)| {
                let value = entry["value"].as_str().unwrap_or_default();
                let secret = entry["sensitive"] == true
                    || driver.credential_name(&name).is_some()
                    || is_sealed_secret(value);
                let entry = if secret {
                    json!({ "value": REDACTED_SECRET_VALUE, "sensitive": true })
                } else {
                    json!({ "value": value })
                };
                (name, entry)
            })
            .collect();
        instance.insert("environment".to_owned(), Value::Object(masked));
    }
    Value::Object(instance)
}

/// Every saved profile, redacted. Registry agents are not profiles.
pub(crate) fn redacted_profiles(settings: &Map<String, Value>) -> Map<String, Value> {
    removal::saved_instances(settings)
        .iter()
        .filter(|(_, instance)| {
            instance["driver"]
                .as_str()
                .and_then(profile_driver)
                .is_some()
        })
        .map(|(id, instance)| (id.clone(), redacted(instance)))
        .collect()
}

fn invalid_name() -> ProfileError {
    ProfileError::invalid("profile_invalid_name", "Agent profiles require a name.")
}

fn saved_profile<'a>(
    instances: &'a Map<String, Value>,
    instance_id: &str,
) -> Result<(&'a Map<String, Value>, &'static ProfileDriver), ProfileError> {
    instances
        .get(instance_id)
        .and_then(Value::as_object)
        .and_then(|instance| {
            let driver = instance.get("driver")?.as_str().and_then(profile_driver)?;
            Some((instance, driver))
        })
        .ok_or_else(|| ProfileError::not_found(instance_id))
}

fn check_config(driver: &ProfileDriver, config: Option<&Value>) -> Result<(), ProfileError> {
    driver
        .validate_config(config)
        .map_err(|message| ProfileError::invalid("profile_invalid_config", message))
}

fn check_dependencies(
    previous: &Map<String, Value>,
    next: &Map<String, Value>,
) -> Result<(), ProfileError> {
    assert_dependencies(previous, next)
        .map_err(|message| ProfileError::invalid("profile_dependency_violation", message))
}

fn create(
    instances: &Map<String, Value>,
    payload: &CreateProfile,
    secrets: &Secrets<'_>,
) -> Result<Value, ProfileError> {
    let driver = profile_driver(&payload.driver).ok_or_else(|| {
        ProfileError::invalid(
            "profile_unsupported_driver",
            format!("Driver does not support profiles: {}", payload.driver),
        )
    })?;
    if !is_instance_id(&payload.id) {
        return Err(ProfileError::invalid(
            "profile_invalid_id",
            "Profile ids use letters, numbers, '-', '_', ':' and '.'.",
        ));
    }
    let name = payload.display_name.trim();
    if name.is_empty() || name.chars().count() > 120 {
        return Err(invalid_name());
    }
    let config = payload.config.as_ref().filter(|config| !config.is_null());
    check_config(driver, config)?;
    if instances.contains_key(&payload.id) {
        return Err(ProfileError {
            status: 409,
            code: "profile_already_exists",
            message: format!("Agent profile already exists: {}", payload.id),
        });
    }
    let mut instance = Map::new();
    instance.insert("id".to_owned(), json!(payload.id));
    instance.insert("driver".to_owned(), json!(driver.driver));
    instance.insert("displayName".to_owned(), json!(name));
    if let Some(config) = config {
        instance.insert("config".to_owned(), config.clone());
    }
    if let Some(environment) = &payload.environment {
        let environment = seal_environment(driver, environment, None, secrets)?;
        if !environment.is_empty() {
            instance.insert("environment".to_owned(), Value::Object(environment));
        }
    }
    Ok(Value::Object(instance))
}

fn seal_environment(
    driver: &ProfileDriver,
    submitted: &Map<String, Value>,
    stored: Option<&Map<String, Value>>,
    secrets: &Secrets<'_>,
) -> Result<Map<String, Value>, ProfileError> {
    let invalid = |message| ProfileError::invalid("profile_invalid_environment", message);
    for (name, entry) in submitted {
        let value = entry["value"].as_str().unwrap_or_default();
        if !secrets.accepts_sealed && is_sealed_secret(value) {
            return Err(invalid(
                "Supply new environment values, or keep the redacted placeholder for unchanged secrets."
                    .to_owned(),
            ));
        }
        if stored.is_none() && is_redacted_secret(value) {
            return Err(ProfileError::invalid(
                "profile_redaction_without_existing_secret",
                format!(
                    "Cannot preserve secret \"{}\" because no saved value exists.",
                    name.trim()
                ),
            ));
        }
    }
    save_environment(driver, submitted, stored, |value| (secrets.seal)(value))
        .map_err(|error| invalid(error.message()))
}

#[cfg(test)]
mod tests;
