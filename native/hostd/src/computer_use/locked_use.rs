//! Host-side coordinator, system status probe, and private audit log for
//! macOS Locked Computer Use.
//!
//! Mirrors `src/main/computer-use-host/lockedUse/{LockedUseCoordinator,LockedComputerUseService,lockedUseAudit,constants}.ts`.

use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, Weak, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use super::types::{
    ComputerUseDriver, ComputerUseDriverError, ComputerUseLockedUseBeginInput,
    ComputerUseLockedUseBeginResult, ComputerUseLockedUseEndInput, ComputerUseLockedUseStatus,
    LOCKED_USE_AUDIT_FILE_NAME, LOCKED_USE_INSTALLER_NAME, LOCKED_USE_OVERLAY_SUBTITLE,
    LOCKED_USE_OVERLAY_TITLE, LOCKED_USE_PLUGIN_BUNDLE_PATH, LOCKED_USE_STATE_PATH,
    LockedComputerUseStatus,
};

/// Tools that never need the desktop, so they never start an unlock.
pub const EXEMPT_TOOLS: &[&str] = &["api", "disable"];

/// End a session after this long without a tool call from its owner (5 minutes).
pub const LOCKED_USE_IDLE_MS: u64 = 5 * 60_000;

/// Shutdown waits this long for the relock answer; helper exit relocks anyway.
const SHUTDOWN_END_TIMEOUT_MS: u64 = 3_000;

/// Timeout for `<resources_dir>/locked-computer-use-installer status`.
const STATUS_READ_TIMEOUT_MS: u64 = 5_000;

/// Maximum stdout captured from the installer status command (1 MiB).
const MAX_INSTALLER_STDOUT_BYTES: usize = 1024 * 1024;

/// How long `LockedComputerUseStatus` / `is_installed_cached` trusts the last read.
const DEFAULT_INSTALLED_CACHE_MS: u64 = 30_000;

/// Rotate `locked-use-audit.jsonl` once it exceeds this size (1 MiB).
const MAX_AUDIT_BYTES: u64 = 1024 * 1024;

/// Maximum thread ID length accepted by the helper and unlock plug-in.
const MAX_HELPER_THREAD_ID_LEN: usize = 128;

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn is_valid_helper_thread_id(thread_id: &str) -> bool {
    let len = thread_id.len();
    (1..=MAX_HELPER_THREAD_ID_LEN).contains(&len)
        && thread_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

fn valid_error_code(error: &ComputerUseDriverError) -> Option<&str> {
    error.wire_code().filter(|code| {
        (1..=32).contains(&code.len()) && code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
    })
}

/// Result notes the agent sees when a locked Mac could not be unlocked for it.
/// The token before the colon is stable; the prose tells the agent what to do.
pub fn locked_use_note(result: &ComputerUseLockedUseBeginResult) -> Option<String> {
    match result.outcome.as_str() {
        "paused" => Some(
            "locked_use_paused: Locked Computer Use is paused because someone used this Mac's keyboard or pointer. Stop and ask the user to unlock the Mac."
                .to_owned(),
        ),
        "unavailable" => Some(format!(
            "locked_use_unavailable:{}: Poracode cannot unlock this Mac. Stop and ask the user to unlock it.",
            result.stage.as_deref().unwrap_or("unknown")
        )),
        "failed" => Some(format!(
            "locked_use_failed:{}: Poracode could not unlock this Mac. Stop and ask the user to unlock it.",
            result.stage.as_deref().unwrap_or("unknown")
        )),
        _ => None,
    }
}

/// One host-side audit record per unlock attempt and per session end.
/// Only timing, thread ID, and outcome tokens: never window content, typed
/// text, or anything from the lock screen.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockedUseAuditEntry {
    pub at: String,
    pub thread_id: String,
    pub event: String,
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

enum AuditCommand {
    Write(LockedUseAuditEntry),
    Flush(mpsc::Sender<()>),
}

type AuditErrorCallback = Arc<dyn Fn(&io::Error) + Send + Sync>;

struct AuditWriterConfig {
    state_dir: PathBuf,
    path: PathBuf,
    max_bytes: u64,
    on_error: AuditErrorCallback,
}

/// Appends JSONL records to `<state_dir>/locked-use-audit.jsonl` on a dedicated
/// background worker thread (spawned lazily on first write) so audit disk I/O
/// never blocks relocking or callers and stays zero-cost when unused.
pub struct LockedUseAuditWriter {
    config: AuditWriterConfig,
    sender: Mutex<Option<mpsc::Sender<AuditCommand>>>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl LockedUseAuditWriter {
    /// Creates an audit writer targeting `<state_dir>/locked-use-audit.jsonl`.
    pub fn new(state_dir: PathBuf) -> Self {
        Self::with_options(
            state_dir,
            MAX_AUDIT_BYTES,
            Arc::new(|error| {
                eprintln!("[poracode] locked computer use audit write failed: {error}");
            }),
        )
    }

    fn with_options(state_dir: PathBuf, max_bytes: u64, on_error: AuditErrorCallback) -> Self {
        let path = state_dir.join(LOCKED_USE_AUDIT_FILE_NAME);
        Self {
            config: AuditWriterConfig {
                state_dir,
                path,
                max_bytes,
                on_error,
            },
            sender: Mutex::new(None),
            worker: Mutex::new(None),
        }
    }

    fn ensure_sender_locked(
        &self,
        sender_guard: &mut Option<mpsc::Sender<AuditCommand>>,
    ) -> Option<mpsc::Sender<AuditCommand>> {
        if let Some(tx) = sender_guard.as_ref() {
            return Some(tx.clone());
        }
        let (tx, rx) = mpsc::channel::<AuditCommand>();
        let state_dir = self.config.state_dir.clone();
        let path = self.config.path.clone();
        let max_bytes = self.config.max_bytes;
        let on_error = Arc::clone(&self.config.on_error);
        match crate::computer_use::types::spawn_computer_use_thread("locked-use-audit", move || {
            while let Ok(cmd) = rx.recv() {
                match cmd {
                    AuditCommand::Write(entry) => {
                        if let Err(error) = append_audit_entry(&state_dir, &path, &entry, max_bytes)
                        {
                            on_error(&error);
                        }
                    }
                    AuditCommand::Flush(ack) => {
                        let _ = ack.send(());
                    }
                }
            }
        }) {
            Ok(handle) => {
                *lock_unpoisoned(&self.worker) = Some(handle);
                *sender_guard = Some(tx.clone());
                Some(tx)
            }
            Err(error) => {
                eprintln!("[poracode] failed to spawn locked-use audit thread: {error}");
                None
            }
        }
    }

    /// Enqueues an audit entry for asynchronous background persistence.
    pub fn write(&self, entry: LockedUseAuditEntry) {
        let mut guard = lock_unpoisoned(&self.sender);
        if let Some(tx) = self.ensure_sender_locked(&mut guard) {
            let _ = tx.send(AuditCommand::Write(entry));
        }
    }

    /// Waits briefly for all previously queued audit entries to hit disk.
    pub fn flush(&self) {
        if let Some(written) = self.request_flush() {
            let _ = written.recv_timeout(Duration::from_secs(2));
        }
    }

    /// The receiver answers once every entry queued so far has been written.
    fn request_flush(&self) -> Option<mpsc::Receiver<()>> {
        let tx = lock_unpoisoned(&self.sender).clone()?;
        let (ack_tx, ack_rx) = mpsc::channel();
        tx.send(AuditCommand::Flush(ack_tx)).ok()?;
        Some(ack_rx)
    }

    /// Unlike [`Self::flush`], waits as long as the disk needs.
    #[cfg(test)]
    fn flush_fully(&self) {
        if let Some(written) = self.request_flush() {
            assert!(written.recv().is_ok(), "the audit writer stopped");
        }
    }
}

impl Drop for LockedUseAuditWriter {
    fn drop(&mut self) {
        {
            let mut guard = lock_unpoisoned(&self.sender);
            drop(guard.take());
        }
        if let Some(handle) = lock_unpoisoned(&self.worker).take() {
            let _ = handle.join();
        }
    }
}

fn append_audit_entry(
    state_dir: &Path,
    path: &Path,
    entry: &LockedUseAuditEntry,
    max_bytes: u64,
) -> io::Result<()> {
    let mut line = serde_json::to_string(entry)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    line.push('\n');

    ensure_private_dir(state_dir)?;

    if path
        .symlink_metadata()
        .is_ok_and(|meta| meta.file_type().is_symlink())
    {
        return Err(io::Error::other("Refusing symlinked locked-use audit file"));
    }

    let size = fs::metadata(path).map(|meta| meta.len()).unwrap_or(0);
    if size > max_bytes {
        let mut rotated_os = path.as_os_str().to_os_string();
        rotated_os.push(".1");
        let rotated = PathBuf::from(rotated_os);
        fs::rename(path, &rotated)?;
    }

    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = opts.open(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let meta = file.metadata()?;
        if !meta.is_file() {
            return Err(io::Error::other("Expected a regular locked-use audit file"));
        }
        if meta.mode() & 0o077 != 0 {
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
    }
    file.write_all(line.as_bytes())
}

fn ensure_private_dir(dir: &Path) -> io::Result<()> {
    match dir.symlink_metadata() {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(io::Error::other(
                    "Expected a non-symlink locked-use directory",
                ));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::{MetadataExt, PermissionsExt};
                if meta.mode() & 0o077 != 0 {
                    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
                }
            }
            return Ok(());
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) => return Err(err),
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(dir)?;
    }
    Ok(())
}

/// Platform and filesystem probe used to inspect macOS Locked Computer Use
/// installation state without root privileges.
pub trait SystemProbe: Send + Sync {
    fn is_macos(&self) -> bool;
    fn uid(&self) -> Option<u32>;
    fn path_exists(&self, path: &Path) -> bool;
    fn read_text(&self, path: &Path) -> Option<String>;
    fn run_installer_status(&self, installer_path: &Path) -> Option<String>;
}

/// Production OS implementation of [`SystemProbe`].
#[derive(Debug, Default)]
pub struct OsSystemProbe;

impl OsSystemProbe {
    fn run_installer_status_with_timeout(
        installer_path: &Path,
        timeout: Duration,
    ) -> Option<String> {
        use std::process::{Command, Stdio};

        let mut child = Command::new(installer_path)
            .arg("status")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;

        let stdout = child.stdout.take()?;
        let reader = crate::computer_use::types::spawn_computer_use_thread(
            "locked-use-probe-out",
            move || {
                let mut buf = Vec::new();
                let mut limited =
                    stdout.take((MAX_INSTALLER_STDOUT_BYTES as u64).saturating_add(1));
                let _ = limited.read_to_end(&mut buf);
                buf
            },
        );
        let reader_handle = match reader {
            Ok(handle) => Some(handle),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        };

        let deadline = Instant::now() + timeout;
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) => {
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        return None;
                    }
                    thread::sleep(Duration::from_millis(10));
                }
                Err(_) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
            }
        };

        let buf = reader_handle?.join().ok()?;
        if !status.success() || buf.len() > MAX_INSTALLER_STDOUT_BYTES {
            return None;
        }
        String::from_utf8(buf).ok()
    }
}

impl SystemProbe for OsSystemProbe {
    fn is_macos(&self) -> bool {
        cfg!(target_os = "macos")
    }

    fn uid(&self) -> Option<u32> {
        #[cfg(unix)]
        {
            #[allow(unsafe_code)]
            let uid = unsafe { libc::getuid() };
            Some(uid)
        }
        #[cfg(not(unix))]
        {
            None
        }
    }

    fn path_exists(&self, path: &Path) -> bool {
        path.exists()
    }

    fn read_text(&self, path: &Path) -> Option<String> {
        fs::read_to_string(path).ok()
    }

    fn run_installer_status(&self, installer_path: &Path) -> Option<String> {
        Self::run_installer_status_with_timeout(
            installer_path,
            Duration::from_millis(STATUS_READ_TIMEOUT_MS),
        )
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StateFile {
    schema_version: u64,
    plugin_version: String,
    users: Vec<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallerStatus {
    installed: bool,
    rule_installed: bool,
    right_installed: bool,
    plugin_version: Option<String>,
    bundled_plugin_version: Option<String>,
}

fn parse_state_file(text: &str) -> Option<StateFile> {
    // A future schema version is not ours to interpret: report it as not
    // covering this user rather than guessing at its shape.
    serde_json::from_str::<StateFile>(text)
        .ok()
        .filter(|state| state.schema_version == 1)
}

fn parse_installer_status(text: &str) -> Option<InstallerStatus> {
    serde_json::from_str::<InstallerStatus>(text).ok()
}

struct PendingBegin {
    id: u64,
    thread_id: String,
    revoked: bool,
}

#[derive(Default)]
struct CoordinatorState {
    running_turns: HashSet<String>,
    enabled_threads: HashSet<String>,
    /// Per-turn result of a begin that did not unlock: not retried this turn.
    turn_notes: HashMap<String, String>,
    owner: Option<String>,
    pending: Option<PendingBegin>,
    next_pending_id: u64,
    revision: u64,
    /// Tracks active `prepare_serialized` calls per thread so `revoke_revision`
    /// only records ABA updates while a prepare call is in flight and cleans up.
    in_prepare: HashMap<String, usize>,
    thread_revisions: HashMap<String, u64>,
    idle_generation: u64,
    disposed: bool,
}

impl CoordinatorState {
    fn is_eligible(&self, thread_id: &str) -> bool {
        self.running_turns.contains(thread_id) && self.enabled_threads.contains(thread_id)
    }

    fn revoke_revision(&mut self, thread_id: &str) {
        if self.in_prepare.contains_key(thread_id) {
            let entry = self
                .thread_revisions
                .entry(thread_id.to_owned())
                .or_insert(0);
            *entry = entry.saturating_add(1);
        }
    }
}

struct ThreadPrepareGuard<'a> {
    state: &'a Mutex<CoordinatorState>,
    thread_id: String,
}

impl<'a> ThreadPrepareGuard<'a> {
    fn enter(state: &'a Mutex<CoordinatorState>, thread_id: &str) -> Self {
        let mut guard = lock_unpoisoned(state);
        *guard.in_prepare.entry(thread_id.to_owned()).or_insert(0) += 1;
        Self {
            state,
            thread_id: thread_id.to_owned(),
        }
    }
}

impl Drop for ThreadPrepareGuard<'_> {
    fn drop(&mut self) {
        let mut guard = lock_unpoisoned(self.state);
        if let Some(count) = guard.in_prepare.get_mut(&self.thread_id) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                guard.in_prepare.remove(&self.thread_id);
                guard.thread_revisions.remove(&self.thread_id);
            }
        }
    }
}

struct RevokedSession {
    thread_id: String,
    had_pending: bool,
    had_owner: bool,
}

#[derive(Default)]
struct IdleSignalState {
    stop: bool,
    deadline: Option<Instant>,
    target: Option<(String, u64)>,
}

struct IdleSignal {
    state: Mutex<IdleSignalState>,
    cv: Condvar,
}

impl IdleSignal {
    fn new() -> Self {
        Self {
            state: Mutex::new(IdleSignalState::default()),
            cv: Condvar::new(),
        }
    }
}

#[derive(Clone, Copy)]
struct CachedStatus {
    status: LockedComputerUseStatus,
    at_ms: u64,
}

#[derive(Default)]
struct StatusCacheState {
    generation: u64,
    entry: Option<CachedStatus>,
}

struct CoordinatorInner {
    driver: Arc<dyn ComputerUseDriver>,
    resources_dir: PathBuf,
    probe: Arc<dyn SystemProbe>,
    audit_writer: LockedUseAuditWriter,
    setting_enabled: AtomicBool,
    dim_display: AtomicBool,
    /// Serializes `prepare` and non-pending `end` calls. Never acquired while
    /// holding `state`.
    serialize_lock: Mutex<()>,
    /// Fast in-memory state lock. Never held across `driver.*`, `probe.*`, or
    /// `serialize_lock`.
    state: Mutex<CoordinatorState>,
    idle_signal: Arc<IdleSignal>,
    idle_thread: Mutex<Option<JoinHandle<()>>>,
    idle_duration: Duration,
    shutdown_end_timeout: Duration,
    status_cache: Mutex<StatusCacheState>,
    cache_ttl_ms: u64,
    now_iso_fn: Arc<dyn Fn() -> String + Send + Sync>,
    now_ms_fn: Arc<dyn Fn() -> u64 + Send + Sync>,
}

impl CoordinatorInner {
    fn now_iso(&self) -> String {
        (self.now_iso_fn)()
    }

    fn now_ms(&self) -> u64 {
        (self.now_ms_fn)()
    }

    fn is_setting_enabled(&self) -> bool {
        self.setting_enabled.load(Ordering::Acquire)
    }

    fn installer_path(&self) -> PathBuf {
        self.resources_dir.join(LOCKED_USE_INSTALLER_NAME)
    }

    fn audit(&self, entry: LockedUseAuditEntry) {
        self.audit_writer.write(entry);
    }

    fn release_owner_locked(&self, state: &mut CoordinatorState) {
        state.owner = None;
        state.idle_generation = state.idle_generation.saturating_add(1);
        let mut sig = lock_unpoisoned(&self.idle_signal.state);
        sig.deadline = None;
        sig.target = None;
        self.idle_signal.cv.notify_all();
    }

    fn touch_idle(self: &Arc<Self>, expected_owner: &str) {
        {
            let mut state = lock_unpoisoned(&self.state);
            if state.owner.as_deref() != Some(expected_owner) {
                return;
            }
            state.idle_generation = state.idle_generation.saturating_add(1);
            let generation = state.idle_generation;
            let deadline = Instant::now().checked_add(self.idle_duration);
            let mut sig = lock_unpoisoned(&self.idle_signal.state);
            if sig.stop {
                return;
            }
            sig.deadline = deadline;
            sig.target = Some((expected_owner.to_owned(), generation));
            self.idle_signal.cv.notify_all();
        }
        let mut handle_slot = lock_unpoisoned(&self.idle_thread);
        if handle_slot.is_none() {
            let weak_inner = Arc::downgrade(self);
            let signal = Arc::clone(&self.idle_signal);
            if let Ok(handle) = crate::computer_use::types::spawn_computer_use_thread(
                "locked-use-idle",
                move || run_idle_loop(weak_inner, signal),
            ) {
                *handle_slot = Some(handle);
            }
        }
    }

    fn read_driver_status(&self) -> Option<ComputerUseLockedUseStatus> {
        self.driver.locked_use_status().ok()
    }

    fn read_installer_status(&self) -> Option<InstallerStatus> {
        let installer_path = self.installer_path();
        if !self.probe.path_exists(&installer_path) {
            return None;
        }
        let stdout = self.probe.run_installer_status(&installer_path)?;
        parse_installer_status(&stdout)
    }

    fn read_and_cache_status(&self) -> LockedComputerUseStatus {
        if !self.probe.is_macos() {
            return LockedComputerUseStatus::unsupported();
        }
        let Some(uid) = self.probe.uid() else {
            return LockedComputerUseStatus::unsupported();
        };
        let cache_gen = lock_unpoisoned(&self.status_cache).generation;
        let installation = self.read_installer_status();
        let helper = self.read_driver_status();
        let bundle = self
            .probe
            .path_exists(Path::new(LOCKED_USE_PLUGIN_BUNDLE_PATH));
        let state_text = self.probe.read_text(Path::new(LOCKED_USE_STATE_PATH));
        let state = state_text.as_deref().and_then(parse_state_file);
        let state_covers_user = state.as_ref().is_some_and(|s| s.users.contains(&uid));
        let compatible = installation.as_ref().is_some_and(|inst| {
            inst.plugin_version.as_ref().is_some_and(|pv| {
                inst.bundled_plugin_version.as_deref() == Some(pv.as_str())
                    && state.as_ref().map(|s| s.plugin_version.as_str()) == Some(pv.as_str())
            })
        });
        let installed = bundle
            && installation.as_ref().is_some_and(|inst| inst.installed)
            && state_covers_user
            && compatible;
        let needs_repair = !installed
            && (bundle
                || installation
                    .as_ref()
                    .is_some_and(|inst| inst.right_installed || inst.rule_installed)
                || state_text.is_some());
        let status = LockedComputerUseStatus {
            platform_supported: true,
            installed,
            needs_repair,
            signed: helper.as_ref().is_some_and(|h| h.signed),
            paused: helper.as_ref().is_some_and(|h| h.paused),
            active: helper.as_ref().is_some_and(|h| h.active),
        };
        let now = self.now_ms();
        let mut cache = lock_unpoisoned(&self.status_cache);
        if cache.generation == cache_gen {
            cache.entry = Some(CachedStatus { status, at_ms: now });
        }
        status
    }

    fn invalidate_status_cache(&self) {
        let mut cache = lock_unpoisoned(&self.status_cache);
        cache.generation = cache.generation.saturating_add(1);
        cache.entry = None;
    }

    fn get_cached_status(&self) -> Option<LockedComputerUseStatus> {
        let now = self.now_ms();
        let cache = lock_unpoisoned(&self.status_cache);
        cache
            .entry
            .filter(|cached| now.saturating_sub(cached.at_ms) < self.cache_ttl_ms)
            .map(|cached| cached.status)
    }

    fn is_installed_cached(&self) -> bool {
        if !self.probe.is_macos() {
            return false;
        }
        if let Some(cached) = self.get_cached_status() {
            return cached.installed;
        }
        self.read_and_cache_status().installed
    }

    fn record_helper_ended(&self, status: &ComputerUseLockedUseStatus) {
        let owner = {
            let mut state = lock_unpoisoned(&self.state);
            let Some(owner) = state.owner.clone() else {
                return;
            };
            self.release_owner_locked(&mut state);
            owner
        };
        let reason = status
            .last_end
            .as_ref()
            .map(|last| last.reason.clone())
            .unwrap_or_else(|| "helper_ended".to_owned());
        self.audit(LockedUseAuditEntry {
            at: self.now_iso(),
            thread_id: owner,
            event: "end".to_owned(),
            outcome: "inactive".to_owned(),
            stage: None,
            reason: Some(reason),
        });
    }

    fn prepare_serialized(self: &Arc<Self>, thread_id: &str) -> Option<String> {
        if !self.is_setting_enabled() {
            return None;
        }
        let _prepare_guard = ThreadPrepareGuard::enter(&self.state, thread_id);
        let (revision, thread_revision, other_owner) = {
            let state = lock_unpoisoned(&self.state);
            if state.disposed || !state.is_eligible(thread_id) {
                return None;
            }
            if let Some(note) = state.turn_notes.get(thread_id) {
                return Some(note.clone());
            }
            (
                state.revision,
                state.thread_revisions.get(thread_id).copied(),
                state.owner.as_deref().is_some_and(|o| o != thread_id),
            )
        };

        if other_owner {
            // Another thread's session may have ended on the helper's side (local
            // input, session cap); confirm before refusing this thread.
            let status = self.read_driver_status();
            if status.as_ref().is_none_or(|s| s.active) {
                return None;
            }
            if let Some(ref ended_status) = status {
                self.record_helper_ended(ended_status);
            }
        }

        if !self.is_setting_enabled() || !self.is_installed_cached() {
            return None;
        }

        let status = self.read_driver_status()?;
        let is_owner = {
            let state = lock_unpoisoned(&self.state);
            state.owner.as_deref() == Some(thread_id)
        };
        if is_owner {
            if status.active {
                self.touch_idle(thread_id);
                return None;
            }
            self.record_helper_ended(&status);
        }

        if !status.screen_locked || status.active {
            return None;
        }

        {
            let state = lock_unpoisoned(&self.state);
            if state.disposed
                || revision != state.revision
                || thread_revision != state.thread_revisions.get(thread_id).copied()
                || !state.is_eligible(thread_id)
                || !self.is_setting_enabled()
            {
                return None;
            }
        }

        self.begin_serialized(thread_id)
    }

    fn begin_serialized(self: &Arc<Self>, thread_id: &str) -> Option<String> {
        let pending_id = {
            let mut state = lock_unpoisoned(&self.state);
            if state.disposed || !state.is_eligible(thread_id) || !self.is_setting_enabled() {
                return None;
            }
            state.next_pending_id = state.next_pending_id.saturating_add(1);
            let id = state.next_pending_id;
            state.pending = Some(PendingBegin {
                id,
                thread_id: thread_id.to_owned(),
                revoked: false,
            });
            id
        };

        let result = if !is_valid_helper_thread_id(thread_id) {
            ComputerUseLockedUseBeginResult {
                outcome: "unavailable".to_owned(),
                stage: Some("invalid_thread_id".to_owned()),
            }
        } else {
            let input = ComputerUseLockedUseBeginInput {
                thread_id: thread_id.to_owned(),
                overlay_title: LOCKED_USE_OVERLAY_TITLE.to_owned(),
                overlay_subtitle: LOCKED_USE_OVERLAY_SUBTITLE.to_owned(),
                dim_display: Some(self.dim_display.load(Ordering::Acquire)),
            };
            match self.driver.locked_use_begin(&input) {
                Ok(res) => res,
                Err(error) => ComputerUseLockedUseBeginResult {
                    outcome: "failed".to_owned(),
                    stage: Some(valid_error_code(&error).unwrap_or("host_error").to_owned()),
                },
            }
        };

        let is_unlocked = result.outcome == "unlocked" || result.outcome == "already_active";
        let note = (!is_unlocked).then(|| locked_use_note(&result)).flatten();
        let relock_reason = {
            let mut state = lock_unpoisoned(&self.state);
            let was_revoked = if state.pending.as_ref().is_some_and(|p| p.id == pending_id) {
                state.pending.take().is_none_or(|p| p.revoked)
            } else {
                true
            };
            if is_unlocked {
                state.owner = Some(thread_id.to_owned());
                if was_revoked
                    || state.disposed
                    || !state.is_eligible(thread_id)
                    || !self.is_setting_enabled()
                {
                    Some(if state.disposed {
                        "shutdown"
                    } else {
                        "turn_end"
                    })
                } else {
                    None
                }
            } else {
                if let Some(ref note_text) = note
                    && !was_revoked
                    && state.is_eligible(thread_id)
                    && self.is_setting_enabled()
                {
                    state
                        .turn_notes
                        .insert(thread_id.to_owned(), note_text.clone());
                }
                None
            }
        };

        self.audit(LockedUseAuditEntry {
            at: self.now_iso(),
            thread_id: thread_id.to_owned(),
            event: "begin".to_owned(),
            outcome: result.outcome.clone(),
            stage: result.stage.clone().filter(|s| !s.is_empty()),
            reason: None,
        });

        if is_unlocked {
            if let Some(reason) = relock_reason {
                // The turn ended or Computer Use was turned off while the helper was
                // unlocking: relock right away instead of leaving the Mac open.
                self.end_serialized(thread_id, reason);
                return None;
            }
            self.touch_idle(thread_id);
            return None;
        }

        note
    }

    fn revoke_active_locked(
        &self,
        state: &mut CoordinatorState,
        filter_thread: Option<&str>,
    ) -> Option<RevokedSession> {
        let mut matched_thread: Option<String> = None;
        let mut had_pending = false;
        let mut had_owner = false;

        if let Some(ref mut pending) = state.pending
            && !pending.revoked
            && filter_thread.is_none_or(|tid| pending.thread_id == tid)
        {
            pending.revoked = true;
            had_pending = true;
            matched_thread = Some(pending.thread_id.clone());
        }
        if let Some(owner) = state.owner.as_deref()
            && filter_thread.is_none_or(|tid| owner == tid)
        {
            let owner = owner.to_owned();
            self.release_owner_locked(state);
            had_owner = true;
            matched_thread.get_or_insert(owner);
        }

        matched_thread.map(|thread_id| RevokedSession {
            thread_id,
            had_pending,
            had_owner,
        })
    }

    fn finish_revoked_end(&self, revoked: RevokedSession, reason: &str) {
        if revoked.had_pending {
            // The native end action runs concurrently and cancels a begin waiting
            // inside loginwindow; serializing here would wait for the unlock first.
            let _ = call_end_on_driver(&*self.driver, reason);
        }
        if revoked.had_owner {
            let _guard = lock_unpoisoned(&self.serialize_lock);
            let outcome = call_end_on_driver(&*self.driver, reason);
            self.audit(LockedUseAuditEntry {
                at: self.now_iso(),
                thread_id: revoked.thread_id,
                event: "end".to_owned(),
                outcome,
                stage: None,
                reason: Some(reason.to_owned()),
            });
        }
    }

    fn end_serialized(&self, thread_id: &str, reason: &str) {
        {
            let mut state = lock_unpoisoned(&self.state);
            if state.owner.as_deref() != Some(thread_id) {
                return;
            }
            self.release_owner_locked(&mut state);
        }
        let outcome = call_end_on_driver(&*self.driver, reason);
        self.audit(LockedUseAuditEntry {
            at: self.now_iso(),
            thread_id: thread_id.to_owned(),
            event: "end".to_owned(),
            outcome,
            stage: None,
            reason: Some(reason.to_owned()),
        });
    }

    fn end(&self, thread_id: &str, reason: &str) {
        let revoked = {
            let mut state = lock_unpoisoned(&self.state);
            self.revoke_active_locked(&mut state, Some(thread_id))
        };
        if let Some(revoked) = revoked {
            self.finish_revoked_end(revoked, reason);
        }
    }

    fn end_if_idle(&self, thread_id: &str, expected_generation: u64) {
        let _guard = lock_unpoisoned(&self.serialize_lock);
        let should_end = {
            let state = lock_unpoisoned(&self.state);
            state.owner.as_deref() == Some(thread_id)
                && state.idle_generation == expected_generation
        };
        if should_end {
            self.end_serialized(thread_id, "idle");
        }
    }
}

fn call_end_on_driver(driver: &dyn ComputerUseDriver, reason: &str) -> String {
    let input = ComputerUseLockedUseEndInput {
        reason: reason.to_owned(),
    };
    match driver.locked_use_end(&input) {
        Ok(res) => res.outcome,
        // The helper answers `internal` when the relock itself failed.
        Err(error) => {
            if valid_error_code(&error) == Some("internal") {
                "relock_failed".to_owned()
            } else {
                "error".to_owned()
            }
        }
    }
}

fn run_idle_loop(weak_inner: Weak<CoordinatorInner>, signal: Arc<IdleSignal>) {
    loop {
        let expired = {
            let mut guard = lock_unpoisoned(&signal.state);
            loop {
                if guard.stop {
                    return;
                }
                let Some(deadline) = guard.deadline else {
                    guard = match signal.cv.wait(guard) {
                        Ok(g) => g,
                        Err(poisoned) => poisoned.into_inner(),
                    };
                    continue;
                };
                let now = Instant::now();
                if now >= deadline {
                    guard.deadline = None;
                    break guard.target.take();
                }
                let remaining = deadline.saturating_duration_since(now);
                let (next_guard, _) = match signal.cv.wait_timeout(guard, remaining) {
                    Ok(pair) => pair,
                    Err(poisoned) => poisoned.into_inner(),
                };
                guard = next_guard;
            }
        };
        if let Some((owner, generation)) = expired {
            let Some(inner) = weak_inner.upgrade() else {
                return;
            };
            inner.end_if_idle(&owner, generation);
        }
    }
}

/// Decides when the host unlocks a locked Mac for a Computer Use turn and when
/// it relocks it. One thread owns the session at a time.
pub struct LockedUseCoordinator {
    inner: Arc<CoordinatorInner>,
}

impl LockedUseCoordinator {
    /// Creates a production coordinator backed by `OsSystemProbe` and
    /// `LockedUseAuditWriter` in `state_dir`.
    pub fn new(
        driver: Arc<dyn ComputerUseDriver>,
        state_dir: PathBuf,
        resources_dir: PathBuf,
    ) -> Self {
        let start = Instant::now();
        Self::build(
            driver,
            state_dir,
            resources_dir,
            Arc::new(OsSystemProbe),
            Duration::from_millis(LOCKED_USE_IDLE_MS),
            Duration::from_millis(SHUTDOWN_END_TIMEOUT_MS),
            DEFAULT_INSTALLED_CACHE_MS,
            Arc::new(poracode_hostdb_writer::writer::now_iso),
            Arc::new(move || u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX)),
        )
    }

    /// Creates a coordinator with injected probe, timers, and clocks for tests.
    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub fn new_for_test(
        driver: Arc<dyn ComputerUseDriver>,
        state_dir: PathBuf,
        resources_dir: PathBuf,
        probe: Arc<dyn SystemProbe>,
        idle_duration: Duration,
        cache_ttl_ms: u64,
        now_iso_fn: Arc<dyn Fn() -> String + Send + Sync>,
        now_ms_fn: Arc<dyn Fn() -> u64 + Send + Sync>,
    ) -> Self {
        Self::build(
            driver,
            state_dir,
            resources_dir,
            probe,
            idle_duration,
            Duration::from_millis(SHUTDOWN_END_TIMEOUT_MS),
            cache_ttl_ms,
            now_iso_fn,
            now_ms_fn,
        )
    }

    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    fn new_for_test_with_shutdown_timeout(
        driver: Arc<dyn ComputerUseDriver>,
        state_dir: PathBuf,
        resources_dir: PathBuf,
        probe: Arc<dyn SystemProbe>,
        idle_duration: Duration,
        shutdown_end_timeout: Duration,
        cache_ttl_ms: u64,
        now_iso_fn: Arc<dyn Fn() -> String + Send + Sync>,
        now_ms_fn: Arc<dyn Fn() -> u64 + Send + Sync>,
    ) -> Self {
        Self::build(
            driver,
            state_dir,
            resources_dir,
            probe,
            idle_duration,
            shutdown_end_timeout,
            cache_ttl_ms,
            now_iso_fn,
            now_ms_fn,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn build(
        driver: Arc<dyn ComputerUseDriver>,
        state_dir: PathBuf,
        resources_dir: PathBuf,
        probe: Arc<dyn SystemProbe>,
        idle_duration: Duration,
        shutdown_end_timeout: Duration,
        cache_ttl_ms: u64,
        now_iso_fn: Arc<dyn Fn() -> String + Send + Sync>,
        now_ms_fn: Arc<dyn Fn() -> u64 + Send + Sync>,
    ) -> Self {
        let audit_writer = LockedUseAuditWriter::new(state_dir);
        let idle_signal = Arc::new(IdleSignal::new());
        let inner = Arc::new(CoordinatorInner {
            driver,
            resources_dir,
            probe,
            audit_writer,
            setting_enabled: AtomicBool::new(false),
            dim_display: AtomicBool::new(false),
            serialize_lock: Mutex::new(()),
            state: Mutex::new(CoordinatorState::default()),
            idle_signal,
            idle_thread: Mutex::new(None),
            idle_duration,
            shutdown_end_timeout,
            status_cache: Mutex::new(StatusCacheState::default()),
            cache_ttl_ms,
            now_iso_fn,
            now_ms_fn,
        });
        Self { inner }
    }

    fn spawn_revoked_relock(&self, revoked: RevokedSession, reason: &'static str) {
        let inner = Arc::clone(&self.inner);
        let _ =
            crate::computer_use::types::spawn_computer_use_thread("locked-use-relock", move || {
                inner.finish_revoked_end(revoked, reason)
            });
    }

    /// Thread that currently owns the unlocked session, if any.
    #[cfg(test)]
    pub fn owner_thread_id(&self) -> Option<String> {
        lock_unpoisoned(&self.inner.state).owner.clone()
    }

    /// Updates stored `computerUseLockedUse` and `computerUseLockedUseDimDisplay`
    /// flags; disabling triggers `setting_changed(false)`.
    pub fn set_setting_flags(&self, enabled: bool, dim_display: bool) {
        self.inner.setting_enabled.store(enabled, Ordering::Release);
        self.inner.dim_display.store(dim_display, Ordering::Release);
        if !enabled {
            self.setting_changed(false);
        }
    }

    /// Non-blocking variant for settings commit hooks: updates flags, clears
    /// cached per-turn error notes, and fences/revokes active sessions synchronously,
    /// then runs helper relock off-thread if needed.
    pub fn set_setting_flags_detached(&self, enabled: bool, dim_display: bool) {
        self.inner.setting_enabled.store(enabled, Ordering::Release);
        self.inner.dim_display.store(dim_display, Ordering::Release);
        if enabled {
            return;
        }
        let revoked = {
            let mut state = lock_unpoisoned(&self.inner.state);
            state.revision = state.revision.saturating_add(1);
            state.turn_notes.clear();
            self.inner.revoke_active_locked(&mut state, None)
        };
        if let Some(revoked) = revoked {
            self.spawn_revoked_relock(revoked, "disabled");
        }
    }

    /// Turn start/end from supervisor thread state (stop and interrupt end a turn too).
    #[cfg(test)]
    pub fn set_turn_active(&self, thread_id: &str, active: bool) {
        if let Some(revoked) = self.apply_turn_state(thread_id, active) {
            self.inner.finish_revoked_end(revoked, "turn_end");
        }
    }

    /// Non-blocking variant for `EventBus` / `publish_thread_state`: mutates
    /// eligibility and fences active/pending sessions synchronously in caller
    /// order, then runs helper relock off-thread.
    pub fn set_turn_active_detached(&self, thread_id: &str, active: bool) {
        if let Some(revoked) = self.apply_turn_state(thread_id, active) {
            self.spawn_revoked_relock(revoked, "turn_end");
        }
    }

    fn apply_turn_state(&self, thread_id: &str, active: bool) -> Option<RevokedSession> {
        if active {
            let mut state = lock_unpoisoned(&self.inner.state);
            state.running_turns.insert(thread_id.to_owned());
            return None;
        }
        let mut state = lock_unpoisoned(&self.inner.state);
        state.revoke_revision(thread_id);
        state.running_turns.remove(thread_id);
        state.turn_notes.remove(thread_id);
        self.inner.revoke_active_locked(&mut state, Some(thread_id))
    }

    /// Supervisor restart: no turn survives it.
    #[cfg(test)]
    pub fn reset_turns(&self) {
        if let Some(revoked) = self.clear_turns_locked() {
            self.inner.finish_revoked_end(revoked, "turn_end");
        }
    }

    /// Non-blocking turn-reset variant for shutdown/restart paths.
    pub fn reset_turns_detached(&self) {
        if let Some(revoked) = self.clear_turns_locked() {
            self.spawn_revoked_relock(revoked, "turn_end");
        }
    }

    fn clear_turns_locked(&self) -> Option<RevokedSession> {
        let mut state = lock_unpoisoned(&self.inner.state);
        state.revision = state.revision.saturating_add(1);
        state.running_turns.clear();
        state.turn_notes.clear();
        self.inner.revoke_active_locked(&mut state, None)
    }

    /// `computer_use.enable` / `disable` for a thread.
    pub fn set_session_enabled(&self, thread_id: &str, enabled: bool) {
        if enabled {
            let mut state = lock_unpoisoned(&self.inner.state);
            state.enabled_threads.insert(thread_id.to_owned());
        } else {
            {
                let mut state = lock_unpoisoned(&self.inner.state);
                state.enabled_threads.remove(thread_id);
                state.revoke_revision(thread_id);
            }
            self.end(thread_id, "disabled");
        }
    }

    /// The user ended Computer Use (Escape or the badge's exit). The ingress
    /// kills the helper right after this, and the helper relocks on stdin EOF,
    /// so this records the end without asking the helper to do it.
    pub fn revoke_threads(&self, thread_ids: &[String]) {
        let mut ended_owners = Vec::new();
        {
            let mut state = lock_unpoisoned(&self.inner.state);
            for thread_id in thread_ids {
                state.enabled_threads.remove(thread_id);
                state.revoke_revision(thread_id);
                if let Some(ref mut pending) = state.pending
                    && pending.thread_id == *thread_id
                {
                    pending.revoked = true;
                }
                state.turn_notes.remove(thread_id);
                if state.owner.as_deref() == Some(thread_id.as_str()) {
                    self.inner.release_owner_locked(&mut state);
                    ended_owners.push(thread_id.clone());
                }
            }
        }
        for thread_id in ended_owners {
            self.inner.audit(LockedUseAuditEntry {
                at: self.inner.now_iso(),
                thread_id,
                event: "end".to_owned(),
                outcome: "helper_stopped".to_owned(),
                stage: None,
                reason: Some("disabled".to_owned()),
            });
        }
    }

    /// Runs before every tool call. Returns a result note when the Mac stays
    /// locked for a reason the agent should report, otherwise `None`.
    pub fn prepare(&self, thread_id: &str, tool_name: &str) -> Option<String> {
        if !self.inner.probe.is_macos() || EXEMPT_TOOLS.contains(&tool_name) {
            return None;
        }
        {
            let state = lock_unpoisoned(&self.inner.state);
            if state.disposed || !state.is_eligible(thread_id) {
                return None;
            }
        }
        let _guard = lock_unpoisoned(&self.inner.serialize_lock);
        self.inner.prepare_serialized(thread_id)
    }

    /// Ends the session if `thread_id` owns it or has a pending unlock.
    pub fn end(&self, thread_id: &str, reason: &str) {
        self.inner.end(thread_id, reason);
    }

    /// A settings update disables the installed capability immediately.
    pub fn setting_changed(&self, enabled: bool) {
        if enabled {
            return;
        }
        self.inner.setting_enabled.store(false, Ordering::Release);
        let revoked = {
            let mut state = lock_unpoisoned(&self.inner.state);
            state.revision = state.revision.saturating_add(1);
            state.turn_notes.clear();
            self.inner.revoke_active_locked(&mut state, None)
        };
        if let Some(revoked) = revoked {
            self.inner.finish_revoked_end(revoked, "disabled");
        }
    }

    /// Host shutdown: relock now within 3 seconds without waiting behind queued work.
    pub fn shutdown(&self) {
        let owner = {
            let mut state = lock_unpoisoned(&self.inner.state);
            if state.disposed {
                return;
            }
            state.disposed = true;
            let owner = state
                .owner
                .clone()
                .or_else(|| state.pending.as_ref().map(|p| p.thread_id.clone()));
            if let Some(ref mut pending) = state.pending {
                pending.revoked = true;
            }
            if owner.is_none() {
                return;
            }
            self.inner.release_owner_locked(&mut state);
            owner
        };
        if let Some(owner_thread_id) = owner {
            let driver = Arc::clone(&self.inner.driver);
            let (tx, rx) = mpsc::channel();
            let spawn_res = crate::computer_use::types::spawn_computer_use_thread(
                "locked-use-shutdown-end",
                move || {
                    let outcome = call_end_on_driver(&*driver, "shutdown");
                    let _ = tx.send(outcome);
                },
            );
            let outcome = match spawn_res {
                Ok(_handle) => match rx.recv_timeout(self.inner.shutdown_end_timeout) {
                    Ok(outcome) => outcome,
                    Err(_) => "timeout".to_owned(),
                },
                Err(_) => call_end_on_driver(&*self.inner.driver, "shutdown"),
            };
            self.inner.audit(LockedUseAuditEntry {
                at: self.inner.now_iso(),
                thread_id: owner_thread_id,
                event: "end".to_owned(),
                outcome,
                stage: None,
                reason: Some("shutdown".to_owned()),
            });
            self.inner.audit_writer.flush();
        }
    }

    /// Returns the settings-facing Locked Computer Use status (cached for 30s).
    pub fn get_locked_use_status(&self) -> LockedComputerUseStatus {
        if !self.inner.probe.is_macos() || self.inner.probe.uid().is_none() {
            return LockedComputerUseStatus::unsupported();
        }
        if let Some(cached) = self.inner.get_cached_status() {
            return cached;
        }
        self.inner.read_and_cache_status()
    }

    /// Clears the status cache and reads fresh Locked Computer Use status.
    pub fn refresh_locked_use_status(&self) -> LockedComputerUseStatus {
        self.inner.invalidate_status_cache();
        self.inner.read_and_cache_status()
    }

    /// Disables the setting, invalidates the status cache, and reads fresh status
    /// prior to running the uninstaller.
    pub fn prepare_uninstall(&self) -> LockedComputerUseStatus {
        self.setting_changed(false);
        self.inner.invalidate_status_cache();
        self.inner.read_and_cache_status()
    }

    #[cfg(test)]
    fn flush_audit_for_test(&self) {
        self.inner.audit_writer.flush_fully();
    }
}

impl Drop for LockedUseCoordinator {
    fn drop(&mut self) {
        {
            let mut sig = lock_unpoisoned(&self.inner.idle_signal.state);
            sig.stop = true;
            sig.deadline = None;
            sig.target = None;
            self.inner.idle_signal.cv.notify_all();
        }
        if let Some(handle) = lock_unpoisoned(&self.inner.idle_thread).take() {
            let _ = handle.join();
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;
    use crate::computer_use::types::{
        ComputerUseDriverStatus, ComputerUseInteractiveResult, ComputerUseLockedUseEndResult,
        ComputerUseLockedUseLastEnd, ComputerUseWindow, ComputerUseWindowState,
    };
    use serde_json::{Value, json};
    use std::sync::atomic::{AtomicU64, AtomicUsize};

    const RESOURCES: &str = "/App/Resources/locked-computer-use";

    fn default_helper_status() -> ComputerUseLockedUseStatus {
        ComputerUseLockedUseStatus {
            supported: true,
            signed: true,
            paused: false,
            active: false,
            screen_locked: true,
            last_end: None,
        }
    }

    fn installer_status_json(
        installed: bool,
        rule_installed: bool,
        right_installed: bool,
        plugin_version: Option<&str>,
        bundled_plugin_version: Option<&str>,
    ) -> String {
        json!({
            "installed": installed,
            "bundleInstalled": plugin_version.is_some(),
            "ruleInstalled": rule_installed,
            "rightInstalled": right_installed,
            "pluginVersion": plugin_version,
            "bundledPluginVersion": bundled_plugin_version,
        })
        .to_string()
    }

    fn state_file_json(schema_version: u64, plugin_version: &str, users: &[u32]) -> String {
        json!({
            "schemaVersion": schema_version,
            "pluginVersion": plugin_version,
            "installedAt": "2026-11-04T00:00:00Z",
            "backup": "original.plist",
            "users": users,
        })
        .to_string()
    }

    struct FakeProbe {
        macos: AtomicBool,
        uid: Mutex<Option<u32>>,
        files: Mutex<HashMap<PathBuf, String>>,
        installer_stdout: Mutex<Option<String>>,
        installer_calls: AtomicUsize,
        installer_gate: Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>,
    }

    impl FakeProbe {
        fn new_installed() -> Self {
            let mut files = HashMap::new();
            files.insert(
                PathBuf::from(RESOURCES).join(LOCKED_USE_INSTALLER_NAME),
                String::new(),
            );
            files.insert(PathBuf::from(LOCKED_USE_PLUGIN_BUNDLE_PATH), String::new());
            files.insert(
                PathBuf::from(LOCKED_USE_STATE_PATH),
                state_file_json(1, "1.0.0", &[501]),
            );
            Self {
                macos: AtomicBool::new(true),
                uid: Mutex::new(Some(501)),
                files: Mutex::new(files),
                installer_stdout: Mutex::new(Some(installer_status_json(
                    true,
                    true,
                    true,
                    Some("1.0.0"),
                    Some("1.0.0"),
                ))),
                installer_calls: AtomicUsize::new(0),
                installer_gate: Mutex::new(None),
            }
        }

        fn empty_macos() -> Self {
            Self {
                macos: AtomicBool::new(true),
                uid: Mutex::new(Some(501)),
                files: Mutex::new(HashMap::new()),
                installer_stdout: Mutex::new(None),
                installer_calls: AtomicUsize::new(0),
                installer_gate: Mutex::new(None),
            }
        }
    }

    impl SystemProbe for FakeProbe {
        fn is_macos(&self) -> bool {
            self.macos.load(Ordering::Acquire)
        }

        fn uid(&self) -> Option<u32> {
            *self.uid.lock().expect("uid lock")
        }

        fn path_exists(&self, path: &Path) -> bool {
            self.files.lock().expect("files lock").contains_key(path)
        }

        fn read_text(&self, path: &Path) -> Option<String> {
            self.files.lock().expect("files lock").get(path).cloned()
        }

        fn run_installer_status(&self, _installer_path: &Path) -> Option<String> {
            self.installer_calls.fetch_add(1, Ordering::SeqCst);
            let gate = self.installer_gate.lock().expect("gate lock").take();
            if let Some((entered_tx, release_rx)) = gate {
                let _ = entered_tx.send(());
                let _ = release_rx.recv();
            }
            self.installer_stdout.lock().expect("stdout lock").clone()
        }
    }

    type BeginGate = (
        mpsc::Sender<()>,
        mpsc::Receiver<Result<ComputerUseLockedUseBeginResult, ComputerUseDriverError>>,
    );

    struct FakeDriver {
        helper: Mutex<Result<ComputerUseLockedUseStatus, ComputerUseDriverError>>,
        begin_result: Mutex<Result<ComputerUseLockedUseBeginResult, ComputerUseDriverError>>,
        begin_calls: Mutex<Vec<ComputerUseLockedUseBeginInput>>,
        end_calls: Mutex<Vec<ComputerUseLockedUseEndInput>>,
        end_error: Mutex<Option<ComputerUseDriverError>>,
        status_calls: AtomicUsize,
        begin_gate: Mutex<Option<BeginGate>>,
        /// Holds the next end until the sender is dropped.
        end_gate: Mutex<Option<mpsc::Receiver<()>>>,
    }

    impl FakeDriver {
        fn new() -> Self {
            Self {
                helper: Mutex::new(Ok(default_helper_status())),
                begin_result: Mutex::new(Ok(ComputerUseLockedUseBeginResult {
                    outcome: "unlocked".to_owned(),
                    stage: None,
                })),
                begin_calls: Mutex::new(Vec::new()),
                end_calls: Mutex::new(Vec::new()),
                end_error: Mutex::new(None),
                status_calls: AtomicUsize::new(0),
                begin_gate: Mutex::new(None),
                end_gate: Mutex::new(None),
            }
        }

        fn unsupported_err() -> ComputerUseDriverError {
            ComputerUseDriverError::Unavailable {
                code: "unused".to_owned(),
                message: "unused in test".to_owned(),
            }
        }
    }

    impl ComputerUseDriver for FakeDriver {
        fn describe_status(&self) -> Result<ComputerUseDriverStatus, ComputerUseDriverError> {
            Err(Self::unsupported_err())
        }
        fn list_apps(&self, _input: &Value) -> Result<Value, ComputerUseDriverError> {
            Err(Self::unsupported_err())
        }
        fn list_windows(&self) -> Result<Value, ComputerUseDriverError> {
            Err(Self::unsupported_err())
        }
        fn get_window(&self, _input: &Value) -> Result<ComputerUseWindow, ComputerUseDriverError> {
            Err(Self::unsupported_err())
        }
        fn get_window_state(
            &self,
            _input: &Value,
        ) -> Result<ComputerUseWindowState, ComputerUseDriverError> {
            Err(Self::unsupported_err())
        }
        fn find_elements(&self, _input: &Value) -> Result<Value, ComputerUseDriverError> {
            Err(Self::unsupported_err())
        }
        fn invoke_element(
            &self,
            _input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            Err(Self::unsupported_err())
        }
        fn set_element_value(
            &self,
            _input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            Err(Self::unsupported_err())
        }
        fn activate_window(
            &self,
            _input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            Err(Self::unsupported_err())
        }
        fn launch_app(&self, _input: &Value) -> Result<Value, ComputerUseDriverError> {
            Err(Self::unsupported_err())
        }
        fn click(
            &self,
            _input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            Err(Self::unsupported_err())
        }
        fn press_key(
            &self,
            _input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            Err(Self::unsupported_err())
        }
        fn type_text(
            &self,
            _input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            Err(Self::unsupported_err())
        }
        fn scroll(
            &self,
            _input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            Err(Self::unsupported_err())
        }
        fn drag(
            &self,
            _input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            Err(Self::unsupported_err())
        }

        fn locked_use_begin(
            &self,
            input: &ComputerUseLockedUseBeginInput,
        ) -> Result<ComputerUseLockedUseBeginResult, ComputerUseDriverError> {
            self.begin_calls
                .lock()
                .expect("begin_calls")
                .push(input.clone());
            let gate = self.begin_gate.lock().expect("begin_gate").take();
            let result = if let Some((entered_tx, release_rx)) = gate {
                let _ = entered_tx.send(());
                release_rx
                    .recv()
                    .unwrap_or(Err(ComputerUseDriverError::Cancelled))
            } else {
                self.begin_result.lock().expect("begin_result").clone()
            };
            if let Ok(ref res) = result
                && (res.outcome == "unlocked" || res.outcome == "already_active")
                && let Ok(ref mut status) = *self.helper.lock().expect("helper")
            {
                status.active = true;
                status.screen_locked = false;
            }
            result
        }

        fn locked_use_end(
            &self,
            input: &ComputerUseLockedUseEndInput,
        ) -> Result<ComputerUseLockedUseEndResult, ComputerUseDriverError> {
            self.end_calls
                .lock()
                .expect("end_calls")
                .push(input.clone());
            let gate = self.end_gate.lock().expect("end_gate").take();
            if let Some(gate) = gate {
                let _ = gate.recv_timeout(Duration::from_secs(30));
            }
            if let Some(err) = self.end_error.lock().expect("end_error").take() {
                return Err(err);
            }
            let mut helper = self.helper.lock().expect("helper");
            let was_active = match *helper {
                Ok(ref mut status) => {
                    let was = status.active;
                    status.active = false;
                    status.screen_locked = true;
                    was
                }
                Err(_) => false,
            };
            Ok(ComputerUseLockedUseEndResult {
                outcome: if was_active { "relocked" } else { "inactive" }.to_owned(),
            })
        }

        fn locked_use_status(&self) -> Result<ComputerUseLockedUseStatus, ComputerUseDriverError> {
            self.status_calls.fetch_add(1, Ordering::SeqCst);
            self.helper.lock().expect("helper").clone()
        }

        fn dispose(&self) {}
        fn close(&self) {}
    }

    struct TestHarness {
        state_dir: PathBuf,
        driver: Arc<FakeDriver>,
        probe: Arc<FakeProbe>,
        now_ms: Arc<AtomicU64>,
        coordinator: LockedUseCoordinator,
        // Dropped last: Windows cannot delete a folder with open files in it.
        _temp: tempfile::TempDir,
    }

    impl TestHarness {
        fn new() -> Self {
            Self::with_idle(Duration::from_millis(LOCKED_USE_IDLE_MS))
        }

        fn with_idle(idle_duration: Duration) -> Self {
            let temp = tempfile::tempdir().expect("tempdir");
            let state_dir = temp.path().join("computer-use");
            let driver = Arc::new(FakeDriver::new());
            let probe = Arc::new(FakeProbe::new_installed());
            let now_ms = Arc::new(AtomicU64::new(0));
            let now_ms_clone = Arc::clone(&now_ms);
            let coordinator = LockedUseCoordinator::new_for_test(
                Arc::clone(&driver) as Arc<dyn ComputerUseDriver>,
                state_dir.clone(),
                PathBuf::from(RESOURCES),
                Arc::clone(&probe) as Arc<dyn SystemProbe>,
                idle_duration,
                DEFAULT_INSTALLED_CACHE_MS,
                Arc::new(|| "2026-11-04T12:00:00.000Z".to_owned()),
                Arc::new(move || now_ms_clone.load(Ordering::Acquire)),
            );
            coordinator.set_setting_flags(true, false);
            Self {
                _temp: temp,
                state_dir,
                driver,
                probe,
                now_ms,
                coordinator,
            }
        }

        fn start_turn(&self, thread_id: &str) {
            self.coordinator.set_turn_active(thread_id, true);
            self.coordinator.set_session_enabled(thread_id, true);
        }

        fn read_audit_lines(&self) -> Vec<Value> {
            self.coordinator.flush_audit_for_test();
            let path = self.state_dir.join(LOCKED_USE_AUDIT_FILE_NAME);
            let Ok(text) = fs::read_to_string(path) else {
                return Vec::new();
            };
            text.lines()
                .filter(|line| !line.trim().is_empty())
                .map(|line| serde_json::from_str::<Value>(line).expect("audit json"))
                .collect()
        }
    }

    #[test]
    fn unlocks_locked_mac_once_for_eligible_thread_and_audits() {
        let h = TestHarness::new();
        h.start_turn("t1");
        assert_eq!(h.coordinator.prepare("t1", "list_windows"), None);
        assert_eq!(h.coordinator.owner_thread_id().as_deref(), Some("t1"));
        assert_eq!(h.coordinator.prepare("t1", "click"), None);
        assert_eq!(h.coordinator.prepare("t1", "get_window_state"), None);

        let calls = h.driver.begin_calls.lock().expect("begin_calls");
        assert_eq!(calls.len(), 1);
        assert_eq!(
            calls[0],
            ComputerUseLockedUseBeginInput {
                thread_id: "t1".to_owned(),
                overlay_title: LOCKED_USE_OVERLAY_TITLE.to_owned(),
                overlay_subtitle: LOCKED_USE_OVERLAY_SUBTITLE.to_owned(),
                dim_display: Some(false),
            }
        );

        let lines = h.read_audit_lines();
        assert_eq!(
            lines,
            vec![json!({
                "at": "2026-11-04T12:00:00.000Z",
                "threadId": "t1",
                "event": "begin",
                "outcome": "unlocked"
            })]
        );
    }

    #[test]
    fn passes_dim_display_opt_in_to_native_guard() {
        let h = TestHarness::new();
        h.coordinator.set_setting_flags(true, true);
        h.start_turn("t1");
        assert_eq!(h.coordinator.prepare("t1", "list_windows"), None);
        let calls = h.driver.begin_calls.lock().expect("begin_calls");
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].dim_display, Some(true));
    }

    #[test]
    fn does_nothing_when_setting_off_not_installed_or_not_macos() {
        // Setting off
        let h = TestHarness::new();
        h.coordinator.set_setting_flags(false, false);
        h.start_turn("t1");
        assert_eq!(h.coordinator.prepare("t1", "click"), None);
        assert!(h.driver.begin_calls.lock().expect("begin_calls").is_empty());

        // Plug-in not installed
        let h2 = TestHarness::new();
        h2.probe.files.lock().expect("files").clear();
        h2.start_turn("t1");
        assert_eq!(h2.coordinator.prepare("t1", "click"), None);
        assert!(
            h2.driver
                .begin_calls
                .lock()
                .expect("begin_calls")
                .is_empty()
        );

        // Not macOS
        let h3 = TestHarness::new();
        h3.probe.macos.store(false, Ordering::Release);
        h3.start_turn("t1");
        assert_eq!(h3.coordinator.prepare("t1", "click"), None);
        assert!(
            h3.driver
                .begin_calls
                .lock()
                .expect("begin_calls")
                .is_empty()
        );
    }

    #[test]
    fn never_starts_unlock_after_stop_during_readiness_read() {
        let h = Arc::new(TestHarness::new());
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        *h.probe.installer_gate.lock().expect("gate") = Some((entered_tx, release_rx));
        h.start_turn("t1");

        let h_bg = Arc::clone(&h);
        let handle = thread::spawn(move || h_bg.coordinator.prepare("t1", "click"));
        entered_rx.recv().expect("entered readiness");
        h.coordinator.set_turn_active("t1", false);
        let _ = release_tx.send(());

        assert_eq!(handle.join().expect("join"), None);
        assert!(h.driver.begin_calls.lock().expect("begin_calls").is_empty());
    }

    #[test]
    fn does_not_cancel_readiness_when_unrelated_thread_finishes() {
        let h = Arc::new(TestHarness::new());
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        *h.probe.installer_gate.lock().expect("gate") = Some((entered_tx, release_rx));
        h.start_turn("t1");

        let h_bg = Arc::clone(&h);
        let handle = thread::spawn(move || h_bg.coordinator.prepare("t1", "click"));
        entered_rx.recv().expect("entered readiness");
        h.coordinator.set_turn_active("unrelated", false);
        let _ = release_tx.send(());

        assert_eq!(handle.join().expect("join"), None);
        assert_eq!(h.driver.begin_calls.lock().expect("begin_calls").len(), 1);
    }

    #[test]
    fn cancels_pending_native_begin_promptly_on_stop_disable_setting_and_reset() {
        for trigger in ["stop", "disable", "setting", "reset"] {
            let h = Arc::new(TestHarness::new());
            let (entered_tx, entered_rx) = mpsc::channel();
            let (release_tx, release_rx) = mpsc::channel();
            *h.driver.begin_gate.lock().expect("begin_gate") = Some((entered_tx, release_rx));
            h.start_turn("t1");

            let h_bg = Arc::clone(&h);
            let handle = thread::spawn(move || h_bg.coordinator.prepare("t1", "click"));
            entered_rx.recv().expect("entered begin");

            match trigger {
                "stop" => h.coordinator.set_turn_active("t1", false),
                "disable" => h.coordinator.set_session_enabled("t1", false),
                "setting" => h.coordinator.setting_changed(false),
                "reset" => h.coordinator.reset_turns(),
                _ => {}
            }

            // `locked_use_end` ran concurrently before `locked_use_begin` resolved.
            assert_eq!(
                h.driver.end_calls.lock().expect("end_calls").len(),
                1,
                "trigger {trigger} should end concurrently"
            );

            let _ = release_tx.send(Ok(ComputerUseLockedUseBeginResult {
                outcome: "unlocked".to_owned(),
                stage: None,
            }));
            assert_eq!(handle.join().expect("join"), None);
            assert_eq!(h.coordinator.owner_thread_id(), None);
        }
    }

    #[test]
    fn requires_running_turn_and_session_enabled() {
        let h = TestHarness::new();
        h.coordinator.set_session_enabled("t1", true);
        assert_eq!(h.coordinator.prepare("t1", "click"), None);
        h.coordinator.set_session_enabled("t1", false);
        h.coordinator.set_turn_active("t1", true);
        assert_eq!(h.coordinator.prepare("t1", "click"), None);
        assert!(h.driver.begin_calls.lock().expect("begin_calls").is_empty());
    }

    #[test]
    fn never_unlocks_for_exempt_tools_or_unlocked_screen() {
        let h = TestHarness::new();
        h.start_turn("t1");
        assert_eq!(h.coordinator.prepare("t1", "api"), None);
        assert_eq!(h.coordinator.prepare("t1", "disable"), None);
        assert_eq!(h.driver.status_calls.load(Ordering::SeqCst), 0);

        if let Ok(ref mut status) = *h.driver.helper.lock().expect("helper") {
            status.screen_locked = false;
        }
        assert_eq!(h.coordinator.prepare("t1", "click"), None);
        assert!(h.driver.begin_calls.lock().expect("begin_calls").is_empty());
    }

    #[test]
    fn lets_only_one_thread_own_session() {
        let h = TestHarness::new();
        h.start_turn("t1");
        h.start_turn("t2");
        assert_eq!(h.coordinator.prepare("t1", "click"), None);
        assert_eq!(h.coordinator.prepare("t2", "click"), None);
        assert_eq!(h.driver.begin_calls.lock().expect("begin_calls").len(), 1);
        assert_eq!(h.coordinator.owner_thread_id().as_deref(), Some("t1"));
    }

    #[test]
    fn serializes_concurrent_first_calls_into_one_begin() {
        let h = Arc::new(TestHarness::new());
        h.start_turn("t1");
        let barrier = Arc::new(std::sync::Barrier::new(3));
        let mut handles = Vec::new();
        for tool in ["click", "list_windows", "get_window_state"] {
            let h_c = Arc::clone(&h);
            let b_c = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                b_c.wait();
                h_c.coordinator.prepare("t1", tool)
            }));
        }
        for handle in handles {
            assert_eq!(handle.join().expect("join"), None);
        }
        assert_eq!(h.driver.begin_calls.lock().expect("begin_calls").len(), 1);
    }

    #[test]
    fn caches_note_for_paused_unavailable_failed_and_resets_on_new_turn() {
        let cases = [
            ("paused", None, "locked_use_paused:"),
            (
                "unavailable",
                Some("unsigned_build"),
                "locked_use_unavailable:unsigned_build:",
            ),
            (
                "failed",
                Some("still_locked"),
                "locked_use_failed:still_locked:",
            ),
        ];

        for (outcome, stage, prefix) in cases {
            let h = TestHarness::new();
            *h.driver.begin_result.lock().expect("begin_result") =
                Ok(ComputerUseLockedUseBeginResult {
                    outcome: outcome.to_owned(),
                    stage: stage.map(str::to_owned),
                });
            h.start_turn("t1");
            let note = h.coordinator.prepare("t1", "click").expect("note");
            assert!(note.starts_with(prefix), "note={note}");
            assert_eq!(h.coordinator.prepare("t1", "click"), Some(note));
            assert_eq!(h.driver.begin_calls.lock().expect("begin_calls").len(), 1);
            assert_eq!(h.coordinator.owner_thread_id(), None);

            // A new turn retries.
            h.coordinator.set_turn_active("t1", false);
            h.coordinator.set_turn_active("t1", true);
            let _ = h.coordinator.prepare("t1", "click");
            assert_eq!(h.driver.begin_calls.lock().expect("begin_calls").len(), 2);
        }
    }

    #[test]
    fn refuses_invalid_thread_ids_without_calling_driver() {
        for bad_id in ["thread with spaces", "", &"a".repeat(129)] {
            let h = TestHarness::new();
            h.start_turn(bad_id);
            let note = h.coordinator.prepare(bad_id, "click").expect("note");
            assert!(note.starts_with("locked_use_unavailable:invalid_thread_id:"));
            assert!(h.driver.begin_calls.lock().expect("begin_calls").is_empty());
            let lines = h.read_audit_lines();
            assert_eq!(lines.len(), 1);
            assert_eq!(lines[0]["outcome"], "unavailable");
            assert_eq!(lines[0]["stage"], "invalid_thread_id");
        }
    }

    #[test]
    fn reports_cancelled_begin_with_transport_code() {
        let h = TestHarness::new();
        *h.driver.begin_result.lock().expect("begin_result") =
            Err(ComputerUseDriverError::Cancelled);
        h.start_turn("t1");
        let note = h.coordinator.prepare("t1", "click").expect("note");
        assert!(note.starts_with("locked_use_failed:cancelled:"));
    }

    #[test]
    fn returns_no_note_when_not_locked() {
        let h = TestHarness::new();
        *h.driver.begin_result.lock().expect("begin_result") =
            Ok(ComputerUseLockedUseBeginResult {
                outcome: "not_locked".to_owned(),
                stage: None,
            });
        h.start_turn("t1");
        assert_eq!(h.coordinator.prepare("t1", "click"), None);
        assert_eq!(h.coordinator.owner_thread_id(), None);
    }

    #[test]
    fn relocks_on_turn_end_and_ignores_non_owner_on_end() {
        let h = TestHarness::new();
        h.start_turn("t1");
        h.start_turn("t2");
        assert_eq!(h.coordinator.prepare("t1", "click"), None);

        h.coordinator.end("t2", "disabled");
        assert!(h.driver.end_calls.lock().expect("end_calls").is_empty());

        h.coordinator.set_turn_active("t1", false);
        let ends = h.driver.end_calls.lock().expect("end_calls");
        assert_eq!(ends.len(), 1);
        assert_eq!(ends[0].reason, "turn_end");
        drop(ends);

        assert_eq!(h.coordinator.owner_thread_id(), None);
        let lines = h.read_audit_lines();
        assert_eq!(
            lines.last(),
            Some(&json!({
                "at": "2026-11-04T12:00:00.000Z",
                "threadId": "t1",
                "event": "end",
                "outcome": "relocked",
                "reason": "turn_end"
            }))
        );
    }

    #[test]
    fn relocks_after_idle_timeout_and_rearms_on_owner_call() {
        let h = TestHarness::with_idle(Duration::from_millis(300));
        h.start_turn("t1");
        assert_eq!(h.coordinator.prepare("t1", "click"), None);
        thread::sleep(Duration::from_millis(35));
        assert_eq!(h.coordinator.prepare("t1", "click"), None);
        // Re-armed without re-unlocking; only one begin call occurred.
        assert_eq!(h.driver.begin_calls.lock().expect("begin_calls").len(), 1);
        assert_eq!(h.coordinator.owner_thread_id().as_deref(), Some("t1"));

        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            // The owner is released before the helper call is recorded.
            if !h.driver.end_calls.lock().expect("end_calls").is_empty() {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(h.coordinator.owner_thread_id(), None);
        let ends = h.driver.end_calls.lock().expect("end_calls");
        assert_eq!(ends.len(), 1);
        assert_eq!(ends[0].reason, "idle");
    }

    #[test]
    fn revoke_threads_records_helper_stopped_without_calling_locked_use_end() {
        let h = TestHarness::new();
        h.start_turn("t1");
        assert_eq!(h.coordinator.prepare("t1", "click"), None);

        h.coordinator.revoke_threads(&["t1".to_owned()]);
        assert!(h.driver.end_calls.lock().expect("end_calls").is_empty());
        assert_eq!(h.coordinator.owner_thread_id(), None);

        let lines = h.read_audit_lines();
        assert_eq!(
            lines.last(),
            Some(&json!({
                "at": "2026-11-04T12:00:00.000Z",
                "threadId": "t1",
                "event": "end",
                "outcome": "helper_stopped",
                "reason": "disabled"
            }))
        );

        // Thread is no longer session-enabled, so subsequent prepare does not re-begin.
        assert_eq!(h.coordinator.prepare("t1", "click"), None);
        assert_eq!(h.driver.begin_calls.lock().expect("begin_calls").len(), 1);
    }

    #[test]
    fn audits_failed_relock_as_relock_failed() {
        let h = TestHarness::new();
        *h.driver.end_error.lock().expect("end_error") = Some(ComputerUseDriverError::Action {
            code: Some("internal".to_owned()),
            message: "relock failed".to_owned(),
        });
        h.start_turn("t1");
        assert_eq!(h.coordinator.prepare("t1", "click"), None);
        h.coordinator.end("t1", "disabled");

        let lines = h.read_audit_lines();
        assert_eq!(lines.last().expect("last")["event"], "end");
        assert_eq!(lines.last().expect("last")["outcome"], "relock_failed");
    }

    #[test]
    fn relocks_on_shutdown_and_admits_nothing_afterwards() {
        let h = TestHarness::new();
        h.start_turn("t1");
        assert_eq!(h.coordinator.prepare("t1", "click"), None);

        h.coordinator.shutdown();
        let ends = h.driver.end_calls.lock().expect("end_calls");
        assert_eq!(ends.len(), 1);
        assert_eq!(ends[0].reason, "shutdown");
        drop(ends);

        assert_eq!(h.coordinator.prepare("t1", "click"), None);
        assert_eq!(h.driver.begin_calls.lock().expect("begin_calls").len(), 1);
    }

    #[test]
    fn shutdown_times_out_relock_and_audits_timeout() {
        let temp = tempfile::tempdir().expect("tempdir");
        let state_dir = temp.path().join("computer-use");
        let driver = Arc::new(FakeDriver::new());
        let (release_end, end_gate) = mpsc::channel();
        *driver.end_gate.lock().expect("end_gate") = Some(end_gate);
        let probe = Arc::new(FakeProbe::new_installed());
        let coordinator = LockedUseCoordinator::new_for_test_with_shutdown_timeout(
            Arc::clone(&driver) as Arc<dyn ComputerUseDriver>,
            state_dir.clone(),
            PathBuf::from(RESOURCES),
            probe,
            Duration::from_millis(LOCKED_USE_IDLE_MS),
            Duration::from_millis(40),
            DEFAULT_INSTALLED_CACHE_MS,
            Arc::new(|| "2026-11-04T12:00:00.000Z".to_owned()),
            Arc::new(|| 0),
        );
        coordinator.set_setting_flags(true, false);
        coordinator.set_turn_active("t1", true);
        coordinator.set_session_enabled("t1", true);
        assert_eq!(coordinator.prepare("t1", "click"), None);

        // The helper cannot finish its end before shutdown gives up on it.
        coordinator.shutdown();
        drop::<mpsc::Sender<()>>(release_end);

        let text = fs::read_to_string(state_dir.join(LOCKED_USE_AUDIT_FILE_NAME)).expect("audit");
        let last: Value =
            serde_json::from_str(text.lines().last().expect("last line")).expect("json");
        assert_eq!(last["outcome"], "timeout");
        assert_eq!(last["reason"], "shutdown");
    }

    #[test]
    fn notices_helper_ended_session_and_lets_another_thread_begin() {
        let h = TestHarness::new();
        h.start_turn("t1");
        h.start_turn("t2");
        assert_eq!(h.coordinator.prepare("t1", "click"), None);

        *h.driver.helper.lock().expect("helper") = Ok(ComputerUseLockedUseStatus {
            supported: true,
            signed: true,
            paused: false,
            active: false,
            screen_locked: true,
            last_end: Some(ComputerUseLockedUseLastEnd {
                at_ms: 1_730_721_600_000,
                reason: "local_input".to_owned(),
            }),
        });

        assert_eq!(h.coordinator.prepare("t2", "click"), None);
        assert_eq!(h.coordinator.owner_thread_id().as_deref(), Some("t2"));

        let calls = h.driver.begin_calls.lock().expect("begin_calls");
        assert_eq!(calls.last().expect("last begin").thread_id, "t2");

        let lines = h.read_audit_lines();
        assert!(lines.iter().any(|line| {
            line["threadId"] == "t1"
                && line["event"] == "end"
                && line["outcome"] == "inactive"
                && line["reason"] == "local_input"
        }));
    }

    #[test]
    fn audit_writer_creates_private_jsonl_and_rotates_past_limit() {
        let temp = tempfile::tempdir().expect("tempdir");
        let state_dir = temp.path().join("computer-use");
        let errors = Arc::new(Mutex::new(Vec::<String>::new()));
        let errors_clone = Arc::clone(&errors);
        let writer = LockedUseAuditWriter::with_options(
            state_dir.clone(),
            120,
            Arc::new(move |err| {
                errors_clone.lock().expect("errors").push(err.to_string());
            }),
        );

        for i in 0..3 {
            writer.write(LockedUseAuditEntry {
                at: "2026-11-04T12:00:00.000Z".to_owned(),
                thread_id: format!("t{i}"),
                event: "begin".to_owned(),
                outcome: "unlocked".to_owned(),
                stage: None,
                reason: None,
            });
        }
        writer.flush_fully();

        let path = state_dir.join(LOCKED_USE_AUDIT_FILE_NAME);
        let mut rotated_os = path.as_os_str().to_os_string();
        rotated_os.push(".1");
        let rotated = PathBuf::from(rotated_os);

        assert!(rotated.exists(), "expected rotated .1 file");
        assert!(path.exists(), "expected current audit file");

        let current_text = fs::read_to_string(&path).expect("read current");
        let rotated_text = fs::read_to_string(&rotated).expect("read rotated");
        assert_eq!(rotated_text.lines().count(), 2);
        assert_eq!(current_text.lines().count(), 1);
        let parsed: Value = serde_json::from_str(current_text.trim()).expect("valid jsonl");
        assert_eq!(parsed["threadId"], "t2");
        assert!(parsed.get("stage").is_none());
        assert!(parsed.get("reason").is_none());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = fs::metadata(&state_dir)
                .expect("dir meta")
                .permissions()
                .mode()
                & 0o777;
            let file_mode = fs::metadata(&path).expect("file meta").permissions().mode() & 0o777;
            assert_eq!(dir_mode, 0o700);
            assert_eq!(file_mode, 0o600);
        }

        assert!(errors.lock().expect("errors").is_empty());
    }

    #[test]
    fn status_parsing_needs_repair_and_version_compatibility() {
        // Non-macOS returns unsupported without touching probe/driver.
        let non_mac = TestHarness::new();
        non_mac.probe.macos.store(false, Ordering::Release);
        assert_eq!(
            non_mac.coordinator.get_locked_use_status(),
            LockedComputerUseStatus::unsupported()
        );
        assert_eq!(non_mac.probe.installer_calls.load(Ordering::SeqCst), 0);

        // Installed happy path.
        let ok = TestHarness::new();
        assert_eq!(
            ok.coordinator.get_locked_use_status(),
            LockedComputerUseStatus {
                platform_supported: true,
                installed: true,
                needs_repair: false,
                signed: true,
                paused: false,
                active: false,
            }
        );

        // Login rule reset by OS update -> needsRepair.
        let rule_reset = TestHarness::new();
        *rule_reset.probe.installer_stdout.lock().expect("stdout") = Some(installer_status_json(
            false,
            false,
            true,
            Some("1.0.0"),
            Some("1.0.0"),
        ));
        let st = rule_reset.coordinator.refresh_locked_use_status();
        assert!(!st.installed);
        assert!(st.needs_repair);

        // Installed for different console user only -> needsRepair.
        let wrong_user = TestHarness::new();
        wrong_user.probe.files.lock().expect("files").insert(
            PathBuf::from(LOCKED_USE_STATE_PATH),
            state_file_json(1, "1.0.0", &[502]),
        );
        let st = wrong_user.coordinator.refresh_locked_use_status();
        assert!(!st.installed);
        assert!(st.needs_repair);

        // Future schemaVersion -> rejected safely, needsRepair.
        let future_schema = TestHarness::new();
        future_schema.probe.files.lock().expect("files").insert(
            PathBuf::from(LOCKED_USE_STATE_PATH),
            state_file_json(2, "1.0.0", &[501]),
        );
        let st = future_schema.coordinator.refresh_locked_use_status();
        assert!(!st.installed);
        assert!(st.needs_repair);

        // Old / future plug-in version mismatch -> not installed, needsRepair.
        for bad_ver in ["0.9.0", "2.0.0"] {
            let mismatch = TestHarness::new();
            *mismatch.probe.installer_stdout.lock().expect("stdout") = Some(installer_status_json(
                true,
                true,
                true,
                Some(bad_ver),
                Some("1.0.0"),
            ));
            let st = mismatch.coordinator.refresh_locked_use_status();
            assert!(!st.installed);
            assert!(st.needs_repair);
        }

        // Private right missing -> not installed, needsRepair.
        let missing_right = TestHarness::new();
        *missing_right.probe.installer_stdout.lock().expect("stdout") = Some(
            installer_status_json(false, true, false, Some("1.0.0"), Some("1.0.0")),
        );
        let st = missing_right.coordinator.refresh_locked_use_status();
        assert!(!st.installed);
        assert!(st.needs_repair);

        // Nothing installed + unsigned helper -> installed: false, needs_repair: false, signed: false.
        let temp = tempfile::tempdir().expect("tempdir");
        let unsigned_driver = Arc::new(FakeDriver::new());
        if let Ok(ref mut st) = *unsigned_driver.helper.lock().expect("helper") {
            st.signed = false;
        }
        let empty = LockedUseCoordinator::new_for_test(
            unsigned_driver,
            temp.path().join("cu"),
            PathBuf::from(RESOURCES),
            Arc::new(FakeProbe::empty_macos()),
            Duration::from_millis(LOCKED_USE_IDLE_MS),
            DEFAULT_INSTALLED_CACHE_MS,
            Arc::new(|| "2026-11-04T12:00:00.000Z".to_owned()),
            Arc::new(|| 0),
        );
        assert_eq!(
            empty.get_locked_use_status(),
            LockedComputerUseStatus {
                platform_supported: true,
                installed: false,
                needs_repair: false,
                signed: false,
                paused: false,
                active: false,
            }
        );

        // Helper unavailable -> installed remains true, helper-derived flags false.
        let no_helper = TestHarness::new();
        *no_helper.driver.helper.lock().expect("helper") =
            Err(ComputerUseDriverError::Unavailable {
                code: "helper_unavailable".to_owned(),
                message: "gone".to_owned(),
            });
        let st = no_helper.coordinator.refresh_locked_use_status();
        assert!(st.installed);
        assert!(!st.signed);
        assert!(!st.paused);
        assert!(!st.active);
    }

    #[test]
    fn status_cache_ttl_refresh_and_prepare_uninstall() {
        let h = TestHarness::new();
        h.start_turn("t1");

        // First read populates cache at t = 0.
        assert!(h.coordinator.get_locked_use_status().installed);
        assert_eq!(h.probe.installer_calls.load(Ordering::SeqCst), 1);

        // Within 30s TTL -> cached.
        h.now_ms.store(29_999, Ordering::Release);
        assert!(h.coordinator.get_locked_use_status().installed);
        assert_eq!(h.probe.installer_calls.load(Ordering::SeqCst), 1);

        // Refresh clears cache immediately even within TTL.
        let _ = h.coordinator.refresh_locked_use_status();
        assert_eq!(h.probe.installer_calls.load(Ordering::SeqCst), 2);

        // Past 30s TTL -> re-reads automatically.
        h.now_ms.store(60_000, Ordering::Release);
        let _ = h.coordinator.get_locked_use_status();
        assert_eq!(h.probe.installer_calls.load(Ordering::SeqCst), 3);

        // Unlock, then `prepare_uninstall` disables setting, ends active session,
        // invalidates cache, and reads fresh status.
        assert_eq!(h.coordinator.prepare("t1", "click"), None);
        assert_eq!(h.coordinator.owner_thread_id().as_deref(), Some("t1"));
        let st = h.coordinator.prepare_uninstall();
        assert!(st.installed);
        assert_eq!(h.probe.installer_calls.load(Ordering::SeqCst), 4);
        assert_eq!(h.coordinator.owner_thread_id(), None);
        let ends = h.driver.end_calls.lock().expect("end_calls");
        assert_eq!(ends.len(), 1);
        assert_eq!(ends[0].reason, "disabled");
    }

    #[cfg(unix)]
    #[test]
    fn os_system_probe_timeout_kills_and_reaps_slow_installer() {
        let temp = tempfile::tempdir().expect("tempdir");

        // Fast script outputting JSON.
        let fast = temp.path().join("fast-installer");
        crate::test_script::write_executable(&fast, "#!/bin/sh\nprintf '{\"installed\":true}'\n");
        let out = OsSystemProbe::run_installer_status_with_timeout(&fast, Duration::from_secs(1));
        assert_eq!(out.as_deref(), Some("{\"installed\":true}"));

        // Non-zero exit returns None.
        let failing = temp.path().join("fail-installer");
        crate::test_script::write_executable(&failing, "#!/bin/sh\nexit 1\n");
        assert_eq!(
            OsSystemProbe::run_installer_status_with_timeout(&failing, Duration::from_secs(1)),
            None
        );

        // Hanging script is killed and reaped on timeout.
        let slow = temp.path().join("slow-installer");
        crate::test_script::write_executable(&slow, "#!/bin/sh\nexec sleep 10\n");
        let started = Instant::now();
        let res =
            OsSystemProbe::run_installer_status_with_timeout(&slow, Duration::from_millis(60));
        assert_eq!(res, None);
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn turn_notes_cleared_on_disable_and_thread_revisions_pruned() {
        let h = TestHarness::new();
        // Force a cached turn note via an un-signed/unavailable begin result.
        *h.driver.begin_result.lock().expect("override") = Ok(ComputerUseLockedUseBeginResult {
            outcome: "paused".to_owned(),
            stage: None,
        });
        h.start_turn("t1");
        let note = h.coordinator.prepare("t1", "click");
        assert!(
            note.as_deref()
                .is_some_and(|s| s.contains("locked_use_paused"))
        );

        // Subsequent call in same turn hits cached note.
        assert_eq!(h.coordinator.prepare("t1", "click"), note);

        // Disabling via detached hook clears turn_notes immediately even within the same turn.
        h.coordinator.set_setting_flags_detached(false, false);
        assert_eq!(h.coordinator.prepare("t1", "click"), None);

        // Re-enabling in the same turn retries begin instead of serving stale cached note.
        *h.driver.begin_result.lock().expect("override") = Ok(ComputerUseLockedUseBeginResult {
            outcome: "unlocked".to_owned(),
            stage: None,
        });
        h.coordinator.set_setting_flags_detached(true, false);
        assert_eq!(h.coordinator.prepare("t1", "click"), None);
        assert_eq!(h.coordinator.owner_thread_id().as_deref(), Some("t1"));

        // Ending turn synchronously fences owner before detached relock completes.
        h.coordinator.set_turn_active_detached("t1", false);
        assert_eq!(h.coordinator.owner_thread_id(), None);
        h.coordinator.set_turn_active_detached("t1", true);
        assert_eq!(h.coordinator.owner_thread_id(), None);

        // Unrelated turns must not accumulate entries in thread_revisions / in_prepare.
        for i in 0..20 {
            let tid = format!("unrelated-{i}");
            h.coordinator.set_turn_active_detached(&tid, true);
            h.coordinator.set_turn_active_detached(&tid, false);
        }
        let state = lock_unpoisoned(&h.coordinator.inner.state);
        assert!(state.in_prepare.is_empty());
        assert!(state.thread_revisions.is_empty());
    }
}
