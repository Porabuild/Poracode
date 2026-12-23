use super::*;

#[cfg(windows)]
#[test]
fn upgrade_lock_reads_stable_windows_creation_ticks() -> Result<(), String> {
    let pid = std::process::id();
    let ticks = process_creation_ticks(pid)?;
    assert!(ticks > 621_355_968_000_000_000);
    assert_eq!(process_creation_ticks(pid)?, ticks);
    assert!(process_creation_ticks(0).is_err());
    Ok(())
}

#[test]
#[allow(clippy::expect_used)]
fn host_log_appends_and_rotates_regular_files() {
    let root = tempfile::tempdir().expect("root");
    let path = root.path().join(HOST_LOG_RELATIVE_PATH);
    HostLog::open_file(&path)
        .expect("open")
        .write_all(b"first")
        .expect("write");
    HostLog::open_file(&path)
        .expect("reopen")
        .write_all(b" second")
        .expect("append");
    assert_eq!(std::fs::read(&path).expect("read"), b"first second");
    std::fs::OpenOptions::new()
        .write(true)
        .open(&path)
        .expect("open")
        .set_len(HOST_LOG_MAX_BYTES + 1)
        .expect("grow");
    HostLog::open_file(&path)
        .expect("rotate")
        .write_all(b"new")
        .expect("write");
    assert_eq!(std::fs::read(&path).expect("read"), b"new");
}

#[test]
#[allow(clippy::expect_used)]
fn host_log_refuses_hard_links_without_truncating_target() {
    let root = tempfile::tempdir().expect("root");
    let target = root.path().join("target");
    let file = std::fs::File::create(&target).expect("target");
    file.set_len(HOST_LOG_MAX_BYTES + 1).expect("grow");
    let path = root.path().join(HOST_LOG_RELATIVE_PATH);
    std::fs::create_dir(path.parent().expect("parent")).expect("logs");
    std::fs::hard_link(&target, &path).expect("link");
    assert!(HostLog::open_file(&path).is_err());
    assert_eq!(
        file.metadata().expect("metadata").len(),
        HOST_LOG_MAX_BYTES + 1
    );
}

#[cfg(unix)]
#[test]
#[allow(clippy::expect_used)]
fn host_log_refuses_symlinked_directory_and_file() {
    use std::os::unix::fs::symlink;

    let root = tempfile::tempdir().expect("root");
    let outside = root.path().join("outside");
    std::fs::create_dir(&outside).expect("outside");
    let target = outside.join("target");
    let file = std::fs::File::create(&target).expect("target");
    file.set_len(HOST_LOG_MAX_BYTES + 1).expect("grow");
    let logs = root.path().join("logs");
    symlink(&outside, &logs).expect("directory link");
    assert!(HostLog::open_file(&logs.join("target")).is_err());
    std::fs::remove_file(&logs).expect("remove directory link");
    std::fs::create_dir(&logs).expect("logs");
    let path = logs.join("host.log");
    symlink(&target, &path).expect("file link");
    assert!(HostLog::open_file(&path).is_err());
    assert_eq!(
        file.metadata().expect("metadata").len(),
        HOST_LOG_MAX_BYTES + 1
    );
}

#[test]
#[allow(clippy::expect_used)]
fn relay_stream_heartbeats_extend_idle_deadline_and_stalls_fail() {
    use poracode_hostd::relay_client::RelayStream;
    use std::net::TcpListener;
    use std::sync::mpsc;

    struct Output(Vec<u8>);
    impl RelayStream for Output {
        fn register_socket(&mut self, _: TcpStream) -> std::io::Result<()> {
            Ok(())
        }
        fn open(
            &mut self,
            _: u16,
            _: &BTreeMap<String, String>,
            _: &[String],
        ) -> std::io::Result<()> {
            Ok(())
        }
        fn chunk(&mut self, bytes: &[u8]) -> std::io::Result<()> {
            self.0.extend_from_slice(bytes);
            Ok(())
        }
    }
    let request = RelayRequest {
        id: "heartbeat".into(),
        method: "GET".into(),
        path: "/events".into(),
        headers: BTreeMap::new(),
        client_id: None,
        forward: None,
        body: Vec::new(),
    };
    for heartbeat in [true, false] {
        let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
        let mut socket =
            TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
        socket
            .set_read_timeout(Some(Duration::from_millis(700)))
            .expect("timeout");
        let (release, wait) = mpsc::channel::<()>();
        let worker = std::thread::spawn(move || {
            let (mut peer, _) = listener.accept().expect("accept");
            peer.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n").expect("head");
            if heartbeat {
                for _ in 0..3 {
                    std::thread::sleep(Duration::from_millis(300));
                    peer.write_all(b"3\r\n: h\r\n").expect("heartbeat");
                }
                peer.write_all(b"0\r\n\r\n").expect("end");
            } else {
                let _ = wait.recv();
            }
        });
        let mut output = Output(Vec::new());
        let result = stream_relay_response(&mut socket, &request, &mut output);
        drop(release);
        worker.join().expect("worker");
        if heartbeat {
            result.expect("heartbeat stream");
            assert_eq!(output.0, b": h: h: h");
        } else {
            assert!(result.is_err());
        }
    }
}

#[test]
#[allow(clippy::expect_used)]
fn relay_stream_marker_is_a_single_authenticated_header() {
    use poracode_hostd::relay_client::RelayForwardContext;

    let request = RelayRequest {
        id: "request".into(),
        method: "GET".into(),
        path: "/events".into(),
        headers: BTreeMap::from([("X-Poracode-Forward-Stream".into(), "spoofed".into())]),
        client_id: None,
        forward: Some(RelayForwardContext {
            forward_id: "id".into(),
            origin: "https://example.test".into(),
        }),
        body: Vec::new(),
    };
    for streaming in [false, true] {
        let mut wire = std::io::Cursor::new(Vec::new());
        write_relay_request(
            &mut wire,
            "127.0.0.1:1234".parse().expect("address"),
            &request,
            "hop-secret",
            streaming,
        )
        .expect("request");
        let wire = String::from_utf8(wire.into_inner()).expect("UTF-8");
        let (head, body) = wire.split_once("\r\n\r\n").expect("head terminator");
        assert!(body.is_empty());
        assert!(!head.contains("spoofed"));
        assert!(!head.contains("\\r") && !head.contains("\\n"));
        assert_eq!(
            head.lines()
                .filter(|line| line.starts_with("X-Poracode-Forward-Stream:"))
                .count(),
            usize::from(streaming)
        );
        assert!(
            head.lines()
                .any(|line| line == "X-Poracode-Relay-Request: hop-secret")
        );
    }
    let mut ordinary = request;
    ordinary.forward = None;
    let mut wire = std::io::Cursor::new(Vec::new());
    write_relay_request(
        &mut wire,
        "127.0.0.1:1234".parse().expect("address"),
        &ordinary,
        "hop-secret",
        true,
    )
    .expect("ordinary request");
    let wire = String::from_utf8(wire.into_inner()).expect("UTF-8");
    assert!(!wire.contains("X-Poracode-Forward-Stream:"));
    assert!(!wire.contains("spoofed"));
    assert!(wire.contains("X-Poracode-Relay-Request: hop-secret"));
}

#[test]
#[allow(clippy::expect_used)]
fn relay_forward_exchange_is_bound_to_registered_owner_and_revoked() {
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    use poracode_hostd::relay_client::{RelayForwardContext, RelayForwardOrigin};
    use std::net::TcpListener;

    struct ServerGuard {
        signal: Arc<ShutdownSignal>,
        worker: Option<JoinHandle<()>>,
    }
    impl Drop for ServerGuard {
        fn drop(&mut self) {
            self.signal.trigger();
            if let Some(worker) = self.worker.take() {
                let _ = worker.join();
            }
        }
    }

    let dir = tempfile::tempdir().expect("tempdir");
    let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
    let (pairing, _, _) = auth.mint_pairing().expect("pairing");
    let grant = auth.exchange_pairing(&pairing, None, None).expect("grant");
    let session = auth
        .authenticate(
            grant["accessToken"].as_str().expect("token"),
            &["ports:forward"],
        )
        .expect("session");
    let state = ServerState::new("relay-forward-test".into(), json!({}))
        .with_auth(Arc::clone(&auth))
        .with_base_dir(dir.path().to_path_buf());
    let server = Arc::new(HttpServer::bind("127.0.0.1", 0, state).expect("server"));
    let addr = server.local_addr().expect("address");
    let registry = server.forwards().expect("registry");
    let secret = URL_SAFE_NO_PAD.encode([7u8; 32]);
    let owner =
        poracode_hostd::forward_auth::derive_forward_owner(&secret, "host-a").expect("owner");
    assert_eq!(owner, "dcb2e61b004a889d8d1bbe5b");
    registry
        .set_origin(Some(RelayForwardOrigin {
            base_url: "https://apps.example.test".into(),
            owner_id: owner.clone(),
        }))
        .expect("registered origin");

    let target = [
        5173, 5174, 3000, 3001, 8081, 4200, 8000, 8080, 4321, 1420, 6006, 5000, 5001, 9000, 8888,
    ]
    .into_iter()
    .find_map(|port| TcpListener::bind(("127.0.0.1", port)).ok())
    .expect("forwardable target");
    target.set_nonblocking(true).expect("nonblocking target");
    let port = target.local_addr().expect("target address").port();
    let opened = registry.handle("forwardPort", &json!({"targetPort": port}), &session);
    assert_eq!(opened.status, 200);
    let opened: Value = serde_json::from_slice(&opened.body).expect("forward response");
    let id = opened["forward"]["id"]
        .as_str()
        .expect("forward id")
        .to_owned();
    let origin = registry.origin(&id).expect("origin");
    assert!(origin.starts_with(&format!("https://f-{owner}-")));

    let signal = Arc::new(ShutdownSignal::new());
    let worker = {
        let server = Arc::clone(&server);
        let signal = Arc::clone(&signal);
        std::thread::spawn(move || server.serve_with_signal(signal.flag(), &signal))
    };
    let _server = ServerGuard {
        signal,
        worker: Some(worker),
    };
    let enter = registry.auth.issue_enter(&id, &origin).expect("enter");
    let token = enter.split_once("fwt=").expect("enter token").1;
    let exchange = registry
        .auth
        .begin_exchange_for_origin(&id, token, &origin)
        .expect("exchange");
    let context = RelayForwardContext {
        forward_id: id.clone(),
        origin: origin.clone(),
    };
    let mut request = RelayRequest {
        id: "request-1".into(),
        method: "GET".into(),
        path: exchange
            .strip_prefix(&origin)
            .expect("exchange path")
            .into(),
        headers: BTreeMap::new(),
        client_id: Some("visitor-1".into()),
        forward: Some(context),
        body: Vec::new(),
    };
    let send = |request: &RelayRequest| {
        forward_http_request(
            addr,
            request.clone(),
            None,
            server.relay_hop(),
            Some(&registry),
            None,
        )
        .expect("relay response")
    };
    let response = send(&request);
    assert_eq!(response.status, 302);
    let cookie = response
        .set_cookies
        .first()
        .expect("session cookie")
        .split(';')
        .next()
        .expect("cookie pair")
        .to_owned();
    assert_eq!(send(&request).status, 403);

    request.path = "/hello?value=1".into();
    request
        .headers
        .insert("Cookie".into(), format!("app=ok; {cookie}"));
    request.headers.insert("Origin".into(), origin.clone());
    request
        .headers
        .insert("X-Poracode-Forward-Id".into(), "spoofed".into());
    request.headers.insert(
        "X-Poracode-Forward-Origin".into(),
        "https://evil.example".into(),
    );
    request
        .headers
        .insert("X-Poracode-Relay-Request".into(), "spoofed".into());
    request
        .headers
        .insert("X-Poracode-Forward-Key".into(), "spoofed".into());

    let mut spoof = request.clone();
    spoof.forward.as_mut().expect("context").origin = "https://evil.example".into();
    assert_eq!(send(&spoof).status, 403);
    spoof = request.clone();
    spoof
        .headers
        .insert("Origin".into(), "https://evil.example".into());
    assert_eq!(send(&spoof).status, 403);
    spoof = request.clone();
    spoof.headers.remove("Cookie");
    assert_eq!(send(&spoof).status, 403);
    assert_eq!(
        target
            .accept()
            .expect_err("rejected requests reached target")
            .kind(),
        std::io::ErrorKind::WouldBlock
    );

    struct StreamCapture {
        socket: Option<TcpStream>,
        status: Option<u16>,
        headers: BTreeMap<String, String>,
        bytes: Vec<u8>,
        release: Option<std::sync::mpsc::Sender<()>>,
    }
    impl poracode_hostd::relay_client::RelayStream for StreamCapture {
        fn register_socket(&mut self, socket: TcpStream) -> std::io::Result<()> {
            self.socket = Some(socket);
            Ok(())
        }
        fn open(
            &mut self,
            status: u16,
            headers: &BTreeMap<String, String>,
            _set_cookies: &[String],
        ) -> std::io::Result<()> {
            assert!(self.status.replace(status).is_none());
            self.headers = headers.clone();
            Ok(())
        }
        fn chunk(&mut self, bytes: &[u8]) -> std::io::Result<()> {
            assert!(self.status.is_some());
            assert!(bytes.len() <= 16 * 1024);
            self.bytes.extend_from_slice(bytes);
            if let Some(release) = self.release.take() {
                release.send(()).map_err(std::io::Error::other)?;
            }
            Ok(())
        }
    }
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let upstream = std::thread::spawn(move || {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("target runtime");
        runtime.block_on(async move {
            let target = tokio::net::TcpListener::from_std(target).expect("async target");
            let mut heads = Vec::new();
            for streaming in [false, true] {
                let (mut stream, _) = tokio::time::timeout(Duration::from_secs(10), target.accept())
                    .await.expect("target accept deadline").expect("target connection");
                let mut head = Vec::new();
                tokio::time::timeout(Duration::from_secs(5), async {
                    while !head.ends_with(b"\r\n\r\n") {
                        assert!(head.len() < 16 * 1024);
                        head.push(stream.read_u8().await.expect("request header"));
                    }
                    if streaming {
                        stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nfirst\r\n")
                            .await.expect("first event");
                        release_rx.recv_timeout(Duration::from_secs(5)).expect("first event delivered before close");
                        stream.write_all(b"6\r\nsecond\r\n0\r\n\r\n").await.expect("last event");
                    } else {
                        stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nforward")
                            .await.expect("target response");
                    }
                }).await.expect("target request deadline");
                heads.push(String::from_utf8(head).expect("request UTF-8"));
            }
            heads
        })
    });
    let response = send(&request);
    assert_eq!(response.status, 200);
    assert_eq!(response.body, b"forward");

    request.path = "/events".into();
    let mut capture = StreamCapture {
        socket: None,
        status: None,
        headers: BTreeMap::new(),
        bytes: Vec::new(),
        release: Some(release_tx),
    };
    forward_http_stream_request(
        addr,
        request.clone(),
        None,
        server.relay_hop(),
        Some(&registry),
        &mut capture,
    )
    .expect("stream completes");
    assert_eq!(capture.status, Some(200));
    assert_eq!(
        capture.headers.get("content-type").map(String::as_str),
        Some("text/event-stream")
    );
    assert_eq!(capture.bytes, b"firstsecond");
    let heads = upstream.join().expect("target worker");
    assert_eq!(heads.len(), 2);
    for (head, path) in heads.iter().zip(["/hello?value=1", "/events"]) {
        assert!(head.starts_with(&format!("GET {path} HTTP/1.1")));
        let lower = head.to_ascii_lowercase();
        assert!(lower.contains("cookie: app=ok\r\n"));
        assert!(!head.contains(&cookie));
        assert!(!head.contains(server.relay_hop()));
        assert!(!lower.contains("x-poracode-"));
        assert!(!lower.contains("x-forwarded-for:"));
    }

    assert_eq!(
        registry
            .handle("unforwardPort", &json!({"id": id}), &session)
            .status,
        200
    );
    assert_eq!(send(&request).status, 403);
    registry.set_origin(None).expect("disconnect origin");
}
#[test]
fn relay_visitor_identity_is_stable_and_header_safe() {
    assert_eq!(relay_visitor(Some("a_Z-9")), "a_Z-9");
    for invalid in [None, Some(""), Some("a\r\nx: b"), Some(&"a".repeat(129))] {
        assert_eq!(relay_visitor(invalid), "legacy");
    }
}

#[test]
fn loopback_only_paths_survive_encoding_and_normalization() {
    for path in [
        "/metrics",
        "/metrics?window=60",
        "/metrics/",
        "/metrics//",
        "/%6detrics",
        "/metrics%2F",
        "/api/../metrics",
        "/v1/agent-event",
        "/v1/agent-event?secret=x",
        "/v1/%61gent-event",
        "//v1//agent-event",
    ] {
        assert!(is_loopback_only_relay_path(path), "{path}");
    }
    for path in [
        "/healthz",
        "/metrics-extra",
        "/v1/agent-events",
        "/notmetrics",
    ] {
        assert!(!is_loopback_only_relay_path(path), "{path}");
    }
}

#[test]
fn header_values_reject_control_characters() {
    assert!(valid_header_value("application/json"));
    for value in ["bad\0value", "bad\rvalue", "bad\nvalue", "bad\tvalue"] {
        assert!(!valid_header_value(value), "{value:?}");
    }
}

#[test]
#[allow(clippy::expect_used)]
fn upgrade_configuration_binds_listener_and_refuses_session_overrides() {
    let mut options = parse_serve_args(&[]).expect("options");
    let initial = upgrade_configuration(&options).expect("default");
    options.port = 4242;
    assert_ne!(upgrade_configuration(&options).as_ref(), Some(&initial));
    options.port = 0;
    options.host = "0.0.0.0".into();
    assert_ne!(upgrade_configuration(&options).as_ref(), Some(&initial));
    options.supervisor_framed_addr = Some("127.0.0.1:1234".into());
    assert!(upgrade_configuration(&options).is_none());
}

#[test]
#[allow(clippy::expect_used)]
fn device_hub_flags_require_explicit_electron_runtime_and_absolute_paths() {
    let options = parse_serve_args(&[
        "--serve".into(),
        "--device-hub-root".into(),
        "relative".into(),
        "--device-hub-abi".into(),
        "123".into(),
    ])
    .expect("parse hub options");
    assert!(configure_device_hub(&options).is_err());
    let options = parse_serve_args(&[
        "--desktop-ipc".into(),
        "--electron-run-as-node".into(),
        "--device-hub-root".into(),
        "relative".into(),
        "--device-hub-abi".into(),
        "123".into(),
        "--supervisor-executable".into(),
        "relative".into(),
    ])
    .expect("parse hub options");
    assert!(configure_device_hub(&options).is_err());
    let options = parse_serve_args(&[]).expect("parse default options");
    assert!(configure_device_hub(&options).is_ok());
}

#[test]
#[allow(clippy::expect_used)]
fn acp_manifests_flag_loads_class1_manifests_and_refuses_invalid_documents() {
    let directory = tempfile::tempdir().expect("tempdir");
    let manifest_path = directory.path().join("manifests.json");
    std::fs::write(
        &manifest_path,
        json!([{
            "id": "qwen",
            "displayName": "Qwen Code",
            "binary": "qwen",
            "acpArgs": ["--acp"],
            "supportsMcp": true,
            "supportsSteering": false,
            "supportsSessionResume": true,
            "hookSupported": false
        }])
        .to_string(),
    )
    .expect("write manifests");

    let parsed = parse_serve_args(&[
        "--serve".to_owned(),
        "--root".to_owned(),
        "/tmp/hostd-root".to_owned(),
        "--acp-manifests".to_owned(),
        manifest_path.to_string_lossy().into_owned(),
    ])
    .expect("parse serve args");
    assert_eq!(
        parsed.acp_manifests.as_deref(),
        Some(manifest_path.as_path())
    );

    let dispatcher = resolve_provider_dispatcher(Some(&manifest_path)).expect("dispatcher");
    let plan = dispatcher.resolve("qwen").expect("class1 plan");
    assert_eq!(
        plan.class,
        poracode_hostd::supervisor_core::ProviderClass::Class1Acp
    );
    assert!(dispatcher.resolve("codex").is_ok());

    let defaults = resolve_provider_dispatcher(None).expect("default dispatcher");
    assert!(defaults.resolve("qwen").is_err());
    assert!(defaults.resolve("codex").is_ok());

    let broken_path = directory.path().join("broken.json");
    std::fs::write(&broken_path, "{not json").expect("write broken manifests");
    let error = match resolve_provider_dispatcher(Some(&broken_path)) {
        Ok(_) => String::new(),
        Err(error) => error,
    };
    assert!(
        error.contains("is not a valid manifest document"),
        "{error}"
    );

    let oversized_path = directory.path().join("oversized.json");
    let oversized = vec![b' '; usize::try_from(ACP_MANIFESTS_MAX_BYTES).expect("limit") + 1];
    std::fs::write(&oversized_path, oversized).expect("write oversized manifests");
    let error = match resolve_provider_dispatcher(Some(&oversized_path)) {
        Ok(_) => String::new(),
        Err(error) => error,
    };
    assert!(error.contains("exceeds the"), "{error}");
    assert!(error.contains("byte limit"), "{error}");
}

#[test]
fn only_thread_removal_gets_the_long_relay_forward_timeout() {
    let request = |method: &str, path: &str, kind: &str| RelayRequest {
        id: "1".to_owned(),
        method: method.to_owned(),
        path: path.to_owned(),
        headers: BTreeMap::new(),
        client_id: None,
        forward: None,
        body: json!({ "kind": kind }).to_string().into_bytes(),
    };
    let long = Duration::from_secs(300);
    let short = Duration::from_secs(60);
    for kind in [
        "archive",
        "delete",
        "delete-worktree-group",
        "remove-threads",
    ] {
        for path in [
            "/api/threads/t1/command",
            "/api/environments/e1/proxy/api/threads/t1/command?x=1",
        ] {
            assert_eq!(relay_forward_timeout(&request("POST", path, kind)), long);
        }
    }
    for (method, path, kind) in [
        ("POST", "/api/threads/t1/command", "rename"),
        ("GET", "/api/threads/t1/command", "delete"),
        ("POST", "/api/projects/command", "delete"),
        ("POST", "/api/threads/t1/command/extra", "delete"),
    ] {
        assert_eq!(relay_forward_timeout(&request(method, path, kind)), short);
    }
}
