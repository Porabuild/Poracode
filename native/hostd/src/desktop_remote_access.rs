//! Desktop Remote Access controller for `poracode-hostd --desktop-ipc`.
//!
//! Owns the desktop HTTP/WebSocket listener lifecycle, settings hydration and
//! persistence (`remoteAccessEnabled`, `remoteAccessLanAllowed`,
//! `remoteAccessTailscaleHttps`, `remoteAccessAdvertisedUrl`), port memory
//! (`remote-access-port.json`), optional TLS termination (`managed_tls`),
//! Tailscale Serve HTTPS (`managed_supervisor::tailscale`), mDNS discovery
//! (`mdns::MdnsAdvertiser`), and `remote-access-pairing-changed` broadcasts.

use std::io;
use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use poracode_hostdb_writer::stdio::HostReply;
use poracode_supervisor::{ProviderRuntimeDispatcher, SupervisorSessionRegistry};
use serde_json::{Value, json};
use url::Url;

use crate::app_controls::AppControlsMcpServer;
use crate::auth::AuthStore;
use crate::db::EmbeddedDb;
use crate::desktop_ipc::protocol::NativeRequestManager;
use crate::desktop_ipc::service_rpc::{EmbeddedServiceSupport, ServiceRpcError};
use crate::durable::DurableServices;
use crate::events::EventBus;
use crate::http::{HttpServer, ServerState};
use crate::image_store::ImageStore;
use crate::local_image::LocalImages;
use crate::managed_upload::Uploads;
use crate::mdns::MdnsAdvertiser;
use crate::native_supervisor::NativeSupervisor;
use crate::remote_profile;
use crate::settings_authority::{SettingsAuthority, SettingsWriteOptions};
use crate::shutdown::ShutdownSignal;
use crate::static_web::StaticWeb;

/// Hosted web clients a production desktop accepts.
const HOSTED_APP_URLS: [&str; 2] = [
    "https://app.poracode.com",
    "https://app-nightly.poracode.com",
];
const DEFAULT_REMOTE_ACCESS_PORT: u16 = 49152;
const REMOTE_ACCESS_PORT_RANGE_END: u16 = 49252;
const PREFERRED_PORT_RETRY_ATTEMPTS: usize = 6;
const PREFERRED_PORT_RETRY_DELAY: Duration = Duration::from_millis(40);

/// Dependencies needed to bind and rebind the desktop HTTP/WS listener.
#[derive(Clone)]
pub struct DesktopHttpRuntimeDeps {
    pub base_dir: PathBuf,
    pub owner_generation: String,
    pub db: Arc<EmbeddedDb>,
    pub auth: Arc<AuthStore>,
    pub settings: Arc<SettingsAuthority>,
    pub events: Arc<EventBus>,
    pub durable: Arc<DurableServices>,
    pub native_supervisor: Arc<NativeSupervisor>,
    pub supervisor_sessions: Arc<SupervisorSessionRegistry>,
    pub provider_dispatcher: Arc<ProviderRuntimeDispatcher>,
    pub uploads: Arc<Mutex<Uploads>>,
    pub local_images: Arc<Mutex<LocalImages>>,
    pub image_store: Arc<Mutex<ImageStore>>,
    pub web: Option<Arc<StaticWeb>>,
    pub app_controls: Option<Arc<AppControlsMcpServer>>,
    pub hook_secret: Option<String>,
    pub app_version: String,
    pub service_support: Option<Arc<EmbeddedServiceSupport>>,
    pub native_requests: Option<Arc<NativeRequestManager>>,
    pub host_capabilities: Arc<Mutex<Option<Value>>>,
    pub computer_use: Option<Arc<crate::computer_use::ComputerUseService>>,
    pub managed_ssh: Option<Arc<crate::managed_ssh::ManagedSshService>>,
    pub environment_write_permit: Option<crate::ownership::EnvironmentWritePermit>,
}

struct ActiveDesktopListener {
    addr: SocketAddr,
    bind_host: String,
    tls: bool,
    tls_fingerprint: Option<String>,
    stop_signal: Arc<ShutdownSignal>,
    join: Option<JoinHandle<()>>,
    server_state: Arc<ServerState>,
}

impl ActiveDesktopListener {
    fn stop(&mut self) {
        self.stop_signal.trigger();
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}

const LAN_ALLOWED_KEY: &str = "remoteAccessLanAllowed";

struct ControllerState {
    remote_enabled: bool,
    lan_enabled: bool,
    tailscale_https_enabled: bool,
    advertised_url: Option<String>,
    tailscale_serve_url: Option<String>,
    tailscale_last_error: Option<String>,
    pairing: Option<(String, String, u64)>,
    channel: Option<String>,
    dev_server_url: Option<String>,
    app_version: String,
    active_listener: Option<ActiveDesktopListener>,
}

/// Manages the desktop remote-access HTTP/WS listener and pairing state.
pub struct DesktopRemoteAccessController {
    deps: DesktopHttpRuntimeDeps,
    state: Mutex<ControllerState>,
    mdns: Mutex<MdnsAdvertiser>,
    rebind_lock: Mutex<()>,
    environment_suppression: crate::environment_proxy::EnvironmentReconnectSuppression,
}

impl DesktopRemoteAccessController {
    /// Construct a controller hydrated from `SettingsAuthority` without binding yet.
    pub fn new(deps: DesktopHttpRuntimeDeps) -> Self {
        let hydrated = read_hydrated_remote_settings(&deps.settings, &deps.db);
        let app_version = deps.app_version.clone();
        Self {
            deps,
            state: Mutex::new(ControllerState {
                remote_enabled: hydrated.remote_enabled,
                lan_enabled: hydrated.lan_enabled,
                tailscale_https_enabled: hydrated.tailscale_https_enabled,
                advertised_url: hydrated.advertised_url,
                tailscale_serve_url: None,
                tailscale_last_error: None,
                pairing: None,
                channel: None,
                dev_server_url: None,
                app_version,
                active_listener: None,
            }),
            mdns: Mutex::new(MdnsAdvertiser::default()),
            rebind_lock: Mutex::new(()),
            environment_suppression: Default::default(),
        }
    }

    /// Start the initial HTTP/WS listener based on persisted settings.
    pub fn start_initial(&self) -> Result<SocketAddr, String> {
        let _rebind = lock_unpoisoned(&self.rebind_lock);
        let addr = self
            .rebind_locked(false)
            .map_err(|err| format!("desktop remote access start failed: {err}"))?;
        self.warm_up_for_remote_clients();
        Ok(addr)
    }

    /// Read the recent checkouts before the first remote client asks for them.
    fn warm_up_for_remote_clients(&self) {
        if lock_unpoisoned(&self.state).remote_enabled {
            self.deps.durable.prewarm_git_read();
        }
    }

    /// Apply desktop initialization metadata (`channel`, `devServerUrl`, `appVersion`).
    pub fn configure_desktop_init(
        &self,
        channel: Option<&str>,
        dev_server_url: Option<&str>,
        app_version: Option<&str>,
    ) {
        let mut guard = lock_unpoisoned(&self.state);
        if let Some(ch) = channel.map(str::trim).filter(|s| !s.is_empty()) {
            guard.channel = Some(ch.to_owned());
        }
        guard.dev_server_url = dev_server_url
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        if let Some(ver) = app_version.map(str::trim).filter(|s| !s.is_empty()) {
            guard.app_version = ver.to_owned();
        }
    }

    /// Start reconnects on the current listener after desktop SSH assets are configured.
    pub fn start_environment_reconnects(&self) {
        let _rebind = lock_unpoisoned(&self.rebind_lock);
        let guard = lock_unpoisoned(&self.state);
        if let Some(listener) = &guard.active_listener
            && !listener.stop_signal.is_triggered()
        {
            listener.server_state.start_environment_reconnects();
        }
    }

    /// Current bound socket address, if listening.
    pub fn listen_addr(&self) -> Option<SocketAddr> {
        lock_unpoisoned(&self.state)
            .active_listener
            .as_ref()
            .map(|l| l.addr)
    }

    /// Local loopback HTTP URL (`http(s)://127.0.0.1:<port>`) when listening.
    pub fn local_http_base_url(&self) -> Option<String> {
        let guard = lock_unpoisoned(&self.state);
        let listener = guard.active_listener.as_ref()?;
        Some(local_http_url_for(listener.addr, listener.tls))
    }

    /// Stop the active HTTP/WS listener and mDNS advertiser cleanly on shutdown.
    /// Intentionally leaves `tailscale serve` configured across app restarts.
    pub fn shutdown(&self) {
        let _rebind = lock_unpoisoned(&self.rebind_lock);
        self.stop_listener_locked();
    }

    fn stop_listener_locked(&self) {
        let previous = {
            let mut guard = lock_unpoisoned(&self.state);
            guard.active_listener.take()
        };
        if let Some(mut listener) = previous {
            listener.stop();
        }
        lock_unpoisoned(&self.mdns).stop();
    }

    /// Current user-facing pairing snapshot (`disabled` / `starting` / `ready`).
    pub fn pairing_info_json(&self) -> Result<Value, ServiceRpcError> {
        let snapshot = {
            let mut guard = lock_unpoisoned(&self.state);
            if !guard.remote_enabled {
                return Ok(json!({ "status": "disabled" }));
            }
            let Some(listener) = &guard.active_listener else {
                return Ok(json!({ "status": "starting" }));
            };
            let local_http_base_url = local_http_url_for(listener.addr, listener.tls);
            let lan_http_base_url = if !listener.addr.ip().is_loopback() {
                advertised_lan_ip(&listener.bind_host)
                    .map(|ip| origin_url(listener.tls, &ip, listener.addr.port()))
            } else {
                None
            };
            let connected = listener.server_state.connected_session_ids();
            let http_base_url = resolve_primary_http_base_url(
                listener.tls,
                listener.addr.port(),
                guard.tailscale_https_enabled,
                guard.tailscale_serve_url.as_deref(),
                guard.advertised_url.as_deref(),
                lan_http_base_url.as_deref(),
                &local_http_base_url,
            );
            let pairing_app_url =
                resolve_pairing_app_url(guard.channel.as_deref(), guard.dev_server_url.as_deref());
            let tls_fingerprint = listener.tls_fingerprint.clone();
            let existing_pairing = guard.pairing.clone();
            let now = now_ms();
            let (token, expires_at) = match existing_pairing {
                Some((token, expires_at, expires_at_ms)) if now < expires_at_ms => {
                    (token, expires_at)
                }
                _ => {
                    drop(guard);
                    let minted = self.mint_pairing_internal(None)?;
                    guard = lock_unpoisoned(&self.state);
                    guard.pairing = Some(minted.clone());
                    (minted.0, minted.1)
                }
            };
            PairingRenderSnapshot {
                http_base_url,
                local_http_base_url,
                lan_http_base_url,
                tailscale_http_base_url: guard
                    .tailscale_https_enabled
                    .then(|| guard.tailscale_serve_url.clone())
                    .flatten(),
                pairing_app_url,
                tls_fingerprint,
                token,
                expires_at,
                connected,
            }
        };
        Ok(self.build_pairing_json(snapshot))
    }

    /// Mint a fresh pairing credential for Remote Access UI (`operator` or `viewer`).
    pub fn refresh_pairing(&self, preset: Option<&str>) -> Result<Value, ServiceRpcError> {
        let enabled = lock_unpoisoned(&self.state).remote_enabled;
        if !enabled {
            return Ok(json!({ "status": "disabled" }));
        }
        let minted = self.mint_pairing_internal(preset)?;
        let shown = lock_unpoisoned(&self.state).pairing.replace(minted);
        if let Some((credential, ..)) = shown {
            self.deps
                .auth
                .revoke_pairing_credential(&credential)
                .map_err(|e| ServiceRpcError::Failed(e.message))?;
        }
        let info = self.pairing_info_json()?;
        self.publish_pairing_changed(&info);
        Ok(info)
    }

    /// Mint a short-lived single-use loopback credential for the co-located desktop renderer.
    pub fn get_managed_loopback_bootstrap(
        &self,
        browser_extension: bool,
    ) -> Result<Value, ServiceRpcError> {
        let (addr, tls) = {
            let guard = lock_unpoisoned(&self.state);
            let Some(listener) = &guard.active_listener else {
                return Ok(Value::Null);
            };
            (listener.addr, listener.tls)
        };
        let label = if browser_extension {
            "Chrome Extension Sidebar"
        } else {
            "Desktop Loopback"
        };
        let options = crate::auth::PairingOptions {
            scopes: crate::auth::OPERATOR_SCOPES
                .iter()
                .map(|s| (*s).to_owned())
                .collect(),
            label: Some(label.to_owned()),
            ttl_ms: 60_000,
            ephemeral: true,
            session_ttl_ms: None,
        };
        let (pairing_token, _, _) = self
            .deps
            .auth
            .mint_pairing_with_options(options, true)
            .map_err(|e| ServiceRpcError::Failed(e.message))?;
        let base = local_http_url_for(addr, tls);
        let encoded = crate::durable::encode_pairing_token_component(&pairing_token);
        Ok(json!({
            "endpoint": format!("{base}/"),
            "pairingUrl": format!("{base}/#token={encoded}"),
        }))
    }

    /// Enable or disable discoverable Remote Access, persisting to settings and rebinding.
    pub fn set_enabled(&self, enabled: bool) -> Result<Value, ServiceRpcError> {
        let _rebind = lock_unpoisoned(&self.rebind_lock);
        self.persist_setting("remoteAccessEnabled", json!(enabled))?;
        let had_tailscale = {
            let mut guard = lock_unpoisoned(&self.state);
            guard.remote_enabled = enabled;
            if !enabled {
                guard.pairing = None;
            }
            guard.tailscale_serve_url.is_some()
        };
        if !enabled && had_tailscale {
            disable_tailscale_serve();
            let mut guard = lock_unpoisoned(&self.state);
            guard.tailscale_serve_url = None;
            guard.tailscale_last_error = None;
        }
        self.rebind_locked(!enabled)?;
        self.warm_up_for_remote_clients();
        let info = self.pairing_info_json()?;
        self.publish_pairing_changed(&info);
        Ok(info)
    }

    /// Enable or disable LAN (`0.0.0.0`) binding, persisting to settings and rebinding.
    pub fn set_lan_enabled(&self, enabled: bool) -> Result<Value, ServiceRpcError> {
        let _rebind = lock_unpoisoned(&self.rebind_lock);
        self.persist_setting(LAN_ALLOWED_KEY, json!(enabled))?;
        let remote_enabled = {
            let mut guard = lock_unpoisoned(&self.state);
            guard.lan_enabled = enabled;
            guard.remote_enabled
        };
        if remote_enabled {
            self.rebind_locked(false)?;
        }
        let info = self.pairing_info_json()?;
        self.publish_pairing_changed(&info);
        Ok(info)
    }

    /// Enable or disable Tailscale Serve HTTPS proxying, persisting and reconfiguring.
    pub fn set_tailscale_https(&self, enabled: bool) -> Result<Value, ServiceRpcError> {
        let _rebind = lock_unpoisoned(&self.rebind_lock);
        let (remote_enabled, port, had_serve) = {
            let mut guard = lock_unpoisoned(&self.state);
            guard.tailscale_https_enabled = enabled;
            let port = guard.active_listener.as_ref().map(|l| l.addr.port());
            let had_serve = guard.tailscale_serve_url.is_some();
            if !enabled {
                guard.tailscale_serve_url = None;
                guard.tailscale_last_error = None;
            }
            (guard.remote_enabled, port, had_serve)
        };
        self.persist_setting("remoteAccessTailscaleHttps", json!(enabled))?;
        if enabled {
            if remote_enabled && let Some(port) = port {
                self.configure_tailscale_serve(port);
            }
        } else if had_serve {
            disable_tailscale_serve();
        }
        let info = self.pairing_info_json()?;
        self.publish_pairing_changed(&info);
        Ok(info)
    }

    /// Validate and persist a custom origin-only public URL (`""` clears it).
    pub fn set_advertised_url(&self, raw: &str) -> Result<Value, ServiceRpcError> {
        let normalized = normalize_advertised_url_input(raw)?;
        let _rebind = lock_unpoisoned(&self.rebind_lock);
        let stored = normalized.as_deref().unwrap_or("").to_owned();
        {
            let mut guard = lock_unpoisoned(&self.state);
            guard.advertised_url = normalized;
        }
        self.persist_setting("remoteAccessAdvertisedUrl", json!(stored))?;
        self.update_listener_advertised_url();
        let info = self.pairing_info_json()?;
        self.publish_pairing_changed(&info);
        Ok(info)
    }

    /// Probe Tailscale daemon and current `tailscale serve` state as `RemoteAccessTailscaleStatus`.
    pub fn get_tailscale_status(&self) -> Result<Value, ServiceRpcError> {
        let (enabled, remote_enabled, serve_url, last_error) = {
            let guard = lock_unpoisoned(&self.state);
            (
                guard.tailscale_https_enabled,
                guard.remote_enabled,
                guard.tailscale_serve_url.clone(),
                guard.tailscale_last_error.clone(),
            )
        };
        let probe = probe_tailscale_status();
        let serve_active = remote_enabled && enabled && serve_url.is_some();
        let mut out = json!({
            "enabled": enabled,
            "daemon": probe.daemon,
            "serveActive": serve_active,
        });
        if let Some(obj) = out.as_object_mut() {
            if let Some(dns) = probe.dns_name {
                obj.insert("dnsName".to_owned(), json!(dns));
            }
            if let Some(https_available) = probe.https_available {
                obj.insert("httpsAvailable".to_owned(), json!(https_available));
            }
            if serve_active && let Some(url) = serve_url {
                obj.insert("httpsUrl".to_owned(), json!(url));
            }
            if let Some(msg) = probe.message.or(last_error) {
                obj.insert("message".to_owned(), json!(msg));
            }
        }
        Ok(out)
    }

    /// Launch the Tailscale GUI app (`StartTailscaleResult`).
    pub fn start_tailscale(&self) -> Result<Value, ServiceRpcError> {
        if !matches!(std::env::consts::OS, "darwin" | "windows") {
            return Ok(json!({
                "ok": false,
                "message": "Start the Tailscale daemon with: sudo systemctl start tailscaled",
            }));
        }
        let reply =
            crate::managed_supervisor::tailscale::dispatch(&json!({ "action": "launchGui" }))
                .map_err(ServiceRpcError::Failed)?;
        let raw = unwrap_tailscale_reply(reply)?;
        if let Some(err_msg) = tailscale_command_error(&raw) {
            Ok(json!({ "ok": false, "message": err_msg }))
        } else {
            Ok(json!({ "ok": true }))
        }
    }

    /// Revoke a paired session, close its live WebSockets, and broadcast pairing change.
    pub fn revoke_session(&self, session_id: &str) -> Result<Value, ServiceRpcError> {
        let revoked = self
            .deps
            .auth
            .revoke_session(session_id)
            .map_err(|e| ServiceRpcError::Failed(e.message))?;
        if revoked {
            self.deps.events.publish(json!({
                "type": "auth-session-revoked",
                "kind": "auth-session-revoked",
                "sessionId": session_id,
            }));
            if let Ok(info) = self.pairing_info_json() {
                self.publish_pairing_changed(&info);
            }
        }
        Ok(json!({ "revoked": revoked }))
    }

    fn persist_setting(&self, key: &str, value: Value) -> Result<(), ServiceRpcError> {
        let mut patch = serde_json::Map::new();
        patch.insert(key.to_owned(), value);
        let committed = self
            .deps
            .settings
            .patch(patch, None, SettingsWriteOptions::user_ui())
            .map_err(|err| ServiceRpcError::Failed(err.to_string()))?;
        committed.publish_to(&self.deps.events);
        Ok(())
    }

    /// Replace the displayed code as soon as a device has used it.
    pub fn watch_pairing(self: &Arc<Self>) {
        let controller = Arc::downgrade(self);
        self.deps.auth.on_pairing_consumed(move |credential| {
            if let Some(controller) = controller.upgrade() {
                controller.replace_consumed_pairing(credential);
            }
        });
    }

    fn replace_consumed_pairing(&self, credential: &str) {
        {
            let mut guard = lock_unpoisoned(&self.state);
            // Managed and extension grants leave the displayed code alone.
            if guard
                .pairing
                .as_ref()
                .is_none_or(|(shown, ..)| shown != credential)
            {
                return;
            }
            guard.pairing = None;
        }
        if let Ok(info) = self.pairing_info_json() {
            self.publish_pairing_changed(&info);
        }
    }

    fn publish_pairing_changed(&self, info: &Value) {
        self.deps.events.publish(json!({
            "type": "remote-access-pairing-changed",
            "info": info,
        }));
    }

    fn mint_pairing_internal(
        &self,
        preset: Option<&str>,
    ) -> Result<(String, String, u64), ServiceRpcError> {
        let scopes = if preset == Some("viewer") {
            crate::auth::VIEWER_SCOPES.map(str::to_owned).to_vec()
        } else {
            crate::auth::OPERATOR_SCOPES
                .iter()
                .map(|s| (*s).to_owned())
                .collect()
        };
        let expires_at_ms = now_ms().saturating_add(crate::auth::PAIRING_TTL_MS);
        let (token, expires_at, _) = self
            .deps
            .auth
            .mint_pairing_with_options(
                crate::auth::PairingOptions {
                    scopes,
                    label: Some("Remote Access".to_owned()),
                    ttl_ms: crate::auth::PAIRING_TTL_MS,
                    ephemeral: false,
                    session_ttl_ms: None,
                },
                false,
            )
            .map_err(|e| ServiceRpcError::Failed(e.message))?;
        Ok((token, expires_at, expires_at_ms))
    }

    fn build_pairing_json(&self, snapshot: PairingRenderSnapshot) -> Value {
        let encoded = crate::durable::encode_pairing_token_component(&snapshot.token);
        let pairing_url = build_pairing_url(
            &snapshot.http_base_url,
            &encoded,
            snapshot.pairing_app_url.as_deref(),
            snapshot.tls_fingerprint.as_deref(),
        );
        let ws_base_url = to_ws_url(&snapshot.http_base_url);
        let sessions = self
            .deps
            .auth
            .list_sessions(|id| snapshot.connected.contains(id));
        let mut out = json!({
            "status": "ready",
            "httpBaseUrl": snapshot.http_base_url,
            "localHttpBaseUrl": snapshot.local_http_base_url,
            "loopbackHttpBaseUrl": snapshot.local_http_base_url,
            "wsBaseUrl": ws_base_url,
            "pairingUrl": pairing_url,
            "pairingExpiresAt": snapshot.expires_at,
            "sessions": sessions,
        });
        if let Some(obj) = out.as_object_mut() {
            if let Some(lan) = snapshot.lan_http_base_url {
                obj.insert("lanHttpBaseUrl".to_owned(), json!(lan));
            }
            if let Some(ts) = snapshot.tailscale_http_base_url {
                obj.insert("tailscaleHttpBaseUrl".to_owned(), json!(ts));
            }
        }
        out
    }

    fn update_listener_advertised_url(&self) {
        let guard = lock_unpoisoned(&self.state);
        if let Some(listener) = &guard.active_listener {
            let local_http = local_http_url_for(listener.addr, listener.tls);
            let lan_http = if !listener.addr.ip().is_loopback() {
                advertised_lan_ip(&listener.bind_host)
                    .map(|ip| origin_url(listener.tls, &ip, listener.addr.port()))
            } else {
                None
            };
            let primary = resolve_primary_http_base_url(
                listener.tls,
                listener.addr.port(),
                guard.tailscale_https_enabled,
                guard.tailscale_serve_url.as_deref(),
                guard.advertised_url.as_deref(),
                lan_http.as_deref(),
                &local_http,
            );
            self.deps
                .durable
                .set_pairing_endpoints(primary.clone(), local_http);
            let published = [
                Some(primary.clone()),
                guard.tailscale_serve_url.clone(),
                guard.advertised_url.clone(),
            ];
            listener.server_state.update_trust(|trust| {
                trust.set_published(published.into_iter().flatten().collect())
            });
            listener
                .server_state
                .set_advertised_http_base_url(Some(primary));
        }
    }

    fn configure_tailscale_serve(&self, port: u16) {
        if env_trimmed("PORACODE_REMOTE_ACCESS_ADVERTISED_HOST").is_some() {
            return;
        }
        let probe = probe_tailscale_status();
        if probe.daemon != "running" {
            let mut guard = lock_unpoisoned(&self.state);
            guard.tailscale_serve_url = None;
            guard.tailscale_last_error = if probe.daemon == "error" {
                probe.message
            } else {
                None
            };
            return;
        }
        let Some(dns_name) = probe.dns_name.filter(|s| !s.is_empty()) else {
            let mut guard = lock_unpoisoned(&self.state);
            guard.tailscale_serve_url = None;
            guard.tailscale_last_error = Some("Tailscale MagicDNS name is unavailable.".to_owned());
            return;
        };
        let serve_res = crate::managed_supervisor::tailscale::dispatch(&json!({
            "action": "serveEnable",
            "port": port,
        }));
        let err_msg = match serve_res {
            Ok(reply) => match unwrap_tailscale_reply(reply) {
                Ok(raw) => tailscale_command_error(&raw),
                Err(err) => Some(err.to_string()),
            },
            Err(err) => Some(err),
        };
        let mut guard = lock_unpoisoned(&self.state);
        if let Some(msg) = err_msg {
            guard.tailscale_serve_url = None;
            guard.tailscale_last_error = Some(msg);
        } else {
            guard.tailscale_serve_url = Some(format!("https://{dns_name}"));
            guard.tailscale_last_error = None;
        }
        drop(guard);
        self.update_listener_advertised_url();
    }

    fn rebind_locked(&self, loopback_only_override: bool) -> Result<SocketAddr, ServiceRpcError> {
        let (remote_enabled, lan_enabled, tailscale_https, advertised_url, app_version) = {
            let guard = lock_unpoisoned(&self.state);
            (
                guard.remote_enabled && !loopback_only_override,
                guard.lan_enabled,
                guard.tailscale_https_enabled,
                guard.advertised_url.clone(),
                guard.app_version.clone(),
            )
        };

        // Load optional TLS material before tearing down the existing listener so
        // an invalid TLS configuration fails cleanly without dropping service.
        let tls_loaded = load_env_tls(&self.deps.base_dir).map_err(|err| {
            // A removed certificate must never leave a revoked LAN listener alive.
            if !remote_enabled || !lan_enabled {
                self.stop_listener_locked();
            }
            ServiceRpcError::Failed(err)
        })?;
        let (tls_config, tls_fingerprint) = match tls_loaded {
            Some((cfg, fp)) => (Some(cfg), Some(fp)),
            None => (None, None),
        };

        self.stop_listener_locked();

        let (bind_host, server) = if !remote_enabled {
            let state = self.build_server_state(tls_config.is_some(), None, &app_version);
            let server = HttpServer::bind_with_tls("127.0.0.1", 0, state, tls_config)
                .map_err(|e| ServiceRpcError::Failed(format!("desktop http bind failed: {e}")))?;
            ("127.0.0.1".to_owned(), server)
        } else {
            let bind_host = if lan_enabled {
                enabled_desktop_host()
            } else {
                "127.0.0.1".to_owned()
            };
            let explicit_port = env_trimmed("PORACODE_REMOTE_ACCESS_PORT")
                .and_then(|raw| raw.parse::<u16>().ok())
                .filter(|p| *p > 0);
            let server = Self::bind_remote_access_port(
                &self.deps.base_dir,
                &bind_host,
                explicit_port,
                |port| remote_profile::port_held_elsewhere(&bind_host, port),
                |port| {
                    let state = self.build_server_state(tls_config.is_some(), None, &app_version);
                    HttpServer::bind_desktop_remote_access(
                        &bind_host,
                        port,
                        state,
                        tls_config.clone(),
                    )
                },
            )?;
            (bind_host, server)
        };

        let addr = server
            .local_addr()
            .map_err(|e| ServiceRpcError::Failed(format!("desktop http addr failed: {e}")))?;
        let tls_enabled = tls_fingerprint.is_some();
        let server_state = Arc::clone(server.state());
        let stop_signal = Arc::new(ShutdownSignal::new());
        let thread_signal = Arc::clone(&stop_signal);
        let server_arc = Arc::new(server);
        let join = thread::Builder::new()
            .name("hostd-desktop-http".to_owned())
            .spawn(move || {
                server_arc.serve_with_signal(thread_signal.flag(), &thread_signal);
            })
            .map_err(|e| ServiceRpcError::Failed(format!("desktop http thread failed: {e}")))?;

        let local_http = local_http_url_for(addr, tls_enabled);
        self.deps
            .durable
            .set_pairing_endpoints(local_http.clone(), local_http.clone());
        {
            let mut guard = lock_unpoisoned(&self.state);
            guard.active_listener = Some(ActiveDesktopListener {
                addr,
                bind_host: bind_host.clone(),
                tls: tls_enabled,
                tls_fingerprint: tls_fingerprint.clone(),
                stop_signal,
                join: Some(join),
                server_state: Arc::clone(&server_state),
            });
            if !remote_enabled {
                guard.tailscale_serve_url = None;
                guard.tailscale_last_error = None;
            }
        }

        if remote_enabled {
            let _ = remote_profile::remember_port(&self.deps.base_dir, &bind_host, addr.port());
            if tailscale_https {
                server_state.update_trust(|trust| trust.set_endpoint_pending(true));
                self.configure_tailscale_serve(addr.port());
                server_state.update_trust(|trust| trust.set_endpoint_pending(false));
            } else {
                let mut guard = lock_unpoisoned(&self.state);
                guard.tailscale_serve_url = None;
                guard.tailscale_last_error = None;
                drop(guard);
            }
            self.update_listener_advertised_url();
            if let Some(fingerprint) = tls_fingerprint {
                let (desktop_id, label) = desktop_identity(&self.deps.base_dir);
                lock_unpoisoned(&self.mdns).advertise(
                    (&desktop_id, &label),
                    advertised_lan_ip(&bind_host),
                    addr,
                    &fingerprint,
                );
            }
        } else if let Some(url) = advertised_url {
            self.deps
                .durable
                .set_pairing_endpoints(url.clone(), local_http);
            server_state.set_advertised_http_base_url(Some(url));
        }

        {
            let guard = lock_unpoisoned(&self.state);
            let origins = desktop_app_origins(
                guard.channel.as_deref(),
                guard.dev_server_url.as_deref(),
                advertised_lan_ip(&bind_host).as_deref(),
            );
            server_state.update_trust(|trust| trust.set_app_origins(origins));
        }

        // With Remote Access off the listener answers loopback names only.
        if !remote_enabled {
            server_state.update_trust(|trust| trust.restrict_to_loopback());
        }

        // Desktop owners intentionally keep host-control's attach endpoint as `null`
        // so standalone attach/CLI control refuses desktop takeover (`unavailable`).
        self.deps.durable.set_control_ready(None);
        Ok(addr)
    }

    fn bind_remote_access_port<T>(
        base_dir: &Path,
        bind_host: &str,
        explicit_port: Option<u16>,
        held_elsewhere: impl Fn(u16) -> bool,
        mut bind: impl FnMut(u16) -> io::Result<T>,
    ) -> Result<T, ServiceRpcError> {
        if let Some(port) = explicit_port {
            return bind(port).map_err(|err| {
                ServiceRpcError::Failed(format!("listen {err} {bind_host}:{port}"))
            });
        }
        let preferred = remote_profile::preferred_port(base_dir, bind_host)
            .unwrap_or(DEFAULT_REMOTE_ACCESS_PORT);
        let failed = |err| ServiceRpcError::Failed(format!("desktop http bind failed: {err}"));
        for attempt in 0..PREFERRED_PORT_RETRY_ATTEMPTS {
            // A port another process answers on is as taken as one the bind
            // refuses: clients on that address would reach that process.
            let bound = if held_elsewhere(preferred) {
                Err(io::ErrorKind::AddrInUse.into())
            } else {
                bind(preferred)
            };
            match bound {
                Ok(server) => return Ok(server),
                Err(err) if err.kind() == io::ErrorKind::AddrInUse => {
                    if attempt + 1 < PREFERRED_PORT_RETRY_ATTEMPTS {
                        thread::sleep(PREFERRED_PORT_RETRY_DELAY);
                    }
                }
                Err(err) if is_reserved_port(&err) => break,
                Err(err) => return Err(failed(err)),
            }
        }
        for port in DEFAULT_REMOTE_ACCESS_PORT..=REMOTE_ACCESS_PORT_RANGE_END {
            if port == preferred || held_elsewhere(port) {
                continue;
            }
            match bind(port) {
                Ok(server) => return Ok(server),
                Err(err) if err.kind() == io::ErrorKind::AddrInUse || is_reserved_port(&err) => {
                    continue;
                }
                Err(err) => return Err(failed(err)),
            }
        }
        // Windows can exclude the entire scan range. Let the OS choose as in standalone mode.
        bind(0).map_err(failed)
    }

    fn build_server_state(
        &self,
        tls_enabled: bool,
        advertised_http_base_url: Option<String>,
        app_version: &str,
    ) -> ServerState {
        let mut state = ServerState::new(self.deps.owner_generation.clone(), json!([]))
            .with_host_mode("desktop")
            .with_app_version(app_version)
            .with_tls_enabled(tls_enabled)
            .with_advertised_http_base_url(advertised_http_base_url)
            .with_db(Arc::clone(&self.deps.db))
            .with_auth(Arc::clone(&self.deps.auth))
            .with_base_dir(self.deps.base_dir.clone())
            .with_environment_reconnect_suppression(self.environment_suppression.clone())
            .with_events(Arc::clone(&self.deps.events))
            .with_settings(Arc::clone(&self.deps.settings))
            .with_media_stores(
                Arc::clone(&self.deps.uploads),
                Arc::clone(&self.deps.local_images),
                Arc::clone(&self.deps.image_store),
            )
            .with_durable(Arc::clone(&self.deps.durable))
            .with_native_supervisor(Arc::clone(&self.deps.native_supervisor))
            .with_supervisor_sessions(Arc::clone(&self.deps.supervisor_sessions))
            .with_provider_dispatcher(Arc::clone(&self.deps.provider_dispatcher))
            .with_host_capabilities(Arc::clone(&self.deps.host_capabilities));
        if let Some(ssh) = &self.deps.managed_ssh {
            state = state.with_managed_ssh(Arc::clone(ssh));
        }
        if let Some(permit) = &self.deps.environment_write_permit {
            state = state.with_environment_write_permit(permit.clone());
        }
        if let Some(web) = &self.deps.web {
            state = state.with_web(Arc::clone(web));
        }
        if let Some(app_controls) = &self.deps.app_controls {
            state = state.with_app_controls(Arc::clone(app_controls));
        }
        if let Some(computer_use) = &self.deps.computer_use {
            state = state.with_computer_use(Arc::clone(computer_use));
        }
        if let Some(hook_secret) = &self.deps.hook_secret {
            state = state.with_hook_secret(hook_secret.clone());
        }
        if let Some(support) = &self.deps.service_support {
            state = state.with_service_support(Arc::clone(support));
        }
        if let Some(native_requests) = &self.deps.native_requests {
            state = state.with_native_requests(Arc::clone(native_requests));
        }
        state
    }
}

// A reserved TCP port returns WSAEACCES on Windows. Keep application-level
// PermissionDenied errors (for example, missing desktop auth) fatal.
fn is_reserved_port(err: &io::Error) -> bool {
    err.kind() == io::ErrorKind::PermissionDenied && err.raw_os_error().is_some()
}

struct HydratedRemoteSettings {
    remote_enabled: bool,
    lan_enabled: bool,
    tailscale_https_enabled: bool,
    advertised_url: Option<String>,
}

fn read_hydrated_remote_settings(
    settings: &SettingsAuthority,
    db: &EmbeddedDb,
) -> HydratedRemoteSettings {
    let keys = [
        crate::db::SETTINGS_KEY,
        "remoteAccessEnabled",
        LAN_ALLOWED_KEY,
        "remoteAccessTailscaleHttps",
        "remoteAccessAdvertisedUrl",
    ];
    let map = settings
        .persisted_settings_for_keys(&keys[1..])
        .unwrap_or_else(|| {
            let raw = db
                .execute_op("read_state_keys", &json!({ "keys": keys }))
                .unwrap_or(Value::Null);
            let decode = |value: &Value| {
                value.as_str().map(|text| {
                    serde_json::from_str::<Value>(text)
                        .unwrap_or_else(|_| Value::String(text.to_owned()))
                })
            };
            if let Some(legacy) = decode(&raw[crate::db::SETTINGS_KEY]) {
                return legacy;
            }
            let mut map = serde_json::Map::new();
            for key in &keys[1..] {
                if let Some(value) = decode(&raw[*key]) {
                    map.insert((*key).to_owned(), value);
                }
            }
            Value::Object(map)
        });
    let remote_enabled = map
        .get("remoteAccessEnabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    // Node ignored the retired remoteAccessLanEnabled field, including false.
    // A missing preference inherits its LAN behavior. Invalid input fails closed.
    let lan_enabled = map.get(LAN_ALLOWED_KEY).is_none_or(|v| v == true);
    let tailscale_https_enabled = map
        .get("remoteAccessTailscaleHttps")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let advertised_url = map
        .get("remoteAccessAdvertisedUrl")
        .and_then(Value::as_str)
        .and_then(|raw| normalize_advertised_url_input(raw).ok().flatten());
    HydratedRemoteSettings {
        remote_enabled,
        lan_enabled,
        tailscale_https_enabled,
        advertised_url,
    }
}

struct PairingRenderSnapshot {
    http_base_url: String,
    local_http_base_url: String,
    lan_http_base_url: Option<String>,
    tailscale_http_base_url: Option<String>,
    pairing_app_url: Option<String>,
    tls_fingerprint: Option<String>,
    token: String,
    expires_at: String,
    connected: std::collections::HashSet<String>,
}

struct TailscaleProbe {
    daemon: &'static str,
    dns_name: Option<String>,
    https_available: Option<bool>,
    message: Option<String>,
}

fn unwrap_tailscale_reply(reply: HostReply) -> Result<Value, ServiceRpcError> {
    match reply {
        HostReply::Ready(val) => Ok(val),
        HostReply::Read(work) | HostReply::Join(work) => work().map_err(ServiceRpcError::Failed),
    }
}

fn tailscale_command_error(raw: &Value) -> Option<String> {
    if raw.get("notFound").and_then(Value::as_bool) == Some(true) {
        return Some(
            raw.get("spawnError")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("Tailscale is not installed.")
                .to_owned(),
        );
    }
    if let Some(err) = raw
        .get("spawnError")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        return Some(err.to_owned());
    }
    if raw.get("outputExceeded").and_then(Value::as_bool) == Some(true) {
        return Some("Tailscale output exceeded its 1 MiB limit.".to_owned());
    }
    if raw.get("timedOut").and_then(Value::as_bool) == Some(true) {
        return Some("Tailscale command timed out.".to_owned());
    }
    let code = raw.get("code").and_then(Value::as_i64);
    if code != Some(0) {
        let stderr = raw
            .get("stderr")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        return Some(match stderr {
            Some(s) => s.to_owned(),
            None => format!(
                "Tailscale command exited with {}.",
                code.map_or_else(|| "unknown".to_owned(), |c| c.to_string())
            ),
        });
    }
    None
}

fn parse_tailscale_status_json(raw: &str) -> TailscaleProbe {
    let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
        return TailscaleProbe {
            daemon: "error",
            dns_name: None,
            https_available: None,
            message: Some("Unable to parse tailscale status output.".to_owned()),
        };
    };
    let Some(obj) = parsed.as_object() else {
        return TailscaleProbe {
            daemon: "error",
            dns_name: None,
            https_available: None,
            message: Some("Unexpected tailscale status output.".to_owned()),
        };
    };
    let backend_state = obj.get("BackendState").and_then(Value::as_str);
    if matches!(backend_state, Some("NeedsLogin" | "NeedsMachineAuth")) {
        return TailscaleProbe {
            daemon: "needs-login",
            dns_name: None,
            https_available: None,
            message: None,
        };
    }
    if let Some(state) = backend_state
        && state != "Running"
    {
        return TailscaleProbe {
            daemon: "not-running",
            dns_name: None,
            https_available: None,
            message: None,
        };
    }
    let dns_name = obj
        .get("Self")
        .and_then(|s| s.get("DNSName"))
        .and_then(Value::as_str)
        .map(|s| s.trim().trim_end_matches('.').to_owned())
        .filter(|s| !s.is_empty());
    let https_available = match obj.get("CertDomains") {
        None | Some(Value::Null) => true,
        Some(Value::Array(arr)) => !arr.is_empty(),
        Some(_) => false,
    };
    TailscaleProbe {
        daemon: "running",
        dns_name,
        https_available: Some(https_available),
        message: None,
    }
}

fn probe_tailscale_status() -> TailscaleProbe {
    let reply = match crate::managed_supervisor::tailscale::dispatch(&json!({ "action": "status" }))
    {
        Ok(r) => r,
        Err(err) => {
            return TailscaleProbe {
                daemon: "error",
                dns_name: None,
                https_available: None,
                message: Some(err),
            };
        }
    };
    let raw = match unwrap_tailscale_reply(reply) {
        Ok(v) => v,
        Err(err) => {
            return TailscaleProbe {
                daemon: "error",
                dns_name: None,
                https_available: None,
                message: Some(err.to_string()),
            };
        }
    };
    if raw.get("notFound").and_then(Value::as_bool) == Some(true) {
        return TailscaleProbe {
            daemon: "not-installed",
            dns_name: None,
            https_available: None,
            message: None,
        };
    }
    let stdout = raw
        .get("stdout")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if let Some(err_msg) = tailscale_command_error(&raw) {
        if !stdout.is_empty() {
            return parse_tailscale_status_json(stdout);
        }
        let lower = err_msg.to_ascii_lowercase();
        if lower.contains("not running")
            || lower.contains("is stopped")
            || lower.contains("failed to connect")
        {
            return TailscaleProbe {
                daemon: "not-running",
                dns_name: None,
                https_available: None,
                message: None,
            };
        }
        return TailscaleProbe {
            daemon: "error",
            dns_name: None,
            https_available: None,
            message: Some(err_msg),
        };
    }
    parse_tailscale_status_json(stdout)
}

fn disable_tailscale_serve() {
    if let Ok(reply) =
        crate::managed_supervisor::tailscale::dispatch(&json!({ "action": "serveDisable" }))
    {
        let _ = unwrap_tailscale_reply(reply);
    }
}

fn load_env_tls(base_dir: &Path) -> Result<Option<(Arc<rustls::ServerConfig>, String)>, String> {
    let cert_path = env_trimmed("PORACODE_REMOTE_TLS_CERT").unwrap_or_default();
    let key_path = env_trimmed("PORACODE_REMOTE_TLS_KEY").unwrap_or_default();
    if cert_path.is_empty() && key_path.is_empty() {
        return Ok(None);
    }
    let loaded = crate::managed_tls::dispatch(
        base_dir,
        "host.tls.load",
        &json!({ "certPath": cert_path, "keyPath": key_path }),
    )?;
    if loaded.is_null() {
        return Ok(None);
    }
    let fingerprint = loaded
        .get("fingerprint")
        .and_then(Value::as_str)
        .ok_or_else(|| "Missing TLS certificate fingerprint.".to_owned())?
        .to_owned();
    let config = crate::managed_tls::server_config(&loaded)?;
    Ok(Some((config, fingerprint)))
}

fn normalize_advertised_url_input(raw: &str) -> Result<Option<String>, ServiceRpcError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let url = Url::parse(trimmed)
        .map_err(|_| ServiceRpcError::InvalidPayload("Public URL must be a valid URL.".into()))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(ServiceRpcError::InvalidPayload(
            "Public URL must use http or https.".into(),
        ));
    }
    if url.host_str().is_none() {
        return Err(ServiceRpcError::InvalidPayload(
            "Public URL must include a host.".into(),
        ));
    }
    if (url.path() != "/" && !url.path().is_empty())
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(ServiceRpcError::InvalidPayload(
            "Public URL must be an origin without a path, query, or fragment.".into(),
        ));
    }
    let origin = url.origin().ascii_serialization();
    Ok(Some(origin))
}

fn resolve_primary_http_base_url(
    tls: bool,
    port: u16,
    tailscale_https_enabled: bool,
    tailscale_serve_url: Option<&str>,
    advertised_url: Option<&str>,
    lan_http_base_url: Option<&str>,
    local_http_base_url: &str,
) -> String {
    if let Some(env_host) = env_trimmed("PORACODE_REMOTE_ACCESS_ADVERTISED_HOST") {
        return origin_url(tls, &env_host, port);
    }
    if tailscale_https_enabled && let Some(ts_url) = tailscale_serve_url {
        return ts_url.trim_end_matches('/').to_owned();
    }
    if let Some(custom) = advertised_url {
        return custom.trim_end_matches('/').to_owned();
    }
    if let Some(lan) = lan_http_base_url {
        return lan.trim_end_matches('/').to_owned();
    }
    local_http_base_url.trim_end_matches('/').to_owned()
}

fn resolve_pairing_app_url(channel: Option<&str>, dev_server_url: Option<&str>) -> Option<String> {
    if let Some(explicit) = env_trimmed("PORACODE_REMOTE_ACCESS_PAIRING_APP_URL") {
        return Some(explicit);
    }
    if dev_server_url.is_some() {
        return None;
    }
    match channel {
        Some("nightly") => Some("https://app-nightly.poracode.com".to_owned()),
        Some("stable") => Some("https://poracode.com".to_owned()),
        _ => None,
    }
}

/// Web apps the desktop's own pairing links open, which then call this host.
fn desktop_app_origins(
    channel: Option<&str>,
    dev_server_url: Option<&str>,
    advertised_host: Option<&str>,
) -> Vec<String> {
    let mut origins: Vec<String> = resolve_pairing_app_url(channel, dev_server_url)
        .into_iter()
        .collect();
    if env_trimmed("PORACODE_REMOTE_ACCESS_PAIRING_APP_URL").is_none() && dev_server_url.is_none() {
        origins.extend(HOSTED_APP_URLS.map(str::to_owned));
    }
    // In dev, other devices load the web client from the Vite server.
    if let Some(mut url) = dev_server_url.and_then(|raw| Url::parse(raw).ok())
        && url
            .set_host(Some(advertised_host.unwrap_or("127.0.0.1")))
            .is_ok()
    {
        origins.push(url.origin().ascii_serialization());
    }
    origins
}

fn build_pairing_url(
    http_base_url: &str,
    encoded_token: &str,
    pairing_app_url: Option<&str>,
    tls_fingerprint: Option<&str>,
) -> String {
    let mut fragment = format!("token={encoded_token}");
    if let Some(fp) = tls_fingerprint {
        fragment.push_str(&format!("&fp=sha256:{fp}"));
    }
    if let Some(app_url) = pairing_app_url {
        let base = app_url.trim_end_matches('/');
        let host_encoded = crate::durable::encode_pairing_token_component(http_base_url);
        format!("{base}/?host={host_encoded}#{fragment}")
    } else {
        let base = http_base_url.trim_end_matches('/');
        format!("{base}/#{fragment}")
    }
}

/// How a standalone listener words the pairing links it hands out.
#[derive(Clone, Debug)]
pub struct PairingLinks {
    advertised: String,
    local: String,
    app_url: Option<String>,
    tls_fingerprint: Option<String>,
}

impl PairingLinks {
    /// Other devices get the advertised host, or the LAN address of a wildcard
    /// bind, through the configured pairing app and with the certificate pin.
    pub fn for_listener(
        bind_host: &str,
        address: SocketAddr,
        tls_fingerprint: Option<&str>,
    ) -> Self {
        let tls = tls_fingerprint.is_some();
        let local = local_http_url_for(address, tls);
        let advertised = advertised_lan_ip(bind_host).map_or_else(
            || local.clone(),
            |host| origin_url(tls, &host, address.port()),
        );
        PairingLinks {
            advertised,
            local,
            app_url: env_trimmed("PORACODE_REMOTE_ACCESS_PAIRING_APP_URL"),
            tls_fingerprint: tls_fingerprint.map(str::to_owned),
        }
    }

    pub(crate) fn pairing_url(&self, encoded_token: &str) -> String {
        build_pairing_url(
            &self.advertised,
            encoded_token,
            self.app_url.as_deref(),
            self.tls_fingerprint.as_deref(),
        )
    }

    /// The same credential on this machine, for a client that runs on it.
    pub(crate) fn local_pairing_url(&self, encoded_token: &str) -> String {
        build_pairing_url(
            &self.local,
            encoded_token,
            None,
            self.tls_fingerprint.as_deref(),
        )
    }
}

fn to_ws_url(http_url: &str) -> String {
    let trimmed = http_url.trim_end_matches('/');
    if let Some(rest) = trimmed.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        trimmed.to_owned()
    }
}

fn local_http_url_for(addr: SocketAddr, tls: bool) -> String {
    let host = if addr.ip().is_unspecified() {
        if addr.is_ipv6() { "::1" } else { "127.0.0.1" }.to_owned()
    } else {
        addr.ip().to_string()
    };
    origin_url(tls, &host, addr.port())
}

fn origin_url(tls: bool, host: &str, port: u16) -> String {
    let scheme = if tls { "https" } else { "http" };
    let host_hdr = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_owned()
    };
    format!("{scheme}://{host_hdr}:{port}")
}

fn enabled_desktop_host() -> String {
    if let Some(host) = env_trimmed("PORACODE_REMOTE_ACCESS_HOST") {
        return host;
    }
    match env_trimmed("PORACODE_REMOTE_BIND_MODE").as_deref() {
        None | Some("lan") => "0.0.0.0".to_owned(),
        Some("tailnet") => tailnet_ipv4().unwrap_or_else(|| "127.0.0.1".to_owned()),
        _ => "127.0.0.1".to_owned(),
    }
}

fn tailnet_ipv4() -> Option<String> {
    let reply =
        crate::managed_supervisor::tailscale::dispatch(&json!({ "action": "status" })).ok()?;
    let raw = unwrap_tailscale_reply(reply).ok()?;
    let status: Value = serde_json::from_str(raw.get("stdout")?.as_str()?).ok()?;
    status
        .get("TailscaleIPs")?
        .as_array()?
        .iter()
        .find_map(|value| {
            let ip = value.as_str()?.parse::<std::net::Ipv4Addr>().ok()?;
            matches!(ip.octets(), [100, 64..=127, _, _]).then(|| ip.to_string())
        })
}

fn is_wildcard_host(host: &str) -> bool {
    matches!(host.trim(), "0.0.0.0" | "::" | "[::]")
}

/// The address other devices reach a listener bound to `bind_host` at.
pub fn advertised_lan_ip(bind_host: &str) -> Option<String> {
    if let Some(explicit) = env_trimmed("PORACODE_REMOTE_ACCESS_ADVERTISED_HOST") {
        return Some(explicit);
    }
    if !is_wildcard_host(bind_host) {
        if bind_host == "127.0.0.1" || bind_host == "::1" || bind_host == "localhost" {
            return None;
        }
        return Some(bind_host.to_owned());
    }
    detect_primary_lan_ipv4()
}

fn detect_primary_lan_ipv4() -> Option<String> {
    for target in ["192.0.2.1:80", "10.255.255.254:1"] {
        let Ok(sock) = UdpSocket::bind("0.0.0.0:0") else {
            continue;
        };
        if sock.connect(target).is_ok()
            && let Ok(local) = sock.local_addr()
            && let IpAddr::V4(v4) = local.ip()
            && !v4.is_loopback()
            && !v4.is_unspecified()
            && !v4.is_link_local()
        {
            return Some(v4.to_string());
        }
    }
    None
}

fn desktop_identity(base_dir: &Path) -> (String, String) {
    match remote_profile::identity(base_dir, "Poracode Desktop") {
        Ok(v) => (
            v["desktopId"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            v["label"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or("Poracode Desktop")
                .to_owned(),
        ),
        Err(_) => (
            uuid::Uuid::new_v4().to_string(),
            "Poracode Desktop".to_owned(),
        ),
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

fn env_trimmed(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn standalone_links_pin_the_certificate_and_never_name_a_wildcard() {
        let address = SocketAddr::from(([0, 0, 0, 0], 49200));
        let links = PairingLinks::for_listener("0.0.0.0", address, Some("ab12"));
        let remote = links.pairing_url("t");
        assert!(remote.starts_with("https://"), "scheme");
        assert!(!remote.contains("0.0.0.0"), "wildcard");
        assert!(remote.ends_with("/#token=t&fp=sha256:ab12"), "fragment");
        assert_eq!(
            links.local_pairing_url("t"),
            "https://127.0.0.1:49200/#token=t&fp=sha256:ab12"
        );
    }

    #[cfg(windows)]
    const ACCESS_DENIED: i32 = windows_sys::Win32::Networking::WinSock::WSAEACCES;
    #[cfg(unix)]
    const ACCESS_DENIED: i32 = libc::EACCES;

    #[test]
    fn desktop_skips_reserved_remembered_and_scanned_ports()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        std::fs::write(
            dir.path().join("remote-access-port.json"),
            r#"{"version":1,"ports":{"0.0.0.0":49252}}"#,
        )?;
        let mut attempts = Vec::new();
        let port = DesktopRemoteAccessController::bind_remote_access_port(
            dir.path(),
            "0.0.0.0",
            None,
            |_| false,
            |port| {
                attempts.push(port);
                match port {
                    49252 | 49152 => Err(io::Error::from_raw_os_error(ACCESS_DENIED)),
                    49153 => Err(io::ErrorKind::AddrInUse.into()),
                    _ => Ok(port),
                }
            },
        )?;
        assert_eq!(port, 49154);
        assert_eq!(attempts, [49252, 49152, 49153, 49154]);
        Ok(())
    }

    #[test]
    fn desktop_asks_os_for_a_port_when_the_range_is_reserved()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let port = DesktopRemoteAccessController::bind_remote_access_port(
            dir.path(),
            "127.0.0.1",
            None,
            |_| false,
            |port| match port {
                0 => Ok(53000),
                _ => Err(io::Error::from_raw_os_error(ACCESS_DENIED)),
            },
        )?;
        assert_eq!(port, 53000);
        Ok(())
    }

    #[test]
    fn desktop_keeps_explicit_ports_and_auth_failures_strict() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        for explicit in [Some(49252), None] {
            let mut attempts = Vec::new();
            let result = DesktopRemoteAccessController::bind_remote_access_port(
                dir.path(),
                "0.0.0.0",
                explicit,
                |_| false,
                |port| {
                    attempts.push(port);
                    Err::<(), _>(if explicit.is_some() {
                        io::Error::from_raw_os_error(ACCESS_DENIED)
                    } else {
                        io::Error::new(io::ErrorKind::PermissionDenied, "desktop auth required")
                    })
                },
            );
            assert!(result.is_err());
            assert_eq!(attempts, [explicit.unwrap_or(DEFAULT_REMOTE_ACCESS_PORT)]);
        }
        Ok(())
    }

    #[test]
    fn desktop_leaves_ports_another_process_answers_on() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let mut attempts = Vec::new();
        let port = DesktopRemoteAccessController::bind_remote_access_port(
            dir.path(),
            "0.0.0.0",
            None,
            |port| port == 49152 || port == 49153,
            |port| {
                attempts.push(port);
                Ok::<_, io::Error>(port)
            },
        )?;
        assert_eq!(port, 49154);
        assert_eq!(attempts, [49154]);
        // An explicit port is the user's choice and is bound as asked.
        let port = DesktopRemoteAccessController::bind_remote_access_port(
            dir.path(),
            "0.0.0.0",
            Some(49152),
            |_| true,
            Ok::<_, io::Error>,
        )?;
        assert_eq!(port, 49152);
        Ok(())
    }

    #[test]
    fn remote_settings_hydration_preserves_compatibility() -> Result<(), String> {
        for (legacy, flat, persisted, expected) in [
            (None, false, false, false),
            (None, true, false, true),
            (Some(r#"{"remoteAccessEnabled":false}"#), true, false, false),
            (None, false, true, true),
            (Some(r#"{"remoteAccessEnabled":false}"#), true, true, true),
        ] {
            let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
            let path = dir.path().join("state.sqlite");
            let db = EmbeddedDb::open(&path)?;
            let conn = rusqlite::Connection::open(&path).map_err(|e| e.to_string())?;
            if flat {
                conn.execute(
                    "INSERT INTO app_state(key,value) VALUES ('remoteAccessEnabled','true')",
                    [],
                )
                .map_err(|e| e.to_string())?;
            }
            if let Some(legacy) = legacy {
                conn.execute(
                    "INSERT INTO app_state(key,value) VALUES ('shared-settings',?1)",
                    [legacy],
                )
                .map_err(|e| e.to_string())?;
            }
            drop(conn);
            if persisted {
                std::fs::write(
                    dir.path().join("settings.json"),
                    r#"{"remoteAccessEnabled":true,"remoteAccessLanAllowed":false}"#,
                )
                .map_err(|e| e.to_string())?;
            }
            let settings = SettingsAuthority::open_with_legacy_db(dir.path(), Some(&db))
                .map_err(|e| e.to_string())?;
            let hydrated = read_hydrated_remote_settings(&settings, &db);
            let (compat, _) =
                crate::settings_authority::read_compat_shared_object(Some(&settings), Some(&db))?;
            assert_eq!(hydrated.remote_enabled, expected);
            assert_eq!(hydrated.lan_enabled, !persisted);
            assert_eq!(
                hydrated.remote_enabled,
                compat["remoteAccessEnabled"].as_bool().unwrap_or(false)
            );
            db.clean_shutdown();
        }
        Ok(())
    }

    #[test]
    fn production_desktops_accept_the_hosted_apps_and_dev_desktops_their_dev_server() {
        if env_trimmed("PORACODE_REMOTE_ACCESS_PAIRING_APP_URL").is_some() {
            return;
        }
        assert_eq!(
            desktop_app_origins(Some("stable"), None, Some("192.168.1.5")),
            [
                "https://poracode.com",
                "https://app.poracode.com",
                "https://app-nightly.poracode.com",
            ]
        );
        assert_eq!(
            desktop_app_origins(
                Some("nightly"),
                Some("http://localhost:5173/"),
                Some("192.168.1.5")
            ),
            ["http://192.168.1.5:5173"]
        );
    }
}
