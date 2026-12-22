use super::*;
use crate::socket::PrivateClone as _;

fn test_service() -> (tempfile::TempDir, McpService) {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open db"));
    let events = Arc::new(EventBus::new());
    let svc = McpService::new(dir.path().to_path_buf(), db, events);
    (dir, svc)
}

fn refresh_fixture() -> (String, mpsc::Receiver<()>, mpsc::Sender<()>, JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
    let address = listener.local_addr().expect("address");
    let (seen_tx, seen_rx) = mpsc::channel();
    let (resume_tx, resume_rx) = mpsc::channel();
    let worker = thread::spawn(move || {
        let (mut stream, _) = listener.accept().expect("refresh request");
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .expect("timeout");
        let mut reader = BufReader::new(&stream);
        let mut line = String::new();
        reader.read_line(&mut line).expect("request line");
        assert!(line.starts_with("POST /token "));
        let mut length = 0;
        loop {
            line.clear();
            assert!(reader.read_line(&mut line).expect("header") > 0);
            if line == "\r\n" {
                break;
            }
            if let Some((name, value)) = line.split_once(':')
                && name.eq_ignore_ascii_case("content-length")
            {
                length = value.trim().parse::<usize>().expect("length");
            }
        }
        let mut body = vec![0; length];
        reader.read_exact(&mut body).expect("body");
        let form: HashMap<_, _> = form_urlencoded::parse(&body).into_owned().collect();
        assert_eq!(
            form.get("grant_type").map(String::as_str),
            Some("refresh_token")
        );
        assert_eq!(
            form.get("refresh_token").map(String::as_str),
            Some("old-refresh")
        );
        seen_tx.send(()).expect("signal request");
        resume_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("resume response");
        let body = r#"{"access_token":"new-access","refresh_token":"new-refresh","expires_in":3600,"token_type":"Bearer"}"#;
        write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).expect("response");
    });
    (format!("http://{address}/mcp"), seen_rx, resume_tx, worker)
}

fn expired_fixture(key: &str) -> TokenEntry {
    TokenEntry {
        access_token: "old-access".into(),
        refresh_token: Some("old-refresh".into()),
        token_endpoint: Some(format!("{}/token", key.trim_end_matches("/mcp"))),
        client_id: Some("fixture".into()),
        expires_at_ms: Some(1),
        ..TokenEntry::default()
    }
}

#[test]
fn oauth_store_replacement_is_private_and_failed_writes_clean_up() {
    let (_dir, mut service) = test_service();
    let store_dir = tempfile::tempdir().expect("store directory");
    service.base_dir = store_dir.path().to_path_buf();
    let path = service.base_dir.join(oauth_store::FILE_NAME);
    fs::write(&path, "previous").expect("existing store");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).expect("permissions");
    }
    service
        .write_oauth_store(&OAuthStore::default())
        .expect("replace store");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&path).expect("metadata").permissions().mode() & 0o777,
            0o600
        );
    }
    fs::remove_file(&path).expect("remove fixture");
    fs::create_dir(&path).expect("destination directory");
    assert!(service.write_oauth_store(&OAuthStore::default()).is_err());
    assert!(path.is_dir());
    assert_eq!(fs::read_dir(store_dir.path()).expect("entries").count(), 1);
}

#[test]
fn saved_mcp_refresh_is_single_flight_and_persists_rotation() {
    let (_dir, service) = test_service();
    let service = Arc::new(service);
    let (key, seen, resume, server) = refresh_fixture();
    service
        .save_oauth_entry(&key, expired_fixture(&key))
        .expect("save");
    let start = Arc::new(std::sync::Barrier::new(8));
    let workers: Vec<_> = (0..8)
        .map(|_| {
            let service = Arc::clone(&service);
            let key = key.clone();
            let start = Arc::clone(&start);
            thread::spawn(move || {
                start.wait();
                service.valid_token_for_key(&key)
            })
        })
        .collect();
    seen.recv_timeout(Duration::from_secs(5)).expect("request");
    resume.send(()).expect("resume");
    for worker in workers {
        assert_eq!(
            worker.join().expect("worker").as_deref(),
            Some("new-access")
        );
    }
    server.join().expect("server");
    assert_eq!(
        service
            .read_oauth_store()
            .get(&key)
            .and_then(|entry| entry.refresh_token.clone())
            .as_deref(),
        Some("new-refresh")
    );
}

#[test]
fn saved_mcp_refresh_does_not_overwrite_replaced_account() {
    let (_dir, service) = test_service();
    let service = Arc::new(service);
    let (key, seen, resume, server) = refresh_fixture();
    service
        .save_oauth_entry(&key, expired_fixture(&key))
        .expect("save");
    let worker_service = Arc::clone(&service);
    let worker_key = key.clone();
    let worker = thread::spawn(move || worker_service.valid_token_for_key(&worker_key));
    seen.recv_timeout(Duration::from_secs(5)).expect("request");
    let mut replacement = expired_fixture(&key);
    replacement.access_token = "replacement".into();
    replacement.refresh_token = Some("replacement-refresh".into());
    replacement.expires_at_ms = Some(now_ms() + 3_600_000);
    service
        .save_oauth_entry(&key, replacement.clone())
        .expect("replace account");
    resume.send(()).expect("resume");
    assert_eq!(
        worker.join().expect("worker").as_deref(),
        Some("replacement")
    );
    server.join().expect("server");
    assert_eq!(
        service
            .read_oauth_store()
            .get(&key)
            .map(|entry| &entry.access_token),
        Some(&replacement.access_token)
    );
}

#[test]
fn pkce_loopback_oauth_begin_callback_wait_status_and_clear() {
    let (dir, svc) = test_service();
    let server = json!({
        "id": "srv-1",
        "name": "demo",
        "transport": {
            "type": "http",
            "url": "https://mcp.example.com/mcp",
            "headers": {}
        }
    });

    let begin = svc
        .dispatch("beginMcpServerOauth", &json!({ "server": server }))
        .expect("begin oauth");
    assert_eq!(begin["status"], "redirect");
    let flow_id = begin["flowId"].as_str().expect("flowId").to_owned();
    let auth_url = Url::parse(begin["authorizationUrl"].as_str().expect("authUrl")).unwrap();
    let port = begin["port"].as_u64().expect("port") as u16;
    let state = auth_url
        .query_pairs()
        .find(|(k, _)| k == "state")
        .map(|(_, v)| v.into_owned())
        .expect("state query");
    let challenge = auth_url
        .query_pairs()
        .find(|(k, _)| k == "code_challenge")
        .map(|(_, v)| v.into_owned())
        .expect("code_challenge");
    assert!(!challenge.is_empty());

    // Simulate browser redirect hitting the real loopback listener
    let cb_url = format!("http://127.0.0.1:{port}/callback?code=auth-code-123&state={state}");
    let resp = ureq::get(&cb_url).call().expect("loopback callback");
    assert_eq!(resp.status().as_u16(), 200);

    let waited = svc
        .dispatch("waitMcpServerOauth", &json!({ "flowId": flow_id }))
        .expect("wait oauth");
    assert_eq!(waited["status"], "authorized");

    assert!(dir.path().join(oauth_store::FILE_NAME).is_file());

    let status = svc
        .dispatch("getMcpOauthStatus", &json!({}))
        .expect("status");
    assert_eq!(
        status["authenticatedUrls"],
        json!(["https://mcp.example.com/mcp"])
    );

    svc.dispatch(
        "clearMcpServerOauth",
        &json!({ "url": "https://mcp.example.com/mcp" }),
    )
    .expect("clear");
    let after = svc
        .dispatch("getMcpOauthStatus", &json!({}))
        .expect("status after clear");
    assert_eq!(after["authenticatedUrls"], json!([]));
}

#[test]
fn discovers_external_mcp_configs_from_json_and_toml() {
    let dir = tempfile::tempdir().expect("tempdir");
    let proj = dir.path().join("project");
    fs::create_dir_all(proj.join(".cursor")).unwrap();
    fs::create_dir_all(proj.join(".codex")).unwrap();
    fs::create_dir_all(proj.join(".vscode")).unwrap();

    fs::write(
        proj.join(".cursor/mcp.json"),
        r#"{
              // JSONC comment
              "mcpServers": {
                "local-tool": {
                  "command": "npx",
                  "args": ["-y", "demo-mcp", "--api-key", "secret123"],
                  "env": { "LOG_LEVEL": "info", "OPENAI_API_KEY": "sk-test" }
                }
              }
            }"#,
    )
    .unwrap();

    fs::write(
        proj.join(".codex/config.toml"),
        r#"
[mcp_servers.docs]
command = "uvx"
args = ["docs-mcp"]
"#,
    )
    .unwrap();

    fs::write(
        proj.join(".vscode/mcp.json"),
        r#"{"servers":{"remote-docs":{"url":"https://docs.example.com/mcp"}}}"#,
    )
    .unwrap();

    let (_db_dir, svc) = test_service();
    let res = svc
        .dispatch(
            "discoverExternalMcpServers",
            &json!({
                "sourceScope": "workspace",
                "projectLocation": {
                    "kind": "posix",
                    "path": proj.to_string_lossy()
                }
            }),
        )
        .expect("discover");

    let groups = res["groups"].as_array().expect("groups array");
    assert_eq!(groups.len(), 3);

    let cursor = groups.iter().find(|g| g["providerId"] == "cursor").unwrap();
    let cursor_srv = &cursor["servers"][0];
    assert_eq!(cursor_srv["name"], "local-tool");
    assert_eq!(cursor_srv["unsupportedReason"], "sensitive-values");
    assert_eq!(cursor_srv["transport"]["args"], json!(["-y", "demo-mcp"]));
    assert_eq!(
        cursor_srv["transport"]["env"],
        json!({ "LOG_LEVEL": "info" })
    );

    let codex = groups.iter().find(|g| g["providerId"] == "codex").unwrap();
    assert_eq!(codex["servers"][0]["name"], "docs");

    let vscode = groups.iter().find(|g| g["providerId"] == "vscode").unwrap();
    assert_eq!(vscode["servers"][0]["name"], "remote-docs");
}

#[test]
fn mcp_app_session_open_control_and_close_lifecycle() {
    let (_dir, svc) = test_service();
    let sid = Uuid::new_v4().to_string();
    let req_id = Uuid::new_v4().to_string();
    let mut apps = HashMap::new();
    apps.insert("widget".to_owned(), "ui://demo/widget".to_owned());
    let mut resources = HashMap::new();
    resources.insert(
        "ui://demo/widget".to_owned(),
        json!({ "uri": "ui://demo/widget", "mimeType": "text/html", "text": "<h1>Hi</h1>" }),
    );
    svc.open_app_session(McpAppSession {
        session_id: sid.clone(),
        thread_id: "thread-1".to_owned(),
        server_name: "demo".to_owned(),
        apps,
        tools: vec![json!({ "name": "refresh" })],
        resources,
        model_context: HashMap::new(),
        cancelled_requests: Vec::new(),
    });
    assert_eq!(svc.active_app_session_count(), 1);

    let read = svc
        .dispatch(
            "controlMcpApp",
            &json!({
                "threadId": "thread-1",
                "requestId": req_id,
                "app": { "version": 1, "sessionId": sid, "toolName": "widget", "resourceUri": "ui://demo/widget" },
                "action": { "type": "readResource" }
            }),
        )
        .expect("readResource");
    assert_eq!(read["result"]["contents"][0]["text"], "<h1>Hi</h1>");

    let list = svc
        .dispatch(
            "controlMcpApp",
            &json!({
                "threadId": "thread-1",
                "requestId": Uuid::new_v4().to_string(),
                "app": { "version": 1, "sessionId": sid, "toolName": "widget", "resourceUri": "ui://demo/widget" },
                "action": { "type": "listTools" }
            }),
        )
        .expect("listTools");
    assert_eq!(list["result"]["tools"][0]["name"], "refresh");

    assert!(svc.close_app_session(&sid));
    assert_eq!(svc.active_app_session_count(), 0);
    assert!(
        svc.dispatch(
            "controlMcpApp",
            &json!({
                "threadId": "thread-1",
                "requestId": Uuid::new_v4().to_string(),
                "app": { "version": 1, "sessionId": sid, "toolName": "widget", "resourceUri": "ui://demo/widget" },
                "action": { "type": "listTools" }
            })
        )
        .is_err()
    );
}

#[test]
fn find_mcp_relay_binary_from_resolves_staged_resources_tree() {
    let dir = tempfile::tempdir().expect("tempdir");
    let target = mcp_relay_target_triple();
    let bin_name = if cfg!(windows) {
        "poracode-mcp-relay.exe"
    } else {
        "poracode-mcp-relay"
    };
    let relay_bin = dir
        .path()
        .join("resources")
        .join("wsl-helpers")
        .join("mcp-relay")
        .join(target)
        .join(bin_name);
    fs::create_dir_all(relay_bin.parent().unwrap()).expect("mkdir relay");
    fs::write(&relay_bin, b"stub").expect("write relay");

    // Staged desktop exe under resources/hostd/<target>/poracode-hostd
    let hostd_exe = dir
        .path()
        .join("resources")
        .join("hostd")
        .join(target)
        .join("poracode-hostd");
    fs::create_dir_all(hostd_exe.parent().unwrap()).expect("mkdir hostd");
    fs::write(&hostd_exe, b"exe").expect("write exe");

    assert_eq!(
        find_mcp_relay_binary_from(Some(&hostd_exe), None, None).as_deref(),
        Some(relay_bin.as_path())
    );
    let bundle = dir.path().join("Poracode.app/Contents/Resources");
    let bundle_host = bundle.join("hostd").join(target).join("poracode-hostd");
    let bundle_relay = bundle
        .join("wsl-helpers/mcp-relay")
        .join(target)
        .join(bin_name);
    fs::create_dir_all(bundle_relay.parent().unwrap()).unwrap();
    fs::write(&bundle_relay, b"stub").unwrap();
    assert_eq!(
        find_mcp_relay_binary_from(Some(&bundle_host), None, None),
        cfg!(target_os = "macos").then_some(bundle_relay)
    );
    let wrong_target = bundle.join("hostd/other/poracode-hostd");
    assert!(find_mcp_relay_binary_from(Some(&wrong_target), None, None).is_none());
    assert_eq!(
        find_mcp_relay_binary_from(None, None, Some(&dir.path().join("resources/wsl-helpers")))
            .as_deref(),
        Some(relay_bin.as_path())
    );
    assert_eq!(
        find_mcp_relay_binary_from(None, Some(&relay_bin), None).as_deref(),
        Some(relay_bin.as_path())
    );
    assert!(
        find_mcp_relay_binary_from(Some(&hostd_exe), Some(Path::new("relative")), None).is_none()
    );
    assert!(
        find_mcp_relay_binary_from(Some(&hostd_exe), None, Some(Path::new("relative"))).is_none()
    );
    assert!(find_mcp_relay_binary_from(None, None, None).is_none());
    let project_exe = dir
        .path()
        .join("project")
        .join("hostd")
        .join(target)
        .join("hostd");
    let project_relay = dir
        .path()
        .join("project/wsl-helpers/mcp-relay")
        .join(target)
        .join(bin_name);
    fs::create_dir_all(project_relay.parent().expect("relay parent")).expect("project helpers");
    fs::write(project_relay, b"untrusted").expect("project relay");
    assert!(find_mcp_relay_binary_from(Some(&project_exe), None, None).is_none());
}

#[test]
fn probe_http_server_fetches_tools_list_count() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock mcp");
    let port = listener.local_addr().expect("local_addr").port();
    let handle = thread::spawn(move || {
        for _ in 0..3 {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut reader = BufReader::new(stream.try_clone_private().expect("clone"));
            let mut content_len = 0usize;
            let mut header_line = String::new();
            while reader.read_line(&mut header_line).unwrap_or(0) > 0 {
                if header_line == "\r\n" || header_line == "\n" {
                    break;
                }
                if let Some((k, v)) = header_line.split_once(':')
                    && k.trim().eq_ignore_ascii_case("content-length")
                {
                    content_len = v.trim().parse().unwrap_or(0);
                }
                header_line.clear();
            }
            let mut body = vec![0u8; content_len];
            if content_len > 0 {
                reader.read_exact(&mut body).expect("read body");
            }
            let msg: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
            let method = msg["method"].as_str().unwrap_or("");
            let (status, resp_body) = match method {
                "initialize" => (
                    "200 OK",
                    json!({
                        "jsonrpc": "2.0",
                        "id": msg["id"],
                        "result": {
                            "protocolVersion": "2024-11-05",
                            "capabilities": { "tools": {} },
                            "serverInfo": { "name": "mock-mcp", "version": "1.0.0" }
                        }
                    })
                    .to_string(),
                ),
                "notifications/initialized" => ("202 Accepted", String::new()),
                "tools/list" => (
                    "200 OK",
                    json!({
                        "jsonrpc": "2.0",
                        "id": msg["id"],
                        "result": {
                            "tools": [{ "name": "smoke_read", "description": "Read-only tool" }]
                        }
                    })
                    .to_string(),
                ),
                _ => ("404 Not Found", String::new()),
            };
            let resp = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                resp_body.len()
            );
            let _ = stream.write_all(resp.as_bytes());
            let _ = stream.flush();
            let _ = stream.shutdown(Shutdown::Both);
        }
    });

    let (_dir, svc) = test_service();
    let res = svc
        .probe_http_server(
            &format!("http://127.0.0.1:{port}/mcp"),
            &json!({}),
            Instant::now(),
            &json!({ "runtime": "host", "projectScoped": false }),
        )
        .expect("probe_http_server");
    let _ = handle.join();
    assert_eq!(res["status"], json!("available"));
    assert_eq!(res["toolCount"], json!(1));
    assert_eq!(res["tools"][0]["name"], json!("smoke_read"));
}
