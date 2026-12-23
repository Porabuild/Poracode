#![allow(clippy::unwrap_used, clippy::expect_used)]

use base64::Engine as _;

use super::super::{FRAME_TESTS, handle_device_route, register_mock_devices_for_test};
use super::*;
use crate::auth::{AuthenticatedSession, PAIRING_TTL_MS, PairingOptions};
use crate::events::EventBus;
use crate::http_v3::V3DispatchContext;

struct Host {
    dir: tempfile::TempDir,
    auth: AuthStore,
    events: EventBus,
}

impl Host {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let auth = AuthStore::open(&dir.path().join("auth.json"));
        let mut png = std::io::Cursor::new(Vec::new());
        image::RgbaImage::from_pixel(2, 2, image::Rgba([1, 2, 3, 255]))
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        register_mock_devices_for_test(
            Some(dir.path()),
            vec![json!({
                "id": "phone", "name": "Phone", "platform": "android", "state": "running",
                "input": true,
                "mockFrameBase64": base64::engine::general_purpose::STANDARD.encode(png.into_inner()),
            })],
        );
        Self {
            dir,
            auth,
            events: EventBus::new(),
        }
    }

    /// Runs `use_agent` as the agent of thread `t`.
    fn agent<T>(&self, use_agent: impl FnOnce(&DeviceAgent<'_>) -> T) -> T {
        use_agent(&DeviceAgent {
            base_dir: self.dir.path(),
            thread_id: "t",
            auth: &self.auth,
            allowed: &|| Ok(()),
            thread_exists: Arc::new(|_| true),
        })
    }

    /// A paired client with full access.
    fn client(&self) -> AuthenticatedSession {
        let (pairing, _, _) = self
            .auth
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
        let credentials = self.auth.exchange_pairing(&pairing, None, None).unwrap();
        self.auth
            .authenticate(
                credentials["accessToken"].as_str().unwrap(),
                &["session:read"],
            )
            .unwrap()
    }

    fn route(
        &self,
        client: &AuthenticatedSession,
        route: &str,
        session_id: Option<&str>,
        body: Value,
    ) -> (u16, Value) {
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
            auth: Some(&self.auth),
            events: &self.events,
            native_supervisor: None,
            supervisor_bridge: None,
            supervisor_sessions: None,
            provider_dispatcher: None,
            settings: None,
            base_dir: Some(self.dir.path()),
            durable: None,
            uploads: None,
            local_images: None,
            image_store: None,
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
        let mut params = BTreeMap::from([("threadId".to_owned(), "t".to_owned())]);
        if let Some(session_id) = session_id {
            params.insert("sessionId".to_owned(), session_id.to_owned());
        }
        let body = body.to_string();
        let request = V3Request {
            method: "POST",
            path: "",
            query: &[],
            headers: &[],
            body: body.as_bytes(),
        };
        let response = handle_device_route(route, &request, &ctx, &params, Some(client), |_, _| {});
        (
            response.status,
            serde_json::from_slice(&response.body).unwrap(),
        )
    }
}

#[test]
fn a_session_taken_into_a_panel_stays_the_agents_while_the_client_may_use_it() {
    let _frames = FRAME_TESTS.lock().unwrap_or_else(|p| p.into_inner());
    let host = Host::new();
    let opened = host.agent(|agent| agent.open("phone", "control")).unwrap();
    let client = host.client();

    let (status, adopted) = host.route(&client, "device-adopt-session", None, json!({}));
    assert_eq!(status, 200);
    assert_eq!(adopted["session"]["id"], opened["id"]);
    // The panel and the agent now share the one session.
    let id = opened["id"].as_str().unwrap().to_owned();
    let (status, _) = host.route(&client, "device-frame", Some(&id), Value::Null);
    assert_eq!(status, 200);
    host.agent(|agent| agent.screenshot()).unwrap();
    let again = host.agent(|agent| agent.open("phone", "control")).unwrap();
    assert_eq!(again["id"], opened["id"]);
    // Another client cannot take it from the one that has it.
    let (_, other) = host.route(&host.client(), "device-adopt-session", None, json!({}));
    assert!(other["session"].is_null());

    host.auth.revoke_session(&client.session_id).unwrap();
    assert!(host.agent(|agent| agent.screenshot()).is_err());
}

#[test]
fn a_clients_grant_limits_the_agent_and_is_not_kept_alive_by_it() {
    let _frames = FRAME_TESTS.lock().unwrap_or_else(|p| p.into_inner());
    let host = Host::new();
    let client = host.client();
    let (_, inventory) = host.route(&client, "device-inventory", None, json!({}));
    let attach = json!({
        "version": 1, "generation": inventory["generation"], "deviceId": "phone",
        "access": "control", "agentAccess": "view",
    });
    let (status, session) = host.route(&client, "device-attach", None, attach);
    assert_eq!(status, 200, "{session}");
    let id = session["id"].as_str().unwrap();
    let expiry = || {
        let state = state_for(Some(host.dir.path()));
        let st = state.lock().unwrap();
        st.leases[id].expires_at_ms
    };
    let granted_until = expiry();

    std::thread::sleep(Duration::from_millis(5));
    host.agent(|agent| agent.screenshot()).unwrap();
    assert_eq!(expiry(), granted_until);
    let error = host
        .agent(|agent| agent.control(&json!({ "kind": "key", "key": "home" })))
        .unwrap_err();
    assert_eq!(error, "The user granted agent viewing only.");
}

#[test]
fn an_agents_own_use_keeps_its_lease_and_a_deleted_thread_releases_it() {
    let _frames = FRAME_TESTS.lock().unwrap_or_else(|p| p.into_inner());
    let host = Host::new();
    let opened = host.agent(|agent| agent.open("phone", "control")).unwrap();
    let id = opened["id"].as_str().unwrap();
    let state = state_for(Some(host.dir.path()));
    let expiry = || state.lock().unwrap().leases[id].expires_at_ms;
    let opened_until = expiry();
    std::thread::sleep(Duration::from_millis(5));
    host.agent(|agent| agent.screenshot()).unwrap();
    assert!(expiry() > opened_until);

    assert!(sweep(&state, &|_| true));
    assert_eq!(state.lock().unwrap().leases.len(), 1);
    let cancelled = state.lock().unwrap().leases[id].cancel.subscribe();
    assert!(!sweep(&state, &|_| false));
    assert!(state.lock().unwrap().leases.is_empty());
    assert!(*cancelled.borrow());
}

#[test]
fn a_lapsed_lease_is_swept() {
    let host = Host::new();
    host.agent(|agent| agent.open("phone", "control")).unwrap();
    let state = state_for(Some(host.dir.path()));
    for lease in state.lock().unwrap().leases.values_mut() {
        lease.expires_at_ms = 0;
    }
    assert!(!sweep(&state, &|_| true));
    assert!(state.lock().unwrap().leases.is_empty());
}
