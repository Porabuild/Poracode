//! On-demand Node sidecar process manager for Class 3 providers
//! (`cursor`, `claude`) in `poracode-hostd`.
//!
//! Wraps [`poracode_supervisor::sidecar::SidecarLifecycle`] so no Node process
//! is spawned at [`SidecarManager::new`]; the process starts lazily on the
//! first [`SidecarManager::start_session`] call, speaks NDJSON `hello` +
//! session/turn frames over stdio, fans [`SidecarEvent`] updates to registered
//! [`SidecarSessionSink`] implementations, and automatically reaps the idle
//! process back to [`SidecarLifecycleState::Stopped`] once
//! `idle_timeout_ms` elapses with zero active sessions.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use poracode_supervisor::sidecar::{
    SIDECAR_PROTOCOL_VERSION, SidecarEvent, SidecarLifecycle, SidecarLifecycleState, SidecarPolicy,
    SidecarRequest, SidecarToolCallStatus,
};
use serde_json::Value;
use uuid::Uuid;

const HELLO_TIMEOUT: Duration = Duration::from_secs(15);
const START_SESSION_TIMEOUT: Duration = Duration::from_secs(30);
const RPC_TIMEOUT: Duration = Duration::from_secs(30);
const SHUTDOWN_GRACE: Duration = Duration::from_millis(500);
const SHUTDOWN_POLL: Duration = Duration::from_millis(20);
const MAX_ANCESTOR_SEARCH_DEPTH: usize = 5;

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn now_ms() -> u64 {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    u64::try_from(millis).unwrap_or(u64::MAX)
}

/// Configuration for [`SidecarManager`].
#[derive(Clone, Debug)]
pub struct SidecarHostConfig {
    /// Explicit path to `sidecarEntry.cjs` (or a test script).
    pub script_path: Option<PathBuf>,
    /// Explicit Node (or script interpreter) executable override.
    pub node_executable: Option<PathBuf>,
    /// Set `ELECTRON_RUN_AS_NODE=1` when `node_executable` is an Electron binary.
    pub electron_run_as_node: bool,
    /// Host application version sent in the `hello` handshake.
    pub client_version: String,
    /// Residency and concurrency limits enforced by [`SidecarLifecycle`].
    pub policy: SidecarPolicy,
}

impl Default for SidecarHostConfig {
    fn default() -> Self {
        Self {
            script_path: None,
            node_executable: None,
            electron_run_as_node: false,
            client_version: env!("CARGO_PKG_VERSION").to_owned(),
            policy: SidecarPolicy::default(),
        }
    }
}

impl SidecarHostConfig {
    /// Create a configuration with default policy and client version.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Override the sidecar script path.
    #[must_use]
    pub fn with_script_path(mut self, path: impl Into<PathBuf>) -> Self {
        self.script_path = Some(path.into());
        self
    }

    /// Override the Node executable path.
    #[must_use]
    pub fn with_node_executable(mut self, path: impl Into<PathBuf>) -> Self {
        self.node_executable = Some(path.into());
        self
    }

    /// Inject `ELECTRON_RUN_AS_NODE=1` when launching `node_executable`.
    #[must_use]
    pub fn with_electron_run_as_node(mut self, enabled: bool) -> Self {
        self.electron_run_as_node = enabled;
        self
    }

    /// Override the `clientVersion` reported during the `hello` handshake.
    #[must_use]
    pub fn with_client_version(mut self, version: impl Into<String>) -> Self {
        self.client_version = version.into();
        self
    }

    /// Override the residency policy.
    #[must_use]
    pub fn with_policy(mut self, policy: SidecarPolicy) -> Self {
        self.policy = policy;
        self
    }
}

/// Streaming callbacks delivered by [`SidecarManager`] for a live session.
pub trait SidecarSessionSink: Send + Sync {
    /// The sidecar acknowledged `start_session`.
    fn on_session_started(&self, session_id: &str);

    /// Incremental assistant text for `turn_id`.
    fn on_text_delta(&self, session_id: &str, turn_id: &str, delta: &str);

    /// A tool call started, completed, or failed.
    fn on_tool_call(
        &self,
        session_id: &str,
        turn_id: &str,
        tool_call_id: &str,
        name: &str,
        status: SidecarToolCallStatus,
        input: Option<&Value>,
    );

    /// A turn completed and the session is idle again.
    fn on_turn_completed(&self, session_id: &str, turn_id: &str, stop_reason: Option<&str>);

    /// An interactive request opened on the session (`request.opened`).
    fn on_request_opened(
        &self,
        _session_id: &str,
        _request_id: &str,
        _method: &str,
        _params: &Value,
    ) {
    }

    /// A pending interactive request resolved on the session (`request.resolved`).
    fn on_request_resolved(&self, _session_id: &str, _request_id: &str) {}

    /// Session status, attention, or vendor resume reference updated.
    fn on_session_status(
        &self,
        _session_id: &str,
        _status: &str,
        _attention: Option<&str>,
        _provider_session_id: Option<&str>,
    ) {
    }

    /// A session-level or sidecar-level error arrived.
    fn on_error(&self, session_id: Option<&str>, code: &str, message: &str, fatal: bool);
}

struct ManagerState {
    lifecycle: SidecarLifecycle,
    generation: u64,
    reader_eof_gen: Option<u64>,
    disposed: bool,
    sessions: HashMap<String, Arc<dyn SidecarSessionSink>>,
    pending_starts: HashMap<String, mpsc::Sender<Result<(), String>>>,
    pending_rpcs: HashMap<String, PendingRpcEntry>,
}

type PendingRpcEntry = (Option<String>, mpsc::Sender<Result<Value, String>>);

impl ManagerState {
    fn next_idle_wait(&self, now: u64) -> Option<Duration> {
        if !self.lifecycle.is_idle() {
            return None;
        }
        let timeout_ms = self.lifecycle.policy().idle_timeout_ms;
        if self.lifecycle.should_reap_idle(now) {
            return Some(Duration::ZERO);
        }
        // Compute remaining time until idle deadline; when idle_timeout_ms == 0
        // and the clock went backwards, poll at 10ms.
        let _ = now;
        Some(Duration::from_millis(timeout_ms.clamp(1, 5_000)))
    }
}

struct SidecarInner {
    config: SidecarHostConfig,
    state: Mutex<ManagerState>,
    cv: Condvar,
    stdin: Mutex<Option<ChildStdin>>,
    child: Mutex<Option<Child>>,
    reader_thread: Mutex<Option<JoinHandle<()>>>,
}

/// Manages the on-demand Node sidecar process for Class 3 provider sessions.
pub struct SidecarManager {
    inner: Arc<SidecarInner>,
    reaper_thread: Mutex<Option<JoinHandle<()>>>,
}

impl SidecarManager {
    /// Create a new [`SidecarManager`] in [`SidecarLifecycleState::Stopped`].
    ///
    /// Spawns zero Node processes at construction time; the process is started
    /// lazily on the first [`Self::start_session`] call.
    pub fn new(config: SidecarHostConfig) -> Self {
        let lifecycle = SidecarLifecycle::new(config.policy);
        let inner = Arc::new(SidecarInner {
            config,
            state: Mutex::new(ManagerState {
                lifecycle,
                generation: 0,
                reader_eof_gen: None,
                disposed: false,
                sessions: HashMap::new(),
                pending_starts: HashMap::new(),
                pending_rpcs: HashMap::new(),
            }),
            cv: Condvar::new(),
            stdin: Mutex::new(None),
            child: Mutex::new(None),
            reader_thread: Mutex::new(None),
        });
        let reaper_inner = Arc::clone(&inner);
        let reaper_thread = thread::Builder::new()
            .name("poracode-sidecar-reaper".to_owned())
            .spawn(move || reaper_loop(&reaper_inner))
            .ok();
        Self {
            inner,
            reaper_thread: Mutex::new(reaper_thread),
        }
    }

    /// Resolve the sidecar script path using:
    /// 1. `explicit` path if provided and exists as a file,
    /// 2. `PORACODE_SIDECAR_PATH` environment variable,
    /// 3. `sidecarEntry.cjs` (or `main/sidecarEntry.cjs`) next to `current_exe()`,
    /// 4. `dist/main/sidecarEntry.cjs`,
    /// 5. `out/main/sidecarEntry.cjs`.
    pub fn resolve_sidecar_script(explicit: Option<&Path>) -> Option<PathBuf> {
        if let Some(path) = explicit {
            let unpacked = resolve_unpacked_asar_path(path);
            if unpacked.is_file() {
                return Some(unpacked);
            }
            return path.is_file().then(|| path.to_path_buf());
        }
        if let Some(val) = std::env::var_os("PORACODE_SIDECAR_PATH")
            && !val.is_empty()
        {
            let candidate = resolve_unpacked_asar_path(&PathBuf::from(val));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        if let Ok(exe) = std::env::current_exe()
            && let Some(parent) = exe.parent()
        {
            for rel in ["sidecarEntry.cjs", "main/sidecarEntry.cjs"] {
                let candidate = resolve_unpacked_asar_path(&parent.join(rel));
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        let roots = candidate_search_roots();
        for relative in [
            Path::new("dist").join("main").join("sidecarEntry.cjs"),
            Path::new("out").join("main").join("sidecarEntry.cjs"),
        ] {
            for root in &roots {
                let candidate = resolve_unpacked_asar_path(&root.join(&relative));
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        None
    }

    /// Current lifecycle state of the sidecar process.
    #[must_use]
    pub fn state(&self) -> SidecarLifecycleState {
        lock_unpoisoned(&self.inner.state).lifecycle.state()
    }

    /// Number of active sessions currently registered with the sidecar.
    #[must_use]
    pub fn active_session_count(&self) -> usize {
        lock_unpoisoned(&self.inner.state)
            .lifecycle
            .active_sessions()
    }

    /// Start a provider session in the sidecar, lazily spawning the Node
    /// process and performing the `hello` handshake if it is not running.
    #[allow(clippy::too_many_arguments)]
    pub fn start_session(
        &self,
        session_id: &str,
        thread_id: &str,
        provider_id: &str,
        cwd: &str,
        model: Option<&str>,
        resume_session_id: Option<&str>,
        sink: Arc<dyn SidecarSessionSink>,
    ) -> Result<(), String> {
        if session_id.trim().is_empty() {
            return Err("sidecar session_id must not be empty".to_owned());
        }
        if thread_id.trim().is_empty() {
            return Err("sidecar thread_id must not be empty".to_owned());
        }
        if provider_id.trim().is_empty() {
            return Err("sidecar provider_id must not be empty".to_owned());
        }
        if cwd.trim().is_empty() {
            return Err("sidecar cwd must not be empty".to_owned());
        }

        self.ensure_running()?;

        let (start_tx, start_rx) = mpsc::channel::<Result<(), String>>();
        {
            let mut state = lock_unpoisoned(&self.inner.state);
            if state.disposed {
                return Err("SidecarManager has been shut down".to_owned());
            }
            if state.sessions.contains_key(session_id) {
                return Err(format!("duplicate sidecar session_id: {session_id}"));
            }
            state
                .lifecycle
                .begin_session()
                .map_err(|err| err.to_string())?;
            state.sessions.insert(session_id.to_owned(), sink);
            state.pending_starts.insert(session_id.to_owned(), start_tx);
            self.inner.cv.notify_all();
        }

        let request = SidecarRequest::StartSession {
            session_id: session_id.to_owned(),
            thread_id: thread_id.to_owned(),
            provider_id: provider_id.to_owned(),
            cwd: cwd.to_owned(),
            model: model.map(str::to_owned),
            resume_session_id: resume_session_id.map(str::to_owned),
        };
        if let Err(err) = send_request(&self.inner.stdin, &request) {
            self.rollback_failed_start(session_id);
            return Err(err);
        }

        match start_rx.recv_timeout(START_SESSION_TIMEOUT) {
            Ok(Ok(())) => Ok(()),
            Ok(Err(err)) => {
                self.rollback_failed_start(session_id);
                Err(err)
            }
            Err(_) => {
                self.rollback_failed_start(session_id);
                Err(format!(
                    "timed out waiting for sidecar session_started ({session_id})"
                ))
            }
        }
    }

    /// Send a user prompt to an active sidecar session.
    pub fn send_prompt(&self, session_id: &str, turn_id: &str, prompt: &str) -> Result<(), String> {
        if session_id.trim().is_empty() || turn_id.trim().is_empty() {
            return Err("session_id and turn_id must not be empty".to_owned());
        }
        {
            let state = lock_unpoisoned(&self.inner.state);
            if state.disposed {
                return Err("SidecarManager has been shut down".to_owned());
            }
            if !matches!(
                state.lifecycle.state(),
                SidecarLifecycleState::Running { .. }
            ) {
                return Err(format!(
                    "cannot send_prompt while sidecar is {}",
                    state.lifecycle.state().as_str()
                ));
            }
            if !state.sessions.contains_key(session_id) {
                return Err(format!("unknown sidecar session: {session_id}"));
            }
        }
        send_request(
            &self.inner.stdin,
            &SidecarRequest::SendPrompt {
                session_id: session_id.to_owned(),
                turn_id: turn_id.to_owned(),
                prompt: prompt.to_owned(),
            },
        )
    }

    /// Cancel an active turn on a sidecar session.
    pub fn cancel(&self, session_id: &str, turn_id: Option<&str>) -> Result<(), String> {
        if session_id.trim().is_empty() {
            return Err("session_id must not be empty".to_owned());
        }
        {
            let state = lock_unpoisoned(&self.inner.state);
            if !state.sessions.contains_key(session_id) {
                return Err(format!("unknown sidecar session: {session_id}"));
            }
        }
        send_request(
            &self.inner.stdin,
            &SidecarRequest::Cancel {
                session_id: session_id.to_owned(),
                turn_id: turn_id.map(str::to_owned),
            },
        )
    }

    /// Send a correlated control/interactive RPC for a live session and await its `rpc_result`.
    fn call_session_rpc(
        &self,
        session_id: &str,
        build_request: impl FnOnce(String) -> SidecarRequest,
    ) -> Result<Value, String> {
        if session_id.trim().is_empty() {
            return Err("session_id must not be empty".to_owned());
        }
        let rpc_id = format!("rpc-{}", Uuid::new_v4());
        let (tx, rx) = mpsc::channel();
        {
            let mut state = lock_unpoisoned(&self.inner.state);
            if state.disposed {
                return Err("SidecarManager has been shut down".to_owned());
            }
            if !matches!(
                state.lifecycle.state(),
                SidecarLifecycleState::Running { .. }
            ) {
                return Err(format!(
                    "cannot send sidecar RPC while sidecar is {}",
                    state.lifecycle.state().as_str()
                ));
            }
            if !state.sessions.contains_key(session_id) {
                return Err(format!("unknown sidecar session: {session_id}"));
            }
            state
                .pending_rpcs
                .insert(rpc_id.clone(), (Some(session_id.to_owned()), tx));
        }

        let req = build_request(rpc_id.clone());
        if let Err(err) = send_request(&self.inner.stdin, &req) {
            lock_unpoisoned(&self.inner.state)
                .pending_rpcs
                .remove(&rpc_id);
            return Err(err);
        }

        match rx.recv_timeout(RPC_TIMEOUT) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                lock_unpoisoned(&self.inner.state)
                    .pending_rpcs
                    .remove(&rpc_id);
                Err(format!(
                    "sidecar RPC {rpc_id} timed out after {}ms",
                    RPC_TIMEOUT.as_millis()
                ))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                lock_unpoisoned(&self.inner.state)
                    .pending_rpcs
                    .remove(&rpc_id);
                Err("sidecar exited before completing RPC".to_owned())
            }
        }
    }

    /// Forward an interactive `respond_server_request` reply into the live sidecar session.
    pub fn resolve_server_request(
        &self,
        session_id: &str,
        request_id: &str,
        response: Value,
    ) -> Result<(), String> {
        if request_id.trim().is_empty() {
            return Err("request_id must not be empty".to_owned());
        }
        self.call_session_rpc(session_id, |rpc_id| SidecarRequest::ResolveServerRequest {
            rpc_id,
            session_id: session_id.to_owned(),
            request_id: request_id.to_owned(),
            response,
        })
        .map(|_| ())
    }

    /// Deliver a native mid-turn steer onto a live sidecar session.
    pub fn steer_turn(&self, session_id: &str, turn_id: &str, prompt: &str) -> Result<(), String> {
        if turn_id.trim().is_empty() || prompt.trim().is_empty() {
            return Err("turn_id and prompt must not be empty".to_owned());
        }
        self.call_session_rpc(session_id, |rpc_id| SidecarRequest::SteerTurn {
            rpc_id,
            session_id: session_id.to_owned(),
            turn_id: turn_id.to_owned(),
            prompt: prompt.to_owned(),
        })
        .map(|_| ())
    }

    /// Roll back conversation history on a live sidecar session by `num_turns`.
    pub fn rollback(&self, session_id: &str, num_turns: u64) -> Result<Value, String> {
        self.call_session_rpc(session_id, |rpc_id| SidecarRequest::Rollback {
            rpc_id,
            session_id: session_id.to_owned(),
            num_turns,
        })
    }

    /// Capture a revert anchor covering `num_turns` turns on a live sidecar session.
    pub fn create_revert_anchor(
        &self,
        session_id: &str,
        num_turns: u64,
    ) -> Result<Option<Value>, String> {
        let val =
            self.call_session_rpc(session_id, |rpc_id| SidecarRequest::CreateRevertAnchor {
                rpc_id,
                session_id: session_id.to_owned(),
                num_turns,
            })?;
        Ok(if val.is_null() { None } else { Some(val) })
    }

    /// Restore conversation state to a previously captured revert anchor on a sidecar session.
    pub fn restore_revert_anchor(&self, session_id: &str, anchor: Value) -> Result<Value, String> {
        self.call_session_rpc(session_id, |rpc_id| SidecarRequest::RestoreRevertAnchor {
            rpc_id,
            session_id: session_id.to_owned(),
            anchor,
        })
    }

    /// End a registered session and start the idle timeout countdown if it was
    /// the last live session.
    pub fn end_session(&self, session_id: &str) -> Result<(), String> {
        let mut state = lock_unpoisoned(&self.inner.state);
        if state.sessions.remove(session_id).is_none() {
            return Err(format!("unknown sidecar session: {session_id}"));
        }
        if let Some(tx) = state.pending_starts.remove(session_id) {
            let _ = tx.send(Err("session ended before session_started".to_owned()));
        }
        let matching_rpcs: Vec<String> = state
            .pending_rpcs
            .iter()
            .filter(|(_, (sid, _))| sid.as_deref() == Some(session_id))
            .map(|(k, _)| k.clone())
            .collect();
        for key in matching_rpcs {
            if let Some((_, tx)) = state.pending_rpcs.remove(&key) {
                let _ = tx.send(Err("sidecar session ended before RPC completed".to_owned()));
            }
        }
        let res = state
            .lifecycle
            .end_session(now_ms())
            .map_err(|err| err.to_string());
        self.inner.cv.notify_all();
        res
    }

    /// Cleanly shut down the sidecar process (if running) and stop the idle
    /// reaper thread. Idempotent.
    pub fn clean_shutdown(&self) {
        {
            let mut state = lock_unpoisoned(&self.inner.state);
            state.disposed = true;
            for (_, tx) in state.pending_starts.drain() {
                let _ = tx.send(Err("SidecarManager shut down".to_owned()));
            }
            for (_, (_, tx)) in state.pending_rpcs.drain() {
                let _ = tx.send(Err("SidecarManager shut down".to_owned()));
            }
            self.inner.cv.notify_all();
        }
        if let Some(handle) = lock_unpoisoned(&self.reaper_thread).take() {
            let _ = handle.join();
        }
    }

    fn rollback_failed_start(&self, session_id: &str) {
        let mut state = lock_unpoisoned(&self.inner.state);
        state.pending_starts.remove(session_id);
        if state.sessions.remove(session_id).is_some() {
            let _ = state.lifecycle.end_session(now_ms());
            self.inner.cv.notify_all();
        }
    }

    fn ensure_running(&self) -> Result<(), String> {
        let my_gen = {
            let mut state = lock_unpoisoned(&self.inner.state);
            loop {
                if state.disposed {
                    return Err("SidecarManager has been shut down".to_owned());
                }
                match state.lifecycle.state() {
                    SidecarLifecycleState::Running { .. } => {
                        if state.reader_eof_gen == Some(state.generation) {
                            state = self
                                .inner
                                .cv
                                .wait(state)
                                .unwrap_or_else(std::sync::PoisonError::into_inner);
                            continue;
                        }
                        return Ok(());
                    }
                    SidecarLifecycleState::Starting | SidecarLifecycleState::Draining { .. } => {
                        state = self
                            .inner
                            .cv
                            .wait(state)
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                    }
                    SidecarLifecycleState::Stopped => {
                        state
                            .lifecycle
                            .begin_start()
                            .map_err(|err| err.to_string())?;
                        state.generation = state.generation.saturating_add(1);
                        state.reader_eof_gen = None;
                        self.inner.cv.notify_all();
                        break state.generation;
                    }
                }
            }
        };

        let spawn_result = self.spawn_and_handshake(my_gen);
        match spawn_result {
            Ok(()) => {
                let mut state = lock_unpoisoned(&self.inner.state);
                if let Err(err) = state.lifecycle.mark_ready(now_ms()) {
                    let _ = state.lifecycle.mark_stopped();
                    self.inner.cv.notify_all();
                    return Err(err.to_string());
                }
                self.inner.cv.notify_all();
                Ok(())
            }
            Err(err) => {
                shutdown_child_handles(&self.inner, false);
                let mut state = lock_unpoisoned(&self.inner.state);
                let _ = state.lifecycle.mark_stopped();
                state.reader_eof_gen = None;
                self.inner.cv.notify_all();
                Err(err)
            }
        }
    }

    fn spawn_and_handshake(&self, generation: u64) -> Result<(), String> {
        let mut command = build_sidecar_command(&self.inner.config)?;
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());

        let mut child = command
            .spawn()
            .map_err(|err| format!("failed to spawn Node sidecar: {err}"))?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| "sidecar stdin handle unavailable".to_owned())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "sidecar stdout handle unavailable".to_owned())?;

        let hello_line = SidecarRequest::Hello {
            protocol_version: SIDECAR_PROTOCOL_VERSION,
            client_version: self.inner.config.client_version.clone(),
        }
        .to_line()
        .map_err(|err| err.to_string())?;
        stdin
            .write_all(hello_line.as_bytes())
            .and_then(|()| stdin.write_all(b"\n"))
            .and_then(|()| stdin.flush())
            .map_err(|err| {
                let _ = child.kill();
                let _ = child.wait();
                format!("failed to write sidecar hello frame: {err}")
            })?;

        *lock_unpoisoned(&self.inner.stdin) = Some(stdin);
        *lock_unpoisoned(&self.inner.child) = Some(child);

        let (hello_tx, hello_rx) = mpsc::channel::<Result<String, String>>();
        let reader_inner = Arc::clone(&self.inner);
        let reader_handle = thread::Builder::new()
            .name(format!("poracode-sidecar-reader-{generation}"))
            .spawn(move || reader_loop(&reader_inner, stdout, generation, hello_tx))
            .map_err(|err| format!("failed to spawn sidecar reader thread: {err}"))?;
        *lock_unpoisoned(&self.inner.reader_thread) = Some(reader_handle);

        match hello_rx.recv_timeout(HELLO_TIMEOUT) {
            Ok(Ok(_sidecar_version)) => Ok(()),
            Ok(Err(err)) => Err(err),
            Err(_) => Err("timed out waiting for sidecar hello handshake".to_owned()),
        }
    }
}

impl Drop for SidecarManager {
    fn drop(&mut self) {
        self.clean_shutdown();
    }
}

fn candidate_search_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        let mut cur: Option<&Path> = Some(cwd.as_path());
        for _ in 0..MAX_ANCESTOR_SEARCH_DEPTH {
            if let Some(dir) = cur {
                if !roots.iter().any(|existing| existing == dir) {
                    roots.push(dir.to_path_buf());
                }
                cur = dir.parent();
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent();
        for _ in 0..MAX_ANCESTOR_SEARCH_DEPTH {
            if let Some(dir) = cur {
                if !roots.iter().any(|existing| existing == dir) {
                    roots.push(dir.to_path_buf());
                }
                cur = dir.parent();
            }
        }
    }
    roots
}

fn is_js_script(path: &Path) -> bool {
    matches!(
        path.extension().and_then(|ext| ext.to_str()),
        Some("js" | "cjs" | "mjs")
    )
}

fn resolve_node_executable(explicit: Option<&Path>) -> PathBuf {
    if let Some(path) = explicit {
        return path.to_path_buf();
    }
    if let Some(val) = std::env::var_os("PORACODE_NODE_PATH")
        && !val.is_empty()
    {
        return PathBuf::from(val);
    }
    PathBuf::from("node")
}

fn resolve_unpacked_asar_path(path: &Path) -> PathBuf {
    let mut rebuilt = PathBuf::new();
    let mut replaced = false;
    for comp in path.components() {
        if !replaced && comp.as_os_str() == "app.asar" {
            rebuilt.push("app.asar.unpacked");
            replaced = true;
        } else {
            rebuilt.push(comp.as_os_str());
        }
    }
    if replaced && rebuilt.is_file() {
        return rebuilt;
    }
    path.to_path_buf()
}

fn build_sidecar_command(config: &SidecarHostConfig) -> Result<Command, String> {
    if let Some(cmd) = std::env::var_os("PORACODE_SIDECAR_CMD")
        && !cmd.is_empty()
    {
        let mut command = Command::new(cmd);
        if let Some(script) = &config.script_path {
            command.arg(script);
        }
        if config.electron_run_as_node {
            command.env("ELECTRON_RUN_AS_NODE", "1");
        }
        return Ok(command);
    }

    let script = SidecarManager::resolve_sidecar_script(config.script_path.as_deref()).ok_or_else(
        || {
            "sidecar script (sidecarEntry.cjs) not found; set PORACODE_SIDECAR_PATH or SidecarHostConfig::script_path".to_owned()
        },
    )?;

    if let Some(node) = &config.node_executable {
        let mut command = Command::new(node);
        command.arg(script);
        if config.electron_run_as_node {
            command.env("ELECTRON_RUN_AS_NODE", "1");
        }
        return Ok(command);
    }

    if !is_js_script(&script) {
        return Ok(Command::new(script));
    }

    let node = resolve_node_executable(None);
    let mut command = Command::new(node);
    command.arg(script);
    Ok(command)
}

fn send_request(
    stdin_mutex: &Mutex<Option<ChildStdin>>,
    req: &SidecarRequest,
) -> Result<(), String> {
    let line = req.to_line().map_err(|err| err.to_string())?;
    let mut guard = lock_unpoisoned(stdin_mutex);
    let stdin = guard
        .as_mut()
        .ok_or_else(|| "sidecar stdin is closed".to_owned())?;
    stdin
        .write_all(line.as_bytes())
        .and_then(|()| stdin.write_all(b"\n"))
        .and_then(|()| stdin.flush())
        .map_err(|err| format!("failed to write sidecar request: {err}"))
}

fn reader_loop(
    inner: &SidecarInner,
    stdout: std::process::ChildStdout,
    generation: u64,
    hello_tx: mpsc::Sender<Result<String, String>>,
) {
    let mut reader = BufReader::new(stdout);
    let mut hello_tx = Some(hello_tx);
    let mut line = String::new();

    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let event = match SidecarEvent::parse_line(trimmed) {
                    Ok(ev) => ev,
                    Err(err) => {
                        if let Some(tx) = hello_tx.take() {
                            let _ = tx.send(Err(err.to_string()));
                            break;
                        }
                        broadcast_error(inner, None, "malformed_frame", &err.to_string(), false);
                        continue;
                    }
                };

                if let Some(tx) = hello_tx.take() {
                    match event {
                        SidecarEvent::Hello {
                            protocol_version,
                            sidecar_version,
                        } => {
                            if protocol_version != SIDECAR_PROTOCOL_VERSION {
                                let _ = tx.send(Err(format!(
                                    "sidecar protocol version mismatch: expected {SIDECAR_PROTOCOL_VERSION}, got {protocol_version}"
                                )));
                                break;
                            }
                            let _ = tx.send(Ok(sidecar_version));
                        }
                        SidecarEvent::Error { message, .. } => {
                            let _ = tx.send(Err(format!("sidecar error during hello: {message}")));
                            break;
                        }
                        other => {
                            let _ = tx
                                .send(Err(format!("expected sidecar hello event, got {other:?}")));
                            break;
                        }
                    }
                    continue;
                }

                dispatch_sidecar_event(inner, event);
            }
            Err(err) => {
                if let Some(tx) = hello_tx.take() {
                    let _ = tx.send(Err(format!("sidecar stdout read error: {err}")));
                } else {
                    broadcast_error(
                        inner,
                        None,
                        "io_error",
                        &format!("sidecar stdout read error: {err}"),
                        true,
                    );
                }
                break;
            }
        }
    }

    if let Some(tx) = hello_tx.take() {
        let _ = tx.send(Err(
            "sidecar exited before completing hello handshake".to_owned()
        ));
    }

    let mut state = lock_unpoisoned(&inner.state);
    for (_, tx) in state.pending_starts.drain() {
        let _ = tx.send(Err(
            "sidecar stream closed before session_started".to_owned()
        ));
    }
    for (_, (_, tx)) in state.pending_rpcs.drain() {
        let _ = tx.send(Err("sidecar stream closed before RPC completed".to_owned()));
    }
    state.reader_eof_gen = Some(generation);
    inner.cv.notify_all();
}

fn dispatch_sidecar_event(inner: &SidecarInner, event: SidecarEvent) {
    match event {
        SidecarEvent::Hello { .. } => {}
        SidecarEvent::SessionStarted { session_id } => {
            let (sink, waiter) = {
                let mut state = lock_unpoisoned(&inner.state);
                let waiter = state.pending_starts.remove(&session_id);
                let sink = state.sessions.get(&session_id).cloned();
                (sink, waiter)
            };
            if let Some(tx) = waiter {
                let _ = tx.send(Ok(()));
            }
            if let Some(sink) = sink {
                sink.on_session_started(&session_id);
            }
        }
        SidecarEvent::TextDelta {
            session_id,
            turn_id,
            delta,
        } => {
            let sink = lock_unpoisoned(&inner.state)
                .sessions
                .get(&session_id)
                .cloned();
            if let Some(sink) = sink {
                sink.on_text_delta(&session_id, &turn_id, &delta);
            }
        }
        SidecarEvent::ToolCall {
            session_id,
            turn_id,
            tool_call_id,
            name,
            status,
            input,
        } => {
            let sink = lock_unpoisoned(&inner.state)
                .sessions
                .get(&session_id)
                .cloned();
            if let Some(sink) = sink {
                sink.on_tool_call(
                    &session_id,
                    &turn_id,
                    &tool_call_id,
                    &name,
                    status,
                    input.as_ref(),
                );
            }
        }
        SidecarEvent::TurnCompleted {
            session_id,
            turn_id,
            stop_reason,
        } => {
            let sink = lock_unpoisoned(&inner.state)
                .sessions
                .get(&session_id)
                .cloned();
            if let Some(sink) = sink {
                sink.on_turn_completed(&session_id, &turn_id, stop_reason.as_deref());
            }
        }
        SidecarEvent::RequestOpened {
            session_id,
            request_id,
            method,
            params,
        } => {
            let sink = lock_unpoisoned(&inner.state)
                .sessions
                .get(&session_id)
                .cloned();
            if let Some(sink) = sink {
                sink.on_request_opened(&session_id, &request_id, &method, &params);
            }
        }
        SidecarEvent::RequestResolved {
            session_id,
            request_id,
        } => {
            let sink = lock_unpoisoned(&inner.state)
                .sessions
                .get(&session_id)
                .cloned();
            if let Some(sink) = sink {
                sink.on_request_resolved(&session_id, &request_id);
            }
        }
        SidecarEvent::SessionStatus {
            session_id,
            status,
            attention,
            provider_session_id,
        } => {
            let sink = lock_unpoisoned(&inner.state)
                .sessions
                .get(&session_id)
                .cloned();
            if let Some(sink) = sink {
                sink.on_session_status(
                    &session_id,
                    &status,
                    attention.as_deref(),
                    provider_session_id.as_deref(),
                );
            }
        }
        SidecarEvent::RpcResult {
            rpc_id,
            ok,
            result,
            error,
            ..
        } => {
            let waiter = lock_unpoisoned(&inner.state).pending_rpcs.remove(&rpc_id);
            if let Some((_, tx)) = waiter {
                if ok {
                    let _ = tx.send(Ok(result.unwrap_or(Value::Null)));
                } else {
                    let _ = tx.send(Err(error.unwrap_or_else(|| "sidecar RPC failed".to_owned())));
                }
            }
        }
        SidecarEvent::Error {
            session_id,
            code,
            message,
            fatal,
        } => {
            if let Some(sid) = session_id.as_deref() {
                let waiter = lock_unpoisoned(&inner.state).pending_starts.remove(sid);
                if let Some(tx) = waiter {
                    let _ = tx.send(Err(format!("{code}: {message}")));
                }
            }
            broadcast_error(inner, session_id.as_deref(), &code, &message, fatal);
        }
    }
}

fn broadcast_error(
    inner: &SidecarInner,
    session_id: Option<&str>,
    code: &str,
    message: &str,
    fatal: bool,
) {
    let sinks: Vec<Arc<dyn SidecarSessionSink>> = {
        let state = lock_unpoisoned(&inner.state);
        match session_id {
            Some(sid) => state.sessions.get(sid).cloned().into_iter().collect(),
            None => state.sessions.values().cloned().collect(),
        }
    };
    for sink in sinks {
        sink.on_error(session_id, code, message, fatal);
    }
}

fn shutdown_child_handles(inner: &SidecarInner, send_shutdown_frame: bool) {
    if send_shutdown_frame {
        let _ = send_request(&inner.stdin, &SidecarRequest::Shutdown);
    }
    // Close stdin so the child sees EOF and can exit cleanly.
    drop(lock_unpoisoned(&inner.stdin).take());

    if let Some(mut child) = lock_unpoisoned(&inner.child).take() {
        let deadline = Instant::now() + SHUTDOWN_GRACE;
        let mut exited = false;
        while Instant::now() < deadline {
            match child.try_wait() {
                Ok(Some(_)) | Err(_) => {
                    exited = true;
                    break;
                }
                Ok(None) => thread::sleep(SHUTDOWN_POLL),
            }
        }
        if !exited {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    if let Some(handle) = lock_unpoisoned(&inner.reader_thread).take() {
        let _ = handle.join();
    }
}

fn reaper_loop(inner: &SidecarInner) {
    loop {
        let action: Option<(u64, bool)> = {
            let mut state = lock_unpoisoned(&inner.state);
            loop {
                let current_state = state.lifecycle.state();
                if state.disposed && current_state == SidecarLifecycleState::Stopped {
                    return;
                }
                if matches!(current_state, SidecarLifecycleState::Starting) {
                    state = inner
                        .cv
                        .wait(state)
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    continue;
                }

                let now = now_ms();
                let should_stop = (state.disposed
                    && current_state != SidecarLifecycleState::Stopped)
                    || state.lifecycle.should_reap_idle(now)
                    || (current_state != SidecarLifecycleState::Stopped
                        && state.reader_eof_gen == Some(state.generation));

                if should_stop {
                    let send_shutdown = state.reader_eof_gen != Some(state.generation);
                    if !matches!(current_state, SidecarLifecycleState::Draining { .. }) {
                        let _ = state.lifecycle.begin_drain();
                    }
                    let generation = state.generation;
                    inner.cv.notify_all();
                    break Some((generation, send_shutdown));
                }

                if let Some(wait_dur) = state.next_idle_wait(now) {
                    let (guard, _) = inner
                        .cv
                        .wait_timeout(state, wait_dur)
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    state = guard;
                } else {
                    state = inner
                        .cv
                        .wait(state)
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                }
            }
        };

        if let Some((generation, send_shutdown)) = action {
            shutdown_child_handles(inner, send_shutdown);
            let mut state = lock_unpoisoned(&inner.state);
            if state.generation == generation
                && state.lifecycle.state() != SidecarLifecycleState::Stopped
            {
                let _ = state.lifecycle.mark_stopped();
                state.sessions.clear();
                for (_, tx) in state.pending_starts.drain() {
                    let _ = tx.send(Err("sidecar process stopped".to_owned()));
                }
                state.reader_eof_gen = None;
                inner.cv.notify_all();
            }
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    #[cfg(unix)]
    #[derive(Default)]
    struct RecordedEvents {
        started: Vec<String>,
        deltas: Vec<(String, String, String)>,
        tool_calls: Vec<(String, String, String, String, SidecarToolCallStatus)>,
        completed: Vec<(String, String, Option<String>)>,
        errors: Vec<(Option<String>, String, String, bool)>,
    }

    #[cfg(unix)]
    struct RecordingSink {
        events: Mutex<RecordedEvents>,
        cv: Condvar,
    }

    #[cfg(unix)]
    impl RecordingSink {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                events: Mutex::new(RecordedEvents::default()),
                cv: Condvar::new(),
            })
        }

        fn wait_for_completed(&self, expected_count: usize, timeout: Duration) -> bool {
            let deadline = Instant::now() + timeout;
            let mut guard = lock_unpoisoned(&self.events);
            while guard.completed.len() < expected_count {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return false;
                }
                let (next, _) = self
                    .cv
                    .wait_timeout(guard, remaining)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                guard = next;
            }
            true
        }
    }

    #[cfg(unix)]
    impl SidecarSessionSink for RecordingSink {
        fn on_session_started(&self, session_id: &str) {
            lock_unpoisoned(&self.events)
                .started
                .push(session_id.to_owned());
            self.cv.notify_all();
        }

        fn on_text_delta(&self, session_id: &str, turn_id: &str, delta: &str) {
            lock_unpoisoned(&self.events).deltas.push((
                session_id.to_owned(),
                turn_id.to_owned(),
                delta.to_owned(),
            ));
            self.cv.notify_all();
        }

        fn on_tool_call(
            &self,
            session_id: &str,
            turn_id: &str,
            tool_call_id: &str,
            name: &str,
            status: SidecarToolCallStatus,
            _input: Option<&Value>,
        ) {
            lock_unpoisoned(&self.events).tool_calls.push((
                session_id.to_owned(),
                turn_id.to_owned(),
                tool_call_id.to_owned(),
                name.to_owned(),
                status,
            ));
            self.cv.notify_all();
        }

        fn on_turn_completed(&self, session_id: &str, turn_id: &str, stop_reason: Option<&str>) {
            lock_unpoisoned(&self.events).completed.push((
                session_id.to_owned(),
                turn_id.to_owned(),
                stop_reason.map(str::to_owned),
            ));
            self.cv.notify_all();
        }

        fn on_error(&self, session_id: Option<&str>, code: &str, message: &str, fatal: bool) {
            lock_unpoisoned(&self.events).errors.push((
                session_id.map(str::to_owned),
                code.to_owned(),
                message.to_owned(),
                fatal,
            ));
            self.cv.notify_all();
        }
    }

    #[cfg(unix)]
    fn write_fake_sidecar_script(dir: &TempDir, spawn_marker: &Path, log_file: &Path) -> PathBuf {
        let script_path = dir.path().join("fake-sidecar.sh");
        let script = format!(
            r#"#!/bin/sh
set -eu
echo "spawned" >> "{marker}"
while IFS= read -r line; do
  printf '%s\n' "$line" >> "{log}"
  case "$line" in
    *'"type":"hello"'*)
      printf '%s\n' '{{"type":"hello","protocolVersion":1,"sidecarVersion":"test-1.0"}}'
      ;;
    *'"type":"start_session"'*)
      sid=$(printf '%s' "$line" | sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p')
      printf '{{"type":"session_started","sessionId":"%s"}}\n' "$sid"
      ;;
    *'"type":"send_prompt"'*)
      sid=$(printf '%s' "$line" | sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p')
      tid=$(printf '%s' "$line" | sed -n 's/.*"turnId":"\([^"]*\)".*/\1/p')
      printf '{{"type":"text_delta","sessionId":"%s","turnId":"%s","delta":"hello "}}\n' "$sid" "$tid"
      printf '{{"type":"tool_call","sessionId":"%s","turnId":"%s","toolCallId":"tc-1","name":"read_file","status":"running","input":{{"path":"a.txt"}}}}\n' "$sid" "$tid"
      printf '{{"type":"tool_call","sessionId":"%s","turnId":"%s","toolCallId":"tc-1","name":"read_file","status":"completed"}}\n' "$sid" "$tid"
      printf '{{"type":"turn_completed","sessionId":"%s","turnId":"%s","stopReason":"end_turn"}}\n' "$sid" "$tid"
      ;;
    *'"type":"cancel"'*)
      sid=$(printf '%s' "$line" | sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p')
      tid=$(printf '%s' "$line" | sed -n 's/.*"turnId":"\([^"]*\)".*/\1/p')
      if [ -z "$tid" ]; then tid="turn-cancel"; fi
      printf '{{"type":"turn_completed","sessionId":"%s","turnId":"%s","stopReason":"cancelled"}}\n' "$sid" "$tid"
      ;;
    *'"type":"shutdown"'*)
      echo "shutdown_received" >> "{marker}"
      exit 0
      ;;
  esac
done
"#,
            marker = spawn_marker.display(),
            log = log_file.display(),
        );
        fs::write(&script_path, script).expect("write fake sidecar script");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&script_path).expect("metadata").permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&script_path, perms).expect("chmod");
        }
        script_path
    }

    #[test]
    fn resolve_sidecar_script_finds_explicit_path() {
        let dir = TempDir::new().expect("tempdir");
        let missing = dir.path().join("missing.cjs");
        assert!(SidecarManager::resolve_sidecar_script(Some(&missing)).is_none());

        let present = dir.path().join("sidecarEntry.cjs");
        fs::write(&present, "// stub").expect("write stub");
        assert_eq!(
            SidecarManager::resolve_sidecar_script(Some(&present)),
            Some(present)
        );
    }

    #[test]
    fn resolve_sidecar_script_rewrites_app_asar_and_injects_electron_run_as_node() {
        let dir = TempDir::new().expect("tempdir");
        let asar_entry = dir
            .path()
            .join("app.asar")
            .join("dist")
            .join("main")
            .join("sidecarEntry.cjs");
        let unpacked_entry = dir
            .path()
            .join("app.asar.unpacked")
            .join("dist")
            .join("main")
            .join("sidecarEntry.cjs");
        fs::create_dir_all(unpacked_entry.parent().expect("parent")).expect("mkdir unpacked");
        fs::write(&unpacked_entry, "// unpacked sidecar").expect("write unpacked");
        assert_eq!(
            SidecarManager::resolve_sidecar_script(Some(&asar_entry)),
            Some(unpacked_entry.clone())
        );

        let cfg = SidecarHostConfig::new()
            .with_script_path(&asar_entry)
            .with_node_executable("/Applications/Poracode.app/Contents/MacOS/Poracode")
            .with_electron_run_as_node(true);
        let cmd = build_sidecar_command(&cfg).expect("build cmd");
        let envs: Vec<_> = cmd.get_envs().collect();
        assert!(
            envs.iter()
                .any(|(k, v)| *k == "ELECTRON_RUN_AS_NODE" && *v == Some(std::ffi::OsStr::new("1")))
        );
        let args: Vec<_> = cmd.get_args().collect();
        assert_eq!(args, vec![unpacked_entry.as_os_str()]);
    }

    #[cfg(unix)]
    #[test]
    fn lazy_spawn_handshake_events_cancel_and_idle_reap() {
        let dir = TempDir::new().expect("tempdir");
        let marker = dir.path().join("marker.txt");
        let log = dir.path().join("requests.log");
        let script = write_fake_sidecar_script(&dir, &marker, &log);

        let manager = SidecarManager::new(
            SidecarHostConfig::new()
                .with_script_path(&script)
                .with_node_executable("/bin/sh")
                .with_client_version("0.2.0-test")
                .with_policy(SidecarPolicy::new(80, 4)),
        );

        // Zero process spawned at construction.
        assert_eq!(manager.state(), SidecarLifecycleState::Stopped);
        assert_eq!(manager.active_session_count(), 0);
        assert!(!marker.exists(), "sidecar must not spawn at construction");

        let sink = RecordingSink::new();
        manager
            .start_session(
                "sess-1",
                "thread-1",
                "cursor",
                dir.path().to_str().expect("utf8 path"),
                Some("composer"),
                None,
                sink.clone(),
            )
            .expect("start_session");

        assert!(
            marker.exists(),
            "sidecar must spawn lazily on start_session"
        );
        assert_eq!(
            manager.state(),
            SidecarLifecycleState::Running { active_sessions: 1 }
        );
        assert_eq!(manager.active_session_count(), 1);

        manager
            .send_prompt("sess-1", "turn-1", "say hi")
            .expect("send_prompt");
        assert!(sink.wait_for_completed(1, Duration::from_secs(3)));

        manager.cancel("sess-1", Some("turn-2")).expect("cancel");
        assert!(sink.wait_for_completed(2, Duration::from_secs(3)));

        {
            let recorded = lock_unpoisoned(&sink.events);
            assert_eq!(recorded.started, vec!["sess-1".to_owned()]);
            assert_eq!(
                recorded.deltas,
                vec![(
                    "sess-1".to_owned(),
                    "turn-1".to_owned(),
                    "hello ".to_owned()
                )]
            );
            assert_eq!(recorded.tool_calls.len(), 2);
            assert_eq!(recorded.tool_calls[0].4, SidecarToolCallStatus::Running);
            assert_eq!(recorded.tool_calls[1].4, SidecarToolCallStatus::Completed);
            assert_eq!(
                recorded.completed[0],
                (
                    "sess-1".to_owned(),
                    "turn-1".to_owned(),
                    Some("end_turn".to_owned())
                )
            );
            assert_eq!(
                recorded.completed[1],
                (
                    "sess-1".to_owned(),
                    "turn-2".to_owned(),
                    Some("cancelled".to_owned())
                )
            );
        }

        manager.end_session("sess-1").expect("end_session");
        assert_eq!(manager.active_session_count(), 0);

        // Wait for automatic idle reap back to Stopped.
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            if manager.state() == SidecarLifecycleState::Stopped {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(manager.state(), SidecarLifecycleState::Stopped);

        let marker_contents = fs::read_to_string(&marker).expect("read marker");
        assert!(
            marker_contents.contains("shutdown_received"),
            "idle reap must send shutdown: {marker_contents}"
        );
        let log_contents = fs::read_to_string(&log).expect("read request log");
        assert!(log_contents.contains("\"type\":\"hello\""));
        assert!(log_contents.contains("\"type\":\"shutdown\""));

        manager.clean_shutdown();
    }

    #[test]
    fn dispatches_request_lifecycle_session_status_and_correlated_rpc_results() {
        type StatusRecord = (String, String, Option<String>, Option<String>);
        struct CaptureSink {
            opened: Mutex<Vec<(String, String, String, Value)>>,
            resolved: Mutex<Vec<(String, String)>>,
            statuses: Mutex<Vec<StatusRecord>>,
        }
        impl SidecarSessionSink for CaptureSink {
            fn on_session_started(&self, _: &str) {}
            fn on_text_delta(&self, _: &str, _: &str, _: &str) {}
            fn on_tool_call(
                &self,
                _: &str,
                _: &str,
                _: &str,
                _: &str,
                _: SidecarToolCallStatus,
                _: Option<&Value>,
            ) {
            }
            fn on_turn_completed(&self, _: &str, _: &str, _: Option<&str>) {}
            fn on_error(&self, _: Option<&str>, _: &str, _: &str, _: bool) {}
            fn on_request_opened(
                &self,
                session_id: &str,
                request_id: &str,
                method: &str,
                params: &Value,
            ) {
                lock_unpoisoned(&self.opened).push((
                    session_id.to_owned(),
                    request_id.to_owned(),
                    method.to_owned(),
                    params.clone(),
                ));
            }
            fn on_request_resolved(&self, session_id: &str, request_id: &str) {
                lock_unpoisoned(&self.resolved)
                    .push((session_id.to_owned(), request_id.to_owned()));
            }
            fn on_session_status(
                &self,
                session_id: &str,
                status: &str,
                attention: Option<&str>,
                provider_session_id: Option<&str>,
            ) {
                lock_unpoisoned(&self.statuses).push((
                    session_id.to_owned(),
                    status.to_owned(),
                    attention.map(str::to_owned),
                    provider_session_id.map(str::to_owned),
                ));
            }
        }

        let manager = SidecarManager::new(SidecarHostConfig::new());
        let sink = Arc::new(CaptureSink {
            opened: Mutex::new(Vec::new()),
            resolved: Mutex::new(Vec::new()),
            statuses: Mutex::new(Vec::new()),
        });
        let (rpc_tx, rpc_rx) = mpsc::channel();
        let (err_tx, err_rx) = mpsc::channel();
        {
            let mut st = lock_unpoisoned(&manager.inner.state);
            st.sessions.insert(
                "sess-1".to_owned(),
                sink.clone() as Arc<dyn SidecarSessionSink>,
            );
            st.pending_rpcs
                .insert("rpc-ok".to_owned(), (Some("sess-1".to_owned()), rpc_tx));
            st.pending_rpcs
                .insert("rpc-err".to_owned(), (Some("sess-1".to_owned()), err_tx));
        }

        dispatch_sidecar_event(
            &manager.inner,
            SidecarEvent::RequestOpened {
                session_id: "sess-1".to_owned(),
                request_id: "req-1".to_owned(),
                method: "item/tool/requestUserInput".to_owned(),
                params: serde_json::json!({ "q": "y/n" }),
            },
        );
        dispatch_sidecar_event(
            &manager.inner,
            SidecarEvent::RequestResolved {
                session_id: "sess-1".to_owned(),
                request_id: "req-1".to_owned(),
            },
        );
        dispatch_sidecar_event(
            &manager.inner,
            SidecarEvent::SessionStatus {
                session_id: "sess-1".to_owned(),
                status: "working".to_owned(),
                attention: Some("needs-input".to_owned()),
                provider_session_id: Some("vendor-123".to_owned()),
            },
        );
        dispatch_sidecar_event(
            &manager.inner,
            SidecarEvent::RpcResult {
                rpc_id: "rpc-ok".to_owned(),
                session_id: Some("sess-1".to_owned()),
                ok: true,
                result: Some(serde_json::json!({ "version": 1 })),
                error: None,
            },
        );
        dispatch_sidecar_event(
            &manager.inner,
            SidecarEvent::RpcResult {
                rpc_id: "rpc-err".to_owned(),
                session_id: Some("sess-1".to_owned()),
                ok: false,
                result: None,
                error: Some("denied".to_owned()),
            },
        );

        assert_eq!(lock_unpoisoned(&sink.opened).len(), 1);
        assert_eq!(
            *lock_unpoisoned(&sink.resolved),
            vec![("sess-1".to_owned(), "req-1".to_owned())]
        );
        assert_eq!(
            *lock_unpoisoned(&sink.statuses),
            vec![(
                "sess-1".to_owned(),
                "working".to_owned(),
                Some("needs-input".to_owned()),
                Some("vendor-123".to_owned()),
            )]
        );
        assert_eq!(
            rpc_rx.recv().expect("rpc ok"),
            Ok(serde_json::json!({ "version": 1 }))
        );
        assert_eq!(err_rx.recv().expect("rpc err"), Err("denied".to_owned()));
        manager.clean_shutdown();
    }
}
