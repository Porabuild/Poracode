//! Native Provider Usage subsystem (`UsageService`) for `poracode-hostd`.
//!
//! Collects real provider quota snapshots across built-in providers and
//! `settings.agentInstances` profiles behind a declarative collector table,
//! unseals `lc-safe:v1:` secrets from `provider-secrets.json`, reads native
//! OS credential vaults, persists `usage-cache.json` (v24), computes
//! `ringLayouts`, and emits `provider-usage` / `provider-usage-all` events.

mod claude_cost;
pub mod collectors;
pub mod ring_layouts;
pub mod secrets;

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::auth::sha256_hex;
use poracode_forge_http::tls_config;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::db::EmbeddedDb;
use crate::events::EventBus;
use crate::settings_authority::SettingsAuthority;

use collectors::{
    BUILTIN_COLLECTORS, CollectorContext, CollectorSpec, epoch_ms_now, extract_profile_targets,
    find_collector_spec,
};
use ring_layouts::compute_ring_layouts;
use secrets::UsageSecretStore;

// Version 24 drops cached v23 empty-window Muse snapshots from
// `server_sent_no_usage` so Muse refreshes immediately with 0% bars and plan.
pub const USAGE_CACHE_VERSION: u32 = 24;
const DEFAULT_REFRESH_INTERVAL_MS: u64 = 5 * 60_000;
const MIN_REFRESH_INTERVAL_MS: u64 = 2 * 60_000;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS: u64 = 5 * 60_000;
/// Cap individual condvar waits so wall-clock jumps across system sleep/wake
/// trigger overdue refreshes promptly instead of waiting out a frozen monotonic
/// timer.
const WAKE_CHECK_SLICE: Duration = Duration::from_secs(30);

#[derive(Debug, Serialize, Deserialize)]
struct UsageCacheFile {
    version: u32,
    snapshots: Vec<Value>,
    #[serde(default, rename = "claudeProfileScopes")]
    claude_profile_scopes: BTreeMap<String, String>,
    #[serde(default, rename = "rateLimitAttempts")]
    rate_limit_attempts: BTreeMap<String, u32>,
}

struct CachedUsage {
    value: Value,
    scope: Option<String>,
}

impl CachedUsage {
    fn for_provider(&self, id: &str, scope: &Option<String>) -> Option<&Value> {
        if (id.contains(':') && self.scope.is_none()) || &self.scope != scope {
            return None;
        }
        if let Some(captured) = self.value.pointer("/credits/capturedAt")
            && !fresh_balance(captured.as_u64()?, epoch_ms_now())
        {
            return None;
        }
        Some(&self.value)
    }
}

fn fresh_balance(captured: u64, now: u64) -> bool {
    captured > 0 && captured <= now && now - captured < 86_400_000
}

fn profile_instance<'a>(id: &str, settings: &'a Value) -> Option<&'a Value> {
    id.split_once(':')?;
    let profiles = settings.get("agentInstances")?.as_object()?;
    profiles
        .iter()
        .rev()
        .find(|(key, instance)| {
            collectors::profile_identity(key, instance).is_some_and(|(key, _)| key == id)
        })
        .map(|(_, instance)| instance)
}

fn profile_scope_with_generation(instance: &Value, generation: Option<&str>) -> Option<String> {
    match generation {
        Some(generation) => Some(sha256_hex(
            &serde_json::to_string(&(instance, generation)).ok()?,
        )),
        None => Some(sha256_hex(&instance.to_string())),
    }
}

fn profile_scope(id: &str, settings: &Value) -> Option<String> {
    if let Some(spec) = BUILTIN_COLLECTORS.iter().find(|spec| spec.id == id) {
        return spec
            .account
            .and_then(|account| account(settings))
            .map(|account| sha256_hex(&account));
    }
    let instance = profile_instance(id, settings)?;
    let generation = collectors::profile_credential_generation(id, instance);
    profile_scope_with_generation(instance, generation.as_deref())
}

/// Reconcile a profile's pre-collection `scope` against `current_settings`.
///
/// When the collector itself renewed the profile's credential file in place,
/// `renewed_generation` holds the exact file generation written by that renewal:
/// we compute the expected scope from `(initial_instance, renewed_generation)`
/// and still compare it against `profile_scope(id, current_settings)` so any
/// external account swap, deletion, or `agentInstances` edit after renewal is
/// still rejected.
fn reconcile_profile_scope(
    id: &str,
    initial_settings: &Value,
    current_settings: &Value,
    renewed_generation: Option<&str>,
    scope: &mut Option<String>,
) -> bool {
    let current_scope = profile_scope(id, current_settings);
    if id.contains(':')
        && let Some(generation) = renewed_generation
        && let Some(cur_instance) = profile_instance(id, current_settings)
        && Some(cur_instance) == profile_instance(id, initial_settings)
    {
        let expected = profile_scope_with_generation(cur_instance, Some(generation));
        if expected.is_some() && expected == current_scope {
            *scope = expected;
            return true;
        }
        return false;
    }
    *scope == current_scope
}

fn configured_cache_ids(settings: &Value) -> Option<BTreeSet<String>> {
    let settings = settings.as_object()?;
    let mut ids: BTreeSet<String> = BUILTIN_COLLECTORS
        .iter()
        .map(|spec| spec.id.to_owned())
        .collect();
    if let Some(instances) = settings.get("agentInstances") {
        for (key, instance) in instances.as_object()? {
            let driver = instance
                .get("driver")
                .or_else(|| instance.get("kind"))?
                .as_str()?
                .trim();
            let raw_id = instance
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .unwrap_or(key);
            ids.insert(if raw_id.starts_with(&format!("{driver}:")) {
                raw_id.to_owned()
            } else {
                format!("{driver}:{raw_id}")
            });
        }
    }
    Some(ids)
}

fn estimates_enabled(settings: &Value) -> bool {
    settings
        .pointer("/usage/showEstimatedCost")
        .and_then(Value::as_bool)
        == Some(true)
}

fn apply_cost_visibility(snap: &mut Value, settings: &Value) {
    if !estimates_enabled(settings)
        && snap["cost"]["estimated"] == true
        && let Some(obj) = snap.as_object_mut()
    {
        obj.remove("cost");
    }
}

#[derive(Default)]
struct InFlightState {
    finished: bool,
    completed_ids: Option<Vec<String>>,
}

struct InFlightEntry {
    state: Mutex<InFlightState>,
    cv: Condvar,
}

#[derive(Clone)]
struct CollectionTarget {
    provider_id: String,
    spec: &'static CollectorSpec,
    env_overrides: BTreeMap<String, String>,
    isolated_home: bool,
}

#[derive(Default)]
struct RefreshState {
    reschedule: bool,
    all: bool,
    pending: BTreeSet<String>,
}

impl RefreshState {
    fn request(&mut self, ids: Option<Vec<String>>, settings: &Value) {
        if let Some(ids) = ids {
            if !self.all {
                // Keep queued demand bounded by configured providers even if a
                // client sends arbitrary IDs while a slow refresh is running.
                let profiles = settings.get("agentInstances").and_then(Value::as_object);
                self.pending.extend(ids.into_iter().filter(|id| {
                    BUILTIN_COLLECTORS.iter().any(|spec| spec.id == id)
                        || profiles.is_some_and(|profiles| {
                            profiles.iter().any(|(key, instance)| {
                                collectors::profile_identity(key, instance)
                                    .is_some_and(|(key, _)| &key == id)
                            })
                        })
                }));
            }
        } else {
            self.all = true;
            self.pending.clear();
        }
    }
}

struct UsageInner {
    base_dir: PathBuf,
    db: Arc<EmbeddedDb>,
    settings: Option<Arc<SettingsAuthority>>,
    events: Arc<EventBus>,
    secrets: Arc<UsageSecretStore>,
    http_agent: ureq::Agent,
    snapshots: Mutex<HashMap<String, CachedUsage>>,
    cost_scan: Mutex<()>,
    cancel_scan: tokio::sync::Notify,
    rate_limit_attempts: Mutex<HashMap<String, u32>>,
    in_flight: Mutex<HashMap<String, Arc<InFlightEntry>>>,
    shutdown: AtomicBool,
    /// Set for good: no credential is read and no quota is asked for.
    collection_disabled: AtomicBool,
    timer_wakeup: Condvar,
    timer_lock: Mutex<RefreshState>,
}

pub struct UsageService {
    inner: Arc<UsageInner>,
    timer_thread: Mutex<Option<JoinHandle<()>>>,
}

impl UsageService {
    pub fn new(
        base_dir: PathBuf,
        db: Arc<EmbeddedDb>,
        settings: Option<Arc<SettingsAuthority>>,
        events: Arc<EventBus>,
    ) -> Self {
        let http_agent = match tls_config() {
            Ok(tls) => ureq::Agent::config_builder()
                .http_status_as_error(false)
                .max_redirects(5)
                .max_idle_connections(0)
                .tls_config(tls)
                .timeout_global(Some(Duration::from_secs(15)))
                .build()
                .into(),
            Err(_) => ureq::Agent::config_builder()
                .http_status_as_error(false)
                .timeout_global(Some(Duration::from_secs(15)))
                .build()
                .into(),
        };
        let secrets = Arc::new(UsageSecretStore::new(base_dir.clone()));
        let inner = Arc::new(UsageInner {
            base_dir,
            db,
            settings,
            events,
            secrets,
            http_agent,
            snapshots: Mutex::new(HashMap::new()),
            cost_scan: Mutex::new(()),
            cancel_scan: tokio::sync::Notify::new(),
            rate_limit_attempts: Mutex::new(HashMap::new()),
            in_flight: Mutex::new(HashMap::new()),
            shutdown: AtomicBool::new(false),
            collection_disabled: AtomicBool::new(false),
            timer_wakeup: Condvar::new(),
            timer_lock: Mutex::new(RefreshState::default()),
        });
        if let Some(authority) = &inner.settings {
            let weak = Arc::downgrade(&inner);
            authority.add_commit_listener(Arc::new(move |commit| {
                if commit.changes.iter().any(|change| {
                    matches!(change.subject.top_level_field(), "usage" | "agentInstances")
                }) && let Some(inner) = weak.upgrade()
                {
                    let mut state = inner
                        .timer_lock
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    state.reschedule = true;
                    inner.timer_wakeup.notify_one();
                    drop(state);
                    if commit
                        .changes
                        .iter()
                        .any(|change| change.subject.top_level_field() == "agentInstances")
                    {
                        inner.read_settings_and_prune_cache();
                    }
                }
            }));
        }
        inner.load_cache_from_disk();
        inner.read_settings_and_prune_cache();
        Self {
            inner,
            timer_thread: Mutex::new(None),
        }
    }

    /// Turn collection off before anything asks for usage.
    pub fn disable_collection(&self) {
        self.inner
            .collection_disabled
            .store(true, Ordering::Release);
    }

    /// What every read answers while collection is off.
    fn disabled_response(&self) -> Option<Value> {
        self.inner
            .collection_disabled
            .load(Ordering::Acquire)
            .then(|| json!({ "snapshots": [], "fromCache": false }))
    }

    pub fn secret_store(&self) -> &Arc<UsageSecretStore> {
        &self.inner.secrets
    }

    pub fn clean_shutdown(&self) {
        let mut handle = {
            let mut thread_guard = self
                .timer_thread
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let _timer_guard = self
                .inner
                .timer_lock
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            self.inner.shutdown.store(true, Ordering::SeqCst);
            self.inner.timer_wakeup.notify_all();
            self.inner.cancel_scan.notify_one();
            thread_guard.take()
        };
        let active: Vec<Arc<InFlightEntry>> = self
            .inner
            .in_flight
            .lock()
            .map(|map| map.values().cloned().collect())
            .unwrap_or_default();
        for entry in active {
            let _guard = entry
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            entry.cv.notify_all();
        }
        if let Some(thread_handle) = handle.take() {
            let _ = thread_handle.join();
        }
    }

    fn ensure_auto_refresh_started(&self) {
        if self.inner.shutdown.load(Ordering::Acquire) || is_mock_agents_mode() {
            return;
        }
        let mut guard = self
            .timer_thread
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.inner.shutdown.load(Ordering::Acquire) || guard.is_some() {
            return;
        }

        let inner = Arc::clone(&self.inner);
        if let Ok(handle) = thread::Builder::new()
            .name("poracode-usage-refresh".to_owned())
            .spawn(move || auto_refresh_loop(&inner))
        {
            *guard = Some(handle);
        }
    }

    pub fn get_provider_usage(&self, params: &Value) -> Result<Value, String> {
        if let Some(response) = self.disabled_response() {
            return Ok(response);
        }
        self.ensure_auto_refresh_started();
        let settings_doc = if self.inner.snapshots.lock().is_ok_and(|g| g.is_empty()) {
            self.inner.read_settings_and_prune_cache()
        } else {
            self.inner.read_settings_doc()
        };
        let requested_ids = parse_requested_provider_ids(params);
        let selected_ring_groups = selected_ring_groups_from_settings(&settings_doc);
        let selected_ids = self
            .inner
            .resolve_target_ids(&settings_doc, requested_ids.as_deref());

        let snapshots = self
            .inner
            .cached_snapshots_for(&selected_ids, &settings_doc);
        let ring_layouts = compute_ring_layouts(&snapshots, &selected_ring_groups);

        if !is_mock_agents_mode()
            && !self.inner.shutdown.load(Ordering::Acquire)
            && self
                .inner
                .needs_background_refresh(&settings_doc, &selected_ids)
        {
            let mut state = self
                .inner
                .timer_lock
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.request(requested_ids, &settings_doc);
            self.inner.timer_wakeup.notify_one();
        }

        Ok(build_usage_response(snapshots, true, ring_layouts))
    }

    pub fn refresh_provider_usage(&self, params: &Value) -> Result<Value, String> {
        if let Some(response) = self.disabled_response() {
            return Ok(response);
        }
        self.ensure_auto_refresh_started();
        let requested_ids = parse_requested_provider_ids(params);
        let force = params["force"].as_bool() == Some(true);
        if force {
            secrets::forget_keychain_refusals();
        }
        if is_mock_agents_mode() {
            let settings_doc = self.inner.read_settings_doc();
            let selected_ids = self
                .inner
                .resolve_target_ids(&settings_doc, requested_ids.as_deref());
            let snapshots = self
                .inner
                .cached_snapshots_for(&selected_ids, &settings_doc);
            let ring_layouts = compute_ring_layouts(
                &snapshots,
                &selected_ring_groups_from_settings(&settings_doc),
            );
            return Ok(build_usage_response(snapshots, true, ring_layouts));
        }
        if requested_ids.is_none() {
            let doc = self.inner.read_settings_doc();
            let ids = self.inner.resolve_target_ids(&doc, None);
            self.inner.collect_and_publish(Some(&ids), force, false)
        } else {
            self.inner
                .collect_and_publish(requested_ids.as_deref(), force, false)
        }
    }
}

impl Drop for UsageService {
    fn drop(&mut self) {
        self.clean_shutdown();
    }
}

impl UsageInner {
    fn cache_path(&self) -> PathBuf {
        self.base_dir.join("cache").join("usage-cache.json")
    }

    fn load_cache_from_disk(&self) {
        let Ok(raw) = fs::read_to_string(self.cache_path()) else {
            return;
        };
        let Ok(cache) = serde_json::from_str::<UsageCacheFile>(&raw) else {
            return;
        };
        if cache.version != USAGE_CACHE_VERSION {
            return;
        }
        if let Ok(mut guard) = self.snapshots.lock() {
            for snap in cache.snapshots {
                if let Some(id) = snap["providerId"].as_str() {
                    guard.insert(
                        id.to_owned(),
                        CachedUsage {
                            scope: cache.claude_profile_scopes.get(id).cloned(),
                            value: snap,
                        },
                    );
                }
            }
        }
        if let Ok(mut attempts) = self.rate_limit_attempts.lock() {
            for (k, v) in cache.rate_limit_attempts {
                attempts.insert(k, v);
            }
        }
    }

    fn write_cache_to_disk(&self) {
        let (snapshots, claude_profile_scopes) = {
            let Ok(entries) = self.snapshots.lock() else {
                return;
            };
            let scopes = entries
                .iter()
                .filter_map(|(id, entry)| Some((id.clone(), entry.scope.clone()?)))
                .collect();
            (
                entries.values().map(|entry| entry.value.clone()).collect(),
                scopes,
            )
        };
        let attempts: BTreeMap<String, u32> = self
            .rate_limit_attempts
            .lock()
            .map(|g| g.iter().map(|(k, v)| (k.clone(), *v)).collect())
            .unwrap_or_default();
        let cache = UsageCacheFile {
            version: USAGE_CACHE_VERSION,
            snapshots,
            claude_profile_scopes,
            rate_limit_attempts: attempts,
        };
        let path = self.cache_path();
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(encoded) = serde_json::to_string(&cache) {
            let tmp = path.with_extension("tmp");
            if fs::write(&tmp, &encoded).is_ok() {
                let _ = crate::private_file::rename(&tmp, &path);
            }
        }
    }

    fn read_settings_and_prune_cache(&self) -> Value {
        // Hold both caches while reading settings so an older read cannot
        // remove entries published by a newer configuration.
        let mut snapshots = self
            .snapshots
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut attempts = self
            .rate_limit_attempts
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Ok((settings, _)) = crate::settings_authority::read_compat_shared_object(
            self.settings.as_deref(),
            Some(&self.db),
        ) else {
            return Value::Object(Map::new());
        };
        if let Some(ids) = configured_cache_ids(&settings) {
            snapshots.retain(|id, _| ids.contains(id));
            attempts.retain(|id, _| ids.contains(id));
        }
        settings
    }

    fn read_settings_doc(&self) -> Value {
        crate::settings_authority::read_compat_shared_object(
            self.settings.as_deref(),
            Some(&self.db),
        )
        .map(|(doc, _)| doc)
        .unwrap_or_else(|_| Value::Object(Map::new()))
    }

    fn build_targets(
        &self,
        settings_doc: &Value,
        requested_ids: Option<&[String]>,
    ) -> Vec<CollectionTarget> {
        let profile_targets = extract_profile_targets(settings_doc, &self.secrets, &self.base_dir);
        let mut by_id: BTreeMap<String, CollectionTarget> = BTreeMap::new();
        for spec in BUILTIN_COLLECTORS {
            by_id.insert(
                spec.id.to_owned(),
                CollectionTarget {
                    provider_id: spec.id.to_owned(),
                    spec,
                    env_overrides: collectors::default_env_overrides(
                        spec.id,
                        settings_doc,
                        &self.secrets,
                    ),
                    isolated_home: false,
                },
            );
        }
        for prof in profile_targets {
            if prof.spec.id == "claude" && !prof.isolated_home {
                continue;
            }
            by_id.insert(
                prof.provider_id.clone(),
                CollectionTarget {
                    provider_id: prof.provider_id,
                    spec: prof.spec,
                    env_overrides: prof.env_overrides,
                    isolated_home: prof.isolated_home,
                },
            );
        }

        if let Some(req) = requested_ids {
            let mut out = Vec::new();
            for id in req {
                if let Some(t) = by_id.get(id) {
                    out.push(t.clone());
                }
            }
            out
        } else {
            let mut ordered = Vec::new();
            for spec in BUILTIN_COLLECTORS {
                if let Some(t) = by_id.remove(spec.id) {
                    ordered.push(t);
                }
            }
            ordered.extend(by_id.into_values());
            ordered
        }
    }

    fn resolve_target_ids(
        &self,
        settings_doc: &Value,
        requested_ids: Option<&[String]>,
    ) -> Vec<String> {
        if let Some(req) = requested_ids {
            return req.to_vec();
        }
        let mut ids: Vec<String> = BUILTIN_COLLECTORS.iter().map(|c| c.id.to_owned()).collect();
        for prof in extract_profile_targets(settings_doc, &self.secrets, &self.base_dir) {
            if !(prof.spec.id == "claude" && !prof.isolated_home)
                && !ids.contains(&prof.provider_id)
            {
                ids.push(prof.provider_id);
            }
        }
        ids.retain(|id| usage_provider_enabled(settings_doc, id));
        ids
    }

    fn cached_snapshots_for(&self, selected_ids: &[String], settings: &Value) -> Vec<Value> {
        let scopes: Vec<_> = selected_ids
            .iter()
            .map(|id| (id, profile_scope(id, settings)))
            .collect();
        let guard = self
            .snapshots
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut out: Vec<Value> = scopes
            .iter()
            .filter_map(|(id, scope)| guard.get(*id)?.for_provider(id, scope).cloned())
            .collect();
        for snap in &mut out {
            apply_cost_visibility(snap, settings);
        }
        out
    }

    /// The distributions of enabled WSL projects.
    fn wsl_project_distros(&self) -> Vec<String> {
        let projects = self.db.execute_op("read_projects", &json!({}));
        projects
            .ok()
            .as_ref()
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|project| project["disabled"] != true)
            .filter(|project| project["location"]["kind"] == "wsl")
            .filter_map(|project| project["location"]["distro"].as_str())
            .map(str::to_owned)
            .collect()
    }

    fn needs_background_refresh(&self, settings_doc: &Value, selected_ids: &[String]) -> bool {
        !self.due_provider_ids(settings_doc, selected_ids).is_empty()
    }

    fn due_provider_ids(&self, settings_doc: &Value, selected_ids: &[String]) -> Vec<String> {
        if !usage_auto_refresh_enabled(settings_doc) {
            return Vec::new();
        }
        let now_ms = epoch_ms_now();
        let scopes: Vec<_> = selected_ids
            .iter()
            .map(|id| (id, profile_scope(id, settings_doc)))
            .collect();
        let guard = self
            .snapshots
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        scopes
            .iter()
            .filter(|(id, scope)| {
                if !usage_provider_enabled(settings_doc, id) {
                    return false;
                }
                let Some(snap) = guard
                    .get(*id)
                    .and_then(|entry| entry.for_provider(id, scope))
                else {
                    return true;
                };
                if let Some(until) = snap["rateLimitedUntil"].as_u64()
                    && until > now_ms
                {
                    return false;
                }
                let fetched_at = snap["fetchedAt"].as_u64().unwrap_or(0);
                now_ms.saturating_sub(fetched_at) >= provider_refresh_interval_ms(settings_doc, id)
            })
            .map(|(id, _)| (*id).clone())
            .collect()
    }

    fn next_refresh_delay_ms(
        &self,
        settings_doc: &Value,
        ids: &[String],
        now_ms: u64,
        last_tick_ms: u64,
    ) -> u64 {
        let scopes: Vec<_> = ids
            .iter()
            .map(|id| (id, profile_scope(id, settings_doc)))
            .collect();
        let guard = self
            .snapshots
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        scopes
            .iter()
            .filter(|(id, _)| usage_provider_enabled(settings_doc, id))
            .map(|(id, scope)| {
                let interval = provider_refresh_interval_ms(settings_doc, id);
                let snap = guard
                    .get(*id)
                    .and_then(|entry| entry.for_provider(id, scope));
                let fetched_at = snap
                    .and_then(|s| s["fetchedAt"].as_u64())
                    .unwrap_or(last_tick_ms);
                let due_at = fetched_at.saturating_add(interval).max(
                    snap.and_then(|s| s["rateLimitedUntil"].as_u64())
                        .unwrap_or(0),
                );
                // A failed collection must not spin on an already-expired snapshot,
                // and a backward clock jump must not stretch the retry wait past
                // `MIN_REFRESH_INTERVAL_MS`.
                if due_at > now_ms {
                    due_at - now_ms
                } else {
                    last_tick_ms
                        .saturating_add(MIN_REFRESH_INTERVAL_MS)
                        .saturating_sub(now_ms)
                        .clamp(1, MIN_REFRESH_INTERVAL_MS)
                }
            })
            .min()
            .unwrap_or_else(|| usage_refresh_interval_ms(settings_doc))
    }

    fn collect_and_publish(
        &self,
        requested_ids: Option<&[String]>,
        force: bool,
        background: bool,
    ) -> Result<Value, String> {
        let settings_doc = self.read_settings_doc();
        let key = requested_ids.map_or_else(
            || "__all__".to_owned(),
            |ids| {
                let mut sorted = ids.to_vec();
                sorted.sort();
                sorted.dedup();
                sorted.join(",")
            },
        );
        let mut scope_ids = requested_ids.map_or_else(
            || self.resolve_target_ids(&settings_doc, None),
            <[String]>::to_vec,
        );
        scope_ids.sort();
        scope_ids.dedup();
        let scopes: Vec<_> = scope_ids
            .iter()
            .map(|id| (id, profile_scope(id, &settings_doc)))
            .collect();
        let key = format!(
            "{key}:{background}:{}",
            sha256_hex(&serde_json::to_string(&scopes).unwrap_or_default())
        );

        if self.shutdown.load(Ordering::Acquire) {
            return Err("UsageService shut down".to_owned());
        }
        let entry = loop {
            let existing = {
                let mut map = self
                    .in_flight
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if self.shutdown.load(Ordering::Acquire) {
                    return Err("UsageService shut down".to_owned());
                }
                if let Some(existing) = map.get(&key) {
                    Some(Arc::clone(existing))
                } else {
                    let fresh = Arc::new(InFlightEntry {
                        state: Mutex::new(InFlightState::default()),
                        cv: Condvar::new(),
                    });
                    map.insert(key.clone(), Arc::clone(&fresh));
                    break fresh;
                }
            };
            if let Some(existing) = existing {
                let mut guard = existing
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                while !guard.finished && !self.shutdown.load(Ordering::Acquire) {
                    guard = existing
                        .cv
                        .wait(guard)
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                }
                if self.shutdown.load(Ordering::Acquire) {
                    return Err("UsageService shut down".to_owned());
                }
                if !force && let Some(ids) = guard.completed_ids.clone() {
                    drop(guard);
                    let doc = self.read_settings_doc();
                    let snapshots = self.cached_snapshots_for(&ids, &doc);
                    let rings =
                        compute_ring_layouts(&snapshots, &selected_ring_groups_from_settings(&doc));
                    return Ok(build_usage_response(snapshots, false, rings));
                }
            }
        };

        struct InFlightCleanup<'a> {
            in_flight: &'a Mutex<HashMap<String, Arc<InFlightEntry>>>,
            key: &'a str,
            entry: Arc<InFlightEntry>,
            completed_ids: Option<Vec<String>>,
        }
        impl Drop for InFlightCleanup<'_> {
            fn drop(&mut self) {
                if let Ok(mut map) = self.in_flight.lock()
                    && map
                        .get(self.key)
                        .is_some_and(|cur| Arc::ptr_eq(cur, &self.entry))
                {
                    map.remove(self.key);
                }
                if let Ok(mut state) = self.entry.state.lock() {
                    state.finished = true;
                    state.completed_ids = self.completed_ids.take();
                }
                self.entry.cv.notify_all();
            }
        }
        let mut _cleanup = InFlightCleanup {
            in_flight: &self.in_flight,
            key: &key,
            entry,
            completed_ids: None,
        };

        let targets = self.build_targets(&settings_doc, requested_ids);
        let wsl = Arc::new(collectors::WslSignIns::system(self.wsl_project_distros()));
        let now_ms = epoch_ms_now();

        let worker_count = targets.len().clamp(1, 6);
        let next_idx = AtomicUsize::new(0);
        let results: Mutex<Vec<Option<String>>> = Mutex::new(vec![None; targets.len()]);

        thread::scope(|s| {
            for _ in 0..worker_count {
                s.spawn(|| {
                    loop {
                        if self.shutdown.load(Ordering::Acquire) {
                            break;
                        }
                        let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                        let Some(target) = targets.get(idx) else {
                            break;
                        };

                        let mut scope = profile_scope(&target.provider_id, &settings_doc);
                        let prev_snap = self.snapshots.lock().ok().and_then(|g| {
                            g.get(&target.provider_id)?
                                .for_provider(&target.provider_id, &scope)
                                .cloned()
                        });

                        if !force
                            && let Some(ref prev) = prev_snap
                            && let Some(until) = prev["rateLimitedUntil"].as_u64()
                            && until > now_ms
                        {
                            if let Ok(mut r) = results.lock() {
                                r[idx] = Some(target.provider_id.clone());
                            }
                            continue;
                        }

                        let ctx = CollectorContext {
                            provider_id: target.provider_id.clone(),
                            secrets: Arc::clone(&self.secrets),
                            http: self.http_agent.clone(),
                            env_overrides: target.env_overrides.clone(),
                            now_ms: epoch_ms_now(),
                            isolated_home: target.isolated_home,
                            home: None,
                            wsl: Some(Arc::clone(&wsl)),
                            renewed_generation: Mutex::new(None),
                        };
                        let mut snap = (target.spec.collect)(&ctx);

                        // Rate-limit exponential backoff escalation when server omits Retry-After.
                        if snap["status"].as_str() == Some("rate-limited") {
                            let attempt = self
                                .rate_limit_attempts
                                .lock()
                                .ok()
                                .map(|mut map| {
                                    let count = map.entry(target.provider_id.clone()).or_insert(0);
                                    let current = *count;
                                    *count = current.saturating_add(1);
                                    current as usize
                                })
                                .unwrap_or(0);
                            if snap.get("rateLimitedUntil").is_none() {
                                let cooldown = target
                                    .spec
                                    .backoff_ms
                                    .get(attempt)
                                    .copied()
                                    .or_else(|| target.spec.backoff_ms.last().copied())
                                    .unwrap_or(DEFAULT_RATE_LIMIT_COOLDOWN_MS);
                                if let Some(obj) = snap.as_object_mut() {
                                    obj.insert(
                                        "rateLimitedUntil".into(),
                                        json!(ctx.now_ms + cooldown),
                                    );
                                }
                            }
                        } else if snap["status"].as_str() == Some("ok")
                            && let Ok(mut map) = self.rate_limit_attempts.lock()
                        {
                            map.remove(&target.provider_id);
                        }

                        // Metadata-fingerprinted local activity avoids rescanning
                        // unchanged journals while picking up newly written turns
                        // automatically during background refreshes.
                        let activity = collectors::local_activity::read_cached(
                            &ctx,
                            force && !background,
                            prev_snap.as_ref().and_then(|s| s.get("localActivity")),
                        );
                        let prev_plan = target
                            .spec
                            .retain_plan_when_omitted
                            .then(|| {
                                prev_snap
                                    .as_ref()
                                    .and_then(|s| collectors::non_empty_str(&s["plan"]))
                                    .map(str::to_owned)
                            })
                            .flatten();
                        let mut final_snap = retain_on_transient_failure(prev_snap, snap);
                        retain_plan_on_omitted_tier(
                            prev_plan.as_deref(),
                            &mut final_snap,
                            target.spec.retain_plan_when_omitted,
                        );
                        if let Some(obj) = final_snap.as_object_mut() {
                            obj.remove("localActivity");
                            if let Some(activity) = activity {
                                obj.insert("localActivity".into(), activity);
                            }
                        }
                        let renewed_gen = ctx
                            .renewed_generation
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .clone();
                        if target.spec.id == "claude" && estimates_enabled(&settings_doc) {
                            // A scanner already runs bounded parallel workers. Avoid multiplying
                            // their memory footprint across concurrent profile refreshes.
                            let _scan = self
                                .cost_scan
                                .lock()
                                .unwrap_or_else(std::sync::PoisonError::into_inner);
                            if self.shutdown.load(Ordering::Acquire) {
                                break;
                            }
                            let current = self.read_settings_doc();
                            if estimates_enabled(&current)
                                && reconcile_profile_scope(
                                    &target.provider_id,
                                    &settings_doc,
                                    &current,
                                    renewed_gen.as_deref(),
                                    &mut scope,
                                )
                            {
                                claude_cost::enrich(
                                    &mut final_snap,
                                    &ctx,
                                    &self.base_dir,
                                    &self.cancel_scan,
                                );
                            }
                        }

                        if self.shutdown.load(Ordering::Acquire) {
                            break;
                        }
                        let latest = (background
                            || target.spec.id == "claude"
                            || target.provider_id.contains(':'))
                        .then(|| self.read_settings_doc());
                        let current = latest.as_ref().unwrap_or(&settings_doc);
                        if background
                            && (!usage_auto_refresh_enabled(current)
                                || !usage_provider_enabled(current, &target.provider_id))
                        {
                            continue;
                        }
                        if (target.provider_id == "gemini" || target.provider_id.contains(':'))
                            && !reconcile_profile_scope(
                                &target.provider_id,
                                &settings_doc,
                                current,
                                renewed_gen.as_deref(),
                                &mut scope,
                            )
                        {
                            continue;
                        }
                        if target.provider_id.contains(':') && scope.is_none() {
                            continue;
                        }
                        if let Ok(mut guard) = self.snapshots.lock() {
                            guard.insert(
                                target.provider_id.clone(),
                                CachedUsage {
                                    value: final_snap.clone(),
                                    scope,
                                },
                            );
                        }
                        apply_cost_visibility(&mut final_snap, current);
                        self.events.publish(json!({
                            "type": "provider-usage",
                            "snapshot": final_snap,
                        }));
                        if let Ok(mut r) = results.lock() {
                            r[idx] = Some(target.provider_id.clone());
                        }
                    }
                });
            }
        });

        let mut completed_ids: Vec<String> = results
            .into_inner()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .into_iter()
            .flatten()
            .collect();

        // A slow peer can outlive a profile change or an opt-out. Recheck
        // visibility before publishing the group or returning to a waiter.
        let current = self.read_settings_and_prune_cache();
        if background {
            completed_ids.retain(|id| {
                usage_auto_refresh_enabled(&current) && usage_provider_enabled(&current, id)
            });
        }
        let collected = self.cached_snapshots_for(&completed_ids, &current);
        if !self.shutdown.load(Ordering::Acquire) {
            self.write_cache_to_disk();
            // Clients replace their store on this event, even for a single
            // card refresh. Only the caller's direct reply is request-scoped.
            let visible = self.resolve_target_ids(&current, None);
            self.events.publish(json!({
                "type": "provider-usage-all",
                "snapshots": self.cached_snapshots_for(&visible, &current),
            }));
        }

        let ring_layouts =
            compute_ring_layouts(&collected, &selected_ring_groups_from_settings(&current));
        _cleanup.completed_ids = Some(completed_ids);
        Ok(build_usage_response(collected, false, ring_layouts))
    }
}

fn retain_plan_on_omitted_tier(prev_plan: Option<&str>, snap: &mut Value, retain: bool) {
    if !retain || snap["status"].as_str() != Some("ok") {
        return;
    }
    let has_windows = snap["windows"].as_array().is_some_and(|w| !w.is_empty());
    let has_plan = snap
        .get("plan")
        .and_then(collectors::non_empty_str)
        .is_some();
    if has_windows
        && !has_plan
        && let Some(plan) = prev_plan.map(str::trim).filter(|s| !s.is_empty())
        && let Some(obj) = snap.as_object_mut()
    {
        obj.insert("plan".into(), json!(plan));
    }
}

fn retain_on_transient_failure(prev: Option<Value>, snap: Value) -> Value {
    let status = snap["status"].as_str();
    let claude = snap["providerId"]
        .as_str()
        .is_some_and(|id| id == "claude" || id.starts_with("claude:"));
    if !(matches!(status, Some("error" | "rate-limited"))
        || (claude && status == Some("auth-missing")))
    {
        return snap;
    }
    let Some(mut merged) = prev.filter(has_displayable_usage) else {
        return snap;
    };
    if let Some(obj) = merged.as_object_mut() {
        obj.insert("status".into(), snap["status"].clone());
        obj.remove("error");
        obj.remove("rateLimitedUntil");
        if let Some(err) = snap.get("error") {
            obj.insert("error".into(), err.clone());
        }
        if status == Some("rate-limited") {
            let until = snap["rateLimitedUntil"].as_u64().unwrap_or_else(|| {
                snap["fetchedAt"]
                    .as_u64()
                    .unwrap_or_default()
                    .saturating_add(DEFAULT_RATE_LIMIT_COOLDOWN_MS)
            });
            obj.insert("rateLimitedUntil".into(), json!(until));
        }
    }
    merged
}
#[derive(Clone, Copy, Debug)]
struct RefreshSchedule {
    monotonic_deadline: Instant,
    wall_deadline_ms: u64,
}

impl RefreshSchedule {
    fn after(now_instant: Instant, now_ms: u64, interval_ms: u64) -> Option<Self> {
        let monotonic_deadline = now_instant.checked_add(Duration::from_millis(interval_ms))?;
        Some(Self {
            monotonic_deadline,
            wall_deadline_ms: now_ms.saturating_add(interval_ms),
        })
    }

    fn is_due(self, now_instant: Instant, now_ms: u64) -> bool {
        now_instant >= self.monotonic_deadline || now_ms >= self.wall_deadline_ms
    }

    fn next_wait(self, now_instant: Instant, now_ms: u64, max_slice: Duration) -> Option<Duration> {
        if self.is_due(now_instant, now_ms) {
            return None;
        }
        let mono_rem = self
            .monotonic_deadline
            .saturating_duration_since(now_instant);
        let wall_rem = Duration::from_millis(self.wall_deadline_ms.saturating_sub(now_ms));
        Some(mono_rem.min(wall_rem).min(max_slice))
    }
}

fn auto_refresh_loop(inner: &Arc<UsageInner>) {
    let mut schedule = None;
    let mut reschedule = true;
    let mut last_tick_ms = epoch_ms_now();
    loop {
        if reschedule {
            let doc = inner.read_settings_doc();
            // The legacy SQLite-only host has no settings commit listener.
            schedule = if inner.settings.is_some() && !usage_auto_refresh_enabled(&doc) {
                None
            } else {
                let ids = inner.resolve_target_ids(&doc, None);
                let now_ms = epoch_ms_now();
                let interval = inner.next_refresh_delay_ms(&doc, &ids, now_ms, last_tick_ms);
                RefreshSchedule::after(Instant::now(), now_ms, interval)
            };
        }
        let mut state = inner
            .timer_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        while !state.reschedule
            && !state.all
            && state.pending.is_empty()
            && !inner.shutdown.load(Ordering::Acquire)
        {
            state = if let Some(target) = schedule {
                let Some(delay) =
                    target.next_wait(Instant::now(), epoch_ms_now(), WAKE_CHECK_SLICE)
                else {
                    break;
                };
                inner
                    .timer_wakeup
                    .wait_timeout(state, delay)
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .0
            } else {
                inner
                    .timer_wakeup
                    .wait(state)
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
            };
        }
        if inner.shutdown.load(Ordering::Acquire) {
            break;
        }
        if std::mem::take(&mut state.reschedule) {
            reschedule = true;
            continue;
        }
        let due = schedule.is_some_and(|target| target.is_due(Instant::now(), epoch_ms_now()));
        let all = std::mem::take(&mut state.all);
        let pending: Vec<_> = std::mem::take(&mut state.pending).into_iter().collect();
        drop(state);
        let doc = inner.read_settings_doc();
        if due && usage_auto_refresh_enabled(&doc) {
            let ids = inner.resolve_target_ids(&doc, None);
            let due_ids = inner.due_provider_ids(&doc, &ids);
            if !due_ids.is_empty() {
                let _ = inner.collect_and_publish(Some(&due_ids), false, true);
            }
        } else {
            let requested = (!all).then_some(pending.as_slice());
            let targets = inner.resolve_target_ids(&doc, requested);
            let due_ids = inner.due_provider_ids(&doc, &targets);
            if !due_ids.is_empty() {
                let _ = inner.collect_and_publish(Some(&due_ids), false, true);
            }
        }
        if due {
            last_tick_ms = epoch_ms_now();
        }
        reschedule = due;
    }
}

fn usage_auto_refresh_enabled(settings_doc: &Value) -> bool {
    settings_doc
        .pointer("/usage/autoRefresh")
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

fn usage_provider_enabled(settings_doc: &Value, id: &str) -> bool {
    let Some(disabled) = settings_doc
        .pointer("/usage/disabledProviders")
        .and_then(Value::as_array)
    else {
        return true;
    };
    !disabled
        .iter()
        .filter_map(Value::as_str)
        .any(|disabled| disabled == id)
}

fn usage_refresh_interval_ms(settings_doc: &Value) -> u64 {
    settings_doc
        .pointer("/usage/refreshIntervalMinutes")
        .and_then(Value::as_u64)
        .map(|m| m.clamp(2, 120) * 60_000)
        .unwrap_or(DEFAULT_REFRESH_INTERVAL_MS)
}

fn provider_refresh_interval_ms(settings_doc: &Value, id: &str) -> u64 {
    let spec = find_collector_spec(id);
    let overrides = settings_doc
        .pointer("/usage/providerRefreshIntervals")
        .and_then(Value::as_object);
    let override_minutes = overrides
        .and_then(|values| values.get(id))
        .and_then(Value::as_u64);
    if let Some(minutes) = override_minutes {
        return minutes.clamp(2, 120) * 60_000;
    }
    usage_refresh_interval_ms(settings_doc)
        .max(spec.map_or(0, |s| s.default_interval_minutes * 60_000))
}

fn selected_ring_groups_from_settings(settings_doc: &Value) -> Map<String, Value> {
    settings_doc
        .pointer("/usage/selectedRingGroups")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

fn parse_requested_provider_ids(params: &Value) -> Option<Vec<String>> {
    params
        .get("providerIds")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
}

fn has_displayable_usage(snap: &Value) -> bool {
    snap["windows"].as_array().is_some_and(|w| !w.is_empty())
        || snap.get("cost").is_some_and(|v| !v.is_null())
        || snap.get("tokens").is_some_and(|v| !v.is_null())
        || snap.get("credits").is_some_and(|v| !v.is_null())
}

fn build_usage_response(snapshots: Vec<Value>, from_cache: bool, ring_layouts: Value) -> Value {
    let mut obj = Map::new();
    obj.insert("snapshots".into(), Value::Array(snapshots));
    obj.insert("fromCache".into(), json!(from_cache));
    if let Some(rl) = ring_layouts.as_object()
        && !rl.is_empty()
    {
        obj.insert("ringLayouts".into(), ring_layouts);
    }
    Value::Object(obj)
}

fn is_mock_agents_mode() -> bool {
    std::env::var("PORACODE_MOCK_AGENTS").is_ok_and(|v| matches!(v.trim(), "1" | "true" | "yes"))
}

/// Whether this host process may collect usage. A development session, such as
/// managed QA, can ask for none; a packaged app ignores the request.
#[must_use]
pub fn collection_enabled_from_env() -> bool {
    collection_enabled(|name| std::env::var(name).ok())
}

fn collection_enabled(var: impl Fn(&str) -> Option<String>) -> bool {
    var("PORACODE_DISABLE_USAGE_COLLECTION").as_deref() != Some("1")
        || !super::launch_guard::is_dev_session(&var)
}

pub fn ensure_cache_dir_for_base(base_dir: &Path) -> PathBuf {
    let dir = base_dir.join("cache");
    let _ = fs::create_dir_all(&dir);
    dir
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use collectors::cloud_and_cli::{
        parse_antigravity_usage, parse_grok_usage, parse_kimi_usage, parse_qoder_usage,
        parse_zai_usage,
    };
    use collectors::oauth_providers::{
        parse_claude_usage, parse_codex_usage, parse_commandcode_usage, parse_copilot_usage,
        parse_devin_usage, parse_gemini_usage,
    };
    use collectors::{parse_iso8601_utc_ms, simple_snapshot};
    use ring_layouts::pick_usage_rings;

    fn test_usage_service() -> (tempfile::TempDir, UsageService) {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
        let events = Arc::new(EventBus::new());
        let svc = UsageService::new(dir.path().to_path_buf(), db, None, events);
        (dir, svc)
    }

    #[test]
    fn only_a_development_session_can_turn_collection_off() {
        let enabled = |vars: &[(&str, &str)]| {
            collection_enabled(|name| {
                vars.iter()
                    .find(|(key, _)| *key == name)
                    .map(|(_, value)| (*value).to_owned())
            })
        };
        let off = ("PORACODE_DISABLE_USAGE_COLLECTION", "1");
        assert!(!enabled(&[off, ("PORACODE_IS_DEV", "1")]));
        assert!(!enabled(&[
            off,
            ("VITE_DEV_SERVER_URL", "http://127.0.0.1:1")
        ]));
        assert!(enabled(&[off]));
        assert!(enabled(&[("PORACODE_IS_DEV", "1")]));
    }

    #[test]
    fn disabled_collection_answers_nothing_and_starts_no_worker() {
        let (dir, svc) = test_usage_service();
        let cached = json!({ "providerId": "claude", "status": "ok", "fetchedAt": 1 });
        svc.inner.snapshots.lock().unwrap().insert(
            "claude".to_owned(),
            CachedUsage {
                scope: None,
                value: cached,
            },
        );
        svc.disable_collection();
        let empty = json!({ "snapshots": [], "fromCache": false });
        let params = json!({ "providerIds": ["claude"], "force": true });
        assert_eq!(svc.get_provider_usage(&params).unwrap(), empty);
        assert_eq!(svc.refresh_provider_usage(&params).unwrap(), empty);
        assert_eq!(svc.refresh_provider_usage(&json!({})).unwrap(), empty);
        assert!(svc.timer_thread.lock().unwrap().is_none());
        assert!(!dir.path().join("cache").join("usage-cache.json").exists());
    }

    #[test]
    fn empty_usage_reads_do_not_restore_retired_disk_entries() {
        let (_dir, svc) = test_usage_service();
        svc.clean_shutdown();
        svc.inner.snapshots.lock().unwrap().insert(
            "claude".into(),
            CachedUsage {
                value: json!({"providerId": "claude", "status": "ok"}),
                scope: None,
            },
        );
        svc.inner
            .rate_limit_attempts
            .lock()
            .unwrap()
            .insert("claude".into(), 3);
        svc.inner.write_cache_to_disk();
        svc.inner.snapshots.lock().unwrap().clear();
        svc.inner.rate_limit_attempts.lock().unwrap().clear();
        svc.get_provider_usage(&json!({})).unwrap();
        assert!(svc.inner.snapshots.lock().unwrap().is_empty());
        assert!(svc.inner.rate_limit_attempts.lock().unwrap().is_empty());
    }

    #[test]
    fn scoped_refresh_broadcasts_all_visible_usage_but_returns_only_the_requested_card() {
        let (_dir, svc) = test_usage_service();
        let (_id, rx) = svc.inner.events.subscribe_v3(true);
        for id in ["qwen", "kimi"] {
            svc.inner.snapshots.lock().expect("cache").insert(id.to_owned(),CachedUsage {
                value: json!({"providerId":id,"status":"rate-limited","windows":[],"rateLimitedUntil":epoch_ms_now()+60000,"fetchedAt":epoch_ms_now()}),
                scope:None,
            });
        }
        let result = svc
            .inner
            .collect_and_publish(Some(&["qwen".into()]), false, false)
            .expect("scoped refresh");
        assert_eq!(result["snapshots"].as_array().expect("reply").len(), 1);
        assert_eq!(result["snapshots"][0]["providerId"], "qwen");
        let mut seen = Vec::new();
        while let Ok(msg) = rx.try_recv() {
            if let crate::events::BusMessage::Shared(_, v)
            | crate::events::BusMessage::Desktop(_, v) = msg
                && v["type"] == "provider-usage-all"
            {
                seen = v["snapshots"]
                    .as_array()
                    .expect("snapshots")
                    .iter()
                    .map(|s| s["providerId"].clone())
                    .collect();
            }
        }
        assert!(seen.contains(&json!("qwen")) && seen.contains(&json!("kimi")));
    }

    #[test]
    fn usage_cache_pruning_keeps_configured_and_disabled_profiles() {
        let (_dir, svc) = test_usage_service();
        let settings = json!({"agentInstances": {
            "work": {"driver": "claude", "enabled": false},
            "other": {"driver": "codex", "id": "codex:other"}
        }});
        let ids = configured_cache_ids(&settings).expect("configured IDs");
        assert!(ids.contains("claude:work"));
        assert!(ids.contains("codex:other"));
        assert!(ids.contains("claude"));
        assert!(!ids.contains("claude:removed"));
        assert!(configured_cache_ids(&json!({"agentInstances": null})).is_none());
        assert!(configured_cache_ids(&json!({"agentInstances": {"work": {}}})).is_none());
        {
            let mut snapshots = svc.inner.snapshots.lock().expect("snapshots");
            for id in ["claude:work", "claude:removed"] {
                snapshots.insert(
                    id.to_owned(),
                    CachedUsage {
                        value: json!({}),
                        scope: None,
                    },
                );
            }
        }
        {
            let mut attempts = svc.inner.rate_limit_attempts.lock().expect("attempts");
            attempts.insert("claude:work".to_owned(), 3);
            attempts.insert("claude:removed".to_owned(), 2);
        }
        svc.inner
            .db
            .update_shared_settings(&settings, Some(0), &EventBus::new())
            .expect("settings");
        svc.inner.read_settings_and_prune_cache();
        let snapshots = svc.inner.snapshots.lock().expect("snapshots");
        assert!(snapshots.contains_key("claude:work"));
        assert!(!snapshots.contains_key("claude:removed"));
        let attempts = svc.inner.rate_limit_attempts.lock().expect("attempts");
        assert_eq!(attempts.get("claude:work"), Some(&3));
        assert!(!attempts.contains_key("claude:removed"));
    }

    #[test]
    fn usage_cache_pruning_reads_settings_after_acquiring_cache_locks() {
        let (_dir, svc) = test_usage_service();
        let mut snapshots = svc.inner.snapshots.lock().expect("snapshots");
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        thread::scope(|scope| {
            let inner = &svc.inner;
            scope.spawn(move || {
                started_tx.send(()).expect("started");
                inner.read_settings_and_prune_cache();
                done_tx.send(()).expect("done");
            });
            started_rx.recv().expect("started");
            assert!(done_rx.recv_timeout(Duration::from_millis(50)).is_err());
            svc.inner
                .db
                .update_shared_settings(
                    &json!({"agentInstances": {"work": {"driver": "claude"}}}),
                    Some(0),
                    &EventBus::new(),
                )
                .expect("settings");
            snapshots.insert(
                "claude:work".to_owned(),
                CachedUsage {
                    value: json!({}),
                    scope: None,
                },
            );
            drop(snapshots);
            done_rx.recv_timeout(Duration::from_secs(5)).expect("done");
        });
        assert!(
            svc.inner
                .snapshots
                .lock()
                .expect("snapshots")
                .contains_key("claude:work")
        );
    }

    #[test]
    fn secret_store_seals_and_unseals_lc_safe_v1_aes_256_gcm() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = UsageSecretStore::new(dir.path().to_path_buf());
        let key_bytes = [0x42u8; 32];
        store
            .set_key_base64(&STANDARD.encode(key_bytes))
            .expect("key");

        store
            .set_usage_secret("qoder", "cookie", "session=abc123; Path=/")
            .expect("set secret");
        assert!(store.has_usage_secret("qoder"));
        assert_eq!(
            store.get_usage_secret("qoder", "cookie").as_deref(),
            Some("session=abc123; Path=/")
        );

        let raw_file = fs::read_to_string(dir.path().join("cache/provider-secrets.json")).unwrap();
        let disk_json: Value = serde_json::from_str(&raw_file).unwrap();
        let sealed = disk_json["qoder"]["cookie"].as_str().unwrap();
        assert!(sealed.starts_with(secrets::SECRET_PREFIX));
        assert!(!sealed.contains("abc123"));
    }

    #[test]
    fn ring_layouts_picks_outer_and_inner_windows_per_provider_descriptor() {
        let windows = vec![
            json!({ "id": "weekly", "label": "Weekly", "usedPercent": 45.0 }),
            json!({ "id": "session-5h", "label": "Session (5h)", "usedPercent": 12.0 }),
        ];
        assert_eq!(
            pick_usage_rings("claude", &windows, None),
            (Some("session-5h".to_owned()), Some("weekly".to_owned()))
        );

        let agy_windows = vec![
            json!({ "id": "antigravity:gemini:session-5h", "label": "Gemini · 5h", "usedPercent": 20.0 }),
            json!({ "id": "antigravity:gemini:weekly", "label": "Gemini · Weekly", "usedPercent": 5.0 }),
            json!({ "id": "antigravity:claude:session-5h", "label": "Claude · 5h", "usedPercent": 50.0 }),
        ];
        assert_eq!(
            pick_usage_rings("antigravity", &agy_windows, Some("gemini")),
            (
                Some("antigravity:gemini:session-5h".to_owned()),
                Some("antigravity:gemini:weekly".to_owned())
            )
        );
        assert_eq!(
            pick_usage_rings("antigravity", &agy_windows, Some("claude")),
            (Some("antigravity:claude:session-5h".to_owned()), None)
        );
    }

    #[test]
    fn parsers_cover_all_provider_response_shapes() {
        let now = 1_750_000_000_000u64;

        let claude = parse_claude_usage(
            &json!({
                "five_hour": { "utilization": 25.0, "resets_at": "2026-01-01T05:00:00Z" },
                "seven_day": { "utilization": 60.0 },
                "extra_usage": { "is_enabled": true, "used_credits": 1250, "monthly_limit": 5000, "currency": "USD" }
            }),
            now,
            Some("Max"),
            Some("user@example.com"),
        );
        assert_eq!(claude["status"], "ok");
        assert_eq!(claude["plan"], "Max");
        assert_eq!(claude["windows"].as_array().unwrap().len(), 3);

        let codex = parse_codex_usage(
            &json!({
                "plan_type": "pro",
                "rate_limit": {
                    "primary_window": { "used_percent": 15, "window_minutes": 300, "reset_after_seconds": 1200 },
                    "secondary_window": { "used_percent": 40, "window_minutes": 10080, "reset_at": 1_750_100_000 }
                }
            }),
            &HashMap::new(),
            now,
        );
        assert_eq!(codex["plan"], "ChatGPT Pro 20x");
        assert_eq!(codex["windows"][0]["id"], "session-5h");
        assert_eq!(codex["windows"][1]["id"], "weekly");

        let copilot = parse_copilot_usage(
            &json!({
                "login": "octocat",
                "copilot_plan": "copilot_pro",
                "quota_snapshots": { "premium_interactions": { "entitlement": 300, "remaining": 240 } }
            }),
            now,
        );
        assert_eq!(copilot["plan"], "Copilot Pro");
        assert_eq!(copilot["windows"][0]["usedPercent"], 20.0);

        let gemini = parse_gemini_usage(
            &json!({ "paidTier": { "id": "standard-tier", "availableCredits": [{ "creditAmount": "50" }] } }),
            Some(
                &json!({ "buckets": [{ "modelId": "gemini-2.5-pro", "remainingFraction": 0.75 }] }),
            ),
            now,
        );
        assert_eq!(gemini["windows"][0]["id"], "gemini:pro");
        assert_eq!(gemini["windows"][0]["usedPercent"], 25.0);
        assert_eq!(gemini["credits"]["balance"], 50.0);

        let cc = parse_commandcode_usage(
            &json!({ "credits": { "monthlyCredits": 20 }, "windowLimits": { "fiveHour": { "used": 3, "cap": 9 } } }),
            &json!({ "totalCost": 10 }),
            &json!({ "data": { "planId": "individual-pro", "status": "active" } }),
            None,
            now,
            None,
        );
        assert_eq!(cc["plan"], "Pro");
        assert_eq!(cc["windows"][0]["id"], "session-5h");

        let devin = parse_devin_usage(
            &json!({ "userStatus": { "planStatus": { "planInfo": { "planName": "Team" }, "weeklyQuotaRemainingPercent": 80 } } }),
            now,
        );
        assert_eq!(devin["windows"][0]["usedPercent"], 20.0);

        let grok = parse_grok_usage(
            &json!({ "config": { "creditUsagePercent": 33.0 } }),
            Some(&json!({ "subscription_tier_display": "SuperGrok" })),
            now,
        );
        assert_eq!(grok["plan"], "SuperGrok");
        assert_eq!(grok["windows"][0]["usedPercent"], 33.0);

        let kimi = parse_kimi_usage(
            &json!({
                "user": { "membership": { "level": "LEVEL_INTERMEDIATE" } },
                "usage": { "limit": "100", "used": "42" },
                "limits": [{ "window": { "duration": 300, "timeUnit": "TIME_UNIT_MINUTE" }, "detail": { "limit": "100", "used": "10" } }]
            }),
            now,
        );
        assert_eq!(kimi["plan"], "Allegretto 2x");
        assert_eq!(kimi["windows"][0]["id"], "session-5h");
        assert_eq!(kimi["windows"][1]["id"], "weekly");

        let zai = parse_zai_usage(
            &json!({
                "level": "pro",
                "limits": [
                    { "type": "TOKENS_LIMIT", "unit": 3, "number": 5, "usage": 100, "currentValue": 20 },
                    { "type": "TIME_LIMIT", "percentage": 5 }
                ]
            }),
            now,
        );
        assert_eq!(zai["plan"], "Pro");
        assert_eq!(zai["windows"].as_array().unwrap().len(), 2);

        let qoder = parse_qoder_usage(
            &json!({ "data": { "user_quota": { "used": 10, "total": 100 }, "plan_tier": "PLAN_TIER_PRO" } }),
            now,
        );
        assert_eq!(qoder["windows"][0]["usedPercent"], 10.0);

        let agy = parse_antigravity_usage(
            &json!({ "response": { "groups": [{ "displayName": "Gemini Models", "buckets": [{ "window": "5h", "remainingFraction": 0.9 }] }] } }),
            now,
        )
        .expect("agy parsed");
        assert_eq!(agy["windows"][0]["id"], "antigravity:gemini:session-5h");
        assert_eq!(agy["windows"][0]["usedPercent"], 10.0);
    }

    #[test]
    fn extracts_profile_targets_and_decrypts_sealed_env() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = UsageSecretStore::new(dir.path().to_path_buf());
        store
            .set_key_base64(&STANDARD.encode([7u8; 32]))
            .expect("key");
        let sealed = store.encrypt_value("secret-home").unwrap();

        let settings = json!({
            "agentInstances": {
                "codex:work": {
                    "id": "work",
                    "driver": "codex",
                    "enabled": true,
                    "environment": { "EXTRA_KEY": { "value": sealed } },
                    "config": { "homeDir": "~/.codex-work" }
                }
            }
        });
        let targets = extract_profile_targets(&settings, &store, dir.path());
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].provider_id, "codex:work");
        assert!(targets[0].isolated_home);
        assert_eq!(
            targets[0]
                .env_overrides
                .get("EXTRA_KEY")
                .map(String::as_str),
            Some("secret-home")
        );
    }

    #[test]
    fn a_grok_profile_is_read_from_its_own_managed_home() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = UsageSecretStore::new(dir.path().to_path_buf());
        // "old" is saved under the provider's former name.
        let settings = json!({
            "agentInstances": {
                "work": {"driver": "grok", "environment": {"XAI_API_KEY": {"value": "ambient"}}},
                "old": {"driver": "cursor"}
            }
        });
        let mut targets = extract_profile_targets(&settings, &store, dir.path());
        targets.sort_by(|a, b| a.provider_id.cmp(&b.provider_id));
        let ids: Vec<&str> = targets
            .iter()
            .map(|target| target.provider_id.as_str())
            .collect();
        assert_eq!(ids, ["grok:old", "grok:work"]);
        for (target, id) in targets.iter().zip(["old", "work"]) {
            let home = target.env_overrides["GROK_HOME"].replace('\\', "/");
            assert!(home.contains("/.poracode/grok-profiles/"), "{home}");
            assert!(home.ends_with(&format!("/{id}")), "{home}");
            assert_eq!(target.env_overrides["XAI_API_KEY"], "");
            assert!(target.isolated_home);
        }
    }

    #[test]
    fn a_grok_sdk_key_reaches_its_own_account_alone() {
        let (_dir, svc) = test_usage_service();
        let seal = |key: &str| svc.inner.secrets.encrypt_value(key).expect("sealed");
        svc.inner
            .secrets
            .set_key_base64(&STANDARD.encode([7u8; 32]))
            .expect("key");
        let settings = json!({
            "agentSettings": {"grok": {"sdkApiKey": seal("saved-key")}},
            "agentInstances": {
                "work": {"driver": "grok",
                    "environment": {"GROK_BUILD_API_KEY": {"value": seal("work-key")}}},
                "bare": {"driver": "grok"}
            }
        });
        let targets = svc.inner.build_targets(&settings, None);
        let overrides = |id: &str| {
            let target = targets.iter().find(|target| target.provider_id == id);
            target.expect(id).env_overrides.clone()
        };
        assert_eq!(overrides("grok")["CURSOR_API_KEY"], "saved-key");
        assert_eq!(overrides("grok:work")["CURSOR_API_KEY"], "work-key");
        assert_eq!(overrides("grok:bare")["CURSOR_API_KEY"], "");
        assert!(!overrides("claude").contains_key("CURSOR_API_KEY"));

        // A replaced key is another account, and neither form of it is kept.
        let scope = profile_scope("grok", &settings).expect("scope");
        let mut changed = settings.clone();
        changed["agentSettings"]["grok"]["sdkApiKey"] = json!(seal("other-key"));
        assert_ne!(profile_scope("grok", &changed), Some(scope.clone()));
        assert!(!scope.contains("saved-key"));
        assert_eq!(profile_scope("grok", &json!({})), None);
    }

    #[test]
    fn refresh_requests_coalesce_and_usage_commits_wake_the_worker() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
        let settings = Arc::new(SettingsAuthority::open(dir.path()).expect("authority"));
        let svc = UsageService::new(
            dir.path().to_path_buf(),
            db,
            Some(settings.clone()),
            Arc::new(EventBus::new()),
        );
        let mut state = svc.inner.timer_lock.lock().unwrap();
        for _ in 0..100 {
            state.request(
                Some(vec![
                    "claude".into(),
                    "codex".into(),
                    "claude:unknown".into(),
                ]),
                &Value::Null,
            );
        }
        assert_eq!(state.pending.len(), 2);
        state.request(None, &Value::Null);
        state.request(Some(vec!["codex".into()]), &Value::Null);
        assert!(state.all && state.pending.is_empty());
        state.all = false;
        assert!(!state.reschedule);
        drop(state);
        settings
            .patch(
                Map::from_iter([("usage".to_owned(), json!({"autoRefresh": false}))]),
                None,
                crate::settings_authority::SettingsWriteOptions::user_ui(),
            )
            .expect("disable auto refresh");
        assert!(svc.inner.timer_lock.lock().unwrap().reschedule);
        assert!(!usage_auto_refresh_enabled(&svc.inner.read_settings_doc()));
        assert_eq!(
            usage_refresh_interval_ms(&json!({"usage":{"refreshIntervalMinutes":15}})),
            15 * 60_000
        );
        assert_eq!(
            usage_refresh_interval_ms(&json!({"usage":{"refreshIntervalMinutes":u64::MAX}})),
            120 * 60_000
        );
        assert_eq!(
            usage_refresh_interval_ms(&json!({"usage":{"refreshIntervalMinutes":1}})),
            MIN_REFRESH_INTERVAL_MS
        );
        assert_eq!(
            usage_refresh_interval_ms(&Value::Null),
            DEFAULT_REFRESH_INTERVAL_MS
        );
        let inner = Arc::clone(&svc.inner);
        let worker = thread::spawn(move || auto_refresh_loop(&inner));
        svc.clean_shutdown();
        worker.join().expect("refresh worker");
    }

    #[test]
    fn provider_refresh_intervals_override_global_and_profile_defaults() {
        let settings = json!({"usage": {
            "refreshIntervalMinutes": 10,
            "providerRefreshIntervals": {"muse": 3, "muse:work": 7, "codex": 120}
        }});
        assert_eq!(
            provider_refresh_interval_ms(&settings, "gemini"),
            30 * 60_000
        );
        assert_eq!(provider_refresh_interval_ms(&settings, "muse"), 3 * 60_000);
        assert_eq!(
            provider_refresh_interval_ms(&settings, "muse:work"),
            7 * 60_000
        );
        assert_eq!(
            provider_refresh_interval_ms(&settings, "muse:other"),
            15 * 60_000
        );
        assert_eq!(
            provider_refresh_interval_ms(&settings, "codex"),
            120 * 60_000
        );
        assert_eq!(
            provider_refresh_interval_ms(&settings, "antigravity"),
            10 * 60_000
        );
        assert_eq!(
            provider_refresh_interval_ms(&settings, "claude"),
            10 * 60_000
        );
        assert_eq!(
            provider_refresh_interval_ms(&Value::Null, "antigravity"),
            5 * 60_000
        );
        assert_eq!(
            provider_refresh_interval_ms(&Value::Null, "muse"),
            15 * 60_000
        );
    }

    #[test]
    fn reconcile_profile_scope_adopts_own_renewal_and_rejects_external_changes() {
        let home = tempfile::tempdir().unwrap();
        let profile_home = home.path().join("codex-work");
        fs::create_dir_all(&profile_home).unwrap();
        let auth = profile_home.join("auth.json");
        fs::write(&auth, b"initial").unwrap();
        let id = "codex:work";
        let settings = json!({
            "agentInstances": {
                "work": {"driver": "codex", "config": {"homeDir": profile_home}}
            }
        });
        let mut scope = profile_scope(id, &settings);

        // Simulate in-place renewal replacing auth.json atomically.
        let replacement = profile_home.join("auth.json.tmp");
        fs::write(&replacement, b"renewed-token").unwrap();
        fs::rename(&replacement, &auth).unwrap();
        let renewed_gen =
            collectors::profile_credential_generation(id, profile_instance(id, &settings).unwrap());
        assert!(reconcile_profile_scope(
            id,
            &settings,
            &settings,
            renewed_gen.as_deref(),
            &mut scope,
        ));
        assert_eq!(scope, profile_scope(id, &settings));

        // An external account swap after renewal changes the file generation again -> must reject.
        let swap = profile_home.join("auth.json.swap");
        fs::write(&swap, b"different-account").unwrap();
        fs::rename(&swap, &auth).unwrap();
        let mut stale_scope = scope.clone();
        assert!(!reconcile_profile_scope(
            id,
            &settings,
            &settings,
            renewed_gen.as_deref(),
            &mut stale_scope,
        ));

        // Deleting auth.json after renewal -> must reject.
        fs::remove_file(&auth).unwrap();
        let mut deleted_scope = scope.clone();
        assert!(!reconcile_profile_scope(
            id,
            &settings,
            &settings,
            renewed_gen.as_deref(),
            &mut deleted_scope,
        ));

        // Editing agentInstances after renewal -> must reject.
        let changed_settings = json!({
            "agentInstances": {
                "work": {"driver": "codex", "config": {"homeDir": home.path().join("other")}}
            }
        });
        assert!(!reconcile_profile_scope(
            id,
            &settings,
            &changed_settings,
            renewed_gen.as_deref(),
            &mut scope,
        ));
    }

    #[test]
    fn next_refresh_delay_clamps_backward_clock_jump_for_due_snapshots() {
        let (_dir, svc) = test_usage_service();
        let settings = json!({"usage": {"refreshIntervalMinutes": 5}});
        let ids = vec!["claude".to_owned()];
        let last_tick = 10_000_000_000u64;
        // Snapshot already expired relative to now, while clock jumped backward behind last_tick.
        svc.inner.snapshots.lock().unwrap().insert(
            "claude".to_owned(),
            CachedUsage {
                value: json!({"providerId": "claude", "fetchedAt": 1}),
                scope: None,
            },
        );
        let delay =
            svc.inner
                .next_refresh_delay_ms(&settings, &ids, last_tick - 3_600_000, last_tick);
        assert_eq!(delay, MIN_REFRESH_INTERVAL_MS);
    }

    #[test]
    fn refresh_schedule_catches_up_after_sleep_and_survives_backward_clock_jumps() {
        let t0 = Instant::now();
        let wall0 = 1_700_000_000_000u64;
        let sched = RefreshSchedule::after(t0, wall0, 5 * 60_000).expect("schedule");

        // Normal sleep caps each slice to WAKE_CHECK_SLICE.
        assert_eq!(
            sched.next_wait(t0, wall0, WAKE_CHECK_SLICE),
            Some(WAKE_CHECK_SLICE)
        );
        // Final slice waits only the exact remainder.
        assert_eq!(
            sched.next_wait(
                t0 + Duration::from_secs(290),
                wall0 + 290_000,
                WAKE_CHECK_SLICE
            ),
            Some(Duration::from_secs(10))
        );

        // macOS sleep/wake: Instant barely moved, but wall clock jumped 2 hours.
        assert!(sched.is_due(t0 + Duration::from_secs(5), wall0 + 2 * 3_600_000));
        assert_eq!(
            sched.next_wait(
                t0 + Duration::from_secs(5),
                wall0 + 2 * 3_600_000,
                WAKE_CHECK_SLICE
            ),
            None
        );

        // Backward NTP clock jump: wall clock went back 2 hours, but monotonic deadline fires on time.
        assert!(sched.is_due(t0 + Duration::from_secs(300), wall0 - 2 * 3_600_000));
        assert_eq!(
            sched.next_wait(
                t0 + Duration::from_secs(290),
                wall0 - 2 * 3_600_000,
                WAKE_CHECK_SLICE
            ),
            Some(Duration::from_secs(10))
        );
    }

    #[test]
    fn refresh_deadlines_follow_each_provider_and_respect_opt_outs() {
        let (_dir, svc) = test_usage_service();
        let settings = json!({"usage": {"refreshIntervalMinutes": 5,
            "providerRefreshIntervals": {"codex": 2, "muse": 5}, "disabledProviders": ["claude"]},
            "agentInstances": {"work": {"id": "work", "driver": "codex"}}});
        let ids = vec!["codex".to_owned(), "muse".to_owned(), "claude".to_owned()];
        let start = 1_000_000;
        let mut snapshots = svc.inner.snapshots.lock().unwrap();
        for id in &ids {
            snapshots.insert(
                id.clone(),
                CachedUsage {
                    value: json!({"providerId": id, "fetchedAt": start}),
                    scope: None,
                },
            );
        }
        drop(snapshots);
        assert_eq!(
            svc.inner
                .next_refresh_delay_ms(&settings, &ids, start, start),
            120_000
        );
        for minute in [2, 4] {
            svc.inner
                .snapshots
                .lock()
                .unwrap()
                .get_mut("codex")
                .unwrap()
                .value["fetchedAt"] = json!(start + minute * 60_000);
            let now = start + minute * 60_000;
            assert_eq!(
                svc.inner.next_refresh_delay_ms(&settings, &ids, now, now),
                if minute == 2 { 120_000 } else { 60_000 }
            );
        }
        assert!(!usage_provider_enabled(&settings, "claude"));
        assert!(usage_provider_enabled(&settings, "codex:work"));
        assert!(
            !svc.inner
                .resolve_target_ids(&settings, None)
                .contains(&"claude".to_owned())
        );
        assert_eq!(
            svc.inner
                .resolve_target_ids(&settings, Some(&["claude".to_owned()])),
            ["claude"]
        );
    }

    #[test]
    fn configured_profiles_require_matching_cache_scope() {
        let (_dir, svc) = test_usage_service();
        let homes = tempfile::tempdir().unwrap();
        let id = "codex:work";
        let settings = json!({"agentInstances": {"work": {"driver": "codex", "config": {"homeDir": homes.path().join("work")}}}});
        let changed = json!({"agentInstances": {"work": {"driver": "codex", "config": {"homeDir": homes.path().join("other")}}}});
        let ids = [id.to_owned()];
        assert!(svc.inner.build_targets(&json!({}), Some(&ids)).is_empty());
        let disabled = json!({"agentInstances": {"work": {"driver": "codex", "enabled": false}}});
        assert!(svc.inner.build_targets(&disabled, Some(&ids)).is_empty());
        let scope = profile_scope(id, &settings);
        svc.inner.snapshots.lock().unwrap().insert(
            id.into(),
            CachedUsage {
                value: json!({"providerId": id}),
                scope,
            },
        );
        assert_eq!(svc.inner.cached_snapshots_for(&ids, &settings).len(), 1);
        assert!(svc.inner.cached_snapshots_for(&ids, &changed).is_empty());
        assert!(svc.inner.cached_snapshots_for(&ids, &disabled).is_empty());
    }

    #[test]
    fn same_home_credential_rotation_and_removal_invalidate_profile_cache() {
        let (_dir, svc) = test_usage_service();
        let home = tempfile::tempdir().unwrap();
        for (driver, field, relative) in [
            ("claude", "configDir", ".credentials.json"),
            ("codex", "homeDir", "auth.json"),
            ("gemini", "homeDir", ".gemini/oauth_creds.json"),
        ] {
            let profile_home = home.path().join(driver);
            let credential = profile_home.join(relative);
            fs::create_dir_all(credential.parent().unwrap()).unwrap();
            fs::write(&credential, b"old").unwrap();
            let settings = json!({"agentInstances": {"work": {"driver": driver, "config": {(field): profile_home}}}});
            let id = format!("{driver}:work");
            let ids = [id.clone()];
            let original_scope = profile_scope(&id, &settings);
            svc.inner.snapshots.lock().unwrap().insert(
                id.clone(),
                CachedUsage {
                    value: json!({"providerId": id, "fetchedAt": epoch_ms_now()}),
                    scope: original_scope.clone(),
                },
            );
            assert_eq!(svc.inner.cached_snapshots_for(&ids, &settings).len(), 1);
            let replacement = credential.with_extension("replacement");
            fs::write(&replacement, b"new").unwrap();
            fs::remove_file(&credential).unwrap();
            fs::rename(&replacement, &credential).unwrap();
            assert_ne!(profile_scope(&id, &settings), original_scope);
            assert!(svc.inner.cached_snapshots_for(&ids, &settings).is_empty());
            fs::remove_file(&credential).unwrap();
            assert!(svc.inner.cached_snapshots_for(&ids, &settings).is_empty());
        }
    }

    #[test]
    fn builtin_gemini_cache_rejects_rotated_or_removed_credentials() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join(".gemini");
        fs::create_dir(&dir).unwrap();
        let credential = dir.join("oauth_creds.json");
        fs::write(&credential, b"old").unwrap();
        let scope = || {
            Some(sha256_hex(&collectors::gemini_credential_generation(
                home.path(),
            )))
        };
        let cached = CachedUsage {
            value: json!({"providerId": "gemini"}),
            scope: scope(),
        };
        assert!(cached.for_provider("gemini", &scope()).is_some());
        let stale = CachedUsage {
            value: json!({"providerId":"gemini","credits":{"capturedAt":1}}),
            scope: scope(),
        };
        assert!(stale.for_provider("gemini", &scope()).is_none());
        let generation = collectors::gemini_credential_generation(home.path());
        let legacy = CachedUsage {
            value: json!({"providerId": "gemini", "windows": [{"id": "gemini:pro"}]}),
            scope: Some(sha256_hex(generation.strip_prefix("billing-v1:").unwrap())),
        };
        assert!(legacy.for_provider("gemini", &scope()).is_none());
        let replacement = dir.join("replacement");
        fs::write(&replacement, b"new").unwrap();
        fs::remove_file(&credential).unwrap();
        fs::rename(replacement, &credential).unwrap();
        assert!(cached.for_provider("gemini", &scope()).is_none());
        fs::remove_file(credential).unwrap();
        assert!(cached.for_provider("gemini", &scope()).is_none());
    }

    #[test]
    fn scoped_profiles_require_their_configured_home() {
        let (_dir, svc) = test_usage_service();
        for (driver, field) in [
            ("claude", "configDir"),
            ("codex", "homeDir"),
            ("gemini", "homeDir"),
        ] {
            let id = format!("{driver}:work");
            let ids = [id.clone()];
            let mut settings =
                json!({"agentInstances": {"work": {"driver": driver, "config": {}}}});
            assert!(svc.inner.build_targets(&settings, Some(&ids)).is_empty());
            assert!(!svc.inner.resolve_target_ids(&settings, None).contains(&id));
            settings["agentInstances"]["work"]["config"][field] = json!(" ");
            assert!(svc.inner.build_targets(&settings, Some(&ids)).is_empty());
            settings["agentInstances"]["work"]["config"][field] = json!("~/isolated");
            let targets = svc.inner.build_targets(&settings, Some(&ids));
            assert_eq!(targets.len(), 1);
            assert!(targets[0].isolated_home);
        }
    }

    #[test]
    fn readings_from_before_version_22_are_dropped() {
        // Version 21 could hold another account's figures for a Grok profile
        // and the Muse CLI's own error text.
        let (dir, svc) = test_usage_service();
        let cache_path = dir.path().join("cache/usage-cache.json");
        fs::create_dir_all(cache_path.parent().expect("folder")).expect("folder");
        let old = json!({"version": 21, "snapshots": [{"providerId": "claude", "status": "ok",
            "windows": [], "fetchedAt": epoch_ms_now()}]});
        fs::write(&cache_path, old.to_string()).expect("cache");
        let reloaded = UsageService::new(
            dir.path().to_path_buf(),
            svc.inner.db.clone(),
            None,
            svc.inner.events.clone(),
        );
        assert!(
            reloaded
                .inner
                .snapshots
                .lock()
                .expect("snapshots")
                .is_empty()
        );
        reloaded.clean_shutdown();
        svc.clean_shutdown();
    }

    fn assert_old_cache_dropped(old: Value) {
        let (dir, svc) = test_usage_service();
        let cache_path = dir.path().join("cache/usage-cache.json");
        fs::create_dir_all(cache_path.parent().expect("folder")).expect("folder");
        fs::write(&cache_path, old.to_string()).expect("cache");
        let reloaded = UsageService::new(
            dir.path().to_path_buf(),
            svc.inner.db.clone(),
            None,
            svc.inner.events.clone(),
        );
        assert!(
            reloaded
                .inner
                .snapshots
                .lock()
                .expect("snapshots")
                .is_empty()
        );
        reloaded.clean_shutdown();
        svc.clean_shutdown();
    }

    #[test]
    fn readings_from_version_22_with_old_antigravity_error_are_dropped() {
        assert_old_cache_dropped(json!({
            "version": 22,
            "snapshots": [{
                "providerId": "antigravity",
                "status": "error",
                "error": "Antigravity usage is unavailable without a supported passive quota source.",
                "windows": [],
                "fetchedAt": epoch_ms_now()
            }]
        }));
    }

    #[test]
    fn readings_from_version_23_with_empty_muse_snapshot_are_dropped() {
        assert_old_cache_dropped(json!({
            "version": 23,
            "snapshots": [{
                "providerId": "muse",
                "status": "ok",
                "windows": [],
                "fetchedAt": epoch_ms_now()
            }]
        }));
    }

    #[test]
    fn retain_plan_on_omitted_tier_preserves_plan_only_for_active_windows() {
        let mut zero_windows = json!({
            "providerId": "muse",
            "status": "ok",
            "windows": [
                { "id": "session-5h", "label": "Session (5h)", "usedPercent": 0.0 },
                { "id": "weekly", "label": "Weekly", "usedPercent": 0.0 }
            ],
            "fetchedAt": 100
        });
        retain_plan_on_omitted_tier(Some("Muse Code Power Usage"), &mut zero_windows, true);
        assert_eq!(zero_windows["plan"], "Muse Code Power Usage");

        let mut blank_plan = json!({
            "providerId": "muse",
            "status": "ok",
            "plan": "   ",
            "windows": [{ "id": "session-5h", "label": "Session (5h)", "usedPercent": 0.0 }],
            "fetchedAt": 100
        });
        retain_plan_on_omitted_tier(Some("Muse Code Power Usage"), &mut blank_plan, true);
        assert_eq!(blank_plan["plan"], "Muse Code Power Usage");

        let mut fresh_plan = json!({
            "providerId": "muse",
            "status": "ok",
            "plan": "Muse Code Everyday Usage",
            "windows": [{ "id": "session-5h", "label": "Session (5h)", "usedPercent": 5.0 }],
            "fetchedAt": 100
        });
        retain_plan_on_omitted_tier(Some("Muse Code Power Usage"), &mut fresh_plan, true);
        assert_eq!(fresh_plan["plan"], "Muse Code Everyday Usage");

        let mut no_subscription = json!({
            "providerId": "muse",
            "status": "ok",
            "windows": [],
            "fetchedAt": 100
        });
        retain_plan_on_omitted_tier(Some("Muse Code Power Usage"), &mut no_subscription, true);
        assert!(no_subscription.get("plan").is_none());

        let mut failed_with_windows = json!({
            "providerId": "muse",
            "status": "error",
            "windows": [{ "id": "session-5h", "label": "Session (5h)", "usedPercent": 0.0 }],
            "fetchedAt": 100
        });
        retain_plan_on_omitted_tier(
            Some("Muse Code Power Usage"),
            &mut failed_with_windows,
            true,
        );
        assert!(failed_with_windows.get("plan").is_none());

        let mut disabled = json!({
            "providerId": "other",
            "status": "ok",
            "windows": [{ "id": "session-5h", "label": "Session (5h)", "usedPercent": 0.0 }],
            "fetchedAt": 100
        });
        retain_plan_on_omitted_tier(Some("Pro"), &mut disabled, false);
        assert!(disabled.get("plan").is_none());
    }

    #[test]
    fn get_provider_usage_returns_cache_with_ring_layouts_and_clean_shutdown() {
        let (dir, svc) = test_usage_service();
        let cache_path = dir.path().join("cache/usage-cache.json");
        fs::create_dir_all(cache_path.parent().unwrap()).unwrap();
        fs::write(
            &cache_path,
            serde_json::to_string(&json!({
                "version": USAGE_CACHE_VERSION,
                "snapshots": [{
                    "providerId": "claude",
                    "status": "ok",
                    "windows": [
                        { "id": "session-5h", "label": "Session (5h)", "usedPercent": 10.0 },
                        { "id": "weekly", "label": "Weekly", "usedPercent": 40.0 }
                    ],
                    "fetchedAt": epoch_ms_now()
                }]
            }))
            .unwrap(),
        )
        .unwrap();
        // Reload cache into memory
        let svc = UsageService::new(
            dir.path().to_path_buf(),
            svc.inner.db.clone(),
            None,
            svc.inner.events.clone(),
        );
        let res = svc
            .get_provider_usage(&json!({ "providerIds": ["claude"] }))
            .expect("get_provider_usage");
        assert_eq!(res["fromCache"], true);
        assert_eq!(
            res["ringLayouts"]["claude"]["outerWindowId"],
            json!("session-5h")
        );
        assert_eq!(
            res["ringLayouts"]["claude"]["innerWindowId"],
            json!("weekly")
        );
        svc.clean_shutdown();
    }

    #[test]
    fn retained_usage_error_preserves_fetched_at_and_marks_status_error() {
        let prev = json!({
            "providerId": "claude",
            "status": "ok",
            "windows": [{ "id": "session-5h", "label": "Session (5h)", "usedPercent": 22.0 }],
            "fetchedAt": 1_700_000_000_000u64,
        });
        let transient_err = simple_snapshot(
            "claude",
            "error",
            1_700_000_600_000u64,
            Some("HTTP 503"),
            None,
        );
        let merged = retain_on_transient_failure(Some(prev), transient_err);
        assert_eq!(merged["status"], json!("error"));
        assert_eq!(merged["error"], json!("HTTP 503"));
        assert_eq!(merged["fetchedAt"], json!(1_700_000_000_000u64));
        assert_eq!(merged["windows"][0]["usedPercent"], json!(22.0));
    }

    #[test]
    fn preserves_claude_quota_during_auth_miss_and_respects_cooldown() {
        let prev = json!({
            "providerId": "claude:work", "fetchedAt": 5, "status": "ok",
            "windows": [{"id":"weekly"}], "error":"stale", "rateLimitedUntil":9
        });
        let missing = simple_snapshot("claude:work", "auth-missing", 11, None, None);
        let retained = retain_on_transient_failure(Some(prev.clone()), missing.clone());
        assert_eq!(retained["status"], "auth-missing");
        assert_eq!(retained["windows"], prev["windows"]);
        assert_eq!(retained["fetchedAt"], 5);
        assert!(retained.get("rateLimitedUntil").is_none());
        assert!(retained.get("error").is_none());
        assert_eq!(retain_on_transient_failure(None, missing.clone()), missing);
        let limited = simple_snapshot("claude:work", "rate-limited", 11, None, Some(99));
        let retained = retain_on_transient_failure(Some(prev), limited);
        assert_eq!(retained["rateLimitedUntil"], 99);
        assert_eq!(retained["fetchedAt"], 5);
    }

    #[test]
    fn cached_profile_estimates_require_the_same_profile_and_opt_in() {
        let (dir, svc) = test_usage_service();
        let id = "claude:work";
        let mut settings = json!({
            "agentInstances": {"work": {"id":"work", "driver":"claude", "config":{"configDir":dir.path().join("work")}}}
        });
        let ids = [id.to_owned()];
        let legacy = json!({"agentInstances":{"work":{"id":" work ", "kind":"claude","config":{"configDir":dir.path().join("work")}}}});
        assert!(profile_scope(id, &legacy).is_some());
        assert_eq!(svc.inner.build_targets(&legacy, Some(&ids)).len(), 1);
        assert!(svc.inner.cached_snapshots_for(&[], &settings).is_empty());
        assert!(svc.inner.build_targets(&json!({}), Some(&ids)).is_empty());
        assert_eq!(svc.inner.build_targets(&settings, Some(&ids)).len(), 1);
        svc.inner.snapshots.lock().unwrap().insert(id.into(), CachedUsage {
            value:json!({"providerId":id, "cost":{"estimated":true, "amount":4}, "tokens":{"total":10}}),
            scope:profile_scope(id, &settings)
        });
        svc.inner.write_cache_to_disk();
        svc.inner.snapshots.lock().unwrap().clear();
        svc.inner.load_cache_from_disk();
        let hidden = svc.inner.cached_snapshots_for(&ids, &settings);
        assert!(hidden[0].get("cost").is_none());
        assert_eq!(hidden[0]["tokens"]["total"], 10);
        settings["usage"] = json!({"showEstimatedCost":true});
        assert_eq!(
            svc.inner.cached_snapshots_for(&ids, &settings)[0]["cost"]["amount"],
            4
        );
        settings["agentInstances"]["work"]["config"]["configDir"] = json!(dir.path().join("other"));
        assert!(svc.inner.cached_snapshots_for(&ids, &settings).is_empty());
        assert!(svc.inner.cached_snapshots_for(&ids, &json!({})).is_empty());
    }

    #[test]
    fn antigravity_non_ascii_cadence_and_bad_iso_tz_do_not_panic() {
        let (outer, _) = super::ring_layouts::pick_usage_rings(
            "antigravity",
            &[json!({ "id": "antigravity:gemini:5ч", "usedPercent": 12.0 })],
            None,
        );
        assert_eq!(outer.as_deref(), Some("antigravity:gemini:5ч"));
        assert_eq!(parse_iso8601_utc_ms("2026-01-01T00:00:00+é000"), None);
        assert_eq!(parse_iso8601_utc_ms("2026-01-01T00:00:00+é0"), None);
    }
}
