//! Service & settings RPC dispatcher for the desktop IPC protocol.
//!
//! Dispatches all 50 [`BACKEND_SERVICE_PROCEDURE_NAMES`] (10 settings
//! procedures in [`BACKEND_SETTINGS_PROCEDURE_NAMES`] + 40 pairing, remote
//! access, schedule/automation, PR-watch, profile, desktop-presence, SSH,
//! and Computer Use procedures) through the [`DesktopHostContext`] trait so
//! the host composition can wire `SettingsAuthority`, `DurableServices`,
//! [`EmbeddedDb`], [`AuthStore`], [`EventBus`], and
//! [`crate::supervisor_bridge::SupervisorBridgeClient`].

use std::fmt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{Map, Value, json};

use crate::auth::AuthStore;
use crate::db::{EmbeddedDb, SettingsUpdateError};
use crate::events::EventBus;

/// All 10 settings procedure names (`BACKEND_SETTINGS_PROCEDURE_NAMES`).
pub const BACKEND_SETTINGS_PROCEDURE_NAMES: [&str; 10] = [
    "getSharedSettings",
    "setSharedSettings",
    "settingsTransactionMutate",
    "settingsTransactionSnapshot",
    "setAgentSecretSetting",
    "removeCrossagentRoutingOverride",
    "removeCrossagentMemoryEntry",
    "updateCrossagentMemoryEntryTags",
    "setProfileEnvironment",
    "createProfile",
];

/// All 50 service procedure names (`BACKEND_SERVICE_PROCEDURE_NAMES`).
pub const BACKEND_SERVICE_PROCEDURE_NAMES: [&str; 50] = [
    // Settings (10)
    "getSharedSettings",
    "setSharedSettings",
    "settingsTransactionMutate",
    "settingsTransactionSnapshot",
    "setAgentSecretSetting",
    "removeCrossagentRoutingOverride",
    "removeCrossagentMemoryEntry",
    "updateCrossagentMemoryEntryTags",
    "setProfileEnvironment",
    "createProfile",
    // Remote access & pairing (10)
    "getRemoteAccessPairing",
    "getManagedLoopbackBootstrap",
    "refreshRemoteAccessPairing",
    "setRemoteAccessEnabled",
    "setRemoteAccessLanEnabled",
    "getRemoteAccessTailscaleStatus",
    "setRemoteAccessTailscaleHttps",
    "startTailscale",
    "setRemoteAccessAdvertisedUrl",
    "revokeRemoteAccessSession",
    // Git summaries (1)
    "publishRemoteGitSummaries",
    // Automations & schedules (9)
    "getAutomationsSnapshot",
    "getScheduleRunInbox",
    "updateScheduleRunState",
    "cancelScheduleRun",
    "getSchedules",
    "createSchedule",
    "updateSchedule",
    "deleteSchedule",
    "runScheduleNow",
    // PR watch (6)
    "getPrWatch",
    "checkPrWatch",
    "upsertPrWatch",
    "upsertForgePrWatch",
    "deletePrWatch",
    "syncPrWatchAgent",
    // Profile (5)
    "getProfileCoreStats",
    "getProfileTokenStats",
    "getProfileDevices",
    "getProfileIdentity",
    "setProfileIdentity",
    // Desktop presence & update status (2)
    "updateStatusChanged",
    "setRendererWindowPresent",
    // SSH (3)
    "sshDiscoverHosts",
    "sshConnect",
    "sshDisconnect",
    // Computer Use (4)
    "interruptComputerUse",
    "getLockedComputerUseStatus",
    "prepareLockedComputerUseUninstall",
    "refreshLockedComputerUseStatus",
];

/// Returns `true` when `name` is one of [`BACKEND_SETTINGS_PROCEDURE_NAMES`].
pub fn is_backend_settings_procedure(name: &str) -> bool {
    BACKEND_SETTINGS_PROCEDURE_NAMES.contains(&name)
}

/// Returns `true` when `name` is one of [`BACKEND_SERVICE_PROCEDURE_NAMES`].
pub fn is_backend_service_procedure(name: &str) -> bool {
    BACKEND_SERVICE_PROCEDURE_NAMES.contains(&name)
}

/// Errors returned by service RPC validation or context delegation.
#[derive(Clone, Debug, PartialEq)]
pub enum ServiceRpcError {
    UnknownProcedure(String),
    InvalidPayload(String),
    NotInitialized(String),
    Failed(String),
}

impl fmt::Display for ServiceRpcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnknownProcedure(name) => write!(f, "Unknown service procedure: {name}"),
            Self::InvalidPayload(detail) => write!(f, "Invalid service RPC payload: {detail}"),
            Self::NotInitialized(detail) => write!(f, "{detail}"),
            Self::Failed(detail) => write!(f, "{detail}"),
        }
    }
}

impl std::error::Error for ServiceRpcError {}

/// Authority/service seam implemented by the host composition for `call-service`.
pub trait DesktopHostContext: Send + Sync {
    // ── Settings ──────────────────────────────────────────────────────
    fn get_shared_settings(&self) -> Result<Value, ServiceRpcError>;
    fn get_locked_use_flags(&self) -> Result<Option<(bool, bool)>, ServiceRpcError> {
        let settings = self.get_shared_settings()?;
        Ok(settings
            .as_object()
            .filter(|map| !map.is_empty())
            .map(|_| crate::computer_use::extract_locked_use_flags(&settings)))
    }
    fn set_shared_settings(&self, payload: &Value) -> Result<Value, ServiceRpcError>;
    fn current_settings_sequence(&self) -> Option<u64> {
        None
    }
    fn settings_transaction_mutate(&self, payload: &Value) -> Result<Value, ServiceRpcError>;
    fn settings_transaction_snapshot(&self) -> Result<Value, ServiceRpcError>;
    fn set_agent_secret_setting(&self, payload: &Value) -> Result<Value, ServiceRpcError>;
    fn remove_crossagent_routing_override(&self, payload: &Value)
    -> Result<Value, ServiceRpcError>;
    fn remove_crossagent_memory_entry(&self, payload: &Value) -> Result<Value, ServiceRpcError>;
    fn update_crossagent_memory_entry_tags(
        &self,
        payload: &Value,
    ) -> Result<Value, ServiceRpcError>;
    fn set_profile_environment(&self, payload: &Value) -> Result<Value, ServiceRpcError>;
    fn create_profile(&self, payload: &Value) -> Result<Value, ServiceRpcError>;

    // ── Remote access & pairing ───────────────────────────────────────
    fn get_remote_access_pairing(&self) -> Result<Value, ServiceRpcError>;
    fn get_managed_loopback_bootstrap(
        &self,
        browser_extension: bool,
    ) -> Result<Value, ServiceRpcError>;
    fn refresh_remote_access_pairing(&self, preset: Option<&str>)
    -> Result<Value, ServiceRpcError>;
    fn set_remote_access_enabled(&self, enabled: bool) -> Result<Value, ServiceRpcError>;
    fn set_remote_access_lan_enabled(&self, enabled: bool) -> Result<Value, ServiceRpcError>;
    fn get_remote_access_tailscale_status(&self) -> Result<Value, ServiceRpcError>;
    fn set_remote_access_tailscale_https(&self, enabled: bool) -> Result<Value, ServiceRpcError>;
    fn start_tailscale(&self) -> Result<Value, ServiceRpcError>;
    fn set_remote_access_advertised_url(&self, url: &str) -> Result<Value, ServiceRpcError>;
    fn revoke_remote_access_session(&self, session_id: &str) -> Result<Value, ServiceRpcError>;

    // ── Git summaries ─────────────────────────────────────────────────
    fn publish_remote_git_summaries(&self, summaries: &Value) -> Result<(), ServiceRpcError>;

    // ── Automations & schedules ───────────────────────────────────────
    fn get_automations_snapshot(&self, query: &Value) -> Result<Value, ServiceRpcError>;
    fn get_schedule_run_inbox(&self, query: &Value) -> Result<Value, ServiceRpcError>;
    fn update_schedule_run_state(&self, payload: &Value) -> Result<Value, ServiceRpcError>;
    fn cancel_schedule_run(&self, id: &str) -> Result<Value, ServiceRpcError>;
    fn get_schedules(&self) -> Result<Value, ServiceRpcError>;
    fn create_schedule(&self, input: &Value) -> Result<Value, ServiceRpcError>;
    fn update_schedule(&self, id: &str, task: &Value) -> Result<Value, ServiceRpcError>;
    fn delete_schedule(&self, id: &str) -> Result<(), ServiceRpcError>;
    fn run_schedule_now(&self, id: &str) -> Result<Value, ServiceRpcError>;

    // ── PR watch ──────────────────────────────────────────────────────
    fn get_pr_watch(&self, project_id: &str, pr_number: i64) -> Result<Value, ServiceRpcError>;
    fn check_pr_watch(&self, project_id: &str, pr_number: i64) -> Result<(), ServiceRpcError>;
    fn upsert_pr_watch(&self, input: &Value) -> Result<Value, ServiceRpcError>;
    fn upsert_forge_pr_watch(&self, input: &Value) -> Result<Value, ServiceRpcError>;
    fn delete_pr_watch(&self, project_id: &str, pr_number: i64) -> Result<(), ServiceRpcError>;
    fn sync_pr_watch_agent(&self, payload: &Value) -> Result<(), ServiceRpcError>;

    // ── Profile ───────────────────────────────────────────────────────
    fn get_profile_core_stats(&self, request: &Value) -> Result<Value, ServiceRpcError>;
    fn get_profile_token_stats(&self, request: &Value) -> Result<Value, ServiceRpcError>;
    fn get_profile_devices(&self) -> Result<Value, ServiceRpcError>;
    fn get_profile_identity(&self) -> Result<Value, ServiceRpcError>;
    fn set_profile_identity(&self, identity: &Value) -> Result<Value, ServiceRpcError>;

    // ── Desktop presence & update status ──────────────────────────────
    fn update_status_changed(&self, status: Option<&Value>) -> Result<(), ServiceRpcError>;
    fn set_renderer_window_present(&self, present: bool) -> Result<(), ServiceRpcError>;

    // ── Managed SSH ───────────────────────────────────────────────────
    fn ssh_discover_hosts(&self) -> Result<Value, ServiceRpcError> {
        Err(ServiceRpcError::NotInitialized(
            "Desktop SSH host service is not configured.".to_owned(),
        ))
    }
    fn ssh_connect(&self, _payload: &Value) -> Result<Value, ServiceRpcError> {
        Err(ServiceRpcError::NotInitialized(
            "Desktop SSH host service is not configured.".to_owned(),
        ))
    }
    fn ssh_disconnect(&self, _connection_id: &str) -> Result<(), ServiceRpcError> {
        Err(ServiceRpcError::NotInitialized(
            "Desktop SSH host service is not configured.".to_owned(),
        ))
    }

    // ── Computer Use (4) ──────────────────────────────────────────────
    fn interrupt_computer_use(&self, _thread_ids: &[String]) -> Result<(), ServiceRpcError> {
        Err(ServiceRpcError::NotInitialized(
            "Computer Use service is not configured.".to_owned(),
        ))
    }
    fn get_locked_computer_use_status(&self) -> Result<Value, ServiceRpcError> {
        Err(ServiceRpcError::NotInitialized(
            "Computer Use service is not configured.".to_owned(),
        ))
    }
    fn prepare_locked_computer_use_uninstall(&self) -> Result<Value, ServiceRpcError> {
        Err(ServiceRpcError::NotInitialized(
            "Computer Use service is not configured.".to_owned(),
        ))
    }
    fn refresh_locked_computer_use_status(&self) -> Result<Value, ServiceRpcError> {
        Err(ServiceRpcError::NotInitialized(
            "Computer Use service is not configured.".to_owned(),
        ))
    }
}

/// Reusable hostd-backed helpers for implementing [`DesktopHostContext`] over
/// [`EmbeddedDb`], [`AuthStore`], and [`EventBus`].
pub struct EmbeddedServiceSupport {
    pub base_dir: PathBuf,
    pub db: Arc<EmbeddedDb>,
    pub auth: Arc<AuthStore>,
    pub events: Arc<EventBus>,
    update_status: Mutex<Option<Value>>,
    renderer_window_present: AtomicBool,
    git_summaries: Mutex<Option<Value>>,
}

impl EmbeddedServiceSupport {
    /// Construct a new support state bound to the owned host data root.
    pub fn new(
        base_dir: PathBuf,
        db: Arc<EmbeddedDb>,
        auth: Arc<AuthStore>,
        events: Arc<EventBus>,
    ) -> Self {
        Self {
            base_dir,
            db,
            auth,
            events,
            update_status: Mutex::new(None),
            renderer_window_present: AtomicBool::new(false),
            git_summaries: Mutex::new(None),
        }
    }

    /// Current cached desktop update status (set by `updateStatusChanged`).
    pub fn update_status(&self) -> Option<Value> {
        self.update_status
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// Whether any desktop renderer window is currently present.
    pub fn renderer_window_present(&self) -> bool {
        self.renderer_window_present.load(Ordering::SeqCst)
    }

    pub fn git_summaries_for(&self, ids: &[&str]) -> Option<Value> {
        let summaries = self
            .git_summaries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let map = summaries.as_ref()?.as_object()?;
        Some(Value::Object(
            ids.iter()
                .filter_map(|id| map.get(*id).map(|value| ((*id).to_owned(), value.clone())))
                .collect(),
        ))
    }

    pub fn git_summaries_in_order(&self, ids: &[&str]) -> Option<Value> {
        let ids: std::collections::HashSet<&str> = ids.iter().copied().collect();
        let summaries = self
            .git_summaries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let map = summaries.as_ref()?.as_object()?;
        Some(Value::Object(
            map.iter()
                .filter(|(id, _)| ids.contains(id.as_str()))
                .map(|(id, summary)| (id.clone(), summary.clone()))
                .collect(),
        ))
    }

    /// Read shared settings from [`EmbeddedDb`].
    pub fn get_shared_settings(&self) -> Result<Value, ServiceRpcError> {
        let envelope = self.db.settings().map_err(ServiceRpcError::Failed)?;
        Ok(envelope
            .get("settings")
            .and_then(|map| map.get(crate::db::SETTINGS_KEY))
            .filter(|v| v.is_object())
            .cloned()
            .unwrap_or_else(|| json!({})))
    }

    /// Merge/replace shared settings in [`EmbeddedDb`] and publish to [`EventBus`].
    pub fn set_shared_settings(&self, payload: &Value) -> Result<Value, ServiceRpcError> {
        let (merged, _) = self
            .db
            .update_shared_settings(payload, None, &self.events)
            .map_err(|err| match err {
                SettingsUpdateError::Conflict { current_version } => ServiceRpcError::Failed(
                    format!("Settings conflict at version {current_version}"),
                ),
                SettingsUpdateError::Invalid(msg) => ServiceRpcError::InvalidPayload(msg),
                SettingsUpdateError::Storage => {
                    ServiceRpcError::Failed("Settings storage is unavailable.".to_owned())
                }
            })?;
        Ok(merged)
    }

    /// Revoke an active remote-access session via [`AuthStore`].
    pub fn revoke_remote_access_session(&self, session_id: &str) -> Result<Value, ServiceRpcError> {
        let revoked = self
            .auth
            .revoke_session(session_id)
            .map_err(|e| ServiceRpcError::Failed(e.message))?;
        if revoked {
            self.events.publish(json!({
                "type": "auth-session-revoked",
                "kind": "auth-session-revoked",
                "sessionId": session_id,
            }));
        }
        Ok(json!({ "revoked": revoked }))
    }

    /// Read all scheduled tasks via `read_schedules`.
    pub fn get_schedules(&self) -> Result<Value, ServiceRpcError> {
        let rows = self
            .db
            .execute_op("read_schedules", &json!({}))
            .map_err(|e| ServiceRpcError::Failed(e.message))?;
        Ok(match rows {
            Value::Array(items) => Value::Array(
                items
                    .into_iter()
                    .map(crate::db::normalize_schedule_for_wire)
                    .collect(),
            ),
            other => other,
        })
    }

    /// Read automations snapshot via `read_automations_snapshot`.
    pub fn get_automations_snapshot(&self, query: &Value) -> Result<Value, ServiceRpcError> {
        self.db
            .execute_op("read_automations_snapshot", query)
            .map_err(|e| ServiceRpcError::Failed(e.message))
    }

    /// Read schedule run inbox via `read_schedule_inbox`.
    pub fn get_schedule_run_inbox(&self, query: &Value) -> Result<Value, ServiceRpcError> {
        self.db
            .execute_op("read_schedule_inbox", query)
            .map_err(|e| ServiceRpcError::Failed(e.message))
    }

    /// Update schedule run state via `update_schedule_run_state`.
    pub fn update_schedule_run_state(&self, payload: &Value) -> Result<Value, ServiceRpcError> {
        self.db
            .update_schedule_run_state(payload, &self.events)
            .map_err(|e| ServiceRpcError::Failed(e.message))
    }

    /// Read one PR watch from [`EmbeddedDb`].
    pub fn get_pr_watch(&self, project_id: &str, pr_number: i64) -> Result<Value, ServiceRpcError> {
        let list = self.db.pr_watches().map_err(ServiceRpcError::Failed)?;
        let found = list
            .get("prWatches")
            .and_then(Value::as_array)
            .and_then(|rows| {
                rows.iter().find(|row| {
                    row.get("projectId").and_then(Value::as_str) == Some(project_id)
                        && row.get("prNumber").and_then(Value::as_i64) == Some(pr_number)
                })
            })
            .cloned()
            .unwrap_or(Value::Null);
        Ok(found)
    }

    /// Delete one PR watch in [`EmbeddedDb`] and publish to [`EventBus`].
    pub fn delete_pr_watch(&self, project_id: &str, pr_number: i64) -> Result<(), ServiceRpcError> {
        self.db
            .delete_pr_watch(project_id, pr_number, &self.events)
            .map(|_| ())
            .map_err(ServiceRpcError::Failed)
    }

    /// Read profile identity via `crate::profile_service::get_profile_identity`.
    pub fn get_profile_identity(&self) -> Result<Value, ServiceRpcError> {
        crate::profile_service::get_profile_identity(&self.db).map_err(ServiceRpcError::Failed)
    }

    /// Read core stats rollup via `crate::profile_service::get_profile_core_stats`.
    pub fn get_profile_core_stats(&self, request: &Value) -> Result<Value, ServiceRpcError> {
        crate::profile_service::get_profile_core_stats(&self.db, request)
            .map_err(ServiceRpcError::Failed)
    }

    /// Read token stats rollup via `crate::profile_service::get_profile_token_stats`.
    pub fn get_profile_token_stats(&self, request: &Value) -> Result<Value, ServiceRpcError> {
        crate::profile_service::get_profile_token_stats(&self.db, request)
            .map_err(ServiceRpcError::Failed)
    }

    /// Record desktop update status (`updateStatusChanged`) and notify listeners.
    pub fn update_status_changed(&self, status: Option<&Value>) -> Result<(), ServiceRpcError> {
        *self
            .update_status
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = status.cloned();
        self.events.publish(json!({
            "type": "host-update-status-changed",
            "kind": "host-update-status-changed",
            "status": status,
        }));
        Ok(())
    }

    /// Record renderer window presence (`setRendererWindowPresent`), clearing
    /// supplemental git summaries when no renderer window remains present.
    pub fn set_renderer_window_present(&self, present: bool) -> Result<(), ServiceRpcError> {
        self.renderer_window_present
            .store(present, Ordering::SeqCst);
        if !present {
            *self
                .git_summaries
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        }
        Ok(())
    }

    /// Store supplemental git summaries pushed by the desktop renderer.
    pub fn publish_remote_git_summaries(&self, summaries: &Value) -> Result<(), ServiceRpcError> {
        *self
            .git_summaries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(summaries.clone());
        Ok(())
    }
}

fn is_sensitive_agent_setting(owner_kind: &str, key: &str) -> bool {
    matches!(owner_kind, "grok" | "grok-sdk") && key == "sdkApiKey"
}

fn canonical_profile_driver(driver: &str) -> &str {
    if driver == "cursor" { "grok" } else { driver }
}

fn is_supported_profile_driver(driver: &str) -> bool {
    matches!(
        driver,
        "claude" | "codex" | "opencode" | "grok" | "cursor" | "gemini" | "devin"
    )
}

fn profile_credential_env_var(driver: &str) -> Option<&'static str> {
    match canonical_profile_driver(driver) {
        "grok" => Some("CURSOR_API_KEY"),
        _ => None,
    }
}

fn is_driver_credential_key(driver: &str, name: &str) -> bool {
    match canonical_profile_driver(driver) {
        "grok" => matches!(name, "CURSOR_API_KEY" | "GROK_BUILD_API_KEY"),
        _ => false,
    }
}

fn retag_crossagent_selection_usage(
    entries: &[Value],
    target_key: &str,
    tags_val: &Value,
) -> Result<Vec<Value>, ServiceRpcError> {
    const SELECTION_USAGE_LIMIT: usize = 100;
    let Some(matched_idx) = entries.iter().position(|item| {
        crate::settings_authority::settings_list_entry_id("crossagentSelectionUsage", item)
            .ok()
            .as_deref()
            == Some(target_key)
    }) else {
        return Ok(entries.to_vec());
    };
    let mut updated = entries[matched_idx]
        .as_object()
        .cloned()
        .unwrap_or_default();
    let normalized_tags = crate::settings_authority::normalize_crossagent_tags(Some(tags_val));
    if normalized_tags.is_empty() {
        updated.remove("tags");
    } else {
        updated.insert(
            "tags".to_owned(),
            Value::Array(normalized_tags.into_iter().map(Value::String).collect()),
        );
    }
    let updated_val = Value::Object(updated);
    let updated_key =
        crate::settings_authority::settings_list_entry_id("crossagentSelectionUsage", &updated_val)
            .map_err(HostdServiceContext::map_settings_err)?;

    let mut merged = updated_val.as_object().cloned().unwrap_or_default();
    let mut rest = Vec::new();
    for entry in entries {
        let entry_key =
            crate::settings_authority::settings_list_entry_id("crossagentSelectionUsage", entry)
                .ok();
        if entry_key.as_deref() == Some(target_key) {
            continue;
        }
        if entry_key.as_deref() == Some(updated_key.as_str()) {
            let cur_count = merged.get("count").and_then(Value::as_i64).unwrap_or(0);
            let add_count = entry.get("count").and_then(Value::as_i64).unwrap_or(0);
            merged.insert(
                "count".to_owned(),
                json!(cur_count.saturating_add(add_count)),
            );
            let cur_ts = merged
                .get("lastUsedAt")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let add_ts = entry.get("lastUsedAt").and_then(Value::as_i64).unwrap_or(0);
            merged.insert("lastUsedAt".to_owned(), json!(cur_ts.max(add_ts)));
            continue;
        }
        rest.push(entry.clone());
    }
    let mut out = Vec::with_capacity(1 + rest.len());
    out.push(Value::Object(merged));
    out.extend(rest);
    out.truncate(SELECTION_USAGE_LIMIT);
    Ok(out)
}

fn require_str<'a>(payload: &'a Value, key: &str) -> Result<&'a str, ServiceRpcError> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            ServiceRpcError::InvalidPayload(format!("payload.{key} must be a non-empty string"))
        })
}

fn require_bool(payload: &Value, key: &str) -> Result<bool, ServiceRpcError> {
    payload
        .get(key)
        .and_then(Value::as_bool)
        .ok_or_else(|| ServiceRpcError::InvalidPayload(format!("payload.{key} must be a boolean")))
}

fn require_pr_key(payload: &Value) -> Result<(&str, i64), ServiceRpcError> {
    let project_id = require_str(payload, "projectId")?;
    let pr_number = payload
        .get("prNumber")
        .and_then(Value::as_i64)
        .filter(|n| *n > 0)
        .ok_or_else(|| {
            ServiceRpcError::InvalidPayload(
                "payload.prNumber must be a positive integer".to_owned(),
            )
        })?;
    Ok((project_id, pr_number))
}

/// Validate and dispatch one of the [`BACKEND_SERVICE_PROCEDURE_NAMES`]
/// against `ctx`, using the default [`DesktopHostContext`] handlers.
pub fn dispatch_service_rpc(
    ctx: &dyn DesktopHostContext,
    name: &str,
    payload: &Value,
) -> Result<Value, ServiceRpcError> {
    dispatch_service_rpc_with_services(ctx, None, None, name, payload)
}

/// Validate and dispatch one of the [`BACKEND_SERVICE_PROCEDURE_NAMES`]
/// against `ctx`, routing SSH and Computer Use procedures to their host
/// services when supplied.
pub fn dispatch_service_rpc_with_services(
    ctx: &dyn DesktopHostContext,
    managed_ssh: Option<&crate::managed_ssh::ManagedSshService>,
    computer_use: Option<&crate::computer_use::ComputerUseService>,
    name: &str,
    payload: &Value,
) -> Result<Value, ServiceRpcError> {
    match name {
        // ── Settings (10) ─────────────────────────────────────────────
        "getSharedSettings" => ctx.get_shared_settings(),
        "setSharedSettings" => ctx.set_shared_settings(payload),
        "settingsTransactionMutate" => ctx.settings_transaction_mutate(payload),
        "settingsTransactionSnapshot" => ctx.settings_transaction_snapshot(),
        "setAgentSecretSetting" => ctx.set_agent_secret_setting(payload),
        "removeCrossagentRoutingOverride" => ctx.remove_crossagent_routing_override(payload),
        "removeCrossagentMemoryEntry" => ctx.remove_crossagent_memory_entry(payload),
        "updateCrossagentMemoryEntryTags" => ctx.update_crossagent_memory_entry_tags(payload),
        "setProfileEnvironment" => ctx.set_profile_environment(payload),
        "createProfile" => ctx.create_profile(payload),

        // ── Remote access & pairing (10) ──────────────────────────────
        "getRemoteAccessPairing" => ctx.get_remote_access_pairing(),
        "getManagedLoopbackBootstrap" => {
            let browser_extension = payload
                .get("browserExtension")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            ctx.get_managed_loopback_bootstrap(browser_extension)
        }
        "refreshRemoteAccessPairing" => {
            let preset = match payload.get("preset") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if s == "operator" || s == "viewer" => Some(s.as_str()),
                Some(_) => {
                    return Err(ServiceRpcError::InvalidPayload(
                        "payload.preset must be \"operator\" or \"viewer\"".to_owned(),
                    ));
                }
            };
            ctx.refresh_remote_access_pairing(preset)
        }
        "setRemoteAccessEnabled" => {
            ctx.set_remote_access_enabled(require_bool(payload, "enabled")?)
        }
        "setRemoteAccessLanEnabled" => {
            ctx.set_remote_access_lan_enabled(require_bool(payload, "enabled")?)
        }
        "getRemoteAccessTailscaleStatus" => ctx.get_remote_access_tailscale_status(),
        "setRemoteAccessTailscaleHttps" => {
            ctx.set_remote_access_tailscale_https(require_bool(payload, "enabled")?)
        }
        "startTailscale" => ctx.start_tailscale(),
        "setRemoteAccessAdvertisedUrl" => {
            let url = payload.get("url").and_then(Value::as_str).ok_or_else(|| {
                ServiceRpcError::InvalidPayload("payload.url must be a string".to_owned())
            })?;
            ctx.set_remote_access_advertised_url(url)
        }
        "revokeRemoteAccessSession" => {
            let session_id = require_str(payload, "sessionId")?;
            ctx.revoke_remote_access_session(session_id)
        }

        // ── Git summaries (1) ─────────────────────────────────────────
        "publishRemoteGitSummaries" => {
            let summaries = payload.get("summaries").ok_or_else(|| {
                ServiceRpcError::InvalidPayload("payload.summaries is required".to_owned())
            })?;
            ctx.publish_remote_git_summaries(summaries)?;
            Ok(Value::Null)
        }

        // ── Automations & schedules (9) ───────────────────────────────
        "getAutomationsSnapshot" => ctx.get_automations_snapshot(payload),
        "getScheduleRunInbox" => ctx.get_schedule_run_inbox(payload),
        "updateScheduleRunState" => ctx.update_schedule_run_state(payload),
        "cancelScheduleRun" => {
            let id = require_str(payload, "id")?;
            ctx.cancel_schedule_run(id)
        }
        "getSchedules" => ctx.get_schedules(),
        "createSchedule" => ctx.create_schedule(payload),
        "updateSchedule" => {
            let id = require_str(payload, "id")?;
            let task = payload.get("task").ok_or_else(|| {
                ServiceRpcError::InvalidPayload("payload.task is required".to_owned())
            })?;
            ctx.update_schedule(id, task)
        }
        "deleteSchedule" => {
            let id = require_str(payload, "id")?;
            ctx.delete_schedule(id)?;
            Ok(Value::Null)
        }
        "runScheduleNow" => {
            let id = require_str(payload, "id")?;
            ctx.run_schedule_now(id)
        }

        // ── PR watch (6) ──────────────────────────────────────────────
        "getPrWatch" => {
            let (project_id, pr_number) = require_pr_key(payload)?;
            ctx.get_pr_watch(project_id, pr_number)
        }
        "checkPrWatch" => {
            let (project_id, pr_number) = require_pr_key(payload)?;
            ctx.check_pr_watch(project_id, pr_number)?;
            Ok(Value::Null)
        }
        "upsertPrWatch" => ctx.upsert_pr_watch(payload),
        "upsertForgePrWatch" => ctx.upsert_forge_pr_watch(payload),
        "deletePrWatch" => {
            let (project_id, pr_number) = require_pr_key(payload)?;
            ctx.delete_pr_watch(project_id, pr_number)?;
            Ok(Value::Null)
        }
        "syncPrWatchAgent" => {
            ctx.sync_pr_watch_agent(payload)?;
            Ok(Value::Null)
        }

        // ── Profile (5) ───────────────────────────────────────────────
        "getProfileCoreStats" => ctx.get_profile_core_stats(payload),
        "getProfileTokenStats" => ctx.get_profile_token_stats(payload),
        "getProfileDevices" => ctx.get_profile_devices(),
        "getProfileIdentity" => ctx.get_profile_identity(),
        "setProfileIdentity" => ctx.set_profile_identity(payload),

        // ── Desktop presence & update status (2) ──────────────────────
        "updateStatusChanged" => {
            let status = match payload.get("status") {
                None | Some(Value::Null) => None,
                Some(value) => Some(value),
            };
            ctx.update_status_changed(status)?;
            Ok(Value::Null)
        }
        "setRendererWindowPresent" => {
            let present = require_bool(payload, "present")?;
            ctx.set_renderer_window_present(present)?;
            Ok(Value::Null)
        }

        // ── Managed SSH (3) ───────────────────────────────────────────
        "sshDiscoverHosts" => match managed_ssh {
            Some(ssh) => ssh.discover_hosts().map_err(ServiceRpcError::Failed),
            None => ctx.ssh_discover_hosts(),
        },
        "sshConnect" => match managed_ssh {
            Some(ssh) => ssh
                .connect(payload.clone())
                .map_err(ServiceRpcError::Failed),
            None => ctx.ssh_connect(payload),
        },
        "sshDisconnect" => {
            let connection_id = require_str(payload, "connectionId")?;
            match managed_ssh {
                Some(ssh) => ssh
                    .disconnect(connection_id)
                    .map_err(ServiceRpcError::Failed)?,
                None => ctx.ssh_disconnect(connection_id)?,
            }
            Ok(Value::Null)
        }

        // ── Computer Use (4) ──────────────────────────────────────────
        "interruptComputerUse" => {
            let thread_ids = match payload.get("threadIds") {
                None | Some(Value::Null) => Vec::new(),
                Some(Value::Array(items)) => items
                    .iter()
                    .map(|item| {
                        item.as_str()
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                            .ok_or_else(|| {
                                ServiceRpcError::InvalidPayload(
                                    "payload.threadIds must contain non-empty strings".to_owned(),
                                )
                            })
                    })
                    .collect::<Result<Vec<_>, _>>()?,
                Some(_) => {
                    return Err(ServiceRpcError::InvalidPayload(
                        "payload.threadIds must be an array of strings".to_owned(),
                    ));
                }
            };
            match computer_use {
                Some(cu) => cu.interrupt_active_actions(&thread_ids),
                None => ctx.interrupt_computer_use(&thread_ids)?,
            }
            Ok(Value::Null)
        }
        "getLockedComputerUseStatus" => match computer_use {
            Some(cu) => serde_json::to_value(cu.get_locked_use_status())
                .map_err(|e| ServiceRpcError::Failed(e.to_string())),
            None => ctx.get_locked_computer_use_status(),
        },
        "prepareLockedComputerUseUninstall" => match computer_use {
            Some(cu) => serde_json::to_value(cu.prepare_locked_use_uninstall())
                .map_err(|e| ServiceRpcError::Failed(e.to_string())),
            None => ctx.prepare_locked_computer_use_uninstall(),
        },
        "refreshLockedComputerUseStatus" => match computer_use {
            Some(cu) => serde_json::to_value(cu.refresh_locked_use_status())
                .map_err(|e| ServiceRpcError::Failed(e.to_string())),
            None => ctx.refresh_locked_computer_use_status(),
        },

        other => Err(ServiceRpcError::UnknownProcedure(other.to_owned())),
    }
}

/// Concrete [`DesktopHostContext`] implementation backed by
/// [`EmbeddedServiceSupport`], [`crate::settings_authority::SettingsAuthority`],
/// [`crate::durable::DurableServices`], [`AuthStore`], [`EmbeddedDb`], and
/// [`EventBus`].
pub struct HostdServiceContext {
    pub support: Arc<EmbeddedServiceSupport>,
    pub settings: Arc<crate::settings_authority::SettingsAuthority>,
    pub durable: Arc<crate::durable::DurableServices>,
    remote_access: Option<Arc<crate::desktop_remote_access::DesktopRemoteAccessController>>,
    listen_addr: Arc<Mutex<Option<std::net::SocketAddr>>>,
    remote_enabled: AtomicBool,
    lan_enabled: AtomicBool,
    tailscale_https_enabled: AtomicBool,
    advertised_url: Mutex<Option<String>>,
    pairing: Mutex<Option<(String, String)>>,
    active_thread_ids: Mutex<Vec<String>>,
    secret_storage_key: Mutex<Option<[u8; 32]>>,
}

impl HostdServiceContext {
    /// Construct a host service context anchored on owned host subsystems.
    pub fn new(
        support: Arc<EmbeddedServiceSupport>,
        settings: Arc<crate::settings_authority::SettingsAuthority>,
        durable: Arc<crate::durable::DurableServices>,
    ) -> Self {
        Self {
            support,
            settings,
            durable,
            remote_access: None,
            listen_addr: Arc::new(Mutex::new(None)),
            remote_enabled: AtomicBool::new(false),
            lan_enabled: AtomicBool::new(false),
            tailscale_https_enabled: AtomicBool::new(false),
            advertised_url: Mutex::new(None),
            pairing: Mutex::new(None),
            active_thread_ids: Mutex::new(Vec::new()),
            secret_storage_key: Mutex::new(None),
        }
    }

    /// Configure the desktop-main AES-256-GCM key passed via `initialize`.
    pub fn set_secret_storage_key(&self, raw: &str) -> Result<(), String> {
        let key = crate::managed_secret::decode_secret_storage_key(raw)?;
        *self
            .secret_storage_key
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(key);
        Ok(())
    }

    fn resolve_secret_key(&self) -> Result<[u8; 32], ServiceRpcError> {
        {
            let guard = self
                .secret_storage_key
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(key) = *guard {
                return Ok(key);
            }
        }
        if let Some(key) =
            crate::managed_secret::configured_storage_key().map_err(ServiceRpcError::Failed)?
        {
            return Ok(key);
        }
        let key_path = self.support.base_dir.join("secret-key.headless");
        if let Ok(raw) = std::fs::read_to_string(&key_path)
            && let Ok(key) = crate::managed_secret::decode_secret_storage_key(&raw)
        {
            *self
                .secret_storage_key
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(key);
            return Ok(key);
        }
        let mut key = [0u8; 32];
        getrandom::fill(&mut key).map_err(|err| {
            ServiceRpcError::Failed(format!("Failed to generate secret key: {err}"))
        })?;
        *self
            .secret_storage_key
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(key);
        Ok(key)
    }

    fn seal_secret(&self, plaintext: &str) -> Result<String, ServiceRpcError> {
        if crate::managed_secret::is_sealed_secret(plaintext) {
            return Ok(plaintext.to_owned());
        }
        let key = self.resolve_secret_key()?;
        crate::managed_secret::seal_secret_with_key(&key, plaintext)
            .map_err(ServiceRpcError::Failed)
    }

    fn seal_profile_environment(
        &self,
        driver: &str,
        submitted: &Map<String, Value>,
        stored_env: Option<&Map<String, Value>>,
    ) -> Result<Map<String, Value>, ServiceRpcError> {
        let canonical_driver = canonical_profile_driver(driver);
        let cred_var = profile_credential_env_var(canonical_driver);
        let mut next_env = Map::new();
        for (raw_name, raw_val) in submitted {
            let trimmed_name = raw_name.trim();
            if trimmed_name.is_empty() {
                continue;
            }
            let (raw_value, explicit_sensitive) = match raw_val {
                Value::Object(obj) => {
                    let v = obj.get("value").and_then(Value::as_str).ok_or_else(|| {
                        ServiceRpcError::InvalidPayload(format!(
                            "Invalid environment variable value for '{trimmed_name}'"
                        ))
                    })?;
                    let sens = obj.get("sensitive").and_then(Value::as_bool);
                    (v, sens)
                }
                _ => {
                    return Err(ServiceRpcError::InvalidPayload(format!(
                        "Environment entry '{trimmed_name}' must be an object"
                    )));
                }
            };
            let canonical_name = if let Some(expected_cred) = cred_var {
                if !is_driver_credential_key(canonical_driver, trimmed_name) {
                    return Err(ServiceRpcError::Failed(format!(
                        "{canonical_driver} profiles only support {expected_cred}."
                    )));
                }
                expected_cred
            } else {
                trimmed_name
            };
            if raw_value.is_empty() {
                continue;
            }
            let is_cred = cred_var.is_some();
            if crate::managed_secret::is_redacted_secret(raw_value) {
                let stored_val = stored_env
                    .and_then(|env| {
                        env.get(canonical_name)
                            .or_else(|| env.get(trimmed_name))
                            .and_then(|entry| entry.get("value"))
                            .and_then(Value::as_str)
                    })
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        ServiceRpcError::Failed(format!(
                            "Cannot preserve secret \"{canonical_name}\" because no saved value exists."
                        ))
                    })?;
                next_env.insert(
                    canonical_name.to_owned(),
                    json!({ "value": stored_val, "sensitive": true }),
                );
                continue;
            }
            let sensitive = explicit_sensitive == Some(true) || is_cred;
            if sensitive {
                let sealed = self.seal_secret(raw_value)?;
                next_env.insert(
                    canonical_name.to_owned(),
                    json!({ "value": sealed, "sensitive": true }),
                );
            } else {
                next_env.insert(canonical_name.to_owned(), json!({ "value": raw_value }));
            }
        }
        Ok(next_env)
    }

    /// Attach the desktop Remote Access controller for live listener/Tailscale/mDNS lifecycle.
    pub fn with_remote_access(
        mut self,
        remote_access: Arc<crate::desktop_remote_access::DesktopRemoteAccessController>,
    ) -> Self {
        self.remote_access = Some(remote_access);
        self
    }

    /// Access the attached desktop Remote Access controller, if present.
    pub fn remote_access(
        &self,
    ) -> Option<&Arc<crate::desktop_remote_access::DesktopRemoteAccessController>> {
        self.remote_access.as_ref()
    }

    /// Record the HTTP/WS listener socket address once bound.
    pub fn set_listen_addr(&self, addr: std::net::SocketAddr) {
        *self
            .listen_addr
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(addr);
    }

    /// Update active thread ids used to compute `activeTerminalCount` in snapshots.
    pub fn set_active_thread_ids(&self, thread_ids: Vec<String>) {
        *self
            .active_thread_ids
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = thread_ids;
    }

    fn base_urls(&self) -> (Option<String>, Option<String>) {
        let addr = *self
            .listen_addr
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(addr) = addr else {
            return (None, None);
        };
        let host = if addr.ip().is_unspecified() {
            "127.0.0.1".to_owned()
        } else {
            addr.ip().to_string()
        };
        let host_hdr = if host.contains(':') {
            format!("[{host}]")
        } else {
            host
        };
        (
            Some(format!("http://{host_hdr}:{}", addr.port())),
            Some(format!("ws://{host_hdr}:{}", addr.port())),
        )
    }

    fn map_settings_err(err: crate::settings_authority::SettingsAuthorityError) -> ServiceRpcError {
        use crate::settings_authority::SettingsAuthorityError;
        match err {
            SettingsAuthorityError::Invalid { message } => ServiceRpcError::InvalidPayload(message),
            SettingsAuthorityError::UnsupportedVersion { version } => {
                ServiceRpcError::InvalidPayload(format!("Unsupported settings version: {version}"))
            }
            other => ServiceRpcError::Failed(other.to_string()),
        }
    }

    fn mint_remote_access_pairing(
        &self,
        preset: Option<&str>,
    ) -> Result<(String, String), ServiceRpcError> {
        let scopes = if preset == Some("viewer") {
            vec!["session:read".to_owned()]
        } else {
            crate::auth::OPERATOR_SCOPES
                .iter()
                .map(|s| (*s).to_owned())
                .collect()
        };
        let (token, expires_at, _) = self
            .support
            .auth
            .mint_pairing_with_options(
                crate::auth::PairingOptions {
                    scopes,
                    label: Some("Remote Access".to_owned()),
                    ttl_ms: crate::auth::PAIRING_TTL_MS,
                    ephemeral: false,
                    session_ttl_ms: None,
                },
                false,
            )
            .map_err(|e| ServiceRpcError::Failed(e.message))?;
        *self
            .pairing
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) =
            Some((token.clone(), expires_at.clone()));
        Ok((token, expires_at))
    }

    fn pairing_info_json(&self) -> Result<Value, ServiceRpcError> {
        if !self.remote_enabled.load(Ordering::SeqCst) {
            return Ok(json!({ "status": "disabled" }));
        }
        let (http_opt, ws_opt) = self.base_urls();
        let (Some(local_http_base_url), Some(local_ws_base_url)) = (http_opt, ws_opt) else {
            return Ok(json!({ "status": "starting" }));
        };
        let advertised = self
            .advertised_url
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        let existing_pairing = self
            .pairing
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        let (token, expires_at) = match existing_pairing {
            Some(pair) => pair,
            None => self.mint_remote_access_pairing(None)?,
        };
        let http_base_url = advertised.unwrap_or_else(|| local_http_base_url.clone());
        let ws_base_url = if let Some(rest) = http_base_url.strip_prefix("https://") {
            format!("wss://{}", rest.trim_end_matches('/'))
        } else if let Some(rest) = http_base_url.strip_prefix("http://") {
            format!("ws://{}", rest.trim_end_matches('/'))
        } else {
            local_ws_base_url
        };
        let encoded = crate::durable::encode_pairing_token_component(&token);
        let pairing_url = format!("{}/#token={encoded}", http_base_url.trim_end_matches('/'));
        let sessions = self.support.auth.list_sessions(|_| false);
        Ok(json!({
            "status": "ready",
            "httpBaseUrl": http_base_url,
            "localHttpBaseUrl": local_http_base_url,
            "loopbackHttpBaseUrl": local_http_base_url,
            "wsBaseUrl": ws_base_url,
            "pairingUrl": pairing_url,
            "pairingExpiresAt": expires_at,
            "sessions": sessions,
        }))
    }
}

impl DesktopHostContext for HostdServiceContext {
    fn get_shared_settings(&self) -> Result<Value, ServiceRpcError> {
        let snapshot = self.settings.read_full().map_err(Self::map_settings_err)?;
        Ok(Value::Object(snapshot.settings))
    }

    fn get_locked_use_flags(&self) -> Result<Option<(bool, bool)>, ServiceRpcError> {
        Ok(self.settings.locked_use_flags())
    }

    fn set_shared_settings(&self, payload: &Value) -> Result<Value, ServiceRpcError> {
        let incoming = payload
            .get("settings")
            .unwrap_or(payload)
            .as_object()
            .cloned()
            .ok_or_else(|| {
                ServiceRpcError::InvalidPayload("settings must be a JSON object".to_owned())
            })?;
        let expected_seq = payload.get("expectedRevision").and_then(Value::as_u64);
        let committed = self
            .settings
            .update_full(incoming, expected_seq, true)
            .map_err(Self::map_settings_err)?;
        committed.publish_to(&self.support.events);
        Ok(committed.settings)
    }

    fn current_settings_sequence(&self) -> Option<u64> {
        Some(self.settings.sequence())
    }

    fn settings_transaction_mutate(&self, payload: &Value) -> Result<Value, ServiceRpcError> {
        if payload.get("version").and_then(Value::as_u64) == Some(1)
            && payload.get("edits").is_some()
        {
            return self
                .settings
                .mutate_transaction(
                    payload,
                    crate::settings_authority::SettingsWriteOptions::user_ui(),
                    Some(&self.support.events),
                )
                .map_err(Self::map_settings_err);
        }
        if payload.get("expectedContents").is_some() || payload.get("contents").is_some() {
            let contents = payload
                .get("contents")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    ServiceRpcError::InvalidPayload("payload.contents must be a string".to_owned())
                })?;
            let expected = payload.get("expectedContents").map(|v| v.as_str());
            let committed = self
                .settings
                .replace_raw(contents, expected, true)
                .map_err(Self::map_settings_err)?;
            committed.publish_to(&self.support.events);
            let persisted = self.settings.persisted_contents();
            return Ok(json!({
                "settings": committed.settings,
                "sequence": committed.sequence,
                "contents": persisted,
            }));
        }
        let patch = payload
            .get("patch")
            .unwrap_or(payload)
            .as_object()
            .cloned()
            .ok_or_else(|| {
                ServiceRpcError::InvalidPayload("patch must be a JSON object".to_owned())
            })?;
        let expected_seq = payload.get("expectedSequence").and_then(Value::as_u64);
        let committed = self
            .settings
            .patch(
                patch,
                expected_seq,
                crate::settings_authority::SettingsWriteOptions::user_ui(),
            )
            .map_err(Self::map_settings_err)?;
        committed.publish_to(&self.support.events);
        let persisted = self.settings.persisted_contents();
        Ok(json!({
            "settings": committed.settings,
            "sequence": committed.sequence,
            "contents": persisted,
        }))
    }

    fn settings_transaction_snapshot(&self) -> Result<Value, ServiceRpcError> {
        let snap = self.settings.read_full().map_err(Self::map_settings_err)?;
        let contents = self.settings.persisted_contents();
        Ok(json!({
            "authorityId": snap.authority_id,
            "settings": snap.settings,
            "sequence": snap.sequence,
            "documentVersion": snap.document_version,
            "revisions": snap.revisions,
            "counters": snap.counters,
            "contents": contents,
        }))
    }

    fn set_agent_secret_setting(&self, payload: &Value) -> Result<Value, ServiceRpcError> {
        let key = payload
            .get("key")
            .or_else(|| payload.get("field"))
            .and_then(Value::as_str)
            .ok_or_else(|| ServiceRpcError::InvalidPayload("secret setting key required".into()))?;
        let raw_value = match payload.get("value") {
            Some(Value::String(s)) => s.trim().to_owned(),
            Some(Value::Null) | None => String::new(),
            Some(_) => {
                return Err(ServiceRpcError::InvalidPayload(
                    "secret setting value must be a string".into(),
                ));
            }
        };
        let expected_rev = payload.get("expectedRevision").and_then(Value::as_str);
        if let Some(raw_agent_kind) = payload.get("agentKind").and_then(Value::as_str) {
            let owner_kind = if raw_agent_kind == "grok-sdk" {
                "grok"
            } else {
                raw_agent_kind
            };
            if !is_sensitive_agent_setting(owner_kind, key) {
                return Err(ServiceRpcError::Failed(format!(
                    "Unsupported sensitive agent setting: {owner_kind}.{key}"
                )));
            }
            let stored_value = if raw_value.is_empty() {
                None
            } else {
                Some(self.seal_secret(&raw_value)?)
            };
            let subject = crate::settings_authority::SettingsSubject::AgentSetting {
                agent_kind: owner_kind.to_owned(),
                key: key.to_owned(),
            };
            let committed = self
                .settings
                .update_subject(
                    subject,
                    stored_value.clone().map(Value::String),
                    expected_rev,
                    false,
                )
                .map_err(Self::map_settings_err)?;
            committed.publish_to(&self.support.events);
            return Ok(json!({ "storedValue": stored_value }));
        }

        let stored_value = if raw_value.is_empty() {
            None
        } else {
            Some(self.seal_secret(&raw_value)?)
        };
        let subject = crate::settings_authority::SettingsSubject::Field {
            field: key.to_owned(),
        };
        let committed = self
            .settings
            .update_subject(
                subject,
                stored_value.clone().map(Value::String),
                expected_rev,
                false,
            )
            .map_err(Self::map_settings_err)?;
        committed.publish_to(&self.support.events);
        Ok(json!({ "storedValue": stored_value }))
    }

    fn remove_crossagent_routing_override(
        &self,
        payload: &Value,
    ) -> Result<Value, ServiceRpcError> {
        let tags = payload
            .get("tags")
            .and_then(Value::as_array)
            .filter(|items| !items.is_empty())
            .ok_or_else(|| {
                ServiceRpcError::InvalidPayload("routing override tags array is required".into())
            })?;
        let normalized_tags =
            crate::settings_authority::normalize_crossagent_tags(Some(&Value::Array(tags.clone())));
        if normalized_tags.is_empty() {
            return Err(ServiceRpcError::InvalidPayload(
                "routing override tags must contain at least one valid tag".into(),
            ));
        }
        let key = serde_json::to_string(&normalized_tags)
            .map_err(|e| ServiceRpcError::InvalidPayload(e.to_string()))?;
        let subject = crate::settings_authority::SettingsSubject::ListEntry {
            field: "crossagentRoutingOverrides".to_owned(),
            key,
        };
        let committed = self
            .settings
            .update_subject(subject, None, None, false)
            .map_err(Self::map_settings_err)?;
        committed.publish_to(&self.support.events);
        Ok(committed
            .settings
            .get("crossagentRoutingOverrides")
            .cloned()
            .unwrap_or_else(|| json!([])))
    }

    fn remove_crossagent_memory_entry(&self, payload: &Value) -> Result<Value, ServiceRpcError> {
        let entry = payload
            .get("entry")
            .filter(|v| v.is_object())
            .ok_or_else(|| {
                ServiceRpcError::InvalidPayload("payload.entry must be an object".into())
            })?;
        let target_key =
            crate::settings_authority::settings_list_entry_id("crossagentSelectionUsage", entry)
                .map_err(Self::map_settings_err)?;
        let snap = self.settings.read_full().map_err(Self::map_settings_err)?;
        let entries = snap
            .settings
            .get("crossagentSelectionUsage")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let next: Vec<Value> = entries
            .into_iter()
            .filter(|item| {
                crate::settings_authority::settings_list_entry_id("crossagentSelectionUsage", item)
                    .ok()
                    .as_deref()
                    != Some(target_key.as_str())
            })
            .collect();
        let subject = crate::settings_authority::SettingsSubject::Field {
            field: "crossagentSelectionUsage".to_owned(),
        };
        let committed = self
            .settings
            .update_subject(subject, Some(Value::Array(next)), None, false)
            .map_err(Self::map_settings_err)?;
        committed.publish_to(&self.support.events);
        Ok(committed
            .settings
            .get("crossagentSelectionUsage")
            .cloned()
            .unwrap_or_else(|| json!([])))
    }

    fn update_crossagent_memory_entry_tags(
        &self,
        payload: &Value,
    ) -> Result<Value, ServiceRpcError> {
        let entry = payload
            .get("entry")
            .filter(|v| v.is_object())
            .ok_or_else(|| {
                ServiceRpcError::InvalidPayload("payload.entry must be an object".into())
            })?;
        let tags_val = payload.get("tags").ok_or_else(|| {
            ServiceRpcError::InvalidPayload("payload.tags array is required".into())
        })?;
        if !tags_val.is_array() {
            return Err(ServiceRpcError::InvalidPayload(
                "payload.tags must be an array".into(),
            ));
        }
        let target_key =
            crate::settings_authority::settings_list_entry_id("crossagentSelectionUsage", entry)
                .map_err(Self::map_settings_err)?;
        let snap = self.settings.read_full().map_err(Self::map_settings_err)?;
        let entries = snap
            .settings
            .get("crossagentSelectionUsage")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let next = retag_crossagent_selection_usage(&entries, &target_key, tags_val)?;
        let subject = crate::settings_authority::SettingsSubject::Field {
            field: "crossagentSelectionUsage".to_owned(),
        };
        let committed = self
            .settings
            .update_subject(subject, Some(Value::Array(next)), None, false)
            .map_err(Self::map_settings_err)?;
        committed.publish_to(&self.support.events);
        Ok(committed
            .settings
            .get("crossagentSelectionUsage")
            .cloned()
            .unwrap_or_else(|| json!([])))
    }

    fn set_profile_environment(&self, payload: &Value) -> Result<Value, ServiceRpcError> {
        let instance_id = require_str(payload, "instanceId")?;
        let env_obj = payload
            .get("environment")
            .and_then(Value::as_object)
            .ok_or_else(|| {
                ServiceRpcError::InvalidPayload("payload.environment must be an object".into())
            })?;
        let snap = self.settings.read_full().map_err(Self::map_settings_err)?;
        let Some(existing) = snap
            .settings
            .get("agentInstances")
            .and_then(Value::as_object)
            .and_then(|m| m.get(instance_id))
            .and_then(Value::as_object)
        else {
            return Err(ServiceRpcError::Failed(format!(
                "Agent profile not found: {instance_id}"
            )));
        };
        let driver = existing
            .get("driver")
            .and_then(Value::as_str)
            .ok_or_else(|| ServiceRpcError::Failed("Agent profile missing driver.".into()))?;
        if !is_supported_profile_driver(driver) {
            return Err(ServiceRpcError::Failed(
                "Agent instance does not support profile environments.".into(),
            ));
        }
        let stored_env = existing.get("environment").and_then(Value::as_object);
        let sealed_env = self.seal_profile_environment(driver, env_obj, stored_env)?;
        let mut next_instance = existing.clone();
        if sealed_env.is_empty() {
            next_instance.remove("environment");
        } else {
            next_instance.insert("environment".to_owned(), Value::Object(sealed_env));
        }
        let result_value = Value::Object(next_instance);
        let subject = crate::settings_authority::SettingsSubject::Entry {
            field: "agentInstances".to_owned(),
            key: instance_id.to_owned(),
        };
        let committed = self
            .settings
            .update_subject(subject, Some(result_value.clone()), None, false)
            .map_err(Self::map_settings_err)?;
        committed.publish_to(&self.support.events);
        Ok(result_value)
    }

    fn create_profile(&self, payload: &Value) -> Result<Value, ServiceRpcError> {
        let id = require_str(payload, "id")?;
        let driver = require_str(payload, "driver")?;
        let display_name = payload
            .get("displayName")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                ServiceRpcError::InvalidPayload("Agent profiles require a name.".into())
            })?;
        if !is_supported_profile_driver(driver) {
            return Err(ServiceRpcError::Failed(format!(
                "Driver does not support profiles: {driver}"
            )));
        }
        let snap = self.settings.read_full().map_err(Self::map_settings_err)?;
        if snap
            .settings
            .get("agentInstances")
            .and_then(Value::as_object)
            .is_some_and(|m| m.contains_key(id))
        {
            return Err(ServiceRpcError::Failed(format!(
                "Agent profile already exists: {id}"
            )));
        }
        let canonical_driver = canonical_profile_driver(driver);
        let mut instance = Map::new();
        instance.insert("id".to_owned(), Value::String(id.to_owned()));
        instance.insert(
            "driver".to_owned(),
            Value::String(canonical_driver.to_owned()),
        );
        instance.insert(
            "displayName".to_owned(),
            Value::String(display_name.to_owned()),
        );
        if let Some(config) = payload.get("config").filter(|v| !v.is_null()) {
            instance.insert("config".to_owned(), config.clone());
        }
        if let Some(env_obj) = payload.get("environment").and_then(Value::as_object) {
            let sealed_env = self.seal_profile_environment(canonical_driver, env_obj, None)?;
            if !sealed_env.is_empty() {
                instance.insert("environment".to_owned(), Value::Object(sealed_env));
            }
        }
        let result_value = Value::Object(instance);
        let subject = crate::settings_authority::SettingsSubject::Entry {
            field: "agentInstances".to_owned(),
            key: id.to_owned(),
        };
        let committed = self
            .settings
            .update_subject(subject, Some(result_value.clone()), None, false)
            .map_err(Self::map_settings_err)?;
        committed.publish_to(&self.support.events);
        Ok(result_value)
    }

    fn get_remote_access_pairing(&self) -> Result<Value, ServiceRpcError> {
        if let Some(ra) = &self.remote_access {
            return ra.pairing_info_json();
        }
        self.pairing_info_json()
    }

    fn get_managed_loopback_bootstrap(
        &self,
        browser_extension: bool,
    ) -> Result<Value, ServiceRpcError> {
        if let Some(ra) = &self.remote_access {
            return ra.get_managed_loopback_bootstrap(browser_extension);
        }
        let (http_base_url, _ws_base_url) = self.base_urls();
        let Some(http_base_url) = http_base_url else {
            return Ok(Value::Null);
        };
        let label = if browser_extension {
            "Chrome Extension Sidebar"
        } else {
            "Desktop Loopback"
        };
        let options = crate::auth::PairingOptions {
            scopes: crate::auth::OPERATOR_SCOPES
                .iter()
                .map(|s| (*s).to_owned())
                .collect(),
            label: Some(label.to_owned()),
            ttl_ms: 60_000,
            ephemeral: true,
            session_ttl_ms: None,
        };
        let (pairing_token, _, _) = self
            .support
            .auth
            .mint_pairing_with_options(options, true)
            .map_err(|e| ServiceRpcError::Failed(e.message))?;
        let base = http_base_url.trim_end_matches('/');
        let encoded = crate::durable::encode_pairing_token_component(&pairing_token);
        Ok(json!({
            "endpoint": format!("{base}/"),
            "pairingUrl": format!("{base}/#token={encoded}"),
        }))
    }

    fn refresh_remote_access_pairing(
        &self,
        preset: Option<&str>,
    ) -> Result<Value, ServiceRpcError> {
        if let Some(ra) = &self.remote_access {
            return ra.refresh_pairing(preset);
        }
        if !self.remote_enabled.load(Ordering::SeqCst) {
            return Ok(json!({ "status": "disabled" }));
        }
        self.mint_remote_access_pairing(preset)?;
        self.pairing_info_json()
    }

    fn set_remote_access_enabled(&self, enabled: bool) -> Result<Value, ServiceRpcError> {
        if let Some(ra) = &self.remote_access {
            return ra.set_enabled(enabled);
        }
        self.remote_enabled.store(enabled, Ordering::SeqCst);
        if !enabled {
            *self
                .pairing
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        }
        self.pairing_info_json()
    }

    fn set_remote_access_lan_enabled(&self, enabled: bool) -> Result<Value, ServiceRpcError> {
        if let Some(ra) = &self.remote_access {
            return ra.set_lan_enabled(enabled);
        }
        self.lan_enabled.store(enabled, Ordering::SeqCst);
        self.pairing_info_json()
    }

    fn get_remote_access_tailscale_status(&self) -> Result<Value, ServiceRpcError> {
        if let Some(ra) = &self.remote_access {
            return ra.get_tailscale_status();
        }
        let enabled = self.tailscale_https_enabled.load(Ordering::SeqCst);
        Ok(json!({
            "enabled": enabled,
            "daemon": "not-running",
            "serveActive": false,
        }))
    }

    fn set_remote_access_tailscale_https(&self, enabled: bool) -> Result<Value, ServiceRpcError> {
        if let Some(ra) = &self.remote_access {
            return ra.set_tailscale_https(enabled);
        }
        self.tailscale_https_enabled
            .store(enabled, Ordering::SeqCst);
        self.pairing_info_json()
    }

    fn start_tailscale(&self) -> Result<Value, ServiceRpcError> {
        if let Some(ra) = &self.remote_access {
            return ra.start_tailscale();
        }
        let reply =
            crate::managed_supervisor::tailscale::dispatch(&json!({ "action": "launchGui" }))
                .map_err(ServiceRpcError::Failed)?;
        match reply {
            poracode_hostdb_writer::stdio::HostReply::Ready(val) => Ok(val),
            poracode_hostdb_writer::stdio::HostReply::Read(work)
            | poracode_hostdb_writer::stdio::HostReply::Join(work) => {
                let raw = work().map_err(ServiceRpcError::Failed)?;
                let ok = raw.get("code").and_then(Value::as_i64) == Some(0)
                    && raw.get("notFound").and_then(Value::as_bool) != Some(true);
                let message = raw
                    .get("spawnError")
                    .or_else(|| raw.get("stderr"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                Ok(match message {
                    Some(msg) if !ok => json!({ "ok": false, "message": msg }),
                    _ => json!({ "ok": ok }),
                })
            }
        }
    }

    fn set_remote_access_advertised_url(&self, url: &str) -> Result<Value, ServiceRpcError> {
        if let Some(ra) = &self.remote_access {
            return ra.set_advertised_url(url);
        }
        *self
            .advertised_url
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = if url.trim().is_empty() {
            None
        } else {
            Some(url.trim().to_owned())
        };
        self.pairing_info_json()
    }

    fn revoke_remote_access_session(&self, session_id: &str) -> Result<Value, ServiceRpcError> {
        if let Some(ra) = &self.remote_access {
            return ra.revoke_session(session_id);
        }
        self.support.revoke_remote_access_session(session_id)
    }

    fn publish_remote_git_summaries(&self, summaries: &Value) -> Result<(), ServiceRpcError> {
        self.support.publish_remote_git_summaries(summaries)
    }

    fn get_automations_snapshot(&self, query: &Value) -> Result<Value, ServiceRpcError> {
        self.support.get_automations_snapshot(query)
    }

    fn get_schedule_run_inbox(&self, query: &Value) -> Result<Value, ServiceRpcError> {
        self.support.get_schedule_run_inbox(query)
    }

    fn update_schedule_run_state(&self, payload: &Value) -> Result<Value, ServiceRpcError> {
        self.support.update_schedule_run_state(payload)
    }

    fn cancel_schedule_run(&self, id: &str) -> Result<Value, ServiceRpcError> {
        self.durable
            .cancel_schedule_run(id)
            .map(Value::Bool)
            .map_err(ServiceRpcError::Failed)
    }

    fn get_schedules(&self) -> Result<Value, ServiceRpcError> {
        self.support.get_schedules()
    }

    fn create_schedule(&self, input: &Value) -> Result<Value, ServiceRpcError> {
        let Some(mut obj) = input.as_object().cloned() else {
            return Err(ServiceRpcError::InvalidPayload(
                "schedule payload must be an object".into(),
            ));
        };
        if obj
            .get("id")
            .and_then(Value::as_str)
            .is_none_or(|s| s.trim().is_empty())
        {
            obj.insert(
                "id".to_owned(),
                json!(format!("sched_{}", uuid::Uuid::new_v4())),
            );
        }
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX));
        let now_iso = crate::durable::format_iso_ms(now);
        if obj.get("createdAt").is_none_or(Value::is_null) {
            obj.insert("createdAt".to_owned(), json!(now_iso));
        }
        if obj.get("updatedAt").is_none_or(Value::is_null) {
            obj.insert("updatedAt".to_owned(), json!(now_iso));
        }
        if obj.get("lastStatus").is_none_or(Value::is_null) {
            obj.insert("lastStatus".to_owned(), json!("never"));
        }
        if obj.get("nextRunAt").is_none_or(Value::is_null) {
            let next = crate::durable::compute_next_run_iso(&Value::Object(obj.clone()), now);
            obj.insert("nextRunAt".to_owned(), next);
        }
        let stored = self
            .support
            .db
            .upsert_schedule(&Value::Object(obj), &self.support.events)
            .map_err(ServiceRpcError::Failed)?;
        self.support
            .events
            .publish(json!({ "type": "schedule-updated", "schedule": stored }));
        Ok(stored)
    }

    fn update_schedule(&self, id: &str, task: &Value) -> Result<Value, ServiceRpcError> {
        let Some(mut obj) = task.as_object().cloned() else {
            return Err(ServiceRpcError::InvalidPayload(
                "schedule update payload must be an object".into(),
            ));
        };
        obj.insert("id".to_owned(), json!(id));
        let existing = self.support.db.schedules().ok().and_then(|val| {
            val.get("schedules")
                .and_then(Value::as_array)
                .and_then(|arr| {
                    arr.iter()
                        .find(|s| s.get("id").and_then(Value::as_str) == Some(id))
                        .cloned()
                })
        });
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX));
        let now_iso = crate::durable::format_iso_ms(now);
        if obj.get("createdAt").is_none_or(Value::is_null) {
            let created = existing
                .as_ref()
                .and_then(|e| e.get("createdAt"))
                .filter(|v| !v.is_null())
                .cloned()
                .unwrap_or_else(|| json!(now_iso));
            obj.insert("createdAt".to_owned(), created);
        }
        obj.insert("updatedAt".to_owned(), json!(now_iso));
        if obj.get("lastStatus").is_none_or(Value::is_null) {
            let status = existing
                .as_ref()
                .and_then(|e| e.get("lastStatus"))
                .filter(|v| v.as_str().is_some_and(|s| !s.is_empty()))
                .cloned()
                .unwrap_or_else(|| json!("never"));
            obj.insert("lastStatus".to_owned(), status);
        }
        for field in [
            "lastRunAt",
            "lastCompletedAt",
            "lastResult",
            "lastError",
            "iterationCount",
        ] {
            if !obj.contains_key(field)
                && let Some(val) = existing.as_ref().and_then(|e| e.get(field))
            {
                obj.insert(field.to_owned(), val.clone());
            }
        }
        if obj.get("nextRunAt").is_none_or(Value::is_null) {
            let enabled = obj.get("enabled").and_then(Value::as_bool).unwrap_or(true);
            let next = if !enabled {
                Value::Null
            } else {
                existing
                    .as_ref()
                    .and_then(|e| e.get("nextRunAt"))
                    .filter(|v| !v.is_null())
                    .cloned()
                    .unwrap_or_else(|| {
                        crate::durable::compute_next_run_iso(&Value::Object(obj.clone()), now)
                    })
            };
            obj.insert("nextRunAt".to_owned(), next);
        }
        let stored = self
            .support
            .db
            .upsert_schedule(&Value::Object(obj), &self.support.events)
            .map_err(ServiceRpcError::Failed)?;
        self.support
            .events
            .publish(json!({ "type": "schedule-updated", "schedule": stored }));
        Ok(stored)
    }

    fn delete_schedule(&self, id: &str) -> Result<(), ServiceRpcError> {
        self.support
            .db
            .delete_schedule(id, &self.support.events)
            .map(|_| ())
            .map_err(ServiceRpcError::Failed)
    }

    fn run_schedule_now(&self, id: &str) -> Result<Value, ServiceRpcError> {
        let outcome = self
            .durable
            .run_schedule_now(id)
            .map_err(ServiceRpcError::Failed)?;
        Ok(outcome.get("schedule").cloned().unwrap_or(outcome))
    }

    fn get_pr_watch(&self, project_id: &str, pr_number: i64) -> Result<Value, ServiceRpcError> {
        self.support.get_pr_watch(project_id, pr_number)
    }

    fn check_pr_watch(&self, project_id: &str, pr_number: i64) -> Result<(), ServiceRpcError> {
        self.durable
            .check_pr_watch(project_id, pr_number)
            .map_err(ServiceRpcError::Failed)
    }

    fn upsert_pr_watch(&self, input: &Value) -> Result<Value, ServiceRpcError> {
        self.support
            .db
            .upsert_pr_watch(input, &self.support.events)
            .map_err(ServiceRpcError::Failed)
    }

    fn upsert_forge_pr_watch(&self, input: &Value) -> Result<Value, ServiceRpcError> {
        self.support
            .db
            .upsert_pr_watch(input, &self.support.events)
            .map_err(ServiceRpcError::Failed)
    }

    fn delete_pr_watch(&self, project_id: &str, pr_number: i64) -> Result<(), ServiceRpcError> {
        self.support.delete_pr_watch(project_id, pr_number)
    }

    fn sync_pr_watch_agent(&self, payload: &Value) -> Result<(), ServiceRpcError> {
        let project_id = payload
            .get("projectId")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| ServiceRpcError::InvalidPayload("projectId is required".into()))?;
        let agent_kind = payload
            .get("agentKind")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| ServiceRpcError::InvalidPayload("agentKind is required".into()))?;
        let config = payload
            .get("config")
            .filter(|v| v.is_object())
            .ok_or_else(|| ServiceRpcError::InvalidPayload("config object is required".into()))?;
        self.support
            .db
            .sync_pr_watch_agent(project_id, agent_kind, config, &self.support.events)
            .map(|_| ())
            .map_err(ServiceRpcError::Failed)
    }

    fn get_profile_core_stats(&self, request: &Value) -> Result<Value, ServiceRpcError> {
        self.support.get_profile_core_stats(request)
    }

    fn get_profile_token_stats(&self, request: &Value) -> Result<Value, ServiceRpcError> {
        self.support.get_profile_token_stats(request)
    }

    fn get_profile_devices(&self) -> Result<Value, ServiceRpcError> {
        crate::profile_service::get_profile_devices(&self.support.db)
            .map_err(ServiceRpcError::Failed)
    }

    fn get_profile_identity(&self) -> Result<Value, ServiceRpcError> {
        self.support.get_profile_identity()
    }

    fn set_profile_identity(&self, identity: &Value) -> Result<Value, ServiceRpcError> {
        crate::profile_service::set_profile_identity(&self.support.db, identity)
            .map_err(ServiceRpcError::Failed)
    }

    fn update_status_changed(&self, status: Option<&Value>) -> Result<(), ServiceRpcError> {
        self.support.update_status_changed(status)
    }

    fn set_renderer_window_present(&self, present: bool) -> Result<(), ServiceRpcError> {
        self.support.set_renderer_window_present(present)
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    struct RecordingContext {
        calls: Mutex<Vec<(String, Value)>>,
    }

    impl RecordingContext {
        fn new() -> Self {
            Self {
                calls: Mutex::new(Vec::new()),
            }
        }

        fn record(&self, method: &str, arg: Value) -> Value {
            self.calls
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .push((method.to_owned(), arg));
            json!({ "called": method })
        }

        fn recorded_names(&self) -> Vec<String> {
            self.calls
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .iter()
                .map(|(name, _)| name.clone())
                .collect()
        }
    }

    impl DesktopHostContext for RecordingContext {
        fn get_shared_settings(&self) -> Result<Value, ServiceRpcError> {
            Ok(self.record("getSharedSettings", json!({})))
        }
        fn set_shared_settings(&self, payload: &Value) -> Result<Value, ServiceRpcError> {
            Ok(self.record("setSharedSettings", payload.clone()))
        }
        fn settings_transaction_mutate(&self, payload: &Value) -> Result<Value, ServiceRpcError> {
            Ok(self.record("settingsTransactionMutate", payload.clone()))
        }
        fn settings_transaction_snapshot(&self) -> Result<Value, ServiceRpcError> {
            Ok(self.record("settingsTransactionSnapshot", json!({})))
        }
        fn set_agent_secret_setting(&self, payload: &Value) -> Result<Value, ServiceRpcError> {
            Ok(self.record("setAgentSecretSetting", payload.clone()))
        }
        fn remove_crossagent_routing_override(
            &self,
            payload: &Value,
        ) -> Result<Value, ServiceRpcError> {
            Ok(self.record("removeCrossagentRoutingOverride", payload.clone()))
        }
        fn remove_crossagent_memory_entry(
            &self,
            payload: &Value,
        ) -> Result<Value, ServiceRpcError> {
            Ok(self.record("removeCrossagentMemoryEntry", payload.clone()))
        }
        fn update_crossagent_memory_entry_tags(
            &self,
            payload: &Value,
        ) -> Result<Value, ServiceRpcError> {
            Ok(self.record("updateCrossagentMemoryEntryTags", payload.clone()))
        }
        fn set_profile_environment(&self, payload: &Value) -> Result<Value, ServiceRpcError> {
            Ok(self.record("setProfileEnvironment", payload.clone()))
        }
        fn create_profile(&self, payload: &Value) -> Result<Value, ServiceRpcError> {
            Ok(self.record("createProfile", payload.clone()))
        }
        fn get_remote_access_pairing(&self) -> Result<Value, ServiceRpcError> {
            Ok(self.record("getRemoteAccessPairing", json!({})))
        }
        fn get_managed_loopback_bootstrap(
            &self,
            browser_extension: bool,
        ) -> Result<Value, ServiceRpcError> {
            Ok(self.record(
                "getManagedLoopbackBootstrap",
                json!({ "browserExtension": browser_extension }),
            ))
        }
        fn refresh_remote_access_pairing(
            &self,
            preset: Option<&str>,
        ) -> Result<Value, ServiceRpcError> {
            Ok(self.record("refreshRemoteAccessPairing", json!({ "preset": preset })))
        }
        fn set_remote_access_enabled(&self, enabled: bool) -> Result<Value, ServiceRpcError> {
            Ok(self.record("setRemoteAccessEnabled", json!({ "enabled": enabled })))
        }
        fn set_remote_access_lan_enabled(&self, enabled: bool) -> Result<Value, ServiceRpcError> {
            Ok(self.record("setRemoteAccessLanEnabled", json!({ "enabled": enabled })))
        }
        fn get_remote_access_tailscale_status(&self) -> Result<Value, ServiceRpcError> {
            Ok(self.record("getRemoteAccessTailscaleStatus", json!({})))
        }
        fn set_remote_access_tailscale_https(
            &self,
            enabled: bool,
        ) -> Result<Value, ServiceRpcError> {
            Ok(self.record(
                "setRemoteAccessTailscaleHttps",
                json!({ "enabled": enabled }),
            ))
        }
        fn start_tailscale(&self) -> Result<Value, ServiceRpcError> {
            Ok(self.record("startTailscale", json!({})))
        }
        fn set_remote_access_advertised_url(&self, url: &str) -> Result<Value, ServiceRpcError> {
            Ok(self.record("setRemoteAccessAdvertisedUrl", json!({ "url": url })))
        }
        fn revoke_remote_access_session(&self, session_id: &str) -> Result<Value, ServiceRpcError> {
            Ok(self.record(
                "revokeRemoteAccessSession",
                json!({ "sessionId": session_id }),
            ))
        }
        fn publish_remote_git_summaries(&self, summaries: &Value) -> Result<(), ServiceRpcError> {
            self.record("publishRemoteGitSummaries", summaries.clone());
            Ok(())
        }
        fn get_automations_snapshot(&self, query: &Value) -> Result<Value, ServiceRpcError> {
            Ok(self.record("getAutomationsSnapshot", query.clone()))
        }
        fn get_schedule_run_inbox(&self, query: &Value) -> Result<Value, ServiceRpcError> {
            Ok(self.record("getScheduleRunInbox", query.clone()))
        }
        fn update_schedule_run_state(&self, payload: &Value) -> Result<Value, ServiceRpcError> {
            Ok(self.record("updateScheduleRunState", payload.clone()))
        }
        fn cancel_schedule_run(&self, id: &str) -> Result<Value, ServiceRpcError> {
            Ok(self.record("cancelScheduleRun", json!({ "id": id })))
        }
        fn get_schedules(&self) -> Result<Value, ServiceRpcError> {
            Ok(self.record("getSchedules", json!({})))
        }
        fn create_schedule(&self, input: &Value) -> Result<Value, ServiceRpcError> {
            Ok(self.record("createSchedule", input.clone()))
        }
        fn update_schedule(&self, id: &str, task: &Value) -> Result<Value, ServiceRpcError> {
            Ok(self.record("updateSchedule", json!({ "id": id, "task": task })))
        }
        fn delete_schedule(&self, id: &str) -> Result<(), ServiceRpcError> {
            self.record("deleteSchedule", json!({ "id": id }));
            Ok(())
        }
        fn run_schedule_now(&self, id: &str) -> Result<Value, ServiceRpcError> {
            Ok(self.record("runScheduleNow", json!({ "id": id })))
        }
        fn get_pr_watch(&self, project_id: &str, pr_number: i64) -> Result<Value, ServiceRpcError> {
            Ok(self.record(
                "getPrWatch",
                json!({ "projectId": project_id, "prNumber": pr_number }),
            ))
        }
        fn check_pr_watch(&self, project_id: &str, pr_number: i64) -> Result<(), ServiceRpcError> {
            self.record(
                "checkPrWatch",
                json!({ "projectId": project_id, "prNumber": pr_number }),
            );
            Ok(())
        }
        fn upsert_pr_watch(&self, input: &Value) -> Result<Value, ServiceRpcError> {
            Ok(self.record("upsertPrWatch", input.clone()))
        }
        fn upsert_forge_pr_watch(&self, input: &Value) -> Result<Value, ServiceRpcError> {
            Ok(self.record("upsertForgePrWatch", input.clone()))
        }
        fn delete_pr_watch(&self, project_id: &str, pr_number: i64) -> Result<(), ServiceRpcError> {
            self.record(
                "deletePrWatch",
                json!({ "projectId": project_id, "prNumber": pr_number }),
            );
            Ok(())
        }
        fn sync_pr_watch_agent(&self, payload: &Value) -> Result<(), ServiceRpcError> {
            self.record("syncPrWatchAgent", payload.clone());
            Ok(())
        }
        fn get_profile_core_stats(&self, request: &Value) -> Result<Value, ServiceRpcError> {
            Ok(self.record("getProfileCoreStats", request.clone()))
        }
        fn get_profile_token_stats(&self, request: &Value) -> Result<Value, ServiceRpcError> {
            Ok(self.record("getProfileTokenStats", request.clone()))
        }
        fn get_profile_devices(&self) -> Result<Value, ServiceRpcError> {
            Ok(self.record("getProfileDevices", json!({})))
        }
        fn get_profile_identity(&self) -> Result<Value, ServiceRpcError> {
            Ok(self.record("getProfileIdentity", json!({})))
        }
        fn set_profile_identity(&self, identity: &Value) -> Result<Value, ServiceRpcError> {
            Ok(self.record("setProfileIdentity", identity.clone()))
        }
        fn update_status_changed(&self, status: Option<&Value>) -> Result<(), ServiceRpcError> {
            self.record("updateStatusChanged", json!({ "status": status }));
            Ok(())
        }
        fn set_renderer_window_present(&self, present: bool) -> Result<(), ServiceRpcError> {
            self.record("setRendererWindowPresent", json!({ "present": present }));
            Ok(())
        }
        fn ssh_discover_hosts(&self) -> Result<Value, ServiceRpcError> {
            Ok(self.record("sshDiscoverHosts", json!({})))
        }
        fn ssh_connect(&self, payload: &Value) -> Result<Value, ServiceRpcError> {
            Ok(self.record("sshConnect", payload.clone()))
        }
        fn ssh_disconnect(&self, connection_id: &str) -> Result<(), ServiceRpcError> {
            self.record("sshDisconnect", json!({ "connectionId": connection_id }));
            Ok(())
        }
        fn interrupt_computer_use(&self, thread_ids: &[String]) -> Result<(), ServiceRpcError> {
            self.record("interruptComputerUse", json!({ "threadIds": thread_ids }));
            Ok(())
        }
        fn get_locked_computer_use_status(&self) -> Result<Value, ServiceRpcError> {
            Ok(self.record("getLockedComputerUseStatus", json!({})))
        }
        fn prepare_locked_computer_use_uninstall(&self) -> Result<Value, ServiceRpcError> {
            Ok(self.record("prepareLockedComputerUseUninstall", json!({})))
        }
        fn refresh_locked_computer_use_status(&self) -> Result<Value, ServiceRpcError> {
            Ok(self.record("refreshLockedComputerUseStatus", json!({})))
        }
    }

    #[test]
    fn service_procedure_lists_are_complete_and_unique() {
        assert_eq!(BACKEND_SETTINGS_PROCEDURE_NAMES.len(), 10);
        assert_eq!(BACKEND_SERVICE_PROCEDURE_NAMES.len(), 50);
        let unique: HashSet<&str> = BACKEND_SERVICE_PROCEDURE_NAMES.iter().copied().collect();
        assert_eq!(unique.len(), 50);
        for name in BACKEND_SETTINGS_PROCEDURE_NAMES {
            assert!(is_backend_settings_procedure(name));
            assert!(is_backend_service_procedure(name));
        }
    }

    #[test]
    fn dispatches_all_service_rpcs_with_validation() {
        let ctx = RecordingContext::new();
        let payloads: Vec<(&str, Value)> = vec![
            ("getSharedSettings", json!({})),
            ("setSharedSettings", json!({ "theme": "dark" })),
            ("settingsTransactionMutate", json!({ "ops": [] })),
            ("settingsTransactionSnapshot", json!({})),
            (
                "setAgentSecretSetting",
                json!({ "agentKind": "claude", "key": "k", "value": "v" }),
            ),
            (
                "removeCrossagentRoutingOverride",
                json!({ "tags": ["rust"] }),
            ),
            (
                "removeCrossagentMemoryEntry",
                json!({ "entry": { "id": "e1" } }),
            ),
            (
                "updateCrossagentMemoryEntryTags",
                json!({ "entry": { "id": "e1" }, "tags": ["a"] }),
            ),
            (
                "setProfileEnvironment",
                json!({ "instanceId": "i1", "env": {} }),
            ),
            ("createProfile", json!({ "id": "p1" })),
            ("getRemoteAccessPairing", json!({})),
            (
                "getManagedLoopbackBootstrap",
                json!({ "browserExtension": true }),
            ),
            ("refreshRemoteAccessPairing", json!({ "preset": "viewer" })),
            ("setRemoteAccessEnabled", json!({ "enabled": true })),
            ("setRemoteAccessLanEnabled", json!({ "enabled": false })),
            ("getRemoteAccessTailscaleStatus", json!({})),
            ("setRemoteAccessTailscaleHttps", json!({ "enabled": true })),
            ("startTailscale", json!({})),
            (
                "setRemoteAccessAdvertisedUrl",
                json!({ "url": "https://example.ts.net" }),
            ),
            ("revokeRemoteAccessSession", json!({ "sessionId": "s1" })),
            ("publishRemoteGitSummaries", json!({ "summaries": {} })),
            ("getAutomationsSnapshot", json!({ "filter": "unread" })),
            ("getScheduleRunInbox", json!({ "filter": "all" })),
            (
                "updateScheduleRunState",
                json!({ "id": "r1", "unread": false }),
            ),
            ("cancelScheduleRun", json!({ "id": "r1" })),
            ("getSchedules", json!({})),
            ("createSchedule", json!({ "name": "Daily" })),
            (
                "updateSchedule",
                json!({ "id": "s1", "task": { "name": "Daily" } }),
            ),
            ("deleteSchedule", json!({ "id": "s1" })),
            ("runScheduleNow", json!({ "id": "s1" })),
            ("getPrWatch", json!({ "projectId": "p1", "prNumber": 42 })),
            ("checkPrWatch", json!({ "projectId": "p1", "prNumber": 42 })),
            (
                "upsertPrWatch",
                json!({ "projectId": "p1", "prNumber": 42 }),
            ),
            (
                "upsertForgePrWatch",
                json!({ "projectId": "p1", "prNumber": 42 }),
            ),
            (
                "deletePrWatch",
                json!({ "projectId": "p1", "prNumber": 42 }),
            ),
            (
                "syncPrWatchAgent",
                json!({ "projectId": "p1", "prNumber": 42 }),
            ),
            (
                "getProfileCoreStats",
                json!({ "utcOffsetMinutes": 0, "window": "all", "scope": "all" }),
            ),
            (
                "getProfileTokenStats",
                json!({ "utcOffsetMinutes": 0, "window": "all", "scope": "all" }),
            ),
            ("getProfileDevices", json!({})),
            ("getProfileIdentity", json!({})),
            ("setProfileIdentity", json!({ "displayName": "Alice" })),
            (
                "updateStatusChanged",
                json!({ "status": { "type": "idle" } }),
            ),
            ("setRendererWindowPresent", json!({ "present": true })),
            ("sshDiscoverHosts", json!({})),
            (
                "sshConnect",
                json!({
                    "connection": {
                        "id": "1a2f655a-e274-4213-9a2b-029f29062fd7",
                        "target": "user@host"
                    }
                }),
            ),
            (
                "sshDisconnect",
                json!({ "connectionId": "1a2f655a-e274-4213-9a2b-029f29062fd7" }),
            ),
            ("interruptComputerUse", json!({ "threadIds": ["t1"] })),
            ("getLockedComputerUseStatus", json!({})),
            ("prepareLockedComputerUseUninstall", json!({})),
            ("refreshLockedComputerUseStatus", json!({})),
        ];
        assert_eq!(payloads.len(), BACKEND_SERVICE_PROCEDURE_NAMES.len());

        for (name, payload) in &payloads {
            dispatch_service_rpc(&ctx, name, payload).expect("service rpc should succeed");
        }
        let recorded = ctx.recorded_names();
        assert_eq!(recorded.len(), 50);
        for (index, (name, _)) in payloads.iter().enumerate() {
            assert_eq!(recorded[index], *name);
        }

        // Validation errors.
        assert!(matches!(
            dispatch_service_rpc(&ctx, "unknownServiceOp", &json!({})),
            Err(ServiceRpcError::UnknownProcedure(_))
        ));
        assert!(matches!(
            dispatch_service_rpc(&ctx, "setRemoteAccessEnabled", &json!({ "enabled": "yes" })),
            Err(ServiceRpcError::InvalidPayload(_))
        ));
        assert!(matches!(
            dispatch_service_rpc(
                &ctx,
                "refreshRemoteAccessPairing",
                &json!({ "preset": "admin" })
            ),
            Err(ServiceRpcError::InvalidPayload(_))
        ));
        assert!(matches!(
            dispatch_service_rpc(
                &ctx,
                "getPrWatch",
                &json!({ "projectId": "p1", "prNumber": 0 })
            ),
            Err(ServiceRpcError::InvalidPayload(_))
        ));
    }

    #[test]
    fn embedded_service_support_handles_settings_auth_and_presence() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
        let auth = Arc::new(AuthStore::open(&dir.path().join("remote-access-auth.json")));
        let events = Arc::new(EventBus::new());
        let support = EmbeddedServiceSupport::new(dir.path().to_path_buf(), db, auth, events);

        let updated = support
            .set_shared_settings(&json!({ "themeMode": "dark" }))
            .expect("set shared settings");
        assert_eq!(updated["themeMode"], "dark");
        let read = support.get_shared_settings().expect("get shared settings");
        assert_eq!(read["themeMode"], "dark");

        support
            .publish_remote_git_summaries(&json!({ "p1": { "branch": "main" } }))
            .expect("publish git summaries");
        assert_eq!(
            support.git_summaries_for(&["p1", "missing"]),
            Some(json!({ "p1": { "branch": "main" } }))
        );
        support
            .set_renderer_window_present(false)
            .expect("clear window present");
        assert!(!support.renderer_window_present());
        assert!(support.git_summaries_for(&["p1"]).is_none());

        let revoked = support
            .revoke_remote_access_session("missing-session")
            .expect("revoke");
        assert_eq!(revoked["revoked"], false);
    }

    #[test]
    fn get_managed_loopback_bootstrap_returns_unconsumed_pairing_url() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("profile.host-v1");
        std::fs::create_dir_all(&root).expect("create host-v1 dir");
        let lease = crate::ownership::OwnerLease::acquire(&root).expect("acquire lease");
        let custody = lease.custody();
        let db_path = root.join("state.sqlite");
        let db = Arc::new(EmbeddedDb::open(&db_path).expect("db"));
        let auth = Arc::new(AuthStore::open(&root.join("remote-access-auth.json")));
        let events = Arc::new(EventBus::new());
        let support = Arc::new(EmbeddedServiceSupport::new(
            root.clone(),
            Arc::clone(&db),
            Arc::clone(&auth),
            Arc::clone(&events),
        ));
        let settings =
            Arc::new(crate::settings_authority::SettingsAuthority::open(&root).expect("settings"));
        let durable = Arc::new(crate::durable::DurableServices::new(
            crate::durable::DurableConfig {
                base_dir: root.clone(),
                database_path: db_path,
                host_id: "host-1".to_owned(),
                owner_generation: lease.generation().to_owned(),
                profile_namespace: "profile".to_owned(),
                mode: "desktop".to_owned(),
                app_version: "1.0.0".to_owned(),
                http_base_url: None,
                ws_base_url: None,
                build: crate::durable::HostBuildIdentity {
                    version: "1.0.0".to_owned(),
                    source_revision: None,
                    entrypoint_sha256: None,
                    root: root.to_string_lossy().into_owned(),
                    layout_kind: "prefix".to_owned(),
                },
                staging: false,
            },
            custody,
            db,
            events,
        ));
        let ctx = HostdServiceContext::new(support, settings, durable);

        // Without a bound listener address, bootstrap returns null.
        assert_eq!(
            ctx.get_managed_loopback_bootstrap(false)
                .expect("bootstrap without listener"),
            Value::Null
        );

        let addr: std::net::SocketAddr = "127.0.0.1:49215".parse().expect("loopback addr");
        ctx.set_listen_addr(addr);
        let bootstrap = ctx
            .get_managed_loopback_bootstrap(false)
            .expect("bootstrap with listener");
        assert_eq!(bootstrap["endpoint"], "http://127.0.0.1:49215/");
        let pairing_url = bootstrap["pairingUrl"].as_str().expect("pairingUrl string");
        let token = pairing_url
            .strip_prefix("http://127.0.0.1:49215/#token=")
            .expect("canonical #token= fragment");
        let exchanged = auth
            .exchange_pairing(token, None, None)
            .expect("pairing token must remain unconsumed for renderer exchange");
        assert!(exchanged["accessToken"].as_str().is_some());
        drop(ctx);
        let mut lease = lease;
        lease.release();
    }

    #[test]
    fn remote_access_pairing_transitions_disabled_starting_ready_with_wire_schema() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("profile.host-v1");
        std::fs::create_dir_all(&root).expect("create host-v1 dir");
        let lease = crate::ownership::OwnerLease::acquire(&root).expect("acquire lease");
        let custody = lease.custody();
        let db_path = root.join("state.sqlite");
        let db = Arc::new(EmbeddedDb::open(&db_path).expect("db"));
        let auth = Arc::new(AuthStore::open(&root.join("remote-access-auth.json")));
        let events = Arc::new(EventBus::new());
        let support = Arc::new(EmbeddedServiceSupport::new(
            root.clone(),
            Arc::clone(&db),
            Arc::clone(&auth),
            Arc::clone(&events),
        ));
        let settings =
            Arc::new(crate::settings_authority::SettingsAuthority::open(&root).expect("settings"));
        let durable = Arc::new(crate::durable::DurableServices::new(
            crate::durable::DurableConfig {
                base_dir: root.clone(),
                database_path: db_path,
                host_id: "host-1".to_owned(),
                owner_generation: lease.generation().to_owned(),
                profile_namespace: "profile".to_owned(),
                mode: "desktop".to_owned(),
                app_version: "1.0.0".to_owned(),
                http_base_url: None,
                ws_base_url: None,
                build: crate::durable::HostBuildIdentity {
                    version: "1.0.0".to_owned(),
                    source_revision: None,
                    entrypoint_sha256: None,
                    root: root.to_string_lossy().into_owned(),
                    layout_kind: "prefix".to_owned(),
                },
                staging: false,
            },
            custody,
            db,
            events,
        ));
        let ctx = HostdServiceContext::new(support, settings, durable);

        assert_eq!(
            ctx.get_remote_access_pairing().expect("disabled pairing"),
            json!({ "status": "disabled" })
        );
        assert_eq!(
            ctx.set_remote_access_enabled(true)
                .expect("starting pairing without listener"),
            json!({ "status": "starting" })
        );

        let addr: std::net::SocketAddr = "127.0.0.1:49216".parse().expect("loopback addr");
        ctx.set_listen_addr(addr);
        let ready = ctx
            .refresh_remote_access_pairing(None)
            .expect("ready pairing with listener");
        assert_eq!(ready["status"], "ready");
        assert_eq!(ready["httpBaseUrl"], "http://127.0.0.1:49216");
        assert_eq!(ready["localHttpBaseUrl"], "http://127.0.0.1:49216");
        assert_eq!(ready["loopbackHttpBaseUrl"], "http://127.0.0.1:49216");
        assert_eq!(ready["wsBaseUrl"], "ws://127.0.0.1:49216");
        let pairing_url = ready["pairingUrl"].as_str().expect("pairingUrl string");
        assert!(pairing_url.starts_with("http://127.0.0.1:49216/#token="));
        assert!(ready["pairingExpiresAt"].as_str().is_some());
        assert!(ready["sessions"].is_array());

        assert_eq!(
            ctx.set_remote_access_enabled(false)
                .expect("disable pairing"),
            json!({ "status": "disabled" })
        );

        drop(ctx);
        let mut lease = lease;
        lease.release();
    }

    #[test]
    fn remove_crossagent_routing_override_deletes_matching_tag_set_and_returns_array() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let root = tmp.path().join("profile.host-v1");
        std::fs::create_dir_all(&root).expect("mkdir");
        let lease = crate::ownership::OwnerLease::acquire(&root).expect("acquire lease");
        let custody = lease.custody();
        let db_path = root.join("state.sqlite");
        let db = Arc::new(EmbeddedDb::open(&db_path).expect("open db"));
        let auth = Arc::new(AuthStore::open(&root.join("remote-access-auth.json")));
        let events = Arc::new(EventBus::new());
        let support = Arc::new(EmbeddedServiceSupport::new(
            root.clone(),
            Arc::clone(&db),
            auth,
            Arc::clone(&events),
        ));
        std::fs::write(
            root.join("settings.json"),
            serde_json::to_string(&json!({
                "$poracodeSettingsVersion": 4,
                "computerUseLockedUse": true,
                "computerUseLockedUseDimDisplay": false,
                "crossagentRoutingOverrides": [
                    { "tags": ["backend", "review"], "agentKind": "claude", "modelId": "sonnet", "updatedAt": 1 },
                    { "tags": ["frontend"], "agentKind": "codex", "modelId": "gpt-5", "updatedAt": 2 }
                ]
            }))
            .expect("serialize"),
        )
        .expect("write settings");
        let settings =
            Arc::new(crate::settings_authority::SettingsAuthority::open(&root).expect("settings"));
        let durable = Arc::new(crate::durable::DurableServices::new(
            crate::durable::DurableConfig {
                base_dir: root.clone(),
                database_path: db_path,
                host_id: "host-1".to_owned(),
                owner_generation: lease.generation().to_owned(),
                profile_namespace: "profile".to_owned(),
                mode: "desktop".to_owned(),
                app_version: "2.0.0".to_owned(),
                http_base_url: None,
                ws_base_url: None,
                build: crate::durable::HostBuildIdentity {
                    version: "2.0.0".to_owned(),
                    source_revision: None,
                    entrypoint_sha256: None,
                    root: root.to_string_lossy().into_owned(),
                    layout_kind: "prefix".to_owned(),
                },
                staging: false,
            },
            custody,
            db,
            events,
        ));
        let ctx = HostdServiceContext::new(support, settings.clone(), durable);
        assert_eq!(
            ctx.get_locked_use_flags().expect("locked use flags"),
            Some((true, false))
        );

        let result = dispatch_service_rpc(
            &ctx,
            "removeCrossagentRoutingOverride",
            &json!({ "tags": ["Review", "backend"] }),
        )
        .expect("removeCrossagentRoutingOverride");
        assert_eq!(
            result,
            json!([{ "tags": ["frontend"], "agentKind": "codex", "modelId": "gpt-5", "updatedAt": 2 }])
        );

        let persisted = settings.read_full().expect("read_full");
        assert_eq!(
            persisted.settings.get("crossagentRoutingOverrides"),
            Some(&json!([
                { "tags": ["frontend"], "agentKind": "codex", "modelId": "gpt-5", "updatedAt": 2 }
            ]))
        );

        drop(ctx);
        let mut lease = lease;
        lease.release();
    }
}
