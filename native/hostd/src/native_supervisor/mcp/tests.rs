use std::fs;

use super::*;
use crate::socket::PrivateClone as _;

mod native_setup;
mod oauth;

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
fn an_app_reaches_only_what_its_server_offers_to_apps() {
    let script = r#"
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const mime = "text/html;profile=mcp-app";
  const results = {
    initialize: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake" } },
    "tools/list": { tools: [
      { name: "widget", _meta: { ui: { resourceUri: "ui://demo/widget" } } },
      { name: "refresh", _meta: { ui: { visibility: ["app"] } } },
      { name: "model_only", _meta: { ui: { visibility: ["model"] } } },
      { name: "blocked" },
    ] },
    "resources/read": { contents: [{ uri: "ui://demo/widget", mimeType: mime, text: "<h1>Hi</h1>" }] },
    "resources/list": { resources: [{ uri: "ui://demo/widget", _meta: { ui: { csp: {} } } }] },
    "tools/call": { content: [{ type: "text", text: "ran " + params?.name + " " + params?.arguments?.n }] },
  };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result: results[method] }));
});
"#;
    let (_dir, svc) = test_service();
    let sid = Uuid::new_v4().to_string();
    let mut session = McpAppSession::connect(
        &sid,
        "thread-1",
        "node",
        &["-e".to_owned(), script.to_owned()],
        &BTreeMap::new(),
        &["blocked".to_owned()],
        Duration::from_secs(20),
    )
    .expect("connect");
    session
        .apps
        .insert("widget".to_owned(), "ui://demo/widget".to_owned());
    svc.open_app_session(session);
    let control = |thread: &str, uri: &str, action: Value| {
        svc.dispatch(
            "controlMcpApp",
            &json!({
                "threadId": thread,
                "requestId": Uuid::new_v4().to_string(),
                "app": { "version": 1, "sessionId": sid, "toolName": "widget", "resourceUri": uri },
                "action": action,
            }),
        )
    };
    let ask = |action: Value| control("thread-1", "ui://demo/widget", action);

    let read = ask(json!({ "type": "readResource" })).expect("readResource");
    assert_eq!(read["result"]["contents"][0]["text"], "<h1>Hi</h1>");
    assert_eq!(
        read["result"]["contents"][0]["_meta"]["ui"]["csp"],
        json!({})
    );

    let list = ask(json!({ "type": "listTools" })).expect("listTools");
    let names: Vec<&str> = list["result"]["tools"]
        .as_array()
        .expect("tools")
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    assert_eq!(names, ["widget", "refresh"]);

    let call =
        |name: &str| ask(json!({ "type": "callTool", "name": name, "arguments": { "n": 7 } }));
    let called = call("refresh").expect("callTool");
    assert_eq!(called["result"]["content"][0]["text"], "ran refresh 7");
    for hidden in ["model_only", "blocked", "missing"] {
        assert!(call(hidden).is_err(), "{hidden}");
    }

    let listing = json!({ "type": "listTools" });
    assert!(control("thread-2", "ui://demo/widget", listing.clone()).is_err());
    assert!(control("thread-1", "ui://demo/other", listing.clone()).is_err());

    assert!(svc.close_app_session(&sid));
    assert_eq!(svc.active_app_session_count(), 0);
    assert!(ask(listing).is_err());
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

#[test]
fn a_wsl_projects_server_is_not_tested_on_windows_itself() {
    let (_dir, service) = test_service();
    // A Windows program: the chat could not start it either, so nothing runs.
    let reply = service
        .dispatch(
            "probeMcpServer",
            &json!({
                "server": { "transport": { "type": "stdio",
                    "command": r"C:\tools\server.exe", "args": [] } },
                "projectLocation": { "kind": "wsl", "distro": "Ubuntu", "linuxPath": "/work" },
            }),
        )
        .expect("probe");
    assert!(
        reply
            .to_string()
            .contains("Linux command and working directory"),
        "{reply}"
    );
}

#[cfg(windows)]
#[test]
fn a_wsl_projects_server_is_started_inside_the_distribution() {
    let project = json!({ "kind": "wsl", "distro": "Ubuntu", "linuxPath": "/work" });
    let server = json!({ "transport": { "type": "stdio", "command": "node",
        "args": ["server.js"], "env": { "KEY": "value" } } });

    let transport = stdio_probed_in_distro(&project, &server).expect("transport");

    assert!(
        transport["command"]
            .as_str()
            .is_some_and(|command| command.to_ascii_lowercase().ends_with("wsl.exe"))
    );
    assert_eq!(transport["args"][1], "Ubuntu");
    assert!(!transport["args"].to_string().contains("value"));

    // A project on a Windows drive starts there too, as its chats do.
    let mounted = json!({ "kind": "wsl", "distro": "Ubuntu", "linuxPath": "/mnt/c/work" });
    assert!(stdio_probed_in_distro(&mounted, &server).is_some());
}
