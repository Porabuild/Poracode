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
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::db::{EmbeddedDb, ProjectNotesSave, SettingsUpdateError, find_forbidden_setting_key};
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
    db: Arc<EmbeddedDb>,
    events: Arc<EventBus>,
    pub allow_privacy_write: bool,
}

impl SettingsAuthority {
    /// Construct a settings authority for agent/MCP callers (`allow_privacy_write = false`).
    pub fn new(db: Arc<EmbeddedDb>, events: Arc<EventBus>) -> Self {
        Self {
            db,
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
        let doc = self
            .db
            .settings()
            .map_err(SettingsAuthorityError::Database)?;
        let raw = doc.get("settings").cloned().unwrap_or_else(|| json!({}));
        Ok(redact_shared_settings(&raw))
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

        if patch_map.is_empty() {
            let ver = self.db.settings_version();
            return Ok((json!({}), ver));
        }

        // Deep-merge against current settings so nested objects merge cleanly.
        let current_doc = self
            .db
            .settings()
            .map_err(SettingsAuthorityError::Database)?;
        let current_settings = current_doc
            .get("settings")
            .and_then(|s| s.get("shared-settings").or(Some(s)))
            .cloned()
            .unwrap_or_else(|| json!({}));
        let merged_patch = deep_merge_patch(&current_settings, patch);

        self.db
            .update_shared_settings(&merged_patch, expected_version, &self.events)
            .map_err(|err| match err {
                SettingsUpdateError::Conflict { current_version } => {
                    SettingsAuthorityError::Conflict { current_version }
                }
                SettingsUpdateError::Invalid(msg) => SettingsAuthorityError::Invalid(msg),
            })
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
    native_supervisor: Option<Arc<crate::native_supervisor::NativeSupervisor>>,
    supervisor_bridge: Option<Arc<SupervisorBridgeClient>>,
    tools: Vec<ToolSpec>,
    tools_by_name: HashMap<&'static str, usize>,
    stop: Arc<AtomicBool>,
    listener_addr: Mutex<Option<SocketAddr>>,
    accept_thread: Mutex<Option<JoinHandle<()>>>,
}

impl AppControlsMcpServer {
    /// Construct a new `app-controls` MCP router with `allow_privacy_write = false`.
    pub fn new(
        token: String,
        app_version: String,
        db: Arc<EmbeddedDb>,
        events: Arc<EventBus>,
        supervisor_bridge: Option<Arc<SupervisorBridgeClient>>,
    ) -> Self {
        let settings = SettingsAuthority::new(Arc::clone(&db), Arc::clone(&events));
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
        }
    }

    /// Attach the embedded native Rust supervisor (Phase 6a).
    pub fn with_native_supervisor(
        mut self,
        native: Arc<crate::native_supervisor::NativeSupervisor>,
    ) -> Self {
        self.native_supervisor = Some(native);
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

    /// Bind and start serving `/mcp` on a dedicated loopback/WSL-accessible TCP socket.
    pub fn start(self: &Arc<Self>, bind_host: &str) -> Result<SocketAddr, String> {
        let listener =
            TcpListener::bind((bind_host, 0)).map_err(|e| format!("mcp ingress bind: {e}"))?;
        let addr = listener
            .local_addr()
            .map_err(|e| format!("mcp ingress local_addr: {e}"))?;
        *self.listener_addr.lock().unwrap_or_else(|p| p.into_inner()) = Some(addr);
        self.stop.store(false, Ordering::SeqCst);
        let server = Arc::clone(self);
        let handle = thread::Builder::new()
            .name("hostd-app-controls-mcp".to_owned())
            .spawn(move || {
                while !server.stop.load(Ordering::SeqCst) {
                    let Ok((stream, _peer)) = listener.accept() else {
                        break;
                    };
                    if server.stop.load(Ordering::SeqCst) {
                        break;
                    }
                    let conn_server = Arc::clone(&server);
                    let _ = thread::Builder::new()
                        .name("hostd-mcp-conn".to_owned())
                        .spawn(move || {
                            serve_mcp_connection(&conn_server, stream);
                        });
                }
            })
            .map_err(|e| format!("mcp ingress thread spawn failed: {e}"))?;
        *self.accept_thread.lock().unwrap_or_else(|p| p.into_inner()) = Some(handle);
        Ok(addr)
    }

    /// Stop the standalone listener if started.
    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(addr) = self.listen_addr() {
            let wake_ip = if addr.ip().is_unspecified() {
                "127.0.0.1".to_owned()
            } else {
                addr.ip().to_string()
            };
            let _ = TcpStream::connect((wake_ip.as_str(), addr.port()));
        }
        if let Some(handle) = self
            .accept_thread
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take()
        {
            let _ = handle.join();
        }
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
        if !self.is_authorized(headers) {
            return McpHttpResponse::json(401, json!({ "error": "unauthorized" }), Vec::new());
        }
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

        let identity = McpThreadIdentity::from_query(raw_query);
        if let Some(batch) = parsed.as_array() {
            let mut replies = Vec::new();
            for item in batch {
                if let Some(reply) = self.handle_jsonrpc_message(item, &identity) {
                    replies.push(reply);
                }
            }
            return McpHttpResponse::json(200, Value::Array(replies), resp_headers);
        }

        match self.handle_jsonrpc_message(&parsed, &identity) {
            Some(reply) => McpHttpResponse::json(200, reply, resp_headers),
            None => McpHttpResponse::empty(202, resp_headers),
        }
    }

    fn is_authorized(&self, headers: &[(String, String)]) -> bool {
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
        !candidate.is_empty() && constant_time_token_eq(candidate, &self.token)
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
                if !self.tools_by_name.contains_key(name) {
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
                let expected = args.get("expectedVersion").and_then(Value::as_i64);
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
                self.db
                    .thread_history(id)?
                    .ok_or_else(|| "Thread not found.".to_owned())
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
        if self.native_supervisor.is_none() && self.supervisor_bridge.is_none() {
            return Err("Supervisor bridge is not configured on this host.".to_owned());
        }
        crate::native_supervisor::dispatch_native_or_bridge(
            self.native_supervisor.as_deref(),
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

fn serve_mcp_connection(server: &AppControlsMcpServer, mut stream: TcpStream) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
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
        let Ok(n) = stream.read(&mut chunk) else {
            return;
        };
        if n == 0 {
            return;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(content_length);

    let resp = server.handle_http_request(&method, &path, &raw_query, &headers, &body);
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
            "Read full thread history.",
            true,
            true,
            json!({"type":"object","required":["threadId"],"properties":{"threadId":{"type":"string"}}}),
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
            None,
        );
        (dir, server)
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
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
        let bus = Arc::new(EventBus::new());
        let authority = SettingsAuthority::new(Arc::clone(&db), Arc::clone(&bus));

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
}
