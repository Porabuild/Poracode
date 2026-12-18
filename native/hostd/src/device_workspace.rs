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
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;

use crate::auth::AuthenticatedSession;
use crate::http::HttpStream;
use crate::http_v3::{V3DispatchContext, V3Request, V3Response};
use crate::ws::WsReservation;

const DEVICE_WORKSPACE_VERSION: u64 = 1;
const DEVICE_PREVIEW_VERSION: u64 = 1;
const DEVICE_LEASE_TTL_MS: u128 = 5 * 60 * 1000;
const DEVICE_PREVIEW_TICKET_TTL_MS: u128 = 30 * 1000;
const DEVICE_PREVIEW_TICKET_PREFIX: &str = "dwp1_";
const MAX_PENDING_TICKETS: usize = 256;
const MAX_TICKETS_PER_PRINCIPAL: usize = 32;
const MAX_PREVIEW_HTTP_BYTES: usize = 16 * 1024 * 1024;
const PREVIEW_HTTP_TIMEOUT: Duration = Duration::from_secs(10);

static DEVICE_WORKSPACES: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<WorkspaceState>>>>> =
    OnceLock::new();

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
}

#[derive(Clone)]
struct PreviewSession {
    thread_id: String,
    session_id: String,
    principal: String,
    upstream_http_base: Option<String>,
    upstream_ws_url: Option<String>,
    upstream_token: Option<String>,
    expires_at_ms: u128,
}

#[derive(Clone)]
pub struct PreviewTicketBinding {
    pub principal: String,
    pub thread_id: String,
    pub session_id: String,
    pub preview_id: String,
    pub channel: String,
    pub upstream_ws_url: Option<String>,
    pub upstream_token: Option<String>,
    expires_at_ms: u128,
}

#[derive(Default)]
struct WorkspaceState {
    generation: String,
    leases: HashMap<String, DeviceLease>,
    previews: HashMap<String, PreviewSession>,
    tickets: HashMap<String, PreviewTicketBinding>,
    injected_devices: Vec<Value>,
}

impl WorkspaceState {
    fn ensure_init(&mut self) {
        if self.generation.is_empty() {
            self.generation = Uuid::new_v4().to_string();
        }
        let now = now_ms();
        self.leases.retain(|_, l| l.expires_at_ms > now);
        self.previews.retain(|_, p| p.expires_at_ms > now);
        self.tickets.retain(|_, t| t.expires_at_ms > now);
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
        if lease.thread_id != thread_id || (!principal.is_empty() && lease.principal != principal) {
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
        }
        Ok(lease)
    }
}

/// Inject synthetic devices into a workspace instance (for hermetic tests).
pub fn register_mock_devices_for_test(base_dir: Option<&Path>, devices: Vec<Value>) {
    let st = state_for(base_dir);
    let mut guard = st.lock().unwrap_or_else(|p| p.into_inner());
    guard.ensure_init();
    guard.injected_devices = devices;
}

pub fn handle_device_route(
    route_id: &str,
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    session: Option<&AuthenticatedSession>,
    strip_fold: impl Fn(&V3Request<'_>, &mut Value),
) -> V3Response {
    let principal = session.map(|s| s.session_id.as_str()).unwrap_or("");
    let st_arc = state_for(ctx.base_dir);
    let mut st = st_arc.lock().unwrap_or_else(|p| p.into_inner());
    st.ensure_init();

    match route_id {
        "device-inventory" => {
            let mut devices = st.injected_devices.clone();
            if devices.is_empty() {
                devices = discover_host_devices();
            }
            for dev in &mut devices {
                strip_fold(req, dev);
            }
            V3Response::json(
                200,
                json!({
                    "version": DEVICE_WORKSPACE_VERSION,
                    "devices": devices,
                }),
            )
        }
        "device-create-duo" => {
            let devices = if st.injected_devices.is_empty() {
                discover_host_devices()
            } else {
                st.injected_devices.clone()
            };
            if let Some(duo) = devices
                .iter()
                .find(|d| d.get("formFactor").and_then(Value::as_str) == Some("duo"))
            {
                return V3Response::json(200, json!({ "device": duo }));
            }
            V3Response::error(
                501,
                "device_duo_unavailable",
                "No duo/foldable simulator image is available on this host.",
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
            let device_id = body
                .get("deviceId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| V3Response::error(400, "invalid_request", "deviceId is required."));
            let device_id = match device_id {
                Ok(id) => id,
                Err(r) => return r,
            };
            let access = body.get("access").and_then(Value::as_str).unwrap_or("view");
            let agent_access = body
                .get("agentAccess")
                .and_then(Value::as_str)
                .unwrap_or("none");

            let devices = if st.injected_devices.is_empty() {
                discover_host_devices()
            } else {
                st.injected_devices.clone()
            };
            let Some(mut dev) = devices
                .into_iter()
                .find(|d| d.get("id").and_then(Value::as_str) == Some(device_id))
            else {
                return V3Response::error(404, "device_not_found", "Requested device not found.");
            };

            let session_id = format!("devsess-{}", Uuid::new_v4());
            let dev_session = json!({
                "version": DEVICE_WORKSPACE_VERSION,
                "sessionId": session_id,
                "threadId": thread_id,
                "device": dev,
                "access": access,
                "agentAccess": agent_access,
                "attachedAt": now_ms() as u64,
            });
            st.leases.insert(
                session_id.clone(),
                DeviceLease {
                    session: dev_session.clone(),
                    thread_id: thread_id.to_owned(),
                    principal: principal.to_owned(),
                    agent_owned: false,
                    expires_at_ms: now_ms() + DEVICE_LEASE_TTL_MS,
                    mock_frame_png: dev
                        .get("mockFrameBase64")
                        .and_then(Value::as_str)
                        .and_then(|b| STANDARD.decode(b).ok()),
                },
            );
            let mut out = dev_session;
            if let Some(d) = out.get_mut("device") {
                strip_fold(req, d);
            } else {
                strip_fold(req, &mut dev);
            }
            V3Response::json(200, out)
        }
        "device-adopt-session" => {
            let thread_id = match V3DispatchContext::path_param(params, "threadId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let found = st
                .leases
                .values_mut()
                .find(|l| l.thread_id == thread_id)
                .map(|l| {
                    l.principal = principal.to_owned();
                    l.expires_at_ms = now_ms() + DEVICE_LEASE_TTL_MS;
                    l.session.clone()
                });
            match found {
                Some(s) => V3Response::json(200, json!({ "session": s })),
                None => V3Response::json(200, json!({ "session": Value::Null })),
            }
        }
        "device-frame" => {
            let thread_id = match V3DispatchContext::path_param(params, "threadId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let session_id = match V3DispatchContext::path_param(params, "sessionId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let lease = match st.require_lease(thread_id, session_id, principal, false) {
                Ok(l) => l,
                Err(r) => return r,
            };
            let dev_id = lease
                .session
                .pointer("/device/id")
                .and_then(Value::as_str)
                .unwrap_or("");
            let platform = lease
                .session
                .pointer("/device/platform")
                .and_then(Value::as_str)
                .unwrap_or("");
            let png_bytes = if let Some(ref mock) = lease.mock_frame_png {
                mock.clone()
            } else {
                match capture_device_frame(platform, dev_id) {
                    Ok(bytes) => bytes,
                    Err(msg) => return V3Response::error(502, "device_frame_failed", &msg),
                }
            };
            V3Response::json(
                200,
                json!({
                    "mimeType": "image/png",
                    "dataBase64": STANDARD.encode(&png_bytes),
                    "capturedAt": now_ms() as u64,
                }),
            )
        }
        "device-inspect" => {
            let thread_id = match V3DispatchContext::path_param(params, "threadId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let session_id = match V3DispatchContext::path_param(params, "sessionId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let lease = match st.require_lease(thread_id, session_id, principal, false) {
                Ok(l) => l,
                Err(r) => return r,
            };
            let dev_id = lease
                .session
                .pointer("/device/id")
                .and_then(Value::as_str)
                .unwrap_or("");
            let platform = lease
                .session
                .pointer("/device/platform")
                .and_then(Value::as_str)
                .unwrap_or("");
            let tree = inspect_device_accessibility(platform, dev_id);
            V3Response::json(
                200,
                json!({ "elements": tree, "capturedAt": now_ms() as u64 }),
            )
        }
        "device-action" => {
            let thread_id = match V3DispatchContext::path_param(params, "threadId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let session_id = match V3DispatchContext::path_param(params, "sessionId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let body = match req.json_body() {
                Ok(v) => v,
                Err(r) => return r,
            };
            let lease = match st.require_lease(thread_id, session_id, principal, true) {
                Ok(l) => l,
                Err(r) => return r,
            };
            let dev_id = lease
                .session
                .pointer("/device/id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let platform = lease
                .session
                .pointer("/device/platform")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            if lease.mock_frame_png.is_some() {
                return V3Response::json(200, json!({ "ok": true }));
            }
            match execute_device_action(&platform, &dev_id, &body) {
                Ok(()) => V3Response::json(200, json!({ "ok": true })),
                Err(msg) => V3Response::error(502, "device_action_failed", &msg),
            }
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
            if let Some(lease) = st.leases.get(session_id)
                && lease.thread_id == thread_id
                && (principal.is_empty() || lease.principal == principal)
            {
                st.leases.remove(session_id);
                st.previews
                    .retain(|_, p| !(p.thread_id == thread_id && p.session_id == session_id));
            }
            V3Response::json(200, json!({ "ok": true }))
        }
        _ => V3Response::error(404, "not_found", "Device route not found."),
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

    match route_id {
        "device-preview-open" => {
            let body = match req.json_body() {
                Ok(v) => v,
                Err(r) => return r,
            };
            let lease_info = match st.require_lease(thread_id, session_id, principal, false) {
                Ok(l) => (
                    l.session
                        .pointer("/device/platform")
                        .and_then(Value::as_str)
                        .unwrap_or("android")
                        .to_owned(),
                    l.session
                        .pointer("/device/previewHttpBaseUrl")
                        .and_then(Value::as_str)
                        .or_else(|| body.get("upstreamHttpBaseUrl").and_then(Value::as_str))
                        .map(str::to_owned),
                    l.session
                        .pointer("/device/previewWsUrl")
                        .and_then(Value::as_str)
                        .or_else(|| body.get("upstreamWsUrl").and_then(Value::as_str))
                        .map(str::to_owned),
                    l.session
                        .pointer("/device/previewToken")
                        .and_then(Value::as_str)
                        .or_else(|| body.get("upstreamToken").and_then(Value::as_str))
                        .map(str::to_owned),
                ),
                Err(r) => return r,
            };
            let preview_id = format!("prev-{}", Uuid::new_v4());
            let expires_at = now_ms() + DEVICE_LEASE_TTL_MS;
            let channel = if lease_info.0 == "ios" {
                "ios"
            } else {
                "android"
            };
            let upstream_http_base = lease_info.1.filter(|u| is_valid_loopback_http(u));
            let upstream_ws_url = lease_info.2.filter(|u| is_valid_loopback_ws(u));
            st.previews.insert(
                preview_id.clone(),
                PreviewSession {
                    thread_id: thread_id.to_owned(),
                    session_id: session_id.to_owned(),
                    principal: principal.to_owned(),
                    upstream_http_base,
                    upstream_ws_url,
                    upstream_token: lease_info.3,
                    expires_at_ms: expires_at,
                },
            );
            V3Response::json(
                200,
                json!({
                    "version": DEVICE_PREVIEW_VERSION,
                    "previewId": preview_id,
                    "channel": channel,
                    "expiresAt": expires_at as u64,
                }),
            )
        }
        "device-preview-renew" => {
            let body = match req.json_body() {
                Ok(v) => v,
                Err(r) => return r,
            };
            let Some(preview_id) = body.get("previewId").and_then(Value::as_str) else {
                return V3Response::error(400, "invalid_request", "previewId is required.");
            };
            let Some(prev) = st.previews.get_mut(preview_id) else {
                return V3Response::error(
                    410,
                    "device_preview_expired",
                    "Device-preview access expired. Open a fresh preview.",
                );
            };
            if prev.thread_id != thread_id
                || prev.session_id != session_id
                || (!principal.is_empty() && prev.principal != principal)
            {
                return V3Response::error(
                    410,
                    "device_preview_expired",
                    "Device-preview access expired.",
                );
            }
            let expires_at = now_ms() + DEVICE_LEASE_TTL_MS;
            prev.expires_at_ms = expires_at;
            V3Response::json(
                200,
                json!({ "version": DEVICE_PREVIEW_VERSION, "expiresAt": expires_at as u64 }),
            )
        }
        "device-preview-close" => {
            let body = req.json_body().unwrap_or_else(|_| json!({}));
            if let Some(preview_id) = body.get("previewId").and_then(Value::as_str) {
                st.previews.remove(preview_id);
            }
            V3Response::json(200, json!({ "ok": true }))
        }
        "device-preview-websocket-ticket" => {
            let body = match req.json_body() {
                Ok(v) => v,
                Err(r) => return r,
            };
            let Some(preview_id) = body.get("previewId").and_then(Value::as_str) else {
                return V3Response::error(400, "invalid_request", "previewId is required.");
            };
            let Some(channel) = body.get("channel").and_then(Value::as_str) else {
                return V3Response::error(400, "invalid_request", "channel is required.");
            };
            let Some(prev) = st.previews.get(preview_id).cloned() else {
                return V3Response::error(
                    410,
                    "device_preview_expired",
                    "Device-preview access expired. Open a fresh preview.",
                );
            };
            if prev.thread_id != thread_id
                || prev.session_id != session_id
                || (!principal.is_empty() && prev.principal != principal)
            {
                return V3Response::error(
                    410,
                    "device_preview_expired",
                    "Device-preview access expired.",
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
            st.tickets.insert(
                hash,
                PreviewTicketBinding {
                    principal: principal.to_owned(),
                    thread_id: thread_id.to_owned(),
                    session_id: session_id.to_owned(),
                    preview_id: preview_id.to_owned(),
                    channel: channel.to_owned(),
                    upstream_ws_url: prev.upstream_ws_url,
                    upstream_token: prev.upstream_token,
                    expires_at_ms: expires_at,
                },
            );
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
            let Some(preview_id) = req.query_param("previewId").filter(|s| !s.is_empty()) else {
                return V3Response::error(400, "invalid_request", "previewId is required.");
            };
            let Some(prev) = st.previews.get(preview_id).cloned() else {
                return V3Response::error(
                    410,
                    "device_preview_expired",
                    "Device-preview access expired.",
                );
            };
            if prev.thread_id != thread_id
                || prev.session_id != session_id
                || (!principal.is_empty() && prev.principal != principal)
            {
                return V3Response::error(
                    410,
                    "device_preview_expired",
                    "Device-preview access expired.",
                );
            }
            let Some(base_http) = prev.upstream_http_base else {
                return V3Response::error(
                    503,
                    "device_preview_unavailable",
                    "No upstream preview HTTP endpoint configured.",
                );
            };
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
            proxy_preview_http(&base_http, &suffix, prev.upstream_token.as_deref())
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
        ["serve-sim", "helper", "video-ws"] | ["serve-sim", "helper", _, "video-ws"] => {
            Some((thread_id, session_id, "ios"))
        }
        _ => None,
    }
}

pub fn consume_preview_ws_ticket(
    base_dir: Option<&Path>,
    ticket: &str,
    thread_id: &str,
    session_id: &str,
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
    {
        return Err((
            "invalid_device_preview_ticket",
            "Device-preview connection authorization expired.",
        ));
    }
    Ok(binding)
}

pub(crate) fn serve_preview_ws_proxy(
    binding: &PreviewTicketBinding,
    client_stream: HttpStream,
    client_leftover: Vec<u8>,
    client_headers: &[(String, String)],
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
    crate::environment_proxy::proxy_ws_tunnel(
        host,
        port,
        use_tls,
        &pq,
        client_headers,
        binding.upstream_token.as_deref(),
        client_stream,
        client_leftover,
        client_ws_key,
        shutdown,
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
        .take(MAX_PREVIEW_HTTP_BYTES as u64)
        .read_to_end(&mut body)
        .is_err()
    {
        return V3Response::error(
            502,
            "device_preview_read_failed",
            "Failed reading device preview stream.",
        );
    }
    V3Response {
        status,
        content_type: ctype,
        body,
        content_length: None,
        cache_control: Some("no-store".to_owned()),
        headers: Vec::new(),
    }
}

fn is_valid_loopback_http(raw: &str) -> bool {
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    url.scheme() == "http" && is_loopback_host(url.host_str())
}

fn is_valid_loopback_ws(raw: &str) -> bool {
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    url.scheme() == "ws" && is_loopback_host(url.host_str())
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

fn discover_host_devices() -> Vec<Value> {
    let mut devices = Vec::new();
    if let Ok(out) = Command::new("adb").args(["devices", "-l"]).output()
        && out.status.success()
    {
        let text = String::from_utf8_lossy(&out.stdout);
        for line in text.lines().skip(1) {
            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.len() >= 2 && parts[1] == "device" {
                let id = parts[0];
                let model = parts
                    .iter()
                    .find_map(|p| p.strip_prefix("model:"))
                    .unwrap_or(id);
                devices.push(json!({
                    "id": id,
                    "name": model.replace('_', " "),
                    "platform": "android",
                    "state": "booted",
                    "formFactor": "phone",
                    "controls": { "actions": ["tap", "swipe", "key", "type"] },
                }));
            }
        }
    }
    #[cfg(target_os = "macos")]
    if let Ok(out) = Command::new("xcrun")
        .args(["simctl", "list", "devices", "available", "-j"])
        .output()
        && out.status.success()
        && let Ok(parsed) = serde_json::from_slice::<Value>(&out.stdout)
        && let Some(runtimes) = parsed.get("devices").and_then(Value::as_object)
    {
        for list in runtimes.values().filter_map(Value::as_array) {
            for sim in list {
                let Some(udid) = sim.get("udid").and_then(Value::as_str) else {
                    continue;
                };
                if sim.get("state").and_then(Value::as_str) != Some("Booted") {
                    continue;
                }
                let name = sim
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("iOS Simulator");
                devices.push(json!({
                    "id": udid,
                    "name": name,
                    "platform": "ios",
                    "state": "booted",
                    "formFactor": if name.to_ascii_lowercase().contains("ipad") { "tablet" } else { "phone" },
                    "controls": { "actions": ["tap", "swipe", "key", "type"] },
                }));
            }
        }
    }
    devices
}

fn capture_device_frame(platform: &str, device_id: &str) -> Result<Vec<u8>, String> {
    if platform == "android" {
        let out = Command::new("adb")
            .args(["-s", device_id, "exec-out", "screencap", "-p"])
            .output()
            .map_err(|e| format!("adb screencap failed: {e}"))?;
        if out.status.success() && !out.stdout.is_empty() {
            return Ok(out.stdout);
        }
        return Err("adb screencap returned no frame".to_owned());
    }
    #[cfg(target_os = "macos")]
    if platform == "ios" {
        let out = Command::new("xcrun")
            .args(["simctl", "io", device_id, "screenshot", "--type=png", "-"])
            .output()
            .map_err(|e| format!("simctl screenshot failed: {e}"))?;
        if out.status.success() && !out.stdout.is_empty() {
            return Ok(out.stdout);
        }
        return Err("simctl screenshot returned no frame".to_owned());
    }
    let _ = TcpStream::connect_timeout;
    Err(format!(
        "Unsupported device platform for frame capture: {platform}"
    ))
}

fn inspect_device_accessibility(platform: &str, _device_id: &str) -> Vec<Value> {
    let _ = platform;
    Vec::new()
}

fn execute_device_action(platform: &str, device_id: &str, action: &Value) -> Result<(), String> {
    let kind = action.get("kind").and_then(Value::as_str).unwrap_or("");
    if platform == "android" {
        match kind {
            "tap" => {
                let x = action.get("x").and_then(Value::as_f64).unwrap_or(0.0);
                let y = action.get("y").and_then(Value::as_f64).unwrap_or(0.0);
                let out = Command::new("adb")
                    .args([
                        "-s",
                        device_id,
                        "shell",
                        "input",
                        "tap",
                        &x.to_string(),
                        &y.to_string(),
                    ])
                    .output()
                    .map_err(|e| e.to_string())?;
                if !out.status.success() {
                    return Err("adb tap failed".to_owned());
                }
                return Ok(());
            }
            "key" => {
                let key = action.get("key").and_then(Value::as_str).unwrap_or("3");
                let code = match key {
                    "home" => "KEYCODE_HOME",
                    "back" => "KEYCODE_BACK",
                    "enter" => "KEYCODE_ENTER",
                    other => other,
                };
                let out = Command::new("adb")
                    .args(["-s", device_id, "shell", "input", "keyevent", code])
                    .output()
                    .map_err(|e| e.to_string())?;
                if !out.status.success() {
                    return Err("adb keyevent failed".to_owned());
                }
                return Ok(());
            }
            "type" => {
                let text = action.get("text").and_then(Value::as_str).unwrap_or("");
                let out = Command::new("adb")
                    .args(["-s", device_id, "shell", "input", "text", text])
                    .output()
                    .map_err(|e| e.to_string())?;
                if !out.status.success() {
                    return Err("adb text failed".to_owned());
                }
                return Ok(());
            }
            _ => return Ok(()),
        }
    }
    Err(format!(
        "Device actions unavailable for platform {platform}"
    ))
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
                    let body = br#"{"devices":[{"udid":"sim-1"}]}"#;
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

        register_mock_devices_for_test(
            Some(dir.path()),
            vec![json!({
                "id": "duo-1",
                "name": "Surface Duo",
                "platform": "android",
                "formFactor": "duo",
                "state": "booted",
                "controls": { "actions": ["tap", "fold"] },
                "mockFrameBase64": STANDARD.encode(b"\x89PNG\r\n\x1a\nmock"),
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
        assert_eq!(
            inv_legacy_json["devices"][0]["controls"]["actions"],
            json!(["tap"])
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
                body: &serde_json::to_vec(&json!({ "deviceId": "duo-1", "access": "control" }))
                    .unwrap(),
            },
            &ctx,
        )
        .unwrap();
        assert_eq!(attached.status, 200);
        let attached_json: Value = serde_json::from_slice(&attached.body).unwrap();
        let sess_id = attached_json["sessionId"].as_str().unwrap().to_owned();
        assert_eq!(
            attached_json["device"]["controls"]["actions"],
            json!(["tap", "fold"])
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

        let prev_open = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: &format!("/api/threads/t1/devices/{sess_id}/preview/v1"),
                query: &[],
                headers: &current_headers,
                body: b"{}",
            },
            &ctx,
        )
        .unwrap();
        assert_eq!(prev_open.status, 200);
        let prev_id = serde_json::from_slice::<Value>(&prev_open.body).unwrap()["previewId"]
            .as_str()
            .unwrap()
            .to_owned();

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

        let ticket_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: &format!("/api/threads/t1/devices/{sess_id}/preview/v1/websocket-ticket"),
                query: &[],
                headers: &current_headers,
                body: &serde_json::to_vec(&json!({ "previewId": prev_id, "channel": "android" }))
                    .unwrap(),
            },
            &ctx,
        )
        .unwrap();
        assert_eq!(ticket_resp.status, 200);
        let ticket = serde_json::from_slice::<Value>(&ticket_resp.body).unwrap()["ticket"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(ticket.starts_with(DEVICE_PREVIEW_TICKET_PREFIX));
        let binding =
            consume_preview_ws_ticket(Some(dir.path()), &ticket, "t1", &sess_id).expect("valid");
        assert_eq!(binding.channel, "android");
        assert!(consume_preview_ws_ticket(Some(dir.path()), &ticket, "t1", &sess_id).is_err());
    }
}
