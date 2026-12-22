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

use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, mpsc};
use std::thread::{self, JoinHandle};
#[cfg(all(test, unix))]
use std::time::Instant;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use poracode_supervisor::sidecar::{
    SIDECAR_PROTOCOL_VERSION, SidecarEvent, SidecarLifecycle, SidecarLifecycleState, SidecarPolicy,
    SidecarRequest, SidecarRuntimeEvent, SidecarToolCallStatus, SidecarWslLocation,
};
use serde_json::Value;
use uuid::Uuid;

// Matches DEFAULT_MAX_FRAME_BYTES in sidecarEntry.ts. An oversized line
// cannot be correlated with a turn once the receiver discards it.
const MAX_REQUEST_BYTES: usize = 4 * 1024 * 1024;
const HELLO_TIMEOUT: Duration = Duration::from_secs(15);
const START_SESSION_TIMEOUT: Duration = Duration::from_secs(30);
const RPC_TIMEOUT: Duration = Duration::from_secs(30);
// Provider disposal can spend 2s on SDK return and up to 6s terminating its process tree.
// Waiting returns immediately when the sidecar exits normally.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(10);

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
    #[allow(clippy::too_many_arguments)]
    fn on_tool_call(
        &self,
        session_id: &str,
        turn_id: &str,
        tool_call_id: &str,
        name: &str,
        status: SidecarToolCallStatus,
        input: Option<&Value>,
        result: Option<&Value>,
    );

    /// An allowlisted reasoning, consumption or context update for a turn.
    fn on_runtime_event(&self, _session_id: &str, _turn_id: &str, _event: &SidecarRuntimeEvent) {}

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

    /// A user-facing advisory, including one received after a turn ends.
    fn on_session_warning(&self, _session_id: &str, _message: &str) {}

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
        self.lifecycle
            .idle_remaining_ms(now)
            .map(Duration::from_millis)
    }
}

struct SidecarChild {
    process: Child,
    #[cfg(windows)]
    _job: poracode_supervisor::provider_transport::WindowsJob,
}

impl SidecarChild {
    fn spawn(command: &mut Command) -> std::io::Result<Self> {
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        #[cfg(windows)]
        let (process, job) = poracode_supervisor::provider_transport::WindowsJob::spawn(command)?;
        #[cfg(not(windows))]
        let process = command.spawn()?;
        Ok(Self {
            process,
            #[cfg(windows)]
            _job: job,
        })
    }

    fn shutdown(mut self, grace: Duration) {
        // On Windows dropping the job also closes descendant copies of stdout.
        #[cfg(unix)]
        let _ = super::binary_exec::wait_unreaped_child(&mut self.process, grace, true, true);
        #[cfg(not(unix))]
        let _ = super::binary_exec::wait_child_with_timeout(&mut self.process, grace, false);
    }
}

struct SidecarInner {
    config: SidecarHostConfig,
    state: Mutex<ManagerState>,
    cv: Condvar,
    stdin: Mutex<Option<ChildStdin>>,
    child: Mutex<Option<SidecarChild>>,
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
        mcp_servers: &[Value],
        sink: Arc<dyn SidecarSessionSink>,
    ) -> Result<(), String> {
        self.start_session_with_profile_env(
            session_id,
            thread_id,
            provider_id,
            cwd,
            model,
            resume_session_id,
            mcp_servers,
            None,
            None,
            None,
            sink,
        )
    }

    /// Start a session with an environment scoped to its provider worker.
    #[allow(clippy::too_many_arguments)]
    pub fn start_session_with_profile_env(
        &self,
        session_id: &str,
        thread_id: &str,
        provider_id: &str,
        cwd: &str,
        model: Option<&str>,
        resume_session_id: Option<&str>,
        mcp_servers: &[Value],
        profile_env: Option<&BTreeMap<String, String>>,
        context_size: Option<&str>,
        wsl_location: Option<&SidecarWslLocation>,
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
        if profile_env.is_some_and(|env| env.keys().any(|key| super::host_only_env(key))) {
            return Err("sidecar profile environment contains a reserved key".to_owned());
        }
        if wsl_location.is_some()
            && (profile_env.is_some()
                || !matches!(provider_id, "claude" | "cursor")
                || (provider_id == "cursor" && !mcp_servers.is_empty())
                || (!mcp_servers.is_empty()
                    && wsl_location
                        .and_then(|location| location.relay_path.as_ref())
                        .is_none()))
        {
            return Err("WSL sidecar cannot use this provider configuration".to_owned());
        }

        let (start_tx, start_rx) = mpsc::channel::<Result<(), String>>();
        {
            let mut state = self.ensure_running()?;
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
            wsl_location: wsl_location.cloned(),
            model: model.map(str::to_owned),
            resume_session_id: resume_session_id.map(str::to_owned),
            mcp_servers: mcp_servers.to_vec(),
            profile_env: profile_env.cloned(),
            context_size: context_size.map(str::to_owned),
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
        self.send_prompt_with_mcp(session_id, turn_id, prompt, None)
    }

    pub fn send_prompt_with_mcp(
        &self,
        session_id: &str,
        turn_id: &str,
        prompt: &str,
        mcp_servers: Option<Vec<Value>>,
    ) -> Result<(), String> {
        self.send_prompt_with_mcp_and_config(
            session_id,
            turn_id,
            prompt,
            None,
            mcp_servers,
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn send_prompt_with_mcp_and_config(
        &self,
        session_id: &str,
        turn_id: &str,
        prompt: &str,
        segments: Option<&Value>,
        mcp_servers: Option<Vec<Value>>,
        config: Option<&Value>,
        relay_path: Option<&str>,
    ) -> Result<(), String> {
        if config.is_some_and(|value| !value.is_object()) {
            return Err("sidecar turn config must be an object".to_owned());
        }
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
                segments: segments.cloned(),
                mcp_servers,
                relay_path: relay_path.map(str::to_owned),
                config: config.cloned(),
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
        self.steer_turn_with_config(session_id, turn_id, prompt, None, None)
    }

    pub fn steer_turn_with_config(
        &self,
        session_id: &str,
        turn_id: &str,
        prompt: &str,
        segments: Option<&Value>,
        config: Option<&Value>,
    ) -> Result<(), String> {
        if config.is_some_and(|value| !value.is_object()) {
            return Err("sidecar turn config must be an object".to_owned());
        }
        if turn_id.trim().is_empty() || prompt.trim().is_empty() {
            return Err("turn_id and prompt must not be empty".to_owned());
        }
        self.call_session_rpc(session_id, |rpc_id| SidecarRequest::SteerTurn {
            rpc_id,
            session_id: session_id.to_owned(),
            turn_id: turn_id.to_owned(),
            prompt: prompt.to_owned(),
            segments: segments.cloned(),
            config: config.cloned(),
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
        let generation = state.generation;
        drop(state);
        let sent = encode_request(&SidecarRequest::EndSession {
            session_id: session_id.to_owned(),
        })
        .and_then(|line| {
            let mut stdin = lock_unpoisoned(&self.inner.stdin);
            if lock_unpoisoned(&self.inner.state).generation == generation {
                write_request(&mut stdin, &line)
            } else {
                Err("sidecar generation changed before session cleanup".to_owned())
            }
        });
        let mut state = lock_unpoisoned(&self.inner.state);
        let res = if state.generation == generation {
            state
                .lifecycle
                .end_session(now_ms())
                .map_err(|err| err.to_string())
        } else {
            Err("sidecar generation changed before session cleanup".to_owned())
        };
        self.inner.cv.notify_all();
        sent.and(res)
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
        let _ = self.end_session(session_id);
    }

    fn ensure_running(&self) -> Result<MutexGuard<'_, ManagerState>, String> {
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
                        return Ok(state);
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
                Ok(state)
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

        let hello_line = SidecarRequest::Hello {
            protocol_version: SIDECAR_PROTOCOL_VERSION,
            client_version: self.inner.config.client_version.clone(),
        }
        .to_line()
        .map_err(|err| err.to_string())?;
        let mut owned = SidecarChild::spawn(&mut command)
            .map_err(|err| format!("failed to spawn Node sidecar: {err}"))?;
        let (Some(mut stdin), Some(stdout)) =
            (owned.process.stdin.take(), owned.process.stdout.take())
        else {
            owned.shutdown(Duration::ZERO);
            return Err("sidecar stdio unavailable".to_owned());
        };
        if let Err(err) = stdin
            .write_all(hello_line.as_bytes())
            .and_then(|()| stdin.write_all(b"\n"))
            .and_then(|()| stdin.flush())
        {
            drop(stdin);
            owned.shutdown(Duration::ZERO);
            return Err(format!("failed to write sidecar hello frame: {err}"));
        }

        *lock_unpoisoned(&self.inner.stdin) = Some(stdin);
        *lock_unpoisoned(&self.inner.child) = Some(owned);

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

// Electron's Node loader understands app.asar and redirects unpacked files
// itself. Starting from the physical unpacked file loses access to sibling
// chunks that remain in the archive.
fn electron_asar_path(path: &Path) -> PathBuf {
    let mut virtual_path = PathBuf::new();
    let mut archive = None;
    for component in path.components() {
        if archive.is_none() && component.as_os_str() == "app.asar.unpacked" {
            virtual_path.push("app.asar");
            archive = Some(virtual_path.clone());
        } else {
            virtual_path.push(component.as_os_str());
        }
    }
    if archive.is_some_and(|archive| archive.is_file()) {
        virtual_path
    } else {
        path.to_path_buf()
    }
}

fn build_sidecar_command(config: &SidecarHostConfig) -> Result<Command, String> {
    let mut command = sidecar_command(config)?;
    super::remove_host_only_env(&mut command, std::env::vars_os().map(|(key, _)| key));
    Ok(command)
}

fn sidecar_command(config: &SidecarHostConfig) -> Result<Command, String> {
    if let Some(cmd) = std::env::var_os("PORACODE_SIDECAR_CMD")
        && !cmd.is_empty()
    {
        let mut command = super::binary_exec::hidden_command(cmd);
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
        let mut command = super::binary_exec::hidden_command(node);
        command.arg(if config.electron_run_as_node {
            electron_asar_path(&script)
        } else {
            script
        });
        if config.electron_run_as_node {
            command.env("ELECTRON_RUN_AS_NODE", "1");
        }
        return Ok(command);
    }

    if !is_js_script(&script) {
        return Ok(super::binary_exec::hidden_command(script));
    }

    let node = resolve_node_executable(None);
    let mut command = super::binary_exec::hidden_command(node);
    command.arg(script);
    Ok(command)
}

fn send_request(
    stdin_mutex: &Mutex<Option<ChildStdin>>,
    req: &SidecarRequest,
) -> Result<(), String> {
    let line = encode_request(req)?;
    write_request(&mut lock_unpoisoned(stdin_mutex), &line)
}

fn encode_request(req: &SidecarRequest) -> Result<String, String> {
    let line = req.to_line().map_err(|err| err.to_string())?;
    if line.len() > MAX_REQUEST_BYTES {
        return Err("Sidecar request exceeds the 4 MiB frame limit.".to_owned());
    }
    Ok(line)
}

fn write_request(stdin: &mut Option<ChildStdin>, line: &str) -> Result<(), String> {
    let stdin = stdin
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
        match (&mut reader)
            .take(MAX_REQUEST_BYTES as u64 + 1)
            .read_line(&mut line)
        {
            Ok(0) => break,
            Ok(_) if line.len() > MAX_REQUEST_BYTES => {
                if let Some(tx) = hello_tx.take() {
                    let _ = tx.send(Err("Sidecar frame exceeds the 4 MiB limit.".to_owned()));
                } else {
                    broadcast_error(
                        inner,
                        generation,
                        None,
                        "oversized_frame",
                        "Sidecar frame exceeds the 4 MiB limit.",
                        true,
                    );
                }
                break;
            }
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
                        broadcast_error(
                            inner,
                            generation,
                            None,
                            "malformed_frame",
                            &err.to_string(),
                            false,
                        );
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

                dispatch_sidecar_event(inner, generation, event);
            }
            Err(err) => {
                if let Some(tx) = hello_tx.take() {
                    let _ = tx.send(Err(format!("sidecar stdout read error: {err}")));
                } else {
                    broadcast_error(
                        inner,
                        generation,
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

    finish_reader(inner, generation);
}

fn finish_reader(inner: &SidecarInner, generation: u64) {
    let mut state = lock_unpoisoned(&inner.state);
    let sinks: Vec<_> = if state.generation == generation
        && matches!(
            state.lifecycle.state(),
            SidecarLifecycleState::Running { .. }
        ) {
        state.sessions.values().cloned().collect()
    } else {
        Vec::new()
    };
    if state.generation == generation {
        for (_, tx) in state.pending_starts.drain() {
            let _ = tx.send(Err(
                "sidecar stream closed before session_started".to_owned()
            ));
        }
        for (_, (_, tx)) in state.pending_rpcs.drain() {
            let _ = tx.send(Err("sidecar stream closed before RPC completed".to_owned()));
        }
        state.reader_eof_gen = Some(generation);
    }
    inner.cv.notify_all();
    drop(state);
    for sink in sinks {
        sink.on_error(
            None,
            "sidecar_eof",
            "Sidecar process exited unexpectedly",
            true,
        );
    }
}

fn event_state(
    inner: &SidecarInner,
    generation: u64,
) -> Option<std::sync::MutexGuard<'_, ManagerState>> {
    let state = lock_unpoisoned(&inner.state);
    (state.generation == generation).then_some(state)
}

fn dispatch_sidecar_event(inner: &SidecarInner, generation: u64, event: SidecarEvent) {
    match event {
        SidecarEvent::Hello { .. } => {}
        SidecarEvent::SessionStarted { session_id } => {
            let (sink, waiter) = {
                let Some(mut state) = event_state(inner, generation) else {
                    return;
                };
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
            let Some(state) = event_state(inner, generation) else {
                return;
            };
            let sink = state.sessions.get(&session_id).cloned();
            drop(state);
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
            result,
        } => {
            let Some(state) = event_state(inner, generation) else {
                return;
            };
            let sink = state.sessions.get(&session_id).cloned();
            drop(state);
            if let Some(sink) = sink {
                sink.on_tool_call(
                    &session_id,
                    &turn_id,
                    &tool_call_id,
                    &name,
                    status,
                    input.as_ref(),
                    result.as_ref(),
                );
            }
        }
        SidecarEvent::RuntimeEvent {
            session_id,
            turn_id,
            event,
        } => {
            let Some(state) = event_state(inner, generation) else {
                return;
            };
            let sink = state.sessions.get(&session_id).cloned();
            drop(state);
            if let Some(sink) = sink {
                sink.on_runtime_event(&session_id, &turn_id, &event);
            }
        }
        SidecarEvent::TurnCompleted {
            session_id,
            turn_id,
            stop_reason,
        } => {
            let Some(state) = event_state(inner, generation) else {
                return;
            };
            let sink = state.sessions.get(&session_id).cloned();
            drop(state);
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
            let Some(state) = event_state(inner, generation) else {
                return;
            };
            let sink = state.sessions.get(&session_id).cloned();
            drop(state);
            if let Some(sink) = sink {
                sink.on_request_opened(&session_id, &request_id, &method, &params);
            }
        }
        SidecarEvent::RequestResolved {
            session_id,
            request_id,
        } => {
            let Some(state) = event_state(inner, generation) else {
                return;
            };
            let sink = state.sessions.get(&session_id).cloned();
            drop(state);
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
            let Some(state) = event_state(inner, generation) else {
                return;
            };
            let sink = state.sessions.get(&session_id).cloned();
            drop(state);
            if let Some(sink) = sink {
                sink.on_session_status(
                    &session_id,
                    &status,
                    attention.as_deref(),
                    provider_session_id.as_deref(),
                );
            }
        }
        SidecarEvent::SessionWarning {
            session_id,
            message,
            presentation,
        } => {
            if presentation != "notice" || message.is_empty() || message.len() > 8192 {
                return;
            }
            let Some(state) = event_state(inner, generation) else {
                return;
            };
            let sink = state.sessions.get(&session_id).cloned();
            drop(state);
            if let Some(sink) = sink {
                sink.on_session_warning(&session_id, &message);
            }
        }
        SidecarEvent::RpcResult {
            rpc_id,
            ok,
            result,
            error,
            ..
        } => {
            let Some(mut state) = event_state(inner, generation) else {
                return;
            };
            let waiter = state.pending_rpcs.remove(&rpc_id);
            drop(state);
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
                let Some(mut state) = event_state(inner, generation) else {
                    return;
                };
                let waiter = state.pending_starts.remove(sid);
                if let Some(tx) = waiter {
                    let _ = tx.send(Err(format!("{code}: {message}")));
                }
            }
            broadcast_error(
                inner,
                generation,
                session_id.as_deref(),
                &code,
                &message,
                fatal,
            );
        }
    }
}

fn broadcast_error(
    inner: &SidecarInner,
    generation: u64,
    session_id: Option<&str>,
    code: &str,
    message: &str,
    fatal: bool,
) {
    let sinks: Vec<Arc<dyn SidecarSessionSink>> = {
        let Some(state) = event_state(inner, generation) else {
            return;
        };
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

    if let Some(child) = lock_unpoisoned(&inner.child).take() {
        child.shutdown(SHUTDOWN_GRACE);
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

    #[derive(Default)]
    struct RecordedEvents {
        started: Vec<String>,
        deltas: Vec<(String, String, String)>,
        tool_calls: Vec<(String, String, String, String, SidecarToolCallStatus)>,
        completed: Vec<(String, String, Option<String>)>,
        errors: Vec<(Option<String>, String, String, bool)>,
    }

    struct RecordingSink {
        events: Mutex<RecordedEvents>,
        cv: Condvar,
    }

    impl RecordingSink {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                events: Mutex::new(RecordedEvents::default()),
                cv: Condvar::new(),
            })
        }

        #[cfg(unix)]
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
            _result: Option<&Value>,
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
      printf '%s\n' '{{"type":"hello","protocolVersion":4,"sidecarVersion":"test-1.0"}}'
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
        crate::test_script::write_executable(&script_path, &script);
        script_path
    }

    #[test]
    fn oversized_prompt_is_rejected_before_writing_to_the_sidecar() {
        let request = SidecarRequest::SendPrompt {
            session_id: "s".to_owned(),
            turn_id: "t".to_owned(),
            prompt: "x".repeat(MAX_REQUEST_BYTES),
            segments: None,
            mcp_servers: Some(Vec::new()),
            relay_path: None,
            config: None,
        };
        let error = encode_request(&request).expect_err("oversized request");
        assert!(error.contains("frame limit"));
    }

    #[test]
    fn sidecar_environment_excludes_host_credentials() {
        let keys = [
            "poracode_hostd_framed_ipc_token",
            "PoRaCoDe_BrOwSeR_McP_ToKeN",
            "PROFILE_SETTING",
        ];
        let mut command = Command::new("unused");
        for key in keys {
            command.env(key, "fixture");
        }
        super::super::remove_host_only_env(&mut command, keys.map(std::ffi::OsString::from));
        for (key, value) in command.get_envs() {
            if key.to_str().is_some_and(super::super::host_only_env) {
                assert!(value.is_none());
            }
        }
        assert!(command.get_envs().any(|(key, value)| {
            key == "PROFILE_SETTING" && value == Some(std::ffi::OsStr::new("fixture"))
        }));

        let manager = SidecarManager::new(SidecarHostConfig::new());
        for key in &keys[..2] {
            let env = BTreeMap::from([(key.to_string(), "fixture".to_owned())]);
            assert_eq!(
                manager
                    .start_session_with_profile_env(
                        "session",
                        "thread",
                        "claude",
                        "/tmp",
                        None,
                        None,
                        &[],
                        Some(&env),
                        None,
                        None,
                        RecordingSink::new(),
                    )
                    .expect_err("reserved profile key"),
                "sidecar profile environment contains a reserved key"
            );
        }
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
        // A real archive is required before switching to its virtual path.
        assert_eq!(args, vec![unpacked_entry.as_os_str()]);
        fs::write(dir.path().join("app.asar"), "archive").expect("write archive");
        let cmd = build_sidecar_command(&cfg).expect("build Electron cmd");
        assert_eq!(
            cmd.get_args().collect::<Vec<_>>(),
            vec![asar_entry.as_os_str()]
        );
    }

    #[test]
    fn retired_reader_cannot_complete_or_clear_current_generation_waiters() {
        let manager = SidecarManager::new(SidecarHostConfig::new());
        let (start_tx, start_rx) = mpsc::channel();
        let (rpc_tx, rpc_rx) = mpsc::channel();
        {
            let mut state = lock_unpoisoned(&manager.inner.state);
            state.generation = 2;
            state.pending_starts.insert("session".into(), start_tx);
            state
                .pending_rpcs
                .insert("rpc".into(), (Some("session".into()), rpc_tx));
        }
        dispatch_sidecar_event(
            &manager.inner,
            1,
            SidecarEvent::SessionStarted {
                session_id: "session".into(),
            },
        );
        dispatch_sidecar_event(
            &manager.inner,
            1,
            SidecarEvent::RpcResult {
                rpc_id: "rpc".into(),
                session_id: Some("session".into()),
                ok: true,
                result: Some(Value::Null),
                error: None,
            },
        );
        finish_reader(&manager.inner, 1);
        assert!(start_rx.try_recv().is_err());
        assert!(rpc_rx.try_recv().is_err());
        let state = lock_unpoisoned(&manager.inner.state);
        assert_eq!(state.reader_eof_gen, None);
        assert!(state.pending_starts.contains_key("session"));
        assert!(state.pending_rpcs.contains_key("rpc"));
    }

    #[cfg(unix)]
    #[test]
    fn unexpected_eof_notifies_active_sessions() {
        let dir = TempDir::new().expect("tempdir");
        let script =
            write_fake_sidecar_script(&dir, &dir.path().join("marker"), &dir.path().join("log"));
        let contents = fs::read_to_string(&script).expect("script");
        let contents = contents.replace(
            r#"*'"type":"send_prompt"'*)"#,
            r#"*'"type":"send_prompt"'*) exit 1 #"#,
        );
        fs::write(&script, contents).expect("write script");
        let manager = SidecarManager::new(
            SidecarHostConfig::new()
                .with_script_path(&script)
                .with_node_executable("/bin/sh"),
        );
        let sink = RecordingSink::new();
        manager
            .start_session(
                "s",
                "t",
                "cursor",
                dir.path().to_str().expect("path"),
                None,
                None,
                &[],
                sink.clone(),
            )
            .expect("start");
        manager.send_prompt("s", "turn", "hello").expect("prompt");
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut events = lock_unpoisoned(&sink.events);
        while events.errors.is_empty() {
            let remaining = deadline.saturating_duration_since(Instant::now());
            assert!(!remaining.is_zero(), "missing EOF notification");
            events = sink
                .cv
                .wait_timeout(events, remaining)
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .0;
        }
        assert!(
            events
                .errors
                .iter()
                .any(|(_, code, _, fatal)| code == "sidecar_eof" && *fatal)
        );
    }

    #[cfg(unix)]
    #[test]
    fn shutdown_allows_provider_cleanup_to_finish() {
        let dir = TempDir::new().expect("tempdir");
        let marker = dir.path().join("marker.txt");
        let script = write_fake_sidecar_script(&dir, &marker, &dir.path().join("requests.log"));
        let source = fs::read_to_string(&script).expect("read script");
        fs::write(
            &script,
            source.replace(
                "      echo \"shutdown_received\"",
                "      sleep 1\n      echo \"shutdown_received\"",
            ),
        )
        .expect("write delayed shutdown fixture");
        let manager = SidecarManager::new(
            SidecarHostConfig::new()
                .with_script_path(&script)
                .with_node_executable("/bin/sh"),
        );
        manager
            .start_session(
                "session",
                "thread",
                "claude",
                "/tmp",
                None,
                None,
                &[],
                RecordingSink::new(),
            )
            .expect("start");
        manager.clean_shutdown();
        assert!(
            fs::read_to_string(marker)
                .expect("read marker")
                .contains("shutdown_received")
        );
    }

    #[cfg(unix)]
    #[test]
    fn start_session_sends_scoped_profile_environment() {
        let dir = TempDir::new().expect("tempdir");
        let log = dir.path().join("requests.log");
        let script = write_fake_sidecar_script(&dir, &dir.path().join("marker.txt"), &log);
        let manager = SidecarManager::new(
            SidecarHostConfig::new()
                .with_script_path(&script)
                .with_node_executable("/bin/sh"),
        );
        let env = BTreeMap::from([("PROFILE_KEY".to_owned(), "fixture-value".to_owned())]);
        manager
            .start_session_with_profile_env(
                "profile",
                "thread",
                "claude",
                "/tmp",
                None,
                None,
                &[],
                Some(&env),
                Some("large"),
                None,
                RecordingSink::new(),
            )
            .expect("start profile session");
        let config = serde_json::json!({"model": "fixture-model", "fast": true});
        manager
            .send_prompt_with_mcp_and_config(
                "profile",
                "turn",
                "fixture",
                None,
                Some(vec![]),
                Some(&config),
                None,
            )
            .expect("send configured prompt");
        manager.end_session("profile").expect("end profile session");
        manager.clean_shutdown();
        let requests = fs::read_to_string(log).expect("read requests");
        let start = requests
            .lines()
            .find_map(|line| {
                let frame: Value = serde_json::from_str(line).expect("request JSON");
                (frame["type"] == "start_session").then_some(frame)
            })
            .expect("start frame");
        assert_eq!(start["profileEnv"]["PROFILE_KEY"], "fixture-value");
        assert_eq!(start["contextSize"], "large");
        let prompt = requests
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).expect("request JSON"))
            .find(|frame| frame["type"] == "send_prompt")
            .expect("prompt frame");
        assert_eq!(prompt["config"], config);
        assert_eq!(prompt["mcpServers"], serde_json::json!([]));
    }

    #[cfg(unix)]
    #[test]
    fn exited_sidecar_does_not_leave_descendant_holding_stdout() {
        let mut command = Command::new("/bin/sh");
        command
            .args(["-c", "sleep 8 & echo ready"])
            .stdout(Stdio::piped());
        let mut child = SidecarChild::spawn(&mut command).expect("spawn");
        let mut reader = BufReader::new(child.process.stdout.take().expect("stdout"));
        let mut line = String::new();
        reader.read_line(&mut line).expect("ready");
        assert_eq!(line.trim(), "ready");
        let started = Instant::now();
        child.shutdown(Duration::from_secs(2));
        reader.read_to_end(&mut Vec::new()).expect("stdout EOF");
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn forced_sidecar_shutdown_releases_descendant_stdout() {
        const ROLE: &str = "PORACODE_TEST_SIDECAR_PROCESS_ROLE";
        let mut command = Command::new(std::env::current_exe().expect("test binary"));
        command.args(["--exact", "native_supervisor::sidecar_host::tests::forced_sidecar_shutdown_releases_descendant_stdout", "--nocapture"]);
        match std::env::var(ROLE).as_deref() {
            Ok("descendant") => {
                println!("descendant-ready");
                std::io::stdout().flush().expect("flush");
                thread::sleep(Duration::from_secs(8));
                return;
            }
            Ok("sidecar") => {
                std::io::stdin().read_exact(&mut [0]).expect("start");
                command
                    .env(ROLE, "descendant")
                    .status()
                    .expect("descendant");
                return;
            }
            _ => {}
        }
        command
            .env(ROLE, "sidecar")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        let mut child = SidecarChild::spawn(&mut command).expect("spawn");
        child
            .process
            .stdin
            .take()
            .expect("stdin")
            .write_all(b"x")
            .expect("signal");
        let mut reader = BufReader::new(child.process.stdout.take().expect("stdout"));
        assert!(
            reader
                .by_ref()
                .lines()
                .any(|line| line.is_ok_and(|text| text.contains("descendant-ready")))
        );
        let started = std::time::Instant::now();
        child.shutdown(Duration::from_millis(50));
        reader.read_to_end(&mut Vec::new()).expect("stdout EOF");
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn ready_sidecar_keeps_state_locked_until_session_is_registered() {
        let manager = SidecarManager::new(
            SidecarHostConfig::new().with_policy(SidecarPolicy::new(60_000, 1)),
        );
        {
            let mut state = lock_unpoisoned(&manager.inner.state);
            state.lifecycle.begin_start().expect("begin start");
            state.lifecycle.mark_ready(now_ms()).expect("mark ready");
        }
        let mut state = manager.ensure_running().expect("ready sidecar");
        assert!(manager.inner.state.try_lock().is_err());
        state.lifecycle.begin_session().expect("begin session");
        assert!(!state.lifecycle.should_reap_idle(u64::MAX));
        state.lifecycle.mark_stopped().expect("mark stopped");
        drop(state);
        manager.clean_shutdown();
    }

    #[cfg(unix)]
    #[test]
    fn immediate_idle_reap_cannot_interrupt_session_admission() {
        let dir = TempDir::new().expect("tempdir");
        let script =
            write_fake_sidecar_script(&dir, &dir.path().join("marker"), &dir.path().join("log"));
        let manager = Arc::new(SidecarManager::new(
            SidecarHostConfig::new()
                .with_script_path(&script)
                .with_node_executable("/bin/sh")
                .with_policy(SidecarPolicy::new(0, 16)),
        ));
        let barrier = Arc::new(std::sync::Barrier::new(16));
        let workers: Vec<_> = (0..16)
            .map(|index| {
                let manager = Arc::clone(&manager);
                let barrier = Arc::clone(&barrier);
                thread::spawn(move || {
                    let session = format!("session-{index}");
                    barrier.wait();
                    manager.start_session(
                        &session,
                        "thread",
                        "claude",
                        "/tmp",
                        None,
                        None,
                        &[],
                        RecordingSink::new(),
                    )
                })
            })
            .collect();
        for worker in workers {
            worker.join().expect("join worker").expect("start session");
        }
        assert_eq!(manager.active_session_count(), 16);
        for index in 0..16 {
            manager
                .end_session(&format!("session-{index}"))
                .expect("end session");
        }
        manager.clean_shutdown();
    }

    #[cfg(unix)]
    #[test]
    fn failed_start_releases_sidecar_session() {
        let dir = TempDir::new().expect("tempdir");
        let log = dir.path().join("requests.log");
        let script = write_fake_sidecar_script(&dir, &dir.path().join("marker.txt"), &log);
        let source = fs::read_to_string(&script).expect("read script");
        fs::write(
            &script,
            source.replace(
                r#""type":"session_started""#,
                r#""type":"error","code":"start_failed","message":"fixture","fatal":false"#,
            ),
        )
        .expect("write failed-start fixture");
        let manager = SidecarManager::new(
            SidecarHostConfig::new()
                .with_script_path(&script)
                .with_node_executable("/bin/sh"),
        );
        assert!(
            manager
                .start_session(
                    "failed",
                    "thread",
                    "claude",
                    "/tmp",
                    None,
                    None,
                    &[],
                    RecordingSink::new()
                )
                .is_err()
        );
        manager.clean_shutdown();
        let requests = fs::read_to_string(log).expect("read requests");
        assert!(requests.lines().any(|line| {
            let frame: Value = serde_json::from_str(line).expect("request JSON");
            frame["type"] == "end_session" && frame["sessionId"] == "failed"
        }));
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
                &[],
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

        let requests = fs::read_to_string(&log).expect("read requests");
        assert!(requests.lines().any(|line| {
            let frame: Value = serde_json::from_str(line).expect("request JSON");
            frame["type"] == "end_session" && frame["sessionId"] == "sess-1"
        }));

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
            warnings: Mutex<Vec<(String, String)>>,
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
                _: Option<&Value>,
            ) {
            }
            fn on_turn_completed(&self, _: &str, _: &str, _: Option<&str>) {}
            fn on_error(&self, _: Option<&str>, _: &str, _: &str, _: bool) {}
            fn on_session_warning(&self, session_id: &str, message: &str) {
                lock_unpoisoned(&self.warnings).push((session_id.to_owned(), message.to_owned()));
            }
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
            warnings: Mutex::new(Vec::new()),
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
            0,
            SidecarEvent::RequestOpened {
                session_id: "sess-1".to_owned(),
                request_id: "req-1".to_owned(),
                method: "item/tool/requestUserInput".to_owned(),
                params: serde_json::json!({ "q": "y/n" }),
            },
        );
        dispatch_sidecar_event(
            &manager.inner,
            0,
            SidecarEvent::RequestResolved {
                session_id: "sess-1".to_owned(),
                request_id: "req-1".to_owned(),
            },
        );
        dispatch_sidecar_event(
            &manager.inner,
            0,
            SidecarEvent::SessionStatus {
                session_id: "sess-1".to_owned(),
                status: "working".to_owned(),
                attention: Some("needs-input".to_owned()),
                provider_session_id: Some("vendor-123".to_owned()),
            },
        );
        dispatch_sidecar_event(
            &manager.inner,
            0,
            SidecarEvent::TurnCompleted {
                session_id: "sess-1".to_owned(),
                turn_id: "turn-1".to_owned(),
                stop_reason: None,
            },
        );
        let warning = SidecarEvent::parse_line(
            r#"{"type":"session_warning","sessionId":"sess-1","message":"Free space before resuming.","presentation":"notice"}"#,
        ).expect("decode session warning");
        dispatch_sidecar_event(&manager.inner, 0, warning);
        dispatch_sidecar_event(
            &manager.inner,
            0,
            SidecarEvent::SessionWarning {
                session_id: "sess-1".to_owned(),
                message: "hidden".to_owned(),
                presentation: "unknown".to_owned(),
            },
        );
        assert_eq!(
            *lock_unpoisoned(&sink.warnings),
            vec![(
                "sess-1".to_owned(),
                "Free space before resuming.".to_owned()
            )]
        );
        dispatch_sidecar_event(
            &manager.inner,
            0,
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
            0,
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
