//! Native Provider Usage subsystem (`UsageService`) for `poracode-hostd`.
//!
//! Collects real provider quota snapshots across built-in providers and
//! `settings.agentInstances` profiles behind a declarative collector table,
//! unseals `lc-safe:v1:` secrets from `provider-secrets.json`, reads native
//! OS credential vaults, persists `usage-cache.json` (v21), computes
//! `ringLayouts`, and emits `provider-usage` / `provider-usage-all` events.

pub mod collectors;
pub mod ring_layouts;
pub mod secrets;

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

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

pub const USAGE_CACHE_VERSION: u32 = 21;
const DEFAULT_REFRESH_INTERVAL_MS: u64 = 5 * 60_000;
const MIN_REFRESH_INTERVAL_MS: u64 = 2 * 60_000;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS: u64 = 5 * 60_000;

#[derive(Debug, Serialize, Deserialize)]
struct UsageCacheFile {
    version: u32,
    snapshots: Vec<Value>,
    #[serde(default, rename = "rateLimitAttempts")]
    rate_limit_attempts: BTreeMap<String, u32>,
}

#[derive(Default)]
struct InFlightState {
    finished: bool,
    response: Option<Value>,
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

struct UsageInner {
    base_dir: PathBuf,
    db: Arc<EmbeddedDb>,
    settings: Option<Arc<SettingsAuthority>>,
    events: Arc<EventBus>,
    secrets: Arc<UsageSecretStore>,
    http_agent: ureq::Agent,
    snapshots: Mutex<HashMap<String, Value>>,
    rate_limit_attempts: Mutex<HashMap<String, u32>>,
    in_flight: Mutex<HashMap<String, Arc<InFlightEntry>>>,
    shutdown: AtomicBool,
    timer_wakeup: Condvar,
    timer_lock: Mutex<()>,
    timer_started: AtomicBool,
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
            rate_limit_attempts: Mutex::new(HashMap::new()),
            in_flight: Mutex::new(HashMap::new()),
            shutdown: AtomicBool::new(false),
            timer_wakeup: Condvar::new(),
            timer_lock: Mutex::new(()),
            timer_started: AtomicBool::new(false),
        });
        inner.load_cache_from_disk();
        Self {
            inner,
            timer_thread: Mutex::new(None),
        }
    }

    pub fn set_secret_storage_key(&self, key_b64: &str) {
        self.inner.secrets.set_key_base64(key_b64);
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
            thread_guard.take()
        };
        let active: Vec<Arc<InFlightEntry>> = self
            .inner
            .in_flight
            .lock()
            .map(|map| map.values().cloned().collect())
            .unwrap_or_default();
        for entry in active {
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
        if self.inner.shutdown.load(Ordering::Acquire)
            || self
                .inner
                .timer_started
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_err()
        {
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
        self.ensure_auto_refresh_started();
        if self.inner.snapshots.lock().is_ok_and(|g| g.is_empty()) {
            self.inner.load_cache_from_disk();
        }
        let requested_ids = parse_requested_provider_ids(params);
        let settings_doc = self.inner.read_settings_doc();
        let selected_ring_groups = selected_ring_groups_from_settings(&settings_doc);
        let selected_ids = self
            .inner
            .resolve_target_ids(&settings_doc, requested_ids.as_deref());

        let snapshots = self.inner.cached_snapshots_for(&selected_ids);
        let ring_layouts = compute_ring_layouts(&snapshots, &selected_ring_groups);

        if !is_mock_agents_mode()
            && !self.inner.shutdown.load(Ordering::Acquire)
            && self
                .inner
                .needs_background_refresh(&settings_doc, &selected_ids)
        {
            let inner = Arc::clone(&self.inner);
            let _ = thread::Builder::new()
                .name("poracode-usage-bg-fetch".to_owned())
                .spawn(move || {
                    let _ = inner.collect_and_publish(requested_ids.as_deref(), false);
                });
        }

        Ok(build_usage_response(snapshots, true, ring_layouts))
    }

    pub fn refresh_provider_usage(&self, params: &Value) -> Result<Value, String> {
        self.ensure_auto_refresh_started();
        let requested_ids = parse_requested_provider_ids(params);
        let force = params["force"].as_bool() == Some(true);
        if is_mock_agents_mode() {
            let settings_doc = self.inner.read_settings_doc();
            let selected_ids = self
                .inner
                .resolve_target_ids(&settings_doc, requested_ids.as_deref());
            let snapshots = self.inner.cached_snapshots_for(&selected_ids);
            let ring_layouts = compute_ring_layouts(
                &snapshots,
                &selected_ring_groups_from_settings(&settings_doc),
            );
            return Ok(build_usage_response(snapshots, true, ring_layouts));
        }
        self.inner
            .collect_and_publish(requested_ids.as_deref(), force)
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
                    guard.insert(id.to_owned(), snap);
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
        let snapshots: Vec<Value> = self
            .snapshots
            .lock()
            .map(|g| g.values().cloned().collect())
            .unwrap_or_default();
        let attempts: BTreeMap<String, u32> = self
            .rate_limit_attempts
            .lock()
            .map(|g| g.iter().map(|(k, v)| (k.clone(), *v)).collect())
            .unwrap_or_default();
        let cache = UsageCacheFile {
            version: USAGE_CACHE_VERSION,
            snapshots,
            rate_limit_attempts: attempts,
        };
        let path = self.cache_path();
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(encoded) = serde_json::to_string(&cache) {
            let tmp = path.with_extension("tmp");
            if fs::write(&tmp, &encoded).is_ok() {
                let _ = fs::rename(&tmp, &path);
            }
        }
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
        let profile_targets = extract_profile_targets(settings_doc, &self.secrets);
        let mut by_id: BTreeMap<String, CollectionTarget> = BTreeMap::new();
        for spec in BUILTIN_COLLECTORS {
            by_id.insert(
                spec.id.to_owned(),
                CollectionTarget {
                    provider_id: spec.id.to_owned(),
                    spec,
                    env_overrides: BTreeMap::new(),
                    isolated_home: false,
                },
            );
        }
        for prof in profile_targets {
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
                } else if let Some(spec) = find_collector_spec(id) {
                    out.push(CollectionTarget {
                        provider_id: id.clone(),
                        spec,
                        env_overrides: BTreeMap::new(),
                        isolated_home: false,
                    });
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
        for prof in extract_profile_targets(settings_doc, &self.secrets) {
            if !ids.contains(&prof.provider_id) {
                ids.push(prof.provider_id);
            }
        }
        ids
    }

    fn cached_snapshots_for(&self, selected_ids: &[String]) -> Vec<Value> {
        let guard = self
            .snapshots
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let selected: BTreeSet<&str> = selected_ids.iter().map(String::as_str).collect();
        let mut out: Vec<Value> = if selected.is_empty() {
            guard.values().cloned().collect()
        } else {
            selected_ids
                .iter()
                .filter_map(|id| guard.get(id).cloned())
                .collect()
        };
        if selected.is_empty() {
            out.sort_by(|a, b| {
                a["providerId"]
                    .as_str()
                    .unwrap_or("")
                    .cmp(b["providerId"].as_str().unwrap_or(""))
            });
        }
        out
    }

    fn needs_background_refresh(&self, settings_doc: &Value, selected_ids: &[String]) -> bool {
        let now_ms = epoch_ms_now();
        let interval_ms = usage_refresh_interval_ms(settings_doc);
        let guard = self
            .snapshots
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for id in selected_ids {
            let Some(snap) = guard.get(id) else {
                return true;
            };
            if let Some(until) = snap["rateLimitedUntil"].as_u64()
                && until > now_ms
            {
                continue;
            }
            let effective_interval = find_collector_spec(id)
                .filter(|s| s.default_interval_minutes > 0)
                .map_or(interval_ms, |s| {
                    interval_ms.max(s.default_interval_minutes * 60_000)
                });
            let fetched_at = snap["fetchedAt"].as_u64().unwrap_or(0);
            if now_ms.saturating_sub(fetched_at) >= effective_interval {
                return true;
            }
        }
        false
    }

    fn collect_and_publish(
        &self,
        requested_ids: Option<&[String]>,
        force: bool,
    ) -> Result<Value, String> {
        let key = requested_ids.map_or_else(
            || "__all__".to_owned(),
            |ids| {
                let mut sorted = ids.to_vec();
                sorted.sort();
                sorted.dedup();
                sorted.join(",")
            },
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
                if !force && let Some(res) = guard.response.as_ref() {
                    return Ok(res.clone());
                }
            }
        };

        struct InFlightCleanup<'a> {
            in_flight: &'a Mutex<HashMap<String, Arc<InFlightEntry>>>,
            key: &'a str,
            entry: Arc<InFlightEntry>,
            response: Option<Value>,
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
                    if let Some(res) = self.response.take() {
                        state.response = Some(res);
                    }
                }
                self.entry.cv.notify_all();
            }
        }
        let mut _cleanup = InFlightCleanup {
            in_flight: &self.in_flight,
            key: &key,
            entry,
            response: None,
        };

        let settings_doc = self.read_settings_doc();
        let selected_ring_groups = selected_ring_groups_from_settings(&settings_doc);
        let targets = self.build_targets(&settings_doc, requested_ids);
        let now_ms = epoch_ms_now();

        let worker_count = targets.len().clamp(1, 6);
        let next_idx = AtomicUsize::new(0);
        let results: Mutex<Vec<Option<Value>>> = Mutex::new(vec![None; targets.len()]);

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

                        let prev_snap = self
                            .snapshots
                            .lock()
                            .ok()
                            .and_then(|g| g.get(&target.provider_id).cloned());

                        if !force
                            && let Some(ref prev) = prev_snap
                            && let Some(until) = prev["rateLimitedUntil"].as_u64()
                            && until > now_ms
                        {
                            if let Ok(mut r) = results.lock() {
                                r[idx] = Some(prev.clone());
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

                        // Retain last displayable usage if transient error occurred, preserving original `fetchedAt`.
                        let final_snap = if let Some(prev) = prev_snap
                            && snap["status"].as_str() == Some("error")
                            && has_displayable_usage(&prev)
                            && !has_displayable_usage(&snap)
                        {
                            merge_transient_error_snapshot(prev, snap)
                        } else {
                            snap
                        };

                        if let Ok(mut guard) = self.snapshots.lock() {
                            guard.insert(target.provider_id.clone(), final_snap.clone());
                        }
                        self.events.publish(json!({
                            "type": "provider-usage",
                            "snapshot": final_snap,
                        }));
                        if let Ok(mut r) = results.lock() {
                            r[idx] = Some(final_snap);
                        }
                    }
                });
            }
        });

        let collected: Vec<Value> = results
            .into_inner()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .into_iter()
            .flatten()
            .collect();

        if !self.shutdown.load(Ordering::Acquire) {
            self.write_cache_to_disk();
            self.events.publish(json!({
                "type": "provider-usage-all",
                "snapshots": collected,
            }));
        }

        let ring_layouts = compute_ring_layouts(&collected, &selected_ring_groups);
        let response = build_usage_response(collected, false, ring_layouts);
        _cleanup.response = Some(response.clone());
        Ok(response)
    }
}

fn merge_transient_error_snapshot(prev: Value, snap: Value) -> Value {
    let mut merged = prev;
    if let Some(obj) = merged.as_object_mut() {
        obj.insert("status".into(), json!("error"));
        if let Some(err) = snap.get("error") {
            obj.insert("error".into(), err.clone());
        }
    }
    merged
}

fn auto_refresh_loop(inner: &Arc<UsageInner>) {
    loop {
        let settings_doc = inner.read_settings_doc();
        let interval_ms = usage_refresh_interval_ms(&settings_doc);
        {
            let guard = inner
                .timer_lock
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let _ = inner
                .timer_wakeup
                .wait_timeout_while(guard, Duration::from_millis(interval_ms), |_| {
                    !inner.shutdown.load(Ordering::Acquire)
                })
                .unwrap_or_else(std::sync::PoisonError::into_inner);
        }
        if inner.shutdown.load(Ordering::Acquire) {
            break;
        }
        let doc = inner.read_settings_doc();
        if usage_auto_refresh_enabled(&doc) {
            let _ = inner.collect_and_publish(None, false);
        }
    }
}

fn usage_auto_refresh_enabled(settings_doc: &Value) -> bool {
    settings_doc
        .pointer("/usage/autoRefresh")
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

fn usage_refresh_interval_ms(settings_doc: &Value) -> u64 {
    settings_doc
        .pointer("/usage/intervalMinutes")
        .and_then(Value::as_u64)
        .map(|m| (m * 60_000).max(MIN_REFRESH_INTERVAL_MS))
        .unwrap_or(DEFAULT_REFRESH_INTERVAL_MS)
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
    fn secret_store_seals_and_unseals_lc_safe_v1_aes_256_gcm() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = UsageSecretStore::new(dir.path().to_path_buf());
        let key_bytes = [0x42u8; 32];
        store.set_key_base64(&STANDARD.encode(key_bytes));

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
        store.set_key_base64(&STANDARD.encode([7u8; 32]));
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
        let targets = extract_profile_targets(&settings, &store);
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
        let merged = merge_transient_error_snapshot(prev, transient_err);
        assert_eq!(merged["status"], json!("error"));
        assert_eq!(merged["error"], json!("HTTP 503"));
        assert_eq!(merged["fetchedAt"], json!(1_700_000_000_000u64));
        assert_eq!(merged["windows"][0]["usedPercent"], json!(22.0));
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
