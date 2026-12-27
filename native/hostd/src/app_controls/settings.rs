//! Settings access for agents, and redaction of stored secrets.

use super::*;

/// Top-level keys of the shared settings. `settings.test.ts` keeps the list
/// equal to the schema.
static SHARED_SETTINGS_KEYS: std::sync::LazyLock<std::collections::HashSet<String>> =
    std::sync::LazyLock::new(|| {
        serde_json::from_str(include_str!("../shared_settings_keys.json")).unwrap_or_default()
    });

/// Top-level shared-settings keys that agents are forbidden from modifying
/// through `update_settings` (mirrors `PROTECTED_SETTINGS_KEYS` in
/// `src/host/app-controls/mcp/tools/settings.ts`).
pub const PROTECTED_SETTINGS_KEYS: &[&str] = &[
    "agentInstances",
    "computerUseLockedUse",
    "computerUseLockedUseDimDisplay",
    "acpRegistryInstalledAgents",
    "acpRegistryAutoInstallOptOuts",
    "agentHookSupport",
    "crossagentSelectionUsage",
    "crossagentRoutingOverrides",
    "mcpServers",
    "installedPlugins",
    "disabledBuiltInMcpServers",
    "disabledBuiltInMcpTools",
    "privacy",
    "bloodHelpersBackend",
    "bloodFrontend",
    "remoteAccessEnabled",
    "remoteAccessLanAllowed",
    "remoteAccessLanEnabled",
];

/// Errors returned by [`SettingsAuthority`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SettingsAuthorityError {
    /// A protected key (such as `privacy`) was rejected.
    ProtectedKey(String),
    /// A secret or model-training opt-in key was rejected.
    ForbiddenKey(String),
    /// Patch shape or value was invalid.
    Invalid(String),
    /// CAS `expectedVersion` did not match current `settingsVersion`.
    Conflict { current_version: i64 },
    /// Underlying database failure.
    Database(String),
}

impl std::fmt::Display for SettingsAuthorityError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ProtectedKey(key) => {
                if key == "privacy" {
                    write!(
                        f,
                        "These settings are managed elsewhere and cannot be changed with this tool: privacy."
                    )
                } else {
                    let hint = match key.as_str() {
                        "mcpServers" => {
                            " Manage MCP servers with add_mcp_server, update_mcp_server, and remove_mcp_server."
                        }
                        "installedPlugins" => {
                            " Manage plugins with configure_plugin and the catalog tools."
                        }
                        _ => "",
                    };
                    write!(
                        f,
                        "These settings are managed elsewhere and cannot be changed with this tool: {key}.{hint}"
                    )
                }
            }
            Self::ForbiddenKey(key) => write!(
                f,
                "These sensitive or user-consent settings cannot be changed with this tool: {key}."
            ),
            Self::Invalid(msg) => write!(f, "{msg}"),
            Self::Conflict { current_version } => write!(
                f,
                "Settings version conflict; current version is {current_version}."
            ),
            Self::Database(msg) => write!(f, "{msg}"),
        }
    }
}

/// Authoritative owner settings gateway for `app-controls` and host services.
///
/// `allow_privacy_write` defaults to `false`, guaranteeing that agent/MCP
/// mutations can never modify `privacy` telemetry consent.
pub struct SettingsAuthority {
    pub(super) authority: Arc<crate::settings_authority::SettingsAuthority>,
    pub(super) events: Arc<EventBus>,
    pub allow_privacy_write: bool,
}

impl SettingsAuthority {
    /// Construct a settings authority for agent/MCP callers (`allow_privacy_write = false`).
    pub fn new(
        authority: Arc<crate::settings_authority::SettingsAuthority>,
        events: Arc<EventBus>,
    ) -> Self {
        Self {
            authority,
            events,
            allow_privacy_write: false,
        }
    }

    /// Construct a settings authority with an explicit `allow_privacy_write` flag.
    pub fn with_privacy_write(mut self, allow: bool) -> Self {
        self.allow_privacy_write = allow;
        self
    }

    pub(super) fn data_root(&self) -> &std::path::Path {
        self.authority.root()
    }

    /// Read shared settings with secret-bearing transport headers/env and
    /// `agentInstances` environment values redacted.
    pub fn read_redacted(&self) -> Result<Value, SettingsAuthorityError> {
        let snapshot = self
            .authority
            .read_full()
            .map_err(|error| SettingsAuthorityError::Database(error.to_string()))?;
        Ok(redact_shared_settings(&Value::Object(snapshot.settings)))
    }

    /// One stored field, unredacted, for a tool that redacts its own reply.
    pub(super) fn read_field(&self, field: &str) -> Result<Value, String> {
        let mut snapshot = self.authority.read_full().map_err(|e| e.to_string())?;
        Ok(snapshot.settings.remove(field).unwrap_or(Value::Null))
    }

    /// Replaces one field with `edit`'s result, only while the document is still
    /// the one it read. For fields `update_settings` refuses, which have their
    /// own tools.
    pub(super) fn edit_field(
        &self,
        field: &str,
        edit: impl FnOnce(Value) -> Result<Value, String>,
    ) -> Result<(), String> {
        let mut snapshot = self.authority.read_full().map_err(|e| e.to_string())?;
        let next = edit(snapshot.settings.remove(field).unwrap_or(Value::Null))?;
        let mut patch = Map::new();
        patch.insert(field.to_owned(), next);
        self.authority
            .patch(
                patch,
                Some(snapshot.sequence),
                crate::settings_authority::SettingsWriteOptions {
                    allow_privacy_write: false,
                    allow_owner_managed_write: true,
                },
            )
            .map_err(|error| format!("Settings were not saved: {error}"))?
            .publish_to(&self.events);
        Ok(())
    }

    /// Apply a deep-merged patch to `shared-settings` enforcing write protection.
    ///
    /// When `self.allow_privacy_write` is `false` (the mandatory posture for
    /// MCP / agent calls), any attempt to touch `privacy` returns
    /// [`SettingsAuthorityError::ProtectedKey`].
    pub fn update_settings(
        &self,
        patch: &Value,
        expected_version: Option<i64>,
    ) -> Result<(Value, i64), SettingsAuthorityError> {
        let Some(patch_map) = patch.as_object() else {
            return Err(SettingsAuthorityError::Invalid(
                "Settings patch must be a JSON object.".to_owned(),
            ));
        };

        // Check protected keys (normalize case/separators so `Privacy` cannot bypass).
        for key in patch_map.keys() {
            let normalized = normalize_setting_key(key);
            if normalized == "privacy" {
                if !self.allow_privacy_write {
                    return Err(SettingsAuthorityError::ProtectedKey("privacy".to_owned()));
                }
                continue;
            }
            if PROTECTED_SETTINGS_KEYS.contains(&key.as_str())
                || PROTECTED_SETTINGS_KEYS
                    .iter()
                    .any(|protected| normalize_setting_key(protected) == normalized)
            {
                return Err(SettingsAuthorityError::ProtectedKey(key.clone()));
            }
        }
        if !self.allow_privacy_write && contains_privacy_key(patch) {
            return Err(SettingsAuthorityError::ProtectedKey("privacy".to_owned()));
        }

        // Check secret-bearing keys (unless privacy write is allowed, still block secrets).
        if let Some(secret_key) = find_forbidden_non_privacy_key(patch) {
            return Err(SettingsAuthorityError::ForbiddenKey(secret_key));
        }

        // Reject attempts to change `allowModelTraining` opt-in in agentSettings / machineSettings.
        if contains_model_training_change(patch_map) {
            return Err(SettingsAuthorityError::ForbiddenKey(
                "allowModelTraining".to_owned(),
            ));
        }

        // A misspelled key would be stored, reported as applied and never read.
        let mut unknown: Vec<&str> = patch_map
            .keys()
            .map(String::as_str)
            .filter(|key| *key != "privacy" && !SHARED_SETTINGS_KEYS.contains(*key))
            .collect();
        if !unknown.is_empty() {
            unknown.sort_unstable();
            return Err(SettingsAuthorityError::Invalid(format!(
                "Unknown settings: {}. Nothing was changed; get_settings shows the existing ones.",
                unknown.join(", ")
            )));
        }

        // An order set here is the user's choice. Unmarked, clients would read a
        // retired default as untouched and replace it with the current one.
        let mut patch_map = patch_map.clone();
        if patch_map.contains_key("threadDocksOrder") {
            patch_map
                .entry("threadDocksOrderCustomized")
                .or_insert(Value::Bool(true));
        }
        let patch = &Value::Object(patch_map.clone());

        use crate::settings_authority::{CompatSettingsWriteError, write_compat_settings_patch};
        let mut retries = 3;
        loop {
            let snapshot = self
                .authority
                .read_full()
                .map_err(|error| SettingsAuthorityError::Database(error.to_string()))?;
            let current_version = i64::try_from(snapshot.sequence).unwrap_or(i64::MAX);
            if expected_version.is_some_and(|expected| expected != current_version) {
                return Err(SettingsAuthorityError::Conflict { current_version });
            }
            if patch_map.is_empty() {
                return Ok((json!({}), current_version));
            }
            let current = Value::Object(snapshot.settings);
            let mut merged = deep_merge_patch(&current, patch);
            validate_agent_settings_change(&current, &merged)?;
            if let Some(fields) = merged.as_object_mut() {
                fields.retain(|key, _| patch_map.contains_key(key));
            }
            let result = write_compat_settings_patch(
                Some(&self.authority),
                None,
                &self.events,
                &merged,
                Some(current_version),
                self.allow_privacy_write,
                false,
            );
            if let Err(CompatSettingsWriteError::Conflict {
                current_version: latest,
            }) = &result
                && expected_version.is_none()
                && *latest != current_version
                && retries > 0
            {
                retries -= 1;
                continue;
            }
            return result.map_err(|error| match error {
                CompatSettingsWriteError::Conflict { current_version } => {
                    SettingsAuthorityError::Conflict { current_version }
                }
                CompatSettingsWriteError::Invalid(message) => {
                    SettingsAuthorityError::Invalid(message)
                }
                CompatSettingsWriteError::ForbiddenSettingKey(key) => {
                    SettingsAuthorityError::ForbiddenKey(key)
                }
                CompatSettingsWriteError::Forbidden { field, .. } => {
                    SettingsAuthorityError::ProtectedKey(field)
                }
                CompatSettingsWriteError::Failure { message, .. } => {
                    SettingsAuthorityError::Database(message.to_owned())
                }
            });
        }
    }
}

pub(super) fn normalize_setting_key(key: &str) -> String {
    key.chars()
        .filter(|ch| *ch != '-' && *ch != '_')
        .flat_map(char::to_lowercase)
        .collect()
}

pub(super) fn contains_privacy_key(value: &Value) -> bool {
    match value {
        Value::Object(map) => map.iter().any(|(key, nested)| {
            normalize_setting_key(key) == "privacy" || contains_privacy_key(nested)
        }),
        Value::Array(items) => items.iter().any(contains_privacy_key),
        _ => false,
    }
}

/// Find any forbidden secret key, skipping `privacy` (which is checked via
/// `allow_privacy_write`).
pub(super) fn find_forbidden_non_privacy_key(value: &Value) -> Option<String> {
    match value {
        Value::Object(map) => {
            for (key, nested) in map {
                let normalized = normalize_setting_key(key);
                if normalized == "privacy" {
                    continue;
                }
                if find_forbidden_setting_key(&json!({ key: Value::Null })).is_some() {
                    return Some(key.clone());
                }
                if let Some(found) = find_forbidden_non_privacy_key(nested) {
                    return Some(found);
                }
            }
            None
        }
        Value::Array(items) => items.iter().find_map(find_forbidden_non_privacy_key),
        _ => None,
    }
}

pub(super) fn contains_model_training_change(patch_map: &Map<String, Value>) -> bool {
    if let Some(agent_settings) = patch_map.get("agentSettings").and_then(Value::as_object)
        && agent_settings.values().any(|v| {
            v.as_object()
                .is_some_and(|m| m.contains_key("allowModelTraining"))
        })
    {
        return true;
    }
    if let Some(machines) = patch_map.get("machineSettings").and_then(Value::as_object) {
        for machine in machines.values() {
            if let Some(obj) = machine.as_object()
                && obj.get("agentSettings").is_some_and(|v| {
                    v.is_null()
                        || v.as_object().is_some_and(|m| {
                            m.values().any(|entry| {
                                entry
                                    .as_object()
                                    .is_some_and(|e| e.contains_key("allowModelTraining"))
                            })
                        })
                })
            {
                return true;
            }
        }
    }
    false
}

pub(super) fn validate_agent_settings_change(
    current: &Value,
    merged: &Value,
) -> Result<(), SettingsAuthorityError> {
    fn compare(
        before: Option<&Value>,
        after: Option<&Value>,
    ) -> Result<(), SettingsAuthorityError> {
        let before = before.and_then(Value::as_object);
        let after = after.and_then(Value::as_object);
        let kinds: HashSet<&String> = before
            .into_iter()
            .flat_map(|map| map.keys())
            .chain(after.into_iter().flat_map(|map| map.keys()))
            .collect();
        for kind in kinds {
            let old = before.and_then(|map| map.get(kind));
            let new = after.and_then(|map| map.get(kind));
            for key in ["allowModelTraining", "sdkApiKey"] {
                if key == "sdkApiKey" && kind != "grok" && kind != "cursor" {
                    continue;
                }
                if old.and_then(|value| value.get(key)) != new.and_then(|value| value.get(key)) {
                    return Err(SettingsAuthorityError::ForbiddenKey(key.to_owned()));
                }
            }
        }
        Ok(())
    }

    compare(current.get("agentSettings"), merged.get("agentSettings"))?;
    let before = current.get("machineSettings").and_then(Value::as_object);
    let after = merged.get("machineSettings").and_then(Value::as_object);
    let machines: HashSet<&String> = before
        .into_iter()
        .flat_map(|map| map.keys())
        .chain(after.into_iter().flat_map(|map| map.keys()))
        .collect();
    for machine in machines {
        compare(
            before
                .and_then(|map| map.get(machine))
                .and_then(|value| value.get("agentSettings")),
            after
                .and_then(|map| map.get(machine))
                .and_then(|value| value.get("agentSettings")),
        )?;
    }
    Ok(())
}

pub(super) fn deep_merge_patch(base: &Value, patch: &Value) -> Value {
    match (base, patch) {
        (Value::Object(base_map), Value::Object(patch_map)) => {
            let mut out = base_map.clone();
            for (k, v) in patch_map {
                if matches!(k.as_str(), "__proto__" | "prototype" | "constructor") {
                    continue;
                }
                let merged_val = match out.get(k) {
                    Some(existing) if existing.is_object() && v.is_object() => {
                        deep_merge_patch(existing, v)
                    }
                    _ => v.clone(),
                };
                out.insert(k.clone(), merged_val);
            }
            Value::Object(out)
        }
        _ => patch.clone(),
    }
}

/// Redact secrets inside shared settings before returning to MCP/remote callers.
pub fn redact_shared_settings(settings: &Value) -> Value {
    let Some(obj) = settings.as_object() else {
        return settings.clone();
    };
    let mut out = obj.clone();
    if let Some(agent_settings) = out.get_mut("agentSettings") {
        redact_agent_settings(agent_settings);
    }
    if let Some(machines) = out
        .get_mut("machineSettings")
        .and_then(Value::as_object_mut)
    {
        for machine in machines.values_mut() {
            if let Some(agent_settings) = machine.get_mut("agentSettings") {
                redact_agent_settings(agent_settings);
            }
        }
    }
    if let Some(instances) = out.get("agentInstances").and_then(Value::as_object) {
        let mut redacted_instances = Map::new();
        for (id, inst) in instances {
            let mut inst_val = inst.clone();
            if let Some(inst_obj) = inst_val.as_object_mut()
                && let Some(env) = inst_obj.get("environment").and_then(Value::as_object)
            {
                let mut redacted_env = Map::new();
                for (var_name, var_val) in env {
                    let sensitive = var_val
                        .get("sensitive")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    redacted_env.insert(var_name.clone(), json!({ "sensitive": sensitive }));
                }
                inst_obj.insert("environment".to_owned(), Value::Object(redacted_env));
            }
            redacted_instances.insert(id.clone(), inst_val);
        }
        out.insert(
            "agentInstances".to_owned(),
            Value::Object(redacted_instances),
        );
    }
    if let Some(servers) = out.get("mcpServers").and_then(Value::as_array) {
        let redacted_servers: Vec<Value> = servers.iter().map(redact_mcp_server).collect();
        out.insert("mcpServers".to_owned(), Value::Array(redacted_servers));
    }
    Value::Object(out)
}

pub(super) fn redact_agent_settings(settings: &mut Value) {
    let Some(agents) = settings.as_object_mut() else {
        return;
    };
    for (kind, key) in crate::settings_authority::withheld_agent_settings() {
        if let Some(value) = agents.get_mut(kind).and_then(|values| values.get_mut(key)) {
            *value = Value::String(REDACTED_VALUE.to_owned());
        }
    }
}

/// Whether an MCP transport JSON value still contains the redaction marker.
pub fn contains_mcp_redaction(transport: &Value) -> bool {
    transport.to_string().contains(REDACTED_VALUE)
}

/// Mask transport secret values inside an MCP server definition.
pub fn redact_mcp_server(server: &Value) -> Value {
    let mut cloned = server.clone();
    let Some(transport) = cloned.get_mut("transport").and_then(Value::as_object_mut) else {
        return cloned;
    };
    let is_stdio = transport.get("type").and_then(Value::as_str) == Some("stdio");
    if is_stdio {
        if let Some(args) = transport.get_mut("args").and_then(Value::as_array_mut) {
            for arg in args.iter_mut() {
                if let Some(raw) = arg.as_str() {
                    *arg = Value::String(redact_secret_arg(raw));
                }
            }
        }
        if let Some(env) = transport.get_mut("env").and_then(Value::as_object_mut) {
            for val in env.values_mut() {
                *val = Value::String(REDACTED_VALUE.to_owned());
            }
        }
    } else {
        if let Some(url) = transport.get("url").and_then(Value::as_str) {
            transport.insert("url".to_owned(), Value::String(redact_url_query(url)));
        }
        if let Some(headers) = transport.get_mut("headers").and_then(Value::as_object_mut) {
            for val in headers.values_mut() {
                *val = Value::String(REDACTED_VALUE.to_owned());
            }
        }
    }
    cloned
}

/// Restore any redaction-marked values in an incoming transport from the stored one
/// when both transports share compatible (`stdio` vs URL) shape.
pub fn restore_redacted_mcp_transport(next: &Value, existing: &Value) -> Value {
    let Some(next_obj) = next.as_object() else {
        return next.clone();
    };
    let Some(existing_obj) = existing.as_object() else {
        return next.clone();
    };
    let next_type = next_obj.get("type").and_then(Value::as_str).unwrap_or("");
    let existing_type = existing_obj
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("");
    let mut out = next_obj.clone();
    if next_type == "stdio" {
        if existing_type != "stdio" {
            return Value::Object(out);
        }
        let existing_args: Vec<&str> = existing_obj
            .get("args")
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        if let Some(args) = out.get_mut("args").and_then(Value::as_array_mut) {
            for arg in args.iter_mut() {
                if let Some(raw) = arg.as_str() {
                    *arg = Value::String(restore_redacted_arg(raw, &existing_args));
                }
            }
        }
        if let Some(env_map) = out.get_mut("env").and_then(Value::as_object_mut) {
            let existing_env = existing_obj.get("env").and_then(Value::as_object);
            restore_redacted_string_map(env_map, existing_env);
        }
        return Value::Object(out);
    }
    if existing_type == "stdio" {
        return Value::Object(out);
    }
    if let (Some(next_url), Some(existing_url)) = (
        out.get("url").and_then(Value::as_str),
        existing_obj.get("url").and_then(Value::as_str),
    ) {
        out.insert(
            "url".to_owned(),
            Value::String(restore_redacted_url(next_url, existing_url)),
        );
    }
    if let Some(headers_map) = out.get_mut("headers").and_then(Value::as_object_mut) {
        let existing_headers = existing_obj.get("headers").and_then(Value::as_object);
        restore_redacted_string_map(headers_map, existing_headers);
    }
    Value::Object(out)
}

pub(super) fn redact_secret_arg(arg: &str) -> String {
    if let Some((flag, val)) = arg.split_once('=')
        && !val.is_empty()
        && let Some(rest) = flag.strip_prefix("--").or_else(|| flag.strip_prefix('-'))
        && !rest.starts_with('-')
    {
        let lower = rest.to_ascii_lowercase();
        if ["key", "token", "secret", "password", "auth", "credential"]
            .iter()
            .any(|needle| lower.contains(needle))
        {
            return format!("{flag}={REDACTED_VALUE}");
        }
    }
    arg.to_owned()
}

pub(super) fn redact_url_query(raw: &str) -> String {
    let Ok(mut parsed) = url::Url::parse(raw) else {
        return REDACTED_VALUE.to_owned();
    };
    let _ = parsed.set_username("");
    let _ = parsed.set_password(None);
    parsed.set_fragment(None);
    let keys: Vec<String> = parsed.query_pairs().map(|(k, _)| k.into_owned()).collect();
    if !keys.is_empty() {
        let mut qp = parsed.query_pairs_mut();
        qp.clear();
        for key in &keys {
            qp.append_pair(key, REDACTED_VALUE);
        }
    }
    parsed
        .to_string()
        .replace("%C2%ABredacted%C2%BB", REDACTED_VALUE)
}

pub(super) fn restore_redacted_string_map(
    target: &mut Map<String, Value>,
    existing: Option<&Map<String, Value>>,
) {
    let Some(existing_map) = existing else {
        return;
    };
    for (k, v) in target.iter_mut() {
        if v.as_str() == Some(REDACTED_VALUE)
            && let Some(orig) = existing_map.get(k).and_then(Value::as_str)
        {
            *v = Value::String(orig.to_owned());
        }
    }
}

pub(super) fn restore_redacted_arg(arg: &str, existing_args: &[&str]) -> String {
    let marker = format!("={REDACTED_VALUE}");
    let Some(prefix_without_eq) = arg.strip_suffix(&marker) else {
        return arg.to_owned();
    };
    let prefix = format!("{prefix_without_eq}=");
    existing_args
        .iter()
        .find(|candidate| candidate.starts_with(&prefix))
        .map_or_else(|| arg.to_owned(), |found| (*found).to_owned())
}

pub(super) fn restore_redacted_url(next: &str, existing: &str) -> String {
    let Some((next_base, next_query)) = next.split_once('?') else {
        return next.to_owned();
    };
    let mut existing_query: HashMap<&str, &str> = HashMap::new();
    if let Some((_, ex_q_with_frag)) = existing.split_once('?') {
        let ex_q = ex_q_with_frag.split('#').next().unwrap_or(ex_q_with_frag);
        for pair in ex_q.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                existing_query.entry(k).or_insert(v);
            }
        }
    }
    let restored: Vec<String> = next_query
        .split('&')
        .map(|pair| {
            if let Some((k, v)) = pair.split_once('=')
                && v == REDACTED_VALUE
                && let Some(orig) = existing_query.get(k)
            {
                return format!("{k}={orig}");
            }
            pair.to_owned()
        })
        .collect();
    format!("{next_base}?{}", restored.join("&"))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used)]

    use serde_json::json;

    #[test]
    fn agents_cannot_opt_in_to_a_different_runtime() {
        let (_dir, mcp) = crate::app_controls::tests::test_mcp();
        let before = mcp.settings.read_redacted().expect("settings");
        for patch in [
            json!({"bloodHelpersBackend":"blood"}),
            json!({"bloodFrontend":true}),
            json!({"Blood_Helpers_Backend":"blood"}),
        ] {
            let error = mcp
                .settings
                .update_settings(&patch, None)
                .expect_err("protected runtime preference");
            assert!(matches!(
                error,
                super::SettingsAuthorityError::ProtectedKey(_)
            ));
        }
        assert_eq!(mcp.settings.read_redacted().expect("settings"), before);
    }

    #[test]
    fn unknown_settings_are_refused_and_nothing_is_saved() {
        let (_dir, mcp) = crate::app_controls::tests::test_mcp();
        let before = mcp.settings.read_redacted().expect("settings");
        let error = mcp
            .settings
            .update_settings(&json!({ "themeMode": "dark", "themMode": "light" }), None)
            .expect_err("unknown key");
        assert!(error.to_string().contains("themMode"), "{error}");
        assert_eq!(mcp.settings.read_redacted().expect("settings"), before);
        mcp.settings
            .update_settings(&json!({ "themeMode": "dark" }), None)
            .expect("known key");
    }
}
