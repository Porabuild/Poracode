//! Custom native ACP agents: `acp-generic` instances that the registry did
//! not install (`hostCustomProviders`).

use super::providers::{remove_instance_settings, saved_instances};
use super::*;
use crate::agent_profiles;

const DRIVER: &str = "acp-generic";
/// Sealed values by name; `None` removes the name.
type EnvironmentChanges = Vec<(String, Option<Value>)>;
/// `agentInstanceIdSchema` leaves room for the `acp-generic:` prefix.
const MAX_ID_LENGTH: usize = 128 - "acp-generic:".len();
const UNKNOWN_REGISTRATION: &str = "Custom ACP registration not found. Registry installations and built-in profiles are managed separately.";

impl HostAdminService {
    pub(super) fn handle_custom_providers(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let inner = command
            .get("command")
            .and_then(Value::as_object)
            .ok_or_else(|| "Missing custom-providers command.".to_owned())?;
        if inner.get("version").and_then(Value::as_u64) != Some(CUSTOM_ACP_AGENTS_VERSION) {
            return Err("Unsupported custom provider contract version.".to_owned());
        }
        let action = req_nonempty_str(inner, "action", 64)?;
        let mut reply = match action {
            "list" => self.list_custom_agents()?,
            "inspect" => {
                let id = req_custom_id(inner)?;
                let settings = self.read_settings_map()?;
                let instance = require_custom(&settings, id)?;
                json!({ "agent": self.custom_summary(id, &instance)? })
            }
            "check-add" => self.check_custom_agent(inner)?,
            "add" => self.add_custom_agent(inner, is_active)?,
            "configure" => self.configure_custom_agent(inner, is_active)?,
            "remove" => self.remove_custom_agent(inner, is_active)?,
            other => return Err(format!("Unsupported custom-providers action '{other}'.")),
        };
        reply["version"] = json!(CUSTOM_ACP_AGENTS_VERSION);
        reply["scope"] = json!("custom-native-acp");
        reply["action"] = json!(action);
        Ok(reply)
    }

    fn list_custom_agents(&self) -> Result<Value, String> {
        let settings = self.read_settings_map()?;
        let agents = saved_instances(&settings)
            .iter()
            .filter(|(id, instance)| {
                is_custom(&settings, id, instance) && is_native_only(&instance["config"])
            })
            .map(|(id, instance)| self.custom_summary(id, instance))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(json!({ "agents": agents }))
    }

    fn check_custom_agent(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let id = req_custom_id(command)?;
        req_nonempty_str(command, "displayName", 120)?;
        let names = command
            .get("environmentNames")
            .and_then(Value::as_array)
            .filter(|names| names.len() <= 200)
            .ok_or_else(|| "Missing environmentNames.".to_owned())?;
        for name in names {
            validate_env_name(name.as_str().unwrap_or_default())?;
        }
        if !names.is_empty() {
            self.assert_can_persist_secrets()?;
        }
        assert_new_id(&self.read_settings_map()?, id)?;
        custom_config(command.get("definition"))?;
        Ok(json!({ "id": id, "checked": true }))
    }

    fn add_custom_agent(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let id = req_custom_id(command)?;
        let display_name = req_nonempty_str(command, "displayName", 120)?;
        let config = custom_config(command.get("definition"))?;
        let environment = self.submitted_environment(command)?;
        let mut instance = json!({
            "id": id,
            "driver": DRIVER,
            "displayName": display_name,
            "enabled": true,
            "config": config,
        });
        let sealed: Map<String, Value> = environment
            .into_iter()
            .flatten()
            .filter_map(|(name, value)| value.map(|value| (name, value)))
            .collect();
        if !sealed.is_empty() {
            instance["environment"] = Value::Object(sealed);
        }
        let settings = self.read_settings_map()?;
        assert_new_id(&settings, id)?;
        self.edit_settings_field("agentInstances", is_active, |current| {
            let current = current.as_object().cloned().unwrap_or_default();
            if current.contains_key(id) {
                return Err(ALREADY_CONFIGURED.to_owned());
            }
            let mut next = current.clone();
            next.insert(id.to_owned(), instance.clone());
            agent_profiles::assert_dependencies(&current, &next)?;
            Ok(Value::Object(next))
        })?;
        self.reconcile_custom_status(id);
        Ok(json!({ "agent": self.custom_summary(id, &instance)? }))
    }

    fn configure_custom_agent(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let id = req_custom_id(command)?;
        let expected = req_sha256_hex(command, "expectedRevision")?;
        let display_name = match command.get("displayName") {
            None => None,
            Some(_) => Some(req_nonempty_str(command, "displayName", 120)?),
        };
        let enabled = command.get("enabled").and_then(Value::as_bool);
        let config = match command.get("definition") {
            None => None,
            definition => Some(custom_config(definition)?),
        };
        let environment = self.submitted_environment(command)?;
        let mut changed = Value::Null;
        self.edit_settings_field("agentInstances", is_active, |current| {
            let mut settings = self.read_settings_map()?;
            settings.insert("agentInstances".to_owned(), current.clone());
            let mut instance = require_custom(&settings, id)?;
            if self.custom_revision(&instance)? != expected {
                return Err(STALE_REGISTRATION.to_owned());
            }
            let fields = instance
                .as_object_mut()
                .ok_or_else(|| UNKNOWN_REGISTRATION.to_owned())?;
            if config.is_some() || environment.is_some() {
                fields.remove("authAcknowledged");
            }
            if let Some(display_name) = display_name {
                fields.insert("displayName".to_owned(), json!(display_name));
            }
            if let Some(enabled) = enabled {
                fields.insert("enabled".to_owned(), json!(enabled));
            }
            if let Some(config) = &config {
                fields.insert("config".to_owned(), config.clone());
            }
            if let Some(changes) = &environment {
                let mut merged = fields
                    .get("environment")
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                for (name, value) in changes {
                    match value {
                        Some(value) => merged.insert(name.clone(), value.clone()),
                        None => merged.remove(name),
                    };
                }
                fields.insert("environment".to_owned(), Value::Object(merged));
            }
            changed = instance;
            let current = current.as_object().cloned().unwrap_or_default();
            let mut next = current.clone();
            next.insert(id.to_owned(), changed.clone());
            agent_profiles::assert_dependencies(&current, &next)?;
            Ok(Value::Object(next))
        })?;
        self.reconcile_custom_status(id);
        Ok(json!({ "agent": self.custom_summary(id, &changed)? }))
    }

    fn remove_custom_agent(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let id = req_custom_id(command)?;
        let expected = req_sha256_hex(command, "expectedRevision")?;
        let snapshot = self
            .require_settings()?
            .read_full()
            .map_err(|err| err.to_string())?;
        let instance = require_custom(&snapshot.settings, id)?;
        if self.custom_revision(&instance)? != expected {
            return Err(STALE_REGISTRATION.to_owned());
        }
        let kinds: HashSet<String> = [format!("{DRIVER}:{id}")].into();
        let patch = remove_instance_settings(&snapshot.settings, id, kinds.clone(), kinds);
        agent_profiles::assert_dependencies(
            &saved_instances(&snapshot.settings),
            &saved_instances(&patch),
        )?;
        is_active()?;
        self.patch_settings(patch, snapshot.sequence)?;
        self.reconcile_custom_status(id);
        Ok(json!({ "id": id, "removed": true }))
    }

    /// Submitted values, sealed. `None` for a name asks to remove it.
    fn submitted_environment(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Option<EnvironmentChanges>, String> {
        let Some(submitted) = command.get("environment") else {
            return Ok(None);
        };
        let submitted = submitted
            .as_object()
            .filter(|values| values.len() <= 200)
            .ok_or_else(|| "Invalid custom provider environment.".to_owned())?;
        if !submitted.is_empty() {
            self.assert_can_persist_secrets()?;
        }
        submitted
            .iter()
            .map(|(name, value)| {
                validate_env_name(name)?;
                let value = value
                    .as_str()
                    .filter(|value| value.encode_utf16().count() <= 16_384)
                    .ok_or_else(|| format!("Invalid environment value for '{name}'."))?;
                if is_encrypted_secret(value) {
                    return Err(
                        "Enter plaintext environment values; stored ciphertext cannot be imported."
                            .to_owned(),
                    );
                }
                let sealed = match value {
                    "" => None,
                    value => Some(json!({ "value": self.seal_secret(value)?, "sensitive": true })),
                };
                Ok((name.clone(), sealed))
            })
            .collect::<Result<_, _>>()
            .map(Some)
    }

    fn custom_revision(&self, instance: &Value) -> Result<String, String> {
        let serialized =
            serde_json::to_string(&canonical_json(instance)).map_err(|err| err.to_string())?;
        let mut message = b"custom-acp-v1\0".to_vec();
        message.extend_from_slice(serialized.as_bytes());
        Ok(hmac_sha256_hex(&self.hmac_secret, &message))
    }

    /// The public summary: names of environment variables, never values, and
    /// only the count of launch arguments.
    fn custom_summary(&self, id: &str, instance: &Value) -> Result<Value, String> {
        let config = &instance["config"];
        let native = &config["environmentCommands"]["native"];
        let binary = native["binary"]
            .as_str()
            .filter(|binary| !binary.is_empty())
            .ok_or_else(|| INVALID_CONFIGURATION.to_owned())?;
        let mut launch = json!({
            "binary": binary,
            "argumentCount": native["args"].as_array().map_or(0, Vec::len),
            "cwd": config["cwd"].as_str().unwrap_or("project"),
        });
        if let Some(fixed) = config["fixedCwd"].as_str().filter(|path| !path.is_empty()) {
            launch["fixedCwd"] = json!(fixed);
        }
        let mut summary = json!({
            "id": id,
            "kind": format!("{DRIVER}:{id}"),
            "displayName": instance["displayName"].as_str().unwrap_or(id),
            "enabled": instance["enabled"] != false,
            "revision": self.custom_revision(instance)?,
            "command": launch,
            "environmentNames": instance["environment"]
                .as_object()
                .map(|values| values.keys().collect::<Vec<_>>())
                .unwrap_or_default(),
            "authMode": config["authMode"].as_str().unwrap_or("none"),
            "models": config["capabilities"]["models"]
                .as_array()
                .cloned()
                .unwrap_or_default(),
        });
        if let Some(name) = config["authEnvVar"]
            .as_str()
            .filter(|name| !name.is_empty())
        {
            summary["authEnvVar"] = json!(name);
        }
        Ok(summary)
    }

    /// The configuration is already saved; a failed probe is not an error.
    fn reconcile_custom_status(&self, id: &str) {
        let scope = json!({
            "wslDistros": [],
            "scope": {
                "agentKinds": [format!("{DRIVER}:{id}")],
                "envs": [{ "kind": "native" }],
            },
        });
        if self.call_bridge("refreshAgentStatuses", scope).is_err() {
            eprintln!(
                "[host-admin] Provider configuration was saved; status reconciliation failed. Run providers list --refresh to retry discovery."
            );
        }
    }
}

const ALREADY_CONFIGURED: &str =
    "That provider ID is already configured. Inspect it explicitly; nothing was replaced.";
const STALE_REGISTRATION: &str =
    "The selected registration changed. Inspect it again before making changes.";
const INVALID_CONFIGURATION: &str =
    "This registration's saved configuration is invalid. It was left unchanged.";

fn req_custom_id(command: &Map<String, Value>) -> Result<&str, String> {
    let id = req_nonempty_str(command, "id", MAX_ID_LENGTH)?;
    validate_agent_instance_id(id)?;
    Ok(id)
}

fn registry_owned(settings: &Map<String, Value>, id: &str) -> bool {
    settings
        .get("acpRegistryInstalledAgents")
        .and_then(Value::as_object)
        .is_some_and(|installed| installed.contains_key(id))
}

fn is_custom(settings: &Map<String, Value>, id: &str, instance: &Value) -> bool {
    instance["driver"] == DRIVER && !registry_owned(settings, id)
}

fn is_native_only(config: &Value) -> bool {
    let commands = &config["environmentCommands"];
    commands["native"]["binary"]
        .as_str()
        .is_some_and(|binary| !binary.is_empty())
        && commands["wsl"].as_object().is_none_or(Map::is_empty)
}

fn require_custom(settings: &Map<String, Value>, id: &str) -> Result<Value, String> {
    let instance = saved_instances(settings)
        .remove(id)
        .filter(|instance| is_custom(settings, id, instance))
        .ok_or_else(|| UNKNOWN_REGISTRATION.to_owned())?;
    if !is_native_only(&instance["config"]) {
        return Err(
            "This registration is not explicitly native-only. Its existing configuration was left unchanged."
                .to_owned(),
        );
    }
    Ok(instance)
}

fn assert_new_id(settings: &Map<String, Value>, id: &str) -> Result<(), String> {
    if saved_instances(settings).contains_key(id) || registry_owned(settings, id) {
        return Err(ALREADY_CONFIGURED.to_owned());
    }
    Ok(())
}

/// A submitted definition as the saved driver configuration, with the schema
/// defaults applied and an explicit native-only command.
fn custom_config(definition: Option<&Value>) -> Result<Value, String> {
    let invalid = |field: &str| format!("Invalid custom ACP definition field '{field}'.");
    let definition = definition
        .and_then(Value::as_object)
        .ok_or_else(|| "Missing custom provider definition.".to_owned())?;
    let text = |value: &Value, limit: usize| {
        value
            .as_str()
            .filter(|text| !text.contains('\0') && text.encode_utf16().count() <= limit)
            .map(str::to_owned)
    };
    let texts = |value: &Value, count: usize, limit: usize| {
        value
            .as_array()
            .filter(|items| items.len() <= count)
            .is_some_and(|items| items.iter().all(|item| text(item, limit).is_some()))
    };
    let mut config = json!({ "cwd": "project", "authMode": "none" });
    for (field, value) in definition {
        let accepted = match field.as_str() {
            "binary" | "fixedCwd" => text(value, 4_096).is_some_and(|text| !text.is_empty()),
            "args" => texts(value, 128, 4_096),
            "cwd" => value == "project" || value == "fixed",
            "authMode" => value == "none" || value == "envVar",
            "authEnvVar" => value
                .as_str()
                .is_some_and(|name| validate_env_name(name).is_ok()),
            "capabilities" => value.as_object().is_some_and(|capabilities| {
                capabilities.iter().all(|(name, list)| match name.as_str() {
                    "models" => texts(list, 200, 256),
                    "modes" => texts(list, 50, 128),
                    _ => false,
                })
            }),
            _ => false,
        };
        if !accepted {
            return Err(invalid(field));
        }
        config[field.as_str()] = value.clone();
    }
    let binary = definition.get("binary").ok_or_else(|| invalid("binary"))?;
    if config["cwd"] == "fixed" {
        let fixed = config["fixedCwd"]
            .as_str()
            .ok_or_else(|| "Fixed cwd requires fixedCwd.".to_owned())?;
        if !Path::new(fixed).has_root() {
            return Err("fixedCwd must be an absolute native path on the server.".to_owned());
        }
    }
    if config["authMode"] == "envVar" && config.get("authEnvVar").is_none() {
        return Err("Environment authentication requires authEnvVar.".to_owned());
    }
    let mut native = json!({ "binary": binary });
    if let Some(args) = definition.get("args") {
        native["args"] = args.clone();
    }
    config["environmentCommands"] = json!({ "native": native });
    Ok(config)
}
