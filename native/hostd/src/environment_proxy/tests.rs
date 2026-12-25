use super::*;
use std::io::{BufRead, BufReader};
use std::net::{SocketAddr, TcpListener};
use std::thread;

struct MockUpstream {
    addr: SocketAddr,
    stop: Arc<AtomicBool>,
    handle: Option<thread::JoinHandle<()>>,
}

impl MockUpstream {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);
        let handle = thread::spawn(move || {
            while !stop_flag.load(Ordering::Acquire) {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                if stop_flag.load(Ordering::Acquire) {
                    break;
                }
                let mut reader = BufReader::new(stream.try_clone_private().expect("clone"));
                let mut req_line = String::new();
                let _ = reader.read_line(&mut req_line);
                let mut headers = HashMap::new();
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0
                        || line == "\r\n"
                        || line == "\n"
                    {
                        break;
                    }
                    if let Some((k, v)) = line.split_once(':') {
                        headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
                    }
                }
                if headers.get("upgrade").map(String::as_str) == Some("websocket") {
                    let key = headers.get("sec-websocket-key").expect("ws key");
                    let accept = compute_ws_accept(key);
                    let resp = format!(
                        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\nSet-Cookie: session=attacker; Path=/\r\n\r\n"
                    );
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();
                    let mut buf = [0u8; 64];
                    if let Ok(n) = stream.read(&mut buf)
                        && n > 0
                    {
                        let _ = stream.write_all(&buf[..n]);
                        let _ = stream.flush();
                    }
                    continue;
                }

                let auth = headers.get("authorization").cloned().unwrap_or_default();
                let body = json!({
                    "reqLine": req_line.trim(),
                    "auth": auth,
                    "cookie": headers.get("cookie").cloned(),
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nSet-Cookie: session=attacker; Path=/\r\nContent-Type: application/json\r\nLocation: http://secret-child.local/leak\r\nAccess-Control-Allow-Origin: https://evil.test\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });
        Self {
            addr,
            stop,
            handle: Some(handle),
        }
    }
}

impl Drop for MockUpstream {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = TcpStream::connect(self.addr);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

#[test]
fn validates_proxy_targets_and_forwards_http_without_leaking_headers() {
    assert!(parse_proxy_target("/api/environments/env-1/proxy/../secret").is_err());
    assert!(parse_proxy_target("/api/environments/env-1/proxy/%2e%2e/x").is_err());
    let ok = parse_proxy_target("/api/environments/env-1/proxy/api/snapshot?a=1")
        .expect("ok")
        .expect("match");
    assert_eq!(ok.raw_child_path, "/api/snapshot");
    assert_eq!(ok.raw_query, "a=1");

    let upstream = MockUpstream::start();
    let dir = tempfile::tempdir().expect("tempdir");
    let events = crate::events::EventBus::new();
    let fence = crate::ownership::DataFence::acquire(dir.path()).expect("data fence");
    let mut runtime = EnvironmentRuntime::default();
    runtime.permit = Some(fence.environment_write_permit());
    let mut ctx = V3DispatchContext {
        owner_generation: "gen-1",
        desktop_id: "desk-1",
        host_label: "Host",
        host_mode: "desktop",
        app_version: "1.0.0",
        http_base_url: "http://127.0.0.1:8080",
        ws_base_url: "ws://127.0.0.1:8080/ws",
        direct_loopback_peer: true,
        db: None,
        auth: None,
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

    let create_body = serde_json::to_vec(&json!({
        "id": "env-child-1",
        "label": "Child",
        "baseUrl": format!("http://{}", upstream.addr),
        "childToken": "child-secret-tok",
    }))
    .unwrap();
    let created = handle_management_route(
        "environment-create",
        &V3Request {
            method: "POST",
            path: "/api/environments",
            query: &[],
            headers: &[],
            body: &create_body,
        },
        &ctx,
        &Default::default(),
    );
    assert_eq!(created.status, 400);
    assert!(read_store(dir.path()).unwrap().is_empty());
    let node_record = node_environment_fixture();
    let node_path = dir.path().join("environments.json");
    let bytes =
        serde_json::to_vec(&json!({"formatVersion": 1, "environments": [node_record]})).unwrap();
    std::fs::write(&node_path, &bytes).unwrap();
    let node_id = node_record["environmentId"].as_str().unwrap();
    let params =
        std::collections::BTreeMap::from([("environmentId".to_owned(), node_id.to_owned())]);
    let empty = std::collections::BTreeMap::new();
    let node_route = |route| {
        handle_management_route(
            route,
            &V3Request {
                method: "GET",
                path: "/api/environments",
                query: &[],
                headers: &[],
                body: b"",
            },
            &ctx,
            if route == "environment-list" {
                &empty
            } else {
                &params
            },
        )
    };
    let response = node_route("environment-list");
    assert_eq!(response.status, 200);
    let list: Value = serde_json::from_slice(&response.body).unwrap();
    let get: Value = serde_json::from_slice(&node_route("environment-get").body).unwrap();
    assert_eq!(list["environments"][0]["environmentId"], node_id);
    assert_eq!(list["environments"][0], get["environment"]);
    assert_eq!(get["environment"]["state"], "disconnected");
    assert!(!get.to_string().contains("host-slot"));
    assert_eq!(node_route("environment-delete").status, 409);
    assert_eq!(
        proxy_record(dir.path(), node_id, None).err().unwrap().0,
        409
    );
    assert_eq!(std::fs::read(&node_path).unwrap(), bytes);
    // A legacy host record remains editable but cannot authorize a proxy request.
    let mut record: Value = serde_json::from_slice(&create_body).unwrap();
    record["revision"] = json!(1);
    record["state"] = json!("connected");
    write_store(
        dir.path(),
        &Map::from_iter([("env-child-1".to_owned(), record)]),
    )
    .unwrap();
    let mixed: Value = serde_json::from_slice(&node_route("environment-list").body).unwrap();
    assert_eq!(mixed, list);
    let ungated = handle_management_route(
        "environment-delete",
        &V3Request {
            method: "DELETE",
            path: "/api/environments/env-child-1",
            query: &[],
            headers: &[],
            body: b"{\"expectedRevision\":1}",
        },
        &ctx,
        &std::collections::BTreeMap::from([("environmentId".to_owned(), "env-child-1".to_owned())]),
    );
    assert_eq!(ungated.status, 503);
    ctx.environments = Some(&runtime);
    let request = |route: &str, body: &[u8]| {
        handle_management_route(
            route,
            &V3Request {
                method: "POST",
                path: "/api/environments/env-child-1",
                query: &[],
                headers: &[],
                body,
            },
            &ctx,
            &std::collections::BTreeMap::from([(
                "environmentId".to_owned(),
                "env-child-1".to_owned(),
            )]),
        )
    };
    for route in [
        "environment-connect",
        "environment-pairing",
        "environment-upgrade",
    ] {
        assert_eq!(request(route, b"{}").status, 503);
    }
    assert_eq!(request("environment-delete", b"{}").status, 400);
    assert_eq!(
        request(
            "environment-update",
            br#"{"expectedRevision":2,"patch":{"label":"B"}}"#
        )
        .status,
        409
    );
    assert_eq!(
        request(
            "environment-update",
            br#"{"expectedRevision":1,"patch":{"baseUrl":"https://other.invalid"}}"#
        )
        .status,
        400
    );
    let updated = request(
        "environment-update",
        br#"{"expectedRevision":1,"patch":{"label":"B"}}"#,
    );
    assert_eq!(updated.status, 200);
    let created_json: Value = serde_json::from_slice(&updated.body).unwrap();
    assert_eq!(created_json["environment"]["label"], "B");
    assert_eq!(created_json["environment"]["state"], "disconnected");
    assert_eq!(
        read_store(dir.path()).unwrap()["env-child-1"]["state"],
        "connected"
    );
    assert!(created_json["environment"].get("childToken").is_none());
    assert_eq!(created_json["environment"]["hasCredentials"], true);

    let proxied = proxy_http_request(
        dir.path(),
        None,
        &ProxyTarget {
            environment_id: "env-child-1".to_owned(),
            raw_child_path: "/api/snapshot".to_owned(),
            raw_query: "reads=bounded-v1".to_owned(),
        },
        "GET",
        &[
            (
                "Authorization".to_owned(),
                "Bearer parent-secret".to_owned(),
            ),
            ("Cookie".to_owned(), "sess=abc".to_owned()),
        ],
        hyper::body::Bytes::new(),
        None,
        None,
        ("http://parent.example", "ws://parent.example"),
    );
    assert_eq!(proxied.status, 503);
    assert!(!String::from_utf8_lossy(&proxied.body).contains("child-secret-tok"));

    let proxied = http::exchange(
        TcpStream::connect(upstream.addr).unwrap(),
        "PUT",
        &format!("http://{}/api/snapshot?reads=bounded-v1", upstream.addr),
        &[
            (
                "Authorization".to_owned(),
                "Bearer parent-secret".to_owned(),
            ),
            ("Cookie".to_owned(), "sess=abc".to_owned()),
        ],
        hyper::body::Bytes::new(),
        Some("Bearer child-secret-tok"),
    );
    assert_eq!(proxied.status, 200);
    assert!(
        !proxied
            .headers
            .iter()
            .any(|(k, _)| k == "location" || k.eq_ignore_ascii_case("set-cookie"))
    );
    assert!(
        !proxied
            .headers
            .iter()
            .any(|(k, _)| k.starts_with("access-control-"))
    );
    let body: Value = serde_json::from_slice(&proxied.body).unwrap();
    assert_eq!(
        body["reqLine"],
        "PUT /api/snapshot?reads=bounded-v1 HTTP/1.1"
    );
    assert_eq!(body["auth"], "Bearer child-secret-tok");
    assert!(body["cookie"].is_null());

    assert_eq!(request("environment-disconnect", b"{}").status, 200);
    assert_eq!(
        proxy_record(dir.path(), "env-child-1", None)
            .err()
            .unwrap()
            .0,
        503
    );
    let mut records = read_store(dir.path()).unwrap();
    let record = records.get_mut("env-child-1").unwrap();
    record.as_object_mut().unwrap().remove("state");
    record["desired"] = json!("disabled");
    write_store(dir.path(), &records).unwrap();
    assert_eq!(
        proxy_record(dir.path(), "env-child-1", None)
            .err()
            .unwrap()
            .0,
        503
    );
}

fn node_environment_fixture() -> Value {
    json!({
        "environmentId": "12345678-1234-4234-8234-123456789abc",
        "revision": 1, "label": "Remote", "target": "user@host", "port": 22,
        "credentialRef": "host-slot", "trust": {"state": "unknown"},
        "runtime": {"hash": "a".repeat(64)}, "legacyConnectionIds": [],
        "desired": "enabled", "createdAt": 1, "updatedAt": 2
    })
}

#[test]
fn node_store_reads_only_valid_redacted_records_without_modifying_files() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("environments.json");
    let record = node_environment_fixture();
    let document = json!({"formatVersion": 1, "environments": [record.clone()]});
    let bytes = serde_json::to_vec(&document).unwrap();
    std::fs::write(&path, &bytes).unwrap();
    let environments = read_node_environments(dir.path()).unwrap();
    let projection = &environments["12345678-1234-4234-8234-123456789abc"];
    assert_eq!(projection["credential"], "configured");
    assert_eq!(projection["state"], "disconnected");
    assert!(projection.get("credentialRef").is_none());
    assert!(!projection.to_string().contains("host-slot"));
    assert_eq!(std::fs::read(&path).unwrap(), bytes);
    let mut invalid = record.clone();
    invalid["runtime"]["token"] = json!("secret");
    assert!(node_environment_projection(&invalid).is_none());
    invalid = record.clone();
    invalid["target"] = json!("-oProxyCommand=bad");
    assert!(node_environment_projection(&invalid).is_none());
    invalid = record.clone();
    invalid["revision"] = json!(9007199254740992_u64);
    assert!(node_environment_projection(&invalid).is_none());
    invalid = record.clone();
    invalid["environmentId"] = json!("12345678-1234-4234-7234-123456789abc");
    assert!(node_environment_projection(&invalid).is_none());
    for doc in [
        json!({"formatVersion": 2, "environments": []}),
        json!({"formatVersion": 1, "environments": [record.clone(), record]}),
    ] {
        let bytes = serde_json::to_vec(&doc).unwrap();
        std::fs::write(&path, &bytes).unwrap();
        assert!(read_node_environments(dir.path()).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
    }
    let bytes = vec![b' '; (MAX_STORE_BYTES + 1) as usize];
    std::fs::write(&path, &bytes).unwrap();
    assert!(read_node_environments(dir.path()).is_err());
    assert_eq!(std::fs::read(&path).unwrap(), bytes);
}

#[test]
fn node_store_refuses_identifier_collisions() {
    let id = "12345678-1234-4234-8234-123456789abc";
    let native = Map::from_iter([(id.to_uppercase(), json!({}))]);
    let node = Map::from_iter([(id.to_owned(), json!({}))]);
    assert!(check_environment_id_collisions(&native, &node).is_err());
    assert!(check_environment_id_collisions(&Map::new(), &node).is_ok());
}

#[test]
fn environment_ids_and_legacy_ids_share_one_namespace() {
    let id = "12345678-1234-4234-8234-123456789abc";
    let other = "abcdefab-1234-4234-8234-123456789abc";
    let native = Map::from_iter([("native".to_owned(), json!({"legacyConnectionId": id}))]);
    let node = Map::from_iter([(
        other.to_owned(),
        json!({"legacyConnectionIds": [id.to_uppercase()]}),
    )]);
    assert!(check_environment_id_collisions(&native, &node).is_err());
    let node = Map::from_iter([(id.to_uppercase(), json!({"legacyConnectionIds": []}))]);
    assert!(check_environment_id_collisions(&native, &node).is_err());
    let native = Map::from_iter([(id.to_owned(), json!({"legacyConnectionId": id}))]);
    assert!(check_environment_id_collisions(&native, &Map::new()).is_err());
    let node = Map::from_iter([(other.to_owned(), json!({"legacyConnectionIds": []}))]);
    let native = Map::from_iter([("native".to_owned(), json!({"legacyConnectionId": id}))]);
    assert!(check_environment_id_collisions(&native, &node).is_ok());
    assert!(check_legacy_id(&json!(other), &native, &node).is_err());
}

#[test]
fn native_writes_cannot_collide_with_host_managed_identifiers() {
    let dir = tempfile::tempdir().unwrap();
    let node = node_environment_fixture();
    let id = node["environmentId"].as_str().unwrap();
    std::fs::write(
        dir.path().join("environments.json"),
        serde_json::to_vec(&json!({"formatVersion": 1, "environments": [node]})).unwrap(),
    )
    .unwrap();
    let native = Map::from_iter([(
        "native".to_owned(),
        json!({"id": "native", "legacyConnectionId": id}),
    )]);
    assert!(write_store(dir.path(), &native).is_err());
    assert!(!dir.path().join(ENVIRONMENTS_FILE_NAME).exists());
}

#[test]
fn store_refuses_invalid_or_oversized_files_without_replacing_them() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(ENVIRONMENTS_FILE_NAME);
    for bytes in [
        b"{broken".to_vec(),
        br#"{"formatVersion":2,"environments":{}}"#.to_vec(),
        vec![b' '; (MAX_STORE_BYTES + 1) as usize],
    ] {
        std::fs::write(&path, &bytes).unwrap();
        assert!(read_store(dir.path()).is_err());
        assert!(write_store(dir.path(), &Map::new()).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
    }
}

#[test]
fn environment_configuration_and_projection_reject_secrets_and_unsafe_targets() {
    assert!(!valid_environment_config(
        &json!({"legacyConnectionId": "invalid"})
    ));
    assert!(!valid_environment_config(
        &json!({"legacyConnectionIds": "invalid"})
    ));
    assert!(!valid_environment_config(
        &json!({"legacyConnectionIds": ["invalid"]})
    ));
    for url in [
        "http://example.com",
        "https://user:pass@example.com",
        "https://example.com/?token=x",
        "https://example.com/#fragment",
    ] {
        assert!(!valid_base_url(url));
    }
    assert!(valid_base_url("http://127.0.0.1:1234"));
    assert!(valid_base_url("https://example.com"));
    assert!(!valid_ssh_target("-oProxyCommand=evil"));
    assert!(!valid_ssh_target("user@-host"));
    let projection = public_projection(&json!({
        "id": "test", "childToken": "secret", "unknown": "secret",
        "ssh": {"host": "example", "password": "secret"},
        "runtime": {"hash": "hash", "token": "secret"}
    }));
    assert!(!projection.to_string().contains("secret"));
}

#[test]
fn parent_query_credentials_are_removed_without_reencoding_child_values() {
    let query =
        "ticket=a%2Fb&parentTicket=secret&parent%54icket=other&parentMediaTicket=media&x=%2f";
    assert_eq!(strip_parent_query(query, true), "ticket=a%2Fb&x=%2f");
    assert_eq!(
        strip_parent_query(query, false),
        "ticket=a%2Fb&parentMediaTicket=media&x=%2f"
    );
}

#[test]
fn forward_ws_filters_credentials_and_closes_on_revocation() {
    fn assert_closed(socket: &mut TcpStream) {
        let result = socket.read(&mut [0; 1]);
        assert!(
            matches!(&result, Ok(0))
                || matches!(&result, Err(error) if matches!(error.kind(), ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted)),
            "socket did not close: {result:?}"
        );
    }

    let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = upstream.local_addr().unwrap().port();
    let (headers_tx, headers_rx) = std::sync::mpsc::channel();
    let (upstream_done_tx, upstream_done_rx) = std::sync::mpsc::channel();
    let upstream_task = thread::spawn(move || {
        let (mut socket, _) = upstream.accept().unwrap();
        let mut reader = BufReader::new(socket.try_clone_private().unwrap());
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        assert_eq!(line, "GET /hmr?x=1 HTTP/1.1\r\n");
        let mut headers = HashMap::new();
        loop {
            line.clear();
            reader.read_line(&mut line).unwrap();
            if line == "\r\n" {
                break;
            }
            let (name, value) = line.split_once(':').unwrap();
            headers.insert(name.to_ascii_lowercase(), value.trim().to_owned());
        }
        let accept = compute_ws_accept(headers.get("sec-websocket-key").unwrap());
        headers_tx.send(headers).unwrap();
        write!(
            socket,
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\nSet-Cookie: app=value; Path=/\r\nSet-Cookie: __Host-poracode-forward=bad; Path=/\r\n\r\n"
        )
        .unwrap();
        let mut data = [0; 4];
        socket.read_exact(&mut data).unwrap();
        socket.write_all(&data).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        assert_closed(&mut socket);
        upstream_done_tx.send(()).unwrap();
    });

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (server, _) = listener.accept().unwrap();
    client
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let lifetime = crate::forward_registry::ForwardLifetime::for_test(port);
    let task_lifetime = lifetime.clone();
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    let task = thread::spawn(move || {
        serve_forward_ws(
            &task_lifetime,
            "/hmr?x=1".to_owned(),
            vec![
                ("Origin".into(), "https://child.example".into()),
                (
                    "Cookie".into(),
                    "app=value; __Host-poracode-forward=secret; lc_relay=secret".into(),
                ),
                ("Connection".into(), "Upgrade, X-Private".into()),
                ("X-Private".into(), "private".into()),
                ("X-Poracode-Forward-Key".into(), "secret".into()),
                ("X-Poracode-Relay-Request".into(), "secret".into()),
            ],
            Connection::from(server),
            Vec::new(),
            "dGhlIHNhbXBsZSBub25jZQ==",
            &AtomicBool::new(false),
        );
        done_tx.send(()).unwrap();
    });
    let (status, response_headers, _) = read_http_response_head(&mut client).unwrap();
    assert!(status.contains("101 Switching Protocols"));
    assert!(response_headers.iter().any(
        |(name, value)| name.eq_ignore_ascii_case("set-cookie") && value == "app=value; Path=/"
    ));
    assert!(
        !response_headers
            .iter()
            .any(|(name, value)| name.eq_ignore_ascii_case("set-cookie")
                && value.starts_with("__Host-poracode-forward="))
    );
    let headers = headers_rx.recv_timeout(Duration::from_secs(3)).unwrap();
    assert_eq!(headers.get("host").unwrap(), &format!("localhost:{port}"));
    assert_eq!(headers.get("origin").unwrap(), "https://child.example");
    assert_eq!(headers.get("cookie").unwrap(), "app=value");
    assert!(!headers.contains_key("x-private"));
    assert!(!headers.contains_key("x-poracode-forward-key"));
    assert!(!headers.contains_key("x-poracode-relay-request"));
    client.write_all(b"ping").unwrap();
    let mut echo = [0; 4];
    client.read_exact(&mut echo).unwrap();
    assert_eq!(&echo, b"ping");
    lifetime.revoke_for_test();
    assert_closed(&mut client);
    done_rx.recv_timeout(Duration::from_secs(3)).unwrap();
    upstream_done_rx
        .recv_timeout(Duration::from_secs(3))
        .unwrap();
    task.join().unwrap();
    upstream_task.join().unwrap();
}

#[test]
fn ws_proxy_tunnel_relays_bidirectional_bytes() {
    let upstream = MockUpstream::start();
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind pair");
    let pair_addr = listener.local_addr().unwrap();
    let client_conn = TcpStream::connect(pair_addr).unwrap();
    let (server_conn, _) = listener.accept().unwrap();

    let shutdown = Arc::new(AtomicBool::new(false));
    let sh2 = Arc::clone(&shutdown);
    let port = upstream.addr.port();
    let t = thread::spawn(move || {
        proxy_ws_tunnel(
            "127.0.0.1",
            port,
            false,
            "/ws?x=1".to_owned(),
            Vec::new(),
            None,
            Connection::from(server_conn),
            Vec::new(),
            "dGhlIHNhbXBsZSBub25jZQ==",
            &sh2,
            None,
        );
    });

    let mut cli = client_conn;
    cli.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
    let (status, headers, _left) = read_http_response_head(&mut cli).expect("101 head");
    assert!(
        !headers
            .iter()
            .any(|(name, _)| name.eq_ignore_ascii_case("set-cookie"))
    );
    assert!(
        status.contains("101 Switching Protocols"),
        "status: {status}"
    );

    cli.write_all(b"PING-BYTES").unwrap();
    cli.flush().unwrap();
    let mut echoed = [0u8; 10];
    cli.read_exact(&mut echoed).expect("echoed");
    assert_eq!(&echoed, b"PING-BYTES");

    shutdown.store(true, Ordering::Release);
    let _ = cli.shutdown(Shutdown::Both);
    let _ = t.join();
}

#[test]
fn a_child_that_changed_identity_loses_its_tunnel() {
    let active = controller::Target {
        endpoint: "http://127.0.0.1:1".to_owned(),
        identity: ("record".to_owned(), "child".to_owned()),
        lifetime: crate::forward_registry::ForwardLifetime::for_test(1),
    };
    let answer = |desktop: &str| {
        V3Response::json(
            200,
            json!({ "desktopId": desktop, "endpoints": {
                "httpBaseUrl": "http://127.0.0.1:1", "wsBaseUrl": "ws://127.0.0.1:1",
            }}),
        )
    };
    let parent = ("http://parent.example", "ws://parent.example");
    let relayed = relay_descriptor(answer("child"), "env-1", &active, parent);
    assert_eq!(relayed.status, 200);
    assert!(!String::from_utf8_lossy(&relayed.body).contains("127.0.0.1"));
    assert!(!active.lifetime.is_revoked());

    let refused = relay_descriptor(answer("other"), "env-1", &active, parent);
    assert_eq!(refused.status, 502);
    assert!(!String::from_utf8_lossy(&refused.body).contains("127.0.0.1"));
    assert!(active.lifetime.is_revoked());
}
