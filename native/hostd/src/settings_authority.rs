#![allow(clippy::result_large_err)]
//! Transactional host-owned `SettingsAuthority` for `<root>/settings.json`.
//!
//! Mirrors `src/backend/settings/SettingsAuthority.ts`,
//! `settingsSubjects.ts`, `settingsDocument.ts`, and `settingsCompatWrites.ts`:
//! - Preserves `SETTINGS_DOCUMENT_VERSION` compatibility (V3 / V4 / V5 / V6) and
//!   stamps `$poracodeSettingsVersion` + `threadDocksOrder` disk compatibility
//!   forms identically to the TypeScript authority.
//! - Maintains per-subject content-hash revisions (`missing` / `s1:<sha256>`)
//!   and monotonic per-subject revision counters.
//! - Enforces the telemetry consent invariant (`privacy` writes are forbidden
//!   when `allow_privacy_write = false`).
//! - Performs mutex-serialized transactions with atomic temp-file + fsync +
//!   rename persistence and emits structured `settings-changed` and
//!   `settings-subject-changed` events for [`crate::events::EventBus`].

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::events::EventBus;

/// Highest document version stamped by this authority (the `changes` dock moved
/// out of its default slot right before `info`).
pub const SETTINGS_DOCUMENT_VERSION: u64 = 6;
/// Document version stamped when split agent docks moved out of their default slots.
pub const SETTINGS_DOCUMENT_SPLIT_DOCKS_VERSION: u64 = 5;
/// Document version stamped when saved crews exceed pre-v16 limits.
pub const SETTINGS_DOCUMENT_CREWS_VERSION: u64 = 4;
/// Base document version stamped for V3-compatible settings documents.
pub const SETTINGS_DOCUMENT_BASE_VERSION: u64 = 3;
/// Disk property holding the settings document format version.
pub const SETTINGS_DOCUMENT_VERSION_KEY: &str = "$poracodeSettingsVersion";

/// Transaction schema version (`SETTINGS_TRANSACTION_VERSION`).
pub const SETTINGS_TRANSACTION_VERSION: u64 = 1;
/// Revision sentinel for an absent subject (`SETTINGS_MISSING_REVISION`).
pub const SETTINGS_MISSING_REVISION: &str = "missing";

/// Pre-protocol-16 saved crew list cap; exceeding it requires V4+.
pub const LEGACY_MAX_SAVED_CREWS: usize = 24;
/// Pre-v16 crew role cap; exceeding it requires V4+.
pub const CREW_BINDING_V2_MAX_ROLES: usize = 6;
/// Pre-v16 crew role parallel cap; exceeding it requires V4+.
pub const CREW_BINDING_V2_MAX_PARALLEL: u64 = 4;

/// Maximum serialized transaction size admitted (16 MiB).
pub const MAX_SETTINGS_TRANSACTION_BYTES: usize = 16 * 1024 * 1024;

/// Canonical thread dock kinds (`THREAD_DOCK_KINDS`).
pub const THREAD_DOCK_KINDS: [&str; 14] = [
    "vision",
    "goal",
    "plan",
    "agents",
    "crossagents",
    "workflows",
    "backgroundTasks",
    "changes",
    "info",
    "context",
    "usage",
    "images",
    "files",
    "artifacts",
];

/// Split agent dock kinds omitted on V3/V4 disk serialization when adjacent to `agents`.
pub const SPLIT_AGENT_THREAD_DOCK_KINDS: [&str; 2] = ["crossagents", "workflows"];

/// Settings fields addressable at entry level (`SETTINGS_ENTRY_FIELDS`).
pub const SETTINGS_ENTRY_FIELDS: [&str; 19] = [
    "machineSettings",
    "hiddenModels",
    "acpRegistryInstalledAgents",
    "agentInstances",
    "providerConfigs",
    "providerModelPreferences",
    "lastPresentationModeByAgent",
    "crossagentHiddenModels",
    "dismissedHookInstallProposals",
    "agentHookSupport",
    "enabledMcpServers",
    "disabledBuiltInMcpServers",
    "disabledBuiltInMcpTools",
    "installedPlugins",
    "browser",
    "audio",
    "usage",
    "machineScopeModes",
    "sidebarGlassTint",
];

/// Settings fields addressable by list-entry identity (`SETTINGS_LIST_FIELDS`).
pub const SETTINGS_LIST_FIELDS: [&str; 4] = [
    "mcpServers",
    "workspaces",
    "crossagentRoutingOverrides",
    "crossagentSelectionUsage",
];

/// Owner-managed fields protected from ordinary preference writes (`OWNER_MANAGED_FIELDS`).
pub const OWNER_MANAGED_FIELDS: [&str; 5] = [
    "acpRegistryInstalledAgents",
    "acpRegistryAutoInstallOptOuts",
    "agentHookSupport",
    "crossagentSelectionUsage",
    "crossagentRoutingOverrides",
];

const RESERVED_ENTRY_KEYS: [&str; 3] = ["__proto__", "prototype", "constructor"];
const MAX_CROSSAGENT_TAGS: usize = 5;
const RENAME_RETRIES: usize = 5;
const RENAME_RETRY_DELAY: Duration = Duration::from_millis(10);

struct TempFileGuard {
    path: PathBuf,
    created: bool,
    committed: bool,
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.created && !self.committed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// A declared settings subject (`settingsTransactions.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum SettingsSubject {
    Field {
        field: String,
    },
    Entry {
        field: String,
        key: String,
    },
    #[serde(rename = "agent-setting")]
    AgentSetting {
        #[serde(rename = "agentKind")]
        agent_kind: String,
        key: String,
    },
    #[serde(rename = "list-entry")]
    ListEntry {
        field: String,
        key: String,
    },
}

impl SettingsSubject {
    /// Stable map key matching `settingsSubjectId` in `settingsTransactions.ts`.
    pub fn id(&self) -> String {
        match self {
            Self::Field { field } => serde_json::to_string(&["field", field.as_str()])
                .unwrap_or_else(|_| format!("[\"field\",\"{field}\"]")),
            Self::Entry { field, key } => {
                serde_json::to_string(&["entry", field.as_str(), key.as_str()])
                    .unwrap_or_else(|_| format!("[\"entry\",\"{field}\",\"{key}\"]"))
            }
            Self::AgentSetting { agent_kind, key } => {
                serde_json::to_string(&["agent-setting", agent_kind.as_str(), key.as_str()])
                    .unwrap_or_else(|_| format!("[\"agent-setting\",\"{agent_kind}\",\"{key}\"]"))
            }
            Self::ListEntry { field, key } => {
                serde_json::to_string(&["list-entry", field.as_str(), key.as_str()])
                    .unwrap_or_else(|_| format!("[\"list-entry\",\"{field}\",\"{key}\"]"))
            }
        }
    }

    /// Top-level `SharedSettings` field governed by this subject (`settingsSubjectField`).
    pub fn top_level_field(&self) -> &str {
        match self {
            Self::Field { field } | Self::Entry { field, .. } | Self::ListEntry { field, .. } => {
                field.as_str()
            }
            Self::AgentSetting { .. } => "agentSettings",
        }
    }

    /// Validate subject kind, field membership, and non-reserved keys.
    pub fn validate(&self) -> Result<(), SettingsAuthorityError> {
        match self {
            Self::Field { field } => validate_field_name(field),
            Self::Entry { field, key } => {
                if !SETTINGS_ENTRY_FIELDS.contains(&field.as_str()) {
                    return Err(SettingsAuthorityError::invalid(format!(
                        "Field '{field}' is not entry-addressable."
                    )));
                }
                validate_entry_key(key)
            }
            Self::AgentSetting { agent_kind, key } => {
                validate_entry_key(agent_kind)?;
                validate_entry_key(key)
            }
            Self::ListEntry { field, key } => {
                if !SETTINGS_LIST_FIELDS.contains(&field.as_str()) {
                    return Err(SettingsAuthorityError::invalid(format!(
                        "Field '{field}' is not list-entry-addressable."
                    )));
                }
                validate_entry_key(key)
            }
        }
    }
}

fn validate_field_name(field: &str) -> Result<(), SettingsAuthorityError> {
    if field.is_empty()
        || RESERVED_ENTRY_KEYS.contains(&field)
        || field == SETTINGS_DOCUMENT_VERSION_KEY
        || field == "experimentalRuntime"
    {
        return Err(SettingsAuthorityError::invalid(format!(
            "Invalid settings field '{field}'."
        )));
    }
    Ok(())
}

fn validate_entry_key(key: &str) -> Result<(), SettingsAuthorityError> {
    if key.is_empty() || RESERVED_ENTRY_KEYS.contains(&key) {
        return Err(SettingsAuthorityError::invalid(format!(
            "Invalid or reserved settings entry key '{key}'."
        )));
    }
    Ok(())
}

/// Current state of one settings subject.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsSubjectState {
    pub subject: SettingsSubject,
    pub revision: String,
    pub counter: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
}

/// Authoritative full-settings snapshot with per-subject revisions and counters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsSnapshot {
    pub authority_id: String,
    pub sequence: u64,
    pub document_version: u64,
    pub settings: Map<String, Value>,
    pub revisions: BTreeMap<String, String>,
    pub counters: BTreeMap<String, u64>,
}

impl SettingsSnapshot {
    /// Shows a managed setting that was never saved as empty, with the revision
    /// its first edit has to name.
    #[must_use]
    pub(crate) fn with_managed_defaults(mut self) -> Self {
        for field in managed_fields() {
            if !self.settings.contains_key(field) {
                self.settings
                    .insert(field.to_owned(), managed_default(field));
                let subject = SettingsSubject::Field {
                    field: field.to_owned(),
                };
                self.revisions
                    .insert(subject.id(), SETTINGS_MISSING_REVISION.to_owned());
            }
        }
        self
    }
}

/// Write policy enforced by [`SettingsAuthority`] mutations.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SettingsWriteOptions {
    /// Whether the caller may mutate `privacy` telemetry consent.
    /// Untrusted/agent/MCP callers MUST keep this `false`.
    pub allow_privacy_write: bool,
    /// Whether the caller may mutate owner-managed fields (`agentHookSupport`, etc.).
    pub allow_owner_managed_write: bool,
}

impl SettingsWriteOptions {
    /// Direct user UI / desktop / remote-settings mutation policy.
    pub const fn user_ui() -> Self {
        Self {
            allow_privacy_write: true,
            allow_owner_managed_write: true,
        }
    }

    /// Untrusted / agent / MCP caller policy (telemetry consent is write-protected).
    pub const fn untrusted_agent() -> Self {
        Self {
            allow_privacy_write: false,
            allow_owner_managed_write: false,
        }
    }

    /// Trusted internal runtime policy (may update runtime fields, never telemetry consent).
    pub const fn trusted_runtime() -> Self {
        Self {
            allow_privacy_write: false,
            allow_owner_managed_write: true,
        }
    }
}

/// Committed transaction result and structured `EventBus` payloads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsCommitResult {
    pub authority_id: String,
    pub sequence: u64,
    pub document_version: u64,
    pub changes: Vec<SettingsSubjectState>,
    pub revisions: BTreeMap<String, String>,
    pub settings: Value,
    pub events: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub directory_sync_error: Option<String>,
}

impl SettingsCommitResult {
    /// Publish every structured change event (`settings-changed`,
    /// `settings-subject-changed`) onto `bus` in commit order.
    pub fn publish_to(&self, bus: &EventBus) -> Vec<u64> {
        self.events
            .iter()
            .map(|event| bus.publish(event.clone()))
            .collect()
    }
}

/// Structured error returned by [`SettingsAuthority`] operations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SettingsAuthorityError {
    Forbidden {
        code: &'static str,
        field: String,
        message: String,
    },
    Conflict {
        reason: &'static str,
        authority_id: String,
        sequence: u64,
        current_revision: Option<String>,
        current_value: Option<Value>,
        message: String,
    },
    Invalid {
        message: String,
    },
    Corrupt {
        message: String,
    },
    UnsupportedVersion {
        version: Value,
    },
    Overloaded {
        reason: &'static str,
        message: String,
    },
    Io {
        message: String,
    },
}

impl SettingsAuthorityError {
    fn forbidden(code: &'static str, field: impl Into<String>, message: impl Into<String>) -> Self {
        Self::Forbidden {
            code,
            field: field.into(),
            message: message.into(),
        }
    }

    fn invalid(message: impl Into<String>) -> Self {
        Self::Invalid {
            message: message.into(),
        }
    }

    fn corrupt(message: impl Into<String>) -> Self {
        Self::Corrupt {
            message: message.into(),
        }
    }

    /// Canonical HTTP status code for transport adapters.
    pub const fn http_status(&self) -> u16 {
        match self {
            Self::Forbidden { .. } => 403,
            Self::Conflict { .. } => 409,
            Self::Invalid { .. } | Self::UnsupportedVersion { .. } => 400,
            Self::Overloaded { reason, .. } => {
                if reason.eq_ignore_ascii_case("request-too-large") {
                    413
                } else {
                    429
                }
            }
            Self::Corrupt { .. } | Self::Io { .. } => 500,
        }
    }

    /// Stable machine-readable error code.
    pub const fn code(&self) -> &'static str {
        match self {
            Self::Forbidden { code, .. } => code,
            Self::Conflict { .. } => "settings_conflict",
            Self::Invalid { .. } => "invalid_settings",
            Self::Corrupt { .. } => "corrupt_settings",
            Self::UnsupportedVersion { .. } => "unsupported_settings_version",
            Self::Overloaded { .. } => "settings_overloaded",
            Self::Io { .. } => "settings_io_error",
        }
    }
}

impl fmt::Display for SettingsAuthorityError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Forbidden { message, .. }
            | Self::Conflict { message, .. }
            | Self::Invalid { message }
            | Self::Corrupt { message }
            | Self::Overloaded { message, .. }
            | Self::Io { message } => f.write_str(message),
            Self::UnsupportedVersion { version } => {
                write!(f, "Unsupported settings document version: {version}")
            }
        }
    }
}

impl std::error::Error for SettingsAuthorityError {}

struct AuthorityState {
    raw: Map<String, Value>,
    settings: Map<String, Value>,
    persisted_contents: Option<String>,
    sequence: u64,
    document_version: u64,
    subject_counters: HashMap<String, u64>,
    /// Subjects changed on disk by something else, not yet reported.
    adopted_subjects: Vec<SettingsSubject>,
    /// The settings before the first of those edits.
    before_adoption: Option<Map<String, Value>>,
}

/// Listener callback invoked after a settings commit with the authority mutex released.
pub type SettingsCommitListener = Arc<dyn Fn(&SettingsCommitResult) + Send + Sync>;

/// Host-owned transactional authority for `<root>/settings.json`.
pub struct SettingsAuthority {
    authority_id: String,
    root: PathBuf,
    settings_path: PathBuf,
    sequence: AtomicU64,
    state: Mutex<AuthorityState>,
    commit_listeners: Mutex<Vec<SettingsCommitListener>>,
}

impl SettingsAuthority {
    /// Open (or initialize in memory if absent) the authority for `root`.
    /// Existing `<root>/settings.json` is validated fail-closed on JSON syntax,
    /// regular-file status (no symlinks), and document version (`1..=6`).
    pub fn open(root: impl AsRef<Path>) -> Result<Self, SettingsAuthorityError> {
        Self::open_with_legacy_db(root, None)
    }

    /// The host data root this authority serves.
    pub(crate) fn root(&self) -> &Path {
        &self.root
    }

    /// Open the authority for `root`, falling back to legacy SQLite
    /// `app_state["shared-settings"]` when `<root>/settings.json` does not exist yet.
    pub fn open_with_legacy_db(
        root: impl AsRef<Path>,
        legacy_db: Option<&crate::db::EmbeddedDb>,
    ) -> Result<Self, SettingsAuthorityError> {
        let root = root.as_ref().to_path_buf();
        let settings_path = root.join("settings.json");
        let persisted_contents = read_settings_file(&settings_path)?;
        let (raw, settings, document_version) = match persisted_contents.as_deref() {
            None => {
                let mut raw = match legacy_db {
                    Some(database) => database
                        .legacy_shared_settings()
                        .map_err(|_| SettingsAuthorityError::Io {
                            message: "Failed to read legacy settings.".to_owned(),
                        })?
                        .map(|value| parse_raw_settings_json(&value))
                        .transpose()?
                        .unwrap_or_default(),
                    None => Map::new(),
                };
                raw.remove(SETTINGS_DOCUMENT_VERSION_KEY);
                raw.remove(crate::db::SETTINGS_KEY);
                let settings = decode_settings_map(&raw)?;
                let version = settings_document_version_for(&settings);
                (raw, settings, version)
            }
            Some(contents) => {
                let raw = parse_raw_settings_json(contents)?;
                let settings = decode_settings_map(&raw)?;
                let version = settings_document_version_for(&settings);
                (raw, settings, version)
            }
        };
        Ok(Self {
            authority_id: Uuid::new_v4().to_string(),
            root,
            settings_path,
            sequence: AtomicU64::new(0),
            state: Mutex::new(AuthorityState {
                raw,
                settings,
                persisted_contents,
                sequence: 0,
                document_version,
                subject_counters: HashMap::new(),
                adopted_subjects: Vec::new(),
                before_adoption: None,
            }),
            commit_listeners: Mutex::new(Vec::new()),
        })
    }

    /// Register a callback invoked after each successful settings commit (with
    /// the authority mutex released so listeners can safely read/react).
    pub fn add_commit_listener(&self, listener: SettingsCommitListener) {
        self.commit_listeners
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(listener);
    }

    fn notify_commit_listeners(&self, commit: &SettingsCommitResult) {
        let listeners: Vec<SettingsCommitListener> = self
            .commit_listeners
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        for listener in listeners {
            listener(commit);
        }
    }

    pub fn authority_id(&self) -> &str {
        &self.authority_id
    }

    pub fn settings_path(&self) -> &Path {
        &self.settings_path
    }

    pub fn sequence(&self) -> u64 {
        self.sequence.load(Ordering::Acquire)
    }

    pub fn persisted_contents(&self) -> Option<String> {
        self.lock_state().persisted_contents.clone()
    }

    pub(crate) fn locked_use_flags(&self) -> Option<(bool, bool)> {
        let state = self.lock_state();
        if state.settings.is_empty() {
            return None;
        }
        let flag = |key: &str| {
            state
                .settings
                .get(key)
                .and_then(Value::as_bool)
                .unwrap_or(false)
        };
        Some((
            flag("computerUseLockedUse"),
            flag("computerUseLockedUseDimDisplay"),
        ))
    }

    pub(crate) fn persisted_settings_for_keys(&self, keys: &[&str]) -> Option<Value> {
        let state = self.lock_state();
        if state.sequence == 0 && state.persisted_contents.is_none() {
            return None;
        }
        let mut selected = Map::new();
        for &key in keys {
            if let Some(value) = state.settings.get(key) {
                selected.insert(key.to_owned(), value.clone());
            }
        }
        Some(Value::Object(selected))
    }

    /// Monotonic per-subject write counter (`0` if untouched since `open`).
    pub fn subject_counter(&self, subject: &SettingsSubject) -> u64 {
        let state = self.lock_state();
        state
            .subject_counters
            .get(&subject.id())
            .copied()
            .unwrap_or(0)
    }

    /// Read one subject's value, content revision, and monotonic counter.
    pub fn read_subject(
        &self,
        subject: &SettingsSubject,
    ) -> Result<SettingsSubjectState, SettingsAuthorityError> {
        subject.validate()?;
        let state = self.lock_state();
        Ok(build_subject_state(
            &state.settings,
            &state.subject_counters,
            subject,
        ))
    }

    /// Read the authoritative full settings snapshot with all known subject revisions.
    pub fn read_full(&self) -> Result<SettingsSnapshot, SettingsAuthorityError> {
        let state = self.lock_state();
        Ok(build_snapshot(&self.authority_id, &state))
    }

    /// Update or delete a single settings subject under mutex serialization and
    /// optional optimistic `expected_revision` CAS.
    pub fn update_subject(
        &self,
        subject: SettingsSubject,
        value: Option<Value>,
        expected_revision: Option<&str>,
        allow_privacy_write: bool,
    ) -> Result<SettingsCommitResult, SettingsAuthorityError> {
        self.update_subject_with_options(
            subject,
            value,
            expected_revision,
            SettingsWriteOptions {
                allow_privacy_write,
                allow_owner_managed_write: true,
            },
        )
    }

    /// Update or delete a single settings subject with explicit [`SettingsWriteOptions`].
    pub fn update_subject_with_options(
        &self,
        subject: SettingsSubject,
        value: Option<Value>,
        expected_revision: Option<&str>,
        options: SettingsWriteOptions,
    ) -> Result<SettingsCommitResult, SettingsAuthorityError> {
        subject.validate()?;
        enforce_subject_policy(&subject, options)?;
        if let Some(val) = &value {
            check_transaction_size(val)?;
        }

        let mut state = self.lock_state_for_write()?;
        let current = build_subject_state(&state.settings, &state.subject_counters, &subject);
        if let Some(expected) = expected_revision
            && current.revision != expected
        {
            return Err(SettingsAuthorityError::Conflict {
                reason: "revision-changed",
                authority_id: self.authority_id.clone(),
                sequence: state.sequence,
                current_revision: Some(current.revision),
                current_value: current.value,
                message: format!(
                    "Settings subject {} revision changed (expected {expected}).",
                    subject.id()
                ),
            });
        }

        let mut next_raw = state.raw.clone();
        apply_subject_to_raw(&mut next_raw, &subject, value.as_ref())?;
        let next_settings = decode_settings_update(&next_raw)?;
        assert_only_declared_subjects_changed(
            &state.settings,
            &next_settings,
            std::slice::from_ref(&subject),
        )?;

        let prev_subjects = collect_all_subjects(&state.settings)?;
        let next_subjects = collect_all_subjects(&next_settings)?;
        let affected = collect_affected_subjects(
            std::slice::from_ref(&subject),
            &prev_subjects,
            &next_subjects,
        );

        let committed =
            self.commit_state(&mut state, next_raw, next_settings, vec![subject], affected)?;
        drop(state);
        self.notify_commit_listeners(&committed);
        Ok(committed)
    }

    /// Save the preferences of a window that sends every setting it holds
    /// (preserving unknown disk fields and enforcing optional optimistic
    /// `expected_sequence` and `privacy` protection). Settings that have an
    /// editor or an owner of their own keep their saved value, because the
    /// window's copy may be old.
    pub fn update_full(
        &self,
        incoming: Map<String, Value>,
        expected_sequence: Option<u64>,
        allow_privacy_write: bool,
    ) -> Result<SettingsCommitResult, SettingsAuthorityError> {
        self.write_full(
            incoming,
            expected_sequence,
            SettingsWriteOptions {
                allow_privacy_write,
                allow_owner_managed_write: true,
            },
            true,
        )
    }

    /// Replace the full settings view with explicit [`SettingsWriteOptions`].
    pub fn update_full_with_options(
        &self,
        incoming: Map<String, Value>,
        expected_sequence: Option<u64>,
        options: SettingsWriteOptions,
    ) -> Result<SettingsCommitResult, SettingsAuthorityError> {
        self.write_full(incoming, expected_sequence, options, false)
    }

    fn write_full(
        &self,
        mut incoming: Map<String, Value>,
        expected_sequence: Option<u64>,
        options: SettingsWriteOptions,
        keep_managed: bool,
    ) -> Result<SettingsCommitResult, SettingsAuthorityError> {
        let encoded_len = serde_json::to_vec(&Value::Object(incoming.clone()))
            .map(|buf| buf.len())
            .map_err(|error| SettingsAuthorityError::invalid(error.to_string()))?;
        if encoded_len > MAX_SETTINGS_TRANSACTION_BYTES {
            return Err(SettingsAuthorityError::Overloaded {
                reason: "request-too-large",
                message: "Settings payload exceeds maximum transaction size.".to_owned(),
            });
        }

        incoming.remove(SETTINGS_DOCUMENT_VERSION_KEY);
        incoming.remove("experimentalRuntime");
        let mut state = self.lock_state_for_write()?;
        if let Some(expected) = expected_sequence
            && state.sequence != expected
        {
            return Err(SettingsAuthorityError::Conflict {
                reason: "sequence-changed",
                authority_id: self.authority_id.clone(),
                sequence: state.sequence,
                current_revision: None,
                current_value: Some(Value::Object(state.settings.clone())),
                message: format!(
                    "Settings sequence conflict: expected {expected}, current is {}.",
                    state.sequence
                ),
            });
        }

        // A caller that names no sequence may not have seen an edit made to the
        // file. It keeps each edited setting it did not change itself.
        if expected_sequence.is_none()
            && let Some(seen) = &state.before_adoption
        {
            for subject in diff_top_level_fields(seen, &state.settings) {
                let SettingsSubject::Field { field } = subject else {
                    continue;
                };
                if seen.contains_key(&field)
                    && !canonical_option_eq(incoming.get(&field), seen.get(&field))
                {
                    continue;
                }
                match state.settings.get(&field) {
                    Some(edited) => incoming.insert(field, edited.clone()),
                    None => incoming.remove(&field),
                };
            }
        }

        if keep_managed {
            keep_managed_settings(&state.settings, &mut incoming);
        }

        // Enforce telemetry consent protection if `privacy` would be altered.
        if !options.allow_privacy_write {
            let current_privacy = state.settings.get("privacy");
            let incoming_privacy = incoming.get("privacy");
            if incoming_privacy != current_privacy
                && !canonical_option_eq(current_privacy, incoming_privacy)
            {
                return Err(SettingsAuthorityError::forbidden(
                    "privacy_write_forbidden",
                    "privacy",
                    "Untrusted or agent callers cannot modify telemetry consent (privacy).",
                ));
            }
        }

        // Enforce owner-managed field protection when requested.
        if !options.allow_owner_managed_write {
            for field in OWNER_MANAGED_FIELDS {
                if incoming.contains_key(field)
                    && !canonical_option_eq(state.settings.get(field), incoming.get(field))
                {
                    return Err(SettingsAuthorityError::forbidden(
                        "owner_managed_field_forbidden",
                        field,
                        format!("Caller cannot modify owner-managed field '{field}'."),
                    ));
                }
            }
        }

        // Preserve unknown disk fields already stored on disk outside known keys.
        let mut next_raw = Map::new();
        for (key, value) in &state.raw {
            if !incoming.contains_key(key) && key != SETTINGS_DOCUMENT_VERSION_KEY {
                // Unknown fields stay preserved; known fields omitted from incoming
                // are intentionally absent unless preserved below.
                if !is_known_or_default_field(key) {
                    next_raw.insert(key.clone(), value.clone());
                }
            }
        }
        for (key, value) in incoming {
            validate_field_name(&key)?;
            next_raw.insert(key, value);
        }

        let next_settings = decode_settings_update(&next_raw)?;
        let changed_fields = diff_top_level_fields(&state.settings, &next_settings);
        let prev_subjects = collect_all_subjects(&state.settings)?;
        let next_subjects = collect_all_subjects(&next_settings)?;
        let affected = collect_affected_subjects(&changed_fields, &prev_subjects, &next_subjects);

        let committed = self.commit_state(
            &mut state,
            next_raw,
            next_settings,
            changed_fields,
            affected,
        )?;
        drop(state);
        self.notify_commit_listeners(&committed);
        Ok(committed)
    }

    /// Merge a partial patch into the authoritative settings (compat for
    /// `POST /api/settings` / `SettingsCompatWriter::commitCompatPatch`).
    pub fn patch(
        &self,
        patch: Map<String, Value>,
        expected_sequence: Option<u64>,
        options: SettingsWriteOptions,
    ) -> Result<SettingsCommitResult, SettingsAuthorityError> {
        let mut state = self.lock_state_for_write()?;
        if let Some(expected) = expected_sequence
            && state.sequence != expected
        {
            return Err(SettingsAuthorityError::Conflict {
                reason: "sequence-changed",
                authority_id: self.authority_id.clone(),
                sequence: state.sequence,
                current_revision: None,
                current_value: Some(Value::Object(state.settings.clone())),
                message: format!(
                    "Settings sequence conflict: expected {expected}, current is {}.",
                    state.sequence
                ),
            });
        }

        for (key, value) in &patch {
            validate_field_name(key)?;
            check_transaction_size(value)?;
            if key == "privacy" && !options.allow_privacy_write {
                return Err(SettingsAuthorityError::forbidden(
                    "privacy_write_forbidden",
                    "privacy",
                    "Untrusted or agent callers cannot modify telemetry consent (privacy).",
                ));
            }
            if OWNER_MANAGED_FIELDS.contains(&key.as_str()) && !options.allow_owner_managed_write {
                return Err(SettingsAuthorityError::forbidden(
                    "owner_managed_field_forbidden",
                    key.as_str(),
                    format!("Caller cannot modify owner-managed field '{key}'."),
                ));
            }
        }

        check_agent_settings_shape(&patch)?;
        let mut next_raw = state.raw.clone();
        for (key, value) in patch {
            next_raw.insert(key, value);
        }
        // Callers read settings without the secrets and send whole maps back.
        keep_secrets(&state.raw, &mut next_raw);
        let next_settings = decode_settings_update(&next_raw)?;
        let changed_fields = diff_top_level_fields(&state.settings, &next_settings);
        let prev_subjects = collect_all_subjects(&state.settings)?;
        let next_subjects = collect_all_subjects(&next_settings)?;
        let affected = collect_affected_subjects(&changed_fields, &prev_subjects, &next_subjects);

        let committed = self.commit_state(
            &mut state,
            next_raw,
            next_settings,
            changed_fields,
            affected,
        )?;
        drop(state);
        self.notify_commit_listeners(&committed);
        Ok(committed)
    }

    /// Atomically replace `<root>/settings.json` with validated raw JSON contents,
    /// optionally checking `expected_contents` (`Some(None)` expects missing file,
    /// `Some(Some(bytes))` expects exact disk contents, `None` skips CAS check).
    pub fn replace_raw(
        &self,
        contents: &str,
        expected_contents: Option<Option<&str>>,
        allow_privacy_write: bool,
    ) -> Result<SettingsCommitResult, SettingsAuthorityError> {
        if contents.len() > MAX_SETTINGS_TRANSACTION_BYTES {
            return Err(SettingsAuthorityError::Overloaded {
                reason: "request-too-large",
                message: "Raw settings contents exceed maximum transaction size.".to_owned(),
            });
        }
        let next_raw = parse_raw_settings_json(contents)?;
        let next_settings = decode_settings_update(&next_raw)?;

        let mut state = self.lock_state_for_write()?;
        if let Some(expected) = expected_contents
            && state.persisted_contents.as_deref() != expected
        {
            return Err(SettingsAuthorityError::Conflict {
                reason: "baseline_mismatch",
                authority_id: self.authority_id.clone(),
                sequence: state.sequence,
                current_revision: None,
                current_value: None,
                message: "Settings file contents changed since expected baseline.".to_owned(),
            });
        }

        if !allow_privacy_write
            && !canonical_option_eq(state.settings.get("privacy"), next_settings.get("privacy"))
        {
            return Err(SettingsAuthorityError::forbidden(
                "privacy_write_forbidden",
                "privacy",
                "Untrusted or agent callers cannot modify telemetry consent (privacy).",
            ));
        }

        let changed_fields = diff_top_level_fields(&state.settings, &next_settings);
        let prev_subjects = collect_all_subjects(&state.settings)?;
        let next_subjects = collect_all_subjects(&next_settings)?;
        let affected = collect_affected_subjects(&changed_fields, &prev_subjects, &next_subjects);

        let committed = self.commit_raw_exact(
            &mut state,
            next_raw,
            next_settings,
            contents.to_owned(),
            changed_fields,
            affected,
        )?;
        drop(state);
        self.notify_commit_listeners(&committed);
        Ok(committed)
    }

    /// Execute a versioned transactional mutation matching `settingsMutationSchema`
    /// and returning `settingsMutationResultSchema` (`committed` / `conflict` / `overloaded`).
    pub fn mutate_transaction(
        &self,
        mutation: &Value,
        options: SettingsWriteOptions,
        events: Option<&EventBus>,
    ) -> Result<Value, SettingsAuthorityError> {
        if let Err(SettingsAuthorityError::Overloaded { reason, .. }) =
            check_transaction_size(mutation)
        {
            return Ok(json!({
                "status": "overloaded",
                "authorityId": self.authority_id,
                "sequence": self.sequence(),
                "reason": reason,
            }));
        }
        let parsed = parse_transaction_mutation(mutation)?;
        for edit in &parsed.edits {
            edit.subject.validate()?;
            enforce_subject_policy(&edit.subject, options)?;
        }

        let (result, commit_for_bus) = {
            let mut state = self.lock_state_for_write()?;
            let declared_subjects: Vec<SettingsSubject> =
                parsed.edits.iter().map(|e| e.subject.clone()).collect();
            let mut conflict_revisions = build_snapshot(&self.authority_id, &state).revisions;
            let mut current_states = Vec::with_capacity(parsed.edits.len());
            for edit in &parsed.edits {
                let s =
                    build_subject_state(&state.settings, &state.subject_counters, &edit.subject);
                conflict_revisions.insert(edit.subject.id(), s.revision.clone());
                current_states.push(subject_state_to_wire(&s));
            }

            if parsed.authority_id != self.authority_id {
                return Ok(json!({
                    "status": "conflict",
                    "authorityId": self.authority_id,
                    "sequence": state.sequence,
                    "reason": "authority-changed",
                    "current": current_states,
                    "revisions": conflict_revisions,
                }));
            }

            for edit in &parsed.edits {
                let current_rev = settings_subject_revision(&state.settings, &edit.subject);
                if current_rev != edit.expected_revision {
                    return Ok(json!({
                        "status": "conflict",
                        "authorityId": self.authority_id,
                        "sequence": state.sequence,
                        "reason": "revision-changed",
                        "current": current_states,
                        "revisions": conflict_revisions,
                    }));
                }
            }

            let mut next_raw = state.raw.clone();
            for edit in &parsed.edits {
                apply_subject_to_raw(&mut next_raw, &edit.subject, edit.value.as_ref())?;
                if let SettingsSubject::AgentSetting { agent_kind, .. } = &edit.subject
                    && edit.value.is_none()
                    && let Some(Value::Object(agents)) = next_raw.get_mut("agentSettings")
                    && agents
                        .get(agent_kind)
                        .and_then(Value::as_object)
                        .is_some_and(Map::is_empty)
                {
                    agents.remove(agent_kind);
                }
            }
            // As for a patch: what a client built without the secrets keeps them.
            let edited: Map<String, Value> = declared_subjects
                .iter()
                .filter_map(|subject| {
                    let field = subject.top_level_field();
                    Some((field.to_owned(), next_raw.get(field)?.clone()))
                })
                .collect();
            check_agent_settings_shape(&edited)?;
            keep_secrets(&state.raw, &mut next_raw);
            let next_settings = decode_settings_update(&next_raw)?;
            assert_only_declared_subjects_changed(
                &state.settings,
                &next_settings,
                &declared_subjects,
            )?;

            let prev_subjects = collect_all_subjects(&state.settings)?;
            let next_subjects = collect_all_subjects(&next_settings)?;
            let affected =
                collect_affected_subjects(&declared_subjects, &prev_subjects, &next_subjects);

            let committed = self.commit_state(
                &mut state,
                next_raw,
                next_settings,
                declared_subjects,
                affected,
            )?;
            let wire_changes: Vec<Value> = committed
                .changes
                .iter()
                .map(subject_state_to_wire)
                .collect();
            let mut wire_revisions = build_snapshot(&self.authority_id, &state).revisions;
            for (k, v) in &committed.revisions {
                wire_revisions.insert(k.clone(), v.clone());
            }
            let wire = json!({
                "status": "committed",
                "authorityId": committed.authority_id,
                "sequence": committed.sequence,
                "changes": wire_changes,
                "revisions": wire_revisions,
            });
            (wire, committed)
        };

        self.notify_commit_listeners(&commit_for_bus);
        if let Some(bus) = events {
            commit_for_bus.publish_to(bus);
        }
        Ok(result)
    }

    fn lock_state(&self) -> std::sync::MutexGuard<'_, AuthorityState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Locks the state and takes in an edit made to the file since the last
    /// commit, by the user or a sync tool. The write then builds on that edit,
    /// and its revision checks see it. A file that cannot be read as settings
    /// stays as it is and fails the write.
    fn lock_state_for_write(
        &self,
    ) -> Result<std::sync::MutexGuard<'_, AuthorityState>, SettingsAuthorityError> {
        let mut state = self.lock_state();
        let contents = read_settings_file(&self.settings_path)?;
        if contents == state.persisted_contents {
            return Ok(state);
        }
        let Some(contents) = contents else {
            // The next commit writes a deleted file again.
            state.persisted_contents = None;
            return Ok(state);
        };
        let raw = parse_raw_settings_json(&contents)?;
        let settings = decode_settings_map(&raw)?;
        let affected = collect_affected_subjects(
            &diff_top_level_fields(&state.settings, &settings),
            &collect_all_subjects(&state.settings)?,
            &collect_all_subjects(&settings)?,
        );
        if !affected.is_empty() {
            state.sequence += 1;
            if state.before_adoption.is_none() {
                state.before_adoption = Some(state.settings.clone());
            }
        }
        for subject in affected {
            if settings_subject_revision(&state.settings, &subject)
                != settings_subject_revision(&settings, &subject)
            {
                *state.subject_counters.entry(subject.id()).or_insert(0) += 1;
                state.adopted_subjects.push(subject);
            }
        }
        state.document_version = settings_document_version_for(&settings);
        state.raw = raw;
        state.settings = settings;
        state.persisted_contents = Some(contents);
        Ok(state)
    }

    fn commit_state(
        &self,
        state: &mut AuthorityState,
        mut next_raw: Map<String, Value>,
        next_settings: Map<String, Value>,
        changed_subjects: Vec<SettingsSubject>,
        affected_subjects: Vec<SettingsSubject>,
    ) -> Result<SettingsCommitResult, SettingsAuthorityError> {
        let disk_doc = raw_settings_document_for_disk(&next_raw, &next_settings);
        if let Some(version_val) = disk_doc.get(SETTINGS_DOCUMENT_VERSION_KEY) {
            next_raw.insert(
                SETTINGS_DOCUMENT_VERSION_KEY.to_owned(),
                version_val.clone(),
            );
        }
        let mut next_contents = serde_json::to_string_pretty(&Value::Object(disk_doc))
            .map_err(|error| SettingsAuthorityError::invalid(error.to_string()))?;
        next_contents.push('\n');

        self.commit_raw_exact(
            state,
            next_raw,
            next_settings,
            next_contents,
            changed_subjects,
            affected_subjects,
        )
    }

    fn commit_raw_exact(
        &self,
        state: &mut AuthorityState,
        next_raw: Map<String, Value>,
        next_settings: Map<String, Value>,
        next_contents: String,
        changed_subjects: Vec<SettingsSubject>,
        affected_subjects: Vec<SettingsSubject>,
    ) -> Result<SettingsCommitResult, SettingsAuthorityError> {
        // Checked here so that no writer can orphan a profile's account owner.
        crate::agent_profiles::assert_dependencies(
            &crate::agent_profiles::saved_instances(&state.settings),
            &crate::agent_profiles::saved_instances(&next_settings),
        )
        .map_err(SettingsAuthorityError::invalid)?;
        let dir_sync_err = atomic_replace_settings_file(
            &self.root,
            &self.settings_path,
            state.persisted_contents.as_deref(),
            &next_contents,
        )
        .map_err(|err| match err {
            AtomicWriteError::BaselineMismatch => SettingsAuthorityError::Conflict {
                reason: "baseline_mismatch",
                authority_id: self.authority_id.clone(),
                sequence: state.sequence,
                current_revision: None,
                current_value: None,
                message: "External modification detected on settings.json baseline.".to_owned(),
            },
            AtomicWriteError::Io(message) => SettingsAuthorityError::Io { message },
        })?;

        let document_version = settings_document_version_for(&next_settings);
        state.sequence += 1;
        let sequence = state.sequence;
        self.sequence.store(sequence, Ordering::Release);

        // Increment monotonic per-subject counters for subjects whose revision changed.
        let mut revisions = BTreeMap::new();
        state.before_adoption = None;
        for subject in std::mem::take(&mut state.adopted_subjects) {
            let revision = settings_subject_revision(&next_settings, &subject);
            revisions.insert(subject.id(), revision);
        }
        for subject in &affected_subjects {
            let id = subject.id();
            let old_rev = settings_subject_revision(&state.settings, subject);
            let new_rev = settings_subject_revision(&next_settings, subject);
            if old_rev != new_rev {
                let counter = state.subject_counters.entry(id.clone()).or_insert(0);
                *counter += 1;
            }
            revisions.insert(id, new_rev);
        }

        // Also update counters for any explicitly declared subjects even on idempotent writes
        // when their revision changed (or ensure they appear in `changes`).
        let mut changes = Vec::with_capacity(changed_subjects.len());
        for subject in &changed_subjects {
            let id = subject.id();
            revisions.entry(id.clone()).or_insert_with(|| {
                let old_rev = settings_subject_revision(&state.settings, subject);
                let new_rev = settings_subject_revision(&next_settings, subject);
                if old_rev != new_rev {
                    let counter = state.subject_counters.entry(id).or_insert(0);
                    *counter += 1;
                }
                new_rev
            });
            changes.push(build_subject_state(
                &next_settings,
                &state.subject_counters,
                subject,
            ));
        }

        state.raw = next_raw;
        state.settings = next_settings;
        state.persisted_contents = Some(next_contents);
        state.document_version = document_version;

        let settings_value = Value::Object(state.settings.clone());
        let mut events = Vec::with_capacity(1 + changes.len());
        events.push(json!({
            "type": "settings-changed",
            "kind": "settings-changed",
            "authorityId": self.authority_id,
            "sequence": sequence,
            "documentVersion": document_version,
            "settings": settings_value,
            "revisions": revisions,
        }));
        for change in &changes {
            let mut ev = json!({
                "type": "settings-subject-changed",
                "kind": "settings-subject-changed",
                "authorityId": self.authority_id,
                "sequence": sequence,
                "subject": change.subject,
                "revision": change.revision,
                "counter": change.counter,
            });
            if let Some(val) = &change.value
                && let Some(obj) = ev.as_object_mut()
            {
                obj.insert("value".to_owned(), val.clone());
            }
            events.push(ev);
        }

        Ok(SettingsCommitResult {
            authority_id: self.authority_id.clone(),
            sequence,
            document_version,
            changes,
            revisions,
            settings: settings_value,
            events,
            directory_sync_error: dir_sync_err,
        })
    }
}

/// Normalize `threadDocksOrder`, re-inserting split docks (`crossagents`,
/// `workflows`) right after `agents` and any unversioned docks.
pub fn normalize_thread_docks_order(order: &[String]) -> Vec<String> {
    let mut normalized = Vec::with_capacity(THREAD_DOCK_KINDS.len());
    for item in order {
        if THREAD_DOCK_KINDS.contains(&item.as_str()) && !normalized.contains(item) {
            normalized.push(item.clone());
        }
    }
    let agents_pos = normalized.iter().position(|k| k == "agents");
    if !normalized.iter().any(|k| k == "crossagents")
        && let Some(idx) = agents_pos
    {
        normalized.insert(idx + 1, "crossagents".to_owned());
    }
    if !normalized.iter().any(|k| k == "workflows") {
        if let Some(idx) = normalized.iter().position(|k| k == "agents") {
            let offset = if normalized.get(idx + 1).is_some_and(|k| k == "crossagents") {
                2
            } else {
                1
            };
            normalized.insert(idx + offset, "workflows".to_owned());
        } else if let Some(idx) = normalized.iter().position(|k| k == "crossagents") {
            normalized.insert(idx + 1, "workflows".to_owned());
        }
    }
    if !normalized.iter().any(|k| k == "artifacts")
        && let Some(idx) = normalized.iter().position(|k| k == "images")
    {
        normalized.insert(idx + 1, "artifacts".to_owned());
    }
    if !normalized.iter().any(|k| k == "files")
        && let Some(idx) = normalized.iter().position(|k| k == "artifacts")
    {
        normalized.insert(idx, "files".to_owned());
    }
    if !normalized.iter().any(|k| k == "info")
        && let Some(idx) = normalized.iter().position(|k| k == "context")
    {
        normalized.insert(idx, "info".to_owned());
    }
    if !normalized.iter().any(|k| k == "changes")
        && let Some(idx) = normalized.iter().position(|k| k == "info")
    {
        normalized.insert(idx, "changes".to_owned());
    }
    for kind in THREAD_DOCK_KINDS {
        if !normalized.iter().any(|k| k == kind) {
            normalized.push(kind.to_owned());
        }
    }
    normalized
}

/// Whether `order` places `changes` outside its default slot right before
/// `info` (requiring V6).
pub fn thread_docks_order_requires_v6(order: &[String]) -> bool {
    let normalized = normalize_thread_docks_order(order);
    let Some(info_idx) = normalized.iter().position(|k| k == "info") else {
        return true;
    };
    !(info_idx > 0 && normalized.get(info_idx - 1).map(String::as_str) == Some("changes"))
}

/// Whether `order` places `crossagents` or `workflows` outside their default
/// slots right after `agents` (requiring V5).
pub fn thread_docks_order_requires_v5(order: &[String]) -> bool {
    let normalized = normalize_thread_docks_order(order);
    let Some(agents_idx) = normalized.iter().position(|k| k == "agents") else {
        return true;
    };
    !(normalized.get(agents_idx + 1).map(String::as_str) == Some("crossagents")
        && normalized.get(agents_idx + 2).map(String::as_str) == Some("workflows"))
}

/// Drops `changes` from a normalized order for V5 disk serialization.
pub fn strip_changes_thread_dock(order: &[String]) -> Vec<String> {
    normalize_thread_docks_order(order)
        .into_iter()
        .filter(|kind| kind != "changes")
        .collect()
}

/// Drops `crossagents`, `workflows`, and `changes` from a normalized order for V3/V4 disk serialization.
pub fn strip_split_agent_thread_docks(order: &[String]) -> Vec<String> {
    normalize_thread_docks_order(order)
        .into_iter()
        .filter(|kind| !SPLIT_AGENT_THREAD_DOCK_KINDS.contains(&kind.as_str()) && kind != "changes")
        .collect()
}

/// Whether a saved-crew list exceeds pre-protocol-16 limits (requiring V4+).
pub fn saved_crews_exceed_legacy_limits(crews: &[Value]) -> bool {
    if crews.len() > LEGACY_MAX_SAVED_CREWS {
        return true;
    }
    crews.iter().any(|crew| {
        let Some(roles) = crew.get("roles").and_then(Value::as_array) else {
            return false;
        };
        if roles.len() > CREW_BINDING_V2_MAX_ROLES {
            return true;
        }
        roles.iter().any(|role| {
            role.get("parallel")
                .and_then(Value::as_u64)
                .is_some_and(|p| p > CREW_BINDING_V2_MAX_PARALLEL)
        })
    })
}

/// Compute the lowest `SETTINGS_DOCUMENT_VERSION` (3, 4, 5, or 6) whose readers
/// accept the given settings map (`settingsDocumentVersionFor`).
// Native helper preferences are additive scalars. Older readers ignore
// them and a document predating the switcher continues to select Rust.
pub fn settings_document_version_for(settings: &Map<String, Value>) -> u64 {
    if let Some(order_arr) = settings.get("threadDocksOrder").and_then(Value::as_array) {
        let order: Vec<String> = order_arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        if thread_docks_order_requires_v6(&order) {
            return SETTINGS_DOCUMENT_VERSION;
        }
        if thread_docks_order_requires_v5(&order) {
            return SETTINGS_DOCUMENT_SPLIT_DOCKS_VERSION;
        }
    }
    if let Some(crews) = settings.get("crews").and_then(Value::as_array)
        && saved_crews_exceed_legacy_limits(crews)
    {
        return SETTINGS_DOCUMENT_CREWS_VERSION;
    }
    if let Some(wsl_crews) = settings.get("wslCrews").and_then(Value::as_object) {
        for value in wsl_crews.values() {
            if let Some(crews) = value.as_array()
                && saved_crews_exceed_legacy_limits(crews)
            {
                return SETTINGS_DOCUMENT_CREWS_VERSION;
            }
        }
    }
    SETTINGS_DOCUMENT_BASE_VERSION
}

/// Prepare the disk JSON object with `$poracodeSettingsVersion` stamped and
/// `threadDocksOrder` downgraded to V3/V4 form when `version < 5` or V5 form
/// when `version < 6`.
pub fn raw_settings_document_for_disk(
    raw: &Map<String, Value>,
    settings: &Map<String, Value>,
) -> Map<String, Value> {
    let version = settings_document_version_for(settings);
    let mut out = raw.clone();
    out.insert(
        SETTINGS_DOCUMENT_VERSION_KEY.to_owned(),
        Value::from(version),
    );
    if version < SETTINGS_DOCUMENT_SPLIT_DOCKS_VERSION
        && let Some(order_arr) = settings.get("threadDocksOrder").and_then(Value::as_array)
    {
        let order: Vec<String> = order_arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        let stripped = strip_split_agent_thread_docks(&order)
            .into_iter()
            .map(Value::String)
            .collect();
        out.insert("threadDocksOrder".to_owned(), Value::Array(stripped));
    } else if version < SETTINGS_DOCUMENT_VERSION
        && let Some(order_arr) = settings.get("threadDocksOrder").and_then(Value::as_array)
    {
        let order: Vec<String> = order_arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        let stripped = strip_changes_thread_dock(&order)
            .into_iter()
            .map(Value::String)
            .collect();
        out.insert("threadDocksOrder".to_owned(), Value::Array(stripped));
    }
    out
}

/// Deterministic canonical JSON string matching `canonicalSettingsJson` in `settingsSubjects.ts`.
pub fn canonical_settings_json(value: &Value) -> String {
    match value {
        Value::Array(items) => {
            let mut out = String::from("[");
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(&canonical_settings_json(item));
            }
            out.push(']');
            out
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut out = String::from("{");
            for (idx, key) in keys.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                let encoded_key = serde_json::to_string(key).unwrap_or_else(|_| "\"\"".to_owned());
                out.push_str(&encoded_key);
                out.push(':');
                if let Some(val) = map.get(*key) {
                    out.push_str(&canonical_settings_json(val));
                }
            }
            out.push('}');
            out
        }
        other => serde_json::to_string(other).unwrap_or_else(|_| "null".to_owned()),
    }
}

/// Compute content-addressed subject revision (`missing` or `s1:<sha256>`),
/// matching `settingsSubjectRevision` in `settingsSubjects.ts`.
pub fn settings_subject_revision(
    settings: &Map<String, Value>,
    subject: &SettingsSubject,
) -> String {
    match get_settings_subject_value(settings, subject) {
        None => SETTINGS_MISSING_REVISION.to_owned(),
        Some(value) => {
            let pair = Value::Array(vec![Value::String(subject.id()), value.clone()]);
            let canonical = canonical_settings_json(&pair);
            let digest = Sha256::digest(canonical.as_bytes());
            format!("s1:{}", hex_lower(&digest))
        }
    }
}

/// Look up a declared subject's value in a settings object (`getSettingsSubjectValue`).
pub fn get_settings_subject_value<'a>(
    settings: &'a Map<String, Value>,
    subject: &SettingsSubject,
) -> Option<&'a Value> {
    match subject {
        SettingsSubject::Field { field } => settings.get(field),
        SettingsSubject::AgentSetting { agent_kind, key } => settings
            .get("agentSettings")
            .and_then(Value::as_object)
            .and_then(|agents| agents.get(agent_kind))
            .and_then(Value::as_object)
            .and_then(|entries| entries.get(key)),
        SettingsSubject::Entry { field, key } => settings
            .get(field)
            .and_then(Value::as_object)
            .and_then(|entries| entries.get(key)),
        SettingsSubject::ListEntry { field, key } => settings
            .get(field)
            .and_then(Value::as_array)
            .and_then(|items| {
                items
                    .iter()
                    .find(|entry| settings_list_entry_id(field, entry).ok().as_deref() == Some(key))
            }),
    }
}

pub(crate) fn normalize_crossagent_tags(value: Option<&Value>) -> Vec<String> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut normalized = BTreeSet::new();
    for item in items {
        let Some(raw) = item.as_str() else {
            continue;
        };
        let lower = raw.trim().to_lowercase();
        let mut slug = String::with_capacity(lower.len());
        let mut prev_dash = false;
        for ch in lower.chars() {
            if ch.is_alphanumeric() {
                slug.push(ch);
                prev_dash = false;
            } else if !prev_dash && !slug.is_empty() {
                slug.push('-');
                prev_dash = true;
            }
        }
        let trimmed = slug.trim_matches('-');
        let capped: String = trimmed.chars().take(32).collect();
        if capped.is_empty() {
            continue;
        }
        let mapped = match capped.as_str() {
            "fe" | "front-end" => "frontend",
            "user-interface" => "ui",
            "ux" | "user-experience" => "design",
            "bug-fix" | "bug-fixer" | "debug" | "debugging" => "bugfix",
            "execute" | "execution" | "executor" => "implementation",
            "code-review" => "review",
            "mobile-sim" | "mobile-simulator" | "sim-driver" | "simulator-driver" => "simulator",
            other => other,
        };
        normalized.insert(mapped.to_owned());
        if normalized.len() >= MAX_CROSSAGENT_TAGS {
            break;
        }
    }
    normalized.into_iter().collect()
}

pub(crate) fn settings_list_entry_id(
    field: &str,
    value: &Value,
) -> Result<String, SettingsAuthorityError> {
    let Some(obj) = value.as_object() else {
        return Err(SettingsAuthorityError::invalid(
            "Invalid settings list entry: expected JSON object.",
        ));
    };
    if field == "crossagentRoutingOverrides" {
        let tags = normalize_crossagent_tags(obj.get("tags"));
        return serde_json::to_string(&tags)
            .map_err(|error| SettingsAuthorityError::invalid(error.to_string()));
    }
    if field == "crossagentSelectionUsage" {
        let explicit = obj.get("explicitFields").and_then(Value::as_object);
        let bool_field = |k: &str| {
            explicit
                .and_then(|m| m.get(k))
                .cloned()
                .unwrap_or(Value::Bool(true))
        };
        let key_tuple = Value::Array(vec![
            obj.get("agentKind").cloned().unwrap_or(Value::Null),
            obj.get("modelId").cloned().unwrap_or(Value::Null),
            obj.get("effort")
                .cloned()
                .unwrap_or_else(|| Value::String(String::new())),
            obj.get("fast").cloned().unwrap_or(Value::Null),
            Value::Array(
                normalize_crossagent_tags(obj.get("tags"))
                    .into_iter()
                    .map(Value::String)
                    .collect(),
            ),
            bool_field("provider"),
            bool_field("model"),
            bool_field("effort"),
            bool_field("fast"),
        ]);
        return serde_json::to_string(&key_tuple)
            .map_err(|error| SettingsAuthorityError::invalid(error.to_string()));
    }
    obj.get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| SettingsAuthorityError::invalid("Settings entry has no stable identity."))
}

fn apply_subject_to_raw(
    raw: &mut Map<String, Value>,
    subject: &SettingsSubject,
    value: Option<&Value>,
) -> Result<(), SettingsAuthorityError> {
    match subject {
        SettingsSubject::Field { field } => {
            if let Some(val) = value {
                raw.insert(field.clone(), val.clone());
            } else {
                raw.remove(field);
            }
        }
        SettingsSubject::AgentSetting { agent_kind, key } => {
            let mut agents = raw
                .get("agentSettings")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let mut entries = agents
                .get(agent_kind)
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            if let Some(val) = value {
                entries.insert(key.clone(), val.clone());
            } else {
                entries.remove(key);
            }
            agents.insert(agent_kind.clone(), Value::Object(entries));
            raw.insert("agentSettings".to_owned(), Value::Object(agents));
        }
        SettingsSubject::Entry { field, key } => {
            let mut entries = raw
                .get(field)
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            if let Some(val) = value {
                entries.insert(key.clone(), val.clone());
            } else {
                entries.remove(key);
            }
            raw.insert(field.clone(), Value::Object(entries));
        }
        SettingsSubject::ListEntry { field, key } => {
            let mut entries = raw
                .get(field)
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let existing_idx = entries.iter().position(|entry| {
                settings_list_entry_id(field, entry).ok().as_deref() == Some(key)
            });
            if let Some(val) = value {
                if settings_list_entry_id(field, val)? != *key {
                    return Err(SettingsAuthorityError::invalid(
                        "Settings entry identity changed.",
                    ));
                }
                if let Some(idx) = existing_idx {
                    entries[idx] = val.clone();
                } else {
                    entries.push(val.clone());
                }
            } else if let Some(idx) = existing_idx {
                entries.remove(idx);
            }
            raw.insert(field.clone(), Value::Array(entries));
        }
    }
    Ok(())
}

fn parse_raw_settings_json(contents: &str) -> Result<Map<String, Value>, SettingsAuthorityError> {
    let parsed: Value = serde_json::from_str(contents).map_err(|error| {
        SettingsAuthorityError::corrupt(format!("Shared settings contain malformed JSON: {error}"))
    })?;
    let Some(obj) = parsed.as_object() else {
        return Err(SettingsAuthorityError::corrupt(
            "Shared settings must be a JSON object.",
        ));
    };
    if let Some(version) = obj.get(SETTINGS_DOCUMENT_VERSION_KEY) {
        let valid = matches!(
            version.as_u64(),
            Some(
                1 | 2
                    | SETTINGS_DOCUMENT_BASE_VERSION
                    | SETTINGS_DOCUMENT_CREWS_VERSION
                    | SETTINGS_DOCUMENT_SPLIT_DOCKS_VERSION
                    | SETTINGS_DOCUMENT_VERSION
            )
        ) && version.is_u64();
        if !valid {
            return Err(SettingsAuthorityError::UnsupportedVersion {
                version: version.clone(),
            });
        }
    }
    let mut obj = obj.clone();
    // Discard unsupported inputs at the read boundary as well. A corrupt
    // opt-in must not poison the next unrelated patch or a rollback.
    obj.remove("experimentalRuntime");
    if obj
        .get("bloodHelpersBackend")
        .is_some_and(|v| v != "rust" && v != "blood")
    {
        obj.remove("bloodHelpersBackend");
    }
    if obj
        .get("bloodFrontend")
        .is_some_and(|v| !valid_frontend_choice(v))
    {
        obj.remove("bloodFrontend");
    }
    retired_kinds::adopt(&mut obj);
    Ok(obj)
}

fn managed_fields() -> impl Iterator<Item = &'static str> {
    OWNER_MANAGED_FIELDS.into_iter().chain([
        "mcpServers",
        "agentInstances",
        "bloodHelpersBackend",
        "bloodFrontend",
    ])
}

fn managed_default(field: &str) -> Value {
    match field {
        "bloodHelpersBackend" => json!("rust"),
        "bloodFrontend" => json!(false),
        "acpRegistryInstalledAgents" | "agentHookSupport" | "agentInstances" => {
            Value::Object(Map::new())
        }
        _ => Value::Array(Vec::new()),
    }
}

/// Mirrors `mergeManagedSharedSettings`: `incoming` keeps every saved setting
/// that preferences cannot change.
fn keep_managed_settings(saved: &Map<String, Value>, incoming: &mut Map<String, Value>) {
    for field in managed_fields() {
        let value = saved.get(field).cloned();
        incoming.insert(
            field.to_owned(),
            value.unwrap_or_else(|| managed_default(field)),
        );
    }
    keep_secrets(saved, incoming);
}

/// Keep the stored agent secrets of the global and every machine scope. Only
/// the dedicated secret writer may set or clear them.
fn keep_secrets(saved: &Map<String, Value>, incoming: &mut Map<String, Value>) {
    keep_agent_secrets(saved, incoming);
    let machines = |settings: &Map<String, Value>| -> Vec<String> {
        settings
            .get("machineSettings")
            .and_then(Value::as_object)
            .map(|machines| machines.keys().cloned().collect())
            .unwrap_or_default()
    };
    let mut names = machines(saved);
    names.extend(machines(incoming));
    let none = Map::new();
    for name in names {
        let stored = saved
            .get("machineSettings")
            .and_then(|machines| machines[&name].as_object())
            .unwrap_or(&none);
        let mut entry = incoming
            .get("machineSettings")
            .and_then(|machines| machines[&name].as_object())
            .cloned();
        let known = entry.is_some();
        let settings = entry.get_or_insert_default();
        keep_agent_secrets(stored, settings);
        if (known || !settings.is_empty())
            && let Some(machines) = incoming
                .entry("machineSettings")
                .or_insert_with(|| Value::Object(Map::new()))
                .as_object_mut()
        {
            machines.insert(name, Value::Object(entry.unwrap_or_default()));
        }
    }
}

/// A patch replaces these maps whole. A value of another shape has nowhere to
/// keep the stored secrets, so it is refused.
fn check_agent_settings_shape(patch: &Map<String, Value>) -> Result<(), SettingsAuthorityError> {
    let objects = |value: &Value| {
        value
            .as_object()
            .is_some_and(|entries| entries.values().all(Value::is_object))
    };
    let agents = patch.get("agentSettings").is_none_or(objects);
    let machines = patch.get("machineSettings").is_none_or(|machines| {
        objects(machines)
            && machines
                .as_object()
                .into_iter()
                .flat_map(Map::values)
                .all(|machine| machine.get("agentSettings").is_none_or(objects))
    });
    if agents && machines {
        return Ok(());
    }
    Err(SettingsAuthorityError::invalid(
        "Agent settings must be an object for each agent.",
    ))
}

/// Agent settings that clients never read: the secrets, and a key older builds
/// saved. A write that was built from such a read keeps them.
pub(crate) fn withheld_agent_settings() -> impl Iterator<Item = (&'static str, &'static str)> {
    use crate::native_supervisor::providers::account_support as accounts;
    accounts::SENSITIVE_AGENT_SETTINGS
        .into_iter()
        .chain(accounts::RETIRED_AGENT_SECRETS)
}

/// Keep the stored secrets of the `agentSettings` in one scope.
fn keep_agent_secrets(saved: &Map<String, Value>, incoming: &mut Map<String, Value>) {
    for (agent, key) in withheld_agent_settings() {
        let stored = saved
            .get("agentSettings")
            .and_then(|agents| agents[agent].get(key));
        if let Some(stored) = stored {
            let agents = incoming
                .entry("agentSettings")
                .or_insert_with(|| Value::Object(Map::new()));
            if let Some(agents) = agents.as_object_mut()
                && let Some(values) = agents
                    .entry(agent)
                    .or_insert_with(|| Value::Object(Map::new()))
                    .as_object_mut()
            {
                values.insert(key.to_owned(), stored.clone());
            }
        } else if let Some(values) = incoming
            .get_mut("agentSettings")
            .and_then(|agents| agents.get_mut(agent))
            .and_then(Value::as_object_mut)
        {
            values.remove(key);
        }
    }
}

fn validate_common_settings(settings: &Map<String, Value>) -> Result<(), SettingsAuthorityError> {
    let strings = [
        "themePreset",
        "windowsShellPath",
        "windowsInternalShellPath",
        "windowsShellArguments",
        "commitGenProvider",
        "commitGenModel",
        "commitGenEffort",
        "titleGenProvider",
        "titleGenModel",
        "titleGenEffort",
        "conflictResolverProvider",
        "conflictResolverModel",
        "conflictResolverEffort",
        "experimentJudgeProvider",
        "experimentJudgeModel",
        "experimentJudgeEffort",
        "wslCommitGenProvider",
        "wslCommitGenModel",
        "wslCommitGenEffort",
        "wslTitleGenProvider",
        "wslTitleGenModel",
        "wslTitleGenEffort",
        "wslConflictResolverProvider",
        "wslConflictResolverModel",
        "wslConflictResolverEffort",
        "remoteAccessAdvertisedUrl",
        "worktreeBasePath",
        "wslWorktreeBasePath",
        "crossagentRoutingGuide",
    ];
    let booleans = [
        "commitGenFast",
        "titleGenFast",
        "conflictResolverFast",
        "experimentJudgeFast",
        "wslCommitGenFast",
        "wslTitleGenFast",
        "wslConflictResolverFast",
        "collapseTerminalComposer",
        "showAllPermissionModes",
        "launchAtStartup",
        "startMinimized",
        "closeToTray",
        "remoteAccessEnabled",
        "remoteAccessLanEnabled",
        "remoteAccessLanAllowed",
        "remoteAccessTailscaleHttps",
        "autoMarkDoneOnPrMerge",
        "homeScopeEnabled",
        "sidebarTranslucency",
        "colorfulProjectBadges",
        "codeWordWrap",
        "newsLineEnabled",
        "newsLineActivity",
        "threadDocksOrderCustomized",
        "autoShowTerminalPanel",
        "computerUseLockedUse",
        "computerUseLockedUseDimDisplay",
        "editorLspEnabled",
        "searchUseIgnoreFiles",
        "notificationsEnabled",
        "notificationSound",
        "remotePushEnabled",
        "remotePushRedactContent",
        "disableCliHookPlugin",
    ];
    for (field, value) in settings {
        let field = field.as_str();
        let valid = if strings.contains(&field) {
            value.is_string()
                && (field != "windowsShellArguments"
                    || value
                        .as_str()
                        .is_some_and(|s| s.encode_utf16().count() <= 8192))
        } else if booleans.contains(&field) {
            value.is_boolean()
        } else {
            match field {
                "locale" => matches!(
                    value.as_str(),
                    Some(
                        "system"
                            | "en"
                            | "es"
                            | "ru"
                            | "uk"
                            | "zh-CN"
                            | "ja"
                            | "pt-BR"
                            | "de"
                            | "fr"
                            | "ko"
                            | "pl"
                            | "vi"
                            | "tr"
                    )
                ),
                "gitTextLanguage" => matches!(
                    value.as_str(),
                    Some(
                        "match-app"
                            | "en"
                            | "es"
                            | "ru"
                            | "uk"
                            | "zh-CN"
                            | "ja"
                            | "pt-BR"
                            | "de"
                            | "fr"
                            | "ko"
                            | "pl"
                            | "vi"
                            | "tr"
                    )
                ),
                "themeMode" => matches!(value.as_str(), Some("system" | "light" | "dark")),
                "terminalPosition" => matches!(value.as_str(), Some("right" | "bottom")),
                "conflictResolverPresentationMode" | "wslConflictResolverPresentationMode" => {
                    matches!(value.as_str(), Some("terminal" | "gui"))
                }
                "followUpBehavior" => matches!(value.as_str(), Some("steer" | "queue")),
                "threadDocksPlacement" => matches!(value.as_str(), Some("composer" | "right")),
                "cliPickerTarget" => {
                    matches!(value.as_str(), Some("ask" | "terminal" | "composer"))
                }
                "threadRemoveAction" => matches!(value.as_str(), Some("archive" | "delete")),
                "newThreadMode" | "gitReviewMode" => {
                    matches!(value.as_str(), Some("page" | "panel"))
                }
                "worktreeStorageMode" => {
                    matches!(value.as_str(), Some("global" | "project-relative"))
                }
                "prCreateMode" => matches!(value.as_str(), Some("dialog" | "auto")),
                "prAutomationDefault" => matches!(value.as_str(), Some("off" | "fix" | "merge")),
                "prMergeMethod" => matches!(value.as_str(), Some("merge" | "squash" | "rebase")),
                "commitDefaultAction" => matches!(
                    value.as_str(),
                    Some("commit" | "commit-push" | "commit-push-pr")
                ),
                "notificationFilter" => matches!(value.as_str(), Some("unfocused" | "all")),
                "usageDisplayMode" => matches!(value.as_str(), Some("used" | "remaining")),
                "chatWidth" => matches!(value.as_str(), Some("standard" | "wide" | "full")),
                "uiDensity" => {
                    matches!(value.as_str(), Some("compact" | "comfortable" | "spacious"))
                }
                "interfaceContrast" => value
                    .as_i64()
                    .is_some_and(|contrast| (80..=140).contains(&contrast)),
                "uiFontFamily" | "codeFontFamily" => value.as_str().is_some_and(|family| {
                    family.encode_utf16().count() <= 256
                        && !family.chars().any(|ch| ch.is_control())
                }),
                "threadDocksOrder" => value.as_array().is_some_and(|items| {
                    items.iter().all(|item| {
                        item.as_str()
                            .is_some_and(|kind| THREAD_DOCK_KINDS.contains(&kind))
                    })
                }),
                _ => true,
            }
        };
        if !valid {
            return Err(SettingsAuthorityError::corrupt(format!(
                "Shared settings contain an invalid {field} value."
            )));
        }
    }
    Ok(())
}

fn valid_frontend_choice(value: &Value) -> bool {
    value == false || (poracode_hello::backend::FRONTEND_AVAILABLE && value == true)
}

fn decode_settings_update(
    raw: &Map<String, Value>,
) -> Result<Map<String, Value>, SettingsAuthorityError> {
    if raw
        .get("bloodHelpersBackend")
        .is_some_and(|v| v != "rust" && v != "blood")
        || raw
            .get("bloodFrontend")
            .is_some_and(|v| !valid_frontend_choice(v))
    {
        return Err(SettingsAuthorityError::invalid(
            "Invalid experimental runtime choice.",
        ));
    }
    decode_settings_map(raw).map_err(|error| match error {
        SettingsAuthorityError::Corrupt { message } => SettingsAuthorityError::invalid(message),
        other => other,
    })
}

fn decode_settings_map(
    raw: &Map<String, Value>,
) -> Result<Map<String, Value>, SettingsAuthorityError> {
    validate_common_settings(raw)?;
    let mut settings = Map::new();
    for (key, value) in raw {
        if key == SETTINGS_DOCUMENT_VERSION_KEY {
            continue;
        }
        settings.insert(key.clone(), value.clone());
    }

    // Ensure `privacy` defaults fail-closed and `nativeCrashDumps` stays gated on `crashReports`.
    let privacy = normalize_privacy_value(settings.get("privacy"))?;
    settings.insert("privacy".to_owned(), privacy);

    // Re-insert split agent docks in memory if `threadDocksOrder` is present.
    if let Some(order_val) = settings.get("threadDocksOrder") {
        let Some(arr) = order_val.as_array() else {
            return Err(SettingsAuthorityError::corrupt(
                "Shared settings contain an invalid threadDocksOrder value.",
            ));
        };
        let mut raw_order = Vec::with_capacity(arr.len());
        for entry in arr {
            let Some(kind) = entry.as_str() else {
                return Err(SettingsAuthorityError::corrupt(
                    "Shared settings contain a non-string threadDocksOrder entry.",
                ));
            };
            raw_order.push(kind.to_owned());
        }
        let normalized = normalize_thread_docks_order(&raw_order)
            .into_iter()
            .map(Value::String)
            .collect();
        settings.insert("threadDocksOrder".to_owned(), Value::Array(normalized));
    }

    // Validate list-entry uniqueness across `SETTINGS_LIST_FIELDS`.
    for field in SETTINGS_LIST_FIELDS {
        if let Some(arr) = settings.get(field) {
            let Some(items) = arr.as_array() else {
                return Err(SettingsAuthorityError::corrupt(format!(
                    "Shared settings contain an invalid {field} list."
                )));
            };
            let mut seen = HashSet::with_capacity(items.len());
            for item in items {
                let id = settings_list_entry_id(field, item)?;
                if !seen.insert(id) {
                    return Err(SettingsAuthorityError::corrupt(format!(
                        "Shared settings contain duplicate {field} identities."
                    )));
                }
            }
        }
    }

    Ok(settings)
}

fn normalize_privacy_value(existing: Option<&Value>) -> Result<Value, SettingsAuthorityError> {
    match existing {
        None => Ok(json!({
            "productAnalytics": false,
            "crashReports": false,
            "nativeCrashDumps": false,
            "consentDecided": false,
        })),
        Some(Value::Object(obj)) => {
            let bool_or_err = |key: &str| -> Result<bool, SettingsAuthorityError> {
                match obj.get(key) {
                    None => Ok(false),
                    Some(Value::Bool(b)) => Ok(*b),
                    Some(_) => Err(SettingsAuthorityError::corrupt(format!(
                        "Shared settings contain an invalid privacy.{key} value."
                    ))),
                }
            };
            let product_analytics = bool_or_err("productAnalytics")?;
            let crash_reports = bool_or_err("crashReports")?;
            let native_crash_dumps = bool_or_err("nativeCrashDumps")? && crash_reports;
            let consent_decided = bool_or_err("consentDecided")?;
            Ok(json!({
                "productAnalytics": product_analytics,
                "crashReports": crash_reports,
                "nativeCrashDumps": native_crash_dumps,
                "consentDecided": consent_decided,
            }))
        }
        Some(_) => Err(SettingsAuthorityError::corrupt(
            "Shared settings contain an invalid privacy value.",
        )),
    }
}

fn enforce_subject_policy(
    subject: &SettingsSubject,
    options: SettingsWriteOptions,
) -> Result<(), SettingsAuthorityError> {
    let field = subject.top_level_field();
    if field == "privacy" && !options.allow_privacy_write {
        return Err(SettingsAuthorityError::forbidden(
            "privacy_write_forbidden",
            "privacy",
            "Untrusted or agent callers cannot modify telemetry consent (privacy).",
        ));
    }
    if OWNER_MANAGED_FIELDS.contains(&field) && !options.allow_owner_managed_write {
        return Err(SettingsAuthorityError::forbidden(
            "owner_managed_field_forbidden",
            field,
            format!("Caller cannot modify owner-managed field '{field}'."),
        ));
    }
    Ok(())
}

fn check_transaction_size(value: &Value) -> Result<(), SettingsAuthorityError> {
    let encoded_len = serde_json::to_vec(value)
        .map(|buf| buf.len())
        .map_err(|error| SettingsAuthorityError::invalid(error.to_string()))?;
    if encoded_len > MAX_SETTINGS_TRANSACTION_BYTES {
        return Err(SettingsAuthorityError::Overloaded {
            reason: "request-too-large",
            message: "Settings transaction payload exceeds 16 MiB limit.".to_owned(),
        });
    }
    Ok(())
}

fn assert_only_declared_subjects_changed(
    before: &Map<String, Value>,
    after: &Map<String, Value>,
    subjects: &[SettingsSubject],
) -> Result<(), SettingsAuthorityError> {
    let mut left = before.clone();
    let mut right = after.clone();
    for map in [&mut left, &mut right] {
        for subject in subjects {
            apply_subject_to_raw(map, subject, None)?;
            if let SettingsSubject::AgentSetting { agent_kind, .. } = subject
                && let Some(Value::Object(agents)) = map.get_mut("agentSettings")
                && agents
                    .get(agent_kind)
                    .and_then(Value::as_object)
                    .is_some_and(Map::is_empty)
            {
                agents.remove(agent_kind);
            }
        }
    }
    if canonical_settings_json(&Value::Object(left))
        != canonical_settings_json(&Value::Object(right))
    {
        return Err(SettingsAuthorityError::invalid(
            "Mutation changed an undeclared settings subject.",
        ));
    }
    Ok(())
}

fn collect_all_subjects(
    settings: &Map<String, Value>,
) -> Result<Vec<SettingsSubject>, SettingsAuthorityError> {
    let mut subjects = Vec::new();
    for field in settings.keys() {
        subjects.push(SettingsSubject::Field {
            field: field.clone(),
        });
    }
    for field in SETTINGS_ENTRY_FIELDS {
        if let Some(entries) = settings.get(field).and_then(Value::as_object) {
            for key in entries.keys() {
                subjects.push(SettingsSubject::Entry {
                    field: field.to_owned(),
                    key: key.clone(),
                });
            }
        }
    }
    if let Some(agents) = settings.get("agentSettings").and_then(Value::as_object) {
        for (agent_kind, entries_val) in agents {
            if let Some(entries) = entries_val.as_object() {
                for key in entries.keys() {
                    subjects.push(SettingsSubject::AgentSetting {
                        agent_kind: agent_kind.clone(),
                        key: key.clone(),
                    });
                }
            }
        }
    }
    for field in SETTINGS_LIST_FIELDS {
        if let Some(items) = settings.get(field).and_then(Value::as_array) {
            for item in items {
                let key = settings_list_entry_id(field, item)?;
                subjects.push(SettingsSubject::ListEntry {
                    field: field.to_owned(),
                    key,
                });
            }
        }
    }
    Ok(subjects)
}

fn collect_affected_subjects(
    declared: &[SettingsSubject],
    previous_all: &[SettingsSubject],
    next_all: &[SettingsSubject],
) -> Vec<SettingsSubject> {
    let mut map: BTreeMap<String, SettingsSubject> = BTreeMap::new();
    let mut replaced_fields = HashSet::new();
    for subject in declared {
        map.insert(subject.id(), subject.clone());
        let parent = SettingsSubject::Field {
            field: subject.top_level_field().to_owned(),
        };
        map.insert(parent.id(), parent);
        if matches!(subject, SettingsSubject::Field { .. }) {
            replaced_fields.insert(subject.top_level_field().to_owned());
        }
    }
    if !replaced_fields.is_empty() {
        for subject in previous_all.iter().chain(next_all.iter()) {
            if !matches!(subject, SettingsSubject::Field { .. })
                && replaced_fields.contains(subject.top_level_field())
            {
                map.insert(subject.id(), subject.clone());
            }
        }
    }
    map.into_values().collect()
}

fn diff_top_level_fields(
    before: &Map<String, Value>,
    after: &Map<String, Value>,
) -> Vec<SettingsSubject> {
    let mut all_keys = BTreeSet::new();
    for key in before.keys() {
        all_keys.insert(key.as_str());
    }
    for key in after.keys() {
        all_keys.insert(key.as_str());
    }
    all_keys
        .into_iter()
        .filter(|key| !canonical_option_eq(before.get(*key), after.get(*key)))
        .map(|key| SettingsSubject::Field {
            field: key.to_owned(),
        })
        .collect()
}

fn canonical_option_eq(left: Option<&Value>, right: Option<&Value>) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(l), Some(r)) => canonical_settings_json(l) == canonical_settings_json(r),
        _ => false,
    }
}

fn is_known_or_default_field(field: &str) -> bool {
    field == "privacy"
        || field == "threadDocksOrder"
        || field == "crews"
        || field == "wslCrews"
        || field == "agentSettings"
        || SETTINGS_ENTRY_FIELDS.contains(&field)
        || SETTINGS_LIST_FIELDS.contains(&field)
}

fn build_subject_state(
    settings: &Map<String, Value>,
    counters: &HashMap<String, u64>,
    subject: &SettingsSubject,
) -> SettingsSubjectState {
    let id = subject.id();
    let revision = settings_subject_revision(settings, subject);
    let counter = counters.get(&id).copied().unwrap_or(0);
    let value = get_settings_subject_value(settings, subject).cloned();
    SettingsSubjectState {
        subject: subject.clone(),
        revision,
        counter,
        value,
    }
}

fn build_snapshot(authority_id: &str, state: &AuthorityState) -> SettingsSnapshot {
    let subjects = collect_all_subjects(&state.settings).unwrap_or_default();
    let mut revisions = BTreeMap::new();
    let mut counters = BTreeMap::new();
    for subject in subjects {
        let id = subject.id();
        let rev = settings_subject_revision(&state.settings, &subject);
        let cnt = state.subject_counters.get(&id).copied().unwrap_or(0);
        revisions.insert(id.clone(), rev);
        counters.insert(id, cnt);
    }
    SettingsSnapshot {
        authority_id: authority_id.to_owned(),
        sequence: state.sequence,
        document_version: state.document_version,
        settings: state.settings.clone(),
        revisions,
        counters,
    }
}

struct ParsedTxEdit {
    subject: SettingsSubject,
    expected_revision: String,
    value: Option<Value>,
}

struct ParsedTxMutation {
    authority_id: String,
    edits: Vec<ParsedTxEdit>,
}

fn subject_state_to_wire(state: &SettingsSubjectState) -> Value {
    let mut obj = Map::new();
    obj.insert(
        "subject".to_owned(),
        serde_json::to_value(&state.subject).unwrap_or(Value::Null),
    );
    obj.insert("revision".to_owned(), Value::String(state.revision.clone()));
    if let Some(val) = &state.value {
        obj.insert("value".to_owned(), val.clone());
    }
    Value::Object(obj)
}

fn is_valid_settings_revision(revision: &str) -> bool {
    if revision == SETTINGS_MISSING_REVISION {
        return true;
    }
    let Some(hex) = revision.strip_prefix("s1:") else {
        return false;
    };
    hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn parse_transaction_mutation(
    mutation: &Value,
) -> Result<ParsedTxMutation, SettingsAuthorityError> {
    let Some(obj) = mutation.as_object() else {
        return Err(SettingsAuthorityError::invalid(
            "Settings transaction must be a JSON object.",
        ));
    };
    for key in obj.keys() {
        if !matches!(key.as_str(), "version" | "authorityId" | "edits") {
            return Err(SettingsAuthorityError::invalid(format!(
                "Unexpected settings transaction field '{key}'."
            )));
        }
    }
    let version = obj.get("version").and_then(Value::as_u64);
    if version != Some(SETTINGS_TRANSACTION_VERSION) {
        return Err(SettingsAuthorityError::invalid(
            "Settings transaction version must be 1.",
        ));
    }
    let authority_id = obj
        .get("authorityId")
        .and_then(Value::as_str)
        .filter(|id| Uuid::parse_str(id).is_ok())
        .ok_or_else(|| {
            SettingsAuthorityError::invalid(
                "Settings transaction authorityId must be a valid UUID.",
            )
        })?
        .to_owned();
    let edits_arr = obj.get("edits").and_then(Value::as_array).ok_or_else(|| {
        SettingsAuthorityError::invalid("Settings transaction edits must be an array.")
    })?;
    if edits_arr.is_empty() || edits_arr.len() > 256 {
        return Err(SettingsAuthorityError::invalid(
            "Settings transaction must include between 1 and 256 edits.",
        ));
    }
    let mut edits = Vec::with_capacity(edits_arr.len());
    for raw_edit in edits_arr {
        let Some(edit_obj) = raw_edit.as_object() else {
            return Err(SettingsAuthorityError::invalid(
                "Each settings edit must be a JSON object.",
            ));
        };
        let operation = edit_obj
            .get("operation")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                SettingsAuthorityError::invalid("Settings edit operation is required.")
            })?;
        let allowed_keys: &[&str] = match operation {
            "set" => &["subject", "expectedRevision", "operation", "value"],
            "delete" => &["subject", "expectedRevision", "operation"],
            _ => {
                return Err(SettingsAuthorityError::invalid(format!(
                    "Unsupported settings edit operation '{operation}'."
                )));
            }
        };
        for key in edit_obj.keys() {
            if !allowed_keys.contains(&key.as_str()) {
                return Err(SettingsAuthorityError::invalid(format!(
                    "Unexpected settings edit field '{key}'."
                )));
            }
        }
        let subject_val = edit_obj
            .get("subject")
            .ok_or_else(|| SettingsAuthorityError::invalid("Settings edit subject is required."))?;
        let subject: SettingsSubject =
            serde_json::from_value(subject_val.clone()).map_err(|err| {
                SettingsAuthorityError::invalid(format!("Invalid settings subject: {err}"))
            })?;
        let expected_revision = edit_obj
            .get("expectedRevision")
            .and_then(Value::as_str)
            .filter(|rev| is_valid_settings_revision(rev))
            .ok_or_else(|| {
                SettingsAuthorityError::invalid("Settings edit expectedRevision is invalid.")
            })?
            .to_owned();
        let value = if operation == "set" {
            let val = edit_obj.get("value").ok_or_else(|| {
                SettingsAuthorityError::invalid("Settings 'set' edit requires a value.")
            })?;
            Some(val.clone())
        } else {
            None
        };
        edits.push(ParsedTxEdit {
            subject,
            expected_revision,
            value,
        });
    }
    Ok(ParsedTxMutation {
        authority_id,
        edits,
    })
}

fn hex_lower(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(DIGITS[usize::from(b >> 4)] as char);
        out.push(DIGITS[usize::from(b & 0x0f)] as char);
    }
    out
}

enum AtomicWriteError {
    BaselineMismatch,
    Io(String),
}

fn read_settings_file(path: &Path) -> Result<Option<String>, SettingsAuthorityError> {
    read_settings_raw(path).map_err(|message| SettingsAuthorityError::Io { message })
}

fn read_settings_raw(path: &Path) -> Result<Option<String>, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
            Err("Managed settings path is not a regular file".to_owned())
        }
        Ok(_) => fs::read_to_string(path)
            .map(Some)
            .map_err(|error| format!("Cannot read settings document: {error}")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("Cannot inspect settings document: {error}")),
    }
}

fn atomic_replace_settings_file(
    root: &Path,
    target: &Path,
    expected_contents: Option<&str>,
    contents: &str,
) -> Result<Option<String>, AtomicWriteError> {
    fs::create_dir_all(root)
        .map_err(|error| AtomicWriteError::Io(format!("Cannot create settings root: {error}")))?;
    let current = read_settings_raw(target).map_err(AtomicWriteError::Io)?;
    if current.as_deref() != expected_contents {
        return Err(AtomicWriteError::BaselineMismatch);
    }

    let temporary = root.join(format!("settings.json.{}.tmp", Uuid::new_v4().simple()));
    let mut cleanup = TempFileGuard {
        path: temporary.clone(),
        created: false,
        committed: false,
    };

    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary).map_err(|error| {
        AtomicWriteError::Io(format!("Cannot create settings temp file: {error}"))
    })?;
    cleanup.created = true;
    file.write_all(contents.as_bytes()).map_err(|error| {
        AtomicWriteError::Io(format!("Cannot write settings document: {error}"))
    })?;
    file.sync_all()
        .map_err(|error| AtomicWriteError::Io(format!("Cannot sync settings document: {error}")))?;
    drop(file);

    for attempt in 0..=RENAME_RETRIES {
        let recheck = read_settings_raw(target).map_err(AtomicWriteError::Io)?;
        if recheck.as_deref() != expected_contents {
            return Err(AtomicWriteError::BaselineMismatch);
        }
        match fs::rename(&temporary, target) {
            Ok(()) => break,
            Err(error) if retryable_rename(&error) && attempt < RENAME_RETRIES => {
                thread::sleep(RENAME_RETRY_DELAY);
            }
            Err(error) => {
                return Err(AtomicWriteError::Io(format!(
                    "Cannot replace settings document: {error}"
                )));
            }
        }
    }
    cleanup.committed = true;

    #[cfg(unix)]
    let directory_sync_error = fs::File::open(root)
        .and_then(|directory| directory.sync_all())
        .err()
        .map(|error| error.to_string());
    #[cfg(not(unix))]
    let directory_sync_error: Option<String> = None;

    Ok(directory_sync_error)
}

fn retryable_rename(error: &std::io::Error) -> bool {
    #[cfg(windows)]
    {
        matches!(error.raw_os_error(), Some(5 | 32 | 33))
            || matches!(error.kind(), std::io::ErrorKind::PermissionDenied)
    }
    #[cfg(unix)]
    {
        matches!(error.raw_os_error(), Some(1 | 13 | 16))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = error;
        false
    }
}

/// Error returned by [`write_compat_settings_patch`].
#[derive(Debug)]
pub enum CompatSettingsWriteError {
    Conflict {
        current_version: i64,
    },
    ForbiddenSettingKey(String),
    Forbidden {
        code: &'static str,
        field: String,
        message: String,
    },
    Invalid(String),
    Failure {
        status: u16,
        code: &'static str,
        message: &'static str,
    },
}

/// Read the authoritative settings document envelope (`{ settings: { "shared-settings": ... }, version, settingsVersion }`),
/// preferring `<root>/settings.json` via [`SettingsAuthority`] once populated
/// on disk or mutated in-process, and falling back to legacy SQLite state when
/// no `<root>/settings.json` exists yet.
pub fn read_compat_settings_doc(
    settings: Option<&SettingsAuthority>,
    db: Option<&crate::db::EmbeddedDb>,
) -> Result<Value, String> {
    if let Some(auth) = settings
        && (auth.sequence() > 0 || auth.persisted_contents().is_some())
    {
        let snap = auth.read_full().map_err(|e| e.to_string())?;
        let ver = i64::try_from(snap.sequence).unwrap_or(i64::MAX);
        let mut app_state = db
            .and_then(|database| database.settings().ok())
            .and_then(|doc| doc.get("appState").and_then(Value::as_object).cloned())
            .unwrap_or_default();
        app_state.insert(
            crate::db::SETTINGS_KEY.to_owned(),
            Value::Object(snap.settings.clone()),
        );
        let mut settings_obj = app_state.clone();
        for (k, v) in &snap.settings {
            if k != crate::db::SETTINGS_KEY && k != crate::db::SETTINGS_VERSION_KEY {
                settings_obj.insert(k.clone(), v.clone());
            }
        }
        return Ok(json!({
            "settings": Value::Object(settings_obj),
            "appState": Value::Object(app_state),
            "version": ver,
            "settingsVersion": ver,
        }));
    }
    match db {
        Some(database) => database.settings(),
        None => Ok(json!({
            "settings": { crate::db::SETTINGS_KEY: {} },
            "appState": {},
            "version": 0,
            "settingsVersion": 0,
        })),
    }
}

/// Read the merged `shared-settings` JSON object + version via [`read_compat_settings_doc`].
pub fn read_compat_shared_object(
    settings: Option<&SettingsAuthority>,
    db: Option<&crate::db::EmbeddedDb>,
) -> Result<(Value, i64), String> {
    if let Some(auth) = settings {
        let state = auth.lock_state();
        if state.sequence > 0 || state.persisted_contents.is_some() {
            let version = i64::try_from(state.sequence).unwrap_or(i64::MAX);
            return Ok((Value::Object(state.settings.clone()), version));
        }
    }
    let doc = read_compat_settings_doc(settings, db)?;
    let obj = doc
        .get("settings")
        .and_then(|s| s.get(crate::db::SETTINGS_KEY).or(Some(s)))
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));
    let ver = doc
        .get("version")
        .or_else(|| doc.get("settingsVersion"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    Ok((obj, ver))
}

/// The settings a paired client may change.
static REMOTE_SETTINGS_KEYS: std::sync::LazyLock<HashSet<String>> =
    std::sync::LazyLock::new(|| {
        serde_json::from_str(include_str!("remote_settings_keys.json")).unwrap_or_default()
    });

/// What a paired client may read, as `remoteSettingsSchema` does: the settings
/// it may change and two it only displays, without agent secrets. Everything
/// else, such as MCP definitions and profiles, stays on the host.
pub(crate) fn remote_settings_view(settings: &Value) -> Value {
    let mut view: Map<String, Value> = settings
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(key, _)| {
            REMOTE_SETTINGS_KEYS.contains(*key)
                || matches!(key.as_str(), "newsLineEnabled" | "newsLineActivity")
        })
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    if let Some(agents) = view.get_mut("agentSettings") {
        for (agent, key) in withheld_agent_settings() {
            if let Some(values) = agents.get_mut(agent).and_then(Value::as_object_mut) {
                values.remove(key);
            }
        }
    }
    Value::Object(view)
}

/// [`remote_settings_view`] of the document [`read_compat_settings_doc`] returns,
/// for the reads that keep its shape.
pub(crate) fn remote_settings_document(doc: &Value) -> Value {
    let view = remote_settings_view(&doc["settings"][crate::db::SETTINGS_KEY]);
    let mut settings = view.clone();
    settings[crate::db::SETTINGS_KEY] = view.clone();
    json!({
        "settings": settings,
        "appState": { crate::db::SETTINGS_KEY: view },
        "version": doc["version"],
        "settingsVersion": doc["settingsVersion"],
    })
}

/// Merge a top-level patch into `<root>/settings.json` via [`SettingsAuthority`]
/// (or legacy SQLite when [`SettingsAuthority`] is unset), enforcing forbidden
/// secret-key checks, optimistic CAS, and `EventBus` broadcast.
/// The part of `patch` that a paired client may change. Other settings start
/// processes or open the host to the network, so they are dropped here, as the
/// client's own schema does. Secret keys stay in, for the write to refuse.
/// `protocol.test.ts` keeps the key list equal to `REMOTE_SETTINGS_KEYS`.
pub(crate) fn remote_settings_patch(patch: &Value) -> Value {
    let mut patch = patch.clone();
    if let Some(fields) = patch.as_object_mut() {
        fields.retain(|key, value| {
            REMOTE_SETTINGS_KEYS.contains(key)
                || crate::db::find_forbidden_setting_key(&json!({ key.as_str(): value })).is_some()
        });
    }
    patch
}

pub fn write_compat_settings_patch(
    settings: Option<&SettingsAuthority>,
    db: Option<&crate::db::EmbeddedDb>,
    events: &crate::events::EventBus,
    patch: &Value,
    expected_version: Option<i64>,
    allow_privacy_write: bool,
    check_forbidden_keys: bool,
) -> Result<(Value, i64), CompatSettingsWriteError> {
    let Some(patch_map) = patch.as_object() else {
        return Err(CompatSettingsWriteError::Invalid(
            "Settings patch must be a JSON object.".to_owned(),
        ));
    };
    if check_forbidden_keys {
        let redacted_mcp = patch_map
            .get("mcpServers")
            .and_then(Value::as_array)
            .is_some_and(|servers| {
                servers.iter().any(|server| {
                    server
                        .get("transport")
                        .is_some_and(crate::app_controls::contains_mcp_redaction)
                })
            });
        let redacted_instances = patch_map
            .get("agentInstances")
            .and_then(Value::as_object)
            .is_some_and(|instances| {
                instances.values().any(|instance| {
                    instance
                        .get("environment")
                        .and_then(Value::as_object)
                        .is_some_and(|environment| {
                            environment.values().any(|variable| {
                                variable.as_object().is_some_and(|fields| {
                                    fields.contains_key("sensitive")
                                        && !fields.contains_key("value")
                                })
                            })
                        })
                })
            });
        if redacted_mcp || redacted_instances {
            return Err(CompatSettingsWriteError::Invalid(
                "Redacted credentials cannot be saved through general settings. Use the dedicated settings controls."
                    .to_owned(),
            ));
        }
    }
    if check_forbidden_keys && let Some(forbidden) = crate::db::find_forbidden_setting_key(patch) {
        return Err(CompatSettingsWriteError::ForbiddenSettingKey(forbidden));
    }
    if let Some(auth) = settings {
        let expected_u64 = match expected_version {
            None => None,
            Some(v) if v < 0 => {
                return Err(CompatSettingsWriteError::Invalid(
                    "expectedVersion must be a non-negative integer.".to_owned(),
                ));
            }
            Some(v) => Some(u64::try_from(v).unwrap_or(u64::MAX)),
        };
        let commit = auth
            .patch(
                patch_map.clone(),
                expected_u64,
                SettingsWriteOptions {
                    allow_privacy_write,
                    allow_owner_managed_write: true,
                },
            )
            .map_err(|err| match err {
                SettingsAuthorityError::Conflict { sequence, .. } => {
                    CompatSettingsWriteError::Conflict {
                        current_version: i64::try_from(sequence).unwrap_or(i64::MAX),
                    }
                }
                SettingsAuthorityError::Forbidden {
                    code,
                    field,
                    message,
                } => CompatSettingsWriteError::Forbidden {
                    code,
                    field,
                    message,
                },
                SettingsAuthorityError::Corrupt { .. }
                | SettingsAuthorityError::Io { .. }
                | SettingsAuthorityError::Overloaded { .. } => CompatSettingsWriteError::Failure {
                    status: err.http_status(),
                    code: err.code(),
                    message: "The host could not save settings.",
                },
                SettingsAuthorityError::Invalid { message } => {
                    CompatSettingsWriteError::Invalid(message)
                }
                SettingsAuthorityError::UnsupportedVersion { version } => {
                    CompatSettingsWriteError::Invalid(format!(
                        "Unsupported settings document version {version}."
                    ))
                }
            })?;
        let new_version = i64::try_from(commit.sequence).unwrap_or(i64::MAX);
        let merged_value = commit.settings;
        events.publish(json!({
            "type": "settings-updated",
            "kind": "settings-updated",
            "version": new_version,
            "settings": merged_value.clone(),
        }));
        return Ok((merged_value, new_version));
    }

    let database = db.ok_or(CompatSettingsWriteError::Failure {
        status: 500,
        code: "settings_io_error",
        message: "The host database is not configured.",
    })?;
    database
        .update_shared_settings(patch, expected_version, events)
        .map_err(|err| match err {
            crate::db::SettingsUpdateError::Conflict { current_version } => {
                CompatSettingsWriteError::Conflict { current_version }
            }
            crate::db::SettingsUpdateError::Storage => CompatSettingsWriteError::Failure {
                status: 500,
                code: "settings_io_error",
                message: "The host could not save settings.",
            },
            crate::db::SettingsUpdateError::Invalid(msg) => CompatSettingsWriteError::Invalid(msg),
        })
}

mod retired_kinds;

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests;
