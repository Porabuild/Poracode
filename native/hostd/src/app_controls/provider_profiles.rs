//! `manage_provider_profiles`: saved provider profiles through the profile
//! write path Settings uses. Environment values never leave the host.

#[cfg(test)]
mod tests;

use std::sync::LazyLock;

use aws_lc_rs::hmac;
use aws_lc_rs::rand::SystemRandom;
use serde_json::{Map, Value, json};

use super::arg_values::{only, opt_str, page};
use super::{AppControlsMcpServer, ToolSpec, req_str, tool};
use crate::agent_profiles::commands::{
    CreateProfile, ProfileCommand, ProfileError, Secrets, redacted, redacted_profiles, run_checked,
};
use crate::agent_profiles::{PROFILE_DRIVERS, ProfileDriver, profile_driver, saved_instances};
use crate::managed_secret::REDACTED_SECRET_VALUE;
use crate::secret_keyring::SecretKeyring;

const ACTIONS: [&str; 7] = [
    "drivers",
    "list",
    "get",
    "create",
    "update",
    "set_environment",
    "remove",
];
const DEFAULT_LIMIT: u64 = 30;
const CHANGED: &str = "The provider profile changed. Read it again before editing.";
const NOT_FOUND: &str = "Saved provider profile not found.";

/// Revisions are keyed per process, so they reveal nothing about secrets.
static REVISION_KEY: LazyLock<Option<hmac::Key>> =
    LazyLock::new(|| hmac::Key::generate(hmac::HMAC_SHA256, &SystemRandom::new()).ok());

pub(super) fn specs() -> Vec<ToolSpec> {
    let id = json!({
        "type": "string",
        "minLength": 1,
        "maxLength": 120,
        "pattern": "^[A-Za-z0-9][A-Za-z0-9_\\-:.]*$",
    });
    vec![tool(
        "manage_provider_profiles",
        "providers",
        "Manage saved provider profiles. drivers lists supported profile types. list and get return profile IDs, enablement, environment names and a revision. create takes a driver, id and displayName plus optional configuration. update edits metadata or configuration. set_environment patches exact variable names and can remove names. Environment values are write-only. For updates and removal, supply the latest revision from list or get. Change or remove profiles only at the user's request.",
        false,
        false,
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["action"],
            "properties": {
                "action": { "type": "string", "enum": ACTIONS },
                "offset": { "type": "integer", "minimum": 0, "default": 0 },
                "limit": { "type": "integer", "minimum": 1, "maximum": 200, "default": DEFAULT_LIMIT },
                "instanceId": id,
                "revision": { "type": "string", "pattern": "^[a-f0-9]{64}$" },
                "driver": { "type": "string", "minLength": 1, "maxLength": 64 },
                "id": id,
                "displayName": { "type": "string", "minLength": 1, "maxLength": 120 },
                "enabled": { "type": "boolean" },
                "config": {},
                "environment": {
                    "type": "object",
                    "writeOnly": true,
                    "additionalProperties": {
                        "type": "object",
                        "required": ["value"],
                        "properties": {
                            "value": { "type": "string" },
                            "sensitive": { "type": "boolean" },
                        },
                    },
                },
                "remove": {
                    "type": "array",
                    "items": { "type": "string", "minLength": 1, "maxLength": 200 },
                },
            },
        }),
    )]
}

impl AppControlsMcpServer {
    pub(super) fn provider_profile_tool(
        &self,
        name: &str,
        args: &Value,
    ) -> Option<Result<Value, String>> {
        (name == "manage_provider_profiles").then(|| self.manage_provider_profiles(args))
    }

    fn manage_provider_profiles(&self, args: &Value) -> Result<Value, String> {
        let action = req_str(args, "action")?;
        only(
            args,
            match action {
                "drivers" => &["action"],
                "list" => &["action", "offset", "limit"],
                "get" => &["action", "instanceId"],
                "create" => &[
                    "action",
                    "driver",
                    "id",
                    "displayName",
                    "environment",
                    "config",
                ],
                "update" => &[
                    "action",
                    "instanceId",
                    "revision",
                    "displayName",
                    "enabled",
                    "config",
                ],
                "set_environment" => &["action", "instanceId", "revision", "environment", "remove"],
                _ => &["action", "instanceId", "revision"],
            },
        )?;
        match action {
            "drivers" => {
                let drivers: Vec<Value> = PROFILE_DRIVERS
                    .iter()
                    .map(|driver| {
                        json!({
                            "driver": driver.driver,
                            "credentialEnvironmentName": driver.credential_env_var,
                        })
                    })
                    .collect();
                Ok(json!({ "drivers": drivers }))
            }
            "list" => {
                let profiles = redacted_profiles(&self.settings_snapshot()?)
                    .keys()
                    .map(|id| self.public_profile(id))
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(page(
                    args,
                    "profiles",
                    &profiles,
                    Some(DEFAULT_LIMIT),
                    Value::clone,
                ))
            }
            "get" => self.public_profile(req_str(args, "instanceId")?),
            "create" => self.create_profile(args),
            _ => self.change_profile(action, args),
        }
    }

    fn settings_snapshot(&self) -> Result<Map<String, Value>, String> {
        let instances = self.settings.read_field("agentInstances")?;
        Ok(Map::from_iter([("agentInstances".to_owned(), instances)]))
    }

    fn public_profile(&self, instance_id: &str) -> Result<Value, String> {
        let settings = self.settings_snapshot()?;
        let saved = saved_instances(&settings);
        let (instance, driver) = profile(&saved, instance_id).ok_or(NOT_FOUND)?;
        let view = redacted(instance);
        let environment: Vec<Value> = view["environment"]
            .as_object()
            .into_iter()
            .flatten()
            .map(|(name, entry)| json!({ "name": name, "sensitive": entry["sensitive"] == true }))
            .collect();
        Ok(json!({
            "instanceId": instance_id,
            "driver": driver.driver,
            "agentKind": format!("{}:{instance_id}", driver.driver),
            "displayName": instance["displayName"].as_str().unwrap_or(instance_id),
            "enabled": instance["enabled"] != false,
            "environment": environment,
            "revision": revision(instance)?,
        }))
    }

    fn create_profile(&self, args: &Value) -> Result<Value, String> {
        let driver = req_str(args, "driver")?;
        let id = req_str(args, "id")?;
        let environment = environment_arg(args)?;
        if let (Some(driver), Some(environment)) = (profile_driver(driver), &environment) {
            self.assert_can_persist_environment(driver, environment)?;
        }
        let command = ProfileCommand::Create {
            payload: CreateProfile {
                driver: driver.to_owned(),
                id: id.to_owned(),
                display_name: req_str(args, "displayName")?.to_owned(),
                environment,
                config: args.get("config").cloned(),
            },
        };
        self.run_profile_command(&command, |_| Ok(()))?;
        Ok(json!({ "saved": true, "instanceId": id }))
    }

    fn change_profile(&self, action: &str, args: &Value) -> Result<Value, String> {
        let id = req_str(args, "instanceId")?;
        let expected = req_str(args, "revision")?;
        let settings = self.settings_snapshot()?;
        let saved = saved_instances(&settings);
        let (instance, driver) = profile(&saved, id).ok_or(NOT_FOUND)?;
        if revision(instance)? != expected {
            return Err(CHANGED.to_owned());
        }
        let command = match action {
            "update" => ProfileCommand::Update {
                instance_id: id.to_owned(),
                display_name: opt_str(args, "displayName")?.map(str::to_owned),
                config: args.get("config").cloned(),
                enabled: args["enabled"].as_bool(),
            },
            "set_environment" => {
                let updates = environment_arg(args)?.unwrap_or_default();
                self.assert_can_persist_environment(driver, &updates)?;
                ProfileCommand::SetEnvironment {
                    instance_id: id.to_owned(),
                    environment: patched_environment(args, driver, instance, updates)?,
                }
            }
            _ => ProfileCommand::Remove {
                instance_id: id.to_owned(),
            },
        };
        // The revision must still hold for the settings being written.
        self.run_profile_command(&command, |settings| {
            let saved = saved_instances(settings);
            let current = profile(&saved, id).and_then(|(instance, _)| revision(instance).ok());
            if current.as_deref() == Some(expected) {
                Ok(())
            } else {
                Err(ProfileError {
                    status: 409,
                    code: "settings_conflict",
                    message: CHANGED.to_owned(),
                })
            }
        })?;
        Ok(if action == "remove" {
            json!({ "removed": id })
        } else {
            json!({ "saved": true, "instanceId": id })
        })
    }

    fn assert_can_persist_environment(
        &self,
        driver: &ProfileDriver,
        environment: &Map<String, Value>,
    ) -> Result<(), String> {
        let holds_secret = environment.iter().any(|(name, entry)| {
            entry["value"]
                .as_str()
                .is_some_and(|value| !value.is_empty())
                && (entry["sensitive"] == true || driver.credential_name(name.trim()).is_some())
        });
        if holds_secret {
            SecretKeyring::for_root(self.settings.data_root()).assert_can_persist()?;
        }
        Ok(())
    }

    fn run_profile_command(
        &self,
        command: &ProfileCommand,
        check: impl FnOnce(&Map<String, Value>) -> Result<(), ProfileError>,
    ) -> Result<(), String> {
        let keyring = SecretKeyring::for_root(self.settings.data_root());
        let secrets = Secrets {
            accepts_sealed: false,
            seal: &|value| keyring.seal(value),
        };
        run_checked(
            &self.settings.authority,
            &self.events,
            command,
            &secrets,
            check,
        )
        .map(drop)
        .map_err(|error| error.message)
    }
}

fn profile<'a>(
    saved: &'a Map<String, Value>,
    instance_id: &str,
) -> Option<(&'a Value, &'static ProfileDriver)> {
    let instance = saved.get(instance_id)?;
    let driver = profile_driver(instance["driver"].as_str()?)?;
    Some((instance, driver))
}

fn revision(instance: &Value) -> Result<String, String> {
    let key = REVISION_KEY
        .as_ref()
        .ok_or("Secure random bytes are unavailable.")?;
    let tag = hmac::sign(key, instance.to_string().as_bytes());
    Ok(tag
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

fn environment_arg(args: &Value) -> Result<Option<Map<String, Value>>, String> {
    let invalid = || "environment must map names to {value, sensitive?}.".to_owned();
    match &args["environment"] {
        Value::Null => Ok(None),
        Value::Object(environment) => {
            if environment
                .values()
                .any(|entry| !entry["value"].is_string())
            {
                return Err(invalid());
            }
            Ok(Some(environment.clone()))
        }
        _ => Err(invalid()),
    }
}

/// The saved environment with `remove` and the submitted names applied. Kept
/// secrets travel as the redaction placeholder.
fn patched_environment(
    args: &Value,
    driver: &ProfileDriver,
    instance: &Value,
    updates: Map<String, Value>,
) -> Result<Map<String, Value>, String> {
    let canonical = |name: &str| {
        let name = name.trim();
        driver.credential_name(name).unwrap_or(name).to_owned()
    };
    let mut environment = redacted(instance)["environment"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    match &args["remove"] {
        Value::Null => {}
        Value::Array(names) => {
            for name in names {
                let name = name.as_str().ok_or("remove must list variable names.")?;
                environment.remove(&canonical(name));
            }
        }
        _ => return Err("remove must list variable names.".to_owned()),
    }
    for (name, entry) in updates {
        if entry["value"] == REDACTED_SECRET_VALUE {
            continue;
        }
        environment.insert(canonical(&name), entry);
    }
    Ok(environment)
}
