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
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use aws_lc_rs::{constant_time::verify_slices_are_equal, hmac};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::auth::{AuthStore, OPERATOR_SCOPES, PairingOptions};
use crate::db::EmbeddedDb;
use crate::events::EventBus;
use crate::ownership::CustodyGuard;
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
/// Maximum admin response bytes emitted by `HostControlServer`.
const HOST_ADMIN_MAX_RESPONSE_BYTES: usize = 256 * 1024;
/// Maximum age of an HMAC control request proof (5s).
const MAX_CONTROL_PROOF_AGE_MS: u64 = 5_000;
/// Maximum clock skew into the future for a control request proof (1s).
const MAX_CONTROL_FUTURE_SKEW_MS: u64 = 1_000;
/// Maximum concurrent in-flight control requests.
const MAX_CONTROL_REQUESTS: usize = 16;

const SCHEDULE_TICK_INTERVAL: Duration = Duration::from_secs(15);
const PR_WATCH_TICK_INTERVAL: Duration = Duration::from_secs(30);
const MEMORY_TICK_INTERVAL: Duration = Duration::from_secs(20);
const DEFAULT_MEMORY_SETTLE_MS: i64 = 60_000;
const MEMORY_RETRY_BACKOFF_MS: u64 = 10 * 60_000;

/// Configuration for [`DurableServices`] and its [`HostControlServer`].
#[derive(Clone, Debug)]
pub struct DurableConfig {
    pub base_dir: PathBuf,
    pub host_id: String,
    pub owner_generation: String,
    pub profile_namespace: String,
    pub app_version: String,
    pub http_base_url: Option<String>,
    pub ws_base_url: Option<String>,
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

#[derive(Default)]
struct ScheduleLoopState {
    in_flight: HashMap<String, String>,
}

/// Callback interface for graceful shutdown requested over `HostControlServer`.
pub type ShutdownCallback = Arc<dyn Fn() + Send + Sync>;

/// Native durable services orchestrator replacing TypeScript `BackendDurableServices`.
pub struct DurableServices {
    config: DurableConfig,
    custody: CustodyGuard,
    db: Arc<EmbeddedDb>,
    auth: Option<Arc<AuthStore>>,
    events: Arc<EventBus>,
    supervisor_bridge: Option<Arc<SupervisorBridgeClient>>,
    git_cache: Mutex<GitStateCache>,
    memory_state: Mutex<MemoryLoopState>,
    schedule_state: Mutex<ScheduleLoopState>,
    shutdown: Arc<AtomicBool>,
    workers: Mutex<Vec<JoinHandle<()>>>,
    control: Mutex<Option<HostControlServer>>,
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
        Self {
            config,
            custody,
            db,
            auth: None,
            events,
            supervisor_bridge: None,
            git_cache: Mutex::new(GitStateCache::with_capacity(
                MAX_GIT_CACHE_PROJECTS,
                MAX_GIT_SUMMARY_THREADS,
            )),
            memory_state: Mutex::new(MemoryLoopState::default()),
            schedule_state: Mutex::new(ScheduleLoopState::default()),
            shutdown: Arc::new(AtomicBool::new(false)),
            workers: Mutex::new(Vec::new()),
            control: Mutex::new(None),
        }
    }

    /// Attach the auth store (used by `HostControlServer` for local pairing minting).
    pub fn with_auth(mut self, auth: Arc<AuthStore>) -> Self {
        self.auth = Some(auth);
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

    /// Start the local `HostControlServer` and write `host-control.json`.
    pub fn start_host_control(
        &self,
        on_shutdown: Option<ShutdownCallback>,
    ) -> Result<SocketAddr, String> {
        let mut slot = lock_unpoisoned(&self.control);
        if let Some(existing) = slot.as_ref() {
            return Ok(existing.addr());
        }
        let server = HostControlServer::start(
            self.config.clone(),
            Arc::clone(&self.db),
            self.auth.clone(),
            on_shutdown,
        )?;
        let addr = server.addr();
        *slot = Some(server);
        Ok(addr)
    }

    /// Start background loops (schedule timer, PR watch reconcile, bounded memory capture).
    pub fn start_background_loops(self: &Arc<Self>) -> Result<(), String> {
        if self.shutdown.load(Ordering::SeqCst) {
            return Err("durable services are shutting down".to_owned());
        }
        let mut workers = lock_unpoisoned(&self.workers);
        if !workers.is_empty() {
            return Ok(());
        }
        workers.push(spawn_loop(
            "hostd-schedules",
            Arc::clone(self),
            SCHEDULE_TICK_INTERVAL,
            |svc| {
                let _ = svc.tick_schedules_once(now_ms());
            },
        )?);
        workers.push(spawn_loop(
            "hostd-pr-watches",
            Arc::clone(self),
            PR_WATCH_TICK_INTERVAL,
            |svc| {
                let _ = svc.tick_pr_watches_once(now_ms());
            },
        )?);
        workers.push(spawn_loop(
            "hostd-memory-capture",
            Arc::clone(self),
            MEMORY_TICK_INTERVAL,
            |svc| {
                let _ = svc.run_memory_capture_pass(now_ms());
            },
        )?);
        Ok(())
    }

    /// Stop background loops and shut down `HostControlServer`, removing `host-control.json`.
    pub fn shutdown(&self) {
        self.shutdown.store(true, Ordering::SeqCst);
        let handles: Vec<JoinHandle<()>> = {
            let mut workers = lock_unpoisoned(&self.workers);
            std::mem::take(&mut *workers)
        };
        for handle in handles {
            handle.thread().unpark();
            let _ = handle.join();
        }
        if let Some(mut control) = lock_unpoisoned(&self.control).take() {
            control.stop();
        }
    }

    /// Immediately trigger a scheduled task by id (backing `runScheduleNow`).
    pub fn run_schedule_now(&self, schedule_id: &str) -> Result<Value, String> {
        let schedules_doc = self.db.schedules()?;
        let Some(schedules) = schedules_doc.get("schedules").and_then(Value::as_array) else {
            return Err("No schedules registered.".to_owned());
        };
        let Some(task) = schedules
            .iter()
            .find(|row| row.get("id").and_then(Value::as_str) == Some(schedule_id))
        else {
            return Err(format!("Schedule not found: {schedule_id}"));
        };
        let now_ms_val = now_ms();
        let now_iso = format_iso_ms(now_ms_val);
        let launched = self.execute_schedule_attempt(task, schedule_id, &now_iso, &now_iso)?;
        Ok(json!({ "schedule": task, "launched": launched }))
    }

    /// Evaluate due schedules once: creates a durable `scheduled_task_runs`
    /// attempt BEFORE dispatching to `SupervisorBridgeClient`, then records run
    /// outcome and publishes updates onto `EventBus`.
    pub fn tick_schedules_once(&self, now_ms_val: u64) -> Result<ScheduleTickStats, String> {
        if self.shutdown.load(Ordering::SeqCst) {
            return Ok(ScheduleTickStats::default());
        }
        let entries = self
            .db
            .execute_op("read_schedules", &json!({}))
            .map_err(|e| e.message)?;
        let Some(entries) = entries.as_array() else {
            return Ok(ScheduleTickStats::default());
        };
        let mut stats = ScheduleTickStats::default();
        let now_iso_str = format_iso_ms(now_ms_val);
        for entry in entries {
            if self.shutdown.load(Ordering::SeqCst) {
                break;
            }
            let task = entry.get("task").unwrap_or(entry);
            stats.evaluated += 1;
            let Some(schedule_id) = task.get("id").and_then(Value::as_str) else {
                continue;
            };
            let enabled = task
                .get("enabled")
                .and_then(|v| v.as_bool().or_else(|| v.as_i64().map(|n| n != 0)))
                .unwrap_or(false);
            if !enabled {
                continue;
            }
            let Some(next_run_at) = task.get("nextRunAt").and_then(Value::as_str) else {
                continue;
            };
            let Some(due_ms) = parse_iso_ms(next_run_at) else {
                continue;
            };
            if due_ms > now_ms_val {
                continue;
            }
            if lock_unpoisoned(&self.schedule_state)
                .in_flight
                .contains_key(schedule_id)
            {
                stats.skipped += 1;
                continue;
            }
            match self.execute_schedule_attempt(task, schedule_id, next_run_at, &now_iso_str) {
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
    ) -> Result<bool, String> {
        let admission = self
            .db
            .execute_op("admit_schedule_execution", &json!({ "task": task }))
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

        lock_unpoisoned(&self.schedule_state)
            .in_flight
            .insert(schedule_id.to_owned(), run_id.clone());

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
            lock_unpoisoned(&self.schedule_state)
                .in_flight
                .remove(schedule_id);
            return Err(err.message);
        }

        // Step 2: Launch via SupervisorBridgeClient if connected; fail closed if absent.
        let launch_result = match &self.supervisor_bridge {
            Some(bridge) => {
                let payload = json!({
                    "threadId": thread_id,
                    "projectId": task.get("projectId").cloned().unwrap_or(Value::Null),
                    "agentKind": task.get("agentKind").cloned().unwrap_or(json!("codex")),
                    "config": task.get("config").cloned().unwrap_or_else(|| json!({})),
                    "prompt": task.get("prompt").cloned().unwrap_or_else(|| json!("")),
                });
                bridge
                    .request("startThread", payload)
                    .map_err(|e| e.to_string())
            }
            None => Err("supervisor bridge is not configured".to_owned()),
        };

        let finished_at = format_iso_ms(now_ms());
        let (final_status, error_msg) = match &launch_result {
            Ok(_) => ("running", None),
            Err(err) => ("failed", Some(err.clone())),
        };
        let _ = self.db.execute_op(
            "update_schedule_run",
            &json!({
                "id": run_id,
                "patch": {
                    "status": final_status,
                    "completedAt": if final_status == "failed" { json!(finished_at) } else { Value::Null },
                    "error": error_msg,
                }
            }),
        );
        let _ = self.db.execute_op(
            "patch_schedule_runtime",
            &json!({
                "id": schedule_id,
                "patch": {
                    "lastRunAt": started_at,
                    "lastStatus": final_status,
                    "lastError": error_msg,
                    "nextRunAt": next_run_iso(task, now_ms()),
                    "updatedAt": finished_at,
                }
            }),
        );
        self.events.publish(json!({
            "type": "schedule-run-updated",
            "kind": "schedule-run-updated",
            "scheduleId": schedule_id,
            "runId": run_id,
            "threadId": thread_id,
            "status": final_status,
        }));
        lock_unpoisoned(&self.schedule_state)
            .in_flight
            .remove(schedule_id);
        match launch_result {
            Ok(_) => Ok(true),
            Err(err) => Err(err),
        }
    }

    /// Poll and reconcile enabled PR watches once, evaluating PR signals through
    /// `crate::managed_pr_watch::evaluate` and persisting status updates.
    pub fn tick_pr_watches_once(&self, _now_ms_val: u64) -> Result<PrWatchTickStats, String> {
        if self.shutdown.load(Ordering::SeqCst) {
            return Ok(PrWatchTickStats::default());
        }
        let doc = self.db.pr_watches()?;
        let Some(watches) = doc.get("prWatches").and_then(Value::as_array) else {
            return Ok(PrWatchTickStats::default());
        };
        let mut stats = PrWatchTickStats::default();
        for watch in watches {
            if self.shutdown.load(Ordering::SeqCst) {
                break;
            }
            stats.evaluated += 1;
            let enabled = watch
                .get("watchEnabled")
                .and_then(|v| v.as_bool().or_else(|| v.as_i64().map(|n| n != 0)))
                .unwrap_or(false);
            if !enabled {
                continue;
            }
            let Some(project_id) = watch.get("projectId").and_then(Value::as_str) else {
                continue;
            };
            let Some(pr_number) = watch.get("prNumber").and_then(Value::as_i64) else {
                continue;
            };
            let Some(bridge) = &self.supervisor_bridge else {
                continue;
            };
            let poll_res = bridge.request(
                "forgeGetPrDetails",
                json!({
                    "projectId": project_id,
                    "prNumber": pr_number,
                }),
            );
            let Ok(pr_details) = poll_res else {
                stats.errors += 1;
                continue;
            };
            if let Ok(eval) = crate::managed_pr_watch::evaluate(&pr_details) {
                let next_key = eval
                    .get("issueKey")
                    .or_else(|| eval.get("passiveBlockerKey"))
                    .and_then(Value::as_str);
                let prev_key = watch.get("lastCheckKey").and_then(Value::as_str);
                if next_key != prev_key {
                    let patch_res = self.db.execute_op(
                        "patch_pr_watch_runtime",
                        &json!({
                            "projectId": project_id,
                            "prNumber": pr_number,
                            "patch": {
                                "lastCheckKey": next_key,
                            }
                        }),
                    );
                    if patch_res.is_ok() {
                        stats.updated += 1;
                        self.events.publish(json!({
                            "type": "pr-watch-upserted",
                            "kind": "pr-watch-upserted",
                            "projectId": project_id,
                            "prNumber": pr_number,
                            "lastCheckKey": next_key,
                        }));
                    } else {
                        stats.errors += 1;
                    }
                }
            }
        }
        Ok(stats)
    }

    /// Run one bounded memory capture pass enforcing B4 limits:
    /// - max `MEMORY_CAPTURE_MAX_ROWS_PER_PASS` (500) rows per pass
    /// - max `MEMORY_CAPTURE_MAX_BYTES_PER_PASS` (2 MiB) bytes per pass
    /// - skips pre-opt-in threads and suppressed assistant text
    pub fn run_memory_capture_pass(&self, now_ms_val: u64) -> Result<MemoryCaptureStats, String> {
        if self.shutdown.load(Ordering::SeqCst) {
            return Ok(MemoryCaptureStats::default());
        }
        let settings_doc = self.db.settings()?;
        let memory_cfg = settings_doc
            .pointer("/settings/shared-settings/memory")
            .or_else(|| settings_doc.pointer("/settings/memory"))
            .cloned()
            .unwrap_or(Value::Null);
        let enabled = memory_cfg
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            && memory_cfg
                .get("learning")
                .and_then(Value::as_bool)
                .unwrap_or(false);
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
                    let _ = self
                        .db
                        .execute_op("delete_memory_spool", &json!({ "id": spool_id }));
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
            if self.shutdown.load(Ordering::SeqCst) {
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
                let _ = self.db.execute_op(
                    "set_memory_thread_state",
                    &json!({
                        "threadId": thread_id,
                        "cursor": cursor,
                        "expectedCursor": expected_cursor,
                        "updatedAt": updated_at,
                    }),
                );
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
                    let _ = self.db.execute_op(
                        "set_memory_thread_state",
                        &json!({
                            "threadId": thread_id,
                            "expectedCursor": expected_cursor,
                            "updatedAt": updated_at,
                            "nextAttemptAt": format_iso_ms(now_ms_val.saturating_add(MEMORY_RETRY_BACKOFF_MS)),
                        }),
                    );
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
        db: Arc<EmbeddedDb>,
        auth: Option<Arc<AuthStore>>,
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
        let handle = thread::Builder::new()
            .name("hostd-control".to_owned())
            .spawn(move || {
                serve_control_loop(
                    listener,
                    addr,
                    authority,
                    thread_secret,
                    config,
                    db,
                    auth,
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
    db: Arc<EmbeddedDb>,
    auth: Option<Arc<AuthStore>>,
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
        let db = Arc::clone(&db);
        let auth = auth.clone();
        let on_shutdown = on_shutdown.clone();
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
                    &db,
                    auth.as_deref(),
                    on_shutdown.as_ref(),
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
    db: &EmbeddedDb,
    auth: Option<&AuthStore>,
    on_shutdown: Option<&ShutdownCallback>,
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
    let Some(operation) = payload.get("operation").and_then(Value::as_str) else {
        write_control_status(&mut stream, 400);
        return;
    };
    if operation != "admin" && body.len() > HOST_CONTROL_MAX_REQUEST_BYTES {
        write_control_status(&mut stream, 400);
        return;
    }
    let request_id = payload
        .get("requestId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let owner_gen = payload
        .get("ownerGeneration")
        .and_then(Value::as_str)
        .unwrap_or("");
    let (outcome, trigger_shutdown) = if owner_gen != config.owner_generation {
        (
            json!({ "ok": false, "error": { "code": "generation-mismatch" } }),
            false,
        )
    } else {
        dispatch_control_operation(operation, &payload, config, db, auth)
    };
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

fn dispatch_control_operation(
    operation: &str,
    payload: &Value,
    config: &DurableConfig,
    db: &EmbeddedDb,
    auth: Option<&AuthStore>,
) -> (Value, bool) {
    match operation {
        "describe" => {
            let endpoint = match (&config.http_base_url, &config.ws_base_url) {
                (Some(http), Some(ws)) => json!({ "httpBaseUrl": http, "wsBaseUrl": ws }),
                _ => Value::Null,
            };
            (
                json!({
                    "ok": true,
                    "result": {
                        "profileNamespace": config.profile_namespace,
                        "dataRoot": config.base_dir.to_string_lossy(),
                        "mode": "headless",
                        "state": "ready",
                        "operations": ["describe", "pairing"],
                        "remoteProtocolVersion": crate::REMOTE_PROTOCOL_VERSION,
                        "endpoint": endpoint,
                        "capabilities": {
                            "ssh": false,
                            "browserPanel": false,
                            "chromeBridge": false,
                            "computerUse": false,
                            "nativeSecrets": false,
                            "portForward": true,
                            "autoUpdate": false,
                            "osNotifications": false
                        }
                    }
                }),
                false,
            )
        }
        "status" => (
            json!({
                "ok": true,
                "result": {
                    "state": "ready",
                    "admission": "admitted",
                    "endpoint": {
                        "httpBaseUrl": config.http_base_url,
                        "wsBaseUrl": config.ws_base_url,
                    },
                    "build": {
                        "version": config.app_version,
                        "helperVersion": crate::HELPER_VERSION,
                    },
                    "schemaVersion": db.schema_version(),
                }
            }),
            false,
        ),
        "pairing" => {
            let Some(auth) = auth else {
                return (
                    json!({ "ok": false, "error": { "code": "pairing_unavailable" } }),
                    false,
                );
            };
            let preset = payload
                .get("pairingPreset")
                .and_then(Value::as_str)
                .unwrap_or("operator");
            let scopes: Vec<String> = if preset == "viewer" {
                vec!["session:read".to_owned()]
            } else {
                OPERATOR_SCOPES.iter().map(|s| (*s).to_owned()).collect()
            };
            match auth.mint_pairing_with_options(
                PairingOptions {
                    scopes,
                    label: Some("Host control pairing".to_owned()),
                    ttl_ms: crate::auth::PAIRING_TTL_MS,
                    ephemeral: false,
                    session_ttl_ms: None,
                },
                false,
            ) {
                Ok((token, expires_at, _)) => (
                    json!({
                        "ok": true,
                        "result": {
                            "token": token,
                            "expiresAt": expires_at,
                        }
                    }),
                    false,
                ),
                Err(_) => (
                    json!({ "ok": false, "error": { "code": "pairing_failed" } }),
                    false,
                ),
            }
        }
        "shutdown" => (json!({ "ok": true, "result": { "stopping": true } }), true),
        "admin" => (
            json!({
                "ok": true,
                "result": {
                    "schemaVersion": db.schema_version(),
                    "ownerGeneration": config.owner_generation,
                }
            }),
            false,
        ),
        _ => (
            json!({ "ok": false, "error": { "code": "unsupported_operation" } }),
            false,
        ),
    }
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

fn spawn_loop(
    name: &str,
    svc: Arc<DurableServices>,
    interval: Duration,
    tick: impl Fn(&DurableServices) + Send + 'static,
) -> Result<JoinHandle<()>, String> {
    thread::Builder::new()
        .name(name.to_owned())
        .spawn(move || {
            while !svc.shutdown.load(Ordering::SeqCst) {
                tick(&svc);
                let deadline = Instant::now() + interval;
                while !svc.shutdown.load(Ordering::SeqCst) {
                    let now = Instant::now();
                    if now >= deadline {
                        break;
                    }
                    thread::park_timeout((deadline - now).min(Duration::from_millis(250)));
                }
            }
        })
        .map_err(|e| format!("failed to spawn {name}: {e}"))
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

fn format_iso_ms(epoch_ms: u64) -> String {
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

fn next_run_iso(task: &Value, now_ms_val: u64) -> Value {
    let rec = &task["recurrence"];
    let interval_ms = match rec.get("kind").and_then(Value::as_str) {
        Some("interval") => rec
            .get("everyMinutes")
            .and_then(Value::as_u64)
            .map(|m| m.max(1).saturating_mul(60_000)),
        Some("daily") => Some(86_400_000),
        Some("weekly") => Some(7 * 86_400_000),
        Some("once") => None,
        _ => Some(3_600_000),
    };
    match interval_ms {
        Some(ms) => json!(format_iso_ms(now_ms_val.saturating_add(ms))),
        None => Value::Null,
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;
    use crate::ownership::OwnerLease;

    fn test_services(dir: &Path) -> (Arc<DurableServices>, OwnerLease) {
        let lease = OwnerLease::acquire(dir).expect("acquire lease");
        let custody = lease.custody();
        let db = Arc::new(EmbeddedDb::open(&dir.join("state.sqlite")).expect("open db"));
        let events = Arc::new(EventBus::new());
        let svc = Arc::new(DurableServices::new(
            DurableConfig {
                base_dir: dir.to_path_buf(),
                host_id: "host-1".to_owned(),
                owner_generation: lease.generation().to_owned(),
                profile_namespace: "test".to_owned(),
                app_version: "1.0.0".to_owned(),
                http_base_url: Some("http://127.0.0.1:8080".to_owned()),
                ws_base_url: Some("ws://127.0.0.1:8080/ws".to_owned()),
            },
            custody,
            db,
            events,
        ));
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

    #[test]
    fn host_control_server_writes_discovery_and_authenticates_hmac() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, mut lease) = test_services(tmp.path());
        let addr = svc.start_host_control(None).expect("start control");
        let discovery_path = tmp.path().join(HOST_CONTROL_DISCOVERY_FILE);
        assert!(discovery_path.is_file());
        let discovery: Value =
            serde_json::from_slice(&std::fs::read(&discovery_path).expect("read discovery"))
                .expect("parse discovery");
        assert_eq!(discovery["formatVersion"], 1);
        assert_eq!(discovery["transport"]["port"], addr.port());
        let token = discovery["token"].as_str().expect("token");
        let secret = URL_SAFE_NO_PAD.decode(token).expect("decode token");

        let body = json!({
            "version": 2,
            "requestId": "req-1",
            "ownerGeneration": lease.generation(),
            "operation": "describe"
        })
        .to_string();
        let authority = format!("127.0.0.1:{}", addr.port());
        let issued_at = now_ms();
        let nonce_raw = [7u8; 32];
        let nonce = URL_SAFE_NO_PAD.encode(nonce_raw);
        let mac = compute_control_mac(
            &secret,
            "request",
            &json!(["POST", "/control", authority, issued_at, nonce]),
            body.as_bytes(),
        );
        let mut stream = TcpStream::connect(addr).expect("connect control");
        let req = format!(
            "POST /control HTTP/1.1\r\nHost: {authority}\r\nContent-Type: application/json\r\nAuthorization: Poracode-Control {issued_at}.{nonce}.{mac}\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(req.as_bytes()).expect("write request");
        let mut resp = String::new();
        stream.read_to_string(&mut resp).expect("read response");
        assert!(resp.starts_with("HTTP/1.1 200 OK"));
        assert!(resp.contains("\"ok\":true"));

        svc.shutdown();
        assert!(!discovery_path.exists());
        lease.release();
    }
}
