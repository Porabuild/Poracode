//! OpenCode launches: the saved choices are set on the session the TUI opens,
//! and on a chat's session before each turn. The CLI and its server are fakes; the real one is never started.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::Duration;

use poracode_supervisor::ProviderClass;

use super::terminal_launch::{FakeCli, create_thread, start_payload};
use super::*;

/// Requests an `opencode serve` stand-in received, in order.
#[derive(Clone, Default)]
struct Api {
    requests: Arc<Mutex<Vec<(String, String, Value)>>>,
    events: Arc<Mutex<Vec<TcpStream>>>,
}

/// Ends the event streams when dropped, as a server that exits does. A chat
/// waits for that when it closes.
struct HangUp(Api);

impl Drop for HangUp {
    fn drop(&mut self) {
        for stream in lock_unpoisoned(&self.0.events).drain(..) {
            let _ = stream.shutdown(std::net::Shutdown::Both);
        }
    }
}

impl Api {
    /// Serve on a loopback port; `refused` answers 500.
    fn serve(refused: Option<&'static str>) -> (Self, u16) {
        let api = Self::default();
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("address").port();
        let seen = api.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { return };
                let mut reader = BufReader::new(&stream);
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    continue;
                }
                let mut parts = line.split_whitespace();
                let method = parts.next().unwrap_or_default().to_owned();
                let target = parts.next().unwrap_or_default();
                let path = target.split('?').next().unwrap_or_default().to_owned();
                let mut length = 0;
                loop {
                    let mut header = String::new();
                    if reader.read_line(&mut header).unwrap_or(0) == 0 || header == "\r\n" {
                        break;
                    }
                    if let Some(value) = header.to_ascii_lowercase().strip_prefix("content-length:")
                    {
                        length = value.trim().parse().unwrap_or(0);
                    }
                }
                let mut body = vec![0; length];
                let _ = reader.read_exact(&mut body);
                let body = serde_json::from_slice(&body).unwrap_or(Value::Null);
                lock_unpoisoned(&seen.requests).push((method.clone(), path.clone(), body));
                if path == "/api/event" {
                    // Held open, as a chat's event stream is.
                    let _ = write!(
                        &stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"
                    );
                    lock_unpoisoned(&seen.events).push(stream);
                    continue;
                }
                let (status, reply) = match (method.as_str(), path.as_str()) {
                    _ if refused == Some(path.as_str()) => ("500 Error", String::new()),
                    ("GET", "/api/plugin") => ("200 OK", json!({"data":[{"id":"p"}]}).to_string()),
                    ("POST", "/api/session") => {
                        ("200 OK", json!({"data":{"id":"ses_new"}}).to_string())
                    }
                    ("GET", "/api/session/ses_custom") => (
                        "200 OK",
                        json!({"data":{"id":"ses_custom", "agent":"reviewer"}}).to_string(),
                    ),
                    ("GET", "/api/session/ses_old") => (
                        "200 OK",
                        json!({"data":{"id":"ses_old", "agent":"plan"}}).to_string(),
                    ),
                    _ => ("204 No Content", String::new()),
                };
                let _ = write!(
                    &stream,
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                    reply.len()
                );
            }
        });
        (api, port)
    }

    /// The body of the last request to `method path`.
    fn sent(&self, method: &str, path: &str) -> Value {
        lock_unpoisoned(&self.requests)
            .iter()
            .rev()
            .find(|(m, p, _)| m == method && p == path)
            .map(|(_, _, body)| body.clone())
            .unwrap_or_else(|| panic!("no {method} {path}"))
    }

    fn asked(&self, method: &str, path: &str) -> bool {
        lock_unpoisoned(&self.requests)
            .iter()
            .any(|(m, p, _)| m == method && p == path)
    }
}

/// `serve` reports a server on `port` and stays up until its input closes; any other launch is the TUI,
/// which records the password it was given.
fn fake_opencode(port: u16) -> FakeCli {
    FakeCli::new(
        &format!(
            "if \"%1\"==\"serve\" goto serve\r\necho %OPENCODE_PASSWORD% > \"%~f0.env\"\r\nexit /b 0\r\n:serve\r\necho server listening http://127.0.0.1:{port}\r\necho server password secret-pw\r\nset /p WAIT="
        ),
        &format!(
            "if [ \"$1\" = serve ]; then\n  echo server listening http://127.0.0.1:{port}\n  echo server password secret-pw\n  read WAIT\n  exit 0\nfi\necho \"$OPENCODE_PASSWORD\" > \"$0.env\""
        ),
    )
}

fn launch(
    h: &Harness,
    cli: &FakeCli,
    thread_id: &str,
    config: Value,
    saved: Option<&str>,
) -> Result<Value, String> {
    let payload = start_payload(thread_id, "opencode", config.clone());
    let plan = RuntimeLaunchPlan {
        provider_id: "opencode".to_owned(),
        instance_id: None,
        class: ProviderClass::Class2Native,
        lane: RuntimeLane::OpenCodeHttpSse,
        manifest: Some(AcpProviderManifest {
            binary: cli.path.to_string_lossy().into_owned(),
            ..fake_manifest("opencode")
        }),
    };
    h.service.start_terminal_session(
        thread_id.to_owned(),
        "session".to_owned(),
        "opencode".to_owned(),
        config,
        String::new(),
        None,
        std::env::temp_dir().to_string_lossy().into_owned(),
        80,
        24,
        saved.map(|id| json!({ "providerSessionId": id })),
        Some(plan),
        None,
        new_generation(),
        0,
        &payload,
        Default::default(),
        Default::default(),
        &Value::Null,
    )
}

fn wait_for_exit(h: &Harness, thread_id: &str) {
    h.wait_for_event(Duration::from_secs(20), |event| {
        event["type"] == "thread-exited" && event["threadId"] == thread_id
    })
    .expect("CLI exit");
}

fn password(cli: &FakeCli) -> String {
    let mut file = cli.path.clone().into_os_string();
    file.push(".env");
    std::fs::read_to_string(file).expect("recorded password")
}

#[test]
fn a_new_session_takes_the_saved_restrictions_before_the_tui_opens() {
    let (api, port) = Api::serve(None);
    let cli = fake_opencode(port);
    let h = Harness::new(Vec::new());
    let config = json!({"mode":"plan", "approvalPolicy":"default",
        "model":"anthropic/claude-x", "effort":"high"});
    launch(&h, &cli, "restricted", config, None).expect("launch");
    wait_for_exit(&h, "restricted");

    let rules = api.sent("PATCH", "/api/session/ses_new")["permissions"].clone();
    assert_eq!(
        rules[0],
        json!({"action":"*", "resource":"*", "effect":"ask"})
    );
    assert_eq!(
        api.sent("POST", "/api/session/ses_new/model"),
        json!({"model":{"providerID":"anthropic", "id":"claude-x", "variant":"high"}})
    );
    assert_eq!(
        api.sent("POST", "/api/session/ses_new/agent"),
        json!({"agent":"plan"})
    );
    let args = cli.args();
    let tui = args.lines().last().expect("TUI launch");
    assert!(
        tui.contains(&format!("--server http://127.0.0.1:{port}"))
            && tui.contains("--session ses_new"),
        "{args}"
    );
    assert!(password(&cli).contains("secret-pw"));
    // The server lives no longer than its TUI.
    assert!(
        h.service
            .close_thread_confirmed(&json!({"threadId":"restricted"}))
            .expect("close")["confirmed"]
            == true
    );
}

#[test]
fn the_tui_s_server_takes_the_app_s_and_saved_mcp_servers() {
    let (api, port) = Api::serve(None);
    let cli = fake_opencode(port);
    let h = Harness::new(Vec::new());
    h.service
        .set_app_controls(Arc::new(AppControlsMcpServer::new(
            "fixture".into(),
            "test".into(),
            Arc::clone(&h.db),
            Arc::clone(&h.events),
            Arc::new(
                crate::settings_authority::SettingsAuthority::open(h._dir.path())
                    .expect("settings"),
            ),
            None,
        )));
    create_thread(&h, "with-mcp", "opencode:fake");
    let server = json!({"id":"docs", "name":"docs", "enabled":true, "disabledTools":["write"],
        "transport":{"type":"http", "url":"https://example.test/mcp",
            "headers":{"X-Key":"private-value"}}});
    // A profile that names the binary keeps the installed CLI out of the test.
    let profile = json!({"driver":"opencode", "config":{"binary": cli.path}});
    h.db.update_shared_settings(
        &json!({ "mcpServers": [server], "agentInstances": {"fake": profile} }),
        None,
        &h.events,
    )
    .expect("settings");
    h.run_terminal(&start_payload("with-mcp", "opencode:fake", json!({})));

    let docs = api.sent("PUT", "/api/experimental/mcp/docs")["config"].clone();
    assert_eq!(docs["url"], "https://example.test/mcp");
    assert_eq!(docs["headers"], json!({"X-Key":"private-value"}));
    let app = api.sent("PUT", "/api/experimental/mcp/poracode")["config"].clone();
    assert!(
        app["headers"]["Authorization"]
            .as_str()
            .is_some_and(|value| value.starts_with("Bearer ")),
        "{app}"
    );
    // The last rules on the session also hide the switched-off tool.
    let rules = api.sent("PATCH", "/api/session/ses_new")["permissions"].clone();
    assert!(
        rules.as_array().is_some_and(|rules| rules
            .iter()
            .any(|rule| rule["action"] == "docs_write" && rule["effect"] == "deny")),
        "{rules}"
    );
    // Credentials travel to the server only, never on a command line.
    assert!(!cli.args().contains("private-value"), "{}", cli.args());
}

#[test]
fn a_resumed_session_leaves_plan_mode_when_the_thread_did() {
    let (api, port) = Api::serve(None);
    let cli = fake_opencode(port);
    let h = Harness::new(Vec::new());
    launch(
        &h,
        &cli,
        "resumed",
        json!({"approvalPolicy":"yolo"}),
        Some("ses_old"),
    )
    .expect("launch");
    wait_for_exit(&h, "resumed");

    assert!(!api.asked("POST", "/api/session"));
    let rules = api.sent("PATCH", "/api/session/ses_old")["permissions"].clone();
    assert_eq!(rules[0]["effect"], "allow");
    assert_eq!(
        api.sent("POST", "/api/session/ses_old/agent"),
        json!({"agent":"build"})
    );
    assert!(cli.args().contains("--session ses_old"), "{}", cli.args());
}

#[test]
fn a_restriction_the_server_refuses_keeps_the_tui_closed() {
    for refused in ["/api/session/ses_new", "/api/session/ses_new/agent"] {
        let (_api, port) = Api::serve(Some(refused));
        let cli = fake_opencode(port);
        let h = Harness::new(Vec::new());
        let config = json!({"mode":"plan", "approvalPolicy":"default"});
        launch(&h, &cli, "refused", config, None).expect_err(refused);
        assert_eq!(cli.args().lines().count(), 1, "{}", cli.args());
        assert!(
            h.service
                .close_thread_confirmed(&json!({"threadId":"refused"}))
                .expect("close")["confirmed"]
                == true
        );
    }
}

#[test]
fn a_chat_takes_the_permission_and_plan_mode_of_each_turn() {
    use super::super::super::providers::{ProviderEventSink, ProviderExecutor};
    use super::super::super::sidecar_host::{SidecarHostConfig, SidecarManager};
    struct Sink;
    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, _event: Value) {}
    }
    // A session keeps an agent of the user's own outside plan mode.
    for (resume, session, own) in [
        (None, "ses_new", "build"),
        (Some("ses_custom"), "ses_custom", "reviewer"),
    ] {
        let (api, port) = Api::serve(None);
        let cli = fake_opencode(port);
        let h = Harness::new(Vec::new());
        let executor = ProviderExecutor::new(
            Arc::clone(h.backend.execd()),
            Arc::new(SidecarManager::new(SidecarHostConfig::new())),
            Arc::new(ProviderRuntimeDispatcher::from_manifests(Vec::new()).expect("dispatcher")),
        );
        let cwd = std::env::temp_dir().to_string_lossy().into_owned();
        let mut config = ProviderSessionConfig::new("opencode", "chat", &cwd);
        config.command_override = Some(cli.path.to_string_lossy().into_owned());
        config.approval_mode = Some("on-request".to_owned());
        config.resume_session_id = resume.map(str::to_owned);
        let handle = executor.open_session(config, Arc::new(Sink)).expect("open");
        let hang_up = HangUp(api.clone());
        let path = format!("/api/session/{session}");
        let effect = || api.sent("PATCH", &path)["permissions"][0]["effect"].clone();
        let agent = || api.sent("POST", &format!("{path}/agent"))["agent"].clone();
        assert_eq!(
            effect(),
            "ask",
            "set before the first turn, without servers"
        );

        for (turn, mode, approval, rule, runs) in [
            ("one", "plan", "on-request", "ask", "plan"),
            ("two", "agent", "yolo", "allow", own),
            ("three", "plan", "on-request", "ask", "plan"),
        ] {
            let config = json!({ "mode": mode, "approvalPolicy": approval });
            handle
                .start_mcp_turn(turn, "go", &config, &[], &[], None)
                .expect(turn);
            assert_eq!((effect(), agent()), (json!(rule), json!(runs)), "{turn}");
            // Set before the prompt is sent, not after.
            let requests = lock_unpoisoned(&api.requests);
            let last = |end: &str| {
                requests
                    .iter()
                    .rposition(|(_, path, _)| path.ends_with(end))
            };
            assert!(last("/agent") < last("/prompt"), "{turn}: {requests:?}");
        }
        drop(hang_up);
        let _ = handle.close();
    }
}

#[test]
fn a_thread_closed_while_its_session_is_set_up_never_opens() {
    let (_api, port) = Api::serve(None);
    let cli = fake_opencode(port);
    let h = Harness::new(Vec::new());
    lock_unpoisoned(&h.service.inner.state)
        .pending_starts
        .insert("closing".to_owned(), String::new());
    let thread = json!({"threadId":"closing"});
    h.service.close_thread(&thread).expect("close");
    launch(&h, &cli, "closing", json!({}), None).expect_err("closed");
    assert_eq!(cli.args().lines().count(), 1, "{}", cli.args());
    {
        let mut state = lock_unpoisoned(&h.service.inner.state);
        assert!(state.companions.is_empty() && !state.sessions.contains_key("closing"));
        state.pending_starts.clear();
    }
    // Its server stops too.
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    while h.service.close_thread_confirmed(&thread).expect("close")["confirmed"] != true {
        assert!(std::time::Instant::now() < deadline, "server still running");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn a_chat_s_tool_events_reach_the_pane_as_titled_rows() {
    use super::super::super::providers::{ProviderEventSink, ProviderExecutor};
    use super::super::super::sidecar_host::{SidecarHostConfig, SidecarManager};
    #[derive(Default)]
    struct Sink(Mutex<Vec<Value>>);
    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, event: Value) {
            lock_unpoisoned(&self.0).push(event);
        }
    }
    let (api, port) = Api::serve(None);
    let cli = fake_opencode(port);
    let h = Harness::new(Vec::new());
    let executor = ProviderExecutor::new(
        Arc::clone(h.backend.execd()),
        Arc::new(SidecarManager::new(SidecarHostConfig::new())),
        Arc::new(ProviderRuntimeDispatcher::from_manifests(Vec::new()).expect("dispatcher")),
    );
    let cwd = std::env::temp_dir().to_string_lossy().into_owned();
    let mut config = ProviderSessionConfig::new("opencode", "rows", &cwd);
    config.command_override = Some(cli.path.to_string_lossy().into_owned());
    let sink = Arc::new(Sink::default());
    let handle = executor.open_session(config, sink.clone()).expect("open");
    let hang_up = HangUp(api.clone());
    for (kind, extra) in [
        ("session.tool.input.started", json!({"name":"read"})),
        ("session.tool.called", json!({"input":{"filePath":"a.rs"}})),
        (
            "session.tool.success",
            json!({"content":[{"type":"text","text":"body"}]}),
        ),
    ] {
        let mut data = json!({"sessionID":"ses_new","assistantMessageID":"msg","id":"call"});
        for (key, value) in extra.as_object().expect("fields") {
            data[key] = value.clone();
        }
        let event = json!({"type":kind,"data":data});
        for stream in lock_unpoisoned(&api.events).iter_mut() {
            write!(stream, "data: {event}\n\n").expect("event");
        }
    }
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    let done = loop {
        let found = lock_unpoisoned(&sink.0)
            .iter()
            .find(|event| {
                event["type"] == "item.completed" && event["payload"]["status"] == "success"
            })
            .cloned();
        if let Some(found) = found {
            break found;
        }
        assert!(std::time::Instant::now() < deadline, "no completed row");
        std::thread::sleep(Duration::from_millis(20));
    };
    assert_eq!(
        done["payload"],
        json!({"name":"a.rs","title":"a.rs","kind":"read","status":"success",
            "locations":[{"path":"a.rs"}],"args":{"filePath":"a.rs"},"result":"body"})
    );
    drop(hang_up);
    let _ = handle.close();
}
