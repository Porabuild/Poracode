//! Provider inventory, profiles and installs.

use super::*;

impl HostAdminService {
    pub(super) fn handle_providers_list(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let wsl_distro = opt_str(command, "wslDistro");
        let settings = self.read_settings_map()?;
        let profiles = collect_profile_summaries(&settings);

        let providers = if self.native_supervisor.is_some() || self.supervisor_bridge.is_some() {
            let resp = self.call_bridge(
                "refreshAgentStatuses",
                json!({
                    "wslDistros": wsl_distro.map(|d| vec![d]).unwrap_or_default(),
                }),
            )?;
            collect_admin_providers_from_status(&resp, wsl_distro)
        } else {
            // Read cached statuses when supervisor runtime is absent
            read_cached_provider_summaries(&self.config.base_dir, wsl_distro)
        };

        Ok(json!({
            "providers": providers,
            "profiles": profiles,
        }))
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
        let settings = self.read_settings_map()?;
        let profiles = collect_profile_summaries(&settings);

        let cache_path = self
            .config
            .base_dir
            .join("cache")
            .join("agent-status-cache.json");
        let (providers, cached, refreshed_at, observed_at) = if refresh {
            let now_ms = current_unix_ms() as u64;
            if self.native_supervisor.is_some() || self.supervisor_bridge.is_some() {
                let resp = self.call_bridge(
                    "refreshAgentStatuses",
                    json!({
                        "wslDistros": wsl_distro.map(|d| vec![d]).unwrap_or_default(),
                    }),
                )?;
                (
                    collect_admin_providers_from_status(&resp, wsl_distro),
                    false,
                    Some(now_ms),
                    Some(now_ms),
                )
            } else {
                (
                    read_cached_provider_summaries(&self.config.base_dir, wsl_distro),
                    false,
                    Some(now_ms),
                    None,
                )
            }
        } else if let Some((list, saved_at)) = read_agent_status_cache(&cache_path, wsl_distro) {
            (list, true, None, saved_at)
        } else {
            (Vec::new(), false, None, None)
        };

        let mut out = Map::new();
        out.insert(
            "formatVersion".to_owned(),
            json!(HOST_ADMIN_INVENTORY_FORMAT_VERSION),
        );
        out.insert("scope".to_owned(), json!("provider-inventory"));
        out.insert("providers".to_owned(), json!(providers));
        out.insert("profiles".to_owned(), json!(profiles));
        out.insert("cached".to_owned(), json!(cached));
        if let Some(ts) = observed_at {
            out.insert("observedAt".to_owned(), json!(ts));
        }
        if let Some(ts) = refreshed_at {
            out.insert("refreshedAt".to_owned(), json!(ts));
        }
        Ok(Value::Object(out))
    }

    pub(super) fn handle_providers_catalog(&self) -> Result<Value, String> {
        let catalog = self.call_bridge("listAcpRegistry", json!({}))?;
        let agents = catalog
            .get("agents")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|entry| {
                let obj = entry.as_object()?;
                Some(json!({
                    "id": obj.get("id")?.clone(),
                    "name": obj.get("name")?.clone(),
                    "description": obj.get("description").cloned().unwrap_or_else(|| json!("")),
                }))
            })
            .collect::<Vec<_>>();
        Ok(json!({ "agents": agents }))
    }

    pub(super) fn handle_providers_drivers(&self) -> Result<Value, String> {
        let drivers: Vec<Value> = AGENT_PROFILE_DRIVERS
            .iter()
            .map(|(id, env_name)| {
                json!({
                    "id": id,
                    "credentialEnvironmentName": env_name,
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
        let profile = command
            .get("profile")
            .and_then(Value::as_object)
            .ok_or_else(|| "Missing profile payload.".to_owned())?;
        let env_names = command
            .get("environmentNames")
            .and_then(Value::as_array)
            .ok_or_else(|| "Missing environmentNames.".to_owned())?;
        if env_names.is_empty() || env_names.len() > 200 {
            return Err("environmentNames must have 1..=200 entries.".to_owned());
        }
        let mut seen = HashSet::new();
        for name in env_names {
            let s = name
                .as_str()
                .ok_or_else(|| "Invalid environment variable name.".to_owned())?;
            validate_env_name(s)?;
            if !seen.insert(s.to_owned()) {
                return Err("Use unique supported environment names.".to_owned());
            }
        }
        self.assert_can_persist_secrets()?;
        let driver = req_nonempty_str(profile, "driver", 64)?;
        let profile_id = req_nonempty_str(profile, "id", 128)?;
        validate_agent_instance_id(profile_id)?;
        validate_profile_driver(driver)?;
        validate_profile_config(driver, profile.get("config"))?;

        let settings = self.read_settings_map()?;
        if settings
            .get("agentInstances")
            .and_then(Value::as_object)
            .is_some_and(|map| map.contains_key(profile_id))
        {
            return Err(format!("Profile '{profile_id}' already exists."));
        }
        Ok(json!({
            "checked": true,
            "profileId": profile_id,
            "driver": driver,
        }))
    }

    pub(super) fn handle_providers_add(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let profile = command
            .get("profile")
            .and_then(Value::as_object)
            .ok_or_else(|| "Missing profile payload.".to_owned())?;
        let profile_id = req_nonempty_str(profile, "id", 128)?;
        validate_agent_instance_id(profile_id)?;
        let driver = req_nonempty_str(profile, "driver", 64)?;
        validate_profile_driver(driver)?;
        let display_name = profile
            .get("displayName")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| profile_id.to_owned());
        validate_profile_config(driver, profile.get("config"))?;

        let raw_env = profile.get("environment").and_then(Value::as_object);
        let mut sealed_env = Map::new();
        if let Some(env_map) = raw_env {
            if !env_map.is_empty() {
                self.assert_can_persist_secrets()?;
            }
            for (name, val) in env_map {
                validate_env_name(name)?;
                let plain = if let Some(s) = val.as_str() {
                    s
                } else if let Some(obj) = val.as_object() {
                    obj.get("value")
                        .and_then(Value::as_str)
                        .ok_or_else(|| format!("Invalid environment value for '{name}'."))?
                } else {
                    return Err(format!("Invalid environment value for '{name}'."));
                };
                if is_encrypted_secret(plain) {
                    return Err(
                        "Enter plaintext environment values; stored ciphertext cannot be imported."
                            .to_owned(),
                    );
                }
                let sealed = self.seal_secret(plain)?;
                sealed_env.insert(name.clone(), json!({ "value": sealed, "sensitive": true }));
            }
        }

        let mut instance = Map::new();
        instance.insert("id".to_owned(), json!(profile_id));
        instance.insert("driver".to_owned(), json!(driver));
        instance.insert("displayName".to_owned(), json!(display_name));
        instance.insert(
            "enabled".to_owned(),
            json!(
                profile
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(true)
            ),
        );
        if let Some(cfg) = profile.get("config") {
            instance.insert("config".to_owned(), cfg.clone());
        }
        if !sealed_env.is_empty() {
            instance.insert("environment".to_owned(), Value::Object(sealed_env));
        }

        self.edit_settings_field("agentInstances", is_active, |current| {
            let mut map = current.as_object().cloned().unwrap_or_default();
            if map.contains_key(profile_id) {
                return Err(format!("Profile '{profile_id}' already exists."));
            }
            map.insert(profile_id.to_owned(), Value::Object(instance.clone()));
            Ok(Value::Object(map))
        })?;

        Ok(json!({
            "added": profile_id,
            "driver": driver,
        }))
    }

    pub(super) fn handle_providers_prepare_configuration(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let instance_id = req_nonempty_str(command, "instanceId", 128)?;
        validate_agent_instance_id(instance_id)?;
        let settings = self.read_settings_map()?;
        let instance = settings
            .get("agentInstances")
            .and_then(Value::as_object)
            .and_then(|map| map.get(instance_id))
            .ok_or_else(|| {
                "Profile not found. Run providers list; registry agents are not saved profiles."
                    .to_owned()
            })?;
        let driver = instance
            .get("driver")
            .and_then(Value::as_str)
            .ok_or_else(|| "Profile missing driver.".to_owned())?;
        validate_profile_driver(driver)?;
        let rev = self.profile_revision(instance)?;
        let mut out = Map::new();
        out.insert("profileId".to_owned(), json!(instance_id));
        out.insert("driver".to_owned(), json!(driver));
        if let Some(dn) = instance.get("displayName").and_then(Value::as_str) {
            out.insert("displayName".to_owned(), json!(dn));
        }
        out.insert("profileRevision".to_owned(), json!(rev));
        Ok(Value::Object(out))
    }

    pub(super) fn handle_providers_configure(
        &self,
        command: &Map<String, Value>,
        checked: bool,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let instance_id = req_nonempty_str(command, "instanceId", 128)?;
        validate_agent_instance_id(instance_id)?;
        let expected_rev = if checked {
            Some(req_sha256_hex(command, "expectedProfileRevision")?)
        } else {
            None
        };
        let display_name = command
            .get("displayName")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let enabled = command.get("enabled").and_then(Value::as_bool);
        let config_update = command.get("config").cloned();
        let env_update = command.get("environment").and_then(Value::as_object);

        let mut sealed_updates = Map::new();
        if let Some(env_map) = env_update {
            if !env_map.is_empty() {
                self.assert_can_persist_secrets()?;
            }
            for (name, val) in env_map {
                validate_env_name(name)?;
                let plain = val
                    .as_str()
                    .ok_or_else(|| format!("Environment value for '{name}' must be a string."))?;
                if is_encrypted_secret(plain) {
                    return Err(
                        "Enter plaintext environment values; stored ciphertext cannot be imported."
                            .to_owned(),
                    );
                }
                let sealed = self.seal_secret(plain)?;
                sealed_updates.insert(name.clone(), json!({ "value": sealed, "sensitive": true }));
            }
        }

        let mut updated_driver = String::new();
        self.edit_settings_field("agentInstances", is_active, |current| {
            let mut map = current.as_object().cloned().unwrap_or_default();
            let existing = map
                .get(instance_id)
                .and_then(Value::as_object)
                .cloned()
                .ok_or_else(|| {
                    "Profile not found. Run providers list; registry agents are not saved profiles."
                        .to_owned()
                })?;
            let driver = existing
                .get("driver")
                .and_then(Value::as_str)
                .ok_or_else(|| "Profile missing driver.".to_owned())?
                .to_owned();
            validate_profile_driver(&driver)?;
            if let Some(expected) = &expected_rev {
                let actual = self.profile_revision(&Value::Object(existing.clone()))?;
                if actual != *expected {
                    return Err(
                        "Profile configuration changed since preparation. Retry providers configure."
                            .to_owned(),
                    );
                }
            }
            let mut next = existing;
            if let Some(dn) = &display_name {
                next.insert("displayName".to_owned(), json!(dn));
            }
            if let Some(en) = enabled {
                next.insert("enabled".to_owned(), json!(en));
            }
            if let Some(cfg) = &config_update {
                validate_profile_config(&driver, Some(cfg))?;
                next.insert("config".to_owned(), cfg.clone());
            }
            if !sealed_updates.is_empty() {
                let mut env_obj = next
                    .get("environment")
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                for (k, v) in &sealed_updates {
                    env_obj.insert(k.clone(), v.clone());
                }
                next.insert("environment".to_owned(), Value::Object(env_obj));
            }
            updated_driver = driver;
            map.insert(instance_id.to_owned(), Value::Object(next));
            Ok(Value::Object(map))
        })?;

        Ok(json!({
            "configured": instance_id,
            "driver": updated_driver,
        }))
    }

    pub(super) fn handle_providers_remove(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let instance_id = req_nonempty_str(command, "instanceId", 128)?;
        validate_agent_instance_id(instance_id)?;
        let mut removed_driver = String::new();
        self.edit_settings_field("agentInstances", is_active, |current| {
            let mut map = current.as_object().cloned().unwrap_or_default();
            let existing = map
                .remove(instance_id)
                .ok_or_else(|| "Profile not found. Run providers list.".to_owned())?;
            let driver = existing
                .get("driver")
                .and_then(Value::as_str)
                .ok_or_else(|| "Profile missing driver.".to_owned())?;
            validate_profile_driver(driver)?;
            removed_driver = driver.to_owned();
            Ok(Value::Object(map))
        })?;
        Ok(json!({
            "removed": instance_id,
            "driver": removed_driver,
        }))
    }

    pub(super) fn handle_providers_unset_environment(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let instance_id = req_nonempty_str(command, "instanceId", 128)?;
        validate_agent_instance_id(instance_id)?;
        let names = command
            .get("names")
            .and_then(Value::as_array)
            .ok_or_else(|| "Missing environment names.".to_owned())?;
        if names.is_empty() || names.len() > 200 {
            return Err("names must have 1..=200 entries.".to_owned());
        }
        let mut name_list = Vec::with_capacity(names.len());
        for n in names {
            let s = n
                .as_str()
                .ok_or_else(|| "Environment name must be a string.".to_owned())?;
            validate_env_name(s)?;
            name_list.push(s.to_owned());
        }

        let mut unset_names = Vec::new();
        self.edit_settings_field("agentInstances", is_active, |current| {
            let mut map = current.as_object().cloned().unwrap_or_default();
            let mut existing = map
                .get(instance_id)
                .and_then(Value::as_object)
                .cloned()
                .ok_or_else(|| "Profile not found. Run providers list.".to_owned())?;
            let mut env_obj = existing
                .get("environment")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            for name in &name_list {
                if env_obj.remove(name).is_some() {
                    unset_names.push(name.clone());
                }
            }
            if env_obj.is_empty() {
                existing.remove("environment");
            } else {
                existing.insert("environment".to_owned(), Value::Object(env_obj));
            }
            map.insert(instance_id.to_owned(), Value::Object(existing));
            Ok(Value::Object(map))
        })?;

        Ok(json!({
            "instanceId": instance_id,
            "unset": unset_names,
        }))
    }

    pub(super) fn handle_providers_install(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let agent_id = req_nonempty_str(command, "agentId", 200)?;
        let wsl_distro = opt_str(command, "wslDistro");
        let target = if let Some(distro) = wsl_distro {
            json!({ "kind": "wsl", "distro": distro })
        } else {
            json!({ "kind": "native" })
        };
        let _ = self.call_bridge(
            "installAcpRegistryAgent",
            json!({
                "agentId": agent_id,
                "target": target,
            }),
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

pub(super) fn collect_profile_summaries(settings: &Map<String, Value>) -> Vec<Value> {
    settings
        .get("agentInstances")
        .and_then(Value::as_object)
        .map(|instances| {
            instances
                .values()
                .filter_map(|inst| {
                    let obj = inst.as_object()?;
                    let driver = obj.get("driver")?.as_str()?;
                    if !AGENT_PROFILE_DRIVERS.iter().any(|(d, _)| *d == driver) {
                        return None;
                    }
                    let id = obj.get("id")?.as_str()?;
                    let display_name = obj.get("displayName").and_then(Value::as_str).unwrap_or(id);
                    let enabled = obj.get("enabled").and_then(Value::as_bool) != Some(false);
                    let env_names = obj
                        .get("environment")
                        .and_then(Value::as_object)
                        .map(|m| m.keys().cloned().collect::<Vec<_>>())
                        .unwrap_or_default();
                    Some(json!({
                        "id": id,
                        "driver": driver,
                        "displayName": display_name,
                        "enabled": enabled,
                        "environmentNames": env_names,
                    }))
                })
                .collect()
        })
        .unwrap_or_default()
}

pub(super) fn admin_provider_summary(status: &Value) -> Value {
    json!({
        "agentKind": status.get("agentKind").cloned().unwrap_or_else(|| json!("unknown")),
        "installed": status.get("installed").and_then(Value::as_bool).unwrap_or(false),
        "authenticated": status.get("authenticated").and_then(Value::as_bool).unwrap_or(false),
        "ready": status.get("ready").and_then(Value::as_bool).unwrap_or(false),
        "authStatus": status.get("authStatus").cloned().unwrap_or_else(|| json!("unknown")),
        "authMethods": status.get("authMethods").cloned().unwrap_or_else(|| json!([])),
        "version": status.get("version").cloned().unwrap_or(Value::Null),
    })
}

pub(super) fn collect_admin_providers_from_status(
    resp: &Value,
    wsl_distro: Option<&str>,
) -> Vec<Value> {
    let mut list = Vec::new();
    for key in ["windows", "wsl"] {
        if let Some(arr) = resp.get(key).and_then(Value::as_array) {
            for item in arr {
                let matches_target = match wsl_distro {
                    Some(d) => {
                        item.get("envKind").and_then(Value::as_str) == Some("wsl")
                            && item.get("envDistro").and_then(Value::as_str) == Some(d)
                    }
                    None => item.get("envKind").and_then(Value::as_str) != Some("wsl"),
                };
                if matches_target {
                    list.push(admin_provider_summary(item));
                }
            }
        }
    }
    list
}

pub(super) fn read_agent_status_cache(
    cache_path: &Path,
    wsl_distro: Option<&str>,
) -> Option<(Vec<Value>, Option<u64>)> {
    let raw = fs::read_to_string(cache_path).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let version = parsed.get("version").and_then(Value::as_u64)?;
    if !(MINIMUM_COMPATIBLE_STATUS_CACHE_VERSION..=STATUS_CACHE_VERSION).contains(&version) {
        return None;
    }
    let saved_at = parsed.get("savedAt").and_then(Value::as_u64);
    let providers = collect_admin_providers_from_status(&parsed, wsl_distro);
    Some((providers, saved_at))
}

pub(super) fn read_cached_provider_summaries(
    base_dir: &Path,
    wsl_distro: Option<&str>,
) -> Vec<Value> {
    let cache_path = base_dir.join("cache").join("agent-status-cache.json");
    read_agent_status_cache(&cache_path, wsl_distro)
        .map(|(list, _)| list)
        .unwrap_or_default()
}

pub(super) fn validate_profile_driver(driver: &str) -> Result<(), String> {
    if !AGENT_PROFILE_DRIVERS.iter().any(|(d, _)| *d == driver) {
        return Err(format!("Unsupported profile driver '{driver}'."));
    }
    Ok(())
}

pub(super) fn validate_profile_config(driver: &str, config: Option<&Value>) -> Result<(), String> {
    let Some(cfg) = config else {
        return Ok(());
    };
    let obj = cfg
        .as_object()
        .ok_or_else(|| "Profile config must be an object.".to_owned())?;
    match driver {
        "devin" => {
            if let Some(ep) = obj.get("endpoint").and_then(Value::as_str)
                && !ep.starts_with("https://")
                && !ep.starts_with("http://localhost")
                && !ep.starts_with("http://127.0.0.1")
            {
                return Err("Devin endpoint must be HTTPS or loopback.".to_owned());
            }
        }
        "opencode" => {
            if let Some(url) = obj.get("baseUrl").and_then(Value::as_str)
                && !url.starts_with("https://")
                && !url.starts_with("http://")
            {
                return Err("OpenCode baseUrl must be an HTTP or HTTPS URL.".to_owned());
            }
        }
        _ => {}
    }
    Ok(())
}
