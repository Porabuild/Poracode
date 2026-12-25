//! Host administration command executor (`hostAdminProtocol.ts` / `hostAdministration.ts`).
//!
//! Backs the `/control` `"admin"` operation for `adminVersion` 1..=25 across:
//! - remote client sessions & pairing grants (`clients-*`, `pairings-*`)
//! - persisted projects & sessions (`projects-*`, `sessions-*`, `sessions-export-*`)
//! - provider discovery, profiles, and custom ACP agents (`providers-*`, `custom-providers`)
//! - authentication, plugin accounts, and MCP credentials (`auth-*`, `plugin-accounts-*`, `mcp-auth-*`, `integration-auth-cancel`)
//! - plugin & MCP inventories, configuration, and catalogs (`plugins-*`, `mcp-*`, `catalogs-*`, `package-*`, `plugin-enabled`)
//! - controlled CLI runs (`run-*`)

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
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
use uuid::Uuid;

use crate::auth::{
    ALL_SCOPES, AuthError, AuthStore, OPERATOR_SCOPES, PairingOptions, VIEWER_SCOPES,
};
use crate::db::EmbeddedDb;
use crate::events::EventBus;
use crate::settings_authority::{SettingsAuthority, SettingsAuthorityError, SettingsWriteOptions};
use crate::supervisor_bridge::SupervisorBridgeClient;

mod auth;
mod clients;
mod custom_providers;
mod envelope;
mod export;
mod integrations;
mod mcp;
mod plugins;
mod projects;
mod providers;
mod runs;
mod sessions;

use auth::*;
use envelope::*;
pub use envelope::{is_readonly_admin_action, redact_diagnostic_line};
use export::*;
use projects::*;
use runs::Runs;

pub const HOST_ADMIN_MIN_VERSION: u64 = 1;
pub const HOST_ADMIN_MAX_VERSION: u64 = 25;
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
/// How far an export runs ahead of its reader.
const SESSION_EXPORT_BUFFER_LIMIT: usize = 1024 * 1024;
const SESSION_EXPORT_IDLE_TTL_MS: u128 = 120 * 1_000;
const SESSION_EXPORT_MAX_AGE_MS: u128 = 10 * 60 * 1_000;
pub const HOST_RUN_FORMAT_VERSION: u64 = 1;
pub const HOST_RUN_TOOL_EVENT_FORMAT_VERSION: u64 = 2;
pub const HOST_RUN_CHUNK_BYTES: usize = 32_768;
pub const HOST_RUN_BUFFER_BYTES: usize = 1_048_576;
pub const HOST_RUN_TOOL_SUMMARY_BYTES: usize = 2_048;
pub const HOST_RUN_REQUEST_BYTES: usize = 24_576;
pub const HOST_RUN_MAX_FILES: usize = 16;
pub const HOST_RUN_MAX_FILE_BYTES: u64 = 20 * 1024 * 1024;
pub const HOST_ADMIN_PAIRING_DEFAULT_TTL_MS: u64 = 10 * 60 * 1_000;
pub const HOST_ADMIN_PAIRING_MAX_TTL_MS: u64 = 24 * 60 * 60 * 1_000;
pub const CUSTOM_ACP_AGENTS_VERSION: u64 = 1;
const ENCRYPTED_SECRET_PREFIXES: [&str; 3] = ["safe:", "lc-safe:v1:", "plaintext:"];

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

pub struct HostAdminService {
    config: HostAdminConfig,
    db: Arc<EmbeddedDb>,
    settings: Option<Arc<SettingsAuthority>>,
    auth: Option<Arc<AuthStore>>,
    events: Arc<EventBus>,
    native_supervisor: Option<Arc<crate::native_supervisor::NativeSupervisor>>,
    supervisor_bridge: Option<Arc<SupervisorBridgeClient>>,
    hmac_secret: [u8; 32],
    minted_pairings: Mutex<HashMap<String, String>>,
    exports: Mutex<HashMap<String, Arc<ExportSessionState>>>,
    retired_exports: RetiredExports,
    runs: Runs,
    auth_sessions: Arc<Mutex<HashMap<String, AuthSessionState>>>,
    runtime_endpoint: Mutex<Option<String>>,
    /// The owner's own listener, when the advertised endpoint differs from it.
    local_endpoint: Mutex<Option<String>>,
    pairing_links: Mutex<Option<crate::desktop_remote_access::PairingLinks>>,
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
            minted_pairings: Mutex::new(HashMap::new()),
            exports: Mutex::new(HashMap::new()),
            retired_exports: RetiredExports::default(),
            runs: Runs::default(),
            auth_sessions: Arc::default(),
            runtime_endpoint: Mutex::new(runtime_endpoint),
            local_endpoint: Mutex::new(None),
            pairing_links: Mutex::new(None),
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

    /// Where pairing links point once the desktop opened its listener, whose
    /// endpoint host control deliberately does not publish.
    pub fn set_pairing_links(&self, links: crate::desktop_remote_access::PairingLinks) {
        *lock_mutex(&self.pairing_links) = Some(links);
    }

    pub fn set_pairing_endpoints(&self, advertised: String, local: String) {
        *lock_mutex(&self.runtime_endpoint) = Some(advertised);
        *lock_mutex(&self.local_endpoint) = Some(local);
    }

    /// Returns true if the parsed admin request payload has a valid outer
    /// envelope, `adminVersion` (1..=25), and known action for that version.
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

    /// Cancel all in-flight exports, logins and runs during shutdown.
    pub fn dispose(&self) {
        self.close_all_logins();
        let exports: Vec<Arc<ExportSessionState>> = {
            let mut guard = lock_mutex(&self.exports);
            guard.drain().map(|(_, state)| state).collect()
        };
        for state in exports {
            state.cancelled.store(true, Ordering::SeqCst);
            state.condvar.notify_all();
        }
        for run_id in self.runs.close() {
            let mut command = Map::new();
            command.insert("runId".to_owned(), json!(run_id));
            let _ = self
                .handle_run_cancel(&command, &|| Err("The server is shutting down.".to_owned()));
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
            "auth-login" => self.handle_auth_login(command, is_active),
            "auth-logout" => self.handle_auth_logout(command),
            "auth-read" => self.handle_auth_read(command),
            "auth-write" => self.handle_auth_write(command),
            "auth-close" => self.handle_auth_close(command),
            "plugin-accounts-list" => self.handle_plugin_accounts_list(command),
            "plugin-account-select" => self.handle_plugin_account_select(command),
            "plugin-account-logout" => self.handle_plugin_account_logout(command),
            "mcp-auth-status" => self.handle_mcp_auth_status(command),
            "mcp-auth-logout" => self.handle_mcp_auth_logout(command),
            "mcp-auth-start" => self.handle_mcp_auth_start(command, is_active),
            "mcp-auth-wait" => self.handle_mcp_auth_wait(command, is_active),
            "plugin-account-start" => self.handle_plugin_account_start(command, is_active),
            "plugin-account-wait" => self.handle_plugin_account_wait(command, is_active),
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
            "run-repositories" => self.handle_run_repositories(command, is_active),
            "run-repositories-prepare" => self.handle_run_repositories_prepare(command, is_active),
            "run-start" => self.handle_run_start(command, is_active),
            "run-read" => self.handle_run_read(command),
            "run-cancel" => self.handle_run_cancel(command, is_active),
            "run-request-read" => self.handle_run_request_read(command),
            "run-request-respond" => self.handle_run_request_respond(command, is_active),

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

    fn seal_secret(&self, plaintext: &str) -> Result<String, String> {
        self.assert_can_persist_secrets()?;
        crate::secret_keyring::SecretKeyring::for_root(&self.config.base_dir).seal(plaintext)
    }

    fn call_bridge(&self, method: &str, payload: Value) -> Result<Value, String> {
        if self.native_supervisor.is_none() && self.supervisor_bridge.is_none() {
            return Err(format!(
                "Supervisor runtime is unavailable for '{method}' on this owner."
            ));
        }
        let native = self.native_supervisor.as_deref();
        // Tests script the providers behind the bridge.
        #[cfg(test)]
        let native = native.filter(|_| self.supervisor_bridge.is_none());
        crate::native_supervisor::dispatch_native_or_bridge(
            native,
            self.supervisor_bridge.as_deref(),
            method,
            payload,
        )
        .map_err(|err| err.to_string())
    }

    // -------------------------------------------------------------------------
    // Clients & Pairings
    // -------------------------------------------------------------------------

    // -------------------------------------------------------------------------
    // Projects (`hostProjects.ts` / `projectCommands.ts`)
    // -------------------------------------------------------------------------

    // -------------------------------------------------------------------------
    // Sessions & Export (`hostSessionAdministration.ts`, `hostSessionExport.ts`)
    // -------------------------------------------------------------------------

    // -------------------------------------------------------------------------
    // Providers & Custom ACP Agents
    // -------------------------------------------------------------------------

    // -------------------------------------------------------------------------
    // Auth & Integration Accounts
    // -------------------------------------------------------------------------

    // -------------------------------------------------------------------------
    // Plugins, MCP Servers & Catalogs
    // -------------------------------------------------------------------------

    // -------------------------------------------------------------------------
    // Controlled CLI Runs (`hostRuns.ts` / `hostRunSelection.ts`)
    // -------------------------------------------------------------------------
}

// =============================================================================
// Validation & Protocol Gate Helpers
// =============================================================================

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
    if id == "__proto__" || !crate::agent_profiles::is_instance_id(id) {
        return Err(format!("Invalid profile ID '{id}'."));
    }
    Ok(())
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
// Unit Tests
// =============================================================================

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests;
