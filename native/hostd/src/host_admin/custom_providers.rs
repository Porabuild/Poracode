//! Custom native ACP agents.

use super::*;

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
        match action {
            "list" => {
                let settings = self.read_settings_map()?;
                let agents = settings
                    .get("customAcpAgents")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|item| summarize_custom_acp(&item))
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(json!({
                    "version": CUSTOM_ACP_AGENTS_VERSION,
                    "agents": agents,
                }))
            }
            "inspect" => {
                let id = req_nonempty_str(inner, "id", 128)?;
                validate_custom_acp_id(id)?;
                let settings = self.read_settings_map()?;
                let record = find_custom_acp(&settings, id)?;
                let rev = self.custom_provider_revision(&record)?;
                Ok(json!({
                    "version": CUSTOM_ACP_AGENTS_VERSION,
                    "agent": summarize_custom_acp(&record)?,
                    "revision": rev,
                }))
            }
            "check-add" => {
                let id = req_nonempty_str(inner, "id", 128)?;
                validate_custom_acp_id(id)?;
                let _ = req_nonempty_str(inner, "displayName", 120)?;
                let def = inner
                    .get("definition")
                    .ok_or_else(|| "Missing custom provider definition.".to_owned())?;
                validate_custom_acp_definition(def)?;
                let env_names = inner
                    .get("environmentNames")
                    .and_then(Value::as_array)
                    .ok_or_else(|| "Missing environmentNames.".to_owned())?;
                for name in env_names {
                    let s = name
                        .as_str()
                        .ok_or_else(|| "Invalid environment variable name.".to_owned())?;
                    validate_env_name(s)?;
                }
                if !env_names.is_empty() {
                    self.assert_can_persist_secrets()?;
                }
                let settings = self.read_settings_map()?;
                if find_custom_acp(&settings, id).is_ok() {
                    return Err(format!("Custom provider '{id}' already exists."));
                }
                Ok(json!({
                    "version": CUSTOM_ACP_AGENTS_VERSION,
                    "checked": true,
                    "id": id,
                }))
            }
            "add" => {
                let id = req_nonempty_str(inner, "id", 128)?;
                validate_custom_acp_id(id)?;
                let display_name = req_nonempty_str(inner, "displayName", 120)?;
                let def = inner
                    .get("definition")
                    .ok_or_else(|| "Missing custom provider definition.".to_owned())?;
                validate_custom_acp_definition(def)?;
                let env_map = inner.get("environment").and_then(Value::as_object);
                let sealed_env = if let Some(m) = env_map {
                    self.seal_custom_env(m)?
                } else {
                    Map::new()
                };
                let mut record = Map::new();
                record.insert("id".to_owned(), json!(id));
                record.insert("displayName".to_owned(), json!(display_name));
                record.insert("enabled".to_owned(), json!(true));
                record.insert("definition".to_owned(), def.clone());
                if !sealed_env.is_empty() {
                    record.insert("environment".to_owned(), Value::Object(sealed_env));
                }
                let summary = summarize_custom_acp(&Value::Object(record.clone()))?;
                self.edit_settings_field("customAcpAgents", is_active, |current| {
                    let mut list = current.as_array().cloned().unwrap_or_default();
                    if list
                        .iter()
                        .any(|item| item.get("id").and_then(Value::as_str) == Some(id))
                    {
                        return Err(format!("Custom provider '{id}' already exists."));
                    }
                    list.push(Value::Object(record.clone()));
                    Ok(Value::Array(list))
                })?;
                Ok(json!({
                    "version": CUSTOM_ACP_AGENTS_VERSION,
                    "agent": summary,
                }))
            }
            "configure" => {
                let id = req_nonempty_str(inner, "id", 128)?;
                validate_custom_acp_id(id)?;
                let expected_rev = req_sha256_hex(inner, "expectedRevision")?;
                let display_name = inner
                    .get("displayName")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                let enabled = inner.get("enabled").and_then(Value::as_bool);
                let def = inner.get("definition").cloned();
                if let Some(d) = &def {
                    validate_custom_acp_definition(d)?;
                }
                let sealed_env = match inner.get("environment").and_then(Value::as_object) {
                    Some(m) => Some(self.seal_custom_env(m)?),
                    None => None,
                };
                let mut resulting = Value::Null;
                self.edit_settings_field("customAcpAgents", is_active, |current| {
                    let mut list = current.as_array().cloned().unwrap_or_default();
                    let pos = list
                        .iter()
                        .position(|item| item.get("id").and_then(Value::as_str) == Some(id))
                        .ok_or_else(|| format!("Custom provider '{id}' was not found."))?;
                    let actual_rev = self.custom_provider_revision(&list[pos])?;
                    if actual_rev != expected_rev {
                        return Err(
                            "Custom provider configuration changed since inspection. Retry."
                                .to_owned(),
                        );
                    }
                    let mut obj = list[pos]
                        .as_object()
                        .cloned()
                        .ok_or_else(|| "Corrupted custom provider entry.".to_owned())?;
                    if let Some(dn) = &display_name {
                        obj.insert("displayName".to_owned(), json!(dn));
                    }
                    if let Some(en) = enabled {
                        obj.insert("enabled".to_owned(), json!(en));
                    }
                    if let Some(d) = &def {
                        obj.insert("definition".to_owned(), d.clone());
                    }
                    if let Some(env_map) = &sealed_env {
                        let mut existing_env = obj
                            .get("environment")
                            .and_then(Value::as_object)
                            .cloned()
                            .unwrap_or_default();
                        for (k, v) in env_map {
                            existing_env.insert(k.clone(), v.clone());
                        }
                        if existing_env.is_empty() {
                            obj.remove("environment");
                        } else {
                            obj.insert("environment".to_owned(), Value::Object(existing_env));
                        }
                    }
                    resulting = Value::Object(obj.clone());
                    list[pos] = Value::Object(obj);
                    Ok(Value::Array(list))
                })?;
                Ok(json!({
                    "version": CUSTOM_ACP_AGENTS_VERSION,
                    "agent": summarize_custom_acp(&resulting)?,
                }))
            }
            "remove" => {
                let id = req_nonempty_str(inner, "id", 128)?;
                validate_custom_acp_id(id)?;
                let expected_rev = req_sha256_hex(inner, "expectedRevision")?;
                self.edit_settings_field("customAcpAgents", is_active, |current| {
                    let mut list = current.as_array().cloned().unwrap_or_default();
                    let pos = list
                        .iter()
                        .position(|item| item.get("id").and_then(Value::as_str) == Some(id))
                        .ok_or_else(|| format!("Custom provider '{id}' was not found."))?;
                    let actual_rev = self.custom_provider_revision(&list[pos])?;
                    if actual_rev != expected_rev {
                        return Err(
                            "Custom provider configuration changed since inspection. Retry."
                                .to_owned(),
                        );
                    }
                    list.remove(pos);
                    Ok(Value::Array(list))
                })?;
                Ok(json!({
                    "version": CUSTOM_ACP_AGENTS_VERSION,
                    "removed": id,
                }))
            }
            other => Err(format!("Unsupported custom-providers action '{other}'.")),
        }
    }

    pub(super) fn seal_custom_env(
        &self,
        env_map: &Map<String, Value>,
    ) -> Result<Map<String, Value>, String> {
        if env_map.len() > 200 {
            return Err("Too many custom provider environment variables.".to_owned());
        }
        if !env_map.is_empty() {
            self.assert_can_persist_secrets()?;
        }
        let mut out = Map::new();
        for (name, val) in env_map {
            validate_env_name(name)?;
            let plain = val
                .as_str()
                .ok_or_else(|| format!("Environment value for '{name}' must be a string."))?;
            if plain.len() > 16_384 {
                return Err(format!("Environment value for '{name}' is too long."));
            }
            if is_encrypted_secret(plain) {
                return Err(
                    "Enter plaintext environment values; stored ciphertext cannot be imported."
                        .to_owned(),
                );
            }
            out.insert(name.clone(), json!(self.seal_secret(plain)?));
        }
        Ok(out)
    }

    pub(super) fn custom_provider_revision(&self, record: &Value) -> Result<String, String> {
        let canonical = canonical_json(record);
        let serialized = serde_json::to_string(&canonical).map_err(|err| err.to_string())?;
        Ok(hmac_sha256_hex(&self.hmac_secret, serialized.as_bytes()))
    }
}

pub(super) fn find_custom_acp(settings: &Map<String, Value>, id: &str) -> Result<Value, String> {
    settings
        .get("customAcpAgents")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter()
                .find(|item| item.get("id").and_then(Value::as_str) == Some(id))
                .cloned()
        })
        .ok_or_else(|| format!("Custom provider '{id}' was not found."))
}

pub(super) fn summarize_custom_acp(record: &Value) -> Result<Value, String> {
    let obj = record
        .as_object()
        .ok_or_else(|| "Corrupted custom provider record.".to_owned())?;
    let id = req_nonempty_str(obj, "id", 128)?;
    let display_name = obj.get("displayName").and_then(Value::as_str).unwrap_or(id);
    let enabled = obj.get("enabled").and_then(Value::as_bool).unwrap_or(true);
    let env_names: Vec<String> = obj
        .get("environment")
        .and_then(Value::as_object)
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();
    let def = obj.get("definition").cloned().unwrap_or_else(|| json!({}));
    Ok(json!({
        "id": id,
        "displayName": display_name,
        "enabled": enabled,
        "definition": def,
        "environmentNames": env_names,
    }))
}

pub(super) fn validate_custom_acp_id(id: &str) -> Result<(), String> {
    validate_agent_instance_id(id)?;
    if id.len() > 128 - 4 {
        return Err("Custom provider ID exceeds maximum length.".to_owned());
    }
    Ok(())
}

pub(super) fn validate_custom_acp_definition(def: &Value) -> Result<(), String> {
    let obj = def
        .as_object()
        .ok_or_else(|| "Custom ACP definition must be an object.".to_owned())?;
    let binary = req_nonempty_str(obj, "binary", 4096)?;
    if binary.contains('\0') {
        return Err("NUL is not supported in binary path.".to_owned());
    }
    if let Some(args) = obj.get("args").and_then(Value::as_array) {
        if args.len() > 128 {
            return Err("Too many custom ACP arguments.".to_owned());
        }
        for arg in args {
            let s = arg
                .as_str()
                .ok_or_else(|| "Custom ACP args must be strings.".to_owned())?;
            if s.len() > 4096 || s.contains('\0') {
                return Err("Invalid custom ACP argument.".to_owned());
            }
        }
    }
    let cwd = obj.get("cwd").and_then(Value::as_str).unwrap_or("project");
    if cwd != "project" && cwd != "fixed" {
        return Err("Custom ACP cwd must be 'project' or 'fixed'.".to_owned());
    }
    if cwd == "fixed" && opt_str(obj, "fixedCwd").is_none() {
        return Err("Fixed cwd requires fixedCwd.".to_owned());
    }
    let auth_mode = obj
        .get("authMode")
        .and_then(Value::as_str)
        .unwrap_or("none");
    if auth_mode != "none" && auth_mode != "envVar" {
        return Err("Custom ACP authMode must be 'none' or 'envVar'.".to_owned());
    }
    if auth_mode == "envVar" {
        let env_var = opt_str(obj, "authEnvVar")
            .ok_or_else(|| "Environment authentication requires authEnvVar.".to_owned())?;
        validate_env_name(env_var)?;
    }
    Ok(())
}
