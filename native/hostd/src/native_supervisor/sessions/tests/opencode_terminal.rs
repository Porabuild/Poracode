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
        Self::serve_with(move |_, path| {
            (refused == Some(path)).then(|| ("500 Error", String::new()))
        })
    }

    /// [`Self::serve`] with replies of the test's own.
    fn serve_with(
        own: impl Fn(&str, &str) -> Option<(&'static str, String)> + Send + 'static,
    ) -> (Self, u16) {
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
                    _ if own(&method, &path).is_some() => own(&method, &path).unwrap_or_default(),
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
        false,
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

/// A CLI whose server is on `earlier` when it is told to open the database of
/// earlier releases, and on `port` otherwise.
fn fake_opencode_with_earlier_database(port: u16, earlier: u16, data: &str) -> FakeCli {
    FakeCli::new(
        &format!(
            "if \"%1\"==\"debug\" (echo {data}& exit /b 0)\r\nif \"%1\"==\"serve\" goto serve\r\necho %OPENCODE_DB% > \"%~f0.env\"\r\nexit /b 0\r\n:serve\r\nset PORT={port}\r\nif \"%OPENCODE_DB%\"==\"opencode-v2.db\" set PORT={earlier}\r\necho server listening http://127.0.0.1:%PORT%\r\necho server password secret-pw\r\nset /p WAIT="
        ),
        &format!(
            "if [ \"$1\" = debug ]; then echo '{data}'; exit 0; fi\nif [ \"$1\" = serve ]; then\n  PORT={port}\n  [ \"$OPENCODE_DB\" = opencode-v2.db ] && PORT={earlier}\n  echo \"server listening http://127.0.0.1:$PORT\"\n  echo server password secret-pw\n  read WAIT\n  exit 0\nfi\necho \"$OPENCODE_DB\" > \"$0.env\""
        ),
    )
}

fn not_found(session: &'static str) -> impl Fn(&str, &str) -> Option<(&'static str, String)> {
    move |method, path| {
        (method == "GET" && path == format!("/api/session/{session}")).then(|| {
            let body = json!({"_tag":"SessionNotFoundError","sessionID":session,"message":"gone"});
            ("404 Not Found", body.to_string())
        })
    }
}

/// A thread saved by a release that kept OpenCode in `opencode-v2.db`.
#[test]
fn a_session_of_an_earlier_release_resumes_in_its_database() {
    let (current, port) = Api::serve_with(not_found("ses_old"));
    let (earlier, earlier_port) = Api::serve(None);
    let cli = fake_opencode_with_earlier_database(port, earlier_port, "");
    let h = Harness::new(Vec::new());
    launch(&h, &cli, "prior", json!({}), Some("ses_old")).expect("launch");
    wait_for_exit(&h, "prior");

    assert!(current.asked("GET", "/api/session/ses_old"));
    assert!(!current.asked("POST", "/api/session"));
    assert!(earlier.asked("POST", "/api/session/ses_old/agent"));
    // The TUI is told the same database.
    assert!(password(&cli).contains("opencode-v2.db"));
}

#[test]
fn a_session_in_neither_database_is_not_replaced() {
    let (current, port) = Api::serve_with(not_found("ses_old"));
    let (earlier, earlier_port) = Api::serve_with(not_found("ses_old"));
    let cli = fake_opencode_with_earlier_database(port, earlier_port, "");
    let h = Harness::new(Vec::new());
    let error = launch(&h, &cli, "lost", json!({}), Some("ses_old")).expect_err("lost");
    assert!(error.contains("ses_old"), "{error}");
    assert!(!current.asked("POST", "/api/session"));
    assert!(!earlier.asked("POST", "/api/session"));
}

/// A key the user signed out must be gone before its thread runs again.
#[test]
fn an_earlier_session_does_not_open_while_a_signed_out_key_is_left() {
    let data = tempfile::tempdir().expect("data");
    std::fs::write(
        data.path()
            .join("poracode-credential-compatibility-v1.json"),
        r#"{"version":1,"credentials":{"cred_1":"pending-revoke"}}"#,
    )
    .expect("journal");
    let (_current, port) = Api::serve_with(not_found("ses_old"));
    // Removal is accepted, but the key stays listed.
    let (earlier, earlier_port) = Api::serve_with(|method, path| {
        (method == "GET" && path == "/api/credential").then(|| {
            let body = json!({"data":[{"id":"cred_1"}, {"id":"cred_2"}]});
            ("200 OK", body.to_string())
        })
    });
    let cli =
        fake_opencode_with_earlier_database(port, earlier_port, &data.path().to_string_lossy());
    let h = Harness::new(Vec::new());
    let error = launch(&h, &cli, "signed-out", json!({}), Some("ses_old")).expect_err("kept");
    assert!(error.contains("signed-out"), "{error}");
    assert!(earlier.asked("DELETE", "/api/credential/cred_1"));
    assert!(!earlier.asked("DELETE", "/api/credential/cred_2"));
    assert!(!earlier.asked("POST", "/api/session/ses_old/agent"));
}

#[derive(Default)]
struct Events(Mutex<Vec<Value>>);
impl super::super::super::providers::ProviderEventSink for Events {
    fn on_runtime_event(&self, event: Value) {
        lock_unpoisoned(&self.0).push(event);
    }
}

impl Events {
    fn wait(&self, wanted: impl Fn(&Value) -> bool) -> Value {
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        loop {
            let found = lock_unpoisoned(&self.0).iter().find(|e| wanted(e)).cloned();
            if let Some(found) = found {
                return found;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "{:?}",
                lock_unpoisoned(&self.0)
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Api {
    fn emit(&self, event: &Value) {
        for stream in lock_unpoisoned(&self.events).iter_mut() {
            let _ = write!(stream, "data: {event}\n\n");
        }
    }
}

/// A chat on a fake server, resuming `ses_old`. Dropping the executor closes it.
fn chat(
    h: &Harness,
    cli: &FakeCli,
) -> (
    super::super::super::providers::ProviderExecutor,
    Arc<dyn super::super::super::providers::ProviderSessionHandle>,
    Arc<Events>,
) {
    use super::super::super::providers::ProviderExecutor;
    use super::super::super::sidecar_host::{SidecarHostConfig, SidecarManager};
    let executor = ProviderExecutor::new(
        Arc::clone(h.backend.execd()),
        Arc::new(SidecarManager::new(SidecarHostConfig::new())),
        Arc::new(ProviderRuntimeDispatcher::from_manifests(Vec::new()).expect("dispatcher")),
    );
    let cwd = std::env::temp_dir().to_string_lossy().into_owned();
    let mut config = ProviderSessionConfig::new("opencode", "chat", &cwd);
    config.command_override = Some(cli.path.to_string_lossy().into_owned());
    config.resume_session_id = Some("ses_old".to_owned());
    let events = Arc::new(Events::default());
    let handle = executor.open_session(config, events.clone()).expect("open");
    (executor, handle, events)
}

/// Closing waits for the event stream to end, which the exiting server does.
fn close_chat(api: &Api, handle: &dyn super::super::super::providers::ProviderSessionHandle) {
    let api = api.clone();
    let server = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(500));
        drop(HangUp(api));
    });
    handle.close().expect("close");
    server.join().expect("hang up");
}

#[test]
fn a_chat_reconnects_and_reads_back_what_the_gap_lost() {
    let (api, port) = Api::serve_with(|method, path| {
        let data = match (method, path) {
            ("GET", "/api/session/ses_old/message") => json!([
                {"id":"msg","type":"assistant","time":{"created":1,"completed":2},
                 "content":[{"type":"text","text":"Hello complete world"}]},
                {"id":"prompt","type":"user","time":{"created":1}},
            ]),
            ("GET", "/api/session/ses_old/permission") => {
                json!([{"id":"per_1","sessionID":"ses_old","action":"bash","resources":["ls"]}])
            }
            ("GET", "/api/session/ses_old/form") => json!([]),
            ("GET", "/api/session/active") => json!({}),
            ("GET", "/api/experimental/job") => json!([]),
            _ => return None,
        };
        Some(("200 OK", json!({"data": data}).to_string()))
    });
    let cli = fake_opencode(port);
    let h = Harness::new(Vec::new());
    let (_executor, handle, events) = chat(&h, &cli);
    handle.start_turn("turn", "go", None).expect("turn");
    api.emit(&json!({"type":"session.execution.started","data":{"sessionID":"ses_old"}}));
    api.emit(&json!({"type":"session.text.delta","data":{
        "sessionID":"ses_old","assistantMessageID":"msg","ordinal":0,"delta":"Hello "}}));
    events.wait(|e| e["type"] == "content.delta");

    // The stream drops while the server keeps running.
    drop(HangUp(api.clone()));

    events.wait(|e| e["type"] == "content.delta" && e["delta"] == "complete world");
    events.wait(|e| e["type"] == "request.opened" && e["requestId"] == "opencode-perm:per_1");
    let done = events.wait(|e| e["type"] == "turn.completed");
    assert_eq!(done["turnId"], "turn");
    assert!(
        !lock_unpoisoned(&events.0)
            .iter()
            .any(|e| e["type"] == "session.exited")
    );
    close_chat(&api, handle.as_ref());
}

#[test]
fn a_chat_shows_background_jobs_and_acts_on_them() {
    let jobs = Arc::new(Mutex::new(true));
    let running = Arc::clone(&jobs);
    let (api, port) = Api::serve_with(move |method, path| {
        let body = match (method, path) {
            ("POST", "/api/experimental/job/job_1/cancel") => {
                *lock_unpoisoned(&running) = false;
                return Some(("204 No Content", String::new()));
            }
            ("GET", "/api/experimental/job") if !*lock_unpoisoned(&running) => json!({"data":[]}),
            ("GET", "/api/shell/sh_1/output") => {
                json!({"data":{"output":"ready\n","cursor":6,"size":6,"truncated":false}})
            }
            _ => return None,
        };
        Some(("200 OK", body.to_string()))
    });
    let cli = fake_opencode(port);
    let h = Harness::new(Vec::new());
    let (_executor, handle, events) = chat(&h, &cli);
    api.emit(&json!({"type":"experimental.job.updated","data":{"info":{
        "kind":"shell","id":"job_1","sessionID":"ses_old","status":"running",
        "time":{"started":1000},"shellID":"sh_1","command":"bun run dev"}}}));
    let task = events.wait(|e| e["type"] == "background_tasks.changed")["tasks"][0].clone();
    assert_eq!(task["description"], "bun run dev");
    let actions: Vec<_> = handle
        .session_actions()
        .iter()
        .map(|a| a["id"].clone())
        .collect();
    assert_eq!(
        actions,
        [
            json!("background-task.stop.v1"),
            json!("background-task.output.v1")
        ]
    );

    let invoke = |action: &Value| {
        handle.invoke_session_action(action["id"].as_str().expect("id"), &action["payload"])
    };
    assert_eq!(
        invoke(&task["outputAction"]).expect("output"),
        json!({"output":"ready\n","totalBytes":6,"truncated":false})
    );
    assert_eq!(invoke(&task["stopAction"]).expect("stop"), json!({}));
    assert!(api.asked("POST", "/api/experimental/job/job_1/cancel"));
    events.wait(|e| {
        e["type"] == "background_tasks.changed" && e["tasks"].as_array().is_some_and(Vec::is_empty)
    });
    assert!(invoke(&task["stopAction"]).is_err(), "the run is over");
    close_chat(&api, handle.as_ref());
}

#[test]
fn a_terminal_thread_takes_its_state_from_the_server_s_events() {
    let (api, port) = Api::serve(None);
    // A TUI that stays open.
    let cli = FakeCli::new(
        &format!(
            "if \"%1\"==\"serve\" goto serve\r\necho open\r\nset /p WAIT=\r\nexit /b 0\r\n:serve\r\necho server listening http://127.0.0.1:{port}\r\necho server password secret-pw\r\nset /p WAIT="
        ),
        &format!(
            "if [ \"$1\" = serve ]; then\n  echo server listening http://127.0.0.1:{port}\n  echo server password secret-pw\n  read WAIT\n  exit 0\nfi\necho open\nread WAIT"
        ),
    );
    let h = Harness::new(Vec::new());
    launch(&h, &cli, "watched", json!({}), Some("ses_old")).expect("launch");
    let state = |status: &str| {
        h.wait_for_event(Duration::from_secs(20), |event| {
            event["type"] == "thread-state"
                && event["threadId"] == "watched"
                && event["status"] == status
                && event["threadStatusSource"] == "cli_hook"
        })
        .unwrap_or_else(|| panic!("no {status}"))
    };
    api.emit(&json!({"type":"form.created","data":{"form":{"id":"frm","sessionID":"ses_old"}}}));
    state("needs_reply");
    api.emit(&json!({"type":"permission.asked","data":{"id":"per","sessionID":"ses_old"}}));
    state("needs_approval");
    api.emit(&json!({"type":"session.execution.failed","data":{"sessionID":"ses_old"}}));
    state("idle");
    drop(HangUp(api));
}
