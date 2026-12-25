//! Native Device Workspace and Device Preview service for Remote-v3.
//!
//! Provides host-owned device discovery (`adb` / `xcrun simctl` + test
//! injections), thread-scoped session leases (enforcing `410
//! device_session_expired` when unattached), frame/accessibility/input actions,
//! single-use SHA-256 preview WebSocket tickets (`dwp1_...`), loopback preview
//! HTTP proxies (`serve-emu` / `serve-sim` / `stream.avcc`), and preview
//! WebSocket tunnel dispatch.

use crate::socket::PrivateClone as _;
use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::net::{IpAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Condvar, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::watch;

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;

use crate::auth::AuthenticatedSession;
use crate::http::Connection;
use crate::http_v3::{V3DispatchContext, V3Request, V3Response};
use crate::ws::WsReservation;

mod agent;
mod android_controls;
#[cfg(any(windows, target_os = "macos", test))]
mod artifact;
mod bridge;
#[cfg(windows)]
mod hub;
#[cfg(any(windows, target_os = "macos", test))]
mod hub_endpoint;
mod ios;
#[cfg(any(target_os = "macos", test))]
mod ios_bridge;
#[cfg(any(target_os = "macos", test))]
mod ios_fold;
#[cfg(target_os = "macos")]
mod ios_hub;
#[cfg(any(target_os = "macos", test))]
mod ios_input;
#[cfg(windows)]
mod managed_preview;
#[cfg(test)]
mod managed_tests;
mod preview_input;
mod preview_metadata;

use crate::forward_registry::ForwardLifetime;

#[cfg(windows)]
pub use managed_preview::configure_hub;

#[cfg(target_os = "macos")]
pub use ios_hub::configure_hub;

#[cfg(not(any(windows, target_os = "macos")))]
pub fn configure_hub(_: PathBuf, _: PathBuf, _: String) {}

pub(crate) fn live_preview_available() -> bool {
    #[cfg(windows)]
    return managed_preview::available();
    #[cfg(target_os = "macos")]
    return ios_hub::available();
    #[cfg(not(any(windows, target_os = "macos")))]
    false
}

const DEVICE_OUTPUT_LIMIT_ERROR: &str = "Device tool output exceeded the limit";
const DEVICE_WORKSPACE_VERSION: u64 = 1;
const DEVICE_PREVIEW_VERSION: u64 = 1;
const DEVICE_LEASE_TTL_MS: u128 = 60 * 1000;
const DEVICE_PREVIEW_TICKET_TTL_MS: u128 = 30 * 1000;
const DEVICE_PREVIEW_TICKET_PREFIX: &str = "dwp1_";
const MAX_PENDING_TICKETS: usize = 256;
const MAX_TICKETS_PER_PRINCIPAL: usize = 32;
const MAX_PREVIEW_HTTP_BYTES: usize = 16 * 1024 * 1024;
const PREVIEW_HTTP_TIMEOUT: Duration = Duration::from_secs(10);

static DEVICE_WORKSPACES: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<WorkspaceState>>>>> =
    OnceLock::new();
static ANDROID_AVD_NAMES: OnceLock<Mutex<HashMap<(String, String), String>>> = OnceLock::new();

fn workspace_shutdown() -> &'static watch::Sender<bool> {
    static STOP: OnceLock<watch::Sender<bool>> = OnceLock::new();
    STOP.get_or_init(|| watch::channel(false).0)
}

pub(crate) use agent::{DeviceAgent, ThreadExists};

pub fn shutdown() {
    workspace_shutdown().send_replace(true);
    let Some(workspaces) = DEVICE_WORKSPACES.get() else {
        return;
    };
    let states = std::mem::take(&mut *workspaces.lock().unwrap_or_else(|p| p.into_inner()));
    for state in states.into_values() {
        let leases = {
            let mut st = state.lock().unwrap_or_else(|p| p.into_inner());
            st.tickets.clear();
            st.previews.clear();
            std::mem::take(&mut st.leases)
        };
        for lease in leases.values() {
            lease.cancel.send_replace(true);
        }
        for lease in leases.into_values() {
            if let Some(target) = lease.ios_target {
                target.shutdown();
            }
        }
    }
    #[cfg(windows)]
    managed_preview::shutdown();
    #[cfg(target_os = "macos")]
    ios_hub::shutdown();
}

fn state_for(base_dir: Option<&Path>) -> Arc<Mutex<WorkspaceState>> {
    let key = base_dir.map_or_else(|| PathBuf::from("__default__"), Path::to_path_buf);
    let map = DEVICE_WORKSPACES.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|p| p.into_inner());
    Arc::clone(
        guard
            .entry(key)
            .or_insert_with(|| Arc::new(Mutex::new(WorkspaceState::default()))),
    )
}

#[derive(Clone)]
struct DeviceLease {
    session: Value,
    thread_id: String,
    principal: String,
    agent_owned: bool,
    expires_at_ms: u128,
    mock_frame_png: Option<Vec<u8>>,
    android_target: Option<AndroidTarget>,
    ios_target: Option<Arc<ios::IosDevice>>,
    frames: HashMap<String, DeviceFrame>,
    cancel: watch::Sender<bool>,
    lane: Arc<Mutex<()>>,
}

#[derive(Clone, Copy)]
struct DeviceFrame {
    /// The size input coordinates refer to.
    geometry: (u32, u32),
    /// The size of the captured image in pixels.
    source: (u32, u32),
    captured: u128,
    display: Option<ios::IosDisplay>,
}

#[derive(Clone, Debug)]
struct AndroidTarget {
    transport_id: String,
    boot_id: Uuid,
}

impl AndroidTarget {
    fn advertise_controls(&self, device: &mut Value) {
        device["controls"] = json!({
            "version": 1, "bootId": self.boot_id.to_string(), "actions": android_controls::ACTIONS
        });
    }

    fn verify_boot(&self, boot_id: Uuid) -> Result<(), String> {
        if self.boot_id != boot_id {
            return Err("Device identity changed".into());
        }
        Ok(())
    }
}

/// The running device a preview is bound to.
enum PreviewTarget {
    #[cfg_attr(not(windows), allow(dead_code))]
    Android(AndroidTarget),
    #[cfg(target_os = "macos")]
    Ios { device_id: String, boot: Uuid },
}

impl PreviewTarget {
    /// Whether the same boot of the device still runs.
    fn unchanged(&self) -> bool {
        match self {
            Self::Android(target) => {
                android_boot_id(&target.transport_id, None).is_ok_and(|id| id == target.boot_id)
            }
            #[cfg(target_os = "macos")]
            Self::Ios { device_id, boot } => {
                ios_running_boot(device_id, &workspace_shutdown().subscribe())
                    .is_ok_and(|current| current == Some(*boot))
            }
        }
    }
}

struct ManagedPreview {
    #[cfg(windows)]
    owner: Arc<managed_preview::Owner>,
    #[cfg(target_os = "macos")]
    owner: Arc<ios_hub::Owner>,
    target: PreviewTarget,
    /// The device's name on the hub: an emulator serial or a simulator UDID.
    client_device: String,
    life: ForwardLifetime,
    auth_expiry: u64,
}

impl ManagedPreview {
    fn fail_control(&self) {
        self.life.revoke();
        #[cfg(windows)]
        self.owner.hub().invalidate();
    }

    fn verify_identity(&self) -> bool {
        #[cfg(windows)]
        if !self.owner.hub().alive() {
            return false;
        }
        #[cfg(target_os = "macos")]
        if !self.owner.alive() {
            return false;
        }
        if self.life.is_revoked() || now_ms() >= self.auth_expiry as u128 {
            return false;
        }
        if !self.target.unchanged() {
            self.life.revoke();
            return false;
        }
        !self.life.is_revoked()
    }
}

impl Drop for ManagedPreview {
    fn drop(&mut self) {
        self.life.revoke();
    }
}

#[cfg(any(windows, target_os = "macos", test))]
async fn watch_preview(
    state: Weak<Mutex<WorkspaceState>>,
    id: String,
    life: ForwardLifetime,
    mut stopped: watch::Receiver<bool>,
    auth_expiry: u64,
) {
    loop {
        let delay = {
            let Some(state) = state.upgrade() else { return };
            let mut st = state.lock().unwrap_or_else(|p| p.into_inner());
            let Some(preview) = st.previews.get(&id) else {
                return;
            };
            let expiry = preview.expires_at_ms.min(auth_expiry as u128);
            let delay = expiry.saturating_sub(now_ms()) as u64;
            if delay == 0
                || life.is_revoked()
                || *stopped.borrow()
                || stopped.has_changed().is_err()
            {
                st.previews.remove(&id);
                st.tickets.retain(|_, t| t.preview_id != id);
                return;
            }
            Duration::from_millis(delay)
        };
        tokio::select! {
            _ = life.revoked() => {},
            _ = stopped.changed() => {},
            _ = tokio::time::sleep(delay) => {},
        }
    }
}

struct PreviewSession {
    managed: Option<Arc<ManagedPreview>>,
    descriptor: Value,
    sockets: HashMap<String, std::sync::Weak<TcpStream>>,
    thread_id: String,
    session_id: String,
    principal: String,
    upstream_http_base: Option<String>,
    upstream_ws_url: Option<String>,
    upstream_token: Option<String>,
    expires_at_ms: u128,
}

impl Drop for PreviewSession {
    fn drop(&mut self) {
        if let Some(managed) = &self.managed {
            managed.life.revoke();
        }
        for socket in self.sockets.values().filter_map(std::sync::Weak::upgrade) {
            let _ = socket.shutdown(std::net::Shutdown::Both);
        }
    }
}

#[derive(Clone)]
pub struct PreviewTicketBinding {
    device: Option<String>,
    control: bool,
    pub principal: String,
    pub thread_id: String,
    pub session_id: String,
    pub preview_id: String,
    pub channel: String,
    pub upstream_ws_url: Option<String>,
    pub upstream_token: Option<String>,
    expires_at_ms: u128,
}

type DeviceInventory = (Vec<Value>, Vec<Value>);

#[derive(Default)]
struct DeviceDiscovery {
    result: Mutex<Option<Result<Arc<DeviceInventory>, ()>>>,
    ready: Condvar,
}

impl DeviceDiscovery {
    fn wait(&self) -> Result<Arc<DeviceInventory>, ()> {
        let mut result = self.result.lock().unwrap_or_else(|p| p.into_inner());
        loop {
            if let Some(result) = result.as_ref() {
                return result.clone();
            }
            result = self.ready.wait(result).unwrap_or_else(|p| p.into_inner());
        }
    }
}

#[derive(Default)]
struct WorkspaceState {
    generation: String,
    leases: HashMap<String, DeviceLease>,
    previews: HashMap<String, PreviewSession>,
    tickets: HashMap<String, PreviewTicketBinding>,
    injected_devices: Vec<Value>,
    inventory: Option<Vec<Value>>,
    discovery: Option<Arc<DeviceDiscovery>>,
    android_starting: HashMap<String, Uuid>,
    android_start_failures: HashMap<String, String>,
    lanes: HashMap<String, Weak<Mutex<()>>>,
    /// Whether a thread is releasing lapsed agent leases.
    sweeping: bool,
}

impl WorkspaceState {
    fn begin_discovery(&mut self) -> (Arc<DeviceDiscovery>, bool) {
        if let Some(discovery) = &self.discovery {
            return (Arc::clone(discovery), false);
        }
        let discovery = Arc::new(DeviceDiscovery::default());
        self.discovery = Some(Arc::clone(&discovery));
        (discovery, true)
    }

    fn ensure_init(&mut self) {
        if self.generation.is_empty() {
            self.generation = Uuid::new_v4().to_string();
        }
        let now = now_ms();
        self.leases.retain(|_, l| {
            if l.expires_at_ms <= now {
                l.cancel.send_replace(true);
                false
            } else {
                true
            }
        });
        self.lanes.retain(|_, lane| lane.strong_count() > 0);
        self.previews.retain(|_, p| {
            p.expires_at_ms > now
                && self.leases.get(&p.session_id).is_some_and(|lease| {
                    lease.thread_id == p.thread_id && lease.principal == p.principal
                })
        });
        self.tickets
            .retain(|_, t| t.expires_at_ms > now && self.previews.contains_key(&t.preview_id));
    }

    /// A client's own request, which keeps its lease alive.
    fn require_lease(
        &mut self,
        thread_id: &str,
        session_id: &str,
        principal: &str,
        require_control: bool,
    ) -> Result<&mut DeviceLease, V3Response> {
        self.checked_lease(thread_id, session_id, principal, require_control, true)
    }

    fn checked_lease(
        &mut self,
        thread_id: &str,
        session_id: &str,
        principal: &str,
        require_control: bool,
        renew: bool,
    ) -> Result<&mut DeviceLease, V3Response> {
        self.ensure_init();
        let Some(lease) = self.leases.get_mut(session_id) else {
            return Err(V3Response::error(
                410,
                "device_session_expired",
                "Device session has expired or is not attached.",
            ));
        };
        if lease.thread_id != thread_id || principal.is_empty() || lease.principal != principal {
            return Err(V3Response::error(
                410,
                "device_session_expired",
                "Device session does not belong to this caller.",
            ));
        }
        if require_control && lease.session.get("access").and_then(Value::as_str) != Some("control")
        {
            return Err(V3Response::error(
                403,
                "device_control_forbidden",
                "Device session was attached read-only.",
            ));
        }
        if renew {
            lease.expires_at_ms = now_ms() + DEVICE_LEASE_TTL_MS;
            lease.session["expiresAt"] = json!(lease.expires_at_ms as u64);
        }
        Ok(lease)
    }
}

fn discover_inventory(
    state: &Mutex<WorkspaceState>,
    discover: impl FnOnce() -> DeviceInventory,
) -> Result<Arc<DeviceInventory>, ()> {
    let (discovery, owner) = state
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .begin_discovery();
    if !owner {
        return discovery.wait();
    }
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(discover))
        .map(Arc::new)
        .map_err(|_| ());
    {
        let mut state = state.lock().unwrap_or_else(|p| p.into_inner());
        if let Ok(inventory) = &result {
            for device in &inventory.0 {
                if device["platform"] == "android"
                    && device["state"] == "running"
                    && let Some(name) = device["name"].as_str()
                {
                    state.android_starting.remove(name);
                    state.android_start_failures.remove(name);
                }
            }
            state.inventory = Some(inventory.0.clone());
        }
        *discovery.result.lock().unwrap_or_else(|p| p.into_inner()) = Some(result.clone());
        state.discovery = None;
    }
    discovery.ready.notify_all();
    result
}

/// Inject synthetic devices into a workspace instance (for hermetic tests).
pub fn register_mock_devices_for_test(base_dir: Option<&Path>, devices: Vec<Value>) {
    let st = state_for(base_dir);
    let mut guard = st.lock().unwrap_or_else(|p| p.into_inner());
    guard.ensure_init();
    guard.injected_devices = devices;
}

fn public_device(device: &Value) -> Value {
    let mut out = json!({});
    for key in [
        "id",
        "name",
        "platform",
        "state",
        "input",
        "accessibility",
        "foldable",
    ] {
        if let Some(value) = device.get(key) {
            out[key] = value.clone();
        }
    }
    if let Some(controls) = device.get("controls") {
        let mut safe = json!({});
        for key in ["version", "bootId", "actions"] {
            if let Some(value) = controls.get(key) {
                safe[key] = value.clone();
            }
        }
        out["controls"] = safe;
    }
    out
}

fn public_session(session: &Value) -> Value {
    let mut out = session.clone();
    if let Some(device) = session.get("device") {
        out["device"] = public_device(device);
    }
    out
}

pub fn handle_device_route(
    route_id: &str,
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    session: Option<&AuthenticatedSession>,
    strip_fold: impl Fn(&V3Request<'_>, &mut Value),
) -> V3Response {
    let Some(session) = session.filter(|session| !session.session_id.is_empty()) else {
        return V3Response::error(401, "unauthorized", "Authentication is required.");
    };
    let authorize = |control| authorize_device(ctx, &session.session_id, control);
    let caller = Caller {
        principal: &session.session_id,
        base_dir: ctx.base_dir,
        authorize: &authorize,
        can_operate: session
            .scopes
            .iter()
            .any(|scope| scope == "session:operate"),
        renews: true,
    };
    device_route(route_id, req, &caller, params, strip_fold)
}

/// Who asks, and how their right to ask is checked again before each effect.
struct Caller<'a> {
    principal: &'a str,
    base_dir: Option<&'a Path>,
    /// `true` asks for control.
    authorize: &'a dyn Fn(bool) -> Result<(), V3Response>,
    can_operate: bool,
    /// Whether using a lease extends it.
    renews: bool,
}

/// The device requests of a client, and of a thread's agent.
fn device_route(
    route_id: &str,
    req: &V3Request<'_>,
    caller: &Caller<'_>,
    params: &BTreeMap<String, String>,
    strip_fold: impl Fn(&V3Request<'_>, &mut Value),
) -> V3Response {
    let principal = caller.principal;
    let st_arc = state_for(caller.base_dir);
    let lock = || st_arc.lock().unwrap_or_else(|p| p.into_inner());
    {
        let mut st = lock();
        st.ensure_init();
    }
    match route_id {
        "device-inventory" | "device-create-duo" => {
            if route_id == "device-create-duo" {
                if let Err(r) = (caller.authorize)(true) {
                    return r;
                }
                if !cfg!(target_os = "macos") || !lock().injected_devices.is_empty() {
                    return V3Response::error(
                        501,
                        "duo_unavailable",
                        "iPhone Duo simulators require a macOS host with Xcode 27.1 or newer.",
                    );
                }
                // CoreSimulator is shared by every workspace on this host.
                static CREATE: Mutex<()> = Mutex::new(());
                let _guard = CREATE.lock().unwrap_or_else(|p| p.into_inner());
                let cancel = workspace_shutdown().subscribe();
                let result = ios::create_duo(&cancel, || {
                    (caller.authorize)(true).map_err(|_| "Device access revoked".to_owned())
                });
                if let Err(r) = (caller.authorize)(true) {
                    return r;
                }
                if let Err(msg) = result {
                    return if msg == ios::NO_DUO_RUNTIME {
                        V3Response::error(400, "duo_runtime_unavailable", &msg)
                    } else {
                        V3Response::error(502, "duo_unavailable", &msg)
                    };
                }
                let pending = lock().discovery.clone();
                if let Some(discovery) = pending {
                    let _ = discovery.wait();
                }
            }
            let inventory = match discover_inventory(&st_arc, || {
                let injected = lock().injected_devices.clone();
                if injected.is_empty() {
                    let (starting, failures) = {
                        let st = lock();
                        (
                            st.android_starting.keys().cloned().collect::<Vec<_>>(),
                            st.android_start_failures
                                .values()
                                .cloned()
                                .collect::<Vec<_>>(),
                        )
                    };
                    let (devices, mut platforms) = discover_host_devices(&starting);
                    if !failures.is_empty()
                        && let Some(platform) =
                            platforms.iter_mut().find(|p| p["platform"] == "android")
                    {
                        platform["diagnostic"] =
                            json!(failures.join("\n").chars().take(2000).collect::<String>());
                    }
                    (devices, platforms)
                } else {
                    let platforms = ["android", "ios"]
                        .into_iter()
                        .map(|platform| json!({"platform": platform, "status": "ready"}))
                        .collect();
                    (injected, platforms)
                }
            }) {
                Ok(inventory) => inventory,
                Err(()) => {
                    return V3Response::error(
                        502,
                        "device_discovery_failed",
                        "Device discovery failed.",
                    );
                }
            };
            let generation = lock().generation.clone();
            let platforms = &inventory.1;
            let mut devices: Vec<Value> = inventory.0.iter().map(public_device).collect();
            for device in &mut devices {
                strip_fold(req, device);
            }
            V3Response::json(
                200,
                json!({
                    "version": DEVICE_WORKSPACE_VERSION, "generation": generation,
                    "platforms": platforms, "devices": devices,
                }),
            )
        }
        "device-attach" => {
            let thread_id = match V3DispatchContext::path_param(params, "threadId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let body = match req.json_body() {
                Ok(v) => v,
                Err(r) => return r,
            };
            let Some(device_id) = body
                .get("deviceId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                return V3Response::error(400, "invalid_request", "deviceId is required.");
            };
            let access = body.get("access").and_then(Value::as_str).unwrap_or("");
            let agent_access = body
                .get("agentAccess")
                .and_then(Value::as_str)
                .unwrap_or("");
            if body.get("version").and_then(Value::as_u64) != Some(DEVICE_WORKSPACE_VERSION)
                || !matches!(access, "view" | "control")
                || !matches!(agent_access, "none" | "view" | "control")
                || (agent_access == "control" && access != "control")
            {
                return V3Response::error(400, "invalid_request", "Invalid device attachment.");
            }
            let mut st = lock();
            st.ensure_init();
            if body.get("generation").and_then(Value::as_str) != Some(st.generation.as_str()) {
                return V3Response::error(
                    409,
                    "stale_device_generation",
                    "Refresh the device inventory.",
                );
            }
            let Some(device) = st
                .inventory
                .as_ref()
                .and_then(|devices| {
                    devices
                        .iter()
                        .find(|d| d.get("id").and_then(Value::as_str) == Some(device_id))
                })
                .cloned()
            else {
                return V3Response::error(404, "device_not_found", "Refresh the device inventory.");
            };
            let injected = !st.injected_devices.is_empty();
            let generation = st.generation.clone();
            drop(st);
            let ios_target = if !injected && device["platform"] == "ios" && device["input"] == true
            {
                match ios::IosDevice::bind(device_id, device["foldable"] == true) {
                    Ok(target) => Some(Arc::new(target)),
                    Err(_) => {
                        return V3Response::error(
                            409,
                            "device_identity_changed",
                            "Refresh the device inventory and attach again.",
                        );
                    }
                }
            } else {
                None
            };
            let android_target = if !injected
                && device.get("platform").and_then(Value::as_str) == Some("android")
                && device.get("state").and_then(Value::as_str) == Some("running")
            {
                match bind_android_target(&device) {
                    Ok(target) => Some(target),
                    Err(_) => {
                        return V3Response::error(
                            409,
                            "device_identity_changed",
                            "Refresh the device inventory and attach again.",
                        );
                    }
                }
            } else {
                None
            };
            if android_target.is_some()
                && let Err(response) = (caller.authorize)(access == "control")
            {
                return response;
            }
            let mut st = lock();
            st.ensure_init();
            if *workspace_shutdown().borrow() {
                return V3Response::error(503, "host_stopping", "Host is shutting down.");
            }
            if st.generation != generation
                || !st
                    .inventory
                    .as_ref()
                    .is_some_and(|devices| devices.contains(&device))
            {
                return V3Response::error(
                    409,
                    "stale_device_generation",
                    "Refresh the device inventory.",
                );
            }
            let previous: Vec<String> = st
                .leases
                .iter()
                .filter(|(_, l)| l.thread_id == thread_id && l.principal == principal)
                .map(|(id, _)| id.clone())
                .collect();
            if access == "control"
                && st.leases.iter().any(|(id, l)| {
                    !previous.contains(id)
                        && l.session.pointer("/device/id").and_then(Value::as_str)
                            == Some(device_id)
                        && l.session.get("access").and_then(Value::as_str) == Some("control")
                })
            {
                return V3Response::error(
                    409,
                    "device_busy",
                    "Another client controls this device.",
                );
            }
            if st.leases.len() - previous.len() >= 32 {
                return V3Response::error(429, "device_session_limit", "Too many device sessions.");
            }
            for id in previous {
                if let Some(lease) = st.leases.remove(&id) {
                    lease.cancel.send_replace(true);
                }
                st.previews.retain(|_, p| p.session_id != id);
            }
            let id = Uuid::new_v4().to_string();
            let expires_at = now_ms() + DEVICE_LEASE_TTL_MS;
            let mut device = device;
            if let Some(target) = &android_target {
                target.advertise_controls(&mut device);
            }
            let dev_session = json!({
                "version": DEVICE_WORKSPACE_VERSION, "generation": st.generation,
                "id": id, "threadId": thread_id, "device": device,
                "access": access, "agentAccess": agent_access, "expiresAt": expires_at as u64,
            });
            let lane = st
                .lanes
                .get(device_id)
                .and_then(Weak::upgrade)
                .unwrap_or_else(|| {
                    let lane = Arc::new(Mutex::new(()));
                    st.lanes.insert(device_id.to_owned(), Arc::downgrade(&lane));
                    lane
                });
            let (cancel, _) = watch::channel(false);
            st.leases.insert(
                id,
                DeviceLease {
                    session: dev_session.clone(),
                    thread_id: thread_id.to_owned(),
                    principal: principal.to_owned(),
                    agent_owned: false,
                    expires_at_ms: expires_at,
                    mock_frame_png: device
                        .get("mockFrameBase64")
                        .and_then(Value::as_str)
                        .filter(|s| s.len() <= 24 * 1024 * 1024)
                        .and_then(|s| STANDARD.decode(s).ok()),
                    android_target,
                    ios_target,
                    frames: HashMap::new(),
                    cancel,
                    lane,
                },
            );
            let mut out = public_session(&dev_session);
            strip_fold(req, &mut out["device"]);
            V3Response::json(200, out)
        }
        "device-adopt-session" => {
            let thread_id = match V3DispatchContext::path_param(params, "threadId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let mut st = lock();
            st.ensure_init();
            let found = st.leases.values_mut().find(|l| {
                l.thread_id == thread_id
                    && l.agent_owned
                    && l.principal == format!("agent:{thread_id}")
            });
            if found
                .as_ref()
                .is_some_and(|lease| lease.session["access"] == "control")
                && !caller.can_operate
            {
                return V3Response::error(
                    403,
                    "insufficient_scope",
                    "Device control requires operate access.",
                );
            }
            let found = found.map(|l| {
                // Still the agent's: its tools keep using and renewing it.
                l.principal = principal.to_owned();
                l.expires_at_ms = now_ms() + DEVICE_LEASE_TTL_MS;
                l.session["expiresAt"] = json!(l.expires_at_ms as u64);
                public_session(&l.session)
            });
            V3Response::json(200, json!({ "session": found }))
        }
        "device-frame" | "device-inspect" | "device-action" => {
            let thread_id = match V3DispatchContext::path_param(params, "threadId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let session_id = match V3DispatchContext::path_param(params, "sessionId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let body = if route_id == "device-action" {
                match req.json_body() {
                    Ok(v) => v,
                    Err(r) => return r,
                }
            } else {
                Value::Null
            };
            let mut st = lock();
            let lease = match st.checked_lease(
                thread_id,
                session_id,
                principal,
                route_id == "device-action",
                caller.renews,
            ) {
                Ok(l) => l,
                Err(r) => return r,
            };
            let platform = lease
                .session
                .pointer("/device/platform")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let device_id = lease
                .session
                .pointer("/device/id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            if matches!(
                route_id,
                "device-action" | "device-inspect" | "device-frame"
            ) {
                let lane = Arc::clone(&lease.lane);
                drop(st);
                let _guard = lane.lock().unwrap_or_else(|p| p.into_inner());
                let mut st = lock();
                let lease = match st.checked_lease(
                    thread_id,
                    session_id,
                    principal,
                    route_id == "device-action",
                    caller.renews,
                ) {
                    Ok(l) => l,
                    Err(r) => return r,
                };
                if let Err(r) = (caller.authorize)(route_id == "device-action") {
                    return r;
                }
                let cancel = lease.cancel.subscribe();
                let ios_target = lease.ios_target.clone();
                let needs_android_binding = platform == "android"
                    && lease.android_target.is_none()
                    && st.injected_devices.is_empty()
                    && !(route_id == "device-action"
                        && body.get("kind").and_then(Value::as_str) == Some("start"));
                if needs_android_binding {
                    let current = st
                        .inventory
                        .as_ref()
                        .and_then(|devices| {
                            devices.iter().find(|device| {
                                device.get("id").and_then(Value::as_str) == Some(device_id.as_str())
                                    && device.get("state").and_then(Value::as_str)
                                        == Some("running")
                            })
                        })
                        .cloned();
                    let Some(current) = current else {
                        return V3Response::error(
                            409,
                            "device_not_running",
                            "Refresh the inventory after the emulator starts.",
                        );
                    };
                    drop(st);
                    let target = match bind_android_target(&current) {
                        Ok(target) => target,
                        Err(_) => {
                            return V3Response::error(
                                409,
                                "device_identity_changed",
                                "Refresh the device inventory and attach again.",
                            );
                        }
                    };
                    st = lock();
                    if !st
                        .inventory
                        .as_ref()
                        .is_some_and(|devices| devices.contains(&current))
                    {
                        return V3Response::error(
                            409,
                            "stale_device_generation",
                            "Refresh the device inventory.",
                        );
                    }
                    let lease = match st.checked_lease(
                        thread_id,
                        session_id,
                        principal,
                        route_id == "device-action",
                        caller.renews,
                    ) {
                        Ok(lease) => lease,
                        Err(r) => return r,
                    };
                    lease.session["device"] = current;
                    target.advertise_controls(&mut lease.session["device"]);
                    lease.android_target = Some(target);
                }
                let lease = match st.checked_lease(
                    thread_id,
                    session_id,
                    principal,
                    route_id == "device-action",
                    caller.renews,
                ) {
                    Ok(lease) => lease,
                    Err(r) => return r,
                };
                let android_target = lease.android_target.clone();
                if route_id == "device-frame" {
                    let _slot = match device_frame_slot() {
                        Ok(slot) => slot,
                        Err(r) => return r,
                    };
                    let mock = lease.mock_frame_png.clone();
                    let foldable = platform == "ios"
                        && lease.session["device"]["foldable"] == true
                        && mock.is_none();
                    drop(st);
                    let display = if foldable {
                        match ios::active_display(&device_id, Some(&cancel)) {
                            Ok(display) => Some(display),
                            Err(msg) => return V3Response::error(502, "device_frame_failed", &msg),
                        }
                    } else {
                        None
                    };
                    let bytes = match mock {
                        Some(bytes) => bytes,
                        None => match capture_device_frame(
                            &platform,
                            &device_id,
                            display.map(|d| d.id),
                            android_target.as_ref(),
                            Some(&cancel),
                        ) {
                            Ok(bytes) => bytes,
                            Err(msg) => return V3Response::error(502, "device_frame_failed", &msg),
                        },
                    };
                    let (jpeg, width, height, source_width, source_height) =
                        match encode_device_frame(&bytes) {
                            Ok(frame) => frame,
                            Err(msg) => return V3Response::error(502, "device_frame_failed", &msg),
                        };
                    let geometry = match (display, ios_target.as_ref()) {
                        (Some(panel), _) => {
                            if ios::active_display(&device_id, Some(&cancel)) != Ok(panel)
                                || panel.width.cmp(&panel.height)
                                    != source_width.cmp(&source_height)
                            {
                                return V3Response::error(
                                    409,
                                    "stale_frame",
                                    "The display changed. Capture a fresh frame.",
                                );
                            }
                            (panel.width, panel.height)
                        }
                        (None, Some(target)) => match target.geometry(Some(&cancel)) {
                            // idb keeps reporting the upright size of a
                            // simulator that was turned on its side.
                            Ok((w, h)) if w.cmp(&h) == source_width.cmp(&source_height) => (w, h),
                            Ok((w, h)) => (h, w),
                            Err(msg) => return V3Response::error(502, "device_frame_failed", &msg),
                        },
                        (None, None) => (source_width, source_height),
                    };
                    let mut st = lock();
                    let lease = match st.checked_lease(
                        thread_id,
                        session_id,
                        principal,
                        false,
                        caller.renews,
                    ) {
                        Ok(l) => l,
                        Err(r) => return r,
                    };
                    if let Err(r) = (caller.authorize)(false) {
                        return r;
                    }
                    let id = Uuid::new_v4().to_string();
                    let captured = now_ms();
                    if lease.frames.len() >= 4 {
                        lease.frames.clear();
                    }
                    lease.frames.insert(
                        id.clone(),
                        DeviceFrame {
                            geometry,
                            source: (source_width, source_height),
                            captured,
                            display,
                        },
                    );
                    return V3Response::json(
                        200,
                        json!({
                            "version": 1, "id": id, "capturedAt": captured as u64,
                            "mimeType": "image/jpeg", "base64": STANDARD.encode(jpeg),
                            "width": width, "height": height
                        }),
                    );
                }
                if route_id == "device-inspect" {
                    let available = lease
                        .session
                        .pointer("/device/accessibility")
                        .and_then(Value::as_bool)
                        == Some(true);
                    drop(st);
                    if !available && platform == "ios" {
                        return V3Response::error(
                            409,
                            "missing_idb",
                            "Install Meta idb and idb_companion on the macOS host for simulator input and accessibility.",
                        );
                    }
                    if !available {
                        return V3Response::error(
                            501,
                            "device_inspection_unavailable",
                            "Device inspection is unavailable.",
                        );
                    }
                    let (format, inspection) = match ios_target.as_ref() {
                        Some(target) => ("ios-idb-json", target.inspect(Some(&cancel))),
                        None => (
                            "android-uiautomator-xml",
                            inspect_android_device(&platform, android_target.as_ref(), &cancel),
                        ),
                    };
                    let mut st = lock();
                    if let Err(r) =
                        st.checked_lease(thread_id, session_id, principal, false, caller.renews)
                    {
                        return r;
                    }
                    if let Err(r) = (caller.authorize)(false) {
                        return r;
                    }
                    return match inspection {
                        Ok(text) => V3Response::json(
                            200,
                            json!({
                                "version": 1, "format": format, "text": text
                            }),
                        ),
                        Err("inspection_too_large") => V3Response::error(
                            413,
                            "inspection_too_large",
                            "Accessibility hierarchy exceeds the inspection limit.",
                        ),
                        Err(_) => V3Response::error(
                            502,
                            "inspection_unavailable",
                            "No accessibility hierarchy was returned.",
                        ),
                    };
                }
                if body["kind"] == "fold" || (body["kind"] == "control" && platform == "ios") {
                    let controls = lease.session["device"]["controls"].clone();
                    drop(st);
                    return control_foldable(&device_id, &controls, &body, &cancel, || {
                        lock().checked_lease(
                            thread_id,
                            session_id,
                            principal,
                            true,
                            caller.renews,
                        )?;
                        (caller.authorize)(true)
                    });
                }
                if body["kind"] == "control" {
                    if body["version"] != 1
                        || body.as_object().is_none_or(|o| o.len() != 3)
                        || !body["control"].is_object()
                    {
                        return V3Response::error(
                            400,
                            "invalid_request",
                            "Invalid device control.",
                        );
                    }
                    let Some(target) = android_target else {
                        return V3Response::error(
                            501,
                            "device_control_unavailable",
                            "This control is unavailable.",
                        );
                    };
                    let advertised = lease.session["device"]["controls"]["actions"].clone();
                    drop(st);
                    let result = android_controls::execute(&body["control"], &advertised, |args| {
                        target
                            .verify_boot(android_boot_id(&target.transport_id, Some(&cancel))?)?;
                        lock()
                            .checked_lease(thread_id, session_id, principal, true, caller.renews)
                            .map_err(|_| "Device lease expired".to_owned())?;
                        (caller.authorize)(true).map_err(|_| "Device access revoked".to_owned())?;
                        let mut command = android_command(&target.transport_id);
                        command.args(args);
                        run_device_command_cancellable(command, 1024 * 1024, Some(&cancel))
                    });
                    let controls = match result {
                        Ok(controls) => controls,
                        Err(msg) if msg == "Android control is unavailable" => {
                            return V3Response::error(501, "device_control_unavailable", &msg);
                        }
                        Err(msg) if msg == "Invalid Android control" => {
                            return V3Response::error(400, "invalid_request", &msg);
                        }
                        Err(msg) if msg == "Device identity changed" => {
                            return V3Response::error(409, "device_identity_changed", &msg);
                        }
                        Err(msg) => return V3Response::error(502, "device_action_failed", &msg),
                    };
                    if body["control"]["type"] == "powerOff" {
                        let mut st = lock();
                        st.leases.retain(|_, lease| {
                            if lease.session["device"]["id"] == device_id {
                                lease.cancel.send_replace(true);
                                return false;
                            }
                            true
                        });
                        st.ensure_init();
                    }
                    let mut response = json!({"version":1,"delivered":true});
                    if let Some(controls) = controls {
                        response["controls"] = controls;
                    }
                    return V3Response::json(200, response);
                }
                let mock = lease.mock_frame_png.is_some();
                if body.get("kind").and_then(Value::as_str) == Some("start") {
                    if body.as_object().is_none_or(|body| body.len() != 1) {
                        return V3Response::error(400, "invalid_request", "Invalid start action.");
                    }
                    if platform == "android" {
                        drop(st);
                        if let Err(r) = (caller.authorize)(true) {
                            return r;
                        }
                        let mut st = lock();
                        if let Err(r) =
                            st.checked_lease(thread_id, session_id, principal, true, caller.renews)
                        {
                            return r;
                        }
                        if !st.injected_devices.is_empty() {
                            if let Some(lease) = st.leases.get_mut(session_id) {
                                lease.session["device"]["state"] = json!("running");
                            }
                            return V3Response::json(200, json!({"version": 1, "delivered": true}));
                        }
                        let state = match start_android_avd(&st_arc, &mut st, &device_id) {
                            Ok(state) => state,
                            Err(error) => {
                                return V3Response::error(502, "device_action_failed", &error);
                            }
                        };
                        if let Some(lease) = st.leases.get_mut(session_id) {
                            lease.session["device"]["state"] = json!(state);
                        }
                        return V3Response::json(200, json!({"version": 1, "delivered": true}));
                    }
                    drop(st);
                    let args = match ios_start_args(&platform, &device_id) {
                        Ok(args) => args,
                        Err(_) => {
                            return V3Response::error(
                                501,
                                "device_control_unavailable",
                                "Simulator start is unavailable.",
                            );
                        }
                    };
                    let mut st = lock();
                    if let Err(r) =
                        st.checked_lease(thread_id, session_id, principal, true, caller.renews)
                    {
                        return r;
                    }
                    drop(st);
                    if let Err(r) = (caller.authorize)(true) {
                        return r;
                    }
                    let state = if mock {
                        "running"
                    } else {
                        let current = match ios_simulator_current_state(&device_id, &cancel) {
                            Ok(state) => state,
                            Err(error) => {
                                return V3Response::error(502, "device_action_failed", &error);
                            }
                        };
                        if current == "stopped" {
                            let mut st = lock();
                            if let Err(r) = st.checked_lease(
                                thread_id,
                                session_id,
                                principal,
                                true,
                                caller.renews,
                            ) {
                                return r;
                            }
                            drop(st);
                            if let Err(r) = (caller.authorize)(true) {
                                return r;
                            }
                            if let Err(error) = start_ios_simulator(args, &cancel) {
                                return V3Response::error(502, "device_action_failed", &error);
                            }
                            match ios_simulator_current_state(&device_id, &cancel) {
                                Ok(state) => state,
                                Err(error) => {
                                    return V3Response::error(502, "device_action_failed", &error);
                                }
                            }
                        } else {
                            current
                        }
                    };
                    let mut st = lock();
                    if let Err(r) =
                        st.checked_lease(thread_id, session_id, principal, true, caller.renews)
                    {
                        return r;
                    }
                    if let Err(r) = (caller.authorize)(true) {
                        return r;
                    }
                    if let Some(lease) = st.leases.get_mut(session_id) {
                        lease.session["device"]["state"] = json!(state);
                        #[cfg(target_os = "macos")]
                        if !mock {
                            ios_fold::advertise(&mut lease.session["device"]);
                        }
                    }
                    if let Some(device) = st.inventory.as_mut().and_then(|devices| {
                        devices.iter_mut().find(|device| device["id"] == device_id)
                    }) {
                        device["state"] = json!(state);
                        #[cfg(target_os = "macos")]
                        if !mock {
                            ios_fold::advertise(device);
                        }
                    }
                    return V3Response::json(200, json!({"version": 1, "delivered": true}));
                }
                if platform == "ios" && ios_target.is_none() && !mock {
                    return V3Response::error(
                        409,
                        "device_control_unavailable",
                        "This host does not provide input for the selected device.",
                    );
                }
                let frame = if matches!(
                    body.get("kind").and_then(Value::as_str),
                    Some("tap" | "swipe")
                ) {
                    let Some(frame_id) = body.get("frameId").and_then(Value::as_str) else {
                        return V3Response::error(400, "invalid_request", "Frame ID is required.");
                    };
                    let Some(&frame) = lease.frames.get(frame_id) else {
                        return V3Response::error(409, "stale_frame", "Capture a fresh frame.");
                    };
                    if now_ms().saturating_sub(frame.captured) > 10_000 {
                        return V3Response::error(409, "stale_frame", "Capture a fresh frame.");
                    }
                    Some(frame)
                } else {
                    None
                };
                let geometry = frame.map(|f| f.geometry);
                drop(st);
                if mock {
                    return V3Response::json(200, json!({"version": 1, "delivered": true}));
                }
                // A foldable's panel is compared right before the input instead.
                if let Some(expected) = frame.filter(|f| f.display.is_none()).map(|f| f.source) {
                    let _slot = match device_frame_slot() {
                        Ok(slot) => slot,
                        Err(r) => return r,
                    };
                    let bytes = match capture_device_frame(
                        &platform,
                        &device_id,
                        None,
                        android_target.as_ref(),
                        Some(&cancel),
                    ) {
                        Ok(bytes) => bytes,
                        Err(msg) => return V3Response::error(502, "device_frame_failed", &msg),
                    };
                    let dimensions = image::ImageReader::with_format(
                        std::io::Cursor::new(bytes),
                        image::ImageFormat::Png,
                    )
                    .into_dimensions();
                    if dimensions.ok() != Some(expected) {
                        return V3Response::error(
                            409,
                            "stale_frame",
                            "The device rotated. Capture a fresh frame.",
                        );
                    }
                }
                if let Some(target) = ios_target {
                    return match target.input(
                        &body,
                        geometry,
                        frame.and_then(|f| f.display),
                        Some(&cancel),
                        || {
                            lock()
                                .checked_lease(
                                    thread_id,
                                    session_id,
                                    principal,
                                    true,
                                    caller.renews,
                                )
                                .map_err(|_| "Device lease expired".to_owned())?;
                            (caller.authorize)(true).map_err(|_| "Device access revoked".to_owned())
                        },
                    ) {
                        Ok(()) => V3Response::json(200, json!({"version": 1, "delivered": true})),
                        Err(msg) if msg == "stale_frame" => {
                            V3Response::error(409, "stale_frame", "Capture a fresh frame.")
                        }
                        Err(msg) => V3Response::error(502, "device_action_failed", &msg),
                    };
                }
                let mut st = lock();
                if let Err(r) =
                    st.checked_lease(thread_id, session_id, principal, true, caller.renews)
                {
                    return r;
                }
                drop(st);
                if let Err(r) = (caller.authorize)(true) {
                    return r;
                }
                return match execute_device_action(
                    &platform,
                    &device_id,
                    android_target.as_ref(),
                    &body,
                    geometry,
                    Some(&cancel),
                    || (caller.authorize)(true).map_err(|_| "Device access revoked".to_owned()),
                ) {
                    Ok(()) => V3Response::json(200, json!({"version": 1, "delivered": true})),
                    Err(msg) => V3Response::error(502, "device_action_failed", &msg),
                };
            }
            V3Response::error(404, "not_found", "Device route not found.")
        }
        "device-detach" => {
            let thread_id = match V3DispatchContext::path_param(params, "threadId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let session_id = match V3DispatchContext::path_param(params, "sessionId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let mut st = lock();
            if let Some(lease) = st.leases.get(session_id)
                && lease.thread_id == thread_id
                && lease.principal == principal
            {
                let lease = st.leases.remove(session_id);
                if let Some(lease) = &lease {
                    lease.cancel.send_replace(true);
                }
                st.previews
                    .retain(|_, p| !(p.thread_id == thread_id && p.session_id == session_id));
                drop(st);
                if let Some(lease) = lease {
                    drop(lease.lane.lock().unwrap_or_else(|p| p.into_inner()));
                }
            }
            V3Response::json(200, json!({ "ok": true }))
        }
        _ => V3Response::error(404, "not_found", "Device route not found."),
    }
}

fn preview_scopes(control: bool) -> &'static [&'static str] {
    if control {
        &["session:read", "session:operate"]
    } else {
        &["session:read"]
    }
}

#[cfg(target_os = "macos")]
fn preview_expired() -> V3Response {
    V3Response::error(
        410,
        "device_preview_expired",
        "Device-preview access expired.",
    )
}

/// Binds a live preview to the simulator's current boot, starting its hub if
/// none runs yet.
#[cfg(target_os = "macos")]
fn open_ios_preview(
    ctx: &V3DispatchContext<'_>,
    principal: &str,
    scopes: &[&str],
    device_id: &str,
    cancel: &watch::Receiver<bool>,
) -> Result<Arc<ManagedPreview>, V3Response> {
    if !live_preview_available() {
        return Err(V3Response::error(
            501,
            "device_preview_unavailable",
            "This device has no live preview.",
        ));
    }
    let unavailable =
        |message: String| V3Response::error(503, "device_preview_unavailable", &message);
    let auth = ctx.auth.ok_or_else(preview_expired)?;
    auth.authenticate_session(principal, scopes)
        .map_err(V3Response::from_auth)?;
    let udid = device_id.strip_prefix("ios:").unwrap_or_default();
    let boot = ios_running_boot(device_id, cancel)
        .map_err(unavailable)?
        .ok_or_else(|| {
            V3Response::error(
                409,
                "device_not_running",
                "Start the simulator before opening a live preview.",
            )
        })?;
    let owner = ios_hub::acquire(udid, boot, cancel).map_err(unavailable)?;
    let auth_expiry = auth
        .session_expiry_ms(principal)
        .ok_or_else(preview_expired)?;
    let life = ForwardLifetime::new(0, None);
    if !auth.register_media_lifetime(principal, &life, auth_expiry) {
        return Err(preview_expired());
    }
    let active = Arc::new(ManagedPreview {
        owner,
        target: PreviewTarget::Ios {
            device_id: device_id.to_owned(),
            boot,
        },
        client_device: udid.to_owned(),
        life,
        auth_expiry,
    });
    // The simulator may have restarted while the hub came up.
    if !active.verify_identity() || auth.authenticate_session(principal, scopes).is_err() {
        return Err(preview_expired());
    }
    Ok(active)
}

#[cfg(target_os = "macos")]
fn ios_preview_metadata(managed: &ManagedPreview, route_id: &str) -> V3Response {
    match route_id {
        "device-preview-ios-api" => V3Response::json(
            200,
            json!({
                "device": managed.client_device, "url": ".", "proxyHelpers": true,
                "inputAdmission": true, "streamSettings": {"transport": "http", "codec": "h264"},
            }),
        ),
        "device-preview-ios-config" => match managed.owner.screen(Duration::from_secs(30)) {
            // A helper reports a 0x0 screen until its first frame.
            Ok(config) if config["width"] != 0 && config["height"] != 0 => {
                V3Response::json(200, config)
            }
            _ => V3Response::error(
                503,
                "device_preview_unavailable",
                "The device-preview helper is unavailable. Reopen the preview.",
            ),
        },
        _ => V3Response::error(
            501,
            "device_preview_unavailable",
            "Open the video socket for this device's stream.",
        ),
    }
}

/// Reads or sets the pose of a foldable simulator.
fn control_foldable(
    device_id: &str,
    controls: &Value,
    body: &Value,
    cancel: &watch::Receiver<bool>,
    authorize: impl Fn() -> Result<(), V3Response>,
) -> V3Response {
    #[cfg(target_os = "macos")]
    return ios_fold::respond(device_id, controls, body, cancel, authorize);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (device_id, controls, body, cancel, authorize);
        V3Response::error(
            501,
            "device_control_unavailable",
            "Refresh and attach to a host that supports this control.",
        )
    }
}

pub fn handle_preview_route(
    route_id: &str,
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    let principal = session.map(|s| s.session_id.as_str()).unwrap_or("");
    let st_arc = state_for(ctx.base_dir);
    let mut st = st_arc.lock().unwrap_or_else(|p| p.into_inner());
    st.ensure_init();

    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(r) => return r,
    };
    let session_id = match V3DispatchContext::path_param(params, "sessionId") {
        Ok(id) => id,
        Err(r) => return r,
    };

    let body = if req.method == "POST" {
        match req.json_body() {
            Ok(body) if body["version"] == DEVICE_PREVIEW_VERSION => body,
            _ => {
                return V3Response::error(400, "invalid_request", "Expected a v1 preview request.");
            }
        }
    } else {
        Value::Null
    };
    if route_id == "device-preview-open" {
        if body["generation"].as_str() != Some(st.generation.as_str()) {
            return V3Response::error(
                409,
                "stale_device_generation",
                "Refresh the device inventory.",
            );
        }
        if body.as_object().is_none_or(|fields| fields.len() != 2) {
            return V3Response::error(400, "invalid_request", "Unexpected device preview fields.");
        }
        let lease = match st.require_lease(thread_id, session_id, principal, false) {
            Ok(lease) => lease,
            Err(response) => return response,
        };
        #[cfg(not(any(windows, target_os = "macos")))]
        let managed: Option<Arc<ManagedPreview>> = None;
        #[cfg(target_os = "macos")]
        let managed = if lease.session["device"]["platform"] == "ios"
            && ["previewHttpBaseUrl", "previewWsUrl"]
                .iter()
                .all(|key| lease.session["device"].get(key).is_none())
        {
            let device_id = lease.session["device"]["id"]
                .as_str()
                .unwrap_or_default()
                .to_owned();
            let scopes = preview_scopes(lease.session["access"] == "control");
            let lane = lease.lane.clone();
            let cancel = lease.cancel.subscribe();
            drop(st);
            let _guard = lane.lock().unwrap_or_else(|p| p.into_inner());
            let active = match open_ios_preview(ctx, principal, scopes, &device_id, &cancel) {
                Ok(active) => active,
                Err(response) => return response,
            };
            st = st_arc.lock().unwrap_or_else(|p| p.into_inner());
            if *cancel.borrow()
                || active.life.is_revoked()
                || body["generation"].as_str() != Some(st.generation.as_str())
            {
                return preview_expired();
            }
            Some(active)
        } else {
            None
        };
        #[cfg(windows)]
        let managed = if let Some(target) = lease.android_target.clone() {
            if !live_preview_available() {
                return V3Response::error(
                    501,
                    "device_preview_unavailable",
                    "This device has no live preview.",
                );
            }
            let device = lease.session["device"].clone();
            let scopes = preview_scopes(lease.session["access"] == "control");
            let lane = lease.lane.clone();
            let cancel = lease.cancel.subscribe();
            drop(st);
            let _guard = lane.lock().unwrap_or_else(|p| p.into_inner());
            let expired = || {
                V3Response::error(
                    410,
                    "device_preview_expired",
                    "Device-preview access expired.",
                )
            };
            let unavailable = || {
                V3Response::error(
                    503,
                    "device_preview_unavailable",
                    "Failed to start live preview.",
                )
            };
            let Some(serial) = device["_androidSerial"]
                .as_str()
                .filter(|s| valid_android_emulator(s))
            else {
                return expired();
            };
            let valid = || {
                !*cancel.borrow()
                    && bind_android_target(&device).is_ok_and(|bound| {
                        bound.boot_id == target.boot_id && bound.transport_id == target.transport_id
                    })
            };
            if !valid() {
                return expired();
            }
            let Some(auth) = ctx.auth else {
                return expired();
            };
            if let Err(error) = auth.authenticate_session(principal, scopes) {
                return V3Response::from_auth(error);
            }
            let Ok(owner) = managed_preview::acquire(serial, &target) else {
                return unavailable();
            };
            if !valid() {
                return expired();
            }
            let Some(auth_expiry) = auth.session_expiry_ms(principal) else {
                return expired();
            };
            let life = ForwardLifetime::new(0, None);
            if !auth.register_media_lifetime(principal, &life, auth_expiry) {
                return expired();
            }
            let active = Arc::new(ManagedPreview {
                owner,
                client_device: serial.to_owned(),
                target: PreviewTarget::Android(target),
                life,
                auth_expiry,
            });
            if auth.authenticate_session(principal, scopes).is_err() {
                return expired();
            }
            st = st_arc.lock().unwrap_or_else(|p| p.into_inner());
            if *cancel.borrow()
                || active.life.is_revoked()
                || body["generation"].as_str() != Some(st.generation.as_str())
            {
                return expired();
            }
            Some(active)
        } else {
            None
        };
        #[cfg(any(windows, target_os = "macos"))]
        let lease = match st.require_lease(thread_id, session_id, principal, false) {
            Ok(lease) => lease,
            Err(response) => return response,
        };
        // Upstream credentials and destinations belong to the host driver.
        let device = &lease.session["device"];
        let http = device["previewHttpBaseUrl"]
            .as_str()
            .filter(|url| is_valid_loopback_http(url));
        let ws = device["previewWsUrl"]
            .as_str()
            .filter(|url| is_valid_loopback_ws(url));
        if managed.is_none() && http.is_none() && ws.is_none() {
            return V3Response::error(
                501,
                "device_preview_unavailable",
                "This device has no live preview.",
            );
        }
        let preview_id = Uuid::new_v4().to_string();
        let expires_at_ms = managed.as_ref().map_or(lease.expires_at_ms, |m| {
            lease.expires_at_ms.min(m.auth_expiry as u128)
        });
        let client_device = managed
            .as_ref()
            .map_or_else(|| device["id"].clone(), |m| json!(m.client_device));
        let descriptor = json!({
            "version": DEVICE_PREVIEW_VERSION,
            "id": preview_id,
            "generation": lease.session["generation"],
            "sessionId": session_id,
            "platform": device["platform"],
            "clientDeviceId": client_device,
            "access": lease.session["access"],
            "mode": "h264",
            "expiresAt": expires_at_ms as u64,
        });
        let endpoints = (
            http.map(str::to_owned),
            ws.map(str::to_owned),
            device["previewToken"].as_str().map(str::to_owned),
        );
        #[cfg(any(windows, target_os = "macos"))]
        let endpoints = if let Some(m) = managed.as_ref() {
            let Ok(runtime) = device_runtime() else {
                return V3Response::error(
                    503,
                    "device_preview_unavailable",
                    "Preview worker unavailable.",
                );
            };
            #[cfg(windows)]
            let (origin, token, stopped) = {
                let hub = m.owner.hub();
                (hub.origin.as_str(), hub.token.as_str(), hub.stopped())
            };
            #[cfg(target_os = "macos")]
            let (origin, token, stopped) = (m.owner.origin(), m.owner.token(), m.owner.stopped());
            runtime.spawn(watch_preview(
                Arc::downgrade(&st_arc),
                preview_id.clone(),
                m.life.clone(),
                stopped,
                m.auth_expiry,
            ));
            (
                Some(origin.to_owned()),
                Some(format!(
                    "{}/vendor/{}={}{}",
                    origin.replacen("http:", "ws:", 1),
                    if cfg!(windows) {
                        "serve-emu/ws?device"
                    } else {
                        "serve-sim/helper/ws?device"
                    },
                    m.client_device,
                    if cfg!(windows) { "&frame-meta=1" } else { "" },
                )),
                Some(token.to_owned()),
            )
        } else {
            endpoints
        };
        let preview = PreviewSession {
            managed,
            descriptor: descriptor.clone(),
            sockets: HashMap::new(),
            thread_id: thread_id.to_owned(),
            session_id: session_id.to_owned(),
            principal: principal.to_owned(),
            upstream_http_base: endpoints.0,
            upstream_ws_url: endpoints.1,
            upstream_token: endpoints.2,
            expires_at_ms,
        };
        st.previews.retain(|_, old| old.session_id != session_id);
        st.tickets.retain(|_, t| t.session_id != session_id);
        st.previews.insert(preview_id, preview);
        return V3Response::json(200, descriptor);
    }
    let preview_id = if req.method == "POST" {
        let expected = if route_id == "device-preview-websocket-ticket" {
            3
        } else {
            2
        };
        body.get("previewId").and_then(Value::as_str).filter(|_| {
            body.as_object()
                .is_some_and(|fields| fields.len() == expected)
        })
    } else {
        req.query_param("previewId").filter(|_| {
            req.query.len() == 1 || (req.query.len() == 2 && req.query_param("device").is_some())
        })
    };
    let Some(preview_id) = preview_id.filter(|id| !id.is_empty()) else {
        return V3Response::error(400, "invalid_request", "previewId is required.");
    };
    let Some(prev) = st.previews.get(preview_id).filter(|prev| {
        prev.thread_id == thread_id && prev.session_id == session_id && prev.principal == principal
    }) else {
        return V3Response::error(
            410,
            "device_preview_expired",
            "Device-preview access expired.",
        );
    };
    match route_id {
        "device-preview-renew" => {
            let expires_at = match st.require_lease(thread_id, session_id, principal, false) {
                Ok(lease) => lease.expires_at_ms,
                Err(response) => return response,
            };
            let Some(renewed) = st.previews.get_mut(preview_id) else {
                return V3Response::error(
                    410,
                    "device_preview_expired",
                    "Device-preview access expired.",
                );
            };
            let expires_at = renewed
                .managed
                .as_ref()
                .map_or(expires_at, |m| expires_at.min(m.auth_expiry as u128));
            renewed.expires_at_ms = expires_at;
            renewed.descriptor["expiresAt"] = json!(expires_at as u64);
            V3Response::json(200, renewed.descriptor.clone())
        }
        "device-preview-close" => {
            st.previews.remove(preview_id);
            st.tickets
                .retain(|_, ticket| ticket.preview_id != preview_id);
            V3Response::json(200, json!({ "ok": true }))
        }
        "device-preview-websocket-ticket" => {
            let Some(channel) = body.get("channel").and_then(Value::as_str) else {
                return V3Response::error(400, "invalid_request", "channel is required.");
            };
            let platform = prev.descriptor["platform"].as_str();
            if !matches!(
                (platform, channel),
                (Some("android"), "android") | (Some("ios"), "ios" | "ios-video")
            ) {
                return V3Response::error(
                    400,
                    "invalid_device_preview_channel",
                    "Preview channel mismatch.",
                );
            }
            // This bridge is bidirectional. A viewing grant cannot authorize
            // an unfiltered input path to the device.
            // A managed Android socket also carries the video, so its bridge
            // filters the input instead.
            if prev.descriptor["access"] != "control"
                && (prev.managed.is_none() || channel == "ios")
            {
                return V3Response::error(
                    403,
                    "device_control_forbidden",
                    "The preview bridge requires control access.",
                );
            }
            if prev.upstream_ws_url.is_none() {
                return V3Response::error(
                    503,
                    "device_preview_unavailable",
                    "This device has no preview socket.",
                );
            }

            if st.tickets.len() >= MAX_PENDING_TICKETS
                || st
                    .tickets
                    .values()
                    .filter(|t| t.principal == principal)
                    .count()
                    >= MAX_TICKETS_PER_PRINCIPAL
            {
                return V3Response::error(
                    429,
                    "device_preview_busy",
                    "Too many pending device-preview connections.",
                );
            }
            let mut raw = [0u8; 32];
            if getrandom::fill(&mut raw).is_err() {
                return V3Response::error(500, "ticket_failed", "Failed minting preview ticket.");
            }
            let ticket = format!(
                "{DEVICE_PREVIEW_TICKET_PREFIX}{}",
                URL_SAFE_NO_PAD.encode(raw)
            );
            let expires_at = (now_ms() + DEVICE_PREVIEW_TICKET_TTL_MS).min(prev.expires_at_ms);
            let hash: String = Sha256::digest(ticket.as_bytes())
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            let binding = PreviewTicketBinding {
                device: prev.managed.as_ref().map(|m| m.client_device.clone()),
                control: prev.descriptor["access"] == "control",
                principal: principal.to_owned(),
                thread_id: thread_id.to_owned(),
                session_id: session_id.to_owned(),
                preview_id: preview_id.to_owned(),
                channel: channel.to_owned(),
                upstream_ws_url: prev.upstream_ws_url.clone(),
                upstream_token: prev.upstream_token.clone(),
                expires_at_ms: expires_at,
            };
            st.tickets.insert(hash, binding);
            V3Response::json(
                200,
                json!({
                    "version": DEVICE_PREVIEW_VERSION,
                    "ticket": ticket,
                    "expiresAt": expires_at as u64,
                }),
            )
        }
        "device-preview-android-api"
        | "device-preview-android-devices"
        | "device-preview-ios-api"
        | "device-preview-ios-config"
        | "device-preview-ios-video" => {
            let expected = prev.descriptor["clientDeviceId"].as_str();
            if req
                .query_param("device")
                .is_some_and(|id| Some(id) != expected)
                || params.get("deviceId").is_some_and(|id| {
                    Some(id.as_str()) != expected
                        || id.contains(['/', '\\', '?', '#'])
                        || matches!(id.as_str(), "." | "..")
                })
                || route_id.starts_with("device-preview-ios-")
                    != (prev.descriptor["platform"] == "ios")
            {
                return V3Response::error(
                    403,
                    "device_preview_mismatch",
                    "The preview does not belong to this device.",
                );
            }
            let managed = prev.managed.clone();
            let token = prev.upstream_token.clone();
            let base_http = prev.upstream_http_base.clone();
            drop(st);
            let Some(base_http) = base_http else {
                return V3Response::error(
                    503,
                    "device_preview_unavailable",
                    "No upstream preview HTTP endpoint configured.",
                );
            };
            if let Some(m) = managed {
                if !m.verify_identity() {
                    return V3Response::error(
                        410,
                        "device_preview_expired",
                        "Device-preview access expired.",
                    );
                }
                let response = match &m.target {
                    PreviewTarget::Android(_) => preview_metadata::android(
                        &base_http,
                        token.as_deref().unwrap_or_default(),
                        &m.client_device,
                        route_id == "device-preview-android-devices",
                    ),
                    #[cfg(target_os = "macos")]
                    PreviewTarget::Ios { .. } => ios_preview_metadata(&m, route_id),
                };
                if m.life.is_revoked() {
                    return V3Response::error(
                        410,
                        "device_preview_expired",
                        "Device-preview access expired.",
                    );
                }
                return response;
            }
            let suffix = match route_id {
                "device-preview-android-api" => "/vendor/serve-emu/api".to_owned(),
                "device-preview-android-devices" => "/vendor/serve-emu/api/devices".to_owned(),
                "device-preview-ios-api" => "/vendor/serve-sim/api".to_owned(),
                "device-preview-ios-config" => {
                    let dev = params.get("deviceId").map(String::as_str).unwrap_or("");
                    format!("/vendor/serve-sim/helper/{dev}/config")
                }
                "device-preview-ios-video" => {
                    let dev = params.get("deviceId").map(String::as_str).unwrap_or("");
                    format!("/vendor/serve-sim/helper/{dev}/stream.avcc")
                }
                _ => String::new(),
            };
            proxy_preview_http(&base_http, &suffix, token.as_deref())
        }
        _ => V3Response::error(404, "not_found", "Device preview route not found."),
    }
}

/// Match device preview WebSocket upgrade paths:
/// `/api/threads/{threadId}/devices/{sessionId}/preview/v1/vendor/...`
pub fn parse_preview_ws_route(path: &str) -> Option<(String, String, &'static str)> {
    let segs: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    // api / threads / {t} / devices / {s} / preview / v1 / vendor / ...
    if segs.len() < 10
        || segs[0] != "api"
        || segs[1] != "threads"
        || segs[3] != "devices"
        || segs[5] != "preview"
        || segs[6] != "v1"
        || segs[7] != "vendor"
    {
        return None;
    }
    let thread_id = segs[2].to_owned();
    let session_id = segs[4].to_owned();
    match &segs[8..] {
        ["serve-emu", "ws"] => Some((thread_id, session_id, "android")),
        ["serve-sim", "helper", "ws"] => Some((thread_id, session_id, "ios")),
        ["serve-sim", "helper", "video-ws"] => Some((thread_id, session_id, "ios-video")),
        _ => None,
    }
}

pub fn consume_preview_ws_ticket(
    base_dir: Option<&Path>,
    ticket: &str,
    thread_id: &str,
    session_id: &str,
    channel: &str,
    device: &str,
    auth: Option<&crate::auth::AuthStore>,
) -> Result<PreviewTicketBinding, (&'static str, &'static str)> {
    let st_arc = state_for(base_dir);
    let mut st = st_arc.lock().unwrap_or_else(|p| p.into_inner());
    st.ensure_init();
    let hash: String = Sha256::digest(ticket.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let Some(binding) = st.tickets.remove(&hash) else {
        return Err((
            "invalid_device_preview_ticket",
            "Device-preview connection authorization expired.",
        ));
    };
    if binding.expires_at_ms <= now_ms()
        || binding.thread_id != thread_id
        || binding.session_id != session_id
        || binding.channel != channel
        || st.previews.get(&binding.preview_id).is_none_or(|prev| {
            prev.descriptor["clientDeviceId"] != device
                || prev.principal != binding.principal
                || prev.session_id != session_id
                || prev.thread_id != thread_id
        })
    {
        return Err((
            "invalid_device_preview_ticket",
            "Device-preview connection authorization expired.",
        ));
    }
    drop(st);
    if auth.is_none_or(|store| {
        store
            .authenticate_session(&binding.principal, preview_scopes(binding.control))
            .is_err()
    }) {
        return Err((
            "invalid_device_preview_ticket",
            "Device access has expired.",
        ));
    }
    Ok(binding)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn serve_preview_ws_proxy(
    base_dir: Option<&Path>,
    binding: &PreviewTicketBinding,
    client_stream: Connection,
    client_leftover: Vec<u8>,
    client_headers: Vec<(String, String)>,
    client_ws_key: &str,
    _reservation: WsReservation,
    shutdown: &AtomicBool,
) {
    let Some(ref raw_url) = binding.upstream_ws_url else {
        return;
    };
    let Ok(parsed) = Url::parse(raw_url) else {
        return;
    };
    let Some(host) = parsed.host_str() else {
        return;
    };
    let use_tls = parsed.scheme().eq_ignore_ascii_case("https")
        || parsed.scheme().eq_ignore_ascii_case("wss");
    let default_port = if use_tls { 443 } else { 80 };
    let port = parsed.port_or_known_default().unwrap_or(default_port);
    let pq = if let Some(q) = parsed.query() {
        format!("{}?{q}", parsed.path())
    } else {
        parsed.path().to_owned()
    };
    let state = state_for(base_dir);
    let Ok(socket) = client_stream.socket().try_clone_private() else {
        return;
    };
    let socket = Arc::new(socket);
    let managed;
    {
        let mut st = state.lock().unwrap_or_else(|p| p.into_inner());
        st.ensure_init();
        let Some(preview) = st.previews.get_mut(&binding.preview_id) else {
            return;
        };
        managed = preview.managed.clone();
        if let Some(old) = preview
            .sockets
            .insert(binding.channel.clone(), Arc::downgrade(&socket))
            .and_then(|s| s.upgrade())
        {
            let _ = old.shutdown(std::net::Shutdown::Both);
        }
    }
    let remaining = || {
        let st = state.lock().unwrap_or_else(|p| p.into_inner());
        let preview = st.previews.get(&binding.preview_id)?;
        if managed.as_ref().is_some_and(|m| m.life.is_revoked())
            || !preview
                .sockets
                .get(&binding.channel)?
                .ptr_eq(&Arc::downgrade(&socket))
        {
            return None;
        }
        Some(Duration::from_millis(
            preview.expires_at_ms.saturating_sub(now_ms()) as u64,
        ))
    };
    if let Some(m) = &managed {
        drop(client_headers);
        // A replacement may send the same key before its predecessor has
        // released it. Wait outside the workspace lock for the old bridge.
        #[cfg(any(windows, target_os = "macos"))]
        let _control = if binding.control && binding.channel != "ios-video" {
            let Ok(runtime) = device_runtime() else {
                return;
            };
            let Ok(guard) = runtime.block_on(async {
                tokio::time::timeout(Duration::from_secs(3), m.owner.control.lock()).await
            }) else {
                return;
            };
            Some(guard)
        } else {
            None
        };
        if remaining().is_some_and(|d| !d.is_zero()) && m.verify_identity() {
            match &m.target {
                PreviewTarget::Android(_) => bridge::serve(
                    binding,
                    m,
                    client_stream,
                    client_leftover,
                    client_ws_key,
                    shutdown,
                    &remaining,
                ),
                #[cfg(target_os = "macos")]
                PreviewTarget::Ios { .. } => {
                    let serve = if binding.channel == "ios-video" {
                        ios_bridge::serve_video
                    } else {
                        ios_bridge::serve_input
                    };
                    let upstream = ios_bridge::Upstream {
                        origin: m.owner.origin(),
                        token: m.owner.token(),
                        udid: &m.client_device,
                    };
                    serve(
                        upstream,
                        client_stream,
                        client_leftover,
                        client_ws_key,
                        shutdown,
                        &remaining,
                    );
                }
            }
        }
        return;
    }
    crate::environment_proxy::proxy_ws_tunnel(
        host.trim_matches(['[', ']']),
        port,
        use_tls,
        pq,
        client_headers,
        binding.upstream_token.as_deref(),
        client_stream,
        client_leftover,
        client_ws_key,
        shutdown,
        Some(&remaining),
    );
}

fn proxy_preview_http(base_http: &str, path: &str, token: Option<&str>) -> V3Response {
    if !is_valid_loopback_http(base_http) {
        return V3Response::error(
            502,
            "device_preview_invalid_upstream",
            "Preview upstream URL is not loopback.",
        );
    }
    let url = format!("{}{path}", base_http.trim_end_matches('/'));
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .proxy(None)
        .max_redirects(0)
        .timeout_global(Some(PREVIEW_HTTP_TIMEOUT))
        .build()
        .into();
    let mut req = agent.get(&url);
    if let Some(tok) = token {
        req = req.header("Authorization", &format!("Bearer {tok}"));
    }
    let resp = match req.call() {
        Ok(r) => r,
        Err(_) => {
            return V3Response::error(
                502,
                "device_preview_unreachable",
                "Device preview upstream failed.",
            );
        }
    };
    let status = resp.status().as_u16();
    let ctype = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_owned();
    let mut body = Vec::new();
    if resp
        .into_body()
        .as_reader()
        .take(MAX_PREVIEW_HTTP_BYTES as u64 + 1)
        .read_to_end(&mut body)
        .is_err()
    {
        return V3Response::error(
            502,
            "device_preview_read_failed",
            "Failed reading device preview stream.",
        );
    }
    if body.len() > MAX_PREVIEW_HTTP_BYTES {
        return V3Response::error(
            502,
            "device_preview_too_large",
            "Device preview response exceeded its limit.",
        );
    }
    V3Response {
        status,
        content_type: ctype,
        body,
        file: None,
        content_length: None,
        cache_control: Some("no-store".into()),
        headers: Vec::new(),
    }
}

fn is_valid_loopback_http(raw: &str) -> bool {
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    url.scheme() == "http"
        && is_loopback_host(url.host_str())
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
}

fn is_valid_loopback_ws(raw: &str) -> bool {
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    url.scheme() == "ws"
        && is_loopback_host(url.host_str())
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
}

fn is_loopback_host(host: Option<&str>) -> bool {
    match host {
        Some(h) => {
            let trimmed = h.trim_start_matches('[').trim_end_matches(']');
            trimmed.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
        }
        None => false,
    }
}

fn run_device_command(command: Command, limit: u64) -> Result<Vec<u8>, String> {
    run_device_command_cancellable(command, limit, None)
}

fn run_device_command_cancellable(
    command: Command,
    limit: u64,
    cancel: Option<&watch::Receiver<bool>>,
) -> Result<Vec<u8>, String> {
    run_device_command_with_timeout(command, limit, cancel, Duration::from_secs(15))
}

fn device_runtime() -> Result<&'static tokio::runtime::Runtime, String> {
    static RUNTIME: OnceLock<Option<tokio::runtime::Runtime>> = OnceLock::new();
    RUNTIME
        .get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(1)
                .enable_all()
                .build()
                .ok()
        })
        .as_ref()
        .ok_or_else(|| "Device command runtime unavailable".to_owned())
}

/// The first part of what a tool prints on stderr, which is how Xcode and the
/// Android SDK explain a failure.
struct ToolComplaint {
    text: Arc<Mutex<Vec<u8>>>,
    reader: tokio::task::JoinHandle<()>,
}

impl ToolComplaint {
    const LIMIT: usize = 8 * 1024;

    fn collect(mut stderr: tokio::process::ChildStderr) -> Self {
        use tokio::io::AsyncReadExt;
        let text = Arc::new(Mutex::new(Vec::new()));
        let kept = Arc::clone(&text);
        let reader = tokio::spawn(async move {
            let mut chunk = [0u8; 1024];
            while let Ok(count) = stderr.read(&mut chunk).await {
                if count == 0 {
                    break;
                }
                let mut kept = kept.lock().unwrap_or_else(|p| p.into_inner());
                let room = Self::LIMIT - kept.len();
                kept.extend_from_slice(&chunk[..count.min(room)]);
            }
        });
        Self { text, reader }
    }

    /// Called once the tool exited. A process it left behind may still hold
    /// the pipe, so the end of the output is not waited for long.
    async fn text(mut self) -> String {
        let _ = tokio::time::timeout(Duration::from_millis(250), &mut self.reader).await;
        let text = self.text.lock().unwrap_or_else(|p| p.into_inner());
        let text: String = String::from_utf8_lossy(&text)
            .trim()
            .chars()
            .take(2000)
            .collect();
        if text.is_empty() {
            "Device tool failed".to_owned()
        } else {
            text
        }
    }
}

fn run_device_command_with_timeout(
    command: Command,
    limit: u64,
    cancel: Option<&watch::Receiver<bool>>,
    timeout: Duration,
) -> Result<Vec<u8>, String> {
    use tokio::io::AsyncReadExt;
    let runtime = device_runtime()?;
    let mut cancel = cancel.cloned();
    runtime.block_on(async move {
        if cancel.as_ref().is_some_and(|signal| *signal.borrow()) {
            return Err("Device command cancelled".to_owned());
        }
        let mut command = tokio::process::Command::from(command);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000);
        command
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        let mut child = command
            .spawn()
            .map_err(|_| "Device tool unavailable".to_owned())?;
        let stdout = child
            .stdout
            .take()
            .ok_or("Device tool output unavailable")?;
        let complaint = child.stderr.take().map(ToolComplaint::collect);
        let result = tokio::select! {
            biased;
            _ = async {
                if let Some(signal) = &mut cancel {
                    let _ = signal.wait_for(|cancelled| *cancelled).await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => Err("Device command cancelled".to_owned()),
            result = tokio::time::timeout(timeout, async {
                let mut bytes = Vec::new();
                stdout.take(limit + 1).read_to_end(&mut bytes).await
                    .map_err(|_| "Device tool output failed".to_owned())?;
                if bytes.len() as u64 > limit {
                    return Err(DEVICE_OUTPUT_LIMIT_ERROR.to_owned());
                }
                let status = child.wait().await.map_err(|_| "Device tool failed".to_owned())?;
                if !status.success() {
                    return Err(match complaint {
                        Some(complaint) => complaint.text().await,
                        None => "Device tool failed".to_owned(),
                    });
                }
                Ok(bytes)
            }) => result.unwrap_or_else(|_| Err("Device tool timed out".to_owned())),
        };
        if result.is_err() {
            let _ = child.kill().await;
        }
        result
    })
}

// A failed simctl invocation can mean an incomplete first launch, a runtime
// mismatch, or a timeout even when Xcode is installed.
#[cfg(any(target_os = "macos", test))]
fn ios_inventory_response(result: Result<Vec<u8>, String>) -> Option<Value> {
    result
        .ok()
        .and_then(|out| serde_json::from_slice::<Value>(&out).ok())
        .filter(|parsed| parsed.get("devices").is_some_and(Value::is_object))
}

/// The iOS platform entry once Xcode listed its simulators. Without idb they
/// show and start but take no input, which the client explains from the status.
#[cfg(any(target_os = "macos", test))]
fn ios_platform(idb: bool, duo_runtime: Option<bool>, devices: &[Value]) -> Value {
    let mut platform = json!({
        "platform": "ios", "status": if idb { "ready" } else { "missing_idb" },
    });
    if let Some(available) = duo_runtime {
        platform["foldableRuntimeAvailable"] = json!(available);
        platform["foldableDeviceExists"] = json!(devices.iter().any(|d| d["foldable"] == true));
        if !available {
            platform["diagnostic"] = json!(
                "iPhone Duo needs Xcode 27.1 or newer with its own iOS runtime, installed from Xcode Settings > Components."
            );
        }
    }
    platform
}

#[cfg(any(target_os = "macos", test))]
fn missing_xcode_platform(error: &str) -> Value {
    json!({
        "platform": "ios", "status": "missing_xcode",
        "diagnostic": error.chars().take(2000).collect::<String>(),
    })
}

/// The Android platform entry: both SDK tools are needed, and one that is
/// installed but fails says why.
fn android_platform(installed: bool, failure: Option<String>) -> Value {
    if !installed {
        return json!({"platform": "android", "status": "missing_sdk"});
    }
    match failure {
        None => json!({"platform": "android", "status": "ready"}),
        Some(error) => json!({
            "platform": "android", "status": "unavailable", "diagnostic": error,
        }),
    }
}

fn discover_host_devices(starting: &[String]) -> (Vec<Value>, Vec<Value>) {
    let mut devices = Vec::new();
    let mut platforms = Vec::new();
    let adb = android_tool_path("adb", "platform-tools");
    let emulator = android_emulator_path();
    let installed = adb.is_some() && emulator.is_some();
    let mut failure = None;
    if let Some(adb) = adb {
        let mut command = Command::new(adb);
        command.args(["devices", "-l"]);
        match run_device_command(command, 1024 * 1024) {
            Ok(out) => devices.extend(discover_android_emulators(&out)),
            Err(error) => failure = Some(error),
        }
    }
    if let Some(emulator) = emulator {
        let mut command = Command::new(emulator);
        command.arg("-list-avds");
        match run_device_command(command, 64 * 1024) {
            Ok(output) => merge_android_avds(&mut devices, &output, starting),
            Err(error) => failure = Some(error),
        }
    }
    platforms.push(android_platform(installed, failure));
    retain_unique_android_devices(&mut devices);
    #[cfg(target_os = "macos")]
    {
        let mut xcrun = Command::new("/usr/bin/xcrun");
        xcrun.args(["simctl", "list", "devices", "available", "-j"]);
        let listed = run_device_command(xcrun, 4 * 1024 * 1024);
        let failure = listed.as_ref().err().cloned();
        match ios_inventory_response(listed) {
            Some(parsed) => {
                let input = ios::IosDevice::available();
                if let Some(runtimes) = parsed.get("devices").and_then(Value::as_object) {
                    for sim in available_ios_simulators(runtimes) {
                        let Some(udid) = sim.get("udid").and_then(Value::as_str) else {
                            continue;
                        };
                        if Uuid::parse_str(udid).is_err() || devices.len() >= 128 {
                            continue;
                        }
                        let name = sim
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("iOS Simulator");
                        let mut device = json!({
                            "id": format!("ios:{udid}"), "name": name.chars().take(256).collect::<String>(),
                            "platform": "ios", "state": if sim.get("state").and_then(Value::as_str) == Some("Booted") { "running" } else { "stopped" },
                            "input": input, "accessibility": input,
                            "foldable": sim["deviceTypeIdentifier"] == ios::DUO_DEVICE_TYPE,
                        });
                        ios_fold::advertise(&mut device);
                        devices.push(device);
                    }
                }
                let duo = ios::duo_runtime_available(Some(&workspace_shutdown().subscribe())).ok();
                platforms.push(ios_platform(input, duo, &devices));
            }
            None => platforms.push(missing_xcode_platform(
                failure
                    .as_deref()
                    .unwrap_or("Xcode returned an unreadable simulator list."),
            )),
        }
    }
    #[cfg(not(target_os = "macos"))]
    platforms.push(json!({"platform": "ios", "status": "unsupported_host"}));
    (devices, platforms)
}

fn android_tool_path(name: &str, directory: &str) -> Option<PathBuf> {
    let executable = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_owned()
    };
    let mut roots: Vec<PathBuf> = ["ANDROID_HOME", "ANDROID_SDK_ROOT"]
        .into_iter()
        .filter_map(std::env::var_os)
        .map(PathBuf::from)
        .collect();
    if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
        let home = PathBuf::from(home);
        roots.push(if cfg!(windows) {
            std::env::var_os("LOCALAPPDATA")
                .map_or_else(|| home.join("AppData/Local"), PathBuf::from)
                .join("Android/Sdk")
        } else if cfg!(target_os = "macos") {
            home.join("Library/Android/sdk")
        } else {
            home.join("Android/Sdk")
        });
    }
    roots
        .into_iter()
        .map(|root| root.join(directory).join(&executable))
        .chain(
            std::env::var_os("PATH")
                .into_iter()
                .flat_map(|path| std::env::split_paths(&path).collect::<Vec<_>>())
                .map(|dir| dir.join(&executable)),
        )
        .find(|path| path.is_absolute() && path.is_file())
}

fn android_emulator_path() -> Option<PathBuf> {
    android_tool_path("emulator", "emulator")
}

fn merge_android_avds(devices: &mut Vec<Value>, output: &[u8], starting: &[String]) {
    let Ok(output) = std::str::from_utf8(output) else {
        return;
    };
    for name in output
        .lines()
        .map(str::trim)
        .filter(|name| valid_avd_name(name) && !name.starts_with('-'))
        .take(128)
    {
        let id = format!("android:{name}");
        if devices.iter().any(|device| device["id"] == id) {
            continue;
        }
        let state = if starting.iter().any(|entry| entry == name) {
            "starting"
        } else {
            "stopped"
        };
        devices.push(json!({"id": id, "name": name, "platform": "android", "state": state, "input": true, "accessibility": true}));
    }
}

fn start_android_avd(
    state: &Arc<Mutex<WorkspaceState>>,
    workspace: &mut WorkspaceState,
    id: &str,
) -> Result<&'static str, String> {
    let name = id
        .strip_prefix("android:")
        .filter(|name| valid_avd_name(name) && !name.starts_with('-'))
        .ok_or("Invalid Android device")?;
    let device = workspace
        .inventory
        .as_ref()
        .and_then(|devices| devices.iter().find(|device| device["id"] == id))
        .ok_or("Refresh the device inventory")?;
    match device["state"].as_str() {
        Some("running") => return Ok("running"),
        Some("starting") => return Ok("starting"),
        Some("stopped") => {}
        _ => return Err("Invalid Android device state".into()),
    }
    if workspace.android_starting.contains_key(name) {
        return Ok("starting");
    }
    let executable = android_emulator_path().ok_or("Android SDK Emulator is unavailable")?;
    let mut command = Command::new(executable);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let mut child = command
        .args(["-avd", name, "-no-window"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|_| "Android emulator could not be started")?;
    let token = Uuid::new_v4();
    workspace.android_starting.insert(name.to_owned(), token);
    workspace.android_start_failures.remove(name);
    let name = name.to_owned();
    let state = Arc::downgrade(state);
    std::thread::spawn(move || {
        let result = child.wait();
        let Some(state) = state.upgrade() else { return };
        let mut workspace = state.lock().unwrap_or_else(|p| p.into_inner());
        if workspace.android_starting.get(&name) != Some(&token) {
            return;
        }
        workspace.android_starting.remove(&name);
        if !result.is_ok_and(|status| status.success()) {
            workspace.android_start_failures.insert(
                name.clone(),
                format!("{name}: emulator exited during startup."),
            );
        }
        if let Some(device) = workspace.inventory.as_mut().and_then(|devices| {
            devices
                .iter_mut()
                .find(|device| device["id"] == format!("android:{name}"))
        }) && device["state"] == "starting"
        {
            device["state"] = json!("stopped");
        }
    });
    if let Some(device) = workspace
        .inventory
        .as_mut()
        .and_then(|devices| devices.iter_mut().find(|device| device["id"] == id))
    {
        device["state"] = json!("starting");
    }
    Ok("starting")
}

fn valid_android_emulator(serial: &str) -> bool {
    serial.strip_prefix("emulator-").is_some_and(|port| {
        !port.is_empty() && port.len() <= 5 && port.bytes().all(|b| b.is_ascii_digit())
    })
}

fn valid_avd_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 256
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

fn android_avd_name(output: &[u8]) -> Option<&str> {
    std::str::from_utf8(output)
        .ok()?
        .lines()
        .next()
        .map(str::trim)
        .filter(|name| valid_avd_name(name))
}

fn probe_android_avd(transport: &str, timeout: Duration) -> Option<String> {
    static SLOTS: OnceLock<tokio::sync::Semaphore> = OnceLock::new();
    let _slot = SLOTS
        .get_or_init(|| tokio::sync::Semaphore::new(8))
        .try_acquire()
        .ok()?;
    let mut command = android_command(transport);
    command.args(["emu", "avd", "name"]);
    let output = run_device_command_with_timeout(command, 1024, None, timeout).ok()?;
    android_avd_name(&output).map(str::to_owned)
}

fn android_transports(output: &[u8]) -> Vec<(String, String)> {
    String::from_utf8_lossy(output)
        .lines()
        .skip(1)
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let (serial, "device") = (fields.next()?, fields.next()?) else {
                return None;
            };
            if !valid_android_emulator(serial) {
                return None;
            }
            let transport = fields.find_map(|field| field.strip_prefix("transport_id:"))?;
            valid_transport_id(transport).then(|| (serial.to_owned(), transport.to_owned()))
        })
        .take(128)
        .collect()
}

fn discover_android_emulators(output: &[u8]) -> Vec<Value> {
    let candidates = android_transports(output);
    let cache = ANDROID_AVD_NAMES.get_or_init(Mutex::default);
    let mut names = {
        let mut names = cache.lock().unwrap_or_else(|p| p.into_inner());
        names.retain(|key, _| candidates.contains(key));
        names.clone()
    };
    let deadline = Instant::now() + Duration::from_secs(5);
    let missing: Vec<_> = candidates
        .iter()
        .filter(|key| !names.contains_key(*key))
        .collect();
    for batch in missing.chunks(8) {
        if Instant::now() >= deadline {
            break;
        }
        let resolved = std::thread::scope(|scope| {
            let workers: Vec<_> = batch
                .iter()
                .map(|(_, transport)| {
                    scope.spawn(move || {
                        let remaining = deadline.saturating_duration_since(Instant::now());
                        (!remaining.is_zero())
                            .then(|| {
                                probe_android_avd(transport, remaining.min(Duration::from_secs(2)))
                            })
                            .flatten()
                    })
                })
                .collect();
            workers
                .into_iter()
                .map(|worker| worker.join().ok().flatten())
                .collect::<Vec<_>>()
        });
        for (key, name) in batch.iter().zip(resolved) {
            let Some(name) = name else { continue };
            let key = (**key).clone();
            let mut cache = cache.lock().unwrap_or_else(|p| p.into_inner());
            if cache.len() >= 128 && !cache.contains_key(&key) {
                cache.clear();
            }
            cache.insert(key.clone(), name.clone());
            names.insert(key, name);
        }
    }
    candidates
        .iter()
        .filter_map(|(serial, transport)| {
            let name = names.get(&(serial.clone(), transport.clone()))?;
            Some(json!({
                "id": format!("android:{name}"), "name": name, "platform": "android",
                "state": "running", "input": true, "accessibility": true,
                "_androidTransportId": transport, "_androidSerial": serial,
            }))
        })
        .collect()
}

fn retain_unique_android_devices(devices: &mut Vec<Value>) {
    let mut counts = HashMap::new();
    for device in devices.iter() {
        if let Some(id) = device["id"].as_str() {
            *counts.entry(id.to_owned()).or_insert(0usize) += 1;
        }
    }
    devices.retain(|device| {
        device["id"]
            .as_str()
            .is_some_and(|id| counts.get(id) == Some(&1))
    });
}

fn valid_transport_id(id: &str) -> bool {
    id.bytes().all(|b| b.is_ascii_digit()) && id.parse::<u64>().is_ok_and(|id| id != 0)
}

fn android_command(transport_id: &str) -> Command {
    let mut command = Command::new(
        android_tool_path("adb", "platform-tools").unwrap_or_else(|| PathBuf::from("adb")),
    );
    command.args(["-t", transport_id]);
    command
}

fn android_boot_id(
    transport_id: &str,
    cancel: Option<&watch::Receiver<bool>>,
) -> Result<Uuid, String> {
    let mut command = android_command(transport_id);
    command.args(["shell", "cat", "/proc/sys/kernel/random/boot_id"]);
    let output = run_device_command_cancellable(command, 128, cancel)?;
    let text = std::str::from_utf8(&output).map_err(|_| "Device identity unavailable")?;
    Uuid::parse_str(text.trim()).map_err(|_| "Device identity unavailable".to_owned())
}

fn bind_android_target(device: &Value) -> Result<AndroidTarget, String> {
    static SLOTS: OnceLock<tokio::sync::Semaphore> = OnceLock::new();
    let _slot = SLOTS
        .get_or_init(|| tokio::sync::Semaphore::new(8))
        .try_acquire()
        .map_err(|_| "Device identity check is busy")?;
    let transport_id = device
        .get("_androidTransportId")
        .and_then(Value::as_str)
        .filter(|id| valid_transport_id(id))
        .ok_or("Device identity unavailable")?;
    let name = device
        .get("id")
        .and_then(Value::as_str)
        .and_then(|id| id.strip_prefix("android:"))
        .filter(|id| valid_avd_name(id))
        .ok_or("Device identity unavailable")?;
    let serial = device
        .get("_androidSerial")
        .and_then(Value::as_str)
        .filter(|id| valid_android_emulator(id))
        .ok_or("Device identity unavailable")?;
    let mut command = android_command(transport_id);
    command.arg("get-serialno");
    let output = run_device_command_with_timeout(command, 1024, None, Duration::from_secs(2))?;
    if std::str::from_utf8(&output).map(str::trim).ok() != Some(serial)
        || probe_android_avd(transport_id, Duration::from_secs(2)).as_deref() != Some(name)
    {
        if let Some(cache) = ANDROID_AVD_NAMES.get() {
            cache
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .remove(&(serial.to_owned(), transport_id.to_owned()));
        }
        return Err("Device identity changed".into());
    }
    Ok(AndroidTarget {
        transport_id: transport_id.to_owned(),
        boot_id: android_boot_id(transport_id, None)?,
    })
}

fn run_android_command(
    target: Option<&AndroidTarget>,
    args: &[&str],
    limit: u64,
    cancel: Option<&watch::Receiver<bool>>,
) -> Result<Vec<u8>, String> {
    let target = target.ok_or("Device identity unavailable")?;
    target.verify_boot(android_boot_id(&target.transport_id, cancel)?)?;
    let mut command = android_command(&target.transport_id);
    command.args(args);
    run_device_command_cancellable(command, limit, cancel)
}

fn ios_start_args(platform: &str, device_id: &str) -> Result<Vec<String>, String> {
    let udid = device_id
        .strip_prefix("ios:")
        .filter(|id| Uuid::parse_str(id).is_ok())
        .filter(|_| platform == "ios")
        .ok_or("Invalid iOS simulator")?;
    Ok(vec!["simctl".into(), "boot".into(), udid.to_owned()])
}

#[cfg(any(target_os = "macos", test))]
fn available_ios_simulators(
    runtimes: &serde_json::Map<String, Value>,
) -> impl Iterator<Item = &Value> {
    runtimes
        .iter()
        .filter(|(runtime, _)| runtime.contains(".iOS-"))
        .filter_map(|(_, devices)| devices.as_array())
        .flatten()
        .filter(|device| device["isAvailable"].as_bool() != Some(false))
}

#[cfg(any(target_os = "macos", test))]
fn ios_simulator_state(list: &Value, device_id: &str) -> Result<&'static str, String> {
    let udid = device_id
        .strip_prefix("ios:")
        .ok_or("Invalid iOS simulator")?;
    let devices = list["devices"]
        .as_object()
        .ok_or("Invalid simulator inventory")?;
    let device = available_ios_simulators(devices)
        .find(|device| {
            device["udid"]
                .as_str()
                .is_some_and(|id| id.eq_ignore_ascii_case(udid))
        })
        .ok_or("iOS simulator is unavailable")?;
    match device["state"].as_str() {
        Some("Booted") => Ok("running"),
        Some("Shutdown") => Ok("stopped"),
        Some("Booting") => Ok("starting"),
        _ => Err("iOS simulator state is unavailable".to_owned()),
    }
}

fn ios_simulator_current_state(
    device_id: &str,
    cancel: &watch::Receiver<bool>,
) -> Result<&'static str, String> {
    #[cfg(target_os = "macos")]
    {
        let mut command = Command::new("/usr/bin/xcrun");
        command.args(["simctl", "list", "devices", "available", "-j"]);
        let output = run_device_command_cancellable(command, 4 * 1024 * 1024, Some(cancel))?;
        let list = serde_json::from_slice(&output).map_err(|_| "Invalid simulator inventory")?;
        ios_simulator_state(&list, device_id)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (device_id, cancel);
        Err("iOS simulator start requires macOS".to_owned())
    }
}

/// The identity of the simulator's boot, or None while it is not running.
#[cfg(target_os = "macos")]
fn ios_running_boot(
    device_id: &str,
    cancel: &watch::Receiver<bool>,
) -> Result<Option<Uuid>, String> {
    let running = ios_simulator_current_state(device_id, cancel)? == "running";
    let udid = device_id
        .strip_prefix("ios:")
        .ok_or("Invalid iOS simulator")?;
    Ok(ios_fold::boot_id(udid, running))
}

fn start_ios_simulator(args: Vec<String>, cancel: &watch::Receiver<bool>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let mut command = Command::new("/usr/bin/xcrun");
        command.args(args);
        run_device_command_with_timeout(command, 64 * 1024, Some(cancel), Duration::from_secs(30))
            .map(|_| ())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (args, cancel);
        Err("iOS simulator start requires macOS".to_owned())
    }
}

fn capture_device_frame(
    platform: &str,
    device_id: &str,
    display: Option<u32>,
    android_target: Option<&AndroidTarget>,
    cancel: Option<&watch::Receiver<bool>>,
) -> Result<Vec<u8>, String> {
    if platform == "android" {
        return run_android_command(
            android_target,
            &["exec-out", "screencap", "-p"],
            16 * 1024 * 1024,
            cancel,
        );
    }
    if platform != "ios" {
        return Err("Unsupported device platform".to_owned());
    }
    let udid = device_id
        .strip_prefix("ios:")
        .filter(|s| Uuid::parse_str(s).is_ok())
        .ok_or("Invalid iOS device")?;
    #[cfg(target_os = "macos")]
    {
        const MAX_PNG: u64 = 16 * 1024 * 1024;
        // simctl documents `-` as stdout but writes a file of that name.
        let directory = tempfile::Builder::new()
            .prefix("poracode-device-shot-")
            .tempdir()
            .map_err(|_| "Cannot create the screenshot directory")?;
        let path = directory.path().join("screen.png");
        let mut command = Command::new("/usr/bin/xcrun");
        command.args(["simctl", "io", udid, "screenshot", "--type=png"]);
        if let Some(id) = display {
            command.arg(format!("--display={id}"));
        }
        command.arg(&path);
        run_device_command_cancellable(command, 64 * 1024, cancel)?;
        let mut png = Vec::new();
        std::fs::File::open(&path)
            .and_then(|file| file.take(MAX_PNG + 1).read_to_end(&mut png))
            .map_err(|_| "The simulator returned no screenshot")?;
        if png.len() as u64 > MAX_PNG {
            return Err(DEVICE_OUTPUT_LIMIT_ERROR.to_owned());
        }
        Ok(png)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (udid, display);
        Err("Unsupported device platform".to_owned())
    }
}

fn encode_device_frame(bytes: &[u8]) -> Result<(Vec<u8>, u32, u32, u32, u32), String> {
    use image::ImageEncoder as _;
    let mut reader =
        image::ImageReader::with_format(std::io::Cursor::new(bytes), image::ImageFormat::Png);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    let image = reader
        .decode()
        .map_err(|_| "Invalid device frame".to_owned())?;
    let (source_width, source_height) = (image.width(), image.height());
    let image = image.thumbnail(720, 1280).to_rgb8();
    let (width, height) = (image.width(), image.height());
    for quality in [65, 50, 35, 20] {
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, quality)
            .write_image(&image, width, height, image::ExtendedColorType::Rgb8)
            .map_err(|_| "Device frame encoding failed".to_owned())?;
        if jpeg.len() <= 256 * 1024 {
            return Ok((jpeg, width, height, source_width, source_height));
        }
    }
    Err("Device frame exceeds the limit".to_owned())
}

fn authorize_device(
    ctx: &V3DispatchContext<'_>,
    principal: &str,
    control: bool,
) -> Result<(), V3Response> {
    let Some(auth) = ctx.auth else {
        return Err(V3Response::error(
            503,
            "auth_unavailable",
            "Authentication is unavailable.",
        ));
    };
    let scopes: &[&str] = if control {
        &["session:operate"]
    } else {
        &["session:read"]
    };
    auth.authenticate_session(principal, scopes)
        .map(|_| ())
        .map_err(V3Response::from_auth)
}

fn device_frame_slot() -> Result<tokio::sync::SemaphorePermit<'static>, V3Response> {
    static SLOTS: OnceLock<tokio::sync::Semaphore> = OnceLock::new();
    SLOTS
        .get_or_init(|| tokio::sync::Semaphore::new(2))
        .try_acquire()
        .map_err(|_| V3Response::error(429, "device_busy", "Too many concurrent device frames."))
}

fn inspect_android_device(
    platform: &str,
    target: Option<&AndroidTarget>,
    cancel: &watch::Receiver<bool>,
) -> Result<String, &'static str> {
    if platform != "android" {
        return Err("inspection_unavailable");
    }
    parse_android_inspection(run_android_command(
        target,
        &["exec-out", "uiautomator", "dump", "/dev/tty"],
        512 * 1024,
        Some(cancel),
    ))
}

fn parse_android_inspection(output: Result<Vec<u8>, String>) -> Result<String, &'static str> {
    let output = output.map_err(|error| {
        if error == DEVICE_OUTPUT_LIMIT_ERROR {
            "inspection_too_large"
        } else {
            "inspection_unavailable"
        }
    })?;
    let output = std::str::from_utf8(&output).map_err(|_| "inspection_unavailable")?;
    sanitize_android_hierarchy(output)
}

fn sanitize_android_hierarchy(output: &str) -> Result<String, &'static str> {
    const INVALID: &str = "inspection_unavailable";
    const ATTRIBUTES: &[&str] = &[
        "rotation",
        "index",
        "text",
        "resource-id",
        "class",
        "package",
        "content-desc",
        "checkable",
        "checked",
        "clickable",
        "enabled",
        "focusable",
        "focused",
        "scrollable",
        "long-clickable",
        "password",
        "selected",
        "bounds",
        "visible-to-user",
        "drawing-order",
        "hint",
    ];
    let start = output.find("<hierarchy").ok_or(INVALID)?;
    let mut rest = &output[start..];
    let mut result = String::new();
    let mut stack: Vec<(&str, bool)> = Vec::new();
    loop {
        rest = rest.trim_start();
        if let Some(end) = rest.strip_prefix("</") {
            let (name, tail) = end.split_once('>').ok_or(INVALID)?;
            let (expected, _) = stack.pop().ok_or(INVALID)?;
            if name != expected {
                return Err(INVALID);
            }
            result.push_str("</");
            result.push_str(name);
            result.push('>');
            rest = tail;
            if stack.is_empty() {
                if result.len() > 128_000 {
                    return Err("inspection_too_large");
                }
                return Ok(result);
            }
            continue;
        }
        let tag = rest.strip_prefix('<').ok_or(INVALID)?;
        let name_end = tag
            .find(|c: char| c.is_ascii_whitespace() || c == '/' || c == '>')
            .ok_or(INVALID)?;
        let name = &tag[..name_end];
        if (stack.is_empty() && name != "hierarchy")
            || (!stack.is_empty() && name != "node")
            || stack.len() >= 256
        {
            return Err(INVALID);
        }
        rest = &tag[name_end..];
        let mut attrs: Vec<(&str, &str)> = Vec::new();
        let self_closed;
        loop {
            rest = rest.trim_start();
            if let Some(tail) = rest.strip_prefix("/>") {
                self_closed = true;
                rest = tail;
                break;
            }
            if let Some(tail) = rest.strip_prefix('>') {
                self_closed = false;
                rest = tail;
                break;
            }
            let key_end = rest
                .find(|c: char| c == '=' || c.is_ascii_whitespace())
                .ok_or(INVALID)?;
            let key = &rest[..key_end];
            if key.is_empty()
                || !key
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                || attrs.len() >= 64
                || attrs.iter().any(|(k, _)| *k == key)
            {
                return Err(INVALID);
            }
            rest = rest[key_end..]
                .trim_start()
                .strip_prefix('=')
                .ok_or(INVALID)?
                .trim_start();
            let quote = rest.chars().next().ok_or(INVALID)?;
            if quote != '"' && quote != '\'' {
                return Err(INVALID);
            }
            rest = &rest[1..];
            let end = rest.find(quote).ok_or(INVALID)?;
            let value = &rest[..end];
            if !valid_hierarchy_attribute(value) {
                return Err(INVALID);
            }
            attrs.push((key, value));
            rest = &rest[end + 1..];
        }
        let password = match attrs
            .iter()
            .find(|(key, _)| *key == "password")
            .map(|(_, v)| *v)
        {
            None | Some("false") => false,
            Some("true") => true,
            _ => return Err(INVALID),
        } || stack.last().is_some_and(|(_, sensitive)| *sensitive);
        result.push('<');
        result.push_str(name);
        for (key, value) in attrs {
            if !ATTRIBUTES.contains(&key) || (name == "hierarchy" && key != "rotation") {
                continue;
            }
            result.push(' ');
            result.push_str(key);
            result.push_str("=\"");
            if !(password && matches!(key, "text" | "content-desc" | "hint")) {
                result.push_str(&value.replace('"', "&quot;"));
            }
            result.push('"');
        }
        if self_closed {
            if stack.is_empty() {
                return Err(INVALID);
            }
            result.push_str("/>");
        } else {
            result.push('>');
            stack.push((name, password));
        }
        if result.len() > 128_000 {
            return Err("inspection_too_large");
        }
    }
}

fn valid_hierarchy_attribute(mut value: &str) -> bool {
    while !value.is_empty() {
        let c = value.chars().next().unwrap_or('\0');
        if c == '&' {
            let Some((entity, tail)) = value[1..].split_once(';') else {
                return false;
            };
            let valid = matches!(entity, "amp" | "lt" | "gt" | "quot" | "apos")
                || entity.strip_prefix("#x").and_then(|n| u32::from_str_radix(n, 16).ok())
                    .or_else(|| entity.strip_prefix('#').and_then(|n| n.parse::<u32>().ok()))
                    .is_some_and(|n| matches!(n, 9 | 10 | 13 | 0x20..=0xd7ff | 0xe000..=0xfffd | 0x10000..=0x10ffff));
            if !valid {
                return false;
            }
            value = tail;
        } else {
            if c == '<' || (c < ' ' && !matches!(c, '\t' | '\n' | '\r')) {
                return false;
            }
            value = &value[c.len_utf8()..];
        }
    }
    true
}

fn device_action_args(
    platform: &str,
    device_id: &str,
    action: &Value,
    geometry: Option<(u32, u32)>,
) -> Result<Vec<String>, String> {
    if platform != "android" {
        return Err("Device input is unavailable".to_owned());
    }
    device_id
        .strip_prefix("android:")
        .filter(|s| valid_avd_name(s))
        .ok_or("Invalid Android device")?;
    let mut args = vec!["shell".to_owned(), "input".to_owned()];

    let point = |x: &str, y: &str| -> Result<(String, String), String> {
        let (width, height) = geometry.ok_or("Frame geometry is required")?;
        let coordinate = |key: &str, size: u32| -> Result<String, String> {
            let n = action
                .get(key)
                .and_then(Value::as_f64)
                .filter(|n| n.is_finite() && (0.0..=1.0).contains(n))
                .ok_or("Invalid device coordinate")?;
            Ok((n * f64::from(size.saturating_sub(1))).round().to_string())
        };
        Ok((coordinate(x, width)?, coordinate(y, height)?))
    };
    match action.get("kind").and_then(Value::as_str) {
        Some("tap") => {
            let (x, y) = point("x", "y")?;
            args.extend(["tap".to_owned(), x, y]);
        }
        Some("swipe") => {
            let (x, y) = point("x", "y")?;
            let (end_x, end_y) = point("endX", "endY")?;
            let duration = action
                .get("durationMs")
                .and_then(Value::as_u64)
                .filter(|n| (100..=2000).contains(n))
                .ok_or("Invalid swipe duration")?;
            args.extend(["swipe".to_owned(), x, y, end_x, end_y, duration.to_string()]);
        }
        Some("key") => {
            let key = match action.get("key").and_then(Value::as_str) {
                Some("home") => "KEYCODE_HOME",
                Some("back") => "KEYCODE_BACK",
                Some("enter") => "KEYCODE_ENTER",
                Some("backspace") => "KEYCODE_DEL",
                _ => return Err("Invalid device key".to_owned()),
            };
            args.extend(["keyevent".to_owned(), key.to_owned()]);
        }
        Some("text") => {
            let text = action
                .get("text")
                .and_then(Value::as_str)
                .filter(|s| {
                    !s.is_empty()
                        && s.len() <= 2000
                        && s.bytes().all(|b| (0x20..=0x7e).contains(&b))
                        && !s.contains("%s")
                })
                .ok_or("Text contains unsupported shell characters")?;
            let quoted = text.replace(' ', "%s").replace('\'', "'\\''");
            args.extend(["text".to_owned(), format!("'{quoted}'")]);
        }
        _ => return Err("Device action is unavailable".to_owned()),
    }
    Ok(args)
}

fn execute_device_action(
    platform: &str,
    device_id: &str,
    target: Option<&AndroidTarget>,
    action: &Value,
    geometry: Option<(u32, u32)>,
    cancel: Option<&watch::Receiver<bool>>,
    authorize: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let args = device_action_args(platform, device_id, action, geometry)?;
    let target = target.ok_or("Device identity unavailable")?;
    target.verify_boot(android_boot_id(&target.transport_id, cancel)?)?;
    authorize()?;
    let mut command = android_command(&target.transport_id);
    command.args(args);
    run_device_command_cancellable(command, 64 * 1024, cancel).map(|_| ())
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis())
}

/// Frame captures share two process-wide slots, so a test that captures holds
/// this to keep parallel tests from being told the host is busy.
#[cfg(test)]
pub(crate) static FRAME_TESTS: Mutex<()> = Mutex::new(());

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests;
