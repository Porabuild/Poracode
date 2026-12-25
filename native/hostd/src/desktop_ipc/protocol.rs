//! Wire protocol, framed transport, and bidirectional native-request correlation
//! for the Electron main <-> `poracode-hostd` desktop IPC channel.
//!
//! Wire format uses `poracode_framing`:
//! `[u32 BE payload_len][u8 frame_kind=0x01][UTF-8 JSON payload]`, capped at
//! [`FRAMED_IPC_MAX_FRAME_BYTES`] (16 MiB).
//!
//! Every connection performs an initial hello handshake matching
//! `src/shared/ipc/transport/framedIpcTransport.ts`:
//! `{"kind":"hello","protocolVersion":1,"role":"...","token":"..."}`.
//! After the handshake, requests and outbound envelopes use
//! [`BACKEND_HOST_PROTOCOL_VERSION`] (currently 19, tracking
//! `CLIENT_HOST_HOP_VERSION` in `src/shared/clientHostHop.ts`).

use crate::socket::PrivateClone as _;
use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::hint::black_box;
use std::io::{self, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
#[cfg(unix)]
use std::os::unix::io::OwnedFd;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use poracode_framing::{
    FRAME_KIND_PTY_OUTPUT, Frame, FrameDecoder, FrameError, FrameLimit, encode_json_frame,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::desktop_ipc::db_rpc::is_backend_database_wire_procedure;
use crate::desktop_ipc::service_rpc::is_backend_service_procedure;

/// Current desktop/backend-host IPC protocol version.
///
/// Mirrors `BACKEND_HOST_PROTOCOL_VERSION` (`CLIENT_HOST_HOP_VERSION`) in
/// `src/shared/backendHostProtocol.ts` / `src/shared/clientHostHop.ts` (19 in
/// the current tree; bumped from 17 -> 18 -> 19).
pub const BACKEND_HOST_PROTOCOL_VERSION: u32 = 19;

/// Delegated local-control grant protocol version (`src/shared/desktopHostControl.ts`).
pub const DESKTOP_HOST_CONTROL_VERSION: u32 = 1;

/// Framing-layer hello protocol version (`src/shared/ipc/transport/framedIpcTransport.ts`).
pub const FRAMED_IPC_PROTOCOL_VERSION: u32 = crate::framed_ipc::FRAMED_IPC_PROTOCOL_VERSION;

/// Maximum JSON payload bytes accepted or produced (16 MiB).
pub const FRAMED_IPC_MAX_FRAME_BYTES: usize = crate::framed_ipc::FRAMED_IPC_MAX_FRAME_BYTES;

/// Framing hello role `"host"` (used by `FramedIpcTransport` in `framedChild.ts`).
pub const FRAMED_IPC_ROLE_HOST: &str = crate::framed_ipc::FRAMED_IPC_ROLE_HOST;

/// Framing hello role `"main"` (supported for direct desktop-main connections).
pub const FRAMED_IPC_ROLE_MAIN: &str = "main";

/// Framing hello role `"supervisor"` (sent by the child side when talking to `FramedIpcTransport`).
pub const FRAMED_IPC_ROLE_SUPERVISOR: &str = crate::framed_ipc::FRAMED_IPC_ROLE_SUPERVISOR;

/// Default timeout for outbound `native-request` calls (60 seconds).
pub const DEFAULT_NATIVE_REQUEST_TIMEOUT_MS: u64 = 60_000;

const FRAME_LIMIT: FrameLimit = FrameLimit::new(FRAMED_IPC_MAX_FRAME_BYTES);
const IO_THREAD_STACK_BYTES: usize = 512 * 1024;
const READ_POLL: Duration = Duration::from_millis(50);
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_PROFILE_NAMESPACE_BYTES: usize = 4096;
const HOST_V1_SUFFIX: &str = ".host-v1";
const DATA_FENCE_SUFFIX: &str = ".host-data.sqlite";
const OWNER_JSON_SUFFIX: &str = ".host-owner.json";

/// Operations valid inside a `BackendNativeRequest`.
pub const BACKEND_NATIVE_REQUEST_OPERATIONS: [&str; 18] = [
    "cross-host-thread-read",
    "agent-vision",
    "dispatch-thread-command",
    "thread-transfer",
    "memory-sync",
    "experiment-workflow",
    "local-ports",
    "provider-login",
    "open-thread",
    "notify-user",
    "check-for-update",
    "install-update",
    "browser-state",
    "browser-command",
    "browser-input",
    "browser-watch-start",
    "browser-watch-stop",
    "browser-refresh",
];

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Constant-time token comparison matching `crate::framed_ipc::session_tokens_match`.
pub fn session_tokens_match(expected: &str, presented: &str) -> bool {
    let expected = expected.as_bytes();
    let presented = presented.as_bytes();
    let mut difference = u8::from(expected.len() != presented.len());
    let length = expected.len().max(presented.len());
    for index in 0..length {
        let left = expected.get(index).copied().unwrap_or(0);
        let right = presented.get(index).copied().unwrap_or(0);
        difference |= left ^ right;
    }
    black_box(difference) == 0
}

/// First frame exchanged on every desktop IPC connection.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopIpcHello {
    pub kind: String,
    pub protocol_version: u32,
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
}

impl DesktopIpcHello {
    /// Construct a hello frame for the given role and optional token.
    pub fn new(role: impl Into<String>, token: Option<String>) -> Self {
        Self {
            kind: "hello".to_owned(),
            protocol_version: FRAMED_IPC_PROTOCOL_VERSION,
            role: role.into(),
            token,
        }
    }
}

/// Handshake policy for an accepted desktop IPC connection.
#[derive(Clone, Debug)]
pub struct DesktopHandshakeConfig {
    /// Framing-layer hello version (defaults to [`FRAMED_IPC_PROTOCOL_VERSION`] = 1).
    pub protocol_version: u32,
    /// Role advertised in this side's hello frame.
    ///
    /// Both `child_pipe()` (Unix `--fd3`) and `tcp_server()` (Windows loopback TCP)
    /// advertise `"supervisor"` so Electron main's `FramedIpcTransport({ role: "host" })`
    /// completes the handshake identically across transports.
    pub local_role: String,
    /// Peer roles accepted in the incoming hello frame.
    pub accepted_peer_roles: Vec<String>,
    /// Optional shared secret the peer must present in its hello frame.
    pub expected_token: Option<String>,
}

impl DesktopHandshakeConfig {
    /// Preset for an inherited duplex pipe from Electron main's `launchFramedChild`
    /// + `childChannel` (`FramedIpcTransport({ role: "host" })`).
    pub fn child_pipe() -> Self {
        Self {
            protocol_version: FRAMED_IPC_PROTOCOL_VERSION,
            local_role: FRAMED_IPC_ROLE_SUPERVISOR.to_owned(),
            accepted_peer_roles: vec![
                FRAMED_IPC_ROLE_HOST.to_owned(),
                FRAMED_IPC_ROLE_MAIN.to_owned(),
            ],
            expected_token: None,
        }
    }

    /// Preset for a loopback TCP listener requiring a shared session token.
    ///
    /// Advertises `"supervisor"` to match Electron main's
    /// `TcpDesktopReadyChannel` / `FramedIpcTransport({ role: "host", token })`.
    pub fn tcp_server(expected_token: impl Into<String>) -> Self {
        Self {
            protocol_version: FRAMED_IPC_PROTOCOL_VERSION,
            local_role: FRAMED_IPC_ROLE_SUPERVISOR.to_owned(),
            accepted_peer_roles: vec![
                FRAMED_IPC_ROLE_HOST.to_owned(),
                FRAMED_IPC_ROLE_MAIN.to_owned(),
            ],
            expected_token: Some(expected_token.into()),
        }
    }

    /// Override the role sent in this side's hello frame.
    pub fn with_local_role(mut self, role: impl Into<String>) -> Self {
        self.local_role = role.into();
        self
    }

    /// Override the accepted peer roles.
    pub fn with_accepted_peer_roles(mut self, roles: Vec<String>) -> Self {
        self.accepted_peer_roles = roles;
        self
    }

    fn validate_peer_hello(&self, value: &Value) -> Result<DesktopIpcHello, DesktopIpcError> {
        let hello: DesktopIpcHello = serde_json::from_value(value.clone())
            .map_err(|_| DesktopIpcError::Handshake("malformed hello".to_owned()))?;
        if hello.kind != "hello" {
            return Err(DesktopIpcError::Handshake("malformed hello".to_owned()));
        }
        if hello.protocol_version != self.protocol_version {
            return Err(DesktopIpcError::Handshake(format!(
                "framed IPC protocol version mismatch: peer {}, local {}",
                hello.protocol_version, self.protocol_version
            )));
        }
        if !self
            .accepted_peer_roles
            .iter()
            .any(|allowed| allowed == &hello.role)
        {
            return Err(DesktopIpcError::Handshake(format!(
                "framed IPC role mismatch: peer {}, expected one of {:?}",
                hello.role, self.accepted_peer_roles
            )));
        }
        if let Some(expected) = self.expected_token.as_deref() {
            let presented = hello.token.as_deref().ok_or_else(|| {
                DesktopIpcError::Handshake("missing session token in hello".to_owned())
            })?;
            if !session_tokens_match(expected, presented) {
                return Err(DesktopIpcError::Handshake(
                    "invalid session token in hello".to_owned(),
                ));
            }
        }
        Ok(hello)
    }
}

fn is_hello_frame(value: &Value) -> bool {
    let integer_version = value
        .get("protocolVersion")
        .is_some_and(|version| version.as_u64().is_some() || version.as_i64().is_some());
    value.get("kind").and_then(Value::as_str) == Some("hello")
        && integer_version
        && value.get("role").and_then(Value::as_str).is_some()
}

/// Errors produced by the desktop IPC protocol or transport layer.
#[derive(Debug)]
pub enum DesktopIpcError {
    Io(io::Error),
    Frame(FrameError),
    Json(serde_json::Error),
    Handshake(String),
    ProtocolVersionMismatch {
        peer_version: Option<u64>,
        expected_version: u32,
    },
    UnsupportedFrameKind(u8),
    InvalidRequest(String),
    Handler(String),
    Closed(String),
}

impl fmt::Display for DesktopIpcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(f, "desktop IPC I/O error: {error}"),
            Self::Frame(error) => write!(f, "desktop IPC frame error: {error}"),
            Self::Json(error) => write!(f, "desktop IPC JSON error: {error}"),
            Self::Handshake(detail) => write!(f, "desktop IPC handshake refused: {detail}"),
            Self::ProtocolVersionMismatch {
                peer_version,
                expected_version,
            } => write!(
                f,
                "desktop IPC protocol version mismatch: peer {peer_version:?}, expected {expected_version}"
            ),
            Self::UnsupportedFrameKind(kind) => {
                write!(f, "desktop IPC frame kind {kind} is not supported")
            }
            Self::InvalidRequest(detail) => write!(f, "invalid desktop IPC request: {detail}"),
            Self::Handler(detail) => write!(f, "desktop IPC handler failed: {detail}"),
            Self::Closed(detail) => write!(f, "desktop IPC channel closed: {detail}"),
        }
    }
}

impl std::error::Error for DesktopIpcError {}

impl From<io::Error> for DesktopIpcError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl From<FrameError> for DesktopIpcError {
    fn from(error: FrameError) -> Self {
        Self::Frame(error)
    }
}

impl From<serde_json::Error> for DesktopIpcError {
    fn from(error: serde_json::Error) -> Self {
        Self::Json(error)
    }
}

/// Delegated desktop-host control grant sent inside `initialize.desktop.localControl`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopHostControlGrant {
    pub version: u32,
    pub profile_namespace: String,
    pub owner_generation: String,
}

/// Inner acknowledgement returned on `initialize`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopHostControlAckInner {
    pub version: u32,
    pub owner_generation: String,
}

/// Acknowledgement returned as the `initialize` reply payload when `localControl` is supplied.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopHostControlAck {
    pub local_control: DesktopHostControlAckInner,
}

/// Host root paths derived from a `profileNamespace`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HostRootPaths {
    pub data_root: PathBuf,
    pub data_fence_path: PathBuf,
    pub owner_json_path: PathBuf,
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(component.as_os_str());
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn paths_match(left: &Path, right: &Path) -> bool {
    if normalize_lexical(left) == normalize_lexical(right) {
        return true;
    }
    if let (Ok(canon_left), Ok(canon_right)) =
        (std::fs::canonicalize(left), std::fs::canonicalize(right))
    {
        return canon_left == canon_right;
    }
    false
}

/// Resolve `<profileNamespace>.host-v1`, `.host-data.sqlite`, and `.host-owner.json`.
pub fn resolve_host_root_paths(profile_namespace: &str) -> HostRootPaths {
    HostRootPaths {
        data_root: PathBuf::from(format!("{profile_namespace}{HOST_V1_SUFFIX}")),
        data_fence_path: PathBuf::from(format!("{profile_namespace}{DATA_FENCE_SUFFIX}")),
        owner_json_path: PathBuf::from(format!("{profile_namespace}{OWNER_JSON_SUFFIX}")),
    }
}

/// Verify a `DesktopHostControlGrant` against the backend's `baseDir`,
/// `dataFencePath`, and (when present) `<profileNamespace>.host-owner.json`.
///
/// Mirrors `validateDesktopControlGrant` in
/// `src/backend/ownership/delegatedHostControl.ts`.
pub fn verify_desktop_host_control_grant(
    grant: &DesktopHostControlGrant,
    data_root: &Path,
    data_fence_path: Option<&Path>,
    expected_owner_pid: Option<u32>,
) -> Result<DesktopHostControlAck, String> {
    if grant.version != DESKTOP_HOST_CONTROL_VERSION {
        return Err(format!(
            "Unsupported desktop host control grant version: {} (expected {DESKTOP_HOST_CONTROL_VERSION}).",
            grant.version
        ));
    }
    if grant.profile_namespace.is_empty()
        || grant.profile_namespace.len() > MAX_PROFILE_NAMESPACE_BYTES
    {
        return Err("Desktop host control grant profileNamespace is invalid.".to_owned());
    }
    if Uuid::parse_str(&grant.owner_generation).is_err() {
        return Err("Desktop host control grant ownerGeneration must be a UUID.".to_owned());
    }
    let paths = resolve_host_root_paths(&grant.profile_namespace);
    let Some(fence_path) = data_fence_path else {
        return Err(
            "Desktop control delegation requires a dataFencePath matching the profile namespace."
                .to_owned(),
        );
    };
    if !paths_match(&paths.data_root, data_root) || !paths_match(&paths.data_fence_path, fence_path)
    {
        return Err(
            "Desktop control delegation does not match the backend's exact data root and fence."
                .to_owned(),
        );
    }

    let owner_bytes = std::fs::read(&paths.owner_json_path).map_err(|_| {
        "The desktop control delegation no longer belongs to the active owner generation."
            .to_owned()
    })?;
    let owner: Value = serde_json::from_slice(&owner_bytes)
        .map_err(|_| "The desktop control delegation owner metadata is malformed.".to_owned())?;
    let generation_matches =
        owner.get("generation").and_then(Value::as_str) == Some(grant.owner_generation.as_str());
    let kind_is_desktop = owner.get("kind").and_then(Value::as_str) == Some("desktop");
    let phase_not_stopped = owner.get("phase").and_then(Value::as_str) != Some("stopped");
    let pid_matches = match expected_owner_pid {
        Some(expected_pid) => {
            owner.get("pid").and_then(Value::as_u64) == Some(u64::from(expected_pid))
        }
        None => true,
    };
    if !generation_matches || !kind_is_desktop || !phase_not_stopped || !pid_matches {
        return Err(
            "The desktop control delegation no longer belongs to the active owner generation."
                .to_owned(),
        );
    }

    Ok(DesktopHostControlAck {
        local_control: DesktopHostControlAckInner {
            version: DESKTOP_HOST_CONTROL_VERSION,
            owner_generation: grant.owner_generation.clone(),
        },
    })
}

/// Supervisor initialization fields inside `BackendHostInitializePayload`.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SupervisorInitConfig {
    pub app_version: String,
    pub is_dev: bool,
    pub supervisor_path: String,
    pub wsl_helpers_dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundled_skills_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundled_plugins_dir: Option<String>,
    pub secret_storage_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefer_ui_responsiveness: Option<bool>,
}

/// Computer Use configuration passed in [`DesktopInitConfig`].
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseInitConfig {
    pub helper_root_dir: String,
    pub state_dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locked_use_resources_dir: Option<String>,
}

/// Optional desktop-specific initialization fields inside `BackendHostInitializePayload`.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopInitConfig {
    pub channel: String,
    pub settings_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_control: Option<DesktopHostControlGrant>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dev_server_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_fence_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment_assets: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_capabilities: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub computer_use: Option<ComputerUseInitConfig>,
}

/// Payload of the `initialize` request.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendHostInitializePayload {
    pub base_dir: String,
    pub db_path: String,
    pub supervisor: SupervisorInitConfig,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desktop: Option<DesktopInitConfig>,
}

/// Payload of `call-supervisor`.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SupervisorRequest {
    pub id: String,
    #[serde(rename = "type")]
    pub type_: String,
    pub payload: Value,
}

/// Payload of `call-database`.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendDatabaseCall {
    pub name: String,
    pub payload: Value,
}

/// Payload of `revert-checkpoint` (`payload.payload`).
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevertCheckpointHostCall {
    pub thread_id: String,
    pub checkpoint_item_id: String,
    pub operation_key: String,
}

/// Payload of `call-service`.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendServiceCall {
    pub name: String,
    pub payload: Value,
}

/// Payload of `resolve-native-request`.
#[derive(Clone, Debug, PartialEq)]
pub struct ResolveNativeRequestPayload {
    pub request_id: String,
    pub outcome: Result<Value, String>,
}

impl ResolveNativeRequestPayload {
    /// Parse from raw JSON matching `{ requestId, ok: true, data }` or `{ requestId, ok: false, error }`.
    pub fn from_value(value: &Value) -> Result<Self, DesktopIpcError> {
        let obj = value.as_object().ok_or_else(|| {
            DesktopIpcError::InvalidRequest(
                "resolve-native-request payload must be an object".into(),
            )
        })?;
        let request_id = obj
            .get("requestId")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                DesktopIpcError::InvalidRequest(
                    "resolve-native-request payload.requestId must be a string".into(),
                )
            })?
            .to_owned();
        let ok = obj.get("ok").and_then(Value::as_bool).ok_or_else(|| {
            DesktopIpcError::InvalidRequest(
                "resolve-native-request payload.ok must be a boolean".into(),
            )
        })?;
        let outcome = if ok {
            Ok(obj.get("data").cloned().unwrap_or(Value::Null))
        } else {
            let error = obj
                .get("error")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    DesktopIpcError::InvalidRequest(
                        "resolve-native-request payload.error must be a string when ok is false"
                            .into(),
                    )
                })?
                .to_owned();
            Err(error)
        };
        Ok(Self {
            request_id,
            outcome,
        })
    }

    /// Convert to wire JSON.
    pub fn to_value(&self) -> Value {
        match &self.outcome {
            Ok(data) => json!({
                "requestId": self.request_id,
                "ok": true,
                "data": data,
            }),
            Err(error) => json!({
                "requestId": self.request_id,
                "ok": false,
                "error": error,
            }),
        }
    }
}

/// Browser mirror event forwarded from main -> backend via `browser-event`.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum BackendBrowserEvent {
    #[serde(rename_all = "camelCase")]
    Frame {
        tab_id: String,
        data: String,
        metadata: Value,
    },
    #[serde(rename_all = "camelCase")]
    State { state: Value },
    #[serde(rename_all = "camelCase")]
    Status { status: Value },
}

/// Typed inbound request from Electron main (`BackendHostRequest` in `backendHostProtocol.ts`).
#[derive(Clone, Debug, PartialEq)]
#[allow(clippy::large_enum_variant)]
pub enum BackendHostRequest {
    Initialize {
        id: String,
        payload: BackendHostInitializePayload,
    },
    StartSupervisor {
        id: String,
        extra_env: BTreeMap<String, String>,
    },
    RestartSupervisor {
        id: String,
        extra_env: BTreeMap<String, String>,
    },
    CallSupervisor {
        id: String,
        payload: SupervisorRequest,
    },
    CallDatabase {
        id: String,
        call: BackendDatabaseCall,
    },
    RevertCheckpoint {
        id: String,
        payload: RevertCheckpointHostCall,
    },
    CallService {
        id: String,
        call: BackendServiceCall,
    },
    ResolveNativeRequest {
        id: String,
        payload: ResolveNativeRequestPayload,
    },
    BrowserEvent {
        id: String,
        event: BackendBrowserEvent,
    },
    Dispose {
        id: String,
    },
}

impl BackendHostRequest {
    /// Request correlation id.
    pub fn id(&self) -> &str {
        match self {
            Self::Initialize { id, .. }
            | Self::StartSupervisor { id, .. }
            | Self::RestartSupervisor { id, .. }
            | Self::CallSupervisor { id, .. }
            | Self::CallDatabase { id, .. }
            | Self::RevertCheckpoint { id, .. }
            | Self::CallService { id, .. }
            | Self::ResolveNativeRequest { id, .. }
            | Self::BrowserEvent { id, .. }
            | Self::Dispose { id } => id,
        }
    }

    /// Wire operation name.
    pub fn operation_name(&self) -> &'static str {
        match self {
            Self::Initialize { .. } => "initialize",
            Self::StartSupervisor { .. } => "start-supervisor",
            Self::RestartSupervisor { .. } => "restart-supervisor",
            Self::CallSupervisor { .. } => "call-supervisor",
            Self::CallDatabase { .. } => "call-database",
            Self::RevertCheckpoint { .. } => "revert-checkpoint",
            Self::CallService { .. } => "call-service",
            Self::ResolveNativeRequest { .. } => "resolve-native-request",
            Self::BrowserEvent { .. } => "browser-event",
            Self::Dispose { .. } => "dispose",
        }
    }

    /// Validate and parse a raw JSON request envelope.
    pub fn parse(value: &Value) -> Result<Self, DesktopIpcError> {
        let obj = value.as_object().ok_or_else(|| {
            DesktopIpcError::InvalidRequest("request must be a JSON object".into())
        })?;
        let peer_version = obj.get("version").and_then(Value::as_u64);
        if peer_version != Some(u64::from(BACKEND_HOST_PROTOCOL_VERSION)) {
            return Err(DesktopIpcError::ProtocolVersionMismatch {
                peer_version,
                expected_version: BACKEND_HOST_PROTOCOL_VERSION,
            });
        }
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| DesktopIpcError::InvalidRequest("request.id must be a string".into()))?
            .to_owned();
        let operation = obj
            .get("operation")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                DesktopIpcError::InvalidRequest("request.operation must be a string".into())
            })?;
        let payload = obj
            .get("payload")
            .ok_or_else(|| DesktopIpcError::InvalidRequest("request.payload is required".into()))?;
        if !payload.is_object() {
            return Err(DesktopIpcError::InvalidRequest(
                "request.payload must be an object".into(),
            ));
        }

        match operation {
            "initialize" => {
                let parsed: BackendHostInitializePayload = serde_json::from_value(payload.clone())
                    .map_err(|error| {
                        DesktopIpcError::InvalidRequest(format!(
                            "invalid initialize payload: {error}"
                        ))
                    })?;
                Ok(Self::Initialize {
                    id,
                    payload: parsed,
                })
            }
            "start-supervisor" => {
                let extra_env = parse_extra_env(payload)?;
                Ok(Self::StartSupervisor { id, extra_env })
            }
            "restart-supervisor" => {
                let extra_env = parse_extra_env(payload)?;
                Ok(Self::RestartSupervisor { id, extra_env })
            }
            "call-supervisor" => {
                let supervisor_obj = payload.as_object().ok_or_else(|| {
                    DesktopIpcError::InvalidRequest(
                        "call-supervisor payload must be an object".into(),
                    )
                })?;
                if !supervisor_obj.contains_key("payload") {
                    return Err(DesktopIpcError::InvalidRequest(
                        "call-supervisor payload.payload is required".into(),
                    ));
                }
                let parsed: SupervisorRequest =
                    serde_json::from_value(payload.clone()).map_err(|error| {
                        DesktopIpcError::InvalidRequest(format!(
                            "invalid call-supervisor payload: {error}"
                        ))
                    })?;
                Ok(Self::CallSupervisor {
                    id,
                    payload: parsed,
                })
            }
            "call-database" => {
                let call_obj = payload.as_object().ok_or_else(|| {
                    DesktopIpcError::InvalidRequest(
                        "call-database payload must be an object".into(),
                    )
                })?;
                let name = call_obj
                    .get("name")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        DesktopIpcError::InvalidRequest(
                            "call-database payload.name must be a string".into(),
                        )
                    })?;
                if !is_backend_database_wire_procedure(name) {
                    return Err(DesktopIpcError::InvalidRequest(format!(
                        "unsupported database procedure: {name}"
                    )));
                }
                let inner_payload = call_obj.get("payload").cloned().ok_or_else(|| {
                    DesktopIpcError::InvalidRequest(
                        "call-database payload.payload is required".into(),
                    )
                })?;
                Ok(Self::CallDatabase {
                    id,
                    call: BackendDatabaseCall {
                        name: name.to_owned(),
                        payload: inner_payload,
                    },
                })
            }
            "revert-checkpoint" => {
                let outer = payload.as_object().ok_or_else(|| {
                    DesktopIpcError::InvalidRequest(
                        "revert-checkpoint payload must be an object".into(),
                    )
                })?;
                if outer.get("name").and_then(Value::as_str) != Some("revertCheckpoint") {
                    return Err(DesktopIpcError::InvalidRequest(
                        "revert-checkpoint payload.name must be \"revertCheckpoint\"".into(),
                    ));
                }
                let inner = outer.get("payload").ok_or_else(|| {
                    DesktopIpcError::InvalidRequest(
                        "revert-checkpoint payload.payload is required".into(),
                    )
                })?;
                let parsed: RevertCheckpointHostCall = serde_json::from_value(inner.clone())
                    .map_err(|error| {
                        DesktopIpcError::InvalidRequest(format!(
                            "invalid revert-checkpoint payload: {error}"
                        ))
                    })?;
                Ok(Self::RevertCheckpoint {
                    id,
                    payload: parsed,
                })
            }
            "call-service" => {
                let call_obj = payload.as_object().ok_or_else(|| {
                    DesktopIpcError::InvalidRequest("call-service payload must be an object".into())
                })?;
                let name = call_obj
                    .get("name")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        DesktopIpcError::InvalidRequest(
                            "call-service payload.name must be a string".into(),
                        )
                    })?;
                if !is_backend_service_procedure(name) {
                    return Err(DesktopIpcError::InvalidRequest(format!(
                        "unsupported service procedure: {name}"
                    )));
                }
                let inner_payload = call_obj.get("payload").cloned().ok_or_else(|| {
                    DesktopIpcError::InvalidRequest(
                        "call-service payload.payload is required".into(),
                    )
                })?;
                Ok(Self::CallService {
                    id,
                    call: BackendServiceCall {
                        name: name.to_owned(),
                        payload: inner_payload,
                    },
                })
            }
            "resolve-native-request" => {
                let parsed = ResolveNativeRequestPayload::from_value(payload)?;
                Ok(Self::ResolveNativeRequest {
                    id,
                    payload: parsed,
                })
            }
            "browser-event" => {
                let parsed: BackendBrowserEvent =
                    serde_json::from_value(payload.clone()).map_err(|error| {
                        DesktopIpcError::InvalidRequest(format!(
                            "invalid browser-event payload: {error}"
                        ))
                    })?;
                Ok(Self::BrowserEvent { id, event: parsed })
            }
            "dispose" => Ok(Self::Dispose { id }),
            other => Err(DesktopIpcError::InvalidRequest(format!(
                "unknown backend host operation: {other}"
            ))),
        }
    }

    /// Serialize back into the wire envelope.
    pub fn to_value(&self) -> Value {
        let payload = match self {
            Self::Initialize { payload, .. } => {
                serde_json::to_value(payload).unwrap_or(Value::Null)
            }
            Self::StartSupervisor { extra_env, .. } | Self::RestartSupervisor { extra_env, .. } => {
                json!({ "extraEnv": extra_env })
            }
            Self::CallSupervisor { payload, .. } => {
                serde_json::to_value(payload).unwrap_or(Value::Null)
            }
            Self::CallDatabase { call, .. } => {
                json!({ "name": call.name, "payload": call.payload })
            }
            Self::RevertCheckpoint { payload, .. } => json!({
                "name": "revertCheckpoint",
                "payload": payload,
            }),
            Self::CallService { call, .. } => {
                json!({ "name": call.name, "payload": call.payload })
            }
            Self::ResolveNativeRequest { payload, .. } => payload.to_value(),
            Self::BrowserEvent { event, .. } => serde_json::to_value(event).unwrap_or(Value::Null),
            Self::Dispose { .. } => json!({}),
        };
        json!({
            "version": BACKEND_HOST_PROTOCOL_VERSION,
            "id": self.id(),
            "operation": self.operation_name(),
            "payload": payload,
        })
    }
}

fn parse_extra_env(payload: &Value) -> Result<BTreeMap<String, String>, DesktopIpcError> {
    let raw = payload
        .get("extraEnv")
        .ok_or_else(|| DesktopIpcError::InvalidRequest("payload.extraEnv is required".into()))?;
    let map = raw.as_object().ok_or_else(|| {
        DesktopIpcError::InvalidRequest("payload.extraEnv must be a string record".into())
    })?;
    let mut env = BTreeMap::new();
    for (key, value) in map {
        let str_val = value.as_str().ok_or_else(|| {
            DesktopIpcError::InvalidRequest(format!("payload.extraEnv[{key}] must be a string"))
        })?;
        env.insert(key.clone(), str_val.to_owned());
    }
    Ok(env)
}

/// One thread's native working-state transition in a coalesced activity batch.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeThreadActivityChange {
    pub thread_id: String,
    pub active: bool,
}

/// Reverse request initiated by the backend host toward Electron main.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendNativeRequest {
    pub operation: String,
    pub payload: Value,
}

impl BackendNativeRequest {
    /// Construct a native request and validate that `operation` is in the protocol union.
    pub fn new(operation: impl Into<String>, payload: Value) -> Result<Self, DesktopIpcError> {
        let operation = operation.into();
        if !BACKEND_NATIVE_REQUEST_OPERATIONS.contains(&operation.as_str()) {
            return Err(DesktopIpcError::InvalidRequest(format!(
                "unknown native request operation: {operation}"
            )));
        }
        Ok(Self { operation, payload })
    }

    /// Return the operation-specific timeout budget in milliseconds.
    pub fn timeout_ms(&self) -> u64 {
        match self.operation.as_str() {
            "thread-transfer" | "experiment-workflow" => 20 * 60_000 + 5_000,
            "memory-sync" | "cross-host-thread-read" => 60_000 + 5_000,
            _ => DEFAULT_NATIVE_REQUEST_TIMEOUT_MS,
        }
    }
}

/// Native event emitted by the backend host toward Electron main.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum BackendNativeEvent {
    DatabaseProjectionChanged,
    #[serde(rename_all = "camelCase")]
    SharedSettingsChanged {
        settings: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        plugin_inventory_changed: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    RemoteAccessPairingChanged {
        info: Value,
    },
    #[serde(rename_all = "camelCase")]
    PrWatchStatus {
        event: Value,
    },
    #[serde(rename_all = "camelCase")]
    PrWatchMerged {
        event: Value,
    },
    #[serde(rename_all = "camelCase")]
    GitStateChanged {
        patch: Value,
    },
    #[serde(rename_all = "camelCase")]
    UserNotification {
        notification: Value,
    },
    #[serde(rename_all = "camelCase")]
    ComputerUseActivity {
        event: Value,
    },
}

/// Optional serialized error details matching `BackendDiagnosticError`.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendDiagnosticError {
    pub name: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stack: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cause: Option<Value>,
}

/// Outbound messages emitted by the backend host to Electron main.
#[derive(Clone, Debug, PartialEq)]
pub enum BackendHostOutboundMessage {
    Reply {
        reply_to: String,
        outcome: Result<Value, String>,
    },
    NativeThreadActivity {
        changes: Vec<NativeThreadActivityChange>,
    },
    SupervisorReset,
    NativeRequest {
        id: String,
        request: BackendNativeRequest,
    },
    NativeEvent {
        event: BackendNativeEvent,
    },
    Error {
        message: String,
        tags: Option<BTreeMap<String, String>>,
        diagnostic: Option<BackendDiagnosticError>,
    },
}

impl BackendHostOutboundMessage {
    /// Construct a successful reply envelope.
    pub fn reply_ok(reply_to: impl Into<String>, data: Value) -> Self {
        Self::Reply {
            reply_to: reply_to.into(),
            outcome: Ok(data),
        }
    }

    /// Construct an error reply envelope.
    pub fn reply_err(reply_to: impl Into<String>, error: impl Into<String>) -> Self {
        Self::Reply {
            reply_to: reply_to.into(),
            outcome: Err(error.into()),
        }
    }

    /// Construct an outbound error notification envelope.
    pub fn error(message: impl Into<String>) -> Self {
        Self::Error {
            message: message.into(),
            tags: None,
            diagnostic: None,
        }
    }

    /// Serialize into the exact JSON shape expected by `isBackendHostOutboundMessage`.
    pub fn to_value(&self) -> Value {
        match self {
            Self::Reply { reply_to, outcome } => match outcome {
                Ok(data) => json!({
                    "version": BACKEND_HOST_PROTOCOL_VERSION,
                    "kind": "reply",
                    "replyTo": reply_to,
                    "ok": true,
                    "data": data,
                }),
                Err(error) => json!({
                    "version": BACKEND_HOST_PROTOCOL_VERSION,
                    "kind": "reply",
                    "replyTo": reply_to,
                    "ok": false,
                    "error": error,
                }),
            },
            Self::NativeThreadActivity { changes } => json!({
                "version": BACKEND_HOST_PROTOCOL_VERSION,
                "kind": "native-thread-activity",
                "changes": changes,
            }),
            Self::SupervisorReset => json!({
                "version": BACKEND_HOST_PROTOCOL_VERSION,
                "kind": "supervisor-reset",
            }),
            Self::NativeRequest { id, request } => json!({
                "version": BACKEND_HOST_PROTOCOL_VERSION,
                "kind": "native-request",
                "id": id,
                "request": request,
            }),
            Self::NativeEvent { event } => json!({
                "version": BACKEND_HOST_PROTOCOL_VERSION,
                "kind": "native-event",
                "event": event,
            }),
            Self::Error {
                message,
                tags,
                diagnostic,
            } => {
                let mut obj = serde_json::Map::new();
                obj.insert("version".to_owned(), json!(BACKEND_HOST_PROTOCOL_VERSION));
                obj.insert("kind".to_owned(), json!("error"));
                obj.insert("message".to_owned(), json!(message));
                if let Some(tags) = tags {
                    obj.insert("tags".to_owned(), json!(tags));
                }
                if let Some(diagnostic) = diagnostic {
                    obj.insert("diagnostic".to_owned(), json!(diagnostic));
                }
                Value::Object(obj)
            }
        }
    }

    /// Parse an outbound message from wire JSON.
    pub fn from_value(value: &Value) -> Result<Self, DesktopIpcError> {
        let obj = value.as_object().ok_or_else(|| {
            DesktopIpcError::InvalidRequest("outbound message must be an object".into())
        })?;
        let peer_version = obj.get("version").and_then(Value::as_u64);
        if peer_version != Some(u64::from(BACKEND_HOST_PROTOCOL_VERSION)) {
            return Err(DesktopIpcError::ProtocolVersionMismatch {
                peer_version,
                expected_version: BACKEND_HOST_PROTOCOL_VERSION,
            });
        }
        let kind = obj.get("kind").and_then(Value::as_str).ok_or_else(|| {
            DesktopIpcError::InvalidRequest("outbound message kind missing".into())
        })?;
        match kind {
            "reply" => {
                let reply_to = obj
                    .get("replyTo")
                    .and_then(Value::as_str)
                    .ok_or_else(|| DesktopIpcError::InvalidRequest("reply.replyTo missing".into()))?
                    .to_owned();
                let ok = obj
                    .get("ok")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| DesktopIpcError::InvalidRequest("reply.ok missing".into()))?;
                let outcome = if ok {
                    Ok(obj.get("data").cloned().unwrap_or(Value::Null))
                } else {
                    let error = obj
                        .get("error")
                        .and_then(Value::as_str)
                        .ok_or_else(|| {
                            DesktopIpcError::InvalidRequest("reply.error missing".into())
                        })?
                        .to_owned();
                    Err(error)
                };
                Ok(Self::Reply { reply_to, outcome })
            }
            "native-thread-activity" => {
                let changes: Vec<NativeThreadActivityChange> =
                    serde_json::from_value(obj.get("changes").cloned().unwrap_or(Value::Null))
                        .map_err(|e| {
                            DesktopIpcError::InvalidRequest(format!(
                                "invalid native-thread-activity: {e}"
                            ))
                        })?;
                Ok(Self::NativeThreadActivity { changes })
            }
            "supervisor-reset" => Ok(Self::SupervisorReset),
            "native-request" => {
                let id = obj
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        DesktopIpcError::InvalidRequest("native-request.id missing".into())
                    })?
                    .to_owned();
                let request: BackendNativeRequest =
                    serde_json::from_value(obj.get("request").cloned().unwrap_or(Value::Null))
                        .map_err(|e| {
                            DesktopIpcError::InvalidRequest(format!("invalid native-request: {e}"))
                        })?;
                if !BACKEND_NATIVE_REQUEST_OPERATIONS.contains(&request.operation.as_str()) {
                    return Err(DesktopIpcError::InvalidRequest(format!(
                        "unknown native-request operation: {}",
                        request.operation
                    )));
                }
                Ok(Self::NativeRequest { id, request })
            }
            "native-event" => {
                let event: BackendNativeEvent =
                    serde_json::from_value(obj.get("event").cloned().unwrap_or(Value::Null))
                        .map_err(|e| {
                            DesktopIpcError::InvalidRequest(format!("invalid native-event: {e}"))
                        })?;
                Ok(Self::NativeEvent { event })
            }
            "error" => {
                let message = obj
                    .get("message")
                    .and_then(Value::as_str)
                    .ok_or_else(|| DesktopIpcError::InvalidRequest("error.message missing".into()))?
                    .to_owned();
                let tags = obj
                    .get("tags")
                    .map(|v| serde_json::from_value::<BTreeMap<String, String>>(v.clone()))
                    .transpose()
                    .map_err(|e| {
                        DesktopIpcError::InvalidRequest(format!("invalid error.tags: {e}"))
                    })?;
                let diagnostic = obj
                    .get("diagnostic")
                    .map(|v| serde_json::from_value::<BackendDiagnosticError>(v.clone()))
                    .transpose()
                    .map_err(|e| {
                        DesktopIpcError::InvalidRequest(format!("invalid error.diagnostic: {e}"))
                    })?;
                Ok(Self::Error {
                    message,
                    tags,
                    diagnostic,
                })
            }
            other => Err(DesktopIpcError::InvalidRequest(format!(
                "unknown outbound message kind: {other}"
            ))),
        }
    }
}

/// Manages bidirectional `native-request` correlation, timeouts, and cancellation.
pub struct NativeRequestManager {
    state: Mutex<NativeRequestState>,
    timeout_override: Option<Duration>,
}

struct NativeRequestState {
    pending: HashMap<String, Sender<Result<Value, String>>>,
    cancelled: Option<String>,
    sender: Option<DesktopIpcSender>,
}

impl Default for NativeRequestManager {
    fn default() -> Self {
        Self::new()
    }
}

impl NativeRequestManager {
    /// Create a new manager with production per-operation timeouts.
    pub fn new() -> Self {
        Self {
            state: Mutex::new(NativeRequestState {
                pending: HashMap::new(),
                cancelled: None,
                sender: None,
            }),
            timeout_override: None,
        }
    }

    /// Create a manager with an explicit timeout override (primarily for tests).
    pub fn with_timeout_override(timeout: Duration) -> Self {
        Self {
            state: Mutex::new(NativeRequestState {
                pending: HashMap::new(),
                cancelled: None,
                sender: None,
            }),
            timeout_override: Some(timeout),
        }
    }

    /// Attach or detach the active outbound IPC sender used by HTTP handlers.
    pub fn set_sender(&self, sender: Option<DesktopIpcSender>) {
        lock_unpoisoned(&self.state).sender = sender;
    }

    /// Send a named native request using the currently attached outbound IPC sender.
    pub fn request_operation(
        &self,
        operation: &str,
        payload: Value,
    ) -> Result<Value, DesktopIpcError> {
        let req = BackendNativeRequest::new(operation, payload)?;
        let sender = lock_unpoisoned(&self.state).sender.clone().ok_or_else(|| {
            DesktopIpcError::Closed("Desktop IPC channel is not attached.".to_owned())
        })?;
        self.request(&sender, req)
    }

    /// Send a `native-request` and block until `resolve-native-request` arrives or times out.
    pub fn request(
        &self,
        sender: &DesktopIpcSender,
        request: BackendNativeRequest,
    ) -> Result<Value, DesktopIpcError> {
        let id = Uuid::new_v4().to_string();
        let timeout = self
            .timeout_override
            .unwrap_or_else(|| Duration::from_millis(request.timeout_ms()));
        let (tx, rx) = mpsc::channel();
        {
            let mut state = lock_unpoisoned(&self.state);
            if let Some(reason) = &state.cancelled {
                return Err(DesktopIpcError::Closed(reason.clone()));
            }
            state.pending.insert(id.clone(), tx);
        }
        let outbound = BackendHostOutboundMessage::NativeRequest {
            id: id.clone(),
            request: request.clone(),
        };
        if let Err(error) = sender.send(&outbound) {
            lock_unpoisoned(&self.state).pending.remove(&id);
            return Err(error);
        }
        match rx.recv_timeout(timeout) {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(message)) => Err(DesktopIpcError::Handler(message)),
            Err(RecvTimeoutError::Timeout) => {
                lock_unpoisoned(&self.state).pending.remove(&id);
                Err(DesktopIpcError::Handler(format!(
                    "Native request \"{}\" timed out.",
                    request.operation
                )))
            }
            Err(RecvTimeoutError::Disconnected) => {
                lock_unpoisoned(&self.state).pending.remove(&id);
                Err(DesktopIpcError::Closed(
                    "Native request channel closed before reply.".to_owned(),
                ))
            }
        }
    }

    /// Deliver an incoming `resolve-native-request` reply to its waiting caller.
    ///
    /// Returns `true` if a matching pending request was found and woken.
    pub fn resolve(&self, reply: &ResolveNativeRequestPayload) -> bool {
        let waiter = lock_unpoisoned(&self.state)
            .pending
            .remove(&reply.request_id);
        if let Some(tx) = waiter {
            let _ = tx.send(reply.outcome.clone());
            true
        } else {
            false
        }
    }

    /// Fail all in-flight native requests and reject subsequent requests on shutdown.
    pub fn cancel_all(&self, reason: &str) {
        let mut state = lock_unpoisoned(&self.state);
        state.sender = None;
        if state.cancelled.is_none() {
            state.cancelled = Some(reason.to_owned());
        }
        let pending = std::mem::take(&mut state.pending);
        drop(state);
        for (_, tx) in pending {
            let _ = tx.send(Err(reason.to_owned()));
        }
    }

    /// Number of currently awaiting native requests.
    pub fn pending_count(&self) -> usize {
        lock_unpoisoned(&self.state).pending.len()
    }
}

/// Thread-safe outbound frame sender for a connected desktop IPC channel.
#[derive(Clone)]
pub struct DesktopIpcSender {
    writer: Arc<Mutex<Option<Box<dyn Write + Send>>>>,
    connected: Arc<AtomicBool>,
    closer: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl DesktopIpcSender {
    /// Whether the underlying channel is currently open.
    pub fn is_connected(&self) -> bool {
        self.connected.load(Ordering::SeqCst)
    }

    /// Encode and flush one `BackendHostOutboundMessage` frame (`[u32 BE][0x01][JSON]`).
    pub fn send(&self, message: &BackendHostOutboundMessage) -> Result<(), DesktopIpcError> {
        self.send_raw_value(&message.to_value())
    }

    /// Encode and flush any JSON value as a `poracode_framing` JSON frame.
    pub fn send_raw_value(&self, value: &Value) -> Result<(), DesktopIpcError> {
        if !self.is_connected() {
            return Err(DesktopIpcError::Closed(
                "Desktop IPC channel is disconnected.".to_owned(),
            ));
        }
        let payload = serde_json::to_vec(value)?;
        let frame = encode_json_frame(FRAME_LIMIT, &payload)?;
        let mut guard = lock_unpoisoned(&self.writer);
        let Some(writer) = guard.as_mut() else {
            self.connected.store(false, Ordering::SeqCst);
            return Err(DesktopIpcError::Closed(
                "Desktop IPC channel is closed.".to_owned(),
            ));
        };
        if let Err(error) = writer.write_all(&frame).and_then(|()| writer.flush()) {
            self.connected.store(false, Ordering::SeqCst);
            return Err(DesktopIpcError::Io(error));
        }
        Ok(())
    }

    /// Close the writer half and invoke any underlying transport closer.
    pub fn close(&self) {
        self.connected.store(false, Ordering::SeqCst);
        if let Some(closer) = &self.closer {
            closer();
        }
        let mut guard = lock_unpoisoned(&self.writer);
        *guard = None;
    }
}

// Winsock shutdown does not reliably interrupt an outstanding recv. Leave the
// datagram queued so every waiter, including one starting after close, wakes.
#[cfg(windows)]
pub(crate) struct ReadWake {
    receiver: std::net::UdpSocket,
    sender: std::net::UdpSocket,
}

#[cfg(windows)]
impl ReadWake {
    pub(crate) fn new() -> io::Result<Self> {
        let receiver = std::net::UdpSocket::bind(("127.0.0.1", 0))?;
        let sender = std::net::UdpSocket::bind(("127.0.0.1", 0))?;
        sender.connect(receiver.local_addr()?)?;
        receiver.connect(sender.local_addr()?)?;
        Ok(Self { receiver, sender })
    }

    pub(crate) fn wake(&self) {
        let _ = self.sender.send(&[1]);
    }

    pub(crate) fn wait(&self, stream: &TcpStream) -> io::Result<bool> {
        use std::os::windows::io::AsRawSocket;
        use windows_sys::Win32::Networking::WinSock::{POLLRDNORM, WSAPOLLFD, WSAPoll};
        let mut fds = [stream.as_raw_socket(), self.receiver.as_raw_socket()].map(|fd| WSAPOLLFD {
            fd: fd as usize,
            events: POLLRDNORM,
            revents: 0,
        });
        // SAFETY: both borrowed sockets remain live for the entire wait.
        #[allow(unsafe_code)]
        let result = unsafe { WSAPoll(fds.as_mut_ptr(), 2, -1) };
        if result < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(fds[1].revents == 0)
    }
}

struct ReadControl {
    stream: TcpStream,
    #[cfg(windows)]
    authenticated: AtomicBool,
    #[cfg(windows)]
    wake: ReadWake,
}

impl ReadControl {
    fn new(stream: TcpStream) -> io::Result<Arc<Self>> {
        stream.set_read_timeout(Some(READ_POLL))?;
        Ok(Arc::new(Self {
            stream,
            #[cfg(windows)]
            authenticated: AtomicBool::new(false),
            #[cfg(windows)]
            wake: ReadWake::new()?,
        }))
    }

    fn authenticated(&self) -> io::Result<()> {
        self.stream.set_read_timeout(None)?;
        #[cfg(windows)]
        self.authenticated.store(true, Ordering::Release);
        Ok(())
    }

    fn close(&self) {
        #[cfg(windows)]
        self.wake.wake();
        let _ = self.stream.shutdown(Shutdown::Both);
    }
}

struct TcpReader(Arc<ReadControl>);

impl Read for TcpReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        #[cfg(windows)]
        if self.0.authenticated.load(Ordering::Acquire) && !self.0.wake.wait(&self.0.stream)? {
            return Ok(0);
        }
        (&self.0.stream).read(buf)
    }
}

/// Duplex transport abstraction supporting loopback TCP and FD/pipe pairs.
pub struct DesktopIpcChannel {
    reader: Box<dyn Read + Send>,
    tcp_read_control: Option<Arc<ReadControl>>,
    sender: DesktopIpcSender,
}

impl DesktopIpcChannel {
    /// Wrap a connected `TcpStream` (configures `nodelay` and blocking read mode).
    pub fn from_tcp_stream(stream: TcpStream) -> io::Result<Self> {
        let _ = stream.set_nodelay(true);
        stream.set_write_timeout(Some(WRITE_TIMEOUT))?;
        let writer = stream.try_clone_private()?;
        let tcp_read_control = ReadControl::new(stream)?;
        let closer_stream = Arc::clone(&tcp_read_control);
        Ok(Self {
            reader: Box::new(TcpReader(Arc::clone(&tcp_read_control))),
            tcp_read_control: Some(tcp_read_control),
            sender: DesktopIpcSender {
                writer: Arc::new(Mutex::new(Some(Box::new(writer)))),
                connected: Arc::new(AtomicBool::new(true)),
                closer: Some(Arc::new(move || {
                    closer_stream.close();
                })),
            },
        })
    }

    /// Wrap an arbitrary `(Read, Write)` duplex pair (pipes, socketpairs, test buffers).
    pub fn from_duplex<R, W>(reader: R, writer: W) -> Self
    where
        R: Read + Send + 'static,
        W: Write + Send + 'static,
    {
        Self {
            reader: Box::new(reader),
            tcp_read_control: None,
            sender: DesktopIpcSender {
                writer: Arc::new(Mutex::new(Some(Box::new(writer)))),
                connected: Arc::new(AtomicBool::new(true)),
                closer: None,
            },
        }
    }

    /// Wrap a duplex pair with an explicit shutdown hook (e.g., to unblock a pipe reader).
    pub fn from_duplex_with_closer<R, W, F>(reader: R, writer: W, closer: F) -> Self
    where
        R: Read + Send + 'static,
        W: Write + Send + 'static,
        F: Fn() + Send + Sync + 'static,
    {
        Self {
            reader: Box::new(reader),
            tcp_read_control: None,
            sender: DesktopIpcSender {
                writer: Arc::new(Mutex::new(Some(Box::new(writer)))),
                connected: Arc::new(AtomicBool::new(true)),
                closer: Some(Arc::new(closer)),
            },
        }
    }

    /// Wrap an inherited Unix file descriptor (such as Electron `CONTROL_FD = 3`).
    #[cfg(unix)]
    pub fn from_unix_fd(fd: OwnedFd) -> io::Result<Self> {
        let reader = std::fs::File::from(fd);
        let writer = reader.try_clone()?;
        Ok(Self::from_duplex(reader, writer))
    }

    /// Cloneable outbound sender handle for this channel.
    pub fn sender(&self) -> DesktopIpcSender {
        self.sender.clone()
    }
}

/// Application handler invoked for validated desktop IPC requests.
pub trait DesktopIpcRequestHandler: Send + Sync + 'static {
    /// Handle a synchronous/blocking request and return its JSON `data` payload.
    fn handle_request(
        &self,
        request: BackendHostRequest,
        sender: &DesktopIpcSender,
    ) -> Result<Value, String>;

    /// Handle a fire-and-forget `browser-event` notification.
    fn handle_browser_event(&self, event: BackendBrowserEvent) -> Result<(), String>;

    /// Signal active long-running operations to cancel before `dispose` joins workers.
    fn begin_dispose(&self) {}

    /// Cleanly shut down runtime services on `dispose`.
    fn handle_dispose(&self) -> Result<(), String>;
}

/// Serve one connected desktop IPC channel until EOF, `dispose`, shutdown, or protocol violation.
pub fn serve_connection(
    channel: DesktopIpcChannel,
    config: &DesktopHandshakeConfig,
    handler: Arc<dyn DesktopIpcRequestHandler>,
    native_requests: Arc<NativeRequestManager>,
    shutdown: Arc<AtomicBool>,
) -> Result<(), DesktopIpcError> {
    serve_connection_inner(channel, config, handler, native_requests, shutdown, None)
}

fn serve_connection_inner(
    mut channel: DesktopIpcChannel,
    config: &DesktopHandshakeConfig,
    handler: Arc<dyn DesktopIpcRequestHandler>,
    native_requests: Arc<NativeRequestManager>,
    shutdown: Arc<AtomicBool>,
    disposing: Option<&AtomicBool>,
) -> Result<(), DesktopIpcError> {
    let sender = channel.sender();
    let local_hello = DesktopIpcHello::new(config.local_role.clone(), None);
    let hello_value = serde_json::to_value(local_hello)?;
    sender.send_raw_value(&hello_value)?;

    let mut decoder = FrameDecoder::new(FRAME_LIMIT);
    let mut handshake_complete = false;
    let hello_deadline = Instant::now() + HELLO_TIMEOUT;
    let mut buffer = vec![0u8; 64 * 1024];
    let mut workers: Vec<JoinHandle<()>> = Vec::new();
    let active_workers = Arc::new(AtomicUsize::new(0));

    let result = 'connection: loop {
        if shutdown.load(Ordering::SeqCst) {
            break Ok(());
        }
        if !handshake_complete
            && channel.tcp_read_control.is_some()
            && Instant::now() >= hello_deadline
        {
            break Err(DesktopIpcError::Handshake("hello timed out".to_owned()));
        }
        workers.retain(|handle| !handle.is_finished());

        while let Some(frame) = match decoder.next() {
            Ok(frame) => frame,
            Err(error) => break 'connection Err(DesktopIpcError::Frame(error)),
        } {
            match frame {
                Frame::Json(payload) => {
                    let value: Value = match serde_json::from_slice(payload) {
                        Ok(value) => value,
                        Err(error) => {
                            let err = DesktopIpcError::Json(error);
                            let _ =
                                sender.send(&BackendHostOutboundMessage::error(err.to_string()));
                            return finish_connection(
                                handler.as_ref(),
                                &sender,
                                &native_requests,
                                workers,
                                Err(err),
                                handshake_complete,
                            );
                        }
                    };
                    if !handshake_complete {
                        if let Err(error) = config.validate_peer_hello(&value) {
                            return finish_connection(
                                handler.as_ref(),
                                &sender,
                                &native_requests,
                                workers,
                                Err(error),
                                false,
                            );
                        }
                        if let Some(stream) = &channel.tcp_read_control
                            && let Err(error) = stream.authenticated()
                        {
                            return finish_connection(
                                handler.as_ref(),
                                &sender,
                                &native_requests,
                                workers,
                                Err(DesktopIpcError::Io(error)),
                                false,
                            );
                        }
                        handshake_complete = true;
                        continue;
                    }
                    if is_hello_frame(&value) {
                        return finish_connection(
                            handler.as_ref(),
                            &sender,
                            &native_requests,
                            workers,
                            Err(DesktopIpcError::Handshake(
                                "peer repeated its handshake".to_owned(),
                            )),
                            true,
                        );
                    }
                    let request = match BackendHostRequest::parse(&value) {
                        Ok(request) => request,
                        Err(error) => {
                            let _ =
                                sender.send(&BackendHostOutboundMessage::error(error.to_string()));
                            if let Some(id) = value.get("id").and_then(Value::as_str) {
                                let _ = sender.send(&BackendHostOutboundMessage::reply_err(
                                    id,
                                    error.to_string(),
                                ));
                            }
                            if matches!(error, DesktopIpcError::ProtocolVersionMismatch { .. }) {
                                return finish_connection(
                                    handler.as_ref(),
                                    &sender,
                                    &native_requests,
                                    workers,
                                    Err(error),
                                    handshake_complete,
                                );
                            }
                            continue;
                        }
                    };
                    match request {
                        BackendHostRequest::ResolveNativeRequest { id, payload } => {
                            native_requests.resolve(&payload);
                            let _ =
                                sender.send(&BackendHostOutboundMessage::reply_ok(id, Value::Null));
                        }
                        BackendHostRequest::BrowserEvent { event, .. } => {
                            if let Err(error) = handler.handle_browser_event(event) {
                                let _ = sender.send(&BackendHostOutboundMessage::error(error));
                            }
                        }
                        BackendHostRequest::Dispose { id } => {
                            if let Some(flag) = disposing {
                                flag.store(true, Ordering::SeqCst);
                            }
                            handler.begin_dispose();
                            native_requests.cancel_all("Backend host is disposing.");
                            drain_workers(std::mem::take(&mut workers));
                            let dispose_res = handler.handle_dispose();
                            match dispose_res {
                                Ok(()) => {
                                    let _ = sender.send(&BackendHostOutboundMessage::reply_ok(
                                        id,
                                        Value::Null,
                                    ));
                                }
                                Err(error) => {
                                    let _ = sender
                                        .send(&BackendHostOutboundMessage::reply_err(id, error));
                                }
                            }
                            sender.close();
                            return Ok(());
                        }
                        other => {
                            let request_id = other.id().to_owned();
                            let worker_request_id = request_id.clone();
                            let worker_sender = sender.clone();
                            let worker_handler = Arc::clone(&handler);
                            let worker_count = Arc::clone(&active_workers);
                            let spawn_count = Arc::clone(&active_workers);
                            worker_count.fetch_add(1, Ordering::SeqCst);
                            match thread::Builder::new()
                                .name("hostd-desktop-ipc-worker".to_owned())
                                .spawn(move || {
                                    let reply = match worker_handler
                                        .handle_request(other, &worker_sender)
                                    {
                                        Ok(data) => BackendHostOutboundMessage::reply_ok(
                                            worker_request_id,
                                            data,
                                        ),
                                        Err(error) => BackendHostOutboundMessage::reply_err(
                                            worker_request_id,
                                            error,
                                        ),
                                    };
                                    let _ = worker_sender.send(&reply);
                                    worker_count.fetch_sub(1, Ordering::SeqCst);
                                }) {
                                Ok(handle) => workers.push(handle),
                                Err(error) => {
                                    spawn_count.fetch_sub(1, Ordering::SeqCst);
                                    let _ = sender.send(&BackendHostOutboundMessage::reply_err(
                                        request_id,
                                        format!("failed to spawn desktop IPC worker: {error}"),
                                    ));
                                }
                            }
                        }
                    }
                }
                Frame::PtyOutput(_) => {
                    return finish_connection(
                        handler.as_ref(),
                        &sender,
                        &native_requests,
                        workers,
                        Err(DesktopIpcError::UnsupportedFrameKind(FRAME_KIND_PTY_OUTPUT)),
                        handshake_complete,
                    );
                }
            }
        }

        match channel.reader.read(&mut buffer) {
            Ok(0) => break Ok(()),
            Ok(count) => decoder.push(&buffer[..count]),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error)
                if error.kind() == io::ErrorKind::WouldBlock
                    || error.kind() == io::ErrorKind::TimedOut => {}
            Err(error) => break Err(DesktopIpcError::Io(error)),
        }
    };

    if let Err(error) = &result {
        let _ = error;
    }
    finish_connection(
        handler.as_ref(),
        &sender,
        &native_requests,
        workers,
        result,
        handshake_complete,
    )
}

fn finish_connection(
    handler: &dyn DesktopIpcRequestHandler,
    sender: &DesktopIpcSender,
    native_requests: &NativeRequestManager,
    workers: Vec<JoinHandle<()>>,
    result: Result<(), DesktopIpcError>,
    handshake_complete: bool,
) -> Result<(), DesktopIpcError> {
    if handshake_complete {
        handler.begin_dispose();
        native_requests.cancel_all("Desktop IPC connection closed.");
    }
    drain_workers(workers);
    sender.close();
    result
}

/// How long a closing connection waits for the requests it still runs. The app
/// kills this process about six seconds into a quit, and saving the profile and
/// ending the sessions has to fit after this wait.
const REQUEST_DRAIN: Duration = Duration::from_secs(2);

/// Let running requests finish, but leave one that does not behind: it must not
/// keep the host from shutting down.
fn drain_workers(mut workers: Vec<JoinHandle<()>>) {
    let deadline = Instant::now() + REQUEST_DRAIN;
    loop {
        workers.retain(|worker| !worker.is_finished());
        if workers.is_empty() {
            return;
        }
        if Instant::now() >= deadline {
            eprintln!(
                "poracode-hostd: shutting down with {} desktop requests unfinished",
                workers.len()
            );
            return;
        }
        thread::sleep(Duration::from_millis(5));
    }
}

/// Loopback TCP listener for the desktop IPC protocol.
pub struct DesktopIpcListener {
    addr: SocketAddr,
    shutdown: Arc<AtomicBool>,
    accept_thread: Option<JoinHandle<()>>,
}

impl DesktopIpcListener {
    /// Bind an ephemeral `127.0.0.1:0` loopback port and start accepting connections.
    pub fn bind(
        handler: Arc<dyn DesktopIpcRequestHandler>,
        native_requests: Arc<NativeRequestManager>,
        config: DesktopHandshakeConfig,
    ) -> io::Result<Self> {
        Self::bind_addr(("127.0.0.1", 0), handler, native_requests, config)
    }

    /// Bind an explicit socket address and start accepting connections.
    pub fn bind_addr<A: std::net::ToSocketAddrs>(
        addr: A,
        handler: Arc<dyn DesktopIpcRequestHandler>,
        native_requests: Arc<NativeRequestManager>,
        config: DesktopHandshakeConfig,
    ) -> io::Result<Self> {
        if config.expected_token.as_deref().is_some_and(str::is_empty) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "desktop IPC session token must not be empty",
            ));
        }
        let listener = TcpListener::bind(addr)?;
        listener.set_nonblocking(false)?;
        let local_addr = listener.local_addr()?;
        let shutdown = Arc::new(AtomicBool::new(false));
        let accept_shutdown = Arc::clone(&shutdown);
        let accept_thread = thread::Builder::new()
            .name("hostd-desktop-ipc-accept".to_owned())
            .stack_size(IO_THREAD_STACK_BYTES)
            .spawn(move || {
                accept_loop(listener, handler, native_requests, config, accept_shutdown);
            })?;
        Ok(Self {
            addr: local_addr,
            shutdown,
            accept_thread: Some(accept_thread),
        })
    }

    /// The bound loopback socket address.
    pub fn local_addr(&self) -> SocketAddr {
        self.addr
    }

    /// Stop accepting new connections and join active handlers. Idempotent.
    pub fn shutdown(&mut self) {
        let Some(handle) = self.accept_thread.take() else {
            return;
        };
        self.shutdown.store(true, Ordering::SeqCst);
        if !handle.is_finished() {
            let _ = TcpStream::connect_timeout(
                &crate::shutdown::wake_addr_for(self.addr),
                Duration::from_millis(200),
            );
        }
        let _ = handle.join();
    }
}

impl Drop for DesktopIpcListener {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn accept_loop(
    listener: TcpListener,
    handler: Arc<dyn DesktopIpcRequestHandler>,
    native_requests: Arc<NativeRequestManager>,
    config: DesktopHandshakeConfig,
    shutdown: Arc<AtomicBool>,
) {
    struct TrackedConnection {
        handle: JoinHandle<()>,
        slot: Arc<Mutex<Option<DesktopIpcSender>>>,
        disposing: Arc<AtomicBool>,
    }

    let _ = listener.set_nonblocking(false);
    let mut connections: Vec<TrackedConnection> = Vec::new();
    loop {
        if shutdown.load(Ordering::SeqCst) {
            break;
        }
        connections.retain(|c| !c.handle.is_finished());
        match listener.accept() {
            Ok((stream, _peer)) => {
                if shutdown.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(channel) = DesktopIpcChannel::from_tcp_stream(stream) else {
                    continue;
                };
                let conn_slot = Arc::new(Mutex::new(Some(channel.sender())));
                let thread_slot = Arc::clone(&conn_slot);
                let disposing = Arc::new(AtomicBool::new(false));
                let thread_disposing = Arc::clone(&disposing);
                let handler = Arc::clone(&handler);
                let native_requests = Arc::clone(&native_requests);
                let config = config.clone();
                let conn_shutdown = Arc::clone(&shutdown);
                if let Ok(handle) = thread::Builder::new()
                    .name("hostd-desktop-ipc-conn".to_owned())
                    .spawn(move || {
                        let _ = serve_connection_inner(
                            channel,
                            &config,
                            handler,
                            native_requests,
                            conn_shutdown,
                            Some(thread_disposing.as_ref()),
                        );
                        if let Some(sender) = lock_unpoisoned(&thread_slot).take() {
                            sender.close();
                        }
                    })
                {
                    connections.push(TrackedConnection {
                        handle,
                        slot: conn_slot,
                        disposing,
                    });
                }
            }
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::Interrupted
                        | io::ErrorKind::ConnectionAborted
                        | io::ErrorKind::ConnectionReset
                ) =>
            {
                continue;
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                let _ = listener.set_nonblocking(false);
                continue;
            }
            Err(_) => break,
        }
    }
    for conn in &connections {
        if !conn.disposing.load(Ordering::SeqCst)
            && let Some(sender) = lock_unpoisoned(&conn.slot).take()
        {
            sender.close();
        }
    }
    for conn in connections {
        let _ = conn.handle.join();
    }
}

/// Client helper for connecting to a desktop IPC host over TCP or duplex pipes.
pub struct DesktopIpcClient {
    writer: Mutex<Option<Box<dyn Write + Send>>>,
    reader_handle: Option<JoinHandle<()>>,
    inbound_rx: Receiver<Result<BackendHostOutboundMessage, DesktopIpcError>>,
    closer: Option<Box<dyn Fn() + Send + Sync>>,
}

impl DesktopIpcClient {
    /// Connect to a TCP listener and perform the client-side hello handshake.
    pub fn connect_tcp(
        addr: SocketAddr,
        role: &str,
        expected_server_role: &str,
        token: Option<&str>,
    ) -> Result<Self, DesktopIpcError> {
        let stream = TcpStream::connect(addr)?;
        let _ = stream.set_nodelay(true);
        let writer = stream.try_clone_private()?;
        let reader_stream = ReadControl::new(stream)?;
        let closer_stream = Arc::clone(&reader_stream);
        let reader = TcpReader(Arc::clone(&reader_stream));
        let on_handshake: Option<Box<dyn FnOnce() -> io::Result<()>>> =
            Some(Box::new(move || reader_stream.authenticated()));
        Self::from_duplex_with_closer_and_ready(
            reader,
            writer,
            role,
            expected_server_role,
            token,
            Some(Box::new(move || {
                closer_stream.close();
            })),
            on_handshake,
        )
    }

    /// Connect over an arbitrary duplex `(Read, Write)` pair and perform the hello handshake.
    pub fn from_duplex<R, W>(
        reader: R,
        writer: W,
        role: &str,
        expected_server_role: &str,
        token: Option<&str>,
    ) -> Result<Self, DesktopIpcError>
    where
        R: Read + Send + 'static,
        W: Write + Send + 'static,
    {
        Self::from_duplex_with_closer_and_ready(
            reader,
            writer,
            role,
            expected_server_role,
            token,
            None,
            None,
        )
    }

    fn from_duplex_with_closer_and_ready<R, W>(
        mut reader: R,
        mut writer: W,
        role: &str,
        expected_server_role: &str,
        token: Option<&str>,
        closer: Option<Box<dyn Fn() + Send + Sync>>,
        on_handshake: Option<Box<dyn FnOnce() -> io::Result<()>>>,
    ) -> Result<Self, DesktopIpcError>
    where
        R: Read + Send + 'static,
        W: Write + Send + 'static,
    {
        let hello = DesktopIpcHello::new(role, token.map(str::to_owned));
        let frame = encode_json_frame(FRAME_LIMIT, &serde_json::to_vec(&hello)?)?;
        writer.write_all(&frame)?;
        writer.flush()?;

        let mut decoder = FrameDecoder::new(FRAME_LIMIT);
        let server_hello = read_one_json_frame(&mut reader, &mut decoder, HELLO_TIMEOUT)?;
        let peer_hello: DesktopIpcHello = serde_json::from_value(server_hello)
            .map_err(|_| DesktopIpcError::Handshake("malformed server hello".to_owned()))?;
        if peer_hello.kind != "hello"
            || peer_hello.protocol_version != FRAMED_IPC_PROTOCOL_VERSION
            || peer_hello.role != expected_server_role
        {
            return Err(DesktopIpcError::Handshake(format!(
                "unexpected server hello: role={} version={}",
                peer_hello.role, peer_hello.protocol_version
            )));
        }
        if let Some(on_handshake) = on_handshake {
            on_handshake()?;
        }

        let (tx, rx) = mpsc::channel();
        let reader_handle = thread::Builder::new()
            .name("desktop-ipc-client-reader".to_owned())
            .spawn(move || {
                let mut buffer = vec![0u8; 64 * 1024];
                loop {
                    while let Some(frame) = match decoder.next() {
                        Ok(frame) => frame,
                        Err(error) => {
                            let _ = tx.send(Err(DesktopIpcError::Frame(error)));
                            return;
                        }
                    } {
                        match frame {
                            Frame::Json(payload) => {
                                match serde_json::from_slice::<Value>(payload) {
                                    Ok(val) => {
                                        let _ =
                                            tx.send(BackendHostOutboundMessage::from_value(&val));
                                    }
                                    Err(error) => {
                                        let _ = tx.send(Err(DesktopIpcError::Json(error)));
                                        return;
                                    }
                                }
                            }
                            Frame::PtyOutput(_) => {
                                let _ = tx.send(Err(DesktopIpcError::UnsupportedFrameKind(
                                    FRAME_KIND_PTY_OUTPUT,
                                )));
                                return;
                            }
                        }
                    }
                    match reader.read(&mut buffer) {
                        Ok(0) => return,
                        Ok(count) => decoder.push(&buffer[..count]),
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                        Err(error)
                            if error.kind() == io::ErrorKind::WouldBlock
                                || error.kind() == io::ErrorKind::TimedOut => {}
                        Err(error) => {
                            let _ = tx.send(Err(DesktopIpcError::Io(error)));
                            return;
                        }
                    }
                }
            })?;

        Ok(Self {
            writer: Mutex::new(Some(Box::new(writer))),
            reader_handle: Some(reader_handle),
            inbound_rx: rx,
            closer,
        })
    }

    /// Send a raw JSON value (for testing invalid/incompatible envelopes as well as valid requests).
    pub fn send_raw_value(&self, value: &Value) -> Result<(), DesktopIpcError> {
        let payload = serde_json::to_vec(value)?;
        let frame = encode_json_frame(FRAME_LIMIT, &payload)?;
        let mut guard = lock_unpoisoned(&self.writer);
        let writer = guard
            .as_mut()
            .ok_or_else(|| DesktopIpcError::Closed("client closed".to_owned()))?;
        writer.write_all(&frame)?;
        writer.flush()?;
        Ok(())
    }

    /// Send a typed `BackendHostRequest`.
    pub fn send_request(&self, request: &BackendHostRequest) -> Result<(), DesktopIpcError> {
        self.send_raw_value(&request.to_value())
    }

    /// Receive the next outbound message within `timeout`.
    pub fn recv_timeout(
        &self,
        timeout: Duration,
    ) -> Result<BackendHostOutboundMessage, DesktopIpcError> {
        match self.inbound_rx.recv_timeout(timeout) {
            Ok(msg) => msg,
            Err(RecvTimeoutError::Timeout) => Err(DesktopIpcError::Io(io::Error::new(
                io::ErrorKind::TimedOut,
                "timed out waiting for outbound message",
            ))),
            Err(RecvTimeoutError::Disconnected) => {
                Err(DesktopIpcError::Closed("client reader closed".to_owned()))
            }
        }
    }

    /// Close the client connection.
    pub fn close(&mut self) {
        *lock_unpoisoned(&self.writer) = None;
        if let Some(closer) = self.closer.take() {
            closer();
        }
        if let Some(handle) = self.reader_handle.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for DesktopIpcClient {
    fn drop(&mut self) {
        self.close();
    }
}

fn read_one_json_frame<R: Read>(
    reader: &mut R,
    decoder: &mut FrameDecoder,
    timeout: Duration,
) -> Result<Value, DesktopIpcError> {
    let deadline = Instant::now() + timeout;
    let mut buffer = [0u8; 4096];
    loop {
        if let Some(frame) = decoder.next()? {
            return match frame {
                Frame::Json(payload) => Ok(serde_json::from_slice(payload)?),
                Frame::PtyOutput(_) => {
                    Err(DesktopIpcError::UnsupportedFrameKind(FRAME_KIND_PTY_OUTPUT))
                }
            };
        }
        if Instant::now() >= deadline {
            return Err(DesktopIpcError::Handshake("hello timed out".to_owned()));
        }
        match reader.read(&mut buffer) {
            Ok(0) => {
                return Err(DesktopIpcError::Closed(
                    "peer closed during hello".to_owned(),
                ));
            }
            Ok(count) => decoder.push(&buffer[..count]),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error)
                if error.kind() == io::ErrorKind::WouldBlock
                    || error.kind() == io::ErrorKind::TimedOut => {}
            Err(error) => return Err(DesktopIpcError::Io(error)),
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn close_interrupts_a_blocked_writer_before_taking_its_lock() {
        struct BlockingWriter {
            entered: Option<Sender<()>>,
            gate: Arc<(Mutex<bool>, std::sync::Condvar)>,
        }

        impl Write for BlockingWriter {
            fn write(&mut self, _bytes: &[u8]) -> io::Result<usize> {
                if let Some(entered) = self.entered.take() {
                    let _ = entered.send(());
                }
                let (lock, wake) = &*self.gate;
                let _guard = wake
                    .wait_while(lock_unpoisoned(lock), |closed| !*closed)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                Err(io::Error::from(io::ErrorKind::BrokenPipe))
            }

            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        let gate = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
        let close_gate = Arc::clone(&gate);
        let (entered_tx, entered_rx) = mpsc::channel();
        let channel = DesktopIpcChannel::from_duplex_with_closer(
            io::Cursor::new(Vec::<u8>::new()),
            BlockingWriter {
                entered: Some(entered_tx),
                gate: Arc::clone(&gate),
            },
            move || {
                *lock_unpoisoned(&close_gate.0) = true;
                close_gate.1.notify_all();
            },
        );
        let sender = channel.sender();
        let writing = sender.clone();
        let writer = thread::spawn(move || writing.send_raw_value(&json!({})));
        entered_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("writer entered");
        let (done_tx, done_rx) = mpsc::channel();
        let closer = thread::spawn(move || {
            sender.close();
            let _ = done_tx.send(());
        });
        let closed = done_rx.recv_timeout(Duration::from_secs(2)).is_ok();
        *lock_unpoisoned(&gate.0) = true;
        gate.1.notify_all();
        writer
            .join()
            .expect("writer joins")
            .expect_err("writer interrupted");
        closer.join().expect("closer joins");
        assert!(closed, "close waited for the blocked writer");
    }

    #[test]
    fn dispose_cancels_native_requests_before_joining_workers() {
        let native_requests = Arc::new(NativeRequestManager::with_timeout_override(
            Duration::from_secs(5),
        ));
        let disposed = Arc::new(AtomicBool::new(false));
        let handler = Arc::new(TestHandler {
            native_requests: Arc::clone(&native_requests),
            disposed: Arc::clone(&disposed),
            browser_events: Arc::new(Mutex::new(Vec::new())),
        });
        let mut listener = DesktopIpcListener::bind(
            handler,
            Arc::clone(&native_requests),
            DesktopHandshakeConfig::tcp_server("dispose-pending"),
        )
        .expect("bind listener");
        let mut client = DesktopIpcClient::connect_tcp(
            listener.local_addr(),
            "host",
            "supervisor",
            Some("dispose-pending"),
        )
        .expect("connect client");
        client
            .send_request(&BackendHostRequest::CallService {
                id: "service".into(),
                call: BackendServiceCall {
                    name: "checkPrWatch".into(),
                    payload: json!({}),
                },
            })
            .expect("send service");
        assert!(matches!(
            client.recv_timeout(Duration::from_secs(2)),
            Ok(BackendHostOutboundMessage::NativeRequest { .. })
        ));
        client
            .send_request(&BackendHostRequest::Dispose {
                id: "dispose".into(),
            })
            .expect("send dispose");
        let mut replied = false;
        for _ in 0..2 {
            if matches!(
                client.recv_timeout(Duration::from_secs(2)),
                Ok(BackendHostOutboundMessage::Reply { reply_to, .. }) if reply_to == "dispose"
            ) {
                replied = true;
                break;
            }
        }
        assert!(replied, "dispose did not cancel the pending native request");
        assert!(disposed.load(Ordering::SeqCst));
        assert_eq!(native_requests.pending_count(), 0);
        client.close();
        listener.shutdown();
    }

    struct TestHandler {
        native_requests: Arc<NativeRequestManager>,
        disposed: Arc<AtomicBool>,
        browser_events: Arc<Mutex<Vec<BackendBrowserEvent>>>,
    }

    impl DesktopIpcRequestHandler for TestHandler {
        fn handle_request(
            &self,
            request: BackendHostRequest,
            sender: &DesktopIpcSender,
        ) -> Result<Value, String> {
            match request {
                BackendHostRequest::Initialize { payload, .. } => {
                    if let Some(grant) = payload
                        .desktop
                        .as_ref()
                        .and_then(|d| d.local_control.as_ref())
                    {
                        let ack = verify_desktop_host_control_grant(
                            grant,
                            Path::new(&payload.base_dir),
                            payload
                                .desktop
                                .as_ref()
                                .and_then(|d| d.data_fence_path.as_deref())
                                .map(Path::new),
                            None,
                        )?;
                        Ok(serde_json::to_value(ack).map_err(|e| e.to_string())?)
                    } else {
                        Ok(Value::Null)
                    }
                }
                BackendHostRequest::CallService { call, .. } if call.name == "triggerNative" => {
                    Err("unexpected".to_owned())
                }
                BackendHostRequest::CallService { call, .. } => {
                    if call.name == "checkPrWatch" {
                        let native_req =
                            BackendNativeRequest::new("open-thread", json!({ "threadId": "t1" }))
                                .map_err(|e| e.to_string())?;
                        return self
                            .native_requests
                            .request(sender, native_req)
                            .map_err(|e| e.to_string());
                    }
                    Ok(json!({ "service": call.name, "echo": call.payload }))
                }
                BackendHostRequest::CallDatabase { call, .. } => {
                    Ok(json!({ "db": call.name, "echo": call.payload }))
                }
                BackendHostRequest::CallSupervisor { payload, .. } => {
                    Ok(json!({ "supervisor": payload.type_, "id": payload.id }))
                }
                BackendHostRequest::RevertCheckpoint { payload, .. } => {
                    Ok(json!({ "reverted": payload.checkpoint_item_id }))
                }
                BackendHostRequest::StartSupervisor { extra_env, .. } => {
                    Ok(json!({ "started": extra_env }))
                }
                BackendHostRequest::RestartSupervisor { extra_env, .. } => {
                    Ok(json!({ "restarted": extra_env }))
                }
                BackendHostRequest::ResolveNativeRequest { .. }
                | BackendHostRequest::BrowserEvent { .. }
                | BackendHostRequest::Dispose { .. } => Ok(Value::Null),
            }
        }

        fn handle_browser_event(&self, event: BackendBrowserEvent) -> Result<(), String> {
            lock_unpoisoned(&self.browser_events).push(event);
            Ok(())
        }

        fn handle_dispose(&self) -> Result<(), String> {
            self.disposed.store(true, Ordering::SeqCst);
            Ok(())
        }
    }

    #[test]
    fn request_and_outbound_roundtrips_cover_all_variants() {
        let requests = vec![
            BackendHostRequest::Initialize {
                id: "r1".into(),
                payload: BackendHostInitializePayload {
                    base_dir: "/tmp/p.host-v1".into(),
                    db_path: "/tmp/p.host-v1/state.sqlite".into(),
                    supervisor: SupervisorInitConfig {
                        app_version: "1.2.3".into(),
                        is_dev: true,
                        supervisor_path: "/tmp/supervisor.cjs".into(),
                        wsl_helpers_dir: "/tmp/wsl".into(),
                        bundled_skills_dir: Some("/tmp/skills".into()),
                        bundled_plugins_dir: None,
                        secret_storage_key: "secret".into(),
                        prefer_ui_responsiveness: Some(true),
                    },
                    desktop: None,
                },
            },
            BackendHostRequest::StartSupervisor {
                id: "r2".into(),
                extra_env: BTreeMap::from([("FOO".into(), "bar".into())]),
            },
            BackendHostRequest::RestartSupervisor {
                id: "r3".into(),
                extra_env: BTreeMap::new(),
            },
            BackendHostRequest::CallSupervisor {
                id: "r4".into(),
                payload: SupervisorRequest {
                    id: "r4".into(),
                    type_: "getAgentStatuses".into(),
                    payload: json!({ "wslDistros": [] }),
                },
            },
            BackendHostRequest::CallDatabase {
                id: "r5".into(),
                call: BackendDatabaseCall {
                    name: "dbGetProjects".into(),
                    payload: json!({}),
                },
            },
            BackendHostRequest::RevertCheckpoint {
                id: "r6".into(),
                payload: RevertCheckpointHostCall {
                    thread_id: "t1".into(),
                    checkpoint_item_id: "c1".into(),
                    operation_key: "op1".into(),
                },
            },
            BackendHostRequest::CallService {
                id: "r7".into(),
                call: BackendServiceCall {
                    name: "getSharedSettings".into(),
                    payload: json!({}),
                },
            },
            BackendHostRequest::ResolveNativeRequest {
                id: "r8".into(),
                payload: ResolveNativeRequestPayload {
                    request_id: "nr1".into(),
                    outcome: Ok(json!({ "ok": true })),
                },
            },
            BackendHostRequest::BrowserEvent {
                id: "r9".into(),
                event: BackendBrowserEvent::Status {
                    status: json!({ "connected": true }),
                },
            },
            BackendHostRequest::Dispose { id: "r10".into() },
        ];
        for req in requests {
            let encoded = req.to_value();
            let decoded = BackendHostRequest::parse(&encoded).expect("roundtrip request");
            assert_eq!(decoded, req);
        }

        let outbound = vec![
            BackendHostOutboundMessage::reply_ok("r1", json!({ "a": 1 })),
            BackendHostOutboundMessage::reply_err("r2", "boom"),
            BackendHostOutboundMessage::NativeThreadActivity {
                changes: vec![NativeThreadActivityChange {
                    thread_id: "t1".into(),
                    active: true,
                }],
            },
            BackendHostOutboundMessage::SupervisorReset,
            BackendHostOutboundMessage::NativeRequest {
                id: "nr1".into(),
                request: BackendNativeRequest::new("notify-user", json!({ "title": "hi" }))
                    .expect("valid native request"),
            },
            BackendHostOutboundMessage::NativeEvent {
                event: BackendNativeEvent::DatabaseProjectionChanged,
            },
            BackendHostOutboundMessage::NativeEvent {
                event: BackendNativeEvent::ComputerUseActivity {
                    event: json!({
                        "kind": "session",
                        "threadId": "t1",
                        "active": true,
                    }),
                },
            },
            BackendHostOutboundMessage::error("bad frame"),
        ];
        for msg in outbound {
            let encoded = msg.to_value();
            let decoded =
                BackendHostOutboundMessage::from_value(&encoded).expect("roundtrip outbound");
            assert_eq!(decoded, msg);
        }
    }

    #[test]
    fn protocol_version_mismatch_is_rejected() {
        let bad_17 = json!({
            "version": 17,
            "id": "r1",
            "operation": "dispose",
            "payload": {},
        });
        assert!(matches!(
            BackendHostRequest::parse(&bad_17),
            Err(DesktopIpcError::ProtocolVersionMismatch {
                peer_version: Some(17),
                expected_version: BACKEND_HOST_PROTOCOL_VERSION,
            })
        ));
        let bad_future = json!({
            "version": BACKEND_HOST_PROTOCOL_VERSION + 1,
            "id": "r2",
            "operation": "dispose",
            "payload": {},
        });
        assert!(matches!(
            BackendHostRequest::parse(&bad_future),
            Err(DesktopIpcError::ProtocolVersionMismatch { .. })
        ));
    }

    #[test]
    fn tcp_listener_supports_role_main_and_host_with_token_auth_and_native_request_correlation() {
        let native_requests = Arc::new(NativeRequestManager::with_timeout_override(
            Duration::from_secs(5),
        ));
        let disposed = Arc::new(AtomicBool::new(false));
        let browser_events = Arc::new(Mutex::new(Vec::new()));
        let handler = Arc::new(TestHandler {
            native_requests: Arc::clone(&native_requests),
            disposed: Arc::clone(&disposed),
            browser_events: Arc::clone(&browser_events),
        });
        let mut listener = DesktopIpcListener::bind(
            handler,
            Arc::clone(&native_requests),
            DesktopHandshakeConfig::tcp_server("secret-token-123"),
        )
        .expect("bind listener");
        let addr = listener.local_addr();

        // Wrong token is refused.
        let bad = DesktopIpcClient::connect_tcp(addr, "main", "supervisor", Some("wrong"));
        if let Ok(mut client) = bad {
            assert!(
                client
                    .send_request(&BackendHostRequest::Dispose { id: "d0".into() })
                    .is_err()
                    || client.recv_timeout(Duration::from_millis(200)).is_err()
            );
            client.close();
        }

        // Valid role "main" + matching token succeeds.
        let mut client =
            DesktopIpcClient::connect_tcp(addr, "main", "supervisor", Some("secret-token-123"))
                .expect("connect main client");

        // Trigger a handler that sends a bidirectional native-request and waits for resolve-native-request.
        client
            .send_request(&BackendHostRequest::CallService {
                id: "svc-1".into(),
                call: BackendServiceCall {
                    name: "checkPrWatch".into(),
                    payload: json!({ "projectId": "p1", "prNumber": 7 }),
                },
            })
            .expect("send call-service");

        let outbound = client
            .recv_timeout(Duration::from_secs(3))
            .expect("receive native-request");
        let nr_id = match outbound {
            BackendHostOutboundMessage::NativeRequest { id, request } => {
                assert_eq!(request.operation, "open-thread");
                assert_eq!(request.payload["threadId"], "t1");
                id
            }
            other => panic!("expected native-request, got {other:?}"),
        };

        client
            .send_request(&BackendHostRequest::ResolveNativeRequest {
                id: "res-1".into(),
                payload: ResolveNativeRequestPayload {
                    request_id: nr_id,
                    outcome: Ok(json!({ "opened": true })),
                },
            })
            .expect("send resolve-native-request");

        let mut got_svc_reply = false;
        let mut got_resolve_reply = false;
        for _ in 0..2 {
            let reply = client
                .recv_timeout(Duration::from_secs(3))
                .expect("receive reply");
            match reply {
                BackendHostOutboundMessage::Reply { reply_to, outcome } if reply_to == "svc-1" => {
                    assert_eq!(outcome.expect("svc ok"), json!({ "opened": true }));
                    got_svc_reply = true;
                }
                BackendHostOutboundMessage::Reply { reply_to, outcome } if reply_to == "res-1" => {
                    assert_eq!(outcome.expect("resolve ok"), Value::Null);
                    got_resolve_reply = true;
                }
                other => panic!("unexpected reply: {other:?}"),
            }
        }
        assert!(got_svc_reply && got_resolve_reply);

        // Browser event does not produce a reply.
        client
            .send_request(&BackendHostRequest::BrowserEvent {
                id: "be-1".into(),
                event: BackendBrowserEvent::State {
                    state: json!({ "tabs": [] }),
                },
            })
            .expect("send browser-event");

        // Dispose completes cleanly.
        client
            .send_request(&BackendHostRequest::Dispose { id: "d-1".into() })
            .expect("send dispose");
        match client
            .recv_timeout(Duration::from_secs(3))
            .expect("dispose reply")
        {
            BackendHostOutboundMessage::Reply { reply_to, outcome } => {
                assert_eq!(reply_to, "d-1");
                assert_eq!(outcome.expect("dispose ok"), Value::Null);
            }
            other => panic!("expected dispose reply, got {other:?}"),
        }
        assert!(disposed.load(Ordering::SeqCst));
        assert_eq!(lock_unpoisoned(&browser_events).len(), 1);
        client.close();

        // Valid role "host" (Electron main's FramedIpcTransport) + matching token also succeeds.
        let mut host_client =
            DesktopIpcClient::connect_tcp(addr, "host", "supervisor", Some("secret-token-123"))
                .expect("connect host client");
        host_client.close();
        listener.shutdown();
    }

    #[test]
    fn duplex_pipe_transport_works_with_framed_child_role_and_version_rejection() {
        let (c2s_read, c2s_write) = std::io::pipe().expect("pipe 1");
        let (s2c_read, s2c_write) = std::io::pipe().expect("pipe 2");

        let native_requests = Arc::new(NativeRequestManager::new());
        let disposed = Arc::new(AtomicBool::new(false));
        let handler = Arc::new(TestHandler {
            native_requests: Arc::clone(&native_requests),
            disposed: Arc::clone(&disposed),
            browser_events: Arc::new(Mutex::new(Vec::new())),
        });
        let shutdown = Arc::new(AtomicBool::new(false));
        let server_channel = DesktopIpcChannel::from_duplex(c2s_read, s2c_write);
        let server_handle = thread::spawn({
            let native_requests = Arc::clone(&native_requests);
            let shutdown = Arc::clone(&shutdown);
            move || {
                serve_connection(
                    server_channel,
                    &DesktopHandshakeConfig::child_pipe(),
                    handler,
                    native_requests,
                    shutdown,
                )
            }
        });

        let mut client =
            DesktopIpcClient::from_duplex(s2c_read, c2s_write, "host", "supervisor", None)
                .expect("duplex client handshake");
        // Send an incompatible protocol version -> rejected cleanly.
        client
            .send_raw_value(&json!({
                "version": 17,
                "id": "bad-v",
                "operation": "dispose",
                "payload": {},
            }))
            .expect("send mismatched version");
        let first = client
            .recv_timeout(Duration::from_secs(3))
            .expect("error message");
        assert!(matches!(first, BackendHostOutboundMessage::Error { .. }));
        let second = client
            .recv_timeout(Duration::from_secs(3))
            .expect("error reply");
        assert!(matches!(
            second,
            BackendHostOutboundMessage::Reply {
                reply_to,
                outcome: Err(_),
            } if reply_to == "bad-v"
        ));
        client.close();
        let server_res = server_handle.join().expect("join server");
        assert!(matches!(
            server_res,
            Err(DesktopIpcError::ProtocolVersionMismatch { .. })
        ));
    }

    #[test]
    fn desktop_host_control_grant_verification_enforces_exact_root_fence_and_owner() {
        let dir = tempfile::tempdir().expect("tempdir");
        let ns = dir.path().join("profile");
        let ns_str = ns.to_string_lossy().into_owned();
        let paths = resolve_host_root_paths(&ns_str);
        std::fs::create_dir_all(&paths.data_root).expect("create root");
        let generation = Uuid::new_v4().to_string();
        std::fs::write(
            &paths.owner_json_path,
            json!({
                "generation": generation,
                "kind": "desktop",
                "phase": "ready",
                "pid": 4242,
            })
            .to_string(),
        )
        .expect("write owner json");

        let grant = DesktopHostControlGrant {
            version: DESKTOP_HOST_CONTROL_VERSION,
            profile_namespace: ns_str.clone(),
            owner_generation: generation.clone(),
        };
        let ack = verify_desktop_host_control_grant(
            &grant,
            &paths.data_root,
            Some(&paths.data_fence_path),
            Some(4242),
        )
        .expect("valid grant");
        assert_eq!(ack.local_control.owner_generation, generation);
        assert_eq!(ack.local_control.version, DESKTOP_HOST_CONTROL_VERSION);

        // Wrong PID fails.
        assert!(
            verify_desktop_host_control_grant(
                &grant,
                &paths.data_root,
                Some(&paths.data_fence_path),
                Some(9999),
            )
            .is_err()
        );
        // Missing fence path fails.
        assert!(
            verify_desktop_host_control_grant(&grant, &paths.data_root, None, Some(4242)).is_err()
        );
        // Stopped owner fails.
        std::fs::write(
            &paths.owner_json_path,
            json!({
                "generation": generation,
                "kind": "desktop",
                "phase": "stopped",
                "pid": 4242,
            })
            .to_string(),
        )
        .expect("write stopped owner");
        assert!(
            verify_desktop_host_control_grant(
                &grant,
                &paths.data_root,
                Some(&paths.data_fence_path),
                Some(4242),
            )
            .is_err()
        );
    }

    #[test]
    fn native_request_timeout_clears_pending_entry() {
        let manager = NativeRequestManager::with_timeout_override(Duration::from_millis(25));
        let (rx_read, _tx_write) = std::io::pipe().expect("pipe");
        let (_rx_other, tx_other) = std::io::pipe().expect("pipe 2");
        let channel = DesktopIpcChannel::from_duplex(rx_read, tx_other);
        let sender = channel.sender();
        let req = BackendNativeRequest::new("check-for-update", json!({})).expect("req");
        let result = manager.request(&sender, req);
        assert!(matches!(result, Err(DesktopIpcError::Handler(msg)) if msg.contains("timed out")));
        assert_eq!(manager.pending_count(), 0);
    }

    #[test]
    fn authenticated_tcp_connection_uses_blocking_reads_until_shutdown() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind listener");
        let mut client =
            TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
        let (stream, _) = listener.accept().expect("accept");
        struct CountingReader {
            inner: Box<dyn Read + Send>,
            reads: Arc<AtomicUsize>,
        }
        impl Read for CountingReader {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                self.reads.fetch_add(1, Ordering::SeqCst);
                self.inner.read(buf)
            }
        }
        let reads = Arc::new(AtomicUsize::new(0));
        let mut channel = DesktopIpcChannel::from_tcp_stream(stream).expect("channel");
        channel.reader = Box::new(CountingReader {
            inner: std::mem::replace(&mut channel.reader, Box::new(io::empty())),
            reads: Arc::clone(&reads),
        });
        let native_requests = Arc::new(NativeRequestManager::new());
        let handler = Arc::new(TestHandler {
            native_requests: Arc::clone(&native_requests),
            disposed: Arc::new(AtomicBool::new(false)),
            browser_events: Arc::new(Mutex::new(Vec::new())),
        });
        let server = thread::spawn(move || {
            serve_connection(
                channel,
                &DesktopHandshakeConfig::tcp_server("secret-token-idle"),
                handler,
                native_requests,
                Arc::new(AtomicBool::new(false)),
            )
        });
        let hello = DesktopIpcHello::new("host", Some("secret-token-idle".to_owned()));
        client
            .write_all(
                &encode_json_frame(FRAME_LIMIT, &serde_json::to_vec(&hello).expect("hello"))
                    .expect("frame"),
            )
            .expect("send hello");
        let request = BackendHostRequest::CallDatabase {
            id: "db-1".into(),
            call: BackendDatabaseCall {
                name: "dbGetProjects".into(),
                payload: json!({}),
            },
        };
        client
            .write_all(
                &encode_json_frame(
                    FRAME_LIMIT,
                    &serde_json::to_vec(&request.to_value()).expect("request"),
                )
                .expect("frame"),
            )
            .expect("send request");
        client
            .set_read_timeout(Some(Duration::from_secs(3)))
            .expect("client timeout");
        let mut decoder = FrameDecoder::new(FRAME_LIMIT);
        let _ = read_one_json_frame(&mut client, &mut decoder, Duration::from_secs(3))
            .expect("server hello");
        let _ =
            read_one_json_frame(&mut client, &mut decoder, Duration::from_secs(3)).expect("reply");
        thread::sleep(Duration::from_millis(150));
        let idle_reads = reads.load(Ordering::SeqCst);
        thread::sleep(Duration::from_millis(250));
        let later_reads = reads.load(Ordering::SeqCst);
        client.shutdown(Shutdown::Both).expect("shutdown");
        assert!(server.join().expect("server thread").is_ok());
        assert_eq!(idle_reads, later_reads);
    }

    #[test]
    fn dispose_is_answered_while_a_request_is_stuck() {
        struct StuckHandler {
            started: mpsc::SyncSender<()>,
            release: Mutex<mpsc::Receiver<()>>,
        }

        impl DesktopIpcRequestHandler for StuckHandler {
            fn handle_request(
                &self,
                _request: BackendHostRequest,
                _sender: &DesktopIpcSender,
            ) -> Result<Value, String> {
                let _ = self.started.send(());
                let _ = self.release.lock().expect("release lock").recv();
                Ok(Value::Null)
            }

            fn handle_browser_event(&self, _event: BackendBrowserEvent) -> Result<(), String> {
                Ok(())
            }

            fn handle_dispose(&self) -> Result<(), String> {
                Ok(())
            }
        }

        let (started_tx, started_rx) = mpsc::sync_channel(1);
        let (release_tx, release_rx) = mpsc::channel();
        let mut listener = DesktopIpcListener::bind(
            Arc::new(StuckHandler {
                started: started_tx,
                release: Mutex::new(release_rx),
            }),
            Arc::new(NativeRequestManager::new()),
            DesktopHandshakeConfig::tcp_server("secret-token-stuck"),
        )
        .expect("bind listener");
        let mut client = DesktopIpcClient::connect_tcp(
            listener.local_addr(),
            "host",
            "supervisor",
            Some("secret-token-stuck"),
        )
        .expect("connect client");
        client
            .send_request(&BackendHostRequest::CallDatabase {
                id: "stuck".into(),
                call: BackendDatabaseCall {
                    name: "dbGetProjects".into(),
                    payload: json!({}),
                },
            })
            .expect("send request");
        started_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("the request is running");
        client
            .send_request(&BackendHostRequest::Dispose { id: "quit".into() })
            .expect("send dispose");

        let reply = client.recv_timeout(Duration::from_secs(5));
        let _ = release_tx.send(());
        assert!(
            matches!(
                &reply,
                Ok(BackendHostOutboundMessage::Reply { reply_to, outcome: Ok(_) }) if reply_to == "quit"
            ),
            "{reply:?}"
        );
        listener.shutdown();
        client.close();
    }

    #[test]
    fn shutdown_unblocks_idle_listener_and_connected_client_promptly() {
        let native_requests = Arc::new(NativeRequestManager::new());
        let disposed = Arc::new(AtomicBool::new(false));
        let handler = Arc::new(TestHandler {
            native_requests: Arc::clone(&native_requests),
            disposed: Arc::clone(&disposed),
            browser_events: Arc::new(Mutex::new(Vec::new())),
        });
        let mut listener = DesktopIpcListener::bind(
            handler,
            native_requests,
            DesktopHandshakeConfig::tcp_server("secret-token-idle"),
        )
        .expect("bind listener");
        let mut client = DesktopIpcClient::connect_tcp(
            listener.local_addr(),
            "host",
            "supervisor",
            Some("secret-token-idle"),
        )
        .expect("connect client");
        client
            .send_request(&BackendHostRequest::CallDatabase {
                id: "db-1".into(),
                call: BackendDatabaseCall {
                    name: "dbGetProjects".into(),
                    payload: json!({}),
                },
            })
            .expect("send request");
        assert!(matches!(
            client.recv_timeout(Duration::from_secs(3)),
            Ok(BackendHostOutboundMessage::Reply { reply_to, outcome: Ok(_) }) if reply_to == "db-1"
        ));

        let started = Instant::now();
        listener.shutdown();
        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(matches!(
            client.recv_timeout(Duration::from_secs(2)),
            Err(DesktopIpcError::Closed(_))
        ));
        let close_started = Instant::now();
        client.close();
        assert!(close_started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn dispose_delivers_reply_when_handle_dispose_triggers_listener_shutdown() {
        struct ShutdownTriggerHandler {
            trigger: mpsc::Sender<()>,
        }

        impl DesktopIpcRequestHandler for ShutdownTriggerHandler {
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
                let _ = self.trigger.send(());
                // Hold briefly so the listener shutdown thread reaches its connection-close
                // loop before `serve_connection_inner` sends the `Dispose` reply.
                thread::sleep(Duration::from_millis(50));
                Ok(())
            }
        }

        let native_requests = Arc::new(NativeRequestManager::new());
        let (trigger_tx, trigger_rx) = mpsc::channel();
        let handler = Arc::new(ShutdownTriggerHandler {
            trigger: trigger_tx,
        });
        let listener = Arc::new(Mutex::new(Some(
            DesktopIpcListener::bind(
                handler,
                native_requests,
                DesktopHandshakeConfig::tcp_server("secret-token-dispose-race"),
            )
            .expect("bind listener"),
        )));
        let addr = listener
            .lock()
            .expect("listener lock")
            .as_ref()
            .expect("listener present")
            .local_addr();
        let listener_bg = Arc::clone(&listener);
        let shutdown_thread = thread::spawn(move || {
            trigger_rx.recv().expect("dispose trigger");
            if let Some(mut l) = listener_bg.lock().expect("listener lock").take() {
                l.shutdown();
            }
        });

        let mut client = DesktopIpcClient::connect_tcp(
            addr,
            "host",
            "supervisor",
            Some("secret-token-dispose-race"),
        )
        .expect("connect client");
        client
            .send_request(&BackendHostRequest::Dispose {
                id: "dispose-race".into(),
            })
            .expect("send dispose");
        assert!(matches!(
            client.recv_timeout(Duration::from_secs(3)),
            Ok(BackendHostOutboundMessage::Reply { reply_to, outcome: Ok(_) }) if reply_to == "dispose-race"
        ));

        let wait_started = Instant::now();
        shutdown_thread.join().expect("shutdown thread joins");
        assert!(wait_started.elapsed() < Duration::from_secs(2));
        client.close();
    }
}
