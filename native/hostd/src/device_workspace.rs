//! Native Device Workspace and Device Preview service for Remote-v3.
//!
//! Provides host-owned device discovery (`adb` / `xcrun simctl` + test
//! injections), thread-scoped session leases (enforcing `410
//! device_session_expired` when unattached), frame/accessibility/input actions,
//! single-use SHA-256 preview WebSocket tickets (`dwp1_...`), loopback preview
//! HTTP proxies (`serve-emu` / `serve-sim` / `stream.avcc`), and preview
//! WebSocket tunnel dispatch.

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

mod android_controls;
#[cfg(any(windows, test))]
mod artifact;
mod bridge;
#[cfg(windows)]
mod hub;
mod ios;
#[cfg(windows)]
mod managed_preview;
#[cfg(test)]
mod managed_tests;
mod preview_input;
mod preview_metadata;

use crate::forward_registry::ForwardLifetime;

#[cfg(windows)]
pub use managed_preview::configure_hub;

#[cfg(not(windows))]
pub fn configure_hub(_: PathBuf, _: PathBuf, _: String) {}

pub(crate) fn live_preview_available() -> bool {
    #[cfg(windows)]
    return managed_preview::available();
    #[cfg(not(windows))]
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
    geometry: (u32, u32),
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

struct ManagedPreview {
    #[cfg(windows)]
    owner: Arc<managed_preview::Owner>,
    target: AndroidTarget,
    serial: String,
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
        if self.life.is_revoked() || now_ms() >= self.auth_expiry as u128 {
            return false;
        }
        if !android_boot_id(&self.target.transport_id, None)
            .is_ok_and(|id| id == self.target.boot_id)
        {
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

#[cfg(any(windows, test))]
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

    fn require_lease(
        &mut self,
        thread_id: &str,
        session_id: &str,
        principal: &str,
        require_control: bool,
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
        if !lease.agent_owned {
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
    let Some(principal) = session
        .map(|s| s.session_id.as_str())
        .filter(|s| !s.is_empty())
    else {
        return V3Response::error(401, "unauthorized", "Authentication is required.");
    };
    let st_arc = state_for(ctx.base_dir);
    let lock = || st_arc.lock().unwrap_or_else(|p| p.into_inner());
    {
        let mut st = lock();
        st.ensure_init();
    }
    match route_id {
        "device-inventory" | "device-create-duo" => {
            if route_id == "device-create-duo" {
                if let Err(r) = authorize_device(ctx, principal, true) {
                    return r;
                }
                if !cfg!(target_os = "macos") || !lock().injected_devices.is_empty() {
                    return V3Response::error(
                        501,
                        "device_duo_unavailable",
                        "Duo creation is unavailable.",
                    );
                }
                // CoreSimulator is shared by every workspace on this host.
                static CREATE: Mutex<()> = Mutex::new(());
                let _guard = CREATE.lock().unwrap_or_else(|p| p.into_inner());
                let cancel = workspace_shutdown().subscribe();
                let result = ios::create_duo(&cancel, || {
                    authorize_device(ctx, principal, true)
                        .map_err(|_| "Device access revoked".to_owned())
                });
                if let Err(r) = authorize_device(ctx, principal, true) {
                    return r;
                }
                if let Err(msg) = result {
                    return V3Response::error(502, "device_duo_unavailable", &msg);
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
                && let Err(response) = authorize_device(ctx, principal, access == "control")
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
                && !session.is_some_and(|s| s.scopes.iter().any(|scope| scope == "session:operate"))
            {
                return V3Response::error(
                    403,
                    "insufficient_scope",
                    "Device control requires operate access.",
                );
            }
            let found = found.map(|l| {
                l.principal = principal.to_owned();
                l.agent_owned = false;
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
            let lease = match st.require_lease(
                thread_id,
                session_id,
                principal,
                route_id == "device-action",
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
                let lease = match st.require_lease(
                    thread_id,
                    session_id,
                    principal,
                    route_id == "device-action",
                ) {
                    Ok(l) => l,
                    Err(r) => return r,
                };
                if let Err(r) = authorize_device(ctx, principal, route_id == "device-action") {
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
                    let lease = match st.require_lease(
                        thread_id,
                        session_id,
                        principal,
                        route_id == "device-action",
                    ) {
                        Ok(lease) => lease,
                        Err(r) => return r,
                    };
                    lease.session["device"] = current;
                    target.advertise_controls(&mut lease.session["device"]);
                    lease.android_target = Some(target);
                }
                let lease = match st.require_lease(
                    thread_id,
                    session_id,
                    principal,
                    route_id == "device-action",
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
                            Ok((w, h)) if w.cmp(&h) == source_width.cmp(&source_height) => (w, h),
                            Ok(_) => {
                                return V3Response::error(
                                    409,
                                    "stale_frame",
                                    "The simulator rotated. Capture a fresh frame.",
                                );
                            }
                            Err(msg) => return V3Response::error(502, "device_frame_failed", &msg),
                        },
                        (None, None) => (source_width, source_height),
                    };
                    let mut st = lock();
                    let lease = match st.require_lease(thread_id, session_id, principal, false) {
                        Ok(l) => l,
                        Err(r) => return r,
                    };
                    if let Err(r) = authorize_device(ctx, principal, false) {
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
                    if let Err(r) = st.require_lease(thread_id, session_id, principal, false) {
                        return r;
                    }
                    if let Err(r) = authorize_device(ctx, principal, false) {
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
                            .require_lease(thread_id, session_id, principal, true)
                            .map_err(|_| "Device lease expired".to_owned())?;
                        authorize_device(ctx, principal, true)
                            .map_err(|_| "Device access revoked".to_owned())?;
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
                        if let Err(r) = authorize_device(ctx, principal, true) {
                            return r;
                        }
                        let mut st = lock();
                        if let Err(r) = st.require_lease(thread_id, session_id, principal, true) {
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
                    if let Err(r) = st.require_lease(thread_id, session_id, principal, true) {
                        return r;
                    }
                    drop(st);
                    if let Err(r) = authorize_device(ctx, principal, true) {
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
                            if let Err(r) = st.require_lease(thread_id, session_id, principal, true)
                            {
                                return r;
                            }
                            drop(st);
                            if let Err(r) = authorize_device(ctx, principal, true) {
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
                    if let Err(r) = st.require_lease(thread_id, session_id, principal, true) {
                        return r;
                    }
                    if let Err(r) = authorize_device(ctx, principal, true) {
                        return r;
                    }
                    if let Some(lease) = st.leases.get_mut(session_id) {
                        lease.session["device"]["state"] = json!(state);
                    }
                    if let Some(device) = st.inventory.as_mut().and_then(|devices| {
                        devices.iter_mut().find(|device| device["id"] == device_id)
                    }) {
                        device["state"] = json!(state);
                    }
                    return V3Response::json(200, json!({"version": 1, "delivered": true}));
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
                if let Some(target) = ios_target {
                    return match target.input(
                        &body,
                        geometry,
                        frame.and_then(|f| f.display),
                        Some(&cancel),
                        || {
                            lock()
                                .require_lease(thread_id, session_id, principal, true)
                                .map_err(|_| "Device lease expired".to_owned())?;
                            authorize_device(ctx, principal, true)
                                .map_err(|_| "Device access revoked".to_owned())
                        },
                    ) {
                        Ok(()) => V3Response::json(200, json!({"version": 1, "delivered": true})),
                        Err(msg) if msg == "stale_frame" => {
                            V3Response::error(409, "stale_frame", "Capture a fresh frame.")
                        }
                        Err(msg) => V3Response::error(502, "device_action_failed", &msg),
                    };
                }
                if let Some(expected) = geometry {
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
                let mut st = lock();
                if let Err(r) = st.require_lease(thread_id, session_id, principal, true) {
                    return r;
                }
                drop(st);
                if let Err(r) = authorize_device(ctx, principal, true) {
                    return r;
                }
                return match execute_device_action(
                    &platform,
                    &device_id,
                    android_target.as_ref(),
                    &body,
                    geometry,
                    Some(&cancel),
                    || {
                        authorize_device(ctx, principal, true)
                            .map_err(|_| "Device access revoked".to_owned())
                    },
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
        #[cfg(not(windows))]
        let managed: Option<Arc<ManagedPreview>> = None;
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
                serial: serial.to_owned(),
                target,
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
        #[cfg(windows)]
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
            .map_or_else(|| device["id"].clone(), |m| json!(m.serial));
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
        #[cfg(windows)]
        let endpoints = if let Some(m) = managed.as_ref() {
            let Ok(runtime) = device_runtime() else {
                return V3Response::error(
                    503,
                    "device_preview_unavailable",
                    "Preview worker unavailable.",
                );
            };
            let hub = m.owner.hub();
            runtime.spawn(watch_preview(
                Arc::downgrade(&st_arc),
                preview_id.clone(),
                m.life.clone(),
                hub.stopped(),
                m.auth_expiry,
            ));
            (
                Some(hub.origin.clone()),
                Some(format!(
                    "{}/vendor/serve-emu/ws?device={}&frame-meta=1",
                    hub.origin.replacen("http:", "ws:", 1),
                    m.serial
                )),
                Some(hub.token.clone()),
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
            if prev.managed.is_none() && prev.descriptor["access"] != "control" {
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
                device: prev.managed.as_ref().map(|m| m.serial.clone()),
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
                let response = preview_metadata::android(
                    &base_http,
                    token.as_deref().unwrap_or_default(),
                    &m.serial,
                    route_id == "device-preview-android-devices",
                );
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
    let Ok(socket) = client_stream.socket().try_clone() else {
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
        #[cfg(windows)]
        let _control = if binding.control {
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
            bridge::serve(
                binding,
                m,
                client_stream,
                client_leftover,
                client_ws_key,
                shutdown,
                &remaining,
            );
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
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true);
        let mut child = command
            .spawn()
            .map_err(|_| "Device tool unavailable".to_owned())?;
        let stdout = child
            .stdout
            .take()
            .ok_or("Device tool output unavailable")?;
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
                    return Err("Device tool failed".to_owned());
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

fn discover_host_devices(starting: &[String]) -> (Vec<Value>, Vec<Value>) {
    let mut devices = Vec::new();
    let mut platforms = Vec::new();
    let mut adb = Command::new(
        android_tool_path("adb", "platform-tools").unwrap_or_else(|| PathBuf::from("adb")),
    );
    adb.args(["devices", "-l"]);
    match run_device_command(adb, 1024 * 1024) {
        Ok(out) => {
            devices.extend(discover_android_emulators(&out));
            platforms.push(json!({"platform": "android", "status": "ready"}));
        }
        Err(_) => platforms.push(json!({"platform": "android", "status": "missing_sdk"})),
    }
    if let Some(emulator) = android_emulator_path() {
        let mut command = Command::new(emulator);
        command.arg("-list-avds");
        if let Ok(output) =
            run_device_command_with_timeout(command, 64 * 1024, None, Duration::from_secs(3))
        {
            merge_android_avds(&mut devices, &output, starting);
        }
    }
    retain_unique_android_devices(&mut devices);
    #[cfg(target_os = "macos")]
    {
        let mut xcrun = Command::new("/usr/bin/xcrun");
        xcrun.args(["simctl", "list", "devices", "available", "-j"]);
        match ios_inventory_response(run_device_command(xcrun, 4 * 1024 * 1024)) {
            Some(parsed) => {
                if let Some(runtimes) = parsed.get("devices").and_then(Value::as_object) {
                    let input = ios::IosDevice::available();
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
                        devices.push(json!({
                            "id": format!("ios:{udid}"), "name": name.chars().take(256).collect::<String>(),
                            "platform": "ios", "state": if sim.get("state").and_then(Value::as_str) == Some("Booted") { "running" } else { "stopped" },
                            "input": input, "accessibility": input,
                            "foldable": sim["deviceTypeIdentifier"] == ios::DUO_DEVICE_TYPE,
                        }));
                    }
                }
                let mut platform = json!({"platform": "ios", "status": "ready"});
                if let Ok(available) =
                    ios::duo_runtime_available(Some(&workspace_shutdown().subscribe()))
                {
                    platform["foldableRuntimeAvailable"] = json!(available);
                    platform["foldableDeviceExists"] =
                        json!(devices.iter().any(|d| d["foldable"] == true));
                }
                platforms.push(platform);
            }
            None => platforms.push(json!({"platform": "ios", "status": "unavailable"})),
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
        let mut command = Command::new("/usr/bin/xcrun");
        command.args(["simctl", "io", udid, "screenshot", "--type=png"]);
        if let Some(id) = display {
            command.arg(format!("--display={id}"));
        }
        command.arg("-");
        run_device_command_cancellable(command, 16 * 1024 * 1024, cancel)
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

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::auth::{AuthStore, PAIRING_TTL_MS, PairingOptions};
    use crate::events::EventBus;
    use crate::http_v3::{REMOTE_PROTOCOL_VERSION_HEADER, dispatch_v3_api};
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpListener};
    use std::sync::atomic::Ordering;
    use std::thread;

    struct MockPreviewServer {
        addr: SocketAddr,
        stop: Arc<AtomicBool>,
        handle: Option<thread::JoinHandle<()>>,
    }

    impl MockPreviewServer {
        fn start() -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
            let addr = listener.local_addr().unwrap();
            let stop = Arc::new(AtomicBool::new(false));
            let sf = Arc::clone(&stop);
            let handle = thread::spawn(move || {
                while !sf.load(Ordering::Acquire) {
                    let Ok((mut s, _)) = listener.accept() else {
                        break;
                    };
                    if sf.load(Ordering::Acquire) {
                        break;
                    }
                    let mut req_buf = [0u8; 2048];
                    let _ = s.read(&mut req_buf);
                    let body = br#"{"devices":[{"serial":"duo-1"}],"defaultSerial":"duo-1"}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = s.write_all(resp.as_bytes());
                    let _ = s.write_all(body);
                    let _ = s.flush();
                }
            });
            Self {
                addr,
                stop,
                handle: Some(handle),
            }
        }
    }

    impl Drop for MockPreviewServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Release);
            let _ = TcpStream::connect(self.addr);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    #[test]
    fn ios_inventory_failures_are_unavailable_even_with_xcode_installed() {
        assert!(ios_inventory_response(Err("Device tool timed out".to_owned())).is_none());
        assert!(ios_inventory_response(Err("Device tool failed".to_owned())).is_none());
        assert!(ios_inventory_response(Ok(b"{}".to_vec())).is_none());
        assert!(ios_inventory_response(Ok(b"invalid".to_vec())).is_none());
        assert!(ios_inventory_response(Ok(br#"{"devices":{}}"#.to_vec())).is_some());
    }

    #[test]
    fn inventory_discovery_shares_pending_results_and_refreshes_after_completion() {
        let state = Arc::new(Mutex::new(WorkspaceState::default()));
        let (started, started_rx) = std::sync::mpsc::channel();
        let (release, release_rx) = std::sync::mpsc::channel();
        let owner = {
            let state = Arc::clone(&state);
            std::thread::spawn(move || {
                discover_inventory(&state, || {
                    started.send(()).unwrap();
                    release_rx.recv().unwrap();
                    (vec![json!({"id":"first"})], vec![])
                })
            })
        };
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let (discovery, is_owner) = state.lock().unwrap().begin_discovery();
        assert!(!is_owner);
        let waiter = std::thread::spawn(move || discovery.wait());
        release.send(()).unwrap();
        let first = owner.join().unwrap().unwrap();
        let shared = waiter.join().unwrap().unwrap();
        assert!(Arc::ptr_eq(&first, &shared));
        let next = discover_inventory(&state, || (vec![json!({"id":"next"})], vec![])).unwrap();
        assert_eq!(next.0[0]["id"], "next");
        assert_eq!(
            state.lock().unwrap().inventory.as_ref().unwrap()[0]["id"],
            "next"
        );
    }

    #[test]
    fn failed_inventory_discovery_releases_the_next_refresh() {
        let state = Mutex::new(WorkspaceState::default());
        assert!(
            discover_inventory(&state, || std::panic::resume_unwind(Box::new("fixture"))).is_err()
        );
        assert!(discover_inventory(&state, || (vec![], vec![])).is_ok());
    }

    #[test]
    fn android_hierarchy_redacts_passwords_and_unrecognized_attributes() {
        let input = "UI dump\n<hierarchy rotation=\"0\"><node text=\"Hello &amp; world\" password=\"false\" secret=\"hidden\"/><node password=\"true\" text=\"secret\" content-desc=\"secret\"><node text=\"nested\" hint=\"secret\"/></node></hierarchy>\nUI hierchary dumped to: /dev/tty";
        let result = sanitize_android_hierarchy(input).unwrap();
        assert_eq!(
            result,
            "<hierarchy rotation=\"0\"><node text=\"Hello &amp; world\" password=\"false\"/><node password=\"true\" text=\"\" content-desc=\"\"><node text=\"\" hint=\"\"/></node></hierarchy>"
        );
    }

    #[test]
    fn android_inspection_preserves_command_output_limit_error() {
        assert_eq!(
            parse_android_inspection(Err(DEVICE_OUTPUT_LIMIT_ERROR.to_owned())),
            Err("inspection_too_large")
        );
        assert_eq!(
            parse_android_inspection(Err("Device tool failed".to_owned())),
            Err("inspection_unavailable")
        );
        assert_eq!(
            parse_android_inspection(Ok(vec![0xff])),
            Err("inspection_unavailable")
        );
    }

    #[test]
    fn android_hierarchy_rejects_malformed_and_oversized_input() {
        for input in [
            "<hierarchy><node password=\"tr&#117;e\" text=\"secret\"/></hierarchy>",
            "<hierarchy><node text=\"&external;\"/></hierarchy>",
            "<hierarchy><node text=\"a\" text=\"b\"/></hierarchy>",
            "<hierarchy><node></hierarchy>",
            "<hierarchy><node text=\"<bad\"/></hierarchy>",
        ] {
            assert!(sanitize_android_hierarchy(input).is_err());
        }
        let input = format!(
            "<hierarchy><node text=\"{}\"/></hierarchy>",
            "a".repeat(128_001)
        );
        assert_eq!(
            sanitize_android_hierarchy(&input),
            Err("inspection_too_large")
        );
    }

    #[test]
    fn device_command_child_fixture() {
        if let Ok(address) = std::env::var("PORACODE_TEST_DEVICE_COMMAND_SOCKET") {
            let mut socket = TcpStream::connect(address).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(10)))
                .unwrap();
            let _ = socket.read(&mut [0u8; 1]);
        }
    }

    #[test]
    fn cancelling_device_command_waits_for_child_exit() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (connected, connection) = std::sync::mpsc::channel();
        let accept = std::thread::spawn(move || {
            let _ = connected.send(listener.accept().unwrap().0);
        });
        let (cancel, receiver) = watch::channel(false);
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                "device_workspace::tests::device_command_child_fixture",
                "--nocapture",
            ])
            .env("PORACODE_TEST_DEVICE_COMMAND_SOCKET", address.to_string());
        let worker = std::thread::spawn(move || {
            run_device_command_cancellable(command, 1024, Some(&receiver))
        });
        let socket = connection.recv_timeout(Duration::from_secs(5));
        cancel.send_replace(true);
        if socket.is_err() {
            let _ = TcpStream::connect(address);
        }
        accept.join().unwrap();
        let result = worker.join().unwrap();
        let mut socket = socket.expect("device command fixture did not connect");
        assert_eq!(result, Err("Device command cancelled".to_owned()));
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let result = socket.read(&mut [0u8; 1]);
        assert!(
            matches!(&result, Ok(0))
                || matches!(&result, Err(e) if e.kind() == std::io::ErrorKind::ConnectionReset),
            "child socket remained open: {result:?}"
        );
    }

    #[test]
    fn expired_lease_cancels_pending_device_commands() {
        let (cancel, receiver) = watch::channel(false);
        let mut state = WorkspaceState::default();
        state.leases.insert(
            "session".into(),
            DeviceLease {
                session: json!({"device": {"id": "android:example"}}),
                thread_id: "thread".into(),
                principal: "owner".into(),
                agent_owned: false,
                expires_at_ms: 0,
                mock_frame_png: None,
                android_target: None,
                ios_target: None,
                frames: HashMap::new(),
                cancel,
                lane: Arc::new(Mutex::new(())),
            },
        );
        state.ensure_init();
        assert!(state.leases.is_empty());
        assert!(*receiver.borrow());
        let command = Command::new("device-command-must-not-start");
        assert_eq!(
            run_device_command_cancellable(command, 1024, Some(&receiver)),
            Err("Device command cancelled".to_owned())
        );
    }

    #[test]
    fn ios_start_uses_current_available_simulator_state() {
        let id = "01234567-89ab-cdef-0123-456789abcdef";
        let target = format!("ios:{id}");
        let mut list = json!({"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-27-1":[
            {"udid":id,"state":"Shutdown","isAvailable":true}
        ]}});
        assert_eq!(ios_simulator_state(&list, &target).unwrap(), "stopped");
        list["devices"]["com.apple.CoreSimulator.SimRuntime.iOS-27-1"][0]["state"] =
            json!("Booted");
        assert_eq!(ios_simulator_state(&list, &target).unwrap(), "running");
        list["devices"]["com.apple.CoreSimulator.SimRuntime.iOS-27-1"][0]["isAvailable"] =
            json!(false);
        assert!(ios_simulator_state(&list, &target).is_err());
    }

    #[test]
    fn ios_start_requires_a_simulator_uuid() {
        let udid = "01234567-89ab-cdef-0123-456789abcdef";
        assert_eq!(
            ios_start_args("ios", &format!("ios:{udid}")).unwrap(),
            vec!["simctl", "boot", udid]
        );
        assert!(ios_start_args("android", &format!("ios:{udid}")).is_err());
        assert!(ios_start_args("ios", "ios:--all").is_err());
        assert!(ios_start_args("ios", "android:example").is_err());
    }

    #[test]
    fn android_inventory_accepts_only_emulator_transports_and_valid_avd_names() {
        let listing = b"List of devices attached\nphone123 device transport_id:1\nemulator-5554 device product:sdk transport_id:2\nemulator-5556 offline transport_id:3\nemulator-x device transport_id:4\nemulator-5558 device transport_id:0\n";
        assert_eq!(
            android_transports(listing),
            [("emulator-5554".into(), "2".into())]
        );
        assert_eq!(android_avd_name(b"Pixel_8\r\nOK\r\n"), Some("Pixel_8"));
        assert_ne!(android_avd_name(b"Other_AVD\nOK\n"), Some("Pixel_8"));
        for invalid in [b"../bad\n".as_slice(), b"bad name\n", b"\xff", b"\n"] {
            assert!(android_avd_name(invalid).is_none());
        }
        let device = json!({"id":"android:Pixel_8", "platform":"android", "_androidSerial":"emulator-5554", "_androidTransportId":"2"});
        let public = public_device(&device);
        assert_eq!(public["id"], "android:Pixel_8");
        assert!(public.get("_androidSerial").is_none());
        assert!(public.get("_androidTransportId").is_none());
        let phone =
            json!({"id":"android:Pixel_8", "_androidSerial":"phone123", "_androidTransportId":"2"});
        assert!(bind_android_target(&phone).is_err());
    }

    #[test]
    fn android_avds_merge_stopped_and_starting_without_overriding_running() {
        let mut devices = vec![json!({"id":"android:Running", "state":"running"})];
        merge_android_avds(
            &mut devices,
            b"Running\nStopped\nStarting\nStopped\n../bad\n-bad\nbad name\n",
            &["Starting".into()],
        );
        assert_eq!(devices.len(), 3);
        assert_eq!(devices[0]["state"], "running");
        assert_eq!(devices[1]["state"], "stopped");
        assert_eq!(devices[2]["state"], "starting");
        devices.push(devices[0].clone());
        merge_android_avds(&mut devices, b"Running", &[]);
        retain_unique_android_devices(&mut devices);
        assert!(
            devices
                .iter()
                .all(|device| device["id"] != "android:Running")
        );
    }

    #[test]
    fn android_targets_require_transport_and_matching_boot_identity() {
        for id in ["", "0", "-1", "1 --other", "18446744073709551616"] {
            assert!(!valid_transport_id(id));
        }
        assert!(valid_transport_id("42"));
        let target = AndroidTarget {
            transport_id: "42".into(),
            boot_id: Uuid::from_u128(1),
        };
        let mut device = json!({"id":"android:example"});
        target.advertise_controls(&mut device);
        assert_eq!(device["controls"]["bootId"], target.boot_id.to_string());
        assert_eq!(
            public_device(&device)["controls"]["actions"],
            json!(android_controls::ACTIONS)
        );
        assert!(target.verify_boot(Uuid::from_u128(1)).is_ok());
        assert!(target.verify_boot(Uuid::from_u128(2)).is_err());
        let command = android_command(&target.transport_id);
        assert_eq!(command.get_args().collect::<Vec<_>>(), ["-t", "42"]);
        assert!(run_android_command(None, &["shell", "input"], 1024, None).is_err());
        let device =
            json!({"id": "android:example", "platform": "android", "_androidTransportId": "42"});
        assert!(public_device(&device).get("_androidTransportId").is_none());
        assert!(bind_android_target(&json!({"id": "android:example"})).is_err());
    }

    #[test]
    fn android_text_is_quoted_for_the_remote_shell() {
        let args = device_action_args(
            "android",
            "android:example",
            &json!({"kind": "text", "text": "a 'b'; $HOME"}),
            None,
        )
        .unwrap();
        assert_eq!(args.last().unwrap(), "'a%s'\\''b'\\'';%s$HOME'");
        for text in ["bad%s", "line\nbreak", "\u{e9}"] {
            assert!(
                device_action_args(
                    "android",
                    "android:example",
                    &json!({"kind": "text", "text": text}),
                    None
                )
                .is_err()
            );
        }
    }

    #[test]
    fn lease_ownership_and_public_metadata_are_enforced() {
        let device = json!({
            "id": "android:example", "name": "Example", "platform": "android",
            "state": "running", "input": true, "accessibility": false,
            "previewToken": "private", "previewWsUrl": "ws://127.0.0.1:1234",
            "previewHttpBaseUrl": "http://127.0.0.1:1234", "mockFrameBase64": "private"
        });
        let mut state = WorkspaceState::default();
        state.leases.insert(
            "session".into(),
            DeviceLease {
                session: json!({"device": device, "access": "view"}),
                thread_id: "thread".into(),
                principal: "owner".into(),
                agent_owned: false,
                expires_at_ms: now_ms() + DEVICE_LEASE_TTL_MS,
                mock_frame_png: None,
                android_target: None,
                ios_target: None,
                frames: HashMap::new(),
                cancel: watch::channel(false).0,
                lane: Arc::new(Mutex::new(())),
            },
        );
        assert!(
            state
                .require_lease("thread", "session", "other", false)
                .is_err()
        );
        assert!(state.require_lease("thread", "session", "", false).is_err());
        assert!(
            state
                .require_lease("other", "session", "owner", false)
                .is_err()
        );
        assert!(
            state
                .require_lease("thread", "session", "owner", true)
                .is_err()
        );
        let lease = state
            .require_lease("thread", "session", "owner", false)
            .unwrap();
        let public = public_session(&lease.session);
        for key in [
            "previewToken",
            "previewWsUrl",
            "previewHttpBaseUrl",
            "mockFrameBase64",
        ] {
            assert!(public["device"].get(key).is_none());
        }
        assert_eq!(lease.session["device"]["previewToken"], "private");
    }

    #[test]
    fn read_only_session_can_view_but_not_control_preview() {
        let dir = tempfile::tempdir().unwrap();
        let auth = AuthStore::open(&dir.path().join("auth.json"));
        let (pairing, _, _) = auth
            .mint_pairing_with_options(
                PairingOptions {
                    scopes: vec!["session:read".into()],
                    label: None,
                    ttl_ms: PAIRING_TTL_MS,
                    ephemeral: false,
                    session_ttl_ms: None,
                },
                false,
            )
            .unwrap();
        let credentials = auth.exchange_pairing(&pairing, None, None).unwrap();
        let session = auth
            .authenticate(
                credentials["accessToken"].as_str().unwrap(),
                &["session:read"],
            )
            .unwrap();
        assert!(
            auth.authenticate_session(&session.session_id, preview_scopes(false))
                .is_ok()
        );
        assert!(
            auth.authenticate_session(&session.session_id, preview_scopes(true))
                .is_err()
        );
    }

    #[test]
    fn native_device_lifecycle_fold_stripping_and_preview_ticket() {
        let dir = tempfile::tempdir().expect("tempdir");
        let preview_srv = MockPreviewServer::start();
        let auth = AuthStore::open(&dir.path().join("auth.json"));
        let (pairing, _, _) = auth
            .mint_pairing_with_options(
                PairingOptions {
                    scopes: vec!["session:read".into(), "session:operate".into()],
                    label: None,
                    ttl_ms: PAIRING_TTL_MS,
                    ephemeral: false,
                    session_ttl_ms: None,
                },
                false,
            )
            .unwrap();
        let tok = auth.exchange_pairing(&pairing, None, None).unwrap()["accessToken"]
            .as_str()
            .unwrap()
            .to_owned();

        let mut png = std::io::Cursor::new(Vec::new());
        image::RgbaImage::from_pixel(2, 2, image::Rgba([1, 2, 3, 255]))
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        register_mock_devices_for_test(
            Some(dir.path()),
            vec![json!({
                "id": "duo-1",
                "name": "Surface Duo",
                "platform": "android",
                "foldable": true,
                "state": "running",
                "input": true,
                "accessibility": true,
                "controls": { "version": 1, "bootId": Uuid::new_v4().to_string(), "actions": ["read", "fold"] },
                "mockFrameBase64": STANDARD.encode(png.into_inner()),
                "previewToken": "private-fixture-token",
                "previewHttpBaseUrl": format!("http://{}", preview_srv.addr),
                "previewWsUrl": format!("ws://{}/vendor/serve-emu/ws", preview_srv.addr),
            })],
        );

        let events = EventBus::new();
        let ctx = V3DispatchContext {
            owner_generation: "gen-1",
            desktop_id: "desk-1",
            host_label: "Host",
            host_mode: "desktop",
            app_version: "1.0.0",
            http_base_url: "http://127.0.0.1:8080",
            ws_base_url: "ws://127.0.0.1:8080/ws",
            direct_loopback_peer: true,
            db: None,
            auth: Some(&auth),
            events: &events,
            native_supervisor: None,
            supervisor_bridge: None,
            supervisor_sessions: None,
            provider_dispatcher: None,
            settings: None,
            base_dir: Some(dir.path()),
            durable: None,
            uploads: None,
            local_images: None,
            image_store: None,
            child_media: None,
            uptime_ms: 0,
            requests_total: 0,
            ws_active: 0,
            helpers: None,
            service_support: None,
            native_requests: None,
            host_capabilities: None,
            forwards: None,
            environments: None,
            computer_use: None,
        };

        // Non-current protocol peer has `fold` stripped.
        let legacy_headers = vec![("authorization".to_owned(), format!("Bearer {tok}"))];
        let inv_legacy = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/devices",
                query: &[],
                headers: &legacy_headers,
                body: &[],
            },
            &ctx,
        )
        .unwrap();
        assert_eq!(inv_legacy.status, 200);
        let inv_legacy_json: Value = serde_json::from_slice(&inv_legacy.body).unwrap();
        let generation = inv_legacy_json["generation"].as_str().unwrap();
        for key in [
            "mockFrameBase64",
            "previewHttpBaseUrl",
            "previewWsUrl",
            "previewToken",
        ] {
            assert!(inv_legacy_json["devices"][0].get(key).is_none());
        }
        assert_eq!(
            inv_legacy_json["devices"][0]["controls"]["actions"],
            json!(["read"])
        );

        let current_headers = vec![
            ("authorization".to_owned(), format!("Bearer {tok}")),
            (
                REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                crate::REMOTE_PROTOCOL_VERSION.to_string(),
            ),
        ];

        // Attach + capture frame + action + preview open + ticket + http proxy + detach.
        let attached = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/threads/t1/devices",
                query: &[],
                headers: &current_headers,
                body: &serde_json::to_vec(&json!({ "version": 1, "generation": generation, "deviceId": "duo-1", "access": "control", "agentAccess": "none" }))
                    .unwrap(),
            },
            &ctx,
        )
        .unwrap();
        assert_eq!(attached.status, 200);
        let attached_json: Value = serde_json::from_slice(&attached.body).unwrap();
        for key in [
            "mockFrameBase64",
            "previewHttpBaseUrl",
            "previewWsUrl",
            "previewToken",
        ] {
            assert!(attached_json["device"].get(key).is_none());
        }
        let sess_id = attached_json["id"].as_str().unwrap().to_owned();
        assert_eq!(
            attached_json["device"]["controls"]["actions"],
            json!(["read", "fold"])
        );

        let frame = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: &format!("/api/threads/t1/devices/{sess_id}/frame"),
                query: &[],
                headers: &current_headers,
                body: &[],
            },
            &ctx,
        )
        .unwrap();
        assert_eq!(frame.status, 200);
        let frame_json: Value = serde_json::from_slice(&frame.body).unwrap();
        assert_eq!(frame_json["mimeType"], "image/jpeg");
        assert!(
            frame_json["id"]
                .as_str()
                .and_then(|id| Uuid::parse_str(id).ok())
                .is_some()
        );

        let post = |suffix: &str, body: Value| {
            dispatch_v3_api(
                &V3Request {
                    method: "POST",
                    path: &format!("/api/threads/t1/devices/{sess_id}/preview/v1{suffix}"),
                    query: &[],
                    headers: &current_headers,
                    body: &serde_json::to_vec(&body).unwrap(),
                },
                &ctx,
            )
            .unwrap()
        };
        assert_eq!(
            post(
                "",
                json!({"version": 1, "generation": Uuid::new_v4().to_string()})
            )
            .status,
            409
        );
        assert_eq!(post("", json!({"version": 1, "generation": generation, "upstreamHttpBaseUrl": "http://127.0.0.1:1234"})).status, 400);
        let open = || {
            let response = post("", json!({"version": 1, "generation": generation}));
            assert_eq!(response.status, 200);
            assert!(!String::from_utf8_lossy(&response.body).contains("private-fixture-token"));
            let descriptor: Value = serde_json::from_slice(&response.body).unwrap();
            assert_eq!(descriptor["generation"], generation);
            assert_eq!(descriptor["sessionId"], sess_id);
            assert_eq!(descriptor["clientDeviceId"], "duo-1");
            descriptor["id"].as_str().unwrap().to_owned()
        };
        let prev_id = open();
        let emu_api = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: &format!(
                    "/api/threads/t1/devices/{sess_id}/preview/v1/vendor/serve-emu/api/devices"
                ),
                query: &[("previewId".to_owned(), prev_id.clone())],
                headers: &current_headers,
                body: &[],
            },
            &ctx,
        )
        .unwrap();
        assert_eq!(emu_api.status, 200);
        let ticket = |id: &str| {
            let response = post(
                "/websocket-ticket",
                json!({"version": 1, "previewId": id, "channel": "android"}),
            );
            assert_eq!(response.status, 200);
            let ticket = serde_json::from_slice::<Value>(&response.body).unwrap()["ticket"]
                .as_str()
                .unwrap()
                .to_owned();
            assert!(ticket.starts_with(DEVICE_PREVIEW_TICKET_PREFIX));
            ticket
        };
        let consume = |ticket: &str, channel: &str, device: &str| {
            consume_preview_ws_ticket(
                Some(dir.path()),
                ticket,
                "t1",
                &sess_id,
                channel,
                device,
                Some(&auth),
            )
        };
        assert_eq!(
            post(
                "/websocket-ticket",
                json!({"version": 1, "previewId": prev_id, "channel": "ios"})
            )
            .status,
            400
        );
        let first = ticket(&prev_id);
        let binding = consume(&first, "android", "duo-1").expect("valid");
        assert!(consume(&first, "android", "duo-1").is_err());
        assert!(consume(&ticket(&prev_id), "ios", "duo-1").is_err());
        assert!(consume(&ticket(&prev_id), "android", "another").is_err());
        let stale = ticket(&prev_id);
        assert_eq!(
            post("/close", json!({"version":1,"previewId":prev_id})).status,
            200
        );
        assert!(consume(&stale, "android", "duo-1").is_err());
        let revoked = ticket(&open());
        assert!(auth.revoke_session(&binding.principal).unwrap());
        assert!(consume(&revoked, "android", "duo-1").is_err());
    }
}
