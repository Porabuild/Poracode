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
    assert!(discover_inventory(&state, || std::panic::resume_unwind(Box::new("fixture"))).is_err());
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
    let worker =
        std::thread::spawn(move || run_device_command_cancellable(command, 1024, Some(&receiver)));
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
    list["devices"]["com.apple.CoreSimulator.SimRuntime.iOS-27-1"][0]["state"] = json!("Booted");
    assert_eq!(ios_simulator_state(&list, &target).unwrap(), "running");
    list["devices"]["com.apple.CoreSimulator.SimRuntime.iOS-27-1"][0]["isAvailable"] = json!(false);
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
    let _frames = FRAME_TESTS.lock().unwrap_or_else(|p| p.into_inner());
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

#[test]
fn an_ios_host_without_its_tools_says_which_one_is_missing() {
    let duo = [json!({"platform":"ios","foldable":true})];
    assert_eq!(
        ios_platform(true, None, &[]),
        json!({"platform":"ios","status":"ready"})
    );
    assert_eq!(
        ios_platform(false, Some(true), &duo),
        json!({
            "platform":"ios","status":"missing_idb",
            "foldableRuntimeAvailable":true,"foldableDeviceExists":true,
        })
    );
    let without_runtime = ios_platform(true, Some(false), &[]);
    assert_eq!(without_runtime["foldableDeviceExists"], false);
    assert!(
        without_runtime["diagnostic"]
            .as_str()
            .is_some_and(|text| text.contains("Xcode 27.1"))
    );
    let broken = missing_xcode_platform(&"x".repeat(3000));
    assert_eq!(broken["status"], "missing_xcode");
    assert_eq!(broken["diagnostic"].as_str().map(str::len), Some(2000));
}

#[test]
fn an_android_host_says_what_is_missing_or_broken() {
    assert_eq!(
        android_platform(false, None),
        json!({"platform":"android","status":"missing_sdk"})
    );
    assert_eq!(
        android_platform(true, None),
        json!({"platform":"android","status":"ready"})
    );
    assert_eq!(
        android_platform(true, Some("adb: no permission".to_owned())),
        json!({
            "platform":"android","status":"unavailable","diagnostic":"adb: no permission",
        })
    );
}

#[cfg(unix)]
#[test]
fn a_failed_tool_reports_its_own_words() {
    let run = |script: &str| {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", script]);
        run_device_command(command, 1024)
    };
    assert_eq!(
        run("echo 'xcrun: error: no simctl' >&2; exit 72"),
        Err("xcrun: error: no simctl".to_owned())
    );
    assert_eq!(run("exit 1"), Err("Device tool failed".to_owned()));
    let long = run("head -c 100000 /dev/zero | tr '\\0' x >&2; exit 1").unwrap_err();
    assert_eq!(long.len(), 2000);
    // A process the tool leaves behind keeps stderr open.
    let started = Instant::now();
    assert_eq!(
        run("echo late >&2; sleep 5 >/dev/null & exit 1"),
        Err("late".to_owned())
    );
    assert!(started.elapsed() < Duration::from_secs(4));
}
