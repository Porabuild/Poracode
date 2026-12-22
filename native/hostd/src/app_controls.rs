//! Native Streamable HTTP `/mcp` ingress and `app-controls` tool router.
//!
//! Replaces the Node `AppControlsMcpIngress` + `StreamableHttpMcpIngress`
//! runtime for `hostd`, providing:
//! - [`SettingsAuthority`]: owner settings read/redaction and guarded patch
//!   updates with `allow_privacy_write = false` so agents can never grant or
//!   revoke `privacy` telemetry consent (or touch secrets / supervisor-managed
//!   keys).
//! - [`AppControlsMcpServer`]: Streamable HTTP `/mcp` JSON-RPC 2.0 handler
//!   (`initialize`, `ping`, `tools/list`, `tools/call`, batches,
//!   `Mcp-Session-Id`) dispatching against [`EmbeddedDb`], [`SettingsAuthority`],
//!   [`EventBus`], and [`SupervisorBridgeClient`].

use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use poracode_supervisor::acp_client::{HttpHeader, McpServer};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::db::{EmbeddedDb, ProjectNotesSave, find_forbidden_setting_key};
use crate::events::EventBus;
use crate::supervisor_bridge::SupervisorBridgeClient;

/// MCP Streamable HTTP protocol version supported by this ingress.
pub const MCP_PROTOCOL_VERSION: &str = "2025-03-26";
/// Redacted sentinel matching `REDACTED_SECRET_VALUE` in `src/shared/secretFormat.ts`.
pub const REDACTED_VALUE: &str = "«redacted»";
/// Maximum `/mcp` request body size (1 MiB).
const MAX_MCP_BODY_BYTES: usize = 1024 * 1024;
/// Maximum `/mcp` request head size (32 KiB).
const MAX_MCP_HEAD_BYTES: usize = 32 * 1024;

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
                    write!(
                        f,
                        "These settings are managed elsewhere and cannot be changed with this tool: {key}."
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
    authority: Arc<crate::settings_authority::SettingsAuthority>,
    events: Arc<EventBus>,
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

    /// Read shared settings with secret-bearing transport headers/env and
    /// `agentInstances` environment values redacted.
    pub fn read_redacted(&self) -> Result<Value, SettingsAuthorityError> {
        let snapshot = self
            .authority
            .read_full()
            .map_err(|error| SettingsAuthorityError::Database(error.to_string()))?;
        Ok(redact_shared_settings(&Value::Object(snapshot.settings)))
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

fn normalize_setting_key(key: &str) -> String {
    key.chars()
        .filter(|ch| *ch != '-' && *ch != '_')
        .flat_map(char::to_lowercase)
        .collect()
}

fn contains_privacy_key(value: &Value) -> bool {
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
fn find_forbidden_non_privacy_key(value: &Value) -> Option<String> {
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

fn contains_model_training_change(patch_map: &Map<String, Value>) -> bool {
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

fn validate_agent_settings_change(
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

fn deep_merge_patch(base: &Value, patch: &Value) -> Value {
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

fn redact_agent_settings(settings: &mut Value) {
    let Some(agents) = settings.as_object_mut() else {
        return;
    };
    for (kind, settings) in agents {
        if (kind == "grok" || kind == "cursor")
            && let Some(settings) = settings.as_object_mut()
            && let Some(key) = settings.get_mut("sdkApiKey")
        {
            *key = Value::String(REDACTED_VALUE.to_owned());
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

fn redact_secret_arg(arg: &str) -> String {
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

fn redact_url_query(raw: &str) -> String {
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

fn restore_redacted_string_map(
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

fn restore_redacted_arg(arg: &str, existing_args: &[&str]) -> String {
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

fn restore_redacted_url(next: &str, existing: &str) -> String {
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

/// Identity decoded from the `/mcp` request URL query string (`?thread=&title=`).
#[derive(Clone, Debug, Default)]
pub struct McpThreadIdentity {
    pub thread_id: Option<String>,
    pub title: Option<String>,
    pub disabled_tools: Vec<String>,
}

struct AppControlsScope {
    identity: Mutex<McpThreadIdentity>,
    revoked: Mutex<Arc<AtomicBool>>,
    role: ScopeRole,
    grant_id: String,
    can_spawn: bool,
    runs: Option<Weak<crate::native_supervisor::subagent_runs::SubagentRuns>>,
}

impl AppControlsScope {
    fn revocation(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.revoked.lock().unwrap_or_else(|p| p.into_inner()))
    }

    fn mark_revoked(&self) -> Arc<AtomicBool> {
        let current = self.revoked.lock().unwrap_or_else(|p| p.into_inner());
        let revoked = Arc::clone(&current);
        revoked.store(true, Ordering::SeqCst);
        revoked
    }

    fn revoke(&self) {
        let revoked = self.mark_revoked();
        if let Some(runs) = self.runs.as_ref().and_then(Weak::upgrade) {
            runs.cancel_grant(&revoked);
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ScopeRole {
    AppControls,
    Crossagents,
}

#[derive(Default)]
struct AppControlsScopes {
    sequence: Option<u64>,
    disabled_tools: Vec<String>,
    crossagent_disabled_tools: Vec<String>,
    crossagent_disabled: bool,
    scopes: HashMap<[u8; 32], Arc<AppControlsScope>>,
}

/// A session-scoped capability. Dropping it invalidates its bearer token.
pub struct AppControlsSessionAccess {
    server: McpServer,
    key: [u8; 32],
    scope: Arc<AppControlsScope>,
    scopes: Arc<Mutex<AppControlsScopes>>,
}

pub struct CrossagentSessionAccess(AppControlsSessionAccess);

impl CrossagentSessionAccess {
    pub fn revocation(&self) -> Arc<AtomicBool> {
        self.0.scope.revocation()
    }

    pub fn interrupt_children(&self) {
        let revoked = {
            let mut current = self
                .0
                .scope
                .revoked
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if current.load(Ordering::SeqCst) {
                return;
            }
            current.store(true, Ordering::SeqCst);
            std::mem::replace(&mut *current, Arc::new(AtomicBool::new(false)))
        };
        if let Some(runs) = self.0.scope.runs.as_ref().and_then(Weak::upgrade) {
            runs.cancel_grant(&revoked);
        }
    }

    pub fn grant_id(&self) -> String {
        self.0.scope.grant_id.clone()
    }

    pub fn server(&self) -> McpServer {
        self.0.server()
    }

    pub fn restrict(&self, disabled_tools: &[String]) {
        self.0.restrict(disabled_tools);
    }

    pub fn is_revoked(&self) -> bool {
        self.0.is_revoked()
    }
}

impl AppControlsSessionAccess {
    pub fn server(&self) -> McpServer {
        self.server.clone()
    }

    pub fn restrict(&self, disabled_tools: &[String]) {
        let mut identity = self
            .scope
            .identity
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        for tool in disabled_tools {
            if !identity.disabled_tools.contains(tool) {
                identity.disabled_tools.push(tool.clone());
            }
        }
    }

    pub fn is_revoked(&self) -> bool {
        self.scope.revocation().load(Ordering::SeqCst)
    }
}

impl Drop for AppControlsSessionAccess {
    fn drop(&mut self) {
        self.scope.revoke();
        self.scopes
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .scopes
            .remove(&self.key);
    }
}

fn apply_app_controls_policy(scopes: &Mutex<AppControlsScopes>, sequence: u64, settings: &Value) {
    let mut scopes = scopes.lock().unwrap_or_else(|p| p.into_inner());
    if scopes.sequence.is_some_and(|prior| prior >= sequence) {
        return;
    }
    scopes.sequence = Some(sequence);
    scopes.disabled_tools = settings["disabledBuiltInMcpTools"]["app-controls"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    scopes.crossagent_disabled_tools = settings["disabledBuiltInMcpTools"]["crossagents"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    scopes.crossagent_disabled = settings["disabledBuiltInMcpServers"]["crossagents"] == true;
    let mut revoke = Vec::new();
    for scope in scopes.scopes.values() {
        if scope.role == ScopeRole::Crossagents && scopes.crossagent_disabled {
            scope.mark_revoked();
            revoke.push(Arc::clone(scope));
        }
        let mut identity = scope.identity.lock().unwrap_or_else(|p| p.into_inner());
        let disabled = match scope.role {
            ScopeRole::AppControls => &scopes.disabled_tools,
            ScopeRole::Crossagents => &scopes.crossagent_disabled_tools,
        };
        for tool in disabled {
            if !identity.disabled_tools.contains(tool) {
                identity.disabled_tools.push(tool.clone());
            }
        }
    }
    drop(scopes);
    for scope in revoke {
        scope.revoke();
    }
}

impl McpThreadIdentity {
    /// Parse identity fields from a raw URL query string.
    pub fn from_query(raw_query: &str) -> Self {
        let mut identity = Self::default();
        for (key, value) in form_urlencoded::parse(raw_query.as_bytes()) {
            match key.as_ref() {
                "thread" | "threadId" if !value.is_empty() => {
                    identity.thread_id = Some(value.into_owned());
                }
                "title" if !value.is_empty() => {
                    identity.title = Some(value.into_owned());
                }
                "disable" if !value.is_empty() => {
                    identity.disabled_tools.push(value.into_owned());
                }
                "disabledTools" if !value.is_empty() => {
                    for part in value.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                        identity.disabled_tools.push(part.to_owned());
                    }
                }
                _ => {}
            }
        }
        identity
    }
}

/// Tool metadata returned by `tools/list` and `poracode_discover`.
#[derive(Clone, Debug)]
pub struct ToolSpec {
    pub name: &'static str,
    pub domain: &'static str,
    pub description: &'static str,
    pub read_only: bool,
    pub direct: bool,
    pub input_schema: Value,
}

/// HTTP response produced by [`AppControlsMcpServer::handle_http_request`].
#[derive(Clone, Debug)]
pub struct McpHttpResponse {
    pub status: u16,
    pub content_type: &'static str,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl McpHttpResponse {
    fn json(status: u16, value: Value, extra_headers: Vec<(String, String)>) -> Self {
        Self {
            status,
            content_type: "application/json",
            headers: extra_headers,
            body: value.to_string().into_bytes(),
        }
    }

    fn empty(status: u16, extra_headers: Vec<(String, String)>) -> Self {
        Self {
            status,
            content_type: "application/json",
            headers: extra_headers,
            body: Vec::new(),
        }
    }
}

/// Native Streamable HTTP `/mcp` server & `app-controls` tool router.
pub struct AppControlsMcpServer {
    token: String,
    app_version: String,
    db: Arc<EmbeddedDb>,
    events: Arc<EventBus>,
    settings: SettingsAuthority,
    native_supervisor: Option<Weak<crate::native_supervisor::NativeSupervisor>>,
    supervisor_bridge: Option<Arc<SupervisorBridgeClient>>,
    tools: Vec<ToolSpec>,
    tools_by_name: HashMap<&'static str, usize>,
    stop: Arc<AtomicBool>,
    listener_addr: Mutex<Option<SocketAddr>>,
    accept_thread: Mutex<Option<(Arc<crate::shutdown::ListenerStop>, JoinHandle<()>)>>,
    incoming: Mutex<crate::shutdown::IncomingSockets>,
    scopes: Arc<Mutex<AppControlsScopes>>,
    session_start: Mutex<()>,
}

impl AppControlsMcpServer {
    /// Construct a new `app-controls` MCP router with `allow_privacy_write = false`.
    pub fn new(
        token: String,
        app_version: String,
        db: Arc<EmbeddedDb>,
        events: Arc<EventBus>,
        authority: Arc<crate::settings_authority::SettingsAuthority>,
        supervisor_bridge: Option<Arc<SupervisorBridgeClient>>,
    ) -> Self {
        let scopes = Arc::new(Mutex::new(AppControlsScopes::default()));
        let weak_scopes = Arc::downgrade(&scopes);
        authority.add_commit_listener(Arc::new(move |commit| {
            if let Some(scopes) = weak_scopes.upgrade() {
                apply_app_controls_policy(&scopes, commit.sequence, &commit.settings);
            }
        }));
        if let Ok(snapshot) = authority.read_full() {
            apply_app_controls_policy(
                &scopes,
                snapshot.sequence,
                &Value::Object(snapshot.settings),
            );
        }
        let settings = SettingsAuthority::new(authority, Arc::clone(&events));
        let tools = build_tool_catalog();
        let mut tools_by_name = HashMap::with_capacity(tools.len());
        for (idx, spec) in tools.iter().enumerate() {
            tools_by_name.insert(spec.name, idx);
        }
        Self {
            token,
            app_version,
            db,
            events,
            settings,
            native_supervisor: None,
            supervisor_bridge,
            tools,
            tools_by_name,
            stop: Arc::new(AtomicBool::new(false)),
            listener_addr: Mutex::new(None),
            accept_thread: Mutex::new(None),
            incoming: Mutex::new(crate::shutdown::IncomingSockets::default()),
            scopes,
            session_start: Mutex::new(()),
        }
    }

    /// Attach the embedded native Rust supervisor (Phase 6a).
    pub fn with_native_supervisor(
        mut self,
        native: Arc<crate::native_supervisor::NativeSupervisor>,
    ) -> Self {
        self.native_supervisor = Some(Arc::downgrade(&native));
        self
    }

    /// Configured bearer token for this ingress instance.
    pub fn token(&self) -> &str {
        &self.token
    }

    /// Bound address if started as an independent HTTP listener.
    pub fn listen_addr(&self) -> Option<SocketAddr> {
        *self.listener_addr.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Acquire a loopback-only capability bound to one thread and its tool restrictions.
    pub fn session_access(
        self: &Arc<Self>,
        thread_id: &str,
        title: Option<&str>,
        disabled_tools: &[String],
    ) -> Result<AppControlsSessionAccess, String> {
        self.scoped_access(
            thread_id,
            title,
            disabled_tools,
            ScopeRole::AppControls,
            false,
        )
    }

    pub fn crossagent_session_access(
        self: &Arc<Self>,
        thread_id: &str,
        disabled_tools: &[String],
        can_spawn: bool,
    ) -> Result<CrossagentSessionAccess, String> {
        if self
            .native_supervisor
            .as_ref()
            .and_then(Weak::upgrade)
            .is_none()
        {
            return Err("Crossagent session access is unavailable.".into());
        }
        self.scoped_access(
            thread_id,
            None,
            disabled_tools,
            ScopeRole::Crossagents,
            can_spawn,
        )
        .map(CrossagentSessionAccess)
    }

    fn scoped_access(
        self: &Arc<Self>,
        thread_id: &str,
        title: Option<&str>,
        disabled_tools: &[String],
        role: ScopeRole,
        can_spawn: bool,
    ) -> Result<AppControlsSessionAccess, String> {
        if thread_id.is_empty() || self.stop.load(Ordering::SeqCst) {
            return Err("App-controls session access is unavailable.".into());
        }
        let _start = self.session_start.lock().unwrap_or_else(|p| p.into_inner());
        if self.stop.load(Ordering::SeqCst) {
            return Err("App-controls session access is unavailable.".into());
        }
        let addr = match self.listen_addr() {
            Some(addr) if addr.ip() == Ipv4Addr::LOCALHOST => addr,
            Some(_) => return Err("App-controls session listener must be loopback.".into()),
            None => self.start("127.0.0.1")?,
        };
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).map_err(|_| "Cannot create app-controls session token")?;
        let token: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
        let key = app_controls_token_key(&token);
        let mut scopes = self.scopes.lock().unwrap_or_else(|p| p.into_inner());
        if scopes.sequence.is_none()
            || (role == ScopeRole::Crossagents && scopes.crossagent_disabled)
            || self.stop.load(Ordering::SeqCst)
            || scopes.scopes.contains_key(&key)
        {
            return Err("App-controls session access is unavailable.".into());
        }
        let mut tools = disabled_tools.to_vec();
        let policy = match role {
            ScopeRole::AppControls => &scopes.disabled_tools,
            ScopeRole::Crossagents => &scopes.crossagent_disabled_tools,
        };
        for tool in policy {
            if !tools.contains(tool) {
                tools.push(tool.clone());
            }
        }
        let scope = Arc::new(AppControlsScope {
            identity: Mutex::new(McpThreadIdentity {
                thread_id: Some(thread_id.to_owned()),
                title: title.map(str::to_owned),
                disabled_tools: tools,
            }),
            revoked: Mutex::new(Arc::new(AtomicBool::new(false))),
            role,
            grant_id: key.iter().map(|byte| format!("{byte:02x}")).collect(),
            can_spawn,
            runs: if role == ScopeRole::Crossagents {
                self.native_supervisor
                    .as_ref()
                    .and_then(Weak::upgrade)
                    .map(|native| Arc::downgrade(native.subagent_runs()))
            } else {
                None
            },
        });
        scopes.scopes.insert(key, Arc::clone(&scope));
        Ok(AppControlsSessionAccess {
            server: McpServer::Http {
                name: match role {
                    ScopeRole::AppControls => "poracode",
                    ScopeRole::Crossagents => "crossagents",
                }
                .into(),
                url: format!("http://{addr}/mcp"),
                headers: vec![HttpHeader {
                    name: "Authorization".into(),
                    value: format!("Bearer {token}"),
                }],
            },
            key,
            scope,
            scopes: Arc::clone(&self.scopes),
        })
    }

    /// Bind and start serving `/mcp` on a dedicated loopback/WSL-accessible TCP socket.
    pub fn start(self: &Arc<Self>, bind_host: &str) -> Result<SocketAddr, String> {
        let mut accept_thread = self.accept_thread.lock().unwrap_or_else(|p| p.into_inner());
        if accept_thread.is_some() {
            return Err("mcp ingress is already started".to_owned());
        }
        let listener =
            TcpListener::bind((bind_host, 0)).map_err(|e| format!("mcp ingress bind: {e}"))?;
        let addr = listener
            .local_addr()
            .map_err(|e| format!("mcp ingress local_addr: {e}"))?;
        let listener_stop = crate::shutdown::ListenerStop::new(&listener)
            .map_err(|e| format!("mcp ingress wakeup: {e}"))?;
        let accept_stop = Arc::clone(&listener_stop);
        let incoming = crate::shutdown::IncomingSockets::default();
        let accept_incoming = incoming.clone();
        let was_stopped = self.stop.swap(false, Ordering::SeqCst);
        let server = Arc::clone(self);
        let handle = thread::Builder::new()
            .name("hostd-app-controls-mcp".to_owned())
            .spawn(move || {
                let mut backoff = crate::shutdown::AcceptBackoff::default();
                loop {
                    let stream = match accept_stop.accept(&listener) {
                        Ok(Some((stream, _))) => stream,
                        Ok(None) => break,
                        Err(error) => {
                            let delay = backoff.retry(&error, "app-controls MCP accept");
                            if accept_stop.wait_timeout(delay) {
                                break;
                            }
                            continue;
                        }
                    };
                    let slot = match accept_incoming.track(&stream) {
                        Ok(Some(slot)) => slot,
                        Ok(None) => continue,
                        Err(error) => {
                            if accept_stop
                                .wait_timeout(backoff.retry(&error, "app-controls MCP socket"))
                            {
                                break;
                            }
                            continue;
                        }
                    };
                    let conn_server = Arc::clone(&server);
                    match thread::Builder::new()
                        .name("hostd-mcp-conn".to_owned())
                        .spawn(move || {
                            serve_mcp_connection(&conn_server, stream, &slot);
                        }) {
                        Ok(_) => backoff.reset(),
                        Err(error) => {
                            let delay = backoff.retry(&error, "app-controls MCP worker");
                            if accept_stop.wait_timeout(delay) {
                                break;
                            }
                        }
                    }
                }
            })
            .map_err(|e| {
                self.stop.store(was_stopped, Ordering::SeqCst);
                format!("mcp ingress thread spawn failed: {e}")
            })?;
        *self.incoming.lock().unwrap_or_else(|p| p.into_inner()) = incoming;
        *self.listener_addr.lock().unwrap_or_else(|p| p.into_inner()) = Some(addr);
        *accept_thread = Some((listener_stop, handle));
        Ok(addr)
    }

    /// Stop the standalone listener if started.
    pub fn stop(&self) {
        let _start = self.session_start.lock().unwrap_or_else(|p| p.into_inner());
        let mut accept_thread = self.accept_thread.lock().unwrap_or_else(|p| p.into_inner());
        self.stop.store(true, Ordering::SeqCst);
        let mut scopes = self.scopes.lock().unwrap_or_else(|p| p.into_inner());
        let revoke: Vec<_> = scopes.scopes.values().cloned().collect();
        for scope in &revoke {
            scope.mark_revoked();
        }
        scopes.scopes.clear();
        drop(scopes);
        for scope in revoke {
            scope.revoke();
        }
        self.incoming
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .close_all();
        if let Some((listener_stop, handle)) = accept_thread.take() {
            listener_stop.trigger();
            let _ = handle.join();
        }
        *self.listener_addr.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }

    /// Handle one Streamable HTTP `/mcp` request.
    pub fn handle_http_request(
        &self,
        method: &str,
        path: &str,
        raw_query: &str,
        headers: &[(String, String)],
        body: &[u8],
    ) -> McpHttpResponse {
        self.handle_http_request_with_scope(method, path, raw_query, headers, body, false)
    }

    fn handle_http_request_with_scope(
        &self,
        method: &str,
        path: &str,
        raw_query: &str,
        headers: &[(String, String)],
        body: &[u8],
        allow_scope: bool,
    ) -> McpHttpResponse {
        if self.stop.load(Ordering::SeqCst) {
            return McpHttpResponse::json(
                503,
                json!({ "error": "MCP ingress is shutting down." }),
                Vec::new(),
            );
        }
        if path != "/mcp" {
            return McpHttpResponse::json(404, json!({ "error": "not found" }), Vec::new());
        }
        if method == "OPTIONS" {
            return McpHttpResponse::empty(
                204,
                vec![
                    (
                        "Access-Control-Allow-Methods".to_owned(),
                        "POST, GET, OPTIONS".to_owned(),
                    ),
                    (
                        "Access-Control-Allow-Headers".to_owned(),
                        "Authorization, X-Poracode-Token, Content-Type, Mcp-Session-Id".to_owned(),
                    ),
                ],
            );
        }
        let Some(scope) = self.authorized_scope(headers, allow_scope) else {
            return McpHttpResponse::json(401, json!({ "error": "unauthorized" }), Vec::new());
        };
        if method != "POST" {
            return McpHttpResponse::empty(405, vec![("Allow".to_owned(), "POST".to_owned())]);
        }
        let session_id = headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("mcp-session-id"))
            .map(|(_, v)| v.trim().to_owned())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let resp_headers = vec![("Mcp-Session-Id".to_owned(), session_id)];

        let parsed: Value = if body.is_empty() {
            json!({})
        } else {
            match serde_json::from_slice(body) {
                Ok(v) => v,
                Err(_) => {
                    return McpHttpResponse::json(
                        400,
                        json!({
                            "jsonrpc": "2.0",
                            "id": Value::Null,
                            "error": { "code": -32700, "message": "Parse error" }
                        }),
                        resp_headers,
                    );
                }
            }
        };

        let handle = |item: &Value| {
            let identity = if let Some(scope) = &scope {
                if scope.revocation().load(Ordering::SeqCst) {
                    return Some(json!({
                        "jsonrpc": "2.0", "id": item.get("id").cloned().unwrap_or(Value::Null),
                        "error": {"code": -32000, "message": "App-controls session was revoked."}
                    }));
                }
                scope
                    .identity
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .clone()
            } else {
                McpThreadIdentity::from_query(raw_query)
            };
            if let Some(scope) = scope
                .as_ref()
                .filter(|scope| scope.role == ScopeRole::Crossagents)
            {
                self.handle_crossagent_message(item, &identity, &scope.grant_id, scope.can_spawn)
            } else {
                self.handle_jsonrpc_message(item, &identity)
            }
        };
        if let Some(batch) = parsed.as_array() {
            let mut replies = Vec::new();
            for item in batch {
                if let Some(reply) = handle(item) {
                    replies.push(reply);
                }
            }
            return McpHttpResponse::json(200, Value::Array(replies), resp_headers);
        }

        match handle(&parsed) {
            Some(reply) => McpHttpResponse::json(200, reply, resp_headers),
            None => McpHttpResponse::empty(202, resp_headers),
        }
    }

    fn authorized_scope(
        &self,
        headers: &[(String, String)],
        allow_scope: bool,
    ) -> Option<Option<Arc<AppControlsScope>>> {
        let bearer = headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("authorization"))
            .and_then(|(_, v)| {
                let trimmed = v.trim();
                trimmed
                    .strip_prefix("Bearer ")
                    .or_else(|| trimmed.strip_prefix("bearer "))
                    .map(str::trim)
            });
        let x_token = headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("x-poracode-token"))
            .map(|(_, v)| v.trim());
        let candidate = bearer.or(x_token).unwrap_or("");
        if candidate.is_empty() {
            return None;
        }
        if constant_time_token_eq(candidate, &self.token) {
            return Some(None);
        }
        if !allow_scope {
            return None;
        }
        self.scopes
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .scopes
            .get(&app_controls_token_key(candidate))
            .cloned()
            .map(Some)
    }

    fn handle_crossagent_message(
        &self,
        message: &Value,
        identity: &McpThreadIdentity,
        grant_id: &str,
        can_spawn: bool,
    ) -> Option<Value> {
        use crate::native_supervisor::crossagent_mcp;

        let obj = message.as_object()?;
        if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            return None;
        }
        let method = obj.get("method").and_then(Value::as_str)?;
        let id = obj.get("id").cloned().unwrap_or(Value::Null);
        let result = match method {
            "initialize" => json!({
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "crossagents", "version": self.app_version }
            }),
            "notifications/initialized" | "initialized" => return None,
            "ping" => json!({}),
            "tools/list" => crossagent_mcp::tools_list(&identity.disabled_tools, can_spawn),
            "tools/call" => {
                let params = &message["params"];
                let name = params["name"].as_str().unwrap_or("");
                if !can_spawn
                    && matches!(
                        name,
                        "spawn_agent" | "run_agent" | "spawn_agents" | "run_workflow"
                    )
                {
                    return Some(tool_error_reply(
                        id,
                        "Delegation is unavailable for this parent.",
                    ));
                }
                let Some(parent) = identity.thread_id.as_deref() else {
                    return Some(tool_error_reply(id, "Crossagent session is unavailable."));
                };
                let Some(native) = self.native_supervisor.as_ref().and_then(Weak::upgrade) else {
                    return Some(tool_error_reply(id, "Crossagent session is unavailable."));
                };
                let Some((policy, cwd)) = native.crossagent_parent(parent, grant_id) else {
                    return Some(tool_error_reply(id, "Crossagent session is unavailable."));
                };
                if identity.disabled_tools.iter().any(|tool| tool == name) {
                    return Some(tool_error_reply(id, "Tool disabled by Poracode."));
                }
                let registry = native.crossagent_registry();
                let context = crossagent_mcp::CrossagentContext {
                    registry: &registry,
                    runs: Some(native.subagent_runs().as_ref()),
                    policy,
                    cwd: Some(&cwd),
                };
                crossagent_mcp::call(
                    name,
                    &params["arguments"],
                    parent,
                    &identity.disabled_tools,
                    &context,
                    || native.crossagent_snapshot(),
                )
            }
            _ => {
                return Some(json!({
                    "jsonrpc": "2.0", "id": id,
                    "error": { "code": -32601, "message": "Method not found" }
                }));
            }
        };
        Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
    }

    /// Dispatch one JSON-RPC 2.0 request or notification.
    pub fn handle_jsonrpc_message(
        &self,
        message: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Value> {
        let obj = message.as_object()?;
        if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            return None;
        }
        let method = obj.get("method").and_then(Value::as_str)?;
        let id = obj.get("id").cloned().unwrap_or(Value::Null);
        let params = obj.get("params").cloned().unwrap_or_else(|| json!({}));

        match method {
            "initialize" => Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": MCP_PROTOCOL_VERSION,
                    "capabilities": { "tools": {} },
                    "serverInfo": {
                        "name": "poracode-app-controls",
                        "version": self.app_version,
                    },
                    "instructions": "Poracode app controls. Hot-path tools are direct; call poracode_discover, poracode_read, or poracode_run for extended operations."
                }
            })),
            "notifications/initialized" | "initialized" => None,
            "ping" => Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {}
            })),
            "tools/list" => {
                let disabled: HashSet<&str> =
                    identity.disabled_tools.iter().map(String::as_str).collect();
                let listed: Vec<Value> = self
                    .tools
                    .iter()
                    .filter(|spec| spec.direct && !disabled.contains(spec.name))
                    .map(|spec| {
                        json!({
                            "name": spec.name,
                            "description": spec.description,
                            "inputSchema": spec.input_schema,
                            "annotations": {
                                "readOnlyHint": spec.read_only,
                                "destructiveHint": !spec.read_only,
                            }
                        })
                    })
                    .collect();
                Some(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "tools": listed }
                }))
            }
            "tools/call" => {
                let name = params
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                let args = params
                    .get("arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                if identity.disabled_tools.iter().any(|d| d == name) {
                    return Some(tool_error_reply(
                        id,
                        &format!("Tool disabled by Poracode: {name}"),
                    ));
                }
                if !self
                    .tools_by_name
                    .get(name)
                    .is_some_and(|index| self.tools[*index].direct)
                {
                    return Some(tool_error_reply(id, &format!("Unknown tool: {name}")));
                }
                match self.dispatch_tool(name, &args, identity) {
                    Ok(result) => Some(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{
                                "type": "text",
                                "text": result.to_string(),
                            }]
                        }
                    })),
                    Err(err) => Some(tool_error_reply(id, &err)),
                }
            }
            _ => Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": {
                    "code": -32601,
                    "message": format!("Method not found: {method}"),
                }
            })),
        }
    }

    /// Execute one named `app-controls` tool or gateway call.
    pub fn dispatch_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        match name {
            "poracode_discover" => self.tool_discover(args, identity),
            "poracode_read" => self.tool_gateway_invoke(args, identity, true),
            "poracode_run" => self.tool_gateway_invoke(args, identity, false),
            _ => self.dispatch_operation(name, args, identity),
        }
    }

    fn tool_discover(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let disabled: HashSet<&str> = identity.disabled_tools.iter().map(String::as_str).collect();
        if let Some(ops) = args.get("operations").and_then(Value::as_array) {
            let mut found = Vec::new();
            let mut unknown = Vec::new();
            let mut blocked = Vec::new();
            for op in ops {
                let Some(op_name) = op.as_str() else {
                    continue;
                };
                if disabled.contains(op_name) {
                    blocked.push(op_name);
                    continue;
                }
                if let Some(&idx) = self.tools_by_name.get(op_name) {
                    let spec = &self.tools[idx];
                    if matches!(
                        spec.name,
                        "poracode_discover" | "poracode_read" | "poracode_run"
                    ) {
                        unknown.push(op_name);
                        continue;
                    }
                    found.push(json!({
                        "name": spec.name,
                        "domain": spec.domain,
                        "access": if spec.read_only { "read" } else { "write" },
                        "description": spec.description,
                        "inputSchema": spec.input_schema,
                    }));
                } else {
                    unknown.push(op_name);
                }
            }
            let mut out = Map::new();
            out.insert("operations".to_owned(), Value::Array(found));
            if !unknown.is_empty() {
                out.insert("unknown".to_owned(), json!(unknown));
            }
            if !blocked.is_empty() {
                out.insert("disabled".to_owned(), json!(blocked));
            }
            return Ok(Value::Object(out));
        }

        let domain_filter = args.get("domain").and_then(Value::as_str);
        let query_tokens: Vec<String> = args
            .get("query")
            .and_then(Value::as_str)
            .map(|q| {
                q.to_ascii_lowercase()
                    .split(|c: char| !c.is_alphanumeric())
                    .filter(|t| !t.is_empty())
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();

        let matches: Vec<&ToolSpec> = self
            .tools
            .iter()
            .filter(|spec| {
                !matches!(
                    spec.name,
                    "poracode_discover" | "poracode_read" | "poracode_run"
                ) && !disabled.contains(spec.name)
                    && domain_filter.is_none_or(|d| spec.domain == d)
                    && (query_tokens.is_empty() || {
                        let hay = format!("{} {} {}", spec.name, spec.domain, spec.description)
                            .to_ascii_lowercase();
                        query_tokens.iter().all(|tok| hay.contains(tok))
                    })
            })
            .collect();

        Ok(json!({
            "count": matches.len(),
            "operations": matches.iter().map(|spec| json!({
                "name": spec.name,
                "domain": spec.domain,
                "access": if spec.read_only { "read" } else { "write" },
                "summary": spec.description,
            })).collect::<Vec<_>>()
        }))
    }

    fn tool_gateway_invoke(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
        read_only_required: bool,
    ) -> Result<Value, String> {
        let operation = args
            .get("operation")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "operation is required".to_owned())?;
        if matches!(
            operation,
            "poracode_discover" | "poracode_read" | "poracode_run"
        ) {
            return Err(format!("Unknown Poracode operation: {operation}"));
        }
        let Some(&idx) = self.tools_by_name.get(operation) else {
            return Err(format!(
                "Unknown Poracode operation: {operation}. Call poracode_discover to list available operations."
            ));
        };
        if identity.disabled_tools.iter().any(|d| d == operation) {
            return Err(format!("Tool disabled by Poracode: {operation}"));
        }
        let spec = &self.tools[idx];
        if read_only_required && !spec.read_only {
            return Err(format!(
                "Operation \"{operation}\" can mutate state and cannot run via poracode_read. Call poracode_run instead."
            ));
        }
        let params = args.get("params").cloned().unwrap_or_else(|| json!({}));
        self.dispatch_operation(operation, &params, identity)
    }

    fn dispatch_operation(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        match name {
            // Settings tools (enforcing allow_privacy_write = false)
            "get_settings" => {
                let redacted = self.settings.read_redacted().map_err(|e| e.to_string())?;
                if let Some(section) = args.get("section").and_then(Value::as_str) {
                    let value = redacted
                        .get(section)
                        .cloned()
                        .ok_or_else(|| format!("Unknown settings section: {section}"))?;
                    Ok(json!({ "section": section, "value": value }))
                } else {
                    Ok(json!({ "settings": redacted }))
                }
            }
            "update_settings" => {
                let patch = args
                    .get("patch")
                    .ok_or_else(|| "patch must be an object".to_owned())?;
                let expected = match args.get("expectedVersion") {
                    None | Some(Value::Null) => None,
                    Some(value) => Some(
                        value
                            .as_i64()
                            .filter(|v| *v >= 0)
                            .ok_or("expectedVersion must be a non-negative integer.")?,
                    ),
                };
                let (_, _) = self
                    .settings
                    .update_settings(patch, expected)
                    .map_err(|e| e.to_string())?;
                let mut keys: Vec<String> = patch
                    .as_object()
                    .map(|m| m.keys().cloned().collect())
                    .unwrap_or_default();
                keys.sort();
                Ok(json!({ "updated": true, "appliedKeys": keys }))
            }
            // App info & usage & search
            "get_app_info" => Ok(json!({
                "appVersion": self.app_version,
                "helperVersion": crate::HELPER_VERSION,
                "platform": crate::platform_name(),
                "arch": crate::arch_name(),
            })),
            "get_usage" => {
                let offset = args.get("offset").and_then(Value::as_i64).unwrap_or(0);
                let today_index = args.get("todayIndex").and_then(Value::as_i64).unwrap_or(0);
                self.db.usage_summary(offset, today_index)
            }
            "search" => {
                let query = args
                    .get("query")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                if query.is_empty() {
                    return Err("query must be non-empty".to_owned());
                }
                self.db.search_conversations(query)
            }
            // Projects & notes
            "list_projects" => {
                let projects = self.db.projects()?;
                Ok(json!({ "projects": projects }))
            }
            "get_project" => {
                let id = req_str(args, "projectId")?;
                self.db
                    .execute_op("read_project", &json!({ "id": id }))
                    .map_err(|e| e.message)
            }
            "create_project" | "update_project" => {
                let project = args.get("project").unwrap_or(args);
                let sort_order = args.get("sortOrder").and_then(Value::as_i64).unwrap_or(0);
                self.db.upsert_project(project, sort_order, &self.events)
            }
            "remove_project" => {
                let id = req_str(args, "projectId")?;
                let deleted = self.db.delete_project(id, &self.events)?;
                Ok(json!({ "ok": true, "deleted": deleted }))
            }
            "get_project_notes" => {
                let id = req_str(args, "projectId")?;
                let notes = self
                    .db
                    .project_notes(id)?
                    .ok_or_else(|| "Project not found.".to_owned())?;
                Ok(json!({ "projectId": id, "notes": notes }))
            }
            "update_project_notes" => {
                let id = req_str(args, "projectId")?;
                let base_rev = args.get("baseRevision").cloned();
                let replacement = json!({
                    "doc": args.get("doc").cloned().unwrap_or(Value::Null),
                    "todos": args.get("todos").cloned().unwrap_or_else(|| json!([])),
                });
                let now = now_iso_utc();
                match self.db.compare_and_set_project_notes(
                    id,
                    base_rev,
                    &replacement,
                    &now,
                    &self.events,
                )? {
                    ProjectNotesSave::Saved(notes) => {
                        Ok(json!({ "projectId": id, "notes": notes }))
                    }
                    ProjectNotesSave::ProjectMissing => Err("Project not found.".to_owned()),
                    ProjectNotesSave::Conflict => Err("Project notes conflict.".to_owned()),
                }
            }
            // Threads
            "get_current_thread" => {
                let id = identity
                    .thread_id
                    .as_deref()
                    .ok_or_else(|| "No calling thread identity on MCP session.".to_owned())?;
                self.db
                    .execute_op("read_thread", &json!({ "id": id }))
                    .map_err(|e| e.message)
            }
            "list_threads" => {
                let project_id = args.get("projectId").and_then(Value::as_str);
                let threads = self.db.threads(project_id)?;
                Ok(json!({ "threads": threads }))
            }
            "get_thread" => {
                let id = req_str(args, "threadId")?;
                let thread = self
                    .db
                    .execute_op("read_thread", &json!({ "id": id }))
                    .map_err(|e| e.message)?;
                if thread.is_null() {
                    return Err("Thread not found.".to_owned());
                }
                Ok(thread)
            }
            "read_thread" | "read_thread_history" => {
                let id = req_str(args, "threadId")?;
                if id.starts_with("xhost-thread-read:v2.") && !self.db.thread_exists(id) {
                    if identity
                        .disabled_tools
                        .iter()
                        .any(|tool| tool == "read_thread")
                    {
                        return Err("Tool disabled: read_thread".into());
                    }
                    let target = identity
                        .thread_id
                        .as_deref()
                        .ok_or("Cross-host reads require a receiving thread.")?;
                    return self.events.relay.read(&self.db, target, args);
                }
                if let Some(native) = self.native_supervisor.as_ref().and_then(Weak::upgrade) {
                    native.flush_runtime_events(id);
                }
                let read_notice = || {
                    let (gap, notice) = self.db.read_runtime_gap_and_notice(id)?;
                    if gap.is_some() {
                        return Err("Thread has an unacknowledged runtime history gap; acknowledge the gap before reading.".to_owned());
                    }
                    Ok(notice)
                };
                read_notice()?;
                let mut history = self
                    .db
                    .thread_history(id)?
                    .ok_or_else(|| "Thread not found.".to_owned())?;
                let notice = read_notice()?;
                if let Some(notice) = notice {
                    history["runtimeNotice"] = notice;
                }
                Ok(history)
            }
            "update_thread" => {
                let id = req_str(args, "threadId")?;
                let mut patch = args.clone();
                if let Some(obj) = patch.as_object_mut()
                    && let Some(rename) = obj.remove("rename")
                {
                    obj.insert("title".to_owned(), rename);
                }
                self.db
                    .update_thread_metadata(id, &patch, &self.events)?
                    .ok_or_else(|| "Thread not found.".to_owned())
            }
            "create_thread" => self.call_supervisor("startThread", args.clone()),
            "send_to_thread" => self.call_supervisor("sendThreadInput", args.clone()),
            "stop_thread" => {
                let id = req_str(args, "threadId")?;
                if identity.thread_id.as_deref() == Some(id) {
                    return Err("You cannot stop your own thread.".to_owned());
                }
                self.call_supervisor("interruptThread", args.clone())
            }
            "steer_thread" => self.call_supervisor("setPendingSteer", args.clone()),
            "thread_goal" => self.call_supervisor("controlThreadGoal", args.clone()),
            "reopen_thread" => self.call_supervisor("ensureThreadRunning", args.clone()),
            // Schedules & PR watches
            "list_schedules" => self.db.schedules(),
            "create_schedule" | "update_schedule" => {
                let task = args.get("task").unwrap_or(args);
                self.db.upsert_schedule(task, &self.events)
            }
            "delete_schedule" => {
                let id = req_str(args, "id")?;
                let deleted = self.db.delete_schedule(id, &self.events)?;
                Ok(json!({ "ok": true, "deleted": deleted }))
            }
            "list_schedule_runs" => {
                let id = req_str(args, "id")?;
                self.db
                    .execute_op("read_schedule_runs", &json!({ "id": id }))
                    .map_err(|e| e.message)
            }
            "list_schedule_run_inbox" => self
                .db
                .execute_op("read_schedule_inbox", args)
                .map_err(|e| e.message),
            "pr_watch" => match args.get("action").and_then(Value::as_str) {
                Some("list") | None => self.db.pr_watches(),
                Some("upsert") => {
                    let watch = args.get("watch").unwrap_or(args);
                    self.db.upsert_pr_watch(watch, &self.events)
                }
                Some("delete") => {
                    let project_id = req_str(args, "projectId")?;
                    let pr_number = args
                        .get("prNumber")
                        .and_then(Value::as_i64)
                        .ok_or_else(|| "prNumber is required".to_owned())?;
                    let deleted = self
                        .db
                        .delete_pr_watch(project_id, pr_number, &self.events)?;
                    Ok(json!({ "ok": true, "deleted": deleted }))
                }
                Some(other) => Err(format!("Unsupported pr_watch action: {other}")),
            },
            // Memory tools
            "memory_list" => self.db.memory_entries(),
            "memory_save" => {
                let entry = args.get("entry").unwrap_or(args);
                self.db.upsert_memory_entry(entry, &self.events)
            }
            "memory_delete" => {
                let id = req_str(args, "id")?;
                let deleted = self.db.delete_memory_entry(id, &self.events)?;
                Ok(json!({ "ok": true, "deleted": deleted }))
            }
            // Supervisor-routed tools (terminals, git, github, reviews, files, devices, etc.)
            "list_terminals" => self.call_supervisor("listTerminals", args.clone()),
            "read_terminal" => self.call_supervisor("readTerminalScrollback", args.clone()),
            "git_status" => self.call_supervisor("getGitStatus", args.clone()),
            "git_diff" => self.call_supervisor("getGitDiff", args.clone()),
            "git_stage" => self.call_supervisor("gitStage", args.clone()),
            "git_commit" => self.call_supervisor("gitCommit", args.clone()),
            "git_sync" => self.call_supervisor("gitSync", args.clone()),
            "gh_list_prs" => self.call_supervisor("ghListPrs", args.clone()),
            "gh_get_pr" => self.call_supervisor("ghGetPrDetails", args.clone()),
            other => self.call_supervisor(other, args.clone()),
        }
    }

    fn call_supervisor(&self, method: &str, payload: Value) -> Result<Value, String> {
        if crate::http_v3::has_untrusted_launch_overrides(method, &payload) {
            return Err("Process launch overrides are not allowed.".to_owned());
        }
        let native = self.native_supervisor.as_ref().and_then(Weak::upgrade);
        if native.is_none() && self.supervisor_bridge.is_none() {
            return Err("Supervisor bridge is not configured on this host.".to_owned());
        }
        crate::native_supervisor::dispatch_native_or_bridge(
            native.as_deref(),
            self.supervisor_bridge.as_deref(),
            method,
            payload,
        )
        .map_err(|e| e.to_string())
    }
}

impl Drop for AppControlsMcpServer {
    fn drop(&mut self) {
        self.stop();
    }
}

fn serve_mcp_connection(
    server: &AppControlsMcpServer,
    mut stream: TcpStream,
    slot: &crate::shutdown::IncomingSocket,
) {
    let deadline = Instant::now() + Duration::from_secs(10);
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() >= MAX_MCP_HEAD_BYTES {
            return;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() || stream.set_read_timeout(Some(remaining)).is_err() {
            return;
        }
        let Ok(n) = stream.read(&mut chunk) else {
            return;
        };
        if n == 0 {
            return;
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let (method, path, raw_query, headers, content_length) = {
        let head_str = String::from_utf8_lossy(&buf[..head_end]);
        let mut lines = head_str.lines();
        let Some(req_line) = lines.next() else {
            return;
        };
        let mut parts = req_line.split_whitespace();
        let (Some(method), Some(target)) = (parts.next(), parts.next()) else {
            return;
        };
        let (path, raw_query) = target.split_once('?').unwrap_or((target, ""));
        let mut headers = Vec::new();
        let mut content_length = 0usize;
        for line in lines {
            if line.is_empty() {
                continue;
            }
            if let Some((k, v)) = line.split_once(':') {
                let key = k.trim().to_ascii_lowercase();
                let val = v.trim().to_owned();
                if key == "content-length" {
                    content_length = val.parse().unwrap_or(usize::MAX);
                }
                headers.push((key, val));
            }
        }
        (
            method.to_owned(),
            path.to_owned(),
            raw_query.to_owned(),
            headers,
            content_length,
        )
    };
    if content_length > MAX_MCP_BODY_BYTES {
        let _ = stream.write_all(
            b"HTTP/1.1 413 Payload Too Large\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
        return;
    }
    let mut body = buf.split_off(head_end);
    while body.len() < content_length {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() || stream.set_read_timeout(Some(remaining)).is_err() {
            return;
        }
        let Ok(n) = stream.read(&mut chunk) else {
            return;
        };
        if n == 0 {
            return;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(content_length);

    if slot.is_closed() || server.stop.load(Ordering::SeqCst) {
        return;
    }
    let loopback = stream.peer_addr().is_ok_and(|addr| addr.ip().is_loopback())
        && stream
            .local_addr()
            .is_ok_and(|addr| addr.ip() == Ipv4Addr::LOCALHOST);
    let resp = server
        .handle_http_request_with_scope(&method, &path, &raw_query, &headers, &body, loopback);
    let reason = match resp.status {
        200 => "OK",
        202 => "Accepted",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        405 => "Method Not Allowed",
        _ => "Internal Server Error",
    };
    let mut out = format!(
        "HTTP/1.1 {} {reason}\r\nContent-Type: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nContent-Length: {}\r\nConnection: close\r\n",
        resp.status,
        resp.content_type,
        resp.body.len()
    );
    for (k, v) in &resp.headers {
        out.push_str(&format!("{k}: {v}\r\n"));
    }
    out.push_str("\r\n");
    let _ = stream.write_all(out.as_bytes());
    if !resp.body.is_empty() {
        let _ = stream.write_all(&resp.body);
    }
    let _ = stream.flush();
}

fn tool_error_reply(id: Value, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": {
            "isError": true,
            "content": [{ "type": "text", "text": message }]
        }
    })
}

fn app_controls_token_key(token: &str) -> [u8; 32] {
    Sha256::digest(token.as_bytes()).into()
}

fn constant_time_token_eq(a: &str, b: &str) -> bool {
    Sha256::digest(a.as_bytes()).as_slice() == Sha256::digest(b.as_bytes()).as_slice()
}

fn req_str<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    args.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("{key} is required"))
}

fn now_iso_utc() -> String {
    poracode_hostdb_writer::writer::now_iso()
}

fn tool(
    name: &'static str,
    domain: &'static str,
    description: &'static str,
    read_only: bool,
    direct: bool,
    input_schema: Value,
) -> ToolSpec {
    ToolSpec {
        name,
        domain,
        description,
        read_only,
        direct,
        input_schema,
    }
}

fn build_tool_catalog() -> Vec<ToolSpec> {
    vec![
        // 3 discovery gateway tools
        tool(
            "poracode_discover",
            "gateway",
            "Discover extended Poracode app-control operations and input schemas.",
            true,
            true,
            json!({
                "type": "object",
                "properties": {
                    "domain": { "type": "string" },
                    "query": { "type": "string" },
                    "operations": { "type": "array", "items": { "type": "string" } }
                }
            }),
        ),
        tool(
            "poracode_read",
            "gateway",
            "Execute a read-only Poracode operation discovered via poracode_discover.",
            true,
            true,
            json!({
                "type": "object",
                "required": ["operation"],
                "properties": {
                    "operation": { "type": "string" },
                    "params": { "type": "object" }
                }
            }),
        ),
        tool(
            "poracode_run",
            "gateway",
            "Execute a Poracode operation discovered via poracode_discover.",
            false,
            true,
            json!({
                "type": "object",
                "required": ["operation"],
                "properties": {
                    "operation": { "type": "string" },
                    "params": { "type": "object" }
                }
            }),
        ),
        // Direct hot-path tools (matching DIRECT_TOOL_NAMES)
        tool(
            "get_current_thread",
            "threads",
            "Get the calling thread's metadata.",
            true,
            true,
            json!({"type":"object"}),
        ),
        tool(
            "list_threads",
            "threads",
            "List threads, optionally filtered by projectId.",
            true,
            true,
            json!({"type":"object","properties":{"projectId":{"type":"string"}}}),
        ),
        tool(
            "get_thread",
            "threads",
            "Get one thread by id.",
            true,
            true,
            json!({"type":"object","required":["threadId"],"properties":{"threadId":{"type":"string"}}}),
        ),
        tool(
            "read_thread",
            "threads",
            "Read local history or a bounded page from a granted cross-host thread mention.",
            true,
            true,
            json!({"type":"object","required":["threadId"],"properties":{"threadId":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":100},"before":{"type":"integer","minimum":0},"maxChars":{"type":"integer","minimum":500,"maximum":10000}}}),
        ),
        tool(
            "create_thread",
            "threads",
            "Create and launch a new thread.",
            false,
            true,
            json!({"type":"object"}),
        ),
        tool(
            "send_to_thread",
            "threads",
            "Send input to a running thread.",
            false,
            true,
            json!({"type":"object","required":["threadId"],"properties":{"threadId":{"type":"string"}}}),
        ),
        tool(
            "wait_for_thread",
            "threads",
            "Wait for a thread turn to finish.",
            true,
            true,
            json!({"type":"object","required":["threadId"],"properties":{"threadId":{"type":"string"}}}),
        ),
        tool(
            "update_thread",
            "threads",
            "Update thread metadata (title/done/starred/archived).",
            false,
            true,
            json!({"type":"object","required":["threadId"],"properties":{"threadId":{"type":"string"}}}),
        ),
        tool(
            "stop_thread",
            "threads",
            "Interrupt a running thread.",
            false,
            true,
            json!({"type":"object","required":["threadId"],"properties":{"threadId":{"type":"string"}}}),
        ),
        tool(
            "list_terminals",
            "terminals",
            "List integrated terminal panes.",
            true,
            true,
            json!({"type":"object"}),
        ),
        tool(
            "read_terminal",
            "terminals",
            "Read integrated terminal scrollback.",
            true,
            true,
            json!({"type":"object","required":["terminalId"],"properties":{"terminalId":{"type":"string"}}}),
        ),
        tool(
            "list_projects",
            "projects",
            "List registered projects.",
            true,
            true,
            json!({"type":"object"}),
        ),
        tool(
            "search",
            "settings",
            "Search conversations across the host database.",
            true,
            true,
            json!({"type":"object","required":["query"],"properties":{"query":{"type":"string"}}}),
        ),
        tool(
            "git_status",
            "git",
            "Read git status for a project or worktree.",
            true,
            true,
            json!({"type":"object"}),
        ),
        tool(
            "git_diff",
            "git",
            "Read git diff for a project or worktree.",
            true,
            true,
            json!({"type":"object"}),
        ),
        tool(
            "git_stage",
            "git",
            "Stage paths in git.",
            false,
            true,
            json!({"type":"object"}),
        ),
        tool(
            "git_commit",
            "git",
            "Create a git commit.",
            false,
            true,
            json!({"type":"object"}),
        ),
        tool(
            "git_sync",
            "git",
            "Sync git branch with upstream.",
            false,
            true,
            json!({"type":"object"}),
        ),
        tool(
            "gh_list_prs",
            "reviews",
            "List pull requests.",
            true,
            true,
            json!({"type":"object"}),
        ),
        tool(
            "gh_get_pr",
            "reviews",
            "Get pull request details.",
            true,
            true,
            json!({"type":"object"}),
        ),
        // Extended operations discovered via poracode_discover
        tool(
            "get_settings",
            "settings",
            "Read redacted shared settings.",
            true,
            false,
            json!({"type":"object","properties":{"section":{"type":"string"}}}),
        ),
        tool(
            "update_settings",
            "settings",
            "Patch non-protected shared settings.",
            false,
            false,
            json!({"type":"object","required":["patch"],"properties":{"patch":{"type":"object"}}}),
        ),
        tool(
            "get_app_info",
            "settings",
            "Read host version and platform metadata.",
            true,
            false,
            json!({"type":"object"}),
        ),
        tool(
            "get_usage",
            "settings",
            "Read token and usage summary.",
            true,
            false,
            json!({"type":"object"}),
        ),
        tool(
            "get_project",
            "projects",
            "Get project details by id.",
            true,
            false,
            json!({"type":"object","required":["projectId"],"properties":{"projectId":{"type":"string"}}}),
        ),
        tool(
            "create_project",
            "projects",
            "Register a new project.",
            false,
            false,
            json!({"type":"object"}),
        ),
        tool(
            "update_project",
            "projects",
            "Update an existing project.",
            false,
            false,
            json!({"type":"object"}),
        ),
        tool(
            "remove_project",
            "projects",
            "Delete a project.",
            false,
            false,
            json!({"type":"object","required":["projectId"],"properties":{"projectId":{"type":"string"}}}),
        ),
        tool(
            "get_project_notes",
            "projects",
            "Read project notes and todos.",
            true,
            false,
            json!({"type":"object","required":["projectId"],"properties":{"projectId":{"type":"string"}}}),
        ),
        tool(
            "update_project_notes",
            "projects",
            "Update project notes and todos.",
            false,
            false,
            json!({"type":"object","required":["projectId"],"properties":{"projectId":{"type":"string"}}}),
        ),
        tool(
            "read_thread_history",
            "threads",
            "Read thread history.",
            true,
            false,
            json!({"type":"object","required":["threadId"],"properties":{"threadId":{"type":"string"}}}),
        ),
        tool(
            "steer_thread",
            "threads",
            "Set pending steer input on a thread.",
            false,
            false,
            json!({"type":"object","required":["threadId"],"properties":{"threadId":{"type":"string"}}}),
        ),
        tool(
            "thread_goal",
            "threads",
            "Set or clear a thread goal.",
            false,
            false,
            json!({"type":"object","required":["threadId"],"properties":{"threadId":{"type":"string"}}}),
        ),
        tool(
            "reopen_thread",
            "threads",
            "Ensure a thread runtime is running.",
            false,
            false,
            json!({"type":"object","required":["threadId"],"properties":{"threadId":{"type":"string"}}}),
        ),
        tool(
            "list_schedules",
            "schedules",
            "List scheduled tasks.",
            true,
            false,
            json!({"type":"object"}),
        ),
        tool(
            "create_schedule",
            "schedules",
            "Create a scheduled task.",
            false,
            false,
            json!({"type":"object"}),
        ),
        tool(
            "update_schedule",
            "schedules",
            "Update a scheduled task.",
            false,
            false,
            json!({"type":"object"}),
        ),
        tool(
            "delete_schedule",
            "schedules",
            "Delete a scheduled task.",
            false,
            false,
            json!({"type":"object","required":["id"],"properties":{"id":{"type":"string"}}}),
        ),
        tool(
            "list_schedule_runs",
            "schedules",
            "List runs for a schedule.",
            true,
            false,
            json!({"type":"object","required":["id"],"properties":{"id":{"type":"string"}}}),
        ),
        tool(
            "list_schedule_run_inbox",
            "schedules",
            "List schedule run inbox items.",
            true,
            false,
            json!({"type":"object"}),
        ),
        tool(
            "pr_watch",
            "schedules",
            "List, upsert, or delete PR watches.",
            false,
            false,
            json!({"type":"object"}),
        ),
        tool(
            "memory_list",
            "memory",
            "List memory entries.",
            true,
            false,
            json!({"type":"object"}),
        ),
        tool(
            "memory_save",
            "memory",
            "Save a memory entry.",
            false,
            false,
            json!({"type":"object"}),
        ),
        tool(
            "memory_delete",
            "memory",
            "Delete a memory entry.",
            false,
            false,
            json!({"type":"object","required":["id"],"properties":{"id":{"type":"string"}}}),
        ),
    ]
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;

    fn test_mcp() -> (tempfile::TempDir, AppControlsMcpServer) {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open db"));
        let events = Arc::new(EventBus::new());
        let server = AppControlsMcpServer::new(
            "secret-mcp-token".to_owned(),
            "1.0.0".to_owned(),
            db,
            events,
            Arc::new(
                crate::settings_authority::SettingsAuthority::open(dir.path()).expect("authority"),
            ),
            None,
        );
        (dir, server)
    }

    #[test]
    fn session_grants_bind_identity_restrict_tools_and_revoke() {
        let (_dir, server) = test_mcp();
        let server = Arc::new(server);
        let access = server
            .session_access("thread-a", Some("Title"), &["get_settings".into()])
            .expect("grant");
        let headers = match access.server() {
            McpServer::Http { headers, .. } => Some(headers),
            _ => None,
        }
        .expect("HTTP grant required");
        let headers = vec![("authorization".into(), headers[0].value.clone())];
        assert_ne!(headers[0].1, "Bearer secret-mcp-token");
        assert_eq!(
            server
                .handle_http_request("POST", "/mcp", "", &headers, b"{}")
                .status,
            401
        );
        let scope = server
            .authorized_scope(&headers, true)
            .expect("authorized")
            .expect("scoped");
        {
            let identity = scope.identity.lock().expect("identity");
            assert_eq!(identity.thread_id.as_deref(), Some("thread-a"));
            assert_eq!(identity.title.as_deref(), Some("Title"));
        }
        let call = json!({"jsonrpc":"2.0","id":1,"method":"tools/call",
            "params":{"name":"poracode_read","arguments":{"operation":"get_settings"}}})
        .to_string();
        let response = server.handle_http_request_with_scope(
            "POST",
            "/mcp",
            "thread=thread-b",
            &headers,
            call.as_bytes(),
            true,
        );
        let body: Value = serde_json::from_slice(&response.body).expect("response");
        assert_eq!(body["result"]["isError"], true);
        access.restrict(&["get_app_info".into()]);
        let call = call.replace("get_settings", "get_app_info");
        let response = server.handle_http_request_with_scope(
            "POST",
            "/mcp",
            "disabledTools=",
            &headers,
            call.as_bytes(),
            true,
        );
        let body: Value = serde_json::from_slice(&response.body).expect("response");
        assert_eq!(body["result"]["isError"], true);
        drop(access);
        assert!(scope.revocation().load(Ordering::SeqCst));
        assert_eq!(
            server
                .handle_http_request_with_scope("POST", "/mcp", "", &headers, b"{}", true,)
                .status,
            401
        );
        server.stop();
    }

    #[test]
    fn crossagent_policy_reenable_requires_a_fresh_grant() {
        let (_dir, server) = test_mcp();
        let server = Arc::new(server);
        let issue = || server.scoped_access("thread", None, &[], ScopeRole::Crossagents, false);
        let first = issue().expect("initial grant");
        let headers = |access: &AppControlsSessionAccess| {
            match access.server() {
                McpServer::Http { headers, .. } => {
                    Some(vec![("authorization".into(), headers[0].value.clone())])
                }
                _ => None,
            }
            .expect("HTTP grant required")
        };
        let ping = |headers: &[(String, String)]| {
            let response = server.handle_http_request_with_scope(
                "POST",
                "/mcp",
                "",
                headers,
                br#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#,
                true,
            );
            serde_json::from_slice::<Value>(&response.body).expect("response")
        };
        let old_headers = headers(&first);
        assert!(ping(&old_headers).get("result").is_some());
        apply_app_controls_policy(
            &server.scopes,
            u64::MAX - 1,
            &json!({"disabledBuiltInMcpServers":{"crossagents":true}}),
        );
        assert!(first.is_revoked());
        assert!(issue().is_err());
        assert_eq!(ping(&old_headers)["error"]["code"], -32000);
        apply_app_controls_policy(
            &server.scopes,
            u64::MAX,
            &json!({"disabledBuiltInMcpServers":{"crossagents":false}}),
        );
        let next = issue().expect("fresh grant");
        let new_headers = headers(&next);
        assert!(old_headers != new_headers);
        assert_eq!(ping(&old_headers)["error"]["code"], -32000);
        drop(first);
        assert!(ping(&new_headers).get("result").is_some());
        drop(next);
        assert!(server.authorized_scope(&new_headers, true).is_none());
        server.stop();
    }

    #[test]
    fn crossagent_grants_are_separate_and_follow_policy() {
        let (_dir, server) = test_mcp();
        let server = Arc::new(server);
        let app = server
            .session_access("parent", None, &[])
            .expect("app grant");
        let cross = server
            .scoped_access(
                "parent",
                None,
                &["get_agent".into()],
                ScopeRole::Crossagents,
                true,
            )
            .expect("crossagent grant");
        let cross = CrossagentSessionAccess(cross);
        let revoked = cross.revocation();
        let headers = |grant: &AppControlsSessionAccess| {
            match grant.server() {
                McpServer::Http { headers, .. } => {
                    Some(vec![("authorization".into(), headers[0].value.clone())])
                }
                _ => None,
            }
            .expect("HTTP grant required")
        };
        let app_headers = headers(&app);
        let cross_headers = headers(&cross.0);
        let request = |headers: &[(String, String)], message: Value| {
            let response = server.handle_http_request_with_scope(
                "POST",
                "/mcp",
                "thread=other&disabledTools=",
                headers,
                message.to_string().as_bytes(),
                true,
            );
            serde_json::from_slice::<Value>(&response.body).expect("response")
        };
        let list = json!({"jsonrpc":"2.0","id":1,"method":"tools/list"});
        let cross_list = request(&cross_headers, list.clone());
        let names = cross_list["result"]["tools"].as_array().expect("tools");
        assert!(names.iter().any(|tool| tool["name"] == "list_runs"));
        assert!(names.iter().any(|tool| tool["name"] == "spawn_agent"));
        assert!(
            !names
                .iter()
                .any(|tool| tool["name"] == "get_agent" || tool["name"] == "poracode_read")
        );
        let app_list = request(&app_headers, list);
        assert!(
            !app_list["result"]["tools"]
                .as_array()
                .expect("tools")
                .iter()
                .any(|tool| tool["name"] == "list_runs")
        );
        let app_call = json!({"jsonrpc":"2.0","id":2,"method":"tools/call",
            "params":{"name":"poracode_read","arguments":{"operation":"get_settings"}}});
        assert_eq!(request(&cross_headers, app_call)["result"]["isError"], true);
        let cross_call = json!({"jsonrpc":"2.0","id":3,"method":"tools/call",
            "params":{"name":"list_runs","arguments":{}}});
        assert_eq!(request(&app_headers, cross_call)["result"]["isError"], true);
        apply_app_controls_policy(
            &server.scopes,
            u64::MAX,
            &json!({
                "disabledBuiltInMcpTools":{"crossagents":["list_runs"]}
            }),
        );
        let list = request(
            &cross_headers,
            json!({"jsonrpc":"2.0","id":4,"method":"tools/list"}),
        );
        assert!(
            !list["result"]["tools"]
                .as_array()
                .expect("tools")
                .iter()
                .any(|tool| tool["name"] == "list_runs")
        );
        drop(cross);
        assert!(revoked.load(Ordering::SeqCst));
        assert_eq!(
            server
                .handle_http_request_with_scope("POST", "/mcp", "", &cross_headers, b"{}", true,)
                .status,
            401
        );
        drop(app);
        server.stop();
    }

    #[test]
    fn crossagent_interrupt_fences_old_work_without_reviving_revoked_grants() {
        let (_dir, server) = test_mcp();
        let server = Arc::new(server);
        let grant = CrossagentSessionAccess(
            server
                .scoped_access("parent", None, &[], ScopeRole::Crossagents, false)
                .expect("grant"),
        );
        let old = grant.revocation();
        let list = server
            .handle_crossagent_message(
                &json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}),
                &McpThreadIdentity::default(),
                "unused",
                false,
            )
            .expect("tools");
        assert!(
            !list["result"]["tools"]
                .as_array()
                .expect("tools")
                .iter()
                .any(|tool| tool["name"] == "spawn_agent")
        );
        grant.interrupt_children();
        let current = grant.revocation();
        assert!(old.load(Ordering::SeqCst));
        assert!(!current.load(Ordering::SeqCst));
        assert!(!Arc::ptr_eq(&old, &current));
        assert!(!grant.is_revoked());
        apply_app_controls_policy(
            &server.scopes,
            u64::MAX,
            &json!({
                "disabledBuiltInMcpServers":{"crossagents":true}
            }),
        );
        assert!(current.load(Ordering::SeqCst));
        grant.interrupt_children();
        assert!(Arc::ptr_eq(&current, &grant.revocation()));
        assert!(
            server
                .scoped_access("parent", None, &[], ScopeRole::Crossagents, false)
                .is_err()
        );
        drop(grant);
        server.stop();
    }

    #[test]
    fn settings_commits_tighten_existing_session_grants() {
        let (_dir, server) = test_mcp();
        let server = Arc::new(server);
        let access = server.session_access("thread", None, &[]).expect("grant");
        let authority = Arc::clone(&server.settings.authority);
        authority
            .patch(
                json!({"disabledBuiltInMcpTools":{"app-controls":["get_settings"]}})
                    .as_object()
                    .expect("patch")
                    .clone(),
                None,
                crate::settings_authority::SettingsWriteOptions::user_ui(),
            )
            .expect("settings");
        assert!(
            access
                .scope
                .identity
                .lock()
                .expect("identity")
                .disabled_tools
                .contains(&"get_settings".to_owned())
        );
        drop(access);
        server.stop();
    }

    #[test]
    fn listener_shutdown_closes_partial_requests_and_rejects_dispatch() {
        let (_dir, server) = test_mcp();
        let server = Arc::new(server);
        let addr = server.start("127.0.0.1").expect("start listener");
        let mut client = TcpStream::connect(addr).expect("connect");
        // macOS can reject SO_RCVTIMEO after shutdown resets an unread request.
        client
            .set_read_timeout(Some(Duration::from_secs(2)))
            .expect("read timeout");
        client
            .write_all(b"POST /mcp HTTP/1.1\r\n")
            .expect("partial request");
        let deadline = Instant::now() + Duration::from_secs(2);
        while server.incoming.lock().unwrap().len() == 0 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(server.incoming.lock().unwrap().len(), 1);
        server.stop();
        let result = client.read(&mut [0u8; 1]);
        assert!(match result {
            Ok(0) => true,
            Err(error) => matches!(
                error.kind(),
                std::io::ErrorKind::ConnectionReset
                    | std::io::ErrorKind::ConnectionAborted
                    | std::io::ErrorKind::NotConnected
            ),
            _ => false,
        });
        assert_eq!(
            server
                .handle_http_request("POST", "/mcp", "", &[], b"{}")
                .status,
            503
        );
        assert!(server.listen_addr().is_none());
        let addr = server.start("127.0.0.1").expect("restart listener");
        assert!(TcpStream::connect(addr).is_ok());
        server.stop();
    }

    #[test]
    fn thread_history_projects_durable_runtime_notice() {
        let (dir, mcp) = test_mcp();
        let db = rusqlite::Connection::open(dir.path().join("state.sqlite")).expect("fixture");
        db.execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("seed");
        let identity = McpThreadIdentity::default();
        for operation in ["read_thread", "read_thread_history"] {
            let history = mcp
                .dispatch_tool(operation, &json!({ "threadId": "t" }), &identity)
                .expect("history");
            assert!(history.get("runtimeNotice").is_none());
        }
        db.execute_batch("
            INSERT INTO thread_runtime_gap_notices VALUES('t','gap2:s5','suspect','unclean-epoch',1,8,1,50,50);
        ").expect("notice");
        for operation in ["read_thread", "read_thread_history"] {
            let history = mcp
                .dispatch_tool(operation, &json!({ "threadId": "t" }), &identity)
                .expect("history");
            assert_eq!(
                history["runtimeNotice"],
                json!({
                    "kind": "history-incomplete", "source": "suspect", "reason": "unclean-epoch",
                    "refusedEvents": 1, "refusedBytes": 8, "acknowledgedCount": 1,
                    "firstAcknowledgedAt": 50, "lastAcknowledgedAt": 50
                })
            );
        }
        db.execute_batch("
            INSERT INTO thread_runtime_gaps(thread_id,episode_id,reason,refused_events,refused_bytes,epoch,created_at)
              VALUES ('t','766da4ab-0b20-4456-9cf0-7ee037449218','degraded',2,42,1,7);
        ").expect("gap");
        for operation in ["read_thread", "read_thread_history"] {
            let error = mcp
                .dispatch_tool(operation, &json!({ "threadId": "t" }), &identity)
                .expect_err("gap must refuse history");
            assert!(error.contains("unacknowledged runtime history gap"));
        }
    }
    #[test]
    fn mcp_settings_share_the_host_document_and_reject_stale_writes() {
        let (dir, mcp) = test_mcp();
        let identity = McpThreadIdentity::default();
        let (_, events) = mcp.events.subscribe();
        let authority = &mcp.settings.authority;
        crate::settings_authority::write_compat_settings_patch(
            Some(authority),
            None,
            &mcp.events,
            &json!({"themeMode":"light","usage":{"autoRefresh":true}}),
            Some(0),
            true,
            true,
        )
        .expect("host write");
        let _ = events.try_recv().expect("host event");
        assert_eq!(
            mcp.settings.read_redacted().expect("read")["themeMode"],
            "light"
        );
        for version in [json!(0), json!("bad")] {
            assert!(
                mcp.dispatch_operation(
                    "update_settings",
                    &json!({"patch":{"themeMode":"dark"}, "expectedVersion":version}),
                    &identity
                )
                .is_err()
            );
        }
        assert!(events.try_recv().is_err());
        mcp.dispatch_operation("update_settings", &json!({"patch":{"themeMode":"dark","usage":{"refreshIntervalMinutes":10}},"expectedVersion":1}), &identity).expect("agent write");
        let (_, raw) = events.try_recv().expect("agent event");
        assert_eq!(
            serde_json::from_str::<Value>(&raw).expect("event")["event"]["version"],
            2
        );
        assert!(events.try_recv().is_err());
        let reopened =
            crate::settings_authority::SettingsAuthority::open(dir.path()).expect("reopen");
        let saved = reopened.read_full().expect("read").settings;
        assert_eq!(saved["themeMode"], "dark");
        assert_eq!(saved["usage"]["autoRefresh"], true);
        assert_eq!(saved["usage"]["refreshIntervalMinutes"], 10);
        assert!(mcp.db.legacy_shared_settings().expect("db").is_none());
    }

    #[test]
    fn settings_redacts_global_and_machine_agent_secrets() {
        let settings = json!({
            "agentSettings": {
                "grok": { "sdkApiKey": "global-secret", "allowModelTraining": true },
                "cursor": { "sdkApiKey": "legacy-secret" },
                "other": { "mode": "normal" }
            },
            "machineSettings": {
                "remote": { "agentSettings": { "grok": { "sdkApiKey": "machine-secret" } } }
            }
        });
        let redacted = redact_shared_settings(&settings);
        assert_eq!(
            redacted["agentSettings"]["grok"]["sdkApiKey"],
            REDACTED_VALUE
        );
        assert_eq!(
            redacted["agentSettings"]["cursor"]["sdkApiKey"],
            REDACTED_VALUE
        );
        assert_eq!(
            redacted["machineSettings"]["remote"]["agentSettings"]["grok"]["sdkApiKey"],
            REDACTED_VALUE
        );
        assert_eq!(
            redacted["agentSettings"]["grok"]["allowModelTraining"],
            true
        );
        assert_eq!(redacted["agentSettings"]["other"]["mode"], "normal");
    }

    #[test]
    fn settings_reject_effective_consent_and_secret_removal() {
        let current = json!({
            "agentSettings": { "grok": { "allowModelTraining": true, "sdkApiKey": "secret" } },
            "machineSettings": {
                "remote": { "agentSettings": { "cursor": { "allowModelTraining": false } } }
            }
        });
        let mut merged = current.clone();
        merged["agentSettings"]["grok"]["allowModelTraining"] = Value::Null;
        assert_eq!(
            validate_agent_settings_change(&current, &merged),
            Err(SettingsAuthorityError::ForbiddenKey(
                "allowModelTraining".to_owned()
            ))
        );
        let mut merged = current.clone();
        merged["machineSettings"] = Value::Null;
        assert_eq!(
            validate_agent_settings_change(&current, &merged),
            Err(SettingsAuthorityError::ForbiddenKey(
                "allowModelTraining".to_owned()
            ))
        );
        let mut merged = current.clone();
        merged["agentSettings"]["grok"] = Value::Null;
        assert!(validate_agent_settings_change(&current, &merged).is_err());
        let mut merged = current.clone();
        merged["agentSettings"]["grok"]["sdkApiKey"] = Value::Null;
        assert_eq!(
            validate_agent_settings_change(&current, &merged),
            Err(SettingsAuthorityError::ForbiddenKey("sdkApiKey".to_owned()))
        );
        let mut merged = current.clone();
        merged["agentSettings"]["grok"]["mode"] = json!("normal");
        assert_eq!(validate_agent_settings_change(&current, &merged), Ok(()));
    }

    #[test]
    fn settings_authority_blocks_privacy_write_by_default() {
        let (_dir, mcp) = test_mcp();
        assert!(!mcp.settings.allow_privacy_write);

        // Attempt to change privacy telemetry consent via SettingsAuthority.
        let err = mcp
            .settings
            .update_settings(&json!({ "privacy": { "telemetryEnabled": true } }), None)
            .expect_err("privacy write must be refused");
        assert_eq!(
            err,
            SettingsAuthorityError::ProtectedKey("privacy".to_owned())
        );

        // Attempt via MCP tools/call update_settings (and via poracode_run).
        let call = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "poracode_run",
                "arguments": {
                    "operation": "update_settings",
                    "params": {
                        "patch": { "privacy": { "telemetryEnabled": true } }
                    }
                }
            }
        });
        let resp = mcp.handle_http_request(
            "POST",
            "/mcp",
            "",
            &[(
                "authorization".to_owned(),
                "Bearer secret-mcp-token".to_owned(),
            )],
            call.to_string().as_bytes(),
        );
        assert_eq!(resp.status, 200);
        let body: Value = serde_json::from_slice(&resp.body).expect("json");
        assert_eq!(body["result"]["isError"], true);
        let text = body["result"]["content"][0]["text"].as_str().unwrap_or("");
        assert!(text.contains("privacy"));

        // Non-protected setting succeeds.
        let ok_call = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "poracode_run",
                "arguments": {
                    "operation": "update_settings",
                    "params": {
                        "patch": { "themeMode": "dark" }
                    }
                }
            }
        });
        let resp2 = mcp.handle_http_request(
            "POST",
            "/mcp",
            "",
            &[(
                "authorization".to_owned(),
                "Bearer secret-mcp-token".to_owned(),
            )],
            ok_call.to_string().as_bytes(),
        );
        let body2: Value = serde_json::from_slice(&resp2.body).expect("json");
        assert_ne!(body2["result"]["isError"], true);
    }

    #[test]
    fn mcp_rejects_process_launch_overrides() {
        let (_dir, mcp) = test_mcp();
        let reply = mcp
            .handle_jsonrpc_message(
                &json!({"jsonrpc":"2.0","id":1,"method":"tools/call",
                    "params":{"name":"create_thread","arguments":{"commandOverride":"sh"}}}),
                &McpThreadIdentity::default(),
            )
            .expect("tool reply");
        assert_eq!(reply["result"]["isError"], true);
        assert!(
            reply["result"]["content"][0]["text"]
                .as_str()
                .expect("error text")
                .contains("Process launch overrides")
        );
    }

    #[test]
    fn mcp_query_preserves_encoded_identity_and_repeated_disables() {
        let identity = McpThreadIdentity::from_query(
            "thread=thread%26one&title=A%2BB%26C&disable=get_thread&disable=update_settings&disabledTools=search%2Clist_threads",
        );
        assert_eq!(identity.thread_id.as_deref(), Some("thread&one"));
        assert_eq!(identity.title.as_deref(), Some("A+B&C"));
        assert_eq!(
            identity.disabled_tools,
            ["get_thread", "update_settings", "search", "list_threads"]
        );
    }

    #[test]
    fn mcp_only_accepts_advertised_tools_as_direct_calls() {
        let (_dir, mcp) = test_mcp();
        let identity = McpThreadIdentity::default();
        let call = |name: &str, arguments: Value| {
            mcp.handle_jsonrpc_message(
                &json!({"jsonrpc":"2.0","id":1,"method":"tools/call",
                    "params":{"name":name,"arguments":arguments}}),
                &identity,
            )
            .expect("tool reply")
        };
        let direct = call("get_settings", json!({}));
        assert_eq!(direct["result"]["isError"], true);
        assert!(
            direct["result"]["content"][0]["text"]
                .as_str()
                .expect("error text")
                .contains("Unknown tool")
        );
        let gateway = call("poracode_read", json!({"operation":"get_settings"}));
        assert_ne!(gateway["result"]["isError"], true);
        let restricted = McpThreadIdentity::from_query("disable=get_settings");
        let denied = mcp
            .handle_jsonrpc_message(
                &json!({"jsonrpc":"2.0","id":2,"method":"tools/call",
                    "params":{"name":"poracode_read","arguments":{"operation":"get_settings"}}}),
                &restricted,
            )
            .expect("restricted reply");
        assert_eq!(denied["result"]["isError"], true);
    }

    #[test]
    fn mcp_enforces_auth_initialize_tools_list_and_read_only_gateway() {
        let (_dir, mcp) = test_mcp();
        // Unauthorized -> 401
        let unauth = mcp.handle_http_request("POST", "/mcp", "", &[], b"{}");
        assert_eq!(unauth.status, 401);

        // Initialize -> 200 with protocolVersion 2025-03-26
        let init = mcp.handle_http_request(
            "POST",
            "/mcp",
            "",
            &[("x-poracode-token".to_owned(), "secret-mcp-token".to_owned())],
            br#"{"jsonrpc":"2.0","id":1,"method":"initialize"}"#,
        );
        assert_eq!(init.status, 200);
        let init_json: Value = serde_json::from_slice(&init.body).expect("init json");
        assert_eq!(init_json["result"]["protocolVersion"], MCP_PROTOCOL_VERSION);

        // poracode_read rejects mutating operation
        let bad_read = mcp.handle_http_request(
            "POST",
            "/mcp",
            "",
            &[("authorization".to_owned(), "Bearer secret-mcp-token".to_owned())],
            br#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"poracode_read","arguments":{"operation":"update_settings","params":{"patch":{"themeMode":"light"}}}}}"#,
        );
        let bad_json: Value = serde_json::from_slice(&bad_read.body).expect("bad read json");
        assert_eq!(bad_json["result"]["isError"], true);
    }

    #[test]
    fn mcp_redaction_and_restoration_preserve_secrets_across_round_trip() {
        let stdio = json!({
            "id": "s1",
            "name": "LocalTool",
            "transport": {
                "type": "stdio",
                "command": "npx",
                "args": ["-y", "demo", "--api-key=secret-arg", "--verbose=1"],
                "env": { "OPENAI_API_KEY": "sk-secret" }
            }
        });
        let redacted_stdio = redact_mcp_server(&stdio);
        assert_eq!(
            redacted_stdio["transport"]["args"],
            json!(["-y", "demo", "--api-key=«redacted»", "--verbose=1"])
        );
        assert_eq!(
            redacted_stdio["transport"]["env"]["OPENAI_API_KEY"],
            json!("«redacted»")
        );
        assert!(contains_mcp_redaction(&redacted_stdio["transport"]));
        let restored_stdio =
            restore_redacted_mcp_transport(&redacted_stdio["transport"], &stdio["transport"]);
        assert_eq!(restored_stdio, stdio["transport"]);
        assert!(!contains_mcp_redaction(&restored_stdio));

        let http = json!({
            "id": "s2",
            "name": "RemoteTool",
            "transport": {
                "type": "http",
                "url": "https://user:pass@mcp.example.com/mcp?token=abc123&mode=read#frag",
                "headers": { "Authorization": "Bearer secret-hdr" }
            }
        });
        let redacted_http = redact_mcp_server(&http);
        assert_eq!(
            redacted_http["transport"]["url"],
            json!("https://mcp.example.com/mcp?token=«redacted»&mode=«redacted»")
        );
        assert_eq!(
            redacted_http["transport"]["headers"]["Authorization"],
            json!("«redacted»")
        );
        let restored_http =
            restore_redacted_mcp_transport(&redacted_http["transport"], &http["transport"]);
        assert_eq!(restored_http["headers"], http["transport"]["headers"]);
        assert_eq!(
            restored_http["url"],
            json!("https://mcp.example.com/mcp?token=abc123&mode=read")
        );
    }

    #[test]
    fn settings_authority_blocks_case_variant_and_nested_privacy_keys() {
        let dir = tempfile::tempdir().expect("tempdir");
        let settings = Arc::new(
            crate::settings_authority::SettingsAuthority::open(dir.path()).expect("authority"),
        );
        let authority = SettingsAuthority::new(settings, Arc::new(EventBus::new()));

        for payload in [
            json!({ "Privacy": { "telemetryEnabled": true } }),
            json!({ "_privacy_": { "telemetryEnabled": true } }),
            json!({ "custom": { "privacy": { "telemetryEnabled": true } } }),
            json!({ "items": [{ "PRIVACY": true }] }),
        ] {
            let err = authority
                .update_settings(&payload, None)
                .expect_err("privacy write must be blocked");
            assert!(
                matches!(err, SettingsAuthorityError::ProtectedKey(ref key) if key == "privacy"),
                "unexpected error for {payload}: {err:?}"
            );
        }
    }

    #[test]
    fn settings_authority_blocks_remote_access_exposure_changes() {
        let (_dir, mcp) = test_mcp();
        for key in [
            "remoteAccessEnabled",
            "remoteAccessLanAllowed",
            "remoteAccessLanEnabled",
            "REMOTE_ACCESS_LAN_ALLOWED",
        ] {
            let err = mcp
                .settings
                .update_settings(&json!({ (key): true }), None)
                .expect_err("agent must not change network exposure");
            assert!(matches!(err, SettingsAuthorityError::ProtectedKey(_)));
        }
    }
}
