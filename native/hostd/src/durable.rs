//! Native `BackendDurableServices` orchestrator and local `HostControlServer`.
//!
//! Coordinates the background loops owned by the live host root:
//! - Schedule timer tick loop (due evaluation, durable run creation before
//!   supervisor launch, inbox & run status transitions).
//! - PR watch poll/reconcile loop (`managed_pr_watch` + `poracode_forge_http` +
//!   `EmbeddedDb`).
//! - Bounded memory capture loop (B4 caps: 500 rows/pass max, 2 MiB message
//!   skip cap, skipping pre-opt-in & suppressed assistant text).
//! - Git-state summary cache (bounded LRU / B5 O(1) patch publishing to
//!   `EventBus`).
//! - `HostControlServer` local loopback admin/control HTTP endpoint writing
//!   `host-control.json` with 0o600 permissions and HMAC proof verification.

use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aws_lc_rs::{constant_time::verify_slices_are_equal, hmac};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::auth::{AuthStore, OPERATOR_SCOPES, PairingOptions};
use crate::db::EmbeddedDb;
use crate::events::EventBus;
use crate::host_admin::{HostAdminConfig, HostAdminService};
use crate::ownership::CustodyGuard;
use crate::settings_authority::SettingsAuthority;
use crate::shutdown::ShutdownSignal;
use crate::supervisor_bridge::SupervisorBridgeClient;

/// B4 bound: maximum runtime item rows inspected in a single memory capture pass.
pub const MEMORY_CAPTURE_MAX_ROWS_PER_PASS: u32 = 500;
/// B4 bound: maximum byte budget per memory capture pass (2 MiB).
pub const MEMORY_CAPTURE_MAX_BYTES_PER_PASS: usize = 2 * 1024 * 1024;
/// Maximum projects retained in the bounded git-state LRU cache.
pub const MAX_GIT_CACHE_PROJECTS: usize = 128;
/// Maximum threads retained in the git-summaries projection cache.
pub const MAX_GIT_SUMMARY_THREADS: usize = 2048;

/// Discovery filename written under the host data root (`host-control.json`).
pub const HOST_CONTROL_DISCOVERY_FILE: &str = "host-control.json";
/// Discovery format version matching `HOST_CONTROL_DISCOVERY_VERSION`.
pub const HOST_CONTROL_DISCOVERY_VERSION: u64 = 1;
/// Wire protocol version matching `HOST_CONTROL_PROTOCOL_VERSION`.
pub const HOST_CONTROL_PROTOCOL_VERSION: u64 = 2;
/// Maximum request bytes accepted by `HostControlServer`.
const HOST_CONTROL_MAX_REQUEST_BYTES: usize = 4_096;
/// Maximum admin request bytes accepted by `HostControlServer`.
const HOST_ADMIN_MAX_REQUEST_BYTES: usize = 64 * 1024;
/// Maximum response bytes emitted by `HostControlServer`.
const HOST_CONTROL_MAX_RESPONSE_BYTES: usize = 16_384;
/// Maximum admin response bytes emitted by `HostControlServer` (1 MiB).
const HOST_ADMIN_MAX_RESPONSE_BYTES: usize = 1_048_576;
/// Maximum age of an HMAC control request proof (5s).
const MAX_CONTROL_PROOF_AGE_MS: u64 = 5_000;
/// Maximum clock skew into the future for a control request proof (1s).
const MAX_CONTROL_FUTURE_SKEW_MS: u64 = 1_000;
/// Maximum concurrent in-flight control requests.
const MAX_CONTROL_REQUESTS: usize = 16;
/// Maximum cached mutating control receipts (`MAX_RECEIPTS`).
const MAX_CONTROL_RECEIPTS: usize = 64;
/// Retention window for mutating control receipts (`RECEIPT_WINDOW_MS`, 60s).
const CONTROL_RECEIPT_WINDOW_MS: u64 = 60_000;

const SCHEDULE_RETRY_MS: u64 = 15_000;
const MAX_UNSAVED_SCHEDULE_RUNS: usize = 256;
const PR_WATCH_TICK_INTERVAL: Duration = Duration::from_secs(30);
const MEMORY_TICK_INTERVAL: Duration = Duration::from_secs(20);
const DEFAULT_MEMORY_SETTLE_MS: i64 = 60_000;
const MEMORY_RETRY_BACKOFF_MS: u64 = 10 * 60_000;

/// Authenticated build identity advertised by `HostControlServer` `status`
/// and checked by `admit` (`hostBuildIdentitySchema`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostBuildIdentity {
    pub version: String,
    pub source_revision: Option<String>,
    pub entrypoint_sha256: Option<String>,
    pub root: String,
    pub layout_kind: String,
}

impl HostBuildIdentity {
    /// Construct a default build identity for an owner running from a root.
    pub fn default_for(version: impl Into<String>, root: &Path) -> Self {
        let ver = version.into();
        let resolved_version = if ver.trim().is_empty() {
            env!("CARGO_PKG_VERSION").to_owned()
        } else {
            ver
        };
        let resolved_root = std::env::current_exe()
            .ok()
            .and_then(|p| {
                p.parent()
                    .map(|parent| parent.to_string_lossy().into_owned())
            })
            .unwrap_or_else(|| root.to_string_lossy().into_owned());
        Self {
            version: resolved_version,
            source_revision: None,
            entrypoint_sha256: None,
            root: resolved_root,
            layout_kind: "checkout".to_owned(),
        }
    }
}

/// Configuration for [`DurableServices`] and its [`HostControlServer`].
#[derive(Clone, Debug)]
pub struct DurableConfig {
    pub base_dir: PathBuf,
    pub database_path: PathBuf,
    pub host_id: String,
    pub owner_generation: String,
    pub profile_namespace: String,
    pub mode: String,
    pub app_version: String,
    pub http_base_url: Option<String>,
    pub ws_base_url: Option<String>,
    pub build: HostBuildIdentity,
    pub staging: bool,
}

/// Statistics returned by a single bounded memory capture pass.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct MemoryCaptureStats {
    pub captured: usize,
    pub spooled: usize,
    pub skipped_historical: usize,
    pub rows_inspected: u32,
    pub bytes_inspected: usize,
}

/// Statistics returned by a single schedule evaluation tick.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct ScheduleTickStats {
    pub evaluated: usize,
    pub launched: usize,
    pub failed: usize,
    pub skipped: usize,
}

/// Statistics returned by a single PR watch evaluation tick.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct PrWatchTickStats {
    pub evaluated: usize,
    pub updated: usize,
    pub errors: usize,
}

/// Bounded LRU cache of project git-state snapshots and O(1) thread git summaries.
#[derive(Default)]
pub struct GitStateCache {
    max_projects: usize,
    max_threads: usize,
    projects: HashMap<String, Value>,
    project_order: VecDeque<String>,
    thread_summaries: HashMap<String, Value>,
    thread_order: VecDeque<String>,
}

impl GitStateCache {
    /// Construct a bounded cache with explicit capacities.
    pub fn with_capacity(max_projects: usize, max_threads: usize) -> Self {
        Self {
            max_projects: max_projects.max(1),
            max_threads: max_threads.max(1),
            projects: HashMap::new(),
            project_order: VecDeque::new(),
            thread_summaries: HashMap::new(),
            thread_order: VecDeque::new(),
        }
    }

    /// Apply a git-state patch in O(1) amortized time, evicting the oldest entry
    /// when over capacity, and publish the patch to `EventBus`.
    pub fn apply_patch(&mut self, patch: &Value, events: &EventBus) {
        if let Some(project_key) = patch
            .get("projectKey")
            .and_then(Value::as_str)
            .or_else(|| patch.get("projectId").and_then(Value::as_str))
            .filter(|k| !k.is_empty())
        {
            self.touch_project(project_key, patch.clone());
        }
        if let Some(summaries) = patch.get("threadSummaries").and_then(Value::as_object) {
            for (thread_id, summary) in summaries {
                self.touch_thread_summary(thread_id, summary.clone());
            }
            events.publish(json!({
                "type": "git-summaries-changed",
                "kind": "git-summaries-changed",
                "summaries": summaries,
            }));
        }
        events.publish(json!({
            "type": "git-state-patch",
            "kind": "git-state-patch",
            "patch": patch,
        }));
    }

    /// Update or insert one thread's summary entry in O(1) amortized time.
    pub fn put_thread_summary(&mut self, thread_id: &str, summary: Value) {
        self.touch_thread_summary(thread_id, summary);
    }

    fn touch_project(&mut self, key: &str, value: Value) {
        if self.projects.contains_key(key) {
            self.project_order.retain(|existing| existing != key);
        } else if self.projects.len() >= self.max_projects
            && let Some(evicted) = self.project_order.pop_front()
        {
            self.projects.remove(&evicted);
        }
        self.project_order.push_back(key.to_owned());
        self.projects.insert(key.to_owned(), value);
    }

    fn touch_thread_summary(&mut self, thread_id: &str, value: Value) {
        if self.thread_summaries.contains_key(thread_id) {
            self.thread_order.retain(|existing| existing != thread_id);
        } else if self.thread_summaries.len() >= self.max_threads
            && let Some(evicted) = self.thread_order.pop_front()
        {
            self.thread_summaries.remove(&evicted);
        }
        self.thread_order.push_back(thread_id.to_owned());
        self.thread_summaries.insert(thread_id.to_owned(), value);
    }

    /// Current cached project snapshots.
    pub fn snapshot(&self) -> Value {
        let mut map = Map::new();
        for (key, value) in &self.projects {
            map.insert(key.clone(), value.clone());
        }
        Value::Object(map)
    }

    /// Slice cached thread git summaries for a bounded page of thread ids.
    pub fn summaries_for_threads(&self, thread_ids: &[&str]) -> Value {
        let mut map = Map::new();
        for id in thread_ids {
            if let Some(summary) = self.thread_summaries.get(*id) {
                map.insert((*id).to_owned(), summary.clone());
            }
        }
        Value::Object(map)
    }

    /// Number of cached project states.
    pub fn project_count(&self) -> usize {
        self.projects.len()
    }

    /// Number of cached thread summaries.
    pub fn thread_summary_count(&self) -> usize {
        self.thread_summaries.len()
    }
}

#[derive(Default)]
struct MemoryLoopState {
    was_enabled: Option<bool>,
    admitted: bool,
}

#[derive(Clone, Debug)]
struct ActiveScheduleRun {
    run_id: String,
    thread_id: String,
}

#[derive(Default)]
struct ScheduleLoopState {
    in_flight: HashMap<String, ActiveScheduleRun>,
    /// Outcomes the database refused, oldest first. The timer retries them.
    unsaved: Vec<ScheduleSettlement>,
}

/// The final state of one scheduled run and what its schedule shows for it.
#[derive(Clone, Debug)]
struct ScheduleSettlement {
    schedule_id: String,
    run: ActiveScheduleRun,
    status: &'static str,
    /// `update_schedule_run` parameters.
    run_update: Value,
    /// `patch_schedule_runtime` parameters; dropped once a newer run starts.
    schedule_update: Option<Value>,
}

/// Callback interface for graceful shutdown requested over `HostControlServer`.
pub type ShutdownCallback = Arc<dyn Fn() + Send + Sync>;

/// Callback interface for staging admission requested over `HostControlServer` (`admit`).
pub type AdmitCallback = Arc<dyn Fn() -> Result<(), String> + Send + Sync>;

#[derive(Clone, Debug)]
pub struct ControlRuntimeState {
    changed: Arc<Condvar>,
    upgrade_configuration: Option<String>,
    pub state: String,
    pub admission: String,
    pub endpoint: Option<String>,
}

/// Native durable services orchestrator replacing TypeScript `BackendDurableServices`.
pub struct DurableServices {
    config: DurableConfig,
    custody: CustodyGuard,
    db: Arc<EmbeddedDb>,
    settings: Option<Arc<SettingsAuthority>>,
    auth: Option<Arc<AuthStore>>,
    events: Arc<EventBus>,
    native_supervisor: Option<Arc<crate::native_supervisor::NativeSupervisor>>,
    supervisor_bridge: Option<Arc<SupervisorBridgeClient>>,
    git_cache: Mutex<GitStateCache>,
    memory_state: Mutex<MemoryLoopState>,
    memory_wakeup: Arc<(Mutex<u64>, Condvar)>,
    schedule_state: Mutex<ScheduleLoopState>,
    schedule_tick: Mutex<()>,
    schedule_observer_subscription: Mutex<Option<String>>,
    shutdown: Arc<ShutdownSignal>,
    workers: Mutex<Vec<JoinHandle<()>>>,
    control: Mutex<Option<HostControlServer>>,
    control_runtime: Arc<Mutex<ControlRuntimeState>>,
    admin_service: Mutex<Option<Arc<HostAdminService>>>,
}

impl DurableServices {
    /// Construct the durable services orchestrator bound to the owner's held
    /// custody guard and embedded database.
    pub fn new(
        config: DurableConfig,
        custody: CustodyGuard,
        db: Arc<EmbeddedDb>,
        events: Arc<EventBus>,
    ) -> Self {
        let initial_admission = if config.staging { "held" } else { "open" };
        let initial_state = if !config.staging && config.http_base_url.is_some() {
            "ready"
        } else {
            "starting"
        };
        let initial_endpoint = if config.staging {
            None
        } else {
            config.http_base_url.clone()
        };
        Self {
            config,
            custody,
            db,
            settings: None,
            auth: None,
            events,
            native_supervisor: None,
            supervisor_bridge: None,
            git_cache: Mutex::new(GitStateCache::with_capacity(
                MAX_GIT_CACHE_PROJECTS,
                MAX_GIT_SUMMARY_THREADS,
            )),
            memory_state: Mutex::new(MemoryLoopState::default()),
            memory_wakeup: Arc::new((Mutex::new(0), Condvar::new())),
            schedule_state: Mutex::new(ScheduleLoopState::default()),
            schedule_tick: Mutex::new(()),
            schedule_observer_subscription: Mutex::new(None),
            shutdown: Arc::new(ShutdownSignal::new()),
            workers: Mutex::new(Vec::new()),
            control: Mutex::new(None),
            control_runtime: Arc::new(Mutex::new(ControlRuntimeState {
                changed: Arc::new(Condvar::new()),
                upgrade_configuration: None,
                state: initial_state.to_owned(),
                admission: initial_admission.to_owned(),
                endpoint: initial_endpoint,
            })),
            admin_service: Mutex::new(None),
        }
    }

    /// Attach the transactional settings authority used by `"admin"` commands.
    pub fn with_settings(mut self, settings: Arc<SettingsAuthority>) -> Self {
        let wakeup = Arc::downgrade(&self.memory_wakeup);
        settings.add_commit_listener(Arc::new(move |commit| {
            if commit
                .changes
                .iter()
                .any(|change| change.subject.top_level_field() == "memory")
                && let Some(wakeup) = wakeup.upgrade()
            {
                let (revision, changed) = &*wakeup;
                let mut revision = lock_unpoisoned(revision);
                *revision = revision.wrapping_add(1);
                changed.notify_all();
            }
        }));
        self.settings = Some(settings);
        self
    }

    /// Attach the auth store (used by `HostControlServer` for local pairing minting).
    pub fn with_auth(mut self, auth: Arc<AuthStore>) -> Self {
        self.auth = Some(auth);
        self
    }

    /// Attach the embedded native Rust supervisor (Phase 6a).
    pub fn with_native_supervisor(
        mut self,
        native: Arc<crate::native_supervisor::NativeSupervisor>,
    ) -> Self {
        self.native_supervisor = Some(native);
        self
    }

    /// Attach the supervisor framed IPC bridge for schedule and PR watch launches.
    pub fn with_supervisor_bridge(mut self, bridge: Arc<SupervisorBridgeClient>) -> Self {
        self.supervisor_bridge = Some(bridge);
        self
    }

    /// The held custody guard for this owner incarnation.
    pub fn custody(&self) -> CustodyGuard {
        self.custody
    }

    /// Apply a git-state patch into the bounded LRU cache and broadcast to `EventBus`.
    pub fn apply_git_patch(&self, patch: &Value) {
        let mut cache = lock_unpoisoned(&self.git_cache);
        cache.apply_patch(patch, &self.events);
    }

    /// Read git summaries for a list of thread ids from the bounded cache.
    pub fn git_summaries_for(&self, thread_ids: &[&str]) -> Value {
        let cache = lock_unpoisoned(&self.git_cache);
        cache.summaries_for_threads(thread_ids)
    }

    pub fn git_summaries_in_order(&self, thread_ids: &[&str]) -> Value {
        let ids: std::collections::HashSet<&str> = thread_ids.iter().copied().collect();
        let cache = lock_unpoisoned(&self.git_cache);
        Value::Object(
            cache
                .thread_summaries
                .iter()
                .filter(|(id, _)| ids.contains(id.as_str()))
                .map(|(id, summary)| (id.clone(), summary.clone()))
                .collect(),
        )
    }

    pub fn set_upgrade_configuration(&self, digest: Option<String>) {
        lock_unpoisoned(&self.control_runtime).upgrade_configuration = digest;
    }

    /// Mark the control surface ready and publish its bound HTTP endpoint.
    pub fn set_control_ready(&self, http_base_url: Option<String>) {
        {
            let mut rt = lock_unpoisoned(&self.control_runtime);
            rt.state = "ready".to_owned();
            rt.changed.notify_all();
            if let Some(ep) = &http_base_url {
                rt.endpoint = Some(ep.clone());
            }
        }
        if let Some(admin) = lock_unpoisoned(&self.admin_service).as_ref() {
            admin.set_http_endpoint(http_base_url);
        }
    }

    /// Start the local `HostControlServer` and write `host-control.json`.
    pub fn start_host_control(
        &self,
        on_shutdown: Option<ShutdownCallback>,
    ) -> Result<SocketAddr, String> {
        self.start_host_control_with_admit(on_shutdown, None)
    }

    /// Start the local `HostControlServer` with an optional staging `admit` hook.
    pub fn start_host_control_with_admit(
        &self,
        on_shutdown: Option<ShutdownCallback>,
        on_admit: Option<AdmitCallback>,
    ) -> Result<SocketAddr, String> {
        let mut slot = lock_unpoisoned(&self.control);
        if let Some(existing) = slot.as_ref() {
            return Ok(existing.addr());
        }
        let endpoint = lock_unpoisoned(&self.control_runtime).endpoint.clone();
        let mut admin_val = HostAdminService::new(
            HostAdminConfig {
                base_dir: self.config.base_dir.clone(),
                database_path: self.config.database_path.clone(),
                profile_namespace: self.config.profile_namespace.clone(),
                http_base_url: endpoint,
            },
            Arc::clone(&self.db),
            self.settings.clone(),
            self.auth.clone(),
            Arc::clone(&self.events),
            self.supervisor_bridge.clone(),
        );
        if let Some(native) = &self.native_supervisor {
            admin_val = admin_val.with_native_supervisor(Arc::clone(native));
        }
        let admin = Arc::new(admin_val);
        *lock_unpoisoned(&self.admin_service) = Some(Arc::clone(&admin));

        let server = HostControlServer::start(
            self.config.clone(),
            Arc::clone(&self.control_runtime),
            self.auth.clone(),
            admin,
            on_admit,
            on_shutdown,
        )?;
        let addr = server.addr();
        *slot = Some(server);
        Ok(addr)
    }

    /// Start background loops (schedule timer, PR watch reconcile, bounded memory capture).
    pub fn start_background_loops(self: &Arc<Self>) -> Result<(), String> {
        if self.shutdown.is_triggered() {
            return Err("durable services are shutting down".to_owned());
        }
        let mut workers = lock_unpoisoned(&self.workers);
        if !workers.is_empty() {
            return Ok(());
        }
        workers.push(spawn_schedule_observer(Arc::clone(self))?);
        workers.push(spawn_schedule_timer(Arc::clone(self))?);
        workers.push(spawn_pr_watch_loop(Arc::clone(self))?);
        workers.push(spawn_memory_capture_loop(Arc::clone(self))?);
        Ok(())
    }

    /// Stop background loops and shut down `HostControlServer`, removing `host-control.json`.
    pub fn shutdown(&self) {
        self.shutdown.trigger();
        {
            let _revision = lock_unpoisoned(&self.memory_wakeup.0);
            self.memory_wakeup.1.notify_all();
        }
        self.db.wake_schedules();
        self.db.wake_pr_watches();
        if let Some(id) = lock_unpoisoned(&self.schedule_observer_subscription).take() {
            self.events.unsubscribe(&id);
        }
        {
            let mut rt = lock_unpoisoned(&self.control_runtime);
            rt.state = "stopping".to_owned();
            rt.changed.notify_all();
        }
        if let Some(admin) = lock_unpoisoned(&self.admin_service).as_ref() {
            admin.dispose();
        }
        let handles: Vec<JoinHandle<()>> = {
            let mut workers = lock_unpoisoned(&self.workers);
            std::mem::take(&mut *workers)
        };
        for handle in handles {
            let _ = handle.join();
        }
        self.retry_unsaved_schedule_runs();
        if let Some(mut control) = lock_unpoisoned(&self.control).take() {
            control.stop();
        }
    }

    /// Immediately trigger a scheduled task by id (backing `runScheduleNow`).
    pub fn run_schedule_now(&self, schedule_id: &str) -> Result<Value, String> {
        let _tick = lock_unpoisoned(&self.schedule_tick);
        let task = self
            .db
            .schedule(schedule_id)?
            .ok_or_else(|| format!("Schedule not found: {schedule_id}"))?;
        let now_ms_val = now_ms();
        let now_iso = format_iso_ms(now_ms_val);
        let launched =
            self.execute_schedule_attempt(&task, schedule_id, &now_iso, &now_iso, false)?;
        let refreshed = self.db.schedule(schedule_id).ok().flatten().unwrap_or(task);
        Ok(json!({
            "schedule": refreshed,
            "launched": launched,
        }))
    }

    /// Cancel an in-flight scheduled task run and interrupt its thread if active.
    pub fn cancel_schedule_run(&self, run_id: &str) -> Result<bool, String> {
        let trimmed = run_id.trim();
        if trimmed.is_empty() {
            return Err("Schedule run id is required.".to_owned());
        }
        let run = self
            .db
            .execute_op("read_schedule_run", &json!({ "id": trimmed }))
            .map_err(|e| e.message)?;
        if run.is_null() {
            return Ok(false);
        }
        let status = run.get("status").and_then(Value::as_str).unwrap_or("");
        if matches!(status, "succeeded" | "failed" | "cancelled") {
            return Ok(false);
        }
        let now_iso = format_iso_ms(now_ms());
        let cancelled = json!({
            "id": trimmed,
            "patch": {
                "status": "cancelled",
                "completedAt": now_iso,
            }
        });
        self.db
            .execute_op("update_schedule_run", &cancelled)
            .map_err(|e| e.message)?;

        let schedule_id = run
            .get("scheduleId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let thread_id = run
            .get("threadId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();

        if !schedule_id.is_empty() {
            {
                let mut st = lock_unpoisoned(&self.schedule_state);
                if st
                    .in_flight
                    .get(&schedule_id)
                    .is_some_and(|active| active.run_id == trimmed)
                {
                    st.in_flight.remove(&schedule_id);
                }
            }
        }

        if !thread_id.is_empty()
            && (self.native_supervisor.is_some() || self.supervisor_bridge.is_some())
        {
            let _ = crate::native_supervisor::dispatch_native_or_bridge(
                self.native_supervisor.as_deref(),
                self.supervisor_bridge.as_deref(),
                "interruptThread",
                json!({ "threadId": thread_id }),
            );
        }

        self.settle_schedule_run(ScheduleSettlement {
            schedule_update: (!schedule_id.is_empty()).then(|| {
                json!({
                    "id": schedule_id,
                    "patch": {
                        "lastStatus": "cancelled",
                        "lastCompletedAt": now_iso,
                        "updatedAt": now_iso,
                    }
                })
            }),
            schedule_id,
            run: ActiveScheduleRun {
                run_id: trimmed.to_owned(),
                thread_id,
            },
            status: "cancelled",
            run_update: cancelled,
        });
        Ok(true)
    }

    /// Observe runtime thread completion events and transition any matching
    /// active scheduled run to `"succeeded"` or `"failed"`.
    #[cfg(test)]
    pub(crate) fn handle_schedule_bus_event(&self, event: &Value) {
        let Some((thread_id, outcome, error_msg)) = extract_thread_completion(event) else {
            return;
        };
        let run_id = lock_unpoisoned(&self.schedule_state)
            .in_flight
            .values()
            .find(|run| run.thread_id == thread_id)
            .map(|run| run.run_id.clone());
        if let Some(run_id) = run_id {
            self.finish_scheduled_run(run_id, outcome, error_msg);
        }
    }

    fn finish_scheduled_run(&self, run_id: String, outcome: bool, error_msg: Option<String>) {
        let matched = {
            let mut st = lock_unpoisoned(&self.schedule_state);
            let schedule_key = st
                .in_flight
                .iter()
                .find(|(_, active)| active.run_id == run_id)
                .map(|(k, _)| k.clone());
            schedule_key.and_then(|k| st.in_flight.remove(&k).map(|active| (k, active)))
        };
        let Some((schedule_id, active)) = matched else {
            return;
        };
        let finished_at = format_iso_ms(now_ms());
        let final_status = if outcome { "succeeded" } else { "failed" };
        self.settle_schedule_run(ScheduleSettlement {
            run_update: json!({
                "id": active.run_id,
                "patch": {
                    "status": final_status,
                    "completedAt": finished_at,
                    "error": error_msg,
                }
            }),
            schedule_update: Some(json!({
                "id": schedule_id,
                "patch": {
                    "lastStatus": final_status,
                    "lastCompletedAt": finished_at,
                    "lastError": error_msg,
                    "updatedAt": finished_at,
                }
            })),
            schedule_id,
            run: active,
            status: final_status,
        });
    }

    /// Save a run's outcome and announce it. A refused write keeps the outcome
    /// for the timer to retry, so a finished run cannot stay "running".
    fn settle_schedule_run(&self, settlement: ScheduleSettlement) {
        if let Err(error) = self.save_schedule_settlement(&settlement) {
            eprintln!(
                "poracode-hostd: could not save scheduled run {}; will retry: {error}",
                settlement.run.run_id
            );
            {
                let mut state = lock_unpoisoned(&self.schedule_state);
                if state.unsaved.len() >= MAX_UNSAVED_SCHEDULE_RUNS {
                    state.unsaved.remove(0);
                }
                state.unsaved.push(settlement);
            }
            self.db.wake_schedules();
        }
    }

    fn save_schedule_settlement(&self, settlement: &ScheduleSettlement) -> Result<(), String> {
        self.db
            .execute_op("update_schedule_run", &settlement.run_update)
            .map_err(|e| e.message)?;
        if let Some(update) = &settlement.schedule_update {
            self.db
                .execute_op("patch_schedule_runtime", update)
                .map_err(|e| e.message)?;
        }
        self.events.publish(json!({
            "type": "schedule-run-updated",
            "kind": "schedule-run-updated",
            "scheduleId": settlement.schedule_id,
            "runId": settlement.run.run_id,
            "threadId": settlement.run.thread_id,
            "status": settlement.status,
        }));
        Ok(())
    }

    fn has_unsaved_schedule_runs(&self) -> bool {
        !lock_unpoisoned(&self.schedule_state).unsaved.is_empty()
    }

    /// Retry refused outcomes in order.
    fn retry_unsaved_schedule_runs(&self) {
        // Do not wait for a launch in progress when there is nothing to save.
        if !self.has_unsaved_schedule_runs() {
            return;
        }
        // A run started meanwhile must not be overwritten by an older outcome.
        let _tick = lock_unpoisoned(&self.schedule_tick);
        let unsaved = std::mem::take(&mut lock_unpoisoned(&self.schedule_state).unsaved);
        let mut refused: Vec<_> = unsaved
            .into_iter()
            .filter(|settlement| self.save_schedule_settlement(settlement).is_err())
            .collect();
        let mut state = lock_unpoisoned(&self.schedule_state);
        refused.append(&mut state.unsaved);
        state.unsaved = refused;
    }

    /// Evaluate due schedules once: creates a durable `scheduled_task_runs`
    /// attempt BEFORE dispatching to `SupervisorBridgeClient`, then records run
    /// outcome and publishes updates onto `EventBus`.
    pub fn tick_schedules_once(&self, now_ms_val: u64) -> Result<ScheduleTickStats, String> {
        // A manual run-now can race the timer after its committed wakeup.
        let _tick = lock_unpoisoned(&self.schedule_tick);
        if self.shutdown.is_triggered() {
            return Ok(ScheduleTickStats::default());
        }
        let (evaluated, tasks) = self.db.due_schedules(|deadline| {
            parse_iso_ms(deadline).is_some_and(|due| due <= now_ms_val)
        })?;
        let mut stats = ScheduleTickStats {
            evaluated,
            ..Default::default()
        };
        let now_iso_str = format_iso_ms(now_ms_val);
        for task in &tasks {
            if self.shutdown.is_triggered() {
                break;
            }
            let Some(schedule_id) = task.get("id").and_then(Value::as_str) else {
                continue;
            };
            let Some(next_run_at) = task.get("nextRunAt").and_then(Value::as_str) else {
                continue;
            };
            if lock_unpoisoned(&self.schedule_state)
                .in_flight
                .contains_key(schedule_id)
            {
                stats.skipped += 1;
                continue;
            }
            match self.execute_schedule_attempt(task, schedule_id, next_run_at, &now_iso_str, true)
            {
                Ok(true) => stats.launched += 1,
                Ok(false) => stats.skipped += 1,
                Err(_) => stats.failed += 1,
            }
        }
        Ok(stats)
    }

    fn execute_schedule_attempt(
        &self,
        task: &Value,
        schedule_id: &str,
        scheduled_for: &str,
        started_at: &str,
        scheduled: bool,
    ) -> Result<bool, String> {
        let mut admission_params = json!({ "task": task });
        if scheduled {
            admission_params["scheduledFor"] = json!(scheduled_for);
        }
        let admission = self
            .db
            .execute_op("admit_schedule_execution", &admission_params)
            .map_err(|e| e.message)?;
        if admission.as_str() != Some("accepted") {
            return Ok(false);
        }
        let run_id = Uuid::new_v4().to_string();
        let thread_id = task
            .pointer("/automation/mode/threadId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| Uuid::new_v4().to_string());

        // Step 1: Enforce durable run record BEFORE launching via supervisor.
        let insert_res = self.db.execute_op(
            "insert_schedule_run",
            &json!({
                "run": {
                    "id": run_id,
                    "scheduleId": schedule_id,
                    "threadId": thread_id,
                    "scheduledFor": scheduled_for,
                    "trigger": "scheduled",
                    "attempt": 1,
                    "iteration": task.get("iterationCount").and_then(Value::as_i64).unwrap_or(0) + 1,
                    "startedAt": started_at,
                    "status": "running",
                    "result": {
                        "version": 1,
                        "unread": true,
                        "archivedAt": null
                    }
                }
            }),
        );
        if let Err(err) = insert_res {
            return Err(err.message);
        }

        // Advance the schedule before dispatch so a fast completion cannot
        // invalidate the edit guard and leave this occurrence due.
        let advanced_ms = now_ms();
        let advanced_at = format_iso_ms(advanced_ms);
        let next_run_at = compute_next_run_iso(task, advanced_ms);
        let advance = self.db.execute_op(
            "patch_schedule_runtime",
            &json!({
                "id": schedule_id,
                "expected": {
                    "nextRunAt": task["nextRunAt"],
                    "enabled": task["enabled"],
                    "updatedAt": task["updatedAt"],
                },
                "patch": {
                    "lastRunAt": started_at,
                    "lastStatus": "running",
                    "lastError": null,
                    "nextRunAt": next_run_at,
                    "updatedAt": advanced_at,
                }
            }),
        );

        if !matches!(advance, Ok(Value::Bool(true))) {
            let (status, error) = match &advance {
                Err(err) => ("failed", err.message.clone()),
                _ => ("cancelled", "Schedule changed before dispatch.".to_owned()),
            };
            let _ = self.db.execute_op(
                "update_schedule_run",
                &json!({
                    "id": run_id,
                    "patch": {
                        "status": status,
                        "completedAt": advanced_at,
                        "error": error,
                    }
                }),
            );
            self.events.publish(json!({
                "type":"schedule-run-updated","kind":"schedule-run-updated",
                "scheduleId":schedule_id,"runId":run_id,"status":status
            }));
            return match advance {
                Err(err) => Err(err.message),
                _ => Ok(false),
            };
        }

        {
            let mut state = lock_unpoisoned(&self.schedule_state);
            for older in &mut state.unsaved {
                if older.schedule_id == schedule_id {
                    older.schedule_update = None;
                }
            }
            state.in_flight.insert(
                schedule_id.to_owned(),
                ActiveScheduleRun {
                    run_id: run_id.clone(),
                    thread_id: thread_id.clone(),
                },
            );
        }

        self.events.publish(json!({
            "type": "schedule-run-updated",
            "kind": "schedule-run-updated",
            "scheduleId": schedule_id,
            "runId": run_id,
            "threadId": thread_id,
            "status": "running",
        }));

        let project_id_val = task.get("projectId").cloned().unwrap_or(Value::Null);
        let project_location = project_id_val
            .as_str()
            .filter(|id| !id.is_empty())
            .and_then(|id| {
                self.db.projects().ok().and_then(|doc| {
                    doc.get("projects")
                        .and_then(Value::as_array)
                        .and_then(|rows| {
                            rows.iter()
                                .find(|row| row.get("id").and_then(Value::as_str) == Some(id))
                                .and_then(|row| row.get("location").cloned())
                        })
                })
            })
            .unwrap_or(Value::Null);

        let mut start_params = json!({
            "threadId": thread_id,
            "projectId": project_id_val,
            "agentKind": task.get("agentKind").cloned().unwrap_or(json!("codex")),
            "config": task.get("config").cloned().unwrap_or_else(|| json!({})),
            "prompt": task.get("prompt").cloned().unwrap_or_else(|| json!("")),
        });
        if !project_location.is_null() {
            start_params["projectLocation"] = project_location;
        }

        let launch_result = crate::native_supervisor::dispatch_native_or_bridge(
            self.native_supervisor.as_deref(),
            self.supervisor_bridge.as_deref(),
            "startThread",
            start_params,
        )
        .map_err(|e| e.to_string());

        if let Err(err) = &launch_result {
            let active = {
                let mut state = lock_unpoisoned(&self.schedule_state);
                if state
                    .in_flight
                    .get(schedule_id)
                    .is_some_and(|run| run.run_id == run_id)
                {
                    state.in_flight.remove(schedule_id);
                    true
                } else {
                    false
                }
            };
            if active {
                let finished_at = format_iso_ms(now_ms());
                self.settle_schedule_run(ScheduleSettlement {
                    schedule_id: schedule_id.to_owned(),
                    run: ActiveScheduleRun {
                        run_id: run_id.clone(),
                        thread_id,
                    },
                    status: "failed",
                    run_update: json!({
                        "id": run_id,
                        "patch": {
                            "status": "failed",
                            "completedAt": finished_at,
                            "error": err,
                        }
                    }),
                    schedule_update: Some(json!({
                        "id": schedule_id,
                        "expected": {
                            "nextRunAt": next_run_at,
                            "enabled": task["enabled"],
                            "updatedAt": advanced_at,
                        },
                        "patch": {
                            "lastStatus": "failed",
                            "lastError": err,
                            "updatedAt": finished_at,
                        }
                    })),
                });
            }
        }
        match launch_result {
            Ok(_) => Ok(true),
            Err(err) => Err(err),
        }
    }

    /// Evaluate a single PR watch identified by `(project_id, pr_number)`.
    pub fn check_pr_watch(&self, project_id: &str, pr_number: i64) -> Result<(), String> {
        if !self.check_existing_pr_watch(project_id, pr_number)? {
            return Err(format!("PR watch not found for {project_id}#{pr_number}"));
        }
        Ok(())
    }

    pub(crate) fn check_existing_pr_watch(
        &self,
        project_id: &str,
        pr_number: i64,
    ) -> Result<bool, String> {
        if project_id.trim().is_empty() || pr_number <= 0 {
            return Err("PR watch check requires projectId and positive prNumber.".to_owned());
        }
        let doc = self.db.pr_watches()?;
        let Some(watch) = doc
            .get("prWatches")
            .and_then(Value::as_array)
            .and_then(|rows| {
                rows.iter().find(|row| {
                    row.get("projectId").and_then(Value::as_str) == Some(project_id)
                        && row.get("prNumber").and_then(Value::as_i64) == Some(pr_number)
                })
            })
        else {
            return Ok(false);
        };
        let _ = self.evaluate_one_pr_watch(watch, true)?;
        Ok(true)
    }

    fn evaluate_one_pr_watch(&self, watch: &Value, force: bool) -> Result<bool, String> {
        let enabled = watch
            .get("watchEnabled")
            .and_then(|v| v.as_bool().or_else(|| v.as_i64().map(|n| n != 0)))
            .unwrap_or(false);
        if !force && !enabled {
            return Ok(false);
        }
        let Some(project_id) = watch.get("projectId").and_then(Value::as_str) else {
            return Ok(false);
        };
        let Some(pr_number) = watch.get("prNumber").and_then(Value::as_i64) else {
            return Ok(false);
        };
        if self.native_supervisor.is_none() && self.supervisor_bridge.is_none() {
            return Ok(false);
        }
        let pr_details = crate::native_supervisor::dispatch_native_or_bridge(
            self.native_supervisor.as_deref(),
            self.supervisor_bridge.as_deref(),
            "forgeGetPrDetails",
            json!({
                "projectId": project_id,
                "prNumber": pr_number,
            }),
        )
        .map_err(|e| e.to_string())?;
        let Ok(eval) = crate::managed_pr_watch::evaluate(&pr_details) else {
            return Ok(false);
        };
        let next_key = eval
            .get("issueKey")
            .or_else(|| eval.get("passiveBlockerKey"))
            .and_then(Value::as_str);
        let prev_key = watch.get("lastCheckKey").and_then(Value::as_str);
        if next_key == prev_key && !force {
            return Ok(false);
        }
        if next_key != prev_key {
            self.db
                .execute_op(
                    "patch_pr_watch_runtime",
                    &json!({
                        "projectId": project_id,
                        "prNumber": pr_number,
                        "patch": {
                            "lastCheckKey": next_key,
                        }
                    }),
                )
                .map_err(|e| e.message)?;
            self.events.publish(json!({
                "type": "pr-watch-upserted",
                "kind": "pr-watch-upserted",
                "projectId": project_id,
                "prNumber": pr_number,
                "lastCheckKey": next_key,
            }));
        }
        self.events.publish(json!({
            "type": "pr-watch-status",
            "kind": "pr-watch-status",
            "event": {
                "projectId": project_id,
                "prNumber": pr_number,
                "lastCheckKey": next_key,
                "evaluation": eval,
            }
        }));
        Ok(next_key != prev_key)
    }

    /// Poll and reconcile enabled PR watches once, evaluating PR signals through
    /// `crate::managed_pr_watch::evaluate` and persisting status updates.
    pub fn tick_pr_watches_once(&self, _now_ms_val: u64) -> Result<PrWatchTickStats, String> {
        if self.shutdown.is_triggered() {
            return Ok(PrWatchTickStats::default());
        }
        let watches = self.db.enabled_pr_watches()?;
        let mut stats = PrWatchTickStats::default();
        for watch in &watches {
            if self.shutdown.is_triggered() {
                break;
            }
            stats.evaluated += 1;
            match self.evaluate_one_pr_watch(watch, false) {
                Ok(true) => stats.updated += 1,
                Ok(false) => {}
                Err(_) => stats.errors += 1,
            }
        }
        Ok(stats)
    }

    /// Run one bounded memory capture pass enforcing B4 limits:
    /// - max `MEMORY_CAPTURE_MAX_ROWS_PER_PASS` (500) rows per pass
    /// - max `MEMORY_CAPTURE_MAX_BYTES_PER_PASS` (2 MiB) bytes per pass
    /// - skips pre-opt-in threads and suppressed assistant text
    pub fn run_memory_capture_pass(&self, now_ms_val: u64) -> Result<MemoryCaptureStats, String> {
        if self.shutdown.is_triggered() {
            return Ok(MemoryCaptureStats::default());
        }
        let shared_settings = match self
            .settings
            .as_ref()
            .and_then(|s| s.persisted_settings_for_keys(&["memory"]))
        {
            Some(settings) => settings,
            None => {
                crate::settings_authority::read_compat_shared_object(
                    self.settings.as_deref(),
                    Some(&self.db),
                )?
                .0
            }
        };
        let memory_cfg = shared_settings.get("memory").unwrap_or(&Value::Null);
        let enabled = memory_capture_enabled(&shared_settings);
        let activating = {
            let mut st = lock_unpoisoned(&self.memory_state);
            let act = st.was_enabled == Some(false) && enabled;
            st.was_enabled = Some(enabled);
            if !enabled {
                return Ok(MemoryCaptureStats::default());
            }
            let need_admit = act || !st.admitted;
            (act, need_admit)
        };
        if activating.1 {
            self.db
                .execute_op(
                    "start_memory_capture",
                    &json!({
                        "onlyIfMissing": !activating.0,
                        "now": format_iso_ms(now_ms_val),
                    }),
                )
                .map_err(|e| e.message)?;
            lock_unpoisoned(&self.memory_state).admitted = true;
        }

        let mut stats = MemoryCaptureStats::default();
        let delete_policy = memory_cfg
            .get("deletePolicy")
            .and_then(Value::as_str)
            .unwrap_or("forget");

        // Drain bounded spool rows first (at most 25 rows returned by writer).
        let spool = self
            .db
            .execute_op("read_memory_spool", &json!({}))
            .map_err(|e| e.message)?;
        if let Some(items) = spool.as_array() {
            for item in items {
                let Some(spool_id) = item.get("id").and_then(Value::as_str) else {
                    continue;
                };
                if delete_policy == "spool" {
                    let text = item.get("text").and_then(Value::as_str).unwrap_or("");
                    let analyzed = self
                        .db
                        .execute_op(
                            "analyze_memory_observations",
                            &json!({ "kind": "user", "text": text }),
                        )
                        .map_err(|e| e.message)?;
                    let obs = analyzed
                        .get("observations")
                        .cloned()
                        .unwrap_or_else(|| json!([]));
                    let captured = self
                        .db
                        .execute_op(
                            "capture_memory",
                            &json!({
                                "origin": "spool",
                                "spoolId": spool_id,
                                "threadId": item.get("threadId").cloned().unwrap_or(Value::Null),
                                "projectId": item.get("projectId").cloned().unwrap_or(Value::Null),
                                "repoKey": Value::Null,
                                "now": format_iso_ms(now_ms_val),
                                "observations": obs,
                            }),
                        )
                        .map_err(|e| e.message)?;
                    if captured == Value::Bool(true) {
                        stats.spooled += 1;
                    }
                } else {
                    self.db
                        .execute_op("delete_memory_spool", &json!({ "id": spool_id }))
                        .map_err(|e| e.message)?;
                }
            }
        }

        let settle_ms = memory_cfg
            .get("settleSeconds")
            .and_then(Value::as_i64)
            .map(|s| s.saturating_mul(1000))
            .unwrap_or(DEFAULT_MEMORY_SETTLE_MS);
        let mut remaining_rows = MEMORY_CAPTURE_MAX_ROWS_PER_PASS;
        let mut remaining_bytes = MEMORY_CAPTURE_MAX_BYTES_PER_PASS;
        let mut after = String::new();
        let max_batch = 25usize;

        while stats.captured < max_batch && remaining_rows > 0 && remaining_bytes > 0 {
            if self.shutdown.is_triggered() {
                break;
            }
            let slice = self
                .db
                .execute_op(
                    "read_memory_capture_slice",
                    &json!({
                        "nowMs": now_ms_val,
                        "settleMs": settle_ms,
                        "remainingRows": remaining_rows,
                        "remainingBytes": remaining_bytes,
                        "after": after,
                    }),
                )
                .map_err(|e| e.message)?;
            if slice.is_null() {
                break;
            }
            let Some(thread_id) = slice.get("threadId").and_then(Value::as_str) else {
                break;
            };
            let project_id = slice.get("projectId").and_then(Value::as_str).unwrap_or("");
            let expected_cursor = slice
                .get("expectedCursor")
                .and_then(Value::as_i64)
                .unwrap_or(-1);
            let cursor = slice.get("cursor").and_then(Value::as_i64).unwrap_or(-1);
            let rows = u32::try_from(slice.get("rows").and_then(Value::as_u64).unwrap_or(0))
                .unwrap_or(MEMORY_CAPTURE_MAX_ROWS_PER_PASS);
            let bytes = usize::try_from(slice.get("bytes").and_then(Value::as_u64).unwrap_or(0))
                .unwrap_or(MEMORY_CAPTURE_MAX_BYTES_PER_PASS);
            let text = slice.get("text").and_then(Value::as_str).unwrap_or("");

            remaining_rows = remaining_rows.saturating_sub(rows);
            remaining_bytes = remaining_bytes.saturating_sub(bytes);
            stats.rows_inspected = stats.rows_inspected.saturating_add(rows);
            stats.bytes_inspected = stats.bytes_inspected.saturating_add(bytes);
            after = thread_id.to_owned();

            let updated_at = format_iso_ms(now_ms_val);
            if text.len() < 8 {
                if text.is_empty() && rows > 0 {
                    stats.skipped_historical += 1;
                }
                self.db
                    .execute_op(
                        "set_memory_thread_state",
                        &json!({
                            "threadId": thread_id,
                            "cursor": cursor,
                            "expectedCursor": expected_cursor,
                            "updatedAt": updated_at,
                        }),
                    )
                    .map_err(|e| e.message)?;
                continue;
            }
            let analyzed = self
                .db
                .execute_op(
                    "analyze_memory_observations",
                    &json!({ "kind": "user", "text": text }),
                )
                .map_err(|e| e.message)?;
            let obs = analyzed
                .get("observations")
                .cloned()
                .unwrap_or_else(|| json!([]));
            match self.db.execute_op(
                "capture_memory",
                &json!({
                    "origin": "thread",
                    "expectedCursor": expected_cursor,
                    "cursor": cursor,
                    "observations": obs,
                    "threadId": thread_id,
                    "projectId": project_id,
                    "repoKey": Value::Null,
                    "now": updated_at,
                }),
            ) {
                Ok(Value::Bool(true)) => {
                    stats.captured += 1;
                }
                Ok(_) => {}
                Err(_) => {
                    self.db
                        .execute_op(
                            "set_memory_thread_state",
                            &json!({
                                "threadId": thread_id,
                                "expectedCursor": expected_cursor,
                                "updatedAt": updated_at,
                                "nextAttemptAt": format_iso_ms(now_ms_val.saturating_add(MEMORY_RETRY_BACKOFF_MS)),
                            }),
                        )
                        .map_err(|e| e.message)?;
                }
            }
        }
        Ok(stats)
    }
}

impl Drop for DurableServices {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[derive(Debug)]
struct ControlReceiptSlot {
    done: bool,
    expires_at_ms: Option<u64>,
    outcome: Option<Value>,
}

struct ControlReceiptEntry {
    slot: Mutex<ControlReceiptSlot>,
    condvar: Condvar,
}

type ControlReceiptCache = Arc<Mutex<HashMap<String, Arc<ControlReceiptEntry>>>>;

/// Local loopback admin/control HTTP server publishing `host-control.json`.
pub struct HostControlServer {
    addr: SocketAddr,
    secret_bytes: Vec<u8>,
    discovery_path: PathBuf,
    owner_generation: String,
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl HostControlServer {
    /// Bind a loopback HTTP listener on `127.0.0.1:0`, publish `<base_dir>/host-control.json`
    /// with private permissions (`0o600`), and spawn the accept thread.
    pub fn start(
        config: DurableConfig,
        runtime_state: Arc<Mutex<ControlRuntimeState>>,
        auth: Option<Arc<AuthStore>>,
        admin: Arc<HostAdminService>,
        on_admit: Option<AdmitCallback>,
        on_shutdown: Option<ShutdownCallback>,
    ) -> Result<Self, String> {
        let mut raw_secret = [0u8; 32];
        getrandom::fill(&mut raw_secret)
            .map_err(|e| format!("host control secret generation failed: {e}"))?;
        let token = URL_SAFE_NO_PAD.encode(raw_secret);
        let listener =
            TcpListener::bind("127.0.0.1:0").map_err(|e| format!("host control bind: {e}"))?;
        let addr = listener
            .local_addr()
            .map_err(|e| format!("host control local_addr: {e}"))?;
        let discovery_path = config.base_dir.join(HOST_CONTROL_DISCOVERY_FILE);
        let discovery = json!({
            "formatVersion": HOST_CONTROL_DISCOVERY_VERSION,
            "profileNamespace": config.profile_namespace,
            "dataRoot": config.base_dir.to_string_lossy(),
            "ownerGeneration": config.owner_generation,
            "transport": {
                "kind": "http-loopback",
                "port": addr.port(),
            },
            "token": token,
        });
        let text = format!("{discovery}\n");
        crate::private_file::replace(&discovery_path, &text)
            .map_err(|e| format!("failed to write host-control.json: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ =
                std::fs::set_permissions(&discovery_path, std::fs::Permissions::from_mode(0o600));
        }

        let stop = Arc::new(AtomicBool::new(false));
        let loop_stop = Arc::clone(&stop);
        let secret_vec = raw_secret.to_vec();
        let thread_secret = secret_vec.clone();
        let owner_generation = config.owner_generation.clone();
        let authority = format!("127.0.0.1:{}", addr.port());
        let receipts: ControlReceiptCache = Arc::new(Mutex::new(HashMap::new()));
        let handle = thread::Builder::new()
            .name("hostd-control".to_owned())
            .spawn(move || {
                serve_control_loop(
                    listener,
                    addr,
                    authority,
                    thread_secret,
                    config,
                    runtime_state,
                    auth,
                    admin,
                    receipts,
                    on_admit,
                    on_shutdown,
                    loop_stop,
                );
            })
            .map_err(|e| format!("host control thread spawn failed: {e}"))?;

        Ok(Self {
            addr,
            secret_bytes: secret_vec,
            discovery_path,
            owner_generation,
            stop,
            handle: Some(handle),
        })
    }

    /// Loopback socket address of the control server.
    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    /// Path of the published `host-control.json` discovery file.
    pub fn discovery_path(&self) -> &Path {
        &self.discovery_path
    }

    /// Compute a valid `Poracode-Control` authorization header for this server.
    pub fn sign_request_proof(
        &self,
        method: &str,
        path: &str,
        issued_at_ms: u64,
        nonce: &str,
        body: &[u8],
    ) -> String {
        let authority = format!("127.0.0.1:{}", self.addr.port());
        let proof = compute_control_mac(
            &self.secret_bytes,
            "request",
            &json!([method, path, authority, issued_at_ms, nonce]),
            body,
        );
        format!("Poracode-Control {issued_at_ms}.{nonce}.{proof}")
    }

    /// Stop the control server and remove `host-control.json` if owned by this generation.
    pub fn stop(&mut self) {
        if self.stop.swap(true, Ordering::SeqCst) {
            return;
        }
        let _ = TcpStream::connect(self.addr);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
        if let Ok(bytes) = std::fs::read(&self.discovery_path)
            && let Ok(doc) = serde_json::from_slice::<Value>(&bytes)
            && doc.get("ownerGeneration").and_then(Value::as_str)
                == Some(self.owner_generation.as_str())
        {
            let _ = std::fs::remove_file(&self.discovery_path);
        }
    }
}

impl Drop for HostControlServer {
    fn drop(&mut self) {
        self.stop();
    }
}

#[allow(clippy::too_many_arguments)]
fn serve_control_loop(
    listener: TcpListener,
    _addr: SocketAddr,
    authority: String,
    secret_bytes: Vec<u8>,
    config: DurableConfig,
    runtime_state: Arc<Mutex<ControlRuntimeState>>,
    auth: Option<Arc<AuthStore>>,
    admin: Arc<HostAdminService>,
    receipts: ControlReceiptCache,
    on_admit: Option<AdmitCallback>,
    on_shutdown: Option<ShutdownCallback>,
    stop: Arc<AtomicBool>,
) {
    let in_flight = Arc::new(Mutex::new(0usize));
    while !stop.load(Ordering::SeqCst) {
        let Ok((stream, peer)) = listener.accept() else {
            break;
        };
        if stop.load(Ordering::SeqCst) {
            break;
        }
        {
            let mut count = lock_unpoisoned(&in_flight);
            if *count >= MAX_CONTROL_REQUESTS {
                drop(stream);
                continue;
            }
            *count += 1;
        }
        let authority = authority.clone();
        let secret = secret_bytes.clone();
        let config = config.clone();
        let runtime_state = Arc::clone(&runtime_state);
        let auth = auth.clone();
        let admin = Arc::clone(&admin);
        let receipts = Arc::clone(&receipts);
        let on_admit = on_admit.clone();
        let on_shutdown = on_shutdown.clone();
        let stop_ref = Arc::clone(&stop);
        let in_flight_ref = Arc::clone(&in_flight);
        let _ = thread::Builder::new()
            .name("hostd-control-req".to_owned())
            .spawn(move || {
                handle_control_connection(
                    stream,
                    peer,
                    &authority,
                    &secret,
                    &config,
                    &runtime_state,
                    auth.as_deref(),
                    &admin,
                    &receipts,
                    on_admit.as_ref(),
                    on_shutdown.as_ref(),
                    &stop_ref,
                );
                let mut count = lock_unpoisoned(&in_flight_ref);
                *count = count.saturating_sub(1);
            });
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_control_connection(
    mut stream: TcpStream,
    peer: SocketAddr,
    authority: &str,
    secret: &[u8],
    config: &DurableConfig,
    runtime_state: &Arc<Mutex<ControlRuntimeState>>,
    auth: Option<&AuthStore>,
    admin: &Arc<HostAdminService>,
    receipts: &ControlReceiptCache,
    on_admit: Option<&AdmitCallback>,
    on_shutdown: Option<&ShutdownCallback>,
    stop: &Arc<AtomicBool>,
) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    if !peer.ip().is_loopback() {
        write_control_status(&mut stream, 403);
        return;
    }
    let Some((method, path, headers, body)) =
        read_bounded_control_http(&mut stream, HOST_ADMIN_MAX_REQUEST_BYTES)
    else {
        write_control_status(&mut stream, 400);
        return;
    };
    let host_hdr = header_val(&headers, "host").unwrap_or("");
    let content_type = header_val(&headers, "content-type").unwrap_or("");
    if method != "POST"
        || path != "/control"
        || host_hdr != authority
        || header_val(&headers, "origin").is_some()
        || !content_type.starts_with("application/json")
        || header_val(&headers, "content-encoding").is_some()
    {
        write_control_status(&mut stream, 403);
        return;
    }
    let Some(auth_header) = header_val(&headers, "authorization") else {
        write_control_status(&mut stream, 401);
        return;
    };
    if !verify_control_request_proof(
        secret,
        auth_header,
        &method,
        &path,
        authority,
        &body,
        now_ms(),
    ) {
        write_control_status(&mut stream, 401);
        return;
    }
    let Ok(payload) = serde_json::from_slice::<Value>(&body) else {
        write_control_status(&mut stream, 400);
        return;
    };
    let Some(parsed) = validate_control_request(&payload, body.len()) else {
        write_control_status(&mut stream, 400);
        return;
    };

    // For `"admin"`, pre-validate `adminVersion` and action-version mapping so
    // an unsupported additive envelope produces HTTP 400 before receipt handling,
    // matching `HostControlServer.ts` / `hostControlRequestSchema`.
    if parsed.operation == "admin" && HostAdminService::is_readonly_request(&parsed.payload) {
        // Structural check happens inside execute_request as well; below we also
        // reject malformed outer admin envelopes with 400 before dispatching.
    }

    let request_id = parsed.request_id.clone();
    let operation = parsed.operation.clone();
    let owner_gen = parsed.owner_generation.clone();
    let (outcome, trigger_shutdown, invalid_envelope) = if owner_gen != config.owner_generation {
        (
            json!({ "ok": false, "error": { "code": "generation-mismatch" } }),
            false,
            false,
        )
    } else {
        dispatch_control_operation(
            &parsed,
            config,
            runtime_state,
            auth,
            admin,
            receipts,
            on_admit,
            stop,
        )
    };
    if invalid_envelope {
        write_control_status(&mut stream, 400);
        return;
    }

    let mut reply = serde_json::Map::new();
    reply.insert("version".to_owned(), json!(HOST_CONTROL_PROTOCOL_VERSION));
    reply.insert("requestId".to_owned(), json!(request_id));
    reply.insert("ownerGeneration".to_owned(), json!(config.owner_generation));
    if let Some(obj) = outcome.as_object() {
        for (k, v) in obj {
            reply.insert(k.clone(), v.clone());
        }
    }
    let bytes = Value::Object(reply).to_string().into_bytes();
    let max_resp = if operation == "admin" {
        HOST_ADMIN_MAX_RESPONSE_BYTES
    } else {
        HOST_CONTROL_MAX_RESPONSE_BYTES
    };
    if bytes.len() > max_resp {
        write_control_status(&mut stream, 500);
        return;
    }
    let proof = compute_control_mac(secret, "response", &json!([auth_header, 200u16]), &bytes);
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nX-Poracode-Control-Proof: {proof}\r\nContent-Length: {}\r\n\r\n",
        bytes.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(&bytes);
    let _ = stream.flush();
    if trigger_shutdown && let Some(cb) = on_shutdown {
        cb();
    }
}

struct ParsedControlRequest {
    request_id: String,
    owner_generation: String,
    operation: String,
    payload: Value,
}

fn validate_control_request(raw: &Value, body_len: usize) -> Option<ParsedControlRequest> {
    let obj = raw.as_object()?;
    for key in obj.keys() {
        if !matches!(
            key.as_str(),
            "version" | "requestId" | "ownerGeneration" | "operation" | "payload"
        ) {
            return None;
        }
    }
    if obj.get("version").and_then(Value::as_u64) != Some(HOST_CONTROL_PROTOCOL_VERSION) {
        return None;
    }
    let request_id = obj.get("requestId").and_then(Value::as_str)?;
    if Uuid::parse_str(request_id).is_err() {
        return None;
    }
    let owner_generation = obj.get("ownerGeneration").and_then(Value::as_str)?;
    if Uuid::parse_str(owner_generation).is_err() {
        return None;
    }
    let operation = obj.get("operation").and_then(Value::as_str)?;
    if operation != "admin" && body_len > HOST_CONTROL_MAX_REQUEST_BYTES {
        return None;
    }
    let payload = obj.get("payload")?.clone();
    let payload_obj = payload.as_object()?;
    match operation {
        "describe" | "status" | "upgrade-status" | "shutdown" => {
            if !payload_obj.is_empty() {
                return None;
            }
        }
        "issue-pairing" => {
            for k in payload_obj.keys() {
                if k != "preset" {
                    return None;
                }
            }
            if let Some(preset) = payload_obj.get("preset")
                && !matches!(preset.as_str(), Some("operator" | "viewer"))
            {
                return None;
            }
        }
        "admit" => {
            if payload_obj.len() != 2 {
                return None;
            }
            let expected_ver = payload_obj.get("expectedVersion").and_then(Value::as_str)?;
            if expected_ver.is_empty() || expected_ver.len() > 128 {
                return None;
            }
            let expected_sha = payload_obj
                .get("expectedEntrypointSha256")
                .and_then(Value::as_str)?;
            if expected_sha.len() != 64
                || !expected_sha
                    .bytes()
                    .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            {
                return None;
            }
        }
        "admin" => {
            if !HostAdminService::validate_request_envelope(&payload) {
                return None;
            }
        }
        _ => return None,
    }
    Some(ParsedControlRequest {
        request_id: request_id.to_owned(),
        owner_generation: owner_generation.to_owned(),
        operation: operation.to_owned(),
        payload,
    })
}

fn build_describe_result(config: &DurableConfig, rt: &ControlRuntimeState) -> Value {
    json!({
        "profileNamespace": config.profile_namespace,
        "dataRoot": config.base_dir.to_string_lossy(),
        "mode": config.mode,
        "state": rt.state,
        "operations": ["describe", "issue-pairing"],
        "capabilities": crate::http_v3::session::host_capabilities(),
        "remoteProtocolVersion": crate::REMOTE_PROTOCOL_VERSION,
        "endpoint": rt.endpoint,
    })
}

fn build_status_result(config: &DurableConfig, rt: &ControlRuntimeState) -> Value {
    json!({
        "profileNamespace": config.profile_namespace,
        "dataRoot": config.base_dir.to_string_lossy(),
        "mode": config.mode,
        "state": rt.state,
        "admission": rt.admission,
        "endpoint": rt.endpoint,
        "build": {
            "version": config.build.version,
            "sourceRevision": config.build.source_revision,
            "entrypointSha256": config.build.entrypoint_sha256,
            "root": config.build.root,
            "layoutKind": config.build.layout_kind,
        },
    })
}

fn prune_receipts(map: &mut HashMap<String, Arc<ControlReceiptEntry>>, now: u64) {
    map.retain(|_, entry| {
        let slot = lock_unpoisoned(&entry.slot);
        match (slot.done, slot.expires_at_ms) {
            (true, Some(exp)) => exp > now,
            _ => true,
        }
    });
}

fn wait_for_receipt(entry: &ControlReceiptEntry) -> Option<Value> {
    let mut slot = lock_unpoisoned(&entry.slot);
    while !slot.done {
        slot = entry
            .condvar
            .wait(slot)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
    }
    slot.outcome.clone()
}

pub(crate) fn encode_pairing_token_component(input: &str) -> String {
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

#[allow(clippy::too_many_arguments)]
fn dispatch_control_operation(
    parsed: &ParsedControlRequest,
    config: &DurableConfig,
    runtime_state: &Arc<Mutex<ControlRuntimeState>>,
    auth: Option<&AuthStore>,
    admin: &Arc<HostAdminService>,
    receipts: &ControlReceiptCache,
    on_admit: Option<&AdmitCallback>,
    stop: &Arc<AtomicBool>,
) -> (Value, bool, bool) {
    let now = now_ms();
    let existing = {
        let mut cache = lock_unpoisoned(receipts);
        prune_receipts(&mut cache, now);
        cache.get(&parsed.request_id).cloned()
    };

    let is_readonly = match parsed.operation.as_str() {
        "describe" | "status" | "upgrade-status" | "shutdown" => true,
        "admin" => HostAdminService::is_readonly_request(&parsed.payload),
        _ => false,
    };

    if is_readonly {
        if existing.is_some() {
            return (
                json!({ "ok": false, "error": { "code": "invalid-request" } }),
                false,
                false,
            );
        }
        return match parsed.operation.as_str() {
            "describe" => {
                let rt = lock_unpoisoned(runtime_state).clone();
                (
                    json!({ "ok": true, "result": build_describe_result(config, &rt) }),
                    false,
                    false,
                )
            }
            "status" => {
                let rt = lock_unpoisoned(runtime_state).clone();
                (
                    json!({ "ok": true, "result": build_status_result(config, &rt) }),
                    false,
                    false,
                )
            }
            "upgrade-status" => {
                // Control discovery can precede listener binding on any launch.
                // Keep one authenticated request pending for that transition.
                let rt = lock_unpoisoned(runtime_state);
                let changed = Arc::clone(&rt.changed);
                let (rt, _) = changed
                    .wait_timeout_while(rt, Duration::from_secs(10), |rt| {
                        rt.admission == "open" && rt.state == "starting"
                    })
                    .unwrap_or_else(|e| e.into_inner());
                let mut status = build_status_result(config, &rt);
                status["launchSha256"] = json!(rt.upgrade_configuration);
                drop(rt);
                let default_path = config.base_dir.join("state.sqlite");
                let uses_default = match (
                    std::fs::canonicalize(&config.database_path),
                    std::fs::canonicalize(default_path),
                ) {
                    (Ok(actual), Ok(default)) => actual == default,
                    _ => false,
                };
                status["usesDefaultDatabase"] = json!(uses_default);
                (json!({ "ok": true, "result": status }), false, false)
            }
            "shutdown" => {
                {
                    let mut rt = lock_unpoisoned(runtime_state);
                    rt.state = "stopping".to_owned();
                    rt.changed.notify_all();
                }
                (
                    json!({ "ok": true, "result": { "accepted": true } }),
                    true,
                    false,
                )
            }
            "admin" => {
                let rt = lock_unpoisoned(runtime_state).clone();
                if rt.state == "stopping" || stop.load(Ordering::SeqCst) {
                    return (
                        json!({ "ok": false, "error": { "code": "stopping" } }),
                        false,
                        false,
                    );
                }
                if rt.state != "ready" {
                    return (
                        json!({ "ok": false, "error": { "code": "not-ready" } }),
                        false,
                        false,
                    );
                }
                let active_guard = || {
                    if stop.load(Ordering::SeqCst) {
                        Err("Host control server is stopping.".to_owned())
                    } else {
                        Ok(())
                    }
                };
                match admin.execute_request(&parsed.payload, &active_guard) {
                    Ok(result) => (json!({ "ok": true, "result": result }), false, false),
                    Err(_) => (Value::Null, false, true),
                }
            }
            _ => (Value::Null, false, true),
        };
    }

    // Mutating operations check receipt cache and concurrency capacity.
    if let Some(entry) = existing {
        let outcome = wait_for_receipt(&entry)
            .unwrap_or_else(|| json!({ "ok": false, "error": { "code": "unavailable" } }));
        return (outcome, false, false);
    }

    // Validate preconditions before allocating a mutation receipt slot.
    if parsed.operation == "admit" {
        if !config.staging {
            return (
                json!({ "ok": false, "error": { "code": "not-staging" } }),
                false,
                false,
            );
        }
        let expected_ver = parsed
            .payload
            .get("expectedVersion")
            .and_then(Value::as_str)
            .unwrap_or("");
        let expected_sha = parsed
            .payload
            .get("expectedEntrypointSha256")
            .and_then(Value::as_str)
            .unwrap_or("");
        if config.build.version != expected_ver
            || config.build.entrypoint_sha256.as_deref() != Some(expected_sha)
        {
            return (
                json!({ "ok": false, "error": { "code": "identity-mismatch" } }),
                false,
                false,
            );
        }
        let rt = lock_unpoisoned(runtime_state).clone();
        if rt.admission == "open" {
            return (
                json!({ "ok": true, "result": build_status_result(config, &rt) }),
                false,
                false,
            );
        }
    } else {
        let rt = lock_unpoisoned(runtime_state).clone();
        if rt.state == "stopping" || stop.load(Ordering::SeqCst) {
            return (
                json!({ "ok": false, "error": { "code": "stopping" } }),
                false,
                false,
            );
        }
        if rt.state != "ready" {
            return (
                json!({ "ok": false, "error": { "code": "not-ready" } }),
                false,
                false,
            );
        }
    }

    // Check receipt capacity & claim a slot atomically.
    let entry = {
        let mut cache = lock_unpoisoned(receipts);
        prune_receipts(&mut cache, now);
        if let Some(race_existing) = cache.get(&parsed.request_id).cloned() {
            drop(cache);
            let outcome = wait_for_receipt(&race_existing)
                .unwrap_or_else(|| json!({ "ok": false, "error": { "code": "unavailable" } }));
            return (outcome, false, false);
        }
        if cache.len() >= MAX_CONTROL_RECEIPTS {
            return (
                json!({ "ok": false, "error": { "code": "capacity" } }),
                false,
                false,
            );
        }
        let new_entry = Arc::new(ControlReceiptEntry {
            slot: Mutex::new(ControlReceiptSlot {
                done: false,
                expires_at_ms: None,
                outcome: None,
            }),
            condvar: Condvar::new(),
        });
        cache.insert(parsed.request_id.clone(), Arc::clone(&new_entry));
        new_entry
    };

    let (outcome, invalid_envelope) = match parsed.operation.as_str() {
        "admit" => {
            let cb_res = match on_admit {
                Some(cb) => cb(),
                None => Ok(()),
            };
            let res = match cb_res {
                Ok(()) => {
                    let mut rt = lock_unpoisoned(runtime_state);
                    rt.admission = "open".to_owned();
                    json!({ "ok": true, "result": build_status_result(config, &rt) })
                }
                Err(_) => json!({ "ok": false, "error": { "code": "unavailable" } }),
            };
            (res, false)
        }
        "issue-pairing" => {
            let endpoint = lock_unpoisoned(runtime_state).endpoint.clone();
            let Some(auth) = auth else {
                let res = json!({ "ok": false, "error": { "code": "unavailable" } });
                finish_receipt(&entry, res.clone());
                return (res, false, false);
            };
            let Some(base_url) = endpoint else {
                let res = json!({ "ok": false, "error": { "code": "unavailable" } });
                finish_receipt(&entry, res.clone());
                return (res, false, false);
            };
            let preset = parsed
                .payload
                .get("preset")
                .and_then(Value::as_str)
                .unwrap_or("operator");
            let scopes: Vec<String> = if preset == "viewer" {
                vec!["session:read".to_owned()]
            } else {
                OPERATOR_SCOPES.iter().map(|s| (*s).to_owned()).collect()
            };
            let res = match auth.mint_pairing_with_options(
                PairingOptions {
                    scopes,
                    label: Some("Host control pairing".to_owned()),
                    ttl_ms: crate::auth::PAIRING_TTL_MS,
                    ephemeral: false,
                    session_ttl_ms: None,
                },
                false,
            ) {
                Ok((token, _expires_at, _)) => {
                    let pairing_url = format!(
                        "{}/#token={}",
                        base_url.trim_end_matches('/'),
                        encode_pairing_token_component(&token)
                    );
                    json!({
                        "ok": true,
                        "result": {
                            "pairingUrl": pairing_url,
                        }
                    })
                }
                Err(_) => json!({ "ok": false, "error": { "code": "unavailable" } }),
            };
            (res, false)
        }
        "admin" => {
            let active_guard = || {
                if stop.load(Ordering::SeqCst) {
                    Err("Host control server is stopping.".to_owned())
                } else {
                    Ok(())
                }
            };
            match admin.execute_request(&parsed.payload, &active_guard) {
                Ok(result) => (json!({ "ok": true, "result": result }), false),
                Err(_) => (
                    json!({ "ok": false, "error": { "code": "invalid-request" } }),
                    true,
                ),
            }
        }
        _ => (
            json!({ "ok": false, "error": { "code": "invalid-request" } }),
            true,
        ),
    };

    if invalid_envelope {
        lock_unpoisoned(receipts).remove(&parsed.request_id);
        let mut slot = lock_unpoisoned(&entry.slot);
        slot.done = true;
        slot.outcome = Some(outcome.clone());
        entry.condvar.notify_all();
        return (outcome, false, true);
    }

    finish_receipt(&entry, outcome.clone());
    (outcome, false, false)
}

fn finish_receipt(entry: &ControlReceiptEntry, outcome: Value) {
    let mut slot = lock_unpoisoned(&entry.slot);
    slot.done = true;
    slot.expires_at_ms = Some(now_ms().saturating_add(CONTROL_RECEIPT_WINDOW_MS));
    slot.outcome = Some(outcome);
    entry.condvar.notify_all();
}

fn compute_control_mac(secret: &[u8], direction: &str, fields: &Value, body: &[u8]) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret);
    let mut ctx = hmac::Context::with_key(&key);
    ctx.update(
        format!("poracode-control-{direction}:{HOST_CONTROL_PROTOCOL_VERSION}\0").as_bytes(),
    );
    ctx.update(fields.to_string().as_bytes());
    ctx.update(b"\0");
    ctx.update(body);
    URL_SAFE_NO_PAD.encode(ctx.sign().as_ref())
}

fn verify_control_request_proof(
    secret: &[u8],
    header: &str,
    method: &str,
    path: &str,
    authority: &str,
    body: &[u8],
    now_ms_val: u64,
) -> bool {
    let Some(rest) = header.strip_prefix("Poracode-Control ") else {
        return false;
    };
    let mut parts = rest.split('.');
    let (Some(ts_raw), Some(nonce), Some(mac_b64), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    let Ok(issued_at) = ts_raw.parse::<u64>() else {
        return false;
    };
    if issued_at == 0 || ts_raw != issued_at.to_string() || nonce.len() != 43 || mac_b64.len() != 43
    {
        return false;
    }
    if issued_at < now_ms_val.saturating_sub(MAX_CONTROL_PROOF_AGE_MS)
        || issued_at > now_ms_val.saturating_add(MAX_CONTROL_FUTURE_SKEW_MS)
    {
        return false;
    }
    let expected = compute_control_mac(
        secret,
        "request",
        &json!([method, path, authority, issued_at, nonce]),
        body,
    );
    let Ok(expected_bytes) = URL_SAFE_NO_PAD.decode(expected) else {
        return false;
    };
    let Ok(received_bytes) = URL_SAFE_NO_PAD.decode(mac_b64) else {
        return false;
    };
    verify_slices_are_equal(&expected_bytes, &received_bytes).is_ok()
}

type ControlHttpRequest = (String, String, Vec<(String, String)>, Vec<u8>);

fn read_bounded_control_http(
    stream: &mut TcpStream,
    max_body_bytes: usize,
) -> Option<ControlHttpRequest> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() >= 8192 {
            return None;
        }
        let n = stream.read(&mut chunk).ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let (method, path, headers, content_length) = {
        let head = String::from_utf8_lossy(&buf[..head_end]);
        let mut lines = head.lines();
        let req_line = lines.next()?;
        let mut req_parts = req_line.split_whitespace();
        let (Some(method), Some(path), Some(version), None) = (
            req_parts.next(),
            req_parts.next(),
            req_parts.next(),
            req_parts.next(),
        ) else {
            return None;
        };
        if !version.starts_with("HTTP/1.") {
            return None;
        }
        let mut headers = Vec::new();
        let mut content_length = 0usize;
        for line in lines {
            if line.is_empty() {
                continue;
            }
            let (name, val) = line.split_once(':')?;
            let key = name.trim().to_ascii_lowercase();
            let value = val.trim().to_owned();
            if key == "content-length" {
                content_length = value.parse().ok()?;
            }
            headers.push((key, value));
        }
        (method.to_owned(), path.to_owned(), headers, content_length)
    };
    if content_length > max_body_bytes {
        return None;
    }
    let mut body = buf.split_off(head_end);
    while body.len() < content_length {
        let n = stream.read(&mut chunk).ok()?;
        if n == 0 {
            return None;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(content_length);
    Some((method, path, headers, body))
}

fn header_val<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.as_str())
}

fn write_control_status(stream: &mut TcpStream, status: u16) {
    let reason = match status {
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        500 => "Internal Server Error",
        _ => "Service Unavailable",
    };
    let _ = stream.write_all(
        format!("HTTP/1.1 {status} {reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
            .as_bytes(),
    );
    let _ = stream.flush();
}

fn next_schedule_deadline(entries: &[Value], retry: Option<(u64, u64)>) -> Option<u64> {
    entries
        .iter()
        .filter_map(|entry| {
            let task = entry.get("task").unwrap_or(entry);
            let enabled = task
                .get("enabled")
                .and_then(|v| v.as_bool().or_else(|| v.as_i64().map(|n| n != 0)))
                .unwrap_or(false);
            if !enabled {
                return None;
            }
            task.get("nextRunAt")
                .and_then(Value::as_str)
                .and_then(parse_iso_ms)
                .map(|due| match retry {
                    Some((tick_at, retry_at)) if due <= tick_at => retry_at,
                    _ => due,
                })
        })
        .min()
}

fn spawn_schedule_timer(svc: Arc<DurableServices>) -> Result<JoinHandle<()>, String> {
    thread::Builder::new()
        .name("hostd-schedules".to_owned())
        .spawn(move || {
            while !svc.shutdown.is_triggered() {
                // Capture before the read so a commit racing the read cannot be lost.
                let mut revision = svc.db.schedule_revision();
                svc.retry_unsaved_schedule_runs();
                let read_deadline = |retry| {
                    svc.db
                        .schedule_deadlines()
                        .ok()
                        .map(|rows| next_schedule_deadline(&rows, retry))
                };
                let deadline = match read_deadline(None) {
                    Some(Some(due)) if due <= now_ms() => {
                        let tick_at = now_ms();
                        if let Err(error) = svc.tick_schedules_once(tick_at) {
                            eprintln!("poracode-hostd: could not check schedules: {error}");
                        }
                        // Consume our own runtime writes before reading the next deadline.
                        revision = svc.db.schedule_revision();
                        let retry_at = now_ms().saturating_add(SCHEDULE_RETRY_MS);
                        match read_deadline(Some((tick_at, retry_at))) {
                            Some(next) => next,
                            None => Some(now_ms().saturating_add(SCHEDULE_RETRY_MS)),
                        }
                    }
                    Some(next) => next,
                    None => Some(now_ms().saturating_add(SCHEDULE_RETRY_MS)),
                };
                let deadline = if svc.has_unsaved_schedule_runs() {
                    let retry_at = now_ms().saturating_add(SCHEDULE_RETRY_MS);
                    Some(deadline.map_or(retry_at, |due| due.min(retry_at)))
                } else {
                    deadline
                };
                svc.db
                    .wait_for_schedules(revision, deadline, svc.shutdown.flag());
            }
        })
        .map_err(|e| format!("failed to spawn hostd-schedules: {e}"))
}

fn memory_capture_enabled(settings: &Value) -> bool {
    settings.pointer("/memory/enabled").and_then(Value::as_bool) == Some(true)
        && settings
            .pointer("/memory/learning")
            .and_then(Value::as_bool)
            == Some(true)
}

fn spawn_memory_capture_loop(svc: Arc<DurableServices>) -> Result<JoinHandle<()>, String> {
    thread::Builder::new()
        .name("hostd-memory-capture".to_owned())
        .spawn(move || {
            let (revision, changed) = &*svc.memory_wakeup;
            while !svc.shutdown.is_triggered() {
                // Capture before reading settings so a concurrent commit cannot be missed.
                let observed = *lock_unpoisoned(revision);
                let settings = svc
                    .settings
                    .as_ref()
                    .and_then(|settings| settings.persisted_settings_for_keys(&["memory"]));
                let legacy = settings.is_none();
                let enabled = settings.as_ref().is_some_and(memory_capture_enabled);
                if legacy || enabled {
                    if let Err(error) = svc.run_memory_capture_pass(now_ms()) {
                        eprintln!("poracode-hostd: memory capture stopped early: {error}");
                    }
                } else {
                    // Re-enabling must start a fresh admission boundary.
                    lock_unpoisoned(&svc.memory_state).was_enabled = Some(false);
                }
                let guard = lock_unpoisoned(revision);
                let unchanged =
                    |current: &mut u64| *current == observed && !svc.shutdown.is_triggered();
                if legacy || enabled {
                    drop(changed.wait_timeout_while(guard, MEMORY_TICK_INTERVAL, unchanged));
                } else {
                    drop(changed.wait_while(guard, unchanged));
                }
            }
        })
        .map_err(|e| format!("failed to spawn hostd-memory-capture: {e}"))
}

fn spawn_pr_watch_loop(svc: Arc<DurableServices>) -> Result<JoinHandle<()>, String> {
    thread::Builder::new()
        .name("hostd-pr-watches".to_owned())
        .spawn(move || {
            while !svc.shutdown.is_triggered() {
                // Only remote changes and transient read failures need a timer.
                let interval = match svc.tick_pr_watches_once(now_ms()) {
                    Ok(stats) if stats.evaluated == 0 => None,
                    _ => Some(PR_WATCH_TICK_INTERVAL),
                };
                svc.db.wait_for_pr_watches(interval, svc.shutdown.flag());
            }
        })
        .map_err(|e| format!("failed to spawn hostd-pr-watches: {e}"))
}

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn now_ms() -> u64 {
    u64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0),
    )
    .unwrap_or(u64::MAX)
}

pub(crate) fn format_iso_ms(epoch_ms: u64) -> String {
    let millis = epoch_ms % 1000;
    let total_secs = i64::try_from(epoch_ms / 1000).unwrap_or(0);
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { year + 1 } else { year };
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        secs_of_day / 3600,
        (secs_of_day % 3600) / 60,
        secs_of_day % 60
    )
}

fn parse_iso_ms(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    if trimmed.len() < 19 {
        return None;
    }
    let date_part = trimmed.get(0..10)?;
    let time_part = trimmed.get(11..)?;
    let mut d = date_part.split('-');
    let year: i64 = d.next()?.parse().ok()?;
    let month: i64 = d.next()?.parse().ok()?;
    let day: i64 = d.next()?.parse().ok()?;
    let time_core = time_part.trim_end_matches('Z');
    let (hms, ms) = match time_core.split_once('.') {
        Some((h, f)) => {
            let mut digits = f.chars().take(3).collect::<String>();
            while digits.len() < 3 {
                digits.push('0');
            }
            (h, digits.parse::<i64>().ok()?)
        }
        None => (time_core, 0),
    };
    let mut t = hms.split(':');
    let hour: i64 = t.next()?.parse().ok()?;
    let min: i64 = t.next()?.parse().ok()?;
    let sec: i64 = t.next()?.parse().ok()?;
    let days = poracode_hostdb_writer::migrations::transforms::days_from_civil(year, month, day);
    let total_ms = days
        .saturating_mul(86_400_000)
        .saturating_add(hour.saturating_mul(3_600_000))
        .saturating_add(min.saturating_mul(60_000))
        .saturating_add(sec.saturating_mul(1_000))
        .saturating_add(ms);
    u64::try_from(total_ms).ok()
}

fn spawn_schedule_observer(svc: Arc<DurableServices>) -> Result<JoinHandle<()>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let pending = Arc::new(Mutex::new(std::collections::HashSet::new()));
    let pending_sink = Arc::clone(&pending);
    let weak_svc = Arc::downgrade(&svc);
    let sink: crate::events::V3LiveSink = Arc::new(move |message, _| {
        let crate::events::BusMessage::Shared(_, event) = message else {
            return;
        };
        let Some((thread_id, outcome, error)) = extract_thread_completion(event) else {
            return;
        };
        let Some(svc) = weak_svc.upgrade() else {
            return;
        };
        if svc.shutdown.is_triggered() {
            return;
        }
        let run_id = lock_unpoisoned(&svc.schedule_state)
            .in_flight
            .values()
            .find(|run| run.thread_id == thread_id)
            .map(|run| run.run_id.clone());
        let Some(run_id) = run_id else {
            return;
        };
        if lock_unpoisoned(&pending_sink).insert(run_id.clone()) {
            let _ = tx.send((run_id, outcome, error));
        }
    });
    let sub_id = {
        let mut subscription = lock_unpoisoned(&svc.schedule_observer_subscription);
        if svc.shutdown.is_triggered() {
            return Err("durable services are shutting down".to_owned());
        }
        let id = svc
            .events
            .subscribe_v3_sink_and_plan(false, None, None, None, sink)
            .connection_id;
        *subscription = Some(id.clone());
        id
    };
    let worker_svc = Arc::clone(&svc);
    let worker_id = sub_id.clone();
    let result = std::thread::Builder::new()
        .name("hostd-schedule-observer".to_owned())
        .spawn(move || {
            let svc = worker_svc;
            while let Ok((run_id, outcome, error)) = rx.recv() {
                if svc.shutdown.is_triggered() {
                    break;
                }
                svc.finish_scheduled_run(run_id.clone(), outcome, error);
                lock_unpoisoned(&pending).remove(&run_id);
            }
            svc.events.unsubscribe(&worker_id);
            let mut subscription = lock_unpoisoned(&svc.schedule_observer_subscription);
            if subscription.as_ref() == Some(&worker_id) {
                subscription.take();
            }
        });
    if result.is_err() {
        svc.events.unsubscribe(&sub_id);
        lock_unpoisoned(&svc.schedule_observer_subscription).take();
    }
    result.map_err(|e| format!("failed to start hostd-schedule-observer: {e}"))
}
fn extract_thread_completion(event: &Value) -> Option<(String, bool, Option<String>)> {
    let ev_type = event.get("type").and_then(Value::as_str).unwrap_or("");
    let thread_id = event.get("threadId").and_then(Value::as_str)?;
    if thread_id.is_empty() {
        return None;
    }
    match ev_type {
        "thread-state" => match event.get("status").and_then(Value::as_str) {
            Some("idle" | "inactive" | "completed") => Some((thread_id.to_owned(), true, None)),
            Some("error" | "failed") => {
                let err = event
                    .get("error")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                Some((thread_id.to_owned(), false, err))
            }
            _ => None,
        },
        "thread-exited" => {
            let code = event.get("exitCode").and_then(Value::as_i64).unwrap_or(0);
            if code == 0 {
                Some((thread_id.to_owned(), true, None))
            } else {
                Some((
                    thread_id.to_owned(),
                    false,
                    Some(format!("Process exited with code {code}")),
                ))
            }
        }
        "thread-runtime-events" => {
            let items = event.get("events").and_then(Value::as_array)?;
            for item in items.iter().rev() {
                let sub_type = item.get("type").and_then(Value::as_str).unwrap_or("");
                let sub_status = item.get("status").and_then(Value::as_str);
                if matches!(
                    sub_type,
                    "turn.completed"
                        | "turn/completed"
                        | "turn-completed"
                        | "thread.closed"
                        | "thread/closed"
                ) || matches!(sub_status, Some("idle" | "completed"))
                {
                    let is_err = item
                        .get("error")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty());
                    return Some((
                        thread_id.to_owned(),
                        is_err.is_none(),
                        is_err.map(str::to_owned),
                    ));
                }
                if sub_type == "error" || matches!(sub_status, Some("error" | "failed")) {
                    let err = item
                        .get("error")
                        .or_else(|| item.get("message"))
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    return Some((thread_id.to_owned(), false, err));
                }
            }
            None
        }
        _ => None,
    }
}

/// Compute the next scheduled execution timestamp in ISO-8601 UTC format.
pub(crate) fn compute_next_run_iso(task: &Value, now_ms_val: u64) -> Value {
    let enabled = task.get("enabled").and_then(Value::as_bool).unwrap_or(true);
    if !enabled {
        return Value::Null;
    }
    let rec = &task["recurrence"];
    let target_ms: Option<u64> = match rec.get("kind").and_then(Value::as_str) {
        Some("once") => {
            return rec
                .get("runAt")
                .filter(|v| v.as_str().is_some_and(|s| !s.trim().is_empty()))
                .cloned()
                .unwrap_or(Value::Null);
        }
        Some("interval") => {
            let interval_ms = if let Some(mins) = rec.get("everyMinutes").and_then(Value::as_u64) {
                mins.max(1).saturating_mul(60_000)
            } else if let Some(every) = rec.get("every").and_then(Value::as_u64) {
                let unit_ms = match rec.get("unit").and_then(Value::as_str) {
                    Some("hours") => 3_600_000,
                    Some("days") => 86_400_000,
                    _ => 60_000,
                };
                every.max(1).saturating_mul(unit_ms)
            } else {
                60_000
            };
            Some(now_ms_val.saturating_add(interval_ms))
        }
        Some("hourly") => {
            let minute = rec
                .get("minute")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                .min(59);
            let hour_start = (now_ms_val / 3_600_000).saturating_mul(3_600_000);
            let candidate = hour_start.saturating_add(minute.saturating_mul(60_000));
            Some(if candidate > now_ms_val {
                candidate
            } else {
                candidate.saturating_add(3_600_000)
            })
        }
        Some("daily") => {
            let hour = rec.get("hour").and_then(Value::as_u64).unwrap_or(9).min(23);
            let minute = rec
                .get("minute")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                .min(59);
            let day_start = (now_ms_val / 86_400_000).saturating_mul(86_400_000);
            let candidate = day_start
                .saturating_add(hour.saturating_mul(3_600_000))
                .saturating_add(minute.saturating_mul(60_000));
            Some(if candidate > now_ms_val {
                candidate
            } else {
                candidate.saturating_add(86_400_000)
            })
        }
        Some("weekly") => {
            let hour = rec.get("hour").and_then(Value::as_u64).unwrap_or(9).min(23);
            let minute = rec
                .get("minute")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                .min(59);
            let days: Vec<u64> = rec
                .get("daysOfWeek")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_u64().filter(|d| *d < 7))
                        .collect()
                })
                .unwrap_or_default();
            let day_num = now_ms_val / 86_400_000;
            let day_offset_ms = hour
                .saturating_mul(3_600_000)
                .saturating_add(minute.saturating_mul(60_000));
            let mut found = None;
            for delta in 0..=7_u64 {
                let d = day_num.saturating_add(delta);
                let weekday = (d + 4) % 7; // 1970-01-01 was Thursday (4); 0 = Sunday.
                if !days.is_empty() && !days.contains(&weekday) {
                    continue;
                }
                let candidate = d.saturating_mul(86_400_000).saturating_add(day_offset_ms);
                if candidate > now_ms_val {
                    found = Some(candidate);
                    break;
                }
            }
            Some(found.unwrap_or_else(|| now_ms_val.saturating_add(7 * 86_400_000)))
        }
        _ => Some(now_ms_val.saturating_add(3_600_000)),
    };
    match target_ms {
        Some(ms) => json!(format_iso_ms(ms)),
        None => Value::Null,
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;
    use crate::ownership::OwnerLease;

    fn test_services(dir: &Path) -> (Arc<DurableServices>, OwnerLease) {
        test_services_with_options(dir, false)
    }

    #[test]
    fn idle_pr_watch_loop_wakes_for_shutdown() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, _lease) = test_services(tmp.path());
        let worker = spawn_pr_watch_loop(Arc::clone(&svc)).expect("watch worker");
        svc.shutdown();
        worker.join().expect("watch worker shutdown");
    }

    #[test]
    fn memory_capture_wakes_on_settings_commit_and_shutdown() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, _lease) = test_services(tmp.path());
        let worker = spawn_memory_capture_loop(Arc::clone(&svc)).expect("memory worker");
        let revision = *lock_unpoisoned(&svc.memory_wakeup.0);
        crate::settings_authority::write_compat_settings_patch(
            svc.settings.as_deref(),
            Some(&svc.db),
            &svc.events,
            &json!({"memory": {"enabled": false, "learning": true}}),
            None,
            true,
            true,
        )
        .expect("commit memory settings");
        assert_ne!(*lock_unpoisoned(&svc.memory_wakeup.0), revision);
        svc.shutdown();
        worker.join().expect("memory worker shutdown");
    }

    #[test]
    fn schedule_timer_wakes_for_committed_due_task_and_shutdown() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, _lease) = test_services(tmp.path());
        let (subscription, events) = svc.events.subscribe();
        let worker = spawn_schedule_timer(Arc::clone(&svc)).expect("start schedule timer");
        let revision = svc.db.schedule_revision();
        svc.db
            .upsert_schedule(
                &json!({
                    "id": "wake-test", "name": "Wake test", "enabled": true,
                    "prompt": "Check status", "agentKind": "codex", "config": {},
                    "recurrence": { "kind": "interval", "everyMinutes": 60 },
                    "nextRunAt": "2020-01-01T00:00:00.000Z",
                    "createdAt": "2020-01-01T00:00:00.000Z", "updatedAt": "2020-01-01T00:00:00.000Z"
                }),
                &svc.events,
            )
            .expect("upsert schedule");
        assert_ne!(svc.db.schedule_revision(), revision);
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let mut ran = false;
        while let Some(remaining) = deadline.checked_duration_since(std::time::Instant::now()) {
            let Ok((_, raw)) = events.recv_timeout(remaining) else {
                break;
            };
            if serde_json::from_str::<Value>(&raw).is_ok_and(|frame| {
                frame["event"]["type"] == "schedule-run-updated"
                    && frame["event"]["scheduleId"] == "wake-test"
            }) {
                ran = true;
                break;
            }
        }
        svc.shutdown.trigger();
        svc.db.wake_schedules();
        worker.join().expect("schedule timer shutdown");
        svc.events.unsubscribe(&subscription);
        assert!(ran, "committed due schedule must wake the timer");
    }

    #[test]
    fn schedule_deadline_projection_omits_disabled_tasks_and_payloads() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, _lease) = test_services(tmp.path());
        let due = "2020-01-01T00:00:00.000Z";
        for (id, enabled) in [("enabled", true), ("disabled", false)] {
            svc.db
                .upsert_schedule(
                    &json!({
                        "id": id, "name": id, "enabled": enabled, "prompt": "large prompt",
                        "agentKind": "codex", "config": {"model": "test"},
                        "recurrence": {"kind": "interval", "everyMinutes": 60},
                        "nextRunAt": due, "createdAt": due, "updatedAt": due
                    }),
                    &svc.events,
                )
                .expect("save schedule");
        }
        let deadlines = svc.db.schedule_deadlines().expect("read deadlines");
        assert_eq!(deadlines, vec![json!({"enabled": 1, "nextRunAt": due})]);
        assert_eq!(next_schedule_deadline(&deadlines, None), parse_iso_ms(due));
    }

    #[test]
    fn schedule_deadline_ignores_disabled_and_invalid_entries() {
        assert_eq!(next_schedule_deadline(&[], None), None);
        assert_eq!(
            next_schedule_deadline(
                &[
                    json!({"enabled": false, "nextRunAt": "2020-01-01T00:00:00.000Z"}),
                    json!({"enabled": true, "nextRunAt": "invalid"}),
                    json!({"task": {"enabled": true, "nextRunAt": "2020-01-02T00:00:00.000Z"}}),
                    json!({"enabled": true, "nextRunAt": "2020-01-01T00:00:00.000Z"}),
                ],
                None
            ),
            parse_iso_ms("2020-01-01T00:00:00.000Z")
        );
    }

    #[test]
    fn schedule_retry_does_not_delay_other_deadlines() {
        let now = parse_iso_ms("2020-01-01T00:00:00.000Z").expect("valid date");
        let entries = [
            json!({"task": {"enabled": true, "nextRunAt": "2019-12-31T23:59:00.000Z"}}),
            json!({"task": {"enabled": true, "nextRunAt": "2020-01-01T00:00:02.000Z"}}),
        ];
        assert_eq!(
            next_schedule_deadline(&entries, Some((now, now + SCHEDULE_RETRY_MS))),
            Some(now + 2_000)
        );
        assert_eq!(
            next_schedule_deadline(&entries[..1], Some((now, now + SCHEDULE_RETRY_MS))),
            Some(now + SCHEDULE_RETRY_MS)
        );
        assert_eq!(
            next_schedule_deadline(&entries, Some((now, now + 30_000))),
            Some(now + 2_000)
        );
    }

    #[test]
    fn stale_schedule_completion_does_not_finish_reused_thread() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, _lease) = test_services(tmp.path());
        lock_unpoisoned(&svc.schedule_state).in_flight.insert(
            "schedule".to_owned(),
            ActiveScheduleRun {
                run_id: "new-run".to_owned(),
                thread_id: "reused-thread".to_owned(),
            },
        );
        svc.finish_scheduled_run("old-run".to_owned(), true, None);
        assert_eq!(
            lock_unpoisoned(&svc.schedule_state).in_flight["schedule"].run_id,
            "new-run"
        );
    }

    #[test]
    fn schedule_observer_survives_unrelated_bus_overflow() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, _lease) = test_services(tmp.path());
        let worker = spawn_schedule_observer(Arc::clone(&svc)).expect("start observer");
        for _ in 0..=crate::events::SUBSCRIBER_CHANNEL_CAPACITY {
            svc.events.publish(json!({"type":"unrelated"}));
        }
        assert_eq!(svc.events.subscriber_count(), 1);
        lock_unpoisoned(&svc.schedule_state).in_flight.insert(
            "schedule".to_owned(),
            ActiveScheduleRun {
                run_id: "run".to_owned(),
                thread_id: "thread".to_owned(),
            },
        );
        svc.events
            .publish(json!({"type":"thread-state", "threadId":"thread", "status":"idle"}));
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while !lock_unpoisoned(&svc.schedule_state).in_flight.is_empty()
            && std::time::Instant::now() < deadline
        {
            thread::yield_now();
        }
        assert!(lock_unpoisoned(&svc.schedule_state).in_flight.is_empty());
        svc.shutdown();
        worker.join().expect("stop observer");
        assert_eq!(svc.events.subscriber_count(), 0);
    }

    #[test]
    fn schedule_observer_wakes_when_shutdown_unsubscribes() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, _lease) = test_services(tmp.path());
        let worker = spawn_schedule_observer(Arc::clone(&svc)).expect("start observer");
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while svc.events.subscriber_count() == 0 && std::time::Instant::now() < deadline {
            thread::yield_now();
        }
        assert_eq!(svc.events.subscriber_count(), 1);
        svc.shutdown();
        worker.join().expect("stop observer");
        assert_eq!(svc.events.subscriber_count(), 0);
    }
    #[test]
    fn schedule_wait_observes_shutdown_even_after_revision_was_read() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, _lease) = test_services(tmp.path());
        svc.shutdown.trigger();
        svc.db.wake_schedules();
        let revision = svc.db.schedule_revision();
        let (done, rx) = std::sync::mpsc::channel();
        let worker_svc = Arc::clone(&svc);
        let worker = thread::spawn(move || {
            worker_svc
                .db
                .wait_for_schedules(revision, None, worker_svc.shutdown.flag());
            let _ = done.send(());
        });
        let stopped = rx.recv_timeout(Duration::from_secs(2)).is_ok();
        svc.db.wake_schedules();
        worker.join().expect("schedule waiter");
        assert!(stopped, "shutdown must prevent an indefinite wait");
    }

    fn test_services_with_options(dir: &Path, staging: bool) -> (Arc<DurableServices>, OwnerLease) {
        let lease = OwnerLease::acquire(dir).expect("acquire lease");
        let custody = lease.custody();
        let db_path = dir.join("state.sqlite");
        let db = Arc::new(EmbeddedDb::open(&db_path).expect("open db"));
        let settings = Arc::new(SettingsAuthority::open(dir).expect("open settings"));
        let auth = Arc::new(AuthStore::open(&dir.join("remote-access-auth.json")));
        let events = Arc::new(EventBus::new());
        let svc = Arc::new(
            DurableServices::new(
                DurableConfig {
                    base_dir: dir.to_path_buf(),
                    database_path: db_path,
                    host_id: "host-1".to_owned(),
                    owner_generation: lease.generation().to_owned(),
                    profile_namespace: "test".to_owned(),
                    mode: "headless".to_owned(),
                    app_version: "1.0.0".to_owned(),
                    http_base_url: Some("http://127.0.0.1:8080".to_owned()),
                    ws_base_url: Some("ws://127.0.0.1:8080/ws".to_owned()),
                    build: HostBuildIdentity {
                        version: "1.0.0".to_owned(),
                        source_revision: Some("deadbeef".to_owned()),
                        entrypoint_sha256: Some("a".repeat(64)),
                        root: dir.to_string_lossy().into_owned(),
                        layout_kind: "prefix".to_owned(),
                    },
                    staging,
                },
                custody,
                db,
                events,
            )
            .with_settings(settings)
            .with_auth(auth),
        );
        (svc, lease)
    }

    #[test]
    fn git_cache_enforces_lru_bounds_and_publishes_patches() {
        let bus = EventBus::new();
        let mut cache = GitStateCache::with_capacity(2, 2);
        cache.apply_patch(
            &json!({"projectKey":"p1","threadSummaries":{"t1":{"branch":"main"}}}),
            &bus,
        );
        cache.apply_patch(
            &json!({"projectKey":"p2","threadSummaries":{"t2":{"branch":"feat"}}}),
            &bus,
        );
        cache.apply_patch(
            &json!({"projectKey":"p3","threadSummaries":{"t3":{"branch":"fix"}}}),
            &bus,
        );
        assert_eq!(cache.project_count(), 2);
        assert_eq!(cache.thread_summary_count(), 2);
        assert!(cache.snapshot().get("p1").is_none());
        assert!(cache.snapshot().get("p2").is_some());
        assert!(cache.snapshot().get("p3").is_some());
        assert!(
            cache
                .summaries_for_threads(&["t1", "t3"])
                .get("t1")
                .is_none()
        );
        assert!(
            cache
                .summaries_for_threads(&["t1", "t3"])
                .get("t3")
                .is_some()
        );
        assert!(bus.current_seq() >= 6);
    }

    #[test]
    fn memory_capture_enforces_500_row_and_2mib_bounds_and_skips_pre_opt_in() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, mut lease) = test_services(tmp.path());
        // Enable memory learning.
        svc.db
            .update_shared_settings(
                &json!({ "memory": { "enabled": true, "learning": true, "settleSeconds": 0 } }),
                None,
                &svc.events,
            )
            .expect("enable memory");

        let now = 2_000_000_000_000u64;
        // Project + thread created BEFORE opt-in (should be marked historical and skipped).
        svc.db
            .upsert_project(
                &json!({"id":"proj-1","name":"P","location":{"kind":"local","path":tmp.path().to_string_lossy()}}),
                0,
                &svc.events,
            )
            .expect("upsert project");
        svc.db
            .upsert_thread(
                &json!({
                    "id": "th-old",
                    "projectId": "proj-1",
                    "title": "Old",
                    "agentKind": "codex",
                    "config": {},
                    "status": "idle",
                    "attention": "none",
                    "createdAt": "2020-01-01T00:00:00.000Z",
                    "updatedAt": "2020-01-01T00:00:00.000Z",
                    "lastTurnEndedAt": "2020-01-01T00:00:00.000Z"
                }),
                0,
                &svc.events,
            )
            .expect("upsert old thread");
        svc.db
            .execute_op(
                "replace_thread_runtime_items",
                &json!({
                    "threadId": "th-old",
                    "items": [{
                        "id": "u1",
                        "position": 1,
                        "type": "user_message",
                        "state": "completed",
                        "payload": { "text": "Always use spaces instead of tabs in this project" }
                    }]
                }),
            )
            .expect("insert old item");

        // Run first pass: admits capture cutoff at `now` (`op_start_capture` fast-forwards
        // pre-opt-in thread cursors so nothing from `th-old` is captured).
        let stats1 = svc.run_memory_capture_pass(now).expect("pass 1");
        assert_eq!(stats1.captured, 0);
        // Any historical row inserted under an older `lastTurnEndedAt` is also skipped.
        svc.db
            .execute_op(
                "replace_thread_runtime_items",
                &json!({
                    "threadId": "th-old",
                    "items": [
                        {
                            "id": "u1",
                            "position": 1,
                            "type": "user_message",
                            "state": "completed",
                            "payload": { "text": "Always use spaces instead of tabs in this project" }
                        },
                        {
                            "id": "u2",
                            "position": 2,
                            "type": "user_message",
                            "state": "completed",
                            "payload": { "text": "Pre-opt-in follow-up note" }
                        }
                    ]
                }),
            )
            .expect("insert second old item");
        let stats_hist = svc.run_memory_capture_pass(now + 1_000).expect("pass hist");
        assert_eq!(stats_hist.captured, 0);
        assert_eq!(stats_hist.skipped_historical, 1);

        // Now add a post-opt-in thread with 550 rows (> 500 cap).
        let after_iso = format_iso_ms(now + 120_000);
        svc.db
            .upsert_thread(
                &json!({
                    "id": "th-new",
                    "projectId": "proj-1",
                    "title": "New",
                    "agentKind": "codex",
                    "config": {},
                    "status": "idle",
                    "attention": "none",
                    "createdAt": after_iso,
                    "updatedAt": after_iso,
                    "lastTurnEndedAt": after_iso
                }),
                1,
                &svc.events,
            )
            .expect("upsert new thread");
        let items: Vec<Value> = (1..=550)
            .map(|i| {
                json!({
                    "id": format!("m-{i}"),
                    "position": i,
                    "type": "user_message",
                    "state": "completed",
                    "payload": { "text": format!("Always prefer concise output #{i}") }
                })
            })
            .collect();
        svc.db
            .execute_op(
                "replace_thread_runtime_items",
                &json!({ "threadId": "th-new", "items": items }),
            )
            .expect("insert 550 items");

        let stats2 = svc.run_memory_capture_pass(now + 300_000).expect("pass 2");
        assert!(
            stats2.rows_inspected <= MEMORY_CAPTURE_MAX_ROWS_PER_PASS,
            "rows_inspected={} exceeded 500",
            stats2.rows_inspected
        );
        assert!(stats2.bytes_inspected <= MEMORY_CAPTURE_MAX_BYTES_PER_PASS);

        lease.release();
    }

    #[test]
    fn schedule_advances_before_fast_completion() {
        use crate::supervisor_bridge::SupervisorBridgeAddress;
        use poracode_framing::{FrameLimit, encode_json_frame};
        use std::io::{Read, Write};

        fn read_frame(stream: &mut TcpStream) -> Value {
            let mut size = [0; 4];
            stream.read_exact(&mut size).expect("frame size");
            let mut kind = [0];
            stream.read_exact(&mut kind).expect("frame kind");
            assert_eq!(kind[0], 1);
            let mut payload = vec![0; u32::from_be_bytes(size) as usize];
            stream.read_exact(&mut payload).expect("frame payload");
            serde_json::from_slice(&payload).expect("frame JSON")
        }

        fn write_frame(stream: &mut TcpStream, value: &Value) {
            let frame = encode_json_frame(FrameLimit::new(1_000_000), value.to_string().as_bytes())
                .expect("encode frame");
            stream.write_all(&frame).expect("write frame");
        }

        let tmp = tempfile::tempdir().expect("tempdir");
        let (mut svc, mut lease) = test_services(tmp.path());
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind supervisor");
        let address = listener.local_addr().expect("supervisor address");
        let (send_service, receive_service) = std::sync::mpsc::channel::<Arc<DurableServices>>();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept supervisor");
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .expect("read timeout");
            let _hello = read_frame(&mut stream);
            write_frame(
                &mut stream,
                &json!({
                    "kind": "hello", "protocolVersion": 1, "role": "supervisor"
                }),
            );
            let request = read_frame(&mut stream);
            assert_eq!(request["type"], "startThread");
            let thread_id = request["payload"]["threadId"].as_str().expect("thread id");
            let service = receive_service.recv().expect("service");
            service.handle_schedule_bus_event(&json!({
                "type": "thread-runtime-events", "threadId": thread_id,
                "events": [{"type": "turn.completed"}]
            }));
            write_frame(
                &mut stream,
                &json!({"replyTo": request["id"], "ok": true, "data": {}}),
            );
        });
        let bridge = SupervisorBridgeClient::connect(SupervisorBridgeAddress::Tcp(address), "test")
            .expect("connect supervisor");
        Arc::get_mut(&mut svc)
            .expect("unique service")
            .supervisor_bridge = Some(Arc::new(bridge));
        send_service.send(Arc::clone(&svc)).expect("send service");
        let due = "2020-01-01T00:00:00.000Z";
        svc.db
            .upsert_schedule(
                &json!({
                    "id": "fast", "name": "Fast", "prompt": "Run", "agentKind": "codex",
                    "config": {}, "recurrence": {"kind": "interval", "everyMinutes": 60},
                    "enabled": true, "nextRunAt": due, "createdAt": due, "updatedAt": due
                }),
                &svc.events,
            )
            .expect("save schedule");
        let tick = svc.tick_schedules_once(now_ms()).expect("tick");
        assert_eq!(tick.launched, 1);
        server.join().expect("supervisor");
        let schedules = svc.db.schedules().expect("schedules");
        let task = &schedules["schedules"][0];
        assert_eq!(task["lastStatus"], "succeeded");
        assert!(task["nextRunAt"].as_str().is_some_and(|next| next > due));
        assert_eq!(
            svc.tick_schedules_once(now_ms())
                .expect("second tick")
                .launched,
            0
        );
        let runs = svc
            .db
            .execute_op("read_schedule_inbox", &json!({"filter": "all"}))
            .expect("read runs");
        assert_eq!(runs[0]["status"], "succeeded");
        lease.release();
    }

    #[test]
    fn a_refused_schedule_outcome_is_retried_before_it_is_announced() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, mut lease) = test_services(tmp.path());
        let due = "2020-01-01T00:00:00.000Z";
        svc.db
            .upsert_schedule(
                &json!({
                    "id": "s", "name": "S", "prompt": "Run", "agentKind": "codex",
                    "config": {}, "recurrence": {"kind": "interval", "everyMinutes": 60},
                    "enabled": true, "nextRunAt": due, "createdAt": due, "updatedAt": due
                }),
                &svc.events,
            )
            .expect("save schedule");
        let sql = |text: &str| {
            let path = tmp.path().join("state.sqlite");
            assert!(path.is_file(), "{}", path.display());
            rusqlite::Connection::open(path)
                .expect("second connection")
                .execute_batch(text)
                .expect("sql");
        };
        let (_, announced) = svc.events.subscribe_v3(true);
        let statuses = || {
            announced
                .try_iter()
                .filter_map(|message| match message {
                    crate::events::BusMessage::Shared(_, event)
                    | crate::events::BusMessage::Desktop(_, event) => Some(event),
                    crate::events::BusMessage::TerminalOutput(_) => None,
                })
                .filter(|event| event["type"] == "schedule-run-updated")
                .map(|event| event["status"].as_str().unwrap_or("").to_owned())
                .collect::<Vec<_>>()
        };
        let stored = || {
            let runs = svc
                .db
                .execute_op("read_schedule_inbox", &json!({"filter": "all"}))
                .expect("runs");
            let schedules = svc.db.schedules().expect("schedules");
            (
                runs[0]["status"].clone(),
                schedules["schedules"][0]["lastStatus"].clone(),
            )
        };

        // No supervisor is attached, so the launch fails after the run is stored.
        sql(
            "CREATE TRIGGER refuse_run BEFORE UPDATE ON scheduled_task_runs \
             BEGIN SELECT RAISE(ABORT, 'disk refused'); END;",
        );
        assert_eq!(svc.tick_schedules_once(now_ms()).expect("tick").failed, 1);
        assert_eq!(statuses(), ["running"]);
        assert_eq!(stored(), (json!("running"), json!("running")));

        svc.retry_unsaved_schedule_runs();
        assert!(svc.has_unsaved_schedule_runs(), "kept while refused");
        assert!(statuses().is_empty());

        sql("DROP TRIGGER refuse_run;");
        svc.retry_unsaved_schedule_runs();
        assert!(!svc.has_unsaved_schedule_runs());
        assert_eq!(statuses(), ["failed"]);
        assert_eq!(stored(), (json!("failed"), json!("failed")));
        lease.release();
    }

    #[test]
    fn schedule_tick_creates_durable_run_before_supervisor_failure() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, mut lease) = test_services(tmp.path());
        svc.db
            .upsert_schedule(
                &json!({
                    "id": "sched-1",
                    "name": "Nightly",
                    "prompt": "Check status",
                    "agentKind": "codex",
                    "config": {},
                    "recurrence": { "kind": "interval", "everyMinutes": 60 },
                    "enabled": true,
                    "nextRunAt": "2020-01-01T00:00:00.000Z",
                    "createdAt": "2020-01-01T00:00:00.000Z",
                    "updatedAt": "2020-01-01T00:00:00.000Z"
                }),
                &svc.events,
            )
            .expect("upsert schedule");
        let tick = svc
            .tick_schedules_once(2_000_000_000_000)
            .expect("tick schedules");
        assert_eq!(tick.evaluated, 1);
        assert_eq!(tick.failed, 1);
        let inbox = svc
            .db
            .execute_op("read_schedule_inbox", &json!({ "filter": "all" }))
            .expect("read inbox");
        let runs = inbox.as_array().expect("runs array");
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0]["status"], "failed");
        lease.release();
    }

    fn send_control_http(addr: SocketAddr, secret: &[u8], body: &Value) -> (u16, Option<Value>) {
        let encoded = body.to_string();
        let authority = format!("127.0.0.1:{}", addr.port());
        let issued_at = now_ms();
        let nonce_raw = [7u8; 32];
        let nonce = URL_SAFE_NO_PAD.encode(nonce_raw);
        let mac = compute_control_mac(
            secret,
            "request",
            &json!(["POST", "/control", authority, issued_at, nonce]),
            encoded.as_bytes(),
        );
        let mut stream = TcpStream::connect(addr).expect("connect control");
        let req = format!(
            "POST /control HTTP/1.1\r\nHost: {authority}\r\nContent-Type: application/json\r\nAuthorization: Poracode-Control {issued_at}.{nonce}.{mac}\r\nContent-Length: {}\r\n\r\n{encoded}",
            encoded.len()
        );
        stream.write_all(req.as_bytes()).expect("write request");
        let mut resp = String::new();
        stream.read_to_string(&mut resp).expect("read response");
        let (head, raw_body) = resp.split_once("\r\n\r\n").expect("http framing");
        let status_code = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse::<u16>().ok())
            .expect("status code");
        let parsed = if raw_body.trim().is_empty() {
            None
        } else {
            Some(serde_json::from_str::<Value>(raw_body).expect("json reply"))
        };
        (status_code, parsed)
    }

    #[test]
    fn host_control_server_writes_discovery_and_authenticates_hmac() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, mut lease) = test_services(tmp.path());
        let shutdown_flag = Arc::new(AtomicBool::new(false));
        let shutdown_flag_cb = Arc::clone(&shutdown_flag);
        let addr = svc
            .start_host_control(Some(Arc::new(move || {
                shutdown_flag_cb.store(true, Ordering::SeqCst);
            })))
            .expect("start control");
        let discovery_path = tmp.path().join(HOST_CONTROL_DISCOVERY_FILE);
        assert!(discovery_path.is_file());
        let discovery: Value =
            serde_json::from_slice(&std::fs::read(&discovery_path).expect("read discovery"))
                .expect("parse discovery");
        assert_eq!(discovery["formatVersion"], 1);
        assert_eq!(discovery["transport"]["port"], addr.port());
        let token = discovery["token"].as_str().expect("token");
        let secret = URL_SAFE_NO_PAD.decode(token).expect("decode token");

        // 1. describe
        let req_id_1 = Uuid::new_v4().to_string();
        let (code, body) = send_control_http(
            addr,
            &secret,
            &json!({
                "version": 2,
                "requestId": req_id_1,
                "ownerGeneration": lease.generation(),
                "operation": "describe",
                "payload": {}
            }),
        );
        assert_eq!(code, 200);
        let reply = body.expect("reply");
        assert_eq!(reply["ok"], json!(true));
        assert_eq!(
            reply["result"]["operations"],
            json!(["describe", "issue-pairing"])
        );
        assert_eq!(reply["result"]["endpoint"], json!("http://127.0.0.1:8080"));
        assert_eq!(reply["result"]["mode"], json!("headless"));

        // 2. status
        let (code, body) = send_control_http(
            addr,
            &secret,
            &json!({
                "version": 2,
                "requestId": Uuid::new_v4().to_string(),
                "ownerGeneration": lease.generation(),
                "operation": "status",
                "payload": {}
            }),
        );
        assert_eq!(code, 200);
        let status = body.expect("status");
        assert_eq!(status["result"]["admission"], json!("open"));
        assert_eq!(status["result"]["build"]["layoutKind"], json!("prefix"));

        // 3. issue-pairing + receipt deduplication on mutating op
        let pairing_req_id = Uuid::new_v4().to_string();
        let pairing_req = json!({
            "version": 2,
            "requestId": pairing_req_id,
            "ownerGeneration": lease.generation(),
            "operation": "issue-pairing",
            "payload": { "preset": "viewer" }
        });
        let (code, p1) = send_control_http(addr, &secret, &pairing_req);
        assert_eq!(code, 200);
        let p1 = p1.expect("pairing");
        assert!(
            p1["result"]["pairingUrl"]
                .as_str()
                .expect("pairingUrl")
                .starts_with("http://127.0.0.1:8080/#token=")
        );
        // Retry with same requestId returns cached receipt
        let (code, p2) = send_control_http(addr, &secret, &pairing_req);
        assert_eq!(code, 200);
        assert_eq!(p1, p2.expect("cached pairing"));

        // 4. admit when not staging returns "not-staging"
        let (code, admit_err) = send_control_http(
            addr,
            &secret,
            &json!({
                "version": 2,
                "requestId": Uuid::new_v4().to_string(),
                "ownerGeneration": lease.generation(),
                "operation": "admit",
                "payload": {
                    "expectedVersion": "1.0.0",
                    "expectedEntrypointSha256": "a".repeat(64)
                }
            }),
        );
        assert_eq!(code, 200);
        assert_eq!(
            admit_err.expect("admit")["error"]["code"],
            json!("not-staging")
        );

        // 5. generation-mismatch
        let (code, gen_err) = send_control_http(
            addr,
            &secret,
            &json!({
                "version": 2,
                "requestId": Uuid::new_v4().to_string(),
                "ownerGeneration": Uuid::new_v4().to_string(),
                "operation": "describe",
                "payload": {}
            }),
        );
        assert_eq!(code, 200);
        assert_eq!(
            gen_err.expect("gen")["error"]["code"],
            json!("generation-mismatch")
        );

        // 6. admin dispatch + unsupported version HTTP 400
        let (code, admin_ok) = send_control_http(
            addr,
            &secret,
            &json!({
                "version": 2,
                "requestId": Uuid::new_v4().to_string(),
                "ownerGeneration": lease.generation(),
                "operation": "admin",
                "payload": {
                    "adminVersion": 1,
                    "command": { "action": "clients-list" }
                }
            }),
        );
        assert_eq!(code, 200);
        assert_eq!(
            admin_ok.expect("admin")["result"]["outcome"]["ok"],
            json!(true)
        );

        let (code, _) = send_control_http(
            addr,
            &secret,
            &json!({
                "version": 2,
                "requestId": Uuid::new_v4().to_string(),
                "ownerGeneration": lease.generation(),
                "operation": "admin",
                "payload": {
                    "adminVersion": 99,
                    "command": { "action": "clients-list" }
                }
            }),
        );
        assert_eq!(code, 400);

        // 7. shutdown returns { accepted: true } and triggers callback
        let (code, sd) = send_control_http(
            addr,
            &secret,
            &json!({
                "version": 2,
                "requestId": Uuid::new_v4().to_string(),
                "ownerGeneration": lease.generation(),
                "operation": "shutdown",
                "payload": {}
            }),
        );
        assert_eq!(code, 200);
        assert_eq!(sd.expect("shutdown")["result"]["accepted"], json!(true));
        std::thread::sleep(Duration::from_millis(50));
        assert!(shutdown_flag.load(Ordering::SeqCst));

        svc.shutdown();
        assert!(!discovery_path.exists());
        lease.release();
    }

    #[test]
    fn non_staging_upgrade_status_waits_for_listener_ready() {
        use std::sync::mpsc::{self, RecvTimeoutError};

        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, mut lease) = test_services(tmp.path());
        {
            let mut runtime = lock_unpoisoned(&svc.control_runtime);
            runtime.state = "starting".to_owned();
            runtime.endpoint = None;
        }
        let addr = svc.start_host_control(None).expect("start control");
        let discovery: Value = serde_json::from_slice(
            &std::fs::read(tmp.path().join(HOST_CONTROL_DISCOVERY_FILE)).expect("read"),
        )
        .expect("parse");
        let secret = URL_SAFE_NO_PAD
            .decode(discovery["token"].as_str().expect("token"))
            .expect("decode");
        let request = json!({
            "version": 2,
            "requestId": Uuid::new_v4().to_string(),
            "ownerGeneration": lease.generation(),
            "operation": "upgrade-status",
            "payload": {}
        });
        let (started, start_rx) = mpsc::channel();
        let (done, done_rx) = mpsc::channel();
        let worker = thread::spawn(move || {
            started.send(()).expect("started");
            let _ = done.send(send_control_http(addr, &secret, &request));
        });
        start_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("request started");
        let early = done_rx.recv_timeout(Duration::from_millis(250));
        svc.set_control_ready(Some("http://127.0.0.1:9999".to_owned()));
        let waited = matches!(early, Err(RecvTimeoutError::Timeout));
        let reply = match early {
            Ok(reply) => Some(reply),
            Err(_) => done_rx.recv_timeout(Duration::from_secs(3)).ok(),
        };
        svc.shutdown();
        lease.release();
        if reply.is_some() {
            worker.join().expect("control request");
        }
        assert!(waited, "upgrade status must wait for the listener");
        let (code, response) = reply.expect("upgrade status after listener ready");
        assert_eq!(code, 200);
        let response = response.expect("upgrade status");
        assert_eq!(response["result"]["state"], json!("ready"));
        assert_eq!(response["result"]["admission"], json!("open"));
        assert_eq!(
            response["result"]["endpoint"],
            json!("http://127.0.0.1:9999")
        );
    }

    #[test]
    fn host_control_server_staging_admit_lifecycle() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, mut lease) = test_services_with_options(tmp.path(), true);
        let admitted = Arc::new(AtomicBool::new(false));
        let admitted_cb = Arc::clone(&admitted);
        let addr = svc
            .start_host_control_with_admit(
                None,
                Some(Arc::new(move || {
                    admitted_cb.store(true, Ordering::SeqCst);
                    Ok(())
                })),
            )
            .expect("start control");
        let discovery: Value = serde_json::from_slice(
            &std::fs::read(tmp.path().join(HOST_CONTROL_DISCOVERY_FILE)).expect("read"),
        )
        .expect("parse");
        let secret = URL_SAFE_NO_PAD
            .decode(discovery["token"].as_str().expect("token"))
            .expect("decode");

        // While held & starting, status reports admission="held" and admin returns "not-ready"
        let (_, st) = send_control_http(
            addr,
            &secret,
            &json!({
                "version": 2,
                "requestId": Uuid::new_v4().to_string(),
                "ownerGeneration": lease.generation(),
                "operation": "status",
                "payload": {}
            }),
        );
        let st = st.expect("status");
        assert_eq!(st["result"]["admission"], json!("held"));
        assert_eq!(st["result"]["state"], json!("starting"));

        let (_, not_ready) = send_control_http(
            addr,
            &secret,
            &json!({
                "version": 2,
                "requestId": Uuid::new_v4().to_string(),
                "ownerGeneration": lease.generation(),
                "operation": "admin",
                "payload": { "adminVersion": 1, "command": { "action": "clients-list" } }
            }),
        );
        assert_eq!(
            not_ready.expect("admin")["error"]["code"],
            json!("not-ready")
        );

        // Mismatched sha fails with "identity-mismatch" without triggering callback
        let (_, mismatch) = send_control_http(
            addr,
            &secret,
            &json!({
                "version": 2,
                "requestId": Uuid::new_v4().to_string(),
                "ownerGeneration": lease.generation(),
                "operation": "admit",
                "payload": {
                    "expectedVersion": "1.0.0",
                    "expectedEntrypointSha256": "b".repeat(64)
                }
            }),
        );
        assert_eq!(
            mismatch.expect("mismatch")["error"]["code"],
            json!("identity-mismatch")
        );
        assert!(!admitted.load(Ordering::SeqCst));

        // Exact match admits held -> open and is idempotent on subsequent admit
        let (_, open1) = send_control_http(
            addr,
            &secret,
            &json!({
                "version": 2,
                "requestId": Uuid::new_v4().to_string(),
                "ownerGeneration": lease.generation(),
                "operation": "admit",
                "payload": {
                    "expectedVersion": "1.0.0",
                    "expectedEntrypointSha256": "a".repeat(64)
                }
            }),
        );
        assert!(admitted.load(Ordering::SeqCst));
        assert_eq!(open1.expect("open1")["result"]["admission"], json!("open"));

        let (_, open2) = send_control_http(
            addr,
            &secret,
            &json!({
                "version": 2,
                "requestId": Uuid::new_v4().to_string(),
                "ownerGeneration": lease.generation(),
                "operation": "admit",
                "payload": {
                    "expectedVersion": "1.0.0",
                    "expectedEntrypointSha256": "a".repeat(64)
                }
            }),
        );
        assert_eq!(open2.expect("open2")["result"]["admission"], json!("open"));

        // Marking control ready transitions state="ready" and enables admin
        svc.set_control_ready(Some("http://127.0.0.1:9999".to_owned()));
        let (_, admin_ok) = send_control_http(
            addr,
            &secret,
            &json!({
                "version": 2,
                "requestId": Uuid::new_v4().to_string(),
                "ownerGeneration": lease.generation(),
                "operation": "admin",
                "payload": { "adminVersion": 1, "command": { "action": "clients-list" } }
            }),
        );
        assert_eq!(
            admin_ok.expect("admin")["result"]["outcome"]["ok"],
            json!(true)
        );

        svc.shutdown();
        lease.release();
    }

    #[test]
    fn compute_next_run_iso_handles_hourly_daily_weekly_interval_once_and_disabled() {
        let disabled =
            json!({ "enabled": false, "recurrence": { "kind": "interval", "everyMinutes": 5 } });
        assert_eq!(compute_next_run_iso(&disabled, 1_000_000), Value::Null);

        let once = json!({ "enabled": true, "recurrence": { "kind": "once", "runAt": "2026-12-20T10:00:00.000Z" } });
        assert_eq!(
            compute_next_run_iso(&once, 1_000_000),
            json!("2026-12-20T10:00:00.000Z")
        );

        // 2026-01-01T10:15:00.000Z -> hourly minute 45 stays in hour 10; hourly minute 10 advances to hour 11.
        let base_ms = parse_iso_ms("2026-01-01T10:15:00.000Z").expect("parse base");
        assert_eq!(
            compute_next_run_iso(
                &json!({ "enabled": true, "recurrence": { "kind": "hourly", "minute": 45 } }),
                base_ms
            ),
            json!("2026-01-01T10:45:00.000Z")
        );
        assert_eq!(
            compute_next_run_iso(
                &json!({ "enabled": true, "recurrence": { "kind": "hourly", "minute": 10 } }),
                base_ms
            ),
            json!("2026-01-01T11:10:00.000Z")
        );

        // Daily at 14:30 -> same day; Daily at 08:00 -> next day.
        assert_eq!(
            compute_next_run_iso(
                &json!({ "enabled": true, "recurrence": { "kind": "daily", "hour": 14, "minute": 30 } }),
                base_ms
            ),
            json!("2026-01-01T14:30:00.000Z")
        );
        assert_eq!(
            compute_next_run_iso(
                &json!({ "enabled": true, "recurrence": { "kind": "daily", "hour": 8, "minute": 0 } }),
                base_ms
            ),
            json!("2026-01-02T08:00:00.000Z")
        );

        // 2026-01-01 is Thursday (weekday 4). Asking for Friday (5) picks 2026-01-02.
        assert_eq!(
            compute_next_run_iso(
                &json!({ "enabled": true, "recurrence": { "kind": "weekly", "daysOfWeek": [5], "hour": 9, "minute": 0 } }),
                base_ms
            ),
            json!("2026-01-02T09:00:00.000Z")
        );
    }

    #[test]
    fn cancel_schedule_run_and_completion_observer_transition_running_runs() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, mut lease) = test_services(tmp.path());
        svc.db
            .upsert_schedule(
                &json!({
                    "id": "sched-obs",
                    "name": "Observer test",
                    "prompt": "Run task",
                    "agentKind": "codex",
                    "config": {},
                    "recurrence": { "kind": "interval", "everyMinutes": 60 },
                    "enabled": true,
                    "createdAt": "2026-01-01T00:00:00.000Z",
                    "updatedAt": "2026-01-01T00:00:00.000Z"
                }),
                &svc.events,
            )
            .expect("upsert schedule");

        // Insert a running attempt tracked in in_flight and verify turn completion observer marks it succeeded.
        svc.db
            .execute_op(
                "insert_schedule_run",
                &json!({
                    "run": {
                        "id": "run-1",
                        "scheduleId": "sched-obs",
                        "threadId": "thread-obs-1",
                        "scheduledFor": "2026-01-01T00:00:00.000Z",
                        "trigger": "scheduled",
                        "attempt": 1,
                        "iteration": 1,
                        "startedAt": "2026-01-01T00:00:00.000Z",
                        "status": "running",
                        "result": { "version": 1, "unread": true, "archivedAt": null }
                    }
                }),
            )
            .expect("insert run-1");
        let (subscription, rx) = svc.events.subscribe_v3(false);
        svc.db
            .update_schedule_run_state(&json!({"id":"run-1","unread":false}), &svc.events)
            .unwrap();
        let notice = rx
            .recv_timeout(Duration::from_secs(1))
            .expect("schedule signal");
        assert!(matches!(notice, crate::events::BusMessage::Shared(_, event)
            if event["type"] == "schedule-run-updated"
                && event["scheduleId"] == "sched-obs"
                && event["runId"] == "run-1"
                && event.get("result").is_none()
        ));
        svc.events.unsubscribe(&subscription);
        lock_unpoisoned(&svc.schedule_state).in_flight.insert(
            "sched-obs".to_owned(),
            ActiveScheduleRun {
                run_id: "run-1".to_owned(),
                thread_id: "thread-obs-1".to_owned(),
            },
        );
        svc.handle_schedule_bus_event(&json!({
            "type": "thread-runtime-events",
            "threadId": "thread-obs-1",
            "events": [{ "type": "turn.completed" }]
        }));
        let run1 = svc
            .db
            .execute_op("read_schedule_run", &json!({ "id": "run-1" }))
            .expect("read run-1");
        assert_eq!(run1["status"], json!("succeeded"));
        assert!(
            !lock_unpoisoned(&svc.schedule_state)
                .in_flight
                .contains_key("sched-obs")
        );

        // Insert a second running attempt and verify cancel_schedule_run cancels once then returns false.
        svc.db
            .execute_op(
                "insert_schedule_run",
                &json!({
                    "run": {
                        "id": "run-2",
                        "scheduleId": "sched-obs",
                        "threadId": "thread-obs-2",
                        "scheduledFor": "2026-01-01T01:00:00.000Z",
                        "trigger": "scheduled",
                        "attempt": 1,
                        "iteration": 2,
                        "startedAt": "2026-01-01T01:00:00.000Z",
                        "status": "running",
                        "result": { "version": 1, "unread": true, "archivedAt": null }
                    }
                }),
            )
            .expect("insert run-2");
        assert!(svc.cancel_schedule_run("run-2").expect("cancel run-2"));
        assert!(!svc.cancel_schedule_run("run-2").expect("idempotent false"));
        let run2 = svc
            .db
            .execute_op("read_schedule_run", &json!({ "id": "run-2" }))
            .expect("read run-2");
        assert_eq!(run2["status"], json!("cancelled"));

        // Targeted PR watch check fails cleanly on missing watch rather than ticking all watches.
        let missing_err = svc
            .check_pr_watch("missing-proj", 99)
            .expect_err("missing PR watch errors");
        assert!(missing_err.contains("missing-proj#99"));
        lease.release();
    }
}
