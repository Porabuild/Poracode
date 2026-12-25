//! Supervisor child launcher, `SupervisorBridgeClient` relay, checkpoint revert
//! coordinator, and 50 ms coalesced `native-thread-activity` projection.
//!
//! During Phase 5, `poracode-hostd` spawns and supervises Node's `supervisor.cjs`
//! child process, passes it a private framed-IPC bootstrap over stdin (mirroring
//! `src/shared/ipc/transport/supervisorChannel.ts`), bridges it into
//! [`SupervisorBridgeClient`], forwards `call-supervisor` and `revert-checkpoint`
//! requests, coalesces `thread-state` / `thread-exited` events into
//! `native-thread-activity` batches every 50 ms (mirroring
//! `src/backend/nativeThreadActivity.ts`), emits `supervisor-reset` on crash or
//! restart, and performs a bounded `clean_shutdown()` on `dispose`.

use crate::socket::PrivateClone as _;
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::fmt;
use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard, Weak};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use poracode_framing::{FRAME_KIND_PTY_OUTPUT, Frame, FrameDecoder, FrameLimit, encode_json_frame};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::db::EmbeddedDb;
use crate::desktop_ipc::protocol::{
    BackendHostOutboundMessage, DesktopIpcSender, FRAMED_IPC_MAX_FRAME_BYTES,
    FRAMED_IPC_PROTOCOL_VERSION, FRAMED_IPC_ROLE_HOST, FRAMED_IPC_ROLE_SUPERVISOR,
    NativeThreadActivityChange, RevertCheckpointHostCall, SupervisorInitConfig, SupervisorRequest,
    session_tokens_match,
};
use crate::events::EventBus;
use crate::native_supervisor::NativeSupervisor;
use crate::supervisor_bridge::{
    SupervisorBridgeAddress, SupervisorBridgeClient, SupervisorBridgeError,
};

/// Flush cadence for coalesced activity deltas (`NATIVE_THREAD_ACTIVITY_FLUSH_INTERVAL_MS`).
pub const NATIVE_THREAD_ACTIVITY_FLUSH_INTERVAL_MS: u64 = 50;

/// Hard cap on changes carried by one `native-thread-activity` message
/// (`NATIVE_THREAD_ACTIVITY_MAX_CHANGES_PER_MESSAGE`).
pub const NATIVE_THREAD_ACTIVITY_MAX_CHANGES_PER_MESSAGE: usize = 512;

const FRAME_LIMIT: FrameLimit = FrameLimit::new(FRAMED_IPC_MAX_FRAME_BYTES);
const IO_THREAD_STACK_BYTES: usize = 512 * 1024;
const BRIDGE_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const READ_POLL: Duration = Duration::from_millis(50);
const RELAY_WRITE_TIMEOUT: Duration = Duration::from_secs(5);
#[cfg(unix)]
const CHILD_GRACE_MS: u64 = 5_000;

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

type ThreadLocks = Mutex<HashMap<String, Weak<Mutex<()>>>>;

struct ThreadLock<'a> {
    locks: &'a ThreadLocks,
    id: String,
    lock: Option<Arc<Mutex<()>>>,
}

impl<'a> ThreadLock<'a> {
    fn new(locks: &'a ThreadLocks, id: &str) -> Self {
        let mut entries = lock_unpoisoned(locks);
        let lock = entries.get(id).and_then(Weak::upgrade).unwrap_or_else(|| {
            let lock = Arc::new(Mutex::new(()));
            entries.insert(id.to_owned(), Arc::downgrade(&lock));
            lock
        });
        Self {
            locks,
            id: id.to_owned(),
            lock: Some(lock),
        }
    }

    fn guard(&self) -> MutexGuard<'_, ()> {
        match self.lock.as_deref() {
            Some(lock) => lock_unpoisoned(lock),
            None => unreachable!(),
        }
    }
}

impl Drop for ThreadLock<'_> {
    fn drop(&mut self) {
        let mut entries = lock_unpoisoned(self.locks);
        drop(self.lock.take());
        if entries
            .get(&self.id)
            .is_some_and(|lock| lock.strong_count() == 0)
        {
            entries.remove(&self.id);
        }
    }
}

/// Coalesces `thread-state` / `thread-exited` events per thread with
/// last-writer-wins semantics and flushes bounded batches every 50 ms.
///
/// Mirrors `NativeThreadActivityProjection` in `src/backend/nativeThreadActivity.ts`.
pub struct NativeThreadActivityProjection {
    inner: Arc<ActivityInner>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

struct ActivityState {
    pending: HashMap<String, bool>,
    order: VecDeque<String>,
    next_flush_at: Option<Instant>,
    disposed: bool,
}

struct ActivityInner {
    state: Mutex<ActivityState>,
    emit_lock: Mutex<()>,
    wake: Condvar,
    flush_interval: Duration,
    max_changes_per_message: usize,
    emit: Box<dyn Fn(Vec<NativeThreadActivityChange>) + Send + Sync>,
}

impl NativeThreadActivityProjection {
    /// Create a projection with the production 50 ms cadence and 512-entry cap.
    pub fn new<F>(emit: F) -> Self
    where
        F: Fn(Vec<NativeThreadActivityChange>) + Send + Sync + 'static,
    {
        Self::with_config(
            emit,
            Duration::from_millis(NATIVE_THREAD_ACTIVITY_FLUSH_INTERVAL_MS),
            NATIVE_THREAD_ACTIVITY_MAX_CHANGES_PER_MESSAGE,
        )
    }

    /// Create a projection with custom cadence and batch cap (useful for tests).
    pub fn with_config<F>(emit: F, flush_interval: Duration, max_changes_per_message: usize) -> Self
    where
        F: Fn(Vec<NativeThreadActivityChange>) + Send + Sync + 'static,
    {
        let inner = Arc::new(ActivityInner {
            state: Mutex::new(ActivityState {
                pending: HashMap::new(),
                order: VecDeque::new(),
                next_flush_at: None,
                disposed: false,
            }),
            emit_lock: Mutex::new(()),
            wake: Condvar::new(),
            flush_interval,
            max_changes_per_message: max_changes_per_message.max(1),
            emit: Box::new(emit),
        });
        let thread_inner = Arc::clone(&inner);
        let worker = thread::Builder::new()
            .name("hostd-thread-activity".to_owned())
            .stack_size(IO_THREAD_STACK_BYTES)
            .spawn(move || activity_timer_loop(&thread_inner))
            .ok();
        Self {
            inner,
            worker: Mutex::new(worker),
        }
    }

    /// Observe one supervisor push event (`thread-state` or `thread-exited`).
    pub fn observe_event(&self, event: &Value) {
        let Some(event_type) = event.get("type").and_then(Value::as_str) else {
            return;
        };
        let Some(thread_id) = event.get("threadId").and_then(Value::as_str) else {
            return;
        };
        if thread_id.is_empty() {
            return;
        }
        match event_type {
            "thread-state" => {
                let status = event.get("status").and_then(Value::as_str).unwrap_or("");
                let active = matches!(status, "working" | "launching");
                self.record(thread_id, active);
            }
            "thread-exited" => {
                self.record(thread_id, false);
            }
            _ => {}
        }
    }

    /// Record a direct thread activity transition.
    pub fn record(&self, thread_id: &str, active: bool) {
        let mut state = lock_unpoisoned(&self.inner.state);
        if state.disposed {
            return;
        }
        if state.pending.get(thread_id) == Some(&active) {
            return;
        }
        if !state.pending.contains_key(thread_id) {
            state.order.push_back(thread_id.to_owned());
        }
        state.pending.insert(thread_id.to_owned(), active);
        if state.next_flush_at.is_none() {
            state.next_flush_at = Some(Instant::now() + self.inner.flush_interval);
            self.inner.wake.notify_all();
        }
    }

    /// Flush up to `max_changes_per_message` pending entries immediately.
    ///
    /// Returns the number of changes emitted.
    pub fn flush_now(&self) -> usize {
        flush_once(&self.inner)
    }

    /// Number of pending coalesced thread transitions.
    pub fn pending_len(&self) -> usize {
        lock_unpoisoned(&self.inner.state).pending.len()
    }

    /// Stop the background flush timer and discard pending transitions. Idempotent.
    pub fn dispose(&self) {
        {
            let mut state = lock_unpoisoned(&self.inner.state);
            if state.disposed {
                return;
            }
            state.disposed = true;
            state.pending.clear();
            state.order.clear();
            state.next_flush_at = None;
            self.inner.wake.notify_all();
        }
        if let Some(handle) = lock_unpoisoned(&self.worker).take() {
            let _ = handle.join();
        }
    }
}

impl Drop for NativeThreadActivityProjection {
    fn drop(&mut self) {
        self.dispose();
    }
}

fn flush_once(inner: &ActivityInner) -> usize {
    // Serialize pop + emit so a concurrent `flush_now()` and timer wakeup can
    // never deliver an older batch after a newer remainder batch.
    let _emit_guard = lock_unpoisoned(&inner.emit_lock);
    let changes = {
        let mut state = lock_unpoisoned(&inner.state);
        if state.disposed || state.pending.is_empty() {
            state.next_flush_at = None;
            return 0;
        }
        state.next_flush_at = None;
        let mut batch = Vec::with_capacity(state.pending.len().min(inner.max_changes_per_message));
        while batch.len() < inner.max_changes_per_message {
            let Some(thread_id) = state.order.pop_front() else {
                break;
            };
            if let Some(active) = state.pending.remove(&thread_id) {
                batch.push(NativeThreadActivityChange { thread_id, active });
            }
        }
        if !state.pending.is_empty() {
            state.next_flush_at = Some(Instant::now());
            inner.wake.notify_all();
        }
        batch
    };
    let count = changes.len();
    if count > 0 {
        (inner.emit)(changes);
    }
    count
}

fn activity_timer_loop(inner: &ActivityInner) {
    loop {
        let should_flush = {
            let mut state = lock_unpoisoned(&inner.state);
            loop {
                if state.disposed {
                    return;
                }
                match state.next_flush_at {
                    None => {
                        state = inner
                            .wake
                            .wait(state)
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                    }
                    Some(deadline) => {
                        let now = Instant::now();
                        if now >= deadline {
                            break true;
                        }
                        let (next_state, _) = inner
                            .wake
                            .wait_timeout(state, deadline.saturating_duration_since(now))
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        state = next_state;
                    }
                }
            }
        };
        if should_flush {
            let _ = flush_once(inner);
        }
    }
}

/// Configuration required to spawn Node's `supervisor.cjs` during Phase 5.
#[derive(Clone, Debug)]
pub struct SupervisorLaunchConfig {
    pub executable: PathBuf,
    pub electron_run_as_node: bool,
    pub supervisor_path: PathBuf,
    pub base_dir: PathBuf,
    pub executor_state_dir: Option<PathBuf>,
    pub app_version: String,
    pub is_dev: bool,
    pub wsl_helpers_dir: PathBuf,
    pub bundled_skills_dir: Option<PathBuf>,
    pub bundled_plugins_dir: Option<PathBuf>,
    pub secret_storage_key: String,
    pub prefer_ui_responsiveness: bool,
    pub cwd: Option<PathBuf>,
    pub extra_env: BTreeMap<String, String>,
}

impl SupervisorLaunchConfig {
    /// Construct launch configuration from an `initialize` payload.
    pub fn from_init(
        executable: PathBuf,
        electron_run_as_node: bool,
        base_dir: PathBuf,
        init: &SupervisorInitConfig,
    ) -> Self {
        Self {
            executable,
            electron_run_as_node,
            supervisor_path: PathBuf::from(&init.supervisor_path),
            base_dir,
            executor_state_dir: None,
            app_version: init.app_version.clone(),
            is_dev: init.is_dev,
            wsl_helpers_dir: PathBuf::from(&init.wsl_helpers_dir),
            bundled_skills_dir: init.bundled_skills_dir.as_deref().map(PathBuf::from),
            bundled_plugins_dir: init.bundled_plugins_dir.as_deref().map(PathBuf::from),
            secret_storage_key: init.secret_storage_key.clone(),
            prefer_ui_responsiveness: init.prefer_ui_responsiveness.unwrap_or(false),
            cwd: None,
            extra_env: BTreeMap::new(),
        }
    }
}

/// Errors produced by [`SupervisorLauncher`].
#[derive(Debug)]
pub enum SupervisorLauncherError {
    Disposed,
    NotConfigured(String),
    NotRunning(String),
    Launch(String),
    Bridge(SupervisorBridgeError),
    CheckpointRefused { reason: String, message: String },
    Database(String),
}

impl fmt::Display for SupervisorLauncherError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Disposed => write!(f, "Supervisor launcher is disposed."),
            Self::NotConfigured(msg) => write!(f, "{msg}"),
            Self::NotRunning(msg) => write!(f, "{msg}"),
            Self::Launch(msg) => write!(f, "Supervisor launch failed: {msg}"),
            Self::Bridge(err) => write!(f, "{err}"),
            Self::CheckpointRefused { message, .. } => write!(f, "{message}"),
            Self::Database(msg) => write!(f, "{msg}"),
        }
    }
}

impl std::error::Error for SupervisorLauncherError {}

impl From<SupervisorBridgeError> for SupervisorLauncherError {
    fn from(error: SupervisorBridgeError) -> Self {
        Self::Bridge(error)
    }
}

struct RelayShutdown {
    flag: AtomicBool,
    #[cfg(windows)]
    wake: crate::desktop_ipc::protocol::ReadWake,
}

impl RelayShutdown {
    fn new() -> io::Result<Self> {
        Ok(Self {
            flag: AtomicBool::new(false),
            #[cfg(windows)]
            wake: crate::desktop_ipc::protocol::ReadWake::new()?,
        })
    }

    fn stop(&self) {
        self.flag.store(true, Ordering::SeqCst);
        #[cfg(windows)]
        self.wake.wake();
    }
}

struct ActiveSupervisor {
    client: Arc<SupervisorBridgeClient>,
    intentional_stop: Arc<AtomicBool>,
    child: Mutex<Option<Child>>,
    relay_shutdown: Option<Arc<RelayShutdown>>,
    relay_handle: Mutex<Option<JoinHandle<()>>>,
    event_pump_handle: Mutex<Option<JoinHandle<()>>>,
}

impl ActiveSupervisor {
    fn stop_and_join(&self) {
        self.intentional_stop.store(true, Ordering::SeqCst);
        if let Some(shutdown) = &self.relay_shutdown {
            shutdown.stop();
        }
        let _ = self.client.close();
        if let Some(mut child) = lock_unpoisoned(&self.child).take() {
            terminate_child(&mut child);
        }
        if let Some(handle) = lock_unpoisoned(&self.relay_handle).take() {
            let _ = handle.join();
        }
        if let Some(handle) = lock_unpoisoned(&self.event_pump_handle).take() {
            let _ = handle.join();
        }
    }
}

fn terminate_child(child: &mut Child) {
    if let Ok(Some(_)) = child.try_wait() {
        return;
    }
    #[cfg(unix)]
    {
        let pid = child.id();
        // SAFETY: `child` has not been reaped yet (`try_wait` returned `Ok(None)`),
        // so `pid` is guaranteed to identify our live child process.
        unsafe {
            libc::kill(pid as libc::pid_t, libc::SIGTERM);
        }
        let deadline = Instant::now() + Duration::from_millis(CHILD_GRACE_MS);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = child.try_wait() {
                return;
            }
            thread::sleep(Duration::from_millis(25));
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// Manages the Phase 5 `supervisor.cjs` child process, its [`SupervisorBridgeClient`]
/// connection, push-event pump, 50 ms [`NativeThreadActivityProjection`], and
/// compound checkpoint reverts.
pub struct SupervisorLauncher {
    config: Mutex<Option<SupervisorLaunchConfig>>,
    active: Mutex<Option<Arc<ActiveSupervisor>>>,
    native: Mutex<Option<Arc<NativeSupervisor>>>,
    native_started: AtomicBool,
    lifecycle_lock: Mutex<()>,
    events: Arc<EventBus>,
    outbound_sender: Arc<Mutex<Option<DesktopIpcSender>>>,
    on_reset: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    activity: Arc<NativeThreadActivityProjection>,
    disposed: AtomicBool,
}

impl SupervisorLauncher {
    /// Create a new launcher wired to `events` and an outbound [`DesktopIpcSender`].
    pub fn new(events: Arc<EventBus>, sender: Option<DesktopIpcSender>) -> Self {
        let sender_slot = Arc::new(Mutex::new(sender));
        let emit_slot = Arc::clone(&sender_slot);
        let activity = Arc::new(NativeThreadActivityProjection::new(move |changes| {
            let maybe_sender = lock_unpoisoned(&emit_slot).clone();
            if let Some(sender) = maybe_sender {
                let _ = sender.send(&BackendHostOutboundMessage::NativeThreadActivity { changes });
            }
        }));
        Self {
            config: Mutex::new(None),
            active: Mutex::new(None),
            native: Mutex::new(None),
            native_started: AtomicBool::new(false),
            lifecycle_lock: Mutex::new(()),
            events,
            outbound_sender: sender_slot,
            on_reset: Mutex::new(None),
            activity,
            disposed: AtomicBool::new(false),
        }
    }

    /// Attach the embedded native Rust supervisor (Phase 6a).
    pub fn with_native(self, native: Arc<NativeSupervisor>) -> Self {
        *lock_unpoisoned(&self.native) = Some(native);
        self
    }

    /// Set or replace the embedded native Rust supervisor at runtime.
    pub fn set_native(&self, native: Option<Arc<NativeSupervisor>>) {
        *lock_unpoisoned(&self.native) = native;
    }

    /// Borrow the embedded native Rust supervisor if configured.
    pub fn native_supervisor(&self) -> Option<Arc<NativeSupervisor>> {
        lock_unpoisoned(&self.native).clone()
    }

    /// Update the outbound `DesktopIpcSender` used for activity and reset frames.
    pub fn set_outbound_sender(&self, sender: Option<DesktopIpcSender>) {
        *lock_unpoisoned(&self.outbound_sender) = sender;
    }

    /// Register a callback invoked whenever the supervisor resets unexpectedly.
    pub fn set_on_reset<F>(&self, callback: F)
    where
        F: Fn() + Send + Sync + 'static,
    {
        *lock_unpoisoned(&self.on_reset) = Some(Arc::new(callback));
    }

    /// Store or update the [`SupervisorLaunchConfig`] (called during `initialize`).
    pub fn configure(&self, config: SupervisorLaunchConfig) {
        *lock_unpoisoned(&self.config) = Some(config);
    }

    /// Direct access to the coalesced [`NativeThreadActivityProjection`].
    pub fn activity_projection(&self) -> &Arc<NativeThreadActivityProjection> {
        &self.activity
    }

    /// Whether the native supervisor or a bridge child is currently running.
    pub fn is_running(&self) -> bool {
        (self.native_started.load(Ordering::SeqCst) && lock_unpoisoned(&self.native).is_some())
            || lock_unpoisoned(&self.active)
                .as_ref()
                .is_some_and(|active| !active.client.is_closed())
    }

    /// Current [`SupervisorBridgeClient`] if connected.
    pub fn current_client(&self) -> Option<Arc<SupervisorBridgeClient>> {
        lock_unpoisoned(&self.active)
            .as_ref()
            .filter(|active| !active.client.is_closed())
            .map(|active| Arc::clone(&active.client))
    }

    /// Attach an already-connected [`SupervisorBridgeClient`] (for tests or Phase 6).
    pub fn attach_existing_bridge(
        &self,
        client: Arc<SupervisorBridgeClient>,
    ) -> Result<(), SupervisorLauncherError> {
        if self.disposed.load(Ordering::SeqCst) {
            return Err(SupervisorLauncherError::Disposed);
        }
        let _guard = lock_unpoisoned(&self.lifecycle_lock);
        if let Some(prev) = lock_unpoisoned(&self.active).take() {
            prev.stop_and_join();
        }
        let intentional_stop = Arc::new(AtomicBool::new(false));

        let pump = self.spawn_event_pump(Arc::clone(&client), Arc::clone(&intentional_stop))?;
        let active = Arc::new(ActiveSupervisor {
            client,
            intentional_stop,
            child: Mutex::new(None),
            relay_shutdown: None,
            relay_handle: Mutex::new(None),
            event_pump_handle: Mutex::new(Some(pump)),
        });
        *lock_unpoisoned(&self.active) = Some(active);
        Ok(())
    }

    /// Idempotently mark the supervisor ready. When [`NativeSupervisor`] is
    /// attached (Phase 6a), startup completes natively with zero idle Node
    /// processes; unmigrated Phase 6b RPCs lazily launch the Node bridge on
    /// demand if configured.
    pub fn start(
        &self,
        extra_env: BTreeMap<String, String>,
    ) -> Result<(), SupervisorLauncherError> {
        if self.disposed.load(Ordering::SeqCst) {
            return Err(SupervisorLauncherError::Disposed);
        }
        let _guard = lock_unpoisoned(&self.lifecycle_lock);
        if let Some(native) = self.native_supervisor() {
            if !extra_env.is_empty() {
                native.merge_extra_env(&extra_env);
                if let Some(cfg) = lock_unpoisoned(&self.config).as_mut() {
                    for (k, v) in &extra_env {
                        cfg.extra_env.insert(k.clone(), v.clone());
                    }
                }
            }
            native.set_extra_env(&extra_env);
            self.native_started.store(true, Ordering::SeqCst);
            return Ok(());
        }
        if self.is_running() {
            return Ok(());
        }
        self.spawn_locked(extra_env)
    }

    /// Stop any lazily spawned supervisor bridge; when [`NativeSupervisor`] is
    /// absent, launch a fresh `supervisor.cjs` generation immediately.
    pub fn restart(
        &self,
        extra_env: BTreeMap<String, String>,
    ) -> Result<(), SupervisorLauncherError> {
        if self.disposed.load(Ordering::SeqCst) {
            return Err(SupervisorLauncherError::Disposed);
        }
        let _guard = lock_unpoisoned(&self.lifecycle_lock);
        if let Some(prev) = lock_unpoisoned(&self.active).take() {
            prev.stop_and_join();
        }
        self.emit_supervisor_reset();
        if let Some(native) = self.native_supervisor() {
            native.reset_sessions();
            if !extra_env.is_empty() {
                native.merge_extra_env(&extra_env);
                if let Some(cfg) = lock_unpoisoned(&self.config).as_mut() {
                    for (k, v) in &extra_env {
                        cfg.extra_env.insert(k.clone(), v.clone());
                    }
                }
            }
            native.set_extra_env(&extra_env);
            native.reset_computer_use_turns();
            self.native_started.store(true, Ordering::SeqCst);
            return Ok(());
        }
        self.spawn_locked(extra_env)
    }

    fn spawn_locked(
        &self,
        extra_env: BTreeMap<String, String>,
    ) -> Result<(), SupervisorLauncherError> {
        let mut cfg = lock_unpoisoned(&self.config).clone().ok_or_else(|| {
            SupervisorLauncherError::NotConfigured(
                "Supervisor launch configuration has not been initialized.".to_owned(),
            )
        })?;
        for (k, v) in extra_env {
            cfg.extra_env.insert(k, v);
        }
        *lock_unpoisoned(&self.config) = Some(cfg.clone());

        let (child, client, relay_shutdown, relay_handle) = spawn_node_supervisor(&cfg)?;
        let intentional_stop = Arc::new(AtomicBool::new(false));
        let event_pump =
            self.spawn_event_pump(Arc::clone(&client), Arc::clone(&intentional_stop))?;
        let active = Arc::new(ActiveSupervisor {
            client,
            intentional_stop,
            child: Mutex::new(Some(child)),
            relay_shutdown: Some(relay_shutdown),
            relay_handle: Mutex::new(Some(relay_handle)),
            event_pump_handle: Mutex::new(Some(event_pump)),
        });
        *lock_unpoisoned(&self.active) = Some(active);
        Ok(())
    }

    fn spawn_event_pump(
        &self,
        client: Arc<SupervisorBridgeClient>,
        intentional_stop: Arc<AtomicBool>,
    ) -> Result<JoinHandle<()>, SupervisorLauncherError> {
        let receiver = client.take_event_receiver().ok_or_else(|| {
            SupervisorLauncherError::Launch("supervisor bridge event receiver unavailable".into())
        })?;
        let events = Arc::clone(&self.events);
        let activity = Arc::clone(&self.activity);
        let outbound_sender = Arc::clone(&self.outbound_sender);
        let on_reset = lock_unpoisoned(&self.on_reset).clone();

        thread::Builder::new()
            .name("hostd-desktop-supervisor-events".to_owned())
            .stack_size(IO_THREAD_STACK_BYTES)
            .spawn(move || {
                for event in receiver {
                    activity.observe_event(&event);
                    events.publish(event);
                }
                if !intentional_stop.load(Ordering::SeqCst) {
                    if let Some(cb) = on_reset {
                        cb();
                    }
                    if let Some(sender) = lock_unpoisoned(&outbound_sender).clone() {
                        let _ = sender.send(&BackendHostOutboundMessage::SupervisorReset);
                    }
                }
            })
            .map_err(|e| SupervisorLauncherError::Launch(e.to_string()))
    }

    fn emit_supervisor_reset(&self) {
        if let Some(cb) = lock_unpoisoned(&self.on_reset).clone() {
            cb();
        }
        if let Some(sender) = lock_unpoisoned(&self.outbound_sender).clone() {
            let _ = sender.send(&BackendHostOutboundMessage::SupervisorReset);
        }
    }

    fn ensure_client(&self) -> Result<Arc<SupervisorBridgeClient>, SupervisorLauncherError> {
        if let Some(client) = self.current_client() {
            return Ok(client);
        }
        if lock_unpoisoned(&self.native).is_some() {
            return Err(SupervisorLauncherError::NotRunning(
                "Native supervisor is active; legacy Node supervisor.cjs bridge is retired."
                    .to_owned(),
            ));
        }
        if lock_unpoisoned(&self.config).is_some() {
            let _guard = lock_unpoisoned(&self.lifecycle_lock);
            if let Some(client) = self.current_client() {
                return Ok(client);
            }
            self.spawn_locked(BTreeMap::new())?;
            if let Some(client) = self.current_client() {
                return Ok(client);
            }
        }
        Err(SupervisorLauncherError::NotRunning(
            "Supervisor is not running.".to_owned(),
        ))
    }

    /// Forward a `call-supervisor` request through [`NativeSupervisor`]. If an
    /// explicit bridge client was attached (e.g. test fixtures), unhandled
    /// methods fall back to that attached client; otherwise returns an unknown
    /// procedure error without ever spawning `supervisor.cjs`.
    pub fn call_supervisor(
        &self,
        request: &SupervisorRequest,
    ) -> Result<Value, SupervisorLauncherError> {
        if self.disposed.load(Ordering::SeqCst) {
            return Err(SupervisorLauncherError::Disposed);
        }
        let thread_lock = ThreadProcedureLock::new(&request.type_, &request.payload);
        let _thread_guard = thread_lock.as_ref().map(ThreadProcedureLock::guard);
        if let Some(native) = self.native_supervisor() {
            if let Some(outcome) = native.try_dispatch(&request.type_, &request.payload) {
                return outcome.map_err(|msg| {
                    SupervisorLauncherError::Bridge(SupervisorBridgeError::Reply(msg))
                });
            }
            if let Some(client) = self.current_client() {
                return client
                    .request(&request.type_, request.payload.clone())
                    .map_err(SupervisorLauncherError::from);
            }
            return Err(SupervisorLauncherError::Bridge(
                SupervisorBridgeError::Reply(format!(
                    "Unknown supervisor procedure: {}",
                    request.type_
                )),
            ));
        }
        let client = self.ensure_client()?;
        client
            .request(&request.type_, request.payload.clone())
            .map_err(SupervisorLauncherError::from)
    }

    /// Execute the backend-owned compound checkpoint revert against `db` and
    /// `SupervisorBridgeClient`, publishing `runtime.truncated` on `EventBus`.
    pub fn revert_checkpoint(
        &self,
        db: &EmbeddedDb,
        input: &RevertCheckpointHostCall,
    ) -> Result<Value, SupervisorLauncherError> {
        if self.disposed.load(Ordering::SeqCst) {
            return Err(SupervisorLauncherError::Disposed);
        }
        let thread_lock = ThreadLock::new(&THREAD_LOCKS, &input.thread_id);
        let _thread_guard = thread_lock.guard();
        let native = lock_unpoisoned(&self.native).clone();
        execute_checkpoint_revert_with_bridge(
            db,
            &self.events,
            native.as_deref(),
            |method, payload| {
                self.ensure_client()
                    .map_err(|e| SupervisorBridgeError::Closed(e.to_string()))?
                    .request(method, payload)
            },
            input,
        )
    }

    /// Cleanly stop the supervisor child, close the bridge, and dispose the
    /// activity coalescer. Idempotent.
    pub fn clean_shutdown(&self) {
        self.disposed.store(true, Ordering::SeqCst);
        self.native_started.store(false, Ordering::SeqCst);
        let _guard = lock_unpoisoned(&self.lifecycle_lock);
        if let Some(active) = lock_unpoisoned(&self.active).take() {
            active.stop_and_join();
        }
        if let Some(native) = self.native_supervisor() {
            native.clean_shutdown();
        }
        self.activity.dispose();
    }
}

/// Desktop and Remote-v3 callers share one lock per thread, so a revert from
/// one client cannot overlap a revert or a send from any other.
static THREAD_LOCKS: LazyLock<ThreadLocks> = LazyLock::new(Default::default);

/// Held around a procedure that must not overlap another on the same thread.
pub(crate) struct ThreadProcedureLock(ThreadLock<'static>);

impl ThreadProcedureLock {
    /// `None` when the procedure does not need the thread to itself.
    pub(crate) fn new(method: &str, payload: &Value) -> Option<Self> {
        if !is_thread_exclusive_procedure(method) {
            return None;
        }
        let thread_id = payload
            .get("threadId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())?;
        Some(Self(ThreadLock::new(&THREAD_LOCKS, thread_id)))
    }

    pub(crate) fn guard(&self) -> MutexGuard<'_, ()> {
        self.0.guard()
    }
}

/// Execute a backend-owned compound checkpoint revert from Remote-v3 HTTP
/// using the native supervisor first and `supervisor_bridge` if present.
pub(crate) fn execute_checkpoint_revert_http(
    db: &EmbeddedDb,
    events: &EventBus,
    native: Option<&NativeSupervisor>,
    bridge: Option<&SupervisorBridgeClient>,
    input: &RevertCheckpointHostCall,
) -> Result<Value, SupervisorLauncherError> {
    let thread_lock = ThreadLock::new(&THREAD_LOCKS, &input.thread_id);
    let _thread_guard = thread_lock.guard();
    execute_checkpoint_revert_with_bridge(
        db,
        events,
        native,
        |method, payload| {
            let client = bridge.ok_or_else(|| {
                SupervisorBridgeError::Closed("The supervisor bridge is not configured.".to_owned())
            })?;
            client.request(method, payload)
        },
        input,
    )
}

fn execute_checkpoint_revert_with_bridge<F>(
    db: &EmbeddedDb,
    events: &EventBus,
    native: Option<&NativeSupervisor>,
    call_bridge: F,
    input: &RevertCheckpointHostCall,
) -> Result<Value, SupervisorLauncherError>
where
    F: Fn(&str, Value) -> Result<Value, SupervisorBridgeError>,
{
    let context = read_checkpoint_context(db, input)?;
    // Refuse before the provider rollback and the file restore: finishing
    // would refuse too, but only after both had already happened.
    if context["inherited"] == true {
        return Err(inherited_history_refusal());
    }
    if matches!(
        context["thread"]["status"].as_str(),
        Some("working" | "launching")
    ) {
        return Err(active_turn_refusal(input));
    }
    let project_location = checkpoint_files_location(&context);
    let thread_config = context
        .get("thread")
        .and_then(|t| t.get("config"))
        .filter(|v| !v.is_null())
        .cloned();

    refuse_blocked_files(db, native, input, project_location.as_ref())?;
    let claim = db
        .execute_op(
            "begin_checkpoint_revert",
            &json!({
                "operationKey": input.operation_key,
                "threadId": input.thread_id,
                "checkpointItemId": input.checkpoint_item_id,
                "projectLocationJson": project_location.as_ref().map(|v| v.to_string()),
                "configJson": thread_config.as_ref().map(|v| v.to_string()),
            }),
        )
        .map_err(|e| SupervisorLauncherError::Database(e.message))?;

    if claim.get("kind").and_then(Value::as_str) == Some("missing") {
        return Ok(json!({
            "outcome": "noop",
            "replayed": false,
            "numTurns": 0,
            "providerPhase": "skipped_missing_checkpoint",
            "filesPhase": "skipped_missing_checkpoint",
            "truncatePhase": "noop",
            "removedCompletedTurnAnchors": [],
        }));
    }

    let mut step = claim
        .get("step")
        .and_then(Value::as_str)
        .unwrap_or("finish")
        .to_owned();
    let mut row = claim.get("row").cloned().unwrap_or(Value::Null);
    let mut files_refusal = None;

    while step != "finish" {
        if let Some(message) = files_refusal.take_if(|_| step == "failed") {
            return Err(SupervisorLauncherError::CheckpointRefused {
                reason: "CHECKPOINT_REPOSITORY_RESTORE_FAILED".to_owned(),
                message,
            });
        }
        if step == "replay" || step == "failed" {
            return Ok(revert_result_from_row(&row, step == "replay"));
        }
        // The thread, its project or its worktree may have changed since the
        // claim. Never restore over a directory that is no longer the target.
        let event = if step == "files" && !checkpoint_files_intact(db, input, &row)? {
            json!({ "kind": "filesSkipped" })
        } else {
            run_checkpoint_effect(native, &call_bridge, &step, &row, &mut files_refusal)?
        };
        let advanced = db
            .execute_op(
                "advance_checkpoint_revert",
                &json!({
                    "operationKey": input.operation_key,
                    "threadId": input.thread_id,
                    "checkpointItemId": input.checkpoint_item_id,
                    "event": event,
                }),
            )
            .map_err(|e| SupervisorLauncherError::Database(e.message))?;
        step = advanced
            .get("step")
            .and_then(Value::as_str)
            .unwrap_or("finish")
            .to_owned();
        row = advanced.get("row").cloned().unwrap_or(Value::Null);
    }

    let receipt = db
        .execute_op(
            "finish_checkpoint_revert",
            &json!({
                "operationKey": input.operation_key,
                "threadId": input.thread_id,
                "itemId": input.checkpoint_item_id,
            }),
        )
        .map_err(|e| SupervisorLauncherError::Database(e.message))?;

    if receipt.get("inherited").and_then(Value::as_bool) == Some(true) {
        return Err(inherited_history_refusal());
    }
    if receipt.get("activeStatus").is_some() {
        return Err(active_turn_refusal(input));
    }

    let finished_row = receipt.get("row").cloned().unwrap_or(row);
    if receipt.get("truncated").and_then(Value::as_bool) == Some(true) {
        if let Some(native) = native {
            native.checkpoints().clean_up_soon();
        }
        events.publish(json!({
            "type": "thread-runtime-event",
            "kind": "thread-runtime-event",
            "threadId": input.thread_id,
            "event": {
                "type": "runtime.truncated",
                "threadId": input.thread_id,
                "itemId": input.checkpoint_item_id,
                "removedCompletedTurnAnchors": finished_row
                    .get("removedAnchors")
                    .cloned()
                    .unwrap_or_else(|| json!([])),
            },
        }));
    }

    Ok(revert_result_from_row(&finished_row, false))
}

impl Drop for SupervisorLauncher {
    fn drop(&mut self) {
        self.clean_shutdown();
    }
}

fn read_checkpoint_context(
    db: &EmbeddedDb,
    input: &RevertCheckpointHostCall,
) -> Result<Value, SupervisorLauncherError> {
    db.execute_op(
        "read_checkpoint_context",
        &json!({
            "id": input.thread_id,
            "threadId": input.thread_id,
            "itemId": input.checkpoint_item_id,
        }),
    )
    .map_err(|e| SupervisorLauncherError::Database(e.message))
}

/// The directory the thread's checkpoints were taken in.
fn checkpoint_files_location(context: &Value) -> Option<Value> {
    let project = &context["project"]["location"];
    (!project.is_null())
        .then(|| crate::worktree_location::thread_location(project, &context["thread"]))
}

fn checkpoint_files_intact(
    db: &EmbeddedDb,
    input: &RevertCheckpointHostCall,
    row: &Value,
) -> Result<bool, SupervisorLauncherError> {
    let frozen = row["projectLocationJson"]
        .as_str()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok());
    let current = checkpoint_files_location(&read_checkpoint_context(db, input)?);
    Ok(current.is_some() && current == frozen)
}

/// Asks every repository of the thread whether its files can go back, before
/// the conversation does. A rewind that is past its file step is not asked.
fn refuse_blocked_files(
    db: &EmbeddedDb,
    native: Option<&NativeSupervisor>,
    input: &RevertCheckpointHostCall,
    location: Option<&Value>,
) -> Result<(), SupervisorLauncherError> {
    let (Some(native), Some(location)) = (native, location) else {
        return Ok(());
    };
    let journal = db
        .execute_op(
            "read_checkpoint_revert",
            &json!({ "operationKey": input.operation_key }),
        )
        .map_err(|e| SupervisorLauncherError::Database(e.message))?;
    if !journal.is_null() && !matches!(journal["filesPhase"].as_str(), Some("pending" | "failed")) {
        return Ok(());
    }
    native
        .checkpoints()
        .check_restore(&input.thread_id, &input.checkpoint_item_id, location)
        .map_err(|error| SupervisorLauncherError::CheckpointRefused {
            reason: error.code.to_uppercase(),
            message: error.message,
        })
}

fn inherited_history_refusal() -> SupervisorLauncherError {
    SupervisorLauncherError::CheckpointRefused {
        reason: "INHERITED_FORK_HISTORY".to_owned(),
        message: "Cannot revert inherited fork history before this thread's fork point.".to_owned(),
    }
}

fn active_turn_refusal(input: &RevertCheckpointHostCall) -> SupervisorLauncherError {
    SupervisorLauncherError::CheckpointRefused {
        reason: "THREAD_TURN_ACTIVE".to_owned(),
        message: format!(
            "Thread \"{}\" cannot be reverted while a turn is active.",
            input.thread_id
        ),
    }
}

fn revert_result_from_row(row: &Value, replayed: bool) -> Value {
    json!({
        "outcome": row.get("outcome").cloned().unwrap_or_else(|| json!("completed")),
        "replayed": replayed,
        "numTurns": row.get("numTurns").cloned().unwrap_or_else(|| json!(0)),
        "providerPhase": row.get("providerPhase").cloned().unwrap_or_else(|| json!("completed")),
        "filesPhase": row.get("filesPhase").cloned().unwrap_or_else(|| json!("completed")),
        "truncatePhase": row.get("truncatePhase").cloned().unwrap_or_else(|| json!("noop")),
        "removedCompletedTurnAnchors": row.get("removedAnchors").cloned().unwrap_or_else(|| json!([])),
    })
}

fn provider_failure_event(error: &SupervisorBridgeError) -> Value {
    let timed_out = matches!(
        error,
        SupervisorBridgeError::Transport(crate::framed_ipc::FramedIpcError::Io(io_err))
            if io_err.kind() == io::ErrorKind::TimedOut
    ) || error.to_string().contains("timed out");
    if timed_out {
        json!({ "kind": "providerAmbiguous" })
    } else {
        json!({ "kind": "providerFailed" })
    }
}

fn run_checkpoint_effect<F>(
    native: Option<&NativeSupervisor>,
    call_bridge: &F,
    step: &str,
    row: &Value,
    files_refusal: &mut Option<String>,
) -> Result<Value, SupervisorLauncherError>
where
    F: Fn(&str, Value) -> Result<Value, SupervisorBridgeError>,
{
    let thread_id = row.get("threadId").and_then(Value::as_str).unwrap_or("");
    let checkpoint_item_id = row
        .get("checkpointItemId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let num_turns = row.get("numTurns").and_then(Value::as_i64).unwrap_or(0);

    if step == "files" {
        let Some(location_raw) = row.get("projectLocationJson").and_then(Value::as_str) else {
            return Ok(json!({ "kind": "filesSkipped" }));
        };
        let Ok(location) = serde_json::from_str::<Value>(location_raw) else {
            return Ok(json!({ "kind": "filesSkipped" }));
        };
        if location.is_null() {
            return Ok(json!({ "kind": "filesSkipped" }));
        }
        let restore_payload = json!({
            "threadId": thread_id,
            "checkpointItemId": checkpoint_item_id,
            "projectLocation": location,
        });
        // With several repositories the error names the one that failed.
        if let Some(native_sup) = native
            && let Some(res) = native_sup
                .checkpoints()
                .run("restoreFileCheckpoint", &restore_payload)
        {
            return match res {
                Ok(_) => Ok(json!({ "kind": "filesCompleted" })),
                Err(error) => {
                    *files_refusal = Some(error.message);
                    Ok(json!({ "kind": "filesFailed" }))
                }
            };
        }
        if let Some(native_sup) = native
            && let Some(res) = native_sup.try_dispatch("restoreFileCheckpoint", &restore_payload)
        {
            return match res {
                Ok(_) => Ok(json!({ "kind": "filesCompleted" })),
                Err(_) => Ok(json!({ "kind": "filesFailed" })),
            };
        }
        return match call_bridge("restoreFileCheckpoint", restore_payload) {
            Ok(_) => Ok(json!({ "kind": "filesCompleted" })),
            Err(_) => Ok(json!({ "kind": "filesFailed" })),
        };
    }

    let dispatch_provider_revert =
        |method: &str, payload: Value| -> Result<Value, SupervisorBridgeError> {
            if let Some(native_sup) = native
                && let Some(res) = native_sup.try_dispatch(method, &payload)
            {
                return res.map_err(SupervisorBridgeError::Reply);
            }
            call_bridge(method, payload)
        };
    let mut target = serde_json::Map::new();
    target.insert("threadId".to_owned(), json!(thread_id));
    if let Some(config_raw) = row.get("configJson").and_then(Value::as_str)
        && let Ok(config) = serde_json::from_str::<Value>(config_raw)
    {
        target.insert("config".to_owned(), config);
    }

    if step == "plan" {
        let mut payload = target;
        payload.insert("numTurns".to_owned(), json!(num_turns));
        return match dispatch_provider_revert("createRevertAnchor", Value::Object(payload)) {
            Ok(res) => {
                if let Some(anchor) = res.get("anchor") {
                    Ok(json!({ "kind": "anchored", "anchor": anchor }))
                } else {
                    Ok(json!({ "kind": "unsupported" }))
                }
            }
            Err(err) => {
                if err.to_string().contains("does not support revert anchors") {
                    Ok(json!({ "kind": "unsupported" }))
                } else {
                    Ok(provider_failure_event(&err))
                }
            }
        };
    }

    if step == "restore"
        && let Some(anchor_raw) = row.get("providerAnchorJson").and_then(Value::as_str)
        && let Ok(anchor) = serde_json::from_str::<Value>(anchor_raw)
    {
        let mut payload = target;
        payload.insert("anchor".to_owned(), anchor);
        return match dispatch_provider_revert("restoreToRevertAnchor", Value::Object(payload)) {
            Ok(_) => Ok(json!({ "kind": "providerCompleted" })),
            Err(err) => Ok(provider_failure_event(&err)),
        };
    }

    let mut payload = target;
    payload.insert("numTurns".to_owned(), json!(num_turns));
    match dispatch_provider_revert("rollbackThreadConversation", Value::Object(payload)) {
        Ok(_) => Ok(json!({ "kind": "providerCompleted" })),
        Err(err) => Ok(provider_failure_event(&err)),
    }
}

fn is_thread_exclusive_procedure(method: &str) -> bool {
    matches!(
        method,
        "startThread"
            | "ensureThreadRunning"
            | "sendThreadInput"
            | "controlThreadGoal"
            | "rollbackThreadConversation"
            | "createRevertAnchor"
            | "restoreToRevertAnchor"
            | "setPendingSteer"
            | "clearPendingSteer"
            | "queueThreadFollowUp"
            | "removeQueuedThreadFollowUp"
            | "reorderQueuedThreadFollowUp"
            | "editQueuedThreadFollowUp"
            | "steerQueuedThreadFollowUp"
            | "pauseThreadFollowUps"
            | "resumeThreadFollowUps"
    )
}

type SpawnRelayChild = (
    Child,
    Arc<SupervisorBridgeClient>,
    Arc<RelayShutdown>,
    JoinHandle<()>,
);

fn spawn_node_supervisor(
    config: &SupervisorLaunchConfig,
) -> Result<SpawnRelayChild, SupervisorLauncherError> {
    let relay_shutdown =
        Arc::new(RelayShutdown::new().map_err(|e| SupervisorLauncherError::Launch(e.to_string()))?);
    let bridge_listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| SupervisorLauncherError::Launch(e.to_string()))?;
    let bridge_addr = bridge_listener
        .local_addr()
        .map_err(|e| SupervisorLauncherError::Launch(e.to_string()))?;
    bridge_listener
        .set_nonblocking(true)
        .map_err(|e| SupervisorLauncherError::Launch(e.to_string()))?;

    let bridge_token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let peer_token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());

    let peer_endpoint = PeerEndpoint::bind().map_err(|e| {
        SupervisorLauncherError::Launch(format!("failed to bind supervisor IPC endpoint: {e}"))
    })?;
    let bootstrap = json!({
        "address": peer_endpoint.address(),
        "token": peer_token,
    })
    .to_string();

    let mut command = crate::native_supervisor::binary_exec::hidden_command(&config.executable);
    command.arg(&config.supervisor_path);
    if let Some(cwd) = &config.cwd {
        command.current_dir(cwd);
    }
    if config.electron_run_as_node {
        command.env("ELECTRON_RUN_AS_NODE", "1");
    }
    command
        .env("PORACODE_APP_VERSION", &config.app_version)
        .env("PORACODE_IS_DEV", if config.is_dev { "1" } else { "0" })
        .env("PORACODE_DATA_DIR", &config.base_dir)
        .env("PORACODE_SECRET_STORAGE_KEY", &config.secret_storage_key)
        .env("PORACODE_WSL_HELPERS_DIR", &config.wsl_helpers_dir);
    if let Some(skills) = &config.bundled_skills_dir {
        command.env("PORACODE_BUNDLED_SKILLS_DIR", skills);
    }
    if let Some(plugins) = &config.bundled_plugins_dir {
        command.env("PORACODE_BUNDLED_PLUGINS_DIR", plugins);
    }
    if let Some(execd_dir) = &config.executor_state_dir {
        command.env("PORACODE_EXECD_STATE_DIR", execd_dir);
    }
    for (k, v) in &config.extra_env {
        command.env(k, v);
    }
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());

    let mut child = command
        .spawn()
        .map_err(|e| SupervisorLauncherError::Launch(format!("spawn failed: {e}")))?;

    if let Some(mut stdin) = child.stdin.take()
        && let Err(error) = stdin
            .write_all(bootstrap.as_bytes())
            .and_then(|()| stdin.flush())
    {
        terminate_child(&mut child);
        return Err(SupervisorLauncherError::Launch(format!(
            "failed to write supervisor bootstrap: {error}"
        )));
    }

    let relay_flag = Arc::clone(&relay_shutdown);
    let bridge_token_clone = bridge_token.clone();
    let peer_token_clone = peer_token;
    let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<(), String>>();

    let _relay_handle = thread::Builder::new()
        .name("hostd-supervisor-relay".to_owned())
        .stack_size(IO_THREAD_STACK_BYTES)
        .spawn(move || {
            let result = run_supervisor_relay(
                bridge_listener,
                peer_endpoint,
                &bridge_token_clone,
                &peer_token_clone,
                &relay_flag,
                ready_tx,
            );
            let _ = result;
        })
        .map_err(|e| {
            terminate_child(&mut child);
            SupervisorLauncherError::Launch(e.to_string())
        })?;

    let client = match SupervisorBridgeClient::connect(
        SupervisorBridgeAddress::Tcp(bridge_addr),
        bridge_token,
    ) {
        Ok(client) => client,
        Err(err) => {
            relay_shutdown.stop();
            terminate_child(&mut child);
            let _ = _relay_handle.join();
            return Err(SupervisorLauncherError::Bridge(err));
        }
    };

    match ready_rx.recv_timeout(BRIDGE_CONNECT_TIMEOUT) {
        Ok(Ok(())) => {}
        Ok(Err(err)) => {
            relay_shutdown.stop();
            let _ = client.close();
            terminate_child(&mut child);
            let _ = _relay_handle.join();
            return Err(SupervisorLauncherError::Launch(err));
        }
        Err(_) => {
            relay_shutdown.stop();
            let _ = client.close();
            terminate_child(&mut child);
            let _ = _relay_handle.join();
            return Err(SupervisorLauncherError::Launch(
                "timed out waiting for supervisor IPC connection".to_owned(),
            ));
        }
    }

    Ok((child, Arc::new(client), relay_shutdown, _relay_handle))
}

enum PeerEndpoint {
    #[cfg(unix)]
    Unix {
        listener: UnixListener,
        _dir: tempfile::TempDir,
        address: String,
    },
    #[cfg(not(unix))]
    Tcp {
        listener: TcpListener,
        address: String,
    },
}

enum PeerStream {
    Tcp(TcpStream),
    #[cfg(unix)]
    Unix(UnixStream),
}

impl PeerStream {
    fn try_clone(&self) -> io::Result<Self> {
        match self {
            Self::Tcp(s) => s.try_clone_private().map(Self::Tcp),
            #[cfg(unix)]
            Self::Unix(s) => s.try_clone().map(Self::Unix),
        }
    }

    fn set_read_timeout(&self, dur: Option<Duration>) -> io::Result<()> {
        match self {
            Self::Tcp(s) => s.set_read_timeout(dur),
            #[cfg(unix)]
            Self::Unix(s) => s.set_read_timeout(dur),
        }
    }

    fn set_write_timeout(&self, dur: Duration) -> io::Result<()> {
        match self {
            Self::Tcp(s) => s.set_write_timeout(Some(dur)),
            #[cfg(unix)]
            Self::Unix(s) => s.set_write_timeout(Some(dur)),
        }
    }

    fn shutdown(&self) {
        match self {
            Self::Tcp(s) => {
                let _ = s.shutdown(Shutdown::Both);
            }
            #[cfg(unix)]
            Self::Unix(s) => {
                let _ = s.shutdown(Shutdown::Both);
            }
        }
    }
}

impl Read for PeerStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            Self::Tcp(s) => s.read(buf),
            #[cfg(unix)]
            Self::Unix(s) => s.read(buf),
        }
    }
}

impl Write for PeerStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            Self::Tcp(s) => s.write(buf),
            #[cfg(unix)]
            Self::Unix(s) => s.write(buf),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            Self::Tcp(s) => s.flush(),
            #[cfg(unix)]
            Self::Unix(s) => s.flush(),
        }
    }
}

impl PeerEndpoint {
    fn bind() -> io::Result<Self> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir = tempfile::Builder::new()
                .prefix("pc-sup-")
                .tempdir_in("/tmp")?;
            std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700))?;
            let path = dir.path().join("s");
            let listener = UnixListener::bind(&path)?;
            listener.set_nonblocking(true)?;
            let address = path.to_string_lossy().into_owned();
            Ok(Self::Unix {
                listener,
                _dir: dir,
                address,
            })
        }
        #[cfg(not(unix))]
        {
            let listener = TcpListener::bind(("127.0.0.1", 0))?;
            listener.set_nonblocking(true)?;
            let addr = listener.local_addr()?;
            Ok(Self::Tcp {
                listener,
                address: addr.to_string(),
            })
        }
    }

    fn address(&self) -> &str {
        match self {
            #[cfg(unix)]
            Self::Unix { address, .. } => address,
            #[cfg(not(unix))]
            Self::Tcp { address, .. } => address,
        }
    }

    fn accept(&self, shutdown: &AtomicBool, deadline: Instant) -> io::Result<PeerStream> {
        loop {
            if shutdown.load(Ordering::SeqCst) {
                return Err(io::Error::new(io::ErrorKind::Interrupted, "relay shutdown"));
            }
            if Instant::now() >= deadline {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "timed out waiting for supervisor child socket",
                ));
            }
            match self {
                #[cfg(unix)]
                Self::Unix { listener, .. } => match listener.accept() {
                    Ok((stream, _)) => return Ok(PeerStream::Unix(stream)),
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(e) => return Err(e),
                },
                #[cfg(not(unix))]
                Self::Tcp { listener, .. } => match listener.accept() {
                    Ok((stream, _)) => return Ok(PeerStream::Tcp(stream)),
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(e) => return Err(e),
                },
            }
        }
    }
}

fn accept_tcp(
    listener: &TcpListener,
    shutdown: &AtomicBool,
    deadline: Instant,
) -> io::Result<TcpStream> {
    loop {
        if shutdown.load(Ordering::SeqCst) {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "relay shutdown"));
        }
        if Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "timed out waiting for bridge connection",
            ));
        }
        match listener.accept() {
            Ok((stream, _)) => return Ok(stream),
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(10));
            }
            Err(e) => return Err(e),
        }
    }
}

fn handshake_framed_side(
    stream: &mut PeerStream,
    local_role: &str,
    expected_peer_role: &str,
    expected_token: &str,
    deadline: Instant,
    shutdown: &AtomicBool,
) -> io::Result<FrameDecoder> {
    stream.set_read_timeout(Some(READ_POLL))?;
    stream.set_write_timeout(RELAY_WRITE_TIMEOUT)?;
    let hello = encode_json_frame(
        FRAME_LIMIT,
        &serde_json::to_vec(&json!({
            "kind": "hello",
            "protocolVersion": FRAMED_IPC_PROTOCOL_VERSION,
            "role": local_role,
        }))
        .map_err(io::Error::other)?,
    )
    .map_err(io::Error::other)?;
    stream.write_all(&hello)?;
    stream.flush()?;

    let mut decoder = FrameDecoder::new(FRAME_LIMIT);
    let mut buf = [0u8; 4096];
    loop {
        if shutdown.load(Ordering::SeqCst) {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "relay shutdown"));
        }
        if Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "framed IPC handshake timed out",
            ));
        }
        if let Some(frame) = decoder.next().map_err(io::Error::other)? {
            let payload = match frame {
                Frame::Json(p) => p,
                Frame::PtyOutput(_) => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "unexpected PTY frame during handshake",
                    ));
                }
            };
            let val: Value = serde_json::from_slice(payload).map_err(io::Error::other)?;
            if val.get("kind").and_then(Value::as_str) != Some("hello")
                || val.get("protocolVersion").and_then(Value::as_u64)
                    != Some(u64::from(FRAMED_IPC_PROTOCOL_VERSION))
                || val.get("role").and_then(Value::as_str) != Some(expected_peer_role)
            {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "invalid framed IPC hello",
                ));
            }
            let presented = val.get("token").and_then(Value::as_str).ok_or_else(|| {
                io::Error::new(io::ErrorKind::PermissionDenied, "missing framed IPC token")
            })?;
            if !session_tokens_match(expected_token, presented) {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "invalid framed IPC token",
                ));
            }
            return Ok(decoder);
        }
        match stream.read(&mut buf) {
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "peer closed during handshake",
                ));
            }
            Ok(n) => decoder.push(&buf[..n]),
            Err(e)
                if e.kind() == io::ErrorKind::WouldBlock || e.kind() == io::ErrorKind::TimedOut => {
            }
            Err(e) => return Err(e),
        }
    }
}

fn pump_frames(
    mut reader: PeerStream,
    mut decoder: FrameDecoder,
    mut writer: PeerStream,
    shutdown: &RelayShutdown,
) {
    let mut buf = [0u8; 64 * 1024];
    'pump: loop {
        if shutdown.flag.load(Ordering::SeqCst) {
            break;
        }
        while let Some(frame) = match decoder.next() {
            Ok(frame) => frame,
            Err(_) => break 'pump,
        } {
            match frame {
                Frame::Json(payload) => {
                    let Ok(encoded) = encode_json_frame(FRAME_LIMIT, payload) else {
                        break 'pump;
                    };
                    let deadline = Instant::now() + RELAY_WRITE_TIMEOUT;
                    let mut remaining = encoded.as_slice();
                    while !remaining.is_empty() {
                        if shutdown.flag.load(Ordering::SeqCst) || Instant::now() >= deadline {
                            break 'pump;
                        }
                        match writer.write(remaining) {
                            Ok(0) => break 'pump,
                            Ok(count) => remaining = &remaining[count..],
                            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                            Err(_) => break 'pump,
                        }
                    }
                    if writer.flush().is_err() {
                        break 'pump;
                    }
                }
                Frame::PtyOutput(_) => {
                    let _ = FRAME_KIND_PTY_OUTPUT;
                    break 'pump;
                }
            }
        }
        #[cfg(windows)]
        match &reader {
            PeerStream::Tcp(stream) => match shutdown.wake.wait(stream) {
                Ok(true) => {}
                Ok(false) | Err(_) => break,
            },
        }
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => decoder.push(&buf[..n]),
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e)
                if e.kind() == io::ErrorKind::WouldBlock || e.kind() == io::ErrorKind::TimedOut => {
            }
            Err(_) => break,
        }
    }
    shutdown.stop();
    reader.shutdown();
    writer.shutdown();
}

fn run_supervisor_relay(
    bridge_listener: TcpListener,
    peer_endpoint: PeerEndpoint,
    bridge_token: &str,
    peer_token: &str,
    shutdown: &RelayShutdown,
    ready_tx: std::sync::mpsc::Sender<Result<(), String>>,
) -> Result<(), String> {
    let deadline = Instant::now() + BRIDGE_CONNECT_TIMEOUT;
    let bridge_tcp = match accept_tcp(&bridge_listener, &shutdown.flag, deadline) {
        Ok(s) => s,
        Err(e) => {
            let msg = e.to_string();
            let _ = ready_tx.send(Err(msg.clone()));
            return Err(msg);
        }
    };
    let _ = bridge_tcp.set_nodelay(true);
    let mut bridge_stream = PeerStream::Tcp(bridge_tcp);
    let bridge_decoder = match handshake_framed_side(
        &mut bridge_stream,
        FRAMED_IPC_ROLE_SUPERVISOR,
        FRAMED_IPC_ROLE_HOST,
        bridge_token,
        deadline,
        &shutdown.flag,
    ) {
        Ok(d) => d,
        Err(e) => {
            let msg = e.to_string();
            let _ = ready_tx.send(Err(msg.clone()));
            return Err(msg);
        }
    };

    let mut peer_stream = match peer_endpoint.accept(&shutdown.flag, deadline) {
        Ok(s) => s,
        Err(e) => {
            let msg = e.to_string();
            let _ = ready_tx.send(Err(msg.clone()));
            return Err(msg);
        }
    };
    let peer_decoder = match handshake_framed_side(
        &mut peer_stream,
        FRAMED_IPC_ROLE_HOST,
        FRAMED_IPC_ROLE_SUPERVISOR,
        peer_token,
        deadline,
        &shutdown.flag,
    ) {
        Ok(d) => d,
        Err(e) => {
            let msg = e.to_string();
            let _ = ready_tx.send(Err(msg.clone()));
            return Err(msg);
        }
    };

    let bridge_writer = bridge_stream.try_clone().map_err(|e| e.to_string())?;
    let peer_writer = peer_stream.try_clone().map_err(|e| e.to_string())?;
    bridge_writer
        .set_write_timeout(RELAY_WRITE_TIMEOUT)
        .map_err(|e| e.to_string())?;
    peer_writer
        .set_write_timeout(RELAY_WRITE_TIMEOUT)
        .map_err(|e| e.to_string())?;
    let bridge_shutdown = bridge_stream.try_clone().map_err(|e| e.to_string())?;
    let peer_shutdown = peer_stream.try_clone().map_err(|e| e.to_string())?;

    bridge_stream
        .set_read_timeout(None)
        .map_err(|e| e.to_string())?;
    peer_stream
        .set_read_timeout(None)
        .map_err(|e| e.to_string())?;
    let _ = ready_tx.send(Ok(()));

    let mut spawn_err: Option<String> = None;
    thread::scope(|scope| {
        if let Err(e) = thread::Builder::new()
            .name("hostd-supervisor-relay-b2p".to_owned())
            .stack_size(IO_THREAD_STACK_BYTES)
            .spawn_scoped(scope, || {
                pump_frames(bridge_stream, bridge_decoder, peer_writer, shutdown)
            })
        {
            spawn_err = Some(e.to_string());
            return;
        }
        if let Err(e) = thread::Builder::new()
            .name("hostd-supervisor-relay-p2b".to_owned())
            .stack_size(IO_THREAD_STACK_BYTES)
            .spawn_scoped(scope, || {
                pump_frames(peer_stream, peer_decoder, bridge_writer, shutdown)
            })
        {
            shutdown.stop();
            bridge_shutdown.shutdown();
            peer_shutdown.shutdown();
            spawn_err = Some(e.to_string());
        }
    });
    if let Some(err) = spawn_err {
        return Err(err);
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;
    use crate::desktop_ipc::protocol::{
        BackendBrowserEvent, BackendHostRequest, DesktopHandshakeConfig, DesktopIpcChannel,
        DesktopIpcClient, DesktopIpcRequestHandler, NativeRequestManager, serve_connection,
    };
    use crate::framed_ipc::FramedIpcHello;
    use std::sync::atomic::AtomicUsize;

    #[test]
    #[allow(clippy::unwrap_used)]
    fn thread_locks_serialize_contenders_and_remove_unused_keys() {
        let locks = ThreadLocks::default();
        let first = ThreadLock::new(&locks, "thread");
        let guard = first.guard();
        std::thread::scope(|scope| {
            let (ready_tx, ready_rx) = std::sync::mpsc::channel();
            let (done_tx, done_rx) = std::sync::mpsc::channel();
            let locks = &locks;
            scope.spawn(move || {
                let second = ThreadLock::new(locks, "thread");
                ready_tx.send(()).unwrap();
                let _guard = second.guard();
                done_tx.send(()).unwrap();
            });
            ready_rx.recv().unwrap();
            assert!(done_rx.try_recv().is_err());
            drop(guard);
            done_rx.recv().unwrap();
        });
        assert!(lock_unpoisoned(&locks).contains_key("thread"));
        drop(first);
        assert!(lock_unpoisoned(&locks).is_empty());
        for id in 0..100 {
            drop(ThreadLock::new(&locks, &format!("thread-{id}")));
        }
        assert!(lock_unpoisoned(&locks).is_empty());
    }

    #[test]
    fn thread_activity_coalesces_last_writer_wins_and_flushes_at_cadence() {
        let batches = Arc::new(Mutex::new(Vec::<Vec<NativeThreadActivityChange>>::new()));
        let batches_clone = Arc::clone(&batches);
        let proj = NativeThreadActivityProjection::with_config(
            move |changes| {
                lock_unpoisoned(&batches_clone).push(changes);
            },
            Duration::from_millis(30),
            512,
        );

        proj.observe_event(
            &json!({ "type": "thread-state", "threadId": "t1", "status": "working" }),
        );
        proj.observe_event(&json!({ "type": "thread-state", "threadId": "t1", "status": "idle" }));
        proj.observe_event(
            &json!({ "type": "thread-state", "threadId": "t2", "status": "launching" }),
        );
        proj.observe_event(&json!({ "type": "thread-exited", "threadId": "t3" }));
        // Unrelated event ignored.
        proj.observe_event(&json!({ "type": "terminal-data", "threadId": "t4", "data": "hi" }));
        assert_eq!(proj.pending_len(), 3);

        // Wait for the 30 ms timer flush.
        let deadline = Instant::now() + Duration::from_secs(2);
        while lock_unpoisoned(&batches).is_empty() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }

        let flushed = lock_unpoisoned(&batches).clone();
        assert_eq!(flushed.len(), 1);
        let map: HashMap<String, bool> = flushed[0]
            .iter()
            .map(|c| (c.thread_id.clone(), c.active))
            .collect();
        assert_eq!(map.get("t1"), Some(&false));
        assert_eq!(map.get("t2"), Some(&true));
        assert_eq!(map.get("t3"), Some(&false));

        proj.dispose();
    }

    #[test]
    fn thread_activity_caps_batches_at_512_and_drains_remainder() {
        let batches = Arc::new(Mutex::new(Vec::<Vec<NativeThreadActivityChange>>::new()));
        let batches_clone = Arc::clone(&batches);
        let proj = NativeThreadActivityProjection::with_config(
            move |changes| {
                lock_unpoisoned(&batches_clone).push(changes);
            },
            Duration::from_secs(60),
            NATIVE_THREAD_ACTIVITY_MAX_CHANGES_PER_MESSAGE,
        );

        for i in 0..600 {
            proj.record(&format!("t-{i}"), true);
        }
        assert_eq!(proj.pending_len(), 600);
        assert_eq!(proj.flush_now(), 512);

        let deadline = Instant::now() + Duration::from_secs(2);
        while lock_unpoisoned(&batches).len() < 2 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
        let recorded = lock_unpoisoned(&batches);
        assert_eq!(recorded.len(), 2);
        assert_eq!(recorded[0].len(), 512);
        assert_eq!(recorded[1].len(), 88);
        drop(recorded);
        proj.dispose();
    }

    struct MockSupervisor {
        addr: std::net::SocketAddr,
        shutdown: Arc<AtomicBool>,
        accept: Option<JoinHandle<()>>,
        #[allow(dead_code)]
        calls: Arc<Mutex<Vec<(String, Value)>>>,
        event_tx: Arc<Mutex<Option<TcpStream>>>,
    }

    impl MockSupervisor {
        fn start(token: &str) -> Self {
            let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind mock supervisor");
            listener.set_nonblocking(true).expect("nonblocking");
            let addr = listener.local_addr().expect("addr");
            let shutdown = Arc::new(AtomicBool::new(false));
            let calls = Arc::new(Mutex::new(Vec::new()));
            let event_tx = Arc::new(Mutex::new(None));
            let flag = Arc::clone(&shutdown);
            let calls_clone = Arc::clone(&calls);
            let event_clone = Arc::clone(&event_tx);
            let expected_token = token.to_owned();

            let accept = thread::spawn(move || {
                while !flag.load(Ordering::SeqCst) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            let _ = stream.set_read_timeout(Some(Duration::from_millis(50)));
                            let mut decoder = FrameDecoder::new(FRAME_LIMIT);
                            let mut buf = [0u8; 4096];
                            // Read host hello.
                            let mut handshaked = false;
                            let hello = FramedIpcHello {
                                kind: "hello".into(),
                                protocol_version: FRAMED_IPC_PROTOCOL_VERSION,
                                role: FRAMED_IPC_ROLE_SUPERVISOR.into(),
                                token: None,
                            };
                            let frame = encode_json_frame(
                                FRAME_LIMIT,
                                &serde_json::to_vec(&hello).expect("hello json"),
                            )
                            .expect("hello frame");
                            if stream.write_all(&frame).is_err() || stream.flush().is_err() {
                                continue;
                            }
                            *lock_unpoisoned(&event_clone) = stream.try_clone_private().ok();
                            while !flag.load(Ordering::SeqCst) {
                                while let Some(Frame::Json(payload)) = decoder.next().ok().flatten()
                                {
                                    let val: Value = serde_json::from_slice(payload).expect("json");
                                    if !handshaked {
                                        assert_eq!(val["token"], expected_token);
                                        handshaked = true;
                                        continue;
                                    }
                                    let id = val["id"].as_str().unwrap_or("").to_owned();
                                    let method = val["type"].as_str().unwrap_or("").to_owned();
                                    let p = val["payload"].clone();
                                    lock_unpoisoned(&calls_clone).push((method.clone(), p));
                                    let reply = match method.as_str() {
                                        "createRevertAnchor" => json!({
                                            "replyTo": id,
                                            "ok": true,
                                            "data": { "anchor": { "version": 1, "data": { "turn": 1 } } }
                                        }),
                                        _ => json!({
                                            "replyTo": id,
                                            "ok": true,
                                            "data": { "echoMethod": method }
                                        }),
                                    };
                                    let rframe = encode_json_frame(
                                        FRAME_LIMIT,
                                        &serde_json::to_vec(&reply).expect("reply json"),
                                    )
                                    .expect("reply frame");
                                    if stream.write_all(&rframe).is_err() || stream.flush().is_err()
                                    {
                                        break;
                                    }
                                }
                                match stream.read(&mut buf) {
                                    Ok(0) => break,
                                    Ok(n) => decoder.push(&buf[..n]),
                                    Err(e)
                                        if e.kind() == io::ErrorKind::WouldBlock
                                            || e.kind() == io::ErrorKind::TimedOut => {}
                                    Err(_) => break,
                                }
                            }
                        }
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(10));
                        }
                        Err(_) => break,
                    }
                }
            });

            Self {
                addr,
                shutdown,
                accept: Some(accept),
                calls,
                event_tx,
            }
        }

        fn push_event(&self, event: &Value) {
            if let Some(stream) = lock_unpoisoned(&self.event_tx).as_mut() {
                let frame =
                    encode_json_frame(FRAME_LIMIT, &serde_json::to_vec(event).expect("event json"))
                        .expect("event frame");
                let _ = stream.write_all(&frame);
                let _ = stream.flush();
            }
        }
    }

    impl Drop for MockSupervisor {
        fn drop(&mut self) {
            self.shutdown.store(true, Ordering::SeqCst);
            if let Some(stream) = lock_unpoisoned(&self.event_tx).take() {
                let _ = stream.shutdown(Shutdown::Both);
            }
            if let Some(h) = self.accept.take() {
                let _ = h.join();
            }
        }
    }

    struct DummyHandler;
    impl DesktopIpcRequestHandler for DummyHandler {
        fn handle_request(
            &self,
            _request: BackendHostRequest,
            _sender: &DesktopIpcSender,
        ) -> Result<Value, String> {
            Ok(Value::Null)
        }
        fn handle_browser_event(&self, _event: BackendBrowserEvent) -> Result<(), String> {
            Ok(())
        }
        fn handle_dispose(&self) -> Result<(), String> {
            Ok(())
        }
    }

    fn seed_revert(db: &EmbeddedDb, status: &str) {
        for (op, params) in [
            (
                "upsert_project",
                json!({"project":{"id":"p","name":"P","location":{"kind":"posix","path":"/repo"},
                    "createdAt":"2026-01-01T00:00:00.000Z"},"sortOrder":0}),
            ),
            (
                "upsert_thread",
                json!({"thread":{"id":"t","projectId":"p","title":"T","agentKind":"sample",
                    "config":{},"status":status,"attention":"none","presentationMode":"gui",
                    "worktreePath":"/trees/a","createdAt":"2026-01-01T00:00:00.000Z",
                    "updatedAt":"2026-01-01T00:00:00.000Z"},"sortOrder":0}),
            ),
            (
                "replace_thread_runtime_items",
                json!({"threadId":"t","items":[
                    {"id":"cp","type":"user_message","state":"completed","payload":{},"streams":{}},
                    {"id":"a","type":"assistant_message","state":"completed","payload":{},"streams":{}}]}),
            ),
        ] {
            db.execute_op(op, &params).expect(op);
        }
    }

    fn revert_with(
        db: &EmbeddedDb,
    ) -> (Result<Value, SupervisorLauncherError>, Vec<(String, Value)>) {
        let calls = std::cell::RefCell::new(Vec::new());
        let result = execute_checkpoint_revert_with_bridge(
            db,
            &EventBus::new(),
            None,
            |method, payload| {
                calls.borrow_mut().push((method.to_owned(), payload));
                Ok(json!({}))
            },
            &RevertCheckpointHostCall {
                thread_id: "t".into(),
                checkpoint_item_id: "cp".into(),
                operation_key: "op".into(),
            },
        );
        (result, calls.into_inner())
    }

    #[test]
    fn revert_restores_files_in_the_thread_worktree() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db");
        seed_revert(&db, "idle");
        let (result, calls) = revert_with(&db);
        assert_eq!(result.expect("revert")["filesPhase"], "completed");
        let restores: Vec<_> = calls
            .iter()
            .filter(|(method, _)| method == "restoreFileCheckpoint")
            .collect();
        assert_eq!(restores.len(), 1);
        assert_eq!(
            restores[0].1["projectLocation"],
            json!({"kind":"posix","path":"/trees/a"})
        );
    }

    #[test]
    fn revert_refuses_an_active_thread_before_any_effect() {
        for status in ["working", "launching"] {
            let dir = tempfile::tempdir().expect("tempdir");
            let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db");
            seed_revert(&db, status);
            let (result, calls) = revert_with(&db);
            assert!(matches!(
                result,
                Err(SupervisorLauncherError::CheckpointRefused { reason, .. })
                    if reason == "THREAD_TURN_ACTIVE"
            ));
            assert!(calls.is_empty(), "{calls:?}");
        }
    }

    #[test]
    fn revert_skips_files_when_a_resumed_journal_names_another_directory() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db");
        seed_revert(&db, "idle");
        // An earlier host froze the project root for a thread in a worktree.
        db.execute_op(
            "begin_checkpoint_revert",
            &json!({"operationKey":"op","threadId":"t","checkpointItemId":"cp",
                "projectLocationJson":"{\"kind\":\"posix\",\"path\":\"/repo\"}","configJson":null}),
        )
        .expect("claim");
        let (result, calls) = revert_with(&db);
        assert_ne!(result.expect("revert")["filesPhase"], "completed");
        assert!(
            calls
                .iter()
                .all(|(method, _)| method != "restoreFileCheckpoint")
        );
    }

    #[test]
    fn launcher_forwards_calls_reverts_checkpoints_and_emits_activity_and_reset() {
        let token = "supervisor-bridge-test-token-123456";
        let mock = MockSupervisor::start(token);
        let events = Arc::new(EventBus::new());
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db");

        // Seed project, thread, and checkpoint item so revert_checkpoint executes all phases.
        db.execute_op(
            "upsert_project",
            &json!({
                "project": {
                    "id": "p1",
                    "name": "P",
                    "location": { "kind": "posix", "path": "/tmp/p1" },
                    "createdAt": "2026-01-01T00:00:00.000Z"
                },
                "sortOrder": 0
            }),
        )
        .expect("project");
        db.execute_op(
            "upsert_thread",
            &json!({
                "thread": {
                    "id": "t1",
                    "projectId": "p1",
                    "title": "T",
                    "agentKind": "claude",
                    "config": { "model": "claude-sonnet" },
                    "status": "idle",
                    "attention": "none",
                    "presentationMode": "gui",
                    "createdAt": "2026-01-01T00:00:00.000Z",
                    "updatedAt": "2026-01-01T00:00:00.000Z"
                },
                "sortOrder": 0
            }),
        )
        .expect("thread");
        db.execute_op(
            "replace_thread_runtime_items",
            &json!({
                "threadId": "t1",
                "items": [{
                    "id": "cp1",
                    "type": "user_message",
                    "state": "completed",
                    "payload": { "text": "hello" },
                    "streams": {}
                }, {
                    "id": "a1",
                    "type": "assistant_message",
                    "state": "completed",
                    "payload": { "text": "world" },
                    "streams": {}
                }]
            }),
        )
        .expect("items");
        db.execute_op(
            "replace_thread_completed_turns",
            &json!({
                "threadId": "t1",
                "turns": [{
                    "startedAt": "2026-01-01T00:00:00.000Z",
                    "endedAt": "2026-01-01T00:00:01.000Z",
                    "anchorItemId": "a1"
                }]
            }),
        )
        .expect("turns");

        let (c2s_read, c2s_write) = std::io::pipe().expect("pipe 1");
        let (s2c_read, s2c_write) = std::io::pipe().expect("pipe 2");
        let server_channel = DesktopIpcChannel::from_duplex(c2s_read, s2c_write);
        let outbound_sender = server_channel.sender();
        let ipc_shutdown = Arc::new(AtomicBool::new(false));
        let server_handle = thread::spawn({
            let nr = Arc::new(NativeRequestManager::new());
            let sh = Arc::clone(&ipc_shutdown);
            move || {
                serve_connection(
                    server_channel,
                    &DesktopHandshakeConfig::child_pipe(),
                    Arc::new(DummyHandler),
                    nr,
                    sh,
                )
            }
        });
        let mut client =
            DesktopIpcClient::from_duplex(s2c_read, c2s_write, "host", "supervisor", None)
                .expect("client");

        let launcher = SupervisorLauncher::new(Arc::clone(&events), Some(outbound_sender));
        let reset_count = Arc::new(AtomicUsize::new(0));
        let reset_clone = Arc::clone(&reset_count);
        launcher.set_on_reset(move || {
            reset_clone.fetch_add(1, Ordering::SeqCst);
        });

        let bridge = Arc::new(
            SupervisorBridgeClient::connect(SupervisorBridgeAddress::Tcp(mock.addr), token)
                .expect("connect bridge"),
        );
        launcher
            .attach_existing_bridge(bridge)
            .expect("attach bridge");
        assert!(launcher.is_running());

        // Forward call-supervisor.
        let reply = launcher
            .call_supervisor(&SupervisorRequest {
                id: "s1".into(),
                type_: "getAgentStatuses".into(),
                payload: json!({ "wslDistros": [] }),
            })
            .expect("call supervisor");
        assert_eq!(reply["echoMethod"], "getAgentStatuses");

        // Forward revert-checkpoint.
        let revert = launcher
            .revert_checkpoint(
                &db,
                &RevertCheckpointHostCall {
                    thread_id: "t1".into(),
                    checkpoint_item_id: "cp1".into(),
                    operation_key: "op-revert-1".into(),
                },
            )
            .expect("revert checkpoint");
        assert_eq!(revert["outcome"], "completed");

        // Push thread-state event -> EventBus + coalesced native-thread-activity!
        mock.push_event(&json!({
            "type": "thread-state",
            "threadId": "t1",
            "status": "working"
        }));
        let activity_msg = client
            .recv_timeout(Duration::from_secs(3))
            .expect("receive native-thread-activity");
        match activity_msg {
            BackendHostOutboundMessage::NativeThreadActivity { changes } => {
                assert_eq!(
                    changes,
                    vec![NativeThreadActivityChange {
                        thread_id: "t1".into(),
                        active: true,
                    }]
                );
            }
            other => panic!("expected native-thread-activity, got {other:?}"),
        }

        // Simulate unexpected supervisor crash -> supervisor-reset emitted!
        drop(mock);
        let reset_msg = client
            .recv_timeout(Duration::from_secs(3))
            .expect("receive supervisor-reset");
        assert!(matches!(
            reset_msg,
            BackendHostOutboundMessage::SupervisorReset
        ));
        assert_eq!(reset_count.load(Ordering::SeqCst), 1);

        launcher.clean_shutdown();
        assert!(!launcher.is_running());
        ipc_shutdown.store(true, Ordering::SeqCst);
        client.close();
        let _ = server_handle.join();
    }
}
