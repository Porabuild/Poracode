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

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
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

mod control;
mod forge_activity;
mod git_read;
mod git_state;
mod housekeeping;
mod memory_capture;
mod memory_model;
mod pr_watch;
mod recurrence;
mod schedule_completion;
mod schedule_input;
mod schedule_launch;
#[cfg(test)]
pub(crate) use schedule_launch::tests::launching;
mod schedule_permissions;
mod schedule_policy;
mod schedule_recovery;
mod schedule_service;
mod schedule_settlement;
mod schedule_timers;
mod schedule_turn;
mod schedules;
pub(crate) mod thread_titles;
pub(crate) use schedule_permissions::{agent_status, unrestricted_from};
pub(crate) use schedule_service::ScheduleError;

pub use control::*;
use forge_activity::spawn_forge_activity_observer;
pub use git_state::*;
use housekeeping::*;
use memory_capture::*;
use pr_watch::*;
use schedule_settlement::spawn_schedule_observer;
use schedules::*;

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
const PR_WATCH_TICK_INTERVAL: Duration = Duration::from_secs(60);
const MEMORY_TICK_INTERVAL: Duration = Duration::from_secs(20);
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
    pairing_links: Option<crate::desktop_remote_access::PairingLinks>,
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
    git_read: git_read::GitRead,
    memory_state: Mutex<MemoryLoopState>,
    memory_wakeup: Arc<(Mutex<u64>, Condvar)>,
    memory_dream: memory_model::DreamFlight,
    /// Bumped to give up on the Memory model runs in progress.
    memory_cancel_epoch: AtomicU64,
    schedule_state: Mutex<ScheduleLoopState>,
    schedule_tick: Mutex<()>,
    /// Held while a run's state changes; taken after `schedule_tick`.
    schedule_settle: Mutex<()>,
    schedule_observer_subscription: Mutex<Option<String>>,
    forge_activity_subscription: Mutex<Option<String>>,
    pr_watch_state: Mutex<PrWatchState>,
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
            git_read: git_read::GitRead::default(),
            memory_state: Mutex::new(MemoryLoopState::default()),
            memory_wakeup: Arc::new((Mutex::new(0), Condvar::new())),
            memory_dream: memory_model::DreamFlight::default(),
            memory_cancel_epoch: AtomicU64::new(0),
            schedule_state: Mutex::new(ScheduleLoopState::default()),
            schedule_tick: Mutex::new(()),
            schedule_settle: Mutex::new(()),
            schedule_observer_subscription: Mutex::new(None),
            forge_activity_subscription: Mutex::new(None),
            pr_watch_state: Mutex::new(PrWatchState::default()),
            shutdown: Arc::new(ShutdownSignal::new()),
            workers: Mutex::new(Vec::new()),
            control: Mutex::new(None),
            control_runtime: Arc::new(Mutex::new(ControlRuntimeState {
                changed: Arc::new(Condvar::new()),
                upgrade_configuration: None,
                state: initial_state.to_owned(),
                admission: initial_admission.to_owned(),
                endpoint: initial_endpoint,
                pairing_links: None,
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

    /// Word the pairing links of a standalone listener.
    pub fn set_pairing_links(&self, links: crate::desktop_remote_access::PairingLinks) {
        lock_unpoisoned(&self.control_runtime).pairing_links = Some(links.clone());
        if let Some(admin) = lock_unpoisoned(&self.admin_service).as_ref() {
            admin.set_pairing_links(links);
        }
    }

    /// Point administered pairing links at the desktop's HTTP listener.
    pub fn set_pairing_endpoints(&self, advertised: String, local: String) {
        if let Some(admin) = lock_unpoisoned(&self.admin_service).as_ref() {
            admin.set_pairing_endpoints(advertised, local);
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
        if let Some(links) = lock_unpoisoned(&self.control_runtime).pairing_links.clone() {
            admin.set_pairing_links(links);
        }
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

    /// Start background loops (schedule timer, PR watch reconcile, git read model,
    /// bounded memory capture).
    pub fn start_background_loops(self: &Arc<Self>) -> Result<(), String> {
        if self.shutdown.is_triggered() {
            return Err("durable services are shutting down".to_owned());
        }
        let mut workers = lock_unpoisoned(&self.workers);
        if !workers.is_empty() {
            return Ok(());
        }
        for repair in ["normalize_schedule_ids", "repair_project_paths"] {
            self.db
                .execute_op(repair, &json!({}))
                .map_err(|e| e.message)?;
        }
        self.recover_schedules()?;
        workers.push(spawn_schedule_observer(Arc::clone(self))?);
        workers.push(spawn_schedule_timer(Arc::clone(self))?);
        workers.push(spawn_pr_watch_loop(Arc::clone(self))?);
        workers.push(spawn_forge_activity_observer(Arc::clone(self))?);
        workers.extend(git_read::spawn_git_read(self)?);
        workers.push(spawn_memory_capture_loop(Arc::clone(self))?);
        workers.push(spawn_housekeeping(Arc::clone(self))?);
        workers.push(spawn_project_icons(Arc::clone(self))?);
        Ok(())
    }

    /// Stop background loops and shut down `HostControlServer`, removing `host-control.json`.
    pub fn shutdown(&self) {
        self.shutdown.trigger();
        self.cancel_memory_models();
        {
            let _revision = lock_unpoisoned(&self.memory_wakeup.0);
            self.memory_wakeup.1.notify_all();
        }
        self.db.wake_schedules();
        self.db.wake_pr_watches();
        self.db.wake_projects();
        self.git_read.stop(&self.events);
        if let Some(id) = lock_unpoisoned(&self.schedule_observer_subscription).take() {
            self.events.unsubscribe(&id);
        }
        if let Some(id) = lock_unpoisoned(&self.forge_activity_subscription).take() {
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
        self.interrupt_active_schedule_runs();
        self.retry_unsaved_schedule_runs();
        if let Some(mut control) = lock_unpoisoned(&self.control).take() {
            control.stop();
        }
    }
}

impl Drop for DurableServices {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn spawn_project_icons(svc: Arc<DurableServices>) -> Result<JoinHandle<()>, String> {
    std::thread::Builder::new()
        .name("project-icons".to_owned())
        .spawn(move || {
            crate::project_icons::watch(&svc.db, &svc.events, &|| svc.shutdown.is_triggered());
        })
        .map_err(|error| format!("could not start project icon discovery: {error}"))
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

#[cfg(test)]
pub(crate) mod tests;
