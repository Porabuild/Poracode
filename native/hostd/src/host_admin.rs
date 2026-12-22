//! Host administration command executor (`hostAdminProtocol.ts` / `hostAdministration.ts`).
//!
//! Backs the `/control` `"admin"` operation for `adminVersion` 1..=24 across:
//! - remote client sessions & pairing grants (`clients-*`, `pairings-*`)
//! - persisted projects & sessions (`projects-*`, `sessions-*`, `sessions-export-*`)
//! - provider discovery, profiles, and custom ACP agents (`providers-*`, `custom-providers`)
//! - authentication, plugin accounts, and MCP credentials (`auth-*`, `plugin-accounts-*`, `mcp-auth-*`, `integration-auth-cancel`)
//! - plugin & MCP inventories, configuration, and catalogs (`plugins-*`, `mcp-*`, `catalogs-*`, `package-*`, `plugin-enabled`)
//! - controlled CLI runs (`run-*`)

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use aws_lc_rs::hmac;
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use poracode_hostdb_writer::export_session::export_session;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::auth::{ALL_SCOPES, AuthError, AuthStore, OPERATOR_SCOPES, PairingOptions};
use crate::db::EmbeddedDb;
use crate::events::EventBus;
use crate::settings_authority::{SettingsAuthority, SettingsAuthorityError, SettingsWriteOptions};
use crate::supervisor_bridge::SupervisorBridgeClient;

pub const HOST_ADMIN_MIN_VERSION: u64 = 1;
pub const HOST_ADMIN_MAX_VERSION: u64 = 24;
pub const HOST_ADMIN_MAX_REQUEST_BYTES: usize = 65_536;
pub const HOST_ADMIN_MAX_RESPONSE_BYTES: usize = 1_048_576;
pub const HOST_ADMIN_INTEGRATION_ACCOUNT_FORMAT_VERSION: u64 = 1;
pub const HOST_ADMIN_SESSION_FORMAT_VERSION: u64 = 1;
pub const HOST_ADMIN_INVENTORY_FORMAT_VERSION: u64 = 1;
pub const HOST_ADMIN_MCP_CHANGE_FORMAT_VERSION: u64 = 1;
pub const HOST_ADMIN_MCP_DEFINITION_FORMAT_VERSION: u64 = 2;
pub const HOST_ADMIN_CATALOG_FORMAT_VERSION: u64 = 1;
pub const HOST_PROJECT_INVENTORY_VERSION: u64 = 1;
pub const SESSION_EXPORT_FORMAT_VERSION: u64 = 1;
pub const SESSION_EXPORT_CHUNK_BYTES: usize = 65_536;
const SESSION_EXPORT_BUFFER_LIMIT: usize = 128 * 1024 * 1024;
const SESSION_EXPORT_IDLE_TTL_MS: u128 = 5 * 60 * 1_000;
pub const HOST_RUN_FORMAT_VERSION: u64 = 1;
pub const HOST_RUN_TOOL_EVENT_FORMAT_VERSION: u64 = 2;
pub const HOST_RUN_CHUNK_BYTES: usize = 32_768;
pub const HOST_RUN_BUFFER_BYTES: usize = 1_048_576;
pub const HOST_RUN_TOOL_SUMMARY_BYTES: usize = 2_048;
pub const HOST_RUN_REQUEST_BYTES: usize = 24_576;
pub const HOST_RUN_MAX_FILES: usize = 16;
pub const HOST_RUN_MAX_FILE_BYTES: u64 = 20 * 1024 * 1024;
const HOST_RUN_MAX_CONCURRENT: usize = 4;
const HOST_RUN_IDLE_TTL_MS: u128 = 5 * 60 * 1_000;
pub const HOST_ADMIN_PAIRING_DEFAULT_TTL_MS: u64 = 10 * 60 * 1_000;
pub const HOST_ADMIN_PAIRING_MAX_TTL_MS: u64 = 24 * 60 * 60 * 1_000;
pub const CUSTOM_ACP_AGENTS_VERSION: u64 = 1;
const STATUS_CACHE_VERSION: u64 = 93;
const MINIMUM_COMPATIBLE_STATUS_CACHE_VERSION: u64 = 67;
const ENCRYPTED_SECRET_PREFIXES: [&str; 3] = ["safe:", "lc-safe:v1:", "plaintext:"];

const BUILTIN_AGENT_IDS: [&str; 25] = [
    "claude",
    "codex",
    "opencode",
    "gemini",
    "copilot",
    "droid",
    "cursor",
    "amp",
    "pi",
    "kimi",
    "qwen",
    "auggie",
    "goose",
    "kilo",
    "vibe",
    "cline",
    "roo",
    "cagent",
    "fast-agent",
    "crow",
    "omp",
    "hermes",
    "deepagents",
    "grok",
    "devin",
];

const VIEWER_SCOPES: [&str; 1] = ["session:read"];
const AGENT_PROFILE_DRIVERS: [(&str, Option<&str>); 3] = [
    ("devin", Some("DEVIN_API_KEY")),
    ("grok", Some("XAI_API_KEY")),
    ("opencode", None),
];

#[derive(Clone, Debug)]
pub struct HostAdminConfig {
    pub base_dir: PathBuf,
    pub database_path: PathBuf,
    pub profile_namespace: String,
    pub http_base_url: Option<String>,
}

/// Active check closure supplied by the control server so long-running admin
/// handlers abort cleanly if shutdown begins or ownership is lost.
pub type ActiveGuard<'a> = &'a dyn Fn() -> Result<(), String>;

struct RunWatch {
    events: Arc<EventBus>,
    subscription: String,
    stop: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}

impl Drop for RunWatch {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        self.events.unsubscribe(&self.subscription);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

#[derive(Debug)]
struct ExportSessionState {
    thread_id: String,
    data: Mutex<Vec<u8>>,
    sha256: Mutex<Option<String>>,
    finished: AtomicBool,
    error: Mutex<Option<String>>,
    cancelled: AtomicBool,
    last_access_ms: Mutex<u128>,
    condvar: Condvar,
}

#[derive(Clone, Debug)]
struct PendingRunRequest {
    request_token: String,
    request_type: String,
    payload: Value,
    server_request_id: Value,
    incarnation: u64,
}

#[derive(Debug)]
struct HostRunState {
    run_id: String,
    thread_id: String,
    format_version: u64,
    interactive: bool,
    tool_events: bool,
    started: bool,
    finished: bool,
    terminal_state: Option<String>,
    history_committed: bool,
    retirement_confirmed: bool,
    error: Option<String>,
    prompt: String,
    project_id: String,
    agent_kind: String,
    runtime_variant: Option<String>,
    model: String,
    effort: Option<String>,
    approval_policy: Option<String>,
    sandbox_mode: Option<String>,
    attachments: Vec<Value>,
    resume: bool,
    events: Vec<Value>,
    buffer_bytes: usize,
    pending_request: Option<PendingRunRequest>,
    last_access_ms: u128,
}

#[derive(Debug)]
struct AuthSessionState {
    session_id: String,
    agent_kind: String,
    output: Vec<u8>,
    closed: bool,
}

#[derive(Debug, Default)]
struct IntegrationOpState {
    cancelled: bool,
    flow_id: Option<String>,
}

pub struct HostAdminService {
    config: HostAdminConfig,
    db: Arc<EmbeddedDb>,
    settings: Option<Arc<SettingsAuthority>>,
    auth: Option<Arc<AuthStore>>,
    events: Arc<EventBus>,
    native_supervisor: Option<Arc<crate::native_supervisor::NativeSupervisor>>,
    supervisor_bridge: Option<Arc<SupervisorBridgeClient>>,
    hmac_secret: [u8; 32],
    secret_key_cache: Mutex<Option<[u8; 32]>>,
    minted_pairings: Mutex<HashMap<String, String>>,
    exports: Mutex<HashMap<String, Arc<ExportSessionState>>>,
    runs: Mutex<HashMap<String, Arc<Mutex<HostRunState>>>>,
    auth_sessions: Mutex<HashMap<String, AuthSessionState>>,
    integration_ops: Mutex<HashMap<String, IntegrationOpState>>,
    runtime_endpoint: Mutex<Option<String>>,
}

impl HostAdminService {
    pub fn new(
        config: HostAdminConfig,
        db: Arc<EmbeddedDb>,
        settings: Option<Arc<SettingsAuthority>>,
        auth: Option<Arc<AuthStore>>,
        events: Arc<EventBus>,
        supervisor_bridge: Option<Arc<SupervisorBridgeClient>>,
    ) -> Self {
        let mut hmac_secret = [0u8; 32];
        if getrandom::fill(&mut hmac_secret).is_err() {
            let fallback = Uuid::new_v4().as_bytes().to_vec();
            for (index, byte) in hmac_secret.iter_mut().enumerate() {
                *byte = fallback[index % fallback.len()];
            }
        }
        let runtime_endpoint = config.http_base_url.clone();
        Self {
            config,
            db,
            settings,
            auth,
            events,
            native_supervisor: None,
            supervisor_bridge,
            hmac_secret,
            secret_key_cache: Mutex::new(None),
            minted_pairings: Mutex::new(HashMap::new()),
            exports: Mutex::new(HashMap::new()),
            runs: Mutex::new(HashMap::new()),
            auth_sessions: Mutex::new(HashMap::new()),
            integration_ops: Mutex::new(HashMap::new()),
            runtime_endpoint: Mutex::new(runtime_endpoint),
        }
    }

    pub fn with_native_supervisor(
        mut self,
        native: Arc<crate::native_supervisor::NativeSupervisor>,
    ) -> Self {
        self.native_supervisor = Some(native);
        self
    }

    pub fn set_http_endpoint(&self, endpoint: Option<String>) {
        if let Some(ep) = endpoint {
            let mut guard = lock_mutex(&self.runtime_endpoint);
            *guard = Some(ep);
        }
    }

    /// Returns true if the parsed admin request payload has a valid outer
    /// envelope, `adminVersion` (1..=24), and known action for that version.
    pub fn validate_request_envelope(payload: &Value) -> bool {
        parse_and_validate_admin_request(payload).is_ok()
    }

    /// Returns true if the parsed admin request payload represents a read-only
    /// action that must bypass control-server receipt retention.
    pub fn is_readonly_request(payload: &Value) -> bool {
        let Some(cmd) = payload.get("command").and_then(Value::as_object) else {
            return false;
        };
        let Some(action) = cmd.get("action").and_then(Value::as_str) else {
            return false;
        };
        if action == "custom-providers" {
            return matches!(
                cmd.get("command")
                    .and_then(|inner| inner.get("action"))
                    .and_then(Value::as_str),
                Some("list" | "inspect" | "check-add")
            );
        }
        is_readonly_admin_action(action)
    }

    /// Parse an `"admin"` control payload (`{ adminVersion, command }`), validate
    /// the strict version gate, and execute the command.
    ///
    /// Returns `Err(invalid_msg)` when the outer envelope / `adminVersion` /
    /// action-to-version mapping is structurally invalid (caller maps to
    /// `hostControlErrorCodeSchema: "invalid-request"`), and `Ok(result)` with
    /// `{ adminVersion, outcome: { ok: true, data } | { ok: false, error } }`.
    pub fn execute_request(
        &self,
        payload: &Value,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let (admin_version, command) = parse_and_validate_admin_request(payload)?;
        match self.execute_command(admin_version, &command, is_active) {
            Ok(data) => {
                if let Err(err) = is_active() {
                    return Ok(admin_error_result(admin_version, &err));
                }
                Ok(json!({
                    "adminVersion": admin_version,
                    "outcome": {
                        "ok": true,
                        "data": data,
                    }
                }))
            }
            Err(error) => Ok(admin_error_result(admin_version, &error)),
        }
    }

    /// Cancel all in-flight exports and runs during shutdown.
    pub fn dispose(&self) {
        let exports: Vec<Arc<ExportSessionState>> = {
            let mut guard = lock_mutex(&self.exports);
            guard.drain().map(|(_, state)| state).collect()
        };
        for state in exports {
            state.cancelled.store(true, Ordering::SeqCst);
            state.condvar.notify_all();
        }
        let runs: Vec<Arc<Mutex<HostRunState>>> = {
            let mut guard = lock_mutex(&self.runs);
            guard.drain().map(|(_, state)| state).collect()
        };
        for state in runs {
            let mut run = lock_mutex(&state);
            run.finished = true;
            if run.terminal_state.is_none() {
                run.terminal_state = Some("cancelled".to_owned());
            }
            run.retirement_confirmed = true;
        }
    }

    fn execute_command(
        &self,
        admin_version: u64,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        is_active()?;
        let action = command
            .get("action")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing command action.".to_owned())?;

        match action {
            // Clients & pairings
            "clients-list" => self.handle_clients_list(),
            "clients-revoke" => self.handle_clients_revoke(command),
            "pairings-list" => self.handle_pairings_list(),
            "pairings-create" => self.handle_pairings_create(command),
            "pairings-revoke" => self.handle_pairings_revoke(command),

            // Projects
            "projects-list" => self.handle_projects_list(command),
            "projects-inspect" => self.handle_projects_inspect(command),
            "projects-add" => self.handle_projects_add(command),

            // Sessions
            "sessions-list" => self.handle_sessions_list(command),
            "sessions-inspect" => self.handle_sessions_inspect(command),
            "sessions-stop" => self.handle_sessions_stop(command),
            "sessions-update" => self.handle_sessions_update(command),
            "sessions-export-start" => self.handle_sessions_export_start(command, is_active),
            "sessions-export-read" => self.handle_sessions_export_read(command, is_active),
            "sessions-export-cancel" => self.handle_sessions_export_cancel(command),

            // Providers & custom ACP agents
            "providers-list" => self.handle_providers_list(command),
            "providers-inventory" => self.handle_providers_inventory(command),
            "providers-catalog" => self.handle_providers_catalog(),
            "providers-drivers" => self.handle_providers_drivers(),
            "providers-check-add" => self.handle_providers_check_add(command),
            "providers-add" => self.handle_providers_add(command, is_active),
            "providers-prepare-configuration" => {
                self.handle_providers_prepare_configuration(command)
            }
            "providers-configure" => self.handle_providers_configure(command, false, is_active),
            "providers-configure-checked" => {
                self.handle_providers_configure(command, true, is_active)
            }
            "providers-remove" => self.handle_providers_remove(command, is_active),
            "providers-unset-environment" => {
                self.handle_providers_unset_environment(command, is_active)
            }
            "providers-install" => self.handle_providers_install(command),
            "custom-providers" => self.handle_custom_providers(command, is_active),

            // Auth & integration accounts
            "auth-methods" => self.handle_auth_methods(command),
            "auth-accounts" => self.handle_auth_accounts(command),
            "auth-login" => self.handle_auth_login(command),
            "auth-logout" => self.handle_auth_logout(command),
            "auth-read" => self.handle_auth_read(command),
            "auth-write" => self.handle_auth_write(command),
            "auth-close" => self.handle_auth_close(command),
            "plugin-accounts-list" => self.handle_plugin_accounts_list(command),
            "plugin-account-select" => self.handle_plugin_account_select(command),
            "plugin-account-logout" => self.handle_plugin_account_logout(command),
            "mcp-auth-status" => self.handle_mcp_auth_status(command),
            "mcp-auth-logout" => self.handle_mcp_auth_logout(command),
            "mcp-auth-start" => self.handle_mcp_auth_start(command),
            "mcp-auth-wait" => self.handle_mcp_auth_wait(command),
            "plugin-account-start" => self.handle_plugin_account_start(command),
            "plugin-account-wait" => self.handle_plugin_account_wait(command),
            "integration-auth-cancel" => self.handle_integration_auth_cancel(command),

            // Plugins & MCP servers & catalogs
            "plugins-list" => self.handle_plugins_list(false),
            "plugins-refresh" => self.handle_plugins_list(true),
            "mcp-list" => self.handle_mcp_list(),
            "mcp-inspect" => self.handle_mcp_inspect(command),
            "mcp-check-add" => self.handle_mcp_check_add(command),
            "mcp-add" => self.handle_mcp_add(command, is_active),
            "mcp-prepare-configuration" => self.handle_mcp_prepare_configuration(command),
            "mcp-configure-checked" => self.handle_mcp_configure_checked(command, is_active),
            "mcp-set-enabled" => self.handle_mcp_set_enabled(command, is_active),
            "mcp-remove" => self.handle_mcp_remove(command, is_active),
            "catalogs-list" | "catalogs-add" | "catalogs-inspect" | "catalogs-refresh"
            | "catalogs-remove" | "package-inspect" | "package-install" | "package-update"
            | "package-remove" | "plugin-enabled" => {
                self.handle_plugin_catalog(action, command, is_active)
            }

            // Controlled CLI runs
            "run-options" => self.handle_run_options(command),
            "run-prepare" => self.handle_run_prepare(command, false, is_active),
            "run-files-prepare" => self.handle_run_prepare(command, true, is_active),
            "run-resume-prepare" => self.handle_run_resume_prepare(command, false, is_active),
            "run-resume-files-prepare" => self.handle_run_resume_prepare(command, true, is_active),
            "run-directory-options" | "run-directory-prepare" | "run-directory-files-prepare" => {
                self.handle_run_directory(action, command, is_active)
            }
            "run-interactive-prepare" => self.handle_run_interactive_prepare(command, is_active),
            "run-tool-events-prepare" => self.handle_run_tool_events_prepare(command, is_active),
            "run-start" => self.handle_run_start(command, is_active),
            "run-read" => self.handle_run_read(command),
            "run-cancel" => self.handle_run_cancel(command),
            "run-request-read" => self.handle_run_request_read(command),
            "run-request-respond" => self.handle_run_request_respond(command),

            other => Err(format!(
                "Unsupported administration action '{other}' for adminVersion {admin_version}."
            )),
        }
    }

    // -------------------------------------------------------------------------
    // Settings / Secrets / Bridge helpers
    // -------------------------------------------------------------------------

    fn require_settings(&self) -> Result<&Arc<SettingsAuthority>, String> {
        self.settings.as_ref().ok_or_else(|| {
            "Host administration settings authority is unavailable on this owner.".to_owned()
        })
    }

    fn read_settings_map(&self) -> Result<Map<String, Value>, String> {
        if let Some(settings) = &self.settings {
            let snap = settings.read_full().map_err(|err| err.to_string())?;
            return Ok(snap.settings);
        }
        // Fallback if constructed without SettingsAuthority (unit tests or early boot)
        let settings_path = self.config.base_dir.join("settings.json");
        match fs::read_to_string(&settings_path) {
            Ok(raw) => {
                let parsed: Value = serde_json::from_str(&raw)
                    .map_err(|err| format!("Failed to read host settings: {err}"))?;
                parsed
                    .as_object()
                    .cloned()
                    .ok_or_else(|| "Host settings document must be a JSON object.".to_owned())
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Map::new()),
            Err(err) => Err(format!("Failed to read host settings: {err}")),
        }
    }

    fn patch_settings(
        &self,
        patch: Map<String, Value>,
        expected_sequence: u64,
    ) -> Result<(), String> {
        let authority = self.require_settings()?;
        let committed = authority
            .patch(
                patch,
                Some(expected_sequence),
                SettingsWriteOptions {
                    allow_privacy_write: false,
                    allow_owner_managed_write: true,
                },
            )
            .map_err(format_settings_error)?;
        committed.publish_to(&self.events);
        Ok(())
    }

    fn edit_settings_field<F>(
        &self,
        field: &str,
        is_active: ActiveGuard<'_>,
        mut editor: F,
    ) -> Result<Value, String>
    where
        F: FnMut(Value) -> Result<Value, String>,
    {
        let authority = self.require_settings()?;
        let snap = authority.read_full().map_err(|err| err.to_string())?;
        is_active()?;
        let current = snap.settings.get(field).cloned().unwrap_or(Value::Null);
        let updated = editor(current)?;
        is_active()?;
        let mut patch = Map::new();
        patch.insert(field.to_owned(), updated.clone());
        self.patch_settings(patch, snap.sequence)?;
        Ok(updated)
    }

    fn assert_can_persist_secrets(&self) -> Result<(), String> {
        let cred_path = self.config.base_dir.join("host-credentials.json");
        let Ok(raw) = fs::read_to_string(&cred_path) else {
            return Ok(());
        };
        let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
            return Ok(());
        };
        if parsed.get("mode").and_then(Value::as_str) == Some("session-only") {
            return Err(
                "This host uses session-only credential custody and cannot persist secrets."
                    .to_owned(),
            );
        }
        Ok(())
    }

    fn resolve_secret_key(&self) -> Result<[u8; 32], String> {
        if let Some(key) = crate::managed_secret::configured_storage_key()? {
            return Ok(key);
        }

        let key_path = self.config.base_dir.join("secret-key.headless");
        if let Ok(raw) = fs::read_to_string(&key_path) {
            return crate::managed_secret::decode_secret_storage_key(&raw)
                .map_err(|err| format!("Headless secret key file invalid: {err}"));
        }

        let mut cache = lock_mutex(&self.secret_key_cache);
        if let Some(existing) = *cache {
            return Ok(existing);
        }

        let mut key = [0u8; 32];
        getrandom::fill(&mut key)
            .map_err(|err| format!("Failed to generate secret encryption key: {err}"))?;
        if self.config.base_dir.exists() {
            let encoded = STANDARD.encode(key);
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            match opts.open(&key_path) {
                Ok(mut file) => {
                    let _ = file.write_all(encoded.as_bytes());
                }
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                    if let Ok(existing_raw) = fs::read_to_string(&key_path)
                        && let Ok(decoded) = STANDARD.decode(existing_raw.trim())
                        && decoded.len() == 32
                    {
                        key.copy_from_slice(&decoded);
                    }
                }
                Err(_) => {}
            }
        }
        *cache = Some(key);
        Ok(key)
    }

    fn seal_secret(&self, plaintext: &str) -> Result<String, String> {
        self.assert_can_persist_secrets()?;
        let key_bytes = self.resolve_secret_key()?;
        crate::managed_secret::seal_secret_with_key(&key_bytes, plaintext)
    }

    fn call_bridge(&self, method: &str, payload: Value) -> Result<Value, String> {
        if self.native_supervisor.is_none() && self.supervisor_bridge.is_none() {
            return Err(format!(
                "Supervisor runtime is unavailable for '{method}' on this owner."
            ));
        }
        crate::native_supervisor::dispatch_native_or_bridge(
            self.native_supervisor.as_deref(),
            self.supervisor_bridge.as_deref(),
            method,
            payload,
        )
        .map_err(|err| err.to_string())
    }

    // -------------------------------------------------------------------------
    // Clients & Pairings
    // -------------------------------------------------------------------------

    fn handle_clients_list(&self) -> Result<Value, String> {
        let auth = self
            .auth
            .as_ref()
            .ok_or_else(|| "Remote access auth store is unavailable.".to_owned())?;
        let clients = auth.list_sessions(|_| false);
        Ok(json!({ "clients": clients }))
    }

    fn handle_clients_revoke(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let auth = self
            .auth
            .as_ref()
            .ok_or_else(|| "Remote access auth store is unavailable.".to_owned())?;
        let session_id = req_nonempty_str(command, "sessionId", 200)?;
        let revoked = auth.revoke_session(session_id).map_err(format_auth_error)?;
        if !revoked {
            return Err("Client session not found. Run clients list.".to_owned());
        }
        Ok(json!({ "revoked": session_id }))
    }

    fn handle_pairings_list(&self) -> Result<Value, String> {
        let auth = self
            .auth
            .as_ref()
            .ok_or_else(|| "Remote access auth store is unavailable.".to_owned())?;
        let pairings = read_pairings_from_auth_file(auth.path())?;
        Ok(json!({ "pairings": pairings }))
    }

    fn handle_pairings_create(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let auth = self
            .auth
            .as_ref()
            .ok_or_else(|| "Remote access auth store is unavailable.".to_owned())?;
        let preset = opt_str(command, "preset");
        let explicit_scopes = command.get("scopes").and_then(Value::as_array);
        if preset.is_some() && explicit_scopes.is_some() {
            return Err("Choose a preset or explicit scopes.".to_owned());
        }
        let scopes: Vec<String> = if let Some(arr) = explicit_scopes {
            if arr.is_empty() {
                return Err("Scopes must not be empty.".to_owned());
            }
            let mut out = Vec::with_capacity(arr.len());
            let mut seen = HashSet::new();
            for item in arr {
                let s = item
                    .as_str()
                    .ok_or_else(|| "Invalid scope value.".to_owned())?;
                if !ALL_SCOPES.contains(&s) {
                    return Err(format!("Unsupported remote access scope '{s}'."));
                }
                if !seen.insert(s.to_owned()) {
                    return Err("Scopes must be unique.".to_owned());
                }
                out.push(s.to_owned());
            }
            out
        } else if preset == Some("viewer") {
            VIEWER_SCOPES.iter().map(|s| (*s).to_owned()).collect()
        } else {
            OPERATOR_SCOPES.iter().map(|s| (*s).to_owned()).collect()
        };

        let label = command
            .get("label")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_owned());
        let ttl_ms = command
            .get("ttlMs")
            .and_then(Value::as_u64)
            .unwrap_or(HOST_ADMIN_PAIRING_DEFAULT_TTL_MS);
        if !(1_000..=HOST_ADMIN_PAIRING_MAX_TTL_MS).contains(&ttl_ms) {
            return Err("Pairing ttlMs is out of range.".to_owned());
        }

        let options = PairingOptions {
            scopes: scopes.clone(),
            label: label.clone(),
            ttl_ms,
            ephemeral: false,
            session_ttl_ms: None,
        };
        let (credential, expires_at, id) = auth
            .mint_pairing_with_options(options, false)
            .map_err(format_auth_error)?;
        {
            let mut cache = lock_mutex(&self.minted_pairings);
            cache.insert(id.clone(), credential.clone());
        }

        let base_url = lock_mutex(&self.runtime_endpoint)
            .clone()
            .unwrap_or_else(|| "http://127.0.0.1".to_owned());
        let pairing_url = format!(
            "{}/#token={}",
            base_url.trim_end_matches('/'),
            url_encode_component(&credential)
        );
        let mut obj = Map::new();
        obj.insert("id".to_owned(), json!(id));
        obj.insert("pairingUrl".to_owned(), json!(pairing_url));
        obj.insert("expiresAt".to_owned(), json!(expires_at));
        obj.insert("scopes".to_owned(), json!(scopes));
        if let Some(l) = label {
            obj.insert("label".to_owned(), json!(l));
        }
        Ok(Value::Object(obj))
    }

    fn handle_pairings_revoke(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let auth = self
            .auth
            .as_ref()
            .ok_or_else(|| "Remote access auth store is unavailable.".to_owned())?;
        let pairing_id = req_nonempty_str(command, "pairingId", 200)?;

        lock_mutex(&self.minted_pairings).remove(pairing_id);
        match auth.revoke_pairing_by_id(pairing_id) {
            Ok(true) => Ok(json!({ "revoked": pairing_id })),
            Ok(false) => {
                Err("Pairing link not found or already expired. Run pairings list.".to_owned())
            }
            Err(err) => Err(format!("Failed to revoke pairing: {err}")),
        }
    }

    // -------------------------------------------------------------------------
    // Projects (`hostProjects.ts` / `projectCommands.ts`)
    // -------------------------------------------------------------------------

    fn handle_projects_list(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let limit = command.get("limit").and_then(Value::as_u64).unwrap_or(50);
        if !(1..=100).contains(&limit) {
            return Err("Project list limit must be between 1 and 100.".to_owned());
        }
        let cursor_payload = match command.get("cursor").and_then(Value::as_str) {
            Some(raw) => Some(decode_project_cursor(raw)?),
            None => None,
        };
        let phase1 = self
            .db
            .execute_op(
                "read_catalog_project_phase1",
                &json!({
                    "query": {
                        "mode": "inventory",
                        "limit": limit,
                        "cursor": cursor_payload,
                    }
                }),
            )
            .map_err(|err| err.message)?;

        let rows = phase1
            .get("rows")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let ids: Vec<String> = rows
            .iter()
            .filter_map(|row| row.get("id").and_then(Value::as_str).map(ToOwned::to_owned))
            .collect();
        let summaries = if ids.is_empty() {
            Vec::new()
        } else {
            self.db
                .execute_op("read_catalog_project_summaries", &json!({ "ids": ids }))
                .map_err(|err| err.message)?
                .as_array()
                .cloned()
                .unwrap_or_default()
        };

        let mut projects = Vec::with_capacity(summaries.len());
        for summary in &summaries {
            projects.push(normalize_project_summary(summary)?);
        }
        let more_beyond = phase1
            .get("moreBeyondWindow")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let frontier = phase1
            .get("frontier")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let next_cursor = if more_beyond {
            projects
                .last()
                .and_then(|last| last.get("id").and_then(Value::as_str))
                .map(|last_id| encode_project_cursor(last_id, frontier.as_deref()))
        } else {
            None
        };
        Ok(json!({
            "formatVersion": HOST_PROJECT_INVENTORY_VERSION,
            "scope": "persisted-profile",
            "projects": projects,
            "nextCursor": next_cursor,
        }))
    }

    fn handle_projects_inspect(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let project_id = req_nonempty_str(command, "projectId", 512)?;
        let raw = self
            .db
            .execute_op("read_project", &json!({ "id": project_id }))
            .map_err(|err| err.message)?;
        if raw.is_null() {
            return Err(
                "Persisted project not found in this profile. Run projects list.".to_owned(),
            );
        }
        Ok(json!({
            "formatVersion": HOST_PROJECT_INVENTORY_VERSION,
            "scope": "persisted-profile",
            "project": normalize_project_summary(&raw)?,
        }))
    }

    fn handle_projects_add(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let input_path = req_nonempty_str(command, "path", 32_768)?;
        if input_path.contains('\0') {
            return Err("Project path contains invalid NUL bytes.".to_owned());
        }
        let custom_name = command
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        let mut location = derive_location_from_path(input_path);
        let loc_kind = location.get("kind").and_then(Value::as_str);
        if matches!(loc_kind, Some("posix" | "windows")) {
            let native_path = location
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or(input_path);
            let canonical = fs::canonicalize(native_path)
                .map_err(|_| format!("Project directory does not exist: {native_path}"))?;
            if !canonical.is_dir() {
                return Err(format!("Project path is not a directory: {native_path}"));
            }
            if let Some(obj) = location.as_object_mut() {
                obj.insert(
                    "path".to_owned(),
                    json!(canonical.to_string_lossy().into_owned()),
                );
            }
        }

        // Check existing registration by location first.
        let existing = self
            .db
            .execute_op("read_project_by_location", &json!({ "location": location }))
            .map_err(|err| err.message)?;
        if !existing.is_null() {
            return Ok(json!({
                "formatVersion": HOST_PROJECT_INVENTORY_VERSION,
                "scope": "persisted-profile",
                "project": normalize_project_summary(&existing)?,
                "created": false,
            }));
        }

        let name = custom_name.unwrap_or_else(|| derive_project_name_from_location(&location));
        let now_iso = current_iso_timestamp();
        let new_id = Uuid::new_v4().to_string();
        let registered = self
            .db
            .execute_op(
                "register_project",
                &json!({
                    "project": {
                        "id": new_id,
                        "name": name,
                        "location": location,
                        "createdAt": now_iso,
                    },
                    "sortOrder": 0,
                }),
            )
            .map_err(|err| err.message)?;

        if registered.is_null() {
            let created_row = self
                .db
                .execute_op("read_project", &json!({ "id": new_id }))
                .map_err(|err| err.message)?;
            self.publish_catalog_changed();
            return Ok(json!({
                "formatVersion": HOST_PROJECT_INVENTORY_VERSION,
                "scope": "persisted-profile",
                "project": normalize_project_summary(&created_row)?,
                "created": true,
            }));
        }

        Ok(json!({
            "formatVersion": HOST_PROJECT_INVENTORY_VERSION,
            "scope": "persisted-profile",
            "project": normalize_project_summary(&registered)?,
            "created": false,
        }))
    }

    fn publish_catalog_changed(&self) {
        self.events.publish(json!({ "type": "catalog-changed" }));
    }

    // -------------------------------------------------------------------------
    // Sessions & Export (`hostSessionAdministration.ts`, `hostSessionExport.ts`)
    // -------------------------------------------------------------------------

    fn handle_sessions_list(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let limit = command.get("limit").and_then(Value::as_u64).unwrap_or(50);
        if !(1..=100).contains(&limit) {
            return Err("Session list limit must be between 1 and 100.".to_owned());
        }
        let cursor = opt_str(command, "cursor");
        let project_id = opt_str(command, "projectId");
        let page = self
            .db
            .execute_op(
                "read_threads_page",
                &json!({
                    "query": {
                        "limit": limit,
                        "cursor": cursor,
                        "projectId": project_id,
                    }
                }),
            )
            .map_err(|err| err.message)?;
        let rows = page
            .get("threads")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut sessions = Vec::with_capacity(rows.len());
        for row in &rows {
            sessions.push(summarize_session_row(row)?);
        }
        let next_cursor = page
            .get("nextCursor")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        Ok(json!({
            "formatVersion": HOST_ADMIN_SESSION_FORMAT_VERSION,
            "scope": "persisted-profile",
            "sessions": sessions,
            "nextCursor": next_cursor,
        }))
    }

    fn handle_sessions_inspect(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let thread_id = req_nonempty_str(command, "threadId", 200)?;
        let raw = self
            .db
            .execute_op("read_thread", &json!({ "id": thread_id }))
            .map_err(|err| err.message)?;
        if raw.is_null() {
            return Err(
                "Persisted session not found in this profile. Run sessions list.".to_owned(),
            );
        }
        Ok(json!({
            "formatVersion": HOST_ADMIN_SESSION_FORMAT_VERSION,
            "scope": "persisted-profile",
            "session": summarize_session_row(&raw)?,
        }))
    }

    fn handle_sessions_stop(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let thread_id = req_nonempty_str(command, "threadId", 200)?;
        let raw = self
            .db
            .execute_op("read_thread", &json!({ "id": thread_id }))
            .map_err(|err| err.message)?;
        if raw.is_null() {
            return Err(
                "Persisted session not found in this profile. Run sessions list.".to_owned(),
            );
        }
        // The runtime publishes and stores its own final thread state.
        if !self.retire_thread_runtime(thread_id)? {
            return Err(
                "Session runtime retirement was not confirmed. Its persisted history was preserved; inspect the host diagnostics before retrying."
                    .to_owned(),
            );
        }
        Ok(json!({
            "formatVersion": HOST_ADMIN_SESSION_FORMAT_VERSION,
            "scope": "persisted-profile",
            "threadId": thread_id,
            "retired": true,
        }))
    }

    fn handle_sessions_update(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let thread_id = req_nonempty_str(command, "threadId", 200)?;
        let change = command
            .get("change")
            .and_then(Value::as_object)
            .ok_or_else(|| "Missing session change.".to_owned())?;
        let kind = req_nonempty_str(change, "kind", 32)?;

        let saved = self
            .db
            .execute_op("read_saved_session", &json!({ "id": thread_id }))
            .map_err(|err| err.message)?;
        if saved.is_null() {
            return Err(
                "Persisted session not found in this profile. Run sessions list.".to_owned(),
            );
        }
        if saved.get("unsupported").and_then(Value::as_bool) == Some(true) {
            return Err("Persisted session uses an unsupported record format.".to_owned());
        }

        let owner = saved.get("owner").cloned().unwrap_or(Value::Null);
        let now_iso = current_iso_timestamp();
        let mut retire_runtime = false;
        let db_change = match kind {
            "rename" => {
                let title = change
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .ok_or_else(|| "Rename requires a non-empty title.".to_owned())?;
                if title.is_empty() || title.len() > 500 {
                    return Err("Rename title must be 1..=500 characters.".to_owned());
                }
                json!({ "kind": "rename", "title": title })
            }
            "archive" => {
                retire_runtime = true;
                json!({ "kind": "archive" })
            }
            "unarchive" => json!({ "kind": "unarchive" }),
            "done" => {
                retire_runtime = true;
                json!({ "kind": "set-done", "done": true })
            }
            "reopen" => json!({ "kind": "set-done", "done": false }),
            other => return Err(format!("Unsupported session change kind '{other}'.")),
        };

        let runtime_status = if retire_runtime {
            if !self.retire_thread_runtime(thread_id)? {
                return Err(
                    "Session runtime retirement was not confirmed. Metadata was not changed."
                        .to_owned(),
                );
            }
            "retired"
        } else {
            "unchanged"
        };

        let edited_raw = self
            .db
            .execute_op(
                "catalog_thread_edit",
                &json!({
                    "threadId": thread_id,
                    "changes": [db_change],
                    "now": now_iso,
                    "expectedOwner": owner,
                }),
            )
            .map_err(|err| err.message)?;
        if edited_raw.is_null() {
            return Err("Persisted session changed concurrently; inspect and retry.".to_owned());
        }
        let edited = if edited_raw.is_object() {
            edited_raw
        } else {
            self.db
                .execute_op("read_thread", &json!({ "id": thread_id }))
                .map_err(|err| err.message)?
        };
        if edited.is_null() {
            return Err("Persisted session not found after update.".to_owned());
        }
        self.events.publish(json!({
            "type": "thread-changed",
            "threadId": thread_id,
            "thread": edited,
        }));
        Ok(json!({
            "formatVersion": HOST_ADMIN_SESSION_FORMAT_VERSION,
            "scope": "persisted-profile",
            "change": Value::Object(change.clone()),
            "session": summarize_session_row(&edited)?,
            "runtime": runtime_status,
        }))
    }

    /// Returns whether the runtime proved that the session is gone.
    fn retire_thread_runtime(&self, thread_id: &str) -> Result<bool, String> {
        let result = self.call_bridge("closeThreadConfirmed", json!({ "threadId": thread_id }))?;
        Ok(result["confirmed"] == true)
    }

    fn handle_sessions_export_start(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let thread_id = req_nonempty_str(command, "threadId", 200)?;
        let raw = self
            .db
            .execute_op("read_thread", &json!({ "id": thread_id }))
            .map_err(|err| err.message)?;
        if raw.get("id").and_then(Value::as_str) != Some(thread_id) {
            return Err(
                "Persisted session not found in this profile. Run sessions list.".to_owned(),
            );
        }
        is_active()?;

        self.sweep_expired_exports();
        let export_id = Uuid::new_v4().to_string();
        let now_ms = current_unix_ms();
        let state = Arc::new(ExportSessionState {
            thread_id: thread_id.to_owned(),
            data: Mutex::new(Vec::new()),
            sha256: Mutex::new(None),
            finished: AtomicBool::new(false),
            error: Mutex::new(None),
            cancelled: AtomicBool::new(false),
            last_access_ms: Mutex::new(now_ms),
            condvar: Condvar::new(),
        });

        {
            let mut guard = lock_mutex(&self.exports);
            if guard.len() >= 16 {
                return Err("Too many active session exports.".to_owned());
            }
            guard.insert(export_id.clone(), Arc::clone(&state));
        }

        let db_path = self.config.database_path.clone();
        let thread_owned = thread_id.to_owned();
        let worker_state = Arc::clone(&state);
        thread::spawn(move || {
            let mut writer = ExportStreamWriter {
                state: Arc::clone(&worker_state),
            };
            let mut stderr_sink = std::io::sink();
            match export_session(&db_path, &thread_owned, None, &mut writer, &mut stderr_sink) {
                Ok(summary) => {
                    *lock_mutex(&worker_state.sha256) = Some(summary.sha256);
                    worker_state.finished.store(true, Ordering::SeqCst);
                    worker_state.condvar.notify_all();
                }
                Err(err) => {
                    *lock_mutex(&worker_state.error) = Some(err.to_string());
                    worker_state.finished.store(true, Ordering::SeqCst);
                    worker_state.condvar.notify_all();
                }
            }
        });

        let expires_at = (now_ms + SESSION_EXPORT_IDLE_TTL_MS) as u64;
        Ok(json!({
            "formatVersion": SESSION_EXPORT_FORMAT_VERSION,
            "scope": "persisted-thread",
            "threadId": thread_id,
            "exportId": export_id,
            "format": "poracode-session-json",
            "chunkBytes": SESSION_EXPORT_CHUNK_BYTES,
            "expiresAt": expires_at,
        }))
    }

    fn handle_sessions_export_read(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let thread_id = req_nonempty_str(command, "threadId", 200)?;
        let export_id = req_nonempty_str(command, "exportId", 64)?;
        validate_uuid(export_id, "exportId")?;
        let offset = command
            .get("offset")
            .and_then(Value::as_u64)
            .ok_or_else(|| "Missing non-negative export offset.".to_owned())?
            as usize;

        let state = {
            let guard = lock_mutex(&self.exports);
            guard.get(export_id).cloned()
        }
        .ok_or_else(|| "Session export not found or expired.".to_owned())?;
        if state.thread_id != thread_id {
            return Err("Session export does not match threadId.".to_owned());
        }
        *lock_mutex(&state.last_access_ms) = current_unix_ms();

        let deadline = Instant::now() + Duration::from_secs(20);
        let (chunk, next_offset, finished, digest) = {
            let mut buf_guard = lock_mutex(&state.data);
            loop {
                is_active()?;
                if state.cancelled.load(Ordering::SeqCst) {
                    return Err("Session export was cancelled.".to_owned());
                }
                if let Some(err) = lock_mutex(&state.error).clone() {
                    return Err(err);
                }
                if offset > buf_guard.len() && state.finished.load(Ordering::SeqCst) {
                    return Err("Session export offset exceeds snapshot length.".to_owned());
                }
                if buf_guard.len() > offset || state.finished.load(Ordering::SeqCst) {
                    break;
                }
                let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                    break;
                };
                let (next_guard, _) = state
                    .condvar
                    .wait_timeout(buf_guard, rem)
                    .unwrap_or_else(|p| p.into_inner());
                buf_guard = next_guard;
            }
            let available = buf_guard.len().saturating_sub(offset);
            let take = available.min(SESSION_EXPORT_CHUNK_BYTES);
            let slice = if take > 0 {
                buf_guard[offset..offset + take].to_vec()
            } else {
                Vec::new()
            };
            let is_done = take == 0 && state.finished.load(Ordering::SeqCst);
            let sha = if is_done {
                lock_mutex(&state.sha256).clone()
            } else {
                None
            };
            (slice, offset + take, is_done, sha)
        };

        if finished {
            lock_mutex(&self.exports).remove(export_id);
            let sha256 = digest.ok_or_else(|| "Session export missing final digest.".to_owned())?;
            return Ok(json!({
                "formatVersion": SESSION_EXPORT_FORMAT_VERSION,
                "scope": "persisted-thread",
                "threadId": thread_id,
                "exportId": export_id,
                "offset": offset,
                "nextOffset": offset,
                "data": "",
                "sha256": sha256,
                "finished": true,
            }));
        }

        let encoded = STANDARD.encode(&chunk);
        Ok(json!({
            "formatVersion": SESSION_EXPORT_FORMAT_VERSION,
            "scope": "persisted-thread",
            "threadId": thread_id,
            "exportId": export_id,
            "offset": offset,
            "nextOffset": next_offset,
            "data": encoded,
            "finished": false,
        }))
    }

    fn handle_sessions_export_cancel(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let thread_id = req_nonempty_str(command, "threadId", 200)?;
        let export_id = req_nonempty_str(command, "exportId", 64)?;
        validate_uuid(export_id, "exportId")?;
        if let Some(state) = lock_mutex(&self.exports).remove(export_id) {
            if state.thread_id != thread_id {
                return Err("Session export does not match threadId.".to_owned());
            }
            state.cancelled.store(true, Ordering::SeqCst);
            state.condvar.notify_all();
        }
        Ok(json!({
            "formatVersion": SESSION_EXPORT_FORMAT_VERSION,
            "scope": "persisted-thread",
            "threadId": thread_id,
            "exportId": export_id,
            "closed": true,
        }))
    }

    fn sweep_expired_exports(&self) {
        let now_ms = current_unix_ms();
        let mut guard = lock_mutex(&self.exports);
        guard.retain(|_, state| {
            let last = *lock_mutex(&state.last_access_ms);
            now_ms.saturating_sub(last) <= SESSION_EXPORT_IDLE_TTL_MS
        });
    }

    // -------------------------------------------------------------------------
    // Providers & Custom ACP Agents
    // -------------------------------------------------------------------------

    fn handle_providers_list(&self, command: &Map<String, Value>) -> Result<Value, String> {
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

    fn handle_providers_inventory(&self, command: &Map<String, Value>) -> Result<Value, String> {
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

    fn handle_providers_catalog(&self) -> Result<Value, String> {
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

    fn handle_providers_drivers(&self) -> Result<Value, String> {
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

    fn handle_providers_check_add(&self, command: &Map<String, Value>) -> Result<Value, String> {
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

    fn handle_providers_add(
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

    fn handle_providers_prepare_configuration(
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

    fn handle_providers_configure(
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

    fn handle_providers_remove(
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

    fn handle_providers_unset_environment(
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

    fn handle_providers_install(&self, command: &Map<String, Value>) -> Result<Value, String> {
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

    fn handle_custom_providers(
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

    fn seal_custom_env(&self, env_map: &Map<String, Value>) -> Result<Map<String, Value>, String> {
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

    fn profile_revision(&self, instance: &Value) -> Result<String, String> {
        let canonical = canonical_json(instance);
        let serialized = serde_json::to_string(&canonical).map_err(|err| err.to_string())?;
        let mut message = b"profile-v1\0".to_vec();
        message.extend_from_slice(serialized.as_bytes());
        Ok(hmac_sha256_hex(&self.hmac_secret, &message))
    }

    fn mcp_revision(&self, server: &Value) -> Result<String, String> {
        let canonical = canonical_json(server);
        let serialized = serde_json::to_string(&canonical).map_err(|err| err.to_string())?;
        let mut message = b"mcp-v1\0".to_vec();
        message.extend_from_slice(serialized.as_bytes());
        Ok(hmac_sha256_hex(&self.hmac_secret, &message))
    }

    fn custom_provider_revision(&self, record: &Value) -> Result<String, String> {
        let canonical = canonical_json(record);
        let serialized = serde_json::to_string(&canonical).map_err(|err| err.to_string())?;
        Ok(hmac_sha256_hex(&self.hmac_secret, serialized.as_bytes()))
    }

    // -------------------------------------------------------------------------
    // Auth & Integration Accounts
    // -------------------------------------------------------------------------

    fn read_admin_agent_status(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let agent_kind = req_nonempty_str(command, "agentKind", 128)?;
        let wsl_distro = opt_str(command, "wslDistro");
        let resp = self.call_bridge(
            "refreshAgentStatuses",
            json!({
                "wslDistros": wsl_distro.map(|d| vec![d]).unwrap_or_default(),
            }),
        )?;
        let mut candidates = Vec::new();
        if let Some(arr) = resp.get("windows").and_then(Value::as_array) {
            candidates.extend(arr.iter());
        }
        if let Some(arr) = resp.get("wsl").and_then(Value::as_array) {
            candidates.extend(arr.iter());
        }
        let matched = candidates.into_iter().find(|s| {
            s.get("agentKind").and_then(Value::as_str) == Some(agent_kind)
                && match wsl_distro {
                    Some(d) => {
                        s.get("envKind").and_then(Value::as_str) == Some("wsl")
                            && s.get("envDistro").and_then(Value::as_str) == Some(d)
                    }
                    None => s.get("envKind").and_then(Value::as_str) != Some("wsl"),
                }
        });
        matched
            .cloned()
            .ok_or_else(|| format!("Provider '{agent_kind}' was not found on this host."))
    }

    fn handle_auth_methods(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let agent_kind = req_nonempty_str(command, "agentKind", 128)?;
        let runtime = opt_str(command, "runtime");
        let status = self.read_admin_agent_status(command)?;
        let methods = status
            .get("authMethods")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let logout = status.get("authLogoutSupported").and_then(Value::as_bool) == Some(true);
        let mut out = Map::new();
        out.insert("agentKind".to_owned(), json!(agent_kind));
        if let Some(r) = runtime {
            out.insert("runtime".to_owned(), json!(r));
        }
        out.insert("methods".to_owned(), Value::Array(methods));
        out.insert("logout".to_owned(), json!(logout));
        Ok(Value::Object(out))
    }

    fn handle_auth_accounts(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let agent_kind = req_nonempty_str(command, "agentKind", 128)?;
        let wsl_distro = opt_str(command, "wslDistro");
        let env_target = if let Some(d) = wsl_distro {
            json!({ "kind": "wsl", "distro": d })
        } else {
            json!({ "kind": "native" })
        };
        let resp = self.call_bridge(
            "manageAgentCredentials",
            json!({
                "agentKind": agent_kind,
                "action": "list",
                "env": env_target,
            }),
        )?;
        Ok(resp)
    }

    fn handle_auth_login(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let agent_kind = req_nonempty_str(command, "agentKind", 128)?;
        let wsl_distro = opt_str(command, "wslDistro");
        let method_id = opt_str(command, "methodId");
        let runtime = opt_str(command, "runtime");
        let session_id = Uuid::new_v4().to_string();

        let resp = self.call_bridge(
            "startAdminAuthLogin",
            json!({
                "sessionId": session_id,
                "agentKind": agent_kind,
                "wslDistro": wsl_distro,
                "methodId": method_id,
                "runtime": runtime,
            }),
        )?;
        let state = AuthSessionState {
            session_id: session_id.clone(),
            agent_kind: agent_kind.to_owned(),
            output: Vec::new(),
            closed: false,
        };
        lock_mutex(&self.auth_sessions).insert(session_id.clone(), state);
        if resp.is_object() {
            return Ok(resp);
        }
        Ok(json!({
            "sessionId": session_id,
            "agentKind": agent_kind,
        }))
    }

    fn handle_auth_read(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let session_id = req_nonempty_str(command, "sessionId", 64)?;
        validate_uuid(session_id, "sessionId")?;
        let cursor = command
            .get("cursor")
            .and_then(Value::as_u64)
            .ok_or_else(|| "Missing non-negative cursor.".to_owned())?
            as usize;

        if let Some(bridge) = &self.supervisor_bridge
            && let Ok(resp) = bridge.request(
                "readAdminAuthLogin",
                json!({ "sessionId": session_id, "cursor": cursor }),
            )
            && resp.is_object()
        {
            return Ok(resp);
        }

        let guard = lock_mutex(&self.auth_sessions);
        let sess = guard
            .get(session_id)
            .ok_or_else(|| "Auth session not found or expired.".to_owned())?;
        let slice = if cursor < sess.output.len() {
            String::from_utf8_lossy(&sess.output[cursor..]).into_owned()
        } else {
            String::new()
        };
        Ok(json!({
            "sessionId": sess.session_id,
            "agentKind": sess.agent_kind,
            "cursor": cursor,
            "nextCursor": sess.output.len(),
            "output": slice,
            "closed": sess.closed,
        }))
    }

    fn handle_auth_write(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let session_id = req_nonempty_str(command, "sessionId", 64)?;
        validate_uuid(session_id, "sessionId")?;
        let data = command
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing data string.".to_owned())?;
        if data.len() > 16_384 {
            return Err("Auth write payload exceeds 16 KiB.".to_owned());
        }
        let _ = self.call_bridge(
            "writeAdminAuthLogin",
            json!({ "sessionId": session_id, "data": data }),
        )?;
        Ok(json!({ "accepted": true }))
    }

    fn handle_auth_close(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let session_id = req_nonempty_str(command, "sessionId", 64)?;
        validate_uuid(session_id, "sessionId")?;
        if let Some(sess) = lock_mutex(&self.auth_sessions).get_mut(session_id) {
            sess.closed = true;
        }
        if let Some(bridge) = &self.supervisor_bridge {
            let _ = bridge.request("closeAdminAuthLogin", json!({ "sessionId": session_id }));
        }
        Ok(json!({ "closed": true }))
    }

    fn handle_auth_logout(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let agent_kind = req_nonempty_str(command, "agentKind", 128)?;
        let runtime = opt_str(command, "runtime");
        let credential_id = opt_str(command, "credentialId");
        let wsl_distro = opt_str(command, "wslDistro");
        let status = self.read_admin_agent_status(command)?;
        let logout_supported =
            status.get("authLogoutSupported").and_then(Value::as_bool) == Some(true);
        if runtime.is_some() && (credential_id.is_some() || !logout_supported) {
            return Err(
                "The selected runtime does not support this logout operation. Use auth methods to inspect its account controls."
                    .to_owned(),
            );
        }
        if let Some(cred_id) = credential_id {
            let env_target = if let Some(d) = wsl_distro {
                json!({ "kind": "wsl", "distro": d })
            } else {
                json!({ "kind": "native" })
            };
            let _ = self.call_bridge(
                "manageAgentCredentials",
                json!({
                    "agentKind": agent_kind,
                    "action": "remove",
                    "credentialId": cred_id,
                    "env": env_target,
                }),
            )?;
        } else {
            if !logout_supported {
                return Err(
                    "This provider does not support account logout. Use --credential <id> for an upstream account listed by auth accounts <provider>."
                        .to_owned(),
                );
            }
            let env_kind = if wsl_distro.is_some() {
                "wsl"
            } else if cfg!(target_os = "windows") {
                "windows"
            } else {
                "posix"
            };
            let mut payload = Map::new();
            payload.insert("agentKind".to_owned(), json!(agent_kind));
            payload.insert("envKind".to_owned(), json!(env_kind));
            if let Some(d) = wsl_distro {
                payload.insert("wslDistro".to_owned(), json!(d));
            }
            let _ = self.call_bridge("logoutAcpAgent", Value::Object(payload))?;
        }
        Ok(json!({
            "loggedOut": true,
            "agentKind": agent_kind,
        }))
    }

    fn handle_plugin_accounts_list(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let plugin_name = req_nonempty_str(command, "pluginName", 200)?;
        let resp = self.call_bridge(
            "pluginAccounts",
            json!({ "action": "list", "pluginName": plugin_name }),
        )?;
        let accounts = resp
            .get("accounts")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Ok(json!({
            "formatVersion": HOST_ADMIN_INTEGRATION_ACCOUNT_FORMAT_VERSION,
            "scope": "plugin-service-accounts",
            "pluginName": plugin_name,
            "operation": "list",
            "accounts": accounts,
        }))
    }

    fn handle_plugin_account_select(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let plugin_name = req_nonempty_str(command, "pluginName", 200)?;
        let server_name = req_nonempty_str(command, "serverName", 200)?;
        let account_id = req_nonempty_str(command, "accountId", 200)?;
        self.assert_can_persist_secrets()?;
        let list = self.call_bridge(
            "pluginAccounts",
            json!({
                "action": "select",
                "pluginName": plugin_name,
                "serverName": server_name,
                "accountId": account_id,
            }),
        )?;
        let accounts = list
            .get("accounts")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Ok(json!({
            "formatVersion": HOST_ADMIN_INTEGRATION_ACCOUNT_FORMAT_VERSION,
            "scope": "plugin-service-accounts",
            "pluginName": plugin_name,
            "operation": "select",
            "accounts": accounts,
        }))
    }

    fn handle_plugin_account_logout(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let plugin_name = req_nonempty_str(command, "pluginName", 200)?;
        let server_name = req_nonempty_str(command, "serverName", 200)?;
        let account_id = req_nonempty_str(command, "accountId", 200)?;
        let list = self.call_bridge(
            "pluginAccounts",
            json!({
                "action": "logout",
                "pluginName": plugin_name,
                "serverName": server_name,
                "accountId": account_id,
            }),
        )?;
        let accounts = list
            .get("accounts")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Ok(json!({
            "formatVersion": HOST_ADMIN_INTEGRATION_ACCOUNT_FORMAT_VERSION,
            "scope": "plugin-service-accounts",
            "pluginName": plugin_name,
            "operation": "logout",
            "accounts": accounts,
        }))
    }

    fn handle_mcp_auth_status(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let server_id = req_nonempty_str(command, "serverId", 256)?;
        let settings = self.read_settings_map()?;
        let (server, shared_ids) = require_oauth_mcp_server(&settings, server_id)?;
        let rev = self.mcp_revision(&server)?;
        let header_auth = has_authorization_header(&server);
        let status = self.call_bridge("getMcpOauthStatus", json!({}))?;
        let server_url = server
            .pointer("/transport/url")
            .and_then(Value::as_str)
            .map(str::trim);
        let usable = status
            .get("usableCredentials")
            .and_then(Value::as_bool)
            .unwrap_or_else(|| {
                server_url.is_some_and(|url| {
                    status
                        .get("authenticatedUrls")
                        .and_then(Value::as_array)
                        .is_some_and(|urls| urls.iter().any(|u| u.as_str() == Some(url)))
                })
            });
        Ok(json!({
            "formatVersion": HOST_ADMIN_INTEGRATION_ACCOUNT_FORMAT_VERSION,
            "scope": "saved-user-oauth",
            "server": summarize_mcp_server(&server)?,
            "usableCredentials": usable,
            "headerAuthorization": header_auth,
            "sharedServerIds": shared_ids,
            "serverRevision": rev,
        }))
    }

    fn handle_mcp_auth_logout(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let server_id = req_nonempty_str(command, "serverId", 256)?;
        let expected_rev = req_sha256_hex(command, "expectedServerRevision")?;
        let settings = self.read_settings_map()?;
        let (server, shared_ids) = require_oauth_mcp_server(&settings, server_id)?;
        let actual_rev = self.mcp_revision(&server)?;
        if actual_rev != expected_rev {
            return Err("MCP server configuration changed since inspection. Retry.".to_owned());
        }
        let server_url = server
            .pointer("/transport/url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "MCP server URL is required for OAuth logout.".to_owned())?;
        let header_auth = has_authorization_header(&server);
        let _ = self.call_bridge("clearMcpServerOauth", json!({ "url": server_url }))?;
        Ok(json!({
            "formatVersion": HOST_ADMIN_INTEGRATION_ACCOUNT_FORMAT_VERSION,
            "scope": "saved-user-oauth",
            "serverId": server_id,
            "loggedOut": true,
            "headerAuthorization": header_auth,
            "sharedServerIds": shared_ids,
        }))
    }

    fn handle_mcp_auth_start(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let op_id = req_nonempty_str(command, "operationId", 64)?;
        validate_uuid(op_id, "operationId")?;
        let server_id = req_nonempty_str(command, "serverId", 256)?;
        let expected_rev = req_sha256_hex(command, "expectedServerRevision")?;
        self.assert_can_persist_secrets()?;
        let settings = self.read_settings_map()?;
        let (server, _shared_ids) = require_oauth_mcp_server(&settings, server_id)?;
        let actual_rev = self.mcp_revision(&server)?;
        if actual_rev != expected_rev {
            return Err("MCP server configuration changed since inspection. Retry.".to_owned());
        }
        lock_mutex(&self.integration_ops).insert(
            op_id.to_owned(),
            IntegrationOpState {
                cancelled: false,
                flow_id: None,
            },
        );
        let res = self.call_bridge("beginMcpServerOauth", json!({ "server": server }))?;
        if let Some(flow_id) = res.get("flowId").and_then(Value::as_str)
            && let Some(op) = lock_mutex(&self.integration_ops).get_mut(op_id)
        {
            op.flow_id = Some(flow_id.to_owned());
        }
        Ok(res)
    }

    fn handle_mcp_auth_wait(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let op_id = req_nonempty_str(command, "operationId", 64)?;
        validate_uuid(op_id, "operationId")?;
        let _server_id = req_nonempty_str(command, "serverId", 256)?;
        let _expected_rev = req_sha256_hex(command, "expectedServerRevision")?;
        let flow_id = {
            let ops = lock_mutex(&self.integration_ops);
            if let Some(op) = ops.get(op_id) {
                if op.cancelled {
                    return Err("Integration authentication was cancelled.".to_owned());
                }
                op.flow_id.clone().unwrap_or_else(|| op_id.to_owned())
            } else {
                op_id.to_owned()
            }
        };
        self.call_bridge("waitMcpServerOauth", json!({ "flowId": flow_id }))
    }

    fn handle_plugin_account_start(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let op_id = req_nonempty_str(command, "operationId", 64)?;
        validate_uuid(op_id, "operationId")?;
        let plugin_name = req_nonempty_str(command, "pluginName", 200)?;
        let server_name = req_nonempty_str(command, "serverName", 200)?;
        let account_id = opt_str(command, "accountId");
        let label = opt_str(command, "label");
        self.assert_can_persist_secrets()?;
        lock_mutex(&self.integration_ops).insert(op_id.to_owned(), IntegrationOpState::default());
        self.call_bridge(
            "startPluginAccountLogin",
            json!({
                "operationId": op_id,
                "pluginName": plugin_name,
                "serverName": server_name,
                "accountId": account_id,
                "label": label,
            }),
        )
    }

    fn handle_plugin_account_wait(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let op_id = req_nonempty_str(command, "operationId", 64)?;
        validate_uuid(op_id, "operationId")?;
        let plugin_name = req_nonempty_str(command, "pluginName", 200)?;
        let server_name = req_nonempty_str(command, "serverName", 200)?;
        let account_id = req_nonempty_str(command, "accountId", 200)?;
        if lock_mutex(&self.integration_ops)
            .get(op_id)
            .is_some_and(|op| op.cancelled)
        {
            return Err("Integration authentication was cancelled.".to_owned());
        }
        self.call_bridge(
            "waitPluginAccountLogin",
            json!({
                "operationId": op_id,
                "pluginName": plugin_name,
                "serverName": server_name,
                "accountId": account_id,
            }),
        )
    }

    fn handle_integration_auth_cancel(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let op_id = req_nonempty_str(command, "operationId", 64)?;
        validate_uuid(op_id, "operationId")?;
        if let Some(op) = lock_mutex(&self.integration_ops).get_mut(op_id) {
            op.cancelled = true;
        }
        if let Some(bridge) = &self.supervisor_bridge {
            let _ = bridge.request("cancelIntegrationAuth", json!({ "operationId": op_id }));
        }
        Ok(json!({
            "operationId": op_id,
            "cancelled": true,
        }))
    }

    // -------------------------------------------------------------------------
    // Plugins, MCP Servers & Catalogs
    // -------------------------------------------------------------------------

    fn handle_plugins_list(&self, refresh: bool) -> Result<Value, String> {
        let settings = self.read_settings_map()?;
        let method = if refresh {
            "refreshPlugins"
        } else {
            "listPlugins"
        };
        let response = self.call_bridge(method, json!({}))?;
        let plugins = response
            .get("plugins")
            .and_then(Value::as_array)
            .ok_or_else(|| "Invalid plugin inventory.".to_owned())?;
        Ok(json!({
            "formatVersion": HOST_ADMIN_INVENTORY_FORMAT_VERSION,
            "scope": "global",
            "plugins": summarize_plugin_inventory(plugins, &settings),
        }))
    }

    fn handle_mcp_list(&self) -> Result<Value, String> {
        let settings = self.read_settings_map()?;
        let servers = settings
            .get("mcpServers")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .iter()
            .map(summarize_mcp_server)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(json!({
            "formatVersion": HOST_ADMIN_INVENTORY_FORMAT_VERSION,
            "scope": "saved-user",
            "servers": servers,
        }))
    }

    fn handle_mcp_inspect(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let server_id = req_nonempty_str(command, "serverId", 256)?;
        let settings = self.read_settings_map()?;
        let server = find_mcp_server(&settings, server_id)?;
        let summary = summarize_mcp_server(&server)?;
        let mut obj = summary
            .as_object()
            .cloned()
            .ok_or_else(|| "Invalid MCP server summary.".to_owned())?;
        let env_names = server
            .get("transport")
            .and_then(|t| t.get("env"))
            .and_then(Value::as_object)
            .map(|m| m.keys().cloned().collect::<Vec<_>>())
            .unwrap_or_default();
        let header_names = server
            .get("transport")
            .and_then(|t| t.get("headers"))
            .and_then(Value::as_object)
            .map(|m| m.keys().cloned().collect::<Vec<_>>())
            .unwrap_or_default();
        let disabled_tools = server
            .get("disabledTools")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        obj.insert("environmentNames".to_owned(), json!(env_names));
        obj.insert("headerNames".to_owned(), json!(header_names));
        obj.insert("disabledTools".to_owned(), json!(disabled_tools));
        Ok(json!({
            "formatVersion": HOST_ADMIN_INVENTORY_FORMAT_VERSION,
            "scope": "saved-user",
            "server": Value::Object(obj),
        }))
    }

    fn handle_mcp_check_add(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let server_id = req_nonempty_str(command, "serverId", HOST_ADMIN_MAX_REQUEST_BYTES)?;
        let name = req_nonempty_str(command, "name", 256)?;
        validate_mcp_server_name(name)?;
        self.assert_can_persist_secrets()?;
        let settings = self.read_settings_map()?;
        if let Some(servers) = settings.get("mcpServers").and_then(Value::as_array) {
            for s in servers {
                let sid = s.get("id").and_then(Value::as_str).unwrap_or("");
                let sname = s.get("name").and_then(Value::as_str).unwrap_or("");
                if sid == server_id || sname.eq_ignore_ascii_case(name) {
                    return Err(
                        "A saved user MCP server already uses this ID or name. Use mcp configure for replacement; no values were collected or saved."
                            .to_owned(),
                    );
                }
            }
        }
        Ok(json!({
            "formatVersion": HOST_ADMIN_INVENTORY_FORMAT_VERSION,
            "scope": "saved-user",
            "checked": true,
            "serverId": server_id,
            "name": name,
        }))
    }

    fn handle_mcp_add(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let raw_server = command
            .get("server")
            .and_then(Value::as_object)
            .ok_or_else(|| "Missing server definition.".to_owned())?;
        let sealed_server = self.validate_and_seal_mcp_server(raw_server)?;
        let server_id = sealed_server
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing MCP server id.".to_owned())?
            .to_owned();
        let server_name = sealed_server
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing MCP server name.".to_owned())?
            .to_owned();

        self.edit_settings_field("mcpServers", is_active, |current| {
            let mut list = current.as_array().cloned().unwrap_or_default();
            for existing in &list {
                let eid = existing.get("id").and_then(Value::as_str).unwrap_or("");
                let ename = existing.get("name").and_then(Value::as_str).unwrap_or("");
                if eid == server_id || ename.eq_ignore_ascii_case(&server_name) {
                    return Err(
                        "A saved user MCP server already uses this ID or name. Use mcp configure for replacement."
                            .to_owned(),
                    );
                }
            }
            list.push(sealed_server.clone());
            Ok(Value::Array(list))
        })?;

        Ok(json!({
            "formatVersion": HOST_ADMIN_MCP_DEFINITION_FORMAT_VERSION,
            "scope": "saved-user",
            "change": "add",
            "serverId": server_id,
        }))
    }

    fn handle_mcp_prepare_configuration(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let server_id = req_nonempty_str(command, "serverId", 256)?;
        let settings = self.read_settings_map()?;
        let server = find_mcp_server(&settings, server_id)?;
        let mut summary = summarize_mcp_server(&server)?
            .as_object()
            .cloned()
            .ok_or_else(|| "Invalid MCP server summary.".to_owned())?;
        summary.insert(
            "serverRevision".to_owned(),
            json!(self.mcp_revision(&server)?),
        );
        Ok(Value::Object(summary))
    }

    fn handle_mcp_configure_checked(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let raw_server = command
            .get("server")
            .and_then(Value::as_object)
            .ok_or_else(|| "Missing server definition.".to_owned())?;
        let expected_rev = req_sha256_hex(command, "expectedServerRevision")?;
        let sealed_server = self.validate_and_seal_mcp_server(raw_server)?;
        let server_id = sealed_server
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing MCP server id.".to_owned())?
            .to_owned();
        let server_name = sealed_server
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing MCP server name.".to_owned())?
            .to_owned();

        self.edit_settings_field("mcpServers", is_active, |current| {
            let mut list = current.as_array().cloned().unwrap_or_default();
            let pos = list
                .iter()
                .position(|item| item.get("id").and_then(Value::as_str) == Some(&server_id))
                .ok_or_else(|| {
                    "MCP server not found. Run mcp list to inspect saved user servers.".to_owned()
                })?;
            let actual_rev = self.mcp_revision(&list[pos])?;
            if actual_rev != expected_rev {
                return Err("MCP server configuration changed since preparation. Retry.".to_owned());
            }
            for (idx, other) in list.iter().enumerate() {
                if idx != pos
                    && other
                        .get("name")
                        .and_then(Value::as_str)
                        .is_some_and(|n| n.eq_ignore_ascii_case(&server_name))
                {
                    return Err("Another saved user MCP server already uses that name.".to_owned());
                }
            }
            list[pos] = sealed_server.clone();
            Ok(Value::Array(list))
        })?;

        Ok(json!({
            "formatVersion": HOST_ADMIN_MCP_DEFINITION_FORMAT_VERSION,
            "scope": "saved-user",
            "change": "configure",
            "serverId": server_id,
        }))
    }

    fn handle_mcp_set_enabled(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let server_id = req_nonempty_str(command, "serverId", 256)?;
        let enabled = command
            .get("enabled")
            .and_then(Value::as_bool)
            .ok_or_else(|| "Missing enabled boolean.".to_owned())?;
        self.edit_settings_field("mcpServers", is_active, |current| {
            let mut list = current.as_array().cloned().unwrap_or_default();
            let pos = list
                .iter()
                .position(|item| item.get("id").and_then(Value::as_str) == Some(server_id))
                .ok_or_else(|| "MCP server not found. Run mcp list.".to_owned())?;
            let mut obj = list[pos]
                .as_object()
                .cloned()
                .ok_or_else(|| "Corrupted MCP server entry.".to_owned())?;
            obj.insert("enabled".to_owned(), json!(enabled));
            list[pos] = Value::Object(obj);
            Ok(Value::Array(list))
        })?;
        Ok(json!({
            "formatVersion": HOST_ADMIN_MCP_CHANGE_FORMAT_VERSION,
            "scope": "saved-user",
            "serverId": server_id,
            "change": "set-enabled",
            "enabled": enabled,
        }))
    }

    fn handle_mcp_remove(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let server_id = req_nonempty_str(command, "serverId", 256)?;
        self.edit_settings_field("mcpServers", is_active, |current| {
            let mut list = current.as_array().cloned().unwrap_or_default();
            let pos = list
                .iter()
                .position(|item| item.get("id").and_then(Value::as_str) == Some(server_id))
                .ok_or_else(|| "MCP server not found. Run mcp list.".to_owned())?;
            list.remove(pos);
            Ok(Value::Array(list))
        })?;
        Ok(json!({
            "formatVersion": HOST_ADMIN_MCP_CHANGE_FORMAT_VERSION,
            "scope": "saved-user",
            "serverId": server_id,
            "change": "remove",
        }))
    }

    fn validate_and_seal_mcp_server(&self, raw: &Map<String, Value>) -> Result<Value, String> {
        let id = req_nonempty_str(raw, "id", 256)?;
        let name = req_nonempty_str(raw, "name", 256)?;
        validate_mcp_server_name(name)?;
        let transport = raw
            .get("transport")
            .and_then(Value::as_object)
            .cloned()
            .ok_or_else(|| "Missing MCP server transport.".to_owned())?;
        let transport_type = req_nonempty_str(&transport, "type", 32)?;
        let mut sealed_transport = transport.clone();

        match transport_type {
            "stdio" => {
                let _ = req_nonempty_str(&transport, "command", 4096)?;
                if let Some(env_map) = transport.get("env").and_then(Value::as_object) {
                    let sealed_env = self.seal_mcp_kv(env_map)?;
                    sealed_transport.insert("env".to_owned(), Value::Object(sealed_env));
                }
            }
            "http" | "sse" => {
                let url = req_nonempty_str(&transport, "url", 4096)?;
                if !crate::native_supervisor::user_mcp::valid_url(url) {
                    return Err("Invalid MCP server URL.".to_owned());
                }
                if let Some(headers) = transport.get("headers") {
                    let parsed: BTreeMap<String, String> = serde_json::from_value(headers.clone())
                        .map_err(|_| "Invalid MCP server headers.".to_owned())?;
                    if !crate::native_supervisor::user_mcp::valid_headers(&parsed) {
                        return Err("Invalid MCP server headers.".to_owned());
                    }
                    let headers_map = headers
                        .as_object()
                        .ok_or_else(|| "Invalid MCP server headers.".to_owned())?;
                    let sealed_headers = self.seal_mcp_kv(headers_map)?;
                    sealed_transport.insert("headers".to_owned(), Value::Object(sealed_headers));
                }
            }
            other => return Err(format!("Unsupported MCP transport type '{other}'.")),
        }

        let mut server = raw.clone();
        server.insert("id".to_owned(), json!(id));
        server.insert("name".to_owned(), json!(name));
        server.insert("transport".to_owned(), Value::Object(sealed_transport));
        Ok(Value::Object(server))
    }

    fn seal_mcp_kv(&self, map: &Map<String, Value>) -> Result<Map<String, Value>, String> {
        if !map.is_empty() {
            self.assert_can_persist_secrets()?;
        }
        let mut out = Map::new();
        for (k, v) in map {
            if k == "__proto__" || k.is_empty() {
                return Err("Unsupported MCP value name.".to_owned());
            }
            let plain = v
                .as_str()
                .ok_or_else(|| format!("MCP value for '{k}' must be a string."))?;
            if is_encrypted_secret(plain) {
                return Err(
                    "Enter plaintext MCP values; stored ciphertext cannot be imported.".to_owned(),
                );
            }
            out.insert(k.clone(), json!(self.seal_secret(plain)?));
        }
        Ok(out)
    }

    fn handle_plugin_catalog(
        &self,
        action: &str,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let authority = self.require_settings()?;
        if matches!(
            action,
            "catalogs-list"
                | "catalogs-add"
                | "catalogs-inspect"
                | "catalogs-refresh"
                | "catalogs-remove"
                | "package-inspect"
        ) {
            let payload = match action {
                "catalogs-list" => json!({"action":"list"}),
                "catalogs-add" => {
                    let source = command
                        .get("source")
                        .and_then(Value::as_object)
                        .ok_or_else(|| "Missing catalog source.".to_owned())?;
                    validate_catalog_source(source)?;
                    json!({"action":"add", "source":source})
                }
                "catalogs-inspect" | "catalogs-refresh" | "catalogs-remove" => {
                    let id = req_nonempty_str(command, "catalogId", 64)?;
                    validate_uuid(id, "catalogId")?;
                    json!({"action": match action {
                        "catalogs-refresh" => "refresh",
                        "catalogs-remove" => "remove-source",
                        _ => "list",
                    }, "catalogId":id})
                }
                _ => {
                    let id = req_nonempty_str(command, "catalogId", 64)?;
                    validate_uuid(id, "catalogId")?;
                    let name = req_nonempty_str(command, "entryName", 200)?;
                    json!({"action":"inspect", "catalogId":id, "entryName":name})
                }
            };
            is_active()?;
            let result = self.call_bridge("pluginCatalog", payload)?;
            if action == "catalogs-inspect"
                && !result["catalogs"].as_array().is_some_and(|items| {
                    items.iter().any(|item| item["id"] == command["catalogId"])
                })
            {
                return Err("Plugin catalog was not found.".to_owned());
            }
            let settings = self.read_settings_map()?;
            return Ok(native_catalog_result(
                Value::Object(command.clone()),
                &result,
                &settings,
            ));
        }
        match action {
            "package-install" | "package-update" => {
                let catalog_id = req_nonempty_str(command, "catalogId", 64)?;
                validate_uuid(catalog_id, "catalogId")?;
                let entry_name = req_nonempty_str(command, "entryName", 200)?;
                let review_digest = req_sha256_hex(command, "reviewDigest")?;
                let inspection = self.call_bridge(
                    "pluginCatalog",
                    json!({"action":"inspect", "catalogId":catalog_id, "entryName":entry_name}),
                )?;
                let plugin = &inspection["inspection"]["plugin"];
                if plugin["name"].as_str() != Some(entry_name)
                    || inspection["inspection"]["digest"].as_str() != Some(review_digest.as_str())
                {
                    return Err(
                        "Catalog package changed since inspection. Run package inspect again."
                            .to_owned(),
                    );
                }
                let initial_state = catalog_install_state(plugin)?;
                is_active()?;
                let result = self.call_bridge(
                    "pluginCatalog",
                    json!({
                        "action": if action == "package-install" { "install" } else { "update" },
                        "catalogId":catalog_id, "entryName":entry_name, "reviewDigest":review_digest,
                    }),
                )?;
                if !result["installations"].as_array().is_some_and(|items| {
                    items.iter().any(|item| {
                        item["pluginName"].as_str() == Some(entry_name)
                            && item["catalogId"].as_str() == Some(catalog_id)
                            && item["entryName"].as_str() == Some(entry_name)
                            && item["digest"].as_str() == Some(review_digest.as_str())
                    })
                }) {
                    return Err("The supervisor did not confirm the reviewed package; inspect plugins list before retrying.".to_owned());
                }
                if action == "package-install" {
                    self.edit_settings_field("installedPlugins", is_active, |current| {
                        let mut installed = current.as_object().cloned().unwrap_or_default();
                        installed.entry(entry_name.to_owned()).or_insert(Value::Object(initial_state.clone()));
                        Ok(Value::Object(installed))
                    }).map_err(|err| format!("Package files were installed, but activation policy was not saved: {err}"))?;
                }
                let settings = self.read_settings_map()?;
                Ok(native_catalog_result(
                    Value::Object(command.clone()),
                    &result,
                    &settings,
                ))
            }
            "package-remove" => {
                let plugin_name = req_nonempty_str(command, "pluginName", 200)?;
                is_active()?;
                let result = self.call_bridge(
                    "pluginCatalog",
                    json!({"action":"remove-package", "pluginName":plugin_name}),
                )?;
                self.edit_settings_field("installedPlugins", is_active, |current| {
                    let mut installed = current.as_object().cloned().unwrap_or_default();
                    installed.remove(plugin_name);
                    Ok(Value::Object(installed))
                })
                .map_err(|err| {
                    format!(
                        "Package files were removed, but activation policy was not cleared: {err}"
                    )
                })?;
                let settings = self.read_settings_map()?;
                Ok(native_catalog_result(
                    Value::Object(command.clone()),
                    &result,
                    &settings,
                ))
            }
            "plugin-enabled" => {
                let plugin_name = req_nonempty_str(command, "pluginName", 200)?;
                let enabled = command
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| "Missing enabled boolean.".to_owned())?;
                let inventory = self.call_bridge("listPlugins", json!({}))?;
                let plugins = inventory["plugins"]
                    .as_array()
                    .ok_or_else(|| "Invalid plugin inventory.".to_owned())?;
                let plugin = plugins
                    .iter()
                    .find(|plugin| plugin["name"].as_str() == Some(plugin_name))
                    .ok_or_else(|| "Plugin not found. Run plugins list.".to_owned())?;
                let catalog = self.call_bridge("pluginCatalog", json!({"action":"list"}))?;
                let snap = authority.read_full().map_err(|e| e.to_string())?;
                let mut installed_map = snap
                    .settings
                    .get("installedPlugins")
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                let mut entry =
                    plugin_enable_state(plugin, installed_map.get(plugin_name), enabled)?;
                entry.insert("enabled".to_owned(), json!(enabled));
                installed_map.insert(plugin_name.to_owned(), Value::Object(entry));

                let mut patch = Map::new();
                patch.insert("installedPlugins".to_owned(), Value::Object(installed_map));
                is_active()?;
                self.patch_settings(patch, snap.sequence)?;
                let next_settings = self.read_settings_map()?;
                let mut result =
                    native_catalog_result(Value::Object(command.clone()), &catalog, &next_settings);
                result["pluginState"] = json!({"pluginName":plugin_name, "enabled":enabled});
                Ok(result)
            }
            other => Err(format!("Unsupported catalog action '{other}'.")),
        }
    }

    // -------------------------------------------------------------------------
    // Controlled CLI Runs (`hostRuns.ts` / `hostRunSelection.ts`)
    // -------------------------------------------------------------------------

    fn handle_run_options(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let project_id = req_nonempty_str(command, "projectId", 200)?;
        let agent_kind = req_nonempty_str(command, "agentKind", 128)?;
        let runtime_variant = opt_str(command, "runtimeVariant");
        let _project = self.require_active_project(project_id)?;
        let settings = self.read_settings_map()?;
        let models = self.resolve_run_models(agent_kind, runtime_variant, &settings)?;
        let (approval_policies, sandbox_modes) = default_run_policies(agent_kind);
        let mut out = Map::new();
        out.insert("formatVersion".to_owned(), json!(HOST_RUN_FORMAT_VERSION));
        out.insert("scope".to_owned(), json!("controlled-run-options"));
        out.insert("projectId".to_owned(), json!(project_id));
        out.insert("agentKind".to_owned(), json!(agent_kind));
        if let Some(rv) = runtime_variant {
            out.insert("runtimeVariant".to_owned(), json!(rv));
        }
        out.insert("models".to_owned(), Value::Array(models));
        out.insert(
            "approvalPolicies".to_owned(),
            Value::Array(approval_policies),
        );
        out.insert("sandboxModes".to_owned(), Value::Array(sandbox_modes));
        Ok(Value::Object(out))
    }

    fn handle_run_prepare(
        &self,
        command: &Map<String, Value>,
        with_files: bool,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        is_active()?;
        let project_id = req_nonempty_str(command, "projectId", 200)?;
        let agent_kind = req_nonempty_str(command, "agentKind", 128)?;
        let runtime_variant = opt_str(command, "runtimeVariant").map(ToOwned::to_owned);
        let model = req_nonempty_str(command, "model", 256)?.to_owned();
        let prompt = req_run_prompt(command)?;
        let effort = opt_str(command, "effort").map(ToOwned::to_owned);
        let approval_policy = opt_str(command, "approvalPolicy").map(ToOwned::to_owned);
        let sandbox_mode = opt_str(command, "sandboxMode").map(ToOwned::to_owned);
        let wsl_distro = opt_str(command, "wslDistro").map(ToOwned::to_owned);

        let project = self.require_active_project(project_id)?;
        if project
            .get("location")
            .and_then(|l| l.get("kind"))
            .and_then(Value::as_str)
            == Some("wsl")
            || wsl_distro.is_some()
        {
            return Err(
                "Controlled runs in WSL are not qualified for joined cancellation. Use the selected distro's supported terminal workflow."
                    .to_owned(),
            );
        }

        let attachments = if with_files {
            stage_run_files(command, &self.config.base_dir)?
        } else {
            Vec::new()
        };

        self.sweep_expired_runs();
        let run_id = Uuid::new_v4().to_string();
        let thread_id = Uuid::new_v4().to_string();
        let state = HostRunState {
            run_id: run_id.clone(),
            thread_id: thread_id.clone(),
            format_version: HOST_RUN_FORMAT_VERSION,
            interactive: false,
            tool_events: false,
            started: false,
            finished: false,
            terminal_state: None,
            history_committed: false,
            retirement_confirmed: false,
            error: None,
            prompt,
            project_id: project_id.to_owned(),
            agent_kind: agent_kind.to_owned(),
            runtime_variant,
            model,
            effort,
            approval_policy,
            sandbox_mode,
            attachments,
            resume: false,
            events: Vec::new(),
            buffer_bytes: 0,
            pending_request: None,
            last_access_ms: current_unix_ms(),
        };
        let mut runs = lock_mutex(&self.runs);
        if runs.len() >= HOST_RUN_MAX_CONCURRENT {
            return Err("Too many concurrent controlled runs are active.".to_owned());
        }
        runs.insert(run_id.clone(), Arc::new(Mutex::new(state)));

        Ok(json!({
            "formatVersion": HOST_RUN_FORMAT_VERSION,
            "scope": "controlled-run",
            "runId": run_id,
            "threadId": thread_id,
        }))
    }

    fn handle_run_resume_prepare(
        &self,
        command: &Map<String, Value>,
        with_files: bool,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        is_active()?;
        let thread_id = req_nonempty_str(command, "threadId", 200)?;
        let prompt = req_run_prompt(command)?;
        let thread = self
            .db
            .execute_op("read_thread", &json!({ "id": thread_id }))
            .map_err(|err| err.message)?;
        if thread.is_null() {
            return Err(
                "Persisted session not found in this profile. Run sessions list.".to_owned(),
            );
        }
        if thread.get("archived").and_then(Value::as_bool) == Some(true)
            || thread.get("done").and_then(Value::as_bool) == Some(true)
        {
            return Err(
                "Cannot resume an archived or done session. Reopen or unarchive it first."
                    .to_owned(),
            );
        }
        let project_id = thread
            .get("projectId")
            .and_then(Value::as_str)
            .ok_or_else(|| "Saved session is missing projectId.".to_owned())?
            .to_owned();
        let agent_kind = thread
            .get("agentKind")
            .and_then(Value::as_str)
            .ok_or_else(|| "Saved session is missing agentKind.".to_owned())?
            .to_owned();
        let model = thread
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("default")
            .to_owned();
        let _project = self.require_active_project(&project_id)?;

        let attachments = if with_files {
            stage_run_files(command, &self.config.base_dir)?
        } else {
            Vec::new()
        };

        self.sweep_expired_runs();
        let run_id = Uuid::new_v4().to_string();
        let state = HostRunState {
            run_id: run_id.clone(),
            thread_id: thread_id.to_owned(),
            format_version: HOST_RUN_FORMAT_VERSION,
            interactive: false,
            tool_events: false,
            started: false,
            finished: false,
            terminal_state: None,
            history_committed: false,
            retirement_confirmed: false,
            error: None,
            prompt,
            project_id,
            agent_kind,
            runtime_variant: thread
                .get("runtimeVariant")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            model,
            effort: thread
                .get("effort")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            approval_policy: thread
                .get("approvalPolicy")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            sandbox_mode: thread
                .get("sandboxMode")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            attachments,
            resume: true,
            events: Vec::new(),
            buffer_bytes: 0,
            pending_request: None,
            last_access_ms: current_unix_ms(),
        };
        let mut runs = lock_mutex(&self.runs);
        if runs.len() >= HOST_RUN_MAX_CONCURRENT {
            return Err("Too many concurrent controlled runs are active.".to_owned());
        }
        runs.insert(run_id.clone(), Arc::new(Mutex::new(state)));

        Ok(json!({
            "formatVersion": HOST_RUN_FORMAT_VERSION,
            "scope": "controlled-run",
            "runId": run_id,
            "threadId": thread_id,
        }))
    }

    fn handle_run_directory(
        &self,
        action: &str,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        is_active()?;
        let directory = req_nonempty_str(command, "directory", 32_768)?;
        if derive_location_from_path(directory)
            .get("kind")
            .and_then(Value::as_str)
            == Some("wsl")
        {
            return Err(
                "Controlled directory runs in WSL are not qualified for joined cancellation. Use the selected distro's supported terminal workflow; no project was registered or native fallback attempted."
                    .to_owned(),
            );
        }
        let mut add_cmd = Map::new();
        add_cmd.insert("action".to_owned(), json!("projects-add"));
        add_cmd.insert("path".to_owned(), json!(directory));
        let added = self.handle_projects_add(&add_cmd)?;
        let project = added
            .get("project")
            .cloned()
            .ok_or_else(|| "Failed to register project for directory run.".to_owned())?;
        let created = added
            .get("created")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if project.get("disabled").and_then(Value::as_bool) == Some(true) {
            return Err(
                "The project at this directory is disabled. Enable it explicitly before running."
                    .to_owned(),
            );
        }
        let project_id = project
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "Project missing id.".to_owned())?;
        let mut forwarded = command.clone();
        forwarded.remove("directory");
        forwarded.insert("projectId".to_owned(), json!(project_id));

        if action == "run-directory-options" {
            let options = self.handle_run_options(&forwarded)?;
            return Ok(json!({
                "formatVersion": HOST_RUN_FORMAT_VERSION,
                "scope": "controlled-directory-run",
                "project": project,
                "created": created,
                "options": options,
            }));
        }

        let with_files = action == "run-directory-files-prepare";
        let run = self.handle_run_prepare(&forwarded, with_files, is_active)?;
        Ok(json!({
            "formatVersion": HOST_RUN_FORMAT_VERSION,
            "scope": "controlled-directory-run",
            "project": project,
            "created": created,
            "run": run,
        }))
    }

    fn handle_run_interactive_prepare(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let inner = command
            .get("command")
            .and_then(Value::as_object)
            .ok_or_else(|| "Missing interactive preparation command.".to_owned())?;
        let inner_action = req_nonempty_str(inner, "action", 64)?;
        let result = match inner_action {
            "run-prepare" => self.handle_run_prepare(inner, false, is_active)?,
            "run-files-prepare" => self.handle_run_prepare(inner, true, is_active)?,
            "run-resume-prepare" => self.handle_run_resume_prepare(inner, false, is_active)?,
            "run-resume-files-prepare" => self.handle_run_resume_prepare(inner, true, is_active)?,
            "run-directory-prepare" | "run-directory-files-prepare" => {
                self.handle_run_directory(inner_action, inner, is_active)?
            }
            other => {
                return Err(format!(
                    "Unsupported run-interactive-prepare inner action '{other}'."
                ));
            }
        };
        let run_id = extract_run_id_from_prepare_result(inner_action, &result)?;
        if let Some(run_arc) = lock_mutex(&self.runs).get(&run_id).cloned() {
            lock_mutex(&run_arc).interactive = true;
        }
        Ok(result)
    }

    fn handle_run_tool_events_prepare(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let inner = command
            .get("command")
            .and_then(Value::as_object)
            .ok_or_else(|| "Missing tool-events preparation command.".to_owned())?;
        let inner_action = req_nonempty_str(inner, "action", 64)?;
        let mut result = match inner_action {
            "run-interactive-prepare" => self.handle_run_interactive_prepare(inner, is_active)?,
            "run-prepare" => self.handle_run_prepare(inner, false, is_active)?,
            "run-files-prepare" => self.handle_run_prepare(inner, true, is_active)?,
            "run-resume-prepare" => self.handle_run_resume_prepare(inner, false, is_active)?,
            "run-resume-files-prepare" => self.handle_run_resume_prepare(inner, true, is_active)?,
            "run-directory-prepare" | "run-directory-files-prepare" => {
                self.handle_run_directory(inner_action, inner, is_active)?
            }
            other => {
                return Err(format!(
                    "Unsupported run-tool-events-prepare inner action '{other}'."
                ));
            }
        };
        let leaf_action = if inner_action == "run-interactive-prepare" {
            inner
                .get("command")
                .and_then(|c| c.get("action"))
                .and_then(Value::as_str)
                .unwrap_or(inner_action)
        } else {
            inner_action
        };
        let run_id = extract_run_id_from_prepare_result(leaf_action, &result)?;
        if let Some(run_arc) = lock_mutex(&self.runs).get(&run_id).cloned() {
            let mut guard = lock_mutex(&run_arc);
            guard.tool_events = true;
            guard.format_version = HOST_RUN_TOOL_EVENT_FORMAT_VERSION;
        }
        if let Some(obj) = result.as_object_mut() {
            if let Some(run_obj) = obj.get_mut("run").and_then(Value::as_object_mut) {
                run_obj.insert(
                    "formatVersion".to_owned(),
                    json!(HOST_RUN_TOOL_EVENT_FORMAT_VERSION),
                );
            } else {
                obj.insert(
                    "formatVersion".to_owned(),
                    json!(HOST_RUN_TOOL_EVENT_FORMAT_VERSION),
                );
            }
        }
        Ok(result)
    }

    fn handle_run_start(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let run_id = req_nonempty_str(command, "runId", 64)?;
        validate_uuid(run_id, "runId")?;
        let run_arc = lock_mutex(&self.runs)
            .get(run_id)
            .cloned()
            .ok_or_else(|| "Controlled run not found or expired.".to_owned())?;

        let (
            thread_id,
            format_version,
            project_id,
            agent_kind,
            runtime_variant,
            model,
            effort,
            approval_policy,
            sandbox_mode,
            prompt,
            attachments,
            resume,
        ) = {
            let mut guard = lock_mutex(&run_arc);
            if guard.started {
                return Err("Controlled run has already been started.".to_owned());
            }
            guard.started = true;
            guard.last_access_ms = current_unix_ms();
            (
                guard.thread_id.clone(),
                guard.format_version,
                guard.project_id.clone(),
                guard.agent_kind.clone(),
                guard.runtime_variant.clone(),
                guard.model.clone(),
                guard.effort.clone(),
                guard.approval_policy.clone(),
                guard.sandbox_mode.clone(),
                guard.prompt.clone(),
                guard.attachments.clone(),
                guard.resume,
            )
        };

        let (subscription, sub_rx) = self.events.subscribe();
        let mut watcher = RunWatch {
            events: Arc::clone(&self.events),
            subscription,
            stop: Arc::new(AtomicBool::new(false)),
            worker: None,
        };
        let bridge_req = json!({
            "threadId": thread_id,
            "projectId": project_id,
            "agentKind": agent_kind,
            "runtimeVariant": runtime_variant,
            "model": model,
            "effort": effort,
            "approvalPolicy": approval_policy,
            "sandboxMode": sandbox_mode,
            "prompt": prompt,
            "attachments": attachments,
            "resume": resume,
        });
        let start_res = self.call_bridge(
            if resume {
                "resumeThreadTurn"
            } else {
                "startControlledRun"
            },
            bridge_req,
        );
        if let Err(err) = start_res {
            let mut guard = lock_mutex(&run_arc);
            guard.finished = true;
            guard.terminal_state = Some("failed".to_owned());
            guard.error = Some(err.clone());
            push_run_event(
                &mut guard,
                json!({
                    "type": "run.finished",
                    "state": "failed",
                    "historyCommitted": false,
                    "retirementConfirmed": false,
                    "error": err,
                }),
            );
            return Ok(json!({
                "formatVersion": format_version,
                "scope": "controlled-run",
                "runId": run_id,
                "threadId": thread_id,
                "result": {
                    "type": "run.finished",
                    "state": "failed",
                    "historyCommitted": false,
                    "retirementConfirmed": false,
                    "error": guard.error,
                }
            }));
        }

        let runs_map_ref = Arc::clone(&run_arc);
        let run_done = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
        let watcher_done = Arc::clone(&run_done);
        let watcher_stop = Arc::clone(&watcher.stop);
        let target_thread = thread_id.clone();
        watcher.worker = Some(thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(600);
            while !watcher_stop.load(Ordering::Acquire)
                && let Some(rem) = deadline.checked_duration_since(Instant::now())
            {
                match sub_rx.recv_timeout(rem) {
                    Ok((_, raw_frame)) => {
                        if watcher_stop.load(Ordering::Acquire) {
                            break;
                        }
                        let Ok(frame) = serde_json::from_str::<Value>(&raw_frame) else {
                            continue;
                        };
                        let Some(event) = frame.get("event") else {
                            continue;
                        };
                        if event.get("threadId").and_then(Value::as_str) != Some(&target_thread) {
                            continue;
                        }
                        let mut guard = lock_mutex(&runs_map_ref);
                        if apply_supervisor_event_to_run(&mut guard, event) {
                            break;
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => break,
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
            {
                let (done_lock, done_cv) = &*watcher_done;
                let mut done = lock_mutex(done_lock);
                *done = true;
                done_cv.notify_all();
            }
        }));

        // Wait until finished or aborted
        loop {
            is_active()?;
            let finished_snapshot = {
                let guard = lock_mutex(&run_arc);
                if guard.finished {
                    Some(json!({
                        "type": "run.finished",
                        "state": guard.terminal_state.as_deref().unwrap_or("completed"),
                        "historyCommitted": guard.history_committed,
                        "retirementConfirmed": guard.retirement_confirmed,
                        "error": guard.error,
                    }))
                } else {
                    None
                }
            };
            if let Some(mut finished_obj) = finished_snapshot {
                if let Some(map) = finished_obj.as_object_mut()
                    && map.get("error").is_some_and(Value::is_null)
                {
                    map.remove("error");
                }
                return Ok(json!({
                    "formatVersion": format_version,
                    "scope": "controlled-run",
                    "runId": run_id,
                    "threadId": thread_id,
                    "result": finished_obj,
                }));
            }
            let (done_lock, done_cv) = &*run_done;
            let guard = lock_mutex(done_lock);
            if *guard {
                drop(guard);
                if !lock_mutex(&run_arc).finished {
                    return Err("Controlled run event stream ended.".to_owned());
                }
            } else {
                let _ = done_cv.wait_timeout(guard, Duration::from_millis(200));
            }
        }
    }

    fn handle_run_read(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let run_id = req_nonempty_str(command, "runId", 64)?;
        validate_uuid(run_id, "runId")?;
        let cursor = command
            .get("cursor")
            .and_then(Value::as_u64)
            .ok_or_else(|| "Missing non-negative run cursor.".to_owned())?
            as usize;
        let run_arc = lock_mutex(&self.runs)
            .get(run_id)
            .cloned()
            .ok_or_else(|| "Controlled run not found or expired.".to_owned())?;
        let mut guard = lock_mutex(&run_arc);
        guard.last_access_ms = current_unix_ms();
        let total = guard.events.len();
        let slice: Vec<Value> = if cursor < total {
            guard.events[cursor..total.min(cursor + 128)].to_vec()
        } else {
            Vec::new()
        };
        let next_cursor = cursor.min(total) + slice.len();
        let finished = guard.finished && next_cursor >= total;
        Ok(json!({
            "formatVersion": guard.format_version,
            "scope": "controlled-run",
            "runId": guard.run_id,
            "threadId": guard.thread_id,
            "cursor": cursor,
            "nextCursor": next_cursor,
            "events": slice,
            "finished": finished,
        }))
    }

    fn handle_run_cancel(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let run_id = req_nonempty_str(command, "runId", 64)?;
        validate_uuid(run_id, "runId")?;
        let run_arc = lock_mutex(&self.runs)
            .get(run_id)
            .cloned()
            .ok_or_else(|| "Controlled run not found or expired.".to_owned())?;
        let (thread_id, format_version) = {
            let mut guard = lock_mutex(&run_arc);
            guard.finished = true;
            if guard.terminal_state.is_none() {
                guard.terminal_state = Some("cancelled".to_owned());
            }
            guard.retirement_confirmed = true;
            let history_committed = guard.history_committed;
            push_run_event(
                &mut guard,
                json!({
                    "type": "run.finished",
                    "state": "cancelled",
                    "historyCommitted": history_committed,
                    "retirementConfirmed": true,
                }),
            );
            (guard.thread_id.clone(), guard.format_version)
        };
        let _ = self.retire_thread_runtime(&thread_id);
        Ok(json!({
            "formatVersion": format_version,
            "scope": "controlled-run",
            "runId": run_id,
            "threadId": thread_id,
            "retired": true,
        }))
    }

    fn handle_run_request_read(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let run_id = req_nonempty_str(command, "runId", 64)?;
        validate_uuid(run_id, "runId")?;
        let run_arc = lock_mutex(&self.runs)
            .get(run_id)
            .cloned()
            .ok_or_else(|| "Controlled run not found or expired.".to_owned())?;
        let mut guard = lock_mutex(&run_arc);
        if !guard.interactive {
            return Err("Interactive requests are not enabled on this run.".to_owned());
        }
        guard.last_access_ms = current_unix_ms();
        let req_val = guard.pending_request.as_ref().map(|pending| {
            json!({
                "requestToken": pending.request_token,
                "requestType": pending.request_type,
                "payload": pending.payload,
            })
        });
        Ok(json!({
            "formatVersion": guard.format_version,
            "scope": "controlled-run",
            "runId": guard.run_id,
            "threadId": guard.thread_id,
            "request": req_val,
        }))
    }

    fn handle_run_request_respond(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let run_id = req_nonempty_str(command, "runId", 64)?;
        validate_uuid(run_id, "runId")?;
        let request_token = req_nonempty_str(command, "requestToken", 64)?;
        validate_uuid(request_token, "requestToken")?;
        let response = command
            .get("response")
            .ok_or_else(|| "Missing run response payload.".to_owned())?;
        let encoded_len = serde_json::to_string(response)
            .map(|s| s.len())
            .unwrap_or(usize::MAX);
        if encoded_len > HOST_RUN_REQUEST_BYTES {
            return Err("The run response exceeds 24 KiB.".to_owned());
        }

        let run_arc = lock_mutex(&self.runs)
            .get(run_id)
            .cloned()
            .ok_or_else(|| "Controlled run not found or expired.".to_owned())?;
        let (thread_id, format_version, pending) = {
            let mut guard = lock_mutex(&run_arc);
            if !guard.interactive {
                return Err("Interactive requests are not enabled on this run.".to_owned());
            }
            let pending = guard
                .pending_request
                .take()
                .ok_or_else(|| "No interactive request is pending for this run.".to_owned())?;
            if pending.request_token != request_token {
                guard.pending_request = Some(pending);
                return Err("Request token does not match the active pending request.".to_owned());
            }
            (guard.thread_id.clone(), guard.format_version, pending)
        };

        let _ = self.call_bridge(
            "resolveThreadServerRequest",
            json!({
                "threadId": thread_id,
                "requestId": pending.server_request_id,
                "method": pending.request_type,
                "incarnation": pending.incarnation,
                "response": response,
            }),
        )?;

        Ok(json!({
            "formatVersion": format_version,
            "scope": "controlled-run",
            "runId": run_id,
            "threadId": thread_id,
            "accepted": true,
        }))
    }

    fn require_active_project(&self, project_id: &str) -> Result<Value, String> {
        let project = self
            .db
            .execute_op("read_project", &json!({ "id": project_id }))
            .map_err(|err| err.message)?;
        if project.is_null() {
            return Err(
                "Persisted project not found in this profile. Run projects list.".to_owned(),
            );
        }
        if project.get("disabled").and_then(Value::as_bool) == Some(true) {
            return Err(
                "The selected project is disabled. Enable it explicitly before running.".to_owned(),
            );
        }
        Ok(project)
    }

    fn resolve_run_models(
        &self,
        agent_kind: &str,
        runtime_variant: Option<&str>,
        settings: &Map<String, Value>,
    ) -> Result<Vec<Value>, String> {
        if let Some(custom_list) = settings.get("customAcpAgents").and_then(Value::as_array)
            && let Some(custom) = custom_list.iter().find(|entry| {
                let id = entry.get("id").and_then(Value::as_str).unwrap_or("");
                format!("acp:{id}") == agent_kind || id == agent_kind
            })
            && let Some(models) = custom
                .get("definition")
                .and_then(|d| d.get("capabilities"))
                .and_then(|c| c.get("models"))
                .and_then(Value::as_array)
        {
            return Ok(models
                .iter()
                .filter_map(Value::as_str)
                .map(|m| json!({ "id": m, "label": m, "efforts": [] }))
                .collect());
        }

        if let Some(bridge) = &self.supervisor_bridge
            && let Ok(resp) = bridge.request(
                "listProviderModels",
                json!({
                    "agentKind": agent_kind,
                    "runtimeVariant": runtime_variant,
                }),
            )
            && let Some(models) = resp.get("models").and_then(Value::as_array)
        {
            return Ok(models.clone());
        }

        Ok(vec![json!({
            "id": "default",
            "label": "Default",
            "efforts": []
        })])
    }

    fn sweep_expired_runs(&self) {
        let now_ms = current_unix_ms();
        let mut guard = lock_mutex(&self.runs);
        guard.retain(|_, arc| {
            let run = lock_mutex(arc);
            !run.finished || now_ms.saturating_sub(run.last_access_ms) <= HOST_RUN_IDLE_TTL_MS
        });
    }
}

struct ExportStreamWriter {
    state: Arc<ExportSessionState>,
}

impl Write for ExportStreamWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.state.cancelled.load(Ordering::SeqCst) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "export cancelled",
            ));
        }
        let mut guard = lock_mutex(&self.state.data);
        if guard.len().saturating_add(buf.len()) > SESSION_EXPORT_BUFFER_LIMIT {
            return Err(std::io::Error::other("export buffer limit exceeded"));
        }
        guard.extend_from_slice(buf);
        self.state.condvar.notify_all();
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

// =============================================================================
// Validation & Protocol Gate Helpers
// =============================================================================

pub fn is_readonly_admin_action(action: &str) -> bool {
    matches!(
        action,
        "clients-list"
            | "pairings-list"
            | "providers-list"
            | "providers-inventory"
            | "providers-catalog"
            | "providers-drivers"
            | "providers-check-add"
            | "providers-prepare-configuration"
            | "auth-methods"
            | "auth-accounts"
            | "auth-read"
            | "auth-write"
            | "plugins-list"
            | "mcp-list"
            | "mcp-inspect"
            | "mcp-check-add"
            | "mcp-prepare-configuration"
            | "mcp-auth-status"
            | "plugin-accounts-list"
            | "catalogs-list"
            | "catalogs-inspect"
            | "package-inspect"
            | "projects-list"
            | "projects-inspect"
            | "sessions-list"
            | "sessions-inspect"
            | "sessions-export-read"
            | "sessions-export-cancel"
            | "run-options"
            | "run-read"
            | "run-cancel"
            | "run-request-read"
    )
}

fn parse_and_validate_admin_request(payload: &Value) -> Result<(u64, Map<String, Value>), String> {
    let obj = payload
        .as_object()
        .ok_or_else(|| "Admin payload must be an object.".to_owned())?;
    for key in obj.keys() {
        if key != "adminVersion" && key != "command" {
            return Err(format!("Unsupported admin request key '{key}'."));
        }
    }
    let version = obj
        .get("adminVersion")
        .and_then(Value::as_u64)
        .ok_or_else(|| "Missing or invalid adminVersion.".to_owned())?;
    if !(HOST_ADMIN_MIN_VERSION..=HOST_ADMIN_MAX_VERSION).contains(&version) {
        return Err(format!("Unsupported adminVersion {version}."));
    }
    let command = obj
        .get("command")
        .and_then(Value::as_object)
        .ok_or_else(|| "Admin payload missing command object.".to_owned())?;
    let action = command
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| "Admin command missing action.".to_owned())?;

    if !is_action_valid_for_version(version, action) {
        return Err(format!(
            "Action '{action}' is not valid under adminVersion {version}."
        ));
    }
    Ok((version, command.clone()))
}

fn is_action_valid_for_version(version: u64, action: &str) -> bool {
    match version {
        1 => matches!(
            action,
            "providers-list"
                | "providers-catalog"
                | "providers-install"
                | "providers-add"
                | "providers-configure"
                | "auth-methods"
                | "auth-login"
                | "auth-logout"
                | "auth-read"
                | "auth-write"
                | "auth-close"
                | "clients-list"
                | "clients-revoke"
                | "pairings-list"
                | "pairings-revoke"
        ),
        2 => {
            is_action_valid_for_version(1, action)
                || matches!(
                    action,
                    "auth-accounts"
                        | "providers-remove"
                        | "providers-unset-environment"
                        | "pairings-create"
                )
        }
        3 => matches!(
            action,
            "providers-prepare-configuration" | "providers-configure-checked"
        ),
        4 => matches!(
            action,
            "plugins-list" | "plugins-refresh" | "mcp-list" | "mcp-inspect"
        ),
        5 => matches!(action, "providers-drivers" | "providers-check-add"),
        6 => matches!(action, "mcp-set-enabled" | "mcp-remove"),
        7 => matches!(
            action,
            "mcp-add" | "mcp-prepare-configuration" | "mcp-configure-checked"
        ),
        8 => matches!(
            action,
            "sessions-list" | "sessions-inspect" | "sessions-stop"
        ),
        9 => action == "mcp-check-add",
        10 => matches!(
            action,
            "plugin-accounts-list"
                | "plugin-account-select"
                | "plugin-account-logout"
                | "mcp-auth-status"
                | "mcp-auth-logout"
        ),
        11 => matches!(
            action,
            "mcp-auth-start"
                | "mcp-auth-wait"
                | "plugin-account-start"
                | "plugin-account-wait"
                | "integration-auth-cancel"
        ),
        12 => matches!(
            action,
            "catalogs-list"
                | "catalogs-add"
                | "catalogs-inspect"
                | "catalogs-refresh"
                | "catalogs-remove"
                | "package-inspect"
                | "package-install"
                | "package-update"
                | "package-remove"
                | "plugin-enabled"
        ),
        13 => matches!(
            action,
            "sessions-export-start" | "sessions-export-read" | "sessions-export-cancel"
        ),
        14 => matches!(
            action,
            "projects-list" | "projects-add" | "projects-inspect"
        ),
        15 => matches!(
            action,
            "run-options" | "run-prepare" | "run-start" | "run-read" | "run-cancel"
        ),
        16 => action == "custom-providers",
        17 => action == "providers-inventory",
        18 => action == "sessions-update",
        19 => action == "run-resume-prepare",
        20 => matches!(action, "run-directory-prepare" | "run-directory-options"),
        21 => matches!(
            action,
            "run-files-prepare" | "run-resume-files-prepare" | "run-directory-files-prepare"
        ),
        22 | 23 => matches!(
            action,
            "run-interactive-prepare" | "run-request-read" | "run-request-respond"
        ),
        24 => action == "run-tool-events-prepare",
        _ => false,
    }
}

fn admin_error_result(admin_version: u64, message: &str) -> Value {
    let redacted = redact_diagnostic_line(message);
    let trimmed: String = if redacted.is_empty() {
        "Administration failed. Run doctor for diagnostics.".to_owned()
    } else {
        redacted.chars().take(2_000).collect()
    };
    json!({
        "adminVersion": admin_version,
        "outcome": {
            "ok": false,
            "error": trimmed,
        }
    })
}

pub fn redact_diagnostic_line(input: &str) -> String {
    let collapsed = input.replace(['\r', '\n'], " ");
    let mut result = collapsed;
    // Redact common secret tokens and bearer credentials.
    for prefix in [
        "Bearer ", "bearer ", "token=", "key=", "apiKey=", "api_key=", "secret=",
    ] {
        while let Some(idx) = result.find(prefix) {
            let start = idx + prefix.len();
            let rest = &result[start..];
            let end_rel = rest
                .find(|c: char| c.is_whitespace() || matches!(c, '&' | ',' | ';' | '"' | '\''))
                .unwrap_or(rest.len());
            if rest[..end_rel].starts_with("[redacted]") {
                break;
            }
            let mut next = String::with_capacity(result.len());
            next.push_str(&result[..start]);
            next.push_str("[redacted]");
            next.push_str(&rest[end_rel..]);
            result = next;
        }
    }
    result.trim().to_owned()
}

fn lock_mutex<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn current_unix_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis())
}

fn current_iso_timestamp() -> String {
    let ms = current_unix_ms() as u64;
    unix_ms_to_iso(ms)
}

fn unix_ms_to_iso(ms: u64) -> String {
    let total_secs = ms / 1_000;
    let millis = ms % 1_000;
    let days_since_epoch = total_secs / 86_400;
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    let (year, month, day) = civil_from_days(days_since_epoch as i64);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(m <= 2);
    (year, m as u32, d as u32)
}

fn req_nonempty_str<'a>(
    obj: &'a Map<String, Value>,
    field: &str,
    max_len: usize,
) -> Result<&'a str, String> {
    let s = obj
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("Missing or invalid '{field}'."))?;
    if s.is_empty() || s.len() > max_len {
        return Err(format!("Field '{field}' must be 1..={max_len} characters."));
    }
    Ok(s)
}

fn opt_str<'a>(obj: &'a Map<String, Value>, field: &str) -> Option<&'a str> {
    obj.get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

fn req_sha256_hex(obj: &Map<String, Value>, field: &str) -> Result<String, String> {
    let s = req_nonempty_str(obj, field, 64)?;
    if s.len() != 64 || !s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err(format!(
            "Field '{field}' must be a 64-character lowercase hex digest."
        ));
    }
    Ok(s.to_owned())
}

fn validate_uuid(raw: &str, field: &str) -> Result<(), String> {
    if Uuid::parse_str(raw).is_err() {
        return Err(format!("Field '{field}' must be a valid UUID."));
    }
    Ok(())
}

fn validate_env_name(name: &str) -> Result<(), String> {
    if name == "__proto__" || name.is_empty() || name.len() > 200 {
        return Err(format!("Invalid environment variable name '{name}'."));
    }
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else {
        return Err("Empty environment variable name.".to_owned());
    };
    if !(first.is_ascii_alphabetic() || first == b'_')
        || !bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return Err(format!("Invalid environment variable name '{name}'."));
    }
    Ok(())
}

fn validate_agent_instance_id(id: &str) -> Result<(), String> {
    if id.is_empty()
        || id.len() > 128
        || BUILTIN_AGENT_IDS.contains(&id)
        || id == "__proto__"
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(format!("Invalid profile ID '{id}'."));
    }
    Ok(())
}

fn validate_custom_acp_id(id: &str) -> Result<(), String> {
    validate_agent_instance_id(id)?;
    if id.len() > 128 - 4 {
        return Err("Custom provider ID exceeds maximum length.".to_owned());
    }
    Ok(())
}

fn validate_profile_driver(driver: &str) -> Result<(), String> {
    if !AGENT_PROFILE_DRIVERS.iter().any(|(d, _)| *d == driver) {
        return Err(format!("Unsupported profile driver '{driver}'."));
    }
    Ok(())
}

fn validate_profile_config(driver: &str, config: Option<&Value>) -> Result<(), String> {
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

fn validate_custom_acp_definition(def: &Value) -> Result<(), String> {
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

fn validate_mcp_server_name(name: &str) -> Result<(), String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.len() > 120 || trimmed == "__proto__" || trimmed.contains('\0')
    {
        return Err("Invalid MCP server name.".to_owned());
    }
    Ok(())
}

fn validate_catalog_source(source: &Map<String, Value>) -> Result<(), String> {
    let kind = req_nonempty_str(source, "type", 32)?;
    match kind {
        "local" => {
            let _ = req_nonempty_str(source, "path", 4096)?;
            Ok(())
        }
        "git" | "http" | "registry" => {
            let url = req_nonempty_str(source, "url", 4096)?;
            if !url.starts_with("https://")
                || url.contains('?')
                || url.contains('#')
                || url.split('/').nth(2).is_some_and(|host| host.contains('@'))
            {
                return Err(
                    "Catalog repositories require credential-free HTTPS without query or fragment."
                        .to_owned(),
                );
            }
            Ok(())
        }
        other => Err(format!("Unsupported catalog source type '{other}'.")),
    }
}

fn is_encrypted_secret(value: &str) -> bool {
    ENCRYPTED_SECRET_PREFIXES
        .iter()
        .any(|prefix| value.starts_with(prefix))
}

fn canonical_json(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut sorted = BTreeMap::new();
            for (k, v) in map {
                sorted.insert(k.clone(), canonical_json(v));
            }
            let mut out = Map::new();
            for (k, v) in sorted {
                out.insert(k, v);
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(canonical_json).collect()),
        other => other.clone(),
    }
}

fn hmac_sha256_hex(secret: &[u8; 32], message: &[u8]) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret);
    let tag = hmac::sign(&key, message);
    hex_encode(tag.as_ref())
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn url_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn format_auth_error(err: AuthError) -> String {
    err.message
}

fn format_settings_error(err: SettingsAuthorityError) -> String {
    err.to_string()
}

// =============================================================================
// Auth File Pairing Helpers (without touching `auth.rs`)
// =============================================================================

fn read_pairings_from_auth_file(path: &Path) -> Result<Vec<Value>, String> {
    let raw = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(format!("Failed to read remote auth state: {err}")),
    };
    let parsed: Value = serde_json::from_str(&raw)
        .map_err(|err| format!("Failed to parse remote auth state: {err}"))?;
    let now_ms = current_unix_ms() as u64;
    let mut out = Vec::new();
    if let Some(entries) = parsed.get("pairingCredentials").and_then(Value::as_array) {
        for entry in entries {
            let expires_at_ms = entry
                .get("expiresAtMs")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            if expires_at_ms <= now_ms {
                continue;
            }
            let Some(id) = entry.get("id").and_then(Value::as_str) else {
                continue;
            };
            let scopes = entry.get("scopes").cloned().unwrap_or_else(|| json!([]));
            let mut item = Map::new();
            item.insert("id".to_owned(), json!(id));
            item.insert("scopes".to_owned(), scopes);
            if let Some(label) = entry.get("label").and_then(Value::as_str) {
                item.insert("label".to_owned(), json!(label));
            }
            item.insert("expiresAt".to_owned(), json!(unix_ms_to_iso(expires_at_ms)));
            out.push(Value::Object(item));
        }
    }
    Ok(out)
}

// =============================================================================
// Project / Session / Provider / MCP / Catalog Projection Helpers
// =============================================================================

fn encode_project_cursor(id: &str, frontier: Option<&str>) -> String {
    let payload = json!({
        "i": id,
        "f": frontier,
    });
    let raw = serde_json::to_string(&payload).unwrap_or_default();
    format!("pi1.{}", URL_SAFE_NO_PAD.encode(raw.as_bytes()))
}

fn decode_project_cursor(cursor: &str) -> Result<Value, String> {
    let encoded = cursor
        .strip_prefix("pi1.")
        .ok_or_else(|| "Invalid project cursor format.".to_owned())?;
    let decoded = URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| "Invalid base64 project cursor.".to_owned())?;
    let parsed: Value =
        serde_json::from_slice(&decoded).map_err(|_| "Invalid JSON project cursor.".to_owned())?;
    if !parsed.is_object() {
        return Err("Invalid project cursor payload.".to_owned());
    }
    Ok(parsed)
}

fn normalize_project_summary(raw: &Value) -> Result<Value, String> {
    let obj = raw
        .as_object()
        .ok_or_else(|| "Invalid persisted project record.".to_owned())?;
    let id = req_nonempty_str(obj, "id", 512)?;
    let name = req_nonempty_str(obj, "name", 512)?;
    let location = obj
        .get("location")
        .cloned()
        .ok_or_else(|| "Persisted project missing location.".to_owned())?;
    let disabled = obj
        .get("disabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let created_at = obj
        .get("createdAt")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("1970-01-01T00:00:00.000Z");
    Ok(json!({
        "id": id,
        "name": name,
        "location": location,
        "disabled": disabled,
        "createdAt": created_at,
    }))
}

fn derive_location_from_path(input: &str) -> Value {
    let normalized = input.replace('\\', "/");
    if let Some((prefix, rest)) = normalized
        .strip_prefix("//wsl.localhost/")
        .map(|r| ("\\\\wsl.localhost\\", r))
        .or_else(|| {
            normalized
                .strip_prefix("//wsl$/")
                .map(|r| ("\\\\wsl$\\", r))
        })
    {
        let mut parts = rest.splitn(2, '/');
        let distro = parts.next().unwrap_or("Ubuntu");
        let path_tail = parts.next().unwrap_or("");
        let linux_path = format!("/{path_tail}");
        let unc_path = if path_tail.is_empty() {
            format!("{prefix}{distro}")
        } else {
            format!("{prefix}{distro}\\{}", path_tail.replace('/', "\\"))
        };
        return json!({
            "kind": "wsl",
            "distro": distro,
            "linuxPath": linux_path,
            "uncPath": unc_path,
        });
    }
    let kind = if cfg!(target_os = "windows") {
        "windows"
    } else {
        "posix"
    };
    json!({
        "kind": kind,
        "path": input,
    })
}

fn derive_project_name_from_location(location: &Value) -> String {
    let path_str = location
        .get("linuxPath")
        .or_else(|| location.get("path"))
        .and_then(Value::as_str)
        .unwrap_or("project");
    Path::new(path_str)
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("project")
        .to_owned()
}

fn summarize_session_row(raw: &Value) -> Result<Value, String> {
    let obj = raw
        .as_object()
        .ok_or_else(|| "Invalid persisted session record.".to_owned())?;
    let id = req_nonempty_str(obj, "id", 200)?;
    let project_id = obj
        .get("projectId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("unknown");
    let title = obj
        .get("title")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("Untitled thread");
    let agent_kind = obj
        .get("agentKind")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("unknown");
    let presentation_mode = match obj.get("presentationMode").and_then(Value::as_str) {
        Some("terminal") => "terminal",
        _ => "gui",
    };
    let stored_status = obj
        .get("status")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("idle");
    let archived = obj
        .get("archived")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let done = obj.get("done").and_then(Value::as_bool).unwrap_or(false);
    let created_at = obj
        .get("createdAt")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("1970-01-01T00:00:00.000Z");
    let updated_at = obj
        .get("updatedAt")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(created_at);

    Ok(json!({
        "id": id,
        "projectId": project_id,
        "title": title,
        "agentKind": agent_kind,
        "presentationMode": presentation_mode,
        "storedStatus": stored_status,
        "archived": archived,
        "done": done,
        "createdAt": created_at,
        "updatedAt": updated_at,
    }))
}

fn collect_profile_summaries(settings: &Map<String, Value>) -> Vec<Value> {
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

fn admin_provider_summary(status: &Value) -> Value {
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

fn collect_admin_providers_from_status(resp: &Value, wsl_distro: Option<&str>) -> Vec<Value> {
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

fn read_agent_status_cache(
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

fn read_cached_provider_summaries(base_dir: &Path, wsl_distro: Option<&str>) -> Vec<Value> {
    let cache_path = base_dir.join("cache").join("agent-status-cache.json");
    read_agent_status_cache(&cache_path, wsl_distro)
        .map(|(list, _)| list)
        .unwrap_or_default()
}

fn find_custom_acp(settings: &Map<String, Value>, id: &str) -> Result<Value, String> {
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

fn summarize_custom_acp(record: &Value) -> Result<Value, String> {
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

fn native_catalog_result(command: Value, result: &Value, settings: &Map<String, Value>) -> Value {
    let catalogs: Vec<_> = result["catalogs"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|catalog| {
            let entries = catalog["entries"].as_array().cloned().unwrap_or_default();
            let mut public = json!({
                "id":catalog["id"], "name":catalog["name"], "source":catalog["source"],
                "revision":catalog["revision"], "refreshedAt":catalog["refreshedAt"],
                "entryCount":entries.len(),
            });
            if command["action"] == "catalogs-inspect" && command["catalogId"] == catalog["id"] {
                public["entries"] = json!(
                    entries
                        .iter()
                        .map(|entry| json!({
                            "name":entry["name"], "description":entry["description"],
                            "version":entry["version"], "unavailable":entry["unavailable"],
                        }))
                        .collect::<Vec<_>>()
                );
            }
            public
        })
        .collect();
    let installations: Vec<_> = result["installations"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|item| {
            let enabled = settings
                .get("installedPlugins")
                .and_then(|plugins| plugins.get(item["pluginName"].as_str()?))
                .and_then(|state| state.get("enabled"));
            json!({
                "pluginName":item["pluginName"], "catalogId":item["catalogId"],
                "catalogName":item["catalogName"], "entryName":item["entryName"],
                "revision":item["revision"], "digest":item["digest"],
                "installedAt":item["installedAt"], "enabled":enabled,
            })
        })
        .collect();
    let mut output = json!({
        "formatVersion":HOST_ADMIN_CATALOG_FORMAT_VERSION, "scope":"global",
        "command":command, "catalogs":catalogs, "installations":installations,
    });
    if let Some(inspection) = result.get("inspection") {
        let plugin = &inspection["plugin"];
        let platforms = &plugin["poracode"]["platforms"];
        let platform = match std::env::consts::OS {
            "windows" => "win32",
            "macos" => "darwin",
            os => os,
        };
        let servers: Vec<_> = plugin["mcpServers"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|server| {
                let entry = &server["entry"];
                let transport = match entry["type"].as_str() {
                    Some("http") => "streamable-http",
                    Some(value) => value,
                    None => "stdio",
                };
                let keys = |field: &str| {
                    entry[field]
                        .as_object()
                        .map(|map| map.keys().cloned().collect::<Vec<_>>())
                        .unwrap_or_default()
                };
                json!({"name":server["name"], "transport":transport,
                "environmentNames":keys("env"), "headerNames":keys("headers")})
            })
            .collect();
        let skills: Vec<_> = plugin["skills"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|skill| skill["folder"].as_str())
            .collect();
        let diagnostics: Vec<_> = plugin["diagnostics"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|item| matches!(item["severity"].as_str(), Some("error" | "warning")))
            .map(|item| json!({"severity":item["severity"], "code":item["code"]}))
            .collect();
        output["inspection"] = json!({
            "catalogId":output["command"]["catalogId"], "entryName":output["command"]["entryName"],
            "digest":inspection["digest"], "revision":inspection["revision"],
            "name":plugin["name"], "version":plugin["manifest"]["version"],
            "hostSupported":platforms.is_null() || platforms.as_array().is_some_and(|values|
                values.iter().any(|value| value.as_str() == Some(platform))),
            "defaultEnabled":plugin["poracode"]["defaultEnabled"],
            "skills":skills, "mcpServers":servers, "diagnostics":diagnostics,
        });
    }
    output
}

fn catalog_install_state(plugin: &Value) -> Result<Map<String, Value>, String> {
    let mut state = plugin_enable_state(plugin, None, true)?;
    state.insert("enabled".to_owned(), json!(false));
    Ok(state)
}

fn plugin_enable_state(
    plugin: &Value,
    stored: Option<&Value>,
    enabled: bool,
) -> Result<Map<String, Value>, String> {
    let source = plugin["source"].as_str().unwrap_or_default();
    if !matches!(source, "bundled" | "user") {
        return Err("Plugin is outside the global inventory.".to_owned());
    }
    let extension = &plugin["poracode"];
    if !enabled && source == "bundled" && extension["alwaysEnabled"] == true {
        return Err("This bundled plugin is always enabled and cannot be disabled.".to_owned());
    }
    let platform = match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        os => os,
    };
    if enabled
        && !extension["platforms"].is_null()
        && !extension["platforms"].as_array().is_some_and(|platforms| {
            platforms
                .iter()
                .any(|value| value.as_str() == Some(platform))
        })
    {
        return Err("This plugin does not support the selected host OS.".to_owned());
    }
    if let Some(state) = stored {
        return state
            .as_object()
            .cloned()
            .ok_or_else(|| "Invalid saved plugin state.".to_owned());
    }
    Ok(json!({
        "version": plugin["manifest"]["version"].as_str().unwrap_or("0.0.0"),
        "enabled": extension["defaultEnabled"].as_bool().unwrap_or(true),
        "disabledSkillIds": [],
        "disabledMcpServerNames": [],
    })
    .as_object()
    .cloned()
    .unwrap_or_default())
}

fn summarize_plugin_inventory(plugins: &[Value], settings: &Map<String, Value>) -> Vec<Value> {
    let installed_map = settings.get("installedPlugins").and_then(Value::as_object);
    let mut out = Vec::new();
    for p in plugins {
        let Some(name) = p.get("name").and_then(Value::as_str) else {
            continue;
        };
        let extension = &p["poracode"];
        let bundled = p["source"] == "bundled";
        let always = bundled && extension["alwaysEnabled"] == true;
        let built_in = bundled
            && extension["builtInMcpServerIds"]
                .as_array()
                .is_some_and(|ids| !ids.is_empty())
            && p["mcpServers"].as_array().is_none_or(Vec::is_empty);
        let stored = installed_map.and_then(|map| map.get(name));
        let installed = always || built_in || stored.is_some();
        let enabled = always
            || stored
                .and_then(|state| state.get("enabled"))
                .and_then(Value::as_bool)
                .unwrap_or(built_in && extension["defaultEnabled"] == true);
        let platform = match std::env::consts::OS {
            "windows" => "win32",
            "macos" => "darwin",
            os => os,
        };
        let supported = extension["platforms"].is_null()
            || extension["platforms"]
                .as_array()
                .is_some_and(|values| values.iter().any(|value| value.as_str() == Some(platform)));
        let skills = p["skills"].as_array().map_or(0, Vec::len);
        let servers: Vec<_> = p["mcpServers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|server| server["name"].as_str())
            .collect();
        let diagnostics = p["diagnostics"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        out.push(json!({
            "name": name,
            "version": p["manifest"]["version"],
            "source": p["source"],
            "installed": installed,
            "enabled": enabled,
            "hostSupported": supported,
            "skillCount": skills,
            "mcpServerNames": servers,
            "errorCount": diagnostics.iter().filter(|item| item["severity"] == "error").count(),
            "warningCount": diagnostics.iter().filter(|item| item["severity"] == "warning").count(),
        }));
    }
    out
}

fn find_mcp_server(settings: &Map<String, Value>, server_id: &str) -> Result<Value, String> {
    settings
        .get("mcpServers")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter()
                .find(|s| s.get("id").and_then(Value::as_str) == Some(server_id))
                .cloned()
        })
        .ok_or_else(|| {
            "MCP server not found. Run mcp list to inspect saved user servers.".to_owned()
        })
}

fn summarize_mcp_server(server: &Value) -> Result<Value, String> {
    let obj = server
        .as_object()
        .ok_or_else(|| "Corrupted MCP server entry.".to_owned())?;
    let id = req_nonempty_str(obj, "id", 256)?;
    let name = req_nonempty_str(obj, "name", 256)?;
    let enabled = obj.get("enabled").and_then(Value::as_bool).unwrap_or(true);
    let transport = obj
        .get("transport")
        .and_then(|t| t.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("stdio");
    let timeout_ms = obj
        .get("timeoutMs")
        .and_then(Value::as_u64)
        .filter(|t| *t > 0)
        .unwrap_or(30_000);
    let disabled_tool_count = obj
        .get("disabledTools")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    Ok(json!({
        "id": id,
        "name": name,
        "enabled": enabled,
        "transport": transport,
        "timeoutMs": timeout_ms,
        "disabledToolCount": disabled_tool_count,
    }))
}

fn require_oauth_mcp_server(
    settings: &Map<String, Value>,
    server_id: &str,
) -> Result<(Value, Vec<String>), String> {
    let server = find_mcp_server(settings, server_id)?;
    let transport = server
        .get("transport")
        .and_then(Value::as_object)
        .ok_or_else(|| "MCP server missing transport.".to_owned())?;
    let ttype = transport.get("type").and_then(Value::as_str).unwrap_or("");
    if ttype != "http" && ttype != "sse" {
        return Err("Only remote HTTP or SSE MCP servers support OAuth credentials.".to_owned());
    }
    let target_url = transport.get("url").and_then(Value::as_str).unwrap_or("");
    let mut shared = vec![server_id.to_owned()];
    if let Some(servers) = settings.get("mcpServers").and_then(Value::as_array) {
        for other in servers {
            let oid = other.get("id").and_then(Value::as_str).unwrap_or("");
            if oid.is_empty() || oid == server_id {
                continue;
            }
            let ourl = other
                .get("transport")
                .and_then(|t| t.get("url"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if !target_url.is_empty() && ourl == target_url {
                shared.push(oid.to_owned());
            }
        }
    }
    Ok((server, shared))
}

fn has_authorization_header(server: &Value) -> bool {
    server
        .get("transport")
        .and_then(|t| t.get("headers"))
        .and_then(Value::as_object)
        .is_some_and(|headers| {
            headers
                .keys()
                .any(|k| k.eq_ignore_ascii_case("authorization"))
        })
}

// =============================================================================
// Controlled Run Helpers
// =============================================================================

fn req_run_prompt(command: &Map<String, Value>) -> Result<String, String> {
    let prompt = req_nonempty_str(command, "prompt", 16_384)?;
    let trimmed = prompt.trim_start();
    if prompt.trim().is_empty() || trimmed.starts_with('/') {
        return Err(
            "Run requires a plain prompt. Use an interactive client for slash commands.".to_owned(),
        );
    }
    Ok(prompt.to_owned())
}

fn stage_run_files(command: &Map<String, Value>, base_dir: &Path) -> Result<Vec<Value>, String> {
    let files = command
        .get("files")
        .and_then(Value::as_array)
        .ok_or_else(|| "Missing files array.".to_owned())?;
    if files.is_empty() || files.len() > HOST_RUN_MAX_FILES {
        return Err(format!(
            "Controlled runs support 1..={HOST_RUN_MAX_FILES} files."
        ));
    }
    let attach_dir = base_dir.join("attachments");
    fs::create_dir_all(&attach_dir)
        .map_err(|err| format!("Failed to prepare CLI attachment storage: {err}"))?;

    let mut staged = Vec::with_capacity(files.len());
    for file_val in files {
        let raw_path = file_val
            .as_str()
            .ok_or_else(|| "File path must be a string.".to_owned())?;
        if raw_path.is_empty() || raw_path.len() > 32_768 || raw_path.contains('\0') {
            return Err("Invalid file path.".to_owned());
        }
        let path = Path::new(raw_path);
        let meta =
            fs::metadata(path).map_err(|_| format!("Attachment file not found: {raw_path}"))?;
        if !meta.is_file() {
            return Err(format!("Attachment path is not a regular file: {raw_path}"));
        }
        if meta.len() > HOST_RUN_MAX_FILE_BYTES {
            return Err(format!("Attachment exceeds 20 MiB limit: {raw_path}"));
        }
        let bytes = fs::read(path)
            .map_err(|err| format!("Failed to read attachment '{raw_path}': {err}"))?;
        let mut hasher = Sha256::new();
        hasher.update(&bytes);
        let digest = hex_encode(&hasher.finalize());
        let id = format!("att-{digest}");
        let dest = attach_dir.join(&id);
        if !dest.exists() {
            fs::write(&dest, &bytes)
                .map_err(|err| format!("Failed to stage attachment '{raw_path}': {err}"))?;
        }
        let filename = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("attachment");
        staged.push(json!({
            "id": id,
            "name": filename,
            "size": bytes.len(),
            "sha256": digest,
        }));
    }
    Ok(staged)
}

fn extract_run_id_from_prepare_result(action: &str, result: &Value) -> Result<String, String> {
    if action == "run-directory-prepare" || action == "run-directory-files-prepare" {
        result
            .get("run")
            .and_then(|r| r.get("runId"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .ok_or_else(|| "Directory run result missing runId.".to_owned())
    } else {
        result
            .get("runId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .ok_or_else(|| "Run result missing runId.".to_owned())
    }
}

fn default_run_policies(agent_kind: &str) -> (Vec<Value>, Vec<Value>) {
    let _ = agent_kind;
    let approval = vec![
        json!({ "id": "on-request", "label": "Ask before edits and commands" }),
        json!({ "id": "never", "label": "Full auto" }),
    ];
    let sandbox = vec![
        json!({ "id": "workspace-write", "label": "Workspace write" }),
        json!({ "id": "read-only", "label": "Read-only" }),
    ];
    (approval, sandbox)
}

fn push_run_event(run: &mut HostRunState, event: Value) {
    let event_bytes = serde_json::to_string(&event).map(|s| s.len()).unwrap_or(64);
    if run.buffer_bytes.saturating_add(event_bytes) > HOST_RUN_BUFFER_BYTES
        && !run.events.is_empty()
    {
        return;
    }
    run.buffer_bytes = run.buffer_bytes.saturating_add(event_bytes);
    run.events.push(event);
}

fn apply_supervisor_event_to_run(run: &mut HostRunState, event: &Value) -> bool {
    let event_type = event.get("type").and_then(Value::as_str).unwrap_or("");
    match event_type {
        "item-text-delta" | "item.text.delta" => {
            let item_id = event
                .get("itemId")
                .and_then(Value::as_str)
                .unwrap_or("item");
            let text = event.get("delta").and_then(Value::as_str).unwrap_or("");
            let clipped: String = text.chars().take(4_096).collect();
            let replace = event
                .get("replace")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            push_run_event(
                run,
                json!({
                    "type": "text.delta",
                    "itemId": item_id,
                    "text": clipped,
                    "replace": replace,
                }),
            );
            false
        }
        "tool-started" | "tool-updated" | "tool-completed" if run.tool_events => {
            let mapped_type = match event_type {
                "tool-started" => "tool.started",
                "tool-updated" => "tool.updated",
                _ => "tool.completed",
            };
            let item_id = event
                .get("itemId")
                .and_then(Value::as_str)
                .unwrap_or("tool");
            let item_type = event
                .get("itemType")
                .and_then(Value::as_str)
                .unwrap_or("toolCall");
            let tool_name = event
                .get("toolName")
                .and_then(Value::as_str)
                .unwrap_or("tool");
            let input_summary: String = event
                .get("inputSummary")
                .and_then(Value::as_str)
                .unwrap_or("")
                .chars()
                .take(HOST_RUN_TOOL_SUMMARY_BYTES)
                .collect();
            let mut obj = Map::new();
            obj.insert("type".to_owned(), json!(mapped_type));
            obj.insert("itemId".to_owned(), json!(item_id));
            obj.insert("itemType".to_owned(), json!(item_type));
            obj.insert("toolName".to_owned(), json!(tool_name));
            obj.insert("inputSummary".to_owned(), json!(input_summary));
            if let Some(out) = event.get("outputSummary").and_then(Value::as_str) {
                let clipped: String = out.chars().take(HOST_RUN_TOOL_SUMMARY_BYTES).collect();
                obj.insert("outputSummary".to_owned(), json!(clipped));
            }
            push_run_event(run, Value::Object(obj));
            false
        }
        "server-request-opened" if run.interactive => {
            let req_type = event
                .get("requestType")
                .and_then(Value::as_str)
                .unwrap_or("approval");
            let summary: String = event
                .get("summary")
                .and_then(Value::as_str)
                .unwrap_or("Interactive request")
                .chars()
                .take(2_000)
                .collect();
            let token = Uuid::new_v4().to_string();
            let req_id = event
                .get("requestId")
                .cloned()
                .unwrap_or_else(|| json!("0"));
            let incarnation = event
                .get("incarnation")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let payload = event
                .get("payload")
                .cloned()
                .unwrap_or_else(|| json!({ "summary": summary }));
            run.pending_request = Some(PendingRunRequest {
                request_token: token,
                request_type: req_type.to_owned(),
                payload,
                server_request_id: req_id,
                incarnation,
            });
            push_run_event(
                run,
                json!({
                    "type": "request.required",
                    "requestType": req_type,
                    "summary": summary,
                }),
            );
            false
        }
        "turn-completed" | "run.finished" => {
            let state = event
                .get("state")
                .and_then(Value::as_str)
                .unwrap_or("completed");
            run.finished = true;
            run.terminal_state = Some(state.to_owned());
            run.history_committed = event
                .get("historyCommitted")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            run.retirement_confirmed = event
                .get("retirementConfirmed")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            run.error = event
                .get("error")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let mut finished_ev = json!({
                "type": "run.finished",
                "state": state,
                "historyCommitted": run.history_committed,
                "retirementConfirmed": run.retirement_confirmed,
            });
            if let Some(err) = &run.error
                && let Some(map) = finished_ev.as_object_mut()
            {
                map.insert("error".to_owned(), json!(err));
            }
            push_run_event(run, finished_ev);
            true
        }
        _ => false,
    }
}

// =============================================================================
// Unit Tests
// =============================================================================

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;
    use crate::auth::AuthStore;
    use tempfile::TempDir;

    #[test]
    fn plugin_enable_requires_global_inventory_and_preserves_saved_policy() {
        let plugin = json!({
            "source": "user", "manifest": {"version": "1.2.3"},
            "poracode": {"defaultEnabled": false, "alwaysEnabled": true}
        });
        let initial = plugin_enable_state(&plugin, None, true).expect("user plugin");
        assert_eq!(initial["version"], "1.2.3");
        assert_eq!(initial["enabled"], false);
        let saved = json!({"version":"1.0", "disabledMcpServerNames":["server"]});
        assert_eq!(
            plugin_enable_state(&plugin, Some(&saved), true).expect("saved state")["disabledMcpServerNames"],
            json!(["server"])
        );
        let bundled = json!({"source":"bundled", "poracode":{"alwaysEnabled":true}});
        assert!(plugin_enable_state(&bundled, None, false).is_err());
        assert!(plugin_enable_state(&json!({"source":"project"}), None, true).is_err());
        assert!(
            plugin_enable_state(
                &json!({"source":"user", "poracode":{"platforms":[]}}),
                None,
                true
            )
            .is_err()
        );
        let declared_enabled = json!({
            "source":"user", "manifest":{"version":"1.0"}, "poracode":{"defaultEnabled":true}
        });
        assert_eq!(
            catalog_install_state(&declared_enabled).expect("install")["enabled"],
            false
        );
    }

    #[test]
    fn catalog_inspection_returns_native_digest_without_mcp_secrets() {
        let command =
            json!({"action":"package-inspect", "catalogId":"catalog", "entryName":"demo"});
        let result = json!({
            "catalogs":[], "installations":[],
            "inspection": {
                "digest":"native-file-digest", "revision":"rev",
                "plugin":{
                    "name":"demo", "manifest":{"version":"1.0"},
                    "poracode":{"defaultEnabled":false},
                    "skills":[{"folder":"skill"}],
                    "mcpServers":[{"name":"server", "entry":{
                        "type":"stdio", "command":"tool", "env":{"API_KEY":"secret"}
                    }}],
                    "diagnostics":[{"severity":"warning", "code":"notice", "message":"private"}]
                }
            }
        });
        let output = native_catalog_result(command, &result, &Map::new());
        assert_eq!(output["inspection"]["digest"], "native-file-digest");
        assert_eq!(output["inspection"]["defaultEnabled"], false);
        assert_eq!(
            output["inspection"]["mcpServers"][0]["environmentNames"],
            json!(["API_KEY"])
        );
        assert!(!output.to_string().contains("secret"));
        assert!(!output.to_string().contains("private"));
    }

    #[test]
    fn catalog_list_only_includes_entries_for_requested_catalog() {
        let result = json!({
            "catalogs":[{"id":"catalog", "name":"Catalog", "source":{"type":"local","path":"/tmp"},
                "revision":"r", "refreshedAt":1,
                "entries":[{"name":"demo","description":"Demo","version":null,"unavailable":[]}]
            }],
            "installations":[{"pluginName":"demo","catalogId":"catalog","catalogName":"Catalog",
                "entryName":"demo","revision":"r","digest":"digest","installedAt":1,"private":"secret"}]
        });
        let list = native_catalog_result(json!({"action":"catalogs-list"}), &result, &Map::new());
        assert!(list["catalogs"][0].get("entries").is_none());
        assert!(list["installations"][0]["enabled"].is_null());
        assert!(!list.to_string().contains("secret"));
        let inspect = native_catalog_result(
            json!({"action":"catalogs-inspect","catalogId":"catalog"}),
            &result,
            &Map::new(),
        );
        assert_eq!(inspect["catalogs"][0]["entries"][0]["name"], "demo");
    }

    #[test]
    fn package_remove_does_not_trust_legacy_settings_without_catalog_owner() {
        let fix = make_fixture();
        let snapshot = fix
            .service
            .require_settings()
            .expect("settings")
            .read_full()
            .expect("snapshot");
        let mut patch = Map::new();
        patch.insert(
            "pluginInstallations".to_owned(),
            json!([{"pluginName":"demo"}]),
        );
        patch.insert(
            "installedPlugins".to_owned(),
            json!({"demo":{"enabled":true}}),
        );
        fix.service
            .patch_settings(patch, snapshot.sequence)
            .expect("seed");
        let response = fix.service.execute_request(
            &json!({"adminVersion": 12, "command":{"action":"package-remove", "pluginName":"demo"}}),
            &ok_guard,
        ).expect("request");
        assert_eq!(response["outcome"]["ok"], false);
        assert_eq!(
            fix.service.read_settings_map().expect("settings")["installedPlugins"]["demo"]["enabled"],
            true
        );
    }

    #[test]
    fn plugin_inventory_uses_discovery_and_current_install_policy() {
        let plugins = vec![
            json!({"name":"user", "source":"user", "manifest":{"version":"1"},
                "poracode":{}, "skills":[{}], "mcpServers":[{"name":"server"}], "diagnostics":[]}),
            json!({"name":"bundled", "source":"bundled", "manifest":{},
                "poracode":{"alwaysEnabled":true}, "skills":[], "mcpServers":[], "diagnostics":[]}),
        ];
        let settings = json!({"installedPlugins":{"bundled":{"enabled":false}},
            "pluginInstallations":[{"pluginName":"user","enabled":true}]})
        .as_object()
        .expect("settings")
        .clone();
        let inventory = summarize_plugin_inventory(&plugins, &settings);
        assert_eq!(inventory[0]["installed"], false);
        assert_eq!(inventory[0]["enabled"], false);
        assert_eq!(inventory[0]["skillCount"], 1);
        assert_eq!(inventory[0]["mcpServerNames"], json!(["server"]));
        assert_eq!(inventory[1]["enabled"], true);
    }

    #[test]
    fn mcp_http_configuration_validates_url_and_headers_before_sealing() {
        let fix = make_fixture();
        let server = |transport: Value| {
            json!({"id":"test", "name":"Test", "transport":transport})
                .as_object()
                .expect("server")
                .clone()
        };
        for transport_type in ["http", "sse"] {
            let valid = server(
                json!({"type":transport_type, "url":"http://127.0.0.1:1234/mcp", "headers":{}}),
            );
            assert!(fix.service.validate_and_seal_mcp_server(&valid).is_ok());
            for url in [
                "file:///tmp/mcp",
                "https://user:pass@example.com/mcp",
                "https://example.com/mcp#fragment",
            ] {
                let invalid = server(json!({"type":transport_type, "url":url}));
                assert!(fix.service.validate_and_seal_mcp_server(&invalid).is_err());
            }
            for headers in [
                json!({"Authorization":"one", "authorization":"two"}),
                json!({"Bad Header":"value"}),
                json!({"X-Test":"value\r\nInjected: yes"}),
                json!({"X-Test":7}),
                json!([]),
            ] {
                let invalid = server(
                    json!({"type":transport_type, "url":"https://example.com/mcp", "headers":headers}),
                );
                assert!(fix.service.validate_and_seal_mcp_server(&invalid).is_err());
            }
        }
    }

    #[test]
    fn run_watch_drop_unsubscribes_and_joins() {
        let events = Arc::new(EventBus::new());
        let (subscription, receiver) = events.subscribe();
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = Arc::new(AtomicBool::new(false));
        let worker_stopped = Arc::clone(&stopped);
        let worker = thread::spawn(move || {
            let _ = receiver.recv();
            worker_stopped.store(true, Ordering::Release);
        });
        let watch = RunWatch {
            events: Arc::clone(&events),
            subscription,
            stop: Arc::clone(&stop),
            worker: Some(worker),
        };
        assert_eq!(events.subscriber_count(), 1);
        drop(watch);
        assert_eq!(events.subscriber_count(), 0);
        assert!(stop.load(Ordering::Acquire));
        assert!(stopped.load(Ordering::Acquire));
    }

    #[test]
    fn stopping_a_session_requires_confirmed_retirement() {
        use crate::supervisor_bridge::SupervisorBridgeAddress;
        use poracode_framing::{FrameLimit, encode_json_frame};
        use std::io::{Read, Write};

        fn read_frame(stream: &mut std::net::TcpStream) -> Value {
            let mut header = [0; 5];
            stream.read_exact(&mut header).expect("frame header");
            let size = u32::from_be_bytes([header[0], header[1], header[2], header[3]]);
            let mut payload = vec![0; size as usize];
            stream.read_exact(&mut payload).expect("frame payload");
            serde_json::from_slice(&payload).expect("frame JSON")
        }
        fn write_frame(stream: &mut std::net::TcpStream, value: &Value) {
            let frame = encode_json_frame(FrameLimit::new(1_000_000), value.to_string().as_bytes())
                .expect("encode frame");
            stream.write_all(&frame).expect("write frame");
        }

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind supervisor");
        let address = listener.local_addr().expect("supervisor address");
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept supervisor");
            stream
                .set_read_timeout(Some(std::time::Duration::from_secs(5)))
                .expect("read timeout");
            let _hello = read_frame(&mut stream);
            write_frame(
                &mut stream,
                &json!({"kind": "hello", "protocolVersion": 1, "role": "supervisor"}),
            );
            for confirmed in [false, false, true] {
                let request = read_frame(&mut stream);
                assert_eq!(request["type"], "closeThreadConfirmed");
                write_frame(
                    &mut stream,
                    &json!({"replyTo": request["id"], "ok": true, "data": {"confirmed": confirmed}}),
                );
            }
        });
        let mut fix = make_fixture();
        fix.service.supervisor_bridge = Some(Arc::new(
            SupervisorBridgeClient::connect(SupervisorBridgeAddress::Tcp(address), "test")
                .expect("connect supervisor"),
        ));
        let events = EventBus::new();
        fix.db
            .upsert_project(
                &json!({"id":"p","name":"P","location":{"kind":"posix","path":"/p"},
                    "createdAt":"2026-01-01T00:00:00.000Z"}),
                0,
                &events,
            )
            .expect("project");
        fix.db
            .upsert_thread(
                &json!({"id":"t","projectId":"p","title":"T","agentKind":"sample","config":{},
                    "status":"working","attention":"none","canResumeWithConfig":false,
                    "archived":false,"done":false,"starred":false,"presentationMode":"gui",
                    "createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z"}),
                0,
                &events,
            )
            .expect("thread");
        let stop = json!({"action": "sessions-stop", "threadId": "t"});
        let archive =
            json!({"action": "sessions-update", "threadId": "t", "change": {"kind": "archive"}});
        assert!(exec_err(&fix.service, 8, stop.clone()).contains("not confirmed"));
        assert!(exec_err(&fix.service, 18, archive).contains("Metadata was not changed"));
        let thread = fix
            .db
            .execute_op("read_thread", &json!({"id": "t"}))
            .expect("read thread");
        assert_ne!(thread["archived"], json!(true));
        assert_eq!(exec_ok(&fix.service, 8, stop)["retired"], json!(true));
        server.join().expect("supervisor");
    }

    struct TestFixture {
        _dir: TempDir,
        service: HostAdminService,
        auth: Arc<AuthStore>,
        db: Arc<EmbeddedDb>,
    }

    fn ok_guard() -> Result<(), String> {
        Ok(())
    }

    fn make_fixture() -> TestFixture {
        let dir = TempDir::new().expect("tempdir");
        let base_dir = dir.path().to_path_buf();
        let db_path = base_dir.join("state.sqlite");
        let db = Arc::new(EmbeddedDb::open(&db_path).expect("db"));
        let settings = Arc::new(SettingsAuthority::open(&base_dir).expect("settings"));
        let auth = Arc::new(AuthStore::open(&base_dir.join("remote-access-auth.json")));
        let events = Arc::new(EventBus::new());
        let service = HostAdminService::new(
            HostAdminConfig {
                base_dir,
                database_path: db_path,
                profile_namespace: "test-profile".to_owned(),
                http_base_url: Some("http://127.0.0.1:43123".to_owned()),
            },
            Arc::clone(&db),
            Some(settings),
            Some(Arc::clone(&auth)),
            events,
            None,
        );
        TestFixture {
            _dir: dir,
            service,
            auth,
            db,
        }
    }

    fn exec_ok(svc: &HostAdminService, version: u64, command: Value) -> Value {
        let resp = svc
            .execute_request(
                &json!({ "adminVersion": version, "command": command }),
                &ok_guard,
            )
            .expect("valid request envelope");
        assert_eq!(resp["adminVersion"], json!(version));
        assert_eq!(
            resp["outcome"]["ok"],
            json!(true),
            "unexpected error: {resp}"
        );
        resp["outcome"]["data"].clone()
    }

    fn exec_err(svc: &HostAdminService, version: u64, command: Value) -> String {
        let resp = svc
            .execute_request(
                &json!({ "adminVersion": version, "command": command }),
                &ok_guard,
            )
            .expect("valid request envelope");
        assert_eq!(resp["outcome"]["ok"], json!(false));
        resp["outcome"]["error"]
            .as_str()
            .expect("error string")
            .to_owned()
    }

    #[test]
    fn enforces_version_gate_and_readonly_classification() {
        let fix = make_fixture();
        assert!(
            fix.service
                .execute_request(
                    &json!({ "adminVersion": 1, "command": { "action": "pairings-create" } }),
                    &ok_guard
                )
                .is_err()
        );
        assert!(
            fix.service
                .execute_request(
                    &json!({ "adminVersion": 25, "command": { "action": "clients-list" } }),
                    &ok_guard
                )
                .is_err()
        );
        assert!(HostAdminService::is_readonly_request(&json!({
            "adminVersion": 1,
            "command": { "action": "clients-list" }
        })));
        assert!(HostAdminService::is_readonly_request(&json!({
            "adminVersion": 16,
            "command": { "action": "custom-providers", "command": { "version": 1, "action": "list" } }
        })));
        assert!(!HostAdminService::is_readonly_request(&json!({
            "adminVersion": 16,
            "command": { "action": "custom-providers", "command": { "version": 1, "action": "add" } }
        })));
    }

    #[test]
    fn clients_and_pairings_crud_roundtrip() {
        let fix = make_fixture();
        let created = exec_ok(
            &fix.service,
            2,
            json!({ "action": "pairings-create", "preset": "viewer", "label": "cli-test" }),
        );
        let pairing_id = created["id"].as_str().expect("id").to_owned();
        let pairing_url = created["pairingUrl"].as_str().expect("url").to_owned();
        assert!(pairing_url.starts_with("http://127.0.0.1:43123/#token="));

        let listed = exec_ok(&fix.service, 1, json!({ "action": "pairings-list" }));
        assert_eq!(listed["pairings"].as_array().expect("arr").len(), 1);

        let revoked = exec_ok(
            &fix.service,
            1,
            json!({ "action": "pairings-revoke", "pairingId": pairing_id }),
        );
        assert_eq!(revoked["revoked"], json!(pairing_id));
        let after = exec_ok(&fix.service, 1, json!({ "action": "pairings-list" }));
        assert_eq!(after["pairings"].as_array().expect("arr").len(), 0);

        // Mint and exchange a pairing to create a live client session, then list & revoke it.
        let (cred, _, _) = fix.auth.mint_pairing().expect("mint");
        let exchanged = fix
            .auth
            .exchange_pairing(&cred, None, Some(json!({ "device": "cli" })))
            .expect("exchange");
        let session_id = exchanged["sessionId"].as_str().expect("sid").to_owned();
        let clients = exec_ok(&fix.service, 1, json!({ "action": "clients-list" }));
        assert_eq!(clients["clients"].as_array().expect("clients").len(), 1);
        let connection =
            crate::ws::WsRevocation::register(fix.auth.connections(), session_id.to_string());
        let c_revoked = exec_ok(
            &fix.service,
            1,
            json!({ "action": "clients-revoke", "sessionId": session_id }),
        );
        assert_eq!(c_revoked["revoked"], json!(session_id));
        assert!(connection.is_revoked(), "the open WebSocket must be closed");
    }

    #[test]
    fn projects_and_sessions_and_export_lifecycle() {
        let fix = make_fixture();
        let proj_dir = TempDir::new().expect("project dir");
        let added = exec_ok(
            &fix.service,
            14,
            json!({
                "action": "projects-add",
                "path": proj_dir.path().to_str().expect("utf8"),
                "name": "Demo Project"
            }),
        );
        assert_eq!(added["created"], json!(true));
        let project_id = added["project"]["id"].as_str().expect("pid").to_owned();

        let listed = exec_ok(
            &fix.service,
            14,
            json!({ "action": "projects-list", "limit": 10 }),
        );
        assert_eq!(listed["projects"].as_array().expect("p").len(), 1);
        let inspected = exec_ok(
            &fix.service,
            14,
            json!({ "action": "projects-inspect", "projectId": project_id }),
        );
        assert_eq!(inspected["project"]["name"], json!("Demo Project"));

        // Seed a thread in EmbeddedDb for sessions-* and sessions-export-*.
        let thread_id = Uuid::new_v4().to_string();
        let events = EventBus::new();
        fix.db
            .upsert_thread(
                &json!({
                    "id": thread_id,
                    "projectId": project_id,
                    "title": "Initial Title",
                    "agentKind": "codex",
                    "presentationMode": "gui",
                    "status": "idle",
                    "archived": false,
                    "done": false,
                    "createdAt": "2026-01-01T00:00:00.000Z",
                    "updatedAt": "2026-01-01T00:00:00.000Z",
                }),
                0,
                &events,
            )
            .expect("upsert thread");

        let s_list = exec_ok(
            &fix.service,
            8,
            json!({ "action": "sessions-list", "limit": 10 }),
        );
        assert_eq!(s_list["sessions"].as_array().expect("s").len(), 1);

        let s_insp = exec_ok(
            &fix.service,
            8,
            json!({ "action": "sessions-inspect", "threadId": thread_id }),
        );
        assert_eq!(s_insp["session"]["title"], json!("Initial Title"));

        let s_upd = exec_ok(
            &fix.service,
            18,
            json!({
                "action": "sessions-update",
                "threadId": thread_id,
                "change": { "kind": "rename", "title": "Renamed Title" }
            }),
        );
        assert_eq!(s_upd["session"]["title"], json!("Renamed Title"));

        let refused = exec_err(
            &fix.service,
            8,
            json!({ "action": "sessions-stop", "threadId": thread_id }),
        );
        assert!(
            refused.contains("Supervisor runtime is unavailable"),
            "{refused}"
        );

        // Streaming export roundtrip
        let exp = exec_ok(
            &fix.service,
            13,
            json!({ "action": "sessions-export-start", "threadId": thread_id }),
        );
        let export_id = exp["exportId"].as_str().expect("eid").to_owned();
        let mut offset = 0u64;
        let mut raw_bytes = Vec::new();
        let final_sha = loop {
            let chunk = exec_ok(
                &fix.service,
                13,
                json!({
                    "action": "sessions-export-read",
                    "threadId": thread_id,
                    "exportId": export_id,
                    "offset": offset,
                }),
            );
            if chunk["finished"] == json!(true) {
                break chunk["sha256"].as_str().expect("sha").to_owned();
            }
            let decoded = STANDARD
                .decode(chunk["data"].as_str().expect("b64"))
                .expect("valid b64");
            raw_bytes.extend_from_slice(&decoded);
            offset = chunk["nextOffset"].as_u64().expect("nextOffset");
        };
        assert_eq!(final_sha.len(), 64);
        assert!(!raw_bytes.is_empty());
    }

    #[test]
    fn providers_profiles_custom_acp_and_mcp_and_catalogs() {
        let fix = make_fixture();
        // Profile drivers & check-add & add & prepare & configure-checked & unset & remove
        let drivers = exec_ok(&fix.service, 5, json!({ "action": "providers-drivers" }));
        assert_eq!(drivers["drivers"].as_array().expect("d").len(), 3);

        let check = exec_ok(
            &fix.service,
            5,
            json!({
                "action": "providers-check-add",
                "profile": { "id": "work-devin", "driver": "devin", "displayName": "Work Devin" },
                "environmentNames": ["DEVIN_API_KEY"],
            }),
        );
        assert_eq!(check["checked"], json!(true));

        let _ = exec_ok(
            &fix.service,
            1,
            json!({
                "action": "providers-add",
                "profile": {
                    "id": "work-devin",
                    "driver": "devin",
                    "displayName": "Work Devin",
                    "environment": { "DEVIN_API_KEY": { "value": "secret-123", "sensitive": true } }
                }
            }),
        );
        let prep = exec_ok(
            &fix.service,
            3,
            json!({ "action": "providers-prepare-configuration", "instanceId": "work-devin" }),
        );
        let rev = prep["profileRevision"].as_str().expect("rev").to_owned();
        let _ = exec_ok(
            &fix.service,
            3,
            json!({
                "action": "providers-configure-checked",
                "instanceId": "work-devin",
                "expectedProfileRevision": rev,
                "displayName": "Updated Devin",
            }),
        );
        let err = exec_err(
            &fix.service,
            3,
            json!({
                "action": "providers-configure-checked",
                "instanceId": "work-devin",
                "expectedProfileRevision": rev,
                "displayName": "Stale Retry",
            }),
        );
        assert!(err.contains("changed"));

        let unset = exec_ok(
            &fix.service,
            2,
            json!({
                "action": "providers-unset-environment",
                "instanceId": "work-devin",
                "names": ["DEVIN_API_KEY"],
            }),
        );
        assert_eq!(unset["unset"], json!(["DEVIN_API_KEY"]));

        // Inventory projection
        let inv = exec_ok(
            &fix.service,
            17,
            json!({ "action": "providers-inventory", "refresh": false }),
        );
        assert_eq!(inv["scope"], json!("provider-inventory"));
        assert_eq!(inv["profiles"].as_array().expect("p").len(), 1);

        let _ = exec_ok(
            &fix.service,
            2,
            json!({ "action": "providers-remove", "instanceId": "work-devin" }),
        );

        // Custom ACP lifecycle
        let _ = exec_ok(
            &fix.service,
            16,
            json!({
                "action": "custom-providers",
                "command": {
                    "version": 1,
                    "action": "add",
                    "id": "my-acp",
                    "displayName": "My ACP",
                    "definition": { "binary": "/usr/local/bin/my-acp", "cwd": "project", "authMode": "none" },
                    "environment": { "TOKEN": "abc" }
                }
            }),
        );
        let c_insp = exec_ok(
            &fix.service,
            16,
            json!({
                "action": "custom-providers",
                "command": { "version": 1, "action": "inspect", "id": "my-acp" }
            }),
        );
        let c_rev = c_insp["revision"].as_str().expect("crev").to_owned();
        let _ = exec_ok(
            &fix.service,
            16,
            json!({
                "action": "custom-providers",
                "command": { "version": 1, "action": "remove", "id": "my-acp", "expectedRevision": c_rev }
            }),
        );

        // MCP CRUD
        let chk = exec_ok(
            &fix.service,
            9,
            json!({ "action": "mcp-check-add", "serverId": "srv-1", "name": "Demo MCP" }),
        );
        assert_eq!(chk["checked"], json!(true));
        let _ = exec_ok(
            &fix.service,
            7,
            json!({
                "action": "mcp-add",
                "server": {
                    "id": "srv-1",
                    "name": "Demo MCP",
                    "enabled": true,
                    "timeoutMs": 5000,
                    "disabledTools": [],
                    "transport": { "type": "stdio", "command": "npx", "args": [], "env": { "SECRET": "val" } }
                }
            }),
        );
        let m_prep = exec_ok(
            &fix.service,
            7,
            json!({ "action": "mcp-prepare-configuration", "serverId": "srv-1" }),
        );
        let m_rev = m_prep["serverRevision"].as_str().expect("mrev").to_owned();
        let _ = exec_ok(
            &fix.service,
            7,
            json!({
                "action": "mcp-configure-checked",
                "expectedServerRevision": m_rev,
                "server": {
                    "id": "srv-1",
                    "name": "Demo MCP v2",
                    "enabled": true,
                    "timeoutMs": 6000,
                    "disabledTools": [],
                    "transport": { "type": "http", "url": "https://mcp.example.com", "headers": {} }
                }
            }),
        );
        let _ = exec_ok(
            &fix.service,
            6,
            json!({ "action": "mcp-set-enabled", "serverId": "srv-1", "enabled": false }),
        );
        let _ = exec_ok(
            &fix.service,
            6,
            json!({ "action": "mcp-remove", "serverId": "srv-1" }),
        );

        // Catalogs & plugins
        let error = exec_err(
            &fix.service,
            12,
            json!({
                "action": "catalogs-add",
                "source": { "type": "git", "url": "https://example.com/plugins" }
            }),
        );
        assert!(error.contains("Supervisor runtime is unavailable"));
    }

    #[test]
    fn catalog_source_validation_and_controlled_runs_flow() {
        let fix = make_fixture();
        let err = exec_err(
            &fix.service,
            12,
            json!({
                "action": "catalogs-add",
                "source": { "type": "http", "url": "http://insecure.example.com" }
            }),
        );
        assert!(err.contains("HTTPS"));

        let err = exec_err(
            &fix.service,
            12,
            json!({
                "action": "catalogs-add",
                "source": { "type": "local", "path": "/tmp/cat" }
            }),
        );
        assert!(err.contains("Supervisor runtime is unavailable"));

        // Controlled runs options + directory prepare + interactive + tool events + cancel
        let proj_dir = TempDir::new().expect("run dir");
        let dir_opts = exec_ok(
            &fix.service,
            20,
            json!({
                "action": "run-directory-options",
                "directory": proj_dir.path().to_str().expect("utf8"),
                "agentKind": "codex"
            }),
        );
        assert_eq!(dir_opts["created"], json!(true));
        let project_id = dir_opts["project"]["id"].as_str().expect("pid").to_owned();

        let tool_prep = exec_ok(
            &fix.service,
            24,
            json!({
                "action": "run-tool-events-prepare",
                "command": {
                    "action": "run-interactive-prepare",
                    "command": {
                        "action": "run-prepare",
                        "projectId": project_id,
                        "agentKind": "codex",
                        "model": "gpt-5",
                        "prompt": "Explain tests"
                    }
                }
            }),
        );
        assert_eq!(tool_prep["formatVersion"], json!(2));
        let run_id = tool_prep["runId"].as_str().expect("rid").to_owned();

        let read1 = exec_ok(
            &fix.service,
            15,
            json!({ "action": "run-read", "runId": run_id, "cursor": 0 }),
        );
        assert_eq!(read1["finished"], json!(false));

        let cancelled = exec_ok(
            &fix.service,
            15,
            json!({ "action": "run-cancel", "runId": run_id }),
        );
        assert_eq!(cancelled["retired"], json!(true));

        let read2 = exec_ok(
            &fix.service,
            15,
            json!({ "action": "run-read", "runId": run_id, "cursor": 0 }),
        );
        assert_eq!(read2["finished"], json!(true));
    }

    #[test]
    fn mcp_oauth_and_plugin_account_dispatch_matches_native_supervisor_methods() {
        let dir = TempDir::new().expect("tempdir");
        let base_dir = dir.path().to_path_buf();
        let db_path = base_dir.join("state.sqlite");
        let db = Arc::new(EmbeddedDb::open(&db_path).expect("db"));
        let settings = Arc::new(SettingsAuthority::open(&base_dir).expect("settings"));
        let auth = Arc::new(AuthStore::open(&base_dir.join("remote-access-auth.json")));
        let events = Arc::new(EventBus::new());
        let scrollback = Arc::new(crate::scrollback::TerminalScrollbackPersistence::new(
            Arc::clone(&db),
            crate::scrollback::TerminalScrollbackOptions::default(),
        ));
        let sessions = Arc::new(poracode_supervisor::SupervisorSessionRegistry::new());
        let native = Arc::new(crate::native_supervisor::NativeSupervisor::new_direct(
            base_dir.clone(),
            Arc::clone(&db),
            Arc::clone(&events),
            scrollback,
            sessions,
        ));
        let service = HostAdminService::new(
            HostAdminConfig {
                base_dir,
                database_path: db_path,
                profile_namespace: "test-profile".to_owned(),
                http_base_url: Some("http://127.0.0.1:43123".to_owned()),
            },
            Arc::clone(&db),
            Some(Arc::clone(&settings)),
            Some(auth),
            events,
            None,
        )
        .with_native_supervisor(native);

        // Seed an OAuth-capable HTTP MCP server in settings.
        let snap = settings.read_full().expect("settings");
        let mut patch = Map::new();
        patch.insert(
            "mcpServers".to_owned(),
            json!([{
                "id": "srv1",
                "name": "Test OAuth",
                "transport": {
                    "type": "http",
                    "url": "https://mcp.example.com/mcp",
                    "auth": { "type": "oauth" }
                }
            }]),
        );
        settings
            .patch(
                patch,
                Some(snap.sequence),
                crate::settings_authority::SettingsWriteOptions::user_ui(),
            )
            .expect("patch mcp");

        // getMcpOauthStatus + clearMcpServerOauth dispatch through NativeSupervisor without unknown-method error.
        let status = exec_ok(
            &service,
            10,
            json!({ "action": "mcp-auth-status", "serverId": "srv1" }),
        );
        assert_eq!(status["usableCredentials"], json!(false));
        let rev = status["serverRevision"].as_str().expect("rev").to_owned();
        let logout = exec_ok(
            &service,
            10,
            json!({
                "action": "mcp-auth-logout",
                "serverId": "srv1",
                "expectedServerRevision": rev
            }),
        );
        assert_eq!(logout["loggedOut"], json!(true));

        // A thread without a live session is already retired.
        assert_eq!(
            service.retire_thread_runtime("nonexistent-thread"),
            Ok(true)
        );
    }
}
