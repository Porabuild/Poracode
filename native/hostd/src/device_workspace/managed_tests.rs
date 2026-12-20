#![allow(clippy::unwrap_used, clippy::expect_used)]

use super::*;
use crate::forward_registry::ForwardLifetime;
use std::io::Read;
use std::net::TcpListener;

fn preview_state(expires: u128) -> Arc<Mutex<WorkspaceState>> {
    let mut state = WorkspaceState::default();
    state.previews.insert(
        "preview".into(),
        PreviewSession {
            managed: None,
            descriptor: json!({"clientDeviceId":"emulator-5554"}),
            sockets: HashMap::new(),
            thread_id: "thread".into(),
            session_id: "session".into(),
            principal: "owner".into(),
            upstream_http_base: None,
            upstream_ws_url: None,
            upstream_token: None,
            expires_at_ms: expires,
        },
    );
    for (hash, preview_id) in [("ticket", "preview"), ("other-ticket", "other")] {
        state.tickets.insert(
            hash.into(),
            PreviewTicketBinding {
                device: Some("emulator-5554".into()),
                control: false,
                principal: "owner".into(),
                thread_id: "thread".into(),
                session_id: "session".into(),
                preview_id: preview_id.into(),
                channel: "android".into(),
                upstream_ws_url: None,
                upstream_token: None,
                expires_at_ms: now_ms() + DEVICE_PREVIEW_TICKET_TTL_MS,
            },
        );
    }
    Arc::new(Mutex::new(state))
}

#[test]
fn managed_watch_retires_on_expiry_revocation_and_hub_stop() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        for reason in ["preview", "auth", "revoked", "hub", "hub-disconnected"] {
            let expiry = now_ms() + 60_000;
            let state = preview_state(if reason == "preview" { 0 } else { expiry });
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let mut peer = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
            peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let (socket, _) = listener.accept().unwrap();
            let socket = Arc::new(socket);
            state
                .lock()
                .unwrap()
                .previews
                .get_mut("preview")
                .unwrap()
                .sockets
                .insert("android".into(), Arc::downgrade(&socket));
            let life = ForwardLifetime::for_test(0);
            let (stop, stopped) = watch::channel(false);
            let task = tokio::spawn(watch_preview(
                Arc::downgrade(&state),
                "preview".into(),
                life.clone(),
                stopped,
                if reason == "auth" { 0 } else { expiry as u64 },
            ));
            tokio::task::yield_now().await;
            match reason {
                "revoked" => life.revoke_for_test(),
                "hub" => {
                    stop.send_replace(true);
                }
                "hub-disconnected" => drop(stop),
                _ => {}
            }
            tokio::time::timeout(Duration::from_secs(2), task)
                .await
                .unwrap()
                .unwrap();
            let state = state.lock().unwrap();
            assert!(!state.previews.contains_key("preview"), "{reason}");
            assert!(!state.tickets.contains_key("ticket"), "{reason}");
            assert!(state.tickets.contains_key("other-ticket"), "{reason}");
            let closed = match peer.read(&mut [0]) {
                Ok(0) => true,
                Err(error) => matches!(
                    error.kind(),
                    std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionAborted
                ),
                Ok(_) => false,
            };
            assert!(closed, "{reason}");
        }
    });
}

#[test]
fn expired_lease_cancels_work_and_removes_preview_tickets() {
    let state = preview_state(now_ms() + 60_000);
    let (cancel, receiver) = watch::channel(false);
    let mut state = state.lock().unwrap();
    state.leases.insert(
        "session".into(),
        DeviceLease {
            session: json!({"access":"control"}),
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
    assert!(*receiver.borrow());
    assert!(state.leases.is_empty());
    assert!(state.previews.is_empty());
    assert!(state.tickets.is_empty());
}
