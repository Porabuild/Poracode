//! Provider inventory, profiles and installs.

use super::*;
use crate::agent_profiles::{self, ProfileDriver};
use crate::native_supervisor::detection::status_cache::{
    MIN_COMPAT_STATUS_CACHE_VERSION, STATUS_CACHE_VERSION, read_status_cache_at,
    status_cache_path_for,
};

const MAX_OBSERVATION_CACHE_BYTES: u64 = 8 * 1024 * 1024;
const PROFILE_MISSING: &str =
    "Profile not found. Run providers list; registry agents are not saved profiles.";

/// Settings fields keyed by agent kind that a removed profile leaves behind.
const KIND_KEYED_FIELDS: [&str; 4] = [
    "providerConfigs",
    "providerModelPreferences",
    "agentSettings",
    "lastPresentationModeByAgent",
];

/// What the saved status cache can say without starting discovery.
struct Observation {
    state: &'static str,
    version: Option<u64>,
    statuses: Vec<Value>,
}

impl HostAdminService {
    pub(super) fn handle_providers_list(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let wsl_distro = opt_str(command, "wslDistro");
        let response = self.refresh_statuses(wsl_distro)?;
        let providers: Vec<Value> = status_rows(&response)
            .filter(|status| match wsl_distro {
                Some(distro) => is_wsl_status(status, distro),
                None => status["envKind"] != "wsl",
            })
            .map(admin_provider_summary)
            .collect();
        let settings = self.read_settings_map()?;
        let profiles: Vec<Value> = saved_instances(&settings)
            .iter()
            .filter(|(_, instance)| driver_of(instance).is_some())
            .map(|(id, instance)| profile_row(id, instance))
            .collect();
        Ok(json!({ "providers": providers, "profiles": profiles }))
    }

    pub(super) fn handle_providers_inventory(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let wsl_distro = opt_str(command, "wslDistro");
        let refresh = command
            .get("refresh")
            .and_then(Value::as_bool)
            .ok_or_else(|| "Missing refresh flag.".to_owned())?;
        let cache = observe_status_cache(&self.config.base_dir);
        let (observation, statuses) = if refresh {
            if cache.state == "unavailable" {
                return Err(
                    "Saved provider cache could not be safely inspected. Check its file type, size and permissions with a compatible host before refresh; no discovery was started."
                        .to_owned(),
                );
            }
            if let Some(version) = cache
                .version
                .filter(|version| *version > u64::from(STATUS_CACHE_VERSION))
            {
                return Err(format!(
                    "Saved provider cache v{version} needs a compatible host. No refresh was started."
                ));
            }
            let response = self.refresh_statuses(wsl_distro)?;
            (
                json!({ "source": "refresh" }),
                status_rows(&response).cloned().collect(),
            )
        } else {
            (
                json!({ "source": "saved-cache", "state": cache.state, "version": cache.version }),
                cache.statuses,
            )
        };
        let native_env = if cfg!(windows) { "windows" } else { "posix" };
        let providers: Vec<Value> = statuses
            .iter()
            .filter(|status| match wsl_distro {
                Some(distro) => is_wsl_status(status, distro),
                None => status["envKind"].is_null() || status["envKind"] == native_env,
            })
            .map(admin_provider_summary)
            .collect();
        let settings = self.read_settings_map()?;
        let profiles: Vec<Value> = saved_instances(&settings)
            .iter()
            .map(|(id, instance)| profile_row(id, instance))
            .collect();
        let environment = match wsl_distro {
            Some(distro) => json!({ "kind": "wsl", "distro": distro }),
            None => json!({ "kind": "native" }),
        };
        Ok(json!({
            "formatVersion": HOST_ADMIN_INVENTORY_FORMAT_VERSION,
            "environment": environment,
            "observation": observation,
            "providers": providers,
            "configurationScope": "host",
            "profiles": profiles,
        }))
    }

    fn refresh_statuses(&self, wsl_distro: Option<&str>) -> Result<Value, String> {
        self.call_bridge(
            "refreshAgentStatuses",
            json!({ "wslDistros": wsl_distro.into_iter().collect::<Vec<_>>() }),
        )
    }

    pub(super) fn handle_providers_catalog(&self) -> Result<Value, String> {
        let catalog = self.call_bridge("listAcpRegistry", json!({}))?;
        let agents: Vec<Value> = catalog["agents"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|entry| {
                Some(json!({
                    "id": entry["id"].as_str()?,
                    "name": entry["name"].as_str()?,
                    "description": entry["description"].as_str().unwrap_or_default(),
                }))
            })
            .collect();
        Ok(json!({ "agents": agents }))
    }

    pub(super) fn handle_providers_drivers(&self) -> Result<Value, String> {
        let drivers: Vec<Value> = agent_profiles::PROFILE_DRIVERS
            .iter()
            .map(|profile| {
                json!({
                    "id": profile.driver,
                    "credentialEnvironmentName": profile.credential_env_var,
                })
            })
            .collect();
        Ok(json!({
            "formatVersion": HOST_ADMIN_INVENTORY_FORMAT_VERSION,
            "scope": "saved-profile-drivers",
            "drivers": drivers,
        }))
    }

    pub(super) fn handle_providers_check_add(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let profile = req_object(command, "profile")?;
        let names = req_env_names(command, "environmentNames")?;
        self.assert_can_persist_secrets()?;
        let driver = req_nonempty_str(profile, "driver", 64)?;
        // Empty values exercise the name rules and are never sealed or saved.
        let environment = names
            .into_iter()
            .map(|name| (name, json!({ "value": "" })))
            .collect();
        let settings = self.read_settings_map()?;
        let current = saved_instances(&settings);
        let (profile_id, next) = self.with_new_profile(&current, profile, &environment)?;
        agent_profiles::assert_dependencies(&current, &next)?;
        // Echo the requested spelling: older CLIs compare it.
        Ok(json!({ "checked": true, "profileId": profile_id, "driver": driver }))
    }

    pub(super) fn handle_providers_add(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let profile = req_object(command, "profile")?;
        let mut environment = Map::new();
        if let Some(submitted) = profile.get("environment").and_then(Value::as_object) {
            for (name, entry) in submitted {
                validate_env_name(name)?;
                let value = entry
                    .get("value")
                    .and_then(Value::as_str)
                    .ok_or_else(|| format!("Invalid environment value for '{name}'."))?;
                refuse_stored_ciphertext(value)?;
                environment.insert(name.clone(), json!({ "value": value, "sensitive": true }));
            }
        }
        if !environment.is_empty() {
            self.assert_can_persist_secrets()?;
        }
        let mut profile_id = String::new();
        self.edit_settings_field("agentInstances", is_active, |current| {
            let current = current.as_object().cloned().unwrap_or_default();
            let (id, next) = self.with_new_profile(&current, profile, &environment)?;
            agent_profiles::assert_dependencies(&current, &next)?;
            profile_id = id;
            Ok(Value::Object(next))
        })?;
        Ok(json!({ "profileId": profile_id, "saved": true }))
    }

    /// The instances with the requested profile added.
    fn with_new_profile(
        &self,
        current: &Map<String, Value>,
        profile: &Map<String, Value>,
        environment: &Map<String, Value>,
    ) -> Result<(String, Map<String, Value>), String> {
        let id = req_nonempty_str(profile, "id", 120)?;
        validate_agent_instance_id(id)?;
        let requested = req_nonempty_str(profile, "driver", 64)?;
        let config = profile.get("config").filter(|config| !config.is_null());
        let driver = agent_profiles::profile_driver(requested);
        if let Some(driver) = driver {
            driver.validate_config(config)?;
        }
        if current.contains_key(id) {
            return Err(format!("Agent profile already exists: {id}"));
        }
        let driver =
            driver.ok_or_else(|| format!("Driver does not support profiles: {requested}"))?;
        let display_name = profile
            .get("displayName")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .ok_or_else(|| "Agent profiles require a name.".to_owned())?;
        let mut instance = Map::new();
        instance.insert("id".to_owned(), json!(id));
        instance.insert("driver".to_owned(), json!(driver.driver));
        instance.insert("displayName".to_owned(), json!(display_name));
        if let Some(config) = config {
            instance.insert("config".to_owned(), config.clone());
        }
        let environment = self.save_profile_environment(driver, environment, None)?;
        if !environment.is_empty() {
            instance.insert("environment".to_owned(), Value::Object(environment));
        }
        let mut next = current.clone();
        next.insert(id.to_owned(), Value::Object(instance));
        Ok((id.to_owned(), next))
    }

    fn save_profile_environment(
        &self,
        driver: &ProfileDriver,
        submitted: &Map<String, Value>,
        stored: Option<&Map<String, Value>>,
    ) -> Result<Map<String, Value>, String> {
        agent_profiles::save_environment(driver, submitted, stored, |value| self.seal_secret(value))
            .map_err(agent_profiles::EnvironmentError::message)
    }

    pub(super) fn handle_providers_prepare_configuration(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let instance_id = req_nonempty_str(command, "instanceId", 120)?;
        let settings = self.read_settings_map()?;
        let instances = saved_instances(&settings);
        let (instance, driver) =
            profile_instance(&instances, instance_id).ok_or_else(|| PROFILE_MISSING.to_owned())?;
        let mut out = Map::new();
        out.insert("profileId".to_owned(), json!(instance_id));
        out.insert("driver".to_owned(), json!(driver.driver));
        if let Some(name) = instance["displayName"].as_str() {
            out.insert("displayName".to_owned(), json!(name));
        }
        out.insert(
            "profileRevision".to_owned(),
            json!(self.profile_revision(instance)?),
        );
        Ok(Value::Object(out))
    }

    pub(super) fn handle_providers_configure(
        &self,
        command: &Map<String, Value>,
        checked: bool,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let instance_id = req_nonempty_str(command, "instanceId", 120)?;
        let expected_revision = checked
            .then(|| req_sha256_hex(command, "expectedProfileRevision"))
            .transpose()?;
        let display_name = opt_str(command, "displayName").map(str::trim);
        let enabled = command.get("enabled").and_then(Value::as_bool);
        let config = command.get("config");
        let environment = match command.get("environment").and_then(Value::as_object) {
            Some(submitted) => {
                let mut environment = Map::new();
                for (name, value) in submitted {
                    validate_env_name(name)?;
                    let value = value.as_str().ok_or_else(|| {
                        format!("Environment value for '{name}' must be a string.")
                    })?;
                    refuse_stored_ciphertext(value)?;
                    environment.insert(name.clone(), json!({ "value": value, "sensitive": true }));
                }
                if !environment.is_empty() {
                    self.assert_can_persist_secrets()?;
                }
                Some(environment)
            }
            None => None,
        };

        self.edit_settings_field("agentInstances", is_active, |current| {
            let current = current.as_object().cloned().unwrap_or_default();
            let (before, driver) = profile_instance(&current, instance_id).ok_or_else(|| {
                "Profile does not exist. Use providers add for a new profile, or providers install for a registry provider."
                    .to_owned()
            })?;
            if let Some(expected) = &expected_revision
                && *expected != self.profile_revision(before)?
            {
                return Err(
                    "The selected profile changed during configuration. Nothing was saved; run providers configure again and review the profile."
                        .to_owned(),
                );
            }
            let mut next = before.as_object().cloned().unwrap_or_default();
            next.insert("driver".to_owned(), json!(driver.driver));
            if let Some(name) = display_name.filter(|name| !name.is_empty()) {
                next.insert("displayName".to_owned(), json!(name));
            }
            if let Some(enabled) = enabled {
                next.insert("enabled".to_owned(), json!(enabled));
            }
            if let Some(config) = config {
                driver.validate_config(Some(config))?;
                next.insert("config".to_owned(), config.clone());
            }
            if let Some(submitted) = &environment {
                let stored = before["environment"].as_object();
                let mut merged = agent_profiles::normalize_environment(
                    driver,
                    stored.cloned().unwrap_or_default(),
                );
                merged.extend(agent_profiles::normalize_environment(
                    driver,
                    submitted.clone(),
                ));
                set_environment(
                    &mut next,
                    self.save_profile_environment(driver, &merged, stored)?,
                );
            }
            let mut instances = current.clone();
            instances.insert(instance_id.to_owned(), Value::Object(next));
            agent_profiles::assert_dependencies(&current, &instances)?;
            Ok(Value::Object(instances))
        })?;
        Ok(json!({ "profileId": instance_id, "saved": true }))
    }

    pub(super) fn handle_providers_remove(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let instance_id = req_nonempty_str(command, "instanceId", 120)?;
        let authority = self.require_settings()?;
        let snapshot = authority.read_full().map_err(|err| err.to_string())?;
        let settings = snapshot.settings;
        let current = saved_instances(&settings);
        let (_, driver) =
            profile_instance(&current, instance_id).ok_or_else(|| PROFILE_MISSING.to_owned())?;
        let patch = remove_instance_settings(
            &settings,
            instance_id,
            driver.owned_kinds(instance_id).into_iter().collect(),
            driver.visibility_keys(instance_id).into_iter().collect(),
        );
        agent_profiles::assert_dependencies(&current, &saved_instances(&patch))?;
        is_active()?;
        self.patch_settings(patch, snapshot.sequence)?;
        Ok(json!({ "removed": instance_id }))
    }

    pub(super) fn handle_providers_unset_environment(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let instance_id = req_nonempty_str(command, "instanceId", 120)?;
        let names = req_env_names(command, "names")?;
        self.edit_settings_field("agentInstances", is_active, |current| {
            let current = current.as_object().cloned().unwrap_or_default();
            let (before, driver) = profile_instance(&current, instance_id)
                .ok_or_else(|| "Profile not found. Run providers list.".to_owned())?;
            let removed: HashSet<&str> = names
                .iter()
                .map(|name| driver.credential_name(name).unwrap_or(name))
                .collect();
            let stored = before["environment"].as_object();
            let mut kept =
                agent_profiles::normalize_environment(driver, stored.cloned().unwrap_or_default());
            kept.retain(|name, _| !removed.contains(name.as_str()));
            let mut next = before.as_object().cloned().unwrap_or_default();
            set_environment(
                &mut next,
                self.save_profile_environment(driver, &kept, stored)?,
            );
            let mut instances = current.clone();
            instances.insert(instance_id.to_owned(), Value::Object(next));
            agent_profiles::assert_dependencies(&current, &instances)?;
            Ok(Value::Object(instances))
        })?;
        Ok(json!({ "profileId": instance_id, "unset": names }))
    }

    pub(super) fn handle_providers_install(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let agent_id = req_nonempty_str(command, "agentId", 200)?;
        let target = match opt_str(command, "wslDistro") {
            Some(distro) => json!({ "kind": "wsl", "distro": distro }),
            None => json!({ "kind": "native" }),
        };
        self.call_bridge(
            "installAcpRegistryAgent",
            json!({ "agentId": agent_id, "target": target }),
        )?;
        Ok(json!({ "installed": agent_id }))
    }

    pub(super) fn profile_revision(&self, instance: &Value) -> Result<String, String> {
        let canonical = canonical_json(instance);
        let serialized = serde_json::to_string(&canonical).map_err(|err| err.to_string())?;
        let mut message = b"profile-v1\0".to_vec();
        message.extend_from_slice(serialized.as_bytes());
        Ok(hmac_sha256_hex(&self.hmac_secret, &message))
    }
}

/// The provider fields an admin reply carries. Absent stays absent: the
/// schemas refuse `null`.
pub(super) fn admin_provider_summary(status: &Value) -> Value {
    let mut out = Map::new();
    for key in [
        "kind",
        "label",
        "installed",
        "version",
        "envKind",
        "envDistro",
        "authState",
        "presentationAuthStates",
        "providerMetadata",
    ] {
        if let Some(value) = status.get(key).filter(|value| !value.is_null()) {
            out.insert(key.to_owned(), value.clone());
        }
    }
    let runtimes: Vec<&String> = status["runtimeVariants"]
        .as_object()
        .map(|variants| variants.keys().collect())
        .unwrap_or_default();
    out.insert("runtimes".to_owned(), json!(runtimes));
    Value::Object(out)
}

fn status_rows(response: &Value) -> impl Iterator<Item = &Value> {
    ["windows", "wsl"]
        .into_iter()
        .filter_map(|key| response[key].as_array())
        .flatten()
}

fn is_wsl_status(status: &Value, distro: &str) -> bool {
    status["envKind"] == "wsl" && status["envDistro"] == distro
}

fn observe_status_cache(base_dir: &Path) -> Observation {
    let empty = |state, version| Observation {
        state,
        version,
        statuses: Vec::new(),
    };
    let path = status_cache_path_for(base_dir);
    match fs::symlink_metadata(&path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return empty("missing", None);
        }
        Ok(metadata) if metadata.is_file() && metadata.len() <= MAX_OBSERVATION_CACHE_BYTES => {}
        _ => return empty("unavailable", None),
    }
    let Ok(bytes) = fs::read(&path) else {
        return empty("unavailable", None);
    };
    let Some(version) = serde_json::from_slice::<Value>(&bytes)
        .ok()
        .and_then(|raw| raw["version"].as_u64())
        .filter(|version| *version > 0)
    else {
        return empty("invalid", None);
    };
    let compatible = u64::from(MIN_COMPAT_STATUS_CACHE_VERSION)..=u64::from(STATUS_CACHE_VERSION);
    if !compatible.contains(&version) {
        return empty("incompatible", Some(version));
    }
    match read_status_cache_at(base_dir) {
        Some(cache) => Observation {
            state: "available",
            version: Some(version),
            statuses: cache.windows.into_iter().chain(cache.wsl).collect(),
        },
        None => empty("invalid", Some(version)),
    }
}

pub(super) fn saved_instances(settings: &Map<String, Value>) -> Map<String, Value> {
    settings
        .get("agentInstances")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

fn driver_of(instance: &Value) -> Option<&'static ProfileDriver> {
    instance["driver"]
        .as_str()
        .and_then(agent_profiles::profile_driver)
}

fn profile_instance<'a>(
    instances: &'a Map<String, Value>,
    id: &str,
) -> Option<(&'a Value, &'static ProfileDriver)> {
    let instance = instances.get(id)?;
    Some((instance, driver_of(instance)?))
}

fn profile_row(id: &str, instance: &Value) -> Value {
    let driver = driver_of(instance);
    let environment = instance["environment"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    let environment = match driver {
        Some(driver) => agent_profiles::normalize_environment(driver, environment),
        None => environment,
    };
    let driver_name = driver.map_or_else(
        || instance["driver"].as_str().unwrap_or_default(),
        |driver| driver.driver,
    );
    json!({
        "id": id,
        "driver": driver_name,
        "displayName": instance["displayName"].as_str().unwrap_or(id),
        "enabled": instance["enabled"] != false,
        // Names only: values never leave the settings store.
        "environmentNames": environment.keys().collect::<Vec<_>>(),
    })
}

fn set_environment(instance: &mut Map<String, Value>, environment: Map<String, Value>) {
    if environment.is_empty() {
        instance.remove("environment");
    } else {
        instance.insert("environment".to_owned(), Value::Object(environment));
    }
}

/// The changed settings fields after removing one profile, mirroring
/// `removeAgentInstanceSettings`.
pub(super) fn remove_instance_settings(
    settings: &Map<String, Value>,
    instance_id: &str,
    kinds: HashSet<String>,
    mut visibility: HashSet<String>,
) -> Map<String, Value> {
    let mut instances = saved_instances(settings);
    instances.remove(instance_id);
    // A survivor may spell the same "<kind>-<variant>" key: keep its choices.
    for (id, instance) in &instances {
        let survivor = match driver_of(instance) {
            Some(driver) => driver.visibility_keys(id),
            None => vec![format!(
                "{}:{id}",
                instance["driver"].as_str().unwrap_or_default()
            )],
        };
        for key in survivor {
            visibility.remove(&key);
        }
    }
    let is_removed = |value: &Value| value.as_str().is_some_and(|kind| kinds.contains(kind));
    let mut patch = Map::new();
    for (field, value) in settings {
        let mut next = value.clone();
        match field.as_str() {
            "hiddenModels" => retain_keys(&mut next, &visibility),
            "machineSettings" => {
                for entry in next.as_object_mut().into_iter().flat_map(Map::values_mut) {
                    if let Some(hidden) = entry.get_mut("hiddenModels") {
                        retain_keys(hidden, &visibility);
                    }
                }
            }
            "disabledAgents" | "providerOrder" => {
                if let Some(items) = next.as_array_mut() {
                    items.retain(|item| !is_removed(item));
                }
            }
            "favoriteModels" | "recentModels" => {
                if let Some(items) = next.as_array_mut() {
                    items.retain(|item| !is_removed(&item["agentKind"]));
                }
            }
            field if KIND_KEYED_FIELDS.contains(&field) => retain_keys(&mut next, &kinds),
            _ => continue,
        }
        if next != *value {
            patch.insert(field.clone(), next);
        }
    }
    patch.insert("agentInstances".to_owned(), Value::Object(instances));
    patch
}

fn retain_keys(value: &mut Value, removed: &HashSet<String>) {
    if let Some(map) = value.as_object_mut() {
        map.retain(|key, _| !removed.contains(key));
    }
}

fn refuse_stored_ciphertext(value: &str) -> Result<(), String> {
    if is_encrypted_secret(value) {
        return Err(
            "Enter plaintext environment values; stored ciphertext cannot be imported.".to_owned(),
        );
    }
    Ok(())
}

fn req_env_names(command: &Map<String, Value>, field: &str) -> Result<Vec<String>, String> {
    let names = command
        .get(field)
        .and_then(Value::as_array)
        .filter(|names| !names.is_empty() && names.len() <= 200)
        .ok_or_else(|| format!("{field} must have 1..=200 entries."))?;
    names
        .iter()
        .map(|name| {
            let name = name
                .as_str()
                .ok_or_else(|| "Invalid environment variable name.".to_owned())?;
            validate_env_name(name)?;
            Ok(name.to_owned())
        })
        .collect()
}

fn req_object<'a>(
    command: &'a Map<String, Value>,
    field: &str,
) -> Result<&'a Map<String, Value>, String> {
    command
        .get(field)
        .and_then(Value::as_object)
        .ok_or_else(|| format!("Missing {field} payload."))
}
