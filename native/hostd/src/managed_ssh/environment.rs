//! Native device-local SSH environment utility (`--ssh-environment-v1`).
//!
//! Replaces the Electron utility process (`sshEnvironmentWorkerHost.ts` +
//! `SshConnectionManager.ts`) with a single Rust JSONL service on stdin/stdout:
//! - parses `PORACODE_SSH_ENVIRONMENT_CONFIG` once on startup, emitting
//!   `ready` or `fatal`;
//! - serves `discover-hosts`, `prepare-runtime`, `connect`, `disconnect`,
//!   `cancel`, and `shutdown` with generation fencing, duplicate `requestId`
//!   refusal, per-request cancellation, and waiter-refcounted connect dedupe;
//! - owns loopback `ssh -T -N -L` tunnel children in isolated process trees and
//!   joins all worker threads and tunnels before exiting on `shutdown` / EOF.

use crate::forward_registry::ForwardLifetime;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    fmt::Write as _,
    fs::{self, File},
    io::{self, BufRead, BufReader, BufWriter, Read, Write},
    net::TcpListener,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    thread,
    time::{Duration, Instant, UNIX_EPOCH},
};
use url::Url;
use uuid::Uuid;

use super::{
    Cancellation, MAX_REQUEST, SshWorker, bundle, configure_process_tree, drain_bounded_tail,
    install_termination_handlers, join_bounded, join_timeout,
    release::{self, InstallError, Release, SshRemote},
    remote_cli::probe_helper_is_compatible,
    run as run_ssh_op, spawn_signaled, spawn_signaled_with, ssh_base_args, ssh_runtime_install,
    terminate_process_tree, valid_ssh_target,
};

const SSH_ENVIRONMENT_PROTOCOL_VERSION: u64 = 1;
const SSH_ENVIRONMENT_CONFIG_ENV: &str = "PORACODE_SSH_ENVIRONMENT_CONFIG";
const MAX_CONFIG_BYTES: usize = 2 * 1024 * 1024;
const MAX_SSH_CONFIG_BYTES: u64 = 4 * 1024 * 1024;
const MAX_MANIFEST_BYTES: u64 = 256 * 1024;
const MAX_CODE_FILES: usize = 128;
const MAX_CODE_FILE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_CODE_TOTAL_BYTES: u64 = 16 * 1024 * 1024;
const SSH_RUNTIME_MANIFEST_VERSION: u64 = 6;
const RUNTIME_CAPTURE_PROTOCOL_VERSION: u64 = 1;
const RUNTIME_BUILD_SOURCE_HASH_UNBUILT: &str =
    "PORACODE_RUNTIME_SOURCE_HASH_UNBUILT____________________________";

const SSH_COMMAND_TIMEOUT_MS: u64 = 60_000;
const SSH_INSTALL_TIMEOUT_MS: u64 = 600_000;
const SSH_INSTALL_LOCK_WAIT_MS: u64 = 540_000;
const SSH_BOOTSTRAP_LOCK_WAIT_MS: u64 = 120_000;
const SSH_BOOTSTRAP_LAUNCH_TIMEOUT_MS: u64 = SSH_BOOTSTRAP_LOCK_WAIT_MS + SSH_COMMAND_TIMEOUT_MS;
/// How long an upgrade waits for the replaced server to finish and release its port.
const SSH_UPGRADE_DRAIN_WAIT_MS: u64 = 30_000;

/// The launch script's arguments and time limit. `upgrade` stops the verified
/// running owner before starting `runtime_hash`; `connect` never replaces one,
/// so only an explicit upgrade may ask for it.
fn launch_request(upgrade: bool, remote_id: &str, runtime_hash: &str) -> (Value, u64) {
    let mode = if upgrade { "upgrade" } else { "connect" };
    let mut args = vec![
        mode.to_owned(),
        remote_id.to_owned(),
        runtime_hash.to_owned(),
        SSH_BOOTSTRAP_LOCK_WAIT_MS.to_string(),
    ];
    let mut timeout = SSH_BOOTSTRAP_LAUNCH_TIMEOUT_MS;
    if upgrade {
        args.push(SSH_UPGRADE_DRAIN_WAIT_MS.to_string());
        timeout += SSH_UPGRADE_DRAIN_WAIT_MS;
    }
    (json!(args), timeout)
}
const SSH_EXISTING_TUNNEL_READY_TIMEOUT: Duration = Duration::from_millis(2_000);
const SSH_TUNNEL_READY_TIMEOUT: Duration = Duration::from_millis(20_000);
const SSH_ENDPOINT_ATTEMPT_TIMEOUT: Duration = Duration::from_millis(1_000);
const SSH_ENDPOINT_POLL_INTERVAL: Duration = Duration::from_millis(200);

const ROOT_PACKAGE_JSON: &str = include_str!("../../../../package.json");

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EnvironmentConfig {
    main_bundle_dir: PathBuf,
    agent_plugins_dir: PathBuf,
    wsl_helpers_dir: PathBuf,
    bundled_skills_dir: Option<PathBuf>,
    bundled_plugins_dir: Option<PathBuf>,
    cache_dir: PathBuf,
    ssh_command: Option<String>,
    scp_command: Option<String>,
    ssh_config_file: Option<PathBuf>,
    preassembled_archive_dir: Option<PathBuf>,
    /// Set by published builds only. SSH machines then run the server this
    /// release published for them; other builds send their own runtime.
    release_version: Option<String>,
    scripts: Option<RemoteScriptsConfig>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoteScriptsConfig {
    probe_script: String,
    prepare_script: String,
    release_script: Option<String>,
    install_script: String,
    launch_script: String,
    pair_script: String,
}

#[derive(Clone)]
struct ConnectPayload {
    connection: SshConnectionConfig,
    issue_pairing_credential: bool,
    expected_runtime_hash: Option<String>,
    expected_app_version: Option<String>,
    remote_connection_id: Option<String>,
    /// Replace a running remote server; never read from a client payload.
    upgrade: bool,
}

#[derive(Clone)]
struct SshConnectionConfig {
    id: String,
    target: String,
    port: Option<u16>,
    identity_file: Option<String>,
    authentication: Option<String>,
    host_key_fingerprint: Option<String>,
}

#[derive(Clone)]
struct KnownHostsPolicy {
    user_known_hosts_file: PathBuf,
}

#[derive(Clone, Debug)]
enum EnvError {
    HostKeyMismatch,
    /// A reason written for the user, free of remote output.
    Explained(String),
    Plain {
        name: &'static str,
        message: String,
    },
    BootstrapRefused {
        code: String,
        message: String,
        owner_app_version: Option<String>,
        owner_protocol_version: Option<u64>,
    },
}

impl EnvError {
    fn message(&self) -> String {
        match self {
            Self::HostKeyMismatch => {
                "The SSH host key fingerprint does not match the pinned fingerprint.".to_owned()
            }
            Self::Explained(message)
            | Self::Plain { message, .. }
            | Self::BootstrapRefused { message, .. } => message.clone(),
        }
    }

    fn plain(message: impl Into<String>) -> Self {
        Self::Plain {
            name: "Error",
            message: message.into(),
        }
    }

    fn abort(message: impl Into<String>) -> Self {
        Self::Plain {
            name: "AbortError",
            message: message.into(),
        }
    }

    fn zod(message: impl Into<String>) -> Self {
        Self::Plain {
            name: "ZodError",
            message: message.into(),
        }
    }

    fn bootstrap_refused(
        code: String,
        owner_app_version: Option<String>,
        owner_protocol_version: Option<u64>,
    ) -> Self {
        let message = match code.as_str() {
            "owner-unverified" => {
                "Another Poracode process is running on the remote host, but its identity could not be verified."
                    .to_owned()
            }
            "owner-unresponsive" => {
                "The remote Poracode Helper is running, but its HTTP endpoint is unresponsive."
                    .to_owned()
            }
            "owner-incompatible" => format!(
                "The remote Poracode Helper ({}) uses an incompatible protocol version.",
                owner_app_version.as_deref().unwrap_or("unknown")
            ),
            "owner-conflict" => {
                "Another Poracode owner already holds the remote data root lock.".to_owned()
            }
            "owner-busy" => {
                "Another Poracode client is starting or upgrading the remote host.".to_owned()
            }
            "drain-timeout" => {
                "The previous remote Poracode Helper did not finish draining in time.".to_owned()
            }
            _ => "Unable to start the remote Poracode Helper.".to_owned(),
        };
        Self::BootstrapRefused {
            code,
            message,
            owner_app_version,
            owner_protocol_version,
        }
    }

    fn to_json(&self) -> Value {
        match self {
            Self::HostKeyMismatch | Self::Explained(_) => json!({
                "name": "Error",
                "message": self.message(),
            }),
            Self::Plain { name, message } => json!({
                "name": name,
                "message": message,
            }),
            Self::BootstrapRefused {
                code,
                message,
                owner_app_version,
                owner_protocol_version,
            } => json!({
                "name": "SshBootstrapRefusedError",
                "message": message,
                "code": code,
                "ownerAppVersion": owner_app_version,
                "ownerProtocolVersion": owner_protocol_version,
            }),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum EnvironmentConnectError {
    HostKeyMismatch,
    /// The reason can be shown to the user as it is.
    Explained(String),
    Failed,
}

impl From<EnvError> for EnvironmentConnectError {
    fn from(error: EnvError) -> Self {
        match error {
            EnvError::HostKeyMismatch => Self::HostKeyMismatch,
            EnvError::Explained(message) | EnvError::BootstrapRefused { message, .. } => {
                Self::Explained(message)
            }
            EnvError::Plain { .. } => Self::Failed,
        }
    }
}

struct OperationEntry {
    generation: u64,
    connection_id: Option<String>,
    cancel_flag: Arc<AtomicBool>,
}

type StderrReaderHandle = SshWorker<Result<(Vec<u8>, bool), String>>;

struct TunnelEntry {
    config_key: String,
    endpoint: String,
    local_port: u16,
    remote_port: u16,
    runtime_hash: String,
    lifetime: ForwardLifetime,
    child: Child,
    stderr_reader: Option<StderrReaderHandle>,
}

impl Drop for TunnelEntry {
    fn drop(&mut self) {
        self.lifetime.revoke();
    }
}

struct PendingConnect {
    id: u64,
    config_key: String,
    issue_pairing: bool,
    cancel_flag: Arc<AtomicBool>,
    inner: Mutex<PendingConnectInner>,
    condvar: Condvar,
}

struct PendingConnectInner {
    waiters: usize,
    cancelled: bool,
    settled: Option<Result<ConnectSuccess, EnvError>>,
}

#[derive(Clone)]
struct ConnectSuccess {
    connection_id: String,
    endpoint: String,
    remote_port: u16,
    pairing_credential: Option<String>,
}

impl ConnectSuccess {
    fn to_json(&self, include_pairing: bool) -> Value {
        let mut obj = json!({
            "connectionId": self.connection_id,
            "endpoint": self.endpoint,
            "remotePort": self.remote_port,
        });
        if include_pairing
            && let Some(cred) = &self.pairing_credential
            && let Some(map) = obj.as_object_mut()
        {
            map.insert("pairingCredential".to_owned(), json!(cred));
        }
        obj
    }
}

struct SharedState {
    closing: bool,
    operations: HashMap<String, OperationEntry>,
    connecting: HashMap<String, Arc<PendingConnect>>,
    tunnels: HashMap<String, TunnelEntry>,
    workers: Vec<SshWorker<()>>,
    next_pending_id: AtomicU64,
}

impl SharedState {
    fn new() -> Self {
        Self {
            closing: false,
            operations: HashMap::new(),
            connecting: HashMap::new(),
            tunnels: HashMap::new(),
            workers: Vec::new(),
            next_pending_id: AtomicU64::new(1),
        }
    }
}

struct StdoutWriter {
    writer: Mutex<BufWriter<io::Stdout>>,
}

impl StdoutWriter {
    fn new() -> Self {
        Self {
            writer: Mutex::new(BufWriter::new(io::stdout())),
        }
    }

    fn send(&self, value: &Value) {
        let mut guard = self
            .writer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = serde_json::to_writer(&mut *guard, value);
        let _ = guard.write_all(b"\n");
        let _ = guard.flush();
    }

    fn send_result(&self, generation: u64, request_id: &str, outcome: Result<Value, EnvError>) {
        let frame = match outcome {
            Ok(result) => json!({
                "v": SSH_ENVIRONMENT_PROTOCOL_VERSION,
                "kind": "result",
                "generation": generation,
                "requestId": request_id,
                "ok": true,
                "result": result,
            }),
            Err(error) => json!({
                "v": SSH_ENVIRONMENT_PROTOCOL_VERSION,
                "kind": "result",
                "generation": generation,
                "requestId": request_id,
                "ok": false,
                "error": error.to_json(),
            }),
        };
        self.send(&frame);
    }
}

fn emit_fatal_and_err(stdout: &StdoutWriter, message: impl Into<String>) -> Result<(), String> {
    let message = message.into();
    stdout.send(&json!({
        "v": SSH_ENVIRONMENT_PROTOCOL_VERSION,
        "kind": "fatal",
        "message": message,
    }));
    Err(message)
}

fn non_empty_path(path: &Path) -> bool {
    !path.as_os_str().is_empty()
}

fn validate_config(raw: &str) -> Result<EnvironmentConfig, String> {
    if raw.is_empty() {
        return Err("Missing SSH environment worker configuration.".into());
    }
    if raw.len() > MAX_CONFIG_BYTES {
        return Err("SSH environment worker configuration exceeds its byte limit.".into());
    }
    let config: EnvironmentConfig = serde_json::from_str(raw)
        .map_err(|error| format!("Invalid SSH environment worker configuration: {error}"))?;
    validate_environment_config(&config)?;
    Ok(config)
}

/// In-process managed SSH environment service for desktop IPC (`callService`).
pub struct ManagedSshService {
    config: Mutex<Option<Arc<EnvironmentConfig>>>,
    state: Arc<Mutex<SharedState>>,
    next_op_id: AtomicU64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopEnvironmentAssets {
    agent_plugins_dir: PathBuf,
    preassembled_archive_dir: Option<PathBuf>,
    main_bundle_dir: Option<PathBuf>,
    release_version: Option<String>,
    ssh_config_file: Option<PathBuf>,
    ssh_command: Option<String>,
    scp_command: Option<String>,
    scripts: Option<RemoteScriptsConfig>,
}

struct ManagedSshOpGuard {
    state: Arc<Mutex<SharedState>>,
    op_id: String,
}

impl Drop for ManagedSshOpGuard {
    fn drop(&mut self) {
        let mut guard = lock_state(&self.state);
        guard.operations.remove(&self.op_id);
    }
}

impl Default for ManagedSshService {
    fn default() -> Self {
        Self::new()
    }
}

impl ManagedSshService {
    /// Create a new unconfigured managed SSH service.
    pub fn new() -> Self {
        Self {
            config: Mutex::new(None),
            state: Arc::new(Mutex::new(SharedState::new())),
            next_op_id: AtomicU64::new(1),
        }
    }

    /// Configure runtime asset paths and remote scripts from `initialize` payload fields.
    pub fn configure_from_assets(
        &self,
        base_dir: &Path,
        supervisor_path: &Path,
        wsl_helpers_dir: &Path,
        bundled_skills_dir: Option<&Path>,
        bundled_plugins_dir: Option<&Path>,
        raw_assets: &Value,
    ) -> Result<(), String> {
        let assets = DesktopEnvironmentAssets::deserialize(raw_assets)
            .map_err(|error| format!("Invalid desktop environmentAssets: {error}"))?;
        let main_bundle_dir = match assets.main_bundle_dir {
            Some(dir) => dir,
            None => supervisor_path
                .parent()
                .filter(|parent| non_empty_path(parent))
                .map(Path::to_path_buf)
                .ok_or_else(|| "Unable to derive mainBundleDir from supervisorPath.".to_owned())?,
        };
        let config = EnvironmentConfig {
            main_bundle_dir,
            agent_plugins_dir: assets.agent_plugins_dir,
            wsl_helpers_dir: wsl_helpers_dir.to_path_buf(),
            bundled_skills_dir: bundled_skills_dir.map(Path::to_path_buf),
            bundled_plugins_dir: bundled_plugins_dir.map(Path::to_path_buf),
            cache_dir: base_dir.join("ssh-runtime-bundles"),
            ssh_command: assets.ssh_command,
            scp_command: assets.scp_command,
            ssh_config_file: assets.ssh_config_file,
            preassembled_archive_dir: assets.preassembled_archive_dir,
            release_version: assets.release_version,
            scripts: assets.scripts,
        };
        validate_environment_config(&config)?;
        let mut guard = self
            .config
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(Arc::new(config));
        Ok(())
    }

    /// Discover host aliases from the configured SSH config file (or `~/.ssh/config`).
    pub fn discover_hosts(&self) -> Result<Value, String> {
        {
            let guard = lock_state(&self.state);
            if guard.closing {
                return Err("The SSH utility is shutting down.".to_owned());
            }
        }
        let config = {
            let guard = self
                .config
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.clone()
        }
        .ok_or_else(|| "SSH environment assets are not configured.".to_owned())?;
        discover_hosts_from_path(config.ssh_config_file.as_deref())
            .map(Value::Array)
            .map_err(|err| err.message())
    }

    /// Connect or reuse a managed SSH tunnel + remote host bootstrap.
    pub fn connect(&self, payload: Value) -> Result<Value, String> {
        let config = {
            let guard = self
                .config
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.clone()
        }
        .ok_or_else(|| "SSH environment assets are not configured.".to_owned())?;

        let (cancel_flag, _op_guard) = self.register_operation(extract_connect_id(&payload))?;
        connect_operation(&config, &self.state, payload, &cancel_flag, None)
            .map_err(|err| err.message())
    }

    /// Prepare the host-selected runtime for a server-owned environment.
    pub fn prepare_environment_runtime(&self) -> Result<Value, String> {
        let config = self
            .config
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
            .ok_or_else(|| "SSH environment assets are not configured.".to_owned())?;
        let (cancel_flag, _op_guard) = self.register_operation(None)?;
        let runtime = prepare_runtime(&config, &cancel_flag).map_err(|err| err.message())?;
        Ok(json!({"hash": runtime.hash(), "appVersion": runtime.version()}))
    }

    /// Whether host assets have been configured for managed SSH.
    pub fn is_configured(&self) -> bool {
        self.config
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_some()
    }

    pub fn environment_config_file(&self) -> Option<PathBuf> {
        self.config
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .as_ref()
            .and_then(|config| config.ssh_config_file.clone())
    }

    /// Connect a server-owned environment using its pinned runtime and host key.
    pub(crate) fn connect_environment(
        &self,
        record: &Value,
        issue_pairing: bool,
        upgrade: bool,
        cancelled: &AtomicBool,
    ) -> Result<Value, EnvironmentConnectError> {
        let (payload, runtime_hash) = environment_connect_payload(record, issue_pairing)
            .map_err(|_| EnvironmentConnectError::Failed)?;
        let remote_id = environment_remote_connection_id(record)
            .map_err(|_| EnvironmentConnectError::Failed)?;
        let config = self
            .config
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
            .ok_or(EnvironmentConnectError::Failed)?;
        let (cancel_flag, _op_guard) = self
            .register_operation(extract_connect_id(&payload))
            .map_err(|_| EnvironmentConnectError::Failed)?;
        if cancelled.load(Ordering::Acquire) {
            return Err(EnvironmentConnectError::Failed);
        }
        connect_operation(
            &config,
            &self.state,
            payload,
            &cancel_flag,
            Some(PinnedRuntime {
                hash: runtime_hash,
                app_version: record
                    .pointer("/runtime/appVersion")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                remote_id,
                upgrade,
            }),
        )
        .map_err(Into::into)
    }

    pub(crate) fn environment_lifetime(
        &self,
        record: &Value,
        endpoint: &str,
    ) -> Option<ForwardLifetime> {
        let (payload, hash) = environment_connect_payload(record, false).ok()?;
        let remote_id = environment_remote_connection_id(record).ok()?;
        let payload = parse_connect_payload(&payload).ok()?;
        let config = self
            .config
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()?;
        let known_hosts = KnownHostsPolicy {
            user_known_hosts_file: config
                .cache_dir
                .join("known-hosts")
                .join(format!("{}.known_hosts", payload.connection.id)),
        };
        let config_key = ssh_tunnel_config_key(&payload.connection, Some(&known_hosts));
        let config_key = json!([config_key, hash, remote_id]).to_string();
        let mut state = lock_state(&self.state);
        let entry = state.tunnels.get_mut(&payload.connection.id)?;
        if entry.endpoint != endpoint
            || entry.runtime_hash != hash
            || entry.config_key != config_key
        {
            return None;
        }
        if !matches!(entry.child.try_wait(), Ok(None)) || entry.lifetime.is_revoked() {
            entry.lifetime.revoke();
            return None;
        }
        Some(entry.lifetime.clone())
    }

    /// Disconnect only the tunnel owned by this environment.
    pub fn disconnect_environment(&self, record: &Value) -> Result<(), String> {
        self.disconnect(&environment_connection_id(record)?)
    }

    /// Disconnect a managed SSH tunnel or cancel its pending connect.
    pub fn disconnect(&self, connection_id: &str) -> Result<(), String> {
        {
            let guard = lock_state(&self.state);
            if guard.closing {
                return Ok(());
            }
        }
        disconnect_operation(&self.state, connection_id)
            .map(|_| ())
            .map_err(|err| err.message())
    }

    /// Signal active SSH operations and pending connects to cancel before worker join.
    pub fn begin_shutdown(&self) {
        trigger_shutdown(&self.state);
    }

    /// Join SSH workers and terminate any live tunnel subprocesses.
    pub fn clean_shutdown(&self) {
        join_and_cleanup_on_shutdown(&self.state);
    }

    fn register_operation(
        &self,
        connection_id: Option<String>,
    ) -> Result<(Arc<AtomicBool>, ManagedSshOpGuard), String> {
        let op_id = format!("rpc-{}", self.next_op_id.fetch_add(1, Ordering::Relaxed));
        let cancel_flag = Arc::new(AtomicBool::new(false));
        let mut guard = lock_state(&self.state);
        if guard.closing {
            return Err("The SSH utility is shutting down.".to_owned());
        }
        guard.operations.insert(
            op_id.clone(),
            OperationEntry {
                generation: 0,
                connection_id,
                cancel_flag: Arc::clone(&cancel_flag),
            },
        );
        Ok((
            cancel_flag,
            ManagedSshOpGuard {
                state: Arc::clone(&self.state),
                op_id,
            },
        ))
    }
}

impl Drop for ManagedSshService {
    fn drop(&mut self) {
        join_and_cleanup_on_shutdown(&self.state);
    }
}

fn environment_connection_id(record: &Value) -> Result<String, String> {
    let id = record
        .get("environmentId")
        .and_then(Value::as_str)
        .and_then(|id| Uuid::parse_str(id).ok())
        .ok_or_else(|| "The environment identifier is invalid.".to_owned())?;
    let mut digest = Sha256::new();
    digest.update(b"poracode:ssh-environment:v1:");
    digest.update(id.as_bytes());
    let hash = digest.finalize();
    let mut bytes = [0; 16];
    bytes.copy_from_slice(&hash[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Ok(Uuid::from_bytes(bytes).to_string())
}

fn environment_remote_connection_id(record: &Value) -> Result<String, String> {
    let ids = record
        .get("legacyConnectionIds")
        .and_then(Value::as_array)
        .filter(|ids| ids.len() <= 1)
        .ok_or_else(|| "The environment legacy identifiers are invalid.".to_owned())?;
    ids.first()
        .or_else(|| record.get("environmentId"))
        .and_then(Value::as_str)
        .filter(|id| Uuid::parse_str(id).is_ok())
        .map(str::to_owned)
        .ok_or_else(|| "The environment connection identifier is invalid.".to_owned())
}

fn environment_connect_payload(
    record: &Value,
    issue_pairing: bool,
) -> Result<(Value, String), String> {
    if record.get("desired").and_then(Value::as_str) != Some("enabled") {
        return Err("The environment is disabled.".to_owned());
    }
    let credential_ref = record
        .get("credentialRef")
        .map(|value| {
            value
                .as_str()
                .ok_or_else(|| "The environment credential reference is invalid.".to_owned())
        })
        .transpose()?;
    let identity_file = super::custody::identity_path(credential_ref)?;
    let hash = record
        .pointer("/runtime/hash")
        .and_then(Value::as_str)
        .filter(|hash| valid_runtime_hash(hash))
        .ok_or_else(|| "The environment runtime hash is invalid.".to_owned())?;
    if record.pointer("/trust/state").and_then(Value::as_str) != Some("pinned") {
        return Err("The environment SSH host key is not pinned.".to_owned());
    }
    let fingerprint = record
        .pointer("/trust/hostKeyFingerprint")
        .and_then(Value::as_str)
        .filter(|fp| valid_host_key_fingerprint(fp))
        .ok_or_else(|| "The environment SSH host key is not pinned.".to_owned())?;
    let connection_id = environment_connection_id(record)?;
    environment_remote_connection_id(record)?;
    let payload = json!({
        "connection": {
            "id": connection_id,
            "label": record.get("label"),
            "target": record.get("target"),
            "port": record.get("port"),
            "identityFile": identity_file,
            "hostKeyFingerprint": fingerprint,
        },
        "issuePairingCredential": issue_pairing,
    });
    parse_connect_payload(&payload).map_err(|err| err.message())?;
    Ok((payload, hash.to_owned()))
}

fn valid_runtime_hash(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn require_runtime_hash(expected: Option<&str>, actual: &str) -> Result<(), EnvError> {
    if expected.is_some_and(|expected| expected != actual) {
        return Err(EnvError::Explained(
            "This environment was set up with another Poracode version. Upgrade the environment, then connect again."
                .to_owned(),
        ));
    }
    Ok(())
}

fn extract_connect_id(raw: &Value) -> Option<String> {
    raw.get("connection")
        .and_then(|c| c.get("id"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn validate_environment_config(config: &EnvironmentConfig) -> Result<(), String> {
    if !non_empty_path(&config.main_bundle_dir)
        || !non_empty_path(&config.agent_plugins_dir)
        || !non_empty_path(&config.wsl_helpers_dir)
        || !non_empty_path(&config.cache_dir)
        || config
            .bundled_skills_dir
            .as_deref()
            .is_some_and(|p| !non_empty_path(p))
        || config
            .bundled_plugins_dir
            .as_deref()
            .is_some_and(|p| !non_empty_path(p))
        || config.ssh_command.as_deref().is_some_and(str::is_empty)
        || config.scp_command.as_deref().is_some_and(str::is_empty)
        || config
            .ssh_config_file
            .as_deref()
            .is_some_and(|p| !non_empty_path(p))
        || config
            .preassembled_archive_dir
            .as_deref()
            .is_some_and(|p| !non_empty_path(p))
    {
        return Err("Invalid SSH environment worker configuration: empty path or command.".into());
    }
    Ok(())
}

/// Serve the v1 JSONL SSH environment worker protocol on stdin/stdout.
pub fn serve_environment() -> Result<(), String> {
    install_termination_handlers();
    let stdout = Arc::new(StdoutWriter::new());
    let raw_config = match std::env::var(SSH_ENVIRONMENT_CONFIG_ENV) {
        Ok(value) => value,
        Err(_) => {
            return emit_fatal_and_err(&stdout, "Missing SSH environment worker configuration.");
        }
    };
    let config = match validate_config(&raw_config) {
        Ok(parsed) => Arc::new(parsed),
        Err(message) => return emit_fatal_and_err(&stdout, message),
    };

    stdout.send(&json!({
        "v": SSH_ENVIRONMENT_PROTOCOL_VERSION,
        "kind": "ready",
    }));

    let state = Arc::new(Mutex::new(SharedState::new()));
    let stdin = io::stdin();
    let mut reader = BufReader::new(stdin.lock());
    loop {
        let mut line = Vec::new();
        let read = reader
            .by_ref()
            .take((MAX_REQUEST + 1) as u64)
            .read_until(b'\n', &mut line)
            .map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        if line.len() > MAX_REQUEST {
            if !line.ends_with(b"\n") {
                drain_until_newline(&mut reader)?;
            }
            continue;
        }
        if line.iter().all(|byte| byte.is_ascii_whitespace()) {
            continue;
        }
        let Ok(envelope) = serde_json::from_slice::<Value>(&line) else {
            continue;
        };
        let Some(parsed) = parse_parent_envelope(&envelope) else {
            continue;
        };
        match parsed.request {
            ParentRequest::Shutdown => {
                trigger_shutdown(&state);
                break;
            }
            ParentRequest::Cancel { target_request_id } => {
                cancel_operation(&state, parsed.generation, &target_request_id);
            }
            ParentRequest::DiscoverHosts => {
                admit_operation(
                    &state,
                    &stdout,
                    parsed.generation,
                    parsed.request_id,
                    None,
                    {
                        let config = Arc::clone(&config);
                        move |_cancel| {
                            discover_hosts_from_path(config.ssh_config_file.as_deref())
                                .map(Value::Array)
                        }
                    },
                );
            }
            ParentRequest::PrepareRuntime => {
                admit_operation(
                    &state,
                    &stdout,
                    parsed.generation,
                    parsed.request_id,
                    None,
                    {
                        let config = Arc::clone(&config);
                        move |cancel| {
                            prepare_runtime(&config, &cancel).map(|runtime| {
                                json!({
                                    "hash": runtime.hash(),
                                    "version": runtime.version(),
                                    "source": runtime.source(),
                                })
                            })
                        }
                    },
                );
            }
            ParentRequest::Connect { payload } => {
                let state_ref = Arc::clone(&state);
                let config_ref = Arc::clone(&config);
                let conn_id = extract_connect_id(&payload);
                admit_operation(
                    &state,
                    &stdout,
                    parsed.generation,
                    parsed.request_id,
                    conn_id,
                    move |cancel| {
                        connect_operation(&config_ref, &state_ref, payload, &cancel, None)
                    },
                );
            }
            ParentRequest::Disconnect { connection_id } => {
                let state_ref = Arc::clone(&state);
                admit_operation(
                    &state,
                    &stdout,
                    parsed.generation,
                    parsed.request_id,
                    None,
                    move |_cancel| disconnect_operation(&state_ref, &connection_id),
                );
            }
        }
    }

    join_and_cleanup_on_shutdown(&state);
    Ok(())
}

fn drain_until_newline(reader: &mut BufReader<io::StdinLock<'_>>) -> Result<(), String> {
    let mut discard = [0u8; 4096];
    loop {
        let buf = reader.fill_buf().map_err(|error| error.to_string())?;
        if buf.is_empty() {
            return Ok(());
        }
        if let Some(pos) = buf.iter().position(|byte| *byte == b'\n') {
            let consume = pos + 1;
            reader.consume(consume);
            return Ok(());
        }
        let len = buf.len().min(discard.len());
        discard[..len].copy_from_slice(&buf[..len]);
        reader.consume(len);
    }
}

enum ParentRequest {
    DiscoverHosts,
    PrepareRuntime,
    Shutdown,
    Connect { payload: Value },
    Disconnect { connection_id: String },
    Cancel { target_request_id: String },
}

struct ParsedEnvelope {
    generation: u64,
    request_id: String,
    request: ParentRequest,
}

fn parse_parent_envelope(value: &Value) -> Option<ParsedEnvelope> {
    let obj = value.as_object()?;
    if obj.get("v").and_then(Value::as_u64) != Some(SSH_ENVIRONMENT_PROTOCOL_VERSION) {
        return None;
    }
    let generation = obj.get("generation").and_then(Value::as_u64)?;
    let request_id = obj
        .get("requestId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?
        .to_owned();
    let req = obj.get("request")?.as_object()?;
    let kind = req.get("kind").and_then(Value::as_str)?;
    let request = match kind {
        "discover-hosts" => ParentRequest::DiscoverHosts,
        "prepare-runtime" => ParentRequest::PrepareRuntime,
        "shutdown" => ParentRequest::Shutdown,
        "connect" => {
            let payload = req.get("payload")?.clone();
            if !payload.is_object() {
                return None;
            }
            ParentRequest::Connect { payload }
        }
        "disconnect" => {
            let connection_id = req
                .get("connectionId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())?
                .to_owned();
            ParentRequest::Disconnect { connection_id }
        }
        "cancel" => {
            let target_request_id = req
                .get("requestId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())?
                .to_owned();
            ParentRequest::Cancel { target_request_id }
        }
        _ => return None,
    };
    Some(ParsedEnvelope {
        generation,
        request_id,
        request,
    })
}

fn lock_state(state: &Mutex<SharedState>) -> std::sync::MutexGuard<'_, SharedState> {
    state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn admit_operation<F>(
    state: &Arc<Mutex<SharedState>>,
    stdout: &Arc<StdoutWriter>,
    generation: u64,
    request_id: String,
    connection_id: Option<String>,
    work: F,
) where
    F: FnOnce(Arc<AtomicBool>) -> Result<Value, EnvError> + Send + 'static,
{
    let cancel_flag = Arc::new(AtomicBool::new(false));
    {
        let mut guard = lock_state(state);
        guard.workers.retain(|handle| !handle.is_finished());
        if guard.closing {
            drop(guard);
            stdout.send_result(
                generation,
                &request_id,
                Err(EnvError::abort("The SSH utility is shutting down.")),
            );
            return;
        }
        if guard.operations.contains_key(&request_id) {
            drop(guard);
            stdout.send_result(
                generation,
                &request_id,
                Err(EnvError::plain("Duplicate SSH utility request id.")),
            );
            return;
        }
        guard.operations.insert(
            request_id.clone(),
            OperationEntry {
                generation,
                connection_id,
                cancel_flag: Arc::clone(&cancel_flag),
            },
        );
    }

    let state_ref = Arc::clone(state);
    let stdout_ref = Arc::clone(stdout);
    let req_id_for_thread = request_id.clone();
    let spawn_result = spawn_signaled_with(
        thread::Builder::new().name("ssh-env-op".to_owned()),
        move || {
            let outcome = work(cancel_flag);
            {
                let mut guard = lock_state(&state_ref);
                guard.operations.remove(&req_id_for_thread);
            }
            stdout_ref.send_result(generation, &req_id_for_thread, outcome);
        },
    );

    match spawn_result {
        Ok(handle) => {
            let mut guard = lock_state(state);
            guard.workers.push(handle);
        }
        Err(error) => {
            let mut guard = lock_state(state);
            guard.operations.remove(&request_id);
            drop(guard);
            stdout.send_result(
                generation,
                &request_id,
                Err(EnvError::plain(format!(
                    "Unable to spawn SSH operation worker: {error}"
                ))),
            );
        }
    }
}

fn cancel_operation(state: &Arc<Mutex<SharedState>>, generation: u64, target_request_id: &str) {
    let guard = lock_state(state);
    if let Some(entry) = guard.operations.get(target_request_id)
        && entry.generation == generation
    {
        entry.cancel_flag.store(true, Ordering::Relaxed);
        if let Some(pending) = entry
            .connection_id
            .as_ref()
            .and_then(|id| guard.connecting.get(id))
        {
            // Synchronize with the waiter between its flag check and sleep.
            let _inner = pending.inner.lock().unwrap_or_else(|e| e.into_inner());
            pending.condvar.notify_all();
        }
    }
}

fn trigger_shutdown(state: &Arc<Mutex<SharedState>>) {
    let pending_list = {
        let mut guard = lock_state(state);
        guard.closing = true;
        for entry in guard.operations.values() {
            entry.cancel_flag.store(true, Ordering::Relaxed);
        }
        let pending_list: Vec<Arc<PendingConnect>> = guard.connecting.values().cloned().collect();
        for pending in &pending_list {
            pending.cancel_flag.store(true, Ordering::Relaxed);
        }
        pending_list
    };
    for pending in pending_list {
        let mut inner = pending
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        inner.cancelled = true;
        drop(inner);
        pending.condvar.notify_all();
    }
}

fn join_and_cleanup_on_shutdown(state: &Arc<Mutex<SharedState>>) {
    trigger_shutdown(state);
    loop {
        let handles = {
            let mut guard = lock_state(state);
            std::mem::take(&mut guard.workers)
        };
        if handles.is_empty() {
            break;
        }
        for handle in handles {
            let _ = join_bounded(handle);
        }
    }
    let tunnels = {
        let mut guard = lock_state(state);
        std::mem::take(&mut guard.tunnels)
    };
    for (_id, entry) in tunnels {
        stop_tunnel_entry(entry);
    }
}

fn stop_tunnel_entry(mut entry: TunnelEntry) {
    entry.lifetime.revoke();
    if let Ok(None) = entry.child.try_wait() {
        terminate_process_tree(&mut entry.child);
    } else {
        let _ = entry.child.wait();
    }
    if let Some(reader) = entry.stderr_reader.take() {
        let _ = join_bounded(reader);
    }
}

fn strip_ssh_config_comment(line: &str) -> &str {
    let bytes = line.as_bytes();
    for (idx, ch) in line.char_indices() {
        if ch.is_whitespace() && bytes.get(idx + ch.len_utf8()) == Some(&b'#') {
            return &line[..idx];
        }
    }
    line
}

pub(super) fn parse_ssh_config_hosts(contents: &str) -> Vec<Value> {
    let mut aliases = BTreeSet::new();
    for raw_line in contents.lines() {
        let stripped = strip_ssh_config_comment(raw_line).trim();
        let Some((keyword, rest)) = stripped.split_once(char::is_whitespace) else {
            continue;
        };
        if !keyword.eq_ignore_ascii_case("host") {
            continue;
        }
        for alias in rest.split_whitespace() {
            if alias.is_empty() || alias.contains(['*', '?', '!']) || alias.starts_with('-') {
                continue;
            }
            aliases.insert(alias.to_owned());
        }
    }
    aliases
        .into_iter()
        .map(|alias| json!({ "alias": alias }))
        .collect()
}

fn discover_hosts_from_path(ssh_config_file: Option<&Path>) -> Result<Vec<Value>, EnvError> {
    let owned_default;
    let config_path = if let Some(path) = ssh_config_file {
        path
    } else {
        let home = if cfg!(windows) {
            std::env::var_os("USERPROFILE")
        } else {
            std::env::var_os("HOME")
        };
        let Some(home) = home else {
            return Ok(Vec::new());
        };
        owned_default = PathBuf::from(home).join(".ssh").join("config");
        owned_default.as_path()
    };

    let metadata = match fs::metadata(config_path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(EnvError::plain(error.to_string())),
    };
    if metadata.len() > MAX_SSH_CONFIG_BYTES {
        return Err(EnvError::plain("SSH config file exceeds its size limit."));
    }
    let file = File::open(config_path).map_err(|error| EnvError::plain(error.to_string()))?;
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_SSH_CONFIG_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| EnvError::plain(error.to_string()))?;
    if bytes.len() as u64 > MAX_SSH_CONFIG_BYTES {
        return Err(EnvError::plain("SSH config file exceeds its size limit."));
    }
    let contents =
        String::from_utf8(bytes).map_err(|_| EnvError::plain("SSH config is not UTF-8."))?;
    Ok(parse_ssh_config_hosts(&contents))
}

struct PreparedBundle {
    archive_path: String,
    archive_sha256: String,
    hash: String,
    version: String,
    source: &'static str,
}

/// What an SSH machine runs.
enum SshRuntime {
    /// The server this app's release published for that machine.
    Release(Release),
    /// This build's own runtime, sent over SSH.
    Bundle(PreparedBundle),
}

impl SshRuntime {
    fn hash(&self) -> String {
        match self {
            Self::Release(release) => release.runtime_hash(),
            Self::Bundle(bundle) => bundle.hash.clone(),
        }
    }

    fn version(&self) -> &str {
        match self {
            Self::Release(release) => release.version(),
            Self::Bundle(bundle) => &bundle.version,
        }
    }

    fn source(&self) -> &'static str {
        match self {
            Self::Release(_) => "release",
            Self::Bundle(bundle) => bundle.source,
        }
    }
}

/// What a stored environment runs on its machine.
struct PinnedRuntime {
    hash: String,
    app_version: Option<String>,
    remote_id: String,
    upgrade: bool,
}

/// The release an environment was set up with. It stays published, so updating
/// this app does not cut off machines that have not been upgraded yet.
fn pinned_release(payload: &ConnectPayload) -> Option<Release> {
    let hash = payload.expected_runtime_hash.as_deref()?;
    Release::new(payload.expected_app_version.as_deref()?)
        .ok()
        .filter(|release| release.runtime_hash() == hash)
}

fn prepare_runtime(
    config: &EnvironmentConfig,
    cancel_flag: &Arc<AtomicBool>,
) -> Result<SshRuntime, EnvError> {
    match &config.release_version {
        Some(version) => Release::new(version)
            .map(SshRuntime::Release)
            .map_err(EnvError::plain),
        None => prepare_runtime_bundle(config, cancel_flag).map(SshRuntime::Bundle),
    }
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RuntimeCodeFile {
    path: String,
    format: String,
    bytes: u64,
    sha256: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RuntimeResourceIdentity {
    kind: String,
    sha256: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SshRuntimeBuildManifest {
    version: u64,
    entry: String,
    source_hash: String,
    capture_protocol_version: u64,
    settings_service_version: u64,
    files: Vec<RuntimeCodeFile>,
    dependencies: Vec<String>,
    resources: Vec<RuntimeResourceIdentity>,
}

struct RuntimeBuildManifests {
    source_hash: String,
    files: Vec<RuntimeCodeFile>,
    dependencies: Vec<String>,
    manifest_files: Vec<String>,
    resources: Vec<RuntimeResourceIdentity>,
    digest: String,
}

fn hex_bytes(bytes: &[u8]) -> String {
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(output, "{byte:02x}");
    }
    output
}

fn is_hex_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn valid_code_file_path(path: &str) -> bool {
    if path.is_empty()
        || path.len() > 1024
        || path.starts_with('/')
        || path.contains(['\\', '%', '?', '#', ':', '*', '<', '>', '"', '|'])
        || path.bytes().any(|b| b <= 0x20)
    {
        return false;
    }
    if path.as_bytes().get(1) == Some(&b':') && path.as_bytes()[0].is_ascii_alphabetic() {
        return false;
    }
    if !path.split('/').all(|part| {
        !part.is_empty()
            && part != "."
            && part != ".."
            && !part.eq_ignore_ascii_case("node_modules")
    }) {
        return false;
    }
    path.ends_with(".cjs") || path.ends_with(".mjs") || path.ends_with(".js")
}

fn read_package_metadata() -> Result<(String, Value, serde_json::Map<String, Value>), String> {
    let pkg: Value = serde_json::from_str(ROOT_PACKAGE_JSON)
        .map_err(|error| format!("Invalid root package.json: {error}"))?;
    let version = pkg
        .get("version")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or("Missing version in package.json.")?
        .to_owned();
    let engines = pkg.get("engines").cloned().unwrap_or(Value::Null);
    let dependencies = pkg
        .get("dependencies")
        .and_then(Value::as_object)
        .cloned()
        .ok_or("Missing dependencies in package.json.")?;
    Ok((version, engines, dependencies))
}

fn runtime_package_json(dependency_names: &[String]) -> Result<(String, String), String> {
    let (version, engines, avail) = read_package_metadata()?;
    let mut deps = serde_json::Map::new();
    for name in dependency_names {
        let ver = avail
            .get(name)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("Missing remote runtime dependency {name}."))?;
        deps.insert(name.clone(), Value::String(ver.to_owned()));
    }
    let mut out = serde_json::Map::new();
    out.insert("name".into(), json!("poracode-ssh-runtime"));
    out.insert("version".into(), json!(version));
    out.insert("private".into(), json!(true));
    if !engines.is_null() {
        out.insert("engines".into(), engines);
    }
    out.insert("dependencies".into(), Value::Object(deps));
    let rendered = serde_json::to_string_pretty(&Value::Object(out)).map_err(|e| e.to_string())?;
    Ok((format!("{rendered}\n"), version))
}

fn read_preassembled_source_hash(main_bundle_dir: &Path) -> String {
    let path = main_bundle_dir.join("server.ssh-runtime-manifest.json");
    let Ok(bytes) = bundle::read_bounded(&path, MAX_MANIFEST_BYTES) else {
        return RUNTIME_BUILD_SOURCE_HASH_UNBUILT.to_owned();
    };
    let Ok(manifest) = serde_json::from_slice::<SshRuntimeBuildManifest>(&bytes) else {
        return RUNTIME_BUILD_SOURCE_HASH_UNBUILT.to_owned();
    };
    if manifest.version == SSH_RUNTIME_MANIFEST_VERSION
        && manifest.entry == "server"
        && is_hex_digest(&manifest.source_hash)
    {
        manifest.source_hash
    } else {
        RUNTIME_BUILD_SOURCE_HASH_UNBUILT.to_owned()
    }
}

fn read_runtime_build_manifests(main_bundle_dir: &Path) -> Result<RuntimeBuildManifests, String> {
    const ENTRIES: &[(&str, &str)] = &[
        ("server", "server.cjs"),
        ("sidecarEntry", "sidecarEntry.cjs"),
        ("cursorSdkWorker", "cursorSdkWorker.mjs"),
    ];

    let mut files: HashMap<String, RuntimeCodeFile> = HashMap::new();
    let mut dependencies = BTreeSet::new();
    let mut resources: HashMap<String, RuntimeResourceIdentity> = HashMap::new();
    let mut manifest_files = Vec::new();
    let mut digest = Sha256::new();
    let mut expected_source_hash: Option<String> = None;

    for (entry, entry_file) in ENTRIES {
        let name = format!("{entry}.ssh-runtime-manifest.json");
        let path = main_bundle_dir.join(&name);
        let bytes = bundle::read_bounded(&path, MAX_MANIFEST_BYTES)
            .map_err(|e| format!("Invalid SSH runtime manifest {}: {e}", path.display()))?;
        let manifest: SshRuntimeBuildManifest = serde_json::from_slice(&bytes)
            .map_err(|e| format!("Invalid SSH runtime manifest {}: {e}", path.display()))?;
        if manifest.version != SSH_RUNTIME_MANIFEST_VERSION
            || manifest.entry != *entry
            || manifest.capture_protocol_version != RUNTIME_CAPTURE_PROTOCOL_VERSION
            || manifest.settings_service_version != 0
            || !is_hex_digest(&manifest.source_hash)
            || manifest.files.is_empty()
            || manifest.files.len() > MAX_CODE_FILES
            || manifest.dependencies.len() > 256
            || manifest.resources.len() > 4
        {
            return Err("Runtime build declaration differs.".into());
        }
        match &expected_source_hash {
            Some(existing) if existing != &manifest.source_hash => {
                return Err("Runtime build declaration differs.".into());
            }
            None => expected_source_hash = Some(manifest.source_hash.clone()),
            _ => {}
        }

        let mut seen_lower = HashSet::new();
        let mut total_bytes = 0u64;
        let mut has_entry = false;
        for file in &manifest.files {
            if !valid_code_file_path(&file.path)
                || !is_hex_digest(&file.sha256)
                || file.bytes > MAX_CODE_FILE_BYTES
                || !matches!(file.format.as_str(), "commonjs" | "module")
                || (file.path.ends_with(".cjs") && file.format != "commonjs")
                || (file.path.ends_with(".mjs") && file.format != "module")
                || !seen_lower.insert(file.path.to_lowercase())
            {
                return Err("Invalid runtime code file declaration.".into());
            }
            total_bytes = total_bytes.saturating_add(file.bytes);
            if file.path == *entry_file {
                has_entry = true;
            }
        }
        if !has_entry || total_bytes > MAX_CODE_TOTAL_BYTES {
            return Err("Runtime build declaration is incomplete or exceeds limits.".into());
        }

        for file in manifest.files {
            if let Some(previous) = files.get(&file.path)
                && previous != &file
            {
                return Err("Runtime manifests disagree about a shared chunk.".into());
            }
            files.insert(file.path.clone(), file);
        }

        let mut seen_res = HashSet::new();
        for resource in manifest.resources {
            if !matches!(
                resource.kind.as_str(),
                "agent-plugins" | "bundled-plugins" | "pty-job-owner" | "execd"
            ) || !is_hex_digest(&resource.sha256)
                || !seen_res.insert(resource.kind.clone())
            {
                return Err("Invalid runtime resource declaration.".into());
            }
            if let Some(previous) = resources.get(&resource.kind)
                && previous.sha256 != resource.sha256
            {
                return Err("Runtime manifests disagree about a resource.".into());
            }
            resources.insert(resource.kind.clone(), resource);
        }

        for dep in manifest.dependencies {
            if dep.is_empty() {
                return Err("Invalid runtime dependency declaration.".into());
            }
            dependencies.insert(dep);
        }

        digest.update(name.as_bytes());
        digest.update(b"\0");
        digest.update(&bytes);
        digest.update(b"\0");
        manifest_files.push(name);
    }

    let mut sorted_files: Vec<RuntimeCodeFile> = files.into_values().collect();
    sorted_files.sort_by(|a, b| a.path.cmp(&b.path));
    let mut sorted_resources: Vec<RuntimeResourceIdentity> = resources.into_values().collect();
    sorted_resources.sort_by(|a, b| a.kind.cmp(&b.kind));

    Ok(RuntimeBuildManifests {
        source_hash: expected_source_hash.unwrap_or_default(),
        files: sorted_files,
        dependencies: dependencies.into_iter().collect(),
        manifest_files,
        resources: sorted_resources,
        digest: hex_bytes(digest.finalize().as_ref()),
    })
}

fn stat_directory_signature(
    root: &Path,
    dir: &Path,
    depth: usize,
    hasher: &mut Sha256,
    cancel: &Cancellation<'_>,
) -> Result<(), String> {
    cancel.check()?;
    if depth > 64 {
        return Err("Runtime resource directory exceeds its inventory boundary.".into());
    }
    let mut entries = fs::read_dir(dir)
        .map_err(|e| e.to_string())?
        .map(|entry| entry.map_err(|e| e.to_string()))
        .collect::<Result<Vec<_>, _>>()?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        cancel.check()?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() {
            return Err("Runtime resource inventory cannot follow symbolic links.".into());
        }
        if meta.is_dir() {
            stat_directory_signature(root, &path, depth + 1, hasher, cancel)?;
        } else if meta.is_file() {
            let rel = path
                .strip_prefix(root)
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .replace(std::path::MAIN_SEPARATOR, "/");
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            hasher.update(format!("{rel}\0{}\0{mtime}\0", meta.len()).as_bytes());
        } else {
            return Err("Runtime source is not a regular file.".into());
        }
    }
    Ok(())
}

fn runtime_stat_signature(
    roots: &[PathBuf],
    extra: &str,
    cancel: &Cancellation<'_>,
) -> Result<String, String> {
    let mut hasher = Sha256::new();
    for root in roots {
        cancel.check()?;
        hasher.update(root.to_string_lossy().as_bytes());
        hasher.update(b"\0");
        let meta = match fs::symlink_metadata(root) {
            Ok(meta) => meta,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.to_string()),
        };
        if meta.file_type().is_symlink() {
            return Err("Runtime source cannot be a symbolic link.".into());
        }
        if meta.is_dir() {
            stat_directory_signature(root, root, 0, &mut hasher, cancel)?;
        } else if meta.is_file() {
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            hasher.update(format!("{}\0{mtime}\0", meta.len()).as_bytes());
        } else {
            return Err("Runtime source is not a regular file.".into());
        }
    }
    hasher.update(extra.as_bytes());
    Ok(hex_bytes(hasher.finalize().as_ref()))
}

fn staged_linux_hostds(
    wsl_helpers_dir: &Path,
    cancel: &Cancellation<'_>,
) -> Result<Vec<Value>, String> {
    let Some(parent) = wsl_helpers_dir.parent() else {
        return Ok(Vec::new());
    };
    let root = parent.join("hostd");
    match fs::symlink_metadata(&root) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => {
            return Err("Runtime hostd directory is not a regular directory.".into());
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.to_string()),
    }
    let manifest = root.join("manifest.json");
    match fs::symlink_metadata(&manifest) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.to_string()),
        Ok(_) => {}
    }
    let bytes = bundle::read_bounded(&manifest, MAX_MANIFEST_BYTES)?;
    let manifest: Value = serde_json::from_slice(&bytes)
        .map_err(|error| format!("Invalid runtime hostd manifest: {error}"))?;
    if manifest.get("helper").and_then(Value::as_str) != Some("poracode-hostd")
        || manifest.get("protocolVersion").and_then(Value::as_u64) != Some(1)
        || manifest
            .get("clientProtocolVersion")
            .and_then(Value::as_u64)
            != Some(1)
    {
        return Err("Incompatible runtime hostd manifest.".into());
    }
    let targets = manifest
        .get("targets")
        .and_then(Value::as_array)
        .ok_or("Invalid runtime hostd targets.")?;
    let mut seen = HashSet::new();
    let mut hosts = Vec::new();
    for target in targets {
        let target = target.as_str().ok_or("Invalid runtime hostd target.")?;
        if !matches!(target, "linux-x64" | "linux-arm64") {
            continue;
        }
        if !seen.insert(target) {
            return Err("Duplicate runtime hostd target.".into());
        }
        let dir = root.join(target);
        let meta = fs::symlink_metadata(&dir).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err("Runtime hostd target is not a regular directory.".into());
        }
        let source = dir.join("poracode-hostd");
        let (bytes, sha256) = bundle::hostd_digest(&source, target, cancel)?;
        hosts.push(json!({
            "source": source,
            "path": format!("hostd/{target}/poracode-hostd"),
            "bytes": bytes,
            "sha256": sha256,
        }));
    }
    hosts.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    Ok(hosts)
}

fn prepare_runtime_bundle(
    config: &EnvironmentConfig,
    cancel_flag: &Arc<AtomicBool>,
) -> Result<PreparedBundle, EnvError> {
    let cancel = Cancellation::with_flag(cancel_flag);
    cancel.check().map_err(EnvError::abort)?;

    let bundle_error = |err: String| {
        if cancel.is_cancelled() {
            EnvError::abort(err)
        } else {
            EnvError::plain(err)
        }
    };
    let (pkg_version, _, _) = read_package_metadata().map_err(EnvError::plain)?;
    if let Some(archive_dir) = &config.preassembled_archive_dir {
        let source_hash = read_preassembled_source_hash(&config.main_bundle_dir);
        let pre = bundle::read_archive(
            &json!({
                "archiveDir": archive_dir,
                "sourceHash": source_hash,
                "version": pkg_version,
            }),
            &cancel,
        )
        .map_err(bundle_error)?;
        if let Some(bundle_obj) = pre.get("bundle").and_then(Value::as_object) {
            let archive_path = bundle_obj
                .get("archivePath")
                .and_then(Value::as_str)
                .ok_or_else(|| EnvError::plain("Preassembled bundle missing archivePath."))?
                .to_owned();
            let archive_sha256 = bundle_obj
                .get("archiveSha256")
                .and_then(Value::as_str)
                .ok_or_else(|| EnvError::plain("Preassembled bundle missing archiveSha256."))?
                .to_owned();
            let hash = bundle_obj
                .get("hash")
                .and_then(Value::as_str)
                .ok_or_else(|| EnvError::plain("Preassembled bundle missing hash."))?
                .to_owned();
            let version = bundle_obj
                .get("version")
                .and_then(Value::as_str)
                .unwrap_or(&pkg_version)
                .to_owned();
            return Ok(PreparedBundle {
                archive_path,
                archive_sha256,
                hash,
                version,
                source: "preassembled",
            });
        }
    }

    cancel.check().map_err(EnvError::abort)?;
    let build = read_runtime_build_manifests(&config.main_bundle_dir).map_err(EnvError::plain)?;
    let (runtime_package, version) =
        runtime_package_json(&build.dependencies).map_err(EnvError::plain)?;

    let pty_job_owner = build
        .resources
        .iter()
        .any(|r| r.kind == "pty-job-owner")
        .then(|| {
            config
                .wsl_helpers_dir
                .parent()
                .map(|parent| parent.join("pty-job-owner"))
        })
        .flatten();
    let execd = build
        .resources
        .iter()
        .any(|r| r.kind == "execd")
        .then(|| {
            config
                .wsl_helpers_dir
                .parent()
                .map(|parent| parent.join("execd"))
        })
        .flatten();

    let mut sig_roots: Vec<PathBuf> = Vec::new();
    for file in &build.manifest_files {
        sig_roots.push(config.main_bundle_dir.join(file));
    }
    for file in &build.files {
        sig_roots.push(config.main_bundle_dir.join(&file.path));
    }
    sig_roots.push(config.agent_plugins_dir.clone());
    sig_roots.push(config.wsl_helpers_dir.clone());
    if let Some(p) = &pty_job_owner {
        sig_roots.push(p.clone());
    }
    if let Some(p) = &execd {
        sig_roots.push(p.clone());
    }
    if let Some(p) = &config.bundled_skills_dir {
        sig_roots.push(p.clone());
    }
    if let Some(p) = &config.bundled_plugins_dir {
        sig_roots.push(p.clone());
    }
    let signature =
        runtime_stat_signature(&sig_roots, &runtime_package, &cancel).map_err(bundle_error)?;
    let native_hosts =
        staged_linux_hostds(&config.wsl_helpers_dir, &cancel).map_err(bundle_error)?;

    let key = json!([
        "native-hosts-v1",
        native_hosts,
        SSH_RUNTIME_MANIFEST_VERSION,
        build.source_hash,
        build.digest,
        config.main_bundle_dir,
        config.agent_plugins_dir,
        config.wsl_helpers_dir,
        config.bundled_skills_dir,
        config.bundled_plugins_dir,
        config.cache_dir,
        config.preassembled_archive_dir,
    ])
    .to_string();

    let resources_json: Vec<Value> = build
        .resources
        .iter()
        .map(|res| {
            let path: Option<&Path> = match res.kind.as_str() {
                "agent-plugins" => Some(config.agent_plugins_dir.as_path()),
                "bundled-plugins" => config.bundled_plugins_dir.as_deref(),
                "pty-job-owner" => pty_job_owner.as_deref(),
                "execd" => execd.as_deref(),
                _ => None,
            };
            json!({
                "kind": res.kind,
                "sha256": res.sha256,
                "path": path,
            })
        })
        .collect();

    let code_files_json: Vec<Value> = build
        .files
        .iter()
        .map(|file| {
            json!({
                "source": config.main_bundle_dir.join(&file.path),
                "path": file.path,
                "bytes": file.bytes,
                "sha256": file.sha256,
            })
        })
        .collect();

    let request = json!({
        "cacheDir": config.cache_dir,
        "packageJson": runtime_package,
        "key": key,
        "signature": signature,
        "manifestDigest": build.digest,
        "manifestFiles": build.manifest_files,
        "codeFiles": code_files_json,
        "nativeHosts": native_hosts,
        "resources": resources_json,
        "directories": [
            { "source": config.agent_plugins_dir, "destination": "agent-plugins", "required": true },
            { "source": config.wsl_helpers_dir, "destination": "wsl-helpers", "required": true },
            { "source": pty_job_owner, "destination": "pty-job-owner", "required": false },
            { "source": execd, "destination": "execd", "required": false },
            { "source": config.bundled_skills_dir, "destination": "skills", "required": false },
            { "source": config.bundled_plugins_dir, "destination": "plugins", "required": false },
        ],
    });

    let built = bundle::build(&request, &cancel).map_err(bundle_error)?;

    let archive_path = built
        .get("archivePath")
        .and_then(Value::as_str)
        .ok_or_else(|| EnvError::plain("Staged bundle missing archivePath."))?
        .to_owned();
    let archive_sha256 = built
        .get("archiveSha256")
        .and_then(Value::as_str)
        .ok_or_else(|| EnvError::plain("Staged bundle missing archiveSha256."))?
        .to_owned();
    let hash = built
        .get("hash")
        .and_then(Value::as_str)
        .ok_or_else(|| EnvError::plain("Staged bundle missing hash."))?
        .to_owned();

    Ok(PreparedBundle {
        archive_path,
        archive_sha256,
        hash,
        version,
        source: "staged",
    })
}

fn parse_connect_payload(raw: &Value) -> Result<ConnectPayload, EnvError> {
    let obj = raw
        .as_object()
        .ok_or_else(|| EnvError::zod("Connect payload must be an object."))?;
    let conn = obj
        .get("connection")
        .and_then(Value::as_object)
        .ok_or_else(|| EnvError::zod("Missing connection configuration."))?;

    let id = conn
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| Uuid::parse_str(s).is_ok())
        .ok_or_else(|| EnvError::zod("Invalid connection id."))?
        .to_owned();
    let label = conn
        .get("label")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 100)
        .ok_or_else(|| EnvError::zod("Invalid connection label."))?;
    let _ = label;
    let target = conn
        .get("target")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| valid_ssh_target(s))
        .ok_or_else(|| EnvError::zod("Enter an SSH host, alias, or user@host."))?
        .to_owned();
    let port = match conn.get("port") {
        None | Some(Value::Null) => None,
        Some(val) => {
            let p = val
                .as_u64()
                .and_then(|n| u16::try_from(n).ok())
                .filter(|p| *p >= 1)
                .ok_or_else(|| EnvError::zod("Invalid SSH port."))?;
            Some(p)
        }
    };
    let identity_file = match conn.get("identityFile") {
        None | Some(Value::Null) => None,
        Some(val) => {
            let s = val
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= 4096)
                .ok_or_else(|| EnvError::zod("Invalid identityFile."))?
                .to_owned();
            Some(s)
        }
    };
    let authentication = match conn.get("authentication") {
        None | Some(Value::Null) => None,
        Some(val) => {
            let s = val
                .as_str()
                .filter(|s| matches!(*s, "system" | "password" | "private-key"))
                .ok_or_else(|| EnvError::zod("Invalid authentication mode."))?
                .to_owned();
            Some(s)
        }
    };
    let host_key_fingerprint = match conn.get("hostKeyFingerprint") {
        None | Some(Value::Null) => None,
        Some(val) => {
            let s = val
                .as_str()
                .filter(|s| valid_host_key_fingerprint(s))
                .ok_or_else(|| EnvError::zod("Enter a valid SHA-256 SSH host key fingerprint."))?
                .to_owned();
            Some(s)
        }
    };
    let issue_pairing_credential = match obj.get("issuePairingCredential") {
        None | Some(Value::Null) => false,
        Some(val) => val
            .as_bool()
            .ok_or_else(|| EnvError::zod("Invalid issuePairingCredential flag."))?,
    };
    Ok(ConnectPayload {
        connection: SshConnectionConfig {
            id,
            target,
            port,
            identity_file,
            authentication,
            host_key_fingerprint,
        },
        issue_pairing_credential,
        expected_runtime_hash: None,
        expected_app_version: None,
        remote_connection_id: None,
        upgrade: false,
    })
}

fn valid_host_key_fingerprint(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("SHA256:") else {
        return false;
    };
    rest.len() == 43
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
}

fn ssh_tunnel_config_key(
    connection: &SshConnectionConfig,
    known_hosts: Option<&KnownHostsPolicy>,
) -> String {
    json!({
        "target": connection.target,
        "port": connection.port,
        "identityFile": connection.identity_file,
        "authentication": connection.authentication,
        "hostKeyFingerprint": connection.host_key_fingerprint,
        "knownHostsFile": known_hosts.map(|kh| kh.user_known_hosts_file.to_string_lossy().into_owned()),
    })
    .to_string()
}

fn ssh_params_base(
    config: &EnvironmentConfig,
    connection: &SshConnectionConfig,
    known_hosts: Option<&KnownHostsPolicy>,
) -> Value {
    let mut obj = json!({
        "target": connection.target,
        "sshCommand": config.ssh_command.as_deref().unwrap_or(if cfg!(windows) { "ssh.exe" } else { "ssh" }),
        "scpCommand": config.scp_command.as_deref().unwrap_or(if cfg!(windows) { "scp.exe" } else { "scp" }),
    });
    if let Some(map) = obj.as_object_mut() {
        if let Some(port) = connection.port {
            map.insert("port".into(), json!(port));
        }
        if let Some(identity) = &connection.identity_file {
            map.insert("identityFile".into(), json!(identity));
        }
        if let Some(fp) = &connection.host_key_fingerprint {
            map.insert("hostKeyFingerprint".into(), json!(fp));
        }
        if let Some(cfg_file) = &config.ssh_config_file {
            map.insert("sshConfigFile".into(), json!(cfg_file));
        }
        if let Some(kh) = known_hosts {
            map.insert(
                "knownHosts".into(),
                json!({
                    "strict": true,
                    "userKnownHostsFile": kh.user_known_hosts_file,
                }),
            );
        }
    }
    obj
}

fn resolve_known_hosts_policy(
    config: &EnvironmentConfig,
    connection: &SshConnectionConfig,
    cancel: &Cancellation<'_>,
) -> Result<Option<KnownHostsPolicy>, EnvError> {
    let Some(pin) = connection.host_key_fingerprint.as_deref() else {
        return Ok(None);
    };
    let mut resolve_params = json!({
        "target": connection.target,
        "sshCommand": config.ssh_command.as_deref().unwrap_or(if cfg!(windows) { "ssh.exe" } else { "ssh" }),
    });
    if let Some(map) = resolve_params.as_object_mut() {
        if let Some(port) = connection.port {
            map.insert("port".into(), json!(port));
        }
        if let Some(cfg_file) = &config.ssh_config_file {
            map.insert("sshConfigFile".into(), json!(cfg_file));
        }
    }
    let resolved =
        run_ssh_op("host.ssh.resolveTarget", &resolve_params, cancel).map_err(|err| {
            if cancel.is_cancelled() {
                EnvError::abort(err)
            } else {
                EnvError::plain(err)
            }
        })?;
    let host = resolved
        .get("host")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            EnvError::plain("The SSH target could not be resolved to a host and port.")
        })?;
    let port = resolved
        .get("port")
        .and_then(Value::as_u64)
        .ok_or_else(|| {
            EnvError::plain("The SSH target could not be resolved to a host and port.")
        })?;
    let lookup_name = resolved
        .get("lookupName")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            EnvError::plain("The SSH target could not be resolved to a host and port.")
        })?;

    let probed = run_ssh_op(
        "host.ssh.probe",
        &json!({ "host": host, "port": port }),
        cancel,
    )
    .map_err(|err| {
        if cancel.is_cancelled() {
            EnvError::abort(err)
        } else {
            EnvError::plain(err)
        }
    });
    if cancel.is_cancelled() {
        return Err(EnvError::abort("The SSH operation was cancelled."));
    }
    let matched = select_host_key(probed.as_ref().map_err(Clone::clone), pin, || {
        run_ssh_op(
            "host.ssh.readSystemTrust",
            &json!({ "lookupName": lookup_name }),
            cancel,
        )
        .map_err(|err| {
            if cancel.is_cancelled() {
                EnvError::abort(err)
            } else {
                EnvError::plain(err)
            }
        })
    })?;
    let (key_type, key_blob) = matched;

    let kh_path = config
        .cache_dir
        .join("known-hosts")
        .join(format!("{}.known_hosts", connection.id));
    let line = format!("{lookup_name} {key_type} {key_blob}");
    run_ssh_op(
        "host.ssh.writeKnownHosts",
        &json!({ "path": kh_path, "lines": [line] }),
        cancel,
    )
    .map_err(|err| {
        if cancel.is_cancelled() {
            EnvError::abort(err)
        } else {
            EnvError::plain(err)
        }
    })?;

    Ok(Some(KnownHostsPolicy {
        user_known_hosts_file: kh_path,
    }))
}

fn select_host_key(
    probed: Result<&Value, EnvError>,
    pin: &str,
    cached: impl FnOnce() -> Result<Value, EnvError>,
) -> Result<(String, String), EnvError> {
    let unavailable = match probed {
        Ok(probed) => match require_probed_key(probed.get("observations"), pin) {
            Ok(key) => return Ok(key),
            Err(EnvError::HostKeyMismatch) => return Err(EnvError::HostKeyMismatch),
            Err(error) => error,
        },
        Err(error @ EnvError::Plain { name: "Error", .. }) => error,
        Err(error) => return Err(error),
    };
    let cached = cached()?;
    find_matching_key(cached.get("observations"), pin).ok_or(unavailable)
}

fn require_probed_key(
    observations: Option<&Value>,
    pin: &str,
) -> Result<(String, String), EnvError> {
    if let Some(key) = find_matching_key(observations, pin) {
        return Ok(key);
    }
    let has_key = observations.and_then(Value::as_array).is_some_and(|keys| {
        keys.iter().any(|key| {
            ["fingerprint", "keyType", "keyBlob"]
                .iter()
                .all(|field| key[*field].as_str().is_some_and(|value| !value.is_empty()))
        })
    });
    if has_key {
        Err(EnvError::HostKeyMismatch)
    } else {
        Err(EnvError::plain(
            "The SSH host did not offer a usable host key.",
        ))
    }
}

fn find_matching_key(observations: Option<&Value>, pin: &str) -> Option<(String, String)> {
    let list = observations?.as_array()?;
    for item in list {
        if item.get("fingerprint").and_then(Value::as_str) == Some(pin)
            && let (Some(key_type), Some(key_blob)) = (
                item.get("keyType").and_then(Value::as_str),
                item.get("keyBlob").and_then(Value::as_str),
            )
        {
            return Some((key_type.to_owned(), key_blob.to_owned()));
        }
    }
    None
}

fn connect_operation(
    config: &Arc<EnvironmentConfig>,
    state: &Arc<Mutex<SharedState>>,
    raw_payload: Value,
    op_cancel_flag: &Arc<AtomicBool>,
    pinned_runtime: Option<PinnedRuntime>,
) -> Result<Value, EnvError> {
    let mut payload = parse_connect_payload(&raw_payload)?;
    if let Some(pinned) = pinned_runtime {
        payload.upgrade = pinned.upgrade;
        payload.expected_runtime_hash = Some(pinned.hash);
        payload.expected_app_version = pinned.app_version;
        payload.remote_connection_id = Some(pinned.remote_id);
    }
    let connection_id = payload.connection.id.clone();

    if let Some(identity_file) = payload.connection.identity_file.as_deref()
        && !Path::new(identity_file).exists()
    {
        return Err(EnvError::plain(
            "The selected SSH identity file does not exist on this device.",
        ));
    }

    let op_cancel = Cancellation::with_flag(op_cancel_flag);
    if op_cancel.is_cancelled() {
        return Err(EnvError::abort("The SSH operation was cancelled."));
    }

    let known_hosts = resolve_known_hosts_policy(config, &payload.connection, &op_cancel)?;
    let config_key = ssh_tunnel_config_key(&payload.connection, known_hosts.as_ref());
    let config_key = match payload.expected_runtime_hash.as_deref() {
        Some(hash) => json!([config_key, hash, payload.remote_connection_id]).to_string(),
        None => config_key,
    };

    loop {
        if op_cancel_flag.load(Ordering::Relaxed) {
            return Err(EnvError::abort("The SSH operation was cancelled."));
        }

        let action = {
            let mut guard = lock_state(state);
            if guard.closing {
                return Err(EnvError::abort("The SSH utility is shutting down."));
            }
            if op_cancel_flag.load(Ordering::Relaxed) {
                return Err(EnvError::abort("The SSH operation was cancelled."));
            }
            if let Some(existing) = guard.connecting.get(&connection_id).cloned() {
                let mut inner = existing
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if !inner.cancelled
                    && existing.config_key == config_key
                    && inner.settled.is_none()
                    && (existing.issue_pairing || payload.issue_pairing_credential)
                {
                    drop(inner);
                    ConnectSlot::WaitSupersede(existing)
                } else if !inner.cancelled
                    && existing.config_key == config_key
                    && inner.settled.is_none()
                {
                    inner.waiters += 1;
                    drop(inner);
                    ConnectSlot::JoinExisting(existing)
                } else {
                    existing.cancel_flag.store(true, Ordering::Relaxed);
                    inner.cancelled = true;
                    drop(inner);
                    existing.condvar.notify_all();
                    ConnectSlot::WaitSupersede(existing)
                }
            } else {
                let pending = Arc::new(PendingConnect {
                    id: guard.next_pending_id.fetch_add(1, Ordering::Relaxed),
                    config_key: config_key.clone(),
                    issue_pairing: payload.issue_pairing_credential,
                    cancel_flag: Arc::new(AtomicBool::new(false)),
                    inner: Mutex::new(PendingConnectInner {
                        waiters: 1,
                        cancelled: false,
                        settled: None,
                    }),
                    condvar: Condvar::new(),
                });
                guard
                    .connecting
                    .insert(connection_id.clone(), Arc::clone(&pending));
                ConnectSlot::Owner(pending)
            }
        };

        match action {
            ConnectSlot::WaitSupersede(existing) => {
                wait_for_pending_settle(&existing, op_cancel_flag)?;
                continue;
            }
            ConnectSlot::JoinExisting(existing) => {
                return await_pending_connect(
                    &existing,
                    op_cancel_flag,
                    payload.issue_pairing_credential,
                );
            }
            ConnectSlot::Owner(pending) => {
                spawn_connect_worker(
                    Arc::clone(config),
                    Arc::clone(state),
                    Arc::clone(&pending),
                    payload.clone(),
                    known_hosts.clone(),
                    config_key.clone(),
                );
                return await_pending_connect(
                    &pending,
                    op_cancel_flag,
                    payload.issue_pairing_credential,
                );
            }
        }
    }
}

enum ConnectSlot {
    Owner(Arc<PendingConnect>),
    JoinExisting(Arc<PendingConnect>),
    WaitSupersede(Arc<PendingConnect>),
}

fn wait_for_pending_settle(
    pending: &Arc<PendingConnect>,
    op_cancel_flag: &Arc<AtomicBool>,
) -> Result<(), EnvError> {
    let mut inner = pending
        .inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    while inner.settled.is_none() {
        if op_cancel_flag.load(Ordering::Relaxed) {
            return Err(EnvError::abort("The SSH operation was cancelled."));
        }
        inner = pending
            .condvar
            .wait(inner)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
    }
    Ok(())
}

fn await_pending_connect(
    pending: &Arc<PendingConnect>,
    op_cancel_flag: &Arc<AtomicBool>,
    include_pairing: bool,
) -> Result<Value, EnvError> {
    let mut inner = pending
        .inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    loop {
        if let Some(outcome) = inner.settled.clone() {
            inner.waiters = inner.waiters.saturating_sub(1);
            if op_cancel_flag.load(Ordering::Relaxed) {
                return Err(EnvError::abort("The SSH operation was cancelled."));
            }
            return outcome.map(|ok| ok.to_json(include_pairing));
        }
        if op_cancel_flag.load(Ordering::Relaxed) {
            inner.waiters = inner.waiters.saturating_sub(1);
            if inner.waiters == 0 {
                inner.cancelled = true;
                pending.cancel_flag.store(true, Ordering::Relaxed);
            }
            return Err(EnvError::abort("The SSH operation was cancelled."));
        }
        inner = pending
            .condvar
            .wait(inner)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
    }
}

fn spawn_connect_worker(
    config: Arc<EnvironmentConfig>,
    state: Arc<Mutex<SharedState>>,
    pending: Arc<PendingConnect>,
    payload: ConnectPayload,
    known_hosts: Option<KnownHostsPolicy>,
    config_key: String,
) {
    let state_ref = Arc::clone(&state);
    let pending_ref = Arc::clone(&pending);
    let connection_id = payload.connection.id.clone();
    let handle = spawn_signaled_with(
        thread::Builder::new().name("ssh-connect-worker".to_owned()),
        move || {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                execute_connect_pipeline(
                    &config,
                    &state_ref,
                    &pending_ref,
                    &payload,
                    known_hosts.as_ref(),
                    &config_key,
                )
            }))
            .unwrap_or_else(|_| Err(EnvError::plain("SSH connect worker failed.")));
            {
                let mut guard = lock_state(&state_ref);
                if guard
                    .connecting
                    .get(&payload.connection.id)
                    .is_some_and(|cur| cur.id == pending_ref.id)
                {
                    guard.connecting.remove(&payload.connection.id);
                }
            }
            let mut inner = pending_ref
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            inner.settled = Some(outcome);
            drop(inner);
            pending_ref.condvar.notify_all();
        },
    );

    match handle {
        Ok(join_handle) => {
            let mut guard = lock_state(&state);
            guard.workers.retain(|worker| !worker.is_finished());
            guard.workers.push(join_handle);
        }
        Err(error) => {
            {
                let mut guard = lock_state(&state);
                if guard
                    .connecting
                    .get(&connection_id)
                    .is_some_and(|cur| cur.id == pending.id)
                {
                    guard.connecting.remove(&connection_id);
                }
            }
            let mut inner = pending
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            inner.settled = Some(Err(EnvError::plain(format!(
                "Unable to spawn SSH connect worker: {error}"
            ))));
            drop(inner);
            pending.condvar.notify_all();
        }
    }
}

fn install_release(
    release: &Release,
    ssh_params: &Value,
    scripts: &RemoteScriptsConfig,
    cancel: &Cancellation<'_>,
) -> Result<(), InstallError> {
    let release_script = scripts
        .release_script
        .as_deref()
        .ok_or_else(|| "SSH remote scripts were not configured.".to_owned())?;
    let fetch = |url: &str, destination: &Path, sha256: Option<&str>, max_bytes: u64| {
        crate::runtime_download::download_verified(
            url,
            destination,
            sha256,
            max_bytes,
            |_, _| {},
            Some(cancel.0),
        )
        .map(|_| ())
    };
    release
        .install(
            &SshRemote {
                params: ssh_params,
                cancellation: cancel,
            },
            &fetch,
            &release::Scripts {
                probe: &scripts.probe_script,
                prepare: &scripts.prepare_script,
                release: release_script,
                install: &scripts.install_script,
            },
            &Uuid::new_v4().to_string(),
            SSH_INSTALL_LOCK_WAIT_MS,
            cancel,
        )
        .map(|_| ())
}

fn add_bundle_install_params(
    params: &mut Value,
    config: &EnvironmentConfig,
    bundle: &PreparedBundle,
    scripts: &RemoteScriptsConfig,
) {
    let Some(map) = params.as_object_mut() else {
        return;
    };
    map.insert("archivePath".into(), json!(bundle.archive_path));
    map.insert("archiveSha256".into(), json!(bundle.archive_sha256));
    map.insert("cacheDir".into(), json!(config.cache_dir));
    map.insert("hash".into(), json!(bundle.hash));
    map.insert("uploadId".into(), json!(Uuid::new_v4().to_string()));
    map.insert("lockWaitMs".into(), json!(SSH_INSTALL_LOCK_WAIT_MS));
    map.insert("commandTimeoutMs".into(), json!(SSH_COMMAND_TIMEOUT_MS));
    map.insert("installTimeoutMs".into(), json!(SSH_INSTALL_TIMEOUT_MS));
    map.insert("probeScript".into(), json!(scripts.probe_script));
    map.insert("prepareScript".into(), json!(scripts.prepare_script));
    map.insert("installScript".into(), json!(scripts.install_script));
}

fn execute_connect_pipeline(
    config: &Arc<EnvironmentConfig>,
    state: &Arc<Mutex<SharedState>>,
    pending: &Arc<PendingConnect>,
    payload: &ConnectPayload,
    known_hosts: Option<&KnownHostsPolicy>,
    config_key: &str,
) -> Result<ConnectSuccess, EnvError> {
    let cancel = Cancellation::with_flag(&pending.cancel_flag);
    let connection = &payload.connection;
    let remote_id = payload
        .remote_connection_id
        .as_deref()
        .unwrap_or(&connection.id);
    let check_cancelled = || -> Result<(), EnvError> {
        let closing = lock_state(state).closing;
        if closing || cancel.is_cancelled() {
            Err(EnvError::abort("The SSH operation was cancelled."))
        } else {
            Ok(())
        }
    };

    check_cancelled()?;

    // 1. Reuse existing live tunnel if config matches and loopback endpoint answers.
    let reusable = {
        let mut guard = lock_state(state);
        if let Some(entry) = guard.tunnels.get_mut(&connection.id) {
            let alive = matches!(entry.child.try_wait(), Ok(None));
            if alive && entry.config_key == config_key {
                Some((
                    entry.local_port,
                    entry.remote_port,
                    entry.endpoint.clone(),
                    entry.runtime_hash.clone(),
                ))
            } else {
                None
            }
        } else {
            None
        }
    };

    if let Some((local_port, remote_port, endpoint, runtime_hash)) = reusable
        && !payload.upgrade
        && probe_helper_is_compatible(local_port, SSH_EXISTING_TUNNEL_READY_TIMEOUT).is_ok()
    {
        check_cancelled()?;
        require_runtime_hash(payload.expected_runtime_hash.as_deref(), &runtime_hash)?;
        let pairing_credential = if payload.issue_pairing_credential {
            let scripts = config
                .scripts
                .as_ref()
                .ok_or_else(|| EnvError::plain("SSH remote scripts were not configured."))?;
            Some(issue_remote_pairing_credential(
                config,
                connection,
                known_hosts,
                remote_id,
                &runtime_hash,
                &scripts.pair_script,
                &cancel,
            )?)
        } else {
            None
        };
        check_cancelled()?;
        return Ok(ConnectSuccess {
            connection_id: remote_id.to_owned(),
            endpoint,
            remote_port,
            pairing_credential,
        });
    }

    // Stop any stale tunnel for this connection id before opening a new one.
    let stale = {
        let mut guard = lock_state(state);
        guard.tunnels.remove(&connection.id)
    };
    if let Some(entry) = stale {
        stop_tunnel_entry(entry);
    }
    check_cancelled()?;

    let scripts = config
        .scripts
        .as_ref()
        .ok_or_else(|| EnvError::plain("SSH remote scripts were not configured."))?;

    // 2. Choose what the remote host runs.
    let runtime = match pinned_release(payload) {
        Some(release) => SshRuntime::Release(release),
        None => prepare_runtime(config, &pending.cancel_flag)?,
    };
    let runtime_hash = runtime.hash();
    require_runtime_hash(payload.expected_runtime_hash.as_deref(), &runtime_hash)?;
    check_cancelled()?;

    // 3. Install it on the remote host if needed.
    let mut install_params = ssh_params_base(config, connection, known_hosts);
    let installed = match &runtime {
        SshRuntime::Release(release) => install_release(release, &install_params, scripts, &cancel),
        SshRuntime::Bundle(bundle) => {
            add_bundle_install_params(&mut install_params, config, bundle, scripts);
            ssh_runtime_install(&install_params, &cancel)
                .map(|_| ())
                .map_err(InstallError::Failed)
        }
    };
    installed.map_err(|err| match err {
        InstallError::Explained(message) | InstallError::Failed(message)
            if cancel.is_cancelled() =>
        {
            EnvError::abort(message)
        }
        InstallError::Explained(message) => EnvError::Explained(message),
        InstallError::Failed(message) => EnvError::plain(message),
    })?;
    check_cancelled()?;

    // 4. Launch remote server.
    let mut launch_params = ssh_params_base(config, connection, known_hosts);
    if let Some(map) = launch_params.as_object_mut() {
        map.insert("script".into(), json!(scripts.launch_script));
        let (args, timeout_ms) = launch_request(payload.upgrade, remote_id, &runtime_hash);
        map.insert("args".into(), args);
        map.insert("timeoutMs".into(), json!(timeout_ms));
    }
    let launch_result =
        run_ssh_op("host.ssh.execScript", &launch_params, &cancel).map_err(|err| {
            if cancel.is_cancelled() {
                EnvError::abort(err)
            } else {
                EnvError::plain(err)
            }
        })?;
    let launch_stdout = launch_result
        .get("stdout")
        .and_then(Value::as_str)
        .unwrap_or("");
    let launch = parse_remote_launch_outcome(launch_stdout)?;
    require_runtime_hash(
        payload.expected_runtime_hash.as_deref(),
        &launch.owner_runtime_hash,
    )?;
    check_cancelled()?;

    // 5. Reserve loopback port, open SSH tunnel, and optionally mint pairing credential concurrently.
    let local_port = reserve_loopback_port().map_err(EnvError::plain)?;
    let endpoint = format!("http://127.0.0.1:{local_port}/");

    let pairing_handle = if payload.issue_pairing_credential {
        let cfg = Arc::clone(config);
        let conn = connection.clone();
        let kh = known_hosts.cloned();
        let runtime_hash = launch.owner_runtime_hash.clone();
        let remote_id = remote_id.to_owned();
        let pair_script = scripts.pair_script.clone();
        let flag = Arc::clone(&pending.cancel_flag);
        Some(
            spawn_signaled_with(
                thread::Builder::new().name("ssh-pair-op".to_owned()),
                move || {
                    let cancel = Cancellation::with_flag(&flag);
                    issue_remote_pairing_credential(
                        &cfg,
                        &conn,
                        kh.as_ref(),
                        &remote_id,
                        &runtime_hash,
                        &pair_script,
                        &cancel,
                    )
                },
            )
            .map_err(|e| EnvError::plain(format!("Unable to spawn SSH pair worker: {e}")))?,
        )
    } else {
        None
    };

    let lifetime = ForwardLifetime::new(local_port, None);
    let tunnel_result = open_ssh_tunnel(
        config,
        connection,
        known_hosts,
        local_port,
        launch.remote_port,
        &cancel,
        lifetime.clone(),
    );

    let (mut child, stderr_reader) = match tunnel_result {
        Ok(pair) => pair,
        Err(tunnel_err) => {
            if let Some(handle) = pairing_handle {
                pending.cancel_flag.store(true, Ordering::Relaxed);
                let _ = join_bounded(handle);
            }
            return Err(tunnel_err);
        }
    };

    let pairing_credential = if let Some(handle) = pairing_handle {
        match join_timeout(
            handle,
            Duration::from_millis(SSH_COMMAND_TIMEOUT_MS) + Duration::from_secs(5),
        ) {
            Ok(Ok(cred)) => Some(cred),
            Ok(Err(err)) => {
                terminate_process_tree(&mut child);
                let _ = join_bounded(stderr_reader);
                return Err(err);
            }
            Err(_) => {
                terminate_process_tree(&mut child);
                let _ = join_bounded(stderr_reader);
                return Err(EnvError::plain("SSH pairing worker failed."));
            }
        }
    } else {
        None
    };

    // 6. Verify not cancelled/superseded before registering tunnel.
    let should_register = {
        let guard = lock_state(state);
        !guard.closing
            && !lifetime.is_revoked()
            && !pending.cancel_flag.load(Ordering::Relaxed)
            && guard
                .connecting
                .get(&connection.id)
                .is_some_and(|cur| cur.id == pending.id)
    };
    if !should_register {
        terminate_process_tree(&mut child);
        let _ = join_bounded(stderr_reader);
        return Err(EnvError::abort("The SSH operation was cancelled."));
    }

    let entry = TunnelEntry {
        config_key: config_key.to_owned(),
        endpoint: endpoint.clone(),
        local_port,
        remote_port: launch.remote_port,
        runtime_hash: launch.owner_runtime_hash.clone(),
        lifetime,
        child,
        stderr_reader: Some(stderr_reader),
    };
    {
        let mut guard = lock_state(state);
        if let Some(old) = guard.tunnels.insert(connection.id.clone(), entry) {
            drop(guard);
            stop_tunnel_entry(old);
        }
    }

    Ok(ConnectSuccess {
        connection_id: remote_id.to_owned(),
        endpoint,
        remote_port: launch.remote_port,
        pairing_credential,
    })
}

fn disconnect_operation(
    state: &Arc<Mutex<SharedState>>,
    connection_id: &str,
) -> Result<Value, EnvError> {
    let pending = {
        let guard = lock_state(state);
        for entry in guard.operations.values() {
            if entry.connection_id.as_deref() == Some(connection_id) {
                entry.cancel_flag.store(true, Ordering::Relaxed);
            }
        }
        guard.connecting.get(connection_id).cloned()
    };
    if let Some(pending) = pending {
        pending.cancel_flag.store(true, Ordering::Relaxed);
        {
            let mut inner = pending
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            inner.cancelled = true;
        }
        pending.condvar.notify_all();
        let inner = pending
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (inner, timeout) = pending
            .condvar
            .wait_timeout_while(inner, Duration::from_secs(15), |inner| {
                inner.settled.is_none()
            })
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if timeout.timed_out() && inner.settled.is_none() {
            return Err(EnvError::plain("SSH connection cleanup timed out."));
        }
    }

    let entry = {
        let mut guard = lock_state(state);
        guard.tunnels.remove(connection_id)
    };
    if let Some(entry) = entry {
        stop_tunnel_entry(entry);
    }
    Ok(Value::Null)
}

fn issue_remote_pairing_credential(
    config: &EnvironmentConfig,
    connection: &SshConnectionConfig,
    known_hosts: Option<&KnownHostsPolicy>,
    remote_id: &str,
    runtime_hash: &str,
    pair_script: &str,
    cancel: &Cancellation<'_>,
) -> Result<String, EnvError> {
    let mut pair_params = ssh_params_base(config, connection, known_hosts);
    if let Some(map) = pair_params.as_object_mut() {
        map.insert("script".into(), json!(pair_script));
        map.insert("args".into(), json!([remote_id, runtime_hash]));
        map.insert("timeoutMs".into(), json!(SSH_COMMAND_TIMEOUT_MS));
    }
    let result = run_ssh_op("host.ssh.execScript", &pair_params, cancel).map_err(|err| {
        if cancel.is_cancelled() {
            EnvError::abort(err)
        } else {
            EnvError::plain(err)
        }
    })?;
    let stdout = result.get("stdout").and_then(Value::as_str).unwrap_or("");
    parse_pairing_credential(stdout)
}

fn reserve_loopback_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("Could not reserve a local SSH tunnel port: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Could not reserve a local SSH tunnel port: {e}"))?
        .port();
    drop(listener);
    if port == 0 {
        return Err("Could not reserve a local SSH tunnel port.".into());
    }
    Ok(port)
}

fn open_ssh_tunnel(
    config: &EnvironmentConfig,
    connection: &SshConnectionConfig,
    known_hosts: Option<&KnownHostsPolicy>,
    local_port: u16,
    remote_port: u16,
    cancel: &Cancellation<'_>,
    lifetime: ForwardLifetime,
) -> Result<(Child, StderrReaderHandle), EnvError> {
    cancel.check().map_err(EnvError::abort)?;
    let ssh_command =
        config
            .ssh_command
            .as_deref()
            .unwrap_or(if cfg!(windows) { "ssh.exe" } else { "ssh" });
    let params = ssh_params_base(config, connection, known_hosts);
    let mut args = ssh_base_args(&params, false).map_err(EnvError::plain)?;
    args.extend([
        "-o".into(),
        "ExitOnForwardFailure=yes".into(),
        "-o".into(),
        "ServerAliveInterval=15".into(),
        "-o".into(),
        "ServerAliveCountMax=3".into(),
        "-N".into(),
        "-L".into(),
        format!("127.0.0.1:{local_port}:127.0.0.1:{remote_port}"),
        connection.target.clone(),
    ]);

    let mut command = Command::new(ssh_command);
    command
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    configure_process_tree(&mut command);
    let mut child = command
        .spawn()
        .map_err(|error| EnvError::plain(format!("Unable to start {ssh_command}: {error}")))?;
    let Some(stderr) = child.stderr.take() else {
        terminate_process_tree(&mut child);
        return Err(EnvError::plain("SSH tunnel stderr was not captured."));
    };
    let stderr_reader = spawn_signaled(move || {
        let result = drain_bounded_tail(stderr);
        lifetime.revoke();
        result
    });

    let deadline = Instant::now() + SSH_TUNNEL_READY_TIMEOUT;
    loop {
        if cancel.is_cancelled() {
            terminate_process_tree(&mut child);
            let _ = join_bounded(stderr_reader);
            return Err(EnvError::abort("The SSH operation was cancelled."));
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                let stderr_text = join_bounded(stderr_reader)
                    .ok()
                    .and_then(Result::ok)
                    .map(|(bytes, _)| String::from_utf8_lossy(&bytes).trim().to_owned())
                    .unwrap_or_default();
                let msg = if stderr_text.is_empty() {
                    format!("SSH tunnel exited with {status}.")
                } else {
                    stderr_text
                };
                return Err(EnvError::plain(msg));
            }
            Ok(None) => {}
            Err(error) => {
                terminate_process_tree(&mut child);
                let _ = join_bounded(stderr_reader);
                return Err(EnvError::plain(error.to_string()));
            }
        }
        match probe_helper_is_compatible(local_port, SSH_ENDPOINT_ATTEMPT_TIMEOUT) {
            Ok(()) => return Ok((child, stderr_reader)),
            Err(err) => {
                if Instant::now() >= deadline {
                    terminate_process_tree(&mut child);
                    let _ = join_bounded(stderr_reader);
                    return Err(EnvError::plain(err));
                }
            }
        }
        let step_deadline = (Instant::now() + SSH_ENDPOINT_POLL_INTERVAL).min(deadline);
        while Instant::now() < step_deadline {
            if cancel.is_cancelled() {
                terminate_process_tree(&mut child);
                let _ = join_bounded(stderr_reader);
                return Err(EnvError::abort("The SSH operation was cancelled."));
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

struct LaunchOutcome {
    remote_port: u16,
    owner_runtime_hash: String,
}

fn parse_last_json_object(stdout: &str) -> Result<Value, EnvError> {
    for line in stdout.lines().rev() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(value) = serde_json::from_str::<Value>(trimmed)
            && value.is_object()
        {
            return Ok(value);
        }
    }
    Err(EnvError::plain(
        "Poracode Helper returned an invalid response.",
    ))
}

fn parse_remote_launch_outcome(stdout: &str) -> Result<LaunchOutcome, EnvError> {
    let reply = parse_last_json_object(stdout)?;
    if reply.get("poracodeLaunchProtocol").and_then(Value::as_u64) != Some(1) {
        return Err(EnvError::plain(
            "Poracode Helper returned an invalid response.",
        ));
    }
    match reply.get("outcome").and_then(Value::as_str) {
        Some("ready") => {
            let remote_port = reply
                .get("remotePort")
                .and_then(Value::as_u64)
                .and_then(|p| u16::try_from(p).ok())
                .filter(|p| *p >= 1)
                .ok_or_else(|| EnvError::plain("Poracode Helper returned an invalid response."))?;
            let owner_runtime_hash = reply
                .get("ownerRuntimeHash")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && s.len() <= 128)
                .ok_or_else(|| EnvError::plain("Poracode Helper returned an invalid response."))?
                .to_owned();
            Ok(LaunchOutcome {
                remote_port,
                owner_runtime_hash,
            })
        }
        Some("refused") => {
            let code = reply
                .get("code")
                .and_then(Value::as_str)
                .filter(|c| {
                    matches!(
                        *c,
                        "owner-unverified"
                            | "owner-unresponsive"
                            | "owner-incompatible"
                            | "owner-conflict"
                            | "owner-busy"
                            | "drain-timeout"
                            | "launch-failed"
                    )
                })
                .ok_or_else(|| EnvError::plain("Poracode Helper returned an invalid response."))?
                .to_owned();
            let owner_app_version = reply
                .get("ownerAppVersion")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let owner_protocol_version = reply
                .get("ownerProtocolVersion")
                .and_then(Value::as_u64)
                .filter(|v| *v > 0);
            Err(EnvError::bootstrap_refused(
                code,
                owner_app_version,
                owner_protocol_version,
            ))
        }
        _ => Err(EnvError::plain(
            "Poracode Helper returned an invalid response.",
        )),
    }
}

fn parse_pairing_credential(stdout: &str) -> Result<String, EnvError> {
    let reply = parse_last_json_object(stdout)?;
    let pairing_url = reply
        .get("pairingUrl")
        .and_then(Value::as_str)
        .ok_or_else(|| EnvError::plain("Poracode Helper returned an invalid response."))?;
    let parsed = Url::parse(pairing_url.trim())
        .map_err(|_| EnvError::plain("Poracode Helper returned an invalid response."))?;
    let fragment = parsed
        .fragment()
        .ok_or_else(|| EnvError::plain("Poracode Helper returned an invalid response."))?;
    let query_part = fragment.split_once('?').map_or(fragment, |(_, q)| q);
    let token = url::form_urlencoded::parse(query_part.as_bytes())
        .find(|(key, _)| key == "token")
        .map(|(_, value)| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| EnvError::plain("Poracode Helper returned an invalid response."))?;
    Ok(token)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_cancel_wakes_only_the_matching_generation() -> Result<(), String> {
        let state = Arc::new(Mutex::new(SharedState::new()));
        let flag = Arc::new(AtomicBool::new(false));
        let pending = Arc::new(PendingConnect {
            id: 1,
            config_key: "test".to_owned(),
            issue_pairing: false,
            cancel_flag: Arc::new(AtomicBool::new(false)),
            inner: Mutex::new(PendingConnectInner {
                waiters: 2,
                cancelled: false,
                settled: None,
            }),
            condvar: Condvar::new(),
        });
        lock_state(&state)
            .connecting
            .insert("test".into(), Arc::clone(&pending));
        lock_state(&state).operations.insert(
            "op".into(),
            OperationEntry {
                generation: 1,
                connection_id: Some("test".into()),
                cancel_flag: Arc::clone(&flag),
            },
        );
        cancel_operation(&state, 2, "op");
        assert!(!flag.load(Ordering::Relaxed));
        let worker = {
            let pending = Arc::clone(&pending);
            spawn_signaled(move || await_pending_connect(&pending, &flag, false).is_err())
        };
        cancel_operation(&state, 1, "op");
        assert!(join_bounded(worker)?);
        assert!(!pending.cancel_flag.load(Ordering::Relaxed));
        assert_eq!(
            pending
                .inner
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .waiters,
            1
        );
        Ok(())
    }

    #[test]
    fn disconnect_cancels_and_joins_pending_connection() -> Result<(), String> {
        let state = Arc::new(Mutex::new(SharedState::new()));
        let pending = Arc::new(PendingConnect {
            id: 1,
            config_key: "test".to_owned(),
            issue_pairing: false,
            cancel_flag: Arc::new(AtomicBool::new(false)),
            inner: Mutex::new(PendingConnectInner {
                waiters: 1,
                cancelled: false,
                settled: None,
            }),
            condvar: Condvar::new(),
        });
        lock_state(&state)
            .connecting
            .insert("test".to_owned(), Arc::clone(&pending));
        let worker = spawn_signaled(move || {
            let inner = pending.inner.lock().unwrap_or_else(|p| p.into_inner());
            let mut inner = pending
                .condvar
                .wait_while(inner, |inner| !inner.cancelled)
                .unwrap_or_else(|p| p.into_inner());
            inner.settled = Some(Err(EnvError::abort("cancelled")));
            drop(inner);
            pending.condvar.notify_all();
        });
        disconnect_operation(&state, "test").map_err(|error| error.message())?;
        join_bounded(worker)?;
        Ok(())
    }

    #[test]
    fn cached_pin_is_used_only_when_live_scan_is_unavailable() {
        let pin = "SHA256:expected";
        let cached = json!({"observations": [{"fingerprint": pin, "keyType": "ssh-ed25519", "keyBlob": "pinned"}]});
        let changed = json!({"observations": [{"fingerprint": "SHA256:changed", "keyType": "ssh-ed25519", "keyBlob": "changed"}]});
        let empty = json!({"observations": []});
        assert!(
            matches!(select_host_key(Ok(&empty), pin, || Ok(cached.clone())), Ok((_, key)) if key == "pinned")
        );
        assert!(
            matches!(select_host_key(Err(EnvError::plain("unavailable")), pin, || Ok(cached.clone())), Ok((_, key)) if key == "pinned")
        );
        assert!(matches!(
            select_host_key(Ok(&changed), pin, || Ok(cached.clone())),
            Err(EnvError::HostKeyMismatch)
        ));
        assert!(
            select_host_key(
                Err(EnvError::abort("cancelled")),
                pin,
                || Ok(cached.clone())
            )
            .is_err()
        );
        assert!(select_host_key(Ok(&empty), "SHA256:other", || Ok(cached)).is_err());
    }
    #[test]
    fn probed_host_key_distinguishes_mismatch_from_unavailable() -> Result<(), String> {
        let pin = "SHA256:expected";
        let matching = json!([{"fingerprint": pin, "keyType": "ssh-ed25519", "keyBlob": "key"}]);
        assert!(require_probed_key(Some(&matching), pin).is_ok());

        let changed =
            json!([{"fingerprint": "SHA256:other", "keyType": "ssh-ed25519", "keyBlob": "key"}]);
        let Err(error) = require_probed_key(Some(&changed), pin) else {
            return Err("changed host key should fail".to_owned());
        };
        assert_eq!(
            EnvironmentConnectError::from(error),
            EnvironmentConnectError::HostKeyMismatch
        );

        for observations in [
            None,
            Some(json!([])),
            Some(json!([{"fingerprint": "SHA256:other"}])),
        ] {
            let Err(error) = require_probed_key(observations.as_ref(), pin) else {
                return Err("unavailable host key should fail".to_owned());
            };
            assert_eq!(
                EnvironmentConnectError::from(error),
                EnvironmentConnectError::Failed
            );
        }
        Ok(())
    }

    #[test]
    fn only_an_upgrade_asks_the_launch_script_to_replace_the_owner() {
        let (args, connect_timeout) = launch_request(false, "remote", "hash");
        assert_eq!(args, json!(["connect", "remote", "hash", "120000"]));
        let (args, upgrade_timeout) = launch_request(true, "remote", "hash");
        assert_eq!(
            args,
            json!(["upgrade", "remote", "hash", "120000", "30000"])
        );
        assert_eq!(upgrade_timeout, connect_timeout + SSH_UPGRADE_DRAIN_WAIT_MS);
    }

    #[test]
    fn environment_connect_requires_pinned_runtime_and_trust() -> Result<(), String> {
        let fingerprint = format!("SHA256:{}", "a".repeat(43));
        let record = json!({
            "environmentId": "12345678-1234-4234-8234-123456789abc",
            "legacyConnectionIds": ["abcdefab-1234-4234-8234-123456789abc"],
            "label": "Remote", "target": "user@host", "desired": "enabled",
            "runtime": {"hash": "a".repeat(64)},
            "trust": {"state": "pinned", "hostKeyFingerprint": fingerprint}
        });
        let (payload, hash) = environment_connect_payload(&record, false)?;
        assert_ne!(
            payload["connection"]["id"],
            record["legacyConnectionIds"][0]
        );
        assert_eq!(
            environment_remote_connection_id(&record)?,
            "abcdefab-1234-4234-8234-123456789abc"
        );
        let mut no_legacy = record.clone();
        no_legacy["legacyConnectionIds"] = json!([]);
        assert_eq!(
            environment_remote_connection_id(&no_legacy)?,
            "12345678-1234-4234-8234-123456789abc"
        );
        assert_eq!(payload["issuePairingCredential"], false);

        // A published release stays usable after this app updates; anything
        // else the record pins has to match what this build brings.
        let release = Release::new("2.0.0")?;
        let mut pinned = parse_connect_payload(&payload).map_err(|error| error.message())?;
        assert!(pinned_release(&pinned).is_none());
        pinned.expected_runtime_hash = Some(release.runtime_hash());
        assert!(pinned_release(&pinned).is_none());
        pinned.expected_app_version = Some("2.0.0".to_owned());
        assert_eq!(pinned_release(&pinned), Some(release));
        pinned.expected_app_version = Some("2.0.1".to_owned());
        assert!(pinned_release(&pinned).is_none());

        assert!(require_runtime_hash(Some(&hash), &hash).is_ok());
        assert!(require_runtime_hash(Some(&hash), &"b".repeat(64)).is_err());
        assert!(require_runtime_hash(None, &hash).is_ok());
        for (field, value) in [
            ("credentialRef", json!("invalid:reference")),
            ("runtime", json!({"hash": "invalid"})),
            ("trust", json!({"state": "unknown"})),
            ("desired", json!("disabled")),
            ("environmentId", json!("invalid")),
            ("legacyConnectionIds", json!(["invalid"])),
        ] {
            let mut invalid = record.clone();
            invalid[field] = value;
            assert!(environment_connect_payload(&invalid, false).is_err());
        }
        Ok(())
    }

    #[test]
    fn staged_linux_hostds_validate_manifest_and_pin_binary_content() -> Result<(), String> {
        let temp = tempfile::tempdir().map_err(|e| e.to_string())?;
        let wsl = temp.path().join("wsl-helpers");
        let root = temp.path().join("hostd");
        let flag = AtomicBool::new(false);
        let cancel = Cancellation::with_flag(&flag);
        assert!(staged_linux_hostds(&wsl, &cancel)?.is_empty());
        fs::create_dir_all(&root).map_err(|e| e.to_string())?;
        assert!(staged_linux_hostds(&wsl, &cancel)?.is_empty());
        let manifest = root.join("manifest.json");
        let write_manifest = |targets: Value| {
            fs::write(
                &manifest,
                json!({
                    "helper": "poracode-hostd",
                    "protocolVersion": 1,
                    "clientProtocolVersion": 1,
                    "targets": targets,
                })
                .to_string(),
            )
            .map_err(|e| e.to_string())
        };
        write_manifest(json!(["win32-x64"]))?;
        assert!(staged_linux_hostds(&wsl, &cancel)?.is_empty());
        write_manifest(json!(["linux-x64", "linux-x64"]))?;
        assert!(staged_linux_hostds(&wsl, &cancel).is_err());
        write_manifest(json!(["linux-x64"]))?;
        assert!(staged_linux_hostds(&wsl, &cancel).is_err());
        write_manifest(json!(["linux-x64", "linux-arm64"]))?;
        for target in ["linux-x64", "linux-arm64"] {
            let dir = root.join(target);
            fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let mut bytes = [0u8; 64];
            bytes[..7].copy_from_slice(b"\x7fELF\x02\x01\x01");
            bytes[18] = if target == "linux-x64" { 62 } else { 183 };
            fs::write(dir.join("poracode-hostd"), bytes).map_err(|e| e.to_string())?;
        }
        let hosts = staged_linux_hostds(&wsl, &cancel)?;
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[0]["path"], "hostd/linux-arm64/poracode-hostd");
        assert_eq!(hosts[1]["path"], "hostd/linux-x64/poracode-hostd");
        let binary = root.join("linux-x64").join("poracode-hostd");
        let mut bytes = fs::read(&binary).map_err(|e| e.to_string())?;
        bytes[63] = 1;
        fs::write(binary, bytes).map_err(|e| e.to_string())?;
        let changed = staged_linux_hostds(&wsl, &cancel)?;
        assert_ne!(hosts[1]["sha256"], changed[1]["sha256"]);
        write_manifest(json!([42]))?;
        assert!(staged_linux_hostds(&wsl, &cancel).is_err());
        fs::write(&manifest, b"{}").map_err(|e| e.to_string())?;
        assert!(staged_linux_hostds(&wsl, &cancel).is_err());
        Ok(())
    }

    #[test]
    fn parses_ssh_config_hosts_and_ignores_wildcards_and_comments() {
        let cfg = "Host *.internal\n  User dev\nHost build staging # environments\nHost -bad ?wild\nHost build\n";
        let hosts = parse_ssh_config_hosts(cfg);
        assert_eq!(
            hosts,
            vec![json!({"alias": "build"}), json!({"alias": "staging"})]
        );
    }

    #[test]
    fn parses_launch_outcomes_and_refusals() -> Result<(), String> {
        let ready = parse_remote_launch_outcome(
            "Welcome banner\n{\"poracodeLaunchProtocol\":1,\"outcome\":\"ready\",\"remotePort\":49152,\"reused\":false,\"ownerRuntimeHash\":\"abc123\",\"ownerAppVersion\":\"2.0.0\",\"ownerProtocolVersion\":17}\n",
        )
        .map_err(|e| format!("{e:?}"))?;
        assert_eq!(ready.remote_port, 49152);
        assert_eq!(ready.owner_runtime_hash, "abc123");

        let refused = parse_remote_launch_outcome(
            "{\"poracodeLaunchProtocol\":1,\"outcome\":\"refused\",\"code\":\"owner-incompatible\",\"ownerAppVersion\":\"0.0.1\",\"ownerProtocolVersion\":99}\n",
        );
        match refused {
            Err(EnvError::BootstrapRefused {
                code,
                owner_app_version,
                owner_protocol_version,
                ..
            }) => {
                assert_eq!(code, "owner-incompatible");
                assert_eq!(owner_app_version.as_deref(), Some("0.0.1"));
                assert_eq!(owner_protocol_version, Some(99));
            }
            _ => return Err("Expected BootstrapRefused".into()),
        }
        Ok(())
    }

    #[test]
    fn parses_pairing_credential_from_hash_and_hash_route() -> Result<(), String> {
        let direct = parse_pairing_credential(
            "banner\n{\"pairingUrl\":\"http://127.0.0.1:49152/#token=tok_123\"}\n",
        )
        .map_err(|e| format!("{e:?}"))?;
        assert_eq!(direct, "tok_123");

        let hash_route = parse_pairing_credential(
            "{\"pairingUrl\":\"http://127.0.0.1:49152/#/pair?token=tok_456\"}\n",
        )
        .map_err(|e| format!("{e:?}"))?;
        assert_eq!(hash_route, "tok_456");
        Ok(())
    }

    #[test]
    fn managed_ssh_service_discovers_hosts_and_cancels_on_shutdown() -> Result<(), String> {
        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        let ssh_cfg = dir.path().join("ssh_config");
        fs::write(
            &ssh_cfg,
            "Host alpha beta\n  HostName 10.0.0.1\nHost *.skip\n",
        )
        .map_err(|e| e.to_string())?;

        let service = ManagedSshService::new();
        let Err(unconfigured_discover_err) = service.discover_hosts() else {
            return Err("discover_hosts before configure should fail".to_owned());
        };
        assert!(
            unconfigured_discover_err.contains("not configured"),
            "unexpected err: {unconfigured_discover_err}"
        );
        let Err(unconfigured_connect_err) = service.connect(json!({
            "connection": {
                "id": "1a2f655a-e274-4213-9a2b-029f29062fd7",
                "target": "user@host"
            }
        })) else {
            return Err("connect before configure should fail".to_owned());
        };
        assert!(
            unconfigured_connect_err.contains("not configured"),
            "unexpected err: {unconfigured_connect_err}"
        );

        service.configure_from_assets(
            dir.path(),
            &dir.path().join("supervisor.cjs"),
            &dir.path().join("wsl"),
            None,
            None,
            &json!({
                "agentPluginsDir": dir.path().join("agent-plugins"),
                "sshConfigFile": ssh_cfg,
            }),
        )?;

        let hosts = service.discover_hosts()?;
        assert_eq!(hosts, json!([{"alias": "alpha"}, {"alias": "beta"}]));
        service.disconnect("unknown-connection")?;

        // Active pre-connecting connect op is cancelled by disconnect(connection_id).
        let (active_cancel, _active_guard) =
            service.register_operation(Some("1a2f655a-e274-4213-9a2b-029f29062fd7".to_owned()))?;
        let (other_cancel, _other_guard) =
            service.register_operation(Some("2b3e766b-f385-4324-ab3c-130a3a173fe8".to_owned()))?;
        service.disconnect("1a2f655a-e274-4213-9a2b-029f29062fd7")?;
        assert!(active_cancel.load(Ordering::Relaxed));
        assert!(!other_cancel.load(Ordering::Relaxed));
        drop(_active_guard);
        drop(_other_guard);

        service.begin_shutdown();
        let Err(discover_shutdown_err) = service.discover_hosts() else {
            return Err("discover_hosts after shutdown should fail".to_owned());
        };
        assert!(
            discover_shutdown_err.contains("shutting down"),
            "unexpected error: {discover_shutdown_err}"
        );
        let Err(err) = service.connect(json!({
            "connection": {
                "id": "1a2f655a-e274-4213-9a2b-029f29062fd7",
                "target": "user@host"
            }
        })) else {
            return Err("connect after shutdown should fail".to_owned());
        };
        assert!(err.contains("shutting down"), "unexpected error: {err}");
        service.clean_shutdown();
        Ok(())
    }

    #[test]
    fn read_runtime_build_manifests_accepts_v6_and_rejects_v5_or_retired_claude_probe()
    -> Result<(), String> {
        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        let main_bundle_dir = dir.path();
        let source_hash = "d".repeat(64);
        let file_hash = "b".repeat(64);
        let write_entry = |file_name: &str, version: u64, entry: &str, code_file: &str| {
            let format = if code_file.ends_with(".mjs") {
                "module"
            } else {
                "commonjs"
            };
            fs::write(
                main_bundle_dir.join(file_name),
                json!({
                    "version": version,
                    "entry": entry,
                    "sourceHash": source_hash,
                    "captureProtocolVersion": 1,
                    "settingsServiceVersion": 0,
                    "files": [{
                        "path": code_file,
                        "format": format,
                        "bytes": 1,
                        "sha256": file_hash,
                    }],
                    "dependencies": [],
                    "resources": [],
                })
                .to_string(),
            )
            .map_err(|e| e.to_string())
        };

        write_entry(
            "server.ssh-runtime-manifest.json",
            6,
            "server",
            "server.cjs",
        )?;
        write_entry(
            "sidecarEntry.ssh-runtime-manifest.json",
            6,
            "sidecarEntry",
            "sidecarEntry.cjs",
        )?;
        write_entry(
            "cursorSdkWorker.ssh-runtime-manifest.json",
            6,
            "cursorSdkWorker",
            "cursorSdkWorker.mjs",
        )?;
        let parsed = read_runtime_build_manifests(main_bundle_dir)?;
        assert_eq!(parsed.source_hash, source_hash);

        // Pre-upgrade v5 manifests must be rejected before cache/staging effects.
        write_entry(
            "server.ssh-runtime-manifest.json",
            5,
            "server",
            "server.cjs",
        )?;
        let err = match read_runtime_build_manifests(main_bundle_dir) {
            Ok(_) => return Err("v5 manifest must be rejected".to_owned()),
            Err(err) => err,
        };
        assert!(err.contains("differs"), "unexpected error: {err}");

        // Retired claudeSdkProbeWorker entry declared inside a required manifest must be rejected.
        write_entry(
            "server.ssh-runtime-manifest.json",
            6,
            "claudeSdkProbeWorker",
            "claudeSdkProbeWorker.mjs",
        )?;
        let retired_err = match read_runtime_build_manifests(main_bundle_dir) {
            Ok(_) => return Err("claudeSdkProbeWorker entry must be rejected".to_owned()),
            Err(err) => err,
        };
        assert!(
            retired_err.contains("differs"),
            "unexpected error: {retired_err}"
        );
        Ok(())
    }
}
